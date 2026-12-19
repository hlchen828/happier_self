import * as React from 'react';
import { SupervisionRuntimeStateV1Schema, type SupervisionRuntimeStateV1 } from '@happier-dev/protocol';
import { getCurrentAuth, useAuth } from '@/auth/context/AuthContext';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { storage } from '@/sync/domains/state/storage';
import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import { apiSocket } from '@/sync/api/session/apiSocket';
import { fetchSupervisionRuntime } from '@/sync/api/session/supervisionApi';

export type SupervisionRuntimeStatus = SupervisionRuntimeStateV1['state'] | 'unavailable';

const statusKeys = {
    running: 'supervision.running', stopped: 'supervision.stopped', failed: 'supervision.failed',
    starting: 'common.loading', stopping: 'common.loading', unsupported: 'supervision.unsupported',
    unavailable: 'supervision.unavailable',
} as const satisfies Record<SupervisionRuntimeStatus, string>;

/** Shared Settings/workbench projection of the daemon's actual lifecycle; no preference-derived status or polling. */
export function useSupervisionRuntime(params: Readonly<{ enabled?: boolean; details?: boolean }> = {}) {
    const details = params.details === true;
    const auth = useAuth();
    const server = useActiveServerSnapshot();
    const accountId = storage(state => state.profile.id);
    const socketConnected = storage(state => state.socketStatus === 'connected');
    const machineId = storage(state => state.settings.supervisionSettingsV1.machineId);
    const demanded = params.enabled !== false;
    const projection: unknown = storage(state => demanded && machineId ? state.machines[machineId]?.daemonState?.supervision : null);
    const accountMatches = storage(state => !!accountId && state.profileScope?.accountId === accountId
        && areServerProfileIdentifiersEquivalent(state.profileScope.serverId, server.serverId));
    const hostProblem = storage(state => machineId ? hostIssue(state.machines[machineId], machineId) : null);
    const managed = storage(state => machineId ? state.machines[machineId]?.managed === true : false);
    const enabled = storage(state => managed && state.settings.supervisionSettingsV1.enabled);
    const supported = useFeatureEnabled('sessions.supervision');
    // Private replies and open confirmations expire on blur or auth changes, even when returning to the same account.
    const scope = React.useMemo(() => Symbol('supervision'), [server.serverId, server.generation, accountId, auth.credentials?.token,
        machineId, demanded, details, managed, hostProblem, accountMatches, socketConnected, supported]);
    const activeScope = React.useRef<typeof scope | null>(null);
    React.useLayoutEffect(() => {
        activeScope.current = scope;
        return () => { activeScope.current = null; };
    }, [scope]);
    const [settled, setSettled] = React.useState<Readonly<{ scope: typeof scope; state: SupervisionRuntimeStateV1; fromRpc: boolean }> | null>(null);
    const [pendingScope, setPendingScope] = React.useState<typeof scope | null>(null);
    const [failure, setFailure] = React.useState<Readonly<{ scope: typeof scope; error: unknown }> | null>(null);
    const sequence = React.useRef(0);
    const previousProjection = React.useRef<{ scope: typeof scope; state: SupervisionRuntimeStateV1 | undefined } | null>(null);
    const isCurrent = React.useCallback(() => {
        const active = getActiveServerSnapshot();
        const current = storage.getState();
        const host = machineId ? current.machines[machineId] : undefined;
        return demanded && accountMatches && !!auth.credentials?.token && getActiveServerAccountScope()?.accountId === accountId
            && (current.socketStatus === 'connected') === socketConnected && (host?.managed === true) === managed
            && (!machineId || hostIssue(host, machineId) === hostProblem)
            && activeScope.current === scope && active.serverId === server.serverId && active.generation === server.generation
            && current.profile.id === accountId && current.settings.supervisionSettingsV1.machineId === machineId
            && getCurrentAuth()?.credentials?.token === auth.credentials?.token;
    }, [accountId, accountMatches, auth.credentials?.token, demanded, hostProblem, machineId, managed, scope, server.generation, server.serverId, socketConnected]);
    const refresh = React.useCallback(async () => {
        if (!machineId || !server.serverId || !supported || !socketConnected || hostProblem || !isCurrent()) return;
        const id = ++sequence.current;
        setPendingScope(scope);
        try {
            const state = await fetchSupervisionRuntime({ serverId: server.serverId, machineId, details,
                isCurrent: () => sequence.current === id && isCurrent() });
            if (isCurrent() && sequence.current === id) { setSettled({ scope, state, fromRpc: true }); setFailure(null); }
        } catch (error) { if (isCurrent() && sequence.current === id) setFailure({ scope, error }); }
        finally { if (isCurrent() && sequence.current === id) setPendingScope(null); }
    }, [details, hostProblem, isCurrent, machineId, scope, server.serverId, socketConnected, supported]);
    React.useEffect(() => {
        if (!demanded) return;
        void refresh();
        const unsubscribe = apiSocket.onReconnected(() => { void refresh(); });
        return () => { sequence.current += 1; unsubscribe(); };
    }, [demanded, refresh]);
    React.useEffect(() => {
        if (!supported || !isCurrent()) { previousProjection.current = null; return; }
        const previous = previousProjection.current;
        const next = SupervisionRuntimeStateV1Schema.safeParse(projection).data;
        previousProjection.current = { scope, state: next };
        const sameScope = previous?.scope === scope;
        const sameRuntime = sameScope && previous.state?.runtimeId === next?.runtimeId
            && previous.state?.sessionId === next?.sessionId && previous.state?.state === next?.state;
        // Presence updates carry no private data. Do not clobber the detail response or refetch on a heartbeat.
        if (sameRuntime && (!(details || managed) || next?.state !== 'running' || previous.state?.decisionRevision === next.decisionRevision)) return;
        if (!sameRuntime && next) {
            // Presence is shared with every grantee. Only a scoped RPC may supply failures or managed chat links.
            const state = { state: next.state, sessionId: managed ? null : next.sessionId, runtimeId: managed ? null : next.runtimeId };
            setSettled({ scope, state, fromRpc: false });
            setFailure(null);
        }
        if (!sameScope) return; // The connection effect already requested the initial snapshot.
        if (next?.state === 'failed' || ((details || managed) && next?.state === 'running') || (managed && next?.state === 'stopped')) {
            void refresh();
            return;
        }
        sequence.current += 1;
        setPendingScope(null);
        if (!next) setFailure({ scope, error: new Error('Supervision runtime observation is unavailable') });
    }, [details, isCurrent, managed, projection, refresh, scope, supported]);
    const state = settled?.scope === scope ? settled.state : null;
    const error = failure?.scope === scope ? failure.error : null;
    const rpcIssue = remoteRpcIssue(error);
    const issue = !demanded ? null : !socketConnected ? 'remoteAccess.connection' as const
        : !supported ? 'remoteAccess.relay' as const : !machineId ? null
        : !accountMatches ? 'remoteAccess.denied' as const : hostProblem ? hostProblem
        : rpcIssue === 'missing' ? 'remoteAccess.machineCli' as const : rpcIssue === 'denied' ? 'remoteAccess.denied' as const
        : error ? 'remoteAccess.connection' as const : null;
    const status: SupervisionRuntimeStatus = !supported ? 'unsupported'
        : !demanded || !socketConnected || !machineId || !accountMatches || hostProblem || error || !state ? 'unavailable' : state.state;
    const statusKey = issue ?? statusKeys[status];
    const failureHintKey = status === 'failed' ? `supervision.failure.${state?.failureReason ?? 'unknown'}` as const : null;
    // Stopped hosts have no controller. A failed host can also be visible to a different account.
    const canRestart = enabled && settled?.fromRpc === true && (status === 'stopped' || (status === 'failed' && !!state?.failureReason));
    return { state: issue ? null : state, status, statusKey, failureHintKey, canRestart, issue, pending: pendingScope === scope,
        error, refresh, supported, isCurrent, serverId: server.serverId, accountId };
}
