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
import { ADHOC_GROUP } from "../core/consolidate.js";
import { readLenientText } from "../core/lenient.js";
import { indexDb } from "../core/paths.js";
import { listMemory, readMemory } from "../core/read.js";
import { searchMemory } from "../core/search.js";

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

export interface StatusResult {
  root: string;
  stage1: { pending: number; selected: number; deleted: number };
  notes: { total: number; pending: number; deferred: number };
  extraction: { pending: number; processing: number; blocked: number; dead: number };
  auditCount: number;
  capacity: CapacityStatus;
  consolidation: ConsolidationStatus;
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
 *  (trackUsage:false) — only model-driven reuse should move the window. */
export async function search(root: string, query: string, topK = 10): Promise<SearchResult> {
  const result = await searchMemory(root, query, topK, { trackUsage: false });
  return {
    hits: result.hits.map((hit) => ({
      rel: hit.rel,
      line: hit.line,
      content: hit.content.length > MAX_HIT_CHARS ? `${hit.content.slice(0, MAX_HIT_CHARS)}…` : hit.content,
      score: hit.score,
    })),
    blocked: result.blocked,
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

/** Status counts for the state face (stage/notes/extraction/audit). */
export async function status(root: string): Promise<StatusResult> {
  const index = await Index.create(indexDb(root));
  try {
    const stage1 = index.stageList();
    const notes = index.noteList();
    const jobs = index.extractionList();
    const deferredNotes = Number.parseInt(index.metaGet("consolidation_deferred_notes") ?? "0", 10);
    const kind = index.metaGet("consolidation_auto_kind");
    const retryAt = index.metaGet("consolidation_auto_retry_at");
    const repairHint = index.metaGet("consolidation_capacity_repair_hint");
    return {
      root,
      stage1: {
        pending: stage1.filter((row) => row.status === "pending").length,
        selected: stage1.filter((row) => row.status === "selected").length,
        deleted: stage1.filter((row) => row.status === "deleted").length,
      },
      notes: {
        total: notes.length,
        pending: notes.filter((note) => !note.applied).length,
        deferred: Number.isFinite(deferredNotes) && deferredNotes > 0 ? deferredNotes : 0,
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
        deferredNotes: Number.isFinite(deferredNotes) && deferredNotes > 0 ? deferredNotes : 0,
      },
    };
  } finally {
    index.close();
  }
}
