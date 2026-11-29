import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, statSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { artifactFilenameForId, artifactIdForRolloutKey } from "./artifacts.js";
import type { MemoryBlockDraft } from "./capacity.js";
import { MIGRATION_LOCK_REL, migrationLockPath, migrationSnapshotPath, pruneMigrationSnapshots } from "./paths.js";
import type { DbDriver, SqlRow } from "./sqlite.js";
import { WRITE_BUSY_TIMEOUT_MS, isSqliteBusyError, openDb, openDbSync, runWithSqliteBusyRetry } from "./sqlite.js";
import { HOSTS } from "./events.js";
import { redactSecrets } from "./sanitize.js";

/** Flatten line/column control characters into a space. redactSecrets leaves
 *  \n, \r and \t intact, so a hand-placed note filename or session id could
 *  otherwise forge audit log lines and break `memcurio audit` rendering.
 *  U+2028/U+2029 (line/paragraph separators) and U+0085 (NEL) are legal in
 *  Linux filenames but split audit CLI output, so they are flattened too. */
function stripLineControls(text: string): string {
  return text.replace(/[\t\n\r\u2028\u2029\u0085]+/g, " ");
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Codex CONCURRENCY_LIMIT (8): the global running-jobs cap enforced at claim
// time. memcurio's per-process drain cap alone would let two plugin processes
// run 16 extractions concurrently; the SQL-side count in extractionClaim makes
// the cap global across processes.
const MAX_RUNNING_EXTRACTIONS = 8;

const BASE = `
CREATE TABLE IF NOT EXISTS stage1_outputs(
  rollout_key TEXT PRIMARY KEY,
  raw_memory TEXT NOT NULL,
  rollout_summary TEXT NOT NULL,
  rollout_slug TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_filename TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  checkpoint_rank INTEGER NOT NULL DEFAULT 0,
  checkpoint_source_event TEXT NOT NULL DEFAULT '',
  generated_at TEXT NOT NULL,
  last_usage TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS ad_hoc_notes(
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  -- v12 provenance/revoke (ALTERed onto legacy stores by migrate(); fresh
  -- stores get them here so both paths converge on one schema):
  -- session_id/origin record who wrote the note, revoked_at tombstones it
  -- without deleting the file or the row (B7: a revoked note is never merged,
  -- but the evidence stays on disk for audit).
  session_id TEXT,
  origin TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions(
  session_id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  workdir TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  summary TEXT
);
CREATE TABLE IF NOT EXISTS audit(
  ts TEXT,
  action TEXT,
  ns TEXT,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS extraction_jobs(
  job_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'http',
  session_id TEXT NOT NULL,
  source_event TEXT NOT NULL,
  workdir TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  claim_token TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_stage1_status ON stage1_outputs(status);
CREATE INDEX IF NOT EXISTS idx_stage1_generated ON stage1_outputs(generated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_applied ON ad_hoc_notes(applied);
CREATE TABLE IF NOT EXISTS consolidation_leases(
  lease_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  acquired_at TEXT NOT NULL
);
-- A2 two-phase prune (review C2): the commit transaction only STAGES the
-- physical deletions here; the files are unlinked after COMMIT and every
-- unlink is recorded in the ledger below. (generation_id, rel) is the
-- idempotency key, so a retried transaction or a drained outbox can never
-- double-delete or lose a pending deletion across a crash.
CREATE TABLE IF NOT EXISTS prune_outbox(
  generation_id TEXT NOT NULL,
  rel TEXT NOT NULL,
  staged_at TEXT NOT NULL,
  PRIMARY KEY(generation_id, rel)
);
CREATE TABLE IF NOT EXISTS prune_ledger(
  generation_id TEXT NOT NULL,
  rel TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  archive_rel TEXT,
  PRIMARY KEY(generation_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_prune_ledger_deleted ON prune_ledger(deleted_at DESC);
`;

/** Schema v12 additions (Track B): the MEMORY.md block mirror (blocks +
 *  per-block sources), the FTS5 content table and the note revoke index. Kept
 *  OUT of BASE on purpose: a v11 store must be snapshotted BEFORE any v12 object
 *  exists, so the pre-v12 image in state/snap is a true pre-migration database.
 *  Every statement is IF NOT EXISTS, so a v12 store that lost an object
 *  (manual drop, downgrade/upgrade) self-heals on the next open. */
const V12 = `
CREATE TABLE IF NOT EXISTS memory_blocks(
  block_id TEXT PRIMARY KEY,
  task_group TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_reinforced_at TEXT NOT NULL,
  last_exposed_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  importance REAL NOT NULL DEFAULT 1,
  stale INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS memory_block_sources(
  block_id TEXT NOT NULL,
  rollout_key TEXT NOT NULL,
  artifact_filename TEXT NOT NULL,
  PRIMARY KEY(block_id, rollout_key)
);
CREATE INDEX IF NOT EXISTS idx_memory_block_sources_artifact ON memory_block_sources(artifact_filename);
CREATE INDEX IF NOT EXISTS idx_memory_blocks_live ON memory_blocks(deleted_at, stale);
CREATE INDEX IF NOT EXISTS idx_ad_hoc_notes_revoked ON ad_hoc_notes(revoked_at);
-- Memory FTS index (B5 fills it; B3 only creates it): rel/line/blocked are
-- metadata columns (UNINDEXED), text holds the line, grams holds the CJK
-- bigram tokens so two-character queries can match. unicode61 is the only
-- tokenizer that behaves identically on both drivers.
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  rel UNINDEXED,
  line UNINDEXED,
  text,
  blocked UNINDEXED,
  grams,
  tokenize='unicode61'
);
`;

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
export function isPendingNote(note: { applied: boolean; revokedAt?: string | null }): boolean {
  return !note.applied && (note.revokedAt ?? null) === null;
}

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

interface Stage1Row {
  rollout_key: string;
  raw_memory: string;
  rollout_summary: string;
  rollout_slug: string;
  artifact_id: string;
  artifact_filename: string;
  source_updated_at: string;
  checkpoint_rank: number;
  checkpoint_source_event: string;
  generated_at: string;
  last_usage: string | null;
  usage_count: number;
  selected_for_phase2: number;
  status: string;
}

function rowToStage1(r: Stage1Row): Stage1OutputRow {
  const status = r.status === "deleted" || r.status === "selected" ? r.status : "pending";
  return {
    rolloutKey: r.rollout_key,
    rawMemory: r.raw_memory,
    rolloutSummary: r.rollout_summary,
    rolloutSlug: r.rollout_slug,
    artifactId: r.artifact_id,
    artifactFilename: r.artifact_filename,
    sourceUpdatedAt: r.source_updated_at,
    checkpointRank: r.checkpoint_rank ?? 0,
    checkpointSourceEvent: r.checkpoint_source_event ?? "",
    generatedAt: r.generated_at,
    lastUsage: r.last_usage,
    usageCount: r.usage_count,
    selectedForPhase2: r.selected_for_phase2 === 1,
    status,
  };
}

interface NoteRow {
  id: string;
  filename: string;
  kind: string;
  content: string;
  created_at: string;
  applied: number;
  session_id: string | null;
  origin: string | null;
  revoked_at: string | null;
}

interface MemoryBlockSqlRow {
  block_id: string;
  task_group: string;
  first_seen_at: string;
  last_reinforced_at: string;
  last_exposed_at: string | null;
  pinned: number;
  importance: number;
  stale: number;
  content_hash: string;
  deleted_at: string | null;
}

interface ExtractionJobSqlRow {
  job_id: string;
  idempotency_key: string;
  host: string;
  provider: string;
  session_id: string;
  source_event: string;
  workdir: string;
  evidence_ref: string;
  content_hash: string;
  snapshot_json: string;
  attempts: number;
  next_attempt_at: string;
  lease_until: string | null;
  claim_token: string | null;
  status: string;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
}

function rowToNote(r: NoteRow): AdHocNoteRow {
  const kind = r.kind === "remember" || r.kind === "forget" || r.kind === "update" ? r.kind : "remember";
  return {
    id: r.id,
    filename: r.filename,
    kind,
    content: r.content,
    createdAt: r.created_at,
    applied: r.applied === 1,
    sessionId: r.session_id ?? null,
    origin: r.origin ?? null,
    revokedAt: r.revoked_at ?? null,
  };
}

function rowToBlock(r: MemoryBlockSqlRow): MemoryBlockRow {
  return {
    blockId: r.block_id,
    taskGroup: r.task_group,
    firstSeenAt: r.first_seen_at,
    lastReinforcedAt: r.last_reinforced_at,
    lastExposedAt: r.last_exposed_at,
    pinned: r.pinned === 1,
    importance: r.importance,
    stale: r.stale === 1,
    contentHash: r.content_hash,
    deletedAt: r.deleted_at,
  };
}

function rowToExtractionJob(r: ExtractionJobSqlRow): ExtractionJobRow {
  const status: ExtractionJobStatus = r.status === "processing" || r.status === "blocked" || r.status === "completed" || r.status === "dead"
    ? r.status
    : "pending";
  return {
    jobId: r.job_id,
    idempotencyKey: r.idempotency_key,
    host: r.host,
    provider: r.provider || "http",
    sessionId: r.session_id,
    sourceEvent: r.source_event,
    workdir: r.workdir,
    evidenceRef: r.evidence_ref,
    contentHash: r.content_hash,
    snapshotJson: r.snapshot_json,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    leaseUntil: r.lease_until,
    claimToken: r.claim_token,
    status,
    lastError: r.last_error,
    createdAt: r.created_at,
    completedAt: r.completed_at,
  };
}

function containsBoundedAuditReference(text: string, value: string): boolean {
  // Audit details are human-readable rather than structured. Treat letters,
  // digits, dot, underscore and hyphen as identifier characters so purging
  // `codex|s1` cannot also delete an unrelated `codex|s10` record.
  const identifier = /[\p{L}\p{N}_.-]/u;
  // Punctuation-only values (notably SQL wildcards `%` and `_`) cannot be an
  // identifier prefix; they still use a literal substring match.
  if (!/[\p{L}\p{N}]/u.test(value)) {
    return text.includes(value);
  }
  let from = 0;
  for (;;) {
    const at = text.indexOf(value, from);
    if (at < 0) {
      return false;
    }
    const before = at > 0 ? text[at - 1] ?? "" : "";
    const end = at + value.length;
    const after = end < text.length ? text[end] ?? "" : "";
    if ((!before || !identifier.test(before)) && (!after || !identifier.test(after))) {
      return true;
    }
    from = at + Math.max(1, value.length);
  }
}

const STAGE_COLS = "rollout_key, raw_memory, rollout_summary, rollout_slug, artifact_id, artifact_filename, source_updated_at, checkpoint_rank, checkpoint_source_event, generated_at, last_usage, usage_count, selected_for_phase2, status";

export class Index {
  readonly driver: DbDriver;
  private constructor(
    driver: DbDriver,
    readonly path: string,
  ) {
    this.driver = driver;
  }

  static async create(path: string): Promise<Index> {
    const driver = await openDb(path);
    try {
      // The base schema + migrations are the first writes on this connection and
      // can land in the same WAL-recovery window the connection bootstrap
      // retries, so they share the bounded retry. Both the DDL (IF NOT EXISTS)
      // and the migration steps are idempotent, and an ordinary lock wait
      // already spent the busy budget, so it still propagates.
      runWithSqliteBusyRetry(() => {
        driver.exec(BASE);
        migrate(driver, path);
      });
      return new Index(driver, path);
    } catch (err) {
      driver.close();
      throw err;
    }
  }

  private inTxn = false;

  /** Run work inside a write transaction. BEGIN IMMEDIATE acquires the WAL
   *  write lock up front (a deferred BEGIN would only upgrade at the first
   *  write, widening the window where a slow writer stalls peers), and a busy
   *  writer is retried a few times: under process-scheduling pressure a lock
   *  holder can be suspended past SQLite's busy_timeout, and the retry absorbs
   *  that transient instead of failing the whole command. */
  withTransaction(work: () => void, options: { busyTimeoutMs?: number } = {}): void {
    if (this.inTxn) {
      throw new Error("nested withTransaction is not supported");
    }
    this.inTxn = true;
    try {
      this.execWithBusyRetry(work, options.busyTimeoutMs);
    } finally {
      this.inTxn = false;
    }
  }

  /** BEGIN IMMEDIATE + work + COMMIT, retrying the whole transaction while the
   *  database reports a busy writer (a busy COMMIT under WAL checkpoint
   *  contention is rolled back and re-run, so the work closure must be
   *  transaction-idempotent — every caller here only issues SQLite statements).
   *  Non-busy failures are never retried. */
  private execWithBusyRetry(work: () => void, busyTimeoutMs?: number): void {
    // A caller with a bounded budget (the derived FTS index rebuild) must not
    // inherit the 20s write budget: a lock held by another process would block
    // the host event loop for ~82-102s while the BEGIN retry spends the full
    // budget on every attempt. Shrink the pragma for this one transaction and
    // do NOT retry a busy BEGIN — the caller falls back to lexical with an
    // audit row instead.
    const bounded = busyTimeoutMs !== undefined;
    if (bounded) this.driver.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          this.driver.exec("BEGIN IMMEDIATE");
        } catch (err) {
          if (bounded) throw err;
          const wait = busyRetryWaitMs(attempt);
          if (!isSqliteBusyError(err) || wait === null) {
            throw err;
          }
          sleep(wait);
          continue;
        }
        let busy = false;
        let busyErr: unknown;
        try {
          work();
          this.driver.exec("COMMIT");
        } catch (err) {
          try {
            this.driver.exec("ROLLBACK");
          } catch {
            void 0;
          }
          if (isSqliteBusyError(err)) {
            busy = true;
            busyErr = err;
          } else {
            throw err;
          }
        }
        if (busy) {
          if (bounded) throw new Error("database is locked", { cause: busyErr });
          const wait = busyRetryWaitMs(attempt);
          if (wait === null) {
            // Keep the original busy error: it carries the sqlite context the
            // caller needs to distinguish contention from corruption.
            throw new Error("database is locked", { cause: busyErr });
          }
          sleep(wait);
          continue;
        }
        return;
      }
    } finally {
      if (bounded) this.driver.exec(`PRAGMA busy_timeout = ${String(WRITE_BUSY_TIMEOUT_MS)}`);
    }
  }

  // ---------------------------------------------------------------- stage1

  stageUpsert(out: {
    rolloutKey: string;
    rawMemory: string;
    rolloutSummary: string;
    rolloutSlug: string;
    sourceUpdatedAt: string;
    sourceEvent?: string;
  }): boolean {
    const artifactId = artifactIdForRolloutKey(out.rolloutKey);
    const artifactFilename = artifactFilenameForId(artifactId);
    const sourceEvent = out.sourceEvent?.slice(0, 80) ?? "";
    const checkpointRank = checkpointRankFor(sourceEvent);
    this.driver.run(
      `INSERT INTO stage1_outputs(${STAGE_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(rollout_key) DO UPDATE SET
         raw_memory=excluded.raw_memory,
         rollout_summary=excluded.rollout_summary,
         rollout_slug=excluded.rollout_slug,
         artifact_id=excluded.artifact_id,
         artifact_filename=excluded.artifact_filename,
         source_updated_at=excluded.source_updated_at,
         checkpoint_rank=excluded.checkpoint_rank,
         checkpoint_source_event=excluded.checkpoint_source_event,
         generated_at=excluded.generated_at,
         selected_for_phase2=0,
         status='pending'
       WHERE excluded.checkpoint_rank > stage1_outputs.checkpoint_rank
          OR (excluded.checkpoint_rank = stage1_outputs.checkpoint_rank
              AND excluded.source_updated_at >= stage1_outputs.source_updated_at)`,
      [
        out.rolloutKey,
        out.rawMemory,
        out.rolloutSummary,
        out.rolloutSlug,
        artifactId,
        artifactFilename,
        out.sourceUpdatedAt,
        checkpointRank,
        sourceEvent,
        new Date().toISOString(),
        null,
        0,
        0,
        "pending",
      ],
    );
    return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
  }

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
  }): void {
    const artifactId = artifactIdForRolloutKey(out.rolloutKey);
    const artifactFilename = artifactFilenameForId(artifactId);
    this.driver.run(
      `INSERT INTO stage1_outputs(${STAGE_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        out.rolloutKey,
        out.rawMemory,
        out.rolloutSummary,
        out.rolloutSlug,
        artifactId,
        artifactFilename,
        out.sourceUpdatedAt,
        out.checkpointRank,
        out.checkpointSourceEvent.slice(0, 80),
        out.generatedAt,
        out.lastUsage,
        out.usageCount,
        out.status === "selected" ? 1 : 0,
        out.status,
      ],
    );
  }

  stageList(): Stage1OutputRow[] {
    return this.driver
      .all<Stage1Row>("SELECT * FROM stage1_outputs ORDER BY generated_at DESC")
      .map(rowToStage1);
  }

  /** Selection rules (mirrors codex phase-2 selection), read-only: only
   *  non-deleted rows inside the unused-days window qualify; ranking is
   *  usage_count first, then recency of last_usage (falling back to
   *  source_updated_at, codex memories.rs:468-475 — generated_at is not the
   *  recency authority: a backlogged upsert can carry an ancient
   *  source_updated_at under a fresh generated_at). Rows inside the window but
   *  beyond maxInputs are dropped from this batch (not deleted). */
  stageSelectRows(cfg: { maxUnusedDays: number; maxInputs: number }): Stage1OutputRow[] {
    const cutoff = daysAgo(cfg.maxUnusedDays);
    const rows = this.driver.all<Stage1Row>(
      `SELECT * FROM stage1_outputs WHERE status != 'deleted' ORDER BY usage_count DESC,
        COALESCE(last_usage, source_updated_at) DESC`,
    );
    const active = rows
      .map(rowToStage1)
      .filter((r) => withinWindow(r.lastUsage ?? r.sourceUpdatedAt, cutoff));
    // Already-consolidated rows remain in raw_memories/artifacts so a later
    // run cannot mistake their omission from a new pending batch for a prune.
    // maxInputs limits only new pending rows; selected rows are retained until
    // they fall outside the selection window or are explicitly deleted.
    const retained = active.filter((r) => r.status === "selected");
    const pending = active.filter((r) => r.status === "pending").slice(0, Math.max(1, cfg.maxInputs));
    return [...retained, ...pending];
  }

  /** Rows that fall outside the unused-days window (candidates for pruning).
   *  Recency falls back to source_updated_at (codex memories.rs:468-475). */
  stageOutsideWindow(maxUnusedDays: number): Stage1OutputRow[] {
    const cutoff = daysAgo(maxUnusedDays);
    return this.stageList().filter(
      (r) => r.status !== "deleted" && !withinWindow(r.lastUsage ?? r.sourceUpdatedAt, cutoff),
    );
  }

  /** The set of artifact filenames still referenced by stage1_outputs rows:
   *  the keep-set for the entry-side rollout-summary orphan sweep (codex
   *  storage.rs:80 prune_rollout_summaries semantics — files whose row is gone
   *  are orphans; rows still in the DB are never touched). */
  stageArtifactFilenames(): string[] {
    return this.driver
      .all<{ artifact_filename: string }>(
        "SELECT artifact_filename FROM stage1_outputs WHERE artifact_filename IS NOT NULL",
      )
      .map((r) => r.artifact_filename);
  }

  stageMarkSelected(keys: string[]): void {
    for (const key of keys) {
      this.driver.run(
        "UPDATE stage1_outputs SET selected_for_phase2 = 1, status = 'selected' WHERE rollout_key = ? AND status != 'deleted'",
        [key],
      );
    }
  }

  stageMarkDeleted(keys: string[]): void {
    for (const key of keys) {
      // Keep the selected marker: rows that were once consolidated stay in
      // the DB for audit/revival (codex keeps integrated rows); only rows
      // that were never selected are physically recycled by stagePruneRetention.
      this.driver.run("UPDATE stage1_outputs SET status = 'deleted' WHERE rollout_key = ?", [key]);
    }
  }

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
  stagePruneRetention(
    batch = 200,
    maxUnusedDays?: number,
    keepKeys: readonly string[] = [],
  ): { rollout_key: string; artifact_filename: string | null }[] {
    // Single statement (DELETE ... RETURNING) so the prune is atomic even
    // outside an explicit transaction: a concurrent commit cannot mark a
    // row selected between the scan and the delete (cross-process race).
    // ISO strings compare lexicographically in the same format as
    // last_usage/source_updated_at (see stageSetUsage).
    // Guard the cutoff arithmetic: a direct-API caller can pass days ~1e7
    // whose Date arithmetic overflows toISOString's year range (RangeError).
    // Clamp to the config contract (36_500d, the config.ts validInteger upper
    // bound) as defense-in-depth, and require > 0 so a 0/NaN default still
    // only recycles deleted rows — never pending ones.
    const safeDays =
      maxUnusedDays !== undefined && maxUnusedDays > 0 && Number.isFinite(maxUnusedDays)
        ? Math.min(Math.max(1, maxUnusedDays), 36_500)
        : undefined;
    const cutoff = safeDays !== undefined ? new Date(Date.now() - safeDays * 86_400_000).toISOString() : null;
    // The keep-set travels through a TEMP table instead of a dynamic IN list:
    // the row set must stay one atomic DELETE...RETURNING statement (a
    // concurrent commit cannot mark a row selected between the scan and the
    // delete, cross-process), and a temporary table has no bound-variable
    // ceiling. The TEMP table is per connection and cleared on every call.
    const keepFilter = keepKeys.length > 0 ? "AND rollout_key NOT IN (SELECT key FROM temp.prune_keep)" : "";
    if (keepKeys.length > 0) {
      this.driver.exec("CREATE TEMP TABLE IF NOT EXISTS prune_keep(key TEXT PRIMARY KEY)");
      this.driver.exec("DELETE FROM temp.prune_keep");
      for (const key of keepKeys) {
        this.driver.run("INSERT OR IGNORE INTO temp.prune_keep(key) VALUES (?)", [key]);
      }
    }
    return this.driver.all<{ rollout_key: string; artifact_filename: string | null }>(
      `DELETE FROM stage1_outputs WHERE rollout_key IN (SELECT rollout_key FROM stage1_outputs WHERE selected_for_phase2 = 0 AND (status = 'deleted' OR (? IS NOT NULL AND COALESCE(last_usage, source_updated_at) < ?)) ${keepFilter} ORDER BY COALESCE(last_usage, source_updated_at) ASC, source_updated_at ASC LIMIT ?) RETURNING rollout_key, artifact_filename`,
      [cutoff, cutoff, batch],
    );
  }

  /** Bulk artifact-filename -> rollout_key resolution for the A3 keep-set: the
   *  handbook cites rollout_summaries/<file>.md, while retention prunes by
   *  rollout_key. Unknown filenames (hand-written or already pruned rows) are
   *  skipped: they cannot protect a row that does not exist. */
  stageKeysForArtifactFilenames(filenames: readonly string[]): string[] {
    // One query per chunk instead of one per citation (review P2-5: the keep-set
    // resolution ran an N+1 point query for every citation in the handbook).
    const unique = [...new Set(filenames)].filter((name) => typeof name === "string" && name.length > 0);
    const keys: string[] = [];
    const seen = new Set<string>();
    const chunkSize = 400;
    for (let start = 0; start < unique.length; start += chunkSize) {
      const chunk = unique.slice(start, start + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.driver.all<{ rollout_key: string }>(
        `SELECT rollout_key FROM stage1_outputs WHERE artifact_filename IN (${placeholders})`,
        chunk,
      );
      for (const row of rows) {
        if (row.rollout_key && !seen.has(row.rollout_key)) {
          seen.add(row.rollout_key);
          keys.push(row.rollout_key);
        }
      }
    }
    return keys;
  }

  stageSetUsage(key: string): void {
    this.driver.run(
      "UPDATE stage1_outputs SET usage_count = usage_count + 1, last_usage = ? WHERE rollout_key = ?",
      [new Date().toISOString(), key],
    );
  }

  stageGet(key: string): Stage1OutputRow | undefined {
    const r = this.driver.get<Stage1Row>("SELECT * FROM stage1_outputs WHERE rollout_key = ?", [key]);
    return r ? rowToStage1(r) : undefined;
  }

  stageBySlug(slug: string): Stage1OutputRow | undefined {
    const r = this.driver.get<Stage1Row>("SELECT * FROM stage1_outputs WHERE rollout_slug = ?", [slug]);
    return r ? rowToStage1(r) : undefined;
  }

  stageByArtifactFilename(filename: string): Stage1OutputRow | undefined {
    const r = this.driver.get<Stage1Row>("SELECT * FROM stage1_outputs WHERE artifact_filename = ?", [filename]);
    return r ? rowToStage1(r) : undefined;
  }

  stagePurge(rolloutKey: string): Stage1OutputRow | undefined {
    const row = this.stageGet(rolloutKey);
    if (row) {
      this.driver.run("DELETE FROM stage1_outputs WHERE rollout_key = ?", [rolloutKey]);
    }
    return row;
  }

  // ------------------------------------------------ prune outbox / ledger (A2)

  /** Stage physical deletions INSIDE the commit transaction. Nothing is
   *  unlinked here: the outbox row is the durable intent, drained after COMMIT
   *  (or by the next run after a crash). INSERT OR IGNORE makes staging
   *  idempotent on (generation_id, rel). Returns the rels that were newly
   *  staged (a duplicate is already pending and needs no second drain). */
  pruneOutboxStage(generationId: string, rels: readonly string[], stagedAt = new Date().toISOString()): string[] {
    const staged: string[] = [];
    for (const rel of rels) {
      this.driver.run(
        "INSERT OR IGNORE INTO prune_outbox(generation_id, rel, staged_at) VALUES (?,?,?)",
        [generationId, rel, stagedAt],
      );
      const inserted = this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
      if (inserted > 0) {
        staged.push(rel);
      }
    }
    return staged;
  }

  /** Every deletion still awaiting its post-commit unlink, oldest first. A
   *  non-empty result after a crash is what the next run drains. */
  pruneOutboxList(): PruneOutboxRow[] {
    return this.driver
      .all<{ generation_id: string; rel: string; staged_at: string }>(
        "SELECT generation_id, rel, staged_at FROM prune_outbox ORDER BY staged_at ASC, rel ASC",
      )
      .map((row) => ({ generationId: row.generation_id, rel: row.rel, stagedAt: row.staged_at }));
  }

  pruneOutboxCount(): number {
    return this.driver.get<{ c: number }>("SELECT COUNT(*) AS c FROM prune_outbox")?.c ?? 0;
  }

  pruneOutboxDelete(generationId: string, rel: string): void {
    this.driver.run("DELETE FROM prune_outbox WHERE generation_id = ? AND rel = ?", [generationId, rel]);
  }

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
  }): boolean {
    this.driver.run(
      "INSERT OR IGNORE INTO prune_ledger(generation_id, rel, deleted_at, bytes, archive_rel) VALUES (?,?,?,?,?)",
      [
        entry.generationId,
        entry.rel,
        entry.deletedAt ?? new Date().toISOString(),
        entry.bytes ?? 0,
        entry.archiveRel ?? null,
      ],
    );
    return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
  }

  pruneLedgerHas(generationId: string, rel: string): boolean {
    return (
      this.driver.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM prune_ledger WHERE generation_id = ? AND rel = ?",
        [generationId, rel],
      )?.c ?? 0
    ) > 0;
  }

  pruneLedgerCount(): number {
    return this.driver.get<{ c: number }>("SELECT COUNT(*) AS c FROM prune_ledger")?.c ?? 0;
  }

  /** Bound the ledger like the audit table (review P2-6): every physical
   *  deletion appends a row forever otherwise. Oldest rows are dropped beyond
   *  `maxRows`; a batch of 255 recent rows is kept as the steady-state slack so
   *  this never runs on every insert. */
  pruneLedgerPrune(maxRows = 20_000): number {
    const capped = Math.max(1, Math.floor(maxRows));
    const count = this.pruneLedgerCount();
    if (count <= capped + 255) {
      return 0;
    }
    this.driver.run(
      `DELETE FROM prune_ledger WHERE rowid IN (
         SELECT rowid FROM prune_ledger ORDER BY rowid DESC LIMIT -1 OFFSET ?
       )`,
      [capped],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  pruneLedgerRecent(limit = 20): PruneLedgerRow[] {
    const capped = Math.max(1, Math.min(Math.floor(limit), 200));
    return this.driver
      .all<{ generation_id: string; rel: string; deleted_at: string; bytes: number; archive_rel: string | null }>(
        "SELECT generation_id, rel, deleted_at, bytes, archive_rel FROM prune_ledger ORDER BY deleted_at DESC LIMIT ?",
        [capped],
      )
      .map((row) => ({
        generationId: row.generation_id,
        rel: row.rel,
        deletedAt: row.deleted_at,
        bytes: row.bytes,
        archiveRel: row.archive_rel,
      }));
  }

  // ------------------------------------------------------------ ad hoc notes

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
  }): void {
    this.driver.run(
      "INSERT INTO ad_hoc_notes(id, filename, kind, content, created_at, applied, session_id, origin) VALUES (?,?,?,?,?,?,?,?)",
      [n.id, n.filename, n.kind, n.content, n.createdAt, n.applied ? 1 : 0, n.sessionId ?? null, n.origin ?? null],
    );
  }

  noteList(): AdHocNoteRow[] {
    return this.driver
      .all<NoteRow>("SELECT * FROM ad_hoc_notes ORDER BY created_at ASC")
      .map(rowToNote);
  }

  noteGet(id: string): AdHocNoteRow | undefined {
    // bun:sqlite's get() returns null (not undefined) for a missing row; the
    // driver type only promises T | undefined, so normalize both.
    const row = this.driver.get<NoteRow>("SELECT * FROM ad_hoc_notes WHERE id = ?", [id]);
    return row === undefined || row === null ? undefined : rowToNote(row);
  }

  /** Tombstone one note (B7). Only a NEVER-APPLIED note is revocable: an
   *  applied note has already been merged into the summary, so "revoking" it
   *  would silently rewrite committed memory — the caller must use the
   *  forget/purge path instead. The row and its file are never deleted; only
   *  revoked_at is set, and a second revoke is a no-op on the timestamp. */
  noteRevoke(id: string, revokedAt: string): "revoked" | "already_revoked" | "applied" | "not_found" {
    const row = this.noteGet(id);
    if (row === undefined) {
      return "not_found";
    }
    if (row.revokedAt !== null) {
      return "already_revoked";
    }
    if (row.applied) {
      return "applied";
    }
    this.driver.run("UPDATE ad_hoc_notes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND applied = 0", [
      revokedAt,
      id,
    ]);
    return "revoked";
  }

  /** Delete the given REVOKED note rows for quota-reclaim compaction (B7
   *  follow-up). Two guards keep the compaction from ever touching live input:
   *  a row must still be `applied = 0` and its tombstone must still be strictly
   *  older than `revokedBefore`; a row another process already re-applied (or
   *  a caller that raced the cutoff) simply does not change. The note FILE is
   *  removed by the caller (core/adhoc compactRevokedNotes) before this runs;
   *  this method only owns the rows, and the caller wraps it in a transaction
   *  with the `notes.compacted` audit row. Returns the ids actually deleted. */
  noteDeleteRevoked(ids: string[], revokedBefore: string): string[] {
    const deleted: string[] = [];
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      const marks = chunk.map(() => "?").join(",");
      const rows = this.driver.all<{ id: string }>(
        `SELECT id FROM ad_hoc_notes
          WHERE applied = 0 AND revoked_at IS NOT NULL AND revoked_at < ? AND id IN (${marks})`,
        [revokedBefore, ...chunk],
      );
      if (rows.length === 0) {
        continue;
      }
      this.driver.run(
        `DELETE FROM ad_hoc_notes
          WHERE applied = 0 AND revoked_at IS NOT NULL AND revoked_at < ? AND id IN (${marks})`,
        [revokedBefore, ...chunk],
      );
      for (const row of rows) {
        deleted.push(row.id);
      }
    }
    return deleted;
  }

  /** Mark the given notes applied and return the ids this call actually
   *  applied. The revoked guard is load-bearing (R4V-P2): a note can be revoked
   *  between the plan that listed it and this commit, and a row that is both
   *  `revoked` (tombstone: "never merged") and `applied` would make the audit
   *  trail contradict itself. A revoked or already-applied row simply does not
   *  change; the caller decides what to report. */
  noteMarkApplied(ids: string[]): string[] {
    const applied: string[] = [];
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      const rows = this.driver.all<{ id: string }>(
        `UPDATE ad_hoc_notes SET applied = 1
          WHERE revoked_at IS NULL AND applied = 0 AND id IN (${chunk.map(() => "?").join(",")})
        RETURNING id`,
        chunk,
      );
      for (const row of rows) {
        applied.push(row.id);
      }
    }
    return applied;
  }

  /** Record the file's current content after a note was merged, so an
   *  in-place edit of the note file is detected as new work on the next
   *  consolidation (codex-style: note edits are diff input). */
  noteSyncContent(id: string, content: string): void {
    this.driver.run("UPDATE ad_hoc_notes SET content = ? WHERE id = ?", [content, id]);
  }

  // ------------------------------------------------------- memory FTS (B5)

  /** Definition from sqlite_master for the index table. The FTS5 backend
   *  validates it before writing: a hand-repaired PLAIN table with the same name
   *  would silently accept the rows and then fail every MATCH. */
  memoryFtsDefinition(): string | undefined {
    return this.driver.get<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'",
    )?.sql ?? undefined;
  }

  /** Empty the index body. Callers own the transaction: B5 replaces the whole
   *  snapshot under one BEGIN IMMEDIATE (DELETE + INSERT), so a concurrent
   *  reader never sees a half-filled index. */
  memoryFtsClear(): void {
    this.driver.run("DELETE FROM memory_fts");
  }

  memoryFtsInsert(rows: readonly MemoryFtsInsertRow[]): void {
    for (const row of rows) {
      this.driver.run("INSERT INTO memory_fts(rel, line, text, blocked, grams) VALUES (?,?,?,?,?)", [
        row.rel,
        row.line,
        row.text,
        row.blocked ? 1 : 0,
        row.grams,
      ]);
    }
  }

  memoryFtsCount(): number {
    return this.driver.get<{ c: number }>("SELECT count(*) AS c FROM memory_fts")?.c ?? 0;
  }

  /** Candidate rows for one MATCH expression, in index order (bounded by the
   *  caller's ceiling: the shared reranker owns relevance, not SQLite). */
  memoryFtsSearch(expression: string, limit: number): MemoryFtsRow[] {
    const rows = this.driver.all<Record<string, unknown>>(
      "SELECT rel, line, text, blocked FROM memory_fts WHERE memory_fts MATCH ? LIMIT ?",
      [expression, Math.max(0, Math.floor(limit))],
    );
    return rows.map((row) => ({
      rel: String(row.rel ?? ""),
      line: Number(row.line ?? 0),
      text: String(row.text ?? ""),
      blocked: Number(row.blocked ?? 0) !== 0,
    }));
  }

  /** Rows matching one term expression: the document-frequency input for IDF. */
  memoryFtsMatchCount(expression: string): number {
    return this.driver.get<{ c: number }>("SELECT count(*) AS c FROM memory_fts WHERE memory_fts MATCH ?", [expression])?.c ?? 0;
  }

  // ------------------------------------------------------ memory blocks (v12)

  /** Content token of the handbook the block tables currently mirror (sha256 of
   *  the raw file, see capacity.memoryBlocksToken). Undefined on a store that
   *  was never backfilled: the caller must rebuild, not assume "fresh". */
  memoryBlocksContentHash(): string | undefined {
    return this.metaGet("memory_blocks_content_hash");
  }

  memoryBlocksSyncedAt(): string | undefined {
    return this.metaGet("memory_blocks_synced_at");
  }

  /** Number of mirrored blocks (live AND soft-deleted). The content token alone
   *  cannot prove the mirror is intact: an EMPTY table with a live token means
   *  the rows were lost (self-heal by an older build, manual DELETE), not that
   *  the handbook cites nothing, so the keep-set falls back to the parser and
   *  the backfill rebuilds instead of trusting "fresh" (R4V-1). */
  memoryBlocksCount(): number {
    return this.driver.get<{ c: number }>("SELECT COUNT(*) AS c FROM memory_blocks")?.c ?? 0;
  }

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
  blocksReplace(drafts: readonly MemoryBlockDraft[], opts: { syncedAt: string; contentHash: string }): MemoryBlocksSync {
    const now = opts.syncedAt;
    const existing = new Map(
      this.driver.all<MemoryBlockSqlRow>("SELECT * FROM memory_blocks").map((row) => [row.block_id, row]),
    );
    // Resolve every cited artifact filename -> rollout_key in ONE batched pass
    // (the keep-set bulk lookup pattern): a rowless citation is real evidence
    // (the file is the only copy) and gets the synthetic key "~<filename>".
    const resolved = new Map<string, string>();
    const uniqueCitations = [...new Set(drafts.flatMap((draft) => draft.citations))];
    for (let start = 0; start < uniqueCitations.length; start += 400) {
      const chunk = uniqueCitations.slice(start, start + 400);
      const rows = this.driver.all<{ artifact_filename: string; rollout_key: string }>(
        `SELECT artifact_filename, rollout_key FROM stage1_outputs WHERE artifact_filename IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      for (const row of rows) {
        resolved.set(row.artifact_filename, row.rollout_key);
      }
    }
    // A dangling duplicate header (an invalid handbook the validator rejects,
    // but a hand edit can still produce) would otherwise let the LAST block
    // overwrite the first one's sources and drop live citations from the
    // keep-set. Merge duplicates into one draft: first header wins for
    // identity/flags, citations are unioned.
    const mergedDrafts = new Map<string, MemoryBlockDraft>();
    for (const draft of drafts) {
      const previousDraft = mergedDrafts.get(draft.blockId);
      if (previousDraft === undefined) {
        mergedDrafts.set(draft.blockId, { ...draft, citations: [...draft.citations] });
        continue;
      }
      previousDraft.citations = [...new Set([...previousDraft.citations, ...draft.citations])];
      previousDraft.pinned = previousDraft.pinned || draft.pinned;
      previousDraft.stale = previousDraft.stale || draft.stale;
    }
    const result: MemoryBlocksSync = { inserted: 0, updated: 0, reinforced: 0, softDeleted: 0, sources: 0 };
    const seen = new Set<string>();
    for (const draft of mergedDrafts.values()) {
      seen.add(draft.blockId);
      const previous = existing.get(draft.blockId);
      const pinned = draft.pinned ? 1 : 0;
      const stale = draft.stale ? 1 : 0;
      if (previous === undefined) {
        this.driver.run(
          "INSERT INTO memory_blocks(block_id, task_group, first_seen_at, last_reinforced_at, pinned, stale, content_hash, deleted_at) VALUES (?,?,?,?,?,?,?,NULL)",
          [draft.blockId, draft.taskGroup, now, now, pinned, stale, draft.contentHash],
        );
        result.inserted += 1;
      } else {
        const reinforced = previous.content_hash !== draft.contentHash;
        this.driver.run(
          "UPDATE memory_blocks SET task_group = ?, last_reinforced_at = ?, pinned = ?, stale = ?, content_hash = ?, deleted_at = NULL WHERE block_id = ?",
          [draft.taskGroup, reinforced ? now : previous.last_reinforced_at, pinned, stale, draft.contentHash, draft.blockId],
        );
        result.updated += 1;
        if (reinforced) result.reinforced += 1;
      }
      // R4V-2: a PINNED block's old sources are never dropped by a same-block
      // rewrite. The pin is an explicit user guarantee ("never prune this
      // source") that must outlive whatever citation text the provider wrote;
      // deleting the rows here would make the source a prune candidate on the
      // very next plan. An explicit unpin (draft.pinned = false) restores
      // normal replacement, so a citation that is genuinely gone can drop again.
      if (pinned === 0) {
        this.driver.run("DELETE FROM memory_block_sources WHERE block_id = ?", [draft.blockId]);
      }
      for (const filename of draft.citations) {
        this.driver.run(
          "INSERT OR REPLACE INTO memory_block_sources(block_id, rollout_key, artifact_filename) VALUES (?,?,?)",
          [draft.blockId, resolved.get(filename) ?? `~${filename}`, filename],
        );
        result.sources += 1;
      }
    }
    for (const [blockId, previous] of existing) {
      if (seen.has(blockId) || previous.deleted_at !== null) {
        continue;
      }
      this.driver.run("UPDATE memory_blocks SET deleted_at = ? WHERE block_id = ?", [now, blockId]);
      result.softDeleted += 1;
    }
    this.metaSet("memory_blocks_content_hash", opts.contentHash);
    this.metaSet("memory_blocks_synced_at", now);
    return result;
  }

  /** All hydrated blocks (deleted ones included by default: a soft-deleted
   *  pinned block is still keep evidence). */
  blocksList(options: { includeDeleted?: boolean } = {}): MemoryBlockRow[] {
    const rows = this.driver.all<MemoryBlockSqlRow>(
      options.includeDeleted === false
        ? "SELECT * FROM memory_blocks WHERE deleted_at IS NULL ORDER BY task_group ASC"
        : "SELECT * FROM memory_blocks ORDER BY task_group ASC",
    );
    return rows.map(rowToBlock);
  }

  blockSources(): MemoryBlockSourceRow[] {
    return this.driver
      .all<{ block_id: string; rollout_key: string; artifact_filename: string }>(
        "SELECT block_id, rollout_key, artifact_filename FROM memory_block_sources ORDER BY artifact_filename ASC",
      )
      .map((row) => ({ blockId: row.block_id, rolloutKey: row.rollout_key, artifactFilename: row.artifact_filename }));
  }

  /** The handbook's citation keep-set as mirrored in the block tables:
   *  - `cited`: sources of blocks that are LIVE (not soft-deleted) and NOT
   *    stale. A stale block only ever contributes prune candidates.
   *  - `pinned`: sources of blocks pinned by the handbook header
   *    (`pinned: user`), regardless of live/stale state — a pinned source is
   *    never pruned.
   *  Callers must first prove the table mirrors the current file (content
   *  token); this method deliberately has no freshness check of its own. */
  blockKeepFilenames(): { cited: string[]; pinned: string[] } {
    const pinned = this.driver
      .all<{ artifact_filename: string }>(
        `SELECT DISTINCT s.artifact_filename AS artifact_filename
           FROM memory_block_sources s JOIN memory_blocks b ON b.block_id = s.block_id
          WHERE b.pinned = 1 ORDER BY s.artifact_filename ASC`,
      )
      .map((row) => row.artifact_filename);
    const pinnedSet = new Set(pinned);
    const cited = this.driver
      .all<{ artifact_filename: string }>(
        `SELECT DISTINCT s.artifact_filename AS artifact_filename
           FROM memory_block_sources s JOIN memory_blocks b ON b.block_id = s.block_id
          WHERE b.deleted_at IS NULL AND b.stale = 0 ORDER BY s.artifact_filename ASC`,
      )
      .map((row) => row.artifact_filename)
      .filter((filename) => !pinnedSet.has(filename));
    return { cited, pinned };
  }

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
  purgeArtifactDerivedState(artifactFilenames: readonly string[]): { ftsRows: number; blockSources: number } {
    const names = [...new Set(artifactFilenames.filter((name) => typeof name === "string" && name.length > 0))];
    if (names.length === 0) {
      return { ftsRows: 0, blockSources: 0 };
    }
    let ftsRows = 0;
    let blockSources = 0;
    const chunkSize = 400;
    for (let start = 0; start < names.length; start += chunkSize) {
      const chunk = names.slice(start, start + chunkSize);
      const rels = chunk.map((name) => `rollout_summaries/${name}`);
      this.driver.run(`DELETE FROM memory_fts WHERE rel IN (${rels.map(() => "?").join(",")})`, rels);
      ftsRows += this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
      this.driver.run(
        `DELETE FROM memory_block_sources WHERE artifact_filename IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      blockSources += this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
    }
    this.metaDelete("memory_fts_meta");
    this.metaDelete("memory_blocks_content_hash");
    this.metaDelete("memory_blocks_synced_at");
    return { ftsRows, blockSources };
  }

  // -------------------------------------------------------------- sessions

  /** Close session rows left open by a crashed/terminated process. When `host`
   *  is given, only that host's sessions are closed, so one adapter never
   *  marks another adapter's live sessions as ended. A misspelled host would
   *  silently close nothing (and leak the crashed sessions), so it is rejected.
   *  When `workdir` is given too, only sessions of that project are closed:
   *  multiple harness instances (one per project) share the same data root,
   *  and one instance must never mark another instance's live sessions ended. */
  closeAllSessions(ts: string, host?: string, workdir?: string): void {
    if (host) {
      if (!HOSTS.includes(host as (typeof HOSTS)[number])) {
        throw new Error(`closeAllSessions: unknown host ${JSON.stringify(host)} (expected one of ${HOSTS.join("|")})`);
      }
      if (workdir !== undefined) {
        // Match both explicit workdirs and legacy NULL rows (normalized to
        // the empty string), so a scoped close never silently skips them.
        this.driver.run(
          "UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL AND host = ? AND (workdir = ? OR (workdir IS NULL AND ? = ''))",
          [ts, host, workdir, workdir],
        );
      } else {
        this.driver.run("UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL AND host = ?", [ts, host]);
      }
    } else {
      this.driver.run("UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL", [ts]);
    }
  }

  recordSession(sessionId: string, host: string, workdir: string, ts: string): void {
    this.driver.run(
      `INSERT INTO sessions(session_id, host, workdir, started_at)
       VALUES (?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         host=excluded.host,
         workdir=excluded.workdir,
         started_at=CASE WHEN sessions.ended_at IS NULL THEN sessions.started_at ELSE excluded.started_at END,
         ended_at=NULL`,
      [sessionId, host, workdir, ts],
    );
  }

  endSession(sessionId: string, ts: string): void {
    this.driver.run("UPDATE sessions SET ended_at = ? WHERE session_id = ?", [ts, sessionId]);
  }

  purgeSession(host: string, sessionId: string): number {
    this.driver.run("DELETE FROM sessions WHERE host = ? AND session_id = ?", [host, sessionId]);
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  // ------------------------------------------------------ extraction queue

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
  }): { jobId: string; inserted: boolean } {
    const jobId = randomUUID().replaceAll("-", "");
    const createdAt = input.createdAt ?? new Date().toISOString();
    const provider = input.provider?.trim() || "http";
    if (provider.length > 100) {
      throw new Error("extraction provider name is too long");
    }
    this.driver.run(
      `INSERT OR IGNORE INTO extraction_jobs(
        job_id, idempotency_key, host, provider, session_id, source_event, workdir,
        evidence_ref, content_hash, snapshot_json, attempts, next_attempt_at,
        lease_until, claim_token, status, last_error, created_at, completed_at
      ) VALUES (?,?,?,?,?,?,?,?,?, ?,0,?,NULL,NULL,'pending',NULL,?,NULL)`,
      [
        jobId,
        input.idempotencyKey,
        input.host,
        provider,
        input.sessionId,
        input.sourceEvent,
        input.workdir,
        input.evidenceRef,
        input.contentHash,
        input.snapshotJson,
        createdAt,
        createdAt,
      ],
    );
    const row = this.driver.get<{ job_id: string }>(
      "SELECT job_id FROM extraction_jobs WHERE idempotency_key = ?",
      [input.idempotencyKey],
    );
    if (!row) {
      throw new Error("failed to persist extraction job");
    }
    return { jobId: row.job_id, inserted: row.job_id === jobId };
  }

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
  extractionClaim(provider: string, now = new Date().toISOString(), leaseMs = 120_000): ExtractionJobRow | undefined {
    const normalizedProvider = provider.trim();
    if (!normalizedProvider) {
      throw new Error("extraction provider is required for claim");
    }
    let claimed: ExtractionJobRow | undefined;
    const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
    this.withTransaction(() => {
      // Global running cap for this provider (codex CONCURRENCY_LIMIT,
      // enforced at claim time in SQL). Live processing leases count against
      // it; expired leases free their slot for a reclaiming worker. When the
      // cap is reached the claim returns undefined immediately and leaves the
      // jobs for a later drain instead of running beyond the limit.
      const running = this.driver.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM extraction_jobs
         WHERE provider = ? AND status = 'processing'
           AND (lease_until IS NULL OR lease_until > ?)`,
        [normalizedProvider, now],
      );
      if ((running?.n ?? 0) >= MAX_RUNNING_EXTRACTIONS) {
        return;
      }
      for (;;) {
        const row = this.driver.get<ExtractionJobSqlRow>(
          `SELECT * FROM extraction_jobs
           WHERE provider = ? AND next_attempt_at <= ?
             AND (
               status = 'pending'
               OR (status = 'processing' AND (lease_until IS NULL OR lease_until <= ?))
             )
           ORDER BY next_attempt_at ASC, created_at ASC
           LIMIT 1`,
          [normalizedProvider, now, now],
        );
        if (!row) {
          return;
        }
        const superseded = this.driver.get<{ job_id: string }>(
          `SELECT job_id FROM extraction_jobs
           WHERE host=? AND session_id=? AND created_at > ?
             AND status IN ('pending','processing','completed','blocked')
             AND (source_event='session_end' OR source_event=?)
           LIMIT 1`,
          [row.host, row.session_id, row.created_at, row.source_event],
        );
        if (superseded) {
          this.driver.run(
            `UPDATE extraction_jobs
             SET status='completed', lease_until=NULL, claim_token=NULL,
                 last_error='superseded by newer checkpoint', completed_at=?
             WHERE job_id=? AND status IN ('pending','processing')`,
            [now, row.job_id],
          );
          continue;
        }
        const claimToken = randomUUID();
        this.driver.run(
          `UPDATE extraction_jobs
           SET status='processing', attempts=attempts+1, lease_until=?, claim_token=?, last_error=NULL
           WHERE job_id=?`,
          [leaseUntil, claimToken, row.job_id],
        );
        const updated = this.driver.get<ExtractionJobSqlRow>(
          "SELECT * FROM extraction_jobs WHERE job_id = ?",
          [row.job_id],
        );
        if (updated) {
          claimed = rowToExtractionJob(updated);
        }
        return;
      }
    });
    return claimed;
  }

  extractionComplete(jobId: string, completedAt = new Date().toISOString(), expectedClaimToken?: string | null, retentionDays = 30): boolean {
    const result = expectedClaimToken === undefined
      ? (() => {
        this.driver.run(
          `UPDATE extraction_jobs
           SET status='completed', lease_until=NULL, claim_token=NULL, last_error=NULL, completed_at=?
           WHERE job_id=? AND status='processing'`,
          [completedAt, jobId],
        );
        return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
      })()
      : (() => {
        this.driver.run(
          `UPDATE extraction_jobs
           SET status='completed', lease_until=NULL, claim_token=NULL, last_error=NULL, completed_at=?
           WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
          [completedAt, jobId, expectedClaimToken, completedAt],
        );
        return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
      })();
    if (result) {
      this.extractionPruneCompleted(completedAt, retentionDays);
    }
    return result;
  }

  /** Put ready work into a non-retrying configuration wait state. Missing
   * credentials are not a model attempt and must not consume dead-letter
   * budget. A later configured worker reactivates the provider queue. */
  extractionBlockProvider(provider: string, error: string, now = new Date().toISOString()): number {
    this.driver.run(
      `UPDATE extraction_jobs
       SET status='blocked', lease_until=NULL, claim_token=NULL, last_error=?
       WHERE provider=? AND (
         status='pending'
         OR (status='processing' AND (lease_until IS NULL OR lease_until <= ?))
       )`,
      [error.slice(0, 2000), provider, now],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  extractionUnblockProvider(provider: string, now = new Date().toISOString()): number {
    this.driver.run(
      `UPDATE extraction_jobs
       SET status='pending', next_attempt_at=?, lease_until=NULL,
           claim_token=NULL, last_error=NULL, completed_at=NULL
       WHERE provider=? AND status='blocked'`,
      [now, provider],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  /** Requeue dead jobs that a pre-repair injection-policy rejection killed.
   *  The reply parser now drops the false-positive lines and stages the
   *  rollout, so those rejections are recoverable; only the recorded error
   *  class is revived — every other dead letter stays dead. */
  extractionRequeuePolicyRejected(provider: string, now = new Date().toISOString()): number {
    this.driver.run(
      `UPDATE extraction_jobs
       SET status='pending', attempts=0, next_attempt_at=?, lease_until=NULL,
           claim_token=NULL, last_error=NULL, completed_at=NULL
       WHERE provider=? AND status='dead'
         AND last_error LIKE '%rejected by injection policy%'`,
      [now, provider],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  /** Handle configuration disappearing after a worker claimed a job. Undo
   * the claim's attempt increment while retaining normal lease fencing. */
  extractionBlockClaim(
    jobId: string,
    claimToken: string,
    error: string,
    now = new Date().toISOString(),
  ): boolean {
    this.driver.run(
      `UPDATE extraction_jobs
       SET status='blocked', attempts=CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
           lease_until=NULL, claim_token=NULL, last_error=?
       WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
      [error.slice(0, 2000), jobId, claimToken, now],
    );
    return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
  }

  /** Mark a failed attempt. Attempts are counted when claimed, so reaching
   *  maxAttempts moves the job to dead-letter instead of retrying forever.
   *  Codex stage-1 parity: fixed 1h retry delay and a 3-attempt budget (codex
   *  `retry_remaining = 3` + `JOB_RETRY_DELAY_SECONDS = 3600`). */
  extractionFail(
    jobId: string,
    error: string,
    maxAttempts = 3,
    now = new Date().toISOString(),
    expectedClaimToken?: string | null,
  ): { status: ExtractionJobStatus | "fenced"; nextAttemptAt: string | null } {
    const row = expectedClaimToken === undefined
      ? this.driver.get<{ attempts: number }>(
        "SELECT attempts FROM extraction_jobs WHERE job_id = ? AND status='processing'",
        [jobId],
      )
      : this.driver.get<{ attempts: number }>(
        "SELECT attempts FROM extraction_jobs WHERE job_id = ? AND status='processing' AND claim_token=? AND lease_until > ?",
        [jobId, expectedClaimToken, now],
      );
    if (!row) {
      return { status: expectedClaimToken === undefined ? "dead" : "fenced", nextAttemptAt: null };
    }
    const detail = error.slice(0, 2000);
    if (row.attempts >= maxAttempts) {
      if (expectedClaimToken === undefined) {
        this.driver.run(
          "UPDATE extraction_jobs SET status='dead', lease_until=NULL, claim_token=NULL, last_error=?, completed_at=? WHERE job_id=?",
          [detail, now, jobId],
        );
      } else {
        this.driver.run(
          "UPDATE extraction_jobs SET status='dead', lease_until=NULL, claim_token=NULL, last_error=?, completed_at=? WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?",
          [detail, now, jobId, expectedClaimToken, now],
        );
        if ((this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) === 0) {
          return { status: "fenced", nextAttemptAt: null };
        }
      }
      this.extractionPruneDead(now);
      return { status: "dead", nextAttemptAt: null };
    }
    const delayMs = 60 * 60_000;
    const nextAttemptAt = new Date(Date.parse(now) + delayMs).toISOString();
    if (expectedClaimToken === undefined) {
      this.driver.run(
        `UPDATE extraction_jobs
         SET status='pending', lease_until=NULL, claim_token=NULL, last_error=?, next_attempt_at=?
         WHERE job_id=?`,
        [detail, nextAttemptAt, jobId],
      );
    } else {
      this.driver.run(
        `UPDATE extraction_jobs
         SET status='pending', lease_until=NULL, claim_token=NULL, last_error=?, next_attempt_at=?
         WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
        [detail, nextAttemptAt, jobId, expectedClaimToken, now],
      );
      if ((this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) === 0) {
        return { status: "fenced", nextAttemptAt: null };
      }
    }
    return { status: "pending", nextAttemptAt };
  }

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
  extractionRelease(
    jobId: string,
    error: string,
    claimToken: string,
    now = new Date().toISOString(),
  ): boolean {
    const detail = error.slice(0, 2000);
    const nextAttemptAt = new Date(Date.parse(now) + 60_000).toISOString();
    this.driver.run(
      `UPDATE extraction_jobs
       SET status='pending', lease_until=NULL, claim_token=NULL, last_error=?, next_attempt_at=?,
           attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END
       WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
      [detail, nextAttemptAt, jobId, claimToken, now],
    );
    return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
  }

  extractionList(status?: ExtractionJobStatus): ExtractionJobRow[] {
    const rows = status
      ? this.driver.all<ExtractionJobSqlRow>(
        "SELECT * FROM extraction_jobs WHERE status=? ORDER BY created_at ASC",
        [status],
      )
      : this.driver.all<ExtractionJobSqlRow>("SELECT * FROM extraction_jobs ORDER BY created_at ASC");
    return rows.map(rowToExtractionJob);
  }

  /** Check the fencing token and unexpired lease immediately before a worker
   * writes a model result. This is intentionally separate from completion so
   * the caller can keep the stage upsert and queue acknowledgement in one
   * transaction. */
  extractionLeaseOwned(jobId: string, claimToken: string, now = new Date().toISOString()): boolean {
    return Boolean(this.driver.get<{ job_id: string }>(
      `SELECT job_id FROM extraction_jobs
       WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
      [jobId, claimToken, now],
    ));
  }

  /** Extend an active claim while a provider is still running. A takeover
   * changes the token, so an old worker can never renew the new worker's lease. */
  extractionRenew(jobId: string, claimToken: string, now = new Date().toISOString(), leaseMs = 120_000): boolean {
    const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
    this.driver.run(
      `UPDATE extraction_jobs SET lease_until=?
       WHERE job_id=? AND status='processing' AND claim_token=? AND lease_until > ?`,
      [leaseUntil, jobId, claimToken, now],
    );
    return (this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0) > 0;
  }

  /** Move dead-letter jobs back to the ready queue after an operator has
   *  inspected/fixed the provider problem. The optional id makes the CLI
   *  usable both for one known failure and for a bounded bulk retry. */
  extractionRequeueDead(jobId?: string): number {
    const now = new Date().toISOString();
    if (jobId) {
      this.driver.run(
        `UPDATE extraction_jobs
         SET status='pending', attempts=0, next_attempt_at=?, lease_until=NULL,
             claim_token=NULL, last_error=NULL, completed_at=NULL
         WHERE job_id=? AND status='dead'`,
        [now, jobId],
      );
    } else {
      this.driver.run(
        `UPDATE extraction_jobs
         SET status='pending', attempts=0, next_attempt_at=?, lease_until=NULL,
             claim_token=NULL, last_error=NULL, completed_at=NULL
         WHERE status='dead'`,
        [now],
      );
    }
    const row = this.driver.get<{ c: number }>("SELECT changes() AS c");
    return row?.c ?? 0;
  }

  extractionPendingCount(): number {
    const row = this.driver.get<{ c: number }>(
      "SELECT count(*) AS c FROM extraction_jobs WHERE status IN ('pending','processing','blocked')",
    );
    return row?.c ?? 0;
  }

  /** Bound terminal queue growth without touching pending, processing,
   * blocked, or dead-letter work. */
  extractionPruneCompleted(now = new Date().toISOString(), retentionDays = 30, maxRows = 10_000): number {
    const parsedNow = Date.parse(now);
    const cutoff = new Date((Number.isFinite(parsedNow) ? parsedNow : Date.now()) - retentionDays * 86_400_000).toISOString();
    this.driver.run(
      `DELETE FROM extraction_jobs
       WHERE status='completed' AND (
         (completed_at IS NOT NULL AND completed_at < ?)
         OR job_id IN (
           SELECT job_id FROM extraction_jobs
           WHERE status='completed'
           ORDER BY completed_at DESC, created_at DESC, job_id DESC
           LIMIT -1 OFFSET ?
         )
       )`,
      [cutoff, Math.max(0, Math.floor(maxRows))],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  /** Dead letters remain operator-visible longer than successful work, but a
   * broken unattended provider cannot grow the database forever. */
  extractionPruneDead(now = new Date().toISOString(), retentionDays = 90, maxRows = 1_000): number {
    const parsedNow = Date.parse(now);
    const cutoff = new Date((Number.isFinite(parsedNow) ? parsedNow : Date.now()) - retentionDays * 86_400_000).toISOString();
    this.driver.run(
      `DELETE FROM extraction_jobs
       WHERE status='dead' AND (
         (completed_at IS NOT NULL AND completed_at < ?)
         OR job_id IN (
           SELECT job_id FROM extraction_jobs
           WHERE status='dead'
           ORDER BY completed_at DESC, created_at DESC, job_id DESC
           LIMIT -1 OFFSET ?
         )
       )`,
      [cutoff, Math.max(0, Math.floor(maxRows))],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  /** Return the next time this provider needs a worker wake-up. Pending jobs
   * use their backoff time; processing jobs use their lease expiry so a
   * restarted worker can reclaim a crashed attempt without a new harness event. */
  extractionNextWakeAt(provider?: string): string | undefined {
    const row = provider === undefined
      ? this.driver.get<{ next_at: string | null }>(
        `SELECT MIN(CASE WHEN status='pending' THEN next_attempt_at ELSE lease_until END) AS next_at
         FROM extraction_jobs WHERE status='pending' OR status='processing'`,
      )
      : this.driver.get<{ next_at: string | null }>(
        `SELECT MIN(CASE WHEN status='pending' THEN next_attempt_at ELSE lease_until END) AS next_at
         FROM extraction_jobs WHERE provider=? AND (status='pending' OR status='processing')`,
        [provider],
      );
    return row?.next_at ?? undefined;
  }

  purgeExtractionJobs(host: string, sessionId: string): number {
    this.driver.run("DELETE FROM extraction_jobs WHERE host = ? AND session_id = ?", [host, sessionId]);
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  // ----------------------------------------------------- consolidation lease

  /** Acquire/renew an expiring workspace lease. All decisions occur in a
   *  write transaction, so two processes cannot both become the writer. */
  consolidationAcquire(
    leaseKey: string,
    owner: string,
    now = new Date().toISOString(),
    leaseMs = 900_000,
  ): boolean {
    const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
    let acquired = false;
    this.withTransaction(() => {
      const current = this.driver.get<{ owner: string; lease_until: string }>(
        "SELECT owner, lease_until FROM consolidation_leases WHERE lease_key=?",
        [leaseKey],
      );
      if (!current || current.owner === owner || current.lease_until <= now) {
        this.driver.run(
          `INSERT INTO consolidation_leases(lease_key, owner, lease_until, acquired_at)
           VALUES (?,?,?,?)
           ON CONFLICT(lease_key) DO UPDATE SET owner=excluded.owner,
             lease_until=excluded.lease_until, acquired_at=excluded.acquired_at`,
          [leaseKey, owner, leaseUntil, now],
        );
        acquired = true;
      }
    });
    return acquired;
  }

  consolidationRenew(
    leaseKey: string,
    owner: string,
    now = new Date().toISOString(),
    leaseMs = 900_000,
  ): boolean {
    const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
    let renewed = false;
    this.withTransaction(() => {
      this.driver.run(
        "UPDATE consolidation_leases SET lease_until=? WHERE lease_key=? AND owner=?",
        [leaseUntil, leaseKey, owner],
      );
      const row = this.driver.get<{ owner: string }>("SELECT owner FROM consolidation_leases WHERE lease_key=?", [leaseKey]);
      renewed = row?.owner === owner;
    });
    return renewed;
  }

  /** Read-only lease probe used by the lifecycle GC: a live lease means
   *  another process may be consolidating this store right now. */
  consolidationLeaseActive(leaseKey: string, now = new Date().toISOString()): boolean {
    const row = this.driver.get<{ lease_until: string }>(
      "SELECT lease_until FROM consolidation_leases WHERE lease_key=?",
      [leaseKey],
    );
    return row != null && row.lease_until > now;
  }

  consolidationRelease(leaseKey: string, owner: string): boolean {
    let released = false;
    this.withTransaction(() => {
      this.driver.run("DELETE FROM consolidation_leases WHERE lease_key=? AND owner=?", [leaseKey, owner]);
      released = !this.driver.get<{ owner: string }>("SELECT owner FROM consolidation_leases WHERE lease_key=?", [leaseKey]);
    });
    return released;
  }

  // ---------------------------------------------------------------- audit

  audit(action: string, ns: string, detail: string, options: { busyTimeoutMs?: number } = {}): void {
    const safeAction = stripLineControls(redactSecrets(action).text).slice(0, 200);
    const safeNs = stripLineControls(redactSecrets(ns).text).slice(0, 500);
    const safeDetail = stripLineControls(redactSecrets(detail).text).slice(0, 4000);
    // A fail-soft diagnostic write (the derived-index fallback) must not wait
    // out the 20s write budget while another process holds the lock: the audit
    // is best-effort, the search has already degraded.
    const bounded = options.busyTimeoutMs !== undefined;
    if (bounded) this.driver.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs)}`);
    try {
      this.driver.run("INSERT INTO audit(ts, action, ns, detail) VALUES (?,?,?,?)", [
        new Date().toISOString(),
        safeAction,
        safeNs,
        safeDetail,
      ]);
      const rowid = this.driver.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id ?? 0;
      if (rowid > 0 && rowid % 256 === 0) {
        this.auditPrune();
      }
    } finally {
      if (bounded) this.driver.exec(`PRAGMA busy_timeout = ${String(WRITE_BUSY_TIMEOUT_MS)}`);
    }
  }

  auditRecent(limit = 20): SqlRow[] {
    return this.driver.all<SqlRow>(
      "SELECT ts, action, ns, detail FROM audit ORDER BY rowid DESC LIMIT ?",
      [limit],
    );
  }

  auditCount(): number {
    const row = this.driver.get<{ c: number }>("SELECT count(*) AS c FROM audit");
    return row?.c ?? 0;
  }

  /** Keep diagnostics useful without allowing unattended hook traffic to grow
   * the audit table forever. Automatic pruning runs every 256 inserts, so the
   * steady-state table is bounded by maxRows + 255. */
  auditPrune(maxRows = 20_000): number {
    this.driver.run(
      `DELETE FROM audit WHERE rowid IN (
         SELECT rowid FROM audit ORDER BY rowid DESC LIMIT -1 OFFSET ?
       )`,
      [Math.max(0, Math.floor(maxRows))],
    );
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  purgeAuditMatches(values: string[]): number {
    const terms = values.map((value) => value.trim()).filter(Boolean);
    if (!terms.length) {
      return 0;
    }
    let removed = 0;
    let cursor = 0;
    while (true) {
      const rows = this.driver.all<{ rowid: number; ns: string | null; detail: string | null }>(
        "SELECT rowid, ns, detail FROM audit WHERE rowid > ? ORDER BY rowid LIMIT 1000",
        [cursor],
      );
      if (!rows.length) {
        break;
      }
      cursor = rows[rows.length - 1]?.rowid ?? cursor;
      const ids = rows
        .filter((row) => terms.some((value) => row.ns === value || containsBoundedAuditReference(row.detail ?? "", value)))
        .map((row) => row.rowid);
      // Stay below SQLite's parameter limit even for a long-lived audit store.
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset, offset + 500);
        this.driver.run(`DELETE FROM audit WHERE rowid IN (${batch.map(() => "?").join(",")})`, batch);
        removed += this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
      }
    }
    return removed;
  }

  purgeAuditExact(values: string[]): number {
    const terms = values.map((value) => value.trim()).filter(Boolean);
    if (!terms.length) {
      return 0;
    }
    const clauses = terms.flatMap(() => ["ns = ?", "detail = ?"]);
    const params = terms.flatMap((value) => [value, value]);
    this.driver.run(`DELETE FROM audit WHERE ${clauses.join(" OR ")}`, params);
    return this.driver.get<{ c: number }>("SELECT changes() AS c")?.c ?? 0;
  }

  metaGet(key: string): string | undefined {
    return this.driver.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])?.value;
  }

  /** Remove one meta row: used to clear a one-shot marker (e.g. the last
   *  automatic-consolidation failure) once it no longer applies. */
  metaDelete(key: string): void {
    this.driver.run("DELETE FROM meta WHERE key = ?", [key]);
  }

  metaSet(key: string, value: string): void {
    this.driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", [key, value]);
  }

  // ------------------------------------------- generation recovery helpers

  /** The committed file generation published by the last successful commit:
   * the generation id whose database transaction won, and the monotonic
   * sequence that makes a stale manifest detectable (recovery S1). A store
   * that never committed (or a pre-seq store) reports seq 0. */
  consolidationGeneration(): { id?: string; seq: number } {
    const id = this.metaGet("consolidation_generation");
    const rawSeq = this.metaGet("consolidation_generation_seq");
    const seq = rawSeq !== undefined && /^\d+$/.test(rawSeq) ? Number.parseInt(rawSeq, 10) : 0;
    return {
      ...(id !== undefined && id !== "" ? { id } : {}),
      seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0,
    };
  }

  /** Owner of the live (unexpired) consolidation lease, or undefined when free.
   *  Recovery uses this fence: a manifest whose owner still holds a live lease
   *  must never be touched, and the apply path revalidates its own owner. */
  consolidationLeaseOwner(leaseKey: string, now = new Date().toISOString()): string | undefined {
    const row = this.driver.get<{ owner: string; lease_until: string }>(
      "SELECT owner, lease_until FROM consolidation_leases WHERE lease_key=?",
      [leaseKey],
    );
    // `get()` returns null on bun:sqlite and undefined on node:sqlite when
    // there is no row (P2-1: `!== undefined` dereferenced null and threw a
    // TypeError on every driver without a lease row).
    return row != null && row.lease_until > now ? row.owner : undefined;
  }

  rawAll<T = SqlRow>(sql: string, params?: unknown[]): T[] {
    return this.driver.all<T>(sql, params);
  }

  close(): void {
    this.driver.close();
  }
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function withinWindow(iso: string, cutoff: string): boolean {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= Date.parse(cutoff);
}

function checkpointRankFor(sourceEvent: string): number {
  if (sourceEvent === "session_end") {
    return 2;
  }
  if (sourceEvent === "idle" || sourceEvent === "stop" || sourceEvent === "post_compact") {
    return 1;
  }
  return 0;
}

/** Exponential backoff between busy retries (250/500/1000ms); null means the
 *  retry budget is exhausted and the busy error should propagate. */
function busyRetryWaitMs(attempt: number): number | null {
  const waits = [250, 500, 1000];
  return attempt < waits.length ? waits[attempt] ?? 1000 : null;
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
export function addMissingColumns(
  driver: DbDriver,
  table: string,
  columns: ReadonlyArray<{ name: string; ddl: string }>,
): void {
  const before = new Set(driver.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
  if (columns.every((column) => before.has(column.name))) {
    return;
  }
  driver.exec("BEGIN IMMEDIATE");
  try {
    const existing = new Set(driver.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
    for (const column of columns) {
      if (existing.has(column.name)) {
        continue;
      }
      try {
        driver.exec(column.ddl);
      } catch (err) {
        const now = new Set(driver.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
        if (!now.has(column.name)) {
          throw err;
        }
      }
      existing.add(column.name);
    }
    driver.exec("COMMIT");
  } catch (err) {
    try {
      driver.exec("ROLLBACK");
    } catch {
      void 0;
    }
    throw err;
  }
}

/** Wait bound for another process's migration lock. A migration is a small
 *  store copy plus a handful of DDL statements; a wait longer than this means
 *  the holder is wedged, and failing the open is better than hanging a tool
 *  call forever. */
const MIGRATION_LOCK_WAIT_MS = 60_000;
const MIGRATION_LOCK_POLL_MS = 25;
/** A lock older than this belongs to a crashed/misbehaving holder: steal it.
 *  Live-holder detection (pid) is the normal path; this is the backstop for a
 *  reused pid or a lock written by a process we cannot signal. */
const MIGRATION_LOCK_STALE_MS = 10 * 60_000;
/** Grace for a lock file whose pid cannot be read yet (the holder is between
 *  create and write): a just-created lock must never be stolen in that window. */
const MIGRATION_LOCK_UNREADABLE_GRACE_MS = 5_000;

/** Can the recorded lock holder still be running? ESRCH means gone; EPERM means
 *  alive but not signalable. */
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Identity of the lock file as one thief observed it. A stale lock is only
 *  removed while this identity is unchanged, so the thief cannot delete a FRESH
 *  lock that another thief created between the staleness probe and the unlink. */
function migrationLockIdentity(lockPath: string): string | undefined {
  try {
    const stat = statSync(lockPath);
    return `${String(stat.ino)}:${String(stat.mtimeMs)}:${String(stat.size)}`;
  } catch {
    return undefined;
  }
}

interface MigrationLockVerdict {
  stale: boolean;
  /** Identity of the file whose staleness was judged; undefined when it
   *  vanished before the probe could stat it. */
  identity?: string;
}

function migrationLockIsStale(lockPath: string): MigrationLockVerdict {
  let mtimeMs: number;
  let identity: string;
  try {
    const stat = statSync(lockPath);
    mtimeMs = stat.mtimeMs;
    identity = `${String(stat.ino)}:${String(stat.mtimeMs)}:${String(stat.size)}`;
  } catch {
    return { stale: true };
  }
  const ageMs = Date.now() - mtimeMs;
  if (ageMs > MIGRATION_LOCK_STALE_MS) {
    return { stale: true, identity };
  }
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    if (typeof raw.pid === "number") {
      return { stale: !processAlive(raw.pid), identity };
    }
  } catch {
    // unreadable/empty: the holder is between create and write
  }
  return { stale: ageMs > MIGRATION_LOCK_UNREADABLE_GRACE_MS, identity };
}

/** Run `work` while holding the store's cross-process migration lock (R4V-3).
 *  O_EXCL creation is the mutex; a live holder is waited on (bounded), a dead
 *  one is stolen, and the lock is always released in `finally`. Only the
 *  v11 -> v12 migration path takes it: a healthy v12 open keeps its fast,
 *  state/-free path. */
function withMigrationLock<T>(root: string, work: () => T): T {
  const lockPath = migrationLockPath(root);
  const deadline = Date.now() + MIGRATION_LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
    const verdict = migrationLockIsStale(lockPath);
    if (verdict.stale) {
      // Steal only the exact file that was judged stale.
      if (verdict.identity === undefined || migrationLockIdentity(lockPath) === verdict.identity) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another waiter removed it first: retry the O_EXCL create
        }
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `store migration is still running in another process after ${String(MIGRATION_LOCK_WAIT_MS)}ms (lock ${relative(root, lockPath)}); retry the operation`,
      );
    }
    sleep(MIGRATION_LOCK_POLL_MS);
  }
  try {
    return work();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // released by the stale-steal path already
    }
  }
}

