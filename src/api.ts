/** Stable host-integration surface. Harness packages should import only here. */

import {
  addAdHocNote,
  adHocNotesUsage,
  listNotesExtended,
  revokeNote as revokeNoteCore,
  type AdHocNote,
  type AdHocNotesUsage,
  type AddAdHocNoteOptions,
  type NoteRevokeResult,
  type RevokeNoteOptions,
} from "./core/adhoc.js";
import { withWorkspaceWriteLease } from "./core/consolidate.js";
import { Index } from "./core/db.js";
import {
  hasPendingRecovery,
  inspectConflictBundles,
  isRecoveryPending,
  readRecoveryPending,
  resolveConflictBundle,
} from "./core/generation.js";
import type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult, RecoveryPendingState } from "./core/generation.js";
import {
  listSecurityEvents,
  recordSecurityEvent,
  securityLedgerSummary,
  verifySecurityLedger,
} from "./core/security-ledger.js";
import type { SecurityEvent, SecurityLedgerSummary, SecurityLedgerVerification } from "./core/security-ledger.js";
import { publishActivitySafely } from "./core/store-meta.js";
import { appendLifecycleAudit, planStoreGc, readLifecycleAudit, restoreStore } from "./core/store-gc.js";
import type { StoreGcPolicy } from "./core/store-gc.js";
import { renderMemoryContext, renderReadPathInstructions } from "./core/inject.js";
import { ensureLayout, indexDb } from "./core/paths.js";
import { listMemory, readMemory } from "./core/read.js";
import { redactSecrets } from "./core/sanitize.js";
import { registerMemoryUsage, resolveCitationUsage, searchMemory, usageRefsOfPlan } from "./core/search.js";
import {
  isPendingNote,
  probeStoreAccess,
  status as memoryServiceStatus,
} from "./services/memory.js";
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
export {
  GenerationConflictError,
  hasPendingRecovery,
  inspectConflictBundles,
  inspectGenerationManifests,
  isRecoveryPending,
  readRecoveryPending,
  RecoveryPendingError,
  recoverPendingGenerations,
  // R1R-2/R2-2: the convergence primitive an operator (or the CLI) runs.
  resolveConflictBundle,
  unresolvedConflictBundles,
} from "./core/generation.js";
export type {
  ConflictBundleInfo,
  ConflictResolution,
  ConflictResolveResult,
  GenerationManifestInfo,
  GenerationRecoveryFailure,
  GenerationRecoveryOptions,
  GenerationRecoveryResult,
  RecoveryPendingState,
} from "./core/generation.js";
export { recoverWorkspaceState } from "./core/consolidate.js";
export type { WorkspaceRecoveryOutcome } from "./core/consolidate.js";
// A8 restore surface. Restore reuses the generation-recovery helpers above
// (pending-generation refusal) and withWorkspaceWriteLease; keep those
// signatures stable. `executeRestore` is fail-closed when the restored bytes
// match an injection pattern: the write is refused unless the caller sets
// `RestoreExecuteOptions.allowUnsafe`, which then records `restore.applied_unsafe`
// instead of `restore.applied` (R3-G5). A plan only warns about injection
// hits; the CLI exposes the opt-in as `--allow-unsafe`.
export {
  executeRestore,
  HISTORY_RING_LIMIT,
  listRestoreHistory,
  planRestore,
  recordHistoryEntry,
  RESTORE_RELS,
  RestoreError,
} from "./core/restore.js";
export type {
  RestoreExecuteOptions,
  RestoreHistoryEntry,
  RestorePlan,
  RestoreProvenance,
  RestoreRel,
  RestoreResult,
} from "./core/restore.js";
export { MemcurioAdapter } from "./engine.js";
export type { AdapterOptions } from "./engine.js";
export type { HarnessToolPreset } from "./engine.js";
export type {
  AgentFinish,
  AgentToolReply,
  AgentTurnMessage,
  LlmChannel,
  ToolCallRequest,
  ToolSpec,
} from "./core/channel.js";

