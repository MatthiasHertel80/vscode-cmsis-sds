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
 * Turns labeled SDS recordings into an ML dataset.
 *
 * Layout (works with torchvision/Keras "ImageFolder" loaders and plain CSV readers):
 *
 *   <out>/<split>/<category>/<recording>__<label>__<n>.csv   sensor windows
 *   <out>/<split>/<category>/<recording>__f<frame>.png       image/video frames
 *   <out>/manifest.csv                                       one row per example
 *   <out>/dataset.json                                       settings and counts
 *
 * Splits are reproducible: the same inputs and seed give the same assignment.
 * Splitting by recording (the default) keeps all examples of one recording in
 * one split, so near-identical neighbouring windows cannot leak across splits.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    SdsDecodedSample,
    SdsMetadata,
    decodeAllRecords,
    decodeImageFrameToRGBA,
    detectMediaType,
    parseMetadataFile,
    parseSdsFile,
} from '../sds';
import { SdsLabel, loadLabelSet } from '../labeling/labelStore';
import { encodePngRgba } from './png';

export type SplitName = 'train' | 'val' | 'test';
export const SPLITS: SplitName[] = ['train', 'val', 'test'];

export interface SplitRatios {
    train: number;
    val: number;
    test: number;
}

export interface DatasetSource {
    sdsFilePath: string;
    metadataPath?: string | undefined;
}

export interface DatasetExportOptions {
    sources: DatasetSource[];
    outputDir: string;
    seed?: number;
    ratios?: SplitRatios;
    splitBy?: 'recording' | 'label';
    /** Sensor streams: cut each label into windows of this length; omit to export whole labels. */
    windowSeconds?: number | undefined;
    /** Step between window starts; defaults to `windowSeconds` (no overlap). */
    hopSeconds?: number | undefined;
    /** Image/video streams: export every n-th frame inside a label (default 1). */
    frameStep?: number;
    /** Allow writing into a non-empty output folder. */
    overwrite?: boolean;
}

export interface ManifestRow {
    file: string;
    category: string;
    split: SplitName;
    source: string;
    labelId: string;
    startTimeSeconds: number;
    endTimeSeconds: number;
}

export interface DatasetExportResult {
    outputDir: string;
    rows: ManifestRow[];
    counts: Record<SplitName, Record<string, number>>;
    warnings: string[];
}

export const DEFAULT_RATIOS: SplitRatios = { train: 0.7, val: 0.15, test: 0.15 };
const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;

/** Small, fast, seedable PRNG (mulberry32). */
export function createRng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
    const out = [...items];
    const rng = createRng(seed);
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/** Parses "70/15/15" (or "0.7 0.15 0.15") into ratios; returns an error text when invalid. */
export function parseRatios(text: string): SplitRatios | string {
    const parts = text.split(/[/,;:]/).map(part => part.trim()).filter(Boolean).map(Number);
    if (parts.length !== 3 || parts.some(v => !Number.isFinite(v) || v < 0)) {
        return 'Enter three non-negative numbers, e.g. 70/15/15.';
    }
    if (parts[0] <= 0) {
        return 'The train share must be greater than zero.';
    }
    return { train: parts[0], val: parts[1], test: parts[2] };
}

export function normalizeRatios(ratios: SplitRatios): SplitRatios {
    const values = SPLITS.map(s => ratios[s]);
    if (values.some(v => !Number.isFinite(v) || v < 0)) {
        throw new Error('Split ratios must be non-negative numbers.');
    }
    const sum = values.reduce((a, b) => a + b, 0);
    if (sum <= 0 || ratios.train <= 0) {
        throw new Error('The train ratio must be greater than zero.');
    }
    return { train: ratios.train / sum, val: ratios.val / sum, test: ratios.test / sum };
}

/**
 * Assigns each key to a split. Keys are de-duplicated and sorted first, so the
 * result depends only on the set of keys and the seed. Non-zero val/test
 * ratios get at least one item once there are three or more keys.
 */
export function assignSplits(keys: readonly string[], ratios: SplitRatios, seed: number): Map<string, SplitName> {
    const r = normalizeRatios(ratios);
    const unique = [...new Set(keys)].sort();
    const shuffled = seededShuffle(unique, seed);
    const n = shuffled.length;
    let nVal = Math.round(n * r.val);
    let nTest = Math.round(n * r.test);
    if (n >= 3) {
        if (r.val > 0 && nVal === 0) { nVal = 1; }
        if (r.test > 0 && nTest === 0) { nTest = 1; }
    }
    while (n - nVal - nTest < 1 && (nVal > 0 || nTest > 0)) {
        if (nTest >= nVal && nTest > 0) { nTest--; } else { nVal--; }
    }
    const result = new Map<string, SplitName>();
    shuffled.forEach((key, i) => {
        result.set(key, i < nTest ? 'test' : i < nTest + nVal ? 'val' : 'train');
    });
    return result;
}

