import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeHappierCliChoice } from '@happier-dev/cli-common/firstPartyRuntime';
import { SystemTaskExecutionError } from '@happier-dev/cli-common/systemTasks';

const { runCommandCaptureMock } = vi.hoisted(() => ({ runCommandCaptureMock: vi.fn() }));
// OS child-process execution only; resolution, install ownership and choices stay real.
vi.mock('./taskRuntime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./taskRuntime.js')>();
  return { ...actual, runCommandCapture: runCommandCaptureMock };
});

import {
  describeUnservedCliChoiceFailure, ensureSetupCapableLocalHappierCli,
  inspectLocalHappierCliChoice, readLocalHappierCliChoiceFacts, runLocalHappierJsonCommand,
} from './happierCli.js';
import { installManagedCliFixture } from './localHappierCliFixture.js';

afterEach(() => vi.clearAllMocks());

describe('runLocalHappierJsonCommand', () => {
  it('treats a signal-terminated happier process as a failed command', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'hsetup-cli-signal-'));
    const cliPath = join(rootDir, 'fake-happier');

    try {
      writeFileSync(cliPath, '#!/usr/bin/env node\nprocess.kill(process.pid, "SIGTERM");\n', 'utf8');
      chmodSync(cliPath, 0o755);
      runCommandCaptureMock.mockResolvedValue({
        status: 1,
        stdout: '',
        stderr: '',
      });

      await expect(runLocalHappierJsonCommand({
        releaseRing: 'stable',
        args: ['auth', 'status', '--json'],
        processEnv: {
          ...process.env,
          HAPPIER_BOOTSTRAP_CLI_PATH: cliPath,
        },
      })).rejects.toMatchObject({
        code: 'cli_command_failed',
      });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    { cliCode: 'not_installed', expectedCode: 'cli_command_failed', status: 0 },
    { cliCode: 'service_manager_unavailable', expectedCode: 'service_manager_unavailable', status: 0 },
    { cliCode: 'service_manager_unavailable', expectedCode: 'service_manager_unavailable', status: 1 },
  ])('reports $cliCode from a failed CLI command (exit $status)', async ({ cliCode, expectedCode, status }) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'hsetup-cli-json-failure-'));
    const cliPath = join(rootDir, 'fake-happier');

    try {
      writeFileSync(
        cliPath,
        '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: false, error: { code: "not_installed" }, message: "service missing" }) + "\\n");\n',
        'utf8',
      );
      chmodSync(cliPath, 0o755);
      runCommandCaptureMock.mockResolvedValue({
        status,
        stdout: `${JSON.stringify({ ok: false, error: cliCode === 'service_manager_unavailable' ? cliCode : { code: cliCode }, message: 'service missing' })}\n`,
        stderr: '',
      });

      await expect(runLocalHappierJsonCommand({
        releaseRing: 'stable',
        args: ['daemon', 'service', 'start', '--json'],
        processEnv: {
          ...process.env,
          HAPPIER_BOOTSTRAP_CLI_PATH: cliPath,
        },
      })).rejects.toMatchObject({
        code: expectedCode,
        message: 'service missing',
      });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('returns ok:false json envelopes when allowJsonFailure is set even if the CLI exits non-zero', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'hsetup-cli-json-exit-1-'));
    const cliPath = join(rootDir, 'fake-happier');

    try {
      writeFileSync(
        cliPath,
        '#!/usr/bin/env node\nprocess.exitCode = 1;\nprocess.stdout.write(JSON.stringify({ ok: false, kind: "auth_status", error: { code: "not_authenticated" } }) + "\\n");\n',
        'utf8',
      );
      chmodSync(cliPath, 0o755);
      runCommandCaptureMock.mockResolvedValue({
        status: 1,
        stdout: '{"ok":false,"kind":"auth_status","error":{"code":"not_authenticated"}}\n',
        stderr: '',
      });

      await expect(runLocalHappierJsonCommand({
        releaseRing: 'stable',
        args: ['auth', 'status', '--json'],
        allowJsonFailure: true,
        processEnv: {
          ...process.env,
          HAPPIER_BOOTSTRAP_CLI_PATH: cliPath,
        },
      })).resolves.toMatchObject({
        ok: false,
        kind: 'auth_status',
        error: {
          code: 'not_authenticated',
        },
      });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('the environment a Happier CLI runs with (R12, macOS)', () => {
  it('on macOS runs the CLI with the PATH that found it, so an npm CLI\'s `env node` resolves from a Dock-launched app', async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      runCommandCaptureMock.mockResolvedValue({ status: 0, stdout: '{"ok":true}\n', stderr: '' });
      // What launchd gives an app opened from the Dock or Finder.
      await runLocalHappierJsonCommand({
        releaseRing: 'stable',
        args: ['daemon', 'status', '--json'],
        processEnv: { HOME: '/Users/me', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        cli: { command: '/opt/homebrew/bin/happier', provenance: 'override' },
      });

      const env = runCommandCaptureMock.mock.calls[0]?.[0]?.env as NodeJS.ProcessEnv;
      expect(String(env.PATH).split(':')).toEqual(expect.arrayContaining(['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']));
      expect(String(env.PATH).split(':')[0]).toBe('/usr/bin');
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    }
  });
});

