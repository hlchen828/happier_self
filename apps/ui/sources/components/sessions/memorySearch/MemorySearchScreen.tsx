import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useRouter } from 'expo-router';
import {
    MemoryNativeAgentIdSchema, MemorySourceKindSchema,
    type MemoryNativeSearchHitV1, type MemorySearchHitV1, type MemorySearchResultV1,
    type MemorySourceFilterV1, type MemoryStatusV1,
} from '@happier-dev/protocol';
import { useNavigateToSession } from '@/hooks/session/useNavigateToSession';
import { getCurrentAuth, useAuth } from '@/auth/context/AuthContext';
import { storage, useAllMachines } from '@/sync/domains/state/storage';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { useMemoryAccountConsent } from '@/hooks/server/useMemoryAccountConsent';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { fetchDaemonMemoryStatus } from '@/sync/domains/memory/fetchDaemonMemoryStatus';
import { getDaemonMemoryStatusStateTranslationKey } from '@/sync/domains/memory/getDaemonMemoryStatusStateTranslationKey';
import { presentDaemonMemoryStatus } from '@/sync/domains/memory/presentDaemonMemoryStatus';
import { getDaemonMemoryNativeWindow, searchDaemonMemory } from '@/sync/domains/memory/searchDaemonMemory';
import { DropdownMenu } from '@/components/ui/forms/dropdown/DropdownMenu';
import { FlashList } from '@/components/ui/lists/flashListCompat/FlashListCompat';
import { layout } from '@/components/ui/layout/layout';
import { Text, TextInput } from '@/components/ui/text/Text';
import { isMachineOnline } from '@/utils/sessions/machineUtils';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';

const BODY_TEXT_STYLE = {
    ...Typography.body(),
    fontSize: Typography.rowTitle().fontSize,
    lineHeight: Typography.rowTitle().lineHeight,
};

// Registered text styles keep web font scaling in the canonical Unistyles CSS path.
const styles = StyleSheet.create((theme) => ({
    text: { ...BODY_TEXT_STYLE, color: theme.colors.text.primary },
    secondaryText: { ...BODY_TEXT_STYLE, color: theme.colors.text.secondary },
}));

const EMPTY_ROWS: readonly ResultRow[] = [];
type MachineResult = Readonly<{ machineId: string; state: 'idle' | 'pending' | 'offline' | 'failed' | 'ready'; status?: MemoryStatusV1 | null; result?: MemorySearchResultV1 }>;
type ResultRow =
    | Readonly<{ id: string; type: 'machine'; value: MachineResult; title: string }>
    | Readonly<{ id: string; type: 'conversation'; machineId: string; hit: MemorySearchHitV1 }>
    | Readonly<{ id: string; type: 'native'; machineId: string; hit: MemoryNativeSearchHitV1 }>
    | Readonly<{ id: string; type: 'coverage'; rootId: string; state: 'pending' | 'ready' | 'unreadable' | 'unsupported' | 'invalid'; count: number }>;

