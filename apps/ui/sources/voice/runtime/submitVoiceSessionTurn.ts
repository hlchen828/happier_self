import { sync } from '@/sync/sync';
import { isVoiceScopeCurrent, type SupervisorVoiceScope } from '@/voice/session/types';
import { captureSessionTurnBaseline, waitForTurnFinalAssistantText } from './waitForNextAssistantTextMessage';

/** Both direct speech and the restricted relay bind their reply to this exact submission. */
export async function submitVoiceSessionTurn(params: Readonly<{
  sessionId: string;
  userText: string;
  signal?: AbortSignal;
  supervisor?: SupervisorVoiceScope;
}>) {
  const { sessionId, userText, signal, supervisor } = params;
  if (supervisor && (sessionId !== supervisor.sessionId || !isVoiceScopeCurrent(supervisor) || !await supervisor.verify())) return null;
  if (!isVoiceScopeCurrent(supervisor) || signal?.aborted) return null;
  const baseline = captureSessionTurnBaseline(sessionId);
  const submission = await sync.submitMessage(sessionId, userText, undefined, undefined, {
    callerSurface: 'voice_turn',
    forceImmediate: true,
  });
  const submittedUserLocalId = submission?.localId;
  if (supervisor && !submittedUserLocalId) throw new Error('voice_submission_unconfirmed');
  return async () => {
    const reply = await waitForTurnFinalAssistantText({ sessionId, baseline, signal, submittedUserLocalId });
    // Managed presence omits controller changes. Recheck before sending a reply to TTS or a relay.
    if (reply && supervisor && (signal?.aborted || !isVoiceScopeCurrent(supervisor) || !await supervisor.verify())) return null;
    return !signal?.aborted && isVoiceScopeCurrent(supervisor) ? reply : null;
  };
}
