import { describe, expect, it, vi } from 'vitest';

vi.mock('@/text', async () => {
    const { createTextModuleMock } = await import('@/dev/testkit/mocks/text');
    return createTextModuleMock({ translate: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key });
});

import type { UpdateItem } from '@/updates/items/updateItem';

import { describeUpdateItem } from './describeUpdateItem';

const remoteCli: UpdateItem = {
    id: 'studio:agent:codex',
    subject: { kind: 'agent-cli', agentId: 'codex' },
    machineId: 'studio',
    title: 'Codex',
    currentVersion: '0.2.12',
    latestVersion: '0.2.14',
    state: 'available',
    progressPercent: null,
    step: null,
    managedBy: 'happier',
    action: { kind: 'run', verb: 'update' },
    failure: null,
    skipped: false,
};

describe('describeUpdateItem — already current', () => {
    it('says "Already up to date", never a failure', () => {
        const item: UpdateItem = { ...remoteCli, id: 'studio:agent:claude', subject: { kind: 'agent-cli', agentId: 'claude' }, state: 'upToDate', action: { kind: 'none' }, alreadyCurrent: true };
        expect(describeUpdateItem(item).subtitle).toBe('updates.row.alreadyCurrent');
    });
});

describe('third-party manual updates', () => {
    it('retains the vendor command without a managed update action', () => {
        const presentation = describeUpdateItem({ ...remoteCli, managedBy: 'user', action: { kind: 'manual', command: 'npm install -g @openai/codex@latest' } });
        expect(presentation.command).toBe('npm install -g @openai/codex@latest');
        expect(presentation.actionLabel).toBeNull();
        expect(presentation.note).toBeNull();
    });
});
