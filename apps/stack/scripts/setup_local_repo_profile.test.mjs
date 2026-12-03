import test from 'node:test';
import assert from 'node:assert/strict';
import { basename, dirname, join } from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureMinimalMonorepoLayout } from './testkit/core/minimal_monorepo_layout.mjs';
import { runNodeCapture as runNode } from './testkit/core/run_node_capture.mjs';
import { createTempFixture } from './testkit/core/temp_fixture.mjs';
import { writeLoggedJsonBin, buildStackHarnessEnv } from './testkit/core/fake_bin_harness.mjs';

test('guided selfhost setup refuses missing product source without clone acquisition, including default profile', { skip: process.platform === 'win32' }, async (t) => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const explicitProfile of [false, true]) {
    const fixture = await createTempFixture(t, { prefix: 'hstack-guided-existing-source-' });
    const gitLog = fixture.path('git.log');
    const git = writeLoggedJsonBin({ root: fixture.root, name: 'git', logEnvVar: 'GIT_BOUNDARY_LOG', body: "if (process.argv.includes('--version')) process.stdout.write('git version 2.45.0'); else if (process.argv[2] === 'clone') process.exit(23);" });
    const env = buildStackHarnessEnv({ binDirs: [git.binDir], extraEnv: { HOME: fixture.root,
      HAPPIER_STACK_HOME_DIR: fixture.path('home'), HAPPIER_STACK_CANONICAL_HOME_DIR: fixture.path('canonical'),
      HAPPIER_STACK_STORAGE_DIR: fixture.path('stacks'), HAPPIER_STACK_REPO_DIR: fixture.path('missing-source'),
      HAPPIER_STACK_WORKSPACE_DIR: fixture.path('workspace'), HAPPIER_STACK_CLONE_MISSING: '1',
      HAPPIER_STACK_TEST_TTY: '0', GIT_BOUNDARY_LOG: gitLog,
    } });
    const result = await runNode([join(rootDir, 'scripts/setup.mjs'), ...(explicitProfile ? ['--profile=selfhost'] : []), '--server=happier-server-light', '--non-interactive', '--no-auth', '--no-start-now', '--no-autostart', '--no-menubar', '--no-tailscale'], { cwd: fixture.root, env });
    assert.notEqual(result.code, 0, 'setup cannot construct a product from missing source');
    assert.match(`${result.stdout}\n${result.stderr}`, /manually.*authorized custom|externally.*custom/i);
    const commands = (await readFile(gitLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(commands.some(({ argv }) => argv.some((arg) => ['clone', 'fetch', 'checkout'].includes(arg))), false);
  }
});

test('real local-repo setup pins existing custom source without installing dependencies or changing Git state', { skip: process.platform === 'win32' }, async (t) => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const fixture = await createTempFixture(t, { prefix: 'hstack-existing-local-source-' });
  const repoDir = fixture.path('custom-source');
  await ensureMinimalMonorepoLayout(repoDir, { writeGitDirMarker: true });
  const gitLog = fixture.path('git.log');
  const git = writeLoggedJsonBin({ root: fixture.root, name: 'git', logEnvVar: 'GIT_BOUNDARY_LOG', body: "if (process.argv.includes('--version')) process.stdout.write('git version 2.45.0');" });
  const npm = writeLoggedJsonBin({ root: fixture.root, name: 'npm', logEnvVar: 'PM_BOUNDARY_LOG', body: 'process.exit(23);' });
  const pmLog = fixture.path('pm.log');
  const env = buildStackHarnessEnv({ binDirs: [git.binDir, npm.binDir], extraEnv: { HOME: fixture.root,
    HAPPIER_STACK_HOME_DIR: fixture.path('home'), HAPPIER_STACK_CANONICAL_HOME_DIR: fixture.path('canonical'),
    HAPPIER_STACK_STORAGE_DIR: fixture.path('stacks'), HAPPIER_STACK_WORKSPACE_DIR: fixture.path('workspace'),
    HAPPIER_STACK_TEST_TTY: '0', GIT_BOUNDARY_LOG: gitLog, PM_BOUNDARY_LOG: pmLog,
  } });
  const result = await runNode([join(rootDir, 'scripts/setup.mjs'), '--profile=local-repo', `--repo-dir=${repoDir}`, '--stack=pinned-source', '--server=happier-server-light', '--non-interactive', '--no-auth', '--no-start-now', '--no-autostart', '--no-menubar', '--no-tailscale'], { cwd: fixture.root, env });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await readFile(fixture.path('stacks/pinned-source/env'), 'utf8')).split('\n').includes(`HAPPIER_STACK_REPO_DIR=${repoDir}`), true);
  assert.equal(await readFile(join(repoDir, '.git'), 'utf8'), 'gitdir: dummy\n');
  assert.equal(await readFile(pmLog, 'utf8').catch(() => ''), '');
  const commands = (await readFile(gitLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(commands.some(({ argv }) => argv.some((arg) => ['clone', 'fetch', 'checkout'].includes(arg))), false);
});

