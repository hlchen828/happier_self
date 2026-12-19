import * as React from 'react';
import { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { renderScreen } from '@/dev/testkit/render/renderScreen';
import { createDeferred } from '@/dev/testkit/hooks/createDeferred';
import { BrowserFrame } from './BrowserFrame';
import { renderHook } from '@/dev/testkit/hooks/renderHook';
import { useBrowserCommands, type BrowserPage, type Invoke } from './useBrowserCommands';

vi.mock('react-native-unistyles', async () => (await import('@/dev/testkit/mocks/unistyles')).createUnistylesMock());

const page: BrowserPage = { ok: true, control: 'user', revision: 'r1', url: 'about:blank', activeTab: 't', tabs: [{ id: 't', title: '' }] };

it('finishes an AI takeover drag but rejects new gestures on retained pixels until recovery decodes', async () => {
    const interactive: BrowserPage = { ...page, controllerAccountId: 'me',
        tabs: [{ id: 't', title: '', recovery: true, viewport: { width: 100, height: 100 } }] };
    const waiting = createDeferred<BrowserPage>();
    const gestures: string[] = [];
    const invoke: Invoke = async (command, revision) => {
        if (command.action === 'open') return { ...interactive, control: 'agent' };
        if (command.action === 'takeover') return { ...interactive, revision: 'manual' };
        if (command.action === 'recover') return { ...interactive, revision: 'recovered' };
        if (command.action === 'frame') {
            if (command.after) return waiting.promise;
            return { ...interactive, revision: revision!, jpeg: revision, frameId: revision, control: revision === 'r1' ? 'agent' : 'user' };
        }
        if (command.action === 'touch') gestures.push(`${command.phase}:${revision}`);
        return { ...interactive, revision: revision! };
    };
    const failure = vi.fn();
    const hook = await renderHook(() => useBrowserCommands(invoke, 'me', failure));
    await act(async () => hook.getCurrent().send({ action: 'open' }));
    const view = () => {
        const state = hook.getCurrent();
        return <BrowserFrame {...state} page={state.page!} invoke={invoke} enabled={!state.pending} manual={state.page?.control === 'user'} controller />;
    };
    const screen = await renderScreen(view());
    const surface = () => screen.findByTestId('session-browser:frame')!.props;
    const candidate = () => screen.findAllByType('Image').at(-1)!.props;
    expect(surface().onStartShouldSetResponder()).toBe(false);
    await act(async () => candidate().onLoad());
    await screen.update(view());
    expect(surface().onStartShouldSetResponder()).toBe(true);
    await act(async () => {
        surface().onLayout({ nativeEvent: { layout: { width: 100, height: 100 } } });
        surface().onResponderGrant({ nativeEvent: { locationX: 10, locationY: 10 } });
    });
    await screen.update(view());
    const lateDecode = candidate().onLoad;
    await act(async () => {
        surface().onResponderMove({ nativeEvent: { locationX: 60, locationY: 10 } });
        surface().onResponderRelease();
    });
    expect(gestures).toEqual(['start:manual', 'move:manual', 'end:manual']);
    await act(async () => hook.getCurrent().send({ action: 'recover' }, 'manual'));
    await screen.update(view());
    expect(surface().onStartShouldSetResponder()).toBe(false);
    expect(candidate().source.uri).toContain('recovered');
    await act(async () => candidate().onLoad());
    await screen.update(view());
    expect(surface().onStartShouldSetResponder()).toBe(true);
    await act(async () => lateDecode());
    expect(screen.findAllByType('Image').map(image => image.props.source.uri)).toEqual(['data:image/jpeg;base64,recovered']);
    expect(failure).not.toHaveBeenCalled();
    await screen.unmount();
    waiting.resolve(page);
});

it('requires a new paint and forgets a held touch when a popup opens and closes between reads', async () => {
    const initial = { ...page, controllerAccountId: 'me', tabs: [{ id: 't', title: '', viewport: { width: 100, height: 100 } }] };
    const returned = { ...initial, revision: 'returned' };
    const changed = createDeferred<BrowserPage>();
    const idle = createDeferred<BrowserPage>();
    const actions: string[] = [];
    const invoke: Invoke = async (command, revision) => {
        const target = revision === returned.revision ? returned : initial;
        if (command.action === 'frame') {
            if (command.after) return target === initial ? changed.promise : idle.promise;
            return { ...target, jpeg: revision, frameId: revision };
        }
        if (command.action === 'touch') actions.push(`${command.phase}:${revision}`);
        return target;
    };
    const fail = vi.fn();
    function Viewer() {
        const state = useBrowserCommands(invoke, 'me', fail);
        React.useEffect(() => state.send({ action: 'open' }), [state.send]);
        return state.page && <BrowserFrame {...state} page={state.page} invoke={invoke} manual enabled controller />;
    }
    const screen = await renderScreen(<Viewer />);
    const surface = () => screen.findByTestId('session-browser:frame')!.props;
    const paint = () => screen.findAllByType('Image').at(-1)!.props.onLoad();
    await act(async () => paint());
    await act(async () => {
        surface().onLayout({ nativeEvent: { layout: { width: 100, height: 100 } } });
        surface().onResponderGrant({ nativeEvent: { locationX: 10, locationY: 10 } });
    });
    await act(async () => changed.resolve(returned));
    expect(surface().onStartShouldSetResponder()).toBe(false);
    await act(async () => paint());
    expect(surface().onStartShouldSetResponder()).toBe(true);
    await act(async () => surface().onResponderRelease());
    expect(actions).toEqual(['start:r1']);
    expect(fail).not.toHaveBeenCalled();
    await screen.unmount();
    idle.resolve(returned);
});

it('credits only decoded pixels and requests a fresh stream on decode failure without losing the last image', async () => {
    const credits: string[] = [];
    const last = createDeferred<BrowserPage>();
    const invoke: Invoke = async command => {
        if (command.action !== 'frame') throw new Error('unexpected input');
        credits.push(command.after);
        if (credits.length > 3) return last.promise;
        return { ...page, jpeg: credits.length === 1 ? 'first' : 'broken', frameId: String(credits.length) };
    };
    const fail = vi.fn();
    const screen = await renderScreen(<BrowserFrame page={page} input={vi.fn()} invoke={invoke} frame={vi.fn()} fail={fail}
        manual enabled controller pending={false} ready={false} paintedRevision={null} onPaint={vi.fn()} />);
    expect(credits).toEqual(['']);
    const images = () => screen.findAllByType('Image');
    await act(async () => images()[0]!.props.onLoad());
    expect(credits).toEqual(['', '1']);
    await act(async () => images().at(-1)!.props.onError());
    expect(credits).toEqual(['', '1', '']);
    expect(images()[0]?.props.source.uri).toContain('first');
    expect(fail).not.toHaveBeenCalled();
    await act(async () => images().at(-1)!.props.onLoad());
    expect(credits).toEqual(['', '1', '', '3']);
    await screen.unmount();
    last.resolve({ ...page, frameId: '4', jpeg: 'late' });
});
