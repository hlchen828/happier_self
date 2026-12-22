import type { Socket } from 'socket.io-client';
import type { Credentials } from '@/persistence';
import { listSessions } from '@/session/services/listSessions';
import { fetchSessionById, type RawSessionListRow } from '@/session/transport/http/sessionsHttp';
import { summarizeSessionRecord, type SessionSummary } from '@/cli/output/session/sessionSummary';
import { logger } from '@/ui/logger';
import { SessionSupervisionStateV1Schema, type SessionSupervisionStateV1 } from '@happier-dev/protocol/socketRpc';
import { SessionWorkStateV1Schema } from '@happier-dev/protocol';
import { decryptStoredSessionPayload, resolveSessionEncryptionContextFromCredentials, resolveSessionStoredContentEncryptionMode, tryDecryptSessionMetadata } from '@/session/transport/encryption/sessionEncryptionContext';

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Presence ticks, read receipts and unchanged heartbeats do not schedule a model turn. */
export function readSupervisionProgressSessionId(update: unknown): string | null {
    const body = record(record(update)?.body);
    if (!body) return null;
    if (body.t === 'new-session' || body.t === 'session-shared' || body.t === 'session-share-updated') return typeof body.id === 'string' ? body.id : typeof body.sessionId === 'string' ? body.sessionId : null;
    if (body.t === 'pending-changed' || body.t === 'new-message' || body.t === 'message-updated' || body.t === 'delete-session' || body.t === 'session-share-revoked') return typeof body.sid === 'string' ? body.sid : typeof body.sessionId === 'string' ? body.sessionId : null;
    if (body.t !== 'update-session' && body.t !== 'session-changed') return null;
    if (body.t === 'session-changed') return typeof body.sessionId === 'string' ? body.sessionId : null;
    const changed = ['metadata', 'agentState', 'thinking', 'runtimeActivityState', 'pendingCount', 'pendingBlockedCount', 'pendingPermissionRequestCount', 'pendingUserActionRequestCount', 'latestReadyEventSeq', 'latestTurnStatus', 'lastRuntimeIssue', 'meaningfulActivityAt', 'archivedAt', 'cloudCopyLeftAt'];
    return changed.some(key => Object.prototype.hasOwnProperty.call(body, key)) && typeof body.id === 'string' ? body.id : null;
}

export function isOwnedSupervisionCandidate(row: SessionSummary): boolean {
    return row.share === null && row.archivedAt === null && !row.isSystem && !row.supervisionSessionV1;
}

export function progressFacts(raw: RawSessionListRow, workState: unknown, pendingRequests: number) {
    const issue = raw.lastRuntimeIssue;
    return {
        machineId: raw.machineId, workState, pendingRequests,
        turn: raw.latestTurnStatus ?? null,
        running: raw.thinking === true || raw.runtimeActivityState === 'active',
        lastIssue: issue ? { source: issue.source, occurredAt: issue.occurredAt } : null,
        pendingMessages: raw.pendingCount ?? null,
        blockedMessages: raw.pendingBlockedCount ?? null,
        permissions: raw.pendingPermissionRequestCount ?? null,
        questions: raw.pendingUserActionRequestCount ?? null,
        readyAt: raw.latestReadyEventAt ?? null,
    };
}

export type SupervisionChange = 'progress' | 'drained';

function queueDrained(previous?: ReturnType<typeof progressFacts>, next?: ReturnType<typeof progressFacts>): boolean {
    return (previous?.pendingMessages ?? 0) > 0 && next?.pendingMessages === 0;
}

