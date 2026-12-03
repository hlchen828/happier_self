// @ts-check

import fs from 'node:fs';
import { readTauriMainBinaryName } from './channel-config.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { formatPublicReleaseChannelChoices, normalizePublicReleaseChannel } from '../release/lib/public-release-rings.mjs';
import { isLinuxDesktopPackage } from './linux-desktop-artifact-policy.mjs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) out.push(abs);
    }
  }
  return out;
}

/**
 * @param {string} absPath
 */
function rel(absPath) {
  return path.relative(process.cwd(), absPath) || absPath;
}

/**
 * @param {string[]} files
 * @param {(p: string) => boolean} predicate
 */
function findMatching(files, predicate) {
  return files.filter(predicate).sort((a, b) => a.localeCompare(b));
}

/** @param {string} appDir @param {string} platformKey @param {string} mainBinaryName */
function validateMacosArchitecture(appDir, platformKey, mainBinaryName) {
  const architecture = platformKey === 'darwin-x86_64' ? 'x86_64'
    : platformKey === 'darwin-aarch64' ? 'arm64' : null;
  if (!architecture) throw new Error(`Unsupported macOS architecture: ${platformKey}`);
  for (const executable of [mainBinaryName, 'hsetup']) {
    const binary = path.join(appDir, 'Contents', 'MacOS', executable);
    const architectures = execFileSync('lipo', ['-archs', binary], { encoding: 'utf8', stdio: 'pipe' }).trim().split(/\s+/u);
    if (!architectures.includes(architecture)) {
      throw new Error(`Bundled ${executable} architecture ${architectures.join(' ')} cannot run on ${platformKey}`);
    }
  }
}

function main() {
  const repoRoot = path.resolve(process.cwd());
  const { values } = parseArgs({
    options: {
      environment: { type: 'string' },
      'platform-key': { type: 'string' },
      'ui-version': { type: 'string' },
      'tauri-target': { type: 'string', default: '' },
      'ui-dir': { type: 'string', default: 'apps/ui' },
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const requestedEnvironment = String(values.environment ?? '').trim();
  const normalizedChannel = normalizePublicReleaseChannel(requestedEnvironment);
  const environment = normalizedChannel === 'stable' ? 'production' : normalizedChannel;
  if (!environment) {
    fail(
      `--environment must be ${JSON.stringify(
        formatPublicReleaseChannelChoices({ stableAlias: 'production', preferredOrder: ['dev', 'preview', 'stable'] })
      )} (got: ${requestedEnvironment || '<empty>'})`
    );
  }

  const platformKey = String(values['platform-key'] ?? '').trim();
  if (!platformKey) fail('--platform-key is required');
  if (!platformKey.startsWith('windows-') && !platformKey.startsWith('darwin-') && !platformKey.startsWith('linux-')) {
    fail(`Unknown platform key: ${platformKey}`);
  }

  const uiVersion = String(values['ui-version'] ?? '').trim();
  if (!uiVersion) fail('--ui-version is required');

  const tauriTarget = String(values['tauri-target'] ?? '').trim();
  const uiDir = String(values['ui-dir'] ?? '').trim() || 'apps/ui';
  const dryRun = values['dry-run'] === true;

  const absUiDir = path.resolve(repoRoot, uiDir);
  const baseDir = path.join(absUiDir, 'src-tauri', 'target');
  const searchDir = tauriTarget ? path.join(baseDir, tauriTarget) : baseDir;

  const outDir = path.join(repoRoot, 'dist', 'tauri', 'updates', platformKey);
  const outBase =
    environment === 'preview'
      ? `happier-ui-desktop-preview-${platformKey}`
      : environment === 'publicdev'
        ? `happier-ui-desktop-dev-${platformKey}`
        : `happier-ui-desktop-${platformKey}-v${uiVersion}`;

  if (dryRun) {
    console.log(`[dry-run] search: ${rel(searchDir)}`);
    console.log(`[dry-run] output: ${rel(outDir)}`);
    console.log(`[dry-run] out_base: ${outBase}`);
  }

  if (dryRun) {
    console.log(`[dry-run] collect ordinary desktop installers (no updater artifacts or signatures)`);
    return;
  }
  const files = listFilesRecursive(searchDir);
  const installers = findMatching(files, (file) => {
    if (!file.replaceAll(path.sep, '/').includes('/release/bundle/')) return false;
    const name = path.basename(file).toLowerCase();
    if (platformKey.startsWith('windows-')) return name.endsWith('.msi') || name.endsWith('.exe');
    if (platformKey.startsWith('darwin-')) return name.endsWith('.dmg');
    return name.endsWith('.appimage') || isLinuxDesktopPackage(name);
  });
  if (!installers.length) fail(`No desktop installers found under ${rel(searchDir)}/**/release/bundle`);
  if (platformKey.startsWith('darwin-')) {
    const mainBinaryName = readTauriMainBinaryName({ environment, tauriDir: path.join(absUiDir, 'src-tauri') });
    const appBinaries = files.filter((file) => file.replaceAll(path.sep, '/').includes('/release/bundle/')
      && file.endsWith(path.join('Contents', 'MacOS', mainBinaryName)));
    if (appBinaries.length !== 1) fail(`Expected exactly one macOS app binary for architecture validation; found ${appBinaries.length}`);
    validateMacosArchitecture(path.resolve(path.dirname(appBinaries[0]), '..', '..'), platformKey, mainBinaryName);
  }
  const outputs = installers.map((file) => ({ file, name: `${outBase}${path.extname(file)}` }));
  if (new Set(outputs.map(({ name }) => name)).size !== outputs.length) {
    fail(`Ambiguous desktop installers under ${rel(searchDir)}; select a build target containing one installer per format.`);
  }
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    fail(`Refusing to reuse a non-empty desktop installer output directory: ${rel(outDir)}. Use an empty output directory to avoid carrying historical updater assets.`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const { file, name } of outputs) {
    const output = path.join(outDir, name);
    fs.copyFileSync(file, output);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex');
    fs.writeFileSync(`${output}.sha256`, `${digest}  ${name}\n`);
  }

}

main();
