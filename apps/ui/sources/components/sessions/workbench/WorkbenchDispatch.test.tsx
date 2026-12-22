import * as React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

import { createDeferred, createMachineFixture, createSessionFixture, renderScreen } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { flushHookEffects } from '@/hooks/server/serverFeatureHookHarness.testHelpers';
import { buildServerFeaturesResponse } from '@/hooks/server/serverFeaturesTestUtils';
import type { IModal } from '@/modal';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import type { Session } from '@/sync/domains/state/storageTypes';

const modal = vi.hoisted(() => ({ show: vi.fn<IModal['show']>(() => 'dispatch') }));
vi.mock('@/modal', async () => (await import('@/dev/testkit/mocks/modal')).createModalModuleMock({ spies: modal }).module);
vi.mock('@shopify/flash-list', async () => (await import('@/dev/testkit/mocks/flashList')).createCapturingFlashListMock().module);
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async original =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: vi.fn().mockResolvedValue({
        state: 'running', sessionId: 'supervisor', runtimeId: 'runtime',
    }) })(original));
vi.mock('@/text', async () => (await import('@/dev/testkit/mocks/text')).createTextModuleMock({ translate: key => key }));
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    vi.unstubAllGlobals();
});

const checkbox = (id: string) => `session-list-selection-checkbox-${id}`;
async function mount(spec: Record<string, Partial<Session>>) {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    const { WorkbenchTakeoverProvider, WorkbenchTargetActions } = await import('./WorkbenchTakeover');
    const previous = storage.getState();
    const scope = { serverId: getActiveServerSnapshot().serverId, accountId: 'me' };
    const now = Date.now();
    const machines = {
        local: createMachineFixture({ id: 'local', activeAt: now }),
        remote: createMachineFixture({ id: 'remote', activeAt: now, managed: true, managedAccessStatus: 'ready',
            metadata: { ...createMachineFixture().metadata!, host: 'remote', displayName: 'remote' } }),
    };
    const rows = Object.entries(spec).map(([id, patch]) => {
        const machineId = patch.machineId ?? 'local';
        const session = createSessionFixture({ id, active: true, activeAt: now, machineId, serverId: scope.serverId,
            encryptionMode: 'plain', updatedAt: now,
            metadata: { ...createSessionFixture().metadata!, machineId, host: `${machineId}.local`, path: `/repo/${id}`, flavor: 'claude' }, ...patch });
        return { session, sessionId: id, key: id, serverId: scope.serverId, reviewReason: null, status: 'ready', projectKey: null,
            needsHuman: false, humanWaitAt: null, progressAt: null, pendingPermissions: [], pendingUserActions: [] } satisfies SessionWorkbenchRow;
    });
    storage.setState({ profileScope: scope, profile: { ...previous.profile, id: scope.accountId }, socketStatus: 'connected', settingsVersion: 1,
        sessions: Object.fromEntries(rows.map(row => [row.key, row.session])), machines,
        settings: { ...previous.settings, sessionMessageSendMode: 'agent_queue', supervisionSettingsV1: { ...previous.settings.supervisionSettingsV1, machineId: 'local' } } });
    const { WorkbenchDispatch } = await import('./WorkbenchDispatch');
    const { useSupervisionRuntime } = await import('@/hooks/session/useSupervisionRuntime');
    const { apiSocket } = await import('@/sync/api/session/apiSocket');
    const { sync } = await import('@/sync/sync');
    // Seed the same authenticated plain-session boundary used by sync's route hydration tests.
    const auth = sync as unknown as { credentials: { token: string } | null; encryption: unknown };
    const before = { credentials: auth.credentials, encryption: auth.encryption };
    auth.credentials = { token: 'fixture' };
    auth.encryption = { getSessionEncryption: () => null };
    const request = vi.spyOn(apiSocket, 'request').mockImplementation(async (path, init) => {
        if (path.includes('/messages?')) return Response.json({ messages: [], hasMore: false });
        if (path.endsWith('/pending') && init?.method === 'POST') {
            const { localId, content, requestedAction } = JSON.parse(String(init.body));
            return Response.json({ didWrite: true, requestedAction, pending: { localId, content, status: 'queued', position: 0,
                createdAt: now, updatedAt: now, discardedAt: null, discardedReason: null, authorAccountId: scope.accountId },
                pendingCount: 1, pendingVersion: 2 });
        }
        const session = rows.find(row => path.split('?')[0].endsWith(`/${row.sessionId}`))?.session;
        if (!session) return Response.json({}, { status: 404 });
        return Response.json({ session: { ...session, dataEncryptionKey: null, metadata: JSON.stringify(session.metadata),
            share: session.accessLevel ? { accessLevel: session.accessLevel, canApprovePermissions: session.canApprovePermissions } : null } });
    });
    const rpc = vi.spyOn(apiSocket, 'sessionRPC').mockResolvedValue({ ok: true });
    function Dispatcher({ items }: { items: readonly SessionWorkbenchRow[] }) {
        return <WorkbenchDispatch scope={scope} runtime={useSupervisionRuntime()} rows={items} />;
    }
    const view = (items: readonly SessionWorkbenchRow[]) => <WorkbenchTakeoverProvider scope={scope} rows={items}>
        <Dispatcher items={items} />
        {items.map(row => <WorkbenchTargetActions key={row.key} row={row} presented>
            {(selection, resume) => <>{selection}{resume}</>}
        </WorkbenchTargetActions>)}
    </WorkbenchTakeoverProvider>;
    const screen = await renderScreen(view(rows));
    let dialog: typeof screen | undefined;
    dispose = async () => {
        await dialog?.unmount();
        await screen.unmount();
        request.mockRestore();
        rpc.mockRestore();
        Object.assign(auth, before);
        storage.setState(previous, true);
        modal.show.mockClear();
    };
    await flushHookEffects();
    const press = async (id: string) => { await act(async () => { screen.pressByTestId(id); }); };
    const open = async (...ids: string[]) => {
        for (const id of ids) await press(checkbox(id));
        await press('workbench-dispatch');
        const [{ component: Dialog, props }] = modal.show.mock.calls[0];
        const sheet = dialog = await renderScreen(<Dialog {...props} onClose={vi.fn()} />);
        const click = async (name: string) => { await act(async () => { sheet.pressByTestId(`dispatch-${name}`); }); };
        const edit = async (text: string) => { await act(async () => { sheet.changeTextByTestId('dispatch-message', text); }); };
        return { sheet, click, edit };
    };
    return { screen, storage, press, view, rows, rpc, request, open };
}

