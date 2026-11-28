import { Index } from "./db.js";
import type { AdHocNoteRow } from "./db.js";
import type { GenerationFileSnapshot, GenerationRecoveryOptions, GenerationScope } from "./generation.js";
import type { LlmChannel } from "./channel.js";
import type { WorkspaceDiff } from "./workspace.js";
export interface PipelineConfig {
    maxUnusedDays: number;
    maxInputs: number;
    retentionDays: number;
    /** Retention window for files under extensions/<name>/resources/. codex
     *  hardcodes 7 days (memories/write lib.rs RETENTION_DAYS); memcurio keeps
     *  it configurable but defaults to the same value. Decoupled from
     *  retentionDays (which governs completed extraction jobs). */
    resourceRetentionDays: number;
    maxAgentSteps: number;
    /** Wall-clock budget for one automatic Phase-2 run. Codex has no such budget
     *  in the pipeline (lease+heartbeat only); memcurio keeps a generous bound so
     *  a wedged agent loop cannot hold the store lease for hours, and closes the
     *  gap the removed per-call 120s cap used to cover. */
    consolidateRunBudgetMs: number;
    /** Hard ceiling for the assembled Phase-2 system prompt. The dynamic inputs
     *  are already externalized (diff) or byte-capped (notes/instructions); this
     *  is the invariant guard that fails the run if a future inline channel
     *  arrives without a budget. */
    consolidatePromptBudgetBytes: number;
    /** Hard cap for one worker model call (transport retries included). The host
     *  idle watchdog bounds a stalled stream; this bounds a stream that keeps
     *  trickling forever, which would otherwise hold a worker call (and the
     *  extraction job lease it renews) indefinitely. */
    workerCallHardCapMs: number;
}
export declare const DEFAULT_PIPELINE_CONFIG: PipelineConfig;
/** Virtual provider-visible file carrying the bounded workspace diff. The diff
 *  is NEVER inlined into the system prompt (codex parity: codex writes
 *  `phase2_workspace_diff.md` and points the consolidation agent at it). The
 *  file lives in the provider's workspace map only — it never reaches disk, so
 *  it cannot pollute the baseline, the generation protocol, or the retention
 *  keep-set. */
export declare const PHASE2_DIFF_FILENAME = "phase2_workspace_diff.md";
/** Hard cap for the rendered diff file (codex `workspace_diff::MAX_BYTES`). */
export declare const PHASE2_DIFF_MAX_BYTES: number;
/** read_file paging defaults for the Phase-2 agent. Codex's memory read tool
 *  caps a single read instead of returning whole files; the same discipline
 *  keeps one tool result from poisoning every later turn of the loop. */
export declare const READ_FILE_DEFAULT_BYTES = 20000;
export declare const READ_FILE_MAX_BYTES = 200000;
/** Hard ceiling for the assembled Phase-2 system prompt. Everything dynamic is
 *  either externalized (the diff) or byte-capped (notes, extension
 *  instructions); exceeding this ceiling means a new inline channel was added
 *  without a budget and the run must fail before the provider is called. */
export declare const MAX_CONSOLIDATION_PROMPT_BYTES: number;
/** Cumulative tool-result bytes (read_file) one Phase-2 run may pull into the
 *  message history. Together with the system-prompt ceiling this bounds the
 *  whole request, not just its first message (review P1-2). */
export declare const READ_FILE_TOTAL_BYTES_PER_RUN = 1000000;
/** Share of the per-run read budget reserved for the documents the agent must
 *  actually rewrite (MEMORY.md / memory_summary.md) and the raw content behind
 *  the diff. Without it, a capped diff would consume the whole budget and the
 *  agent could see the change list but not the files it edits. */
export declare const READ_FILE_RESERVED_BYTES = 256000;
/** Cap actually used when rendering the virtual diff: the diff must fit inside
 *  one run's read budget WITH the reserved share left over, otherwise the agent
 *  could never read the authoritative change list it is told to read first —
 *  or could read it and have nothing left for MEMORY.md. The 4 MiB
 *  codex-parity cap stays as the absolute upper bound for larger budgets. */
export declare const PHASE2_DIFF_READABLE_BYTES: number;
/** Hard ceiling for one model request (system + full transcript), derived from
 *  the prompt budget plus the per-run read budget with headroom for assistant
 *  output and tool-call arguments. */
