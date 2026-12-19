import { describe, expect, it, vi } from 'vitest';
import { createActionExecutor } from '@happier-dev/protocol';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';
import { createCliActionDeps } from './createCliActionDeps';

const transport = vi.hoisted(() => ({
    rpc: vi.fn(async (_payload: unknown) => ({ ok: true })),
    resolve: vi.fn(async () => ({
        ok: true, sessionId: 'target', mode: 'plain', ctx: { encryptionKey: null, encryptionVariant: 'plain' },
        rawSession: { active: true, agentState: { requests: { req: { tool: 'Read', kind: 'permission', occurrenceId: 'current' } } } },
    })),
}));
vi.mock('@/session/transport/rpc/sessionRpc', () => ({ callSessionRpc: transport.rpc }));
vi.mock('@/session/services/resolveSessionTransportContext', () => ({ resolveSessionTransportContext: transport.resolve }));

function executor(occurrenceId = 'current', isCurrent = () => true) {
    const params = {
        sessionId: 'supervisor', token: 'fixture', credentials: { token: 'fixture', encryption: { type: 'legacy' as const, secret: new Uint8Array(32) } },
        mode: 'plain' as const, ctx: { encryptionVariant: 'plain' as const, encryptionKey: null },
        invocation: 'session_agent_bridge' as const, supervisionToken: 'restricted',
        supervisionDecision: { sessionId: 'target', requestId: 'req', occurrenceId, isCurrent },
    };
    return createActionExecutor({ ...createCliActionDeps(params), isActionEnabled: () => true });
}
const context = { defaultSessionId: 'supervisor', surface: 'session_agent' as const };

describe('supervision dispatch through the action executor', () => {
    it('delivers the standard message only to the active target and refuses a forced policy or revoked decision', async () => {
        transport.rpc.mockClear();
        const input = { sessionId: 'target', message: 'Continue' };
        const result = await executor().execute('session.message.send', input, context);
        expect(result).toMatchObject({ ok: true });
        expect(transport.rpc).toHaveBeenCalledWith(expect.objectContaining({ supervisor: true, token: 'restricted',
            method: `target:${SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND}`, request: expect.objectContaining({ text: 'Continue', localId: expect.stringMatching(/^supervision:/) }) }));
        await executor().execute('session.message.send', { ...input, requestedAction: { v: 1, kind: 'send_now' } }, context);
        await executor('current', () => false).execute('session.message.send', input, context);
        expect(transport.rpc).toHaveBeenCalledTimes(1);
    });
    it('never substitutes the latest approval occurrence for the one the supervisor reviewed', async () => {
        transport.rpc.mockClear();
        const input = { sessionId: 'target', requestId: 'req', decision: 'allow' };
        await executor('previous').execute('session.permission.respond', input, context);
        expect(transport.rpc).not.toHaveBeenCalled();
        await executor().execute('session.permission.respond', input, context);
        expect(transport.rpc).toHaveBeenCalledWith(expect.objectContaining({ supervisor: true,
            request: { id: 'req', occurrenceId: 'current', approved: true } }));
    });
});
