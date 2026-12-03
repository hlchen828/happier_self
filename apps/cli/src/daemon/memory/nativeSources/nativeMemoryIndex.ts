import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import {
  MemoryNativeSourceV1Schema,
  type MemoryNativeCoverageV1,
  type MemoryNativeDocumentV1,
  type MemoryNativeSearchHitV1,
  type MemoryNativeSourceRefV1,
  type MemoryNativeSourceRootV1,
  type MemoryNativeSourceV1,
  type MemorySearchQueryV1,
} from '@happier-dev/protocol';
import { openSqliteDatabaseSync } from '@/utils/sqlite/sqliteSync';
import { expandHomeDirPath } from '@/utils/path/expandHomeDirPath';
import { isExcludedNativeSourcePath, NATIVE_SOURCE_FORMATS } from './sourceFormats';

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
function rootSignature(root: MemoryNativeSourceRootV1): string {
  return hash(JSON.stringify([root.id, root.agentId, root.kind, root.rootPath, root.configRootId, root.project]));
}
function isWithin(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
}
function enabledRoots(roots: readonly MemoryNativeSourceRootV1[]): MemoryNativeSourceRootV1[] {
  // Duplicate ids cannot ambiguously confer consent on an old reference.
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(root.id, (counts.get(root.id) ?? 0) + 1);
  return roots.filter((root) => root.enabled && counts.get(root.id) === 1);
}

type StoredSource = Readonly<{
  source: MemoryNativeSourceV1;
  rootId: string;
  signature: string;
  canonicalRoot: string;
  fileRoot: boolean;
  content: string;
}>;
function parseStored(raw: unknown): StoredSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.document !== 'string') return null;
  try {
    const value: unknown = JSON.parse(row.document);
    if (!value || typeof value !== 'object') return null;
    const candidate = value as Record<string, unknown>;
    const source = MemoryNativeSourceV1Schema.safeParse(candidate.source);
    if (!source.success || typeof candidate.rootId !== 'string' || typeof candidate.signature !== 'string'
      || typeof candidate.canonicalRoot !== 'string' || typeof candidate.fileRoot !== 'boolean' || typeof candidate.content !== 'string') return null;
    return { source: source.data, rootId: candidate.rootId, signature: candidate.signature, canonicalRoot: candidate.canonicalRoot, fileRoot: candidate.fileRoot, content: candidate.content };
  } catch { return null; }
}

async function resolveRoot(root: MemoryNativeSourceRootV1): Promise<{ canonicalRoot: string; fileRoot: boolean }> {
  const path = expandHomeDirPath(root.rootPath);
  if (!isAbsolute(path)) throw new Error('Native memory root must be absolute');
  if (isExcludedNativeSourcePath(path.split(sep).join('/'))) throw new Error('Excluded native memory root');
  const info = await lstat(path);
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error('Invalid native memory root');
  const canonicalRoot = await realpath(path);
  // A permitted lexical path may have a parent alias into a credential store.
  // Apply the same exclusions to the resolved root and every resolved ancestor.
  if (isExcludedNativeSourcePath(canonicalRoot.split(sep).join('/'))) throw new Error('Excluded native memory root');
  return { canonicalRoot, fileRoot: info.isFile() };
}

async function readSource(root: MemoryNativeSourceRootV1, canonicalRoot: string, fileRoot: boolean, relativePath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (isExcludedNativeSourcePath(relativePath) || !NATIVE_SOURCE_FORMATS[root.agentId].accepts(relativePath, root.kind, basename(canonicalRoot))) return null;
  const currentRoot = await resolveRoot(root);
  if (currentRoot.canonicalRoot !== canonicalRoot || currentRoot.fileRoot !== fileRoot) return null;
  const path = fileRoot ? canonicalRoot : resolve(canonicalRoot, ...relativePath.split('/'));
  if (!isWithin(canonicalRoot, path)) return null;
  // Reject every symlink component. This also rejects links to another opted-in
  // root: one root's consent does not silently expand another root's references.
  if (!fileRoot) {
    let component = canonicalRoot;
    for (const part of relativePath.split('/')) {
      component = resolve(component, part);
      if ((await lstat(component)).isSymbolicLink()) return null;
    }
  }
  if ((await realpath(path)) !== path) return null;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || (before.mode & 0o444) === 0) return null;
    const current = await lstat(path);
    if (current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino || await realpath(path) !== path) return null;
    signal?.throwIfAborted();
    const bytes = await handle.readFile({ signal });
    signal?.throwIfAborted();
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || await realpath(path) !== path) return null;
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { content, contentVersion: hash(bytes), updatedAtMs: Math.max(0, Math.trunc(after.mtimeMs)) };
  } finally { await handle.close(); }
}

