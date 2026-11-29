/**
 * Memory read surface for the workbench (pure node service layer).
 *
 * Layering: services must NOT import the api/engine host-integration chain —
 * the core primitives are wrapped directly here (search/read/list/status),
 * exactly like the sibling services (inject.ts/queue.ts). Every workbench
 * preview opts out of usage telemetry (trackUsage:false) so UI reads never
 * move the model-reuse window; the plugin's model-facing memory_* tools
 * keep the counting behavior through api.integration*.
 */
import { constants as fsConstants, accessSync, lstatSync } from "node:fs";
import type { Stats } from "node:fs";
import { resolve } from "node:path";

import { Index } from "../core/db.js";
import {
  ADHOC_HARD_BYTES,
  ADHOC_SOFT_BYTES,
  GROUP_COUNT_HARD,
  GROUP_COUNT_SOFT,
  GROUP_HARD_BYTES,
  GROUP_SOFT_BYTES,
  MEMORY_HARD_BYTES,
  MEMORY_SOFT_BYTES,
  measureMemoryCapacity,
} from "../core/capacity.js";
import { adHocNotesUsage } from "../core/adhoc.js";
import type { AdHocNotesUsage } from "../core/adhoc.js";
import { ADHOC_GROUP } from "../core/consolidate.js";
import {
  hasPendingRecovery,
  inspectConflictBundles,
  isRecoveryPending,
  readRecoveryPending,
} from "../core/generation.js";
import type { ConflictBundleInfo, RecoveryPendingState } from "../core/generation.js";
import { readLenientText } from "../core/lenient.js";
import { indexDb } from "../core/paths.js";
import { listMemory, readMemory } from "../core/read.js";
import { searchMemory } from "../core/search.js";
import type { SearchBackendKind } from "../core/search-backend.js";

export interface SearchHit {
  rel: string;
  line: number;
  /** Redacted, truncated to 500 chars on the way out. */
  content: string;
  score: number;
}

export interface SearchResult {
  hits: SearchHit[];
  blocked: number;
  /** R4C-3: the read face degraded (crash recovery pending): an empty answer is
   *  "unknown", not "no memory matches". Forwarded from the core search, which
   *  is the single place that decides the gate. */
  degraded: boolean;
  /** The scan/search-index budget cut the candidate set: the hits are a subset,
   *  not a complete answer. */
  truncated: boolean;
}

/** R4C-3: recovery projection shared by the status face and the workbench
 *  snapshot. One derivation for both predicates keeps the filesystem fast path
 *  (marker) and the durable state (manifests/conflict bundles) in sync instead
 *  of letting the status claim a store is healthy while reads return empty
 *  degraded answers. */
export interface RecoveryStatus {
  /** Degradation marker state; null when no marker exists. */
  pending: (RecoveryPendingState | { stage: "unknown" }) | null;
  /** True while any read face must degrade. */
  degraded: boolean;
  /** Last committed generation marker; `seq` 0 when the store database could
   *  not be opened (the filesystem half of the projection is still accurate). */
  generation: { id?: string; seq: number };
  conflicts: ConflictBundleInfo[];
}

/** Measure the recovery face without opening the database: the marker is one
 *  stat, the manifest/conflict scans are directory reads. The caller supplies
 *  the DB-side generation marker when it has an open index (status face);
 *  a missing one degrades to seq 0 instead of dropping the field, so the shape
 *  stays identical across faces. Never throws: an unreadable recovery state is
 *  "unknown", and unknown reads as degraded. */
export function recoveryStatus(
  root: string,
  generation: { id?: string; seq: number } = { seq: 0 },
): RecoveryStatus {
  let pending: RecoveryStatus["pending"] = null;
  try {
    if (isRecoveryPending(root)) {
      pending = readRecoveryPending(root) ?? { stage: "unknown" };
    }
  } catch {
    pending = { stage: "unknown" };
  }
  let conflicts: ConflictBundleInfo[] = [];
  let degraded = pending !== null;
  try {
    conflicts = inspectConflictBundles(root);
    degraded = degraded || hasPendingRecovery(root);
  } catch {
    degraded = true;
  }
  return { pending, degraded, generation, conflicts };
}

