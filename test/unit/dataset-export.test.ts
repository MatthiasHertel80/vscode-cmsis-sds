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
import * as zlib from 'zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeMetadataFile, writeSdsFile } from '../../src/sds';
import type { SdsMetadata, SdsRecord } from '../../src/sds';
import { addLabel, emptyLabelSet, saveLabelSet } from '../../src/labeling/labelStore';
import {
    assignSplits,
    exportDataset,
    labelWindows,
    safeSegment,
    seededShuffle,
    parseRatios,
    toCsv,
} from '../../src/dataset/datasetExport';
import { crc32, encodePngRgba } from '../../src/dataset/png';

let dir: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-dataset-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

/** 100 Hz float sensor stream, one sample per record, value = sample index. */
function sensorRecording(name: string, seconds: number, labels: Array<[string, number, number]>) {
    const sdsFilePath = path.join(dir, `${name}.0.sds`);
    const metadataPath = path.join(dir, `${name}.sds.yml`);
    const records: SdsRecord[] = [];
    for (let i = 0; i < seconds * 100; i++) {
        const data = Buffer.alloc(4);
        data.writeFloatLE(i, 0);
        records.push({ timestamp: i * 10, dataSize: 4, data });
    }
    writeSdsFile(sdsFilePath, records);
    const metadata: SdsMetadata = {
        sds: { name, 'sample-frequency': 100, 'tick-frequency': 1000, content: [{ value: 'x', type: 'float' }] },
    };
    writeMetadataFile(metadataPath, metadata);
    let set = emptyLabelSet();
    for (const [category, start, end] of labels) {
        set = addLabel(set, { category, startTimeSeconds: start, endTimeSeconds: end }).set;
    }
    saveLabelSet(sdsFilePath, set);
    return { sdsFilePath, metadataPath };
}

describe('dataset split helpers', () => {
    it('shuffles reproducibly for a seed', () => {
        const items = Array.from({ length: 20 }, (_, i) => i);
        expect(seededShuffle(items, 7)).toEqual(seededShuffle(items, 7));
        expect(seededShuffle(items, 7)).not.toEqual(seededShuffle(items, 8));
        expect([...seededShuffle(items, 7)].sort((a, b) => a - b)).toEqual(items);
    });

    it('assigns every key exactly once, independent of input order and duplicates', () => {
        const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
        const a = assignSplits(keys, { train: 70, val: 15, test: 15 }, 1);
        const b = assignSplits([...keys].reverse().concat(['k3']), { train: 70, val: 15, test: 15 }, 1);
        expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
        const counts = { train: 0, val: 0, test: 0 };
        a.forEach(split => counts[split]++);
        expect(counts).toEqual({ train: 6, val: 2, test: 2 });
    });

    it('gives val and test at least one item from three keys on and never empties train', () => {
        const three = assignSplits(['a', 'b', 'c'], { train: 0.8, val: 0.1, test: 0.1 }, 3);
        expect([...three.values()].sort()).toEqual(['test', 'train', 'val']);
        expect([...assignSplits(['a'], { train: 1, val: 1, test: 1 }, 3).values()]).toEqual(['train']);
        expect(() => assignSplits(['a'], { train: 0, val: 1, test: 0 }, 1)).toThrow(/train/);
    });

    it('cuts labels into full windows only', () => {
        const label = { id: 'l', category: 'c', startTimeSeconds: 1, endTimeSeconds: 2.05 };
        expect(labelWindows(label)).toEqual([[1, 2.05]]);
        expect(labelWindows(label, 0.5)).toEqual([[1, 1.5], [1.5, 2]]);
        expect(labelWindows(label, 0.5, 0.25)).toEqual([[1, 1.5], [1.25, 1.75], [1.5, 2]]);
    });

    it('makes path segments safe and CSV cells inert', () => {
        expect(safeSegment('../../etc')).toBe('__.._etc');
        expect(safeSegment('walk fast/slow')).toBe('walk_fast_slow');
        expect(safeSegment('')).toBe('_');
        expect(toCsv([['=cmd()', 'a,b', 'q"x', 1.5]])).toBe('"\'=cmd()","a,b","q""x",1.5\n');
    });

    it('parses split shares from user input', () => {
        expect(parseRatios('70/15/15')).toEqual({ train: 70, val: 15, test: 15 });
        expect(parseRatios('0.8, 0.2, 0')).toEqual({ train: 0.8, val: 0.2, test: 0 });
        expect(parseRatios('70/30')).toMatch(/three/);
        expect(parseRatios('0/50/50')).toMatch(/train/);
    });
});

