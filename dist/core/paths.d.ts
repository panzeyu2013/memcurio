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
/** Store-relative path of the cross-process migration lock. The lock makes the
 *  pre-v12 snapshot and the v12 DDL one critical section between processes
 *  first-opening the same store (R4V-3): without it two migrators each copy the
 *  whole database and race the schema switch ("table ... already exists" out of
 *  VACUUM INTO, two "pre-v12" images where one is already v12). */
export declare const MIGRATION_LOCK_REL = "state/migration.lock";
/** Fenced absolute path of the migration lock file. Its parent `state/` must be
 *  a real directory inside the store, so a symlinked/escaping state tree aborts
 *  the open BEFORE any snapshot or DDL runs. */
export declare function migrationLockPath(root: string): string;
/** How many pre-migration snapshots the store keeps: the newest is the rollback
 *  image for the current migration, older ones only matter for a downgrade /
 *  re-upgrade cycle, and each is a whole-database copy (R4V-P1). */
export declare const MIGRATION_SNAPSHOT_KEEP = 3;
/** Existing pre-v12 snapshots, newest first (absolute paths). Every component is
 *  fenced and each entry is lstat'ed: a symlink or non-regular file planted in
 *  state/snap is skipped, never followed for a read or a delete. */
export declare function listMigrationSnapshots(root: string): string[];
/** Bound the snapshot directory to its newest `keep` images. Returns the
 *  store-relative paths it deleted (for the migration audit line). */
export declare function removeMigrationSnapshots(root: string): string[];
export declare function pruneMigrationSnapshots(root: string, keep?: number): string[];
/** Absolute, fenced path of one pre-migration snapshot file. The `state/snap`
 *  directory is created (and re-validated) first: a symlinked state/ tree
 *  aborts the caller instead of redirecting a whole-database copy outside the
 *  store. The stamp is reduced to filename-safe characters so a timestamp can
 *  never smuggle a path component in. */
export declare function migrationSnapshotPath(root: string, stamp: string): string;