function toDataUrl(source) {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

test('hstack setup --profile=local-repo creates a dedicated stack without bootstrapping/cloning', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = dirname(scriptsDir);
  const tmp = await mkdtemp(join(tmpdir(), 'hstack-setup-local-repo-'));

  const markerPath = join(tmp, 'calls.log');
  const loaderPath = join(tmp, 'loader.mjs');
  const registerPath = join(tmp, 'register.mjs');

  const repoDir = join(tmp, 'repo');
  await ensureMinimalMonorepoLayout(repoDir);

  const stubBySpecifier = {
    './utils/proc/proc.mjs': toDataUrl(`
import { appendFileSync } from 'node:fs';

const markerPath = ${JSON.stringify(markerPath)};
function mark(payload) {
  appendFileSync(markerPath, String(payload) + '\\n', 'utf-8');
}

export function spawnProc() {
  return null;
}

export async function run(_cmd, args, { env } = {}) {
  mark(JSON.stringify({
    type: 'run',
    args,
    workspace: String(env?.HAPPIER_STACK_WORKSPACE_DIR ?? ''),
    setupChild: String(env?.HAPPIER_STACK_SETUP_CHILD ?? ''),
  }));
  return { status: 0, stdout: '', stderr: '' };
}

export async function runCapture(_cmd, args, { env } = {}) {
  mark(JSON.stringify({
    type: 'runCapture',
    args,
    workspace: String(env?.HAPPIER_STACK_WORKSPACE_DIR ?? ''),
    setupChild: String(env?.HAPPIER_STACK_SETUP_CHILD ?? ''),
  }));
  return '';
}
`),
    './utils/env/env_local.mjs': toDataUrl(`
export async function ensureEnvLocalUpdated() {}
`),
    './utils/proc/commands.mjs': toDataUrl(`
export async function commandExists() { return true; }
export async function resolveCommandPath(cmd) { return String(cmd ?? ''); }
export async function runCaptureIfCommandExists() { return ''; }
`),
    './utils/stack/stacks.mjs': toDataUrl(`
export function stackExistsSync() { return false; }
export async function listAllStackNames() { return ['main']; }
`),
    './utils/git/dev_checkout.mjs': toDataUrl(`
export async function ensureDevCheckout() {
  throw new Error('ensureDevCheckout should not run for local-repo profile');
}
`),
  };

  const loaderSource = `
const stubBySpecifier = ${JSON.stringify(stubBySpecifier)};

export async function resolve(specifier, context, defaultResolve) {
  const stub = stubBySpecifier[specifier];
  if (stub) return { url: stub, shortCircuit: true };
  return defaultResolve(specifier, context, defaultResolve);
}
`;
  await writeFile(loaderPath, loaderSource, 'utf-8');
  await writeFile(registerPath, [
    `import { register } from 'node:module';`,
    `register(${JSON.stringify(pathToFileURL(loaderPath).href)}, import.meta.url);`,
    '',
  ].join('\n'), 'utf-8');

  const env = {
    ...process.env,
    HAPPIER_STACK_TEST_TTY: '1',
    HAPPIER_STACK_HOME_DIR: join(tmp, 'home'),
    HAPPIER_STACK_STORAGE_DIR: join(tmp, 'storage'),
  };

  try {
    const res = await runNode(
      [
        '--import',
        registerPath,
        join(rootDir, 'scripts', 'setup.mjs'),
        '--profile=local-repo',
        '--server=happier-server-light',
        '--non-interactive',
        '--no-auth',
        '--no-start-now',
        '--no-autostart',
        '--no-menubar',
        '--no-tailscale',
        `--repo-dir=${repoDir}`,
      ],
      { cwd: rootDir, env }
    );

    assert.equal(res.code, 0, `expected setup to exit 0, got ${res.code}.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    const markerText = await readFile(markerPath, 'utf-8');
    const records = markerText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const hasScript = (entry, suffix) => (entry.args ?? []).some((arg) => basename(String(arg)).startsWith(suffix));
    const initCalls = records.filter((r) => r.type === 'run' && hasScript(r, 'init.mjs'));
    const installCalls = records.filter((r) => r.type === 'run' && hasScript(r, 'install.mjs'));
    assert.ok(initCalls.length >= 1, 'expected init command to run');
    assert.equal(installCalls.length, 0, 'expected bootstrap/install not to run for local-repo profile');

    const stackNewCalls = records.filter(
      (r) => r.type === 'run' && (r.args ?? []).includes('new') && (r.args ?? []).includes('--non-interactive')
    );
    assert.ok(stackNewCalls.length >= 1, 'expected stack creation command to run');
    const args = stackNewCalls[0]?.args ?? [];
    assert.ok(args.includes('local'), `expected default stack name "local" in args, got ${JSON.stringify(args)}`);
    assert.ok(args.some((a) => String(a).startsWith(`--repo=${repoDir}`)), `expected --repo to point at repoDir, got ${JSON.stringify(args)}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
