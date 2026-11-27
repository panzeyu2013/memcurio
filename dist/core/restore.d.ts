/** The only documents restore may touch. raw_memories.md is machine-rendered
 *  from SQLite (never a restore target), and rollout summaries/skills are out
 *  of scope (they carry their own provenance rules). */
export declare const RESTORE_RELS: readonly ["MEMORY.md", "memory_summary.md"];
export type RestoreRel = (typeof RESTORE_RELS)[number];
/** Keep at most five snapshots per document. A deeper ring only multiplies the
 *  injection surface an attacker could mine (and the disk footprint); five
 *  covers "undo the last few manual edits" without pretending to be backup. */
export declare const HISTORY_RING_LIMIT = 5;
/** Prefix of the current file's sha256 the operator must echo back as
 *  `confirm`. Twelve hex chars is 48 bits: enough that a human can compare it
 *  by eye and a stale plan cannot coincidentally match a rewritten file. */
export declare const CONFIRM_HEX_CHARS = 12;
export type RestoreErrorCode = "invalid-rel" | "invalid-source" | "invalid-actor" | "invalid-plan" | "root-mismatch" | "source-missing" | "source-changed" | "current-unreadable" | "confirm-mismatch" | "cas-mismatch" | "pending-generation" | "conflict-pending" | "provenance-blocked" | "unsafe-history" | "injection-blocked" | "write-verify-failed";
/** Every refusal carries a stable code so the CLI and tests never depend on
 *  message text. `details` stays JSON-safe for `--json` output. */
export declare class RestoreError extends Error {
    readonly code: RestoreErrorCode;
    readonly details: Record<string, unknown>;
    constructor(code: RestoreErrorCode, message: string, details?: Record<string, unknown>);
}
export interface RestoreHistoryEntry {
    /** File name inside state/history/ (the source identifier). */
    entry: string;
    origin: string;
    rel: RestoreRel;
    /** ISO timestamp parsed from the entry name. */
    createdAt: string;
    bytes: number;
    sha256: string;
}
export interface RestoreProvenance {
    /** False for memory_summary.md: its routing lines cite Task Groups, not
     *  rollout files, so there is nothing to verify (restore still binds the
     *  source hash and the CAS). */
    checked: boolean;
    /** False when the restored bytes cite evidence that is provably gone. */
    ok: boolean;
    /** True when some citation points at a summary file with no stage row. */
    degraded: boolean;
    cited: string[];
    /** Cited summary files that no longer exist (pruned or hard purged). */
    missing: string[];
    /** Cited summary files whose stage row is a tombstone (status='deleted'). */
    tombstoned: string[];
    /** Cited summary files that exist but have no stage row. */
    unbacked: string[];
    /** stdout "rollout_summaries/..." references that are not formal citation
     *  lines. Reported only: a prose mention cannot resurrect evidence. */
    stray: string[];
}
export interface RestoreSafety {
    safe: boolean;
    injection: string[];
    secrets: boolean;
    /** For memory_summary.md only: contract violation code (rollout/budget). */
    summaryViolation: string | null;
}
export interface RestorePlan {
    version: 1;
    id: string;
    createdAt: string;
    /** Canonical (realpath) store root the plan is bound to. */
    root: string;
    rel: RestoreRel;
    source: RestoreHistoryEntry;
    current: {
        present: boolean;
        sha256: string;
        bytes: number;
    };
    /** Current file sha256 prefix the operator must pass to executeRestore. */
    confirm: string;
    target: {
        sha256: string;
        bytes: number;
    };
    provenance: RestoreProvenance;
    safety: RestoreSafety;
    /** Reasons executeRestore will refuse right now (pending generation,
     *  conflicts, recovery markers). Informational: execute re-collects them. */
    blockers: string[];
    warnings: string[];
}
export interface RestoreExecuteOptions {
    /** Required unless `dryRun`: CONFIRM_HEX_CHARS of the current file sha256. */
    confirm?: string;
    /** Recorded in the audit row (default: "operator"). */
    actor?: string;
    /** Validate everything, write nothing. */
    dryRun?: boolean;
    /** Accept a "degraded" history whose citations exist only as files. */
    allowDegraded?: boolean;
    /** Accept content that matches an injection pattern. Off by default: a
     *  restore writes bytes an operator selected, but those bytes are injected
     *  into every later session, so a hit is refused unless the operator
     *  explicitly overrides it (round-3 review G5). Only this gate is relaxed:
     *  provenance, CAS, confirm and the lease stay enforced. */
    allowUnsafe?: boolean;
}
export interface RestoreResult {
    status: "applied" | "dry-run";
    rel: RestoreRel;
    root: string;
    source: RestoreHistoryEntry;
    previous: {
        present: boolean;
        sha256: string;
        bytes: number;
    };
    written: {
        sha256: string;
        bytes: number;
    };
    confirm: string;
    degraded: boolean;
    provenance: RestoreProvenance;
    safety: RestoreSafety;
    warnings: string[];
    /** Pre-restore snapshot recorded in state/history (absent = nothing to save). */
    historyEntry: string | null;
    actor: string;
    /** Written audit action: `restore.applied_unsafe` is the normal action plus
     *  the operator override for an injection-patterned payload. */
    audit: "restore.applied" | "restore.applied_unsafe" | "restore.dry_run";
}
export declare function listRestoreHistory(root: string, rel?: RestoreRel): RestoreHistoryEntry[];
/** Append one immutable snapshot to state/history/ and trim the per-document
 *  ring. Exported for the writers that own deletion/overwrite decisions (hard
 *  purge, retention prune): call it BEFORE the destructive write, inside the
 *  workspace write lease. Restore itself uses origin "restore". */
export declare function recordHistoryEntry(root: string, rel: RestoreRel, content: string, opts?: {
    origin?: string;
    now?: number;
    keep?: readonly string[];
}): RestoreHistoryEntry;
/** Read-only: resolves the source and current bytes, computes the CAS confirm
 *  value and the provenance/safety verdict for the operator. Writes nothing. */
export declare function planRestore(root: string, rel: RestoreRel, source: string): Promise<RestorePlan>;
/** Apply (or dry-run) a plan. All checks are repeated inside the workspace
 *  write lease: the plan may be minutes old and purge/consolidation/other
 *  operators are the expected concurrency. */
export declare function executeRestore(root: string, plan: RestorePlan, opts?: RestoreExecuteOptions): Promise<RestoreResult>;
