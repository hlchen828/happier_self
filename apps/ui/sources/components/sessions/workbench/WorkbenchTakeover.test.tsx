import * as React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import { DAEMON_SUPERVISION_STATUS_RPC_METHOD, SESSION_SUPERVISION_RPC_METHODS } from '@happier-dev/protocol/socketRpc';
import { createDeferred, createMachineFixture, createSessionFixture, renderHook, renderScreen } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock, installServerScopedSessionRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { buildServerFeaturesResponse } from '@/hooks/server/serverFeaturesTestUtils';
import { flushHookEffects } from '@/hooks/server/serverFeatureHookHarness.testHelpers';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import type { Session } from '@/sync/domains/state/storageTypes';

const transport = vi.hoisted(() => ({ machine: vi.fn(), session: vi.fn(), confirm: vi.fn() }));
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async original =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: transport.machine })(original));
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedSessionRpc', async original =>
    installServerScopedSessionRpcModuleMock({ sessionRpcWithServerScope: transport.session })(original));
vi.mock('@/modal', async () => (await import('@/dev/testkit/mocks/modal')).createModalModuleMock({ spies: { confirm: transport.confirm } }).module);
vi.mock('@/text', async () => (await import('@/dev/testkit/mocks/text')).createTextModuleMock({ translate: key => key }));
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});

const machine = createMachineFixture();
const runtime = { state: 'running', sessionId: 'supervisor', runtimeId: 'runtime' };
const ready = { supported: true, enabled: false, supervisorSessionId: null, supervisorRuntimeId: null, processingRequestIds: [] };
const legacy = { ...ready, supported: false, unavailableReason: 'execution_guard_unavailable' };
const granted = { ...ready, enabled: true, supervisorSessionId: runtime.sessionId, supervisorRuntimeId: runtime.runtimeId };
const writes = () => transport.session.mock.calls.map(([call]) => call).filter(call => call.method === SESSION_SUPERVISION_RPC_METHODS.SET);
const checkbox = (id: string) => `session-list-selection-checkbox-${id}`;
let dispose: (() => Promise<void>) | undefined;

beforeEach(() => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    transport.confirm.mockResolvedValue(true);
    transport.machine.mockResolvedValue(runtime);
    transport.session.mockImplementation(async ({ method }) => method === SESSION_SUPERVISION_RPC_METHODS.GET ? ready : granted);
});
afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    vi.unstubAllGlobals();
    for (const mock of Object.values(transport)) mock.mockReset();
});

async function mount(spec: Record<string, Partial<Session>>, inspection: boolean | 'managed' = false) {
    const { WorkbenchInspection } = await import('./WorkbenchInspection');
    const { useSupervisionRuntime } = await import('@/hooks/session/useSupervisionRuntime');
    function Inspector({ items }: { items: readonly SessionWorkbenchRow[] }) {
        return <WorkbenchInspection runtime={useSupervisionRuntime({ details: true })} rows={items} />;
    }
    const { storage } = await import('@/sync/domains/state/storage');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    const { WorkbenchTakeoverProvider, WorkbenchBatchControls, WorkbenchTargetActions } = await import('./WorkbenchTakeover');
    const previous = storage.getState();
    const scope = { serverId: getActiveServerSnapshot().serverId, accountId: 'me' };
    const rows = Object.entries(spec).map(([id, patch]) => {
        const session = createSessionFixture({ id, active: true, owner: scope.accountId, serverId: scope.serverId,
            metadata: { ...createSessionFixture().metadata!, flavor: 'claude', claudeSessionId: `vendor-${id}` }, ...patch });
        return { session, sessionId: id, key: id, serverId: scope.serverId, reviewReason: null, status: inspection && session.active ? 'ready' : 'idle', projectKey: null,
            needsHuman: false, humanWaitAt: null, progressAt: null, pendingPermissions: [], pendingUserActions: [] } satisfies SessionWorkbenchRow;
    });
    storage.setState({ profileScope: scope, profile: { ...previous.profile, id: scope.accountId }, socketStatus: 'connected', settingsVersion: 1,
        sessions: Object.fromEntries(rows.map(row => [row.key, row.session])), machines: { [machine.id]: inspection === 'managed' ? { ...machine, managed: true, managedAccessStatus: 'ready' } : machine },
        settings: { ...previous.settings, supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: machine.id } } });
    const view = (filtered: readonly SessionWorkbenchRow[], displayedIssue?: 'supervision.isolationPending') => <WorkbenchTakeoverProvider scope={scope} rows={filtered}>
        <WorkbenchBatchControls />
        {inspection && <Inspector items={filtered} />}
        {filtered.map(row => <WorkbenchTargetActions key={row.key} row={row} presented displayedIssue={displayedIssue}>
            {(selection, resume) => <>{selection}{resume}</>}
        </WorkbenchTargetActions>)}
    </WorkbenchTakeoverProvider>;
    const screen = await renderScreen(view(rows));
    dispose = async () => { await screen.unmount(); storage.setState(previous, true); };
    await flushHookEffects();
    const press = async (id: string) => { await act(async () => { screen.pressByTestId(id); }); };
    return { screen, storage, press, rows, view };
}

