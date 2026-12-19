import { z } from 'zod';

import type { SocketRpcAuthorizationContext } from './rpc.js';
import { lazySchema } from './lazySchema.js';

export const SOCKET_RPC_EVENTS = {
  REGISTER: 'rpc-register',
  REGISTERED: 'rpc-registered',
  UNREGISTER: 'rpc-unregister',
  UNREGISTERED: 'rpc-unregistered',
  ERROR: 'rpc-error',
  CALL: 'rpc-call',
  REQUEST: 'rpc-request',
  CANCEL: 'rpc-cancel',
  MACHINE_TRANSFER_ENVELOPE: 'machine-transfer-envelope',
} as const;

export type SocketRpcEvent = (typeof SOCKET_RPC_EVENTS)[keyof typeof SOCKET_RPC_EVENTS];

/**
 * Opaque, short-lived transport correlation. The authenticated relay replaces
 * caller values before dispatch so one caller cannot cancel another's work.
 */
export const SocketRpcRequestIdSchema = lazySchema(() => z.string().trim().min(1).max(160));

export const SocketRpcCancellationPayloadSchema = lazySchema(() => z.object({
  requestId: SocketRpcRequestIdSchema,
}).strict());

export type SocketRpcCancellationPayload = z.infer<typeof SocketRpcCancellationPayloadSchema>;

/**
 * The relay replaces this admission context after checking the authenticated
 * human, account consent and current machine grant. It is not a credential and
 * must never be accepted from encrypted/model-controlled request params.
 */
export const SocketRpcMemoryAuthorizationSchema = lazySchema(() => z.object({
  v: z.literal(1),
  accountId: z.string().trim().min(1),
  machineId: z.string().trim().min(1),
}).strict());
export type SocketRpcMemoryAuthorization = z.infer<typeof SocketRpcMemoryAuthorizationSchema>;

/** A locator into the original relay RPC lifecycle, not authority or a reusable grant. */
export const SocketRpcMemoryRootSchema = lazySchema(() => z.object({
  callerSocketId: z.string().trim().min(1),
  requestId: SocketRpcRequestIdSchema,
}).strict());
export type SocketRpcMemoryRoot = z.infer<typeof SocketRpcMemoryRootSchema>;

export const SocketRpcMemoryRootAuthorizationSchema = lazySchema(() => z.object({
  ok: z.literal(true),
  machineId: z.string().trim().min(1),
}).strict());

/** Minted by the relay. Machine credentials may exercise only an existing human delegation. */
export const SocketRpcBrowserAuthorizationSchema = lazySchema(() => z.object({
  v: z.literal(1),
  accountId: z.string().min(1),
  machineId: z.string().min(1),
  sessionId: z.string().min(1),
  role: z.enum(['owner', 'admin', 'member', 'machine']),
  // Opaque session grant IDs change when a recipient loses and regains access.
  grantIds: z.array(z.string().min(1)),
}).strict());
export type SocketRpcBrowserAuthorization = z.infer<typeof SocketRpcBrowserAuthorizationSchema>;

/** Relay-derived origin. It is never read from encrypted/model-controlled params. */
export const SocketRpcSupervisionAuthorizationSchema = lazySchema(() => z.discriminatedUnion('kind', [
  z.object({ v: z.literal(1), kind: z.literal('account'), accountId: z.string().min(1),
    machineGrant: z.object({ administrator: z.boolean(), createdAt: z.number().int().nonnegative() }).strict().optional(),
  }).strict(),
  z.object({ v: z.literal(1), kind: z.literal('supervisor'), accountId: z.string().min(1),
    sessionId: z.string().min(1), runtimeId: z.string().min(1) }).strict(),
]));
export type SocketRpcSupervisionAuthorization = z.infer<typeof SocketRpcSupervisionAuthorizationSchema>;

export const SUPERVISION_MANAGED_CHECK_RPC_METHOD = 'supervision.managed.check.v1';
export const SUPERVISION_RUNTIME_BIND_RPC_METHOD = 'supervision.runtime.bind.v1';
export const SUPERVISION_RUNTIME_VALIDATE_RPC_METHOD = 'supervision.runtime.validate.v1';
export const SUPERVISION_RUNTIME_RELEASE_RPC_METHOD = 'supervision.runtime.release.v1';
export const DAEMON_SUPERVISION_STATUS_RPC_METHOD = 'daemon.supervision.status.v1';
export const DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD = 'daemon.supervision.configure.v1';

