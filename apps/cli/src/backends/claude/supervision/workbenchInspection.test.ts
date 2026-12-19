import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1, type SessionSummary } from '@happier-dev/protocol';
import { supervisionInspectDecisionId, type SupervisionInspectRequestV1 } from '@happier-dev/protocol/socketRpc';
import { openDecisionJournal } from '@/daemon/supervision/supervisionCases';
import { SupervisionExperience } from '@/daemon/supervision/supervisionExperience';
import { withTempDir } from '@/testkit/fs/tempDir';
import { claudeCatalogProcessFixture } from '../preflight/claudeCatalogProcessFixture.testkit';
import { createWorkbenchInspection } from './workbenchInspection';

afterEach(() => vi.unstubAllEnvs());
const key = { sessionId: 'supervisor', runtimeId: 'runtime', requestId: '1813ecd3-9789-4b15-845b-7277765432da' };
const inspect: SupervisionInspectRequestV1['inspect'] = { ...key, targets: [
    { sessionId: 'target-A', machineId: 'machine-A', project: '/private', status: 'ready', summary: 'summary-A' },
    { sessionId: 'target-B', machineId: 'machine-B', project: null, status: 'failed', summary: 'summary-B' },
] };

async function fixture(cwd: string, reply: string | null, authorize?: () => Promise<boolean>) {
    const executable = join(cwd, 'claude.js');
    const log = join(cwd, 'transport.jsonl');
    await writeFile(executable, claudeCatalogProcessFixture);
    vi.stubEnv('HAPPIER_CLAUDE_PATH', executable);
    const sessions = new Map<string, SessionSummary>();
    for (const { sessionId, machineId, project } of inspect.targets) sessions.set(sessionId, {
        id: sessionId, machineId, path: project ?? undefined, share: null, archivedAt: null, encryption: { type: 'plain' },
        createdAt: 0, updatedAt: 0, active: false, activeAt: 0,
    });
    const controller = new AbortController();
    const open = () => openDecisionJournal({ root: cwd, accountId: 'owner', machineId: 'host', encryption: { type: 'legacy', secret: new Uint8Array(32) } });
    const journal = await open();
    const experience = new SupervisionExperience({ ...DEFAULT_SUPERVISION_SETTINGS_V1, mode: 'autonomous', rules: 'unrelated rules' }, journal.history);
    const publications: Array<{ requestId?: string; decisions: number }> = [];
    let cancellationAfterResult: 'accepted' | 'rejected' | undefined;
    const inspection = createWorkbenchInspection({ cwd, authorize, modelId: 'fixture-model', signal: controller.signal,
        envOverlay: { ANTHROPIC_API_KEY: 'fixture-key', HAPPIER_E2E_FAKE_CLAUDE_LOG: log, HAPPIER_E2E_CATALOG_COMMANDS: '[]',
            ...(reply === null ? { HAPPIER_E2E_FAKE_CLAUDE_HANG: '1' } : { HAPPIER_E2E_FAKE_CLAUDE_RESULT: reply }) },
        currentSession: id => sessions.get(id), experience, journal, publish: () => {
            publications.push({ requestId: inspection.requestId, decisions: experience.decisions.length });
            // A status subscriber could send cancel before the journal write has settled.
            if (experience.decisions.some(d => d.outcome === 'suggested')) {
                try { inspection.request({ cancelInspect: key }); cancellationAfterResult = 'accepted'; }
                catch { cancellationAfterResult = 'rejected'; }
            }
        },
    });
    return { controller, sessions, experience, inspection, open, publications, cancellationAfterResult: () => cancellationAfterResult,
        events: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

it('rejects a changed, foreign, archived, shared or supervisor target before launching any model', async () => {
    await withTempDir('inspection-', async cwd => {
        const { inspection, sessions, events } = await fixture(cwd, '');
        const row = sessions.get('target-B')!;
        for (const changes of [{ machineId: 'new' }, { path: '/moved' }, { archivedAt: 1 }, { supervisionSessionV1: true },
            { share: { accessLevel: 'edit', canApprovePermissions: true } }]) {
            sessions.set(row.id, { ...row, ...changes });
            expect(() => inspection.request({ inspect })).toThrow();
        }
        sessions.delete(row.id);
        expect(() => inspection.request({ inspect })).toThrow();
        await expect(events()).rejects.toMatchObject({ code: 'ENOENT' });
    });
});

it('uses one fresh tool-free SDK process and publishes correlated complete journal rows, without any automatic context', async () => {
    await withTempDir('inspection-', async cwd => {
        const { inspection, experience, events, open, publications, cancellationAfterResult } = await fixture(cwd, JSON.stringify({ suggestions: [
            { id: 2, summary: 'Please verify', reason: 'Build failed' }, { id: 3, summary: 'Unknown', reason: 'Unknown' },
        ] }));
        inspection.request({ inspect });
        expect(() => inspection.request({ inspect })).toThrow();
        await inspection.settled();
        expect(() => inspection.request({ inspect })).toThrow();
        const transcript = await events();
        const argv = transcript[0].argv as string[];
        expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--setting-sources=', '--tools', '--max-turns', 'fixture-model']));
        expect(argv[argv.indexOf('--tools') + 1]).toBe('');
        expect(argv[argv.indexOf('--max-turns') + 1]).toBe('1');
        expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toMatchObject({ disableAllHooks: true });
        expect(argv).not.toContain('--mcp-config');
        expect(argv).not.toContain('--resume');
        const prompts = transcript.filter(event => event.type === 'user');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].message.content).toHaveLength(1);
        expect(JSON.parse(prompts[0].message.content[0].text)).toEqual({ targets: [
            { id: 1, status: 'ready', summary: 'summary-A' }, { id: 2, status: 'failed', summary: 'summary-B' },
        ] });
        expect(cancellationAfterResult()).toBe('rejected');
        expect(publications).toEqual([{ requestId: key.requestId, decisions: 0 }, { requestId: undefined, decisions: 2 }]);
        expect(experience.decisions).toMatchObject([
            { id: supervisionInspectDecisionId(key.requestId, 0), sessionId: 'target-A', action: 'workbench.inspect', outcome: 'failed', summary: '' },
            { id: supervisionInspectDecisionId(key.requestId, 1), sessionId: 'target-B', action: 'workbench.inspect', outcome: 'suggested', summary: 'Please verify', reason: 'Build failed' },
        ]);
        expect((await open()).history).toEqual(experience.decisions);
    });
});

