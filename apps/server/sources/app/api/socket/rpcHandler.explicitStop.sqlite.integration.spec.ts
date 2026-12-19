import { auth } from '@/app/auth/auth';
import { disableAccount } from '@/app/auth/accountDisable';
import { privateSupervisionSessionTag, SUPERVISION_MANAGED_CHECK_RPC_METHOD } from '@happier-dev/protocol/socketRpc';
import { bindSupervisorRuntime, validateSupervisorReference, isSupervisorRuntimeCurrent } from './supervisionSocketAuthorization';
import { managedSessionAccess } from '@/app/account/managedAccounts/access';
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server, Socket } from "socket.io";

import { RPC_METHODS } from "@happier-dev/protocol/rpc";
import { SOCKET_RPC_EVENTS, DAEMON_SUPERVISION_STATUS_RPC_METHOD, SESSION_SUPERVISION_RPC_METHODS } from "@happier-dev/protocol/socketRpc";
import { resolveRpcCallTarget } from './resolveRpcCallTarget';

import { createSessionPublisherPresence } from "@/app/presence/sessionPublisherPresence";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { createFakeSocket, triggerSocketHandler } from "../testkit/socketHarness";
import { rpcHandler } from "./rpcHandler";
import { resolveSessionScopedSocketBinding } from "./sessionScopedBinding";

