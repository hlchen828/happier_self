import { redactBugReportSensitiveText, SessionWorkStateV1Schema, summarizeProjectChecklist } from '@happier-dev/protocol';
import type { SessionSupervisionStateV1 } from '@happier-dev/protocol/socketRpc';
import { isOwnedSupervisionCandidate, type createAccountSessionIndex, type SupervisionChange } from './accountSessionIndex';

type Index = ReturnType<typeof createAccountSessionIndex>;
type Row = ReturnType<Index['values']>[number];
type Progress = NonNullable<ReturnType<Index['progress']>>;
const projectKey = (row: Row) => JSON.stringify([row.machineId, row.path?.trim() ? row.path : null, row.path?.trim() ? null : row.id]);

function canReview(facts: Omit<Progress, 'machineId' | 'workState'>): boolean {
    return (!facts.turn || facts.turn === 'completed') && !facts.running && !facts.lastIssue
        && !facts.pendingMessages && !facts.pendingRequests && !facts.permissions && !facts.questions && !facts.blockedMessages;
}

function completedChecklist(row: Row, facts: Progress) {
    if (!row.path?.trim() || !canReview(facts) || summarizeProjectChecklist([facts.workState]).percent !== 100) return null;
    const state = SessionWorkStateV1Schema.parse(facts.workState);
    const items = state.items.filter(item => item.status === 'complete')
        .map(item => JSON.stringify([item.id, item.kind, item.title, item.completedAt])).sort();
    return JSON.stringify([row.id, projectKey(row), items]);
}

function checklistFor(snapshots: unknown[], complete: boolean) {
    const checklist = summarizeProjectChecklist(snapshots);
    return complete ? checklist : { ...checklist, percent: null };
}

type Binding = Readonly<{ supervisorSessionId: string; runtimeId: string; managedMachineId?: string }>;

export function matchesSupervisionGrant(binding: Binding, grant: SessionSupervisionStateV1 | null): boolean {
    return !!grant?.supported && grant.enabled && grant.supervisorSessionId === binding.supervisorSessionId
        && grant.supervisorRuntimeId === binding.runtimeId;
}

/** Only the index sees unconfirmed account rows. A cached grant is a candidate, never authorization. */
export function createSupervisionReports(params: Binding & Readonly<{
    index: Index;
    verify: (sessionId: string) => Promise<Progress>;
}>) {
    const { index, managedMachineId } = params;
    const candidate = (id: string) => {
        const row = index.currentSession(id);
        if (!row || row.id === params.supervisorSessionId || !isOwnedSupervisionCandidate(row)
            || !matchesSupervisionGrant(params, index.supervision(id))
            || (managedMachineId !== undefined && row.machineId !== managedMachineId)) return null;
        return row;
    };
    const target = (id: string) => {
        const row = candidate(id);
        const facts = index.progress(id);
        return row && facts?.machineId && facts.machineId === row.machineId ? { row, facts } : null;
    };
    type Target = NonNullable<ReturnType<typeof target>>;
    const targets = () => index.values().filter(row => candidate(row.id));
    const project = (group: Target[], complete: boolean) => {
        const { row } = group[0]!;
        return {
            machineId: row.machineId, path: row.path?.trim() ? row.path : null, complete,
            checklist: checklistFor(group.map(t => t.facts.workState), complete),
            sessions: group.map(({ row, facts }) => {
                const { workState, machineId: _machineId, ...signals } = facts;
                return { id: row.id, title: row.title ? redactBugReportSensitiveText(row.title) : null,
                    active: row.active, ...signals, checklist: summarizeProjectChecklist([workState]) };
            }),
        };
    };
    const read = async (selected?: ReadonlySet<string>) => {
        const requested = targets().filter(row => !selected || selected.has(row.id));
        const verified = await Promise.all(requested.map(async row => {
            const entry = target(row.id);
            if (!entry) return null;
            try {
                const facts = await params.verify(row.id);
                return facts.machineId === entry.row.machineId ? { ...entry, indexed: entry.facts, facts } : null;
            } catch { return null; }
        }));
        // Discard a target changed or revoked while another target's live check was outstanding.
        const groups = new Map<string, Target[]>();
        const snapshots = new Map<string, unknown>();
        for (const entry of verified) {
            if (!entry || target(entry.row.id)?.facts !== entry.indexed) continue;
            const key = projectKey(entry.row);
            const group = groups.get(key) ?? [];
            group.push(entry);
            groups.set(key, group);
            snapshots.set(entry.row.id, entry.facts.workState);
        }
        const missing = new Set([...requested, ...targets()].filter(row => !snapshots.has(row.id)).map(projectKey));
        const covered = index.coverageComplete();
        const complete = covered && !missing.size && requested.every(row => !!row.path?.trim());
        return { untrustedTaskData: true, coverage: 'confirmed_takeovers', complete,
            projects: Array.from(groups, ([key, group]) => project(group, covered && !missing.has(key) && !!group[0]!.row.path?.trim())),
            checklist: checklistFor([...snapshots.values()], complete) };
    };
    let remindedFor: string | null = null;
    const notification = async (changed: ReadonlyMap<string, SupervisionChange>) => {
        const rows = targets();
        const progress = new Set(rows.filter(row => changed.get(row.id) === 'progress').map(row => row.id));
        if (!progress.size && !rows.some(row => changed.has(row.id))) return null;
        const completed = rows.map(row => {
            const entry = target(row.id);
            return entry ? completedChecklist(row, entry.facts) : null;
        });
        const scope = index.coverageComplete() && !completed.includes(null) ? JSON.stringify(completed.sort()) : null;
        // Queue depth alone isn't work. Only recheck a drained queue for a possible first reminder.
        const reviewDue = !!scope && scope !== remindedFor;
        if (!progress.size && !reviewDue) return null;
        if (!scope) remindedFor = null;
        // Verify every candidate before reminding. A changed target can also invalidate a previous reminder.
        const report = await read(reviewDue ? undefined : progress);
        const sessions = report.projects.flatMap(project => project.sessions);
        if (sessions.some(session => !canReview(session) || session.checklist.percent !== 100)) remindedFor = null;
        if (!sessions.length) return null;
        const remindHumanReview = reviewDue && report.complete && report.checklist.percent === 100 && sessions.every(canReview);
        if (remindHumanReview) remindedFor = scope;
        else if (!progress.size) return null;
        return { ...report, remindHumanReview };
    };
    return { read, notification, target };
}