describe('installed command selection and choice authority', () => {
  async function withNpmCli(run: (params: Readonly<{ root: string; command: string; processEnv: NodeJS.ProcessEnv }>) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), 'hsetup-fixed-choice-'));
    const packageRoot = join(root, 'npm-global', 'lib', 'node_modules', '@happier-dev', 'cli');
    mkdirSync(join(packageRoot, 'bin'), { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@happier-dev/cli' }));
    writeFileSync(join(packageRoot, 'bin', 'happier.mjs'), '#!/bin/sh\n');
    chmodSync(join(packageRoot, 'bin', 'happier.mjs'), 0o755);
    const bin = join(root, 'npm-global', 'bin');
    mkdirSync(bin, { recursive: true });
    const command = join(bin, 'happier');
    symlinkSync(join(packageRoot, 'bin', 'happier.mjs'), command);
    try {
      await run({ root, command, processEnv: { HOME: root, HAPPIER_HOME_DIR: join(root, 'home'), HAPPIER_STACK_REPO_DIR: root, PATH: bin } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('does not offer acquisition or upgrade choices for an external CLI or old managed settings without a fixed payload', async () => {
    await withNpmCli(async ({ processEnv }) => {
      const readVersion = vi.fn(async () => '0.2.13');
      expect(await inspectLocalHappierCliChoice({ processEnv }, { readVersion })).toEqual({ choice: null, question: null });
      await writeHappierCliChoice({ choice: { mode: 'managed' }, processEnv });
      expect(await inspectLocalHappierCliChoice({ processEnv, reconsider: true }, { readVersion })).toEqual({ choice: { mode: 'managed' }, question: null });
      expect(readVersion).not.toHaveBeenCalled();
    });
  });

  it('allows explicit selection between already installed commands without upgrade hints', async () => {
    await withNpmCli(async ({ command, processEnv }) => {
      await installManagedCliFixture({ processEnv });
      expect(readLocalHappierCliChoiceFacts(processEnv)).toMatchObject({ otherCli: {
        command, origin: 'npm', removalCommand: 'npm uninstall -g @happier-dev/cli', updateCommand: null,
      } });
      const readVersion = async () => '0.2.23+custom.fixed';
      expect(await inspectLocalHappierCliChoice({ processEnv }, { readVersion })).toEqual({ choice: null, question: null });
      expect(await inspectLocalHappierCliChoice({ processEnv, reconsider: true }, { readVersion })).toMatchObject({
        question: { command, version: '0.2.23+custom.fixed', updateCommand: null, missing: false, belowSetupFloor: false },
      });
      expect(await inspectLocalHappierCliChoice({ processEnv, reconsider: true }, { readVersion: async () => '0.2.5' })).toMatchObject({ question: null });
    });
  });

  it('keeps the selected own CLI authoritative over an installed managed copy, including missing and too-old failures', async () => {
    await withNpmCli(async ({ command, processEnv }) => {
      await installManagedCliFixture({ processEnv });
      await writeHappierCliChoice({ choice: { mode: 'own', command }, processEnv });
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv }, { readVersion: async () => '0.2.13+custom.fixed' }))
        .resolves.toMatchObject({ command, provenance: 'override', version: '0.2.13+custom.fixed' });
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv }, { readVersion: async () => '0.2.5' }))
        .rejects.toMatchObject({ code: 'cli_own_below_setup_floor', message: expect.stringContaining('externally') });
      const unreadable = new SystemTaskExecutionError('cli_version_unavailable', 'no output');
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv }, { readVersion: async () => { throw unreadable; } }))
        .rejects.toMatchObject({ code: 'cli_own_below_setup_floor' });
      rmSync(command);
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'stable', processEnv }))
        .rejects.toMatchObject({ code: 'cli_choice_required' });
      expect(await inspectLocalHappierCliChoice({ processEnv, reconsider: true })).toMatchObject({ choice: { mode: 'own', command }, question: null });
    });
  });

  it('adopts an already installed default-channel CLI but never acquires when it is missing', async () => {
    await withNpmCli(async ({ processEnv }) => {
      const managed = await installManagedCliFixture({ processEnv });
      await writeHappierCliChoice({ choice: { mode: 'managed' }, processEnv });
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'preview', processEnv }, { readVersion: async () => '0.2.13' }))
        .resolves.toMatchObject({ command: managed.command, provenance: 'managed' });
      rmSync(join(String(processEnv.HAPPIER_HOME_DIR), 'cli'), { recursive: true });
      await expect(ensureSetupCapableLocalHappierCli({ releaseRing: 'preview', processEnv }))
        .rejects.toMatchObject({ code: 'happier_updates_disabled' });
    });
  });

  it('preserves own-command read failures and does not reinterpret cancellation or explicit overrides as a choice', async () => {
    await withNpmCli(async ({ command, processEnv }) => {
      const failure = new SystemTaskExecutionError('invalid_cli_response', 'Daemon status response is invalid.');
      expect(describeUnservedCliChoiceFailure(failure, { releaseRing: 'stable', processEnv })).toMatchObject({ code: 'cli_choice_required' });
      await writeHappierCliChoice({ choice: { mode: 'own', command }, processEnv });
      expect(describeUnservedCliChoiceFailure(failure, { releaseRing: 'stable', processEnv })).toMatchObject({ code: 'cli_choice_required' });
      expect(describeUnservedCliChoiceFailure(new SystemTaskExecutionError('cancelled', 'x'), { releaseRing: 'stable', processEnv })).toBeNull();
      expect(describeUnservedCliChoiceFailure(failure, { releaseRing: 'stable', processEnv: { ...processEnv, HAPPIER_BOOTSTRAP_CLI_PATH: '/external/custom/happier' } })).toBeNull();
    });
  });
});
