import { Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { SOCKET_RPC_PING_INTERVAL_MS } from '@happier-dev/protocol/socketRpc';
import { BrowserTab } from './browserTab';
import { SessionBrowser } from './sessionBrowser';
import { ChromiumPipe, findChromium } from './chromiumPipe';

// Drive the actual NUL-delimited pipe at the child-process boundary, including a
// compositor which acks start but never emits another frame.
function chromium() {
    const requests: string[] = [];
    const packets: { id: number; method: string; params: Record<string, unknown> }[] = [];
    const hold = new Set<string>();
    const input = new Writable({ write(chunk, _encoding, done) {
        const { id, method, params } = JSON.parse(chunk.toString().slice(0, -1));
        packets.push({ id, method, params });
        requests.push(method);
        if (!hold.has(method)) receive({ id, result: method === 'Target.createBrowserContext'
            ? { browserContextId: 'context' } : { targetId: 't', sessionId: 's', data: 'snapshot' } });
        done();
    } });
    const pipe: ChromiumPipe = Reflect.construct(ChromiumPipe, [input, async () => {}]);
    const receive = (packet: object) => Reflect.get(pipe, 'receive').call(pipe, packet);
    const frame = (data: string) => receive({ method: 'Page.screencastFrame', sessionId: 's', params: { data, sessionId: 1 } });
    return { pipe, packets, frame, hold, receive, count: (name: string) => requests.filter(method => method === name).length };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('honors an explicit headless executable without silently falling back to desktop Chrome', () => {
    vi.stubEnv('HAPPIER_BROWSER_EXECUTABLE', process.execPath);
    expect(findChromium()).toBe(process.execPath);
    for (const path of ['relative/chrome', process.cwd(), `${process.execPath}.missing`]) {
        vi.stubEnv('HAPPIER_BROWSER_EXECUTABLE', path);
        expect(findChromium()).toBeUndefined();
    }
});

async function idleBrowser(minutes?: string) {
    vi.useFakeTimers();
    vi.stubEnv('HAPPIER_BROWSER_IDLE_TIMEOUT_MINUTES', minutes);
    vi.stubEnv('HAPPIER_BROWSER_EXECUTABLE', process.execPath);
    const chrome = chromium();
    const browser = new SessionBrowser();
    // Replace only the subprocess pipe; use the real create/join/close lifecycle.
    Reflect.set(browser, 'pipe', Promise.resolve(chrome.pipe));
    const actor = { v: 1 as const, role: 'owner' as const, sessionId: 's', machineId: 'm', accountId: 'owner', grantIds: [] };
    const opened = await browser.execute({ sessionId: 's', source: 'user', command: { action: 'open', initialControl: 'agent' } }, actor);
    if (!opened.ok) throw new Error(opened.error);
    const run = (command: object, source = 'user', revision = opened.revision) =>
        browser.execute({ sessionId: 's', source, revision, command }, actor);
    return { browser, chrome, run, actor };
}

function attachPopup(chrome: ReturnType<typeof chromium>) {
    chrome.receive({ method: 'Page.windowOpen', sessionId: 's', params: { userGesture: true } });
    chrome.receive({ method: 'Target.attachedToTarget', params: { sessionId: 'child', waitingForDebugger: true,
        targetInfo: { type: 'page', browserContextId: 'context', targetId: 'popup', openerId: 't' } } });
}

it('keeps the last tab if its opener disappears during tab close', async () => {
    const { browser, chrome, run } = await idleBrowser();
    const manual = await run({ action: 'takeover' });
    if (!manual.ok) throw new Error(manual.error);
    attachPopup(chrome);
    const popup = await run({ action: 'open' });
    if (!popup.ok) throw new Error(popup.error);
    expect(popup.tabs).toHaveLength(2);
    await run({ action: 'frame', after: '' }, 'user', popup.revision);
    chrome.hold.add('Page.stopScreencast');
    const closing = run({ action: 'closeTab', tab: popup.activeTab }, 'user', popup.revision);
    await vi.advanceTimersByTimeAsync(0);
    const stop = chrome.packets.find(p => p.method === 'Page.stopScreencast')!;
    chrome.receive({ method: 'Target.detachedFromTarget', params: { targetId: 't' } });
    chrome.receive({ id: stop.id, result: {} });
    expect(await closing).toMatchObject({ error: 'stale' });
    expect(chrome.count('Target.closeTarget')).toBe(0);
    expect(await run({ action: 'open' })).toMatchObject({ activeTab: popup.activeTab });
    await browser.dispose();
});

it.each([500, 1500])('does not renew a rejected tab switch when activation takes %i ms', async delay => {
    const { browser, chrome, run } = await idleBrowser();
    const manual = await run({ action: 'takeover' });
    if (!manual.ok) throw new Error(manual.error);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1000);
    chrome.hold.add('Page.bringToFront');
    attachPopup(chrome);
    await vi.advanceTimersByTimeAsync(0);
    const activate = chrome.packets.at(-1)!;
    expect(activate.method).toBe('Page.bringToFront');
    // Use the current selection without sending another viewer heartbeat.
    const { revision } = await Reflect.get(browser, 'sessions').get('s').ready;
    const switching = run({ action: 'switchTab', tab: manual.activeTab }, 'user', revision);
    await vi.advanceTimersByTimeAsync(delay);
    chrome.receive({ method: 'Target.detachedFromTarget', params: { targetId: 't' } });
    chrome.receive({ id: activate.id, result: {} });
    expect(await switching).toMatchObject({ error: 'forbidden' });
    await vi.advanceTimersByTimeAsync(Math.max(0, 1000 - delay));
    expect(chrome.count('Target.disposeBrowserContext')).toBe(1);
    await browser.dispose();
});

it('protects an agent snapshot waiting for the opener to reactivate across idle expiry', async () => {
    const { browser, chrome, actor } = await idleBrowser();
    attachPopup(chrome);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1000);
    chrome.hold.add('Page.bringToFront');
    chrome.receive({ method: 'Target.detachedFromTarget', params: { targetId: 'popup' } });
    const restore = chrome.packets.at(-1)!;
    expect(restore.method).toBe('Page.bringToFront');
    const shot = browser.execute({ sessionId: 's', source: 'agent', command: { action: 'snapshot' } }, actor);
    await vi.advanceTimersByTimeAsync(2000);
    expect(chrome.count('Page.captureScreenshot')).toBe(0);
    chrome.receive({ id: restore.id, result: {} });
    expect(await shot).toMatchObject({ ok: true, jpeg: 'snapshot' });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(chrome.count('Target.disposeBrowserContext')).toBe(1);
    await browser.dispose();
});

