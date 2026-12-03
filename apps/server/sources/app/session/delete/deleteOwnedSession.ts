import type { Prisma } from '@prisma/client';
import { afterTx, inTx } from '@/storage/inTx';
import { checkSessionAccess, requireAccessLevel } from '@/app/share/accessControl';
import { log } from '@/utils/logging/log';
import { markAccountChanged } from '@/app/changes/markAccountChanged';
import { publishSessionSourceChangedAfterTx } from '@/app/session/changeTracking/markSessionParticipantsChanged';

import { invalidateSessionRelayAuthorizationForSession } from '@/app/api/socket/sessionRelayAuthCache';

import { deleteSessionTree, SessionDeleteConditionLostError } from './deleteSessionTree';
import { emitSessionDeletedUpdate } from './emitSessionDeletedUpdate';
import { loadSessionDeleteRecipients } from './loadSessionDeleteRecipients';
import { tombstoneSessionDraftForLifecycleInTx } from '@/app/account/sessionDrafts/sessionDraftService';

export async function deleteOwnedSession(params: {
    sessionId: string;
    ownerAccountId?: string | null;
    /** User-requested session admin authority must be checked in the deletion transaction. */
    requestingAccountId?: string;
    reason: 'user_request' | 'retention_policy';
    sessionWhereGuard?: Prisma.SessionWhereInput;
}): Promise<boolean> {
    try {
        return await inTx(async (tx) => {
            if (params.requestingAccountId) {
                const access = await checkSessionAccess(params.requestingAccountId, params.sessionId, tx);
                if (!access || !requireAccessLevel(access, 'admin')) return false;
            }
            const session = await loadSessionDeleteRecipients(tx, {
                sessionId: params.sessionId,
                ownerAccountId: params.ownerAccountId ?? null,
                sessionWhereGuard: params.sessionWhereGuard,
            });

            if (!session) {
                log(
                    { module: 'session-delete', userId: params.ownerAccountId ?? null, sessionId: params.sessionId, reason: params.reason },
                    'Session not found or not owned by user',
                );
                return false;
            }

            const recipientAccountIds = new Set<string>();
            recipientAccountIds.add(session.accountId);
            for (const share of session.shares) {
                recipientAccountIds.add(share.sharedWithUserId);
            }

            const recipientCursors: Array<{ accountId: string; cursor: number }> = [];
            for (const accountId of recipientAccountIds) {
                const cursor = await markAccountChanged(tx, {
                    accountId,
                    kind: 'session',
                    entityId: params.sessionId,
                });
                recipientCursors.push({ accountId, cursor });
                if (accountId === session.accountId) publishSessionSourceChangedAfterTx({ tx,
                    sessionId: params.sessionId, ownerAccountId: session.accountId, sourceMachineId: session.machineId, cursor });
                await tombstoneSessionDraftForLifecycleInTx(tx, {
                    accountId,
                    sessionId: params.sessionId,
                });
            }

            const sessionDeleteWhere = {
                ...(params.ownerAccountId ? { accountId: params.ownerAccountId } : null),
                ...(params.sessionWhereGuard ?? null),
            };
            const deleted = await deleteSessionTree(tx, {
                sessionId: params.sessionId,
                actorAccountId: session.accountId,
                reason: params.reason,
                sessionDeleteWhere: Object.keys(sessionDeleteWhere).length > 0 ? sessionDeleteWhere : undefined,
            });

            afterTx(tx, async () => {
                // The session and its access keys are gone: cached relay publish authorizations are stale.
                invalidateSessionRelayAuthorizationForSession(params.sessionId);
                log(
                    {
                        module: 'session-delete',
                        userId: session.accountId,
                        sessionId: params.sessionId,
                        reason: params.reason,
                        deletedMessages: deleted.deletedMessages,
                        deletedReports: deleted.deletedReports,
                        deletedAccessKeys: deleted.deletedAccessKeys,
                    },
                    'Session deleted successfully',
                );
                await Promise.all(recipientCursors.map(async ({ accountId, cursor }) => {
                    await emitSessionDeletedUpdate({
                        sessionId: params.sessionId,
                        accountId,
                        cursor,
                    });
                }));
            });

            return true;
        });
    } catch (error) {
        if (error instanceof SessionDeleteConditionLostError) {
            return false;
        }
        throw error;
    }
}
