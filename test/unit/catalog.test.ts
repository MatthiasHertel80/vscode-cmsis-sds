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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    TAGS_FILE, allTags, buildCatalogEntry, loadTags, matchesQuery, normalizeTag, sanitizeTagMap, saveTags, setTagsFor, summarize, tagKey,
} from '../../src/catalog/catalog';
import { addLabel, emptyLabelSet, saveLabelSet } from '../../src/labeling/labelStore';

let dir: string;

function writeSds(file: string, timestamps: number[], bytesPerRecord: number, trailing = 0): void {
    const parts: Buffer[] = [];
    for (const t of timestamps) {
        const h = Buffer.alloc(8);
        h.writeUInt32LE(t, 0);
        h.writeUInt32LE(bytesPerRecord, 4);
        parts.push(h, Buffer.alloc(bytesPerRecord));
    }
    parts.push(Buffer.alloc(trailing, 0xff));
    fs.writeFileSync(file, Buffer.concat(parts));
}

const META = `sds:
  name: Accelerometer
  description: Wrist accelerometer
  sample-frequency: 100
  tick-frequency: 1000
  content:
    - value: x
      type: float
    - value: y
      type: float
`;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-catalog-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('tags', () => {
    it('normalizes and rejects tags', () => {
        expect(normalizeTag('  Walking Fast ')).toBe('walking-fast');
        expect(normalizeTag('board:stm32/u5')).toBe('board:stm32/u5');
        expect(normalizeTag('<script>')).toBeNull();
        expect(normalizeTag('')).toBeNull();
        expect(normalizeTag('x'.repeat(41))).toBeNull();
        expect(normalizeTag(42)).toBeNull();
    });

    it('builds workspace-relative keys and refuses outside paths', () => {
        expect(tagKey(dir, path.join(dir, 'rec', 'A.0.sds'))).toBe('rec/A.0.sds');
        expect(tagKey(dir, path.join(os.tmpdir(), 'elsewhere.sds'))).toBeNull();
    });

    it('drops malicious or malformed entries when loading', () => {
        const map = sanitizeTagMap({ files: {
            '../escape.sds': ['a'],
            '/abs.sds': ['a'],
            'notes.txt': ['a'],
            'ok.0.sds': ['B', 'b', 'bad tag!', 7],
            'empty.0.sds': [],
        } });
        expect(map).toEqual({ 'ok.0.sds': ['b'] });
        expect(sanitizeTagMap(null)).toEqual({});
        expect(sanitizeTagMap({ files: [] })).toEqual({});
    });

    it('round-trips through .vscode/sds-tags.json atomically and sorted', () => {
        let map = setTagsFor({}, 'b.0.sds', ['walk', 'outdoor']);
        map = setTagsFor(map, 'a.0.sds', ['run']);
        saveTags(dir, map);
        const text = fs.readFileSync(path.join(dir, TAGS_FILE), 'utf-8');
        expect(text.indexOf('a.0.sds')).toBeLessThan(text.indexOf('b.0.sds'));
        expect(fs.readdirSync(path.join(dir, '.vscode')).filter(f => f.endsWith('.tmp'))).toEqual([]);
        expect(loadTags(dir)).toEqual({ 'a.0.sds': ['run'], 'b.0.sds': ['outdoor', 'walk'] });
        expect(allTags(loadTags(dir))).toEqual(['outdoor', 'run', 'walk']);
        expect(setTagsFor(map, 'a.0.sds', [])).not.toHaveProperty(['a.0.sds']);
    });

    it('returns an empty map for a missing or corrupt file', () => {
        expect(loadTags(dir)).toEqual({});
        fs.mkdirSync(path.join(dir, '.vscode'));
        fs.writeFileSync(path.join(dir, TAGS_FILE), '{ not json');
        expect(loadTags(dir)).toEqual({});
    });
});

describe('catalog entries', () => {
    it('reads duration, size, metadata and labels', () => {
        const sds = path.join(dir, 'Accelerometer.0.sds');
        const yml = path.join(dir, 'Accelerometer.sds.yml');
        writeSds(sds, [1000, 1500, 3000], 8);
        fs.writeFileSync(yml, META);
        let labels = emptyLabelSet();
        labels = addLabel(labels, { category: 'walk', startTimeSeconds: 0, endTimeSeconds: 1.5 }).set;
        labels = addLabel(labels, { category: 'walk', startTimeSeconds: 1.5, endTimeSeconds: 2 }).set;
        saveLabelSet(sds, labels);

        const e = buildCatalogEntry({ sdsFilePath: sds, relativePath: 'Accelerometer.0.sds', metadataPath: yml, tags: ['wrist'] });
        expect(e.stream).toBe('Accelerometer');
        expect(e.records).toBe(3);
        expect(e.durationSeconds).toBeCloseTo(2);
        expect(e.bytes).toBe(3 * 16);
        expect(e.channels).toEqual(['x', 'y']);
        expect(e.description).toBe('Wrist accelerometer');
        expect(e.labelCount).toBe(2);
        expect(e.labelSeconds.walk).toBeCloseTo(2);
        expect(e.problems).toEqual([]);
    });

    it('reports missing metadata, truncation and empty files instead of throwing', () => {
        const truncated = path.join(dir, 'T.0.sds');
        writeSds(truncated, [0, 10], 4, 5);
        const t = buildCatalogEntry({ sdsFilePath: truncated, relativePath: 'T.0.sds' });
        expect(t.problems).toContain('no metadata');
        expect(t.problems.some(p => p.includes('trailing bytes'))).toBe(true);

        const empty = path.join(dir, 'E.0.sds');
        fs.writeFileSync(empty, Buffer.alloc(0));
        expect(buildCatalogEntry({ sdsFilePath: empty, relativePath: 'E.0.sds' }).problems).toContain('empty');

        const missing = buildCatalogEntry({ sdsFilePath: path.join(dir, 'gone.0.sds'), relativePath: 'gone.0.sds' });
        expect(missing.problems.some(p => p.startsWith('unreadable'))).toBe(true);
    });

    it('summarizes and searches across tags, channels and label categories', () => {
        const sds = path.join(dir, 'Accelerometer.0.sds');
        const yml = path.join(dir, 'Accelerometer.sds.yml');
        writeSds(sds, [0, 2000], 8);
        fs.writeFileSync(yml, META);
        saveLabelSet(sds, addLabel(emptyLabelSet(), { category: 'idle', startTimeSeconds: 0, endTimeSeconds: 1 }).set);
        const a = buildCatalogEntry({ sdsFilePath: sds, relativePath: 'Accelerometer.0.sds', metadataPath: yml, tags: ['lab'] });
        const other = path.join(dir, 'Mic.0.sds');
        writeSds(other, [0, 1000], 4);
        const b = buildCatalogEntry({ sdsFilePath: other, relativePath: 'Mic.0.sds', tags: ['lab', 'noisy'] });

        const s = summarize([a, b]);
        expect(s.recordings).toBe(2);
        expect(s.streams).toBe(2);
        expect(s.totalSeconds).toBeCloseTo(3);
        expect(s.labeled).toBe(1);
        expect(s.withProblems).toBe(1);
        expect(s.recordingsByTag).toEqual({ lab: 2, noisy: 1 });
        expect(s.labelSecondsByCategory.idle).toBeCloseTo(1);

        expect(matchesQuery(a, '#lab idle')).toBe(true);
        expect(matchesQuery(a, 'accel x')).toBe(true);
        expect(matchesQuery(b, '#noisy')).toBe(true);
        expect(matchesQuery(a, '#noisy')).toBe(false);
        expect(matchesQuery(a, '')).toBe(true);
    });
});
