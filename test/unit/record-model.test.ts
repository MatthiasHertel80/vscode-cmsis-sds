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
import { describe, expect, it } from 'vitest';
import { parseSdsBuffer } from '../../src/sds';
import type { SdsRecord } from '../../src/sds';
import {
    deleteRecords,
    indexAtTime,
    pageRows,
    rebaseTimestamps,
    serializeRecords,
    trimRecords,
    validateIndices,
    writeFileAtomic,
} from '../../src/editor/recordModel';

function records(n: number, step = 10): SdsRecord[] {
    return Array.from({ length: n }, (_, i) => {
        const data = Buffer.alloc(4);
        data.writeInt16LE(i, 0);
        data.writeInt16LE(-i, 2);
        return { timestamp: 1000 + i * step, dataSize: 4, data };
    });
}

describe('record model', () => {
    it('validates indices strictly', () => {
        expect(validateIndices([3, 1, 3], 5)).toEqual([1, 3]);
        expect(() => validateIndices([], 5)).toThrow(/No records/);
        expect(() => validateIndices([5], 5)).toThrow(/Invalid/);
        expect(() => validateIndices([1.5], 5)).toThrow(/Invalid/);
        expect(() => validateIndices(['1'], 5)).toThrow(/Invalid/);
        expect(() => validateIndices('1', 5)).toThrow(/No records/);
    });

    it('deletes records without mutating the input', () => {
        const input = records(5);
        const result = deleteRecords(input, [0, 4]);
        expect(result.map(r => r.timestamp)).toEqual([1010, 1020, 1030]);
        expect(input).toHaveLength(5);
        expect(() => deleteRecords(input, [0, 1, 2, 3, 4])).toThrow(/every record/);
    });

    it('trims inclusively and rejects bad or no-op ranges', () => {
        const input = records(10);
        expect(trimRecords(input, 2, 4).map(r => r.timestamp)).toEqual([1020, 1030, 1040]);
        expect(() => trimRecords(input, 4, 2)).toThrow(/must not come after/);
        expect(() => trimRecords(input, 0, 9)).toThrow(/whole file/);
        expect(() => trimRecords(input, NaN, 3)).toThrow(/Invalid/);
        expect(() => trimRecords(input, 0, 10)).toThrow(/Invalid/);
    });

    it('shifts timestamps while keeping spacing and the 32-bit range', () => {
        expect(rebaseTimestamps(records(3), 0).map(r => r.timestamp)).toEqual([0, 10, 20]);
        expect(() => rebaseTimestamps(records(3), 0xffffffff)).toThrow(/32-bit/);
        expect(() => rebaseTimestamps(records(3), -1)).toThrow(/between/);
    });

    it('serializes to the SDS binary format and parses back', () => {
        const input = records(4);
        const parsed = parseSdsBuffer(serializeRecords(input));
        expect(parsed.records.map(r => [r.timestamp, r.dataSize])).toEqual(input.map(r => [r.timestamp, 4]));
        expect(parsed.records[3].data.equals(input[3].data)).toBe(true);
    });

    it('writes atomically without leaving temp files', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-editor-'));
        try {
            const file = path.join(dir, 'a.0.sds');
            fs.writeFileSync(file, 'old');
            writeFileAtomic(file, serializeRecords(records(2)));
            expect(fs.readdirSync(dir)).toEqual(['a.0.sds']);
            expect(fs.statSync(file).size).toBe(24);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('pages rows with decoded values when metadata is known', () => {
        const input = records(250);
        const content = [{ value: 'a', type: 'int16_t' as const }, { value: 'b', type: 'int16_t' as const }];
        const page = pageRows(input, 200, 100, 1000, content);
        expect(page).toHaveLength(50);
        expect(page[0]).toMatchObject({ index: 200, timestamp: 3000, timeSeconds: 3, deltaMs: 10, size: 4, preview: 'a=200, b=-200' });
        expect(pageRows(input, 0, 2, 1000)[0]).toMatchObject({ deltaMs: null, preview: '00 00 00 00' });
        expect(pageRows(input, -5, 99999, 1000)).toHaveLength(250);
    });

    it('finds the first record at or after a time', () => {
        const input = records(10);
        expect(indexAtTime(input, 1.035, 1000)).toBe(4);
        expect(indexAtTime(input, 0, 1000)).toBe(0);
        expect(indexAtTime(input, 99, 1000)).toBe(9);
    });
});
