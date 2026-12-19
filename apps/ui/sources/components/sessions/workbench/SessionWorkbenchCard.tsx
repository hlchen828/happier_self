import * as React from 'react';
import { Platform, Pressable, Switch, View } from 'react-native';
import { useShallow } from 'zustand/react/shallow';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { useRouter } from 'expo-router';

import { executeSessionAction } from '@/components/sessions/actions/sessionActionExecution';
import { SESSION_ACTION_ARCHIVE_ID } from '@/components/sessions/actions/sessionActionIds';
import { resolveSessionArchiveActionPolicy } from '@/components/sessions/actions/sessionActionMetadata';
import { PermissionPromptCard } from '@/components/tools/shell/permissions/PermissionPromptCard';
import { SessionListVirtualizedList } from '@/components/ui/lists/flashListCompat/SessionListVirtualizedList';
import { Icon } from '@/components/ui/icons/Icon';
import { PressableSurface } from '@/components/ui/interaction/PressableSurface';
import { Text } from '@/components/ui/text/Text';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { buildScopedSessionRouteHref } from '@/hooks/session/sessionRouteServerScope';
import { useNavigateToSession } from '@/hooks/session/useNavigateToSession';
import { useSessionSupervision } from '@/hooks/session/useSessionSupervision';
import { Modal } from '@/modal';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { storage, useSessionMessages } from '@/sync/domains/state/storage';
import { resolveSessionWorkspacePresentation } from '@/sync/domains/session/listing/sessionWorkspacePresentation';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import type { SessionPendingRequest } from '@/sync/domains/session/pending/listPendingSessionRequests';
import { registerSessionRealtimeTranscriptConsumer } from '@/sync/runtime/sessionRealtimeTranscriptConsumers';
import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import { sync } from '@/sync/sync';
import type { StorageState } from '@/sync/store/types';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { getSessionName, getSessionSubtitle } from '@/utils/sessions/sessionUtils';

import { browserAccessIssue, resolveWorkbenchActions } from './workbenchActions';
import { WorkbenchPrepareButton } from './WorkbenchTakeover';
import { SessionWorkbenchCardHeader } from './SessionWorkbenchCardHeader';
import { WorkbenchDecision } from './WorkbenchDecision';
import { SessionWorkbenchComposer, type WorkbenchDraft } from './SessionWorkbenchComposer';

const EMPTY_MACHINE_DISPLAY = Object.freeze({});

const styles = StyleSheet.create((theme) => ({
    card: { borderWidth: 1, borderColor: theme.colors.border.default, borderRadius: 12, backgroundColor: theme.colors.surface.base, overflow: 'hidden' },
    status: { color: theme.colors.state.warning.onTint },
    takeover: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '44%' },
    takeoverText: { ...Typography.rowMeta(), flexShrink: 1, textAlign: 'right', color: theme.colors.text.secondary },
    action: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
    detail: { flex: 1 },
    detailContent: { padding: 16, gap: 12 },
    label: { color: theme.colors.text.secondary },
    result: { color: theme.colors.text.primary },
    footer: { paddingHorizontal: 12, paddingVertical: 10, gap: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border.default },
    footerLine: { flexDirection: 'row', alignItems: 'flex-end', gap: 5 },
    composer: { flex: 1, minWidth: 0 },
    shortcut: {
        width: Platform.OS === 'web' ? 36 : 44,
        height: Platform.OS === 'web' ? 42 : 44,
        alignItems: 'center', justifyContent: 'center', borderRadius: 10,
    },
    link: { color: theme.colors.text.link },
}));

