import { readSessionMessageProvenanceV1 } from '@happier-dev/protocol';
import { MessageQueue2 } from '@/agent/runtime/modeMessageQueue';
import type { ApiSessionClient } from '@/api/session/sessionClient';
import { createClaudeInputConsumer } from '../createClaudePendingAwareInputConsumer';

export function createSupervisionInput(client: ApiSessionClient, signal: AbortSignal) {
    const queue = new MessageQueue2<'host' | 'instruction' | 'targets' | 'relayed'>(kind => kind);
    let activeInstruction: { target?: string } | null = null;
    const consumer = createClaudeInputConsumer({ client, queue, accountSettings: null });
    client.onUserMessage((message, info) => {
        if (signal.aborted) return;
        const relayed = readSessionMessageProvenanceV1(message.meta) !== null;
        queue.push(relayed ? 'Inter-session input withheld. Wait for a human instruction.' : message.content.text, relayed ? 'relayed' : 'instruction', {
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
        next: async () => {
            const batch = await consumer.waitForNextInput({ abortSignal: signal });
            if (!batch) return null;
            // The SDK can prefetch and then defer or reject this batch. Only submission changes the active turn.
            return { ...batch, onSubmitted: () => {
                if (batch.mode !== 'instruction') activeInstruction = null;
                else if (batch.pendingProviderAction !== 'steer') activeInstruction = {};
            } };
        },
        finishTurn: () => { activeInstruction = null; },
        get instruction() { return activeInstruction; },
        // Progress notifications cannot start a conversation, and a single instruction cannot fan out.
        claimFollowUp: (id: string) => {
            if (signal.aborted || !activeInstruction) return false;
            activeInstruction.target ??= id;
            return activeInstruction.target === id;
        },
        close: () => consumer.closeProviderInputAdmissionAndWaitForDispatches(),
    };
}
