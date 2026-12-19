import React from 'react';
import { Pressable, View, Platform } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '@/components/ui/text/Text';
import { layout } from '@/components/ui/layout/layout';
import { Typography } from '@/constants/Typography';
import { Avatar } from '@/components/ui/avatar/Avatar';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useNavigateToSession } from '@/hooks/session/useNavigateToSession';
import { useAllSessions, useMachineDisplayByServerId, useProfile, useSessionListViewDataByServerId, useSessionOrganizationPinnedSessionKeys, useSetting } from '@/sync/domains/state/storage';
import { buildArchivedSessionListViewData, getSessionHistoryTimestamp, resolveArchivedScreenSessions,
    type ArchivedScreenSession, type ArchivedSessionListRow } from '@/sync/domains/session/listing/archivedSessionListViewData';
import { CollapsibleSectionHeader } from '@/components/sessions/shell/CollapsibleSectionHeader';
import { SessionListVirtualizedList } from '@/components/ui/lists/flashListCompat/SessionListVirtualizedList';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { getSessionAvatarId, getSessionName, getSessionStatus, getSessionSubtitle } from '@/utils/sessions/sessionUtils';
import { executeSessionAction } from '@/components/sessions/actions/sessionActionExecution';
import { createSessionActionTarget } from '@/components/sessions/actions/sessionActionContext';
import { listVisibleSessionActionIds } from '@/components/sessions/actions/sessionActionAvailability';
import type { SessionActionTarget } from '@/components/sessions/actions/sessionActionTypes';
import { resolveSessionArchiveServerId } from '@/sync/domains/session/listing/sessionArchiveState';
import { nowServerMs } from '@/sync/runtime/time';
import { SESSION_ACTION_DELETE_ID, SESSION_ACTION_UNARCHIVE_ID } from '@/components/sessions/actions/sessionActionIds';
import { fireAndForget } from '@/utils/system/fireAndForget';
import { sync } from '@/sync/sync';
import { Icon } from '@/components/ui/icons/Icon';
import { useIsFocused } from '@react-navigation/native';
import { useSessionListPaneSourceScopeKey } from '@/components/sessions/shell/surface/sessionListPaneRetention';
import { useSessionNavigationCursorPublisher } from '@/sync/domains/session/navigation/useSessionNavigationCursorPublisher';
import type { SessionListLikeItem } from '@/sync/domains/session/navigation/sessionNavigationOrder';

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'stretch',
        backgroundColor: theme.colors.background.canvas,
    },
    contentContainer: {
        flex: 1,
        maxWidth: layout.maxWidth,
    },
    list: {
        flex: 1,
    },
    headerSection: {
        backgroundColor: theme.colors.background.canvas,
        paddingHorizontal: 24,
        paddingTop: 20,
        paddingBottom: 8,
    },
    machineHeader: { minHeight: 48 },
    directoryHeader: { minHeight: 48, paddingLeft: 40 },
    headerText: {
        fontSize: 16,
        fontWeight: '600',
        color: theme.colors.text.secondary,
        letterSpacing: 0.1,
        ...Typography.default('semiBold'),
    },
    sectionDescription: {
        marginTop: 6,
        fontSize: 13,
        color: theme.colors.text.secondary,
        ...Typography.default(),
    },
    sessionCard: {
        backgroundColor: theme.colors.surface.base,
        marginHorizontal: 16,
        marginBottom: 1,
        paddingVertical: 16,
        paddingHorizontal: 16,
        flexDirection: 'row',
        alignItems: 'center',
    },
    sessionCardFirst: {
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
    },
    sessionCardLast: {
        borderBottomLeftRadius: 12,
        borderBottomRightRadius: 12,
        marginBottom: 12,
    },
    sessionCardSingle: {
        borderRadius: 12,
        marginBottom: 12,
    },
    sessionContent: {
        flex: 1,
        marginLeft: 16,
    },
    sessionTitle: {
        fontSize: 15,
        fontWeight: '500',
        color: theme.colors.text.primary,
        marginBottom: 2,
        ...Typography.default('semiBold'),
    },
    sessionSubtitle: {
        fontSize: 13,
        color: theme.colors.text.secondary,
        ...Typography.default(),
    },
    retryButton: {
        minHeight: 48,
        justifyContent: 'center',
        alignSelf: 'flex-start',
        paddingHorizontal: 12,
    },
    actionButton: {
        width: 48,
        height: 48,
        borderRadius: 999,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 32,
    },
    emptyText: {
        fontSize: 16,
        color: theme.colors.text.secondary,
        textAlign: 'center',
        ...Typography.default(),
    },
}));

