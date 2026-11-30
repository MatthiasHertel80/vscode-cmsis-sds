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
 * Time-range labels for SDS recordings.
 *
 * Labels live next to the recording in `<name>.<index>.sds.labels.json`
 * (the same layout SDS Studio uses). Everything read from disk is
 * validated, because the file may come from an untrusted repository.
 */

import * as fs from 'fs';
import * as crypto from 'crypto';

export const LABELS_FILE_SUFFIX = '.labels.json';
export const LABEL_SET_VERSION = 1;

const MAX_LABELS = 100_000;
const MAX_CATEGORIES = 256;
const MAX_CATEGORY_LENGTH = 64;
const MAX_NOTES_LENGTH = 2_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export interface SdsLabel {
    id: string;
    category: string;
    /** Inclusive start, in seconds from the recording's time base. */
    startTimeSeconds: number;
    /** Inclusive end, in seconds; always >= startTimeSeconds. */
    endTimeSeconds: number;
    notes?: string;
}

export interface SdsLabelSet {
    version: number;
    categories: string[];
    labels: SdsLabel[];
    modifiedAt: string;
}

export type LabelInput = Omit<SdsLabel, 'id'>;

export function labelsPathFor(sdsFilePath: string): string {
    return sdsFilePath + LABELS_FILE_SUFFIX;
}

export function emptyLabelSet(): SdsLabelSet {
    return { version: LABEL_SET_VERSION, categories: [], labels: [], modifiedAt: new Date(0).toISOString() };
}

/** Removes C0 control characters and DEL; `keepWhitespace` keeps tab and newlines. */
function stripControlChars(value: string, keepWhitespace: boolean): string {
    let out = '';
    for (const ch of value) {
        const code = ch.charCodeAt(0);
        const isControl = code < 0x20 || code === 0x7f;
        const isKeptWhitespace = keepWhitespace && (ch === '\t' || ch === '\n' || ch === '\r');
        if (!isControl || isKeptWhitespace) {
            out += ch;
        }
    }
    return out;
}

/** Trims and validates a category name; returns null when unusable. */
export function normalizeCategory(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = stripControlChars(value, false).trim();
    if (trimmed.length === 0 || trimmed.length > MAX_CATEGORY_LENGTH) {
        return null;
    }
    return trimmed;
}

function normalizeNotes(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = stripControlChars(value, true).trim();
    return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_NOTES_LENGTH);
}

function finite(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Validates one label-like object. Accepts SDS Studio files, which carry extra fields. */
export function sanitizeLabel(raw: unknown): SdsLabel | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const r = raw as Record<string, unknown>;
    const category = normalizeCategory(r.category);
    const start = finite(r.startTimeSeconds);
    const end = finite(r.endTimeSeconds);
    if (category === null || start === null || end === null) {
        return null;
    }
    const id = typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) ? r.id : crypto.randomUUID();
    const label: SdsLabel = {
        id,
        category,
        startTimeSeconds: Math.min(start, end),
        endTimeSeconds: Math.max(start, end),
    };
    const notes = normalizeNotes(r.notes);
    if (notes) {
        label.notes = notes;
    }
    return label;
}

/** Validates a parsed labels file. Invalid entries are dropped, not fatal. */
export function sanitizeLabelSet(raw: unknown): SdsLabelSet {
    const set = emptyLabelSet();
    if (!raw || typeof raw !== 'object') {
        return set;
    }
    const r = raw as Record<string, unknown>;

    const categories = new Set<string>();
    if (Array.isArray(r.categories)) {
        for (const c of r.categories) {
            const name = normalizeCategory(c);
            if (name && categories.size < MAX_CATEGORIES) {
                categories.add(name);
            }
        }
    }

    const ids = new Set<string>();
    if (Array.isArray(r.labels)) {
        for (const item of r.labels.slice(0, MAX_LABELS)) {
            const label = sanitizeLabel(item);
            if (!label) {
                continue;
            }
            if (ids.has(label.id)) {
                label.id = crypto.randomUUID();
            }
            ids.add(label.id);
            if (!categories.has(label.category) && categories.size < MAX_CATEGORIES) {
                categories.add(label.category);
            }
            set.labels.push(label);
        }
    }

    set.categories = [...categories];
    set.labels.sort((a, b) => a.startTimeSeconds - b.startTimeSeconds || a.endTimeSeconds - b.endTimeSeconds);
    if (typeof r.modifiedAt === 'string' && !Number.isNaN(Date.parse(r.modifiedAt))) {
        set.modifiedAt = new Date(r.modifiedAt).toISOString();
    }
    return set;
}

