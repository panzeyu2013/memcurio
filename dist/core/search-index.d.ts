import { Index } from "./db.js";
/** Meta key holding the {@link SearchIndexMeta} JSON: the index revision plus the
 *  build statistics the query path needs (line count for IDF, truncation flag). */
export declare const SEARCH_INDEX_META_KEY = "memory_fts_meta";
/** On-disk index format/policy version. Bump whenever the gram tokenizer, the
 *  document-frequency/IDF strategy, the meta shape or the injection-sanitizer
 *  rules change in a way that makes existing rows wrong: a persisted revision
 *  is only reusable when the meta was written by THIS version. 0 is a legacy
 *  index from before the field existed (rebuilt on first use). */
export declare const SEARCH_INDEX_FORMAT = 2;
/** Byte/line ceilings for one build: the same order of magnitude as the
 *  per-call lexical scan budget, so one build can never scan the whole corpus. */
export declare const SEARCH_INDEX_BUDGET_BYTES: number;
export declare const SEARCH_INDEX_BUDGET_LINES = 250000;
/** Candidate ceiling for one FTS5 query: a common token can match most lines of
 *  a large corpus, and the reranker must stay bounded. Hitting it surfaces
 *  `truncated` instead of silently dropping matches. */
export declare const SEARCH_INDEX_MAX_CANDIDATES = 20000;
/** Wall-clock ceiling for one full index build. A rebuild holds the event loop
 *  (the whole row snapshot is in memory) and the first fts5 search after every
 *  consolidation would otherwise scan the entire workspace; past the ceiling
 *  the backend falls back to lexical for the current revision (the same
 *  revision is not retried until a file changes). */
export declare const SEARCH_INDEX_BUILD_BUDGET_MS = 2000;
/** Thrown when one build exceeds {@link SEARCH_INDEX_BUILD_BUDGET_MS}. The
 *  backend converts it into a lexical answer + `search.backend_fallback`. */
export declare class SearchIndexBuildBudgetError extends Error {
    readonly revision: string;
    constructor(revision: string);
}
/** Matches search.ts's expanded-term ceiling (MAX_SEARCH_QUERY_WORDS * 4), so a
 *  long CJK query can still surface lines that only share its later bigrams.
 *  Exported so the query path can report the ceiling it fell back on. */
export declare const MAX_GRAM_TOKENS_PER_QUERY = 128;
/** Unicode ranges whose scripts have no word separators (Han, kana, Hangul).
 *  Shared with the query expander in search.ts so index grams and query grams
 *  can never disagree about what "CJK" means. */
export declare const CJK_CHAR: RegExp;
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
/** The workspace files search reads, in the one place both backends agree. */
export declare function searchableRels(rels: readonly string[]): string[];
/** Pre-tokenized grams for one line: lowercased word tokens for every script
 *  with separators (ASCII included) plus adjacent CJK bigrams. The result is
 *  what the `grams` FTS column stores; `""` means "no token can match this
 *  line" and the caller skips the row. */
export declare function searchIndexGrams(text: string): string;
/** FTS5 MATCH expression for one term (undefined when the term carries no
 *  token, e.g. a punctuation-only string). */
export declare function searchIndexTermExpression(term: string): string | undefined;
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
export declare function searchIndexQueryPlan(terms: readonly string[]): SearchIndexQueryPlan;
/** FTS5 MATCH expression for the whole query (compatibility helper: callers
 *  that must not silently lose recall use {@link searchIndexQueryPlan}). */
export declare function searchIndexQueryExpression(terms: readonly string[]): string | undefined;
/** Persisted index statistics; a malformed/absent value forces a rebuild
 *  instead of trusting a half-written row. */
export declare function readSearchIndexMeta(index: Index): SearchIndexMeta | undefined;
/** Bring the FTS5 index up to date with the workspace, building it when the
 *  revision changed. Opens its own store connection unless one is provided. */
export declare function ensureSearchIndex(root: string, options?: SearchIndexOptions): Promise<SearchIndexRefreshResult>;
/** Explicit refresh of the FTS5 index (B5): rebuilds even when the revision
 *  still matches, e.g. after a manual repair or to force the first build. */
export declare function refreshSearchIndex(root: string, options?: SearchIndexBuildOptions): Promise<SearchIndexRefreshResult>;
