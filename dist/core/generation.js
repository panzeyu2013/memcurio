import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { atomicWrite, withFileLock } from "./transaction.js";
import { assertWorkspaceRel, MAX_WORKSPACE_FILE_BYTES } from "./workspace.js";
import { Index } from "./db.js";
import { indexDb, memoryWorkspace, resolveWorkspacePath } from "./paths.js";
import { utf8ByteLength } from "./utf8.js";
/** Thrown when the current on-disk content of a target is neither the
 * `before` nor the `after` side (a hand edit, a symlink, an oversized
 * file). The generation is atomically parked under state/conflicts/<id>/ and
 * must never be retried (review S3). */
export class GenerationConflictError extends Error {
    detail;
    constructor(detail) {
        super(`generation ${detail.id} content conflict on ${detail.kind}/${detail.rel}: ${detail.reason} (parked in ${detail.bundlePath})`);
        this.detail = detail;
        this.name = "GenerationConflictError";
    }
}
/** Thrown when recovery could not make the store safe. The run MUST abort
 * before planning/committing anything (review S2); the pending marker keeps
 * the read face degraded until a later recovery succeeds. */
export class RecoveryPendingError extends Error {
    result;
    constructor(result) {
        super(`crash recovery is pending: failed=[${result.failed.map((item) => item.id).join(",")}] skipped=[${result.skipped.join(",")}] conflicts=[${result.conflicts.length}]`);
        this.result = result;
        this.name = "RecoveryPendingError";
    }
}
const GENERATION_DIR = "state/consolidation";
const CONFLICTS_DIR = "state/conflicts";
const RECOVERY_MARKER = "state/recovery_pending.json";
const ORPHAN_STAGING_GRACE_MS = 30_000;
const MANIFEST_ID_RE = /^[a-z0-9-]{16,80}$/;
function generationRoot(root) {
    return join(root, GENERATION_DIR);
}
function conflictRoot(root) {
    return join(root, CONFLICTS_DIR);
}
function recoveryMarkerPath(root) {
    return join(root, RECOVERY_MARKER);
}
function generationPath(root, id) {
    if (!MANIFEST_ID_RE.test(id)) {
        throw new Error(`invalid consolidation generation id: ${JSON.stringify(id)}`);
    }
    return join(generationRoot(root), id);
}
function manifestPath(root, id) {
    return join(generationPath(root, id), "manifest.json");
}
function hashSnapshot(value) {
    return createHash("sha256")
        .update(JSON.stringify({ present: value.present, content: value.present ? value.content : "" }))
        .digest("hex");
}
function sortedKeys(...snapshots) {
    return [...new Set(snapshots.flatMap((snapshot) => Object.keys(snapshot)))].sort((a, b) => a.localeCompare(b));
}
function stagePath(root, id, side, kind, rel) {
    const safe = assertWorkspaceRel(rel);
    const target = resolve(generationPath(root, id), kind, side, safe);
    const base = resolve(generationPath(root, id));
    if (target !== base && !target.startsWith(`${base}/`)) {
        throw new Error(`generation staging path escapes its directory: ${JSON.stringify(rel)}`);
    }
    return target;
}
function writeStagedSnapshot(root, id, side, kind, rel, snapshot) {
    if (!snapshot.present) {
        return undefined;
    }
    const absolute = stagePath(root, id, side, kind, rel);
    atomicWrite(absolute, snapshot.content);
    return relative(generationPath(root, id), absolute);
}
function emptySnapshot() {
    return { present: false, content: "" };
}
function normalizeSnapshot(snapshot) {
    return snapshot?.present ? { present: true, content: snapshot.content } : emptySnapshot();
}
// --------------------------------------------------------- recovery marker
/** Write the read-face degradation marker. It is written BEFORE the manifest
 * is published so a crash can never expose a half-applied generation without
 * the marker (and is re-asserted on commit). */
export function markRecoveryPending(root, state) {
    atomicWrite(recoveryMarkerPath(root), `${JSON.stringify(state, null, 2)}\n`);
}
export function readRecoveryPending(root) {
    let raw;
    try {
        raw = readFileSync(recoveryMarkerPath(root), "utf-8");
    }
    catch {
        return undefined;
    }
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== "object") {
            return undefined;
        }
        const state = value;
        if (typeof state.id !== "string" || typeof state.at !== "string") {
            return undefined;
        }
        return {
            id: state.id,
            seq: typeof state.seq === "number" && Number.isInteger(state.seq) && state.seq >= 0 ? state.seq : 0,
            ...(typeof state.owner === "string" ? { owner: state.owner } : {}),
            at: state.at,
            stage: state.stage === "committed" || state.stage === "conflict" || state.stage === "failed" ? state.stage : "prepared",
        };
    }
    catch {
        return undefined;
    }
}
/** Cheap probe used by the read face (inject/read/search): one stat per call,
 * no SQLite open. */
