import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
export function rootDir() {
    const env = process.env.MEMCURIO_ROOT;
    return env?.trim() ? env.trim() : join(homedir(), ".memcurio");
}
export function ensureLayout(root) {
    for (const sub of ["memory", "state"]) {
        const d = join(root, sub);
        mkdirSync(d, { recursive: true, mode: 0o700 });
        try {
            chmodSync(d, 0o700);
        }
        catch {
            void 0;
        }
    }
    const ws = memoryWorkspace(root);
    for (const sub of ["rollout_summaries", "extensions/ad_hoc/notes", "skills", ".baseline"]) {
        const d = join(ws, sub);
        mkdirSync(d, { recursive: true, mode: 0o700 });
        try {
            chmodSync(d, 0o700);
        }
        catch {
            void 0;
        }
    }
    try {
        chmodSync(root, 0o700);
    }
    catch {
        void 0;
    }
    // The state/ tree is the store's internal write surface (markers, staged
    // generations, conflict bundles, prune archives, history ring). A symlinked
    // state/ or an escaping component would redirect every one of those writes
    // outside the store, so the layout refuses to be set up over such a tree
    // instead of letting individual writers discover it (round-3 review S1).
    assertStateLayout(root);
    sweepStaleTmpFiles(root);
}
/** Remove `.tmp-*` files left behind by a process killed between write and
 *  rename (they are invisible to readers and would accumulate forever). Files
 *  younger than SWEEP_GRACE_MS are left alone — a concurrent process may be
 *  mid-`atomicWrite` with its temp file still in place, and unlinking it would
 *  make the writer's rename fail and roll back its batch. */
const SWEEP_GRACE_MS = 30_000;
function sweepStaleTmpFiles(root) {
    const TMP_RE = /^\.tmp-\d+-[0-9a-f]{16}\./;
    const visited = new Set();
    const sweep = (dir, depth) => {
        if (depth > 2 || visited.has(dir)) {
            return;
        }
        visited.add(dir);
        let names;
        try {
            names = readdirSync(dir);
        }
        catch {
            return;
        }
        for (const name of names) {
            const p = join(dir, name);
            try {
                // lstat: never follow symlinks, so a hand-placed `.tmp-*` symlink
                // cannot redirect the sweep (or the recursion) outside the root.
                const st = lstatSync(p);
                if (st.isDirectory()) {
                    sweep(p, depth + 1);
                }
                else if (st.isFile() && TMP_RE.test(name) && Date.now() - st.mtimeMs > SWEEP_GRACE_MS) {
                    unlinkSync(p);
                }
            }
            catch {
                void 0;
            }
        }
    };
    sweep(join(root, "memory"), 0);
    sweep(join(root, "state"), 0);
}
export function memoryRoot(root) {
    return join(root, "memory");
}
/** The memory workspace: markdown source of truth for the v2 pipeline. */
export function memoryWorkspace(root) {
    return memoryRoot(root);
}
export function rolloutSummariesDir(root) {
    return join(memoryWorkspace(root), "rollout_summaries");
}
export function adHocNotesDir(root) {
    return join(memoryWorkspace(root), "extensions", "ad_hoc", "notes");
}
export function skillsDir(root) {
    return join(memoryWorkspace(root), "skills");
}
export function baselineDir(root) {
    return join(memoryWorkspace(root), ".baseline");
}
export function indexDb(root) {
    return join(root, "index.sqlite");
}
export function configPath(root) {
    return join(root, "config.json");
}
/** Resolve a workspace-relative path against the memory workspace and reject
 *  anything that escapes it (symlinks, "..", absolute paths). */
