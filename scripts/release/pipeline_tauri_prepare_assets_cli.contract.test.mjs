import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const validSignature = Buffer.from(
  [
    'untrusted comment: signature from tauri secret key',
    `${'A'.repeat(88)}==`,
    'trusted comment: timestamp:1775372442\tfile:Happier.app.tar.gz',
    `${'B'.repeat(88)}==`,
    '',
  ].join('\n'),
  'utf8',
).toString('base64');

async function writePlatformArtifact(root, platformKey, artifactName) {
  const dir = join(root, platformKey);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, artifactName), 'artifact', 'utf8');
  await writeFile(join(dir, `${artifactName}.sig`), `${validSignature}\n`, 'utf8');
}

async function listFilesRecursive(root) {
  const out = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

for (const environment of ['preview', 'dev', 'production']) {
  test(`pipeline CLI can prepare tauri publish assets for ${environment} in dry-run`, async () => {
    const out = execFileSync(
      process.execPath,
      [
        resolve(repoRoot, 'scripts', 'pipeline', 'run.mjs'),
        'tauri-prepare-assets',
        '--environment',
        environment,
        '--repo',
        'happier-dev/happier',
        '--ui-version',
        '1.2.3',
        '--dry-run',
        '--secrets-source',
        'env',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );

    assert.match(out, /scripts\/pipeline\/tauri\/prepare-publish-assets\.mjs/);
    assert.match(out, new RegExp(`\\[pipeline\\] tauri publish assets: env=${environment}`));
    if (environment === 'production') {
      assert.match(out, /create signed immutable desktop envelope in dist\/tauri\/publish\/ui-desktop-v/);
    }
  });
}

for (const environment of ['preview', 'dev']) {
  test(`manual ${environment} preparation filters updater assets and refuses contaminated destination reuse`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'happier-manual-assets-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const artifacts = join(root, 'artifacts');
    const publish = join(root, 'publish');
    await writePlatformArtifact(artifacts, 'windows-x86_64', 'custom.exe');
    await writePlatformArtifact(artifacts, 'darwin-aarch64', 'Happier.app.tar.gz');
    await writeFile(join(artifacts, 'latest.json'), 'stale-feed');
    const args = [resolve(repoRoot, 'scripts/pipeline/tauri/prepare-publish-assets.mjs'), '--environment', environment, '--ui-version', '1.2.3', '--repo', 'happier-dev/happier', '--artifacts-dir', artifacts, '--publish-dir', publish];
    const prepared = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(prepared.status, 0, prepared.stderr);
    const destination = join(publish, `ui-desktop-${environment}`);
    const files = await listFilesRecursive(destination);
    assert.ok(files.some((file) => file.endsWith('custom.exe')));
    assert.equal(files.some((file) => file.endsWith('.sig') || file.endsWith('latest.json') || file.endsWith('.app.tar.gz')), false);
    await writeFile(join(destination, 'latest.json'), 'historical-output');
    const repeated = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(repeated.status, 0, 'preparation must not republish a historical feed in an existing destination');
  });
}

test('production manual deployment assets preserve versioned installers and omit updater payloads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'happier-tauri-prepare-assets-'));
  try {
    const artifactsDir = join(root, 'updates');
    const publishDir = join(root, 'publish');
    const binDir = join(root, 'bin');
    const keyPath = join(root, 'release.key');
    await mkdir(binDir);
    await writeFile(keyPath, 'test release key\n');
    await writeFile(
      join(binDir, 'minisign'),
      '#!/bin/sh\nset -eu\nout=""\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-x" ]; then out="$2"; shift 2; continue; fi\n  shift\ndone\nIFS= read -r passphrase || :\nprintf "test signature\\n" > "$out"\n',
    );
    await chmod(join(binDir, 'minisign'), 0o755);
    await writePlatformArtifact(
      artifactsDir,
      'linux-x86_64',
      'happier-ui-desktop-linux-x86_64-v1.2.3.AppImage',
    );
    await writePlatformArtifact(
      artifactsDir,
      'windows-x86_64',
      'happier-ui-desktop-windows-x86_64-v1.2.3.exe',
    );
    await writePlatformArtifact(
      artifactsDir,
      'darwin-x86_64',
      'happier-ui-desktop-darwin-x86_64-v1.2.3.app.tar.gz',
    );
    await writePlatformArtifact(
      artifactsDir,
      'darwin-aarch64',
      'happier-ui-desktop-darwin-aarch64-v1.2.3.app.tar.gz',
    );

    execFileSync(
      process.execPath,
      [
        resolve(repoRoot, 'scripts', 'pipeline', 'tauri', 'prepare-publish-assets.mjs'),
        '--environment',
        'production',
        '--repo',
        'happier-dev/happier',
        '--ui-version',
        '1.2.3',
        '--artifacts-dir',
        artifactsDir,
        '--publish-dir',
        publishDir,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          MINISIGN_SECRET_KEY: keyPath,
          MINISIGN_PASSPHRASE: '',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );

    const versionedNames = (await listFilesRecursive(join(publishDir, 'ui-desktop-v'))).map((file) =>
      file.slice(join(publishDir, 'ui-desktop-v').length + 1),
    );

    assert.equal(versionedNames.includes('latest.json'), false);
    assert.ok(versionedNames.includes('happier-ui-desktop-linux-x86_64-v1.2.3.AppImage'));
    assert.equal(versionedNames.some((name) => name.endsWith('.sig') || name.endsWith('.app.tar.gz')), false);
    assert.ok(versionedNames.includes('happier-ui-desktop-windows-x86_64-v1.2.3.exe'));
    assert.ok(versionedNames.includes('checksums-happier-ui-desktop-v1.2.3.txt'));
    assert.ok(versionedNames.includes('checksums-happier-ui-desktop-v1.2.3.txt.minisig'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
