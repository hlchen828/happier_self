import type { SessionSupervisionStateV1 } from '@happier-dev/protocol/socketRpc';
import { resolveAgentIdFromSessionMetadata } from '@happier-dev/agents';

import { buildResumeCapabilityOptionsFromUiState, buildResumeSessionExtrasFromUiState } from '@/agents/registry/registryUiBehavior';
import { getCurrentAuth } from '@/auth/context/AuthContext';
import { createSessionActionTarget } from '@/components/sessions/actions/sessionActionContext';
import { Modal } from '@/modal';
import { fetchSessionSupervision, fetchSupervisionRuntime, setSessionSupervision } from '@/sync/api/session/supervisionApi';
import { getModelOverrideForSpawn } from '@/sync/domains/models/modelOverride';
import { getPermissionModeOverrideForSpawn } from '@/sync/domains/permissions/permissionModeOverride';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { isUserFacingSession } from '@/sync/domains/session/listing/isUserFacingSession';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { buildResumeSessionBaseOptionsFromSession } from '@/sync/domains/session/resume/resumeSessionBase';
import { storage } from '@/sync/domains/state/storage';
import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import type { Session } from '@/sync/domains/state/storageTypes';
import { resumeSession } from '@/sync/ops/sessions';
import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import { t } from '@/text';
import { isAbsoluteLocalPath, normalizeLocalPathForComparison } from '@/utils/path/resolvePathRelativeToRoot';
import { getSessionName } from '@/utils/sessions/sessionUtils';

export type TakeoverAction = 'resume' | 'prepare' | 'grant';
type Runtime = Readonly<{ sessionId: string; runtimeId: string }>;
type Target = SessionWorkbenchRow;
type Flow = Readonly<{
    scope: ServerAccountScope;
    targets: readonly Target[];
    action: TakeoverAction;
    signal: AbortSignal;
    isIncluded: (row: Target) => boolean;
    onResume?: (key: string) => void;
    onNotice: (id: string, message: TakeoverNotice) => void;
}>;

export function targetAccessIssue(session: Target['session'], managed: boolean, scope: ServerAccountScope) {
    if (session.archivedAt != null || session.metadata?.supervisionSessionV1 || !isUserFacingSession(session)) return 'sessionWorkbench.targetChanged';
    if (session.accessLevel === 'view' || session.canApprovePermissions === false) return 'remoteAccess.denied';
    if (managed) {
        // The Relay projects managed sessions as admin shares, without an owner field.
        // Missing share information is never evidence of ownership on a managed host.
        if (session.accessLevel !== 'admin' || session.canApprovePermissions !== true) return 'remoteAccess.denied';
    } else if (!createSessionActionTarget({ session, currentUserId: scope.accountId, serverId: scope.serverId }).isOwnedByCurrentUser) {
        return 'remoteAccess.denied';
    }
    return null;
}

export function targetIssue(session: Target['session'], managed: boolean, scope: ServerAccountScope) {
    const access = targetAccessIssue(session, managed, scope);
    if (access) return access;
    // Only this SDK currently owns a supervised launch. Never wake another backend just to probe it.
    if (!session.active && (session.metadata?.flavor !== 'claude' || session.metadata.directSessionV1)) return 'supervision.unsupported';
    if (!session.active && !isAbsoluteLocalPath(normalizeLocalPathForComparison(session.metadata?.path ?? '') ?? '')) return 'supervision.projectRequired';
    return null;
}

function unavailable(state: SessionSupervisionStateV1, runtime?: Runtime) {
    if (state.enabled) {
        if (!state.supported || !state.supervisorRuntimeId || !state.supervisorSessionId
            || (runtime && (runtime.sessionId !== state.supervisorSessionId || runtime.runtimeId !== state.supervisorRuntimeId))) {
            return 'sessionWorkbench.targetChanged';
        }
        return 'supervision.takeover';
    }
    if (state.isolation === 'pending') return 'supervision.isolationPending';
    if (state.isolation === 'available') return 'supervision.prepareTakeover';
    if (state.unavailableReason === 'working_directory_unavailable') return 'supervision.projectRequired';
    if (state.unavailableReason === 'untrusted_launch_settings') return 'supervision.sessionCli';
    if (state.unavailableReason === 'execution_guard_unavailable') return 'supervision.sdkRequired';
    if (!state.supported) return 'supervision.unsupported';
    if (state.supervisorSessionId || state.supervisorRuntimeId) return 'sessionWorkbench.targetChanged';
    return null;
}

