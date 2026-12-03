import type { SqliteDatabaseSync } from '@/utils/sqlite/sqliteSync';

/** Only the relay's top-level Session.machineId is provenance; metadata is caller-authored. */
export function readTrustedSessionMachineId(session: unknown): string | null {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
  const id = (session as Record<string, unknown>).machineId;
  return typeof id === 'string' && id.trim().length > 0 ? id : null;
}

export function isLocalMemorySession(session: unknown, machineId: string): boolean {
  return machineId.length > 0 && readTrustedSessionMachineId(session) === machineId;
}

export function ensureSessionSourceSchema(db: SqliteDatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_session_sources (
      sessionId TEXT PRIMARY KEY,
      sourceMachineId TEXT
    );
  `);
}

export type SessionSourceDbHandle = Readonly<{
  reconcileSessionSource: (sessionId: string, sourceMachineId: string | null) => void;
  getUnverifiedSessionCount: () => number;
}>;

export function createSessionSourceDb(db: SqliteDatabaseSync, contentTable: 'summary_shards' | 'message_chunks'): SessionSourceDbHandle {
  const upsert = db.prepare(`
    INSERT INTO memory_session_sources (sessionId, sourceMachineId) VALUES (?, ?)
    ON CONFLICT(sessionId) DO UPDATE SET sourceMachineId = excluded.sourceMachineId;
  `);
  const count = db.prepare(`
    SELECT COUNT(DISTINCT content.sessionId) AS n FROM ${contentTable} content
    LEFT JOIN memory_session_sources source ON source.sessionId = content.sessionId
    WHERE source.sourceMachineId IS NULL;
  `);
  return {
    reconcileSessionSource: (sessionId, sourceMachineId) => { upsert.run(sessionId, sourceMachineId); },
    getUnverifiedSessionCount: () => {
      const row = count.get() as { n: number };
      return row.n;
    },
  };
}
