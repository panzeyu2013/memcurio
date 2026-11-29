import { citationLineFilename, parseMemoryGroups } from "./capacity.js";
import { Index } from "./db.js";
import { auditRecoveryDegrade } from "./generation.js";
import { isReadFaceRecoveryPending } from "./inject.js";
import { readLenientText } from "./lenient.js";
import { indexDb } from "./paths.js";
import { redactSecrets } from "./sanitize.js";
import {
  collectCandidates,
  normalizeSearchBackend,
  type SearchBackendKind,
  type SearchBudgets,
} from "./search-backend.js";
import { CJK_CHAR } from "./search-index.js";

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
  locators?: ReadonlyArray<{ rel: string; line: number }>;
  /** Number of distinct files the deduplicated line occurs in (>= 2 only). */
  files?: number;
}

/** Default/ceiling for the model-facing `memory_search` window (A6). A caller
 *  that passes anything else is clamped instead of rejected: an out-of-range
 *  top-K used to throw a TypeError from the tool argument validator. */
export const DEFAULT_SEARCH_TOP_K = 10;
export const MAX_SEARCH_TOP_K = 50;

/** Short busy budget for fail-soft search diagnostics (skip/fallback audit
 *  rows). A held write lock must degrade the search, never stall it for the
 *  20s write budget. */
const SEARCH_AUDIT_BUSY_TIMEOUT_MS = 250;

/** Clamp one top-K value into [1, MAX_SEARCH_TOP_K]; non-numbers fall back to
 *  the default. Never throws (A6 acceptance: topK out of range must clamp,
 *  not TypeError). */
export function clampSearchTopK(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SEARCH_TOP_K;
  }
  const rounded = Math.trunc(value);
  if (rounded < 1) {
    return 1;
  }
  return rounded > MAX_SEARCH_TOP_K ? MAX_SEARCH_TOP_K : rounded;
}

/** Per-call scan budget: the workspace can hold up to 4096 files × 1 MiB, and
 *  a model can serialize many searches, so one call must never scan the whole
 *  corpus (worst case ≈ 4 GiB). Files past the budget are skipped; normal
 *  memory workspaces are orders of magnitude smaller and never hit it.
 *  Counted in UTF-8 BYTES: the old UTF-16 `text.length` accounting let a CJK
 *  workspace scan ~3x its nominal budget (round-3 optimality O7). */
const MAX_SEARCH_SCAN_BYTES = 32 * 1024 * 1024;
/** Second (independent) budgets behind the byte cap: 32 MiB of newline-dense
 *  text can still mean millions of lines / 2-3 s of blocked event loop, which
 *  the byte cap alone does not bound. Both are per call; a normal workspace is
 *  orders of magnitude below them (a 0.8 MiB/200-file store scans in ~0.1s). */
const MAX_SEARCH_SCAN_LINES = 200_000;
const MAX_SEARCH_SCAN_MS = 2_000;
/** Bound the query-word count: a 10k-char query would otherwise score every
 *  line against thousands of words (query × corpus blow-up). */
const MAX_SEARCH_QUERY_WORDS = 32;
/** Phrase-match bonus: an exact multi-word match must beat scattered terms. */
const PHRASE_SCORE_BONUS = 4;
/** Per-entry hit cap after ranking (one verbose entry cannot fill the window). */
const MAX_HITS_PER_FILE = 3;
/** Upper bound on the locator list a merged hit carries: the hit count is
 *  already bounded, but a boilerplate line repeated in 400 files must not turn
 *  one tool result into a second corpus listing. */
export const MAX_LOCATORS_PER_HIT = 50;

