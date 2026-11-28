/**
 * Snapshot assembly for the memory workbench (docs/ui.md: host service layer / realtime design).
 *
 * Builds the FULL-state read the client folds on connect/refresh/polling:
 * current store + browsable store list, injection preview (static summary +
 * read guide), persistence entries (rollout layer + manual markdown layer)
 * joined with usage telemetry, queue counts/jobs, consolidation radar,
 * recent write-path receipts and settings summary.
 *
 * Pure node-side module: consumes the read services only, never writes, and
 * never imports browser code. Field names mirror the browser wire vocabulary
 * (client/ui/wire.ts, UiSnapshot) and are a structural superset of it: the
 * transport may send more than the shipped client reads.
 */
import { basename } from "node:path";

import { DEFAULT_CONFIG, loadConfig, pipelineConfig } from "../core/config.js";
import { AUTO_CONSOLIDATE_COOLDOWN_MS } from "../engine.js";
import type { AdHocNotesUsage } from "../core/adhoc.js";
import type { CapacityStatus, ReadResult } from "./memory.js";
import { list as memoryList, read as memoryRead, recoveryStatus, status as memoryStatus } from "./memory.js";
import type { RecoveryStatus } from "./memory.js";
import { staticParts } from "./inject.js";
import { listStores } from "./context.js";
import { list as usageList } from "./usage.js";
import { list as queueList, consolidation as consolidationMeta } from "./queue.js";
import { list as auditList } from "./audit.js";
import { isWritePathAction } from "./write-path.js";

/** Store marker shape shared by snapshot + deltas. */
export interface SnapshotStore {
  id: string;
  /** Human label; falls back to the workspace key (host-supplied map). */
  label?: string;
  workspaceKey?: string;
  root: string;
  /** True when the store exists but the session carries no cwd isolation. */
  isolated: boolean;
  /** Session that resolved this store, when the caller knows one. */
  sessionId?: string;
}

/** One persistence-surface entry (rollout evidence layer or manual layer). */
export interface SnapshotEntry {
  id: string;
  kind: "rollout" | "manual";
  title: string;
  summary: string;
  /** Usage stat for rollout entries; manual entries carry {count:0,lastUsedAt:null}. */
  usage: { count: number; lastUsedAt: string | null };
}

/** Write-path receipt row (audit tail; §6.3). The optional client-parity
 *  fields (id/ok/error/target/sessionId) are synthesized for the browser
 *  adapter; ok is a heuristic (failure-suffixed actions / error markers). */
export interface SnapshotReceipt {
  /** Rowid-style sequence (monotonic per store). */
  seq: number;
  time: string;
  action: string;
  object?: string;
  detail: string;
  /** Write-path receipts only (adapter and integration lifecycle noise excluded). */
  writePath: boolean;
  id?: string;
  ok?: boolean;
  error?: string;
  target?: string;
  sessionId?: string;
  workspaceKey?: string;
}

export interface SnapshotSettings {
  dataRoot: string;
  scopeBadge: string;
  workspaceKey: string;
  injectBudgetTokens?: number;
  maxInjectTokens?: number;
  consolidationCooldownMs?: number;
  version?: string;
}

export interface SnapshotInjection {
  staticSummary?: string;
  readGuide?: string;
}

export interface SnapshotUsage {
  byKey: Record<string, { count: number; lastUsedAt: string | null }>;
}

/** Full-state read. */
export interface WorkbenchSnapshot {
  at: string;
  store: SnapshotStore;
  stores: SnapshotStore[];
  injection: SnapshotInjection;
  entries: SnapshotEntry[];
  queue: Awaited<ReturnType<typeof queueList>>;
  /** Automatic-consolidation radar; `blocked`/`deferredNotes` surface a store
   *  that cannot converge (capacity parked or a remember deferred) instead of
   *  leaving it visible only in the audit tail (review R2-3). */
  consolidation:
    | (Awaited<ReturnType<typeof consolidationMeta>> & {
        candidateRolloutIds?: string[];
        blocked?: boolean;
        deferredNotes?: number;
        repairHint?: string;
      })
    | null;
  /** A12/A13 handbook capacity (same measurement the model-facing
   *  memory_status tool reports). Absent when the workspace cannot be
   *  measured; readers never refuse on these numbers (the write gates do). */
  capacity?: CapacityStatus;
  /** R3-S2/R3-D8: the notes-directory hard quota, projected from the same
   *  measurement the model-facing status reports (files/bytes/max/overQuota).
   *  Absent only when the store's state face could not be measured at all. */
  notesQuota?: AdHocNotesUsage;
  /** R4C-3: crash-recovery projection (marker + leftover manifests/conflicts).
   *  Always present: it is measured from the filesystem, so even an unopenable
   *  database still reports whether reads must degrade. The client renders an
   *  empty injection as "recovering" instead of "no memory". */
  recovery: RecoveryStatus;
  usage: SnapshotUsage;
  receipts: SnapshotReceipt[];
  settings: SnapshotSettings;
}

