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
 * Digital Butterworth filters designed directly as second-order sections
 * (SOS), the numerically safe form that CMSIS-DSP biquad cascades expect.
 *
 * Design: analog prototype poles → frequency transform (LP/HP/BP/BS) with
 * pre-warped edges → bilinear transform → conjugate pole pairs → biquads,
 * each normalised to unit gain in its pass band. All filtering is causal so
 * the preview matches what the generated firmware computes sample by sample.
 */

export type FilterType = 'lowpass' | 'highpass' | 'bandpass' | 'bandstop';

/** One biquad: H(z) = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2). */
export interface Biquad {
    b0: number;
    b1: number;
    b2: number;
    a1: number;
    a2: number;
}

type Complex = { re: number; im: number };
const c = (re: number, im = 0): Complex => ({ re, im });
const add = (x: Complex, y: Complex) => c(x.re + y.re, x.im + y.im);
const sub = (x: Complex, y: Complex) => c(x.re - y.re, x.im - y.im);
const mul = (x: Complex, y: Complex) => c(x.re * y.re - x.im * y.im, x.re * y.im + x.im * y.re);
const scale = (x: Complex, k: number) => c(x.re * k, x.im * k);
const div = (x: Complex, y: Complex) => {
    const d = y.re * y.re + y.im * y.im;
    return c((x.re * y.re + x.im * y.im) / d, (x.im * y.re - x.re * y.im) / d);
};
const csqrt = (x: Complex): Complex => {
    const r = Math.hypot(x.re, x.im);
    const re = Math.sqrt((r + x.re) / 2);
    const im = Math.sign(x.im || 1) * Math.sqrt(Math.max(0, (r - x.re) / 2));
    return c(re, im);
};

const MAX_ORDER = 10;

export interface FilterSpec {
    type: FilterType;
    order: number;
    /** Cut-off for low/high-pass. */
    cutoffHz?: number | undefined;
    /** Band edges for band-pass/stop. */
    lowHz?: number | undefined;
    highHz?: number | undefined;
}

/** Returns an error message, or undefined when the spec is valid for `sampleRate`. */
export function validateFilterSpec(spec: FilterSpec, sampleRate: number): string | undefined {
    const nyquist = sampleRate / 2;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        return 'The sample rate must be a positive number.';
    }
    if (!Number.isInteger(spec.order) || spec.order < 1 || spec.order > MAX_ORDER) {
        return `Filter order must be an integer from 1 to ${MAX_ORDER}.`;
    }
    const inBand = (f: unknown) => typeof f === 'number' && Number.isFinite(f) && f > 0 && f < nyquist;
    if (spec.type === 'lowpass' || spec.type === 'highpass') {
        return inBand(spec.cutoffHz) ? undefined : `The cut-off must lie between 0 and ${nyquist} Hz (Nyquist).`;
    }
    if (!inBand(spec.lowHz) || !inBand(spec.highHz)) {
        return `Band edges must lie between 0 and ${nyquist} Hz (Nyquist).`;
    }
    return (spec.lowHz as number) < (spec.highHz as number) ? undefined : 'The lower band edge must be below the upper one.';
}

/** Analog Butterworth prototype poles (cut-off 1 rad/s), left half plane. */
function prototypePoles(order: number): Complex[] {
    const poles: Complex[] = [];
    for (let k = 0; k < order; k++) {
        const theta = Math.PI * (2 * k + order + 1) / (2 * order);
        poles.push(c(Math.cos(theta), Math.sin(theta)));
    }
    return poles;
}

/** Bilinear transform of an analog pole/zero (with sample rate fs). */
function bilinear(s: Complex, fs: number): Complex {
    const k = 2 * fs;
    return div(add(c(k), s), sub(c(k), s));
}

/** Pairs digital poles into real-coefficient denominators [a1, a2]. */
function pairPoles(poles: Complex[]): Array<[number, number]> {
    const eps = 1e-9;
    const complexUpper = poles.filter(p => p.im > eps);
    const reals = poles.filter(p => Math.abs(p.im) <= eps).map(p => p.re).sort((x, y) => x - y);
    const sections: Array<[number, number]> = complexUpper.map(p => [-2 * p.re, p.re * p.re + p.im * p.im]);
    for (let i = 0; i < reals.length; i += 2) {
        if (i + 1 < reals.length) {
            sections.push([-(reals[i] + reals[i + 1]), reals[i] * reals[i + 1]]);
        } else {
            sections.push([-reals[i], 0]);
        }
    }
    // Poles closest to the unit circle last: keeps intermediate gains moderate.
    return sections.sort((x, y) => x[1] - y[1]);
}

/** |H(e^jw)| of one biquad at normalised angular frequency w (rad/sample). */
function biquadGainAt(q: Biquad, w: number): number {
    const z1 = c(Math.cos(-w), Math.sin(-w));
    const z2 = mul(z1, z1);
    const num = add(add(c(q.b0), scale(z1, q.b1)), scale(z2, q.b2));
    const den = add(add(c(1), scale(z1, q.a1)), scale(z2, q.a2));
    return Math.hypot(num.re, num.im) / Math.hypot(den.re, den.im);
}

