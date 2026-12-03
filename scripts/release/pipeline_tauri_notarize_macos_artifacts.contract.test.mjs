import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { shouldRetryNotarytoolSubmitError } from '../pipeline/tauri/notarize-macos-artifacts.mjs';

const script = fileURLToPath(new URL('../pipeline/tauri/notarize-macos-artifacts.mjs', import.meta.url));
test('macOS notarization retains Apple app and DMG submission without updater signing or archive prerequisites', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'happier-notary-custom-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const bundle = join(root, 'src-tauri', 'target', 'release', 'bundle');
  const app = join(bundle, 'macos', 'Happier.app');
  const dmg = join(bundle, 'dmg', 'Happier.dmg');
  mkdirSync(bin); mkdirSync(app, { recursive: true }); mkdirSync(join(bundle, 'dmg'));
  writeFileSync(dmg, 'custom-dmg');
  const log = join(root, 'commands.jsonl');
  for (const command of ['ditto', 'xcrun']) {
    writeFileSync(join(bin, command), `#!${process.execPath}\nconst fs = require('node:fs'); fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify({ command: ${JSON.stringify(command)}, args: process.argv.slice(2) }) + '\\n');\n`, { mode: 0o755 });
  }
  writeFileSync(join(bin, 'yarn'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify({ command: 'yarn', args: process.argv.slice(2) }) + '\\n'); process.exit(42);\n`, { mode: 0o755 });
  execFileSync(process.execPath, [script, '--ui-dir', root], { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: join(root, 'tmp'), COMMAND_LOG: log, TAURI_SIGNING_PRIVATE_KEY: '', APPLE_API_KEY_ID: 'synthetic-key-id', APPLE_API_ISSUER_ID: 'synthetic-issuer', APPLE_API_PRIVATE_KEY: 'synthetic-private-key' }, stdio: 'pipe' });
  const commands = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const submits = commands.filter(({ args }) => args[0] === 'notarytool' && args[1] === 'submit');
  assert.equal(submits.length, 2);
  assert.ok(submits.some(({ args }) => args[2] === dmg));
  assert.ok(commands.some(({ args }) => args[0] === 'stapler' && args[2] === app));
  assert.ok(commands.some(({ args }) => args[0] === 'stapler' && args[2] === dmg));
  assert.equal(commands.some(({ command }) => command === 'yarn'), false);
  assert.equal(readFileSync(dmg, 'utf8'), 'custom-dmg');
});

test('notarization retry classification still distinguishes transient Apple timeouts from signing errors', () => {
  assert.equal(shouldRetryNotarytoolSubmitError(new Error('notarytool submit app.zip: NSURLErrorDomain Code=-1001')), true);
  assert.equal(shouldRetryNotarytoolSubmitError(new Error('notarytool submit app.zip: binary is not signed')), false);
});
