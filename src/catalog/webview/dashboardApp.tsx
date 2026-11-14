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
import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, Button, Card, Col, ConfigProvider, Empty, Input, Row, Space, Spin, Statistic, Table, Tag, Tooltip, Typography, theme } from 'antd';
import { ReloadOutlined, TagsOutlined, WarningOutlined } from '@ant-design/icons';
import { WebviewMessenger } from '../../webview/bridge';
import { WebviewMessage } from '../../webview/protocol';
import { getIsDarkTheme } from '../../webview/utilities';
import { CatalogEntry, CatalogSummary, matchesQuery } from '../catalogQuery';

const messenger = new WebviewMessenger<WebviewMessage, WebviewMessage>();

export function formatDuration(seconds: number): string {
    if (seconds < 60) { return `${seconds.toFixed(1)} s`; }
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.round(seconds % 60);
    return h > 0 ? `${h} h ${m} min` : `${m} min ${s} s`;
}

export function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = bytes;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function Breakdown({ title, data, format }: { title: string; data: Record<string, number>; format: (v: number) => string }) {
    const rows = Object.entries(data).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...rows.map(r => r[1]));
    return (
        <Card size='small' title={title} style={{ height: '100%' }}>
            {rows.length === 0 ? <Typography.Text type='secondary'>None yet</Typography.Text> : rows.slice(0, 12).map(([k, v]) => (
                <div key={k} className='dashboard-bar-row'>
                    <span className='dashboard-bar-label' title={k}>{k}</span>
                    <span className='dashboard-bar-track'><span className='dashboard-bar' style={{ width: `${(100 * v) / max}%` }} /></span>
                    <span className='dashboard-bar-value'>{format(v)}</span>
                </div>
            ))}
        </Card>
    );
}

function App() {
    const [entries, setEntries] = useState<CatalogEntry[] | null>(null);
    const [summary, setSummary] = useState<CatalogSummary | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [query, setQuery] = useState('');

    useEffect(() => {
        const subs = [
            messenger.on('loading', () => setLoading(true)),
            messenger.on('catalog', msg => {
                const p = msg.payload as { entries: CatalogEntry[]; summary: CatalogSummary };
                setEntries(p.entries);
                setSummary(p.summary);
                setLoading(false);
                setError(null);
            }),
            messenger.on('error', msg => { setError(String(msg.message ?? 'Unknown error')); setLoading(false); }),
        ];
        messenger.send({ command: 'ready' });
        return () => subs.forEach(off => off());
    }, []);

    const filtered = useMemo(() => (entries ?? []).filter(e => matchesQuery(e, query)), [entries, query]);

    if (!entries || !summary) {
        return <div style={{ padding: 24 }}>{error ? <Alert type='error' message={error} /> : <Spin />}</div>;
    }

    return (
        <div className='dashboard'>
            <Space style={{ marginBottom: 12, width: '100%', justifyContent: 'space-between' }}>
                <Typography.Title level={4} style={{ margin: 0 }}>SDS Recordings</Typography.Title>
                <Button icon={<ReloadOutlined />} loading={loading} onClick={() => messenger.send({ command: 'refresh' })}>Refresh</Button>
            </Space>
            {error && <Alert type='error' message={error} closable style={{ marginBottom: 12 }} />}
            <Row gutter={[12, 12]}>
                <Col xs={12} md={4}><Card size='small'><Statistic title='Recordings' value={summary.recordings} /></Card></Col>
                <Col xs={12} md={4}><Card size='small'><Statistic title='Streams' value={summary.streams} /></Card></Col>
                <Col xs={12} md={4}><Card size='small'><Statistic title='Total duration' value={formatDuration(summary.totalSeconds)} /></Card></Col>
                <Col xs={12} md={4}><Card size='small'><Statistic title='Total size' value={formatBytes(summary.totalBytes)} /></Card></Col>
                <Col xs={12} md={4}><Card size='small'><Statistic title='Labeled' value={summary.labeled} suffix={`/ ${summary.recordings}`} /></Card></Col>
                <Col xs={12} md={4}><Card size='small'><Statistic title='With problems' value={summary.withProblems}
                    valueStyle={summary.withProblems > 0 ? { color: '#d48806' } : {}} /></Card></Col>
                <Col xs={24} md={8}><Breakdown title='Labeled time per category' data={summary.labelSecondsByCategory} format={formatDuration} /></Col>
                <Col xs={24} md={8}><Breakdown title='Recordings per tag' data={summary.recordingsByTag} format={v => String(v)} /></Col>
                <Col xs={24} md={8}><Breakdown title='Recordings per type' data={summary.recordingsByType} format={v => String(v)} /></Col>
            </Row>
            <Card size='small' style={{ marginTop: 12 }}
                title={<Input.Search allowClear placeholder='Filter: name, channel, label category, #tag …' value={query} onChange={e => setQuery(e.target.value)} style={{ maxWidth: 420 }} />}>
                {entries.length === 0 ? <Empty description='No .sds recordings in this workspace' /> : (
                    <Table<CatalogEntry>
                        size='small'
                        rowKey='sdsFilePath'
                        dataSource={filtered}
                        pagination={{ pageSize: 50, hideOnSinglePage: true }}
                        onRow={r => ({ onDoubleClick: () => messenger.send({ command: 'open', payload: { sdsFilePath: r.sdsFilePath } }) })}
                        columns={[
                            {
                                title: 'Recording', dataIndex: 'relativePath', sorter: (a, b) => a.relativePath.localeCompare(b.relativePath),
                                render: (v: string, r) => (
                                    <Space size={4}>
                                        {r.problems.length > 0 && <Tooltip title={r.problems.join('; ')}><WarningOutlined style={{ color: '#d48806' }} /></Tooltip>}
                                        <Typography.Link onClick={() => messenger.send({ command: 'open', payload: { sdsFilePath: r.sdsFilePath } })}>{v}</Typography.Link>
                                    </Space>
                                ),
                            },
                            { title: 'Type', dataIndex: 'mediaType', width: 80 },
                            { title: 'Duration', dataIndex: 'durationSeconds', width: 110, sorter: (a, b) => a.durationSeconds - b.durationSeconds, render: formatDuration },
                            { title: 'Records', dataIndex: 'records', width: 90, sorter: (a, b) => a.records - b.records },
                            { title: 'Size', dataIndex: 'bytes', width: 90, sorter: (a, b) => a.bytes - b.bytes, render: formatBytes },
                            { title: 'Labels', dataIndex: 'labelCount', width: 80, sorter: (a, b) => a.labelCount - b.labelCount },
                            {
                                title: 'Tags', dataIndex: 'tags',
                                render: (tags: string[], r) => (
                                    <Space size={2} wrap>
                                        {tags.map(t => <Tag key={t} style={{ cursor: 'pointer' }} onClick={() => setQuery(`#${t}`)}>{t}</Tag>)}
                                        <Button size='small' type='text' icon={<TagsOutlined />} title='Edit tags'
                                            onClick={() => messenger.send({ command: 'editTags', payload: { sdsFilePath: r.sdsFilePath } })} />
                                    </Space>
                                ),
                            },
                        ]}
                    />
                )}
            </Card>
        </div>
    );
}

function ThemedApp() {
    const [dark, setDark] = useState(getIsDarkTheme());
    useEffect(() => {
        const observer = new MutationObserver(() => setDark(getIsDarkTheme()));
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);
    return (
        <ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
            <App />
        </ConfigProvider>
    );
}

const container = document.getElementById('root');
if (container) {
    createRoot(container).render(<ThemedApp />);
}
