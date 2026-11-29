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
  auditRecoveryDegrade,
  inspectConflictBundles,
  isRecoveryPending,
  readRecoveryPending,
  resolveConflictBundle,
} from "./core/generation.js";
import type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult, RecoveryPendingState } from "./core/generation.js";
import {
  listSecurityEvents,
  recordSecurityEvent,
  securityLedgerHead,
  securityLedgerSummary,
  verifySecurityLedger,
} from "./core/security-ledger.js";
import type {
  SecurityEvent,
  SecurityHeadCheckpoint,
  SecurityLedgerCheckpoint,
  SecurityLedgerSummary,
  SecurityLedgerVerification,
} from "./core/security-ledger.js";
import { publishActivitySafely } from "./core/store-meta.js";
import { appendLifecycleAudit, planStoreGc, readLifecycleAudit, restoreStore } from "./core/store-gc.js";
import type { StoreGcPolicy } from "./core/store-gc.js";
import { isReadFaceRecoveryPending, renderMemoryContext, renderReadPathInstructions } from "./core/inject.js";
import { ensureLayout, indexDb } from "./core/paths.js";
import { listMemory, readMemory } from "./core/read.js";
import type { MemoryListResult, MemoryReadResult } from "./core/read.js";
import { redactSecrets } from "./core/sanitize.js";
import { registerMemoryUsage, resolveCitationUsage, searchMemory, usageRefsOfPlan } from "./core/search.js";
import type { MemoryHit } from "./core/search.js";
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

/** SQLite primary result codes → canonical name. bun:sqlite names the code in
 *  `code` ("SQLITE_NOTADB"), node:sqlite only exposes the numeric `errcode`, so
 *  both are normalized to one name: a degraded reason must read the same on
 *  every supported runtime. */
const SQLITE_RESULT_NAMES: Record<number, string> = {
  1: "SQLITE_ERROR", 2: "SQLITE_INTERNAL", 3: "SQLITE_PERM", 4: "SQLITE_ABORT",
  5: "SQLITE_BUSY", 6: "SQLITE_LOCKED", 7: "SQLITE_NOMEM", 8: "SQLITE_READONLY",
  9: "SQLITE_INTERRUPT", 10: "SQLITE_IOERR", 11: "SQLITE_CORRUPT", 12: "SQLITE_NOTFOUND",
  13: "SQLITE_FULL", 14: "SQLITE_CANTOPEN", 15: "SQLITE_PROTOCOL", 16: "SQLITE_EMPTY",
  17: "SQLITE_SCHEMA", 18: "SQLITE_TOOBIG", 19: "SQLITE_CONSTRAINT", 20: "SQLITE_MISMATCH",
  21: "SQLITE_MISUSE", 22: "SQLITE_NOLFS", 23: "SQLITE_AUTH", 24: "SQLITE_FORMAT",
  25: "SQLITE_RANGE", 26: "SQLITE_NOTADB", 27: "SQLITE_NOTICE", 28: "SQLITE_WARNING",
};

/** A degraded-store reason reaches the model and the workbench, so it must
 *  never carry an absolute path or a raw driver message (fs errors embed the
 *  path, SQLite messages never say which file failed): keep only the error
 *  class and, for a driver fault, the SQLite result code. */
