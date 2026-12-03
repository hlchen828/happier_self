import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createTempFixtureSync } from '../scripts/testkit/core/temp_fixture.mjs';
import { maybeAutoUpdateNotice } from '../scripts/utils/update/auto_update_notice.mjs';

test('stale enabled update cache cannot spawn a checker, show reminders or mutate state', (t) => {
  const homeDir = createTempFixtureSync(t, { prefix: 'hstack-update-disabled-' }).root;
  const cacheDir = join(homeDir, 'cache');
  const cachePath = join(cacheDir, 'update.json');
  mkdirSync(cacheDir, { recursive: true });
  const cache = JSON.stringify({ checkedAt: 1, latest: '9.9.9', current: '1.0.0', updateAvailable: true, notifiedAt: 0 });
  writeFileSync(cachePath, cache);
  const spawned = [];
  const notices = [];
  for (const enabled of [undefined, '1', '0']) {
    maybeAutoUpdateNotice({
      cliRootDir: '/repo/apps/stack', cmd: 'stack', homeDir, isTTY: true,
      env: { HAPPIER_STACK_UPDATE_CHECK: enabled, HAPPIER_STACK_UPDATE_CHECK_INTERVAL_MS: '1' },
      nowMs: 100_000, spawnDetached: (params) => spawned.push(params), log: (msg) => notices.push(msg),
    });
  }
  assert.deepEqual(spawned, []);
  assert.deepEqual(notices, []);
  assert.equal(readFileSync(cachePath, 'utf8'), cache);
  assert.deepEqual(readdirSync(cacheDir), ['update.json']);
});
