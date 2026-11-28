export type SearchBackendKind = "lexical" | "fts5";
/** Production default: the byte-for-byte reference path. The settings switch
 *  and A/B runs opt into `fts5` explicitly. */
export declare const DEFAULT_SEARCH_BACKEND: SearchBackendKind;
/** Normalize an untrusted backend value: only the literal "fts5" selects the
 *  index path; everything else (absent, malformed, a stale settings document)
 *  falls back to the default backend instead of failing the search. */
export declare function normalizeSearchBackend(value: unknown): SearchBackendKind;
/** Per-call scan budget shared with search.ts (its public opts override them). */
export interface SearchBudgets {
    maxScanBytes: number;
    maxScanLines: number;
    maxScanMs: number;
}
/** The one candidate shape the shared scorer understands. */
export interface CandidateLine {
    rel: string;
    line: number;
    text: string;
    pending: boolean;
    /** Occurrences of each query term in `text` (only terms with count > 0). */
    counts: Map<string, number>;
}
export interface CandidateCollection {
    candidates: CandidateLine[];
    /** Document frequency per query term over the scanned corpus (IDF input). */
    documentFrequency: Map<string, number>;
    /** Lines the scan scored against (the IDF denominator). */
    lineCount: number;
    /** Matching lines withheld by the injection scanner. */
    blocked: number;
    /** Files the scan had to skip, in the `warn.search_skip` audit shape. */
    skipped: string[];
    /** A scan budget (or the index build) stopped the collection early. */
    truncated: boolean;
}
export interface SearchQuery {
    /** Expanded query terms (see queryTerms in search.ts), not the raw words. */
    terms: readonly string[];
    /** Lowercased multi-word phrase for the phrase bonus. */
    phrase: string;
}
export interface SearchBackend {
    readonly kind: SearchBackendKind;
    collect(root: string, query: SearchQuery, budgets: SearchBudgets): Promise<CandidateCollection>;
}
export interface SearchBackendFallback {
    backend: SearchBackendKind;
    reason: string;
}
export interface CollectedCandidates extends CandidateCollection {
    backend: SearchBackendKind;
    /** Present when an `fts5` attempt threw and the lexical backend answered. */
    fallback?: SearchBackendFallback;
}
/** Occurrences of one term in an already lowercased line (non-overlapping
 *  steps so a term cannot count itself). */
export declare function countOccurrences(lower: string, word: string): number;
export declare const LEXICAL_SEARCH_BACKEND: SearchBackend;
export declare const FTS5_SEARCH_BACKEND: SearchBackend;
export declare function searchBackendFor(kind: SearchBackendKind): SearchBackend;
/** Collect candidates from the requested backend. The `fts5` attempt is the
 *  only fallible step: on any throw the lexical backend answers and the caller
 *  receives the fallback reason so it can audit `search.backend_fallback`. */
export declare function collectCandidates(root: string, query: SearchQuery, budgets: SearchBudgets, requested?: unknown): Promise<CollectedCandidates>;
