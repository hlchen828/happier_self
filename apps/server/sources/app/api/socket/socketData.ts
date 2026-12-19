import type { Socket } from "socket.io";

import type { SessionScopedSocketBinding } from "./sessionScopedBinding";

export interface ActiveSocketRpcCancellation {
    controller: AbortController;
    targetRequestId: string;
    targetSocketId: string | null;
    targetCancellationSent: boolean;
    /** Original admission facts, retained only in this original caller's RPC occurrence. */
    memoryAdmission?: Readonly<{
        sessionId: string;
        machineId: string;
        targetUserId: string;
        memorySearchRevision: number;
    }>;
}

export interface HappierSocketData {
    userId?: string;
    supervisor?: import('@/app/auth/auth').SupervisorTokenClaims;
    supervisionRuntime?: Readonly<{ sessionId: string; runtimeId: string; controllerAccountId?: string; grantCreatedAt?: number }>;
    browserAuthorizationVersion?: 1;
    supervisionMethods?: Record<string, 1>;
    /** The same active RPC owner used by cancellation, disconnect and terminal settlement. */
    activeRpcCalls?: Map<string, ActiveSocketRpcCancellation>;
    clientType?: "session-scoped" | "user-scoped" | "machine-scoped";
    clientPurpose?: string;
    uiFocus?: Readonly<{ computer: boolean; focused: boolean }>;
    sessionId?: string;
    machineId?: string;
    connectedServiceIds?: readonly import("@happier-dev/protocol").ConnectedServiceId[];
    sessionScopedBinding?: SessionScopedSocketBinding;
}

/** The sole typed view of Socket.IO's application-owned per-socket data bag. */
export function readHappierSocketData(socket: Pick<Socket, "data">): HappierSocketData {
    return socket.data as unknown as HappierSocketData;
}
