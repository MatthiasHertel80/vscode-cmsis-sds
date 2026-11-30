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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const monitorStartMock = vi.fn(async () => undefined);
const createTreeViewMock = vi.fn();
const registerWebviewPanelSerializerMock = vi.fn(() => ({ dispose: vi.fn() }));
const registerCustomEditorProviderMock = vi.fn(() => ({ dispose: vi.fn() }));
const executeCommandMock = vi.fn(async () => undefined);
const registerCommandMock = vi.fn((_id: string, callback: (...args: unknown[]) => unknown) => callback);
const onDidChangeConfigurationMock = vi.fn(() => ({ dispose: vi.fn() }));

let checkboxHandler: ((changes: { items: Array<[unknown, number]> }) => void) | undefined;

const sdsIoServiceMethods = {
    canConnect: vi.fn(() => true),
    canDisconnect: vi.fn(() => false),
    canPlay: vi.fn(() => true),
    canRecord: vi.fn(() => true),
    canStop: vi.fn(() => false),
    onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    setEnabledByTreeItems: vi.fn(),
    connectServer: vi.fn(async () => true),
    disconnectServer: vi.fn(async () => undefined),
    play: vi.fn(),
    record: vi.fn(),
    stop: vi.fn(),
    renameFlag: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
};

const explorerProviderMethods = {
    refresh: vi.fn(),
    refreshFiles: vi.fn(),
    refreshFlags: vi.fn(),
    dispose: vi.fn(),
};

const configManagerMethods = {
    dispose: vi.fn(),
    setConfigFile: vi.fn(),
    getConfigFile: vi.fn(() => undefined),
};

vi.mock('vscode', () => {
    createTreeViewMock.mockImplementation(() => ({
        title: 'SDS: Files',
        message: '',
        onDidChangeCheckboxState: (handler: (changes: { items: Array<[unknown, number]> }) => void) => {
            checkboxHandler = handler;
            return { dispose: vi.fn() };
        },
        dispose: vi.fn(),
    }));

    class EventEmitter {
        event = vi.fn();
        fire = vi.fn();
        dispose = vi.fn();
    }

    return {
        EventEmitter,
        window: {
            createTreeView: createTreeViewMock,
            registerWebviewPanelSerializer: registerWebviewPanelSerializerMock,
            registerCustomEditorProvider: registerCustomEditorProviderMock,
            showErrorMessage: vi.fn(),
            showWarningMessage: vi.fn(),
            showInformationMessage: vi.fn(),
            showQuickPick: vi.fn(),
            showOpenDialog: vi.fn(),
            showInputBox: vi.fn(),
            showSaveDialog: vi.fn(),
            showTextDocument: vi.fn(),
        },
        workspace: {
            workspaceFolders: [],
            onDidChangeConfiguration: onDidChangeConfigurationMock,
            getConfiguration: vi.fn(() => ({
                get: vi.fn(() => ''),
                update: vi.fn(async () => undefined),
            })),
            findFiles: vi.fn(async () => []),
            openTextDocument: vi.fn(async () => ({ uri: { fsPath: '' } })),
            asRelativePath: vi.fn(() => ''),
            getWorkspaceFolder: vi.fn(() => undefined),
        },
        commands: {
            executeCommand: executeCommandMock,
            registerCommand: registerCommandMock,
        },
        Uri: {
            file: (fsPath: string) => ({ fsPath }),
        },
        ConfigurationTarget: {
            Workspace: 0,
        },
    };
});

vi.mock('../../src/diagnostics/sdsDiagnostics', () => {
    const diagnostics = {
        outputChannel: { dispose: vi.fn() },
        writeBanner: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
        clear: vi.fn(),
        show: vi.fn(),
        dispose: vi.fn(),
    };

    return {
        DiagnosticSource: { Extension: 'Extension', Server: 'Server' },
        SdsDiagnostics: { getInstance: () => diagnostics },
        diag: () => diagnostics,
    };
});

vi.mock('../../src/recorder/sdsio/sdsIoMonitorClient', () => {
    class SdsioMonitorClient {
        start = monitorStartMock;
        stop = vi.fn();
    }

    return {
        SdsioMonitorClient,
    };
});

