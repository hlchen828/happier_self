import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { io as connectSocket, type Socket as ClientSocket } from 'socket.io-client';
import type { Server as SocketServer } from 'socket.io';
import { startSocket } from '../../socket';
import { privateSupervisionSessionTag, SOCKET_RPC_EVENTS, SUPERVISION_MANAGED_CHECK_RPC_METHOD, SUPERVISION_RUNTIME_BIND_RPC_METHOD, SUPERVISION_RUNTIME_RELEASE_RPC_METHOD } from '@happier-dev/protocol/socketRpc';
import { RPC_METHODS, SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';
import { createFakeSocket, triggerSocketHandler } from '../../testkit/socketHarness';
import { rpcHandler } from '../../socket/rpcHandler';
import type { Socket as ServerSocket } from 'socket.io';

// Redis I/O is the boundary; resource decisions still use the real SQLite database.
const redisBoundary = vi.hoisted(() => ({ hmget: vi.fn(), eval: vi.fn() }));
vi.mock('@/storage/redis/redis', () => ({ getRedisClient: () => redisBoundary }));

// Capture the real network server only to close the transport this test starts.
const transport = vi.hoisted(() => ({ server: null as SocketServer | null }));
vi.mock('socket.io', async (importOriginal) => {
    const actual = await importOriginal<typeof import('socket.io')>();
    return { ...actual, Server: class extends actual.Server {
        constructor(...args: ConstructorParameters<typeof actual.Server>) { super(...args); transport.server = this; }
    } };
});
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import tweetnacl from 'tweetnacl';
import * as privacyKit from 'privacy-kit';
import { createAccountContentPublicKeyBindingMessage } from '@happier-dev/protocol';
import { db } from '@/storage/db';
import { buildAccountSettingsChangedUpdate, buildNewMessageUpdate, eventRouter } from '@/app/events/eventRouter';
import { disableAccount } from '@/app/auth/accountDisable';
import { createLightSqliteHarness, type LightSqliteHarness } from '@/testkit/lightSqliteHarness';
import { enableAuthentication } from '../../utils/enableAuthentication';
import { authRoutes } from '../auth/authRoutes';
import { accountRoutes } from './accountRoutes';
import { machinesRoutes } from '../machines/machinesRoutes';
import { sessionRoutes } from '../session/sessionRoutes';

function identity() {
    const signing = tweetnacl.sign.keyPair();
    const content = tweetnacl.box.keyPair();
    const challenge = randomBytes(32);
    return {
        signing, content,
        publicKey: privacyKit.encodeHex(new Uint8Array(signing.publicKey)),
        body: {
            publicKey: privacyKit.encodeBase64(new Uint8Array(signing.publicKey)),
            challenge: privacyKit.encodeBase64(challenge),
            signature: privacyKit.encodeBase64(new Uint8Array(tweetnacl.sign.detached(challenge, signing.secretKey))),
            contentPublicKey: privacyKit.encodeBase64(new Uint8Array(content.publicKey)),
            contentPublicKeySig: privacyKit.encodeBase64(new Uint8Array(tweetnacl.sign.detached(
                createAccountContentPublicKeyBindingMessage(content.publicKey), signing.secretKey,
            ))),
        },
    };
}

function envelope(key: Uint8Array, recipientPublicKey: Uint8Array): string {
    const ephemeral = tweetnacl.box.keyPair();
    const nonce = randomBytes(tweetnacl.box.nonceLength);
    const cipher = tweetnacl.box(key, nonce, recipientPublicKey, ephemeral.secretKey);
    const bytes = new Uint8Array(1 + ephemeral.publicKey.length + nonce.length + cipher.length);
    bytes.set(ephemeral.publicKey, 1);
    bytes.set(nonce, 1 + ephemeral.publicKey.length);
    bytes.set(cipher, 1 + ephemeral.publicKey.length + nonce.length);
    return privacyKit.encodeBase64(bytes);
}

function openEnvelope(value: string, privateKey: Uint8Array): Uint8Array | null {
    const bytes = privacyKit.decodeBase64(value);
    return tweetnacl.box.open(bytes.subarray(57), bytes.subarray(33, 57), bytes.subarray(1, 33), privateKey);
}

// Exercise real auth, persistence, resource routing and asymmetric envelopes; the database is disposable.
describe('managed machine accounts (real SQLite and authenticated HTTP)', () => {
    let harness: LightSqliteHarness;
    const administrator = identity();
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    let address: string;
    const clients: ClientSocket[] = [];
    async function connect(token: string, clientType: 'user-scoped' | 'machine-scoped' | 'session-scoped' = 'user-scoped', machineId?: string, sessionId?: string) {
        const socket = connectSocket(address, { path: '/v1/updates', transports: ['websocket'], autoConnect: false, reconnection: false,
            auth: { token, clientType, ...(machineId ? { machineId } : {}), ...(sessionId ? { sessionId } : {}) } });
        clients.push(socket);
        await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); socket.connect(); });
        return socket;
    }

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: 'happier-managed-accounts-', initAuth: true, initEncrypt: true,
            env: { HAPPIER_ADMIN_PUBLIC_KEY: administrator.publicKey, HAPPIER_SOCKET_ADAPTER: 'memory' },
        });
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        const typed = app as unknown as Parameters<typeof enableAuthentication>[0];
        enableAuthentication(typed);
        authRoutes(typed);
        accountRoutes(typed);
        machinesRoutes(typed);
        sessionRoutes(typed);
        startSocket(typed);
        address = await app.listen({ host: '127.0.0.1', port: 0 });
    }, 120_000);

    afterAll(async () => {
        for (const client of clients) client.disconnect();
        if (transport.server) await new Promise<void>((resolve) => transport.server!.close(() => resolve()));
        await app.close(); await harness?.close();
    });

    it('creates independent invited identities, shares exactly one machine, and revokes old tokens', async () => {
        const rootLogin = await app.inject({ method: 'POST', url: '/v1/auth', payload: administrator.body });
        expect(rootLogin.statusCode, rootLogin.body).toBe(200);
        const rootToken = rootLogin.json<{ token: string }>().token;
        const rootHeaders = { authorization: `Bearer ${rootToken}` };
        const root = await db.account.findUniqueOrThrow({ where: { publicKey: administrator.publicKey } });
        expect((await app.inject({ method: 'GET', url: '/v1/account/access', headers: rootHeaders })).json()).toMatchObject({ managed: true, role: 'admin' });

        const outsider = identity();
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: outsider.body })).statusCode).toBe(403);

        async function invite(kind: 'member' | 'machine', name: string, machineIds?: string[]) {
            const response = await app.inject({ method: 'POST', url: '/v1/account/invites', headers: rootHeaders,
                payload: { kind, name, expiresAt: Date.now() + 60_000, ...(machineIds ? { machineIds } : {}) } });
            expect(response.statusCode).toBe(200);
            return response.json<{ id: string; token: string }>();
        }
        async function join(kind: 'member' | 'machine', name: string, machineIds?: string[]) {
            const person = identity();
            const invitation = await invite(kind, name, machineIds);
            const joined = await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...person.body, inviteToken: invitation.token } });
            expect(joined.statusCode).toBe(200);
            const token = joined.json<{ token: string }>().token;
            const account = await db.account.findUniqueOrThrow({ where: { publicKey: person.publicKey } });
            const replay = await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...identity().body, inviteToken: invitation.token } });
            expect(replay.statusCode).toBe(403);
            return { ...person, id: account.id, token, headers: { authorization: `Bearer ${token}` } };
        }
        const machineA = await join('machine', 'machine A');
        const machineB = await join('machine', 'machine B');
        const machineAId = randomUUID();
        const machineBId = randomUUID();
        const machineKey = new Uint8Array(randomBytes(32));
        const otherKey = new Uint8Array(randomBytes(32));
        const sessionKey = new Uint8Array(randomBytes(32));
        const machineAOwnerEnvelope = envelope(machineKey, machineA.content.publicKey);
        const machineBOwnerEnvelope = envelope(otherKey, machineB.content.publicKey);
        expect((await app.inject({ method: 'POST', url: '/v1/machines', headers: machineA.headers,
            payload: { id: machineAId, metadata: 'encrypted-machine-a', dataEncryptionKey: machineAOwnerEnvelope } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: '/v1/machines', headers: machineB.headers,
            payload: { id: machineBId, metadata: 'encrypted-machine-b', dataEncryptionKey: machineBOwnerEnvelope } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: '/v1/machines', headers: machineA.headers,
            payload: { id: randomUUID(), metadata: 'duplicate', dataEncryptionKey: machineAOwnerEnvelope } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'GET', url: `/v1/machines/${machineBId}`, headers: machineA.headers })).statusCode).toBe(404);
        expect((await app.inject({ method: 'GET', url: '/v1/account/members', headers: machineA.headers })).statusCode).toBe(403);

        const sessionResponse = await app.inject({ method: 'POST', url: '/v1/sessions', headers: machineA.headers,
            payload: { tag: randomUUID(), metadata: 'encrypted-session-a', machineId: machineAId,
                dataEncryptionKey: envelope(sessionKey, machineA.content.publicKey) } });
        expect(sessionResponse.statusCode).toBe(200);
        const sessionId = sessionResponse.json<{ session: { id: string } }>().session.id;
        expect((await app.inject({ method: 'POST', url: '/v1/sessions', headers: machineA.headers,
            payload: { tag: randomUUID(), metadata: 'spoofed', machineId: machineBId,
                dataEncryptionKey: envelope(sessionKey, machineA.content.publicKey) } })).statusCode).toBe(403);

        const daemonBeforeJoin = await connect(machineA.token, 'machine-scoped', machineAId);
        const assignmentHint = new Promise<unknown>((resolve) => daemonBeforeJoin.once('update', resolve));
        const alice = await join('member', 'first member', [machineAId, machineAId]);
        expect(await db.machineGrant.findMany({ where: { accountId: alice.id } })).toEqual([
            expect.objectContaining({ machineId: machineAId, dataEncryptionKey: null }),
        ]);
        expect(await assignmentHint).toMatchObject({ body: { t: 'managed-access-changed', machineId: machineAId } });
        daemonBeforeJoin.disconnect();
        const alicePending = (await app.inject({ method: 'GET', url: '/v1/machines', headers: alice.headers })).json();
        expect(alicePending).toEqual([expect.objectContaining({ id: machineAId, managed: true, managedAccessStatus: 'pending', dataEncryptionKey: null })]);
        expect((await app.inject({ method: 'GET', url: `/v2/sessions/${sessionId}`, headers: alice.headers })).statusCode).toBe(404);
        const changesBeforeRetry = await db.accountChange.findMany({ where: { accountId: { in: [alice.id, machineA.id] } } });
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: alice.body })).statusCode).toBe(200);
        expect(await db.accountChange.findMany({ where: { accountId: { in: [alice.id, machineA.id] } } })).toEqual(changesBeforeRetry);
        const bob = await join('member', 'second member');
        const charlie = await join('member', 'unassigned member');
        const granted = await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/grants/${bob.id}`, headers: rootHeaders, payload: {} });
        expect(granted.statusCode).toBe(200);
        expect(granted.json()).toMatchObject({ machineId: machineAId, accountId: bob.id, status: 'pending' });
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineBId}/grants/${alice.id}`, headers: alice.headers, payload: {} })).statusCode).toBe(403);
        const recipientsResponse = await app.inject({ method: 'GET', url: `/v1/machines/${machineAId}/recipients`, headers: machineA.headers });
        expect(recipientsResponse.statusCode).toBe(200);
        expect(recipientsResponse.json<{ recipients: Array<{ accountId: string }> }>().recipients.map((recipient) => recipient.accountId).sort()).toEqual([root.id, alice.id, bob.id].sort());
        const encryptedRecipients = [
            { accountId: root.id, dataEncryptionKey: envelope(machineKey, administrator.content.publicKey) },
            { accountId: alice.id, dataEncryptionKey: envelope(machineKey, alice.content.publicKey) },
            { accountId: bob.id, dataEncryptionKey: envelope(machineKey, bob.content.publicKey) },
        ];
        const encryptedSessionRecipients = [
            { accountId: root.id, dataEncryptionKey: envelope(sessionKey, administrator.content.publicKey) },
            { accountId: alice.id, dataEncryptionKey: envelope(sessionKey, alice.content.publicKey) },
            { accountId: bob.id, dataEncryptionKey: envelope(sessionKey, bob.content.publicKey) },
        ];
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/keys`, headers: machineA.headers,
            payload: { recipients: encryptedRecipients, sessions: [{ sessionId, recipients: encryptedSessionRecipients }] } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineBId}/keys`, headers: machineB.headers,
            payload: { recipients: [{ accountId: root.id, dataEncryptionKey: envelope(otherKey, administrator.content.publicKey) }], sessions: [] } })).statusCode).toBe(200);
        const administratorMachines = (await app.inject({ method: 'GET', url: '/v1/machines', headers: rootHeaders })).json<Array<{ id: string }>>();
        expect(administratorMachines.map((machine) => machine.id).sort()).toEqual([machineAId, machineBId].sort());
        const aliceMachines = (await app.inject({ method: 'GET', url: '/v1/machines', headers: alice.headers })).json<Array<{ id: string; dataEncryptionKey: string }>>();
        expect(aliceMachines.map((machine) => machine.id)).toEqual([machineAId]);
        expect(openEnvelope(aliceMachines[0].dataEncryptionKey, alice.content.secretKey)).toEqual(machineKey);
        expect(openEnvelope(aliceMachines[0].dataEncryptionKey, charlie.content.secretKey)).toBeNull();
        const existingSelection = await invite('member', 'must not rename existing member', [machineAId]);
        const readyGrants = await db.machineGrant.findMany({ where: { accountId: alice.id } });
        const readyChanges = await db.accountChange.findMany({ where: { accountId: { in: [alice.id, machineA.id] } } });
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...alice.body, inviteToken: existingSelection.token } })).statusCode).toBe(200);
        expect(await db.machineGrant.findMany({ where: { accountId: alice.id } })).toEqual(readyGrants);
        expect(await db.accountChange.findMany({ where: { accountId: { in: [alice.id, machineA.id] } } })).toEqual(readyChanges);
        expect((await app.inject({ method: 'GET', url: '/v1/machines', headers: charlie.headers })).json()).toEqual([]);
        expect((await app.inject({ method: 'GET', url: `/v1/machines/${machineBId}`, headers: alice.headers })).statusCode).toBe(404);
        const aliceSession = await app.inject({ method: 'GET', url: `/v2/sessions/${sessionId}`, headers: alice.headers });
        expect(aliceSession.statusCode).toBe(200);
        expect(openEnvelope(aliceSession.json<{ session: { dataEncryptionKey: string } }>().session.dataEncryptionKey, alice.content.secretKey)).toEqual(sessionKey);
        let aliceSupervisorId: string | undefined;
        // A legacy full-history republish may send all envelopes, including those for a private supervisor chat.
        for (const [controller, peer] of [[{ ...administrator, headers: rootHeaders, id: root.id }, alice], [alice, { ...administrator, headers: rootHeaders, id: root.id }]] as const) {
            const key = randomBytes(32);
            const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: machineA.headers,
                payload: { tag: `supervision-private-v1:${controller.id}:${randomUUID()}`, metadata: 'encrypted-supervisor', machineId: machineAId,
                    dataEncryptionKey: envelope(key, machineA.content.publicKey) } });
            const chatId = created.json<{ session: { id: string } }>().session.id;
            if (controller.id === alice.id) aliceSupervisorId = chatId;
            const recipients = [controller, peer].map(actor => ({ accountId: actor.id, dataEncryptionKey: envelope(key, actor.content.publicKey) }));
            expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/keys`, headers: machineA.headers,
                payload: { recipients: [], sessions: [{ sessionId: chatId, recipients }] } })).statusCode).toBe(200);
            const chat = await app.inject({ method: 'GET', url: `/v2/sessions/${chatId}`, headers: controller.headers });
            expect(chat.statusCode).toBe(200);
            expect(openEnvelope(chat.json<{ session: { dataEncryptionKey: string } }>().session.dataEncryptionKey, controller.content.secretKey)).toEqual(Uint8Array.from(key));
            expect((await app.inject({ method: 'GET', url: `/v2/sessions/${chatId}`, headers: peer.headers })).statusCode).toBe(404);
            expect(await db.sessionShare.count({ where: { sessionId: chatId } })).toBe(1);
        }
        const deniedSession = await app.inject({ method: 'GET', url: `/v2/sessions/${sessionId}`, headers: charlie.headers });
        expect(deniedSession.statusCode, deniedSession.body).toBe(404);

        await db.session.update({ where: { id: sessionId }, data: { active: false } });
        const archived = await app.inject({ method: 'POST', url: `/v2/sessions/${sessionId}/archive`, headers: bob.headers });
        expect(archived.statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: `/v2/sessions/${sessionId}/unarchive`, headers: bob.headers })).statusCode).toBe(200);
        const aliceSocket = await connect(alice.token);
        const bobSocket = await connect(bob.token);
        const charlieSocket = await connect(charlie.token);
        const aliceActivity: Array<{ type: string; id?: string; active?: boolean }> = [];
        const charlieActivity: Array<{ type: string; id?: string; active?: boolean }> = [];
        aliceSocket.on('ephemeral', (payload) => aliceActivity.push(payload));
        charlieSocket.on('ephemeral', (payload) => charlieActivity.push(payload));
        const daemon = await connect(machineA.token, 'machine-scoped', machineAId);
        const controllerGrant = { controllerAccountId: alice.id, grantCreatedAt: readyGrants[0].createdAt.getTime() };
        const bound = await daemon.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: SUPERVISION_RUNTIME_BIND_RPC_METHOD, params: { ...controllerGrant, sessionId: aliceSupervisorId },
        });
        expect(bound).toMatchObject({ ok: true, runtimeId: expect.any(String) });
        const inspect = (socket: ClientSocket) => socket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: SUPERVISION_MANAGED_CHECK_RPC_METHOD, params: { ...controllerGrant,
                inspection: { sessionId: aliceSupervisorId, runtimeId: bound.runtimeId, targetSessionIds: [sessionId] } },
        });
        expect(await inspect(daemon)).toEqual({ ok: true, current: true });
        expect(await inspect(aliceSocket)).toMatchObject({ ok: false });
        const restricted = await connect(bound.token);
        const method = `${machineAId}:managed-test-read`;
        const registered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
        daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method });
        await registered;
        const stopMethod = `${machineAId}:${RPC_METHODS.STOP_SESSION}`;
        daemon.on(SOCKET_RPC_EVENTS.REQUEST, (request: { method: string; authorization?: unknown }, acknowledge: (result: unknown) => void) => {
            if (request.method === stopMethod) {
                expect(request.authorization).toEqual({ kind: 'session.write', sessionId });
                acknowledge({ v: 1, result: { status: 'requested' } });
            } else acknowledge('resource-result');
        });
        const call = (socket: ClientSocket, target = method) => socket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method: target, params: '' });
        expect(await call(aliceSocket)).toMatchObject({ ok: true, result: 'resource-result' });
        expect(await call(bobSocket)).toMatchObject({ ok: true, result: 'resource-result' });
        expect(aliceActivity).toContainEqual(expect.objectContaining({ type: 'machine-activity', id: machineAId, active: true }));
        expect(charlieActivity.filter((activity) => activity.id === machineAId)).toEqual([]);
        const metadataEvents: unknown[] = [];
        aliceSocket.on('update', (payload) => metadataEvents.push(payload));
        const machineChange = await daemon.timeout(5000).emitWithAck('machine-update-metadata', { machineId: machineAId, metadata: 'new-encrypted-metadata', expectedVersion: 1 });
        expect(machineChange).toMatchObject({ result: 'success', version: 2 });
        await call(aliceSocket);
        expect(metadataEvents).toContainEqual(expect.objectContaining({ body: expect.objectContaining({ t: 'update-machine', machineId: machineAId, metadata: { value: 'new-encrypted-metadata', version: 2 } }) }));
        expect((await db.accountChange.findUnique({ where: { accountId_kind_entityId: { accountId: alice.id, kind: 'machine', entityId: machineAId } } }))?.cursor).toBeGreaterThan(1);
        expect(await call(charlieSocket)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(await call(aliceSocket, `${machineBId}:managed-test-read`)).toMatchObject({ ok: false, error: 'Forbidden' });
        await db.accessKey.create({ data: { accountId: machineA.id, machineId: machineAId, sessionId, data: 'encrypted-machine-binding' } });
        const publisher = await connect(machineA.token, 'session-scoped', machineAId, sessionId);
        const stopRegistered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
        daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method: stopMethod });
        await stopRegistered;
        const stop = (socket: ClientSocket) => socket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: stopMethod, params: 'encrypted-stop-request', authorization: { kind: 'session.write', sessionId },
        });
        expect(await stop(bobSocket)).toEqual({ ok: true, result: { status: 'requested' } });
        const stream = (localId: string) => publisher.emit('transcript-stream-segment', { sid: sessionId, message: {
            localId, messageRole: 'agent', content: { t: 'encrypted', c: 'future-ciphertext' }, createdAt: Date.now(), updatedAt: Date.now(),
        } });
        const initialFrame = new Promise<void>((resolve) => aliceSocket.once('ephemeral', (frame) => { expect(frame).toMatchObject({ type: 'transcript-stream-segment' }); resolve(); }));
        stream('before-revoke');
        await initialFrame;
        const delayedMethod = `${machineAId}:managed-test-delayed`;
        const executions: string[] = [];
        daemon.on(SOCKET_RPC_EVENTS.REQUEST, (request: { method: string; params: string }) => { if (request.method === delayedMethod) executions.push(request.params); });
        aliceSocket.emit(SOCKET_RPC_EVENTS.CALL, { method: delayedMethod, params: 'revoked-request' });
        await call(aliceSocket);
        const disconnected = new Promise<void>((resolve) => aliceSocket.once('disconnect', () => resolve()));
        expect((await app.inject({ method: 'DELETE', url: `/v1/machines/${machineAId}/grants/${alice.id}`, headers: rootHeaders })).statusCode).toBe(200);
        await disconnected;
        await vi.waitFor(() => expect(restricted.connected).toBe(false));
        expect(await inspect(daemon)).toEqual({ ok: true, current: false });
        const returnedAlice = await connect(alice.token);
        expect(await call(returnedAlice)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(await stop(returnedAlice)).toMatchObject({ ok: false, error: 'Forbidden' });
        const forbiddenFrames: unknown[] = [];
        returnedAlice.on('ephemeral', (frame) => { if (frame.type === 'transcript-stream-segment') forbiddenFrames.push(frame); });
        const futureFrame = new Promise<void>((resolve) => {
            const listener = (frame: { type: string; message?: { localId?: string } }) => {
                if (frame.type === 'transcript-stream-segment' && frame.message?.localId === 'after-revoke') { bobSocket.off('ephemeral', listener); resolve(); }
            };
            bobSocket.on('ephemeral', listener);
        });
        stream('after-revoke');
        await futureFrame;
        await call(bobSocket);
        expect(forbiddenFrames).toEqual([]);
        const delayedRegistered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
        daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method: delayedMethod });
        await delayedRegistered;
        await bobSocket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method: delayedMethod, params: 'allowed-probe' });
        // Observe at least two canonical availability ticks, so the pre-revoke waiter has a
        // real opportunity to submit to the newly registered target rather than ending the test early.
        const { resolveRpcMethodAvailabilityPollMs } = await import('../../socket/rpcMethodAvailabilityGrace');
        await new Promise((resolve) => setTimeout(resolve, resolveRpcMethodAvailabilityPollMs() * 2));
        expect(executions).toEqual(['allowed-probe']);
        expect((await app.inject({ method: 'GET', url: '/v1/machines', headers: alice.headers })).json()).toEqual([]);
        expect((await app.inject({ method: 'GET', url: `/v2/sessions/${sessionId}`, headers: alice.headers })).statusCode).toBe(404);
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/keys`, headers: machineA.headers,
            payload: { recipients: encryptedRecipients, sessions: [{ sessionId, recipients: encryptedSessionRecipients }] } })).statusCode).toBe(403);
        const newKey = new Uint8Array(randomBytes(32));
        const newSessionHint = new Promise<{ body: { machineId: string; sessionId: string } }>((resolve) => {
            const listener = (payload: { body: { t: string; machineId: string; sessionId?: string } }) => {
                if (payload.body.t === 'managed-access-changed' && payload.body.sessionId) { daemon.off('update', listener); resolve(payload as { body: { machineId: string; sessionId: string } }); }
            };
            daemon.on('update', listener);
        });
        const future = await app.inject({ method: 'POST', url: '/v1/sessions', headers: machineA.headers, payload: { tag: randomUUID(), metadata: 'future-session', machineId: machineAId, dataEncryptionKey: envelope(newKey, machineA.content.publicKey) } });
        const futureId = future.json<{ session: { id: string } }>().session.id;
        expect((await newSessionHint).body).toMatchObject({ machineId: machineAId, sessionId: futureId });
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/keys`, headers: machineA.headers,
            payload: { recipients: [], sessions: [{ sessionId: futureId, recipients: [{ accountId: bob.id, dataEncryptionKey: envelope(newKey, bob.content.publicKey) }] }] } })).statusCode).toBe(200);
        expect(await db.sessionShare.findUnique({ where: { sessionId_sharedWithUserId: { sessionId, sharedWithUserId: bob.id } } })).not.toBeNull();
        expect(openEnvelope((await app.inject({ method: 'GET', url: `/v2/sessions/${futureId}`, headers: bob.headers })).json<{ session: { dataEncryptionKey: string } }>().session.dataEncryptionKey, bob.content.secretKey)).toEqual(newKey);
        // Hold the real database transaction admission, then commit a revoke before deletion starts.
        // A pre-transaction authorization check must not survive into the destructive transaction.
        let admitDeletion!: () => void;
        let enteredDeletion!: () => void;
        const admitted = new Promise<void>((resolve) => { admitDeletion = resolve; });
        const entered = new Promise<void>((resolve) => { enteredDeletion = resolve; });
        const realTransaction = db.$transaction.bind(db);
        const transactionBoundary = vi.fn(realTransaction).mockImplementationOnce(async (callback, options) => {
            enteredDeletion();
            await admitted;
            return await realTransaction(callback, options);
        });
        // Vitest retains only the callback overload; this boundary delegates all other calls unchanged.
        db.$transaction = transactionBoundary as unknown as typeof db.$transaction;
        const racingDelete = app.inject({ method: 'DELETE', url: `/v1/sessions/${futureId}`, headers: bob.headers }).then((response) => response);
        let deletionStatus: number;
        try {
            await Promise.race([entered, racingDelete.then(() => { throw new Error('Deletion finished before entering its database transaction'); })]);
            expect((await app.inject({ method: 'DELETE', url: `/v1/machines/${machineAId}/grants/${bob.id}`, headers: rootHeaders })).statusCode).toBe(200);
        } finally {
            admitDeletion();
            try { deletionStatus = (await racingDelete).statusCode; }
            finally { db.$transaction = realTransaction; }
        }
        expect(deletionStatus).toBe(404);
        expect(await db.session.findUnique({ where: { id: futureId } })).not.toBeNull();
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/grants/${bob.id}`, headers: rootHeaders, payload: {} })).statusCode).toBe(200);
        expect((await app.inject({ method: 'PUT', url: `/v1/machines/${machineAId}/keys`, headers: machineA.headers,
            payload: { recipients: [{ accountId: bob.id, dataEncryptionKey: envelope(machineKey, bob.content.publicKey) }], sessions: [{ sessionId: futureId, recipients: [{ accountId: bob.id, dataEncryptionKey: envelope(newKey, bob.content.publicKey) }] }] } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'DELETE', url: `/v1/sessions/${futureId}`, headers: bob.headers })).statusCode).toBe(200);
        expect(await db.session.findUnique({ where: { id: futureId } })).toBeNull();
        expect((await app.inject({ method: 'PATCH', url: `/v1/account/members/${bob.id}`, headers: rootHeaders,
            payload: { disabled: true } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'GET', url: '/v1/machines', headers: bob.headers })).statusCode).toBe(403);

        const withdrawn = await invite('member', 'withdrawn');
        expect((await app.inject({ method: 'DELETE', url: `/v1/account/invites/${withdrawn.id}`, headers: rootHeaders })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...identity().body, inviteToken: withdrawn.token } })).statusCode).toBe(403);
        const expired = await app.inject({ method: 'POST', url: '/v1/account/invites', headers: rootHeaders,
            payload: { kind: 'member', expiresAt: Date.now() - 1 } });
        expect(expired.statusCode).toBe(400);
        const expiresBeforeUse = await invite('member', 'expires before enrollment');
        // Seed expiry at the database boundary; account creation and invitation checks stay real.
        await db.managedAccountInvite.update({ where: { id: expiresBeforeUse.id }, data: { expiresAt: new Date(Date.now() - 1) } });
        const expiredIdentity = identity();
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...expiredIdentity.body, inviteToken: expiresBeforeUse.token } })).statusCode).toBe(403);
        expect(await db.account.findUnique({ where: { publicKey: expiredIdentity.publicKey } })).toBeNull();
        expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: expiresBeforeUse.id } })).consumedAt).toBeNull();
    });

    it.each(['owned', 'managed'])('isolates %s supervisor RPC sockets from account broadcasts and retires only the old runtime', async mode => {
        const { auth } = await import('@/app/auth/auth');
        const managed = mode === 'managed';
        if (!managed) {
            vi.stubEnv('HAPPIER_ADMIN_PUBLIC_KEY', undefined);
            onTestFinished(() => { vi.unstubAllEnvs(); });
        }
        const owner = await db.account.create({ data: { publicKey: identity().publicKey, ...(managed ? { managedRole: 'machine' } : {}) } });
        const controller = managed ? await db.account.create({ data: { publicKey: identity().publicKey, managedRole: 'member' } }) : owner;
        const machineId = randomUUID();
        await db.machine.create({ data: { id: machineId, accountId: owner.id, managedIdentityAccountId: managed ? owner.id : null, metadata: 'encrypted' } });
        const key = new Uint8Array(randomBytes(32));
        const grant = managed ? await db.machineGrant.create({ data: { machineId, accountId: controller.id, dataEncryptionKey: key } }) : null;
        const session = (tag: string) => db.session.create({ data: { accountId: owner.id, machineId, tag, metadata: 'encrypted' } });
        const chat = await session(managed ? privateSupervisionSessionTag(controller.id, randomUUID()) : `supervision-${randomUUID()}`);
        const target = await session(randomUUID());
        await db.accessKey.create({ data: { machineId, accountId: owner.id, sessionId: target.id, data: 'encrypted' } });
        if (managed) await db.sessionShare.create({ data: { sessionId: target.id, sharedByUserId: owner.id,
            sharedWithUserId: controller.id, accessLevel: 'admin', canApprovePermissions: true, encryptedDataKey: key } });
        const token = await auth.createToken(owner.id);
        const viewer = await connect(await auth.createToken(controller.id));
        const daemon = await connect(token, 'machine-scoped', machineId);
        const publisher = await connect(token, 'session-scoped', machineId, target.id);
        const chatPublisher = await connect(token, 'session-scoped', undefined, chat.id);
        const method = `${target.id}:${SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND}`;
        const registered = new Promise<void>(resolve => publisher.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
        publisher.emit(SOCKET_RPC_EVENTS.REGISTER, { method, supervisionAuthorizationVersion: 1 });
        await registered;
        publisher.on(SOCKET_RPC_EVENTS.REQUEST, (request: { supervisionAuthorization: unknown }, ack: (value: unknown) => void) => {
            ack(request.supervisionAuthorization);
        });
        const bind = async () => {
            const result = await daemon.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
                method: SUPERVISION_RUNTIME_BIND_RPC_METHOD, params: { sessionId: chat.id,
                    ...(grant ? { controllerAccountId: controller.id, grantCreatedAt: grant.createdAt.getTime() } : {}) },
            });
            expect(result).toMatchObject({ ok: true });
            return { socket: await connect(result.token), runtimeId: result.runtimeId as string };
        };
        const release = (runtimeId: string) => daemon.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: SUPERVISION_RUNTIME_RELEASE_RPC_METHOD, params: { sessionId: chat.id, runtimeId },
        });
        const first = await bind();
        const leaked: string[] = [];
        first.socket.on('update', update => leaked.push(update.body.t));
        first.socket.on('ephemeral', event => leaked.push(event.type));
        const broadcast = async (sid: string, userId: string, recipient: ClientSocket) => {
            const received = new Promise<void>(resolve => recipient.once('update', update => {
                expect(update.body).toMatchObject({ t: 'new-message', sid });
                resolve();
            }));
            eventRouter.emitUpdate({ userId, recipientFilter: { type: 'all-interested-in-session', sessionId: sid },
                payload: buildNewMessageUpdate({ id: randomUUID(), seq: 1, localId: null, createdAt: new Date(), updatedAt: new Date(),
                    content: { t: 'encrypted', c: 'private' } }, sid, 1, randomUUID()) });
            await received;
        };
        await broadcast(target.id, controller.id, viewer);
        await broadcast(chat.id, owner.id, chatPublisher);
        eventRouter.emitUpdate({ userId: controller.id, payload: buildAccountSettingsChangedUpdate(1, 1, randomUUID()) });
        eventRouter.emitEphemeral({ userId: controller.id, recipientFilter: { type: 'user-scoped-only' },
            payload: { type: 'activity', id: target.id, active: true, activeAt: 1 } });
        // The successful RPC acknowledgement is an ordered barrier on the restricted connection.
        const send = (socket: ClientSocket) => socket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method, params: 'encrypted' });
        expect(await send(first.socket)).toMatchObject({ ok: true, result: { kind: 'supervisor', accountId: controller.id,
            sessionId: chat.id, runtimeId: first.runtimeId } });
        expect.soft(leaked).toEqual([]);
        expect.soft([...eventRouter.getConnections(controller.id) ?? []].some(c => c.socket.id === first.socket.id)).toBe(false);
        expect(await release(first.runtimeId)).toEqual({ ok: true });
        await broadcast(target.id, controller.id, viewer);
        await vi.waitFor(() => expect(first.socket.connected).toBe(false));
        expect(leaked).toEqual([]);
        const second = await bind();
        const successor = await bind();
        await vi.waitFor(() => expect(second.socket.connected).toBe(false));
        await release(second.runtimeId);
        expect(await send(successor.socket)).toMatchObject({ ok: true, result: { runtimeId: successor.runtimeId } });
        daemon.disconnect();
        await vi.waitFor(() => expect(successor.socket.connected).toBe(false));
        await broadcast(chat.id, owner.id, chatPublisher);
        expect(viewer.connected).toBe(true);
    });

    it('does not submit a Redis-selected local target after its machine grant is revoked', async () => {
        const memberIdentity = identity();
        const ownerIdentity = identity();
        const member = await db.account.create({ data: { publicKey: memberIdentity.publicKey, managedRole: 'member',
            contentPublicKey: new Uint8Array(memberIdentity.content.publicKey), contentPublicKeySig: privacyKit.decodeBase64(memberIdentity.body.contentPublicKeySig) } });
        const owner = await db.account.create({ data: { publicKey: ownerIdentity.publicKey, managedRole: 'machine',
            contentPublicKey: new Uint8Array(ownerIdentity.content.publicKey), contentPublicKeySig: privacyKit.decodeBase64(ownerIdentity.body.contentPublicKeySig) } });
        const machineId = randomUUID();
        const resourceKey = new Uint8Array(randomBytes(32));
        await db.machine.create({ data: { id: machineId, accountId: owner.id, managedIdentityAccountId: owner.id, metadata: 'encrypted',
            dataEncryptionKey: privacyKit.decodeBase64(envelope(resourceKey, ownerIdentity.content.publicKey)) } });
        await db.machineGrant.create({ data: { machineId, accountId: member.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(resourceKey, memberIdentity.content.publicKey)) } });
        const method = `${machineId}:managed-redis-read`;
        const submitted: unknown[] = [];
        const target = createFakeSocket({ id: 'redis-local-target', connected: true,
            data: { clientType: 'machine-scoped', machineId },
            timeout: vi.fn(() => ({ emitWithAck: async (...args: unknown[]) => { submitted.push(args); return 'resource-result'; } })) });
        const caller = createFakeSocket({ id: 'redis-caller', connected: true });
        const listeners = new Map<string, Map<string, ServerSocket>>([[owner.id, new Map([[method, target as unknown as ServerSocket]])]]);
        let releaseLookup!: () => void;
        let enteredLookup!: () => void;
        const released = new Promise<void>((resolve) => { releaseLookup = resolve; });
        const entered = new Promise<void>((resolve) => { enteredLookup = resolve; });
        redisBoundary.hmget.mockImplementation(async () => { enteredLookup(); await released; return [target.id]; });
        rpcHandler(member.id, caller as unknown as ServerSocket, new Map(), listeners, {
            io: {} as SocketServer, redisRegistry: { enabled: true, instanceId: 'managed-test' },
        });
        const acknowledge = vi.fn();
        const pending = triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, { method, params: 'not-started-before-revoke' }, acknowledge);
        try {
            await entered;
            await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
        } finally { releaseLookup(); }
        await pending;
        expect(submitted).toEqual([]);
        expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ ok: false, error: 'Forbidden' }));
    });

    it('enforces human account memory consent, administrator collection control, and delivery-time revocation', async () => {
        const { auth } = await import('@/app/auth/auth');
        const ownerIdentity = identity();
        const memberIdentity = identity();
        const owner = await db.account.create({ data: { publicKey: ownerIdentity.publicKey, managedRole: 'machine' } });
        const member = await db.account.create({ data: { publicKey: memberIdentity.publicKey, managedRole: 'member' } });
        const machineId = randomUUID();
        const machineKey = new Uint8Array(randomBytes(32));
        await db.machine.create({ data: { id: machineId, accountId: owner.id, managedIdentityAccountId: owner.id,
            metadata: 'encrypted', dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, ownerIdentity.content.publicKey)) } });
        await db.machineGrant.create({ data: { machineId, accountId: member.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, memberIdentity.content.publicKey)) } });
        const memberToken = await auth.createToken(member.id);
        const ownerToken = await auth.createToken(owner.id);
        const headers = { authorization: `Bearer ${memberToken}` };
        const machineHeaders = { authorization: `Bearer ${ownerToken}` };
        const getConsent = await app.inject({ method: 'GET', url: '/v1/account/memory', headers });
        expect(getConsent.statusCode, getConsent.body).toBe(200);
        expect(getConsent.json()).toEqual({ enabled: false });
        const setConsent = async (enabled: boolean) => {
            const response = await app.inject({ method: 'PUT', url: '/v1/account/memory', headers, payload: { enabled } });
            expect(response.statusCode, response.body).toBe(200);
            expect(response.json()).toEqual({ enabled });
        };
        expect((await app.inject({ method: 'PUT', url: '/v1/account/memory', headers: machineHeaders, payload: { enabled: true } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'PUT', url: '/v1/account/memory', headers, payload: { enabled: 'true' } })).statusCode).toBe(400);
        const caller = await connect(memberToken);
        const machineCaller = await connect(ownerToken);
        const daemon = await connect(ownerToken, 'machine-scoped', machineId);
        const legacyRegistration = await new Promise<unknown>((resolve) => {
            const finish = (result: unknown) => {
                daemon.off(SOCKET_RPC_EVENTS.REGISTERED, finish);
                daemon.off(SOCKET_RPC_EVENTS.ERROR, finish);
                resolve(result);
            };
            daemon.once(SOCKET_RPC_EVENTS.REGISTERED, finish);
            daemon.once(SOCKET_RPC_EVENTS.ERROR, finish);
            daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method: `${machineId}:${RPC_METHODS.DAEMON_MEMORY_SEARCH}` });
        });
        expect(legacyRegistration).toMatchObject({ type: 'register', errorCode: 'RPC_METHOD_NOT_AVAILABLE' });
        expect(daemon.connected).toBe(true);
        for (const suffix of [RPC_METHODS.DAEMON_MEMORY_SEARCH, RPC_METHODS.DAEMON_MEMORY_GET_WINDOW,
            RPC_METHODS.DAEMON_MEMORY_STATUS, RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET, RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET,
            RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE, RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX]) {
            const registered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
            daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method: `${machineId}:${suffix}`, memoryAuthorizationVersion: 1 });
            await registered;
        }
        const received: unknown[] = [];
        let holdResponse: ((ack: (value: unknown) => void) => void) | null = null;
        daemon.on(SOCKET_RPC_EVENTS.REQUEST, (request: unknown, ack: (value: unknown) => void) => {
            received.push(request);
            if (holdResponse) holdResponse(ack);
            else ack('encrypted-memory-result');
        });
        const call = (suffix: string = RPC_METHODS.DAEMON_MEMORY_SEARCH, socket: ClientSocket = caller) => socket.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: `${machineId}:${suffix}`, params: 'encrypted-query',
            memoryAuthorization: { v: 1, accountId: 'forged-admin', machineId: 'forged-machine' },
        });
        expect(await call()).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(received).toEqual([]);
        const consentUpdate = new Promise<unknown>((resolve) => caller.once('update', resolve));
        await setConsent(true);
        expect(await consentUpdate).toMatchObject({ body: { t: 'update-account', memorySearchEnabled: true } });
        const consentCursor = (await db.account.findUniqueOrThrow({ where: { id: member.id } })).seq;
        await setConsent(true);
        expect((await db.account.findUniqueOrThrow({ where: { id: member.id } })).seq).toBe(consentCursor);
        expect((await app.inject({ method: 'GET', url: '/v1/account/profile', headers })).json()).toMatchObject({ memorySearchEnabled: true });
        expect(await call()).toMatchObject({ ok: true, result: 'encrypted-memory-result' });
        expect(received).toEqual([expect.objectContaining({ memoryAuthorization: { v: 1, accountId: member.id, machineId } })]);
        expect(await call(RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_SEARCH, machineCaller)).toMatchObject({ ok: false, error: 'Forbidden' });
        expect(received).toHaveLength(1);
        for (const suffix of [RPC_METHODS.DAEMON_MEMORY_STATUS, RPC_METHODS.DAEMON_MEMORY_GET_WINDOW]) {
            expect(await call(suffix)).toEqual({ ok: true, result: 'encrypted-memory-result' });
        }
        const administratorLogin = await app.inject({ method: 'POST', url: '/v1/auth', payload: administrator.body });
        expect(administratorLogin.statusCode).toBe(200);
        const administratorToken = administratorLogin.json<{ token: string }>().token;
        const administratorAccount = await db.account.findUniqueOrThrow({ where: { publicKey: administrator.publicKey } });
        await db.machineGrant.create({ data: { machineId, accountId: administratorAccount.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, administrator.content.publicKey)) } });
        expect((await app.inject({ method: 'PUT', url: '/v1/account/memory', headers: { authorization: `Bearer ${administratorToken}` }, payload: { enabled: true } })).statusCode).toBe(200);
        const administratorSocket = await connect(administratorToken);
        expect(await call(RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET, administratorSocket)).toEqual({ ok: true, result: 'encrypted-memory-result' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET, administratorSocket)).toMatchObject({ ok: true, result: 'encrypted-memory-result' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE, administratorSocket)).toMatchObject({ ok: true, result: 'encrypted-memory-result' });
        expect(await call(RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX, administratorSocket)).toMatchObject({ ok: true, result: 'encrypted-memory-result' });
        let complete!: (value: unknown) => void;
        let entered!: () => void;
        let dispatched = new Promise<void>((resolve) => { entered = resolve; });
        holdResponse = (ack) => { complete = ack; entered(); };
        // Rotate the configured administrator while a settings read is outstanding. The old
        // administrator falls back to their still-valid member grant, not total loss of access.
        let pendingSettings: ReturnType<typeof call>;
        process.env.HAPPIER_ADMIN_PUBLIC_KEY = memberIdentity.publicKey;
        try {
            pendingSettings = call(RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET);
            await Promise.race([dispatched, pendingSettings.then(() => { throw new Error('Settings read was not dispatched'); })]);
        } finally {
            process.env.HAPPIER_ADMIN_PUBLIC_KEY = administrator.publicKey;
        }
        complete('synthetic-admin-settings');
        expect.soft(await pendingSettings).toEqual({ ok: false, error: 'Forbidden' });
        holdResponse = null;
        expect(await call()).toEqual({ ok: true, result: 'encrypted-memory-result' });
        const deliveriesBeforeDeniedRead = received.length;
        expect.soft(await call(RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET)).toEqual({ ok: false, error: 'Forbidden' });
        expect.soft(received).toHaveLength(deliveriesBeforeDeniedRead);
        holdResponse = (ack) => { complete = ack; entered(); };
        dispatched = new Promise<void>((resolve) => { entered = resolve; });
        const pendingConsent = call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW);
        await dispatched;
        await setConsent(false);
        complete('must-not-deliver-after-disable');
        expect(await pendingConsent).toMatchObject({ ok: false, error: 'Forbidden' });
        await setConsent(true);
        dispatched = new Promise<void>((resolve) => { entered = resolve; });
        const pendingGrant = call();
        await dispatched;
        await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
        complete('must-not-deliver-after-revoke');
        expect(await pendingGrant).toMatchObject({ ok: false, error: 'Forbidden' });
        await db.machineGrant.create({ data: { machineId, accountId: member.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, memberIdentity.content.publicKey)) } });
        process.env.HAPPIER_BUILD_FEATURES_DENY = 'memory.search';
        try {
            expect((await app.inject({ method: 'GET', url: '/v1/account/memory', headers })).statusCode).toBe(404);
            expect(await call()).toMatchObject({ ok: false, error: 'Forbidden' });
        } finally {
            delete process.env.HAPPIER_BUILD_FEATURES_DENY;
        }
    });

    it.each(['while waiting for the daemon', 'during the final machine lookup'] as const)('denies unmanaged memory calls when an already connected account is disabled %s', async (disableAt) => {
        const administratorKey = process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        delete process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        try {
            const { auth } = await import('@/app/auth/auth');
            const account = await db.account.create({ data: { publicKey: identity().publicKey } });
            const machineId = randomUUID();
            await db.machine.create({ data: { id: machineId, accountId: account.id, metadata: 'synthetic-encrypted' } });
            const token = await auth.createToken(account.id);
            expect((await app.inject({ method: 'PUT', url: '/v1/account/memory', headers: { authorization: `Bearer ${token}` }, payload: { enabled: true } })).statusCode).toBe(200);
            const caller = await connect(token);
            const daemon = await connect(token, 'machine-scoped', machineId);
            for (const suffix of [RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, RPC_METHODS.DAEMON_MEMORY_STATUS]) {
                const registered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
                daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method: `${machineId}:${suffix}`, memoryAuthorizationVersion: 1 });
                await registered;
            }
            let onDetail: (ack: (value: unknown) => void) => void = () => {};
            const dispatched = new Promise<(value: unknown) => void>((resolve) => { onDetail = resolve; });
            daemon.on(SOCKET_RPC_EVENTS.REQUEST, ({ method }, ack) => {
                if (method === `${machineId}:${RPC_METHODS.DAEMON_MEMORY_GET_WINDOW}`) onDetail(ack);
                else ack('synthetic-status');
            });
            const call = (suffix: string) => caller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
                method: `${machineId}:${suffix}`, params: 'synthetic-query',
            });
            expect(await call(RPC_METHODS.DAEMON_MEMORY_STATUS)).toEqual({ ok: true, result: 'synthetic-status' });
            const pending = call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW);
            const acknowledge = await Promise.race([dispatched, pending.then(() => { throw new Error('Detail was not dispatched'); })]);
            const disable = () => disableAccount({ accountId: account.id, reason: 'synthetic disable', env: process.env });
            if (disableAt === 'during the final machine lookup') {
                // Pause the real database boundary after the daemon reply, not the ACL decision.
                const machine = db.machine;
                const read = machine.findUnique.bind(machine);
                let reachLookup!: () => void;
                let releaseLookup!: () => void;
                const reached = new Promise<void>((resolve) => { reachLookup = resolve; });
                const released = new Promise<void>((resolve) => { releaseLookup = resolve; });
                const delayedRead = async (args: Parameters<typeof read>[0]) => {
                    reachLookup();
                    await released;
                    return await read(args);
                };
                const spy = vi.spyOn(machine, 'findUnique').mockImplementationOnce(delayedRead as unknown as typeof read);
                try {
                    acknowledge('synthetic-detail');
                    await Promise.race([reached, pending.then(() => { throw new Error('Current machine lookup was not reached'); })]);
                    await disable();
                } finally {
                    releaseLookup();
                    spy.mockRestore();
                    machine.findUnique = read;
                }
            } else {
                await disable();
                acknowledge('synthetic-detail');
            }
            expect(caller.connected).toBe(true);
            expect.soft(await pending).toEqual({ ok: false, error: 'Forbidden' });
            expect(await call(RPC_METHODS.DAEMON_MEMORY_STATUS)).toEqual({ ok: false, error: 'Forbidden' });
        } finally {
            process.env.HAPPIER_ADMIN_PUBLIC_KEY = administratorKey;
        }
    });

    it.each([RPC_METHODS.DAEMON_MEMORY_SEARCH, RPC_METHODS.DAEMON_MEMORY_GET_WINDOW])('does not revive an in-flight %s after consent is disabled and reenabled', async (suffix) => {
        const administratorKey = process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        delete process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        // Consent mutations reach a separate HTTP server; the original server owns the active RPC.
        const consentApp = Fastify().withTypeProvider<ZodTypeProvider>();
        consentApp.setValidatorCompiler(validatorCompiler);
        consentApp.setSerializerCompiler(serializerCompiler);
        const consentTyped = consentApp as unknown as Parameters<typeof enableAuthentication>[0];
        enableAuthentication(consentTyped);
        accountRoutes(consentTyped);
        try {
            const consentAddress = await consentApp.listen({ host: '127.0.0.1', port: 0 });
            const { auth } = await import('@/app/auth/auth');
            const account = await db.account.create({ data: { publicKey: identity().publicKey } });
            const machineId = randomUUID();
            await db.machine.create({ data: { id: machineId, accountId: account.id, metadata: 'encrypted' } });
            const token = await auth.createToken(account.id);
            const headers = { authorization: `Bearer ${token}` };
            const consent = async (enabled: boolean) => {
                const response = await fetch(`${consentAddress}/v1/account/memory`, {
                    method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
                    body: JSON.stringify({ enabled }),
                });
                expect(response.status).toBe(200);
                expect(await response.json()).toEqual({ enabled });
            };
            await consent(true);
            const caller = await connect(token);
            // A second live connection for the same account must not keep the first request alive.
            await connect(token);
            // Retain the released user-scoped RPC publisher path without unrelated machine-presence work.
            const daemon = await connect(token);
            const method = `${machineId}:${suffix}`;
            const registered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
            daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method, memoryAuthorizationVersion: 1 });
            await registered;
            let complete!: (value: unknown) => void;
            let entered!: () => void;
            let dispatched = new Promise<void>((resolve) => { entered = resolve; });
            daemon.on(SOCKET_RPC_EVENTS.REQUEST, (_request, ack) => { complete = ack; entered(); });
            const call = () => caller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
                method, params: 'encrypted-query',
                // Released callers may omit correlation; delivery authorization still applies.
                ...(suffix === RPC_METHODS.DAEMON_MEMORY_SEARCH ? { requestId: randomUUID() } : {}),
            });
            const unchanged = call();
            await dispatched;
            await Promise.all([consent(true), consent(true)]);
            complete('current-consented-result');
            expect(await unchanged).toMatchObject({ ok: true, result: 'current-consented-result' });

            dispatched = new Promise<void>((resolve) => { entered = resolve; });
            const stale = call();
            await dispatched;
            await consent(false);
            await consent(true);
            complete('stale-content-from-before-consent-off');
            expect(await stale).toMatchObject({ ok: false, error: 'Forbidden' });

            dispatched = new Promise<void>((resolve) => { entered = resolve; });
            const concurrentToggle = call();
            await dispatched;
            await Promise.all([consent(false), consent(true)]);
            await consent(true);
            complete('stale-content-after-concurrent-toggle');
            expect(await concurrentToggle).toMatchObject({ ok: false, error: 'Forbidden' });

            dispatched = new Promise<void>((resolve) => { entered = resolve; });
            const fresh = call();
            await dispatched;
            complete('new-request-after-reenable');
            expect(await fresh).toMatchObject({ ok: true, result: 'new-request-after-reenable' });
            expect(caller.connected).toBe(true);
            expect(daemon.connected).toBe(true);
        } finally {
            await consentApp.close();
            process.env.HAPPIER_ADMIN_PUBLIC_KEY = administratorKey;
        }
    });

    it('authorizes memory only through the original active human START and never revives its admission', async () => {
        const { auth } = await import('@/app/auth/auth');
        const hostIdentity = identity();
        const humanIdentity = identity();
        const host = await db.account.create({ data: { publicKey: hostIdentity.publicKey, managedRole: 'machine' } });
        const human = await db.account.create({ data: { publicKey: humanIdentity.publicKey, managedRole: 'member' } });
        const machineId = randomUUID();
        const machineKey = new Uint8Array(randomBytes(32));
        await db.machine.create({ data: { id: machineId, accountId: host.id, managedIdentityAccountId: host.id,
            metadata: 'synthetic-encrypted', dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, hostIdentity.content.publicKey)) } });
        await db.machineGrant.create({ data: { machineId, accountId: human.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, humanIdentity.content.publicKey)) } });
        const session = await db.session.create({ data: { tag: randomUUID(), accountId: host.id, machineId, metadata: 'synthetic-encrypted' } });
        await db.sessionShare.create({ data: { sessionId: session.id, sharedByUserId: host.id, sharedWithUserId: human.id,
            accessLevel: 'edit', encryptedDataKey: privacyKit.decodeBase64(envelope(machineKey, humanIdentity.content.publicKey)) } });
        const hostSocket = await connect(await auth.createToken(host.id));
        const humanToken = await auth.createToken(human.id);
        const humanSocket = await connect(humanToken);
        const otherHumanSocket = await connect(humanToken);
        const otherHostSocket = await connect(await auth.createToken(host.id));
        const headers = { authorization: `Bearer ${humanToken}` };
        const setConsent = async (enabled: boolean) => {
            const response = await app.inject({ method: 'PUT', url: '/v1/account/memory', headers, payload: { enabled } });
            expect(response.statusCode, response.body).toBe(200);
        };
        await setConsent(true);
        for (const suffix of ['execution.run.start', 'execution.run.wait']) {
            const registered = new Promise<void>((resolve, reject) => {
                const fail = (error: unknown) => reject(new Error(`Root fixture registration failed: ${JSON.stringify(error)}`));
                hostSocket.once(SOCKET_RPC_EVENTS.ERROR, fail);
                hostSocket.once(SOCKET_RPC_EVENTS.REGISTERED, () => { hostSocket.off(SOCKET_RPC_EVENTS.ERROR, fail); resolve(); });
            });
            hostSocket.emit(SOCKET_RPC_EVENTS.REGISTER, { method: `${session.id}:${suffix}` });
            await registered;
        }
        const pending: Array<{ request: { requestId: string; memoryRoot?: { callerSocketId: string; requestId: string } }; acknowledge: (value: unknown) => void }> = [];
        let entered: (() => void) | null = null;
        hostSocket.on(SOCKET_RPC_EVENTS.REQUEST, (request, acknowledge) => { pending.push({ request, acknowledge }); entered?.(); });
        const start = async (caller: ClientSocket = humanSocket, suffix = 'execution.run.start') => {
            const seen = new Promise<void>(resolve => { entered = resolve; });
            const callerRequestId = randomUUID();
            const result = caller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
                method: `${session.id}:${suffix}`, params: 'synthetic-encrypted-start', requestId: callerRequestId,
                memoryRoot: { callerSocketId: otherHumanSocket.id, requestId: 'forged-root' },
            });
            await Promise.race([seen, result.then(value => { throw new Error(`Root fixture did not reach target: ${JSON.stringify(value)}`); })]);
            entered = null;
            return { record: pending[pending.length - 1], result, callerRequestId };
        };
        const check = (root: unknown, sender = hostSocket, sessionId = session.id) => sender.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, {
            method: `${sessionId}:execution.run.memory.authorize`, params: null, memoryRoot: root,
            accountId: human.id, sourceMachineId: machineId,
        });
        const first = await start();
        try {
            const root = { callerSocketId: humanSocket.id, requestId: first.record.request.requestId };
            expect(await check(root)).toEqual({ ok: true, machineId });
            expect(first.record.request.memoryRoot).toEqual(root);
            expect(await check(undefined)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            expect(await check({ ...root, requestId: 'forged-root' })).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            expect(await check({ ...root, callerSocketId: otherHumanSocket.id })).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            expect(await check(root, otherHostSocket)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            expect(await check(root, hostSocket, randomUUID())).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            await setConsent(false);
            await setConsent(true);
            expect(await check(root)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        } finally {
            first.record.acknowledge('synthetic-encrypted-terminal');
            await first.result;
        }
        expect(await check(first.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        const later = await start(otherHumanSocket);
        try {
            expect(await check(later.record.request.memoryRoot)).toEqual({ ok: true, machineId });
            expect(await check(first.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: human.id } } });
            expect(await check(later.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        } finally {
            later.record.acknowledge('synthetic-encrypted-terminal');
            await later.result;
        }
        await db.machineGrant.create({ data: { machineId, accountId: human.id,
            dataEncryptionKey: privacyKit.decodeBase64(envelope(machineKey, humanIdentity.content.publicKey)) } });
        const wait = await start(otherHumanSocket, 'execution.run.wait');
        try {
            expect(await check({ callerSocketId: otherHumanSocket.id, requestId: wait.record.request.requestId })).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        } finally {
            wait.record.acknowledge('synthetic-encrypted-terminal');
            await wait.result;
        }
        const changedSource = await start();
        try {
            expect(await check(changedSource.record.request.memoryRoot)).toEqual({ ok: true, machineId });
            await db.session.update({ where: { id: session.id }, data: { machineId: null } });
            expect(await check(changedSource.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
            await db.session.update({ where: { id: session.id }, data: { machineId } });
            expect(await check(changedSource.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        } finally {
            await db.session.update({ where: { id: session.id }, data: { machineId } });
            changedSource.record.acknowledge('synthetic-encrypted-terminal');
            await changedSource.result;
        }
        const cancelled = await start();
        const targetCancelled = new Promise<unknown>(resolve => hostSocket.once(SOCKET_RPC_EVENTS.CANCEL, resolve));
        humanSocket.emit(SOCKET_RPC_EVENTS.CANCEL, { requestId: cancelled.callerRequestId });
        expect(await targetCancelled).toEqual({ requestId: cancelled.record.request.requestId });
        await cancelled.result;
        expect(await check(cancelled.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        cancelled.record.acknowledge('synthetic-encrypted-terminal');
        const disconnected = await start();
        const settledDisconnected = disconnected.result.catch(() => null);
        const disconnectedTargetCancelled = new Promise<unknown>(resolve => hostSocket.once(SOCKET_RPC_EVENTS.CANCEL, resolve));
        humanSocket.disconnect();
        expect(await disconnectedTargetCancelled).toEqual({ requestId: disconnected.record.request.requestId });
        expect(otherHumanSocket.connected).toBe(true);
        expect(await check(disconnected.record.request.memoryRoot)).toMatchObject({ ok: false, errorCode: 'RPC_FORBIDDEN' });
        disconnected.record.acknowledge('synthetic-encrypted-terminal');
        await settledDisconnected;
    });

    it('allows consented unmanaged accounts only their own machine memory', async () => {
        const administratorKey = process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        delete process.env.HAPPIER_ADMIN_PUBLIC_KEY;
        try {
            const { auth } = await import('@/app/auth/auth');
            const account = await db.account.create({ data: { publicKey: identity().publicKey } });
            const outsider = await db.account.create({ data: { publicKey: identity().publicKey } });
            const machineId = randomUUID();
            await db.machine.create({ data: { id: machineId, accountId: account.id, metadata: 'encrypted' } });
            const token = await auth.createToken(account.id);
            const outsiderToken = await auth.createToken(outsider.id);
            for (const userToken of [token, outsiderToken]) {
                const enabled = await app.inject({ method: 'PUT', url: '/v1/account/memory',
                    headers: { authorization: `Bearer ${userToken}` }, payload: { enabled: true } });
                expect(enabled.statusCode, enabled.body).toBe(200);
            }
            const caller = await connect(token);
            const forbiddenCaller = await connect(outsiderToken);
            const daemon = await connect(token, 'machine-scoped', machineId);
            const method = `${machineId}:${RPC_METHODS.DAEMON_MEMORY_STATUS}`;
            const registered = new Promise<void>((resolve) => daemon.once(SOCKET_RPC_EVENTS.REGISTERED, resolve));
            daemon.emit(SOCKET_RPC_EVENTS.REGISTER, { method, memoryAuthorizationVersion: 1 });
            await registered;
            daemon.on(SOCKET_RPC_EVENTS.REQUEST, (_request, ack) => ack('own-machine-status'));
            expect(await caller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method, params: 'query' })).toMatchObject({ ok: true, result: 'own-machine-status' });
            expect(await forbiddenCaller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method, params: 'query' })).toMatchObject({ ok: false, error: 'Forbidden' });
            const session = await db.session.create({ data: { accountId: account.id, machineId, tag: randomUUID(), metadata: 'encrypted' } });
            const publisher = await connect(token, 'session-scoped', undefined, session.id);
            const publisherMachine = await db.machine.create({ data: { id: randomUUID(), accountId: account.id, metadata: 'encrypted' } });
            const machineCaller = await connect(token, 'machine-scoped', publisherMachine.id);
            for (const scopedCaller of [publisher, machineCaller]) {
                expect(await scopedCaller.timeout(5000).emitWithAck(SOCKET_RPC_EVENTS.CALL, { method, params: 'query' }))
                    .toMatchObject({ ok: false, error: 'Forbidden' });
                expect(scopedCaller.connected).toBe(true);
            }
        } finally {
            if (administratorKey === undefined) delete process.env.HAPPIER_ADMIN_PUBLIC_KEY;
            else process.env.HAPPIER_ADMIN_PUBLIC_KEY = administratorKey;
        }
    });

    it('validates the whole invitation intent and rolls back ineligible redemption without role changes', async () => {
        const login = await app.inject({ method: 'POST', url: '/v1/auth', payload: administrator.body });
        const headers = { authorization: `Bearer ${login.json<{ token: string }>().token}` };
        const root = await db.account.findUniqueOrThrow({ where: { publicKey: administrator.publicKey } });
        const ownerIdentity = identity();
        const owner = await db.account.create({ data: { publicKey: ownerIdentity.publicKey, managedRole: 'machine' } });
        const liveId = randomUUID();
        await db.machine.create({ data: { id: liveId, accountId: owner.id, managedIdentityAccountId: owner.id, metadata: 'encrypted' } });
        async function invite(machineIds?: string[], kind: 'member' | 'machine' = 'member') {
            return app.inject({ method: 'POST', url: '/v1/account/invites', headers, payload: {
                kind, expiresAt: Date.now() + 60_000, ...(machineIds ? { machineIds } : {}),
            } });
        }
        const selected = await invite([liveId, liveId]);
        expect(selected.statusCode, selected.body).toBe(200);
        expect(selected.json()).toMatchObject({ machineIds: [liveId] });
        const selectedInvite = selected.json<{ id: string; token: string }>();
        expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: selectedInvite.id } })).machineIds).toBe(JSON.stringify([liveId]));
        expect((await app.inject({ method: 'GET', url: '/v1/account/invites', headers })).json()).toMatchObject({ invites: expect.arrayContaining([expect.objectContaining({ id: selectedInvite.id, machineIds: [liveId] })]) });
        const legacyId = randomUUID();
        await db.machine.create({ data: { id: legacyId, accountId: root.id, metadata: 'legacy' } });
        const foreign = await db.account.create({ data: { publicKey: identity().publicKey } });
        const foreignId = randomUUID();
        await db.machine.create({ data: { id: foreignId, accountId: foreign.id, managedIdentityAccountId: foreign.id, metadata: 'foreign' } });
        const revokedId = randomUUID();
        const replacedId = randomUUID();
        for (const [id, data] of [[revokedId, { revokedAt: new Date() }], [replacedId, { replacedByMachineId: randomUUID() }]] as const) {
            const machineOwner = await db.account.create({ data: { publicKey: identity().publicKey, managedRole: 'machine' } });
            await db.machine.create({ data: { id, accountId: machineOwner.id, managedIdentityAccountId: machineOwner.id, metadata: 'retired', ...data } });
        }
        const inviteCount = await db.managedAccountInvite.count();
        for (const invalidId of [randomUUID(), legacyId, foreignId, revokedId, replacedId]) {
            expect((await invite([liveId, invalidId])).statusCode).toBe(404);
        }
        expect(await db.managedAccountInvite.count()).toBe(inviteCount);
        expect((await invite([liveId], 'machine')).statusCode).toBe(400);

        const memberIdentity = identity();
        const member = await db.account.create({ data: { publicKey: memberIdentity.publicKey, managedRole: 'member', firstName: 'keep member name' } });
        const joined = await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...memberIdentity.body, inviteToken: selectedInvite.token } });
        expect(joined.statusCode, joined.body).toBe(200);
        expect(await db.machineGrant.findMany({ where: { accountId: member.id } })).toEqual([expect.objectContaining({ machineId: liveId, dataEncryptionKey: null })]);
        expect((await db.account.findUniqueOrThrow({ where: { id: member.id } })).firstName).toBe('keep member name');
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...memberIdentity.body, inviteToken: selectedInvite.token } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: memberIdentity.body })).statusCode).toBe(200);
        const promotionIdentity = identity();
        const legacy = await db.account.create({ data: { publicKey: promotionIdentity.publicKey } });
        const promotion = (await invite([liveId])).json<{ id: string; token: string }>();
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...promotionIdentity.body, inviteToken: promotion.token } })).statusCode).toBe(200);
        expect((await db.account.findUniqueOrThrow({ where: { id: legacy.id } })).managedRole).toBe('member');
        expect(await db.machineGrant.count({ where: { accountId: legacy.id } })).toBe(1);
        const roleInvite = (await invite([liveId])).json<{ id: string; token: string }>();
        for (const person of [administrator, ownerIdentity]) {
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...person.body, inviteToken: roleInvite.token } })).statusCode).toBe(403);
        }
        const machineInvite = (await invite(undefined, 'machine')).json<{ id: string; token: string }>();
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...memberIdentity.body, inviteToken: machineInvite.token } })).statusCode).toBe(403);
        const memberToken = joined.json<{ token: string }>().token;
        expect((await app.inject({ method: 'PATCH', url: `/v1/account/members/${member.id}`, headers, payload: { disabled: true } })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...memberIdentity.body, inviteToken: roleInvite.token } })).statusCode).toBe(403);
        expect(await db.machineGrant.count({ where: { accountId: member.id } })).toBe(0);
        expect((await app.inject({ method: 'GET', url: '/v1/account/access', headers: { authorization: `Bearer ${memberToken}` } })).statusCode).toBe(403);
        expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: roleInvite.id } })).consumedAt).toBeNull();

        for (const retirement of ['removed', 'revoked', 'replaced'] as const) {
            const retireOwner = await db.account.create({ data: { publicKey: identity().publicKey, managedRole: 'machine' } });
            const retiringId = randomUUID();
            await db.machine.create({ data: { id: retiringId, accountId: retireOwner.id, managedIdentityAccountId: retireOwner.id, metadata: 'retiring' } });
            const bearer = (await invite([liveId, retiringId])).json<{ id: string; token: string }>();
            if (retirement === 'removed') await db.machine.delete({ where: { id: retiringId } });
            else await db.machine.update({ where: { id: retiringId }, data: retirement === 'revoked' ? { revokedAt: new Date() } : { replacedByMachineId: randomUUID() } });
            const person = identity();
            // Promotion must also roll back; a new identity must not be inserted at all.
            const prior = retirement === 'revoked' ? await db.account.create({ data: { publicKey: person.publicKey } }) : null;
            const beforeChanges = await db.accountChange.count();
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...person.body, inviteToken: bearer.token } })).statusCode).toBe(404);
            const after = await db.account.findUnique({ where: { publicKey: person.publicKey } });
            expect(after).toEqual(prior);
            expect(await db.machineGrant.count({ where: { accountId: after?.id ?? 'nonexistent' } })).toBe(0);
            expect(await db.accountChange.count()).toBe(beforeChanges);
            expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: bearer.id } })).consumedAt).toBeNull();
        }
        for (const stored of ['{', '[42]', 'null']) {
            const corrupt = (await invite()).json<{ id: string; token: string }>();
            await db.managedAccountInvite.update({ where: { id: corrupt.id }, data: { machineIds: stored } });
            const person = identity();
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...person.body, inviteToken: corrupt.token } })).statusCode).toBe(403);
            expect(await db.account.findUnique({ where: { publicKey: person.publicKey } })).toBeNull();
            expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: corrupt.id } })).consumedAt).toBeNull();
        }
        const inconsistent = (await invite(undefined, 'machine')).json<{ id: string; token: string }>();
        await db.managedAccountInvite.update({ where: { id: inconsistent.id }, data: { machineIds: JSON.stringify([liveId]) } });
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...identity().body, inviteToken: inconsistent.token } })).statusCode).toBe(403);
        const retiredAuthority = (await invite([liveId])).json<{ id: string; token: string }>();
        harness.resetEnv({ HAPPIER_ADMIN_PUBLIC_KEY: identity().publicKey });
        try {
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...identity().body, inviteToken: retiredAuthority.token } })).statusCode).toBe(403);
            expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: retiredAuthority.id } })).consumedAt).toBeNull();
        } finally { harness.restoreEnv(); }
        const gated = (await invite([liveId])).json<{ id: string; token: string }>();
        const newPerson = identity();
        harness.resetEnv({ HAPPIER_BUILD_FEATURES_DENY: 'accounts.inviteMachineAssignment' });
        try {
            expect((await invite([liveId])).statusCode).toBe(404);
            expect((await invite()).statusCode).toBe(200);
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...newPerson.body, inviteToken: gated.token } })).statusCode).toBe(404);
            expect(await db.account.findUnique({ where: { publicKey: newPerson.publicKey } })).toBeNull();
            expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: gated.id } })).consumedAt).toBeNull();
        } finally { harness.restoreEnv(); }
    });

    it.each(['member', 'machine'] as const)('authenticates a consumed %s invitation retry without replaying enrollment', async (kind) => {
        const rootLogin = await app.inject({ method: 'POST', url: '/v1/auth', payload: administrator.body });
        const rootHeaders = { authorization: `Bearer ${rootLogin.json<{ token: string }>().token}` };
        const owner = await db.account.create({ data: { publicKey: identity().publicKey, managedRole: 'machine' } });
        const machineId = randomUUID();
        await db.machine.create({ data: { id: machineId, accountId: owner.id, managedIdentityAccountId: owner.id, metadata: 'retry-machine' } });
        const invitationResponse = await app.inject({ method: 'POST', url: '/v1/account/invites', headers: rootHeaders,
            payload: { kind, expiresAt: Date.now() + 60_000, ...(kind === 'member' ? { machineIds: [machineId] } : {}) } });
        expect(invitationResponse.statusCode).toBe(200);
        const invitation = invitationResponse.json<{ id: string; token: string }>();
        const person = identity();
        const payload = { ...person.body, inviteToken: invitation.token };
        const enrolled = await app.inject({ method: 'POST', url: '/v1/auth', payload });
        expect(enrolled.statusCode, enrolled.body).toBe(200);
        const account = await db.account.findUniqueOrThrow({ where: { publicKey: person.publicKey } });
        if (kind === 'member') {
            expect(await db.machineGrant.count({ where: { machineId, accountId: account.id } })).toBe(1);
            expect((await app.inject({ method: 'DELETE', url: `/v1/machines/${machineId}/grants/${account.id}`, headers: rootHeaders })).statusCode).toBe(200);
        }
        const consumed = await db.managedAccountInvite.findUniqueOrThrow({ where: { id: invitation.id } });
        expect(consumed).toMatchObject({ consumedAt: expect.any(Date), consumedByAccountId: account.id });
        const beforeChanges = await db.accountChange.findMany();
        // Observe the real transport publisher without replacing any routing or domain behavior.
        const updates = vi.spyOn(eventRouter, 'emitUpdate');
        try {
            const retry = await app.inject({ method: 'POST', url: '/v1/auth', payload });
            expect(retry.statusCode, retry.body).toBe(200);
            const access = await app.inject({ method: 'GET', url: '/v1/account/access', headers: { authorization: `Bearer ${retry.json<{ token: string }>().token}` } });
            expect(access.json()).toMatchObject({ role: kind });
            expect(await db.account.findUniqueOrThrow({ where: { publicKey: person.publicKey } })).toMatchObject({ id: account.id, managedRole: kind });
            expect(await db.account.count({ where: { publicKey: person.publicKey } })).toBe(1);
            expect(await db.machineGrant.count({ where: { accountId: account.id } })).toBe(0);
            expect(await db.accountChange.findMany()).toEqual(beforeChanges);
            expect(await db.managedAccountInvite.findUniqueOrThrow({ where: { id: invitation.id } })).toEqual(consumed);
            expect(updates.mock.calls.filter(([event]) => event.payload.body.t === 'managed-access-changed')).toEqual([]);
        } finally { updates.mockRestore(); }
        expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...identity().body, inviteToken: invitation.token } })).statusCode).toBe(403);
        if (kind === 'machine') {
            const unrelated = (await app.inject({ method: 'POST', url: '/v1/account/invites', headers: rootHeaders,
                payload: { kind: 'machine', expiresAt: Date.now() + 60_000 } })).json<{ id: string; token: string }>();
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...person.body, inviteToken: unrelated.token } })).statusCode).toBe(403);
            expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: unrelated.id } })).consumedAt).toBeNull();
            await disableAccount({ accountId: account.id, reason: 'retry-test-disabled', env: process.env });
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload })).statusCode).toBe(403);
        } else {
            expect((await app.inject({ method: 'PATCH', url: `/v1/account/members/${account.id}`, headers: rootHeaders, payload: { disabled: true } })).statusCode).toBe(200);
            expect((await app.inject({ method: 'POST', url: '/v1/auth', payload })).statusCode).toBe(403);
        }
    });

    it('never converts an existing human identity into a machine credential with inherited resources', async () => {
        const legacy = identity();
        const account = await db.account.create({ data: { publicKey: legacy.publicKey } });
        await db.machine.createMany({ data: ['old-one', 'old-two'].map((suffix) => ({ id: `${account.id}-${suffix}`, accountId: account.id, metadata: 'legacy-ciphertext' })) });
        const login = await app.inject({ method: 'POST', url: '/v1/auth', payload: administrator.body });
        const headers = { authorization: `Bearer ${login.json<{ token: string }>().token}` };
        const invitation = await app.inject({ method: 'POST', url: '/v1/account/invites', headers, payload: { kind: 'machine', expiresAt: Date.now() + 60_000 } });
        const bearer = invitation.json<{ id: string; token: string }>();
        const converted = await app.inject({ method: 'POST', url: '/v1/auth', payload: { ...legacy.body, inviteToken: bearer.token } });
        expect(converted.statusCode).toBe(403);
        expect((await db.account.findUniqueOrThrow({ where: { id: account.id } })).managedRole).toBe('unmanaged');
        expect((await db.managedAccountInvite.findUniqueOrThrow({ where: { id: bearer.id } })).consumedAt).toBeNull();
    });
});
