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
  GROUP_COUNT_HARD,
  GROUP_COUNT_SOFT,
  GROUP_HARD_BYTES,
  GROUP_SOFT_BYTES,
  MEMORY_HARD_BYTES,
  MEMORY_SOFT_BYTES,
  measureMemoryCapacity,
} from "../core/capacity.js";
import { indexDb } from "../core/paths.js";
import { listMemory, readMemory } from "../core/read.js";
import { searchMemory } from "../core/search.js";
import { readWorkspaceText } from "../core/workspace.js";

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
}

export interface StatusResult {
  root: string;
  stage1: { pending: number; selected: number; deleted: number };
  notes: { total: number; pending: number };
  extraction: { pending: number; processing: number; blocked: number; dead: number };
  auditCount: number;
  capacity: CapacityStatus;
}

/** Measure MEMORY.md for the state surface. An unreadable (e.g. oversized)
 *  handbook reports 0 bytes rather than failing the whole status call. */
function capacityStatus(root: string): CapacityStatus {
  let memory = "";
  try {
    memory = readWorkspaceText(root, "MEMORY.md");
  } catch {
    memory = "";
  }
  const measured = measureMemoryCapacity(memory);
  return {
    bytes: measured.bytes,
    softBytes: MEMORY_SOFT_BYTES,
    hardBytes: MEMORY_HARD_BYTES,
    groups: measured.groups,
    groupSoftBytes: GROUP_SOFT_BYTES,
    groupHardBytes: GROUP_HARD_BYTES,
    groupCountSoft: GROUP_COUNT_SOFT,
    groupCountHard: GROUP_COUNT_HARD,
    overSoft: measured.soft.length > 0,
    overHard: measured.bytes > MEMORY_HARD_BYTES,
    softWarnings: measured.soft,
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
    return {
      root,
      stage1: {
        pending: stage1.filter((row) => row.status === "pending").length,
        selected: stage1.filter((row) => row.status === "selected").length,
        deleted: stage1.filter((row) => row.status === "deleted").length,
      },
      notes: { total: notes.length, pending: notes.filter((note) => !note.applied).length },
      extraction: {
        pending: jobs.filter((job) => job.status === "pending").length,
        processing: jobs.filter((job) => job.status === "processing").length,
        blocked: jobs.filter((job) => job.status === "blocked").length,
        dead: jobs.filter((job) => job.status === "dead").length,
      },
      auditCount: index.auditCount(),
      capacity: capacityStatus(root),
    };
  } finally {
    index.close();
  }
}