it('resumes only the original session, deduplicates clicks, then negotiates isolation without a prompt or a grant', async () => {
    const { screen, storage, press } = await mount({ dormant: { active: false }, idle: {} });
    const confirmation = createDeferred<boolean>();
    transport.confirm.mockReturnValue(confirmation.promise);
    transport.machine.mockImplementation(async ({ onIssued }) => {
        onIssued?.();
        const { sessions } = storage.getState();
        storage.setState({ sessions: { ...sessions, dormant: { ...sessions.dormant, active: true, resumingAt: null } } });
        return { type: 'success', sessionId: 'dormant' };
    });
    transport.session.mockImplementation(async ({ method }) => ({ ...legacy, unavailableReason: 'untrusted_launch_settings',
        isolation: method === SESSION_SUPERVISION_RPC_METHODS.GET ? 'available' : 'pending' }));
    const resume = 'workbench-resume-prepare-dormant';
    await press(resume);
    await press(resume);
    expect(transport.confirm).toHaveBeenCalledTimes(1);
    expect(transport.confirm.mock.calls[0][1]).toContain('dormant');
    expect(transport.machine).not.toHaveBeenCalled();
    await act(async () => { confirmation.resolve(true); });
    expect(transport.machine.mock.calls.map(([call]) => call)).toMatchObject([{ method: RPC_METHODS.SPAWN_HAPPY_SESSION,
        machineId: machine.id, payload: { type: 'resume-session', sessionId: 'dormant', resume: 'vendor-dormant', directory: '/Users/tester/project' } }]);
    expect(transport.machine.mock.calls[0][0].payload).not.toHaveProperty('initialGoal');
    expect(transport.session.mock.calls.map(([call]) => [call.sessionId, call.payload])).toEqual([
        ['dormant', { includeIsolation: true }], ['dormant', { prepareIsolation: true }],
    ]);
    expect(screen.getTextContent()).toContain('supervision.isolationPending');
});

it('blocks an inactive resume when permission changes while routing the spawn RPC', async () => {
    const { storage, press, screen } = await mount({ original: { active: false } });
    const sent: unknown[] = [];
    transport.machine.mockImplementation(async ({ onIssued, payload }) => {
        const session = storage.getState().sessions.original;
        storage.setState({ sessions: { original: { ...session, canApprovePermissions: false } } });
        onIssued?.();
        sent.push(payload);
        return { type: 'error', errorCode: 'invalid_request', errorMessage: 'forbidden' };
    });
    await press('workbench-resume-prepare-original');
    expect(transport.machine).toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(storage.getState().sessions.original.resumingAt).toBeNull();
    expect(screen.getTextContent()).toContain('remoteAccess.denied');
    expect(transport.session).not.toHaveBeenCalled();
});

