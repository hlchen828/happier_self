import { randomUUID } from 'node:crypto';
import { SOCKET_RPC_PING_INTERVAL_MS } from '@happier-dev/protocol/socketRpc';
import type { SessionBrowserDialog, SessionBrowserInteraction, SessionBrowserPageAction } from '@happier-dev/protocol';
import { ChromiumTimeout, type ChromiumPipe } from './chromiumPipe';
import { logger } from '@/ui/logger';

const initialViewport = { width: 1280, height: 800 };
const image = { format: 'jpeg', quality: 70 };

export class BrowserTab {
    readonly id = randomUUID();
    title = '';
    viewport = initialViewport;
    private touching = false;
    private dragging = false;
    private resizing?: Promise<void>;
    private readonly skippedAcks: number[] = [];
    url = 'about:blank';
    private readonly waiters = new Set<() => void>();
    private frame: { jpeg: string; frameId: string; ack?: number } | undefined;
    private casting?: symbol;
    private deactivating = false;
    private operations = new AbortController();
    private repaintPending = false;
    private restartPending = false;
    private announcedDialog?: string;
    dialog?: SessionBrowserDialog;
    unresponsive = false;
    private committedLoader?: string;
    // History changes and BFCache restores can reuse a loader. Neither is a new tab.
    private document = Symbol();
    get documentIdentity() { return this.document; }
    private committing?: { frameId: string; finish: () => void };
    private readonly unsubscribe: () => void;
    private unwatch?: () => void;
    private windowGesture = false;
    private onRetarget?: (reason: unknown) => void;

