import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryNativeSourceRootV1Schema, type MemorySearchQueryV1 } from '@happier-dev/protocol';
import { openNativeMemoryIndex } from './nativeMemoryIndex';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup.length = 0; });
const query: MemorySearchQueryV1 = { v: 1, query: 'synthetic', scope: { type: 'global' }, mode: 'auto' };
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'happier-native-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const rootPath = join(dir, 'approved');
  await mkdir(rootPath);
  const root = MemoryNativeSourceRootV1Schema.parse({ id: 'root', enabled: true, agentId: 'claude', kind: 'native_memory', rootPath, configRootId: 'profile-a', project: 'fixture-project' });
  const index = openNativeMemoryIndex({ dbPath: join(dir, 'native.sqlite'), sourceMachineId: 'machine-a' });
  cleanup.push(() => index.close());
  return { dir, root, index };
}

describe('native memory collection with explicit source roots', () => {
  it('indexes opt-in Claude memory and only verified Codex/Hermes filenames with complete provenance', async () => {
    const { dir, root, index } = await fixture();
    await writeFile(join(root.rootPath, 'MEMORY.md'), 'synthetic Claude memory');
    await writeFile(join(root.rootPath, 'credentials.md'), 'synthetic secret excluded');
    const codexPath = join(dir, 'custom-codex-home');
    const hermesPath = join(dir, 'custom-hermes-memories');
    await mkdir(codexPath); await mkdir(hermesPath);
    await writeFile(join(codexPath, 'AGENTS.md'), 'synthetic Codex instructions');
    await writeFile(join(codexPath, 'auth.json'), 'synthetic secret excluded');
    await writeFile(join(codexPath, 'MEMORY.md'), 'synthetic unverified format');
    await writeFile(join(hermesPath, 'MEMORY.md'), 'synthetic note one\n§\nsynthetic note two');
    await writeFile(join(hermesPath, 'USER.md'), 'synthetic profile');
    await writeFile(join(hermesPath, 'other.md'), 'synthetic unverified format');
    const roots = [root,
      { ...root, id: 'codex', agentId: 'codex' as const, kind: 'instruction' as const, rootPath: codexPath, configRootId: 'profile-b' },
      { ...root, id: 'hermes', agentId: 'hermes' as const, rootPath: hermesPath, configRootId: 'profile-c' },
    ];
    await index.refresh([]);
    expect(await index.search(query, [], 800)).toEqual([]);
    await index.refresh(roots);
    const hits = await index.search(query, roots, 800);
    expect(hits).toHaveLength(4);
    expect(hits.map((h) => `${h.agentId}:${h.relativePath}`).sort()).toEqual(['claude:MEMORY.md', 'codex:AGENTS.md', 'hermes:MEMORY.md', 'hermes:USER.md']);
    expect(hits.every((h) => h.sourceMachineId === 'machine-a' && h.project === 'fixture-project' && h.contentVersion && h.sourceId && !('sessionId' in h))).toBe(true);
    const hermes = hits.find((h) => h.agentId === 'hermes' && h.relativePath === 'MEMORY.md')!;
    expect((await index.getDocument(hermes, roots))?.content).toContain('\n§\n');
    expect((await index.search({ ...query, source: { agentIds: ['codex'], kinds: ['instruction'] } }, roots, 800)).map((h) => h.configRootId)).toEqual(['profile-b']);
    expect(await index.search({ ...query, scope: { type: 'session', sessionId: 'real-session' } }, roots, 800)).toEqual([]);
    expect(await readFile(join(root.rootPath, 'MEMORY.md'), 'utf8')).toBe('synthetic Claude memory');
  });

  it('invalidates changed, moved, deleted, disabled and retargeted roots before serving stale content', async () => {
    const { dir, root, index } = await fixture();
    const file = join(root.rootPath, 'MEMORY.md');
    await writeFile(file, 'synthetic original');
    await index.refresh([root]);
    const [original] = await index.search(query, [root], 800);
    expect(original).toBeDefined();
    await writeFile(file, 'synthetic changed');
    expect(await index.getDocument(original!, [root])).toBeNull();
    expect(await index.search(query, [root], 800)).toEqual([]);
    await index.refresh([root]);
    const [changed] = await index.search(query, [root], 800);
    expect(changed?.sourceId).toBe(original?.sourceId);
    expect(changed?.contentVersion).not.toBe(original?.contentVersion);
    expect(await index.getDocument(changed!, [{ ...root, enabled: false }])).toBeNull();
    expect(await index.search(query, [{ ...root, rootPath: dir }], 800)).toEqual([]);
    await rename(file, join(root.rootPath, 'moved.md'));
    expect(await index.getDocument(changed!, [root])).toBeNull();
    await index.refresh([root]);
    expect((await index.search(query, [root], 800))[0]?.sourceId).not.toBe(changed?.sourceId);
    await rm(join(root.rootPath, 'moved.md'));
    await index.refresh([root]);
    expect(await index.search(query, [root], 800)).toEqual([]);
  });

  it('does not follow out-of-root symlinks or instruction imports and preserves valid roots on partial failure', async () => {
    const { dir, root, index } = await fixture();
    const outside = join(dir, 'outside'); await mkdir(outside);
    await writeFile(join(outside, 'private.md'), 'synthetic outside private');
    await symlink(outside, join(root.rootPath, 'escape'), 'dir');
    await symlink(join(outside, 'private.md'), join(root.rootPath, 'alias.md'));
    await writeFile(join(root.rootPath, 'CLAUDE.md'), 'synthetic allowed instruction @../outside/private.md');
    const roots = [{ ...root, kind: 'instruction' as const }, { ...root, id: 'missing', rootPath: join(dir, 'missing') }, { ...root, id: 'unsupported', agentId: 'codex' as const }];
    await index.refresh(roots);
    const hits = await index.search(query, roots, 800);
    expect(hits.map((h) => h.relativePath)).toEqual(['CLAUDE.md']);
    expect(index.getCoverage()).toEqual(expect.arrayContaining([
      { rootId: 'missing', status: 'unreadable', indexedCount: 0 },
      { rootId: 'unsupported', status: 'unsupported', indexedCount: 0 },
    ]));
    await rm(join(root.rootPath, 'CLAUDE.md'));
    await symlink(join(outside, 'private.md'), join(root.rootPath, 'CLAUDE.md'));
    expect(await index.getDocument(hits[0]!, roots)).toBeNull();
    await index.refresh(roots);
    expect(await index.search(query, roots, 800)).toEqual([]);
  });

  it('excludes opted-in credential stores, rejects unreadable originals and reports pending root changes', async () => {
    const { dir, root, index } = await fixture();
    const secrets = join(dir, 'credentials'); await mkdir(secrets);
    await writeFile(join(secrets, 'notes.md'), 'synthetic credential store');
    const secretRoot = { ...root, id: 'secret', rootPath: secrets };
    const file = join(root.rootPath, 'MEMORY.md');
    await writeFile(file, 'synthetic readable');
    await index.refresh([root, secretRoot]);
    const hits = await index.search(query, [root, secretRoot], 800);
    expect(hits.map((hit) => hit.configRootId)).toEqual(['profile-a']);
    expect(index.getCoverage([{ ...root, rootPath: dir }])).toEqual([{ rootId: 'root', status: 'pending', indexedCount: 0 }]);
    await chmod(file, 0);
    try {
      expect(await index.getDocument(hits[0]!, [root])).toBeNull();
      await index.refresh([root]);
      expect(await index.search(query, [root], 800)).toEqual([]);
      expect(index.getCoverage()).toEqual([{ rootId: 'root', status: 'unreadable', indexedCount: 0 }]);
    } finally { await chmod(file, 0o600); }
  });

  it('excludes canonical credential ancestors behind parent symlinks while allowing ordinary private-directory aliases', async () => {
    const { dir, root, index } = await fixture();
    const excludedParent = join(dir, '.ssh');
    const allowedParent = join(dir, 'private');
    await mkdir(join(excludedParent, 'notes'), { recursive: true });
    await mkdir(join(allowedParent, 'notes'), { recursive: true });
    await writeFile(join(excludedParent, 'notes', 'MEMORY.md'), 'synthetic excluded canonical ancestor');
    await writeFile(join(allowedParent, 'notes', 'MEMORY.md'), 'synthetic allowed private directory');
    await symlink(excludedParent, join(dir, 'alias'), 'dir');
    await symlink(allowedParent, join(dir, 'ordinary-alias'), 'dir');
    const roots = [
      { ...root, id: 'excluded-directory', rootPath: join(dir, 'alias', 'notes') },
      { ...root, id: 'excluded-file', rootPath: join(dir, 'alias', 'notes', 'MEMORY.md') },
      { ...root, id: 'allowed-directory', rootPath: join(dir, 'ordinary-alias', 'notes') },
    ];
    await index.refresh(roots);
    const hits = await index.search(query, roots, 800);
    expect(hits.map((hit) => hit.summary)).toEqual(['synthetic allowed private directory']);
    expect(index.getCoverage(roots)).toEqual([
      { rootId: 'excluded-directory', status: 'unreadable', indexedCount: 0 },
      { rootId: 'excluded-file', status: 'unreadable', indexedCount: 0 },
      { rootId: 'allowed-directory', status: 'ready', indexedCount: 1 },
    ]);
    expect((await index.getDocument(hits[0]!, roots))?.content).toBe('synthetic allowed private directory');
  });

  it('keeps unchanged versions across reopen, filters machine ownership and cancels without publishing partial refresh', async () => {
    const { dir, root, index } = await fixture();
    await writeFile(join(root.rootPath, 'MEMORY.md'), 'synthetic durable');
    await index.refresh([root]);
    const [hit] = await index.search(query, [root], 800);
    expect(hit).toBeDefined();
    const aborted = new AbortController(); aborted.abort();
    await expect(index.refresh([], aborted.signal)).rejects.toThrow();
    expect(await index.search(query, [root], 800)).toEqual([hit]);
    const reopened = openNativeMemoryIndex({ dbPath: join(dir, 'native.sqlite'), sourceMachineId: 'machine-a' });
    cleanup.push(() => reopened.close());
    await reopened.refresh([root]);
    expect(await reopened.search(query, [root], 800)).toEqual([hit]);
    const foreign = openNativeMemoryIndex({ dbPath: join(dir, 'native.sqlite'), sourceMachineId: 'machine-b' });
    cleanup.push(() => foreign.close());
    expect(await foreign.search(query, [root], 800)).toEqual([]);
    expect(await foreign.getDocument(hit!, [root])).toBeNull();
    await reopened.refresh([]);
    expect(await reopened.getDocument(hit!, [root])).toBeNull();
  });
});
