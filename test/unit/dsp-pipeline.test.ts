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

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { BiquadCascade, cascadeGain, designButterworth, movingAverage, removeDc, validateFilterSpec } from '../../src/dsp/filters';
import { DspPipeline, defaultBlock, runPipeline, validatePipeline, BLOCK_TYPES } from '../../src/dsp/pipeline';
import { cFloat, cmsisCoefficients, generateC } from '../../src/dsp/cExport';

const db = (g: number) => 20 * Math.log10(g);

describe('Butterworth design', () => {
    it.each([1, 2, 3, 4, 6, 8])('order %i low/high-pass: unity pass band, -3 dB at the cut-off, stable', order => {
        for (const type of ['lowpass', 'highpass'] as const) {
            const sos = designButterworth({ type, order, cutoffHz: 100 }, 1000);
            expect(sos).toHaveLength(Math.ceil(order / 2));
            expect(db(cascadeGain(sos, 100, 1000))).toBeCloseTo(-3.0103, 3);
            expect(cascadeGain(sos, type === 'lowpass' ? 0 : 499.999, 1000)).toBeCloseTo(1, 5);
            for (const q of sos) {
                // Stability: both roots of z^2 + a1 z + a2 inside the unit circle.
                expect(Math.abs(q.a2)).toBeLessThan(1);
                expect(Math.abs(q.a1)).toBeLessThan(1 + q.a2);
            }
        }
    });

    it.each([1, 2, 3, 4])('order %i band-pass/stop: -3 dB at both edges, correct centre', order => {
        const fs = 1000;
        const f0 = (fs / Math.PI) * Math.atan(Math.sqrt(Math.tan(Math.PI * 0.1) * Math.tan(Math.PI * 0.2)));
        const bp = designButterworth({ type: 'bandpass', order, lowHz: 100, highHz: 200 }, fs);
        const bs = designButterworth({ type: 'bandstop', order, lowHz: 100, highHz: 200 }, fs);
        expect(bp).toHaveLength(order);
        for (const sos of [bp, bs]) {
            expect(db(cascadeGain(sos, 100, fs))).toBeCloseTo(-3.0103, 3);
            expect(db(cascadeGain(sos, 200, fs))).toBeCloseTo(-3.0103, 3);
        }
        expect(cascadeGain(bp, f0, fs)).toBeCloseTo(1, 6);
        expect(cascadeGain(bs, f0, fs)).toBeLessThan(1e-6);
        expect(cascadeGain(bs, 0, fs)).toBeCloseTo(1, 6);
        expect(cascadeGain(bs, 499.999, fs)).toBeCloseTo(1, 4);
    });

    it('rejects invalid specifications', () => {
        expect(validateFilterSpec({ type: 'lowpass', order: 4, cutoffHz: 500 }, 1000)).toMatch(/Nyquist/);
        expect(validateFilterSpec({ type: 'lowpass', order: 0, cutoffHz: 10 }, 1000)).toMatch(/order/);
        expect(validateFilterSpec({ type: 'bandpass', order: 2, lowHz: 200, highHz: 100 }, 1000)).toMatch(/below/);
        expect(() => designButterworth({ type: 'highpass', order: 2, cutoffHz: -1 }, 1000)).toThrow();
    });

    it('filters a sine as the frequency response predicts', () => {
        const fs = 1000;
        const sos = designButterworth({ type: 'lowpass', order: 4, cutoffHz: 50 }, fs);
        const x = Array.from({ length: 4000 }, (_, n) => Math.sin(2 * Math.PI * 100 * n / fs));
        const y = new BiquadCascade(sos).process(x);
        // RMS over whole periods of the settled output, scaled to amplitude.
        const tail = Array.from(y.slice(2000));
        const amplitude = Math.sqrt(2 * tail.reduce((a, v) => a + v * v, 0) / tail.length);
        expect(amplitude).toBeCloseTo(cascadeGain(sos, 100, fs), 4);
    });
});

describe('simple blocks', () => {
    it('moving average is causal and exact', () => {
        expect(Array.from(movingAverage([3, 3, 3, 9, 0, 0], 3))).toEqual([3, 3, 3, 5, 4, 3]);
        expect(Array.from(movingAverage([0, 0, 0, 9, 0, 0, 0], 3))).toEqual([0, 0, 0, 3, 3, 3, 0]);
    });

    it('DC blocker removes a constant offset', () => {
        const y = removeDc(Array.from({ length: 5000 }, () => 5), 0.99);
        expect(Math.abs(y[4999])).toBeLessThan(1e-6);
    });
});

