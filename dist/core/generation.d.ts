/** A file snapshot used by the generation protocol. `present` is kept
 * separate from `content` so an empty file and a deleted file cannot be
 * confused during crash recovery. */
export interface GenerationFileSnapshot {
    present: boolean;
    content: string;
}
type GenerationTargetKind = "workspace" | "baseline";
interface GenerationTarget {
    kind: GenerationTargetKind;
    rel: string;
    before: {
        present: boolean;
        hash: string;
        path?: string;
    };
    after: {
        present: boolean;
        hash: string;
        path?: string;
    };
}
/** Durable description of one file generation. `seq` and `owner` are the
 * concurrency fence added by the A1 remediation:
 *  - `seq` is the monotonic workspace generation sequence the DB commit will
 *    publish. Recovery only forwards the manifest whose (id, seq) matches the
 *    committed marker; an older manifest can never roll back a newer commit
 *    (review S1) and a newer manifest can never be forced forward.
 *  - `owner` is the workspace lease owner that prepared the generation.
 *    Recovery only touches a manifest whose owner no longer holds an
 *    unexpired lease (review S4). */
export interface GenerationManifest {
    version: 2;
    id: string;
    seq: number;
    owner: string;
    phase: "prepared" | "committed";
    createdAt: string;
    targets: GenerationTarget[];
    /** Optional per-generation write bound for an operator snapshot (hard purge
     *  of a hand-edited >1 MiB document). Absent means the strict 1 MiB
     *  model-facing policy limit. Recovery reads it from the manifest, so a
     *  crash-interrupted purge can still forward/roll back a large target. */
    maxFileBytes?: number;
    /** True for a manifest written by the pre-seq protocol (version 1). Such a
     *  manifest carries no sequence/owner; recovery only forwards it when the
     *  SQLite marker names it and otherwise rolls it back behind the content
     *  guard (never trusts `phase: "committed"` alone — review S5). */
    legacy?: true;
}
export type GenerationDirection = "before" | "after";
/** The lease owner and sequence reservation for a new generation. The caller
 * must hold the workspace write lease under `owner`; `seq` is the sequence
 * the DB commit transaction will publish. */
export interface GenerationScope {
    owner: string;
    seq: number;
}
export interface ApplyGenerationOptions {
    /** Test-only fault injection. The manifest is deliberately left pending so
     * recovery can be exercised as if the process had been killed. */
    failAfter?: number;
    /** Called before every target write with the manifest owner. The caller
     * validates that the owner still holds the workspace lease; throwing aborts
     * the apply with no further writes (review S4 "ContentionError 后不写"). */
    fence?: (owner: string) => void;
    /** Called once for every conflict bundle parked by this apply/recovery. */
    onQuarantine?: (info: {
        id: string;
        reason: string;
        path: string;
    }) => void;
}
/** Thrown when the current on-disk content of a target is neither the
 * `before` nor the `after` side (a hand edit, a symlink, an oversized
 * file). The generation is atomically parked under state/conflicts/<id>/ and
 * must never be retried (review S3). */
export declare class GenerationConflictError extends Error {
    readonly detail: {
        id: string;
        kind: GenerationTargetKind;
        rel: string;
        reason: string;
        bundlePath: string;
    };
    constructor(detail: {
        id: string;
        kind: GenerationTargetKind;
        rel: string;
        reason: string;
        bundlePath: string;
    });
}
/** Reported manifest so recovery tooling can surface what still needs
 * attention. */
export interface GenerationRecoveryFailure {
    id: string;
    error: string;
}
export interface GenerationRecoveryResult {
    /** `<id>:<outcome>` lines in processing order. */
    recovered: string[];
    /** Manifests that still need recovery attention (kept in place). */
    failed: GenerationRecoveryFailure[];
    /** Manifests skipped because their owner's lease is still live. */
    skipped: string[];
    /** Conflict bundles parked under state/conflicts during this pass. */
    conflicts: string[];
    /** True while any manifest or unresolved conflict bundle remains. */
    pending: boolean;
}
/** Thrown when recovery could not make the store safe. The run MUST abort
 * before planning/committing anything (review S2); the pending marker keeps
 * the read face degraded until a later recovery succeeds. */