describe("explicit machine stop RPC on SQLite", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-explicit-stop-rpc-",
            initAuth: true,
            initEncrypt: false,
            initFiles: false,
        });
    });
    beforeEach(() => harness.resetEnv());
    afterAll(async () => await harness.close());

    it('routes supervision through ready grants only, retaining the controlling identity across account boundaries', async () => {
        const publicKey = 'A'.repeat(64);
        process.env.HAPPIER_ADMIN_PUBLIC_KEY = publicKey;
        const admin = await db.account.create({ data: { publicKey } });
        const owner = await db.account.create({ data: { publicKey: 'B'.repeat(64), managedRole: 'machine' } });
        const recipient = await db.account.create({ data: { publicKey: 'C'.repeat(64), managedRole: 'member' } });
        const machineId = `machine-${randomUUID()}`;
        await db.machine.create({ data: { id: machineId, accountId: owner.id, managedIdentityAccountId: owner.id, metadata: '{}' } });
        await db.machineGrant.create({ data: { machineId, accountId: recipient.id, dataEncryptionKey: new Uint8Array([1]) } });
        const method = `${machineId}:${DAEMON_SUPERVISION_STATUS_RPC_METHOD}`;
        const lookup = (callerUserId: string) => resolveRpcCallTarget({ callerUserId, method, allRpcListeners: new Map() });
        expect(await lookup(admin.id)).toEqual({ type: 'forbidden' }); // no machine envelope yet
        await db.machineGrant.create({ data: { machineId, accountId: admin.id, dataEncryptionKey: Buffer.from([2]) } });
        for (const actor of [recipient, admin]) {
            expect(await lookup(actor.id)).toMatchObject({ type: 'target', targetUserId: owner.id,
                supervisionGrant: { administrator: actor.id === admin.id, createdAt: expect.any(Number) } });
        }
        expect(await resolveRpcCallTarget({ callerUserId: owner.id, method, allRpcListeners: new Map() }))
            .toMatchObject({ type: 'target', targetUserId: owner.id });
        expect(await resolveRpcCallTarget({ callerUserId: recipient.id, method: `${machineId}:machine.default.status`, allRpcListeners: new Map() }))
            .toMatchObject({ type: 'target', targetUserId: owner.id });
    });

    it('admits browser control only for an active owner session on the exact machine', async () => {
        const { owner, machineId, session } = await seed();
        const resolve = (userId: string, machine: string) => resolveRpcCallTarget({
            callerUserId: userId, method: `${machine}:daemon.browser.v1`, allRpcListeners: new Map(),
            authorization: { kind: 'session.write', sessionId: session.id },
        });
        expect(await resolve(owner.id, machineId)).toEqual({ type: 'forbidden' });
        await db.session.update({ where: { id: session.id }, data: { machineId, active: true } });
        expect(await resolve(owner.id, machineId)).toMatchObject({ type: 'target', targetUserId: owner.id });
        expect(await resolve(owner.id, 'wrong')).toEqual({ type: 'forbidden' });
        expect(await resolve('notOwner', machineId)).toEqual({ type: 'forbidden' });
    });

    async function managedMachineFixture() {
        const { owner, machineId, session } = await seed();
        const publicKey = randomUUID().replaceAll('-', '').repeat(2).toUpperCase();
        process.env.HAPPIER_ADMIN_PUBLIC_KEY = publicKey;
        const admin = await db.account.create({ data: { publicKey } });
        const member = await db.account.create({ data: { publicKey: randomUUID(), managedRole: 'member' } });
        await db.account.update({ where: { id: owner.id }, data: { managedRole: 'machine' } });
        await db.machine.update({ where: { id: machineId }, data: { managedIdentityAccountId: owner.id } });
        await db.session.update({ where: { id: session.id }, data: { machineId, active: true } });
        const key = Uint8Array.from([1]);
        for (const accountId of [admin.id, member.id]) {
            await db.machineGrant.create({ data: { machineId, accountId, dataEncryptionKey: key } });
            await db.sessionShare.create({ data: { sessionId: session.id, sharedByUserId: owner.id, sharedWithUserId: accountId,
                accessLevel: 'admin', canApprovePermissions: true, encryptedDataKey: key } });
        }
        const method = `${machineId}:${RPC_METHODS.DAEMON_BROWSER}`;
        const authorization = { kind: 'session.write' as const, sessionId: session.id };
        const resolve = (callerUserId: string) => resolveRpcCallTarget({ callerUserId, method, authorization, allRpcListeners: new Map() });
        return { owner, machineId, session, admin, member, method, authorization, resolve };
    }

    it('does not let an editor without approval rights change managed supervision, even to stop it', async () => {
        const { owner, session, member } = await managedMachineFixture();
        const resolve = () => resolveRpcCallTarget({ callerUserId: member.id, allRpcListeners: new Map(),
            method: `${session.id}:${SESSION_SUPERVISION_RPC_METHODS.SET}` });
        expect(await resolve()).toMatchObject({ type: 'target', targetUserId: owner.id });
        const where = { sessionId_sharedWithUserId: { sessionId: session.id, sharedWithUserId: member.id } };
        await db.sessionShare.update({ where, data: { accessLevel: 'edit', canApprovePermissions: false } });
        expect(await resolve()).toEqual({ type: 'forbidden' });
        await db.sessionShare.update({ where, data: { accessLevel: 'view', canApprovePermissions: true } });
        expect(await resolve()).toEqual({ type: 'forbidden' });
    });

    it('routes only ready managed browser controllers to the machine identity', async () => {
        const { owner, machineId, session, admin, member, resolve } = await managedMachineFixture();
        const where = { sessionId_sharedWithUserId: { sessionId: session.id, sharedWithUserId: member.id } };
        for (const actor of [admin, member]) {
            expect(await resolve(actor.id)).toMatchObject({ type: 'target', targetUserId: owner.id,
                browserAuthorization: { accountId: actor.id, machineId, sessionId: session.id, role: actor === admin ? 'admin' : 'member' } });
        }
        await db.sessionShare.update({ where, data: { accessLevel: 'view' } });
        expect(await resolve(member.id)).toEqual({ type: 'forbidden' });
        await db.sessionShare.update({ where, data: { accessLevel: 'admin', canApprovePermissions: false } });
        expect(await resolve(member.id)).toEqual({ type: 'forbidden' });
        await db.sessionShare.update({ where, data: { canApprovePermissions: true } });
        await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
        expect(await resolve(member.id)).toEqual({ type: 'forbidden' });
        for (const data of [{ active: false }, { active: true, archivedAt: new Date() }, { archivedAt: null, encryptionMode: 'plain' as const }]) {
            await db.session.update({ where: { id: session.id }, data });
            expect(await resolve(admin.id)).toEqual({ type: 'forbidden' });
        }
        await db.session.update({ where: { id: session.id }, data: { encryptionMode: 'e2ee' } });
        await db.machineGrant.update({ where: { machineId_accountId: { machineId, accountId: admin.id } }, data: { dataEncryptionKey: null } });
        expect(await resolve(admin.id)).toEqual({ type: 'forbidden' });
    });

    it('limits machine-authenticated browser actions to current human grants, even across re-grant', async () => {
        const { owner, member, machineId, resolve } = await managedMachineFixture();
        const admitted = await resolve(member.id);
        if (admitted.type !== 'target' || !admitted.browserAuthorization) throw new Error('expected member grant');
        const [grantId] = admitted.browserAuthorization.grantIds;
        expect(grantId).toBeTruthy();
        const machine = async () => {
            const target = await resolve(owner.id);
            if (target.type !== 'target' || target.browserAuthorization?.role !== 'machine') throw new Error('expected machine identity');
            return target.browserAuthorization.grantIds;
        };
        expect(await machine()).toContain(grantId);
        const old = await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
        expect(await machine()).not.toContain(grantId);
        await db.machineGrant.create({ data: { ...old, createdAt: new Date(old.createdAt.getTime() + 10) } });
        expect(await machine()).not.toContain(grantId);
        expect(await resolve(member.id)).toMatchObject({ type: 'target' });
    });

    it('does not trust client-supplied browser identities or return a frame after revocation', async () => {
        const { member, owner, machineId, method, authorization } = await managedMachineFixture();
        const send = vi.fn(async (_event: string, request: unknown) => {
            expect(request).toMatchObject({ browserAuthorization: { accountId: member.id, role: 'member', machineId } });
            await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
            return 'encrypted-frame';
        });
        const target = createFakeSocket({ id: 'target', data: { clientType: 'machine-scoped', machineId, userId: owner.id },
            timeout: vi.fn(() => ({ emitWithAck: send })) });
        const caller = createFakeSocket({ id: 'caller', data: { clientType: 'user-scoped' } });
        const all = new Map<string, Map<string, Socket>>();
        for (const [id, socket] of [[owner.id, target], [member.id, caller]] as const) {
            rpcHandler(id, socket as unknown as Socket, new Map(), all, {
                io: { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as Server, redisRegistry: { enabled: false },
            });
        }
        await triggerSocketHandler(target, SOCKET_RPC_EVENTS.REGISTER, { method });
        expect(all.get(owner.id)?.has(method)).toBeFalsy();
        await triggerSocketHandler(target, SOCKET_RPC_EVENTS.REGISTER, { method, browserAuthorizationVersion: 1 });
        const callback = vi.fn();
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, { method, authorization, requestId: 'browser', params: 'encrypted',
            browserAuthorization: { accountId: owner.id, role: 'admin' } }, callback);
        expect(send).toHaveBeenCalledOnce();
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: false, error: 'Forbidden' }));
    });

    it('never forwards a delegated status request to an old daemon or trusts a client-supplied administrator flag', async () => {
        const { member, owner, machineId } = await managedMachineFixture();
        const method = `${machineId}:${DAEMON_SUPERVISION_STATUS_RPC_METHOD}`;
        const send = vi.fn(async (_event: string, request: unknown) => {
            expect(request).toMatchObject({ supervisionAuthorization: { accountId: member.id, kind: 'account', machineGrant: { administrator: false } } });
            await db.machineGrant.delete({ where: { machineId_accountId: { machineId, accountId: member.id } } });
            return 'private-status';
        });
        const target = createFakeSocket({ id: 'target', data: { clientType: 'machine-scoped', machineId, userId: owner.id },
            timeout: vi.fn(() => ({ emitWithAck: send })) });
        const caller = createFakeSocket({ id: 'caller', data: { clientType: 'user-scoped' } });
        const all = new Map<string, Map<string, Socket>>();
        for (const [id, socket] of [[owner.id, target], [member.id, caller]] as const) {
            rpcHandler(id, socket as unknown as Socket, new Map(), all, {
                io: { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as Server, redisRegistry: { enabled: false },
            });
        }
        const callback = vi.fn();
        const request = { method, requestId: 'status', params: 'encrypted',
            supervisionAuthorization: { accountId: owner.id, machineGrant: { administrator: true } } };
        await triggerSocketHandler(target, SOCKET_RPC_EVENTS.REGISTER, { method });
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, request, callback);
        expect(send).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: false, errorCode: 'RPC_METHOD_NOT_AVAILABLE' }));
        await triggerSocketHandler(target, SOCKET_RPC_EVENTS.REGISTER, { method, supervisionAuthorizationVersion: 1 });
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, request, callback);
        expect(send).toHaveBeenCalledOnce();
        expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: 'Forbidden' }));
    });

    function managedCheck(socket: ReturnType<typeof createFakeSocket>, userId: string) {
        rpcHandler(userId, socket as unknown as Socket, new Map(), new Map(), {
            io: { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as Server, redisRegistry: { enabled: false },
        });
        return async (params: unknown) => {
            const callback = vi.fn();
            await triggerSocketHandler(socket, SOCKET_RPC_EVENTS.CALL, { method: SUPERVISION_MANAGED_CHECK_RPC_METHOD, params }, callback);
            expect(callback).toHaveBeenCalledOnce();
            return callback.mock.calls[0][0];
        };
    }

    async function managedCheckFixture() {
        const { owner, member, machineId, session, admin } = await managedMachineFixture();
        const where = { machineId_accountId: { machineId, accountId: member.id } };
        const grant = await db.machineGrant.findUniqueOrThrow({ where });
        const params = { controllerAccountId: member.id, grantCreatedAt: grant.createdAt.getTime() };
        const data = { clientType: 'machine-scoped', userId: owner.id, machineId };
        const daemon = Object.assign(createFakeSocket({ data: { ...data } }), {
            nsp: { in: () => ({ disconnectSockets: vi.fn() }) },
        });
        return { owner, member, machineId, session, admin, where, grant, params, data, daemon, check: managedCheck(daemon, owner.id) };
    }

    it('checks the exact ready managed grant before any runtime is bound', async () => {
        const { member, machineId, where, grant, params, check, owner } = await managedCheckFixture();
        const stale = { ok: true, current: false };
        expect(await check(params)).toEqual({ ok: true, current: true });
        expect(await check({ ...params, controllerAccountId: owner.id })).toEqual(stale);
        for (const dataEncryptionKey of [null, Buffer.alloc(0)]) {
            await db.machineGrant.update({ where, data: { dataEncryptionKey } });
            expect(await check(params)).toEqual(stale);
        }
        await db.machineGrant.delete({ where });
        expect(await check(params)).toEqual(stale);
        const renewed = { ...params, grantCreatedAt: params.grantCreatedAt + 1 };
        await db.machineGrant.create({ data: { ...grant, createdAt: new Date(renewed.grantCreatedAt) } });
        expect(await check(params)).toEqual(stale);
        expect(await check(renewed)).toEqual({ ok: true, current: true });
        const machine = { id: machineId };
        for (const data of [{ revokedAt: new Date() }, { revokedAt: null, replacedByMachineId: randomUUID() },
            { replacedByMachineId: null, managedIdentityAccountId: null }]) {
            await db.machine.update({ where: machine, data });
            expect(await check(renewed)).toEqual(stale);
        }
        await db.machine.update({ where: machine, data: { managedIdentityAccountId: owner.id } });
        await db.account.update({ where: { id: owner.id }, data: { managedRole: 'member' } });
        expect(await check(renewed)).toEqual(stale);
        await db.account.update({ where: { id: owner.id }, data: { managedRole: 'machine' } });
        expect(await check(renewed)).toEqual({ ok: true, current: true });
        await disableAccount({ accountId: member.id, env: process.env, reason: 'test' });
        expect(await check(renewed)).toEqual(stale);
    });

    it('rejects non-machine callers, malformed checks, summaries and disabled supervision', async () => {
        const { owner, data, params, check, member } = await managedCheckFixture();
        for (const overrides of [{ clientType: 'user-scoped' }, { clientType: 'session-scoped' }, { userId: undefined },
            { machineId: undefined }, { supervisor: {} }, { userId: member.id }]) {
            const call = managedCheck(createFakeSocket({ data: { ...data, ...overrides } }), owner.id);
            expect(await call(params)).toMatchObject({ ok: false });
        }
        expect(await managedCheck(createFakeSocket({ data, connected: false }), owner.id)(params)).toMatchObject({ ok: false });
        const inspection = { sessionId: 's', runtimeId: 'r', targetSessionIds: ['t'] };
        for (const invalid of [{ ...params, machineId: data.machineId }, { ...params, grantCreatedAt: '1' },
            { ...params, controllerAccountId: '' }, { ...params, inspection: { ...inspection, summary: 'private' } },
            ...[[], [''], ['t', 't'], [{ sessionId: 't' }]].map(targetSessionIds => ({ ...params, inspection: { ...inspection, targetSessionIds } }))]) {
            expect(await check(invalid)).toMatchObject({ ok: false });
        }
        process.env.HAPPIER_BUILD_FEATURES_DENY = 'sessions.supervision';
        expect(await check(params)).toMatchObject({ ok: false });
    });

    it('checks the entire inspection against this daemon runtime and keyed admin shares, including stopped targets', async () => {
        const { owner, session, member, admin, machineId, daemon, check, data, params, where } = await managedCheckFixture();
        const create = (tag: string) => db.session.create({ data: { accountId: owner.id, machineId, metadata: '{}', tag, active: false } });
        const supervisor = await create(privateSupervisionSessionTag(member.id, randomUUID()));
        const stopped = await create(randomUUID());
        const bind = () => bindSupervisorRuntime(daemon as unknown as Socket, { ...params, sessionId: supervisor.id });
        const bound = await bind();
        expect(bound).toMatchObject({ ok: true });
        const inspection = { sessionId: supervisor.id, runtimeId: (bound as { runtimeId: string }).runtimeId, targetSessionIds: [session.id, stopped.id] };
        const request = { ...params, inspection };
        const stale = { ok: true, current: false };
        expect(await check(request)).toEqual(stale);
        const share = await db.sessionShare.create({ data: { sessionId: stopped.id, sharedByUserId: owner.id,
            sharedWithUserId: member.id, accessLevel: 'admin', canApprovePermissions: true, encryptedDataKey: Buffer.from([1]) } });
        const queryCount = async () => {
            const { counters } = await db.$metrics.json();
            return counters.find(metric => metric.key === 'prisma_datasource_queries_total')!.value;
        };
        const before = await queryCount();
        expect(await check({ ...params, inspection: { ...inspection, targetSessionIds: [session.id] } })).toEqual({ ok: true, current: true });
        const afterSingle = await queryCount();
        expect(afterSingle).toBeGreaterThan(before);
        expect(await check(request)).toEqual({ ok: true, current: true });
        expect(await queryCount() - afterSingle).toBe(afterSingle - before);
        expect(await managedCheck(createFakeSocket({ data }), owner.id)(request)).toEqual(stale);
        for (const change of [{ runtimeId: randomUUID() }, { sessionId: session.id }, { targetSessionIds: [session.id, 'missing'] },
            { targetSessionIds: [session.id, supervisor.id] }]) {
            expect(await check({ ...params, inspection: { ...inspection, ...change } })).toEqual(stale);
        }
        const adminGrant = await db.machineGrant.findUniqueOrThrow({ where: { machineId_accountId: { machineId, accountId: admin.id } } });
        expect(await check({ controllerAccountId: admin.id, grantCreatedAt: adminGrant.createdAt.getTime(),
            inspection: { ...inspection, targetSessionIds: [session.id] } })).toEqual(stale);
        for (const change of [{ encryptedDataKey: null }, { encryptedDataKey: Buffer.alloc(0) },
            { encryptedDataKey: Buffer.from([1]), accessLevel: 'edit' as const },
            { accessLevel: 'admin' as const, canApprovePermissions: false }]) {
            await db.sessionShare.update({ where: { id: share.id }, data: change });
            expect(await check(request)).toEqual(stale);
        }
        await db.sessionShare.update({ where: { id: share.id }, data: { canApprovePermissions: true } });
        const other = await seed();
        for (const change of [{ machineId: null }, { machineId: other.machineId }, { accountId: other.owner.id }, { archivedAt: new Date() },
            { encryptionMode: 'plain' }, { tag: privateSupervisionSessionTag(member.id, randomUUID()) },
            { tag: `supervision-${randomUUID()}` }, { tag: 'system:voice' }]) {
            await db.session.update({ where: { id: stopped.id }, data: { machineId, accountId: owner.id, tag: stopped.tag,
                encryptionMode: 'e2ee', archivedAt: null, ...change } });
            expect(await check(request)).toEqual(stale);
        }
        await db.session.update({ where: { id: stopped.id }, data: { tag: stopped.tag } });
        await db.session.update({ where: { id: supervisor.id }, data: { machineId: null } });
        expect(await check(request)).toEqual(stale);
        await db.session.update({ where: { id: supervisor.id }, data: { machineId } });
        expect(await check(request)).toEqual({ ok: true, current: true });
        await bind();
        expect(await check(request)).toEqual(stale);
        await db.machineGrant.update({ where, data: { createdAt: new Date(params.grantCreatedAt + 1) } });
        const runtime = daemon.data?.supervisionRuntime as { runtimeId: string };
        expect(await check({ ...request, grantCreatedAt: params.grantCreatedAt + 1, inspection: { ...inspection, runtimeId: runtime.runtimeId } })).toEqual(stale);
    });

    it('binds a managed supervisor to one controller, machine and current grant, not the machine identity', async () => {
        const { owner, session, machineId, member, admin } = await managedMachineFixture();
        const controller = member.id;
        const where = { machineId_accountId: { machineId, accountId: controller } };
        const grant = await db.machineGrant.findUniqueOrThrow({ where });
        const supervisor = await db.session.create({ data: { accountId: owner.id, machineId, metadata: '{}',
            tag: `supervision-private-v1:${controller}:${randomUUID()}` } });
        const daemon = createFakeSocket({ data: { clientType: 'machine-scoped', userId: owner.id, machineId } });
        const target = createFakeSocket({ data: { clientType: 'session-scoped', userId: owner.id,
            sessionScopedBinding: { sessionId: session.id, machineId, proof: 'machine-access-key' } } });
        const io = { in: () => ({ fetchSockets: async () => [daemon] }) } as unknown as Server;
        const request = { sessionId: supervisor.id, controllerAccountId: controller, grantCreatedAt: grant.createdAt.getTime() };
        const result = await bindSupervisorRuntime(daemon as unknown as Socket, request);
        expect(result).toMatchObject({ ok: true });
        const { token, runtimeId } = result as { token: string; runtimeId: string };
        const claims = await auth.verifySupervisorToken(token);
        expect(claims?.accountId).toBe(controller);
        const current = (accountId: string) => validateSupervisorReference(io, target as unknown as Socket, { accountId, sessionId: supervisor.id, runtimeId });
        expect(await isSupervisorRuntimeCurrent(io, claims!)).toBe(true);
        expect(await current(controller)).toMatchObject({ current: true });
        expect(await current(admin.id)).toMatchObject({ current: false });
        expect(await managedSessionAccess(admin.id, supervisor.id)).toBeNull();
        await db.machineGrant.delete({ where });
        expect(await current(controller)).toMatchObject({ current: false });
        expect(await isSupervisorRuntimeCurrent(io, claims!)).toBe(false);
        await db.machineGrant.create({ data: { ...grant, createdAt: new Date(grant.createdAt.getTime() + 10) } });
        expect(await current(controller)).toMatchObject({ current: false });
        expect(await isSupervisorRuntimeCurrent(io, claims!)).toBe(false);
        expect(await bindSupervisorRuntime(daemon as unknown as Socket, request)).toMatchObject({ ok: false });
    });

    async function seed() {
        const owner = await db.account.create({
            data: { publicKey: `pk-${randomUUID()}` },
            select: { id: true },
        });
        const machineId = `machine-${randomUUID()}`;
        await db.machine.create({
            data: { id: machineId, accountId: owner.id, metadata: "{}" },
        });
        const session = await db.session.create({
            data: {
                accountId: owner.id,
                tag: `session-${randomUUID()}`,
                metadata: "{}",
                active: false,
                runtimeActivityState: "unknown",
                runtimeActivityActiveCount: 0,
                runtimeActivityRevision: 0n,
            },
            select: { id: true },
        });
        await db.accessKey.create({
            data: { accountId: owner.id, machineId, sessionId: session.id, data: "encrypted" },
        });
        const presence = createSessionPublisherPresence();
        const registered = await presence.registerPublisher({
            socket: {},
            binding: { accountId: owner.id, machineId, sessionId: session.id },
            completeActivitySnapshot: { state: "active", activeCount: 1 },
        });
        if (registered.status !== "registered") throw new Error("expected publisher registration");
        return { owner, machineId, session, presence };
    }

    async function callStop(params: Readonly<{
        targetResponse: unknown;
        beforeResponse?: () => Promise<void>;
        sharedAccess?: "admin" | "edit" | "view" | "revoked";
        method?: "killSession" | "arbitrary-machine-rpc";
        omitAuthorization?: boolean;
        mismatchedMachine?: boolean;
        revokeAfterCapture?: "share" | "machine-binding";
        revokeBeforeCall?: "machine" | "machine-binding";
    }>) {
        const seeded = await seed();
        let callerId = seeded.owner.id;
        if (params.sharedAccess) {
            const recipient = await db.account.create({ data: { publicKey: `recipient-${randomUUID()}` } });
            callerId = recipient.id;
            if (params.sharedAccess !== "revoked") {
                await db.sessionShare.create({ data: { sessionId: seeded.session.id, sharedByUserId: seeded.owner.id,
                    sharedWithUserId: callerId, accessLevel: params.sharedAccess } });
            }
        }
        const requestedMachineId = params.mismatchedMachine ? `machine-${randomUUID()}` : seeded.machineId;
        if (params.mismatchedMachine) await db.machine.create({ data: { id: requestedMachineId, accountId: seeded.owner.id, metadata: "{}" } });
        const method = params.method === "killSession" ? `${seeded.session.id}:${RPC_METHODS.KILL_SESSION}`
            : `${requestedMachineId}:${params.method ?? RPC_METHODS.STOP_SESSION}`;
        const targetEmitWithAck = vi.fn(async () => {
            await params.beforeResponse?.();
            if (params.method === "killSession") return params.targetResponse;
            const isStopped = (
                params.targetResponse
                && typeof params.targetResponse === "object"
                && !Array.isArray(params.targetResponse)
                && (params.targetResponse as { status?: unknown }).status === "stopped"
            );
            return {
                v: 1,
                result: params.targetResponse,
                ...(isStopped
                    ? { acknowledgement: { kind: "session.stop", status: "stopped" } }
                    : {}),
            };
        });
        const binding = await resolveSessionScopedSocketBinding({ userId: seeded.owner.id, sessionId: seeded.session.id, machineId: seeded.machineId });
        if (!binding.ok) throw new Error("expected current runner binding");
        const target = createFakeSocket({
            id: "target-socket",
            data: params.method === "killSession" ? { clientType: "session-scoped", sessionId: seeded.session.id,
                machineId: seeded.machineId, sessionScopedBinding: binding.binding }
                : { clientType: "machine-scoped", machineId: requestedMachineId },
            timeout: vi.fn(() => ({ emitWithAck: targetEmitWithAck })),
        });
        const caller = createFakeSocket({ id: "caller-socket" });
        const callback = vi.fn();
        const allRpcListeners = new Map<string, Map<string, Socket>>([
            [seeded.owner.id, new Map([[method, target as unknown as Socket]])],
        ]);

        rpcHandler(
            callerId,
            caller as unknown as Socket,
            new Map(),
            allRpcListeners,
            {
                io: { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as Server,
                redisRegistry: { enabled: false },
                sessionPublisherPresence: seeded.presence,
            },
        );
        if (params.revokeBeforeCall === "machine") {
            await db.machine.update({ where: { id: seeded.machineId }, data: { revokedAt: new Date(), active: false } });
        } else if (params.revokeBeforeCall === "machine-binding") {
            await db.accessKey.delete({ where: { accountId_machineId_sessionId: {
                accountId: seeded.owner.id, machineId: seeded.machineId, sessionId: seeded.session.id,
            } } });
        }
        const realTransaction = db.$transaction.bind(db);
        if (params.revokeAfterCapture) {
            // Delay the real capture transaction's response at the DB boundary, then revoke
            // authority before transport dispatch. Internal access and presence owners stay real.
            const transactionBoundary = vi.fn(realTransaction).mockImplementationOnce(async (transaction, options) => {
                const result = await realTransaction(transaction, options);
                if (params.revokeAfterCapture === "share") {
                    await db.sessionShare.delete({ where: { sessionId_sharedWithUserId: { sessionId: seeded.session.id, sharedWithUserId: callerId } } });
                } else {
                    await db.accessKey.delete({ where: { accountId_machineId_sessionId: { accountId: seeded.owner.id, machineId: seeded.machineId, sessionId: seeded.session.id } } });
                }
                return result;
            });
            // Prisma's overloaded DB adapter loses callback overload inference in the boundary spy.
            db.$transaction = transactionBoundary as unknown as typeof db.$transaction;
        }
        try {
            await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
                method,
                params: "opaque-encrypted-stop-request",
                ...(!params.omitAuthorization ? { authorization: {
                    kind: "session.write",
                    sessionId: seeded.session.id,
                } } : {}),
            }, callback);
        } finally {
            if (params.revokeAfterCapture) db.$transaction = realTransaction;
        }
        return { ...seeded, callback, targetEmitWithAck };
    }

    it("marks the exact session inactive only after the daemon proves it stopped", async () => {
        const result = await callStop({ targetResponse: { status: "stopped" } });

        expect(result.targetEmitWithAck).toHaveBeenCalledOnce();
        expect(result.targetEmitWithAck).toHaveBeenCalledWith(
            SOCKET_RPC_EVENTS.REQUEST,
            {
                method: `${result.machineId}:${RPC_METHODS.STOP_SESSION}`,
                params: "opaque-encrypted-stop-request",
                authorization: {
                    kind: "session.write",
                    sessionId: result.session.id,
                },
                transportResponseEnvelopeVersion: 1,
            },
        );
        expect(result.callback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "stopped" },
        });
        await expect(db.session.findUniqueOrThrow({
            where: { id: result.session.id },
            select: { active: true },
        })).resolves.toEqual({ active: false });
    });

    it("does not dispatch a request cancelled during pre-dispatch authorization", async () => {
        const owner = await db.account.create({ data: { publicKey: `cancel-owner-${randomUUID()}` } });
        const emitWithAck = vi.fn(async () => "encrypted-result");
        const target = createFakeSocket({ id: "cancel-target", data: { clientType: "user-scoped" }, timeout: () => ({ emitWithAck }) });
        const caller = createFakeSocket({ id: "cancel-caller" });
        const callback = vi.fn();
        const listeners = new Map([[owner.id, new Map([["echo", target as unknown as Socket]])]]);
        rpcHandler(owner.id, caller as unknown as Socket, new Map(), listeners, {
            io: { to: () => ({ emit: vi.fn() }) } as unknown as Server,
            redisRegistry: { enabled: false },
        });
        const pending = triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL,
            { method: "echo", params: "opaque", requestId: "cancel-before-dispatch" }, callback);
        await Promise.resolve();
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CANCEL, { requestId: "cancel-before-dispatch" });
        await pending;
        expect(callback).toHaveBeenCalledWith({ ok: false, error: "RPC request cancelled by caller" });
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it.each(["machine", "machine-binding"] as const)("rejects a shared-admin runner stop after its %s is revoked", async (revokeBeforeCall) => {
        const result = await callStop({ targetResponse: "encrypted-stop-result", sharedAccess: "admin", method: "killSession", revokeBeforeCall });
        expect(result.callback).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
        expect(result.targetEmitWithAck).not.toHaveBeenCalled();
        expect(await db.session.findUniqueOrThrow({ where: { id: result.session.id }, select: { active: true } })).toEqual({ active: true });
    });

    it("routes an ordinary shared admin stop to the exact hosting machine without machine-wide access", async () => {
        const result = await callStop({ targetResponse: { status: "stopped" }, sharedAccess: "admin" });
        expect(result.callback).toHaveBeenCalledWith({ ok: true, result: { status: "stopped" } });
        expect(result.targetEmitWithAck).toHaveBeenCalledWith(SOCKET_RPC_EVENTS.REQUEST, expect.objectContaining({
            method: `${result.machineId}:${RPC_METHODS.STOP_SESSION}`,
            authorization: { kind: "session.write", sessionId: result.session.id },
        }));
        expect(await db.machineGrant.count({ where: { machineId: result.machineId } })).toBe(0);
        expect(await db.session.findUniqueOrThrow({ where: { id: result.session.id } })).toMatchObject({ active: false });
    });

    it("routes the session-specific killSession fallback for a shared admin", async () => {
        const result = await callStop({ targetResponse: "encrypted-stop-result", sharedAccess: "admin", method: "killSession" });
        expect(result.callback).toHaveBeenCalledWith({ ok: true, result: "encrypted-stop-result" });
        expect(result.targetEmitWithAck).toHaveBeenCalledWith(SOCKET_RPC_EVENTS.REQUEST, expect.objectContaining({
            method: `${result.session.id}:${RPC_METHODS.KILL_SESSION}`,
        }));
    });

    it.each([
        { sharedAccess: "admin", omitAuthorization: true },
        { sharedAccess: "admin", mismatchedMachine: true },
        { sharedAccess: "admin", method: "arbitrary-machine-rpc" },
        { sharedAccess: "admin", revokeAfterCapture: "share" },
        { sharedAccess: "admin", revokeAfterCapture: "machine-binding" },
        { sharedAccess: "view" },
        { sharedAccess: "revoked" },
        { sharedAccess: "edit" },
    ] as const)("does not dispatch unauthorized shared stop or machine control: %j", async (options) => {
        const result = await callStop({ targetResponse: { status: "stopped" }, ...options });
        expect(result.callback).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
        expect(result.targetEmitWithAck).not.toHaveBeenCalled();
        expect(await db.session.findUniqueOrThrow({ where: { id: result.session.id } })).toMatchObject({ active: true });
    });

    it("keeps the session active when physical termination is only requested", async () => {
        const result = await callStop({ targetResponse: { status: "requested" } });

        expect(result.callback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "requested" },
        });
        await expect(db.session.findUniqueOrThrow({
            where: { id: result.session.id },
            select: { active: true },
        })).resolves.toEqual({ active: true });
    });

    it("does not close a successor publisher that registers while stop is in flight", async () => {
        let successorFence: Date | null = null;
        let seededPresence: ReturnType<typeof createSessionPublisherPresence> | null = null;
        let successorBinding: Readonly<{ accountId: string; machineId: string; sessionId: string }> | null = null;
        const seeded = await seed();
        seededPresence = seeded.presence;
        successorBinding = {
            accountId: seeded.owner.id,
            machineId: seeded.machineId,
            sessionId: seeded.session.id,
        };
        const method = `${seeded.machineId}:${RPC_METHODS.STOP_SESSION}`;
        const target = createFakeSocket({
            id: "target-socket",
            data: { clientType: "machine-scoped", machineId: seeded.machineId },
            timeout: vi.fn(() => ({
                emitWithAck: async () => {
                    const successor = await seededPresence!.registerPublisher({
                        socket: {},
                        binding: successorBinding!,
                        completeActivitySnapshot: { state: "active", activeCount: 1 },
                    });
                    if (successor.status !== "registered") throw new Error("expected successor registration");
                    successorFence = successor.committedFence;
                    return {
                        v: 1,
                        result: { status: "stopped" },
                        acknowledgement: { kind: "session.stop", status: "stopped" },
                    };
                },
            })),
        });
        const caller = createFakeSocket({ id: "caller-socket" });
        const callback = vi.fn();

        rpcHandler(
            seeded.owner.id,
            caller as unknown as Socket,
            new Map(),
            new Map([[seeded.owner.id, new Map([[method, target as unknown as Socket]])]]),
            {
                io: {} as Server,
                redisRegistry: { enabled: false },
                sessionPublisherPresence: seeded.presence,
            },
        );
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
            method,
            params: "opaque-encrypted-stop-request",
            authorization: {
                kind: "session.write",
                sessionId: seeded.session.id,
            },
        }, callback);

        expect(callback).toHaveBeenCalledWith({
            ok: false,
            error: "Session resumed while stop was in progress",
        });
        const stored = await db.session.findUniqueOrThrow({
            where: { id: seeded.session.id },
            select: { active: true, lastActiveAt: true },
        });
        expect(stored.active).toBe(true);
        expect(stored.lastActiveAt).toEqual(successorFence);
    });
});
