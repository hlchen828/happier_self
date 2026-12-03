import { z } from 'zod';
import { lazySchema } from '../lazySchema.js';

export const MemorySourceKindSchema = lazySchema(() => z.enum(['conversation', 'native_memory', 'instruction']));
export const MemoryNativeAgentIdSchema = lazySchema(() => z.enum(['claude', 'codex', 'hermes']));
export const MemorySourceFilterV1Schema = lazySchema(() => z.object({
  kinds: z.array(MemorySourceKindSchema).optional(),
  agentIds: z.array(MemoryNativeAgentIdSchema).optional(),
  configRootIds: z.array(z.string().min(1)).optional(),
  projects: z.array(z.string().min(1)).optional(),
}));
export type MemorySourceFilterV1 = z.infer<typeof MemorySourceFilterV1Schema>;

// A configuration label is provenance, never an asserted AI account identity.
// Roots are explicit local administrator opt-ins; no home-directory discovery.
export const MemoryNativeSourceRootV1Schema = lazySchema(() => z.object({
  id: z.string().trim().min(1),
  enabled: z.boolean().default(false),
  agentId: MemoryNativeAgentIdSchema,
  kind: z.enum(['native_memory', 'instruction']),
  rootPath: z.string().trim().min(1),
  configRootId: z.string().trim().min(1),
  project: z.string().trim().min(1).nullable().default(null),
}));
export type MemoryNativeSourceRootV1 = z.infer<typeof MemoryNativeSourceRootV1Schema>;

export const MemoryNativeSourceV1Schema = lazySchema(() => z.object({
  sourceId: z.string().min(1),
  sourceMachineId: z.string().min(1),
  agentId: MemoryNativeAgentIdSchema,
  configRootId: z.string().min(1),
  project: z.string().nullable(),
  kind: z.enum(['native_memory', 'instruction']),
  relativePath: z.string().min(1),
  contentVersion: z.string().min(1),
  updatedAtMs: z.number().int().min(0),
}));
export type MemoryNativeSourceV1 = z.infer<typeof MemoryNativeSourceV1Schema>;

export const MemoryNativeSearchHitV1Schema = lazySchema(() => MemoryNativeSourceV1Schema.extend({
  summary: z.string(),
  score: z.number().min(0).max(1),
}));
export type MemoryNativeSearchHitV1 = z.infer<typeof MemoryNativeSearchHitV1Schema>;

export const MemoryNativeCoverageV1Schema = lazySchema(() => z.object({
  rootId: z.string().min(1),
  status: z.enum(['pending', 'ready', 'unreadable', 'unsupported', 'invalid']),
  indexedCount: z.number().int().min(0),
}));
export type MemoryNativeCoverageV1 = z.infer<typeof MemoryNativeCoverageV1Schema>;

export const MemoryNativeDocumentV1Schema = lazySchema(() => z.object({
  source: MemoryNativeSourceV1Schema,
  content: z.string(),
}));
export type MemoryNativeDocumentV1 = z.infer<typeof MemoryNativeDocumentV1Schema>;

// File references are opaque index identities, never caller-supplied paths.
export const MemoryNativeSourceRefV1Schema = lazySchema(() => z.object({
  v: z.literal(1).optional(),
  sourceId: z.string().min(1),
  contentVersion: z.string().min(1),
}).strict());
export type MemoryNativeSourceRefV1 = z.infer<typeof MemoryNativeSourceRefV1Schema>;
