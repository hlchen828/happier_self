import './utils/env/env.mjs';

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { normalizePublicReleaseRingId } from '@happier-dev/release-runtime/releaseRings';
import { installVersionedPayload } from '@happier-dev/cli-common/firstPartyRuntime';

import { parseArgs } from './utils/cli/args.mjs';
import { expandHome } from './utils/paths/canonical_home.mjs';
import { getHappyStacksHomeDir, getRootDir } from './utils/paths/paths.mjs';
import { printResult, wantsHelp, wantsJson } from './utils/cli/cli.mjs';
import { getRuntimeDir } from './utils/paths/runtime.mjs';
import { readJsonIfExists } from './utils/fs/json.mjs';
import { readPackageJsonVersion } from './utils/fs/package_json.mjs';
import { banner, bullets, cmd, kv, sectionTitle } from './utils/ui/layout.mjs';
import { cyan, dim, green, yellow } from './utils/ui/ansi.mjs';
import { getCanonicalHomeEnvPath, getHomeEnvPath, ensureCanonicalHomeEnvUpdated, ensureHomeEnvUpdated } from './utils/env/config.mjs';
import { ensureEnvFilePruned } from './utils/env/env_file.mjs';
import { coerceHappyMonorepoRootFromPath, getDevRepoDir, getRepoDir, getWorkspaceDir, resolveStackEnvPath } from './utils/paths/paths.mjs';
import { parseEnvToObject } from './utils/env/dotenv.mjs';

function packageJsonPathForNodeModules({ rootDir, packageName }) {
  const name = String(packageName ?? '').trim();
  if (!name) return null;
  const parts = name.split('/').filter(Boolean);
  return join(rootDir, 'node_modules', ...parts, 'package.json');
}

async function getRuntimeInstalledVersion() {
  const runtimeDir = getRuntimeDir();
  const invoker = await readJsonIfExists(join(getRootDir(import.meta.url), 'package.json'), { defaultValue: null });
  const pkgName = String(invoker?.name ?? '').trim();
  if (!pkgName) return null;
  const pkgJson = packageJsonPathForNodeModules({ rootDir: runtimeDir, packageName: pkgName });
  if (!pkgJson) return null;
  return await readPackageJsonVersion(pkgJson);
}

async function getInvokerVersion({ rootDir }) {
  return await readPackageJsonVersion(join(rootDir, 'package.json'));
}

async function cmdStatus({ rootDir, argv }) {
  const { flags } = parseArgs(argv);
  const json = wantsJson(argv, { flags });
  const invokerVersion = await getInvokerVersion({ rootDir });
  const runtimeDir = getRuntimeDir();
  const runtimeVersion = await getRuntimeInstalledVersion();
  printResult({
    json,
    data: {
      ok: true,
      invoker: { version: invokerVersion, rootDir },
      runtime: { dir: runtimeDir, installed: Boolean(runtimeVersion), version: runtimeVersion },
      update: { cachedLatest: null, latest: null, checkedAt: null, updateAvailable: false },
    },
    text: [
      banner('self', { subtitle: 'Installed runtime status.' }),
      kv('invoker:', invokerVersion ? cyan(invokerVersion) : dim('unknown')),
      kv('runtime:', runtimeVersion ? cyan(runtimeVersion) : `${yellow('not installed')} ${dim(`(${runtimeDir})`)}`),
    ].join('\n'),
  });
}

function resolveCliRootCandidate({ rootDir, target }) {
  const raw = String(target ?? '').trim();
  if (!raw) return null;

  const workspaceDir = getWorkspaceDir(rootDir, process.env);
  if (raw === 'main') {
    return join(getRepoDir(rootDir, process.env), 'apps', 'stack');
  }
  if (raw === 'dev') {
    return join(getDevRepoDir(rootDir, process.env), 'apps', 'stack');
  }

  // Allow absolute/relative path targets. If the path is a monorepo root, accept apps/stack.
  const expanded = expandHome(raw);
  const abs = expanded.startsWith('/') ? expanded : resolve(process.cwd(), expanded);
  if (existsSync(join(abs, 'bin', 'hstack.mjs'))) return abs;
  if (existsSync(join(abs, 'apps', 'stack', 'bin', 'hstack.mjs'))) return join(abs, 'apps', 'stack');
  if (existsSync(join(abs, 'package.json')) && existsSync(join(abs, 'bin', 'hstack.mjs'))) return abs;
  // If user passed a workspace dir by mistake, allow selecting main/dev via keywords.
  void workspaceDir;
  return abs;
}

