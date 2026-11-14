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
 * Side-by-side comparison of two SDS recordings, e.g. an algorithm output
 * recorded during playback against a reference run.
 *
 * Signals are aligned on time relative to each recording's first sample, and
 * B is linearly interpolated at A's sample times over the overlapping range.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    SdsDecodedSample,
    SdsMetadata,
    SdsMetadataConflict,
    SdsParsedFile,
    compareMetadata,
    decodeAllRecords,
    detectMediaType,
    parseMetadataFile,
    parseSdsFile,
} from '../sds';

export interface CompareInput {
    sdsFilePath: string;
    metadataPath?: string | undefined;
}

export interface TimingStats {
    records: number;
    durationSeconds: number;
    meanIntervalMs: number;
    minIntervalMs: number;
    maxIntervalMs: number;
    jitterMs: number;
    nonMonotonic: number;
    bytes: number;
}

export interface ChannelStats {
    count: number;
    min: number;
    max: number;
    mean: number;
    std: number;
    rms: number;
}

export interface ChannelComparison {
    channel: string;
    a?: ChannelStats | undefined;
    b?: ChannelStats | undefined;
    overlapSamples: number;
    rmse?: number | undefined;
    maxAbsDiff?: number | undefined;
    maxAbsDiffAtSeconds?: number | undefined;
    correlation?: number | undefined;
}

export interface FileSummary {
    path: string;
    metadataPath?: string | undefined;
    mediaType?: string | undefined;
    timing: TimingStats;
    sha256: string;
    warnings: string[];
}

export interface CompareReport {
    a: FileSummary;
    b: FileSummary;
    identical: boolean;
    metadataDiffs: SdsMetadataConflict[];
    channels: ChannelComparison[];
    frames?: { a: number; b: number; identicalInOrder: number } | undefined;
    notes: string[];
}

function sha256(file: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function timingStats(parsed: SdsParsedFile, tickFrequency: number): TimingStats {
    const records = parsed.records;
    const bytes = records.reduce((sum, r) => sum + r.dataSize, 0);
    if (records.length < 2) {
        return { records: records.length, durationSeconds: 0, meanIntervalMs: 0, minIntervalMs: 0, maxIntervalMs: 0, jitterMs: 0, nonMonotonic: 0, bytes };
    }
    const intervals: number[] = [];
    let nonMonotonic = 0;
    for (let i = 1; i < records.length; i++) {
        const delta = records[i].timestamp - records[i - 1].timestamp;
        if (delta < 0) {
            nonMonotonic++;
        }
        intervals.push((delta / tickFrequency) * 1000);
    }
    const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const variance = intervals.reduce((a, b) => a + (b - mean) ** 2, 0) / intervals.length;
    return {
        records: records.length,
        durationSeconds: (records[records.length - 1].timestamp - records[0].timestamp) / tickFrequency,
        meanIntervalMs: mean,
        minIntervalMs: Math.min(...intervals),
        maxIntervalMs: Math.max(...intervals),
        jitterMs: Math.sqrt(variance),
        nonMonotonic,
        bytes,
    };
}

export function channelStats(values: number[]): ChannelStats | undefined {
    const finite = values.filter(Number.isFinite);
    if (finite.length === 0) {
        return undefined;
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let sumSq = 0;
    for (const v of finite) {
        if (v < min) { min = v; }
        if (v > max) { max = v; }
        sum += v;
        sumSq += v * v;
    }
    const mean = sum / finite.length;
    return {
        count: finite.length,
        min,
        max,
        mean,
        std: Math.sqrt(Math.max(0, sumSq / finite.length - mean * mean)),
        rms: Math.sqrt(sumSq / finite.length),
    };
}

/** Linear interpolation of `ys` at `t`; `ts` must be ascending. Returns NaN outside the range. */
export function interpolate(ts: number[], ys: number[], t: number): number {
    if (ts.length === 0 || t < ts[0] || t > ts[ts.length - 1]) {
        return NaN;
    }
    let lo = 0;
    let hi = ts.length - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (ts[mid] <= t) { lo = mid; } else { hi = mid; }
    }
    if (ts[hi] === ts[lo]) {
        return ys[lo];
    }
    const f = (t - ts[lo]) / (ts[hi] - ts[lo]);
    return ys[lo] + f * (ys[hi] - ys[lo]);
}

/** Compares two series sampled at (possibly different) times. Times are relative to each series' start. */
export function compareSeries(ta: number[], ya: number[], tb: number[], yb: number[]): Omit<ChannelComparison, 'channel' | 'a' | 'b'> {
    let n = 0;
    let sumSq = 0;
    let maxAbs = 0;
    let maxAt: number | undefined;
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let i = 0; i < ta.length; i++) {
        const va = ya[i];
        const vb = interpolate(tb, yb, ta[i]);
        if (!Number.isFinite(va) || !Number.isFinite(vb)) {
            continue;
        }
        const d = va - vb;
        n++;
        sumSq += d * d;
        if (Math.abs(d) > maxAbs || maxAt === undefined) {
            maxAbs = Math.abs(d);
            maxAt = ta[i];
        }
        sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb;
    }
    if (n === 0) {
        return { overlapSamples: 0 };
    }
    const cov = sab / n - (sa / n) * (sb / n);
    const varA = saa / n - (sa / n) ** 2;
    const varB = sbb / n - (sb / n) ** 2;
    const correlation = varA > 1e-24 && varB > 1e-24 ? Math.max(-1, Math.min(1, cov / Math.sqrt(varA * varB))) : undefined;
    return { overlapSamples: n, rmse: Math.sqrt(sumSq / n), maxAbsDiff: maxAbs, maxAbsDiffAtSeconds: maxAt, correlation };
}