function rpcIssue(error: unknown, granting: boolean) {
    const issue = remoteRpcIssue(error);
    if (issue === 'missing') return 'supervision.sessionCli';
    if (issue === 'denied') return 'remoteAccess.denied';
    return granting ? 'sessionWorkbench.grantFailed' : 'supervision.unavailable';
}

export type TakeoverNotice = NonNullable<ReturnType<typeof hostIssue | typeof targetIssue | typeof unavailable | typeof rpcIssue>>
    | 'sessionWorkbench.resumeFailed' | 'sessionWorkbench.prepared' | 'remoteAccess.inactive'
    | 'remoteAccess.machineCli' | 'remoteAccess.connection' | 'session.resuming';

function describe(row: Target) {
    return `${getSessionName(row.session)} · ${row.session.metadata?.host || row.session.metadata?.machineId} · ${row.sessionId}`;
}

// The existing resume owner clears resumingAt on activation, definitive failure or its
// post-acceptance fallback. Wait on that lifecycle, not a separate poll or timeout.
function waitForActivation(id: string, signal: AbortSignal, current: () => boolean): Promise<boolean> {
    return new Promise(resolve => {
        const check = () => {
            const session = storage.getState().sessions[id];
            const valid = !signal.aborted && current();
            if (valid && session && !session.active && session.resumingAt != null) return;
            unsubscribe();
            signal.removeEventListener('abort', check);
            resolve(valid && session?.active === true);
        };
        const unsubscribe = storage.subscribe(check);
        signal.addEventListener('abort', check);
        check();
    });
}

async function resumeOriginal(session: Session, serverId: string, signal: AbortSignal, current: () => boolean): Promise<boolean> {
    const settings = storage.getState().settings;
    const agentId = resolveAgentIdFromSessionMetadata(session.metadata);
    const base = buildResumeSessionBaseOptionsFromSession({
        sessionId: session.id, session,
        resumeCapabilityOptions: buildResumeCapabilityOptionsFromUiState({ settings, results: undefined }),
        resumeTargetOverride: { machineId: session.metadata?.machineId, directory: session.metadata?.path },
        permissionOverride: getPermissionModeOverrideForSpawn(session), modelOverride: getModelOverrideForSpawn(session),
    });
    if (!base || !agentId || !current()) return false;
    const result = await resumeSession({ ...base, ...buildResumeSessionExtrasFromUiState({ agentId, settings, session }),
        serverId, preferRequestedMachineTarget: true,
        isCurrent: () => {
            const latest = storage.getState().sessions[session.id];
            return current() && latest?.active === false && latest.metadataVersion === session.metadataVersion;
        },
    });
    if (result.type !== 'success' || (result.sessionId && result.sessionId !== session.id)) return false;
    return waitForActivation(session.id, signal, current);
}

