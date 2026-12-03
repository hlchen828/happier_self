import {
    MemorySearchResultV1Schema,
    MemoryWindowV1Schema,
    type MemorySourceFilterV1,
    type MemoryNativeSourceRefV1,
    type MemoryWindowV1,
    RPC_ERROR_CODES,
    RPC_METHODS,
    readRpcErrorCode,
    type MemorySearchMode,
    type MemorySearchResultV1,
    type MemorySearchScope,
} from '@happier-dev/protocol';

import { machineRpcWithServerScope } from '@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc';
import { SESSION_MACHINE_TARGET_UNAVAILABLE_ERROR_CODE } from '@/sync/runtime/sessionMachineRpcErrorCodes';
import { isMachineRpcTimeoutError } from '@/sync/runtime/orchestration/serverScopedRpc/machineRpcTimeoutError';

export async function searchDaemonMemory(args: Readonly<{
    serverId: string | null | undefined;
    machineId: string | null | undefined;
    query: string;
    scope: MemorySearchScope;
    mode: MemorySearchMode;
    maxResults?: number;
    minScore?: number;
    timeoutMs?: number;
    source?: MemorySourceFilterV1;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
}>): Promise<MemorySearchResultV1> {
    const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : '';
    const machineId = typeof args.machineId === 'string' ? args.machineId.trim() : '';
    const query = args.query.trim();
    if (!serverId || !machineId || !query) {
        return {
            v: 1,
            ok: false,
            errorCode: 'memory_invalid_query',
            error: 'Memory search requires a server, machine, and query.',
        };
    }

    const assertCurrent = () => {
        if (args.signal?.aborted || args.isCurrent?.() === false) throw new Error('Memory search was cancelled');
    };
    try {
        assertCurrent();
        const raw = await machineRpcWithServerScope<unknown, unknown>({
            machineId,
            serverId,
            method: RPC_METHODS.DAEMON_MEMORY_SEARCH,
            payload: {
                v: 1,
                query,
                scope: args.scope,
                mode: args.mode,
                ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
                ...(typeof args.minScore === 'number' ? { minScore: args.minScore } : {}),
                ...(args.source ? { source: args.source } : {}),
            },
            ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.signal || args.isCurrent ? { onIssued: assertCurrent } : {}),
        });
        assertCurrent();
        const result = MemorySearchResultV1Schema.parse(raw);
        if (result.ok && (result.sourceMachineId !== machineId || result.nativeHits?.some((hit) => hit.sourceMachineId !== machineId))) {
            return { v: 1, ok: false, errorCode: 'memory_requires_upgrade', error: 'This machine must be upgraded before memory search can be used.' };
        }
        return result;
    } catch (error) {
        const errorCode = readRpcErrorCode(error);
        if (errorCode === RPC_ERROR_CODES.METHOD_NOT_AVAILABLE || errorCode === RPC_ERROR_CODES.METHOD_NOT_FOUND) {
            return { v: 1, ok: false, errorCode: 'memory_requires_upgrade', error: 'This machine does not expose secure memory search. Upgrade or reconnect it before retrying.' };
        }
        if (errorCode === RPC_ERROR_CODES.FORBIDDEN) {
            return { v: 1, ok: false, errorCode: 'memory_access_denied', error: 'Memory access is not currently authorized.' };
        }
        if (errorCode === 'machine_rpc_context_unavailable' || errorCode === 'machine_rpc_decryption_failed') {
            return { v: 1, ok: false, errorCode: 'memory_key_unavailable', error: 'Machine encryption is not ready for memory search.' };
        }
        if (errorCode === SESSION_MACHINE_TARGET_UNAVAILABLE_ERROR_CODE || isMachineRpcTimeoutError(error)) {
            return { v: 1, ok: false, errorCode: 'memory_machine_unavailable', error: 'The machine is currently unreachable. Reconnect it and retry.' };
        }
        throw error;
    }
}

/** Native details accept only the opaque, versioned reference returned by search. */
export async function getDaemonMemoryNativeWindow(args: Readonly<{
    serverId: string;
    machineId: string;
    reference: MemoryNativeSourceRefV1;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
}>): Promise<MemoryWindowV1> {
    const assertCurrent = () => {
        if (args.signal?.aborted || args.isCurrent?.() === false) throw new Error('Memory detail was cancelled');
    };
    assertCurrent();
    const raw = await machineRpcWithServerScope<unknown, MemoryNativeSourceRefV1>({
        serverId: args.serverId, machineId: args.machineId,
        method: RPC_METHODS.DAEMON_MEMORY_GET_WINDOW,
        payload: { sourceId: args.reference.sourceId, contentVersion: args.reference.contentVersion },
        onIssued: assertCurrent,
    });
    assertCurrent();
    const window = MemoryWindowV1Schema.parse(raw);
    const source = window.nativeDocument?.source;
    if (window.sourceMachineId !== args.machineId || source?.sourceMachineId !== args.machineId
        || source.sourceId !== args.reference.sourceId || source.contentVersion !== args.reference.contentVersion) {
        throw new Error('Memory detail has no matching current source');
    }
    return window;
}
