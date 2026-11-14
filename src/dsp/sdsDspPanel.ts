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
 * DSP Pipeline panel: build a chain of filters for one channel of a sensor
 * recording, preview the result on the real data and export it as C code for
 * CMSIS-DSP.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import type { SdsioConfigManager } from '../controller/sdsioConfigManager';
import { SDS_METADATA_EXTENSION, SdsMetadata, decodeAllRecords, detectMediaType, parseMetadataFile, parseSdsFile } from '../sds';
import { buildViewerWebviewHtml, resolveMetadataPathForSdsFile } from '../viewer/viewerPanelUtils';
import { WebviewMessage } from '../webview/protocol';
import { BLOCK_TYPES, DspPipeline, runPipeline, validatePipeline } from './pipeline';
import { generateC } from './cExport';

const PREVIEW_POINTS = 2000;

export interface PreviewPoint {
    t: number;
    v: number;
    series: 'input' | 'output';
}

/** Min/max decimation that keeps peaks, for both series on the same time grid. */
export function decimatePair(time: ArrayLike<number>, input: ArrayLike<number>, output: ArrayLike<number>, maxBuckets: number): PreviewPoint[] {
    const n = time.length;
    const points: PreviewPoint[] = [];
    const bucket = Math.max(1, Math.ceil(n / Math.max(1, maxBuckets)));
    for (let start = 0; start < n; start += bucket) {
        const end = Math.min(n, start + bucket);
        for (const [series, values] of [['input', input], ['output', output]] as const) {
            let lo = start;
            let hi = start;
            for (let i = start; i < end; i++) {
                if (values[i] < values[lo]) { lo = i; }
                if (values[i] > values[hi]) { hi = i; }
            }
            for (const i of lo === hi ? [lo] : lo < hi ? [lo, hi] : [hi, lo]) {
                points.push({ t: time[i], v: values[i], series });
            }
        }
    }
    return points;
}

interface LoadedFile {
    sdsFilePath: string;
    metadata: SdsMetadata;
    channels: string[];
    sampleRate: number;
}

export class SdsDspPanel {
    public static readonly viewType = 'arm-sds.dspPipeline';
    private static current: SdsDspPanel | undefined;

    private loaded: LoadedFile | undefined;
    private readonly disposables: vscode.Disposable[] = [];

