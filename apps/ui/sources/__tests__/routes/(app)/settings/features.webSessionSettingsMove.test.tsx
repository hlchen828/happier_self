import * as React from 'react';
import { act } from 'react-test-renderer';
import { installMemoryAccountBoundaryMocks } from '@/dev/testkit/harness/memoryAccountHarness';
let account: ReturnType<typeof installMemoryAccountBoundaryMocks>;
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    renderSettingsView,
    standardCleanup,
} from '@/dev/testkit';
import { installSessionSettingsEntryModuleMocks } from './sessionSettingsEntryTestHelpers';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).__DEV__ = false;

const shared = vi.hoisted(() => ({
    useServerFeaturesMainSelectionSnapshotMock: vi.fn(),
    useEffectiveServerSelectionMock: vi.fn(),
    useSettingMutableMock: vi.fn(),
    useLocalSettingMutableMock: vi.fn(),
}));

vi.mock('@/components/settings/features/FeatureDiagnosticsPanel', () => ({
    FeatureDiagnosticsPanel: () => null,
}));

vi.mock('@/sync/domains/features/featureDecisionRuntime', async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        useServerFeaturesMainSelectionSnapshot: (...args: any[]) => shared.useServerFeaturesMainSelectionSnapshotMock(...args),
    };
});

vi.mock('@/hooks/server/useEffectiveServerSelection', () => ({
    useEffectiveServerSelection: () => shared.useEffectiveServerSelectionMock(),
}));

type MutableHookResult<T> = readonly [T, (next: T) => void];

function createNoopMutable<T>(value: T): MutableHookResult<T> {
    return [value, vi.fn()] as const;
}

beforeEach(() => {
    standardCleanup();
    account ??= installMemoryAccountBoundaryMocks();
    account.state.enabled = true;
    account.fetch.mockClear();
    account.store.setState({ profile: { ...account.store.getState().profile, memorySearchEnabled: true } });
    installSessionSettingsEntryModuleMocks({
        reactNative: async () => {
            const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
            return createReactNativeWebMock(
                {
                    Text: 'Text',
                    Platform: {
                        OS: 'web',
                        select: (spec: Record<string, unknown>) => (
                            spec && Object.prototype.hasOwnProperty.call(spec, 'ios')
                                ? (spec as { ios?: unknown }).ios
                                : (spec as { default?: unknown }).default
                        ),
                    },
                }
            );
        },
        storageModule: async (importOriginal) => {
            const { createStorageModuleMock } = await import('@/dev/testkit/mocks/storage');
            return createStorageModuleMock({
                importOriginal,
                overrides: {
                    storage: account.store,
                    getStorage: () => account.store,
                    useSettingMutable: (key: string) => shared.useSettingMutableMock(key),
                    useLocalSettingMutable: (key: string) => shared.useLocalSettingMutableMock(key),
                },
            });
        },
    });
    shared.useEffectiveServerSelectionMock.mockReturnValue({ serverIds: [] });
    shared.useServerFeaturesMainSelectionSnapshotMock.mockReturnValue({ status: 'ready', serverIds: [], snapshotsByServerId: {} });

    shared.useSettingMutableMock.mockImplementation((key: string) => {
        if (key === 'experiments') return createNoopMutable(false);
        if (key === 'featureToggles') return createNoopMutable({});
        if (key === 'useProfiles') return createNoopMutable(false);
        if (key === 'agentInputEnterToSend') return createNoopMutable(false);
        if (key === 'agentInputHistoryScope') return createNoopMutable('perSession');
        if (key === 'showEnvironmentBadge') return createNoopMutable(false);
        if (key === 'useEnhancedSessionWizard') return createNoopMutable(false);
        if (key === 'useMachinePickerSearch') return createNoopMutable(false);
        if (key === 'usePathPickerSearch') return createNoopMutable(false);
        return createNoopMutable(null);
    });

    shared.useLocalSettingMutableMock.mockImplementation((key: string) => {
        if (key === 'commandPaletteEnabled') return createNoopMutable(false);
        if (key === 'devModeEnabled') return createNoopMutable(false);
        return createNoopMutable(false);
    });
});

describe('FeaturesSettingsScreen (web settings moved)', () => {
    it.each(['settings-feature-experiments-toggle', 'settings-feature-toggle-memory.search'])('revokes account consent on explicit disable through %s', async (testID) => {
        const setValue = vi.fn();
        shared.useSettingMutableMock.mockImplementation((key: string) => {
            if (key === 'experiments') return [true, setValue];
            if (key === 'featureToggles') return [{ 'memory.search': true }, setValue];
            return createNoopMutable(false);
        });
        const { default: FeaturesSettingsScreen } = await import('@/app/(app)/settings/features');
        const screen = await renderSettingsView(React.createElement(FeaturesSettingsScreen));
        const control = screen.findAllByType('Item' as any).map((item) => item.props.rightElement).find((element) => element?.props?.testID === testID);
        expect(control).toBeTruthy();
        await act(async () => { await control.props.onValueChange(false); });
        expect(account.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/account/memory'), expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: false }) }), expect.anything(), expect.any(Function));
        expect(account.store.getState().profile.memorySearchEnabled).toBe(false);
        expect(setValue).toHaveBeenCalled();
    });
    it('can disable an unrelated feature while memory is already off and its consent API is unavailable', async () => {
        const setToggles = vi.fn();
        shared.useSettingMutableMock.mockImplementation((key: string) => {
            if (key === 'experiments') return createNoopMutable(true);
            if (key === 'featureToggles') return [{ 'memory.search': false, connectedServices: true }, setToggles];
            return createNoopMutable(false);
        });
        const initialFetch = account.fetch.getMockImplementation()!;
        account.fetch.mockRejectedValue(new Error('Synthetic consent service unavailable'));
        try {
            const { default: FeaturesSettingsScreen } = await import('@/app/(app)/settings/features');
            const screen = await renderSettingsView(React.createElement(FeaturesSettingsScreen));
            const control = screen.findAllByType('Item' as any).map((item) => item.props.rightElement)
                .find((element) => element?.props?.testID === 'settings-feature-toggle-connectedServices');
            expect(control).toBeTruthy();
            await act(async () => { await control.props.onValueChange(false); });
            expect(setToggles).toHaveBeenCalledWith(expect.objectContaining({ connectedServices: false, 'memory.search': false }));
            expect(account.fetch).not.toHaveBeenCalled();
            expect(account.store.getState().profile.memorySearchEnabled).toBe(true);
        } finally {
            account.fetch.mockImplementation(initialFetch);
        }
    });

    it('does not show session-owned controls that moved to Session settings', async () => {
        const { default: FeaturesSettingsScreen } = await import('@/app/(app)/settings/features');
        const screen = await renderSettingsView(React.createElement(FeaturesSettingsScreen));
        const titles = screen.findAllByType('Item' as any).map((item) => item.props.title);

        expect(titles).not.toContain('settingsFeatures.enterToSend');
        expect(titles).not.toContain('settingsFeatures.historyScope');
        expect(titles).not.toContain('settingsFeatures.enhancedSessionWizard');
    });
});
