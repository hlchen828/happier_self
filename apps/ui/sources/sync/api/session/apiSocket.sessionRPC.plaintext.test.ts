import { DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, DAEMON_SUPERVISION_STATUS_RPC_METHOD } from '@happier-dev/protocol/socketRpc';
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

    it('encrypts a shared browser opt-in for the exact session and preserves a mode conflict', async () => {
        const { Encryption } = await import('@/sync/encryption/encryption');
        const { apiSocket } = await import('./apiSocket');
        const { requestSessionBrowser } = await import('./browserApi');
        const encryption = await Encryption.create(Uint8Array.from({ length: 32 }, () => 1));
        await encryption.initializeMachines(new Map([['m1', Uint8Array.from({ length: 32 }, () => 2)]]));
        const machine = encryption.getMachineEncryption('m1')!;
        const command = { action: 'open', sharedLogin: true } as const;
        const conflict = { ok: false, error: 'mode-conflict' };
        const emitWithAck = async (_event: string, data: { params: string }) => {
            expect(data).toMatchObject({ method: 'm1:daemon.browser.v1', requestId: expect.any(String),
                authorization: { kind: 'session.write', sessionId: 's1' }, params: expect.any(String) });
            expect(await machine.decryptRaw(data.params)).toEqual({ sessionId: 's1', source: 'user', command });
            return { ok: true, result: await machine.encodeRpcPayload(conflict) };
        };
        const transport = apiSocket as unknown as { socket: unknown; encryption: unknown };
        transport.socket = { connected: true, id: 'online', timeout: () => ({ emitWithAck }) };
        transport.encryption = encryption;
        await expect(requestSessionBrowser({ sessionId: 's1', machineId: 'm1', command, isCurrent: () => true })).resolves.toEqual(conflict);
    });

    it('connects manually to workbench.20261215.02 without repeating the AI grant or changing the login scope', async () => {
        const { Encryption } = await import('@/sync/encryption/encryption');
        const { apiSocket } = await import('./apiSocket');
        const { requestSessionBrowser } = await import('./browserApi');
        const encryption = await Encryption.create(new Uint8Array(32).fill(1));
        await encryption.initializeMachines(new Map([['m1', new Uint8Array(32).fill(2)]]));
        const machine = encryption.getMachineEncryption('m1')!;
        const seen: unknown[] = [];
        const emitWithAck = async (_event: string, data: { params: string }) => {
            seen.push(await machine.decryptRaw(data.params));
            // The .02 daemon rejects unknown open fields before creating a workspace.
            const reply = seen.length === 1 ? { ok: false, error: 'forbidden' } : {
                ok: true, sharedLogin: true, control: 'user', revision: 'r', controllerAccountId: 'owner',
                activeTab: 't', tabs: [{ id: 't', title: '' }], url: 'about:blank',
            };
            return { ok: true, result: await machine.encodeRpcPayload(reply) };
        };
        const transport = apiSocket as unknown as { socket: unknown; encryption: unknown };
        transport.socket = { connected: true, id: 'online', timeout: () => ({ emitWithAck }) };
        transport.encryption = encryption;
        const command = { action: 'open', sharedLogin: true, initialControl: 'agent' } as const;
        await expect(requestSessionBrowser({ sessionId: 's1', machineId: 'm1', command, isCurrent: () => true })).resolves.toMatchObject({ control: 'user' });
        expect(seen).toEqual([{ source: 'user', sessionId: 's1', command },
            { source: 'user', sessionId: 's1', command: { action: 'open', sharedLogin: true } }]);
    });

    describe.each(['browser', 'supervision', 'inspection', 'cancelInspection'])('%s input', (kind) => {
        it.each(['offline', 'reconnected', 'new-key', 'plaintext'] as const)('never queues or retargets input after %s', async (change) => {
            const { Encryption } = await import('@/sync/encryption/encryption');
            const { apiSocket } = await import('./apiSocket');
            const { requestSessionBrowser } = await import('./browserApi');
            const encryption = await Encryption.create(new Uint8Array(32).fill(1));
            await encryption.initializeMachines(new Map([['m1', new Uint8Array(32).fill(2)]]),
                change === 'plaintext' ? { plainMachineIds: new Set(['m1']) } : undefined);
            const emit = vi.fn(async () => ({ ok: false }));
            const socket = { connected: true, id: 'first', emitWithAck: emit, timeout: () => ({ emitWithAck: emit }) };
            const transport = apiSocket as unknown as { socket: unknown; encryption: unknown };
            transport.socket = socket;
            transport.encryption = encryption;
            beforeNativeEncrypt.mockImplementationOnce(async () => {
                if (change === 'offline') socket.connected = false;
                if (change === 'reconnected') socket.id = 'second';
                if (change === 'new-key') await encryption.initializeMachines(new Map([['m1', new Uint8Array(32).fill(3)]]));
            });
            const request = kind === 'browser'
                ? requestSessionBrowser({ sessionId: 's1', machineId: 'm1', revision: 'rev',
                    command: { action: 'text', text: 'example' }, isCurrent: () => true })
                : kind === 'cancelInspection' ? apiSocket.machineRPC('m1', DAEMON_SUPERVISION_STATUS_RPC_METHOD, { cancelInspect: { requestId: 'private' } }, { timeoutMs: 5000 })
                : kind === 'inspection' ? apiSocket.machineRPC('m1', DAEMON_SUPERVISION_STATUS_RPC_METHOD, { inspect: { targets: [] } }, { timeoutMs: 5000 })
                : apiSocket.machineRPC('m1', DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, { rules: 'private' }, { timeoutMs: 5000 });
            await expect(request).rejects.toThrow();
            expect(emit).not.toHaveBeenCalled();
        });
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
