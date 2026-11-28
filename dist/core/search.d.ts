import { type SearchBackendKind } from "./search-backend.js";
export interface MemoryHit {
    rel: string;
    line: number;
    content: string;
    score: number;
    /** True for an ad-hoc note that has not been folded into MEMORY.md yet:
     *  the hit is real, but it is not part of the durable handbook until the
     *  next consolidation. */
    pending?: boolean;
    /** Every file/line carrying this exact line after global de-duplication.
     *  Present only when the line occurs in more than one location; the first
     *  entry is the primary `rel`/`line` the hit is ranked under. Boilerplate
     *  lines that appear in hundreds of files become ONE hit with a locator list
     *  instead of filling the whole top-K window (A6). */
    locators?: ReadonlyArray<{
        rel: string;
        line: number;
    }>;
    /** Number of distinct files the deduplicated line occurs in (>= 2 only). */
    files?: number;
}
/** Default/ceiling for the model-facing `memory_search` window (A6). A caller
 *  that passes anything else is clamped instead of rejected: an out-of-range
 *  top-K used to throw a TypeError from the tool argument validator. */
export declare const DEFAULT_SEARCH_TOP_K = 10;
export declare const MAX_SEARCH_TOP_K = 50;
/** Clamp one top-K value into [1, MAX_SEARCH_TOP_K]; non-numbers fall back to
 *  the default. Never throws (A6 acceptance: topK out of range must clamp,
 *  not TypeError). */
export declare function clampSearchTopK(value: unknown): number;
/** Upper bound on the locator list a merged hit carries: the hit count is
 *  already bounded, but a boilerplate line repeated in 400 files must not turn
 *  one tool result into a second corpus listing. */
export declare const MAX_LOCATORS_PER_HIT = 50;
/** Codex-style usage telemetry: register that memory artifacts were actually
 *  reused (read by the model / cited / hit by search). Each referenced
 *  rollout summary (or rollout key) bumps its stage-1
 *  `usage_count`/`last_usage`, which drives the Phase 2 selection window.
 *  Entries may be workspace-relative paths (optionally with a `:line` or
 *  `:line-end` suffix), text containing formal citation LINES
 *  (`- rollout_summaries/<file>.md`, the one grammar in capacity.ts), or bare
 *  rollout keys. */
/** Returns the rollout keys actually counted (rows that exist in
 *  stage1_outputs and received a usage bump); unknown keys/citations are
 *  silently dropped. Callers that surface usage to a UI should only
 *  propagate the returned keys. */
export declare function registerMemoryUsage(root: string, rels: readonly string[], options?: {
    isPaused?: () => boolean;
}): Promise<string[]>;
/** One `# Task Group:` block of MEMORY.md and the rollout summaries it cites
 *  (the provenance lines under `### rollout_summary_files`). */
export interface MemoryBlock {
    /** Task Group name (the header text after `# Task Group: `). */
    header: string;
    /** 1-based inclusive line range of the block in MEMORY.md. */
    startLine: number;
    endLine: number;
    /** Cited rollout summary filenames (no directory prefix), deduplicated. */
    citations: string[];
}
/** One usage target: a MEMORY.md block id plus the rollout refs it cites. */
export interface MemoryUsageBlock {
    /** Stable per-block identity for per-turn de-duplication. */
    key: string;
    refs: string[];
}
/** Resolution of memory-usage refs for one read/cite/search interaction. */
export interface MemoryUsagePlan {
    /** MEMORY.md blocks touched, in document order, deduped and capped. */
    blocks: MemoryUsageBlock[];
    /** Direct rollout refs (workspace-relative rollout path or bare rollout key)
     *  that count without a MEMORY.md mapping. */
    refs: string[];
    /** Blocks dropped by the per-call block cap. */
    droppedBlocks: number;
}
/** Per-call block cap: one broad read/cite must not bump an entire handbook's
 *  worth of provenance rows (A4: "单次最多 8 块"). */
