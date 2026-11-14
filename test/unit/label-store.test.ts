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
    addCategory,
    addLabel,
    categoryAt,
    emptyLabelSet,
    labelsPathFor,
    loadLabelSet,
    removeCategory,
    removeLabel,
    sanitizeLabelSet,
    saveLabelSet,
    updateLabel,
} from '../../src/labeling/labelStore';

let dir: string;
let sds: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-labels-'));
    sds = path.join(dir, 'Accelerometer.0.sds');
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('labelStore', () => {
    it('returns an empty set when no labels file exists', () => {
        expect(loadLabelSet(sds)).toEqual(emptyLabelSet());
    });

    it('round-trips labels through an atomic save', () => {
        const { set } = addLabel(emptyLabelSet(), { category: 'walk', startTimeSeconds: 2, endTimeSeconds: 1, notes: ' first ' });
        const saved = saveLabelSet(sds, set);
        expect(fs.readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);
        const loaded = loadLabelSet(sds);
        expect(loaded).toEqual(saved);
        expect(loaded.labels[0]).toMatchObject({ category: 'walk', startTimeSeconds: 1, endTimeSeconds: 2, notes: 'first' });
        expect(loaded.categories).toEqual(['walk']);
    });

    it('drops invalid entries and strips control characters from untrusted files', () => {
        fs.writeFileSync(labelsPathFor(sds), JSON.stringify({
            categories: ['ok', '', 42, 'x'.repeat(65)],
            labels: [
                { id: 'a', category: 'ok', startTimeSeconds: 0, endTimeSeconds: 1 },
                { id: 'b', category: 'bad', startTimeSeconds: 'NaN', endTimeSeconds: 1 },
                { id: '../../evil', category: 'run\u0000', startTimeSeconds: 3, endTimeSeconds: 4, notes: '<img src=x onerror=alert(1)>' },
                null,
            ],
        }));
        const set = loadLabelSet(sds);
        expect(set.labels).toHaveLength(2);
        expect(set.categories).toEqual(['ok', 'run']);
        const run = set.labels.find(l => l.category === 'run');
        expect(run?.id).not.toBe('../../evil');
        // Notes are kept as plain text; the webview renders them through React, which escapes them.
        expect(run?.notes).toBe('<img src=x onerror=alert(1)>');
    });

    it('accepts SDS Studio label files with extra fields', () => {
        const set = sanitizeLabelSet({
            sdsFile: 'x.sds',
            categories: ['idle'],
            labels: [{ id: 'l1', category: 'idle', startTimestamp: 0, endTimestamp: 10, startTimeSeconds: 0, endTimeSeconds: 0.01, bbox: { x: 1 } }],
            createdAt: '2026-01-01T00:00:00Z',
            modifiedAt: '2026-01-02T00:00:00Z',
        });
        expect(set.labels).toEqual([{ id: 'l1', category: 'idle', startTimeSeconds: 0, endTimeSeconds: 0.01 }]);
        expect(set.modifiedAt).toBe('2026-01-02T00:00:00.000Z');
    });

    it('rejects a malformed JSON file with a clear error', () => {
        fs.writeFileSync(labelsPathFor(sds), '{ not json');
        expect(() => loadLabelSet(sds)).toThrow(/not valid JSON/);
    });

    it('updates, removes and finds labels by time', () => {
        let set = addLabel(emptyLabelSet(), { category: 'a', startTimeSeconds: 0, endTimeSeconds: 2 }).set;
        const added = addLabel(set, { category: 'b', startTimeSeconds: 1, endTimeSeconds: 3 });
        set = added.set;
        expect(categoryAt(set, 0.5)).toBe('a');
        expect(categoryAt(set, 1.5)).toBe('b');
        expect(categoryAt(set, 5)).toBeUndefined();

        set = updateLabel(set, added.label.id, { category: 'c', notes: 'n' });
        expect(set.categories).toEqual(['a', 'b', 'c']);
        expect(categoryAt(set, 2.5)).toBe('c');

        set = removeLabel(set, added.label.id);
        expect(set.labels).toHaveLength(1);
        expect(() => updateLabel(set, 'missing', {})).toThrow(/not found/);
    });

    it('manages categories and refuses to remove one in use', () => {
        let set = addCategory(emptyLabelSet(), '  idle ');
        expect(set.categories).toEqual(['idle']);
        expect(addCategory(set, 'idle')).toBe(set);
        expect(() => addCategory(set, '')).toThrow();
        set = addLabel(set, { category: 'idle', startTimeSeconds: 0, endTimeSeconds: 1 }).set;
        expect(() => removeCategory(set, 'idle')).toThrow(/still used/);
        set = removeCategory(addCategory(set, 'spare'), 'spare');
        expect(set.categories).toEqual(['idle']);
    });

    it('refuses to add a label without a category', () => {
        expect(() => addLabel(emptyLabelSet(), { category: ' ', startTimeSeconds: 0, endTimeSeconds: 1 })).toThrow(/Invalid label/);
    });
});
