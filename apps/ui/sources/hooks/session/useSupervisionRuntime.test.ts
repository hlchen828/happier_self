import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { createDeferred, createMachineFixture, renderHook } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { buildServerFeaturesResponse } from '../server/serverFeaturesTestUtils';
import { flushHookEffects } from '../server/serverFeatureHookHarness.testHelpers';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async (original) =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: rpc })(original));
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); rpc.mockReset(); });

it('combines decision pages for one revision only and stops on a scope change', async () => {
    const { fetchSupervisionRuntime } = await import('@/sync/api/session/supervisionApi');
    const params = { serverId: 'server', machineId: 'host', isCurrent: () => true, details: true };
    const state = { state: 'running', runtimeId: 'runtime', sessionId: 'session', decisionRevision: 'rev' };
    const row = { id: 'one', sessionId: 's', machineId: 'm', project: null, at: 1, action: 'session.message.send',
        outcome: 'suggested', summary: 'select', reason: 'reuse', ruleIds: [] };
    const first = { ...state, decisions: [row], nextDecisionCursor: 1 };
    const last = { ...state, decisions: [{ ...row, id: 'two' }] };
    rpc.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    expect((await fetchSupervisionRuntime(params)).decisions?.map(d => d.id)).toEqual(['one', 'two']);
    expect(rpc.mock.calls[1]?.[0].payload).toEqual({ details: true, decisionRevision: 'rev', decisionCursor: 1 });
    rpc.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...last, decisionRevision: 'changed' });
    await expect(fetchSupervisionRuntime(params)).rejects.toThrow();
    rpc.mockResolvedValueOnce(first);
    await expect(fetchSupervisionRuntime({ ...params, isCurrent: () => false })).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(5);
});

it('requests private decisions only for the focused editor and keeps them until the revision changes', async () => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const summary = { state: 'running', sessionId: 'supervisor', runtimeId: 'runtime', decisionRevision: '1' };
    const machines = () => ({ host: createMachineFixture({ id: 'host', active: true, daemonState: { supervision: { ...summary } } }) });
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: machines(),
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'host' } } });
    rpc.mockImplementation(({ payload }) => Promise.resolve(payload.details ? { ...summary, decisions: [],
        rulesProposal: { baseRules: '', rules: `proposal ${summary.decisionRevision}` } } : { ...summary }));
    const workbench = await renderHook(() => useSupervisionRuntime());
    const editor = await renderHook(() => useSupervisionRuntime({ details: true }));
    let authorizedAfterLeaving = false;
    try {
        await flushHookEffects();
        expect(rpc.mock.calls.map(([request]) => request.payload)).toEqual([{ includeFailureReason: true }, { includeFailureReason: true, details: true, includeInspection: true }]);
        expect(workbench.getCurrent().state?.rulesProposal).toBeUndefined();
        expect(editor.getCurrent().state?.rulesProposal?.rules).toBe('proposal 1');
        await act(async () => { storage.setState({ machines: machines() }); });
        expect(editor.getCurrent().state?.rulesProposal?.rules).toBe('proposal 1');
        expect(rpc).toHaveBeenCalledTimes(2);
        summary.decisionRevision = '2';
        await act(async () => { storage.setState({ machines: machines() }); });
        await flushHookEffects();
        expect(rpc.mock.calls.map(([request]) => request.payload.details)).toEqual([undefined, true, true]);
        expect(editor.getCurrent().state?.rulesProposal?.rules).toBe('proposal 2');
        summary.state = 'stopped';
        await act(async () => { storage.setState({ machines: machines() }); });
        expect(editor.getCurrent().state?.rulesProposal).toBeUndefined();
    } finally {
        const stillAuthorized = editor.getCurrent().isCurrent;
        await editor.unmount();
        authorizedAfterLeaving = stillAuthorized();
        await workbench.unmount();
        storage.setState(previous, true);
    }
    expect(authorizedAfterLeaving).toBe(false);
});

