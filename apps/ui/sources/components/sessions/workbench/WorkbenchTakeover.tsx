import * as React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SessionListSelectionCheckbox } from '@/components/sessions/shell/selection/SessionListSelectionCheckbox';
import { SessionListSelectionStoreProvider, useSessionListSelectionController, useSessionListSelectionState } from '@/components/sessions/shell/selection/SessionListSelectionContext';
import { Text } from '@/components/ui/text/Text';
import { Typography } from '@/constants/Typography';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { Modal } from '@/modal';
import { onSessionSupervisionAcknowledged } from '@/sync/api/session/supervisionApi';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { storage } from '@/sync/domains/state/storage';
import type { Session } from '@/sync/domains/state/storageTypes';
import { t } from '@/text';
import { getSessionName } from '@/utils/sessions/sessionUtils';

import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import { dispatchAccessIssue } from './workbenchDispatchFlow';
import { runWorkbenchTakeover, targetAccessIssue, targetIssue, type TakeoverAction, type TakeoverNotice } from './workbenchTakeoverFlow';

const styles = StyleSheet.create(theme => ({
    row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 1 },
    action: { minHeight: 48, alignItems: 'center', justifyContent: 'center', flexShrink: 1 },
    prepare: { minHeight: Platform.OS === 'web' ? 30 : 44, maxWidth: '48%', alignItems: 'center', justifyContent: 'center',
        paddingHorizontal: 9, paddingVertical: 4, borderRadius: 7, backgroundColor: theme.colors.state.active.background },
    prepareLabel: { ...Typography.rowMeta(), fontWeight: '600', textAlign: 'center', color: theme.colors.text.link },
    selection: { width: 44, height: Platform.OS === 'web' ? 40 : 48 },
    link: { color: theme.colors.text.link },
    hint: { color: theme.colors.text.secondary, flexShrink: 1 },
    feedback: { ...Typography.rowMeta(), color: theme.colors.text.secondary, paddingLeft: 44, paddingVertical: 4 },
}));

// Results explain the last action; they must not contradict the card after a real state change.
function noticeScope(session: Session | undefined) {
    const state = session?.agentState?.supervision;
    return JSON.stringify([session?.metadata?.machineId, session?.active, state?.supported, state?.enabled, state?.unavailableReason]);
}

type Notices = ReadonlyMap<string, { scope: string; message: TakeoverNotice }>;

type Context = Readonly<{
    scope: ServerAccountScope;
    enabled: boolean;
    busy: TakeoverAction | null;
    notices: Notices;
    run: (action: TakeoverAction, row?: SessionWorkbenchRow) => void;
    clear: () => void;
}>;
const TakeoverContext = React.createContext<Context | null>(null);

export function WorkbenchTakeoverProvider(props: React.PropsWithChildren<Readonly<{
    scope: ServerAccountScope;
    rows: readonly SessionWorkbenchRow[];
    onResume?: (key: string) => void;
}>>) {
    const { scope, rows, onResume } = props;
    const enabled = useFeatureEnabled('sessions.supervision');
    const scopeKey = JSON.stringify([scope.serverId, scope.accountId]);
    const visibleOrderedKeys = React.useMemo(() => rows.map(row => row.key), [rows]);
    const selection = useSessionListSelectionController({ scopeKey, visibleOrderedKeys, enabled });
    const [busy, setBusy] = React.useState<TakeoverAction | null>(null);
    const [notices, setNotices] = React.useState<Notices>(() => new Map());
    React.useEffect(() => {
        return onSessionSupervisionAcknowledged((serverId, id) => {
            if (serverId !== scope.serverId) return;
            setNotices(previous => {
                if (!previous.has(id)) return previous;
                const next = new Map(previous);
                next.delete(id);
                return next;
            });
        });
    }, [scope.serverId]);
    const operation = React.useRef<AbortController | null>(null);
    const currentRows = React.useRef(rows);
    React.useLayoutEffect(() => { currentRows.current = rows; }, [rows]);
    React.useLayoutEffect(() => {
        setBusy(null);
        setNotices(previous => previous.size ? new Map() : previous);
        return () => { operation.current?.abort(); operation.current = null; };
    }, [scopeKey, enabled]);
    const clear = React.useCallback(() => {
        if (operation.current) return;
        selection.clear();
        setNotices(new Map());
    }, [selection]);
    const run = React.useCallback((action: TakeoverAction, single?: SessionWorkbenchRow) => {
        if (operation.current || !enabled) return;
        const targets = single ? [single] : currentRows.current.filter(row => selection.isSelected(row.key));
        if (!targets.length) return;
        const controller = new AbortController();
        operation.current = controller;
        setBusy(action);
        const isIncluded = (row: SessionWorkbenchRow) => single
            ? currentRows.current.some(candidate => candidate.key === row.key && candidate.sessionId === row.sessionId)
            : selection.isSelected(row.key);
        // Publish each result at settlement. A later revoke must win even while another target is waiting.
        const onNotice = (id: string, message: TakeoverNotice) => {
            if (controller.signal.aborted) return;
            const notice = { scope: noticeScope(storage.getState().sessions[id]), message };
            setNotices(previous => new Map(previous).set(id, notice));
        };
        setNotices(previous => previous.size ? new Map() : previous);
        void runWorkbenchTakeover({ action, scope, targets, isIncluded, onResume, onNotice, signal: controller.signal }).catch(() => {
            if (!controller.signal.aborted) Modal.alert(t('common.error'), t('supervision.unavailable'));
        }).finally(() => {
            if (operation.current === controller) { operation.current = null; setBusy(null); }
        });
    }, [enabled, scope, selection, onResume]);
    const value = React.useMemo(() => ({ scope, enabled, busy, notices, run, clear }), [scope, enabled, busy, notices, run, clear]);
    return <SessionListSelectionStoreProvider store={selection}>
        <TakeoverContext.Provider value={value}>{props.children}</TakeoverContext.Provider>
    </SessionListSelectionStoreProvider>;
}

