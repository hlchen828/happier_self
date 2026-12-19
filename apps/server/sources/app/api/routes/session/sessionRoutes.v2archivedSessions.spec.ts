import { beforeEach, describe, expect, it } from "vitest";
import { encodeV2SessionListCursorV2 } from "@happier-dev/protocol";

import {
    createSessionRouteTestBuilder,
    resetSessionRouteMocks,
    sessionFindMany,
    sessionFindFirst,
} from "./sessionRoutes.testkit";

describe("sessionRoutes v2 archived sessions listing", () => {
    beforeEach(() => {
        resetSessionRouteMocks();
        sessionFindMany.mockReset();
        // The list read is issued as one statement per (visibility arm x activity branch); every
        // branch this test does not stub explicitly must still answer with an empty page.
        sessionFindMany.mockResolvedValue([]);
    });

    it("filters to archived sessions and includes archivedAt", async () => {
        const now = new Date(1000);
        sessionFindMany
            .mockResolvedValueOnce([
                {
                    id: "s2",
                    seq: 2,
                    accountId: "u1",
                    encryptionMode: "e2ee",
                    createdAt: now,
                    updatedAt: now,
                    meaningfulActivityAt: now,
                    archivedAt: now,
                    metadata: "m2",
                    metadataVersion: 1,
                    agentState: null,
                    agentStateVersion: 0,
                    runtimeActivityState: "unknown",
                    runtimeActivityActiveCount: 0,
                    runtimeActivityObservedAt: null,
                    runtimeActivityRevision: 0,
                    dataEncryptionKey: null,
                    pendingCount: 0,
                    pendingVersion: 0,
                    active: false,
                    lastActiveAt: now,
                    shares: [],
                },
            ])
            .mockResolvedValueOnce([]);

        const route = await createSessionRouteTestBuilder("GET", "/v2/sessions/archived");
        const { response: res } = await route.invoke({ query: { limit: 50 } });

        expect(sessionFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    archivedAt: { not: null },
                }),
                orderBy: [{ archivedAt: "desc" }, { id: "desc" }],
            }),
        );

        expect(res).toEqual({
            sessions: [
                expect.objectContaining({
                    id: "s2",
                    encryptionMode: "e2ee",
                    archivedAt: now.getTime(),
                }),
            ],
            nextCursor: null,
            hasNext: false,
        });
    });

    it.each(["cursor_v1_anchor", encodeV2SessionListCursorV2({ sessionId: "anchor", meaningfulActivityAt: 1 })])(
        "rejects an inaccessible or no-longer-archived anchor (%s)", async (cursor) => {
            sessionFindFirst.mockResolvedValue(null);
            const route = await createSessionRouteTestBuilder("GET", "/v2/sessions/archived");
            const { response, reply } = await route.invoke({ query: { cursor, limit: 1 } });
            expect(response).toEqual({ error: "Invalid cursor format" });
            expect(reply.code).toHaveBeenCalledWith(400);
            expect(sessionFindMany).not.toHaveBeenCalled();
        },
    );
});
