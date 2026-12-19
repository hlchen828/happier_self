import * as React from 'react';
import { AppState, Platform, Pressable, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { SessionBrowserCommand, SessionBrowserDialog } from '@happier-dev/protocol';
import { Text, TextInput } from '@/components/ui/text/Text';
import { FlashList, type FlashListRef } from '@/components/ui/lists/flashListCompat/FlashListCompat';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { storage, useActiveServerAccountScope } from '@/sync/domains/state/storage';
import { requestSessionBrowser } from '@/sync/api/session/browserApi';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { browserControl, browserFailure } from './browserControl';
import { useManagedAdministrator } from '@/hooks/server/useManagedAdministrator';
import { browserAccessIssue } from '@/components/sessions/workbench/workbenchActions';
import { useSessionDevServices } from './useSessionDevServices';
import { Modal } from '@/modal';
import { t } from '@/text';
import { Icon, type IconName } from '@/components/ui/icons/Icon';
import { FloatingOverlay } from '@/components/ui/overlays/FloatingOverlay';
import { Popover } from '@/components/ui/popover';
import { BrowserFrame } from './BrowserFrame';
import { activeBrowserTab, interrupts, useBrowserCommands, type BrowserPage } from './useBrowserCommands';

type Tab = BrowserPage['tabs'][number];
type Target = Readonly<{ sessionId: string; scope: ServerAccountScope; machineId: string; fullscreen?: boolean }>;

function Button(props: Readonly<{ id: string; label: string; icon?: IconName; showLabel?: boolean; disabled?: boolean;
    primary?: boolean; danger?: boolean; onPress: () => void }>) {
    const { theme } = useUnistyles();
    const color = props.danger ? theme.colors.state.danger.foreground : props.primary ? theme.colors.button.primary.tint : theme.colors.text.primary;
    return <Pressable accessibilityRole="button" accessibilityLabel={props.label} disabled={props.disabled}
        testID={`session-browser:${props.id}`} onPress={props.onPress}
        style={({ pressed }) => [styles.button, props.showLabel && styles.labeled, props.primary && styles.primary,
            props.disabled && styles.disabled, pressed && styles.pressed]}>
        {props.icon && <Icon name={props.icon} color={color} size={18} />}
        {(!props.icon || props.showLabel) && <Text style={{ color }} numberOfLines={props.showLabel ? undefined : 1}>{props.label}</Text>}
    </Pressable>;
}

function SiteDialog({ dialog, disabled, run }: Readonly<{
    dialog: SessionBrowserDialog; disabled: boolean; run: (command: SessionBrowserCommand) => void;
}>) {
    const [promptText, setPromptText] = React.useState(dialog.defaultPrompt ?? '');
    const respond = (accept: boolean) => run({ action: 'respondDialog', dialogId: dialog.id, accept,
        ...(accept && dialog.type === 'prompt' ? { promptText } : {}) });
    const leaving = dialog.type === 'beforeunload';
    return <ScrollView style={styles.overlay} contentContainerStyle={styles.overlayContent} keyboardShouldPersistTaps="handled">
        <View style={styles.dialog}>
            <Text style={styles.muted}>{t('sessionBrowser.siteDialog')}</Text>
            <Text testID="session-browser:dialog-origin" style={styles.title} selectable>{dialog.origin}</Text>
            <Text testID="session-browser:dialog-message" accessibilityRole="alert" style={styles.text} selectable>
                {leaving ? t('sessionBrowser.leaveWarning') : dialog.message}
            </Text>
            {dialog.type === 'prompt' && <View style={styles.prompt}>
                <TextInput testID="session-browser:dialog-input" style={styles.input} value={promptText} onChangeText={setPromptText}
                    accessibilityLabel={dialog.message || t('sessionBrowser.siteDialog')} editable={!disabled} autoComplete="off"
                    autoCorrect={false} autoCapitalize="none" importantForAutofill="no" spellCheck={false} />
            </View>}
            <View style={styles.dialogActions}>
                {dialog.type !== 'alert' && <Button id="dialog-cancel" label={leaving ? t('sessionBrowser.stay') : t('common.cancel')}
                    disabled={disabled} showLabel onPress={() => respond(false)} />}
                <Button id="dialog-accept" label={leaving ? t('sessionBrowser.leave') : t('common.ok')} disabled={disabled}
                    showLabel primary={!leaving} danger={leaving} onPress={() => respond(true)} />
            </View>
        </View>
    </ScrollView>;
}

export default function SessionBrowserPane(props: Readonly<{ sessionId: string; serverId?: string | null; fullscreen?: boolean }>) {
    const scope = useActiveServerAccountScope();
    const focused = useIsFocused();
    const enabled = useFeatureEnabled('sessions.browser');
    const [foreground, setForeground] = React.useState(() => AppState.currentState === 'active');
    React.useEffect(() => {
        const subscription = AppState.addEventListener('change', status => setForeground(status === 'active'));
        return () => subscription.remove();
    }, []);
    const presented = focused && foreground;
    const machineId = storage(state => presented ? state.sessions[props.sessionId]?.metadata?.machineId : null);
    const issue = storage(state => {
        if (!presented) return null;
        if (!scope || (props.serverId && !areServerProfileIdentifiersEquivalent(props.serverId, scope.serverId))) return 'sessionWorkbench.scopeChanged';
        if (state.socketStatus !== 'connected') return 'remoteAccess.connection';
        if (!enabled) return 'remoteAccess.relay';
        return browserAccessIssue({ scope, activeScope: scope, presented, session: state.sessions[props.sessionId],
            machine: machineId ? state.machines[machineId] : undefined, sessionId: props.sessionId, machineId, ready: false });
    });
    if (!presented) return null;
    if (issue || !scope || !machineId) return <Text style={styles.text}>{t(issue ?? 'sessionBrowser.unavailable')}</Text>;
    return <BrowserView key={JSON.stringify([scope, machineId, props.sessionId])} sessionId={props.sessionId} scope={scope} machineId={machineId} fullscreen={props.fullscreen} />;
}

function BrowserView(props: Target) {
    const router = useRouter();
    const { sessionId, machineId, scope } = props;
    const { theme } = useUnistyles();
    const host = storage(state => state.machines[machineId]?.metadata?.host);
    const version = storage(state => state.machines[machineId]?.metadata?.happyCliVersion);
    const managed = storage(state => state.machines[machineId]?.managed === true);
    const administrator = useManagedAdministrator(managed);
    const [failed, setFailed] = React.useState<ReturnType<typeof browserFailure> | 'sessionBrowser.modeConflict' | null>(null);
    const [draft, setAddress] = React.useState<{ revision: string; value: string } | null>(null);
    const tabs = React.useRef<FlashListRef<Tab>>(null);
    const [menu, setMenu] = React.useState(false);
    const anchor = React.useRef<View>(null);
    const mounted = React.useRef(true);
    React.useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const isCurrent = React.useCallback(() => {
        const state = storage.getState();
        return mounted.current && state.socketStatus === 'connected' && !browserAccessIssue({
            scope, activeScope: getActiveServerAccountScope(), presented: mounted.current, sessionId, machineId,
            machine: state.machines[machineId], session: state.sessions[sessionId], ready: false,
        });
    }, [scope, sessionId, machineId]);
    const invoke = React.useCallback((command: SessionBrowserCommand, targetRevision?: string) =>
        requestSessionBrowser({ command, sessionId, machineId, revision: targetRevision, isCurrent }), [sessionId, machineId, isCurrent]);
    const onFailure = React.useCallback((error: unknown) => {
        setFailed(error === 'mode-conflict' ? 'sessionBrowser.modeConflict' : browserFailure(error));
        setAddress(null);
        setMenu(false);
    }, []);
    const { page, ready, paintedRevision, onPaint, pending, pendingAction, send, input, frame, fail } = useBrowserCommands(invoke, scope.accountId, onFailure);
    const { manual, takeover } = browserControl(page, scope.accountId);
    const controller = !!page && !takeover.confirmControllerId;
    const tab = activeBrowserTab(page);
    const dialog = controller ? tab?.dialog : undefined;
    const canAct = ready && controller && !dialog && !tab?.unresponsive && (manual || page?.control === 'agent');
    const canRecover = controller && tab?.recovery;
    const recovering = pendingAction === 'recover';
    const closing = pendingAction === 'close';
    const services = useSessionDevServices(sessionId, canAct && page?.url === 'about:blank');
    const revision = page?.revision;
    const address = draft && draft.revision === revision ? draft.value : null;
    const selectedIndex = page?.tabs.findIndex(item => item.id === page.activeTab) ?? -1;
    React.useEffect(() => {
        if (selectedIndex >= 0) tabs.current?.scrollToIndex({ index: selectedIndex, viewPosition: 0.5, animated: false });
    }, [selectedIndex, page?.activeTab]);
    const run = async (command: SessionBrowserCommand) => {
        setMenu(false);
        if ((pending && !interrupts(command)) || !isCurrent()) return;
        if (command.action === 'takeover' && command.confirmControllerId
            && !await Modal.confirm(t('sessionBrowser.takeover'), `${t('sessionBrowser.confirmTakeover')}\n${command.confirmControllerId}`)) return;
        if (command.action === 'handoff' && !await Modal.confirm(t('sessionBrowser.handOff'), t('sessionBrowser.confirm'))) return;
        if (command.action === 'shareView' && !await Modal.confirm(t('sessionBrowser.shareView'), t('sessionBrowser.confirmView'))) return;
        if (command.action === 'open' && command.sharedLogin
            && !await Modal.confirm(t('sessionBrowser.joinShared'), t('sessionBrowser.confirmShared'))) return;
        if (command.action === 'close' && !await Modal.confirm(t('sessionBrowser.stop'),
            page?.sharedLogin ? t('sessionBrowser.leaveShared') : t('sessionBrowser.discard'))) return;
        if (!isCurrent()) return;
        setFailed(null);
        setAddress(null);
        send(command, revision);
    };
    const go = () => {
        const value = address?.trim();
        if (value) void run({ action: 'navigate', url: value.includes('://') ? value : `http://${value}` });
    };
    const fullscreen = !props.fullscreen && <Button id="fullscreen" label={t('sessionBrowser.fullscreen')} icon="arrows-out"
        onPress={() => router.push(`/session/${encodeURIComponent(sessionId)}/browser`)} />;
    if (!page) return <ScrollView style={styles.root} contentContainerStyle={styles.start}>
        <Icon name="globe" size={32} color={theme.colors.text.secondary} />
        <Text style={styles.title}>{host || machineId}</Text>
        <Text style={styles.description}>{t('sessionBrowser.defaultControl')}</Text>
        {managed && <Text style={styles.description}>{t('sessionBrowser.observers')}</Text>}
        {failed && <Text style={styles.description} accessibilityRole="alert">{t(failed)}</Text>}
        <Button id="open" label={failed ? t('common.retry') : t('sessionBrowser.open')} primary showLabel disabled={pending}
            onPress={() => void run({ action: 'open', initialControl: 'agent' })} />
        {(!managed || administrator) && failed !== 'sessionBrowser.modeConflict' && <Button id="join-shared" label={t('sessionBrowser.joinShared')}
            showLabel disabled={pending} onPress={() => void run({ action: 'open', initialControl: 'agent', sharedLogin: true })} />}
        {fullscreen}
    </ScrollView>;
    const status = page.control === 'agent' ? t('sessionBrowser.agent') : page.control === 'agent-view' ? t('sessionBrowser.viewOnly') : t('sessionBrowser.manual');
    return <View style={styles.root}>
        <View style={styles.tabRow}>
            <View style={styles.tabs}>
                <FlashList ref={tabs} horizontal data={page.tabs} keyExtractor={(tab: Tab) => tab.id} extraData={{ activeTab: page.activeTab, pending, canAct }}
                    showsHorizontalScrollIndicator={false} renderItem={({ item }: { item: Tab }) => {
                        const selected = item.id === page.activeTab;
                        const title = item.title && item.title !== 'about:blank' ? item.title : t('sessionBrowser.newTab');
                        return <View style={[styles.tab, selected && styles.selected]}>
                            <Pressable testID={`session-browser:tab:${item.id}`} accessibilityRole="tab" aria-selected={selected}
                                accessibilityLabel={title} disabled={!canAct || pending || selected} style={styles.tabTitle}
                                onPress={() => void run({ action: 'switchTab', tab: item.id })}>
                                <Icon name="globe" size={15} color={theme.colors.text.secondary} />
                                <Text style={styles.flex} numberOfLines={1}>{title}</Text>
                            </Pressable>
                            {canAct && page.tabs.length > 1 && <Button id={`close:${item.id}`} label={`${t('sessionBrowser.closeTab')}: ${title}`}
                                icon="x" disabled={pending} onPress={() => void run({ action: 'closeTab', tab: item.id })} />}
                        </View>;
                    }} />
            </View>
            <Button id="add" label={t('sessionBrowser.newTab')} icon="plus" disabled={!canAct || pending} onPress={() => void run({ action: 'newTab' })} />
            {fullscreen}
            {!manual && <View style={styles.status}>
                <Icon name={page.control === 'agent' ? 'robot' : page.control === 'agent-view' ? 'eye' : 'hand'} size={17} color={theme.colors.text.secondary} />
                <Button id="takeover" label={t('sessionBrowser.takeover')} primary showLabel disabled={pending} onPress={() => void run(takeover)} />
            </View>}
            <View ref={anchor}>
                <Button id="menu" label={`${status} · ${t('common.moreActions')}`} icon="dots-three" onPress={() => setMenu(value => !value)} />
                <Popover open={menu} anchorRef={anchor} placement="bottom" gap={4} maxWidthCap={320}
                    portal={{ web: true, native: true, matchAnchorWidth: false }} onRequestClose={() => setMenu(false)}>
                    {({ maxHeight }) => <FloatingOverlay maxHeight={maxHeight} keyboardShouldPersistTaps="always">
                        <View style={styles.menu}>
                            <Text style={styles.title}>{host || machineId}</Text>
                            <Text style={styles.muted}>{page.sharedLogin ? t('sessionBrowser.shared') : t('sessionBrowser.isolated')}</Text>
                            {version && <Text style={styles.muted}>{t('remoteAccess.machineVersion')} {version}</Text>}
                            <Text style={styles.text}>{status}</Text>
                            {canAct && <Button id="share-view" label={t('sessionBrowser.shareView')} disabled={pending} icon="eye" showLabel onPress={() => void run({ action: 'shareView' })} />}
                            {manual && canAct && <Button id="handoff" label={t('sessionBrowser.handOff')} disabled={pending} icon="robot" showLabel onPress={() => void run({ action: 'handoff' })} />}
                            {canRecover && <>
                                <Button id="recover" label={t('sessionBrowser.recover')} icon="arrow-clockwise" showLabel disabled={recovering || closing}
                                    onPress={() => void run({ action: 'recover' })} />
                                <Text style={styles.muted}>{t('sessionBrowser.recoverHint')}</Text>
                            </>}
                            {controller && <Button id="stop" label={t('sessionBrowser.stop')} icon="stop" danger showLabel disabled={closing} onPress={() => void run({ action: 'close' })} />}
                        </View>
                    </FloatingOverlay>}
                </Popover>
            </View>
        </View>
        <View style={styles.nav}>
            <Button id="back" label={t('sessionBrowser.back')} icon="arrow-left" disabled={!canAct || pending} onPress={() => void run({ action: 'back' })} />
            <Button id="forward" label={t('sessionBrowser.forward')} icon="arrow-right" disabled={!canAct || pending} onPress={() => void run({ action: 'forward' })} />
            <Button id="reload" label={t('sessionBrowser.reload')} icon="arrow-clockwise" disabled={!canAct || pending} onPress={() => void run({ action: 'reload' })} />
            <View style={styles.address}>
                <TextInput key={revision} testID="session-browser:address" accessibilityLabel={t('sessionBrowser.address')} style={styles.input} autoCapitalize="none" autoCorrect={false}
                    keyboardType="url" returnKeyType="go" selectTextOnFocus value={address ?? (page.url === 'about:blank' ? '' : page.url)}
                    editable={canAct && !pending} placeholder="https://" onChangeText={value => setAddress({ revision: page.revision, value })} onSubmitEditing={go} />
                {!!address?.trim() && <Button id="go" label={t('sessionBrowser.go')} icon="arrow-right" disabled={!canAct || pending} onPress={go} />}
            </View>
        </View>
        {canAct && page.url === 'about:blank' && services.length > 0 && <View style={styles.services}>
            <FlashList horizontal data={services} keyExtractor={(url: string) => url} renderItem={({ item }: { item: string }) => <Button id={`service:${item}`} label={item} disabled={pending}
                onPress={() => void run({ action: 'navigate', url: item })} />} />
        </View>}
        <View style={styles.root}>
            <BrowserFrame key={page.activeTab} page={page} invoke={invoke} frame={frame} fail={fail} manual={manual} controller={controller} pending={pending}
                ready={ready} paintedRevision={paintedRevision} onPaint={onPaint} enabled={canAct && !pending} input={input} />
            {dialog ? <SiteDialog key={dialog.id} dialog={dialog} disabled={pendingAction === 'respondDialog' || recovering || closing} run={run} />
                : (tab?.unresponsive || recovering) && <ScrollView style={styles.overlay} contentContainerStyle={styles.overlayContent}>
                    <View style={styles.dialog}>
                        <Text style={styles.title} accessibilityRole="alert">{recovering ? t('sessionBrowser.recovering') : t('sessionBrowser.unresponsive')}</Text>
                        {canRecover && !recovering && <>
                            <Text style={styles.muted}>{t('sessionBrowser.recoverHint')}</Text>
                            <Button id="recover-now" label={t('sessionBrowser.recover')} primary showLabel disabled={closing} onPress={() => void run({ action: 'recover' })} />
                        </>}
                    </View>
                </ScrollView>}
        </View>
    </View>;
}

const target = Platform.select({ web: 34, ios: 44, default: 48 });
const styles = StyleSheet.create(theme => ({
    root: { flex: 1, minHeight: 0, minWidth: 0, backgroundColor: theme.colors.surface.base },
    start: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 12 },
    title: { color: theme.colors.text.primary, fontWeight: '600' },
    description: { color: theme.colors.text.secondary, textAlign: 'center', maxWidth: 380 },
    flex: { flex: 1, minWidth: 0, color: theme.colors.text.primary },
    text: { color: theme.colors.text.primary },
    muted: { color: theme.colors.text.secondary },
    tabRow: { flexDirection: 'row', backgroundColor: theme.colors.surface.inset, paddingHorizontal: 6, paddingTop: 5, alignItems: 'center' },
    tabs: { height: target, flex: 1, minWidth: 0 },
    tab: { height: target, maxWidth: 210, flexDirection: 'row', alignItems: 'center', borderTopLeftRadius: 10, borderTopRightRadius: 10 },
    tabTitle: { flexShrink: 1, minWidth: 0, paddingHorizontal: 10, height: target, flexDirection: 'row', gap: 7, alignItems: 'center' },
    selected: { backgroundColor: theme.colors.surface.base },
    button: { flexDirection: 'row', gap: 8, paddingHorizontal: 6, minHeight: target, minWidth: target, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
    primary: { backgroundColor: theme.colors.button.primary.background },
    labeled: { paddingHorizontal: 12, paddingVertical: 6 },
    disabled: { opacity: 0.4 },
    pressed: { opacity: 0.65 },
    nav: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, paddingVertical: 5, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border.default },
    address: { flex: 1, marginLeft: 4, minWidth: 0, borderRadius: target / 2, backgroundColor: theme.colors.surface.inset, flexDirection: 'row', alignItems: 'center' },
    input: { flex: 1, minWidth: 0, minHeight: target, paddingHorizontal: 12, color: theme.colors.text.primary },
    menu: { padding: 14, gap: 8, alignItems: 'flex-start' },
    overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: theme.colors.overlay.scrim },
    overlayContent: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 14 },
    dialog: { width: '100%', maxWidth: 440, padding: 16, gap: 12, borderRadius: 12, backgroundColor: theme.colors.surface.base },
    prompt: { flexDirection: 'row', borderRadius: 9, backgroundColor: theme.colors.surface.inset },
    dialogActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 },
    status: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 4, gap: 6, flexShrink: 1 },
    services: { height: target },
}));
