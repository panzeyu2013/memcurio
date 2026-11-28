/** Per-hit character cap for the dynamic context. A rollout line can carry a
 *  whole path list; the injected hit is a locator plus enough text to judge
 *  relevance, not a document. Shared by the engine (real injection) and the
 *  workbench simulator so the preview matches what the model sees. */
export declare const MAX_HIT_CHARS = 220;
/** One dynamic hit line: `rel:line content`, whitespace-collapsed and capped.
 *  Deliberately prefix-free — a marker on every line was pure token overhead,
 *  the block header carries the meaning once. */
export declare function renderHitLine(hit: {
    rel: string;
    line: number;
    content: string;
}): string;
/** The dynamic block: one short header plus the hit lines. */
export declare function renderHitBlock(hits: readonly {
    rel: string;
    line: number;
    content: string;
}[]): string;
/** Crash-recovery verdict shared by every read face: the read faces used to
 *  degrade on the checkpoint MARKER alone (one stat, the fast path), while
 *  status/context OR the durable state scan. A crash can leave a parked
 *  manifest / invalid manifest / blocking conflict bundle with no marker (or
 *  the marker was cleared while a bundle remains), so the marker alone let
 *  injection serve a pre-crash summary for a store whose search/read/list/cite
 *  already answered degraded (review C7 P2-3). Every read face (inject, read,
 *  list, search, cite) and status now share this ONE predicate. The scan is
 *  three bounded directory reads, not a SQLite open. */
export declare function isReadFaceRecoveryPending(root: string): boolean;
/** The read-path SUMMARY BLOCK — the DATA half of the memory context: the
 *  consolidated summary (sanitized, budget-capped) framed by explicit boundary
 *  markers, or an EMPTY string when there is nothing to inject yet. The how-to
 *  half is a SYSTEM PROMPT section ({@link renderReadPathInstructions}, v1.9):
 *  instructions never ride an injected message, so a brand-new store injects
 *  nothing at all and a store with a summary injects only the summary. */
export declare function renderMemoryContext(root: string, budgetTokens?: number): string;
/** The read-path INSTRUCTIONS — the memory contracts a system-prompt section
 *  carries; retrieval mechanics live in the memory tool descriptions instead.
 *  Registered as a SYSTEM PROMPT section (v1.9) next to the tool schemas, so
 *  the injected user message carries only memory content.
 *
 *  The section keeps the contracts (decision boundary, honesty/disclosure,
 *  citation obligation, explicit-ask write gate, user precedence) and drops
 *  Codex's layout/quick-pass mechanics, which the native tool descriptions now
 *  document where the model reads them. The heading is the client's
 *  GUIDE_HEADING marker (client/ui/guide-row.ts) and must stay in sync. */
export declare function renderReadPathInstructions(): string;
/** What the plugin injects STATICALLY into the conversation: the summary block
 *  only (v1.9 — the how-to guide is a system-prompt section now). Empty when
 *  the store has no summary yet, so a fresh session injects nothing at all. */
export declare function renderStaticContext(root: string, budgetTokens?: number): string;
