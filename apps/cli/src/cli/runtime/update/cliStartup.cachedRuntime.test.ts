import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import packageJson from '../../../../package.json';

// Execute current source, not an old dist artifact or a newly packaged release.
// The sentinel cached runtime must never execute even under retired enablement variables.
describe('custom CLI source startup with stale updater state', () => {
  const tempDirs: string[] = [];
  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps installed identity and ignores cached runtime, cached reminders and legacy update overrides', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'happier-r9-cli-runtime-home-'));
    tempDirs.push(homeDir);
    for (const name of ['@happier-dev/cli', '@company/happier-cli']) {
      const runtimePackageDir = join(homeDir, 'runtime', 'node_modules', ...name.split('/'));
      mkdirSync(join(runtimePackageDir, 'dist'), { recursive: true });
      writeFileSync(join(runtimePackageDir, 'package.json'), JSON.stringify({ name, version: '99.0.0' }));
      writeFileSync(join(runtimePackageDir, 'dist', 'index.mjs'), 'console.log("RETIRED_RUNTIME_EXECUTED"); process.exit(17);\n');
    }
    mkdirSync(join(homeDir, 'cache'), { recursive: true });
    const cachePath = join(homeDir, 'cache', 'update.json');
    const cache = JSON.stringify({ checkedAt: Date.now(), latest: '99.0.0' });
    writeFileSync(cachePath, cache);
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src', 'index.ts'), '--version'], {
      cwd: process.cwd(),
      env: {
        ...process.env, HAPPIER_HOME_DIR: homeDir, HAPPIER_VARIANT: 'stable', DEBUG: '',
        HAPPIER_CLI_UPDATE_CHECK: '1', HAPPIER_CLI_UPDATE_PACKAGE_NAME: '@company/happier-cli',
        HAPPIER_CLI_RUNTIME_DISABLE: '0', HAPPIER_CLI_UPDATE_NOTIFY: '1',
      },
      encoding: 'utf-8', timeout: 60_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(packageJson.version);
    expect(result.stderr).not.toContain('update available');
    expect(result.stdout).not.toContain('RETIRED_RUNTIME_EXECUTED');
    expect(readFileSync(cachePath, 'utf8')).toBe(cache);
    expect(readdirSync(homeDir)).not.toContain('update.lock');
  }, 90_000);
});
