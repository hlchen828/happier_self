import * as React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMemoryAccountBoundaryMocks } from '@/dev/testkit/harness/memoryAccountHarness';
let account: ReturnType<typeof installMemoryAccountBoundaryMocks>;
import { RPC_ERROR_CODES } from '@happier-dev/protocol/rpc';
import { createMachineFixture, flushHookEffects, renderScreen } from '@/dev/testkit';
import { installSettingsViewCommonModuleMocks } from '../settingsViewTestHelpers';

import type { MemoryStatusV1 } from '@happier-dev/protocol';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const machineRpcSpy = vi.fn();
const modalPrompt = vi.fn();
const modalConfirm = vi.fn();
const machinesState = [
    { id: 'm1', metadata: { displayName: 'Machine 1' } },
    { id: 'm2', metadata: { displayName: 'Machine 2' } },
];

function createReadyMemoryStatus(overrides: Partial<MemoryStatusV1> & Record<string, unknown> = {}): MemoryStatusV1 {
    const status: MemoryStatusV1 = {
        v: 1,
        enabled: true,
        indexMode: 'hints',
        hintsIndexReady: true,
        hintsIndexHasContent: true,
        deepIndexReady: false,
        deepIndexHasContent: false,
        activeIndexReady: true,
        activeIndexSearchable: true,
        indexContent: {
            lightShardCount: 1,
            lightTermCount: 12,
            deepChunkCount: 0,
            deepEmbeddingCount: 0,
            searchableSessionCount: 1,
            lastIndexedAtMs: 1,
            latestIndexedMessageAtMs: 1,
        },
        embeddingsEnabled: false,
        embeddingsMode: 'disabled',
        embeddingsPresetId: null,
        embeddingsProviderKind: null,
        embeddingsModelId: null,
        embeddingsRuntimeState: 'unavailable',
        embeddingsUsingFallback: false,
        tier1DbPath: '/tmp/memory.sqlite',
        deepDbPath: null,
        tier1DbBytes: 1024,
        deepDbBytes: null,
        worker: null,
        queue: null,
        lastRun: null,
    };
    Object.assign(status, overrides);
    return status;
}

function installMemoryRpc(handlers: Readonly<{
    settingsGet?: (params: any) => Promise<any> | any;
    settingsSet?: (params: any) => Promise<any> | any;
    status?: (params: any) => Promise<any> | any;
}>): void {
    machineRpcSpy.mockImplementation(async (params: any) => {
        if (params?.method === 'daemon.memory.settings.get') {
            if (!handlers.settingsGet) throw new Error('unexpected rpc');
            return handlers.settingsGet(params);
        }
        if (params?.method === 'daemon.memory.settings.set') {
            if (!handlers.settingsSet) throw new Error('unexpected rpc');
            return handlers.settingsSet(params);
        }
        if (params?.method === 'daemon.memory.status') {
            if (!handlers.status) throw new Error('unexpected rpc');
            return handlers.status(params);
        }
        throw new Error('unexpected rpc');
    });
}

async function renderMemorySettingsView() {
    const { MemorySettingsView } = await import('./MemorySettingsView');
    return renderScreen(React.createElement(MemorySettingsView));
}

type MemorySettingsScreen = Awaited<ReturnType<typeof renderMemorySettingsView>>;

async function renderSettledMemorySettingsView(): Promise<MemorySettingsScreen> {
    const screen = await renderMemorySettingsView();
    await flushHookEffects({ cycles: 1 });
    return screen;
}

function findDropdownMenu(
    screen: MemorySettingsScreen,
    predicate: (props: Record<string, unknown>) => boolean,
) {
    return screen.findAllByType('DropdownMenu' as any).find((menu) => predicate(menu.props as Record<string, unknown>));
}