export function designButterworth(spec: FilterSpec, sampleRate: number): Biquad[] {
    const error = validateFilterSpec(spec, sampleRate);
    if (error) {
        throw new Error(error);
    }
    const fs = sampleRate;
    const warp = (f: number) => 2 * fs * Math.tan(Math.PI * f / fs);
    const proto = prototypePoles(spec.order);
    let analogPoles: Complex[] = [];
    // Numerator of each section, and the normalised frequency where its gain is set to 1.
    let numerator: (index: number, isFirstOrder: boolean) => [number, number, number];
    let normW: number;

    if (spec.type === 'lowpass' || spec.type === 'highpass') {
        const wc = warp(spec.cutoffHz as number);
        analogPoles = proto.map(p => (spec.type === 'lowpass' ? scale(p, wc) : div(c(wc), p)));
        const sign = spec.type === 'lowpass' ? 1 : -1;
        numerator = (_i, firstOrder) => (firstOrder ? [1, sign, 0] : [1, 2 * sign, 1]);
        normW = spec.type === 'lowpass' ? 0 : Math.PI;
    } else {
        const w1 = warp(spec.lowHz as number);
        const w2 = warp(spec.highHz as number);
        const bw = w2 - w1;
        const w0sq = w1 * w2;
        for (const p of proto) {
            // LP→BP: s^2 - (p·bw)s + w0² = 0;  LP→BS: s^2 - (bw/p)s + w0² = 0
            const coeff = spec.type === 'bandpass' ? scale(p, bw) : div(c(bw), p);
            const disc = csqrt(sub(mul(coeff, coeff), c(4 * w0sq)));
            analogPoles.push(scale(add(coeff, disc), 0.5), scale(sub(coeff, disc), 0.5));
        }
        const w0 = 2 * Math.atan(Math.sqrt(w0sq) / (2 * fs));
        numerator = spec.type === 'bandpass' ? () => [1, 0, -1] : () => [1, -2 * Math.cos(w0), 1];
        normW = spec.type === 'bandpass' ? w0 : 0;
    }

    const sections = pairPoles(analogPoles.map(s => bilinear(s, fs)));
    return sections.map(([a1, a2], i) => {
        const firstOrder = a2 === 0 && spec.type !== 'bandpass' && spec.type !== 'bandstop';
        const [n0, n1, n2] = numerator(i, firstOrder);
        const raw: Biquad = { b0: n0, b1: n1, b2: n2, a1, a2 };
        const g = biquadGainAt(raw, normW);
        return { b0: n0 / g, b1: n1 / g, b2: n2 / g, a1, a2 };
    });
}

/** Overall |H(f)| of a cascade. */
export function cascadeGain(sections: Biquad[], frequencyHz: number, sampleRate: number): number {
    const w = 2 * Math.PI * frequencyHz / sampleRate;
    return sections.reduce((g, q) => g * biquadGainAt(q, w), 1);
}

/** Causal biquad cascade, transposed direct form II (same structure as arm_biquad_cascade_df2T_f32). */
export class BiquadCascade {
    private readonly state: Float64Array;

    constructor(private readonly sections: Biquad[]) {
        this.state = new Float64Array(sections.length * 2);
    }

    process(input: ArrayLike<number>): Float64Array {
        const out = new Float64Array(input.length);
        for (let n = 0; n < input.length; n++) {
            let x = input[n];
            for (let s = 0; s < this.sections.length; s++) {
                const q = this.sections[s];
                const d1 = this.state[2 * s];
                const d2 = this.state[2 * s + 1];
                const y = q.b0 * x + d1;
                this.state[2 * s] = q.b1 * x - q.a1 * y + d2;
                this.state[2 * s + 1] = q.b2 * x - q.a2 * y;
                x = y;
            }
            out[n] = x;
        }
        return out;
    }
}

/** Causal moving average over the last `length` samples (shorter at the start). */
export function movingAverage(input: ArrayLike<number>, length: number): Float64Array {
    if (!Number.isInteger(length) || length < 1) {
        throw new Error('Moving-average length must be a positive integer.');
    }
    const out = new Float64Array(input.length);
    let sum = 0;
    for (let n = 0; n < input.length; n++) {
        sum += input[n];
        if (n >= length) {
            sum -= input[n - length];
        }
        out[n] = sum / Math.min(n + 1, length);
    }
    return out;
}

/** One-pole DC blocker: y[n] = x[n] - x[n-1] + alpha·y[n-1]. */
export function removeDc(input: ArrayLike<number>, alpha: number): Float64Array {
    if (!(alpha > 0 && alpha < 1)) {
        throw new Error('DC-blocker alpha must be between 0 and 1 (e.g. 0.995).');
    }
    const out = new Float64Array(input.length);
    let x1 = 0;
    let y1 = 0;
    for (let n = 0; n < input.length; n++) {
        const y = input[n] - x1 + alpha * y1;
        x1 = input[n];
        y1 = y;
        out[n] = y;
    }
    return out;
}