/** Keep keystrokes local to the form; machine/results subscriptions do not rerun while typing. */
const MemorySearchControls = React.memo(function MemorySearchControls(props: Readonly<{
    onSearch: (query: string, source: MemorySourceFilterV1) => void;
}>) {
    const { theme } = useUnistyles();
    const [query, setQuery] = React.useState('');
    const [project, setProject] = React.useState('');
    const [configRoot, setConfigRoot] = React.useState('');
    const [kind, setKind] = React.useState('');
    const [agent, setAgent] = React.useState('');
    const [open, setOpen] = React.useState<'kind' | 'agent' | null>(null);
    const submit = () => {
        const source: MemorySourceFilterV1 = {};
        const parsedKind = MemorySourceKindSchema.safeParse(kind);
        const parsedAgent = MemoryNativeAgentIdSchema.safeParse(agent);
        if (parsedKind.success) source.kinds = [parsedKind.data];
        if (parsedAgent.success) source.agentIds = [parsedAgent.data];
        if (project.trim()) source.projects = [project.trim()];
        if (configRoot.trim()) source.configRootIds = [configRoot.trim()];
        if (query.trim()) props.onSearch(query.trim(), source);
    };
    const inputStyle = { ...BODY_TEXT_STYLE, padding: 10, borderRadius: 10, backgroundColor: theme.colors.input.background, color: theme.colors.text.primary };
    return <View style={{ gap: 8 }}>
        <DropdownMenu open={open === 'kind'} onOpenChange={(value) => setOpen(value ? 'kind' : null)} selectedId={kind}
            items={[{ id: '', title: t('memorySearchSettings.distributed.allSources') }, ...MemorySourceKindSchema.options.map((id) => ({ id, title: t(id === 'conversation' ? 'memorySearchSettings.sources.conversation' : id === 'instruction' ? 'memorySearchSettings.sources.instruction' : 'memorySearchSettings.sources.nativeMemory') }))]}
            onSelect={(id) => { setKind(id); setOpen(null); }}
            itemTrigger={{ title: t('memorySearchSettings.sources.kind'), itemProps: { testID: 'memory-search-kind-trigger' } }} />
        <DropdownMenu open={open === 'agent'} onOpenChange={(value) => setOpen(value ? 'agent' : null)} selectedId={agent}
            items={[{ id: '', title: t('memorySearchSettings.distributed.allAgents') }, ...MemoryNativeAgentIdSchema.options.map((id) => ({ id, title: id === 'hermes' ? t('memorySearchSettings.sources.hermes') : t(id === 'claude' ? 'agentInput.agent.claude' : 'agentInput.agent.codex') }))]}
            onSelect={(id) => { setAgent(id); setOpen(null); }}
            itemTrigger={{ title: t('memorySearchSettings.sources.agent'), itemProps: { testID: 'memory-search-agent-trigger' } }} />
        <TextInput testID="memory-search-project" value={project} onChangeText={setProject} placeholder={t('memorySearchSettings.sources.project')} accessibilityLabel={t('memorySearchSettings.sources.project')} style={inputStyle} />
        <TextInput testID="memory-search-config-root" value={configRoot} onChangeText={setConfigRoot} placeholder={t('memorySearchSettings.sources.configRoot')} accessibilityLabel={t('memorySearchSettings.sources.configRoot')} style={inputStyle} />
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <TextInput testID="memory-search-query" value={query} onChangeText={setQuery} onSubmitEditing={submit} returnKeyType="search"
                accessibilityLabel={t('memorySearchSettings.screen.searchPlaceholder')} placeholder={t('memorySearchSettings.screen.searchPlaceholder')}
                placeholderTextColor={theme.colors.input.placeholder} style={[inputStyle, { flex: 1, minWidth: 0 }]} />
            <Pressable testID="memory-search-submit" accessibilityRole="button" accessibilityLabel={t('memorySearchSettings.screen.searchPlaceholder')}
                disabled={!query.trim()} accessibilityState={{ disabled: !query.trim() }} onPress={submit} style={{ padding: 10 }}>
                <Text style={styles.text}>{t('memorySearchSettings.screen.searchPlaceholder')}</Text>
            </Pressable>
        </View>
    </View>;
});

function machineStateText(value: MachineResult): string {
    if (value.state === 'pending') return t('common.loading');
    if (value.state === 'offline') return t('updates.offline');
    if (value.state === 'failed') return t('errors.operationFailed');
    if (value.result?.ok === false) {
        switch (value.result.errorCode) {
            case 'memory_disabled': return t('memorySearchSettings.status.disabled');
            case 'memory_machine_unavailable': return t('updates.offline');
            case 'memory_access_denied': return t('errors.permissionDenied');
            case 'memory_requires_upgrade': return t('memorySearchSettings.distributed.requiresUpgrade');
            case 'memory_key_unavailable': return t('memorySearchSettings.distributed.keyUnavailable');
            case 'memory_index_missing': return t('memorySearchSettings.distributed.unavailable');
            default: return t('errors.operationFailed');
        }
    }
    if (value.result?.ok) return value.result.hits.length || value.result.nativeHits?.length ? t('memorySearchSettings.distributed.results') : t('memorySearchSettings.screen.emptyResults');
    return t(getDaemonMemoryStatusStateTranslationKey(presentDaemonMemoryStatus(value.status ?? null)));
}

