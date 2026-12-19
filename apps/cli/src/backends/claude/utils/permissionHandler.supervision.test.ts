import { describe, expect, it } from 'vitest';
import { RPC_ERROR_CODES, SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';
import { PermissionHandler } from './permissionHandler';
import { createPermissionHandlerSessionStub } from './permissionHandler.testkit';
import { getSessionSupervisionAuthority, registerSessionSupervisionAuthority } from '@/session/supervision/sessionSupervisionAuthority';
import { waitForCondition } from '@/testkit/async/waitFor';

const source = { v: 1, kind: 'supervisor', accountId: 'account', sessionId: 'supervisor', runtimeId: 'runtime' } as const;
const account = { v: 1, kind: 'account', accountId: 'account' } as const;

function target(validateOrigin: () => Promise<boolean> = async () => true) {
    // Session writes and Relay revalidation are external transport boundaries. The actual
    // RPC manager, permission coordinator, request store and Claude execution handler stay real.
    const { session, client } = createPermissionHandlerSessionStub('target');
    Object.assign(session, { path: '/repo' });
    registerSessionSupervisionAuthority({ manager: client.rpcHandlerManager, sessionId: 'target', workingDirectory: '/repo', readAgentState: () => client.getAgentStateSnapshot(),
        publish: async state => { await client.updateAgentState(current => ({ ...current, supervision: state })); }, validateOrigin });
    const authority = getSessionSupervisionAuthority(client.rpcHandlerManager);
    if (!authority) throw new Error('Target authority missing');
    const handler = new PermissionHandler(session);
    const disposeGuard = handler.installSupervisionExecutionGuard();
    authority.setState({ enabled: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime' }, account);
    return { client, authority, handler, dispose: () => { disposeGuard?.(); handler.dispose(); } };
}

function occurrence(value: unknown): string {
    if (!value || typeof value !== 'object' || !('occurrenceId' in value) || typeof value.occurrenceId !== 'string') throw new Error('Live request has no occurrence');
    return value.occurrenceId;
}

describe('Claude supervision final execution guard', () => {
    it('holds a real high-impact tool despite yolo, rejects supervisor approval, and accepts only the actual human response', async () => {
        const { client, handler, dispose } = target();
        const controller = new AbortController();
        const execution = handler.beforeToolExecution('Bash', { command: 'sh -c "git push"' }, { permissionMode: 'yolo' }, { signal: controller.signal, toolUseId: 'push' });
        try {
            await waitForCondition(() => Boolean(client.agentState.requests.push), { label: 'high-impact execution held for human review', timeoutMs: 5_000 });
            const id = occurrence(client.agentState.requests.push);
            const method = `target:${SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1}`;
            expect(await client.rpcHandlerManager.handleRequest({ method, params: { id: 'push', occurrenceId: id, approved: true }, supervisionAuthorization: source }))
                .toMatchObject({ errorCode: RPC_ERROR_CODES.FORBIDDEN });
            expect(client.agentState.requests.push).toBeDefined();
            expect(await client.rpcHandlerManager.handleRequest({ method, params: { id: 'push', occurrenceId: id, approved: true }, supervisionAuthorization: account })).toEqual({ ok: true });
            expect(await execution).toMatchObject({ behavior: 'allow' });
        } finally { controller.abort(); dispose(); await execution.catch(() => {}); }
    });

    it('cannot use a single approval to exceed the original read-only permission scope', async () => {
        const { client, handler, dispose } = target();
        const controller = new AbortController();
        const execution = handler.handleToolCall('Edit', { file_path: '/repo/file', old_string: 'before', new_string: 'after' },
            { permissionMode: 'read-only' }, { signal: controller.signal, toolUseId: 'read-only-edit' });
        try {
            await waitForCondition(() => Boolean(client.agentState.requests['read-only-edit']), { label: 'read-only scope request published', timeoutMs: 5_000 });
            const id = occurrence(client.agentState.requests['read-only-edit']);
            const result = await client.rpcHandlerManager.handleRequest({ method: `target:${SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1}`,
                params: { id: 'read-only-edit', occurrenceId: id, approved: true }, supervisionAuthorization: source });
            expect(result).toMatchObject({ ok: false });
            expect(client.agentState.requests['read-only-edit']).toBeDefined();
        } finally { controller.abort(); dispose(); await execution.catch(() => {}); }
    });

    it('admits an ordinary approval through the real RPC handler while the original grant remains live', async () => {
        const { client, handler, dispose } = target();
        const controller = new AbortController();
        const execution = handler.handleToolCall('Edit', { file_path: '/repo/file', old_string: 'before', new_string: 'after' },
            { permissionMode: 'default' }, { signal: controller.signal, toolUseId: 'edit' });
        try {
            await waitForCondition(() => Boolean(client.agentState.requests.edit), { label: 'published edit', timeoutMs: 5_000 });
            const result = await client.rpcHandlerManager.handleRequest({ method: `target:${SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1}`,
                params: { id: 'edit', occurrenceId: occurrence(client.agentState.requests.edit), approved: true }, supervisionAuthorization: source });
            expect(result).toEqual({ ok: true });
            expect(await execution).toMatchObject({ behavior: 'allow' });
        } finally { controller.abort(); dispose(); await execution.catch(() => {}); }
    });

    it('rechecks grant after accepted ordinary approval and refuses late execution after revoke', async () => {
        let entered!: () => void;
        const validating = new Promise<void>(resolve => { entered = resolve; });
        let release!: (current: boolean) => void;
        const validation = new Promise<boolean>(resolve => { release = resolve; });
        const { client, authority, handler, dispose } = target(async () => { entered(); return validation; });
        const controller = new AbortController();
        const request = () => handler.handleToolCall('Edit', { file_path: '/repo/file', old_string: 'before', new_string: 'after' },
            { permissionMode: 'default' }, { signal: controller.signal, toolUseId: 'edit' });
        const execution = Promise.all([request(), request()]);
        try {
            await waitForCondition(() => Boolean(client.agentState.requests.edit), { label: 'ordinary tool occurrence published', timeoutMs: 5_000 });
            const id = occurrence(client.agentState.requests.edit);
            const accepted = client.rpcHandlerManager.handleRequest({ method: `target:${SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1}`,
                params: { id: 'edit', occurrenceId: id, approved: true }, supervisionAuthorization: source });
            await validating;
            authority.setState({ enabled: false }, account);
            release(false);
            expect(await accepted).toEqual({ ok: true });
            const waiters = await execution;
            const cached = await request();
            expect([...waiters, cached].map(result => result.behavior)).toEqual(['deny', 'deny', 'deny']);
        } finally { release(false); controller.abort(); dispose(); await execution.catch(() => {}); }
    });
});
