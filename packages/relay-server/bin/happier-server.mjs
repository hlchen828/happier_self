#!/usr/bin/env node
import { readdir, stat } from 'node:fs/promises';
import { homedir, platform, arch } from 'node:os';
import { join, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { resolveRunnerCacheRoot, resolveServerRunnerTarget } from '../src/target.mjs';
import { parseRunnerInvocation } from '../src/runnerConfig.mjs';

function fail(msg) {
  process.stderr.write(`[happier-server] ${msg}\n`);
  process.exit(1);
}

async function pathExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// Tags select an already installed runtime; they never resolve an online release.
// Refuse ambiguous caches rather than following whichever official version is newest.
async function resolveInstalledArtifact({ root, tag, target, product, entryName }) {
  if (!tag || basename(tag) !== tag || tag === '.' || tag === '..') {
    throw new Error('Invalid installed runtime tag. Use a local cache tag, not a path.');
  }
  const tagDir = join(root, 'happier', product, tag);
  const versions = await readdir(tagDir, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const candidates = [];
  for (const version of versions) {
    if (!version.isDirectory()) continue;
    const artifactDir = join(tagDir, version.name, target, `happier-${product}-v${version.name}-${target}`);
    if (await pathExists(join(artifactDir, entryName))) candidates.push(artifactDir);
  }
  if (candidates.length !== 1) {
    throw new Error(`${product} runtime ${candidates.length ? 'is ambiguous' : 'is missing'} in ${tagDir}. Happier downloads and updates are disabled. Manually deploy an authorized custom runtime to this cache; keep one fixed version for the selected tag.`);
  }
  return candidates[0];
}

async function main() {
  const { serverTag, uiWebTag, withUiWeb, positionals } = parseRunnerInvocation(process.argv.slice(2));
  const target = resolveServerRunnerTarget({ platform: platform(), arch: arch() });
  const root = resolveRunnerCacheRoot({ platform: platform(), homedir: homedir(), env: process.env });
  const serverDir = await resolveInstalledArtifact({ root, tag: serverTag, target: `${target.os}-${target.arch}`, product: 'server', entryName: target.exeName });
  const childEnv = { ...process.env };
  if (withUiWeb) {
    const configuredUi = String(childEnv.HAPPIER_SERVER_UI_DIR ?? '').trim();
    const uiDir = configuredUi || (uiWebTag
      ? await resolveInstalledArtifact({ root, tag: uiWebTag, target: 'web-any', product: 'ui-web', entryName: 'index.html' })
      : join(serverDir, 'ui-web', 'current'));
    if (!(await pathExists(join(uiDir, 'index.html')))) {
      throw new Error(`UI runtime is missing at ${uiDir}. Happier downloads and updates are disabled. Manually deploy the authorized custom UI before starting.`);
    }
    childEnv.HAPPIER_SERVER_UI_DIR = uiDir;
  }
  const child = spawn(join(serverDir, target.exeName), positionals, { stdio: 'inherit', env: childEnv });
  child.on('error', (error) => fail(error.message));
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
