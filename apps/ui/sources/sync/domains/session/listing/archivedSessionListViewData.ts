import type { Session } from '@/sync/domains/state/storageTypes';
import type { MachineDisplayRenderable } from '@/sync/domains/machines/machineDisplayRenderable';
import type { SessionListRenderableSession } from './sessionListRenderable';
import type { SessionListViewItem } from './sessionListViewData';
import { resolveSessionWorkspacePresentation } from './sessionWorkspacePresentation';
import { normalizeNonEmptyString } from '@/utils/strings/normalizeNonEmptyString';
import { formatPathRelativeToHome } from '@/utils/sessions/formatPathRelativeToHome';
import { normalizeSessionPathForProjectGrouping } from './sessionListProjectGroupingKeys';

export type ArchivedScreenSession = Session | (SessionListRenderableSession & { serverId?: string });
export type ArchivedSessionListRow =
    | Readonly<{ type: 'machine' | 'directory'; key: string; title: string; collapsed: boolean }>
    | Readonly<{ type: 'session'; key: string; session: ArchivedScreenSession;
        isFirst: boolean; isLast: boolean; isSingle: boolean; archived: boolean }>
    | Readonly<{ type: 'section'; key: string; title: string }>;

const EMPTY_MACHINES: Readonly<Record<string, MachineDisplayRenderable>> = Object.freeze({});

export function getArchivedSessionKey(session: ArchivedScreenSession): string {
    const serverId = normalizeNonEmptyString(session.serverId);
    return serverId ? `${serverId}:${session.id}` : session.id;
}

/** Unopened sessions may only have a list summary. Full records supersede it even after restore or resume. */
export function resolveArchivedScreenSessions(params: Readonly<{
    listsByServerId: Readonly<Record<string, readonly SessionListViewItem[] | null>>;
    fullSessions: readonly Session[];
    hideInactiveSessions: boolean;
    pinnedSessionKeys: ReadonlySet<string>;
}>) {
    const byKey = new Map<string, ArchivedScreenSession>();
    for (const [serverId, items] of Object.entries(params.listsByServerId)) {
        if (!items) continue;
        for (const item of items) {
            if (item.type !== 'session') continue;
            if (item.session.archivedAt == null && (!params.hideInactiveSessions || item.session.active)) continue;
            const session = { ...item.session, serverId: normalizeNonEmptyString(item.serverId) ?? serverId };
            byKey.set(getArchivedSessionKey(session), session);
        }
    }
    for (const session of params.fullSessions) byKey.set(getArchivedSessionKey(session), session);

    const archivedSessions: ArchivedScreenSession[] = [];
    const hiddenInactiveSessions: ArchivedScreenSession[] = [];
    for (const [key, session] of byKey) {
        if (session.archivedAt != null) archivedSessions.push(session);
        else if (params.hideInactiveSessions && !session.active && !params.pinnedSessionKeys.has(key)) {
            hiddenInactiveSessions.push(session);
        }
    }
    return { archivedSessions, hiddenInactiveSessions };
}

/** Use the same instant for the subtitle and ordering. Editing a stopped session isn't activity. */
export function getSessionHistoryTimestamp(session: ArchivedScreenSession, archived: boolean): number | null {
    const time = archived ? session.archivedAt : session.activeAt;
    if (typeof time !== 'number' || !Number.isFinite(time) || (!archived && time <= 0)) return null;
    // ECMAScript Date's representable range in milliseconds.
    return Math.abs(time) <= 8_640_000_000_000_000 ? time : null;
}

function buildSessionRows(sessions: readonly ArchivedScreenSession[], archived: boolean): ArchivedSessionListRow[] {
    return sessions.map((session, index) => ({ type: 'session', key: getArchivedSessionKey(session), session,
        isFirst: index === 0, isLast: index === sessions.length - 1, isSingle: sessions.length === 1, archived }));
}

/** Each section groups by actual checkout path and owns its machine and directory folds. */
export function buildArchivedSessionListViewData(params: Readonly<{
    section: 'archive' | 'inactive';
    sessions: readonly ArchivedScreenSession[];
    machinesByServerId: Readonly<Record<string, Readonly<Record<string, MachineDisplayRenderable>>>>;
    collapsedKeys: ReadonlySet<string>;
    unknownMachineTitle: string;
    unknownPathTitle: string;
}>): ArchivedSessionListRow[] {
    const machines = new Map<string, { key: string; title: string;
        directories: Map<string, { key: string; title: string; sessions: ArchivedScreenSession[] }> }>();
    for (const session of params.sessions) {
        const serverId = normalizeNonEmptyString(session.serverId);
        const workspace = resolveSessionWorkspacePresentation({ metadata: session.metadata,
            machines: serverId ? params.machinesByServerId[serverId] ?? EMPTY_MACHINES : EMPTY_MACHINES,
            groupGitWorktreesByRepository: false, workspacePathDisplayModeV1: 'path' });
        const machineKey = `${params.section}-machine:${JSON.stringify([serverId, workspace.machineId])}`;
        let machine = machines.get(machineKey);
        if (!machine) {
            machine = { key: machineKey, title: workspace.machineId ? workspace.machineLabel : params.unknownMachineTitle,
                directories: new Map() };
            machines.set(machineKey, machine);
        }
        const directoryKey = `${params.section}-directory:${JSON.stringify([serverId, workspace.machineId, workspace.pathKey])}`;
        let directory = machine.directories.get(directoryKey);
        if (!directory) {
            const homeDir = workspace.machine.metadata?.homeDir ?? session.metadata?.homeDir;
            const displayPath = formatPathRelativeToHome(workspace.pathKey,
                normalizeSessionPathForProjectGrouping(homeDir, undefined) || undefined);
            directory = { key: directoryKey, title: displayPath || params.unknownPathTitle, sessions: [] };
            machine.directories.set(directoryKey, directory);
        }
        directory.sessions.push(session);
    }
    const compareGroups = (a: { title: string; key: string }, b: { title: string; key: string }) =>
        a.title.localeCompare(b.title) || a.key.localeCompare(b.key);
    const rows: ArchivedSessionListRow[] = [];
    for (const machine of [...machines.values()].sort(compareGroups)) {
        const collapsed = params.collapsedKeys.has(machine.key);
        rows.push({ type: 'machine', key: machine.key, title: machine.title, collapsed });
        if (collapsed) continue;
        for (const directory of [...machine.directories.values()].sort(compareGroups)) {
            const directoryCollapsed = params.collapsedKeys.has(directory.key);
            rows.push({ type: 'directory', key: directory.key, title: directory.title, collapsed: directoryCollapsed });
            if (directoryCollapsed) continue;
            const archived = params.section === 'archive';
            directory.sessions.sort((a, b) => {
                const aAt = getSessionHistoryTimestamp(a, archived) ?? -Infinity;
                const bAt = getSessionHistoryTimestamp(b, archived) ?? -Infinity;
                return (aAt === bAt ? 0 : bAt - aAt) || getArchivedSessionKey(b).localeCompare(getArchivedSessionKey(a));
            });
            rows.push(...buildSessionRows(directory.sessions, archived));
        }
    }
    return rows;
}
