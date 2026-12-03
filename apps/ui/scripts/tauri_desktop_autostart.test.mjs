import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('desktop native IPC cannot check, download or install Happier updates in any channel', async () => {
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const srcTauriDir = join(packageRoot, 'src-tauri');
  const libSource = await readFile(join(srcTauriDir, 'src', 'lib.rs'), 'utf8');
  assert.doesNotMatch(libSource, /desktop_(fetch|download|install)_update|tauri_plugin_updater/);
  for (const file of ['tauri.conf.json', 'tauri.preview.conf.json', 'tauri.publicdev.conf.json']) {
    const config = JSON.parse(await readFile(join(srcTauriDir, file), 'utf8'));
    assert.equal(config.plugins?.updater, undefined);
    assert.notEqual(config.bundle?.createUpdaterArtifacts, true);
  }
  assert.match(libSource, /autostart::register\(app\)\?/);
});

test('desktop Tauri wiring enables tray support and autostart registration', async () => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = dirname(scriptsDir);
  const srcTauriDir = join(packageRoot, 'src-tauri');

  const cargoToml = await readFile(join(srcTauriDir, 'Cargo.toml'), 'utf8');
  const libSource = await readFile(join(srcTauriDir, 'src', 'lib.rs'), 'utf8');
  const traySource = await readFile(join(srcTauriDir, 'src', 'tray.rs'), 'utf8');
  const autostartSource = await readFile(join(srcTauriDir, 'src', 'autostart.rs'), 'utf8');

  assert.match(cargoToml, /tauri = \{ version = "[^"]+", features = \[[^\]]*"tray-icon"/);
  assert.match(cargoToml, /tauri-plugin-autostart = "2"/);

  assert.match(libSource, /mod autostart;/);
  assert.match(libSource, /mod tray;/);
  assert.match(libSource, /autostart::register\(app\)\?/);
  assert.match(libSource, /tray::register\(app\)\?/);
  assert.match(libSource, /tray::desktop_set_tray_state/);

  assert.match(autostartSource, /MacosLauncher::LaunchAgent/);
  assert.match(autostartSource, /tauri_plugin_autostart::init/);
  assert.match(autostartSource, /Some\(vec!\[MENU_BAR_ARG\]\)/);
  assert.match(autostartSource, /pub fn follow_login_start_setting/);

  assert.match(traySource, /TrayIconBuilder/);
  assert.match(traySource, /desktop_set_tray_state/);
});