it.each([['60', 60], ['bad', 30]] as const)('does not renew idle setting %s for rejected tab requests', async (value, minutes) => {
    const { browser, chrome, run } = await idleBrowser(value);
    const manual = await run({ action: 'takeover' });
    if (!manual.ok) throw new Error(manual.error);
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
    for (const command of [{ action: 'switchTab', tab: 'gone' }, { action: 'closeTab', tab: manual.activeTab }]) {
        expect(await run(command, 'user', manual.revision)).toMatchObject({ error: 'forbidden' });
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.count('Target.disposeBrowserContext')).toBe(1);
    await browser.dispose();
});

it('stops casting after five idle minutes, resumes on demand and gives the agent a fresh 30 minutes', async () => {
    const { browser, chrome, run } = await idleBrowser();
    const frame = { action: 'frame', after: '' };
    expect(await run(frame)).toMatchObject({ jpeg: 'snapshot' });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(chrome.count('Page.stopScreencast')).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.count('Page.stopScreencast')).toBe(1);
    expect(await run(frame)).toMatchObject({ jpeg: 'snapshot' });
    expect(chrome.count('Page.startScreencast')).toBe(2);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(await run({ action: 'snapshot' }, 'agent')).toMatchObject({ jpeg: 'snapshot' });
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(await run({ action: 'text', text: 'still working' }, 'agent')).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(await run(frame, 'user', 'stale')).toMatchObject({ error: 'stale' });
    expect(chrome.count('Target.disposeBrowserContext')).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run(frame)).toEqual({ ok: false, error: 'closed' });
    expect(chrome.count('Target.disposeBrowserContext')).toBe(1);
    await browser.dispose();
});

it('does not expire an in-flight agent snapshot and counts from completion', async () => {
    const { browser, chrome, run } = await idleBrowser('15');
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1000);
    chrome.hold.add('Page.captureScreenshot');
    const shot = run({ action: 'snapshot' }, 'agent');
    await vi.advanceTimersByTimeAsync(2000);
    const packet = chrome.packets.at(-1)!;
    expect(packet.method).toBe('Page.captureScreenshot');
    chrome.receive({ id: packet.id, result: { data: 'late' } });
    expect(await shot).toMatchObject({ jpeg: 'late' });
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(chrome.count('Target.disposeBrowserContext')).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.count('Target.disposeBrowserContext')).toBe(1);
    await browser.dispose();
});

it.each([['0', 120], ['60', 59], ['bad', 29]] as const)('honors idle setting %s and cancels timers on manual close', async (value, elapsed) => {
    const { browser, chrome, run } = await idleBrowser(value);
    await run({ action: 'frame', after: '' });
    await vi.advanceTimersByTimeAsync(elapsed * 60_000);
    expect(chrome.count('Page.stopScreencast')).toBe(1);
    const manual = await run({ action: 'takeover' });
    if (!manual.ok) throw new Error(manual.error);
    expect(await run({ action: 'close' }, 'user', manual.revision)).toMatchObject({ closed: true });
    expect(vi.getTimerCount()).toBe(0);
    await browser.dispose();
});