const managed = { machineId: 'remote', accessLevel: 'admin', canApprovePermissions: true } as const;
it('allows selection for a follow-up on another managed host without offering takeover or resume there', async () => {
    const { screen } = await mount({ live: managed, dormant: { ...managed, active: false }, readOnly: { ...managed, accessLevel: 'view' },
        editor: { owner: 'other', accessLevel: 'edit', canApprovePermissions: false } });
    expect(screen.findByTestId(checkbox('live'))).not.toBeNull();
    expect(screen.findByTestId(checkbox('editor'))).not.toBeNull();
    expect(screen.findByTestId(checkbox('readOnly'))).toBeNull();
    expect(screen.findByTestId(checkbox('dormant'))).toBeNull();
    expect(screen.findByTestId('workbench-resume-prepare-dormant')).toBeNull();
});

it('requires selection and an explicit preview, sends only the edited text once and distinguishes uncertain receipts', async () => {
    const { screen, open, request, rpc } = await mount({ first: {}, second: managed, third: {}, omitted: {} });
    expect(screen.findByTestId('workbench-dispatch')).toBeNull();
    const { sheet, click, edit } = await open('first', 'second', 'third');
    for (const invalid of ['   ', '  \n /approve all']) {
        await edit(invalid);
        expect(sheet.findByTestId('dispatch-preview')?.props.disabled).toBe(true);
    }
    await edit('check logs');
    await click('preview');
    expect(sheet.getTextContent()).toContain('/repo/second');
    expect(sheet.getTextContent().match(/remote/g)).toHaveLength(1);
    expect(sheet.getTextContent()).not.toContain('/repo/omitted');
    await click('edit');
    await edit('check tests');
    await click('preview');
    expect(sheet.getTextContent()).toContain('check tests');
    expect(request).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true, providerAcceptancePending: true })
        .mockRejectedValueOnce(new Error('rejected'));
    await act(async () => { sheet.pressByTestId('dispatch-confirm'); sheet.pressByTestId('dispatch-confirm'); });
    expect(rpc.mock.calls.map(([id, , payload]) => [id, payload])).toEqual(['first', 'second', 'third'].map(id =>
        [id, expect.objectContaining({ text: 'check tests' })]));
    expect(sheet.findByTestId('dispatch-first-delivered')).not.toBeNull();
    expect(sheet.findByTestId('dispatch-second-unconfirmed')).not.toBeNull();
    expect(sheet.findByTestId('dispatch-third-failed')).not.toBeNull();
    expect(sheet.getTextContent()).toContain('sessionWorkbench.dispatch.partial');
    expect(sheet.findByTestId('dispatch-confirm')).toBeNull();
});

