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
 * Feature smoke tests, run inside the VS Code extension host by run.mjs.
 * Dialogs are answered by replacing vscode.window functions for the duration
 * of one step.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const EXTENSION_ID = 'arm.cmsis-sds';
const NEW_COMMANDS = [
    'arm-sds.exportDataset', 'arm-sds.compareRecordings', 'arm-sds.openRecordEditor', 'arm-sds.openDspPipeline',
    'arm-sds.editTags', 'arm-sds.searchRecordings', 'arm-sds.openDashboard', 'arm-sds.aiSummarize', 'arm-sds.aiSuggestLabels',
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(what, predicate, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const value = await predicate();
        if (value) { return value; }
        await sleep(200);
    }
    throw new Error(`timed out waiting for ${what}`);
}

function allTabs() {
    return vscode.window.tabGroups.all.flatMap(g => g.tabs);
}

function tabWithView(viewType) {
    return allTabs().find(t =>
        (t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(viewType)) ||
        (t.input instanceof vscode.TabInputCustom && t.input.viewType === viewType));
}

/** Replaces vscode.window functions during fn and records error messages. */
async function withDialogs(answers, fn) {
    const saved = {};
    const errors = [];
    const stub = { ...answers, showErrorMessage: async (msg) => { errors.push(String(msg)); return undefined; } };
    for (const [key, value] of Object.entries(stub)) {
        saved[key] = vscode.window[key];
        vscode.window[key] = value;
    }
    try {
        await fn();
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            vscode.window[key] = value;
        }
    }
    return errors;
}

/** Returns queued answers one by one for repeated calls of the same dialog. */
function queue(...answers) {
    return async (...args) => {
        const next = answers.shift();
        return typeof next === 'function' ? next(...args) : next;
    };
}

