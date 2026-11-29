/**
 * Write-path classification of audit actions.
 *
 * Shared by the host bridge (which only projects write-path audit rows into
 * browser receipts) and the snapshot service (which flags receipt rows), so
 * the two host consumers can never drift apart.
 *
 * The browser bundle keeps its own copy in `client/ui/model.ts`: the built
 * client may require nothing but react, so it cannot import this module.
 * `tests/write-path.test.ts` pins both copies to the same behavior.
 *
 * @module
 */
/** Write-path action prefixes: only these mutate durable memory. Actions
 *  outside them (adapter.*, integration.*, warn.*) are lifecycle noise. */
export const WRITE_PATH_PREFIXES = ["extract.", "adhoc.", "consolidate.", "prune.", "purge."];
/** Exact write-path actions outside the prefix families (review R2-P7). These
 *  mutate durable memory too, but their families also carry notices, so a
 *  blanket "restore."/"recovery." prefix would raise a write toast for an
 *  inspection or a failed recovery:
 *  - restore.applied / restore.rollback rewrite MEMORY.md|memory_summary.md;
 *  - restore.applied_unsafe is the same write with the operator's
 *    injection-pattern override (round-3 G5): still a durable memory write;
 *  - recovery.conflict_resolved converges a parked half-applied generation.
 *  Everything else under restore./recovery. is listed in
 *  {@link NON_WRITE_OTHER_ACTIONS}. */
export const WRITE_PATH_ACTIONS = new Set([
    "restore.applied",
    "restore.applied_unsafe",
    "restore.rollback",
    "recovery.conflict_resolved",
]);
/** extract.* rows that are bookkeeping/notices, never durable writes: an
 *  unread badge and a "memory updated" toast for a queue hop or a policy
 *  repair would be a false write notification. */
export const NON_WRITE_EXTRACT_ACTIONS = new Set([
    "extract.noop",
    "extract.stale",
    "extract.repaired",
    "extract.requeued",
    "extract.queued",
    "extract.queue_complete",
    "extract.queue_retry",
    "extract.queue_dead",
    "extract.queue_blocked",
    "extract.queue_unblocked",
    "extract.queue_released",
]);
/** Non-extract audit actions that are bookkeeping/notices, never durable
 *  writes: an aborted Phase-2 run did not touch memory and must not raise a
 *  "memory updated" notification (review P2-3). */
export const NON_WRITE_OTHER_ACTIONS = new Set([
    "consolidate.auto_aborted",
    "consolidate.auto_unavailable",
    "consolidate.auto_contended",
    "consolidate.auto_exhausted",
    "consolidate.auto_reprobe",
    "consolidate.auto_capacity_blocked",
    "consolidate.capacity_over_hard",
    // A citation the provider referenced is dropped instead of failing the whole
    // round (R2-7); the audit row is a repair notice, not the memory write.
    "consolidate.citation_dropped",
    // Over-hard handbook repair hint (R2-P2): a notice that the operator must
    // shrink MEMORY.md, not a memory write (`capacity_repaired` is its success
    // counterpart, still a notice).
    "consolidate.capacity_repair",
    "consolidate.capacity_repaired",
    "consolidate.capacity_soft",
    "consolidate.oversized",
    "prune.failed",
    // Restore/recovery rows that are inspection, refusal, or bookkeeping (see
    // WRITE_PATH_ACTIONS for the two restore writes and the convergence row).
    "restore.dry_run",
    "restore.refused",
    "restore.rollback_failed",
    "recovery.conflict",
    "recovery.pending",
    "recovery.degraded",
    "recovery.generations",
    "recovery.skipped",
    "recovery.error",
]);
/** True when one audit action label names a durable memory write. */
export function isWritePathAction(action) {
    if (WRITE_PATH_ACTIONS.has(action)) {
        return true;
    }
    if (NON_WRITE_EXTRACT_ACTIONS.has(action) || NON_WRITE_OTHER_ACTIONS.has(action)) {
        return false;
    }
    return WRITE_PATH_PREFIXES.some((prefix) => action.startsWith(prefix));
}
