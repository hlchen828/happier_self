import { describe, expect, it, vi } from 'vitest';

vi.mock('@/text', async () => {
    const { createTextModuleMock } = await import('@/dev/testkit/mocks/text');
    return createTextModuleMock({ translate: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) });
});

import {
    buildAgentCliUpdateItem,
    buildInstallableUpdateItem,
} from './buildMachineUpdateItems';
import { isUpdateItemActionable } from './updateItem';
import { buildUpdatesSummary } from './buildUpdatesSummary';

const IDLE_TASK = { running: false, step: null, errorMessage: null } as const;

describe('agent CLI rows (K6)', () => {
    it('keeps an unorderable vendor prerelease visible without crashing or offering an update', () => {
        const item = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK,
            data: { available: true, version: '2.1.3-beta.1', latestVersion: '2.1.4', installSource: 'managed', updateSupported: true },
        });
        expect(item).toMatchObject({ currentVersion: '2.1.3-beta.1', state: 'unknown', action: { kind: 'none' } });
    });

    it('lists an installed agent with its version but claims nothing without a latest version', () => {
        const item = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK,
            data: { available: true, version: '2.1.3' },
        });
        expect(item).toMatchObject({ state: 'unknown', currentVersion: '2.1.3', action: { kind: 'none' } });
        expect(buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK, data: { available: false },
        })).toBeNull();
    });

    it('offers Update for a supported install and the command for one the person manages', () => {
        const managed = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK,
            data: { available: true, version: '2.1.3', latestVersion: '2.1.4', installSource: 'managed', updateSupported: true, updateCommand: null },
        });
        expect(managed).toMatchObject({ state: 'available', action: { kind: 'run', verb: 'update' }, managedBy: 'happier' });

        const npm = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'codex', title: 'Codex', online: true, task: IDLE_TASK,
            data: { available: true, version: '0.60.0', latestVersion: '0.61.0', installSource: 'npm', updateSupported: false, updateCommand: 'npm i -g @openai/codex' },
        });
        expect(npm).toMatchObject({ managedBy: 'user', action: { kind: 'manual', command: 'npm i -g @openai/codex' } });
        expect(npm && isUpdateItemActionable(npm)).toBe(false);

        const vendor = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK,
            data: { available: true, version: '2.1.3', latestVersion: '2.1.4', installSource: 'native', updateSupported: true, updateCommand: '/usr/local/bin/claude update' },
        });
        expect(vendor).toMatchObject({ state: 'available', action: { kind: 'run', verb: 'update' } });
    });

    it('never offers Update to a daemon that does not say updateSupported (it would install beside the person’s CLI)', () => {
        const oldDaemon = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true, task: IDLE_TASK,
            data: { available: true, version: '2.1.3', latestVersion: '2.1.4' },
        });
        expect(oldDaemon?.action).toEqual({ kind: 'none' });
        expect(oldDaemon && isUpdateItemActionable(oldDaemon)).toBe(false);
    });
});

describe('failed rows keep the executor\'s log', () => {
    it('carries the install log path of a failed run so the screen can offer View log', () => {
        const failed = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true,
            task: { running: false, step: null, errorMessage: 'The update didn’t finish. Try again.', logPath: '/h/.happier/logs/provider-installs/claude.log' },
            data: { available: true, version: '2.1.3', latestVersion: '2.1.4', installSource: 'managed', updateSupported: true, updateCommand: null },
        });
        expect(failed).toMatchObject({ state: 'failed', logPath: '/h/.happier/logs/provider-installs/claude.log' });
    });
});

describe('helper installable rows', () => {
    it('does not crash or claim up-to-date when an installed helper uses an opaque vendor prerelease', () => {
        const item = buildInstallableUpdateItem({
            machineId: 'm1', installableKey: 'gh', title: 'GitHub CLI', online: true, task: IDLE_TASK,
            data: {
                installed: true, installedVersion: '2.61.0-beta.1', sourceKind: 'managed', lastInstallLogPath: null, lastBackgroundUpdateCheckAtMs: null,
                latestVersionCheck: { ok: true, latestVersion: '2.62.0', label: null },
            },
        });
        expect(item).toMatchObject({ currentVersion: '2.61.0-beta.1', state: 'unknown', action: { kind: 'none' } });
    });

    it('offers the upgrade when the installables check found a newer version, and says when it could not check', () => {
        const available = buildInstallableUpdateItem({
            machineId: 'm1', installableKey: 'gh', title: 'GitHub CLI', online: true, task: IDLE_TASK,
            data: {
                installed: true, installedVersion: '2.61.0', sourceKind: 'managed', lastInstallLogPath: null, lastBackgroundUpdateCheckAtMs: null,
                latestVersionCheck: { ok: true, latestVersion: '2.62.0', label: null },
            },
        });
        expect(available).toMatchObject({ state: 'available', action: { kind: 'run', verb: 'update' } });

        const unknown = buildInstallableUpdateItem({
            machineId: 'm1', installableKey: 'gh', title: 'GitHub CLI', online: true, task: IDLE_TASK,
            data: {
                installed: true, installedVersion: '2.61.0', sourceKind: 'managed', lastInstallLogPath: null, lastBackgroundUpdateCheckAtMs: null,
                latestVersionCheck: { ok: false, errorMessage: 'rate limited' },
            },
        });
        expect(unknown).toMatchObject({ state: 'unknown', failure: { kind: 'latestUnknown' } });
        expect(JSON.stringify(unknown)).not.toContain('rate limited');
    });
});

describe('an update the runtime found already current', () => {
    it('reads up to date even while the cached latest version still says otherwise', () => {
        const row = buildAgentCliUpdateItem({
            machineId: 'm1', agentId: 'claude', title: 'Claude Code', online: true,
            task: { running: false, step: null, errorMessage: null, alreadyCurrent: true },
            data: { available: true, version: '2.1.281', latestVersion: '2.1.283', installSource: 'managed', updateSupported: true, updateCommand: null },
        });
        expect(row).toMatchObject({ state: 'upToDate', alreadyCurrent: true, action: { kind: 'none' } });
    });
});