export type ListResult = Awaited<ReturnType<typeof listMemory>>;
export type ReadResult = Awaited<ReturnType<typeof readMemory>>;

/** A12/A13 capacity status of the handbook. Informational only: readers never
 *  refuse a file on these numbers (the write/commit gates do). */
export interface CapacityStatus {
  bytes: number;
  softBytes: number;
  hardBytes: number;
  groups: number;
  groupSoftBytes: number;
  groupHardBytes: number;
  groupCountSoft: number;
  groupCountHard: number;
  overSoft: boolean;
  overHard: boolean;
  softWarnings: string[];
  /** The ad-hoc remember group is measured against its own ceiling (P2-1: the
   *  status used to apply the 8KB Task-Group soft cap to it and reported a
   *  spurious warning at 9KB). */
  adhocBytes: number;
  adhocSoftBytes: number;
  adhocHardBytes: number;
  adhocOverHard: boolean;
  /** True when MEMORY.md exists but could not be read in full (oversized hand
   *  edit): the numbers are a bounded approximation, not the whole file. */
  unreadable: boolean;
}

/** The automatic consolidation trigger's parked state (blocked(capacity) /
 *  recovery pending). Surfaced so a full store is visible to the user instead
 *  of silently not applying remembers (review R1T-4). */
export interface ConsolidationStatus {
  /** Last parked kind written by the engine ("capacity", "internal", ...). */
  kind?: string;
  blocked: boolean;
  retryAt?: string;
  /** R2-P2: actionable repair hint while the trigger is blocked on a
   *  PRE-EXISTING over-hard document (shrink it, or run a model-enabled
   *  consolidation). Absent for every other blocked/failed kind. */
  repairHint?: string;
  /** Remember notes the rule provider deferred at the ad hoc ceiling. */
  deferredNotes: number;
}

/** R2-P5: what the read face can actually do with this store right now.
 *  A read-only (or structurally broken) store must degrade to an explicit
 *  marker instead of throwing out of every read surface: the workbench and the
 *  model-facing `memory_status` tool both need "memory is unavailable because
 *  the store is not writable" as data. */
export interface StoreAccess {
  root: string;
  /** The store directory exists. A missing store is created by the next write
   *  path, so it reports readable/writable true and degraded false. */
  exists: boolean;
  readable: boolean;
  /** The store database can be opened read-write (the read face runs DDL and
   *  migrations on open, so a read-only root cannot serve it either). */
  writable: boolean;
  /** Exists and readable but not writable: reads degrade, writes will fail. */
  readOnly: boolean;
  /** A structural fault (root not a directory, index.sqlite not a file, open
   *  failure): the face could not be served at all. */
  degraded: boolean;
  reason?: string;
}

/** Access probe used by `status` and by `api.integrationStatus`. Never throws:
 *  an unreadable store is a degraded state, not a reason to break the caller. */
export function probeStoreAccess(root: string): StoreAccess {
  const abs = resolve(root);
  let stat: Stats;
  try {
    stat = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { root: abs, exists: false, readable: true, writable: true, readOnly: false, degraded: false };
    }
    return {
      root: abs,
      exists: true,
      readable: false,
      writable: false,
      readOnly: true,
      degraded: true,
      reason: `store root is unreadable: ${String(err)}`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      root: abs,
      exists: true,
      readable: false,
      writable: false,
      readOnly: true,
      degraded: true,
      reason: "store root is not a directory",
    };
  }
  const readable = canAccess(abs, fsConstants.R_OK);
  const dbPath = indexDb(abs);
  let writable = canAccess(abs, fsConstants.W_OK);
  if (writable) {
    try {
      const dbStat = lstatSync(dbPath);
      if (!dbStat.isFile()) {
        return {
          root: abs,
          exists: true,
          readable,
          writable: false,
          readOnly: false,
          degraded: true,
          reason: "index.sqlite is not a regular file",
        };
      }
      writable = canAccess(dbPath, fsConstants.W_OK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          root: abs,
          exists: true,
          readable,
          writable: false,
          readOnly: false,
          degraded: true,
          reason: `store database is unreadable: ${String(err)}`,
        };
      }
    }
  }
  return { root: abs, exists: true, readable, writable, readOnly: !writable, degraded: !readable };
}

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** One predicate for "this note still needs consolidation" (B7/R3-S2): never
 *  applied AND not tombstoned. All service faces (status counts, snapshot,
 *  plugin GC) share this so a revoked note is never counted as pending work by
 *  one surface and skipped by another. */
