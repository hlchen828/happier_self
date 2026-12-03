import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRunnerInvocation } from './runnerConfig.mjs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempFixture } from '../../../apps/stack/scripts/testkit/core/temp_fixture.mjs';
import { runNodeCaptureSync } from '../../../apps/stack/scripts/testkit/core/run_node_capture.mjs';
import { resolveServerRunnerTarget } from './target.mjs';

for (const scenario of ['installed', 'missing-relay', 'missing-ui', 'missing-explicit-tag']) {
  test(`runner ${scenario} never resolves or downloads a release, including restart`, async (t) => {
    const fixture = await createTempFixture(t, { prefix: 'happier-relay-runner-disabled-' });
    const target = resolveServerRunnerTarget({ platform: process.platform, arch: process.arch });
    const serverDir = fixture.path('happier', 'server', 'server-stable', '1.2.3', `${target.os}-${target.arch}`, `happier-server-v1.2.3-${target.os}-${target.arch}`);
    await mkdir(join(serverDir, 'ui-web', 'current'), { recursive: true });
    if (scenario !== 'missing-relay') await writeFile(join(serverDir, target.exeName), 'installed sentinel');
    if (scenario !== 'missing-ui') await writeFile(join(serverDir, 'ui-web', 'current', 'index.html'), 'custom UI sentinel');
    const argv = scenario === 'missing-explicit-tag' ? ['--tag', 'server-v9.9.9'] : [];
    const source = [
      'import https from "node:https";',
      'import http from "node:http";',
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      // Replace only the genuine network/process boundaries; runner config and filesystem stay real.
      'https.request = http.request = (...args) => { console.error("NETWORK_SENTINEL", args[0]); throw new Error("network forbidden"); };',
      'childProcess.spawn = (binary, args, options) => { console.log(JSON.stringify({ binary, args, ui: options.env.HAPPIER_SERVER_UI_DIR })); return { on(event, callback) { if (event === "exit") callback(0, null); } }; };',
      'syncBuiltinESMExports();',
      `process.argv = [process.execPath, 'happier-server', ...${JSON.stringify(argv)}];`,
      `await import(${JSON.stringify(new URL('../bin/happier-server.mjs', import.meta.url).href)});`,
    ].join('\n');
    for (let restart = 0; restart < 2; restart += 1) {
      const result = runNodeCaptureSync(['--input-type=module', '--eval', source], { env: { ...process.env, HAPPIER_CACHE_DIR: fixture.root, HAPPIER_SERVER_UI_DIR: '' } });
      assert.doesNotMatch(result.stderr, /NETWORK_SENTINEL/);
      if (scenario === 'installed') {
        assert.equal(result.status, 0, result.stderr);
        const started = JSON.parse(result.stdout);
        assert.equal(started.binary, join(serverDir, target.exeName));
        assert.equal(started.ui, join(serverDir, 'ui-web', 'current'));
      } else {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /manual.*custom|custom.*manual/i);
        assert.equal(result.stdout, '');
      }
    }
    if (scenario !== 'missing-relay') assert.equal(await readFile(join(serverDir, target.exeName), 'utf8'), 'installed sentinel');
  });
}

test('parseRunnerInvocation defaults to stable channel and installs ui web bundle', () => {
  const parsed = parseRunnerInvocation([]);
  assert.equal(parsed.channel, 'stable');
  assert.equal(parsed.serverTag, 'server-stable');
  assert.equal(parsed.uiWebTag, null);
  assert.equal(parsed.withUiWeb, true);
});

test('parseRunnerInvocation resolves preview tags from channel', () => {
  const parsed = parseRunnerInvocation(['--channel', 'preview']);
  assert.equal(parsed.channel, 'preview');
  assert.equal(parsed.serverTag, 'server-preview');
  assert.equal(parsed.uiWebTag, null);
});

test('parseRunnerInvocation resolves dev user input to publicdev tags', () => {
  const parsed = parseRunnerInvocation(['--channel', 'dev']);
  assert.equal(parsed.channel, 'publicdev');
  assert.equal(parsed.serverTag, 'server-dev');
  assert.equal(parsed.uiWebTag, null);
});

test('parseRunnerInvocation honors explicit tag overrides', () => {
  const parsed = parseRunnerInvocation(['--tag', 'server-preview', '--ui-tag', 'ui-web-preview']);
  assert.equal(parsed.serverTag, 'server-preview');
  assert.equal(parsed.uiWebTag, 'ui-web-preview');
});

test('parseRunnerInvocation supports --without-ui', () => {
  const parsed = parseRunnerInvocation(['--without-ui']);
  assert.equal(parsed.withUiWeb, false);
});
