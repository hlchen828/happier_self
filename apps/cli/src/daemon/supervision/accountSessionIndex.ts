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
    const changed = ['metadata', 'agentState', 'pendingPermissionRequestCount', 'pendingUserActionRequestCount', 'latestReadyEventSeq', 'latestTurnStatus', 'lastRuntimeIssue', 'meaningfulActivityAt', 'archivedAt', 'cloudCopyLeftAt'];
    return changed.some(key => Object.prototype.hasOwnProperty.call(body, key)) && typeof body.id === 'string' ? body.id : null;
}

export function createAccountSessionIndex(params: Readonly<{
    credentials: Credentials; socket: Socket; signal: AbortSignal; onChange: (sessionId: string) => void; onSnapshotComplete: () => void;
}>): Readonly<{
    ready: Promise<void>; values: () => readonly SessionSummary[]; has: (id: string) => boolean;
    currentSession: (id: string) => SessionSummary | undefined;
    supervision: (id: string) => SessionSupervisionStateV1 | null; isComplete: () => boolean; stop: () => void;
}> {
    const rows = new Map<string, SessionSummary>();
    const isComplete = () => complete && params.socket.connected;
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
        return { state: parsed.success ? parsed.data : null, requests: record(agentState?.requests) ?? {} };
    };
    const progressVersion = (raw: RawSessionListRow, summary: SessionSummary, { state, requests }: ReturnType<typeof readAgentState>) => {
        const requestFacts = Object.entries(requests).map(([requestId, value]) => {
            const request = record(value);
            return [requestId, request?.occurrenceId, request?.tool, request?.kind, request?.arguments, request?.createdAt];
        }).sort(([left], [right]) => String(left).localeCompare(String(right)));
        const metadata = tryDecryptSessionMetadata({ credentials: params.credentials, rawSession: raw });
        const workState = SessionWorkStateV1Schema.safeParse(metadata?.sessionWorkStateV1);
        const workFacts = workState.success ? workState.data.items.map(item => [item.id, item.kind, item.status, item.title, item.summary, item.progress, item.statusReason]) : null;
        const grant = state ? [state.supported, state.enabled, state.supervisorSessionId, state.supervisorRuntimeId] : null;
        return JSON.stringify([raw.seq, raw.archivedAt, raw.pendingCount, summary.title, summary.path, summary.machineId,
            record(raw)?.meaningfulActivityAt, record(raw)?.latestTurnStatus, record(raw)?.pendingPermissionRequestCount,
            record(raw)?.pendingUserActionRequestCount, requestFacts, workFacts, grant]);
    };
    const readFamilies = async () => {
        const nextStates = new Map<string, SessionSupervisionStateV1>();
        const nextVersions = new Map<string, string>();
        const families = await Promise.all([false, true].map(archivedOnly => listSessions({ credentials: params.credentials,
            activeOnly: false, archivedOnly, includeSystem: true, resumableOnly: false, allPages: true, signal: params.signal,
            onSessionRow: archivedOnly ? undefined : (raw, summary) => {
                if (raw.agentState == null) return;
                const observation = readAgentState(raw);
                const state = observation.state;
                if (state) nextStates.set(summary.id, state);
                if (state?.supported && state.enabled) nextVersions.set(summary.id, progressVersion(raw, summary, observation));
            },
        })));
        return { families, nextVersions, nextStates };
    };
    const snapshot = async () => {
        complete = false;
        const connection = params.socket.id;
        const { families, nextVersions, nextStates } = await readFamilies().catch((error: unknown) => {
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
            }
        }
        // Install the complete snapshot before waking the runtime. The target still owns
        // the live grant check, and a replay of the same state must not schedule a second turn.
        const previous = versions;
        versions = nextVersions;
        supervision = nextStates;
        complete = true;
        for (const [id, version] of versions) if (previous.get(id) !== version) params.onChange(id);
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
            if (params.signal.aborted) return;
            if (body?.t === 'delete-session' || body?.t === 'session-share-revoked') { rows.delete(id); versions.delete(id); supervision.delete(id); params.onChange(id); return; }
            const raw = await fetchSessionById({ token: params.credentials.token, sessionId: id, signal: params.signal });
            if (params.signal.aborted) return;
            if (!raw) { rows.delete(id); versions.delete(id); supervision.delete(id); params.onChange(id); return; }
            const summary = summarizeSessionRecord({ credentials: params.credentials, session: raw });
            rows.set(id, summary);
            const observation = readAgentState(raw);
            if (observation.state && raw.archivedAt == null) supervision.set(id, observation.state); else supervision.delete(id);
            const meaningful = progressVersion(raw, summary, observation);
            const previous = versions.get(id);
            const messageProgress = body?.t === 'new-message' || body?.t === 'message-updated'
                || (body?.t === 'update-session' && body.meaningfulActivityAt !== undefined && body.metadata === undefined && body.agentState === undefined);
            if (meaningful === previous && !messageProgress) return;
            versions.set(id, meaningful);
            params.onChange(id);
        }).catch(error => logger.warn('[supervision] Session progress unavailable', { error: error instanceof Error ? error.name : 'unknown' }));
    };
    params.socket.on('connect', onConnect);
    params.socket.on('disconnect', onDisconnect);
    params.socket.on('update', onUpdate);
    params.socket.on('session-broadcast', onUpdate);
    return { ready, values: () => [...rows.values()], has: id => rows.has(id), currentSession: id => isComplete() ? rows.get(id) : undefined,
        supervision: id => supervision.get(id) ?? null, isComplete, stop: () => {
        stopped = true;
        complete = false;
        params.socket.off('connect', onConnect); params.socket.off('disconnect', onDisconnect); params.socket.off('update', onUpdate); params.socket.off('session-broadcast', onUpdate);
    } };
}
