import type { MemoryBlockDraft } from "./capacity.js";
import type { DbDriver, SqlRow } from "./sqlite.js";
export interface Stage1OutputRow {
    rolloutKey: string;
    rawMemory: string;
    rolloutSummary: string;
    rolloutSlug: string;
    artifactId: string;
    artifactFilename: string;
    sourceUpdatedAt: string;
    checkpointRank: number;
    checkpointSourceEvent: string;
    generatedAt: string;
    lastUsage: string | null;
    usageCount: number;
    selectedForPhase2: boolean;
    status: "pending" | "selected" | "deleted";
}
/** One physical deletion staged by the commit transaction (A2). */
export interface PruneOutboxRow {
    generationId: string;
    rel: string;
    stagedAt: string;
}
/** One completed physical deletion (A2 ledger); (generationId, rel) is the
 *  idempotency key. Used for audit/status, never as a re-prunable candidate
 *  list (the files are already gone). */
export interface PruneLedgerRow {
    generationId: string;
    rel: string;
    deletedAt: string;
    bytes: number;
    archiveRel: string | null;
}
export interface AdHocNoteRow {
    id: string;
    filename: string;
    kind: "remember" | "forget" | "update";
    content: string;
    createdAt: string;
    applied: boolean;
    /** v12 provenance: session that wrote the note (null for legacy rows). */
    sessionId: string | null;
    /** v12 provenance: origin channel (e.g. host tool name, "adoption"). */
    origin: string | null;
    /** v12 revoke tombstone: revoked notes are never merged and are never
     *  re-adopted, but the row and its file are kept (B7). */
    revokedAt: string | null;
}
/** The ONE "still needs consolidation" predicate (R4V-P4): a note is pending
 *  work only while it is NEVER applied AND not tombstoned by a revoke. Every
 *  surface (status counts, search, the engine's actionable check) must agree;
 *  the core owns it so a caller-side copy cannot drift. Layered conditions
 *  (e.g. "needs a model channel") wrap this predicate, they never redefine it. */
export declare function isPendingNote(note: {
    applied: boolean;
    revokedAt?: string | null;
}): boolean;
/** One MEMORY.md Task Group block mirrored into the v12 block table. */
export interface MemoryBlockRow {
    blockId: string;
    /** Trimmed `# Task Group:` header line (the block's identity source). */
    taskGroup: string;
    firstSeenAt: string;
    lastReinforcedAt: string;
    lastExposedAt: string | null;
    pinned: boolean;
    importance: number;
    stale: boolean;
    contentHash: string;
    deletedAt: string | null;
}
/** One (block, rollout) provenance edge: the block cites
 *  rollout_summaries/<artifactFilename>. rolloutKey is the stage-1 key when the
 *  row still exists, otherwise the synthetic `~` + filename used so a rowless
 *  citation (the file is the only evidence) can still be recorded. */
export interface MemoryBlockSourceRow {
    blockId: string;
    rolloutKey: string;
    artifactFilename: string;
}
/** Result of one block-table rebuild. */
export interface MemoryBlocksSync {
    inserted: number;
    updated: number;
    reinforced: number;
    softDeleted: number;
    sources: number;
}
/** One line of the derived FTS index (B5). `grams` is the pre-tokenized column
 *  (word tokens + adjacent CJK bigrams); a blocked line carries grams only, its
 *  `text` must stay empty so promptware is not recoverable from the index. */
