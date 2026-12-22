import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { useRouter } from 'expo-router';

import { Text } from '@/components/ui/text/Text';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { Modal } from '@/modal';
import { fetchSupervisionRuntime } from '@/sync/api/session/supervisionApi';
import { storage } from '@/sync/domains/state/storage';
import { registerSessionRealtimeTranscriptConsumer } from '@/sync/runtime/sessionRealtimeTranscriptConsumers';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { formatLocalVoiceErrorMessage } from '@/voice/local/localVoiceErrorMessage';
import { canTalkToSupervisor, resolveSupervisorVoiceMode, type SupervisorVoiceTarget } from '@/voice/session/supervisorVoice';
import type { SupervisorVoiceScope } from '@/voice/session/types';
import { useVoiceSessionSnapshot, voiceSessionManager } from '@/voice/session/voiceSession';

const styles = StyleSheet.create(theme => ({
    row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 1 },
    control: { alignItems: 'center', justifyContent: 'center', minHeight: 48, minWidth: 48, paddingHorizontal: 12,
        borderWidth: 1, borderRadius: 8, borderColor: theme.colors.border.default, flexShrink: 1 },
    link: { color: theme.colors.text.link },
    note: { color: theme.colors.text.secondary, flexShrink: 1 },
    error: { color: theme.colors.state.danger.onTint, flexShrink: 1 },
}));

function control(name: string, label: string, press: () => void) {
    return <Pressable testID={`workbench.supervisor-voice.${name}`} accessibilityRole="button" onPress={press} style={styles.control}>
        <Text style={styles.link}>{label}</Text>
    </Pressable>;
}

function foreground() {
    return (typeof document === 'undefined' || !document.hidden)
        && (AppState.currentState == null || AppState.currentState === 'active');
}

