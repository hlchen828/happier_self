import { SessionBroadcastBodySchema } from '@happier-dev/protocol/updates';
import { markAccountChanged } from "@/app/changes/markAccountChanged";
import { getSessionParticipants } from "@/app/share/sessionParticipants";
import { eventRouter } from '@/app/events/eventRouter';
import { randomKeyNaked } from '@/utils/keys/randomKeyNaked';
import { afterTx, type Tx } from "@/storage/inTx";

export type SessionParticipantCursor = { accountId: string; cursor: number };

/** Wake only the persisted source machine after commit; no content or caller-supplied origin travels in this fact. */
export function publishSessionSourceChangedAfterTx(params: Readonly<{
    tx: Tx;
    sessionId: string;
    sourceMachineId: string | null;
    ownerAccountId: string;
    cursor: number;
}>): void {
    if (!params.sourceMachineId) return;
    const machineId = params.sourceMachineId;
    afterTx(params.tx, () => eventRouter.emitUpdate({
        userId: params.ownerAccountId,
        payload: { id: randomKeyNaked(12), seq: params.cursor, createdAt: Date.now(),
            body: SessionBroadcastBodySchema.parse({ t: 'session-changed', sessionId: params.sessionId }) },
        recipientFilter: { type: 'machine-only', machineId },
    }));
}

export async function markSessionParticipantsChanged(params: {
    tx: Tx;
    sessionId: string;
    hint?: unknown;
    hintForParticipant?: (accountId: string) => unknown;
}): Promise<SessionParticipantCursor[]> {
    const participants = await getSessionParticipants({ sessionId: params.sessionId, tx: params.tx });
    const participantCursors: SessionParticipantCursor[] = [];

    for (const participantUserId of participants?.userIds ?? []) {
        const cursor = await markAccountChanged(params.tx, {
            accountId: participantUserId,
            kind: "session",
            entityId: params.sessionId,
            hint: params.hintForParticipant
                ? params.hintForParticipant(participantUserId)
                : params.hint,
        });
        participantCursors.push({ accountId: participantUserId, cursor });
    }
    const owner = participantCursors.find((participant) => participant.accountId === participants?.ownerAccountId);
    if (participants && owner) publishSessionSourceChangedAfterTx({ ...params, ...participants, cursor: owner.cursor });

    return participantCursors;
}
