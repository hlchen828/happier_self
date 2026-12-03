import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installVersionedPayload, writeHappierCliChoice } from '@happier-dev/cli-common/firstPartyRuntime';
import { executeSystemTask } from '@happier-dev/cli-common/systemTasks';
import type { DoctorSnapshotDaemonStatus, SystemTaskEvent } from '@happier-dev/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireManagedLocalFirstPartyComponentCommand } from './localFirstPartyCommand.js';
import { createHsetupSystemTaskRegistry } from './registry.js';

const VERSION = '0.2.23+custom.fixed';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'hsetup-no-acquisition-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '/');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ assets: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  // Only the external HTTP boundary is redirected. All resolvers, tasks and persistence stay real.
  vi.spyOn(https, 'request').mockImplementation((url, options, callback) => {
    const parsed = new URL(String(url));
    if (parsed.hostname !== 'api.github.com') throw new Error(`Unexpected external request: ${parsed.origin}`);
    return http.request(`${baseUrl}${parsed.pathname}`, options, callback);
  });
  syncBuiltinESMExports();
  const home = join(root, 'home');
  const stateDir = join(root, 'desktop-state');
  const processEnv: NodeJS.ProcessEnv = {
    ...process.env, HOME: root, HAPPIER_HOME_DIR: home, HAPPIER_STACK_REPO_DIR: root, PATH: '',
    HAPPIER_BOOTSTRAP_CLI_PATH: '', HAPPIER_BOOTSTRAP_HAPPIER_PATH: '',
    HAPPIER_DESKTOP_BUNDLE_ID: 'dev.happier.synthetic', HAPPIER_DESKTOP_STATE_DIR: stateDir,
    NODE_ENV: 'development', HAPPIER_FIRST_PARTY_RELEASE_API_BASE_URL: baseUrl,
    HAPPIER_AUTO_UPDATE: '1', HAPPIER_ENABLE_AUTO_UPDATE: '1',
  };
  for (const [name, value] of Object.entries(processEnv)) {
    if (name.startsWith('HAPPIER_') || ['HOME', 'PATH', 'NODE_ENV'].includes(name)) vi.stubEnv(name, value);
  }
  // A historical managed choice prevents ambient macOS service PATH directories selecting an unrelated CLI.
  await writeHappierCliChoice({ choice: { mode: 'managed' }, processEnv });
  return { root, home, stateDir, requests, processEnv };
}

async function runStatus(events: SystemTaskEvent[]) {
  return await executeSystemTask({
    spec: { protocolVersion: 1, kind: 'daemon.service.status.v1', params: { target: { kind: 'local' }, releaseRing: 'stable' } },
    taskId: 'no-acquisition-integration', registry: createHsetupSystemTaskRegistry(),
    emitEvent: (event) => { events.push(event); },
  });
}

// The subprocess fixture uses a POSIX executable shebang, not a Windows PE fixture.
describe.skipIf(process.platform === 'win32')('fixed custom CLI through real task and persistence owners', () => {
  it('fails missing status without release requests, acquisition progress or ownership writes, even with old enabling env', async () => {
    const fixture = await createFixture();
    const events: SystemTaskEvent[] = [];
    expect(await runStatus(events)).toMatchObject({ ok: false, error: { code: 'happier_updates_disabled' } });
    expect(fixture.requests).toEqual([]);
    expect(existsSync(join(fixture.home, 'cli'))).toBe(false);
    expect(JSON.parse(await readFile(join(fixture.home, 'cli-choice.json'), 'utf8'))).toEqual({ mode: 'managed' });
    expect(existsSync(fixture.stateDir)).toBe(false);
    expect(events.filter((event) => event.type === 'cli.acquisition.progress')).toEqual([]);
  });

  it('refuses direct legacy acquisition before progress, release or Desktop ownership side effects', async () => {
    const fixture = await createFixture();
    const progress: unknown[] = [];
    await expect(acquireManagedLocalFirstPartyComponentCommand({
      componentId: 'happier-cli', releaseRing: 'stable', processEnv: fixture.processEnv,
      onProgress: (event) => progress.push(event),
    })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
    expect(fixture.requests).toEqual([]);
    expect(progress).toEqual([]);
    expect(existsSync(join(fixture.home, 'cli'))).toBe(false);
    expect(JSON.parse(await readFile(join(fixture.home, 'cli-choice.json'), 'utf8'))).toEqual({ mode: 'managed' });
    expect(existsSync(fixture.stateDir)).toBe(false);
  });

  it('inspects an externally supplied installed fixed custom executable without downloading or changing its identity', async () => {
    const fixture = await createFixture();
    const payloadRoot = join(fixture.root, 'custom-payload');
    await mkdir(payloadRoot);
    const invocationLog = join(fixture.root, 'invocations.jsonl');
    const daemonStatus = {
      server: { activeServerId: 'cloud', serverUrl: 'https://relay.example.test', localServerUrl: null,
        publicServerUrl: 'https://relay.example.test', webappUrl: 'https://app.example.test', comparableKey: 'relay.example.test' },
      daemon: { running: false, pid: null, httpPort: null }, service: { installed: false, running: false },
      auth: { authenticated: false, machineRegistered: false, machineId: null, needsAuth: true, accountId: null },
    } satisfies DoctorSnapshotDaemonStatus;
    await writeFile(join(payloadRoot, 'happier'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.includes('--version')) console.log('${VERSION}');
else if (process.argv.includes('list')) console.log(JSON.stringify({ entries: [] }));
else console.log(JSON.stringify(${JSON.stringify(daemonStatus)}));
`);
    await chmod(join(payloadRoot, 'happier'), 0o755);
    await installVersionedPayload({ componentId: 'happier-cli', releaseRing: 'stable',
      versionId: VERSION, payloadRoot, processEnv: fixture.processEnv });
    const markerPath = join(fixture.home, 'cli', 'current.version');
    const before = await readFile(markerPath, 'utf8');
    const events: SystemTaskEvent[] = [];
    const command = join(fixture.home, 'cli', 'current', 'happier');
    const result = await runStatus(events);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: {
      needsAuth: true, acquisition: { provenance: 'managed', version: VERSION, command },
    } });
    expect(fixture.requests).toEqual([]);
    expect(await readFile(markerPath, 'utf8')).toBe(before);
    expect((await readFile(invocationLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toContainEqual(expect.arrayContaining(['daemon', 'status', '--json']));
    expect(JSON.parse(await readFile(join(fixture.stateDir, 'desktop-installations.json'), 'utf8'))).toMatchObject({
      installations: [{ happyHomeDir: fixture.home, cliPath: command }],
    });
    expect(events.filter((event) => event.type === 'cli.acquisition.progress').map((event) => event.data)).toEqual([
      { phase: 'checkingCli' }, { phase: 'checkingDaemon' },
    ]);
  });
});
