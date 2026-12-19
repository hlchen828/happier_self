import * as React from 'react';
import type { SessionBrowserCommand, SessionBrowserReply } from '@happier-dev/protocol';
import { browserControl } from './browserControl';

export type BrowserPage = Extract<SessionBrowserReply, { ok: true }>;
export type Invoke = (command: SessionBrowserCommand, revision?: string) => Promise<SessionBrowserReply>;
type Job = { command: SessionBrowserCommand; done?: (page: BrowserPage) => void; toolbar: boolean };
export type SurfaceInput = (command: SessionBrowserCommand, done?: Job['done']) => void;

// Merge only adjacent unsent samples. Never move input across a click, key, tab or control boundary.
function append(queue: Job[], job: Job) {
    const last = queue.at(-1);
    const a = last?.command;
    const b = job.command;
    if (last && !job.done && !last.done && !last.toolbar && !job.toolbar) {
        if (a?.action === 'text' && b.action === 'text') { a.text += b.text; return; }
        if ((a?.action === 'resize' && b.action === 'resize') ||
            ((a?.action === 'pointer' || a?.action === 'touch') && b.action === a.action && a.phase === 'move' && b.phase === 'move')) {
            last.command = b;
            return;
        }
        if (a?.action === 'wheel' && b.action === 'wheel' && a.x === b.x && a.y === b.y) {
            a.deltaX += b.deltaX;
            a.deltaY += b.deltaY;
            return;
        }
    }
    queue.push(job);
}

export function activeBrowserTab(page: BrowserPage | null) {
    return page?.tabs.find(tab => tab.id === page.activeTab);
}

function sameControl(before: BrowserPage, after: BrowserPage) {
    return before.controllerAccountId === after.controllerAccountId && before.control === after.control;
}

function blocksInput(page: BrowserPage) {
    const tab = activeBrowserTab(page);
    return !!(tab?.dialog || tab?.unresponsive);
}

export function interrupts(command: SessionBrowserCommand) {
    return command.action === 'respondDialog' || command.action === 'recover' || command.action === 'close';
}

