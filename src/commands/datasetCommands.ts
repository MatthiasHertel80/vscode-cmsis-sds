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
import { SDS_METADATA_EXTENSION } from '../sds';
import { resolveMetadataPathForSdsFile } from '../viewer/viewerPanelUtils';
import { labelsPathFor } from '../labeling/labelStore';
import { DEFAULT_RATIOS, SPLITS, SplitRatios, exportDataset, parseRatios } from '../dataset/datasetExport';

export interface RegisterDatasetCommandsArgs {
    context: vscode.ExtensionContext;
    configManager: SdsioConfigManager;
}

function parseOptionalSeconds(text: string): number | undefined | string {
    if (text.trim() === '') {
        return undefined;
    }
    const value = Number(text);
    return Number.isFinite(value) && value > 0 ? value : 'Enter a positive number of seconds, or leave empty.';
}

export function registerDatasetCommands(args: RegisterDatasetCommandsArgs): void {
    const { context, configManager } = args;

    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.exportDataset', async () => {
            try {
                const files = (await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**'))
                    .map(uri => uri.fsPath)
                    .filter(file => fs.existsSync(labelsPathFor(file)))
                    .sort();
                if (files.length === 0) {
                    void vscode.window.showInformationMessage('No labeled SDS recordings found. Add labels in the SDS Viewer first.');
                    return;
                }

                const picked = await vscode.window.showQuickPick(
                    files.map(file => ({
                        label: path.basename(file),
                        description: vscode.workspace.asRelativePath(path.dirname(file)),
                        picked: true,
                        file,
                    })),
                    { canPickMany: true, title: 'Export Labeled Dataset (1/4): recordings' }
                );
                if (!picked || picked.length === 0) {
                    return;
                }

                const splitBy = await vscode.window.showQuickPick([
                    { label: 'By recording', description: 'recommended: no leakage between splits', value: 'recording' as const },
                    { label: 'By label', description: 'for few recordings; neighbouring examples may leak', value: 'label' as const },
                ], { title: 'Export Labeled Dataset (2/4): split' });
                if (!splitBy) {
                    return;
                }

                const ratiosText = await vscode.window.showInputBox({
                    title: 'Export Labeled Dataset (3/4): train/val/test shares and seed',
                    prompt: 'Shares, then optionally a seed: "70/15/15 42"',
                    value: `${DEFAULT_RATIOS.train * 100}/${DEFAULT_RATIOS.val * 100}/${DEFAULT_RATIOS.test * 100} 42`,
                    validateInput: value => {
                        const [shares, seed, ...extra] = value.trim().split(/\s+/);
                        if (extra.length > 0) { return 'Use the form "70/15/15 42".'; }
                        const ratios = parseRatios(shares ?? '');
                        if (typeof ratios === 'string') { return ratios; }
                        if (seed !== undefined && !Number.isSafeInteger(Number(seed))) { return 'The seed must be an integer.'; }
                        return undefined;
                    },
                });
                if (ratiosText === undefined) {
                    return;
                }
                const [sharesText, seedText] = ratiosText.trim().split(/\s+/);
                const ratios = parseRatios(sharesText ?? '') as SplitRatios;
                const seed = seedText !== undefined ? Number(seedText) : 42;

                const windowText = await vscode.window.showInputBox({
                    title: 'Export Labeled Dataset (4/4): window length for sensor streams',
                    prompt: 'Seconds per example; leave empty to export each label as one example',
                    value: '',
                    validateInput: value => {
                        const parsed = parseOptionalSeconds(value);
                        return typeof parsed === 'string' ? parsed : undefined;
                    },
                });
                if (windowText === undefined) {
                    return;
                }
                const windowSeconds = parseOptionalSeconds(windowText) as number | undefined;

                const target = await vscode.window.showOpenDialog({
                    canSelectFiles: false,
                    canSelectFolders: true,
                    canSelectMany: false,
                    openLabel: 'Export here',
                    title: 'Choose an empty output folder',
                    ...(vscode.workspace.workspaceFolders?.[0] ? { defaultUri: vscode.workspace.workspaceFolders[0].uri } : {}),
                });
                const outputDir = target?.[0]?.fsPath;
                if (!outputDir) {
                    return;
                }
                let overwrite = false;
                if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
                    const answer = await vscode.window.showWarningMessage(
                        `${outputDir} is not empty. Existing files with the same names are overwritten.`,
                        { modal: true },
                        'Export anyway'
                    );
                    if (answer !== 'Export anyway') {
                        return;
                    }
                    overwrite = true;
                }

                const result = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: 'Exporting SDS dataset…' },
                    async () => exportDataset({
                        sources: picked.map(p => ({
                            sdsFilePath: p.file,
                            metadataPath: resolveMetadataPathForSdsFile(p.file, SDS_METADATA_EXTENSION, configManager),
                        })),
                        outputDir,
                        seed,
                        ratios,
                        splitBy: splitBy.value,
                        windowSeconds,
                        overwrite,
                    })
                );

                const summary = SPLITS
                    .map(split => `${split} ${Object.values(result.counts[split]).reduce((a, b) => a + b, 0)}`)
                    .join(', ');
                const action = await vscode.window.showInformationMessage(
                    `Exported ${result.rows.length} examples (${summary}).${result.warnings.length ? ` ${result.warnings.length} warning(s), see dataset.json.` : ''}`,
                    'Reveal in Explorer'
                );
                if (action === 'Reveal in Explorer') {
                    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(outputDir, 'manifest.csv')));
                }
            } catch (err) {
                vscode.window.showErrorMessage(`Dataset export failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        })
    );
}
