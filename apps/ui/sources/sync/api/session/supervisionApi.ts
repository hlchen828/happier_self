import type { SupervisionInspectRequestV1, SupervisionCancelInspectRequestV1 } from '@happier-dev/protocol/socketRpc';
import { serverFetch } from '@/sync/http/client';
import type { Machine } from '@/sync/domains/state/storageTypes';
import { DEFAULT_SUPERVISION_SETTINGS_V1, type SupervisionSettingsV1, SupervisionRuntimeStateV1Schema, type SupervisionRuntimeStateV1 } from '@happier-dev/protocol';
import { DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, DAEMON_SUPERVISION_STATUS_RPC_METHOD, SESSION_SUPERVISION_RPC_METHODS,
    SessionSupervisionStateV1Schema, type SessionSupervisionStateV1 } from '@happier-dev/protocol/socketRpc';
import { machineRpcWithServerScope } from '@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc';
import { sessionRpcWithServerScope } from '@/sync/runtime/orchestration/serverScopedRpc/serverScopedSessionRpc';

export async function fetchSupervisionRuntime(params: Readonly<{ serverId: string; machineId: string; isCurrent: () => boolean; details?: boolean }>): Promise<SupervisionRuntimeStateV1> {
    const readPage = async (payload: { includeFailureReason?: true; details?: true; includeInspection?: true; decisionRevision?: string; decisionCursor?: number }) => {
        const result = await machineRpcWithServerScope<unknown, typeof payload>({
            serverId: params.serverId, machineId: params.machineId, method: DAEMON_SUPERVISION_STATUS_RPC_METHOD, payload,
            onIssued: () => { if (!params.isCurrent()) throw new Error('Supervision scope changed'); },
        });
        if (!params.isCurrent()) throw new Error('Supervision scope changed');
        return SupervisionRuntimeStateV1Schema.parse(result);
    };
    const { nextDecisionCursor, ...state } = await readPage({ includeFailureReason: true, ...(params.details ? { details: true as const, includeInspection: true as const } : {}) });
    let cursor = nextDecisionCursor;
    while (cursor !== undefined) {
        if (!params.details || !state.decisionRevision || cursor !== state.decisions?.length) throw new Error('Invalid decision cursor');
        const page = await readPage({ details: true, decisionRevision: state.decisionRevision, decisionCursor: cursor });
        if (page.decisionRevision !== state.decisionRevision || page.runtimeId !== state.runtimeId || page.sessionId !== state.sessionId
            || !page.decisions?.length) throw new Error('Supervision history changed');
        for (const row of page.decisions) state.decisions.push(row);
        cursor = page.nextDecisionCursor;
    }
    return state;
}

export async function fetchSessionSupervision(params: Readonly<{ serverId: string; sessionId: string; isCurrent: () => boolean }>): Promise<SessionSupervisionStateV1> {
    const result = await sessionRpcWithServerScope<unknown, { includeIsolation: true }>({
        serverId: params.serverId, sessionId: params.sessionId, method: SESSION_SUPERVISION_RPC_METHODS.GET, payload: { includeIsolation: true },
        onIssued: () => { if (!params.isCurrent()) throw new Error('Supervision scope changed'); },
    });
    if (!params.isCurrent()) throw new Error('Supervision scope changed');
    return SessionSupervisionStateV1Schema.parse(result);
}

// Presence deliberately omits isolation. Fan out a verified ACK to mounted controls only;
// no cached authority survives a change of account, target, or presentation.
const acknowledgementListeners = new Set<(serverId: string, sessionId: string, state: SessionSupervisionStateV1) => void>();

export function onSessionSupervisionAcknowledged(listener: (serverId: string, sessionId: string, state: SessionSupervisionStateV1) => void) {
    acknowledgementListeners.add(listener);
    return () => { acknowledgementListeners.delete(listener); };
}