it('separates preparation and grants, ignores unselected and legacy targets and reports individual results', async () => {
    const { screen, press } = await mount({ first: {}, old: {}, second: {}, ignored: {}, readOnly: { accessLevel: 'view' } });
    expect(screen.findByTestId(checkbox('readOnly'))).toBeNull();
    for (const id of ['first', 'old', 'second']) await press(checkbox(id));
    expect(transport.session).not.toHaveBeenCalled();
    expect(transport.machine).not.toHaveBeenCalled();
    transport.session.mockImplementation(async ({ sessionId, method }) => {
        if (sessionId === 'old') return legacy;
        if (method === SESSION_SUPERVISION_RPC_METHODS.GET) return ready;
        if (sessionId === 'first') throw new Error('lost ACK');
        return granted;
    });
    await press('workbench-batch-prepare');
    expect(transport.confirm.mock.calls[0][1]).toContain('old');
    expect(writes()).toEqual([]);
    expect(screen.getTextContent()).toContain('sessionWorkbench.prepared');
    expect(screen.getTextContent()).toContain('supervision.sdkRequired');
    await press('workbench-batch-takeover');
    const list = transport.confirm.mock.calls[1][1];
    expect(list).toContain('first');
    expect(list).toContain('second');
    expect(list).not.toContain('old');
    expect(transport.session.mock.calls.some(([call]) => call.sessionId === 'ignored')).toBe(false);
    expect(writes()).toMatchObject(['first', 'second'].map(sessionId => ({ sessionId,
        payload: { enabled: true, supervisorSessionId: runtime.sessionId, supervisorRuntimeId: runtime.runtimeId } })));
    expect(screen.getTextContent()).toContain('sessionWorkbench.grantFailed');
    expect(screen.getTextContent()).toContain('supervision.takeover');
});

it('waits for the original runner to activate, skips an older CLI and never resumes an already-live selection', async () => {
    const { storage, screen, press } = await mount({ original: { active: false }, live: {} });
    transport.machine.mockResolvedValue({ type: 'success', sessionId: 'original' });
    transport.session.mockImplementation(async ({ sessionId }) => sessionId === 'original' ? { ...legacy, unavailableReason: 'untrusted_launch_settings' } : ready);
    await press(checkbox('original'));
    await press(checkbox('live'));
    await press('workbench-batch-prepare');
    expect(storage.getState().sessions.original.resumingAt).toEqual(expect.any(Number));
    expect(transport.session).not.toHaveBeenCalled();
    await act(async () => {
        const { sessions } = storage.getState();
        storage.setState({ sessions: { ...sessions, original: { ...sessions.original, active: true, resumingAt: null } } });
    });
    expect(transport.machine.mock.calls.map(([call]) => call.payload.sessionId)).toEqual(['original']);
    expect(writes()).toEqual([]);
    expect(screen.getTextContent()).toContain('supervision.sessionCli');
    expect(screen.getTextContent()).toContain('sessionWorkbench.prepared');
    await press('workbench-clear-selection');
    expect(screen.findByTestId('workbench-batch-prepare')).toBeNull();
});

it('never wakes archived sessions, supervisor sessions or targets with an unready managed grant', async () => {
    const { screen, storage } = await mount({ archived: { active: false, archivedAt: 1 },
        hidden: { active: false, metadata: { ...createSessionFixture().metadata!, flavor: 'claude', supervisionSessionV1: true } },
        managed: { active: false, owner: 'another', accessLevel: 'admin', canApprovePermissions: true } });
    await act(async () => { storage.setState({ machines: { [machine.id]: { ...machine, managed: true, managedAccessStatus: 'pending' } } }); });
    for (const id of ['archived', 'hidden', 'managed']) expect(screen.findByTestId(`workbench-resume-prepare-${id}`)).toBeNull();
    expect(transport.machine).not.toHaveBeenCalled();
});

it('does not mistake a grant to a different supervisor runtime for current authorization', async () => {
    const { screen, press } = await mount({ target: {} });
    transport.session.mockResolvedValue({ ...granted, supervisorRuntimeId: 'former' });
    await press(checkbox('target'));
    await press('workbench-batch-takeover');
    expect(transport.confirm).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(screen.getTextContent()).toContain('sessionWorkbench.targetChanged');
});

