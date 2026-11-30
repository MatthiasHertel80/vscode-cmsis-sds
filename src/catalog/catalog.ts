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
 * Recording catalog: tags, search entries and dashboard statistics.
 *
 * Tags live in one reviewable JSON file per workspace folder
 * (`.vscode/sds-tags.json`, paths relative to the folder) so a team can
 * commit them. Everything else is derived on demand from the recordings,
 * their metadata and label files - there is no database to go stale.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { detectMediaType, indexSdsRecords, parseMetadataFile } from '../sds';
import { loadLabelSet } from '../labeling/labelStore';
import type { CatalogEntry, CatalogSummary } from './catalogQuery';

export type { CatalogEntry, CatalogSummary } from './catalogQuery';
export { matchesQuery, searchText } from './catalogQuery';

export const TAGS_FILE = path.join('.vscode', 'sds-tags.json');
const MAX_TAG_LENGTH = 40;
const MAX_TAGS_PER_FILE = 64;
const MAX_TAGS_FILE_BYTES = 8 * 1024 * 1024;

/** Lower-case words, digits, '-', '_', '.', ':' and '/'; no spaces. */
export function normalizeTag(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const tag = value.trim().toLowerCase().replace(/\s+/g, '-');
    return tag.length > 0 && tag.length <= MAX_TAG_LENGTH && /^[\p{L}\p{N}_.:/-]+$/u.test(tag) ? tag : null;
}

export type TagMap = Record<string, string[]>;

/** Workspace-relative POSIX key for a recording. */
export function tagKey(workspaceRoot: string, sdsFilePath: string): string | null {
    const rel = path.relative(workspaceRoot, sdsFilePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }
    return rel.split(path.sep).join('/');
}

export function sanitizeTagMap(raw: unknown): TagMap {
    const out: TagMap = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return out;
    }
    const files = (raw as Record<string, unknown>).files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
        return out;
    }
    for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
        if (typeof key !== 'string' || key.includes('..') || key.startsWith('/') || !key.endsWith('.sds') || !Array.isArray(value)) {
            continue;
        }
        const tags = [...new Set(value.map(normalizeTag).filter((t): t is string => t !== null))].slice(0, MAX_TAGS_PER_FILE).sort();
        if (tags.length > 0) {
            out[key] = tags;
        }
    }
    return out;
}

export function loadTags(workspaceRoot: string): TagMap {
    const file = path.join(workspaceRoot, TAGS_FILE);
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_TAGS_FILE_BYTES) {
            return {};
        }
        return sanitizeTagMap(JSON.parse(fs.readFileSync(file, 'utf-8')));
    } catch {
        return {};
    }
}

export function saveTags(workspaceRoot: string, tags: TagMap): void {
    const clean = sanitizeTagMap({ files: tags });
    const sorted: TagMap = {};
    for (const key of Object.keys(clean).sort()) {
        sorted[key] = clean[key];
    }
    const file = path.join(workspaceRoot, TAGS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, files: sorted }, null, 2) + '\n', 'utf-8');
    fs.renameSync(tmp, file);
}

export function setTagsFor(tags: TagMap, key: string, values: unknown[]): TagMap {
    const next = { ...tags };
    const clean = [...new Set(values.map(normalizeTag).filter((t): t is string => t !== null))].sort();
    if (clean.length === 0) {
        delete next[key];
    } else {
        next[key] = clean;
    }
    return next;
}

export function allTags(tags: TagMap): string[] {
    return [...new Set(Object.values(tags).flat())].sort();
}

export interface CatalogInput {
    sdsFilePath: string;
    relativePath: string;
    metadataPath?: string | undefined;
    tags?: string[] | undefined;
}

export function buildCatalogEntry(input: CatalogInput): CatalogEntry {
    const problems: string[] = [];
    const stream = path.basename(input.sdsFilePath).replace(/\.\d+(\.p)?\.sds$/i, '').replace(/\.sds$/i, '');
    let mediaType = 'unknown';
    let description = '';
    let channels: string[] = [];
    let sampleRate: number | null = null;
    let tick = 1000;

    if (input.metadataPath && fs.existsSync(input.metadataPath)) {
        try {
            const metadata = parseMetadataFile(input.metadataPath, { sdsFilePath: input.sdsFilePath });
            mediaType = detectMediaType(metadata);
            description = metadata.sds.description ?? '';
            channels = metadata.sds.content.map((c, i) => c.value ?? `ch${i}`);
            sampleRate = metadata.sds['sample-frequency'] ?? null;
            tick = metadata.sds['tick-frequency'] ?? 1000;
        } catch (err) {
            problems.push(`metadata unreadable: ${err instanceof Error ? err.message : String(err)}`);
        }
    } else {
        problems.push('no metadata');
    }

    let records = 0;
    let durationSeconds = 0;
    let bytes = 0;
    try {
        bytes = fs.statSync(input.sdsFilePath).size;
        const index = indexSdsRecords(input.sdsFilePath, { strict: false });
        records = index.length;
        if (index.length > 1) {
            durationSeconds = (index[index.length - 1].timestamp - index[0].timestamp) / tick;
            if (durationSeconds < 0) {
                problems.push('timestamps go backwards');
            }
        }
        const expected = index.reduce((sum, e) => sum + 8 + e.dataSize, 0);
        if (expected !== bytes) {
            problems.push(`${bytes - expected} trailing bytes (truncated record)`);
        }
        if (records === 0) {
            problems.push('empty');
        }
    } catch (err) {
        problems.push(`unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }

    const labelSeconds: Record<string, number> = {};
    let labelCount = 0;
    try {
        const labels = loadLabelSet(input.sdsFilePath);
        labelCount = labels.labels.length;
        for (const l of labels.labels) {
            labelSeconds[l.category] = (labelSeconds[l.category] ?? 0) + (l.endTimeSeconds - l.startTimeSeconds);
        }
    } catch {
        problems.push('labels file unreadable');
    }

    return {
        sdsFilePath: input.sdsFilePath,
        relativePath: input.relativePath,
        stream,
        mediaType,
        description,
        channels,
        sampleRate,
        records,
        durationSeconds: Math.max(0, durationSeconds),
        bytes,
        tags: input.tags ?? [],
        labelCount,
        labelSeconds,
        problems,
    };
}

export function summarize(entries: CatalogEntry[]): CatalogSummary {
    const summary: CatalogSummary = {
        recordings: entries.length,
        streams: new Set(entries.map(e => e.stream)).size,
        totalSeconds: 0,
        totalBytes: 0,
        labeled: 0,
        labelSecondsByCategory: {},
        recordingsByTag: {},
        recordingsByType: {},
        withProblems: 0,
    };
    for (const e of entries) {
        summary.totalSeconds += e.durationSeconds;
        summary.totalBytes += e.bytes;
        if (e.labelCount > 0) { summary.labeled++; }
        if (e.problems.length > 0) { summary.withProblems++; }
        summary.recordingsByType[e.mediaType] = (summary.recordingsByType[e.mediaType] ?? 0) + 1;
        for (const [category, seconds] of Object.entries(e.labelSeconds)) {
            summary.labelSecondsByCategory[category] = (summary.labelSecondsByCategory[category] ?? 0) + seconds;
        }
        for (const tag of e.tags) {
            summary.recordingsByTag[tag] = (summary.recordingsByTag[tag] ?? 0) + 1;
        }
    }
    return summary;
}
