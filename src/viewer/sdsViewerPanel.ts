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
 * SDS Viewer Panel
 *
 * Provides a webview-based waveform viewer for SDS data files.
 * Renders interactive time-series charts with zoom and pan,
 * channel toggling, and statistics overlay.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import {
    parseSdsFile,
    decodeAllRecords,
    parseMetadataFile,
    getSdsFileStats,
    SdsMetadata,
    SDS_METADATA_EXTENSION,
    SdsDecodedSample,
    SdsParsedFile,
} from '../sds';
import { ViewerSettings } from './viewerSettings';
import { WebviewMessage } from '../webview/protocol';
import {
    buildViewerWebviewHtml,
    registerViewerWebview,
    registerFileRefresh,
    registerMetadataRefresh,
    registerSdsRefresh,
    readSdsAppend,
    resolveMetadataPathForSdsFile,
} from './viewerPanelUtils';
import type { SdsioConfigManager } from '../controller/sdsioConfigManager';
import {
    SdsLabelSet,
    addCategory,
    addLabel,
    emptyLabelSet,
    labelsPathFor,
    loadLabelSet,
    removeCategory,
    removeLabel,
    saveLabelSet,
    updateLabel,
} from '../labeling/labelStore';

type VisibleRangeRequest = {
    command: 'requestVisibleRangeData';
    requestId: number;
    payload: {
        rangeStart: number;
        rangeEnd: number;
        plotWidth: number;
        quality: 'low' | 'high';
    };
};

export class SdsViewerPanel {
    public static readonly viewType = 'arm-sds.viewer';
    private static readonly panels = new Map<string, SdsViewerPanel>();

    private readonly panel: vscode.WebviewPanel;
    private readonly extensionUri: vscode.Uri;
    private readonly disposables: vscode.Disposable[] = [];
    private webview: vscode.Webview | undefined;

    private readonly sdsFilePath: string;
    private readonly metadataPath: string | undefined;
    private decodedSamples: SdsDecodedSample[] = [];
    private channelNames: string[] = [];
    private stats: ReturnType<typeof getSdsFileStats> | undefined;
    private metadata: SdsMetadata | undefined;
    private hasViewerState = false;
    private labelSet: SdsLabelSet = emptyLabelSet();
    private parsedFile: SdsParsedFile | undefined;

