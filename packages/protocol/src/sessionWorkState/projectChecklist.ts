import { SessionWorkStateV1Schema } from './sessionWorkStateV1.js';

/** One current snapshot per session. Measures reported items, never human acceptance. */
export function summarizeProjectChecklist(snapshots: readonly unknown[]) {
  let done = 0;
  let total = 0;
  let unknownSessions = 0;
  let blocked = 0;
  for (const snapshot of snapshots) {
    const state = SessionWorkStateV1Schema.safeParse(snapshot);
    const items = state.success && !state.data.truncated ? state.data.items : [];
    const relevant = items.filter(item => item.status !== 'cancelled');
    if (!relevant.length || relevant.some(item => item.status === 'unknown')
      || new Set(items.map(item => item.id)).size !== items.length) {
      unknownSessions++;
      continue;
    }
    total += relevant.length;
    for (const item of relevant) {
      if (item.status === 'complete') done++;
      if (item.status === 'blocked') blocked++;
    }
  }
  const percent = total && !unknownSessions ? Math.floor(100 * done / total) : null;
  return { done, total, unknownSessions, blocked, percent };
}
