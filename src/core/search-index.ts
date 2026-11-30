/**
 * Persistent FTS5 line index for `memory_search` (B5).
 *
 * The lexical backend rescores every workspace line on every call: exact, but
 * O(bytes) per search and blind to two-character CJK queries because SQLite's
 * unicode61 tokenizer keeps a whole Han run as ONE token ("部署前检查" is a
 * single token, so "部署" can never match it). This module keeps a derived
 * `memory_fts` row per line: lowercased word tokens plus adjacent CJK bigrams
 * in the pre-tokenized `grams` column, so a two-character CJK query matches a
 * bigram token and an ASCII query matches a word token (in prefix form, so
 * "deploy" still finds "deployment").
 *
 * The index is a DERIVED cache (CONTRIBUTING §1): the markdown workspace stays
 * the source of truth and every build is keyed by a revision hash over
 * (rel, size, mtime) of every searchable file. A stale index is rebuilt on the
 * next `fts5` search or explicit {@link refreshSearchIndex}; it is never built
 * from `Index.create` (a read path must not write, and a store whose index was
 * dropped must still open). A rebuild runs under ONE BEGIN IMMEDIATE
 * (DELETE + INSERT), so a concurrent search sees the previous snapshot or the
 * new one — never a half-filled table.
 *
 * Rows whose line fails the injection scan are stored with grams only: the raw
 * line is never persisted and can never be a search hit (it is only counted as
 * blocked, exactly like the lexical scanner). This is not a confidentiality
 * boundary: the token set still exposes the line's words and CJK bigrams.
 * Files above the workspace size limit are skipped, and the byte/line budgets
 * bound one build the same way the lexical scan is bounded.
 *
 * The body is a cache of BOTH the files and the current tokenizer/grammar
 * policy: the meta carries a {@link SEARCH_INDEX_FORMAT} and the query path
 * re-runs the injection scan on every candidate line, so an index written by
 * an older policy is rebuilt (never served) and a newer promptware rule wins
 * even before a rebuild. A matching file revision alone is not sufficient:
 * the persisted meta is only trusted when the table body still holds exactly
 * the rows it describes (a manual DELETE, or a DROP followed by an object-only
 * repair, leaves an EMPTY table whose revision still matches).
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { BigIntStats } from "node:fs";

import { Index } from "./db.js";
import { indexDb, resolveWorkspacePath } from "./paths.js";
import { SANITIZER_RULES_VERSION, sanitizeForInjection } from "./sanitize.js";
import { utf8ByteLength } from "./utf8.js";
import { MAX_WORKSPACE_FILE_BYTES, listWorkspaceFiles, readWorkspaceText } from "./workspace.js";

/** Meta key holding the {@link SearchIndexMeta} JSON: the index revision plus the
 *  build statistics the query path needs (line count for IDF, truncation flag). */
export const SEARCH_INDEX_META_KEY = "memory_fts_meta";
/** On-disk index format/policy version. Bump whenever the gram tokenizer, the
 *  document-frequency/IDF strategy, the meta shape or the injection-sanitizer
 *  rules change in a way that makes existing rows wrong: a persisted revision
 *  is only reusable when the meta was written by THIS version. 0 is a legacy
 *  index from before the field existed (rebuilt on first use). */
export const SEARCH_INDEX_FORMAT = 2;

/** Bound on the rebuild transaction's write-lock wait. The build itself has a
 *  2s wall budget; a lock held by another writer must fail into the lexical
 *  fallback quickly instead of spending the 20s write budget per retry. */
const SEARCH_INDEX_BUILD_LOCK_BUSY_TIMEOUT_MS = 250;
/** Byte/line ceilings for one build: the same order of magnitude as the
 *  per-call lexical scan budget, so one build can never scan the whole corpus. */
export const SEARCH_INDEX_BUDGET_BYTES = 32 * 1024 * 1024;
export const SEARCH_INDEX_BUDGET_LINES = 250_000;
/** Candidate ceiling for one FTS5 query: a common token can match most lines of
 *  a large corpus, and the reranker must stay bounded. Hitting it surfaces
 *  `truncated` instead of silently dropping matches. */
