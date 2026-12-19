import type { SupervisionDecisionV1, SupervisionRuntimeStateV1 } from '@happier-dev/protocol';
import { SessionSupervisionStateV1Schema } from '@happier-dev/protocol/socketRpc';
import type { InboxAttentionSession, InboxSessionState } from '@/hooks/inbox/buildInboxSessionState';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import type { SessionPendingRequest } from '@/sync/domains/session/pending/listPendingSessionRequests';

import { isAbsoluteLocalPath } from '@/utils/path/resolvePathRelativeToRoot';

import { normalizeSessionPathForProjectGrouping, resolveSessionProjectGroupingKeyParts } from './sessionListProjectGroupingKeys';
import { isUserFacingSession } from './isUserFacingSession';

export const WORKBENCH_FILTERS = ['all', 'pending', 'working', 'ready', 'failed', 'advice', 'human', 'supervised', 'executed', 'history'] as const;
export type WorkbenchFilter = typeof WORKBENCH_FILTERS[number];

export type SessionWorkbenchRow = Readonly<{
    key: string;
    serverId: string;
    sessionId: string;
    session: InboxAttentionSession;
    projectKey: string | null;
    overlappingWrite?: boolean;
    decision?: SupervisionDecisionV1;
    advice?: boolean;
    supervised?: boolean;
    apiFailure?: boolean;
    status: 'pending' | 'working' | 'ready' | 'failed' | 'supervising' | 'idle';
    needsHuman: boolean;
    humanWaitAt: number | null;
    progressAt: number | null;
    pendingPermissions: readonly SessionPendingRequest[];
    pendingUserActions: readonly SessionPendingRequest[];
    reviewReason: 'ready' | 'failed' | null;
}>;

export type SessionWorkbenchDisplayItem = SessionWorkbenchRow | Readonly<{
    type: 'layout-placeholder';
    key: string;
}>;

/** Count real matches only. A draft survives an incoming status change until it loses focus. */
export function selectWorkbenchRows(
    rows: readonly SessionWorkbenchRow[], filter: WorkbenchFilter, projectKey: string | null, focusedKey: string | null,
    resuming?: ReadonlySet<string>, machineId?: string,
) {
    const counts: Record<WorkbenchFilter, number> = { all: 0, pending: 0, working: 0, ready: 0, failed: 0,
        advice: 0, human: 0, supervised: 0, executed: 0, history: 0 };
    const selected: SessionWorkbenchRow[] = [];
    const matched: SessionWorkbenchRow[] = [];
    for (const row of rows) {
        if (machineId && row.session.metadata?.machineId !== machineId) continue;
        if (projectKey !== null && row.projectKey !== projectKey) continue;
        const matches = {
            all: row.session.active || row.status !== 'idle',
            history: !row.session.active,
            advice: row.advice,
            human: row.needsHuman,
            supervised: row.supervised,
            executed: row.decision?.outcome === 'executed',
            pending: row.status === 'pending', working: row.status === 'working',
            ready: row.status === 'ready', failed: row.status === 'failed',
        };
        for (const key of WORKBENCH_FILTERS) if (matches[key]) counts[key]++;
        if (matches[filter]) matched.push(row);
        if (matches[filter] || row.key === focusedKey || resuming?.has(row.key)) selected.push(row);
    }
    // Focus and resume pins preserve cards for editing, not inclusion in an inspection.
    const visible = selected.length === rows.length ? rows : selected;
    return { counts, rows: visible, matches: matched.length === visible.length ? visible : matched };
}

export function holdSessionWorkbenchOrderWhileFocused(
    rows: readonly SessionWorkbenchRow[],
    previous: readonly SessionWorkbenchDisplayItem[],
    focusedKey: string | null,
): readonly SessionWorkbenchDisplayItem[] {
    if (!focusedKey || !rows.some((row) => row.key === focusedKey)) return rows;
    const focusedIndex = previous.findIndex((item) => item.key === focusedKey);
    if (focusedIndex < 0) return rows;
    const remaining = new Map(rows.map((row) => [row.key, row]));
    const held: SessionWorkbenchDisplayItem[] = [];
    for (let index = 0; index < previous.length; index += 1) {
        const oldRow = previous[index];
        const current = remaining.get(oldRow.key);
        if (current) {
            held.push(current);
            remaining.delete(oldRow.key);
        } else if (index < focusedIndex) {
            // Reserve geometry only: a session which left the view is not retained as an actionable
            // record. Dropping this slot would change the focused card's column in the multi-column list.
            held.push({ type: 'layout-placeholder', key: oldRow.key });
        }
    }
    return [...held, ...remaining.values()];
}