export function isRecoveryPending(root) {
    return existsSync(recoveryMarkerPath(root));
}
export function clearRecoveryPending(root) {
    try {
        unlinkSync(recoveryMarkerPath(root));
    }
    catch (err) {
        if (err.code !== "ENOENT") {
            throw err;
        }
    }
}
/** Per-process one-shot audit for a degraded read face: the injection/read/
 * search paths can run many times per turn, one audit row per pending
 * generation is enough and keeps the audit tail readable. */
const degradedReadFaces = new Set();
/** Audit that one read face degraded because recovery is pending, then return
 * the marker state. Fire-and-forget: a degraded read must never fail because
 * diagnostics could not be written. */
export function auditRecoveryDegrade(root, face) {
    const state = readRecoveryPending(root);
    const key = `${face}:${state?.id ?? "unknown"}`;
    if (degradedReadFaces.has(key)) {
        return state;
    }
    degradedReadFaces.add(key);
    Index.create(indexDb(root))
        .then((idx) => {
        try {
            idx.audit("recovery.degraded", face, state?.id ?? "(recovery marker unreadable)");
        }
        finally {
            idx.close();
        }
    })
        .catch(() => void 0);
    return state;
}
/** Test-only, crash-faithful fault injection: `MEMCURIO_GENERATION_CRASH_AT`
 * names a protocol step, the child writes its pid to
 * `MEMCURIO_GENERATION_CRASH_READY` and SIGKILLs itself. A real SIGKILL (not a
 * thrown error) is what makes the crash tests reproduce the process-death
 * window; unset in every normal run, so it cannot leak into other tests. */
export function generationCrashPoint(point) {
    if (process.env.MEMCURIO_GENERATION_CRASH_AT !== point) {
        return;
    }
    const readyPath = process.env.MEMCURIO_GENERATION_CRASH_READY;
    if (readyPath) {
        try {
            writeFileSync(readyPath, `${process.pid}\n`);
        }
        catch {
            void 0;
        }
    }
    process.kill(process.pid, "SIGKILL");
}
// -------------------------------------------------------------- preparing
/** Prepare a durable manifest and stage both old and new contents. The
 * manifest records the generation sequence it claims and the workspace lease
 * owner that is writing it; until the database publishes the same (id, seq)
 * pair, recovery rolls the files back. */
export function prepareGeneration(root, id, beforeWorkspace, afterWorkspace, beforeBaseline, afterBaseline, scope) {
    if (!Number.isInteger(scope.seq) || scope.seq < 1) {
        throw new Error(`invalid generation sequence: ${JSON.stringify(scope.seq)}`);
    }
    if (!scope.owner) {
        throw new Error("generation scope requires the workspace lease owner");
    }
    // Validate every relative path before creating the generation directory so
    // a rejected target cannot leave an invalid orphan that recovery ignores.
    for (const rel of sortedKeys(beforeWorkspace, afterWorkspace, beforeBaseline, afterBaseline)) {
        assertWorkspaceRel(rel);
    }
    mkdirSync(generationRoot(root), { recursive: true, mode: 0o700 });
    const directory = generationPath(root, id);
    let created = false;
    try {
        mkdirSync(directory, { mode: 0o700 });
        created = true;
        // Degrade every reader from the first staged byte until recovery/commit
        // clears the marker: readers must never observe a half-applied side.
        markRecoveryPending(root, {
            id,
            seq: scope.seq,
            owner: scope.owner,
            at: new Date().toISOString(),
            stage: "prepared",
        });
        const targets = [];
        const addTargets = (kind, before, after) => {
            for (const rel of sortedKeys(before, after)) {
                const beforeValue = normalizeSnapshot(before[rel]);
                const afterValue = normalizeSnapshot(after[rel]);
                if (hashSnapshot(beforeValue) === hashSnapshot(afterValue)) {
                    continue;
                }
                targets.push({
                    kind,
                    rel: assertWorkspaceRel(rel),
                    before: {
                        present: beforeValue.present,
                        hash: hashSnapshot(beforeValue),
                        path: writeStagedSnapshot(root, id, "before", kind, rel, beforeValue),
                    },
                    after: {
                        present: afterValue.present,
                        hash: hashSnapshot(afterValue),
                        path: writeStagedSnapshot(root, id, "after", kind, rel, afterValue),
                    },
                });
            }
        };
        addTargets("workspace", beforeWorkspace, afterWorkspace);
        addTargets("baseline", beforeBaseline, afterBaseline);
        const manifest = {
            version: 2,
            id,
            seq: scope.seq,
            owner: scope.owner,
            phase: "prepared",
            createdAt: new Date().toISOString(),
            targets,
        };
        atomicWrite(manifestPath(root, id), `${JSON.stringify(manifest, null, 2)}\n`);
        generationCrashPoint("after-prepare");
        return manifest;
    }
    catch (err) {
        if (created) {
            rmSync(directory, { recursive: true, force: true });
        }
        refreshRecoveryMarker(root);
        throw err;
    }
}
function readStagedSnapshot(root, manifest, target, direction) {
    return readStagedSnapshotAt(generationPath(root, manifest.id), manifest, target, direction);
}
/** Read one staged side relative to an explicit generation directory. A
 *  conflict bundle carries the original generation directory under
 *  <bundle>/generation, so resolving a parked generation must not assume
 *  state/consolidation/<id> still exists. */
