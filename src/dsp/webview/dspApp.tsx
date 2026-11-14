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

import '../../viewer/webview/components/viewer.css';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Line } from '@ant-design/charts';
import { Alert, Button, Card, ConfigProvider, Empty, Input, InputNumber, Select, Space, Typography, theme } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, CodeOutlined, DeleteOutlined, FolderOpenOutlined, SaveOutlined } from '@ant-design/icons';
import { WebviewMessenger, getInitialState } from '../../webview/bridge';
import { WebviewMessage } from '../../webview/protocol';
import { getIsDarkTheme } from '../../webview/utilities';
import { DspPipeline, PipelineBlock, defaultBlock, describeBlock } from '../pipeline';
import type { PreviewPoint } from '../sdsDspPanel';

type FileState = { sdsFilePath: string; channels: string[]; sampleRate: number } | null;
type InitialState = {
    files?: { path: string; label: string }[];
    file?: FileState;
    blockTypes?: PipelineBlock['type'][];
    error?: string | null;
};

const LABELS: Record<PipelineBlock['type'], string> = {
    lowpass: 'Low-pass (Butterworth)',
    highpass: 'High-pass (Butterworth)',
    bandpass: 'Band-pass (Butterworth)',
    bandstop: 'Band-stop / notch (Butterworth)',
    movingAverage: 'Moving average',
    removeDc: 'DC blocker',
    gain: 'Gain',
    offset: 'Offset',
};

const messenger = new WebviewMessenger<WebviewMessage, WebviewMessage>();
const ChartLine = React.memo(Line);

function BlockEditor({ block, onChange }: { block: PipelineBlock; onChange: (b: PipelineBlock) => void }) {
    const field = (label: string, value: number, set: (v: number) => void, props: { min?: number; max?: number; step?: number; precision?: number } = {}) => (
        <Space size={4}>
            <Typography.Text type='secondary'>{label}</Typography.Text>
            <InputNumber size='small' value={value} onChange={v => v !== null && set(v)} style={{ width: 100 }} {...props} />
        </Space>
    );
    switch (block.type) {
        case 'lowpass':
        case 'highpass':
            return <Space wrap>
                {field('Order', block.order, order => onChange({ ...block, order }), { min: 1, max: 10, precision: 0 })}
                {field('Cut-off Hz', block.cutoffHz, cutoffHz => onChange({ ...block, cutoffHz }), { min: 0 })}
            </Space>;
        case 'bandpass':
        case 'bandstop':
            return <Space wrap>
                {field('Order', block.order, order => onChange({ ...block, order }), { min: 1, max: 10, precision: 0 })}
                {field('Low Hz', block.lowHz, lowHz => onChange({ ...block, lowHz }), { min: 0 })}
                {field('High Hz', block.highHz, highHz => onChange({ ...block, highHz }), { min: 0 })}
            </Space>;
        case 'movingAverage':
            return field('Samples', block.length, length => onChange({ ...block, length }), { min: 1, max: 4096, precision: 0 });
        case 'removeDc':
            return field('Alpha', block.alpha, alpha => onChange({ ...block, alpha }), { min: 0.5, max: 0.99999, step: 0.001 });
        case 'gain':
            return field('Factor', block.factor, factor => onChange({ ...block, factor }), { step: 0.1 });
        case 'offset':
            return field('Value', block.value, value => onChange({ ...block, value }), { step: 0.1 });
    }
}

