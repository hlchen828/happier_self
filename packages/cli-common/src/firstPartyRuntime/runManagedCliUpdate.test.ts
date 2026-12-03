import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installVersionedPayload, readInstalledVersionMarkers, resolveFirstPartyInstallLayout, runManagedCliUpdate } from './index.js';

describe('custom CLI refuses the retired update transaction', () => {
  let homeDir = '';
  beforeEach(async () => { homeDir = await mkdtemp(join(tmpdir(), 'happier-r9-update-')); });
  afterEach(async () => { await rm(homeDir, { recursive: true, force: true }); });

  it('cannot download, activate or restart even when an explicit version and acquisition callback are supplied', async () => {
    const binaryName = process.platform === 'win32' ? 'happier.exe' : 'happier';
    const payloadRoot = join(homeDir, 'custom-payload');
    await mkdir(payloadRoot);
    await writeFile(join(payloadRoot, binaryName), 'custom-original');
    const processEnv = { HAPPIER_HOME_DIR: join(homeDir, 'home'), HAPPIER_CLI_UPDATE_CHECK: '1' };
    // External manual custom-payload promotion remains available; the online update path does not.
    await installVersionedPayload({ componentId: 'happier-cli', versionId: '1.0.0', payloadRoot, processEnv });
    const layout = resolveFirstPartyInstallLayout({ componentId: 'happier-cli', processEnv });
    const preparePayload = vi.fn(async () => { throw new Error('download boundary reached'); });
    const readVersion = vi.fn(async () => '2.0.0');
    const restartServiceDaemon = vi.fn(async () => {});
    const onAdmitted = vi.fn();
    await expect(runManagedCliUpdate({ channel: 'stable', processEnv, targetVersion: '2.0.0', preparePayload, readVersion, restartServiceDaemon, onAdmitted }))
      .rejects.toMatchObject({ code: 'happier_updates_disabled' });
    expect(preparePayload).not.toHaveBeenCalled();
    expect(readVersion).not.toHaveBeenCalled();
    expect(restartServiceDaemon).not.toHaveBeenCalled();
    expect(onAdmitted).not.toHaveBeenCalled();
    expect(await readInstalledVersionMarkers(layout)).toEqual({ currentVersionId: '1.0.0', previousVersionId: null });
    expect(await readFile(join(layout.currentPath, binaryName), 'utf8')).toBe('custom-original');
    expect(await readdir(layout.versionsDir)).toEqual(['1.0.0']);
    expect(existsSync(join(layout.installRoot, 'last-update.json'))).toBe(false);
    expect(existsSync(`${layout.installRoot}.mutation.lock`)).toBe(false);
  });
});
