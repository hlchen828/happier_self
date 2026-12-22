import { VOICE_AGENT_GLOBAL_SESSION_ID } from '@/voice/agent/voiceAgentGlobalSessionId';
import { isVoiceScopeCurrent, type SupervisorVoiceScope } from './types';
import type { VoiceAdapterController, VoiceAdapterId, VoiceSessionSnapshot } from './types';
import { getVoiceSessionSnapshot, setVoiceSessionSnapshot } from './voiceSessionStore';

export type VoiceSessionManager = Readonly<{
  startSupervisor: (supervisor: SupervisorVoiceScope) => Promise<boolean>;
  stopSupervisor: (supervisor: SupervisorVoiceScope) => Promise<void>;
  toggle: (sessionId: string, supervisor?: SupervisorVoiceScope) => Promise<void>;
  stop: (sessionId: string) => Promise<void>;
  interrupt: (sessionId: string) => Promise<void>;
  sendContextUpdate: (sessionId: string, update: string) => void;
  getSnapshot: () => VoiceSessionSnapshot;
}>;

export function createVoiceSessionManager(deps: Readonly<{
  resolveActiveAdapterId: () => VoiceAdapterId | 'off';
  getAdapter: (adapterId: VoiceAdapterId) => VoiceAdapterController | null;
}>): VoiceSessionManager {
  const refreshFromAdapter = (adapter: VoiceAdapterController | null) => {
    if (!adapter) return;
    setVoiceSessionSnapshot(adapter.getSnapshot());
  };

  const resolveActiveAdapter = (): VoiceAdapterController | null => {
    const adapterId = deps.resolveActiveAdapterId();
    if (adapterId === 'off') return null;
    return deps.getAdapter(adapterId);
  };

  const ensureAdapterSnapshotFallback = (adapterId: VoiceAdapterId, sessionId: string) => {
    const current = getVoiceSessionSnapshot();
    if (current.adapterId === adapterId && current.sessionId === sessionId) return;
    setVoiceSessionSnapshot({
      adapterId,
      sessionId,
      status: 'connecting',
      mode: 'idle',
      canStop: true,
    });
  };

  // Pin the actual adapter: the settings and the preferred snapshot can change before cleanup.
  let owned: { sessionId: string; adapter: VoiceAdapterController; supervisor: SupervisorVoiceScope; stopping?: Promise<void> } | null = null;
  const stopSupervisor = async (supervisor: SupervisorVoiceScope) => {
    const call = owned;
    if (!call || supervisor !== call.supervisor) return;
    call.stopping ??= call.adapter.stop({ sessionId: call.sessionId }).finally(() => {
      owned = null;
      refreshFromAdapter(call.adapter);
    });
    await call.stopping;
  };

  const startSupervisor = async (supervisor: SupervisorVoiceScope) => {
    const { sessionId } = supervisor;
    const adapter = resolveActiveAdapter();
    if (!sessionId.trim() || sessionId === VOICE_AGENT_GLOBAL_SESSION_ID || owned || !adapter || !isVoiceScopeCurrent(supervisor)
      || getVoiceSessionSnapshot().status !== 'disconnected' || adapter.getSnapshot().status !== 'disconnected') return false;
    owned = { sessionId, adapter, supervisor };
    ensureAdapterSnapshotFallback(adapter.id, sessionId);
    try {
      await adapter.start({ sessionId, supervisor: { ...supervisor,
        isCurrent: () => owned?.supervisor === supervisor && !owned.stopping && supervisor.isCurrent(),
      } });
      if (owned?.supervisor !== supervisor || !isVoiceScopeCurrent(supervisor)) return false;
      refreshFromAdapter(adapter);
      const { status } = adapter.getSnapshot();
      return status === 'connected' || status === 'connecting';
    } catch (error) {
      await stopSupervisor(supervisor);
      throw error;
    }
  };

  const toggle = async (sessionId: string, supervisor?: SupervisorVoiceScope) => {
    if (owned || supervisor) {
      if (!owned || owned.stopping || owned.supervisor !== supervisor || owned.sessionId !== sessionId || !isVoiceScopeCurrent(supervisor)) return;
      const { adapter } = owned;
      await adapter.toggle({ sessionId });
      if (owned?.supervisor === supervisor) refreshFromAdapter(adapter);
      return;
    }
    const snap = getVoiceSessionSnapshot();
    const adapterId = deps.resolveActiveAdapterId();
    // If voice is currently active but settings flipped to off, allow toggle to hang up.
    if (adapterId === 'off') {
      if (snap.status !== 'disconnected') {
        await stop(snap.sessionId ?? sessionId);
      }
      return;
    }
    const adapter = deps.getAdapter(adapterId);
    if (!adapter) return;

    // Give UI immediate feedback even if adapter takes time to transition.
    ensureAdapterSnapshotFallback(adapterId, sessionId);

    try {
      await adapter.toggle({ sessionId });
    } finally {
      // A rejected toggle must not leave the optimistic 'connecting' placeholder behind.
      refreshFromAdapter(adapter);
    }
  };

  const stop = async (sessionId: string) => {
    if (owned) return stopSupervisor(owned.supervisor);
    const snap = getVoiceSessionSnapshot();
    if (snap.status === 'disconnected') return;
    if (!snap.adapterId) {
      setVoiceSessionSnapshot({
        adapterId: null,
        sessionId: null,
        status: 'disconnected',
        mode: 'idle',
        canStop: false,
      });
      return;
    }

    const adapter = deps.getAdapter(snap.adapterId);
    if (!adapter) {
      setVoiceSessionSnapshot({
        adapterId: null,
        sessionId: null,
        status: 'disconnected',
        mode: 'idle',
        canStop: false,
      });
      return;
    }

    await adapter.stop({ sessionId });
    refreshFromAdapter(adapter);
  };

  const interrupt = async (sessionId: string) => {
    if (owned && (owned.stopping || owned.sessionId !== sessionId)) return;
    const snap = getVoiceSessionSnapshot();
    if (!snap.adapterId) return;
    const adapter = deps.getAdapter(snap.adapterId);
    if (!adapter) return;
    await adapter.interrupt({ sessionId });
    refreshFromAdapter(adapter);
  };

  const sendContextUpdate = (sessionId: string, update: string) => {
    const adapter = resolveActiveAdapter();
    if (!adapter) return;
    adapter.sendContextUpdate({ sessionId, update });
  };

  return {
    startSupervisor,
    stopSupervisor,
    toggle,
    stop,
    interrupt,
    sendContextUpdate,
    getSnapshot: () => getVoiceSessionSnapshot(),
  };
}