export function openNativeMemoryIndex(params: Readonly<{ dbPath: string; sourceMachineId: string }>) {
  if (!params.sourceMachineId.trim()) throw new Error('Native memory requires a trusted machine id');
  const db = openSqliteDatabaseSync(params.dbPath);
  // Separate reconstructible table in the canonical local memory domain. It
  // cannot be mistaken for the released session-only light/deep index tables.
  db.exec(`CREATE TABLE IF NOT EXISTS native_sources_v1 (
    source_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, document TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS native_sources_machine_v1 ON native_sources_v1(machine_id);`);
  let coverage: readonly MemoryNativeCoverageV1[] = [];
  let coverageSignatures = new Map<string, string>();
  let closed = false;
  const rows = (): StoredSource[] => db.prepare('SELECT document FROM native_sources_v1 WHERE machine_id = ?')
    .all(params.sourceMachineId).map(parseStored).filter((row): row is StoredSource => row !== null && row.source.sourceMachineId === params.sourceMachineId);

  const currentDocument = async (stored: StoredSource, roots: readonly MemoryNativeSourceRootV1[], signal?: AbortSignal): Promise<MemoryNativeDocumentV1 | null> => {
    const root = enabledRoots(roots).find((candidate) => candidate.id === stored.rootId && rootSignature(candidate) === stored.signature);
    if (!root || !NATIVE_SOURCE_FORMATS[root.agentId].supported(root.kind)) return null;
    try {
      const current = await readSource(root, stored.canonicalRoot, stored.fileRoot, stored.source.relativePath, signal);
      if (!current || current.contentVersion !== stored.source.contentVersion) return null;
      return { source: stored.source, content: current.content };
    } catch {
      signal?.throwIfAborted();
      // An unavailable/replaced source is not readable authority for an old hit.
      return null;
    }
  };

  return {
    async refresh(roots: readonly MemoryNativeSourceRootV1[], signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      if (closed) return;
      const documents: StoredSource[] = [];
      const nextCoverage: MemoryNativeCoverageV1[] = [];
      for (const root of enabledRoots(roots)) {
        signal?.throwIfAborted();
        const format = NATIVE_SOURCE_FORMATS[root.agentId];
        const state: MemoryNativeCoverageV1 = { rootId: root.id, status: 'ready', indexedCount: 0 };
        nextCoverage.push(state);
        if (!format.supported(root.kind)) { state.status = 'unsupported'; continue; }
        try {
          const { canonicalRoot, fileRoot } = await resolveRoot(root);
          const collectFile = async (path: string): Promise<void> => {
            signal?.throwIfAborted();
            try {
              const file = await readSource(root, canonicalRoot, fileRoot, path, signal);
              if (!file) { state.status = 'unreadable'; return; }
              const source: MemoryNativeSourceV1 = {
                sourceId: hash(JSON.stringify([params.sourceMachineId, root.id, path])),
                sourceMachineId: params.sourceMachineId,
                agentId: root.agentId,
                configRootId: root.configRootId,
                project: root.project,
                kind: root.kind,
                relativePath: path,
                contentVersion: file.contentVersion,
                updatedAtMs: file.updatedAtMs,
              };
              documents.push({ source, rootId: root.id, signature: rootSignature(root), canonicalRoot, fileRoot, content: file.content });
              state.indexedCount += 1;
            } catch { signal?.throwIfAborted(); state.status = 'unreadable'; }
          };
          const walk = async (path: string): Promise<void> => {
            signal?.throwIfAborted();
            const directory = resolve(canonicalRoot, ...path.split('/'));
            if (!isWithin(canonicalRoot, directory) || await realpath(directory) !== directory || (await lstat(directory)).isSymbolicLink()) { state.status = 'unreadable'; return; }
            const entries = await readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
              const child = path ? `${path}/${entry.name}` : entry.name;
              if (isExcludedNativeSourcePath(child)) continue;
              if (entry.isSymbolicLink()) { state.status = 'unreadable'; continue; }
              if (entry.isDirectory() && format.descend(child, root.kind)) {
                try { await walk(child); } catch { signal?.throwIfAborted(); state.status = 'unreadable'; }
              } else if (entry.isFile() && format.accepts(child, root.kind, basename(canonicalRoot))) await collectFile(child);
            }
          };
          if (fileRoot) {
            const name = basename(canonicalRoot);
            if (format.accepts(name, root.kind, name) && !isExcludedNativeSourcePath(name)) await collectFile(name);
            else state.status = 'unsupported';
          } else await walk('');
        } catch { signal?.throwIfAborted(); state.status = 'unreadable'; }
      }
      for (const root of roots) {
        if (root.enabled && roots.filter((candidate) => candidate.id === root.id).length > 1 && !nextCoverage.some((item) => item.rootId === root.id)) {
          nextCoverage.push({ rootId: root.id, status: 'invalid', indexedCount: 0 });
        }
      }
      signal?.throwIfAborted();
      if (closed) return;
      const previous = new Map(rows().map((row) => [row.source.sourceId, row]));
      const currentIds = new Set(documents.map((row) => row.source.sourceId));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of documents) {
          const document = JSON.stringify(row);
          if (JSON.stringify(previous.get(row.source.sourceId)) === document) continue;
          db.prepare('INSERT OR REPLACE INTO native_sources_v1(source_id, machine_id, document) VALUES (?, ?, ?)')
            .run(row.source.sourceId, params.sourceMachineId, document);
        }
        for (const sourceId of previous.keys()) {
          if (!currentIds.has(sourceId)) db.prepare('DELETE FROM native_sources_v1 WHERE source_id = ? AND machine_id = ?').run(sourceId, params.sourceMachineId);
        }
        db.exec('COMMIT');
        coverage = nextCoverage;
        coverageSignatures = new Map(enabledRoots(roots).map((root) => [root.id, rootSignature(root)]));
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async search(query: MemorySearchQueryV1, roots: readonly MemoryNativeSourceRootV1[], previewChars: number, signal?: AbortSignal): Promise<MemoryNativeSearchHitV1[]> {
      signal?.throwIfAborted();
      if (closed || query.scope.type !== 'global' || (query.source?.kinds && !query.source.kinds.some((kind) => kind !== 'conversation'))) return [];
      const terms = query.query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
      if (!terms.length) return [];
      const hits: MemoryNativeSearchHitV1[] = [];
      for (const row of rows()) {
        signal?.throwIfAborted();
        const source = row.source;
        const filter = query.source;
        if (filter?.kinds && !filter.kinds.includes(source.kind)) continue;
        if (filter?.agentIds && !filter.agentIds.includes(source.agentId)) continue;
        if (filter?.configRootIds && !filter.configRootIds.includes(source.configRootId)) continue;
        if (filter?.projects && (!source.project || !filter.projects.includes(source.project))) continue;
        const text = row.content.toLocaleLowerCase();
        if (!terms.every((term) => text.includes(term))) continue;
        const current = await currentDocument(row, roots, signal);
        if (!current) continue;
        // Native lexical matches form their own facet; never blend this score
        // into the heterogeneous session/embedding rank.
        hits.push({ ...source, summary: current.content.slice(0, previewChars), score: 1 });
      }
      signal?.throwIfAborted();
      return hits.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.sourceId.localeCompare(b.sourceId)).slice(0, query.maxResults ?? 20);
    },
    async getDocument(ref: MemoryNativeSourceRefV1, roots: readonly MemoryNativeSourceRootV1[], signal?: AbortSignal): Promise<MemoryNativeDocumentV1 | null> {
      signal?.throwIfAborted();
      if (closed) return null;
      const row = parseStored(db.prepare('SELECT document FROM native_sources_v1 WHERE source_id = ? AND machine_id = ?').get(ref.sourceId, params.sourceMachineId));
      if (!row || row.source.sourceMachineId !== params.sourceMachineId || row.source.contentVersion !== ref.contentVersion) return null;
      return currentDocument(row, roots, signal);
    },
    getCoverage(roots?: readonly MemoryNativeSourceRootV1[]): readonly MemoryNativeCoverageV1[] {
      if (!roots) return coverage;
      return roots.filter((root, index) => root.enabled && roots.findIndex((candidate) => candidate.id === root.id) === index).map<MemoryNativeCoverageV1>((root) => {
        if (roots.filter((candidate) => candidate.id === root.id).length > 1) return { rootId: root.id, status: 'invalid', indexedCount: 0 };
        if (coverageSignatures.get(root.id) !== rootSignature(root)) return { rootId: root.id, status: 'pending', indexedCount: 0 };
        return coverage.find((item) => item.rootId === root.id) ?? { rootId: root.id, status: 'pending', indexedCount: 0 };
      });
    },
    close(): void { if (!closed) { closed = true; db.close(); } },
  };
}

export type NativeMemoryIndex = ReturnType<typeof openNativeMemoryIndex>;