const ROLLOUT_REL_PREFIX = "rollout_summaries/";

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
export async function registerMemoryUsage(
  root: string,
  rels: readonly string[],
  options: { isPaused?: () => boolean } = {},
): Promise<string[]> {
  if (options.isPaused?.()) return [];
  const usedKeys = new Set<string>();
  // Bare rollout keys dedupe per call too: the same key twice in one citation
  // block is one reference, not two (artifact filenames already dedupe via
  // usedKeys). "One unique key counts once per call".
  const pathKeys = new Set<string>();
  for (const raw of rels) {
    const entry = raw.trim();
    if (!entry) {
      continue;
    }
    // Strip a trailing `:line` / `:line-end` suffix from citation entries.
    const stripped = entry.replace(/:\d+(?:-\d+)?$/, "");
    if (stripped.startsWith(ROLLOUT_REL_PREFIX)) {
      const name = stripped.slice(ROLLOUT_REL_PREFIX.length);
      if (name) {
        usedKeys.add(name);
      }
      continue;
    }
    if (stripped.includes("/") || /\s/.test(stripped)) {
      // A workspace path (MEMORY.md, memory_summary.md, skills/…) or text:
      // scan for embedded citations with the ONE shared citation grammar
      // (capacity.ts). The old substring matcher counted
      // "-rollout_summaries/a.md" (no list space) as usage while the keep-set
      // and provenance validator did not (round-3 optimality O1).
      for (const line of stripped.split("\n")) {
        const name = citationLineFilename(line);
        if (name) {
          usedKeys.add(name);
        }
      }
    } else if (!stripped.startsWith("<") && !stripped.includes("| note=")) {
      // Bare rollout key (host|sessionId): match the stage-1 row directly.
      pathKeys.add(stripped);
    }
  }
  if (!usedKeys.size && !pathKeys.size) {
    return [];
  }
  const counted: string[] = [];
  // One unique rollout key counts once per call even when the SAME memory is
  // named in both forms (a `rollout_summaries/<file>.md` entry and its bare
  // `host|sessionId` key): otherwise one citation would bump the row twice and
  // inflate the selection window.
  const seen = new Set<string>();
  const idx = await Index.create(indexDb(root));
  try {
    for (const filename of usedKeys) {
      const row = idx.stageByArtifactFilename(filename.replace(/:\d+(?:-\d+)?$/, ""));
      if (row && !seen.has(row.rolloutKey)) {
        seen.add(row.rolloutKey);
        idx.stageSetUsage(row.rolloutKey);
        counted.push(row.rolloutKey);
      }
    }
    for (const key of pathKeys) {
      if (!seen.has(key) && idx.stageGet(key)) {
        seen.add(key);
        idx.stageSetUsage(key);
        counted.push(key);
      }
    }
  } finally {
    idx.close();
  }
  return counted;
}

// ----------------------------------------------------- MEMORY.md block usage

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
export const MAX_USAGE_BLOCKS_PER_CALL = 8;
/** Per-block citation cap (block → citation 上限). */
export const MAX_USAGE_REFS_PER_BLOCK = 8;

const TASK_GROUP_HEADER = "# Task Group: ";

/** Parse MEMORY.md into Task Group blocks with their cited rollout summaries. A
 *  block runs from its header line up to the line before the next header.
 *  Derived from the ONE handbook parser (capacity.ts#parseMemoryGroups) with
 *  1-based line numbers added: a second structural parser used to disagree
 *  with the keep-set/provenance validator about citations (round-3 O1). */
export function parseMemoryBlocks(memory: string): MemoryBlock[] {
  const parsed = parseMemoryGroups(memory);
  const totalLines = memory.split("\n").length;
  return parsed.groups.map((group, index) => {
    const next = parsed.groups[index + 1];
    return {
      header: group.header.startsWith(TASK_GROUP_HEADER)
        ? group.header.slice(TASK_GROUP_HEADER.length).trim()
        : group.header,
      startLine: group.lineIndex + 1,
      endLine: next === undefined ? totalLines : next.lineIndex,
      citations: [...group.citations],
    };
  });
}

/** One locator resolved to usage: a workspace file plus an optional 1-based
 *  line range inside it. A locator without a line means "the whole file". */
export interface MemoryUsageLocator {
  rel: string;
  line?: number;
  lineEnd?: number;
}

function blockKey(block: MemoryBlock): string {
  return `Task Group: ${block.header}`;
}

/** Resolve one set of locators into MEMORY.md block usage plus direct rollout
 *  refs. MEMORY.md is read through the lenient reader so an oversize
 *  hand-edited handbook still yields the blocks it does contain instead of
 *  wedging telemetry. `memory_summary.md` is deliberately ignored: the summary
 *  is derived routing data and does not count as memory reuse (A4). */