it('shows a fresh snapshot without a first frame, restarts stalled casting after interaction and avoids idle screenshots', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    const read = tab.read('');
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    const first = await read;
    expect(first).toMatchObject({ jpeg: 'snapshot', frameId: expect.any(String) });
    chrome.frame('live');
    const live = await tab.read(first.frameId!);
    expect(live.jpeg).toBe('live');
    const idle = tab.read(live.frameId!);
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    expect((await idle).jpeg).toBeUndefined();
    expect(chrome.count('Page.captureScreenshot')).toBe(1);
    const after = tab.read(live.frameId!);
    await tab.act({ action: 'reload' }, () => true);
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    expect(await after).toMatchObject({ recovering: true });
    expect((await tab.read(live.frameId!)).jpeg).toBe('snapshot');
    expect(chrome.count('Page.startScreencast')).toBeGreaterThan(1);
    tab.release();
});

it('announces a dialog opening between reads immediately, then waits for a decision without a hot loop', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    chrome.receive({ method: 'Page.javascriptDialogOpening', sessionId: 's', params: { type: 'beforeunload', message: 'Leave?', url: 'https://example.org/private' } });
    void tab.read('last', undefined, false); // A non-controller cannot consume the notification.
    let replies = 0;
    void tab.read('last').then(() => replies++);
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toBe(1);
    expect(tab.dialog).toMatchObject({ type: 'beforeunload', origin: 'https://example.org' });
    void tab.read('last').then(() => replies++);
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toBe(1);
    await tab.respond(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toBe(2);
    tab.release();
});

it('recovers after a transient first screenshot stall without retrying input', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    chrome.hold.add('Page.captureScreenshot');
    const read = tab.read('');
    await vi.advanceTimersByTimeAsync(1);
    chrome.hold.clear();
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    // Renew the machine RPC instead of stacking another heartbeat on the same read.
    expect(await read).toMatchObject({ recovering: true });
    expect(await tab.read('')).toMatchObject({ jpeg: 'snapshot' });
    expect(chrome.count('Page.startScreencast')).toBe(2);
    tab.release();
});

it('settles a missing CDP response and discards its pending entry', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    chrome.hold.add('Input.insertText');
    let rejected = false;
    const wait = tab.act({ action: 'text', text: 'a' }, () => true).catch(() => { rejected = true; });
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    expect(rejected).toBe(true);
    expect(Reflect.get(chrome.pipe, 'pending').size).toBe(0);
    await wait;
    tab.release();
});

it('keeps the newest paint available to a slower viewer after returning its credit once', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    const first = await tab.read('');
    chrome.frame('latest');
    const fast = await tab.read(first.frameId!);
    const idle = tab.read(fast.frameId!);
    const slow = tab.read(first.frameId!);
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    expect(await slow).toEqual(fast);
    expect(await idle).toEqual({});
    expect(chrome.count('Page.screencastFrameAck')).toBe(1);
    tab.release();
});

it('clears a held button when a dialog interrupts a drag', async () => {
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    const point = { action: 'pointer', x: 0.5, y: 0.5 } as const;
    await tab.act({ ...point, phase: 'down' }, () => true);
    chrome.receive({ method: 'Page.javascriptDialogOpening', sessionId: 's', params: { type: 'alert' } });
    await tab.respond(true);
    await tab.act({ ...point, phase: 'move' }, () => true);
    expect(chrome.packets.at(-1)?.params).toMatchObject({ type: 'mouseMoved', buttons: 0 });
    tab.release();
});

it('restores the advertised viewport when an interrupted resize may have reached Chrome', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    chrome.hold.add('Emulation.setDeviceMetricsOverride');
    const resize = tab.act({ action: 'resize', width: 375, height: 640 }, () => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.packets.at(-1)?.params.width).toBe(375);
    chrome.hold.clear();
    tab.interrupt();
    await expect(resize).rejects.toThrow();
    await tab.act({ action: 'resize', ...tab.viewport }, () => true);
    expect(chrome.packets.at(-1)?.params).toMatchObject(tab.viewport);
    tab.release();
});

it('closes an unadopted target whose creation succeeded after timeout', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    chrome.hold.add('Target.createTarget');
    const creation = expect(BrowserTab.create(chrome.pipe, 'test')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(SOCKET_RPC_PING_INTERVAL_MS);
    await creation;
    chrome.receive({ id: chrome.packets[0]!.id, result: { targetId: 'late' } });
    expect(chrome.packets.at(-1)).toMatchObject({ method: 'Target.closeTarget', params: { targetId: 'late' } });
});

