import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { normalizeMemorySettings } from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';

import { openDeepIndexDb } from '@/daemon/memory/deepIndex/deepIndexDb';
import { registerMachineMemoryRpcHandlers } from './rpcHandlers.memory';

describe('rpcHandlers.memory (deep search routing)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
    vi.unmock('@huggingface/transformers');
  });

  it('routes deep mode queries to the deep index when available', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happier-rpc-memory-deep-'));
    try {
      const dbPath = join(dir, 'deep.sqlite');
      const db = openDeepIndexDb({ dbPath });
      db.init();
      db.reconcileSessionSource('s1', 'machine_1');
      db.insertChunk({
        sessionId: 's1',
        seqFrom: 0,
        seqTo: 2,
        createdAtFromMs: 1,
        createdAtToMs: 2,
        text: 'We discussed Openclaw and deep memory search.',
      });
      db.close();

      const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
      const rpcHandlerManager = {
        registerHandler: (method: string, handler: (params: any) => Promise<any>) => {
          handlers.set(method, handler);
        },
      } as any;

      const stableSettings = normalizeMemorySettings({ v: 1, enabled: true, enabledAtMs: 1, indexMode: 'deep', deep: { previewChars: 240 }, embeddings: { mode: 'disabled', presetId: 'balanced' } });
      const memoryWorker = {
        stop: () => {},
        reloadSettings: async () => {},
        clearIndex: async () => {},
        ensureUpToDate: async () => {},
        getSourceMachineId: () => 'machine_1',
        retainLocalSessionIds: async (ids: readonly string[]) => ids,
        getEmbeddingsDiagnostics: () => ({
          mode: 'disabled' as const,
          presetId: null,
          providerKind: null,
          modelId: null,
          runtimeState: 'unavailable' as const,
          usingFallback: false,
        }),
        getSettings: () => stableSettings,
        getTier1DbPath: () => null,
        getDeepDbPath: () => dbPath,
      };

      registerMachineMemoryRpcHandlers({
        rpcHandlerManager,
        memoryWorker,
      });

      const handler = handlers.get(RPC_METHODS.DAEMON_MEMORY_SEARCH);
      expect(handler).toBeTruthy();

      const res = await handler!({ v: 1, query: 'openclaw', scope: { type: 'global' }, mode: 'deep' });
      const out = res as any;
      expect(out.ok).toBe(true);
      expect(out.hits?.[0]?.sessionId).toBe('s1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to fts-only deep search when embeddings initialization fails', async () => {
    vi.doMock('@huggingface/transformers', () => {
      throw new Error('missing onnx runtime');
    });

    const dir = await mkdtemp(join(tmpdir(), 'happier-rpc-memory-deep-emb-fail-'));
    try {
      const dbPath = join(dir, 'deep.sqlite');
      const db = openDeepIndexDb({ dbPath });
      db.init();
      db.reconcileSessionSource('s1', 'machine_1');
      db.insertChunk({
        sessionId: 's1',
        seqFrom: 0,
        seqTo: 2,
        createdAtFromMs: 1,
        createdAtToMs: 2,
        text: 'banana-embeddings-qa daemon-local encrypted indexing progressive backfill',
      });
      db.close();

      const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
      const rpcHandlerManager = {
        registerHandler: (method: string, handler: (params: any) => Promise<any>) => {
          handlers.set(method, handler);
        },
      } as any;

      const stableSettings = normalizeMemorySettings({ v: 1, enabled: true, enabledAtMs: 1, indexMode: 'deep', deep: { previewChars: 240 }, embeddings: { mode: 'preset', presetId: 'balanced' } });
      const memoryWorker = {
        stop: () => {},
        reloadSettings: async () => {},
        clearIndex: async () => {},
        ensureUpToDate: async () => {},
        getSourceMachineId: () => 'machine_1',
        retainLocalSessionIds: async (ids: readonly string[]) => ids,
        getEmbeddingsDiagnostics: () => ({
          mode: 'preset' as const,
          presetId: 'balanced' as const,
          providerKind: 'local_transformers' as const,
          modelId: 'Xenova/all-MiniLM-L6-v2',
          runtimeState: 'unavailable' as const,
          usingFallback: false,
        }),
        getSettings: () => stableSettings,
        getTier1DbPath: () => null,
        getDeepDbPath: () => dbPath,
      };

      registerMachineMemoryRpcHandlers({
        rpcHandlerManager,
        memoryWorker,
      });

      const handler = handlers.get(RPC_METHODS.DAEMON_MEMORY_SEARCH);
      expect(handler).toBeTruthy();

      const res = await handler!({
        v: 1,
        query: 'banana-embeddings-qa',
        scope: { type: 'global' },
        mode: 'deep',
      });
      const out = res as any;
      expect(out.ok).toBe(true);
      expect(out.hits?.[0]?.sessionId).toBe('s1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