it('distinguishes cancelled inspections from failed checks in card history', async () => {
    const { WorkbenchDecision } = await import('./WorkbenchDecision');
    const history = (reason: string) => <WorkbenchDecision decision={{ id: 'record', sessionId: 'target', machineId: machine.id,
        project: null, at: 100, action: 'workbench.inspect', outcome: 'failed', reason, summary: '', ruleIds: [] }}
        current={false} editable={false} draft={{ current: null }} ignore={() => {}} />;
    const screen = await renderScreen(history('inspection_cancelled'));
    try {
        expect(screen.getTextContent()).toContain('session.agentActivity.status.cancelled');
        expect(screen.getTextContent()).not.toMatch(/supervision.failed|sessionWorkbench.inspectFailed|inspection_cancelled/);
        await act(async () => screen.tree.update(history('inspection_failed')));
        expect(screen.getTextContent()).toContain('sessionWorkbench.inspectFailed');
    } finally {
        await screen.unmount();
    }
});

it('drops obsolete instructions after an isolated SDK becomes ready', async () => {
    const { screen, storage, press, view, rows } = await mount({ target: {} });
    transport.session.mockResolvedValue({ ...legacy, isolation: 'pending' });
    await press(checkbox('target'));
    await press('workbench-batch-prepare');
    expect(screen.getTextContent()).toContain('supervision.isolationPending');
    await act(async () => screen.tree.update(view(rows, 'supervision.isolationPending')));
    expect(screen.getTextContent()).not.toContain('supervision.isolationPending');
    await act(async () => screen.tree.update(view(rows)));
    await act(async () => {
        const { target } = storage.getState().sessions;
        storage.setState({ sessions: { target: { ...target, agentState: { supervision: ready } } } });
    });
    expect(screen.getTextContent()).not.toContain('supervision.isolationPending');
});

it.each(['cancel', 'account', 'host', 'grant', 'guard', 'runtime', 'filter'])('does not grant after %s changes during confirmation', async change => {
    const { screen, press, storage, view } = await mount({ target: {} });
    await press(checkbox('target'));
    const confirmation = createDeferred<boolean>();
    transport.confirm.mockReturnValue(confirmation.promise);
    await press('workbench-batch-takeover');
    expect(transport.confirm).toHaveBeenCalledTimes(1);
    await act(async () => {
        const current = storage.getState();
        if (change === 'account') storage.setState({ profileScope: { ...current.profileScope!, accountId: 'other' } });
        if (change === 'host') storage.setState({ machines: { [machine.id]: { ...machine, revokedAt: 42 } } });
        if (change === 'grant') storage.setState({ sessions: { target: { ...current.sessions.target, canApprovePermissions: false } } });
        if (change === 'guard') transport.session.mockResolvedValue(legacy);
        if (change === 'runtime') transport.machine.mockResolvedValue({ ...runtime, runtimeId: 'new' });
        if (change === 'filter') screen.tree.update(view([]));
    });
    await act(async () => { confirmation.resolve(change !== 'cancel'); });
    expect(writes()).toEqual([]);
    if (change === 'filter') expect(screen.findByTestId('workbench-batch-takeover')).toBeNull();
});


it('binds the card confirmation to the displayed supervisor even when it restarts', async () => {
    await mount({ target: {} });
    const { useSessionSupervision } = await import('@/hooks/session/useSessionSupervision');
    const hook = await renderHook(() => useSessionSupervision({ sessionId: 'target' }));
    try {
        await flushHookEffects();
        const confirm = hook.getCurrent().setEnabled;
        transport.machine.mockResolvedValue({ ...runtime, runtimeId: 'replacement' });
        await act(async () => { await expect(confirm(true, runtime)).rejects.toThrow(); });
        expect(writes()).toEqual([]);
        transport.machine.mockResolvedValue(runtime);
        await act(async () => { await hook.getCurrent().setEnabled(true, runtime); });
        expect(writes()).toMatchObject([{ payload: { supervisorRuntimeId: runtime.runtimeId } }]);
    } finally { await hook.unmount(); }
});