it.each(['handoff', 'shareView', 'switchTab'] as const)('publishes %s only after a successful pause', async action => {
    vi.useFakeTimers();
    const chrome = chromium();
    const browser = new SessionBrowser();
    const first = await BrowserTab.create(chrome.pipe, 'context');
    const page = await BrowserTab.create(chrome.pipe, 'context');
    const context = { pipe: chrome.pipe, context: 'context' };
    // Seed a workspace with real tabs on the controlled child pipe, without launching a subprocess.
    Reflect.get(browser, 'sessions').set('s', {
        requests: 0,
        environment: { ready: Promise.resolve(context), sharedBy: null, members: 1 },
        ready: Promise.resolve({ ...context, page, tabs: [first, page], control: 'user', controllerAccountId: 'owner', revision: 'old' }),
    });
    const actor = { v: 1 as const, role: 'owner' as const, sessionId: 's', machineId: 'm', accountId: 'owner', grantIds: ['grant'] };
    const run = (command: object, signal?: AbortSignal) => browser.execute({ sessionId: 's', source: 'user', revision: 'old', command }, actor, signal);
    await run({ action: 'frame', after: '' });
    chrome.hold.add('Page.stopScreencast');
    const abort = new AbortController();
    const pending = run(action === 'switchTab' ? { action, tab: first.id } : { action }, abort.signal);
    await vi.advanceTimersByTimeAsync(0);
    const stop = chrome.packets.find(p => p.method === 'Page.stopScreencast')!;
    expect(stop.method).toBe('Page.stopScreencast');
    if (action === 'switchTab') {
        const reconnect = await run({ action: 'open' });
        chrome.receive({ id: stop.id, result: {} });
        expect(await pending).toMatchObject({ activeTab: first.id });
        expect(reconnect).toMatchObject({ revision: 'old', activeTab: page.id });
        expect(await run({ action: 'text', text: 'wrong tab' })).toMatchObject({ error: 'stale' });
    } else {
        abort.abort();
        expect(await pending).toMatchObject({ ok: false });
        expect(await browser.execute({ sessionId: 's', source: 'agent', command: { action: 'snapshot' } },
            { ...actor, role: 'machine' })).toMatchObject({ error: 'forbidden' });
    }
    await browser.dispose();
});

it('does not reset a concurrent panel resize while restarting a previous viewer stream', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    await tab.read('');
    chrome.hold.add('Page.stopScreencast');
    chrome.hold.add('Emulation.setDeviceMetricsOverride');
    const reconnect = tab.read('');
    const stop = chrome.packets.find(p => p.method === 'Page.stopScreencast')!;
    const resize = tab.act({ action: 'resize', width: 338, height: 860 }, () => true);
    await vi.advanceTimersByTimeAsync(0);
    const metrics = chrome.packets.at(-1)!;
    expect(metrics.params.width).toBe(338);
    chrome.hold.clear();
    chrome.receive({ id: stop.id, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    chrome.receive({ id: metrics.id, result: {} });
    await Promise.all([resize, reconnect]);
    expect(chrome.packets.filter(p => p.method === metrics.method).at(-1)?.params).toMatchObject(tab.viewport);
    tab.release();
});

it('discards a delayed screenshot from before a resize even when another viewer has restarted casting', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    chrome.hold.add('Page.captureScreenshot');
    const old = tab.read('');
    await vi.advanceTimersByTimeAsync(0);
    const screenshot = chrome.packets.at(-1)!;
    expect(screenshot.method).toBe('Page.captureScreenshot');
    chrome.hold.clear();
    await tab.act({ action: 'resize', width: 338, height: 860 }, () => true);
    expect((await tab.read('')).jpeg).toBe('snapshot');
    chrome.receive({ id: screenshot.id, result: { data: 'previous viewport' } });
    expect((await old).jpeg).toBeUndefined();
    tab.release();
});

it('does not restart the outgoing tab during deactivation', async () => {
    vi.useFakeTimers();
    const chrome = chromium();
    const tab = await BrowserTab.create(chrome.pipe, 'test');
    await tab.read('');
    chrome.hold.add('Page.stopScreencast');
    const leaving = tab.deactivate();
    const stop = chrome.packets.find(p => p.method === 'Page.stopScreencast')!;
    const reconnect = tab.read('');
    await vi.advanceTimersByTimeAsync(0);
    chrome.receive({ id: stop.id, result: {} });
    await Promise.all([leaving, reconnect]);
    expect(chrome.count('Page.startScreencast')).toBe(1);
    tab.release();
});
