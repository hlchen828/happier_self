import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SUPERVISION_SETTINGS_V1, type SupervisionExperienceRuleV1 } from '@happier-dev/protocol';
import { SupervisionExperience } from './supervisionExperience';

const target = { sessionId: 's', machineId: 'remote', project: '/repo' };
const rule = (id: string, scope: SupervisionExperienceRuleV1['scope'], value: string): SupervisionExperienceRuleV1 => ({
    id, scope, target: value, title: id, condition: 'Choose a component', guidance: 'Reuse', exception: '',
    enabled: true, expiresAt: null, version: 1, history: [],
});
const settings = { ...DEFAULT_SUPERVISION_SETTINGS_V1, mode: 'rules' as const, experience: [
    rule('g', 'global', ''), rule('p', 'project', '/repo'), rule('s', 'session', 's'), rule('m', 'machine', 'remote'),
    rule('wrong', 'machine', 'supervisor'), rule('other', 'project', '/repo2'), { ...rule('old', 'global', ''), expiresAt: 1 },
] };
const action = { actionId: 'session.message.send', input: { sessionId: target.sessionId, message: 'secret payload' },
    summary: 'Component choice', reason: 'A reusable component exists', ruleIds: ['s'] };

describe('supervision decision boundary', () => {
    it('keeps a manual inspection read-only and redacted even with an autonomous action budget', async () => {
        const experience = new SupervisionExperience({ ...settings, mode: 'autonomous', autoDecisionLimit: 1 });
        experience.recordInspection([{ ...target, id: 'manual', outcome: 'suggested', summary: 'token=secret-value', reason: 'verify' }]);
        expect(experience.decisions[0]).toMatchObject({ action: 'workbench.inspect', outcome: 'suggested', ruleIds: [] });
        expect(experience.decisions[0]?.summary).not.toContain('secret-value');
        await experience.decide(target, action, async () => ({ ok: true }));
        expect(experience.decisions.map(row => row.outcome)).toEqual(['executed', 'suggested']);
    });
    it('selects current preferences from the actual target and never sends history to the model', () => {
        const engine = new SupervisionExperience(settings);
        const guide = engine.guidance(target);
        expect(guide.rules.map(r => r.id)).toEqual(['s', 'p', 'm', 'g']);
        expect(guide.rules[0]).not.toHaveProperty('history');
        expect(engine.guidance({ ...target, project: '/repo-sub' }).rules.map(r => r.id)).not.toContain('p');
    });
    it('defaults to suggestions, prevents observation from dispatching, and enforces live rules and revocations', async () => {
        const engine = new SupervisionExperience(DEFAULT_SUPERVISION_SETTINGS_V1);
        let sent = 0;
        const send = async () => { sent++; return { ok: true, result: { ok: true } }; };
        const decide = (ids: string[]) => engine.decide(target, { ...action, ruleIds: ids }, send);
        await decide([]);
        expect(engine.decisions[0]?.outcome).toBe('suggested');
        engine.update({ ...settings, mode: 'observe' });
        await decide(['s']);
        expect(engine.decisions[0]?.outcome).toBe('blocked');
        engine.update(settings);
        await decide([]); await decide(['wrong']); await decide(['old']);
        expect(sent).toBe(0);
        await decide(['s']);
        expect(sent).toBe(1);
        expect(engine.decisions[0]?.outcome).toBe('executed');
        expect(JSON.stringify(engine.decisions)).not.toContain('secret payload');
        engine.update({ ...settings, experience: [] });
        await decide(['s']);
        expect(sent).toBe(1);
    });
    it('applies a per-target runtime budget even after updating preferences and stops repeated dispatch', async () => {
        const limited = { ...settings, mode: 'autonomous' as const, autoDecisionLimit: 1 };
        const engine = new SupervisionExperience(limited);
        let sent = 0;
        const send = async () => { sent++; return { ok: true }; };
        await engine.decide(target, action, send);
        engine.update({ ...limited, rules: 'Updated preferences' });
        expect(await engine.decide(target, { ...action, input: { sessionId: 's', message: 'different' } }, send))
            .toMatchObject({ errorCode: 'decision_limit', requiresHumanConfirmation: true });
        await engine.decide({ ...target, sessionId: 'b' }, { ...action, ruleIds: [], input: { sessionId: 'b', message: 'second target' } }, send);
        expect(sent).toBe(2);
        engine.update({ ...limited, autoDecisionLimit: 2 });
        expect(await engine.decide(target, action, send)).toMatchObject({ errorCode: 'repeated_action' });
        expect(sent).toBe(2);
    });
    it('interrupts a multi-step message loop without blocking an isolated reuse or consuming the remaining budget', async () => {
        const engine = new SupervisionExperience({ ...settings, autoDecisionLimit: 6 });
        const sent: string[] = [];
        const send = (message: string) => engine.decide(target, { ...action, input: { sessionId: 's', message } }, async () => {
            sent.push(message);
            return { ok: true };
        });
        for (const message of ['check', 'fix', 'test', 'check', 'fix']) await send(message);
        engine.update({ ...settings, autoDecisionLimit: 6, rules: 'updated' });
        expect(await send(' test ')).toMatchObject({ errorCode: 'repeated_action', requiresHumanConfirmation: true });
        expect(await send('report')).toMatchObject({ ok: true });
        expect(sent).toEqual(['check', 'fix', 'test', 'check', 'fix', 'report']);
    });
    it('distinguishes a newly reviewed occurrence while rejecting replay of an earlier approval', async () => {
        const engine = new SupervisionExperience(settings);
        const sent: string[] = [];
        const decide = (occurrenceId: string) => engine.decide(target, {
            ...action, actionId: 'session.permission.respond', input: { sessionId: 's', requestId: 'request' }, occurrenceId,
        }, async () => { sent.push(occurrenceId); return { ok: true }; });
        await decide('first');
        await decide('second');
        expect(await decide('first')).toMatchObject({ errorCode: 'repeated_action' });
        expect(sent).toEqual(['first', 'second']);
    });
    it('fails closed on unsupported action types and observes revocation while a request is pending', async () => {
        const engine = new SupervisionExperience(settings);
        let sent = 0;
        const send = async () => { sent++; return { ok: true }; };
        await engine.decide(target, { ...action, actionId: 'session.delete', input: { sessionId: 's', requestId: 'x' } }, send);
        expect(sent).toBe(0);
        const first = engine.decide(target, action, send);
        expect(await engine.decide(target, action, send)).toMatchObject({ errorCode: 'target_busy' });
        engine.update({ ...settings, mode: 'observe' });
        await first;
        expect(await engine.decide(target, action, send)).toMatchObject({ errorCode: 'observation_only' });
        expect(sent).toBe(1);
    });
    it('does not dispatch conflicting guidance, cross-target inputs or permission expansion', async () => {
        const engine = new SupervisionExperience({ ...settings, mode: 'autonomous', experience: [rule('s', 'session', 's'), { ...rule('c', 'session', 's'), guidance: 'Replace' }] });
        let sent = false;
        const send = async () => { sent = true; return { ok: true }; };
        await engine.decide(target, action, send);
        engine.update({ ...settings, mode: 'autonomous' });
        await engine.decide(target, { ...action, input: { sessionId: 'other' } }, send);
        await engine.decide(target, { ...action, input: { ...action.input, updatedPermissions: [] } }, send);
        expect(sent).toBe(false);
        await engine.decide(target, action, async () => ({ ok: true, result: { ok: false } }));
        expect(engine.decisions[0]?.outcome).toBe('failed');
    });
});


