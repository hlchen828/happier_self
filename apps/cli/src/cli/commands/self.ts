import chalk from 'chalk';
import { configuration } from '@/configuration';
import type { CommandContext } from '@/cli/commandRegistry';
import {
  FIRST_PARTY_COMPONENT_IDS,
  installVersionedPayload,
  resolveInstalledFirstPartyComponentPaths,
  resolveManagedCliReleaseChannelSync,
  type FirstPartyComponentId,
} from '@happier-dev/cli-common/firstPartyRuntime';
import { fail } from '@happier-dev/cli-common/output';
import { getReleaseRingCatalogEntry, normalizePublicReleaseRingId, type PublicReleaseRingId } from '@happier-dev/release-runtime/releaseRings';
import { handleSelfMigrateCommand } from './self/handleSelfMigrateCommand';
import { maybeRunVersionGatedRuntimeMigration } from './self/maybeRunVersionGatedRuntimeMigration';
import { assertWindowsCliUpdateIsOutsideManagedProcessTree, quiesceInstalledCliWindowsPayloadOwners } from '@/cli/runtime/update/quiesceInstalledCliWindowsPayloadOwners';
import { planServiceDaemonsRestartAfterUpdate } from '@/cli/runtime/update/restartServiceDaemonAfterUpdate';

function usage(): string {
  return `${chalk.bold('happier self')} - Local runtime migration\n\nUsage:\n  happier self migrate [--yes] [--json]`;
}

function resolveSelfReleaseChannel(params: Readonly<{ args: readonly string[]; rawArgv?: readonly string[] }>) {
  return resolveManagedCliReleaseChannelSync({ args: params.args, argv: params.rawArgv ?? process.argv, invokedPath: process.argv[1] ?? '', processEnv: process.env });
}

function resolveInternalInstallPayloadArgValue(argv: string[], flagName: string): string {
  const positionalIndex = argv.indexOf(flagName);
  if (positionalIndex >= 0) {
    return String(argv[positionalIndex + 1] ?? '').trim();
  }
  const equalsArg = argv.find((arg) => arg.startsWith(`${flagName}=`));
  return String(equalsArg?.slice(flagName.length + 1) ?? '').trim();
}

function parseFirstPartyComponentId(value: string): FirstPartyComponentId {
  if ((FIRST_PARTY_COMPONENT_IDS as readonly string[]).includes(value)) {
    return value as FirstPartyComponentId;
  }
  throw new Error(`Unknown first-party component: ${value}`);
}

function shouldSkipInstallPayloadMigration(processEnv: NodeJS.ProcessEnv): boolean {
  return processEnv.HAPPIER_CLI_SKIP_INSTALL_PAYLOAD_MIGRATION === '1';
}

async function withInstalledCliMigrationRuntime<T>(params: Readonly<{
  channel: PublicReleaseRingId;
  run: () => Promise<T>;
}>): Promise<T> {
  const installedCliPaths = resolveInstalledFirstPartyComponentPaths({
    componentId: 'happier-cli',
    channel: params.channel,
    processEnv: process.env,
  });
  const scopedEnvUpdates = {
    HAPPIER_DAEMON_SERVICE_CHANNEL: params.channel,
    HAPPIER_PUBLIC_RELEASE_CHANNEL: getReleaseRingCatalogEntry(params.channel).publicLabel,
    HAPPIER_DAEMON_SERVICE_NODE_PATH: installedCliPaths.binaryPath,
    HAPPIER_DAEMON_SERVICE_ENTRY_PATH: '',
  } as const;
  const previousEnv = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(scopedEnvUpdates)) {
    previousEnv.set(key, process.env[key]);
    process.env[key] = value;
  }

  try {
    return await params.run();
  } finally {
    for (const [key, previousValue] of previousEnv.entries()) {
      if (previousValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousValue;
      }
    }
  }
}

async function cmdInternalInstallPayload(argv: string[], rawArgv: readonly string[] = process.argv): Promise<void> {
  const componentId = parseFirstPartyComponentId(resolveInternalInstallPayloadArgValue(argv, '--component'));
  const payloadRoot = resolveInternalInstallPayloadArgValue(argv, '--payload-root');
  const versionId = resolveInternalInstallPayloadArgValue(argv, '--version');
  const channel = normalizePublicReleaseRingId(resolveInternalInstallPayloadArgValue(argv, '--channel'))
    || resolveSelfReleaseChannel({ args: argv, rawArgv }).ringId;

  if (!payloadRoot) {
    throw new Error('--payload-root is required');
  }
  if (!versionId) {
    throw new Error('--version is required');
  }

  if (componentId === 'happier-cli') {
    await assertWindowsCliUpdateIsOutsideManagedProcessTree();
  }

  // On Windows promotion stops every daemon of the payload (every relay's); the service daemons
  // observed running here come back afterwards after local payload installation.
  const windowsServiceRestart = componentId === 'happier-cli' && process.platform === 'win32'
    ? await planServiceDaemonsRestartAfterUpdate({ channel, processEnv: process.env })
    : null;
  if (componentId === 'happier-cli') {
    await quiesceInstalledCliWindowsPayloadOwners({
      channel,
      processEnv: process.env,
    });
  }

  const promotion = await installVersionedPayload({
    componentId,
    channel,
    payloadRoot,
    payloadRootAlreadyFiltered: true,
    processEnv: process.env,
    versionId,
    // External deployment selects a supplied local payload; no release lookup or download occurs.
    selectAsDefaultReleaseChannel: true,
  });

  if (windowsServiceRestart?.restart && promotion.currentVersionId) {
    // The installer continues either way (it installs the default service next); a daemon that did
    // not come back is named rather than failing the promotion.
    await windowsServiceRestart.restart({ expectedVersion: promotion.currentVersionId, phase: 'activated' })
      .catch((error: unknown) => {
        console.error(chalk.yellow(`Background services stopped for the update did not all come back: ${error instanceof Error ? error.message : String(error)}`));
      });
  }

  if (componentId === 'happier-cli' && !shouldSkipInstallPayloadMigration(process.env)) {
    await withInstalledCliMigrationRuntime({
      channel,
      run: async () => await maybeRunVersionGatedRuntimeMigration({
        fromVersion: promotion.previousVersionId,
        toVersion: promotion.currentVersionId,
        hadLegacyCurrentInstallWithoutVersionMarkers: promotion.hadLegacyCurrentInstallWithoutVersionMarkers,
        argv: ['repair'],
        commandPath: 'happier doctor',
        // Install-payload promotion is spawned by installer scripts with no
        // controlling TTY — migration must run headlessly here.
        forceNonInteractive: true,
      }),
    });
    return;
  }
}

export async function handleSelfCliCommand(context: CommandContext): Promise<void> {
  try {
    const argv = context.args.slice(1);
    const sub = argv[0] ?? 'help';
    if (sub === 'help' || argv.includes('--help') || argv.includes('-h')) {
      console.log(usage());
      return;
    }
    if (sub === 'migrate') {
      await handleSelfMigrateCommand(argv.slice(1));
      return;
    }
    if (sub === '__install-payload') {
      await cmdInternalInstallPayload(argv.slice(1), context.rawArgv);
      return;
    }
    console.error(fail(`Unknown self subcommand: ${sub}`));
    console.log(usage());
    process.exit(1);
  } catch (error) {
    console.error(fail(error instanceof Error ? error.message : 'Unknown error'));
    if (process.env.DEBUG) {
      console.error(error);
    }
    process.exit(1);
  }
}
