import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createTempFixtureSync } from '../scripts/testkit/core/temp_fixture.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

function resolveRepoRoot() {
  const testDir = resolve(fileURLToPath(import.meta.url), '..');
  return resolve(testDir, '..', '..', '..');
}

function runHstack(args) {
  const repoRoot = resolveRepoRoot();
  const hstackBin = resolve(repoRoot, 'apps', 'stack', 'bin', 'hstack.mjs');

  return spawnSync(process.execPath, [hstackBin, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HAPPIER_STACK_CLI_ROOT_DISABLE: '1',
      HAPPIER_STACK_UPDATE_CHECK: '0',
    },
    encoding: 'utf8',
  });
}

function assertOutputContains(stdout, needle) {
  if (needle instanceof RegExp) {
    assert.match(stdout, needle);
    return;
  }
  assert.ok(stdout.includes(needle), `expected stdout to include ${JSON.stringify(needle)}\nstdout:\n${stdout}`);
}

function assertOutputExcludes(stdout, needle) {
  if (needle instanceof RegExp) {
    assert.doesNotMatch(stdout, needle);
    return;
  }
  assert.ok(!stdout.includes(needle), `expected stdout to exclude ${JSON.stringify(needle)}\nstdout:\n${stdout}`);
}

test('current custom launcher cannot re-execute an older runtime selected by historical root pointers', (t) => {
  const fixture = createTempFixtureSync(t, { prefix: 'hstack-old-root-' });
  const legacyRoot = fixture.path('legacy');
  const canonicalHome = fixture.path('canonical');
  const sentinel = fixture.path('legacy-executed');
  mkdirSync(resolve(legacyRoot, 'bin'), { recursive: true });
  mkdirSync(canonicalHome);
  writeFileSync(resolve(legacyRoot, 'bin', 'hstack.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinel)}, 'old-updater-executed'); process.stdout.write('legacy update available');`);
  for (const key of ['HAPPIER_STACK_CLI_ROOT_DIR', 'HAPPIER_STACK_DEV_CLI_ROOT_DIR']) {
    for (const source of ['env', 'canonical']) {
      writeFileSync(resolve(canonicalHome, '.env'), source === 'canonical' ? `${key}=${legacyRoot}\n` : '');
      const env = { ...process.env, HOME: fixture.root, HAPPIER_STACK_CANONICAL_HOME_DIR: canonicalHome,
        HAPPIER_STACK_CLI_ROOT_DIR: '', HAPPIER_STACK_DEV_CLI_ROOT_DIR: '', HAPPIER_STACK_CLI_ROOT_DISABLE: '', HAPPIER_STACK_DEV_CLI_DISABLE: '', HAPPIER_STACK_CLI_REEXEC: '', HAPPIER_STACK_DEV_REEXEC: '' };
      if (source === 'env') env[key] = legacyRoot;
      const result = spawnSync(process.execPath, [resolve(resolveRepoRoot(), 'apps/stack/bin/hstack.mjs'), '--help'], { cwd: resolveRepoRoot(), env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(sentinel), false, `${source} ${key} must not execute an older updater before current dispatch`);
      assert.match(result.stdout, /hstack self status\|use-cli/);
    }
  }
});

test('where reports the custom updater disabled despite legacy configuration and available cache', (t) => {
  const fixture = createTempFixtureSync(t, { prefix: 'hstack-where-disabled-' });
  const home = fixture.path('home');
  const canonical = fixture.path('canonical');
  mkdirSync(resolve(home, 'cache'), { recursive: true });
  mkdirSync(canonical);
  writeFileSync(resolve(home, '.env'), 'HAPPIER_STACK_UPDATE_CHECK=1\n');
  writeFileSync(resolve(home, 'cache/update.json'), JSON.stringify({ updateAvailable: true, latest: '99.0.0' }));
  const env = { ...process.env, HAPPIER_STACK_HOME_DIR: home, HAPPIER_STACK_CANONICAL_HOME_DIR: canonical, HAPPIER_STACK_UPDATE_CHECK: '1' };
  const script = resolve(resolveRepoRoot(), 'apps/stack/scripts/where.mjs');
  const report = spawnSync(process.execPath, [script, '--json', '--legacy'], { cwd: fixture.root, env, encoding: 'utf8' });
  assert.equal(report.status, 0, report.stderr);
  const data = JSON.parse(report.stdout);
  assert.equal(data.homeDir, home);
  assert.equal(data.update.enabled, false);
  assert.equal(data.update.cachePath, null);
  assert.equal(data.update.cacheExists, false);
  const text = spawnSync(process.execPath, [script, '--legacy'], { cwd: fixture.root, env, encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /cache\/update\.json|\bUpdate\b/);
});

const helpScenarios = [
  {
    title: 'hstack root help advertises only installed runtime management',
    args: ['--help'],
    includes: ['hstack self status|use-cli', 'hstack self-host install|status|rollback|uninstall'],
    excludes: ['status|update|check', 'install|status|update'],
  },
  {
    title: 'hstack stack -h prints stack root help',
    args: ['stack', '-h'],
    includes: [/\[stack\] usage:/, 'hstack stack build <name>', 'hstack stack new <name>'],
    excludes: [],
  },
  {
    title: 'hstack stack build -h prints build help (not root help)',
    args: ['stack', 'build', '-h'],
    includes: ['hstack stack build <name>', '--tauri', '--server', '--daemon', '--activate-runtime'],
    excludes: ['hstack stack new <name>'],
  },
  {
    title: 'hstack stack test -h prints test help (not stack root help)',
    args: ['stack', 'test', '-h'],
    includes: ['[test] usage:', 'hstack test'],
    excludes: ['hstack stack new <name>'],
  },
  {
    title: 'hstack stack build <stack> -h prints build help (not root help)',
    args: ['stack', 'build', 'dev', '-h'],
    includes: ['hstack stack build <name>', '--tauri', '--server', '--daemon', '--activate-runtime'],
    excludes: ['hstack stack new <name>'],
  },
  {
    title: 'hstack wt new -h prints new help (not root help)',
    args: ['wt', 'new', '-h'],
    includes: ['hstack wt new <slug>'],
    excludes: ['hstack wt sync'],
  },
  {
    title: 'hstack auth login -h prints login help (not root help)',
    args: ['auth', 'login', '-h'],
    includes: ['hstack auth login'],
    excludes: ['hstack auth status'],
  },
  {
    title: 'hstack tailscale enable -h prints enable help (not root help)',
    args: ['tailscale', 'enable', '-h'],
    includes: ['hstack tailscale enable'],
    excludes: ['hstack tailscale status'],
  },
  {
    title: 'hstack service status -h prints status help (not root help)',
    args: ['service', 'status', '-h'],
    includes: ['hstack service status'],
    excludes: ['hstack service install', 'hstack service uninstall'],
  },
  {
    title: 'hstack srv use -h prints use help (not root help)',
    args: ['srv', 'use', '-h'],
    includes: ['hstack srv use <happier-server-light|happier-server>'],
    excludes: ['hstack srv status'],
  },
  {
    title: 'hstack completion install -h prints install help (not root help)',
    args: ['completion', 'install', '-h'],
    includes: ['hstack completion install'],
    excludes: ['hstack completion print'],
  },
  {
    title: 'hstack self status -h prints local status help without update entrypoints',
    args: ['self', 'status', '-h'],
    includes: ['hstack self status'],
    excludes: ['hstack self check', 'hstack self update'],
  },
  {
    title: 'hstack self-host -h prints self-host command help',
    args: ['self-host', '-h'],
    includes: ['hstack self-host install', 'hstack self-host status'],
    excludes: ['hstack self check', 'hstack self-host update', '--auto-update'],
  },
  {
    title: 'hstack self-host --channel=dev -h accepts the public dev channel',
    args: ['self-host', '--channel=dev', '-h'],
    includes: ['hstack self-host install', '--channel=stable|preview|dev'],
    excludes: ['invalid channel'],
  },
  {
    title: 'hstack contrib sync -h prints sync help (not root help)',
    args: ['contrib', 'sync', '-h'],
    includes: ['hstack contrib sync'],
    excludes: ['hstack contrib status'],
  },
  {
    title: 'hstack menubar install -h prints install help (not root help)',
    args: ['menubar', 'install', '-h'],
    includes: ['hstack menubar install'],
    excludes: ['hstack menubar uninstall'],
  },
  {
    title: 'hstack monorepo port status -h prints status help (not root help)',
    args: ['monorepo', 'port', 'status', '-h'],
    includes: ['hstack monorepo port status'],
    excludes: ['hstack monorepo port guide'],
  },
];

for (const scenario of helpScenarios) {
  test(scenario.title, () => {
    const res = runHstack(scenario.args);
    assert.equal(res.status, 0);
    for (const needle of scenario.includes) assertOutputContains(res.stdout, needle);
    for (const needle of scenario.excludes) assertOutputExcludes(res.stdout, needle);
  });
}
