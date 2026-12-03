import { existsSync } from 'node:fs';

import { systemTasks } from '@happier-dev/cli-common';
import { compareVersions, normalizeSemverBase } from '@happier-dev/cli-common/update';
import { type PublicReleaseRingId } from '@happier-dev/release-runtime/releaseRings';
import {
  describeHappierCliOrigin,
  HappierUpdatesDisabledError,
  readDefaultManagedReleaseChannelSync,
  readHappierCliChoiceSync,
  resolveHappierCliSearchPath,
  type FirstPartyAcquisitionOptions,
  type HappierCliChoice,
  type ManagedCliUpdateRestart,
} from '@happier-dev/cli-common/firstPartyRuntime';
import type { SetupCliChoicePromptPayload } from '@happier-dev/protocol';

import {
  ensureLocalFirstPartyComponentCommand,
  resolveExplicitOrInstalledLocalFirstPartyCommand,
  resolveForeignLocalHappierCli,
  resolveInstalledLocalFirstPartyCommand,
  resolveTerminalLocalHappierCli,
  type LocalFirstPartyCommandAcquisitionDeps,
  type ResolvedLocalFirstPartyCommand,
} from './localFirstPartyCommand.js';
import { CommandTimeoutError, parseFirstJsonObject, runCommandCapture } from './taskRuntime.js';

const DEFAULT_ENV_VAR_NAMES = [
  'HAPPIER_BOOTSTRAP_CLI_PATH',
  'HAPPIER_BOOTSTRAP_HAPPIER_PATH',
] as const;

/**
 * The oldest Happier CLI release desktop setup can drive. Raise it only when setup starts
 * depending on a newer command contract, and say which one in the commit.
 *
 * 0.2.13: `auth status --json` reports `accountId`; `auth wait --replace-existing` claims a
 * pairing for a different account without resetting credentials.
 *
 * Compared on the semver base only, so a preview or dev build of the same base satisfies it.
 */
export const SETUP_CLI_VERSION_FLOOR = '0.2.13';
// 0.2.13 also scopes daemon start-up reaping and service install conflicts to one relay, which is
// what lets this computer run one daemon per relay ("connect to this relay too"); the status read
// reports pinned services only for a CLI at the floor.


export type SetupCapableLocalHappierCli = ResolvedLocalFirstPartyCommand & Readonly<{
  version: string;
}>;

/**
 * The channel whose CLI drives this computer for an app of `appRing`.
 *
 * One default-following background service exists per `~/.happier`, and it runs the default
 * channel's CLI (`resolveDaemonServiceInstallRuntimeTarget`). An app of another channel adopts it
 * (plan R10 D2): while the default channel's managed CLI is installed, every command the app runs —
 * status, relay, pairing, service install/start — goes through that CLI, so ownership and version
 * checks compare the running daemon with the CLI its service actually runs and the app never
 * installs a competing service or a second CLI. The same holds when this computer's CLI is (or
 * was) one the user installed — any recorded R12 answer (R13 b): a `happier` follows the default
 * channel (its command name is the default channel's, `resolveManagedCliReleaseChannelSync`), so the
 * service it runs is the default channel's, and "Let Happier manage it" replaces it with that
 * channel's managed CLI — the pure runtime switch the answer consents to — instead of making the
 * app's channel the default and leaving the user's service as another ring's to remove. Only a
 * computer with neither uses the app's own channel (and its first install becomes the default).
 */
export function resolveLocalHappierCliReleaseRing(params: Readonly<{
  appRing: PublicReleaseRingId;
  processEnv: NodeJS.ProcessEnv;
}>): PublicReleaseRingId {
  const defaultRing = readDefaultManagedReleaseChannelSync({ processEnv: params.processEnv });
  if (defaultRing === params.appRing) {
    return params.appRing;
  }
  const installed = resolveInstalledLocalFirstPartyCommand({
    componentId: 'happier-cli',
    processEnv: params.processEnv,
    releaseRing: defaultRing,
  });
  if (installed?.provenance === 'managed') {
    return defaultRing;
  }
  return readHappierCliChoiceSync({ processEnv: params.processEnv }) !== null ? defaultRing : params.appRing;
}