function readSchemaVersion(driver: DbDriver): { version: string | undefined; current: number } {
  const version = driver.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value;
  return { version, current: typeof version === "string" && /^\d+$/.test(version) ? Number(version) : 1 };
}

/** The v12 objects whose ABSENCE means the store lost v12 (downgrade, manual
 *  drop); any missing one is recreated by the additive repair below. */
const V12_OBJECT_NAMES = ["memory_blocks", "memory_block_sources", "memory_fts"] as const;

/** Meta keys DERIVED from the v12 objects. They must not survive a recreation of
 *  the object they describe: an empty table plus a live content token reads as
 *  "fresh mirror with no citations", which drops every citation's retention
 *  protection and (for FTS) blocks the rebuild as up to date (R4V-1). */
const V12_DERIVED_META_KEYS = ["memory_blocks_content_hash", "memory_blocks_synced_at", "memory_fts_meta"] as const;

/** Audit action recorded once per completed v12 self-heal (R4V-P2): the
 *  additive repair is a schema write, so operators get one bounded row naming
 *  the recreated objects and the lock the repair ran under. */
const V12_REPAIR_AUDIT_ACTION = "migration.v12_repair";

/** P2-5: raised by the v12 self-heal when its in-transaction probe finds a
 *  missing object while the cross-process migration lock is NOT held (a
 *  concurrent external DROP landed after migrate()'s lock-free pre-filter).
 *  migrateStore catches it and re-runs the whole pass under withMigrationLock.
 *  It is raised BEFORE BEGIN IMMEDIATE, i.e. with no transaction open on this
 *  connection, so taking the lock from the catch cannot deadlock on our own
 *  connection; it never escapes the migration. */
