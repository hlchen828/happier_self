import { describe, expect, it } from 'vitest';
import { summarizeProjectChecklist } from './index.js';

function snapshot(...statuses: string[]) {
  return { v: 1, backendId: 'agent', updatedAt: 2, items: statuses.map((status, i) => ({
    id: String(i), title: `Task ${i}`, kind: 'task', origin: 'vendor', status, updatedAt: 1,
  })) };
}

describe('summarizeProjectChecklist', () => {
  it('counts reported items across separate session checklists and excludes cancelled work', () => {
    expect(summarizeProjectChecklist([snapshot('complete', 'cancelled'), snapshot('blocked', 'active', 'complete')]))
      .toEqual({ done: 2, total: 4, unknownSessions: 0, blocked: 1, percent: 50 });
  });
  it('never rounds unfinished work to 100%', () => {
    expect(summarizeProjectChecklist([snapshot(...Array<string>(201).fill('complete'), 'pending')]).percent).toBe(99);
    expect(summarizeProjectChecklist([snapshot('complete')]).percent).toBe(100);
  });
  it('preserves known counts without claiming coverage for missing, partial or ambiguous lists', () => {
    const one = snapshot('complete');
    for (const partial of [undefined, snapshot(), snapshot('cancelled'), snapshot('unknown'), snapshot('future'),
      { ...one, truncated: { reason: 'item_limit' } }, { ...one, items: [...one.items, ...one.items] }]) {
      expect(summarizeProjectChecklist([one, partial])).toEqual({ done: 1, total: 1, blocked: 0, unknownSessions: 1, percent: null });
    }
    expect(summarizeProjectChecklist([]).percent).toBeNull();
  });
});
