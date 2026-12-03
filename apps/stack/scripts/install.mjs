import './utils/env/env.mjs';
import { parseArgs } from './utils/cli/args.mjs';
import { pathExists } from './utils/fs/fs.mjs';
import { run } from './utils/proc/proc.mjs';
import { commandExists } from './utils/proc/commands.mjs';
import { getComponentDir, getComponentRepoDir, getRootDir, isHappyMonorepoRoot } from './utils/paths/paths.mjs';
import { getServerComponentName } from './utils/server/server.mjs';
import { ensureCliBuilt, ensureDepsInstalled, ensureHappyCliLocalNpmLinked } from './utils/proc/pm.mjs';
import { join } from 'node:path';
import { installService, uninstallService } from './service.mjs';
import { printResult, wantsHelp, wantsJson } from './utils/cli/cli.mjs';
import { isTty, promptSelect, withRl } from './utils/cli/wizard.mjs';
import { isSandboxed, sandboxAllowsGlobalSideEffects } from './utils/env/sandbox.mjs';
import { bold, cyan, dim, green } from './utils/ui/ansi.mjs';
import { getVerbosityLevel } from './utils/cli/verbosity.mjs';
import { createStepPrinter } from '@happier-dev/cli-common/output';

/**
 * Install/setup the local stack:
 * - consume an already existing authorized custom Happier monorepo (no acquisition or Git replacement)
 * - install dependencies where needed (yarn)
 * - build happier-cli (optional) and install `happier`/`hstack` shims under `<homeDir>/bin`
 * - build the web UI bundle (so `run` can serve it)
 * - optional macOS autostart (LaunchAgent)
 */

async function ensureComponentPresent({ dir, label }) {
  if (await pathExists(dir)) return;
  throw new Error(`[bootstrap] Missing ${label} source at ${dir}. Manually prepare authorized custom source outside Happier and select its existing local checkout. Built-in product acquisition is disabled.`);
}