function readStagedSnapshotAt(baseDir, manifest, target, direction) {
    const side = target[direction];
    if (!side.present) {
        return emptySnapshot();
    }
    if (!side.path) {
        throw new Error(`generation ${manifest.id} is missing staged content for ${target.kind}/${target.rel}`);
    }
    const absolute = resolve(baseDir, side.path);
    const base = resolve(baseDir);
    if (absolute !== base && !absolute.startsWith(`${base}/`)) {
        throw new Error(`generation ${manifest.id} contains an unsafe staged path`);
    }
    const content = readFileSync(absolute, "utf-8");
    const snapshot = { present: true, content };
    if (hashSnapshot(snapshot) !== side.hash) {
        throw new Error(`generation ${manifest.id} staged content hash mismatch for ${target.kind}/${target.rel}`);
    }
    return snapshot;
}
// ---------------------------------------------------------- applying
/** Lexical target path (symlinks are NOT followed: the guard rejects them). */
function targetLexicalPath(root, kind, rel) {
    const safe = assertWorkspaceRel(rel);
    return kind === "workspace" ? join(memoryWorkspace(root), safe) : join(memoryWorkspace(root), ".baseline", safe);
}
/** The lock path must stay identical to src/core/workspace.ts#lockPathFor so a
 * generation apply serializes with hand edits going through
 * writeWorkspaceText/writeRolloutSummary (they share one lock per target). */
function targetLockPath(root, kind, rel) {
    const safe = assertWorkspaceRel(rel);
    const lockRel = kind === "workspace" ? safe : `.baseline/${safe}`;
    return join(root, "state", "locks", `${createHash("sha1").update(resolve(memoryWorkspace(root), lockRel)).digest("hex")}.lock`);
}
function readCurrentTarget(root, kind, rel) {
    const path = targetLexicalPath(root, kind, rel);
    let stat;
    try {
        stat = lstatSync(path);
    }
    catch (err) {
        if (err.code === "ENOENT") {
            return { snapshot: emptySnapshot(), regular: true };
        }
        throw err;
    }
    if (stat.isSymbolicLink()) {
        return { snapshot: emptySnapshot(), regular: false, note: "target is a symlink (never followed)" };
    }
    if (!stat.isFile()) {
        return { snapshot: emptySnapshot(), regular: false, note: "target is not a regular file" };
    }
    if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
        return { snapshot: emptySnapshot(), regular: false, note: `target exceeds ${MAX_WORKSPACE_FILE_BYTES} bytes` };
    }
    return { snapshot: { present: true, content: readFileSync(path, "utf-8") }, regular: true };
}
function uniqueConflictBundle(root, id) {
    const base = conflictRoot(root);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    let candidate = join(base, id);
    for (let index = 2; index <= 100 && existsSync(candidate); index += 1) {
        candidate = join(base, `${id}-${String(index)}`);
    }
    return candidate;
}
/** Atomically park a generation: the current target content (when the guard
 * rejected a write), the staged after/before sides and the manifest all move
 * under state/conflicts/<id>/, so the manifest can never be retried and a
 * human can inspect exactly what was on disk and what was about to be written
 * (review S3). */
