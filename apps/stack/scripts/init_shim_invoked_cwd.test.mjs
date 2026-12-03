import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTempFixture } from './testkit/core/temp_fixture.mjs';
import { ensureMinimalMonorepoLayout } from './testkit/core/minimal_monorepo_layout.mjs';
import { writeLoggedJsonBin, buildStackHarnessEnv } from './testkit/core/fake_bin_harness.mjs';

function runNode(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += String(d)));
    proc.stderr.on('data', (d) => (stderr += String(d)));
    proc.on('error', reject);
    proc.on('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), signal, stdout, stderr }));
  });
}

function runExecutable(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += String(d)));
    proc.stderr.on('data', (d) => (stderr += String(d)));
    proc.on('error', reject);
    proc.on('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), signal, stdout, stderr }));
  });
}

test('initialization never acquires a first-party runtime, even when forced, and preserves installed custom bytes', { skip: process.platform === 'win32' }, async (t) => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const [installed, force] of [[false, false], [false, true], [true, true]]) {
    const fixture = await createTempFixture(t, { prefix: 'hstack-init-disabled-' });
    const home = fixture.path('home');
    const canonical = fixture.path('canonical');
    const runtime = fixture.path('runtime');
    const npmLog = fixture.path('npm.log');
    const npm = writeLoggedJsonBin({ root: fixture.root, name: 'npm', logEnvVar: 'NPM_BOUNDARY_LOG', body: 'process.exit(23);' });
    const installedEntry = join(runtime, 'node_modules', '@happier-dev', 'stack', 'bin', 'hstack.mjs');
    if (installed) {
      await mkdir(dirname(installedEntry), { recursive: true });
      await writeFile(installedEntry, "process.stdout.write('fixed-custom-runtime');\n");
      await writeFile(join(dirname(dirname(installedEntry)), 'package.json'), JSON.stringify({ version: '0.0.1' }));
    }
    const result = await runNode([join(rootDir, 'scripts/init.mjs'), `--home-dir=${home}`, `--canonical-home-dir=${canonical}`, `--runtime-dir=${runtime}`, '--no-bootstrap', ...(force ? ['--force-runtime'] : [])], {
      cwd: rootDir,
      env: buildStackHarnessEnv({ binDirs: [npm.binDir], extraEnv: { HOME: fixture.root, HAPPIER_STACK_HOME_DIR: home, HAPPIER_STACK_CANONICAL_HOME_DIR: canonical, HAPPIER_STACK_INIT_NO_RUNTIME: '', NPM_BOUNDARY_LOG: npmLog } }),
    });
    assert.equal(await readFile(npmLog, 'utf8').catch(() => ''), '', 'default or forced init must not spawn npm or a local npm fallback');
    assert.equal(result.code, installed ? 0 : 1, result.stderr);
    assert.match(`${result.stdout}\n${result.stderr}`, installed ? /already installed/ : /manually deploy.*authorized custom/i);
    assert.match(await readFile(join(home, 'bin/hstack'), 'utf8'), /missing runtime/);
    if (installed) {
      assert.equal(await readFile(installedEntry, 'utf8'), "process.stdout.write('fixed-custom-runtime');\n");
      const started = await runExecutable(join(home, 'bin/hstack'), ['status'], { cwd: rootDir, env: { ...process.env, HOME: fixture.root } });
      assert.equal(started.code, 0, started.stderr);
      assert.equal(started.stdout, 'fixed-custom-runtime');
    }
  }
});

test('a missing explicitly selected local root fails instead of executing another installed runtime', { skip: process.platform === 'win32' }, async (t) => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const fixture = await createTempFixture(t, { prefix: 'hstack-selected-root-' });
  const home = fixture.path('home');
  const canonical = fixture.path('canonical');
  const runtime = fixture.path('runtime');
  const missingRoot = fixture.path('missing-selected-root');
  const env = { ...process.env, HOME: fixture.root, HAPPIER_STACK_HOME_DIR: home, HAPPIER_STACK_CANONICAL_HOME_DIR: canonical };
  const init = await runNode([join(rootDir, 'scripts/init.mjs'), `--home-dir=${home}`, `--canonical-home-dir=${canonical}`, `--runtime-dir=${runtime}`, `--cli-root-dir=${missingRoot}`, '--no-runtime', '--no-bootstrap'], { cwd: rootDir, env });
  assert.equal(init.code, 0, init.stderr);
  const entry = join(runtime, 'node_modules', '@happier-dev', 'stack', 'bin/hstack.mjs');
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "process.stdout.write('legacy-fallback-executed');\n");
  const result = await runExecutable(join(home, 'bin/hstack'), ['status'], { cwd: rootDir, env });
  assert.notEqual(result.code, 0, 'a broken explicit selector cannot silently execute a different older runtime');
  assert.doesNotMatch(result.stdout, /legacy-fallback-executed/);
  assert.match(result.stderr, /selected.*runtime.*missing|selected.*root.*missing/i);
});

