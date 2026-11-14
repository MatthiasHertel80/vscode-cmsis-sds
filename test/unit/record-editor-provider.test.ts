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
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    executeCommand: vi.fn(),
}));

vi.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners: Array<(e: T) => void> = [];
        event = (listener: (e: T) => void) => {
            this.listeners.push(listener);
            return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
        };
        fire(e: T) { this.listeners.forEach(l => l(e)); }
        dispose() { this.listeners = []; }
    }
    class Uri {
        constructor(public readonly fsPath: string) { }
        static file(p: string) { return new Uri(p); }
        static joinPath(base: Uri, ...parts: string[]) { return new Uri([base.fsPath, ...parts].join('/')); }
    }
    return {
        EventEmitter,
        Uri,
        window: { showErrorMessage: mocks.showErrorMessage, registerCustomEditorProvider: vi.fn() },
        commands: { executeCommand: mocks.executeCommand },
    };
});

import * as vscode from 'vscode';
import { writeSdsFile, parseSdsFile } from '../../src/sds';
import { SdsRecordEditorProvider } from '../../src/editor/sdsRecordEditorProvider';

type Handler = (message: unknown) => void;

function fakePanel() {
    const handlers: Handler[] = [];
    const posted: Array<{ command: string; payload?: Record<string, unknown> }> = [];
    return {
        posted,
        send: (message: unknown) => handlers.forEach(h => h(message)),
        panel: {
            webview: {
                options: {},
                html: '',
                cspSource: 'vscode-resource:',
                asWebviewUri: (u: { fsPath: string }) => u.fsPath,
                postMessage: (m: { command: string }) => { posted.push(m); return Promise.resolve(true); },
                onDidReceiveMessage: (h: Handler) => { handlers.push(h); return { dispose() { /* noop */ } }; },
            },
            onDidDispose: () => ({ dispose() { /* noop */ } }),
        },
    };
}

let dir: string;
let file: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-record-editor-'));
    file = path.join(dir, 'Acc.0.sds');
    writeSdsFile(file, Array.from({ length: 10 }, (_, i) => ({ timestamp: i * 10, dataSize: 1, data: Buffer.from([i]) })));
    mocks.showErrorMessage.mockReset();
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('SdsRecordEditorProvider', () => {
    it('applies edits through the undo stack and saves atomically', async () => {
        const provider = new SdsRecordEditorProvider(vscode.Uri.file('/ext'));
        const edits: Array<{ label: string; undo: () => void; redo: () => void }> = [];
        provider.onDidChangeCustomDocument(e => edits.push(e as never));

        const document = provider.openCustomDocument(vscode.Uri.file(file), { backupId: undefined, untitledDocumentData: undefined });
        const view = fakePanel();
        provider.resolveCustomEditor(document, view.panel as never);
        expect(view.panel.webview.html).toContain('recordEditorWebview.js');

        view.send({ command: 'delete', payload: { indices: [0, 1] } });
        view.send({ command: 'trim', payload: { start: 0, end: 4 } });
        expect(document.records.map(r => r.data[0])).toEqual([2, 3, 4, 5, 6]);
        expect(edits.map(e => e.label)).toEqual(['Delete 2 records', 'Trim records']);
        expect(view.posted.filter(m => m.command === 'documentChanged').map(m => m.payload?.total)).toEqual([8, 5]);

        edits[1].undo();
        expect(document.records).toHaveLength(8);
        edits[1].redo();
        expect(document.records).toHaveLength(5);

        // Nothing is written until the user saves.
        expect(parseSdsFile(file).records).toHaveLength(10);
        await provider.saveCustomDocument(document);
        expect(parseSdsFile(file).records.map(r => r.data[0])).toEqual([2, 3, 4, 5, 6]);
        expect(fs.readdirSync(dir)).toEqual(['Acc.0.sds']);
    });

    it('rejects invalid edits with an error message and leaves the document unchanged', () => {
        const provider = new SdsRecordEditorProvider(vscode.Uri.file('/ext'));
        const document = provider.openCustomDocument(vscode.Uri.file(file), { backupId: undefined, untitledDocumentData: undefined });
        const view = fakePanel();
        provider.resolveCustomEditor(document, view.panel as never);

        view.send({ command: 'trim', payload: { start: 'NaN', end: 3 } });
        view.send({ command: 'delete', payload: { indices: Array.from({ length: 10 }, (_, i) => i) } });
        expect(mocks.showErrorMessage).toHaveBeenCalledTimes(2);
        expect(document.records).toHaveLength(10);
    });

    it('restores from a hot-exit backup and reverts to the saved file', async () => {
        const provider = new SdsRecordEditorProvider(vscode.Uri.file('/ext'));
        const document = provider.openCustomDocument(vscode.Uri.file(file), { backupId: undefined, untitledDocumentData: undefined });
        const view = fakePanel();
        provider.resolveCustomEditor(document, view.panel as never);
        view.send({ command: 'delete', payload: { indices: [9] } });

        const backupPath = path.join(dir, 'backup', 'acc-backup');
        const backup = await provider.backupCustomDocument(document, { destination: vscode.Uri.file(backupPath) } as never);
        const restored = provider.openCustomDocument(vscode.Uri.file(file), { backupId: backup.id, untitledDocumentData: undefined });
        expect(restored.records).toHaveLength(9);
        expect(restored.uri.fsPath).toBe(file);

        await provider.revertCustomDocument(restored);
        expect(restored.records).toHaveLength(10);
        backup.delete();
        expect(fs.existsSync(backupPath)).toBe(false);
    });

    it('serves pages and jumps to a time', () => {
        const provider = new SdsRecordEditorProvider(vscode.Uri.file('/ext'));
        const document = provider.openCustomDocument(vscode.Uri.file(file), { backupId: undefined, untitledDocumentData: undefined });
        const view = fakePanel();
        provider.resolveCustomEditor(document, view.panel as never);
        view.send({ command: 'page', requestId: 7, payload: { offset: 0, limit: 4, timeSeconds: 0.065 } });
        const page = view.posted.find(m => m.command === 'page') as { requestId?: number; payload: { offset: number; rows: Array<{ index: number }> } } | undefined;
        expect(page?.requestId).toBe(7);
        expect(page?.payload.offset).toBe(4);
        expect(page?.payload.rows.map(r => r.index)).toEqual([4, 5, 6, 7]);
    });
});