function quarantineGeneration(root, input, opts = {}) {
    const { manifest } = input;
    const bundle = uniqueConflictBundle(root, manifest.id);
    mkdirSync(bundle, { recursive: true, mode: 0o700 });
    const current = input.current;
    if (current?.regular && current.snapshot.present && input.kind !== undefined && input.rel !== undefined) {
        const safe = assertWorkspaceRel(input.rel);
        atomicWrite(join(bundle, "current", input.kind, safe), current.snapshot.content);
    }
    const blocking = input.blocking ?? true;
    const details = {
        version: 1,
        id: manifest.id,
        seq: manifest.seq,
        owner: manifest.owner,
        phase: manifest.phase,
        legacy: manifest.legacy === true,
        blocking,
        at: new Date().toISOString(),
        reason: input.reason,
        ...(input.kind !== undefined ? { target: { kind: input.kind, rel: input.rel ?? "" } } : {}),
        ...(current !== undefined
            ? {
                current: {
                    present: current.snapshot.present,
                    hash: hashSnapshot(current.snapshot),
                    regular: current.regular,
                    ...(current.note !== undefined ? { note: current.note } : {}),
                },
            }
            : {}),
    };
    atomicWrite(join(bundle, "conflict.json"), `${JSON.stringify(details, null, 2)}\n`);
    const generationDirectory = generationPath(root, manifest.id);
    if (existsSync(generationDirectory)) {
        renameSync(generationDirectory, join(bundle, "generation"));
    }
    if (blocking) {
        markRecoveryPending(root, {
            id: manifest.id,
            seq: manifest.seq,
            owner: manifest.owner,
            at: new Date().toISOString(),
            stage: "conflict",
        });
    }
    opts.onQuarantine?.({ id: manifest.id, reason: input.reason, path: bundle });
    return bundle;
}
function writeBaselineSnapshot(root, rel, snapshot) {
    const target = resolveWorkspacePath(root, `.baseline/${assertWorkspaceRel(rel)}`);
    if (!snapshot.present) {
        try {
            unlinkSync(target);
        }
        catch (err) {
            if (err.code !== "ENOENT") {
                throw err;
            }
        }
        return;
    }
    atomicWrite(target, snapshot.content);
}
function deleteLexicalWorkspaceTarget(root, kind, rel) {
    const path = targetLexicalPath(root, kind, rel);
    try {
        unlinkSync(path);
    }
    catch (err) {
        if (err.code !== "ENOENT") {
            throw err;
        }
    }
}
/** Apply one target after proving the current content is one of the two sides
 * this generation staged (review S3). The read+write happens under the same
 * per-target file lock every other workspace writer uses, and the target must
 * be a regular file (a symlink is parked, never followed). */
function applyTarget(root, manifest, target, direction, opts) {
    const desired = readStagedSnapshot(root, manifest, target, direction);
    if (desired.present && utf8ByteLength(desired.content) > MAX_WORKSPACE_FILE_BYTES) {
        throw new Error(`generation ${manifest.id} refuses to write ${target.kind}/${target.rel}: staged content exceeds ${MAX_WORKSPACE_FILE_BYTES} bytes`);
    }
    withFileLock(targetLockPath(root, target.kind, target.rel), () => {
        const current = readCurrentTarget(root, target.kind, target.rel);
        const currentHash = current.regular ? hashSnapshot(current.snapshot) : undefined;
        const matches = currentHash !== undefined && (currentHash === target.before.hash || currentHash === target.after.hash);
        if (!matches) {
            const reason = current.regular ? "current content is neither the before nor the after side" : (current.note ?? "target is not writable");
            const bundle = quarantineGeneration(root, { manifest, reason, kind: target.kind, rel: target.rel, current }, opts);
            throw new GenerationConflictError({ id: manifest.id, kind: target.kind, rel: target.rel, reason, bundlePath: bundle });
        }
        if (desired.present) {
            if (target.kind === "workspace") {
                atomicWrite(resolveWorkspacePath(root, target.rel), desired.content);
            }
            else {
                writeBaselineSnapshot(root, target.rel, desired);
            }
        }
        else {
            deleteLexicalWorkspaceTarget(root, target.kind, target.rel);
        }
    });
}
/** Apply one side of a generation. On an injected or real I/O failure the
 * manifest remains in place; recovery deterministically chooses either the old
 * or new side from the SQLite marker. On a hand edit (content conflict) the
 * manifest is parked under state/conflicts and removed from the recovery set. */