async function withIndex<T>(root: string, run: (index: Index) => Promise<T> | T): Promise<T> {
  ensureLayout(root);
  const index = await Index.create(indexDb(root));
  try {
    return await run(index);
  } finally {
    index.close();
  }
}

export async function integrationSearch(
  root: string,
  query: string,
  topK = 10,
  options: { trackUsage?: boolean; isPaused?: () => boolean; backend?: "lexical" | "fts5" } = {},
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async (index) => {
    const result = await searchMemory(root, query, topK, options);
    if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
    const safeQuery = redactSecrets(query).text;
    index.audit("integration.search", "-", `${safeQuery} -> ${result.hits.length} hits`);
    return {
      hits: result.hits.map((hit) => ({
        ...hit,
        content: hit.content.length > 500 ? `${hit.content.slice(0, 500)}…` : hit.content,
      })),
      blocked: result.blocked,
      // A per-call scan-budget cutoff is surfaced, not swallowed: the model can
      // narrow the query instead of trusting a silently partial answer.
      ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
      // R2-P3: an empty answer from a store that is still recovering must be
      // distinguishable from "no memory matches".
      ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
    };
  });
}

export async function integrationList(
  root: string,
  options: { path?: string; maxResults?: number; cursor?: string; isPaused?: () => boolean } = {},
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async (index) => {
    const result = await listMemory(root, options);
    if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
    index.audit("integration.list", "-", `${options.path ?? "(root)"} -> ${result.entries.length} entries`);
    return result;
  });
}

export async function integrationRead(
  root: string,
  options: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
    trackUsage?: boolean;
    isPaused?: () => boolean;
  },
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async (index) => {
    const result = await readMemory(root, options);
    if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
    index.audit("integration.read", "-", `${result.path} @${result.startLineNumber}`);
    return result;
  });
}

export async function integrationRemember(
  root: string,
  content: string,
  kind: AdHocNote["kind"] = "remember",
  options: AddAdHocNoteOptions = {},
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async () => addAdHocNote(root, content, kind, options));
}

// B7 note provenance/revoke surface. Revocation is a tombstone (the note row and
// its file are kept, only revoked_at is set) and is allowed for never-applied
// notes only: an applied note is already part of derived memory and must be
// removed through the forget/purge path, which the result's suggestedActions
// points at. Both functions are re-exported here so hosts never import core/.
export { listNotesExtended };
export type {
  AdHocNoteExtended,
  NoteRevokeReason,
  NoteRevokeResult,
  RevokeNoteOptions,
} from "./core/adhoc.js";

/** Host-facing note revocation (B7) with security-ledger evidence.
 *
 * Thin wrapper over the core tombstone writer: the core already audits
 * `notes.revoked` / `notes.revoke_rejected` in the bounded audit table, this
 * wrapper mirrors the decision into the hash-chained ledger (G4) so the record
 * of a revocation — or of a refused attempt to un-merge applied memory — is not
 * erasable by read-traffic audit pruning. An applied note is never revoked:
 * the result points the operator at the forget/purge path instead. */
export async function revokeNote(
  root: string,
  id: string,
  options: RevokeNoteOptions & { actor?: string } = {},
): Promise<NoteRevokeResult> {
  const result = await revokeNoteCore(root, id, { reason: options.reason, isPaused: options.isPaused });
  const actor = typeof options.actor === "string" && options.actor.trim() !== "" ? options.actor.trim() : "operator";
  const evidence = `reason=${options.reason ?? "-"}; actor=${actor}`;
  if (result.revoked) {
    recordSecurityEvent(root, {
      action: "notes.revoked",
      ns: result.filename ?? result.id,
      detail: `id=${result.id}; ${evidence}`,
    });
  } else if (result.reason === "applied") {
    // Un-merging committed memory through a note tombstone is not a legal
    // operation; a refused attempt is security-relevant evidence.
    recordSecurityEvent(root, {
      action: "notes.revoke_rejected",
      ns: result.filename ?? result.id,
      detail: `id=${result.id}; code=applied; ${evidence}`,
    });
  }
  return result;
}

/** Alias with the integration-prefix naming used by the other host surfaces. */
export const integrationRevokeNote = revokeNote;