it('does not restore an obsolete grant notice when a later target settles after revocation', async () => {
    const { screen, press, rows } = await mount({ a: {}, b: {} });
    const later = createDeferred<typeof granted>();
    transport.session.mockImplementation(async ({ sessionId, method, payload }) => {
        if (method === SESSION_SUPERVISION_RPC_METHODS.GET || !payload.enabled) return ready;
        return sessionId === 'a' ? granted : later.promise;
    });
    await press(checkbox('a'));
    await press(checkbox('b'));
    await press('workbench-batch-takeover');
    expect(writes().map(call => call.sessionId)).toEqual(['a', 'b']);
    const { setSessionSupervision } = await import('@/sync/api/session/supervisionApi');
    await act(async () => {
        await setSessionSupervision({ serverId: rows[0].serverId, sessionId: 'a', machineId: null, enabled: false, isCurrent: () => true });
        later.resolve(granted);
    });
    expect(screen.getTextContent().split('supervision.takeover')).toHaveLength(2);
});

it('retains the accepted inspection across a filter change and cancels the original request', async () => {
    const { screen, press, view } = await mount({ target: {} }, true);
    const ack = createDeferred<{ accepted: true }>();
    transport.machine.mockImplementation(({ payload, onIssued }) => {
        onIssued?.();
        return payload.inspect ? ack.promise : payload.cancelInspect ? { accepted: true } : runtime;
    });
    await press('workbench.inspect');
    const request = transport.machine.mock.calls.find(([p]) => p.payload.inspect)?.[0].payload.inspect;
    expect(request?.targets[0].sessionId).toBe('target');
    await act(async () => { screen.tree.update(view([])); });
    await act(async () => { ack.resolve({ accepted: true }); });
    expect(screen.getTextContent()).toContain('sessionWorkbench.inspecting');
    await press('workbench.inspect');
    expect(transport.machine.mock.calls.find(([p]) => p.payload.cancelInspect)?.[0].payload.cancelInspect.requestId).toBe(request.requestId);
});

it('recovers cancellation from a fresh private runtime read without resubmitting inference', async () => {
    const inspectionRequestId = 'ac87b7c5-0aa1-4478-9cc3-76613b527d0d';
    transport.machine.mockImplementation(async ({ payload }) => payload.includeInspection ? { ...runtime, inspectionRequestId } : { accepted: true });
    const { press, screen } = await mount({ target: {} }, true);
    expect(screen.getTextContent()).toContain('sessionWorkbench.inspecting');
    await press('workbench.inspect');
    expect(transport.machine.mock.calls.flatMap(([p]) => p.payload.cancelInspect ?? [])).toEqual([
        { sessionId: runtime.sessionId, runtimeId: runtime.runtimeId, requestId: inspectionRequestId },
    ]);
    expect(transport.confirm).not.toHaveBeenCalled();
});

const managedTarget = { owner: undefined, machineId: machine.id, accessLevel: 'admin', canApprovePermissions: true } as const;
const inspections = () => transport.machine.mock.calls.flatMap(([call]) => call.payload.inspect ?? []);

it('checks only same-machine managed sessions with a relay binding and admin approval, without resuming or granting', async () => {
    const metadata = createSessionFixture().metadata!;
    const { press, screen } = await mount({
        live: managedTarget,
        stopped: { ...managedTarget, active: false, metadata: { ...metadata, flavor: 'codex' } },
        otherHost: { ...managedTarget, machineId: 'other' },
        mismatch: { ...managedTarget, metadata: { ...metadata, machineId: 'other' } },
        unbound: { ...managedTarget, machineId: null },
        guessedOwner: { machineId: machine.id, owner: undefined },
        denied: { ...managedTarget, canApprovePermissions: false },
        edit: { ...managedTarget, accessLevel: 'edit' },
        archived: { ...managedTarget, archivedAt: 1 },
        hidden: { ...managedTarget, metadata: { ...metadata, supervisionSessionV1: true } },
        supervisor: managedTarget,
    }, 'managed');
    transport.machine.mockImplementation(({ payload, onIssued }) => { onIssued?.(); return payload.inspect ? { accepted: true } : runtime; });
    await press('workbench.inspect');
    expect(transport.confirm).toHaveBeenCalledOnce();
    expect(transport.confirm.mock.calls[0][1]).not.toMatch(/otherHost|mismatch|unbound|guessedOwner|denied|edit|archived|hidden/);
    expect(inspections()[0].targets.map((target: { sessionId: string }) => target.sessionId)).toEqual(['live', 'stopped']);
    expect(screen.findByTestId(checkbox('stopped'))).toBeTruthy();
    expect(screen.findByTestId('workbench-resume-prepare-stopped')).toBeNull();
    expect(transport.session).not.toHaveBeenCalled();
    expect(transport.machine.mock.calls.every(([call]) => call.method === DAEMON_SUPERVISION_STATUS_RPC_METHOD)).toBe(true);
});