export function applyGeneration(root, manifest, direction, opts = {}) {
    let applied = 0;
    const targets = [...manifest.targets].sort((a, b) => `${a.kind}/${a.rel}`.localeCompare(`${b.kind}/${b.rel}`));
    for (const target of targets) {
        opts.fence?.(manifest.owner);
        applyTarget(root, manifest, target, direction, opts);
        applied += 1;
        if (opts.failAfter !== undefined && applied >= opts.failAfter) {
            throw new Error(`injected generation failure after ${applied} target(s)`);
        }
        if (applied === 1) {
            generationCrashPoint("mid-apply");
        }
    }
    generationCrashPoint("after-apply");
}
export function markGenerationCommitted(root, manifest) {
    const committed = { ...manifest, phase: "committed" };
    atomicWrite(manifestPath(root, manifest.id), `${JSON.stringify(committed, null, 2)}\n`);
    markRecoveryPending(root, {
        id: committed.id,
        seq: committed.seq,
        owner: committed.owner,
        at: new Date().toISOString(),
        stage: "committed",
    });
    return committed;
}
export function discardGeneration(root, id) {
    rmSync(generationPath(root, id), { recursive: true, force: true });
    refreshRecoveryMarker(root);
}
// -------------------------------------------------------------- inspecting
function parseManifest(root, id) {
    try {
        return parseManifestValue(JSON.parse(readFileSync(manifestPath(root, id), "utf-8")), id);
    }
    catch {
        return undefined;
    }
}
/** Read a manifest that no longer lives under state/consolidation (a generation
 *  parked in a conflict bundle keeps its manifest under <bundle>/generation/). */
