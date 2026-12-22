import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionListResponseFixture, createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';
import { waitForCondition } from '@/testkit/async/waitFor';
import { createAccountSessionIndex, readSupervisionProgressSessionId, type SupervisionChange } from './accountSessionIndex';
import { createSupervisionReports } from './supervisionReports';

const { httpGet } = vi.hoisted(() => ({ httpGet: vi.fn() }));
// HTTP is the genuine Relay boundary; pagination, decryption, indexing and push routing stay real.
vi.mock('axios', async importOriginal => {
    const actual = await importOriginal<typeof import('axios')>();
    return { ...actual, default: { ...actual.default, get: httpGet } };
});

afterEach(() => { vi.unstubAllEnvs(); httpGet.mockReset(); });

async function connectRelay() {
    const http = createServer();
    const relay = new Server(http, { transports: ['websocket'] });
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fixture has no address');
    const socket = io(`http://127.0.0.1:${address.port}`, { transports: ['websocket'], autoConnect: false, reconnection: false });
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); socket.connect(); });
    return { socket, relay };
}

describe('account supervision index', () => {
    it('loads both listing families across machines, consumes narrow pushes and ignores presence without reading transcripts', async () => {
        // Public environment input disables optional settings reads for this index-only fixture.
        vi.stubEnv('HAPPIER_ACCOUNT_SETTINGS_MODE', 'never');
        const row = (id: string, machineId: string, title: string, archivedAt: number | null = null) => createSessionRecordFixture({
            id, encryptionMode: 'plain', dataEncryptionKey: null, archivedAt,
            metadata: JSON.stringify({ machineId, summary: { text: title } }),
        });
        const first = row('machine-A', 'A', 'First');
        const second = { ...row('machine-B', 'B', 'Second'), metadata: JSON.stringify({ machineId: 'B', supervisionSessionV1: true }) };
        const archived = row('archived-C', 'C', 'Archive', 10);
        const archivedLater = row('archived-D', 'D', 'Older archive', 5);
        const updated = { ...row('machine-B', 'B', 'Changed result'), metadataVersion: 2, agentStateVersion: 2 };
        const added = row('new-target', 'other-machine', 'New result');
        let exactReads = 0;
        let restored = false;
        httpGet.mockImplementation(async (rawUrl: string, options?: { params?: { cursor?: string } }) => {
            const url = new URL(rawUrl).pathname;
            if (!restored && url.endsWith('/v2/sessions/archived')) {
                if (!options?.params?.cursor) return { status: 200, data: createSessionListResponseFixture([
                    row('moving', 'C', 'Soon restored', 15),
                ], { hasNext: true, nextCursor: 'moving' }) };
                restored = true;
                return { status: 400, data: { error: 'Invalid cursor format' } };
            }
            if (url.endsWith('/v2/sessions/archived')) return { status: 200, data: options?.params?.cursor
                ? createSessionListResponseFixture([archivedLater]) : createSessionListResponseFixture([archived], { hasNext: true, nextCursor: 'archive-later' }) };
            if (url.endsWith('/v2/sessions')) return { status: 200, data: options?.params?.cursor
                ? createSessionListResponseFixture([second]) : createSessionListResponseFixture(restored ? [first, row('moving', 'C', 'Restored')] : [first], { hasNext: true, nextCursor: 'normal-later' }) };
            if (url.endsWith('/v2/sessions/machine-B')) {
                exactReads += 1;
                return { status: 200, data: { session: exactReads === 1 ? updated : { ...updated,
                    agentStateVersion: 3, agentState: JSON.stringify({ capabilities: { inFlightSteerStateAt: 200 } }) } } };
            }
            if (url.endsWith('/v2/sessions/new-target')) return { status: 200, data: { session: added } };
            throw new Error(`Unexpected fixture HTTP request: ${url}`);
        });
        const { socket, relay } = await connectRelay();
        const controller = new AbortController();
        const changes: string[] = [];
        const index = createAccountSessionIndex({ credentials: { token: 'fixture-token', encryption: { type: 'legacy', secret: new Uint8Array(32) } }, socket, signal: controller.signal,
            onChange: id => changes.push(id), onSnapshotComplete: () => {} });
        try {
            await index.ready;
            expect(index.isComplete()).toBe(true);
            expect(index.currentSession('machine-B')?.supervisionSessionV1).toBe(true);
            expect(index.values().map(session => session.id).sort()).toEqual(['archived-C', 'archived-D', 'machine-A', 'machine-B', 'moving']);
            expect(index.values().find(session => session.id === 'moving')?.archivedAt).toBeNull();
            relay.emit('update', { body: { t: 'update-session', id: 'machine-B', metadata: { value: updated.metadata, version: 2 } } });
            await waitForCondition(() => changes.length === 1, { label: 'meaningful session update materialized', timeoutMs: 5_000 });
            expect(index.values().find(session => session.id === 'machine-B')?.title).toBe('Changed result');
            relay.emit('update', { body: { t: 'update-session', id: 'machine-B', activeAt: 100 } });
            relay.emit('update', { body: { t: 'update-session', id: 'machine-B', metadata: { value: updated.metadata, version: 2 } } });
            relay.emit('update', { body: { t: 'new-session', id: 'new-target' } });
            await waitForCondition(() => index.has('new-target'), { label: 'new account session materialized after duplicate and heartbeat', timeoutMs: 5_000 });
            expect(changes).toEqual(['machine-B', 'new-target']);
            expect(httpGet.mock.calls.some(([url]) => String(url).includes('/messages'))).toBe(false);
            expect(httpGet.mock.calls.filter(([url]) => ['/v2/sessions', '/v2/sessions/archived'].includes(new URL(String(url)).pathname))).toHaveLength(8);
            index.stop();
            expect(index.isComplete()).toBe(false);
            expect(index.values()).toHaveLength(6);
        } finally {
            index.stop(); controller.abort(); socket.disconnect();
            await new Promise<void>(resolve => relay.close(() => resolve()));
        }
    });

    it('discovers a grant missed while disconnected and drops it after offline revocation without fetching individual sessions', async () => {
        vi.stubEnv('HAPPIER_ACCOUNT_SETTINGS_MODE', 'never');
        const grant = { supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime', processingRequestIds: [] };
        let enabled = false;
        let seq = 0;
        const work = { v: 1, backendId: 'claude', updatedAt: 1, items: [
            { id: 'one', kind: 'todo', origin: 'vendor', title: 'Test', status: 'complete', updatedAt: 1 },
        ] };
        let truncated = false;
        httpGet.mockImplementation(async (rawUrl: string) => {
            const path = new URL(rawUrl).pathname;
            const row = createSessionRecordFixture({ id: 'remote', encryptionMode: 'plain', dataEncryptionKey: null,
                machineId: 'remote-machine', share: null, seq, meaningfulActivityAt: seq, pendingCount: seq,
                metadata: JSON.stringify({ machineId: 'remote-machine', path: '/repo', sessionWorkStateV1: truncated
                    ? { ...work, truncated: { reason: 'provider_limit' } } : work }),
                agentState: enabled ? JSON.stringify({ supervision: grant }) : null });
            if (path === '/v2/sessions/remote') return { status: 200, data: { session: row } };
            if (path === '/v2/sessions/next') return { status: 200, data: { session: { ...row, id: 'next', agentState: null } } };
            return { status: 200, data: createSessionListResponseFixture(path === '/v2/sessions' ? [row] : []) };
        });
        const { socket, relay } = await connectRelay();
        const controller = new AbortController();
        const scheduled: string[] = [];
        let snapshots = 0;
        const index = createAccountSessionIndex({ credentials: { token: 'fixture', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
            socket, signal: controller.signal, onSnapshotComplete: () => { snapshots++; },
            onChange: id => { if (index.isComplete() && index.supervision(id)?.enabled) scheduled.push(id); } });
        const reconnect = async (next: boolean) => {
            socket.disconnect();
            expect(index.isComplete()).toBe(false);
            enabled = next;
            const before = snapshots;
            socket.connect();
            await waitForCondition(() => snapshots > before, { label: 'reconnected snapshot', timeoutMs: 5_000 });
        };
        try {
            await index.ready;
            await reconnect(true);
            expect(scheduled).toEqual(['remote']);
            expect(index.supervision('remote')).toEqual(grant);
            await reconnect(true);
            expect(httpGet.mock.calls.every(([url]) => ['/v2/sessions', '/v2/sessions/archived'].includes(new URL(url).pathname))).toBe(true);
            // A supervisor's own follow-up changes message/queue counters without changing the work.
            seq++;
            relay.emit('update', { body: { t: 'session-changed', sessionId: 'remote' } });
            relay.emit('update', { body: { t: 'new-message', sid: 'remote' } });
            relay.emit('update', { body: { t: 'message-updated', sid: 'remote' } });
            relay.emit('update', { body: { t: 'new-session', id: 'next' } });
            await waitForCondition(() => index.has('next'), { label: 'replay drained', timeoutMs: 5_000 });
            expect(scheduled).toEqual(['remote']);
            truncated = true;
            await reconnect(true);
            expect(scheduled).toEqual(['remote', 'remote']);
            expect(index.progress('remote')?.workState).toMatchObject({ truncated: { reason: 'provider_limit' } });
            await reconnect(false);
            expect(index.supervision('remote')).toBeNull();
            expect(index.progress('remote')).toBeUndefined();
            expect(scheduled).toEqual(['remote', 'remote']);
        } finally {
            index.stop(); controller.abort(); socket.disconnect();
            await new Promise<void>(resolve => relay.close(() => resolve()));
        }
    });

    it('reports only live owned takeovers per machine and directory, with incomplete coverage and one review reminder per completion', async () => {
        vi.stubEnv('HAPPIER_ACCOUNT_SETTINGS_MODE', 'never');
        const grant = { supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime', processingRequestIds: [] };
        const row = (id: string, machineId: string, status: string | null, path = '/repo', taskId = 'one') => createSessionRecordFixture({
            id, machineId, encryptionMode: 'plain', share: null, active: true,
            metadata: JSON.stringify({ machineId, path, summary: { text: id }, sessionWorkStateV1: status ? {
                v: 1, backendId: 'claude', updatedAt: 1, items: [
                    { id: taskId, kind: 'todo', origin: 'vendor', title: 'private task', status, updatedAt: 1 },
                ],
            } : undefined }),
            agentState: JSON.stringify({ supervision: grant }),
        });
        const privateRow = row('private', 'A', 'complete');
        const failure = { v: 1, scope: 'primary_session', status: 'failed', source: 'usage_limit', code: 'limited',
            occurredAt: 21, sanitizedPreview: 'private runtime details' } as const;
        const rows: ReturnType<typeof row>[] = [row('one', 'A', 'complete'), row('two', 'A', null),
            { ...row('three', 'B', 'blocked'), latestTurnStatus: 'failed', lastRuntimeIssue: failure, pendingUserActionRequestCount: 1,
                agentState: JSON.stringify({ supervision: grant, requests: { question: { occurrenceId: 'private request' } } }) },
            row('four', 'B', 'complete', '/other'),
            { ...privateRow, agentState: null }, { ...privateRow, id: 'shared', share: { accessLevel: 'edit', canApprovePermissions: true } },
            { ...privateRow, id: 'unknown-owner', share: undefined },
            { ...privateRow, id: 'other', agentState: JSON.stringify({ supervision: { ...grant, supervisorSessionId: 'another' } }) },
            { ...privateRow, id: 'old', agentState: JSON.stringify({ supervision: { ...grant, supervisorRuntimeId: 'previous' } }) },
            { ...privateRow, id: 'supervisor' }, { ...privateRow, id: 'archived', archivedAt: 10 },
            { ...privateRow, id: 'supervisor2', metadata: JSON.stringify({ machineId: 'A', supervisionSessionV1: true }) },
        ];
        httpGet.mockImplementation(async (url: string) => {
            const path = new URL(url).pathname;
            if (path === '/v2/sessions' || path === '/v2/sessions/archived') return { status: 200, data: createSessionListResponseFixture(
                rows.filter(r => Boolean(r.archivedAt) === path.endsWith('archived'))) };
            const session = rows.find(r => path === `/v2/sessions/${r.id}`);
            if (!session) throw new Error('Unexpected read');
            return { status: 200, data: { session } };
        });
        const { socket, relay } = await connectRelay();
        const controller = new AbortController();
        const changed = new Map<string, SupervisionChange>();
        const index = createAccountSessionIndex({ credentials: { token: 'fixture', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
            socket, signal: controller.signal, onChange: (id, reason) => changed.set(id, reason), onSnapshotComplete: () => {} });
        const verify = vi.fn(async (id: string) => index.progress(id)!);
        const options = { index, runtimeId: 'runtime', supervisorSessionId: 'supervisor', verify };
        const reports = createSupervisionReports(options);
        const update = async (position: number, status: string, replacement?: ReturnType<typeof row>) => {
            const before = rows[position]!;
            rows[position] = replacement ?? row(before.id, before.machineId!, status);
            changed.clear();
            relay.emit('update', { body: { t: 'session-changed', sessionId: before.id } });
            await waitForCondition(() => changed.has(before.id), { label: 'checklist materialized', timeoutMs: 5_000 });
        };
        try {
            await index.ready;
            const overview = await reports.read();
            expect(JSON.stringify(overview)).not.toContain('private');
            expect(verify.mock.calls.map(([id]) => id).sort()).toEqual(['four', 'one', 'three', 'two']);
            expect(overview.projects).toMatchObject([
                { machineId: 'A', path: '/repo', checklist: { done: 1, total: 1, unknownSessions: 1, percent: null } },
                { machineId: 'B', path: '/repo', checklist: { blocked: 1, percent: 0 },
                    sessions: [{ pendingRequests: 1, questions: 1, turn: 'failed', lastIssue: { source: 'usage_limit', occurredAt: 21 } }] },
                { machineId: 'B', path: '/other', checklist: { percent: 100 } },
            ]);
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            verify.mockClear();
            const managed = createSupervisionReports({ ...options, managedMachineId: 'A' });
            expect((await managed.read()).projects).toHaveLength(1);
            expect(verify.mock.calls.map(([id]) => id)).toEqual(['one', 'two']);
            await update(1, 'complete');
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(2, 'complete');
            verify.mockRejectedValueOnce(new Error('access lost'));
            const partial = await reports.read();
            expect(partial).toMatchObject({ complete: false, checklist: { percent: null } });
            expect(JSON.stringify(partial)).not.toContain('"one"');
            expect(partial.projects[0]).toMatchObject({ machineId: 'A', complete: false, checklist: { percent: null } });
            expect(partial.projects[1]).toMatchObject({ machineId: 'B', complete: true, checklist: { percent: 100 } });
            // The exact target read can see an update before the account push arrives.
            verify.mockImplementationOnce(async id => ({ ...index.progress(id)!, workState: undefined }));
            expect(await reports.notification(changed)).toMatchObject({ remindHumanReview: false, checklist: { percent: null } });
            verify.mockImplementationOnce(async id => ({ ...index.progress(id)!, turn: 'failed' as const }));
            expect((await reports.notification(changed))?.remindHumanReview, 'failed despite complete checklist').toBe(false);
            expect((await reports.notification(changed))?.remindHumanReview).toBe(true);
            expect(await reports.notification(new Map([['supervisor', 'progress'], ['old', 'progress']]))).toBeNull();
            for (const live of [
                { turn: 'failed' }, { turn: 'cancelled' }, { turn: 'in_progress' }, { permissions: 1 },
                { questions: 1 }, { pendingMessages: 1 }, { pendingRequests: 1 }, { blockedMessages: 1 }, { running: true },
                { lastIssue: { source: 'usage_limit', occurredAt: 21 } },
            ] as const) {
                verify.mockImplementationOnce(async id => ({ ...index.progress(id)!, ...live }));
                expect((await reports.notification(changed))?.remindHumanReview, JSON.stringify(live)).toBe(false);
                expect((await reports.notification(changed))?.remindHumanReview, 'recovered').toBe(true);
                expect((await reports.notification(changed))?.remindHumanReview, 'duplicate').toBe(false);
            }
            await update(1, 'complete', { ...rows[1]!, pendingCount: 1, thinking: true });
            expect(index.progress(rows[1]!.id)).toMatchObject({ pendingMessages: 1 });
            await update(1, 'complete', { ...rows[1]!, thinking: false });
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(1, 'complete');
            expect((await reports.notification(changed))?.remindHumanReview).toBe(true);
            // A follow-up consumed without a new result must not echo back into the model.
            changed.clear();
            rows[1] = { ...rows[1]!, pendingCount: 1 };
            relay.emit('update', { body: { t: 'pending-changed', sid: 'two' } });
            await waitForCondition(() => index.progress('two')?.pendingMessages === 1, { label: 'follow-up queued', timeoutMs: 5_000 });
            expect(changed.size).toBe(0);
            await update(1, 'complete');
            expect.soft(await reports.notification(changed), 'queue echo').toBeNull();

            // Only the queue changes between the last online result and the reconnect snapshot.
            await update(1, 'complete', { ...row('two', 'A', 'complete', '/repo', 'offline-result'), pendingCount: 1 });
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            changed.clear();
            socket.disconnect();
            rows[1] = { ...rows[1]!, pendingCount: 0 };
            socket.connect();
            await waitForCondition(() => index.isComplete(), { label: 'queue refreshed on reconnect', timeoutMs: 5_000 });
            expect(index.progress('two')?.pendingMessages).toBe(0);
            expect((await reports.notification(changed))?.remindHumanReview, 'drained offline').toBe(true);
            await update(1, 'complete', { ...rows[1]!, thinking: true });
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(1, 'complete');
            expect((await reports.notification(changed))?.remindHumanReview).toBe(true);
            await update(1, 'complete', row('two', 'A', 'complete', '/repo', 'second-checklist'));
            expect((await reports.notification(changed))?.remindHumanReview).toBe(true);
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(1, 'complete', row('two', 'A', 'complete', '  '));
            const unknownProject = await reports.read();
            expect(unknownProject).toMatchObject({ complete: false, checklist: { percent: null } });
            expect(unknownProject.projects.find(project => project.path === null)).toMatchObject({ complete: false, checklist: { percent: null } });
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(1, 'active');
            expect((await reports.notification(changed))?.remindHumanReview).toBe(false);
            await update(1, 'complete');
            expect((await reports.notification(changed))?.remindHumanReview).toBe(true);
            verify.mockImplementationOnce(async id => {
                rows[0] = { ...rows[0]!, seq: 2, updatedAt: 42 };
                relay.emit('update', { body: { t: 'new-message', sid: 'one' } });
                await waitForCondition(() => index.currentSession('one')?.updatedAt === 42, { label: 'message replay', timeoutMs: 5_000 });
                return index.progress(id)!;
            });
            expect((await reports.read()).complete).toBe(true);
            rows[0] = { ...rows[0]!, agentState: '{', updatedAt: 43 };
            relay.emit('update', { body: { t: 'session-changed', sessionId: 'one' } });
            await waitForCondition(() => index.currentSession('one')?.updatedAt === 43, { label: 'unreadable grant', timeoutMs: 5_000 });
            expect(await reports.read()).toMatchObject({ complete: false, checklist: { percent: null } });
            await update(0, 'complete');
            expect((await reports.read()).complete).toBe(true);
            verify.mockImplementationOnce(async id => {
                const prior = index.progress(id)!;
                socket.disconnect();
                return prior;
            });
            expect(await reports.read()).toMatchObject({ complete: false, projects: [], checklist: { percent: null } });
        } finally {
            index.stop(); controller.abort(); socket.disconnect();
            await new Promise<void>(resolve => relay.close(() => resolve()));
        }
    });

    it('rejects heartbeat/read-receipt/account changes as model progress while preserving actual ready and request events', () => {
        for (const body of [
            { t: 'update-session', id: 'target', activeAt: 1 },
            { t: 'update-session', id: 'target', lastViewedSessionSeq: 2 },
            { t: 'update-machine', machineId: 'machine' },
            { t: 'account-settings-changed', settingsVersion: 2 },
        ]) expect(readSupervisionProgressSessionId({ body })).toBeNull();
        expect(readSupervisionProgressSessionId({ body: { t: 'update-session', id: 'target', pendingPermissionRequestCount: 1 } })).toBe('target');
        expect(readSupervisionProgressSessionId({ body: { t: 'update-session', id: 'target', latestReadyEventSeq: 10 } })).toBe('target');
    });
});