installSettingsViewCommonModuleMocks({
    reactNative: async () => {
        const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
        return createReactNativeWebMock({
            View: 'View',
            AppState: {
                addEventListener: () => ({ remove: () => {} }),
            },
            Platform: {
                OS: 'web',
                select: (opt: any) => opt?.default,
            },
        });
    },
    icons: async () => ({
        Ionicons: 'Ionicons',
    }),
    modal: async () => {
        const { createModalModuleMock } = await import('@/dev/testkit/mocks/modal');
        return createModalModuleMock({
            spies: {
                prompt: modalPrompt,
                confirm: modalConfirm,
            },
        }).module;
    },
    storage: async () => {
        const { createStorageModuleStub } = await import('@/dev/testkit/mocks/storage');
        return createStorageModuleStub({
            storage: account.store,
            getStorage: () => account.store,
            useAllMachines: () => account.store((state) => state.machineListByServerId.srv_1 ?? machinesState),
        });
    },
});

vi.mock('@/components/ui/lists/ItemList', () => ({
    ItemList: (props: any) => React.createElement('ItemList', props, props.children),
}));

vi.mock('@/components/ui/lists/ItemGroup', () => ({
    ItemGroup: (props: any) => React.createElement('ItemGroup', props, props.children),
}));

vi.mock('@/components/ui/lists/Item', () => ({
    Item: (props: any) => React.createElement('Item', props, props.children),
}));

vi.mock('@/components/ui/forms/Switch', () => ({
    Switch: (props: any) => React.createElement('Switch', props),
}));

vi.mock('@/components/ui/forms/dropdown/DropdownMenu', () => ({
    DropdownMenu: (props: any) =>
        React.createElement('DropdownMenu', {
            ...props,
            testID: props.testID ?? props.itemTrigger?.itemProps?.testID,
        }),
}));

vi.mock('@/sync/domains/server/serverRuntime', () => ({
    getActiveServerSnapshot: () => ({ serverId: 'srv_1', generation: 1 }),
}));

vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', () => ({
    machineRpcWithServerScope: machineRpcSpy,
}));

vi.mock('@/hooks/server/useFeatureEnabled', () => ({
    useFeatureEnabled: () => true,
}));

beforeEach(() => { account = installMemoryAccountBoundaryMocks(); });

afterEach(() => {
    machineRpcSpy.mockReset();
    modalPrompt.mockReset();
    modalConfirm.mockReset();
    vi.resetModules();
});