/** Session id from an audit ns like "dsh|<session>" (mirror of bridge).
 *  Production audit rows carry host ("dsh") or "-" as ns, so the ns leg
 *  rarely fires; the extract.staged detail key "host|<session>" is the
 *  reliable production source (see writePathTarget). */
function sessionIdFromNs(ns: string | undefined): string | undefined {
  if (!ns) return undefined;
  const marker = "dsh|";
  return ns.startsWith(marker) && ns.length > marker.length ? ns.slice(marker.length) : undefined;
}

/** Session id derived from a "host|<session>" style rollout key/target. */
function sessionIdFromKey(target: string | undefined): string | undefined {
  if (!target) return undefined;
  const parts = target.split("|");
  const tail = parts[parts.length - 1]?.trim();
  return tail ? tail : undefined;
}

/** Receipt target: extract.staged details carry "<rolloutKey> (<slug>)";
 *  otherwise the ns object. */
function writePathTarget(action: string, detail: string): string | undefined {
  if (action === "extract.staged") {
    const key = detail.split(" ")[0]?.trim();
    return key || undefined;
  }
  return undefined;
}

/** Rollout files live under rollout_summaries/ in the memory workspace. */
function rolloutEntry(path: string): string | undefined {
  const match = /^rollout_summaries\/([^/]+)\.md$/.exec(path);
  return match?.[1];
}

/** Manual markdown layer (MEMORY.md / memory_summary.md). */
function manualTitle(path: string): string | undefined {
  return path === "MEMORY.md" || path === "memory_summary.md" ? path : undefined;
}

async function entrySummary(root: string, rel: string): Promise<string> {
  try {
    const result: ReadResult = await memoryRead(root, { path: rel, maxLines: 6, maxTokens: 320 });
    return result.content
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(" ")
      .slice(0, 280);
  } catch {
    return "";
  }
}

export interface BuildSnapshotOptions {
  /** Store root (required). */
  root: string;
  /** memcurio base root for the browsable store list. */
  baseRoot?: string;
  /** Host-supplied label for this store (workdir-derived). */
  label?: string;
  /** Session id that resolved this store. */
  sessionId?: string;
  /** True when the store is the shared no-cwd store (no cwd isolation). */
  isolated?: boolean;
  scope?: "workspace" | "global";
  /** Plugin-level injection budget override (settings preview parity). */
  injectBudgetTokens?: number;
  /** Reference version label (settings preview). */
  version?: string;
}

/** Assemble the full-state read for one store. Never throws: individual face
 *  failures degrade to empty fields so the workbench always has a frame. */
