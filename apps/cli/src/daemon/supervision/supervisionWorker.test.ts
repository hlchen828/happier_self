import * as fsBoundary from 'node:fs/promises';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withTempDir } from '@/testkit/fs/tempDir';
import { createApiSessionSocketStub } from '@/testkit/backends/apiSessionSocketHarness';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1, type SupervisionSettingsV1 } from '@happier-dev/protocol';
import { DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, DAEMON_SUPERVISION_STATUS_RPC_METHOD, type SocketRpcSupervisionAuthorization } from '@happier-dev/protocol/socketRpc';
import { decodeMachineStoredContent, encodeMachineStoredContent } from '@/api/machine/machineStoredContent';
import { ApiClient } from '@/api/api';
import { ApiMachineClient } from '@/api/apiMachine';
import { createDeferred } from '@/testkit/async/deferred';
import { SupervisionWorker } from './supervisionWorker';

vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>() }));

const enabled = { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'local', agentId: 'claude' };

// Control only the external Agent's startup and shutdown. Use the worker's real
// update queue and unconnected API clients, with no model or relay requests.
async function createWorker(startFailure?: Error, managed = true, disk?: {
    root: string; serverUrl?: string; check?: (payload: unknown) => unknown; restore?: boolean;
}) {
    const secret = Buffer.alloc(32);
    const credentials = { token: 'fixture', encryption: { type: 'dataKey' as const, machineKey: Buffer.alloc(32, 1), publicKey: Buffer.alloc(32, 2) } };
    const definition = {
        id: 'local', encryptionKey: secret, encryptionVariant: 'dataKey' as const, ...(managed ? { managed: true as const } : {}),
        metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
    };
    const machine = new ApiMachineClient(credentials.token, definition);
    if (disk) Object.assign(machine, { socket: createApiSessionSocketStub({ connected: true,
        emitWithAck: (_event, payload) => disk.check ? disk.check(payload) : { ok: true, current: true },
    }) });
    const inspections: unknown[] = [];
    const starts: SupervisionSettingsV1[] = [];
    const owners: Array<string | undefined> = [];
    const starting = createDeferred<void>();
    const ready = createDeferred<void>();
    const stopping = createDeferred<void>();
    const release = createDeferred<void>();
    let preferences: SupervisionSettingsV1 | undefined;
    let failRuntime: () => void = () => { throw new Error('not running'); };
    const worker = new SupervisionWorker({
        recovery: disk ? { root: disk.root, serverUrl: disk.serverUrl ?? 'https://relay.invalid' } : undefined,
        credentials, api: await ApiClient.create(credentials), machine, machineId: 'local', publishState() {},
        resolveFactory: () => async ({ settings, onState, controllerAccountId }) => {
            owners.push(controllerAccountId);
            starts.push(settings);
            starting.resolve();
            await ready.promise;
            if (startFailure) throw startFailure;
            const runtimeId = `run-${starts.length}`;
            const finished = createDeferred<void>();
            failRuntime = () => onState({ state: 'failed', sessionId: 'supervisor', runtimeId, failureReason: 'authentication_failed' });
            onState({ state: 'running', sessionId: 'supervisor', runtimeId, inspectionRequestId: '1813ecd3-9789-4b15-845b-7277765432da',
                rulesProposal: { baseRules: 'private', rules: 'secret' } });
            return {
                runtimeId, sessionId: 'supervisor', finished: finished.promise,
                inspection(request) { inspections.push(request); },
                setPreferences(value) { preferences = value; },
                async stop() { stopping.resolve(); await release.promise; finished.resolve(); },
            };
        },
    });
    if (disk) ready.resolve();
    if (disk?.restore) await worker.restore();
    await worker.setConnected(true);
    const cleanup = async () => {
        ready.resolve();
        release.resolve();
        await worker.stop();
        await machine.shutdown();
    };
    const rpc = async (method: string, payload: unknown, supervisionAuthorization?: SocketRpcSupervisionAuthorization) => {
        const response = await machine['rpcHandlerManager'].handleRequest({ method: `local:${method}`, supervisionAuthorization,
            params: encodeMachineStoredContent(definition, payload) });
        return decodeMachineStoredContent<unknown>(definition, response);
    };
    return { worker, fail: () => failRuntime(), machine, rpc, owners, starts, inspections, starting, ready, stopping, release, preferences: () => preferences, cleanup };
}

