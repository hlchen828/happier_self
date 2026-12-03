-- Exact schema DDL from ce159342a5f2f9e8f6316dfa53a0649b79e79221:apps/cli/src/daemon/memory/summaryShardIndexDb.ts; synthetic retained rows.
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
PRAGMA auto_vacuum=INCREMENTAL;

    CREATE TABLE IF NOT EXISTS session_cursors (
      sessionId TEXT PRIMARY KEY,
      lastObservedSeq INTEGER NOT NULL DEFAULT 0,
      lastHintedSeq INTEGER NOT NULL DEFAULT 0,
      lastDeepIndexedSeq INTEGER NOT NULL DEFAULT 0,
      lastHintRunAtMs INTEGER NOT NULL DEFAULT 0,
      hintRunWindowStartMs INTEGER NOT NULL DEFAULT 0,
      hintRunWindowCount INTEGER NOT NULL DEFAULT 0,
      lastHintErrorAtMs INTEGER,
      lastDeepErrorAtMs INTEGER,
      consecutiveHintFailures INTEGER NOT NULL DEFAULT 0,
      consecutiveDeepFailures INTEGER NOT NULL DEFAULT 0,
      nextHintEligibleAtMs INTEGER NOT NULL DEFAULT 0,
      nextDeepEligibleAtMs INTEGER NOT NULL DEFAULT 0,
      updatedAtMs INTEGER NOT NULL DEFAULT 0
    );


    CREATE TABLE IF NOT EXISTS summary_shards (
      shardId INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL,
      seqFrom INTEGER NOT NULL,
      seqTo INTEGER NOT NULL,
      createdAtFromMs INTEGER NOT NULL,
      createdAtToMs INTEGER NOT NULL,
      summary TEXT NOT NULL,
      keywordsText TEXT NOT NULL,
      entitiesText TEXT NOT NULL,
      decisionsText TEXT NOT NULL,
      UNIQUE (sessionId, seqFrom, seqTo)
    );


    CREATE INDEX IF NOT EXISTS summary_shards_by_session_seqTo ON summary_shards(sessionId, seqTo);


    CREATE TABLE IF NOT EXISTS summary_terms (
      term TEXT NOT NULL,
      shardId INTEGER NOT NULL,
      PRIMARY KEY (term, shardId),
      FOREIGN KEY (shardId) REFERENCES summary_shards(shardId) ON DELETE CASCADE
    );


    CREATE INDEX IF NOT EXISTS summary_terms_term_idx ON summary_terms(term);


    CREATE TABLE IF NOT EXISTS memory_session_index_state (
      sessionId TEXT PRIMARY KEY,
      selectedByBackfillPolicy TEXT,
      coveragePolicyJson TEXT NOT NULL,
      status TEXT NOT NULL,
      queuedReason TEXT,
      lastQueuedAtMs INTEGER,
      lastStartedAtMs INTEGER,
      lastSuccessAtMs INTEGER,
      lastAttemptAtMs INTEGER,
      lastCompletedAtMs INTEGER,
      lastErrorAtMs INTEGER,
      lastErrorCode TEXT,
      lastErrorMessage TEXT,
      consecutiveFailures INTEGER NOT NULL DEFAULT 0,
      nextEligibleAtMs INTEGER NOT NULL DEFAULT 0,
      lastObservedSeq INTEGER NOT NULL DEFAULT 0,
      lastScannedSeq INTEGER NOT NULL DEFAULT 0,
      lastSemanticSeq INTEGER NOT NULL DEFAULT 0,
      lastHintedSeq INTEGER NOT NULL DEFAULT 0,
      lastDeepIndexedSeq INTEGER NOT NULL DEFAULT 0,
      rawRowsFetched INTEGER NOT NULL DEFAULT 0,
      semanticRowsFound INTEGER NOT NULL DEFAULT 0,
      semanticRowsIndexedLight INTEGER NOT NULL DEFAULT 0,
      semanticRowsIndexedDeep INTEGER NOT NULL DEFAULT 0,
      lightShardCount INTEGER NOT NULL DEFAULT 0,
      deepChunkCount INTEGER NOT NULL DEFAULT 0,
      skippedReason TEXT,
      updatedAtMs INTEGER NOT NULL DEFAULT 0
    );


    CREATE INDEX IF NOT EXISTS memory_session_index_state_status_idx
    ON memory_session_index_state(status, updatedAtMs);


    CREATE TABLE IF NOT EXISTS memory_worker_runs (
      runId TEXT PRIMARY KEY,
      startedAtMs INTEGER NOT NULL,
      finishedAtMs INTEGER,
      trigger TEXT NOT NULL,
      indexMode TEXT NOT NULL,
      sessionsConsidered INTEGER NOT NULL DEFAULT 0,
      sessionsProcessed INTEGER NOT NULL DEFAULT 0,
      sessionsIndexed INTEGER NOT NULL DEFAULT 0,
      sessionsSkipped INTEGER NOT NULL DEFAULT 0,
      sessionsFailed INTEGER NOT NULL DEFAULT 0,
      rawRowsFetched INTEGER NOT NULL DEFAULT 0,
      semanticRowsFound INTEGER NOT NULL DEFAULT 0,
      lightShardsCreated INTEGER NOT NULL DEFAULT 0,
      deepChunksCreated INTEGER NOT NULL DEFAULT 0,
      errorCode TEXT,
      errorMessage TEXT
    );


    CREATE TABLE IF NOT EXISTS memory_worker_run_skip_reasons (
      runId TEXT NOT NULL,
      reason TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (runId, reason),
      FOREIGN KEY (runId) REFERENCES memory_worker_runs(runId) ON DELETE CASCADE
    );

PRAGMA user_version=3;
INSERT INTO summary_shards VALUES (1, 'local', 1, 2, 1000, 1000, 'isolation sentinel local', '', '', '');
INSERT INTO summary_terms VALUES ('sentinel', 1);
INSERT INTO summary_shards VALUES (2, 'foreign', 1, 2, 1000, 2000, 'isolation sentinel foreign', '', '', '');
INSERT INTO summary_terms VALUES ('sentinel', 2);
INSERT INTO summary_shards VALUES (3, 'unknown', 1, 2, 1000, 3000, 'isolation sentinel unknown', '', '', '');
INSERT INTO summary_terms VALUES ('sentinel', 3);
INSERT INTO summary_shards VALUES (4, 'deleted', 1, 2, 1000, 4000, 'isolation sentinel deleted', '', '', '');
INSERT INTO summary_terms VALUES ('sentinel', 4);
