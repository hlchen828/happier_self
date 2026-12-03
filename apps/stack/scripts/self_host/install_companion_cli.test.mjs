import assert from 'node:assert/strict';
import test from 'node:test';
import { createTempFixture } from '../testkit/core/temp_fixture.mjs';
import { writeFakeBin } from '../testkit/core/fake_bin_harness.mjs';
import { runNodeCaptureSync } from '../testkit/core/run_node_capture.mjs';

for (const installed of [true, false]) {
  test(`companion CLI ${installed ? 'installed' : 'missing'} never triggers first-party acquisition`, async (t) => {
    const fixture = await createTempFixture(t, { prefix: 'happier-companion-disabled-' });
    const { binDir } = writeFakeBin({ root: fixture.root, name: installed ? 'happier' : 'unrelated-tool', content: '' });
    const result = runNodeCaptureSync(['--input-type=module', '--eval', [
      'import https from "node:https";',
      'import { syncBuiltinESMExports } from "node:module";',
      'https.request = (...args) => { console.error("NETWORK_SENTINEL", args[0]); throw new Error("network forbidden"); };',
      'syncBuiltinESMExports();',
      `const { maybeInstallCompanionCli } = await import(${JSON.stringify(new URL('./install_companion_cli.mjs', import.meta.url).href)});`,
      'try { console.log(JSON.stringify(await maybeInstallCompanionCli({ channel: "stable", withCli: true, githubRepo: "happier-dev/happier" }))); } catch (error) { console.error(error.message); process.exitCode = 1; }',
    ].join('\n')], { env: { ...process.env, PATH: binDir, Path: binDir } });
    assert.doesNotMatch(result.stderr, /NETWORK_SENTINEL/);
    if (installed) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).reason, 'already-installed');
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /manual.*custom|custom.*manual/i);
    }
  });
}