    public static async createOrShow(extensionUri: vscode.Uri, configManager?: SdsioConfigManager, sdsFilePath?: string): Promise<void> {
        if (SdsDspPanel.current) {
            SdsDspPanel.current.panel.reveal();
            if (sdsFilePath) {
                SdsDspPanel.current.selectFile(sdsFilePath);
            }
            return;
        }
        const panel = vscode.window.createWebviewPanel(SdsDspPanel.viewType, 'SDS DSP Pipeline', vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [extensionUri],
        });
        const files = (await vscode.workspace.findFiles('**/*.sds', '**/node_modules/**')).map(u => u.fsPath).sort();
        SdsDspPanel.current = new SdsDspPanel(panel, extensionUri, files, configManager, sdsFilePath ?? files[0]);
    }

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        files: string[],
        private readonly configManager: SdsioConfigManager | undefined,
        initialFile: string | undefined,
    ) {
        panel.iconPath = new vscode.ThemeIcon('pulse');
        let initialError: string | undefined;
        try {
            if (initialFile) {
                this.loaded = this.load(initialFile);
            }
        } catch (err) {
            initialError = err instanceof Error ? err.message : String(err);
        }
        panel.webview.html = buildViewerWebviewHtml({
            webview: panel.webview,
            extensionUri,
            styleFile: 'dspWebview.css',
            scriptFile: 'dspWebview.js',
            title: 'SDS DSP Pipeline',
            initialState: {
                files: files.map(f => ({ path: f, label: vscode.workspace.asRelativePath(f) })),
                file: this.fileState(),
                blockTypes: BLOCK_TYPES,
                error: initialError ?? null,
            },
        });
        panel.onDidDispose(() => this.dispose(), null, this.disposables);
        panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
            this.handleMessage(message).catch(err => {
                void this.panel.webview.postMessage({ command: 'error', message: err instanceof Error ? err.message : String(err) });
            });
        }, null, this.disposables);
    }

    private fileState() {
        return this.loaded
            ? { sdsFilePath: this.loaded.sdsFilePath, channels: this.loaded.channels, sampleRate: this.loaded.sampleRate }
            : null;
    }

    private load(sdsFilePath: string): LoadedFile {
        const metadataPath = resolveMetadataPathForSdsFile(sdsFilePath, SDS_METADATA_EXTENSION, this.configManager);
        if (!metadataPath || !fs.existsSync(metadataPath)) {
            throw new Error(`${path.basename(sdsFilePath)} has no .sds.yml metadata; the pipeline needs channel types and the sample rate.`);
        }
        const metadata = parseMetadataFile(metadataPath, { sdsFilePath, inferMissingSampleFrequency: true });
        if (detectMediaType(metadata) !== 'sensor') {
            throw new Error(`${path.basename(sdsFilePath)} is a ${detectMediaType(metadata)} stream; the DSP pipeline works on sensor channels.`);
        }
        const sampleRate = metadata.sds['sample-frequency'];
        if (!(sampleRate > 0)) {
            throw new Error('The metadata has no valid sample-frequency.');
        }
        return { sdsFilePath, metadata, channels: metadata.sds.content.map((c, i) => c.value ?? `ch${i}`), sampleRate };
    }

    private selectFile(sdsFilePath: string): void {
        try {
            this.loaded = this.load(sdsFilePath);
            void this.panel.webview.postMessage({ command: 'fileLoaded', payload: this.fileState() });
        } catch (err) {
            this.loaded = undefined;
            void this.panel.webview.postMessage({ command: 'fileLoaded', payload: null, error: err instanceof Error ? err.message : String(err) });
        }
    }

    private async handleMessage(message: WebviewMessage): Promise<void> {
        const payload = (message.payload ?? {}) as Record<string, unknown>;
        switch (message.command) {
            case 'selectFile':
                if (typeof payload.sdsFilePath === 'string') {
                    this.selectFile(payload.sdsFilePath);
                }
                return;
            case 'run':
                this.run(message.requestId, payload);
                return;
            case 'exportC':
                await this.exportC(payload.pipeline);
                return;
            case 'savePipeline':
                await this.savePipeline(payload.pipeline);
                return;
            case 'loadPipeline':
                await this.loadPipeline();
                return;
        }
    }

    private run(requestId: unknown, payload: Record<string, unknown>): void {
        const loaded = this.loaded;
        if (!loaded) {
            return;
        }
        const channel = typeof payload.channel === 'string' && loaded.channels.includes(payload.channel) ? payload.channel : loaded.channels[0];
        let pipeline: DspPipeline;
        try {
            pipeline = validatePipeline({ ...(payload.pipeline as object), sampleRate: loaded.sampleRate });
        } catch (err) {
            void this.panel.webview.postMessage({ command: 'result', requestId, error: err instanceof Error ? err.message : String(err) });
            return;
        }
        const samples = decodeAllRecords(parseSdsFile(loaded.sdsFilePath, { strict: false }), loaded.metadata);
        const time = samples.map(s => s.timeSeconds);
        const input = samples.map(s => s.values[channel] ?? NaN);
        const output = runPipeline(pipeline, input);
        void this.panel.webview.postMessage({
            command: 'result',
            requestId,
            payload: { channel, points: decimatePair(time, input, output, PREVIEW_POINTS), samples: samples.length },
        });
    }

    private async exportC(raw: unknown): Promise<void> {
        const pipeline = validatePipeline({ ...(raw as object), sampleRate: this.loaded?.sampleRate });
        const generated = generateC(pipeline);
        const target = await vscode.window.showOpenDialog({
            canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            openLabel: 'Export C here', title: `Export ${generated.sourceName} and ${generated.headerName}`,
        });
        const dir = target?.[0]?.fsPath;
        if (!dir) {
            return;
        }
        const files = [generated.sourceName, generated.headerName].map(f => path.join(dir, f));
        const existing = files.filter(f => fs.existsSync(f));
        if (existing.length > 0) {
            const answer = await vscode.window.showWarningMessage(
                `Overwrite ${existing.map(f => path.basename(f)).join(' and ')}?`, { modal: true }, 'Overwrite');
            if (answer !== 'Overwrite') {
                return;
            }
        }
        fs.writeFileSync(files[0], generated.source, 'utf-8');
        fs.writeFileSync(files[1], generated.header, 'utf-8');
        const open = await vscode.window.showInformationMessage(
            `Exported ${generated.sourceName} and ${generated.headerName}. Add CMSIS-DSP to the project and call ${pipeline.name}_init() once, then ${pipeline.name}_process() per block.`,
            'Open source'
        );
        if (open) {
            await vscode.window.showTextDocument(vscode.Uri.file(files[0]));
        }
    }

    private async savePipeline(raw: unknown): Promise<void> {
        const pipeline = validatePipeline({ ...(raw as object), sampleRate: this.loaded?.sampleRate });
        const target = await vscode.window.showSaveDialog({
            filters: { 'SDS DSP pipeline': ['json'] },
            ...(this.loaded ? { defaultUri: vscode.Uri.file(path.join(path.dirname(this.loaded.sdsFilePath), `${pipeline.name}.sdspipe.json`)) } : {}),
        });
        if (target) {
            fs.writeFileSync(target.fsPath, JSON.stringify(pipeline, null, 2) + '\n', 'utf-8');
        }
    }

    private async loadPipeline(): Promise<void> {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'SDS DSP pipeline': ['json'] } });
        const file = picked?.[0]?.fsPath;
        if (!file) {
            return;
        }
        if (fs.statSync(file).size > 1024 * 1024) {
            throw new Error('Pipeline file is larger than 1 MB.');
        }
        const pipeline = validatePipeline(JSON.parse(fs.readFileSync(file, 'utf-8')));
        if (this.loaded && pipeline.sampleRate !== this.loaded.sampleRate) {
            void vscode.window.showWarningMessage(
                `The pipeline was designed for ${pipeline.sampleRate} Hz; the current recording runs at ${this.loaded.sampleRate} Hz. Filters are redesigned for ${this.loaded.sampleRate} Hz.`);
        }
        void this.panel.webview.postMessage({ command: 'pipelineLoaded', payload: pipeline });
    }

    private dispose(): void {
        SdsDspPanel.current = undefined;
        while (this.disposables.length) {
            this.disposables.pop()?.dispose();
        }
    }
}