const PersonalMemorySearch = React.memo(function PersonalMemorySearch() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const navigateToSession = useNavigateToSession();
    const server = useActiveServerSnapshot();
    const auth = useAuth();
    const account = useMemoryAccountConsent(true);
    const accountId = storage((state) => state.profile.id);
    const machines = useAllMachines();
    const [selectedMachine, setSelectedMachine] = React.useState('');
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [results, setResults] = React.useState<ReadonlyMap<string, MachineResult>>(new Map());
    const [requestedDetail, setDetail] = React.useState<Readonly<{ authority: string; state: 'pending' | 'ready' | 'failed'; content?: string; source: MemoryNativeSearchHitV1 }> | null>(null);
    const request = React.useRef<AbortController | null>(null);
    const detailRequest = React.useRef<AbortController | null>(null);
    const lastQuery = React.useRef<Readonly<{ query: string; source: MemorySourceFilterV1 }> | null>(null);
    const machineSignature = JSON.stringify(machines.map((machine) => machine.id).sort());
    const authority = JSON.stringify([server.serverId, server.generation, auth.credentials?.token, accountId, account.enabled, machineSignature, selectedMachine]);
    // Do not commit an old detail while waiting for the authority effect to clear it.
    const detail = requestedDetail?.authority === authority ? requestedDetail : null;
    const liveAuthority = React.useRef(authority);
    liveAuthority.current = authority;
    const isCurrent = React.useCallback(() => {
        const currentAuth = getCurrentAuth();
        const currentServer = getActiveServerSnapshot();
        return liveAuthority.current === authority && account.enabled
            && storage.getState().profile.id === accountId && storage.getState().profile.memorySearchEnabled === true
            && currentAuth?.credentials?.token === auth.credentials?.token
            && currentAuth?.credentialsScope?.generation === server.generation
            && currentServer.generation === server.generation && currentServer.serverId === server.serverId;
    }, [account.enabled, accountId, auth.credentials?.token, authority, server.generation, server.serverId]);
    const machinesRef = React.useRef(machines);
    machinesRef.current = machines;
    const cancel = React.useCallback(() => { request.current?.abort(); detailRequest.current?.abort(); }, []);

    React.useEffect(() => {
        cancel();
        setResults(new Map());
        setDetail(null);
        lastQuery.current = null;
        if (!account.enabled) return;
        const controller = new AbortController();
        request.current = controller;
        for (const machine of machinesRef.current) {
            if (selectedMachine && machine.id !== selectedMachine) continue;
            const publish = (value: MachineResult) => {
                if (!controller.signal.aborted && isCurrent()) setResults((previous) => new Map(previous).set(machine.id, value));
            };
            if (!isMachineOnline(machine)) { publish({ machineId: machine.id, state: 'offline' }); continue; }
            publish({ machineId: machine.id, state: 'pending' });
            void fetchDaemonMemoryStatus({ serverId: server.serverId, machineId: machine.id }).then(
                (status) => publish({ machineId: machine.id, state: 'idle', status }),
                () => publish({ machineId: machine.id, state: 'failed' }),
            );
        }
        return cancel;
    }, [account.enabled, authority, cancel, isCurrent, selectedMachine, server.serverId]);

    const runSearch = React.useCallback((query: string, source: MemorySourceFilterV1, retryMachineId?: string) => {
        if (!isCurrent()) return;
        cancel();
        const controller = new AbortController();
        request.current = controller;
        setDetail(null);
        lastQuery.current = { query, source };
        for (const machine of machinesRef.current) {
            if ((selectedMachine && machine.id !== selectedMachine) || (retryMachineId && machine.id !== retryMachineId)) continue;
            const publish = (value: MachineResult) => {
                if (!controller.signal.aborted && isCurrent()) setResults((previous) => new Map(previous).set(machine.id, value));
            };
            if (!isMachineOnline(machine)) { publish({ machineId: machine.id, state: 'offline' }); continue; }
            setResults((previous) => new Map(previous).set(machine.id, { ...previous.get(machine.id), machineId: machine.id, state: 'pending' }));
            void searchDaemonMemory({ machineId: machine.id, serverId: server.serverId, query, source, scope: { type: 'global' }, mode: 'auto', maxResults: 20, signal: controller.signal, isCurrent }).then(
                (result) => publish({ machineId: machine.id, state: 'ready', result }),
                () => publish({ machineId: machine.id, state: 'failed' }),
            );
        }
    }, [cancel, isCurrent, selectedMachine, server.serverId]);
    const readNative = React.useCallback((machineId: string, hit: MemoryNativeSearchHitV1) => {
        if (!isCurrent()) return;
        detailRequest.current?.abort();
        const controller = new AbortController();
        detailRequest.current = controller;
        setDetail({ authority, state: 'pending', source: hit });
        void getDaemonMemoryNativeWindow({ serverId: server.serverId, machineId, reference: { sourceId: hit.sourceId, contentVersion: hit.contentVersion }, signal: controller.signal, isCurrent }).then(
            (window) => { if (!controller.signal.aborted && isCurrent()) setDetail({ authority, state: 'ready', source: hit, content: window.nativeDocument?.content }); },
            () => { if (!controller.signal.aborted && isCurrent()) setDetail({ authority, state: 'failed', source: hit }); },
        );
    }, [authority, isCurrent, server.serverId]);

    const rows = React.useMemo(() => {
        if (!account.enabled) return EMPTY_ROWS;
        const rows: ResultRow[] = [];
        for (const machine of machines) {
            const value = results.get(machine.id);
            if (!value) continue;
            rows.push({ id: `machine:${machine.id}`, type: 'machine', value, title: machine.metadata?.displayName || machine.metadata?.host || machine.id });
            if (!value.result?.ok) continue;
            for (const hit of value.result.hits) rows.push({ id: `${machine.id}:session:${hit.sessionId}:${hit.seqFrom}:${hit.seqTo}`, type: 'conversation', machineId: machine.id, hit });
            for (const hit of value.result.nativeHits ?? []) rows.push({ id: `${machine.id}:native:${hit.sourceId}`, type: 'native', machineId: machine.id, hit });
            for (const coverage of value.result.nativeCoverage ?? []) rows.push({ id: `${machine.id}:coverage:${coverage.rootId}`, type: 'coverage', rootId: coverage.rootId, state: coverage.status, count: coverage.indexedCount });
        }
        return rows;
    }, [account.enabled, machines, results]);
    const renderItem = React.useCallback(({ item }: { item: ResultRow }) => {
        if (item.type === 'machine') return <View style={{ paddingVertical: 12 }}>
            <Text style={styles.text}>{item.title}</Text>
            <Text testID={`memory-search-machine-state-${item.value.machineId}`} style={styles.secondaryText}>{machineStateText(item.value)}</Text>
            {item.value.state === 'offline' || item.value.state === 'failed' || item.value.result?.ok === false ? <Pressable accessibilityRole="button" testID={`memory-search-retry-${item.value.machineId}`} onPress={() => { const last = lastQuery.current; if (last) runSearch(last.query, last.source); }}><Text style={styles.text}>{t('common.retry')}</Text></Pressable> : null}
        </View>;
        if (item.type === 'coverage') return <View style={{ paddingVertical: 8 }}><Text testID={`memory-search-coverage-${item.rootId}`} style={styles.secondaryText}>{item.rootId + ' · ' + t(`memorySearchSettings.distributed.coverage.${item.state}`) + ' · ' + item.count}</Text></View>;
        const hit = item.hit;
        return <Pressable accessibilityRole="button" testID={item.type === 'native' ? `memory-search-native-${item.machineId}-${item.hit.sourceId}` : `memory-search-session-${item.machineId}-${item.hit.sessionId}-${item.hit.seqFrom}`}
            onPress={() => { if (!isCurrent()) return; if (item.type === 'native') readNative(item.machineId, item.hit); else void navigateToSession(item.hit.sessionId, { query: { jumpSeq: item.hit.seqFrom } }); }}
            style={{ padding: 12, marginBottom: 8, borderRadius: 12, backgroundColor: theme.colors.input.background }}>
            <Text style={styles.text}>{hit.summary}</Text>
            <Text style={styles.secondaryText}>{item.type === 'native'
                ? [item.hit.agentId, item.hit.configRootId, item.hit.project, t(item.hit.kind === 'instruction' ? 'memorySearchSettings.sources.instruction' : 'memorySearchSettings.sources.nativeMemory'), item.hit.relativePath, new Date(item.hit.updatedAtMs).toLocaleString()].filter(Boolean).join(' · ')
                : [t('memorySearchSettings.sources.conversation'), item.hit.sessionId, item.hit.seqFrom, new Date(item.hit.createdAtToMs).toLocaleString()].join(' · ')}</Text>
        </Pressable>;
    }, [isCurrent, navigateToSession, readNative, runSearch, theme]);
    const machineItems = React.useMemo(() => [{ id: '', title: t('memorySearchSettings.distributed.allMachines') }, ...machines.map((machine) => ({ id: machine.id, title: machine.metadata?.displayName || machine.metadata?.host || machine.id }))], [machines]);

    if (!account.enabled) return <View style={{ padding: 16, gap: 12 }}>
        <Text style={styles.text}>{account.loading ? t('common.loading') : account.error ? t('errors.operationFailed') : !account.supported ? t('memorySearchSettings.distributed.requiresUpgrade') : t('memorySearchSettings.account.enabledSubtitle')}</Text>
        <Pressable testID="memory-search-enable" accessibilityRole="button" onPress={() => router.push('/settings/memory')}><Text style={styles.text}>{t('memorySearchSettings.account.enabledTitle')}</Text></Pressable>
    </View>;
    return <View style={{ flex: 1, width: '100%', maxWidth: layout.maxWidth, alignSelf: 'center', padding: 16 }}>
        <FlashList testID="memory-search-results" data={rows} renderItem={renderItem} keyExtractor={(row: ResultRow) => row.id}
            getItemType={(row: ResultRow) => row.type}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={<View style={{ gap: 8 }}>
                <Text style={styles.secondaryText}>{t('memorySearchSettings.account.toolRestriction')}</Text>
                <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} selectedId={selectedMachine} items={machineItems} search
                    onSelect={(id) => { cancel(); setSelectedMachine(id); setMenuOpen(false); }}
                    itemTrigger={{ title: t('memorySearchSettings.machine.changeTitle'), itemProps: { testID: 'memory-search-machine-trigger' } }} />
                <MemorySearchControls onSearch={runSearch} />
                {machines.length === 0 ? <Text style={styles.text}>{t('memorySearchSettings.machine.noMachine')}</Text> : null}
                {Array.from(results.values()).some((value) => value.state === 'pending' || value.state === 'offline' || value.state === 'failed' || value.result?.ok === false) ? <Text testID="memory-search-partial" style={styles.text}>{t('memorySearchSettings.distributed.partial')}</Text> : null}
                {Array.from(results.values()).some((value) => value.status?.enabled === false || value.result?.ok === false && value.result.errorCode === 'memory_disabled') ? <Pressable testID="memory-search-enable" accessibilityRole="button" onPress={() => router.push('/settings/memory')}><Text style={styles.text}>{t('memorySearchSettings.screen.enableLocalSearch')}</Text></Pressable> : null}
                {detail ? <View testID="memory-search-native-detail" style={{ padding: 12, gap: 8 }}>
                    <Text style={styles.text}>{[detail.source?.configRootId, detail.source?.relativePath].filter(Boolean).join(' · ')}</Text>
                    <Text testID="memory-search-native-content" style={styles.text} selectable>{detail.state === 'pending' ? t('common.loading') : detail.state === 'failed' ? t('memorySearchSettings.distributed.detailUnavailable') : detail.content}</Text>
                    <Pressable testID="memory-search-detail-close" accessibilityRole="button" onPress={() => { detailRequest.current?.abort(); setDetail(null); }}><Text style={styles.text}>{t('common.close')}</Text></Pressable>
                </View> : null}
            </View>} />
    </View>;
});

export const MemorySearchScreen = React.memo(function MemorySearchScreen() {
    const enabled = useFeatureEnabled('memory.search');
    const focused = useIsFocused();
    const router = useRouter();
    const [foreground, setForeground] = React.useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
    React.useEffect(() => {
        const subscription = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
        return () => subscription.remove();
    }, []);
    if (!enabled) return <View style={{ flex: 1, padding: 16, justifyContent: 'center' }}>
        <Text style={styles.text}>{t('memorySearchSettings.disabled.title')}</Text>
        <Pressable testID="memory-search-open-features" accessibilityRole="button" onPress={() => router.push('/settings/features')}><Text style={styles.text}>{t('memorySearchSettings.disabled.openFeatureSettings')}</Text></Pressable>
    </View>;
    return focused && foreground ? <PersonalMemorySearch /> : null;
});