// Negotiated on status: an ordinary status reply is never an inspection acknowledgement.
const inspectionKey = () => ({ sessionId: z.string().min(1), runtimeId: z.string().min(1), requestId: z.string().uuid() });
export const SupervisionInspectRequestV1Schema = lazySchema(() => z.object({
  inspect: z.object({
    ...inspectionKey(),
    targets: z.array(z.object({
      sessionId: z.string().min(1), machineId: z.string().min(1), project: z.string().nullable(),
      status: z.enum(['pending', 'ready', 'failed']), summary: z.string(),
    }).strict()).min(1).refine(rows => new Set(rows.map(row => row.sessionId)).size === rows.length),
  }).strict(),
}).strict());
export type SupervisionInspectRequestV1 = z.infer<typeof SupervisionInspectRequestV1Schema>;
export const SupervisionCancelInspectRequestV1Schema = lazySchema(() => z.object({
  cancelInspect: z.object(inspectionKey()).strict(),
}).strict());
export type SupervisionCancelInspectRequestV1 = z.infer<typeof SupervisionCancelInspectRequestV1Schema>;

/** Preserve strict v1 journal rows; the workbench correlates the original target order. */
export function supervisionInspectDecisionId(requestId: string, index: number): string {
  return `workbench.inspect:${requestId}:${index + 1}`;
}

/** The immutable create-session tag scopes managed key delivery, including historical replays. */
export function privateSupervisionSessionTag(accountId: string, nonce: string): string {
  return `supervision-private-v1:${encodeURIComponent(accountId)}:${nonce}`;
}

export function canReceiveSupervisionSession(tag: string, accountId: string): boolean {
  return !tag.startsWith('supervision-private-v1:') || tag.startsWith(privateSupervisionSessionTag(accountId, ''));
}

export const SESSION_SUPERVISION_RPC_METHODS = {
  GET: 'session.supervision.get.v1',
  SET: 'session.supervision.set.v1',
} as const;

// Separate from enabled/disabled. A legacy target must reject preparation, never interpret it as a grant or revoke.
export const SessionSupervisionPrepareV1Schema = lazySchema(() => z.object({ prepareIsolation: z.literal(true) }).strict());
export const SessionSupervisionSetV1Schema = lazySchema(() => z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false), supervisorSessionId: z.string().min(1).optional(), supervisorRuntimeId: z.string().min(1).optional() }).strict(),
  z.object({ enabled: z.literal(true), supervisorSessionId: z.string().min(1), supervisorRuntimeId: z.string().min(1) }).strict(),
]));
export const SessionSupervisionStateV1Schema = lazySchema(() => z.object({
  supported: z.boolean(),
  enabled: z.boolean(),
  // Returned only on an explicit capability read or preparation ACK. Legacy projections are strict.
  isolation: z.enum(['available', 'pending']).optional(),
  supervisorSessionId: z.string().nullable(),
  supervisorRuntimeId: z.string().nullable(),
  processingRequestIds: z.array(z.string()),
  unavailableReason: z.enum(['execution_guard_unavailable', 'untrusted_launch_settings', 'working_directory_unavailable']).nullable().optional(),
}).strict());
export type SessionSupervisionStateV1 = z.infer<typeof SessionSupervisionStateV1Schema>;

export type SocketRpcRequestPayload = Readonly<{
  method: string;
  params: unknown;
  requestId?: string;
  authorization?: SocketRpcAuthorizationContext;
  memoryAuthorization?: SocketRpcMemoryAuthorization;
  browserAuthorization?: SocketRpcBrowserAuthorization;
  memoryRoot?: SocketRpcMemoryRoot;
  supervisionAuthorization?: SocketRpcSupervisionAuthorization;
  transportResponseEnvelopeVersion?: 1;
}>;

export const SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1 = 1 as const;

/**
 * Default Socket.IO `maxHttpBufferSize` of the relay: the largest packet it accepts from a
 * client. A larger packet makes Socket.IO close the whole connection, so it is the boundary a
 * daemon reply must fit in. Operators can change the relay value with
 * HAPPIER_SOCKET_MAX_HTTP_BUFFER_SIZE.
 */
