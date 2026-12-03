import type { PublicReleaseRingLabel } from '@happier-dev/release-runtime/releaseRings';

import type {
  LocalRelayEntry,
  LocalRelayOffChannelLeftovers,
  RepairFinding,
} from './types';

export function classifyLocalRelays(params: Readonly<{
  relays: readonly LocalRelayEntry[];
  currentCliReleaseChannel: PublicReleaseRingLabel;
}>): readonly RepairFinding[] {
  const findings: RepairFinding[] = [];
  const matchingRelays = params.relays.filter((r) => r.releaseChannel === params.currentCliReleaseChannel);
  const matchingRelay = matchingRelays[0];

  if (!matchingRelay) return findings;

  // Off-channel leftovers: the user has the matching-channel relay AND extras
  // on other channels. Each extra runs as its own OS service unit; flag once
  // so the user can clean up unused channels.
  const leftovers = params.relays.filter((r) => r.releaseChannel !== params.currentCliReleaseChannel);
  if (leftovers.length > 0) {
    const finding: LocalRelayOffChannelLeftovers = {
      kind: 'local_relay_off_channel_leftovers',
      severity: 'info',
      autoApplyWithoutPrompt: false,
      currentChannelEntry: matchingRelay,
      leftovers,
    };
    findings.push(finding);
  }

  return findings;
}
