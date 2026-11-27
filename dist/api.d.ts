/** Stable host-integration surface. Harness packages should import only here. */
import { type AdHocNote } from "./core/adhoc.js";
import type { ConflictResolution, ConflictResolveResult } from "./core/generation.js";
import type { StoreGcPolicy } from "./core/store-gc.js";
/**
 * Crash-recovery surface.
 *
 * `clearRecoveryConflict` is retained for compatibility but is NOT a supported
 * operator convergence path: it only deletes the parked bundle and clears the
 * marker, leaving any half-applied target mixed (review R2-2). Resolve a bundle
 * through {@link integrationResolveConflict} / {@link resolveConflictBundle},
 * which rewrite the legal side of every target based on the committed marker.
 *
 * @deprecated use `integrationResolveConflict` (or core `resolveConflictBundle`).
 */
export { clearRecoveryConflict } from "./core/generation.js";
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
export declare function integrationSearch(root: string, query: string, topK?: number, options?: {
    trackUsage?: boolean;
    isPaused?: () => boolean;
}): Promise<{
    degraded?: boolean | undefined;
    truncated?: boolean | undefined;
    hits: {
        content: string;
        rel: string;
        line: number;
        score: number;
        pending?: boolean;
        locators?: ReadonlyArray<{
            rel: string;
            line: number;
        }>;
        files?: number;
    }[];
    blocked: number;
}>;
export declare function integrationList(root: string, options?: {
    path?: string;
    maxResults?: number;
    cursor?: string;
    isPaused?: () => boolean;
}): Promise<import("./core/read.js").MemoryListResult>;
export declare function integrationRead(root: string, options: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
    trackUsage?: boolean;
    isPaused?: () => boolean;
}): Promise<import("./core/read.js").MemoryReadResult>;
export declare function integrationRemember(root: string, content: string, kind?: AdHocNote["kind"], options?: {
    isPaused?: () => boolean;
}): Promise<AdHocNote>;
export declare function integrationStatus(root: string): Promise<{
    auditCount: number;
    capacity?: import("./services/memory.js").CapacityStatus | undefined;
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
    consolidation: {
        repairHint?: string | undefined;
        last: string | null;
        failed: string | null;
        attempts: number;
        retryAt: string | null;
        lastErrorKind: string | null;
        paused: boolean;
        blocked: boolean;
        deferredNotes: number;
    };
    recovery: {
        pending: import("./core/generation.js").RecoveryPendingState | {
            stage: "unknown";
        } | null;
        degraded: boolean;
        generation: {
            id?: string;
            seq: number;
        };
        conflicts: import("./core/generation.js").ConflictBundleInfo[];
    };
}>;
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
 * and reported in `kept`. Prefer this over the deprecated
 * {@link clearRecoveryConflict}. */
export declare function integrationResolveConflict(root: string, id: string, resolution: ConflictResolution, options?: {
    actor?: string;
    bundlePath?: string;
}): Promise<ConflictResolveResult>;
/** Revive dead-lettered extraction jobs (operator action). The durable queue
 *  has no automatic revival on purpose: a job that exhausted its retry budget
 *  must be an explicit operator decision (codex has no revive surface either;
 *  its `clear-memories` resets the whole store). */
export declare function integrationRequeueDeadExtractions(root: string, jobId?: string): Promise<number>;
export declare function integrationContext(root: string, budgetTokens?: number): Promise<{
    summary: string;
    instructions: string;
}>;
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
}): Promise<{
    counted: string[];
    degraded: true;
} | {
    counted: string[];
    degraded?: undefined;
}>;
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