const EMPTY_REQUESTS: readonly SessionPendingRequest[] = Object.freeze([]);

function positiveTimestamp(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function earliestRequestAt(requests: readonly SessionPendingRequest[]): number | null {
    let earliest: number | null = null;
    for (const request of requests) {
        const at = positiveTimestamp(request.createdAt);
        if (at !== null && (earliest === null || at < earliest)) earliest = at;
    }
    return earliest;
}

/**
 * Compose the workbench from the canonical Inbox classifications, not another interpretation of
 * permission/ready state. Only an acknowledged processing request id can leave the human queue;
 * takeover being enabled, by itself, says nothing about who is handling a particular request.
 */
export function buildSessionWorkbenchViewData(params: Readonly<{
    state: InboxSessionState;
    serverId: string;
    includeHistory?: boolean;
    runtime?: SupervisionRuntimeStateV1 | null;
    ignored?: ReadonlySet<string>;
}>): SessionWorkbenchRow[] {
    const { runtime } = params;
    const latest = new Map<string, SupervisionDecisionV1>();
    for (const decision of runtime?.decisions ?? []) {
        if (!decision.machineId) continue;
        const identity = JSON.stringify([decision.sessionId, decision.machineId, decision.project]);
        const previous = latest.get(identity);
        if (!previous || previous.at < decision.at) latest.set(identity, decision);
    }
    const attentionByKey = new Map(params.state.sessionsNeedingAttention.map((entry) => [entry.key, entry]));
    const reviewByKey = new Map(params.state.reviewSessions.map((entry) => [entry.key, entry]));
    const rows: SessionWorkbenchRow[] = [];
    const firstWriter = new Map<string, number>();

    for (const [key, entry] of params.state.sessionByKey) {
        if (!entry.serverId || !params.serverId
            || !areServerProfileIdentifiersEquivalent(entry.serverId, params.serverId)
            || entry.session.archivedAt != null || !isUserFacingSession(entry.session)) continue;

        const attention = attentionByKey.get(key);
        const review = reviewByKey.get(key);
        if (!attention && !review && entry.session.active !== true && !params.includeHistory) continue;
        const meta = entry.session.metadata;
        const target = meta?.supervisionSessionV1 !== true && runtime?.sessionId !== entry.sessionId;
        if (!target && !entry.session.active) continue;
        const last = target && meta?.machineId && entry.session.accessLevel !== 'view'
            ? latest.get(JSON.stringify([entry.sessionId, meta.machineId, meta.path ?? null])) : undefined;
        const decision = last && !params.ignored?.has(last.id) ? last : undefined;

        const publishedSupervision = 'agentState' in entry.session
            ? SessionSupervisionStateV1Schema.safeParse(entry.session.agentState?.supervision)
            : null;
        const publishedProcessingIds = publishedSupervision?.success && publishedSupervision.data.supported
            && publishedSupervision.data.enabled
            ? new Set(publishedSupervision.data.processingRequestIds)
            : undefined;
        const supervised = Boolean(target && entry.session.active && runtime?.state === 'running' && runtime.runtimeId && runtime.sessionId
            && publishedSupervision?.success && publishedSupervision.data.enabled && publishedSupervision.data.supported
            && publishedSupervision.data.supervisorSessionId === runtime.sessionId
            && publishedSupervision.data.supervisorRuntimeId === runtime.runtimeId);
        const processingIds = publishedProcessingIds;
        const permissionRequests = attention?.pendingPermissions ?? EMPTY_REQUESTS;
        const userActionRequests = attention?.pendingUserActions ?? EMPTY_REQUESTS;
        const humanRequests = [...permissionRequests, ...userActionRequests]
            .filter((request) => !processingIds?.has(request.id));
        // A summary-only pending state has no request detail yet. Preserve human attention until
        // the exact request is known; an empty/unknown request list is not evidence of completion.
        const hasUnknownRequest = Boolean(attention && permissionRequests.length + userActionRequests.length === 0);
        const needsHuman = Boolean(review || hasUnknownRequest || humanRequests.length > 0);
        const reviewAt = review?.reason === 'failed'
            ? positiveTimestamp(entry.session.lastRuntimeIssue?.occurredAt)
                ?? positiveTimestamp(entry.session.latestTurnStatusObservedAt)
            : review?.reason === 'ready'
                ? positiveTimestamp(entry.session.latestReadyEventAt)
                    ?? positiveTimestamp(entry.session.latestTurnStatusObservedAt)
                : null;
        const requestAt = hasUnknownRequest
            ? positiveTimestamp(entry.session.pendingRequestObservedAt)
            : earliestRequestAt(humanRequests);
        const humanWaitAt = requestAt === null ? reviewAt : reviewAt === null ? requestAt : Math.min(requestAt, reviewAt);
        const progressTimestamps = [
            entry.session.meaningfulActivityAt,
            entry.session.latestReadyEventAt,
            entry.session.latestTurnStatusObservedAt,
            entry.session.lastRuntimeIssue?.occurredAt,
        ].map(positiveTimestamp).filter((at): at is number => at !== null);

        const { machineId, pathKey, homeDir } = resolveSessionProjectGroupingKeyParts(entry.session.metadata);
        // A dirty checkout alone is not proof of a collision. Only compare explicit pending
        // mutations on this Relay, and never resolve a relative path against a guessed CWD.
        let overlappingWrite = false;
        if (machineId) for (const request of permissionRequests) {
            if (request.tool !== 'Edit' && request.tool !== 'Write' && request.tool !== 'MultiEdit') continue;
            const args = request.arguments;
            if (!args || typeof args !== 'object' || !('file_path' in args)) continue;
            const file = normalizeSessionPathForProjectGrouping(args.file_path, homeDir);
            if (!isAbsoluteLocalPath(file)) continue;
            const fileKey = JSON.stringify([machineId, file]);
            const index = firstWriter.get(fileKey);
            if (index === undefined) firstWriter.set(fileKey, rows.length);
            else if (index !== rows.length) {
                overlappingWrite = true;
                if (!rows[index].overlappingWrite) rows[index] = { ...rows[index], overlappingWrite: true };
            }
        }
        const progressAt = progressTimestamps.length > 0 ? Math.max(...progressTimestamps) : null;
        const advice = decision?.outcome === 'suggested' && (supervised || decision.action === 'workbench.inspect')
            && decision.at >= (progressAt ?? 0) && decision.at >= (requestAt ?? 0);
        rows.push({
            decision, supervised, advice, apiFailure: review?.apiFailure,
            overlappingWrite,
            projectKey: machineId && pathKey ? JSON.stringify([params.serverId, machineId, pathKey]) : null,
            status: review?.reason ?? (attention ? needsHuman ? 'pending' : 'supervising' : entry.working ? 'working' : 'idle'),
            key,
            serverId: entry.serverId,
            sessionId: entry.sessionId,
            session: entry.session,
            needsHuman,
            humanWaitAt,
            progressAt,
            pendingPermissions: permissionRequests,
            pendingUserActions: userActionRequests,
            reviewReason: review?.reason ?? null,
        });
    }

    return rows.sort((left, right) => {
        if (left.needsHuman !== right.needsHuman) return left.needsHuman ? -1 : 1;
        const order = left.needsHuman
            ? (left.humanWaitAt ?? Number.POSITIVE_INFINITY) - (right.humanWaitAt ?? Number.POSITIVE_INFINITY)
            : (right.progressAt ?? Number.NEGATIVE_INFINITY) - (left.progressAt ?? Number.NEGATIVE_INFINITY);
        if (Number.isFinite(order) && order !== 0) return order;
        if (left.needsHuman && left.humanWaitAt !== right.humanWaitAt) return left.humanWaitAt === null ? 1 : -1;
        if (!left.needsHuman && left.progressAt !== right.progressAt) return left.progressAt === null ? 1 : -1;
        return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });
}
