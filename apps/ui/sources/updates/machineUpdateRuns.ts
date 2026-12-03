import * as React from 'react';

import { getInstallablesRegistryEntries } from '@/capabilities/installablesRegistry';
import { buildMachineUpdateFactsRequest } from '@/capabilities/requests';
import { prefetchMachineCapabilities } from '@/hooks/server/useMachineCapabilitiesCache';
import { buildAgentCliCapabilityId } from '@/capabilities/agentCliCapabilityId';
import { machineCapabilitiesInvoke } from '@/sync/ops';
import type { AgentId } from '@/agents/catalog/catalog';
import { t } from '@/text';
import { serverAccountScopeKeySuffix, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';

import type { UpdateItem, UpdateItemStep } from './items/updateItem';
import type { UpdateRunObservation } from './items/buildMachineUpdateItems';
import { recordUpdateCompleted } from './updateCompletions';
import { planUpdateAll } from './items/buildUpdatesSummary';

export type UpdateAllProgress = Readonly<{ done: number; total: number; stopping: boolean }>;

// The plan's lifetime is the update action's, so closing every detail view releases only its
// subscription. No discovery runs here: the explicit press supplies the already displayed items.
const batchesByScope = new Map<string, UpdateAllProgress>();
const batchListeners = new Set<() => void>();

function publishUpdateBatch(key: string, progress: UpdateAllProgress | null): void {
    if (progress) batchesByScope.set(key, progress);
    else batchesByScope.delete(key);
    for (const listener of batchListeners) listener();
}

export function readUpdateBatch(scope: ServerAccountScope | null): UpdateAllProgress | null {
    return scope ? batchesByScope.get(serverAccountScopeKeySuffix(scope)) ?? null : null;
}

export function stopUpdateBatch(scope: ServerAccountScope | null): void {
    if (!scope) return;
    const progress = readUpdateBatch(scope);
    if (progress && !progress.stopping) publishUpdateBatch(serverAccountScopeKeySuffix(scope), { ...progress, stopping: true });
}

export async function runUpdateBatch(
    scope: ServerAccountScope,
    items: readonly UpdateItem[],
    executeItem: (item: UpdateItem) => Promise<void>,
): Promise<void> {
    const key = serverAccountScopeKeySuffix(scope);
    if (batchesByScope.has(key)) return;
    const plan = planUpdateAll(items);
    if (plan.total === 0) return;
    const byId = new Map(items.map((item) => [item.id, item]));
    publishUpdateBatch(key, { done: 0, total: plan.total, stopping: false });
    const settle = () => {
        const progress = batchesByScope.get(key);
        if (progress) publishUpdateBatch(key, { ...progress, done: progress.done + 1 });
    };
    try {
        // Helpers → agents per machine; machines run side by side.
        const results = await Promise.allSettled([
            ...plan.machines.map(async (machine) => {
                for (const itemId of machine.itemIds) {
                    if (batchesByScope.get(key)?.stopping) return;
                    const item = byId.get(itemId);
                    if (item) await executeItem(item);
                    settle();
                }
            }),
        ]);
        // Keep the batch observable until every already-started machine settles, even when an
        // executor throws. Its existing row owner presents the error; preserve the rejected call.
        for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
        publishUpdateBatch(key, null);
    }
}

export function useUpdateBatch(
    scope: ServerAccountScope | null,
    items: readonly UpdateItem[],
    executeItem: (item: UpdateItem) => Promise<void>,
): Readonly<{
    batch: UpdateAllProgress | null;
    updateAll: () => Promise<void>;
    stopAfterCurrent: () => void;
}> {
    const key = scope ? serverAccountScopeKeySuffix(scope) : null;
    const read = React.useCallback(() => key ? batchesByScope.get(key) ?? null : null, [key]);
    const batch = React.useSyncExternalStore(
        React.useCallback((listener: () => void) => {
            batchListeners.add(listener);
            return () => { batchListeners.delete(listener); };
        }, []), read, read,
    );
    const updateAll = React.useCallback(async () => {
        if (scope) await runUpdateBatch(scope, items, executeItem);
    }, [executeItem, items, scope]);
    const stopAfterCurrent = React.useCallback(() => stopUpdateBatch(scope), [scope]);
    return { batch, updateAll, stopAfterCurrent };
}

/** Explicit checks outlive the view that started them, just like Update All. */
const checksByServer = new Map<string, Promise<void>>();
const checkListeners = new Set<() => void>();

export function useUpdateCheck(serverId: string, check: () => Promise<void>): Readonly<{
    checking: boolean;
    checkNow: () => Promise<void>;
}> {
    const read = React.useCallback(() => checksByServer.has(serverId), [serverId]);
    const checking = React.useSyncExternalStore(React.useCallback((listener: () => void) => {
        checkListeners.add(listener);
        return () => { checkListeners.delete(listener); };
    }, []), read, read);
    const checkNow = React.useCallback(() => {
        const current = checksByServer.get(serverId);
        if (current) return current;
        const pending = Promise.resolve().then(check).finally(() => {
            checksByServer.delete(serverId);
            for (const listener of checkListeners) listener();
        });
        checksByServer.set(serverId, pending);
        for (const listener of checkListeners) listener();
        return pending;
    }, [check, serverId]);
    return { checking, checkNow };
}

export {
    markUpdateCompletionsSeen,
    readUnseenUpdateCompletions,
    recordUpdateCompleted,
    useUnseenUpdateCompletions,
} from './updateCompletions';

/**
 * The one record of machine-side update runs started from this app (agent CLIs, helper
 * installables, another machine's Happier CLI). Each run is the executor's own call — a machine
 * capability invoke or the daemon's `cli.update.v1` system task — and the row reads its lifecycle
 * from here: in flight, failed with one sentence, or (a remote CLI) admitted by its task and waiting
 * for the machine to report the result it persisted. Success is never taken from the call itself: the row
 * re-reads the machine's facts afterwards.
 *
 * Module-level on purpose: the popover and the screen are two views of the same runs.
 */
type RunRecord =
    | Readonly<{ status: 'running' }>
    | Readonly<{ status: 'failed'; message: string; logPath?: string | null }>
    /**
     * A remote CLI update whose task confirmed it admitted the update (started the updater);
     * `baseline` is the machine's last-update fact at that moment.
     */
    | Readonly<{ status: 'accepted'; baseline: string }>
    | Readonly<{ status: 'finished' }>
    /** The runtime found the tool already current: nothing ran, and it is not an "Updated". */
    | Readonly<{ status: 'alreadyCurrent' }>;

type RunRecords = ReadonlyMap<string, RunRecord>;

/**
 * Runs per server scope (`serverId`): a run belongs to the server whose machines it was started on,
 * so switching servers neither shows it on the other server's rows nor redirects its calls.
 */
let recordsByServer: ReadonlyMap<string, RunRecords> = new Map();
const NO_RECORDS: RunRecords = new Map();
const listeners = new Set<() => void>();

function readScope(serverId: string): RunRecords {
    return recordsByServer.get(serverId) ?? NO_RECORDS;
}

function setRecord(serverId: string, itemId: string, record: RunRecord): void {
    const scope = new Map(readScope(serverId));
    scope.set(itemId, record);
    const next = new Map(recordsByServer);
    next.set(serverId, scope);
    recordsByServer = next;
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** One server's runs, outside React (the summary and tests read the same record). */
export function readMachineUpdateRuns(serverId: string): RunRecords {
    return readScope(serverId);
}

export function useMachineUpdateRuns(serverId: string): RunRecords {
    const read = React.useCallback(() => readScope(serverId), [serverId]);
    return React.useSyncExternalStore(subscribe, read, read);
}

const IDLE: UpdateRunObservation = { running: false, step: null, errorMessage: null };

/**
 * What a row's executor currently says. `lastUpdateSignature` is the remote CLI's current
 * last-update fact, so an accepted run stays "running" only until the machine reports anything new.
 */
export function observeMachineUpdateRun(
    runs: RunRecords,
    itemId: string,
    options: Readonly<{ step?: UpdateItemStep; lastUpdateSignature?: string }> = {},
): UpdateRunObservation {
    const record = runs.get(itemId);
    if (!record || record.status === 'finished') return IDLE;
    if (record.status === 'running') return { running: true, step: options.step ?? 'installing', errorMessage: null };
    if (record.status === 'failed') return { running: false, step: null, errorMessage: record.message, logPath: record.logPath ?? null };
    if (record.status === 'alreadyCurrent') return { running: false, step: null, errorMessage: null, alreadyCurrent: true };
    return record.baseline === (options.lastUpdateSignature ?? '')
        ? { running: true, step: 'reconnecting', errorMessage: null }
        : IDLE;
}

export function signatureOfLastUpdate(lastUpdate: unknown): string {
    return lastUpdate == null ? '' : JSON.stringify(lastUpdate);
}

/**
 * The runtime's reason when it is one short sentence; raw installer output (several lines, log
 * text) never becomes the row's words — its detail stays behind View log.
 */
function readRuntimeSentence(message: string): string | null {
    const text = message.trim();
    if (!text || text.length > 200 || /[\r\n]/.test(text)) return null;
    return /[.!?…]$/.test(text) ? text : null;
}

/** Known structured failures own their guidance; other failures may supply a runtime sentence. */
function describeInstallFailure({ code, message }: Readonly<{ code?: string; message: string }>): string {
    if (code === 'archive-expanded-byte-limit') return t('updates.row.archiveExpandedByteLimit');
    const runtimeSentence = readRuntimeSentence(message);
    if (runtimeSentence) return runtimeSentence;
    if (code === 'update-not-verified') return t('updates.row.updateNotVerified');
    if (code === 'update-not-available') return t('updates.row.updateItYourWay');
    return t('updates.row.failedGeneric');
}

/** Five minutes: the existing installer invoke budget (`InstallableDepInstaller`). */
const INSTALL_INVOKE_TIMEOUT_MS = 5 * 60_000;

/**
 * Re-reads that machine's update facts fresh (the daemon's cache bypassed, each agent CLI with its
 * latest version) through the capability-cache owner, so a finished update resolves its row and
 * the pill count from the machine's own answer.
 */
export function refreshMachineUpdateFacts(serverId: string, machineId: string): Promise<void> {
    return prefetchMachineCapabilities({ machineId, serverId, request: { ...buildMachineUpdateFactsRequest(), bypassCache: true } });
}

/**
 * Runs one machine row's update through its canonical executor, then re-reads that machine's facts
 * on the same `serverId` (success is re-read, never taken from the call).
 */
export async function runMachineItemUpdate(
    item: UpdateItem,
    context: Readonly<{ scope: ServerAccountScope; lastUpdateSignature?: string }>,
): Promise<void> {
    if (item.subject.kind === 'app' || item.subject.kind === 'happier-cli') {
        throw new Error('Happier updates are disabled');
    }
    const machineId = item.machineId;
    if (!machineId || item.action.kind !== 'run') return;
    // Captured once: mutation and polls authenticate as the account that initiated this row.
    const scope = context.scope;
    const serverId = scope.serverId;
    if (readScope(serverId).get(item.id)?.status === 'running') return;
    setRecord(serverId, item.id, { status: 'running' });

    const subject = item.subject;
    let completed: 'finished' | 'alreadyCurrent' | null = null;
    try {
        const request = subject.kind === 'agent-cli'
            // K6 — the catalog install owner, asked for an update of what it installed. Only an
            // explicit press reaches here, and pressing Update is the consent, a vendor's own
            // updater (`native`) included.
            ? {
                id: buildAgentCliCapabilityId(subject.agentId as AgentId),
                method: 'install',
                params: { intent: 'update', allowVendorRecipeExecution: true },
            }
            : subject.kind === 'installable'
                ? (() => {
                    const entry = getInstallablesRegistryEntries().find((candidate) => candidate.key === subject.key);
                    return entry ? { id: entry.capabilityId, method: 'upgrade' } : null;
                })()
                : null;
        if (!request) {
            setRecord(serverId, item.id, { status: 'failed', message: t('updates.row.failedGeneric') });
            return;
        }
        const result = await machineCapabilitiesInvoke(machineId, request, { ...scope, timeoutMs: INSTALL_INVOKE_TIMEOUT_MS });
        if (!result.supported) {
            setRecord(serverId, item.id, {
                status: 'failed',
                message: result.reason === 'not-supported' ? t('deps.installNotSupported') : t('updates.row.failedGeneric'),
            });
            return;
        }
        if (!result.response.ok) {
            setRecord(serverId, item.id, {
                status: 'failed',
                message: describeInstallFailure(result.response.error),
                logPath: typeof result.response.logPath === 'string' ? result.response.logPath : null,
            });
            return;
        }
        const outcome = result.response.result as { alreadyCurrent?: unknown } | null | undefined;
        if (outcome?.alreadyCurrent === true) {
            completed = 'alreadyCurrent';
            return;
        }
        completed = 'finished';
    } catch {
        setRecord(serverId, item.id, { status: 'failed', message: t('updates.row.failedGeneric') });
    } finally {
        await refreshMachineUpdateFacts(serverId, machineId);
        if (completed) {
            setRecord(serverId, item.id, { status: completed });
            if (completed === 'finished') recordUpdateCompleted(scope, item.id);
        }
    }
}
