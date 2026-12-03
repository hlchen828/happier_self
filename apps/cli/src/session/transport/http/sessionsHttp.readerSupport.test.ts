import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { ConnectedServiceIdSchema, FeaturesResponseSchema } from '@happier-dev/protocol';
import { createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';

describe('session HTTP connected-service reader support', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

  it.each(['unsupported', 'required_e2ee', 'optional', 'plaintext_only', 'managed'] as const)(
    'sends known machine provenance separately from metadata on %s creation', async (policy) => {
    const storagePolicy = policy === 'unsupported' || policy === 'managed' ? 'required_e2ee' : policy;
    const features = FeaturesResponseSchema.parse({
      features: { accounts: { machineAccess: { enabled: policy === 'managed' } } },
      capabilities: { encryption: { storagePolicy, allowAccountOptOut: storagePolicy === 'optional', defaultAccountMode: 'e2ee' } },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => policy === 'unsupported'
      ? new Response(null, { status: 404 })
      : Response.json(features));
    vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: { mode: 'e2ee', updatedAt: 1 } });
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { session: createSessionRecordFixture({ id: 'new-session' }), resolution: 'created' },
    });
    const { getOrCreateSessionByTag } = await import('./sessionsHttp');
    await getOrCreateSessionByTag({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      tag: 'new-session-tag',
      metadata: { machineId: 'known-unmanaged-machine' },
      agentState: null,
    });
    expect(post).toHaveBeenCalledWith(
      expect.stringContaining('/v1/sessions'),
      expect.objectContaining({ machineId: 'known-unmanaged-machine', metadata: expect.any(String) }),
      expect.any(Object),
    );
  });

  it('advertises support across detail, list variants, and turn-status reads while preserving pagination', async () => {
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      status: String(url).includes('/turns') || new URL(String(url)).pathname === '/v2/sessions/session-1' ? 404 : 200,
      data: { sessions: [], nextCursor: null, hasNext: false },
    }));
    const { fetchSessionById, fetchSessionsPage, fetchSessionTurnsProjection } = await import('./sessionsHttp');
    await fetchSessionById({ token: 'token', sessionId: 'session-1' });
    await fetchSessionsPage({ token: 'token', cursor: 'next', limit: 10 });
    await fetchSessionsPage({ token: 'token', activeOnly: true });
    await fetchSessionsPage({ token: 'token', archivedOnly: true });
    await fetchSessionTurnsProjection({ token: 'token', sessionId: 'session-1' });
    for (const [rawUrl] of get.mock.calls) {
      const url = new URL(String(rawUrl));
      expect(JSON.parse(url.searchParams.get('happierConnectedServices') ?? 'null')).toEqual(ConnectedServiceIdSchema.options);
    }
    expect(get.mock.calls[1]?.[1]?.params).toEqual({ cursor: 'next', limit: 10 });
  });
});
