import type { SessionActionTarget } from '@/components/sessions/actions/sessionActionTypes';
import { createSessionActionTarget } from '@/components/sessions/actions/sessionActionContext';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import type { Session, Machine } from '@/sync/domains/state/storageTypes';

type WorkbenchTarget = Readonly<{
    machine: Machine | undefined;
    scope: ServerAccountScope;
    activeScope: ServerAccountScope | null;
    presented: boolean;
    session: Session | undefined;
    sessionId: string;
    machineId: string | null | undefined;
    ready: boolean;
}>;

function currentTarget(params: WorkbenchTarget) {
    const { session, scope } = params;
    if (!params.presented || !areServerAccountScopesEqual(params.activeScope, scope)
        || !session?.serverId || !areServerProfileIdentifiersEquivalent(session.serverId, scope.serverId)
        || session.id !== params.sessionId) return null;
    return { session, target: createSessionActionTarget({ session, serverId: scope.serverId, currentUserId: scope.accountId }) };
}

export function browserAccessIssue(params: WorkbenchTarget, current = currentTarget(params)) {
    if (!current) return 'sessionWorkbench.scopeChanged';
    const { session, target } = current;
    const { machine } = params;
    if (!session.active || session.archivedAt != null) return 'remoteAccess.inactive';
    if (session.encryptionMode !== 'e2ee') return 'sessionBrowser.unavailable';
    if (!params.machineId?.trim() || session.metadata?.machineId !== params.machineId || machine?.id !== params.machineId
        || machine.revokedAt != null || machine.replacedByMachineId || session.accessLevel === 'view') return 'remoteAccess.denied';
    if (machine.managedAccessStatus === 'pending') return 'remoteAccess.pending';
    const delegated = machine.managed === true && machine.managedAccessStatus === 'ready'
        && session.accessLevel === 'admin' && session.canApprovePermissions === true;
    if (!target.isOwnedByCurrentUser && !delegated) return 'remoteAccess.denied';
    if (!machine.active) return 'remoteAccess.offline';
    return null;
}

export function resolveWorkbenchActions(params: WorkbenchTarget): Readonly<{ browser: boolean; archive: SessionActionTarget | null }> | null {
    const current = currentTarget(params);
    if (!current || current.session.archivedAt != null || current.session.accessLevel === 'view'
        || current.session.metadata?.machineId !== params.machineId) return null;
    return {
        browser: browserAccessIssue(params, current) === null,
        archive: params.ready && current.target.canArchive ? current.target : null,
    };
}