export declare const MAX_AGENT_HISTORY_BYTES = 2500000;
/** Thrown when another writer changed the consolidation inputs between plan and
 *  commit. Contention, not failure: the engine must not arm the failure
 *  backoff for it (review F-4). */
export declare class ConsolidationContentionError extends Error {
    constructor(message: string);
}
/** Thrown when the post-run artifact set violates the memory_summary.md
 *  contract (codex phase2.rs:406-418 "failed_invalid_artifacts"). The run is
 *  not committed and the baseline is not advanced, so the same diff is retried
 *  instead of freezing an invalid artifact into the baseline. */
export declare class ConsolidationSummaryError extends Error {
    constructor(message: string);
}
export declare function renderPhase2DiffFile(diff: ReadonlyArray<WorkspaceDiff>, maxBytes?: number): string;
export interface ReadFilePage {
    content: string;
    truncated: boolean;
    /** Byte offset to resume from (code-point aligned), when truncated. */
    nextOffset?: number;
}
/** Page one workspace file by BYTES. Both page edges are snapped to UTF-8
 *  code-point boundaries so a resumed read never sees a broken character
 *  (review P2-1); the offset is the resume point printed in the marker. */
export declare function readFilePage(content: string, offsetRaw: number, limitRaw: number): ReadFilePage | {
    pastEnd: number;
    bytes: number;
};
export interface StageSelection {
    rolloutKey: string;
    rolloutSlug: string;
    artifactId: string;
    artifactFilename: string;
    sourceUpdatedAt: string;
    usageCount: number;
}
export interface ConsolidatePlan {
    selected: StageSelection[];
    pruned: Array<{
        rolloutKey: string;
        rolloutSlug: string;
        artifactId: string;
        artifactFilename: string;
    }>;
    /** Rows that fell outside the selection window but are CITED by the current
     *  handbook: their artifact files are kept and their rows stay pending (A3).
     *  Optional so hand-built plans in tests stay simple. */
    keptReferenced?: Array<{
        rolloutKey: string;
        artifactId: string;
        artifactFilename: string;
    }>;
    /** Store-relative rollout_summaries/ files this plan wants removed from disk
     *  after a successful commit (plan-pruned rows, explicitly deleted rows, and
     *  orphan files). The artifact sync never unlinks them; the commit stages
     *  them in the prune outbox and drains archive+ledger after COMMIT (A2). */
    prunedArtifactRels?: string[];
    /** True when the current handbook could not be read in full: the plan must
     *  not prune by citation this round (fail-safe, review R1T-3). */
    keepSetDegraded?: boolean;
    /** Expected artifact contents after sync: raw_memories.md + rollout summaries. */
    artifacts: Record<string, string>;
    notes: AdHocNoteRow[];
    diff: WorkspaceDiff[];
    preview: string;
    changed: boolean;
}
export interface RawProjection {
    text: string;
    /** rollout keys this render accounted for: rendered rows plus rows with an
     *  empty raw memory (nothing to project). Rows dropped by the byte cap are
     *  absent so callers can leave them pending for a later rotated render. */
    included: string[];
}
/** Render raw_memories.md from the selected stage-1 outputs in stable
 *  ascending rollout_key order (never usage-rank order, which would churn the
 *  file on every selection). The format mirrors codex storage.rs: a file
 *  header, then one `## Rollout` section per output with metadata lines
 *  (updated_at / rollout_summary_file) followed by the raw memory body. An
 *  empty selection renders the codex empty-input placeholder.
 *
 *  `afterKey` rotates the window for oversized stores: rendering starts at
 *  the first key strictly greater than it and wraps around. planConsolidation
 *  derives it from the last block of the on-disk projection, so the byte cap
 *  cuts a different tail every run and each row eventually reaches the
 *  provider instead of the same ascending suffix being dropped forever. */
export declare function projectRawMemories(selected: ReadonlyArray<{
    rolloutKey: string;
    rawMemory: string;
    artifactFilename: string;
    sourceUpdatedAt: string;
}>, opts?: {
    truncate?: boolean;
    afterKey?: string;
}): RawProjection;
/** Render raw_memories.md (see projectRawMemories). */
export declare function renderRawMemories(selected: ReadonlyArray<{
    rolloutKey: string;
    rawMemory: string;
    artifactFilename: string;
    sourceUpdatedAt: string;
}>, opts?: {
    truncate?: boolean;
    afterKey?: string;
}): string;
/** Compute the Phase-2 plan without writing anything to the workspace:
 *  select stage-1 rows (read-only), render expected artifacts, diff against
 *  the last baseline, and expose the dry-run preview. Note handling is
 *  read-only by default (pendingAdHocNotes runs with adopt=false,
 *  settle=false), so `memcurio plan` never adopts orphan note files or
 *  settles missing rows; the execute path opts in explicitly. */
