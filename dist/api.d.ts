/** Stable host-integration surface. Harness packages should import only here. */
import { listNotesExtended, type AdHocNote, type AdHocNotesUsage, type AddAdHocNoteOptions, type NoteRevokeResult, type RevokeNoteOptions } from "./core/adhoc.js";
import type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult, RecoveryPendingState } from "./core/generation.js";
import { listSecurityEvents, recordSecurityEvent, securityLedgerHead, securityLedgerSummary, verifySecurityLedger } from "./core/security-ledger.js";
import type { SecurityEvent, SecurityHeadCheckpoint, SecurityLedgerCheckpoint, SecurityLedgerSummary, SecurityLedgerVerification } from "./core/security-ledger.js";
import type { StoreGcPolicy } from "./core/store-gc.js";
import type { MemoryListResult, MemoryReadResult } from "./core/read.js";
import type { MemoryHit } from "./core/search.js";
import { isPendingNote, probeStoreAccess } from "./services/memory.js";
import type { CapacityStatus, StoreAccess } from "./services/memory.js";
/**
 * Crash-recovery surface.
 *
 * There is deliberately NO clear-only convergence export (R2-2/R3-S4):
 * deleting a parked bundle and clearing the marker leaves any half-applied
 * target mixed, so it is not an operator convergence path. Resolve a bundle
 * through {@link integrationResolveConflict} / {@link resolveConflictBundle},
 * which rewrite the legal side of every target based on the committed marker.
 */
export { GenerationConflictError, hasPendingRecovery, inspectConflictBundles, inspectGenerationManifests, isRecoveryPending, readRecoveryPending, RecoveryPendingError, recoverPendingGenerations, resolveConflictBundle, unresolvedConflictBundles, } from "./core/generation.js";
export type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult, GenerationManifestInfo, GenerationRecoveryFailure, GenerationRecoveryOptions, GenerationRecoveryResult, RecoveryPendingState, } from "./core/generation.js";
export { recoverWorkspaceState } from "./core/consolidate.js";
export type { WorkspaceRecoveryOutcome } from "./core/consolidate.js";
export { executeRestore, HISTORY_RING_LIMIT, listRestoreHistory, planRestore, recordHistoryEntry, RESTORE_RELS, RestoreError, } from "./core/restore.js";
export type { RestoreExecuteOptions, RestoreHistoryEntry, RestorePlan, RestoreProvenance, RestoreRel, RestoreResult, } from "./core/restore.js";
export { MemcurioAdapter } from "./engine.js";
export type { AdapterOptions } from "./engine.js";
export type { HarnessToolPreset } from "./engine.js";
export type { AgentFinish, AgentToolReply, AgentTurnMessage, LlmChannel, ToolCallRequest, ToolSpec, } from "./core/channel.js";
/** Degraded-answer contract shared by the five READ faces (R5 P2-3). The
 *  runtime already answered an unopenable store with a degraded shape; the
 *  public type now says so, so a consumer compiled against dist/api.d.ts can
 *  read the reason instead of casting through `in`. `reason` is a sanitized
 *  error CLASS (SQLITE_* primary code, `E*` errno, or an error class name),
 *  never a store path or a raw driver message. */
export interface DegradedReadFace {
    /** The store degraded this answer: never treat it as a real empty result. */
    degraded?: boolean;
    /** Sanitized error class, e.g. `EISDIR` or `SQLITE_NOTADB`. */
    reason?: string;
}
/** Answer of {@link integrationSearch}. */
export interface IntegrationSearchResult extends DegradedReadFace {
    hits: MemoryHit[];
    blocked: number;
    truncated?: boolean;
}
/** Answer of {@link integrationList}: the healthy list shape plus the
 *  degraded marker/reason. */
export interface IntegrationListResult extends MemoryListResult, DegradedReadFace {
}
/** Answer of {@link integrationRead}: the healthy read shape plus the
 *  degraded marker/reason. */
export interface IntegrationReadResult extends MemoryReadResult, DegradedReadFace {
}
/** Answer of {@link integrationContext}: the summary and the read-path guide
 *  ride together; a degraded store answers both empty. */
export interface IntegrationContextResult extends DegradedReadFace {
    summary: string;
    instructions: string;
}
/** Answer of {@link integrationCite}: the rollout keys actually counted; a
 *  degraded store counts nothing. */
export interface IntegrationCiteResult extends DegradedReadFace {
    counted: string[];
}
export declare function integrationSearch(root: string, query: string, topK?: number, options?: {
    trackUsage?: boolean;
    isPaused?: () => boolean;
    backend?: "lexical" | "fts5";
}): Promise<IntegrationSearchResult>;
export declare function integrationList(root: string, options?: {
    path?: string;
    maxResults?: number;
    cursor?: string;
    isPaused?: () => boolean;
}): Promise<IntegrationListResult>;
export declare function integrationRead(root: string, options: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
    trackUsage?: boolean;
    isPaused?: () => boolean;
}): Promise<IntegrationReadResult>;
export declare function integrationRemember(root: string, content: string, kind?: AdHocNote["kind"], options?: AddAdHocNoteOptions): Promise<AdHocNote>;
export { listNotesExtended };
export type { AdHocNoteExtended, NoteRevokeReason, NoteRevokeResult, RevokeNoteOptions, } from "./core/adhoc.js";
/** Host-facing note revocation (B7) with security-ledger evidence.
 *
 * Thin wrapper over the core tombstone writer: the core already audits
 * `notes.revoked` / `notes.revoke_rejected` in the bounded audit table, this
 * wrapper mirrors the decision into the hash-chained ledger (G4) so the record
 * of a revocation — or of a refused attempt to un-merge applied memory — is not
 * erasable by read-traffic audit pruning. An applied note is never revoked:
 * the result points the operator at the forget/purge path instead. */
