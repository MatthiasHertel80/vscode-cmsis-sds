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
 * Pure record-level edit operations for the SDS record editor.
 * Every operation returns a new array and never mutates its input, so the
 * previous array can serve as the undo snapshot (record buffers are shared).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import { SdsContentValue, SdsRecord, decodeRecord, sdsFrameSize } from '../sds';

export const MAX_EDITABLE_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_PAGE_SIZE = 500;
const RECORD_HEADER_BYTES = 8;

export interface RecordRow {
    index: number;
    timestamp: number;
    timeSeconds: number;
    deltaMs: number | null;
    size: number;
    preview: string;
}

/** Throws unless every value is an integer index into a list of `length` records. */
export function validateIndices(indices: unknown, length: number): number[] {
    if (!Array.isArray(indices) || indices.length === 0) {
        throw new Error('No records selected.');
    }
    const unique = new Set<number>();
    for (const value of indices) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= length) {
            throw new Error(`Invalid record index: ${String(value)}`);
        }
        unique.add(value);
    }
    return [...unique].sort((a, b) => a - b);
}

export function deleteRecords(records: readonly SdsRecord[], indices: unknown): SdsRecord[] {
    const valid = new Set(validateIndices(indices, records.length));
    if (valid.size === records.length) {
        throw new Error('Refusing to delete every record; delete the file instead.');
    }
    return records.filter((_, i) => !valid.has(i));
}

/** Keeps records `start..end` (inclusive, 0-based). */
export function trimRecords(records: readonly SdsRecord[], start: unknown, end: unknown): SdsRecord[] {
    const [s] = validateIndices([start], records.length);
    const [e] = validateIndices([end], records.length);
    if (s > e) {
        throw new Error('The first record must not come after the last record.');
    }
    if (s === 0 && e === records.length - 1) {
        throw new Error('The range covers the whole file; nothing to trim.');
    }
    return records.slice(s, e + 1);
}

/** Shifts every timestamp so the first record starts at `newStart` ticks. */
export function rebaseTimestamps(records: readonly SdsRecord[], newStart: unknown): SdsRecord[] {
    if (typeof newStart !== 'number' || !Number.isInteger(newStart) || newStart < 0 || newStart > 0xffffffff) {
        throw new Error('The new start must be an integer tick count between 0 and 4294967295.');
    }
    if (records.length === 0) {
        return [];
    }
    const offset = newStart - records[0].timestamp;
    return records.map(r => {
        const timestamp = r.timestamp + offset;
        if (timestamp < 0 || timestamp > 0xffffffff) {
            throw new Error('Shifting would move timestamps outside the 32-bit range.');
        }
        return { ...r, timestamp };
    });
}

export function serializeRecords(records: readonly SdsRecord[]): Buffer {
    const total = records.reduce((sum, r) => sum + RECORD_HEADER_BYTES + r.data.length, 0);
    const out = Buffer.alloc(total);
    let offset = 0;
    for (const r of records) {
        out.writeUInt32LE(r.timestamp >>> 0, offset);
        out.writeUInt32LE(r.data.length, offset + 4);
        r.data.copy(out, offset + RECORD_HEADER_BYTES);
        offset += RECORD_HEADER_BYTES + r.data.length;
    }
    return out;
}

/** Writes via a temporary file and rename, so an interrupted save never truncates the target. */
export function writeFileAtomic(filePath: string, data: Buffer): void {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, data);
    try {
        fs.renameSync(tmp, filePath);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
}

function hexPreview(data: Buffer, bytes = 16): string {
    const head = data.subarray(0, bytes).toString('hex').replace(/(..)/g, '$1 ').trim();
    return data.length > bytes ? `${head} …` : head;
}

function formatValue(v: number): string {
    return Number.isInteger(v) ? String(v) : v.toPrecision(6);
}

/** One page of rows for the table; decodes the first frame when channel metadata is known. */
export function pageRows(
    records: readonly SdsRecord[],
    offset: unknown,
    limit: unknown,
    tickFrequency: number,
    content?: SdsContentValue[]
): RecordRow[] {
    const start = typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const size = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : 100;
    const frameBytes = content && content.length > 0 && !content.some(c => c.image || c.video || c.audio) ? sdsFrameSize(content) : 0;
    const rows: RecordRow[] = [];
    for (let i = start; i < Math.min(records.length, start + size); i++) {
        const r = records[i];
        let preview = hexPreview(r.data);
        if (frameBytes > 0 && content && r.data.length >= frameBytes) {
            const decoded = decodeRecord(r, content, tickFrequency, i);
            const frames = Math.floor(r.data.length / frameBytes);
            preview = Object.entries(decoded.values).map(([k, v]) => `${k}=${formatValue(v)}`).join(', ')
                + (frames > 1 ? `  (+${frames - 1} more frame${frames > 2 ? 's' : ''})` : '');
        }
        rows.push({
            index: i,
            timestamp: r.timestamp,
            timeSeconds: r.timestamp / tickFrequency,
            deltaMs: i > 0 ? ((r.timestamp - records[i - 1].timestamp) / tickFrequency) * 1000 : null,
            size: r.data.length,
            preview,
        });
    }
    return rows;
}

/** Index of the first record at or after `timeSeconds`. */
export function indexAtTime(records: readonly SdsRecord[], timeSeconds: number, tickFrequency: number): number {
    const ticks = timeSeconds * tickFrequency;
    let lo = 0;
    let hi = records.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (records[mid].timestamp < ticks) { lo = mid + 1; } else { hi = mid; }
    }
    return Math.min(lo, Math.max(0, records.length - 1));
}
