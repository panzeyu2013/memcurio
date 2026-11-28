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
/** Options for {@link repairSecurityLedgerHead}. */
export interface RepairSecurityLedgerHeadOptions {
    /** Self-reported operator identity recorded in the repair event detail.
     *  Scrubbed/capped like every other detail; defaults to "operator" (the
     *  CLI's actor default). */
    actor?: string;
}
/** Result of {@link repairSecurityLedgerHead}. `before`/`after` are exactly the
 *  checkpoint comparison `verifySecurityLedger` reports, so an operator sees
 *  what the repair changed while the repair event keeps the claim itself. */
export interface SecurityLedgerHeadRepairResult {
    /** True when the chain verified and the head is consistent afterwards
     *  (already consistent, or rebuilt by this call). */
    ok: boolean;
    /** True when a `security.repaired` event was appended and the head rebuilt. */
    repaired: boolean;
    /** True when a torn (not newline-terminated) tail was truncated and anchored
     *  as `security.repaired` by this call before the head was rebuilt. Only the
     *  crash artifact is truncated: a complete but invalid line is never treated
     *  as a torn tail and is never truncated. */
    tornTailRepaired: boolean;
    /** The checkpoint reason that was repaired (null when nothing needed it). */
    reason: SecurityLedgerCheckpointReason | null;
    /** `verifySecurityLedger().checkpoint` BEFORE the repair. */
    before: SecurityLedgerCheckpoint;
    /** `verifySecurityLedger().checkpoint` AFTER the repair; null when nothing
     *  was written (head already consistent, or the repair was refused). */
    after: SecurityLedgerCheckpoint | null;
    /** The appended `security.repaired` event, when one was written. */
    event: SecurityEvent | null;
    /** Operator identity recorded in the event detail ("operator" by default). */
    actor: string;
    /** Why the repair was refused/failed (broken chain, fenced state tree, lock
     *  contention, head write failure). */
    error?: string;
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
/**
 * Explicitly rebuild `state/security-head.json` from the ledger files — the
 * operator recovery path for the head states `security verify` reports but never
 * fixes on its own (`head-missing`, `head-invalid`, `count|hash|seq-mismatch`;
 * an explicit repair also re-baselines a recoverable `head-behind` window).
 *
 * Runs under the SAME append lock as `recordSecurityEvent`, so a rebuild cannot
 * interleave with (or be clobbered by) a concurrent append. The COMPLETE lines
 * are chain-checked first: a ledger whose complete lines are broken (edited,
 * deleted, duplicated or unparseable events — potential tampering) is refused
 * WITHOUT writing anything, because rebuilding the head of a broken ledger would
 * launder that damage into a healthy checkpoint.
 *
 * A torn tail (a last line without its trailing "\n") is the one crash artifact
 * this path may truncate: like the append path, it is truncated back to the last
 * newline under the same lock and anchored as `security.repaired` (file name and
 * dropped bytes), and only then is the head read/rebuilt. A complete but invalid
 * line is never a torn tail, so it is never truncated or rewritten.
 *
 * On success the rebuild is anchored in the chain itself: the repair events are
 * appended and the new head points at the last one, so `verifySecurityLedger` is
 * fully healthy again AND what disagreed stays visible. A real head mismatch
 * (`head-missing`/`head-invalid`/`count|hash|seq-mismatch`/`head-behind`) is
 * recorded first as a `security.repaired` event (`ns=state/security-head.json`,
 * detail = reason + previous/expected/actual seq+count+hash + actor); a
 * consistent head is simply advanced to the torn-tail evidence. An empty ledger
 * is re-baselined from the zero head (seq 0 / genesis), exactly like the state
 * before the first append.
 *
 * Idempotent: a consistent head with no torn tail is a no-op (`ok:true`,
 * `repaired:false`), so running the CLI twice is safe. Failures are returned,
 * never thrown (the operator sees `ok:false` + `error` and the CLI exits 1).
 */
export declare function repairSecurityLedgerHead(root: string, options?: RepairSecurityLedgerHeadOptions): SecurityLedgerHeadRepairResult;
/** Ledger events, NEWEST first. Malformed lines are skipped (they are reported
 *  by {@link verifySecurityLedger}); a filter of "restore.*" selects a prefix. */
export declare function listSecurityEvents(root: string, options?: ListSecurityEventsOptions): SecurityEvent[];
/** Human-readable reason the ledger may not be fully READ, or null when every
 *  monthly file is readable. Unparseable lines are tamper evidence that readers
 *  may skip and are NOT a read error; an unreadable directory or monthly file is,
 *  because `listSecurityEvents` would otherwise return an empty/partial list
 *  indistinguishable from a never-written ledger (operator CLI guard, R5 P2-2). */
export declare function securityLedgerReadError(root: string): string | null;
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