export const SOCKET_RPC_DEFAULT_MAX_HTTP_BUFFER_BYTES = 25_000_000;

/**
 * Bytes a reply packet adds around the reply payload: the Engine.IO/Socket.IO ack prefix (`43`),
 * the ack id at Socket.IO's numeric counter ceiling (2^53), and the argument array with the v1
 * transport envelope around an empty result. Base64 results contain no JSON-escaped characters.
 */
export const SOCKET_RPC_RESPONSE_PACKET_FRAMING_MAX_BYTES =
  `43${Number.MAX_SAFE_INTEGER + 1}${JSON.stringify([{ v: SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1, result: '' }])}`.length;

/** Engine.IO heartbeat of the relay: it pings every interval and drops a client whose pong is late. */
export const SOCKET_RPC_PING_INTERVAL_MS = 15_000;
export const SOCKET_RPC_PING_TIMEOUT_MS = 45_000;

/**
 * Slowest daemon → relay uplink a single reply packet must survive.
 *
 * The pong a client owes after a ping is queued behind any packet it is already uploading, so a
 * packet that takes longer than SOCKET_RPC_PING_TIMEOUT_MS to upload makes the relay close the
 * whole socket ("ping timeout") well below maxHttpBufferSize. Depending on where the upload falls
 * in the ping cycle it has between SOCKET_RPC_PING_TIMEOUT_MS and SOCKET_RPC_PING_INTERVAL_MS +
 * SOCKET_RPC_PING_TIMEOUT_MS; only the first is guaranteed. Field evidence: an operator daemon
 * delivered 11.03 MB `scm.status.snapshot` replies for a week and lost its socket on every
 * 12–17 MB one. This floor is the slowest uplink that still carries those 11.03 MB within the
 * heartbeat deadline (~1.96 Mbit/s). Daemons on faster links can raise their ceiling with
 * HAPPIER_RPC_RESPONSE_MAX_BYTES.
 */
export const SOCKET_RPC_MIN_SUPPORTED_UPLINK_BYTES_PER_SECOND = Math.floor(11_030_000 / (SOCKET_RPC_PING_TIMEOUT_MS / 1_000));

/** Largest packet that finishes uploading before the relay's pong deadline at `uplinkBytesPerSecond`. */
export function resolveSocketRpcHeartbeatPacketMaxBytes(params: Readonly<{
  pingTimeoutMs: number;
  uplinkBytesPerSecond: number;
}>): number {
  return Math.floor((params.pingTimeoutMs / 1_000) * params.uplinkBytesPerSecond);
}

/**
 * Largest reply payload one packet can carry by default without the relay dropping the socket:
 * the smaller of its packet limit and what the supported uplink uploads before the pong deadline.
 */
export const SOCKET_RPC_DEFAULT_RESPONSE_MAX_BYTES = Math.min(
  SOCKET_RPC_DEFAULT_MAX_HTTP_BUFFER_BYTES,
  resolveSocketRpcHeartbeatPacketMaxBytes({
    pingTimeoutMs: SOCKET_RPC_PING_TIMEOUT_MS,
    uplinkBytesPerSecond: SOCKET_RPC_MIN_SUPPORTED_UPLINK_BYTES_PER_SECOND,
  }),
) - SOCKET_RPC_RESPONSE_PACKET_FRAMING_MAX_BYTES;

export const SocketRpcTransportAcknowledgementV1Schema = lazySchema(() => z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('session.stop'),
    status: z.literal('stopped'),
  }).strict(),
]));

export type SocketRpcTransportAcknowledgementV1 =
  z.infer<typeof SocketRpcTransportAcknowledgementV1Schema>;

export const SocketRpcTransportResponseEnvelopeV1Schema = lazySchema(() => z.object({
  v: z.literal(SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1),
  result: z.unknown(),
  acknowledgement: SocketRpcTransportAcknowledgementV1Schema.optional(),
}).strict().refine(
  (value) => Object.prototype.hasOwnProperty.call(value, 'result'),
  { path: ['result'], message: 'result is required' },
));

export type SocketRpcTransportResponseEnvelopeV1 =
  z.infer<typeof SocketRpcTransportResponseEnvelopeV1Schema>;

export type SocketRpcTargetFailureV1 = Readonly<{
  type: 'socket-rpc-target-failure-v1';
  errorCode: string;
  error: string;
}>;
