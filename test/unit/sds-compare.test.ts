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
import { writeMetadataFile, writeSdsFile } from '../../src/sds';
import type { SdsRecord } from '../../src/sds';
import {
    channelStats,
    compareRecordings,
    compareSeries,
    interpolate,
    renderCompareMarkdown,
} from '../../src/compare/sdsCompare';

let dir: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-compare-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function recording(name: string, values: number[], options: { startTick?: number; stepTicks?: number; channel?: string; rate?: number } = {}) {
    const sdsFilePath = path.join(dir, `${name}.0.sds`);
    const metadataPath = path.join(dir, `${name}.sds.yml`);
    const step = options.stepTicks ?? 10;
    const records: SdsRecord[] = values.map((v, i) => {
        const data = Buffer.alloc(4);
        data.writeFloatLE(v, 0);
        return { timestamp: (options.startTick ?? 0) + i * step, dataSize: 4, data };
    });
    writeSdsFile(sdsFilePath, records);
    writeMetadataFile(metadataPath, {
        sds: { name, 'sample-frequency': options.rate ?? 100, 'tick-frequency': 1000, content: [{ value: options.channel ?? 'x', type: 'float' }] },
    });
    return { sdsFilePath, metadataPath };
}

describe('compare helpers', () => {
    it('computes channel statistics', () => {
        expect(channelStats([1, 2, 3, 4, NaN])).toMatchObject({ count: 4, min: 1, max: 4, mean: 2.5 });
        expect(channelStats([3, 4])?.rms).toBeCloseTo(Math.sqrt(12.5));
        expect(channelStats([])).toBeUndefined();
    });

    it('interpolates linearly and refuses to extrapolate', () => {
        expect(interpolate([0, 1, 2], [0, 10, 20], 1.5)).toBe(15);
        expect(interpolate([0, 1], [0, 10], 2)).toBeNaN();
        // Duplicate timestamps resolve to the later sample.
        expect(interpolate([0, 0, 1], [5, 6, 7], 0)).toBe(6);
    });

    it('compares series sampled at different rates', () => {
        const ta = [0, 0.5, 1];
        const tb = [0, 0.25, 0.5, 0.75, 1];
        const result = compareSeries(ta, [0, 1, 2], tb, [0, 0.5, 1, 1.5, 2]);
        expect(result).toMatchObject({ overlapSamples: 3, rmse: 0, maxAbsDiff: 0 });
        expect(result.correlation).toBeCloseTo(1);
        const shifted = compareSeries(ta, [1, 2, 3], ta, [0, 1, 2]);
        expect(shifted.rmse).toBeCloseTo(1);
        expect(shifted.correlation).toBeCloseTo(1);
    });
});

describe('compareRecordings', () => {
    it('detects byte-identical files', () => {
        const a = recording('A', [1, 2, 3]);
        const report = compareRecordings(a, a);
        expect(report.identical).toBe(true);
        expect(report.channels[0]).toMatchObject({ channel: 'x', rmse: 0 });
    });

    it('aligns recordings on relative time and reports the largest difference', () => {
        const a = recording('A', [0, 1, 2, 3, 4]);
        const b = recording('B', [0, 1, 2, 9, 4], { startTick: 5000 });
        const report = compareRecordings(a, b);
        expect(report.identical).toBe(false);
        expect(report.metadataDiffs).toEqual([{ field: 'name', existingValue: 'A', newValue: 'B' }]);
        const x = report.channels[0];
        expect(x.overlapSamples).toBe(5);
        expect(x.maxAbsDiff).toBeCloseTo(6);
        expect(x.maxAbsDiffAtSeconds).toBeCloseTo(0.03);
        expect(report.a.timing).toMatchObject({ records: 5, nonMonotonic: 0 });
        expect(report.a.timing.meanIntervalMs).toBeCloseTo(10);
    });

    it('lists channels that exist on one side only and notes different durations', () => {
        const a = recording('A', [1, 2, 3, 4], { channel: 'x' });
        const b = recording('B', [1, 2], { channel: 'y' });
        const report = compareRecordings(a, b);
        expect(report.channels.map(c => [c.channel, !!c.a, !!c.b])).toEqual([['x', true, false], ['y', false, true]]);
        expect(report.notes.some(n => n.includes('Durations differ'))).toBe(true);
    });

    it('flags timestamps that go backwards', () => {
        const sdsFilePath = path.join(dir, 'W.0.sds');
        const data = Buffer.alloc(4);
        writeSdsFile(sdsFilePath, [100, 200, 50].map(timestamp => ({ timestamp, dataSize: 4, data })));
        const report = compareRecordings({ sdsFilePath }, { sdsFilePath });
        expect(report.a.timing.nonMonotonic).toBe(1);
        expect(report.a.warnings.join(' ')).toMatch(/go backwards/);
        expect(report.a.warnings.join(' ')).toMatch(/No .sds.yml/);
    });

    it('renders markdown that escapes untrusted names', () => {
        const a = recording('A', [1, 2], { channel: 'x|<img src=x>' });
        const markdown = renderCompareMarkdown(compareRecordings(a, a));
        expect(markdown).toContain('# SDS comparison');
        expect(markdown).toContain('byte-identical');
        expect(markdown).toContain('x\\|\\<img src=x\\>');
        expect(markdown).not.toMatch(/[^\\]<img/);
    });
});