vi.mock('../../src/controller/sdsioConfigManager', () => {
    class SdsioConfigManager {
        dispose = configManagerMethods.dispose;
        setConfigFile = configManagerMethods.setConfigFile;
        getConfigFile = configManagerMethods.getConfigFile;
    }

    return {
        SdsioConfigManager,
    };
});

vi.mock('../../src/providers/sdsIoControlService', () => {
    class SdsIoControlService {
        canConnect = sdsIoServiceMethods.canConnect;
        canDisconnect = sdsIoServiceMethods.canDisconnect;
        canPlay = sdsIoServiceMethods.canPlay;
        canRecord = sdsIoServiceMethods.canRecord;
        canStop = sdsIoServiceMethods.canStop;
        onDidChange = sdsIoServiceMethods.onDidChange;
        setEnabledByTreeItems = sdsIoServiceMethods.setEnabledByTreeItems;
        connectServer = sdsIoServiceMethods.connectServer;
        disconnectServer = sdsIoServiceMethods.disconnectServer;
        play = sdsIoServiceMethods.play;
        record = sdsIoServiceMethods.record;
        stop = sdsIoServiceMethods.stop;
        renameFlag = sdsIoServiceMethods.renameFlag;
        shutdown = sdsIoServiceMethods.shutdown;
    }

    return {
        SdsIoControlService,
    };
});

vi.mock('../../src/providers/sdsExplorerProvider', () => {
    class SdsTreeItem {
        constructor(public label: string, public itemType: string, public filePath: string) { }
    }

    class SdsExplorerProvider {
        refresh = explorerProviderMethods.refresh;
        refreshFiles = explorerProviderMethods.refreshFiles;
        refreshFlags = explorerProviderMethods.refreshFlags;
        dispose = explorerProviderMethods.dispose;
    }

    return {
        SdsExplorerProvider,
        SdsTreeItem,
    };
});

vi.mock('../../src/viewer/sdsViewerPanel', () => ({
    SdsViewerPanel: { viewType: 'arm-sds.viewer', createOrShow: vi.fn(), revive: vi.fn() },
}));

vi.mock('../../src/viewer/sdsMediaViewerPanel', () => ({
    SdsMediaViewerPanel: { viewType: 'arm-sds.mediaViewer', createOrShow: vi.fn(), revive: vi.fn() },
}));

vi.mock('../../src/sds', () => ({
    parseSdsFile: vi.fn(),
    decodeAllRecords: vi.fn(),
    parseMetadataFile: vi.fn(),
    exportToCsv: vi.fn(),
    SDS_METADATA_EXTENSION: '.sds.yml',
}));

