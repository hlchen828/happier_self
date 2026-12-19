import * as React from 'react';
import { Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { supervisionInspectDecisionId, type SupervisionInspectRequestV1 } from '@happier-dev/protocol/socketRpc';
import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { useSessionListSelectionState } from '@/components/sessions/shell/selection/SessionListSelectionContext';
import { Text } from '@/components/ui/text/Text';
import type { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { Modal } from '@/modal';
import { randomUUID } from '@/platform/randomUUID';
import { fetchSupervisionRuntime, requestSupervisionInspection } from '@/sync/api/session/supervisionApi';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { storage } from '@/sync/domains/state/storage';
import { t } from '@/text';
import { isCancelledInspection } from '@/utils/sessions/supervisionDecisionTitle';
import { getSessionDisplayTitle, getSessionName } from '@/utils/sessions/sessionUtils';

import { targetAccessIssue } from './workbenchTakeoverFlow';

type Inspection = SupervisionInspectRequestV1['inspect'];
type Runtime = ReturnType<typeof useSupervisionRuntime>;
type Props = Readonly<{ runtime: Runtime; rows: readonly SessionWorkbenchRow[] }>;
const styles = StyleSheet.create(theme => ({
    row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    action: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
    link: { color: theme.colors.text.link, fontWeight: '600' },
    note: { color: theme.colors.text.secondary },
}));

function inspectionTarget(row: SessionWorkbenchRow, scope: ServerAccountScope, hostId: string, managed: boolean) {
    const { sessionId, status } = row;
    const store = storage.getState();
    // Cold rows can still be list projections. Re-read both identity and permissions at
    // issuance, never falling back to a stale rendered row after deletion or revocation.
    const projected = store.sessionListRenderables[sessionId];
    const session = store.sessions[sessionId] ?? (!('agentState' in row.session) ? projected : null);
    const machineId = session?.metadata?.machineId;
    if (!session || session.id !== sessionId || row.session.id !== sessionId || !machineId
        || !areServerProfileIdentifiersEquivalent(row.serverId, scope.serverId)
        || ('agentState' in session && (!session.serverId || !areServerProfileIdentifiersEquivalent(session.serverId, scope.serverId)))
        || machineId !== row.session.metadata?.machineId || session.metadata?.path !== row.session.metadata?.path
        || session.active !== row.session.active || session.metadataVersion !== row.session.metadataVersion
        || targetAccessIssue(session, managed, scope) || targetAccessIssue(row.session, managed, scope)) return null;
    // The list can receive a grant change before an existing session finishes hydration.
    if (projected && (targetAccessIssue(projected, managed, scope) || projected.metadata?.machineId !== machineId
        || (managed && projected.machineId !== hostId))) return null;
    if (managed) {
        if (machineId !== hostId || session.machineId !== hostId || row.session.machineId !== hostId) return null;
    } else if (store.machines[machineId]?.managed || (status !== 'ready' && status !== 'pending' && status !== 'failed')) return null;

    // v1 has only review, pending and failed buckets. Preserve the more specific
    // workbench state in the summary without starting or resuming a runner.
    const detail = !session.active ? t('supervision.stopped') : status === 'working' ? t('sessionWorkbench.working')
        : status === 'supervising' ? t('sessionWorkbench.supervisorHandling') : null;
    return { sessionId, machineId, project: session.metadata?.path ?? null,
        status: status === 'idle' ? 'ready' : status === 'working' || status === 'supervising' ? 'pending' : status,
        summary: [detail, getSessionDisplayTitle(session)].filter(Boolean).join(' · ') } satisfies Inspection['targets'][number];
}

export function WorkbenchInspection({ runtime, rows }: Props) {
    const { selectedKeys } = useSessionListSelectionState();
    const machineId = storage(s => s.settings.supervisionSettingsV1.machineId);
    const managed = storage(s => !!machineId && s.machines[machineId]?.managed === true);
    const { state, serverId, accountId } = runtime;
    const [job, setJob] = React.useState<{ scope: Runtime['isCurrent']; inspect: Inspection } | null>(null);
    const [issuing, setIssuing] = React.useState(false);
    const lock = React.useRef(false);
    const current = React.useRef({ rows, selectedKeys, state });
    React.useLayoutEffect(() => { current.current = { rows, selectedKeys, state }; }, [rows, selectedKeys, state]);
    const active = job?.scope === runtime.isCurrent && state?.state === 'running' && state.runtimeId === job.inspect.runtimeId
        && state.sessionId === job.inspect.sessionId ? job.inspect : null;
    const cancellableId = state?.state === 'running' && state.sessionId && state.runtimeId ? state.inspectionRequestId : undefined;
    const result = React.useMemo(() => {
        if (cancellableId) return 'sessionWorkbench.inspecting';
        if (!active) return null;
        const records = new Map(state?.decisions?.map(d => [d.id, d]));
        let failed = false;
        for (const [index, target] of active.targets.entries()) {
            const record = records.get(supervisionInspectDecisionId(active.requestId, index));
            if (!record) return 'sessionWorkbench.inspecting';
            if (record.action !== 'workbench.inspect' || record.sessionId !== target.sessionId
                || record.machineId !== target.machineId || record.project !== target.project) return 'sessionWorkbench.inspectFailed';
            if (isCancelledInspection(record)) return 'session.agentActivity.status.cancelled';
            if (record.outcome !== 'suggested') failed = true;
        }
        return failed ? 'sessionWorkbench.inspectFailed' : 'sessionWorkbench.inspectDone';
    }, [active, cancellableId, state?.decisions]);
    const pending = result === 'sessionWorkbench.inspecting';
    const run = async () => {
        if (lock.current) return;
        if (!machineId || !serverId || !accountId || state?.state !== 'running' || !state.sessionId || !state.runtimeId) {
            Modal.alert(t('sessionWorkbench.inspect'), t('sessionWorkbench.inspectUnavailable'));
            return;
        }
        const { sessionId, runtimeId } = state;
        const scope = { serverId, accountId };
        const isCurrent = () => {
            const store = storage.getState();
            const host = store.machines[machineId];
            return runtime.isCurrent() && current.current.state?.runtimeId === runtimeId
                && current.current.state?.sessionId === sessionId && current.current.state?.state === 'running'
                && store.socketStatus === 'connected' && (!managed || store.settings.supervisionSettingsV1.enabled)
                && !hostIssue(host, machineId) && (host.managed === true) === managed;
        };
        if (!isCurrent()) {
            Modal.alert(t('sessionWorkbench.inspect'), t('sessionWorkbench.inspectUnavailable'));
            return;
        }
        lock.current = true;
        setIssuing(true);
        try {
            const requestId = cancellableId ?? active?.requestId;
            if (pending && requestId) {
                const stillPending = () => (current.current.state?.inspectionRequestId ?? active?.requestId) === requestId;
                await requestSupervisionInspection({ serverId, machineId, isCurrent, beforeIssue: stillPending,
                    payload: { cancelInspect: { sessionId, runtimeId, requestId } } });
                void runtime.refresh();
                return;
            }
            const collect = () => current.current.rows.flatMap(row => {
                if (row.sessionId === sessionId || (current.current.selectedKeys.size && !current.current.selectedKeys.has(row.key))) return [];
                const target = inspectionTarget(row, scope, machineId, managed);
                return target ? [{ row, target }] : [];
            });
            const candidates = collect();
            if (!candidates.length) {
                Modal.alert(t('sessionWorkbench.inspect'), t('sessionWorkbench.inspectEmpty'));
                return;
            }
            const targets = candidates.map(c => c.target);
            const list = candidates.map(({ row, target }) => `${getSessionName(row.session)} · ${row.session.metadata?.host || target.machineId} · ${row.sessionId}`);
            if (!await Modal.confirm(`${t('sessionWorkbench.inspect')} (${targets.length})`, [t('sessionWorkbench.inspectNotice'), '', ...list].join('\n'))) return;
            const inspect = { sessionId, runtimeId, requestId: randomUUID(), targets };
            const confirmed = new Map(targets.map(target => [target.sessionId, JSON.stringify(target)]));
            const valid = () => {
                const next = collect();
                return next.length === confirmed.size && next.every(({ target }) => confirmed.get(target.sessionId) === JSON.stringify(target));
            };
            if (!isCurrent() || !valid()) {
                if (runtime.isCurrent()) Modal.alert(t('common.error'), t('sessionWorkbench.targetChanged'));
                return;
            }
            if (managed) {
                // Managed presence intentionally omits both ids. Reconfirm the private controller
                // after the modal, before transmitting any session text to the machine.
                const latest = await fetchSupervisionRuntime({ serverId, machineId, isCurrent });
                if (latest.state !== 'running' || latest.sessionId !== sessionId || latest.runtimeId !== runtimeId) {
                    void runtime.refresh();
                    Modal.alert(t('common.error'), t('sessionWorkbench.targetChanged'));
                    return;
                }
            }
            await requestSupervisionInspection({ serverId, machineId, isCurrent, beforeIssue: valid, payload: { inspect } });
            setJob({ scope: runtime.isCurrent, inspect });
            void runtime.refresh();
        } catch {
            if (runtime.isCurrent()) {
                void runtime.refresh();
                Modal.alert(t('common.error'), t('sessionWorkbench.inspectFailed'));
            }
        } finally {
            lock.current = false;
            setIssuing(false);
        }
    };
    return <View style={styles.row}>
        <Pressable style={styles.action} testID="workbench.inspect" accessibilityRole="button" disabled={issuing} onPress={() => void run()}>
            <Text style={styles.link}>{t(pending ? 'common.cancel' : 'sessionWorkbench.inspect')}</Text>
        </Pressable>
        {result && <Text style={styles.note} accessibilityLiveRegion="polite" testID="workbench.inspect-result">{t(result)}</Text>}
    </View>;
}