export function isPendingNote(note: { applied: boolean; revokedAt?: string | null }): boolean {
  return !note.applied && (note.revokedAt ?? null) === null;
}

export interface StatusResult {
  root: string;
  stage1: { pending: number; selected: number; deleted: number };
  notes: { total: number; pending: number; deferred: number };
  extraction: { pending: number; processing: number; blocked: number; dead: number };
  auditCount: number;
  capacity: CapacityStatus;
  consolidation: ConsolidationStatus;
  /** R3-S2: the notes-directory hard quota is part of the state face, so a
   *  store close to the cap is visible before a remember is refused. */
  notesQuota: AdHocNotesUsage;
  /** R2-P5: read/write access probe; `degraded` means the counts above are
   *  empty placeholders rather than a real measurement. */
  store: StoreAccess;
  /** R4C-3: crash-recovery projection. independent of `degraded` (store access):
   *  a healthy store with a pending generation still degrades every READ face
   *  until recovery converges. */
  recovery: RecoveryStatus;
  degraded: boolean;
}

/** Measure MEMORY.md for the state surface. An unreadable (e.g. oversized)
 *  handbook is measured leniently and flagged, never silently reported as 0
 *  bytes (an oversized handbook used to look like an empty store). */
function capacityStatus(root: string): CapacityStatus {
  let memory = "";
  let unreadable = false;
  let declaredBytes = 0;
  try {
    const read = readLenientText(root, "MEMORY.md");
    memory = read.text;
    unreadable = read.truncated;
    declaredBytes = read.bytes;
  } catch {
    // Exists but no reader can serve it (directory/permission): report the
    // capacity numbers as unknown-but-flagged rather than failing status.
    unreadable = true;
  }
  const measured = measureMemoryCapacity(memory, "", { adhocHeader: ADHOC_GROUP });
  // A truncated lenient read only saw head+tail; the on-disk size is the real
  // byte count and is what the hard gate compares against.
  const bytes = unreadable ? declaredBytes : measured.bytes;
  const adhoc = measured.parse.groups.find((group) => group.adhoc);
  const adhocBytes = adhoc?.bytes ?? 0;
  return {
    bytes,
    softBytes: MEMORY_SOFT_BYTES,
    hardBytes: MEMORY_HARD_BYTES,
    groups: measured.groups,
    groupSoftBytes: GROUP_SOFT_BYTES,
    groupHardBytes: GROUP_HARD_BYTES,
    groupCountSoft: GROUP_COUNT_SOFT,
    groupCountHard: GROUP_COUNT_HARD,
    overSoft: measured.soft.length > 0,
    overHard: bytes > MEMORY_HARD_BYTES,
    softWarnings: measured.soft,
    adhocBytes,
    adhocSoftBytes: ADHOC_SOFT_BYTES,
    adhocHardBytes: ADHOC_HARD_BYTES,
    adhocOverHard: adhocBytes > ADHOC_HARD_BYTES,
    unreadable,
  };
}

const MAX_HIT_CHARS = 500;

/** Search the memory workspace (redacted, injection-filtered, 500-char
 *  truncated hits). Workbench previews opt out of usage telemetry
 *  (trackUsage:false) — only model-driven reuse should move the window.
 *
 *  B5 preview parity: the optional `backend` is forwarded to the core search
 *  so a workbench preview can show the SAME retrieval path the live setting
 *  selects (a preview that silently stayed lexical would disagree with the
 *  model's memory_search after switching to fts5). Omitted means the core
 *  default (lexical), so existing callers are unchanged. */
