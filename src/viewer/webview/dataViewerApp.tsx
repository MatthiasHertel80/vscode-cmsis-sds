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

import './components/viewer.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WebviewMessenger, getInitialState } from '../../webview/bridge';
import { SdsFileStats, SdsMetadata } from '../../sds';
import { Button, Col, ConfigProvider, Row, Slider, message as toast, theme } from 'antd';
import { ExpandOutlined, ExportOutlined, TagsOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons';
import { BroadcastMessage, getIndexedSdsSuffix, Message, ViewerStateChangedMessage, WebviewMessage } from '../../webview/protocol';
import { broadcastMessage, setState } from '../../webview/vscode-api';
import { decimateExtremaSeries, DecimationPreset } from './components/decimation';
import { getIsDarkTheme, sliderStyle, statsTitleStyle, statsValueStyle } from '../../webview/utilities';
import { BaseChartViewer, ChartRegion, ChartSample } from './components/baseChartViewer';
import { LabelsPanel, colorForCategory } from './components/labelsPanel';
import type { SdsLabel, SdsLabelSet } from '../../labeling/labelStore';
import { useViewportRange } from './components/useViewportRange';

type Sample = { timestamp: number; timeSeconds: number; values: Record<string, number>, index: number };

type InitialState = {
    samples?: Sample[];
    channelNames?: string[];
    stats?: SdsFileStats;
    metadata?: SdsMetadata;
    domainStart?: number;
    domainEnd?: number;
    decimationPreset?: DecimationPreset;
    fileName?: string;
    sdsFilePath?: string;
    metadataPath?: string;
    labels?: SdsLabelSet;
    error?: string;
};

const EMPTY_LABELS: SdsLabelSet = { version: 1, categories: [], labels: [], modifiedAt: '' };

type VisibleRangeRequestMessage = {
    command: 'requestVisibleRangeData';
    requestId: number;
    payload: {
        rangeStart: number;
        rangeEnd: number;
        plotWidth: number;
        quality: 'low' | 'high';
    };
};

type VisibleRangeResponseMessage = {
    command: 'visibleRangeData';
    requestId: number;
    payload: {
        rangeStart: number;
        rangeEnd: number;
        quality: 'low' | 'high';
        samples: Sample[];
    };
};

type OutboundMessage = ({ command: 'exportCsv' } & WebviewMessage) | VisibleRangeRequestMessage | WebviewMessage;

const messenger = new WebviewMessenger<WebviewMessage, OutboundMessage>();

function DataViewerApp() {
    const [initial, setInitial] = useState(() => getInitialState<InitialState>({}));
    const [activeChannels, setActiveChannels] = useState(() => new Set(initial.channelNames));
    const [samples, setSamples] = useState<Sample[]>(() => initial.samples ?? []);
    const [liveSampleRange, setLiveSampleRange] = useState<[number, number] | null>(null);
    const [currentBlock, setCurrentBlock] = useState<number | null>(() => initial.samples?.[0]?.index ?? null);
    const [resetKey, setResetKey] = useState(0);
    const channelNames = useMemo(() => initial.channelNames ?? [], [initial.channelNames]);
    const stats = initial.stats ?? ({} as SdsFileStats);
    const metadata = initial.metadata ?? null;
    const filename = initial.fileName ?? 'SDS Viewer';

    const domainStart = initial.domainStart ?? (samples.length > 0 ? samples[0].timeSeconds : 0);
    const domainEnd = initial.domainEnd ?? (samples.length > 0 ? samples[samples.length - 1].timeSeconds : 1);
    const {
        viewRange,
        setViewRangeClamped,
        domainSpan,
        sliderStep,
        isDragging,
        onZoomIn,
        onZoomOut,
        onFit,
        onSliderChange,
        onSliderAfterChange,
    } = useViewportRange({ domainStart, domainEnd, resetKey });
    const chartRange = liveSampleRange ?? viewRange;
    const isLive = liveSampleRange !== null;

    const [highlightedTime, setHighlightedTime] = useState<number | null>(() => initial.samples?.[0]?.timeSeconds ?? null);
    const [viewWidth, setViewWidth] = useState<number>(() => Math.max(640, window.innerWidth));
    const [decimationPreset] = useState<DecimationPreset>(() => initial.decimationPreset ?? 'accuracy');
    const requestSeqRef = useRef(0);
    const latestAppliedSeqRef = useRef(0);

    const onExport = () => messenger.send({ command: 'exportCsv' });

    const [labelSet, setLabelSet] = useState<SdsLabelSet>(() => initial.labels ?? EMPTY_LABELS);
    const [showLabels, setShowLabels] = useState(() => (initial.labels?.labels.length ?? 0) > 0);
    const [labelMode, setLabelMode] = useState(false);
    const [activeCategory, setActiveCategory] = useState<string | null>(() => initial.labels?.categories[0] ?? null);
    const [selectedLabelId, setSelectedLabelId] = useState<string | null>(null);

    const onRangeSelect = useCallback((start: number, end: number) => {
        if (!activeCategory) {
            void toast.warning('Choose a label category first.');
            return;
        }
        messenger.send({ command: 'labels:add', payload: { category: activeCategory, startTimeSeconds: start, endTimeSeconds: end } });
    }, [activeCategory]);

    const labelRegions = useMemo<ChartRegion[]>(() => labelSet.labels.map(label => ({
        id: label.id,
        start: label.startTimeSeconds,
        end: label.endTimeSeconds,
        color: colorForCategory(labelSet.categories, label.category),
        title: `${label.category}: ${label.startTimeSeconds.toFixed(3)}–${label.endTimeSeconds.toFixed(3)} s${label.notes ? `\n${label.notes}` : ''}`,
        selected: label.id === selectedLabelId,
    })), [labelSet, selectedLabelId]);

    const requestVisibleRangeData = useCallback((start: number, end: number, quality: 'low' | 'high') => {
        const rangeStart = Math.min(start, end);
        const rangeEnd = Math.max(start, end);
        const requestId = ++requestSeqRef.current;

        messenger.send({
            command: 'requestVisibleRangeData',
            requestId,
            payload: {
                rangeStart,
                rangeEnd,
                // Keep plotWidth stable enough for backend decimation.
                plotWidth: Math.max(1, Math.floor(window.innerWidth * 0.8)),
                quality,
            },
        });
    }, []);

    const blockIndexFromTime = useCallback((time: number) => {
        if (!Number.isFinite(time)) {
            return null;
        }

        let closestBlock: number | null = null;
        let closestDistance = Number.POSITIVE_INFINITY;
        let minTime = Number.POSITIVE_INFINITY;
        let maxTime = Number.NEGATIVE_INFINITY;
        for (const sample of samples) {
            if (typeof sample.index !== 'number' || !Number.isFinite(sample.index)) {
                continue;
            }

            minTime = Math.min(minTime, sample.timeSeconds);
            maxTime = Math.max(maxTime, sample.timeSeconds);
            const distance = Math.abs(sample.timeSeconds - time);
            if (distance < closestDistance) {
                closestDistance = distance;
                closestBlock = sample.index;
            }
        }

        if (closestBlock === null || time < minTime || time > maxTime) {
            return null;
        }

        return closestBlock;
    }, [samples]);

    useEffect(() => {
        const handleMessage = (event: MessageEvent) => {
            if (event.origin !== window.location.origin) {
                return;
            }

            const msg = event.data as Message;

            if (msg.command === 'labelsChanged') {
                const next = msg.payload as SdsLabelSet | undefined;
                if (next && Array.isArray(next.labels) && Array.isArray(next.categories)) {
                    setLabelSet(next);
                }
                return;
            }

            if (msg.command === 'viewerStateChanged') {
                const update = msg as ViewerStateChangedMessage<InitialState>;
                if (!update.payload) { return; }
                if (!update.live || update.reset) {
                    latestAppliedSeqRef.current = requestSeqRef.current + 1;
                }
                setInitial(previous => {
                    if (previous.channelNames
                        && previous.channelNames.length === update.payload.channelNames?.length
                        && previous.channelNames.every((name, index) => name === update.payload.channelNames?.[index])) {
                        return { ...update.payload, channelNames: previous.channelNames };
                    }
                    return update.payload;
                });
                setLiveSampleRange(current => update.live && !update.reset ? current ?? viewRange : null);
                if (update.reset) { setResetKey(current => current + 1); }
                if (!update.live) { setSamples(update.payload.samples ?? []); }
                setActiveChannels(current => {
                    const next = new Set((update.payload.channelNames ?? []).filter(channel => {
                        return !channelNames.includes(channel) || current.has(channel);
                    }));
                    return next.size === current.size && [...next].every(channel => current.has(channel)) ? current : next;
                });
                if (!update.live) {
                    setHighlightedTime(update.payload.samples?.[0]?.timeSeconds ?? null);
                    setCurrentBlock(update.payload.samples?.[0]?.index ?? null);
                }
                return;
            }

            if (msg.type === 'broadcast') {
                const payload = msg as BroadcastMessage;
                if (getIndexedSdsSuffix(filename) !== getIndexedSdsSuffix(payload.fileName)) {
                    return;
                }

                if (typeof payload.timeStamp !== 'number') {
                    return;
                }

                setHighlightedTime(payload.timeStamp);
                setCurrentBlock(blockIndexFromTime(payload.timeStamp));
                return;
            }

            const response = msg as unknown as Partial<VisibleRangeResponseMessage>;
            if (response.command !== 'visibleRangeData' || typeof response.requestId !== 'number') {
                return;
            }

            if (response.requestId < latestAppliedSeqRef.current) {
                return;
            }
            latestAppliedSeqRef.current = response.requestId;

            if (!response.payload || !Array.isArray(response.payload.samples)) {
                return;
            }

            const { rangeStart, rangeEnd, samples: rangeSamples } = response.payload;
            setSamples(rangeSamples);
            setLiveSampleRange(current => current === null ? null : [rangeStart, rangeEnd]);
        };

        window.addEventListener('message', handleMessage);
        return () => {
            window.removeEventListener('message', handleMessage);
        };
    }, [blockIndexFromTime, channelNames, filename, viewRange]);

    useEffect(() => {
        if (initial.error) {
            return;
        }

        const quality: 'low' | 'high' = isDragging ? 'low' : 'high';

        const handle = window.setTimeout(() => {
            requestVisibleRangeData(viewRange[0], viewRange[1], quality);
        }, isDragging ? 10 : isLive ? 0 : 100);

        return () => {
            window.clearTimeout(handle);
        };
    }, [initial, isDragging, isLive, requestVisibleRangeData, viewRange]);

    useEffect(() => {
        if (initial.error) {
            return;
        }

        const onResize = () => {
            const quality: 'low' | 'high' = isDragging ? 'low' : 'high';
            requestVisibleRangeData(viewRange[0], viewRange[1], quality);
        };

        window.addEventListener('resize', onResize);
        return () => {
            window.removeEventListener('resize', onResize);
        };
    }, [initial.error, isDragging, requestVisibleRangeData, viewRange]);

    useEffect(() => {
        const onResize = () => {
            setViewWidth(Math.max(640, window.innerWidth));
        };

        window.addEventListener('resize', onResize);
        return () => {
            window.removeEventListener('resize', onResize);
        };
    }, []);

    // Retained for the channel-legend UI that is currently disabled below.
    const _toggleChannel = (name: string) => {
        setActiveChannels((prev) => {
            const next = new Set(prev);
            if (next.has(name)) {
                next.delete(name);
            } else {
                next.add(name);
            }
            return next;
        });
    };

    const colors = useMemo(() => ['#4fc3f7', '#81c784', '#ffb74d', '#e57373', '#ba68c8', '#4db6ac', '#fff176', '#f06292', '#90a4ae', '#aed581'], []);

    const chartData = useMemo<ChartSample[]>(() => {
        const [start, end] = chartRange;
        const active = channelNames.filter((name) => activeChannels.has(name));
        const dataByChannel = new Map<string, ChartSample[]>();

        for (const ch of active) {
            dataByChannel.set(ch, []);
        }

        for (const sample of samples) {
            if (sample.timeSeconds < start || sample.timeSeconds > end) {
                continue;
            }

            for (const ch of active) {
                const value = sample.values[ch];
                if (value !== undefined) {
                    dataByChannel.get(ch)?.push({
                        x: sample.timeSeconds,
                        y: value,
                        index: sample.index,
                        channel: ch,
                    });
                }
            }
        }

        const presetFactor = decimationPreset === 'accuracy' ? 2.4 : 1.1;
        const presetFloor = decimationPreset === 'accuracy' ? 1800 : 900;
        const dragFactor = isDragging ? 0.7 : 1;
        const maxPointsPerChannel = Math.max(
            presetFloor,
            Math.floor(viewWidth * presetFactor * dragFactor)
        );
        const reduced: ChartSample[] = [];
        for (const series of dataByChannel.values()) {
            reduced.push(...decimateExtremaSeries(series, maxPointsPerChannel));
        }

        return reduced.sort((a, b) => a.x - b.x);
    }, [activeChannels, channelNames, chartRange, decimationPreset, isDragging, samples, viewWidth]);

    const onCursorChange = useCallback((time: number, block: number | null) => {
        setHighlightedTime(time);
        setCurrentBlock(block);
        broadcastMessage({
            type: 'broadcast',
            timeStamp: time,
            fileName: filename,
        });
    }, [filename]);

    const windowLength = Math.max(0, viewRange[1] - viewRange[0]);

    const tooltipFormatter = useCallback((datum: { channel?: unknown; y?: unknown }) => ({
        name: datum?.channel ?? 'value',
        value: typeof datum?.y === 'number' ? datum.y.toFixed(4) : String(datum?.y ?? ''),
    }), []);

    const tooltipTitle = useCallback((value: unknown) => {
        const time = typeof value === 'number' ? value : Number((value as { x?: unknown }).x);
        return Number.isFinite(time) ? `Time: ${time.toFixed(4)} s` : time;
    }, []);

    const tooltip = useMemo(() => ({
        showMarkers: true,
        shared: true,
        crosshairs: {
            line: {
                style: {
                    stroke: 'rgba(150,150,150,0.45)',
                    lineWidth: 1,
                },
            },
        },
        formatter: tooltipFormatter,
        title: tooltipTitle,
    }), [tooltipFormatter, tooltipTitle]);

    if (initial.error) {
        return (
            <div style={{ background: 'var(--vscode-editor-background)', color: 'var(--vscode-editor-foreground)', fontFamily: 'var(--vscode-font-family)', display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh' }}>
                <div style={{ textAlign: 'center' }}>
                    <h2 style={{ color: 'var(--vscode-errorForeground)', marginBottom: 16 }}>Failed to load SDS Viewer</h2>
                    <p>{initial.error}</p>
                </div>
            </div>
        );
    }

    return (
        <div style={{ background: 'var(--vscode-editor-background)', color: 'var(--vscode-editor-foreground)', fontFamily: 'var(--vscode-font-family)', fontSize: 13, overflow: 'hidden', display: 'flex', flexDirection: 'column', height: '100vh' }}>
            <Row gutter={8} className='info-bar'>
                <Col style={statsTitleStyle}>Block</Col>
                <Col style={statsValueStyle}>{currentBlock !== null ? currentBlock + 1 : 0} of {stats.totalRecords}</Col>
                <Col style={statsTitleStyle}>Size</Col>
                <Col style={statsValueStyle}>{stats.avgBlockSize ?? 0} B</Col>
                <Col style={statsTitleStyle}>Time</Col>
                <Col style={statsValueStyle}>{highlightedTime?.toFixed(4) ?? 0} s</Col>
                <Col style={statsTitleStyle}>Interval</Col>
                <Col style={statsValueStyle}>{stats.recordingIntervalMs || 0} ms / {metadata?.sds ? metadata.sds['sample-frequency'] : 0}Hz</Col>
                <Col flex="auto" style={{ textAlign: 'right' }}>
                    <Button type={showLabels ? 'link' : 'text'} icon={<TagsOutlined />} size='small' title='Show labels' onClick={() => {
                        setShowLabels(v => !v);
                        setLabelMode(false);
                    }}>Labels ({labelSet.labels.length})</Button>
                    <Button type='text' icon={<ExportOutlined />} size='small' title='Export CSV' onClick={onExport}>Export</Button>
                </Col>
            </Row>
            <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                <BaseChartViewer
                    data={chartData}
                    xField='x'
                    yField='y'
                    seriesField='channel'
                    color={colors}
                    smooth={false}
                    highlightedX={highlightedTime}
                    xRange={chartRange}
                    onCursorChange={onCursorChange}
                    onZoomRangeChange={(range) => setViewRangeClamped(range[0], range[1])}
                    theme={getIsDarkTheme() ? 'classicDark' : 'classic'}
                    tooltip={tooltip}
                    regions={showLabels ? labelRegions : undefined}
                    onRegionClick={setSelectedLabelId}
                    selectionMode={showLabels && labelMode}
                    onRangeSelect={onRangeSelect}
                />
            </div>
            <Row className='controls' gutter={12}>
                <Col flex='auto'>
                    <Slider
                        range={{ draggableTrack: true }}
                        min={domainStart}
                        max={domainEnd}
                        step={sliderStep}
                        value={viewRange}
                        onChange={onSliderChange}
                        onChangeComplete={onSliderAfterChange}
                        style={sliderStyle}
                        tooltip={{ formatter: (v) => `${(v ?? 0).toFixed(3)}s` }}
                        disabled={domainEnd <= domainStart}
                    />
                </Col>
                <Col flex='none'>
                    <Button icon={<ZoomInOutlined />} type='text' title='Zoom In' onClick={onZoomIn}></Button>
                    <Button icon={<ZoomOutOutlined />} type='text' title='Zoom Out' onClick={onZoomOut} disabled={domainSpan === windowLength}></Button>
                    <Button icon={<ExpandOutlined />} type='text' title='Fit to Window' onClick={onFit}></Button>
                </Col>
            </Row>
            {showLabels && (
                <LabelsPanel
                    labelSet={labelSet}
                    labelMode={labelMode}
                    onLabelModeChange={setLabelMode}
                    activeCategory={activeCategory}
                    onActiveCategoryChange={setActiveCategory}
                    selectedId={selectedLabelId}
                    onSelect={(label: SdsLabel) => {
                        setSelectedLabelId(label.id);
                        const pad = Math.max((label.endTimeSeconds - label.startTimeSeconds) * 0.25, sliderStep * 10);
                        setViewRangeClamped(label.startTimeSeconds - pad, label.endTimeSeconds + pad);
                    }}
                    onAddCategory={name => messenger.send({ command: 'labels:addCategory', payload: { name } })}
                    onUpdate={(id, patch) => messenger.send({ command: 'labels:update', payload: { id, patch } })}
                    onDelete={id => {
                        if (selectedLabelId === id) {
                            setSelectedLabelId(null);
                        }
                        messenger.send({ command: 'labels:delete', payload: { id } });
                    }}
                />
            )}
        </div>
    );
}

function ThemedViewerApp() {
    const [isDarkTheme, setIsDarkTheme] = useState(getIsDarkTheme);

    useEffect(() => {
        const updateTheme = () => setIsDarkTheme(getIsDarkTheme());
        const observer = new MutationObserver(updateTheme);
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        updateTheme();

        return () => {
            observer.disconnect();
        };
    }, []);

    return (
        <ConfigProvider theme={{ algorithm: isDarkTheme ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
            <DataViewerApp />
        </ConfigProvider>
    );
}

const { sdsFilePath, metadataPath } = getInitialState<InitialState>({});
setState({ sdsFilePath, metadataPath });

const container = document.getElementById('root');
if (container) {
    const root = createRoot(container);
    root.render(<ThemedViewerApp />);
}
