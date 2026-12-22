import * as React from 'react';
import { AppState } from 'react-native';
import { createReactNativeAppStateEmitter } from '@/dev/testkit/mocks/reactNative';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { createMachineFixture, createSessionFixture, renderScreen } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { buildServerFeaturesResponse } from '@/hooks/server/serverFeaturesTestUtils';
import { flushHookEffects } from '@/hooks/server/serverFeatureHookHarness.testHelpers';

const boundary = vi.hoisted(() => ({ machine: vi.fn(), confirm: vi.fn(), record: vi.fn(), stop: vi.fn() }));
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async original =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: boundary.machine })(original));
vi.mock('@/modal', async () => (await import('@/dev/testkit/mocks/modal')).createModalModuleMock({ spies: { confirm: boundary.confirm } }).module);
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});
vi.mock('expo-audio', () => ({
    RecordingPresets: { HIGH_QUALITY: {} },
    AudioModule: {
        setAudioModeAsync: async () => {},
        requestRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
        AudioRecorder: class {
            async prepareToRecordAsync() {}
            record() { boundary.record(); }
            async stop() { boundary.stop(); }
        },
    },
}));

const running = { state: 'running', sessionId: 'supervisor', runtimeId: 'runtime-1' };
const control = (name: string) => `workbench.supervisor-voice.${name}`;
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

async function mount() {
    const features = buildServerFeaturesResponse({ voiceEnabled: true, happierVoiceEnabled: false });
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    boundary.confirm.mockResolvedValue(true);
    boundary.machine.mockResolvedValue(running);
    const { storage } = await import('@/sync/domains/state/storage');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    const { voiceSettingsParse } = await import('@/sync/domains/settings/voiceSettings');
    const { VoiceSessionRuntime } = await import('@/voice/session/VoiceSessionRuntime');
    const { useSupervisionRuntime } = await import('@/hooks/session/useSupervisionRuntime');
    const { WorkbenchSupervisorVoice } = await import('./WorkbenchSupervisorVoice');
    const scope = { serverId: getActiveServerSnapshot().serverId, accountId: 'me' };
    const previous = storage.getState();
    const machine = createMachineFixture();
    const supervisor = createSessionFixture({ id: running.sessionId, active: true, owner: scope.accountId, serverId: scope.serverId,
        metadata: { ...createSessionFixture().metadata!, machineId: machine.id, supervisionSessionV1: true } });
    const voice = voiceSettingsParse({ providerId: 'local_conversation', adapters: { local_conversation: {
        conversationMode: 'direct_session', stt: { provider: 'openai_compat', openaiCompat: { baseUrl: 'https://stt.example.test' } },
    } } });
    storage.setState({ profileScope: scope, profile: { ...previous.profile, id: scope.accountId }, socketStatus: 'connected', settingsVersion: 1,
        sessions: { supervisor }, machines: { [machine.id]: machine },
        settings: { ...previous.settings, experiments: true, featureToggles: { voice: true }, voice,
            supervisionSettingsV1: { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: machine.id } } });
    function Host() {
        return <><VoiceSessionRuntime /><WorkbenchSupervisorVoice scope={scope} runtime={useSupervisionRuntime({ details: true })} /></>;
    }
    const screen = await renderScreen(<Host />);
    dispose = async () => { await screen.unmount(); storage.setState(previous, true); };
    await flushHookEffects();
    const press = async (name: string) => { await act(async () => { screen.pressByTestId(control(name)); }); };
    return { screen, storage, supervisor, press, voiceSettingsParse };
}

it('requires a foreground start, lets the user end without sending, and releases the mic on revocation', async () => {
    const { screen, storage, supervisor, press } = await mount();
    expect(boundary.record).not.toHaveBeenCalled();
    await press('start');
    expect(boundary.record).toHaveBeenCalledTimes(1);
    expect(screen.findByTestId(control('turn'))).toBeTruthy();
    await press('stop');
    expect(boundary.stop).toHaveBeenCalledTimes(1);
    await press('start');
    await act(async () => { storage.setState({ sessions: { supervisor: { ...supervisor, accessLevel: 'view' } } }); });
    expect(boundary.stop).toHaveBeenCalledTimes(2);
    expect(screen.findByTestId(control('turn'))).toBeNull();
}, 90_000);

it('fails closed on runtime replacement and offers setup instead of falling back to the global agent or hosted voice', async () => {
    const { screen, storage, press, voiceSettingsParse } = await mount();
    boundary.machine.mockResolvedValue({ ...running, runtimeId: 'runtime-2' });
    await press('start');
    expect(boundary.record).not.toHaveBeenCalled();
    for (const voice of [voiceSettingsParse({ providerId: 'local_conversation', adapters: { local_conversation: { conversationMode: 'agent' } } }),
        voiceSettingsParse({ providerId: 'realtime_elevenlabs' })]) {
        await act(async () => { storage.setState(state => ({ settings: { ...state.settings, voice } })); });
        expect(screen.findByTestId(control('start'))).toBeNull();
        expect(screen.findByTestId(control('settings'))).toBeTruthy();
    }
});

it('does not resume a recording after backgrounding or microphone permission loss', async () => {
    const app = createReactNativeAppStateEmitter();
    const restore = app.install(AppState);
    const permission = Object.assign(new EventTarget(), { state: 'granted' });
    vi.stubGlobal('navigator', { permissions: { query: async () => permission } });
    try {
        const { screen, press } = await mount();
        await press('start');
        expect(screen.findByTestId(control('turn'))).toBeTruthy();
        await act(async () => { app.emit('background'); app.emit('active'); });
        expect(boundary.stop).toHaveBeenCalledTimes(1);
        expect(boundary.record).toHaveBeenCalledTimes(1);
        await press('start');
        await act(async () => { permission.state = 'denied'; permission.dispatchEvent(new Event('change')); });
        expect(boundary.stop).toHaveBeenCalledTimes(2);
        expect(screen.findByTestId(control('stop'))).toBeNull();
    } finally {
        restore();
    }
});