function resolveHappierCliParams(params: FirstPartyAcquisitionOptions & Readonly<{
  releaseRing: PublicReleaseRingId;
  processEnv: NodeJS.ProcessEnv;
}>) {
  return {
    componentId: 'happier-cli' as const,
    releaseRing: resolveLocalHappierCliReleaseRing({ appRing: params.releaseRing, processEnv: params.processEnv }),
    processEnv: params.processEnv,
    envVarNames: DEFAULT_ENV_VAR_NAMES,
    signal: params.signal,
    onProgress: params.onProgress,
  };
}

export type LocalHappierJsonCommandParams = Readonly<{
  args: readonly string[];
  releaseRing: PublicReleaseRingId;
  processEnv?: NodeJS.ProcessEnv;
  allowJsonFailure?: boolean;
  signal?: AbortSignal;
  /**
   * A CLI this caller already resolved through one of the resolvers below. Passing it runs the
   * command against exactly that CLI instead of resolving again, so a caller that issues several
   * commands (or polls one) resolves and version-checks once.
   */
  cli?: ResolvedLocalFirstPartyCommand;
}>;

/**
 * Runs a Happier CLI JSON command. Unless the caller passes a CLI it already resolved, every
 * invocation resolves an existing CLI. A missing CLI fails without acquisition or installation.
 */
export async function runLocalHappierJsonCommand(params: LocalHappierJsonCommandParams): Promise<unknown> {
  params.signal?.throwIfAborted();
  const processEnv = params.processEnv ?? process.env;
  const cli = params.cli ?? await ensureLocalFirstPartyComponentCommand(resolveHappierCliParams({
    releaseRing: params.releaseRing,
    processEnv,
    signal: params.signal,
  }));
  const { command } = cli;
  // Service mutations already own OS-command, ownership-wait and recovery budgets. An outer
  // minute can kill a valid Windows ownership wait (120s plus grace), or interrupt recovery.
  const serviceArgs = params.args[0] === 'daemon' ? params.args.slice(1) : params.args;
  const serviceMutation = serviceArgs[0] === 'service'
    && ['install', 'uninstall', 'start', 'stop', 'restart'].includes(serviceArgs[1] ?? '')
    && !params.args.includes('--dry-run');

  const result = await runCommandCapture({
    command,
    args: params.args,
    env: resolveLocalHappierCliEnv(processEnv),
    ...(serviceMutation ? { timeoutMs: 0 } : {}),
    signal: params.signal,
  }).catch((error: unknown) => {
    params.signal?.throwIfAborted();
    if (error instanceof CommandTimeoutError) {
      throw new systemTasks.SystemTaskExecutionError('cli_command_timeout', error.message);
    }
    const message = error instanceof Error && error.message.trim()
      ? error.message.trim()
      : 'Failed to spawn Happier CLI.';
    throw new systemTasks.SystemTaskExecutionError('cli_spawn_failed', message);
  });

  const parsed = parseFirstJsonObject(result.stdout);
  const reportedFailure = readServiceManagerFailure(parsed);

  if (result.status !== 0) {
    if (params.allowJsonFailure && parsed && typeof parsed === 'object') {
      return parsed;
    }
    if (reportedFailure) {
      throw new systemTasks.SystemTaskExecutionError(reportedFailure.code, reportedFailure.message);
    }
    throw new systemTasks.SystemTaskExecutionError(
      'cli_command_failed',
      result.stderr.trim() || result.stdout.trim() || `Command failed: ${command}`,
    );
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new systemTasks.SystemTaskExecutionError(
      'invalid_cli_response',
      `Command did not return a JSON object: ${params.args.join(' ')}`,
    );
  }

  if (!params.allowJsonFailure && isJsonFailureEnvelope(parsed)) {
    if (reportedFailure) {
      throw new systemTasks.SystemTaskExecutionError(reportedFailure.code, reportedFailure.message);
    }
    const envelope = parsed as {
      error?: { code?: unknown; message?: unknown } | unknown;
      message?: unknown;
    };
    const message = typeof envelope.message === 'string' && envelope.message.trim()
      ? envelope.message.trim()
      : envelope.error && typeof envelope.error === 'object' && envelope.error !== null
          && typeof (envelope.error as { message?: unknown }).message === 'string'
        ? ((envelope.error as { message?: string }).message ?? '').trim()
        : `Command failed: ${params.args.join(' ')}`;
    throw new systemTasks.SystemTaskExecutionError('cli_command_failed', message);
  }

  return parsed;
}

