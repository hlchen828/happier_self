import { createHash, randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { createSessionPublisherPresence } from "@/app/presence/sessionPublisherPresence";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { authorizeSessionScopedMachineBinding } from "../../socket/sessionRelayAuthCache";
import { createAppCloseTracker } from "../../testkit/appLifecycle";
import { sessionRoutes } from "./sessionRoutes";
import { eventRouter, type MachineScopedConnection } from '@/app/events/eventRouter';
import { createFakeSocket } from '../../testkit/socketHarness';
import type { Socket } from 'socket.io';

const historicalLinkTag = () => `direct:v1:${createHash("sha256").update(randomUUID()).digest("hex")}`;

const { trackApp, closeTrackedApps } = createAppCloseTracker();

function createTestApp() {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    // Test-boundary bridge: route helpers use the app-local Fastify alias with auth decorations.
    const typed = app.withTypeProvider<ZodTypeProvider>() as any;
    enableAuthentication(typed);
    sessionRoutes(typed);
    return trackApp(typed);
}

describe("session create/load before publisher registration (SQLite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-session-create-register-sqlite-",
            initAuth: true,
            initEncrypt: true,
        });
    }, 120_000);

    afterEach(async () => {
        await closeTrackedApps();
        harness.resetEnv();
        await db.accessKey.deleteMany();
        await db.machine.deleteMany();
        await db.session.deleteMany();
        await db.account.deleteMany();
    });

    afterAll(async () => {
        await harness.close();
    });

    it("binds unmanaged births to an owned database machine without rebinding existing or unknown provenance", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const machine = await db.machine.create({ data: { id: randomUUID(), accountId: account.id, metadata: "{}" } });
        const otherOwnedMachine = await db.machine.create({ data: { id: randomUUID(), accountId: account.id, metadata: "{}" } });
        const headers = { authorization: `Bearer ${await auth.createToken(account.id)}` };
        const payload = { tag: randomUUID(), machineId: machine.id, metadata: JSON.stringify({ machineId: "untrusted-metadata-machine" }) };
        const created = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload });
        expect(created.statusCode).toBe(200);
        const id = created.json().session.id as string;
        expect(await db.session.findUniqueOrThrow({ where: { id } })).toMatchObject({ machineId: machine.id });
        const listed = await app.inject({ method: "GET", url: `/v2/sessions/${id}`, headers });
        expect(listed.statusCode).toBe(200);
        expect(listed.json().session).toMatchObject({ id, machineId: machine.id });

        const replayed = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload: { ...payload, machineId: otherOwnedMachine.id } });
        expect(replayed.statusCode).toBe(200);
        expect(replayed.json()).toMatchObject({ resolution: "existing", session: { id } });
        expect(await db.session.findUniqueOrThrow({ where: { id } })).toMatchObject({ machineId: machine.id });

        const legacyPayload = { tag: randomUUID(), metadata: JSON.stringify({ machineId: machine.id }) };
        const unknown = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload: legacyPayload });
        expect(unknown.statusCode).toBe(200);
        const unknownId = unknown.json().session.id as string;
        const resumed = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload: { ...legacyPayload, machineId: machine.id } });
        expect(resumed.statusCode).toBe(200);
        expect(await db.session.findUniqueOrThrow({ where: { id: unknownId } })).toMatchObject({ machineId: null });
    });

    it('pushes bodyless birth, message and deletion facts only to the persisted source machine', async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}`, encryptionMode: 'plain' } });
        const machine = await db.machine.create({ data: { id: randomUUID(), accountId: account.id, metadata: '{}' } });
        const sibling = await db.machine.create({ data: { id: randomUUID(), accountId: account.id, metadata: '{}' } });
        const outsider = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const recipients = [
            { userId: account.id, machineId: machine.id },
            { userId: account.id, machineId: sibling.id },
            { userId: outsider.id, machineId: machine.id },
        ].map((identity) => {
            const socket = createFakeSocket();
            // Socket emission is the only replaced boundary; actual router, auth, routes and SQLite run.
            const connection: MachineScopedConnection = { ...identity, connectionType: 'machine-scoped', socket: socket as unknown as Socket };
            eventRouter.addConnection(identity.userId, connection);
            return { socket, connection };
        });
        const headers = { authorization: `Bearer ${await auth.createToken(account.id)}` };
        const hints = () => recipients[0].socket.emit.mock.calls.filter(([event, payload]) => event === 'update' && payload.body.t === 'session-changed');
        try {
            const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers,
                payload: { tag: randomUUID(), machineId: machine.id, metadata: JSON.stringify({ machineId: sibling.id }), encryptionMode: 'e2ee' } });
            expect(created.statusCode, created.body).toBe(200);
            const sessionId: string = created.json().session.id;
            expect(hints().map(([, payload]) => payload.body)).toEqual([{ t: 'session-changed', sessionId }]);
            const appended = await app.inject({ method: 'POST', url: `/v2/sessions/${sessionId}/messages`, headers,
                payload: { localId: randomUUID(), messageRole: 'user', content: { t: 'encrypted', c: Buffer.from('synthetic ciphertext').toString('base64') } } });
            expect(appended.statusCode, appended.body).toBe(200);
            expect(hints()).toHaveLength(2);
            const deleted = await app.inject({ method: 'DELETE', url: `/v1/sessions/${sessionId}`, headers });
            expect(deleted.statusCode, deleted.body).toBe(200);
            expect(hints().map(([, payload]) => payload.body)).toEqual(Array.from({ length: 3 }, () => ({ t: 'session-changed', sessionId })));
            expect(await db.session.findUnique({ where: { id: sessionId } })).toBeNull();
            for (const recipient of recipients.slice(1)) expect(recipient.socket.emit).not.toHaveBeenCalled();
        } finally {
            for (const { connection } of recipients) eventRouter.removeConnection(connection.userId, connection);
        }
    });

    it.each(["foreign", "missing", "revoked", "replaced"])("rejects an unmanaged birth claiming a %s database machine", async (kind) => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const outsider = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const machineId = randomUUID();
        if (kind !== "missing") {
            await db.machine.create({ data: {
                id: machineId,
                accountId: kind === "foreign" ? outsider.id : account.id,
                metadata: "{}",
                ...(kind === "revoked" ? { revokedAt: new Date() } : {}),
                ...(kind === "replaced" ? { replacedByMachineId: randomUUID() } : {}),
            } });
        }
        const response = await app.inject({
            method: "POST", url: "/v1/sessions",
            headers: { authorization: `Bearer ${await auth.createToken(account.id)}` },
            payload: { tag: randomUUID(), machineId, metadata: "{}" },
        });
        expect(response.statusCode).toBe(403);
        expect(await db.session.count({ where: { accountId: account.id } })).toBe(0);
    });

    it("preserves imported source dates in storage and listing without replacing them on reuse", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const sourceCreatedAtMs = Date.parse("2025-01-02T12:00:00.000Z");
        const sourceUpdatedAtMs = Date.parse("2025-02-03T12:00:00.000Z");
        const payload = {
            tag: historicalLinkTag(), metadata: "{}", encryptionMode: "e2ee",
            sourceCreatedAtMs, sourceUpdatedAtMs,
        };
        const response = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload });
        expect(response.statusCode).toBe(200);
        const id = response.json().session.id as string;
        const stored = await db.session.findUniqueOrThrow({ where: { id } });
        expect(stored.createdAt.getTime()).toBe(sourceCreatedAtMs);
        expect(stored.meaningfulActivityAt?.getTime()).toBe(sourceUpdatedAtMs);
        expect(stored.active).toBe(false);
        const listed = await app.inject({ method: "GET", url: "/v1/sessions", headers });
        expect(listed.json().sessions).toContainEqual(expect.objectContaining({
            id, createdAt: sourceCreatedAtMs, meaningfulActivityAt: sourceUpdatedAtMs,
        }));

        const replayed = await app.inject({ method: "POST", url: "/v1/sessions", headers, payload });
        expect(replayed.statusCode).toBe(200);
        expect(replayed.json()).toMatchObject({ resolution: "existing", session: { id } });
        const afterReplay = await db.session.findUniqueOrThrow({ where: { id } });
        expect(afterReplay.meaningfulActivityAt?.getTime()).toBe(sourceUpdatedAtMs);

        const resumed = await app.inject({
            method: "POST", url: "/v1/sessions", headers,
            payload: { tag: payload.tag, metadata: payload.metadata, encryptionMode: payload.encryptionMode },
        });
        expect(resumed.statusCode).toBe(200);
        const afterResume = await db.session.findUniqueOrThrow({ where: { id } });
        expect(afterResume.createdAt.getTime()).toBe(sourceCreatedAtMs);
        expect(afterResume.meaningfulActivityAt!.getTime()).toBeGreaterThan(sourceUpdatedAtMs);
        expect(afterResume.lastActiveAt).toEqual(stored.lastActiveAt);
    }, 120_000);

    it.each([
        { sourceUpdatedAtMs: Date.parse("2025-02-03T12:00:00.000Z") },
        { sourceCreatedAtMs: Number.MAX_SAFE_INTEGER, sourceUpdatedAtMs: Number.MAX_SAFE_INTEGER },
    ])("uses the source activity date when creation is absent and clamps future dates: %j", async (dates) => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const before = Date.now();
        const response = await app.inject({
            method: "POST", url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
            payload: { tag: historicalLinkTag(), metadata: "{}", ...dates },
        });
        expect(response.statusCode).toBe(200);
        const session = await db.session.findUniqueOrThrow({ where: { id: response.json().session.id } });
        const activityMs = session.meaningfulActivityAt?.getTime();
        const expected = Math.min(dates.sourceUpdatedAtMs, Date.now());
        expect(activityMs).toBeLessThanOrEqual(expected);
        expect(activityMs).toBeGreaterThanOrEqual(Math.min(dates.sourceUpdatedAtMs, before));
        expect(session.createdAt.getTime()).toBe(activityMs);
        expect(session.active).toBe(false);
    });

    it("keeps wall-clock dates for ordinary births even when source dates are sent", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const before = Date.now();
        const response = await app.inject({
            method: "POST", url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
            payload: { tag: randomUUID(), metadata: "{}", sourceCreatedAtMs: 1000, sourceUpdatedAtMs: 2000 },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().session.createdAt).toBeGreaterThanOrEqual(before);
        const stored = await db.session.findUniqueOrThrow({ where: { id: response.json().session.id } });
        expect(stored.meaningfulActivityAt?.getTime()).toBeGreaterThanOrEqual(before);
    });

    it("keeps a created row inactive through a rejected socket and makes exact registration the sole positive transition", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const tag = `create-register-${randomUUID()}`;

        const createdResponse = await app.inject({
            method: "POST",
            url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
            payload: { tag, metadata: "{}", encryptionMode: "e2ee" },
        });

        expect(createdResponse.statusCode).toBe(200);
        const created = createdResponse.json();
        expect(created).toMatchObject({
            resolution: "created",
            session: {
                active: false,
                runtimeActivityState: "unknown",
                runtimeActivityActiveCount: 0,
                runtimeActivityRevision: 0,
            },
        });
        const sessionId = created.session.id as string;

        const beforeRegistration = await db.session.findUniqueOrThrow({
            where: { id: sessionId },
            select: {
                active: true,
                lastActiveAt: true,
                runtimeActivityState: true,
                runtimeActivityActiveCount: true,
                runtimeActivityRevision: true,
            },
        });
        expect(beforeRegistration).toMatchObject({
            active: false,
            runtimeActivityState: "unknown",
            runtimeActivityActiveCount: 0,
            runtimeActivityRevision: 0n,
        });

        const listBeforeRegistration = await app.inject({
            method: "GET",
            url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(listBeforeRegistration.statusCode).toBe(200);
        expect(listBeforeRegistration.json()).toMatchObject({
            sessions: [expect.objectContaining({
                id: sessionId,
                active: false,
                runtimeActivityState: "unknown",
            })],
        });

        const presence = createSessionPublisherPresence();
        const socket = {};
        await expect(presence.resolveCurrentPublisher({
            socket,
            binding: { accountId: account.id, machineId: `unregistered-${randomUUID()}`, sessionId },
        })).resolves.toEqual({ status: "unregistered" });
        await expect(presence.registerPublisher({
            socket,
            binding: { accountId: account.id, machineId: `missing-${randomUUID()}`, sessionId },
            completeActivitySnapshot: { state: "idle", activeCount: 0 },
        })).resolves.toEqual({ status: "rejected", reason: "unauthorized" });
        await expect(db.session.findUniqueOrThrow({
            where: { id: sessionId },
            select: {
                active: true,
                lastActiveAt: true,
                runtimeActivityState: true,
                runtimeActivityActiveCount: true,
                runtimeActivityRevision: true,
            },
        })).resolves.toEqual(beforeRegistration);

        const machineId = `machine-${randomUUID()}`;
        await db.machine.create({ data: { id: machineId, accountId: account.id, metadata: "{}" } });
        await db.accessKey.create({
            data: { accountId: account.id, machineId, sessionId, data: "encrypted" },
        });
        const registered = await presence.registerPublisher({
            socket,
            binding: { accountId: account.id, machineId, sessionId },
            completeActivitySnapshot: { state: "idle", activeCount: 0 },
        });
        expect(registered.status).toBe("registered");
        if (registered.status !== "registered") throw new Error("expected exact publisher registration");
        expect(registered.committedFence.getTime()).toBeGreaterThan(beforeRegistration.lastActiveAt.getTime());
        await expect(presence.resolveCurrentPublisher({
            socket,
            binding: { accountId: account.id, machineId, sessionId },
        })).resolves.toMatchObject({ status: "current" });

        const listAfterRegistration = await app.inject({
            method: "GET",
            url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(listAfterRegistration.statusCode).toBe(200);
        expect(listAfterRegistration.json()).toMatchObject({
            sessions: [expect.objectContaining({
                id: sessionId,
                active: true,
                activeAt: registered.committedFence.getTime(),
                runtimeActivityState: "idle",
            })],
        });
    }, 120_000);

    it("authorizes shared admins for archive and HTTP deletion without widening view, edit or revoked access", async () => {
        const app = createTestApp();
        const accounts = await Promise.all(["owner", "admin", "view", "edit", "revoked", "outsider"].map(async (role) => {
            const account = await db.account.create({ data: { publicKey: `${role}-${randomUUID()}` } });
            return { ...account, headers: { authorization: `Bearer ${await auth.createToken(account.id)}` } };
        }));
        const [owner, admin, viewer, editor, revoked, outsider] = accounts;
        const created = await app.inject({ method: "POST", url: "/v1/sessions", headers: owner.headers,
            payload: { tag: randomUUID(), metadata: "{}", encryptionMode: "e2ee" } });
        expect(created.statusCode).toBe(200);
        const createdBody: { session: { id: string } } = created.json();
        const sessionId = createdBody.session.id;
        for (const [recipient, accessLevel] of [[admin, "admin"], [viewer, "view"], [editor, "edit"], [revoked, "admin"]] as const) {
            await db.sessionShare.create({ data: { sessionId, sharedByUserId: owner.id, sharedWithUserId: recipient.id, accessLevel } });
        }
        await db.sessionShare.delete({ where: { sessionId_sharedWithUserId: { sessionId, sharedWithUserId: revoked.id } } });
        const beforeDenials = await db.accountChange.findMany();
        for (const recipient of [viewer, editor, revoked, outsider]) {
            expect((await app.inject({ method: "POST", url: `/v2/sessions/${sessionId}/archive`, headers: recipient.headers })).statusCode).toBe(403);
            expect((await app.inject({ method: "DELETE", url: `/v1/sessions/${sessionId}`, headers: recipient.headers })).statusCode).toBe(404);
        }
        expect((await app.inject({ method: "DELETE", url: `/v1/sessions/missing-${randomUUID()}`, headers: admin.headers })).statusCode).toBe(404);
        expect(await db.accountChange.findMany()).toEqual(beforeDenials);
        expect(await db.session.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ archivedAt: null });

        const machineId = randomUUID();
        await db.machine.create({ data: { id: machineId, accountId: owner.id, metadata: "{}" } });
        await db.accessKey.create({ data: { accountId: owner.id, machineId, sessionId, data: "encrypted-binding" } });
        const binding = { accountId: owner.id, machineId, sessionId };
        expect((await authorizeSessionScopedMachineBinding(binding))?.slice().sort()).toEqual([owner.id, admin.id, viewer.id, editor.id].sort());
        const archived = await app.inject({ method: "POST", url: `/v2/sessions/${sessionId}/archive`, headers: admin.headers });
        expect(archived.statusCode).toBe(200);
        expect(await db.session.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ archivedAt: expect.any(Date) });
        expect((await app.inject({ method: "POST", url: `/v2/sessions/${sessionId}/unarchive`, headers: admin.headers })).statusCode).toBe(200);
        const beforeDelete = await db.accountChange.findMany({ where: { kind: "session", entityId: sessionId } });
        const deleted = await app.inject({ method: "DELETE", url: `/v1/sessions/${sessionId}`, headers: admin.headers });
        expect(deleted.statusCode, deleted.body).toBe(200);
        expect(deleted.json()).toEqual({ success: true });
        expect(await db.session.findUnique({ where: { id: sessionId } })).toBeNull();
        expect(await db.sessionShare.count({ where: { sessionId } })).toBe(0);
        expect(await db.accessKey.count({ where: { sessionId } })).toBe(0);
        expect(await authorizeSessionScopedMachineBinding(binding)).toBeNull();
        const changes = await db.accountChange.findMany({ where: { kind: "session", entityId: sessionId } });
        expect(changes.map((change) => change.accountId).sort()).toEqual([owner.id, admin.id, viewer.id, editor.id].sort());
        for (const change of changes) {
            expect(change.cursor).toBeGreaterThan(beforeDelete.find((previous) => previous.accountId === change.accountId)!.cursor);
        }
        expect((await app.inject({ method: "DELETE", url: `/v1/sessions/${sessionId}`, headers: admin.headers })).statusCode).toBe(404);
        const owned = await db.session.create({ data: { accountId: owner.id, tag: randomUUID(), metadata: "{}" } });
        expect((await app.inject({ method: "DELETE", url: `/v1/sessions/${owned.id}`, headers: owner.headers })).statusCode).toBe(200);
    });

    it("clears archive intent on load without asserting reachability or replacing the publisher fence", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const tag = `archived-load-${randomUUID()}`;
        const publisherFence = new Date("2026-07-15T08:00:00.000Z");
        const archivedAt = new Date("2026-07-15T09:00:00.000Z");
        const previousMeaningfulActivityAt = new Date("2026-07-15T07:00:00.000Z");
        const session = await db.session.create({
            data: {
                accountId: account.id,
                tag,
                metadata: "{}",
                active: false,
                lastActiveAt: publisherFence,
                archivedAt,
                meaningfulActivityAt: previousMeaningfulActivityAt,
                runtimeActivityState: "unknown",
                runtimeActivityActiveCount: 0,
                runtimeActivityRevision: 4n,
            },
        });

        const loadedResponse = await app.inject({
            method: "POST",
            url: "/v1/sessions",
            headers: { authorization: `Bearer ${token}` },
            payload: { tag, metadata: "ignored-for-existing", encryptionMode: "e2ee" },
        });

        expect(loadedResponse.statusCode).toBe(200);
        expect(loadedResponse.json()).toMatchObject({
            resolution: "existing",
            session: {
                id: session.id,
                active: false,
                activeAt: publisherFence.getTime(),
                runtimeActivityState: "unknown",
                runtimeActivityRevision: 4,
            },
        });
        const stored = await db.session.findUniqueOrThrow({
            where: { id: session.id },
            select: {
                active: true,
                archivedAt: true,
                lastActiveAt: true,
                meaningfulActivityAt: true,
                runtimeActivityState: true,
                runtimeActivityRevision: true,
            },
        });
        expect(stored).toMatchObject({
            active: false,
            archivedAt: null,
            lastActiveAt: publisherFence,
            runtimeActivityState: "unknown",
            runtimeActivityRevision: 4n,
        });
        if (stored.meaningfulActivityAt === null) {
            throw new Error("expected load to retain a meaningful activity timestamp");
        }
        expect(stored.meaningfulActivityAt.getTime()).toBeGreaterThan(previousMeaningfulActivityAt.getTime());
    }, 120_000);
});
