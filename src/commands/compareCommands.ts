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
import { SDS_FILE_MATCHER } from '../webview/utilities';
import { compareRecordings, renderCompareMarkdown } from '../compare/sdsCompare';

export interface RegisterCompareCommandsArgs {
    context: vscode.ExtensionContext;
    configManager: SdsioConfigManager;
}

function pathFromArg(arg: unknown): string | undefined {
    if (typeof arg === 'string') {
        return arg;
    }
    if (arg instanceof vscode.Uri) {
        return arg.fsPath;
    }
    if (arg && typeof arg === 'object' && 'filePath' in arg && typeof (arg as { filePath: unknown }).filePath === 'string') {
        return (arg as { filePath: string }).filePath;
    }
    return undefined;
}

/** Orders candidates so recordings of the same stream come first, then by path. */
export function rankCandidates(first: string, files: string[]): string[] {
    const stream = path.basename(first).match(SDS_FILE_MATCHER)?.[1];
    const sameStream = (f: string) => stream !== undefined && path.basename(f).match(SDS_FILE_MATCHER)?.[1] === stream;
    return files
        .filter(f => path.resolve(f) !== path.resolve(first))
        .sort((x, y) => Number(sameStream(y)) - Number(sameStream(x)) || x.localeCompare(y));
}

export function registerCompareCommands(args: RegisterCompareCommandsArgs): void {
    const { context, configManager } = args;

    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.compareRecordings', async (arg?: unknown, selection?: unknown[]) => {
            try {
                // Explorer multi-select passes the clicked item plus the whole selection.
                const selected = Array.isArray(selection) ? selection.map(pathFromArg).filter((p): p is string => !!p) : [];
                let first: string | undefined = selected[0] ?? pathFromArg(arg);
                let second: string | undefined = selected.length >= 2 ? selected[1] : undefined;

                const files = (await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**')).map(u => u.fsPath);
                if (!first) {
                    const pick = await vscode.window.showQuickPick(
                        [...files].sort().map(f => ({ label: path.basename(f), description: vscode.workspace.asRelativePath(path.dirname(f)), f })),
                        { title: 'Compare SDS Recordings: choose recording A' }
                    );
                    first = pick?.f;
                    if (!first) { return; }
                }
                if (!second) {
                    const candidates = rankCandidates(first, files);
                    if (candidates.length === 0) {
                        void vscode.window.showInformationMessage('No other SDS recording found in the workspace to compare with.');
                        return;
                    }
                    const pick = await vscode.window.showQuickPick(
                        candidates.map(f => ({ label: path.basename(f), description: vscode.workspace.asRelativePath(path.dirname(f)), f })),
                        { title: `Compare ${path.basename(first)} with…` }
                    );
                    second = pick?.f;
                    if (!second) { return; }
                }

                const a = first;
                const b = second;
                const report = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: 'Comparing SDS recordings…' },
                    async () => compareRecordings(
                        { sdsFilePath: a, metadataPath: resolveMetadataPathForSdsFile(a, SDS_METADATA_EXTENSION, configManager) },
                        { sdsFilePath: b, metadataPath: resolveMetadataPathForSdsFile(b, SDS_METADATA_EXTENSION, configManager) },
                    )
                );

                // A file in extension storage avoids an unsaved untitled editor.
                const dir = (context.storageUri ?? context.globalStorageUri).fsPath;
                fs.mkdirSync(dir, { recursive: true });
                const reportPath = path.join(dir, `compare-${path.basename(a)}-vs-${path.basename(b)}.md`.replace(/[^\w.-]+/g, '_'));
                fs.writeFileSync(reportPath, renderCompareMarkdown(report), 'utf-8');
                await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(reportPath));
            } catch (err) {
                vscode.window.showErrorMessage(`Comparison failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        })
    );
}
