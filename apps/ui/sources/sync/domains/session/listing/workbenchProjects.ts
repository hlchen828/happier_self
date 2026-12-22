import { summarizeProjectChecklist } from '@happier-dev/protocol';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { derivePendingRequestFlagsFromSession } from '../pending/listPendingSessionRequests';
import type { SessionWorkbenchRow } from './sessionWorkbenchViewData';

type ProjectStatus = 'failed' | 'blocked' | 'pending' | 'working' | 'review' | 'incomplete' | 'accepted';
export type WorkbenchProject = ReturnType<typeof summarizeProjectChecklist> & Readonly<{
    key: string;
    projectKey: string;
    machine: string;
    path: string;
    count: number;
    history: number;
    revision: string;
    status: ProjectStatus;
    canReview: boolean;
}>;

function digest(data: unknown) {
    return bytesToHex(sha256(utf8ToBytes(JSON.stringify(data))));
}

function readEvidence(row: SessionWorkbenchRow) {
    const meta = row.session.metadata;
    return meta && 'sessionWorkStateV1' in meta ? meta.sessionWorkStateV1 : null;
}

function requiresInput(row: SessionWorkbenchRow) {
    if (row.status === 'pending' || row.status === 'supervising' || Number(row.session.pendingCount) > 0
        || row.pendingPermissions.length || row.pendingUserActions.length || row.session.latestTurnStatus === 'cancelled') return true;
    const flags = 'agentState' in row.session ? derivePendingRequestFlagsFromSession(row.session) : row.session;
    return flags.hasPendingPermissionRequests || flags.hasPendingUserActionRequests;
}

export function buildWorkbenchProjects(rows: readonly SessionWorkbenchRow[], scope: ServerAccountScope,
    supervisorId?: string | null, reviews: Readonly<Record<string, string>> = {}) {
    const groups = new Map<string, SessionWorkbenchRow[]>();
    let ungrouped = 0;
    let unresolved = false;
    for (const row of rows) {
        if (row.session.metadata?.supervisionSessionV1 || row.sessionId === supervisorId) continue;
        if (!row.projectKey) {
            if (!row.session.metadata) unresolved = true;
            ungrouped++;
            continue;
        }
        const group = groups.get(row.projectKey);
        if (group) group.push(row);
        else groups.set(row.projectKey, [row]);
    }
    const projects: WorkbenchProject[] = [];
    for (const [projectKey, members] of groups) {
        const key = digest([scope.serverId, scope.accountId, projectKey]);
        const metadata = members[0].session.metadata!;
        const facts = members.map(readEvidence);
        const checklist = summarizeProjectChecklist(facts);
        if (unresolved) checklist.percent = null;
        const revision = checklist.percent !== 100 ? '' : digest(members.map(({ session, progressAt }, i) => JSON.stringify([
            session.id, session.seq, progressAt, session.latestTurnStatus, facts[i],
        ])).sort());
        const status: ProjectStatus = members.some(row => row.status === 'failed' || row.session.latestTurnStatus === 'failed' || row.apiFailure) ? 'failed'
            : checklist.blocked || members.some(row => Number(row.session.pendingBlockedCount) > 0) ? 'blocked'
            : members.some(requiresInput) ? 'pending'
            : members.some(row => row.status === 'working' || row.session.latestTurnStatus === 'in_progress' || row.session.thinking) ? 'working'
            : checklist.percent !== 100 ? 'incomplete' : reviews[key] === revision ? 'accepted' : 'review';
        projects.push({ ...checklist, key, projectKey, revision, status, count: members.length,
            history: members.filter(row => !row.session.active).length, path: metadata.path,
            machine: metadata.host ? `${metadata.host} · ${metadata.machineId}` : metadata.machineId!,
            canReview: (status === 'review' || status === 'accepted') && members.every(row => row.session.accessLevel !== 'view') });
    }
    const priority: Record<ProjectStatus, number> = { failed: 0, blocked: 1, pending: 2, review: 3, working: 4, incomplete: 5, accepted: 6 };
    projects.sort((a, b) => priority[a.status] - priority[b.status] || a.path.localeCompare(b.path) || a.key.localeCompare(b.key));
    return { projects, ungrouped };
}

export function projectChanges(previous: readonly WorkbenchProject[] | null, next: readonly WorkbenchProject[]) {
    if (!previous) return [];
    const before = new Map(previous.map(project => [project.key, project.status]));
    return next.flatMap(({ key, status }) => before.get(key) !== status &&
        (status === 'failed' || status === 'blocked' || status === 'pending' || status === 'review') ? [status] : []);
}
