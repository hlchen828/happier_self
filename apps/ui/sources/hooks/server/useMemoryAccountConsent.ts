import * as React from 'react';
import { getCurrentAuth, useAuth } from '@/auth/context/AuthContext';
import { createManagedAccountClient } from '@/sync/api/account/apiManagedAccounts';
import { storage } from '@/sync/domains/state/storage';
import { useActiveServerSnapshot } from './useActiveServerSnapshot';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { parseToken } from '@/utils/auth/parseToken';

const subscribeNothing = () => () => {};
function readAccountId(token: string | undefined): string | null {
    try { return token ? parseToken(token) : null; } catch { return null; }
}
export function useMemoryAccountEnabled(demanded = true): boolean {
    const { credentials, credentialsScope } = useAuth();
    const server = useActiveServerSnapshot();
    const accountId = React.useMemo(() => readAccountId(credentials?.token), [credentials?.token]);
    const scoped = credentialsScope?.serverId === server.serverId
        && credentialsScope.serverUrl === server.serverUrl && credentialsScope.generation === server.generation;
    return React.useSyncExternalStore(demanded ? storage.subscribe : subscribeNothing, () => {
        const profile = storage.getState().profile;
        return demanded && scoped && accountId !== null && profile.id === accountId && profile.memorySearchEnabled === true;
    });
}

/** Explicit feature-disable intents revoke server authority even when the memory screen is absent. */
export async function revokeCurrentAccountMemoryConsent(): Promise<void> {
    const auth = getCurrentAuth();
    if (!auth?.credentials || !auth.credentialsScope) throw new Error('An authenticated account is required');
    const token = auth.credentials.token;
    const scope = auth.credentialsScope;
    const accountId = readAccountId(token);
    const isCurrent = () => {
        const current = getCurrentAuth();
        const server = getActiveServerSnapshot();
        return accountId !== null && storage.getState().profile.id === accountId
            && current?.credentials?.token === token
            && current.credentialsScope?.serverId === scope.serverId
            && current.credentialsScope.generation === scope.generation
            && server.serverId === scope.serverId && server.serverUrl === scope.serverUrl && server.generation === scope.generation;
    };
    if (!isCurrent()) throw new Error('The authenticated account is changing');
    const state = storage.getState();
    if (state.profile.memorySearchEnabled !== false) state.applyProfile({ ...state.profile, memorySearchEnabled: false });
    const result = await createManagedAccountClient(auth.credentials, scope).setMemoryConsent(false);
    if (!isCurrent()) throw new Error('The authenticated account changed while revoking memory consent');
    if (result.enabled) throw new Error('The server did not revoke memory consent');
}

/** Consent is an authenticated account fact, projected through the existing profile lifecycle. */
export function useMemoryAccountConsent(demanded: boolean) {
    const { credentials, credentialsScope } = useAuth();
    const server = useActiveServerSnapshot();
    const accountId = storage((state) => state.profile.id);
    const consent = useMemoryAccountEnabled(demanded);
    const [loaded, setLoaded] = React.useState<Readonly<{
        token: string; accountId: string; generation: number; supported: boolean; canManageMachines: boolean;
    }> | null>(null);
    const [error, setError] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const requestRef = React.useRef<AbortController | null>(null);
    const scoped = credentialsScope?.serverId === server.serverId
        && credentialsScope.serverUrl === server.serverUrl
        && credentialsScope.generation === server.generation
        && accountId !== '' && readAccountId(credentials?.token) === accountId;
    const isCurrent = React.useCallback(() => {
        const auth = getCurrentAuth();
        const currentServer = getActiveServerSnapshot();
        return currentServer.serverId === server.serverId && currentServer.generation === server.generation && scoped && auth?.credentials?.token === credentials?.token
            && auth?.credentialsScope?.serverId === credentialsScope?.serverId
            && auth?.credentialsScope?.generation === credentialsScope?.generation
            && storage.getState().profile.id === accountId;
    }, [accountId, credentials?.token, credentialsScope?.generation, credentialsScope?.serverId, scoped, server.generation, server.serverId]);

    const [attempt, retry] = React.useReducer((value: number) => value + 1, 0);
    React.useEffect(() => {
        setSaving(false);
        if (!demanded || !credentials || !credentialsScope || !scoped) return;
        const startedProfile = storage.getState().profile;
        const controller = new AbortController();
        requestRef.current = controller;
        setError(false);
        const client = createManagedAccountClient(credentials, credentialsScope, { signal: controller.signal });
        void Promise.all([client.getMemoryConsent(), client.getAccess()]).then(([result, access]) => {
            if (controller.signal.aborted || !isCurrent()) return;
            const state = storage.getState();
            if ((!result.enabled || state.profile === startedProfile) && state.profile.memorySearchEnabled !== result.enabled) state.applyProfile({ ...state.profile, memorySearchEnabled: result.enabled });
            setLoaded({ token: credentials.token, accountId, generation: server.generation, supported: result.supported,
                canManageMachines: !access.managed || access.role === 'admin' });
        }).catch(() => {
            if (controller.signal.aborted || !isCurrent()) return;
            setLoaded(null);
            setError(true);
        });
        return () => { controller.abort(); requestRef.current?.abort(); };
    }, [accountId, attempt, credentials, credentialsScope, demanded, isCurrent, scoped, server.generation]);

    const ready = demanded && scoped && loaded?.accountId === accountId && loaded?.token === credentials?.token && loaded?.generation === server.generation;
    const setEnabled = React.useCallback(async (enabled: boolean) => {
        if (!ready || !credentials || !credentialsScope || !isCurrent() || saving) return;
        requestRef.current?.abort();
        const controller = new AbortController();
        requestRef.current = controller;
        setSaving(true);
        setError(false);
        // Hide revoked content immediately; a failed write remains visibly disabled and retryable.
        if (!enabled) {
            const state = storage.getState();
            state.applyProfile({ ...state.profile, memorySearchEnabled: false });
        }
        const startedProfile = storage.getState().profile;
        try {
            const result = await createManagedAccountClient(credentials, credentialsScope, { signal: controller.signal }).setMemoryConsent(enabled);
            if (controller.signal.aborted || !isCurrent()) return;
            const state = storage.getState();
            if ((!result.enabled || state.profile === startedProfile) && state.profile.memorySearchEnabled !== result.enabled) state.applyProfile({ ...state.profile, memorySearchEnabled: result.enabled });
            setLoaded((previous) => previous ? { ...previous, supported: result.supported } : previous);
        } catch {
            if (!controller.signal.aborted && isCurrent()) setError(true);
        } finally {
            if (!controller.signal.aborted && isCurrent()) setSaving(false);
        }
    }, [credentials, credentialsScope, isCurrent, ready, saving]);

    return { enabled: ready && loaded?.supported === true && consent, supported: ready && loaded?.supported === true,
        canManageMachines: ready && loaded?.canManageMachines === true, loading: demanded && !ready && !error,
        saving, error, setEnabled, retry };
}
