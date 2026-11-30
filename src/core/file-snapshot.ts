import type { GenerationFileSnapshot } from "./generation.js";
import {
  MAX_SNAPSHOT_FILE_BYTES,
  listWorkspaceFiles,
  loadBaseline,
  readWorkspaceTextForSnapshot,
} from "./workspace.js";

/** One workspace snapshot shared by the generation protocol callers
 *  (consolidation, artifact sync and hard purge). It reads the operator
 *  snapshot bound ({@link MAX_SNAPSHOT_FILE_BYTES}) instead of the strict
 *  1 MiB model-facing limit: a hand-edited oversized MEMORY.md must not block a
 *  privacy purge or a consolidation snapshot, while normal readers keep their
 *  bounded policy. */
export function snapshotWorkspace(root: string): Record<string, GenerationFileSnapshot> {
  const present = new Set(listWorkspaceFiles(root));
  const rels = new Set([...present, "MEMORY.md", "memory_summary.md", "raw_memories.md"]);
  return Object.fromEntries(
    [...rels].sort().map((rel) => [
      rel,
      { present: present.has(rel), content: present.has(rel) ? readWorkspaceTextForSnapshot(root, rel) : "" },
    ]),
  );
}

/** Baseline files a generation may need to compare against, read under the
 *  same operator snapshot bound (a baseline copy of a hand-edited oversize doc
 *  must not silently disappear from the before-state). */
export function snapshotBaseline(root: string): Record<string, GenerationFileSnapshot> {
  return Object.fromEntries(
    Object.entries(loadBaseline(root, { maxBytes: MAX_SNAPSHOT_FILE_BYTES })).map(([rel, content]) => [
      rel,
      { present: true, content },
    ]),
  );
}

/** The after-baseline of a generation: the three managed docs plus every
 *  rollout summary still present in the after-workspace. */
export function baselineAfterWorkspace(
  workspace: Record<string, GenerationFileSnapshot>,
): Record<string, GenerationFileSnapshot> {
  const baseline: Record<string, GenerationFileSnapshot> = {};
  for (const rel of ["MEMORY.md", "memory_summary.md", "raw_memories.md"]) {
    baseline[rel] = { present: true, content: workspace[rel]?.content ?? "" };
  }
  for (const [rel, snapshot] of Object.entries(workspace)) {
    if (rel.startsWith("rollout_summaries/") && snapshot.present) {
      baseline[rel] = { present: true, content: snapshot.content };
    }
  }
  return baseline;
}
