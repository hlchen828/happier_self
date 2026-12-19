/**
 * Generic RPC handler manager for session and machine clients
 * Manages RPC method registration, encryption/decryption, and handler execution
 */

import { logger as defaultLogger } from '@/ui/logger';
import { decodeBase64, encodeBase64, encrypt, decrypt } from '@/api/encryption';
import {
    RpcHandler,
    RpcHandlerMap,
    RpcRequest,
    RpcHandlerConfig,
    type RpcHandlerActiveExecution,
    type RpcAuthorizationResult,
    type RpcHandlerContext,
} from './types';
import { Socket } from 'socket.io-client';
import {
    SOCKET_RPC_EVENTS,
    SocketRpcCancellationPayloadSchema,
    SocketRpcRequestIdSchema,
    SocketRpcMemoryRootSchema,
    SocketRpcBrowserAuthorizationSchema,
    SocketRpcMemoryRootAuthorizationSchema,
    SocketRpcSupervisionAuthorizationSchema,
    SESSION_SUPERVISION_RPC_METHODS,
    DAEMON_SUPERVISION_STATUS_RPC_METHOD,
    DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD,
    type SocketRpcSupervisionAuthorization,
    SOCKET_RPC_DEFAULT_RESPONSE_MAX_BYTES,
    SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1,
    type SocketRpcTransportAcknowledgementV1,
} from '@happier-dev/protocol/socketRpc';
import {
    RPC_ERROR_CODES,
    RPC_ERROR_MESSAGES,
    RPC_METHODS,
    SESSION_RPC_METHODS,
    isDelegatedSessionApprovalRpcMethod,
    resolveSocketRpcMemoryMethod,
} from '@happier-dev/protocol/rpc';
import { RpcError, isPublicRpcHandlerError, readRpcErrorCode, toSocketRpcTargetFailureV1 } from '@happier-dev/protocol/rpcErrors';
import { estimateJsonUtf8BytesBounded } from '@/transfers/shared/estimateJsonUtf8BytesBounded';

export type RpcHandlerRegistrationReadiness =
    | Readonly<{ status: 'ready' }>
    | Readonly<{
        status: 'timeout' | 'disconnected';
        missingMethods: readonly string[];
    }>;

type RegistrationReadinessWaiter = Readonly<{
    requiredMethods: readonly string[];
    requiredPrefixedMethods: ReadonlySet<string>;
    resolve: (result: RpcHandlerRegistrationReadiness) => void;
    timeout: ReturnType<typeof setTimeout>;
}>;

type TransportAwareRpcHandler = (
    params: unknown,
    legacyLocalOptions?: undefined,
    context?: RpcHandlerContext,
) => unknown | Promise<unknown>;

export class RpcHandlerManager {
    private handlers: RpcHandlerMap = new Map();
    private readonly scopePrefix: string;
    private readonly encryptionKey: Uint8Array | null;
    private readonly encryptionVariant: 'legacy' | 'dataKey' | 'plain';
    private readonly encryptionMode: 'e2ee' | 'plain';
    private readonly logger: (message: string, data?: any) => void;
    private readonly responseMaxBytes: number;
    private readonly onRegistrationError: RpcHandlerConfig['onRegistrationError'];
    private readonly onRegistrationAcknowledged: RpcHandlerConfig['onRegistrationAcknowledged'];
    private readonly authorizeRequest: RpcHandlerConfig['authorizeRequest'];
    private readonly authorizeMemoryRoot: RpcHandlerConfig['authorizeMemoryRoot'];
    private readonly projectTransportAcknowledgement: RpcHandlerConfig['projectTransportAcknowledgement'];
    private readonly nowMs: () => number;
    private socket: Socket | null = null;
    private acknowledgedRegistrationMethods = new Set<string>();
    private registrationReadinessWaiters = new Set<RegistrationReadinessWaiter>();
    private inFlightRequestCount = 0;
    private activeTransportRequestControllers = new Set<AbortController>();
    private activeTransportRequestControllersByRequestId = new Map<string, AbortController>();
    private idleResolvers = new Set<() => void>();
    private supervisionAuthority: ((method: string, params: unknown, source: SocketRpcSupervisionAuthorization) => void | (() => void) | Promise<void | (() => void)>) | null = null;
    private nextHandlerExecutionId = 1;
    private activeHandlerExecutions = new Map<number, Readonly<{
        method: string;
        startedAtMs: number;
    }>>();

