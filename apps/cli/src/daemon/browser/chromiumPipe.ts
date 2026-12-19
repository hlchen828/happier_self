import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Writable } from 'node:stream';
import { logger } from '@/ui/logger';
import { SOCKET_RPC_PING_INTERVAL_MS } from '@happier-dev/protocol/socketRpc';

export class ChromiumTimeout extends Error {}

export function findChromium(): string | undefined {
    // Host configuration only. On a Mac without a GUI login, desktop Chrome can
    // exit on native dialogs. Never silently substitute it for a pinned shell.
    const configured = process.env.HAPPIER_BROWSER_EXECUTABLE;
    if (configured !== undefined) {
        if (!isAbsolute(configured)) return undefined;
        try {
            accessSync(configured, constants.X_OK);
            return statSync(configured).isFile() ? configured : undefined;
        } catch { return undefined; }
    }
    const paths = process.platform === 'darwin' ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ] : process.platform === 'win32' ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .flatMap(base => base ? [join(base, 'Google/Chrome/Application/chrome.exe'), join(base, 'Microsoft/Edge/Application/msedge.exe')] : [])
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium'];
    return paths.find(path => existsSync(path));
}

type Response = Record<string, unknown>;
type Pending = { resolve: (data: Response) => void; reject: (error: Error) => void };

/** Chromium's private NUL-delimited debugging pipe. No listening port, inherited profile or shell. */
export class ChromiumPipe {
    private sequence = 0;
    private readonly pending = new Map<number, Pending>();
    private readonly listeners = new Map<string, (method: string, data: Response) => void>();
    private readonly pages = new Map<string, {
        popup: (targetId: string, session: string, context: string) => boolean;
        closed: () => void;
    }>();
    private disconnected = false;
    private constructor(private readonly input: Writable, private readonly stop: () => Promise<void>) {}

    static async launch(executable: string, disconnected: () => void): Promise<ChromiumPipe> {
        const profile = await mkdtemp(join(tmpdir(), 'happier-browser-'));
        const child = spawn(executable, [
            '--headless', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-startup-window',
            '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
            // A headless temporary profile must not wait for access to the user's macOS login keychain.
            ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
            '--disable-extensions', '--disable-component-update', '--disable-default-apps', '--disable-breakpad',
        ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
        const closed = new Promise<void>(resolve => child.once('close', () => {
            void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
                logger.warn('[Browser] Unable to remove temporary Chromium profile');
            }).finally(resolve);
        }));
        const pipe = new ChromiumPipe(child.stdio[3] as Writable, async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await closed;
        });
        const failed = () => {
            if (pipe.disconnected) return;
            pipe.disconnected = true;
            disconnected();
            for (const op of pipe.pending.values()) op.reject(new Error('Chromium disconnected'));
            pipe.pending.clear();
            pipe.listeners.clear();
            void pipe.stop();
        };
        child.once('error', failed);
        child.once('exit', failed);
        pipe.input.on('error', failed);
        const output = child.stdio[4] as NodeJS.ReadableStream;
        output.on('error', failed).once('end', failed);
        let buffer = '';
        output.setEncoding('utf8');
        output.on('data', (data: string) => {
            buffer += data;
            let end: number;
            while ((end = buffer.indexOf('\0')) !== -1) {
                const packet = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                try { pipe.receive(JSON.parse(packet)); } catch { failed(); return; }
            }
        });
        try {
            // Register before the first page. A popup can call alert(), postMessage()
            // or close() in its first script, before a later attach could see it.
            await pipe.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] });
            return pipe;
        } catch (error) {
            await pipe.close();
            throw error;
        }
    }

    watchPage(id: string, popup: (targetId: string, session: string, context: string) => boolean, closed: () => void) {
        this.pages.set(id, { popup, closed });
        return () => { this.pages.delete(id); };
    }

    private attached(data: Response) {
        const info = data.targetInfo as Response | undefined;
        const session = data.sessionId;
        if (typeof session !== 'string' || !info || info.type !== 'page' || typeof info.targetId !== 'string') return;
        const { targetId, openerId, browserContextId } = info;
        if (typeof openerId === 'string') {
            if (typeof browserContextId === 'string' && this.pages.get(openerId)?.popup(targetId, session, browserContextId)) return;
            // The opener was retired, belongs to a different context, or had no gesture.
            // Closing while paused inside window.open can freeze the opener too.
            // Hold all requests before releasing the renderer. Never continue a
            // request on this rejected target, even if closing the window is slow.
            if (data.waitingForDebugger) {
                void this.call('Fetch.enable', {}, session).catch(() => logger.warn('[Browser] Window closed during request interception'));
                void this.call('Runtime.runIfWaitingForDebugger', {}, session).catch(() => logger.warn('[Browser] Window closed during resume'));
            }
            void this.call('Target.closeTarget', { targetId }).catch(() => logger.warn('[Browser] Could not close unclaimed window'));
        } else if (data.waitingForDebugger) {
            // Explicit tabs are attached and owned by BrowserTab.create.
            void this.call('Runtime.runIfWaitingForDebugger', {}, session).catch(() => logger.warn('[Browser] Could not resume new tab'));
        }
    }

    private receive(message: Response) {
        if (typeof message.id === 'number') {
            const request = this.pending.get(message.id);
            if (!request) {
                // Only browser-level creation commands return these handles. Even a
                // timed-out creation can succeed in Chrome after its caller is gone.
                const result = message.result as Response | undefined;
                if (!message.sessionId && !message.error && result) {
                    const { targetId, browserContextId } = result;
                    const release = typeof targetId === 'string' ? this.call('Target.closeTarget', { targetId })
                        : typeof browserContextId === 'string' ? this.call('Target.disposeBrowserContext', { browserContextId }) : null;
                    void release?.catch(() => logger.warn('[Browser] Could not release a late Chromium allocation'));
                }
                return;
            }
            this.pending.delete(message.id);
            if (message.error) request.reject(new Error('Chromium rejected command'));
            else request.resolve((message.result as Response) ?? {});
        } else if (typeof message.sessionId === 'string' && typeof message.method === 'string') {
            this.listeners.get(message.sessionId)?.(message.method, (message.params as Response) ?? {});
        } else if (message.method === 'Target.attachedToTarget') {
            this.attached(message.params as Response);
        } else if (message.method === 'Target.detachedFromTarget') {
            const { targetId } = message.params as Response;
            if (typeof targetId === 'string') this.pages.get(targetId)?.closed();
        }
    }
    subscribe(id: string, listener: (method: string, data: Response) => void) {
        this.listeners.set(id, listener);
        return () => { this.listeners.delete(id); };
    }
    call(method: string, params: Response = {}, sessionId?: string, signal?: AbortSignal): Promise<Response> {
        if (this.disconnected || signal?.aborted) return Promise.reject(new Error('Chromium operation cancelled'));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const finish = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
                this.pending.delete(id);
            };
            const cancel = () => { finish(); reject(new Error('Chromium operation cancelled')); };
            // A missing pipe reply must not hold a workspace beyond the viewer's
            // authority renewal. Drop late responses by id, never retry input.
            const timer = setTimeout(() => {
                finish();
                logger.warn(`[Browser] Chromium did not answer ${method}`);
                reject(new ChromiumTimeout(method));
            }, SOCKET_RPC_PING_INTERVAL_MS);
            signal?.addEventListener('abort', cancel, { once: true });
            this.pending.set(id, {
                resolve: data => { finish(); resolve(data); },
                reject: error => { finish(); reject(error); },
            });
            try { this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0'); }
            catch (error) { finish(); reject(error); }
        });
    }
    close() { return this.stop(); }
}
