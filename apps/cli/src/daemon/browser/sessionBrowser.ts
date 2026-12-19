import type { SocketRpcBrowserAuthorization } from '@happier-dev/protocol/socketRpc';
import { randomUUID } from 'node:crypto';
import { SessionBrowserPageActionSchema, SessionBrowserRequestSchema, type SessionBrowserReply } from '@happier-dev/protocol';
import { ChromiumPipe, ChromiumTimeout, findChromium } from './chromiumPipe';
import { BrowserTab } from './browserTab';
import { logger } from '@/ui/logger';

type Context = { pipe: ChromiumPipe; context: string };
type Environment = { ready: Promise<Context>; members: number; sharedBy: string | null };
type Membership = {
    environment: Environment;
    ready: Promise<Workspace>;
    requests: number;
    overdue?: () => void;
    idle?: NodeJS.Timeout;
    expiry?: NodeJS.Timeout;
};

const pauseAfterMs = 5 * 60_000;

function browserIdleTimeoutMs() {
    const value = process.env.HAPPIER_BROWSER_IDLE_TIMEOUT_MINUTES?.trim() || '30';
    if (['0', '5', '15', '30', '60'].includes(value)) return Number(value) * 60_000;
    logger.warn('[Browser] Invalid HAPPIER_BROWSER_IDLE_TIMEOUT_MINUTES; using 30 minutes');
    return 30 * 60_000;
}

function clearIdleTimers(member: Membership) {
    clearTimeout(member.idle);
    clearTimeout(member.expiry);
}
type Workspace = Context & {
    tabs: BrowserTab[];
    page: BrowserTab;
    control: Extract<SessionBrowserReply, { ok: true }>['control'];
    controllerAccountId: string;
    delegatedGrantId?: string;
    revision: string;
    busy?: symbol;
    gestureRevision?: string;
    agentDocument?: symbol;
    switching?: Promise<void>;
    retired?: boolean;
};

// A manual change creates a fresh UUID. Automatic tab changes keep only that
// UUID as a family, so a viewer can catch up after even a short-lived popup.
// No input, including agent actions, is accepted on a previous revision.
function family(revision: string) { return revision.split('.', 1)[0]!; }

function returnTab(ws: Workspace, closing: BrowserTab) {
    return ws.tabs.find(tab => tab.id === closing.opener) ?? ws.tabs[0]!;
}

/** One authenticated machine. Controller identity comes exclusively from the relay. */
export class SessionBrowser {
    private readonly sessions = new Map<string, Membership>();
    private shared: Environment | null = null;
    private pipe: Promise<ChromiumPipe> | null = null;
    private disposed = false;
    private readonly idleTimeoutMs = browserIdleTimeoutMs();

    // Frame reads are the existing viewer heartbeat. Refresh in place on the last
    // accepted request's completion, never on page events, denied input or stale RPCs.
    private armIdleTimers(sessionId: string, member: Membership, ws: Workspace) {
        delete member.overdue;
        const whenIdle = (action: () => void) => {
            if (this.sessions.get(sessionId) !== member) return;
            // A request waiting for tab activation may still fail validation. Defer
            // the deadline, but only a dispatched request earns a fresh interval.
            if (member.requests) member.overdue = action;
            else action();
        };
        if (this.idleTimeoutMs !== pauseAfterMs) {
            if (member.idle) member.idle.refresh();
            else member.idle = setTimeout(() => {
                delete member.idle;
                whenIdle(() => {
                    // Do not release a pressed button or change the agent grant.
                    void ws.page.stopStream().catch(() => logger.warn('[Browser] Could not stop idle screencast'));
                });
            }, pauseAfterMs).unref();
        }
        if (!this.idleTimeoutMs) return;
        if (member.expiry) member.expiry.refresh();
        else member.expiry = setTimeout(() => {
            delete member.expiry;
            whenIdle(() => {
                logger.infoFile('[Browser] Closing idle session browser');
                void this.closeSession(sessionId).catch(() => logger.warn('[Browser] Idle close failed'));
            });
        }, this.idleTimeoutMs).unref();
    }