/** Preserve the CLI's explicit manager prerequisite failure, without classifying raw output. */
function readServiceManagerFailure(value: unknown) {
  if (!isJsonFailureEnvelope(value)) return null;
  const envelope = value as { error?: unknown; message?: unknown };
  const error = envelope.error;
  const detail = typeof error === 'object' && error !== null
    ? error as { code?: unknown; message?: unknown }
    : null;
  const code = typeof error === 'string' ? error : detail?.code;
  if (code !== 'service_manager_unavailable') return null;
  const message = typeof envelope.message === 'string' ? envelope.message : detail?.message;
  return {
    code,
    message: typeof message === 'string' && message.trim()
      ? message.trim()
      : 'The background service manager is not available on this computer.',
  };
}

/**
 * The environment every Happier CLI command runs with: the caller's, with PATH set to the one a
 * `happier` is looked up in (`resolveHappierCliSearchPath`). On macOS a Dock-launched app has
 * launchd's PATH, so a CLI found through the wider macOS list — an npm `happier` whose
 * `#!/usr/bin/env node` needs Homebrew's `node` — would otherwise fail to start (R12).
 */
function resolveLocalHappierCliEnv(processEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Elsewhere the search path is the process PATH itself (and Windows spells the key `Path`), so
  // the environment is passed through untouched.
  return process.platform === 'darwin' ? { ...processEnv, PATH: resolveHappierCliSearchPath(processEnv) } : processEnv;
}

async function readLocalHappierCliVersion(params: Readonly<{
  command: string;
  processEnv: NodeJS.ProcessEnv;
}>): Promise<string> {
  const result = await runCommandCapture({
    command: params.command,
    args: ['--version'],
    env: resolveLocalHappierCliEnv(params.processEnv),
  }).catch((error: unknown) => {
    const message = error instanceof Error && error.message.trim()
      ? error.message.trim()
      : 'Failed to spawn Happier CLI.';
    throw new systemTasks.SystemTaskExecutionError('cli_spawn_failed', message);
  });
  const version = result.stdout.trim().split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  if (result.status !== 0 || !normalizeSemverBase(version)) {
    throw new systemTasks.SystemTaskExecutionError(
      'cli_version_unavailable',
      `Could not read the Happier CLI version from ${params.command}: ${result.stderr.trim() || result.stdout.trim() || 'no output'}`,
    );
  }
  return version;
}

/** Whether `version` (base only; an unreadable one never does) is a CLI desktop setup can drive. */
export function meetsSetupVersionFloor(version: string): boolean {
  const base = normalizeSemverBase(version);
  return base !== null && compareVersions(base, SETUP_CLI_VERSION_FLOOR) >= 0;
}

export type LocalHappierCliResolutionOverrides = Partial<LocalFirstPartyCommandAcquisitionDeps & {
  readVersion: typeof readLocalHappierCliVersion;
}>;

/**
 * The Happier CLI already on this computer for a ring, with its version — never acquiring one.
 * `null` when none is installed (or it cannot report a version): for a caller whose question is
 * about what this computer already has, where downloading a CLI would answer nothing (R10-1).
 */
export async function resolveInstalledLocalHappierCli(
  params: Readonly<{ releaseRing: PublicReleaseRingId; processEnv?: NodeJS.ProcessEnv; signal?: AbortSignal }>,
  overrides: LocalHappierCliResolutionOverrides = {},
): Promise<SetupCapableLocalHappierCli | null> {
  const processEnv = params.processEnv ?? process.env;
  const resolved = resolveExplicitOrInstalledLocalFirstPartyCommand(resolveHappierCliParams({ ...params, processEnv }));
  if (!resolved) {
    return null;
  }
  const version = await (overrides.readVersion ?? readLocalHappierCliVersion)({ command: resolved.command, processEnv }).catch(() => null);
  params.signal?.throwIfAborted();
  return version ? { ...resolved, version } : null;
}

