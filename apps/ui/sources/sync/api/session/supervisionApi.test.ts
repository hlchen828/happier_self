import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { createMachineFixture } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock, installServerScopedSessionRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { requestSupervisionInspection, saveSupervisionPreferences, setSessionSupervision } from './supervisionApi';

const sessionRpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedSessionRpc', async (original) =>
    installServerScopedSessionRpcModuleMock({ sessionRpcWithServerScope: sessionRpc })(original));

it('never delivers a grant to a supervisor that restarted after the operator confirmed the targets', async () => {
    const expectedRuntime = { sessionId: 'supervisor', runtimeId: 'before' };
    rpc.mockResolvedValue({ state: 'running', sessionId: 'supervisor', runtimeId: 'after' });
    sessionRpc.mockResolvedValue({ supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'after', processingRequestIds: [] });
    await expect(setSessionSupervision({ serverId: 'server', machineId: 'host', sessionId: 'target', enabled: true,
        expectedRuntime, isCurrent: () => true })).rejects.toThrow();
    expect(sessionRpc).not.toHaveBeenCalled();
});

const http = vi.hoisted(() => vi.fn());
vi.mock('@/sync/http/client', async original => ({ ...await original<typeof import('@/sync/http/client')>(), serverFetch: http }));
const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async (original) =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: rpc })(original));
afterEach(() => { rpc.mockReset(); http.mockReset(); });

const previous = { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'first', enabled: true, rules: 'personal' };
const next = { ...previous, machineId: 'second', rules: 'different' };
const machines = Object.fromEntries(['first', 'second'].map(id => [id, createMachineFixture({ id, managed: true, managedAccessStatus: 'ready' })]));
const params = { previous, next, token: 'controller', serverId: 'server', machines, isCurrent: () => true };

it('stops the previous managed host before starting the selected one and sends no private rules to stop', async () => {
    const saved: unknown[] = [];
    rpc.mockImplementation(async ({ payload }) => { saved.push(payload); return { ok: true }; });
    await saveSupervisionPreferences({ ...params, persist: value => saved.push({ persisted: value }) });
    expect(saved).toEqual([{ ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: 'first' }, next, { persisted: next }]);
});

it('rejects a foreign profile before stopping the current host or sending to an older managed daemon', async () => {
    rpc.mockResolvedValue({ ok: true });
    await expect(saveSupervisionPreferences({ ...params, next: { ...next, profileId: 'controller-profile' }, persist: vi.fn() })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
});

it('never starts a second host on a failed stop or after an account change', async () => {
    const persist = vi.fn();
    rpc.mockResolvedValueOnce({ ok: false });
    await expect(saveSupervisionPreferences({ ...params, persist })).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(1);
    let current = true;
    rpc.mockImplementation(async () => { current = false; return { ok: true }; });
    await expect(saveSupervisionPreferences({ ...params, persist, isCurrent: () => current })).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(persist).not.toHaveBeenCalled();
});

it('uses account sync alone for owned machines, and only reconfigures the selected managed host on a rules edit', async () => {
    const persist = vi.fn();
    await saveSupervisionPreferences({ ...params, persist, machines: { first: createMachineFixture({ id: 'first' }), second: createMachineFixture({ id: 'second' }) } });
    expect(persist).toHaveBeenCalledWith(next);
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValue({ ok: true });
    await saveSupervisionPreferences({ ...params, persist, next: { ...previous, rules: 'updated' } });
    expect(rpc.mock.calls.map(([call]) => [call.machineId, call.payload.rules])).toEqual([['first', 'updated']]);
});

const withoutOldHost = { ...params, machines: { second: machines.second } };
function respondToMachineRead(response: Response, beforeReturn?: () => void) {
    http.mockImplementation(async (_path: string, _init: RequestInit, _options: unknown, consume: (response: Response) => Promise<unknown>) => {
        const result = await consume(response);
        beforeReturn?.();
        return result;
    });
}

it.each(['disable', 'switch'])('can %s after the authenticated relay confirms the old host is inaccessible', async action => {
    const persist = vi.fn();
    const missing = { ...previous, machineId: 'gone/host' };
    const desired = action === 'switch' ? next : { ...missing, enabled: false };
    respondToMachineRead(Response.json({ error: 'Machine not found' }, { status: 404 }));
    rpc.mockResolvedValue({ ok: true });
    await saveSupervisionPreferences({ ...withoutOldHost, previous: missing, next: desired, persist });
    expect(http.mock.calls[0]?.[0]).toBe('/v1/machines/gone%2Fhost');
    expect(http.mock.calls[0]?.[1]).toMatchObject({ cache: 'no-store', headers: { Authorization: 'Bearer controller' } });
    expect(http.mock.calls[0]?.[2]).toMatchObject({ includeAuth: false, retryWithFreshCredentials: false });
    expect(rpc.mock.calls.map(([call]) => [call.machineId, call.payload])).toEqual(action === 'switch' ? [['second', next]] : []);
    expect(persist).toHaveBeenCalledWith(action === 'switch' ? next : { ...desired, machineId: null });
});

it.each(['offline', 'pending', 'network', 'unauthenticated', 'unknown-route', 'malformed', 'server-error', 'scope'])('does not bypass the previous stop on %s', async reason => {
    const persist = vi.fn();
    let current = true;
    if (reason === 'network') http.mockRejectedValue(new Error('unreachable'));
    else if (reason === 'malformed') respondToMachineRead(new Response('not JSON', { status: 404 }));
    else if (reason === 'server-error') respondToMachineRead(Response.json({ error: 'Machine not found' }, { status: 503 }));
    else if (reason === 'scope') respondToMachineRead(Response.json({ error: 'Machine not found' }, { status: 404 }), () => { current = false; });
    else if (reason === 'unauthenticated') respondToMachineRead(Response.json({ error: 'Machine not found' }, { status: 401 }));
    else if (reason === 'unknown-route') respondToMachineRead(Response.json({ error: 'not_found' }, { status: 404 }));
    else respondToMachineRead(Response.json({ machine: { id: 'first', active: false, managed: true,
        managedAccessStatus: reason === 'pending' ? 'pending' : 'ready' } }));
    await expect(saveSupervisionPreferences({ ...withoutOldHost, isCurrent: () => current, persist })).rejects.toThrow();
    expect(http).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
});

it('never treats an unknown destination as a revoked previous host', async () => {
    const persist = vi.fn();
    respondToMachineRead(Response.json({ error: 'Machine not found' }, { status: 404 }));
    await expect(saveSupervisionPreferences({ ...params, previous: { ...previous, enabled: false }, machines: {}, persist })).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
});

it('requires a private inspection acknowledgement and rejects an ordinary legacy status response', async () => {
    const inspect = { sessionId: 'supervisor', runtimeId: 'current', requestId: 'ac87b7c5-0aa1-4478-9cc3-76613b527d0d',
        targets: [{ sessionId: 's', machineId: 'host', project: null, status: 'failed' as const, summary: 'failure' }] };
    const request = { serverId: 'server', machineId: 'host', isCurrent: () => true, payload: { inspect } };
    rpc.mockResolvedValueOnce({ state: 'running', sessionId: 'supervisor', runtimeId: 'current' });
    await expect(requestSupervisionInspection(request)).rejects.toThrow();
    rpc.mockResolvedValueOnce({ accepted: true });
    await requestSupervisionInspection(request);
    expect(rpc.mock.calls[1][0].payload).toEqual({ inspect });
    await expect(requestSupervisionInspection({ ...request, isCurrent: () => false })).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(2);
});