    private async createContext(executable: string): Promise<Context> {
        if (!this.pipe) {
            const launch = ChromiumPipe.launch(executable, () => {
                if (this.pipe !== launch) return;
                this.pipe = null;
                this.shared = null;
                for (const session of this.sessions.values()) {
                    clearIdleTimers(session);
                    void session.ready.then(ws => ws.tabs.forEach(tab => tab.release()), () => {});
                }
                this.sessions.clear();
            });
            this.pipe = launch;
        }
        const pipe = await this.pipe;
        const { browserContextId: context } = await pipe.call('Target.createBrowserContext', { disposeOnDetach: true });
        if (typeof context !== 'string') throw new Error('Missing isolated Chromium context');
        try {
            await pipe.call('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: context });
            return { pipe, context };
        } catch (error) {
            await pipe.call('Target.disposeBrowserContext', { browserContextId: context });
            throw error;
        }
    }

    private join(executable: string, shared: boolean, actor: SocketRpcBrowserAuthorization, allowAgent: boolean): Membership {
        const { accountId } = actor;
        // Reserve synchronously so concurrent opens share the in-flight creation,
        // and a departing member cannot dispose another member's pending tab.
        const environment = shared && this.shared ? this.shared
            : { ready: this.createContext(executable), members: 0, sharedBy: shared ? accountId : null };
        if (shared) this.shared = environment;
        environment.members++;
        const ready = environment.ready.then(async ({ pipe, context }): Promise<Workspace> => {
            const page = await BrowserTab.create(pipe, context);
            const ws: Workspace = { pipe, context, tabs: [page], page, control: allowAgent ? 'agent' : 'user',
                ...(allowAgent && actor.grantIds[0] ? { delegatedGrantId: actor.grantIds[0] } : {}),
                controllerAccountId: accountId, revision: randomUUID() };
            this.watch(actor.sessionId, ws, page);
            return ws;
        });
        return { environment, ready, requests: 0 };
    }

    private watch(sessionId: string, ws: Workspace, tab: BrowserTab) {
        const removed = () => {
            if (ws.retired || !ws.tabs.includes(tab)) return;
            tab.release();
            ws.tabs = ws.tabs.filter(page => page !== tab);
            if (!ws.tabs.length) void this.closeSession(sessionId);
            else if (ws.page === tab) this.follow(ws, returnTab(ws, tab), false);
            else ws.page.wake();
        };
        tab.watch(ws.context, () => !ws.retired && ws.page === tab && !tab.dialog, child => {
            this.watch(sessionId, ws, child);
            ws.tabs.push(child);
            this.follow(ws, child, true);
        }, removed, reason => {
            const { page, revision } = ws;
            // Named window.open is 'other'. Never follow a child's own script
            // navigation, reload or redirect, even during a click on its opener.
            if (reason !== 'other' && reason !== 'anchorClick' && reason !== 'formSubmissionGet' && reason !== 'formSubmissionPost') return;
            if (ws.retired || ws.gestureRevision !== revision || tab.opener !== page.id || page.dialog) return;
            void page.hasActivation().then(active => {
                if (active && !ws.retired && ws.revision === revision && ws.page === page && !page.dialog && ws.tabs.includes(tab)) {
                    this.follow(ws, tab, false);
                }
            }).catch(() => logger.warn('[Browser] Could not verify window activation'));
        });
    }

    private follow(ws: Workspace, next: BrowserTab, opening: boolean) {
        const previous = ws.page;
        ws.revision = `${family(ws.revision)}.${randomUUID()}`;
        ws.page = next;
        delete ws.busy;
        // Invalidate the old page synchronously. Neither its image nor its pending
        // gesture can cross into the new tab. A self-closing target is already gone.
        if (ws.tabs.includes(previous)) void previous.deactivate().catch(() => logger.warn('[Browser] Could not pause opener'));
        const switching = (opening ? next.resumePopup() : next.activate()).catch(async () => {
            if (ws.retired || ws.page !== next || next.dialog) return;
            logger.warn('[Browser] Could not activate website window');
            if (opening) {
                ws.tabs = ws.tabs.filter(tab => tab !== next);
                this.follow(ws, returnTab(ws, next), false);
                await next.close().catch(() => logger.warn('[Browser] Could not close failed popup'));
            } else {
                next.unresponsive = true;
                next.wake();
            }
        }).finally(() => { if (ws.switching === switching) delete ws.switching; });
        ws.switching = switching;
    }

    private async revoke(ws: Workspace, accountId = ws.controllerAccountId) {
        ws.controllerAccountId = accountId;
        delete ws.delegatedGrantId;
        ws.control = 'user';
        ws.revision = randomUUID();
        const busy = ws.busy;
        delete ws.busy;
        ws.page.interrupt();
        if (ws.page.dialog) return;
        await Promise.all([ws.page.cancelPointer(), busy && ws.page.stopLoading()]);
    }

    onTransportDisconnect() {
        // Keep isolated tabs alive across a reconnect, but never revive a previous
        // agent grant when the machine becomes reachable again.
        for (const pending of this.sessions.values()) {
            void pending.ready.then(ws => this.revoke(ws)).catch(() => logger.warn('[Browser] Chromium closed during disconnect'));
        }
    }

    async closeSession(sessionId: string) {
        const active = this.sessions.get(sessionId);
        if (!active) return;
        this.sessions.delete(sessionId);
        clearIdleTimers(active);
        const pipe = this.pipe;
        const { environment } = active;
        const last = --environment.members === 0;
        // Detach before any await: a join racing the last exit must get fresh storage.
        if (last && this.shared === environment) this.shared = null;
        try {
            // A failed tab setup already closed its target. Even then the last
            // reservation must dispose the underlying context.
            const ws = await active.ready.catch(() => null);
            if (ws) ws.retired = true;
            if (ws && environment.members > 0) {
                await Promise.all(ws.tabs.map(page => page.close()));
            } else {
                ws?.tabs.forEach(page => page.release());
            }
            if (last) {
                const context = await environment.ready;
                await context.pipe.call('Target.disposeBrowserContext', { browserContextId: context.context });
            }
        } catch {
            logger.warn('[Browser] Chrome closed or session cleanup failed');
        } finally {
            if (!this.sessions.size && pipe && this.pipe === pipe) {
                this.pipe = null;
                await pipe.then(browser => browser.close(), () => {});
            }
        }
    }
    async dispose() {
        this.disposed = true;
        // Keep the shared pipe alive until every workspace has released its tabs.
        const pipe = this.pipe;
        this.pipe = null;
        await Promise.all(Array.from(this.sessions.keys(), id => this.closeSession(id)));
        await pipe?.then(browser => browser.close(), () => {});
    }

    async execute(raw: unknown, actor: SocketRpcBrowserAuthorization, signal?: AbortSignal): Promise<SessionBrowserReply> {
        const parsed = SessionBrowserRequestSchema.safeParse(raw);
        if (!parsed.success || this.disposed || signal?.aborted) return { ok: false, error: 'forbidden' };
        const { source, sessionId, command, revision } = parsed.data;
        const { accountId, role, grantIds } = actor;
        if (actor.sessionId !== sessionId || (source === 'user' && role === 'machine')
            || (source === 'agent' && (role !== 'machine' && role !== 'owner' || !SessionBrowserPageActionSchema.safeParse(command).success))) {
            return { ok: false, error: 'forbidden' };
        }
        let pending = this.sessions.get(sessionId);
        const opening = !pending && command.action === 'open';
        if (command.action === 'open') {
            if (command.sharedLogin && (role === 'member' || (this.shared && this.shared.sharedBy !== accountId))) {
                return { ok: false, error: 'forbidden' };
            }
            if (pending && command.sharedLogin && !pending.environment.sharedBy) return { ok: false, error: 'mode-conflict' };
            if (!pending) {
                const executable = findChromium();
                if (!executable) return { ok: false, error: 'unavailable' };
                pending = this.join(executable, command.sharedLogin === true, actor, command.initialControl === 'agent');
                this.sessions.set(sessionId, pending);
            }
        }
        if (!pending) return { ok: false, error: 'closed' };
        if (pending.environment.sharedBy && source === 'user' && (role === 'member' || pending.environment.sharedBy !== accountId)) {
            return { ok: false, error: 'forbidden' };
        }
        const cancelJoin = () => {
            if (this.sessions.get(sessionId) === pending) void this.closeSession(sessionId);
        };
        if (opening) signal?.addEventListener('abort', cancelJoin, { once: true });
        let ws: Workspace;
        try { ws = await pending.ready; } catch {
            if (this.sessions.get(sessionId) === pending) await this.closeSession(sessionId);
            return { ok: false, error: 'failed' };
        } finally {
            if (opening) signal?.removeEventListener('abort', cancelJoin);
        }
        const isCurrent = () => this.sessions.get(sessionId) === pending && !signal?.aborted;
        if (!isCurrent()) return { ok: false, error: 'closed' };
        const observe = command.action === 'open' || command.action === 'frame';
        const takeover = command.action === 'takeover';
        const agentSnapshot = source === 'agent' && command.action === 'snapshot';
        const controller = ws.controllerAccountId === accountId;
        if (source === 'agent' && (role === 'machine' ? !ws.delegatedGrantId || !grantIds.includes(ws.delegatedGrantId) : !controller)) {
            if (ws.control !== 'user') await this.revoke(ws);
            return { ok: false, error: 'forbidden' };
        }
        if (takeover && !controller && command.confirmControllerId !== ws.controllerAccountId) {
            return { ok: false, error: 'forbidden' };
        }
        const permitted = source === 'user' ? controller && (ws.control === 'user' || command.action === 'resize')
            : ws.control === 'agent' || (ws.control === 'agent-view' && agentSnapshot);
        if (!observe && !takeover && !permitted) return { ok: false, error: 'forbidden' };
        const following = (from: string | undefined) => !!from && from !== ws.revision && ws.revision.includes('.') && family(from) === family(ws.revision);
        const catchUp = command.action === 'frame' && following(revision);
        if (!catchUp && command.action !== 'open' && !(agentSnapshot && revision === undefined) && revision !== ws.revision) {
            return { ok: false, error: 'stale' };
        }
        // CDP can hold metric changes until a navigation commits. Tell the viewer to
        // wait for the next idle frame instead of blocking its takeover behind that call.
        const deferResize = command.action === 'resize' && ws.busy && ws.control !== 'user';
        const answering = command.action === 'respondDialog';
        if (answering && command.dialogId !== ws.page.dialog?.id) return { ok: false, error: 'stale' };
        const preempt = answering || command.action === 'recover' || command.action === 'close';
        const exclusive = !observe && !takeover && !deferResize;
        let expected = ws.revision;
        const invalidate = () => {
            expected = ws.revision = randomUUID();
            ws.page.wake();
        };
        let recovering = false;
        const reply = (image: { jpeg?: string; frameId?: string } = {}, editable?: boolean): SessionBrowserReply => {
            if (!isCurrent()) return { ok: false, error: 'stale' };
            if (expected !== ws.revision) {
                // A prompt response rotates its own revision before dispatch. The
                // site may synchronously close that window while handling the answer.
                if (!following(expected) || !(observe || answering || ['click', 'pointer', 'touch', 'key', 'shortcut'].includes(command.action))) {
                    return { ok: false, error: 'stale' };
                }
                image = {};
                editable = undefined;
            }
            return { ok: true, control: ws.control, controllerAccountId: ws.controllerAccountId, revision: ws.revision, url: ws.page.url, ...image,
                ...(pending.environment.sharedBy ? { sharedLogin: true as const } : {}),
                tabs: ws.tabs.map(tab => ({ id: tab.id, title: tab.title, viewport: tab.viewport, recovery: true as const,
                    ...(tab === ws.page && source === 'user' && ws.controllerAccountId === accountId && tab.dialog ? { dialog: tab.dialog } : {}),
                    ...(tab === ws.page && recovering ? { recovering: true as const } : {}),
                    ...(tab.unresponsive ? { unresponsive: true as const } : {}),
                    ...(tab === ws.page && (tab.dialog || tab.unresponsive || deferResize || (observe && ws.busy && ws.control !== 'user')) ? { deferResize: true as const } : {}),
                    ...(tab === ws.page && editable !== undefined ? { editable } : {}) })), activeTab: ws.page.id };
        };
        const tabCommand = command.action === 'switchTab' || command.action === 'closeTab';
        const tabTarget = () => tabCommand && (command.action !== 'closeTab' || ws.tabs.length > 1)
            ? ws.tabs.find(tab => tab.id === command.tab) : undefined;
        if (tabCommand && !tabTarget()) return { ok: false, error: 'forbidden' };
        // A valid viewer catching up or seeing a blocking dialog is still active.
        const statusOnly = catchUp || (exclusive && !preempt && ws.page.dialog && source === 'user');
        if (!statusOnly && exclusive && !preempt && (ws.busy || ws.page.dialog)) return { ok: false, error: 'stale' };
        // A link may commit after the click RPC has already returned. Only Chromium
        // can tell that a new document is now under the old coordinates.
        const document = ws.page.documentIdentity;
        if (source === 'agent' && !agentSnapshot && command.action !== 'navigate' && ws.agentDocument !== document) {
            return { ok: false, error: 'stale' };
        }
        if (takeover && controller && ws.control === 'user') return { ok: false, error: 'stale' };
        pending.requests++;
        const switching = !takeover && command.action !== 'close' && ws.switching;
        const operation = exclusive && !statusOnly && !switching ? Symbol() : undefined;
        if (operation) {
            ws.busy = operation;
            if (command.action === 'click' || (command.action === 'pointer' && command.phase === 'up') ||
                (command.action === 'touch' && command.phase === 'end') ||
                ((command.action === 'key' || command.action === 'shortcut') && command.key === 'Enter')) ws.gestureRevision = ws.revision;
        }
        const cancel = () => {
            if (!operation || ws.busy !== operation || this.sessions.get(sessionId) !== pending) return;
            delete ws.busy;
            ws.page.interrupt();
            if (!ws.page.dialog) {
                void Promise.all([ws.page.cancelPointer(), command.action === 'navigate' && ws.page.stopLoading()])
                    .catch(() => logger.warn('[Browser] Could not cancel interrupted page operation'));
            }
        };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            if (switching) {
                // Protect the wait from expiry. Nothing has been dispatched yet, so
                // recheck the grant, tab and document after activation before acting.
                await switching;
                if (!isCurrent()) return { ok: false, error: 'closed' };
                return await this.execute(parsed.data, actor, signal);
            }
            if (statusOnly) return reply();
            let image: { jpeg?: string; frameId?: string } = {};
            switch (command.action) {
                case 'open': break;
                case 'respondDialog':
                    invalidate();
                    await ws.page.respond(command.accept, command.promptText);
                    break;
                case 'recover':
                    invalidate();
                    await ws.page.recover();
                    break;
                case 'close':
                    await this.closeSession(sessionId);
                    return { ok: true, closed: true, control: 'user', tabs: [], activeTab: '', revision: '', url: '' };
                case 'takeover':
                    // Transfer synchronously before awaiting CDP, so a subsequent takeover
                    // cannot cause the first request to return the successor's revision.
                    const transfer = this.revoke(ws, accountId);
                    expected = ws.revision;
                    await transfer;
                    if (!isCurrent() || expected !== ws.revision) return { ok: false, error: 'stale' };
                    if (!ws.page.dialog) await ws.page.pause();
                    break;
                case 'shareView': case 'handoff':
                    // Publish the grant only after all fallible work. An aborted or
                    // superseded handoff must never grant even temporary access.
                    await ws.page.pause();
                    await ws.page.info();
                    if (!isCurrent() || expected !== ws.revision) return { ok: false, error: 'stale' };
                    if (ws.page.dialog || ws.page.unresponsive) return reply();
                    ws.delegatedGrantId = grantIds[0];
                    ws.control = command.action === 'shareView' ? 'agent-view' : 'agent';
                    invalidate();
                    return reply();
                case 'newTab': {
                    const next = await BrowserTab.create(ws.pipe, ws.context);
                    // Until adoption the request owns the new CDP target, including on
                    // cancellation, workspace replacement or a failed screencast pause.
                    try {
                        if (isCurrent() && expected === ws.revision) await ws.page.deactivate();
                        if (!isCurrent() || expected !== ws.revision) return { ok: false, error: 'stale' };
                        invalidate();
                        this.watch(sessionId, ws, next);
                        ws.tabs.push(next);
                        ws.page = next;
                    } finally {
                        if (ws.page !== next) await next.close();
                    }
                    break;
                }
                case 'switchTab': case 'closeTab': {
                    await ws.page.deactivate();
                    // A background tab can close itself without changing the selection.
                    const next = tabTarget();
                    if (!isCurrent() || expected !== ws.revision || !next) return { ok: false, error: 'stale' };
                    // No await between revision rotation and publishing the selected tab.
                    invalidate();
                    if (command.action === 'closeTab') {
                        ws.tabs = ws.tabs.filter(tab => tab !== next);
                        if (ws.page === next) ws.page = returnTab(ws, next);
                        await next.close();
                    } else ws.page = next;
                    if (!isCurrent() || expected !== ws.revision) return { ok: false, error: 'stale' };
                    await ws.page.activate();
                    break;
                }
                case 'frame': {
                    const { recovering: restarted, ...pixels } = await ws.page.read(command.after, signal, controller);
                    recovering = !!restarted;
                    image = pixels;
                    break;
                }
                case 'snapshot': image = { jpeg: await ws.page.snapshot() }; break;
                default: if (!deferResize) await ws.page.act(command, () => isCurrent() && expected === ws.revision, signal);
            }
            if (!isCurrent() || expected !== ws.revision) return reply();
            const checkFocus = source === 'user' && (command.action === 'click' || (command.action === 'touch' && command.phase === 'end'));
            const editable = checkFocus && !ws.page.dialog ? await ws.page.focusedEditor() : undefined;
            if (!opening && !deferResize && !(command.action === 'pointer' && command.phase === 'move')) await ws.page.info();
            if (agentSnapshot) {
                if (ws.page.documentIdentity !== document) return { ok: false, error: 'stale' };
                if (isCurrent() && expected === ws.revision) ws.agentDocument = document;
            }
            return reply(image, editable);
        } catch (error) {
            if (!isCurrent() || expected !== ws.revision) return reply();
            if (error instanceof ChromiumTimeout && command.action !== 'newTab') {
                ws.page.unresponsive = true;
                ws.page.wake();
                if (command.action === 'navigate') void ws.page.stopLoading().catch(() => logger.warn('[Browser] Could not stop timed out navigation'));
            }
            if (source === 'user' && (ws.page.dialog || ws.page.unresponsive)) return reply();
            return { ok: false, error: 'failed' };
        } finally {
            signal?.removeEventListener('abort', cancel);
            if (operation && ws.busy === operation) delete ws.busy;
            pending.requests--;
            if (this.sessions.get(sessionId) === pending) {
                if (!switching) this.armIdleTimers(sessionId, pending, ws);
                else if (!pending.requests && pending.overdue) {
                    const overdue = pending.overdue;
                    delete pending.overdue;
                    overdue();
                }
            }
        }
    }
}
