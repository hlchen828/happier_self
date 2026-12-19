import { expect, it } from 'vitest';
import { RPC_ERROR_CODES } from '@happier-dev/protocol/rpc';
import { createRpcCallError } from '@/sync/runtime/rpcErrors';
import { browserControl, browserFailure } from './browserControl';

it('only enables manual input for the current human controller', () => {
    expect(browserControl({ control: 'user' }, 'me').manual).toBe(true);
    expect(browserControl({ control: 'user', controllerAccountId: 'me' }, 'me').manual).toBe(true);
    expect(browserControl({ control: 'agent', controllerAccountId: 'me' }, 'me').manual).toBe(false);
    for (const control of ['user', 'agent', 'agent-view'] as const) {
        const other = browserControl({ control, controllerAccountId: 'other' }, 'me');
        expect(other.manual).toBe(false);
        expect(other.takeover).toEqual({ action: 'takeover', confirmControllerId: 'other' });
    }
});

it('distinguishes missing machine RPC, refusal, stale control and absent Chrome', () => {
    expect(browserFailure(createRpcCallError({ error: 'missing', errorCode: RPC_ERROR_CODES.METHOD_NOT_FOUND }))).toBe('remoteAccess.machineCli');
    expect(browserFailure(createRpcCallError({ error: 'no', errorCode: RPC_ERROR_CODES.FORBIDDEN }))).toBe('remoteAccess.denied');
    expect(browserFailure('stale')).toBe('sessionBrowser.stale');
    expect(browserFailure('unavailable')).toBe('sessionBrowser.chromium');
    expect(browserFailure(new Error('unexpected failure'))).toBe('sessionBrowser.failure');
});
