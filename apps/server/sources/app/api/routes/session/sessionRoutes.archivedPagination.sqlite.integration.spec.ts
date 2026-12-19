import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { encodeV2SessionListCursorV1, encodeV2SessionListCursorV2 } from "@happier-dev/protocol";
import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";
import type { Fastify as AppFastify } from "../../types";
import { createAppCloseTracker } from "../../testkit/appLifecycle";
import { registerSessionListingRoutes } from "./registerSessionListingRoutes";

const { trackApp, closeTrackedApps } = createAppCloseTracker();

describe("archived pagination over real SQLite", () => {
    let harness: LightSqliteHarness;
    let restoreFindMany: (() => void) | undefined;
    beforeAll(async () => {
        harness = await createLightSqliteHarness({ tempDirPrefix: "happier-archive-pagination-", initAuth: true,
            initEncrypt: false, initFiles: false });
    }, 180_000);
    afterEach(async () => {
        restoreFindMany?.();
        restoreFindMany = undefined;
        await closeTrackedApps();
        harness.resetEnv();
        await db.accessKey.deleteMany();
        await db.sessionShare.deleteMany();
        await db.session.deleteMany();
        await db.account.deleteMany();
    });
    afterAll(async () => { await harness.close(); });

    async function seed() {
        const account = await db.account.create({ data: { publicKey: randomUUID() } });
        const other = await db.account.create({ data: { publicKey: randomUUID() } });
        for (const [id, activity, archive] of [
            ["z", 1, 300], ["y", 900, 300], ["x", 800, 200], ["w", 999, 100],
            ["normal-a", 20, null], ["normal-z", 10, null],
        ] as const) {
            await db.session.create({ data: { id, accountId: account.id, tag: id, metadata: "{}",
                createdAt: new Date(activity), meaningfulActivityAt: new Date(activity), active: false,
                archivedAt: archive === null ? null : new Date(archive) } });
        }
        await db.session.create({ data: { id: "denied", accountId: other.id, tag: "denied", metadata: "{}",
            archivedAt: new Date(1000) } });
        await db.session.create({ data: { id: "shared", accountId: other.id, tag: "shared", metadata: "{}",
            meaningfulActivityAt: new Date(1), archivedAt: new Date(250) } });
        await db.sessionShare.create({ data: { sessionId: "shared", sharedByUserId: other.id,
            sharedWithUserId: account.id, encryptedDataKey: new Uint8Array([1]) } });
        await db.sessionShare.create({ data: { sessionId: "z", sharedByUserId: account.id,
            sharedWithUserId: account.id, encryptedDataKey: new Uint8Array([1]) } });
        const app = Fastify({ logger: false });
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        // App-local auth decorations are installed by enableAuthentication at this system boundary.
        const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as AppFastify;
        enableAuthentication(typed);
        registerSessionListingRoutes(typed);
        trackApp(app);
        const token = await auth.createToken(account.id);
        async function read(path = "/v2/sessions/archived", cursor?: string) {
            return await app.inject({ method: "GET", url: `${path}?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
                headers: { authorization: `Bearer ${token}` } });
        }
        return { read };
    }

    it("walks archive-time order across ties and activity inversions, including visible shares", async () => {
        const { read } = await seed();
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
            const response = await read(undefined, cursor);
            expect(response.statusCode, response.body).toBe(200);
            const body = response.json<{ sessions: Array<{ id: string }>; nextCursor: string | null; hasNext: boolean }>();
            ids.push(...body.sessions.map((session) => session.id));
            expect(body.hasNext).toBe(body.nextCursor !== null);
            if (body.nextCursor) expect(body.nextCursor).toBe(encodeV2SessionListCursorV1(body.sessions[0].id));
            cursor = body.nextCursor ?? undefined;
        } while (cursor);
        expect(ids).toEqual(["z", "y", "shared", "x", "w"]);
    });

    it("resolves both legacy cursor formats from the visible archived row, ignoring V2 activity", async () => {
        const { read } = await seed();
        for (const cursor of [encodeV2SessionListCursorV1("y"),
            encodeV2SessionListCursorV2({ sessionId: "y", meaningfulActivityAt: 0 })]) {
            const response = await read(undefined, cursor);
            expect(response.statusCode, response.body).toBe(200);
            expect(response.json().sessions.map((s: { id: string }) => s.id)).toEqual(["shared"]);
        }
    });

    it("rejects missing, denied, restored and deleted anchors; a fresh first page recovers", async () => {
        const { read } = await seed();
        await db.session.update({ where: { id: "z" }, data: { archivedAt: null } });
        await db.session.delete({ where: { id: "y" } });
        for (const sessionId of ["missing", "denied", "z", "y"]) {
            for (const cursor of [encodeV2SessionListCursorV1(sessionId),
                encodeV2SessionListCursorV2({ sessionId, meaningfulActivityAt: 999 })]) {
                const response = await read(undefined, cursor);
                expect(response.statusCode, response.body).toBe(400);
                expect(response.json()).toEqual({ error: "Invalid cursor format" });
            }
        }
        const fresh = await read();
        expect(fresh.json().sessions.map((s: { id: string }) => s.id)).toEqual(["shared"]);
    });

    it("keeps archive reads index-bindable rather than scanning all sessions through a correlated share predicate", async () => {
        const { read } = await seed();
        // Observe, do not replace, the real persistent database boundary.
        const model = db.session as unknown as { findMany: (args: { where: unknown }) => Promise<unknown> };
        const original = model.findMany.bind(model);
        const predicates: unknown[] = [];
        model.findMany = async (args) => { predicates.push(args.where); return await original(args); };
        restoreFindMany = () => { model.findMany = original; };
        const response = await read();
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().sessions.map((s: { id: string }) => s.id)).toEqual(["z"]);
        expect(predicates.length).toBeGreaterThan(0);
        for (const predicate of predicates) {
            expect(JSON.stringify(predicate)).not.toContain('"shares"');
            expect(predicate).toEqual(expect.objectContaining({ AND: expect.any(Array) }));
        }
    });

    it("leaves the ordinary pager on meaningful activity and V2 cursors", async () => {
        const { read } = await seed();
        const first = await read("/v2/sessions");
        expect(first.statusCode, first.body).toBe(200);
        const body = first.json();
        expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(["normal-a"]);
        expect(body.nextCursor).toBe(encodeV2SessionListCursorV2({ sessionId: "normal-a", meaningfulActivityAt: 20 }));
        const second = await read("/v2/sessions", body.nextCursor);
        expect(second.json().sessions.map((s: { id: string }) => s.id)).toEqual(["normal-z"]);
        expect(second.json().hasNext).toBe(false);
    });
});
