import { listMemory, readMemory } from "../core/read.js";
export interface SearchHit {
    rel: string;
    line: number;
    /** Redacted, truncated to 500 chars on the way out. */
    content: string;
    score: number;
}
export interface SearchResult {
    hits: SearchHit[];
    blocked: number;
}
export type ListResult = Awaited<ReturnType<typeof listMemory>>;
export type ReadResult = Awaited<ReturnType<typeof readMemory>>;
/** A12/A13 capacity status of the handbook. Informational only: readers never
 *  refuse a file on these numbers (the write/commit gates do). */
export interface CapacityStatus {
    bytes: number;
    softBytes: number;
    hardBytes: number;
    groups: number;
    groupSoftBytes: number;
    groupHardBytes: number;
    groupCountSoft: number;
    groupCountHard: number;
    overSoft: boolean;
    overHard: boolean;
    softWarnings: string[];
    /** The ad-hoc remember group is measured against its own ceiling (P2-1: the
     *  status used to apply the 8KB Task-Group soft cap to it and reported a
     *  spurious warning at 9KB). */
    adhocBytes: number;
    adhocSoftBytes: number;
    adhocHardBytes: number;
    adhocOverHard: boolean;
    /** True when MEMORY.md exists but could not be read in full (oversized hand
     *  edit): the numbers are a bounded approximation, not the whole file. */
    unreadable: boolean;
}
/** The automatic consolidation trigger's parked state (blocked(capacity) /
 *  recovery pending). Surfaced so a full store is visible to the user instead
 *  of silently not applying remembers (review R1T-4). */
export interface ConsolidationStatus {
    /** Last parked kind written by the engine ("capacity", "internal", ...). */
    kind?: string;
    blocked: boolean;
    retryAt?: string;
    /** R2-P2: actionable repair hint while the trigger is blocked on a
     *  PRE-EXISTING over-hard document (shrink it, or run a model-enabled
     *  consolidation). Absent for every other blocked/failed kind. */
    repairHint?: string;
    /** Remember notes the rule provider deferred at the ad hoc ceiling. */
    deferredNotes: number;
}
export interface StatusResult {
    root: string;
    stage1: {
        pending: number;
        selected: number;
        deleted: number;
    };
    notes: {
        total: number;
        pending: number;
        deferred: number;
    };
    extraction: {
        pending: number;
        processing: number;
        blocked: number;
        dead: number;
    };
    auditCount: number;
    capacity: CapacityStatus;
    consolidation: ConsolidationStatus;
}
/** Search the memory workspace (redacted, injection-filtered, 500-char
 *  truncated hits). Workbench previews opt out of usage telemetry
 *  (trackUsage:false) — only model-driven reuse should move the window. */
export declare function search(root: string, query: string, topK?: number): Promise<SearchResult>;
export declare function list(root: string, options?: {
    path?: string;
    maxResults?: number;
    cursor?: string;
}): Promise<ListResult>;
/** Read one memory file (preview; never bumps usage telemetry). */
export declare function read(root: string, options: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
}): Promise<ReadResult>;
/** Status counts for the state face (stage/notes/extraction/audit). */
export declare function status(root: string): Promise<StatusResult>;
