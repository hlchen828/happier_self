import { db } from '@/storage/db';
import type { Tx } from '@/storage/inTx';
import { configuredAdministratorPublicKey } from '@/app/account/managedAccounts/policy';
import { accountDisabledKey } from '@/app/auth/accountDisable';

export type SessionParticipants = Readonly<{
    ownerAccountId: string;
    sourceMachineId: string | null;
    userIds: string[];
}>;

/** Resolve participants and source together at the resource authority, never from caller-supplied recipients. */
export async function getSessionParticipants(params: { sessionId: string; tx?: Tx }): Promise<SessionParticipants | null> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) return null;
    const client = params.tx ?? db;
    if (configuredAdministratorPublicKey()) {
        const session = await client.session.findUnique({ where: { id: sessionId }, select: {
            accountId: true, machineId: true,
            machine: { select: { accountId: true, managedIdentityAccountId: true, revokedAt: true, replacedByMachineId: true,
                grants: { where: { dataEncryptionKey: { not: null } }, select: { accountId: true } } } },
            shares: { where: { encryptedDataKey: { not: null } }, select: { sharedWithUserId: true } },
        } });
        if (!session) return null;
        if (session.machineId && (!session.machine || session.machine.accountId !== session.accountId || session.machine.revokedAt || session.machine.replacedByMachineId)) return null;
        const grants = new Set(session.machine?.grants.map((grant) => grant.accountId) ?? []);
        const ids = new Set([session.accountId]);
        for (const share of session.shares) {
            if (session.machine?.managedIdentityAccountId && grants.has(share.sharedWithUserId)) ids.add(share.sharedWithUserId);
        }
        const disabled = await client.repeatKey.findMany({ where: { key: { in: Array.from(ids, accountDisabledKey) }, expiresAt: { gt: new Date() } }, select: { key: true } });
        const disabledKeys = new Set(disabled.map((row) => row.key));
        return { ownerAccountId: session.accountId, sourceMachineId: session.machineId,
            userIds: Array.from(ids).filter((id) => !disabledKeys.has(accountDisabledKey(id))) };
    }
    const session = await client.session.findUnique({ where: { id: sessionId }, select: {
        accountId: true, machineId: true, shares: { select: { sharedWithUserId: true } },
    } });
    return session ? { ownerAccountId: session.accountId, sourceMachineId: session.machineId,
        userIds: [...new Set([session.accountId, ...session.shares.map((share) => share.sharedWithUserId)])] } : null;
}

export async function getSessionParticipantUserIds(params: { sessionId: string; tx?: Tx }): Promise<string[]> {
    return (await getSessionParticipants(params))?.userIds ?? [];
}
