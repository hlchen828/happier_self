import { formatReleaseChannel } from '@/ui/format/releaseChannel';
import { cleanRelayRuntimeVersion, glyph, sectionHeader, severity } from '@/ui/format/styles';
import type {
  LocalRelayEntry,
  RepairFinding,
} from '@/diagnostics/doctorRepair';

import {
  HEALTHY_WORD,
  SECTION_LOCAL_RELAYS,
  UNHEALTHY_WORD,
} from '../prompts/_copy';

function cardFor(entry: LocalRelayEntry): string[] {
  const running = entry.serviceActive === true;
  const unhealthy = entry.healthy === false;

  const g = running && !unhealthy
      ? glyph.success()
      : glyph.info();

  const channel = formatReleaseChannel(entry.releaseChannel);
  const version = cleanRelayRuntimeVersion(entry.version);
  const url = entry.relayUrl ?? '(no URL)';
  const scope = `${entry.mode} scope`;
  const statusWord = running && !unhealthy
    ? HEALTHY_WORD
    : running && unhealthy
      ? UNHEALTHY_WORD
      : 'stopped';
  const statusRendered = running && !unhealthy
    ? severity.success(statusWord)
    : severity.info(statusWord);

  const head = `  ${g} ${channel}   ${version} on ${url}   ${severity.info(scope)}   ${statusRendered}`;
  const card: string[] = [head];

  return card;
}

export function renderLocalRelays(
  entries: readonly LocalRelayEntry[],
  _findings: readonly RepairFinding[],
  _invoker: string = 'happier',
): string[] {
  if (entries.length === 0) return [];
  const lines: string[] = [sectionHeader(SECTION_LOCAL_RELAYS)];
  // Only separate entries with a blank line when at least one of the two
  // neighbours is a multi-line card. For one-line rows (the common case),
  // stack them directly — the user called out that blanks between single
  // lines make the list feel disconnected.
  const blocks = entries.map((e) => cardFor(e));
  for (let i = 0; i < blocks.length; i += 1) {
    const prev = blocks[i - 1];
    const curr = blocks[i];
    if (i > 0 && ((prev?.length ?? 0) > 1 || curr.length > 1)) {
      lines.push('');
    }
    lines.push(...curr);
  }
  return lines;
}