export function resolveMemoryUsage(
  root: string,
  locators: readonly MemoryUsageLocator[],
  options: { maxBlocks?: number } = {},
): MemoryUsagePlan {
  // R2-P3: the same recovery gate as resolveCitationUsage. Native tool reads
  // (engine registerReadUsage) and any other caller must not derive provenance
  // from a half-applied handbook: the lenient reader would happily map the
  // mixed file. Count nothing and let the caller treat the read as degraded.
  if (isReadFaceRecoveryPending(root)) {
    return { blocks: [], refs: [], droppedBlocks: 0 };
  }
  const maxBlocks = options.maxBlocks ?? MAX_USAGE_BLOCKS_PER_CALL;
  const refs: string[] = [];
  const memoRanges: Array<{ start: number; end: number }> = [];
  let wholeMemory = false;
  for (const locator of locators) {
    const rel = locator.rel.trim();
    if (!rel) continue;
    if (rel === "MEMORY.md") {
      if (locator.line === undefined) {
        wholeMemory = true;
      } else {
        const start = Math.max(1, Math.floor(locator.line));
        const end = Math.max(start, Math.floor(locator.lineEnd ?? start));
        memoRanges.push({ start, end });
      }
      continue;
    }
    if (rel === "memory_summary.md") {
      continue;
    }
    // Only a rollout summary locator is itself a usage target; a skill or other
    // workspace file contributes through MEMORY.md provenance, not directly.
    if (!rel.startsWith(ROLLOUT_REL_PREFIX)) {
      continue;
    }
    refs.push(rel);
  }
  const blocks: MemoryUsageBlock[] = [];
  let droppedBlocks = 0;
  if (wholeMemory || memoRanges.length > 0) {
    const memory = readLenientText(root, "MEMORY.md").text;
    const parsed = parseMemoryBlocks(memory);
    const touched: MemoryBlock[] = [];
    for (const block of parsed) {
      const hit = wholeMemory || memoRanges.some((range) => range.start <= block.endLine && range.end >= block.startLine);
      if (hit && !touched.some((entry) => blockKey(entry) === blockKey(block))) {
        touched.push(block);
      }
    }
    for (const block of touched) {
      if (blocks.length >= maxBlocks) {
        droppedBlocks += 1;
        continue;
      }
      blocks.push({
        key: blockKey(block),
        refs: block.citations.slice(0, MAX_USAGE_REFS_PER_BLOCK).map((name) => `${ROLLOUT_REL_PREFIX}${name}`),
      });
    }
  }
  return { blocks, refs: [...new Set(refs)], droppedBlocks };
}

const MEMORY_CITE_ENTRY = /^MEMORY\.md(?::(\d+)(?:-(\d+))?)?$/;

/** Resolve `memory_cite` entries into a usage plan: `MEMORY.md:10-14` /
 *  `MEMORY.md` expanded to the blocks they cover, everything else passed
 *  through to {@link registerMemoryUsage} unchanged (rollout paths, bare
 *  rollout ids, free text with embedded citations). `memory_summary.md` never
 *  counts (A4), and blank entries are dropped. */
export function resolveCitationUsage(root: string, entries: readonly string[], options: { maxBlocks?: number } = {}): MemoryUsagePlan {
  // R2-P3: a citation resolved from a half-applied handbook would count the
  // provenance of a block that is about to be rolled back (the lenient reader
  // happily serves the mixed file). Count nothing while recovery is pending;
  // the caller sees an empty plan and reports the degradation instead of a
  // false usage tick. The gate is the shared read-face predicate (see
  // inject.ts#isReadFaceRecoveryPending), not the marker alone: a leftover
  // manifest with no marker would otherwise map provenance the other faces
  // already report degraded (C7 P2-3).
  if (isReadFaceRecoveryPending(root)) {
    return { blocks: [], refs: [], droppedBlocks: 0 };
  }
  const locators: MemoryUsageLocator[] = [];
  const passthrough: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const memoryCite = MEMORY_CITE_ENTRY.exec(entry);
    if (memoryCite) {
      const start = memoryCite[1] === undefined ? undefined : Number.parseInt(memoryCite[1], 10);
      const end = memoryCite[2] === undefined ? start : Number.parseInt(memoryCite[2], 10);
      locators.push(start === undefined || end === undefined ? { rel: "MEMORY.md" } : { rel: "MEMORY.md", line: start, lineEnd: end });
      continue;
    }
    if (entry === "memory_summary.md" || entry.startsWith("memory_summary.md:")) {
      continue;
    }
    passthrough.push(entry);
  }
  const plan = resolveMemoryUsage(root, locators, options);
  return { ...plan, refs: [...new Set([...plan.refs, ...passthrough])] };
}

/** All rollout refs a plan counts (block citations + direct refs). */
export function usageRefsOfPlan(plan: MemoryUsagePlan): string[] {
  const refs = [...plan.refs];
  for (const block of plan.blocks) {
    for (const ref of block.refs) {
      if (!refs.includes(ref)) refs.push(ref);
    }
  }
  return refs;
}

/** Best-effort audit for a search that had to skip entries. A store that
 *  cannot be opened must not fail the search itself. */
