import { createBackendRunRuntimeActivityLifecycle, type BackendRunRuntimeActivityLifecycle } from '@/agent/runtime/initializeBackendRunSession';
import type { SessionRuntimeActivityContributionHandle } from '@/session/runtimeActivity/types';
import type { RuntimeActivityApplicability } from '@/session/runtimeActivity/types';
import { createClaudeProviderRuntimeActivityBindingOwner } from './createClaudeProviderRuntimeActivityAdapter';

type ClaudeBackendRunRuntimeActivityLifecycle = Readonly<{
    lifecycle: BackendRunRuntimeActivityLifecycle;
    activateProviderRuntime: (() => Promise<Readonly<{
        providerTasks: SessionRuntimeActivityContributionHandle;
        isCurrentRuntime: () => boolean;
    }>>) | null;
}>;

export async function createClaudeBackendRunRuntimeActivityLifecycle(
    runtimeActivityApplicability: RuntimeActivityApplicability,
): Promise<ClaudeBackendRunRuntimeActivityLifecycle> {
    let providerTasks: SessionRuntimeActivityContributionHandle | null = null;
    const baseLifecycle = await createBackendRunRuntimeActivityLifecycle({
        runtimeActivityApplicability,
        ...(runtimeActivityApplicability === 'supported'
            ? {
                configureAgentRuntime: (contributionHandle: SessionRuntimeActivityContributionHandle) => {
                    providerTasks = contributionHandle;
                },
            }
            : {}),
        resolvePublisher: (sessionClient) => sessionClient.getRuntimeActivitySnapshotPublisher?.() ?? null,
    });
    if (runtimeActivityApplicability === 'supported' && !providerTasks) {
        await baseLifecycle.dispose();
        throw new Error('Claude runtime Activity contributors were not configured before sealing');
    }
    const bindingOwner = providerTasks
        ? createClaudeProviderRuntimeActivityBindingOwner(providerTasks)
        : null;
    const lifecycle: BackendRunRuntimeActivityLifecycle = Object.freeze({
        clientConfig: baseLifecycle.clientConfig,
        attachSession: baseLifecycle.attachSession,
        dispose: async () => {
            bindingOwner?.invalidate();
            await baseLifecycle.dispose();
        },
    });
    return {
        lifecycle,
        activateProviderRuntime: bindingOwner ? bindingOwner.activate : null,
    };
}
