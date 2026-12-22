import * as React from 'react';
import { Keyboard, Platform, Pressable, ScrollView, View, type LayoutChangeEvent } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { HeaderBackButton } from '@/components/navigation/Header';
import { SessionListVirtualizedList } from '@/components/ui/lists/flashListCompat/SessionListVirtualizedList';
import { useViewableItemIndices } from '@/components/ui/scroll/useViewableItemIndices';
import { Text } from '@/components/ui/text/Text';
import { useInboxSessionState } from '@/hooks/inbox/useInboxSessionState';
import { useNavigateToSession } from '@/hooks/session/useNavigateToSession';
import { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { useActiveServerAccountScope } from '@/sync/domains/state/storage';
import { buildSessionWorkbenchViewData, holdSessionWorkbenchOrderWhileFocused, selectWorkbenchRows, WORKBENCH_FILTERS, type WorkbenchFilter, type SessionWorkbenchDisplayItem } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { safeRouterBack } from '@/utils/navigation/safeRouterBack';

import { WorkbenchBatchControls, WorkbenchTakeoverProvider } from './WorkbenchTakeover';
import { WorkbenchInspection } from './WorkbenchInspection';
import type { WorkbenchProject } from '@/sync/domains/session/listing/workbenchProjects';
import { WorkbenchProjects } from './WorkbenchProjects';
import { WorkbenchSupervisorVoice } from './WorkbenchSupervisorVoice';
import { WorkbenchDispatch } from './WorkbenchDispatch';
import { SessionWorkbenchCard } from './SessionWorkbenchCard';

const styles = StyleSheet.create((theme) => ({
    container: { flex: 1, backgroundColor: theme.colors.background.canvas },
    toolbar: { paddingHorizontal: 16, paddingTop: 12, gap: 8, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border.default, backgroundColor: theme.colors.surface.base },
    filters: { flexGrow: 0, flexShrink: 0, backgroundColor: theme.colors.surface.base },
    filtersContent: { alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 8 },
    heading: { flex: 1, minWidth: 180, gap: 6 },
    title: { fontWeight: '600', color: theme.colors.text.primary },
    subtitle: { color: theme.colors.text.secondary },
    controls: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    control: { minHeight: 44, minWidth: 44, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border.default },
    selected: { backgroundColor: theme.colors.state.active.background, borderColor: theme.colors.state.active.border },
    link: { color: theme.colors.text.link },
    list: { flex: 1 },
    listContent: { padding: 12, paddingBottom: 32 },
    cell: { padding: 8 },
    empty: { padding: 24, alignItems: 'center' },
    error: { padding: 16, color: theme.colors.state.danger.onTint },
}));

// Visibility enables the composer. A delayed report for the previous filter must not clear the new viewport.
const VIEWABILITY = Object.freeze({ itemVisiblePercentThreshold: 0, minimumViewTime: 0 });
const COLUMN_OPTIONS = [1, 2, 3] as const;

function SessionWorkbenchContent(props: Readonly<{ scope: ServerAccountScope }>) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const state = useInboxSessionState();
    const supervisionRuntime = useSupervisionRuntime({ details: true });
    const navigateToSession = useNavigateToSession();
    const supervisorId = supervisionRuntime.state?.sessionId;
    const runtimeId = supervisionRuntime.state?.runtimeId;
    const grantRuntime = React.useMemo(() => supervisionRuntime.status === 'running' && supervisorId && runtimeId
        ? { sessionId: supervisorId, runtimeId } : undefined, [supervisionRuntime.status, supervisorId, runtimeId]);
    const [ignored, setIgnored] = React.useState<ReadonlySet<string>>(() => new Set());
    const ignore = React.useCallback((id: string) => setIgnored(previous => new Set(previous).add(id)), []);
    const runtimeLabel = t(supervisionRuntime.statusKey);
    const [width, setWidth] = React.useState(0);
    const [preferredColumns, setPreferredColumns] = React.useState<1 | 2 | 3>(3);
    // The list reports changes to visible indices, not replacements at the same index after filtering.
    const { viewableIndices, onViewableItemsChanged } = useViewableItemIndices({ enabled: true, debounceMs: 0 });
    const [focusedKey, setFocusedKey] = React.useState<string | null>(null);
    const [loadError, setLoadError] = React.useState<string | null>(null);
    const wide = Platform.OS === 'web' && width >= 900;
    const columns = wide ? preferredColumns : 1;
    const rows = React.useMemo(() => buildSessionWorkbenchViewData({ state, serverId: props.scope.serverId,
        runtime: supervisionRuntime.state, ignored, includeHistory: true }), [props.scope.serverId, state, supervisionRuntime.state, ignored]);
    const [projects, setProjects] = React.useState(false);
    const [filter, setFilter] = React.useState<WorkbenchFilter>('all');
    const [location, setLocation] = React.useState<{ kind: 'project' | 'machine'; key: string; label: string } | null>(null);
    // Keep a resumed card reachable until the next filter choice, without inflating the count.
    const [resuming, setResuming] = React.useState<ReadonlySet<string>>();
    const onResume = React.useCallback((key: string) => setResuming(keys => new Set(keys).add(key)), []);
    const filterByLocation = React.useCallback((kind: 'project' | 'machine', key: string, label: string) => {
        Keyboard.dismiss();
        setResuming(undefined);
        setLocation({ kind, key, label });
    }, []);
    const openProject = React.useCallback((project: WorkbenchProject, history: boolean) => {
        setFilter(history ? 'history' : 'all');
        filterByLocation('project', project.projectKey, project.path);
        setProjects(false);
    }, [filterByLocation]);
    const selection = React.useMemo(() => selectWorkbenchRows(rows, filter, location?.kind === 'project' ? location.key : null,
        focusedKey, resuming, location?.kind === 'machine' ? location.key : undefined), [rows, filter, location, focusedKey, resuming]);
    const previousRows = React.useRef<readonly SessionWorkbenchDisplayItem[]>([]);
    const displayedRows = React.useMemo(
        () => holdSessionWorkbenchOrderWhileFocused(selection.rows, previousRows.current, focusedKey),
        [focusedKey, selection.rows],
    );
    React.useLayoutEffect(() => { previousRows.current = displayedRows; }, [displayedRows]);

    React.useEffect(() => {
        let active = true;
        void sync.refreshSessions().catch((error: unknown) => {
            if (active) setLoadError(error instanceof Error ? error.message : t('sessionWorkbench.loadingDetails'));
        });
        return () => { active = false; };
    }, [props.scope]);

    const onLayout = React.useCallback((event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width), []);
    const onFocusChange = React.useCallback((key: string, focused: boolean) => {
        setFocusedKey((current) => focused ? key : current === key ? null : current);
    }, []);
    const cellWidth = width > 0 ? Math.max(0, (width - 24) / columns) : undefined;
    const cardHeight = Platform.OS === 'web' ? 666 : 620;
    const renderItem = React.useCallback(({ item, index }: { item: SessionWorkbenchDisplayItem; index: number }) => <View style={[styles.cell, { width: cellWidth }]}>
        {'sessionId' in item
            ? <SessionWorkbenchCard key={item.key} row={item} grantRuntime={grantRuntime} ignore={ignore} scope={props.scope} height={cardHeight} presented={viewableIndices.includes(index)} onFocusChange={onFocusChange} filterByLocation={filterByLocation} />
            : <View testID={`workbench.placeholder.${item.key}`} style={{ height: cardHeight }} pointerEvents="none" importantForAccessibility="no-hide-descendants" />}
    </View>, [cardHeight, cellWidth, filterByLocation, grantRuntime, ignore, onFocusChange, props.scope, viewableIndices]);
    const keyExtractor = React.useCallback((row: SessionWorkbenchDisplayItem) => row.key, []);
    const getItemType = React.useCallback((row: SessionWorkbenchDisplayItem) => 'sessionId' in row ? 'session' : 'layout-placeholder', []);
    const loadMore = React.useCallback(() => {
        void sync.fetchMoreSessions().catch((error: unknown) => setLoadError(error instanceof Error ? error.message : t('sessionWorkbench.loadingDetails')));
    }, []);
    const openSettings = React.useCallback(() => router.push('/settings/supervision'), [router]);
    // FlashList memoizes a retained item's children without its index. After filtering,
    // the same visible indices can refer to different cards, so refresh their presentation.
    const extraData = React.useMemo(() => ({ displayedRows, viewableIndices, cellWidth, grantRuntime, scope: props.scope }),
        [displayedRows, cellWidth, grantRuntime, props.scope, viewableIndices]);

    const labels = {
        all: t('common.all'), pending: t('sessionWorkbench.needsYou'), working: t('sessionWorkbench.working'),
        ready: t('sessionWorkbench.ready'), failed: t('sessionWorkbench.failed'), history: t('common.history'),
        human: t('sessionWorkbench.human'), advice: t('sessionWorkbench.advice'),
        supervised: t('supervision.takeover'), executed: t('supervision.executed'),
    };
    const filtered = filter !== 'all' || location !== null;
    return <WorkbenchTakeoverProvider scope={props.scope} rows={selection.rows} onResume={onResume}>
    <View style={styles.container} onLayout={onLayout} testID="session-workbench">
        <View style={styles.toolbar}>
            {!wide ? <HeaderBackButton testID="workbench.back" tintColor={theme.colors.text.primary}
                onPress={() => safeRouterBack({ router, fallbackHref: '/' })} /> : null}
            <View style={styles.heading}>
                <Text style={styles.title}>{t('sessionWorkbench.title')}</Text>
                <Text style={styles.subtitle}>{t('sessionWorkbench.subtitle')}</Text>
            </View>
            <Text testID="workbench.supervision-status" style={{ flexShrink: 1, color: supervisionRuntime.status === 'running'
                ? theme.colors.state.success.onTint : supervisionRuntime.status === 'failed'
                    ? theme.colors.state.danger.onTint : theme.colors.text.secondary }}>
                {t('supervision.title')} · {supervisionRuntime.failureHintKey ? `${runtimeLabel} · ${t(supervisionRuntime.failureHintKey)}` : runtimeLabel}
            </Text>
            <Pressable style={styles.control} onPress={openSettings} accessibilityRole="button"><Text style={styles.link}>{t('sessionWorkbench.supervisionSettings')}</Text></Pressable>
            {wide && !projects ? <View style={styles.controls}>
                <Text style={styles.subtitle}>{t('sessionWorkbench.columns')}</Text>
                {COLUMN_OPTIONS.map((count) => <Pressable
                    key={count}
                    testID={`workbench.columns.${count}`}
                    style={[styles.control, columns === count ? styles.selected : null]}
                    onPress={() => { if (!focusedKey) setPreferredColumns(count); }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: columns === count, disabled: focusedKey !== null }}
                    disabled={focusedKey !== null}
                ><Text style={{ color: columns === count ? theme.colors.state.active.onTint : theme.colors.text.secondary }}>{count}</Text></Pressable>)}
            </View> : null}
        </View>
        <ScrollView horizontal style={styles.filters} contentContainerStyle={styles.filtersContent} keyboardShouldPersistTaps="handled">
            <Pressable testID="workbench.projects" accessibilityRole="button" style={[styles.control, projects && styles.selected]}
                onPress={() => { Keyboard.dismiss(); setFocusedKey(null); setProjects(value => !value); }}>
                <Text style={styles.link}>{t(projects ? 'sessionWorkbench.projects.sessions' : 'sessionWorkbench.projects.title')}</Text>
            </Pressable>
            <WorkbenchSupervisorVoice runtime={supervisionRuntime} scope={props.scope} />
            {!projects && <>
                <WorkbenchDispatch scope={props.scope} rows={selection.matches} runtime={supervisionRuntime} />
                <WorkbenchInspection runtime={supervisionRuntime} rows={selection.matches} />
                <WorkbenchBatchControls />
            </>}
            {supervisorId && supervisionRuntime.status === 'running' && <Pressable testID="workbench.supervision-chat"
                style={styles.control} accessibilityRole="button" onPress={() => navigateToSession(supervisorId, { serverId: props.scope.serverId })}>
                <Text style={styles.link}>{t('supervision.openChat')}</Text>
            </Pressable>}
            <Pressable style={styles.control} accessibilityRole="button" onPress={() => void supervisionRuntime.refresh()}>
                <Text style={styles.link}>{t('supervision.refresh')}</Text>
            </Pressable>
        </ScrollView>
        {projects ? <WorkbenchProjects rows={rows} scope={props.scope} supervisorId={supervisorId} open={openProject} /> : <>
        <ScrollView horizontal style={styles.filters} contentContainerStyle={styles.filtersContent} keyboardShouldPersistTaps="handled">
            {location ? <Pressable testID={`workbench.clear-${location.kind}`} style={styles.control} accessibilityRole="button"
                accessibilityLabel={`${t('common.clearSearch')}: ${location.label}`} onPress={() => { setResuming(undefined); setLocation(null); }}>
                <Text style={styles.link}>{location.label} ×</Text>
            </Pressable> : null}
            {WORKBENCH_FILTERS.map((key) => <Pressable key={key} testID={`workbench.filter.${key}`}
                style={[styles.control, filter === key && styles.selected]} onPress={() => { Keyboard.dismiss(); setResuming(undefined); setFilter(key); }}
                accessibilityRole="button" accessibilityState={{ selected: filter === key }}>
                <Text style={{ color: filter === key ? theme.colors.state.active.onTint : theme.colors.text.secondary }}>{labels[key]} {selection.counts[key]}</Text>
            </Pressable>)}
        </ScrollView>
        {loadError ? <Text style={styles.error}>{loadError}</Text> : null}
        <SessionListVirtualizedList
            key={columns}
            testID="workbench.sessions"
            style={styles.list}
            contentContainerStyle={styles.listContent}
            data={displayedRows}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            getItemType={getItemType}
            numColumns={columns}
            extraData={extraData}
            estimatedItemSize={cardHeight + 16}
            keyboardShouldPersistTaps="handled"
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={VIEWABILITY}
            onEndReached={loadMore}
            ListEmptyComponent={<View style={styles.empty}><Text testID={filtered ? 'workbench.filtered-empty' : undefined} style={styles.subtitle}>{filtered ? t('common.noMatches') : t('sessionWorkbench.empty')}</Text></View>}
        />
        </>}
    </View>
    </WorkbenchTakeoverProvider>;
}

export function SessionWorkbenchScreen() {
    const scope = useActiveServerAccountScope();
    const focused = useIsFocused();
    // Remount the account-scoped surface on an actual account change so drafts, session ids and
    // pending callbacks from one account are never adopted into another account's workbench.
    if (!scope || !focused) return <View style={styles.container} />;
    return <SessionWorkbenchContent key={`${scope.serverId}:${scope.accountId}`} scope={scope} />;
}
