import type { SocketRpcBrowserAuthorization } from '@happier-dev/protocol/socketRpc';
import { managedControllerShare, managedMachineAccess } from '@/app/account/managedAccounts/access';
import { configuredAdministratorPublicKey } from '@/app/account/managedAccounts/policy';
import { accountDisabledKey, isAccountDisabled } from '@/app/auth/accountDisable';
import { db } from '@/storage/db';

/** A machine-authenticated MCP call carries no human identity. Only send grant identifiers
 * so the daemon can verify its stored grantor without trusting MCP to name the controller. */
async function currentBrowserGrants(machineId: string, sessionId: string, adminKey: string) {
    const shares = await db.sessionShare.findMany({
        where: { sessionId, ...managedControllerShare, sharedWithUser: { OR: [{ managedRole: 'member' }, { publicKey: adminKey }] } },
        select: { id: true, sharedWithUserId: true }, orderBy: { id: 'asc' },
    });
    if (!shares.length) return [];
    const ids = shares.map(share => share.sharedWithUserId);
    const [grants, disabled] = await Promise.all([
        db.machineGrant.findMany({ where: { machineId, accountId: { in: ids }, dataEncryptionKey: { not: null } },
            select: { accountId: true, createdAt: true } }),
        db.repeatKey.findMany({ where: { key: { in: ids.map(accountDisabledKey) }, expiresAt: { gt: new Date() } }, select: { key: true } }),
    ]);
    const enabled = new Map(grants.map(grant => [grant.accountId, grant.createdAt.getTime()]));
    const blocked = new Set(disabled.map(row => row.key));
    return shares.flatMap(({ id, sharedWithUserId }) => enabled.has(sharedWithUserId) && !blocked.has(accountDisabledKey(sharedWithUserId))
        ? [`${id}:${enabled.get(sharedWithUserId)}`] : []);
}

/** Browser controls require both machine access and an encrypted, approval-enabled admin share.
 * Resolve both here so every frame does not also repeat the generic session-write lookup. */
export async function resolveBrowserAdmission(accountId: string, machineId: string, sessionId: string): Promise<{
    targetUserId: string;
    browserAuthorization: SocketRpcBrowserAuthorization;
} | null> {
    const [access, session] = await Promise.all([
        managedMachineAccess(accountId, machineId),
        db.session.findUnique({ where: { id: sessionId }, select: {
            machineId: true, accountId: true, active: true, archivedAt: true, encryptionMode: true,
            shares: { where: { sharedWithUserId: accountId, ...managedControllerShare }, select: { id: true } },
        } }),
    ]);
    if (access?.status !== 'ready' || !session?.active || session.archivedAt !== null || session.encryptionMode !== 'e2ee'
        || session.machineId !== machineId || session.accountId !== access.machine.accountId) return null;
    const targetUserId = session.accountId;
    const base = { v: 1 as const, accountId, machineId, sessionId };
    const adminKey = configuredAdministratorPublicKey();
    if (access.isOwner) {
        if (accountId !== targetUserId || (!adminKey && await isAccountDisabled({ accountId }))) return null;
        if (adminKey && access.machine.managedIdentityAccountId === targetUserId) {
            const grantIds = await currentBrowserGrants(machineId, sessionId, adminKey);
            return { targetUserId, browserAuthorization: { ...base, role: 'machine', grantIds } };
        }
        return { targetUserId, browserAuthorization: { ...base, role: 'owner', grantIds: [] } };
    }
    const grant = 'grant' in access ? access.grant : undefined;
    const share = session.shares[0];
    if (!grant || !share || access.machine.managedIdentityAccountId !== targetUserId) return null;
    return { targetUserId, browserAuthorization: { ...base, role: grant.administrator ? 'admin' : 'member',
        grantIds: [`${share.id}:${grant.createdAt}`] } };
}
