import { describe, expect, it, vi } from "vitest";

import { getSessionParticipantUserIds } from "./sessionParticipants";

describe("getSessionParticipantUserIds", () => {
    it("returns owner + sharedWithUserIds (deduped)", async () => {
        const tx: any = {
            session: {
                findUnique: vi.fn(async () => ({
                    accountId: "owner",
                    shares: [{ sharedWithUserId: "u2" }, { sharedWithUserId: "u2" }, { sharedWithUserId: "u3" }],
                })),
            },
        };

        const ids = await getSessionParticipantUserIds({ sessionId: "s1", tx });
        expect(tx.session.findUnique).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: "s1" },
        }));
        expect(ids).toEqual(["owner", "u2", "u3"]);
    });
});