it('does not send any summaries if a target becomes unavailable while preparing the SDK', async () => {
    await withTempDir('inspection-', async cwd => {
        const { inspection, sessions, experience, events } = await fixture(cwd, 'private provider error');
        inspection.request({ inspect });
        sessions.delete('target-A');
        await inspection.settled();
        await expect(events()).rejects.toMatchObject({ code: 'ENOENT' });
        expect(experience.decisions.map(row => row.outcome)).toEqual(['failed', 'failed']);
    });
});

it.each(['invalid JSON', JSON.stringify({ suggestions: [
    { id: 1, summary: 'a', reason: 'b' }, { id: 1, summary: 'c', reason: 'd' },
    { id: 2, summary: 'command', reason: 'e', action: 'session.message.send' },
] })])('reports invalid or ambiguous output as a failure for each target (%#)', async reply => {
    await withTempDir('inspection-', async cwd => {
        const { inspection, experience } = await fixture(cwd, reply);
        inspection.request({ inspect });
        await inspection.settled();
        expect(experience.decisions.map(row => [row.sessionId, row.outcome, row.summary])).toEqual([
            ['target-A', 'failed', ''], ['target-B', 'failed', ''],
        ]);
    });
});

it.each(['cancel', 'stop'] as const)('aborts a hanging provider on %s without accepting a different request’s cancellation', async kind => {
    await withTempDir('inspection-', async cwd => {
        const { inspection, experience, controller, events, publications } = await fixture(cwd, null);
        try {
            inspection.request({ inspect });
            await vi.waitFor(async () => expect((await events()).some(event => event.type === 'user')).toBe(true));
            expect(() => inspection.request({ cancelInspect: { ...key, requestId: 'other' } })).toThrow();
            if (kind === 'stop') controller.abort();
            else {
                inspection.request({ cancelInspect: key });
                expect(() => inspection.request({ cancelInspect: key })).toThrow();
            }
            await inspection.settled();
            const started = { requestId: key.requestId, decisions: 0 };
            expect(publications).toEqual(kind === 'stop' ? [started] : [started,
                { requestId: undefined, decisions: 0 }, { requestId: undefined, decisions: 2 }]);
            expect(experience.decisions.map(row => [row.outcome, row.reason])).toEqual(kind === 'stop' ? [] : [
                ['failed', 'inspection_cancelled'], ['failed', 'inspection_cancelled'],
            ]);
            const pid = (await events())[0].pid;
            expect(pid).toBeGreaterThan(0);
            expect(() => process.kill(pid, 0)).toThrow();
        } finally { controller.abort(); await inspection.settled(); }
    });
});

it.each(['before dispatch', 'before publication'])('discards managed inspection data when relay access changes %s', async stage => {
    await withTempDir('inspection-', async cwd => {
        let current = stage === 'before publication';
        const { inspection, events, experience } = await fixture(cwd, JSON.stringify({ suggestions: [
            { id: 1, summary: 'private draft', reason: 'private reason' },
        ] }), async () => {
            const valid = current;
            current = false;
            return valid;
        });
        inspection.request({ inspect });
        await inspection.settled();
        if (stage === 'before dispatch') await expect(events()).rejects.toMatchObject({ code: 'ENOENT' });
        else expect((await events()).filter(event => event.type === 'user')).toHaveLength(1);
        expect(experience.decisions.map(row => [row.outcome, row.summary])).toEqual([['failed', ''], ['failed', '']]);
    });
});
