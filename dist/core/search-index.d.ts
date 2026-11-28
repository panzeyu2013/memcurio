import { Index } from "./db.js";
/** Meta key holding the {@link SearchIndexMeta} JSON: the index revision plus the
 *  build statistics the query path needs (line count for IDF, truncation flag). */
export declare const SEARCH_INDEX_META_KEY = "memory_fts_meta";
/** Byte/line ceilings for one build: the same order of magnitude as the
 *  per-call lexical scan budget, so one build can never scan the whole corpus. */
export declare const SEARCH_INDEX_BUDGET_BYTES: number;
export declare const SEARCH_INDEX_BUDGET_LINES = 250000;
/** Candidate ceiling for one FTS5 query: a common token can match most lines of
 *  a large corpus, and the reranker must stay bounded. Hitting it surfaces
 *  `truncated` instead of silently dropping matches. */
export declare const SEARCH_INDEX_MAX_CANDIDATES = 20000;
/** Unicode ranges whose scripts have no word separators (Han, kana, Hangul).
 *  Shared with the query expander in search.ts so index grams and query grams
 *  can never disagree about what "CJK" means. */
export declare const CJK_CHAR: RegExp;
export interface SearchIndexMeta {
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
/** FTS5 MATCH expression for the whole query: the disjunction of every term's
 *  clauses. OR (never AND) keeps the candidate set a superset of the lexical
 *  scanner's, which is what the shared reranker expects. */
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