function loadMetadata(input: CompareInput, warnings: string[]): SdsMetadata | undefined {
    if (!input.metadataPath) {
        warnings.push('No .sds.yml metadata found; only timing and bytes are compared.');
        return undefined;
    }
    try {
        return parseMetadataFile(input.metadataPath, { sdsFilePath: input.sdsFilePath, inferMissingSampleFrequency: true });
    } catch (err) {
        warnings.push(`Metadata not readable: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}

function seriesOf(samples: SdsDecodedSample[], channel: string): { t: number[]; y: number[] } {
    const t: number[] = [];
    const y: number[] = [];
    const t0 = samples[0]?.timeSeconds ?? 0;
    for (const s of samples) {
        const v = s.values[channel];
        if (v !== undefined) {
            t.push(s.timeSeconds - t0);
            y.push(v);
        }
    }
    return { t, y };
}

export function compareRecordings(a: CompareInput, b: CompareInput): CompareReport {
    const notes: string[] = [];
    const summaries: FileSummary[] = [];
    const decoded: Array<{ metadata?: SdsMetadata | undefined; parsed: SdsParsedFile }> = [];

    for (const input of [a, b]) {
        const warnings: string[] = [];
        const metadata = loadMetadata(input, warnings);
        const parsed = parseSdsFile(input.sdsFilePath, { strict: false });
        warnings.push(...(parsed.warnings ?? []));
        const tick = metadata?.sds['tick-frequency'] ?? 1000;
        const timing = timingStats(parsed, tick);
        if (timing.nonMonotonic > 0) {
            warnings.push(`${timing.nonMonotonic} timestamp(s) go backwards (counter wrap-around or a recording fault).`);
        }
        summaries.push({
            path: input.sdsFilePath,
            metadataPath: input.metadataPath,
            mediaType: metadata ? detectMediaType(metadata) : undefined,
            timing,
            sha256: sha256(input.sdsFilePath),
            warnings,
        });
        decoded.push({ metadata, parsed });
    }

    const [sa, sb] = summaries;
    const [da, db] = decoded;
    const report: CompareReport = {
        a: sa,
        b: sb,
        identical: sa.sha256 === sb.sha256,
        metadataDiffs: da.metadata && db.metadata ? compareMetadata(da.metadata, db.metadata) : [],
        channels: [],
        notes,
    };

    if (sa.mediaType && sa.mediaType !== sb.mediaType && sb.mediaType) {
        notes.push(`Different stream types: ${sa.mediaType} vs ${sb.mediaType}; signal comparison skipped.`);
        return report;
    }

    if (da.metadata && db.metadata && sa.mediaType === 'sensor') {
        const samplesA = decodeAllRecords(da.parsed, da.metadata);
        const samplesB = decodeAllRecords(db.parsed, db.metadata);
        const namesA = da.metadata.sds.content.map((c, i) => c.value ?? `ch${i}`);
        const namesB = db.metadata.sds.content.map((c, i) => c.value ?? `ch${i}`);
        const channels = [...namesA, ...namesB.filter(n => !namesA.includes(n))];
        for (const channel of channels) {
            const serA = seriesOf(samplesA, channel);
            const serB = seriesOf(samplesB, channel);
            const entry: ChannelComparison = {
                channel,
                a: namesA.includes(channel) ? channelStats(serA.y) : undefined,
                b: namesB.includes(channel) ? channelStats(serB.y) : undefined,
                overlapSamples: 0,
            };
            if (entry.a && entry.b) {
                Object.assign(entry, compareSeries(serA.t, serA.y, serB.t, serB.y));
            }
            report.channels.push(entry);
        }
        const durA = sa.timing.durationSeconds;
        const durB = sb.timing.durationSeconds;
        if (Math.abs(durA - durB) > Math.max(durA, durB) * 0.01) {
            notes.push(`Durations differ (${durA.toFixed(3)} s vs ${durB.toFixed(3)} s); differences cover the overlap only.`);
        }
    } else if (sa.mediaType && sa.mediaType !== 'sensor') {
        const recA = da.parsed.records;
        const recB = db.parsed.records;
        let identicalInOrder = 0;
        for (let i = 0; i < Math.min(recA.length, recB.length); i++) {
            if (recA[i].data.equals(recB[i].data)) {
                identicalInOrder++;
            }
        }
        report.frames = { a: recA.length, b: recB.length, identicalInOrder };
    }

    return report;
}

// ── Markdown rendering ─────────────────────────────────────────

function cell(value: unknown): string {
    if (value === undefined || value === null) {
        return '–';
    }
    const text = typeof value === 'number'
        ? (Number.isInteger(value) ? String(value) : Math.abs(value) >= 1e-3 && Math.abs(value) < 1e6 ? value.toFixed(4) : value.toExponential(3))
        : String(value);
    // Keep untrusted names from breaking the table or injecting markup.
    return text.replace(/[\\`*_[\]<>|]/g, ch => `\\${ch}`).replace(/\r?\n/g, ' ');
}

