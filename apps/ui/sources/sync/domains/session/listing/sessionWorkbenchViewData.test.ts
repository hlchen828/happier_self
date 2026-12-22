import { describe, expect, it } from 'vitest';

import { createSessionMessagesFixture } from '@/dev/testkit/fixtures/transcriptFixtures';
import { createSessionFixture } from '@/dev/testkit';
import { buildInboxSessionState, hasInboxSessionContent, type InboxSessionState } from '@/hooks/inbox/buildInboxSessionState';
import type { Session } from '@/sync/domains/state/storageTypes';
import type { SessionPendingRequest } from '@/sync/domains/session/pending/listPendingSessionRequests';

import { buildSessionWorkbenchViewData, selectWorkbenchRows, holdSessionWorkbenchOrderWhileFocused, type SessionWorkbenchRow } from './sessionWorkbenchViewData';

import { buildWorkbenchProjects, projectChanges } from './workbenchProjects';
import { applyLocalSettings, localSettingsDefaults } from '@/sync/domains/settings/localSettings';

function source(sessions: readonly Session[]): InboxSessionState {
    return {
        reviewSessions: [],
        sessionsNeedingAttention: [],
        markAllReadTargets: [],
        sessionByKey: new Map(sessions.map((session) => [
            `${session.serverId}:${session.id}`,
            { serverId: session.serverId ?? null, sessionId: session.id, session },
        ])),
    };
}

function pending(id: string, createdAt: number | null): SessionPendingRequest {
    return { id, createdAt, kind: 'permission', tool: 'Bash', arguments: { command: 'yarn test' } };
}

function attention(state: InboxSessionState, session: Session, requests: readonly SessionPendingRequest[]) {
    state.sessionsNeedingAttention.push({
        key: `${session.serverId}:${session.id}`,
        serverId: session.serverId ?? null,
        sessionId: session.id,
        session,
        reason: 'permission_required',
        pendingPermissions: requests,
        pendingUserActions: [],
    });
}

function fixture(id: string, activity: number, serverId = 'relay-a') {
    return createSessionFixture({ id, serverId, active: true, meaningfulActivityAt: activity });
}

describe('workbench project review', () => {
    const scope = { accountId: 'person', serverId: 'relay-a' };
    function task(id: string, status = 'complete') {
        const session = fixture(id, 20);
        Object.assign(session.metadata!, { sessionWorkStateV1: { v: 1, backendId: 'agent', updatedAt: 20,
            items: [{ id: '1', kind: 'task', origin: 'vendor', status, title: 'Deliver', updatedAt: 20 }] } });
        return session;
    }
    function rows(...sessions: Session[]) {
        return buildSessionWorkbenchViewData({ state: source(sessions), serverId: scope.serverId, includeHistory: true });
    }
    it('uses machine and directory, skips the supervisor and flags missing evidence', () => {
        const b = task('b'); b.metadata!.machineId = 'other';
        const c = fixture('unknown', 1); c.metadata!.path = '';
        const supervisor = fixture('supervisor', 1);
        Object.assign(supervisor.metadata!, { supervisionSessionV1: true });
        const result = buildWorkbenchProjects(rows(task('a'), task('d', 'blocked'), b, fixture('old', 2), c,
            supervisor, fixture('runtime', 1), fixture('other', 1, 'relay-b')), scope, 'runtime');
        expect(result.ungrouped).toBe(1);
        expect(result.projects).toHaveLength(2);
        expect(result.projects[0]).toMatchObject({ count: 3, status: 'blocked', total: 2, done: 1, percent: null, unknownSessions: 1 });
        expect(result.projects[1]).toMatchObject({ count: 1, percent: 100, status: 'review' });
    });
    it('accepts only the reviewed account, membership and work, independent of presence and reading', () => {
        const a = task('a'); const b = task('b');
        const project = buildWorkbenchProjects(rows(a, b), scope).projects[0];
        const settings = applyLocalSettings(localSettingsDefaults, { projectReviews: { [project.key]: project.revision } });
        const review = (items: SessionWorkbenchRow[], accountId = scope.accountId) => buildWorkbenchProjects(items,
            { ...scope, accountId }, null, settings.projectReviews).projects[0].status;
        a.activeAt += 12; a.lastViewedSessionSeq = 9;
        expect(review(rows(b, a))).toBe('accepted');
        expect(review(rows(a, b), 'other')).toBe('review');
        expect(review(rows(a))).toBe('review');
        expect(review(rows(a, task('b', 'active')))).not.toBe('accepted');
        expect(review(rows(a, b).map(row => ({ ...row, status: 'working' })))).toBe('working');
        expect(review(rows(a, b).map(row => ({ ...row, status: 'failed' })))).toBe('failed');
        b.seq++;
        expect(review(rows(a, b))).toBe('review');
        b.accessLevel = 'view';
        expect(buildWorkbenchProjects(rows(a, b), scope).projects[0].canReview).toBe(false);
    });
    it('withholds review for unresolved membership, cancelled turns and pending requests', () => {
        const ungrouped = fixture('cold', 0); ungrouped.metadata = null;
        const a = task('a');
        const incomplete = buildWorkbenchProjects(rows(a, ungrouped), scope).projects[0];
        expect(incomplete.canReview).toBe(false);
        expect(incomplete.percent).toBeNull();
        a.latestTurnStatus = 'cancelled';
        expect(buildWorkbenchProjects(rows(a), scope).projects[0].canReview).toBe(false);
        a.latestTurnStatus = 'completed';
        a.pendingPermissionRequestCount = 1;
        expect(buildWorkbenchProjects(rows(a), scope).projects[0].canReview).toBe(false);
    });
    it('announces transitions only once and never reads a path or title', () => {
        const list = (status: string) => buildWorkbenchProjects(rows(task('a', status)), scope).projects;
        const prior = list('pending'); const blocked = list('blocked');
        expect(projectChanges(null, blocked)).toEqual([]);
        expect(projectChanges(prior, blocked)).toEqual(['blocked']);
        expect(projectChanges(blocked, list('blocked'))).toEqual([]);
        expect(projectChanges(blocked, list('complete'))).toEqual(['review']);
    });
});

