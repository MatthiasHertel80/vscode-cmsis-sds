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
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, Button, ConfigProvider, InputNumber, Modal, Space, Table, Typography, theme } from 'antd';
import type { TableColumnsType } from 'antd';
import { ClockCircleOutlined, DeleteOutlined, FieldTimeOutlined, ScissorOutlined } from '@ant-design/icons';
import { WebviewMessenger, getInitialState } from '../../webview/bridge';
import { WebviewMessage } from '../../webview/protocol';
import { getIsDarkTheme } from '../../webview/utilities';
import type { RecordRow } from '../recordModel';

type InitialState = {
    fileName?: string;
    total?: number;
    tickFrequency?: number;
    metadataPath?: string | null;
    warnings?: string[];
    rows?: RecordRow[];
};

const PAGE_SIZE = 100;
const messenger = new WebviewMessenger<WebviewMessage, WebviewMessage>();

function RecordEditorApp() {
    const initial = useState(() => getInitialState<InitialState>({}))[0];
    const tickFrequency = initial.tickFrequency ?? 1000;
    const [total, setTotal] = useState(initial.total ?? 0);
    const [warnings, setWarnings] = useState<string[]>(initial.warnings ?? []);
    const [rows, setRows] = useState<RecordRow[]>(initial.rows ?? []);
    const [offset, setOffset] = useState(0);
    const offsetRef = useRef(0);
    offsetRef.current = offset;
    const [selected, setSelected] = useState<number[]>([]);
    const [trimOpen, setTrimOpen] = useState(false);
    const [trimRange, setTrimRange] = useState<[number, number]>([1, Math.max(1, initial.total ?? 1)]);
    const [rebaseOpen, setRebaseOpen] = useState(false);
    const [rebaseStart, setRebaseStart] = useState(0);
    const [jumpTime, setJumpTime] = useState<number | null>(null);
    const requestId = useRef(0);

    const requestPage = useCallback((nextOffset: number, timeSeconds?: number) => {
        messenger.send({
            command: 'page',
            requestId: ++requestId.current,
            payload: { offset: nextOffset, limit: PAGE_SIZE, ...(timeSeconds !== undefined ? { timeSeconds } : {}) },
        });
    }, []);

    useEffect(() => {
        const offPage = messenger.on('page', (msg) => {
            if (msg.requestId !== requestId.current) {
                return;
            }
            const payload = msg.payload as { offset: number; total: number; rows: RecordRow[] };
            setOffset(payload.offset);
            setTotal(payload.total);
            setRows(payload.rows);
        });
        const offChanged = messenger.on('documentChanged', (msg) => {
            const payload = msg.payload as { total: number; warnings: string[] };
            setTotal(payload.total);
            setWarnings(payload.warnings);
            setSelected([]);
            // Stay on the same page if it still exists.
            const lastPageOffset = Math.max(0, Math.floor((payload.total - 1) / PAGE_SIZE) * PAGE_SIZE);
            requestPage(Math.min(offsetRef.current, lastPageOffset));
        });
        return () => {
            offPage();
            offChanged();
        };
    }, [requestPage]);

    const columns: TableColumnsType<RecordRow> = [
        { title: '#', dataIndex: 'index', width: 90, render: (i: number) => i + 1 },
        { title: 'Timestamp', dataIndex: 'timestamp', width: 120 },
        { title: 'Time (s)', dataIndex: 'timeSeconds', width: 110, render: (t: number) => t.toFixed(4) },
        {
            title: 'Δ (ms)', dataIndex: 'deltaMs', width: 100,
            render: (d: number | null) => d === null ? '–' : <span style={d < 0 ? { color: 'var(--vscode-errorForeground)' } : undefined}>{d.toFixed(3)}</span>,
        },
        { title: 'Size (B)', dataIndex: 'size', width: 90 },
        { title: 'Data', dataIndex: 'preview', ellipsis: true, render: (p: string) => <code>{p}</code> },
    ];

    const lastRecord = Math.max(1, total);
    const trimValid = trimRange[0] >= 1 && trimRange[1] <= total && trimRange[0] <= trimRange[1]
        && !(trimRange[0] === 1 && trimRange[1] === total);

    return (
        <div style={{ background: 'var(--vscode-editor-background)', color: 'var(--vscode-editor-foreground)', height: '100vh', display: 'flex', flexDirection: 'column' }}>
            <Space wrap style={{ padding: '8px 12px', borderBottom: '1px solid var(--vscode-panel-border)' }}>
                <Typography.Text strong>{initial.fileName}</Typography.Text>
                <Typography.Text type='secondary'>{total} records · tick {tickFrequency} Hz{initial.metadataPath ? '' : ' · no metadata (hex view)'}</Typography.Text>
                <Button
                    size='small' danger icon={<DeleteOutlined />} disabled={selected.length === 0 || selected.length >= total}
                    onClick={() => messenger.send({ command: 'delete', payload: { indices: selected } })}
                >Delete selected ({selected.length})</Button>
                <Button size='small' icon={<ScissorOutlined />} disabled={total < 2} onClick={() => {
                    setTrimRange([1, total]);
                    setTrimOpen(true);
                }}>Trim…</Button>
                <Button size='small' icon={<FieldTimeOutlined />} disabled={total === 0} onClick={() => {
                    setRebaseStart(0);
                    setRebaseOpen(true);
                }}>Shift timestamps…</Button>
                <Space.Compact size='small'>
                    <InputNumber size='small' min={0} step={0.1} placeholder='Go to time (s)' value={jumpTime} onChange={v => setJumpTime(v)}
                        onPressEnter={() => jumpTime !== null && requestPage(0, jumpTime)} style={{ width: 130 }} />
                    <Button size='small' icon={<ClockCircleOutlined />} disabled={jumpTime === null} onClick={() => jumpTime !== null && requestPage(0, jumpTime)}>Go</Button>
                </Space.Compact>
                <Typography.Text type='secondary'>Undo/Redo and Save work as in any editor.</Typography.Text>
            </Space>
            {warnings.map(w => <Alert key={w} type='warning' showIcon message={w} banner />)}
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                <Table<RecordRow>
                    size='small'
                    rowKey='index'
                    columns={columns}
                    dataSource={rows}
                    rowSelection={{
                        selectedRowKeys: selected,
                        preserveSelectedRowKeys: true,
                        onChange: keys => setSelected(keys.map(Number)),
                    }}
                    pagination={{
                        current: Math.floor(offset / PAGE_SIZE) + 1,
                        pageSize: PAGE_SIZE,
                        total,
                        showSizeChanger: false,
                        showTotal: (t, range) => `${range[0]}–${range[1]} of ${t}`,
                        onChange: page => requestPage((page - 1) * PAGE_SIZE),
                    }}
                />
            </div>
            <Modal
                title='Trim recording'
                open={trimOpen}
                okText='Trim'
                okButtonProps={{ disabled: !trimValid }}
                onCancel={() => setTrimOpen(false)}
                onOk={() => {
                    messenger.send({ command: 'trim', payload: { start: trimRange[0] - 1, end: trimRange[1] - 1 } });
                    setTrimOpen(false);
                }}
            >
                <Space direction='vertical'>
                    <Typography.Text>Keep records (1-based, inclusive):</Typography.Text>
                    <Space>
                        <InputNumber min={1} max={lastRecord} precision={0} value={trimRange[0]} onChange={v => setTrimRange([v ?? 1, trimRange[1]])} />
                        <span>to</span>
                        <InputNumber min={1} max={lastRecord} precision={0} value={trimRange[1]} onChange={v => setTrimRange([trimRange[0], v ?? lastRecord])} />
                    </Space>
                    <Typography.Text type={trimValid ? 'secondary' : 'danger'}>
                        {trimValid
                            ? `Keeps ${trimRange[1] - trimRange[0] + 1} of ${total} records. You can undo this.`
                            : 'Choose a range inside the file that is smaller than the whole file.'}
                    </Typography.Text>
                </Space>
            </Modal>
            <Modal
                title='Shift timestamps'
                open={rebaseOpen}
                okText='Shift'
                onCancel={() => setRebaseOpen(false)}
                onOk={() => {
                    messenger.send({ command: 'rebase', payload: { startTicks: rebaseStart } });
                    setRebaseOpen(false);
                }}
            >
                <Space direction='vertical'>
                    <Typography.Text>New timestamp of the first record (ticks, {tickFrequency} per second):</Typography.Text>
                    <InputNumber min={0} max={4294967295} precision={0} value={rebaseStart} onChange={v => setRebaseStart(v ?? 0)} style={{ width: 200 }} />
                    <Typography.Text type='secondary'>All records keep their spacing.</Typography.Text>
                </Space>
            </Modal>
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
            <RecordEditorApp />
        </ConfigProvider>
    );
}

const container = document.getElementById('root');
if (container) {
    createRoot(container).render(<ThemedApp />);
}