// Security ledger (G4): append-only, hash-chained evidence for restore/purge/
// recovery/approval decisions. Exported on the stable host surface so an
// operator tool never has to import core/.
export { listSecurityEvents, recordSecurityEvent, securityLedgerSummary, verifySecurityLedger };
export type { SecurityEvent, SecurityLedgerSummary, SecurityLedgerVerification };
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
  stage1: { pending: number; selected: number; deleted: number };
  notes: { total: number; pending: number; deferred: number };
  notesQuota: AdHocNotesUsage;
  extraction: { pending: number; processing: number; blocked: number; dead: number };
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
    pending: RecoveryPendingState | { stage: "unknown" } | null;
    degraded: boolean;
    generation: { id?: string; seq: number };
    conflicts: ConflictBundleInfo[];
  };
  capacity?: CapacityStatus;
  auditCount: number;
  /** R2-P5: read/write access of the store this status was measured from. */
  store: StoreAccess;
  /** G4: hash-chained security ledger summary (count / last / chainOk). */
  securityLedger: SecurityLedgerSummary;
}

/** Degraded answer: the SQLite half reports zeroes, the filesystem-measured
 *  half (notes quota, capacity) and the ledger summary stay real. */
function emptyIntegrationStatus(
  root: string,
  store: StoreAccess,
  notesQuota: AdHocNotesUsage,
  securityLedger: SecurityLedgerSummary,
  capacity: CapacityStatus | undefined,
): IntegrationStatusResult {
  return {
    root,
    stage1: { pending: 0, selected: 0, deleted: 0 },
    notes: { total: 0, pending: 0, deferred: 0 },
    notesQuota,
    extraction: { pending: 0, processing: 0, blocked: 0, dead: 0 },
    consolidation: {
      last: null,
      failed: null,
      attempts: 0,
      retryAt: null,
      lastErrorKind: null,
      paused: false,
      blocked: false,
      deferredNotes: 0,
    },
    // The recovery state lives on the filesystem, so it stays measurable even
    // when the database cannot be opened; a read face of this store is degraded
    // for that reason too, never "not degraded because the DB failed".
    recovery: {
      pending: isRecoveryPending(root) ? (readRecoveryPending(root) ?? { stage: "unknown" as const }) : null,
      degraded: isRecoveryPending(root) || hasPendingRecovery(root),
      generation: { seq: 0 },
      conflicts: inspectConflictBundles(root),
    },
    ...(capacity === undefined ? {} : { capacity }),
    auditCount: 0,
    store,
    securityLedger,
  };
}