async function run() {
    const results = [];
    const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const a = vscode.Uri.file(path.join(workspace, 'data', 'Accel.0.sds'));
    const b = vscode.Uri.file(path.join(workspace, 'data', 'Accel.1.sds'));

    async function step(name, fn) {
        try {
            const detail = await fn();
            results.push({ name, ok: true, detail: detail || '' });
        } catch (err) {
            results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
        }
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await sleep(300);
    }

    await step('extension activates and registers all new commands', async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        if (!ext) { throw new Error(`${EXTENSION_ID} not found`); }
        await ext.activate();
        const commands = await vscode.commands.getCommands(true);
        const missing = NEW_COMMANDS.filter(c => !commands.includes(c));
        if (missing.length) { throw new Error(`missing: ${missing.join(', ')}`); }
        return `${NEW_COMMANDS.length} commands`;
    });

    await step('viewer opens a labeled recording', async () => {
        await vscode.commands.executeCommand('arm-sds.openViewer', a.fsPath);
        await waitFor('viewer panel', () => tabWithView('arm-sds.viewer'));
    });

    await step('Edit Tags writes .vscode/sds-tags.json', async () => {
        const errors = await withDialogs({
            showQuickPick: queue([]),
            showInputBox: queue('lab, wrist'),
        }, () => vscode.commands.executeCommand('arm-sds.editTags', a, [a, b]));
        if (errors.length) { throw new Error(errors.join('; ')); }
        const file = path.join(workspace, '.vscode', 'sds-tags.json');
        const tags = JSON.parse(fs.readFileSync(file, 'utf-8')).files;
        const expected = JSON.stringify(['lab', 'wrist']);
        if (JSON.stringify(tags['data/Accel.0.sds']) !== expected || JSON.stringify(tags['data/Accel.1.sds']) !== expected) {
            throw new Error(`unexpected tags ${JSON.stringify(tags)}`);
        }
        return JSON.stringify(tags);
    });

    await step('Search Recordings finds #wrist and opens the viewer', async () => {
        let shown = [];
        const errors = await withDialogs({
            createQuickPick: () => {
                const handlers = { change: [], accept: [], hide: [] };
                const qp = {
                    value: '', items: [], selectedItems: [],
                    onDidChangeValue: cb => { handlers.change.push(cb); return { dispose() {} }; },
                    onDidAccept: cb => { handlers.accept.push(cb); return { dispose() {} }; },
                    onDidHide: cb => { handlers.hide.push(cb); return { dispose() {} }; },
                    show: () => {
                        qp.value = '#wrist accel.1';
                        handlers.change.forEach(cb => cb(qp.value));
                        shown = qp.items.map(i => i.label);
                        qp.selectedItems = qp.items.slice(0, 1);
                        handlers.accept.forEach(cb => cb());
                    },
                    hide: () => handlers.hide.forEach(cb => cb()),
                    dispose: () => undefined,
                };
                return qp;
            },
        }, () => vscode.commands.executeCommand('arm-sds.searchRecordings'));
        if (errors.length) { throw new Error(errors.join('; ')); }
        if (JSON.stringify(shown) !== JSON.stringify(['Accel.1.sds'])) { throw new Error(`results ${JSON.stringify(shown)}`); }
        await waitFor('viewer panel', () => tabWithView('arm-sds.viewer'));
        return 'matched Accel.1.sds';
    });

    await step('Dashboard opens', async () => {
        await vscode.commands.executeCommand('arm-sds.openDashboard');
        await waitFor('dashboard panel', () => tabWithView('arm-sds.dashboard'));
    });

    await step('Compare Recordings opens a report', async () => {
        const errors = await withDialogs({}, () => vscode.commands.executeCommand('arm-sds.compareRecordings', a, [a, b]));
        if (errors.length) { throw new Error(errors.join('; ')); }
        const tab = await waitFor('compare report', () => allTabs().find(t => /compare/i.test(t.label)));
        return tab.label;
    });

    await step('Export Labeled Dataset writes split folders and a manifest', async () => {
        const out = path.join(process.env.SDS_TEST_ROOT || workspace, 'dataset');
        fs.mkdirSync(out, { recursive: true });
        const errors = await withDialogs({
            showQuickPick: queue(items => items.filter(i => i.picked), items => items[1]),
            showInputBox: queue('50/50/0 7', '0.5'),
            showOpenDialog: queue([vscode.Uri.file(out)]),
            showInformationMessage: async () => undefined,
        }, () => vscode.commands.executeCommand('arm-sds.exportDataset'));
        if (errors.length) { throw new Error(errors.join('; ')); }
        const manifest = fs.readFileSync(path.join(out, 'manifest.csv'), 'utf-8').trim().split('\n');
        const info = JSON.parse(fs.readFileSync(path.join(out, 'dataset.json'), 'utf-8'));
        if (manifest.length < 3) { throw new Error(`only ${manifest.length - 1} rows`); }
        const splits = fs.readdirSync(out).filter(d => fs.statSync(path.join(out, d)).isDirectory()).sort();
        return `${manifest.length - 1} examples in ${splits.join('/')}; warnings ${(info.warnings || []).length}`;
    });

    await step('Record Editor opens a .sds file', async () => {
        await vscode.commands.executeCommand('arm-sds.openRecordEditor', a);
        await waitFor('record editor', () => tabWithView('arm-sds.recordEditor'));
    });

    await step('DSP Pipeline opens for a sensor recording', async () => {
        const errors = await withDialogs({}, () => vscode.commands.executeCommand('arm-sds.openDspPipeline', a));
        if (errors.length) { throw new Error(errors.join('; ')); }
        await waitFor('DSP panel', () => tabWithView('arm-sds.dspPipeline'));
    });

    await step('AI summary reports a clear error when Ollama is not reachable', async () => {
        const errors = await withDialogs({}, () => vscode.commands.executeCommand('arm-sds.aiSummarize', a));
        if (errors.length !== 1 || !/Cannot reach Ollama|ollama serve|not installed/i.test(errors[0])) {
            throw new Error(`errors: ${JSON.stringify(errors)}`);
        }
        return errors[0].slice(0, 90);
    });

    await step('AI refuses a workspace-configured remote endpoint', async () => {
        const config = vscode.workspace.getConfiguration('arm-sds.ai');
        await config.update('ollamaUrl', 'http://203.0.113.7:11434', vscode.ConfigurationTarget.Workspace).catch(() => undefined);
        try {
            const errors = await withDialogs({}, () => vscode.commands.executeCommand('arm-sds.aiSummarize', a));
            if (errors.some(e => e.includes('203.0.113.7'))) {
                throw new Error(`workspace value was used: ${errors[0]}`);
            }
            return 'workspace value ignored';
        } finally {
            await config.update('ollamaUrl', undefined, vscode.ConfigurationTarget.Workspace).catch(() => undefined);
        }
    });

    const reportPath = process.env.SDS_TEST_REPORT;
    if (reportPath) {
        fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
    }
    const failed = results.filter(r => !r.ok);
    if (failed.length) {
        throw new Error(`${failed.length} step(s) failed`);
    }
}

module.exports = { run };
