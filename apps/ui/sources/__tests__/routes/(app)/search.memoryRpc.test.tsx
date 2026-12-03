import * as React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMemoryAccountBoundaryMocks } from '@/dev/testkit/harness/memoryAccountHarness';

let account: ReturnType<typeof installMemoryAccountBoundaryMocks>;
beforeEach(() => {
    account ??= installMemoryAccountBoundaryMocks();
    account.state.enabled = true;
    account.store.setState({ profile: { ...account.store.getState().profile, memorySearchEnabled: true }, machineListByServerId: { srv_1: machinesState } });
    for (const machine of machinesState) machine.activeAt = Date.now();
});
import type { Machine } from '@/sync/domains/state/storageTypes';

import {
    flushHookEffects,
    renderScreen,
    standardCleanup,
} from '@/dev/testkit';
import { installSearchRouteCommonModuleMocks } from './searchRouteTestHelpers';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const machineRpcSpy = vi.fn();
const routerPushSpy = vi.fn();
const featureEnabledState: Record<string, boolean> = { 'memory.search': true };
const machinesState = [
    {
        id: 'm1',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: {
            displayName: 'Machine 1',
            host: 'm1',
            platform: 'darwin',
            happyCliVersion: '0.0.0-test',
            happyHomeDir: '/Users/m1/.happier',
            homeDir: '/Users/m1',
        },
        metadataVersion: 0,
        daemonState: null,
        daemonStateVersion: 0,
    },
    {
        id: 'm2',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: {
            displayName: 'Machine 2',
            host: 'm2',
            platform: 'darwin',
            happyCliVersion: '0.0.0-test',
            happyHomeDir: '/Users/m2/.happier',
            homeDir: '/Users/m2',
        },
        metadataVersion: 0,
        daemonState: null,
        daemonStateVersion: 0,
    },
] satisfies Machine[];

installSearchRouteCommonModuleMocks({
    reactNative: async () => {
        const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
        return createReactNativeWebMock({
            View: 'View',
            Text: (props: any) => React.createElement('Text', props, props.children),
            TextInput: (props: any) => React.createElement('TextInput', props),
            Pressable: (props: any) => React.createElement('Pressable', props, props.children),
            Platform: {
                OS: 'web',
                select: (options: any) => (options && 'default' in options ? options.default : undefined),
            },
        });
    },
    router: async () => {
        const { createExpoRouterMock } = await import('@/dev/testkit/mocks/router');
        return createExpoRouterMock({
            router: {
                push: routerPushSpy,
                replace: vi.fn(),
                back: vi.fn(),
                setParams: vi.fn(),
            },
        }).module;
    },
    unistyles: async () => {
        const { createUnistylesMock } = await import('@/dev/testkit/mocks/unistyles');
        return createUnistylesMock({
            theme: {
                colors: {
                    text: '#111',
                    textSecondary: '#666',
                    shadow: { color: '#000', opacity: 0.2 },
                    input: { placeholder: '#999', background: '#fff' },
                    accent: { blue: '#07f' },
                    success: '#0a0',
                },
            },
        });
    },
    text: async () => {
        const { createTextModuleMock } = await import('@/dev/testkit/mocks/text');
        return createTextModuleMock({
            translate: (key: string) => key,
        });
    },
    storage: async (importOriginal) => {
        const { createStorageModuleMock } = await import('@/dev/testkit/mocks/storage');
        return createStorageModuleMock({
            importOriginal,
            overrides: {
                storage: account.store,
                getStorage: () => account.store,
                useAllMachines: () => account.store((state) => state.machineListByServerId.srv_1 ?? machinesState),
            },
        });
    },
});

vi.mock('@/components/ui/forms/dropdown/DropdownMenu', () => ({
    DropdownMenu: (props: any) => React.createElement(
        'DropdownMenu',
        {
            ...props,
            testID: props.testID ?? props.itemTrigger?.itemProps?.testID,
        },
    ),
}));

vi.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
vi.mock('@shopify/flash-list', async () => {
    const { createCapturingFlashListMock } = await import('@/dev/testkit/mocks/flashList');
    return createCapturingFlashListMock({ memoizeItems: true }).module;
});

