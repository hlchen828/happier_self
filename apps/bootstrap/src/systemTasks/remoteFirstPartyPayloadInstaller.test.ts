import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { installRemoteFirstPartyComponent } from './remoteFirstPartyPayloadInstaller.js';

describe('remote first-party payload adapter', () => {
  it('rejects absent local custom payloads before SSH probing, copying or an old acquisition callback', async () => {
    const effects: string[] = [];
    await expect(installRemoteFirstPartyComponent({
      componentId: 'happier-cli', channel: 'preview', ssh: { target: 'dev@example.test', auth: 'agent' },
    }, {
      // Process/network adapters are system boundaries; the forbidden legacy preparation callback is a trap.
      resolveRemoteReleaseTarget: async () => { effects.push('probe'); return { os: 'linux', arch: 'x64' }; },
      copyLocalDirectoryToRemote: async () => { effects.push('copy'); },
      runRemoteText: async () => { effects.push('ssh'); return { status: 0, stdout: '', stderr: '' }; },
      preparePayload: async () => { effects.push('acquire'); throw new Error('must not acquire'); },
    })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
    expect(effects).toEqual([]);
  });

  it('keeps externally supplied local custom payload promotion without any online acquisition', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hsetup-external-custom-payload-'));
    const payloadRoot = join(root, 'custom');
    mkdirSync(payloadRoot);
    writeFileSync(join(payloadRoot, 'happier'), '#!/bin/sh\nexit 0\n');
    const remoteCommands: string[] = [];
    const copiedPaths: string[] = [];
    const acquire = vi.fn(async () => { throw new Error('must not acquire'); });
    try {
      const result = await installRemoteFirstPartyComponent({
        componentId: 'happier-cli', channel: 'preview', localBinaryPath: join(payloadRoot, 'happier'),
        ssh: { target: 'dev@example.test', auth: 'agent' }, knownHostsMode: 'system',
      }, {
        now: () => 1700000000000,
        resolveRemoteReleaseTarget: async () => ({ os: 'linux', arch: 'x64' }),
        preparePayload: acquire,
        copyLocalDirectoryToRemote: async ({ remotePath }) => { copiedPaths.push(remotePath); },
        runRemoteText: async ({ remoteCommand }) => { remoteCommands.push(remoteCommand); return { status: 0, stdout: '', stderr: '' }; },
      });
      expect(result).toEqual({ binaryPath: '$HOME/.happier/cli-preview/current/happier', versionId: 'local-1700000000000', source: null });
      expect(acquire).not.toHaveBeenCalled();
      expect(copiedPaths).toHaveLength(1);
      expect(remoteCommands.join('\n')).toContain('tar -xf');
      expect(remoteCommands.join('\n')).not.toContain('https://');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