describe('activate integration wiring', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        checkboxHandler = undefined;
    });

    it('registers the SDS record editor as an optional custom editor', async () => {
        const extension = await import('../../src/extension');
        const context = {
            subscriptions: [] as Array<{ dispose?: () => void }>,
            extensionPath: 'c:/workspace/ext',
            extensionUri: { fsPath: 'c:/workspace/ext' },
        };
        extension.activate(context as never);
        expect(registerCustomEditorProviderMock).toHaveBeenCalledWith('arm-sds.recordEditor', expect.anything(), expect.objectContaining({
            supportsMultipleEditorsPerDocument: true,
        }));
        expect(context.subscriptions).toContain(registerCustomEditorProviderMock.mock.results[0].value);
    });

    it('creates only sdsExplorer tree and routes checkbox changes to sdsFlag items', async () => {
        const extension = await import('../../src/extension');

        const context = {
            subscriptions: [] as Array<{ dispose?: () => void }>,
            extensionPath: 'c:/workspace/ext',
            extensionUri: { fsPath: 'c:/workspace/ext' },
        };

        extension.activate(context as never);

        expect(createTreeViewMock).toHaveBeenCalledWith('sdsExplorer', expect.objectContaining({
            showCollapseAll: true,
        }));
        expect(createTreeViewMock).not.toHaveBeenCalledWith('sdsIOInterface', expect.anything());
        expect(monitorStartMock).not.toHaveBeenCalled();

        expect(checkboxHandler).toBeTypeOf('function');
        checkboxHandler?.({
            items: [
                [{ itemType: 'sdsFlag', filePath: 'flag-0' }, 1],
                [{ itemType: 'sdsFile', filePath: 'stream.0.sds' }, 1],
            ],
        });

        expect(sdsIoServiceMethods.setEnabledByTreeItems).toHaveBeenCalledWith([
            [{ itemType: 'sdsFlag', filePath: 'flag-0' }, 1],
        ]);
    });

    it.each(['arm-sds.viewer', 'arm-sds.mediaViewer'])('registers a serializer that restores saved %s tabs', async viewType => {
        const extension = await import('../../src/extension');
        const { SdsMediaViewerPanel } = await import('../../src/viewer/sdsMediaViewerPanel');
        const { SdsViewerPanel } = await import('../../src/viewer/sdsViewerPanel');
        const context = {
            subscriptions: [] as unknown[],
            extensionPath: 'c:/workspace/ext',
            extensionUri: { fsPath: 'c:/workspace/ext' },
        };
        extension.activate(context as never);

        expect(registerWebviewPanelSerializerMock).toHaveBeenCalledWith(viewType, {
            deserializeWebviewPanel: expect.any(Function),
        });
        const calls = registerWebviewPanelSerializerMock.mock.calls as unknown as Array<[string, {
            deserializeWebviewPanel: (panel: unknown, state: unknown) => Promise<void>;
        }]>;
        const index = calls.findIndex(([type]) => type === viewType);
        expect(context.subscriptions).toContain(registerWebviewPanelSerializerMock.mock.results[index].value);
        const serializer = calls[index][1];
        const panel = {};
        const state = { sdsFilePath: path.join(os.tmpdir(), 'camera.0.sds') };
        await serializer.deserializeWebviewPanel(panel, state);
        const viewer = viewType === 'arm-sds.viewer' ? SdsViewerPanel : SdsMediaViewerPanel;
        expect(viewer.revive).toHaveBeenCalledWith(panel, context.extensionUri, state, expect.anything());
    });

    it('registers the explorer provider for disposal on deactivation', async () => {
        const extension = await import('../../src/extension');

        const context = {
            subscriptions: [] as Array<{ dispose?: () => void }>,
            extensionPath: 'c:/workspace/ext',
            extensionUri: { fsPath: 'c:/workspace/ext' },
        };

        extension.activate(context as never);

        expect(context.subscriptions.some((subscription) => subscription.dispose === explorerProviderMethods.dispose)).toBe(true);
    });

    it('registers contributed commands in activation flow', async () => {
        const extension = await import('../../src/extension');
        const context = {
            subscriptions: [] as Array<{ dispose?: () => void }>,
            extensionPath: 'c:/workspace/ext',
            extensionUri: { fsPath: 'c:/workspace/ext' },
        };

        extension.activate(context as never);

        expect(registerCommandMock).toHaveBeenCalledWith(
            'arm-sds.sdsinterface.disconnect',
            expect.any(Function),
        );
        expect(registerCommandMock).toHaveBeenCalledWith(
            'arm-sds.sds.closeConfig',
            expect.any(Function),
        );
        expect(registerCommandMock).toHaveBeenCalledWith(
            'arm-sds.openGroupMetadata',
            expect.any(Function),
        );
    });

    it('prepends the SDSIO server directory to new terminal PATH environments', async () => {
        const extension = await import('../../src/extension');
        const extensionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sds-extension-'));
        const toolsDir = path.join(extensionPath, 'tools');
        const collection = {
            description: undefined as string | undefined,
            delete: vi.fn(),
            prepend: vi.fn(),
        };

        try {
            fs.mkdirSync(toolsDir, { recursive: true });
            fs.writeFileSync(path.join(toolsDir, 'sdsio-server.exe'), '');

            const context = {
                subscriptions: [] as Array<{ dispose?: () => void }>,
                extensionPath,
                extensionUri: { fsPath: extensionPath },
                environmentVariableCollection: collection,
            };

            extension.activate(context as never);

            const pathVariableName = Object.keys(process.env).find((variableName) => variableName.toLowerCase() === 'path') ?? (process.platform === 'win32' ? 'Path' : 'PATH');
            expect(collection.description).toBe('CMSIS SDS terminal environment');
            expect(collection.delete).toHaveBeenCalledWith('PATH');
            expect(collection.delete).toHaveBeenCalledWith('Path');
            expect(collection.prepend).toHaveBeenCalledWith(pathVariableName, `${toolsDir}${path.delimiter}`);
        } finally {
            fs.rmSync(extensionPath, { recursive: true, force: true });
        }
    });
});
