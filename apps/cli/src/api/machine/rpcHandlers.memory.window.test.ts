import { beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeMemorySettings } from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';

import type { Credentials } from '@/persistence';
import { createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';

const readCredentialsMock = vi.fn<() => Promise<Credentials | null>>();
const fetchSessionByIdMock = vi.fn();
const fetchEncryptedTranscriptMessagesPageMock = vi.fn();

vi.mock('@/persistence', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/persistence')>(),
  readCredentials: () => readCredentialsMock(),
}));

vi.mock('@/session/transport/http/sessionsHttp', async () => {
  const actual = await vi.importActual<typeof import('@/session/transport/http/sessionsHttp')>('@/session/transport/http/sessionsHttp');
  return {
    ...actual,
    fetchSessionById: (args: unknown) => fetchSessionByIdMock(args),
  };
});

vi.mock('@/session/replay/fetchEncryptedTranscriptMessages', async () => {
  const actual = await vi.importActual<typeof import('@/session/replay/fetchEncryptedTranscriptMessages')>('@/session/replay/fetchEncryptedTranscriptMessages');
  return {
    ...actual,
    fetchEncryptedTranscriptMessagesPage: (args: unknown) => fetchEncryptedTranscriptMessagesPageMock(args),
  };
});

import { registerMachineMemoryRpcHandlers } from './rpcHandlers.memory';

describe('rpcHandlers.memory (window retrieval)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes the configured content policy into citation windows', async () => {
    readCredentialsMock.mockResolvedValue({
      token: 'token-memory-window',
      encryption: { type: 'legacy', secret: new Uint8Array(32).fill(7) },
    });
    fetchSessionByIdMock.mockResolvedValue(
      createSessionRecordFixture({ machineId: 'machine_1', id: 'sess-memory-window', active: true, activeAt: 1, metadata: '{}' }),
    );
    fetchEncryptedTranscriptMessagesPageMock.mockResolvedValue({
      hasMore: false,
      nextBeforeSeq: null,
      nextAfterSeq: null,
      messages: [
        {
          seq: 1,
          createdAt: 1000,
          messageRole: 'agent',
          content: {
            t: 'plain' as const,
            v: {
              role: 'agent',
              content: { type: 'codex', data: { type: 'reasoning', message: 'handler reasoning sentinel' } },
            },
          },
        },
      ],
    });

    const stableSettings = normalizeMemorySettings({ v: 1, enabled: true, contentPolicy: { includeReasoning: true }, hints: { paddingMessagesOnVerify: 0 } });
    const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
    registerMachineMemoryRpcHandlers({
      rpcHandlerManager: {
        registerHandler: (method: string, handler: (params: unknown) => Promise<unknown>) => {
          handlers.set(method, handler);
        },
      } as any,
      memoryWorker: {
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
        getDeepDbPath: () => null,
      },
    });

    const handler = handlers.get(RPC_METHODS.DAEMON_MEMORY_GET_WINDOW);
    expect(handler).toBeTruthy();

    const result = await handler!({
      v: 1,
      sessionId: 'sess-memory-window',
      seqFrom: 1,
      seqTo: 1,
    });

    const window = result as { snippets: Array<{ text: string }> };
    expect(window.snippets).toHaveLength(1);
    expect(window.snippets[0]!.text).toContain('handler reasoning sentinel');
  });
});