export function WorkbenchSupervisorVoice({ runtime, scope }: SupervisorVoiceTarget) {
    const router = useRouter();
    const enabled = useFeatureEnabled('voice', { scopeKind: 'runtime' });
    const hosted = useFeatureEnabled('voice.happierVoice', { scopeKind: 'runtime' });
    const voice = storage(state => state.settings.voice);
    const mode = resolveSupervisorVoiceMode(voice, hosted);
    const sessionId = runtime.state?.sessionId;
    const runtimeId = runtime.state?.runtimeId;
    const snapshot = useVoiceSessionSnapshot();
    const [error, setError] = React.useState<string | null>(null);
    const [phase, setPhase] = React.useState<'idle' | 'starting' | 'active'>('idle');
    const current = React.useRef<(SupervisorVoiceScope & { end: () => void }) | null>(null);
    const stop = React.useCallback((message?: string) => {
        const call = current.current;
        if (!call) return;
        current.current = null;
        call.end();
        setPhase('idle');
        setError(message ?? null);
        void voiceSessionManager.stopSupervisor(call).catch(() => setError(t('voiceSurface.errors.recordingStopFailed')));
    }, []);

    React.useLayoutEffect(() => () => stop(), [stop, sessionId, runtimeId, runtime.status, runtime.isCurrent,
        scope.serverId, scope.accountId, enabled, mode, voice]);
    React.useEffect(() => {
        if (phase !== 'active') return;
        const leave = () => stop();
        let permission: PermissionStatus | undefined;
        let watching = true;
        const changed = () => {
            if (permission?.state !== 'granted') stop(t('voiceSurface.errors.speechPermissionDenied'));
        };
        if (typeof window !== 'undefined') window.addEventListener('blur', leave);
        if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
            // Safari versions without microphone queries still enforce access via getUserMedia.
            void navigator.permissions.query({ name: 'microphone' as PermissionName }).then(status => {
                if (!watching) return;
                permission = status;
                status.addEventListener('change', changed);
                if (status.state === 'denied') changed();
            }, () => undefined);
        }
        return () => {
            watching = false;
            permission?.removeEventListener('change', changed);
            if (typeof window !== 'undefined') window.removeEventListener('blur', leave);
        };
    }, [phase, stop]);
    React.useEffect(() => {
        if (phase !== 'active') return;
        if (snapshot.errorCode) stop(formatLocalVoiceErrorMessage({ errorCode: snapshot.errorCode }).message);
        else if (snapshot.status === 'disconnected' || snapshot.status === 'error') stop(t('voiceAssistant.connectionError'));
    }, [phase, snapshot.status, snapshot.errorCode, stop]);

    async function start() {
        const machineId = storage.getState().settings.supervisionSettingsV1.machineId;
        if (!enabled || !mode || !machineId || !sessionId || !runtimeId || current.current || !foreground()
            || voiceSessionManager.getSnapshot().status !== 'disconnected') return;
        const abort = new AbortController();
        const isCurrent = () => !abort.signal.aborted && foreground() && runtime.isCurrent()
            && storage.getState().settings.voice === voice && canTalkToSupervisor({ runtime, scope });
        const verify = async () => {
            try {
                if (isCurrent()) {
                    const latest = await fetchSupervisionRuntime({ serverId: scope.serverId, machineId, isCurrent });
                    if (isCurrent() && latest.state === 'running' && latest.sessionId === sessionId && latest.runtimeId === runtimeId) return true;
                }
            } catch {
                // The private status RPC is the authority. A failed read never falls back to presence.
            }
            if (!abort.signal.aborted) {
                stop(t('sessionWorkbench.targetChanged'));
                void runtime.refresh();
            }
            return false;
        };
        const background = () => { if (!foreground()) stop(); };
        const leave = () => stop();
        const appState = AppState.addEventListener('change', state => { if (state !== 'active') leave(); });
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', background);
        if (typeof window !== 'undefined') window.addEventListener('pagehide', leave);
        let release: (() => void) | undefined;
        let unsubscribe: (() => void) | undefined;
        const call = { sessionId, signal: abort.signal, isCurrent, verify, end: () => {
            abort.abort();
            release?.();
            unsubscribe?.();
            appState.remove();
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', background);
            if (typeof window !== 'undefined') window.removeEventListener('pagehide', leave);
        } };
        current.current = call;
        setPhase('starting');
        setError(null);
        try {
            if (!storage.getState().sessions[sessionId]?.metadata && runtime.isCurrent()) {
                await sync.refreshSessionForSubmit(sessionId, { serverId: scope.serverId });
            }
            if (!isCurrent()) {
                if (!abort.signal.aborted) stop(t('sessionWorkbench.targetChanged'));
                return;
            }
            unsubscribe = storage.subscribe((state, prev) => {
                if ((state.sessions[sessionId] !== prev.sessions[sessionId] || state.machines[machineId] !== prev.machines[machineId]
                    || state.settings !== prev.settings || state.profileScope !== prev.profileScope || state.socketStatus !== prev.socketStatus)
                    && !isCurrent()) stop(t('sessionWorkbench.targetChanged'));
            });
            const title = t(`sessionWorkbench.supervisorVoice.${mode}`);
            if (!await Modal.confirm(title, t(mode === 'relay' ? 'sessionWorkbench.supervisorVoice.relayNotice' : 'sessionWorkbench.supervisorVoice.directNotice'),
                { confirmText: t('voiceSurface.start') })) {
                if (!abort.signal.aborted) stop();
                return;
            }
            if (!await verify()) return;
            release = registerSessionRealtimeTranscriptConsumer(sessionId, scope.serverId);
            const started = await voiceSessionManager.startSupervisor(call);
            if (abort.signal.aborted) return;
            if (started && isCurrent()) setPhase('active');
            else {
                const { errorCode } = voiceSessionManager.getSnapshot();
                stop(errorCode ? formatLocalVoiceErrorMessage({ errorCode }).message : t('voiceAssistant.connectionError'));
            }
        } catch {
            if (!abort.signal.aborted) stop(t('voiceSurface.errors.generic'));
        }
    }

    const settings = control('settings', t(enabled ? 'sessionWorkbench.supervisorVoice.setup' : 'sessionWorkbench.supervisorVoice.enable'),
        () => router.push(enabled ? '/settings/voice' : '/settings/features'));
    if (!enabled || !mode) return settings;
    const label = t(`sessionWorkbench.supervisorVoice.${mode}`);
    if (phase === 'idle') {
        if (snapshot.status !== 'disconnected') return <Text style={styles.note}>{t('sessionWorkbench.supervisorVoice.busy')}</Text>;
        if (!sessionId || !runtimeId || runtime.status !== 'running') return null;
        return <View style={styles.row}>
            {control('start', label, () => void start())}
            {error && <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text>}
            {error && settings}
        </View>;
    }
    const ready = phase === 'active' && snapshot.status === 'connected';
    const status = !ready ? t('voiceAssistant.connecting') : snapshot.mode === 'idle' && mode === 'relay'
        ? t('sessionWorkbench.supervisorVoice.listening') : t(`sessionWorkbench.supervisorVoice.${snapshot.mode}`);
    const turn = () => {
        const call = current.current;
        if (!call?.isCurrent() || call.sessionId !== sessionId) return;
        const action = snapshot.mode === 'idle' || snapshot.mode === 'listening'
            ? voiceSessionManager.toggle(sessionId, call) : voiceSessionManager.interrupt(sessionId);
        void action.catch(() => { if (!call.signal.aborted) stop(t('voiceSurface.errors.generic')); });
    };
    return <View style={styles.row}>
        <Text style={styles.note} accessibilityLiveRegion="polite" testID="workbench.supervisor-voice.status">{label} · {status}</Text>
        {ready && mode !== 'relay' && (snapshot.mode === 'idle' || snapshot.mode === 'listening'
            ? control('turn', t(snapshot.mode === 'idle' ? 'sessionWorkbench.supervisorVoice.resume' : 'common.send'), turn)
            : control('interrupt', t('voiceSurface.a11y.cancelTurn'), turn))}
        {control('stop', t('voiceSurface.stop'), () => stop())}
    </View>;
}
