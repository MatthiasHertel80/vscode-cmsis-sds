/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { SdsioConfigManager } from '../controller/sdsioConfigManager';
import { SDS_METADATA_EXTENSION, SdsDecodedSample, SdsMetadata, decodeAllRecords, detectMediaType, parseMetadataFile, parseSdsFile } from '../sds';
import { resolveMetadataPathForSdsFile } from '../viewer/viewerPanelUtils';
import { SdsLabelSet, addLabel, loadLabelSet, saveLabelSet } from '../labeling/labelStore';
import { DEFAULT_OLLAMA_MODEL, DEFAULT_OLLAMA_URL, generate, validateEndpoint, validateModelName } from './ollama';
import {
    SUGGEST_SYSTEM, SUMMARY_SYSTEM, buildSuggestPrompt, buildSummaryPrompt, featureWindows, parseSuggestions, sanitizeModelText,
} from './aiAssist';

const MAX_SAMPLES = 2_000_000;

export interface RegisterAiCommandsArgs {
    context: vscode.ExtensionContext;
    configManager: SdsioConfigManager;
}

/** Reads only user/default values: a workspace must not redirect recording data. */
function userSetting<T>(key: string, fallback: T): T {
    const inspected = vscode.workspace.getConfiguration('arm-sds.ai').inspect<T>(key);
    return inspected?.globalValue ?? inspected?.defaultValue ?? fallback;
}

export function resolveAiConfig(): { baseUrl: string; model: string } {
    const baseUrl = validateEndpoint(userSetting('ollamaUrl', DEFAULT_OLLAMA_URL), userSetting('allowRemoteEndpoint', false));
    const model = validateModelName(userSetting('model', DEFAULT_OLLAMA_MODEL));
    return { baseUrl, model };
}

function pathFromArg(arg: unknown): string | undefined {
    if (typeof arg === 'string') { return arg; }
    if (arg instanceof vscode.Uri) { return arg.fsPath; }
    if (arg && typeof arg === 'object' && 'filePath' in arg && typeof (arg as { filePath: unknown }).filePath === 'string') {
        return (arg as { filePath: string }).filePath;
    }
    return undefined;
}

async function pickRecording(arg: unknown, title: string): Promise<string | undefined> {
    const direct = pathFromArg(arg);
    if (direct) { return direct; }
    const uris = await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**', 5000);
    const pick = await vscode.window.showQuickPick(
        uris.map(u => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(path.dirname(u.fsPath)), f: u.fsPath })),
        { title }
    );
    return pick?.f;
}

interface LoadedRecording {
    sdsFilePath: string;
    stream: string;
    metadata: SdsMetadata;
    channels: string[];
    samples: SdsDecodedSample[];
    labels: SdsLabelSet;
}

function loadRecording(sdsFilePath: string, configManager: SdsioConfigManager): LoadedRecording {
    const metadataPath = resolveMetadataPathForSdsFile(sdsFilePath, SDS_METADATA_EXTENSION, configManager);
    if (!metadataPath || !fs.existsSync(metadataPath)) {
        throw new Error(`${path.basename(sdsFilePath)} has no .sds.yml metadata.`);
    }
    const metadata = parseMetadataFile(metadataPath, { sdsFilePath, inferMissingSampleFrequency: true });
    const type = detectMediaType(metadata);
    if (type !== 'sensor') {
        throw new Error(`AI assistance works on sensor recordings; ${path.basename(sdsFilePath)} is ${type}.`);
    }
    const samples = decodeAllRecords(parseSdsFile(sdsFilePath, { strict: false }), metadata);
    if (samples.length === 0) {
        throw new Error('The recording contains no samples.');
    }
    if (samples.length > MAX_SAMPLES) {
        throw new Error(`The recording has ${samples.length} samples; AI assistance supports up to ${MAX_SAMPLES}.`);
    }
    return {
        sdsFilePath,
        stream: metadata.sds.name ?? path.basename(sdsFilePath),
        metadata,
        channels: metadata.sds.content.map((c, i) => c.value ?? `ch${i}`),
        samples,
        labels: loadLabelSet(sdsFilePath),
    };
}

