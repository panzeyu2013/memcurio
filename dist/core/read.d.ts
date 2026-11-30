export interface MemoryListEntry {
    path: string;
    type: "file" | "directory";
}
export interface MemoryListResult {
    path: string;
    entries: MemoryListEntry[];
    nextCursor?: string;
    truncated: boolean;
    /** Crash recovery is pending: the listing is still served (names are not
     *  memory content), but the caller must not treat it as a healthy store
     *  (review R2-P3). */
    degraded?: boolean;
}
export interface MemoryReadResult {
    path: string;
    startLineNumber: number;
    content: string;
    truncated: boolean;
    /** First line not fully returned; pass it back as `lineOffset` to continue.
     *  Equal to `startLineNumber` only when the first returned line alone exceeds
     *  `maxTokens` (retry with a larger cap). */
    nextLineOffset?: number;
    /** The content was WITHHELD by the injection scan: `content` is a
     *  placeholder, never real memory. Callers that count reuse (usage)
     *  telemetry must not count this read. */
    blocked?: boolean;
    /** Crash recovery is pending and `content` is a degradation placeholder, not
     *  file content. Usage telemetry must not count this read either. */
    degraded?: boolean;
    /** The file is larger than the lenient scan budget (8 MiB) and the requested
     *  window starts past the scanned prefix: `content` is empty and
     *  `truncated` is true. This is NOT "line offset exceeds file length" — the
     *  line may exist beyond the scan window — so callers can distinguish a
     *  genuinely short file from a bounded scan. */
    scanCapped?: boolean;
}
/** List memory workspace entries under an optional path (codex
 *  memories/list semantics): directories and files, hidden entries and
 *  symlinks skipped, lexically sorted, cursor-paginated. A file path lists
 *  just that file. */
export declare function listMemory(root: string, opts?: {
    path?: string;
    maxResults?: number;
    cursor?: string;
}): Promise<MemoryListResult>;
/** Read a memory file from a 1-based line offset with optional line and token
 *  caps (codex memories/read semantics). Content is re-redacted at read time;
 *  reads of rollout summary files count as usage for the selection window. */
export declare function readMemory(root: string, opts: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
    trackUsage?: boolean;
    isPaused?: () => boolean;
}): Promise<MemoryReadResult>;
