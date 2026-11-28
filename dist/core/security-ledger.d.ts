/** Store-relative directory holding the ledger files (0700). */
export declare const SECURITY_LEDGER_DIR = "state/security";
export declare const SECURITY_LEDGER_VERSION = 1;
/** `prevHash` of the very first event in a store's ledger. */
export declare const SECURITY_LEDGER_GENESIS: string;
/** Store-relative head checkpoint: newest seq/hash + total event count. Kept
 *  OUTSIDE `state/security/` so a deleted ledger file cannot also erase the
 *  record of how long the chain used to be. */
export declare const SECURITY_HEAD_REL = "state/security-head.json";
export declare const SECURITY_HEAD_VERSION = 1;
export declare const SECURITY_LEDGER_MAX_ACTION_CHARS = 120;
export declare const SECURITY_LEDGER_MAX_NS_CHARS = 200;
export declare const SECURITY_LEDGER_MAX_DETAIL_CHARS = 600;
/** Ledger files are `ledger-<yyyy-mm>.jsonl` (UTC event month). */
export declare const SECURITY_LEDGER_FILE_RE: RegExp;
/** A lock younger than this is a live writer; older is a crashed one. */
export declare const SECURITY_LEDGER_LOCK_STALE_MS = 15000;
/** Security actions mirrored into the ledger. Kept as data so docs/tests can
 *  assert the surface without importing every call site. `security.*` stays
 *  reserved for the ledger's own state (torn-tail repair, head-checkpoint
 *  mismatch/tamper incidents); unknown dotted actions are accepted so a future
 *  operator action needs no module change, but the shape is validated. */
export declare const SECURITY_EVENT_ACTIONS: readonly ["security.repaired", "security.head_mismatch", "restore.applied", "restore.applied_unsafe", "restore.refused", "restore.rollback", "restore.rollback_failed", "recovery.conflict_resolved", "purge.hard", "write.approval", "history.failed", "notes.revoked", "notes.revoke_rejected"];
export interface SecurityEvent {
    v: 1;
    /** 1-based, contiguous across files (a gap means a deleted event). */
    seq: number;
    /** Event time (ISO-8601, UTC). */
    at: string;
    action: string;
    /** Target/namespace of the event ("-", a document name, a note kind, ...). */
    ns: string;
    detail: string;
    /** Hash of the previous event, or {@link SECURITY_LEDGER_GENESIS}. */
    prevHash: string;
    /** Chain hash of this event (see {@link chainHash}). */
    hash: string;
}
/** Shape of `state/security-head.json`: the chain head as of the last
 *  successful append, written AFTER the event line is fsynced. */
export interface SecurityHeadCheckpoint {
    version: 1;
    /** `seq` of the newest event (0 when the ledger was never written). */
    seq: number;
    /** `hash` of the newest event ({@link SECURITY_LEDGER_GENESIS} at seq 0). */
    hash: string;
    /** Total event count across every ledger file at `updatedAt`. */
    count: number;
    /** ISO-8601 write time of the checkpoint itself. */
    updatedAt: string;
}
export type SecurityLedgerCheckpointReason = 
/** No checkpoint exists while the ledger is not empty (deleted head). */
"head-missing"
/** The checkpoint is unreadable, not JSON, or has an invalid shape. */
 | "head-invalid"
/** The ledger has STRICTLY advanced past the checkpoint: a crash between
 *  the ledger fsync and the head write. Recoverable: the next append
 *  re-baselines the head. */
 | "head-behind"
/** The ledger holds fewer / inconsistent events than the checkpoint
 *  recorded: a monthly file was deleted or trailing lines were trimmed. */
 | "count-mismatch"
/** Same event count, different head hash: the tail was rewritten. */
 | "hash-mismatch"
/** Same event count, different head seq: files were re-chained/merged. */
 | "seq-mismatch"
/** The ledger directory itself could not be read. */
 | "unreadable";
