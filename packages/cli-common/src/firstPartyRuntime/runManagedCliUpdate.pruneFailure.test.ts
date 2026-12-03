import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { readLastCliUpdateResult, resolveFirstPartyInstallLayout, watchLastCliUpdateResult } from './index.js';

describe('retired update records cannot reactivate custom update facts', () => {
  it('ignores an old successful update record and never subscribes to its changes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'happier-r9-stale-update-'));
    try {
      const processEnv = { HAPPIER_HOME_DIR: homeDir, HAPPIER_CLI_UPDATE_CHECK: '1' };
      const layout = resolveFirstPartyInstallLayout({ componentId: 'happier-cli', processEnv });
      await mkdir(layout.installRoot, { recursive: true });
      await writeFile(join(layout.installRoot, 'last-update.json'), JSON.stringify({ at: Date.now(), targetVersion: '99.0.0', outcome: 'succeeded', message: null }));
      const onChange = vi.fn();
      expect(readLastCliUpdateResult({ channel: 'stable', processEnv })).toBeNull();
      const stop = watchLastCliUpdateResult({ channel: 'stable', processEnv, onChange });
      // Dispose even when testing the pre-change watcher so the regression owns no lingering watch.
      stop?.();
      expect(stop).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });
});
