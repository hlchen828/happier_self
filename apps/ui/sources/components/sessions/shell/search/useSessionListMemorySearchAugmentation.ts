import * as React from 'react';
import { getCurrentAuth, useAuth } from '@/auth/context/AuthContext';

import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { storage, useFirstVisibleMachineId } from '@/sync/domains/state/storage';
import { useMemoryAccountEnabled } from '@/hooks/server/useMemoryAccountConsent';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { fetchDaemonMemoryStatus } from '@/sync/domains/memory/fetchDaemonMemoryStatus';
import { isDaemonMemorySearchUsable } from '@/sync/domains/memory/isDaemonMemorySearchUsable';
import { searchDaemonMemory } from '@/sync/domains/memory/searchDaemonMemory';

import { sessionTagKey } from '../sessionTagUtils';

export const SESSION_LIST_MEMORY_SEARCH_DEBOUNCE_MS = 300;
export const SESSION_LIST_MEMORY_SEARCH_MIN_QUERY_LENGTH = 2;
const SESSION_LIST_MEMORY_SEARCH_MAX_RESULTS = 50;

const EMPTY_MEMORY_MATCHED_SESSION_KEYS: ReadonlySet<string> = Object.freeze(new Set<string>());
const subscribeNothing = () => () => {};
const EMPTY_STATE: SessionListMemorySearchAugmentationState = { memoryMatchedSessionKeys: EMPTY_MEMORY_MATCHED_SESSION_KEYS, isSearchingMemory: false };

function resolveIdleMemorySearchState(
    current: SessionListMemorySearchAugmentationState,
    memorySearchUnavailableReason?: string,
): SessionListMemorySearchAugmentationState {
    const hasMemoryMatches = current.memoryMatchedSessionKeys.size > 0;
    if (
        !hasMemoryMatches
        && current.isSearchingMemory === false
        && current.memorySearchUnavailableReason === memorySearchUnavailableReason
    ) {
        return current;
    }
    return {
        ...current,
        memoryMatchedSessionKeys: EMPTY_MEMORY_MATCHED_SESSION_KEYS,
        isSearchingMemory: false,
        memorySearchUnavailableReason,
    };
}

function buildCandidateSignature(candidateSessionKeys: ReadonlySet<string>): string {
    if (candidateSessionKeys.size === 0) return '';
    return [...candidateSessionKeys].sort().join('\u0001');
}

function resolveRefreshingMemorySearchState(
    current: SessionListMemorySearchAugmentationState,
    normalizedQuery: string,
): SessionListMemorySearchAugmentationState {
    if (current.lastSuccessfulQuery === normalizedQuery) {
        if (!current.isSearchingMemory && current.memorySearchUnavailableReason === undefined) {
            return current;
        }
        return {
            ...current,
            isSearchingMemory: false,
            memorySearchUnavailableReason: undefined,
        };
    }
    return resolveIdleMemorySearchState(current);
}

export type SessionListMemorySearchAugmentationState = Readonly<{
    memoryMatchedSessionKeys: ReadonlySet<string>;
    isSearchingMemory: boolean;
    memorySearchUnavailableReason?: string;
    lastSuccessfulQuery?: string;
}>;

