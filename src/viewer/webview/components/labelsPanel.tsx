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

// Label list and category controls shown under the data viewer chart.
import { useMemo, useState } from 'react';
import { Button, Divider, Empty, Input, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd';
import { AimOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type { SdsLabel, SdsLabelSet } from '../../../labeling/labelStore';

export const LABEL_COLORS = ['#e57373', '#64b5f6', '#81c784', '#ffb74d', '#ba68c8', '#4db6ac', '#f06292', '#a1887f', '#90a4ae', '#dce775'];

export function colorForCategory(categories: string[], category: string): string {
    const index = categories.indexOf(category);
    return LABEL_COLORS[(index < 0 ? 0 : index) % LABEL_COLORS.length];
}

export interface LabelsPanelProps {
    labelSet: SdsLabelSet;
    labelMode: boolean;
    onLabelModeChange: (enabled: boolean) => void;
    activeCategory: string | null;
    onActiveCategoryChange: (category: string | null) => void;
    selectedId: string | null;
    onSelect: (label: SdsLabel) => void;
    onAddCategory: (name: string) => void;
    onUpdate: (id: string, patch: { category?: string; notes?: string }) => void;
    onDelete: (id: string) => void;
}

const formatTime = (seconds: number) => `${seconds.toFixed(3)} s`;

export function LabelsPanel(props: LabelsPanelProps) {
    const { labelSet, labelMode, activeCategory, selectedId } = props;
    const [newCategory, setNewCategory] = useState('');
    const [filter, setFilter] = useState<string | null>(null);

    const categoryOptions = useMemo(() => labelSet.categories.map(c => ({
        value: c,
        label: <Tag color={colorForCategory(labelSet.categories, c)} style={{ marginInlineEnd: 0 }}>{c}</Tag>,
    })), [labelSet.categories]);

    const labels = useMemo(
        () => (filter ? labelSet.labels.filter(l => l.category === filter) : labelSet.labels),
        [filter, labelSet.labels]
    );

    const submitCategory = () => {
        const name = newCategory.trim();
        if (name) {
            props.onAddCategory(name);
            props.onActiveCategoryChange(name);
            setNewCategory('');
        }
    };

    return (
        <div className='labels-panel' data-testid='labels-panel'>
            <Space wrap size={8} style={{ padding: '6px 12px' }}>
                <Switch
                    size='small'
                    checked={labelMode}
                    onChange={props.onLabelModeChange}
                    checkedChildren='Labeling'
                    unCheckedChildren='Labeling'
                    aria-label='Toggle labeling mode'
                />
                <Select
                    size='small'
                    style={{ minWidth: 160 }}
                    placeholder='Category for new labels'
                    value={activeCategory ?? undefined}
                    onChange={value => props.onActiveCategoryChange(value ?? null)}
                    options={categoryOptions}
                    allowClear
                    popupRender={menu => (
                        <>
                            {menu}
                            <Divider style={{ margin: '6px 0' }} />
                            <Space style={{ padding: '0 6px 4px' }}>
                                <Input
                                    size='small'
                                    placeholder='New category'
                                    value={newCategory}
                                    maxLength={64}
                                    onChange={e => setNewCategory(e.target.value)}
                                    onKeyDown={e => e.stopPropagation()}
                                    onPressEnter={submitCategory}
                                />
                                <Button size='small' type='text' icon={<PlusOutlined />} onClick={submitCategory}>Add</Button>
                            </Space>
                        </>
                    )}
                />
                <Select
                    size='small'
                    style={{ minWidth: 140 }}
                    placeholder='Show all categories'
                    value={filter ?? undefined}
                    onChange={value => setFilter(value ?? null)}
                    options={categoryOptions}
                    allowClear
                />
                <Typography.Text type='secondary'>
                    {labelMode
                        ? (activeCategory ? 'Drag across the chart to add a label.' : 'Choose a category, then drag across the chart.')
                        : `${labelSet.labels.length} label${labelSet.labels.length === 1 ? '' : 's'}`}
                </Typography.Text>
            </Space>
            <div className='labels-list'>
                {labels.length === 0 ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='No labels yet' style={{ margin: 8 }} />
                ) : labels.map(label => (
                    <div
                        key={label.id}
                        className={`label-row${label.id === selectedId ? ' selected' : ''}`}
                        data-testid='label-row'
                    >
                        <Select
                            size='small'
                            variant='borderless'
                            style={{ minWidth: 120 }}
                            value={label.category}
                            options={categoryOptions}
                            onChange={category => props.onUpdate(label.id, { category })}
                        />
                        <Typography.Text className='label-time'>
                            {formatTime(label.startTimeSeconds)} – {formatTime(label.endTimeSeconds)}
                        </Typography.Text>
                        <Input
                            size='small'
                            variant='borderless'
                            placeholder='Notes'
                            defaultValue={label.notes ?? ''}
                            maxLength={2000}
                            onBlur={e => {
                                if ((label.notes ?? '') !== e.target.value) {
                                    props.onUpdate(label.id, { notes: e.target.value });
                                }
                            }}
                        />
                        <Button size='small' type='text' icon={<AimOutlined />} title='Show in chart' onClick={() => props.onSelect(label)} />
                        <Popconfirm title='Delete this label?' onConfirm={() => props.onDelete(label.id)}>
                            <Button size='small' type='text' danger icon={<DeleteOutlined />} title='Delete label' />
                        </Popconfirm>
                    </div>
                ))}
            </div>
        </div>
    );
}
