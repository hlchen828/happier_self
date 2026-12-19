import { SessionBrowserReplySchema, type SessionBrowserCommand, type SessionBrowserReply, type SessionBrowserRequest } from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import { apiSocket } from './apiSocket';
import { DEFAULT_SERVER_SCOPED_RPC_TIMEOUT_MS } from '@/sync/runtime/orchestration/serverScopedRpc/serverScopedRpcTypes';

/** Use only the foreground account socket. Never replay page input through a fallback target. */
export async function requestSessionBrowser(params: Readonly<{
    machineId: string; sessionId: string; command: SessionBrowserCommand; revision?: string; isCurrent: () => boolean;
}>): Promise<SessionBrowserReply> {
    const check = () => { if (!params.isCurrent()) throw new Error('Browser target changed'); };
    check();
    const reply = await apiSocket.machineRPC<unknown, SessionBrowserRequest>(params.machineId, RPC_METHODS.DAEMON_BROWSER, {
        sessionId: params.sessionId, source: 'user', command: params.command, revision: params.revision,
    }, {
        timeoutMs: DEFAULT_SERVER_SCOPED_RPC_TIMEOUT_MS,
        authorization: { kind: 'session.write', sessionId: params.sessionId },
        onIssued: check,
    });
    check();
    const result = SessionBrowserReplySchema.parse(reply);
    // workbench.20261215.02 rejects unknown open fields before creating the tab. Only
    // reduce the initial grant, never change the target, sharing, or replay input.
    if (!result.ok && result.error === 'forbidden' && params.command.action === 'open' && params.command.initialControl) {
        const { initialControl: _grant, ...command } = params.command;
        return requestSessionBrowser({ ...params, command });
    }
    return result;
}