function parseManifestAt(directory, id) {
    try {
        return parseManifestValue(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf-8")), id);
    }
    catch {
        return undefined;
    }
}
function parseManifestValue(value, id) {
    if (!value || typeof value !== "object") {
        return undefined;
    }
    const manifest = value;
    const isLegacy = manifest.version === 1;
    const isCurrent = manifest.version === 2 && typeof manifest.seq === "number" && Number.isInteger(manifest.seq) && manifest.seq >= 0 && typeof manifest.owner === "string";
    const phase = manifest.phase;
    if ((!isCurrent && !isLegacy) ||
        manifest.id !== id ||
        (phase !== "prepared" && phase !== "committed") ||
        !Array.isArray(manifest.targets)) {
        return undefined;
    }
    const rawTargets = manifest.targets;
    // Structural validation of every target: a manifest that parses as JSON
    // but has malformed targets would crash applyGeneration deep inside
    // recovery and wedge every subsequent start (recovery has no per-item
    // guard). Treat such manifests as invalid instead — recovery tooling can
    // then report them instead of wedging.
    for (const target of rawTargets) {
        const t = target;
        if ((t.kind !== "workspace" && t.kind !== "baseline") ||
            typeof t.rel !== "string" ||
            typeof t.before?.present !== "boolean" ||
            typeof t.before?.hash !== "string" ||
            typeof t.after?.present !== "boolean" ||
            typeof t.after?.hash !== "string") {
            return undefined;
        }
    }
    const targets = rawTargets;
    const createdAt = typeof manifest.createdAt === "string" ? manifest.createdAt : new Date(0).toISOString();
    if (isLegacy) {
        return {
            version: 2,
            id,
            seq: 0,
            owner: "",
            phase,
            createdAt,
            targets,
            legacy: true,
        };
    }
    return {
        version: 2,
        id,
        seq: manifest.seq,
        owner: manifest.owner,
        phase,
        createdAt,
        targets,
    };
}
function pendingManifests(root) {
    const dir = generationRoot(root);
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    return names
        .filter((name) => MANIFEST_ID_RE.test(name))
        .map((id) => parseManifest(root, id))
        .filter((manifest) => Boolean(manifest))
        .sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
/** Read-only inspection for recovery and audit. Unlike recovery, this also
 * reports an orphaned or malformed generation directory instead of silently
 * ignoring it. */
export function inspectGenerationManifests(root) {
    const dir = generationRoot(root);
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    return names
        .filter((name) => MANIFEST_ID_RE.test(name))
        .map((id) => {
        const manifest = parseManifest(root, id);
        return manifest
            ? {
                id,
                phase: manifest.phase,
                createdAt: manifest.createdAt,
                targetCount: manifest.targets.length,
                seq: manifest.seq,
                owner: manifest.owner,
                legacy: manifest.legacy === true,
            }
            : { id, phase: "invalid" };
    })
        .sort((a, b) => a.id.localeCompare(b.id));
}
/** Everything parked under state/conflicts for inspection/status. */
export function inspectConflictBundles(root) {
    let names;
    try {
        names = readdirSync(conflictRoot(root));
    }
    catch {
        return [];
    }
    const bundles = [];
    for (const name of names.filter((item) => MANIFEST_ID_RE.test(item.replace(/-\d+$/, ""))).sort()) {
        const path = join(conflictRoot(root), name);
        let meta;
        try {
            meta = JSON.parse(readFileSync(join(path, "conflict.json"), "utf-8"));
        }
        catch {
            continue;
        }
        if (meta === undefined) {
            continue;
        }
        bundles.push({
            id: name,
            path,
            blocking: meta.blocking !== false,
            ...(typeof meta.reason === "string" ? { reason: meta.reason } : {}),
            ...(typeof meta.at === "string" ? { at: meta.at } : {}),
        });
    }
    return bundles;
}
/** Blocking conflict bundles: each one keeps further generation commits and
 * the read face degraded until an operator resolves it (review P1-3). */
export function unresolvedConflictBundles(root) {
    return inspectConflictBundles(root)
        .filter((bundle) => bundle.blocking)
        .map((bundle) => bundle.path);
}
/** Generation directories that carry a manifest file this version cannot
 * parse: they may hide a half-applied side, so recovery must ask for a human
 * instead of ignoring them. */
function invalidManifestIds(root) {
    let names;
    try {
        names = readdirSync(generationRoot(root));
    }
    catch {
        return [];
    }
    return names
        .filter((name) => MANIFEST_ID_RE.test(name))
        .filter((name) => existsSync(manifestPath(root, name)) && parseManifest(root, name) === undefined)
        .sort();
}
/** True while any manifest, invalid manifest or blocking conflict bundle
 * remains (the exact condition the read face degrades on). */
export function hasPendingRecovery(root) {
    return (pendingManifests(root).length > 0 || invalidManifestIds(root).length > 0 || unresolvedConflictBundles(root).length > 0);
}
/** Remove one resolved conflict bundle and re-evaluate the degradation marker.
 * Operator action (docs/operations); returns false when it did not exist.
 * TODO(A8, owner=restore/ops): there is no operator CLI for the conflict
 * bundle yet — restore.ts only refuses while one is pending. The CLI/API
 * surface for inspecting + resolving state/conflicts belongs to A8/A7 docs. */
export function clearRecoveryConflict(root, id) {
    const bundle = join(conflictRoot(root), id);
    if (!existsSync(bundle)) {
        return false;
    }
    rmSync(bundle, { recursive: true, force: true });
    refreshRecoveryMarker(root);
    return true;
}
function locateConflictBundle(root, id, explicit) {
    const base = resolve(conflictRoot(root));
    const candidates = [];
    if (explicit !== undefined) {
        candidates.push(resolve(explicit));
    }
    else {
        if (!MANIFEST_ID_RE.test(id)) {
            throw new Error(`invalid conflict bundle id: ${JSON.stringify(id)}`);
        }
        candidates.push(join(base, id));
        try {
            for (const name of readdirSync(base)) {
                if (name !== id && name.startsWith(`${id}-`)) {
                    candidates.push(join(base, name));
                }
            }
        }
        catch {
            // no conflict directory: the explicit candidate below reports not-found
        }
    }
    for (const candidate of candidates) {
        const inside = candidate === base || candidate.startsWith(`${base}${sep}`);
        if (inside && existsSync(candidate)) {
            return candidate;
        }
    }
    throw new Error(`conflict bundle ${JSON.stringify(id)} not found under ${base}`);
}
/** Write one resolved side of a parked generation to its target under the same
 *  per-target lock every workspace writer uses. The caller proved the target is
 *  a regular file (never a symlink) before choosing it. */
function writeResolvedTarget(root, kind, rel, snapshot) {
    withFileLock(targetLockPath(root, kind, rel), () => {
        if (snapshot.present) {
            if (kind === "workspace") {
                atomicWrite(resolveWorkspacePath(root, rel), snapshot.content);
            }
            else {
                writeBaselineSnapshot(root, rel, snapshot);
            }
            return;
        }
        deleteLexicalWorkspaceTarget(root, kind, rel);
    });
}
/**
 * Converge ONE parked conflict bundle (review R1R-2). A mid-apply hand edit used
 * to leave a mixed generation behind: the earlier targets kept the after side,
 * the conflicting target kept the hand edit and the bundle blocked the store
 * forever. The bundle still carries the full manifest and BOTH staged sides, so
 * a resolution is deterministic:
 *
 * - rollback-to-before (only for a generation the database did NOT commit):
 *   every target still on the after side is restored to before; hand-edited
 *   targets are kept untouched (the operator bytes are never overwritten); the
 *   bundle and the degradation marker are removed.
 * - accept-current (only for the committed generation, e.g. a forward recovery
 *   that hit a hand edit): every target still on the before side is advanced to
 *   after; hand-edited targets are kept and reported.
 *
 * The database marker decides which one is legal: rolling back a committed
 * generation (or forwarding an uncommitted one) would contradict SQLite, so the
 * wrong choice is refused instead of silently corrupting the store.
 */
export async function resolveConflictBundle(root, id, resolution, opts = {}) {
    const bundlePath = locateConflictBundle(root, id, opts.bundlePath);
    const generationDir = join(bundlePath, "generation");
    const manifest = parseManifestAt(generationDir, id);
    if (!manifest) {
        throw new Error(`conflict bundle ${id} has no readable manifest (${bundlePath}); inspect the directory and remove it by hand`);
    }
    const idx = await Index.create(indexDb(root));
    try {
        const marker = idx.consolidationGeneration();
        const committed = marker.id === manifest.id && marker.seq === manifest.seq;
        if (committed && resolution !== "accept-current") {
            throw new Error(`generation ${id} is the generation the database committed; rolling it back would contradict the SQLite marker. Use accept-current.`);
        }
        if (!committed && resolution !== "rollback-to-before") {
            throw new Error(`generation ${id} was never committed by the database; there is no after side to accept. Use rollback-to-before.`);
        }
        const result = { id, resolution, bundlePath, written: [], kept: [], unchanged: [] };
        const targets = [...manifest.targets].sort((a, b) => `${a.kind}/${a.rel}`.localeCompare(`${b.kind}/${b.rel}`));
        for (const target of targets) {
            const before = readStagedSnapshotAt(generationDir, manifest, target, "before");
            const after = readStagedSnapshotAt(generationDir, manifest, target, "after");
            const desired = resolution === "rollback-to-before" ? before : after;
            const expected = resolution === "rollback-to-before" ? after : before;
            const label = `${target.kind}/${target.rel}`;
            const current = readCurrentTarget(root, target.kind, target.rel);
            if (!current.regular) {
                result.kept.push(label);
                continue;
            }
            const currentHash = hashSnapshot(current.snapshot);
            if (currentHash === hashSnapshot(desired)) {
                result.unchanged.push(label);
                continue;
            }
            if (currentHash !== hashSnapshot(expected)) {
                // A hand edit (or other foreign bytes): the operator content wins over
                // an automatic resolution; report it instead of overwriting it.
                result.kept.push(label);
                continue;
            }
            writeResolvedTarget(root, target.kind, target.rel, desired);
            result.written.push(label);
        }
        rmSync(bundlePath, { recursive: true, force: true });
        refreshRecoveryMarker(root);
        try {
            idx.audit("recovery.conflict_resolved", resolution, `id=${id}; written=${String(result.written.length)}; kept=${String(result.kept.length)}; actor=${opts.actor ?? "operator"}`);
        }
        catch {
            // Diagnostics must never fail a resolution whose writes already converged.
        }
        return result;
    }
    finally {
        idx.close();
    }
}
/** Recompute the read-face marker from what is actually on disk: a pending
 * manifest, an unresolved conflict bundle, or nothing (clear). */
export function refreshRecoveryMarker(root) {
    const manifests = pendingManifests(root);
    const latest = manifests[manifests.length - 1];
    if (latest !== undefined) {
        markRecoveryPending(root, {
            id: latest.id,
            seq: latest.seq,
            owner: latest.owner,
            at: new Date().toISOString(),
            stage: latest.phase === "committed" ? "committed" : "prepared",
        });
        return;
    }
    const invalid = invalidManifestIds(root);
    if (invalid.length > 0) {
        markRecoveryPending(root, {
            id: invalid[0] ?? "invalid-manifest",
            seq: 0,
            at: new Date().toISOString(),
            stage: "failed",
        });
        return;
    }
    const conflicts = unresolvedConflictBundles(root);
    if (conflicts.length > 0) {
        markRecoveryPending(root, {
            id: relative(conflictRoot(root), conflicts[0] ?? "").split("/")[0] ?? "conflict",
            seq: 0,
            at: new Date().toISOString(),
            stage: "conflict",
        });
        return;
    }
    clearRecoveryPending(root);
}
// ---------------------------------------------------------------- recovery
/** Recover every leftover generation. `marker`/`seq` come from SQLite in the
 * same workspace and are authoritative:
 *  - (id, seq) equals the committed marker: finish the after side (forward);
 *  - manifest sequence greater than the committed one: the DB never committed,
 *    restore the before side (rollback);
 *  - older/other manifest: a newer commit already happened — park it under
 *    state/conflicts without writing anything.
 * Manifests whose owner still holds a live workspace lease are skipped.
 * Throws {@link RecoveryPendingError} at the end when the store is not safe. */
export function recoverPendingGenerations(root, options) {
    if (!Number.isInteger(options.seq) || options.seq < 0) {
        throw new Error(`invalid committed generation sequence: ${JSON.stringify(options.seq)}`);
    }
    const marker = options.marker;
    const recovered = [];
    const failed = [];
    const skipped = [];
    const conflicts = [];
    const isLeaseLive = options.isLeaseLive ?? (() => false);
    const quarantine = (manifest, reason, blocking) => {
        const bundle = quarantineGeneration(root, { manifest, reason, blocking }, options);
        conflicts.push(bundle);
        recovered.push(`${manifest.id}:isolate`);
    };
    // A kill during staging can leave a directory before manifest.json is
    // atomically published. No workspace/baseline target can have been applied
    // at that point, so this specific orphan class is safe to discard. A present
    // but malformed manifest remains untouched for manual inspection.
    let names = [];
    try {
        names = readdirSync(generationRoot(root));
    }
    catch {
        names = [];
    }
    for (const id of names.filter((name) => MANIFEST_ID_RE.test(name))) {
        let oldEnough = false;
        try {
            oldEnough = Date.now() - statSync(generationPath(root, id)).mtimeMs > ORPHAN_STAGING_GRACE_MS;
        }
        catch {
            // A concurrent cleanup won the race.
        }
        if (oldEnough && !existsSync(manifestPath(root, id))) {
            discardGeneration(root, id);
            recovered.push(`${id}:discard-orphan`);
        }
    }
    const rollbacks = [];
    const forwards = [];
    const isolates = [];
    for (const manifest of pendingManifests(root)) {
        if (manifest.owner && isLeaseLive(manifest.owner)) {
            // Another writer's lease is still valid: never touch its generation.
            skipped.push(`${manifest.id}:skip-lease`);
            recovered.push(`${manifest.id}:skip-lease`);
            continue;
        }
        if (manifest.legacy) {
            if (marker !== undefined && marker === manifest.id) {
                forwards.push(manifest);
            }
            else if (manifest.phase === "committed") {
                isolates.push({ manifest, reason: "legacy-committed-without-marker", blocking: true });
            }
            else {
                rollbacks.push(manifest);
            }
            continue;
        }
        if (marker !== undefined && marker === manifest.id && manifest.seq === options.seq) {
            forwards.push(manifest);
            continue;
        }
        if (marker !== undefined && marker === manifest.id) {
            // The DB marker names this generation but the sequence metadata is
            // inconsistent (restored/edited DB): the files could be one side or the
            // other. Never write — park it and keep the store degraded until a human
            // decides (review S1/S5).
            isolates.push({ manifest, reason: "marker-id-with-seq-mismatch", blocking: true });
            continue;
        }
        if (manifest.phase === "committed") {
            // A committed manifest without the matching marker cannot prove its own
            // commit: never trust the phase alone (review S5).
            isolates.push({ manifest, reason: "committed-without-authenticated-marker", blocking: true });
            continue;
        }
        if (marker === undefined || manifest.seq > options.seq) {
            rollbacks.push(manifest);
            continue;
        }
        // A stale prepare (or a same-sequence loser) was never authenticated by
        // the database; park it without writing. No mixed generation can come
        // from this branch, so it does not block future commits.
        isolates.push({
            manifest,
            reason: manifest.seq === options.seq ? "same-seq-other-generation" : "stale-generation",
            blocking: false,
        });
    }
    // Unwind newest-first so an interrupted chain of preparations restores the
    // oldest before side last.
    rollbacks.sort((a, b) => b.seq - a.seq || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    for (const manifest of rollbacks) {
        try {
            applyGeneration(root, manifest, "before", { onQuarantine: options.onQuarantine });
            discardGeneration(root, manifest.id);
            recovered.push(`${manifest.id}:rollback`);
        }
        catch (err) {
            if (err instanceof GenerationConflictError) {
                conflicts.push(err.detail.bundlePath);
                recovered.push(`${manifest.id}:conflict`);
                continue;
            }
            failed.push({ id: manifest.id, error: String(err) });
            recovered.push(`${manifest.id}:skip-failed:${String(err)}`);
        }
    }
    for (const manifest of forwards) {
        try {
            applyGeneration(root, manifest, "after", { onQuarantine: options.onQuarantine });
            discardGeneration(root, manifest.id);
            recovered.push(`${manifest.id}:forward`);
        }
        catch (err) {
            if (err instanceof GenerationConflictError) {
                conflicts.push(err.detail.bundlePath);
                recovered.push(`${manifest.id}:conflict`);
                continue;
            }
            failed.push({ id: manifest.id, error: String(err) });
            recovered.push(`${manifest.id}:skip-failed:${String(err)}`);
        }
    }
    for (const item of isolates) {
        try {
            quarantine(item.manifest, item.reason, item.blocking);
        }
        catch (err) {
            failed.push({ id: item.manifest.id, error: String(err) });
            recovered.push(`${item.manifest.id}:skip-failed:${String(err)}`);
        }
    }
    refreshRecoveryMarker(root);
    const pending = hasPendingRecovery(root);
    const result = { recovered, failed, skipped, conflicts, pending };
    if (pending) {
        throw new RecoveryPendingError(result);
    }
    return result;
}
