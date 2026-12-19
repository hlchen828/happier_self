import * as React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { DEFAULT_SUPERVISION_SETTINGS_V1 } from '@happier-dev/protocol';
import { DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD, DAEMON_SUPERVISION_STATUS_RPC_METHOD } from '@happier-dev/protocol/socketRpc';
import { createMachineFixture, renderScreen } from '@/dev/testkit';
import { installServerScopedMachineRpcModuleMock } from '@/dev/testkit/mocks/serverScopedRpc';
import { buildServerFeaturesResponse } from '@/hooks/server/serverFeaturesTestUtils';
import { flushHookEffects } from '@/hooks/server/serverFeatureHookHarness.testHelpers';
import { installSettingsViewCommonModuleMocks } from '../settingsViewTestHelpers';

installSettingsViewCommonModuleMocks({ storage: original => original() });
vi.mock('@react-navigation/native', async () => (await import('@/dev/testkit/mocks/reactNavigation')).createReactNavigationNativeMock());
vi.mock('@/auth/context/AuthContext', async () => {
    const { createMemoryAccountAuthModuleMock } = await import('@/dev/testkit/harness/memoryAccountHarness');
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    return createMemoryAccountAuthModuleMock({ token: 'fixture' }, getActiveServerSnapshot());
});
// Resolve the app's lazy CommonJS import through Vitest so Expo dependencies use the web test environment.
vi.mock('@/sync/runtime/getSyncSingleton', () => ({ getSyncSingleton: () => sync }));
let sync: typeof import('@/sync/sync').sync;
const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', async (original) =>
    installServerScopedMachineRpcModuleMock({ machineRpcWithServerScope: rpc })(original));

afterEach(() => { vi.unstubAllGlobals(); rpc.mockReset(); });

it.each(['profile_unavailable', 'relay_unavailable'])('only restarts a stopped managed supervisor on explicit request and shows %s guidance', async failureReason => {
    const features = buildServerFeaturesResponse();
    vi.stubGlobal('fetch', async () => Response.json({ ...features, features: {
        ...features.features, sessions: { ...features.features.sessions, enabled: true, supervision: { enabled: true } },
    } }));
    const { storage } = await import('@/sync/domains/state/storage');
    const { SupervisionSettingsView } = await import('./SupervisionSettingsView');
    const previous = storage.getState();
    const host = createMachineFixture({ id: 'host', active: true, managed: true, managedAccessStatus: 'ready' });
    const settings = { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'host' };
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: { host }, settings: { ...previous.settings, supervisionSettingsV1: settings } });
    const attempts: unknown[] = [];
    rpc.mockImplementation(async ({ method, payload }) => {
        if (method === DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD) { attempts.push(payload); return { ok: true }; }
        if (method === DAEMON_SUPERVISION_STATUS_RPC_METHOD) {
            if (!attempts.length) return { state: 'stopped', sessionId: null, runtimeId: null };
            if (attempts.length === 1) return { state: 'failed', sessionId: null, runtimeId: null, failureReason };
            return { state: 'running', sessionId: 'session', runtimeId: 'runtime' };
        }
        throw new Error('Unexpected request');
    });
    const screen = await renderScreen(<SupervisionSettingsView />);
    try {
        await flushHookEffects();
        await screen.pressByTestIdAsync('supervision-refresh');
        await flushHookEffects();
        expect(attempts).toEqual([]);
        expect(screen.findByTestId('supervision-restart')).toBeTruthy();
        await screen.pressByTestIdAsync('supervision-restart');
        await flushHookEffects();
        expect(attempts).toEqual([settings]);
        expect(screen.getTextContent()).toContain(`supervision.failure.${failureReason}`);
        await screen.pressByTestIdAsync('supervision-restart');
        await flushHookEffects();
        expect(attempts).toEqual([settings, settings]);
        expect(screen.getTextContent()).toContain('supervision.running');
        expect(screen.getTextContent()).not.toContain(`supervision.failure.${failureReason}`);
        expect(screen.findByTestId('supervision-restart')).toBeNull();
    } finally {
        await screen.unmount();
        storage.setState(previous, true);
    }
});

it('clears the revoked selection only when the operator turns supervision off', async () => {
    const features = buildServerFeaturesResponse();
    sync = (await import('@/sync/sync')).sync;
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        if (new URL(String(input)).pathname === '/v1/machines/gone') {
            reads.push(new Headers(init?.headers).get('Authorization') ?? '');
            return Response.json({ error: 'Machine not found' }, { status: 404 });
        }
        return Response.json(features);
    });
    const { storage } = await import('@/sync/domains/state/storage');
    const { SupervisionSettingsView } = await import('./SupervisionSettingsView');
    const previous = storage.getState();
    const settings = { ...DEFAULT_SUPERVISION_SETTINGS_V1, enabled: true, machineId: 'gone' };
    storage.setState({ profile: { ...previous.profile, id: 'me' }, profileScope: { serverId: getActiveServerSnapshot().serverId, accountId: 'me' },
        socketStatus: 'connected', machines: {}, settings: { ...previous.settings, supervisionSettingsV1: settings } });
    const screen = await renderScreen(<SupervisionSettingsView />);
    try {
        await flushHookEffects();
        expect(reads).toEqual([]);
        await act(async () => { screen.findByTestId('supervision-enable')!.props.onValueChange(false); });
        await flushHookEffects();
        expect(reads).toEqual(['Bearer fixture']);
        expect(storage.getState().settings.supervisionSettingsV1).toEqual({ ...settings, enabled: false, machineId: null });
        expect(rpc).not.toHaveBeenCalled();
    } finally {
        await screen.unmount();
        storage.setState(previous, true);
    }
});
