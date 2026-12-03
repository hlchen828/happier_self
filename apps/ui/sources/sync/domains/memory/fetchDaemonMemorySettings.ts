import {
    DEFAULT_MEMORY_SETTINGS,
    MemorySettingsV1Schema,
    RPC_ERROR_CODES,
    RPC_METHODS,
    readRpcErrorCode,
    type MemorySettingsV1,
} from '@happier-dev/protocol';

import { machineRpcWithServerScope } from '@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc';

export type DaemonMemorySettingsFetchResult = Readonly<
    | {
        supported: true;
        settings: MemorySettingsV1;
    }
    | {
        supported: false;
        settings: MemorySettingsV1;
    }
>;

export async function fetchDaemonMemorySettings(args: Readonly<{
    serverId: string | null | undefined;
    machineId: string | null | undefined;
    isCurrent?: () => boolean;
}>): Promise<DaemonMemorySettingsFetchResult> {
    const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : '';
    const machineId = typeof args.machineId === 'string' ? args.machineId.trim() : '';
    if (!serverId || !machineId) {
        return {
            supported: false,
            settings: DEFAULT_MEMORY_SETTINGS,
        };
    }

    try {
        const raw = await machineRpcWithServerScope<unknown, unknown>({
            machineId,
            serverId,
            method: RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET,
            payload: {},
            ...(args.isCurrent ? { onIssued: () => { if (!args.isCurrent?.()) throw new Error('Memory settings read was cancelled'); } } : {}),
        });
        return {
            supported: true,
            settings: MemorySettingsV1Schema.parse(raw),
        };
    } catch (error) {
        if (readRpcErrorCode(error) === RPC_ERROR_CODES.METHOD_NOT_AVAILABLE) {
            return {
                supported: false,
                settings: DEFAULT_MEMORY_SETTINGS,
            };
        }
        throw error;
    }
}

export async function clearDaemonMemoryIndex(args: Readonly<{ serverId: string; machineId: string; isCurrent?: () => boolean }>): Promise<void> {
    if (args.isCurrent?.() === false) throw new Error('Memory index clear was cancelled');
    const result = await machineRpcWithServerScope<unknown, Record<string, never>>({
        serverId: args.serverId, machineId: args.machineId, method: RPC_METHODS.DAEMON_MEMORY_CLEAR_INDEX, payload: {},
        ...(args.isCurrent ? { onIssued: () => { if (!args.isCurrent?.()) throw new Error('Memory index clear was cancelled'); } } : {}),
    });
    if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
        throw new Error('The machine did not confirm clearing its memory index.');
    }
}

export async function writeDaemonMemorySettings(args: Readonly<{
    serverId: string | null | undefined;
    machineId: string | null | undefined;
    settings: MemorySettingsV1;
    isCurrent?: () => boolean;
}>): Promise<DaemonMemorySettingsFetchResult> {
    const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : '';
    const machineId = typeof args.machineId === 'string' ? args.machineId.trim() : '';
    if (!serverId || !machineId) {
        return {
            supported: false,
            settings: DEFAULT_MEMORY_SETTINGS,
        };
    }

    try {
        const raw = await machineRpcWithServerScope<unknown, unknown>({
            machineId,
            serverId,
            method: RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET,
            payload: args.settings,
            ...(args.isCurrent ? { onIssued: () => { if (!args.isCurrent?.()) throw new Error('Memory settings write was cancelled'); } } : {}),
        });
        return {
            supported: true,
            settings: MemorySettingsV1Schema.parse(raw),
        };
    } catch (error) {
        if (readRpcErrorCode(error) === RPC_ERROR_CODES.METHOD_NOT_AVAILABLE) {
            return {
                supported: false,
                settings: DEFAULT_MEMORY_SETTINGS,
            };
        }
        throw error;
    }
}
