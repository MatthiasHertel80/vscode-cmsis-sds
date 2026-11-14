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
 * CMSIS SDS — VS Code Extension Entry Point
 *
 * Registers commands, views, providers, and webview panels
 * for the CMSIS SDS extension (viewer, media viewer).
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

import { SdsExplorerProvider } from './providers/sdsExplorerProvider';
import { SdsIoControlService } from './providers/sdsIoControlService';
import { SdsioConfigManager } from './controller/sdsioConfigManager';
import { SdsioServerLauncher } from './controller/sdsioServerLauncher';
import { SdsioMonitorClient } from './recorder/sdsio/sdsIoMonitorClient';
import { SdsDiagnostics, DiagnosticSource, diag } from './diagnostics/sdsDiagnostics';
import { setupSdsioConfigLifecycle } from './config/sdsioConfigLifecycle';
import { registerSdsioConfigCommands } from './commands/sdsioConfigCommands';
import { registerSdsioInterfaceCommands } from './commands/sdsioInterfaceCommands';
import { registerSdsFileCommands } from './commands/sdsFileCommands';
import { registerDatasetCommands } from './commands/datasetCommands';
import { registerCatalogCommands } from './catalog/catalogService';
import { registerCompareCommands } from './commands/compareCommands';
import { SdsRecordEditorProvider } from './editor/sdsRecordEditorProvider';
import { SdsDspPanel } from './dsp/sdsDspPanel';
import { registerAiCommands } from './ai/aiCommands';
import { registerWorkspaceCommands } from './commands/workspaceCommands';
import { SdsMediaViewerPanel } from './viewer/sdsMediaViewerPanel';
import { SdsViewerPanel } from './viewer/sdsViewerPanel';

const SDSIO_CONFIG_EXTENSION = '.sdsio.yml';
const SDSIO_TEMPLATE = [
    'sdsio:',
    '  interface:',
    '    usb:',
    '  workdir: .',
    '  metadir: .',
    '  flag-info:',
    '    - 0: Flag 0',
    '    - 1: Flag 1',
    '    - 2: Flag 2',
    '    - 3: Flag 3',
    '    - 4: Flag 4',
    '    - 5: Flag 5',
    '    - 6: Flag 6',
    '    - 7: Flag 7',
    '',
].join('\n');

let activeSdsIoControlService: SdsIoControlService | undefined;

