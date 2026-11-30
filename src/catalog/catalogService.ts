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

/**
 * VS Code glue for the catalog: workspace scan, tag editing, search and the
 * dashboard panel.
 */

import * as path from 'path';
import * as vscode from 'vscode';

import type { SdsioConfigManager } from '../controller/sdsioConfigManager';
import { SDS_METADATA_EXTENSION } from '../sds';
import { buildViewerWebviewHtml, resolveMetadataPathForSdsFile } from '../viewer/viewerPanelUtils';
import { WebviewMessage } from '../webview/protocol';
import {
    CatalogEntry, allTags, buildCatalogEntry, loadTags, matchesQuery, normalizeTag, saveTags, setTagsFor, summarize, tagKey,
} from './catalog';

const MAX_SCAN_FILES = 5000;

function pathFromArg(arg: unknown): string | undefined {
    if (typeof arg === 'string') { return arg; }
    if (arg instanceof vscode.Uri) { return arg.fsPath; }
    if (arg && typeof arg === 'object' && 'filePath' in arg && typeof (arg as { filePath: unknown }).filePath === 'string') {
        return (arg as { filePath: string }).filePath;
    }
    return undefined;
}

function folderFor(filePath: string): vscode.WorkspaceFolder | undefined {
    return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
}

export async function scanCatalog(configManager: SdsioConfigManager | undefined): Promise<CatalogEntry[]> {
    const uris = await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**', MAX_SCAN_FILES);
    const tagCache = new Map<string, ReturnType<typeof loadTags>>();
    const entries: CatalogEntry[] = [];
    for (const uri of uris) {
        const filePath = uri.fsPath;
        const folder = folderFor(filePath);
        let tags: string[] = [];
        if (folder) {
            const root = folder.uri.fsPath;
            if (!tagCache.has(root)) { tagCache.set(root, loadTags(root)); }
            const key = tagKey(root, filePath);
            tags = key ? tagCache.get(root)?.[key] ?? [] : [];
        }
        entries.push(buildCatalogEntry({
            sdsFilePath: filePath,
            relativePath: vscode.workspace.asRelativePath(filePath),
            metadataPath: resolveMetadataPathForSdsFile(filePath, SDS_METADATA_EXTENSION, configManager),
            tags,
        }));
    }
    return entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export async function openRecording(entry: Pick<CatalogEntry, 'sdsFilePath' | 'mediaType'>): Promise<void> {
    const command = ['image', 'video', 'audio'].includes(entry.mediaType) ? 'arm-sds.openMediaViewer' : 'arm-sds.openViewer';
    await vscode.commands.executeCommand(command, entry.sdsFilePath);
}

/** Edits tags of one or more recordings; returns true when something was saved. */
export async function editTags(filePaths: string[]): Promise<boolean> {
    const byFolder = new Map<string, string[]>();
    for (const f of filePaths) {
        const folder = folderFor(f);
        if (!folder) {
            void vscode.window.showWarningMessage(`${path.basename(f)} is outside the workspace; tags are stored per workspace folder.`);
            continue;
        }
        byFolder.set(folder.uri.fsPath, [...(byFolder.get(folder.uri.fsPath) ?? []), f]);
    }
    if (byFolder.size === 0) { return false; }

    const known = new Set<string>();
    const current = new Set<string>();
    for (const [root, files] of byFolder) {
        const map = loadTags(root);
        allTags(map).forEach(t => known.add(t));
        for (const f of files) {
            const key = tagKey(root, f);
            (key ? map[key] ?? [] : []).forEach(t => current.add(t));
        }
    }

    const title = filePaths.length === 1 ? `Tags for ${path.basename(filePaths[0])}` : `Tags for ${filePaths.length} recordings`;
    const picks = await vscode.window.showQuickPick(
        [...known].sort().map(t => ({ label: t, picked: current.has(t) })),
        { title: `${title} (existing tags)`, canPickMany: true, placeHolder: 'Select tags, then press Enter to add new ones' }
    );
    if (!picks) { return false; }
    const extra = await vscode.window.showInputBox({
        title: `${title} (new tags)`,
        prompt: 'New tags, separated by commas or spaces (letters, digits, - _ . : /). Leave empty for none.',
        validateInput: v => v.split(/[,\s]+/).filter(Boolean).find(t => normalizeTag(t) === null)
            ? 'Tags may use letters, digits and - _ . : / (max. 40 characters).' : undefined,
    });
    if (extra === undefined) { return false; }
    const chosen = [...picks.map(p => p.label), ...extra.split(/[,\s]+/).filter(Boolean)];

    for (const [root, files] of byFolder) {
        let map = loadTags(root);
        for (const f of files) {
            const key = tagKey(root, f);
            if (key) { map = setTagsFor(map, key, chosen); }
        }
        saveTags(root, map);
    }
    return true;
}

export class SdsDashboardPanel {
    public static readonly viewType = 'arm-sds.dashboard';
    private static current: SdsDashboardPanel | undefined;
    private entries: CatalogEntry[] = [];
    private readonly disposables: vscode.Disposable[] = [];

    public static async createOrShow(extensionUri: vscode.Uri, configManager?: SdsioConfigManager): Promise<void> {
        if (SdsDashboardPanel.current) {
            SdsDashboardPanel.current.panel.reveal();
            await SdsDashboardPanel.current.refresh();
            return;
        }
        const panel = vscode.window.createWebviewPanel(SdsDashboardPanel.viewType, 'SDS Recordings Dashboard', vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [extensionUri],
        });
        const instance = new SdsDashboardPanel(panel, extensionUri, configManager);
        SdsDashboardPanel.current = instance;
        await instance.refresh();
    }

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        private readonly configManager: SdsioConfigManager | undefined,
    ) {
        panel.iconPath = new vscode.ThemeIcon('dashboard');
        panel.webview.html = buildViewerWebviewHtml({
            webview: panel.webview,
            extensionUri,
            styleFile: 'dashboardWebview.css',
            scriptFile: 'dashboardWebview.js',
            title: 'SDS Recordings Dashboard',
            initialState: {},
        });
        panel.onDidDispose(() => this.dispose(), null, this.disposables);
        panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
            this.handleMessage(message).catch(err => {
                void this.panel.webview.postMessage({ command: 'error', message: err instanceof Error ? err.message : String(err) });
            });
        }, null, this.disposables);
        const watcher = vscode.workspace.createFileSystemWatcher('**/{*.sds,*.sds.yml,*.labels.json,sds-tags.json}');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = () => {
            if (timer) { clearTimeout(timer); }
            timer = setTimeout(() => { void this.refresh(); }, 500);
        };
        this.disposables.push(watcher, watcher.onDidChange(schedule), watcher.onDidCreate(schedule), watcher.onDidDelete(schedule),
            new vscode.Disposable(() => timer && clearTimeout(timer)));
    }

    private async refresh(): Promise<void> {
        void this.panel.webview.postMessage({ command: 'loading' });
        this.entries = await scanCatalog(this.configManager);
        void this.panel.webview.postMessage({ command: 'catalog', payload: { entries: this.entries, summary: summarize(this.entries) } });
    }

    private find(payload: unknown): CatalogEntry | undefined {
        const p = (payload ?? {}) as { sdsFilePath?: unknown };
        return this.entries.find(e => e.sdsFilePath === p.sdsFilePath);
    }

    private async handleMessage(message: WebviewMessage): Promise<void> {
        switch (message.command) {
            case 'ready':
            case 'refresh':
                await this.refresh();
                return;
            case 'open': {
                const entry = this.find(message.payload);
                if (entry) { await openRecording(entry); }
                return;
            }
            case 'editTags': {
                const entry = this.find(message.payload);
                if (entry && await editTags([entry.sdsFilePath])) { await this.refresh(); }
                return;
            }
        }
    }

    private dispose(): void {
        SdsDashboardPanel.current = undefined;
        this.disposables.forEach(d => d.dispose());
    }
}

