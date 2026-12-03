import { describe, expect, it } from 'vitest';

import { initialMachineMetadata, refreshMachineMetadataForCurrentDaemon } from './metadata';

describe('initialMachineMetadata', () => {
  it('advertises daemon-owned runtime control capabilities', () => {
    expect(initialMachineMetadata.daemonTerminalSessionAttachSupported).toBe(true);
    expect(initialMachineMetadata.daemonSessionGoalControlsSupported).toBe(true);
  });

  it('refreshes older persisted metadata without dropping user-owned fields', () => {
    const current = {
      ...initialMachineMetadata,
      displayName: 'Build box',
      daemonTerminalSessionAttachSupported: undefined,
      daemonSessionGoalControlsSupported: undefined,
    };

    expect(refreshMachineMetadataForCurrentDaemon(current, current.host)).toMatchObject({
      displayName: 'Build box',
      daemonTerminalSessionAttachSupported: true,
      daemonSessionGoalControlsSupported: true,
    });
  });

  it('returns the existing metadata object when every daemon-owned field is current', () => {
    const current = {
      ...initialMachineMetadata,
      displayName: 'Build box',
    };

    expect(refreshMachineMetadataForCurrentDaemon(current, current.host)).toBe(current);
  });

  it('clears stale update metadata while preserving current runtime identity', () => {
    const cliUpdate = {
      currentVersion: '0.2.13',
      latestVersion: '0.2.14',
      channel: 'stable' as const,
      installSource: 'managed' as const,
      updateCommand: 'happier self update',
      canUpdateRemotely: true,
      lastUpdate: { targetVersion: '0.2.13', outcome: 'succeeded' as const, at: 10, message: null },
    };
    const persisted = { ...initialMachineMetadata, displayName: 'Build box', cliUpdate };
    const refreshed = refreshMachineMetadataForCurrentDaemon(persisted, persisted.host);
    expect(refreshed).toMatchObject({ displayName: 'Build box' });
    expect(refreshed.happyCliVersion).toBe(initialMachineMetadata.happyCliVersion);
    expect(refreshed.cliUpdate).toMatchObject({
      currentVersion: refreshed.happyCliVersion, latestVersion: null,
      updateCommand: null, canUpdateRemotely: false, lastUpdate: null,
    });
    expect(refreshMachineMetadataForCurrentDaemon(refreshed, refreshed.host)).toBe(refreshed);
  });
});