export async function buildSnapshot(options: BuildSnapshotOptions): Promise<WorkbenchSnapshot> {
  const { root, baseRoot, label, sessionId, scope = "workspace", injectBudgetTokens, version } = options;
  const at = new Date().toISOString();
  const isolated = options.isolated ?? label === undefined; // no-cwd degradation
  const workspaceKey = label ?? basename(root);

  const [queue, consolidation, memoryStatusFace, usageRows, auditRows, stores, listing, rolloutListing, parts] =
    await Promise.all([
    queueList(root).catch(() => ({ counts: { pending: 0, processing: 0, blocked: 0, dead: 0 }, jobs: [] })),
    consolidationMeta(root).catch(() => null),
    // R2-3: one measurement source for both hosts (see services/memory.status).
    memoryStatus(root).catch(() => undefined),
    usageList(root).catch(() => []),
    auditList(root, { limit: 60 }).catch(() => []),
    baseRoot ? listStores(baseRoot) : [],
    memoryList(root).catch(() => null),
    memoryList(root, { path: "rollout_summaries" }).catch(() => null),
    (() => {
      try {
        // The live inject budget must ride the preview: dropping it showed the
        // config-file budget while real injection used the settings override.
        return staticParts(root, injectBudgetTokens);
      } catch {
        return undefined;
      }
    })(),
  ]);

  const usageIndex = new Map<string, { count: number; lastUsedAt: string | null }>();
  for (const row of usageRows) {
    if (row.artifactFilename) {
      usageIndex.set(row.artifactFilename, { count: row.usageCount, lastUsedAt: row.lastUsage ?? null });
    }
  }

  const entries: SnapshotEntry[] = [];
  const seen = new Set<string>();
  const listingResult = listing as unknown as { entries: Array<{ path: string; type: "file" | "directory" }> } | null;
  const rolloutListingResult = rolloutListing as unknown as { entries: Array<{ path: string; type: "file" | "directory" }> } | null;
  // Sublisting paths are already fully relative ("rollout_summaries/<file>");
  // the root listing only shows the directory itself.
  const rolloutFiles: string[] = (rolloutListingResult?.entries ?? [])
    .filter((item) => item.type === "file")
    .map((item) => item.path);
  const manualFiles = (listingResult?.entries ?? [])
    .filter((item) => item.type === "file")
    .map((item) => item.path);
  for (const rel of [...rolloutFiles, ...manualFiles]) {
    const rollout = rolloutEntry(rel);
    const manual = manualTitle(rel);
    if (!rollout && !manual) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (rollout) {
      const usage = usageIndex.get(`${rollout}.md`) ?? { count: 0, lastUsedAt: null };
      entries.push({
        id: rollout,
        kind: "rollout",
        title: rollout,
        summary: await entrySummary(root, rel),
        usage,
      });
    } else {
      const usage = usageIndex.get(basename(rel)) ?? { count: 0, lastUsedAt: null };
      entries.push({
        id: rel,
        kind: "manual",
        title: manual ?? rel,
        summary: await entrySummary(root, rel),
        usage,
      });
    }
  }
  entries.sort((a, b) => b.usage.count - a.usage.count || a.title.localeCompare(b.title));

  const usage: SnapshotUsage = { byKey: {} };
  for (const [key, value] of usageIndex) {
    usage.byKey[key] = value;
  }

  // Consolidation radar candidates: usage-heuristic preview of the engine's
  // own selection (usage-driven, capped by pipeline.maxInputs). The engine
  // remains the source of truth when it actually consolidates.
  const cfg = (() => {
    try {
      return pipelineConfig(root);
    } catch {
      return undefined;
    }
  })();
  const maxInputs = cfg?.maxInputs ?? DEFAULT_CONFIG.pipeline.maxInputs;
  // Deployment-level budget: the workbench face reports the configured value.
  const configuredBudget = (() => {
    try {
      return loadConfig(root).budget.maxInjectTokens;
    } catch {
      return undefined;
    }
  })();
  const candidateRolloutIds = usageRows
    .filter((row) => (row.usageCount ?? 0) > 0 && row.status !== "deleted")
    .sort((a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0) || (a.rolloutKey < b.rolloutKey ? -1 : 1))
    .slice(0, maxInputs)
    .map((row) => row.rolloutKey);

  const store: SnapshotStore = { id: workspaceKey, label, workspaceKey, root, isolated, sessionId };
  const storesOut: SnapshotStore[] = stores.length > 0 ? stores.map((storeEntry) => ({
    id: storeEntry.key,
    label: storeEntry.key,
    workspaceKey: storeEntry.key,
    root: storeEntry.path,
    isolated: storeEntry.key === "no-cwd",
  })) : [store];

  return {
    at,
    store,
    stores: storesOut,
    injection: {
      staticSummary: parts?.summary,
      readGuide: parts?.instructions,
    },
    entries,
    queue,
    consolidation: consolidation
      ? {
          ...consolidation,
          candidateRolloutIds,
          blocked: memoryStatusFace?.consolidation.blocked ?? false,
          deferredNotes: memoryStatusFace?.consolidation.deferredNotes ?? 0,
          ...(memoryStatusFace?.consolidation.repairHint === undefined
            ? {}
            : { repairHint: memoryStatusFace.consolidation.repairHint }),
        }
      : null,
    ...(memoryStatusFace === undefined ? {} : { capacity: memoryStatusFace.capacity }),
    ...(memoryStatusFace === undefined ? {} : { notesQuota: memoryStatusFace.notesQuota }),
    // R4C-3: same projection the status face reports; recompute only when the
    // state face could not be measured (the filesystem-level marker still can).
    recovery: memoryStatusFace?.recovery ?? recoveryStatus(root),
    usage,
    receipts: auditRows.map((row, index) => {
      const failedAction = /(?:^|[._])(failed|rejected|skip)/.test(row.action) || /error|failed/i.test(row.detail);
      const target = writePathTarget(row.action, row.detail);
      const nsSession = sessionIdFromNs(row.object) ?? sessionIdFromKey(target);
      return {
        seq: index + 1,
        time: row.time,
        action: row.action,
        object: row.object,
        detail: row.detail,
        writePath: isWritePathAction(row.action),
        id: `audit-${index + 1}`,
        ok: !failedAction,
        ...(failedAction ? { error: row.detail.slice(0, 300) } : {}),
        ...(target ? { target } : {}),
        ...(nsSession ? { sessionId: nsSession } : {}),
        ...(label ? { workspaceKey: workspaceKey } : {}),
      };
    }),
    settings: {
      dataRoot: baseRoot ?? root,
      scopeBadge: scope,
      workspaceKey,
      injectBudgetTokens: injectBudgetTokens ?? undefined,
      maxInjectTokens: configuredBudget,
      consolidationCooldownMs: AUTO_CONSOLIDATE_COOLDOWN_MS,
      ...(version ? { version } : {}),
    },
  };
}

