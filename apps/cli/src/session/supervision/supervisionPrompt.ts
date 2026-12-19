import { randomUUID } from 'node:crypto';

// Pending preserves localId across restarts. The marker can require an in-memory grant, never confer one.
const prefix = 'supervision:';

export function createSupervisionPromptId(): string { return prefix + randomUUID(); }
export function isSupervisionPromptId(id: string): boolean { return id.startsWith(prefix); }
