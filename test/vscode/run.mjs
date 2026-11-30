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
 * Runs the feature smoke tests inside a real VS Code instance.
 *
 *   node test/vscode/run.mjs [path to VS Code executable]
 *
 * Creates a sample workspace with two labeled accelerometer recordings, starts
 * VS Code with an isolated profile and this repository as development
 * extension, and runs test/vscode/suite.cjs in the extension host. Build the
 * extension first (node esbuild.js).
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const candidates = [
    process.argv[2],
    process.env.VSCODE_EXECUTABLE,
    '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders',
].filter(Boolean);
const executable = candidates.find(c => fs.existsSync(c));
if (!executable) {
    console.error('No VS Code executable found. Pass its path as argument or set VSCODE_EXECUTABLE.');
    process.exit(2);
}
if (!fs.existsSync(path.join(repo, 'out', 'src', 'extension.js'))) {
    console.error('Extension not built. Run "node esbuild.js" first.');
    process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-vscode-test-'));
const workspace = path.join(root, 'workspace');
const data = path.join(workspace, 'data');
fs.mkdirSync(data, { recursive: true });

/** 3 s at 100 Hz, 10 frames (x, y, z float32) per record: rest, then shaking. */
function writeRecording(file, seed) {
    const rate = 100;
    const perRecord = 10;
    const parts = [];
    let rnd = seed;
    const noise = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return (rnd / 2147483648 - 0.5) * 0.05; };
    for (let start = 0; start < 3 * rate; start += perRecord) {
        const payload = Buffer.alloc(perRecord * 12);
        for (let i = 0; i < perRecord; i++) {
            const t = (start + i) / rate;
            const shaking = t >= 1.5;
            payload.writeFloatLE((shaking ? 2 * Math.sin(2 * Math.PI * 5 * t) : 0) + noise(), i * 12);
            payload.writeFloatLE(noise(), i * 12 + 4);
            payload.writeFloatLE(1 + noise(), i * 12 + 8);
        }
        const header = Buffer.alloc(8);
        header.writeUInt32LE(Math.round((start / rate) * 1000), 0);
        header.writeUInt32LE(payload.length, 4);
        parts.push(header, payload);
    }
    fs.writeFileSync(file, Buffer.concat(parts));
}

function writeLabels(file) {
    const labels = [
        { id: 'l1', category: 'rest', startTimeSeconds: 0, endTimeSeconds: 1.45 },
        { id: 'l2', category: 'shake', startTimeSeconds: 1.5, endTimeSeconds: 2.95 },
    ];
    fs.writeFileSync(`${file}.labels.json`, JSON.stringify({ version: 1, categories: ['rest', 'shake'], labels, modifiedAt: new Date().toISOString() }, null, 2));
}

for (const [name, seed] of [['Accel.0.sds', 1], ['Accel.1.sds', 2]]) {
    writeRecording(path.join(data, name), seed);
    writeLabels(path.join(data, name));
}
fs.writeFileSync(path.join(data, 'Accel.sds.yml'), [
    'sds:',
    '  name: Accel',
    '  description: Wrist accelerometer, rest then shaking',
    '  sample-frequency: 100',
    '  tick-frequency: 1000',
    '  content:',
    ...['x', 'y', 'z'].flatMap(v => [`    - value: ${v}`, '      type: float', '      unit: g']),
    '',
].join('\n'));

// The extension depends on redhat.vscode-yaml: copy an installed copy into the
// isolated profile instead of downloading it.
const extensionsDir = path.join(root, 'extensions');
fs.mkdirSync(extensionsDir, { recursive: true });
const yamlExtension = ['.vscode-insiders', '.vscode']
    .map(dir => path.join(os.homedir(), dir, 'extensions'))
    .filter(dir => fs.existsSync(dir))
    .flatMap(dir => fs.readdirSync(dir).filter(e => e.startsWith('redhat.vscode-yaml-')).map(e => path.join(dir, e)))
    .sort()
    .pop();
if (!yamlExtension) {
    console.error('redhat.vscode-yaml is required. Install it in VS Code first.');
    process.exit(2);
}
fs.cpSync(yamlExtension, path.join(extensionsDir, path.basename(yamlExtension)), { recursive: true });

const report = path.join(root, 'report.json');
const args = [
    workspace,
    `--extensionDevelopmentPath=${repo}`,
    `--extensionTestsPath=${path.join(repo, 'test', 'vscode', 'suite.cjs')}`,
    `--user-data-dir=${path.join(root, 'user-data')}`,
    `--extensions-dir=${extensionsDir}`,
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-telemetry',
    '--new-window',
];
console.log(`VS Code: ${executable}\nWorkspace: ${workspace}`);
const result = spawnSync(executable, args, {
    stdio: 'inherit',
    env: { ...process.env, SDS_TEST_REPORT: report, SDS_TEST_ROOT: root, ELECTRON_RUN_AS_NODE: undefined },
    timeout: 5 * 60 * 1000,
});

if (fs.existsSync(report)) {
    const results = JSON.parse(fs.readFileSync(report, 'utf-8'));
    console.log('');
    for (const r of results) {
        console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
    }
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : result.status ?? 1);
}
console.error(`No test report written (exit ${result.status}, signal ${result.signal}).`);
process.exit(1);
