import type { Tx } from '@/storage/inTx';
import { db } from '@/storage/db';
import { isAccountDisabled } from '@/app/auth/accountDisable';
import { configuredAdministratorPublicKey, managedRoleForAccount } from './managedAccounts/policy';

/** The relay-readable consent belongs to a human account, never a machine credential. */
export async function readMemorySearchAccount(accountId: string, client: Tx = db) {
    const account = await client.account.findUnique({
        where: { id: accountId },
        select: { publicKey: true, managedRole: true, memorySearchEnabled: true, memorySearchRevision: true },
    });
    if (!account || account.managedRole === 'machine') return null;
    const administratorKey = configuredAdministratorPublicKey();
    const role = administratorKey ? managedRoleForAccount(account, administratorKey) : 'unmanaged';
    if (administratorKey && role !== 'admin' && role !== 'member') return null;
    if (await isAccountDisabled({ accountId, tx: client })) return null;
    return { enabled: account.memorySearchEnabled === true, revision: account.memorySearchRevision, canManageMachines: role !== 'member' };
}
