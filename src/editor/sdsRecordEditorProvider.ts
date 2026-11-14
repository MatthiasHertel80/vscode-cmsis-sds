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
 * SDS Record Editor: a custom editor that lists the records of an .sds file
 * and lets the user delete records, trim to a range and shift timestamps.
 *
 * Every change goes through VS Code's edit stack, so Undo/Redo, Save, Revert,
 * dirty state and hot-exit backups behave like in any other editor.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { SdsioConfigManager } from '../controller/sdsioConfigManager';
import { SDS_METADATA_EXTENSION, SdsContentValue, SdsRecord, parseMetadataFile, parseSdsBuffer } from '../sds';
import { buildViewerWebviewHtml, resolveMetadataPathForSdsFile } from '../viewer/viewerPanelUtils';
import { WebviewMessage } from '../webview/protocol';
import {
    MAX_EDITABLE_FILE_BYTES,
    deleteRecords,
    indexAtTime,
    pageRows,
    rebaseTimestamps,
    serializeRecords,
    trimRecords,
    writeFileAtomic,
} from './recordModel';

export class SdsRecordDocument implements vscode.CustomDocument {
    private readonly onDidDisposeEmitter = new vscode.EventEmitter<void>();
    public readonly onDidDispose = this.onDidDisposeEmitter.event;

    private readonly onDidChangeRecordsEmitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeRecords = this.onDidChangeRecordsEmitter.event;

    private constructor(
        public readonly uri: vscode.Uri,
        public records: SdsRecord[],
        public warnings: string[],
    ) { }

    static load(uri: vscode.Uri, backupPath?: string): SdsRecordDocument {
        const { records, warnings } = SdsRecordDocument.read(backupPath ?? uri.fsPath);
        return new SdsRecordDocument(uri, records, warnings);
    }

    private static read(filePath: string): { records: SdsRecord[]; warnings: string[] } {
        const size = fs.statSync(filePath).size;
        if (size > MAX_EDITABLE_FILE_BYTES) {
            throw new Error(`File is ${Math.round(size / 1048576)} MB; the record editor opens files up to ${MAX_EDITABLE_FILE_BYTES / 1048576} MB.`);
        }
        const parsed = parseSdsBuffer(fs.readFileSync(filePath), filePath, { strict: false });
        const warnings = (parsed.warnings ?? []).map(w => `${w}. Saving keeps only the complete records shown here.`);
        return { records: parsed.records, warnings };
    }

    replaceRecords(records: SdsRecord[]): void {
        this.records = records;
        this.onDidChangeRecordsEmitter.fire();
    }

    reload(): void {
        const { records, warnings } = SdsRecordDocument.read(this.uri.fsPath);
        this.warnings = warnings;
        this.replaceRecords(records);
    }

    saveTo(filePath: string): void {
        writeFileAtomic(filePath, serializeRecords(this.records));
    }

    dispose(): void {
        this.onDidDisposeEmitter.fire();
        this.onDidDisposeEmitter.dispose();
        this.onDidChangeRecordsEmitter.dispose();
    }
}

export class SdsRecordEditorProvider implements vscode.CustomEditorProvider<SdsRecordDocument> {
    public static readonly viewType = 'arm-sds.recordEditor';

    private readonly onDidChangeCustomDocumentEmitter = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<SdsRecordDocument>>();
    public readonly onDidChangeCustomDocument = this.onDidChangeCustomDocumentEmitter.event;

