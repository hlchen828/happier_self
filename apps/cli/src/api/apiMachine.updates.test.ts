import { afterEach, describe, expect, it, vi } from 'vitest';

import { bindApiSessionSocketMock, createApiSessionSocketStub } from '@/testkit/backends/apiSessionSocketHarness';
import type { Machine } from './types';
import { decodeMachineStoredContent, encodeMachineStoredContent } from './machine/machineStoredContent';
import { DAEMON_SUPERVISION_STATUS_RPC_METHOD } from '@happier-dev/protocol/socketRpc';
import { SupervisionRuntimeStateV1Schema } from '@happier-dev/protocol';

const ioMock = vi.hoisted(() => vi.fn());

vi.mock('socket.io-client', () => ({
  io: ioMock,
}));

vi.mock('@/configuration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/configuration')>();
  return { ...actual, configuration: {
    ...actual.configuration,
    serverUrl: 'https://example.test',
    apiServerUrl: 'https://example.test',
    rpcResponseMaxBytes: 4096,
    socketForceWebsocketOnly: false,
    socketIoTransports: ['polling', 'websocket'],
  } };
});

vi.mock('@/utils/proxy/socketIoProxy', () => ({
  getSocketIoProxyOptions: () => ({}),
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    debug: () => undefined,
    warn: () => undefined,
    debugLargeJson: () => undefined,
  },
}));

