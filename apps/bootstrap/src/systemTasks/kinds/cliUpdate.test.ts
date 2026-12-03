import { describe, expect, it } from 'vitest';

import { createCliUpdateHandler } from './cliUpdate.js';

describe('unregistered legacy CLI update handler', () => {
  it.each([{ channel: 'stable' }, { channel: 'preview' }, { channel: 'publicdev' }, { channel: 'invalid' }])(
    'rejects old $channel requests before acquisition or restart progress', async (params) => {
      const effects: unknown[] = [];
      const run = createCliUpdateHandler()(params, { signal: new AbortController().signal, emit: (event) => effects.push(event) });
      await expect(run.next()).rejects.toMatchObject({ code: 'happier_updates_disabled' });
      expect(effects).toEqual([]);
    },
  );
});
