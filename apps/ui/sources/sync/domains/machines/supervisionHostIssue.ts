import type { Machine } from '@/sync/domains/state/storageTypes';

export function hostIssue(machine: Machine | undefined, id: string | null | undefined, supervisorId = id) {
    if (!id || !machine || machine.id !== id || machine.revokedAt != null || machine.replacedByMachineId) return 'remoteAccess.denied' as const;
    if (machine.managedAccessStatus === 'pending') return 'remoteAccess.pending' as const;
    if (machine.managed && machine.managedAccessStatus !== 'ready') return 'remoteAccess.denied' as const;
    if (!machine.active) return 'remoteAccess.offline' as const;
    if (machine.managed && supervisorId !== id) return 'supervision.selectHost' as const;
    return null;
}