function storeFailureCategory(error: unknown): string {
  const candidate = error as { name?: unknown; code?: unknown; errcode?: unknown; errno?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  if (/^SQLITE_[A-Z0-9_]{1,40}$/.test(code)) {
    return code;
  }
  if (/^E[A-Z0-9]{1,20}$/.test(code)) {
    return code;
  }
  const numeric = typeof candidate?.errcode === "number" ? candidate.errcode : typeof candidate?.errno === "number" ? candidate.errno : undefined;
  if ((candidate?.name === "SQLiteError" || code === "ERR_SQLITE_ERROR") && numeric !== undefined) {
    const primary = SQLITE_RESULT_NAMES[numeric & 0xff];
    if (primary !== undefined) {
      return primary;
    }
  }
  const name = typeof candidate?.name === "string" ? candidate.name : "";
  if (name !== "Error" && /^[A-Za-z][A-Za-z0-9_]{1,40}$/.test(name)) {
    return name;
  }
  return "unclassified store error";
}

/** Structural query-time faults a memory file can hit AFTER the store opened:
 *  a directory where a memory file is expected (EISDIR), an unreadable/looping
 *  workspace path, a vanished mount. The store opened, so these are store
 *  faults, not caller errors: the read faces answer a degraded placeholder
 *  instead of failing the model tool call (R5 P2-4). Invalid path syntax, a
 *  missing file, a bad cursor/line offset and the pause gate stay caller errors
 *  and still throw — the guard must not widen those semantics. */
const STRUCTURAL_READ_CODES: ReadonlySet<string> = new Set([
  "EISDIR", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "EIO", "EMFILE", "ENFILE",
]);

/** The memory documents the store itself owns. A directory where one of these
 *  is expected is a STORE fault (the store's own file was replaced); every other
 *  path was supplied by the caller, so a directory there keeps its descriptive
 *  error (C7 P2-5). */
const MANAGED_MEMORY_DOCS: ReadonlySet<string> = new Set(["MEMORY.md", "memory_summary.md"]);

/** Classify a query-time read failure as a structural store fault, or
 *  undefined when the caller must still see it as an error. The returned
 *  value is a sanitized category only: no path, no raw fs/driver message.
 *  `callerPath` is the workspace-relative path the caller passed (undefined
 *  when the face reads a managed document internally): the not-a-file
 *  normalization is bounded to managed documents, so a caller pointing at a
 *  real directory keeps the "memory path is not a file" caller error instead of
 *  being relabeled "store memory file is unavailable" (C7 P2-5). */
function structuralFailureCategory(error: unknown, callerPath?: string): string | undefined {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  // Both branches are bounded by the SAME rule: only the store's managed
  // documents (or an internal read with no caller path) may be relabeled a
  // store fault. An errno raised on a caller-named path is the caller's error
  // (P2-2: `MEMORY.md/nested` reported "store memory file is unavailable:
  // ENOTDIR" instead of the path error it is).
  const mayDegrade = callerPath === undefined || MANAGED_MEMORY_DOCS.has(callerPath);
  if (mayDegrade && STRUCTURAL_READ_CODES.has(code)) {
    return code;
  }
  // core/read.ts + core/lenient.ts refuse a non-file path with a plain Error
  // (lstat already succeeded, so there is no errno to forward). Normalize it to
  // the class the OS reports for a directory read so one fault has one reason.
  if (
    mayDegrade
    && typeof candidate?.message === "string"
    && candidate.message.includes("memory path is not a file")
  ) {
    return "EISDIR";
  }
  return undefined;
}

type OpenedIndex = { ok: true; index: Index } | { ok: false; error: unknown; reason: string };

/** Open one store index. A failed open is RETURNED, not thrown: the read faces
 *  answer it with an explicit degraded result (a broken shadow index must not
 *  fail a model tool call), while the write faces rethrow it through
 *  {@link withIndex}. */
async function openIndex(root: string): Promise<OpenedIndex> {
  try {
    ensureLayout(root);
  } catch (error) {
    return { ok: false, error, reason: `store layout is unavailable: ${storeFailureCategory(error)}` };
  }
  try {
    return { ok: true, index: await Index.create(indexDb(root)) };
  } catch (error) {
    return { ok: false, error, reason: `store database is unavailable: ${storeFailureCategory(error)}` };
  }
}

async function withIndex<T>(root: string, run: (index: Index) => Promise<T> | T): Promise<T> {
  const opened = await openIndex(root);
  if (!opened.ok) {
    throw opened.error;
  }
  try {
    return await run(opened.index);
  } finally {
    opened.index.close();
  }
}

/** Serve one READ face. A store that cannot be opened answers `degrade(reason)`
 *  instead of an SQLiteError: memory is read-only augmentation, so the model
 *  tools report the degradation and keep the step alive (R5). */
async function withReadIndex<T>(root: string, run: (index: Index) => Promise<T> | T, degrade: (reason: string) => T): Promise<T> {
  const opened = await openIndex(root);
  if (!opened.ok) {
    return degrade(opened.reason);
  }
  try {
    return await run(opened.index);
  } finally {
    opened.index.close();
  }
}

/** Serve one READ face whose QUERY can also fail structurally (a memory file
 *  replaced by a directory, an unreadable workspace path): the store-open
 *  layer and the query layer answer the same degraded placeholder, so a
 *  structurally broken memory file never turns a model tool call into an
 *  error (R5 P2-4). Only {@link structuralFailureCategory} faults are
 *  swallowed; every caller error and the pause parameter are rethrown so
 *  their semantics do not change. */
async function withReadFace<T>(
  root: string,
  run: (index: Index) => Promise<T> | T,
  degrade: (reason: string) => T,
  options: { callerPath?: string } = {},
): Promise<T> {
  try {
    return await withReadIndex(root, run, degrade);
  } catch (error) {
    const category = structuralFailureCategory(error, options.callerPath);
    if (category === undefined) {
      throw error;
    }
    return degrade(`store memory file is unavailable: ${category}`);
  }
}

/** Audit a read face best-effort: the row is evidence, not the answer, so a
 *  store that refuses the write (read-only, full, racing close) must not turn a
 *  successful read into a failed tool call. */
function auditReadFace(index: Index, action: string, object: string, detail: string): void {
  try {
    index.audit(action, object, detail);
  } catch {
    void 0;
  }
}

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
export interface IntegrationListResult extends MemoryListResult, DegradedReadFace {}

/** Answer of {@link integrationRead}: the healthy read shape plus the
 *  degraded marker/reason. */
export interface IntegrationReadResult extends MemoryReadResult, DegradedReadFace {}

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

/** The ONE reason a read face reports while crash recovery is pending. Fixed
 *  wording (the status/snapshot faces say "recovering", never a path) so a
 *  host can match it without parsing a placeholder. */
const RECOVERY_PENDING_REASON = "recovery is pending";

/** Degraded answer of {@link integrationRead}: same shape, withheld content,
 *  sanitized reason. The placeholder is never memory content and `blocked`
 *  also keeps it out of usage telemetry (R1P-4). */
function degradedReadAnswer(path: string, lineOffset: number | undefined, reason: string): IntegrationReadResult {
  return {
    path,
    startLineNumber: Math.max(1, lineOffset ?? 1),
    content: "(memory store unavailable)",
    truncated: true,
    blocked: true,
    degraded: true,
    reason,
  };
}

export async function integrationSearch(
  root: string,
  query: string,
  topK = 10,
  options: { trackUsage?: boolean; isPaused?: () => boolean; backend?: "lexical" | "fts5" } = {},
): Promise<IntegrationSearchResult> {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withReadIndex(
    root,
    async (index) => {
      const result = await searchMemory(root, query, topK, options);
      if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
      const safeQuery = redactSecrets(query).text;
      auditReadFace(index, "integration.search", "-", `${safeQuery} -> ${result.hits.length} hits`);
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
    },
    // R5: an unopenable store is a DEGRADED answer. The reason is a sanitized
    // error class (never a path) so the model can tell "broken store" apart
    // from "no memory matches".
    (reason): IntegrationSearchResult => ({ hits: [], blocked: 0, degraded: true, reason }),
  );
}

export async function integrationList(
  root: string,
  options: { path?: string; maxResults?: number; cursor?: string; isPaused?: () => boolean } = {},
): Promise<IntegrationListResult> {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withReadIndex(
    root,
    async (index) => {
      const result = await listMemory(root, options);
      if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
      auditReadFace(index, "integration.list", "-", `${options.path ?? "(root)"} -> ${result.entries.length} entries`);
      return result;
    },
    // R5: keep the listing shape on a broken store: one empty page plus the
    // degraded marker/reason, never a thrown SQLiteError out of a model tool.
    (reason): IntegrationListResult => ({ path: options.path ?? "", entries: [], truncated: false, degraded: true, reason }),
  );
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
): Promise<IntegrationReadResult> {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withReadFace(
    root,
    async (index) => {
      const result = await readMemory(root, options);
      if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
      auditReadFace(index, "integration.read", "-", `${result.path} @${result.startLineNumber}`);
      return result;
    },
    // R5 + P2-4: an unopenable store OR a structurally broken memory file
    // (e.g. MEMORY.md replaced by a directory) is a DEGRADED answer with one
    // sanitized reason class and the healthy read shape, so callers never
    // branch on a missing field. The caller path bounds that normalization to
    // the store's managed documents: a directory the caller named keeps its
    // caller error (C7 P2-5).
    (reason) => degradedReadAnswer(options.path, options.lineOffset, reason),
    { callerPath: options.path },
  );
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
//   verify — recompute the chain + compare the head checkpoint (detects a
//            deleted month file / trimmed tail the chain alone cannot see)
//   list   — newest-first events (limit / action prefix filter)
//   summary — status projection for memory_status (count/last/chainOk/
//            checkpointOk/files/bytes)
//   head   — the raw `state/security-head.json` checkpoint (null when absent)
export { listSecurityEvents, recordSecurityEvent, securityLedgerHead, securityLedgerSummary, verifySecurityLedger };
export type {
  SecurityEvent,
  SecurityHeadCheckpoint,
  SecurityLedgerCheckpoint,
  SecurityLedgerSummary,
  SecurityLedgerVerification,
};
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
      degraded: isReadFaceRecoveryPending(root),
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
    // R5: re-derive the reason through the SAME open path the read faces use,
    // so status and search report one sanitized error class. The service probe
    // builds its reason from raw fs errors, which embed the store path and this
    // answer is copied into the model's tool result.
    const opened = await openIndex(root);
    if (!opened.ok) {
      return emptyIntegrationStatus(root, { ...store, degraded: true, reason: opened.reason }, notesQuota, securityLedger, serviceFace?.capacity);
    }
    opened.index.close();
    // The probe's own reason is built from a raw fs error (absolute path), and
    // this time the open produced no sanitized driver class: report the
    // structural category only instead of forwarding the path to the model.
    return emptyIntegrationStatus(root, { ...store, reason: "store access is degraded" }, notesQuota, securityLedger, serviceFace?.capacity);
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
          // R4C-3 + C7 P2-3: status and EVERY read face (inject/read/list/
          // search/cite/context) share one predicate (marker OR durable
          // manifest/conflict scan), so one store can never report "degraded"
          // to one face and "healthy" to another. `pending` still names the
          // checkpoint marker only: a manifest-only window has no marker id.
          degraded: isReadFaceRecoveryPending(root),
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
    // The reason is a sanitized error class: the raw driver/fs message embeds
    // the store path and this answer is copied into the model's tool result.
    return emptyIntegrationStatus(
      root,
      { ...store, degraded: true, reason: `store database is unavailable: ${storeFailureCategory(err)}` },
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

export async function integrationContext(
  root: string,
  budgetTokens?: number,
): Promise<IntegrationContextResult> {
  // R5 P2-2 + R4C-3 + C7 P2-3: while a generation is crash-interrupted the
  // renderer withholds the summary (core/inject.ts), so this face used to
  // answer {summary:"", instructions:""} — indistinguishable from a store with
  // no memory yet. Decide on the SAME predicate status.recovery.degraded and
  // every core read face now share: the marker is the fast path, a leftover
  // manifest/blocking conflict bundle has no marker (or the marker was cleared
  // while a bundle remains).
  // Checked BEFORE the store is opened: the recovery verdict is a filesystem
  // fact, so a store that is ALSO unopenable still reports the recovery.
  if (isReadFaceRecoveryPending(root)) {
    // Keep the evidence trail the renderer would have written: it audits the
    // inject face (per-process one-shot) before returning its empty answer.
    auditRecoveryDegrade(root, "inject");
    return { summary: "", instructions: "", degraded: true, reason: RECOVERY_PENDING_REASON };
  }
  // Codex parity: the guide rides WITH the summary, so an empty store answers
  // memory_context with no instructions either (same rule as the system-prompt
  // section and the static-injection preview). R5: an unopenable store answers
  // the same empty shape marked degraded instead of throwing. P2-4: the same
  // holds when a memory file exists but is structurally unreadable (e.g. a
  // directory at memory_summary.md) — the store opened, the file did not.
  return withReadFace(
    root,
    () => {
      const summary = renderMemoryContext(root, budgetTokens);
      return { summary, instructions: summary === "" ? "" : renderReadPathInstructions() };
    },
    (reason): IntegrationContextResult => ({ summary: "", instructions: "", degraded: true, reason }),
  );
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
): Promise<IntegrationCiteResult> {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  // P2-4: cite was the last read face on withReadIndex, so a store that OPENED
  // but whose handbook is structurally unreadable (MEMORY.md replaced by a
  // directory) still threw "memory path is not a file" out of the model tool.
  // It now answers the same degraded shape as search/read/list/context.
  return withReadFace(
    root,
    async (index): Promise<IntegrationCiteResult> => {
      // R2-P3: a citation resolved against a half-applied handbook would count
      // provenance that the recovery is about to roll back. Refuse to count and
      // report the degradation instead of silently inflating usage. C7 P2-3:
      // the shared predicate, so a manifest-only crash window counts nothing
      // exactly like the other four faces.
      if (isReadFaceRecoveryPending(root)) {
        auditReadFace(index, "integration.cite", "-", `${refs.length} ref(s) skipped (recovery pending)`);
        // The recovery answer keeps its pre-R5 exact shape (counted+degraded):
        // existing host assertions deep-equal it, and the recovery predicate
        // already identifies the reason. Only the store-unavailable branch
        // composes a reason string, because there the cause is not inferable.
        return { counted: [] as string[], degraded: true as const };
      }
      const plan = resolveCitationUsage(root, refs);
      const counted = await registerMemoryUsage(root, usageRefsOfPlan(plan), { isPaused: options.isPaused });
      if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
      auditReadFace(index, "integration.cite", "-", `${refs.length} ref(s) -> ${counted.length} counted`);
      return { counted };
    },
    // R5: a citation against a store that cannot be opened (or whose managed
    // handbook is structurally unreadable) counts nothing and says so; the
    // caller must not report provenance it could not verify.
    (reason): IntegrationCiteResult => ({ counted: [], degraded: true, reason }),
  );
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