export declare function planConsolidation(root: string, cfg?: Partial<PipelineConfig>, opts?: {
    adopt?: boolean;
    settle?: boolean;
}): Promise<ConsolidatePlan>;
/** Apply the artifact part of a plan to disk (raw_memories.md, rollout
 *  summaries, deletions). Docs (MEMORY.md / memory_summary.md) are owned by
 *  the consolidator and applied later via validateEdits.
 *  Codex parity (sync_workspace_inputs): phase 2 runs against the real
 *  workspace files, and the baseline advances only when the consolidation
 *  commit succeeds — a failed provider leaves the inputs in place for the
 *  retry instead of dropping the workspace diff that drives it.
 *  Concurrency semantics: must only be invoked while holding
 *  WORKSPACE_WRITE_LEASE_KEY (every engine caller —
 *  does); it shares the generation-protocol stage with runConsolidation and
 *  purgeRollout, so a caller that skips the lease interleaves writes with an
 *  active consolidation. */
export declare function syncArtifacts(root: string, plan: ConsolidatePlan, scope: GenerationScope, recovery: GenerationRecoveryOptions): void;
/** Recovery options that treat ONE owner as dead. The caller still holds the
 *  workspace write lease under that owner, so no other writer may be alive and
 *  its own manifest can be rolled back safely; the default isLeaseLive would
 *  otherwise classify the caller itself as a live writer and turn the
 *  "immediate rollback" into a no-op (review R1R-3). */
export declare function ownerDeadRecoveryOptions(recovery: GenerationRecoveryOptions, owner: string): GenerationRecoveryOptions;
export interface ConsolidateInput {
    workspace: Record<string, string>;
    diff: WorkspaceDiff[];
    notes: Array<{
        kind: string;
        filename: string;
        content: string;
    }>;
    memoryRoot: string;
    /** Extension resource files pruned by the retention policy BEFORE the
     *  provider sees the workspace (codex-style): the agent must remove
     *  MEMORY.md content supported only by these resources. */
    prunedResources?: string[];
    /** Store-relative rollout_summaries/ files the retention plan will delete
     *  after this run when the provider does not keep their citations. The agent
     *  is told which evidence is going away so it can remove memory supported
     *  only by them (A2/R1T-1: the files are still on disk during the run). */
    prunedSummaries?: string[];
    /** Injection budget the read path will apply to memory_summary.md. The
     *  writer must fit inside the body share of exactly this number; the engine
     *  passes the live value, tests may omit it (default applied by the runner). */
    injectBudgetTokens?: number;
}
export interface ConsolidateEdit {
    rel: string;
    content: string;
}
export interface ConsolidateResult {
    edits: ConsolidateEdit[];
    report: string;
    rejected: Array<{
        rel: string;
        reason: string;
    }>;
    /** Note files the provider actually incorporated. Notes omitted here stay
     * pending so a provider cannot acknowledge work it ignored. */
    consumedNoteFilenames?: string[];
    /** Remember notes the deterministic writer could not fit under the ad hoc
     *  capacity ceiling. They stay pending and the engine surfaces the deferral
     *  instead of blocking the whole store (A12/A13 fail-soft, review R1T-4). */
    deferredNoteFilenames?: string[];
    /** False means the provider failed or exhausted its loop; no partial edits
     *  may be committed even if it accumulated tool writes before failing. */
    completed?: boolean;
}
export interface ConsolidateProvider {
    readonly name: string;
    consolidate(input: ConsolidateInput): Promise<ConsolidateResult>;
}
export declare const ADHOC_GROUP = "# Task Group: ad hoc (memcurio remember)";
/** Deterministic consolidation for tests and for runs without an LLM. Never
 *  invents facts and never deletes memory mechanically: remember notes are
 *  applied, forget/update notes are left pending (agent-only), and pruning
 *  only removes blocks whose sole supporting summary was pruned. */
