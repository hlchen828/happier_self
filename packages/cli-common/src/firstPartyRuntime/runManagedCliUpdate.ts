import type { CliUpdateLastResult } from '@happier-dev/protocol';
import type { PublicReleaseRingId } from '@happier-dev/release-runtime/releaseRings';

import { HappierUpdatesDisabledError, type FirstPartyAcquisitionOptions } from './acquisitionProgress.js';
import type { PreparedFirstPartyComponentPayload } from './prepareFirstPartyComponentPayloadFromGitHubRelease.js';

/** Retained call shape for legacy consumers; no update transaction is executable. */
export type ManagedCliUpdateRestart = (params: Readonly<{
  expectedVersion: string;
  phase: 'activated' | 'restored';
}>) => Promise<void>;

export type ManagedCliUpdateParams = FirstPartyAcquisitionOptions & Readonly<{
  channel: PublicReleaseRingId;
  processEnv?: NodeJS.ProcessEnv;
  targetVersion?: string;
  readVersion: (command: string) => Promise<string | null>;
  restartServiceDaemon: ManagedCliUpdateRestart | null;
  onRecordFailure?: (error: unknown) => void;
  onWarning?: (message: string) => void;
  onAdmitted?: () => void;
  beforeActivate?: () => Promise<void>;
  preparePayload?: (params: FirstPartyAcquisitionOptions & Readonly<{
    componentId: 'happier-cli';
    channel: PublicReleaseRingId;
    versionId?: string;
  }>) => Promise<Pick<PreparedFirstPartyComponentPayload, 'versionId' | 'payloadRoot' | 'cleanup'>>;
}>;

export type ManagedCliUpdateResult = Readonly<
  | { outcome: 'succeeded'; previousVersion: string | null; targetVersion: string; restarted: boolean; changed: boolean }
  | { outcome: 'rolledBack'; previousVersion: string; targetVersion: string; message: string }
  | { outcome: 'failed'; previousVersion: string | null; targetVersion: string; message: string }
>;

/** Legacy error export retained while callers remove their old update handling. */
export class ManagedCliUpdateError extends Error {
  constructor(readonly code: 'cli_update_smoke_failed', message: string, readonly targetVersion: string) {
    super(message);
    this.name = 'ManagedCliUpdateError';
  }
}

/** Old records are not current update facts and cannot restore update notifications. */
export function readLastCliUpdateResult(_params: Readonly<{
  channel: PublicReleaseRingId;
  processEnv?: NodeJS.ProcessEnv;
}>): CliUpdateLastResult | null {
  return null;
}

export function watchLastCliUpdateResult(_params: Readonly<{
  channel: PublicReleaseRingId;
  processEnv?: NodeJS.ProcessEnv;
  onChange: () => void;
  onError?: (error: unknown) => void;
}>): (() => void) | null {
  return null;
}

/** No locks, acquisition, activation, service restart, progress, or record writes. */
export async function runManagedCliUpdate(_params: ManagedCliUpdateParams): Promise<ManagedCliUpdateResult> {
  throw new HappierUpdatesDisabledError();
}