function publishProcessing(session: Session, ids: string[]) {
    session.agentState = { supervision: {
        supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime',
        processingRequestIds: ids,
    } };
}

describe('buildSessionWorkbenchViewData', () => {
    it('holds the focused card in place while adopting fresh results and new sessions', () => {
        const first = fixture('first', 10);
        const second = fixture('second', 20);
        const before = buildSessionWorkbenchViewData({ state: source([first, second]), serverId: 'relay-a' });
        const changed = { ...first, meaningfulActivityAt: 30 };
        const added = fixture('added', 40);
        const after = buildSessionWorkbenchViewData({ state: source([changed, second, added]), serverId: 'relay-a' });
        const held = holdSessionWorkbenchOrderWhileFocused(after, before, 'relay-a:second');
        expect(held.map((row) => 'sessionId' in row ? row.sessionId : null)).toEqual(['second', 'first', 'added']);
        const changedRow = held.find((row): row is SessionWorkbenchRow => 'sessionId' in row && row.sessionId === 'first');
        expect(changedRow?.session).toBe(changed);
        expect(holdSessionWorkbenchOrderWhileFocused(after, before, null)).toBe(after);
        expect(holdSessionWorkbenchOrderWhileFocused(after, before, 'relay-a:removed')).toBe(after);
    });
    it('keeps the focused card in its column when an earlier session leaves the view', () => {
        const a = fixture('a', 30);
        const b = fixture('b', 20);
        const c = fixture('c', 10);
        const before = buildSessionWorkbenchViewData({ state: source([a, b, c]), serverId: 'relay-a' });
        const after = buildSessionWorkbenchViewData({ state: source([b, c]), serverId: 'relay-a' });
        const held = holdSessionWorkbenchOrderWhileFocused(after, before, 'relay-a:b');
        expect(held.map((item) => item.key)).toEqual(['relay-a:a', 'relay-a:b', 'relay-a:c']);
        expect(held[0]).not.toHaveProperty('session');
        expect(held[1]).toBe(after[0]);
        expect(holdSessionWorkbenchOrderWhileFocused(after, held, 'relay-a:b').map((item) => item.key))
            .toEqual(['relay-a:a', 'relay-a:b', 'relay-a:c']);
        expect(holdSessionWorkbenchOrderWhileFocused(after, held, null)).toBe(after);
        expect(holdSessionWorkbenchOrderWhileFocused(after, held, 'relay-a:a')).toBe(after);
    });

    it('places human requests oldest first, followed by recent meaningful progress', () => {
        const recent = fixture('recent', 900);
        const quiet = fixture('quiet', 800);
        const olderRequest = fixture('older-request', 1000);
        const newerRequest = fixture('newer-request', 1100);
        const state = source([recent, quiet, newerRequest, olderRequest]);
        attention(state, olderRequest, [pending('old', 10), pending('just-arrived', 100)]);
        attention(state, newerRequest, [pending('new', 20)]);

        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        expect(rows.map((row) => row.sessionId)).toEqual(['older-request', 'newer-request', 'recent', 'quiet']);
        expect(rows[0].humanWaitAt).toBe(10);
        expect(rows.map((row) => row.needsHuman)).toEqual([true, true, false, false]);
    });

    it('does not infer a handled request merely from enabling takeover', () => {
        const session = fixture('waiting', 100);
        const state = source([session]);
        attention(state, session, [pending('request', 10)]);
        publishProcessing(session, []);
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0].needsHuman).toBe(true);
    });

    it('only removes the exact requests acknowledged as being processed by supervision', () => {
        const session = fixture('waiting', 100);
        const state = source([session]);
        attention(state, session, [pending('processing', 10), pending('human', 20)]);
        publishProcessing(session, ['processing']);
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        expect(rows[0].needsHuman).toBe(true);
        expect(rows[0].humanWaitAt).toBe(20);
        publishProcessing(session, ['processing', 'human']);
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0].needsHuman).toBe(false);
    });

    it('consumes the target published processing state, but not a disabled or unsupported grant', () => {
        const session = fixture('waiting', 100);
        session.agentState = { supervision: {
            supported: true, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime',
            processingRequestIds: ['processing'],
        } };
        const state = source([session]);
        attention(state, session, [pending('processing', 10)]);
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0].needsHuman).toBe(false);
        session.agentState = { supervision: {
            supported: true, enabled: false, supervisorSessionId: null, supervisorRuntimeId: null,
            processingRequestIds: ['processing'],
        } };
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0].needsHuman).toBe(true);
        session.agentState = { supervision: {
            supported: false, enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime',
            processingRequestIds: ['processing'],
        } };
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0].needsHuman).toBe(true);
    });

    it('orders summary-only requests by observed wait until exact request times arrive', () => {
        const older = { ...fixture('z-older', 500), pendingRequestObservedAt: 10 };
        const newer = { ...fixture('a-newer', 900), pendingRequestObservedAt: 30 };
        const hydrated = { ...fixture('middle', 100), pendingRequestObservedAt: 80 };
        const state = source([newer, hydrated, older]);
        attention(state, older, []);
        attention(state, newer, []);
        attention(state, hydrated, [pending('exact', 20)]);
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        expect(rows.map(row => [row.sessionId, row.humanWaitAt])).toEqual([['z-older', 10], ['middle', 20], ['a-newer', 30]]);
    });

    it('keeps unknown request time after known time rather than inventing it from activity', () => {
        const unknown = fixture('unknown', 1);
        const known = fixture('known', 100);
        const state = source([unknown, known]);
        attention(state, unknown, [pending('unknown-time', null)]);
        attention(state, known, [pending('known-time', 10)]);
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        expect(rows.map((row) => row.sessionId)).toEqual(['known', 'unknown']);
        expect(rows[1].humanWaitAt).toBeNull();
    });

    it('isolates the current Relay and excludes archives and idle unrelated sessions', () => {
        const here = fixture('same-id', 10);
        const other = fixture('same-id', 1000, 'relay-b');
        const archived = createSessionFixture({ id: 'archived', serverId: 'relay-a', active: true, archivedAt: 50 });
        const inactive = createSessionFixture({ id: 'inactive', serverId: 'relay-a', active: false });
        const state = source([here, other, archived, inactive]);
        expect(buildSessionWorkbenchViewData({ state, serverId: 'relay-a' }).map((row) => row.key)).toEqual(['relay-a:same-id']);
    });

    it('retains completed review sessions and orders them by the ready event, not a later update', () => {
        const ready = createSessionFixture({ id: 'ready', serverId: 'relay-a', active: false, latestReadyEventAt: 10, updatedAt: 1000 });
        const state = source([ready]);
        state.reviewSessions.push({ key: 'relay-a:ready', serverId: 'relay-a', sessionId: 'ready', session: ready, reason: 'ready' });
        const [row] = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        expect(row.needsHuman).toBe(true);
        expect(row.humanWaitAt).toBe(10);
    });

    it('ignores heartbeat and unrelated update timestamps when sorting progress', () => {
        const older = fixture('older', 10);
        const newer = fixture('newer', 20);
        older.activeAt = 9999;
        older.updatedAt = 9999;
        expect(buildSessionWorkbenchViewData({ state: source([older, newer]), serverId: 'relay-a' }).map((row) => row.sessionId)).toEqual(['newer', 'older']);
    });
});


