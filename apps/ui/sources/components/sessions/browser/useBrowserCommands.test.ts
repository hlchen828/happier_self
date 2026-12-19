import { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { renderHook } from '@/dev/testkit/hooks/renderHook';
import { createDeferred } from '@/dev/testkit/hooks/createDeferred';
import { useBrowserCommands, type BrowserPage, type Invoke } from './useBrowserCommands';

const page: BrowserPage = { ok: true, controllerAccountId: 'me', control: 'user', revision: 'r1', url: 'about:blank', activeTab: 'tab', tabs: [{ id: 'tab', title: '' }] };

const dialog = { id: 'd1', type: 'prompt', origin: 'https://example.org', message: 'Name?', defaultPrompt: 'initial' } as const;
const ready: BrowserPage = { ...page, tabs: [{ id: 'tab', title: '', recovery: true }] };
const asking: BrowserPage = { ...ready, tabs: [{ ...ready.tabs[0], dialog }] };

const popup: BrowserPage = { ...page, activeTab: 'popup', url: 'https://example.org/popup', revision: 'r2',
    tabs: [...page.tabs, { id: 'popup', title: 'Popup' }] };
const returned: BrowserPage = { ...page, revision: 'r3' };
const click = { action: 'click', x: 0.5, y: 0.5 } as const;
const stale = { ok: false, error: 'stale' } as const;

it('keeps navigation disabled until the selected revision paints, ignoring a late decode', async () => {
    const hook = await renderHook(() => useBrowserCommands(async () => page, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    expect(hook.getCurrent().ready).toBe(false);
    await act(async () => hook.getCurrent().onPaint('r1'));
    expect(hook.getCurrent().ready).toBe(true);
    await act(async () => hook.getCurrent().frame(popup, 'r1'));
    expect(hook.getCurrent().ready).toBe(false);
    await act(async () => hook.getCurrent().onPaint('r2'));
    await act(async () => hook.getCurrent().onPaint('r1'));
    expect(hook.getCurrent().ready).toBe(true);
});

it.each(['frame', 'ACK', 'round trip'])('drops the gesture, queued work and late events when %s reveals a tab change', async first => {
    const action = createDeferred<BrowserPage>();
    const issued: string[] = [];
    const done = vi.fn();
    const fail = vi.fn();
    const rpc: Invoke = async command => {
        issued.push(command.action);
        return command.action === 'click' ? action.promise : page;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', fail));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    const old = hook.getCurrent();
    await act(async () => {
        old.input(click, done);
        old.input({ action: 'text', text: 'private' });
        old.send({ action: 'reload' }, page.revision);
        if (first === 'ACK') action.resolve(popup);
        else old.frame(first === 'frame' ? popup : returned, page.revision);
    });
    const expected = first === 'round trip' ? returned : popup;
    expect(hook.getCurrent().page).toEqual(expected);
    expect(hook.getCurrent().pending).toBe(false);
    await act(async () => {
        if (first !== 'ACK') action.resolve(page);
        old.frame(stale, page.revision);
        old.frame(returned, page.revision);
        old.input({ action: 'text', text: 'late' });
    });
    expect(issued).toEqual(['open', 'click']);
    expect(done).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(hook.getCurrent().page).toEqual(expected);
    expect(hook.getCurrent().ready).toBe(false);
});

it.each(['click', 'takeover'] as const)('probes a stale %s once with the original revision and never replays it', async action => {
    const initial = action === 'click' ? page : { ...page, control: 'agent' as const };
    const next = { ...popup, control: initial.control };
    const issued: unknown[] = [];
    const fail = vi.fn();
    const rpc: Invoke = async (command, revision) => {
        issued.push([command, revision]);
        if (command.action === 'open') return initial;
        return command.action === 'frame' ? next : stale;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', fail));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => {
        hook.getCurrent().input(click);
        hook.getCurrent().input({ action: 'text', text: 'private' });
    });
    expect(issued).toEqual([[{ action: 'open' }, undefined], [action === 'click' ? click : { action }, 'r1'], [{ action: 'frame', after: '' }, 'r1']]);
    expect(hook.getCurrent().page).toEqual(next);
    expect(fail).not.toHaveBeenCalled();
});

it.each([stale, page, { ...popup, control: 'agent' as const }, { ...popup, controllerAccountId: 'other' }])(
    'retains stale failure when a probe does not establish a new revision under the same control (%j)', async probe => {
        const fail = vi.fn();
        const rpc: Invoke = async command => command.action === 'open' ? page : command.action === 'frame' ? probe : stale;
        const hook = await renderHook(() => useBrowserCommands(rpc, 'me', fail));
        await act(async () => hook.getCurrent().send({ action: 'open' }));
        await act(async () => hook.getCurrent().input(click));
        expect(hook.getCurrent().page).toBeNull();
        expect(fail).toHaveBeenCalledExactlyOnceWith('stale');
    });

it('does not replay the initiating gesture when takeover selects another tab', async () => {
    const issued: string[] = [];
    const rpc: Invoke = async command => {
        issued.push(command.action);
        return command.action === 'open' ? { ...page, control: 'agent' } : popup;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => hook.getCurrent().input(click));
    expect(hook.getCurrent().page).toEqual(popup);
    expect(issued).toEqual(['open', 'takeover']);
});

it('finishes a manual switch even if its previous frame is invalidated before the ACK', async () => {
    const switched = createDeferred<BrowserPage>();
    const rpc: Invoke = async command => command.action === 'open' ? popup : switched.promise;
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    const next = { ...returned, tabs: popup.tabs };
    await act(async () => {
        hook.getCurrent().send({ action: 'switchTab', tab: 'tab' }, 'r2');
        hook.getCurrent().frame(stale, 'r2');
        switched.resolve(next);
    });
    await act(async () => hook.getCurrent().frame(popup, 'r2'));
    expect(hook.getCurrent().page).toEqual(next);
    expect(hook.getCurrent().pending).toBe(false);
});

it('surfaces a frame dialog during locked navigation and answers once without waiting for the old ACK', async () => {
    const navigation = createDeferred<BrowserPage>();
    const issued: unknown[] = [];
    const rpc: Invoke = async command => {
        issued.push(command);
        if (command.action === 'navigate') return navigation.promise;
        if (command.action === 'respondDialog') return { ...ready, revision: 'r2' };
        return ready;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    const navigate = { action: 'navigate', url: 'https://example.org' } as const;
    await act(async () => hook.getCurrent().send(navigate, 'r1'));
    expect(hook.getCurrent().pending).toBe(true);
    await act(async () => hook.getCurrent().frame(asking, 'r1'));
    expect(hook.getCurrent().page).toEqual(asking);
    const answer = { action: 'respondDialog', dialogId: 'd1', accept: true, promptText: 'reply' } as const;
    await act(async () => {
        hook.getCurrent().input({ action: 'text', text: 'private' });
        hook.getCurrent().send(answer, 'r1');
        hook.getCurrent().send(answer, 'r1');
    });
    expect(issued).toEqual([{ action: 'open' }, navigate, answer]);
    await act(async () => {
        navigation.resolve(asking);
        hook.getCurrent().frame(asking, 'r1');
    });
    expect(hook.getCurrent().page).toEqual({ ...ready, revision: 'r2' });
    expect(hook.getCurrent().pending).toBe(false);
});

it.each(['frame', 'input ACK'])('drops unsent input when the dialog arrives first by %s and refuses stale responses', async first => {
    const issued: string[] = [];
    const click = createDeferred<BrowserPage>();
    const rpc: Invoke = async command => {
        issued.push(command.action);
        return command.action === 'open' ? ready : click.promise;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => {
        hook.getCurrent().input({ action: 'click', x: 0.1, y: 0.2 });
        hook.getCurrent().input({ action: 'text', text: 'private' });
    });
    const pendingFrame = () => hook.getCurrent().frame(asking, 'r1');
    const pendingAck = () => click.resolve(asking);
    await act(async () => { if (first === 'frame') pendingFrame(); else pendingAck(); });
    expect(hook.getCurrent().page).toEqual(asking);
    await act(async () => {
        if (first === 'frame') pendingAck(); else pendingFrame();
        hook.getCurrent().frame(ready, 'r1');
        hook.getCurrent().send({ action: 'respondDialog', dialogId: 'old', accept: true }, 'r1');
    });
    expect(hook.getCurrent().page).toEqual(asking);
    expect(issued).toEqual(['open', 'click']);
});

it('takes control before answering an AI dialog and does not replay the answer on the next dialog', async () => {
    const issued: unknown[] = [];
    const next = { ...asking, revision: 'r3', tabs: [{ ...asking.tabs[0], dialog: { ...dialog, id: 'd2' } }] };
    const rpc: Invoke = async (command, revision) => {
        if (command.action === 'open') return { ...asking, control: 'agent' };
        issued.push([command, revision]);
        return command.action === 'takeover' ? { ...asking, revision: 'r2' } : next;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    const answer = { action: 'respondDialog', dialogId: 'd1', accept: false } as const;
    await act(async () => hook.getCurrent().send(answer, 'r1'));
    expect(issued).toEqual([[{ action: 'takeover' }, 'r1'], [answer, 'r2']]);
    expect(hook.getCurrent().page).toEqual(next);
});

it.each(['recover', 'close'] as const)('lets %s preempt busy work and ignores old responses', async action => {
    const click = createDeferred<BrowserPage>();
    const interrupted = createDeferred<BrowserPage>();
    const issued: string[] = [];
    const rpc: Invoke = async command => {
        issued.push(command.action);
        if (command.action === 'open') return ready;
        return command.action === action ? interrupted.promise : click.promise;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => {
        const view = hook.getCurrent();
        view.input({ action: 'click', x: 0.1, y: 0.2 });
        view.input({ action: 'text', text: 'private' });
        view.send({ action: 'reload' }, 'r1');
        view.send({ action }, 'r1');
        view.frame({ ok: false, error: 'stale' }, 'r1');
        click.resolve(asking);
    });
    expect(issued).toEqual(['open', 'click', action]);
    const result = { ...ready, revision: 'r2', closed: action === 'close' };
    await act(async () => interrupted.resolve(result));
    expect(hook.getCurrent().page).toEqual(action === 'close' ? null : result);
    expect(hook.getCurrent().pending).toBe(false);
});

it('publishes automatic fallback and unresponsive metadata and does not send recovery to a legacy daemon', async () => {
    const issued: string[] = [];
    const rpc: Invoke = async command => { issued.push(command.action); return page; };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => hook.getCurrent().send({ action: 'recover' }, 'r1'));
    for (const status of [{ recovering: true }, { unresponsive: true }, {}] as const) {
        const updated = { ...ready, tabs: [{ ...ready.tabs[0], ...status }] };
        await act(async () => hook.getCurrent().frame(updated, 'r1'));
        expect(hook.getCurrent().page).toEqual(updated);
    }
    expect(issued).toEqual(['open']);
});

it('drops pending text when another controller invalidates an in-flight click, even if its ACK arrives late', async () => {
    const click = createDeferred<BrowserPage>();
    const issued: string[] = [];
    const failures: unknown[] = [];
    const rpc: Invoke = async command => {
        issued.push(command.action);
        return command.action === 'click' ? click.promise : page;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => failures.push(error)));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    await act(async () => {
        const view = hook.getCurrent();
        view.input({ action: 'click', x: 0.5, y: 0.5 });
        view.input({ action: 'text', text: 'private' });
        view.frame({ ok: false, error: 'stale' }, page.revision);
        click.resolve(page);
    });
    expect(issued).toEqual(['open', 'click']);
    expect(failures).toEqual(['stale']);
    expect(hook.getCurrent().page).toBeNull();
});

it('preserves input through an intentional takeover without sending any text under the old grant', async () => {
    const transfer = createDeferred<BrowserPage>();
    const issued: unknown[] = [];
    const rpc: Invoke = async (command, revision) => {
        if (command.action === 'open') return { ...page, control: 'agent', revision: 'ai' };
        if (command.action === 'takeover') return transfer.promise;
        issued.push([command, revision]);
        return page;
    };
    const hook = await renderHook(() => useBrowserCommands(rpc, 'me', error => { throw error; }));
    await act(async () => hook.getCurrent().send({ action: 'open', initialControl: 'agent' }));
    await act(async () => {
        const view = hook.getCurrent();
        view.input({ action: 'click', x: 0.2, y: 0.4 });
        view.input({ action: 'text', text: 'a' });
        view.input({ action: 'text', text: '中' });
        view.input({ action: 'key', key: 'Tab' });
        view.frame({ ok: false, error: 'stale' }, 'ai');
        expect(issued).toEqual([]);
        transfer.resolve(page);
    });
    expect(issued).toEqual([[{ action: 'click', x: 0.2, y: 0.4 }, 'r1'], [{ action: 'text', text: 'a中' }, 'r1'], [{ action: 'key', key: 'Tab' }, 'r1']]);
});