function normalizeServerId(serverIdRaw: unknown): string | null {
    const serverId = typeof serverIdRaw === 'string' ? serverIdRaw.trim() : '';
    return serverId || null;
}

export default function ArchivedSessionsScreen() {
    const safeArea = useSafeAreaInsets();
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const isFocused = useIsFocused();
    const sourceScopeKey = useSessionListPaneSourceScopeKey();
    const allSessions = useAllSessions();
    const sessionListViewDataByServerId = useSessionListViewDataByServerId();
    const hideInactiveSessions = useSetting('hideInactiveSessions') === true;
    const pinnedSessionKeys = useSessionOrganizationPinnedSessionKeys();
    const profile = useProfile();
    const currentUserId = typeof profile?.id === 'string' ? profile.id : null;

    const machinesByServerId = useMachineDisplayByServerId();
    const [collapsedKeys, setCollapsedKeys] = React.useState<ReadonlySet<string>>(() => new Set());
    const [loadError, setLoadError] = React.useState<string | null>(null);
    const refreshArchivedSessions = React.useCallback(async () => {
        try {
            await sync.fetchArchivedSessions();
            setLoadError(null);
        } catch (error) {
            setLoadError(error instanceof Error ? error.message : t('common.error'));
        }
    }, []);
    React.useEffect(() => {
        if (isFocused) void refreshArchivedSessions();
    }, [isFocused, refreshArchivedSessions]);

    const handleLoadMoreSessions = React.useCallback(async () => {
        try {
            const requests = [sync.fetchMoreArchivedSessions()];
            if (hideInactiveSessions) requests.push(sync.fetchMoreSessions());
            await Promise.all(requests);
            setLoadError(null);
        } catch (error) {
            setLoadError(error instanceof Error ? error.message : t('common.error'));
        }
    }, [hideInactiveSessions]);
    const toggleCollapsed = React.useCallback((key: string) => {
        setCollapsedKeys((previous) => {
            const next = new Set(previous);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    const { archivedSessions, hiddenInactiveSessions } = React.useMemo(() => resolveArchivedScreenSessions({
        listsByServerId: sessionListViewDataByServerId,
        fullSessions: allSessions,
        hideInactiveSessions,
        pinnedSessionKeys: new Set(pinnedSessionKeys),
    }), [sessionListViewDataByServerId, allSessions, hideInactiveSessions, pinnedSessionKeys]);

    const rows = React.useMemo<ArchivedSessionListRow[]>(() => {
        const next: ArchivedSessionListRow[] = [];
        const grouping = { machinesByServerId, collapsedKeys,
            unknownMachineTitle: t('machine.unknownMachine'), unknownPathTitle: t('machine.unknownPath') };
        if (hiddenInactiveSessions.length > 0) {
            next.push({ type: 'section', key: 'hidden_inactive', title: t('settingsFeatures.hiddenInactiveSessionsSectionTitle') });
            next.push(...buildArchivedSessionListViewData({ ...grouping, section: 'inactive', sessions: hiddenInactiveSessions }));
        }
        if (archivedSessions.length > 0) {
            next.push({ type: 'section', key: 'archived', title: t('sessionInfo.archivedSessions') });
            next.push(...buildArchivedSessionListViewData({ ...grouping, section: 'archive', sessions: archivedSessions }));
        }
        return next;
    }, [archivedSessions, hiddenInactiveSessions, machinesByServerId, collapsedKeys]);

    // Only visible leaves navigate; folded groups and hidden-inactive rows use this screen's order.
    const sessionNavigationItems = React.useMemo<SessionListLikeItem[]>(
        () => rows.flatMap((row) => row.type === 'session' ? [{ type: 'session',
            serverId: normalizeServerId(row.session.serverId) ?? undefined, session: { id: row.session.id } }] : []),
        [rows],
    );
    useSessionNavigationCursorPublisher({
        active: isFocused,
        origin: 'archived',
        sourceScopeKey,
        storageKind: 'all',
        items: sessionNavigationItems,
    });

    const handleUnarchive = React.useCallback((session: ArchivedScreenSession) => {
        const serverId = typeof session.serverId === 'string' && session.serverId.trim()
            ? session.serverId.trim()
            : null;

        fireAndForget(executeSessionAction({
            actionId: SESSION_ACTION_UNARCHIVE_ID,
            target: createSessionActionTarget({ session, serverId, isConnected: true }),
        }).then(async (result) => {
            if (result !== false && areServerProfileIdentifiersEquivalent(
                resolveSessionArchiveServerId(serverId), getActiveServerSnapshot().serverId,
            )) await refreshArchivedSessions();
        }), {
            tag: 'ArchivedSessions.unarchive',
            onError: (error) => Modal.alert(t('common.error'), error instanceof Error ? error.message : t('sessionInfo.failedToUnarchiveSession')),
        });
    }, [refreshArchivedSessions]);

    const handleDelete = React.useCallback((target: SessionActionTarget) => {
        fireAndForget(executeSessionAction({
                actionId: SESSION_ACTION_DELETE_ID,
                target,
            }).then(async (result) => {
                if (result !== false && areServerProfileIdentifiersEquivalent(
                    resolveSessionArchiveServerId(target.serverId), getActiveServerSnapshot().serverId,
                )) await refreshArchivedSessions();
            }), {
                tag: 'ArchivedSessions.delete',
                onError: (error) => Modal.alert(t('common.error'), error instanceof Error ? error.message : t('sessionInfo.failedToDeleteSession')),
            });
    }, [refreshArchivedSessions]);

    const renderItem = React.useCallback(
        ({ item: row }: { item: ArchivedSessionListRow }) => {
            if (row.type === 'section') return <View style={styles.headerSection}>
                <Text style={styles.headerText}>{row.title}</Text>
            </View>;
            if (row.type !== 'session') return <CollapsibleSectionHeader title={row.title}
                collapsed={row.collapsed} onPress={() => toggleCollapsed(row.key)} headerTestId={row.key}
                headerKind={row.type === 'machine' ? 'sessions' : 'project'} preserveTitleCase
                style={row.type === 'machine' ? styles.machineHeader : styles.directoryHeader}
            />;
            const item = row.session;
            const sessionName = getSessionName(item);
            const timestamp = getSessionHistoryTimestamp(item, row.archived);
            const dateTime = timestamp === null ? null : new Date(timestamp).toLocaleString();
            const sessionSubtitle = row.archived
                ? dateTime ?? getSessionSubtitle(item)
                : t('status.lastSeen', { time: dateTime ?? t('status.unknown') });
            const avatarId = getSessionAvatarId(item);

            const { isFirst, isLast, isSingle } = row;
            const actionTarget = row.archived
                ? createSessionActionTarget({
                    session: item,
                    serverId: resolveSessionArchiveServerId(normalizeServerId(item.serverId)),
                    currentUserId,
                    isConnected: getSessionStatus(item, nowServerMs()).isConnected,
                })
                : null;
            const actionIds = actionTarget ? listVisibleSessionActionIds({ target: actionTarget, surface: 'rowMenu' }) : [];
            const canShowUnarchive = actionIds.includes(SESSION_ACTION_UNARCHIVE_ID);

            return (
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={sessionName}
                    testID={`archived-session:${row.key}`}
                    style={[
                        styles.sessionCard,
                        isSingle ? styles.sessionCardSingle : isFirst ? styles.sessionCardFirst : isLast ? styles.sessionCardLast : null,
                    ]}
                    onPress={() => navigateToSession(
                        item.id,
                        typeof item.serverId === 'string' && item.serverId.trim()
                            ? { serverId: item.serverId.trim() }
                            : undefined,
                    )}
                >
                    <Avatar id={avatarId} size={48} />
                    <View style={styles.sessionContent}>
                        <Text style={styles.sessionTitle} numberOfLines={1}>
                            {sessionName}
                        </Text>
                        <Text style={styles.sessionSubtitle} numberOfLines={1}>
                            {sessionSubtitle}
                        </Text>
                    </View>
                    {canShowUnarchive ? (
                        <Pressable
                            style={styles.actionButton}
                            onPress={() => handleUnarchive(item)}
                            accessibilityRole="button"
                            accessibilityLabel={t('sessionInfo.unarchiveSession')}
                        >
                            <Icon name="arrow-arc-left" size={16} color={theme.colors.text.secondary} />
                        </Pressable>
                    ) : null}
                    {actionTarget && actionIds.includes(SESSION_ACTION_DELETE_ID) ? (
                        <Pressable
                            style={styles.actionButton}
                            onPress={() => handleDelete(actionTarget)}
                            accessibilityRole="button"
                            accessibilityLabel={t('sessionInfo.deleteSession')}
                        >
                            <Icon name="trash" size={16} color={theme.colors.state.danger.foreground} />
                        </Pressable>
                    ) : null}
                </Pressable>
            );
        },
        [currentUserId, handleDelete, handleUnarchive, navigateToSession, toggleCollapsed, theme.colors.state.danger.foreground, theme.colors.text.secondary],
    );

    const stopScrollEventPropagationOnWeb = React.useCallback((event: { stopPropagation?: () => void }) => {
        if (Platform.OS === 'web') event.stopPropagation?.();
    }, []);
    const contentContainerStyle = React.useMemo(() => ({ paddingBottom: safeArea.bottom + 64, maxWidth: layout.maxWidth }), [safeArea.bottom]);
    const keyExtractor = React.useCallback((row: ArchivedSessionListRow) => row.key, []);
    const getItemType = React.useCallback((row: ArchivedSessionListRow) => row.type, []);
    const webScrollProps = React.useMemo(() => Platform.OS === 'web'
        ? { onWheel: stopScrollEventPropagationOnWeb, onTouchMove: stopScrollEventPropagationOnWeb } : undefined,
    [stopScrollEventPropagationOnWeb]);

    return (
        <View style={styles.container}>
            <View style={styles.contentContainer}>
                {loadError ? <View style={styles.headerSection}>
                    <Text accessibilityRole="alert" style={styles.sectionDescription}>{loadError}</Text>
                    <Pressable accessibilityRole="button" accessibilityLabel={t('common.retry')}
                        style={styles.retryButton} onPress={refreshArchivedSessions}>
                        <Text style={styles.headerText}>{t('common.retry')}</Text>
                    </Pressable>
                </View> : null}
                {rows.length === 0 ? (
                    <View style={styles.emptyContainer}>
                        <Text style={styles.emptyText}>{t('sessionHistory.empty')}</Text>
                    </View>
                ) : (
                    <SessionListVirtualizedList
                        style={styles.list}
                        data={rows}
                        renderItem={renderItem}
                        keyExtractor={keyExtractor}
                        getItemType={getItemType}
                        onEndReached={handleLoadMoreSessions}
                        onEndReachedThreshold={0.4}
                        overrideProps={webScrollProps}
                        contentContainerStyle={contentContainerStyle}
                    />
                )}
            </View>
        </View>
    );
}
