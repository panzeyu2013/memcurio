import type { ExtractProvider, EvidenceInput } from "./core/extract.js";
import type { SearchBackendKind } from "./core/search-backend.js";
import type { LlmChannel } from "./core/channel.js";
/** Structured log sink shared by the engine and its embedding plugin. */
export type AdapterLog = (level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => void;
/** Host-specific tool-name sets for the usage-telemetry channels. The
 *  engine's built-in defaults cover the codex-style superset; the embedding
 *  host declares exactly which of its tool names are read-only file tools
 *  and which are shell tools so unrelated tools can never fake usage. */
export interface HarnessToolPreset {
    readTools: string[];
    shellTools: string[];
}
/** The codex-style superset of read-only file tools (used as the engine
 * default when the host does not declare a toolPreset). */
export declare const DEFAULT_READ_TOOLS: string[];
/** Shell tools whose command string is parsed lexically (never executed) for
 * memory-file reads (the codex-style superset). */
export declare const DEFAULT_SHELL_TOOLS: string[];
export interface SessionState {
    sessionId: string;
    workdir: string;
    host: string;
    startedAt: string;
    messageCount: number;
    toolUsage: Map<string, number>;
    touchedFiles: Set<string>;
    summary?: string;
    compacted: boolean;
    evidence: EvidenceInput[];
    /** Latest evidence for each message part. Stream updates replace the same
     * part instead of appending a stale first fragment forever. */
    messageEvidence: Map<string, {
        messageId?: string;
        item: EvidenceInput;
    }>;
    messageRoles: Map<string, EvidenceInput["kind"]>;
}
/** Transcript item re-fetched by the harness for crash/lost-session backfill
 *  (same shape as the messageSnapshot input). */
export interface BackfillEvidenceItem {
    partId: string;
    messageId?: string;
    kind: EvidenceInput["kind"];
    text?: string;
}
/** Automatic Phase-2 cooldown after a successful consolidation (exported so
 *  the workbench snapshot reports the deployed value, not a guess). */
export declare const AUTO_CONSOLIDATE_COOLDOWN_MS: number;
/** Parse a consolidation timestamp. SQLite's CURRENT_TIMESTAMP format
 *  ("YYYY-MM-DD HH:MM:SS", UTC without a zone designator) must not be
 *  reinterpreted in the gateway's local timezone: normalize it to UTC before
 *  parsing (round-3 review P2-1). Unparseable values return NaN and the caller
 *  treats them conservatively. */
export declare function parseConsolidationTimestamp(value: string | undefined): number;
export interface AdapterOptions {
    log?: AdapterLog;
    /** Fixed store root for this adapter instance. Capturing it once prevents
     * environment changes or daemon overrides from splitting one session across
     * different SQLite/workspace roots. */
    root?: string;
    /** Phase-1 extraction provider; defaults to a channel-backed
     *  LlmExtractProvider. Without a host channel the durable queue blocks
     *  (never burning attempts); an explicit override still wins. */
    extract?: ExtractProvider;
    /** Harness-embedded model channel. When present the engine builds its
     *  default providers around it (extraction + automatic consolidation);
     *  an explicit `extract` provider override still wins for Phase 1. */
    channel?: LlmChannel;
    /** Phase-2 route. Defaults to `channel`; harness adapters pass a channel
     *  scoped to the store/plugin lifetime so a retiring session's abort cannot
     *  cancel a consolidation mid-run. */
    consolidateChannel?: LlmChannel;
    /** Harness-specific read/shell tool-name sets for usage telemetry; the
     *  engine defaults to the codex-style superset. */
    toolPreset?: HarnessToolPreset;
    /** This adapter's host (e.g. "dsh"). Used to scope host-wide scans
     *  (backfill without explicit session ids) to sessions this adapter owns;
     *  when omitted it is derived from the first sessionCreated call. */
    host?: string;
    /** Injection budget override. May be a live accessor so a settings-level
     *  change (set OR cleared) is honoured without rebuilding the adapter. */
    injectBudgetTokens?: number | (() => number | undefined);
    /** Harness adapters enable this so hooks only persist a checkpoint and the
     * model runs in the durable worker. Direct core callers retain the legacy
     * inline behavior unless they opt in. */
    durableQueue?: boolean;
    /** Optional external pause predicate (e.g. a dormant sweep re-checking the
     *  live workspace policy). Evaluated at every commit boundary in addition to
     *  the adapter's explicit pause() flag. */
    pauseWhen?: () => boolean;
    /** Phase-2 commit predicate. Workspace-scoped adapters pass their live gate;
     *  global-scope adapters omit it so one workspace cannot cancel the shared
     *  store's consolidation. */
    consolidatePaused?: () => boolean;
    /** B5 preview parity: the retrieval backend for the reserved
     *  {@link MemcurioAdapter.buildDynamicContext} host API. A LIVE accessor (the
     *  plugin passes the volatile Settings value) so flipping the setting is
     *  honored without rebuilding the adapter; omitted defaults to the core
     *  default (lexical). */
    searchBackend?: () => SearchBackendKind;
}
/** Outcome of one MEMORY.md block-table backfill (B3/B4). */
export interface MemoryBlocksBackfillResult {
    /** missing: no MEMORY.md; degraded: unreadable-in-full (nothing rebuilt);
     *  fresh: the content token already matches; rebuilt: tables rewritten. */
    status: "missing" | "degraded" | "fresh" | "rebuilt";
    /** sha256 content token of the handbook that is now mirrored. */
    token?: string;
    /** Block drafts parsed from the handbook (rebuilt only). */
    blocks?: number;
    /** Source edges written (rebuilt only). */
    sources?: number;
    /** Blocks whose content changed since the previous backfill. */
    reinforced?: number;
    /** Blocks that vanished from the handbook and were soft-deleted. */
    softDeleted?: number;
}
export declare class MemcurioAdapter {
    #private;
    private readonly sessions;
    private readonly root;
    private readonly log;
    /** Phase-1 provider (harness-channel default or explicit override);
     *  public so harness adapters can inspect the resolved provider name. */
    readonly extract: ExtractProvider;
    /** Phase-2 channel (the DSH plugin wraps ctx.llm). When undefined,
     *  automatic consolidation uses the rule provider. Harness adapters pass a
     *  store-scoped channel so a retiring session's abort cannot cancel a
     *  consolidation mid-run. */
    private readonly consolidateChannel;
    /** Read-only tool names that count as memory reuse (usage telemetry).
     *  Harness-specific overrides come from the adapter's toolPreset; the
     *  default is the codex-style superset. Writes must never inflate usage
     *  stats or be able to fake telemetry, so only these names ever count. */
    private readonly readTools;
    /** Shell tool names whose command string is parsed lexically for
     *  memory-file reads (never executed). */
    private readonly shellTools;
    private host;
    private readonly injectBudgetTokens;
    private readonly durableQueue;
    private workerPromise;
    private retryTimer;
    private retryDueAt;
    private workspaceListCache;
    /** Retired adapters must never drain again: their channel may be aborted
     *  (harness dispose), so a late retry would burn job attempts into the
     *  dead-letter path for a non-model reason. The durable queue waits for
     *  the next live session's drain instead. */
    private disposed;
    /** Workspace memory gate: a paused adapter keeps its in-memory session
     *  evidence but performs no autonomous work and no checkpoint writes. */
    private paused;
    private readonly pauseWhen;
    private readonly consolidatePaused;
    /** B5: live retrieval backend accessor for buildDynamicContext (undefined =
     *  core default). Read on every build, never cached: a volatile Settings
     *  change must apply to the next retrieval. */
    private readonly searchBackend;
    constructor(opts?: AdapterOptions);
    state(sessionId: string): SessionState | undefined;
    /** Stop this adapter's autonomous work. Harness adapters call this when the
     *  session they serve is retired: pending jobs stay durable in SQLite and
     *  are drained by the next live session's adapter instead. */
    dispose(): void;
    /** Pause autonomous work without disposing: the durable queue keeps its
     *  jobs, the in-memory evidence survives, and no timer remains armed. */
    pause(): void;
    /** Resume a paused adapter. The plugin bootstraps the drain; this method only
     *  re-opens the gates so a scheduled wake can run. */
    resume(): void;
    isPaused(): boolean;
    sessionCreated(sessionId: string, workdir: string, host: string): Promise<void>;
    messageSeen(sessionId: string, partId: string, details?: {
        kind?: EvidenceInput["kind"];
        text?: string;
        messageId?: string;
    }): Promise<void>;
    /** Record a message role from the host's message object (RESERVED engine API: no DSH-plugin caller today). The role is not a Part
     * field; when it arrives after a streamed part, update the stored evidence
     * in place so the final snapshot has the correct user/assistant class. */
    messageRoleKnown(sessionId: string, messageId: string, kind: EvidenceInput["kind"]): void;
    /** Drop one evidence part; returns whether it existed (callers use this to
     *  tell an evidence-bearing prune from a tool-result/annotation prune). */
    messageRemoved(sessionId: string, partId: string): boolean;
    messageRemovedByMessage(sessionId: string, messageId: string): void;
    /** Replace the in-memory message-part view with the authoritative messages
     * returned by the host at idle/close. This repairs missed deltas and removes
     * parts that the stream reported as deleted. */
    messageSnapshot(sessionId: string, items: ReadonlyArray<{
        partId: string;
        messageId?: string;
        kind: EvidenceInput["kind"];
        text?: string;
    }>): void;
    /** In-memory evidence collected from streamed parts (bounded). Harnesses
     *  fall back to this when the host API no longer serves the final
     *  transcript (e.g. a session was deleted before the fetch) so the final
     *  checkpoint is not an empty shell that supersedes richer idle evidence. */
    memoryEvidenceSnapshot(sessionId: string): ReadonlyArray<{
        partId: string;
        messageId?: string;
        kind: EvidenceInput["kind"];
        text?: string;
    }>;
    /** Add host-owned transcript evidence to the in-memory checkpoint. The
     * reader is adapter-specific; this shared method only applies the bounded
     * collection guard before the next durable snapshot is written. */
    transcriptEvidence(sessionId: string, items: readonly EvidenceInput[]): void;
    toolExecuted(sessionId: string, tool: string, details?: {
        filePath?: string;
        path?: string;
        command?: string;
    }): Promise<void>;
    /** Workspace listing with a short TTL so a burst of tool events reuses one
     *  walk; the listing only feeds usage counts and refreshes within 5s. */
    private workspaceFiles;
    /** A4/R1P2: ONE usage registration per interaction for a set of memory
     *  workspace rels. MEMORY.md is NOT a stage-1 key: a native read/grep of the
     *  handbook reuses the Task Group blocks it contains, so it goes through the
     *  same block→citation resolver core/read.ts uses (per-call block cap) and the
     *  result is merged into a SINGLE registerMemoryUsage call — the same rollout
     *  named both directly (a rollout_summaries/ read) and by a block citation
     *  then counts once per interaction. memory_summary.md stays derived routing
     *  data and never counts. */
    private registerReadUsage;
    /** Map a read-path file (or citation-bearing text) to stage-1 usage. Paths
     *  must be absolute workspace paths; text is scanned for rollout_summaries/
     *  citations. A directory read (grep/list on a memory folder) counts every
     *  memory file under that folder, mirroring codex's kind-level search usage. */
    memoryUsageFromPath(filePath: string): Promise<void>;
    /** Batched single-walk usage registration: resolve every candidate against
     *  one workspace listing and ONE Index open/close (one registerMemoryUsage
     *  call) so one toolExecuted with many shell operands never walks the
     *  workspace or opens SQLite per candidate. A directory operand expands to
     *  its subtree only for search-type commands (caller sets subtree=true);
     *  plain read commands treat it as a no-op. */
    private memoryUsageFromPaths;
    /** Entry-side retention recycle: stagePruneRetention (db.ts) atomically
     *  recycles deleted rows and never-selected pending rows older than
     *  maxUnusedDays, RETURNING the deleted rows ({ rollout_key,
     *  artifact_filename }) so the entry side unlinks their summary artifacts. */
    private stagePruneRetentionWithRows;
    /** Conservatively extract path operands of whitelisted read-only commands
     *  from a shell command string. Tokens are never executed: the command text
     *  is only split on whitespace, and a path must be a plain operand of an
     *  exact whitelisted command name to be considered. Quoted segments
     *  ("a b.md") are extracted first so a quoted path with spaces survives
     *  whitespace splitting as one token and embedded metacharacters (e.g.
     *  "a; b") never act as delimiters. */
    private pathsFromShellCommand;
    sessionIdle(sessionId: string): Promise<void>;
    sessionCompacted(sessionId: string, summary?: string): Promise<void>;
    sessionEnded(sessionId: string): Promise<{
        staged: boolean;
        queued: boolean;
    }>;
    /** Crash/lost-session catch-up (A1): a session whose process died before
     *  `session.idle`/`session.deleted` never got a durable checkpoint (the host
     *  only enqueues on those events). Scan persisted session rows that have no
     *  extraction job at all and enqueue a `backfill` checkpoint through the
     *  normal queue. Duplicate-safe: the queue's unique idempotency key and the
     *  stale-checkpoint-superseded rule in extractionClaim() already guard
     *  against double work, and a session that ever produced a job is never
     *  re-enqueued (completed work is never replayed).
     *  LIMITATION: raw evidence lives only in the harness process (in-memory),
     *  so a crash loses it; the optional `evidenceFor` callback lets the harness
     *  re-fetch the transcript from its own API (best effort). Without it the
     *  checkpoint carries just the persisted session row (workdir/summary) and
     *  the LLM decides whether that alone is worth remembering. No schema
     *  changes: sessions + extraction_jobs are the only tables involved. */
    backfillUnprocessedSessions(sessionIds?: readonly string[], evidenceFor?: (sessionId: string) => Promise<readonly BackfillEvidenceItem[] | undefined>): Promise<number>;
    /** Publish the store's dirty token AFTER its enqueue transaction committed.
     *  The sweep compares this token with the value it last settled, so a job
     *  enqueued while nobody was looking is never missed; a failed write costs one
     *  extra full pass (startup), never a lost job. Deliberately a plain write:
     *  this runs on every checkpoint and must not fsync. */
    private publishActivity;
    /** Drain durable jobs outside the host event request. Only one drain runs
     * per adapter; a failed job remains pending/dead in SQLite and schedules its
     * next retry without blocking future Hook responses. */
    /** One-shot recovery for jobs dead-lettered by the pre-repair policy gate:
     *  the reply parser now repairs false-positive lines, so those rejections
     *  get exactly one more attempt each. Called once per store at startup; the
     *  audit is written only when something actually moved. */
    /** Backfill the lifecycle origin for a store created before the marker
     *  existed (or whose origin write failed). One extra open per legacy store,
     *  then never again. Also repairs a missing dirty token when the store still
     *  holds non-terminal work, so the token protocol cannot settle it by
     *  accident. */
    ensureStoreOrigin(): Promise<void>;
    requeuePolicyRejectedExtractions(): Promise<number>;
    processPendingExtractions(limit?: number, deadline?: number): Promise<QueueDrainResult[]>;
    /** Epoch ms of the next scheduled worker wake, or undefined when none is
     *  armed. Exposed for tests and queue observability; never a scheduling
     *  input (the durable queue is the source of truth). */
    nextWakeDueAt(): number | undefined;
    /** Codex-style automatic Phase 2: drain pending extractions first, then run
     *  a consolidation when there is pending work (unapplied notes or
     *  never-selected stage-1 rows inside the window). Runs at most once per
     *  cooldown after a success / backoff after a failure (codex-style
     *  scheduling). Best-effort and detached: failures are logged, never thrown
     *  into the host event path; the workspace lease still serializes against
     *  manual curate runs. A model route that fails commits nothing (codex
     *  parity): the materialized workspace diff keeps the work pending for the
     *  next trigger, so a transient failure can never consume a batch into
     *  degraded memory. */
    /** Model channel for automatic Phase 2. MEMCURIO_LLM_PROVIDER=none keeps the
     *  documented kill-switch: consolidation falls back to the rule provider
     *  while Phase-1 extraction still uses the embedded host channel (the plugin
     *  passes it straight to the extract provider). The harness passes a
     *  store-scoped channel so a retiring session's abort cannot cancel a
     *  consolidation mid-run. */
    private modelChannel;
    /** Store-level single-flight. Deliberately NOT an async method: returning
     *  the stored promise itself keeps dedupe observable (p1 === p2) and lets a
     *  test distinguish "merged into the in-flight run" from "lost the workspace
     *  lease downstream". */
    maybeConsolidate(): Promise<void>;
    /** A1-extra: entry-side retention cleanup. Pruned-but-never-selected
     *  stage-1 rows are dead weight; without this, a consolidation that never
     *  succeeds (or never runs) grows stage1_outputs unbounded. Idempotent with
     *  the same call inside the consolidation commit transaction. Deleted rows
     *  are returned so their summary artifacts go through the A2 prune outbox
     *  (archive + ledger) instead of being unlinked directly.
     *  R2-1: callers MUST gate this behind entryRetentionSafety(); it must never
     *  run over a store whose crash recovery has not converged. */
    private pruneEntryRetention;
    /** R3-S6: the destructive entry-side retention step runs INSIDE the
     *  workspace write lease, after recovery has converged. Without it the prune
     *  could delete an artifact/orphan while another process holds the lease
     *  (e.g. a restore re-checking provenance under it), which contract.md used
     *  to deny by claiming the entry path was serialized.
     *
     *  Deliberately SYNCHRONOUS on the caller's Index connection: the step was
     *  synchronous before the lease was added, and making it async (an extra
     *  Index.open + await inside the turn/end event handler) shifted the event
     *  ordering — a dispose-time pause could land before the retire-time
     *  extraction drain, turning a routed-provider failure into a paused release
     *  (plugin-telemetry regression). The lease acquire/prune/release sequence
     *  never yields, so the caller's ordering is unchanged. */
    private pruneEntryRetentionWithLease;
    /**
     * Content-token driven backfill of the v12 block mirror (memory_blocks +
     * memory_block_sources). CALLERS ARE THE MOAT: only adoption/bootstrap and
     * the engine drain invoke this — never `Index.create` and never a search hot
     * path (an open must not pay for a handbook parse, and a read must never
     * rebuild tables as a side effect; that was the review's explicit condition).
     *
     * Guards:
     * - MEMORY.md is read LENIENTLY. Missing means "nothing to mirror"; a
     *   TRUNCATED read means the middle of the file is unknown, so the mirror is
     *   NOT rebuilt from partial content (that would soft-delete live blocks and
     *   drop their citation protection). The skip is audited once per size.
     * - The sha256 content token (memory_blocks_content_hash) makes the steady
     *   path a single read + compare.
     * - A handbook edit is picked up by the next boot/drain, exactly the
     *   "rebuild on the next boot after MEMORY.md changed" requirement.
     */
    private syncMemoryBlocksWithIndex;
    /** Public backfill entry point for the plugin's adoption/bootstrap and
     *  dormant-sweep hooks. Opens its own connection; the drain path reuses the
     *  connection it already holds via the private variant. */
    syncMemoryBlocks(options?: {
        reason?: string;
    }): Promise<MemoryBlocksBackfillResult>;
    /** R2-1: the entry-side retention prune may only run on a recovered store.
     *  A pending generation's ROLLBACK side may still cite evidence the prune
     *  would delete; the recovery then restores the citation to a file that is
     *  already gone and every later model-backed consolidation fails
     *  deterministically on provenance validation (round-2 review P1-1).
     *  Recovery runs first (under its own workspace lease); only a store that is
     *  clean afterwards may be pruned. pending/skipped/error means "unknown",
     *  never "safe": the destructive step is skipped this pass and the rest of
     *  the pipeline still runs — runConsolidation's own recovery then parks the
     *  store as blocked(recovery) exactly as before. */
    private entryRetentionSafety;
    private runMaybeConsolidate;
    buildStaticContext(workdir: string, budgetTokens?: number): Promise<string>;
    /** P2-3: write ONE bounded audit row naming the degraded static-context
     *  phase and a sanitized failure category, at most once per cooldown. Never
     *  throws: the read-only store that caused the degradation is also the store
     *  that cannot record it. */
    private recordStaticContextDegraded;
    /** Reserved engine API (v2.1): the plugin no longer injects per-turn hits;
     *  kept for host integrations and the workbench's manual simulator. */
    buildDynamicContext(workdir: string, query: string, budgetTokens?: number): Promise<string>;
    /** Record that a dynamic retrieval query produced no injectable hit.
     *  Diagnostics only — a silent miss is indistinguishable from "no memory
     *  matches" in the audit tail. Reserved engine API (v2.1): the plugin no
     *  longer runs a per-turn retrieval, so only host integrations call this. */
    recordDynamicMiss(workdir: string, query: string): Promise<void>;
    private addEvidence;
    private snapshotFor;
    private enqueueSnapshot;
    /** Classify an automatic-Phase-2 failure. Aborts (caller/host) never arm
     *  the failure backoff; timeouts and provider errors do. */
    private static failureKindOf;
    private scheduleRetry;
    private scheduleNextWake;
}
interface QueueDrainResult {
    status: "empty" | "blocked" | "completed" | "retry" | "dead" | "fenced" | "paused";
    jobId?: string;
    staged?: boolean;
    retryInMs?: number;
}
export {};