describe('daemon supervision lifecycle', () => {
    const key = { sessionId: 'supervisor', runtimeId: 'run-1', requestId: '1813ecd3-9789-4b15-845b-7277765432da' };
    const inspect = { ...key, targets: [{ sessionId: 'target', machineId: 'other', project: '/p', status: 'ready', summary: 'ready' }] };
    const admin = { v: 1, kind: 'account', accountId: 'admin', machineGrant: { administrator: true, createdAt: 5 } } as const;

    it('admits inspection and cancellation only on the exact live owner runtime, not on status reads or untrusted origins', async () => {
        const fixture = await createWorker(undefined, false);
        const status = DAEMON_SUPERVISION_STATUS_RPC_METHOD;
        try {
            fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, undefined, undefined, fixture.worker.inspection);
            fixture.ready.resolve();
            await fixture.worker.update(enabled);
            expect(await fixture.rpc(status, {})).toEqual({ state: 'running', sessionId: 'supervisor', runtimeId: 'run-1' });
            expect(await fixture.rpc(status, { details: true })).not.toHaveProperty('inspectionRequestId');
            expect(await fixture.rpc(status, { includeInspection: true })).not.toHaveProperty('inspectionRequestId');
            expect(await fixture.rpc(status, { details: true, includeInspection: true })).toHaveProperty('inspectionRequestId', key.requestId);
            expect(await fixture.rpc(status, { inspect })).toEqual({ accepted: true });
            expect(await fixture.rpc(status, { cancelInspect: key })).toEqual({ accepted: true });
            for (const payload of [{ inspect: { ...inspect, runtimeId: 'old' } }, { inspect: { ...inspect, sessionId: 'old' } },
                { cancelInspect: { ...key, sessionId: 'old' } }, { inspect, details: true }, { inspect: null }]) {
                expect(await fixture.rpc(status, payload)).toHaveProperty('error');
            }
            expect(await fixture.rpc(status, { inspect }, admin)).toHaveProperty('error');
            expect(await fixture.machine['rpcHandlerManager'].invokeLocal(status, { inspect })).toHaveProperty('error');
            fixture.fail();
            expect(await fixture.rpc(status, { inspect })).toHaveProperty('error');
            fixture.worker.setConnected(false);
            fixture.worker.setConnected(true);
            expect(fixture.worker.getState().state).toBe('failed');
            expect(fixture.inspections).toEqual([{ inspect }, { cancelInspect: key }]);
        } finally { await fixture.cleanup(); }
    });

    it('retires the cancellable request before an aborted runtime finishes shutting down', async () => {
        const fixture = await createWorker(undefined, false);
        const status = DAEMON_SUPERVISION_STATUS_RPC_METHOD;
        try {
            fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, undefined, undefined, fixture.worker.inspection);
            fixture.ready.resolve();
            await fixture.worker.update(enabled);
            const stopped = fixture.worker.stop();
            await fixture.stopping.promise;
            expect(await fixture.rpc(status, { details: true, includeInspection: true })).not.toHaveProperty('inspectionRequestId');
            expect(await fixture.rpc(status, { cancelInspect: key })).toHaveProperty('error');
            fixture.release.resolve();
            await stopped;
        } finally { await fixture.cleanup(); }
    });

    it('does not accept private inspection commands over a keyless status transport', async () => {
        const machine = new ApiMachineClient('fixture', {
            id: 'local', encryptionKey: null, encryptionVariant: 'plain', metadata: null,
            metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
        });
        try {
            const state = { state: 'running' as const, sessionId: key.sessionId, runtimeId: key.runtimeId };
            const requests: unknown[] = [];
            machine.registerSupervisionStatus(() => ({ ...state, inspectionRequestId: key.requestId,
                rulesProposal: { baseRules: 'private', rules: 'private' }, decisions: [{ id: 'd', sessionId: 's', machineId: 'm', project: '/private',
                    at: 1, action: 'workbench.inspect', summary: 'private', reason: 'private', ruleIds: [], outcome: 'suggested' }],
            }), undefined, undefined, request => { requests.push(request); });
            const rpc = (params: unknown) => machine['rpcHandlerManager'].handleRequest({ method: `local:${DAEMON_SUPERVISION_STATUS_RPC_METHOD}`, params });
            expect(await rpc({})).toEqual(state);
            expect(await rpc({ details: true })).toEqual(state);
            expect(await rpc({ details: true, includeInspection: true })).toEqual(state);
            expect(await rpc({ inspect })).toHaveProperty('error');
            expect(await rpc({ cancelInspect: key })).toHaveProperty('error');
            expect(requests).toEqual([]);
        } finally { await machine.shutdown(); }
    });

    it('refuses mismatched host and controller modes even with current administrator IDs', async () => {
        for (const managed of [true, false]) {
            const fixture = await createWorker(undefined, managed);
            try {
                fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, undefined, undefined, fixture.worker.inspection);
                fixture.ready.resolve();
                await fixture.worker.update(enabled, managed ? undefined : admin);
                for (const source of [undefined, admin]) {
                    expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, { inspect }, source)).toHaveProperty('error');
                    expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, { cancelInspect: key }, source)).toHaveProperty('error');
                }
                expect(fixture.inspections).toEqual([]);
            } finally { await fixture.cleanup(); }
        }
    });

    it('only accepts same-machine checks and cancellation from the current managed controller and grant', async () => {
        const fixture = await createWorker();
        const status = DAEMON_SUPERVISION_STATUS_RPC_METHOD;
        const local = { inspect: { ...key, targets: [{ ...inspect.targets[0], machineId: 'local' }] } };
        try {
            fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, undefined, undefined, fixture.worker.inspection);
            fixture.ready.resolve();
            await fixture.worker.update(enabled, admin);
            for (const source of [undefined, { ...admin, accountId: 'peer' }, { ...admin, machineGrant: { ...admin.machineGrant, createdAt: 6 } }]) {
                expect(await fixture.rpc(status, { details: true, includeInspection: true }, source)).toEqual({ state: 'running', runtimeId: null, sessionId: null });
                expect(await fixture.rpc(status, local, source)).toHaveProperty('error');
                expect(await fixture.rpc(status, { cancelInspect: key }, source)).toHaveProperty('error');
            }
            expect(await fixture.rpc(status, { inspect }, admin)).toHaveProperty('error');
            expect(await fixture.rpc(status, local, admin)).toEqual({ accepted: true });
            expect(await fixture.rpc(status, { cancelInspect: key }, admin)).toEqual({ accepted: true });
            expect(fixture.inspections).toEqual([local, { cancelInspect: key }]);
        } finally { await fixture.cleanup(); }
    });

    it('recovers only encrypted controller preferences under the same relay and valid grant, never after disable', async () => {
        await withTempDir('managed-supervision-', async root => {
            const settings = { ...enabled, rules: 'private instructions' };
            const first = await createWorker(undefined, true, { root });
            try { await first.worker.update(settings, admin); } finally { await first.cleanup(); }
            const files = await readdir(root);
            expect(files).toHaveLength(1);
            const ciphertext = await readFile(join(root, files[0]!), 'utf8');
            expect(ciphertext).not.toMatch(/private instructions|admin|fixture/);
            const other = await createWorker(undefined, true, { root, restore: true, serverUrl: 'https://other.invalid' });
            try { expect(other.starts).toEqual([]); } finally { await other.cleanup(); }
            const calls: unknown[] = [];
            const second = await createWorker(undefined, true, { root, restore: true, check: payload => {
                calls.push(payload);
                return { ok: true, current: true };
            } });
            try {
                expect(calls).toEqual([{ method: 'supervision.managed.check.v1', params: { controllerAccountId: 'admin', grantCreatedAt: 5 } }]);
                expect(second.owners).toEqual(['admin']);
                expect(second.starts).toEqual([settings]);
                second.release.resolve();
                await second.worker.update({ ...enabled, enabled: false }, admin);
            } finally { await second.cleanup(); }
            const third = await createWorker(undefined, true, { root, restore: true });
            try { expect(third.starts).toEqual([]); } finally { await third.cleanup(); }
        });
    });

    it.each([false, true])('finishes revoked recovery without starting an unpersisted replacement (replace=%s)', async replace => {
        await withTempDir('managed-supervision-', async root => {
            const first = await createWorker(undefined, true, { root });
            try { await first.worker.update(enabled, admin); } finally { await first.cleanup(); }
            const fixture = await createWorker(undefined, true, { root, check: () => ({ ok: true, current: false }) });
            await fixture.worker.setConnected(false);
            await fixture.worker.restore();
            const rename = fsBoundary.rename;
            let replacement: Promise<void> | undefined;
            let clearing = true;
            const disk = vi.spyOn(fsBoundary, 'rename').mockImplementation(async (from, to) => {
                if (!String(to).endsWith('.intent')) return rename(from, to);
                if (replace && clearing) {
                    clearing = false;
                    replacement = fixture.worker.update(enabled, { ...admin, accountId: 'new' });
                    return rename(from, to);
                }
                throw new Error('disk full');
            });
            try {
                await fixture.worker.setConnected(true);
                if (replace) await expect(replacement).rejects.toThrow('disk full');
                expect(fixture.starts).toEqual([]);
                expect(fixture.worker.getState()).toMatchObject({ state: 'failed', failureReason: 'startup_failed' });
            } finally { disk.mockRestore(); await fixture.cleanup(); }
        });
    });

    it.each(['revoked', 'regranted', 'corrupt', 'unsupported'])('does not reuse a %s managed authority after restart', async condition => {
        await withTempDir('managed-supervision-', async root => {
            let current = true;
            const disk = { root, check: () => condition === 'unsupported' && !current ? { ok: false } : { ok: true, current } };
            const first = await createWorker(undefined, true, disk);
            try {
                await first.worker.update(enabled, admin);
                if (condition === 'regranted') {
                    await first.worker.reconcileGrant();
                    expect(first.worker.getState().state).toBe('running');
                    current = false;
                    first.release.resolve();
                    await first.worker.reconcileGrant();
                    expect(first.worker.getState().state).toBe('stopped');
                    current = true;
                }
            } finally { await first.cleanup(); }
            if (condition === 'corrupt') await writeFile(join(root, (await readdir(root))[0]!), 'damaged');
            if (condition === 'revoked' || condition === 'unsupported') current = false;
            const next = await createWorker(undefined, true, { ...disk, restore: true });
            try {
                expect(next.starts).toEqual([]);
                expect(next.worker.getState().state).not.toBe('running');
            } finally { await next.cleanup(); }
        });
    });

    it('does not lose the running projection or duplicate starts on a rapid managed reconnect', async () => {
        await withTempDir('managed-supervision-', async root => {
            const fixture = await createWorker(undefined, true, { root });
            try {
                fixture.release.resolve();
                await fixture.worker.update(enabled, admin);
                void fixture.worker.setConnected(false);
                await fixture.worker.setConnected(true);
                expect(fixture.owners).toEqual(['admin', 'admin']);
                expect(fixture.worker.getStateFor(admin)).toMatchObject({ state: 'running', runtimeId: 'run-2' });
            } finally { await fixture.cleanup(); }
        });
    });

    it('does not let a different member take control after authentication failure', async () => {
        const fixture = await createWorker();
        try {
            fixture.ready.resolve();
            fixture.release.resolve();
            await fixture.worker.update(enabled, admin);
            fixture.fail();
            const peer = { ...admin, accountId: 'peer', machineGrant: { administrator: false, createdAt: 5 } };
            await expect(fixture.worker.update(enabled, peer)).rejects.toThrow();
            expect(fixture.owners).toEqual(['admin']);
        } finally { await fixture.cleanup(); }
    });

    it('serializes immediate managed retries with the failed runtime shutdown', async () => {
        const fixture = await createWorker();
        const actor = { v: 1, kind: 'account', accountId: 'member', machineGrant: { administrator: false, createdAt: 1 } } as const;
        try {
            fixture.ready.resolve();
            await fixture.worker.update(enabled, actor);
            fixture.fail();
            const retry = fixture.worker.update(enabled, actor);
            await Promise.race([retry, fixture.stopping.promise]);
            expect(fixture.worker.getState().state).toBe('stopping');
            expect(fixture.starts).toHaveLength(1);
            fixture.release.resolve();
            await retry;
            expect(fixture.worker.getState()).toMatchObject({ state: 'running', runtimeId: 'run-2' });
        } finally { await fixture.cleanup(); }
    });

    it('never looks up a managed controller profile using the machine account', async () => {
        const fixture = await createWorker();
        const actor = { v: 1, kind: 'account', accountId: 'member', machineGrant: { administrator: false, createdAt: 1 } } as const;
        try {
            fixture.ready.resolve();
            await fixture.worker.update({ ...enabled, profileId: 'same-id' }, actor);
            expect(fixture.starts).toHaveLength(0);
            expect(fixture.worker.getStateFor(actor)).toMatchObject({ state: 'failed', failureReason: 'profile_unavailable' });
        } finally { await fixture.cleanup(); }
    });

    it('only returns a sanitized startup failure to the current controller, including summary reads', async () => {
        const fixture = await createWorker(new Error('secret provider endpoint'));
        const actor = { v: 1, kind: 'account', accountId: 'member', machineGrant: { administrator: false, createdAt: 1 } } as const;
        try {
            fixture.ready.resolve();
            fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, (settings, source) => fixture.worker.update(settings, source));
            await fixture.rpc(DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, enabled, actor);
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, {}, actor)).not.toHaveProperty('failureReason');
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, { includeFailureReason: true }, actor)).toEqual({ state: 'failed', sessionId: null, runtimeId: null, failureReason: 'startup_failed' });
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, { includeFailureReason: true }, { ...actor, accountId: 'other' }))
                .toEqual({ state: 'failed', sessionId: null, runtimeId: null });
        } finally { await fixture.cleanup(); }
    });

    it('requires relay origin to configure a managed daemon and hides the active controller’s private details from peers', async () => {
        const fixture = await createWorker();
        const actor = { v: 1, kind: 'account', accountId: 'admin', machineGrant: { administrator: true, createdAt: 5 } } as const;
        try {
            fixture.ready.resolve();
            fixture.release.resolve();
            fixture.machine.registerSupervisionStatus(fixture.worker.getStateFor, (settings, source) => fixture.worker.update(settings, source));
            await fixture.rpc(DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, enabled);
            expect(fixture.owners).toEqual([]);
            expect(await fixture.rpc(DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, enabled, actor)).toEqual({ ok: true });
            const details = { details: true, includeInspection: true, accountId: actor.accountId };
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, details, actor)).toHaveProperty('inspectionRequestId', key.requestId);
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, details, actor)).toMatchObject({ rulesProposal: { rules: 'secret' } });
            expect(await fixture.rpc(DAEMON_SUPERVISION_STATUS_RPC_METHOD, details, { ...actor, accountId: 'other' }))
                .toEqual({ state: 'running', sessionId: null, runtimeId: null });
        } finally { await fixture.cleanup(); }
    });

    it('isolates managed preferences and forces a fresh runtime on administrator takeover', async () => {
        const fixture = await createWorker();
        const member = { v: 1, kind: 'account', accountId: 'member', machineGrant: { administrator: false, createdAt: 1 } } as const;
        const admin = { ...member, accountId: 'admin', machineGrant: { administrator: true, createdAt: 2 } };
        try {
            fixture.ready.resolve();
            fixture.release.resolve();
            await fixture.worker.update(enabled, member);
            await fixture.worker.update(DEFAULT_SUPERVISION_SETTINGS_V1); // unrelated machine account sync
            expect(fixture.worker.getState().state).toBe('running');
            await fixture.worker.update(enabled, admin);
            expect(fixture.owners).toEqual(['member', 'admin']);
            await expect(fixture.worker.update({ ...enabled, enabled: false }, member)).rejects.toThrow();
            expect(fixture.worker.getState().runtimeId).toBe('run-2');
            await fixture.worker.update({ ...enabled, enabled: false }, admin);
            expect(fixture.worker.getState().state).toBe('stopped');
        } finally { await fixture.cleanup(); }
    });

    it('replaces a stale controller after a rapid revoke and re-grant without inheriting its runtime or private state', async () => {
        const fixture = await createWorker();
        const oldGrant = { v: 1, kind: 'account', accountId: 'member', machineGrant: { administrator: false, createdAt: 1 } } as const;
        const newGrant = { ...oldGrant, machineGrant: { administrator: false, createdAt: 2 } };
        try {
            fixture.ready.resolve();
            fixture.release.resolve();
            await fixture.worker.update(enabled, oldGrant);
            expect(fixture.worker.getStateFor(newGrant)).not.toHaveProperty('rulesProposal');
            await fixture.worker.update(enabled, newGrant);
            expect(fixture.worker.getStateFor(newGrant).runtimeId).toBe('run-2');
            expect(fixture.worker.getStateFor(oldGrant).runtimeId).toBeNull();
            await expect(fixture.worker.update(enabled, oldGrant)).rejects.toThrow();
        } finally { await fixture.cleanup(); }
    });

    it('applies the latest rules during startup and hot updates without replacing the runtime', async () => {
        const fixture = await createWorker();
        try {
            const initial = fixture.worker.update(enabled);
            await fixture.starting.promise;
            const changed = fixture.worker.update({ ...enabled, rules: 'ask first' });
            fixture.ready.resolve();
            await Promise.all([initial, changed]);
            expect(fixture.worker.getStateFor(undefined).rulesProposal?.rules).toBe('secret');
            expect(fixture.preferences()?.rules).toBe('ask first');
            await fixture.worker.update({ ...enabled, mode: 'rules', autoDecisionLimit: 3 });
            expect(fixture.preferences()).toMatchObject({ mode: 'rules', autoDecisionLimit: 3 });
            expect(fixture.starts).toHaveLength(1);
            expect(fixture.worker.getState()).toMatchObject({ state: 'running', runtimeId: 'run-1' });
        } finally { await fixture.cleanup(); }
    });

    it('never starts the replacement model if supervision was disabled while the previous Agent was stopping', async () => {
        const fixture = await createWorker();
        try {
            fixture.ready.resolve();
            await fixture.worker.update(enabled);
            const replace = fixture.worker.update({ ...enabled, modelId: 'replacement' });
            await fixture.stopping.promise;
            const disable = fixture.worker.update({ ...enabled, enabled: false });
            fixture.release.resolve();
            await Promise.all([replace, disable]);
            expect(fixture.starts.map(item => item.modelId)).toEqual([null]);
            expect(fixture.worker.getState().state).toBe('stopped');
        } finally { await fixture.cleanup(); }
    });
});
