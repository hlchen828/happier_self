import { vi } from 'vitest';
import { profileDefaults } from '@/sync/domains/profiles/profile';
import { createReactiveStorageStoreMock } from '../mocks/storage';
import type { AuthCredentials } from '@/auth/storage/tokenStorage';
import type { ActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';

export function createMemoryAccountToken(accountId: string): string {
    return `hdr.${Buffer.from(JSON.stringify({ sub: accountId })).toString('base64')}.sig`;
}

/** Match AuthProvider's stable context value without replacing account/consent domain logic. */
export function createMemoryAccountAuthModuleMock(credentials: AuthCredentials, credentialsScope: ActiveServerSnapshot) {
    const auth = { credentials, credentialsScope };
    return { useAuth: () => auth, getCurrentAuth: () => auth };
}

/** Auth and HTTP are the boundaries; account parsing, consent and store subscriptions stay real. */
export function installMemoryAccountBoundaryMocks(options: Readonly<{
    enabled?: boolean;
    role?: 'admin' | 'member';
}> = {}) {
    const scope = { serverId: 'srv_1', serverUrl: 'http://memory-relay.test', generation: 1 };
    const credentials = { token: createMemoryAccountToken('memory-test-account'), secret: '{{SECRET_b3hpmv46}}' };
    const state = { enabled: options.enabled ?? true, role: options.role ?? 'admin' };
    const store = createReactiveStorageStoreMock({ profile: { ...profileDefaults, id: 'memory-test-account', memorySearchEnabled: state.enabled } });
    store.setState({ applyProfile: (profile) => store.setState({ profile }) });
    const fetch = vi.fn(async (url: string, init: RequestInit, _options: unknown, consume: (response: Response) => Promise<unknown>) => {
        let value: unknown;
        if (url.endsWith('/v1/account/access')) value = { managed: true, role: state.role, adminAccountId: 'admin', machineId: null };
        else if (url.endsWith('/v1/account/memory')) {
            if (init.method === 'PUT') state.enabled = JSON.parse(String(init.body)).enabled;
            value = { enabled: state.enabled };
        } else throw new Error(`Unexpected account request: ${url}`);
        return consume(new Response(JSON.stringify(value)));
    });
    vi.doMock('@/auth/context/AuthContext', () => createMemoryAccountAuthModuleMock(credentials, scope));
    vi.doMock('@/sync/domains/server/serverRuntime', () => ({ getActiveServerSnapshot: () => scope, subscribeActiveServer: () => () => {} }));
    vi.doMock('@/sync/http/client', async (original) => ({ ...await original<typeof import('@/sync/http/client')>(), serverFetch: fetch }));
    return { store, state, fetch, scope, credentials };
}