class MigrationNeedsLock extends Error {
  constructor() {
    super("store lost a v12 object after the lock-free probe; re-running under the migration lock");
  }
}

/** Test seam (P2-5): called immediately before the v12 missing-object probe
 *  with whether the cross-process migration lock is held. It exists only so a
 *  unit test can simulate a concurrent external DROP landing between
 *  migrate()'s lock-free pre-filter and this probe (the window is otherwise
 *  microseconds wide and not reachable from a test). Shipped code never sets
 *  it, and it is not part of the supported api.ts surface.
 *  @internal Test-only hook; production behavior must not depend on it. */
export const migrationTestSeam: {
  beforeV12RepairProbe?: (driver: DbDriver, context: { lockHeld: boolean }) => void;
} = {};

function missingV12Objects(driver: DbDriver): string[] {
  const existing = new Set(
    driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((row) => row.name),
  );
  return V12_OBJECT_NAMES.filter((name) => !existing.has(name));
}

function clearDerivedV12Meta(driver: DbDriver): void {
  for (const key of V12_DERIVED_META_KEYS) {
    driver.run("DELETE FROM meta WHERE key = ?", [key]);
  }
}

/** Audit one migration outcome. The audit table is best-effort evidence: a
 *  failed insert must never turn a completed migration into a failed open, and
 *  a failed migration into an unreadable error. */
