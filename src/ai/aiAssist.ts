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
 * AI helpers that work on compact statistics instead of raw samples:
 * a recording summary and label suggestions for unlabeled time.
 *
 * The model only ever sees numbers, channel names and label categories, and
 * everything it returns is treated as untrusted: suggestions are parsed,
 * clamped to the recording, restricted to known categories and never overlap
 * human labels.
 */

import type { SdsDecodedSample } from '../sds';
import { SdsLabel, SdsLabelSet, normalizeCategory } from '../labeling/labelStore';

export const MAX_WINDOWS = 120;
export const MIN_WINDOW_SECONDS = 0.25;
export const MAX_SUGGESTIONS = 200;
const MAX_SUMMARY_CHARS = 4000;
const MAX_NEW_CATEGORIES = 8;

export interface ChannelStats {
    mean: number;
    std: number;
    min: number;
    max: number;
}

export interface FeatureWindow {
    start: number;
    end: number;
    stats: Record<string, ChannelStats>;
    /** Category of a human label covering the window centre, if any. */
    label?: string;
}

function round(v: number): number {
    return Number.isFinite(v) ? Number(v.toPrecision(4)) : 0;
}

export function stats(values: number[]): ChannelStats {
    const finite = values.filter(Number.isFinite);
    if (finite.length === 0) {
        return { mean: 0, std: 0, min: 0, max: 0 };
    }
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const v of finite) { sum += v; if (v < min) { min = v; } if (v > max) { max = v; } }
    const mean = sum / finite.length;
    let sq = 0;
    for (const v of finite) { sq += (v - mean) ** 2; }
    return { mean: round(mean), std: round(Math.sqrt(sq / finite.length)), min: round(min), max: round(max) };
}

export function labelAt(labels: SdsLabel[], t: number): string | undefined {
    return labels.find(l => t >= l.startTimeSeconds && t < l.endTimeSeconds)?.category;
}

/** Splits the recording into at most MAX_WINDOWS equal windows with per-channel statistics. */
export function featureWindows(samples: SdsDecodedSample[], channels: string[], labels: SdsLabel[], maxWindows = MAX_WINDOWS): FeatureWindow[] {
    if (samples.length === 0) {
        return [];
    }
    const t0 = samples[0].timeSeconds;
    const t1 = samples[samples.length - 1].timeSeconds;
    const duration = Math.max(t1 - t0, 0);
    const size = Math.max(MIN_WINDOW_SECONDS, duration / Math.max(1, maxWindows));
    const count = Math.max(1, Math.min(maxWindows, Math.ceil(duration / size) || 1));
    const buckets: number[][][] = Array.from({ length: count }, () => channels.map(() => []));
    for (const s of samples) {
        const i = Math.min(count - 1, Math.floor((s.timeSeconds - t0) / size));
        channels.forEach((ch, c) => buckets[i][c].push(s.values[ch] ?? NaN));
    }
    return buckets.map((b, i) => {
        const start = t0 + i * size;
        const end = i === count - 1 ? Math.max(t1, start) : t0 + (i + 1) * size;
        const label = labelAt(labels, (start + end) / 2);
        return {
            start: round(start),
            end: round(end),
            stats: Object.fromEntries(channels.map((ch, c) => [ch, stats(b[c])])),
            ...(label !== undefined ? { label } : {}),
        };
    });
}

function windowTable(windows: FeatureWindow[], channels: string[]): string {
    const head = ['start', 'end', ...channels.flatMap(ch => [`${ch}.mean`, `${ch}.std`, `${ch}.min`, `${ch}.max`]), 'label'];
    const rows = windows.map(w => [w.start, w.end, ...channels.flatMap(ch => {
        const s = w.stats[ch];
        return [s.mean, s.std, s.min, s.max];
    }), w.label ?? ''].join(','));
    return [head.join(','), ...rows].join('\n');
}

