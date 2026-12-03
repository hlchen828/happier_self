import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import type { MemorySearchResultV1, MemoryWindowV1 } from '@happier-dev/protocol';
import type { Credentials } from '@/persistence';
import { createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';
import { createTempDir, removeTempDir } from '@/testkit/fs/tempDir';
import { applyEnvValues, restoreEnvValues, snapshotEnvValues } from '@/testkit/env/envSnapshot';
import { openSqliteDatabaseSync } from '@/utils/sqlite/sqliteSync';

const boundary = vi.hoisted(() => ({
  fetchSessionById: vi.fn(),
  fetchSessionsPage: vi.fn(),
  fetchTranscript: vi.fn(),
}));
vi.mock('@/session/transport/http/sessionsHttp', async (original) => ({
  ...await original<typeof import('@/session/transport/http/sessionsHttp')>(),
  fetchSessionById: boundary.fetchSessionById,
  fetchSessionsPage: boundary.fetchSessionsPage,
}));
vi.mock('@/session/replay/fetchEncryptedTranscriptMessages', async (original) => ({
  ...await original<typeof import('@/session/replay/fetchEncryptedTranscriptMessages')>(),
  fetchEncryptedTranscriptMessagesPage: boundary.fetchTranscript,
}));
const credentials: Credentials = { token: 'synthetic-memory-source', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
vi.mock('@/persistence', async (original) => ({
  ...await original<typeof import('@/persistence')>(),
  readCredentials: async () => ({ token: 'synthetic-memory-source', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }),
}));

function sessions() {
  return [
    createSessionRecordFixture({ id: 'local', machineId: 'machine-a', seq: 2, createdAt: 1000, metadata: '{}' }),
    createSessionRecordFixture({ id: 'foreign', machineId: 'machine-b', seq: 2, createdAt: 1000, metadata: JSON.stringify({ machineId: 'machine-a' }) }),
    createSessionRecordFixture({ id: 'unknown', seq: 2, createdAt: 1000, metadata: JSON.stringify({ machineId: 'machine-a' }) }),
  ];
}

describe('conversation memory source isolation', () => {
  const env = snapshotEnvValues(['HAPPIER_HOME_DIR', 'HAPPIER_SERVER_URL', 'HAPPIER_WEBAPP_URL']);
  let dir: string;
  let stop = () => {};
  beforeEach(async () => {
    dir = await createTempDir('happier-memory-source-');
    applyEnvValues({ HAPPIER_HOME_DIR: dir, HAPPIER_SERVER_URL: 'https://memory.test', HAPPIER_WEBAPP_URL: 'https://memory.test' });
    vi.resetModules();
    boundary.fetchSessionById.mockImplementation(async ({ sessionId }: { sessionId: string }) => sessions().find((s) => s.id === sessionId) ?? null);
    boundary.fetchSessionsPage.mockResolvedValue({ sessions: sessions(), hasNext: false, nextCursor: null });
    boundary.fetchTranscript.mockResolvedValue({ messages: [{ seq: 1, createdAt: 1000, content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'sentinel source text' } } } }], hasMore: false, nextBeforeSeq: null, nextAfterSeq: null });
  });
  afterEach(async () => {
    stop();
    stop = () => {};
    vi.useRealTimers();
    vi.doUnmock('@/configuration');
    restoreEnvValues(env);
    await removeTempDir(dir);
  });

  it.each((['explicit', 'unscoped', 'inventory-all', 'inventory-new'] as const).flatMap((entry) =>
    (['hints', 'deep'] as const).map((indexMode) => ({ entry, indexMode }))))('collects only trusted local sessions through $entry ($indexMode)', async ({ entry, indexMode }) => {
    const background = entry.startsWith('inventory');
    if (background) {
      vi.useFakeTimers();
      vi.doMock('@/configuration', async (original) => {
        const actual = await original<typeof import('@/configuration')>();
        return { ...actual, configuration: { ...actual.configuration, isDaemonProcess: true } };
      });
    }
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode, backfillPolicy: entry === 'inventory-new' ? 'new_only' : 'all_history', worker: { tickIntervalMs: 500, maxSessionsPerTick: 10 } });
    const { startMemoryWorker } = await import('./memoryWorker');
    const fetchRows = vi.fn(async (_args: Readonly<{ sessionId: string; afterSeq: number; limit: number }>) => [{ seq: 3, createdAtMs: 2000, role: 'user' as const, content: { type: 'text', text: 'sentinel local conversation' } }]);
    const worker = await startMemoryWorker({ credentials, machineId: 'machine-a', deps: {
      fetchDecryptedTranscriptPageAfterSeq: fetchRows,
      fetchCommittedSummaryShards: async () => [{ v: 1, seqFrom: 3, seqTo: 3, createdAtFromMs: 2000, createdAtToMs: 2000, summary: 'sentinel local conversation', keywords: [], entities: [], decisions: [] }],
    } });
    stop = worker.stop;
    if (entry === 'explicit') {
      for (const id of ['local', 'foreign', 'unknown', 'deleted']) await worker.ensureUpToDate(id);
    } else if (entry === 'unscoped') {
      await worker.ensureUpToDate();
    } else {
      await vi.advanceTimersByTimeAsync(1500);
    }
    const { openDeepIndexDb } = await import('./deepIndex/deepIndexDb');
    const { openSummaryShardIndexDb } = await import('./summaryShardIndexDb');
    const db = indexMode === 'deep'
      ? openDeepIndexDb({ dbPath: worker.getDeepDbPath()! })
      : openSummaryShardIndexDb({ dbPath: worker.getTier1DbPath()! });
    try {
      expect(db.search({ query: 'sentinel', scope: { type: 'global' }, maxResults: 20 }).map((h) => h.sessionId)).toEqual(['local']);
      expect(fetchRows.mock.calls.length).toBeGreaterThan(0);
      expect(fetchRows.mock.calls.every(([args]) => args.sessionId === 'local')).toBe(true);
    } finally { db.close(); }
  });

  it.each(['reassigned', 'disabled'] as const)('does not apply an in-flight page after its source is %s and recovers on refresh', async (change) => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history' });
    let started = () => {};
    let finish = () => {};
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const { startMemoryWorker } = await import('./memoryWorker');
    const worker = await startMemoryWorker({ credentials, machineId: 'machine-a', deps: {
      fetchDecryptedTranscriptPageAfterSeq: async () => {
        started();
        await pending;
        return [{ seq: 1, createdAtMs: 1000, role: 'user' as const, content: { type: 'text', text: 'sentinel pending' } }];
      },
    } });
    stop = worker.stop;
    const dbPath = worker.getDeepDbPath()!;
    const refreshing = worker.ensureUpToDate('local');
    await reading;
    if (change === 'reassigned') {
      boundary.fetchSessionById.mockResolvedValue(createSessionRecordFixture({ id: 'local', machineId: 'machine-b' }));
    } else {
      await writeMemorySettingsToDisk({ v: 1, enabled: false, indexMode: 'deep' });
      await worker.reloadSettings();
    }
    finish();
    await refreshing;
    const { openDeepIndexDb } = await import('./deepIndex/deepIndexDb');
    const db = openDeepIndexDb({ dbPath });
    try { expect(db.search({ query: 'sentinel', scope: { type: 'global' }, maxResults: 10 })).toEqual([]); } finally { db.close(); }
    boundary.fetchSessionById.mockImplementation(async ({ sessionId }: { sessionId: string }) => sessions().find((s) => s.id === sessionId) ?? null);
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history' });
    await worker.ensureUpToDate('local');
    const recovered = openDeepIndexDb({ dbPath });
    try { expect(recovered.search({ query: 'sentinel', scope: { type: 'global' }, maxResults: 10 })).toHaveLength(1); } finally { recovered.close(); }
  });

  it('retains indexes on machine-off and independently clears only derived indexes through RPC', async () => {
    const originalRoot = join(dir, 'approved-source');
    await mkdir(originalRoot);
    const original = join(originalRoot, 'MEMORY.md');
    await writeFile(original, 'sentinel original native memory');
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history', deleteOnDisable: true,
      nativeSources: [{ id: 'fixture', enabled: true, agentId: 'claude', kind: 'native_memory', rootPath: originalRoot, configRootId: 'fixture-profile', project: 'fixture' }],
    });
    const { startMemoryWorker } = await import('./memoryWorker');
    const worker = await startMemoryWorker({ credentials, machineId: 'machine-a', deps: {
      fetchDecryptedTranscriptPageAfterSeq: async () => [{ seq: 1, createdAtMs: 1000, role: 'user' as const, content: { type: 'text', text: 'sentinel original conversation' } }],
    } });
    stop = worker.stop;
    await worker.ensureUpToDate('local');
    const { resolveMemoryIndexPaths } = await import('./memoryIndexPaths');
    const paths = resolveMemoryIndexPaths();
    const model = join(paths.modelsDir, 'fixture-model.bin');
    await writeFile(model, 'retained model');
    const saved = worker.getSettings();
    await writeMemorySettingsToDisk({ ...saved, enabled: false });
    await worker.reloadSettings();
    expect((await stat(paths.deepDbPath)).isFile()).toBe(true);
    expect(await readFile(original, 'utf8')).toBe('sentinel original native memory');
    await writeMemorySettingsToDisk(saved);
    await worker.reloadSettings();
    const { RpcHandlerManager } = await import('@/api/rpc/RpcHandlerManager');
    const { registerMachineMemoryRpcHandlers } = await import('@/api/machine/rpcHandlers.memory');
    const manager = new RpcHandlerManager({ scopePrefix: 'machine-a', encryptionKey: null, encryptionVariant: 'plain' });
    registerMachineMemoryRpcHandlers({ rpcHandlerManager: manager, memoryWorker: worker });
    const call = (method: string, params: unknown) => manager.handleRequest({ method: `machine-a:${method}`, params });
    let beginRead = () => {};
    let finishRead = () => {};
    const reading = new Promise<void>((resolve) => { beginRead = resolve; });
    const pending = new Promise<void>((resolve) => { finishRead = resolve; });
    boundary.fetchTranscript.mockImplementationOnce(async () => {
      beginRead();
      await pending;
      return { messages: [{ seq: 1, createdAt: 1000, content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'sentinel stale in-flight detail' } } } }], hasMore: false, nextBeforeSeq: null, nextAfterSeq: null };
    });
    const staleDetail = call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, { sessionId: 'local', seqFrom: 1, seqTo: 1 });
    await reading;
    expect(await call(RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX, {})).toMatchObject({ ok: true });
    finishRead();
    expect(await staleDetail).toMatchObject({ snippets: [], citations: [] });
    const status = await call(RPC_METHODS.DAEMON_MEMORY_STATUS, null);
    expect(status).toMatchObject({ enabled: true, indexContent: { lightShardCount: 0, deepChunkCount: 0 } });
    const query = { v: 1, query: 'sentinel', mode: 'deep', scope: { type: 'global' } };
    expect(await call(RPC_METHODS.DAEMON_MEMORY_SEARCH, query)).toMatchObject({ ok: true, hits: [], nativeHits: [] });
    expect(await readFile(original, 'utf8')).toBe('sentinel original native memory');
    expect(await readFile(model, 'utf8')).toBe('retained model');
    expect(worker.getSettings().nativeSources).toEqual(saved.nativeSources);
    await worker.ensureUpToDate('local');
    expect(await call(RPC_METHODS.DAEMON_MEMORY_SEARCH, query)).toMatchObject({ ok: true, hits: [{ sessionId: 'local' }], nativeHits: [{ sourceMachineId: 'machine-a' }] });
  });

  it('reconciles inventory on startup without polling while idle or disabled', async () => {
    vi.useFakeTimers();
    vi.doMock('@/configuration', async (original) => {
      const actual = await original<typeof import('@/configuration')>();
      return { ...actual, configuration: { ...actual.configuration, isDaemonProcess: true } };
    });
    boundary.fetchSessionsPage.mockResolvedValue({ sessions: [], nextCursor: null, hasNext: false });
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, worker: { inventoryRefreshIntervalMs: 60_000 } });
    const { startMemoryWorker } = await import('./memoryWorker');
    boundary.fetchSessionsPage.mockClear();
    const worker = await startMemoryWorker({ credentials, machineId: 'machine-a' });
    stop = worker.stop;
    await vi.advanceTimersByTimeAsync(0);
    expect(boundary.fetchSessionsPage).toHaveBeenCalledTimes(1);
    boundary.fetchSessionsPage.mockClear();
    boundary.fetchSessionById.mockClear();
    boundary.fetchTranscript.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(boundary.fetchSessionsPage).not.toHaveBeenCalled();
    expect(boundary.fetchSessionById).not.toHaveBeenCalled();
    expect(boundary.fetchTranscript).not.toHaveBeenCalled();
    await writeMemorySettingsToDisk({ v: 1, enabled: false });
    await worker.reloadSettings();
    boundary.fetchSessionsPage.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(boundary.fetchSessionsPage).not.toHaveBeenCalled();
    expect(boundary.fetchSessionById).not.toHaveBeenCalled();
    expect(boundary.fetchTranscript).not.toHaveBeenCalled();
  });

  it('quarantines real legacy mixed indexes, reconciles trusted sources, and blocks stale search/details through RPC', async () => {
    const { resolveMemoryIndexPaths } = await import('./memoryIndexPaths');
    const paths = resolveMemoryIndexPaths();
    await mkdir(paths.memoryDir, { recursive: true });
    for (const [path, fixture] of [[paths.tier1DbPath, 'legacy-light-v3.sql'], [paths.deepDbPath, 'legacy-deep-v1.sql']]) {
      const db = openSqliteDatabaseSync(path!);
      db.exec(await readFile(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf8'));
      // Keep the pinned old shape and exercise a representative retained index, not only four hits.
      const table = fixture === 'legacy-light-v3.sql' ? 'summary_shards' : 'message_chunks';
      const columns = table === 'summary_shards'
        ? 'sessionId, seqFrom, seqTo, createdAtFromMs, createdAtToMs, summary, keywordsText, entitiesText, decisionsText'
        : 'sessionId, seqFrom, seqTo, createdAtFromMs, createdAtToMs, text';
      const projection = table === 'summary_shards'
        ? "sessionId, seqFrom + n * 2, seqTo + n * 2, createdAtFromMs, createdAtToMs, summary, keywordsText, entitiesText, decisionsText"
        : 'sessionId, seqFrom + n * 2, seqTo + n * 2, createdAtFromMs, createdAtToMs, text';
      db.exec(`WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < 250)
        INSERT INTO ${table} (${columns}) SELECT ${projection} FROM ${table} CROSS JOIN copies;`);
      db.exec(table === 'summary_shards'
        ? "INSERT INTO summary_terms SELECT 'sentinel', shardId FROM summary_shards WHERE shardId > 4;"
        : "INSERT INTO chunk_terms SELECT 'sentinel', chunkId FROM message_chunks WHERE chunkId > 4;");
      db.close();
    }
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history' });
    const { startMemoryWorker } = await import('./memoryWorker');
    const openedAt = performance.now();
    const worker = await startMemoryWorker({ credentials, machineId: 'machine-a', deps: { fetchDecryptedTranscriptPageAfterSeq: async () => [] } });
    const openMs = performance.now() - openedAt;
    stop = worker.stop;
    const { registerMachineMemoryRpcHandlers } = await import('@/api/machine/rpcHandlers.memory');
    const { RpcHandlerManager } = await import('@/api/rpc/RpcHandlerManager');
    const manager = new RpcHandlerManager({ scopePrefix: 'machine-a', encryptionKey: null, encryptionVariant: 'plain' });
    const call = (method: string, params: unknown) => manager.handleRequest({ method: `machine-a:${method}`, params });
    registerMachineMemoryRpcHandlers({ rpcHandlerManager: manager, memoryWorker: worker });
    const search = async (mode: 'hints' | 'deep', sessionId?: string) => await call(RPC_METHODS.DAEMON_MEMORY_SEARCH, { v: 1, query: 'sentinel', mode, maxResults: 1, scope: sessionId ? { type: 'session', sessionId } : { type: 'global' } }) as MemorySearchResultV1;
    expect(await call(RPC_METHODS.DAEMON_MEMORY_STATUS, null)).toMatchObject({ indexContent: { lightShardCount: 0, deepChunkCount: 0 } });
    for (const mode of ['hints', 'deep'] as const) {
      expect(await search(mode)).toMatchObject({ ok: true, hits: [] });
    }
    // Explicit refresh must verify provenance even if retained content already exists.
    const reconcilingAt = performance.now();
    for (const id of ['local', 'foreign', 'unknown', 'deleted']) await worker.ensureUpToDate(id);
    const reconcileMs = performance.now() - reconcilingAt;
    const searchingAt = performance.now();
    for (const mode of ['hints', 'deep'] as const) {
      expect(await search(mode)).toMatchObject({ ok: true, hits: [{ sessionId: 'local', summary: 'isolation sentinel local' }] });
      expect(await search(mode, 'foreign')).toMatchObject({ ok: true, hits: [] });
    }
    const searchMs = performance.now() - searchingAt;
    // Reconciliation preserves every retained row, including unresolvable old content.
    let dbBytes = 0;
    for (const [path, table] of [[paths.tier1DbPath, 'summary_shards'], [paths.deepDbPath, 'message_chunks']]) {
      const db = openSqliteDatabaseSync(path!);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toMatchObject({ n: 1004 });
      db.close();
      for (const suffix of ['', '-wal', '-shm']) dbBytes += await stat(`${path}${suffix}`).then((s) => s.size).catch(() => 0);
    }
    console.info(`legacy isolation workload: 1004 rows/index, open=${openMs.toFixed(1)}ms, four-source reconciliation=${reconcileMs.toFixed(1)}ms, four RPC searches=${searchMs.toFixed(1)}ms, sqlite+sidecars=${dbBytes} bytes`);
    for (const id of ['foreign', 'unknown', 'deleted']) {
      const window = await call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, { sessionId: id, seqFrom: 1, seqTo: 2 }) as MemoryWindowV1;
      expect(window).toMatchObject({ snippets: [], citations: [] });
    }
    expect(boundary.fetchTranscript).not.toHaveBeenCalled();
    const localWindow = await call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, { sessionId: 'local', seqFrom: 1, seqTo: 2 }) as MemoryWindowV1;
    expect(localWindow.snippets[0]?.text).toContain('sentinel source text');
    // Source removal/change between requests invalidates both retained tiers and guessed citations.
    boundary.fetchSessionById.mockResolvedValue(null);
    for (const mode of ['hints', 'deep'] as const) expect(await search(mode)).toMatchObject({ ok: true, hits: [] });
    expect(await call(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW, { sessionId: 'local', seqFrom: 1, seqTo: 2 })).toMatchObject({ snippets: [], citations: [] });
  });
});