export const SEARCH_INDEX_MAX_CANDIDATES = 20_000;
/** Per-build insert chunk: bounds the transient grams strings while the row
 *  snapshot itself stays in memory (one transaction owns the whole replace). */
const INSERT_CHUNK_ROWS = 1_000;
const MAX_SKIPPED_DETAILS = 20;
/** Wall-clock ceiling for one full index build. A rebuild holds the event loop
 *  (the whole row snapshot is in memory) and the first fts5 search after every
 *  consolidation would otherwise scan the entire workspace; past the ceiling
 *  the backend falls back to lexical for the current revision (the same
 *  revision is not retried until a file changes). */
export const SEARCH_INDEX_BUILD_BUDGET_MS = 2_000;
const SEARCH_INDEX_BUILD_ABORTED_KEY = "memory_fts_build_aborted";

/** Thrown when one build exceeds {@link SEARCH_INDEX_BUILD_BUDGET_MS}. The
 *  backend converts it into a lexical answer + `search.backend_fallback`. */
export class SearchIndexBuildBudgetError extends Error {
  constructor(readonly revision: string) {
    super(`fts index build exceeded ${String(SEARCH_INDEX_BUILD_BUDGET_MS)}ms (revision ${revision})`);
    this.name = "SearchIndexBuildBudgetError";
  }
}
const MAX_GRAM_TOKENS_PER_TERM = 32;
/** Matches search.ts's expanded-term ceiling (MAX_SEARCH_QUERY_WORDS * 4), so a
 *  long CJK query can still surface lines that only share its later bigrams.
 *  Exported so the query path can report the ceiling it fell back on. */
export const MAX_GRAM_TOKENS_PER_QUERY = 128;
const ROLLOUT_REL_PREFIX = "rollout_summaries/";

/** Unicode ranges whose scripts have no word separators (Han, kana, Hangul).
 *  Shared with the query expander in search.ts so index grams and query grams
 *  can never disagree about what "CJK" means. */
export const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

export interface SearchIndexMeta {
  /** Format/policy version that wrote this index ({@link SEARCH_INDEX_FORMAT}). */
  format: number;
  /** Injection/secret rule-set version that classified the stored lines
   *  ({@link SANITIZER_RULES_VERSION}). A rules change can make a previously
   *  blocked (body-less) row safe; comparing this forces the rebuild that can
   *  revive it. */
  sanitizer: number;
  /** Hash of (rel, size, mtime) for every searchable file at build time. */
  revision: string;
  /** Total lines scanned by the build (the IDF denominator). */
  lineCount: number;
  /** Rows actually stored in `memory_fts` (lines carrying at least one token). */
  rows: number;
  builtAt: string;
  /** Files the build had to skip (oversize/unreadable/budget), capped list. */
  skipped: readonly string[];
  /** The build stopped on the byte/line budget: answers from this index are
   *  partial and the search result must say so. */
  truncated: boolean;
}

export interface SearchIndexRefreshResult {
  /** True when this call replaced the index body (false: the existing revision
   *  already matched the workspace). */
  rebuilt: boolean;
  meta: SearchIndexMeta;
}

/** Test/tuning overrides of one build; production callers pass nothing. */
export interface SearchIndexBuildOptions {
  maxBytes?: number;
  maxLines?: number;
  maxFileBytes?: number;
  /** Wall-clock build ceiling; tests set 1ms to exercise the fallback. */
  maxBuildMs?: number;
}

export interface SearchIndexOptions extends SearchIndexBuildOptions {
  /** Rebuild even when the revision already matches (explicit refresh). */
  force?: boolean;
  /** Reuse an already-open store connection instead of opening a second one. */
  index?: Index;
}

interface IndexedSearchFile {
  rel: string;
  bytes: number;
  mtimeNs: string;
}

