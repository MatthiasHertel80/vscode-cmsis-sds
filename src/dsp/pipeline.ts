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
 * A DSP pipeline is a linear chain of blocks applied to one channel.
 * A chain (rather than a graph) keeps the preview and the generated C code
 * trivially equivalent: both run the same blocks, in order, sample by sample.
 */

import { BiquadCascade, FilterSpec, designButterworth, movingAverage, removeDc, validateFilterSpec } from './filters';

export type PipelineBlock =
    | { type: 'lowpass' | 'highpass'; order: number; cutoffHz: number }
    | { type: 'bandpass' | 'bandstop'; order: number; lowHz: number; highHz: number }
    | { type: 'movingAverage'; length: number }
    | { type: 'removeDc'; alpha: number }
    | { type: 'gain'; factor: number }
    | { type: 'offset'; value: number };

export interface DspPipeline {
    version: 1;
    name: string;
    sampleRate: number;
    blocks: PipelineBlock[];
}

export const BLOCK_TYPES: PipelineBlock['type'][] = ['lowpass', 'highpass', 'bandpass', 'bandstop', 'movingAverage', 'removeDc', 'gain', 'offset'];
const MAX_BLOCKS = 32;
const MAX_MOVING_AVERAGE = 4096;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function defaultBlock(type: PipelineBlock['type'], sampleRate: number): PipelineBlock {
    const nyq = sampleRate / 2;
    switch (type) {
        case 'lowpass': return { type, order: 4, cutoffHz: +(nyq / 4).toPrecision(3) };
        case 'highpass': return { type, order: 2, cutoffHz: +(nyq / 50).toPrecision(3) };
        case 'bandpass':
        case 'bandstop': return { type, order: 2, lowHz: +(nyq / 10).toPrecision(3), highHz: +(nyq / 4).toPrecision(3) };
        case 'movingAverage': return { type, length: 8 };
        case 'removeDc': return { type, alpha: 0.995 };
        case 'gain': return { type, factor: 1 };
        case 'offset': return { type, value: 0 };
    }
}

/** Validates one untrusted block; returns the cleaned block or an error message. */
export function validateBlock(raw: unknown, sampleRate: number): PipelineBlock | string {
    if (!raw || typeof raw !== 'object') {
        return 'Block is not an object.';
    }
    const b = raw as Record<string, unknown>;
    switch (b.type) {
        case 'lowpass':
        case 'highpass':
        case 'bandpass':
        case 'bandstop': {
            const spec: FilterSpec = {
                type: b.type,
                order: b.order as number,
                cutoffHz: b.cutoffHz as number | undefined,
                lowHz: b.lowHz as number | undefined,
                highHz: b.highHz as number | undefined,
            };
            const error = validateFilterSpec(spec, sampleRate);
            if (error) {
                return error;
            }
            return b.type === 'lowpass' || b.type === 'highpass'
                ? { type: b.type, order: spec.order, cutoffHz: spec.cutoffHz as number }
                : { type: b.type, order: spec.order, lowHz: spec.lowHz as number, highHz: spec.highHz as number };
        }
        case 'movingAverage':
            return Number.isInteger(b.length) && (b.length as number) >= 1 && (b.length as number) <= MAX_MOVING_AVERAGE
                ? { type: 'movingAverage', length: b.length as number }
                : `Moving-average length must be an integer from 1 to ${MAX_MOVING_AVERAGE}.`;
        case 'removeDc':
            return num(b.alpha) && b.alpha > 0 && b.alpha < 1 ? { type: 'removeDc', alpha: b.alpha } : 'DC-blocker alpha must be between 0 and 1.';
        case 'gain':
            return num(b.factor) ? { type: 'gain', factor: b.factor } : 'Gain must be a finite number.';
        case 'offset':
            return num(b.value) ? { type: 'offset', value: b.value } : 'Offset must be a finite number.';
        default:
            return `Unknown block type: ${String(b.type)}`;
    }
}

/** Validates an untrusted pipeline (e.g. a loaded JSON file). Throws with all problems listed. */
export function validatePipeline(raw: unknown): DspPipeline {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Pipeline is not an object.');
    }
    const p = raw as Record<string, unknown>;
    if (!num(p.sampleRate) || p.sampleRate <= 0) {
        throw new Error('Pipeline sample rate must be a positive number.');
    }
    if (!Array.isArray(p.blocks) || p.blocks.length > MAX_BLOCKS) {
        throw new Error(`A pipeline needs a list of at most ${MAX_BLOCKS} blocks.`);
    }
    const errors: string[] = [];
    const blocks: PipelineBlock[] = [];
    p.blocks.forEach((raw, i) => {
        const result = validateBlock(raw, p.sampleRate as number);
        if (typeof result === 'string') {
            errors.push(`Block ${i + 1}: ${result}`);
        } else {
            blocks.push(result);
        }
    });
    if (errors.length > 0) {
        throw new Error(errors.join(' '));
    }
    const name = typeof p.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(p.name) ? p.name : 'sds_pipeline';
    return { version: 1, name, sampleRate: p.sampleRate, blocks };
}

/** Runs the pipeline over one signal, exactly as the generated C code does (in float64). */
export function runPipeline(pipeline: DspPipeline, input: ArrayLike<number>): Float64Array {
    let x: Float64Array = Float64Array.from(input);
    for (const block of pipeline.blocks) {
        switch (block.type) {
            case 'lowpass':
            case 'highpass':
            case 'bandpass':
            case 'bandstop':
                x = new BiquadCascade(designButterworth(block, pipeline.sampleRate)).process(x);
                break;
            case 'movingAverage':
                x = movingAverage(x, block.length);
                break;
            case 'removeDc':
                x = removeDc(x, block.alpha);
                break;
            case 'gain':
                x = x.map(v => v * block.factor);
                break;
            case 'offset':
                x = x.map(v => v + block.value);
                break;
        }
    }
    return x;
}

export function describeBlock(block: PipelineBlock): string {
    switch (block.type) {
        case 'lowpass':
        case 'highpass': return `Butterworth ${block.type}, order ${block.order}, ${block.cutoffHz} Hz`;
        case 'bandpass':
        case 'bandstop': return `Butterworth ${block.type}, order ${block.order}, ${block.lowHz}–${block.highHz} Hz`;
        case 'movingAverage': return `Moving average, ${block.length} samples`;
        case 'removeDc': return `DC blocker, alpha ${block.alpha}`;
        case 'gain': return `Gain × ${block.factor}`;
        case 'offset': return `Offset + ${block.value}`;
    }
}
