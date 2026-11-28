/** Store-relative directory holding the ledger files (0700). */
export declare const SECURITY_LEDGER_DIR = "state/security";
export declare const SECURITY_LEDGER_VERSION = 1;
/** `prevHash` of the very first event in a store's ledger. */
export declare const SECURITY_LEDGER_GENESIS: string;
export declare const SECURITY_LEDGER_MAX_ACTION_CHARS = 120;
export declare const SECURITY_LEDGER_MAX_NS_CHARS = 200;
export declare const SECURITY_LEDGER_MAX_DETAIL_CHARS = 600;
/** Ledger files are `ledger-<yyyy-mm>.jsonl` (UTC event month). */
export declare const SECURITY_LEDGER_FILE_RE: RegExp;
/** A lock younger than this is a live writer; older is a crashed one. */
export declare const SECURITY_LEDGER_LOCK_STALE_MS = 15000;
/** Security actions mirrored into the ledger. Kept as data so docs/tests can
 *  assert the surface without importing every call site. `security.*` stays
 *  reserved for the ledger's own state (torn-tail repair, rotation/tamper
 *  incidents); unknown dotted actions are accepted so a future operator action
 *  needs no module change, but the shape is validated. */
export declare const SECURITY_EVENT_ACTIONS: readonly ["security.repaired", "restore.applied", "restore.applied_unsafe", "restore.refused", "restore.rollback", "restore.rollback_failed", "recovery.conflict_resolved", "purge.hard", "write.approval", "history.failed", "notes.revoked", "notes.revoke_rejected"];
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
    /** Number of monthly ledger files. */
    files: number;
    /** First verification problem, when the ledger could not be verified. */
    error?: string;
}
export interface SecurityLedgerVerification {
    ok: boolean;
    count: number;
    files: string[];
    last: SecurityEvent | null;
    errors: string[];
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
/**
 * Append ONE security event to the store's ledger.
 *
 * Fail-soft by contract: returns the persisted event, or `undefined` when the
 * ledger could not be written (read-only store, lock contention, symlinked
 * state tree). Never throws, never partially appends.
 */
export declare function recordSecurityEvent(root: string, input: RecordSecurityEventInput): SecurityEvent | undefined;
/** Ledger events, NEWEST first. Malformed lines are skipped (they are reported
 *  by {@link verifySecurityLedger}); a filter of "restore.*" selects a prefix. */
export declare function listSecurityEvents(root: string, options?: ListSecurityEventsOptions): SecurityEvent[];
/** Recompute the whole chain: per-event hash, prevHash link and contiguous
 *  sequence numbers. Returns every problem instead of stopping at the first, so
 *  an operator sees the full damage. */
export declare function verifySecurityLedger(root: string): SecurityLedgerVerification;
/** Cheap status projection for `api.integrationStatus`: count / last / chainOk.
 *  Verification is cached per (file name, size, mtime) state so a status read
 *  does not re-hash an unchanged ledger; any append invalidates it. */
export declare function securityLedgerSummary(root: string): SecurityLedgerSummary;