export function resolveWorkspacePath(root, rel) {
    const base = resolve(memoryWorkspace(root));
    const target = resolve(base, rel);
    if (target !== base && !target.startsWith(`${base}/`)) {
        throw new Error(`workspace path escapes the memory root: ${JSON.stringify(rel)}`);
    }
    const baseReal = realpathOrSelf(base);
    let actual = baseReal;
    const remaining = relative(base, target).split(sep).filter(Boolean);
    for (const [index, segment] of remaining.entries()) {
        const candidate = join(actual, segment);
        try {
            actual = realpathOrSelf(candidate);
        }
        catch (err) {
            if (err.code === "ENOENT") {
                actual = join(actual, ...remaining.slice(index));
                break;
            }
            throw err;
        }
        if (actual !== baseReal && !actual.startsWith(`${baseReal}${sep}`)) {
            throw new Error(`workspace path escapes the memory root: ${JSON.stringify(rel)}`);
        }
    }
    return actual;
}
function realpathOrSelf(path) {
    try {
        return realpathSync(path);
    }
    catch (err) {
        if (err.code === "ENOENT") {
            return path;
        }
        throw err;
    }
}
// --------------------------------------------------------- state tree fence
/** Thrown when a path inside the store's `state/` tree is not what the store
 *  layout requires: a symlinked component, an escaping relative path, or a
 *  component that resolves outside the store root. */
export class StateLayoutError extends Error {
    rel;
    constructor(rel, reason) {
        super(`unsafe state path ${JSON.stringify(rel)}: ${reason}`);
        this.name = "StateLayoutError";
        this.rel = rel;
    }
}
/** Split a store-relative state path into components; rejects anything that is
 *  not a plain path strictly inside `state/` (absolute paths, empty/"."/".."
 *  segments, a different top-level directory). */
function stateRelSegments(rel) {
    if (typeof rel !== "string" || rel.trim() === "") {
        throw new StateLayoutError(rel, "path must be a non-empty string");
    }
    const normalized = rel.replaceAll("\\", "/");
    if (normalized.startsWith("/")) {
        throw new StateLayoutError(rel, "path must be store-relative, not absolute");
    }
    const segments = normalized.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
        throw new StateLayoutError(rel, "path must not contain empty, \".\" or \"..\" segments");
    }
    if (segments[0] !== "state") {
        throw new StateLayoutError(rel, "path must live under the store's state/ directory");
    }
    return segments;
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
export function assertStatePath(root, rel) {
    const segments = stateRelSegments(rel);
    const absRoot = resolve(root);
    let rootReal;
    try {
        rootReal = realpathSync(absRoot);
    }
    catch (err) {
        throw new StateLayoutError(rel, `store root is unreadable: ${String(err)}`);
    }
    let current = absRoot;
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const candidate = join(current, segment);
        let stat;
        try {
            stat = lstatSync(candidate);
        }
        catch (err) {
            if (err.code === "ENOENT") {
                // Nothing exists from here on: the remaining components are plain
                // names below a validated parent, so creating them cannot escape.
                return join(root, ...segments);
            }
            throw new StateLayoutError(rel, `component ${JSON.stringify(segment)} is unreadable: ${String(err)}`);
        }
        if (stat.isSymbolicLink()) {
            throw new StateLayoutError(rel, `component ${JSON.stringify(segment)} is a symlink (never followed)`);
        }
        let real;
        try {
            real = realpathSync(candidate);
        }
        catch (err) {
            throw new StateLayoutError(rel, `component ${JSON.stringify(segment)} is unreadable: ${String(err)}`);
        }
        if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
            throw new StateLayoutError(rel, `component ${JSON.stringify(segment)} resolves outside the store root`);
        }
        if (index < segments.length - 1 && !stat.isDirectory()) {
            throw new StateLayoutError(rel, `component ${JSON.stringify(segment)} is not a directory`);
        }
        current = candidate;
    }
    return join(root, ...segments);
}
/** Validate and (when missing) create one directory inside `state/`, 0700.
 *  The tree is re-validated after creation: the mkdir may have raced a
 *  symlink planted at one of the newly created components. */
export function ensureStateDir(root, rel) {
    assertStatePath(root, rel);
    mkdirSync(join(root, ...stateRelSegments(rel)), { recursive: true, mode: 0o700 });
    return assertStatePath(root, rel);
}
/** Validate (and create) the store's `state/` root. The layout is fixed: the
 *  state directory must be a real directory inside the store, never a symlink
 *  or an escaping mount. */