function recordMigrationAudit(driver: DbDriver, action: string, detail: string): void {
  try {
    driver.run("INSERT INTO audit(ts, action, ns, detail) VALUES (?,?,?,?)", [
      new Date().toISOString(),
      action,
      "index.sqlite",
      detail.slice(0, 300),
    ]);
  } catch {
    // diagnostics only
  }
}

function removeSnapshotOnFailure(snapshotPath: string): string {
  try {
    unlinkSync(snapshotPath);
    return ", snapshot removed";
  } catch (err) {
    return `, snapshot cleanup failed (${String(err).slice(0, 120)})`;
  }
}

function migrate(driver: DbDriver, dbPath: string): void {
  const { version, current } = readSchemaVersion(driver);
  if (version !== undefined && current < 12) {
    // R4V-3: a v11 -> v12 open copies the whole database and then switches the
    // schema; two processes doing that concurrently each produce a snapshot and
    // race the DDL (VACUUM INTO re-prepares the source schema and fails with
    // "table ... already exists", or the same-millisecond stamp collides on the
    // copy target). The lock makes snapshot + DDL one critical section, and the
    // version is re-read INSIDE it so the loser becomes a no-op instead of
    // writing a second "pre-v12" image of an already-migrated store.
    withMigrationLock(dirname(dbPath), () => migrateStore(driver, dbPath, true));
    return;
  }
  // R4V-P2: an ALREADY-v12 store can lose a v12 object (downgrade, manual
  // drop) and self-heals additively. The repair is a schema write, so it takes
  // the same cross-process lock as the migration: without it two processes
  // that both saw the object missing would each clear the derived meta
  // (blocking an FTS rebuild the winner already made fresh) and race the
  // DDL. The probe below is a cheap pre-filter; migrateStore re-reads both the
  // version and the missing-object set INSIDE the lock, so a process that
  // waited for a winner's heal becomes a no-op. The lock is never taken twice
  // on one open: the v11 branch above returns.
  if (version !== undefined && current >= 12 && missingV12Objects(driver).length > 0) {
    withMigrationLock(dirname(dbPath), () => migrateStore(driver, dbPath, true));
    return;
  }
  // P2-5: the probe above is only a pre-filter; migrateSchema probes the same
  // object set again inside its write transaction, and a concurrent external
  // DROP can land between the two reads. The fast path therefore passes
  // lockHeld=false: if the second probe finds a missing object, migrateStore
  // re-runs this whole pass under withMigrationLock instead of repairing
  // without the lock.
  migrateStore(driver, dbPath, false);
}

