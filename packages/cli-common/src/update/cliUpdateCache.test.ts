import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatUpdateNotice, installRuntimeFromNpm, readCachedCliUpdateState, readNpmDistTagVersion, recordCliUpdateCheck, resolveCliUpdateCachePath, shouldNotifyUpdate, spawnDetachedNode } from './index.js';

describe('custom CLI legacy update owners are inert', () => {
  let homeDir = '';
  beforeEach(async () => { homeDir = await mkdtemp(join(tmpdir(), 'happier-r9-cli-update-')); });
  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(homeDir, { recursive: true, force: true });
  });

  it('ignores stale available cache and cannot record or display another update', async () => {
    const cachePath = resolveCliUpdateCachePath({ homeDir, publicReleaseRing: 'stable' });
    await mkdir(join(homeDir, 'cache'));
    const oldCache = JSON.stringify({ checkedAt: 1, latest: '99.0.0', updateAvailable: true, notifiedAt: null });
    await writeFile(cachePath, oldCache);
    expect(readCachedCliUpdateState({ homeDir, publicReleaseRing: 'stable', currentVersion: '0.2.23' })).toBeNull();
    recordCliUpdateCheck({ homeDir, publicReleaseRing: 'stable', latest: '100.0.0', current: '0.2.23', runtimeVersion: null, invokerVersion: null });
    expect(await readFile(cachePath, 'utf8')).toBe(oldCache);
    expect(shouldNotifyUpdate({ isTTY: true, cmd: 'doctor', updateAvailable: true, latest: '99.0.0', notifiedAt: null, notifyIntervalMs: 1 })).toBe(false);
    expect(formatUpdateNotice({ toolName: 'happier', from: '0.2.23', to: '99.0.0', updateCommand: 'self update' })).toBe('');
  });

  it('cannot acquire an npm runtime, query a dist tag or launch a detached checker under enabled legacy env', () => {
    // OS subprocess is the only substituted boundary; no package manager or child is executed.
    const spawnSync = vi.spyOn(childProcess, 'spawnSync').mockImplementation(() => { throw new Error('unexpected package-manager execution'); });
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => { throw new Error('unexpected checker execution'); });
    syncBuiltinESMExports();
    const env = { ...process.env, HAPPIER_CLI_UPDATE_CHECK: '1' };
    const runtimeDir = join(homeDir, 'runtime');
    expect(readNpmDistTagVersion({ packageName: '@happier-dev/cli', distTag: 'latest', cwd: homeDir, env })).toBeNull();
    expect(installRuntimeFromNpm({ runtimeDir, spec: '@happier-dev/cli@latest', cwd: homeDir, env })).toMatchObject({ ok: false });
    expect(spawnDetachedNode({ script: join(homeDir, 'index.mjs'), args: ['self', 'check'], cwd: homeDir, env, logPath: join(homeDir, 'checker', 'log') }))
      .toEqual({ started: false, admission: null });
    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(runtimeDir)).toBe(false);
    expect(existsSync(join(homeDir, 'checker'))).toBe(false);
  });
});