export function createAccountSessionIndex(params: Readonly<{
    credentials: Credentials; socket: Socket; signal: AbortSignal;
    onChange: (sessionId: string, reason: SupervisionChange) => void; onSnapshotComplete: () => void;
}>): Readonly<{
    ready: Promise<void>; values: () => readonly SessionSummary[]; has: (id: string) => boolean;
    currentSession: (id: string) => SessionSummary | undefined;
    progress: (id: string) => ReturnType<typeof progressFacts> | undefined;
    coverageComplete: () => boolean;
    supervision: (id: string) => SessionSupervisionStateV1 | null; isComplete: () => boolean; stop: () => void;
}> {
    const rows = new Map<string, SessionSummary>();
    const isComplete = () => complete && params.socket.connected;
    let unavailable = new Set<string>();
    let progress = new Map<string, ReturnType<typeof progressFacts>>();
    let versions = new Map<string, string>();
    let supervision = new Map<string, SessionSupervisionStateV1>();
    let tail: Promise<void> = Promise.resolve();
    let complete = false;
    let stopped = false;
    const readAgentState = (raw: RawSessionListRow) => {
        let agentState: Record<string, unknown> | null = null;
        try {
            if (raw.agentState != null) agentState = record(decryptStoredSessionPayload({ value: raw.agentState,
                mode: resolveSessionStoredContentEncryptionMode(raw), ctx: resolveSessionEncryptionContextFromCredentials(params.credentials, raw) }));
        } catch { logger.warn('[supervision] Session agent-state unreadable; keeping account summary', { sessionId: raw.id }); }
        const parsed = SessionSupervisionStateV1Schema.safeParse(agentState?.supervision);
        const unreadable = (raw.agentState != null && !agentState) || (agentState?.supervision != null && !parsed.success);
        return { state: parsed.success ? parsed.data : null, requests: record(agentState?.requests) ?? {}, unreadable };
    };
    const observeProgress = (raw: RawSessionListRow, summary: SessionSummary, { state, requests }: ReturnType<typeof readAgentState>) => {
        const requestFacts = Object.entries(requests).map(([requestId, value]) => {
            const request = record(value);
            return [requestId, request?.occurrenceId, request?.tool, request?.kind, request?.arguments, request?.createdAt];
        }).sort(([left], [right]) => String(left).localeCompare(String(right)));
        const granted = state?.supported && state.enabled && raw.archivedAt === null;
        const snapshot = granted ? tryDecryptSessionMetadata({ credentials: params.credentials, rawSession: raw })?.sessionWorkStateV1 : undefined;
        const facts = progressFacts(raw, snapshot, requestFacts.length);
        const { workState, pendingMessages: _pendingMessages, ...signals } = facts;
        const parsed = SessionWorkStateV1Schema.safeParse(workState);
        const workFacts = parsed.success ? [parsed.data.truncated?.reason, parsed.data.items.map(item =>
            [item.id, item.kind, item.status, item.title, item.statusReason, item.completedAt])] : null;
        const grant = state ? [state.supported, state.enabled, state.supervisorSessionId, state.supervisorRuntimeId] : null;
        // A sent follow-up also bumps seq, activity and queue depth. Only material target facts wake supervision.
        const version = JSON.stringify([raw.archivedAt, summary.path, summary.machineId, raw.latestReadyEventSeq,
            signals, requestFacts, workFacts, grant]);
        return { version, facts: granted ? facts : null };
    };
    const readFamilies = async () => {
        const nextUnavailable = new Set<string>();
        const nextProgress = new Map<string, ReturnType<typeof progressFacts>>();
        const nextStates = new Map<string, SessionSupervisionStateV1>();
        const nextVersions = new Map<string, string>();
        const families = await Promise.all([false, true].map(archivedOnly => listSessions({ credentials: params.credentials,
            activeOnly: false, archivedOnly, includeSystem: true, resumableOnly: false, allPages: true, signal: params.signal,
            onSessionRow: archivedOnly ? undefined : (raw, summary) => {
                if (raw.agentState == null) return;
                const observation = readAgentState(raw);
                if (observation.unreadable && isOwnedSupervisionCandidate(summary)) nextUnavailable.add(summary.id);
                const state = observation.state;
                if (state) nextStates.set(summary.id, state);
                if (!state?.supported || !state.enabled) return;
                const { version, facts } = observeProgress(raw, summary, observation);
                if (facts) nextProgress.set(summary.id, facts);
                nextVersions.set(summary.id, version);
            },
        })));
        return { families, nextVersions, nextStates, nextProgress, nextUnavailable };
    };
    const snapshot = async () => {
        complete = false;
        const connection = params.socket.id;
        const { families, nextVersions, nextStates, nextProgress, nextUnavailable } = await readFamilies().catch((error: unknown) => {
            if (record(error)?.code !== 'archived_cursor_invalid' || stopped || params.signal.aborted
                || !params.socket.connected || connection !== params.socket.id) throw error;
            // A restored anchor moved between families. Discard both partial reads and restart
            // from the first page. A second invalidation must surface, never spin in the daemon.
            logger.warn('[supervision] Archive changed during enumeration; refreshing the session snapshot');
            return readFamilies();
        });
        params.signal.throwIfAborted();
        if (stopped || !params.socket.connected || connection !== params.socket.id) return;
        rows.clear();
        for (const family of families) for (const session of family.sessions) {
            rows.set(session.id, session);
            if (session.archivedAt != null) {
                nextStates.delete(session.id);
                nextVersions.delete(session.id);
                nextProgress.delete(session.id);
                nextUnavailable.delete(session.id);
            }
        }
        // Install the complete snapshot before waking the runtime. The target still owns
        // the live grant check, and a replay of the same state must not schedule a second turn.
        const previous = versions;
        const previousProgress = progress;
        versions = nextVersions;
        supervision = nextStates;
        progress = nextProgress;
        unavailable = nextUnavailable;
        complete = true;
        for (const [id, version] of versions) {
            if (previous.get(id) !== version) params.onChange(id, 'progress');
            else if (queueDrained(previousProgress.get(id), progress.get(id))) params.onChange(id, 'drained');
        }
        params.onSnapshotComplete();
    };
    const ready = snapshot();
    tail = ready;
    const onDisconnect = () => { complete = false; };
    const onConnect = () => {
        complete = false;
        tail = tail.catch(() => {}).then(snapshot).catch(error => logger.warn('[supervision] Account snapshot incomplete', { error: error instanceof Error ? error.name : 'unknown' }));
    };
    const onUpdate = (update: unknown) => {
        const id = readSupervisionProgressSessionId(update);
        if (!id) return;
        const body = record(record(update)?.body);
        tail = tail.catch(() => {}).then(async () => {
            if (stopped || params.signal.aborted) return;
            const remove = () => {
                rows.delete(id); versions.delete(id); supervision.delete(id); progress.delete(id); unavailable.delete(id);
                params.onChange(id, 'progress');
            };
            if (body?.t === 'delete-session' || body?.t === 'session-share-revoked') return remove();
            const raw = await fetchSessionById({ token: params.credentials.token, sessionId: id, signal: params.signal });
            if (stopped || params.signal.aborted) return;
            const recovered = unavailable.delete(id);
            if (!raw) return remove();
            const summary = summarizeSessionRecord({ credentials: params.credentials, session: raw });
            rows.set(id, summary);
            const observation = readAgentState(raw);
            if (observation.unreadable && isOwnedSupervisionCandidate(summary)) unavailable.add(id);
            if (observation.state && raw.archivedAt == null) supervision.set(id, observation.state); else supervision.delete(id);
            const { version, facts } = observeProgress(raw, summary, observation);
            if (!recovered && version === versions.get(id)) {
                const previous = progress.get(id);
                if (!facts || !previous || previous.pendingMessages === facts.pendingMessages) return;
                progress.set(id, facts);
                // Enqueueing the supervisor's own follow-up must not trigger another model turn.
                // A drained queue, however, may unblock review of the latest result.
                if (queueDrained(previous, facts)) params.onChange(id, 'drained');
                return;
            }
            if (facts) progress.set(id, facts);
            else progress.delete(id);
            versions.set(id, version);
            params.onChange(id, 'progress');
        }).catch(error => {
            unavailable.add(id);
            logger.warn('[supervision] Session progress unavailable', { error: error instanceof Error ? error.name : 'unknown' });
        });
    };
    params.socket.on('connect', onConnect);
    params.socket.on('disconnect', onDisconnect);
    params.socket.on('update', onUpdate);
    params.socket.on('session-broadcast', onUpdate);
    return { ready, values: () => [...rows.values()], has: id => rows.has(id), currentSession: id => isComplete() ? rows.get(id) : undefined,
        progress: id => isComplete() && !unavailable.has(id) ? progress.get(id) : undefined,
        coverageComplete: () => isComplete() && !unavailable.size,
        supervision: id => supervision.get(id) ?? null, isComplete, stop: () => {
        stopped = true;
        complete = false;
        params.socket.off('connect', onConnect); params.socket.off('disconnect', onDisconnect); params.socket.off('update', onUpdate); params.socket.off('session-broadcast', onUpdate);
    } };
}