describe('workbench filters', () => {
    it('separates live grants, latest matching advice, human attention and historical sessions', () => {
        const a = fixture('a', 30);
        const b = fixture('b', 10);
        const c = { ...fixture('c', 10), active: false };
        publishProcessing(a, []);
        const state = source([a, b, c]);
        attention(state, a, [pending('confirm', 20)]);
        const decision = { id: 'valid', sessionId: a.id, machineId: a.metadata!.machineId!, project: a.metadata!.path,
            action: 'session.message.send', outcome: 'suggested' as const, ruleIds: [], summary: 'check', reason: 'why', at: 50 };
        const runtime = { state: 'running' as const, sessionId: 'supervisor', runtimeId: 'runtime', decisions: [
            { ...decision, id: 'wrong-machine', machineId: 'another', at: 70 },
            { ...decision, id: 'wrong-path', project: '/another', at: 65 }, decision,
            { ...decision, id: 'old', at: 35 }, { ...decision, id: 'b1', sessionId: 'b', at: 40 },
            { ...decision, id: 'b2', sessionId: 'b', outcome: 'executed' as const, at: 41 },
        ] };
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a', runtime, includeHistory: true });
        const selection = selectWorkbenchRows(rows, 'advice', null, null);
        expect(selection.rows.map(row => row.decision?.id)).toEqual(['valid']);
        expect(selection.counts).toMatchObject({ all: 2, pending: 1, human: 1, advice: 1, supervised: 1, history: 1, executed: 1 });
        expect(selectWorkbenchRows(rows, 'history', null, null).rows.map(row => row.sessionId)).toEqual(['c']);
        const resumed = rows.map(row => row.sessionId === 'c' ? { ...row, session: { ...row.session, active: true } } : row);
        const pinned = selectWorkbenchRows(resumed, 'history', null, null, new Set(['relay-a:c']));
        expect(pinned.rows.map(row => row.sessionId)).toEqual(['c']);
        expect(pinned.counts.history).toBe(0);
        const ignored = buildSessionWorkbenchViewData({ state, serverId: 'relay-a', runtime, ignored: new Set(['valid']) });
        expect(selectWorkbenchRows(ignored, 'advice', null, null).rows).toEqual([]);
        const restarted = buildSessionWorkbenchViewData({ state, serverId: 'relay-a', runtime: { ...runtime, runtimeId: 'new' } });
        expect(selectWorkbenchRows(restarted, 'supervised', null, null).rows).toEqual([]);
        expect(selectWorkbenchRows(restarted, 'advice', null, null).rows).toEqual([]);
    });

    it('shows inspection suggestions for stopped targets without implying takeover', () => {
        const a = { ...fixture('a', 30), active: false };
        const state = source([a]);
        const decision = { id: 'inspect', sessionId: a.id, machineId: a.metadata!.machineId!, project: a.metadata!.path,
            action: 'workbench.inspect', outcome: 'suggested' as const, ruleIds: [], summary: 'check', reason: 'why', at: 50 };
        const runtime = { state: 'running' as const, sessionId: 'supervisor', runtimeId: 'runtime', decisions: [decision] };
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a', runtime, includeHistory: true });
        expect(selectWorkbenchRows(rows, 'advice', null, null).counts).toMatchObject({ supervised: 0, advice: 1 });
    });

    it('routes a terminal API error to failed review and clears it on a later successful reply', () => {
        const a = createSessionFixture({ ...fixture('a', 100), seq: 4, lastViewedSessionSeq: 1, latestTurnStatus: 'completed',
            latestTurnStatusObservedAt: 100, latestReadyEventSeq: 4, latestReadyEventAt: 100 });
        function review(text: string, lastViewedSessionSeq = 1) {
            const message = { id: 'reply', kind: 'agent-text' as const, text, createdAt: 99, seq: 4, localId: null };
            const input = { sessions: [{ ...a, lastViewedSessionSeq }], nowMs: 100, sessionMessagesById: {
                a: createSessionMessagesFixture({ messagesById: { reply: message }, messageIdsOldestFirst: ['reply'] }),
            } };
            const state = buildInboxSessionState(input);
            expect(hasInboxSessionContent(input)).toBe(state.reviewSessions.length > 0);
            if (text.startsWith('API Error:')) expect.soft(state.markAllReadTargets).toEqual([]);
            return buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })[0]?.reviewReason;
        }
        expect(review('Finished')).toBe('ready');
        expect(review('API Error: 502 WorkBuddy: getaddrinfo ENOTFOUND example.invalid')).toBe('failed');
        expect(review('API Error: 502', 4)).toBe('failed');
        expect(review('Fixed API Error: 502')).toBe('ready');
    });

    it('does not mistake a connected idle session for a running task or an approval for completed work', () => {
        const idle = fixture('idle', 100);
        const running = createSessionFixture({ ...fixture('running', 100), latestTurnStatus: 'in_progress', latestTurnStatusObservedAt: 100, activeAt: 100 });
        const state = buildInboxSessionState({ sessions: [idle, running], nowMs: 100 });
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        const result = selectWorkbenchRows(rows, 'working', null, null);
        expect(result.rows.map(row => row.sessionId)).toEqual(['running']);
        expect(result.counts).toMatchObject({ all: 2, working: 1, pending: 0, failed: 0, ready: 0 });
    });

    it('warns only about simultaneous write requests for the same file on the same machine', () => {
        const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => fixture(id, 1));
        c.metadata = { ...c.metadata!, machineId: 'other' };
        const state = source([a, b, c, d]);
        const edit = { ...pending('edit', 20), tool: 'Edit', arguments: { file_path: '/Users/tester/project/src/main.ts' } };
        attention(state, a, [edit, { ...edit, id: 'again' }]);
        attention(state, c, [edit]);
        attention(state, d, [{ ...edit, tool: 'Read' }]);
        const overlapping = () => buildSessionWorkbenchViewData({ state, serverId: 'relay-a' })
            .filter(row => row.overlappingWrite).map(row => row.sessionId);
        expect(overlapping()).toEqual([]);
        attention(state, b, [{ ...edit, tool: 'Write', arguments: { file_path: '~/project/src/main.ts' } }]);
        expect(overlapping()).toEqual(['a', 'b']);
    });

    it('scopes counts to the machine and normalized checkout, retaining a focused draft when the request settles', () => {
        const a = fixture('a', 31);
        const b = fixture('b', 20);
        const c = fixture('c', 10);
        const d = fixture('d', 40);
        const e = fixture('e', 50);
        b.metadata = { ...b.metadata!, path: '~/project/' };
        c.metadata = { ...c.metadata!, machineId: 'other' };
        d.metadata = { ...d.metadata!, path: '/Users/tester/other' };
        const state = source([a, b, c, d, e]);
        attention(state, a, [pending('pending', 1)]);
        attention(state, c, [pending('pending', 2)]);
        attention(state, e, [pending('processing', 3)]);
        publishProcessing(e, ['processing']);
        state.reviewSessions.push({ key: 'relay-a:b', sessionId: b.id, serverId: 'relay-a', session: b, reason: 'ready' });
        const rows = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        const project = rows.find(row => row.sessionId === 'a')!.projectKey;
        expect(project).toBeTruthy();
        const byMachine = selectWorkbenchRows(rows, 'pending', null, 'relay-a:b', undefined, a.metadata!.machineId);
        expect(byMachine.counts).toMatchObject({ all: 4, pending: 1 });
        expect(byMachine.rows.map(row => row.sessionId)).toContain('b');
        expect(byMachine.matches.map(row => row.sessionId)).toEqual(['a']);
        const selection = selectWorkbenchRows(rows, 'pending', project, null);
        expect(selection.counts).toMatchObject({ all: 3, ready: 1, pending: 1, working: 0 });
        expect(selection.rows.map(row => row.sessionId)).toEqual(['a']);
        expect(selectWorkbenchRows(rows, 'ready', project, null).rows.map(row => row.sessionId)).toEqual(['b']);
        publishProcessing(a, ['pending']);
        const next = buildSessionWorkbenchViewData({ state, serverId: 'relay-a' });
        const pinned = selectWorkbenchRows(next, 'pending', project, 'relay-a:a');
        expect(pinned.counts.pending).toBe(0);
        expect(pinned.rows.map(row => row.status)).toEqual(['supervising']);
        expect(selectWorkbenchRows(next, 'pending', project, null).rows).toHaveLength(0);
        expect(selectWorkbenchRows(next, 'pending', project, 'relay-a:c').rows).toHaveLength(0);
    });
});