function migrateStore(driver: DbDriver, dbPath: string, lockHeld: boolean): void {
  const { version, current } = readSchemaVersion(driver);
  let snapshotPath: string | undefined;
  try {
    // v12 (Track B/B3): the pre-v12 snapshot is the FIRST migration step,
    // before any v12 object is created or ALTERed, so state/snap holds a true
    // pre-migration database. A failure aborts the open: the store stays at its
    // previous version instead of migrating without a rollback path. (A fresh
    // store has no version row and nothing to roll back to; a store another
    // process already migrated while we waited for the lock needs no image.)
    if (version !== undefined && current < 12) {
      snapshotPath = backupPreV12Snapshot(driver, dbPath, current);
    }
    migrateSchema(driver, current, lockHeld);
  } catch (err) {
    // P2-5: the lock-free pass discovered a v12 object missing only at the
    // in-transaction probe (an external concurrent DROP after the pre-filter).
    // The sentinel is raised before BEGIN, so nothing was written and no
    // transaction is open: re-run the whole pass under the migration lock.
    // The re-read version/object set makes a winner's heal a no-op.
    if (err instanceof MigrationNeedsLock) {
      withMigrationLock(dirname(dbPath), () => migrateStore(driver, dbPath, true));
      return;
    }
    // R4V-P1: a failing migration must not leave (or accumulate) whole-database
    // copies behind on every retry. Remove THIS attempt's image and leave an
    // audit trail of both the failure and the cleanup.
    let cleanup = "";
    try {
      cleanup = snapshotPath === undefined ? "" : removeSnapshotOnFailure(snapshotPath);
    } catch {
      cleanup = ", snapshot cleanup failed";
    }
    // P1-1: a busy failure means another writer still holds the store, so the
    // failure-audit INSERT would spend a SECOND full busy budget (20s) on top
    // of the wait that just failed. Nothing was committed (the failed
    // transaction rolled back) and a busy open is retryable, so skip the
    // diagnostics row instead of stalling the caller twice.
    if (!isSqliteBusyError(err)) {
      recordMigrationAudit(
        driver,
        "migration.failed",
        `from=v${String(current)}${cleanup}: ${String(err instanceof Error ? err.message : err)}`,
      );
    }
    throw err;
  }
  if (snapshotPath !== undefined) {
    // Retention and the success audit are diagnostics: neither may turn a
    // committed migration into a failed open.
    try {
      const removed = pruneMigrationSnapshots(dirname(dbPath));
      recordMigrationAudit(
        driver,
        "migration.v12",
        `from=v${String(current)}, snapshot=${relative(dirname(dbPath), snapshotPath)}${removed.length > 0 ? `, pruned=${String(removed.length)}` : ""}`,
      );
    } catch {
      // best effort
    }
  }
}

