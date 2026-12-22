import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SessionListVirtualizedList } from '@/components/ui/lists/flashListCompat/SessionListVirtualizedList';
import { Text } from '@/components/ui/text/Text';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { Modal } from '@/modal';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { buildWorkbenchProjects, projectChanges, type WorkbenchProject } from '@/sync/domains/session/listing/workbenchProjects';
import { storage, useLocalSetting } from '@/sync/domains/state/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { isReadAloudAvailable, resolveLocalVoiceAdapterSettings } from '@/voice/local/localVoiceSettings';
import { useLocalVoiceStatus } from '@/voice/local/localVoiceState';
import { tryAnnounceOnDevice } from '@/voice/local/readAloud';
import { getReadAloudActiveKey, stopReadAloud, useIsReadAloudActive } from '@/voice/local/readAloudState';
import { voiceSessionManager, useVoiceSessionSnapshot } from '@/voice/session/voiceSession';

const styles = StyleSheet.create(theme => ({
    list: { flex: 1 },
    content: { padding: 16 },
    panel: { padding: 16, gap: 6, marginBottom: 12, borderRadius: 12, backgroundColor: theme.colors.surface.base },
    row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 16 },
    action: { minHeight: 44, justifyContent: 'center', flexShrink: 1 },
    link: { color: theme.colors.text.link },
    title: { color: theme.colors.text.primary, fontWeight: '600', flexShrink: 1 },
    note: { color: theme.colors.text.secondary, flexShrink: 1 },
    problem: { color: theme.colors.state.danger.onTint },
    accepted: { color: theme.colors.state.success.onTint },
}));

function statusText(status: WorkbenchProject['status']) {
    switch (status) {
        case 'blocked': return t('supervision.blocked');
        case 'pending': return t('sessionWorkbench.needsYou');
        case 'working': case 'failed': return t(`sessionWorkbench.${status}`);
        default: return t(`sessionWorkbench.projects.${status}`);
    }
}

const announcementKey = 'workbench.project-changes';
function stopAnnouncement() {
    if (getReadAloudActiveKey() === announcementKey) stopReadAloud();
}

export function ProjectAnnouncements({ projects, scope }: Readonly<{ projects: readonly WorkbenchProject[]; scope: ServerAccountScope }>) {
    const [enabled, setEnabled] = React.useState(false);
    const previous = React.useRef<readonly WorkbenchProject[] | null>(null);
    const playback = React.useRef<Promise<boolean> | null>(null);
    const voice = useFeatureEnabled('voice', { scopeKind: 'runtime' });
    const device = storage(({ settings }) => isReadAloudAvailable(settings) && resolveLocalVoiceAdapterSettings(settings).config.tts?.provider === 'device');
    const local = useLocalVoiceStatus();
    const { status } = useVoiceSessionSnapshot();
    const reading = useIsReadAloudActive();
    const available = voice && device;
    React.useEffect(() => {
        if (!enabled || !available) { setEnabled(false); return; }
        const subscription = AppState.addEventListener('change', state => {
            if (state !== 'active') { stopAnnouncement(); setEnabled(false); }
        });
        return () => { subscription.remove(); playback.current = null; stopAnnouncement(); previous.current = null; };
    }, [enabled, available]);
    React.useEffect(() => {
        if (!enabled || !available || !areServerAccountScopesEqual(scope, getActiveServerAccountScope())) return;
        // Compare with the last idle snapshot, so a resolved issue won't be announced after a call.
        const changes = new Set(projectChanges(previous.current, projects));
        if (!changes.size) { previous.current = projects; return; }
        if (AppState.currentState !== 'active' || voiceSessionManager.getSnapshot().status !== 'disconnected') return;
        const text = [t('sessionWorkbench.projects.title'), ...Array.from(changes, change =>
            `${statusText(change)} ${projects.filter(project => project.status === change).length}`)].join('. ');
        const run = tryAnnounceOnDevice(announcementKey, text);
        if (!run) return;
        previous.current = projects;
        playback.current = run;
        const failed = () => {
            if (playback.current !== run || AppState.currentState !== 'active'
                || !areServerAccountScopesEqual(scope, getActiveServerAccountScope())) return;
            setEnabled(false);
            Modal.alert(t('common.error'), t('message.readAloudFailed'));
        };
        void run.then(ok => { if (!ok) failed(); }, failed);
    }, [available, enabled, projects, scope, local, status, reading]);
    if (!available) return null;
    return <Pressable testID="project-announce" accessibilityRole="switch" accessibilityState={{ checked: enabled }} style={styles.action}
        onPress={() => setEnabled(value => !value)}><Text style={styles.link}>
        {t(enabled ? 'sessionWorkbench.projects.silence' : 'sessionWorkbench.projects.speak')}
    </Text></Pressable>;
}

function projectKey(item: WorkbenchProject) { return item.key; }