async function auditSearchSkips(root: string, skipped: readonly string[]): Promise<void> {
  try {
    const idx = await Index.create(indexDb(root));
    try {
      // Fail-soft diagnostic: never spend the 20s write budget on a lock held
      // by another process (the search has already degraded).
      idx.audit(
        "warn.search_skip",
        "-",
        `skipped ${String(skipped.length)} file(s): ${skipped.slice(0, 5).join(", ")}`,
        { busyTimeoutMs: SEARCH_AUDIT_BUSY_TIMEOUT_MS },
      );
    } finally {
      idx.close();
    }
  } catch {
    void 0;
  }
}

/** Best-effort audit for a backend fallback (B5): a degraded accelerator is an
 *  event, not a silent slowdown. A store that cannot be opened must not fail the
 *  search itself. */
async function auditSearchFallback(root: string, attempted: string, reason: string): Promise<void> {
  try {
    const idx = await Index.create(indexDb(root));
    try {
      // The fts5 rebuild failed (often on a held write lock): the fallback
      // audit must not wait out the 20s write budget on top of it.
      idx.audit("search.backend_fallback", "-", `${attempted} -> lexical: ${reason}`.slice(0, 500), {
        busyTimeoutMs: SEARCH_AUDIT_BUSY_TIMEOUT_MS,
      });
    } finally {
      idx.close();
    }
  } catch {
    void 0;
  }
}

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
export async function searchMemory(
  root: string,
  query: string,
  topK: number,
  opts: {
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
  } = {},
): Promise<{ hits: MemoryHit[]; blocked: number; truncated?: boolean; degraded?: boolean }> {
  const limit = clampSearchTopK(topK);
  const hits: MemoryHit[] = [];
  let blocked = 0;
  // Never serve hits from a half-applied generation: a stale line and a new
  // line could otherwise be reported as one consistent memory (review P1-1).
  // The degradation is SURFACED (review R2-P3): an empty answer from a store
  // that is still recovering must not look like "no memory matches". The gate
  // is the shared read-face predicate (marker OR durable state scan), so search
  // agrees with context/status on a manifest-only crash window (C7 P2-3).
  if (isReadFaceRecoveryPending(root)) {
    auditRecoveryDegrade(root, "search");
    return { hits, blocked, degraded: true };
  }
  const q = query.trim();
  if (q.length < 2) {
    return { hits, blocked };
  }
  const words = q
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_SEARCH_QUERY_WORDS);
  if (!words.length) {
    return { hits, blocked };
  }
  const terms = queryTerms(words);
  if (!terms.length) {
    return { hits, blocked };
  }
  const phrase = words.length > 1 ? words.map((w) => w.toLowerCase()).join(" ") : "";
  const backend = normalizeSearchBackend(opts.backend);
  const budgets: SearchBudgets = {
    maxScanBytes: opts.maxScanBytes ?? MAX_SEARCH_SCAN_BYTES,
    maxScanLines: opts.maxScanLines ?? MAX_SEARCH_SCAN_LINES,
    maxScanMs: opts.maxScanMs ?? MAX_SEARCH_SCAN_MS,
  };
  const collection = await collectCandidates(root, { terms, phrase }, budgets, backend);
  blocked = collection.blocked;
  const { candidates, documentFrequency, lineCount } = collection;

  // Score every candidate line, then de-duplicate by exact text across the
  // whole workspace: identical boilerplate lines collapse into one hit with a
  // locator list, so they cannot crowd out distinct facts in a top-K window.
  interface ScoredGroup { text: string; primary: { rel: string; line: number }; locators: Array<{ rel: string; line: number }>; relSet: Set<string>; score: number; pending: boolean }
  const groups = new Map<string, ScoredGroup>();
  for (const candidate of candidates) {
    let score = 0;
    for (const [word, count] of candidate.counts) {
      const df = documentFrequency.get(word) ?? 1;
      score += count * (1 + Math.log(1 + lineCount / (1 + df)));
    }
    if (phrase !== "" && candidate.text.toLowerCase().includes(phrase)) {
      score += PHRASE_SCORE_BONUS;
    }
    const dedupeKey = candidate.text.trim().toLowerCase();
    if (dedupeKey === "") continue;
    const existing = groups.get(dedupeKey);
    if (existing === undefined) {
      groups.set(dedupeKey, {
        text: candidate.text,
        primary: { rel: candidate.rel, line: candidate.line },
        locators: [{ rel: candidate.rel, line: candidate.line }],
        relSet: new Set([candidate.rel]),
        score,
        pending: candidate.pending,
      });
      continue;
    }
    // Same text: keep the highest score (identical lines score identically,
    // but the pending/rollout flags may differ) and record another locator.
    if (score > existing.score) existing.score = score;
    existing.relSet.add(candidate.rel);
    if (existing.locators.length < MAX_LOCATORS_PER_HIT) {
      existing.locators.push({ rel: candidate.rel, line: candidate.line });
    }
  }

  const scored: MemoryHit[] = [];
  for (const group of groups.values()) {
    scored.push({
      rel: group.primary.rel,
      line: group.primary.line,
      content: redactSecrets(group.text).text,
      score: Math.round(group.score * 1000) / 1000,
      ...(group.pending ? { pending: true } : {}),
      ...(group.locators.length > 1 ? { locators: group.locators } : {}),
      ...(group.relSet.size > 1 ? { files: group.relSet.size } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.line - b.line);

  // One noisy entry must not fill the window: cap hits per entry AFTER the
  // ranking, so the cap never changes which entry wins.
  const perFile = new Map<string, number>();
  for (const hit of scored) {
    const count = perFile.get(hit.rel) ?? 0;
    if (count >= MAX_HITS_PER_FILE) {
      continue;
    }
    perFile.set(hit.rel, count + 1);
    hits.push(hit);
    if (hits.length >= limit) {
      break;
    }
  }

  // Usage telemetry counts ONLY what the model actually receives: the hits
  // that survived ranking and the per-entry cap. A MEMORY.md hit resolves to
  // the provenance block(s) it lands in (every merged locator counts); a
  // rollout hit counts the summary itself; the derived summary never counts.
  // UI previews must never inflate real telemetry: opt out via trackUsage:false.
  if (opts.trackUsage !== false && opts.isPaused?.() !== true) {
    const locators: MemoryUsageLocator[] = [];
    for (const hit of hits) {
      if (hit.pending) continue;
      for (const locator of hit.locators ?? [{ rel: hit.rel, line: hit.line }]) {
        if (locator.rel === "MEMORY.md" || locator.rel.startsWith(ROLLOUT_REL_PREFIX)) {
          locators.push({ rel: locator.rel, line: locator.line });
        }
      }
    }
    if (locators.length > 0) {
      const plan = resolveMemoryUsage(root, locators);
      // Telemetry is evidence, not the answer: a busy store loses one usage
      // tick, never the search results the model asked for.
      try {
        await registerMemoryUsage(root, usageRefsOfPlan(plan), { isPaused: opts.isPaused });
      } catch {
        void 0;
      }
    }
  }
  if (collection.fallback !== undefined) {
    await auditSearchFallback(root, backend, collection.fallback.reason);
  }
  if (collection.skipped.length > 0) {
    await auditSearchSkips(root, collection.skipped);
  }
  return { hits, blocked, ...(collection.truncated ? { truncated: true } : {}) };
}

/** Query terms: every word lowercased plus, for CJK-bearing words, its adjacent
 *  two-character CJK grams. The rule is EXACTLY the one the index gram builder
 *  uses (search-index.ts#searchIndexGrams): both characters of a gram must be
 *  CJK. Cross-script pairs like "2部" (from "v12部署") or "第2" are not in the
 *  index, and expanding them used to feed the FTS query a one-character ASCII
 *  prefix clause ("2"*) that matched every "2026…" line and flooded the
 *  candidate ceiling on a large store (R4F-2). The scanner is substring-based,
 *  so a Chinese sentence arrives as one long token that can never match the
 *  corpus; the grams give those queries the same recall English gets from
 *  whitespace tokens. Whole terms stay in the list, so the exact phrase bonus
 *  still applies when the source wording repeats verbatim. */
function queryTerms(words: readonly string[]): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (term: string): void => {
    const lower = term.toLowerCase();
    if (lower && !seen.has(lower)) {
      seen.add(lower);
      terms.push(lower);
    }
  };
  for (const word of words) {
    const lower = word.toLowerCase();
    if (lower.length < 2) {
      continue;
    }
    push(lower);
    if (CJK_CHAR.test(lower)) {
      const chars = [...lower];
      for (let i = 0; i + 1 < chars.length; i += 1) {
        const first = chars[i] ?? "";
        const second = chars[i + 1] ?? "";
        if (CJK_CHAR.test(first) && CJK_CHAR.test(second)) {
          push(`${first}${second}`);
        }
      }
    }
  }
  // Bound the expanded set: scanning is terms × lines, and a long CJK sentence
  // would otherwise multiply into hundreds of grams.
  return terms.slice(0, MAX_SEARCH_QUERY_WORDS * 4);
}