export declare class RuleConsolidateProvider implements ConsolidateProvider {
    readonly name = "rule";
    consolidate(input: ConsolidateInput): Promise<ConsolidateResult>;
}
/** Drop MEMORY.md blocks whose rollout_summary_files citations cover only the
 *  deleted set. Mixed blocks (citing surviving evidence too) are kept, so
 *  hard purge removes exactly the blocks uniquely supported by purged input.
 *  Kept mixed blocks have their now-deleted citation lines removed: leaving
 *  them would leave dangling references that brick the next LLM
 *  consolidation (provenance validation checks file existence). */
export declare function removeBlocksCitingOnly(memory: string, deleted: Set<string>, report: string[]): string;
/** Keep the routing section in sync with MEMORY.md WITHOUT clobbering a model
 *  written one. Rebuild only when the section is missing, carries the engine's
 *  own `- <group>: see MEMORY.md` lines and no longer covers the groups, or
 *  exceeds the budget-derived rendering; a model/topic index is left alone. */
export declare function refreshSummaryIndex(summary: string, memory: string, maxInjectTokens?: number): string;
/** A bounded tool loop that lets the LLM read the workspace and write memory
 *  docs directly (codex Phase-2 style), with engine-side validation on every
 *  write: workspace confinement, size caps, secret and injection scanning. */
export declare class LlmLoopConsolidateProvider implements ConsolidateProvider {
    #private;
    private readonly steps;
    private readonly channel?;
    private readonly runBudgetMs;
    private readonly promptBudgetBytes;
    /** Request ceiling for one call (system + transcript); compaction runs
     *  before this is enforced. Exposed for tests to exercise the bound. */
    private readonly historyCeiling;
    readonly name = "llm-loop";
    constructor(steps?: number, channel?: LlmChannel | undefined, runBudgetMs?: number, promptBudgetBytes?: number, 
    /** Request ceiling for one call (system + transcript); compaction runs
     *  before this is enforced. Exposed for tests to exercise the bound. */
    historyCeiling?: number);
    consolidate(input: ConsolidateInput): Promise<ConsolidateResult>;
}
export interface ConsolidationRunResult {
    plan: ConsolidatePlan;
    result: ConsolidateResult | null;
    applied: boolean;
    message: string;
}
/** Citations (rollout_summaries/<file>.md filenames) referenced by a MEMORY.md
 *  handbook, in first-seen order. Single source of truth shared by the
 *  provenance validator below and the A3 retention keep-set: two parsers would
 *  let the keep-set protect a different set of rollouts than the validator
 *  accepts, which is exactly the drift review C3 called out. */
export declare function parseCitations(content: string): string[];
/** Citation keep-set state of the CURRENT on-disk MEMORY.md (A3). */
export interface MemoryKeepSet {
    /** rollout_summaries/<file>.md filenames the handbook cites. */
    filenames: string[];
    /** True when the handbook EXISTS but could not be read in full (oversized
     *  hand edit, directory, permission/IO error): the citation set is UNKNOWN,
     *  not empty. Destructive retention must be skipped for this round instead of
     *  deleting citations it merely failed to see (review R1T-3). */
    degraded: boolean;
    /** True when MEMORY.md is above the strict workspace limit (a lenient
     *  head+tail read may have missed citations in the omitted middle). */
    oversized: boolean;
    /** Where the citation set came from (B4): the v12 block mirror when it
     *  matches the current file content token, otherwise the shared parser.
     *  "none" means MEMORY.md is missing (nothing is cited). */
    source?: "blocks" | "parser" | "none";
    /** Sources protected because their block is pinned (`pinned: user`): a
     *  pinned source is never pruned, even when the current handbook no longer
     *  cites it. Always a subset of {@link filenames}. */
    pinned?: string[];
}
/** Read the current handbook with the LENIENT reader and produce its citation
 *  keep-set. A strict read made an oversized/unreadable handbook look like "no
 *  citations", which then deleted cited rows and their files. Here the failure
 *  is explicit: `degraded` means "do not prune by citation this round".
 *
 *  When an Index is passed, the v12 block mirror is preferred (fresh content
 *  token only); without one (or with a stale/missing mirror) the shared parser
 *  is the fallback — the same grammar either way, so the keep-set can never
 *  protect a different citation set than the provenance validator accepts. */
