import { chmodSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { INSTALLABLE_KEYS } from '@happier-dev/protocol';

import type { Credentials } from '@/persistence';
import { DEFAULT_MEMORY_SETTINGS, readMemorySettingsFromDisk, type MemorySettingsV1 } from '@/settings/memorySettings';
import { configuration } from '@/configuration';
import { subscribeOptionalRuntimeInstallSuccess } from '@/installables/runtime/optionalRuntimeInstallables';
import { subscribeActiveAccountSettingsSnapshot } from '@/settings/accountSettings/activeAccountSettingsSnapshot';

import { resolveMemoryIndexPaths } from './memoryIndexPaths';
import { openSummaryShardIndexDb, type SummaryShardIndexDbHandle } from './summaryShardIndexDb';
import { openDeepIndexDb, type DeepIndexDbHandle } from './deepIndex/deepIndexDb';
import type { DecryptedTranscriptRow } from '@/session/replay/decryptTranscriptRows';
import { fetchSessionById, type RawSessionListRow, type RawSessionRecord } from '@/session/transport/http/sessionsHttp';
import {
  resolveSessionEncryptionContextFromCredentials,
  resolveSessionStoredContentEncryptionMode,
  type SessionEncryptionContext,
  type SessionStoredContentEncryptionMode,
} from '@/session/transport/encryption/sessionEncryptionContext';
import { decryptTranscriptRows } from '@/session/replay/decryptTranscriptRows';
import { fetchEncryptedTranscriptMessagesPage } from '@/session/replay/fetchEncryptedTranscriptMessages';
import { logger } from '@/ui/logger';
import { startSingleFlightIntervalLoop, type SingleFlightIntervalLoopHandle } from '@/daemon/lifecycle/singleFlightIntervalLoop';
import { fetchSessionsPage } from '@/session/transport/http/sessionsHttp';
import { syncMemoryHintsForSessionsOnce } from './syncMemoryHintsForSessionsOnce';
import { runMemoryHintsExecutionRun } from './hints/runMemoryHintsExecutionRun';
import { commitMemorySystemRecords } from '@/session/systemRecords/memory/commitMemorySystemRecords';
import { fetchMemorySummaryShardSystemRecords } from '@/session/systemRecords/memory/fetchMemorySystemRecords';
import { logServerEndpointFailure } from '@/api/client/serverEndpointFailureLog';
import { syncDeepIndexForSessionsOnce } from './deepIndex/syncDeepIndexForSessionsOnce';
import { resolveEmbeddingsProvider } from './deepIndex/embeddings/resolveEmbeddingsProvider';
import {
  buildUnavailableMemoryEmbeddingsDiagnostics,
  resolveOperationalMemoryEmbeddingsSettings,
  type OperationalMemoryEmbeddingsDiagnostics,
} from './resolveOperationalMemoryEmbeddingsSettings';
import { isLocalMemorySession, readTrustedSessionMachineId } from './sessionSource';
import { selectSessionsForBackfill } from './inventory/selectSessionsForBackfill';
import { enforceMemoryDiskBudgets } from './enforceMemoryDiskBudgets';
import { deriveSettingsSecretsReadKeysForCredentials } from '@/settings/secrets/settingsSecretsKey';
import type { EmbeddingsProviderResolution } from './deepIndex/embeddings/embeddingsProviderTypes';
import { openNativeMemoryIndex, type NativeMemoryIndex } from './nativeSources/nativeMemoryIndex';
import { isLegacyUnclassifiedTranscriptRow } from './semanticTranscript/legacyUnclassifiedTranscriptRows';
import { extractMemoryIndexableTranscriptItemFromDecryptedRow } from './semanticTranscript/extractMemoryIndexableTranscriptItem';

export type MemoryWorkerHandle = Readonly<{
  stop: () => void;
  reloadSettings: () => Promise<void>;
  clearIndex: () => Promise<void>;
  ensureUpToDate: (sessionId?: string) => Promise<void>;
  getSourceMachineId: () => string;
  retainLocalSessionIds: (sessionIds: readonly string[]) => Promise<readonly string[]>;
  getSettings: () => MemorySettingsV1;
  getEmbeddingsDiagnostics: () => OperationalMemoryEmbeddingsDiagnostics;
  getWorkerStatus?: () => Readonly<{
    state: 'disabled' | 'idle' | 'inventorying' | 'indexing' | 'waiting' | 'backoff' | 'error';
    lastTickAtMs: number | null;
    lastInventoryAtMs: number | null;
    currentSessionId: string | null;
    currentPhase: string | null;
  }>;
  getTier1DbPath: () => string | null;
  getDeepDbPath: () => string | null;
  getNativeMemoryIndex?: () => NativeMemoryIndex | null;
  getNativeSourcesSignal?: () => AbortSignal;
}>;

function bestEffortChmod700(dir: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort
  }
}