export async function runWorkbenchTakeover(flow: Flow) {
    const { scope, action, signal } = flow;
    const { serverId } = scope;
    const server = getActiveServerSnapshot();
    const token = getCurrentAuth()?.credentials?.token;
    const config = storage.getState().settings.supervisionSettingsV1;
    const machineId = config.machineId;
    const skipped = new Set<string>();
    const report = (id: string, message: TakeoverNotice) => {
        skipped.add(id);
        flow.onNotice(id, message);
    };
    const granting = action === 'grant';
    const scopeCurrent = () => !signal.aborted && !!token && getCurrentAuth()?.credentials?.token === token
        && getActiveServerSnapshot().generation === server.generation && areServerAccountScopesEqual(getActiveServerAccountScope(), scope)
        && storage.getState().profile.id === scope.accountId && storage.getState().socketStatus === 'connected'
        && storage.getState().settings.supervisionSettingsV1.machineId === machineId;
    const supervisorCurrent = () => scopeCurrent() && !!machineId && storage.getState().settings.supervisionSettingsV1.enabled
        && !hostIssue(storage.getState().machines[machineId], machineId);
    const issue = (row: Target): TakeoverNotice | null => {
        const { sessions, machines, socketStatus } = storage.getState();
        const session = sessions[row.sessionId];
        const id = row.session.metadata?.machineId;
        if (socketStatus !== 'connected') return 'remoteAccess.connection';
        if (!scopeCurrent() || !flow.isIncluded(row) || !session?.serverId || !id || session.id !== row.sessionId
            || !areServerProfileIdentifiersEquivalent(row.serverId, serverId) || !areServerProfileIdentifiersEquivalent(session.serverId, serverId)
            || session.metadata?.machineId !== id || session.metadata?.path !== row.session.metadata?.path
            || session.metadata?.flavor !== row.session.metadata?.flavor) return 'sessionWorkbench.targetChanged';
        const denied = hostIssue(machines[id], id, machineId) ?? targetIssue(session, machines[id]?.managed === true, scope);
        if (denied) return denied;
        if (granting && !supervisorCurrent()) return 'supervision.unavailable';
        if (!session.active && (granting || row.session.active)) return 'remoteAccess.inactive';
        return null;
    };
    const inspect = async (row: Target, phase: 'prepare' | 'check' | 'grant', runtime?: Runtime): Promise<TakeoverNotice | null> => {
        const { sessionId } = row;
        const initial = issue(row);
        if (initial) return initial;
        const session = storage.getState().sessions[sessionId];
        if (!session.active) {
            if (session.resumingAt != null) return 'session.resuming';
            flow.onResume?.(row.key);
            if (!await resumeOriginal(session, serverId, signal, () => !issue(row))) return issue(row) ?? 'sessionWorkbench.resumeFailed';
        }
        const isCurrent = () => !issue(row) && storage.getState().sessions[sessionId]?.active === true;
        if (!isCurrent()) return 'sessionWorkbench.targetChanged';
        const rpc = { sessionId, serverId, isCurrent };
        const state = await fetchSessionSupervision(rpc);
        if (phase === 'prepare' && !state.supported && !state.enabled && state.isolation === 'available') {
            await setSessionSupervision({ ...rpc, machineId, enabled: 'prepare' });
            return 'supervision.isolationPending';
        }
        const reason = unavailable(state, runtime);
        if (reason) return reason;
        if (phase === 'prepare') return 'sessionWorkbench.prepared';
        if (phase === 'check') return null;
        if (!runtime || runtime.sessionId === sessionId) return 'sessionWorkbench.targetChanged';
        await setSessionSupervision({ ...rpc, machineId, enabled: true, expectedRuntime: runtime });
        return 'supervision.takeover';
    };
    const process = async (row: Target, phase: 'prepare' | 'check' | 'grant', runtime?: Runtime) => {
        try {
            const result = await inspect(row, phase, runtime);
            if (result) report(row.sessionId, result);
        } catch (error) {
            report(row.sessionId, issue(row) ?? rpcIssue(error, phase === 'grant'));
        }
    };
    let runtime: Runtime | undefined;
    let targets = flow.targets.filter(row => {
        const reason = issue(row);
        if (reason) report(row.sessionId, reason);
        return !reason;
    });
    if (granting && targets.length && machineId) {
        let failure: TakeoverNotice = 'supervision.unavailable';
        try {
            const status = await fetchSupervisionRuntime({ machineId, serverId, isCurrent: supervisorCurrent });
            if (status.state === 'running' && status.sessionId && status.runtimeId) runtime = { sessionId: status.sessionId, runtimeId: status.runtimeId };
        } catch (error) {
            failure = remoteRpcIssue(error) === 'missing' ? 'remoteAccess.machineCli' : rpcIssue(error, false);
        }
        for (const row of targets) {
            if (!runtime) report(row.sessionId, failure);
            else if (runtime.sessionId === row.sessionId) report(row.sessionId, 'sessionWorkbench.targetChanged');
            else await process(row, 'check', runtime);
        }
        targets = targets.filter(row => !skipped.has(row.sessionId));
    }
    if (!targets.length || !scopeCurrent()) return;
    const title = t(granting ? 'sessionWorkbench.batchTakeover' : action === 'resume' ? 'sessionWorkbench.resumePrepare' : 'sessionWorkbench.batchPrepare');
    const notice = granting ? `${t('sessionWorkbench.takeoverNotice')}\n${t('supervision.title')} · ${runtime?.sessionId}`
        : `${t('sessionWorkbench.prepareNotice')}\n${t('supervision.prepareConfirm')}`;
    const confirmed = await Modal.confirm(title, `${notice}\n\n${targets.map(describe).join('\n')}`, { confirmText: title });
    if (confirmed) for (const row of targets) await process(row, granting ? 'grant' : 'prepare', runtime);
}