export declare function currentMemoryKeepSet(root: string, idx?: Index): MemoryKeepSet;
/** Codex-style extension-resource retention: the ELIGIBILITY SCAN for markdown
 *  resources under extensions/<name>/resources/ that are older than the
 *  retention window.
 *  Matches codex's pruning contract: only extensions that carry an
 *  instructions.md are considered, only `.md` files with the timestamp
 *  filename prefix `YYYY-MM-DDTHH-MM-SS` are eligible, and the age is taken
 *  from the filename timestamp (not mtime), so a copied resource keeps its
 *  original age.
 *
 *  A2 two-phase prune: this function is PURE (no unlink, no ledger write). The
 *  runner calls it before the provider so the agent can be told which
 *  resources are being pruned ("prunedResources"), while the physical deletion
 *  only happens after the commit transaction succeeds (review S1/S7 + C1:
 *  "provider 失败资源仍在"). */
export declare function scanPrunableResources(root: string, retentionDays: number): string[];
/** Managed markdown files larger than the workspace limit. Such a file cannot
 *  enter the generation protocol (whole-file before/after snapshots) and every
 *  reader refuses it, so an automatic repair is impossible until the file is
 *  repaired by hand. Detected up-front so the failure is an actionable repair
 *  hint instead of a random phase throwing "file exceeds limit". */
export declare function detectOversizedManagedDocs(root: string): Array<{
    rel: string;
    bytes: number;
}>;
/** One-time actionable hint for a legacy oversized store. The actual automatic
 *  repair (raw-byte staging so a >1MiB file can enter a generation) belongs to
 *  the lenient-read work; until then only a manual split/trim can unblock it. */
export declare class WorkspaceOversizedError extends Error {
    readonly files: ReadonlyArray<{
        rel: string;
        bytes: number;
    }>;
    constructor(files: ReadonlyArray<{
        rel: string;
        bytes: number;
    }>);
}
/** Store-relative archive root for pruned content ("state/pruned"). */
export declare const PRUNE_ARCHIVE_SUBDIR = "state/pruned";
export interface PruneDeleteOptions {
    /** Ledger idempotency key. When omitted a random id is minted so a direct
     *  call still records its deletions when an index is supplied. */
    generationId?: string;
    /** Ledger sink. Omitted by direct/test callers: they get the deletion only. */
    index?: Index;
    /** Archive retention window ("at least one retention window"). */
    retentionDays?: number;
    /** Clock seam for tests. */
    now?: () => Date;
}
export interface PruneDeleteResult {
    /** Files this call actually unlinked. */
    deleted: string[];
    /** Files already gone (a resumed drain after a crash between unlink and
     *  ledger write). Recorded in the ledger, never counted as a new unlink. */
    missing: string[];
    /** Store-relative archive paths written for this batch. */
    archived: string[];
    failed: Array<{
        rel: string;
        error: string;
    }>;
    /** Ledger rows first written by this call = deletions durably recorded. */
    ledgered: number;
}
/** Compact UTC stamp used as the archive directory name (sortable, filesystem
 *  safe on every platform: no colons). */
export declare function formatPruneArchiveStamp(date: Date): string;
/** Drop archive directories older than one retention window (never younger
 *  than PRUNE_ARCHIVE_MIN_RETENTION_DAYS). Best effort: a read-only archive
 *  must never fail the deletion path that already succeeded. */
export declare function sweepPruneArchives(root: string, retentionDays?: number, now?: Date): string[];
/** A2 commit-after deletion: archive + unlink one batch of prune candidates and
 *  record every completed deletion in the ledger. Never called inside the
 *  commit transaction — the transaction only stages the outbox intents (no
 *  rmSync), which is what keeps a failed provider from deleting evidence
 *  (review C2). */
export declare function deletePrunableResources(root: string, rels: readonly string[], opts?: PruneDeleteOptions): PruneDeleteResult;
/** Codex-style extension-resource retention (compatibility facade): scan then
 *  delete in one call, for direct API/CLI callers outside the commit path.
 *  The runner itself uses scanPrunableResources() before the provider and the
 *  outbox drain after COMMIT. */
export declare function pruneExtensionResources(root: string, retentionDays: number, opts?: Omit<PruneDeleteOptions, "retentionDays">): string[];
export interface PruneDrainResult {
    /** Files actually unlinked by this drain. */
    deleted: string[];
    /** pruned rels under extensions/ (deleted or already missing). */
    resources: string[];
    /** pruned rels under rollout_summaries/. */
    artifacts: string[];
    archived: string[];
    failed: Array<{
        rel: string;
        error: string;
    }>;
    /** Outbox rows still pending after this drain (0 unless a delete failed). */
    pending: number;
}
/** Drain the prune outbox: complete every physical deletion staged by an
 *  earlier commit transaction. Called after a successful commit AND at the
 *  start of every run, so a crash between COMMIT and the unlink (or a failed
 *  unlink) self-heals on the next run instead of leaking or forgetting files.
 *  Idempotent through the ledger: a rel recorded earlier is dropped without a
 *  second delete or a second archive. */