export declare class RecoveryPendingError extends Error {
    readonly result: GenerationRecoveryResult;
    constructor(result: GenerationRecoveryResult);
}
export interface GenerationRecoveryOptions {
    /** Committed generation id from SQLite meta (undefined when never committed). */
    marker?: string;
    /** Committed generation sequence from SQLite meta (0 when never committed). */
    seq: number;
    /** True when the given manifest owner still holds an unexpired workspace
     * lease. Recovery never writes a manifest whose writer may still be alive. */
    isLeaseLive?: (owner: string) => boolean;
    /** Called once for every conflict bundle parked by this pass. */
    onQuarantine?: (info: {
        id: string;
        reason: string;
        path: string;
    }) => void;
}
export interface GenerationManifestInfo {
    id: string;
    phase: "prepared" | "committed" | "invalid";
    createdAt?: string;
    targetCount?: number;
    seq?: number;
    owner?: string;
    legacy?: boolean;
}
/** The read-face degradation marker persisted under state/. Recovery clears it
 * once the store is safe again; while it exists every read path must degrade
 * instead of serving a half-applied generation (review P1-1). */
export interface RecoveryPendingState {
    /** Generation id being recovered (or the conflict bundle id). */
    id: string;
    seq: number;
    owner?: string;
    at: string;
    stage: "prepared" | "committed" | "conflict" | "failed";
}
/** Write the read-face degradation marker. It is written BEFORE the manifest
 * is published so a crash can never expose a half-applied generation without
 * the marker (and is re-asserted on commit). */
export declare function markRecoveryPending(root: string, state: RecoveryPendingState): void;
export declare function readRecoveryPending(root: string): RecoveryPendingState | undefined;
/** Cheap probe used by the read face (inject/read/search): one stat per call,
 * no SQLite open. */
export declare function isRecoveryPending(root: string): boolean;
export declare function clearRecoveryPending(root: string): void;
/** Audit that one read face degraded because recovery is pending, then return
 * the marker state. Fire-and-forget: a degraded read must never fail because
 * diagnostics could not be written. */
export declare function auditRecoveryDegrade(root: string, face: string): RecoveryPendingState | undefined;
export type GenerationCrashPoint = "after-prepare" | "mid-apply" | "after-apply" | "in-commit" | "after-commit";
/** Test-only, crash-faithful fault injection: `MEMCURIO_GENERATION_CRASH_AT`
 * names a protocol step, the child writes its pid to
 * `MEMCURIO_GENERATION_CRASH_READY` and SIGKILLs itself. A real SIGKILL (not a
 * thrown error) is what makes the crash tests reproduce the process-death
 * window; unset in every normal run, so it cannot leak into other tests. */
export declare function generationCrashPoint(point: GenerationCrashPoint): void;
/** Prepare a durable manifest and stage both old and new contents. The
 * manifest records the generation sequence it claims and the workspace lease
 * owner that is writing it; until the database publishes the same (id, seq)
 * pair, recovery rolls the files back. */
export declare function prepareGeneration(root: string, id: string, beforeWorkspace: Record<string, GenerationFileSnapshot>, afterWorkspace: Record<string, GenerationFileSnapshot>, beforeBaseline: Record<string, GenerationFileSnapshot>, afterBaseline: Record<string, GenerationFileSnapshot>, scope: GenerationScope, options?: {
    maxFileBytes?: number;
}): GenerationManifest;
/** Apply one side of a generation. On an injected or real I/O failure the
 * manifest remains in place; recovery deterministically chooses either the old
 * or new side from the SQLite marker. On a hand edit (content conflict) the
 * manifest is parked under state/conflicts and removed from the recovery set. */
export declare function applyGeneration(root: string, manifest: GenerationManifest, direction: GenerationDirection, opts?: ApplyGenerationOptions): void;
export declare function markGenerationCommitted(root: string, manifest: GenerationManifest): GenerationManifest;
export declare function discardGeneration(root: string, id: string): void;
/** Read-only inspection for recovery and audit. Unlike recovery, this also
 * reports an orphaned or malformed generation directory instead of silently
 * ignoring it. */
