import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listBuiltInHappierTools } from '@/agent/tools/happierTools/listBuiltInHappierTools';

const env = process.env;

describe('registerHappierMcpBridgeTools', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env = { ...env };
    delete process.env.HAPPIER_ACTIONS_SETTINGS_V1;
  });

  it('allows only page actions over the session browser bridge', async () => {
    const { registerHappierMcpBridgeTools } = await import('./registerHappierMcpBridgeTools');
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [downstream, upstream] = InMemoryTransport.createLinkedPair();
    const forwarded: unknown[] = [];
    registerHappierMcpBridgeTools(server, {
      browserAvailable: true,
      callHttpTool: async (name, args) => {
        forwarded.push({ name, args });
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    try {
      await server.connect(upstream);
      await client.connect(downstream);
      const call = (args: Record<string, unknown>) => client.callTool({ name: 'session_browser', arguments: args });
      const command = { action: 'snapshot' };
      expect((await call({ command })).isError).not.toBe(true);
      expect((await call({ command, source: 'user', machineId: 'another', method: 'other' })).isError).toBe(true);
      expect((await call({ command: { action: 'takeover' } })).isError).toBe(true);
      expect(forwarded).toEqual([{ name: 'session_browser', args: { command } }]);
    } finally { await client.close(); await server.close(); }
  });

  it('registers only the currently enabled Happier MCP tools and forwards calls', async () => {
    process.env.HAPPIER_ACTIONS_SETTINGS_V1 = JSON.stringify({
      v: 1,
      actions: {
        'review.start': { enabled: true, disabledSurfaces: ['session_agent'], disabledPlacements: [] },
      },
    });

    const { registerHappierMcpBridgeTools } = await import('./registerHappierMcpBridgeTools');
    const calls: any[] = [];
    const registrar = {
      registerTool: (name: string, definition: any, handler: (args: any) => Promise<any>) => {
        calls.push({ name, definition, handler });
      },
    };

    const forwarded: any[] = [];
    registerHappierMcpBridgeTools(registrar as any, {
      callHttpTool: async (name: string, args: unknown, extra?: unknown) => {
        forwarded.push({ name, args, extra });
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
    });

    const names = calls.map((c) => c.name);
    expect(names).toEqual(listBuiltInHappierTools({ surface: 'session_agent' }).map((tool) => tool.name));
    expect(names).toContain('change_title');
    expect(names).not.toContain('happier__change_title');
    expect(names).not.toContain('happy__change_title');
    expect(names).not.toContain('review_start');
    expect(names).not.toContain('subagents_plan_start');
    expect(names).not.toContain('subagents_delegate_start');
    expect(names).not.toContain('execution_run_start');

    const actionExecute = calls.find((c) => c.name === 'action_execute');
    expect(actionExecute).toBeTruthy();
    expect(actionExecute.definition).not.toHaveProperty('annotations');
    expect(calls.find((c) => c.name === 'execution_run_wait')?.definition.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    const extra = {
      _meta: { progressToken: 'progress-1' },
      sendNotification: vi.fn(async () => undefined),
    };
    const res = await actionExecute.handler(
      {
        actionId: 'subagents.delegate.start',
        input: {
          instructions: 'Delegate.',
          backendTargetKeys: ['agent:claude'],
        },
      },
      extra,
    );
    expect(res.isError).toBe(false);
    expect(forwarded[0]).toEqual({
      name: 'action_execute',
      args: {
        actionId: 'subagents.delegate.start',
        input: {
          instructions: 'Delegate.',
          backendTargetKeys: ['agent:claude'],
        },
      },
      extra,
    });
  });
});
