import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('../pipeline/tauri/validate-updater-pubkey.mjs', import.meta.url));
for (const updater of [undefined, { pubkey: 'old-real-key', endpoints: ['https://example.invalid/latest.json'] }]) {
  test(`desktop configuration ${updater ? 'with stale updater' : 'without updater'} obeys the custom build ban without signing secrets`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'happier-tauri-pubkey-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'tauri.conf.json');
    await writeFile(configPath, JSON.stringify({ bundle: { createUpdaterArtifacts: false }, plugins: updater ? { updater } : {} }));
    const result = spawnSync(process.execPath, [scriptPath, '--config-path', configPath], { encoding: 'utf8', env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: '' } });
    assert.equal(result.status, updater ? 1 : 0, result.stderr);
    if (updater) assert.match(result.stderr, /disabled|prohibited/i);
  });
}