function DspApp() {
    const initial = useState(() => getInitialState<InitialState>({}))[0];
    const [file, setFile] = useState<FileState>(initial.file ?? null);
    const [channel, setChannel] = useState<string | undefined>(initial.file?.channels[0]);
    const [name, setName] = useState('sds_pipeline');
    const [blocks, setBlocks] = useState<PipelineBlock[]>([]);
    const [points, setPoints] = useState<PreviewPoint[]>([]);
    const [error, setError] = useState<string | null>(initial.error ?? null);
    const requestId = useRef(0);

    const sampleRate = file?.sampleRate ?? 0;
    const pipeline = useMemo<DspPipeline>(() => ({ version: 1, name, sampleRate, blocks }), [name, sampleRate, blocks]);
    const nameValid = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(name);

    useEffect(() => {
        const offs = [
            messenger.on('fileLoaded', msg => {
                const next = msg.payload as FileState;
                setFile(next);
                setChannel(next?.channels[0]);
                setError(typeof msg.error === 'string' ? msg.error : null);
                if (!next) { setPoints([]); }
            }),
            messenger.on('result', msg => {
                if (msg.requestId !== requestId.current) { return; }
                if (typeof msg.error === 'string') {
                    setError(msg.error);
                    return;
                }
                setError(null);
                setPoints((msg.payload as { points: PreviewPoint[] }).points);
            }),
            messenger.on('pipelineLoaded', msg => {
                const loaded = msg.payload as DspPipeline;
                setName(loaded.name);
                setBlocks(loaded.blocks);
            }),
            messenger.on('error', msg => setError(String(msg.message ?? 'Unknown error'))),
        ];
        return () => offs.forEach(off => off());
    }, []);

    useEffect(() => {
        if (!file) { return; }
        const handle = window.setTimeout(() => {
            messenger.send({ command: 'run', requestId: ++requestId.current, payload: { channel, pipeline: { ...pipeline, name: 'preview' } } });
        }, 250);
        return () => window.clearTimeout(handle);
    }, [file, channel, pipeline]);

    const update = (index: number, block: PipelineBlock) => setBlocks(bs => bs.map((b, i) => (i === index ? block : b)));
    const move = (index: number, delta: number) => setBlocks(bs => {
        const next = [...bs];
        const [item] = next.splice(index, 1);
        next.splice(index + delta, 0, item);
        return next;
    });

    const chartConfig = useMemo(() => ({
        data: points,
        xField: 't',
        yField: 'v',
        seriesField: 'series',
        colorField: 'series',
        animate: false,
        axis: { x: { title: 'Time (s)' } },
        scale: { color: { range: ['rgba(144,164,174,0.8)', '#4fc3f7'] } },
        legend: { position: 'top' },
        theme: getIsDarkTheme() ? 'classicDark' : 'classic',
    }), [points]);

    return (
        <div style={{ background: 'var(--vscode-editor-background)', color: 'var(--vscode-editor-foreground)', height: '100vh', display: 'flex', flexDirection: 'column' }}>
            <Space wrap style={{ padding: '8px 12px', borderBottom: '1px solid var(--vscode-panel-border)' }}>
                <Select
                    size='small' showSearch style={{ minWidth: 260 }} placeholder='Recording'
                    value={file?.sdsFilePath}
                    options={(initial.files ?? []).map(f => ({ value: f.path, label: f.label }))}
                    onChange={sdsFilePath => messenger.send({ command: 'selectFile', payload: { sdsFilePath } })}
                />
                <Select size='small' style={{ minWidth: 120 }} placeholder='Channel' value={channel}
                    options={(file?.channels ?? []).map(c => ({ value: c, label: c }))} onChange={setChannel} />
                <Typography.Text type='secondary'>{file ? `${file.sampleRate} Hz` : ''}</Typography.Text>
                <Input size='small' addonBefore='C name' value={name} status={nameValid ? '' : 'error'} onChange={e => setName(e.target.value)} style={{ width: 230 }} />
                <Button size='small' icon={<FolderOpenOutlined />} onClick={() => messenger.send({ command: 'loadPipeline' })}>Load</Button>
                <Button size='small' icon={<SaveOutlined />} disabled={!file || !nameValid} onClick={() => messenger.send({ command: 'savePipeline', payload: { pipeline } })}>Save</Button>
                <Button size='small' type='primary' icon={<CodeOutlined />} disabled={!file || !nameValid}
                    onClick={() => messenger.send({ command: 'exportC', payload: { pipeline } })}>Export C (CMSIS-DSP)</Button>
            </Space>
            {error && <Alert type='error' showIcon banner message={error} />}
            <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                <div style={{ width: 380, overflowY: 'auto', padding: 8, borderRight: '1px solid var(--vscode-panel-border)' }}>
                    <Select
                        size='small' style={{ width: '100%', marginBottom: 8 }} placeholder='Add block…' value={null}
                        disabled={!file}
                        options={(initial.blockTypes ?? []).map(t => ({ value: t, label: LABELS[t] }))}
                        onChange={(type: PipelineBlock['type']) => setBlocks(bs => [...bs, defaultBlock(type, sampleRate)])}
                    />
                    {blocks.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='Input passes through unchanged' />}
                    {blocks.map((block, i) => (
                        <Card key={i} size='small' style={{ marginBottom: 8 }} title={`${i + 1}. ${LABELS[block.type]}`}
                            extra={<Space size={0}>
                                <Button size='small' type='text' icon={<ArrowUpOutlined />} disabled={i === 0} onClick={() => move(i, -1)} title='Move up' />
                                <Button size='small' type='text' icon={<ArrowDownOutlined />} disabled={i === blocks.length - 1} onClick={() => move(i, 1)} title='Move down' />
                                <Button size='small' type='text' danger icon={<DeleteOutlined />} onClick={() => setBlocks(bs => bs.filter((_, j) => j !== i))} title='Remove' />
                            </Space>}>
                            <BlockEditor block={block} onChange={b => update(i, b)} />
                            <Typography.Text type='secondary' style={{ display: 'block', marginTop: 4, fontSize: 11 }}>{describeBlock(block)}</Typography.Text>
                        </Card>
                    ))}
                </div>
                <div style={{ flex: 1, minWidth: 0, padding: 8 }}>
                    {file && points.length > 0
                        ? <ChartLine {...chartConfig} />
                        : <Empty description={file ? 'Computing preview…' : 'Choose a sensor recording with metadata'} style={{ marginTop: 80 }} />}
                </div>
            </div>
        </div>
    );
}

function ThemedApp() {
    const [dark, setDark] = useState(getIsDarkTheme);
    useEffect(() => {
        const observer = new MutationObserver(() => setDark(getIsDarkTheme()));
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);
    return (
        <ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
            <DspApp />
        </ConfigProvider>
    );
}

const container = document.getElementById('root');
if (container) {
    createRoot(container).render(<ThemedApp />);
}