export function useBrowserCommands(invoke: Invoke, accountId: string, onFailure: (error: unknown) => void) {
    const [page, setPage] = React.useState<BrowserPage | null>(null);
    const [continuedFrom, setContinuedFrom] = React.useState<string>();
    const inputRevision = React.useRef<string | undefined>(undefined);
    const [pendingAction, setPendingAction] = React.useState<SessionBrowserCommand['action'] | null>(null);
    const current = React.useRef<BrowserPage | null>(null);
    const [paintedRevision, setPaintedRevision] = React.useState<string | null>(null);
    const ready = paintedRevision !== null && (paintedRevision === page?.revision || paintedRevision === continuedFrom);
    const onPaint = React.useCallback((revision: string) => {
        if (current.current?.revision === revision) setPaintedRevision(revision);
    }, []);
    const queue = React.useRef<Job[]>([]);
    const active = React.useRef<Job | null>(null);
    const locked = React.useRef(false);
    const changingRevision = React.useRef(false);
    const discard = React.useCallback(() => {
        queue.current.length = 0;
        active.current = null;
        locked.current = false;
        changingRevision.current = false;
    }, []);
    React.useLayoutEffect(() => () => { discard(); current.current = null; }, [discard]);
    const fail = React.useCallback((error: unknown, revision?: string) => {
        if (revision !== undefined && (current.current?.revision !== revision || changingRevision.current)) return;
        discard();
        current.current = null;
        setPendingAction(null);
        setPage(null);
        onFailure(error);
    }, [discard, onFailure]);
    const receive = React.useCallback((reply: BrowserPage, continueInput = false) => {
        const previous = current.current;
        // Only an input-triggered takeover continues the gesture on the same pixels.
        // Recovery, tab changes and explicit transfers must wait for the new stream.
        if (previous?.revision !== reply.revision) {
            if (previous?.activeTab !== reply.activeTab) setPaintedRevision(null);
            const from = continueInput && previous?.activeTab === reply.activeTab ? previous.revision : undefined;
            inputRevision.current = from ?? reply.revision;
            setContinuedFrom(from);
        }
        if (!reply.closed && previous?.revision === reply.revision && previous.url === reply.url && previous.activeTab === reply.activeTab &&
            sameControl(previous, reply) &&
            previous.tabs.length === reply.tabs.length && previous.tabs.every((tab, i) => {
                const next = reply.tabs[i]!;
                return tab.id === next.id && tab.title === next.title && tab.deferResize === next.deferResize &&
                    tab.viewport?.width === next.viewport?.width && tab.viewport?.height === next.viewport?.height &&
                    tab.recovery === next.recovery && tab.recovering === next.recovering && tab.unresponsive === next.unresponsive &&
                    tab.dialog?.id === next.dialog?.id;
            })) return;
        const { jpeg: _jpeg, frameId: _frameId, ...info } = reply;
        current.current = reply.closed ? null : info;
        setPage(current.current);
    }, []);
    // A popup may have already closed by the time the new revision arrives.
    // Even with the same tab id, nothing queued against the old pixels can follow it.
    const followSelection = React.useCallback((target: BrowserPage, reply: SessionBrowserReply) => {
        if (!reply.ok || reply.closed || reply.revision === target.revision || !sameControl(target, reply)) {
            fail('stale');
            return;
        }
        discard();
        setPendingAction(null);
        receive(reply);
    }, [discard, fail, receive]);
    const drain = React.useCallback(async () => {
        if (active.current) return;
        while (queue.current.length) {
            const job = queue.current.shift()!;
            active.current = job;
            const { command } = job;
            try {
                const before = current.current;
                // Only a deliberate action by the existing controller can interrupt AI.
                // A hover, layout change or another account viewing the stream cannot.
                if (before && (before.control === 'agent' || (before.control === 'agent-view' && interrupts(command))) && before.controllerAccountId === accountId &&
                    command.action !== 'takeover' && command.action !== 'resize') {
                    if (command.action === 'pointer' && command.phase !== 'down') { active.current = null; continue; }
                    changingRevision.current = true;
                    const taken = await invoke({ action: 'takeover' }, before.revision);
                    if (active.current !== job) return;
                    if (!taken.ok) throw taken.error;
                    // An AI action may have opened a new tab or prompt during takeover.
                    if (taken.closed || taken.activeTab !== before.activeTab || !browserControl(taken, accountId).manual ||
                        (blocksInput(taken) && !interrupts(command)) ||
                        (command.action === 'respondDialog' && activeBrowserTab(taken)?.dialog?.id !== command.dialogId)) {
                        discard();
                        setPendingAction(null);
                        receive(taken);
                        return;
                    }
                    receive(taken, !job.toolbar);
                }
                changingRevision.current = interrupts(command) || ['takeover', 'shareView', 'handoff', 'newTab', 'switchTab', 'closeTab'].includes(command.action);
                const target = current.current;
                const reply = await invoke(command, target?.revision);
                if (active.current !== job) return;
                if (!reply.ok) throw reply.error;
                if (target && !changingRevision.current && reply.revision !== target.revision) {
                    followSelection(target, reply);
                    return;
                }
                changingRevision.current = false;
                receive(reply);
                if (blocksInput(reply) || reply.closed) {
                    discard();
                    setPendingAction(null);
                    return;
                }
                job.done?.(reply);
                active.current = null;
                if (job.toolbar) { locked.current = false; setPendingAction(null); }
            } catch (error) {
                if (active.current !== job) return;
                const target = current.current;
                if (error === 'stale' && target) {
                    // Probe once under the rejected revision. Never reopen or retry the input.
                    changingRevision.current = false;
                    locked.current = true;
                    queue.current.length = 0;
                    const probe = await invoke({ action: 'frame', after: '' }, target.revision)
                        .catch(() => ({ ok: false, error: 'stale' } as const));
                    if (active.current === job) followSelection(target, probe);
                } else fail(error);
                return;
            }
        }
    }, [accountId, invoke, receive, fail, discard, followSelection]);
    const renderedRevision = continuedFrom ?? page?.revision;
    const input = React.useCallback<SurfaceInput>((command, done) => {
        const target = current.current;
        if (!target || renderedRevision !== inputRevision.current || locked.current || blocksInput(target)) return;
        if (!browserControl(target, accountId).manual && !(target.controllerAccountId === accountId &&
            (target.control === 'agent' || command.action === 'resize'))) return;
        append(queue.current, { command, done, toolbar: false });
        void drain();
    }, [accountId, drain, renderedRevision]);
    const send = React.useCallback((command: SessionBrowserCommand, revision?: string) => {
        const target = current.current;
        if (target?.revision !== revision) return;
        if (interrupts(command)) {
            if (!target || browserControl(target, accountId).takeover.confirmControllerId) return;
            const tab = activeBrowserTab(target);
            if (command.action === 'recover' && !tab?.recovery) return;
            if (command.action === 'respondDialog' && tab?.dialog?.id !== command.dialogId) return;
            const running = active.current?.command.action;
            if (running === command.action || running === 'close' || (running === 'recover' && command.action === 'respondDialog')) return;
            // The daemon preempts the old operation. Its late ACK must not run callbacks or drain input.
            discard();
        } else if (locked.current || (target && blocksInput(target) && command.action !== 'takeover')) return;
        locked.current = true;
        setPendingAction(command.action);
        queue.current.push({ command, toolbar: true });
        void drain();
    }, [accountId, discard, drain]);
    const frame = React.useCallback((reply: SessionBrowserReply, revision: string) => {
        const target = current.current;
        if (target?.revision !== revision) return;
        // An invalidating operation wakes the previous long read before its own reply arrives.
        if (!reply.ok) {
            if (!changingRevision.current || (reply.error !== 'stale' && reply.error !== 'closed')) fail(reply.error);
            return;
        }
        if (reply.revision !== revision) {
            // An explicit switch owns its result until the ACK or stale probe settles.
            if (!changingRevision.current || !active.current?.toolbar) followSelection(target, reply);
            return;
        }
        // Dialog responses rotate the revision. A same-revision read without the prompt predates it.
        const dialog = activeBrowserTab(target)?.dialog;
        if (dialog && activeBrowserTab(reply)?.dialog?.id !== dialog.id) return;
        if (blocksInput(reply) && !changingRevision.current) {
            discard();
            setPendingAction(null);
        }
        if (!active.current || blocksInput(reply)) receive(reply);
    }, [discard, receive, fail, followSelection]);
    return { page, ready, paintedRevision, onPaint, pending: pendingAction !== null, pendingAction, send, input, frame, fail };
}
