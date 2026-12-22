import { getActionSpec } from '@happier-dev/protocol';
import { isVoiceScopeCurrent, type SupervisorVoiceScope } from '@/voice/session/types';
import { submitVoiceSessionTurn } from '@/voice/runtime/submitVoiceSessionTurn';

/** The provider sees a fixed alias, never a real session id or the account tool registry. */
export function createSupervisorRelay(supervisor: SupervisorVoiceScope) {
  return async (parameters: unknown): Promise<string> => {
    const parsed = getActionSpec('session.message.send').inputSchema.safeParse(parameters);
    const data = parsed.success ? parsed.data : null;
    if (!data || typeof data !== 'object' || !('message' in data) || typeof data.message !== 'string'
      || !data.message.trim() || ('sessionId' in data && data.sessionId != null && data.sessionId !== 'supervisor')) {
      return JSON.stringify({ ok: false, errorCode: 'invalid_parameters' });
    }
    try {
      const readReply = await submitVoiceSessionTurn({ sessionId: supervisor.sessionId, userText: data.message, signal: supervisor.signal, supervisor });
      const reply = await readReply?.();
      if (reply && isVoiceScopeCurrent(supervisor)) {
        return JSON.stringify({ ok: true, reply });
      }
    } catch {
      // Provider-facing failures must not include the session id, server details or raw errors.
    }
    return JSON.stringify({ ok: false, errorCode: 'supervisor_reply_unavailable' });
  };
}
