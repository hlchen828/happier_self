export type CapabilityKind = 'cli' | 'tool' | 'dep';

// Capability IDs are namespaced strings returned by the daemon.
// Keep this flexible so new capabilities (including new `cli.<agent>` ids) do not require UI code changes.
export type CapabilityId = `cli.${string}` | `tool.${string}` | `dep.${string}`;

export type CapabilityDetectRequest = {
  id: CapabilityId;
  params?: Record<string, unknown>;
};

export type CapabilityDescriptor = {
  id: CapabilityId;
  kind: CapabilityKind;
  title?: string;
  methods?: Record<string, { title?: string }>;
};

export type CapabilitiesDescribeResponse = {
  protocolVersion: 1;
  capabilities: CapabilityDescriptor[];
  checklists: Record<string, CapabilityDetectRequest[]>;
};

export type CapabilityDetectResult =
  | { ok: true; checkedAt: number; data: unknown }
  | { ok: false; checkedAt: number; error: { message: string; code?: string } };

export type CapabilitiesDetectResponse = {
  protocolVersion: 1;
  results: Partial<Record<CapabilityId, CapabilityDetectResult>>;
};

export type CapabilitiesDetectRequest = {
  checklistId?: string;
  requests?: CapabilityDetectRequest[];
  overrides?: Partial<Record<CapabilityId, { params?: Record<string, unknown> }>>;
  bypassCache?: boolean;
};

/** Wire support only; never a feature, caller, or permission decision. */
export function supportsExecutionRunStartWait(response: unknown): boolean {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  const envelope = response as Record<string, unknown>;
  if (envelope.protocolVersion !== 1 || !envelope.results || typeof envelope.results !== 'object') return false;
  const result = (envelope.results as Record<string, unknown>)['tool.executionRuns'];
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const entry = result as Record<string, unknown>;
  if (entry.ok === false) {
    const error = entry.error && typeof entry.error === 'object' ? entry.error as Record<string, unknown> : null;
    if (error?.code === 'unknown-capability') return false;
    throw new Error(typeof error?.message === 'string' ? error.message : 'Execution run capability probe failed');
  }
  if (entry.ok !== true || !entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) return false;
  return (entry.data as Record<string, unknown>).supportsStartAndWait === true;
}

export const EXECUTION_RUN_START_WAIT_CAPABILITY_REQUEST = {
  requests: [{ id: 'tool.executionRuns', params: { protocolOnly: true } }],
} satisfies CapabilitiesDetectRequest;

export type CapabilitiesInvokeRequest = {
  id: CapabilityId;
  method: string;
  params?: Record<string, unknown>;
};

export type CapabilitiesInvokeResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { message: string; code?: string }; logPath?: string };
