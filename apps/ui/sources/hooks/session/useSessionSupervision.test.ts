import { RPC_ERROR_CODES, RPC_ERROR_MESSAGES } from '@happier-dev/protocol/rpc';
import { createRpcCallError } from '@/sync/runtime/rpcErrors';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { SESSION_SUPERVISION_RPC_METHODS } from '@happier-dev/protocol/socketRpc';
import { createDeferred, createMachineFixture, createSessionFixture, renderHook } from '@/dev/testkit';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { installServerScopedSessionRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { buildServerFeaturesResponse } from '../server/serverFeaturesTestUtils';
import { flushHookEffects } from '../server/serverFeatureHookHarness.testHelpers';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedSessionRpc', async (original) =>
    installServerScopedSessionRpcModuleMock({ sessionRpcWithServerScope: rpc })(original));
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); rpc.mockReset(); });

it.each(['ack', 'error'])('releases the switch and reconciles with the target after reconnect during a write (%s)', async outcome => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { apiSocket } = await import('@/sync/api/session/apiSocket');
    const { useSessionSupervision } = await import('./useSessionSupervision');
    const { storage } = await import('@/sync/domains/state/storage');
    const previous = storage.getState();
    storage.setState({ socketStatus: 'connected', machines: { host: createMachineFixture({ id: 'host', active: outcome === 'ack' }) },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'host' } } });
    const reconnect = vi.spyOn(apiSocket, 'onReconnected');
    const initial = { supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime', processingRequestIds: [] };
    const disabled = { ...initial, enabled: false, supervisorSessionId: null, supervisorRuntimeId: null };
    let applied = false;
    const ack = createDeferred<typeof disabled>();
    rpc.mockImplementation(({ method }) => method === SESSION_SUPERVISION_RPC_METHODS.SET ? ack.promise : Promise.resolve(applied ? disabled : initial));
    const hook = await renderHook(() => useSessionSupervision({ sessionId: 'target' }));
    try {
        await flushHookEffects();
        expect(hook.getCurrent().error).toBeNull();
        expect(hook.getCurrent().state?.enabled).toBe(true);
        let write: Promise<void> | undefined;
        await act(async () => { write = hook.getCurrent().setEnabled(false); });
        expect(hook.getCurrent().pending).toBe(true);
        await act(async () => { reconnect.mock.calls.at(-1)![0](); });
        expect(hook.getCurrent().pending).toBe(true);
        await act(async () => {
            applied = true;
            if (outcome === 'ack') {
                ack.resolve(disabled);
                await write;
            } else {
                ack.reject(new Error('lost response'));
                await expect(write).rejects.toThrow('lost response');
            }
        });
        await flushHookEffects();
        expect(hook.getCurrent().pending).toBe(false);
        expect(hook.getCurrent().state?.enabled).toBe(false);
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it.each([
    [createRpcCallError({ error: 'missing', errorCode: RPC_ERROR_CODES.METHOD_NOT_AVAILABLE }), true],
    [new Error(RPC_ERROR_MESSAGES.METHOD_NOT_AVAILABLE), true],
    [createRpcCallError({ error: RPC_ERROR_MESSAGES.METHOD_NOT_AVAILABLE, errorCode: RPC_ERROR_CODES.FORBIDDEN }), false],
    [new Error('lost connection'), false],
] as const)('distinguishes a missing session handler from a real RPC failure: %s', async (failure, missing) => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { useSessionSupervision } = await import('./useSessionSupervision');
    const { storage } = await import('@/sync/domains/state/storage');
    const previous = storage.getState();
    storage.setState({ socketStatus: 'connected' });
    rpc.mockRejectedValue(failure);
    const hook = await renderHook(() => useSessionSupervision({ sessionId: 'legacy' }));
    try {
        await flushHookEffects();
        expect(hook.getCurrent().missingMethod).toBe(missing);
        expect(hook.getCurrent().error).toBe(missing ? null : failure);
        expect(hook.getCurrent().state).toBeNull();
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it('invalidates an outstanding confirmation when its card is unmounted', async () => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { useSessionSupervision } = await import('./useSessionSupervision');
    const { storage } = await import('@/sync/domains/state/storage');
    const previous = storage.getState();
    storage.setState({ socketStatus: 'connected' });
    rpc.mockResolvedValue({ supported: true, enabled: false, supervisorSessionId: null, supervisorRuntimeId: null, processingRequestIds: [] });
    const hook = await renderHook(() => useSessionSupervision({ sessionId: 'target' }));
    try {
        await flushHookEffects();
        const confirm = hook.getCurrent().setEnabled;
        await hook.unmount();
        await expect(confirm(false)).rejects.toThrow();
        expect(rpc.mock.calls.some(([params]) => params.method === SESSION_SUPERVISION_RPC_METHODS.SET)).toBe(false);
    } finally {
        storage.setState(previous, true);
    }
});

it.each(['card', 'workbench'] as const)('retains negotiated isolation across presence updates (%s)', async source => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { useSessionSupervision } = await import('./useSessionSupervision');
    const { storage } = await import('@/sync/domains/state/storage');
    const previous = storage.getState();
    const state = { supported: false, enabled: false, supervisorSessionId: null, supervisorRuntimeId: null, processingRequestIds: [], unavailableReason: 'untrusted_launch_settings' as const };
    const target = createSessionFixture({ id: 'target', agentState: { supervision: state } });
    storage.setState({ socketStatus: 'connected', sessions: { target } });
    const negotiated = createDeferred<void>();
    rpc.mockImplementation(async ({ method, payload }) => {
        if (method === SESSION_SUPERVISION_RPC_METHODS.GET) {
            await negotiated.promise;
            return payload.includeIsolation ? { ...state, isolation: 'available' } : state;
        }
        expect(payload).toEqual({ prepareIsolation: true });
        return { ...state, isolation: 'pending' };
    });
    const hook = await renderHook(() => useSessionSupervision({ sessionId: 'target' }));
    try {
        await flushHookEffects();
        // A recycled card has a projection without negotiated fields, not evidence of an old CLI.
        expect(hook.getCurrent().state).toBeNull();
        await act(async () => { negotiated.resolve(); });
        await flushHookEffects();
        expect(hook.getCurrent().state?.isolation).toBe('available');
        const { setSessionSupervision } = await import('@/sync/api/session/supervisionApi');
        const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
        // Bulk preparation is issued outside the mounted card's hook. Its switch must reflect the ACK.
        await act(async () => {
            if (source === 'card') await hook.getCurrent().setEnabled('prepare');
            else await setSessionSupervision({ sessionId: target.id, machineId: null,
                serverId: getActiveServerSnapshot().serverId, enabled: 'prepare', isCurrent: () => true });
        });
        await act(async () => { storage.setState({ sessions: { target: { ...target, agentState: { supervision: { ...state } } } } }); });
        expect(hook.getCurrent().state).toMatchObject({ isolation: 'pending', enabled: false, supported: false });
    } finally { await hook.unmount(); storage.setState(previous, true); }
});