/**
 * Resolve an already installed Happier CLI for a ring, and report which
 * version answered. This is the one place a CLI and its version are established together, so any
 * task that states which CLI served it says so from the CLI's own `--version` output rather than
 * from a second reader.
 */
export async function resolveVersionedLocalHappierCli(
  params: FirstPartyAcquisitionOptions & Readonly<{
    releaseRing: PublicReleaseRingId;
    processEnv?: NodeJS.ProcessEnv;
    assertAcceptableVersion?: (versionId: string) => void;
  }>,
  overrides: LocalHappierCliResolutionOverrides = {},
): Promise<SetupCapableLocalHappierCli> {
  const processEnv = params.processEnv ?? process.env;
  const cliParams = resolveHappierCliParams({ ...params, processEnv });
  const readVersion = overrides.readVersion ?? readLocalHappierCliVersion;
  const resolved = await ensureLocalFirstPartyComponentCommand({ ...cliParams, assertAcceptableVersion: params.assertAcceptableVersion }, overrides);
  params.signal?.throwIfAborted();
  params.onProgress?.({ phase: 'checkingCli' });
  return { ...resolved, version: await readVersion({ command: resolved.command, processEnv }) };
}

/**
 * Resolve a Happier CLI that desktop setup may drive: report its provenance (R13) and enforce
 * the setup version floor. Missing or too-old CLIs require authorized external custom deployment.
 */
export async function ensureSetupCapableLocalHappierCli(
  params: FirstPartyAcquisitionOptions & Readonly<{
    releaseRing: PublicReleaseRingId;
    processEnv?: NodeJS.ProcessEnv;
  }>,
  overrides: LocalHappierCliResolutionOverrides = {},
): Promise<SetupCapableLocalHappierCli> {
  const processEnv = params.processEnv ?? process.env;
  const cliParams = resolveHappierCliParams({ ...params, processEnv });
  const assertAcceptableVersion = (versionId: string) => {
    if (!meetsSetupVersionFloor(versionId)) {
      throw belowSetupFloorError({ releaseRing: cliParams.releaseRing, appRing: params.releaseRing, version: versionId });
    }
  };

  const choice = readHappierCliChoiceSync({ processEnv });
  const keptCommand = choice?.mode === 'own' ? choice.command : null;
  const resolved = await resolveVersionedLocalHappierCli({ ...params, assertAcceptableVersion }, overrides).catch((error: unknown) => {
    // A kept CLI that cannot even report its version cannot drive setup either; it stays the
    // person's to update, so it ends in the same named failure as one below the floor.
    const unresolved = resolveExplicitOrInstalledLocalFirstPartyCommand(cliParams);
    if (keptCommand && unresolved?.command === keptCommand && isCliStartFailure(error)) {
      throw ownCliCannotServeSetupError(keptCommand, null);
    }
    throw error;
  });
  const { version } = resolved;
  if (meetsSetupVersionFloor(version)) {
    return resolved;
  }

  if (keptCommand === resolved.command) {
    // R12 "Keep my own": this CLI is the user's to update, where it came from — never replaced here.
    throw ownCliCannotServeSetupError(resolved.command, version);
  }

  if (resolved.provenance === 'override') {
    throw new systemTasks.SystemTaskExecutionError(
      'cli_override_below_setup_floor',
      `The Happier CLI override at ${resolved.command} is version ${version}, but desktop setup needs ${SETUP_CLI_VERSION_FLOOR} or newer. Deploy an authorized custom CLI externally at that path.`,
    );
  }

  throw belowSetupFloorError({ releaseRing: cliParams.releaseRing, appRing: params.releaseRing, version });
}

/** An externally installed `happier`, with origin/removal facts but no update action. */
export type LocalOtherHappierCli = Readonly<{
  command: string;
  origin: SetupCliChoicePromptPayload['origin'];
  removalCommand: string | null;
  updateCommand: string | null;
}>;