vi.mock('@/hooks/server/useFeatureEnabled', () => ({
    useFeatureEnabled: (featureId: string) => featureEnabledState[featureId] === true,
}));

vi.mock('@/sync/store/hooks', () => ({
    useAllSessions: () => ([
        { id: 'sess-1', metadata: { title: 'Session One' } },
    ]),
    useLocalSetting: () => null,
}));

vi.mock('@/utils/sessions/sessionUtils', () => ({
    getSessionName: (session: any) => session?.metadata?.title ?? session?.id ?? 'session',
}));

vi.mock('@/sync/domains/server/serverRuntime', () => ({
    getActiveServerSnapshot: () => ({ serverId: 'srv_1', generation: 1 }),
}));

vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', () => ({
    machineRpcWithServerScope: machineRpcSpy,
}));

afterEach(() => {
    machineRpcSpy.mockReset();
    routerPushSpy.mockReset();
    featureEnabledState['memory.search'] = true;
    standardCleanup();
});

function createMemoryStatusResponse(enabled: boolean) {
    return {
        v: 1,
        enabled,
        indexMode: 'hints',
        hintsIndexReady: enabled,
        deepIndexReady: false,
        activeIndexReady: enabled,
        activeIndexSearchable: enabled,
        indexContent: enabled
            ? {
                lightShardCount: 1,
                lightTermCount: 12,
                deepChunkCount: 0,
                deepEmbeddingCount: 0,
                searchableSessionCount: 1,
                lastIndexedAtMs: 1,
                latestIndexedMessageAtMs: 1,
            }
            : undefined,
        embeddingsEnabled: false,
        embeddingsMode: 'disabled',
        embeddingsPresetId: null,
        embeddingsProviderKind: null,
        embeddingsModelId: null,
        embeddingsRuntimeState: enabled ? 'ready' : 'unavailable',
        embeddingsUsingFallback: false,
        tier1DbPath: enabled ? '/tmp/memory.sqlite' : null,
        deepDbPath: null,
        tier1DbBytes: enabled ? 1024 : null,
        deepDbBytes: null,
    };
}

function createEmptyMemoryStatusResponse() {
    return {
        ...createMemoryStatusResponse(true),
        activeIndexReady: true,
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
    };
}

async function renderMemorySearchScreen() {
    const Screen = (await import('@/app/(app)/search')).default;
    return renderScreen(React.createElement(Screen));
}

function findRequiredTestNode(
    screen: Awaited<ReturnType<typeof renderScreen>>,
    testID: string,
) {
    const node = screen.findByTestId(testID);
    expect(node).toBeTruthy();
    if (!node) {
        throw new Error(`Expected ${testID} to exist`);
    }
    return node;
}

async function settleMemorySearchScreen() {
    await flushHookEffects();
}

