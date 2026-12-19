import { describe, expect, it } from 'vitest';
import { RPC_ERROR_CODES, RPC_METHODS } from '@happier-dev/protocol/rpc';

import { authorizeMachineRpcRequest } from './machineRpcAuthorization';

describe('authorizeMachineRpcRequest', () => {
  it.each([
    RPC_METHODS.DAEMON_MEMORY_SEARCH,
    RPC_METHODS.DAEMON_MEMORY_GET_WINDOW,
    RPC_METHODS.DAEMON_MEMORY_ENSURE_UP_TO_DATE,
    RPC_METHODS.DAEMON_MEMORY_STATUS,
    RPC_METHODS.DAEMON_MEMORY_SETTINGS_GET,
    RPC_METHODS.DAEMON_MEMORY_SETTINGS_SET,
    'daemon.memory.clearIndex',
  ])('requires relay human authorization for %s, including older-relay requests', (method) => {
    const request = { method: `machine-1:${method}`, params: {} };
    expect(authorizeMachineRpcRequest(request)).toMatchObject({ ok: false, errorCode: RPC_ERROR_CODES.FORBIDDEN });
    expect(authorizeMachineRpcRequest({
      ...request,
      memoryAuthorization: { v: 1, accountId: 'member-1', machineId: 'machine-2' },
    })).toMatchObject({ ok: false, errorCode: RPC_ERROR_CODES.FORBIDDEN });
    expect(authorizeMachineRpcRequest({
      ...request,
      memoryAuthorization: { v: 1, accountId: 'member-1', machineId: 'machine-1' },
    })).toEqual({ ok: true });
  });

  it('does not accept memory authority inside model-controlled params or for local unscoped calls', () => {
    const memoryAuthorization = { v: 1 as const, accountId: 'member-1', machineId: 'machine-1' };
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.DAEMON_MEMORY_SEARCH}`,
      params: { memoryAuthorization },
    })).toMatchObject({ ok: false });
    expect(authorizeMachineRpcRequest({
      method: RPC_METHODS.DAEMON_MEMORY_SEARCH,
      params: {},
      memoryAuthorization,
    })).toMatchObject({ ok: false });
  });

  it('rejects unbound browser input and mismatches between the encrypted and admitted session', () => {
    const method = 'machine-1:daemon.browser.v1';
    const request = { method, params: { sessionId: 'one' } };
    expect(authorizeMachineRpcRequest(request).ok).toBe(false);
    const admitted = { ...request, authorization: { kind: 'session.write' as const, sessionId: 'one' } };
    const browserAuthorization = { v: 1 as const, role: 'member' as const, accountId: 'member', grantIds: ['grant'], machineId: 'machine-1', sessionId: 'one' };
    expect(authorizeMachineRpcRequest(admitted).ok).toBe(false);
    expect(authorizeMachineRpcRequest({ ...admitted, browserAuthorization, params: { sessionId: 'two' } }).ok).toBe(false);
    expect(authorizeMachineRpcRequest({ ...admitted, browserAuthorization: { ...browserAuthorization, sessionId: 'two' } }).ok).toBe(false);
    expect(authorizeMachineRpcRequest({ ...admitted, browserAuthorization: { ...browserAuthorization, machineId: 'other' } }).ok).toBe(false);
    expect(authorizeMachineRpcRequest({ ...admitted, browserAuthorization }).ok).toBe(true);
  });

  it('allows machine RPC methods that do not require session-write authorization', () => {
    expect(authorizeMachineRpcRequest({
      method: 'machine-1:daemon.sessionRunner.status.get',
      params: { sessionId: 's1' },
    })).toEqual({ ok: true });
  });

  it('rejects session-runner restart without server-provided session-write authorization', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.DAEMON_SESSION_RUNNER_RESTART}`,
      params: { sessionId: 's1' },
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('rejects session-runner restart when decrypted params target a different session', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.DAEMON_SESSION_RUNNER_RESTART}`,
      params: { sessionId: 's2' },
      authorization: { kind: 'session.write', sessionId: 's1' },
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('allows session-runner restart when decrypted params match server authorization', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.DAEMON_SESSION_RUNNER_RESTART}`,
      params: { sessionId: 's1' },
      authorization: { kind: 'session.write', sessionId: 's1' },
    })).toEqual({ ok: true });
  });

  it('allows only the released server-v0.2.1 Stop shape without forwarded authorization', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.STOP_SESSION}`,
      params: { sessionId: 's1' },
    })).toEqual({ ok: true });
  });

  it('rejects a current-envelope Stop without server-provided session-write authorization', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.STOP_SESSION}`,
      params: { sessionId: 's1' },
      transportResponseEnvelopeVersion: 1,
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('rejects a released-shape Stop when the forwarded authorization targets another Session', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.STOP_SESSION}`,
      params: { sessionId: 's2' },
      authorization: { kind: 'session.write', sessionId: 's1' },
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('rejects a Session Agent transition with no server-provided edit proof', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.SESSION_AGENT_TRANSITION}`,
      params: { sessionId: 's1' },
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('rejects a Session Agent transition whose edit proof names another Session', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.SESSION_AGENT_TRANSITION}`,
      params: { sessionId: 's2' },
      authorization: { kind: 'session.write', sessionId: 's1' },
    })).toEqual({
      ok: false,
      error: 'Forbidden',
      errorCode: RPC_ERROR_CODES.FORBIDDEN,
    });
  });

  it('allows a Session Agent transition whose edit proof matches the decrypted request', () => {
    expect(authorizeMachineRpcRequest({
      method: `machine-1:${RPC_METHODS.SESSION_AGENT_TRANSITION}`,
      params: { sessionId: 's1' },
      authorization: { kind: 'session.write', sessionId: 's1' },
    })).toEqual({ ok: true });
  });
});