interface SearchIndexRow {
  rel: string;
  line: number;
  text: string;
  blocked: boolean;
  /** Pre-tokenized grams; kept only for blocked rows (their text is dropped). */
  grams: string;
}

interface GatheredIndex {
  rows: SearchIndexRow[];
  lineCount: number;
  skipped: string[];
  truncated: boolean;
}

/** The workspace files search reads, in the one place both backends agree. */
export function searchableRels(rels: readonly string[]): string[] {
  return rels.filter(
    (rel) =>
      rel === "MEMORY.md" ||
      rel === "memory_summary.md" ||
      rel.startsWith(ROLLOUT_REL_PREFIX) ||
      rel.startsWith("skills/"),
  );
}

/** Pre-tokenized grams for one line: lowercased word tokens for every script
 *  with separators (ASCII included) plus adjacent CJK bigrams. The result is
 *  what the `grams` FTS column stores; `""` means "no token can match this
 *  line" and the caller skips the row. */
export function searchIndexGrams(text: string): string {
  const tokens = new Set<string>();
  const chars = [...text.toLowerCase()];
  let word = "";
  const flush = (): void => {
    if (word !== "") {
      tokens.add(word);
      word = "";
    }
  };
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? "";
    if (CJK_CHAR.test(char)) {
      flush();
      const next = chars[index + 1] ?? "";
      if (next !== "" && CJK_CHAR.test(next)) {
        tokens.add(`${char}${next}`);
      }
      continue;
    }
    if (WORD_CHAR.test(char)) {
      word += char;
      continue;
    }
    flush();
  }
  flush();
  return [...tokens].join(" ");
}

/** FTS5 clauses for ONE query term. Word tokens become prefix phrases (substring
 *  recall like the lexical scanner); CJK tokens are exact bigrams, using the
 *  SAME both-characters-CJK rule as {@link searchIndexGrams}. A one-character
 *  ASCII/digit fragment is not a usable clause: the index DOES store one-letter
 *  word tokens, but querying "2" as a prefix would match every "2026…" line and
 *  flood the candidate ceiling (R4F-2). A term with no clause is reported as
 *  "uncovered" by {@link searchIndexQueryPlan} and the caller falls back. */
function termClauses(term: string): string[] {
  const clauses: string[] = [];
  const seen = new Set<string>();
  const push = (clause: string): void => {
    if (clauses.length >= MAX_GRAM_TOKENS_PER_TERM || seen.has(clause)) return;
    seen.add(clause);
    clauses.push(clause);
  };
  const chars = [...term.toLowerCase()];
  let word = "";
  const flush = (): void => {
    const token = word;
    word = "";
    if ([...token].length >= 2) push(`grams:"${token}"*`);
  };
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? "";
    if (CJK_CHAR.test(char)) {
      flush();
      const next = chars[index + 1] ?? "";
      if (next !== "" && CJK_CHAR.test(next)) push(`grams:"${char}${next}"`);
      continue;
    }
    if (WORD_CHAR.test(char)) {
      word += char;
      continue;
    }
    flush();
  }
  flush();
  return clauses;
}

/** FTS5 MATCH expression for one term (undefined when the term carries no
 *  token, e.g. a punctuation-only string). */
export function searchIndexTermExpression(term: string): string | undefined {
  const clauses = termClauses(term);
  return clauses.length === 0 ? undefined : clauses.join(" OR ");
}

/** How the token index can (or cannot) answer one query. */
export interface SearchIndexQueryPlan {
  /** FTS5 MATCH expression over every clause of every representable term.
   *  Undefined when the terms carry no token at all (empty query). */
  expression?: string;
  /** Terms whose text cannot be represented by the index grammar: a
   *  mixed-script term such as "第2章" whose only ASCII fragments are single
   *  characters and which has no adjacent CJK pair. A non-empty list means the
   *  MATCH candidate set is NOT a superset of the lexical scanner's, because a
   *  line containing that literal term has no token the expression can match:
   *  the caller must answer from lexical instead of dropping those lines. */
  uncovered: readonly string[];
  /** The per-query clause ceiling cut the expression short: later terms are not
   *  searched, so even a fully covered term list is no longer a superset. */
  truncated: boolean;
}