export function activate(context: vscode.ExtensionContext) {
    // ── Diagnostics Output Channel ──────────────────────────────
    const diagnostics = SdsDiagnostics.getInstance();
    diagnostics.writeBanner();
    diagnostics.info(DiagnosticSource.Extension, 'CMSIS SDS extension activating...');
    context.subscriptions.push(diagnostics.outputChannel);

    configureTerminalPath(context, diagnostics);

    // ── SDSIO Monitor Client ────────────────────────────────────
    const monitor = new SdsioMonitorClient();
    context.subscriptions.push({
        dispose: () => {
            monitor.stop();
        },
    });

    // ── Config Manager ──────────────────────────────────────────
    const configManager = new SdsioConfigManager();
    context.subscriptions.push({ dispose: () => configManager.dispose() });
    for (const viewer of [SdsViewerPanel, SdsMediaViewerPanel]) {
        context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(viewer.viewType, {
            async deserializeWebviewPanel(panel, state: unknown) {
                viewer.revive(panel, context.extensionUri, state, configManager);
            },
        }));
    }

    // ── Tree Views ──────────────────────────────────────────────
    const sdsIoControlService = new SdsIoControlService(configManager, monitor, context.extensionPath);
    activeSdsIoControlService = sdsIoControlService;

    const explorerProvider = new SdsExplorerProvider(configManager, sdsIoControlService);
    const explorerTreeView = vscode.window.createTreeView('sdsExplorer', {
        treeDataProvider: explorerProvider,
        showCollapseAll: true,
    });
    context.subscriptions.push(explorerProvider);
    context.subscriptions.push(explorerTreeView);

    const { setActiveConfig, resolveConfigPathFromSettings } = setupSdsioConfigLifecycle(
        context,
        configManager,
        explorerTreeView,
        SDSIO_CONFIG_EXTENSION
    );

    registerSdsioInterfaceCommands({
        context,
        sdsIoControlService,
        explorerProvider,
        explorerTreeView,
    });

    // ── Commands ────────────────────────────────────────────────

    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.refreshExplorer', () => {
            explorerProvider.refresh();
        })
    );

    registerSdsioConfigCommands({
        context,
        configManager,
        configExtension: SDSIO_CONFIG_EXTENSION,
        configTemplate: SDSIO_TEMPLATE,
        setActiveConfig,
        resolveConfigPathFromSettings,
        ensureWorkspaceConfigFile,
    });

    registerSdsFileCommands({
        context,
        explorerProvider,
        configManager,
    });

    registerWorkspaceCommands({
        context,
    });

    registerCompareCommands({
        context,
        configManager,
    });

    registerDatasetCommands({
        context,
        configManager,
    });

    registerAiCommands({
        context,
        configManager,
    });

    registerCatalogCommands({
        context,
        configManager,
    });

    context.subscriptions.push(SdsRecordEditorProvider.register(context, configManager));
    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.openRecordEditor', async (arg?: { filePath?: string } | vscode.Uri) => {
            const uri = arg instanceof vscode.Uri
                ? arg
                : arg?.filePath
                    ? vscode.Uri.file(arg.filePath)
                    : (await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'SDS files': ['sds'] } }))?.[0];
            if (uri) {
                await vscode.commands.executeCommand('vscode.openWith', uri, SdsRecordEditorProvider.viewType);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('arm-sds.openDspPipeline', async (arg?: { filePath?: string } | vscode.Uri) => {
            try {
                const filePath = arg instanceof vscode.Uri ? arg.fsPath : arg?.filePath;
                await SdsDspPanel.createOrShow(context.extensionUri, configManager, filePath);
            } catch (err) {
                vscode.window.showErrorMessage(`Failed to open the DSP pipeline: ${err instanceof Error ? err.message : String(err)}`);
            }
        })
    );

    // ── Diagnostics Commands (registered via registerWorkspaceCommands) ──

    diagnostics.info(DiagnosticSource.Extension, 'Extension activated successfully');
}

export async function deactivate() {
    diag().info(DiagnosticSource.Extension, 'Extension deactivating...');
    if (activeSdsIoControlService) {
        await activeSdsIoControlService.shutdown('VS Code is closing; terminating SDSIO server gracefully');
        activeSdsIoControlService = undefined;
    }
    SdsDiagnostics.getInstance().dispose();
}

function ensureWorkspaceConfigFile(workspaceRoot: string, configRelativePath: string): void {
    const vscodeDir = path.join(workspaceRoot, '.vscode');
    const settingsPath = path.join(vscodeDir, 'settings.json');

    fs.mkdirSync(vscodeDir, { recursive: true });

    let settings: Record<string, unknown> = {};
    try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            settings = parsed as Record<string, unknown>;
        }
    } catch {
        settings = {};
    }

    settings['cmsis-sds.sdsio.configFile'] = configRelativePath.replace(/\\/g, '/');
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 4)}\n`, 'utf-8');
}

function configureTerminalPath(context: vscode.ExtensionContext, diagnostics: SdsDiagnostics): void {
    const serverBinary = SdsioServerLauncher.resolveServerBinary(context.extensionPath, diagnostics);
    const collection = context.environmentVariableCollection;
    if (!collection) {
        diagnostics.error(DiagnosticSource.Extension, 'Terminal environment variable collection is not available. PATH will not be modified for SDSIO server terminal.');
        return;
    }
    const pathVariableName = getPathVariableName();

    collection.description = 'CMSIS SDS terminal environment';
    collection.delete('PATH');
    collection.delete('Path');

    if (!serverBinary) {
        diagnostics.info(DiagnosticSource.Extension, 'No SDSIO server binary found, skipping terminal PATH contribution.');
        return;
    }

    collection.prepend(pathVariableName, `${path.dirname(serverBinary)}${path.delimiter}`);
    diagnostics.info(
        DiagnosticSource.Extension,
        `Prepended ${path.dirname(serverBinary)} to ${pathVariableName} for new integrated terminals.`
    );
}

function getPathVariableName(): string {
    return Object.keys(process.env).find((variableName) => variableName.toLowerCase() === 'path') ?? (process.platform === 'win32' ? 'Path' : 'PATH');
}
