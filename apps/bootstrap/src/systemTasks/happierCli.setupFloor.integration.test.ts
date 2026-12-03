import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installVersionedPayload, writeHappierCliChoice } from '@happier-dev/cli-common/firstPartyRuntime';
import { afterEach, describe, expect, it } from 'vitest';

import { ensureSetupCapableLocalHappierCli, updateManagedLocalHappierCli } from './happierCli.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// Only the executable's OS boundary is synthetic; installed state and resolution are real.
describe.skipIf(process.platform === 'win32')('fixed custom CLI setup floor', () => {
  async function setup(version = '0.2.12') {
    const root = await mkdtemp(join(tmpdir(), 'hsetup-fixed-floor-'));
    roots.push(root);
    const home = join(root, 'home');
    const invocationLog = join(root, 'invocations');
    const processEnv = { ...process.env, HOME: root, HAPPIER_HOME_DIR: home,
      HAPPIER_BOOTSTRAP_CLI_PATH: '', HAPPIER_BOOTSTRAP_HAPPIER_PATH: '', HAPPIER_STACK_REPO_DIR: root, PATH: '' };
    const payloadRoot = join(root, 'payload');
    await mkdir(payloadRoot);
    await writeFile(join(payloadRoot, 'happier'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.includes('--version')) console.log(${JSON.stringify(version)});
else throw new Error('No setup, restart or update command is permitted by this fixture');
`);
    await chmod(join(payloadRoot, 'happier'), 0o755);
    await installVersionedPayload({ componentId: 'happier-cli', processEnv, releaseRing: 'stable', versionId: version, payloadRoot });
    await writeHappierCliChoice({ choice: { mode: 'managed' }, processEnv });
    async function activation() {
      return { marker: await readFile(join(home, 'cli', 'current.version'), 'utf8'),
        channel: await readFile(join(home, 'default-cli-release-channel.json'), 'utf8'),
        shims: await Promise.all((await readdir(join(home, 'bin'))).sort().map(async (name) => [name, await readFile(join(home, 'bin', name))])) };
    }
    return { root, home, processEnv, invocationLog, activation };
  }

  it('refuses a below-floor installed CLI without release, activation or restart and directs external custom deployment', async () => {
    const computer = await setup();
    const before = await computer.activation();
    await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv: computer.processEnv }))
      .rejects.toMatchObject({ code: 'cli_below_setup_floor', message: expect.stringContaining('externally') });
    expect(await computer.activation()).toEqual(before);
    expect((await readFile(computer.invocationLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([['--version']]);
    expect(existsSync(join(computer.home, 'cli', 'last-update.json'))).toBe(false);
  });

  it('admits an installed custom version satisfying the unchanged floor', async () => {
    const computer = await setup('0.2.13+custom.fixed');
    const before = await computer.activation();
    await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv: computer.processEnv }))
      .resolves.toMatchObject({ provenance: 'managed', version: '0.2.13+custom.fixed' });
    expect(await computer.activation()).toEqual(before);
  });

  it('refuses direct legacy update before version probing, progress, restart admission or state mutation', async () => {
    const computer = await setup('0.2.23+custom.fixed');
    const before = await computer.activation();
    const effects: string[] = [];
    await expect(updateManagedLocalHappierCli({ releaseRing: 'stable', processEnv: computer.processEnv,
      onProgress: () => effects.push('progress'), planRestart: async () => { effects.push('restart'); return null; },
      assertAcceptableVersion: () => effects.push('admission'),
    })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
    expect(effects).toEqual([]);
    expect(existsSync(computer.invocationLog)).toBe(false);
    expect(await computer.activation()).toEqual(before);
  });
});
