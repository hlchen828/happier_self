import { describe, expect, it, vi, afterEach } from 'vitest';
import { MemorySearchResultV1Schema, RPC_ERROR_CODES, RPC_METHODS } from '@happier-dev/protocol';
import { SESSION_MACHINE_TARGET_UNAVAILABLE_ERROR_CODE } from '@/sync/runtime/sessionMachineRpcErrorCodes';
import { MACHINE_RPC_TIMEOUT_ERROR_CODE } from '@/sync/runtime/orchestration/serverScopedRpc/machineRpcTimeoutError';

const machineRpcWithServerScopeMock = vi.hoisted(() => vi.fn());

vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', () => ({
    machineRpcWithServerScope: machineRpcWithServerScopeMock,
}));

afterEach(() => {
    machineRpcWithServerScopeMock.mockReset();
});

describe('searchDaemonMemory', () => {
    it.each([undefined, 'other-machine'])('refuses successful results without matching machine isolation evidence (%s)', async (sourceMachineId) => {
        machineRpcWithServerScopeMock.mockResolvedValueOnce({ v: 1, ok: true, hits: [], sourceMachineId });
        const { searchDaemonMemory } = await import('./searchDaemonMemory');
        const result = await searchDaemonMemory({ serverId: 'server-a', machineId: 'machine-a', query: 'private memory', scope: { type: 'global' }, mode: 'auto' });
        expect(result).toMatchObject({ ok: false, errorCode: 'memory_requires_upgrade' });
        expect(result).not.toHaveProperty('hits');
    });

    it('calls daemon.memory.search through the server-scoped machine RPC and parses hits', async () => {
        machineRpcWithServerScopeMock.mockResolvedValueOnce({
            v: 1,
            ok: true,
            sourceMachineId: 'machine-a',
            hits: [{
                sessionId: 'session-1',
                seqFrom: 2,
                seqTo: 4,
                createdAtFromMs: 10,
                createdAtToMs: 20,
                summary: 'Vector cache summary',
                score: 0.72,
            }],
        });

        const { searchDaemonMemory } = await import('./searchDaemonMemory');
        const result = await searchDaemonMemory({
            serverId: 'server-a',
            machineId: 'machine-a',
            query: ' vector cache ',
            scope: { type: 'global' },
            mode: 'auto',
            maxResults: 20,
            timeoutMs: 1500,
        });

        expect(machineRpcWithServerScopeMock).toHaveBeenCalledWith({
            serverId: 'server-a',
            machineId: 'machine-a',
            method: RPC_METHODS.DAEMON_MEMORY_SEARCH,
            payload: {
                v: 1,
                query: 'vector cache',
                scope: { type: 'global' },
                mode: 'auto',
                maxResults: 20,
            },
            timeoutMs: 1500,
        });
        expect(result).toEqual({
            v: 1,
            ok: true,
            sourceMachineId: 'machine-a',
            hits: [{
                sessionId: 'session-1',
                seqFrom: 2,
                seqTo: 4,
                createdAtFromMs: 10,
                createdAtToMs: 20,
                summary: 'Vector cache summary',
                score: 0.72,
            }],
        });
    });

    it.each([
        [{ rpcErrorCode: RPC_ERROR_CODES.METHOD_NOT_AVAILABLE }, 'memory_requires_upgrade'],
        [{ rpcErrorCode: RPC_ERROR_CODES.METHOD_NOT_FOUND }, 'memory_requires_upgrade'],
        [{ rpcErrorCode: RPC_ERROR_CODES.FORBIDDEN }, 'memory_access_denied'],
        [{ rpcErrorCode: 'machine_rpc_context_unavailable' }, 'memory_key_unavailable'],
        [{ rpcErrorCode: 'machine_rpc_decryption_failed' }, 'memory_key_unavailable'],
        [{ rpcErrorCode: SESSION_MACHINE_TARGET_UNAVAILABLE_ERROR_CODE }, 'memory_machine_unavailable'],
        [{ code: MACHINE_RPC_TIMEOUT_ERROR_CODE }, 'memory_machine_unavailable'],
    ])('preserves actionable failure state %j as %s', async (carrier, expectedCode) => {
        machineRpcWithServerScopeMock.mockRejectedValueOnce(Object.assign(new Error('Synthetic RPC refusal'), carrier));

        const { searchDaemonMemory } = await import('./searchDaemonMemory');
        const result = await searchDaemonMemory({
            serverId: 'server-a',
            machineId: 'machine-a',
            query: 'vector cache',
            scope: { type: 'global' },
            mode: 'auto',
        });

        expect(result).toMatchObject({ v: 1, ok: false, errorCode: expectedCode });
        expect(MemorySearchResultV1Schema.safeParse(result).success).toBe(true);
    });
});
