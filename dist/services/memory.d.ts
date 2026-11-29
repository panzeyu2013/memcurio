import type { AdHocNotesUsage } from "../core/adhoc.js";
import type { ConflictBundleInfo, RecoveryPendingState } from "../core/generation.js";
import { listMemory, readMemory } from "../core/read.js";
import type { SearchBackendKind } from "../core/search-backend.js";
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
    /** R4C-3: the read face degraded (crash recovery pending): an empty answer is
     *  "unknown", not "no memory matches". Forwarded from the core search, which
     *  is the single place that decides the gate. */
    degraded: boolean;
    /** The scan/search-index budget cut the candidate set: the hits are a subset,
     *  not a complete answer. */
    truncated: boolean;
}
/** R4C-3: recovery projection shared by the status face and the workbench
 *  snapshot. One derivation for both predicates keeps the filesystem fast path
 *  (marker) and the durable state (manifests/conflict bundles) in sync instead
 *  of letting the status claim a store is healthy while reads return empty
 *  degraded answers. */
export interface RecoveryStatus {
    /** Degradation marker state; null when no marker exists. */
    pending: (RecoveryPendingState | {
        stage: "unknown";
    }) | null;
    /** True while any read face must degrade. */
    degraded: boolean;
    /** Last committed generation marker; `seq` 0 when the store database could
     *  not be opened (the filesystem half of the projection is still accurate). */
    generation: {
        id?: string;
        seq: number;
    };
    conflicts: ConflictBundleInfo[];
}
/** Measure the recovery face without opening the database: the marker is one
 *  stat, the manifest/conflict scans are directory reads. The caller supplies
 *  the DB-side generation marker when it has an open index (status face);
 *  a missing one degrades to seq 0 instead of dropping the field, so the shape
 *  stays identical across faces. Never throws: an unreadable recovery state is
 *  "unknown", and unknown reads as degraded. */
export declare function recoveryStatus(root: string, generation?: {
    id?: string;
    seq: number;
}): RecoveryStatus;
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
/** R2-P5: what the read face can actually do with this store right now.
 *  A read-only (or structurally broken) store must degrade to an explicit
 *  marker instead of throwing out of every read surface: the workbench and the
 *  model-facing `memory_status` tool both need "memory is unavailable because
 *  the store is not writable" as data. */
export interface StoreAccess {
    root: string;
    /** The store directory exists. A missing store is created by the next write
     *  path, so it reports readable/writable true and degraded false. */
    exists: boolean;
    readable: boolean;
    /** The store database can be opened read-write (the read face runs DDL and
     *  migrations on open, so a read-only root cannot serve it either). */
    writable: boolean;
    /** Exists and readable but not writable: reads degrade, writes will fail. */
    readOnly: boolean;
    /** A structural fault (root not a directory, index.sqlite not a file, open
     *  failure): the face could not be served at all. */
    degraded: boolean;
    reason?: string;
}
/** Access probe used by `status` and by `api.integrationStatus`. Never throws:
 *  an unreadable store is a degraded state, not a reason to break the caller. */
export declare function probeStoreAccess(root: string): StoreAccess;
/** One predicate for "this note still needs consolidation" (B7/R3-S2): never
 *  applied AND not tombstoned. All service faces (status counts, snapshot,
 *  plugin GC) share this so a revoked note is never counted as pending work by
 *  one surface and skipped by another. */
export declare function isPendingNote(note: {
    applied: boolean;
    revokedAt?: string | null;
}): boolean;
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
    /** R3-S2: the notes-directory hard quota is part of the state face, so a
     *  store close to the cap is visible before a remember is refused. */
    notesQuota: AdHocNotesUsage;
    /** R2-P5: read/write access probe; `degraded` means the counts above are
     *  empty placeholders rather than a real measurement. */
    store: StoreAccess;
    /** R4C-3: crash-recovery projection. independent of `degraded` (store access):
     *  a healthy store with a pending generation still degrades every READ face
     *  until recovery converges. */
    recovery: RecoveryStatus;
    degraded: boolean;
}
/** Search the memory workspace (redacted, injection-filtered, 500-char
 *  truncated hits). Workbench previews opt out of usage telemetry
 *  (trackUsage:false) — only model-driven reuse should move the window.
 *
 *  B5 preview parity: the optional `backend` is forwarded to the core search
 *  so a workbench preview can show the SAME retrieval path the live setting
 *  selects (a preview that silently stayed lexical would disagree with the
 *  model's memory_search after switching to fts5). Omitted means the core
 *  default (lexical), so existing callers are unchanged. */
export declare function search(root: string, query: string, topK?: number, options?: {
    backend?: SearchBackendKind;
}): Promise<SearchResult>;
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
/** Status counts for the state face (stage/notes/extraction/audit).
 *
 *  Fail-soft (R2-P5): a read-only or structurally broken store must answer
 *  `degraded: true` with the filesystem-measurable fields intact instead of
 *  throwing out of the workbench snapshot and the model-facing status tool. */
export declare function status(root: string): Promise<StatusResult>;