it('restricts inspection to the selected managed session, including a stopped non-resumable row', async () => {
    const { press } = await mount({ live: managedTarget, dormant: { ...managedTarget, active: false,
        metadata: { ...createSessionFixture().metadata!, flavor: 'codex' } } }, 'managed');
    await press(checkbox('dormant'));
    await press('workbench.inspect');
    expect(inspections()[0].targets).toMatchObject([{ sessionId: 'dormant', machineId: machine.id }]);
    expect(transport.session).not.toHaveBeenCalled();
});

it.each(['profileScope', 'grant', 'binding', 'permissions', 'filter', 'issue', 'runtime', 'scope', 'summary', 'list-revoke'])('rechecks %s before sending managed summaries', async change => {
    const { press, storage, screen, view } = await mount({ target: managedTarget }, 'managed');
    const confirmation = createDeferred<boolean>();
    transport.confirm.mockReturnValue(confirmation.promise);
    const sent: unknown[] = [];
    transport.machine.mockImplementation(({ payload, onIssued }) => {
        if (!payload.inspect) return change === 'runtime' ? { ...runtime, runtimeId: 'replacement' } : runtime;
        if (change === 'issue') storage.setState({ sessions: {} });
        onIssued?.();
        sent.push(payload);
        return { accepted: true };
    });
    await press('workbench.inspect');
    expect(transport.confirm).toHaveBeenCalledOnce();
    await act(async () => {
        const { profileScope, machines, sessions: { target } } = storage.getState();
        if (change === 'profileScope') storage.setState({ profileScope: { ...profileScope!, accountId: 'other' } });
        if (change === 'grant') storage.setState({ machines: { [machine.id]: { ...machines[machine.id], managedAccessStatus: 'pending' } } });
        if (change === 'scope') storage.setState({ sessions: { target: { ...target, serverId: 'another' } } });
        if (change === 'list-revoke') {
            const { buildSessionListRenderableFromSession } = await import('@/sync/domains/session/listing/sessionListRenderable');
            storage.setState({ sessionListRenderables: { target: buildSessionListRenderableFromSession({ ...target, accessLevel: 'view' }) } });
        }
        if (change === 'summary') storage.setState({ sessions: { target: { ...target, metadata: { ...target.metadata!, name: 'changed' } } } });
        if (change === 'binding') storage.setState({ sessions: { target: { ...target, machineId: 'other' } } });
        if (change === 'permissions') storage.setState({ sessions: { target: { ...target, canApprovePermissions: false } } });
        if (change === 'filter') screen.tree.update(view([]));
    });
    await act(async () => { confirmation.resolve(true); });
    expect(sent).toEqual([]);
});

it('does not carry accepted work into another account with matching machine and runtime ids', async () => {
    const { screen, press, storage } = await mount({ target: {} }, true);
    transport.machine.mockImplementation(({ payload }) => payload.inspect ? { accepted: true } : runtime);
    await press('workbench.inspect');
    expect(screen.getTextContent()).toContain('sessionWorkbench.inspecting');
    const { profile, profileScope } = storage.getState();
    await act(async () => storage.setState({ profile: { ...profile, id: 'other' }, profileScope: { ...profileScope!, accountId: 'other' } }));
    await flushHookEffects();
    expect(screen.getTextContent()).not.toContain('sessionWorkbench.inspecting');
    await press('workbench.inspect');
    expect(transport.machine.mock.calls.some(([call]) => call.payload.cancelInspect)).toBe(false);
});

