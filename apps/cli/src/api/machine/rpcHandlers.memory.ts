import { z } from 'zod';

import {
  MemorySearchQueryV1Schema,
  MemoryNativeSourceRefV1Schema,
  type MemorySearchResultV1,
  MemoryStatusV1Schema,
  MemoryWindowV1Schema,
  type MemoryWindowV1,
} from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';

import { searchTier1Memory, searchTier2Memory } from '@/daemon/memory/searchMemory';
import { getMemoryWindow } from '@/daemon/memory/getMemoryWindow';
import { openDeepIndexDb } from '@/daemon/memory/deepIndex/deepIndexDb';
import { openSummaryShardIndexDb } from '@/daemon/memory/summaryShardIndexDb';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

import { resolveMemoryIndexPaths } from '@/daemon/memory/memoryIndexPaths';
import { resolveOperationalMemoryEmbeddingsSettings } from '@/daemon/memory/resolveOperationalMemoryEmbeddingsSettings';
import { deriveSettingsSecretsReadKeysForCredentials } from '@/settings/secrets/settingsSecretsKey';

import type { RpcHandlerManager } from '../rpc/RpcHandlerManager';
import type { MemoryWorkerHandle } from '@/daemon/memory/memoryWorker';
import { lazySchema } from '@happier-dev/protocol';

const EnsureUpToDateParamsSchema = lazySchema(() => z
  .object({
    sessionId: z.string().min(1).optional(),
  })
  .passthrough());

const GetWindowParamsSchema = lazySchema(() => z
  .object({
    v: z.literal(1).optional(),
    sessionId: z.string().min(1),
    seqFrom: z.number().int().min(0),
    seqTo: z.number().int().min(0),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.seqFrom > value.seqTo) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'seqFrom must be <= seqTo', path: ['seqFrom'] });
    }
  }));

function disabledResult(): MemorySearchResultV1 {
  return { v: 1, ok: false, errorCode: 'memory_disabled', error: 'memory_disabled' };
}