export function assertStateLayout(root) {
    return ensureStateDir(root, "state");
}
// --------------------------------------------------- migration snapshots
/** Store-relative directory holding pre-migration database snapshots. */
export const MIGRATION_SNAPSHOT_DIR = "state/snap";
/** Store-relative path of the cross-process migration lock. The lock makes the
 *  pre-v12 snapshot and the v12 DDL one critical section between processes
 *  first-opening the same store (R4V-3): without it two migrators each copy the
 *  whole database and race the schema switch ("table ... already exists" out of
 *  VACUUM INTO, two "pre-v12" images where one is already v12). */
export const MIGRATION_LOCK_REL = "state/migration.lock";
/** Fenced absolute path of the migration lock file. Its parent `state/` must be
 *  a real directory inside the store, so a symlinked/escaping state tree aborts
 *  the open BEFORE any snapshot or DDL runs. */
export function migrationLockPath(root) {
    ensureStateDir(root, "state");
    return assertStatePath(root, MIGRATION_LOCK_REL);
}
/** How many pre-migration snapshots the store keeps: the newest is the rollback
 *  image for the current migration, older ones only matter for a downgrade /
 *  re-upgrade cycle, and each is a whole-database copy (R4V-P1). */
export const MIGRATION_SNAPSHOT_KEEP = 3;
/** Snapshot names this module manages; narrower than the directory so an
 *  operator file placed in state/snap is never deleted by retention. */
const MIGRATION_SNAPSHOT_NAME_RE = /^pre-v12-[0-9A-Za-z_-]+\.sqlite$/;
/** Existing pre-v12 snapshots, newest first (absolute paths). Every component is
 *  fenced and each entry is lstat'ed: a symlink or non-regular file planted in
 *  state/snap is skipped, never followed for a read or a delete. */
export function listMigrationSnapshots(root) {
    const dir = assertStatePath(root, MIGRATION_SNAPSHOT_DIR);
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    const found = [];
    for (const name of names) {
        if (!MIGRATION_SNAPSHOT_NAME_RE.test(name)) {
            continue;
        }
        const path = join(dir, name);
        try {
            const stat = lstatSync(path);
            if (!stat.isFile()) {
                continue;
            }
            found.push({ path, mtimeMs: stat.mtimeMs });
        }
        catch {
            // vanished or unreadable entry: skip it rather than fail the whole listing
        }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found.map((entry) => entry.path);
}
/** Bound the snapshot directory to its newest `keep` images. Returns the
 *  store-relative paths it deleted (for the migration audit line). */
export function removeMigrationSnapshots(root) {
    const removed = [];
    for (const path of listMigrationSnapshots(root)) {
        try {
            unlinkSync(path);
            removed.push(relative(root, path));
        }
        catch {
            // best effort: a hard purge must not fail because a snapshot is busy
        }
    }
    return removed;
}
export function pruneMigrationSnapshots(root, keep = MIGRATION_SNAPSHOT_KEEP) {
    const kept = Math.max(1, Math.floor(keep));
    const removed = [];
    for (const path of listMigrationSnapshots(root).slice(kept)) {
        try {
            unlinkSync(path);
            removed.push(relative(root, path));
        }
        catch {
            // best effort: retention is disk hygiene, never a migration precondition
        }
    }
    return removed;
}
/** Absolute, fenced path of one pre-migration snapshot file. The `state/snap`
 *  directory is created (and re-validated) first: a symlinked state/ tree
 *  aborts the caller instead of redirecting a whole-database copy outside the
 *  store. The stamp is reduced to filename-safe characters so a timestamp can
 *  never smuggle a path component in. */
export function migrationSnapshotPath(root, stamp) {
    // Only [0-9A-Za-z_-] survives: dots are folded because a run of them can
    // spell ".." even though the fence would still resolve it inside the store.
    const safe = stamp.replace(/[^0-9A-Za-z_-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
    ensureStateDir(root, MIGRATION_SNAPSHOT_DIR);
    return assertStatePath(root, `${MIGRATION_SNAPSHOT_DIR}/pre-v12-${safe}.sqlite`);
}