describe('exportDataset', () => {
    it('exports sensor labels as CSV windows with a manifest, split by recording', () => {
        const sources = [
            sensorRecording('A', 3, [['walk', 0, 1], ['idle', 2, 2.5]]),
            sensorRecording('B', 3, [['walk', 0.5, 1.5]]),
            sensorRecording('C', 3, [['idle', 1, 2]]),
        ];
        const outputDir = path.join(dir, 'out');
        const result = exportDataset({ sources, outputDir, seed: 1, windowSeconds: 0.5 });

        // A: walk 2 windows + idle 1, B: walk 2, C: idle 2.
        expect(result.rows).toHaveLength(7);
        for (const row of result.rows) {
            expect(fs.existsSync(path.join(outputDir, row.file))).toBe(true);
        }
        // Every recording lands in exactly one split.
        const splitPerSource = new Map<string, Set<string>>();
        for (const row of result.rows) {
            splitPerSource.set(row.source, (splitPerSource.get(row.source) ?? new Set()).add(row.split));
        }
        expect([...splitPerSource.values()].every(s => s.size === 1)).toBe(true);
        expect(new Set(result.rows.map(r => r.split))).toEqual(new Set(['train', 'val', 'test']));

        const firstWalk = result.rows.find(r => r.source === sources[0].sdsFilePath && r.category === 'walk');
        const csv = fs.readFileSync(path.join(outputDir, firstWalk!.file), 'utf-8').trim().split('\n');
        expect(csv[0]).toBe('time_s,x');
        expect(csv).toHaveLength(51); // header + 50 samples of a half-open 0.5 s window at 100 Hz
        expect(csv[1]).toBe('0,0');

        const manifest = fs.readFileSync(path.join(outputDir, 'manifest.csv'), 'utf-8').trim().split('\n');
        expect(manifest[0]).toBe('file,category,split,source,label_id,start_s,end_s');
        expect(manifest).toHaveLength(8);
        const summary = JSON.parse(fs.readFileSync(path.join(outputDir, 'dataset.json'), 'utf-8'));
        expect(summary).toMatchObject({ seed: 1, splitBy: 'recording', windowSeconds: 0.5, categories: ['idle', 'walk'] });
    });

    it('exports whole labels inclusive of their end sample', () => {
        const source = sensorRecording('A', 2, [['walk', 0.1, 0.2]]);
        const outputDir = path.join(dir, 'out');
        const result = exportDataset({ sources: [source], outputDir });
        const csv = fs.readFileSync(path.join(outputDir, result.rows[0].file), 'utf-8').trim().split('\n');
        expect(csv.slice(1).map(line => line.split(',')[1])).toEqual(['10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20']);
    });

    it('is reproducible for the same seed', () => {
        const sources = ['A', 'B', 'C', 'D', 'E'].map(n => sensorRecording(n, 1, [['walk', 0, 0.5]]));
        const first = exportDataset({ sources, outputDir: path.join(dir, 'o1'), seed: 9 });
        const second = exportDataset({ sources, outputDir: path.join(dir, 'o2'), seed: 9 });
        expect(second.rows.map(r => [r.file, r.split])).toEqual(first.rows.map(r => [r.file, r.split]));
    });

    it('refuses a non-empty output folder unless overwrite is set', () => {
        const source = sensorRecording('A', 1, [['walk', 0, 0.5]]);
        const outputDir = path.join(dir, 'out');
        fs.mkdirSync(outputDir);
        fs.writeFileSync(path.join(outputDir, 'keep.txt'), 'x');
        expect(() => exportDataset({ sources: [source], outputDir })).toThrow(/not empty/);
        expect(exportDataset({ sources: [source], outputDir, overwrite: true }).rows).toHaveLength(1);
        expect(fs.existsSync(path.join(outputDir, 'keep.txt'))).toBe(true);
    });

    it('keeps category names from escaping the output folder', () => {
        const source = sensorRecording('A', 1, [['../../escape', 0, 0.5]]);
        const outputDir = path.join(dir, 'out');
        const result = exportDataset({ sources: [source], outputDir });
        const written = path.resolve(outputDir, result.rows[0].file);
        expect(written.startsWith(path.resolve(outputDir) + path.sep)).toBe(true);
        expect(result.rows[0].category).toBe('../../escape');
    });

    it('skips recordings without labels or metadata with a warning', () => {
        const labeled = sensorRecording('A', 1, [['walk', 0, 0.5]]);
        const noMeta = sensorRecording('B', 1, [['walk', 0, 0.5]]);
        const unlabeled = path.join(dir, 'C.0.sds');
        writeSdsFile(unlabeled, []);
        const result = exportDataset({
            sources: [labeled, { sdsFilePath: noMeta.sdsFilePath }, { sdsFilePath: unlabeled }],
            outputDir: path.join(dir, 'out'),
        });
        expect(result.rows).toHaveLength(1);
        expect(result.warnings).toEqual(expect.arrayContaining([
            expect.stringContaining('C.0.sds: no labels'),
            expect.stringContaining('B.0.sds: no .sds.yml'),
        ]));
        expect(() => exportDataset({ sources: [{ sdsFilePath: unlabeled }], outputDir: path.join(dir, 'o2') })).toThrow(/has labels/);
    });

    it('exports labeled image frames as PNG files', () => {
        const sdsFilePath = path.join(dir, 'Cam.0.sds');
        const metadataPath = path.join(dir, 'Cam.sds.yml');
        const frames: SdsRecord[] = [0, 1, 2, 3].map(i => {
            const data = Buffer.alloc(2 * 2 * 3, i * 60);
            return { timestamp: i * 100, dataSize: data.length, data };
        });
        writeSdsFile(sdsFilePath, frames);
        writeMetadataFile(metadataPath, {
            sds: {
                name: 'Cam', 'sample-frequency': 10, 'tick-frequency': 1000,
                content: [{ value: 'frame', type: 'uint8_t', image: { pixel_format: 'RGB888', width: 2, height: 2 } }],
            },
        });
        saveLabelSet(sdsFilePath, addLabel(emptyLabelSet(), { category: 'cat', startTimeSeconds: 0.1, endTimeSeconds: 0.2 }).set);

        const result = exportDataset({ sources: [{ sdsFilePath, metadataPath }], outputDir: path.join(dir, 'out') });
        expect(result.rows.map(r => path.basename(r.file))).toEqual(['Cam.0__f1.png', 'Cam.0__f2.png']);
        const png = fs.readFileSync(path.join(dir, 'out', result.rows[0].file));
        expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    });
});

describe('png encoder', () => {
    it('produces a valid PNG whose pixels round-trip', () => {
        const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128]);
        const png = encodePngRgba(rgba, 2, 1);
        expect(png.readUInt32BE(16)).toBe(2);
        expect(png.readUInt32BE(20)).toBe(1);
        const idatLength = png.readUInt32BE(33);
        const idat = png.subarray(41, 41 + idatLength);
        expect([...zlib.inflateSync(idat)]).toEqual([0, ...rgba]);
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
        expect(() => encodePngRgba(rgba, 3, 1)).toThrow(/too small/);
    });
});