export function renderCompareMarkdown(report: CompareReport): string {
    const { a, b } = report;
    const lines: string[] = [];
    lines.push('# SDS comparison', '');
    lines.push(`- **A:** ${cell(path.basename(a.path))} — ${cell(a.path)}`);
    lines.push(`- **B:** ${cell(path.basename(b.path))} — ${cell(b.path)}`);
    lines.push('', report.identical ? '**The data files are byte-identical.**' : 'The data files differ.', '');

    lines.push('## Timing', '', '| | A | B |', '|---|---|---|');
    const timingRows: Array<[string, keyof TimingStats]> = [
        ['Records', 'records'], ['Duration (s)', 'durationSeconds'], ['Mean interval (ms)', 'meanIntervalMs'],
        ['Min interval (ms)', 'minIntervalMs'], ['Max interval (ms)', 'maxIntervalMs'], ['Jitter, std (ms)', 'jitterMs'],
        ['Backward timestamps', 'nonMonotonic'], ['Payload bytes', 'bytes'],
    ];
    for (const [title, key] of timingRows) {
        lines.push(`| ${title} | ${cell(a.timing[key])} | ${cell(b.timing[key])} |`);
    }
    lines.push(`| Stream type | ${cell(a.mediaType)} | ${cell(b.mediaType)} |`);

    lines.push('', '## Metadata', '');
    if (report.metadataDiffs.length === 0) {
        lines.push(a.mediaType && b.mediaType ? 'No differences in name, frequencies or channel layout.' : 'Not compared: metadata missing for at least one file.');
    } else {
        lines.push('| Field | A | B |', '|---|---|---|');
        for (const d of report.metadataDiffs) {
            lines.push(`| ${cell(d.field)} | ${cell(d.existingValue)} | ${cell(d.newValue)} |`);
        }
    }

    if (report.channels.length > 0) {
        lines.push('', '## Channels', '', 'Aligned on time since each recording\'s first sample; B is interpolated at A\'s sample times.', '');
        lines.push('| Channel | Mean A | Mean B | Std A | Std B | RMSE | Max abs diff | at (s) | Correlation | Overlap |');
        lines.push('|---|---|---|---|---|---|---|---|---|---|');
        for (const c of report.channels) {
            lines.push(`| ${cell(c.channel)} | ${cell(c.a?.mean)} | ${cell(c.b?.mean)} | ${cell(c.a?.std)} | ${cell(c.b?.std)} | ${cell(c.rmse)} | ${cell(c.maxAbsDiff)} | ${cell(c.maxAbsDiffAtSeconds)} | ${cell(c.correlation)} | ${cell(c.overlapSamples)} |`);
        }
    }

    if (report.frames) {
        lines.push('', '## Frames', '', `A has ${report.frames.a} frames, B has ${report.frames.b}; ${report.frames.identicalInOrder} are identical at the same position.`);
    }

    const warnings = [...a.warnings.map(w => `A: ${w}`), ...b.warnings.map(w => `B: ${w}`), ...report.notes];
    if (warnings.length > 0) {
        lines.push('', '## Notes', '', ...warnings.map(w => `- ${cell(w)}`));
    }
    return lines.join('\n') + '\n';
}