export interface RegisterCatalogCommandsArgs {
    context: vscode.ExtensionContext;
    configManager: SdsioConfigManager;
}

export function registerCatalogCommands({ context, configManager }: RegisterCatalogCommandsArgs): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.editTags', async (arg?: unknown, selection?: unknown[]) => {
            try {
                const selected = Array.isArray(selection) ? selection.map(pathFromArg).filter((p): p is string => !!p) : [];
                let files = selected.length > 0 ? selected : [pathFromArg(arg)].filter((p): p is string => !!p);
                if (files.length === 0) {
                    const uris = await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**', MAX_SCAN_FILES);
                    const picks = await vscode.window.showQuickPick(
                        uris.map(u => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(path.dirname(u.fsPath)), f: u.fsPath })),
                        { title: 'Edit tags: choose recordings', canPickMany: true }
                    );
                    files = picks?.map(p => p.f) ?? [];
                }
                if (files.length > 0 && await editTags(files)) {
                    void vscode.window.setStatusBarMessage('SDS tags saved to .vscode/sds-tags.json', 3000);
                }
            } catch (err) {
                vscode.window.showErrorMessage(`Editing tags failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
        vscode.commands.registerCommand('arm-sds.searchRecordings', async () => {
            try {
                const entries = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Window, title: 'Indexing SDS recordings…' },
                    () => scanCatalog(configManager)
                );
                if (entries.length === 0) {
                    void vscode.window.showInformationMessage('No SDS recordings found in the workspace.');
                    return;
                }
                type Item = vscode.QuickPickItem & { entry: CatalogEntry };
                const qp = vscode.window.createQuickPick<Item>();
                qp.title = 'Search SDS Recordings';
                qp.placeholder = 'Name, stream, channel, label category, description or #tag (all words must match)';
                qp.matchOnDescription = true;
                qp.matchOnDetail = true;
                const toItem = (e: CatalogEntry): Item => ({
                    label: path.basename(e.sdsFilePath),
                    description: `${e.mediaType} · ${e.durationSeconds.toFixed(1)} s · ${e.records} records`,
                    detail: [path.dirname(e.relativePath), e.tags.map(t => `#${t}`).join(' '), e.labelCount ? `${e.labelCount} labels` : '', e.problems.length ? `⚠ ${e.problems.join('; ')}` : '']
                        .filter(Boolean).join('  ·  '),
                    entry: e,
                });
                const update = () => {
                    // Own filtering so tags, channels and label categories are searchable too.
                    qp.items = entries.filter(e => matchesQuery(e, qp.value)).map(e => ({ ...toItem(e), alwaysShow: true }));
                };
                qp.onDidChangeValue(update);
                update();
                const picked = await new Promise<CatalogEntry | undefined>(resolve => {
                    qp.onDidAccept(() => { resolve(qp.selectedItems[0]?.entry); qp.hide(); });
                    qp.onDidHide(() => resolve(undefined));
                    qp.show();
                });
                qp.dispose();
                if (picked) { await openRecording(picked); }
            } catch (err) {
                vscode.window.showErrorMessage(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
        vscode.commands.registerCommand('arm-sds.openDashboard', async () => {
            try {
                await SdsDashboardPanel.createOrShow(context.extensionUri, configManager);
            } catch (err) {
                vscode.window.showErrorMessage(`Opening the dashboard failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
    );
}
