import { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@/dev/testkit';
import { getActiveServerSnapshot } from '@/sync/domains/server/serverRuntime';
import { storage } from '@/sync/domains/state/storage';
import { profileDefaults } from '@/sync/domains/profiles/profile';
import { revokeCurrentAccountMemoryConsent, useMemoryAccountConsent } from './useMemoryAccountConsent';
import { createMemoryAccountToken } from '@/dev/testkit/harness/memoryAccountHarness';

const boundary = vi.hoisted(() => ({ fetch: vi.fn(), credentials: { token: 'account-a', secret: 'fixture-secret' } }));
vi.mock('@/sync/http/client', async (original) => ({ ...await original<typeof import('@/sync/http/client')>(), serverFetch: boundary.fetch }));
vi.mock('@/auth/context/AuthContext', async () => {
    const { getActiveServerSnapshot } = await import('@/sync/domains/server/serverRuntime');
    const credentialsScope = getActiveServerSnapshot();
    const auth = () => ({ credentials: boundary.credentials, credentialsScope });
    return { useAuth: auth, getCurrentAuth: auth };
});
vi.mock('@/sync/domains/state/storage', async () => {
    const { createStorageModuleStub, createReactiveStorageStoreMock } = await import('@/dev/testkit/mocks/storage');
    const store = createReactiveStorageStoreMock({});
    return createStorageModuleStub({ storage: store, getStorage: () => store });
});

function response(value: unknown) { return new Response(JSON.stringify(value)); }
function installNetwork(enabled = false, role = 'admin') {
    boundary.fetch.mockImplementation(async (url: string, init: RequestInit, _options: unknown, consume: (value: Response) => Promise<unknown>) => {
        if (url.endsWith('/access')) return consume(response({ managed: true, role, adminAccountId: 'admin', machineId: null }));
        if (init.method === 'PUT') enabled = JSON.parse(String(init.body)).enabled;
        return consume(response({ enabled }));
    });
}

beforeEach(() => {
    boundary.fetch.mockReset();
    boundary.credentials.token = createMemoryAccountToken('account-a');
    storage.setState({ profile: { ...profileDefaults, id: 'account-a', memorySearchEnabled: false },
        applyProfile: (profile) => storage.setState({ profile }) });
});

describe('account memory consent', () => {
    it('separates account opt-in from machine settings and follows own-account revocation', async () => {
        installNetwork(false);
        const hook = await renderHook(() => useMemoryAccountConsent(true));
        expect(hook.getCurrent()).toMatchObject({ enabled: false, supported: true, canManageMachines: true });
        await act(async () => { await hook.getCurrent().setEnabled(true); });
        expect(hook.getCurrent().enabled).toBe(true);
        expect(boundary.fetch.mock.calls.every(([url]) => String(url).includes('/v1/account/'))).toBe(true);
        await act(async () => { storage.getState().applyProfile({ ...storage.getState().profile, memorySearchEnabled: false }); });
        expect(hook.getCurrent().enabled).toBe(false);
        await hook.unmount();
    });

    it('clears a previous account immediately and refuses its late response after an account switch', async () => {
        installNetwork(true);
        const hook = await renderHook(() => useMemoryAccountConsent(true));
        expect(hook.getCurrent().enabled).toBe(true);
        let settle: ((response: Response) => void) | undefined;
        boundary.fetch.mockImplementation(async (url: string, _init: RequestInit, _options: unknown, consume: (response: Response) => Promise<unknown>) => {
            if (url.endsWith('/access')) return consume(response({ managed: true, role: 'member', adminAccountId: 'admin', machineId: null }));
            return new Promise<Response>((resolve) => { settle = resolve; }).then(consume);
        });
        boundary.credentials.token = createMemoryAccountToken('account-b');
        await act(async () => { storage.setState({ profile: { ...profileDefaults, id: 'account-b', memorySearchEnabled: false } }); });
        await hook.rerender();
        expect(hook.getCurrent().enabled).toBe(false);
        await hook.unmount();
        settle?.(response({ enabled: true }));
        await Promise.resolve();
        expect(storage.getState().profile.memorySearchEnabled).toBe(false);
    });

    it('does not restore consent from an older read after a pushed revocation', async () => {
        let settle: ((response: Response) => void) | undefined;
        boundary.fetch.mockImplementation(async (url: string, _init: RequestInit, _options: unknown, consume: (response: Response) => Promise<unknown>) => {
            if (url.endsWith('/access')) return consume(response({ managed: true, role: 'member', adminAccountId: 'admin', machineId: null }));
            return new Promise<Response>((resolve) => { settle = resolve; }).then(consume);
        });
        storage.setState({ profile: { ...profileDefaults, id: 'account-a', memorySearchEnabled: true } });
        const hook = await renderHook(() => useMemoryAccountConsent(true));
        await act(async () => { storage.getState().applyProfile({ ...storage.getState().profile, memorySearchEnabled: false }); });
        await act(async () => { settle?.(response({ enabled: true })); });
        expect(hook.getCurrent().enabled).toBe(false);
        expect(storage.getState().profile.memorySearchEnabled).toBe(false);
        await hook.unmount();
    });

    it('does not complete a feature-disable intent in a different account after its consent write awaits', async () => {
        let finish: ((response: Response) => void) | undefined;
        boundary.fetch.mockImplementation(async (_url: string, _init: RequestInit, _options: unknown, consume: (value: Response) => Promise<unknown>) =>
            new Promise<Response>((resolve) => { finish = resolve; }).then(consume));
        const pending = revokeCurrentAccountMemoryConsent();
        const outcome = pending.then(() => 'completed', () => 'cancelled');
        boundary.credentials.token = createMemoryAccountToken('account-b');
        storage.setState({ profile: { ...profileDefaults, id: 'account-b', memorySearchEnabled: true } });
        finish?.(response({ enabled: false }));
        expect(await outcome).toBe('cancelled');
        expect(storage.getState().profile.memorySearchEnabled).toBe(true);
    });

    it('does no account work without demand and keeps member collection controls read only', async () => {
        installNetwork(true, 'member');
        const hook = await renderHook((demanded: boolean) => useMemoryAccountConsent(demanded), { initialProps: false });
        expect(boundary.fetch).not.toHaveBeenCalled();
        expect(hook.getCurrent().enabled).toBe(false);
        await hook.rerender(true);
        expect(hook.getCurrent()).toMatchObject({ enabled: true, canManageMachines: false });
        expect(getActiveServerSnapshot().serverId).toBeTruthy();
        await hook.unmount();
    });
});
