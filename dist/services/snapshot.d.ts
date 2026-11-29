import type { AdHocNotesUsage } from "../core/adhoc.js";
import type { CapacityStatus } from "./memory.js";
import type { RecoveryStatus } from "./memory.js";
import { list as queueList, consolidation as consolidationMeta } from "./queue.js";
/** Store marker shape shared by snapshot + deltas. */
export interface SnapshotStore {
    id: string;
    /** Human label; falls back to the workspace key (host-supplied map). */
    label?: string;
    workspaceKey?: string;
    root: string;
    /** True when the store exists but the session carries no cwd isolation. */
    isolated: boolean;
    /** Session that resolved this store, when the caller knows one. */
    sessionId?: string;
}
/** One persistence-surface entry (rollout evidence layer or manual layer). */
export interface SnapshotEntry {
    id: string;
    kind: "rollout" | "manual";
    title: string;
    summary: string;
    /** Usage stat for rollout entries; manual entries carry {count:0,lastUsedAt:null}. */
    usage: {
        count: number;
        lastUsedAt: string | null;
    };
}
/** Write-path receipt row (audit tail; §6.3). The optional client-parity
 *  fields (id/ok/error/target/sessionId) are synthesized for the browser
 *  adapter; ok is a heuristic (failure-suffixed actions / error markers). */
export interface SnapshotReceipt {
    /** Rowid-style sequence (monotonic per store). */
    seq: number;
    time: string;
    action: string;
    object?: string;
    detail: string;
    /** Write-path receipts only (adapter and integration lifecycle noise excluded). */
    writePath: boolean;
    id?: string;
    ok?: boolean;
    error?: string;
    target?: string;
    sessionId?: string;
    workspaceKey?: string;
}
export interface SnapshotSettings {
    dataRoot: string;
    scopeBadge: string;
    workspaceKey: string;
    injectBudgetTokens?: number;
    maxInjectTokens?: number;
    consolidationCooldownMs?: number;
    version?: string;
}
export interface SnapshotInjection {
    staticSummary?: string;
    readGuide?: string;
}
export interface SnapshotUsage {
    byKey: Record<string, {
        count: number;
        lastUsedAt: string | null;
    }>;
}
/** Full-state read. */
export interface WorkbenchSnapshot {
    at: string;
    store: SnapshotStore;
    stores: SnapshotStore[];
    injection: SnapshotInjection;
    entries: SnapshotEntry[];
    queue: Awaited<ReturnType<typeof queueList>>;
    /** Automatic-consolidation radar; `blocked`/`deferredNotes` surface a store
     *  that cannot converge (capacity parked or a remember deferred) instead of
     *  leaving it visible only in the audit tail (review R2-3). */
    consolidation: (Awaited<ReturnType<typeof consolidationMeta>> & {
        candidateRolloutIds?: string[];
        blocked?: boolean;
        deferredNotes?: number;
        repairHint?: string;
    }) | null;
    /** A12/A13 handbook capacity (same measurement the model-facing
     *  memory_status tool reports). Absent when the workspace cannot be
     *  measured; readers never refuse on these numbers (the write gates do). */
    capacity?: CapacityStatus;
    /** R3-S2/R3-D8: the notes-directory hard quota, projected from the same
     *  measurement the model-facing status reports (files/bytes/max/overQuota).
     *  Absent only when the store's state face could not be measured at all. */
    notesQuota?: AdHocNotesUsage;
    /** R4C-3: crash-recovery projection (marker + leftover manifests/conflicts).
     *  Always present: it is measured from the filesystem, so even an unopenable
     *  database still reports whether reads must degrade. The client renders an
     *  empty injection as "recovering" instead of "no memory". */
    recovery: RecoveryStatus;
    usage: SnapshotUsage;
    receipts: SnapshotReceipt[];
    settings: SnapshotSettings;
}
export interface BuildSnapshotOptions {
    /** Store root (required). */
    root: string;
    /** memcurio base root for the browsable store list. */
    baseRoot?: string;
    /** Host-supplied label for this store (workdir-derived). */
    label?: string;
    /** Session id that resolved this store. */
    sessionId?: string;
    /** True when the store is the shared no-cwd store (no cwd isolation). */
    isolated?: boolean;
    scope?: "workspace" | "global";
    /** Plugin-level injection budget override (settings preview parity). */
    injectBudgetTokens?: number;
    /** Reference version label (settings preview). */
    version?: string;
}
/** Assemble the full-state read for one store. Never throws: individual face
 *  failures degrade to empty fields so the workbench always has a frame. */
export declare function buildSnapshot(options: BuildSnapshotOptions): Promise<WorkbenchSnapshot>;
