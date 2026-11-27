/** Stable host-integration surface. Harness packages should import only here. */

import { addAdHocNote, type AdHocNote } from "./core/adhoc.js";
import { Index } from "./core/db.js";
import { hasPendingRecovery, inspectConflictBundles, isRecoveryPending, readRecoveryPending } from "./core/generation.js";
import { publishActivitySafely } from "./core/store-meta.js";
import { appendLifecycleAudit, planStoreGc, readLifecycleAudit, restoreStore } from "./core/store-gc.js";
import type { StoreGcPolicy } from "./core/store-gc.js";
import { renderMemoryContext, renderReadPathInstructions } from "./core/inject.js";
import { ensureLayout, indexDb } from "./core/paths.js";
import { listMemory, readMemory } from "./core/read.js";
import { redactSecrets } from "./core/sanitize.js";
import { registerMemoryUsage, resolveCitationUsage, searchMemory, usageRefsOfPlan } from "./core/search.js";

export {
  clearRecoveryConflict,
  GenerationConflictError,
  hasPendingRecovery,
  inspectConflictBundles,
  inspectGenerationManifests,
  isRecoveryPending,
  readRecoveryPending,
  RecoveryPendingError,
  recoverPendingGenerations,
  unresolvedConflictBundles,
} from "./core/generation.js";
export type {
  ConflictBundleInfo,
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
// signatures stable.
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
  options: { trackUsage?: boolean; isPaused?: () => boolean } = {},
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
  options: { isPaused?: () => boolean } = {},
) {
  if (options.isPaused?.()) throw new Error("memcurio: memory is disabled for this workspace");
  return withIndex(root, async () => addAdHocNote(root, content, kind, options));
}

export async function integrationStatus(root: string) {
  return withIndex(root, (index) => {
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
      consolidation: {
        last: index.metaGet("consolidation_auto_last") ?? null,
        failed: index.metaGet("consolidation_auto_failed") ?? null,
        attempts: (() => {
          const parsed = Number.parseInt(index.metaGet("consolidation_auto_attempts") ?? "0", 10);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        })(),
        retryAt: index.metaGet("consolidation_auto_retry_at") ?? null,
        lastErrorKind: index.metaGet("consolidation_auto_kind") ?? null,
        paused: index.metaGet("consolidation_auto_exhausted") === "1",
      },
      // Crash-recovery surface: while recovery is pending every read path is
      // degraded, and each parked conflict bundle blocks further generation
      // commits until an operator resolves it (review P1-1/P1-3).
      recovery: {
        pending: isRecoveryPending(root) ? (readRecoveryPending(root) ?? { stage: "unknown" as const }) : null,
        degraded: hasPendingRecovery(root),
        generation: index.consolidationGeneration(),
        conflicts: inspectConflictBundles(root),
      },
      auditCount: index.auditCount(),
    };
  });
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
