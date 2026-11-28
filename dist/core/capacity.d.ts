/** MEMORY.md soft ceiling (advisory). */
export declare const MEMORY_SOFT_BYTES: number;
/** MEMORY.md hard ceiling (enforced on growth). */
export declare const MEMORY_HARD_BYTES: number;
/** One Task Group soft ceiling (advisory). */
export declare const GROUP_SOFT_BYTES: number;
/** One Task Group hard ceiling (enforced on growth). */
export declare const GROUP_HARD_BYTES: number;
/** Task Group count soft ceiling (advisory). */
export declare const GROUP_COUNT_SOFT = 24;
/** Task Group count hard ceiling (enforced on growth). */
export declare const GROUP_COUNT_HARD = 32;
/** The ad-hoc remember group soft ceiling (it is a list, not a task group). */
export declare const ADHOC_SOFT_BYTES: number;
/** The ad-hoc remember group hard ceiling (enforced on growth). */
export declare const ADHOC_HARD_BYTES: number;
/** Capacity rejections back off for six hours: the fix is an operator/model
 *  edit, not a retry, and the normal 1h/6h provider backoff would re-run the
 *  same deterministic gate. */
export declare const CAPACITY_BACKOFF_MS: number;
/** Archived pruned content is kept for at least this many days ("one retention
 *  window") regardless of the caller's configured window. */
export declare const PRUNE_ARCHIVE_MIN_RETENTION_DAYS = 1;
/** Marker for the ad-hoc group header. The consolidator owns the canonical
 *  constant; callers pass it in so this module never duplicates the string. */
export interface MemoryParseOptions {
    /** Exact (trimmed) header of the ad-hoc group, exempt from citation duty. */
    adhocHeader?: string;
}
export interface MemoryGroup {
    /** First line, trimmed. */
    header: string;
    /** 0-based line index of the header line. */
    lineIndex: number;
    /** Group text verbatim (header line through the line before the next group). */
    text: string;
    bytes: number;
    /** rollout_summaries/<name>.md filenames cited by this group, deduped. */
    citations: string[];
    adhoc: boolean;
}
export interface MemoryParse {
    /** Text before the first Task Group header (must be blank for a valid handbook). */
    preamble: string;
    groups: MemoryGroup[];
    /** Union of every group's citations (stable first-seen order). */
    citedFilenames: string[];
}
/** THE citation grammar: one MEMORY.md citation line is
 *  `- rollout_summaries/<safe-name>.md` (a list item, one space after the
 *  dash, the name bounded to 128 chars). This is the single definition —
 *  search/restore/consolidate import {@link citationLineFilename} or build
 *  their global matcher from this source instead of re-declaring a variant
 *  (round-3 optimality O1: a divergent loose copy counted
 *  `-rollout_summaries/a.md`, which the keep-set and provenance validator did
 *  not, so one line could count as usage without being protected/validated).
 *  Non-global on purpose: line classification has no shared lastIndex state. */
export declare const CITATION_LINE_RE: RegExp;
/** Filename cited by ONE MEMORY.md citation line, or undefined for any other
 *  line. The single-line entry point of the shared grammar: the R2-7
 *  stale-citation degrader removes citation LINES, so it must classify them
 *  with the same regex the keep-set/validator use. */
export declare function citationLineFilename(line: string): string | undefined;
/** ONE structural parse of a MEMORY.md handbook. Provenance validation and the
 *  retention keep-set both consume this: a block is cited iff a line inside it
 *  carries a rollout_summaries/<file>.md reference. */
export declare function parseMemoryGroups(content: string, opts?: MemoryParseOptions): MemoryParse;
/** Filenames of every rollout summary cited by a MEMORY.md handbook. */
export declare function parseCitedRolloutFilenames(content: string): string[];
/** Stable identity of one Task Group block: sha256 of its trimmed header,
 *  truncated to 16 hex chars. The header is the block's identity in the
 *  handbook: renaming a block creates a new block (the old one is soft-deleted
 *  with its sources intact), while edits INSIDE the block keep the identity and
 *  only change its content hash (last_reinforced_at). */
export declare function memoryBlockId(header: string): string;
/** Header-level flags a block carries as metadata lines directly under its Task
 *  Group header: `pinned: user` (never prune this block's sources) and
 *  `stale: true` (only a prune candidate, no protection). The paragraph ends at
 *  the first blank line, so a `pinned:`-looking fact inside the body never
 *  changes retention semantics. */