/** Plan one query against the index grammar. OR (never AND) keeps the candidate
 *  set a superset of the lexical scanner's, which is what the shared reranker
 *  expects — but only when every term is representable; see
 *  {@link SearchIndexQueryPlan.uncovered}. */
export function searchIndexQueryPlan(terms: readonly string[]): SearchIndexQueryPlan {
  const clauses: string[] = [];
  const seen = new Set<string>();
  const uncovered: string[] = [];
  let truncated = false;
  for (const term of terms) {
    const termList = termClauses(term);
    if (termList.length === 0) {
      uncovered.push(term);
      continue;
    }
    for (const clause of termList) {
      if (seen.has(clause)) continue;
      if (clauses.length >= MAX_GRAM_TOKENS_PER_QUERY) {
        truncated = true;
        break;
      }
      seen.add(clause);
      clauses.push(clause);
    }
    if (truncated) break;
  }
  return {
    ...(clauses.length === 0 ? {} : { expression: clauses.join(" OR ") }),
    uncovered,
    truncated,
  };
}

/** FTS5 MATCH expression for the whole query (compatibility helper: callers
 *  that must not silently lose recall use {@link searchIndexQueryPlan}). */
export function searchIndexQueryExpression(terms: readonly string[]): string | undefined {
  return searchIndexQueryPlan(terms).expression;
}

function indexedSearchFiles(root: string): IndexedSearchFile[] {
  const files: IndexedSearchFile[] = [];
  for (const rel of searchableRels(listWorkspaceFiles(root))) {
    let stat: BigIntStats;
    try {
      stat = lstatSync(resolveWorkspacePath(root, rel), { bigint: true });
    } catch {
      // Raced away (or unreadable): the build skips it the same way, and a
      // stat that later succeeds changes the revision.
      continue;
    }
    if (!stat.isFile()) continue;
    files.push({ rel, bytes: Number(stat.size), mtimeNs: stat.mtimeNs.toString() });
  }
  return files;
}

/** Content revision of the searchable workspace. Nanosecond mtimes keep two
 *  same-size rewrites apart, so a hand-edited line is indexed on the next search
 *  instead of being served from a stale cache. */
