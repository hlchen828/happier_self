import test from 'node:test';
import assert from 'node:assert/strict';
import { createSelfUpdateHarness } from './testkit/self_update_testkit.mjs';

for (const command of ['check', 'update']) {
  test(`hstack self ${command} is unavailable even with explicit version/channel/package overrides`, (t) => {
    const harness = createSelfUpdateHarness(t, { prefix: 'hstack-updates-disabled-' });
    const res = harness.runSelfCommand([command, '--to=9.9.9', '--preview', '--json'], {
      extraEnv: { HAPPIER_STACK_UPDATE_PACKAGE_NAME: '@company/hstack', HAPPIER_STACK_UPDATE_CHECK: '1' },
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /disabled.*custom|custom.*disabled/i);
    assert.equal(harness.readNpmArgsLog(), '');
  });
}

test('hstack self help no longer advertises update or check commands', (t) => {
  const harness = createSelfUpdateHarness(t, { prefix: 'hstack-help-updates-disabled-' });
  const res = harness.runSelfCommand(['--help', '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).commands, ['status', 'use-cli']);
  assert.equal(harness.readNpmArgsLog(), '');
});
