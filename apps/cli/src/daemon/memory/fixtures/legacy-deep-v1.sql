-- Exact schema DDL from ce159342a5f2f9e8f6316dfa53a0649b79e79221:apps/cli/src/daemon/memory/deepIndex/deepIndexDb.ts; synthetic retained rows.
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
PRAGMA auto_vacuum=INCREMENTAL;

    CREATE TABLE IF NOT EXISTS message_chunks (
      chunkId INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL,
      seqFrom INTEGER NOT NULL,
      seqTo INTEGER NOT NULL,
      createdAtFromMs INTEGER NOT NULL,
      createdAtToMs INTEGER NOT NULL,
      text TEXT NOT NULL,
      UNIQUE (sessionId, seqFrom, seqTo)
    );


    CREATE INDEX IF NOT EXISTS message_chunks_by_session_seqTo ON message_chunks(sessionId, seqTo);


    CREATE TABLE IF NOT EXISTS chunk_terms (
      term TEXT NOT NULL,
      chunkId INTEGER NOT NULL,
      PRIMARY KEY (term, chunkId),
      FOREIGN KEY (chunkId) REFERENCES message_chunks(chunkId) ON DELETE CASCADE
    );


    CREATE INDEX IF NOT EXISTS chunk_terms_term_idx ON chunk_terms(term);


    CREATE TABLE IF NOT EXISTS chunk_embeddings (
      sessionId TEXT NOT NULL,
      seqFrom INTEGER NOT NULL,
      seqTo INTEGER NOT NULL,
      provider TEXT NOT NULL,
      modelId TEXT NOT NULL,
      dims INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      updatedAtMs INTEGER NOT NULL,
      PRIMARY KEY (sessionId, seqFrom, seqTo, provider, modelId)
    );


    CREATE INDEX IF NOT EXISTS chunk_embeddings_provider_model_idx ON chunk_embeddings(provider, modelId);

PRAGMA user_version=1;
INSERT INTO message_chunks VALUES (1, 'local', 1, 2, 1000, 1000, 'isolation sentinel local');
INSERT INTO chunk_terms VALUES ('sentinel', 1);
INSERT INTO message_chunks VALUES (2, 'foreign', 1, 2, 1000, 2000, 'isolation sentinel foreign');
INSERT INTO chunk_terms VALUES ('sentinel', 2);
INSERT INTO message_chunks VALUES (3, 'unknown', 1, 2, 1000, 3000, 'isolation sentinel unknown');
INSERT INTO chunk_terms VALUES ('sentinel', 3);
INSERT INTO message_chunks VALUES (4, 'deleted', 1, 2, 1000, 4000, 'isolation sentinel deleted');
INSERT INTO chunk_terms VALUES ('sentinel', 4);