test('bootstrap consumes existing custom source without clone, fetch, checkout, or implicit official recovery', { skip: process.platform === 'win32' }, async (t) => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const mode of ['missing-explicit-clone', 'missing-init-bootstrap', 'existing']) {
    const fixture = await createTempFixture(t, { prefix: 'hstack-local-bootstrap-' });
    const home = fixture.path('home');
    const canonical = fixture.path('canonical');
    const workspace = fixture.path('workspace');
    const monorepo = join(workspace, 'main');
    const gitLog = fixture.path('git.log');
    const git = writeLoggedJsonBin({ root: fixture.root, name: 'git', logEnvVar: 'GIT_BOUNDARY_LOG', body: "if (process.argv[2] === 'rev-parse') process.stdout.write('custom-fixed-branch'); else if (process.argv[2] === 'clone') process.exit(23);" });
    const pmBins = ['npm', 'yarn', 'corepack'].map((name) => writeLoggedJsonBin({ root: fixture.root, name, logEnvVar: 'PM_BOUNDARY_LOG', body: "if (process.argv.includes('--version')) process.stdout.write('1.22.22');" }));
    if (mode === 'existing') {
      await ensureMinimalMonorepoLayout(monorepo, { writeGitDirMarker: true });
      await mkdir(join(monorepo, 'apps/server/node_modules'), { recursive: true });
      await writeFile(join(monorepo, 'apps/server/package.json'), JSON.stringify({ packageManager: 'npm@11.0.0' }));
    }
    const env = buildStackHarnessEnv({ binDirs: [git.binDir, ...pmBins.map(({ binDir }) => binDir)], extraEnv: {
      HOME: fixture.root, HAPPIER_STACK_HOME_DIR: home, HAPPIER_STACK_CANONICAL_HOME_DIR: canonical,
      HAPPIER_STACK_WORKSPACE_DIR: workspace, HAPPIER_STACK_REPO_DIR: monorepo, HAPPIER_STACK_CLONE_MISSING: '1', HAPPIER_STACK_STABLE_BRANCH: 'main',
      HAPPIER_STACK_SKIP_REFRESH_DEPS: '1', GIT_BOUNDARY_LOG: gitLog,
    } });
    const args = mode === 'missing-init-bootstrap'
      ? [join(rootDir, 'scripts/init.mjs'), `--home-dir=${home}`, `--canonical-home-dir=${canonical}`, `--workspace-dir=${workspace}`, '--no-runtime']
      : [join(rootDir, 'scripts/install.mjs'), '--clone', '--upstream', '--no-ui-deps', '--no-cli-deps', '--no-cli-build', '--no-ui-build', '--json'];
    const result = await runNode(args, { cwd: rootDir, env });
    assert.equal(await readFile(gitLog, 'utf8').catch(() => ''), '', 'bootstrap must neither acquire missing source nor replace an existing fixed checkout');
    assert.equal(result.code, mode === 'existing' ? 0 : 1, result.stderr);
    if (mode === 'existing') {
      assert.match(result.stdout, /"cloned"\s*:\s*false/);
      assert.equal(await readFile(join(monorepo, '.git'), 'utf8'), 'gitdir: dummy\n');
    } else assert.match(result.stderr, /manually.*authorized custom|externally.*custom/i);
  }
});