    private constructor(private readonly pipe: ChromiumPipe, private readonly targetId: string, private readonly session: string, readonly opener?: string) {
        this.unsubscribe = pipe.subscribe(session, (method, data) => {
            if (method === 'Page.windowOpen') {
                // Headless Shell may create a target even for an unsolicited script popup.
                this.windowGesture = data.userGesture === true;
            } else if (method === 'Page.frameRequestedNavigation' && data.frameId === this.targetId && data.disposition === 'currentTab') {
                // A named window can be navigated by its opener without creating a target.
                this.onRetarget?.(data.reason);
            } else if (method === 'Page.javascriptDialogOpening') {
                const type = data.type;
                if (type !== 'alert' && type !== 'confirm' && type !== 'prompt' && type !== 'beforeunload') return;
                let origin = 'null';
                try { origin = new URL(String(data.url)).origin; } catch { /* opaque origin */ }
                this.dialog = { id: randomUUID(), type, origin, message: String(data.message ?? ''),
                    ...(type === 'prompt' && typeof data.defaultPrompt === 'string' ? { defaultPrompt: data.defaultPrompt } : {}) };
                // Chrome holds the triggering input until the native dialog is answered.
                // Release its waiter, not the dialog: only a human may choose the result.
                this.interrupt();
            } else if (method === 'Page.javascriptDialogClosed') {
                this.dialog = undefined;
                this.repaintPending = true;
                this.wake();
            } else if (method === 'Inspector.targetCrashed') {
                this.unresponsive = true;
                this.interrupt();
            } else if (method === 'Page.navigatedWithinDocument' && data.frameId === this.targetId) {
                this.document = Symbol();
            } else if (method === 'Page.frameNavigated') {
                const frame = data.frame as { parentId?: string; loaderId?: string };
                if (frame && !frame.parentId) {
                    this.repaintPending = true;
                    this.document = Symbol();
                    this.committedLoader = frame.loaderId;
                    this.committing?.finish();
                }
            } else if (method === 'Page.frameStoppedLoading' && this.committing?.frameId === data.frameId) {
                this.committing?.finish();
            }
            if (method === 'Page.screencastFrame' && this.casting && typeof data.data === 'string' && typeof data.sessionId === 'number') {
                // Chromium can send multiple frames before the first ACK. Deliver just the newest,
                // but return every credit on the next read or continuous motion eventually stalls.
                this.repaintPending = false;
                if (this.frame?.ack !== undefined) this.skippedAcks.push(this.frame.ack);
                this.frame = { jpeg: data.data, frameId: randomUUID(), ack: data.sessionId };
                this.wake();
            }
        });
    }
    static async create(pipe: ChromiumPipe, browserContextId: string) {
        const { targetId } = await pipe.call('Target.createTarget', { url: 'about:blank', browserContextId });
        if (typeof targetId !== 'string') throw new Error('Missing target');
        let page: BrowserTab | undefined;
        try {
            const { sessionId } = await pipe.call('Target.attachToTarget', { targetId, flatten: true });
            if (typeof sessionId !== 'string') throw new Error('Missing page session');
            page = new BrowserTab(pipe, targetId, sessionId);
            await page.call('Page.enable');
            await page.activate();
            return page;
        } catch (error) {
            page?.release();
            await pipe.call('Target.closeTarget', { targetId });
            throw error;
        }
    }
    async hasActivation() {
        // A delayed window.open can still be a user gesture after the input RPC
        // has finished. Use Chromium's activation lifetime, never a local timer.
        const { result } = await this.call('Runtime.evaluate', {
            expression: 'navigator.userActivation.isActive', throwOnSideEffect: true, returnByValue: true,
        });
        return (result as { value?: unknown })?.value === true;
    }
    watch(context: string, accept: () => boolean, opened: (tab: BrowserTab) => void, closed: () => void, retarget: (reason: unknown) => void) {
        this.onRetarget = retarget;
        this.unwatch = this.pipe.watchPage(this.targetId, (targetId, session, browserContextId) => {
            const gesture = this.windowGesture;
            this.windowGesture = false;
            if (!gesture || context !== browserContextId || this.deactivating || !accept()) return false;
            const tab = new BrowserTab(this.pipe, targetId, session, this.id);
            tab.viewport = this.viewport;
            opened(tab);
            return true;
        }, closed);
    }
    async resumePopup() {
        // Preserve the actual target including POST bodies, opener relationships and
        // about:blank windows populated by the opening page. Never replay the URL.
        // With noopener Chrome defers even Page.enable's reply until resumed.
        // Queue both commands in order before waiting for either response.
        await Promise.all([this.pipe.call('Page.enable', {}, this.session),
            this.pipe.call('Runtime.runIfWaitingForDebugger', {}, this.session)]);
        if (!this.dialog) await this.activate();
    }
    private call(method: string, params?: Record<string, unknown>) {
        return this.pipe.call(method, params, this.session, this.operations.signal);
    }
    interrupt() {
        this.operations.abort();
        this.operations = new AbortController();
        this.committing?.finish();
        this.wake();
    }
    async respond(accept: boolean, promptText?: string) {
        const current = this.dialog;
        if (!current) throw new Error('Dialog already closed');
        // A subsequent dialog may open synchronously before this response arrives.
        await this.pipe.call('Page.handleJavaScriptDialog', { accept,
            ...(current.type === 'prompt' && accept && promptText !== undefined ? { promptText } : {}) }, this.session);
        if (this.dialog === current) this.dialog = undefined;
        if (!this.dialog) await Promise.all([this.cancelPointer(), this.prepareSurface()]);
        this.wake();
    }
    async recover() {
        this.interrupt();
        if (this.dialog) return;
        await Promise.all([this.stopLoading(), this.pause(), this.activate()]);
        this.unresponsive = false;
        this.restartPending = false;
    }
    private setViewport(viewport: typeof initialViewport) {
        return this.call('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
    }
    private async prepareSurface() {
        // Headless Chrome can background the renderer and revert to the host
        // window's cropped surface after a native dialog, even after bringToFront.
        await Promise.all([this.call('Emulation.setFocusEmulationEnabled', { enabled: true }), this.setViewport(this.viewport)]);
    }
    async activate() {
        await this.call('Page.bringToFront');
        await this.prepareSurface();
    }
    async deactivate() {
        this.deactivating = true;
        this.interrupt();
        try {
            await Promise.all([this.pause(), this.call('Emulation.setFocusEmulationEnabled', { enabled: false })]);
        } finally { this.deactivating = false; }
    }
    wake() { for (const waiter of this.waiters) waiter(); }
    async cancelPointer() {
        if (this.touching) {
            this.touching = false;
            await this.call('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
        }
        if (!this.dragging) return;
        this.dragging = false;
        await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: -1, y: -1, button: 'left', buttons: 0, clickCount: 0 });
    }
    async pause() {
        await Promise.all([this.cancelPointer(), this.stopStream()]);
    }
    async stopStream() {
        this.skippedAcks.length = 0;
        this.wake();
        this.frame = undefined;
        if (!this.casting) return;
        this.casting = undefined;
        await this.call('Page.stopScreencast');
    }
    release() { this.unwatch?.(); this.unsubscribe(); this.interrupt(); this.operations.abort(); }
    async close() {
        this.release();
        await this.pipe.call('Target.closeTarget', { targetId: this.targetId });
    }
    async info() {
        const { targetInfo } = await this.pipe.call('Target.getTargetInfo', { targetId: this.targetId });
        const info = targetInfo as { url?: string; title?: string };
        this.url = info?.url ?? '';
        this.title = info?.title ?? '';
    }
    async snapshot() {
        const { data } = await this.call('Page.captureScreenshot', image);
        if (typeof data !== 'string') throw new Error('Snapshot unavailable');
        return data;
    }
    // CDP only receives frame ACKs when a viewer asks for the next image. This bounds
    // in-flight images and stops the pipeline when the last visible viewer leaves.
    private async startStream() {
        const stream = this.casting = Symbol();
        const lifetime = this.operations.signal;
        try {
            await this.prepareSurface();
            if (!lifetime.aborted && this.casting === stream) await this.call('Page.startScreencast', image);
        }
        catch (error) { if (this.casting === stream) this.casting = undefined; throw error; }
    }
    private wait(signal?: AbortSignal) {
        return new Promise<void>(resolve => {
            const finish = () => {
                clearTimeout(timer);
                this.waiters.delete(finish);
                signal?.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, SOCKET_RPC_PING_INTERVAL_MS);
            this.waiters.add(finish);
            signal?.addEventListener('abort', finish, { once: true });
        });
    }
    async read(after: string, signal?: AbortSignal, controller = true): Promise<{ jpeg?: string; frameId?: string; recovering?: true }> {
        if (signal?.aborted || this.deactivating) return {};
        const restarting = this.restartPending;
        const lifetime = this.operations.signal;
        const cancelled = () => lifetime.aborted || signal?.aborted;
        try {
            if (this.dialog || this.unresponsive) {
                if (controller && this.dialog && this.announcedDialog !== this.dialog.id) {
                    this.announcedDialog = this.dialog.id;
                    return {};
                }
                // The opening event wakes the outstanding viewer. Keep subsequent reads
                // heartbeat paced until the controller answers or recovers the tab.
                await this.wait(signal);
                return {};
            }
            if ((!after || restarting) && this.casting) await this.stopStream();
            // The panel can request a resize while a reconnect awaits stopScreencast.
            // Apply only committed metrics when preparing the replacement stream.
            if (this.resizing) await this.resizing;
            if (cancelled()) return {};
            const starting = !this.casting;
            if (starting) await this.startStream();
            else if (this.frame?.ack !== undefined && this.frame.frameId === after) {
                const credits = [...this.skippedAcks.splice(0), this.frame.ack];
                // An ACK returns compositor credit, not ownership of the pixels.
                // A slower viewer still needs this frame even on a static page.
                delete this.frame.ack;
                await Promise.all(credits.map(sessionId => this.call('Page.screencastFrameAck', { sessionId })));
            }
            if (cancelled() || !this.casting) return {};
            if (!starting && (!this.frame || this.frame.frameId === after)) await this.wait(signal);
            if (cancelled() || !this.casting) return {};
            if (this.frame && this.frame.frameId !== after) {
                this.restartPending = false;
                return { jpeg: this.frame.jpeg, frameId: this.frame.frameId };
            }
            // A static document need not emit a screencast frame. Seed the viewer once;
            // only rebuild an established stream if a paint was expected but never arrived.
            if (!starting && !this.repaintPending) return {};
            this.repaintPending = false;
            if (!starting) {
                // Renew authority before restarting: a second heartbeat spent inside
                // this read would consume the entire Web RPC deadline.
                logger.warn('[Browser] Restarting silent screencast after page activity');
                this.restartPending = true;
                return { recovering: true };
            }
            const stream = this.casting;
            const jpeg = await this.snapshot();
            if (cancelled() || this.casting !== stream) return {};
            this.restartPending = false;
            return { jpeg, frameId: randomUUID() };
        } catch (error) {
            if (cancelled()) return {};
            if (!(error instanceof ChromiumTimeout)) logger.warn('[Browser] Could not capture browser frame');
            this.restartPending = !restarting;
            if (this.restartPending) return { recovering: true };
            this.unresponsive = true;
            return {};
        }
    }
    async stopLoading() {
        this.committing?.finish();
        await this.call('Page.stopLoading');
    }
    async focusedEditor() {
        // Return a boolean only, never the field value, selection, or page-supplied script.
        const { result } = await this.call('Runtime.evaluate', {
            expression: `(() => {
                let el = document.activeElement;
                while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
                return !!el && !el.readOnly && !el.disabled && (el.isContentEditable ||
                    el.tagName === 'TEXTAREA' || el.tagName === 'IFRAME' || (el.tagName === 'INPUT' && ['text','email','url','tel','search','password','number'].includes(el.type)));
            })()`, returnByValue: true, throwOnSideEffect: true,
        });
        return (result as { value?: unknown })?.value === true;
    }
    async act(command: SessionBrowserPageAction | SessionBrowserInteraction, isCurrent: () => boolean, signal?: AbortSignal) {
        const { width, height } = this.viewport;
        if (command.action !== 'snapshot' && !(command.action === 'pointer' && command.phase === 'move')) this.repaintPending = true;
        switch (command.action) {
            case 'resize': {
                if (command.width === width && command.height === height) break;
                this.resizing = (async () => {
                    await this.stopStream();
                    if (!isCurrent()) return;
                    const viewport = { width: command.width, height: command.height };
                    try { await this.setViewport(viewport); }
                    catch (error) {
                        // Cancellation drops our reply, not the already-issued CDP mutation.
                        if (!this.dialog && !this.operations.signal.aborted) await this.setViewport(this.viewport);
                        throw error;
                    }
                    this.viewport = viewport;
                })();
                try { await this.resizing; } finally { this.resizing = undefined; }
                break;
            }
            case 'touch': {
                if (command.phase === 'start' && this.touching) await this.cancelPointer();
                if (!isCurrent() || (command.phase !== 'start' && !this.touching)) break;
                const type = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' }[command.phase];
                this.touching = command.phase === 'start' || command.phase === 'move';
                await this.call('Input.dispatchTouchEvent', { type, touchPoints: this.touching
                    ? [{ x: command.x * (width - 1), y: command.y * (height - 1) }] : [] });
                break;
            }
            case 'pointer': {
                if (command.phase === 'cancel') return this.cancelPointer();
                if (command.phase === 'up' && !this.dragging) break;
                if (command.phase === 'down') this.dragging = true;
                if (command.phase === 'up') this.dragging = false;
                const moving = command.phase === 'move';
                await this.call('Input.dispatchMouseEvent', {
                    type: moving ? 'mouseMoved' : command.phase === 'down' ? 'mousePressed' : 'mouseReleased',
                    x: command.x * (width - 1), y: command.y * (height - 1),
                    button: moving && !this.dragging ? 'none' : 'left', buttons: this.dragging ? 1 : 0,
                    clickCount: moving ? 0 : command.count ?? 1,
                });
                break;
            }
            case 'wheel': case 'scroll': {
                const { deltaX, deltaY } = command;
                const { x, y } = command.action === 'wheel' ? command : { x: 0.5, y: 0.5 };
                await this.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x * (width - 1), y: y * (height - 1), deltaX, deltaY });
                break;
            }
            case 'navigate': {
                const { errorText, frameId, loaderId } = await this.call('Page.navigate', { url: command.url });
                if (errorText || !isCurrent()) throw new Error('Navigation failed');
                // Chromium acknowledges navigation before the new document is attached.
                // Wait for its main-frame commit, not page load, before allowing a snapshot.
                if (typeof frameId === 'string' && typeof loaderId === 'string' && this.committedLoader !== loaderId) {
                    await new Promise<void>(resolve => {
                        const finish = () => {
                            clearTimeout(timer);
                            this.committing = undefined;
                            signal?.removeEventListener('abort', finish);
                            resolve();
                        };
                        const timer = setTimeout(() => {
                            finish();
                            logger.warn('[Browser] Navigation commit did not arrive');
                        }, SOCKET_RPC_PING_INTERVAL_MS);
                        this.committing = { frameId, finish };
                        signal?.addEventListener('abort', finish, { once: true });
                    });
                    if (this.committedLoader !== loaderId) throw new Error('Navigation superseded');
                }
                break;
            }
            case 'back': case 'forward': {
                const history = await this.call('Page.getNavigationHistory');
                const entry = (history.entries as { id: number }[])[Number(history.currentIndex) + (command.action === 'back' ? -1 : 1)];
                if (entry && isCurrent()) await this.call('Page.navigateToHistoryEntry', { entryId: entry.id });
                break;
            }
            case 'reload': await this.call('Page.reload'); break;
            case 'click': {
                const pointer = { x: command.x * (width - 1), y: command.y * (height - 1), button: 'left', clickCount: 1 };
                await Promise.all(['mousePressed', 'mouseReleased'].map(type => this.call('Input.dispatchMouseEvent', { ...pointer, type })));
                break;
            }
            case 'text': await this.call('Input.insertText', { text: command.text }); break;
            case 'shortcut': case 'key': {
                const code = { Enter: 13, Tab: 9, Backspace: 8, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
                    Home: 36, End: 35, Delete: 46, PageUp: 33, PageDown: 34, a: 65, y: 89, z: 90 }[command.key];
                const modifiers = command.action === 'shortcut' ? command.modifiers : 0;
                const edit = command.key === 'a' ? 'selectAll' : command.key === 'y' || (modifiers & 8) ? 'redo' : 'undo';
                await Promise.all(['keyDown', 'keyUp'].map(type => this.call('Input.dispatchKeyEvent', {
                    type, key: command.key, modifiers, windowsVirtualKeyCode: code,
                    code: command.key.length === 1 ? `Key${command.key.toUpperCase()}` : command.key,
                    ...(type === 'keyDown' && command.key.length === 1 && (modifiers & 6) ? { commands: [edit] } : {}),
                    ...(type === 'keyDown' && command.key === 'Enter' ? { text: '\r' } : {}),
                })));
                break;
            }
        }
    }
}
