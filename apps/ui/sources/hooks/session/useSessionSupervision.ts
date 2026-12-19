import * as React from 'react';
import { SessionSupervisionStateV1Schema, type SessionSupervisionStateV1 } from '@happier-dev/protocol/socketRpc';
import { getCurrentAuth, useAuth } from '@/auth/context/AuthContext';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import { apiSocket } from '@/sync/api/session/apiSocket';
import { fetchSessionSupervision, onSessionSupervisionAcknowledged, setSessionSupervision } from '@/sync/api/session/supervisionApi';
import { storage } from '@/sync/domains/state/storage';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';

/** Account-qualified target ACKs, not account preferences. Demand ends when a card is hidden. */
export function useSessionSupervision(params: Readonly<{ sessionId: string; enabled?: boolean; supervisorRuntimeId?: string | null }>) {
    const auth = useAuth();
    const server = useActiveServerSnapshot();
    const accountId = storage(state => state.profile.id);
    const socketConnected = storage(state => state.socketStatus === 'connected');
    const projection = storage(state => state.sessions[params.sessionId]?.agentState?.supervision);
    const machineId = storage(state => state.settings.supervisionSettingsV1.machineId);
    const projected = React.useMemo(() => SessionSupervisionStateV1Schema.safeParse(projection).data, [projection]);
    const needsPreparation = projected?.unavailableReason === 'untrusted_launch_settings';
    // The screen owns the single private status read. Shared managed presence has
    // no runtime id and decision revisions alone do not invalidate every target.
    const featureEnabled = useFeatureEnabled('sessions.supervision');
    const demanded = params.enabled !== false && featureEnabled;
    const scope = JSON.stringify([server.serverId, server.generation, accountId, params.sessionId, machineId, demanded]);
    const presentation = React.useMemo(() => ({ scope }), [scope]);
    const currentScope = React.useRef<typeof presentation | null>(null);
    React.useLayoutEffect(() => {
        currentScope.current = presentation;
        return () => { currentScope.current = null; };
    }, [presentation]);
    const [settled, setSettled] = React.useState<Readonly<{ scope: string; state: SessionSupervisionStateV1 }> | null>(null);
    const [pendingScope, setPendingScope] = React.useState<string | null>(null);
    const [failure, setFailure] = React.useState<{ scope: string; error: unknown; read: boolean } | null>(null);
    const request = React.useRef(0);
    const pendingWrite = React.useRef<{ scope: string; refresh?: () => void } | null>(null);
    const isCurrent = React.useCallback(() => {
        const active = getActiveServerSnapshot();
        return demanded && currentScope.current === presentation && active.serverId === server.serverId && active.generation === server.generation
            && storage.getState().profile.id === accountId && storage.getState().settings.supervisionSettingsV1.machineId === machineId
            && getCurrentAuth()?.credentials?.token === auth.credentials?.token;
    }, [accountId, auth.credentials?.token, machineId, demanded, presentation, server.generation, server.serverId]);

    React.useEffect(() => {
        if (!demanded || !server.serverId) return;
        let mounted = true;
        const refresh = async () => {
            if (!mounted || !isCurrent()) return;
            // A reconnect GET can see the pre-write state. Coalesce it until SET settles,
            // including when the target applied the change but its reply was lost.
            if (pendingWrite.current?.scope === scope) {
                pendingWrite.current.refresh = refresh;
                return;
            }
            const id = ++request.current;
            try {
                const state = await fetchSessionSupervision({ serverId: server.serverId, sessionId: params.sessionId, isCurrent });
                if (mounted && isCurrent() && request.current === id) { setSettled({ scope, state }); setFailure(null); }
            } catch (failure) {
                if (mounted && isCurrent() && request.current === id) { setFailure({ scope, error: failure, read: true }); setSettled(null); }
            }
        };
        void refresh();
        const unsubscribe = apiSocket.onReconnected(() => { void refresh(); });
        const unsubscribeAck = onSessionSupervisionAcknowledged((serverId, sessionId, state) => {
            if (sessionId !== params.sessionId || serverId !== server.serverId || pendingWrite.current?.scope === scope || !isCurrent()) return;
            request.current += 1;
            setSettled({ scope, state });
            setFailure(null);
        });
        return () => { mounted = false; request.current += 1; unsubscribe(); unsubscribeAck(); };
    }, [demanded, isCurrent, needsPreparation, params.sessionId, params.supervisorRuntimeId, scope, server.serverId]);

    React.useEffect(() => {
        if (!isCurrent()) return;
        if (projected) setSettled(previous => {
            // Presence omits isolation even on current runners. Only the scoped GET can
            // distinguish a legacy runner from a target waiting for the next message.
            if (needsPreparation) {
                return previous?.scope === scope && previous.state.unavailableReason === projected.unavailableReason
                    ? previous : null;
            }
            return { scope, state: projected };
        });
    }, [isCurrent, needsPreparation, projected, scope]);

    const setEnabled = React.useCallback(async (enabled: boolean | 'prepare', expectedRuntime?: Readonly<{ sessionId: string; runtimeId: string }>) => {
        if (!server.serverId || !isCurrent() || pendingWrite.current?.scope === scope) throw new Error('Supervision scope is unavailable');
        const write = { scope };
        pendingWrite.current = write;
        const id = ++request.current;
        setPendingScope(scope);
        setFailure(null);
        try {
            const state = await setSessionSupervision({ serverId: server.serverId, sessionId: params.sessionId,
                machineId, enabled, isCurrent, expectedRuntime });
            if (isCurrent() && request.current === id) setSettled({ scope, state });
        } catch (failure) {
            if (isCurrent() && request.current === id) setFailure({ scope, error: failure, read: false });
            throw failure;
        } finally {
            if (pendingWrite.current === write) {
                const refresh = pendingWrite.current.refresh;
                pendingWrite.current = null;
                setPendingScope(null);
                refresh?.();
            }
        }
    }, [machineId, isCurrent, params.sessionId, scope, server.serverId]);
    const state = settled?.scope === scope ? settled.state : null;
    const failed = failure?.scope === scope ? failure : null;
    const missingMethod = failed?.read === true && remoteRpcIssue(failed.error) === 'missing';
    const unavailable = !socketConnected || failed?.read;
    return { state: unavailable ? null : state, pending: pendingScope === scope, missingMethod, featureEnabled,
        error: missingMethod ? null : failed?.error ?? null, setEnabled };
}