it('uses account-private runtime ids for takeover and recovers managed cancellation from revision updates only', async () => {
    const { press, storage, screen } = await mount({ target: managedTarget }, 'managed');
    const inspectionRequestId = 'ac87b7c5-0aa1-4478-9cc3-76613b527d0d';
    const publish = async (decisionRevision: string) => {
        const host = storage.getState().machines[machine.id];
        const supervision = { state: 'running', sessionId: null, runtimeId: null, decisionRevision };
        await act(async () => storage.setState({ machines: { [machine.id]: { ...host, daemonState: { supervision } } } }));
        await flushHookEffects();
    };
    await publish('initial');
    await press(checkbox('target'));
    await press('workbench-batch-takeover');
    expect(writes()).toMatchObject([{ payload: { enabled: true, supervisorSessionId: runtime.sessionId, supervisorRuntimeId: runtime.runtimeId } }]);
    transport.machine.mockImplementation(({ payload, onIssued }) => {
        onIssued?.();
        if (payload.cancelInspect) return { accepted: true };
        return payload.includeInspection ? { ...runtime, inspectionRequestId } : runtime;
    });
    await publish('busy');
    expect(screen.getTextContent()).toContain('sessionWorkbench.inspecting');
    await press('workbench.inspect');
    expect(transport.machine.mock.calls.flatMap(([call]) => call.payload.cancelInspect ?? [])).toEqual([
        { runtimeId: runtime.runtimeId, sessionId: runtime.sessionId, requestId: inspectionRequestId },
    ]);
});

it('refreshes the target after a private supervisor replacement even when both presence ids stay redacted', async () => {
    const { storage } = await mount({ target: managedTarget });
    const { useSessionSupervision } = await import('@/hooks/session/useSessionSupervision');
    const { useSupervisionRuntime } = await import('@/hooks/session/useSupervisionRuntime');
    const publish = async (decisionRevision: string) => {
        const supervision = { state: 'running', sessionId: null, runtimeId: null, decisionRevision };
        await act(async () => storage.setState({ machines: { [machine.id]: {
            ...machine, managed: true, managedAccessStatus: 'ready', daemonState: { supervision },
        } } }));
        await flushHookEffects();
    };
    await publish('r1');
    transport.session.mockResolvedValue(granted);
    const card = await renderHook(() => {
        const supervisor = useSupervisionRuntime({ details: true });
        const target = useSessionSupervision({ sessionId: 'target', supervisorRuntimeId: supervisor.state?.runtimeId });
        return { supervisor, target };
    });
    try {
        await flushHookEffects();
        expect(card.getCurrent().target.state?.enabled).toBe(true);
        transport.machine.mockResolvedValue({ ...runtime, runtimeId: 'replacement' });
        transport.session.mockResolvedValue(ready);
        await publish('r2');
        expect(card.getCurrent().supervisor.state?.runtimeId).toBe('replacement');
        expect(card.getCurrent().target.state?.enabled).toBe(false);
        expect(writes()).toEqual([]);
        expect(transport.machine.mock.calls.every(([call]) => call.method === DAEMON_SUPERVISION_STATUS_RPC_METHOD)).toBe(true);
    } finally { await card.unmount(); }
});

it('does not treat an ordinary status from an older managed CLI as acceptance or attempt to cancel it', async () => {
    const { press, screen } = await mount({ target: managedTarget }, 'managed');
    await press('workbench.inspect');
    expect(inspections()).toHaveLength(1);
    expect(screen.getTextContent()).not.toContain('sessionWorkbench.inspecting');
    expect(transport.machine.mock.calls.some(([call]) => call.payload.cancelInspect)).toBe(false);
    expect(transport.session).not.toHaveBeenCalled();
});
