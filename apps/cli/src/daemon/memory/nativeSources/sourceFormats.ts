import type { MemoryNativeSourceRootV1 } from '@happier-dev/protocol';

// Collection inventories configured roots, not the Agent's effective instruction
// precedence. Imports are searchable text and are never followed. Evidence basis:
// Claude https://code.claude.com/docs/en/memory (2026-11-29)
// Codex https://developers.openai.com/codex/guides/agents-md (2026-11-29)
// Hermes NousResearch/hermes-agent@88d7275f7850cd40469c55ba509cc4df2a8e16d1,
// tools/memory_tool.py + memory_tool_store.py: memories/{MEMORY,USER}.md,
// UTF-8 text with entries separated by "\n§\n". Preserve original text.
export type NativeSourceFormat = Readonly<{
  supported: (kind: MemoryNativeSourceRootV1['kind']) => boolean;
  accepts: (relativePath: string, kind: MemoryNativeSourceRootV1['kind'], rootName: string) => boolean;
  descend: (relativePath: string, kind: MemoryNativeSourceRootV1['kind']) => boolean;
}>;

export const NATIVE_SOURCE_FORMATS: Readonly<Record<MemoryNativeSourceRootV1['agentId'], NativeSourceFormat>> = {
  claude: {
    supported: () => true,
    accepts: (path, kind, rootName) => kind === 'native_memory'
      ? path.endsWith('.md')
      : /(^|\/)(CLAUDE(?:\.local)?\.md|AGENTS\.md)$/.test(path)
        || ((rootName === 'rules' || /(^|\/)\.claude\/rules\//.test(path)) && path.endsWith('.md')),
    descend: () => true,
  },
  codex: {
    // AGENTS is instructions, not a claimed Codex auto-memory format.
    supported: (kind) => kind === 'instruction',
    accepts: (path) => /(^|\/)AGENTS(?:\.override)?\.md$/.test(path),
    descend: () => true,
  },
  hermes: {
    supported: (kind) => kind === 'native_memory',
    accepts: (path) => /^(memories\/)?(MEMORY|USER)\.md$/.test(path),
    descend: (path) => path === 'memories',
  },
};

// Never read known credential/secret stores, even inside an opted-in root.
// A document can contain sensitive prose; consent to its root still applies.
export function isExcludedNativeSourcePath(path: string): boolean {
  return path.split('/').some((part) =>
    /^(?:\.git|node_modules|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.env(?:\..*)?|credentials?(?:[._-].*)?|secrets?(?:[._-].*)?|tokens?(?:[._-].*)?|auth(?:[._-].*)?|private[._-]keys?(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(part));
}