it('excludes the supervisor and stopped sessions and refuses stale permissions, routes, controls and machine identity at confirmation', async () => {
    const { open, storage, request, rpc, press } = await mount({ supervisor: {}, stale: {}, moved: {}, stopped: { active: false },
        archived: {}, hidden: {}, denied: {}, offline: {}, localOnly: {}, removed: {}, failedRefresh: {} });
    const { sheet, click, edit } = await open(...Object.keys(storage.getState().sessions));
    await edit('review');
    await click('preview');
    await press(checkbox('removed'));
    const { sessions, machines } = storage.getState();
    await act(async () => storage.setState({ machines: { ...machines, remote: { ...machines.remote, revokedAt: 1 } }, sessions: { ...sessions,
        stale: { ...sessions.stale, serverId: 'another' }, moved: { ...sessions.moved, machineId: 'remote' },
        archived: { ...sessions.archived, archivedAt: 1 }, hidden: { ...sessions.hidden, metadata: { ...sessions.hidden.metadata!, supervisionSessionV1: true } },
        denied: { ...sessions.denied, accessLevel: 'view' }, offline: { ...sessions.offline, presence: 1 },
        localOnly: { ...sessions.localOnly, agentState: { controlledByUser: true } },
    } }));
    request.mockResolvedValue(Response.json({}, { status: 403 }));
    await click('confirm');
    expect(request.mock.calls.map(([path]) => path.split('?')[0])).toEqual([expect.stringContaining('/failedRefresh')]);
    expect(rpc).not.toHaveBeenCalled();
    expect(sheet.findByTestId('dispatch-failedRefresh-failed')).not.toBeNull();
});

it('ignores retained cards outside the current filter and a revoke that only reached the list projection', async () => {
    const { buildSessionListRenderableFromSession } = await import('@/sync/domains/session/listing/sessionListRenderable');
    const { open, storage, request, rpc, view, rows, screen } = await mount({ revoked: {}, filtered: {} });
    const { sheet, click, edit } = await open('revoked', 'filtered');
    await edit('review');
    await click('preview');
    await act(async () => {
        storage.setState({ sessionListRenderables: { revoked: buildSessionListRenderableFromSession({ ...rows[0].session, accessLevel: 'view' }) } });
        screen.tree.update(view(rows.slice(0, 1)));
    });
    await click('confirm');
    expect(request).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(sheet.findByTestId('dispatch-revoked-failed')).not.toBeNull();
    expect(sheet.findByTestId('dispatch-filtered-failed')).not.toBeNull();
});

it('declines an unverified queue without a second refresh that could silently resume a stopped session', async () => {
    const { open, storage, request, rpc } = await mount({ legacy: {} });
    storage.setState({ settings: { ...storage.getState().settings, sessionMessageSendMode: 'server_pending' } });
    const { sheet, click, edit } = await open('legacy');
    await edit('review');
    await click('preview');
    await click('confirm');
    expect(request.mock.calls.map(([path]) => path).filter(path => path.startsWith('/v2/sessions/'))).toEqual(['/v2/sessions/legacy']);
    expect(rpc).not.toHaveBeenCalled();
    expect(sheet.findByTestId('dispatch-legacy-failed')).not.toBeNull();
});