/** Makes a string safe as a single path segment on every OS. */
export function safeSegment(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 80);
    return cleaned.length === 0 ? '_' : cleaned;
}

function csvCell(value: string | number): string {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : '';
    }
    // Quote, escape quotes, and defuse spreadsheet formulas.
    const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\r\n']/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: (string | number)[][]): string {
    return rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}

function ensureEmptyDir(dir: string, overwrite: boolean): void {
    if (fs.existsSync(dir)) {
        if (!fs.statSync(dir).isDirectory()) {
            throw new Error(`Output path is not a folder: ${dir}`);
        }
        if (!overwrite && fs.readdirSync(dir).length > 0) {
            throw new Error(`Output folder is not empty: ${dir}`);
        }
    }
    fs.mkdirSync(dir, { recursive: true });
}

function lowerBound(samples: SdsDecodedSample[], t: number): number {
    let lo = 0;
    let hi = samples.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (samples[mid].timeSeconds < t) { lo = mid + 1; } else { hi = mid; }
    }
    return lo;
}

function upperBound(samples: SdsDecodedSample[], t: number): number {
    let lo = 0;
    let hi = samples.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (samples[mid].timeSeconds <= t) { lo = mid + 1; } else { hi = mid; }
    }
    return lo;
}

/** Windows `[start, end)` inside a label; whole label when no window length is given. */
export function labelWindows(label: SdsLabel, windowSeconds?: number, hopSeconds?: number): [number, number][] {
    if (!windowSeconds || windowSeconds <= 0) {
        return [[label.startTimeSeconds, label.endTimeSeconds]];
    }
    const hop = hopSeconds && hopSeconds > 0 ? hopSeconds : windowSeconds;
    const windows: [number, number][] = [];
    // Small epsilon so floating-point drift does not drop the last full window.
    for (let t = label.startTimeSeconds; t + windowSeconds <= label.endTimeSeconds + 1e-9; t += hop) {
        windows.push([t, t + windowSeconds]);
        if (windows.length > 1_000_000) {
            throw new Error('Too many windows; increase the window or hop length.');
        }
    }
    return windows;
}

interface Segment {
    source: DatasetSource;
    recordingName: string;
    label: SdsLabel;
}