export function useSessionListMemorySearchAugmentation(input: Readonly<{
    searchQuery: string;
    getCandidateSessionKeys: () => ReadonlySet<string>;
    enabled?: boolean;
}>): SessionListMemorySearchAugmentationState {
    const memorySearchEnabled = useFeatureEnabled('memory.search');
    const token = useAuth().credentials?.token;
    const server = useActiveServerSnapshot();
    const serverId = server.serverId;
    const normalizedQuery = input.searchQuery.trim();
    const searchDemanded = input.enabled !== false
        && memorySearchEnabled
        && normalizedQuery.length >= SESSION_LIST_MEMORY_SEARCH_MIN_QUERY_LENGTH
        && Boolean(serverId);
    const consent = useMemoryAccountEnabled(searchDemanded);
    const accountId = React.useSyncExternalStore(searchDemanded ? storage.subscribe : subscribeNothing,
        () => searchDemanded ? storage.getState().profile.id : null);
    const machineId = useFirstVisibleMachineId(searchDemanded && consent);
    const candidateSessionKeys = React.useMemo(
        () => searchDemanded && machineId
            ? input.getCandidateSessionKeys()
            : EMPTY_MEMORY_MATCHED_SESSION_KEYS,
        [input.getCandidateSessionKeys, machineId, searchDemanded],
    );
    const candidateSignature = React.useMemo(
        () => buildCandidateSignature(candidateSessionKeys),
        [candidateSessionKeys],
    );
    const candidateSessionKeysRef = React.useRef(candidateSessionKeys);
    candidateSessionKeysRef.current = candidateSessionKeys;
    const requestIdRef = React.useRef(0);
    const [state, setState] = React.useState<SessionListMemorySearchAugmentationState>({
        memoryMatchedSessionKeys: EMPTY_MEMORY_MATCHED_SESSION_KEYS,
        isSearchingMemory: false,
    });

    React.useEffect(() => {
        const requestId = requestIdRef.current + 1;
        requestIdRef.current = requestId;
        const controller = new AbortController();
        const isCurrent = () => !controller.signal.aborted && requestIdRef.current === requestId
            && getActiveServerSnapshot().serverId === serverId && getActiveServerSnapshot().generation === server.generation
            && getCurrentAuth()?.credentials?.token === token
            && storage.getState().profile.id === accountId && storage.getState().profile.memorySearchEnabled === true;

        if (
            input.enabled === false
            || !memorySearchEnabled
            || !consent
            || normalizedQuery.length < SESSION_LIST_MEMORY_SEARCH_MIN_QUERY_LENGTH
            || !serverId
            || !machineId
            || candidateSignature.length === 0
        ) {
            setState((current) => resolveIdleMemorySearchState(current));
            return;
        }

        setState((current) => resolveRefreshingMemorySearchState(current, normalizedQuery));

        const timeout = setTimeout(() => {
            void (async () => {
                try {
                    if (!isCurrent()) return;
                    setState((current) => ({
                        ...current,
                        isSearchingMemory: true,
                        memorySearchUnavailableReason: undefined,
                    }));

                    const status = await fetchDaemonMemoryStatus({ serverId, machineId });
                    if (!isCurrent()) return;
                    if (!isDaemonMemorySearchUsable(status)) {
                        setState((current) => resolveIdleMemorySearchState(current, 'unusable'));
                        return;
                    }

                    const result = await searchDaemonMemory({
                        serverId,
                        machineId,
                        query: normalizedQuery,
                        scope: { type: 'global' },
                        mode: 'auto',
                        maxResults: SESSION_LIST_MEMORY_SEARCH_MAX_RESULTS,
                        signal: controller.signal,
                        isCurrent,
                    });
                    if (!isCurrent()) return;

                    if (!result.ok) {
                        setState((current) => resolveIdleMemorySearchState(current, result.errorCode));
                        return;
                    }

                    const candidateSessionKeys = candidateSessionKeysRef.current;
                    const nextKeys = new Set<string>();
                    for (const hit of result.hits) {
                        const key = sessionTagKey(serverId, hit.sessionId);
                        if (candidateSessionKeys.has(key)) {
                            nextKeys.add(key);
                        }
                    }
                    setState({
                        memoryMatchedSessionKeys: nextKeys.size > 0 ? nextKeys : EMPTY_MEMORY_MATCHED_SESSION_KEYS,
                        isSearchingMemory: false,
                        lastSuccessfulQuery: normalizedQuery,
                    });
                } catch {
                    if (!isCurrent()) return;
                    setState((current) => resolveIdleMemorySearchState(current, 'rpc_error'));
                }
            })();
        }, SESSION_LIST_MEMORY_SEARCH_DEBOUNCE_MS);

        return () => {
            controller.abort();
            clearTimeout(timeout);
        };
    }, [
        accountId,
        token,
        consent,
        server.generation,
        candidateSignature,
        input.enabled,
        machineId,
        memorySearchEnabled,
        normalizedQuery,
        serverId,
    ]);

    return searchDemanded && consent ? state : EMPTY_STATE;
}
