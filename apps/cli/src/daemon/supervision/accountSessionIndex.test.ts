import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionListResponseFixture, createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';
import { waitForCondition } from '@/testkit/async/waitFor';
import { createAccountSessionIndex, readSupervisionProgressSessionId } from './accountSessionIndex';

const { httpGet } = vi.hoisted(() => ({ httpGet: vi.fn() }));
// HTTP is the genuine Relay boundary; pagination, decryption, indexing and push routing stay real.
vi.mock('axios', async importOriginal => {
    const actual = await importOriginal<typeof import('axios')>();
    return { ...actual, default: { ...actual.default, get: httpGet } };
});

afterEach(() => { vi.unstubAllEnvs(); httpGet.mockReset(); });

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
        const http = createServer();
        const relay = new Server(http, { transports: ['websocket'] });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const address = http.address();
        if (!address || typeof address === 'string') throw new Error('Fixture has no address');
        const socket = io(`http://127.0.0.1:${address.port}`, { transports: ['websocket'], autoConnect: false, reconnection: false });
        await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); socket.connect(); });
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
        httpGet.mockImplementation(async (rawUrl: string) => {
            const path = new URL(rawUrl).pathname;
            const row = createSessionRecordFixture({ id: 'remote', encryptionMode: 'plain', dataEncryptionKey: null,
                metadata: JSON.stringify({ machineId: 'remote-machine' }), agentState: enabled ? JSON.stringify({ supervision: grant }) : null });
            if (path === '/v2/sessions/remote') return { status: 200, data: { session: row } };
            if (path === '/v2/sessions/next') return { status: 200, data: { session: { ...row, id: 'next', agentState: null } } };
            return { status: 200, data: createSessionListResponseFixture(path === '/v2/sessions' ? [row] : []) };
        });
        const http = createServer();
        const relay = new Server(http, { transports: ['websocket'] });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const address = http.address();
        if (!address || typeof address === 'string') throw new Error('Fixture has no address');
        const socket = io(`http://127.0.0.1:${address.port}`, { transports: ['websocket'], autoConnect: false, reconnection: false });
        await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); socket.connect(); });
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
            // The first push after reconnect may replay the same grant already seen in the page.
            relay.emit('update', { body: { t: 'session-changed', sessionId: 'remote' } });
            relay.emit('update', { body: { t: 'new-session', id: 'next' } });
            await waitForCondition(() => index.has('next'), { label: 'replay drained', timeoutMs: 5_000 });
            expect(scheduled).toEqual(['remote']);
            await reconnect(false);
            expect(index.supervision('remote')).toBeNull();
            expect(scheduled).toEqual(['remote']);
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