function migrateSchema(driver: DbDriver, current: number, lockHeld: boolean): void {
  if (current < 5) {
    // v5: the v2 pipeline replaces the §-entry store (entries/fts) and the
    // curate bookkeeping (contradictions) with stage1_outputs + ad_hoc_notes.
    // The old tables are dropped rather than renamed: no code reads them
    // anymore and the md truth they indexed no longer exists.
    try {
      driver.exec("DROP TABLE IF EXISTS entries");
      driver.exec("DROP TABLE IF EXISTS fts");
      driver.exec("DROP TABLE IF EXISTS contradictions");
    } catch {
      void 0;
    }
    driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '5')");
  }
  if (current < 6) {
    // v6: durable, idempotent extraction checkpoints with leases and retry
    // state. The table is also created by BASE for fresh stores.
    driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '6')");
  }
  if (current < 7) {
    // v7: workspace-scoped consolidation lease prevents concurrent curators
    // from planning against the same snapshot and silently overwriting one
    // another. BASE creates the table for new stores; this bumps legacy ones.
    driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '7')");
  }
  const stageColumns = new Set(driver.all<{ name: string }>("PRAGMA table_info(stage1_outputs)").map((row) => row.name));
  const repairV8 = current < 8 || !stageColumns.has("artifact_id") || !stageColumns.has("artifact_filename");
  if (repairV8) {
    addMissingColumns(driver, "stage1_outputs", [
      { name: "artifact_id", ddl: "ALTER TABLE stage1_outputs ADD COLUMN artifact_id TEXT" },
      { name: "artifact_filename", ddl: "ALTER TABLE stage1_outputs ADD COLUMN artifact_filename TEXT" },
    ]);
    const rows = driver.all<{ rollout_key: string }>("SELECT rollout_key FROM stage1_outputs");
    for (const row of rows) {
      const artifactId = artifactIdForRolloutKey(row.rollout_key);
      driver.run(
        "UPDATE stage1_outputs SET artifact_id=?, artifact_filename=? WHERE rollout_key=?",
        [artifactId, artifactFilenameForId(artifactId), row.rollout_key],
      );
    }
    driver.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_stage1_artifact_id ON stage1_outputs(artifact_id)");
    driver.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_stage1_artifact_filename ON stage1_outputs(artifact_filename)");
    if (current < 8) {
      driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '8')");
    }
  }
  const refreshedStageColumns = new Set(driver.all<{ name: string }>("PRAGMA table_info(stage1_outputs)").map((row) => row.name));
  const extractionColumns = new Set(driver.all<{ name: string }>("PRAGMA table_info(extraction_jobs)").map((row) => row.name));
  const repairV9 = current < 9 || !refreshedStageColumns.has("checkpoint_rank") || !refreshedStageColumns.has("checkpoint_source_event") || !extractionColumns.has("provider") || !extractionColumns.has("claim_token");
  if (repairV9) {
    addMissingColumns(driver, "stage1_outputs", [
      { name: "checkpoint_rank", ddl: "ALTER TABLE stage1_outputs ADD COLUMN checkpoint_rank INTEGER NOT NULL DEFAULT 0" },
      { name: "checkpoint_source_event", ddl: "ALTER TABLE stage1_outputs ADD COLUMN checkpoint_source_event TEXT NOT NULL DEFAULT ''" },
    ]);
    addMissingColumns(driver, "extraction_jobs", [
      { name: "provider", ddl: "ALTER TABLE extraction_jobs ADD COLUMN provider TEXT NOT NULL DEFAULT 'http'" },
      { name: "claim_token", ddl: "ALTER TABLE extraction_jobs ADD COLUMN claim_token TEXT" },
    ]);
    if (current < 9) {
      driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '9')");
    }
  }
  // Create the provider index only after structural repair. Keeping it out of
  // BASE lets a v8/corrupt store with no provider column reach this migration.
  driver.exec("CREATE INDEX IF NOT EXISTS idx_extraction_jobs_ready_provider ON extraction_jobs(provider, status, next_attempt_at, created_at)");
  if (current < 10 || repairV8 || repairV9) {
    // v9 initially defaulted every legacy row to HTTP. Codex checkpoints are
    // owned by the codex-exec worker, so repair both direct v8 upgrades and
    // stores that already persisted the incorrect v9 value.
    driver.run("UPDATE extraction_jobs SET provider='codex-exec' WHERE host='codex' AND provider='http'");
    driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '10')");
  }
  if (current < 11) {
    // v11: composite indexes covering the retention cleanup
    // (stagePruneRetention filters status/selected_for_phase2 and orders by
    // last_usage/source_updated_at) and the backfill per-row lookup
    // (extraction_jobs(host, session_id)). Both columns sets exist in every
    // schema since v9, so the indexes can be created unconditionally here.
    driver.exec(
      "CREATE INDEX IF NOT EXISTS idx_stage1_retention ON stage1_outputs(status, selected_for_phase2, last_usage, source_updated_at)",
    );
    driver.exec("CREATE INDEX IF NOT EXISTS idx_extraction_jobs_host_session ON extraction_jobs(host, session_id)");
    driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '11')");
  }

  // Additive repair for BOTH the migration and an already-v12 store: a v12
  // database written by an older build (downgrade then re-upgrade) lacks these
  // objects, and manual drops must self-heal instead of failing every later
  // read. The note columns are ALTERed before the version gate for the same
  // reason and stay idempotent through addMissingColumns.
  addMissingColumns(driver, "ad_hoc_notes", V12_NOTE_COLUMNS);
  // R4V-1: an object that is about to be (re)created invalidates the meta
  // derived from it. Clear it in the SAME transaction as the DDL, so a healed
  // store can never end up with an empty table and a live token. The missing
  // set is recomputed INSIDE the write transaction (not from a pre-lock read):
  // a process that waited for another one's repair must observe the committed
  // objects and skip the reset, or it would invalidate a meta the winner just
  // rebuilt (R4V-P2).
  if (current < 12) {
    driver.exec("BEGIN IMMEDIATE");
    try {
      if (missingV12Objects(driver).length > 0) {
        clearDerivedV12Meta(driver);
      }
      driver.exec(V12);
      driver.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '12')");
      driver.exec("COMMIT");
    } catch (err) {
      try {
        driver.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw err;
    }
  } else {
    // P2-5: this probe is the authoritative read; migrate()'s pre-filter is
    // only a cheap pre-check and a concurrent external DROP can land between
    // the two reads. The repair below is a schema write and must run under the
    // cross-process migration lock. When this pass does not hold it, raise the
    // sentinel BEFORE BEGIN so migrateStore can re-run the whole pass under
    // withMigrationLock (no transaction is open, so the lock is never taken
    // from inside one). Without this, the lock-free fast path could clear the
    // derived meta and DDL while another process does the same.
    migrationTestSeam.beforeV12RepairProbe?.(driver, { lockHeld });
    if (missingV12Objects(driver).length > 0) {
      if (!lockHeld) {
        throw new MigrationNeedsLock();
      }
      // A v12 store lost an object: repair it under the migration lock. The
      // transaction starts after that lock, so a concurrent healer cannot
      // commit between our probe and our DDL; the set is recomputed under the
      // lock anyway so a loser reads zero missing and leaves the winner's
      // derived meta alone.
      let repaired: string[] = [];
      driver.exec("BEGIN IMMEDIATE");
      try {
        repaired = missingV12Objects(driver);
        if (repaired.length > 0) {
          clearDerivedV12Meta(driver);
          driver.exec(V12);
        }
        driver.exec("COMMIT");
      } catch (err) {
        try {
          driver.exec("ROLLBACK");
        } catch {
          void 0;
        }
        throw err;
      }
      if (repaired.length > 0) {
        // Best effort (recordMigrationAudit never throws): the repair already
        // committed, so a diagnostics failure must not fail the open. The lock
        // claim in the detail is truthful by construction: the sentinel above
        // leaves no lock-free repair path that could mislabel it.
        recordMigrationAudit(driver, V12_REPAIR_AUDIT_ACTION, `recreated=${repaired.join(",")}, lock=${MIGRATION_LOCK_REL}`);
      }
    } else {
      driver.exec(V12);
    }
  }
}