export const SessionWorkbenchCard = React.memo(function SessionWorkbenchCard(props: Readonly<{
    row: SessionWorkbenchRow;
    grantRuntime?: Readonly<{ sessionId: string; runtimeId: string }>;
    ignore: (id: string) => void;
    scope: ServerAccountScope;
    presented: boolean;
    height: number;
    onFocusChange: (key: string, focused: boolean) => void;
    filterByLocation: (kind: 'project' | 'machine', key: string, label: string) => void;
}>) {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const draft = React.useRef<WorkbenchDraft>(null);
    const router = useRouter();
    const browserEnabled = useFeatureEnabled('sessions.browser');
    const archiveEnabled = storage((state) => props.row.reviewReason === 'ready' && resolveSessionArchiveActionPolicy({
        actionId: SESSION_ACTION_ARCHIVE_ID, settings: state.settings.actionsSettingsV1,
    }).enabled);
    const { machineLabel, displayPath } = storage(useShallow((state: StorageState) => {
        const workspace = resolveSessionWorkspacePresentation({
            metadata: props.row.session.metadata,
            machines: state.machineDisplayById ?? EMPTY_MACHINE_DISPLAY,
            groupGitWorktreesByRepository: false,
        });
        return {
            machineLabel: workspace.machineId ? workspace.machineLabel : t('machine.unknownMachine'),
            displayPath: workspace.displayPath,
        };
    }));
    const readOnly = props.row.session.accessLevel === 'view';
    const canApprove = !readOnly && props.row.session.canApprovePermissions !== false;
    const machineId = props.row.session.metadata?.machineId;
    const activeTarget = props.row.session.active && props.row.session.archivedAt == null
        && props.row.session.metadata?.supervisionSessionV1 !== true;
    const machineIssue = storage(state => {
        if (!props.presented || !activeTarget) return null;
        if (state.socketStatus !== 'connected') return 'remoteAccess.connection';
        if (!machineId) return null;
        const host = state.machines[machineId];
        if (host?.managedAccessStatus === 'pending') return 'remoteAccess.pending';
        if (host?.active === false) return 'remoteAccess.offline';
        if (host?.managed && host.id !== state.settings.supervisionSettingsV1.machineId) return 'supervision.selectHost';
        return null;
    });
    const supervision = useSessionSupervision({ sessionId: props.row.sessionId, supervisorRuntimeId: props.grantRuntime?.runtimeId,
        enabled: props.presented && activeTarget && canApprove && (!machineIssue || machineIssue === 'supervision.selectHost') });
    const wrongHost = machineIssue === 'supervision.selectHost' && !supervision.state?.enabled;
    const browserAvailable = storage(state => browserEnabled && props.presented && !!machineId && browserAccessIssue({
        scope: props.scope, activeScope: props.scope, presented: props.presented, sessionId: props.row.sessionId,
        machineId, machine: state.machines[machineId], session: state.sessions[props.row.sessionId], ready: false,
    }) === null);
    const { messages, isLoaded } = useSessionMessages(props.row.sessionId, { enabled: props.presented });
    const [loadError, setLoadError] = React.useState<string | null>(null);
    const latestText = React.useMemo(() => {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (message.kind === 'agent-text' && message.isThinking !== true) return message.text;
        }
        const metadata = props.row.session.metadata;
        if (metadata && 'summaryText' in metadata && typeof metadata.summaryText === 'string') return metadata.summaryText;
        if (metadata && 'summary' in metadata && metadata.summary && typeof metadata.summary === 'object'
            && 'text' in metadata.summary && typeof metadata.summary.text === 'string') return metadata.summary.text;
        return '';
    }, [messages, props.row.session.metadata]);

    React.useEffect(() => {
        if (!props.presented || !areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) return;
        let active = true;
        const release = registerSessionRealtimeTranscriptConsumer(props.row.sessionId, props.row.serverId);
        void (async () => {
            await sync.refreshSessionForSubmit(props.row.sessionId, { serverId: props.row.serverId });
            if (!active || !areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) return;
            await sync.refreshSessionMessages(props.row.sessionId);
            if (active && areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) setLoadError(null);
        })().catch((error: unknown) => {
            if (active) setLoadError(error instanceof Error ? error.message : t('sessionWorkbench.loadingDetails'));
        });
        return () => { active = false; release(); };
    }, [props.presented, props.row.serverId, props.row.sessionId, props.scope]);

    const handleFocusChange = React.useCallback((focused: boolean) => {
        props.onFocusChange(props.row.key, focused);
    }, [props.onFocusChange, props.row.key]);
    const open = React.useCallback(() => {
        navigateToSession(props.row.sessionId, { serverId: props.row.serverId });
    }, [navigateToSession, props.row.serverId, props.row.sessionId]);
    const resolveActions = React.useCallback((fresh: boolean) => {
        const snapshot = props.row.session;
        const session = fresh ? storage.getState().sessions[props.row.sessionId] : 'agentState' in snapshot ? snapshot : undefined;
        return resolveWorkbenchActions({
            scope: props.scope, activeScope: fresh ? getActiveServerAccountScope() : props.scope,
            presented: props.presented, session, sessionId: props.row.sessionId, machineId,
            machine: machineId ? storage.getState().machines[machineId] : undefined,
            ready: props.row.reviewReason === 'ready' && session?.latestReadyEventSeq === snapshot.latestReadyEventSeq
                && session?.latestTurnStatusObservedAt === snapshot.latestTurnStatusObservedAt && session?.seq === snapshot.seq,
        });
    }, [machineId, props.row, props.scope, props.presented]);
    const actions = React.useMemo(() => archiveEnabled ? resolveActions(false) : null,
        [archiveEnabled, resolveActions]);
    const openBrowser = React.useCallback(() => {
        if (!browserEnabled || !resolveActions(true)?.browser) {
            Modal.alert(t('common.error'), t('sessionWorkbench.scopeChanged'));
            return;
        }
        router.push(buildScopedSessionRouteHref({ sessionId: props.row.sessionId, serverId: props.scope.serverId, suffix: '/browser' }));
    }, [browserEnabled, props.row.sessionId, props.scope.serverId, resolveActions, router]);
    const reviewAndArchive = React.useCallback(() => {
        const target = resolveActions(true)?.archive;
        if (!archiveEnabled || !target) {
            Modal.alert(t('common.error'), t('sessionWorkbench.scopeChanged'));
            return;
        }
        void executeSessionAction({ actionId: SESSION_ACTION_ARCHIVE_ID, target }).catch((error: unknown) => {
            if (areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) {
                Modal.alert(t('common.error'), error instanceof Error ? error.message : t('sessionInfo.failedToArchiveSession'));
            }
        });
    }, [archiveEnabled, props.scope, resolveActions]);
    const setTakeover = React.useCallback(async (enabled: boolean | 'prepare') => {
        if (!props.presented || !canApprove || wrongHost || supervision.pending) return;
        if (enabled === 'prepare') {
            if (supervision.state?.isolation !== 'available' || !await Modal.confirm(t('supervision.prepareTakeover'),
                `${machineLabel} · ${getSessionName(props.row.session)}\n\n${t('supervision.prepareConfirm')}`)) return;
        } else if (supervision.state?.supported !== true) return;
        if (enabled === true) {
            if (!props.grantRuntime) {
                Modal.alert(t('common.error'), t('supervision.unavailable'));
                return;
            }
            if (!await Modal.confirm(t('sessionWorkbench.confirmSupervision'),
                `${machineLabel} · ${getSessionName(props.row.session)}\n${t('supervision.title')} · ${props.grantRuntime.sessionId}\n\n${t('supervision.targetRequirements')}`)) return;
        }
        const current = storage.getState().sessions[props.row.sessionId];
        if (!areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)
            || !current?.serverId || !areServerProfileIdentifiersEquivalent(current.serverId, props.scope.serverId)
            || !current.active || current.archivedAt != null || current.accessLevel === 'view' || current.canApprovePermissions === false
            || current.metadata?.supervisionSessionV1 === true || current.metadata?.machineId !== machineId) {
            Modal.alert(t('common.error'), t('sessionWorkbench.scopeChanged'));
            return;
        }
        void supervision.setEnabled(enabled, props.grantRuntime).catch((error: unknown) => {
            if (areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) {
                Modal.alert(t('common.error'), t(remoteRpcIssue(error) === 'denied' ? 'remoteAccess.denied'
                    : remoteRpcIssue(error) === 'missing' ? 'remoteAccess.machineCli' : 'supervision.unavailable'));
            }
        });
    }, [canApprove, wrongHost, machineId, machineLabel, props.grantRuntime, props.presented, props.row, props.scope, supervision.pending, supervision.setEnabled, supervision.state?.supported, supervision.state?.isolation]);
    const requests = React.useMemo(() => [...props.row.pendingPermissions, ...props.row.pendingUserActions], [props.row.pendingPermissions, props.row.pendingUserActions]);
    const metadata = 'agentState' in props.row.session ? props.row.session.metadata : null;
    const renderRequest = React.useCallback(({ item }: { item: SessionPendingRequest }) => <PermissionPromptCard
        request={item}
        sessionId={props.row.sessionId}
        metadata={metadata}
        location={null}
        canApprovePermissions={props.presented && canApprove}
        disabledReason={!props.presented ? 'inactive' : !canApprove ? 'notGranted' : undefined}
    />, [canApprove, metadata, props.presented, props.row.sessionId]);
    const requestKey = React.useCallback((request: SessionPendingRequest) => request.id, []);
    const processing = supervision.state?.supported && supervision.state.enabled
        && requests.some(request => supervision.state?.processingRequestIds.includes(request.id));
    const status = props.row.status;
    const issue = !activeTarget ? null : !canApprove ? 'remoteAccess.denied'
        : machineIssue && machineIssue !== 'supervision.selectHost' ? machineIssue
        : !supervision.featureEnabled ? 'remoteAccess.relay'
        : supervision.missingMethod ? 'supervision.sessionCli'
        : supervision.error ? (remoteRpcIssue(supervision.error) === 'denied' ? 'remoteAccess.denied' : 'supervision.unavailable')
        : wrongHost ? 'supervision.selectHost'
        : supervision.state?.supported !== false ? null
        : supervision.state.isolation === 'pending' ? 'supervision.isolationPending'
        : supervision.state.isolation === 'available' ? null
        : supervision.state.unavailableReason === 'working_directory_unavailable' ? 'supervision.projectRequired'
        : supervision.state.unavailableReason === 'untrusted_launch_settings' ? 'supervision.sessionCli'
        : props.row.session.metadata?.flavor === 'claude' ? 'supervision.sdkRequired' : 'supervision.unsupported';
    const prepare = !issue && activeTarget && props.presented && supervision.state?.isolation === 'available';

    const takeover = prepare ? (
        <WorkbenchPrepareButton testID={`workbench.prepare.${props.row.key}`} disabled={supervision.pending}
            onPress={() => { void setTakeover('prepare'); }}>
            {t('supervision.prepareTakeover')}
        </WorkbenchPrepareButton>
    ) : activeTarget && (issue || supervision.state) && issue !== 'supervision.isolationPending' ? (
        <View style={styles.takeover}>
            <Text style={styles.takeoverText}>{t(wrongHost || supervision.state?.supported !== true ? 'supervision.unavailable'
                : supervision.state.enabled ? 'supervision.takeover' : 'supervision.notTakenOver')}</Text>
            <Switch
                testID={`workbench.takeover.${props.row.key}`}
                value={supervision.state?.enabled === true}
                disabled={!props.presented || wrongHost || !canApprove || supervision.state?.supported !== true || supervision.pending}
                onValueChange={setTakeover}
                accessibilityLabel={t('supervision.title')}
            />
        </View>
    ) : null;

    return <View style={[styles.card, { height: props.height }]} testID={`workbench.card.${props.row.key}`}>
        <SessionWorkbenchCardHeader row={props.row} presented={props.presented} machineLabel={machineLabel}
            displayPath={displayPath} filterByLocation={props.filterByLocation} takeover={takeover}
            issue={issue} version={supervision.missingMethod ? metadata?.version : undefined} processing={!!processing} />
        <SessionListVirtualizedList
            style={styles.detail}
            contentContainerStyle={styles.detailContent}
            data={requests}
            renderItem={renderRequest}
            keyExtractor={requestKey}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={<View style={styles.detailContent}>
                {props.row.decision && <WorkbenchDecision decision={props.row.decision} current={props.row.advice === true}
                    editable={props.presented && !readOnly && (props.row.decision.action === 'workbench.inspect' || supervision.state?.enabled === true)}
                    ignore={props.ignore} draft={draft} />}
                <Text style={styles.label}>{t('sessionWorkbench.latestResult')}</Text>
                <Text style={styles.result}>{latestText || (isLoaded ? getSessionSubtitle(props.row.session) : t('sessionWorkbench.loadingDetails'))}</Text>
                {loadError ? <Text style={styles.status}>{loadError}</Text> : null}
                {status === 'ready' ? <Text style={styles.label}>{t('sessionWorkbench.reviewHint')}</Text> : null}
                {archiveEnabled && actions?.archive && isLoaded && latestText && !loadError ? <Pressable
                    testID="workbench.review-archive" accessibilityRole="button" style={styles.action} onPress={reviewAndArchive}>
                    <Text style={styles.link}>{t('sessionWorkbench.reviewArchive')}</Text>
                </Pressable> : null}
            </View>}
        />
        <View testID="workbench.footer" style={styles.footer}>
            {readOnly ? <Text style={styles.label}>{t('session.sharing.permissionApprovalsDisabledReadOnly')}</Text> : null}
            <View style={styles.footerLine}>
                <View style={styles.composer}>
                    <SessionWorkbenchComposer draft={draft} sessionId={props.row.sessionId} scope={props.scope}
                        presented={props.presented} readOnly={readOnly} onFocusChange={handleFocusChange} />
                </View>
                <PressableSurface testID="workbench.full-chat" onPress={open} style={styles.shortcut} focusRingRadius={10}
                    accessibilityLabel={t('sessionWorkbench.fullChat')} webTooltip={t('sessionWorkbench.fullChat')} tooltipPlacement="top">
                    <Icon name="chat-circle-dots" size={20} color={theme.colors.text.link} />
                </PressableSurface>
                {browserAvailable ? (
                    <PressableSurface testID="workbench.open-browser" onPress={openBrowser} style={styles.shortcut} focusRingRadius={10}
                        accessibilityLabel={t('sessionWorkbench.browser')} webTooltip={t('sessionWorkbench.browser')} tooltipPlacement="top">
                        <Icon name="globe" size={20} color={theme.colors.text.link} />
                    </PressableSurface>
                ) : null}
            </View>
        </View>
    </View>;
});
