import { describe, expect, it, vi } from 'vitest';
import { resolveUiMemoryRecallGuidanceEnabled } from './resolveUiMemoryRecallGuidanceEnabled';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', () => ({ machineRpcWithServerScope: rpc }));

describe('resolveUiMemoryRecallGuidanceEnabled', () => {
  it.each(['mcp', 'voice_tool', 'voice_action_block'] as const)('does not promise recall or issue daemon work on the unsupported %s surface', async (surface) => {
    rpc.mockClear();
    const enabled = await resolveUiMemoryRecallGuidanceEnabled({
      settings: { experiments: true, featureToggles: { 'memory.search': true } },
      serverId: 'srv', machineId: 'machine', surfaces: [surface],
    });
    expect(enabled).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });
});