export async function integrationStatus(root: string): Promise<IntegrationStatusResult> {
  // A12/A13 + R2-3: capacity and the deferred note count must be visible on
  // the model-facing status tool, not only inside the workbench service the
  // API never called. Read them from the SAME service the workbench uses so
  // the two hosts cannot disagree; a store whose handbook cannot be measured
  // (no workspace yet) degrades to the counts-only shape instead of failing
  // the tool.
  const serviceFace = await memoryServiceStatus(root).catch(() => undefined);
  const deferredNotes = serviceFace?.notes.deferred ?? 0;
  const notesQuota = serviceFace?.notesQuota ?? adHocNotesUsage(root);
  const securityLedger = securityLedgerSummary(root);
  const store = serviceFace?.store ?? probeStoreAccess(root);
  // R2-P5: an unwritable/structurally broken store used to throw out of every
  // read surface (the model's memory_status call included). Answer with an
  // explicit marker instead; reads are read-only augmentation, not a reason to
  // fail the step.
  if (!store.readable || store.degraded) {
    return emptyIntegrationStatus(root, store, notesQuota, securityLedger, serviceFace?.capacity);
  }
  try {
    return await withIndex(root, (index) => {
      const stage1 = index.stageList();
      const notes = index.noteList();
      const jobs = index.extractionList();
      const lastErrorKind = index.metaGet("consolidation_auto_kind") ?? null;
      // A parked capacity/recovery attempt means automatic consolidation cannot
      // converge; surface it next to the deferred counter (R1T-4/R2-3).
      const blocked = serviceFace?.consolidation.blocked ?? (lastErrorKind === "capacity" || lastErrorKind === "recovery");
      return {
        root,
        stage1: {
          pending: stage1.filter((row) => row.status === "pending").length,
          selected: stage1.filter((row) => row.status === "selected").length,
          deleted: stage1.filter((row) => row.status === "deleted").length,
        },
        // A revoked note is never mergeable, so it is neither pending nor part
        // of what the model sees as outstanding work (B7). One predicate is
        // shared with the workbench service so the two counts cannot drift.
        notes: {
          total: notes.length,
          pending: notes.filter(isPendingNote).length,
          deferred: deferredNotes,
        },
        // R3-S2: the notes-directory hard quota is part of the model-facing
        // status too, not only of the write path's refusal: a store close to
        // the cap must be visible before a remember fails (core audits
        // "adhoc.quota").
        notesQuota,
        extraction: {
          pending: jobs.filter((job) => job.status === "pending").length,
          processing: jobs.filter((job) => job.status === "processing").length,
          blocked: jobs.filter((job) => job.status === "blocked").length,
          dead: jobs.filter((job) => job.status === "dead").length,
        },
        consolidation: {
          last: index.metaGet("consolidation_auto_last") ?? null,
          failed: index.metaGet("consolidation_auto_failed") ?? null,
          attempts: (() => {
            const parsed = Number.parseInt(index.metaGet("consolidation_auto_attempts") ?? "0", 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
          })(),
          retryAt: index.metaGet("consolidation_auto_retry_at") ?? null,
          lastErrorKind,
          paused: index.metaGet("consolidation_auto_exhausted") === "1",
          blocked,
          deferredNotes,
          // R2-P2: when the automatic trigger is parked on an over-hard
          // handbook the service exposes the one-line repair hint the operator
          // (or model) needs; forward it without inventing a second source of
          // truth.
          ...(serviceFace?.consolidation.repairHint === undefined
            ? {}
            : { repairHint: serviceFace.consolidation.repairHint }),
        },
        // Crash-recovery surface: while recovery is pending every read path is
        // degraded, and each parked conflict bundle blocks further generation
        // commits until an operator resolves it (review P1-1/P1-3).
        recovery: {
          pending: isRecoveryPending(root) ? (readRecoveryPending(root) ?? { stage: "unknown" as const }) : null,
          // R4C-3: the read faces degrade on the MARKER (fast path, no SQLite
          // open), but a crash can leave a manifest/invalid manifest/blocking
          // conflict bundle with no marker (or the marker can be cleared while a
          // bundle remains). The status must OR both predicates, otherwise it
          // reports "not degraded" for a store whose reads already returned
          // degraded:true empty answers — three different answers for one store.
          degraded: isRecoveryPending(root) || hasPendingRecovery(root),
          generation: index.consolidationGeneration(),
          conflicts: inspectConflictBundles(root),
        },
        // MB numbers, not just a boolean: "over the soft cap" is a warning,
        // "over the hard cap" is why a remember was deferred. Present only when
        // the handbook could be measured.
        ...(serviceFace === undefined ? {} : { capacity: serviceFace.capacity }),
        auditCount: index.auditCount(),
        store,
        securityLedger,
      };
    });
  } catch (err) {
    // A store whose database cannot be opened (read-only root, corrupt/locked
    // file, index.sqlite replaced by a directory) still gets a shaped answer.
    return emptyIntegrationStatus(
      root,
      { ...store, degraded: true, reason: `store database is unavailable: ${String(err)}` },
      notesQuota,
      securityLedgerSummary(root),
      serviceFace?.capacity,
    );
  }
}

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
export async function integrationResolveConflict(
  root: string,
  id: string,
  resolution: ConflictResolution,
  options: { actor?: string; bundlePath?: string } = {},
): Promise<ConflictResolveResult> {
  if (resolution !== "rollback-to-before" && resolution !== "accept-current") {
    throw new Error(
      `invalid conflict resolution: ${JSON.stringify(resolution)} (expected rollback-to-before or accept-current)`,
    );
  }
  return withWorkspaceWriteLease(root, () => resolveConflictBundle(root, id, resolution, options));
}

/** Revive dead-lettered extraction jobs (operator action). The durable queue
 *  has no automatic revival on purpose: a job that exhausted its retry budget
 *  must be an explicit operator decision (codex has no revive surface either;
 *  its `clear-memories` resets the whole store). */
export async function integrationRequeueDeadExtractions(root: string, jobId?: string): Promise<number> {
  return withIndex(root, (index) => {
    const revived = index.extractionRequeueDead(jobId);
    if (revived > 0) {
      // The sweep decides by token, not by queue depth: a revive that does not
      // publish one would leave the store "clean" with pending work.
      publishActivitySafely(root);
      index.audit("extract.requeued", "-", `operator requeued ${String(revived)} dead extraction job(s)`);
    }
    return revived;
  });
}

export async function integrationContext(root: string, budgetTokens?: number) {
  // Codex parity: the guide rides WITH the summary, so an empty store answers
  // memory_context with no instructions either (same rule as the system-prompt
  // section and the static-injection preview).
  const summary = renderMemoryContext(root, budgetTokens);
  return withIndex(root, () => ({
    summary,
    instructions: summary === "" ? "" : renderReadPathInstructions(),
  }));
}

/** Native citation telemetry: register the structured refs a `memory_cite`
 *  tool call carries (memory-file locators and/or bare rollout ids) and audit
 *  the outcome. Returns the rollout keys actually counted (unknown refs are
 *  dropped by registerMemoryUsage). `MEMORY.md:l-l` / `MEMORY.md` entries are
 *  expanded to the Task Group blocks they cover here as well, so a caller
 *  outside the plugin's own memory_cite handler (a host integration, a future
 *  tool) counts the block provenance instead of a key registerMemoryUsage
 *  would drop as a bare workspace path. The 8-block per-call cap still bounds
 *  one broad citation. */
export async function integrationCite(
  root: string,
  refs: readonly string[],
  options: { isPaused?: () => boolean } = {},
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async (index) => {
    // R2-P3: a citation resolved against a half-applied handbook would count
    // provenance that the recovery is about to roll back. Refuse to count and
    // report the degradation instead of silently inflating usage.
    if (isRecoveryPending(root)) {
      index.audit("integration.cite", "-", `${refs.length} ref(s) skipped (recovery pending)`);
      return { counted: [] as string[], degraded: true as const };
    }
    const plan = resolveCitationUsage(root, refs);
    const counted = await registerMemoryUsage(root, usageRefsOfPlan(plan), { isPaused: options.isPaused });
    if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
    index.audit("integration.cite", "-", `${refs.length} ref(s) -> ${counted.length} counted`);
    return { counted };
  });
}

/** Read-only reclamation inventory. The caller supplies the policy because the
 *  base root, DSH home and retention all come from the embedding profile. */
export function integrationStoreGcPlan(
  baseRoot: string,
  policy: StoreGcPolicy,
  now: number,
  protectedRoots: ReadonlySet<string>,
) {
  // dryRun: a preview must not write lifecycle bookkeeping (the missing
  // confirmation marker), and protectedRoots is required so a live session's
  // store is never advertised as reclaimable.
  return planStoreGc(baseRoot, policy, { now, protectedRoots, dryRun: true });
}

/** Read the lifecycle audit (last N entries). */
export function integrationLifecycleAudit(
  baseRoot: string,
  limit = 50,
): Array<Record<string, unknown>> {
  return readLifecycleAudit(baseRoot, limit);
}

/** Restore one quarantined store. Refuses to overwrite a live store at the
 *  same path and audits the outcome. */
export function integrationStoreGcRestore(baseRoot: string, key: string, now = Date.now()) {
  const result = restoreStore(baseRoot, key, now);
  appendLifecycleAudit(baseRoot, {
    at: new Date(now).toISOString(),
    action: "store.restore",
    key,
    outcome: "conflict" in result ? "conflict" : "restored",
  });
  return result;
}