/**
 * R12 — this computer's CLI choice as the app shows it: `mode` is the recorded answer (`null`:
 * nobody was asked), and `otherCli` the CLI that is not the managed one — the kept CLI after "Keep
 * my own", otherwise a `happier` still on the search path (the old copy after "Let Happier manage
 * it"). A kept CLI that disappeared stays the answer (R13 b); a `happier` installed since elsewhere
 * is then the one there is to choose, and with none the kept path is still named. No process is
 * spawned.
 */
export type LocalHappierCliChoiceFacts = Readonly<{
  mode: HappierCliChoice['mode'] | null;
  otherCli: LocalOtherHappierCli | null;
}>;

export function readLocalHappierCliChoiceFacts(processEnv: NodeJS.ProcessEnv = process.env): LocalHappierCliChoiceFacts {
  const choice = readHappierCliChoiceSync({ processEnv });
  const keptCommand = choice?.mode === 'own' ? choice.command : null;
  const command = keptCommand && existsSync(keptCommand)
    ? keptCommand
    : resolveForeignLocalHappierCli(processEnv) ?? keptCommand;
  if (!command) {
    return { mode: choice?.mode ?? null, otherCli: null };
  }
  const origin = describeHappierCliOrigin(command);
  return {
    mode: choice?.mode ?? null,
    otherCli: { command, origin: origin.kind, removalCommand: origin.removalCommand, updateCommand: null },
  };
}

export type LocalHappierCliChoiceInspection = Readonly<{
  /** What this computer recorded, including a kept CLI that has since disappeared. */
  choice: HappierCliChoice | null;
  /** The one question to ask before setup writes anything, or `null` when there is none. */
  question: SetupCliChoicePromptPayload | null;
}>;

/**
 * Read-only explicit choice among existing usable commands. The managed payload must already be
 * installed externally; missing or below-floor commands never produce acquisition/upgrade prompts.
 * Persisted kept-own choices and developer overrides remain authoritative during normal setup.
 */
export async function inspectLocalHappierCliChoice(
  params: Readonly<{ processEnv?: NodeJS.ProcessEnv; reconsider?: boolean }>,
  overrides: Readonly<{ readVersion?: typeof readLocalHappierCliVersion }> = {},
): Promise<LocalHappierCliChoiceInspection> {
  const processEnv = params.processEnv ?? process.env;
  const readVersion = overrides.readVersion ?? readLocalHappierCliVersion;
  const choice = readHappierCliChoiceSync({ processEnv });
  if (DEFAULT_ENV_VAR_NAMES.some((name) => String(processEnv[name] ?? '').trim())) {
    return { choice, question: null };
  }

  // No automatic acquisition/upgrade question. Explicit choice changes may select only existing,
  // usable commands, including a fixed managed payload deployed externally.
  const installed = resolveInstalledLocalFirstPartyCommand({
    componentId: 'happier-cli', processEnv,
    releaseRing: readDefaultManagedReleaseChannelSync({ processEnv }),
  });
  const other = readLocalHappierCliChoiceFacts(processEnv).otherCli;
  if (!params.reconsider || installed?.provenance !== 'managed' || !other) {
    return { choice, question: null };
  }
  const terminal = resolveTerminalLocalHappierCli(processEnv);
  // Keeping `other` makes the terminal run it only when what answers first is `other` itself or a
  // managed CLI Desktop exposed (and "Keep my own" takes back). The installer's link keeps answering.
  const keepBlockedBy = terminal?.managed && !terminal.desktopExposed ? terminal.command : null;
  const missing = !existsSync(other.command);
  const version = missing ? null : await readVersion({ command: other.command, processEnv }).catch(() => null);
  // A CLI that cannot report its version cannot drive setup either.
  const belowSetupFloor = version === null || !meetsSetupVersionFloor(version);
  if (missing || belowSetupFloor) {
    return { choice, question: null };
  }
  return { choice, question: { ...other, version, belowSetupFloor, missing, keepBlockedBy } };
}

function isCliStartFailure(error: unknown): boolean {
  return error instanceof systemTasks.SystemTaskExecutionError
    && (error.code === 'cli_version_unavailable' || error.code === 'cli_spawn_failed');
}

