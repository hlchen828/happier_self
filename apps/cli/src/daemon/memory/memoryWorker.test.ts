import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { applyEnvValues, restoreEnvValues, snapshotEnvValues } from '@/testkit/env/envSnapshot';
import { createTempDir, removeTempDir } from '@/testkit/fs/tempDir';
import type { Credentials } from '@/persistence';
import { createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';
import { bindApiSessionSocketMock, createApiSessionSocketStub } from '@/testkit/backends/apiSessionSocketHarness';
import { createDeferred } from '@/testkit/async/deferred';

describe('memoryWorker', () => {
  const envBackup = snapshotEnvValues(['HAPPIER_HOME_DIR', 'HAPPIER_SERVER_URL', 'HAPPIER_WEBAPP_URL']);
  let homeDir: string | undefined;

  beforeEach(async () => {
    homeDir = await createTempDir('happier-memory-worker-');
    applyEnvValues({
      HAPPIER_HOME_DIR: homeDir,
      HAPPIER_SERVER_URL: 'https://api.example.test',
      HAPPIER_WEBAPP_URL: 'https://app.example.test',
    });
    vi.resetModules();
    vi.doMock('@/session/transport/http/sessionsHttp', async (original) => ({
      ...await original<typeof import('@/session/transport/http/sessionsHttp')>(),
      fetchSessionById: async ({ sessionId }: { sessionId: string }) => createSessionRecordFixture({ id: sessionId, machineId: 'machine_1' }),
    }));
  });

  afterEach(async () => {
    vi.doUnmock('@huggingface/transformers');
    restoreEnvValues(envBackup);
    vi.resetModules();
    if (homeDir) await removeTempDir(homeDir);
  });

  it.each([false, true])('exposes the worker while cold inference initializes (disable while pending: %s)', async (disableWhilePending) => {
    let finishInitialization = () => {};
    let initializationStarted = () => {};
    let initializationFinished = () => {};
    const transformerEnvironment = { cacheDir: '' };
    const pending = new Promise<void>((resolve) => { finishInitialization = resolve; });
    const started = new Promise<void>((resolve) => { initializationStarted = resolve; });
    const finished = new Promise<void>((resolve) => { initializationFinished = resolve; });
    // Transformers is the native/model-loading boundary; worker/provider lifecycle stays real.
    vi.doMock('@huggingface/transformers', () => ({
      env: transformerEnvironment,
      pipeline: async () => {
        initializationStarted();
        await pending;
        await mkdir(transformerEnvironment.cacheDir, { recursive: true });
        await writeFile(join(transformerEnvironment.cacheDir, 'model.bin'), 'downloaded fixture');
        initializationFinished();
        return async () => ({ data: new Float32Array([1, 0]), dims: [1, 2] });
      },
    }));
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', embeddings: { mode: 'preset', presetId: 'balanced' } });
    const { startMemoryWorker } = await import('./memoryWorker');
    const starting = startMemoryWorker({ credentials: { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }, machineId: 'machine_1' });
    const worker = await Promise.race([
      starting,
      started.then(() => new Promise<null>((resolve) => setImmediate(() => resolve(null)))),
    ]);
    try {
      expect(worker, 'Daemon must be able to register memory RPC while inference is pending').not.toBeNull();
      expect(worker?.getEmbeddingsDiagnostics()).toMatchObject({ runtimeState: 'downloading' });
      if (disableWhilePending) {
        await writeMemorySettingsToDisk({ v: 1, enabled: false, indexMode: 'deep', deleteOnDisable: true });
        await worker?.reloadSettings();
      }
      finishInitialization();
      if (disableWhilePending) {
        await finished;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(worker?.getEmbeddingsDiagnostics()).toMatchObject({ runtimeState: 'unavailable', usingFallback: false });
        await vi.waitFor(async () => {
          expect((await stat(join(transformerEnvironment.cacheDir, 'model.bin'))).isFile()).toBe(true);
        });
      } else {
        await vi.waitFor(() => expect(worker?.getEmbeddingsDiagnostics()).toMatchObject({ runtimeState: 'ready', usingFallback: false }));
      }
    } finally {
      finishInitialization();
      (await starting).stop();
    }
  }, 60_000);

  it('serves configured native roots through search/detail RPC and disables existing references on settings reload', async () => {
    const rootPath = join(homeDir!, 'synthetic-native');
    await mkdir(rootPath);
    await writeFile(join(rootPath, 'MEMORY.md'), 'synthetic native lifecycle');
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    const { MemorySearchResultV1Schema, MemoryWindowV1Schema } = await import('@happier-dev/protocol');
    const { RPC_METHODS } = await import('@happier-dev/protocol/rpc');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, nativeSources: [{ id: 'fixture-root', enabled: true, agentId: 'claude', kind: 'native_memory', rootPath, configRootId: 'fixture-profile' }] });
    const { startMemoryWorker } = await import('./memoryWorker');
    const { registerMachineMemoryRpcHandlers } = await import('@/api/machine/rpcHandlers.memory');
    const worker = await startMemoryWorker({ credentials: { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }, machineId: 'machine_1' });
    // RPC registration is the in-process side of the encrypted transport boundary.
    const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
    const manager = { registerHandler: (method: string, handler: (raw: unknown) => Promise<unknown>) => { handlers.set(method, handler); } };
    registerMachineMemoryRpcHandlers({ rpcHandlerManager: manager as import('@/api/rpc/RpcHandlerManager').RpcHandlerManager, memoryWorker: worker });
    const search = () => handlers.get(RPC_METHODS.DAEMON_MEMORY_SEARCH)!({ v: 1, query: 'synthetic', scope: { type: 'global' }, mode: 'auto', source: { kinds: ['native_memory'] } });
    try {
      await vi.waitFor(async () => {
        const result = MemorySearchResultV1Schema.parse(await search());
        expect(result.ok && result.nativeHits?.length).toBe(1);
      });
      const result = MemorySearchResultV1Schema.parse(await search());
      if (!result.ok || !result.nativeHits?.[0]) throw new Error('Expected native RPC hit');
      expect(result.sourceMachineId).toBe('machine_1');
      const ref = { sourceId: result.nativeHits[0].sourceId, contentVersion: result.nativeHits[0].contentVersion };
      const detail = handlers.get(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW)!;
      expect(MemoryWindowV1Schema.parse(await detail(ref)).nativeDocument?.content).toBe('synthetic native lifecycle');
      await writeMemorySettingsToDisk({ v: 1, enabled: false });
      await worker.reloadSettings();
      expect(MemorySearchResultV1Schema.parse(await search()).ok).toBe(false);
      expect(MemoryWindowV1Schema.parse(await detail(ref)).nativeDocument).toBeUndefined();
      expect(await stat(join(rootPath, 'MEMORY.md'))).toBeTruthy();
    } finally { worker.stop(); }
  });

  it.each([false, true])('settles without server reads after initial inventory (has session: %s)', async (hasSession) => {
    vi.useFakeTimers();
    vi.doUnmock('@/session/transport/http/sessionsHttp');
    vi.doMock('@/configuration', async (original) => {
      const actual = await original<typeof import('@/configuration')>();
      return { ...actual, configuration: { ...actual.configuration, isDaemonProcess: true } };
    });
    const session = createSessionRecordFixture({ id: 'local', machineId: 'machine_1', seq: 0, encryptionMode: 'plain' });
    const requests: string[] = [];
    // Only Axios transport and the clock are replaced; real HTTP parsing, worker and SQLite run.
    const transport = vi.spyOn(axios, 'get').mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      if (path === '/v2/sessions') return { status: 200, data: { sessions: hasSession ? [session] : [], hasNext: false, nextCursor: null } };
      if (path === '/v2/sessions/local') return { status: 200, data: { session } };
      if (path.endsWith('/messages')) return { status: 200, data: { messages: [], hasMore: false } };
      throw new Error(`Unexpected synthetic request: ${path}`);
    });
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history', worker: { tickIntervalMs: 500 } });
    const { startMemoryWorker } = await import('./memoryWorker');
    const worker = await startMemoryWorker({ credentials: { token: 'synthetic', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }, machineId: 'machine_1' });
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(requests).toContain('/v2/sessions');
      if (hasSession) expect(requests.some((path) => path.endsWith('/messages'))).toBe(true);
      const settled = requests.length;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(requests.slice(settled), 'A settled worker must not poll inventory, source metadata or messages').toEqual([]);
    } finally {
      worker.stop();
      transport.mockRestore();
      vi.useRealTimers();
      vi.doUnmock('@/configuration');
    }
  });

  it('indexes pushed new sessions and paged messages, removes lost sources, and repairs on reconnect/re-enable', async () => {
    vi.useFakeTimers();
    vi.doUnmock('@/session/transport/http/sessionsHttp');
    vi.doMock('@/configuration', async (original) => {
      const actual = await original<typeof import('@/configuration')>();
      return { ...actual, configuration: { ...actual.configuration, isDaemonProcess: true, memoryMaxTranscriptWindowMessages: 2 } };
    });
    let session: ReturnType<typeof createSessionRecordFixture> | null = createSessionRecordFixture({
      id: 'local', machineId: 'machine_1', seq: 3, encryptionMode: 'plain', createdAt: 1000, updatedAt: 1000,
    });
    let transcriptUnavailable = false;
    let publishChange!: (sessionId: string | null) => Promise<void>;
    let transcript = [1, 2, 3].map((seq) => ({ seq, createdAt: 1000 + seq,
      content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: `sentinel message ${seq}` } } } }));
    const requests: string[] = [];
    const transport = vi.spyOn(axios, 'get').mockImplementation(async (url, config) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      if (path === '/v2/sessions') return { status: 200, data: { sessions: session ? [session] : [], hasNext: false, nextCursor: null } };
      if (path === '/v2/sessions/local') return { status: session ? 200 : 404, data: session ? { session } : { error: 'session_not_found' } };
      if (path.endsWith('/messages')) {
        if (transcriptUnavailable) throw Object.assign(new Error('synthetic transcript unavailable'), {
          isAxiosError: true, response: { status: 503 },
        });
        const after = Number(config?.params?.afterSeq ?? 0);
        const messages = transcript.filter((row) => row.seq > after).slice(0, Number(config?.params?.limit ?? 2));
        return { status: 200, data: { messages, hasMore: transcript.some((row) => row.seq > (messages.at(-1)?.seq ?? after)), nextAfterSeq: messages.at(-1)?.seq ?? null, nextBeforeSeq: messages[0]?.seq ?? null } };
      }
      throw new Error(`Unexpected synthetic request: ${path}`);
    });
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'last_30_days', deep: { minChunkMessages: 1 }, worker: { tickIntervalMs: 500 } });
    const { startMemoryWorker } = await import('./memoryWorker');
    const worker = await startMemoryWorker({ credentials: { token: 'synthetic', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }, machineId: 'machine_1',
      sessionChanges: { onSessionChange: (listener) => { publishChange = listener; return () => {}; } } });
    const { openDeepIndexDb } = await import('./deepIndex/deepIndexDb');
    const readHits = () => {
      const db = openDeepIndexDb({ dbPath: worker.getDeepDbPath()! });
      try { return db.search({ query: 'sentinel', scope: { type: 'global' }, maxResults: 20, sourceMachineId: 'machine_1' }); }
      finally { db.close(); }
    };
    try {
      await vi.advanceTimersByTimeAsync(1500);
      expect(readHits()).toEqual([]);
      await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history', deep: { minChunkMessages: 1 }, worker: { tickIntervalMs: 500 } });
      await worker.reloadSettings();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(readHits().some((hit) => hit.seqTo === 3), 'Expanding backfill must index an unchanged, previously excluded source').toBe(true);
      session = null;
      await publishChange('local');
      expect(readHits()).toEqual([]);
      const inventoryReads = requests.filter((path) => path === '/v2/sessions').length;
      session = createSessionRecordFixture({ id: 'local', machineId: 'machine_1', seq: 3, encryptionMode: 'plain' });
      await publishChange('local');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(readHits().some((hit) => hit.seqTo === 3), `Live indexing must drain every page: ${JSON.stringify({ requests, hits: readHits() })}`).toBe(true);
      expect(requests.filter((path) => path === '/v2/sessions')).toHaveLength(inventoryReads);
      const quiet = requests.length;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(requests.slice(quiet)).toEqual([]);
      session = createSessionRecordFixture({ id: 'local', machineId: 'machine_1', seq: 4, encryptionMode: 'plain' });
      transcript = [{ seq: 4, createdAt: 2000, content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'sentinel transient recovery' } } } }];
      transcriptUnavailable = true;
      await publishChange('local');
      await vi.advanceTimersByTimeAsync(worker.getSettings().worker.tickIntervalMs * 2);
      expect(readHits().some((hit) => hit.seqTo === 4)).toBe(false);
      transcriptUnavailable = false;
      await vi.advanceTimersByTimeAsync(worker.getSettings().deep.failureBackoffMaxMs + worker.getSettings().worker.tickIntervalMs * 3);
      expect(readHits().some((hit) => hit.seqTo === 4), 'A transient failure must retry without another source fact').toBe(true);
      session = null;
      await publishChange('local');
      expect(readHits()).toEqual([]);
      session = createSessionRecordFixture({ id: 'local', machineId: 'machine_1', seq: 4, encryptionMode: 'plain' });
      transcript = [{ seq: 4, createdAt: 2000, content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'sentinel reconnect' } } } }];
      await publishChange(null);
      await vi.advanceTimersByTimeAsync(1500);
      expect(readHits().some((hit) => hit.seqTo === 4)).toBe(true);
      await writeMemorySettingsToDisk({ v: 1, enabled: false });
      await worker.reloadSettings();
      const disabled = requests.length;
      await publishChange('local');
      await vi.advanceTimersByTimeAsync(1500);
      expect(requests.slice(disabled)).toEqual([]);
      await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep', backfillPolicy: 'all_history', deep: { minChunkMessages: 1 } });
      await worker.reloadSettings();
      await vi.advanceTimersByTimeAsync(1500);
      expect(readHits().some((hit) => hit.seqTo === 4)).toBe(true);
      await worker.ensureUpToDate('local');
      expect(readHits().some((hit) => hit.seqTo === 4)).toBe(true);
      await worker.clearIndex();
      expect(readHits()).toEqual([]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(readHits().some((hit) => hit.seqTo === 4), 'Enabled collection must rebuild after explicit index removal').toBe(true);
      // A visible hit is not a settled queue: let the restarted loop finish its remaining page checks.
      await vi.advanceTimersByTimeAsync(worker.getSettings().worker.tickIntervalMs * 2);
      const afterRebuild = requests.length;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(requests.slice(afterRebuild)).toEqual([]);
      worker.stop();
      const stopped = requests.length;
      await publishChange(null);
      await publishChange('local');
      await vi.advanceTimersByTimeAsync(1500);
      expect(requests.slice(stopped)).toEqual([]);
    } finally {
      worker.stop(); transport.mockRestore(); vi.useRealTimers(); vi.doUnmock('@/configuration');
    }
  });

  it.each([
    ['worker', 'inventory'], ['api', 'inventory'], ['worker', 'known'], ['worker', 'known-resolved'], ['supersession', 'known'],
  ] as const)('cancels held %s-owned %s reads without checkpointing unapplied changes', async (closingOwner, readKind) => {
    vi.doUnmock('@/session/transport/http/sessionsHttp');
    vi.doMock('@/configuration', async (original) => {
      const actual = await original<typeof import('@/configuration')>();
      return { ...actual, configuration: { ...actual.configuration, isDaemonProcess: true } };
    });
    const socket = createApiSessionSocketStub();
    const mockIo = vi.fn();
    bindApiSessionSocketMock(mockIo, socket);
    vi.doMock('socket.io-client', () => ({ io: mockIo }));
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let inventoryReads = 0;
    let knownReads = 0;
    let heldSignal: AbortSignal | undefined;
    const transport = vi.spyOn(axios, 'get').mockImplementation(async (url, config) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v2/sessions') inventoryReads += 1;
      if (path === '/v2/sessions/local') knownReads += 1;
      if ((readKind === 'inventory' && path === '/v2/sessions' && inventoryReads === 2)
        || (readKind !== 'inventory' && path === '/v2/sessions/local' && knownReads === 1)) {
        heldSignal = config?.signal as AbortSignal | undefined;
        entered.resolve();
        if (readKind === 'known-resolved') {
          // The network boundary may finish a response while cancellation is being delivered.
          await release.promise;
        } else {
          await new Promise<void>((resolve, reject) => {
            const aborted = () => reject(heldSignal?.reason ?? new Error('cancelled'));
            heldSignal?.addEventListener('abort', aborted, { once: true });
            release.promise.then(resolve, reject).finally(() => heldSignal?.removeEventListener('abort', aborted));
            if (heldSignal?.aborted) aborted();
          });
        }
      }
      if (path === '/v2/sessions') return { status: 200, data: { sessions: [], hasNext: false, nextCursor: null } };
      if (path === '/v2/sessions/local') return { status: 200, data: {
        session: createSessionRecordFixture({ id: 'local', machineId: 'machine_1' }),
      } };
      if (path === '/v1/account/profile') return { status: 200, data: { id: 'synthetic-account' } };
      if (path === '/v2/changes') return readKind === 'inventory'
        ? { status: 410, data: { error: 'cursor-gone', currentCursor: 9 } }
        : { status: 200, data: { changes: [{ cursor: 7, kind: 'session', entityId: 'local', changedAt: 1, hint: null }], nextCursor: 7 } };
      if (path === '/v1/machines/machine_1') return { status: 200, data: {
        machine: { id: 'machine_1', metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0 },
      } };
      throw new Error(`Unexpected synthetic request: ${path}`);
    });
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep' });
    const { ApiMachineClient } = await import('@/api/apiMachine');
    const client = new ApiMachineClient('synthetic', { id: 'machine_1', encryptionKey: new Uint8Array(32).fill(1),
      encryptionVariant: 'legacy', metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0 });
    const { startMemoryWorker } = await import('./memoryWorker');
    const worker = await startMemoryWorker({ credentials: { token: 'synthetic', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } }, machineId: 'machine_1', sessionChanges: client });
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(inventoryReads).toBe(1));
      // Exercise the canonical per-run owner directly for known rows: shutting down the API
      // before inspecting the result would mask swallowed worker-local cancellation.
      const reconciling = readKind !== 'inventory'
        ? client['syncChangesOnConnect']({ reason: 'live' }).then(() => null, (error: unknown) => error)
        : null;
      if (readKind === 'inventory') {
        client.connect();
        socket.trigger('connect');
      }
      await entered.promise;
      expect(heldSignal, 'Change-feed reads must preserve HTTP cancellation').toBeDefined();
      if (closingOwner === 'worker') worker.stop();
      else if (closingOwner === 'supersession') await client['notifySessionChange']('local');
      else closing = client.shutdown();
      await vi.waitFor(() => expect(heldSignal?.aborted).toBe(true));
      if (readKind === 'known-resolved') release.resolve();
      const { readAccountChangesCursor } = await import('@/persistence');
      if (reconciling) {
        const result = await reconciling;
        expect(await readAccountChangesCursor('synthetic-account')).toBe(0);
        expect(result).toMatchObject({ name: 'AbortError' });
        if (closingOwner === 'supersession') {
          await client['syncChangesOnConnect']({ reason: 'live' });
          expect(await readAccountChangesCursor('synthetic-account')).toBe(7);
        }
      }
      closing ??= client.shutdown();
      await closing;
      expect(await readAccountChangesCursor('synthetic-account')).toBe(closingOwner === 'supersession' ? 7 : 0);
    } finally {
      release.resolve(); worker.stop(); closing ??= client.shutdown(); await closing;
      transport.mockRestore(); vi.doUnmock('@/configuration'); vi.doUnmock('socket.io-client');
    }
  });

  it('creates the tier-1 sqlite DB when enabled', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'hints' });

    const { configuration } = await import('@/configuration');
    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
    });

    await worker.reloadSettings();
    const s = await stat(join(configuration.activeServerDir, 'memory', 'memory.sqlite'));
    expect(s.isFile()).toBe(true);

    worker.stop();
  });

  it('loads persisted settings when the worker starts so status matches the saved machine configuration', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'hints' });

    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
    });

    expect(worker.getSettings().enabled).toBe(true);
    expect(worker.getTier1DbPath()).toBeTruthy();

    worker.stop();
  });

  it('creates the deep sqlite DB when enabled in deep mode', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep' });

    const { configuration } = await import('@/configuration');
    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
    });

    await worker.reloadSettings();
    const s = await stat(join(configuration.activeServerDir, 'memory', 'deep.sqlite'));
    expect(s.isFile()).toBe(true);

    worker.stop();
  });

  it('resolves embeddings diagnostics on settings reload even before any session indexing runs', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({
      v: 1,
      enabled: true,
      indexMode: 'deep',
      embeddings: {
        mode: 'custom',
        custom: {
          kind: 'openai_compatible',
          baseUrl: 'https://embeddings.example.test/v1',
          apiKey: { _isSecretValue: true, value: 'sk-test' },
          model: 'text-embedding-3-small',
        },
      },
    });

    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
      deps: {
        fetchDecryptedTranscriptPageAfterSeq: async () => [],
      },
    });

    await worker.reloadSettings();

    expect(worker.getEmbeddingsDiagnostics()).toMatchObject({
      mode: 'custom',
      providerKind: 'openai_compatible',
      modelId: 'text-embedding-3-small',
      runtimeState: 'ready',
      usingFallback: false,
    });

    worker.stop();
  });

  it('reuses a failed embeddings resolution across background ticks but retries on explicit use and settings reload', async () => {
    vi.useFakeTimers();
    const argvBackup = process.argv.slice();
    let publishInventory = () => {};
    const inventoryReady = new Promise<void>((resolve) => { publishInventory = resolve; });
    const fetchSessionsPage = vi.fn(async () => {
      await inventoryReady;
      return {
        sessions: [{ id: 'sess-1', machineId: 'machine_1', createdAt: 1_000, updatedAt: 2_000, activeAt: 0 }],
        nextCursor: null,
        hasNext: false,
      };
    });
    const pipeline = vi.fn(async () => {
      throw new Error('permanent local embeddings failure');
    });
    try {
      vi.doMock('@huggingface/transformers', () => ({ env: {}, pipeline }));
      vi.doMock('@/session/transport/http/sessionsHttp', () => ({
        fetchSessionsPage,
        fetchSessionById: async ({ sessionId }: { sessionId: string }) => createSessionRecordFixture({ id: sessionId, machineId: 'machine_1' }),
      }));
      vi.doMock('@/session/replay/fetchEncryptedTranscriptMessages', () => ({
        fetchEncryptedTranscriptMessagesPage: async () => ({
          messages: [],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: null,
        }),
      }));
      process.argv = ['node', 'happier', 'daemon', 'start-sync'];
      vi.doMock('@/configuration', async () => {
        const actual = await vi.importActual<typeof import('@/configuration')>('@/configuration');
        return {
          ...actual,
          configuration: { ...actual.configuration, isDaemonProcess: true },
        };
      });

      const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
      const {
        resetActiveAccountSettingsSnapshotForTests,
        setActiveAccountSettingsSnapshot,
      } = await import('@/settings/accountSettings/activeAccountSettingsSnapshot');
      const { accountSettingsParse } = await import('@happier-dev/protocol');
      resetActiveAccountSettingsSnapshotForTests();
      await writeMemorySettingsToDisk({
        v: 1,
        enabled: true,
        indexMode: 'deep',
        backfillPolicy: 'new_only',
        worker: {
          tickIntervalMs: 500,
          inventoryRefreshIntervalMs: 5_000,
          maxSessionsPerTick: 1,
          sessionListPageLimit: 10,
        },
        embeddings: { mode: 'preset', presetId: 'balanced' },
      });

      const { startMemoryWorker } = await import('./memoryWorker');
      const worker = await startMemoryWorker({
        credentials: { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } },
        machineId: 'machine_1',
        deps: { fetchDecryptedTranscriptPageAfterSeq: async () => [] },
      });
      try {
        await vi.waitFor(() => expect(pipeline).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(fetchSessionsPage).toHaveBeenCalledTimes(1));
        publishInventory();
        await fetchSessionsPage.mock.results[0]!.value;
        await vi.advanceTimersByTimeAsync(2_500);
        expect(pipeline).toHaveBeenCalledTimes(1);

        setActiveAccountSettingsSnapshot({
          source: 'cache',
          settings: accountSettingsParse({}),
          settingsVersion: 1,
          loadedAtMs: Date.now(),
          settingsSecretsReadKeys: [],
        });
        await vi.waitFor(() => expect(pipeline).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(pipeline).toHaveBeenCalledTimes(2);

        await worker.ensureUpToDate('sess-1');
        expect(pipeline).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(pipeline).toHaveBeenCalledTimes(3);

        await worker.reloadSettings();
        await vi.waitFor(() => expect(pipeline).toHaveBeenCalledTimes(4));
      } finally {
        publishInventory();
        worker.stop();
        resetActiveAccountSettingsSnapshotForTests();
      }
    } finally {
      vi.doUnmock('@/configuration');
      vi.doUnmock('@/session/transport/http/sessionsHttp');
      vi.doUnmock('@/session/replay/fetchEncryptedTranscriptMessages');
      process.argv = argvBackup;
      vi.useRealTimers();
    }
  });

  it('hydrates summary_shard.v1 system records into the tier-1 index', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'hints' });

    const { startMemoryWorker } = await import('./memoryWorker');
    const { searchTier1Memory } = await import('./searchMemory');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
      deps: {
        fetchDecryptedTranscriptPageAfterSeq: async () => [],
        fetchCommittedSummaryShards: async () => [{
          v: 1,
          seqFrom: 10,
          seqTo: 12,
          createdAtFromMs: 1000,
          createdAtToMs: 2000,
          summary: 'We discussed integrating OpenClaw memory search.',
          keywords: ['openclaw', 'memory'],
          entities: ['Happier'],
          decisions: ['Make memory search opt-in'],
        }],
      },
    });

    await worker.reloadSettings();
    await worker.ensureUpToDate('sess-1');

    const dbPath = worker.getTier1DbPath();
    expect(dbPath).toBeTruthy();

    const result = searchTier1Memory({
      dbPath: dbPath!,
      sourceMachineId: 'machine_1',
      query: { v: 1, query: 'openclaw', scope: { type: 'global' }, mode: 'hints' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hits.length).toBe(1);
    expect(result.hits[0]!.sessionId).toBe('sess-1');

    worker.stop();
  });

  it('indexes transcript text into the deep index when ensureUpToDate is called', async () => {
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({ v: 1, enabled: true, indexMode: 'deep' });

    const { startMemoryWorker } = await import('./memoryWorker');
    const { searchTier2Memory } = await import('./searchMemory');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
      deps: {
        fetchDecryptedTranscriptPageAfterSeq: async () => [
          { seq: 1, createdAtMs: 1000, role: 'user' as const, content: { type: 'text', text: 'hello openclaw' } },
          { seq: 2, createdAtMs: 2000, role: 'agent' as const, content: { type: 'text', text: 'we discussed memory search' } },
        ],
      },
    });

    await worker.reloadSettings();
    await worker.ensureUpToDate('sess-1');

    const tier1Path = worker.getTier1DbPath();
    expect(tier1Path).toBeTruthy();
    if (tier1Path) {
      const { openSummaryShardIndexDb } = await import('./summaryShardIndexDb');
      const tier1 = openSummaryShardIndexDb({ dbPath: tier1Path });
      const cursors = tier1.getSessionCursors({ sessionId: 'sess-1', nowMs: Date.now() });
      expect(cursors.lastDeepIndexedSeq).toBe(2);
      tier1.close();
    }

    const deepPath = worker.getDeepDbPath();
    expect(deepPath).toBeTruthy();

    const result = await searchTier2Memory({
      dbPath: deepPath!,
      sourceMachineId: 'machine_1',
      query: { v: 1, query: 'openclaw', scope: { type: 'global' }, mode: 'deep' },
      previewChars: 240,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.sessionId).toBe('sess-1');

    worker.stop();
  });

  it('indexes all selected candidate sessions when ensureUpToDate is called without a session id', async () => {
    const fetchSessionsPage = vi.fn(async () => ({
      sessions: [{ id: 'sess-1', machineId: 'machine_1', createdAt: 1_000, updatedAt: 2_000, activeAt: 0 }],
      nextCursor: null,
      hasNext: false,
    }));

    vi.doMock('@/session/transport/http/sessionsHttp', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/session/transport/http/sessionsHttp')>();
      return {
        ...actual,
        fetchSessionsPage,
        fetchSessionById: async ({ sessionId }: { sessionId: string }) => createSessionRecordFixture({ id: sessionId, machineId: 'machine_1' }),
      };
    });

    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({
      v: 1,
      enabled: true,
      indexMode: 'deep',
      backfillPolicy: 'all_history',
      worker: {
        tickIntervalMs: 500,
        inventoryRefreshIntervalMs: 5_000,
        maxSessionsPerTick: 1,
        sessionListPageLimit: 10,
      },
    });

    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
      deps: {
        fetchDecryptedTranscriptPageAfterSeq: async ({ sessionId }) =>
          sessionId === 'sess-1'
            ? [{ seq: 1, createdAtMs: 1000, role: 'user' as const, content: { type: 'text', text: 'candidate openclaw memory row' } }]
            : [],
      },
    });

    await worker.reloadSettings();
    await worker.ensureUpToDate();

    const tier1Path = worker.getTier1DbPath();
    expect(tier1Path).toBeTruthy();
    const { openSummaryShardIndexDb } = await import('./summaryShardIndexDb');
    const tier1 = openSummaryShardIndexDb({ dbPath: tier1Path! });
    expect(tier1.getSessionCursors({ sessionId: 'sess-1', nowMs: Date.now() }).lastDeepIndexedSeq).toBe(1);
    tier1.close();
    expect(fetchSessionsPage).toHaveBeenCalledWith(expect.objectContaining({ activeOnly: false, limit: 10 }));

    worker.stop();
  });

  it('paginates selected transcript rows for full light coverage instead of indexing only the latest window', async () => {
    const fetchSessionById = vi.fn(async ({ sessionId }: { sessionId: string }) => createSessionRecordFixture({ id: sessionId, machineId: 'machine_1' }));
    const fetchEncryptedTranscriptMessagesPage = vi.fn(async (args: { beforeSeq?: number; roles?: readonly string[] }) => {
      if (args.roles?.includes('user') && args.beforeSeq === undefined) {
        return {
          messages: [
            {
              id: 'row-newer',
              seq: 2,
              createdAt: 2_000,
              messageRole: 'user',
              content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'newer semantic memory row' } } },
            },
          ],
          hasMore: true,
          nextBeforeSeq: 2,
          nextAfterSeq: null,
        };
      }
      if (args.roles?.includes('user') && args.beforeSeq === 2) {
        return {
          messages: [
            {
              id: 'row-older',
              seq: 1,
              createdAt: 1_000,
              messageRole: 'user',
              content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: 'older full coverage sentinel' } } },
            },
          ],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: null,
        };
      }
      return { messages: [], hasMore: false, nextBeforeSeq: null, nextAfterSeq: null };
    });
    let promptText = '';
    const runMemoryHintsExecutionRun = vi.fn(async ({ prompt }: { prompt: string }) => {
      promptText = prompt;
      return JSON.stringify({
        shard: {
          v: 1,
          seqFrom: 1,
          seqTo: 2,
          createdAtFromMs: 1_000,
          createdAtToMs: 2_000,
          summary: 'Full coverage indexed older and newer semantic rows.',
          keywords: [],
          entities: [],
          decisions: [],
        },
        synopsis: null,
      });
    });

    vi.doMock('@/session/transport/http/sessionsHttp', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/session/transport/http/sessionsHttp')>();
      return {
        ...actual,
        fetchSessionById,
        fetchSessionsPage: vi.fn(async () => ({ sessions: [], nextCursor: null, hasNext: false })),
      };
    });
    vi.doMock('@/session/replay/fetchEncryptedTranscriptMessages', () => ({
      fetchEncryptedTranscriptMessagesPage,
    }));
    vi.doMock('./hints/runMemoryHintsExecutionRun', () => ({
      runMemoryHintsExecutionRun,
    }));
    vi.doMock('@/session/systemRecords/memory/fetchMemorySystemRecords', () => ({
      fetchMemorySummaryShardSystemRecords: async () => [],
    }));
    vi.doMock('@/session/systemRecords/memory/commitMemorySystemRecords', () => ({
      commitMemorySystemRecords: async () => {},
    }));
    vi.doMock('@/configuration', async () => {
      const actual = await vi.importActual<typeof import('@/configuration')>('@/configuration');
      return {
        ...actual,
        configuration: {
          ...actual.configuration,
          isDaemonProcess: true,
          memoryMaxTranscriptWindowMessages: 1,
        },
      };
    });

    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({
      v: 1,
      enabled: true,
      indexMode: 'hints',
      backfillPolicy: 'all_history',
      coveragePolicy: { type: 'full' },
      hints: {
        updateMode: 'continuous',
        idleDelayMs: 0,
        windowSizeMessages: 5,
        targetShardMessages: 10,
        maxShardChars: 12_000,
        maxSummaryChars: 500,
        maxKeywords: 5,
        maxEntities: 5,
        maxDecisions: 5,
        maxRunsPerHour: 999,
        maxShardsPerSession: 250,
        failureBackoffBaseMs: 0,
        failureBackoffMaxMs: 0,
      },
    });

    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
    });

    await worker.reloadSettings();
    expect(worker.getSettings()).toMatchObject({ enabled: true, indexMode: 'hints', backfillPolicy: 'all_history' });
    await worker.ensureUpToDate('sess-full');

    expect(fetchEncryptedTranscriptMessagesPage).toHaveBeenCalled();
    expect(promptText).toContain('older full coverage sentinel');
    expect(fetchEncryptedTranscriptMessagesPage).toHaveBeenCalledWith(expect.objectContaining({ roles: ['user', 'agent'] }));
    expect(fetchEncryptedTranscriptMessagesPage).toHaveBeenCalledWith(expect.objectContaining({ beforeSeq: 2, roles: ['user', 'agent'] }));

    worker.stop();
  });

  it('logs retryable selected-transcript fetch failures through the shared server endpoint classifier', async () => {
    const fetchSessionById = vi.fn(async ({ sessionId }: { sessionId: string }) => createSessionRecordFixture({ id: sessionId, machineId: 'machine_1' }));
    const fetchSessionsPage = vi.fn(async () => ({ sessions: [], nextCursor: null, hasNext: false }));
    const maintenanceError = Object.assign(new Error('planned maintenance'), {
      response: { status: 503 },
    });
    const fetchEncryptedTranscriptMessagesPage = vi.fn(async () => {
      throw maintenanceError;
    });
    const loggerDebug = vi.fn();
    const runMemoryHintsExecutionRun = vi.fn(async () => {
      throw new Error('summarizer should not run when transcript rows are unavailable');
    });

    vi.doMock('@/ui/logger', () => ({
      logger: { debug: loggerDebug },
    }));
    vi.doMock('@/session/transport/http/sessionsHttp', () => ({
      fetchSessionById,
      fetchSessionsPage,
    }));
    vi.doMock('@/session/replay/fetchEncryptedTranscriptMessages', () => ({
      fetchEncryptedTranscriptMessagesPage,
    }));
    vi.doMock('./hints/runMemoryHintsExecutionRun', () => ({
      runMemoryHintsExecutionRun,
    }));
    vi.doMock('@/session/systemRecords/memory/commitMemorySystemRecords', () => ({
      commitMemorySystemRecords: async () => {},
    }));

    const { resetServerEndpointFailureLogSamplingForTests } = await import('@/api/client/serverEndpointFailureLog');
    resetServerEndpointFailureLogSamplingForTests();
    const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
    await writeMemorySettingsToDisk({
      v: 1,
      enabled: true,
      indexMode: 'hints',
      backfillPolicy: 'all_history',
      coveragePolicy: { type: 'full' },
      hints: {
        updateMode: 'continuous',
        idleDelayMs: 0,
        windowSizeMessages: 5,
        targetShardMessages: 10,
        maxShardChars: 12_000,
        maxSummaryChars: 500,
        maxKeywords: 5,
        maxEntities: 5,
        maxDecisions: 5,
        maxRunsPerHour: 999,
        maxShardsPerSession: 250,
        failureBackoffBaseMs: 0,
        failureBackoffMaxMs: 0,
      },
    });

    const { startMemoryWorker } = await import('./memoryWorker');

    const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
    const worker = await startMemoryWorker({
      credentials,
      machineId: 'machine_1',
    });

    await worker.reloadSettings();
    await worker.ensureUpToDate('sess-maintenance');

    expect(fetchEncryptedTranscriptMessagesPage).toHaveBeenCalled();
    expect(runMemoryHintsExecutionRun).not.toHaveBeenCalled();
    expect(loggerDebug).toHaveBeenCalledWith(
      '[API] memory worker selected transcript rows temporarily unavailable; will retry or recover when the server is ready.',
      expect.objectContaining({
        classification: expect.objectContaining({
          retryable: true,
          statusCode: 503,
        }),
      }),
    );
    expect(loggerDebug.mock.calls.map((call) => call[0])).not.toContain(
      '[memoryWorker] Failed to fetch/decrypt selected transcript rows (best-effort)',
    );

    worker.stop();
  });

  it('continues background deep indexing for recently updated inactive sessions when backfill policy is new_only', async () => {
    vi.useFakeTimers();
    const argvBackup = process.argv.slice();
    try {
      let observedSeq = 1;
      let publishChange!: (sessionId: string | null) => Promise<void>;
      const sourceSession = () => createSessionRecordFixture({ id: 'sess-1', machineId: 'machine_1',
        seq: observedSeq, createdAt: 1_000, updatedAt: 9_000, active: false, activeAt: 0 });
      const fetchSessionsPage = vi.fn(async ({ activeOnly }: { activeOnly?: boolean }) => ({
        sessions: activeOnly ? [] : [sourceSession()],
        nextCursor: null,
        hasNext: false,
      }));
      const fetchSessionById = vi.fn(async () => sourceSession());
      const fetchEncryptedTranscriptMessagesPage = vi.fn(async () => ({
        messages: [],
        hasMore: false,
        nextBeforeSeq: null,
        nextAfterSeq: null,
      }));

      vi.doMock('@/session/transport/http/sessionsHttp', () => ({
        fetchSessionsPage,
        fetchSessionById,
      }));
      vi.doMock('@/session/replay/fetchEncryptedTranscriptMessages', () => ({
        fetchEncryptedTranscriptMessagesPage,
      }));

      const { writeMemorySettingsToDisk } = await import('@/settings/memorySettings');
      await writeMemorySettingsToDisk({
        v: 1,
        enabled: true,
        indexMode: 'deep',
        backfillPolicy: 'new_only',
        worker: {
          tickIntervalMs: 500,
          inventoryRefreshIntervalMs: 5_000,
          maxSessionsPerTick: 1,
          sessionListPageLimit: 10,
        },
      });

      const rows = [
        { seq: 1, createdAtMs: 1_000, role: 'user' as const, content: { type: 'text', text: 'initial deep memory row' } },
      ];

      process.argv = ['node', 'happier', 'daemon', 'start-sync'];
      vi.doMock('@/configuration', async () => {
        const actual = await vi.importActual<typeof import('@/configuration')>('@/configuration');
        return {
          ...actual,
          configuration: {
            ...actual.configuration,
            isDaemonProcess: true,
          },
        };
      });
      const { startMemoryWorker } = await import('./memoryWorker');
      const credentials: Credentials = { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) } };
      const worker = await startMemoryWorker({
        credentials,
        machineId: 'machine_1',
        sessionChanges: { onSessionChange: (listener) => { publishChange = listener; return () => {}; } },
        deps: {
          fetchDecryptedTranscriptPageAfterSeq: async ({ afterSeq }) =>
            rows.filter((row) => row.seq > afterSeq),
        },
      });

      await worker.reloadSettings();

      const { openSummaryShardIndexDb } = await import('./summaryShardIndexDb');
      const tier1Before = openSummaryShardIndexDb({ dbPath: worker.getTier1DbPath()! });
      tier1Before.markDeepIndexSuccess({ sessionId: 'sess-1', seqTo: 1, nowMs: 5_000 });
      expect(tier1Before.getSessionCursors({ sessionId: 'sess-1', nowMs: 5_000 }).lastDeepIndexedSeq).toBe(1);
      tier1Before.close();

      rows.push({
        seq: 2,
        createdAtMs: 2_000,
        role: 'user' as const,
        content: { type: 'text', text: 'inactive session follow-up should be indexed' },
      });

      observedSeq = 2;
      const inventoriesBeforeChange = fetchSessionsPage.mock.calls.length;
      await publishChange('sess-1');
      await vi.advanceTimersByTimeAsync(6_500);
      expect(fetchSessionsPage).toHaveBeenCalledTimes(inventoriesBeforeChange);

      const tier1After = openSummaryShardIndexDb({ dbPath: worker.getTier1DbPath()! });
      expect(tier1After.getSessionCursors({ sessionId: 'sess-1', nowMs: 15_000 }).lastDeepIndexedSeq).toBe(2);
      tier1After.close();

      expect(fetchSessionsPage).toHaveBeenCalledWith(expect.objectContaining({ activeOnly: false }));
      worker.stop();
    } finally {
      process.argv = argvBackup;
      vi.useRealTimers();
    }
  });
});