export function WorkbenchBatchControls() {
    const context = React.useContext(TakeoverContext);
    const { count } = useSessionListSelectionState();
    if (!context?.enabled || !count) return null;
    const { busy, run, clear } = context;
    return <View style={styles.row}>
        <Text style={styles.hint} accessibilityLiveRegion="polite">{t('sessionWorkbench.selectedCount', { count })}</Text>
        <Pressable accessibilityRole="button" testID="workbench-batch-prepare" style={styles.action}
            disabled={!!busy} onPress={() => run('prepare')}>
            <Text style={busy ? styles.hint : styles.link}>{t(busy === 'prepare' ? 'sessionWorkbench.preparing' : 'sessionWorkbench.batchPrepare')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" testID="workbench-batch-takeover" style={styles.action}
            disabled={!!busy} onPress={() => run('grant')}>
            <Text style={busy ? styles.hint : styles.link}>{t(busy === 'grant' ? 'sessionWorkbench.granting' : 'sessionWorkbench.batchTakeover')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" testID="workbench-clear-selection" style={styles.action} disabled={!!busy} onPress={clear}>
            <Text style={busy ? styles.hint : styles.link}>{t('sessionWorkbench.clearSelection')}</Text>
        </Pressable>
    </View>;
}

export function WorkbenchPrepareButton(props: Readonly<{
    testID: string;
    disabled: boolean;
    onPress: () => void;
    children: string;
}>) {
    return <Pressable testID={props.testID} accessibilityRole="button" disabled={props.disabled} onPress={props.onPress} style={styles.prepare}>
        <Text style={[styles.prepareLabel, props.disabled && styles.hint]}>{props.children}</Text>
    </Pressable>;
}

export function WorkbenchTargetActions({ row, presented, displayedIssue, children }: Readonly<{
    row: SessionWorkbenchRow;
    presented: boolean;
    displayedIssue?: string | null;
    children: (selection: React.ReactNode, resume: React.ReactNode) => React.ReactNode;
}>) {
    const context = React.useContext(TakeoverContext);
    const { session, sessionId } = row;
    const id = session.metadata?.machineId;
    const result = context?.notices.get(sessionId);
    const notice = storage(state => presented && result && result.scope === noticeScope(state.sessions[sessionId]) ? result.message : null);
    const host = storage(state => {
        if (!context?.enabled || !presented || session.metadata?.supervisionSessionV1 === true) return null;
        const machine = id ? state.machines[id] : undefined;
        return hostIssue(machine, id, state.settings.supervisionSettingsV1.machineId) ?? (machine?.managed === true);
    });
    if (!context?.enabled || host === null) return children(null, null);
    const denied = typeof host === 'string' ? host : targetIssue(session, host, context.scope);
    // A stopped target can be checked even if this runner cannot resume it.
    const inspectionOnly = denied && host === true && session.machineId === id && !targetAccessIssue(session, true, context.scope);
    // Text follow-ups don't grant control or require a managed machine to be the supervisor host.
    const selectable = !denied || inspectionOnly || ((typeof host === 'boolean' || host === 'supervision.selectHost')
        && !dispatchAccessIssue(session, host !== false, context.scope));
    const { busy, run } = context;
    const selection = selectable ? <View testID={`workbench-select-${sessionId}`} pointerEvents={busy ? 'none' : 'auto'}>
        <SessionListSelectionCheckbox emphasized sessionId={sessionId} selectionKey={row.key} style={styles.selection}
            accessibilityLabel={`${t('sessionWorkbench.selectTarget')} · ${getSessionName(session)}`} />
    </View> : null;
    const resume = !denied && !session.active ? <WorkbenchPrepareButton testID={`workbench-resume-prepare-${sessionId}`}
        disabled={!!busy || session.resumingAt != null} onPress={() => run('resume', row)}>
        {t(session.resumingAt != null ? 'session.resuming' : 'sessionWorkbench.resumePrepare')}
    </WorkbenchPrepareButton> : null;
    return <>
        {children(selection, resume)}
        {denied && (inspectionOnly || !session.active) && <Text style={styles.feedback}>{t(denied)}</Text>}
        {selectable && notice && notice !== displayedIssue && <Text accessibilityLiveRegion="polite" style={styles.feedback}>{t(notice)}</Text>}
    </>;
}