export function registerMachineMemoryRpcHandlers(params: Readonly<{
  rpcHandlerManager: RpcHandlerManager;
  memoryWorker: MemoryWorkerHandle;
}>): void {
  const { rpcHandlerManager, memoryWorker } = params;

  const retainCurrentLocalResults = async (result: MemorySearchResultV1): Promise<MemorySearchResultV1> => {
    if (!result.ok) return result;
    const localSessionIds = new Set(await memoryWorker.retainLocalSessionIds(result.hits.map((hit) => hit.sessionId)));
    if (!memoryWorker.getSettings().enabled) return disabledResult();
    return { ...result, sourceMachineId: memoryWorker.getSourceMachineId(), hits: result.hits.filter((hit) => localSessionIds.has(hit.sessionId)) };
  };

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_STATUS, async () => {
    const settings = memoryWorker.getSettings();
    const embeddingsDiagnostics = memoryWorker.getEmbeddingsDiagnostics();
    const tier1DbPath = memoryWorker.getTier1DbPath();
    const deepDbPath = memoryWorker.getDeepDbPath();
    const hintsIndexReady = typeof tier1DbPath === 'string' && tier1DbPath.trim().length > 0;
    const deepIndexReady = typeof deepDbPath === 'string' && deepDbPath.trim().length > 0;
    const tier1Stats = (() => {
      if (!tier1DbPath) return null;
      try {
        const db = openSummaryShardIndexDb({ dbPath: tier1DbPath });
        try {
          return {
            stats: db.getSummaryIndexStats(memoryWorker.getSourceMachineId()),
            queue: db.getMemoryIndexQueueTelemetry(memoryWorker.getSourceMachineId()),
          };
        } finally {
          db.close();
        }
      } catch {
        return null;
      }
    })();
    const deepStats = (() => {
      if (!deepDbPath) return null;
      try {
        const db = openDeepIndexDb({ dbPath: deepDbPath });
        try {
          return db.getDeepIndexStats(memoryWorker.getSourceMachineId());
        } finally {
          db.close();
        }
      } catch {
        return null;
      }
    })();
    const hintsIndexHasContent = (tier1Stats?.stats.lightShardCount ?? 0) > 0;
    const deepIndexHasContent = (deepStats?.deepChunkCount ?? 0) > 0;
    const activeIndexSearchable = settings.indexMode === 'deep' ? deepIndexHasContent : hintsIndexHasContent;
    const getWorkerStatus = (memoryWorker as unknown as { getWorkerStatus?: () => unknown }).getWorkerStatus;
    const workerStatus = typeof getWorkerStatus === 'function' ? getWorkerStatus.call(memoryWorker) : null;

    const readBytes = async (path: string | null): Promise<number | null> => {
      if (!path) return null;
      try {
        const s = await stat(path);
        return typeof s.size === 'number' && Number.isFinite(s.size) ? Math.max(0, Math.trunc(s.size)) : null;
      } catch {
        return null;
      }
    };

    const indexContent = tier1Stats || deepStats
      ? {
          lightShardCount: tier1Stats?.stats.lightShardCount ?? 0,
          lightTermCount: tier1Stats?.stats.lightTermCount ?? 0,
          deepChunkCount: deepStats?.deepChunkCount ?? 0,
          deepEmbeddingCount: deepStats?.deepEmbeddingCount ?? 0,
          searchableSessionCount:
            settings.indexMode === 'deep'
              ? (deepStats?.searchableSessionCount ?? 0)
              : (tier1Stats?.stats.searchableSessionCount ?? 0),
          lastIndexedAtMs: tier1Stats?.stats.lastIndexedAtMs ?? null,
          latestIndexedMessageAtMs:
            settings.indexMode === 'deep'
              ? (deepStats?.latestIndexedMessageAtMs ?? null)
              : (tier1Stats?.stats.latestIndexedMessageAtMs ?? null),
        }
      : null;

    return MemoryStatusV1Schema.parse({
      v: 1,
      sourceMachineId: memoryWorker.getSourceMachineId(),
      enabled: settings.enabled,
      indexMode: settings.indexMode,
      hintsIndexReady,
      hintsIndexHasContent,
      deepIndexReady,
      deepIndexHasContent,
      activeIndexReady: settings.indexMode === 'deep' ? deepIndexReady : hintsIndexReady,
      activeIndexSearchable,
      embeddingsEnabled: resolveOperationalMemoryEmbeddingsSettings(settings.embeddings)?.enabled === true,
      embeddingsMode: embeddingsDiagnostics.mode,
      embeddingsPresetId: embeddingsDiagnostics.presetId,
      embeddingsProviderKind: embeddingsDiagnostics.providerKind,
      // Only preset identifiers are public; a custom model identifier may be a local path.
      embeddingsModelId: embeddingsDiagnostics.mode === 'preset' ? embeddingsDiagnostics.modelId : null,
      embeddingsRuntimeState: embeddingsDiagnostics.runtimeState,
      embeddingsUsingFallback: embeddingsDiagnostics.usingFallback,
      // Status is visible to consented members. Retain the nullable V1 fields,
      // but keep the actual database locations on the indexing machine.
      tier1DbPath: null,
      deepDbPath: null,
      tier1DbBytes: await readBytes(tier1DbPath),
      deepDbBytes: await readBytes(deepDbPath),
      indexContent,
      worker: workerStatus ?? null,
      queue: tier1Stats?.queue
        ? {
            selectedSessionCount: tier1Stats.queue.selectedSessionCount,
            queuedSessionCount: tier1Stats.queue.queuedSessionCount,
            indexingSessionCount: tier1Stats.queue.indexingSessionCount,
            indexedSessionCount: tier1Stats.queue.indexedSessionCount,
            emptySessionCount: tier1Stats.queue.emptySessionCount,
            failedSessionCount: tier1Stats.queue.failedSessionCount,
            waitingSessionCount: tier1Stats.queue.waitingSessionCount,
            oldestQueuedAtMs: tier1Stats.queue.oldestQueuedAtMs,
          }
        : null,
      lastRun: tier1Stats?.queue.lastRun
        ? {
            startedAtMs: tier1Stats.queue.lastRun.startedAtMs,
            finishedAtMs: tier1Stats.queue.lastRun.finishedAtMs,
            sessionsConsidered: tier1Stats.queue.lastRun.sessionsConsidered,
            sessionsProcessed: tier1Stats.queue.lastRun.sessionsProcessed,
            rawRowsFetched: tier1Stats.queue.lastRun.rawRowsFetched,
            semanticRowsFound: tier1Stats.queue.lastRun.semanticRowsFound,
            lightShardsCreated: tier1Stats.queue.lastRun.lightShardsCreated,
            deepChunksCreated: tier1Stats.queue.lastRun.deepChunksCreated,
            failures: tier1Stats.queue.lastRun.sessionsFailed,
            skipReasons: tier1Stats.queue.lastRun.skipReasons,
          }
        : null,
    });
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET, async () => {
    const { readMemorySettingsFromDisk } = await import('@/settings/memorySettings');
    return await readMemorySettingsFromDisk();
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET, async (raw: unknown) => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    const next = await writeMemorySettingsToDisk(raw);
    await memoryWorker.reloadSettings();
    return next;
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX, async () => {
    await memoryWorker.clearIndex();
    return { ok: true };
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE, async (raw: unknown) => {
    const parsed = EnsureUpToDateParamsSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return { ok: false, errorCode: 'invalid_parameters', error: 'invalid_parameters' };
    }
    await memoryWorker.ensureUpToDate(parsed.data.sessionId);
    return { ok: true };
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_SEARCH, async (raw: unknown): Promise<MemorySearchResultV1> => {
    const parsed = MemorySearchQueryV1Schema.safeParse(raw);
    if (!parsed.success) {
      return { v: 1, ok: false, errorCode: 'memory_invalid_query', error: 'memory_invalid_query' };
    }

    const settings = memoryWorker.getSettings();
    if (!settings.enabled) return disabledResult();

    const finishSearch = async (result: MemorySearchResultV1): Promise<MemorySearchResultV1> => {
      const native = memoryWorker.getNativeMemoryIndex?.();
      if (!result.ok && !(result.errorCode === 'memory_index_missing' && native)) return result;
      try {
        const nativeHits = native ? await native.search(parsed.data, settings.nativeSources ?? [], settings.deep.previewChars, memoryWorker.getNativeSourcesSignal?.()) : [];
        if (!memoryWorker.getSettings().enabled || memoryWorker.getSettings() !== settings) return disabledResult();
        return {
          v: 1, ok: true, sourceMachineId: memoryWorker.getSourceMachineId(),
          hits: result.ok ? result.hits : [],
          nativeHits,
          nativeCoverage: [...(native?.getCoverage(settings.nativeSources ?? []) ?? [])],
        };
      } catch {
        if (!memoryWorker.getSettings().enabled || memoryWorker.getSettings() !== settings) return disabledResult();
        return { v: 1, ok: false, errorCode: 'memory_failed', error: 'Native source search failed' };
      }
    };
    // Conversation rows without these native facets cannot prove an Agent/config
    // or project match. Do not return unrelated sessions under a native filter.
    const filter = parsed.data.source;
    if ((filter?.kinds && !filter.kinds.includes('conversation')) || filter?.agentIds || filter?.configRootIds || filter?.projects) {
      return finishSearch({ v: 1, ok: true, hits: [] });
    }

    const mode = parsed.data.mode;
    const preferDeep = mode === 'deep' || (mode === 'auto' && settings.indexMode === 'deep');

    if (preferDeep) {
      const deepPath = memoryWorker.getDeepDbPath();
      if (!deepPath) return finishSearch({ v: 1, ok: false, errorCode: 'memory_index_missing', error: 'memory_index_missing' });
      const embeddings = resolveOperationalMemoryEmbeddingsSettings(settings.embeddings);
      const embeddingsProviderSettings = resolveOperationalMemoryEmbeddingsSettings(settings.embeddings);
      const embedQuery = await (async () => {
        if (!embeddings?.enabled || !embeddingsProviderSettings?.enabled) return undefined;
        const paths = resolveMemoryIndexPaths();
        const cacheDir = join(paths.modelsDir, 'transformers');
        try {
          mkdirSync(cacheDir, { recursive: true });
        } catch {
          // best-effort
        }
        const { readCredentials } = await import('@/persistence');
        const credentials = await readCredentials();
        const { resolveEmbeddingsProvider } = await import('@/daemon/memory/deepIndex/embeddings/resolveEmbeddingsProvider');
        const provider = await resolveEmbeddingsProvider({
          settings: embeddingsProviderSettings,
          cacheDir,
          settingsSecretsReadKeys: credentials ? deriveSettingsSecretsReadKeysForCredentials(credentials) : [],
        });
        return provider.provider?.embedQuery;
      })();
      return await finishSearch(await retainCurrentLocalResults(await searchTier2Memory({
        dbPath: deepPath,
        sourceMachineId: memoryWorker.getSourceMachineId(),
        query: parsed.data,
        previewChars: settings.deep.previewChars,
        candidateLimit: settings.deep.candidateLimit,
        ...(embeddings ? { embeddings } : {}),
        ...(embedQuery ? { embedQuery } : {}),
      })));
    }

    const tier1Path = memoryWorker.getTier1DbPath();
    if (!tier1Path) return finishSearch({ v: 1, ok: false, errorCode: 'memory_index_missing', error: 'memory_index_missing' });
    return await finishSearch(await retainCurrentLocalResults(searchTier1Memory({ dbPath: tier1Path, sourceMachineId: memoryWorker.getSourceMachineId(), query: parsed.data })));
  });

  rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, async (raw: unknown): Promise<MemoryWindowV1> => {
    const emptyWindow = (): MemoryWindowV1 => ({ v: 1, sourceMachineId: memoryWorker.getSourceMachineId(), snippets: [], citations: [] });
    if (raw && typeof raw === 'object' && 'sourceId' in raw) {
      const ref = MemoryNativeSourceRefV1Schema.safeParse(raw);
      const settings = memoryWorker.getSettings();
      if (!ref.success || !settings.enabled) return emptyWindow();
      const native = memoryWorker.getNativeMemoryIndex?.();
      if (!native) return emptyWindow();
      try {
        const nativeDocument = await native.getDocument(ref.data, settings.nativeSources ?? [], memoryWorker.getNativeSourcesSignal?.());
        if (!memoryWorker.getSettings().enabled || memoryWorker.getSettings() !== settings || !nativeDocument) return emptyWindow();
        return MemoryWindowV1Schema.parse({ ...emptyWindow(), nativeDocument });
      } catch { return emptyWindow(); }
    }
    const parsed = GetWindowParamsSchema.safeParse(raw);
    if (!parsed.success) {
      return emptyWindow();
    }
    const settings = memoryWorker.getSettings();
    if (!settings.enabled) {
      return emptyWindow();
    }

    const { readCredentials } = await import('@/persistence');
    const credentials = await readCredentials();
    if (!credentials) {
      return emptyWindow();
    }

    const window = await getMemoryWindow({
      credentials,
      sourceMachineId: memoryWorker.getSourceMachineId(),
      sessionId: parsed.data.sessionId,
      seqFrom: parsed.data.seqFrom,
      seqTo: parsed.data.seqTo,
      paddingMessages: settings.hints.paddingMessagesOnVerify,
      contentPolicy: settings.contentPolicy,
    });
    if (!memoryWorker.getSettings().enabled) return emptyWindow();
    if (memoryWorker.getSettings() !== settings) return emptyWindow();
    return MemoryWindowV1Schema.parse({ ...window, sourceMachineId: memoryWorker.getSourceMachineId() });
  });
}