function searchIndexRevision(files: readonly IndexedSearchFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${file.rel}\u0000${String(file.bytes)}\u0000${file.mtimeNs}\n`);
  }
  return hash.digest("hex").slice(0, 32);
}

function gatherSearchIndexRows(
  root: string,
  files: readonly IndexedSearchFile[],
  options: SearchIndexBuildOptions,
  revision: string,
): GatheredIndex {
  const maxBytes = options.maxBytes ?? SEARCH_INDEX_BUDGET_BYTES;
  const maxLines = options.maxLines ?? SEARCH_INDEX_BUDGET_LINES;
  const maxFileBytes = options.maxFileBytes ?? MAX_WORKSPACE_FILE_BYTES;
  const deadline = Date.now() + (options.maxBuildMs ?? SEARCH_INDEX_BUILD_BUDGET_MS);
  const checkDeadline = (): void => {
    if (Date.now() > deadline) {
      throw new SearchIndexBuildBudgetError(revision);
    }
  };
  const rows: SearchIndexRow[] = [];
  const skipped: string[] = [];
  let lineCount = 0;
  let scannedBytes = 0;
  let truncated = false;
  fileLoop: for (const file of files) {
    checkDeadline();
    // A6: one hand-edited >1 MiB file must not wedge the index build; the
    // lexical scan skips exactly the same entries.
    if (file.bytes > maxFileBytes) {
      skipped.push(`${file.rel} (${String(file.bytes)}B)`);
      continue;
    }
    if (scannedBytes + file.bytes > maxBytes) {
      skipped.push(`${file.rel} (index budget ${String(scannedBytes)}B of ${String(maxBytes)}B)`);
      truncated = true;
      break;
    }
    let text: string;
    try {
      text = readWorkspaceText(root, file.rel);
    } catch {
      skipped.push(`${file.rel} (unreadable)`);
      continue;
    }
    scannedBytes += utf8ByteLength(text);
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      lineCount += 1;
      if ((lineCount & 2047) === 0) checkDeadline();
      if (lineCount > maxLines) {
        skipped.push(`${file.rel} (index line budget ${String(maxLines)})`);
        truncated = true;
        break fileLoop;
      }
      const line = lines[index] ?? "";
      const grams = searchIndexGrams(line);
      if (grams === "") continue;
      const safe = sanitizeForInjection(line).safe;
      rows.push({
        rel: file.rel,
        line: index + 1,
        // Blocked rows keep only their grams: the promptware line must not be
        // readable out of the derived index.
        text: safe ? line : "",
        blocked: !safe,
        grams: safe ? "" : grams,
      });
    }
  }
  return { rows, lineCount, skipped, truncated };
}

/** Persisted index statistics; a malformed/absent value forces a rebuild
 *  instead of trusting a half-written row. */
export function readSearchIndexMeta(index: Index): SearchIndexMeta | undefined {
  const raw = index.metaGet(SEARCH_INDEX_META_KEY);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value === null || typeof value !== "object") return undefined;
    if (
      typeof value.revision !== "string" ||
      typeof value.lineCount !== "number" ||
      typeof value.rows !== "number" ||
      typeof value.builtAt !== "string"
    ) {
      return undefined;
    }
    const skipped = Array.isArray(value.skipped)
      ? value.skipped.filter((entry): entry is string => typeof entry === "string")
      : [];
    return {
      // A meta written before the field existed reads as format 0: callers that
      // care compare it against SEARCH_INDEX_FORMAT and rebuild.
      format: typeof value.format === "number" && Number.isFinite(value.format) ? value.format : 0,
      sanitizer: typeof value.sanitizer === "number" && Number.isFinite(value.sanitizer) ? value.sanitizer : 0,
      revision: value.revision,
      lineCount: value.lineCount,
      rows: value.rows,
      builtAt: value.builtAt,
      skipped,
      truncated: value.truncated === true,
    };
  } catch {
    return undefined;
  }
}

/** True only when the persisted meta was written by the current format AND the
 *  table body still holds exactly the rows it describes. A manual
 *  `DELETE FROM memory_fts` (or a DROP repaired by recreating the object while
 *  the derived meta survives) leaves an EMPTY table with the file revision
 *  unchanged; trusting the revision alone would then answer every search from
 *  the empty index: zero hits, no `truncated`, no fallback audit (R4F-1). The
 *  count is a cheap scan of the FTS row index compared to the rebuild it
 *  prevents. */
function indexIsCurrent(index: Index, current: SearchIndexMeta | undefined, revision: string): boolean {
  if (
    current === undefined
    || current.revision !== revision
    || current.format !== SEARCH_INDEX_FORMAT
    || current.sanitizer !== SANITIZER_RULES_VERSION
  ) {
    return false;
  }
  return index.memoryFtsCount() === current.rows;
}

function ensureWithIndex(index: Index, root: string, options: SearchIndexOptions): SearchIndexRefreshResult {
  const definition = index.memoryFtsDefinition();
  if (definition === undefined) {
    throw new Error("memory_fts is missing from the store schema");
  }
  if (!/using\s+fts5/i.test(definition)) {
    throw new Error("memory_fts is not an FTS5 table");
  }
  const files = indexedSearchFiles(root);
  const revision = searchIndexRevision(files);
  const current = readSearchIndexMeta(index);
  if (options.force !== true && current !== undefined && indexIsCurrent(index, current, revision)) {
    return { rebuilt: false, meta: current };
  }
  // A previous build for the same file revision hit the wall-clock ceiling:
  // do not burn the budget again on every fts5 search. The marker clears when
  // one file changes (new revision) or an explicit refresh is requested.
  if (options.force !== true && index.metaGet(SEARCH_INDEX_BUILD_ABORTED_KEY) === revision) {
    throw new SearchIndexBuildBudgetError(revision);
  }
  let gathered: GatheredIndex;
  try {
    gathered = gatherSearchIndexRows(root, files, options, revision);
  } catch (error) {
    if (error instanceof SearchIndexBuildBudgetError) {
      index.metaSet(SEARCH_INDEX_BUILD_ABORTED_KEY, revision);
    }
    throw error;
  }
  const meta: SearchIndexMeta = {
    format: SEARCH_INDEX_FORMAT,
    sanitizer: SANITIZER_RULES_VERSION,
    revision,
    lineCount: gathered.lineCount,
    rows: gathered.rows.length,
    builtAt: new Date().toISOString(),
    skipped: gathered.skipped.slice(0, MAX_SKIPPED_DETAILS),
    truncated: gathered.truncated,
  };
  let rebuilt = false;
  let result = meta;
  // The rebuild transaction is a bounded, derived-index side effect. It must
  // not inherit the 20s write budget: another process holding the write lock
  // would block this synchronous call for ~80-100s (BEGIN retry × full
  // busy_timeout). A short bounded wait lets the existing failure path fall
  // back to lexical and audit `search.backend_fallback` (review r15 P1-1).
  index.withTransaction(() => {
    // Another process may have completed the same revision while this build was
    // reading files. Its transaction is committed, so its rows are consistent
    // with the same file snapshot: keep them and skip a redundant replace.
    if (options.force !== true) {
      const latest = readSearchIndexMeta(index);
      if (latest !== undefined && indexIsCurrent(index, latest, revision)) {
        result = latest;
        rebuilt = false;
        return;
      }
    }
    index.memoryFtsClear();
    for (let offset = 0; offset < gathered.rows.length; offset += INSERT_CHUNK_ROWS) {
      index.memoryFtsInsert(
        gathered.rows.slice(offset, offset + INSERT_CHUNK_ROWS).map((row) => ({
          rel: row.rel,
          line: row.line,
          text: row.text,
          blocked: row.blocked,
          grams: row.blocked ? row.grams : searchIndexGrams(row.text),
        })),
      );
    }
    index.metaSet(SEARCH_INDEX_META_KEY, JSON.stringify(meta));
    index.metaSet(SEARCH_INDEX_BUILD_ABORTED_KEY, "");
    rebuilt = true;
    result = meta;
  }, { busyTimeoutMs: SEARCH_INDEX_BUILD_LOCK_BUSY_TIMEOUT_MS });
  if (rebuilt && gathered.skipped.length > 0) {
    try {
      index.audit(
        "warn.search_skip",
        "-",
        `fts index skipped ${String(gathered.skipped.length)} file(s): ${gathered.skipped.slice(0, 5).join(", ")}`,
      );
    } catch {
      // Diagnostics must never fail the search that triggered the build.
    }
  }
  return { rebuilt, meta: result };
}

/** Bring the FTS5 index up to date with the workspace, building it when the
 *  revision changed. Opens its own store connection unless one is provided. */
export async function ensureSearchIndex(
  root: string,
  options: SearchIndexOptions = {},
): Promise<SearchIndexRefreshResult> {
  const provided = options.index;
  const index = provided ?? (await Index.create(indexDb(root)));
  try {
    return ensureWithIndex(index, root, options);
  } finally {
    if (provided === undefined) index.close();
  }
}

/** Explicit refresh of the FTS5 index (B5): rebuilds even when the revision
 *  still matches, e.g. after a manual repair or to force the first build. */
export async function refreshSearchIndex(
  root: string,
  options: SearchIndexBuildOptions = {},
): Promise<SearchIndexRefreshResult> {
  return ensureSearchIndex(root, { ...options, force: true });
}