async function withAi<T>(title: string, task: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        (_progress, token) => {
            const controller = new AbortController();
            token.onCancellationRequested(() => controller.abort());
            return task(controller.signal);
        }
    );
}

export function registerAiCommands({ context, configManager }: RegisterAiCommandsArgs): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.aiSummarize', async (arg?: unknown) => {
            try {
                const ai = resolveAiConfig();
                const file = await pickRecording(arg, 'Summarize recording with AI');
                if (!file) { return; }
                const rec = loadRecording(file, configManager);
                const windows = featureWindows(rec.samples, rec.channels, rec.labels.labels, 60);
                const prompt = buildSummaryPrompt(rec.stream, rec.metadata.sds.description ?? '', rec.metadata.sds['sample-frequency'], rec.channels, windows, rec.labels);
                const text = await withAi(`Asking ${ai.model} about ${path.basename(file)}…`,
                    signal => generate({ ...ai, prompt, system: SUMMARY_SYSTEM, signal }));
                if (text === undefined) { return; }

                const dir = (context.storageUri ?? context.globalStorageUri).fsPath;
                fs.mkdirSync(dir, { recursive: true });
                const out = path.join(dir, `ai-summary-${path.basename(file)}.md`.replace(/[^\w.-]+/g, '_'));
                const body = [
                    `# AI summary: ${path.basename(file).replace(/[<>[\]`*_]/g, '')}`,
                    '',
                    `> Generated by the local model \`${ai.model}\` from per-window statistics. Check it against the data before relying on it.`,
                    '',
                    sanitizeModelText(text),
                    '',
                ].join('\n');
                fs.writeFileSync(out, body, 'utf-8');
                await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(out));
            } catch (err) {
                vscode.window.showErrorMessage(`AI summary failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
        vscode.commands.registerCommand('arm-sds.aiSuggestLabels', async (arg?: unknown) => {
            try {
                const ai = resolveAiConfig();
                const file = await pickRecording(arg, 'Suggest labels with AI');
                if (!file) { return; }
                const rec = loadRecording(file, configManager);
                const windows = featureWindows(rec.samples, rec.channels, rec.labels.labels);
                if (windows.every(w => w.label !== undefined)) {
                    void vscode.window.showInformationMessage('The whole recording is already labeled.');
                    return;
                }
                const prompt = buildSuggestPrompt(rec.stream, rec.channels, windows, rec.labels.categories);
                const text = await withAi(`Asking ${ai.model} for label suggestions…`,
                    signal => generate({ ...ai, prompt, system: SUGGEST_SYSTEM, json: true, signal }));
                if (text === undefined) { return; }

                const range = { start: rec.samples[0].timeSeconds, end: rec.samples[rec.samples.length - 1].timeSeconds };
                const suggestions = parseSuggestions(text, range, rec.labels);
                if (suggestions.length === 0) {
                    void vscode.window.showInformationMessage('The model made no usable suggestions (unknown categories, overlaps with your labels or low confidence are dropped).');
                    return;
                }
                const counts = new Map<string, number>();
                suggestions.forEach(s => counts.set(s.category, (counts.get(s.category) ?? 0) + 1));
                const choice = await vscode.window.showInformationMessage(
                    `${suggestions.length} label suggestion(s): ${[...counts].map(([c, n]) => `${n}× ${c}`).join(', ')}. Add them? They are marked "AI suggestion" in the notes and can be edited or deleted in the viewer.`,
                    { modal: true },
                    'Add Labels'
                );
                if (choice !== 'Add Labels') { return; }

                // Re-read in case labels changed while the model was running.
                let set = loadLabelSet(file);
                for (const s of parseSuggestions(JSON.stringify({ segments: suggestions.map(x => ({ start: x.startTimeSeconds, end: x.endTimeSeconds, category: x.category, confidence: x.confidence })) }), range, set, 0)) {
                    set = addLabel(set, { ...s, notes: `AI suggestion (${ai.model}, confidence ${s.confidence.toFixed(2)})` }).set;
                }
                saveLabelSet(file, set);
                await vscode.commands.executeCommand('arm-sds.openViewer', file);
            } catch (err) {
                vscode.window.showErrorMessage(`AI label suggestions failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
    );
}