export interface SecurityLedgerHeadClaim {
    seq: number;
    hash: string;
    count: number;
}
export interface SecurityLedgerCheckpoint {
    /** True when `state/security-head.json` exists (even if invalid). */
    present: boolean;
    /** False when the checkpoint disagrees with the ledger, is missing while the
     *  ledger is not empty, or cannot be trusted. */
    ok: boolean;
    reason?: SecurityLedgerCheckpointReason;
    /** What the head checkpoint recorded (null when absent/unparseable). */
    expected: SecurityLedgerHeadClaim | null;
    /** What the ledger files actually contain (null when unreadable). */
    actual: SecurityLedgerHeadClaim | null;
    /** Parse/fence error when the head exists but cannot be trusted. */
    error?: string;
}
export interface SecurityLedgerSummary {
    /** Total number of events across every ledger file. */
    count: number;
    /** Newest event (without the hash chain fields). */
    last: {
        seq: number;
        at: string;
        action: string;
        ns: string;
    } | null;
    /** True when the whole chain verifies (hash + link + seq). */
    chainOk: boolean;
    /** True when the head checkpoint matches the recomputed chain head/count. */
    checkpointOk: boolean;
    /** Number of monthly ledger files. */
    files: number;
    /** Total size of the monthly ledger files in bytes. */
    bytes: number;
    /** First chain verification problem, when the ledger could not be verified. */
    error?: string;
}
export interface SecurityLedgerVerification {
    /** Chain-only result: hash + link + contiguous seq of the events on disk. */
    ok: boolean;
    count: number;
    files: string[];
    last: SecurityEvent | null;
    errors: string[];
    /** Tamper/trim detection against `state/security-head.json`. Kept separate
     *  from `ok` so a chain that merely lost its tail is distinguishable from a
     *  broken chain, and the recoverable head-behind crash window is not a
     *  chain failure. */
    checkpoint: SecurityLedgerCheckpoint;
}
export interface RecordSecurityEventInput {
    action: string;
    /** Target/namespace of the event (default "-"). */
    ns?: string;
    /** Free-form evidence (redacted + capped before it is stored). */
    detail?: string;
    /** Override the event time (tests / backfill). Invalid values fall back to
     *  the current time so a bad caller cannot strand an event in no file. */
    at?: string;
}
export interface ListSecurityEventsOptions {
    /** Newest first. Default 200. */
    limit?: number;
    /** Exact action, or a prefix when it ends with ".*" ("restore.*"). */
    action?: string;
}
/** Newest head checkpoint, or null when the store has none (never appended, or
 *  the file is missing/invalid). Exported for the operator face
 *  (`api.securityLedgerHead` / `memcurio-restore security verify`). */
export declare function securityLedgerHead(root: string): SecurityHeadCheckpoint | null;
/**
 * Append ONE security event to the store's ledger.
 *
 * Fail-soft by contract: returns the persisted event, or `undefined` when the
 * ledger could not be written (read-only store, lock contention, symlinked
 * state tree). Never throws, never partially appends.
 *
 * A head-checkpoint disagreement that is not a provable crash artifact is
 * recorded as `security.head_mismatch` BEFORE the head is re-baselined, so
 * tampering stays visible after the next ordinary append.
 */
export declare function recordSecurityEvent(root: string, input: RecordSecurityEventInput): SecurityEvent | undefined;
/** Ledger events, NEWEST first. Malformed lines are skipped (they are reported
 *  by {@link verifySecurityLedger}); a filter of "restore.*" selects a prefix. */
export declare function listSecurityEvents(root: string, options?: ListSecurityEventsOptions): SecurityEvent[];
/** Recompute the whole chain: per-event hash, prevHash link and contiguous
 *  sequence numbers. Returns every problem instead of stopping at the first, so
 *  an operator sees the full damage.
 *
 *  The chain check alone cannot see a lost TAIL (the surviving lines still
 *  link), so the result also compares the recomputed head/count with
 *  `state/security-head.json` ({@link SecurityLedgerCheckpoint}). `ok` stays
 *  chain-only for compatibility; a head-behind crash window is recoverable and
 *  is reported only in `checkpoint`. */
export declare function verifySecurityLedger(root: string): SecurityLedgerVerification;
/** Cheap status projection for `api.integrationStatus`: count / last / chainOk,
 *  plus the head-checkpoint result and total bytes. Verification is cached per
 *  (files + head) state so a status read does not re-hash an unchanged ledger;
 *  any append or head update invalidates it. */
export declare function securityLedgerSummary(root: string): SecurityLedgerSummary;
