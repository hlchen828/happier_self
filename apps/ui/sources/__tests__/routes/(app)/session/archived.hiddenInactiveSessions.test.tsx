import React from 'react';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pressTestInstanceAsync, renderScreen } from '@/dev/testkit';
import { createSessionFixture } from '@/dev/testkit/fixtures/sessionFixtures';
import { createMachineFixture } from '@/dev/testkit/fixtures/machineFixtures';
import { createServerFetchWithReachabilityProbe } from '@/dev/testkit/mocks/serverFetch';
import { createTextModuleMock } from '@/dev/testkit/mocks/text';
import type { Session } from '@/sync/domains/state/storageTypes';

vi.mock('@/text', () => createTextModuleMock({
    translate: (key, params) => key === 'status.lastSeen' ? `${key} ${params?.time}` : key,
}));
vi.mock('expo-router', async () => {
    const { createExpoRouterMock } = await import('@/dev/testkit/mocks/router');
    return createExpoRouterMock().module;
});
vi.mock('@react-navigation/native', async () => {
    const { createReactNavigationNativeMock } = await import('@/dev/testkit/mocks/reactNavigation');
    return createReactNavigationNativeMock();
});
vi.mock('react-native', async () => {
    const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
    return createReactNativeWebMock({
        SectionList: ({ sections, renderItem, renderSectionHeader }: {
            sections: Array<{ key: string; title: string; data: Session[] }>;
            renderItem: (info: { item: Session; index: number; section: { key: string; title: string; data: Session[] } }) => React.ReactNode;
            renderSectionHeader: (info: { section: { key: string; title: string; data: Session[] } }) => React.ReactNode;
        }) => React.createElement('SectionList', null, sections.map((section) => React.createElement(React.Fragment,
            { key: section.key }, renderSectionHeader({ section }), section.data.map((item, index) =>
                React.createElement(React.Fragment, { key: `${item.serverId}:${item.id}` }, renderItem({ item, index, section })))))),
    });
});
vi.mock('@shopify/flash-list', async () => {
    const { createCapturingFlashListMock } = await import('@/dev/testkit/mocks/flashList');
    return createCapturingFlashListMock({ memoizeItems: true }).module;
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('@/modal', async () => {
    const { createModalModuleMock } = await import('@/dev/testkit/mocks/modal');
    return createModalModuleMock().module;
});

import { router } from 'expo-router';
import { Modal } from '@/modal';
import { TokenStorage } from '@/auth/storage/tokenStorage';
import { storage } from '@/sync/domains/state/storage';
import { settingsDefaults } from '@/sync/domains/settings/settings';
import { profileDefaults } from '@/sync/domains/profiles/profile';
import { buildSessionListRenderableFromSession } from '@/sync/domains/session/listing/sessionListRenderable';
import { setActiveServerId, upsertServerProfile } from '@/sync/domains/server/serverProfiles';
import { readSessionNavigationCursor, resetSessionNavigationCursorForTests } from '@/sync/domains/session/navigation/sessionNavigationCursorStore';
import { sync } from '@/sync/sync';
import { Encryption } from '@/sync/encryption/encryption';
import * as runtimeFetch from '@/utils/system/runtimeFetch';

let serverA: ReturnType<typeof upsertServerProfile>;
let serverB: ReturnType<typeof upsertServerProfile>;
function archived(id: string, machineId = 'machine-a', path = '/home/test/alpha', archivedAt = 100): Session {
    return createSessionFixture({ id, serverId: serverA.id, archivedAt, updatedAt: 1000 - archivedAt, presence: 0,
        metadata: { name: id, machineId, path, homeDir: '/home/test', host: 'same-host' } });
}
function putSessions(rows: Session[]) {
    storage.setState({ sessions: Object.fromEntries(rows.map((row) => [row.id, row])) });
}
function button(root: ReactTestInstance, label: string) {
    const found = root.findAll((node) => node.props.accessibilityLabel === label && typeof node.props.onPress === 'function')[0];
    if (!found) throw new Error(`Missing button ${label}`);
    return found;
}
function list(root: ReactTestInstance) {
    return root.findByType('FlashList');
}
function visibleIds() { return readSessionNavigationCursor()?.entries.map((entry) => entry.sessionKey) ?? []; }

// Real store, grouping, navigation publisher and sync. Only native presentation, auth persistence and HTTP are boundaries.
describe('Archived sessions route', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.mocked(router.push).mockClear();
        vi.mocked(Modal.alert).mockReset();
        resetSessionNavigationCursorForTests();
        serverA = upsertServerProfile({ serverUrl: 'https://archive-tree-a.example', name: 'Archive A' });
        serverB = upsertServerProfile({ serverUrl: 'https://archive-tree-b.example', name: 'Archive B' });
        setActiveServerId(serverA.id);
        storage.setState({ ...storage.getInitialState(), isDataReady: true, settings: settingsDefaults,
            profile: { ...profileDefaults, id: 'me' } });
        // Supply the authentication boundary without starting the whole app's background sync lifecycle.
        Object.assign(sync, { credentials: { token: 'archive-test-token', secret: 'archive-test-secret' },
            encryption: Encryption.createWithoutKeyMaterial(), archivedSessionListNextCursor: null,
            archivedSessionListHasMore: true, fetchMoreArchivedSessionsInFlight: null });
        vi.spyOn(TokenStorage, 'getCredentialsForServerUrl').mockResolvedValue({ token: 'archive-test-token' });
        const fetch = createServerFetchWithReachabilityProbe(async () => Response.json({ sessions: [], hasNext: false, nextCursor: null }));
        vi.spyOn(runtimeFetch, 'runtimeFetch').mockImplementation(async (input, init) => {
            const response = await fetch(input, init);
            if (!(response instanceof Response)) throw new Error('Expected HTTP response');
            return response;
        });
        storage.setState({ machineListByServerId: { [serverA.id]: [
            createMachineFixture({ id: 'machine-a', metadata: { ...createMachineFixture().metadata!, displayName: 'Machine A', homeDir: '/home/test', host: 'same-host' } }),
            createMachineFixture({ id: 'machine-b', metadata: { ...createMachineFixture().metadata!, displayName: 'Machine B', homeDir: '/home/test', host: 'same-host' } }),
        ] } });
    });

    it('defaults to expanded machine → real checkout groups and publishes only visible session rows', async () => {
        putSessions([archived('old', 'machine-a', '/home/test/alpha', 10), archived('new'),
            archived('beta', 'machine-a', '/home/test/beta'), archived('other', 'machine-b')]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        expect(button(screen.root, 'Machine A').props.accessibilityState).toEqual({ expanded: true });
        expect(button(screen.root, '~/alpha').props.accessibilityRole).toBe('button');
        expect(visibleIds()).toEqual(['new', 'old', 'beta', 'other'].map((id) => `${serverA.id}:${id}`));
        await pressTestInstanceAsync(button(screen.root, '~/beta'));
        expect(screen.root.findAll((node) => node.props.testID === `archived-session:${serverA.id}:beta`)).toHaveLength(0);
        expect(visibleIds()).toEqual(['new', 'old', 'other'].map((id) => `${serverA.id}:${id}`));
        await pressTestInstanceAsync(button(screen.root, 'Machine A'));
        expect(screen.root.findAll((node) => node.props.testID === `archived-session:${serverA.id}:new`)).toHaveLength(0);
        await pressTestInstanceAsync(button(screen.root, 'Machine A'));
        expect(button(screen.root, '~/beta').props.accessibilityState).toEqual({ expanded: false });
        expect(visibleIds()).toEqual(['new', 'old', 'other'].map((id) => `${serverA.id}:${id}`));
    });

    it('keeps directory folds across cache hydration and append, without merging identical IDs across servers', async () => {
        const cached = archived('same');
        const remote = { ...cached, serverId: serverB.id, metadata: { ...cached.metadata!, name: 'Remote same' } };
        storage.setState({ sessionListViewDataByServerId: {
            [serverA.id]: [{ type: 'session', serverId: serverA.id, session: buildSessionListRenderableFromSession(cached) }],
            [serverB.id]: [{ type: 'session', serverId: serverB.id, session: buildSessionListRenderableFromSession(remote) }],
        }, machineListByServerId: { ...storage.getState().machineListByServerId,
            [serverB.id]: [createMachineFixture({ id: 'machine-a', metadata: { ...createMachineFixture().metadata!, displayName: 'Remote machine', homeDir: '/home/test' } })] } });
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        expect(screen.getTextContent()).toContain('Remote same');
        expect(visibleIds()).toEqual([`${serverA.id}:same`, `${serverB.id}:same`]);
        const directory = screen.root.findAll((node) => node.props.accessibilityLabel === '~/alpha' && typeof node.props.onPress === 'function')[0];
        await pressTestInstanceAsync(directory);
        await act(async () => putSessions([cached, archived('appended'), archived('other', 'machine-b')]));
        expect(screen.getTextContent()).not.toContain('appended');
        expect(screen.getTextContent()).toContain('Remote same');
        expect(button(screen.root, 'Machine A').props.accessibilityState.expanded).toBe(true);
        await pressTestInstanceAsync(button(screen.root, 'Remote same'));
        expect(router.push).toHaveBeenCalledWith(`/session/same?serverId=${serverB.id}`);
    });

    it('groups inactive sessions by machine and checkout with independent folds and latest activity first', async () => {
        storage.setState({ settings: { ...settingsDefaults, hideInactiveSessions: true,
            pinnedSessionKeysV1: [`${serverA.id}:hidden`] }, sessionOrganizationPinsBySessionKey: {
                [`${serverA.id}:pinned`]: { sessionId: 'pinned', sortKey: null, pinnedAt: 1 },
                [`${serverB.id}:hidden`]: { sessionId: 'hidden', sortKey: null, pinnedAt: 1 },
            } });
        const baseline = Date.UTC(2026, 11, 17, 7, 12, 30);
        const inactive = (id: string, activityOffset: number, machine = 'machine-a', path = '/home/test/alpha') =>
            ({ ...archived(id, machine, path), archivedAt: null, active: false,
                activeAt: baseline + activityOffset * 1000, updatedAt: baseline + (2000 - activityOffset) * 1000 });
        putSessions([archived('archived'), inactive('pinned', 500), inactive('other', 400, 'machine-b'),
            inactive('beta', 300, 'machine-a', '/home/test/beta'), inactive('older', 100), inactive('hidden', 200),
            { ...inactive('active', 600), active: true }]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        const expectVisible = (...ids: string[]) => expect(visibleIds()).toEqual(ids.map(id => `${serverA.id}:${id}`));
        expect(screen.getTextContent()).toContain('settingsFeatures.hiddenInactiveSessionsSectionTitle');
        expectVisible('hidden', 'older', 'beta', 'other', 'archived');
        for (const label of ['sessionInfo.unarchiveSession', 'sessionInfo.deleteSession']) {
            expect(button(screen.root, 'hidden').findAll(node => node.props.accessibilityLabel === label)).toHaveLength(0);
        }
        await pressTestInstanceAsync(button(screen.root, '~/alpha'));
        expectVisible('beta', 'other', 'archived');
        await pressTestInstanceAsync(button(screen.root, 'Machine A'));
        expectVisible('other', 'archived');
        await pressTestInstanceAsync(button(screen.root, 'Machine A'));
        expectVisible('beta', 'other', 'archived');
        await pressTestInstanceAsync(button(screen.root, '~/alpha'));
        expectVisible('hidden', 'older', 'beta', 'other', 'archived');
        await pressTestInstanceAsync(button(screen.root, 'hidden'));
        expect(router.push).toHaveBeenCalledWith(`/session/hidden?serverId=${serverA.id}`);
    });

    it('shows the last activity from summaries, keeps unknown times last, and preserves archive dates', async () => {
        const activeAt = Date.UTC(2026, 11, 17, 8, 30, 15);
        const archivedAt = activeAt + 600_000;
        const stopped = { ...archived('stopped'), active: false, archivedAt: null, activeAt, updatedAt: activeAt + 30_000 };
        storage.setState({
            settings: { ...settingsDefaults, hideInactiveSessions: true },
            sessionListViewDataByServerId: {
                [serverA.id]: [{ type: 'session', session: buildSessionListRenderableFromSession(stopped) }],
            },
        });
        putSessions([{ ...stopped, id: 'unknown', activeAt: 0, updatedAt: archivedAt },
            { ...stopped, id: 'archived', archivedAt }]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        const text = screen.getTextContent();
        expect(text).toContain(`status.lastSeen ${new Date(activeAt).toLocaleString()}`);
        expect(text).toContain('status.lastSeen status.unknown');
        expect(text).toContain(new Date(archivedAt).toLocaleString());
        expect(visibleIds()).toEqual(['stopped', 'unknown', 'archived'].map(id => `${serverA.id}:${id}`));
    });

    it('shows inactive summaries before opening a session and reconciles full records by server', async () => {
        const stopped = { ...archived('stopped'), archivedAt: null, active: false };
        const pinned = { ...stopped, id: 'pinned' };
        const summary = (session: Session) => ({ type: 'session' as const, session: buildSessionListRenderableFromSession(session) });
        storage.setState({
            settings: { ...settingsDefaults, hideInactiveSessions: true },
            sessionOrganizationPinsBySessionKey: {
                [`${serverA.id}:pinned`]: { sessionId: 'pinned', sortKey: null, pinnedAt: 1 },
            },
            sessionListViewDataByServerId: {
                [serverA.id]: [summary(stopped), summary(pinned), summary({ ...stopped, id: 'running', active: true })],
                [serverB.id]: [summary({ ...stopped, serverId: serverB.id })],
            },
        });
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        const expectOnlyRemote = () => {
            // The navigation cursor is intentionally absent with only one card.
            const cards = screen.root.findAll(node => node.props.testID?.startsWith('archived-session:')
                && typeof node.props.onPress === 'function');
            expect(cards.map(card => card.props.testID)).toEqual([`archived-session:${serverB.id}:stopped`]);
        };
        expect(visibleIds().sort()).toEqual([`${serverA.id}:stopped`, `${serverB.id}:stopped`]);
        await act(async () => putSessions([stopped]));
        expect(visibleIds().sort()).toEqual([`${serverA.id}:stopped`, `${serverB.id}:stopped`]);
        await act(async () => putSessions([{ ...stopped, active: true }]));
        expectOnlyRemote();
        await act(async () => putSessions([archived('stopped')]));
        expect(visibleIds()).toEqual([`${serverB.id}:stopped`, `${serverA.id}:stopped`]);
        await pressTestInstanceAsync(button(screen.root, 'Machine A'));
        expectOnlyRemote();
    });

    it('normalizes checkout separators and uses retired replacements only within the same server', async () => {
        storage.setState({ machineListByServerId: { [serverA.id]: [
            createMachineFixture({ id: 'retired', revokedAt: 1, replacedByMachineId: 'replacement' }),
            createMachineFixture({ id: 'replacement', metadata: { ...createMachineFixture().metadata!, displayName: 'Replacement', homeDir: 'C:\\Users\\test' } }),
        ] } });
        putSessions([archived('windows', 'retired', '~\\checkout\\'), archived('normalized', 'replacement', 'C:/Users/test/checkout')]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        expect(button(screen.root, 'Replacement')).toBeDefined();
        expect(screen.root.findAll((node) => node.props.accessibilityLabel === '~/checkout' && typeof node.props.onPress === 'function')).toHaveLength(1);
    });

    it('shows unknown machine/path without inventing a host group or archive timestamp', async () => {
        putSessions([createSessionFixture({ id: 'unknown', serverId: serverA.id, archivedAt: 100, metadata: null }),
            archived('known')]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        expect(button(screen.root, 'machine.unknownMachine')).toBeDefined();
        expect(button(screen.root, 'machine.unknownPath')).toBeDefined();
    });

    it('retains cached rows on an invalid cursor and offers a first-page retry, including an empty list', async () => {
        putSessions([archived('cached'), archived('cached-two')]);
        let reads = 0;
        vi.mocked(runtimeFetch.runtimeFetch).mockImplementation(async () => {
            reads += 1;
            if (reads === 1) return Response.json({ sessions: [], hasNext: true, nextCursor: 'cursor_v1_missing' });
            if (reads === 2) return Response.json({ error: 'Invalid cursor format' }, { status: 400 });
            return Response.json({ sessions: [], hasNext: false, nextCursor: null });
        });
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        await act(async () => { await list(screen.root).props.onEndReached(); });
        await vi.waitFor(() => expect(screen.getTextContent()).toContain('common.retry'));
        expect(screen.getTextContent()).toContain('cached');
        await pressTestInstanceAsync(button(screen.root, 'common.retry'));
        expect(String(vi.mocked(runtimeFetch.runtimeFetch).mock.calls.at(-1)?.[0])).not.toContain('cursor=');
        expect(screen.getTextContent()).not.toContain('common.retry');
    });

    it('keeps group rows stable on machine heartbeats and detection updates, but refreshes changed labels', async () => {
        putSessions([archived('one'), archived('two')]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        const previousRows = list(screen.root).props.data;
        const machines = storage.getState().machineListByServerId[serverA.id]!;
        await act(async () => storage.setState({ machineListByServerId: { [serverA.id]: machines.map((machine) => ({
            ...machine, activeAt: machine.activeAt + 100, metadataVersion: machine.metadataVersion + 1,
            metadata: { ...machine.metadata!, happierCliVersion: 'new-detection' },
        })) } }));
        expect(list(screen.root).props.data).toBe(previousRows);
        await act(async () => storage.setState({ machineListByServerId: { [serverA.id]: machines.map((machine) => ({
            ...machine, metadata: { ...machine.metadata!, displayName: `${machine.id} renamed` },
        })) } }));
        expect(button(screen.root, 'machine-a renamed')).toBeDefined();
    });

    it('omits hidden inactive when disabled and exposes failed initial loading even without cached rows', async () => {
        putSessions([{ ...archived('inactive'), archivedAt: null }]);
        vi.mocked(runtimeFetch.runtimeFetch).mockResolvedValue(Response.json({ error: 'Unavailable' }, { status: 503 }));
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        await vi.waitFor(() => expect(button(screen.root, 'common.retry')).toBeDefined());
        expect(screen.root.findAll((node) => node.props.testID === `archived-session:${serverA.id}:inactive`)).toHaveLength(0);
        vi.mocked(runtimeFetch.runtimeFetch).mockResolvedValue(Response.json({ sessions: [], hasNext: false, nextCursor: null }));
        await pressTestInstanceAsync(button(screen.root, 'common.retry'));
        expect(screen.getTextContent()).not.toContain('common.retry');
    });

    it('stops wheel propagation through the virtualized list boundary', async () => {
        putSessions([archived('one')]);
        const Screen = (await import('@/app/(app)/session/archived')).default;
        const screen = await renderScreen(<Screen />);
        const stopPropagation = vi.fn();
        list(screen.root).props.overrideProps.onWheel({ stopPropagation });
        expect(stopPropagation).toHaveBeenCalledTimes(1);
    });
});
