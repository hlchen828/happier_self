import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';
import { SessionSupervisionAuthority } from './sessionSupervisionAuthority';

const account = { v: 1, kind: 'account', accountId: 'account' } as const;
const supervisor = { v: 1, kind: 'supervisor', accountId: 'account', sessionId: 'supervisor', runtimeId: 'runtime' } as const;
const grant = { enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime' };
const method = SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1;
const response = { id: 'request', occurrenceId: 'occurrence', approved: true };

function target(tool = 'Edit', arguments_: unknown = { file_path: '/repo/file' }) {
    const state = { requests: { request: { tool, arguments: arguments_, occurrenceId: 'occurrence' } } };
    const authority = new SessionSupervisionAuthority('target', () => state, async () => true, '/repo');
    const dispose = authority.installExecutionGuard();
    return { authority, state, dispose };
}

describe('target supervision authority', () => {
    it('prepares a session only on account request and never grants it before isolated SDK init and confirmation', async () => {
        const authority = new SessionSupervisionAuthority('target', () => ({}), async () => true, '/repo');
        const request = { prepareIsolation: true };
        const signal = new AbortController().signal;
        await expect(authority.validateRequestedGrant(request, account, signal)).rejects.toThrow();
        authority.markExecutionGuardUnavailable();
        expect(authority.getState(true).isolation).toBe('available');
        expect(authority.getState()).not.toHaveProperty('isolation');
        await expect(authority.validateRequestedGrant(request, supervisor, signal)).rejects.toThrow();
        await expect(authority.validateRequestedGrant({ ...request, ...grant }, account, signal)).rejects.toThrow();
        await expect(authority.validateRequestedGrant(request, account, AbortSignal.abort())).rejects.toThrow();
        await authority.validateRequestedGrant(request, account, signal);
        expect(authority.getState(true)).toMatchObject({ supported: false, enabled: false, isolation: 'pending' });
        expect(() => authority.setState(grant, account)).toThrow();
        authority.installExecutionGuard('/repo');
        expect(authority.getState(true)).toMatchObject({ supported: true, enabled: false });
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(authority.setState(grant, account).enabled).toBe(true);
        await expect(authority.validateRequestedGrant(request, account, signal)).rejects.toThrow();
    });

    it('requires human grant, exact account/session/runtime and a current request occurrence', () => {
        const { authority, state } = target();
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(() => authority.setState(grant, supervisor)).toThrow();
        expect(authority.setState(grant, account).enabled).toBe(true);
        expect(() => authority.authorize(method, response, supervisor)).not.toThrow();
        for (const source of [{ ...supervisor, accountId: 'other' }, { ...supervisor, sessionId: 'other' }, { ...supervisor, runtimeId: 'old' }]) {
            expect(() => authority.authorize(method, response, source)).toThrow();
        }
        state.requests.request.occurrenceId = 'new-occurrence';
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(() => authority.authorize(method, { ...response, occurrenceId: undefined }, supervisor)).toThrow();
    });

    it('revokes new operations without removing final-tool protection, and loses grants on runtime teardown', () => {
        const { authority, dispose } = target();
        authority.setState(grant, account);
        authority.setState({ ...grant, enabled: false }, account);
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(authority.requiresHumanToolDecision('Bash', { command: 'git push' })).toBe(true);
        expect(authority.requiresHumanToolDecision('Edit', { file_path: '/repo/file' })).toBe(false);
        authority.setState(grant, account);
        dispose();
        expect(authority.getState()).toMatchObject({ supported: false, enabled: false, processingRequestIds: [] });
        expect(() => authority.setState(grant, account)).toThrow();
    });

    it.each(['pwd', 'git push', 'rm -rf directory', 'npm publish', 'sh -c "git push"', 'python script.py', 'echo x; git push', '$(git push)', 'powershell -Command Remove-Item'])('retains human confirmation for shell and wrapper %s', command => {
        const { authority } = target('Bash', { command });
        authority.setState(grant, account);
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(authority.requiresHumanToolDecision('Bash', { command })).toBe(true);
    });

    it.each(['/repo/.claude/settings.json', '/repo/node_modules/runtime/cli.js', '/outside/file', '/repo/.git/config'])('keeps runtime/configuration path %s human-owned', file_path => {
        const { authority } = target('Write', { file_path, content: 'replacement' });
        authority.setState(grant, account);
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        expect(authority.requiresHumanToolDecision('Write', { file_path, content: 'replacement' })).toBe(true);
    });

    it('resolves existing symlink parents for new writes and refuses protected or outside targets', async () => {
        const root = await mkdtemp(join(tmpdir(), 'happier-supervision-risk-'));
        const project = join(root, 'project');
        const outside = join(root, 'outside');
        const config = join(project, '.claude');
        await Promise.all([mkdir(config, { recursive: true }), mkdir(outside)]);
        await symlink(outside, join(project, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
        await symlink(config, join(project, 'config-link'), process.platform === 'win32' ? 'junction' : 'dir');
        try {
            for (const file_path of [join(project, 'outside-link', 'new.json'), join(project, 'config-link', 'new.json')]) {
                const state = { requests: { request: { tool: 'Write', arguments: { file_path, content: 'replacement' }, occurrenceId: 'occurrence' } } };
                const authority = new SessionSupervisionAuthority('target', () => state, async () => true, project);
                authority.installExecutionGuard(); authority.setState(grant, account);
                expect(() => authority.authorize(method, response, supervisor)).toThrow();
                expect(authority.requiresHumanToolDecision('Write', { file_path, content: 'replacement' })).toBe(true);
            }
        } finally { await rm(root, { recursive: true, force: true }); }
    });

    it('does not approve an execution-run backend through the primary session guard', () => {
        const state = { requests: { 'execution-run:child': { tool: 'Read', arguments: { file_path: '/repo/file' }, occurrenceId: 'occurrence' } } };
        const authority = new SessionSupervisionAuthority('target', () => state, async () => true, '/repo');
        authority.installExecutionGuard(); authority.setState(grant, account);
        expect(() => authority.authorize(method, { ...response, id: 'execution-run:child' }, supervisor)).toThrow();
    });

    it('does not let task deletion or unfamiliar MCP tools masquerade as ordinary tools', () => {
        for (const [tool, args] of [['TaskUpdate', { taskId: 'task', status: 'deleted' }], ['mcp__unknown__write', {}]] as const) {
            const { authority } = target(tool, args);
            authority.setState(grant, account);
            expect(() => authority.authorize(method, response, supervisor)).toThrow();
        }
    });

    it('requires human review for new tools of a revoked supervisor prompt without changing a later human prompt', () => {
        const { authority } = target();
        authority.setState(grant, account);
        authority.authorize(SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND, { text: 'Continue', localId: 'supervision:message', meta: {} }, supervisor);
        authority.setState({ enabled: false }, account);
        expect(authority.requiresHumanToolDecision('Edit', { file_path: '/repo/file' }, 'supervision:message')).toBe(true);
        expect(authority.requiresHumanToolDecision('Edit', { file_path: '/repo/file' }, 'human-message')).toBe(false);
    });

    it('does not reinstate approvals or prompts on regrant to the same runtime or on a target restart', async () => {
        const { authority } = target();
        const signal = new AbortController().signal;
        const localId = 'supervision:queued';
        authority.setState(grant, account);
        authority.authorize(SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND, { text: 'Continue', localId, meta: {} }, supervisor);
        authority.authorize(method, response, supervisor);
        const approval = { behavior: 'allow' };
        authority.recordAcceptedApproval(approval, supervisor);
        await authority.guardProviderLaunch([localId], true, signal, { message: 'Continue', pendingProviderAction: 'steer' });
        await expect(authority.guardProviderLaunch([localId], true, signal, { message: '/rewind file --confirm' })).rejects.toThrow();
        await expect(authority.guardProviderLaunch([localId], true, signal, { message: 'Continue', pendingProviderAction: 'interrupt_and_send' })).rejects.toThrow();
        authority.setState({ enabled: false }, account);
        authority.setState(grant, account);
        expect(await authority.validateApproval(approval, signal)).toBe(false);
        await expect(authority.guardProviderLaunch([localId], true, signal, { message: 'Continue' })).rejects.toThrow();
        const restarted = target().authority;
        restarted.setState(grant, account);
        await expect(restarted.guardProviderLaunch(['human', localId], true, signal, { message: 'Continue' })).rejects.toThrow();
        await expect(restarted.guardProviderLaunch(['human'], true, signal, { message: 'Continue' })).resolves.toBeUndefined();
    });

    it('rejects an outstanding enable after the owner has already revoked it', async () => {
        let finish!: (valid: boolean) => void;
        const authority = new SessionSupervisionAuthority('target', () => ({}), () => new Promise(resolve => { finish = resolve; }), '/repo');
        authority.installExecutionGuard();
        const checking = authority.validateRequestedGrant(grant, account, new AbortController().signal);
        authority.setState({ enabled: false }, account);
        finish(true);
        await expect(checking).rejects.toThrow();
        expect(authority.getState().enabled).toBe(false);
    });

    it('does not consume a successor occurrence as approval for an old runtime', async () => {
        const { authority } = target();
        authority.setState(grant, account);
        const oldApproval = { behavior: 'allow' };
        const newApproval = { behavior: 'allow' };
        authority.authorize(method, response, supervisor);
        authority.recordAcceptedApproval(oldApproval, supervisor);
        authority.setState({ enabled: false }, account);
        authority.setState({ ...grant, supervisorRuntimeId: 'new-runtime' }, account);
        const successor = { ...supervisor, runtimeId: 'new-runtime' };
        authority.authorize(method, response, successor);
        authority.recordAcceptedApproval(newApproval, successor);
        const signal = new AbortController().signal;
        expect(await authority.validateApproval(oldApproval, signal)).toBe(false);
        expect(await authority.validateApproval(newApproval, signal)).toBe(true);
    });

    it('rejects local slash commands in supervised follow-ups before they enter Pending', () => {
        const { authority } = target();
        authority.setState(grant, account);
        expect(() => authority.authorize(SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND,
            { text: '  /clear', localId: 'supervision:command', meta: {} }, supervisor)).toThrow();
    });

    it('cannot expand permissions through a follow-up message', () => {
        const { authority } = target();
        authority.setState(grant, account);
        expect(() => authority.authorize(SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND, { text: 'Continue', localId: 'message', meta: { permissionMode: 'bypassPermissions' } }, supervisor)).toThrow();
    });

    it('admits a plan answer only through the separate user-action operation, never generic permission', () => {
        const { authority } = target('ExitPlanMode', { plan: 'Approved implementation' });
        authority.setState(grant, account);
        expect(() => authority.authorize('session.userAction.answer.v1', response, supervisor)).not.toThrow();
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
    });

    it('separates structured answers and forbids allowlist or permission-mode expansion', () => {
        const { authority } = target('AskUserQuestion', { questions: [{ question: 'Choose' }] });
        authority.setState(grant, account);
        expect(() => authority.authorize(method, response, supervisor)).toThrow();
        const answers = { ...response, structuredAnswersV1: { Choose: ['one'] } };
        expect(() => authority.authorize(SESSION_RPC_METHODS.SESSION_STRUCTURED_QUESTION_RESPOND_V1, answers, supervisor)).not.toThrow();
        expect(() => authority.authorize(SESSION_RPC_METHODS.SESSION_STRUCTURED_QUESTION_RESPOND_V1, { ...answers, updatedPermissions: [] }, supervisor)).toThrow();
        expect(() => authority.authorize('permission', answers, supervisor)).toThrow();
        expect(() => authority.authorize('arbitrary.mutation', {}, supervisor)).toThrow();
    });
});
