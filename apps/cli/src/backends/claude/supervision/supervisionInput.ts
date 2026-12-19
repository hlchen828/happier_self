import { MessageQueue2 } from '@/agent/runtime/modeMessageQueue';
import type { ApiSessionClient } from '@/api/session/sessionClient';
import { createClaudeInputConsumer } from '../createClaudePendingAwareInputConsumer';

export function createSupervisionInput(client: ApiSessionClient, signal: AbortSignal) {
    const queue = new MessageQueue2<'host' | 'instruction' | 'targets'>(kind => kind);
    const consumer = createClaudeInputConsumer({ client, queue, accountSettings: null });
    client.onUserMessage((message, info) => {
        if (signal.aborted) return;
        queue.push(message.content.text, 'instruction', {
            userMessageLocalId: message.localId,
            userMessageSeq: info?.seq ?? null,
            providerAcceptancePending: info?.providerAcceptancePending,
            pendingProviderAction: info?.pendingProviderAction,
            pendingRequestedAction: info?.pendingRequestedAction,
        });
    });
    return {
        host: (message: string) => queue.push(message, 'host'),
        targetsChanged: () => queue.push('', 'targets'),
        next: () => consumer.waitForNextInput({ abortSignal: signal }),
        close: () => consumer.closeProviderInputAdmissionAndWaitForDispatches(),
    };
}