describe('Memory search screen', () => {
    it('sends machine, kind, agent, project and configuration filters through the existing RPC', async () => {
        machineRpcSpy.mockImplementation(async (params) => params.method === 'daemon.memory.status' ? createMemoryStatusResponse(true) : { v: 1, ok: true, sourceMachineId: params.machineId, hits: [] });
        const screen = await renderMemorySearchScreen();
        await settleMemorySearchScreen();
        await act(async () => { findRequiredTestNode(screen, 'memory-search-machine-trigger').props.onSelect('m2'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-kind-trigger').props.onSelect('instruction'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-agent-trigger').props.onSelect('codex'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-project').props.onChangeText('project-a'); findRequiredTestNode(screen, 'memory-search-config-root').props.onChangeText('work'); findRequiredTestNode(screen, 'memory-search-query').props.onChangeText('synthetic'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-submit').props.onPress(); });
        const calls = machineRpcSpy.mock.calls.filter(([args]) => args.method === 'daemon.memory.search');
        expect(calls).toHaveLength(1);
        expect(calls[0][0]).toMatchObject({ machineId: 'm2', payload: { source: { kinds: ['instruction'], agentIds: ['codex'], projects: ['project-a'], configRootIds: ['work'] } } });
    });

    it('removes a revoked machine detail and ignores its in-flight detail response', async () => {
        const source = { sourceId: 'opaque-revoked', sourceMachineId: 'm1', agentId: 'codex', configRootId: 'work', project: null, kind: 'instruction', relativePath: 'AGENTS.md', contentVersion: 'v1', updatedAtMs: 10 };
        let finishDetail: ((value: unknown) => void) | undefined;
        machineRpcSpy.mockImplementation((params) => {
            if (params.method === 'daemon.memory.status') return Promise.resolve(createMemoryStatusResponse(true));
            if (params.method === 'daemon.memory.getWindow') return new Promise((resolve) => { finishDetail = resolve; });
            return Promise.resolve({ v: 1, ok: true, sourceMachineId: params.machineId, hits: [], nativeHits: params.machineId === 'm1' ? [{ ...source, summary: 'Synthetic private source', score: 1 }] : [] });
        });
        const screen = await renderMemorySearchScreen();
        await settleMemorySearchScreen();
        await act(async () => { findRequiredTestNode(screen, 'memory-search-query').props.onChangeText('synthetic'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-submit').props.onPress(); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-native-m1-opaque-revoked').props.onPress(); });
        expect(screen.findByTestId('memory-search-native-detail')).toBeTruthy();
        await act(async () => { account.store.setState({ machineListByServerId: { srv_1: [machinesState[1]] } }); });
        await act(async () => { finishDetail?.({ v: 1, sourceMachineId: 'm1', snippets: [], citations: [], nativeDocument: { source, content: 'Late revoked text' } }); });
        expect(screen.findAllByTestId('memory-search-native-detail')).toHaveLength(0);
        expect(screen.findAllByTestId('memory-search-native-m1-opaque-revoked')).toHaveLength(0);
    });
    it('does not commit already opened native content after its machine is revoked', async () => {
        const source = { sourceId: 'opaque-ready', sourceMachineId: 'm1', agentId: 'codex', configRootId: 'work', project: null, kind: 'instruction', relativePath: 'AGENTS.md', contentVersion: 'v1', updatedAtMs: 10 };
        machineRpcSpy.mockImplementation(async (params) => {
            if (params.method === 'daemon.memory.status') return createMemoryStatusResponse(true);
            if (params.method === 'daemon.memory.getWindow') return { v: 1, sourceMachineId: 'm1', snippets: [], citations: [], nativeDocument: { source, content: 'Synthetic native content' } };
            return { v: 1, ok: true, sourceMachineId: params.machineId, hits: [], nativeHits: params.machineId === 'm1' ? [{ ...source, summary: 'Synthetic native summary', score: 1 }] : [] };
        });
        const Screen = (await import('@/app/(app)/search')).default;
        let inspectCommit: (() => void) | undefined;
        const screen = await renderScreen(<React.Profiler id="memory-search" onRender={() => inspectCommit?.()}><Screen /></React.Profiler>);
        await settleMemorySearchScreen();
        await act(async () => { findRequiredTestNode(screen, 'memory-search-query').props.onChangeText('synthetic'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-submit').props.onPress(); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-native-m1-opaque-ready').props.onPress(); });
        expect(findRequiredTestNode(screen, 'memory-search-native-content').props.children).toBe('Synthetic native content');

        // A final-tree assertion alone misses the commit before passive effects clear the detail.
        const visibleAtCommit: boolean[] = [];
        inspectCommit = () => { visibleAtCommit.push(Boolean(screen.findByTestId('memory-search-native-content'))); };
        await act(async () => { account.store.setState({ machineListByServerId: { srv_1: [machinesState[1]] } }); });
        expect(visibleAtCommit.length).toBeGreaterThan(0);
        expect(visibleAtCommit).not.toContain(true);
    });

    it('keeps successful native results while another machine is unavailable, reads opaque details, and clears on consent revocation', async () => {
        const source = { sourceId: 'opaque-1', sourceMachineId: 'm1', agentId: 'codex', configRootId: 'work', project: 'project-a', kind: 'instruction', relativePath: 'AGENTS.md', contentVersion: 'v1', updatedAtMs: 10 };
        let finishSlow: ((value: unknown) => void) | undefined;
        machineRpcSpy.mockImplementation((params: { method: string; machineId: string }) => {
            if (params.method === 'daemon.memory.status') return Promise.resolve(createMemoryStatusResponse(true));
            if (params.method === 'daemon.memory.getWindow') return Promise.resolve({ v: 1, sourceMachineId: 'm1', snippets: [], citations: [], nativeDocument: { source, content: 'Synthetic native document' } });
            if (params.method === 'daemon.memory.search' && params.machineId === 'm1') return Promise.resolve({ v: 1, ok: true, sourceMachineId: 'm1', hits: [], nativeHits: [{ ...source, summary: 'Synthetic native summary', score: 0.8 }], nativeCoverage: [{ rootId: 'root-a', status: 'pending', indexedCount: 0 }] });
            if (params.method === 'daemon.memory.search') return new Promise((resolve) => { finishSlow = resolve; });
            throw new Error('unexpected rpc');
        });
        const screen = await renderMemorySearchScreen();
        await settleMemorySearchScreen();
        await act(async () => { findRequiredTestNode(screen, 'memory-search-query').props.onChangeText('synthetic'); });
        await act(async () => { findRequiredTestNode(screen, 'memory-search-submit').props.onPress(); });
        await settleMemorySearchScreen();
        expect(machineRpcSpy.mock.calls.filter(([args]) => args.method === 'daemon.memory.search').map(([args]) => args.machineId)).toEqual(['m1', 'm2']);
        expect(findRequiredTestNode(screen, 'memory-search-coverage-root-a').props.children).toContain('memorySearchSettings.distributed.coverage.pending');
        const hit = findRequiredTestNode(screen, 'memory-search-native-m1-opaque-1');
        await act(async () => { hit.props.onPress(); });
        await settleMemorySearchScreen();
        expect(machineRpcSpy).toHaveBeenCalledWith(expect.objectContaining({ method: 'daemon.memory.getWindow', payload: { sourceId: 'opaque-1', contentVersion: 'v1' } }));
        expect(findRequiredTestNode(screen, 'memory-search-native-content').props.children).toBe('Synthetic native document');
        await act(async () => { account.store.getState().applyProfile({ ...account.store.getState().profile, memorySearchEnabled: false }); });
        await act(async () => { finishSlow?.({ v: 1, ok: true, sourceMachineId: 'm2', hits: [], nativeHits: [{ ...source, sourceMachineId: 'm2', summary: 'Late private result', score: 1 }] }); });
        expect(screen.findAllByTestId('memory-search-native-m1-opaque-1')).toHaveLength(0);
        expect(screen.findAllByTestId('memory-search-native-content')).toHaveLength(0);
        expect(screen.findAllByTestId('memory-search-native-m2-opaque-1')).toHaveLength(0);
    });
    it('loads daemon.memory.status for the selected machine', async () => {
        machineRpcSpy.mockImplementation(async (params: any) => {
            if (params?.method === 'daemon.memory.status') {
                return createMemoryStatusResponse(true);
            }
            throw new Error('unexpected rpc');
        });

        await renderMemorySearchScreen();

        expect(machineRpcSpy).toHaveBeenCalledWith(expect.objectContaining({
            method: 'daemon.memory.status',
        }));
    });

    it('renders an explicit machine selector dropdown', async () => {
        machineRpcSpy.mockImplementation(async (params: any) => {
            if (params?.method === 'daemon.memory.status') {
                return createMemoryStatusResponse(true);
            }
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();

        const menu = findRequiredTestNode(screen, 'memory-search-machine-trigger');
        expect(menu?.props?.itemTrigger?.title).toBe('memorySearchSettings.machine.changeTitle');
    });

    it('clears stale memory status while switching machines', async () => {
        let resolveSecondStatus: ((value: any) => void) | null = null;
        machineRpcSpy.mockImplementation((params: any) => {
            if (params?.method === 'daemon.memory.status' && params?.machineId === 'm1') {
                return Promise.resolve(createMemoryStatusResponse(true));
            }
            if (params?.method === 'daemon.memory.status' && params?.machineId === 'm2') {
                return new Promise((resolve) => {
                    resolveSecondStatus = resolve;
                });
            }
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();

        const menu = findRequiredTestNode(screen, 'memory-search-machine-trigger');
        await act(async () => {
            menu.props.onSelect?.('m2');
        });
        await settleMemorySearchScreen();

        const textsAfterSwitch = screen.findAllByType('Text' as any).map((node) => node.props.children);
        expect(textsAfterSwitch).toContain('common.loading');
        expect(textsAfterSwitch).not.toContain('memorySearchSettings.status.readyLight');

        await act(async () => {
            resolveSecondStatus?.(createMemoryStatusResponse(false));
        });
    });

    it('does not call daemon.memory.search when memory.search is disabled', async () => {
        featureEnabledState['memory.search'] = false;
        machineRpcSpy.mockImplementation(async () => {
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();

        const btns = screen.findAllByTestId('memory-search-submit');
        expect(btns).toHaveLength(0);
        expect(machineRpcSpy).not.toHaveBeenCalled();
    });

    it('calls daemon.memory.search when searching', async () => {
        machineRpcSpy.mockImplementation(async (params: any) => {
            if (params?.method === 'daemon.memory.status') {
                return createMemoryStatusResponse(true);
            }
            if (params?.method === 'daemon.memory.search') {
                return { v: 1, ok: true, sourceMachineId: params.machineId, hits: [] };
            }
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();

        const input = findRequiredTestNode(screen, 'memory-search-query');
        await act(async () => {
            input.props.onChangeText?.('openclaw');
        });

        const btn = findRequiredTestNode(screen, 'memory-search-submit');
        await act(async () => {
            btn.props.onPress?.();
        });
        await settleMemorySearchScreen();

        expect(machineRpcSpy).toHaveBeenCalledWith(expect.objectContaining({
            method: 'daemon.memory.search',
        }));
        const call = machineRpcSpy.mock.calls.find((c) => c?.[0]?.method === 'daemon.memory.search');
        expect(call?.[0]?.payload?.query).toBe('openclaw');
    });

    it('offers an enable CTA when memory is disabled', async () => {
        machineRpcSpy.mockImplementation(async (params: any) => {
            if (params?.method === 'daemon.memory.status') {
                return createMemoryStatusResponse(false);
            }
            if (params?.method === 'daemon.memory.search') {
                return { v: 1, ok: false, errorCode: 'memory_disabled', error: 'memory_disabled' };
            }
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();

        const input = findRequiredTestNode(screen, 'memory-search-query');
        await act(async () => {
            input.props.onChangeText?.('openclaw');
        });

        const btn = findRequiredTestNode(screen, 'memory-search-submit');
        await act(async () => {
            btn.props.onPress?.();
        });

        await settleMemorySearchScreen();

        const enableBtn = findRequiredTestNode(screen, 'memory-search-enable');
        await act(async () => {
            enableBtn.props.onPress?.();
        });

        expect(routerPushSpy).toHaveBeenCalledWith('/settings/memory');
    });

    it('describes enabled empty indexes without offering the enable CTA', async () => {
        machineRpcSpy.mockImplementation(async (params: any) => {
            if (params?.method === 'daemon.memory.status') {
                return createEmptyMemoryStatusResponse();
            }
            throw new Error('unexpected rpc');
        });

        const screen = await renderMemorySearchScreen();
        await settleMemorySearchScreen();

        const texts = screen.findAllByType('Text' as any).map((node) => node.props.children);
        expect(texts).toContain('memorySearchSettings.status.empty');
        const submit = findRequiredTestNode(screen, 'memory-search-submit');
        expect(submit.props.disabled).toBe(true);
        expect(submit.props.accessibilityState).toEqual({ disabled: true });
        expect(screen.findAllByTestId('memory-search-enable')).toHaveLength(0);
    });
});
