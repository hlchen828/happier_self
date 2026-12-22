import type { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { hostIssue } from '@/sync/domains/machines/supervisionHostIssue';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import type { VoiceSettings } from '@/sync/domains/settings/voiceSettings';
import { storage } from '@/sync/domains/state/storage';
import { VOICE_AGENT_GLOBAL_SESSION_ID } from '@/voice/agent/voiceAgentGlobalSessionId';
import { isHandsFreeSttEnabled, isReadAloudAvailable, resolveLocalVoiceAdapterSettings } from '@/voice/local/localVoiceSettings';

export type SupervisorVoiceTarget = Readonly<{
    runtime: ReturnType<typeof useSupervisionRuntime>;
    scope: ServerAccountScope;
}>;

export function resolveSupervisorVoiceMode(voice: VoiceSettings, hostedEnabled: boolean) {
    if (voice.providerId === 'off') return null;
    if (voice.providerId === 'realtime_elevenlabs') {
        const { billingMode, byo } = voice.adapters.realtime_elevenlabs;
        return (billingMode === 'byo' ? byo.agentId?.trim() && byo.apiKey : hostedEnabled) ? 'relay' : null;
    }
    const { config } = resolveLocalVoiceAdapterSettings({ voice });
    if (config.conversationMode === 'agent' || config.tts?.autoSpeakReplies === false || !isReadAloudAvailable({ voice })) return null;
    const stt = config.stt;
    if ((stt?.provider === 'openai_compat' && !stt.openaiCompat.baseUrl?.trim())
        || (stt?.provider === 'google_gemini' && !stt.googleGemini.apiKey)) return null;
    return isHandsFreeSttEnabled({ voice }) ? 'handsFree' : 'direct';
}

/** Presence alone is not authorization. The private, writable supervisor must match the host and controller. */
export function canTalkToSupervisor({ runtime, scope }: SupervisorVoiceTarget): boolean {
    const state = storage.getState();
    const id = runtime.state?.sessionId;
    const machineId = state.settings.supervisionSettingsV1.machineId;
    if (!id || id !== id.trim() || id === VOICE_AGENT_GLOBAL_SESSION_ID || !runtime.state?.runtimeId?.trim()
        || !machineId || !runtime.supported || runtime.status !== 'running' || runtime.state.state !== 'running'
        || runtime.serverId !== scope.serverId || runtime.accountId !== scope.accountId || !runtime.isCurrent()
        || !areServerAccountScopesEqual(scope, getActiveServerAccountScope()) || state.socketStatus !== 'connected') return false;
    const host = state.machines[machineId];
    const session = state.sessions[id];
    if (!host || hostIssue(host, machineId) || !session?.active || session.id !== id || session.archivedAt != null
        || session.accessLevel === 'view' || !session.serverId || !areServerProfileIdentifiersEquivalent(session.serverId, scope.serverId)
        || session.metadata?.machineId !== machineId || session.metadata.supervisionSessionV1 !== true) return false;
    const controller = session.metadata.supervisionControllerAccountIdV1;
    if (controller != null && controller !== scope.accountId) return false;
    if (host.managed) return state.settings.supervisionSettingsV1.enabled && controller === scope.accountId && session.accessLevel === 'admin';
    return session.owner === scope.accountId || (!session.owner && session.accessLevel == null);
}
