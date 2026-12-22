import { parsePermissionIntentAlias, resolvePermissionIntentFromSessionMetadata } from '@happier-dev/agents';

import { createSessionActionTarget } from '@/components/sessions/actions/sessionActionContext';
import type { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { getSessionLocalControlState } from '@/sync/domains/session/control/sessionLocalControl';
import { getPendingQueueSubmitSupportState } from '@/sync/domains/session/control/submitMode';
import { isUserFacingSession } from '@/sync/domains/session/listing/isUserFacingSession';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { derivePendingRequestFlagsFromSession } from '@/sync/domains/session/pending/listPendingSessionRequests';
import { storage } from '@/sync/domains/state/storage';
import { socketApplyFrame } from '@/sync/engine/sessions/socketApplyFrame';
import { sync } from '@/sync/sync';
import { isMachineOnline } from '@/utils/sessions/machineUtils';
import { getSessionName } from '@/utils/sessions/sessionUtils';

import { targetAccessIssue } from './workbenchTakeoverFlow';

export function dispatchAccessIssue(session: SessionWorkbenchRow['session'], managed: boolean, scope: ServerAccountScope) {
    const metadata = session.metadata;
    if (!metadata?.machineId?.trim() || !metadata.path?.trim() || metadata.supervisionSessionV1
        || ('systemSessionV1' in metadata && metadata.systemSessionV1 != null) || !isUserFacingSession(session)
        || session.archivedAt != null || ('archiving' in session && session.archiving)) return 'sessionWorkbench.targetChanged';
    if (!session.active || session.presence !== 'online' || session.resumingAt != null) return 'remoteAccess.inactive';
    if ((managed || session.machineId != null) && session.machineId !== metadata.machineId) return 'remoteAccess.denied';
    if (managed) {
        const issue = targetAccessIssue(session, true, scope);
        if (issue) return issue;
    } else if (session.accessLevel === 'view' || (session.accessLevel == null
        && !createSessionActionTarget({ session, currentUserId: scope.accountId, serverId: scope.serverId }).isOwnedByCurrentUser)) {
        return 'remoteAccess.denied';
    }
    if ('agentState' in session) {
        // The normal composer can publish a locally staged mode with the next prompt.
        if (parsePermissionIntentAlias(session.permissionMode ?? '') === 'yolo'
            || resolvePermissionIntentFromSessionMetadata(metadata)?.intent === 'yolo') return 'remoteAccess.denied';
        const control = getSessionLocalControlState(session);
        if (control?.attached && !control.remoteWritable) return 'remoteAccess.denied';
    }
    return null;
}

type Runtime = ReturnType<typeof useSupervisionRuntime>;
export type DispatchContext = Readonly<{
    scope: ServerAccountScope;
    runtime: Runtime;
    currentRow: (key: string) => SessionWorkbenchRow | undefined;
    currentSupervisor: () => string | null | undefined;
}>;

export function dispatchTarget(row: SessionWorkbenchRow) {
    const machineId = row.session.metadata?.machineId ?? '';
    const machine = storage.getState().machines[machineId];
    return { row, machineId, managed: machine?.managed === true, name: getSessionName(row.session),
        host: machine?.metadata?.displayName || machine?.metadata?.host || row.session.metadata?.host || machineId,
        path: row.session.metadata?.path ?? '' };
}
export type DispatchTarget = ReturnType<typeof dispatchTarget>;

export function dispatchIssue(context: DispatchContext, target: DispatchTarget, requireHydrated = false) {
    const { scope, runtime } = context;
    const { row, machineId, managed, path } = target;
    const { sessionId } = row;
    const state = storage.getState();
    if (!runtime.supported || !runtime.isCurrent() || runtime.accountId !== scope.accountId
        || !areServerProfileIdentifiersEquivalent(runtime.serverId, scope.serverId)
        || !areServerAccountScopesEqual(getActiveServerAccountScope(), scope) || state.profile.id !== scope.accountId) return 'sessionWorkbench.scopeChanged';
    if (state.socketStatus !== 'connected') return 'remoteAccess.connection';
    const current = context.currentRow(row.key);
    if (!current || !sessionId.trim() || current.sessionId !== sessionId || sessionId === runtime.state?.sessionId
        || sessionId === context.currentSupervisor() || !areServerProfileIdentifiersEquivalent(row.serverId, scope.serverId)
        || !areServerProfileIdentifiersEquivalent(current.serverId, scope.serverId)) return 'sessionWorkbench.targetChanged';
    const machine = state.machines[machineId];
    const issue = hostIssue(machine, machineId);
    if (issue) return issue;
    if (!isMachineOnline(machine)) return 'remoteAccess.offline';
    if ((machine.managed === true) !== managed) return 'remoteAccess.denied';
    const session = state.sessions[sessionId];
    const projected = state.sessionListRenderables[sessionId];
    if (!session && (requireHydrated || 'agentState' in row.session || !projected)) return 'sessionWorkbench.targetChanged';
    // A revoke or archive can reach the list before it reaches the hydrated session.
    for (const candidate of [row.session, current.session, projected, session]) {
        if (!candidate) continue;
        if (candidate.id !== sessionId || candidate.metadata?.machineId !== machineId || candidate.metadata?.path !== path
            || (row.session.machineId != null && candidate.machineId !== row.session.machineId)
            || ('agentState' in candidate && (!candidate.serverId || !areServerProfileIdentifiersEquivalent(candidate.serverId, scope.serverId)))) {
            return 'sessionWorkbench.targetChanged';
        }
        const denied = dispatchAccessIssue(candidate, managed, scope);
        if (denied) return denied;
    }
    if (current.pendingPermissions.length || projected?.hasPendingPermissionRequests
        || (session && derivePendingRequestFlagsFromSession(session).hasPendingPermissionRequests)) return 'sessionWorkbench.needsYou';
    // The interrupt preference requests immediate activation, which a follow-up must never initiate.
    if (state.settings.sessionMessageSendMode === 'interrupt') return 'sessionWorkbench.dispatch.interrupt';
    // A second support refresh inside submit would replace the session after our final active check.
    if (requireHydrated && state.settings.sessionMessageSendMode === 'server_pending'
        && getPendingQueueSubmitSupportState(session ?? null) !== 'supported') return 'common.unavailable';
    return null;
}

export type DispatchIssue = NonNullable<ReturnType<typeof dispatchIssue>>;
export type DispatchResult = Readonly<{ status: 'delivered' | 'unconfirmed' | 'failed'; issue?: DispatchIssue }>;

export function isDispatchText(text: string) {
    return !!text.trim() && !text.trimStart().startsWith('/');
}

export async function sendFollowUp(context: DispatchContext, target: DispatchTarget, message: string): Promise<DispatchResult> {
    const { sessionId } = target.row;
    if (!isDispatchText(message)) return { status: 'failed' };
    try {
        socketApplyFrame.flushNow();
        const before = dispatchIssue(context, target);
        if (before) return { status: 'failed', issue: before };
        const route = await sync.ensureSessionVisibleForMessageRoute(sessionId, { forceRefresh: true, serverId: context.scope.serverId });
        if (route.kind !== 'available' || route.sessionId !== sessionId || !route.serverId
            || !areServerProfileIdentifiersEquivalent(route.serverId, context.scope.serverId)) {
            return { status: 'failed', issue: 'sessionWorkbench.targetChanged' };
        }
        socketApplyFrame.flushNow();
        const issue = dispatchIssue(context, target, true);
        if (issue) return { status: 'failed', issue };
        const result = await sync.submitMessage(sessionId, message, undefined, undefined, { callerSurface: 'session_composer' });
        // Pending also covers lost acknowledgements. Never interpret a local queue entry as delivery.
        if (result.type === 'success' && !result.providerAcceptancePending
            && (result.persistence === 'transcript_committed' || result.persistence === 'provider_direct')) return { status: 'delivered' };
        return { status: result.persistence === 'none' ? 'failed' : 'unconfirmed' };
    } catch {
        return { status: 'failed' };
    }
}
