import { describe, expect, it } from 'vitest';

import { createSessionFixture, createMachineFixture } from '@/dev/testkit';
import type { Session } from '@/sync/domains/state/storageTypes';

import { resolveWorkbenchActions } from './workbenchActions';

const scope = { serverId: 'relay-a', accountId: 'account-a' };
const session = createSessionFixture({ id: 's1', serverId: scope.serverId, active: true, encryptionMode: 'e2ee' });
const machine = createMachineFixture({ id: session.metadata!.machineId!, active: true });
const current = { machine, scope, activeScope: scope, presented: true, session, sessionId: session.id, machineId: session.metadata!.machineId, ready: true };

describe('workbench action targets', () => {
    it('allows a visible owner to open only the current session on its bound machine', () => {
        expect(resolveWorkbenchActions(current)?.browser).toBe(true);
        for (const overrides of [
            { presented: false }, { activeScope: null }, { activeScope: { ...scope, accountId: 'other' } },
            { sessionId: 'other' }, { machineId: 'other' }, { session: undefined },
        ]) expect(resolveWorkbenchActions({ ...current, ...overrides })?.browser).not.toBe(true);
        const denied: Partial<Session>[] = [
            { accessLevel: 'view' }, { accessLevel: 'admin', owner: 'other' }, { accessLevel: 'edit' },
            { encryptionMode: 'plain' }, { encryptionMode: undefined },
            { serverId: 'other' }, { serverId: undefined }, { active: false }, { archivedAt: 9 }, { metadata: null },
        ];
        for (const overrides of denied) {
            expect(resolveWorkbenchActions({ ...current, session: { ...session, ...overrides } })?.browser).not.toBe(true);
        }
    });

    it('requires both managed enrollment and an approved admin share for a machine identity session', () => {
        const grant = { ...machine, managed: true, managedAccessStatus: 'ready' as const };
        const shared = { ...session, owner: 'machine', accessLevel: 'admin' as const, canApprovePermissions: true };
        const target = { ...current, session: shared, machine: grant };
        expect(resolveWorkbenchActions(target)?.browser).toBe(true);
        for (const invalid of [undefined, machine, { ...grant, managed: false }, { ...grant, id: 'different' },
            { ...grant, active: false }, { ...grant, revokedAt: 1 }, { ...grant, replacedByMachineId: 'new' },
            { ...grant, managedAccessStatus: 'pending' as const }]) {
            expect(resolveWorkbenchActions({ ...target, machine: invalid })?.browser).not.toBe(true);
        }
        for (const patch of [{ accessLevel: 'edit' }, { accessLevel: 'view' }, { canApprovePermissions: false },
            { canApprovePermissions: undefined }] as const) {
            expect(resolveWorkbenchActions({ ...target, session: { ...shared, ...patch } })?.browser).not.toBe(true);
        }
    });

    it('only offers archiving for a reviewable result with archive access and a current target', () => {
        expect(resolveWorkbenchActions({ ...current, session: { ...session, active: false } })?.archive?.sessionId).toBe(session.id);
        expect(resolveWorkbenchActions({ ...current, ready: false })?.archive).toBeFalsy();
        expect(resolveWorkbenchActions({ ...current, session: { ...session, accessLevel: 'view' } })?.archive).toBeFalsy();
        expect(resolveWorkbenchActions({ ...current, activeScope: { ...scope, serverId: 'other' } })?.archive).toBeFalsy();
    });
});