    constructor(config: RpcHandlerConfig) {
        this.scopePrefix = config.scopePrefix;
        this.encryptionKey = config.encryptionKey;
        this.encryptionVariant = config.encryptionVariant;
        this.encryptionMode = config.encryptionMode ?? (config.encryptionVariant === 'plain' ? 'plain' : 'e2ee');
        this.logger = config.logger || ((msg, data) => defaultLogger.debug(msg, data));
        this.responseMaxBytes = config.responseMaxBytes ?? SOCKET_RPC_DEFAULT_RESPONSE_MAX_BYTES;
        this.onRegistrationError = config.onRegistrationError;
        this.onRegistrationAcknowledged = config.onRegistrationAcknowledged;
        this.authorizeRequest = config.authorizeRequest;
        this.authorizeMemoryRoot = config.authorizeMemoryRoot;
        this.projectTransportAcknowledgement = config.projectTransportAcknowledgement;
        this.nowMs = config.nowMs ?? (() => performance.now());
    }

    private buildRegistrationPayload(method: string): Readonly<{ method: string; memoryAuthorizationVersion?: 1; browserAuthorizationVersion?: 1; supervisionAuthorizationVersion?: 1 }> {
        return {
            method,
            ...(this.readUnprefixedMethod(method) === RPC_METHODS.DAEMON_BROWSER ? { browserAuthorizationVersion: 1 as const } : {}),
            ...(resolveSocketRpcMemoryMethod(method) ? { memoryAuthorizationVersion: 1 as const } : {}),
            ...(this.supervisionAuthority || this.readUnprefixedMethod(method) === DAEMON_SUPERVISION_STATUS_RPC_METHOD
                || this.readUnprefixedMethod(method) === DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD ? { supervisionAuthorizationVersion: 1 as const } : {}),
        };
    }

    /** One target-domain authority; transport must never infer grants from tool arguments. */
    setSupervisionAuthority(authority: NonNullable<RpcHandlerManager['supervisionAuthority']>): void {
        if (this.supervisionAuthority && this.supervisionAuthority !== authority) throw new Error('Supervision authority already installed');
        this.supervisionAuthority = authority;
    }

