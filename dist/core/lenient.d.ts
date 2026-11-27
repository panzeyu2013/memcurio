/** Hard byte cap for the streaming line window. A file larger than this is
 *  served as a bounded prefix (truncated=true) instead of scanning forever:
 *  reading is bounded by the caller's token budget anyway, and the scan must
 *  never grow with an arbitrarily large hand-edited file. */
export declare const LENIENT_SCAN_BYTES: number;
/** Head/tail byte split when a whole-file lenient read must be bounded. The
 *  injected summary keeps its newest sections at the tail, so a head-only cap
 *  would silently drop the most relevant half. */
export declare const LENIENT_HEAD_BYTES: number;
export declare const LENIENT_TAIL_BYTES: number;
/** Marker between the kept head and tail of an oversize whole-file read. */
export declare const LENIENT_TRUNCATION_MARKER = "\n\u2026[file truncated: middle omitted]\u2026\n";
export interface LenientFileStat {
    exists: boolean;
    isFile: boolean;
    bytes: number;
    /** Size exceeds the strict workspace limit: strict readers would throw. */
    oversize: boolean;
}
/** Size probe that never throws for a missing file. Search uses it to skip an
 *  oversize entry before attempting a strict read. */
export declare function lenientFileStat(root: string, rel: string): LenientFileStat;
export interface LenientTextRead {
    text: string;
    /** File size in bytes (0 when missing). */
    bytes: number;
    /** Content is a bounded head+tail rather than the whole file. */
    truncated: boolean;
    missing: boolean;
    oversize: boolean;
}
/**
 * Read one workspace file leniently.
 *
 * Files at or below `fullBytes` (default: the strict 1 MiB limit) are returned
 * whole. A bigger file is served as a bounded head+tail with an explicit
 * marker and `truncated: true`; callers that only inject a small budget keep
 * their head and their newest tail instead of failing the step. A missing file
 * reads as an empty, non-truncated value (same contract as
 * `readWorkspaceText`); a directory or unreadable path still throws.
 */
export declare function readLenientText(root: string, rel: string, options?: {
    fullBytes?: number;
    headBytes?: number;
    tailBytes?: number;
}): LenientTextRead;
export interface LenientLineWindow {
    /** Requested lines, starting at `startLine` (1-based). */
    lines: string[];
    /** Total line count of the scanned prefix (split on "\n", like
     *  `readFileSync(...).split("\n")` — a trailing newline yields a final
     *  empty line). */
    totalLines: number;
    /** Lines beyond the returned window exist (or the scan byte cap was hit). */
    truncated: boolean;
    missing: boolean;
    oversize: boolean;
    /** Scan stopped at {@link LENIENT_SCAN_BYTES} before EOF. */
    scanCapped: boolean;
}
/**
 * Stream a bounded 1-based line window out of a workspace file.
 *
 * The whole file is never materialised: chunks are decoded, split on "\n" and
 * only the requested window is retained. Scanning stops after the window is
 * complete (plus an EOF check) or at {@link LENIENT_SCAN_BYTES}, so a
 * multi-megabyte hand-edited file is served in bounded time/memory instead of
 * wedging the read face. Line numbering matches the small-file path exactly.
 */
export declare function readLenientLineWindow(root: string, rel: string, options: {
    startLine: number;
    maxLines?: number;
    scanLimitBytes?: number;
}): LenientLineWindow;