export declare function revokeNote(root: string, id: string, options?: RevokeNoteOptions & {
    actor?: string;
}): Promise<NoteRevokeResult>;
/** Alias with the integration-prefix naming used by the other host surfaces. */
export declare const integrationRevokeNote: typeof revokeNote;
export { listSecurityEvents, recordSecurityEvent, securityLedgerHead, securityLedgerSummary, verifySecurityLedger };
export type { SecurityEvent, SecurityHeadCheckpoint, SecurityLedgerCheckpoint, SecurityLedgerSummary, SecurityLedgerVerification, };
/** Pending-note predicate shared by every face (never applied AND not revoked). */
export { isPendingNote };
/** Store read/write access probe used by `integrationStatus`. */
export { probeStoreAccess };
export type { StoreAccess };
/** Shape shared by the healthy and the degraded status answer: every field a
 *  consumer may touch is always present, so a store problem degrades VALUES
 *  instead of changing the schema (R2-P5). */
interface IntegrationStatusResult {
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
    notesQuota: AdHocNotesUsage;
    extraction: {
        pending: number;
        processing: number;
        blocked: number;
        dead: number;
    };
    consolidation: {
        last: string | null;
        failed: string | null;
        attempts: number;
        retryAt: string | null;
        lastErrorKind: string | null;
        paused: boolean;
        blocked: boolean;
        deferredNotes: number;
        repairHint?: string;
    };
    recovery: {
        pending: RecoveryPendingState | {
            stage: "unknown";
        } | null;
        degraded: boolean;
        generation: {
            id?: string;
            seq: number;
        };
        conflicts: ConflictBundleInfo[];
    };
    capacity?: CapacityStatus;
    auditCount: number;
    /** R2-P5: read/write access of the store this status was measured from. */
    store: StoreAccess;
    /** G4: hash-chained security ledger summary (count / last / chainOk). */
    securityLedger: SecurityLedgerSummary;
}
export declare function integrationStatus(root: string): Promise<IntegrationStatusResult>;
/** Operator convergence of ONE parked conflict bundle (review R1R-2/R2-2).
 *
 * Runs under the workspace write lease so a resolution can never interleave
 * with a live Phase 2 / purge / restore: a bundle is the post-crash state of a
 * half-applied generation, and the convergence must be the only writer.
 *
 * The direction is decided by the committed SQLite marker, never by the
 * operator: `rollback-to-before` is legal only for a generation the DB did NOT
 * commit, `accept-current` only for the committed one; the wrong direction is
 * refused. Hand-edited targets are kept untouched (the operator's bytes win)
 * and reported in `kept`. This is the only exposed convergence entry point
 * (the old clear-only helper is no longer re-exported, R3-S4). */
export declare function integrationResolveConflict(root: string, id: string, resolution: ConflictResolution, options?: {
    actor?: string;
    bundlePath?: string;
}): Promise<ConflictResolveResult>;
/** Revive dead-lettered extraction jobs (operator action). The durable queue
 *  has no automatic revival on purpose: a job that exhausted its retry budget
 *  must be an explicit operator decision (codex has no revive surface either;
 *  its `clear-memories` resets the whole store). */
export declare function integrationRequeueDeadExtractions(root: string, jobId?: string): Promise<number>;
export declare function integrationContext(root: string, budgetTokens?: number): Promise<IntegrationContextResult>;
/** Native citation telemetry: register the structured refs a `memory_cite`
 *  tool call carries (memory-file locators and/or bare rollout ids) and audit
 *  the outcome. Returns the rollout keys actually counted (unknown refs are
 *  dropped by registerMemoryUsage). `MEMORY.md:l-l` / `MEMORY.md` entries are
 *  expanded to the Task Group blocks they cover here as well, so a caller
 *  outside the plugin's own memory_cite handler (a host integration, a future
 *  tool) counts the block provenance instead of a key registerMemoryUsage
 *  would drop as a bare workspace path. The 8-block per-call cap still bounds
 *  one broad citation. */
export declare function integrationCite(root: string, refs: readonly string[], options?: {
    isPaused?: () => boolean;
}): Promise<IntegrationCiteResult>;
/** Read-only reclamation inventory. The caller supplies the policy because the
 *  base root, DSH home and retention all come from the embedding profile. */
export declare function integrationStoreGcPlan(baseRoot: string, policy: StoreGcPolicy, now: number, protectedRoots: ReadonlySet<string>): import("./core/store-gc.js").StoreGcPlan;
/** Read the lifecycle audit (last N entries). */
export declare function integrationLifecycleAudit(baseRoot: string, limit?: number): Array<Record<string, unknown>>;
/** Restore one quarantined store. Refuses to overwrite a live store at the
 *  same path and audits the outcome. */
export declare function integrationStoreGcRestore(baseRoot: string, key: string, now?: number): {
    restoredTo: string;
    entry: string;
} | {
    conflict: true;
    existing: string;
    entry: string;
};
