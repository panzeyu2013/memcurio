export declare function rootDir(): string;
export declare function ensureLayout(root: string): void;
export declare function memoryRoot(root: string): string;
/** The memory workspace: markdown source of truth for the v2 pipeline. */
export declare function memoryWorkspace(root: string): string;
export declare function rolloutSummariesDir(root: string): string;
export declare function adHocNotesDir(root: string): string;
export declare function skillsDir(root: string): string;
export declare function baselineDir(root: string): string;
export declare function indexDb(root: string): string;
export declare function configPath(root: string): string;
/** Resolve a workspace-relative path against the memory workspace and reject
 *  anything that escapes it (symlinks, "..", absolute paths). */
export declare function resolveWorkspacePath(root: string, rel: string): string;
/** Thrown when a path inside the store's `state/` tree is not what the store
 *  layout requires: a symlinked component, an escaping relative path, or a
 *  component that resolves outside the store root. */
export declare class StateLayoutError extends Error {
    readonly rel: string;
    constructor(rel: string, reason: string);
}
/**
 * The single fence for the store's internal `state/` tree.
 *
 * Every state write, archive, and cleanup (recovery marker, staged generations,
 * conflict bundles, prune archives, history ring) must route through this
 * function first (round-3 review S1). It walks the existing components of the
 * path with lstat (never following a symlink), requires each component's
 * realpath to stay inside the store root, and only then returns the absolute
 * path to use. A missing tail is allowed — the caller is about to create it —
 * and is returned under the last validated directory.
 *
 * The check is per call, so a symlink planted between the check and the
 * following write is still a residual TOCTOU window (closing it needs
 * openat-style APIs Node does not expose here); everything that can be
 * validated up front is.
 */
export declare function assertStatePath(root: string, rel: string): string;
/** Validate and (when missing) create one directory inside `state/`, 0700.
 *  The tree is re-validated after creation: the mkdir may have raced a
 *  symlink planted at one of the newly created components. */
export declare function ensureStateDir(root: string, rel: string): string;
/** Validate (and create) the store's `state/` root. The layout is fixed: the
 *  state directory must be a real directory inside the store, never a symlink
 *  or an escaping mount. */
export declare function assertStateLayout(root: string): string;
/** Store-relative directory holding pre-migration database snapshots. */
export declare const MIGRATION_SNAPSHOT_DIR = "state/snap";
/** Absolute, fenced path of one pre-migration snapshot file. The `state/snap`
 *  directory is created (and re-validated) first: a symlinked state/ tree
 *  aborts the caller instead of redirecting a whole-database copy outside the
 *  store. The stamp is reduced to filename-safe characters so a timestamp can
 *  never smuggle a path component in. */
export declare function migrationSnapshotPath(root: string, stamp: string): string;
