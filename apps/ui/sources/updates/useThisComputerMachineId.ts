import * as React from 'react';

import { desktopSetupCoordinator, resolveThisComputerServiceForActiveRelay } from '@/setup/desktopSetupCoordinator';
import { isTauriDesktop } from '@/utils/platform/tauri';

/** Identify this computer for third-party tool rows without inspecting or updating the Happier CLI. */
export function useThisComputerMachineId(): string | null {
    const inspection = React.useSyncExternalStore(
        desktopSetupCoordinator.subscribe,
        desktopSetupCoordinator.readInspectionSnapshot,
        desktopSetupCoordinator.readInspectionSnapshot,
    );
    return isTauriDesktop() ? resolveThisComputerServiceForActiveRelay(inspection)?.facts.auth.machineId ?? null : null;
}