/** Preserve the kept-own setup floor without suggesting a built-in or official update. */
function ownCliCannotServeSetupError(command: string, version: string | null): systemTasks.SystemTaskExecutionError {
  const found = version
    ? `Your Happier CLI at ${command} is version ${version}, but desktop setup needs ${SETUP_CLI_VERSION_FLOOR} or newer.`
    : `Your Happier CLI at ${command} did not report a version, so desktop setup cannot use it (it needs ${SETUP_CLI_VERSION_FLOOR} or newer).`;
  return new systemTasks.SystemTaskExecutionError(
    'cli_own_below_setup_floor',
    `${found} Deploy an authorized custom CLI externally at that path.`,
  );
}

/**
 * Preserve the released `cli_choice_required` failure for an unserved external/kept-own CLI.
 * Setup does not acquire its replacement; remediation requires external custom deployment.
 * Other failures, cancellation and developer overrides keep their original error contracts.
 */
export function describeUnservedCliChoiceFailure(
  error: unknown,
  params: Readonly<{ releaseRing: PublicReleaseRingId; processEnv?: NodeJS.ProcessEnv }>,
): systemTasks.SystemTaskExecutionError | null {
  const processEnv = params.processEnv ?? process.env;
  if (!(error instanceof systemTasks.SystemTaskExecutionError) || error.code === 'cancelled') {
    return null;
  }
  if (error.code === 'cli_choice_required') {
    // Already named — the resolver's answer for a kept CLI that disappeared (R13 b).
    return error;
  }
  if (DEFAULT_ENV_VAR_NAMES.some((name) => String(processEnv[name] ?? '').trim())) {
    return null;
  }
  const facts = readLocalHappierCliChoiceFacts(processEnv);
  const other = facts.mode === 'managed' ? null : facts.otherCli;
  const answering = resolveExplicitOrInstalledLocalFirstPartyCommand(resolveHappierCliParams({ releaseRing: params.releaseRing, processEnv }));
  if (!other || answering?.command !== other.command) {
    return null;
  }
  return new systemTasks.SystemTaskExecutionError(
    'cli_choice_required',
    `The Happier CLI at ${other.command} could not answer (${error.code}): ${error.message}`,
  );
}

/** Legacy update entry point: refuse before resolution, callbacks or any update effects. */
export async function updateManagedLocalHappierCli(
  _params: FirstPartyAcquisitionOptions & Readonly<{
    releaseRing: PublicReleaseRingId;
    processEnv?: NodeJS.ProcessEnv;
    /** The proven restart of the service daemon for this CLI, or `null` when its daemon is not running. */
    planRestart: (current: SetupCapableLocalHappierCli) => Promise<ManagedCliUpdateRestart | null>;
    assertAcceptableVersion?: (versionId: string) => void;
  }>,
  _overrides: LocalHappierCliResolutionOverrides = {},
): Promise<Readonly<{ previousVersion: string; cli: SetupCapableLocalHappierCli; restarted: boolean }>> {
  const error = new HappierUpdatesDisabledError();
  throw new systemTasks.SystemTaskExecutionError(error.code, error.message);
}

/** Preserve the setup floor without offering a built-in upgrade or official installer. */
function belowSetupFloorError(params: Readonly<{
  releaseRing: PublicReleaseRingId;
  appRing: PublicReleaseRingId;
  version: string;
}>): systemTasks.SystemTaskExecutionError {
  return new systemTasks.SystemTaskExecutionError(
    params.releaseRing !== params.appRing ? 'cli_default_channel_below_setup_floor' : 'cli_below_setup_floor',
    `The installed Happier CLI on the ${params.releaseRing} ring is ${params.version}, but desktop setup needs ${SETUP_CLI_VERSION_FLOOR} or newer. Deploy an authorized custom CLI externally while preserving this computer's existing installation and identity.`,
  );
}

function isJsonFailureEnvelope(value: unknown): value is Readonly<{ ok: false }> {
  return Boolean(
    value
      && typeof value === 'object'
      && 'ok' in value
      && (value as { ok?: unknown }).ok === false,
  );
}
