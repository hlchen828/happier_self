import { describe, expect, it } from 'vitest';
import { createSessionFixture } from '@/dev/testkit/fixtures/sessionFixtures';
import { createMachineFixture } from '@/dev/testkit/fixtures/machineFixtures';
import { buildMachineDisplayRenderableFromMachine } from '@/sync/domains/machines/machineDisplayRenderable';
import { buildArchivedSessionListViewData, resolveArchivedScreenSessions, type ArchivedScreenSession } from './archivedSessionListViewData';
import { buildSessionListRenderableFromSession } from './sessionListRenderable';

function session(id: string, machineId: string | undefined, path: string | undefined, archivedAt = 1, serverId = 'a') {
    return createSessionFixture({ id, serverId, archivedAt,
        metadata: { machineId, path: path ?? '', homeDir: '/home/test', host: 'same-host' } });
}
function build(sessions: ArchivedScreenSession[], collapsedKeys: ReadonlySet<string> = new Set()) {
    return buildArchivedSessionListViewData({ section: 'archive', sessions, collapsedKeys, machinesByServerId: {},
        unknownMachineTitle: 'Unknown machine', unknownPathTitle: 'Unknown path' });
}

describe('archive-only listing model', () => {
    it('sorts machines/directories stably and each checkout by real archivedAt, breaking ties by ID', () => {
        const rows = build([session('a', 'z', '/work/z', 50), session('old', 'a', '/work/a', 1),
            session('a-tie', 'a', '/work/a', 100), session('z-tie', 'a', '/work/a', 100),
            session('b-dir', 'a', '/work/b', 500)]);
        expect(rows.filter((row) => row.type === 'session').map((row) => row.session.id))
            .toEqual(['z-tie', 'a-tie', 'old', 'b-dir', 'a']);
    });

    it('does not group by host or basename and isolates reused machine/session IDs by server', () => {
        const rows = build([session('same', 'm', '/one/checkout'), session('two', 'm', '/two/checkout'),
            session('same', 'm', '/one/checkout', 1, 'b'), session('unknown', undefined, undefined)]);
        expect(rows.filter((row) => row.type === 'machine')).toHaveLength(3);
        expect(rows.filter((row) => row.type === 'directory')).toHaveLength(4);
        expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
        expect(rows.filter((row) => row.type === 'session').map((row) => row.key)).toContain('b:same');
        expect(rows).toContainEqual(expect.objectContaining({ type: 'directory', title: 'Unknown path' }));
    });

    it('normalizes real checkout paths, never substitutes the repository root, and retains nested folds', () => {
        const one = session('one', 'm', '~/checkout/');
        one.metadata = { ...one.metadata!, sessionRepositoryV1: { v: 1, machineId: 'm',
            rootPath: '/main-repository', worktreePath: '/home/test/checkout' } };
        const two = session('two', 'm', '/home/test/checkout');
        const rows = build([one, two]);
        const directory = rows.find((row) => row.type === 'directory')!;
        const machine = rows.find((row) => row.type === 'machine')!;
        expect(rows.filter((row) => row.type === 'directory')).toHaveLength(1);
        expect(build([one, two], new Set([directory.key, machine.key]))).toEqual([
            expect.objectContaining({ type: 'machine', collapsed: true }),
        ]);
        expect(build([one, two], new Set([directory.key])).map((row) => row.type)).toEqual(['machine', 'directory']);
    });

    it('resolves retired machines through same-server replacements, never through another server', () => {
        const retired = buildMachineDisplayRenderableFromMachine(createMachineFixture({ id: 'retired', replacedByMachineId: 'live', metadata: null }));
        const live = buildMachineDisplayRenderableFromMachine(createMachineFixture({ id: 'live', metadata: { ...createMachineFixture().metadata!, displayName: 'Live' } }));
        const rows = buildArchivedSessionListViewData({ section: 'archive', sessions: [session('a', 'retired', '/checkout'),
            session('b', 'retired', '/checkout', 1, 'b')], collapsedKeys: new Set(),
            machinesByServerId: { a: { retired, live }, b: { retired } },
            unknownMachineTitle: 'Unknown machine', unknownPathTitle: 'Unknown path' });
        expect(rows.flatMap((row) => row.type === 'machine' ? [row.title] : [])).toEqual(['Live', 'retired']);
    });

    it('uses full hydration to dedupe and remove restored summaries without deleting another server copy', () => {
        const cached = session('same', 'm', '/checkout');
        const row = { type: 'session' as const, session: buildSessionListRenderableFromSession(cached) };
        const restored = { ...cached, archivedAt: null, active: false };
        const params = { listsByServerId: { a: [row], b: [row] }, pinnedSessionKeys: new Set<string>(), hideInactiveSessions: true };
        expect(resolveArchivedScreenSessions({ ...params, fullSessions: [restored] })).toEqual({
            archivedSessions: [{ ...row.session, serverId: 'b' }], hiddenInactiveSessions: [restored],
        });
        const updated = { ...cached, archivedAt: 50 };
        expect(resolveArchivedScreenSessions({ ...params, listsByServerId: { a: [row] }, fullSessions: [updated] }))
            .toEqual({ archivedSessions: [updated], hiddenInactiveSessions: [] });
    });

    it('never uses activity, creation or update time to sort unknown archive times', () => {
        const unknown = { ...session('unknown', 'm', '/checkout'), archivedAt: undefined, updatedAt: 999999 };
        const known = session('known', 'm', '/checkout', 1);
        expect(build([unknown, known]).filter((row) => row.type === 'session').map((row) => row.session.id))
            .toEqual(['known', 'unknown']);
    });
});
