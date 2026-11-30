import type { GenerationFileSnapshot } from "./generation.js";
/** One workspace snapshot shared by the generation protocol callers
 *  (consolidation, artifact sync and hard purge). It reads the operator
 *  snapshot bound ({@link MAX_SNAPSHOT_FILE_BYTES}) instead of the strict
 *  1 MiB model-facing limit: a hand-edited oversized MEMORY.md must not block a
 *  privacy purge or a consolidation snapshot, while normal readers keep their
 *  bounded policy. */
export declare function snapshotWorkspace(root: string): Record<string, GenerationFileSnapshot>;
/** Baseline files a generation may need to compare against, read under the
 *  same operator snapshot bound (a baseline copy of a hand-edited oversize doc
 *  must not silently disappear from the before-state). */
export declare function snapshotBaseline(root: string): Record<string, GenerationFileSnapshot>;
/** The after-baseline of a generation: the three managed docs plus every
 *  rollout summary still present in the after-workspace. */
export declare function baselineAfterWorkspace(workspace: Record<string, GenerationFileSnapshot>): Record<string, GenerationFileSnapshot>;
