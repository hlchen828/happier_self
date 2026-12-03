import * as React from 'react';
import { useRouter } from 'expo-router';

import { useReleaseNotesLauncher, useReleaseNotesUnread } from '@/changelog/releaseNotes';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { ensureMachineUpdateFactsBackground } from '@/capabilities/ensureAgentInstallablesBackground';
import { useActiveServerAccountScope, useAllMachines } from '@/sync/domains/state/storage';
import { isMachineOnline } from '@/utils/sessions/machineUtils';
import { fireAndForget } from '@/utils/system/fireAndForget';

import { buildMachineUpdateGroups, readUpdatableInstallables, type UpdatesGroup } from './buildMachineUpdateGroups';
import { buildUpdatesSummary, type UpdatesSummary } from './items/buildUpdatesSummary';
import type { UpdateItem } from './items/updateItem';
import { useMachinesCapabilitySnapshots } from './machineCapabilitySnapshots';
import { markUpdateCompletionsSeen, refreshMachineUpdateFacts, runMachineItemUpdate, useMachineUpdateRuns, useUnseenUpdateCompletions, useUpdateBatch, useUpdateCheck, type UpdateAllProgress } from './machineUpdateRuns';
import { useThisComputerMachineId } from './useThisComputerMachineId';

export type { UpdatesGroup };

export type { UpdateAllProgress } from './machineUpdateRuns';

export type UpdatesContentModel = Readonly<{
    summary: UpdatesSummary;
    groups: readonly UpdatesGroup[];
    /** The newest machine third-party tool check behind these rows. */
    checkedAt: number | null;
    /** Online machines whose tools have not all answered yet (the header's "not checked" line). */
    uncheckedMachineCount: number;
    runItem: (item: UpdateItem) => Promise<void>;
    updateAll: () => Promise<void>;
    stopAfterCurrent: () => void;
    batch: UpdateAllProgress | null;
    checking: boolean;
    checkNow: () => void;
    /** Release notes remain normal navigation, not a Happier updater. */
    openWhatsNew: () => void;
    whatsNewUnread: boolean;
}>;

/**
 * The Updates surface's detail model, mounted only while the popover or the screen is open
 * (`apps/ui/AGENTS.md`): it asks each online machine for its agent CLI and helper versions through
 * the machine capability cache's own freshness policy, lists every row in the fixed order
 * This computer → other machines, and runs actions through their canonical executors.
 */
export function useUpdatesContentModel(): UpdatesContentModel {
    const router = useRouter();
    const thisMachineId = useThisComputerMachineId();
    const machines = useAllMachines();
    // One server scope for the rows, their facts, their runs and their refreshes.
    const serverId = useActiveServerSnapshot().serverId;
    const activeScope = useActiveServerAccountScope();
    const updateScope = activeScope?.serverId === serverId ? activeScope : null;
    const runs = useMachineUpdateRuns(serverId);
    const releaseNotes = useReleaseNotesUnread();
    const releaseNotesLauncher = useReleaseNotesLauncher();

    const installables = React.useMemo(readUpdatableInstallables, []);

    const onlineMachineIds = React.useMemo(() => {
        const ids = machines.filter((machine) => machine.id !== thisMachineId && isMachineOnline(machine)).map((machine) => machine.id);
        if (thisMachineId) ids.unshift(thisMachineId);
        return ids;
    }, [machines, thisMachineId]);
    const onlineKey = onlineMachineIds.join('\u0000');
    // Every machine's cached detect (offline ones keep their last-known rows); only online ones are asked.
    const machineIds = React.useMemo(() => machines.map((machine) => machine.id), [machines]);
    const snapshots = useMachinesCapabilitySnapshots(serverId, machineIds);
    // Opening the surface asks each online machine through the cache's existing freshness policy.
    React.useEffect(() => {
        void ensureMachineUpdateFactsBackground({ serverId, machineIds: onlineKey ? onlineKey.split('\u0000') : [] });
    }, [onlineKey, serverId]);

    const { groups, uncheckedMachineCount, factsCheckedAt } = React.useMemo(() => {
        const built = buildMachineUpdateGroups({
            machines,
            thisMachineId: thisMachineId,
            runs,
            snapshots,
            installables,
        });
        return { groups: built.groups, uncheckedMachineCount: built.uncheckedMachineCount, factsCheckedAt: built.checkedAt };
    }, [installables, machines, runs, snapshots, thisMachineId]);

    const allItems = React.useMemo(() => groups.flatMap((group) => group.items), [groups]);
    // Open Updates shows every result, so the pill's "Updated" is seen; a completion that lands
    // while the surface stays open is seen too (its row says so).
    const completions = useUnseenUpdateCompletions(updateScope);
    React.useEffect(() => {
        markUpdateCompletionsSeen(updateScope);
    }, [completions, updateScope]);
    // The same coverage the always-mounted summary ranks with, so the open header never says
    // "Up to date" while the pill says some tools were not checked.
    const summary = React.useMemo(
        () => buildUpdatesSummary(allItems, new Map(), { uncheckedMachineCount }),
        [allItems, uncheckedMachineCount],
    );

    const executeItem = React.useCallback(async (item: UpdateItem) => {
        const machineId = item.machineId;
        if (!machineId || !updateScope) return;
        await runMachineItemUpdate(item, { scope: updateScope });
    }, [updateScope]);

    // Pressing Update (or Update all) is the consent: the row runs inline, with its progress in place.
    const runItem = React.useCallback(async (item: UpdateItem) => {
        if (item.action.kind !== 'run') return;
        await executeItem(item);
    }, [executeItem]);

    const { batch, updateAll, stopAfterCurrent } = useUpdateBatch(updateScope, allItems, executeItem);

    const check = React.useCallback(async () => {
        const results = await Promise.allSettled([
            ...(onlineKey ? onlineKey.split('\u0000') : []).map((machineId) => refreshMachineUpdateFacts(serverId, machineId)),
        ]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
    }, [onlineKey, serverId]);
    const { checking, checkNow: runCheck } = useUpdateCheck(serverId, check);
    const checkNow = React.useCallback(() => {
        fireAndForget(runCheck(), { tag: 'Updates.checkNow' });
    }, [runCheck]);

    const openWhatsNew = React.useCallback(() => {
        if (releaseNotesLauncher.open()) return;
        router.push('/(app)/changelog');
    }, [releaseNotesLauncher, router]);

    const checkedAt = factsCheckedAt;

    return React.useMemo(() => ({
        summary,
        groups,
        checkedAt,
        uncheckedMachineCount,
        runItem,
        updateAll,
        stopAfterCurrent,
        batch,
        checkNow,
        checking,
        openWhatsNew,
        whatsNewUnread: releaseNotes.hasUnread,
    }), [batch, checkNow, checkedAt, checking, groups, openWhatsNew, releaseNotes.hasUnread, runItem, stopAfterCurrent, summary, uncheckedMachineCount, updateAll]);
}