export function exportDataset(options: DatasetExportOptions): DatasetExportResult {
    const seed = options.seed ?? 42;
    const ratios = normalizeRatios(options.ratios ?? DEFAULT_RATIOS);
    const splitBy = options.splitBy ?? 'recording';
    const frameStep = Math.max(1, Math.floor(options.frameStep ?? 1));
    const warnings: string[] = [];

    const segments: Segment[] = [];
    const recordingNames = new Map<string, string>();
    for (const source of options.sources) {
        const labelSet = loadLabelSet(source.sdsFilePath);
        if (labelSet.labels.length === 0) {
            warnings.push(`${path.basename(source.sdsFilePath)}: no labels, skipped.`);
            continue;
        }
        // Recording names must be unique in file names even if two folders hold "Acc.0.sds".
        let name = safeSegment(path.basename(source.sdsFilePath, '.sds'));
        const taken = new Set(recordingNames.values());
        for (let i = 2; taken.has(name); i++) {
            name = `${safeSegment(path.basename(source.sdsFilePath, '.sds'))}-${i}`;
        }
        recordingNames.set(source.sdsFilePath, name);
        for (const label of labelSet.labels) {
            segments.push({ source, recordingName: name, label });
        }
    }
    if (segments.length === 0) {
        throw new Error('None of the selected recordings has labels.');
    }

    const splitKey = (s: Segment) => (splitBy === 'recording' ? s.source.sdsFilePath : `${s.source.sdsFilePath}#${s.label.id}`);
    const splits = assignSplits(segments.map(splitKey), ratios, seed);
    if (splitBy === 'recording' && recordingNames.size < 3) {
        warnings.push('Fewer than three labeled recordings: val/test may be empty. Consider splitting by label.');
    }

    ensureEmptyDir(options.outputDir, options.overwrite ?? false);
    const rows: ManifestRow[] = [];
    const counts: Record<SplitName, Record<string, number>> = { train: {}, val: {}, test: {} };

    const write = (split: SplitName, segment: Segment, fileName: string, data: string | Buffer, range: [number, number]) => {
        const category = segment.label.category;
        const relative = path.posix.join(split, safeSegment(category), fileName);
        const target = path.join(options.outputDir, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
        rows.push({
            file: relative,
            category,
            split,
            source: segment.source.sdsFilePath,
            labelId: segment.label.id,
            startTimeSeconds: range[0],
            endTimeSeconds: range[1],
        });
        counts[split][category] = (counts[split][category] ?? 0) + 1;
    };

    const bySource = new Map<string, Segment[]>();
    for (const segment of segments) {
        const list = bySource.get(segment.source.sdsFilePath) ?? [];
        list.push(segment);
        bySource.set(segment.source.sdsFilePath, list);
    }

    for (const [sdsFilePath, sourceSegments] of bySource) {
        const source = sourceSegments[0].source;
        const fileLabel = path.basename(sdsFilePath);
        const metadataPath = source.metadataPath;
        if (!metadataPath) {
            warnings.push(`${fileLabel}: no .sds.yml metadata found, skipped.`);
            continue;
        }
        let metadata: SdsMetadata;
        try {
            metadata = parseMetadataFile(metadataPath, { sdsFilePath, inferMissingSampleFrequency: true });
        } catch (err) {
            warnings.push(`${fileLabel}: metadata not readable (${err instanceof Error ? err.message : String(err)}), skipped.`);
            continue;
        }
        const parsed = parseSdsFile(sdsFilePath, { strict: false });
        const mediaType = detectMediaType(metadata);

        if (mediaType === 'sensor') {
            const samples = decodeAllRecords(parsed, metadata);
            const channels = metadata.sds.content.map((c, i) => c.value ?? `ch${i}`);
            for (const segment of sourceSegments) {
                const split = splits.get(splitKey(segment)) ?? 'train';
                labelWindows(segment.label, options.windowSeconds, options.hopSeconds).forEach((range, n) => {
                    const from = lowerBound(samples, range[0]);
                    // Whole labels are inclusive of their end; windows are half-open.
                    const to = options.windowSeconds ? lowerBound(samples, range[1]) : upperBound(samples, range[1]);
                    if (to <= from) {
                        return;
                    }
                    const table: (string | number)[][] = [['time_s', ...channels]];
                    for (let i = from; i < to; i++) {
                        table.push([samples[i].timeSeconds, ...channels.map(ch => samples[i].values[ch] ?? NaN)]);
                    }
                    write(split, segment, `${segment.recordingName}__${safeSegment(segment.label.id)}__${n}.csv`, toCsv(table), range);
                });
            }
            continue;
        }

        if (mediaType === 'image' || mediaType === 'video') {
            const content = metadata.sds.content;
            const meta = content.find(c => c.image)?.image ?? content.find(c => c.video)?.video;
            if (!meta || !Number.isInteger(meta.width) || !Number.isInteger(meta.height)
                || meta.width <= 0 || meta.height <= 0 || meta.width * meta.height > MAX_IMAGE_PIXELS) {
                warnings.push(`${fileLabel}: missing or implausible image size, skipped.`);
                continue;
            }
            const tickFreq = metadata.sds['tick-frequency'] ?? 1000;
            parsed.records.forEach((record, frameIndex) => {
                if (frameIndex % frameStep !== 0) {
                    return;
                }
                const t = record.timestamp / tickFreq;
                const segment = sourceSegments.find(s => t >= s.label.startTimeSeconds && t <= s.label.endTimeSeconds);
                if (!segment) {
                    return;
                }
                const rgba = decodeImageFrameToRGBA(record.data, meta.width, meta.height, meta.pixel_format);
                const split = splits.get(splitKey(segment)) ?? 'train';
                write(split, segment, `${segment.recordingName}__f${frameIndex}.png`, encodePngRgba(rgba, meta.width, meta.height), [t, t]);
            });
            continue;
        }

        warnings.push(`${fileLabel}: ${mediaType} streams are not exported yet, skipped.`);
    }

    fs.writeFileSync(path.join(options.outputDir, 'manifest.csv'), toCsv([
        ['file', 'category', 'split', 'source', 'label_id', 'start_s', 'end_s'],
        ...rows.map(r => [r.file, r.category, r.split, r.source, r.labelId, r.startTimeSeconds, r.endTimeSeconds]),
    ]));
    fs.writeFileSync(path.join(options.outputDir, 'dataset.json'), JSON.stringify({
        createdAt: new Date().toISOString(),
        seed,
        splitBy,
        ratios,
        windowSeconds: options.windowSeconds ?? null,
        hopSeconds: options.hopSeconds ?? null,
        frameStep,
        categories: [...new Set(rows.map(r => r.category))].sort(),
        counts,
        warnings,
    }, null, 2) + '\n');

    return { outputDir: options.outputDir, rows, counts, warnings };
}