export interface MemoryFtsInsertRow {
    rel: string;
    line: number;
    text: string;
    blocked: boolean;
    grams: string;
}
/** One stored FTS index row as the query path reads it back. */
export interface MemoryFtsRow {
    rel: string;
    line: number;
    text: string;
    blocked: boolean;
}
export type ExtractionJobStatus = "pending" | "processing" | "blocked" | "completed" | "dead";
export interface ExtractionJobRow {
    jobId: string;
    idempotencyKey: string;
    host: string;
    provider: string;
    sessionId: string;
    sourceEvent: string;
    workdir: string;
    evidenceRef: string;
    contentHash: string;
    snapshotJson: string;
    attempts: number;
    nextAttemptAt: string;
    leaseUntil: string | null;
    claimToken: string | null;
    status: ExtractionJobStatus;
    lastError: string | null;
    createdAt: string;
    completedAt: string | null;
}
export declare class Index {
    readonly path: string;
    readonly driver: DbDriver;
    private constructor();
    static create(path: string): Promise<Index>;
    private inTxn;
    /** Run work inside a write transaction. BEGIN IMMEDIATE acquires the WAL
     *  write lock up front (a deferred BEGIN would only upgrade at the first
     *  write, widening the window where a slow writer stalls peers), and a busy
     *  writer is retried a few times: under process-scheduling pressure a lock
     *  holder can be suspended past SQLite's busy_timeout, and the retry absorbs
     *  that transient instead of failing the whole command. */
    withTransaction(work: () => void, options?: {
        busyTimeoutMs?: number;
    }): void;
    /** BEGIN IMMEDIATE + work + COMMIT, retrying the whole transaction while the
     *  database reports a busy writer (a busy COMMIT under WAL checkpoint
     *  contention is rolled back and re-run, so the work closure must be
     *  transaction-idempotent — every caller here only issues SQLite statements).
     *  Non-busy failures are never retried. */
    private execWithBusyRetry;
    stageUpsert(out: {
        rolloutKey: string;
        rawMemory: string;
        rolloutSummary: string;
        rolloutSlug: string;
        sourceUpdatedAt: string;
        sourceEvent?: string;
    }): boolean;
    /** Restore a validated backup row without resetting lifecycle/usage state.
     * Artifact identity is always re-derived from rolloutKey so a backup cannot
     * inject conflicting filenames or IDs.
     * @internal Test-only seeding helper: shipped code never calls stageRestore
     * (round-3 optimality O4 kept it because the db/capacity/consolidate/recovery
     * test suites seed restored rows through it; deleting it needs those suites
     * rewritten to raw INSERTs). Not part of the supported api.ts surface. */
    stageRestore(out: {
        rolloutKey: string;
        rawMemory: string;
        rolloutSummary: string;
        rolloutSlug: string;
        sourceUpdatedAt: string;
        checkpointRank: number;
        checkpointSourceEvent: string;
        generatedAt: string;
        lastUsage: string | null;
        usageCount: number;
        status: Stage1OutputRow["status"];
    }): void;
    stageList(): Stage1OutputRow[];
    /** Selection rules (mirrors codex phase-2 selection), read-only: only
     *  non-deleted rows inside the unused-days window qualify; ranking is
     *  usage_count first, then recency of last_usage (falling back to
     *  source_updated_at, codex memories.rs:468-475 — generated_at is not the
     *  recency authority: a backlogged upsert can carry an ancient
     *  source_updated_at under a fresh generated_at). Rows inside the window but
     *  beyond maxInputs are dropped from this batch (not deleted). */
    stageSelectRows(cfg: {
        maxUnusedDays: number;
        maxInputs: number;
    }): Stage1OutputRow[];
    /** Rows that fall outside the unused-days window (candidates for pruning).
     *  Recency falls back to source_updated_at (codex memories.rs:468-475). */
    stageOutsideWindow(maxUnusedDays: number): Stage1OutputRow[];
    /** The set of artifact filenames still referenced by stage1_outputs rows:
     *  the keep-set for the entry-side rollout-summary orphan sweep (codex
     *  storage.rs:80 prune_rollout_summaries semantics — files whose row is gone
     *  are orphans; rows still in the DB are never touched). */
    stageArtifactFilenames(): string[];
    stageMarkSelected(keys: string[]): void;
    stageMarkDeleted(keys: string[]): void;
    /** Codex-style retention cleanup: physically delete rows that were pruned
     *  AND never selected for Phase 2 (their artifacts and MEMORY.md support
     *  were removed by the pruning consolidation; the rows are dead weight).
     *  Rows that were once consolidated are kept. Batch-capped like codex's
     *  PRUNE_BATCH_SIZE so one cleanup never stalls the transaction. Rows are
     *  recycled stalest-first (COALESCE(last_usage, source_updated_at) ASC,
     *  source_updated_at ASC), matching codex's memories.rs ordering (memories
     *  alignment ⑯, memories.rs:403-424), so a bounded run always reclaims the
     *  least recently used rows first.
     *
     *  When maxUnusedDays is provided AND > 0, never-selected rows whose
     *  COALESCE(last_usage, source_updated_at) is older than now - maxUnusedDays
     *  days are also recycled (age-based retention). When it is omitted or <= 0
     *  only status='deleted' rows qualify — a 0 default must never wipe pending
     *  rows. Returns the recycled rows so callers can clean up their artifacts.
     *
     *  keepKeys (A3) is the reference keep-set: rollout keys cited by the
     *  handbook MEMORY.md survive regardless of their selected_for_phase2 flag
     *  or age. The flag cannot carry this protection by itself — re-extraction
     *  resets selected_for_phase2 to 0 (stageUpsert), so a cited row would
     *  otherwise become eligible on the very next window expiry. */
    stagePruneRetention(batch?: number, maxUnusedDays?: number, keepKeys?: readonly string[]): {
        rollout_key: string;
        artifact_filename: string | null;
    }[];
    /** Bulk artifact-filename -> rollout_key resolution for the A3 keep-set: the
     *  handbook cites rollout_summaries/<file>.md, while retention prunes by
     *  rollout_key. Unknown filenames (hand-written or already pruned rows) are
     *  skipped: they cannot protect a row that does not exist. */
    stageKeysForArtifactFilenames(filenames: readonly string[]): string[];
    stageSetUsage(key: string): void;
    stageGet(key: string): Stage1OutputRow | undefined;
    stageBySlug(slug: string): Stage1OutputRow | undefined;
    stageByArtifactFilename(filename: string): Stage1OutputRow | undefined;
    stagePurge(rolloutKey: string): Stage1OutputRow | undefined;
    /** Stage physical deletions INSIDE the commit transaction. Nothing is
     *  unlinked here: the outbox row is the durable intent, drained after COMMIT
     *  (or by the next run after a crash). INSERT OR IGNORE makes staging
     *  idempotent on (generation_id, rel). Returns the rels that were newly
     *  staged (a duplicate is already pending and needs no second drain). */
    pruneOutboxStage(generationId: string, rels: readonly string[], stagedAt?: string): string[];
    /** Every deletion still awaiting its post-commit unlink, oldest first. A
     *  non-empty result after a crash is what the next run drains. */
    pruneOutboxList(): PruneOutboxRow[];
    pruneOutboxCount(): number;
    pruneOutboxDelete(generationId: string, rel: string): void;
    /** Record one COMPLETED physical deletion. (generation_id, rel) is the
     *  idempotency key, so a drained outbox that is re-examined after a crash
     *  (file already gone) records at most one ledger row. Returns true only for
     *  the first record: callers count that as one actual deletion. */
    pruneLedgerRecord(entry: {
        generationId: string;
        rel: string;
        deletedAt?: string;
        bytes?: number;
        archiveRel?: string | null;
    }): boolean;
    pruneLedgerHas(generationId: string, rel: string): boolean;
    pruneLedgerCount(): number;
    /** Bound the ledger like the audit table (review P2-6): every physical
     *  deletion appends a row forever otherwise. Oldest rows are dropped beyond
     *  `maxRows`; a batch of 255 recent rows is kept as the steady-state slack so
     *  this never runs on every insert. */
    pruneLedgerPrune(maxRows?: number): number;
    pruneLedgerRecent(limit?: number): PruneLedgerRow[];
    noteAdd(n: {
        id: string;
        filename: string;
        kind: "remember" | "forget" | "update";
        content: string;
        createdAt: string;
        applied?: boolean;
        /** v12 provenance (B7): session/origin that wrote the note. */
        sessionId?: string | null;
        origin?: string | null;
    }): void;
    noteList(): AdHocNoteRow[];
    noteGet(id: string): AdHocNoteRow | undefined;
    /** Tombstone one note (B7). Only a NEVER-APPLIED note is revocable: an
     *  applied note has already been merged into the summary, so "revoking" it
     *  would silently rewrite committed memory — the caller must use the
     *  forget/purge path instead. The row and its file are never deleted; only
     *  revoked_at is set, and a second revoke is a no-op on the timestamp. */
    noteRevoke(id: string, revokedAt: string): "revoked" | "already_revoked" | "applied" | "not_found";
    /** Delete the given REVOKED note rows for quota-reclaim compaction (B7
     *  follow-up). Two guards keep the compaction from ever touching live input:
     *  a row must still be `applied = 0` and its tombstone must still be strictly
     *  older than `revokedBefore`; a row another process already re-applied (or
     *  a caller that raced the cutoff) simply does not change. The note FILE is
     *  removed by the caller (core/adhoc compactRevokedNotes) before this runs;
     *  this method only owns the rows, and the caller wraps it in a transaction
     *  with the `notes.compacted` audit row. Returns the ids actually deleted. */
    noteDeleteRevoked(ids: string[], revokedBefore: string): string[];
    /** Mark the given notes applied and return the ids this call actually
     *  applied. The revoked guard is load-bearing (R4V-P2): a note can be revoked
     *  between the plan that listed it and this commit, and a row that is both
     *  `revoked` (tombstone: "never merged") and `applied` would make the audit
     *  trail contradict itself. A revoked or already-applied row simply does not
     *  change; the caller decides what to report. */
    noteMarkApplied(ids: string[]): string[];
    /** Record the file's current content after a note was merged, so an
     *  in-place edit of the note file is detected as new work on the next
     *  consolidation (codex-style: note edits are diff input). */
    noteSyncContent(id: string, content: string): void;
    /** Definition from sqlite_master for the index table. The FTS5 backend
     *  validates it before writing: a hand-repaired PLAIN table with the same name
     *  would silently accept the rows and then fail every MATCH. */
    memoryFtsDefinition(): string | undefined;
    /** Empty the index body. Callers own the transaction: B5 replaces the whole
     *  snapshot under one BEGIN IMMEDIATE (DELETE + INSERT), so a concurrent
     *  reader never sees a half-filled index. */
    memoryFtsClear(): void;
    memoryFtsInsert(rows: readonly MemoryFtsInsertRow[]): void;
    memoryFtsCount(): number;
    /** Candidate rows for one MATCH expression, in index order (bounded by the
     *  caller's ceiling: the shared reranker owns relevance, not SQLite). */
    memoryFtsSearch(expression: string, limit: number): MemoryFtsRow[];
    /** Rows matching one term expression: the document-frequency input for IDF. */
    memoryFtsMatchCount(expression: string): number;
    /** Content token of the handbook the block tables currently mirror (sha256 of
     *  the raw file, see capacity.memoryBlocksToken). Undefined on a store that
     *  was never backfilled: the caller must rebuild, not assume "fresh". */
    memoryBlocksContentHash(): string | undefined;
    memoryBlocksSyncedAt(): string | undefined;
    /** Number of mirrored blocks (live AND soft-deleted). The content token alone
     *  cannot prove the mirror is intact: an EMPTY table with a live token means
     *  the rows were lost (self-heal by an older build, manual DELETE), not that
     *  the handbook cites nothing, so the keep-set falls back to the parser and
     *  the backfill rebuilds instead of trusting "fresh" (R4V-1). */
    memoryBlocksCount(): number;
    /** Rebuild the block mirror from ONE handbook parse (caller wraps this in
     *  withTransaction). Idempotent and content-token driven:
     *  - a block seen for the first time is inserted (first_seen_at = now);
     *  - an existing block whose content hash changed is "reinforced"
     *    (last_reinforced_at = now), an unchanged one keeps its timestamp;
     *  - a block that vanished from the handbook is SOFT-deleted: deleted_at is
     *    set and its source rows are kept (a pinned block's sources must survive a
     *    handbook rewrite, and the historical provenance is audit evidence);
     *  - sources are fully replaced per block so a dropped citation disappears and
     *    a citation whose stage row now exists picks up its real rollout_key.
     * Returns the counts for the caller's audit line. */
    blocksReplace(drafts: readonly MemoryBlockDraft[], opts: {
        syncedAt: string;
        contentHash: string;
    }): MemoryBlocksSync;
    /** All hydrated blocks (deleted ones included by default: a soft-deleted
     *  pinned block is still keep evidence). */
    blocksList(options?: {
        includeDeleted?: boolean;
    }): MemoryBlockRow[];
    blockSources(): MemoryBlockSourceRow[];
    /** The handbook's citation keep-set as mirrored in the block tables:
     *  - `cited`: sources of blocks that are LIVE (not soft-deleted) and NOT
     *    stale. A stale block only ever contributes prune candidates.
     *  - `pinned`: sources of blocks pinned by the handbook header
     *    (`pinned: user`), regardless of live/stale state — a pinned source is
     *    never pruned.
     *  Callers must first prove the table mirrors the current file (content
     *  token); this method deliberately has no freshness check of its own. */
    blockKeepFilenames(): {
        cited: string[];
        pinned: string[];
    };
    /** Hard-purge cascade into the v12 derived stores (R4C-2). Callers own the
     *  transaction: the purge commit runs this next to the stage-row deletion so a
     *  crash rolls the derived cleanup back with the rest of the purge.
     *
     *  A hard purge deletes a rollout's artifact file and its stage row, but the
     *  derived stores still describe the pre-purge workspace:
     *  - the artifact's `memory_fts` rows keep its body matchable (and readable
     *    through a LIKE over the index body), even though the file is gone;
     *  - `memory_fts_meta` keeps a revision/row count that no longer describes the
     *    file set (it heals on the next fts5 search, but a purge must not depend on
     *    a later read to stop exposing the deleted body);
     *  - `memory_blocks_content_hash` keeps the pre-purge block mirror "fresh" and
     *    `memory_block_sources` rows keep the deleted artifact filename in the
     *    pinned keep-set. A hard purge outranks a pin: the pin protects evidence
     *    from retention, not from an explicit destruction request.
     *  All three derived meta keys are dropped, so the next backfill/search rebuilds
     *  from the post-purge workspace instead of trusting the stale token/revision. */
    purgeArtifactDerivedState(artifactFilenames: readonly string[]): {
        ftsRows: number;
        blockSources: number;
    };
    /** Close session rows left open by a crashed/terminated process. When `host`
     *  is given, only that host's sessions are closed, so one adapter never
     *  marks another adapter's live sessions as ended. A misspelled host would
     *  silently close nothing (and leak the crashed sessions), so it is rejected.
     *  When `workdir` is given too, only sessions of that project are closed:
     *  multiple harness instances (one per project) share the same data root,
     *  and one instance must never mark another instance's live sessions ended. */
    closeAllSessions(ts: string, host?: string, workdir?: string): void;
    recordSession(sessionId: string, host: string, workdir: string, ts: string): void;
    endSession(sessionId: string, ts: string): void;
    purgeSession(host: string, sessionId: string): number;
    /** Insert a durable extraction checkpoint. The idempotency key is unique so
     *  duplicate idle/end events can be acknowledged without creating another
     *  model task. Callers may invoke this inside withTransaction(). */
    extractionEnqueue(input: {
        idempotencyKey: string;
        host: string;
        provider?: string;
        sessionId: string;
        sourceEvent: string;
        workdir: string;
        evidenceRef: string;
        contentHash: string;
        snapshotJson: string;
        createdAt?: string;
    }): {
        jobId: string;
        inserted: boolean;
    };
    /** Claim one ready job for exactly one provider with a lease. Expired
     *  processing leases are safely reclaimed after a worker crash; the
     *  incremented attempt count makes the retry/dead-letter decision durable.
     *  Provider is mandatory so a worker can never accidentally consume another
     *  adapter's queue.
     *  Superseded checkpoints are skipped instead of claimed: an idle/stop job
     *  whose session already has a NEWER live job (another idle checkpoint or
     *  the final session_end) would be extracted for stale evidence only.
     *  Skipping happens without incrementing attempts; the newer job remains
     *  the single live extraction. Dead jobs are not superseding, so a
     *  dead-lettered attempt leaves the older checkpoint claimable as fallback. */
    extractionClaim(provider: string, now?: string, leaseMs?: number): ExtractionJobRow | undefined;
    extractionComplete(jobId: string, completedAt?: string, expectedClaimToken?: string | null, retentionDays?: number): boolean;
    /** Put ready work into a non-retrying configuration wait state. Missing
     * credentials are not a model attempt and must not consume dead-letter
     * budget. A later configured worker reactivates the provider queue. */
    extractionBlockProvider(provider: string, error: string, now?: string): number;
    extractionUnblockProvider(provider: string, now?: string): number;
    /** Requeue dead jobs that a pre-repair injection-policy rejection killed.
     *  The reply parser now drops the false-positive lines and stages the
     *  rollout, so those rejections are recoverable; only the recorded error
     *  class is revived — every other dead letter stays dead. */
    extractionRequeuePolicyRejected(provider: string, now?: string): number;
    /** Handle configuration disappearing after a worker claimed a job. Undo
     * the claim's attempt increment while retaining normal lease fencing. */
    extractionBlockClaim(jobId: string, claimToken: string, error: string, now?: string): boolean;
    /** Mark a failed attempt. Attempts are counted when claimed, so reaching
     *  maxAttempts moves the job to dead-letter instead of retrying forever.
     *  Codex stage-1 parity: fixed 1h retry delay and a 3-attempt budget (codex
     *  `retry_remaining = 3` + `JOB_RETRY_DELAY_SECONDS = 3600`). */
    extractionFail(jobId: string, error: string, maxAttempts?: number, now?: string, expectedClaimToken?: string | null): {
        status: ExtractionJobStatus | "fenced";
        nextAttemptAt: string | null;
    };
    /** Release a claimed job on a caller/host abort (session retire, plugin
     *  unload). The claim already counted one attempt (db.ts claim), so the
     *  release hands it back: `attempts = max(attempts - 1, 0)`. Without this,
     *  two retirements plus one real provider failure would exhaust the 3-attempt
     *  budget and silently dead-letter the rollout (review P1-1).
     *
     *  The job returns to pending with a short delay so an aborted drain cannot
     *  hot-loop the same claim; the next live drain or sweep retries it. Returns
     *  false when the lease is gone (another worker owns or already finalized the
     *  row): the caller must not claim a release it did not perform. */
    extractionRelease(jobId: string, error: string, claimToken: string, now?: string): boolean;
    extractionList(status?: ExtractionJobStatus): ExtractionJobRow[];
    /** Check the fencing token and unexpired lease immediately before a worker
     * writes a model result. This is intentionally separate from completion so
     * the caller can keep the stage upsert and queue acknowledgement in one
     * transaction. */
    extractionLeaseOwned(jobId: string, claimToken: string, now?: string): boolean;
    /** Extend an active claim while a provider is still running. A takeover
     * changes the token, so an old worker can never renew the new worker's lease. */
    extractionRenew(jobId: string, claimToken: string, now?: string, leaseMs?: number): boolean;
    /** Move dead-letter jobs back to the ready queue after an operator has
     *  inspected/fixed the provider problem. The optional id makes the CLI
     *  usable both for one known failure and for a bounded bulk retry. */
    extractionRequeueDead(jobId?: string): number;
    extractionPendingCount(): number;
    /** Bound terminal queue growth without touching pending, processing,
     * blocked, or dead-letter work. */
    extractionPruneCompleted(now?: string, retentionDays?: number, maxRows?: number): number;
    /** Dead letters remain operator-visible longer than successful work, but a
     * broken unattended provider cannot grow the database forever. */
    extractionPruneDead(now?: string, retentionDays?: number, maxRows?: number): number;
    /** Return the next time this provider needs a worker wake-up. Pending jobs
     * use their backoff time; processing jobs use their lease expiry so a
     * restarted worker can reclaim a crashed attempt without a new harness event. */
    extractionNextWakeAt(provider?: string): string | undefined;
    purgeExtractionJobs(host: string, sessionId: string): number;
    /** Acquire/renew an expiring workspace lease. All decisions occur in a
     *  write transaction, so two processes cannot both become the writer. */
    consolidationAcquire(leaseKey: string, owner: string, now?: string, leaseMs?: number): boolean;
    consolidationRenew(leaseKey: string, owner: string, now?: string, leaseMs?: number): boolean;
    /** Read-only lease probe used by the lifecycle GC: a live lease means
     *  another process may be consolidating this store right now. */
    consolidationLeaseActive(leaseKey: string, now?: string): boolean;
    consolidationRelease(leaseKey: string, owner: string): boolean;
    audit(action: string, ns: string, detail: string, options?: {
        busyTimeoutMs?: number;
    }): void;
    auditRecent(limit?: number): SqlRow[];
    auditCount(): number;
    /** Keep diagnostics useful without allowing unattended hook traffic to grow
     * the audit table forever. Automatic pruning runs every 256 inserts, so the
     * steady-state table is bounded by maxRows + 255. */
    auditPrune(maxRows?: number): number;
    purgeAuditMatches(values: string[]): number;
    purgeAuditExact(values: string[]): number;
    metaGet(key: string): string | undefined;
    /** Remove one meta row: used to clear a one-shot marker (e.g. the last
     *  automatic-consolidation failure) once it no longer applies. */
    metaDelete(key: string): void;
    metaSet(key: string, value: string): void;
    /** The committed file generation published by the last successful commit:
     * the generation id whose database transaction won, and the monotonic
     * sequence that makes a stale manifest detectable (recovery S1). A store
     * that never committed (or a pre-seq store) reports seq 0. */
    consolidationGeneration(): {
        id?: string;
        seq: number;
    };
    /** Owner of the live (unexpired) consolidation lease, or undefined when free.
     *  Recovery uses this fence: a manifest whose owner still holds a live lease
     *  must never be touched, and the apply path revalidates its own owner. */
    consolidationLeaseOwner(leaseKey: string, now?: string): string | undefined;
    rawAll<T = SqlRow>(sql: string, params?: unknown[]): T[];
    close(): void;
}
/** Add missing columns atomically and idempotently. A read-only
 *  `PRAGMA table_info` precheck runs FIRST: a healthy store has every column
 *  already, so it must not open a write transaction just to discover there is
 *  nothing to add (P1-1: the unconditional BEGIN IMMEDIATE serialized every
 *  ordinary open with live writers and made the read faces pay a full 20s busy
 *  budget). Only a genuinely missing column starts the write transaction; the
 *  schema is re-read INSIDE it, which serializes with any other migrator: a
 *  concurrent first open that added a column between this precheck and the
 *  transaction is skipped instead of failing Index.create with "duplicate
 *  column name". The duplicate-column catch covers writers that did not honor
 *  the write lock; a real failure still rolls the whole batch back.
 *  Exported for tests. */
export declare function addMissingColumns(driver: DbDriver, table: string, columns: ReadonlyArray<{
    name: string;
    ddl: string;
}>): void;
/** Test seam (P2-5): called immediately before the v12 missing-object probe
 *  with whether the cross-process migration lock is held. It exists only so a
 *  unit test can simulate a concurrent external DROP landing between
 *  migrate()'s lock-free pre-filter and this probe (the window is otherwise
 *  microseconds wide and not reachable from a test). Shipped code never sets
 *  it, and it is not part of the supported api.ts surface.
 *  @internal Test-only hook; production behavior must not depend on it. */
export declare const migrationTestSeam: {
    beforeV12RepairProbe?: (driver: DbDriver, context: {
        lockHeld: boolean;
    }) => void;
};
