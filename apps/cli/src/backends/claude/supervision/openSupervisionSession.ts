import type { ApiClient } from '@/api/api';
import type { Session } from '@/api/types';
import { SupervisionStartupError } from '@/daemon/supervision/supervisionTypes';
import { resolveSessionControlSocketAckTimeoutMs, resolveSessionControlSocketConnectTimeoutMs } from '@/session/transport/shared/sessionTimeouts';
import { createClaudeBackendRunRuntimeActivityLifecycle } from '../providerActivity/createClaudeBackendRunRuntimeActivityLifecycle';
import { createClaudeProviderRuntimeActivityAdapter } from '../providerActivity/createClaudeProviderRuntimeActivityAdapter';
import { createClaudeRuntimeActivityEvidence } from '../remote/runtimeActivityEvidence';
import type { RawJSONLines } from '../types';

export async function openSupervisionSession(api: ApiClient, session: Session, signal: AbortSignal) {
    signal.throwIfAborted();
    const { lifecycle, activateProviderRuntime } = await createClaudeBackendRunRuntimeActivityLifecycle('supported');
    let client: ReturnType<ApiClient['sessionSyncClient']>;
    try {
        signal.throwIfAborted();
        client = api.sessionSyncClient(session, lifecycle.clientConfig(), true);
    } catch (error) {
        await lifecycle.dispose();
        throw error;
    }
    const close = async () => {
        try { await lifecycle.dispose(); } finally { await client.close(); }
    };
    const waitForPublisher = async () => {
        // A disconnected session must both connect and receive its registration ACK.
        const deadline = AbortSignal.timeout(resolveSessionControlSocketConnectTimeoutMs() + resolveSessionControlSocketAckTimeoutMs());
        await client.waitForTranscriptPublisher(AbortSignal.any([signal, deadline]));
        signal.throwIfAborted();
    };
    try {
        const binding = await activateProviderRuntime?.();
        if (!binding) throw new Error('Missing Claude runtime activity binding');
        const providerRuntimeActivityEvidence = createClaudeRuntimeActivityEvidence();
        const runtimeActivityAdapter = createClaudeProviderRuntimeActivityAdapter({
            contributionHandle: binding.providerTasks,
            providerActivityLedger: providerRuntimeActivityEvidence.providerActivityLedger,
            isCurrentRuntime: binding.isCurrentRuntime,
        });
        await runtimeActivityAdapter.publishBeforeRuntimeStart('supervision-startup');
        await lifecycle.attachSession(client);
        await waitForPublisher();
        return {
            client, runtimeActivityAdapter, providerRuntimeActivityEvidence, close,
            async commit(message: RawJSONLines) {
                await waitForPublisher();
                await client.sendClaudeSessionMessageCommittedExact(message);
            },
        };
    } catch {
        await close();
        signal.throwIfAborted();
        throw new SupervisionStartupError('relay_unavailable');
    }
}