export async function setSessionSupervision(params: Readonly<{
    serverId: string; sessionId: string; machineId: string | null; enabled: boolean | 'prepare'; isCurrent: () => boolean;
    expectedRuntime?: Readonly<{ sessionId: string; runtimeId: string }>;
}>): Promise<SessionSupervisionStateV1> {
    let runtime: SupervisionRuntimeStateV1 | null = null;
    if (params.enabled === true) {
        if (!params.machineId) throw new Error('Supervision machine is not configured');
        runtime = await fetchSupervisionRuntime({ ...params, machineId: params.machineId });
        if (runtime.state !== 'running' || !runtime.sessionId || !runtime.runtimeId || runtime.sessionId === params.sessionId) throw new Error('Supervision runtime is unavailable');
        if (params.expectedRuntime?.sessionId !== runtime.sessionId || params.expectedRuntime.runtimeId !== runtime.runtimeId) {
            throw new Error('Supervision runtime changed');
        }
    }
    if (!params.isCurrent()) throw new Error('Supervision scope changed');
    const result = await sessionRpcWithServerScope<unknown, unknown>({ serverId: params.serverId, sessionId: params.sessionId,
        method: SESSION_SUPERVISION_RPC_METHODS.SET,
        payload: params.enabled === 'prepare' ? { prepareIsolation: true } : runtime ? { enabled: true, supervisorSessionId: runtime.sessionId, supervisorRuntimeId: runtime.runtimeId } : { enabled: false },
        onIssued: () => { if (!params.isCurrent()) throw new Error('Supervision scope changed'); },
    });
    if (!params.isCurrent()) throw new Error('Supervision scope changed');
    const state = SessionSupervisionStateV1Schema.parse(result);
    if (params.enabled === 'prepare') {
        if (state.isolation !== 'pending' || state.enabled || state.supported) throw new Error('Isolation preparation was not acknowledged');
    } else if (state.enabled !== params.enabled || (runtime && (!state.supported || state.supervisorSessionId !== runtime.sessionId || state.supervisorRuntimeId !== runtime.runtimeId))) {
        throw new Error('Supervision grant was not acknowledged');
    }
    for (const listener of acknowledgementListeners) listener(params.serverId, params.sessionId, state);
    return state;
}

// A missing local row can also mean the inventory hasn't loaded. Only the authenticated
// per-machine route's specific missing-machine response permits detaching without a stop.
async function confirmHostAccessLost(machineId: string, token: string): Promise<void> {
    const missing = await serverFetch(`/v1/machines/${encodeURIComponent(machineId)}`, {
        cache: 'no-store', redirect: 'error', headers: { Authorization: `Bearer ${token}` },
    }, { includeAuth: false, retryWithFreshCredentials: false }, async response => {
        if (response.status !== 404 || response.redirected) return false;
        const body: unknown = await response.json();
        return !!body && typeof body === 'object' && 'error' in body && body.error === 'Machine not found';
    });
    if (!missing) throw new Error('Unable to verify loss of supervision host access');
}

export async function saveSupervisionPreferences(params: Readonly<{
    serverId: string; token: string; isCurrent: () => boolean; machines: Readonly<Record<string, Machine>>;
    previous: SupervisionSettingsV1; next: SupervisionSettingsV1; explicitStop?: boolean; persist: (settings: SupervisionSettingsV1) => void;
}>): Promise<void> {
    const { previous, next, machines, isCurrent, serverId } = params;
    const verify = () => { if (!isCurrent()) throw new Error('Supervision scope changed'); };
    const configure = async (machineId: string, payload: SupervisionSettingsV1) => {
        const machine = machines[machineId];
        if (!machine) throw new Error('Unknown supervision host');
        if (!machine.managed) return;
        if (machine.managedAccessStatus !== 'ready') throw new Error('Missing supervision machine grant');
        const reply = await machineRpcWithServerScope<unknown, SupervisionSettingsV1>({
            serverId, machineId, method: DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, payload, onIssued: verify,
        });
        verify();
        if (!reply || typeof reply !== 'object' || !('ok' in reply) || reply.ok !== true) throw new Error('Supervision change not acknowledged');
    };
    verify();
    if (next.enabled && next.machineId && next.profileId && machines[next.machineId]?.managed) {
        throw new Error('Account profiles are unavailable on managed supervision hosts');
    }
    // Owned daemons already consume this account’s settings. Only the separate managed
    // identity needs encrypted delivery, and a stop must not carry the new host's rules.
    if ((previous.enabled || params.explicitStop) && previous.machineId && (!next.enabled || previous.machineId !== next.machineId)) {
        if (machines[previous.machineId]) {
            await configure(previous.machineId, { ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: previous.machineId });
        } else {
            await confirmHostAccessLost(previous.machineId, params.token);
            verify();
            if (!next.enabled && next.machineId === previous.machineId) {
                params.persist({ ...next, machineId: null });
                return;
            }
        }
        verify();
    }
    if (next.enabled && next.machineId) {
        await configure(next.machineId, next);
        verify();
    }
    params.persist(next);
}

export async function requestSupervisionInspection(params: Readonly<{
    serverId: string;
    machineId: string;
    payload: SupervisionInspectRequestV1 | SupervisionCancelInspectRequestV1;
    isCurrent: () => boolean;
    beforeIssue?: () => boolean;
}>): Promise<void> {
    const check = () => { if (!params.isCurrent()) throw new Error('Supervision scope changed'); };
    const checkTargets = () => {
        check();
        if (params.beforeIssue && !params.beforeIssue()) throw new Error('Inspection targets changed');
    };
    checkTargets();
    const result = await machineRpcWithServerScope<unknown, typeof params.payload>({
        serverId: params.serverId, machineId: params.machineId, method: DAEMON_SUPERVISION_STATUS_RPC_METHOD,
        payload: params.payload, onIssued: checkTargets,
    });
    check();
    if (!result || typeof result !== 'object' || !('accepted' in result) || result.accepted !== true) {
        throw new Error('Inspection was not acknowledged');
    }
}