function readSessionCreatedAtMs(raw: unknown): number {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 0;
  const createdAt = (raw as Record<string, unknown>).createdAt;
  const n = typeof createdAt === 'number' ? createdAt : Number(createdAt);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function dedupeAndOrderDecryptedRows(rows: readonly DecryptedTranscriptRow[]): DecryptedTranscriptRow[] {
  const bySeq = new Map<number, DecryptedTranscriptRow>();
  for (const row of rows) bySeq.set(row.seq, row);
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

function filterRowsByCoveragePolicy(params: Readonly<{
  sessionId: string;
  rows: readonly DecryptedTranscriptRow[];
  settings: MemorySettingsV1;
  nowMs: number;
}>): DecryptedTranscriptRow[] {
  const policy = params.settings.coveragePolicy ?? { type: 'full' as const };
  let rows = [...params.rows];

  if (policy.type === 'latest_days') {
    const minCreatedAtMs = params.nowMs - Math.max(1, Math.trunc(policy.days)) * 24 * 60 * 60 * 1000;
    rows = rows.filter((row) => row.createdAtMs >= minCreatedAtMs);
  } else if (policy.type === 'since_enabled') {
    const enabledAtMs = Math.max(0, Math.trunc(params.settings.enabledAtMs ?? 0));
    if (enabledAtMs > 0) rows = rows.filter((row) => row.createdAtMs >= enabledAtMs);
  } else if (policy.type === 'latest_messages') {
    const maxSemanticMessages = Math.max(1, Math.trunc(policy.maxSemanticMessagesPerSession));
    let semanticCount = 0;
    const selectedReversed: DecryptedTranscriptRow[] = [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      selectedReversed.push(row);
      if (extractMemoryIndexableTranscriptItemFromDecryptedRow({
        sessionId: params.sessionId,
        row,
        index: i,
        contentPolicy: params.settings.contentPolicy,
      })) {
        semanticCount += 1;
      }
      if (semanticCount >= maxSemanticMessages) break;
    }
    rows = selectedReversed.reverse();
  }

  return rows;
}

function logMemoryWorkerServerEndpointFailure(operation: string, error: unknown): void {
  logServerEndpointFailure({
    logger,
    operation: `memory worker ${operation}`,
    error,
  });
}

export async function startMemoryWorker(params: Readonly<{
  credentials: Credentials;
  machineId: string;
  env?: NodeJS.ProcessEnv;
  sessionChanges?: Readonly<{
    onSessionChange: (listener: (sessionId: string | null, signal?: AbortSignal) => Promise<void>) => () => void;
  }>;
  deps?: Readonly<{
    fetchDecryptedTranscriptPageAfterSeq: (args: Readonly<{ sessionId: string; afterSeq: number; limit: number }>) => Promise<DecryptedTranscriptRow[]>;
    fetchCommittedSummaryShards?: (sessionId: string) => Promise<import('@happier-dev/protocol').SessionSummaryShardV1[]>;
  }>;
}>): Promise<MemoryWorkerHandle> {
  let stopped = false;
  const paths = resolveMemoryIndexPaths();
  let settings: MemorySettingsV1 = DEFAULT_MEMORY_SETTINGS;
  let tier1: SummaryShardIndexDbHandle | null = null;
  let deep: DeepIndexDbHandle | null = null;
  let native: NativeMemoryIndex | null = null;
  let nativeController = new AbortController();
  let nativeRefresh: Promise<void> | null = null;
  const refreshNativeSources = async (): Promise<void> => {
    if (stopped || !settings.enabled || !native) return;
    if (nativeRefresh) return nativeRefresh;
    const signal = nativeController.signal;
    const refreshing = native.refresh(settings.nativeSources ?? [], signal).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    }).finally(() => { if (nativeRefresh === refreshing) nativeRefresh = null; });
    nativeRefresh = refreshing;
    return refreshing;
  };
  let inventoryRefresh: Promise<void> | null = null;
  let inventoryRead: AbortController | null = null;
  let inventoryRequested = false;
  const sessionObservations = new Map<string, RawSessionListRow | RawSessionRecord>();
  const pendingSessionIds = new Set<string>();
  const sessionReads = new Map<string, AbortController>();
  let unsubscribeSessionChanges = () => {};
  let workLoop: SingleFlightIntervalLoopHandle | null = null;
  let workLoopIntervalMs: number | null = null;
  let candidateSessionIds: string[] = [];
  let candidateCursor = 0;
  const candidateAllowInitialBackfillSessionIds = new Set<string>();
  const candidateObservedSeqBySessionId = new Map<string, number>();
  const sessionCtxCache = new Map<string, SessionEncryptionContext>();
  const sessionModeCache = new Map<string, SessionStoredContentEncryptionMode>();
  let workerState: 'disabled' | 'idle' | 'inventorying' | 'indexing' | 'waiting' | 'backoff' | 'error' = 'idle';
  let lastTickAtMs: number | null = null;
  let lastInventoryAtMs: number | null = null;
  let currentSessionId: string | null = null;
  let currentPhase: string | null = null;
  const settingsSecretsReadKeys = deriveSettingsSecretsReadKeysForCredentials(params.credentials);
  let embeddingsDiagnostics: OperationalMemoryEmbeddingsDiagnostics =
    buildUnavailableMemoryEmbeddingsDiagnostics(DEFAULT_MEMORY_SETTINGS.embeddings);
  let embeddingsResolutionEpoch: Readonly<{
    settings: MemorySettingsV1;
    promise: Promise<EmbeddingsProviderResolution | null>;
  }> | null = null;
  let unsubscribeOptionalRuntimeInstallSuccess = () => {};
  let unsubscribeAccountSettingsSnapshot = () => {};

  const resolveEmbeddingsDiagnosticsForSettings = async (
    requestedSettings: MemorySettingsV1,
  ): Promise<EmbeddingsProviderResolution | null> => {
    const embeddings = resolveOperationalMemoryEmbeddingsSettings(requestedSettings.embeddings);
    if (!embeddings?.enabled || !embeddings.providerConfig || !embeddings.providerKind || !embeddings.modelId) {
      embeddingsDiagnostics = buildUnavailableMemoryEmbeddingsDiagnostics(requestedSettings.embeddings);
      return null;
    }

    if (embeddings.providerKind === 'local_transformers') {
      embeddingsDiagnostics = {
        mode: embeddings.mode,
        presetId: embeddings.presetId,
        providerKind: embeddings.providerKind,
        modelId: embeddings.modelId,
        runtimeState: 'downloading',
        usingFallback: true,
      };
    }

    const cacheDir = join(paths.modelsDir, 'transformers');
    try {
      mkdirSync(cacheDir, { recursive: true });
      bestEffortChmod700(cacheDir);
    } catch {
      // best-effort
    }

    const resolution = await resolveEmbeddingsProvider({
      settings: embeddings,
      cacheDir,
      settingsSecretsReadKeys,
    });
    if (stopped) return null;
    if (settings !== requestedSettings) {
      return null;
    }
    embeddingsDiagnostics = {
      mode: resolution.mode,
      presetId: resolution.presetId,
      providerKind: resolution.providerKind,
      modelId: resolution.modelId,
      runtimeState: resolution.runtimeState,
      usingFallback: resolution.usingFallback,
    };
    return resolution;
  };

  const refreshEmbeddingsDiagnostics = (): Promise<EmbeddingsProviderResolution | null> => {
    const requestedSettings = settings;
    // A settings object is one provider-resolution epoch. Periodic indexing reuses its
    // settled failure; memory-policy publication, reload, explicit ensure, or successful
    // runtime installation starts the next deliberate attempt.
    if (embeddingsResolutionEpoch?.settings === requestedSettings) {
      return embeddingsResolutionEpoch.promise;
    }
    const promise = resolveEmbeddingsDiagnosticsForSettings(requestedSettings);
    embeddingsResolutionEpoch = { settings: requestedSettings, promise };
    return promise;
  };

  const retryEmbeddingsAfterExternalStateChange = (failureMessage: string): void => {
    if (stopped) return;
    embeddingsResolutionEpoch = null;
    void refreshEmbeddingsDiagnostics().catch((error: unknown) => {
      if (stopped) return;
      logger.warn(failureMessage, {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  };

  unsubscribeAccountSettingsSnapshot = subscribeActiveAccountSettingsSnapshot(() => {
    if (resolveOperationalMemoryEmbeddingsSettings(settings.embeddings)?.providerKind !== 'local_transformers') return;
    retryEmbeddingsAfterExternalStateChange('[memoryWorker] Embeddings initialization after account-settings refresh failed');
  });

  unsubscribeOptionalRuntimeInstallSuccess = subscribeOptionalRuntimeInstallSuccess((key) => {
    if (key !== INSTALLABLE_KEYS.LOCAL_EMBEDDINGS || stopped) return;
    if (resolveOperationalMemoryEmbeddingsSettings(settings.embeddings)?.providerKind !== 'local_transformers') return;
    retryEmbeddingsAfterExternalStateChange('[memoryWorker] Embeddings initialization after runtime installation failed');
  });

  const applySessionObservation = (sessionId: string, raw: RawSessionListRow | RawSessionRecord | null, enqueue = false): boolean => {
    const previous = sessionObservations.get(sessionId);
    const sourceMachineId = readTrustedSessionMachineId(raw);
    tier1?.reconcileSessionSource(sessionId, sourceMachineId);
    deep?.reconcileSessionSource(sessionId, sourceMachineId);
    if (raw?.id !== sessionId || !isLocalMemorySession(raw, params.machineId) || raw.cloudCopyLeftAt != null) {
      sessionObservations.delete(sessionId);
      sessionCtxCache.delete(sessionId);
      sessionModeCache.delete(sessionId);
      pendingSessionIds.delete(sessionId);
      return false;
    }
    sessionObservations.set(sessionId, raw);
    sessionCtxCache.set(sessionId, resolveSessionEncryptionContextFromCredentials(params.credentials, raw));
    sessionModeCache.set(sessionId, resolveSessionStoredContentEncryptionMode(raw));
    if (enqueue && (!previous || previous.seq !== raw.seq || previous.dataEncryptionKey !== raw.dataEncryptionKey
      || previous.encryptionMode !== raw.encryptionMode)) {
      pendingSessionIds.add(sessionId);
      if (!candidateSessionIds.includes(sessionId)) candidateSessionIds.push(sessionId);
    }
    candidateObservedSeqBySessionId.set(sessionId, raw.seq);
    if (settings.backfillPolicy === 'new_only' && settings.enabledAtMs > 0 && readSessionCreatedAtMs(raw) >= settings.enabledAtMs) {
      candidateAllowInitialBackfillSessionIds.add(sessionId);
    }
    return true;
  };

  // Background reads use the validated observation owned by the live inventory/change path.
  // Explicit query/refresh admission still uses retainLocalSessionIds's current HTTP proof.
  const retainObservedLocalSessionIds = async (sessionIds: readonly string[]): Promise<readonly string[]> => {
    const missing = sessionIds.filter((id) => !sessionObservations.has(id));
    if (missing.length > 0) await retainLocalSessionIds(missing);
    return sessionIds.filter((id) => sessionObservations.has(id));
  };

  const retainLocalSessionIds = async (sessionIds: readonly string[]): Promise<readonly string[]> => {
    const local: string[] = [];
    for (const sessionId of new Set(sessionIds)) {
      if (stopped || !settings.enabled) break;
      let raw: Awaited<ReturnType<typeof fetchSessionById>> = null;
      try {
        raw = await fetchSessionById({ token: params.credentials.token, sessionId });
      } catch (error) {
        logMemoryWorkerServerEndpointFailure('source verification', error);
      }
      if (stopped || !settings.enabled) break;
      if (applySessionObservation(sessionId, raw)) local.push(sessionId);
    }
    return local;
  };

  const hasCustomDeps = Boolean(params.deps);
  const deps =
    params.deps ??
    ({
      fetchDecryptedTranscriptPageAfterSeq: async (
        args: Readonly<{ sessionId: string; afterSeq: number; limit: number }>,
      ): Promise<DecryptedTranscriptRow[]> => {
        try {
          let ctx = sessionCtxCache.get(args.sessionId);
          if (!ctx) {
            const raw = await fetchSessionById({ token: params.credentials.token, sessionId: args.sessionId });
            if (!raw) return [];
            ctx = resolveSessionEncryptionContextFromCredentials(params.credentials, raw);
            sessionCtxCache.set(args.sessionId, ctx);
            sessionModeCache.set(args.sessionId, resolveSessionStoredContentEncryptionMode(raw));
          }

          const encrypted = await fetchEncryptedTranscriptMessagesPage({
            token: params.credentials.token,
            sessionId: args.sessionId,
            afterSeq: args.afterSeq,
            limit: args.limit,
            roles: ['user', 'agent'],
            scope: 'main',
          });

          const legacy = await fetchEncryptedTranscriptMessagesPage({
            token: params.credentials.token,
            sessionId: args.sessionId,
            afterSeq: args.afterSeq,
            limit: args.limit,
            scope: 'main',
          });
          const decrypted = decryptTranscriptRows({
            ctx,
            rows: [
              ...encrypted.messages,
              ...legacy.messages.filter(isLegacyUnclassifiedTranscriptRow),
            ],
          });
          return decrypted;
        } catch (error) {
          logMemoryWorkerServerEndpointFailure('transcript page', error);
          throw error;
        }
      },
    } as const);

  const fetchSelectedDecryptedRowsForLightIndex = async (sessionId: string): Promise<DecryptedTranscriptRow[]> => {
    try {
      let ctx = sessionCtxCache.get(sessionId);
      if (!ctx) {
        const raw = await fetchSessionById({ token: params.credentials.token, sessionId });
        if (!raw) return [];
        ctx = resolveSessionEncryptionContextFromCredentials(params.credentials, raw);
        sessionCtxCache.set(sessionId, ctx);
        sessionModeCache.set(sessionId, resolveSessionStoredContentEncryptionMode(raw));
      }

      const pageLimit = Math.max(1, Math.min(500, Math.trunc(configuration.memoryMaxTranscriptWindowMessages)));
      const policy = settings.coveragePolicy ?? { type: 'full' as const };
      const maxRoleRows = policy.type === 'latest_messages'
        ? Math.max(pageLimit, Math.trunc(policy.maxSemanticMessagesPerSession) * 4)
        : 100_000;
      type EncryptedTranscriptMessageRow = Awaited<ReturnType<typeof fetchEncryptedTranscriptMessagesPage>>['messages'][number];
      const rows: EncryptedTranscriptMessageRow[] = [];
      let beforeSeq: number | undefined;

      while (rows.length < maxRoleRows) {
        const page = await fetchEncryptedTranscriptMessagesPage({
          token: params.credentials.token,
          sessionId,
          limit: Math.min(pageLimit, maxRoleRows - rows.length),
          ...(typeof beforeSeq === 'number' ? { beforeSeq } : {}),
          roles: ['user', 'agent'],
          scope: 'main',
        });
        rows.push(...page.messages);
        if (!page.hasMore || typeof page.nextBeforeSeq !== 'number') break;
        beforeSeq = page.nextBeforeSeq;
      }

      const legacy = await fetchEncryptedTranscriptMessagesPage({
        token: params.credentials.token,
        sessionId,
        limit: pageLimit,
        scope: 'main',
      });
      rows.push(...legacy.messages.filter(isLegacyUnclassifiedTranscriptRow));

      const decrypted = dedupeAndOrderDecryptedRows(decryptTranscriptRows({ ctx, rows }));
      return filterRowsByCoveragePolicy({
        sessionId,
        rows: decrypted,
        settings,
        nowMs: Date.now(),
      });
    } catch (error) {
      logMemoryWorkerServerEndpointFailure('selected transcript rows', error);
      throw error;
    }
  };

  const stopLoop = (): void => {
    inventoryRequested = false;
    inventoryRead?.abort();
    inventoryRead = null;
    pendingSessionIds.clear();
    for (const read of sessionReads.values()) read.abort();
    sessionReads.clear();
    sessionObservations.clear();
    sessionCtxCache.clear();
    sessionModeCache.clear();
    workLoop?.stop();
    workLoop = null;
    workLoopIntervalMs = null;
    candidateSessionIds = [];
    candidateCursor = 0;
    candidateAllowInitialBackfillSessionIds.clear();
    candidateObservedSeqBySessionId.clear();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribeSessionChanges();
    unsubscribeOptionalRuntimeInstallSuccess();
    unsubscribeOptionalRuntimeInstallSuccess = () => {};
    unsubscribeAccountSettingsSnapshot();
    unsubscribeAccountSettingsSnapshot = () => {};
    stopLoop();
    nativeController.abort();
    native?.close();
    native = null;
    try {
      tier1?.close();
    } catch {
      // best-effort
    }
    tier1 = null;
    try {
      deep?.close();
    } catch {
      // best-effort
    }
    deep = null;
  };

  const syncHintsForSessions = async (
    sessionIds: readonly string[],
    options?: Readonly<{ allowInitialBackfillWhenUninitializedSessionIds?: readonly string[]; background?: boolean }>,
  ): Promise<void> => {
    if (stopped) return;
    if (!settings.enabled) return;
    if (!tier1) return;
    if (sessionIds.length === 0) return;

    const requestedSettings = settings;
    const activeTier1 = tier1;
    const verifySources = options?.background ? retainObservedLocalSessionIds : retainLocalSessionIds;
    const observations = sessionIds.map((id) => [id, sessionObservations.get(id)] as const);
    const shouldContinue = () => !stopped && settings === requestedSettings && settings.enabled && tier1 === activeTier1
      && (!options?.background || observations.every(([id, row]) => sessionObservations.get(id) === row));
    const localSessionIds = await verifySources(sessionIds);
    if (localSessionIds.length === 0 || !shouldContinue() || !tier1) return;
    const pending = await syncMemoryHintsForSessionsOnce({
      sessionIds: localSessionIds,
      shouldContinue,
      ...(options?.allowInitialBackfillWhenUninitializedSessionIds
        ? { allowInitialBackfillWhenUninitializedSessionIds: options.allowInitialBackfillWhenUninitializedSessionIds }
        : {}),
      initialCursorSeqBySessionId: candidateObservedSeqBySessionId,
      tier1,
      settings: {
        enabled: settings.enabled,
        indexMode: settings.indexMode,
        backfillPolicy: settings.backfillPolicy,
        coveragePolicy: settings.coveragePolicy,
        contentPolicy: settings.contentPolicy,
        hints: {
          updateMode: settings.hints.updateMode,
          idleDelayMs: settings.hints.idleDelayMs,
          windowSizeMessages: settings.hints.windowSizeMessages,
          targetShardMessages: settings.hints.targetShardMessages,
          minShardMessages: settings.hints.minShardMessages,
          targetShardChars: settings.hints.targetShardChars,
          maxShardChars: settings.hints.maxShardChars,
          maxSummaryChars: settings.hints.maxSummaryChars,
          maxKeywords: settings.hints.maxKeywords,
          maxEntities: settings.hints.maxEntities,
          maxDecisions: settings.hints.maxDecisions,
          maxRunsPerHour: settings.hints.maxRunsPerHour,
          maxShardsPerSession: settings.hints.maxShardsPerSession,
          failureBackoffBaseMs: settings.hints.failureBackoffBaseMs,
          failureBackoffMaxMs: settings.hints.failureBackoffMaxMs,
        },
      },
      now: () => Date.now(),
      fetchRecentDecryptedRows: async (sessionId) => {
        const rows = hasCustomDeps
          ? await deps.fetchDecryptedTranscriptPageAfterSeq({ sessionId, afterSeq: 0, limit: configuration.memoryMaxTranscriptWindowMessages })
          : await fetchSelectedDecryptedRowsForLightIndex(sessionId);
        if (!shouldContinue()) return [];
        return (await verifySources([sessionId])).length > 0 ? rows : [];
      },
      fetchCommittedSummaryShards: async (sessionId) => {
        if (deps.fetchCommittedSummaryShards) {
          const shards = await deps.fetchCommittedSummaryShards(sessionId);
          if (!shouldContinue()) return [];
          return (await verifySources([sessionId])).length > 0 ? shards : [];
        }
        try {
          let ctx = sessionCtxCache.get(sessionId);
          let mode = sessionModeCache.get(sessionId);
          if (!ctx || !mode) {
            const raw = await fetchSessionById({ token: params.credentials.token, sessionId });
            if (!raw) return [];
            ctx = resolveSessionEncryptionContextFromCredentials(params.credentials, raw);
            mode = resolveSessionStoredContentEncryptionMode(raw);
            sessionCtxCache.set(sessionId, ctx);
            sessionModeCache.set(sessionId, mode);
          }
          const shards = await fetchMemorySummaryShardSystemRecords({ token: params.credentials.token, sessionId, mode, ctx });
          if (!shouldContinue()) return [];
          return (await verifySources([sessionId])).length > 0 ? shards : [];
        } catch (error) {
          logMemoryWorkerServerEndpointFailure('summary system records', error);
          throw error;
        }
      },
      runSummarizer: async (prompt, sessionId) => {
        if (!shouldContinue() || (await verifySources([sessionId])).length === 0) throw new Error('Memory source unavailable');
        return await runMemoryHintsExecutionRun({
          cwd: configuration.activeServerDir,
          sessionId,
          backendId: settings.hints.summarizerBackendId,
          modelId: settings.hints.summarizerModelId,
          permissionMode: settings.hints.summarizerPermissionMode,
          prompt,
        });
      },
      commitArtifacts: async ({ sessionId, shardPayload, synopsisPayload }) => {
        if (!shouldContinue() || (await verifySources([sessionId])).length === 0) throw new Error('Memory source unavailable');
        let ctx = sessionCtxCache.get(sessionId);
        if (!ctx) {
          const raw = await fetchSessionById({ token: params.credentials.token, sessionId });
          if (!raw) return;
          ctx = resolveSessionEncryptionContextFromCredentials(params.credentials, raw);
          sessionCtxCache.set(sessionId, ctx);
        }
        const mode = sessionModeCache.get(sessionId) ?? 'e2ee';
        await commitMemorySystemRecords({
          credentials: params.credentials,
          sessionId,
          mode,
          ctx,
          shard: { sessionId, payload: shardPayload },
          synopsis: synopsisPayload ? { sessionId, payload: synopsisPayload } : null,
        });
      },
    });
    if (options?.background && !stopped && settings === requestedSettings && settings.enabled) {
      for (const id of pending) if (sessionObservations.has(id)) pendingSessionIds.add(id);
    }
  };

  const syncDeepForSessions = async (sessionIds: readonly string[], background = false): Promise<void> => {
    if (stopped) return;
    if (!settings.enabled) return;
    if (settings.indexMode !== 'deep') return;
    if (!tier1) return;
    if (!deep) return;
    if (sessionIds.length === 0) return;

    const requestedSettings = settings;
    const activeTier1 = tier1;
    const activeDeep = deep;
    const verifySources = background ? retainObservedLocalSessionIds : retainLocalSessionIds;
    const observations = sessionIds.map((id) => [id, sessionObservations.get(id)] as const);
    const shouldContinue = () => !stopped && settings === requestedSettings && settings.enabled && tier1 === activeTier1 && deep === activeDeep
      && (!background || observations.every(([id, row]) => sessionObservations.get(id) === row));
    const embeddings = resolveOperationalMemoryEmbeddingsSettings(settings.embeddings);
    const embeddingsResolution = await refreshEmbeddingsDiagnostics();
    if (!shouldContinue()) return;
    const localSessionIds = await verifySources(sessionIds);
    if (localSessionIds.length === 0 || !shouldContinue() || !tier1 || !deep) return;
    const pending = await syncDeepIndexForSessionsOnce({
      sessionIds: localSessionIds,
      shouldContinue,
      tier1,
      deep,
      settings: {
        enabled: settings.enabled,
        indexMode: 'deep',
        coveragePolicy: settings.coveragePolicy,
        contentPolicy: settings.contentPolicy,
        deep: {
          maxChunkChars: settings.deep.maxChunkChars,
          maxChunkMessages: settings.deep.maxChunkMessages,
          minChunkMessages: settings.deep.minChunkMessages,
          includeAssistantAcpMessage: settings.deep.includeAssistantAcpMessage,
          failureBackoffBaseMs: settings.deep.failureBackoffBaseMs,
          failureBackoffMaxMs: settings.deep.failureBackoffMaxMs,
        },
        ...(embeddings ? { embeddings } : {}),
      },
      now: () => Date.now(),
      fetchDecryptedTranscriptPageAfterSeq: async (args) => {
        const rows = await deps.fetchDecryptedTranscriptPageAfterSeq(args);
        if (!shouldContinue()) return [];
        return (await verifySources([args.sessionId])).length > 0 ? rows : [];
      },
      ...(embeddingsResolution?.provider ? { embedDocuments: embeddingsResolution.provider.embedDocuments } : {}),
    });
    if (background && !stopped && settings === requestedSettings && settings.enabled) {
      for (const id of pending) if (sessionObservations.has(id)) pendingSessionIds.add(id);
    }
  };

  const reconcileInventory = async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    inventoryRequested = true;
    if (inventoryRefresh) {
      const inFlight = inventoryRefresh;
      const read = inventoryRead;
      const cancel = () => read?.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      try { return await inFlight; }
      finally { signal?.removeEventListener('abort', cancel); }
    }
    const controller = new AbortController();
    inventoryRead = controller;
    const readSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const run = async () => {
      while (inventoryRequested && !stopped && settings.enabled) {
        inventoryRequested = false;
        const requestedSettings = settings;
        workerState = 'inventorying';
        currentPhase = 'inventory';
        lastInventoryAtMs = Date.now();
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await fetchSessionsPage({ token: params.credentials.token, cursor,
            activeOnly: false, limit: requestedSettings.worker.sessionListPageLimit, signal: readSignal });
          readSignal.throwIfAborted();
          if (stopped || settings !== requestedSettings || !settings.enabled) return;
          const selected = selectSessionsForBackfill({ sessions: page.sessions,
            backfillPolicy: requestedSettings.backfillPolicy, nowMs: Date.now() });
          for (const row of page.sessions) {
            if (!isLocalMemorySession(row, params.machineId)) continue;
            seen.add(row.id);
            applySessionObservation(row.id, row, requestedSettings.backfillPolicy === 'new_only' || selected.sessionIds.includes(row.id));
          }
          cursor = page.hasNext ? page.nextCursor ?? undefined : undefined;
        } while (cursor);
        for (const id of sessionObservations.keys()) {
          if (!seen.has(id)) applySessionObservation(id, null);
        }
        workerState = 'idle';
        currentPhase = null;
      }
    };
    const refreshing = run().finally(() => {
      if (inventoryRefresh === refreshing) inventoryRefresh = null;
      if (inventoryRead === controller) inventoryRead = null;
    });
    inventoryRefresh = refreshing;
    return refreshing;
  };

  const applySettings = async (next: MemorySettingsV1, options?: Readonly<{ triggerIndexing?: boolean }>): Promise<void> => {
    const previousSettings = settings;
    inventoryRead?.abort();
    nativeController.abort();
    nativeController = new AbortController();
    nativeRefresh = null;
    settings = next;
    if (stopped) return;

    if (!settings.enabled) {
      workerState = 'disabled';
      currentSessionId = null;
      currentPhase = null;
      embeddingsDiagnostics = buildUnavailableMemoryEmbeddingsDiagnostics(settings.embeddings);
      stopLoop();
      native?.close();
      native = null;
      if (tier1) {
        try {
          tier1.close();
        } catch {
          // best-effort
        }
        tier1 = null;
      }
      if (deep) {
        try {
          deep.close();
        } catch {
          // best-effort
        }
        deep = null;
      }
      return;
    }

    workerState = 'idle';
    embeddingsDiagnostics = buildUnavailableMemoryEmbeddingsDiagnostics(settings.embeddings);

    mkdirSync(paths.memoryDir, { recursive: true });
    bestEffortChmod700(paths.memoryDir);
    mkdirSync(paths.modelsDir, { recursive: true });
    bestEffortChmod700(paths.modelsDir);

    if (!native && (settings.nativeSources ?? []).some((root) => root.enabled)) {
      native = openNativeMemoryIndex({ dbPath: paths.nativeDbPath, sourceMachineId: params.machineId });
    }
    // Optional local-source inventory never holds daemon/core-session startup.
    // Existing settings, tick and explicit refresh own its lifecycle.
    if (options?.triggerIndexing !== false) {
      void refreshNativeSources().catch(() => {
        logger.warn('[memoryWorker] Native source reconciliation failed');
      });
    }

    if (previousSettings.backfillPolicy !== settings.backfillPolicy || previousSettings.indexMode !== settings.indexMode) {
      sessionObservations.clear();
      sessionCtxCache.clear();
      sessionModeCache.clear();
      pendingSessionIds.clear();
      candidateSessionIds = [];
      candidateCursor = 0;
      candidateAllowInitialBackfillSessionIds.clear();
      candidateObservedSeqBySessionId.clear();
    }

    if (!tier1) {
      tier1 = openSummaryShardIndexDb({ dbPath: paths.tier1DbPath });
      tier1.init();
    }

    if (settings.indexMode === 'deep') {
      if (!deep) {
        deep = openDeepIndexDb({ dbPath: paths.deepDbPath });
        deep.init();
      }
    } else if (deep) {
      try {
        deep.close();
      } catch {
        // best-effort
      }
      deep = null;
    }

    const unverifiedSessionCount = tier1.getUnverifiedSessionCount() + (deep?.getUnverifiedSessionCount() ?? 0);
    if (unverifiedSessionCount > 0) {
      logger.warn('[memoryWorker] Retained index sources are quarantined until verified by inventory or explicit refresh', { unverifiedSessionCount });
    }

    // Provider resolution coalesces initialization and owns failure/fallback diagnostics.
    // Do not hold daemon RPC registration or settings responses behind native/model downloads.
    void refreshEmbeddingsDiagnostics().catch((error: unknown) => {
      if (stopped || settings !== next) return;
      embeddingsDiagnostics = { ...embeddingsDiagnostics, runtimeState: 'error', usingFallback: true };
      logger.warn('[memoryWorker] Embeddings initialization failed; using keyword-search fallback', {
        message: error instanceof Error ? error.message : String(error),
      });
    });

    // Background indexing runs only in daemon mode.
    if (configuration.isDaemonProcess) {
      if (options?.triggerIndexing !== false) {
        void reconcileInventory().catch((error: unknown) => {
          if (stopped || settings !== next) return;
          workerState = 'error';
          logMemoryWorkerServerEndpointFailure('inventory', error);
        });
      }

      const tickIntervalMs = Math.max(500, Math.trunc(settings.worker.tickIntervalMs));
      if (!workLoop || workLoopIntervalMs !== tickIntervalMs) {
        workLoop?.stop();
        workLoopIntervalMs = tickIntervalMs;
        workLoop = startSingleFlightIntervalLoop({
          intervalMs: tickIntervalMs,
          task: async () => {
            if (stopped) return;
            if (!settings.enabled) return;
            await refreshNativeSources();
            if (stopped || !settings.enabled) return;
            if (inventoryRequested) await reconcileInventory();
            if (stopped || !settings.enabled || !tier1) return;
            if (candidateSessionIds.length === 0) return;
            workerState = 'indexing';
            lastTickAtMs = Date.now();
            currentPhase = 'tick';

            const maxSessions = Math.max(1, Math.trunc(settings.worker.maxSessionsPerTick));
            const sessionIds: string[] = [];
            const allowInitialBackfillWhenUninitializedSessionIds: string[] = [];
            for (let i = 0; i < maxSessions; i += 1) {
              if (candidateSessionIds.length === 0) break;
              const idx = candidateCursor % candidateSessionIds.length;
              const id = candidateSessionIds[idx];
              candidateCursor = (candidateCursor + 1) % candidateSessionIds.length;
              if (!id || !pendingSessionIds.has(id)) continue;
              pendingSessionIds.delete(id);
              sessionIds.push(id);
              currentSessionId = id;
              if (candidateAllowInitialBackfillSessionIds.has(id)) {
                allowInitialBackfillWhenUninitializedSessionIds.push(id);
              }
            }
            currentSessionId = null;

            if (sessionIds.length === 0) {
              currentSessionId = null;
              currentPhase = null;
              workerState = 'idle';
              return;
            }
            await syncHintsForSessions(sessionIds, { allowInitialBackfillWhenUninitializedSessionIds, background: true });
            await syncDeepForSessions(sessionIds, true);

            if (tier1) {
              const mbToBytes = (mb: number): number => Math.max(0, Math.trunc(mb)) * 1024 * 1024;
              await enforceMemoryDiskBudgets({
                tier1,
                deep,
                tier1DbPath: paths.tier1DbPath,
                deepDbPath: paths.deepDbPath,
                budgets: {
                  tier1Bytes: mbToBytes(settings.budgets.maxDiskMbLight),
                  deepBytes: mbToBytes(settings.budgets.maxDiskMbDeep),
                },
              });
            }
            workerState = 'idle';
            currentPhase = null;
          },
          onError: (error) => {
            workerState = 'error';
            logger.debug('[memoryWorker] Tick failed (best-effort)', {
              message: error instanceof Error ? error.message : String(error),
            });
          },
        });
        if (options?.triggerIndexing !== false) workLoop.trigger();
      }
    }
  };

  // Settings reload and explicit removal share the index lifecycle: no reload may reopen
  // a SQLite handle while clear is removing its database and sidecars.
  let lifecycleUpdate = Promise.resolve();
  const updateIndexLifecycle = (update: () => Promise<void>): Promise<void> => {
    const next = lifecycleUpdate.then(update);
    lifecycleUpdate = next.catch(() => {});
    return next;
  };

  const reloadSettings = (): Promise<void> => updateIndexLifecycle(async () => {
    if (stopped) return;
    await applySettings(await readMemorySettingsFromDisk());
  });

  const clearIndex = (): Promise<void> => updateIndexLifecycle(async () => {
    if (stopped) return;
    const saved = settings;
    // Invalidates current reads/writes and aborts native collection before closing handles.
    await applySettings({ ...saved, enabled: false });
    sessionCtxCache.clear();
    sessionModeCache.clear();
    try {
      await Promise.all([paths.tier1DbPath, paths.deepDbPath, paths.nativeDbPath].flatMap((dbPath) =>
        ['', '-wal', '-shm', '-journal'].map((suffix) => rm(`${dbPath}${suffix}`, { force: true }))));
    } finally {
      // Keep explicit roots, source files and downloaded models. Enabled collection may
      // rebuild on the next regular tick or explicit refresh, never during this response.
      await applySettings({ ...saved }, { triggerIndexing: false });
      if (saved.enabled) inventoryRequested = true;
    }
  });

  const ensureSessionsUpToDate = async (sessionIds: readonly string[]): Promise<void> => {
    if (stopped) return;
    if (!settings.enabled) return;
    if (!tier1) return;
    const normalizedSessionIds = sessionIds
      .map((sessionId) => String(sessionId ?? '').trim())
      .filter((sessionId) => sessionId.length > 0);
    if (normalizedSessionIds.length === 0) return;

    await syncDeepForSessions(normalizedSessionIds);

    if (settings.indexMode === 'hints') {
      const allowInitialBackfillWhenUninitializedSessionIds: string[] = [];
      for (const sessionId of normalizedSessionIds) {
        if (settings.backfillPolicy === 'new_only' && settings.enabledAtMs > 0) {
          const raw = await fetchSessionById({ token: params.credentials.token, sessionId }).catch(() => null);
          if (raw && readSessionCreatedAtMs(raw) >= settings.enabledAtMs) {
            allowInitialBackfillWhenUninitializedSessionIds.push(sessionId);
          }
        }
      }
      await syncHintsForSessions(normalizedSessionIds, { allowInitialBackfillWhenUninitializedSessionIds });
    }
  };

  const ensureUpToDate = async (_sessionId?: string): Promise<void> => {
    if (stopped) return;
    await reloadSettings();
    if (!settings.enabled) return;
    await refreshNativeSources();
    if (stopped || !settings.enabled) return;
    if (!tier1) return;

    const sessionId = String(_sessionId ?? '').trim();
    if (sessionId) {
      await ensureSessionsUpToDate([sessionId]);
      return;
    }

    const page = await fetchSessionsPage({
      token: params.credentials.token,
      activeOnly: false,
      limit: settings.worker.sessionListPageLimit,
    });
    const selected = selectSessionsForBackfill({
      sessions: page.sessions,
      backfillPolicy: settings.backfillPolicy,
      nowMs: Date.now(),
    });
    await ensureSessionsUpToDate(selected.sessionIds.filter((id) =>
      isLocalMemorySession(page.sessions.find((session) => session.id === id), params.machineId)));
  };

  unsubscribeSessionChanges = params.sessionChanges?.onSessionChange(async (sessionId, signal) => {
    if (stopped || !settings.enabled) return;
    signal?.throwIfAborted();
    if (sessionId === null) {
      await reconcileInventory(signal);
      return;
    }
    const previous = sessionObservations.get(sessionId);
    sessionReads.get(sessionId)?.abort();
    const controller = new AbortController();
    sessionReads.set(sessionId, controller);
    sessionObservations.delete(sessionId);
    sessionCtxCache.delete(sessionId);
    sessionModeCache.delete(sessionId);
    const readSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const raw = await fetchSessionById({ token: params.credentials.token, sessionId, signal: readSignal });
      // Local stop/supersession is not successful application of the caller's change cursor.
      readSignal.throwIfAborted();
      if (previous) sessionObservations.set(sessionId, previous);
      applySessionObservation(sessionId, raw, true);
      workLoop?.trigger();
    } catch (error) {
      if (!readSignal.aborted) logMemoryWorkerServerEndpointFailure('live source reconciliation', error);
      throw error;
    } finally {
      if (sessionReads.get(sessionId) === controller) sessionReads.delete(sessionId);
    }
  }) ?? (() => {});
  await reloadSettings();

  return {
    stop,
    reloadSettings,
    clearIndex,
    ensureUpToDate,
    getSourceMachineId: () => params.machineId,
    retainLocalSessionIds,
    getSettings: () => settings,
    getEmbeddingsDiagnostics: () => embeddingsDiagnostics,
    getWorkerStatus: () => ({
      state: settings.enabled ? workerState : 'disabled',
      lastTickAtMs,
      lastInventoryAtMs,
      currentSessionId,
      currentPhase,
    }),
    getTier1DbPath: () => (tier1 ? paths.tier1DbPath : null),
    getDeepDbPath: () => (deep ? paths.deepDbPath : null),
    getNativeMemoryIndex: () => settings.enabled ? native : null,
    getNativeSourcesSignal: () => nativeController.signal,
  };
}