function readCliOptionValue(argv, name) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === name) {
      const next = String(args[i + 1] ?? '').trim();
      return next || '';
    }
    if (arg.startsWith(`${name}=`)) {
      return String(arg.slice(`${name}=`.length)).trim();
    }
  }
  return '';
}

async function cmdUseCli({ rootDir, argv }) {
  const { flags, kv } = parseArgs(argv);
  const json = wantsJson(argv, { flags });

  const positional = argv.filter((a) => !a.startsWith('--'));
  const target = positional[1] ?? '';
  const stackFlag = String(kv.get('--stack') ?? '').trim();

  const key = 'HAPPIER_STACK_CLI_ROOT_DIR';
  const homeEnv = getHomeEnvPath();
  const canonicalEnv = getCanonicalHomeEnvPath();

  if ((!target && !stackFlag) || wantsHelp(argv, { flags })) {
    printResult({
      json,
      data: { ok: true, command: 'use-cli', targets: ['default', 'main', 'dev', '/abs/path/to/apps/stack'], flags: ['--stack=<name>'] },
      text: [
        banner('self use-cli', { subtitle: 'Point the hstack shim at a local checkout (or reset to runtime).' }),
        '',
        sectionTitle('usage:'),
        `  ${cyan('hstack self')} use-cli default`,
        `  ${cyan('hstack self')} use-cli main`,
        `  ${cyan('hstack self')} use-cli dev`,
        `  ${cyan('hstack self')} use-cli /abs/path/to/apps/stack`,
        `  ${cyan('hstack self')} use-cli --stack=<name>`,
        '',
        sectionTitle('notes:'),
        bullets([
          `Writes ${cyan(homeEnv)} and ${cyan(canonicalEnv)}.`,
          `Takes effect for new shells (and SwiftBar/launchd) because the ${cyan('hstack')} shim reads the canonical pointer file.`,
        ]),
      ].join('\n'),
    });
    return;
  }

  if (target === 'default' || target === 'runtime') {
    await ensureEnvFilePruned({ envPath: homeEnv, removeKeys: [key] });
    await ensureEnvFilePruned({ envPath: canonicalEnv, removeKeys: [key] });
    printResult({
      json,
      data: { ok: true, mode: 'runtime' },
      text: `${green('✓')} using runtime CLI (cleared ${cyan(key)})`,
    });
    return;
  }

  const candidate = (() => {
    if (!stackFlag) return resolveCliRootCandidate({ rootDir, target });
    return null;
  })();

  if (stackFlag) {
    const { envPath } = resolveStackEnvPath(stackFlag, process.env);
    const raw = existsSync(envPath) ? await readFile(envPath, 'utf-8') : '';
    const parsed = raw ? parseEnvToObject(raw) : {};
    const repoDirRaw = String(parsed.HAPPIER_STACK_REPO_DIR ?? '').trim();
    if (!repoDirRaw) {
      throw new Error(`[self use-cli] stack "${stackFlag}" has no HAPPIER_STACK_REPO_DIR in ${envPath}`);
    }
    const repoRoot = coerceHappyMonorepoRootFromPath(repoDirRaw) || repoDirRaw;
    const fromStack = join(repoRoot, 'apps', 'stack');
    const entry = join(fromStack, 'bin', 'hstack.mjs');
    if (!existsSync(entry)) {
      throw new Error(`[self use-cli] stack "${stackFlag}" repo does not contain apps/stack (${entry} missing)`);
    }
    await ensureHomeEnvUpdated({ updates: [{ key, value: fromStack }] });
    await ensureCanonicalHomeEnvUpdated({ updates: [{ key, value: fromStack }] });
    printResult({
      json,
      data: { ok: true, mode: 'local', stack: stackFlag, cliRootDir: fromStack },
      text: `${green('✓')} using local CLI from stack "${stackFlag}" at ${cyan(fromStack)}`,
    });
    return;
  }

  const entry = candidate ? join(candidate, 'bin', 'hstack.mjs') : null;
  if (!candidate || !entry || !existsSync(entry)) {
    throw new Error(
      `[self use-cli] invalid target: ${target}\n` +
        `Expected one of: default|main|dev|/abs/path/to/apps/stack\n` +
        `Missing: ${entry || '<path>/bin/hstack.mjs'}`
    );
  }

  await ensureHomeEnvUpdated({ updates: [{ key, value: candidate }] });
  await ensureCanonicalHomeEnvUpdated({ updates: [{ key, value: candidate }] });
  printResult({
    json,
    data: { ok: true, mode: 'local', cliRootDir: candidate },
    text: `${green('✓')} using local CLI at ${cyan(candidate)}`,
  });
}

