// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

function fail(message) {
  console.error(message);
  process.exit(1);
}

function main() {
  const { values } = parseArgs({
    options: {
      'config-path': { type: 'string', default: 'apps/ui/src-tauri/tauri.conf.json' },
    },
    allowPositionals: false,
  });

  const configPath = String(values['config-path'] ?? '').trim() || 'apps/ui/src-tauri/tauri.conf.json';
  const resolved = path.resolve(process.cwd(), configPath);

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    fail(`Tauri config file not found: ${configPath}`);
  }

  let conf;
  try {
    conf = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    fail(`Failed to parse Tauri config JSON: ${configPath}`);
  }

  if (conf?.plugins?.updater != null || conf?.bundle?.createUpdaterArtifacts === true) {
    fail(`Happier desktop updater configuration is prohibited in this custom build: ${configPath}. Remove plugins.updater and disable bundle.createUpdaterArtifacts. No updater signing key is required.`);
  }
}

main();

