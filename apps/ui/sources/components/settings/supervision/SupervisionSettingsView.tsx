import * as React from 'react';
import { View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { getCurrentAuth } from '@/auth/context/AuthContext';
import { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { useNavigateToSession } from '@/hooks/session/useNavigateToSession';
import { Stack, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { isProfileCompatibleWithBackendTarget } from '@happier-dev/protocol';
import type { SupervisionSettingsV1, SupervisionRuntimeStateV1, BackendTargetRefV1 } from '@happier-dev/protocol';
import { saveSupervisionPreferences } from '@/sync/api/session/supervisionApi';
import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import { storage, useSetting, useSettingMutable } from '@/sync/domains/state/storage';
import { useEnabledAgentIds } from '@/agents/hooks/useEnabledAgentIds';
import { getAgentDropdownMenuItems } from '@/components/settings/pickers/agentDropdownItems';
import { getModelDropdownMenuItems, REFRESH_MODELS_DROPDOWN_ITEM_ID } from '@/components/settings/pickers/modelDropdownItems';
import { useNewSessionPreflightModelsState } from '@/components/sessions/new/hooks/screenModel/useNewSessionPreflightModelsState';
import { DropdownMenu } from '@/components/ui/forms/dropdown/DropdownMenu';
import { ItemList } from '@/components/ui/lists/ItemList';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { Item } from '@/components/ui/lists/Item';
import { Switch } from '@/components/ui/forms/Switch';
import { TextInput } from '@/components/ui/text/Text';
import { Modal } from '@/modal';
import { t } from '@/text';
import { SupervisionExperience } from './SupervisionExperience';

const EMPTY_MACHINES: Readonly<Record<string, import('@/sync/domains/state/storageTypes').Machine>> = Object.freeze({});
const EMPTY_PROFILES = Object.freeze([]);

type SaveSettings = (settings: SupervisionSettingsV1, explicitStop?: boolean) => Promise<boolean>;

function SupervisionRulesEditor(props: Readonly<{ save: SaveSettings; isCurrent: () => boolean; proposal: SupervisionRuntimeStateV1['rulesProposal'] }>) {
    const { theme } = useUnistyles();
    const settings = useSetting('supervisionSettingsV1');
    const [draft, setDraft] = React.useState(settings.rules);
    const baseline = React.useRef(settings.rules);
    React.useEffect(() => {
        if (draft === baseline.current) setDraft(settings.rules);
        baseline.current = settings.rules;
    }, [draft, settings.rules]);
    const save = async (nextRules = draft, original = settings.rules) => {
        if (!await Modal.confirm(t('supervision.confirmRules'), nextRules)) return;
        if (!props.isCurrent()) return;
        const current = storage.getState().settings.supervisionSettingsV1;
        if (current.rules !== original) { Modal.alert(t('common.error'), t('supervision.unavailable')); return; }
        if (!await props.save({ ...current, rules: nextRules })) return;
        setDraft(nextRules);
    };
    return <ItemGroup title={t('supervision.rules')} footer={t('supervision.rulesFooter')}>
        <View style={{ padding: 16 }}>
            <TextInput testID="supervision-rules-input" accessibilityLabel={t('supervision.rules')}
                multiline value={draft} onChangeText={setDraft}
                style={{ color: theme.colors.text.primary, backgroundColor: theme.colors.surface.base, padding: 12 }} />
        </View>
        {props.proposal ? <Item testID="supervision-rules-proposal-confirm" title={t('supervision.confirmRules')}
            subtitle={props.proposal.rules} showChevron={false} onPress={() => { if (props.proposal) void save(props.proposal.rules, props.proposal.baseRules); }} /> : null}
        <Item testID="supervision-rules-save" title={t('common.save')} disabled={draft === settings.rules}
            showChevron={false} onPress={() => { void save(); }} />
    </ItemGroup>;
}

function SupervisionPreferences(props: Readonly<{ save: SaveSettings; active: boolean; serverId: string; isCurrent: () => boolean }>) {
    const { theme } = useUnistyles();
    const settings = useSetting('supervisionSettingsV1');
    const [open, setOpen] = React.useState<'machine' | 'backend' | 'profile' | 'model' | null>(null);
    const machines = storage(state => open === 'machine' ? state.machines : EMPTY_MACHINES);
    const selectedMachineLabel = storage(state => settings.machineId ? state.machines[settings.machineId]?.metadata?.displayName
        ?? state.machines[settings.machineId]?.metadata?.host ?? settings.machineId : null);
    const managed = storage(state => !!settings.machineId && state.machines[settings.machineId]?.managed === true);
    const profiles = storage(state => open === 'profile' && !managed ? state.settings.profiles : EMPTY_PROFILES);
    const selectedProfileLabel = storage(state => state.settings.profiles.find(profile => profile.id === settings.profileId)?.name ?? settings.profileId);
    const agentIds = useEnabledAgentIds();
    const backendTarget = React.useMemo<BackendTargetRefV1>(() => ({ kind: 'builtInAgent', agentId: settings.agentId }), [settings.agentId]);
    const models = useNewSessionPreflightModelsState({ enabled: open === 'model', backendTarget,
        selectedMachineId: settings.machineId, capabilityServerId: props.serverId, profileId: managed ? null : settings.profileId });
    const change = (patch: Partial<SupervisionSettingsV1>) => {
        if (props.isCurrent()) void props.save({ ...storage.getState().settings.supervisionSettingsV1, ...patch }, patch.enabled === false);
    };
    const agentItems = getAgentDropdownMenuItems({ agentIds, iconColor: theme.colors.text.secondary });
    return <ItemGroup title={t('supervision.enabled')} footer={t('supervision.targetRequirements')}>
        <Item title={t('supervision.enabled')} showChevron={false} rightElement={<Switch testID="supervision-enable"
            value={settings.enabled || props.active} onValueChange={enabled => change({ enabled })} />} />
        <DropdownMenu open={open === 'machine'} onOpenChange={value => setOpen(value ? 'machine' : null)} search
            items={Object.values(machines).map(machine => ({ id: machine.id, title: machine.metadata?.displayName ?? machine.metadata?.host ?? machine.id }))}
            selectedId={settings.machineId} itemTrigger={{ title: t('supervision.machine'), subtitle: selectedMachineLabel ?? t('supervision.unavailable'), showSelectedDetail: false }}
            onSelect={machineId => change({ machineId, ...(machines[machineId]?.managed ? { profileId: null } : {}) })} />
        <DropdownMenu open={open === 'backend'} onOpenChange={value => setOpen(value ? 'backend' : null)} search
            items={agentItems} selectedId={settings.agentId} itemTrigger={{ title: t('supervision.backend') }}
            onSelect={agentId => change({ agentId, modelId: null, profileId: null })} />
        {managed && !settings.profileId ? <Item title={t('supervision.profile')} subtitle={t('common.default')} showChevron={false} />
            : <DropdownMenu open={open === 'profile'} onOpenChange={value => setOpen(value ? 'profile' : null)} search
            items={[{ id: '__default__', title: t('common.default') }, ...profiles.filter(profile => isProfileCompatibleWithBackendTarget(profile, backendTarget)).map(profile => ({ id: profile.id, title: profile.name }))]}
            selectedId={settings.profileId ?? '__default__'} itemTrigger={{ title: t('supervision.profile'), subtitle: selectedProfileLabel ?? t('common.default'), showSelectedDetail: false }}
            onSelect={id => change({ profileId: id === '__default__' ? null : id })} />}
        <DropdownMenu open={open === 'model'} onOpenChange={value => setOpen(value ? 'model' : null)} search
            items={getModelDropdownMenuItems({ modelOptions: models.modelOptions, iconColor: theme.colors.text.secondary,
                probe: { phase: models.probe.phase, onRefresh: models.probe.onRefresh } })}
            selectedId={settings.modelId ?? 'default'} itemTrigger={{ title: t('supervision.model'), subtitle: settings.modelId ?? t('common.default') }}
            onSelect={id => { if (id === REFRESH_MODELS_DROPDOWN_ITEM_ID) models.probe.onRefresh?.(); else change({ modelId: id === 'default' ? null : id }); }} />
    </ItemGroup>;
}

export function SupervisionSettingsView() {
    const router = useRouter();
    const focused = useIsFocused();
    const runtime = useSupervisionRuntime({ enabled: focused, details: true });
    const [, persist] = useSettingMutable('supervisionSettingsV1');
    const saving = React.useRef(false);
    const [pending, setPending] = React.useState(false);
    const save: SaveSettings = async (next, explicitStop) => {
        const token = getCurrentAuth()?.credentials?.token;
        if (!token || !runtime.isCurrent() || saving.current) return false;
        const { settings: { supervisionSettingsV1: previous }, machines } = storage.getState();
        saving.current = true;
        setPending(true);
        try {
            await saveSupervisionPreferences({ serverId: runtime.serverId, token, previous, next, machines, explicitStop,
                // A restart only re-delivers the saved settings to a managed daemon.
                persist: value => { if (value !== previous) persist(value); },
                isCurrent: () => runtime.isCurrent() && previous === storage.getState().settings.supervisionSettingsV1 });
            return true;
        } catch (error) {
            const issue = remoteRpcIssue(error);
            if (runtime.isCurrent()) Modal.alert(t('common.error'), next.enabled && next.profileId && next.machineId && machines[next.machineId]?.managed ? t('supervision.failure.profile_unavailable')
                : issue === 'missing' ? t('remoteAccess.machineCli')
                : issue === 'denied' ? t('remoteAccess.denied') : t('supervision.unavailable'));
            return false;
        } finally {
            saving.current = false;
            setPending(false);
        }
    };
    const accountKey = JSON.stringify([runtime.serverId, runtime.accountId]);
    const navigateToSession = useNavigateToSession();
    const openSession = (id: string) => {
        if (runtime.isCurrent() && runtime.status === 'running') void navigateToSession(id, { serverId: runtime.serverId });
    };
    const restart = async () => {
        const settings = storage.getState().settings.supervisionSettingsV1;
        if (!runtime.canRestart || runtime.pending || !settings.enabled || !runtime.isCurrent()) return;
        if (await save(settings)) await runtime.refresh();
    };
    return <ItemList style={{ paddingTop: 0 }}>
        <Stack.Screen options={{ title: t('supervision.title') }} />
        <ItemGroup title={t('supervision.title')}>
            <Item title={t(runtime.statusKey)} subtitle={runtime.failureHintKey ? t(runtime.failureHintKey) : undefined}
                subtitleLines={0} loading={runtime.pending || pending} showChevron={false} />
            {runtime.canRestart ? <Item testID="supervision-restart" title={t('supervision.restart')}
                disabled={pending || runtime.pending} showChevron={false} onPress={() => { void restart(); }} /> : null}
            <Item testID="supervision-refresh" title={t('supervision.refresh')} onPress={() => { void runtime.refresh(); }} showChevron={false} />
            <Item testID="supervision-open-workbench" title={t('supervision.openWorkbench')} onPress={() => router.push('/session/workbench')} />
            <Item testID="supervision-open-chat" title={t('supervision.openChat')} subtitle={t('supervision.chatFooter')}
                disabled={runtime.status !== 'running' || !runtime.state?.sessionId}
                onPress={() => { if (runtime.state?.sessionId) openSession(runtime.state.sessionId); }} />
        </ItemGroup>
        <SupervisionPreferences save={save} active={runtime.status === 'running' || runtime.status === 'starting'} key={`preferences-${accountKey}`} serverId={runtime.serverId} isCurrent={runtime.isCurrent} />
        <SupervisionExperience save={save} key={`experience-${accountKey}`} isCurrent={runtime.isCurrent} openSession={openSession}
            state={runtime.status === 'running' ? runtime.state : null} />
        <SupervisionRulesEditor save={save} key={`rules-${accountKey}`} isCurrent={runtime.isCurrent}
            proposal={runtime.status === 'running' ? runtime.state?.rulesProposal : null} />
    </ItemList>;
}