describe('supervision case history', () => {
    it('keeps protected history after restart and isolates account and machine', async () => {
        const root = await mkdtemp(join(tmpdir(), 'supervision-cases-'));
        const { openDecisionJournal } = await import('./supervisionCases');
        const params = { root, machineId: 'remote', accountId: 'one', encryption: { type: 'legacy' as const, secret: new Uint8Array(32) } };
        const first = await openDecisionJournal(params);
        const engine = new SupervisionExperience(settings);
        await engine.decide(target, action, async () => ({ ok: true }));
        await first.save(engine.decisions);
        expect((await openDecisionJournal(params)).history).toEqual(engine.decisions);
        expect((await openDecisionJournal({ ...params, accountId: 'two' })).history).toEqual([]);
        expect((await openDecisionJournal({ ...params, machineId: 'other' })).history).toEqual([]);
        const managed = { ...params, grantCreatedAt: 1 };
        expect((await openDecisionJournal(managed)).history).toEqual([]);
        await (await openDecisionJournal(managed)).save(engine.decisions);
        expect((await openDecisionJournal(managed)).history).toEqual(engine.decisions);
        expect((await openDecisionJournal({ ...managed, grantCreatedAt: 2 })).history).toEqual([]);
        const [name] = await readdir(root);
        expect(await readFile(join(root, name!), 'utf8')).not.toContain(action.reason);
        await expect(openDecisionJournal({ ...params, encryption: { ...params.encryption, secret: new Uint8Array(32).fill(1) } })).rejects.toThrow();
    });
    it('offers similar cases only from the same target and uses semantic ranking when local embeddings are available', async () => {
        const { searchDecisionCases } = await import('./supervisionCases');
        const engine = new SupervisionExperience(settings);
        await engine.decide(target, action, async () => ({ ok: true }));
        const item = engine.decisions[0]!;
        const results = await searchDecisionCases({ target, query: '组件选型', count: 2,
            records: [{ ...item, sessionId: 'wrong' }, { ...item, id: 'other', summary: 'Test DB' }, item],
            embeddings: { embedQuery: async () => new Float32Array([1, 0]), embedDocuments: async (texts: readonly string[]) => texts.map(value => new Float32Array(value.includes('Test DB') ? [0, 1] : [1, 0])) },
        });
        expect(results.cases.map(value => value.id)).toEqual([item.id, 'other']);
        expect(results.method).toBe('semantic');
    });
});
