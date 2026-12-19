import type { SupervisionSettingsV1, SupervisionRuntimeStateV1 } from '@happier-dev/protocol';
import type { SupervisionInspectRequestV1, SupervisionCancelInspectRequestV1 } from '@happier-dev/protocol/socketRpc';
import type { Credentials } from '@/persistence';
import type { ApiClient } from '@/api/api';
import type { ApiMachineClient } from '@/api/apiMachine';

export type SupervisionRuntimeHandle = Readonly<{
    sessionId: string;
    runtimeId: string;
    finished: Promise<void>;
    inspection: (request: SupervisionInspectRequestV1 | SupervisionCancelInspectRequestV1) => void;
    setPreferences: (settings: SupervisionSettingsV1) => void;
    stop: () => Promise<void>;
}>;
export type SupervisionRuntimeStartParams = Readonly<{
    credentials: Credentials;
    api: ApiClient;
    machine: ApiMachineClient;
    machineId: string;
    controllerAccountId?: string;
    grantCreatedAt?: number;
    settings: SupervisionSettingsV1;
    signal: AbortSignal;
    onState: (state: SupervisionRuntimeStateV1) => void;
}>;
export type SupervisionRuntimeFactory = (params: SupervisionRuntimeStartParams) => Promise<SupervisionRuntimeHandle>;

export class SupervisionStartupError extends Error {
    constructor(readonly reason: NonNullable<SupervisionRuntimeStateV1['failureReason']>) {
        super(reason);
    }
}
