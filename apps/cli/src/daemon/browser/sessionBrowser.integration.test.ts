import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { SessionBrowserCommand, SessionBrowserReply } from '@happier-dev/protocol';
import { SessionBrowser } from './sessionBrowser';
import { findChromium } from './chromiumPipe';

function owner(sessionId: string) {
    return { v: 1 as const, role: 'owner' as const, machineId: 'm', accountId: 'owner', sessionId, grantIds: [] };
}

describe.runIf(findChromium())('session browser with local Chromium', () => {
    it('expires only the idle shared workspace and closes Chrome after the last viewer leaves', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.stubEnv('HAPPIER_BROWSER_IDLE_TIMEOUT_MINUTES', '5');
        const browser = new SessionBrowser();
        const run = (sessionId: string, command: SessionBrowserCommand, revision?: string) =>
            browser.execute({ sessionId, source: 'user', command, revision }, owner(sessionId));
        const open = { action: 'open', sharedLogin: true } as const;
        try {
            const a = await run('a', open);
            const b = await run('b', open);
            if (!a.ok || !b.ok) throw new Error('Could not join the shared browser');
            const pipe = await Reflect.get(browser, 'pipe') as import('./chromiumPipe').ChromiumPipe;
            await vi.advanceTimersByTimeAsync(4 * 60_000);
            expect(await run('b', { action: 'frame', after: '' }, b.revision)).toMatchObject({ ok: true, jpeg: expect.any(String) });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await run('a', { action: 'snapshot' }, a.revision)).toEqual({ ok: false, error: 'closed' });
            expect(await run('b', open)).toMatchObject({ revision: b.revision, activeTab: b.activeTab });
            const targets = async () => (await pipe.call('Target.getTargets')).targetInfos as { type: string }[];
            await expect.poll(async () => (await targets()).filter(t => t.type === 'page')).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(await run('b', { action: 'snapshot' }, b.revision)).toEqual({ ok: false, error: 'closed' });
            vi.useRealTimers();
            await expect.poll(async () => targets().then(() => false, () => true)).toBe(true);
        } finally { vi.useRealTimers(); vi.unstubAllEnvs(); await browser.dispose(); }
    });

    it.each(['link', 'script', 'agent', 'form'] as const)('follows a %s popup only in its originating workspace and returns to its opener', async kind => {
        const hits: string[] = [];
        const fixture = createServer((req, res) => {
            res.setHeader('Content-Type', 'text/html');
            const style = '<style>a,button{position:fixed;inset:0}</style>';
            if (req.url === '/child') {
                hits.push(String(req.method));
                res.end(`${style}<title>${req.headers.cookie}</title><button onclick="opener?.postMessage('done','*');window.close()">Close</button>`);
            } else {
                res.setHeader('Set-Cookie', 'fixture=ok; HttpOnly');
                res.end(`${style}<title>Start</title><script>onmessage=e=>document.title=e.data</script>` + (kind === 'link'
                    ? '<a href="/child" target="_blank" rel="noopener noreferrer">Visit</a>'
                    : kind === 'form' ? '<form method="post" target="_blank" action="/child"><button>Pay</button></form>'
                    : `<button onclick="window.open('/child', 'auth', 'popup')">Login</button>`));
            }
        }).listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const origin = `http://127.0.0.1:${address.port}`;
        const browser = new SessionBrowser();
        const run = (command: SessionBrowserCommand, revision?: string, source = 'user', sessionId = 's') =>
            browser.execute({ sessionId, source, command, revision }, owner(sessionId));
        function ok(reply: SessionBrowserReply) {
            if (!reply.ok) throw new Error(reply.error);
            return reply;
        }
        const open = { action: 'open', sharedLogin: true } as const;
        const shot = { action: 'snapshot' } as const;
        const click = { action: 'click', x: 0.5, y: 0.5 } as const;
        try {
            const other = ok(await run(open, undefined, 'user', 'other'));
            const first = ok(await run(open));
            const parent = ok(await run({ action: 'newTab' }, first.revision));
            await run({ action: 'resize', width: 420, height: 640 }, parent.revision);
            ok(await run({ action: 'navigate', url: origin }, parent.revision));
            const agent = kind === 'agent';
            const source = agent ? 'agent' : 'user';
            const prev = agent ? ok(await run({ action: 'handoff' }, parent.revision)) : parent;
            ok(await run(shot, prev.revision, source));
            if (agent) ok(await run(click, prev.revision, source));
            else for (const phase of ['down', 'up'] as const) ok(await run({ ...click, action: 'pointer', phase }, prev.revision));
            await expect.poll(() => hits).toEqual([kind === 'form' ? 'POST' : 'GET']);
            await expect.poll(() => run(open)).toMatchObject({ url: origin + '/child', tabs: [{}, {}, { title: 'fixture=ok', viewport: { width: 420 } }] });
            const child = ok(await run({ action: 'frame', after: 'old' }, prev.revision));
            expect(child.jpeg).toBeUndefined();
            expect(child.activeTab).toBe(child.tabs[2]?.id);
            expect(child.revision).not.toBe(prev.revision);
            expect(child.control).toBe(prev.control);
            expect(await run(click, prev.revision, source)).toMatchObject({ error: 'stale' });
            expect(await run(open, undefined, 'user', 'other')).toMatchObject({ activeTab: other.activeTab, tabs: [{}], revision: other.revision });
            expect(await run(shot, agent ? undefined : child.revision, source)).toMatchObject({ jpeg: expect.stringMatching(/^\/9j/), url: origin + '/child' });
            ok(await run(click, child.revision, source));
            await expect.poll(() => run(open)).toMatchObject({ activeTab: parent.activeTab, tabs: [{}, { title: kind === 'script' || agent ? 'done' : 'Start' }] });
            const back = ok(await run({ action: 'frame', after: 'old' }, prev.revision));
            expect(back.activeTab).toBe(parent.activeTab);
            expect(back.revision).not.toBe(child.revision);
            expect(await run({ action: 'frame', after: '' }, back.revision)).toMatchObject({ jpeg: expect.stringMatching(/^\/9j/) });
            expect(hits).toHaveLength(1);
        } finally { await browser.dispose(); fixture.close(); }
    });

    it.each(['anchor', 'script', 'delayed'])('selects a reused named window when clicked via %s', async kind => {
        const fixture = createServer((req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(req.url === '/' ? `<title>Opener</title><style>a,button{position:fixed;inset:0}</style>
                <button style="z-index:1" onclick="window.open('/first','auth','popup');this.remove()">First</button>` +
                (kind === 'anchor' ? '<a href="/second" target="auth">Second</a>'
                    : kind === 'delayed' ? `<button onclick="setTimeout(()=>window.open('/second','auth','popup').focus(),100)">Second</button>`
                    : `<button onclick="popup=window.open('/second','auth','popup');popup.focus();this.onclick=()=>popup.update()">Second</button>`)
                : `<title>${req.url}</title><script>function update(){location='/background'}</script>`);
        }).listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const origin = `http://127.0.0.1:${address.port}`;
        const browser = new SessionBrowser();
        let revision: string | undefined;
        const run = async (command: SessionBrowserCommand) => {
            const reply = await browser.execute({ sessionId: 's', source: 'user', command, revision }, owner('s'));
            if (!reply.ok) throw new Error(reply.error);
            revision = reply.revision;
            return reply;
        };
        const state = () => run({ action: 'open' });
        const click = { action: 'click', x: 0.5, y: 0.5 } as const;
        try {
            const first = await state();
            await run({ action: 'navigate', url: origin });
            await run({ action: 'snapshot' });
            await run(click);
            await expect.poll(state).toMatchObject({ url: origin + '/first' });
            const child = (await state()).activeTab;
            await run({ action: 'switchTab', tab: first.activeTab });
            await run({ action: 'snapshot' });
            await run(click);
            await expect.poll(state).toMatchObject({ activeTab: child, url: origin + '/second', tabs: [{}, { title: '/second' }] });
            if (kind === 'script') {
                // Calling a child function that updates itself is not another window.open.
                const parent = await run({ action: 'switchTab', tab: first.activeTab });
                await run({ action: 'snapshot' });
                await run(click);
                expect(await state()).toMatchObject({ activeTab: first.activeTab, revision: parent.revision });
                await run({ action: 'switchTab', tab: child });
                await expect.poll(state).toMatchObject({ url: origin + '/background' });
            }
        } finally { await browser.dispose(); fixture.close(); }
    });

    it.each(['GET', 'POST'])('rejects an unsolicited %s window before submission and handles a child prompt', async method => {
        const ads: string[] = [];
        const fixture = createServer((req, res) => {
            res.setHeader('Content-Type', 'text/html');
            if (req.url === '/auth') res.end(`<title>Auth</title><script>if(confirm('Allow?')) opener.postMessage('allowed','*');window.close()</script>`);
            else if (req.url === '/ad') { ads.push(String(req.method)); res.end('<title>Ad</title>'); }
            else res.end(`<form method="post" target="_blank" action="/ad"></form>
                <script>onmessage=e=>document.title=e.data;${method === 'GET' ? "window.open('/ad')" : 'document.forms[0].submit()'};document.title='Ready'</script>
                <button style="position:fixed;inset:0" onclick="window.open('/auth')">Auth</button>`);
        }).listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const url = `http://127.0.0.1:${address.port}/`;
        const browser = new SessionBrowser();
        const run = async (command: SessionBrowserCommand, revision?: string) => {
            const reply = await browser.execute({ sessionId: 's', source: 'user', command, revision }, owner('s'));
            if (!reply.ok) throw new Error(reply.error);
            return reply;
        };
        const state = () => run({ action: 'open' });
        try {
            const first = await state();
            const pipe = await Reflect.get(browser, 'pipe') as import('./chromiumPipe').ChromiumPipe;
            const pages = async () => ((await pipe.call('Target.getTargets')).targetInfos as { type: string }[]).filter(t => t.type === 'page').length;
            const initial = await pages();
            await run({ action: 'navigate', url }, first.revision);
            await expect.poll(state).toMatchObject({ tabs: [{ title: 'Ready' }], activeTab: first.activeTab });
            await expect.poll(pages).toBe(initial);
            await run({ action: 'snapshot' }, first.revision);
            await run({ action: 'click', x: 0.5, y: 0.5 }, first.revision);
            await expect.poll(state, { timeout: 3000 }).toMatchObject({ tabs: [{}, { dialog: { message: 'Allow?' } }] });
            const auth = await state();
            await run({ action: 'respondDialog', dialogId: auth.tabs[1]!.dialog!.id, accept: true }, auth.revision);
            await expect.poll(state).toMatchObject({ tabs: [{ title: 'allowed' }], activeTab: first.activeTab });
            await expect.poll(pages).toBe(initial);
            expect(ads).toEqual([]);
        } finally { await browser.dispose(); fixture.close(); }
    });

    it('surfaces chained native dialogs, binds each decision to the controller and keeps the document on recovery', async () => {
        const fixture = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(
            `<title>Ready</title><button style="position:fixed;inset:0" onclick="alert('Hello');const yes=confirm('Proceed?');document.title=String(yes)+prompt('Name','Ada')">open</button>`));
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const origin = `http://127.0.0.1:${address.port}`;
        const browser = new SessionBrowser();
        let revision: string | undefined;
        const run = (command: SessionBrowserCommand, accountId = 'owner', source = 'user') =>
            browser.execute({ sessionId: 's', source, command, revision }, { ...owner('s'), accountId });
        const act = async (command: SessionBrowserCommand) => {
            const reply = await run(command);
            if (!reply.ok) throw new Error(reply.error);
            revision = reply.revision;
            return reply;
        };
        try {
            await act({ action: 'open' });
            await act({ action: 'navigate', url: origin });
            await act({ action: 'snapshot' });
            const hit = { action: 'pointer', x: 0.5, y: 0.5 } as const;
            await act({ ...hit, phase: 'down' });
            const release = run({ ...hit, phase: 'up' });
            const current = async () => (await act({ action: 'open' })).tabs[0]?.dialog;
            await expect.poll(current, { timeout: 3000 }).toMatchObject({ type: 'alert', message: 'Hello', origin });
            const alert = (await current())!;
            const answer = { action: 'respondDialog', dialogId: alert.id, accept: true } as const;
            expect(await run({ action: 'open' }, 'observer')).not.toHaveProperty('tabs.0.dialog');
            expect(await run(answer, 'observer')).toMatchObject({ error: 'forbidden' });
            expect(await run({ ...hit, phase: 'move' })).toMatchObject({ ok: true, tabs: [{ dialog: alert }] });
            expect(await run(answer, 'owner', 'agent')).toMatchObject({ error: 'forbidden' });
            await act(answer);
            await expect.poll(current).toMatchObject({ type: 'confirm' });
            expect(await run(answer)).toMatchObject({ error: 'stale' });
            await act({ ...answer, dialogId: (await current())!.id, accept: false });
            await expect.poll(current).toMatchObject({ type: 'prompt', defaultPrompt: 'Ada' });
            await act({ ...answer, dialogId: (await current())!.id, promptText: 'Lin' });
            await release;
            await expect.poll(async () => (await act({ action: 'open' })).tabs[0]?.title).toBe('falseLin');
            const prior = revision;
            const recovered = await act({ action: 'recover' });
            expect(recovered.revision).not.toBe(prior);
            expect(recovered.tabs[0]?.title).toBe('falseLin');
            expect((await act({ action: 'frame', after: '' })).jpeg).toMatch(/^\/9j/);
        } finally { await browser.dispose(); fixture.close(); }
    });

    it.each(['recover', 'close', 'abort'] as const)('allows %s during an uncommitted navigation and fences its late result', async action => {
        const fixture = createServer();
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const browser = new SessionBrowser();
        const controller = new AbortController();
        const run = (command: SessionBrowserCommand, revision?: string, signal?: AbortSignal) =>
            browser.execute({ sessionId: 's', source: 'user', command, revision }, owner('s'), signal);
        try {
            const initial = await run({ action: 'open' });
            if (!initial.ok) throw new Error(initial.error);
            const started = once(fixture, 'request');
            const blocked = run({ action: 'navigate', url: `http://127.0.0.1:${address.port}/slow` }, initial.revision, controller.signal);
            await started;
            if (action === 'abort') controller.abort();
            else {
                const result = await run({ action }, initial.revision);
                expect(result).toMatchObject({ ok: true, ...(action === 'close' ? { closed: true } : {}) });
                expect(await run({ action: 'text', text: 'late' }, initial.revision)).toMatchObject({ ok: false });
            }
            if (action === 'abort') expect(await run({ action: 'newTab' }, initial.revision)).toMatchObject({ ok: true });
            expect(await blocked).toMatchObject({ ok: false });
        } finally { await browser.dispose(); fixture.closeAllConnections(); fixture.close(); }
    });

    it('grants only on creation, keeps legacy opens manual and fences input across reconnects and tab changes', async () => {
        const browser = new SessionBrowser();
        const open = { action: 'open', initialControl: 'agent' } as const;
        const run = (command: SessionBrowserCommand, revision?: string) => browser.execute({ sessionId: 's', source: 'user', command, revision }, owner('s'));
        try {
            const first = await run(open);
            if (!first.ok) throw new Error(first.error);
            expect(first.control).toBe('agent');
            browser.onTransportDisconnect();
            const resumed = await run(open);
            if (!resumed.ok) throw new Error(resumed.error);
            expect(resumed.control).toBe('user');
            expect(await run({ action: 'resize', width: 100000, height: 100000 }, resumed.revision)).toMatchObject({ ok: false });
            const resized = await run({ action: 'resize', width: 375, height: 640 }, resumed.revision);
            expect(resized).toMatchObject({ ok: true, tabs: [{ viewport: { width: 375, height: 640 } }] });
            const down = { action: 'pointer', phase: 'down', x: 0.5, y: 0.5 } as const;
            expect(await run(down, resumed.revision)).toMatchObject({ ok: true });
            expect(await run({ action: 'newTab' }, resumed.revision)).toMatchObject({ ok: true });
            expect(await run({ ...down, phase: 'up' }, resumed.revision)).toMatchObject({ error: 'stale' });
            expect(await run({ action: 'text', text: 'late' }, resumed.revision)).toMatchObject({ error: 'stale' });
            await browser.closeSession('s');
            const legacy = await run({ action: 'open' });
            expect(legacy).toMatchObject({ ok: true, control: 'user' });
            expect(await run(open)).toMatchObject({ control: 'user' });
        } finally { await browser.dispose(); }
    });

    it('keeps a pressed mouse across a second viewer connecting and reports editable focus without field values', async () => {
        const fixture = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(
            `<input type="password" style="position:fixed;inset:0;width:100%;height:100%" onmousemove="document.title='buttons:'+event.buttons">`));
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const browser = new SessionBrowser();
        try {
            const initial = await browser.execute({ sessionId: 's', source: 'user', command: { action: 'open' } }, owner('s'));
            if (!initial.ok) throw new Error(initial.error);
            const run = (command: SessionBrowserCommand, accountId = 'owner') => browser.execute({ sessionId: 's', source: 'user', command,
                revision: initial.revision }, { ...owner('s'), accountId });
            await run({ action: 'navigate', url: `http://127.0.0.1:${address.port}/` });
            await run({ action: 'frame', after: '' });
            const pointer = { action: 'pointer', x: 0.2, y: 0.2 } as const;
            await run({ ...pointer, phase: 'down' });
            await run({ action: 'frame', after: '' }, 'observer');
            await run({ ...pointer, x: 0.6, phase: 'move' });
            const release = await run({ ...pointer, phase: 'up', x: 0.6 });
            expect(release).toMatchObject({ tabs: [{ title: 'buttons:1' }] });
            expect(JSON.stringify(await run({ action: 'text', text: 'test-only-password' }))).not.toContain('test-only-password');
            expect(await run({ action: 'touch', phase: 'start', x: 0.2, y: 0.2 })).toMatchObject({ ok: true });
            expect(await run({ action: 'touch', phase: 'end', x: 0.2, y: 0.2 })).toMatchObject({ ok: true, tabs: [{ editable: true }] });
        } finally { await browser.dispose(); fixture.close(); }
    });

    it('requires confirmed transfers, isolates shared logins and checks the AI grantor on every action', async () => {
        const browser = new SessionBrowser();
        const admin = { ...owner('s'), role: 'admin' as const, accountId: 'admin', grantIds: ['a'] };
        const member = { ...admin, role: 'member' as const, accountId: 'member', grantIds: ['b'] };
        const machine = { ...admin, role: 'machine' as const, accountId: 'machine', grantIds: ['a', 'b'] };
        const revoked = { ...machine, grantIds: ['a'] };
        const run = (actor: typeof admin | typeof member | typeof machine, command: SessionBrowserCommand, revision?: string) =>
            browser.execute({ sessionId: 's', source: actor.role === 'machine' ? 'agent' : 'user', command, revision }, actor);
        const denied = { ok: false, error: 'forbidden' };
        try {
            expect(await run(member, { action: 'open', sharedLogin: true })).toEqual(denied);
            const first = await run(admin, { action: 'open' });
            if (!first.ok) throw new Error(first.error);
            expect(await run(member, { action: 'open' })).toMatchObject({ controllerAccountId: 'admin' });
            expect(await run(member, { action: 'close' }, first.revision)).toEqual(denied);
            expect(await run(member, { action: 'takeover' }, first.revision)).toEqual(denied);
            const second = await run(member, { action: 'takeover', confirmControllerId: 'admin' }, first.revision);
            if (!second.ok) throw new Error(second.error);
            expect(second.controllerAccountId).toBe('member');
            expect(await run(admin, { action: 'takeover', confirmControllerId: 'member' }, first.revision)).toMatchObject({ error: 'stale' });
            const delegated = await run(member, { action: 'handoff' }, second.revision);
            if (!delegated.ok) throw new Error(delegated.error);
            expect(await browser.execute({ sessionId: 's', source: 'user', command: { action: 'open' } }, machine)).toEqual(denied);
            expect(await browser.execute({ sessionId: 's', source: 'agent', command: { action: 'snapshot' } }, admin)).toEqual(denied);
            expect(await run(machine, { action: 'snapshot' })).toMatchObject({ ok: true });
            expect(await run(revoked, { action: 'snapshot' })).toEqual(denied);
            expect(await run(machine, { action: 'snapshot' })).toEqual(denied);
            await browser.closeSession('s');
            expect(await run(admin, { action: 'open', sharedLogin: true })).toMatchObject({ ok: true });
            expect(await run(member, { action: 'open' })).toEqual(denied);
        } finally { await browser.dispose(); }
    });

    it('shares site data only across explicit members, never tabs, grants or a retired environment', async () => {
        const fixture = createServer((req, res) => {
            if (req.url === '/login') res.setHeader('Set-Cookie', 'test=shared; Path=/; HttpOnly');
            res.setHeader('Content-Type', 'text/html');
            res.end(`<title>${req.headers.cookie ?? 'guest'}</title>`);
        });
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('fixture failed');
        const origin = `http://127.0.0.1:${address.port}`;
        const browser = new SessionBrowser();
        const shared = { action: 'open', sharedLogin: true } as const;
        const request = (sessionId: string, command: SessionBrowserCommand, revision?: string, source: 'agent' | 'user' = 'user') =>
            browser.execute({ sessionId, command, revision, source }, owner(sessionId));
        const run = async (sessionId: string, command: SessionBrowserCommand, revision?: string) => {
            const result = await request(sessionId, command, revision);
            if (!result.ok) throw new Error(result.error);
            return result;
        };
        const visit = async (id: string, revision: string, path = '/') => {
            await run(id, { action: 'navigate', url: origin + path }, revision);
            return (await run(id, { action: 'snapshot' }, revision)).tabs[0]?.title;
        };
        try {
            expect(await request('no', shared, undefined, 'agent')).toEqual({ ok: false, error: 'forbidden' });
            const isolated = await run('private', { action: 'open' });
            const grant = await run('private', { action: 'handoff' }, isolated.revision);
            expect(await request('private', shared)).toEqual({ ok: false, error: 'mode-conflict' });
            const [a, b] = await Promise.all([run('a', shared), run('b', shared)]);
            expect(a.sharedLogin && b.sharedLogin).toBe(true);
            expect(a.activeTab).not.toBe(b.activeTab);
            expect(a.revision).not.toBe(b.revision);
            expect(await request('a', { action: 'switchTab', tab: b.activeTab }, a.revision)).toMatchObject({ ok: false });
            await visit('a', a.revision, '/login');
            expect(await visit('b', b.revision)).toBe('test=shared');
            const manual = await run('private', { action: 'takeover' }, grant.revision);
            expect(await visit('private', manual.revision)).toBe('guest');
            const control = await run('a', { action: 'handoff' }, a.revision);
            expect(await request('b', { action: 'snapshot' }, undefined, 'agent')).toMatchObject({ ok: false });
            expect(await run('b', { action: 'open' })).toMatchObject({ control: 'user', revision: b.revision, sharedLogin: true });
            await browser.closeSession('a');
            expect(await visit('b', b.revision)).toBe('test=shared');
            const reopened = await run('a', shared);
            expect(reopened.control).toBe('user');
            expect(await request('a', { action: 'snapshot' }, undefined, 'agent')).toMatchObject({ ok: false });
            const again = await run('a', { action: 'handoff' }, reopened.revision);
            expect(await request('a', { action: 'snapshot' }, control.revision, 'agent')).toEqual({ ok: false, error: 'stale' });
            expect(again.revision).not.toBe(control.revision);
            await browser.closeSession('a');
            const retiring = browser.closeSession('b');
            const next = await run('c', shared);
            await retiring;
            expect(await visit('c', next.revision)).toBe('guest');
            await visit('c', next.revision, '/login');
            const abort = new AbortController();
            const joining = browser.execute({ sessionId: 'cancel', command: shared, source: 'user' }, owner('cancel'), abort.signal);
            abort.abort();
            expect(await joining).toMatchObject({ ok: false });
            await run('c', { action: 'close' }, next.revision);
            const fresh = await run('new', shared);
            expect(await visit('new', fresh.revision)).toBe('guest');
            expect(await visit('private', manual.revision)).toBe('guest');
        } finally { await browser.dispose(); fixture.close(); }
    });

    it('isolates storage, streams frames and revokes agent reads and stale actions on takeover', async () => {
        let navigationStarted!: () => void;
        const started = new Promise<void>(resolve => { navigationStarted = resolve; });
        const fixture = createServer((req, res) => {
            if (req.url === '/slow') {
                navigationStarted();
                return; // Hold the navigation until Chromium receives a cancellation.
            }
            res.setHeader('Content-Type', 'text/html');
            res.end(`<title>${req.headers.cookie || 'isolated'}</title><script>document.cookie = 'id=first'</script><button onclick="document.title='clicked'" style="position:fixed;inset:0">OK</button>`);
        });
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const address = fixture.address();
        if (!address || typeof address === 'string') throw new Error('fixture failed');
        const url = `http://127.0.0.1:${address.port}`;
        const browser = new SessionBrowser();
        const run = (sessionId: string, command: SessionBrowserCommand, revision?: string, source: 'user' | 'agent' = 'user') =>
            browser.execute({ sessionId, command, revision, source }, owner(sessionId));
        function ok(reply: SessionBrowserReply) {
            if (!reply.ok) throw new Error(reply.error);
            return reply;
        }
        try {
            const first = ok(await run('one', { action: 'open' }));
            // Check physical Chromium targets, not just the published tab list: a cancelled
            // create can otherwise leave an attached target that no session can close.
            const pipe = await Reflect.get(browser, 'pipe') as import('./chromiumPipe').ChromiumPipe;
            const targets = async () => {
                const { targetInfos } = await pipe.call('Target.getTargets');
                return (targetInfos as { type: string; targetId: string }[]).filter(t => t.type === 'page').map(t => t.targetId).sort();
            };
            const initial = await targets();
            const controller = new AbortController();
            const adding = browser.execute({ sessionId: 'one', source: 'user', command: { action: 'newTab' }, revision: first.revision }, owner('one'), controller.signal);
            // Allow the RPC to issue Target.createTarget, then cancel before the CDP pipe responds.
            await Promise.resolve();
            controller.abort();
            expect(await adding).toMatchObject({ ok: false });
            await expect.poll(targets).toEqual(initial);
            expect(await run('one', { action: 'snapshot' }, undefined, 'agent')).toMatchObject({ ok: false });
            expect(await run('one', { action: 'navigate', url: 'file:///etc/hosts' }, first.revision)).toMatchObject({ ok: false });
            ok(await run('one', { action: 'navigate', url }, first.revision));
            const frame = ok(await run('one', { action: 'frame', after: '' }, first.revision));
            expect(frame.jpeg).toMatch(/^\/9j/);
            const reconnected = ok(await run('one', { action: 'frame', after: '' }, first.revision));
            expect(reconnected.jpeg).toMatch(/^\/9j/);
            expect(reconnected.frameId).not.toBe(frame.frameId);
            const handed = ok(await run('one', { action: 'handoff' }, first.revision));
            const snapshot = ok(await run('one', { action: 'snapshot' }, undefined, 'agent'));
            expect(snapshot.control).toBe('agent');
            ok(await run('one', { action: 'click', x: 0.5, y: 0.5 }, handed.revision, 'agent'));
            expect(ok(await run('one', { action: 'snapshot' }, undefined, 'agent')).tabs[0]?.title).toBe('clicked');
            const navigating = run('one', { action: 'navigate', url: `${url}/slow` }, handed.revision, 'agent');
            await started;
            const resized = await run('one', { action: 'resize', width: 540, height: 820 }, handed.revision);
            // Chromium may hold metric changes until commit. The UI must remain able to
            // take control without waiting for that navigation, then size the resumed tab.
            expect(resized).toMatchObject({ ok: true, control: 'agent', tabs: [{ deferResize: true }] });
            const taken = ok(await run('one', { action: 'takeover' }, handed.revision));
            expect(taken.control).toBe('user');
            ok(await run('one', { action: 'navigate', url }, taken.revision));
            expect(await navigating).toMatchObject({ ok: false });
            expect(await run('one', { action: 'snapshot' }, undefined, 'agent')).toMatchObject({ ok: false });
            expect(await run('one', { action: 'click', x: 0.5, y: 0.5 }, handed.revision, 'agent')).toMatchObject({ ok: false });
            const second = ok(await run('two', { action: 'open' }));
            ok(await run('two', { action: 'navigate', url }, second.revision));
            expect(ok(await run('two', { action: 'snapshot' }, second.revision)).tabs[0]?.title).toBe('isolated');
            const view = ok(await run('one', { action: 'shareView' }, taken.revision));
            expect(view.control).toBe('agent-view');
            expect(ok(await run('one', { action: 'snapshot' }, undefined, 'agent')).jpeg).toMatch(/^\/9j/);
            for (const action of [{ action: 'click', x: 0.5, y: 0.5 }, { action: 'navigate', url },
                { action: 'handoff' }, { action: 'takeover' }] as const) {
                expect(await run('one', action, view.revision, 'agent')).toEqual({ ok: false, error: 'forbidden' });
            }
            const revoked = ok(await run('one', { action: 'takeover' }, view.revision));
            expect(await run('one', { action: 'snapshot' }, undefined, 'agent')).toEqual({ ok: false, error: 'forbidden' });
            const grant = ok(await run('one', { action: 'handoff' }, revoked.revision));
            browser.onTransportDisconnect();
            expect(await run('one', { action: 'snapshot' }, undefined, 'agent')).toMatchObject({ ok: false });
            const resumed = ok(await run('one', { action: 'open' }));
            expect(resumed.control).toBe('user');
            expect(resumed.revision).not.toBe(grant.revision);
            const added = ok(await run('one', { action: 'newTab' }, resumed.revision));
            expect(added.tabs).toHaveLength(2);
            expect(added.activeTab).not.toBe(first.activeTab);
            const removed = ok(await run('one', { action: 'closeTab', tab: added.activeTab }, added.revision));
            expect(removed.activeTab).toBe(first.activeTab);
            await browser.closeSession('one');
            expect(await run('one', { action: 'snapshot' }, taken.revision)).toMatchObject({ ok: false });
            expect(await run('two', { action: 'text', text: 'before disconnect' }, second.revision)).toMatchObject({ error: 'stale' });
            const restored = ok(await run('two', { action: 'open' }));
            expect(ok(await run('two', { action: 'snapshot' }, restored.revision)).tabs[0]?.title).toBe('isolated');
        } finally {
            await browser.dispose();
            fixture.close();
        }
    });
});