export async function search(
  root: string,
  query: string,
  topK = 10,
  options: { backend?: SearchBackendKind } = {},
): Promise<SearchResult> {
  const result = await searchMemory(root, query, topK, {
    trackUsage: false,
    ...(options.backend === undefined ? {} : { backend: options.backend }),
  });
  return {
    hits: result.hits.map((hit) => ({
      rel: hit.rel,
      line: hit.line,
      content: hit.content.length > MAX_HIT_CHARS ? `${hit.content.slice(0, MAX_HIT_CHARS)}…` : hit.content,
      score: hit.score,
    })),
    blocked: result.blocked,
    // R4C-3: surface the degradation instead of returning an empty result that
    // the workbench renders as "no matches".
    degraded: result.degraded === true,
    truncated: result.truncated === true,
  };
}

export function list(
  root: string,
  options?: { path?: string; maxResults?: number; cursor?: string },
): Promise<ListResult> {
  return listMemory(root, options);
}

/** Read one memory file (preview; never bumps usage telemetry). */
export async function read(
  root: string,
  options: { path: string; lineOffset?: number; maxLines?: number; maxTokens?: number },
): Promise<ReadResult> {
  return readMemory(root, { ...options, trackUsage: false });
}

/** The filesystem half of the state face (capacity, notes quota, access) is
 *  still measurable on a store whose database cannot be opened; the SQLite half
 *  reports zeroes and `degraded: true` instead of failing the whole status. */
function degradedStatus(root: string, access: StoreAccess): StatusResult {
  return {
    root,
    stage1: { pending: 0, selected: 0, deleted: 0 },
    notes: { total: 0, pending: 0, deferred: 0 },
    extraction: { pending: 0, processing: 0, blocked: 0, dead: 0 },
    auditCount: 0,
    capacity: capacityStatus(root),
    consolidation: { blocked: false, deferredNotes: 0 },
    notesQuota: adHocNotesUsage(root),
    store: access,
    recovery: recoveryStatus(root),
    degraded: true,
  };
}

/** Status counts for the state face (stage/notes/extraction/audit).
 *
 *  Fail-soft (R2-P5): a read-only or structurally broken store must answer
 *  `degraded: true` with the filesystem-measurable fields intact instead of
 *  throwing out of the workbench snapshot and the model-facing status tool. */
export async function status(root: string): Promise<StatusResult> {
  const access = probeStoreAccess(root);
  if (!access.readable || access.degraded) {
    return degradedStatus(root, access);
  }
  let index: Index;
  try {
    index = await Index.create(indexDb(root));
  } catch (err) {
    return degradedStatus(root, {
      ...access,
      degraded: true,
      reason: `store database is unavailable: ${String(err)}`,
    });
  }
  try {
    const stage1 = index.stageList();
    const notes = index.noteList();
    const jobs = index.extractionList();
    const deferredNotes = Number.parseInt(index.metaGet("consolidation_deferred_notes") ?? "0", 10);
    const kind = index.metaGet("consolidation_auto_kind");
    const retryAt = index.metaGet("consolidation_auto_retry_at");
    const repairHint = index.metaGet("consolidation_capacity_repair_hint");
    const deferred = Number.isFinite(deferredNotes) && deferredNotes > 0 ? deferredNotes : 0;
    return {
      root,
      stage1: {
        pending: stage1.filter((row) => row.status === "pending").length,
        selected: stage1.filter((row) => row.status === "selected").length,
        deleted: stage1.filter((row) => row.status === "deleted").length,
      },
      notes: {
        total: notes.length,
        pending: notes.filter(isPendingNote).length,
        deferred,
      },
      extraction: {
        pending: jobs.filter((job) => job.status === "pending").length,
        processing: jobs.filter((job) => job.status === "processing").length,
        blocked: jobs.filter((job) => job.status === "blocked").length,
        dead: jobs.filter((job) => job.status === "dead").length,
      },
      auditCount: index.auditCount(),
      capacity: capacityStatus(root),
      consolidation: {
        ...(kind !== undefined ? { kind } : {}),
        blocked: kind === "capacity" || kind === "recovery",
        ...(retryAt !== undefined ? { retryAt } : {}),
        ...(kind === "capacity" && repairHint !== undefined ? { repairHint } : {}),
        deferredNotes: deferred,
      },
      notesQuota: adHocNotesUsage(root),
      store: access,
      recovery: recoveryStatus(root, index.consolidationGeneration()),
      degraded: false,
    };
  } finally {
    index.close();
  }
}