    public static createOrShow(
        extensionUri: vscode.Uri,
        sdsFilePath: string,
        configManager?: SdsioConfigManager,
        metadataPath?: string
    ): SdsViewerPanel {
        const column = vscode.window.activeTextEditor
            ? vscode.window.activeTextEditor.viewColumn
            : undefined;

        // If panel already exists for this file, reveal it
        const existing = SdsViewerPanel.panels.get(sdsFilePath);
        if (existing) {
            existing.panel.reveal(column);
            return existing;
        }

        const panel = vscode.window.createWebviewPanel(
            SdsViewerPanel.viewType,
            `SDS Viewer: ${path.basename(sdsFilePath)}`,
            column || vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri],
            }
        );

        const viewer = new SdsViewerPanel(panel, extensionUri, sdsFilePath, configManager, metadataPath);
        SdsViewerPanel.panels.set(sdsFilePath, viewer);
        return viewer;
    }

    public static revive(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        state: unknown,
        configManager?: SdsioConfigManager
    ): void {
        if (!state || typeof state !== 'object' || !('sdsFilePath' in state)
            || typeof state.sdsFilePath !== 'string' || !state.sdsFilePath) {
            panel.dispose();
            return;
        }

        const metadataPath = 'metadataPath' in state && typeof state.metadataPath === 'string'
            ? state.metadataPath
            : undefined;
        const viewer = new SdsViewerPanel(panel, extensionUri, state.sdsFilePath, configManager, metadataPath);
        SdsViewerPanel.panels.set(state.sdsFilePath, viewer);
    }

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        sdsFilePath: string,
        configManager?: SdsioConfigManager,
        metadataPath?: string
    ) {
        this.panel = panel;
        this.extensionUri = extensionUri;
        this.sdsFilePath = sdsFilePath;
        this.metadataPath = metadataPath || resolveMetadataPathForSdsFile(sdsFilePath, SDS_METADATA_EXTENSION, configManager);
        this.webview = panel.webview;
        this.webview.options = {
            enableScripts: true,
            localResourceRoots: [extensionUri],
        };
        this.disposables.push(registerViewerWebview(this.webview));

        this.panel.iconPath = new vscode.ThemeIcon('graph-line');
        this.reloadLabels(false);
        this.disposables.push(registerFileRefresh(labelsPathFor(this.sdsFilePath), () => this.reloadLabels(true)));
        this.update();
        this.disposables.push(registerMetadataRefresh(this.panel, this.metadataPath, () => this.update(true)));
        this.disposables.push(registerSdsRefresh(this.sdsFilePath, reset => this.update(true, reset)));

        this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

        this.panel.webview.onDidReceiveMessage(
            message => { this.handleMessage(message).catch(err => console.error('[SDS Viewer]', err)); },
            null,
            this.disposables
        );
    }

    private async handleMessage(message: WebviewMessage): Promise<void> {
        try {
            switch (message.command) {
                case 'exportCsv':
                    await vscode.commands.executeCommand('arm-sds.exportCsv', this.sdsFilePath);
                    break;
                case 'refresh':
                    this.update();
                    break;
                case 'labels:add':
                case 'labels:update':
                case 'labels:delete':
                case 'labels:addCategory':
                case 'labels:removeCategory':
                    this.applyLabelCommand(message);
                    break;
                case 'requestVisibleRangeData': {
                    const req = message as unknown as VisibleRangeRequest;
                    const requestId = typeof req.requestId === 'number' ? req.requestId : 0;
                    const payload = req.payload;
                    const rangeStart = typeof payload?.rangeStart === 'number' ? payload.rangeStart : 0;
                    const rangeEnd = typeof payload?.rangeEnd === 'number' ? payload.rangeEnd : 0;
                    const plotWidth = typeof payload?.plotWidth === 'number' ? payload.plotWidth : 800;
                    const quality = payload?.quality === 'low' ? 'low' : 'high';
                    const samples = this.getVisibleRangeSamples(rangeStart, rangeEnd, plotWidth, quality);
                    void this.panel.webview.postMessage({
                        command: 'visibleRangeData',
                        requestId,
                        payload: {
                            rangeStart,
                            rangeEnd,
                            quality,
                            samples,
                        },
                    });
                    break;
                }
            }
        } catch (err) {
            vscode.window.showErrorMessage(`Viewer error: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private update(inPlace = false, fileReset?: boolean): void {
        try {
            let metadata: SdsMetadata | undefined;
            if (this.metadataPath && fs.existsSync(this.metadataPath)) {
                metadata = parseMetadataFile(this.metadataPath, { sdsFilePath: this.sdsFilePath, inferMissingSampleFrequency: true });
            }
            const sameMetadata = JSON.stringify(this.metadata) === JSON.stringify(metadata);
            if (inPlace && this.hasViewerState && sameMetadata && fileReset === undefined) {
                return;
            }
            const previous = this.parsedFile;
            const appendCandidate = fileReset === false && sameMetadata && previous !== undefined;
            const parsed = appendCandidate ? readSdsAppend(this.sdsFilePath, previous) : parseSdsFile(this.sdsFilePath, { strict: false });
            if (appendCandidate && parsed === previous) { return; }
            const append = appendCandidate && previous.records.every((record, index) => parsed.records[index] === record);
            if (appendCandidate && !append) { fileReset = true; }
            this.parsedFile = parsed;
            const tickFreq = metadata?.sds['tick-frequency'] ?? 1000;
            this.stats = getSdsFileStats(parsed, tickFreq);

            const oldCount = append ? this.decodedSamples.length : 0;
            if (!append) { this.decodedSamples = []; }
            this.channelNames = [];
            this.metadata = metadata;
            const newRecords = append ? parsed.records.slice(previous.records.length) : parsed.records;

            if (metadata) {
                const decoded = decodeAllRecords({ ...parsed, records: newRecords }, metadata);
                for (const sample of decoded) {
                    sample.index += oldCount;
                    this.decodedSamples.push(sample);
                }
                this.channelNames = metadata.sds.content.map(c => c.value ?? 'unknown');
            } else {
                // Without metadata, show raw record sizes over time
                this.channelNames = ['data_size'];
                for (const record of newRecords) {
                    this.decodedSamples.push({
                        timestamp: record.timestamp,
                        timeSeconds: record.timestamp / tickFreq,
                        values: { data_size: record.dataSize },
                        index: parsed.records.indexOf(record),
                    } as SdsDecodedSample);
                }
            }

            const domainStart = this.decodedSamples.length > 0 ? this.decodedSamples[0].timeSeconds : 0;
            const domainEnd = this.decodedSamples.length > 0 ? this.decodedSamples[this.decodedSamples.length - 1].timeSeconds : 1;
            const initialSamples = append && inPlace && this.hasViewerState
                ? [] : this.getVisibleRangeSamples(domainStart, domainEnd, 1200, 'high');

            const initialState = {
                samples: initialSamples,
                channelNames: this.channelNames,
                stats: this.stats,
                metadata: this.metadata,
                domainStart,
                domainEnd,
                fileName: path.basename(this.sdsFilePath),
                decimationPreset: ViewerSettings.getDecimationPreset(),
                labels: this.labelSet,
            };
            if (inPlace && this.hasViewerState) {
                void this.panel.webview.postMessage({ command: 'viewerStateChanged', payload: initialState, live: append, reset: fileReset === true });
            } else {
                this.panel.webview.html = this.getHtml(initialState);
                this.hasViewerState = true;
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (inPlace && this.hasViewerState) {
                void vscode.window.showErrorMessage(`Viewer metadata update failed: ${message}`);
            } else {
                this.panel.webview.html = this.getErrorHtml(message);
                this.hasViewerState = false;
            }
        }
    }

    private applyLabelCommand(message: WebviewMessage): void {
        const payload = (message.payload ?? {}) as Record<string, unknown>;
        const id = typeof payload.id === 'string' ? payload.id : '';
        let next: SdsLabelSet;
        switch (message.command) {
            case 'labels:add':
                next = addLabel(this.labelSet, {
                    category: payload.category as string,
                    startTimeSeconds: payload.startTimeSeconds as number,
                    endTimeSeconds: payload.endTimeSeconds as number,
                    ...(typeof payload.notes === 'string' ? { notes: payload.notes } : {}),
                }).set;
                break;
            case 'labels:update': {
                const patch = (payload.patch ?? {}) as Record<string, unknown>;
                next = updateLabel(this.labelSet, id, {
                    ...(typeof patch.category === 'string' ? { category: patch.category } : {}),
                    ...(typeof patch.startTimeSeconds === 'number' ? { startTimeSeconds: patch.startTimeSeconds } : {}),
                    ...(typeof patch.endTimeSeconds === 'number' ? { endTimeSeconds: patch.endTimeSeconds } : {}),
                    ...(typeof patch.notes === 'string' ? { notes: patch.notes } : {}),
                });
                break;
            }
            case 'labels:delete':
                next = removeLabel(this.labelSet, id);
                break;
            case 'labels:addCategory':
                next = addCategory(this.labelSet, payload.name);
                break;
            case 'labels:removeCategory':
                next = removeCategory(this.labelSet, String(payload.name ?? ''));
                break;
            default:
                return;
        }
        this.labelSet = saveLabelSet(this.sdsFilePath, next);
        this.postLabels();
    }

    private reloadLabels(post: boolean): void {
        try {
            const loaded = loadLabelSet(this.sdsFilePath);
            if (JSON.stringify(loaded) === JSON.stringify(this.labelSet)) {
                return;
            }
            this.labelSet = loaded;
            if (post) {
                this.postLabels();
            }
        } catch (err) {
            void vscode.window.showWarningMessage(`SDS labels could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private postLabels(): void {
        void this.panel.webview.postMessage({ command: 'labelsChanged', payload: this.labelSet });
    }

    private getVisibleRangeSamples(viewStart: number, viewEnd: number, plotWidth: number, quality: 'low' | 'high'): SdsDecodedSample[] {
        if (this.decodedSamples.length === 0) {
            return [];
        }

        const domainStart = this.decodedSamples[0].timeSeconds;
        const domainEnd = this.decodedSamples[this.decodedSamples.length - 1].timeSeconds;
        const start = Math.max(domainStart, Math.min(viewStart, viewEnd));
        const end = Math.min(domainEnd, Math.max(viewStart, viewEnd));

        const startIdx = this.lowerBoundTime(start);
        const endIdxExclusive = this.upperBoundTime(end);
        if (endIdxExclusive <= startIdx) {
            return [];
        }

        const visibleCount = endIdxExclusive - startIdx;
        const width = Math.max(64, Math.floor(plotWidth));
        const bucketCount = quality === 'low'
            ? Math.max(64, Math.min(1200, Math.floor(width * 0.75)))
            : Math.max(128, Math.min(2400, Math.floor(width * 1.5)));

        if (visibleCount <= bucketCount * 2) {
            return this.decodedSamples.slice(startIdx, endIdxExclusive);
        }

        const reduced: SdsDecodedSample[] = [];
        const channels = this.channelNames;
        const bucketSpan = visibleCount / bucketCount;

        for (let bucket = 0; bucket < bucketCount; bucket++) {
            const bucketStart = startIdx + Math.floor(bucket * bucketSpan);
            const bucketEnd = Math.min(endIdxExclusive, startIdx + Math.floor((bucket + 1) * bucketSpan));
            if (bucketEnd <= bucketStart) {
                continue;
            }

            const first = this.decodedSamples[bucketStart];
            const last = this.decodedSamples[bucketEnd - 1];

            const minValues: Record<string, number> = {};
            const maxValues: Record<string, number> = {};
            for (const ch of channels) {
                minValues[ch] = Infinity;
                maxValues[ch] = -Infinity;
            }

            for (let i = bucketStart; i < bucketEnd; i++) {
                const sample = this.decodedSamples[i];
                for (const ch of channels) {
                    const value = sample.values[ch];
                    if (value === undefined) {
                        continue;
                    }
                    if (value < minValues[ch]) {
                        minValues[ch] = value;
                    }
                    if (value > maxValues[ch]) {
                        maxValues[ch] = value;
                    }
                }
            }

            const minSampleValues: Record<string, number> = {};
            const maxSampleValues: Record<string, number> = {};
            for (const ch of channels) {
                if (Number.isFinite(minValues[ch])) {
                    minSampleValues[ch] = minValues[ch];
                }
                if (Number.isFinite(maxValues[ch])) {
                    maxSampleValues[ch] = maxValues[ch];
                }
            }

            if (Object.keys(minSampleValues).length === 0 || Object.keys(maxSampleValues).length === 0) {
                continue;
            }

            reduced.push({
                timestamp: first.timestamp,
                timeSeconds: first.timeSeconds,
                values: minSampleValues,
                index: first.index,
            } as SdsDecodedSample);

            reduced.push({
                timestamp: last.timestamp,
                timeSeconds: last.timeSeconds,
                values: maxSampleValues,
                index: last.index,
            } as SdsDecodedSample);
        }

        const last = this.decodedSamples[endIdxExclusive - 1];
        if (reduced.length === 0 || reduced[reduced.length - 1].timestamp !== last.timestamp) {
            reduced.push(last);
        }

        return reduced;
    }

    private lowerBoundTime(target: number): number {
        let lo = 0;
        let hi = this.decodedSamples.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this.decodedSamples[mid].timeSeconds < target) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    private upperBoundTime(target: number): number {
        let lo = 0;
        let hi = this.decodedSamples.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this.decodedSamples[mid].timeSeconds <= target) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    private getHtml(initialState: Record<string, unknown>): string {
        return buildViewerWebviewHtml({
            webview: this.panel.webview,
            extensionUri: this.extensionUri,
            styleFile: 'dataViewerWebview.css',
            scriptFile: 'dataViewerWebview.js',
            title: 'SDS Viewer',
            initialState: {
                ...initialState,
                sdsFilePath: this.sdsFilePath,
                metadataPath: this.metadataPath,
            },
        });
    }

    private getErrorHtml(message: string): string {
        return this.getHtml({ error: message });
    }

    private dispose(): void {
        SdsViewerPanel.panels.delete(this.sdsFilePath);
        this.webview = undefined;
        this.panel.dispose();
        while (this.disposables.length) {
            this.disposables.pop()?.dispose();
        }
    }
}