describe('pipeline validation', () => {
    it('provides valid defaults for every block type', () => {
        const pipeline = validatePipeline({ sampleRate: 1000, blocks: BLOCK_TYPES.map(t => defaultBlock(t, 1000)) });
        expect(pipeline.blocks).toHaveLength(BLOCK_TYPES.length);
        expect(pipeline.name).toBe('sds_pipeline');
    });

    it('collects all errors from an untrusted file', () => {
        expect(() => validatePipeline({ sampleRate: 100, blocks: [{ type: 'lowpass', order: 2, cutoffHz: 80 }, { type: 'rm -rf' }] }))
            .toThrow(/Block 1: .*Nyquist.*Block 2: Unknown block type/);
        expect(() => validatePipeline({ sampleRate: 0, blocks: [] })).toThrow(/sample rate/);
        // Names that are not C identifiers fall back to the default.
        expect(validatePipeline({ name: 'x */ evil(); /*', sampleRate: 100, blocks: [] }).name).toBe('sds_pipeline');
    });
});

describe('C export', () => {
    const pipeline: DspPipeline = {
        version: 1,
        name: 'accel_filter',
        sampleRate: 1000,
        blocks: [
            { type: 'removeDc', alpha: 0.995 },
            { type: 'highpass', order: 2, cutoffHz: 5 },
            { type: 'lowpass', order: 5, cutoffHz: 120 },
            { type: 'bandstop', order: 2, lowHz: 45, highHz: 55 },
            { type: 'bandpass', order: 1, lowHz: 2, highHz: 300 },
            { type: 'movingAverage', length: 5 },
            { type: 'gain', factor: 2.5 },
            { type: 'offset', value: -0.25 },
        ],
    };

    it('emits CMSIS coefficient order with negated feedback terms', () => {
        const sos = designButterworth({ type: 'lowpass', order: 2, cutoffHz: 100 }, 1000);
        expect(cmsisCoefficients(sos)).toEqual([sos[0].b0, sos[0].b1, sos[0].b2, -sos[0].a1, -sos[0].a2]);
        expect(cFloat(1)).toBe('1.00000000f');
        expect(cFloat(-1.5e-7)).toBe('-1.50000000e-7f');
        expect(() => cFloat(NaN)).toThrow();
    });

    it('generates a header with the documented API and no definitions', () => {
        const c = generateC(pipeline);
        expect(c.headerName).toBe('accel_filter.h');
        expect(c.header).toContain('void accel_filter_init(void);');
        expect(c.header).toContain('void accel_filter_process(const float32_t *pSrc, float32_t *pDst, uint32_t blockSize);');
        expect(c.header).not.toMatch(/static /);
        expect(c.source).toContain('arm_biquad_cascade_df2T_init_f32(&b3_inst, 3U, b3_coeffs, b3_state);');
    });

    const cc = spawnSync('cc', ['--version']).status === 0 ? 'cc' : undefined;

    it.skipIf(!cc)('compiles and matches the TypeScript preview sample by sample (any block size)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-dsp-c-'));
        try {
            const gen = generateC(pipeline);
            fs.writeFileSync(path.join(dir, gen.headerName), gen.header);
            fs.writeFileSync(path.join(dir, gen.sourceName), gen.source);
            // Reference implementations with CMSIS-DSP signatures and semantics.
            fs.writeFileSync(path.join(dir, 'arm_math.h'), `
#include <stdint.h>
typedef float float32_t;
typedef double float64_t;
typedef struct { uint8_t numStages; float32_t *pState; const float32_t *pCoeffs; } arm_biquad_cascade_df2T_instance_f32;
static inline void arm_biquad_cascade_df2T_init_f32(arm_biquad_cascade_df2T_instance_f32 *S, uint8_t numStages, const float32_t *pCoeffs, float32_t *pState) {
    S->numStages = numStages; S->pCoeffs = pCoeffs; S->pState = pState;
    for (uint32_t i = 0; i < 2U * numStages; i++) { pState[i] = 0.0f; }
}
static inline void arm_biquad_cascade_df2T_f32(const arm_biquad_cascade_df2T_instance_f32 *S, const float32_t *pSrc, float32_t *pDst, uint32_t blockSize) {
    const float32_t *pIn = pSrc;
    for (uint32_t s = 0; s < S->numStages; s++) {
        const float32_t *c = &S->pCoeffs[5U * s];
        float32_t d1 = S->pState[2U * s], d2 = S->pState[2U * s + 1U];
        for (uint32_t n = 0; n < blockSize; n++) {
            float32_t x = pIn[n];
            float32_t y = c[0] * x + d1;
            d1 = c[1] * x + c[3] * y + d2;
            d2 = c[2] * x + c[4] * y;
            pDst[n] = y;
        }
        S->pState[2U * s] = d1; S->pState[2U * s + 1U] = d2;
        pIn = pDst;
    }
}
static inline void arm_scale_f32(const float32_t *pSrc, float32_t scale, float32_t *pDst, uint32_t blockSize) { for (uint32_t n = 0; n < blockSize; n++) { pDst[n] = pSrc[n] * scale; } }
static inline void arm_offset_f32(const float32_t *pSrc, float32_t offset, float32_t *pDst, uint32_t blockSize) { for (uint32_t n = 0; n < blockSize; n++) { pDst[n] = pSrc[n] + offset; } }
`);
            const n = 3000;
            const input = Array.from({ length: n }, (_, i) => 1.5 + Math.sin(2 * Math.PI * 50 * i / 1000) + 0.5 * Math.sin(2 * Math.PI * 20 * i / 1000) + 0.2 * Math.sin(i * 1.3));
            fs.writeFileSync(path.join(dir, 'main.c'), `
#include <stdio.h>
#include "accel_filter.h"
static const float32_t input[${n}] = { ${input.map(v => cFloat(v)).join(', ')} };
static float32_t output[${n}];
int main(void) {
    accel_filter_init();
    /* Uneven block sizes prove that state carries across calls. */
    uint32_t pos = 0U, sizes[] = { 1U, 7U, 64U, 333U };
    for (uint32_t i = 0U; pos < ${n}U; i++) {
        uint32_t len = sizes[i % 4U];
        if (pos + len > ${n}U) { len = ${n}U - pos; }
        accel_filter_process(&input[pos], &output[pos], len);
        pos += len;
    }
    for (uint32_t i = 0U; i < ${n}U; i++) { printf("%.9g\\n", (double)output[i]); }
    return 0;
}
`);
            const exe = path.join(dir, 'pipeline');
            execFileSync(cc as string, ['-std=c99', '-Wall', '-Wextra', '-Werror', '-pedantic', '-O1', '-I', dir, path.join(dir, 'accel_filter.c'), path.join(dir, 'main.c'), '-o', exe]);
            const fromC = execFileSync(exe, { encoding: 'utf-8' }).trim().split('\n').map(Number);
            const expected = runPipeline(pipeline, input.map(v => Math.fround(v)));
            expect(fromC).toHaveLength(n);
            const scaleRef = Math.max(...Array.from(expected).map(Math.abs));
            const maxErr = Math.max(...fromC.map((v, i) => Math.abs(v - expected[i])));
            // float32 firmware vs float64 preview: agreement to ~1e-4 of full scale.
            expect(maxErr / scaleRef).toBeLessThan(1e-4);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('preview decimation', () => {
    it('keeps the extremes of both series in time order', async () => {
        vi.doMock('vscode', () => ({}));
        const { decimatePair } = await import('../../src/dsp/sdsDspPanel');
        const time = Array.from({ length: 1000 }, (_, i) => i);
        const input = time.map(i => (i === 437 ? 50 : 0));
        const output = time.map(i => (i === 900 ? -7 : 1));
        const points = decimatePair(time, input, output, 10);
        expect(points.filter(p => p.series === 'input').some(p => p.v === 50 && p.t === 437)).toBe(true);
        expect(points.filter(p => p.series === 'output').some(p => p.v === -7)).toBe(true);
        expect(points.length).toBeLessThanOrEqual(10 * 4);
        const inputTimes = points.filter(p => p.series === 'input').map(p => p.t);
        expect(inputTimes).toEqual([...inputTimes].sort((a, b) => a - b));
    });
});
