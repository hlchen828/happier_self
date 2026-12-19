import { createServer } from 'node:http';
import { once } from 'node:events';
import { Server } from 'socket.io';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import { SOCKET_RPC_EVENTS } from '@happier-dev/protocol/socketRpc';
import { SessionBrowserReplySchema, type SessionBrowserCommand } from '@happier-dev/protocol';
import { getRandomBytes } from '@/api/encryption';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { ApiMachineClient } from '@/api/apiMachine';
import { configuration, reloadConfiguration } from '@/configuration';
import { findChromium } from '@/daemon/browser/chromiumPipe';
import { callExactMachineRpc } from '@/session/transport/rpc/machineRpc';
import { createEnvKeyScope } from '@/testkit/env/envScope';
import { withTempDir } from '@/testkit/fs/tempDir';
import { startHappyServer, type HappyMcpSessionClient } from './startHappyServer';
import { DeferredApiSessionClient, type DeferredApiSessionTarget } from '@/agent/runtime/startup/DeferredApiSessionClient';
import { createApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { applyRunnerMcpSessionContext } from './runtime/applyRunnerMcpSessionContext';

describe.runIf(findChromium())('session browser over MCP and encrypted machine RPC', () => {
    it.each(['owner', 'managed'] as const)('sends an image only between human handoff and takeover for %s sessions', async mode => {
        await withTempDir('browser-mcp-', async home => {
            const env = createEnvKeyScope(['HAPPIER_HOME_DIR', 'HAPPIER_SERVER_URL', 'HAPPIER_PUBLIC_SERVER_URL', 'HAPPIER_WEBAPP_URL']);
            // The local relay only passes ciphertext through. The actual machine RPC handler
            // validates the session authorization and launches the isolated Chromium context.
            let visits = 0;
            let destinationReady = false;
            const http = createServer((req, res) => {
                if (req.url === '/ready') { destinationReady = true; res.end(); return; }
                if (req.url === '/destination') {
                    res.setHeader('Content-Type', 'text/html');
                    res.end(`<button style="position:fixed;inset:0" onclick="document.title='clicked'">Submit</button><script>fetch('/ready')</script>`);
                    return;
                }
                if (req.url !== '/') { res.writeHead(404).end(); return; }
                visits++;
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
                    .end(`<input style="position:fixed;inset:0;width:100%;height:100%" oninput="document.title=this.value+' '+innerWidth"><a style="position:fixed;inset:0 80% 0 0" href="/destination">Next</a>`);
            });
            const relay = new Server(http, { path: '/v1/updates' });
            http.listen(0, '127.0.0.1');
            await once(http, 'listening');
            const address = http.address();
            if (!address || typeof address === 'string') throw new Error('No relay address');
            const origin = `http://127.0.0.1:${address.port}`;
            env.patch({ HAPPIER_HOME_DIR: home, HAPPIER_SERVER_URL: origin, HAPPIER_PUBLIC_SERVER_URL: origin, HAPPIER_WEBAPP_URL: origin });
            reloadConfiguration();
            const secret = getRandomBytes(32);
            const credentials = { token: 'test', encryption: { type: 'legacy' as const, secret } };
            const machineId = 'machine';
            const target = createApiSessionClientFixture();
            const sessionId = target.sessionId;
            const machine = new ApiMachineClient(credentials.token, {
                id: machineId, encryptionKey: secret, encryptionVariant: 'legacy',
                metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
            });
            const client = new Client({ name: 'local-test', version: '1' });
            let bridge: Awaited<ReturnType<typeof startHappyServer>> | undefined;
            try {
                expect(configuration.apiServerUrl).toBe(origin);
                machine.setRPCHandlers({ spawnSession: async () => ({ type: 'success', sessionId }),
                    stopSession: async () => true, requestShutdown: () => {}, isSessionActive: async id => id === sessionId });
                const rpc = Reflect.get(machine, 'rpcHandlerManager') as RpcHandlerManager;
                let browserRequests = 0;
                relay.on('connection', socket => socket.on(SOCKET_RPC_EVENTS.CALL, async (request, reply) => {
                    if (request.method === `${machineId}:${RPC_METHODS.DAEMON_BROWSER}`) browserRequests++;
                    if (typeof request.params !== 'string' || request.method !== `${machineId}:${RPC_METHODS.DAEMON_BROWSER}`) {
                        reply({ ok: false });
                        return;
                    }
                    const role = mode === 'owner' ? 'owner' : socket.handshake.auth.token === 'human' ? 'admin' : 'machine';
                    reply({ ok: true, result: await rpc.handleRequest({ ...request,
                        browserAuthorization: { v: 1, accountId: role, machineId, sessionId, role, grantIds: mode === 'owner' ? [] : ['grant'] },
                    }) });
                }));
                const user = async (command: SessionBrowserCommand, revision?: string) => {
                    const reply = SessionBrowserReplySchema.parse(await callExactMachineRpc({ credentials: { ...credentials, token: 'human' }, machineId,
                        method: RPC_METHODS.DAEMON_BROWSER, authorization: { kind: 'session.write', sessionId },
                        request: { source: 'user', sessionId, command, revision } }));
                    if (!reply.ok) throw new Error(reply.error);
                    return reply;
                };
                const startup = mode === 'owner' ? new DeferredApiSessionClient({
                    placeholderSessionId: 'PID-123', limits: { maxEntries: 10, maxBytes: 10000 },
                }) : null;
                const runner = applyRunnerMcpSessionContext(startup ?? target, {
                    getPermissionMode: () => 'bypassPermissions', getCurrentSessionLocation: () => ({ machineId }),
                });
                bridge = await startHappyServer(runner, { credentials });
                await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url)));
                if (startup) {
                    // Fast-start can initialize the bridge before the server allocates its actual session.
                    const early = await client.callTool({ name: 'session_browser', arguments: { command: { action: 'snapshot' } } });
                    expect(early).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unavailable') }] });
                    expect(browserRequests).toBe(0);
                    await startup.attach(target as unknown as DeferredApiSessionTarget);
                    expect((await client.listTools()).tools.map(t => t.name)).toContain('session_browser');
                }
                const snapshot = () => client.callTool({ name: 'session_browser', arguments: { command: { action: 'snapshot' } } });
                const deniedJoin = await client.callTool({ name: 'session_browser', arguments: {
                    command: { action: 'open', sharedLogin: true },
                } });
                expect(deniedJoin.isError).toBe(true);
                const connect = { action: 'open', sharedLogin: true, initialControl: 'agent' } as const;
                const handed = await user(connect);
                expect(handed.sharedLogin).toBe(true);
                expect(handed.controllerAccountId).toBe(mode === 'owner' ? 'owner' : 'admin');
                expect(handed.control).toBe('agent');
                await user({ action: 'resize', width: 485, height: 720 }, handed.revision);
                const agent = (command: SessionBrowserCommand, revision?: string) => client.callTool({ name: 'session_browser', arguments: { command, revision } });
                expect((await agent({ action: 'resize', width: 900, height: 600 })).isError).toBe(true);
                const navigate = { action: 'navigate', url: origin } as const;
                if (mode === 'managed') await snapshot();
                expect(await agent(navigate)).toMatchObject({ content: [{ text: expect.stringContaining('"snapshotRequired":true') }] });
                expect(visits).toBe(1);
                const premature = { action: 'click', x: 0.5, y: 0.5 } as const;
                expect((await agent(premature)).isError).toBe(true);
                expect((await agent(premature, handed.revision)).isError).toBe(true);
                expect(await snapshot()).toMatchObject({ content: [{ type: 'text' }, { type: 'image', data: expect.stringMatching(/^\/9j/) }] });
                expect((await agent({ action: 'click', x: 0.5, y: 0.5 })).isError).not.toBe(true);
                expect((await agent({ action: 'text', text: '测试' })).isError).not.toBe(true);
                const manual = await user({ action: 'takeover' }, handed.revision);
                expect(manual.tabs[0]?.title).toBe('测试 485');
                expect(await user(connect)).toMatchObject({ control: 'user', revision: manual.revision });
                expect((await agent({ action: 'text', text: 'late' })).isError).toBe(true);
                expect((await snapshot()).isError).toBe(true);
                const view = await user({ action: 'shareView' }, manual.revision);
                expect(await snapshot()).toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('agent-view') }, { type: 'image' }] });
                const edit = await client.callTool({ name: 'session_browser', arguments: {
                    command: { action: 'text', text: 'not allowed' }, revision: view.revision,
                } });
                expect(edit.isError).toBe(true);
                expect(await agent(navigate)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('view_only') }] });
                const taken = await user({ action: 'takeover' }, view.revision);
                expect(await snapshot()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('forbidden') }] });
                const restored = await user({ action: 'handoff' }, taken.revision);
                await snapshot();
                const back = await user({ action: 'takeover' }, restored.revision);
                const next = await user({ action: 'newTab' }, back.revision);
                const renewed = await user({ action: 'handoff' }, next.revision);
                expect(await agent(navigate)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('stale') }] });
                expect((await agent(navigate)).isError).toBe(true);
                expect(await agent(navigate, renewed.revision)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('snapshot_required') }] });
                expect(visits).toBe(1);
                await snapshot();
                expect((await agent(navigate, handed.revision)).isError).toBe(true);
                expect(visits).toBe(1);
                await snapshot();
                expect((await agent(navigate, renewed.revision)).isError).not.toBe(true);
                expect(visits).toBe(2);
                if (mode === 'managed') {
                    const other = new Client({ name: 'another-stdio', version: '1' });
                    try {
                        await other.connect(new StreamableHTTPClientTransport(new URL(bridge.url), {
                            requestInit: { headers: { 'x-happier-browser-client': 'second' } },
                        }));
                        expect((await other.callTool({ name: 'session_browser', arguments: { command: { action: 'snapshot' } } })).isError).not.toBe(true);
                        expect(await agent(premature)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('snapshot_required') }] });
                    } finally { await other.close(); }
                }
                await snapshot();
                expect((await agent({ ...premature, x: 0.1 })).isError).not.toBe(true);
                await expect.poll(() => destinationReady).toBe(true);
                expect((await agent(premature)).isError).toBe(true);
                expect((await agent(premature, renewed.revision)).isError).toBe(true);
                expect((await user(connect)).tabs.at(-1)?.title).not.toBe('clicked');
                await snapshot();
                expect((await agent(premature)).isError).not.toBe(true);
                const final = await user({ action: 'takeover' }, renewed.revision);
                expect(final.tabs.at(-1)?.title).toBe('clicked');
                await user({ action: 'close' }, final.revision);
                expect(await snapshot()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('closed') }] });
                const issued = browserRequests;
                // Simulate identity drift at the mutable MCP client boundary.
                const boundClient: HappyMcpSessionClient = runner;
                boundClient.sessionId = 'other-session';
                expect((await snapshot()).isError).toBe(true);
                expect(browserRequests).toBe(issued);
            } finally {
                await client.close();
                bridge?.stop();
                await machine.shutdown();
                await relay.close();
                env.restore();
                reloadConfiguration();
            }
        });
    });
});