describe('MemorySettingsView', () => {
    it('loads current roots after first account consent before enabling any machine edits', async () => {
        account.state.enabled = false;
        account.store.setState({ profile: { ...account.store.getState().profile, memorySearchEnabled: false } });
        const root = { id: 'existing', enabled: true, agentId: 'codex', kind: 'instruction', rootPath: '/synthetic/codex', configRootId: 'Work', project: null };
        installMemoryRpc({ settingsGet: () => ({ v: 1, enabled: false, nativeSources: [root] }), settingsSet: (params) => params.payload, status: () => createReadyMemoryStatus() });
        const screen = await renderSettledMemorySettingsView();
        expect(machineRpcSpy).not.toHaveBeenCalled();
        expect(screen.findByProps({ title: 'memorySearchSettings.enabled.title' }).props.rightElement).toBeNull();
        const consent = screen.findByProps({ title: 'memorySearchSettings.account.enabledTitle' }).props.rightElement;
        await act(async () => { await consent.props.onValueChange(true); });
        await flushHookEffects();
        const capture = screen.findByProps({ title: 'memorySearchSettings.enabled.title' }).props.rightElement;
        expect(capture).toBeTruthy();
        await act(async () => { await capture.props.onValueChange(true); });
        expect(machineRpcSpy.mock.calls.find(([params]) => params.method === 'daemon.memory.settings.set')?.[0].payload.nativeSources).toEqual([root]);
    });

    it('blocks edits until the selected machine loads and ignores another target late response', async () => {
        let resolveA: ((value: unknown) => void) | undefined;
        let resolveB: ((value: unknown) => void) | undefined;
        const root = (id: string) => ({ id, enabled: true, agentId: 'codex', kind: 'instruction', rootPath: '/synthetic/' + id, configRootId: id, project: null });
        installMemoryRpc({ settingsGet: (params) => new Promise((resolve) => { if (params.machineId === 'm1') resolveA = resolve; else resolveB = resolve; }), settingsSet: (params) => params.payload, status: () => createReadyMemoryStatus() });
        const screen = await renderSettledMemorySettingsView();
        const menu = findDropdownMenu(screen, (props) => props.selectedId === 'm1');
        await act(async () => { menu!.props.onSelect('m2'); });
        expect(screen.findByProps({ title: 'memorySearchSettings.enabled.title' }).props.rightElement).toBeNull();
        await act(async () => { resolveB?.({ v: 1, enabled: false, nativeSources: [root('B')] }); });
        await act(async () => { resolveA?.({ v: 1, enabled: true, nativeSources: [root('A')] }); });
        const capture = screen.findByProps({ title: 'memorySearchSettings.enabled.title' }).props.rightElement;
        await act(async () => { await capture.props.onValueChange(true); });
        expect(machineRpcSpy.mock.calls.find(([params]) => params.method === 'daemon.memory.settings.set')?.[0]).toMatchObject({ machineId: 'm2', payload: { nativeSources: [root('B')] } });
    });
    it('changes account use independently of machine capture and hides member collection controls', async () => {
        account.state.enabled = false;
        account.state.role = 'member';
        // The member's transport serves only the public status, not raw settings.
        installMemoryRpc({ status: () => createReadyMemoryStatus({ tier1DbPath: null }) });
        const screen = await renderSettledMemorySettingsView();
        const consent = screen.findByProps({ title: 'memorySearchSettings.account.enabledTitle' }).props.rightElement;
        expect(consent).toBeTruthy();
        await act(async () => { await consent.props.onValueChange(true); });
        expect(account.state.enabled).toBe(true);
        expect(screen.findByProps({ title: 'memorySearchSettings.status.title' }).props.subtitle).toBe('memorySearchSettings.status.readyLight');
        expect(screen.findByTestId('memory-settings-retry')).toBeNull();
        const capture = screen.findByProps({ title: 'memorySearchSettings.enabled.title' });
        expect(capture.props.rightElement).toBeNull();
        expect(screen.findByTestId('memory-settings-summarizer-model')).toBeNull();
    });

    it('does not commit previous machine settings or status when its grant is removed', async () => {
        installMemoryRpc({
            settingsGet: ({ machineId }) => machineId === 'm1' ? { v: 1, enabled: true } : new Promise(() => {}),
            status: ({ machineId }) => machineId === 'm1' ? createReadyMemoryStatus() : new Promise(() => {}),
        });
        const { MemorySettingsView } = await import('./MemorySettingsView');
        let inspectCommit: (() => void) | undefined;
        const screen = await renderScreen(<React.Profiler id="memory-settings" onRender={() => inspectCommit?.()}><MemorySettingsView /></React.Profiler>);
        await flushHookEffects({ cycles: 1 });
        const statusTitle = 'memorySearchSettings.status.title';
        const readyStatus = 'memorySearchSettings.status.readyLight';
        expect(screen.findByTestId('memory-settings-summarizer-model')).toBeTruthy();
        expect(screen.findByProps({ title: statusTitle }).props.subtitle).toBe(readyStatus);

        const committed: Array<{ management: boolean; oldStatus: boolean }> = [];
        inspectCommit = () => { committed.push({
            management: Boolean(screen.findByTestId('memory-settings-summarizer-model')),
            oldStatus: screen.findByProps({ title: statusTitle }).props.subtitle === readyStatus,
        }); };
        const remainingMachine = createMachineFixture({ id: machinesState[1].id });
        await act(async () => { account.store.setState({ machineListByServerId: { srv_1: [remainingMachine] } }); });
        expect(committed.length).toBeGreaterThan(0);
        expect(committed).not.toContainEqual(expect.objectContaining({ management: true }));
        expect(committed).not.toContainEqual(expect.objectContaining({ oldStatus: true }));
    });

    it('adds an explicitly named native source root without enabling collection automatically', async () => {
        installMemoryRpc({ settingsGet: () => ({ v: 1, enabled: false }), settingsSet: (params) => params.payload, status: () => createReadyMemoryStatus() });
        modalPrompt.mockResolvedValueOnce('/synthetic/agent-memory').mockResolvedValueOnce('Work configuration').mockResolvedValueOnce('project-a');
        const screen = await renderSettledMemorySettingsView();
        const add = screen.findByTestId('memory-native-source-add');
        expect(add).toBeTruthy();
        await act(async () => { await add!.props.onPress(); });
        const settings = machineRpcSpy.mock.calls.find(([params]) => params.method === 'daemon.memory.settings.set')?.[0].payload;
        expect(settings?.nativeSources).toEqual([expect.objectContaining({ enabled: false, agentId: 'claude', kind: 'native_memory', rootPath: '/synthetic/agent-memory', configRootId: 'Work configuration', project: 'project-a' })]);
        expect(settings?.deleteOnDisable).toBe(false);
        expect(settings?.enabled).toBe(false);
    });

    it('shows daemon memory status in read-only mode when daemon.memory.settings.get is unavailable', async () => {
        installMemoryRpc({
            settingsGet: () => {
                throw Object.assign(new Error('RPC method not available'), {
                    rpcErrorCode: RPC_ERROR_CODES.METHOD_NOT_AVAILABLE,
                });
            },
            status: () => createReadyMemoryStatus(),
        });

        const screen = await renderSettledMemorySettingsView();
        const enabledItem = screen.findByProps({ title: 'memorySearchSettings.enabled.title' });
        const statusItem = screen.findByProps({ title: 'memorySearchSettings.status.title' });

        expect(enabledItem.props?.rightElement ?? null).toBeNull();
        expect(statusItem.props?.subtitle).toBe('memorySearchSettings.status.readyLight');
    });

    it('clears stale status while loading settings for another machine', async () => {
        let resolveSecondSettings: ((value: any) => void) | null = null;
        installMemoryRpc({
            settingsGet: (params: any) => {
                if (params?.machineId === 'm1') {
                    return Promise.resolve({ v: 1, enabled: true, indexMode: 'hints' });
                }
                if (params?.machineId === 'm2') {
                    return new Promise((resolve) => {
                        resolveSecondSettings = resolve;
                    });
                }
                throw new Error('unexpected rpc');
            },
            status: (params: any) => {
                if (params?.machineId === 'm1') {
                    return Promise.resolve(createReadyMemoryStatus());
                }
                if (params?.machineId === 'm2') {
                    return Promise.resolve(null);
                }
                throw new Error('unexpected rpc');
            },
        });

        const screen = await renderSettledMemorySettingsView();
        const menu = findDropdownMenu(screen, (props) => props.selectedId === 'm1');
        expect(menu).toBeTruthy();

        await act(async () => {
            menu!.props.onSelect?.('m2');
        });

        const statusItem = screen.findByProps({ title: 'memorySearchSettings.status.title' });
        expect(statusItem.props?.subtitle).toBe('common.loading');

        await act(async () => {
            resolveSecondSettings?.({ v: 1, enabled: false, indexMode: 'hints' });
        });
    });

    it('falls back to read-only mode when daemon.memory.settings.set becomes unavailable', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: false, indexMode: 'hints', backfillPolicy: 'new_only' }),
            status: () => createReadyMemoryStatus(),
            settingsSet: () => {
                throw Object.assign(new Error('RPC method not available'), {
                    rpcErrorCode: RPC_ERROR_CODES.METHOD_NOT_AVAILABLE,
                });
            },
        });

        const screen = await renderSettledMemorySettingsView();
        const backfillMenu = findDropdownMenu(
            screen,
            (props) => Array.isArray(props.items) && props.items.some((item: any) => item.id === 'all_history'),
        );
        expect(backfillMenu).toBeTruthy();

        await act(async () => {
            backfillMenu!.props.onSelect?.('all_history');
        });

        const enabledItem = screen.findByProps({ title: 'memorySearchSettings.enabled.title' });
        expect(enabledItem.props?.rightElement ?? null).toBeNull();
    });

    it('writes backfillPolicy changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: false, indexMode: 'hints', backfillPolicy: 'new_only' }),
            settingsSet: (params: any) => params.payload,
        });

        const screen = await renderSettledMemorySettingsView();
        const backfillMenu = findDropdownMenu(
            screen,
            (props) => Array.isArray(props.items) && props.items.some((item: any) => item.id === 'all_history'),
        );
        expect(backfillMenu).toBeTruthy();

        await act(async () => {
            backfillMenu!.props.onSelect?.('all_history');
        });

        expect(machineRpcSpy).toHaveBeenCalledWith(expect.objectContaining({
            method: 'daemon.memory.settings.set',
        }));
        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.backfillPolicy).toBe('all_history');
    });

    it('writes hints.summarizerBackendId changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'hints' }),
            settingsSet: (params: any) => params.payload,
        });
        modalPrompt.mockResolvedValue('codex');

        const screen = await renderSettledMemorySettingsView();
        const backendItem = screen.findByTestId('memory-settings-summarizer-backend');
        expect(backendItem).toBeTruthy();
        if (!backendItem) {
            return;
        }

        await act(async () => {
            await backendItem.props.onPress?.();
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.hints?.summarizerBackendId).toBe('codex');
    });

    it('writes hints.summarizerPermissionMode changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'hints' }),
            settingsSet: (params: any) => params.payload,
        });

        const screen = await renderSettledMemorySettingsView();
        const permissionMenu = findDropdownMenu(
            screen,
            (props) => Array.isArray(props.items) && props.items.some((item: any) => item.id === 'read_only'),
        );
        expect(permissionMenu).toBeTruthy();

        await act(async () => {
            permissionMenu!.props.onSelect?.('read_only');
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.hints?.summarizerPermissionMode).toBe('read_only');
    });

    it('clears only through the separately confirmed index action', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'hints', deleteOnDisable: true }),
            settingsSet: (params: any) => params.payload,
            status: () => createReadyMemoryStatus(),
        });
        const original = machineRpcSpy.getMockImplementation()!;
        machineRpcSpy.mockImplementation((params) => params.method === 'daemon.memory.clearIndex' ? { ok: true } : original(params));
        const screen = await renderSettledMemorySettingsView();
        expect(screen.findByTestId('memory-settings-delete-on-disable-item')).toBeNull();
        const clear = screen.findByTestId('memory-settings-clear-index');
        expect(clear).toBeTruthy();
        modalConfirm.mockResolvedValueOnce(false);
        await act(async () => { await clear!.props.onPress(); });
        expect(machineRpcSpy.mock.calls.some(([params]) => params.method === 'daemon.memory.clearIndex')).toBe(false);
        modalConfirm.mockResolvedValueOnce(true);
        await act(async () => { await clear!.props.onPress(); });
        expect(machineRpcSpy.mock.calls.filter(([params]) => params.method === 'daemon.memory.clearIndex').map(([params]) => params.payload)).toEqual([{}]);
        expect(machineRpcSpy.mock.calls.some(([params]) => params.method === 'daemon.memory.settings.set')).toBe(false);
    });

    it('writes embeddings preset changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
                embeddings: {
                    mode: 'preset',
                    presetId: 'balanced',
                    custom: null,
                    blend: { ftsWeight: 0.7, embeddingWeight: 0.3 },
                },
            }),
            settingsSet: (params: any) => params.payload,
        });

        const screen = await renderSettledMemorySettingsView();
        const embeddingsModeDropdown = screen.findByTestId('memory-settings-embeddings-mode');
        expect(embeddingsModeDropdown).toBeTruthy();
        if (!embeddingsModeDropdown) {
            return;
        }

        await act(async () => {
            embeddingsModeDropdown.props.onSelect?.('preset:long_context');
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.embeddings?.mode).toBe('preset');
        expect(call?.[0]?.payload?.embeddings?.presetId).toBe('long_context');
    });

    it('writes custom remote embeddings api keys as secret containers', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
                embeddings: {
                    mode: 'custom',
                    presetId: 'balanced',
                    custom: {
                        kind: 'openai_compatible',
                        baseUrl: 'https://example.test/v1',
                        apiKey: null,
                        model: 'text-embedding-3-small',
                        dimensions: 256,
                    },
                    blend: { ftsWeight: 0.7, embeddingWeight: 0.3 },
                },
            }),
            settingsSet: (params: any) => params.payload,
        });
        modalPrompt.mockResolvedValue('sk-remote-test');

        const screen = await renderSettledMemorySettingsView();
        const apiKeyItem = screen.findByTestId('memory-settings-embeddings-openai-api-key');
        expect(apiKeyItem).toBeTruthy();
        if (!apiKeyItem) {
            return;
        }

        await act(async () => {
            await apiKeyItem.props.onPress?.();
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.embeddings?.custom?.apiKey).toEqual({ _isSecretValue: true, value: 'sk-remote-test' });
    });

    it('writes custom local embeddings model changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
                embeddings: {
                    mode: 'custom',
                    presetId: 'balanced',
                    custom: {
                        kind: 'local_transformers',
                        modelId: 'Xenova/all-MiniLM-L6-v2',
                        queryPrefix: null,
                        documentPrefix: null,
                    },
                    blend: { ftsWeight: 0.7, embeddingWeight: 0.3 },
                },
            }),
            settingsSet: (params: any) => params.payload,
        });
        modalPrompt.mockResolvedValue('Xenova/jina-embeddings-v2-small-en');

        const screen = await renderSettledMemorySettingsView();
        const modelItem = screen.findByTestId('memory-settings-embeddings-local-model');
        expect(modelItem).toBeTruthy();
        if (!modelItem) {
            return;
        }

        await act(async () => {
            await modelItem.props.onPress?.();
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.embeddings?.custom?.modelId).toBe('Xenova/jina-embeddings-v2-small-en');
    });

    it('shows the custom model from authorized settings when public status redacts it', async () => {
        const modelId = '/synthetic/models/private';
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'deep', embeddings: { mode: 'custom', custom: { kind: 'local_transformers', modelId } } }),
            status: () => createReadyMemoryStatus({
                indexMode: 'deep', deepIndexReady: true, embeddingsEnabled: true, embeddingsMode: 'custom',
                embeddingsProviderKind: 'local_transformers', embeddingsModelId: null, embeddingsRuntimeState: 'ready',
            }),
        });
        const screen = await renderSettledMemorySettingsView();
        expect(screen.findByProps({ title: 'memorySearchSettings.status.embeddingsModelTitle' }).props.subtitle).toBe(modelId);
        expect(screen.findByTestId('memory-settings-embeddings-local-model')).toBeTruthy();
    });

    it('shows embeddings runtime status and active model details from daemon status', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
            }),
            status: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
                hintsIndexReady: true,
                deepIndexReady: true,
                activeIndexReady: true,
                embeddingsEnabled: true,
                embeddingsMode: 'preset',
                embeddingsPresetId: 'long_context',
                embeddingsProviderKind: 'local_transformers',
                embeddingsModelId: 'Xenova/jina-embeddings-v2-small-en',
                embeddingsRuntimeState: 'ready',
                embeddingsUsingFallback: false,
                tier1DbPath: '/tmp/memory.sqlite',
                deepDbPath: '/tmp/deep.sqlite',
                tier1DbBytes: 1024,
                deepDbBytes: 2048,
            }),
        });

        const screen = await renderSettledMemorySettingsView();
        const embeddingsStatusItem = screen.findByProps({ title: 'memorySearchSettings.status.embeddingsTitle' });
        const embeddingsModelItem = screen.findByProps({ title: 'memorySearchSettings.status.embeddingsModelTitle' });

        expect(embeddingsStatusItem.props?.subtitle).toBe('memorySearchSettings.status.embeddingsReady');
        expect(embeddingsModelItem.props?.subtitle).toBe('Xenova/jina-embeddings-v2-small-en');
    });

    it('shows embeddings fallback status when daemon is using text-only fallback', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
            }),
            status: () => ({
                v: 1,
                enabled: true,
                indexMode: 'deep',
                hintsIndexReady: true,
                deepIndexReady: true,
                activeIndexReady: true,
                embeddingsEnabled: true,
                embeddingsMode: 'custom',
                embeddingsPresetId: null,
                embeddingsProviderKind: 'openai_compatible',
                embeddingsModelId: 'text-embedding-3-small',
                embeddingsRuntimeState: 'error',
                embeddingsUsingFallback: true,
                tier1DbPath: '/tmp/memory.sqlite',
                deepDbPath: '/tmp/deep.sqlite',
                tier1DbBytes: 1024,
                deepDbBytes: 2048,
            }),
        });

        const screen = await renderSettledMemorySettingsView();
        const embeddingsStatusItem = screen.findByProps({ title: 'memorySearchSettings.status.embeddingsTitle' });

        expect(embeddingsStatusItem.props?.subtitle).toBe('memorySearchSettings.status.embeddingsFallback');
    });

    it('shows index content and queue status from daemon memory telemetry', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'hints' }),
            status: () => createReadyMemoryStatus({
                activeIndexSearchable: false,
                indexContent: {
                    lightShardCount: 0,
                    lightTermCount: 0,
                    deepChunkCount: 0,
                    deepEmbeddingCount: 0,
                    searchableSessionCount: 0,
                    lastIndexedAtMs: null,
                    latestIndexedMessageAtMs: null,
                },
                queue: {
                    selectedSessionCount: 6,
                    queuedSessionCount: 3,
                    indexingSessionCount: 1,
                    indexedSessionCount: 1,
                    emptySessionCount: 1,
                    failedSessionCount: 0,
                    waitingSessionCount: 0,
                    oldestQueuedAtMs: 123,
                },
                worker: {
                    state: 'indexing',
                    lastTickAtMs: 456,
                    lastInventoryAtMs: 123,
                    currentSessionId: 'sess_1',
                    currentPhase: 'backfill',
                },
                lastRun: {
                    startedAtMs: 1,
                    finishedAtMs: null,
                    sessionsConsidered: 6,
                    sessionsProcessed: 2,
                    rawRowsFetched: 40,
                    semanticRowsFound: 3,
                    lightShardsCreated: 0,
                    deepChunksCreated: 0,
                    failures: 0,
                    skipReasons: { no_semantic_rows: 1 },
                },
            }),
        });

        const screen = await renderSettledMemorySettingsView();

        expect(screen.findByProps({ title: 'memorySearchSettings.indexContents.title' })).toBeTruthy();
        expect(screen.findByProps({ title: 'memorySearchSettings.queue.title' })).toBeTruthy();
        expect(screen.findByProps({ title: 'memorySearchSettings.lastRun.title' })).toBeTruthy();
        expect(screen.findByProps({ title: 'memorySearchSettings.status.title' }).props?.subtitle)
            .toBe('memorySearchSettings.status.indexing');
    });

    it('writes coverage policy changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'hints',
                coveragePolicy: { type: 'latest_messages', maxSemanticMessagesPerSession: 250 },
            }),
            settingsSet: (params: any) => params.payload,
        });

        const screen = await renderSettledMemorySettingsView();
        const coverageMenu = findDropdownMenu(
            screen,
            (props) => Array.isArray(props.items) && props.items.some((item: any) => item.id === 'since_enabled'),
        );
        expect(coverageMenu).toBeTruthy();

        await act(async () => {
            coverageMenu!.props.onSelect?.('full');
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.coveragePolicy).toEqual({ type: 'full' });
    });

    it('writes content policy toggle changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({
                v: 1,
                enabled: true,
                indexMode: 'hints',
                contentPolicy: {
                    includeUserMessages: true,
                    includeAssistantMessages: true,
                    includeReasoning: false,
                    includeToolSummaries: false,
                    includeToolOutputs: false,
                },
            }),
            settingsSet: (params: any) => params.payload,
        });

        const screen = await renderSettledMemorySettingsView();
        const reasoningItem = screen.findByTestId('memory-settings-content-reasoning-item');
        expect(reasoningItem).toBeTruthy();
        const toggle = reasoningItem?.props?.rightElement;
        expect(toggle?.props?.testID).toBe('memory-settings-content-reasoning');

        await act(async () => {
            toggle.props.onValueChange?.(true);
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.contentPolicy?.includeReasoning).toBe(true);
    });

    it('writes budgets.maxDiskMbLight changes via daemon.memory.settings.set', async () => {
        installMemoryRpc({
            settingsGet: () => ({ v: 1, enabled: true, indexMode: 'hints', budgets: { maxDiskMbLight: 250 } }),
            settingsSet: (params: any) => params.payload,
        });
        modalPrompt.mockResolvedValue('123');

        const screen = await renderSettledMemorySettingsView();
        const budgetItem = screen.findByTestId('memory-settings-budget-light');
        expect(budgetItem).toBeTruthy();
        if (!budgetItem) {
            return;
        }

        await act(async () => {
            await budgetItem.props.onPress?.();
        });

        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.settings.set');
        expect(call?.[0]?.payload?.budgets?.maxDiskMbLight).toBe(123);
    });
});
