import { beforeEach, describe, expect, it, vi } from 'vitest';

const ioMock = vi.hoisted(() => vi.fn());
vi.mock('socket.io-client', () => ({ io: ioMock }));

const beforeNativeEncrypt = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/encryption/aes', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/encryption/aes')>();
    return { ...actual, encryptAESGCMString: async (...args: Parameters<typeof actual.encryptAESGCMString>) => {
        await beforeNativeEncrypt();
        return await actual.encryptAESGCMString(...args);
    } };
});

const storageMock = vi.hoisted(() => ({
    getState: vi.fn(),
}));

vi.mock('@/sync/domains/state/storage', async () => {
    const { createStorageModuleStub } = await import('@/dev/testkit/mocks/storage');
    return createStorageModuleStub({
    storage: storageMock,
});
});

describe('apiSocket.sessionRPC plaintext sessions', () => {
    beforeEach(() => {
        storageMock.getState.mockReset();
        beforeNativeEncrypt.mockReset();
        beforeNativeEncrypt.mockImplementation(async () => {});
    });

    it('sends plaintext params when session encryptionMode is plain and session encryption is missing', async () => {
        storageMock.getState.mockReturnValue({
            sessions: {
                s1: { id: 's1', encryptionMode: 'plain' },
            },
        });

        const emitWithAck = vi.fn(async () => ({ ok: true, result: { ok: true, value: 123 } }));

        const { apiSocket } = await import('./apiSocket');
        (apiSocket as any).socket = { emitWithAck };
        (apiSocket as any).encryption = { getSessionEncryption: () => null };

        const response = await apiSocket.sessionRPC<{ ok: true; value: number }, { hello: string }>('s1', 'ping', { hello: 'world' });

        expect(emitWithAck).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
                method: 's1:ping',
                params: { hello: 'world' },
            }),
        );
        expect(response).toEqual({ ok: true, value: 123 });
    });

    it.each(['account', 'server'] as const)('does not rebind a real negotiated run start after %s changes during capability acknowledgement', async (change) => {
        storageMock.getState.mockReturnValue({ sessions: { s1: { id: 's1', active: true, encryptionMode: 'plain' } }, settings: {} });
        const { apiSocket } = await import('./apiSocket');
        const { sessionExecutionRunStart } = await import('@/sync/ops/sessionExecutionRuns');
        // Socket acknowledgements/configuration are the network boundary; the ops,
        // scoped transport, capability parser and API socket remain real.
        const transport = apiSocket as unknown as { socket: unknown; config: unknown; encryption: unknown };
        let release!: (reply: unknown) => void;
        let issued!: () => void;
        const firstIssued = new Promise<void>(resolve => { issued = resolve; });
        const newEmit = vi.fn(async () => ({ ok: true, result: { runId: 'new-human-run', callId: 'c', sidechainId: 'c' } }));
        transport.config = { endpoint: 'http://127.0.0.1:31001', token: 'synthetic-A' };
        const oldEmit = async () => { issued(); return await new Promise(resolve => { release = resolve; }); };
        transport.socket = { emitWithAck: oldEmit, timeout: () => ({ emitWithAck: oldEmit }) };
        transport.encryption = { getSessionEncryption: () => null };
        const started = sessionExecutionRunStart('s1', {
            intent: 'delegate', backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
            instructions: 'Synthetic delegation.', permissionMode: 'read_only', retentionPolicy: 'ephemeral',
            runClass: 'bounded', ioMode: 'request_response', waitForCompletion: true,
        });
        await Promise.race([firstIssued, started.then(result => { throw new Error(`Start settled before probe issuance: ${JSON.stringify(result)}`); })]);
        transport.config = { endpoint: change === 'server' ? 'http://127.0.0.1:31002' : 'http://127.0.0.1:31001', token: change === 'account' ? 'synthetic-B' : 'synthetic-A' };
        transport.socket = { emitWithAck: newEmit };
        release({ ok: true, result: { protocolVersion: 1, results: { 'tool.executionRuns': { ok: true, checkedAt: 1, data: { supportsStartAndWait: true } } } } });
        expect(await started).toMatchObject({ ok: false });
        expect(newEmit).not.toHaveBeenCalled();
    });

    it.each(['credentials', 'sessionKey'] as const)('rejects negotiated encrypted starts when %s changes during native encryption', async (change) => {
        storageMock.getState.mockReturnValue({ sessions: { s1: { id: 's1', active: true, encryptionMode: 'e2ee' } }, settings: {} });
        const { Encryption } = await import('@/sync/encryption/encryption');
        const { apiSocket } = await import('./apiSocket');
        const { sessionExecutionRunStart } = await import('@/sync/ops/sessionExecutionRuns');
        const encryption = await Encryption.create(new Uint8Array(32).fill(1));
        await encryption.initializeSessions(new Map([['s1', new Uint8Array(32).fill(2)]]));
        const sessionEncryption = encryption.getSessionEncryption('s1')!;
        const reply = await sessionEncryption.encryptRaw({ protocolVersion: 1, results: { 'tool.executionRuns': { ok: true, checkedAt: 1, data: { supportsStartAndWait: true } } } });
        let release!: () => void;
        let entering!: () => void;
        const entered = new Promise<void>(resolve => { entering = resolve; });
        let encryptions = 0;
        beforeNativeEncrypt.mockImplementation(async () => {
            if (++encryptions === 2) { entering(); await new Promise<void>(resolve => { release = resolve; }); }
        });
        const emit = vi.fn(async () => ({ ok: true, result: reply }));
        const transport = apiSocket as unknown as { socket: unknown; config: unknown; encryption: unknown };
        transport.config = { endpoint: 'http://127.0.0.1:31001', token: 'synthetic-A' };
        transport.encryption = encryption;
        transport.socket = { emitWithAck: emit, timeout: () => ({ emitWithAck: emit }) };
        const started = sessionExecutionRunStart('s1', {
            intent: 'delegate', backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
            instructions: 'Synthetic delegation.', permissionMode: 'read_only', retentionPolicy: 'ephemeral',
            runClass: 'bounded', ioMode: 'request_response', waitForCompletion: true,
        });
        await Promise.race([entered, started.then(result => { throw new Error(`Start settled before crypto: ${JSON.stringify(result)}`); })]);
        if (change === 'credentials') transport.config = { endpoint: 'http://127.0.0.1:31001', token: 'synthetic-B' };
        else await encryption.initializeSessions(new Map([['s1', new Uint8Array(32).fill(3)]]));
        release();
        expect(await started).toMatchObject({ ok: false });
        expect(emit).toHaveBeenCalledTimes(1);
    });

    it.each(['scoped', 'fallback', 'primary-change'] as const)('pins scoped token/crypto and ends negotiation if the primary transport changes (%s)', async (mode) => {
        const changePrimary = mode === 'primary-change';
        storageMock.getState.mockReturnValue({ sessions: { s1: { id: 's1', active: true } }, settings: {} });
        const { installLocalStorageMock } = await import('@/auth/storage/tokenStorage.web.testHelpers');
        const localStorage = installLocalStorageMock();
        vi.stubGlobal('window', { localStorage: globalThis.localStorage });
        const profiles = await import('@/sync/domains/server/serverProfiles');
        const { TokenStorage } = await import('@/auth/storage/tokenStorage');
        const { createServerFetchWithReachabilityProbe, createSocketHarness } = await import('@/dev/testkit');
        const { apiSocket } = await import('./apiSocket');
        const { sessionExecutionRunStart } = await import('@/sync/ops/sessionExecutionRuns');
        const { serverScopedRpcSocketPool } = await import('@/sync/runtime/orchestration/serverScopedRpc/serverScopedRpcSocketPool');
        const { resetServerReachabilitySupervisors } = await import('@/sync/runtime/connectivity/serverReachabilitySupervisorPool');
        const originalServer = profiles.getActiveServerId();
        const target = profiles.upsertServerProfile({ serverUrl: 'http://127.0.0.1:31003', name: 'Synthetic scoped target' });
        const token = `e30.${btoa(JSON.stringify({ sub: 'synthetic-scoped-human' }))}.signature`;
        profiles.setActiveServerId(target.id);
        await TokenStorage.setCredentials({ token });
        profiles.setActiveServerId(mode === 'fallback' ? target.id : originalServer);
        const transport = apiSocket as unknown as { socket: unknown; config: unknown; encryption: unknown };
        transport.config = { endpoint: 'http://127.0.0.1:31001', token: 'synthetic-primary' };
        transport.socket = {};
        transport.encryption = null;
        const events = createSocketHarness<Record<string, unknown>>();
        const calls: string[] = [];
        const emitWithAck = async (_event: string, payload: { method: string }) => {
            calls.push(payload.method);
            if (payload.method.endsWith('capabilities.detect')) {
                profiles.setActiveServerId(target.id);
                await TokenStorage.setCredentials({ token: `e30.${btoa(JSON.stringify({ sub: 'synthetic-new-human' }))}.signature` });
                profiles.setActiveServerId(mode === 'fallback' ? target.id : originalServer);
                if (changePrimary) transport.config = { endpoint: 'http://127.0.0.1:31001', token: 'synthetic-next-primary' };
                return { ok: true, result: { protocolVersion: 1, results: { 'tool.executionRuns': { ok: true, checkedAt: 1, data: { supportsStartAndWait: true } } } } };
            }
            return { ok: true, result: { runId: 'original-scoped-run', callId: 'c', sidechainId: 'c', wait: { ok: true, status: 'succeeded' } } };
        };
        ioMock.mockImplementation((_url, options) => {
            expect(options.auth.token).toBe(token);
            return { connected: true, connect() {}, disconnect() {}, on: events.on, off: events.off, emit: events.emit, emitWithAck, timeout: () => ({ emitWithAck }) };
        });
        vi.stubGlobal('fetch', createServerFetchWithReachabilityProbe(async () => new Response(JSON.stringify({ session: { id: 's1', seq: 1, createdAt: 1, updatedAt: 1, active: true, activeAt: 1, archivedAt: null, metadata: 'synthetic', metadataVersion: 1, agentState: null, agentStateVersion: 0, pendingCount: 0, pendingVersion: 0, encryptionMode: 'plain', dataEncryptionKey: null } }), { status: 200 })));
        try {
            const result = await sessionExecutionRunStart('s1', {
                intent: 'delegate', backendTarget: { kind: 'builtInAgent', agentId: 'codex' }, instructions: 'Synthetic delegation.',
                permissionMode: 'read_only', retentionPolicy: 'ephemeral', runClass: 'bounded', ioMode: 'request_response', waitForCompletion: true,
            }, { serverId: target.id });
            expect(result).toMatchObject(changePrimary ? { ok: false } : { runId: 'original-scoped-run', wait: { status: 'succeeded' } });
            expect(calls).toEqual(changePrimary ? ['s1:capabilities.detect'] : ['s1:capabilities.detect', 's1:execution.run.start']);
        } finally {
            await serverScopedRpcSocketPool.stopAll();
            serverScopedRpcSocketPool.resetForTests();
            await resetServerReachabilitySupervisors();
            await TokenStorage.removeCredentialsForServerUrl(target.serverUrl, { serverId: target.id });
            profiles.setActiveServerId(originalServer);
            profiles.removeServerProfile(target.id);
            vi.unstubAllGlobals();
            localStorage.restore();
        }
    });

    it('fails closed when encryptionMode is not plain and session encryption is missing', async () => {
        storageMock.getState.mockReturnValue({
            sessions: {
                s1: { id: 's1', encryptionMode: 'e2ee' },
            },
        });

        const { apiSocket } = await import('./apiSocket');
        (apiSocket as any).socket = { emitWithAck: vi.fn() };
        (apiSocket as any).encryption = { getSessionEncryption: () => null };

        await expect(apiSocket.sessionRPC('s1', 'ping', { hello: 'world' })).rejects.toThrow('Session encryption not found');
    });

    it('prefers plaintext params when local state reports encryptionMode=plain even if an encryption object exists', async () => {
        storageMock.getState.mockReturnValue({
            sessions: {
                s1: { id: 's1', encryptionMode: 'plain' },
            },
        });

        const emitWithAck = vi.fn(async () => ({ ok: true, result: { ok: true, value: 456 } }));
        const encryptRaw = vi.fn(async () => ({ encrypted: true }));
        const decryptRaw = vi.fn(async () => ({ decrypted: true }));

        const { apiSocket } = await import('./apiSocket');
        (apiSocket as any).socket = { emitWithAck };
        (apiSocket as any).encryption = { getSessionEncryption: () => ({ encryptRaw, decryptRaw }) };

        const response = await apiSocket.sessionRPC<{ ok: true; value: number }, { hello: string }>('s1', 'ping', { hello: 'world' });

        expect(encryptRaw).not.toHaveBeenCalled();
        expect(decryptRaw).not.toHaveBeenCalled();
        expect(emitWithAck).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
                method: 's1:ping',
                params: { hello: 'world' },
            }),
        );
        expect(response).toEqual({ ok: true, value: 456 });
    });

    it('uses socket ack timeouts when session RPC options provide timeoutMs', async () => {
        storageMock.getState.mockReturnValue({
            sessions: {
                s1: { id: 's1', encryptionMode: 'plain' },
            },
        });

        const emitWithAck = vi.fn(async () => ({ ok: true, result: { ok: true, value: 789 } }));
        const timeout = vi.fn(() => ({ emitWithAck }));

        const { apiSocket } = await import('./apiSocket');
        (apiSocket as any).socket = { timeout, emitWithAck: vi.fn() };
        (apiSocket as any).encryption = { getSessionEncryption: () => null };

        const response = await apiSocket.sessionRPC<{ ok: true; value: number }, { hello: string }>(
            's1',
            'ping',
            { hello: 'world' },
            { timeoutMs: 7500 },
        );

        expect(timeout).toHaveBeenCalledWith(7500);
        expect(emitWithAck).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
                method: 's1:ping',
                params: { hello: 'world' },
            }),
        );
        expect(response).toEqual({ ok: true, value: 789 });
    });
});
