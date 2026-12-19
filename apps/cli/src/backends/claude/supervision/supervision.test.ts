import { expect, it } from 'vitest';
import { createRuntimeRelease, readGrantedTarget } from './runtimeAuthority';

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
import { hashClaudeEnhancedModeForLaunch } from '../remote/modeHash';
import { isClaudeSupervisionModeIsolated, prepareClaudeSupervisionMode } from './launchIsolation';
import { supervisionProviderFailure } from './supervisionProviderFailure';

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