export declare function drainPruneOutbox(root: string, idx: Index, opts?: {
    retentionDays?: number;
    now?: () => Date;
}): PruneDrainResult;
export declare const WORKSPACE_WRITE_LEASE_KEY = "workspace";
export declare const WORKSPACE_WRITE_LEASE_MS: number;
/** Recovery inputs for the current SQLite connection: the committed (id, seq)
 * generation marker is authoritative for forward-vs-rollback, and the lease
 * probe fences a manifest whose writer may still be alive. */
export declare function generationRecoveryOptions(idx: Index, preOwnerIsDead?: string): GenerationRecoveryOptions;
/** Reserve the next sequence for a generation prepared under the lease. Only
 * the lease holder may allocate, so two writers can never claim one seq. */
export declare function generationScope(idx: Index, owner: string): GenerationScope;
/** Per-target apply fence: the lease owner that prepared the manifest must
 * still hold the workspace lease, otherwise the apply stops before writing
 * (review S4 "ContentionError 后不写"). */
export declare function generationApplyFence(idx: Index, owner: string): (manifestOwner: string) => void;
/** Serialize operational artifact writers against Phase 2 and hard purge.
 * The callback receives the same Index connection that owns the lease so the
 * owner cannot be accidentally closed while recovery/reindex is running. The
 * lease owner is handed to the callback so a prepared generation can record
 * and fence on it. */
export declare function withWorkspaceWriteLease<T>(root: string, work: (idx: Index, renew: () => void, owner: string) => Promise<T> | T): Promise<T>;
export interface WorkspaceRecoveryOutcome {
    /** clean: nothing to do; recovered: at least one manifest was applied;
     *  skipped: a live writer held the lease (best effort, never fatal);
     *  pending: the store still needs recovery (read face stays degraded);
     *  error: an unexpected failure (audited, adoption continues). */
    status: "clean" | "recovered" | "skipped" | "pending" | "error";
    recovered: string[];
    conflicts: string[];
    error?: string;
}
/** Store-level crash-recovery entry for adoption and the dormant sweep.
 * Acquires the workspace write lease (so recovery can never interleave with a
 * live writer), drains every pending generation against the committed SQLite
 * marker, and clears the read-face degradation marker when the store is safe
 * again. Deliberately never throws: a busy lease is contention (audited and
 * skipped) and must never fail adoption (review P1-2). */
export declare function recoverWorkspaceState(root: string, opts?: {
    reason?: string;
    isPaused?: () => boolean;
}): Promise<WorkspaceRecoveryOutcome>;
/** R2-5: the history ring used to be written by restore alone, so a bad
 *  consolidation commit or a hard purge had no rollback version at all
 *  (contract/operations promised "every overwrite leaves a snapshot").
 *  Record the PRE-write image of every managed document this run overwrites.
 *  Called BEFORE the generation exists, so a crash can only leave an extra
 *  harmless snapshot (identical to the on-disk bytes), never a snapshot of an
 *  uncommitted state. Best effort: an unsafe state/history is audited as
 *  history.failed and must not wedge the memory pipeline (restore itself
 *  refuses such a store). Returns the recorded entry names. */
export declare function recordPreWriteHistory(root: string, idx: Index, before: Record<string, GenerationFileSnapshot>, after: Record<string, GenerationFileSnapshot>, origin: "consolidate" | "purge"): Promise<string[]>;
/** Phase 2 entry point. When execute is false only the plan + preview are
 *  produced (no disk writes). When true: sync artifacts, run the provider,
 *  validate + apply edits in one transaction, mark notes applied, update
 *  selection state and reset the baseline. */
export declare function runConsolidation(root: string, provider: ConsolidateProvider, opts: {
    execute: boolean;
    config?: Partial<PipelineConfig>;
    isPaused?: () => boolean;
    /** Live injection budget (plugin settings override included). The runner
     *  resolves it once so every gate below shares one number. */
    injectBudgetTokens?: number;
}): Promise<ConsolidationRunResult>;