async function cmdInternalInstallPayload({ argv }) {
  const componentId = readCliOptionValue(argv, '--component');
  const payloadRoot = readCliOptionValue(argv, '--payload-root');
  const versionId = readCliOptionValue(argv, '--version');
  const rawChannel = readCliOptionValue(argv, '--channel');
  const channel = rawChannel ? normalizePublicReleaseRingId(rawChannel) : 'stable';

  if (componentId !== 'hstack') {
    throw new Error('--component must be hstack');
  }
  if (!payloadRoot) {
    throw new Error('--payload-root is required');
  }
  if (!versionId) {
    throw new Error('--version is required');
  }
  if (rawChannel && !channel) {
    throw new Error(`invalid --channel value: ${rawChannel}`);
  }

  await installVersionedPayload({
    componentId: 'hstack',
    versionId,
    payloadRoot,
    channel: channel || 'stable',
    processEnv: process.env,
  });
}

async function main() {
  const rootDir = getRootDir(import.meta.url);
  const argv = process.argv.slice(2);

  const helpSepIdx = argv.indexOf('--');
  const helpScopeArgv = helpSepIdx === -1 ? argv : argv.slice(0, helpSepIdx);
  const { flags } = parseArgs(helpScopeArgv);
  const cmd = helpScopeArgv.find((a) => a && a !== '--' && !a.startsWith('-')) ?? 'help';

  const wantsHelpFlag = wantsHelp(helpScopeArgv, { flags });
  const json = wantsJson(helpScopeArgv, { flags });
  const usageByCmd = new Map([
    ['status', 'hstack self status [--json]'],
    ['use-cli', 'hstack self use-cli default|main|dev|/abs/path/to/apps/stack [--json]'],
  ]);

  if (cmd === 'check' || cmd === 'update') {
    throw new Error('Happier updates are disabled in this custom build. Manually deploy an authorized custom package outside the built-in updater.');
  }

  if (wantsHelpFlag && cmd !== 'help') {
    const usage = usageByCmd.get(cmd);
    if (usage) {
      printResult({
        json,
        data: { ok: true, cmd, usage },
        text: [`[self ${cmd}] usage:`, `  ${usage}`, '', 'see also:', '  hstack self --help'].join('\n'),
      });
      return;
    }
  }

  if (wantsHelpFlag || cmd === 'help') {
    printResult({
      json,
      data: { commands: ['status', 'use-cli'], flags: ['--json'] },
      text: [
        banner('self', { subtitle: 'Installed runtime status and local CLI selection.' }),
        '',
        sectionTitle('usage:'),
        `  ${cyan('hstack self')} status [--json]`,
        `  ${cyan('hstack self')} use-cli default|main|dev|/abs/path/to/apps/stack [--json]`,
        '',
      ].join('\n'),
    });
    return;
  }

  if (cmd === 'status') {
    await cmdStatus({ rootDir, argv });
    return;
  }
  if (cmd === 'use-cli') {
    await cmdUseCli({ rootDir, argv });
    return;
  }
  if (cmd === '__install-payload') {
    await cmdInternalInstallPayload({ argv });
    return;
  }

  throw new Error(`[self] unknown command: ${cmd}`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[self] failed: ${msg}`);
  process.exit(1);
});