/** The v12 note provenance/revoke columns, ALTERed onto legacy stores. */
const V12_NOTE_COLUMNS = [
  { name: "session_id", ddl: "ALTER TABLE ad_hoc_notes ADD COLUMN session_id TEXT" },
  { name: "origin", ddl: "ALTER TABLE ad_hoc_notes ADD COLUMN origin TEXT" },
  { name: "revoked_at", ddl: "ALTER TABLE ad_hoc_notes ADD COLUMN revoked_at TEXT" },
] as const;

/** Free-space floor for a pre-migration snapshot: the database copy itself plus
 *  headroom for the v12 tables/indexes the migration is about to create. */
const SNAPSHOT_SPACE_MARGIN_BYTES = 4 * 1024 * 1024;

/** Bounded retry for a snapshot attempt that lost a schema race (see
 *  isSchemaChangedError); the copy is removed before each retry. */
const SNAPSHOT_ATTEMPTS = 3;
const SNAPSHOT_RETRY_DELAY_MS = 100;

/** Filename-safe snapshot stamp (ISO with ':' and '.' folded to '-'). */
function snapshotStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * Pre-v12 snapshot (B3): a consistent whole-database copy under
 * `state/snap/pre-v12-<stamp>.sqlite`, taken BEFORE any v12 object is created or
 * ALTERed. A failure (space, I/O, integrity, unsafe state layout) ABORTS the
 * migration: the store keeps its previous version and the old build can still
 * open it, rather than migrating a database that has no rollback image.
 *
 * VACUUM INTO cannot run inside a transaction and takes its own read snapshot,
 * so a concurrent writer can never produce a torn copy; the v12 DDL itself then
 * runs under BEGIN IMMEDIATE (writes stopped for the version switch). The
 * caller holds the cross-process migration lock (withMigrationLock), so no
 * cooperating process can move the schema while this copy is being taken.
 */
