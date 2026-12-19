import { resolveBrowserAdmission } from './browserSocketAuthorization';
import type { SocketRpcBrowserAuthorization } from '@happier-dev/protocol/socketRpc';
import { Socket } from "socket.io";
import { db } from "@/storage/db";
import { canApprovePermissions, checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import { log } from "@/utils/logging/log";
import { isDelegatedSessionApprovalRpcMethod, resolveSocketRpcMemoryMethod, RPC_METHODS, type SocketRpcAuthorizationContext } from '@happier-dev/protocol/rpc';
import { readMemorySearchAccount } from '@/app/account/memorySearchConsent';
import { isAccountDisabled } from '@/app/auth/accountDisable';
import { isServerFeatureEnabledForRequest } from '@/app/features/catalog/serverFeatureGate';
import { hasCurrentSessionScopedMachineAccess } from './sessionScopedBinding';
import { configuredAdministratorPublicKey } from '@/app/account/managedAccounts/policy';
import { managedMachineAccess } from '@/app/account/managedAccounts/access';
import { DAEMON_SUPERVISION_STATUS_RPC_METHOD, DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, SESSION_SUPERVISION_RPC_METHODS } from '@happier-dev/protocol/socketRpc';

export type RpcCallTargetResolution =
    | {
        type: "target";
        targetUserId: string;
        targetSocket: Socket | undefined;
        /** Captured only for memory calls; an off/on cycle never restores this admission. */
        memorySearchRevision?: number;
        supervisionGrant?: Readonly<{ administrator: boolean; createdAt: number }>;
        browserAuthorization?: SocketRpcBrowserAuthorization;
      }
    | {
        type: "forbidden";
      };

export async function resolveRpcCallTarget(params: {
    callerUserId: string;
    method: string;
    allRpcListeners: Map<string, Map<string, Socket>>;
    authorization?: SocketRpcAuthorizationContext | null;
}): Promise<RpcCallTargetResolution> {
    const { callerUserId, method, allRpcListeners } = params;

    const separator = method.indexOf(':');
    const resourceId = separator > 0 ? method.slice(0, separator) : '';
    const stopMethod = separator > 0 ? method.slice(separator + 1) : '';
    if (stopMethod === DAEMON_SUPERVISION_STATUS_RPC_METHOD || stopMethod === DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD) {
        if (!resourceId || !isServerFeatureEnabledForRequest('sessions.supervision', process.env)) return { type: 'forbidden' };
        const access = await managedMachineAccess(callerUserId, resourceId);
        if (access?.status !== 'ready' || (!configuredAdministratorPublicKey() && await isAccountDisabled({ accountId: callerUserId }))) {
            return { type: 'forbidden' };
        }
        const targetUserId = access.machine.accountId;
        const supervisionGrant = 'grant' in access ? access.grant : undefined;
        // Direct owners use the normal synced account settings, never a second preference source.
        if ((!access.isOwner || stopMethod === DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD) && !supervisionGrant) return { type: 'forbidden' };
        return { type: 'target', targetUserId, targetSocket: allRpcListeners.get(targetUserId)?.get(method),
            ...(supervisionGrant ? { supervisionGrant } : {}) };
    }
    if (stopMethod === RPC_METHODS.DAEMON_BROWSER) {
        const sessionId = params.authorization?.sessionId;
        if (!resourceId || !sessionId || !isServerFeatureEnabledForRequest('sessions.browser', process.env)) {
            return { type: 'forbidden' };
        }
        const admission = await resolveBrowserAdmission(callerUserId, resourceId, sessionId);
        if (!admission) return { type: 'forbidden' };
        return { type: 'target', ...admission, targetSocket: allRpcListeners.get(admission.targetUserId)?.get(method) };
    }
    const memoryMethod = resolveSocketRpcMemoryMethod(method);
    if (memoryMethod) {
        if (!resourceId || !isServerFeatureEnabledForRequest('memory.search', process.env)) return { type: 'forbidden' };
        const account = await readMemorySearchAccount(callerUserId);
        if (!account?.enabled) return { type: 'forbidden' };
        if ((memoryMethod === RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET || memoryMethod === RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET
            || memoryMethod === RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE || memoryMethod === RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX)
            && !account.canManageMachines) return { type: 'forbidden' };
        const access = await managedMachineAccess(callerUserId, resourceId);
        if (!access || access.status !== 'ready') return { type: 'forbidden' };
        // Unlike a managed grant lookup, the unmanaged ownership lookup does not
        // recheck disablement. It may suspend after the account snapshot was read.
        if (!configuredAdministratorPublicKey() && await isAccountDisabled({ accountId: callerUserId })) return { type: 'forbidden' };
        const targetUserId = access.machine.accountId;
        return { type: 'target', targetUserId, targetSocket: allRpcListeners.get(targetUserId)?.get(method), memorySearchRevision: account.revision };
    }
    const stopSessionId = stopMethod === RPC_METHODS.KILL_SESSION ? resourceId
        : stopMethod === RPC_METHODS.STOP_SESSION ? params.authorization?.sessionId : null;
    if (stopSessionId) {
        const access = await checkSessionAccess(callerUserId, stopSessionId);
        if (access && !access.isOwner && requireAccessLevel(access, 'admin')) {
            const session = await db.session.findUnique({ where: { id: stopSessionId }, select: { accountId: true } });
            if (!session) return { type: 'forbidden' };
            // A session share authorizes stopping only that session, never arbitrary machine RPCs.
            if (stopMethod === RPC_METHODS.STOP_SESSION && !await hasCurrentSessionScopedMachineAccess({
                accountId: session.accountId,
                machineId: resourceId,
                sessionId: stopSessionId,
            })) return { type: 'forbidden' };
            return { type: 'target', targetUserId: session.accountId, targetSocket: allRpcListeners.get(session.accountId)?.get(method) };
        }
    }

    if (configuredAdministratorPublicKey()) {
        const separator = method.indexOf(':');
        if (separator <= 0) return { type: 'forbidden' };
        const resourceId = method.slice(0, separator);
        // Supervision grants belong to a session. A machine with the same id cannot authorize them.
        const methodName = method.slice(separator + 1);
        const sessionControl = methodName === SESSION_SUPERVISION_RPC_METHODS.GET || methodName === SESSION_SUPERVISION_RPC_METHODS.SET;
        const machine = sessionControl ? null : await managedMachineAccess(callerUserId, resourceId);
        if (machine) {
            if (machine.status !== 'ready') return { type: 'forbidden' };
            const targetUserId = machine.machine.accountId;
            return { type: 'target', targetUserId, targetSocket: allRpcListeners.get(targetUserId)?.get(method) };
        }
        const access = await checkSessionAccess(callerUserId, resourceId);
        if (!access || !requireAccessLevel(access, 'edit')) return { type: 'forbidden' };
        if ((isDelegatedSessionApprovalRpcMethod(methodName) || methodName === SESSION_SUPERVISION_RPC_METHODS.SET)
            && !await canApprovePermissions(callerUserId, resourceId)) return { type: 'forbidden' };
        const session = await db.session.findUnique({ where: { id: resourceId }, select: { accountId: true } });
        if (!session) return { type: 'forbidden' };
        return { type: 'target', targetUserId: session.accountId, targetSocket: allRpcListeners.get(session.accountId)?.get(method) };
    }

    // Apart from the session-admin stop paths above, preserve the existing delegated approval
    // family and same-user forwarding rules.
    let targetUserId = callerUserId;
    let targetSocket: Socket | undefined = undefined;

    const lastColon = method.lastIndexOf(':');
    const suffix = lastColon >= 0 ? method.slice(lastColon + 1) : '';
    if (isDelegatedSessionApprovalRpcMethod(suffix)) {
        const sessionId = lastColon >= 0 ? method.slice(0, lastColon) : '';
        if (sessionId) {
            const session = await db.session.findUnique({
                where: { id: sessionId },
                select: { accountId: true },
            });
            const ownerId = session?.accountId;
            if (ownerId && ownerId !== callerUserId) {
                const allowed = await canApprovePermissions(callerUserId, sessionId);
                if (!allowed) {
                    return { type: "forbidden" };
                }
                targetUserId = ownerId;
                const ownerListeners = allRpcListeners.get(ownerId);
                targetSocket = ownerListeners?.get(method);
                if (targetSocket) {
                    log({ module: 'websocket-rpc' }, `Delegated permission RPC: ${callerUserId} -> ${ownerId} (${sessionId})`);
                }
            }
        }
    }

    return {
        type: "target",
        targetUserId,
        targetSocket,
    };
}