test('hstack init shim preserves HAPPIER_STACK_INVOKED_CWD before changing directories', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');

  try {
    const res = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(res.code, 0, `expected init to exit 0, got ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    const shimPath = join(homeDir, 'bin', 'hstack');
    const shim = await readFile(shimPath, 'utf-8');
    assert.match(shim, /HAPPIER_STACK_INVOKED_CWD/, 'expected shim to reference HAPPIER_STACK_INVOKED_CWD');
    assert.match(
      shim,
      /HAPPIER_STACK_INVOKED_CWD:-\$\{PWD:-\$HOME\}/,
      'expected shim to tolerate launchd environments where PWD is unset'
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hstack init shim prefers the current PATH node for repo CLI launches when HAPPIER_STACK_CLI_ROOT_DIR is set', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-node-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');
  const fakeCliRoot = join(tmp, 'fake-cli-root');
  const fakeBinDir = join(tmp, 'bin');
  const fakeNodePath = join(fakeBinDir, 'node');

  try {
    await mkdir(join(fakeCliRoot, 'bin'), { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });

    await writeFile(
      join(fakeCliRoot, 'bin', 'hstack.mjs'),
      [
        'process.stdout.write(JSON.stringify({',
        '  fakeNodeUsed: process.env.FAKE_NODE_USED === "1",',
        '  argv: process.argv.slice(2),',
        '}));',
        '',
      ].join('\n'),
      'utf8'
    );
    await writeFile(
      fakeNodePath,
      `#!/bin/bash\nexport FAKE_NODE_USED=1\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 }
    );
    await chmod(fakeNodePath, 0o755);

    const initRes = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        `--cli-root-dir=${fakeCliRoot}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(
      initRes.code,
      0,
      `expected init to exit 0, got ${initRes.code}\nstdout:\n${initRes.stdout}\nstderr:\n${initRes.stderr}`
    );

    const shimPath = join(homeDir, 'bin', 'hstack');
    const runRes = await runExecutable(
      shimPath,
      ['shim-probe'],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
          HAPPIER_STACK_NODE: join(tmp, 'missing-node'),
        },
      }
    );

    assert.equal(runRes.code, 0, `expected shim to exit 0\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);
    const data = JSON.parse(runRes.stdout);
    assert.equal(data.fakeNodeUsed, true, `expected shim to use PATH node\nstdout:\n${runRes.stdout}`);
    assert.deepEqual(data.argv, ['shim-probe']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hstack init shim prefers the current PATH node for service-mode repo CLI launches', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-service-node-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');
  const fakeCliRoot = join(tmp, 'fake-cli-root');
  const fakeBinDir = join(tmp, 'bin');
  const pathNodePath = join(fakeBinDir, 'node');
  const pinnedNodePath = join(tmp, 'pinned-node');

  try {
    await mkdir(join(fakeCliRoot, 'bin'), { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });

    await writeFile(
      join(fakeCliRoot, 'bin', 'hstack.mjs'),
      [
        'process.stdout.write(JSON.stringify({',
        '  fakeNodeUsed: process.env.FAKE_NODE_USED === "1",',
        '  pinnedNodeUsed: process.env.PINNED_NODE_USED === "1",',
        '  serviceMode: process.env.HAPPIER_STACK_SERVICE_MODE === "1",',
        '}));',
        '',
      ].join('\n'),
      'utf8'
    );
    await writeFile(
      pathNodePath,
      `#!/bin/bash\nexport FAKE_NODE_USED=1\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 }
    );
    await chmod(pathNodePath, 0o755);
    await writeFile(
      pinnedNodePath,
      `#!/bin/bash\nexport PINNED_NODE_USED=1\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 }
    );
    await chmod(pinnedNodePath, 0o755);

    const initRes = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        `--cli-root-dir=${fakeCliRoot}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(
      initRes.code,
      0,
      `expected init to exit 0, got ${initRes.code}\nstdout:\n${initRes.stdout}\nstderr:\n${initRes.stderr}`
    );

    const shimPath = join(homeDir, 'bin', 'hstack');
    const runRes = await runExecutable(
      shimPath,
      ['shim-probe'],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
          HAPPIER_STACK_NODE: pinnedNodePath,
          HAPPIER_STACK_SERVICE_MODE: '1',
        },
      }
    );

    assert.equal(runRes.code, 0, `expected shim to exit 0\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);
    const data = JSON.parse(runRes.stdout);
    assert.equal(data.serviceMode, true);
    assert.equal(data.fakeNodeUsed, true, `expected shim to use the PATH node in service mode\nstdout:\n${runRes.stdout}`);
    assert.equal(data.pinnedNodeUsed, false, `expected shim not to force the pinned node in service mode when PATH resolves node\nstdout:\n${runRes.stdout}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hstack init shim falls back to HAPPIER_STACK_NODE when PATH has no node', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-node-fallback-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');
  const fakeCliRoot = join(tmp, 'fake-cli-root');
  const pinnedNodePath = join(tmp, 'pinned-node');

  try {
    await mkdir(join(fakeCliRoot, 'bin'), { recursive: true });

    await writeFile(
      join(fakeCliRoot, 'bin', 'hstack.mjs'),
      [
        'process.stdout.write(JSON.stringify({',
        '  pinnedNodeUsed: process.env.PINNED_NODE_USED === "1",',
        '}));',
        '',
      ].join('\n'),
      'utf8'
    );
    await writeFile(
      pinnedNodePath,
      `#!/bin/bash\nexport PINNED_NODE_USED=1\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 }
    );
    await chmod(pinnedNodePath, 0o755);

    const initRes = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        `--cli-root-dir=${fakeCliRoot}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(
      initRes.code,
      0,
      `expected init to exit 0, got ${initRes.code}\nstdout:\n${initRes.stdout}\nstderr:\n${initRes.stderr}`
    );

    const shimPath = join(homeDir, 'bin', 'hstack');
    const runRes = await runExecutable(
      shimPath,
      ['shim-probe'],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          PATH: join(tmp, 'empty-bin'),
          HAPPIER_STACK_HOME_DIR: homeDir,
          HAPPIER_STACK_WORKSPACE_DIR: workspaceDir,
          HAPPIER_STACK_RUNTIME_DIR: join(tmp, 'missing-runtime'),
          HAPPIER_STACK_CLI_ROOT_DIR: fakeCliRoot,
          HAPPIER_STACK_NODE: pinnedNodePath,
          HAPPIER_STACK_SERVICE_MODE: '1',
        },
      }
    );

    assert.equal(runRes.code, 0, `expected shim to exit 0\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);
    const data = JSON.parse(runRes.stdout);
    assert.equal(data.pinnedNodeUsed, true, `expected shim to fall back to the pinned node when PATH does not resolve node\nstdout:\n${runRes.stdout}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hstack init shim fails clearly when repo CLI mode has no node available', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-node-missing-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');
  const fakeCliRoot = join(tmp, 'fake-cli-root');

  try {
    await mkdir(join(fakeCliRoot, 'bin'), { recursive: true });
    await writeFile(join(fakeCliRoot, 'bin', 'hstack.mjs'), 'process.exit(0);\n', 'utf8');

    const initRes = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        `--cli-root-dir=${fakeCliRoot}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(initRes.code, 0);

    const shimPath = join(homeDir, 'bin', 'hstack');
    const runRes = await runExecutable(
      shimPath,
      ['shim-probe'],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          PATH: join(tmp, 'empty-bin'),
          HAPPIER_STACK_HOME_DIR: homeDir,
          HAPPIER_STACK_WORKSPACE_DIR: workspaceDir,
          HAPPIER_STACK_RUNTIME_DIR: join(tmp, 'missing-runtime'),
          HAPPIER_STACK_CLI_ROOT_DIR: fakeCliRoot,
          HAPPIER_STACK_NODE: join(tmp, 'missing-node'),
        },
      }
    );

    assert.notEqual(runRes.code, 0, 'expected shim to fail when no usable node is available');
    assert.match(runRes.stderr, /missing node runtime|install node|HAPPIER_STACK_NODE/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hstack init shim still reports a missing runtime install when no runtime entry exists', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-init-shim-runtime-missing-'));

  const homeDir = join(tmp, 'home');
  const canonicalHomeDir = join(tmp, 'canonical');
  const workspaceDir = join(tmp, 'workspace');

  try {
    const initRes = await runNode(
      [
        join(rootDir, 'scripts', 'init.mjs'),
        `--home-dir=${homeDir}`,
        `--canonical-home-dir=${canonicalHomeDir}`,
        `--workspace-dir=${workspaceDir}`,
        '--no-runtime',
        '--no-bootstrap',
      ],
      { cwd: rootDir, env: { ...process.env } }
    );
    assert.equal(initRes.code, 0);

    const shimPath = join(homeDir, 'bin', 'hstack');
    const runRes = await runExecutable(
      shimPath,
      ['shim-probe'],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HAPPIER_STACK_NODE: join(tmp, 'missing-node'),
        },
      }
    );

    assert.notEqual(runRes.code, 0);
    assert.match(runRes.stderr, /missing runtime install|force-runtime/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