export interface MemoryBlockFlags {
    pinned: boolean;
    /** Attribution after `pinned:` (e.g. "user"); undefined when not pinned. */
    pinnedBy?: string;
    stale: boolean;
}
/** Parse the header paragraph flags of ONE block (see {@link MemoryBlockFlags}). */
export declare function parseBlockHeaderFlags(group: MemoryGroup): MemoryBlockFlags;
/** One parsed block, ready for the memory_blocks backfill. */
export interface MemoryBlockDraft {
    /** sha256(header)[:16] — see {@link memoryBlockId}. */
    blockId: string;
    /** The trimmed `# Task Group:` header line. */
    taskGroup: string;
    /** sha256 of the whole block text (header through the last line). */
    contentHash: string;
    /** rollout_summaries/<file>.md filenames cited by this block. */
    citations: string[];
    pinned: boolean;
    pinnedBy?: string;
    stale: boolean;
}
/** Parse every Task Group block of a handbook into backfill drafts. The ad-hoc
 *  group is included like any other block (it simply has no citations and is
 *  exempt from provenance duty elsewhere). */
export declare function parseMemoryBlocks(content: string, opts?: MemoryParseOptions): MemoryBlockDraft[];
/** Content token that drives the block-table backfill: sha256 of the raw
 *  handbook text. Equal token means memory_blocks/sources already mirror the
 *  file and no rebuild is needed (meta key `memory_blocks_content_hash`). */
export declare function memoryBlocksToken(content: string): string;
export type CapacityCode = "memory-hard" | "group-hard" | "adhoc-hard" | "group-count-hard";
/** One hard capacity violation. Carries the byte counts the caller must hand
 *  back to the writer (the model can only shrink if it knows the numbers). */
export interface CapacityViolation {
    code: CapacityCode;
    /** Workspace-relative file the limit belongs to (always MEMORY.md today). */
    rel: string;
    /** Human-readable reason with current/target/limit bytes. */
    message: string;
    /** Bytes on disk before this write. */
    currentBytes: number;
    /** Bytes the rejected write would have produced. */
    targetBytes: number;
    /** The cap that was exceeded. */
    limitBytes: number;
    /** Task Group header for per-group/group-count violations. */
    header?: string;
}
export interface MemoryCapacityReport {
    /** Bytes of the candidate MEMORY.md. */
    bytes: number;
    /** Bytes of the previous MEMORY.md (0 when absent). */
    previousBytes: number;
    groups: number;
    previousGroups: number;
    parse: MemoryParse;
    /** Advisory messages (soft ceilings crossed). Never fatal. */
    soft: string[];
    /** Hard violations (growth beyond a hard ceiling). */
    violations: CapacityViolation[];
}
/** Measure a candidate MEMORY.md against the capacity model. Growth-only
 *  enforcement: a candidate that is not larger than the previous file (per
 *  object) is always allowed, even above the hard cap. */
export declare function measureMemoryCapacity(content: string, previous?: string, opts?: MemoryParseOptions): MemoryCapacityReport;
/** Capacity verdict for one provider/commit write. Only MEMORY.md is bounded
 *  by this model; memory_summary.md has its own token budget (budget.ts) and
 *  raw/rollout artifacts are inputs the consolidator never writes. */
export declare function measureWriteCapacity(rel: string, previous: string, next: string, opts?: MemoryParseOptions): MemoryCapacityReport | undefined;
/** Operator-facing repair hint for a rejection caused by a PRE-EXISTING
 *  over-hard object: the write is refused because the candidate would grow an
 *  object that is ALREADY above its hard ceiling. That is a store repair
 *  condition (shrink the object), not a provider bug, and no retry can change
 *  it. R2-P2: a rule-only store used to park blocked(capacity) forever with a
 *  bare byte message, so neither the model nor the user learned what to do. */
export declare function overHardRepairHint(violation: CapacityViolation): string | undefined;
/** A hard capacity rejection. Distinct from every provider/transport error so
 *  the engine can park it as blocked(capacity) without consuming the retry
 *  budget (a retry cannot change the input size). A rejection on an object that
 *  was ALREADY over hard additionally carries a repairHint: the operator (or
 *  the model) must shrink the store, retrying cannot help. */
export declare class CapacityError extends Error {
    readonly rel: string;
    readonly code: CapacityCode;
    readonly currentBytes: number;
    readonly targetBytes: number;
    readonly limitBytes: number;
    readonly header?: string;
    /** Present when the rejection is a pre-existing over-hard repair condition
     *  (current object already above its ceiling before this write). */
    readonly repairHint?: string;
    constructor(violation: CapacityViolation);
}
/** Narrow an unknown error to the capacity rejection marker (cross-module
 *  callers must not depend on instanceof identity alone after bundling). */
export declare function isCapacityError(err: unknown): err is CapacityError;
/** A13 fail-soft: when a summary is over its token budget, drop engine-style
 *  routing lines (bullets under "## What's in Memory") until it fits. This
 *  only ever removes SUMMARY index lines — never a MEMORY.md block: capacity
 *  is never a reason to forget a fact. Returns the input unchanged when no
 *  line can be dropped. */
export declare function shrinkSummaryIndexToBudget(summary: string, maxTokens: number): string;
