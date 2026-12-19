import * as React from 'react';
import { BrowserInputKeySchema, SessionBrowserPageActionSchema } from '@happier-dev/protocol';
import { t } from '@/text';
import type { SurfaceProps } from './BrowserFrame';

type Point = { x: number; y: number };
function point(element: HTMLElement, event: { clientX: number; clientY: number }): Point {
    const rect = element.getBoundingClientRect();
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
}

export function BrowserSurface({ image: candidate, enabled, manual, interactive, input }: SurfaceProps) {
    const frame = React.useRef<HTMLDivElement>(null);
    const keyboard = React.useRef<HTMLTextAreaElement>(null);
    const composing = React.useRef(false);
    const pointer = React.useRef<{ id: number; last: Point; touch: boolean; moved: boolean; count: number } | null>(null);
    const canvas = React.useRef<HTMLCanvasElement>(null);
    // Draw only fully decoded frames. Keep the previous pixels during decoding and resizing.
    React.useEffect(() => {
        if (!candidate) return;
        const image = new Image();
        image.onload = () => {
            const target = canvas.current;
            const context = target?.getContext('2d');
            if (!target || !context) return candidate.complete(false);
            try {
                if (target.width !== image.width) target.width = image.width;
                if (target.height !== image.height) target.height = image.height;
                context.drawImage(image, 0, 0);
                candidate.complete(true);
            } catch {
                candidate.complete(false);
            }
        };
        image.onerror = () => candidate.complete(false);
        image.src = `data:image/jpeg;base64,${candidate.jpeg}`;
        return () => { image.onload = null; image.onerror = null; };
    }, [candidate]);
    React.useEffect(() => {
        const element = frame.current;
        if (!element || !enabled) return;
        const wheel = (event: WheelEvent) => {
            if (event.ctrlKey) return;
            event.preventDefault();
            const scale = event.deltaMode === 2 ? element.clientHeight : event.deltaMode === 1 ? parseFloat(getComputedStyle(element).fontSize) : 1;
            const delta = { deltaX: event.deltaX * scale, deltaY: event.deltaY * scale };
            input(interactive ? { action: 'wheel', ...point(element, event), ...delta } : { action: 'scroll', ...delta });
        };
        element.addEventListener('wheel', wheel, { passive: false });
        return () => element.removeEventListener('wheel', wheel);
    }, [enabled, interactive, input]);
    const focus = (pos: Point) => {
        const target = keyboard.current;
        if (!target) return;
        target.style.left = `${pos.x * 98}%`;
        target.style.top = `${pos.y * 96}%`;
        target.focus({ preventScroll: true });
    };
    const cancel = () => {
        const drag = pointer.current;
        pointer.current = null;
        if (drag && interactive) input({ action: drag.touch ? 'touch' : 'pointer', phase: 'cancel', ...drag.last });
    };
    React.useLayoutEffect(() => {
        if (!enabled) { pointer.current = null; composing.current = false; keyboard.current?.blur(); }
        window.addEventListener('blur', cancel);
        return () => window.removeEventListener('blur', cancel);
    }, [enabled, input, interactive]);
    const text = (value: string) => {
        if (enabled && value) input({ action: 'text', text: value });
        if (keyboard.current) keyboard.current.value = '';
    };
    return <div ref={frame} data-testid="session-browser:frame" role="group" aria-label={t('sessionBrowser.title')}
        aria-disabled={!enabled} style={{ position: 'relative', overflow: 'hidden', height: '100%', width: '100%', touchAction: 'none', userSelect: 'none' }}
        onPointerDown={event => {
            if (!enabled || !event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            const pos = point(event.currentTarget, event);
            const touch = event.pointerType === 'touch';
            const count = Math.min(3, Math.max(1, event.detail));
            event.currentTarget.setPointerCapture(event.pointerId);
            pointer.current = { id: event.pointerId, last: pos, touch, moved: false, count };
            if (touch && interactive) input({ action: 'touch', phase: 'start', ...pos });
            if (!touch) {
                focus(pos);
                if (interactive) input({ action: 'pointer', phase: 'down', ...pos, count });
            }
        }}
        onPointerMove={event => {
            if (!enabled || !event.isPrimary) return;
            const pos = point(event.currentTarget, event);
            const drag = pointer.current;
            if (!drag) {
                if (interactive && manual && event.pointerType === 'mouse' && !event.buttons) input({ action: 'pointer', phase: 'move', ...pos });
                return;
            }
            if (drag.id !== event.pointerId) return;
            if (drag.touch) {
                const deltaX = (drag.last.x - pos.x) * event.currentTarget.clientWidth;
                const deltaY = (drag.last.y - pos.y) * event.currentTarget.clientHeight;
                if (!drag.moved && Math.hypot(deltaX, deltaY) < 5) return;
                input(interactive ? { action: 'touch', phase: 'move', ...pos } : { action: 'scroll', deltaX, deltaY });
            } else if (interactive) input({ action: 'pointer', phase: 'move', ...pos });
            drag.last = pos;
            drag.moved = true;
        }}
        onPointerCancel={cancel} onLostPointerCapture={cancel}
        onPointerUp={event => {
            const drag = pointer.current;
            if (!enabled || !drag || drag.id !== event.pointerId) return;
            pointer.current = null;
            const pos = point(event.currentTarget, event);
            if (drag.touch) {
                if (drag.moved) {
                    if (interactive) input({ action: 'touch', phase: 'end', ...pos });
                    return;
                }
                focus(pos); // iOS requires keyboard focus inside the trusted touch event.
                input(interactive ? { action: 'touch', phase: 'end', ...pos } : { action: 'click', ...pos }, reply => {
                    if (reply.tabs.find(tab => tab.id === reply.activeTab)?.editable === false) keyboard.current?.blur();
                });
            } else if (interactive) input({ action: 'pointer', phase: 'up', ...pos, count: drag.count });
            else input({ action: 'click', ...pos });
        }}>
        <canvas ref={canvas} aria-hidden style={{ width: '100%', height: '100%', pointerEvents: 'none' }} />
        {enabled && <textarea ref={keyboard} aria-label={t('sessionBrowser.text')} autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false}
            style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, padding: 0, border: 0, opacity: 0, pointerEvents: 'none', fontSize: '1rem' }}
            onBlur={event => { composing.current = false; event.currentTarget.value = ''; }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={event => {
                if (composing.current) text(event.data);
                composing.current = false;
            }}
            onInput={event => {
                const native = event.nativeEvent as InputEvent;
                if (composing.current || native.isComposing) return;
                if (native.inputType !== 'insertFromComposition') text(event.currentTarget.value);
                else event.currentTarget.value = '';
            }}
            onPaste={event => { event.preventDefault(); event.stopPropagation(); text(event.clipboardData.getData('text/plain')); }}
            onKeyDown={event => {
                event.stopPropagation();
                if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
                const shortcut = event.ctrlKey || event.metaKey;
                if (event.key.length === 1 && !shortcut) return;
                const key = BrowserInputKeySchema.safeParse(event.key.length === 1 ? event.key.toLowerCase() : event.key);
                if (!key.success) return;
                const modifiers = Number(event.altKey) + Number(event.ctrlKey) * 2 + Number(event.metaKey) * 4 + Number(event.shiftKey) * 8;
                if (interactive) {
                    event.preventDefault();
                    input({ action: 'shortcut', key: key.data, modifiers });
                } else {
                    const action = SessionBrowserPageActionSchema.safeParse({ action: 'key', key: key.data });
                    if (action.success) { event.preventDefault(); input(action.data); }
                }
                if (key.data === 'Escape') event.currentTarget.blur();
            }} />}
    </div>;
}