    private encodeResponse(response: unknown): unknown {
        if (this.encryptionMode === 'plain') return response;
        if (!this.encryptionKey || this.encryptionVariant === 'plain') throw new Error('Missing RPC encryption material');
        return encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, response));
    }

    /**
     * Register an RPC handler for a specific method
     * @param method - The method name (without prefix)
     * @param handler - The handler function
     */
    registerHandler<TRequest = any, TResponse = any>(
        method: string,
        handler: RpcHandler<TRequest, TResponse>
    ): void {
        const prefixedMethod = this.getPrefixedMethod(method);

        // Store the handler
        this.handlers.set(prefixedMethod, handler);

        if (this.socket) {
            this.acknowledgedRegistrationMethods.delete(prefixedMethod);
            this.socket.emit(SOCKET_RPC_EVENTS.REGISTER, this.buildRegistrationPayload(prefixedMethod));
        }
    }

    /**
     * Handle an incoming RPC request
     * @param request - The RPC request data
     * @param callback - The response callback
     */
    async handleRequest(
        request: RpcRequest,
    ): Promise<any> {
        const parsedRequestId = request.requestId === undefined
            ? null
            : SocketRpcRequestIdSchema.safeParse(request.requestId);
        if (parsedRequestId && !parsedRequestId.success) {
            return this.encodeTransportResponse(request, {
                error: 'Invalid RPC request correlation',
                errorCode: RPC_ERROR_CODES.FORBIDDEN,
            });
        }
        const requestId = parsedRequestId?.success ? parsedRequestId.data : null;
        if (requestId && this.activeTransportRequestControllersByRequestId.has(requestId)) {
            return this.encodeTransportResponse(request, {
                error: 'RPC request correlation collision',
                errorCode: RPC_ERROR_CODES.FORBIDDEN,
            });
        }
        this.beginInFlightRequest();
        const controller = new AbortController();
        let finishOriginalRequest!: () => void;
        // A normal settlement ends memory authority without changing the caller's AbortSignal contract.
        const originalRequestEnded = new Promise<void>(resolve => { finishOriginalRequest = resolve; });
        this.activeTransportRequestControllers.add(controller);
        if (requestId) {
            this.activeTransportRequestControllersByRequestId.set(requestId, controller);
        }
        let handlerExecutionId: number | null = null;
        let finishSupervisionOperation: (() => void) | undefined;
        try {
            const handler = this.handlers.get(request.method);

            if (!handler) {
                this.logger('[RPC] [ERROR] Method not found', { method: request.method });
                const errorResponse = { error: RPC_ERROR_MESSAGES.METHOD_NOT_FOUND, errorCode: RPC_ERROR_CODES.METHOD_NOT_FOUND };
                return this.encodeTransportResponse(request, errorResponse);
            }

            // Decrypt the incoming params (unless session is plaintext).
            const decryptedParams = this.encryptionMode === 'plain'
              ? request.params
              : typeof request.params === 'string' && this.encryptionKey && this.encryptionVariant !== 'plain'
                ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(request.params))
                : null;
            if (this.encryptionMode !== 'plain' && decryptedParams === null) {
              defaultLogger.infoFile('[RPC] Unable to decrypt request params; check that the caller and target use matching keys', {
                reason: 'rpc_params_decryption_failed',
                method: this.readUnprefixedMethod(request.method),
                encryptionVariant: this.encryptionVariant,
              });
              const errorResponse = {
                error: 'Invalid RPC params',
              };
              return this.encodeTransportResponse(request, errorResponse);
            }

            const source = request.supervisionAuthorization === undefined
                ? null : SocketRpcSupervisionAuthorizationSchema.safeParse(request.supervisionAuthorization);
            const supervisionControl = Object.values(SESSION_SUPERVISION_RPC_METHODS).some(method => this.readUnprefixedMethod(request.method) === method);
            if ((source && !source.success) || (supervisionControl && (!source?.success || source.data.kind !== 'account'))
                || (source?.success && source.data.kind === 'supervisor' && !this.supervisionAuthority)) {
                return this.encodeTransportResponse(request, { error: RPC_ERROR_MESSAGES.FORBIDDEN, errorCode: RPC_ERROR_CODES.FORBIDDEN });
            }
            if (source?.success && source.data.kind === 'supervisor') {
                const completion = await this.supervisionAuthority!(this.readUnprefixedMethod(request.method), decryptedParams, source.data);
                if (typeof completion === 'function') finishSupervisionOperation = completion;
            }

            const browser = this.readUnprefixedMethod(request.method) === RPC_METHODS.DAEMON_BROWSER
                ? SocketRpcBrowserAuthorizationSchema.safeParse(request.browserAuthorization) : null;
            if (browser && (!browser.success || browser.data.machineId !== this.scopePrefix || !requestId)) {
                return this.encodeTransportResponse(request, { error: RPC_ERROR_MESSAGES.FORBIDDEN, errorCode: RPC_ERROR_CODES.FORBIDDEN });
            }
            const authorizationResult: RpcAuthorizationResult = this.authorizeRequest
              ? await this.authorizeRequest({
                method: request.method,
                params: decryptedParams,
                authorization: request.authorization,
                ...(browser?.success ? { browserAuthorization: browser.data } : {}),
                ...(request.memoryAuthorization ? { memoryAuthorization: request.memoryAuthorization } : {}),
                transportResponseEnvelopeVersion: request.transportResponseEnvelopeVersion,
              })
              : { ok: true };
            if (authorizationResult.ok !== true) {
              return this.encodeTransportResponse(request, {
                error: authorizationResult.error,
                ...(authorizationResult.errorCode ? { errorCode: authorizationResult.errorCode } : {}),
              });
            }

            const memoryRoot = SocketRpcMemoryRootSchema.safeParse(request.memoryRoot);
            const originalSocket = this.socket;
            const requireActive = () => {
                if (!requestId || controller.signal.aborted || !this.activeTransportRequestControllers.has(controller)
                    || this.activeTransportRequestControllersByRequestId.get(requestId) !== controller
                    || (originalSocket && (this.socket !== originalSocket || !originalSocket.connected))) {
                    throw new RpcError('Original memory RPC is no longer active', RPC_ERROR_CODES.FORBIDDEN);
                }
            };
            const authorizeMemory = memoryRoot.success && memoryRoot.data.requestId === requestId
                && request.method === `${this.scopePrefix}:${SESSION_RPC_METHODS.EXECUTION_RUN_START}`
                ? async () => {
                    requireActive();
                    let onAbort!: () => void;
                    const cancelled = new Promise<never>((_resolve, reject) => {
                        onAbort = () => reject(new RpcError('Original memory RPC cancelled', RPC_ERROR_CODES.FORBIDDEN));
                        controller.signal.addEventListener('abort', onAbort, { once: true });
                        if (controller.signal.aborted) onAbort();
                    });
                    const ended = originalRequestEnded.then(() => {
                        throw new RpcError('Original memory RPC ended', RPC_ERROR_CODES.FORBIDDEN);
                    });
                    try {
                        const submitted = this.authorizeMemoryRoot
                            ? this.authorizeMemoryRoot(memoryRoot.data, controller.signal)
                            : originalSocket
                                ? originalSocket.emitWithAck(SOCKET_RPC_EVENTS.CALL, {
                                    method: `${this.scopePrefix}:${SESSION_RPC_METHODS.EXECUTION_RUN_MEMORY_AUTHORIZE}`,
                                    params: null,
                                    memoryRoot: memoryRoot.data,
                                })
                                : Promise.resolve(null);
                        const result = await Promise.race([submitted, cancelled, ended]);
                        requireActive();
                        const parsed = SocketRpcMemoryRootAuthorizationSchema.safeParse(result);
                        if (!parsed.success) throw new RpcError('Original memory RPC authorization refused', RPC_ERROR_CODES.FORBIDDEN);
                        return { machineId: parsed.data.machineId, sessionId: this.scopePrefix };
                    } finally {
                        controller.signal.removeEventListener('abort', onAbort);
                    }
                }
                : undefined;

            // Call the handler
            this.logger('[RPC] Calling handler', { method: request.method });
            handlerExecutionId = this.beginHandlerExecution(this.readUnprefixedMethod(request.method));
            const result = await (handler as TransportAwareRpcHandler)(decryptedParams, undefined, Object.freeze({
                signal: controller.signal,
                ...(requestId ? { transportRequestId: requestId } : {}),
                ...(authorizeMemory ? { authorizeMemory } : {}),
                ...(browser?.success ? { browserAuthorization: browser.data } : {}),
                ...(source?.success ? { supervisionAuthorization: source.data } : {}),
            }));
            this.logger('[RPC] Handler returned', { method: request.method, hasResult: result !== undefined });

            // Encrypt and return the response
            const acknowledgement = this.projectAcknowledgement(request, decryptedParams, result);
            const response = this.encodeTransportResponse(request, result, acknowledgement);
            if (this.encryptionMode !== 'plain') {
              const encodedResult = request.transportResponseEnvelopeVersion
                === SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1
                && response
                && typeof response === 'object'
                && !Array.isArray(response)
                ? (response as { result?: unknown }).result
                : response;
              this.logger('[RPC] Sending encrypted response', {
                method: request.method,
                responseLength: typeof encodedResult === 'string' ? encodedResult.length : 0,
              });
            }
            return response;
        } catch (error) {
            this.logger('[RPC] [ERROR] Error handling request', { error });
            const errorCode = readRpcErrorCode(error);
            const errorResponse = isPublicRpcHandlerError(error)
                ? toSocketRpcTargetFailureV1(error)
                : {
                    error: error instanceof Error ? error.message : 'Unknown error',
                    ...(errorCode ? { errorCode } : {}),
                };
            return this.encodeTransportResponse(request, errorResponse);
        } finally {
            finishSupervisionOperation?.();
            if (handlerExecutionId !== null) {
                this.activeHandlerExecutions.delete(handlerExecutionId);
            }
            this.activeTransportRequestControllers.delete(controller);
            if (
                requestId
                && this.activeTransportRequestControllersByRequestId.get(requestId) === controller
            ) {
                this.activeTransportRequestControllersByRequestId.delete(requestId);
            }
            finishOriginalRequest();
            this.finishInFlightRequest();
        }
    }

    /**
     * Invoke a registered handler in-process (no encryption/decryption).
     *
     * This is intended for internal control-plane surfaces (e.g. MCP tools) that
     * must delegate to the same handler implementations as session RPC.
     */
    async invokeLocal(
        method: string,
        params: unknown,
        options?: Readonly<{ signal?: AbortSignal }>,
    ): Promise<unknown> {
        // A local process/session identity cannot attest a human's memory consent
        // or current machine grant. Only relay-admitted transport requests may
        // enter these handlers; legacy local fallbacks must fail closed.
        if (method === DAEMON_SUPERVISION_CONFIGURE_RPC_METHOD || method === DAEMON_SUPERVISION_STATUS_RPC_METHOD
            || method === RPC_METHODS.DAEMON_BROWSER || resolveSocketRpcMemoryMethod(method) || Object.values(SESSION_SUPERVISION_RPC_METHODS).some(control => control === method)) {
            return { error: RPC_ERROR_MESSAGES.FORBIDDEN, errorCode: RPC_ERROR_CODES.FORBIDDEN };
        }
        const prefixedMethod = this.getPrefixedMethod(method);
        const handler = this.handlers.get(prefixedMethod);
        if (!handler) {
            return { error: RPC_ERROR_MESSAGES.METHOD_NOT_FOUND, errorCode: RPC_ERROR_CODES.METHOD_NOT_FOUND };
        }
        this.beginInFlightRequest();
        const handlerExecutionId = this.beginHandlerExecution(method);
        try {
            return await (handler as TransportAwareRpcHandler)(params, undefined, Object.freeze({
                signal: options?.signal ?? new AbortController().signal,
            }));
        } finally {
            this.activeHandlerExecutions.delete(handlerExecutionId);
            this.finishInFlightRequest();
        }
    }

    onSocketConnect(socket: Socket): void {
        if (this.socket && this.socket !== socket) {
            this.settleRegistrationReadinessWaiters('disconnected');
        }
        this.socket = socket;
        this.acknowledgedRegistrationMethods.clear();
        socket.on(SOCKET_RPC_EVENTS.ERROR, (error: unknown) => {
            if (this.socket !== socket) {
                return;
            }
            const type = error && typeof error === 'object' && !Array.isArray(error)
                ? (error as Record<string, unknown>).type
                : null;
            if (type !== 'register') {
                return;
            }
            this.logger('[RPC] [ERROR] Handler registration rejected', { error });
            this.onRegistrationError?.(error);
        });
        socket.on(SOCKET_RPC_EVENTS.REGISTERED, (data: unknown) => {
            if (this.socket !== socket) {
                return;
            }
            const method = data && typeof data === 'object' && !Array.isArray(data)
                ? (data as Record<string, unknown>).method
                : null;
            if (typeof method !== 'string' || !this.handlers.has(method)) {
                return;
            }
            this.acknowledgedRegistrationMethods.add(method);
            this.settleReadyRegistrationWaiters();
            this.onRegistrationAcknowledged?.(method);
        });
        socket.on(SOCKET_RPC_EVENTS.CANCEL, (payload: unknown) => {
            if (this.socket !== socket) return;
            const parsed = SocketRpcCancellationPayloadSchema.safeParse(payload);
            if (!parsed.success) return;
            this.activeTransportRequestControllersByRequestId
                .get(parsed.data.requestId)
                ?.abort(new Error('RPC request cancelled by caller'));
        });
        for (const [prefixedMethod] of this.handlers) {
            socket.emit(SOCKET_RPC_EVENTS.REGISTER, this.buildRegistrationPayload(prefixedMethod));
        }
    }

    onSocketDisconnect(): void {
        this.socket = null;
        this.acknowledgedRegistrationMethods.clear();
        this.settleRegistrationReadinessWaiters('disconnected');
        for (const controller of this.activeTransportRequestControllers) {
            controller.abort(new Error('RPC target transport disconnected'));
        }
        this.activeTransportRequestControllersByRequestId.clear();
    }

    async waitForRegisteredHandlers(
        methods: readonly string[],
        options: Readonly<{ timeoutMs: number }>,
    ): Promise<RpcHandlerRegistrationReadiness> {
        const requiredMethods = Array.from(new Set(methods.map((method) => method.trim()).filter(Boolean)));
        const requiredPrefixedMethods = new Set(requiredMethods.map((method) => this.getPrefixedMethod(method)));
        if (this.areRegistrationMethodsAcknowledged(requiredPrefixedMethods)) {
            return { status: 'ready' };
        }
        if (!this.socket) {
            return {
                status: 'disconnected',
                missingMethods: this.readMissingRegistrationMethods(requiredMethods),
            };
        }

        return await new Promise<RpcHandlerRegistrationReadiness>((resolve) => {
            let waiter!: RegistrationReadinessWaiter;
            const timeout = setTimeout(() => {
                this.registrationReadinessWaiters.delete(waiter);
                resolve({
                    status: 'timeout',
                    missingMethods: this.readMissingRegistrationMethods(requiredMethods),
                });
            }, Math.max(0, options.timeoutMs));
            waiter = {
                requiredMethods,
                requiredPrefixedMethods,
                resolve,
                timeout,
            };
            this.registrationReadinessWaiters.add(waiter);
            this.settleReadyRegistrationWaiters();
        });
    }

    /**
     * Replay only registrations that the active server socket has not acknowledged.
     *
     * A daemon can connect while the server is still completing socket admission.
     * The machine lifecycle owns the bounded retry; this manager preserves the
     * active-socket receipt boundary and never replays acknowledged handlers.
     */
    replayUnacknowledgedHandlerRegistrations(methods: readonly string[]): readonly string[] {
        const socket = this.socket;
        if (!socket) return [];

        const replayedMethods: string[] = [];
        for (const method of new Set(methods.map((candidate) => candidate.trim()).filter(Boolean))) {
            const prefixedMethod = this.getPrefixedMethod(method);
            if (
                !this.handlers.has(prefixedMethod)
                || this.acknowledgedRegistrationMethods.has(prefixedMethod)
            ) {
                continue;
            }
            socket.emit(SOCKET_RPC_EVENTS.REGISTER, this.buildRegistrationPayload(prefixedMethod));
            replayedMethods.push(method);
        }
        return replayedMethods;
    }

    /**
     * Get the number of registered handlers
     */
    getHandlerCount(): number {
        return this.handlers.size;
    }

    getInFlightRequestCount(): number {
        return this.inFlightRequestCount;
    }

    getActiveHandlerExecutions(): readonly RpcHandlerActiveExecution[] {
        const observedAtMs = this.nowMs();
        return Array.from(this.activeHandlerExecutions.values(), (execution) => ({
            method: execution.method,
            activeForMs: Math.max(0, Math.round(observedAtMs - execution.startedAtMs)),
        }));
    }

    async waitForIdle(): Promise<void> {
        if (this.inFlightRequestCount === 0) {
            return;
        }
        await new Promise<void>((resolve) => {
            this.idleResolvers.add(resolve);
        });
    }

    /**
     * Check if a handler is registered
     * @param method - The method name (without prefix)
     */
    hasHandler(method: string): boolean {
        const prefixedMethod = this.getPrefixedMethod(method);
        return this.handlers.has(prefixedMethod);
    }

    /**
     * Clear all handlers
     */
    clearHandlers(): void {
        this.handlers.clear();
        this.acknowledgedRegistrationMethods.clear();
        this.logger('Cleared all RPC handlers');
    }

    /**
     * Get the prefixed method name
     * @param method - The method name
     */
    private getPrefixedMethod(method: string): string {
        return `${this.scopePrefix}:${method}`;
    }

    private readUnprefixedMethod(method: string): string {
        const prefix = `${this.scopePrefix}:`;
        return method.startsWith(prefix) ? method.slice(prefix.length) : method;
    }

    private beginHandlerExecution(method: string): number {
        const id = this.nextHandlerExecutionId;
        this.nextHandlerExecutionId += 1;
        this.activeHandlerExecutions.set(id, {
            method,
            startedAtMs: this.nowMs(),
        });
        return id;
    }

    private areRegistrationMethodsAcknowledged(methods: ReadonlySet<string>): boolean {
        for (const method of methods) {
            if (!this.acknowledgedRegistrationMethods.has(method)) {
                return false;
            }
        }
        return true;
    }

    private readMissingRegistrationMethods(methods: readonly string[]): readonly string[] {
        return methods.filter((method) => (
            !this.acknowledgedRegistrationMethods.has(this.getPrefixedMethod(method))
        ));
    }

    private settleReadyRegistrationWaiters(): void {
        for (const waiter of Array.from(this.registrationReadinessWaiters)) {
            if (!this.areRegistrationMethodsAcknowledged(waiter.requiredPrefixedMethods)) {
                continue;
            }
            this.registrationReadinessWaiters.delete(waiter);
            clearTimeout(waiter.timeout);
            waiter.resolve({ status: 'ready' });
        }
    }

    private settleRegistrationReadinessWaiters(status: 'disconnected'): void {
        for (const waiter of Array.from(this.registrationReadinessWaiters)) {
            this.registrationReadinessWaiters.delete(waiter);
            clearTimeout(waiter.timeout);
            waiter.resolve({
                status,
                missingMethods: this.readMissingRegistrationMethods(waiter.requiredMethods),
            });
        }
    }

    private encodeTransportResponse(
        request: RpcRequest,
        result: unknown,
        acknowledgement: SocketRpcTransportAcknowledgementV1 | null = null,
    ): unknown {
        const encodedResult = this.encodeResponse(result);
        const measuredBytes = this.measureReplyPayloadBytes(encodedResult, acknowledgement);
        if (measuredBytes > this.responseMaxBytes) {
            return this.refuseOversizedResponse(request, measuredBytes);
        }
        return this.wrapTransportResponse(request, encodedResult, acknowledgement);
    }

    /**
     * Bytes the reply adds to its socket packet beyond the fixed framing
     * (SOCKET_RPC_RESPONSE_PACKET_FRAMING_MAX_BYTES, already subtracted from the ceiling).
     * Encrypted replies are base64 strings, so their length is their wire size. Plaintext
     * objects use the bounded estimator so ordinary replies stay cheap, and are measured
     * exactly only when the estimate exceeds the ceiling.
     */
    private measureReplyPayloadBytes(
        encodedResult: unknown,
        acknowledgement: SocketRpcTransportAcknowledgementV1 | null,
    ): number {
        const acknowledgementBytes = acknowledgement ? JSON.stringify({ acknowledgement }).length : 0;
        if (typeof encodedResult === 'string') {
            return encodedResult.length + acknowledgementBytes;
        }
        const estimatedBytes = estimateJsonUtf8BytesBounded(encodedResult, this.responseMaxBytes);
        if (estimatedBytes <= this.responseMaxBytes) {
            return estimatedBytes + acknowledgementBytes;
        }
        try {
            return Buffer.byteLength(JSON.stringify(encodedResult) ?? '', 'utf8') + acknowledgementBytes;
        } catch {
            return estimatedBytes + acknowledgementBytes;
        }
    }

    /**
     * Replaces a reply the relay socket would drop the whole connection for (Socket.IO closes a
     * connection on a packet above its maxHttpBufferSize) with a typed error, logged at warn.
     * The error reply is small and fixed-shape, so it is wrapped without being measured again.
     */
    private refuseOversizedResponse(request: RpcRequest, measuredBytes: number): unknown {
        const method = this.readUnprefixedMethod(request.method);
        const limitBytes = this.responseMaxBytes;
        defaultLogger.warn('[RPC] Refusing a reply larger than the relay socket accepts', {
            reason: 'rpc_response_too_large',
            method,
            measuredBytes,
            limitBytes,
        });
        return this.wrapTransportResponse(request, this.encodeResponse({
            error: `${RPC_ERROR_MESSAGES.RESPONSE_TOO_LARGE} for method '${method}': ${measuredBytes} bytes exceeds limit ${limitBytes} bytes`,
            errorCode: RPC_ERROR_CODES.RESPONSE_TOO_LARGE,
            method,
            measuredBytes,
            limitBytes,
        }), null);
    }

    private wrapTransportResponse(
        request: RpcRequest,
        encodedResult: unknown,
        acknowledgement: SocketRpcTransportAcknowledgementV1 | null,
    ): unknown {
        if (
            request.transportResponseEnvelopeVersion
            !== SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1
        ) {
            return encodedResult;
        }
        return {
            v: SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1,
            result: encodedResult,
            ...(acknowledgement ? { acknowledgement } : {}),
        };
    }

    private projectAcknowledgement(
        request: RpcRequest,
        params: unknown,
        result: unknown,
    ): SocketRpcTransportAcknowledgementV1 | null {
        if (
            request.transportResponseEnvelopeVersion
            !== SOCKET_RPC_TRANSPORT_RESPONSE_ENVELOPE_VERSION_V1
            || !this.projectTransportAcknowledgement
        ) {
            return null;
        }
        try {
            return this.projectTransportAcknowledgement({
                method: request.method,
                params,
                result,
                ...(request.authorization ? { authorization: request.authorization } : {}),
            });
        } catch (error) {
            this.logger('[RPC] Transport acknowledgement projection failed', {
                method: request.method,
                error,
            });
            return null;
        }
    }

    private beginInFlightRequest(): void {
        this.inFlightRequestCount += 1;
    }

    private finishInFlightRequest(): void {
        this.inFlightRequestCount = Math.max(0, this.inFlightRequestCount - 1);
        if (this.inFlightRequestCount === 0 && this.idleResolvers.size > 0) {
            const resolvers = Array.from(this.idleResolvers);
            this.idleResolvers.clear();
            for (const resolve of resolvers) {
                resolve();
            }
        }
    }
}

/**
 * Factory function to create an RPC handler manager
 */
export function createRpcHandlerManager(config: RpcHandlerConfig): RpcHandlerManager {
    return new RpcHandlerManager(config);
}
