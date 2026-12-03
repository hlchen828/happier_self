import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prepareFirstPartyComponentPayloadFromGitHubRelease, resolveFirstPartyComponentRelease } from './prepareFirstPartyComponentPayloadFromGitHubRelease.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe('custom product release acquisition is disabled', () => {
  it.each(['happier-cli', 'happier-daemon', 'happier-server', 'hstack'] as const)(
    'rejects %s lookup and acquisition without contacting a configured release source', async (componentId) => {
      let requests = 0;
      const server = http.createServer((_req, res) => {
        requests += 1;
        res.end(JSON.stringify({ assets: [] }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      });
      // The HTTP boundary is real; intercept only accidental public network traffic.
      const publicRequest = vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('Unexpected public request'); });
      syncBuiltinESMExports();
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('HAPPIER_FIRST_PARTY_RELEASE_API_BASE_URL', `http://127.0.0.1:${address.port}`);
      vi.stubEnv('HAPPIER_CLI_UPDATE_CHECK', '1');
      const params = { componentId, channel: 'stable' as const, os: 'darwin', arch: 'arm64' };
      await expect(resolveFirstPartyComponentRelease(params)).rejects.toMatchObject({ code: 'happier_updates_disabled' });
      await expect(prepareFirstPartyComponentPayloadFromGitHubRelease({ ...params, versionId: '99.0.0' })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
      expect(requests).toBe(0);
      expect(publicRequest).not.toHaveBeenCalled();
    },
  );
});