/** Keeps names safe to quote in a prompt: no newlines, quotes or very long text. */
function promptSafe(value: string, max = 64): string {
    return value.replace(/[\r\n"`]+/g, ' ').slice(0, max);
}

export const SUGGEST_SYSTEM = 'You label time ranges of embedded sensor recordings. Answer with JSON only.';

export function buildSuggestPrompt(stream: string, channels: string[], windows: FeatureWindow[], categories: string[]): string {
    const cats = categories.map(c => `"${promptSafe(c)}"`).join(', ');
    return [
        `Recording stream "${promptSafe(stream)}" with channels ${channels.map(c => `"${promptSafe(c)}"`).join(', ')}.`,
        'Below are consecutive time windows (seconds) with per-channel statistics. Windows with a value in the "label" column were labeled by a human.',
        categories.length > 0
            ? `Assign one of these categories to the UNLABELED windows when the statistics resemble the labeled examples: ${cats}. Leave windows out when unsure.`
            : `No categories exist yet. Propose at most ${MAX_NEW_CATEGORIES} short lower-case activity categories and assign them where the signal clearly changes.`,
        'Merge adjacent windows of the same category into one segment.',
        'Respond as {"segments":[{"start":number,"end":number,"category":string,"confidence":number between 0 and 1}]}.',
        '',
        windowTable(windows, channels),
    ].join('\n');
}

export interface LabelSuggestion {
    startTimeSeconds: number;
    endTimeSeconds: number;
    category: string;
    confidence: number;
}

function extractJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try { return JSON.parse(text.slice(start, end + 1)); } catch { /* fall through */ }
        }
        return null;
    }
}

/** Parses and sanitizes model output into label suggestions. */
export function parseSuggestions(
    text: string,
    range: { start: number; end: number },
    set: SdsLabelSet,
    minConfidence = 0.5,
): LabelSuggestion[] {
    const raw = extractJson(text);
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? (raw as { segments?: unknown }).segments : undefined);
    if (!Array.isArray(list)) {
        return [];
    }
    const known = new Map(set.categories.map(c => [c.toLowerCase(), c]));
    const allowNew = set.categories.length === 0;
    const newCats = new Set<string>();
    const out: LabelSuggestion[] = [];
    for (const item of list.slice(0, MAX_SUGGESTIONS * 2)) {
        if (!item || typeof item !== 'object') { continue; }
        const r = item as Record<string, unknown>;
        const start = Math.max(range.start, Number(r.start));
        const end = Math.min(range.end, Number(r.end));
        const confidence = r.confidence === undefined ? 0.5 : Math.min(1, Math.max(0, Number(r.confidence)));
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !Number.isFinite(confidence) || confidence < minConfidence) { continue; }
        const name = normalizeCategory(r.category);
        if (!name) { continue; }
        let category = known.get(name.toLowerCase());
        if (!category && allowNew) {
            const lower = name.toLowerCase().slice(0, 40);
            if (newCats.has(lower) || newCats.size < MAX_NEW_CATEGORIES) {
                newCats.add(lower);
                category = lower;
            }
        }
        if (!category) { continue; }
        if (set.labels.some(l => start < l.endTimeSeconds && end > l.startTimeSeconds)) { continue; }
        if (out.some(o => start < o.endTimeSeconds && end > o.startTimeSeconds)) { continue; }
        out.push({ startTimeSeconds: start, endTimeSeconds: end, category, confidence });
        if (out.length >= MAX_SUGGESTIONS) { break; }
    }
    return out.sort((a, b) => a.startTimeSeconds - b.startTimeSeconds);
}

export const SUMMARY_SYSTEM = 'You are an embedded systems engineer reviewing sensor recordings. Be concise and factual; only state what the numbers support.';

export function buildSummaryPrompt(stream: string, description: string, sampleRate: number, channels: string[], windows: FeatureWindow[], set: SdsLabelSet): string {
    const labelTotals = new Map<string, number>();
    for (const l of set.labels) {
        labelTotals.set(l.category, (labelTotals.get(l.category) ?? 0) + l.endTimeSeconds - l.startTimeSeconds);
    }
    return [
        `Recording stream "${promptSafe(stream)}", nominal sample rate ${sampleRate} Hz, channels ${channels.map(c => `"${promptSafe(c)}"`).join(', ')}.`,
        description ? `Author description: "${promptSafe(description, 300)}".` : '',
        labelTotals.size > 0 ? `Labeled time: ${[...labelTotals].map(([c, s]) => `"${promptSafe(c)}" ${s.toFixed(1)} s`).join(', ')}.` : 'No labels yet.',
        'Write a short summary (max. 8 bullet points, plain text, no HTML): what the recording likely shows, distinct phases with time ranges, anomalies (flat lines, saturation, spikes, gaps), and what to check next.',
        '',
        windowTable(windows, channels),
    ].filter(Boolean).join('\n');
}

/** Removes HTML and control characters and caps the length of model text before showing it. */
export function sanitizeModelText(text: string): string {
    let clean = '';
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if (code === 9 || code === 10 || code >= 32 && code !== 127) { clean += ch; }
    }
    clean = clean.replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
    return clean.length > MAX_SUMMARY_CHARS ? `${clean.slice(0, MAX_SUMMARY_CHARS)}…` : clean;
}