async function interactiveWizard({ rootDir, defaults }) {
  return await withRl(async (rl) => {
    const serverMode = await promptSelect(rl, {
      title: `${bold('Server flavor')}\n${dim('Pick the backend this stack should run. You can switch later with `hstack srv use ...`.')}`,
      options: [
        { label: `${cyan('happier-server-light')} only (${green('recommended')})`, value: 'happier-server-light' },
        { label: `${cyan('happier-server')} only — full server (Docker-managed infra)`, value: 'happier-server' },
      ],
      defaultIndex: defaults.serverComponentName === 'happier-server' ? 1 : 0,
    });

    const supportsAutostart = process.platform === 'darwin' || process.platform === 'linux';
    const enableAutostart = supportsAutostart
      ? await promptSelect(rl, {
          title: isSandboxed()
            ? `${bold('Autostart')}\n${dim('Sandbox mode: this is global OS state; normally disabled in sandbox.')}`
            : `${bold('Autostart')}\n${dim('Start Happier automatically at login?')}\n${dim(
                process.platform === 'darwin' ? 'macOS: launchd LaunchAgent' : 'Linux: systemd --user service'
              )}`,
          options: [
            { label: 'yes', value: true },
            { label: 'no (default)', value: false },
          ],
          defaultIndex: defaults.enableAutostart ? 0 : 1,
        })
      : false;

    const buildTauri = await promptSelect(rl, {
      title: `${bold('Desktop app (optional)')}\n${dim('Build the Tauri desktop app as part of setup? (slow; requires extra toolchain)')}`,
      options: [
        { label: `yes ${dim('(slow)')} — build desktop app`, value: true },
        { label: 'no (default)', value: false },
      ],
      defaultIndex: defaults.buildTauri ? 0 : 1,
    });

    return {
      serverComponentName: serverMode,
      enableAutostart,
      buildTauri,
    };
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const { flags, kv } = parseArgs(argv);
  const json = wantsJson(argv, { flags });
  if (wantsHelp(argv, { flags })) {
    printResult({
      json,
      data: {
        flags: [
          '--autostart',
          '--no-autostart',
          '--server=...',
          '--no-ui-build',
          '--no-ui-deps',
          '--no-cli-deps',
          '--no-cli-build',
        ],
        json: true,
      },
      text: [
        '[bootstrap] usage:',
        '  hstack bootstrap [--server=happier-server|happier-server-light|both] [--json]',
        '  hstack bootstrap --interactive',
        '  Requires an existing authorized custom checkout; built-in clone/download and automatic branch replacement are disabled.',
      ].join('\n'),
    });
    return;
  }
  const rootDir = getRootDir(import.meta.url);

  const interactive = flags.has('--interactive') && isTty();
  const allowGlobal = sandboxAllowsGlobalSideEffects();
  const sandboxed = isSandboxed();
  const verbosity = getVerbosityLevel(process.env);
  const quietUi = interactive && !json && verbosity === 0;
  const steps = createStepPrinter({ enabled: quietUi });

  async function runMaybeVerbose({ label, cmd, args, cwd }) {
    if (!quietUi) {
      await run(cmd, args, { cwd });
      return;
    }
    steps.start(label);
    try {
      await run(cmd, args, { cwd, stdio: 'ignore' });
      steps.stop('✓', label);
    } catch (e) {
      steps.stop('x', label);
      // eslint-disable-next-line no-console
      console.error(`[bootstrap] ${label} failed. Re-running with full logs...`);
      await run(cmd, args, { cwd, stdio: 'inherit' });
      throw e;
    }
  }

  async function ensureDepsInstalledMaybeVerbose(dir, label) {
    if (!quietUi) {
      await ensureDepsInstalled(dir, label, { quiet: false, env: process.env });
      return;
    }
    steps.start(`install deps: ${label}`);
    try {
      await ensureDepsInstalled(dir, label, { quiet: true, env: process.env });
      steps.stop('✓', `install deps: ${label}`);
    } catch (e) {
      steps.stop('x', `install deps: ${label}`);
      // eslint-disable-next-line no-console
      console.error(`[bootstrap] dependency install failed for ${label}. Re-running with full logs...`);
      await ensureDepsInstalled(dir, label, { quiet: false, env: process.env });
      throw e;
    }
  }

  async function ensureCliBuiltMaybeVerbose(cliDir, { buildCli }) {
    if (!quietUi) {
      await ensureCliBuilt(cliDir, { buildCli, quiet: false, env: process.env });
      return;
    }
    steps.start('build happier-cli');
    try {
      await ensureCliBuilt(cliDir, { buildCli, quiet: true, env: process.env });
      steps.stop('✓', 'build happier-cli');
    } catch (e) {
      steps.stop('x', 'build happier-cli');
      // eslint-disable-next-line no-console
      console.error('[bootstrap] happier-cli build failed. Re-running with full logs...');
      await ensureCliBuilt(cliDir, { buildCli: true, quiet: false, env: process.env });
      throw e;
    }
  }

  const defaults = {
    serverComponentName: getServerComponentName({ kv }),
    enableAutostart: (!sandboxed || allowGlobal) && (flags.has('--autostart') || (process.env.HAPPIER_STACK_AUTOSTART ?? '0') === '1'),
    buildTauri: flags.has('--tauri') && !flags.has('--no-tauri'),
  };
  const wizard = interactive ? await interactiveWizard({ rootDir, defaults }) : null;

  const enableAutostartRaw = wizard?.enableAutostart ?? (flags.has('--autostart') || (process.env.HAPPIER_STACK_AUTOSTART ?? '0') === '1');
  const enableAutostart = sandboxed && !allowGlobal ? false : enableAutostartRaw;
  const disableAutostart = flags.has('--no-autostart');

  const serverComponentName = (wizard?.serverComponentName ?? getServerComponentName({ kv })).trim();
  // Repo roots (clone locations)
  //
  // Happier-only: everything lives in a single monorepo checkout.
  const uiRepoDir = getComponentRepoDir(rootDir, 'happier-ui');

  await ensureComponentPresent({ dir: uiRepoDir, label: 'UI/Relay/CLI' });

  // Package dirs (where we run installs/builds). Resolve within the existing custom checkout.
  const uiDir = getComponentDir(rootDir, 'happier-ui');
  const cliDir = getComponentDir(rootDir, 'happier-cli');
  const serverFullDir = getComponentDir(rootDir, 'happier-server');
  const cliRepoDir = uiRepoDir;
  const serverFullRepoDir = uiRepoDir;

  if (!isHappyMonorepoRoot(uiRepoDir)) {
    throw new Error(
      `[bootstrap] expected a Happier monorepo checkout at ${uiRepoDir}, but it does not look like a supported layout.\n` +
        `Manually prepare authorized custom source containing apps/ui, apps/cli, apps/server and select that local checkout.`
    );
  }
  if (!(await pathExists(serverFullDir))) {
    throw new Error(`[bootstrap] expected server package at ${serverFullDir} (missing).`);
  }
  if (!(await pathExists(cliDir))) {
    throw new Error(`[bootstrap] expected cli package at ${cliDir} (missing).`);
  }

  const cliDirFinal = cliDir;
  const uiDirFinal = uiDir;

  // Install deps
  const skipUiDeps = flags.has('--no-ui-deps') || (process.env.HAPPIER_STACK_INSTALL_NO_UI_DEPS ?? '').trim() === '1';
  const skipCliDeps = flags.has('--no-cli-deps') || (process.env.HAPPIER_STACK_INSTALL_NO_CLI_DEPS ?? '').trim() === '1';
  if (serverComponentName === 'both' || serverComponentName === 'happier-server-light' || serverComponentName === 'happier-server') {
    await ensureDepsInstalledMaybeVerbose(serverFullDir, 'happier-server');
  }
  if (!skipUiDeps) {
    await ensureDepsInstalledMaybeVerbose(uiDirFinal, 'happier-ui');
  }
  if (!skipCliDeps) {
    await ensureDepsInstalledMaybeVerbose(cliDirFinal, 'happier-cli');
  }

  // CLI build + link
  const skipCliBuild = flags.has('--no-cli-build') || (process.env.HAPPIER_STACK_INSTALL_NO_CLI_BUILD ?? '').trim() === '1';
  if (!skipCliBuild) {
    const buildCli = (process.env.HAPPIER_STACK_CLI_BUILD ?? '1') !== '0';
    const npmLinkCli = (process.env.HAPPIER_STACK_NPM_LINK ?? '1') !== '0';
    await ensureCliBuiltMaybeVerbose(cliDirFinal, { buildCli });
    await ensureHappyCliLocalNpmLinked(rootDir, { npmLinkCli, quiet: quietUi });
  }

  // Build UI (so run works without expo dev server)
  const skipUiBuild = flags.has('--no-ui-build') || (process.env.HAPPIER_STACK_INSTALL_NO_UI_BUILD ?? '').trim() === '1';
  const buildArgs = [join(rootDir, 'scripts', 'build.mjs')];
  // Tauri builds are opt-in (slow + requires additional toolchain).
  const buildTauri = wizard?.buildTauri ?? (flags.has('--tauri') && !flags.has('--no-tauri'));
  if (!skipUiBuild) {
    if (buildTauri) {
      buildArgs.push('--tauri');
    } else if (flags.has('--no-tauri')) {
      buildArgs.push('--no-tauri');
    }
    if (quietUi) {
      await runMaybeVerbose({ label: 'build web UI bundle', cmd: process.execPath, args: buildArgs, cwd: rootDir });
    } else {
      await run(process.execPath, buildArgs, { cwd: rootDir });
    }
  }

  // Optional autostart (macOS launchd / Linux systemd --user)
  if (disableAutostart) {
    await uninstallService();
  } else if (enableAutostart) {
    if (process.platform === 'linux') {
      const hasSystemctl = await commandExists('systemctl');
      if (!hasSystemctl) {
        if (!json) {
          // eslint-disable-next-line no-console
          console.log('[bootstrap] autostart skipped: systemd user services not available (missing systemctl)');
        }
      } else {
        await installService();
      }
    } else {
      await installService();
    }
  }

  printResult({
    json,
    data: {
      ok: true,
      serverComponentName,
      dirs: {
        uiRepoDir,
        uiDir: uiDirFinal,
        cliRepoDir,
        cliDir: cliDirFinal,
        serverFullRepoDir,
        serverFullDir,
      },
      cloned: false,
      autostart: enableAutostart ? 'enabled' : sandboxed && enableAutostartRaw && !allowGlobal ? 'skipped (sandbox)' : disableAutostart ? 'disabled' : 'unchanged',
      interactive: Boolean(wizard),
    },
    text: '[local] setup complete',
  });
}

main().catch((err) => {
  console.error('[local] install failed:', err);
  process.exit(1);
});
