import { expect, it } from 'vitest';
import { createRuntimeRelease, readGrantedTarget, reviewableRequests } from './runtimeAuthority';
import type { ApiSessionClient } from '@/api/session/sessionClient';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { HAPPIER_SESSION_MESSAGE_PROVENANCE_META_KEY } from '@happier-dev/protocol';
import { createSupervisionInput } from './supervisionInput';
import { hashClaudeEnhancedModeForLaunch } from '../remote/modeHash';
import { isClaudeSupervisionModeIsolated, prepareClaudeSupervisionMode } from './launchIsolation';
import { supervisionProviderFailure } from './supervisionProviderFailure';

it('keeps ordinary voice text and its delivery identity while preventing event or agent feedback from dispatching follow-ups', async () => {
    let deliver!: Parameters<ApiSessionClient['onUserMessage']>[0];
    const client = createMutableApiSessionClientFixture({ overrides: {
        onUserMessage(callback) { deliver = callback; },
    } });
    const controller = new AbortController();
    const inbox = createSupervisionInput(client, controller.signal);
    try {
        const message = { role: 'user' as const, content: { type: 'text' as const, text: '跟进这次测试' }, localId: 'voice-turn' };
        await deliver({ ...message, localId: 'relayed', meta: { [HAPPIER_SESSION_MESSAGE_PROVENANCE_META_KEY]: {
            v: 1, kind: 'happierSession', via: 'action', sourceSessionId: 'other',
        } } });
        expect((await inbox.next())?.mode).toBe('relayed');
        expect(inbox.claimFollowUp('other')).toBe(false);
        await deliver(message);
        const instruction = await inbox.next();
        expect(instruction).toMatchObject({ message: message.content.text, mode: 'instruction', userMessageLocalIds: ['voice-turn'] });
        expect(inbox.claimFollowUp('first')).toBe(false);
        instruction!.onSubmitted();
        expect(inbox.claimFollowUp('first')).toBe(true);
        inbox.targetsChanged();
        const event = await inbox.next();
        expect(event?.mode).toBe('targets');
        expect(inbox.claimFollowUp('first')).toBe(true);
        expect(inbox.claimFollowUp('other')).toBe(false);
        event!.onSubmitted();
        await deliver({ ...message, localId: 'next' });
        const deferred = await inbox.next();
        expect(inbox.claimFollowUp('first')).toBe(false);
        deferred!.onSubmitted();
        expect(inbox.claimFollowUp('other')).toBe(true);
        inbox.finishTurn();
        expect(inbox.claimFollowUp('other')).toBe(false);
    } finally { controller.abort(); await inbox.close(); }
});

it('withholds commands, file contents, credentials and actionable occurrence IDs for human-only requests', () => {
    const visible = reviewableRequests({
        shell: { tool: 'Bash', occurrenceId: 'private-shell', arguments: { command: 'private command' } },
        file: { tool: 'Write', occurrenceId: 'private-file', arguments: { content: 'private content' } },
        plan: { tool: 'ExitPlanMode', occurrenceId: 'private-launch', arguments: {} },
        question: { tool: 'AskUserQuestion', occurrenceId: 'current', arguments: { questions: [{ question: 'Choose A or B?' }] } },
        sensitive: { tool: 'AskUserQuestion', occurrenceId: 'private-secret', arguments: { questions: [{ question: 'token=private-token' }] } },
    });
    expect(JSON.stringify(visible)).not.toContain('private');
    expect(visible).toMatchObject({ shell: { requiresHuman: true }, file: { requiresHuman: true },
        plan: { requiresHuman: true }, sensitive: { requiresHuman: true },
        question: { occurrenceId: 'current', arguments: { questions: [{ question: 'Choose A or B?' }] } } });
});

it('discards target data if the runtime grant was withdrawn during a transcript read', async () => {
    let enabled = true;
    const check = async () => { if (!enabled) throw new Error('revoked'); };
    await expect(readGrantedTarget(check, async () => {
        enabled = false;
        return 'private content';
    })).rejects.toThrow('revoked');
});

it('allows another stop to confirm a previously unacknowledged release', async () => {
    let connected = false;
    let bound = true;
    const release = createRuntimeRelease(async () => {
        if (!connected) throw new Error('no ack');
        bound = false;
    });
    await expect(release()).rejects.toThrow('no ack');
    connected = true;
    await release();
    expect(bound).toBe(false);
});

it('isolates only the prepared SDK launch and retains model, sandbox and permission choice', () => {
    const original = { permissionMode: 'default' as const, model: 'fixture', claudeRemoteAdvancedOptionsJson: JSON.stringify({ plugins: [{ path: '/plugin' }], sandbox: { enabled: true } }) };
    const prepared = prepareClaudeSupervisionMode(original);
    expect(isClaudeSupervisionModeIsolated(original)).toBe(false);
    expect(isClaudeSupervisionModeIsolated(prepared)).toBe(true);
    expect(hashClaudeEnhancedModeForLaunch(prepared)).not.toBe(hashClaudeEnhancedModeForLaunch(original));
    expect(JSON.parse(prepared.claudeRemoteAdvancedOptionsJson!)).toEqual({ sandbox: { enabled: true } });
    expect(prepared).toMatchObject({ model: 'fixture', permissionMode: 'default', claudeRemoteStrictMcpServerConfig: true });
});

it('recognizes provider errors without treating user text, normal answers or init as errors', () => {
    expect(supervisionProviderFailure({ type: 'system', subtype: 'init', apiKeySource: 'none' })).toBeUndefined();
    expect(supervisionProviderFailure({ type: 'assistant', message: { content: [{ text: 'Not logged in' }] } })).toBeUndefined();
    expect(supervisionProviderFailure({ type: 'user', error: 'authentication_failed' })).toBeUndefined();
    for (const error of ['authentication_failed', 'billing_error', 'rate_limit']) {
        expect(supervisionProviderFailure({ type: 'assistant', is_api_error_message: true, error })).toBe(error);
    }
    expect(supervisionProviderFailure({ type: 'assistant', error: 'invalid_request', message: { content: [{ text: 'model not found' }] } })).toBe('model_unavailable');
    expect(supervisionProviderFailure({ type: 'assistant', error: 'unknown', message: { content: [{ text: 'Connection error.' }] } })).toBe('connection_failed');
    expect(supervisionProviderFailure({ type: 'result', subtype: 'success', is_error: true, result: 'private error' })).toBe('provider_error');
});