export declare const MAX_USAGE_BLOCKS_PER_CALL = 8;
/** Per-block citation cap (block → citation 上限). */
export declare const MAX_USAGE_REFS_PER_BLOCK = 8;
/** Parse MEMORY.md into Task Group blocks with their cited rollout summaries. A
 *  block runs from its header line up to the line before the next header.
 *  Derived from the ONE handbook parser (capacity.ts#parseMemoryGroups) with
 *  1-based line numbers added: a second structural parser used to disagree
 *  with the keep-set/provenance validator about citations (round-3 O1). */
export declare function parseMemoryBlocks(memory: string): MemoryBlock[];
/** One locator resolved to usage: a workspace file plus an optional 1-based
 *  line range inside it. A locator without a line means "the whole file". */
export interface MemoryUsageLocator {
    rel: string;
    line?: number;
    lineEnd?: number;
}
/** Resolve one set of locators into MEMORY.md block usage plus direct rollout
 *  refs. MEMORY.md is read through the lenient reader so an oversize
 *  hand-edited handbook still yields the blocks it does contain instead of
 *  wedging telemetry. `memory_summary.md` is deliberately ignored: the summary
 *  is derived routing data and does not count as memory reuse (A4). */
export declare function resolveMemoryUsage(root: string, locators: readonly MemoryUsageLocator[], options?: {
    maxBlocks?: number;
}): MemoryUsagePlan;
/** Resolve `memory_cite` entries into a usage plan: `MEMORY.md:10-14` /
 *  `MEMORY.md` expanded to the blocks they cover, everything else passed
 *  through to {@link registerMemoryUsage} unchanged (rollout paths, bare
 *  rollout ids, free text with embedded citations). `memory_summary.md` never
 *  counts (A4), and blank entries are dropped. */
export declare function resolveCitationUsage(root: string, entries: readonly string[], options?: {
    maxBlocks?: number;
}): MemoryUsagePlan;
/** All rollout refs a plan counts (block citations + direct refs). */
export declare function usageRefsOfPlan(plan: MemoryUsagePlan): string[];
/** Line-oriented search over the memory workspace. Candidate collection is
 *  delegated to a {@link ./search-backend.ts SearchBackend} (B5): the lexical
 *  backend keeps the original full-workspace scan, while the fts5 backend answers
 *  from the derived token index (two-character CJK recall) and falls back to
 *  lexical on any failure. The second pass is shared by both: it scores with
 *  inverse document frequency (a rare, specific term outweighs a ubiquitous
 *  one) plus a phrase bonus for multi-word queries, de-duplicates identical
 *  lines across the WHOLE workspace (one hit with a multi-file locator list, not
 *  N hits of the same boilerplate), then caps hits per entry so one verbose file
 *  cannot fill the window. Files above the workspace size limit are skipped with
 *  one audit row instead of failing the search. Hits are injection-filtered by
 *  the backend and re-redacted at read time. Matches against rollout summary
 *  files bump the corresponding stage-1 usage stats, and a MEMORY.md hit bumps
 *  the provenance of the block it lands in, so the selection window tracks real
 *  reuse (A4/A6). */
export declare function searchMemory(root: string, query: string, topK: number, opts?: {
    trackUsage?: boolean;
    isPaused?: () => boolean;
    /** Internal/testing override of the per-call scan budget. */
    maxScanBytes?: number;
    /** Internal/testing override of the per-call line budget. */
    maxScanLines?: number;
    /** Internal/testing override of the per-call wall-clock budget. */
    maxScanMs?: number;
    /** B5 retrieval backend: `lexical` (default; the previous behavior) or
     *  `fts5` (index-backed candidate superset). An fts5 failure falls back to
     *  lexical and audits `search.backend_fallback`. */
    backend?: SearchBackendKind;
}): Promise<{
    hits: MemoryHit[];
    blocked: number;
    truncated?: boolean;
    degraded?: boolean;
}>;