export function loadLabelSet(sdsFilePath: string): SdsLabelSet {
    const file = labelsPathFor(sdsFilePath);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(file);
    } catch {
        return emptyLabelSet();
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        throw new Error(`Labels file is not a regular file or larger than ${MAX_FILE_BYTES} bytes: ${file}`);
    }
    const text = fs.readFileSync(file, 'utf-8');
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new Error(`Labels file is not valid JSON: ${file} (${err instanceof Error ? err.message : String(err)})`);
    }
    return sanitizeLabelSet(parsed);
}

/** Writes atomically (temp file + rename) so a crash never leaves a half-written file. */
export function saveLabelSet(sdsFilePath: string, set: SdsLabelSet): SdsLabelSet {
    const clean = sanitizeLabelSet({ ...set, modifiedAt: new Date().toISOString() });
    const file = labelsPathFor(sdsFilePath);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf-8');
    try {
        fs.renameSync(tmp, file);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
    return clean;
}

export function addLabel(set: SdsLabelSet, input: LabelInput): { set: SdsLabelSet; label: SdsLabel } {
    const label = sanitizeLabel({ ...input, id: crypto.randomUUID() });
    if (!label) {
        throw new Error('Invalid label: a category and finite start/end times are required.');
    }
    const categories = set.categories.includes(label.category) ? set.categories : [...set.categories, label.category];
    return { set: sanitizeLabelSet({ ...set, categories, labels: [...set.labels, label] }), label };
}

export function updateLabel(set: SdsLabelSet, id: string, patch: Partial<LabelInput>): SdsLabelSet {
    const index = set.labels.findIndex(l => l.id === id);
    if (index < 0) {
        throw new Error(`Label not found: ${id}`);
    }
    const label = sanitizeLabel({ ...set.labels[index], ...patch, id });
    if (!label) {
        throw new Error('Invalid label update.');
    }
    const labels = [...set.labels];
    labels[index] = label;
    const categories = set.categories.includes(label.category) ? set.categories : [...set.categories, label.category];
    return sanitizeLabelSet({ ...set, categories, labels });
}

export function removeLabel(set: SdsLabelSet, id: string): SdsLabelSet {
    return sanitizeLabelSet({ ...set, labels: set.labels.filter(l => l.id !== id) });
}

export function addCategory(set: SdsLabelSet, name: unknown): SdsLabelSet {
    const category = normalizeCategory(name);
    if (!category) {
        throw new Error(`Category names must be 1–${MAX_CATEGORY_LENGTH} characters.`);
    }
    if (set.categories.includes(category)) {
        return set;
    }
    return sanitizeLabelSet({ ...set, categories: [...set.categories, category] });
}

/** Removes a category; refuses while labels still use it. */
export function removeCategory(set: SdsLabelSet, name: string): SdsLabelSet {
    if (set.labels.some(l => l.category === name)) {
        throw new Error(`Category "${name}" is still used by labels.`);
    }
    return sanitizeLabelSet({ ...set, categories: set.categories.filter(c => c !== name) });
}

/** Returns the category whose label covers `timeSeconds`, the latest-starting one when labels overlap. */
export function categoryAt(set: SdsLabelSet, timeSeconds: number): string | undefined {
    let hit: SdsLabel | undefined;
    for (const label of set.labels) {
        if (label.startTimeSeconds > timeSeconds) {
            break;
        }
        if (timeSeconds <= label.endTimeSeconds) {
            hit = label;
        }
    }
    return hit?.category;
}