    public static register(context: vscode.ExtensionContext, configManager?: SdsioConfigManager): vscode.Disposable {
        return vscode.window.registerCustomEditorProvider(
            SdsRecordEditorProvider.viewType,
            new SdsRecordEditorProvider(context.extensionUri, configManager),
            { supportsMultipleEditorsPerDocument: true, webviewOptions: { retainContextWhenHidden: false } }
        );
    }

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly configManager?: SdsioConfigManager,
    ) { }

    openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext): SdsRecordDocument {
        return SdsRecordDocument.load(uri, openContext.backupId);
    }

    resolveCustomEditor(document: SdsRecordDocument, panel: vscode.WebviewPanel): void {
        const { tickFrequency, content, metadataPath } = this.loadMetadata(document.uri.fsPath);
        panel.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
        panel.webview.html = buildViewerWebviewHtml({
            webview: panel.webview,
            extensionUri: this.extensionUri,
            styleFile: 'recordEditorWebview.css',
            scriptFile: 'recordEditorWebview.js',
            title: 'SDS Record Editor',
            initialState: {
                fileName: path.basename(document.uri.fsPath),
                total: document.records.length,
                tickFrequency,
                metadataPath: metadataPath ?? null,
                warnings: document.warnings,
                rows: pageRows(document.records, 0, 100, tickFrequency, content),
            },
        });

        const postState = () => {
            void panel.webview.postMessage({ command: 'documentChanged', payload: { total: document.records.length, warnings: document.warnings } });
        };
        const changeSubscription = document.onDidChangeRecords(postState);
        panel.onDidDispose(() => changeSubscription.dispose());

        panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
            try {
                this.handleMessage(document, panel, message, tickFrequency, content);
            } catch (err) {
                void vscode.window.showErrorMessage(`SDS Record Editor: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
    }

    private loadMetadata(sdsPath: string): { tickFrequency: number; content?: SdsContentValue[]; metadataPath?: string | undefined } {
        const metadataPath = resolveMetadataPathForSdsFile(sdsPath, SDS_METADATA_EXTENSION, this.configManager);
        if (!metadataPath || !fs.existsSync(metadataPath)) {
            return { tickFrequency: 1000, metadataPath };
        }
        try {
            const metadata = parseMetadataFile(metadataPath, { sdsFilePath: sdsPath });
            return { tickFrequency: metadata.sds['tick-frequency'] ?? 1000, content: metadata.sds.content, metadataPath };
        } catch {
            return { tickFrequency: 1000, metadataPath };
        }
    }

    private handleMessage(
        document: SdsRecordDocument,
        panel: vscode.WebviewPanel,
        message: WebviewMessage,
        tickFrequency: number,
        content: SdsContentValue[] | undefined
    ): void {
        const payload = (message.payload ?? {}) as Record<string, unknown>;
        switch (message.command) {
            case 'page': {
                let offset = payload.offset;
                if (typeof payload.timeSeconds === 'number' && Number.isFinite(payload.timeSeconds)) {
                    const size = typeof payload.limit === 'number' ? payload.limit : 100;
                    const index = indexAtTime(document.records, payload.timeSeconds, tickFrequency);
                    offset = Math.floor(index / size) * size;
                }
                void panel.webview.postMessage({
                    command: 'page',
                    requestId: message.requestId,
                    payload: {
                        offset,
                        total: document.records.length,
                        rows: pageRows(document.records, offset, payload.limit, tickFrequency, content),
                    },
                });
                return;
            }
            case 'delete': {
                const count = Array.isArray(payload.indices) ? payload.indices.length : 0;
                this.applyEdit(document, deleteRecords(document.records, payload.indices), `Delete ${count} record${count === 1 ? '' : 's'}`);
                return;
            }
            case 'trim':
                this.applyEdit(document, trimRecords(document.records, payload.start, payload.end), 'Trim records');
                return;
            case 'rebase':
                this.applyEdit(document, rebaseTimestamps(document.records, payload.startTicks), 'Shift timestamps');
                return;
            case 'save':
                void vscode.commands.executeCommand('workbench.action.files.save');
                return;
        }
    }

    private applyEdit(document: SdsRecordDocument, next: SdsRecord[], label: string): void {
        const previous = document.records;
        document.replaceRecords(next);
        this.onDidChangeCustomDocumentEmitter.fire({
            document,
            label,
            undo: () => document.replaceRecords(previous),
            redo: () => document.replaceRecords(next),
        });
    }

    async saveCustomDocument(document: SdsRecordDocument): Promise<void> {
        document.saveTo(document.uri.fsPath);
    }

    async saveCustomDocumentAs(document: SdsRecordDocument, destination: vscode.Uri): Promise<void> {
        document.saveTo(destination.fsPath);
    }

    async revertCustomDocument(document: SdsRecordDocument): Promise<void> {
        document.reload();
    }

    async backupCustomDocument(document: SdsRecordDocument, context: vscode.CustomDocumentBackupContext): Promise<vscode.CustomDocumentBackup> {
        const target = context.destination.fsPath;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        document.saveTo(target);
        return {
            id: target,
            delete: () => fs.rmSync(target, { force: true }),
        };
    }
}