export declare function inspectGenerationManifests(root: string): GenerationManifestInfo[];
export interface ConflictBundleInfo {
    id: string;
    path: string;
    blocking: boolean;
    reason?: string;
    at?: string;
}
/** Everything parked under state/conflicts for inspection/status. */
export declare function inspectConflictBundles(root: string): ConflictBundleInfo[];
/** Blocking conflict bundles: each one keeps further generation commits and
 * the read face degraded until an operator resolves it (review P1-3). */
export declare function unresolvedConflictBundles(root: string): string[];
/** True while any manifest, invalid manifest or blocking conflict bundle
 * remains (the exact condition the read face degrades on). */
export declare function hasPendingRecovery(root: string): boolean;
/** Remove one resolved conflict bundle without replaying either staged side,
 * then re-evaluate the degradation marker; returns false when it did not exist.
 * INTERNAL/legacy helper only: api.ts no longer re-exports it and it is not a
 * model tool. Operators resolve a real conflict through
 * {@link resolveConflictBundle}; this raw discard stays for internal cleanup
 * and tests that simulate an already-handled bundle. */
/** @internal Test/fixture cleanup only: deleting a bundle does NOT roll either
 *  side back, so this is deliberately absent from the api.ts surface. Operator
 *  convergence is `conflicts resolve` / `api.integrationResolveConflict`. */
export declare function clearRecoveryConflict(root: string, id: string): boolean;
export type ConflictResolution = "rollback-to-before" | "accept-current";
export interface ConflictResolveResult {
    id: string;
    resolution: ConflictResolution;
    /** Durable path of the removed bundle (for the audit/receipt). */
    bundlePath: string;
    /** "<kind>/<rel>" targets rewritten to the resolved side. */
    written: string[];
    /** Targets whose on-disk bytes are neither the before nor the after side (a
     *  hand edit, symlink or oversized file): never overwritten by a resolution,
     *  reported so the operator knows they remain divergent. */
    kept: string[];
    /** Targets already on the resolved side. */
    unchanged: string[];
}
/**
 * Converge ONE parked conflict bundle (review R1R-2). A mid-apply hand edit used
 * to leave a mixed generation behind: the earlier targets kept the after side,
 * the conflicting target kept the hand edit and the bundle blocked the store
 * forever. The bundle still carries the full manifest and BOTH staged sides, so
 * a resolution is deterministic:
 *
 * - rollback-to-before (only for a generation the database did NOT commit):
 *   every target still on the after side is restored to before; hand-edited
 *   targets are kept untouched (the operator bytes are never overwritten); the
 *   bundle and the degradation marker are removed.
 * - accept-current (only for the committed generation, e.g. a forward recovery
 *   that hit a hand edit): every target still on the before side is advanced to
 *   after; hand-edited targets are kept and reported.
 *
 * The database marker decides which one is legal: rolling back a committed
 * generation (or forwarding an uncommitted one) would contradict SQLite, so the
 * wrong choice is refused instead of silently corrupting the store.
 */
export declare function resolveConflictBundle(root: string, id: string, resolution: ConflictResolution, opts?: {
    bundlePath?: string;
    actor?: string;
}): Promise<ConflictResolveResult>;
/** Recompute the read-face marker from what is actually on disk: a pending
 * manifest, an unresolved conflict bundle, or nothing (clear). */
export declare function refreshRecoveryMarker(root: string): void;
/** Recover every leftover generation. `marker`/`seq` come from SQLite in the
 * same workspace and are authoritative:
 *  - (id, seq) equals the committed marker: finish the after side (forward);
 *  - manifest sequence greater than the committed one: the DB never committed,
 *    restore the before side (rollback);
 *  - older/other manifest: a newer commit already happened — park it under
 *    state/conflicts without writing anything.
 * Manifests whose owner still holds a live workspace lease are skipped.
 * Throws {@link RecoveryPendingError} at the end when the store is not safe. */
export declare function recoverPendingGenerations(root: string, options: GenerationRecoveryOptions): GenerationRecoveryResult;
export {};