export function WorkbenchProjects({ rows, scope, supervisorId, open }: Readonly<{
    rows: readonly SessionWorkbenchRow[];
    scope: ServerAccountScope;
    supervisorId?: string | null;
    open: (project: WorkbenchProject, history: boolean) => void;
}>) {
    const reviews = useLocalSetting('projectReviews');
    const connected = storage(state => state.socketStatus === 'connected');
    const [loading, setLoading] = React.useState<'loading' | 'partial' | 'ready'>('loading');
    const [attempt, retry] = React.useReducer((value: number) => value + 1, 0);
    React.useEffect(() => {
        let mounted = true;
        const active = () => mounted && areServerAccountScopesEqual(getActiveServerAccountScope(), scope);
        setLoading('loading');
        void sync.fetchProjectSessions(active).then(complete => {
            if (active()) setLoading(complete ? 'ready' : 'partial');
        }, () => { if (active()) setLoading('partial'); });
        return () => { mounted = false; };
    }, [scope, attempt]);
    const { projects, ungrouped } = React.useMemo(() => buildWorkbenchProjects(rows, scope, supervisorId, reviews),
        [rows, scope, supervisorId, reviews]);
    const ready = connected && loading === 'ready';
    const current = React.useRef<readonly WorkbenchProject[]>([]);
    React.useLayoutEffect(() => {
        if (ready) current.current = projects;
        return () => { current.current = []; };
    }, [projects, ready]);
    const review = React.useCallback(async (item: WorkbenchProject) => {
        const reopen = item.status === 'accepted';
        const title = t(reopen ? 'sessionWorkbench.projects.reopen' : 'sessionWorkbench.projects.accept');
        if (!await Modal.confirm(title, [item.machine, item.path, `${t('sessionWorkbench.projects.sessions')} ${item.count}`,
            `${t('sessionWorkbench.projects.checklist')} ${item.done}/${item.total}`, '',
            t(reopen ? 'sessionWorkbench.projects.revoke' : 'sessionWorkbench.projects.confirm')].join('\n'))) return;
        const latest = current.current.find(project => project.key === item.key);
        const store = storage.getState();
        if (!areServerAccountScopesEqual(getActiveServerAccountScope(), scope)) return;
        if (!latest?.canReview || latest.revision !== item.revision || latest.status !== item.status || store.socketStatus !== 'connected') {
            Modal.alert(title, t('sessionWorkbench.projects.changed'));
            return;
        }
        const projectReviews = { ...store.localSettings.projectReviews };
        if (reopen) delete projectReviews[item.key];
        else projectReviews[item.key] = item.revision;
        store.applyLocalSettings({ projectReviews });
    }, [scope]);
    const renderItem = React.useCallback(({ item }: { item: WorkbenchProject }) => <View style={styles.panel} testID="workbench.project">
        <Text style={styles.title} selectable>{item.path}</Text>
        <Text style={styles.note} selectable>{item.machine}</Text>
        <View style={styles.row}>
            <Text style={styles.title}>{t('sessionWorkbench.projects.checklist')} {item.done}/{item.total}{item.percent !== null && ready ? ` · ${item.percent}%` : ''}</Text>
            {item.status === 'incomplete' && item.percent !== null || !ready && (item.status === 'review' || item.status === 'accepted') ? null :
                <Text style={item.status === 'accepted' ? styles.accepted : item.status === 'failed' || item.status === 'blocked' ? styles.problem : styles.note}>{statusText(item.status)}</Text>}
        </View>
        {item.unknownSessions > 0 && <Text style={styles.note}>{t('sessionWorkbench.projects.missing')} {item.unknownSessions}/{item.count}</Text>}
        <View style={styles.row}>
            <Pressable testID="project-open" accessibilityRole="button" style={styles.action} onPress={() => open(item, item.history === item.count)}>
                <Text style={styles.link}>{t('sessionWorkbench.projects.sessions')} {item.count}</Text>
            </Pressable>
            {item.history > 0 && item.history < item.count && <Pressable accessibilityRole="button" style={styles.action} onPress={() => open(item, true)}>
                <Text style={styles.link}>{t('common.history')} {item.history}</Text>
            </Pressable>}
            {ready && item.canReview && <Pressable testID={item.status === 'accepted' ? 'project-reopen' : 'project-review'}
                accessibilityRole="button" style={styles.action} onPress={() => void review(item)}>
                <Text style={styles.link}>{t(item.status === 'accepted' ? 'sessionWorkbench.projects.reopen' : 'sessionWorkbench.projects.accept')}</Text>
            </Pressable>}
        </View>
    </View>, [open, ready, review]);
    return <SessionListVirtualizedList style={styles.list} contentContainerStyle={styles.content} data={projects} renderItem={renderItem}
        keyExtractor={projectKey} estimatedItemSize={170} extraData={ready}
        ListHeaderComponent={<View style={styles.panel}>
            <Text style={styles.title}>{t('sessionWorkbench.projects.title')} {projects.length}</Text>
            <Text style={styles.note}>{t('sessionWorkbench.projects.scope')}</Text>
            {ungrouped > 0 && <Text style={styles.note}>{t('sessionWorkbench.projects.ungrouped')} {ungrouped}</Text>}
            {loading === 'loading' ? <Text style={styles.note}>{t('common.loading')}</Text> : !ready
                ? <Pressable style={styles.action} accessibilityRole="button" onPress={retry}><Text style={styles.link}>{t('sessionWorkbench.projects.partial')}</Text></Pressable>
                : <ProjectAnnouncements projects={projects} scope={scope} />}
        </View>} />;
}