describe('ApiMachineClient updates', () => {
  const inspectionRequestId = '1813ecd3-9789-4b15-845b-7277765432da';
  afterEach(() => {
    ioMock.mockReset();
    vi.resetModules();
  });

  it('dispatches non-machine updates to subscribers', async () => {
    const machineSocket = createApiSessionSocketStub();
    bindApiSessionSocketMock(ioMock, machineSocket);

    const { ApiMachineClient } = await import('./apiMachine');
    const client = new ApiMachineClient('token', {
      id: 'machine-1',
      encryptionKey: new Uint8Array(32).fill(1),
      encryptionVariant: 'legacy',
      metadata: null,
      metadataVersion: 0,
      daemonState: null,
      daemonStateVersion: 0,
    });

    const handler = vi.fn(() => true);
    client.onUpdate(handler);

    client.connect();

    const updateHandler = machineSocket.getHandler('update');
    expect(updateHandler).toBeDefined();

    const relayOwnerProbeHandler = machineSocket.getHandler('relay-owner-probe');
    expect(relayOwnerProbeHandler).toBeUndefined();

    updateHandler?.({
      id: 'u-1',
      seq: 123,
      createdAt: Date.now(),
      body: {
        t: 'automation-assignment-updated',
        machineId: 'machine-1',
        automationId: 'automation-1',
        enabled: true,
        updatedAt: Date.now(),
      },
    } as any);

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('isolates supervision details in shared machine state (managed=%s)', async managed => {
    let publication: string | null = null;
    const machineSocket = createApiSessionSocketStub({ emitWithAck: (event, payload) => {
      if (event === 'machine-update-state' && payload && typeof payload === 'object'
          && 'daemonState' in payload && typeof payload.daemonState === 'string'
          && 'expectedVersion' in payload && typeof payload.expectedVersion === 'number') {
        publication = payload.daemonState;
        return { result: 'success', daemonState: payload.daemonState, version: payload.expectedVersion + 1 };
      }
      return { v: 1 };
    } });
    bindApiSessionSocketMock(ioMock, machineSocket);
    const { ApiMachineClient } = await import('./apiMachine');
    const machine: Machine = {
      id: 'machine-1', encryptionKey: new Uint8Array(32), encryptionVariant: managed ? 'dataKey' : 'legacy', ...(managed ? { managed: true as const } : {}),
      publishedDataEncryptionKey: null, metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
    };
    const client = new ApiMachineClient('token', machine);
    client.connect();
    await client.publishSupervisionState({ state: 'running', sessionId: 'supervisor', runtimeId: 'runtime',
      decisionRevision: 'rev', inspectionRequestId, decisions: [{ id: 'd', sessionId: 's', machineId: 'm', project: '/private', at: 5,
        action: 'session.message.send', summary: 'private decision', reason: 'private', ruleIds: [], outcome: 'suggested' }],
      rulesProposal: { baseRules: 'private confirmed rules', rules: 'private proposed rules' } });
    expect(publication).not.toBeNull();
    const published = decodeMachineStoredContent<unknown>(machine, String(publication));
    expect(published).toMatchObject({ supervision: { state: 'running', runtimeId: managed ? null : 'runtime', sessionId: managed ? null : 'supervisor' } });
    expect(published).not.toHaveProperty('supervision.rulesProposal');
    expect(published).not.toHaveProperty('supervision.decisions');
    expect(published).not.toHaveProperty('supervision.inspectionRequestId');
    expect(published).toHaveProperty('supervision.decisionRevision', 'rev');
  });

  it('pages private decisions at the encrypted reply budget without losing rows or mixing revisions', async () => {
    const { ApiMachineClient } = await import('./apiMachine');
    const machine: Machine = { id: 'host', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy',
      publishedDataEncryptionKey: null, metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0 };
    const client = new ApiMachineClient('fixture', machine);
    const decisions = Array.from({ length: 16 }, (_, index) => ({ id: String(index), sessionId: 's', machineId: 'm', project: null,
      at: index, action: 'session.message.send', summary: '组件'.repeat(80), reason: 'reuse', ruleIds: [], outcome: 'suggested' as const }));
    client.registerSupervisionStatus(() => ({ state: 'running', runtimeId: 'run', sessionId: 'supervisor', decisionRevision: 'r', inspectionRequestId, decisions }));
    const read = async (decisionCursor?: number, decisionRevision?: string) => {
      const reply = await client['rpcHandlerManager'].handleRequest({ method: `host:${DAEMON_SUPERVISION_STATUS_RPC_METHOD}`,
        params: encodeMachineStoredContent(machine, { details: true, includeInspection: true, decisionCursor, decisionRevision }) });
      const decoded = decodeMachineStoredContent<unknown>(machine, reply);
      if (decisionRevision !== 'outdated') expect(decoded).not.toHaveProperty('errorCode');
      return SupervisionRuntimeStateV1Schema.parse(decoded);
    };
    let page = await read();
    expect(page.nextDecisionCursor).toBeGreaterThan(0);
    expect(page.inspectionRequestId).toBe(inspectionRequestId);
    await expect(read(page.nextDecisionCursor, 'outdated')).rejects.toThrow();
    const ids = page.decisions!.map(d => d.id);
    while (page.nextDecisionCursor !== undefined) {
      expect(page.nextDecisionCursor).toBe(ids.length);
      page = await read(page.nextDecisionCursor, 'r');
      expect(page).not.toHaveProperty('inspectionRequestId');
      expect(page.decisions!.length).toBeGreaterThan(0);
      ids.push(...page.decisions!.map(d => d.id));
    }
    expect(ids).toEqual(decisions.map(d => d.id));
  });

  it('retires machine RPC before applying content encrypted with a changed key', async () => {
    const machineSocket = createApiSessionSocketStub();
    bindApiSessionSocketMock(ioMock, machineSocket);
    const { ApiMachineClient } = await import('./apiMachine');
    const machine: Machine = {
      id: 'machine-1', encryptionKey: new Uint8Array(32).fill(1), encryptionVariant: 'legacy',
      publishedDataEncryptionKey: null, metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
    };
    const client = new ApiMachineClient('token', machine);
    const onContentKeyChanged = vi.fn();
    client.connect({ onContentKeyChanged });
    machineSocket.getHandler('update')?.({ id: 'key-change', seq: 1, createdAt: 1, body: {
      t: 'update-machine', machineId: 'machine-1', dataEncryptionKey: 'changed-key',
      metadata: { value: 'unreadable', version: 1 }, daemonState: null,
    } });
    await vi.waitFor(() => expect(onContentKeyChanged).toHaveBeenCalledOnce());
    expect(machine.metadataVersion).toBe(0);
    expect(machine.metadata).toBeNull();
  });
});
