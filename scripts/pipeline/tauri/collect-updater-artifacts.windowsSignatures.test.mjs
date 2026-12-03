import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

for (const staleSignature of [false, true]) {
  test(`Windows plain installer collection works ${staleSignature ? 'with stale updater signatures' : 'without updater signatures'}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'happier-tauri-collect-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const uiDir = path.join(root, 'ui');
    const bundleDir = path.join(uiDir, 'src-tauri', 'target', 'release', 'bundle', 'msi');
    fs.mkdirSync(bundleDir, { recursive: true });
    const installer = path.join(bundleDir, 'Happier.msi');
    fs.writeFileSync(installer, 'custom-msi-bytes');
    if (staleSignature) fs.writeFileSync(`${installer}.sig`, 'old-updater-signature');
    const script = new URL('./collect-updater-artifacts.mjs', import.meta.url).pathname;
    execFileSync(process.execPath, [script, '--environment', 'dev', '--platform-key', 'windows-x86_64', '--ui-version', '0.1.2', '--ui-dir', uiDir], { cwd: root, stdio: 'pipe' });
    const out = path.join(root, 'dist', 'tauri', 'updates', 'windows-x86_64');
    assert.equal(fs.readFileSync(path.join(out, 'happier-ui-desktop-dev-windows-x86_64.msi'), 'utf8'), 'custom-msi-bytes');
    assert.equal(fs.readdirSync(out).some((name) => name.endsWith('.sig') || name === 'latest.json'), false);
    fs.writeFileSync(path.join(out, 'latest.json'), 'historical-feed');
    const repeated = spawnSync(process.execPath, [script, '--environment', 'dev', '--platform-key', 'windows-x86_64', '--ui-version', '0.1.2', '--ui-dir', uiDir], { cwd: root, encoding: 'utf8' });
    assert.notEqual(repeated.status, 0, 'collector must reject a reused output containing historical updater assets');
    assert.equal(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'), 'historical-feed');
  });
}
