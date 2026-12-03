import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { installRemoteFirstPartyComponent } from './remoteFirstPartyPayloadInstaller.js';

const execFileAsync = promisify(execFile);
const ssh = { target: 'dev@example.test', auth: 'agent' } as const;

describe('custom remote payload deployment', () => {
  it('refuses missing local custom payload before any SSH probe or copy', async () => {
    const resolveRemoteReleaseTarget = vi.fn(async () => { throw new Error('SSH probe reached'); });
    const runRemoteText = vi.fn(async () => ({ status: 0, stdout: '', stderr: '' }));
    const copyLocalDirectoryToRemote = vi.fn(async () => {});
    await expect(installRemoteFirstPartyComponent({ componentId: 'happier-cli', channel: 'stable', ssh }, {
      resolveRemoteReleaseTarget, runRemoteText, copyLocalDirectoryToRemote,
    })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
    expect(resolveRemoteReleaseTarget).not.toHaveBeenCalled();
    expect(runRemoteText).not.toHaveBeenCalled();
    expect(copyLocalDirectoryToRemote).not.toHaveBeenCalled();
  });

  it('preserves explicitly supplied custom payloads, scp-safe staging, symlink materialization and cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'happier-r9-custom-remote-'));
    const extractRoot = await mkdtemp(join(tmpdir(), 'happier-r9-custom-extract-'));
    const payloadRoot = join(root, 'custom-payload');
    const remoteCommands: string[] = [];
    const remotePaths: string[] = [];
    const stages: string[] = [];
    try {
      await mkdir(join(payloadRoot, 'node_modules', '.bin'), { recursive: true });
      await writeFile(join(payloadRoot, 'happier-server'), 'custom-server');
      await writeFile(join(root, 'external-tool.js'), 'custom-tool');
      await symlink(join(root, 'external-tool.js'), join(payloadRoot, 'node_modules', '.bin', 'tool'));
      await symlink('../missing-tool.js', join(payloadRoot, 'node_modules', '.bin', 'broken'));
      const installed = await installRemoteFirstPartyComponent({
        componentId: 'happier-server', channel: 'preview', ssh, localBinaryPath: join(payloadRoot, 'happier-server'),
      }, {
        // Only SSH transport boundaries are substituted; local payload preparation and archiving are real.
        resolveRemoteReleaseTarget: async () => ({ os: 'linux', arch: 'arm64' }),
        runRemoteText: async ({ remoteCommand }) => {
          remoteCommands.push(remoteCommand);
          return { status: 0, stdout: '', stderr: '' };
        },
        copyLocalDirectoryToRemote: async ({ localPath, remotePath }) => {
          stages.push(localPath);
          remotePaths.push(remotePath);
          await execFileAsync('tar', ['-xf', join(localPath, 'payload-root.tar'), '-C', extractRoot]);
          expect(await readFile(join(extractRoot, 'payload-root', 'happier-server'), 'utf8')).toBe('custom-server');
          const tool = join(extractRoot, 'payload-root', 'node_modules', '.bin', 'tool');
          expect((await lstat(tool)).isSymbolicLink()).toBe(false);
          expect(await readFile(tool, 'utf8')).toBe('custom-tool');
          await expect(lstat(join(extractRoot, 'payload-root', 'node_modules', '.bin', 'broken'))).rejects.toThrow();
        },
        now: () => 123,
      });
      expect(installed).toMatchObject({ versionId: 'local-123', source: null });
      expect(remotePaths).toEqual(['.happier/bootstrap-staging/happier-server-local-123-123']);
      expect(remoteCommands.some((command) => command.includes('mkdir -p $HOME/.happier'))).toBe(true);
      expect(remoteCommands.some((command) => command.includes('tar -xf') && command.includes('ln -sfn'))).toBe(true);
      expect(remoteCommands.some((command) => command.includes('pipefail'))).toBe(false);
      expect(stages).toHaveLength(1);
      await expect(lstat(stages[0]!)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(extractRoot, { recursive: true, force: true });
    }
  });

  it('rejects shell-unsafe remote paths even for a supplied local custom payload', async () => {
    const resolveRemoteReleaseTarget = vi.fn(async () => ({ os: 'linux' as const, arch: 'x64' as const }));
    await expect(installRemoteFirstPartyComponent({
      componentId: 'happier-cli', channel: 'preview', ssh, localBinaryPath: '/not-read/happier',
      remoteHomeDir: '$HOME/.happier; rm -rf /',
    }, {
      resolveRemoteReleaseTarget,
      runRemoteText: async () => ({ status: 0, stdout: '', stderr: '' }),
      copyLocalDirectoryToRemote: async () => {},
    })).rejects.toThrow(/remote home dir/i);
    expect(resolveRemoteReleaseTarget).not.toHaveBeenCalled();
  });
});