function backupPreV12Snapshot(driver: DbDriver, dbPath: string, fromVersion: number): string {
  const root = dirname(dbPath);
  // Space precheck: VACUUM INTO needs roughly one database copy.
  const pageCount = driver.get<{ page_count: number }>("PRAGMA page_count")?.page_count ?? 0;
  const pageSize = driver.get<{ page_size: number }>("PRAGMA page_size")?.page_size ?? 0;
  let bytes = pageCount > 0 && pageSize > 0 ? pageCount * pageSize : 0;
  try {
    bytes = Math.max(bytes, statSync(dbPath).size);
  } catch {
    // page_count/page_size already sized it
  }
  const required = bytes + SNAPSHOT_SPACE_MARGIN_BYTES;
  try {
    const space = statfsSync(root);
    const free = Number(space.bavail) * Number(space.bsize);
    if (Number.isFinite(free) && free > 0 && free < required) {
      throw new Error(
        `pre-v12 migration aborted: not enough free space for the snapshot (free=${String(free)}B, required=${String(required)}B = ${String(bytes)}B database + ${String(SNAPSHOT_SPACE_MARGIN_BYTES)}B margin)`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("pre-v12 migration aborted: not enough free space")) {
      throw err;
    }
    // statfs unsupported on this platform: the copy itself reports ENOSPC.
  }
  // Never copy (or migrate) a corrupt store: the snapshot would be worthless.
  const integrity = driver.get<{ integrity_check: string }>("PRAGMA integrity_check");
  if (integrity?.integrity_check !== "ok") {
    throw new Error(
      `pre-v12 migration aborted (from v${String(fromVersion)}): source integrity_check failed (${String(integrity?.integrity_check ?? "no result")}); the store was not modified`,
    );
  }
  // Flush the WAL so the snapshot is one settled file. A busy checkpoint (a
  // concurrent reader) is fine: VACUUM INTO still reads a consistent image.
  try {
    driver.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // busy: the copy below is still consistent
  }
  // Bounded retry for a schema that changes UNDER the copy (an older build that
  // does not take the migration lock can commit DDL while VACUUM INTO reads the
  // source, which surfaces as "table ... already exists" inside the copy). A
  // fresh copy of the settled schema is safe; every other failure aborts.
  let lastError: unknown;
  for (let attempt = 1; attempt <= SNAPSHOT_ATTEMPTS; attempt += 1) {
    // A random suffix keeps the target unique even against a process that
    // bypasses the lock: VACUUM INTO hard-fails when its target exists.
    const snapshotPath = migrationSnapshotPath(root, `${snapshotStamp(new Date())}-${randomUUID().slice(0, 8)}`);
    try {
      driver.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
      verifySnapshotCopy(snapshotPath);
      // The snapshot contains the same rollout bodies as the store index: keep
      // it owner-only instead of inheriting the process umask (security R4S P1).
      chmodSync(snapshotPath, 0o600);
      return snapshotPath;
    } catch (err) {
      lastError = err;
      try {
        unlinkSync(snapshotPath);
      } catch {
        // best effort: the aborted attempt is the signal that matters
      }
      if (!isSchemaChangedError(err) || attempt >= SNAPSHOT_ATTEMPTS) {
        break;
      }
      sleep(SNAPSHOT_RETRY_DELAY_MS);
    }
  }
  throw new Error(
    `pre-v12 migration aborted (from v${String(fromVersion)}): snapshot creation failed: ${String(lastError)}`,
    { cause: lastError },
  );
}

/** Verify the COPY, not just the source: a snapshot that cannot be opened is
 *  not a rollback image. Throws (the caller removes the bad copy) so the next
 *  boot retries cleanly. */
function verifySnapshotCopy(snapshotPath: string): void {
  let snapshotDb: DbDriver | undefined;
  try {
    snapshotDb = openDbSync(snapshotPath, true);
    const copy = snapshotDb.get<{ integrity_check: string }>("PRAGMA integrity_check");
    if (copy?.integrity_check !== "ok") {
      throw new Error(`snapshot integrity_check failed (${String(copy?.integrity_check ?? "no result")})`);
    }
  } finally {
    snapshotDb?.close();
  }
}

/** SQLite failures that mean "the source schema moved under this statement",
 *  i.e. a fresh attempt against the settled schema can succeed. */
function isSchemaChangedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /schema has changed|already exists|database schema/i.test(message);
}