it('reports a missing daemon method separately from a disconnected relay or offline machine', async () => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const host = createMachineFixture({ id: 'host', active: true });
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'host' } } });
    rpc.mockRejectedValue(new Error('RPC method not available'));
    const hook = await renderHook(() => useSupervisionRuntime());
    try {
        await flushHookEffects();
        expect(hook.getCurrent().issue).toBe('remoteAccess.machineCli');
        await act(async () => storage.setState({ machines: { host: { ...host, active: false } } }));
        expect(hook.getCurrent().issue).toBe('remoteAccess.offline');
        await act(async () => storage.setState({ socketStatus: 'disconnected' }));
        expect(hook.getCurrent().issue).toBe('remoteAccess.connection');
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it.each([false, true])('gets failure guidance from scoped status once per transition and ignores stale replies (details: %s)', async details => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const host = createMachineFixture({ id: 'host', active: true, managed: true, managedAccessStatus: 'ready' });
    const stopped = { state: 'stopped', sessionId: null, runtimeId: null };
    const failed = { ...stopped, state: 'failed' };
    const publish = async (supervision: typeof stopped) => {
        await act(async () => storage.setState({ machines: { host: { ...host, daemonState: { supervision } } } }));
        await flushHookEffects();
    };
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'host' } } });
    const delayed = createDeferred<unknown>();
    rpc.mockResolvedValueOnce(stopped).mockResolvedValueOnce({ ...failed, failureReason: 'authentication_failed' })
        .mockImplementationOnce(() => delayed.promise);
    const hook = await renderHook(() => useSupervisionRuntime({ details }));
    try {
        await flushHookEffects();
        expect(hook.getCurrent().canRestart).toBe(true);
        const untrusted = { ...failed, failureReason: 'billing_error' };
        await publish(untrusted);
        expect(hook.getCurrent().state?.failureReason).toBe('authentication_failed');
        expect(hook.getCurrent().failureHintKey).toBe('supervision.failure.authentication_failed');
        expect(hook.getCurrent().canRestart).toBe(true);
        await publish({ ...failed });
        const payload = details ? { includeFailureReason: true, details: true, includeInspection: true } : { includeFailureReason: true };
        expect(rpc.mock.calls.map(([request]) => request.payload)).toEqual([payload, payload]);
        await publish({ ...stopped, state: 'starting' });
        await publish(untrusted);
        expect(hook.getCurrent().pending).toBe(true);
        expect(hook.getCurrent().state?.failureReason).toBeUndefined();
        expect(hook.getCurrent().canRestart).toBe(false);
        await publish({ ...stopped, state: 'starting' });
        await act(async () => delayed.resolve({ ...failed, failureReason: 'rate_limit' }));
        expect(hook.getCurrent().status).toBe('starting');
        expect(hook.getCurrent().failureHintKey).toBeNull();
        rpc.mockResolvedValueOnce(failed);
        await publish(failed);
        expect(hook.getCurrent().status).toBe('failed');
        expect(hook.getCurrent().failureHintKey).toBe('supervision.failure.unknown');
        expect(hook.getCurrent().canRestart).toBe(false);
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it('clears the private failure on account changes and never authorizes a restart from public presence alone', async () => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const failed = { state: 'failed', sessionId: null, runtimeId: null, failureReason: 'profile_unavailable' };
    const host = createMachineFixture({ id: 'host', active: true, managed: true, managedAccessStatus: 'ready', daemonState: { supervision: failed } });
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'host' } } });
    const delayed = createDeferred<unknown>();
    rpc.mockResolvedValueOnce(failed).mockImplementationOnce(() => delayed.promise);
    const hook = await renderHook(() => useSupervisionRuntime({ details: true }));
    try {
        await flushHookEffects();
        expect(hook.getCurrent().state?.failureReason).toBe('profile_unavailable');
        await act(async () => storage.setState({ profile: { ...previous.profile, id: 'other' },
            profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'other' } }));
        expect(hook.getCurrent().state?.failureReason).toBeUndefined();
        expect(hook.getCurrent().canRestart).toBe(false);
        await act(async () => storage.setState({ machines: { host: { ...host, managedAccessStatus: 'pending' } } }));
        await act(async () => delayed.resolve(failed));
        expect(hook.getCurrent().issue).toBe('remoteAccess.pending');
        expect(hook.getCurrent().failureHintKey).toBeNull();
        expect(hook.getCurrent().canRestart).toBe(false);
        expect(rpc).toHaveBeenCalledTimes(2);
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it('does not enable another controller’s chat from a managed machine presence update', async () => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const host = createMachineFixture({ id: 'host', active: true, managed: true, managedAccessStatus: 'ready' });
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'host' } } });
    rpc.mockResolvedValueOnce({ state: 'stopped', sessionId: null, runtimeId: null }).mockImplementation(() => new Promise(() => {}));
    const hook = await renderHook(() => useSupervisionRuntime({ details: true }));
    try {
        await flushHookEffects();
        await act(async () => storage.setState({ machines: { host: { ...host, daemonState: {
            supervision: { state: 'running', sessionId: 'other', runtimeId: 'private' },
        } } } }));
        expect(hook.getCurrent().state?.sessionId).not.toBe('other');
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});

it.each([false, true])('recovers private managed status on running and stopped transitions and invalidates a revoked host (details: %s)', async details => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { useSupervisionRuntime } = await import('./useSupervisionRuntime');
    const previous = storage.getState();
    const host = createMachineFixture({ id: 'host', active: true, managed: true, managedAccessStatus: 'ready' });
    const stopped = { state: 'stopped', sessionId: null, runtimeId: null };
    const running = { state: 'running', sessionId: 'mine', runtimeId: 'private' };
    const publish = async (state: string, decisionRevision?: string) => {
        await act(async () => storage.setState({ machines: { host: { ...host, daemonState: { supervision: { ...stopped, state, decisionRevision } } } } }));
        await flushHookEffects();
    };
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'host' } } });
    const inspectionRequestId = 'ac87b7c5-0aa1-4478-9cc3-76613b527d0d';
    rpc.mockResolvedValueOnce(stopped).mockResolvedValueOnce(running)
        .mockResolvedValueOnce({ ...running, runtimeId: 'replacement', ...(details ? { inspectionRequestId } : {}) })
        .mockResolvedValueOnce(stopped);
    const hook = await renderHook(() => useSupervisionRuntime({ details }));
    try {
        await flushHookEffects();
        await publish('starting');
        await publish('running', 'revision-1');
        expect(hook.getCurrent().state).toMatchObject(running);
        await publish('running', 'revision-1');
        expect(rpc).toHaveBeenCalledTimes(2);
        await publish('running', 'revision-2');
        expect(hook.getCurrent().state?.runtimeId).toBe('replacement');
        expect(hook.getCurrent().state?.inspectionRequestId).toBe(details ? inspectionRequestId : undefined);
        await publish('stopped');
        expect(hook.getCurrent().canRestart).toBe(true);
        await act(async () => storage.setState({ machines: { host: { ...storage.getState().machines.host, revokedAt: 1 } } }));
        expect(hook.getCurrent().state).toBeNull();
        expect(hook.getCurrent().canRestart).toBe(false);
        expect(rpc).toHaveBeenCalledTimes(4);
    } finally {
        await hook.unmount();
        storage.setState(previous, true);
    }
});
