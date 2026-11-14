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
 * Catalog types and search matching. No Node imports: also bundled into the dashboard webview.
 */

export interface CatalogEntry {
    sdsFilePath: string;
    relativePath: string;
    stream: string;
    mediaType: string;
    description: string;
    channels: string[];
    sampleRate: number | null;
    records: number;
    durationSeconds: number;
    bytes: number;
    tags: string[];
    labelCount: number;
    labelSeconds: Record<string, number>;
    problems: string[];
}

export interface CatalogSummary {
    recordings: number;
    streams: number;
    totalSeconds: number;
    totalBytes: number;
    labeled: number;
    labelSecondsByCategory: Record<string, number>;
    recordingsByTag: Record<string, number>;
    recordingsByType: Record<string, number>;
    withProblems: number;
}

/** Text used by the search quick pick; every token of the query must match somewhere. */
export function searchText(e: CatalogEntry): string {
    return [e.relativePath, e.stream, e.mediaType, e.description, ...e.channels, ...e.tags.map(t => `#${t}`), ...Object.keys(e.labelSeconds)].join(' ').toLowerCase();
}

export function matchesQuery(e: CatalogEntry, query: string): boolean {
    const text = searchText(e);
    return query.toLowerCase().split(/\s+/).filter(Boolean).every(token => text.includes(token));
}
