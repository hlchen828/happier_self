import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { installOrUpdateRelayRuntimeDefault, readRelayRuntimeStatusDefault } from './relayRuntimeTasks.js';

function createFakeSsh(): Readonly<{
    binDir: string;
    cleanup: () => void;
    readInvocations: () => string[][];
}> {
    const rootDir = mkdtempSync(join(tmpdir(), 'hsetup-relay-fake-ssh-'));
    const binDir = join(rootDir, 'bin');
    const sshPath = join(binDir, 'ssh');
    const scpPath = join(binDir, 'scp');
    const logPath = join(rootDir, 'invocations.log');

    mkdirSync(binDir, { recursive: true });
    writeFileSync(logPath, '', 'utf8');
    writeFileSync(
        sshPath,
        `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');

const logPath = process.env.HAPPIER_FAKE_SSH_LOG_PATH;
const argv = process.argv.slice(2);
appendFileSync(logPath, JSON.stringify(argv) + '\\n');
const remoteCommand = String(argv.at(-1) ?? '');
const next = (() => {
    if (remoteCommand.includes('uname -s') && remoteCommand.includes('uname -m')) {
        return { status: 0, stdout: '{"platform":"linux","arch":"x86_64"}\\n', stderr: '' };
    }
    if (remoteCommand.includes('printf') && remoteCommand.includes('$HOME')) {
        return { status: 0, stdout: '/home/test\\n', stderr: '' };
    }
    if (remoteCommand.includes('relay host install')) {
        return {
            status: 0,
            stdout: '{"ok":true,"kind":"relay_host_install","data":{"relayUrl":"http://127.0.0.1:3005","mode":"user"}}\\n',
            stderr: '',
        };
    }
    if (remoteCommand.includes('--property=LoadState,ActiveState')) {
        return { status: 0, stdout: 'LoadState=not-found\\nActiveState=inactive\\n', stderr: '' };
    }
    if (remoteCommand.includes('--property=UnitFileState,ActiveState,SubState')) {
        return { status: 0, stdout: 'UnitFileState=disabled\\nActiveState=inactive\\nSubState=dead\\n', stderr: '' };
    }
    if (remoteCommand.includes('self-host-state.json')) {
        return { status: 0, stdout: '\\n', stderr: '' };
    }
    if (remoteCommand.includes('server.env')) {
        return { status: 0, stdout: '\\n', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
})();

if (next.stdout) process.stdout.write(String(next.stdout));
if (next.stderr) process.stderr.write(String(next.stderr));
process.exit(Number(next.status ?? 0));
`,
        'utf8',
    );
    chmodSync(sshPath, 0o755);
    writeFileSync(
        scpPath,
        `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');

const logPath = process.env.HAPPIER_FAKE_SSH_LOG_PATH;
appendFileSync(logPath, JSON.stringify(['scp', ...process.argv.slice(2)]) + '\\n');
process.exit(0);
`,
        'utf8',
    );
    chmodSync(scpPath, 0o755);

    return {
        binDir,
        cleanup() {
            rmSync(rootDir, { recursive: true, force: true });
        },
        readInvocations() {
            const raw = readFileSync(logPath, 'utf8').trim();
            return raw ? raw.split('\n').map((line) => JSON.parse(line) as string[]) : [];
        },
    };
}

function withPatchedPath<T>(binDir: string, run: () => Promise<T>): Promise<T> {
    const previousPath = process.env.PATH;
    const previousLogPath = process.env.HAPPIER_FAKE_SSH_LOG_PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ''}`;
    process.env.HAPPIER_FAKE_SSH_LOG_PATH = join(binDir, '..', 'invocations.log');
    return run().finally(() => {
        if (previousPath === undefined) {
            delete process.env.PATH;
        } else {
            process.env.PATH = previousPath;
        }
        if (previousLogPath === undefined) {
            delete process.env.HAPPIER_FAKE_SSH_LOG_PATH;
        } else {
            process.env.HAPPIER_FAKE_SSH_LOG_PATH = previousLogPath;
        }
    });
}

describe('installOrUpdateRelayRuntimeDefault', () => {
    it.each(['local', 'ssh'] as const)('refuses the legacy %s installer before SSH or acquisition callbacks', async (kind) => {
        const fakeSsh = createFakeSsh();
        const acquisitionCalls: unknown[] = [];
        try {
            await withPatchedPath(fakeSsh.binDir, async () => {
                await expect(installOrUpdateRelayRuntimeDefault({
                    target: kind === 'ssh' ? { kind, ssh: { target: 'dev@example.test', auth: 'agent' } } : { kind },
                    channel: 'preview', mode: 'user', selfHostRelayBinaryOverride: '/external/custom/happier-server',
                }, {}, { installRemoteFirstPartyComponent: async (params) => {
                    acquisitionCalls.push(params);
                    throw new Error('legacy acquisition callback must not run');
                } })).rejects.toMatchObject({ code: 'happier_updates_disabled' });
            });
            expect(fakeSsh.readInvocations()).toEqual([]);
            expect(acquisitionCalls).toEqual([]);
        } finally {
            fakeSsh.cleanup();
        }
    });
});

describe('readRelayRuntimeStatusDefault', () => {
    it('does not delegate remote relay runtime status reads to `hstack self-host status`', async () => {
        const fakeSsh = createFakeSsh();

        try {
            await withPatchedPath(fakeSsh.binDir, async () => {
                await readRelayRuntimeStatusDefault({
                    target: {
                        kind: 'ssh',
                        ssh: {
                            target: 'dev@example.test',
                            auth: 'agent',
                        },
                    },
                    channel: 'preview',
                    mode: 'user',
                });
            });

            const remoteCommands = fakeSsh.readInvocations().map((args) => args.join(' ')).join('\n');
            expect(remoteCommands).not.toContain('hstack self-host status');
            expect(remoteCommands).not.toContain("'$HOME/");
        } finally {
            fakeSsh.cleanup();
        }
    });
});
