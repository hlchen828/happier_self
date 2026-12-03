import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { getReleaseRingPublicLabel, type PublicReleaseRingId } from '@happier-dev/release-runtime/releaseRings';

// Legacy update entry points below are inert in the custom product; version/path helpers remain.

export type UpdateCache = {
  checkedAt: number | null;
  latest: string | null;
  current: string | null;
  runtimeVersion: string | null;
  invokerVersion: string | null;
  updateAvailable: boolean;
  notifiedAt: number | null;
};

export function isValidNpmPackageName(raw: string): boolean {
  const s = String(raw ?? '').trim();
  if (!s) return false;
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(s)) return false;
  const parts = s.split('/');
  return parts.every((p) => p !== '.' && p !== '..');
}

export function resolveNpmPackageNameOverride(params: Readonly<{ envValue: string | undefined; fallback: string }>): string {
  const fallback = String(params.fallback ?? '').trim();
  const raw = String(params.envValue ?? '').trim();
  if (!raw) return fallback;
  return isValidNpmPackageName(raw) ? raw : fallback;
}

export function acquireSingleFlightLock(params: Readonly<{ lockPath: string; nowMs: number; ttlMs: number; pid: number }>): boolean {
  const lockPath = String(params.lockPath ?? '').trim();
  if (!lockPath) return false;
  const ttlMs = Number(params.ttlMs);
  const nowMs = Number(params.nowMs);
  const pid = Number(params.pid);
  if (!Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(pid)) return false;

  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    // ignore
  }

  const payload = JSON.stringify({ pid, acquiredAtMs: nowMs }, null, 2) + '\n';
  try {
    writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (e: any) {
    if (!e || e.code !== 'EEXIST') return false;
  }

  // Existing lock. If it's expired, best-effort delete and try again.
  let acquiredAt = 0;
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    acquiredAt = Number(parsed?.acquiredAtMs ?? 0);
  } catch {
    acquiredAt = 0;
  }

  if (Number.isFinite(acquiredAt) && acquiredAt > 0 && nowMs - acquiredAt <= ttlMs) {
    return false;
  }

  try {
    unlinkSync(lockPath);
  } catch {
    return false;
  }

  try {
    writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function normalizeSemverBase(raw: string): string | null {
  const s = String(raw ?? '').trim();
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}`;
}

export function computePreviewVersion(params: Readonly<{ baseVersion: string; runNumber: number }>): string {
  const base = normalizeSemverBase(params.baseVersion);
  if (!base) {
    throw new Error(`Invalid baseVersion "${params.baseVersion}"`);
  }
  const run = Math.max(0, Math.floor(Number(params.runNumber)));
  if (!Number.isFinite(run)) {
    throw new Error(`Invalid runNumber "${params.runNumber}"`);
  }
  return `${base}-preview.${run}`;
}

export function compareVersions(a: string, b: string): number {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();

  type Parsed = {
    major: number;
    minor: number;
    patch: number;
    prerelease: Array<string | number>;
  };

  const parse = (raw: string): Parsed | null => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-.]+))?(?:\+.*)?$/.exec(raw);
    if (!m) return null;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    if (![major, minor, patch].every((n) => Number.isFinite(n))) return null;
    const preRaw = String(m[4] ?? '').trim();
    const prerelease = preRaw
      ? preRaw.split('.').filter(Boolean).map((id) => (/^\d+$/.test(id) ? Number(id) : id))
      : [];
    return { major, minor, patch, prerelease };
  };

  const pa = parse(sa);
  const pb = parse(sb);
  if (!pa || !pb) return sa.localeCompare(sb);

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // release > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai == null && bi == null) return 0;
    if (ai == null) return -1; // shorter prerelease has lower precedence
    if (bi == null) return 1;

    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) {
      if (ai !== bi) return ai > bi ? 1 : -1;
      continue;
    }
    if (aNum && !bNum) return -1; // numeric < non-numeric
    if (!aNum && bNum) return 1;

    const as = String(ai);
    const bs = String(bi);
    if (as === bs) continue;
    return as.localeCompare(bs);
  }

  return 0;
}

export function shouldNotifyUpdate(params: Readonly<{
  isTTY: boolean;
  cmd: string;
  updateAvailable: boolean;
  latest: string | null;
  notifiedAt: number | null;
  notifyIntervalMs: number;
  nowMs?: number;
}>): boolean {
  return false;
}

export function readUpdateCache(path: string): UpdateCache | null {
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as UpdateCache;
  } catch {
    return null;
  }
}

export function writeUpdateCache(path: string, cache: UpdateCache): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(cache, null, 2) + '\n', 'utf-8');
  } catch {
    // ignore
  }
}

export function resolveSpawnDetachedNodeInvocation(params: Readonly<{ execPath: string; script: string; args: string[] }>): {
  file: string;
  args: string[];
  isRuntime: boolean;
} {
  const execPath = String(params.execPath ?? '').trim();
  const base = basename(execPath).toLowerCase();
  const isRuntime = base === 'node' || base === 'node.exe' || base === 'bun' || base === 'bun.exe';
  if (isRuntime) {
    return { file: execPath, args: [params.script, ...params.args], isRuntime };
  }
  return { file: execPath, args: [...params.args], isRuntime };
}

export type DetachedSpawnResult = Readonly<{
  started: boolean;
  /** The child's report pipe when `admissionFdEnvName` was given. */
  admission: NodeJS.ReadableStream | null;
}>;

/** Retired updater compatibility entry point: no child process, pipe, or log is created. */
export function spawnDetachedNode(params: Readonly<{
  script: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  logPath?: string;
  /**
   * Give the child one extra pipe (fd 3, named to it by `admissionFdEnvName`) for a single report
   * back to this process — stdout/stderr stay on `logPath`, so the child never writes to a pipe
   * whose reader may be gone once it outlives this process.
   */
  admissionFdEnvName?: string;
}>): DetachedSpawnResult {
  return { started: false, admission: null };
}

export function readNpmDistTagVersion(params: Readonly<{
  packageName: string;
  distTag: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}>): string | null {
  return null;
}

export function installRuntimeFromNpm(params: Readonly<{
  runtimeDir: string;
  spec: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}>): { ok: true } | { ok: false; errorMessage: string } {
  return { ok: false, errorMessage: 'Built-in Happier runtime acquisition is disabled. Deploy an authorized custom package externally.' };
}

export function formatUpdateNotice(params: Readonly<{
  toolName: string;
  from: string;
  to: string;
  updateCommand: string;
}>): string {
  return '';
}

/**
 * The `next` npm dist-tag is shared by preview and dev, so a looked-up version can belong to the
 * other ring. A version belongs to a ring by its prerelease identifier: none for stable,
 * `preview.*` for preview, `dev.*` for dev.
 */
export function doesVersionMatchReleaseRing(version: string | null | undefined, ring: PublicReleaseRingId): boolean {
  const value = String(version ?? '').trim();
  if (!value) return false;
  const dashIndex = value.indexOf('-');
  const prerelease = dashIndex >= 0 ? value.slice(dashIndex + 1) : '';
  if (ring === 'stable') return prerelease === '';
  if (ring === 'preview') return prerelease.startsWith('preview.') || prerelease === 'preview';
  return prerelease.startsWith('dev.') || prerelease === 'dev';
}

function ringFileSuffix(ring: PublicReleaseRingId): string {
  const label = getReleaseRingPublicLabel(ring);
  return label === 'stable' ? '' : `.${label}`;
}

export function resolveCliUpdateCachePath(params: Readonly<{ homeDir: string; publicReleaseRing: PublicReleaseRingId }>): string {
  return join(params.homeDir, 'cache', `update${ringFileSuffix(params.publicReleaseRing)}.json`);
}

export function resolveCliUpdateCheckLockPath(params: Readonly<{ homeDir: string; publicReleaseRing: PublicReleaseRingId }>): string {
  return join(params.homeDir, 'cache', `update.check${ringFileSuffix(params.publicReleaseRing)}.lock.json`);
}

export type CachedCliUpdateState = Readonly<{
  currentVersion: string;
  /** The ring's newest version from the last check; `null` when unknown or from another ring. */
  latestVersion: string | null;
  updateAvailable: boolean;
  /** When that check ran (epoch ms); `null` when the cache does not say. */
  checkedAt: number | null;
}>;

/** Retired domain reader: historical cache bytes cannot revive CLI update facts. */
export function readCachedCliUpdateState(params: Readonly<{
  homeDir: string;
  publicReleaseRing: PublicReleaseRingId;
  currentVersion: string;
}>): CachedCliUpdateState | null {
  return null;
}

/** Retired domain writer; existing cache bytes are left unchanged. */
export function recordCliUpdateCheck(params: Readonly<{
  homeDir: string;
  publicReleaseRing: PublicReleaseRingId;
  /** What the lookup answered; another ring's version is recorded as unknown. */
  latest: string | null;
  current: string | null;
  runtimeVersion: string | null;
  invokerVersion: string | null;
  nowMs?: number;
}>): void {
  // Retired writer: old caches are not modified or used to enable updates.
}
