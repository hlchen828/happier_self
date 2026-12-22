import * as React from 'react';
import { AppState } from 'react-native';
import { act } from 'react-test-renderer';
import { it, expect, vi } from 'vitest';
import { renderScreen } from '@/dev/testkit';
import { createReactNativeAppStateEmitter } from '@/dev/testkit/mocks/reactNative';
import { buildServerFeaturesResponse } from '@/hooks/server/serverFeaturesTestUtils';
import { flushHookEffects } from '@/hooks/server/serverFeatureHookHarness.testHelpers';
import type { WorkbenchProject } from '@/sync/domains/session/listing/workbenchProjects';

const speech = vi.hoisted(() => ({ speak: vi.fn(), stop: vi.fn() }));
vi.mock('expo-speech', () => speech);
vi.mock('@/modal', async () => {
    const { createModalModuleMock } = await import('@/dev/testkit/mocks/modal');
    return createModalModuleMock().module;
});

const mic = vi.hoisted(() => ({ prepare: vi.fn(), stop: vi.fn() }));
vi.mock('expo-audio', () => ({
    RecordingPresets: { HIGH_QUALITY: {} },
    AudioModule: {
        requestRecordingPermissionsAsync: async () => ({ granted: true }),
        setAudioModeAsync: async () => {},
        AudioRecorder: class {
            prepareToRecordAsync = mic.prepare;
            record() {}
            stop = mic.stop;
        },
    },
}));

it.each(['recording', 'starting', 'speech failure'] as const)('respects voice lifecycle during %s', async scenario => {
    speech.speak.mockReset();
    speech.stop.mockClear();
    mic.stop.mockClear();
    vi.stubGlobal('fetch', async () => Response.json(buildServerFeaturesResponse({ voiceEnabled: true })));
    const app = createReactNativeAppStateEmitter();
    const restore = app.install(AppState);
    const { storage } = await import('@/sync/domains/state/storage');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    const { voiceSettingsParse } = await import('@/sync/domains/settings/voiceSettings');
    const { patchLocalVoiceState } = await import('@/voice/local/localVoiceState');
    const { ProjectAnnouncements } = await import('./WorkbenchProjects');
    const scope = { serverId: getActiveServerSnapshot().serverId, accountId: 'me' };
    const previous = storage.getState();
    const engine = await import('@/voice/local/localVoiceEngine');
    const voice = voiceSettingsParse({ providerId: 'local_direct', adapters: { local_direct: {
        stt: { provider: 'openai_compat', openaiCompat: { baseUrl: 'https://stt.example.test' } },
        tts: { provider: 'device' },
    } } });
    storage.setState({ profileScope: scope, profile: { ...previous.profile, id: scope.accountId }, settingsVersion: 1,
        settings: { ...previous.settings, experiments: true, featureToggles: { voice: true }, voice } });
    const view = (status: WorkbenchProject['status']) => <ProjectAnnouncements scope={scope} projects={[{
        key: 'private', projectKey: 'private', path: '/private', machine: 'private', status, count: 1, history: 0,
        revision: '', canReview: false, unknownSessions: 0, blocked: 0, total: 1, done: 0, percent: 0,
    }]} />;
    const screen = await renderScreen(view('failed'));
    try {
        await flushHookEffects();
        await screen.update(view('working'));
        await act(async () => { screen.pressByTestId('project-announce'); });
        if (scenario === 'starting') {
            let prepared!: () => void;
            mic.prepare.mockImplementationOnce(() => new Promise<void>(resolve => { prepared = resolve; }));
            const starting = engine.toggleLocalVoiceTurn('user-session');
            await vi.waitFor(() => expect(mic.prepare).toHaveBeenCalled());
            try {
                await screen.update(view('blocked'));
            } finally {
                await act(async () => { prepared(); await starting; });
            }
            expect(mic.stop).not.toHaveBeenCalled();
            expect(engine.getLocalVoiceState().status).toBe('recording');
            expect(speech.speak).not.toHaveBeenCalled();
            await act(async () => { await engine.stopLocalVoiceSession(); });
            expect(speech.speak).toHaveBeenCalledTimes(1);
            return;
        }
        if (scenario === 'speech failure') {
            speech.speak.mockImplementationOnce(() => { throw new Error('device unavailable'); });
            await screen.update(view('blocked'));
            expect(speech.speak).toHaveBeenCalledTimes(1);
            expect(screen.findByTestId('project-announce')?.props.accessibilityState.checked).toBe(false);
            return;
        }
        await act(async () => { patchLocalVoiceState({ status: 'recording' }); });
        await screen.update(view('blocked'));
        expect(speech.speak).not.toHaveBeenCalled();
        await act(async () => { patchLocalVoiceState({ status: 'idle' }); });
        expect(speech.speak).toHaveBeenCalledTimes(1);
        expect(speech.speak.mock.calls[0]?.[0]).not.toContain('private');
        await act(async () => { app.emit('background'); });
        expect(speech.stop).toHaveBeenCalled();
        await act(async () => { app.emit('active'); });
        await screen.update(view('failed'));
        expect(speech.speak).toHaveBeenCalledTimes(1);
    } finally {
        await screen.unmount();
        speech.speak.mock.calls[0]?.[1]?.onStopped?.();
        await engine.stopLocalVoiceSession();
        patchLocalVoiceState({ status: 'idle', sessionId: null, error: null });
        storage.setState(previous, true);
        restore();
        vi.unstubAllGlobals();
    }
}, 90_000);
