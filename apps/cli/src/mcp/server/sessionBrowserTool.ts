import { SessionBrowserReplySchema, type SessionBrowserPageAction, type SessionBrowserRequest } from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import { browserToolDefinition } from './sessionBrowserDefinition';
import type { HappyMcpSessionClient } from '../startHappyServer';
import type { Credentials } from '@/persistence';
import { callExactMachineRpc } from '@/session/transport/rpc/machineRpc';
import { readRpcRequestDisposition } from '@/session/transport/rpc/rpcRequestDisposition';

const errors = {
    invalid: 'Use a supported browser command. Navigation requires an HTTP(S) URL without credentials.',
    permission: 'Browser tools require an unrestricted session. Stop; do not change permissions.',
    forbidden: 'AI control is not granted to this session. Stop and let the user check the browser control indicator.',
    view_only: 'The browser is shared for viewing only. Only snapshot is allowed.',
    closed: 'No browser is open for this session. Ask the user to connect the browser in the session panel.',
    unavailable: 'The remote browser is unavailable on the session machine.',
    'mode-conflict': 'The browser login environment does not match this session.',
    stale: 'The active page or control changed, or the browser was busy. Take a fresh snapshot and reassess. Do not replay the previous action.',
    snapshot_required: 'Take a snapshot of the current page before acting.',
    busy: 'Another browser call is in progress. Wait for its result before taking a snapshot.',
    failed: 'Browser action failed. Check the current page with snapshot before deciding what to do. Do not repeat submissions.',
    navigation_failed: 'Navigation failed. Check the address and network on the session machine, then inspect the page with snapshot.',
    transport: 'Could not send the request to the session machine. Check its connection and access.',
    unknown_outcome: 'No confirmed reply from the session machine. The action may have run. Inspect with snapshot; do not replay it.',
};

function failure(code: keyof typeof errors) {
    return { isError: true, content: [{ type: 'text' as const, text: `[${code}] ${errors[code]}` }] };
}

// The MCP transport is recreated per HTTP request. Keep only the last observed
// revision on this session bridge, never on the shared daemon or in model input.
export function createBrowserAction(client: HappyMcpSessionClient, credentials: Credentials) {
    const currentSession = () => client.getAttachedSessionId ? client.getAttachedSessionId() : client.sessionId;
    let boundSession = currentSession();
    let machine: string | undefined;
    // undefined: no call yet; null: require a new observation even with an explicit revision.
    let observed: { revision: string; caller: string; url: string } | 'view_only' | null | undefined;
    let busy = false;

    return async (args: unknown, caller = '') => {
        const action = browserToolDefinition.inputSchema.safeParse(args);
        if (!action.success) return failure('invalid');
        if (busy) return failure('busy');
        const { command, revision } = action.data;
        const machineId = client.getCurrentSessionLocation?.()?.machineId;
        // Only a deferred runner can start unbound. Pin its one real attachment.
        const sessionId = boundSession ??= currentSession();
        if (!sessionId) return failure('unavailable');
        if (client.sessionId !== sessionId || !machineId) {
            observed = null;
            return failure('unavailable');
        }
        if (machine && machine !== machineId) observed = null;
        machine = machineId;
        const allowed = () => {
            const mode = client.getPermissionMode?.();
            return (mode === 'bypassPermissions' || mode === 'yolo') && client.sessionId === sessionId && currentSession() === sessionId
                && client.getCurrentSessionLocation?.()?.machineId === machineId;
        };
        const issue = async (pageAction: SessionBrowserPageAction, version?: string) => {
            const request: SessionBrowserRequest = { source: 'agent', sessionId, command: pageAction, revision: version };
            return SessionBrowserReplySchema.parse(await callExactMachineRpc({
                credentials, machineId, method: RPC_METHODS.DAEMON_BROWSER, request,
                authorization: { kind: 'session.write', sessionId },
                beforeIssue: () => { if (!allowed()) throw new Error('Permission changed'); },
            }));
        };
        const previous = observed;
        observed = null;
        if (!allowed()) return failure('permission');
        busy = true;
        try {
            let version = revision;
            if (command.action !== 'snapshot') {
                if (previous === 'view_only') {
                    observed = previous;
                    return failure('view_only');
                }
                if (previous) {
                    if (previous.caller !== caller) return failure('snapshot_required');
                    if (version !== undefined && version !== previous.revision) return failure('stale');
                    version = previous.revision;
                } else if (previous === undefined && command.action === 'navigate') {
                    // Only a first direct navigation may bootstrap. Never rebind a stale
                    // click, text, submission or navigation to another selection.
                    const initial = await issue({ action: 'snapshot' });
                    if (!allowed()) return failure('permission');
                    if (!initial.ok) return failure(initial.error);
                    if (initial.control === 'agent-view') { observed = 'view_only'; return failure('view_only'); }
                    if (initial.control !== 'agent' || !initial.revision || !initial.jpeg) return failure('forbidden');
                    if (version !== undefined && version !== initial.revision) return failure('stale');
                    version = initial.revision;
                } else return failure('snapshot_required');
            }
            const reply = await issue(command, version);
            if (!allowed()) return failure('permission');
            if (!reply.ok) return failure(reply.error === 'failed' && command.action === 'navigate' ? 'navigation_failed' : reply.error);
            if (reply.control === 'user') return failure('forbidden');
            const viewOnly = reply.control === 'agent-view';
            if (viewOnly && command.action !== 'snapshot') return failure('view_only');
            if (command.action === 'snapshot' && !reply.jpeg) return failure('failed');
            // A same-tab navigation can replace the document without rotating the selection.
            const changed = command.action !== 'snapshot' && (reply.revision !== version ||
                command.action === 'navigate' || command.action === 'back' || command.action === 'forward' || command.action === 'reload' ||
                (previous && previous !== 'view_only' && previous.url !== reply.url));
            if (!changed) observed = viewOnly ? 'view_only' : { revision: reply.revision, caller, url: reply.url };
            const status = viewOnly ? { control: reply.control } : { control: reply.control, revision: reply.revision, url: reply.url,
                ...(changed ? { snapshotRequired: true } : {}) };
            return { content: [
                { type: 'text' as const, text: JSON.stringify(status) },
                ...(reply.jpeg ? [{ type: 'image' as const, mimeType: 'image/jpeg', data: reply.jpeg }] : []),
            ] };
        } catch (error) {
            if (!allowed()) return failure('permission');
            return failure(readRpcRequestDisposition(error) === 'notSent' ? 'transport' : 'unknown_outcome');
        } finally { busy = false; }
    };
}