it('reports a queued follow-up as unconfirmed without forcing delivery or submitting again', async () => {
    const { open, storage, request, rpc } = await mount({ queued: { pendingVersion: 1 } });
    storage.setState({ settings: { ...storage.getState().settings, sessionMessageSendMode: 'server_pending' } });
    const { sheet, click, edit } = await open('queued');
    await edit('follow up');
    await click('preview');
    await click('confirm');
    const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts.map(([path]) => path)).toEqual(['/v2/sessions/queued/pending']);
    expect(rpc).not.toHaveBeenCalled();
    expect(sheet.findByTestId('dispatch-queued-unconfirmed')).not.toBeNull();
    expect(sheet.findByTestId('dispatch-confirm')).toBeNull();
});

it('does not use approval bypass mode or cross a pending approval, even if the mode changes after review', async () => {
    const { open, storage, request, rpc } = await mount({ first: {}, second: {}, gated: {}, system: {} });
    const { click, edit, sheet } = await open('first', 'second', 'gated', 'system');
    await edit('check output');
    await click('preview');
    const { sessions } = storage.getState();
    await act(async () => storage.setState({ sessions: { ...sessions,
        first: { ...sessions.first, permissionMode: 'yolo' },
        second: { ...sessions.second, metadata: { ...sessions.second.metadata!, permissionMode: 'bypassPermissions' } },
        gated: { ...sessions.gated, pendingPermissionRequestCount: 1 },
        system: { ...sessions.system, metadata: { ...sessions.system.metadata!, systemSessionV1: { v: 1, key: 'voice_carrier', hidden: true } } },
    } }));
    await click('confirm');
    expect(request).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(sheet.findByTestId('dispatch-gated-failed')).not.toBeNull();
});

it('rechecks the next machine after the first reply and never expands a confirmed selection', async () => {
    const { open, storage, press, request, rpc } = await mount({ first: {}, second: managed, extra: {} });
    const { sheet, click, edit } = await open('first', 'second');
    await edit('check output');
    await click('preview');
    await press(checkbox('extra'));
    const pending = createDeferred<{ ok: true }>();
    rpc.mockReturnValueOnce(pending.promise);
    await click('confirm');
    expect(rpc.mock.calls.map(([id]) => id)).toEqual(['first']);
    await act(async () => {
        const { machines } = storage.getState();
        storage.setState({ machines: { ...machines, remote: { ...machines.remote, managedAccessStatus: 'pending' } } });
        pending.resolve({ ok: true });
    });
    expect(request.mock.calls.some(([path]) => /\/(second|extra)\b/.test(path))).toBe(false);
    expect(rpc.mock.calls.map(([id]) => id)).toEqual(['first']);
    expect(sheet.findByTestId('dispatch-second-failed')).not.toBeNull();
});

it.each(['reopen', 'account'])('invalidates a confirmation during refresh on %s and stops the rest of the batch', async change => {
    const { open, storage, rpc, request, press } = await mount({ one: {}, two: {} });
    const { click, edit } = await open('one', 'two');
    await edit('review');
    await click('preview');
    const pending = createDeferred<void>();
    const response = request.getMockImplementation()!;
    request.mockImplementationOnce(async (...args) => {
        await pending.promise;
        return response(...args);
    });
    await click('confirm');
    expect(request.mock.calls).toHaveLength(1);
    if (change === 'reopen') {
        modal.show.mock.calls[0][0].onRequestClose?.();
        await press('workbench-dispatch');
        expect(modal.show.mock.calls).toHaveLength(2);
    } else {
        await act(async () => storage.setState({ profileScope: null }));
    }
    await act(async () => pending.resolve());
    expect(request.mock.calls.map(([path]) => path).filter(path => path.startsWith('/v2/sessions/'))).toEqual(['/v2/sessions/one']);
    expect(rpc).not.toHaveBeenCalled();
});
