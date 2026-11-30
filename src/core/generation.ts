import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { atomicWrite, withFileLock } from "./transaction.js";
import { assertWorkspaceRel, MAX_WORKSPACE_FILE_BYTES } from "./workspace.js";
import { Index } from "./db.js";
import { assertStatePath, ensureStateDir, indexDb, memoryWorkspace, resolveWorkspacePath } from "./paths.js";
import { recordSecurityEvent } from "./security-ledger.js";
import { utf8ByteLength } from "./utf8.js";

/** A file snapshot used by the generation protocol. `present` is kept
 * separate from `content` so an empty file and a deleted file cannot be
 * confused during crash recovery. */
export interface GenerationFileSnapshot {
  present: boolean;
  content: string;
}

type GenerationTargetKind = "workspace" | "baseline";

interface GenerationTarget {
  kind: GenerationTargetKind;
  rel: string;
  before: { present: boolean; hash: string; path?: string };
  after: { present: boolean; hash: string; path?: string };
}

/** Durable description of one file generation. `seq` and `owner` are the
 * concurrency fence added by the A1 remediation:
 *  - `seq` is the monotonic workspace generation sequence the DB commit will
 *    publish. Recovery only forwards the manifest whose (id, seq) matches the
 *    committed marker; an older manifest can never roll back a newer commit
 *    (review S1) and a newer manifest can never be forced forward.
 *  - `owner` is the workspace lease owner that prepared the generation.
 *    Recovery only touches a manifest whose owner no longer holds an
 *    unexpired lease (review S4). */
export interface GenerationManifest {
  version: 2;
  id: string;
  seq: number;
  owner: string;
  phase: "prepared" | "committed";
  createdAt: string;
  targets: GenerationTarget[];
  /** Optional per-generation write bound for an operator snapshot (hard purge
   *  of a hand-edited >1 MiB document). Absent means the strict 1 MiB
   *  model-facing policy limit. Recovery reads it from the manifest, so a
   *  crash-interrupted purge can still forward/roll back a large target. */
  maxFileBytes?: number;
  /** True for a manifest written by the pre-seq protocol (version 1). Such a
   *  manifest carries no sequence/owner; recovery only forwards it when the
   *  SQLite marker names it and otherwise rolls it back behind the content
   *  guard (never trusts `phase: "committed"` alone — review S5). */
  legacy?: true;
}

export type GenerationDirection = "before" | "after";

/** The lease owner and sequence reservation for a new generation. The caller
 * must hold the workspace write lease under `owner`; `seq` is the sequence
 * the DB commit transaction will publish. */
export interface GenerationScope {
  owner: string;
  seq: number;
}

export interface ApplyGenerationOptions {
  /** Test-only fault injection. The manifest is deliberately left pending so
   * recovery can be exercised as if the process had been killed. */
  failAfter?: number;
  /** Called before every target write with the manifest owner. The caller
   * validates that the owner still holds the workspace lease; throwing aborts
   * the apply with no further writes (review S4 "ContentionError 后不写"). */
  fence?: (owner: string) => void;
  /** Called once for every conflict bundle parked by this apply/recovery. */
  onQuarantine?: (info: { id: string; reason: string; path: string }) => void;
}

/** Thrown when the current on-disk content of a target is neither the
 * `before` nor the `after` side (a hand edit, a symlink, an oversized
 * file). The generation is atomically parked under state/conflicts/<id>/ and
 * must never be retried (review S3). */
export class GenerationConflictError extends Error {
  constructor(
    readonly detail: { id: string; kind: GenerationTargetKind; rel: string; reason: string; bundlePath: string },
  ) {
    super(`generation ${detail.id} content conflict on ${detail.kind}/${detail.rel}: ${detail.reason} (parked in ${detail.bundlePath})`);
    this.name = "GenerationConflictError";
  }
}

/** Reported manifest so recovery tooling can surface what still needs
 * attention. */
export interface GenerationRecoveryFailure {
  id: string;
  error: string;
}

export interface GenerationRecoveryResult {
  /** `<id>:<outcome>` lines in processing order. */
  recovered: string[];
  /** Manifests that still need recovery attention (kept in place). */
  failed: GenerationRecoveryFailure[];
  /** Manifests skipped because their owner's lease is still live. */
  skipped: string[];
  /** Conflict bundles parked under state/conflicts during this pass. */
  conflicts: string[];
  /** True while any manifest or unresolved conflict bundle remains. */
  pending: boolean;
}

/** Thrown when recovery could not make the store safe. The run MUST abort
 * before planning/committing anything (review S2); the pending marker keeps
 * the read face degraded until a later recovery succeeds. */
export class RecoveryPendingError extends Error {
  constructor(readonly result: GenerationRecoveryResult) {
    super(
      `crash recovery is pending: failed=[${result.failed.map((item) => item.id).join(",")}] skipped=[${result.skipped.join(",")}] conflicts=[${result.conflicts.length}]`,
    );
    this.name = "RecoveryPendingError";
  }
}

export interface GenerationRecoveryOptions {
  /** Committed generation id from SQLite meta (undefined when never committed). */
  marker?: string;
  /** Committed generation sequence from SQLite meta (0 when never committed). */
  seq: number;
  /** True when the given manifest owner still holds an unexpired workspace
   * lease. Recovery never writes a manifest whose writer may still be alive. */
  isLeaseLive?: (owner: string) => boolean;
  /** Called once for every conflict bundle parked by this pass. */
  onQuarantine?: (info: { id: string; reason: string; path: string }) => void;
}

export interface GenerationManifestInfo {
  id: string;
  phase: "prepared" | "committed" | "invalid";
  createdAt?: string;
  targetCount?: number;
  seq?: number;
  owner?: string;
  legacy?: boolean;
}

/** The read-face degradation marker persisted under state/. Recovery clears it
 * once the store is safe again; while it exists every read path must degrade
 * instead of serving a half-applied generation (review P1-1). */
export interface RecoveryPendingState {
  /** Generation id being recovered (or the conflict bundle id). */
  id: string;
  seq: number;
  owner?: string;
  at: string;
  stage: "prepared" | "committed" | "conflict" | "failed";
}

const GENERATION_DIR = "state/consolidation";
const CONFLICTS_DIR = "state/conflicts";
const RECOVERY_MARKER = "state/recovery_pending.json";
const ORPHAN_STAGING_GRACE_MS = 30_000;
const MANIFEST_ID_RE = /^[a-z0-9-]{16,80}$/;

function generationRoot(root: string): string {
  return join(root, GENERATION_DIR);
}

function conflictRoot(root: string): string {
  return join(root, CONFLICTS_DIR);
}

function recoveryMarkerPath(root: string): string {
  return join(root, RECOVERY_MARKER);
}

function generationPath(root: string, id: string): string {
  if (!MANIFEST_ID_RE.test(id)) {
    throw new Error(`invalid consolidation generation id: ${JSON.stringify(id)}`);
  }
  return join(generationRoot(root), id);
}

function manifestPath(root: string, id: string): string {
  return join(generationPath(root, id), "manifest.json");
}

/** Write one manifest through the state fence: manifest.json is the durable
 *  authority recovery replays, so a symlinked path here could park forged
 *  generations outside the store (round-3 review S1). */
function writeManifestFile(root: string, id: string, manifest: GenerationManifest): void {
  const rel = `${GENERATION_DIR}/${id}/manifest.json`;
  atomicWrite(assertStatePath(root, rel), `${JSON.stringify(manifest, null, 2)}\n`);
}

function hashSnapshot(value: GenerationFileSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify({ present: value.present, content: value.present ? value.content : "" }))
    .digest("hex");
}

function sortedKeys(...snapshots: Array<Record<string, GenerationFileSnapshot>>): string[] {
  return [...new Set(snapshots.flatMap((snapshot) => Object.keys(snapshot)))].sort((a, b) => a.localeCompare(b));
}

function stagePath(root: string, id: string, side: GenerationDirection, kind: GenerationTargetKind, rel: string): string {
  const safe = assertWorkspaceRel(rel);
  const target = resolve(generationPath(root, id), kind, side, safe);
  const base = resolve(generationPath(root, id));
  if (target !== base && !target.startsWith(`${base}/`)) {
    throw new Error(`generation staging path escapes its directory: ${JSON.stringify(rel)}`);
  }
  return target;
}

function writeStagedSnapshot(root: string, id: string, side: GenerationDirection, kind: GenerationTargetKind, rel: string, snapshot: GenerationFileSnapshot): string | undefined {
  if (!snapshot.present) {
    return undefined;
  }
  const absolute = stagePath(root, id, side, kind, rel);
  // Staged sides live under state/consolidation/<id>/: a symlinked component
  // there would make atomicWrite follow the link and clobber a store-external
  // file (round-3 review S1). The fence runs on every staged write.
  atomicWrite(assertStatePath(root, `${GENERATION_DIR}/${id}/${kind}/${side}/${assertWorkspaceRel(rel)}`), snapshot.content);
  return relative(generationPath(root, id), absolute);
}

function emptySnapshot(): GenerationFileSnapshot {
  return { present: false, content: "" };
}

function normalizeSnapshot(snapshot: GenerationFileSnapshot | undefined): GenerationFileSnapshot {
  return snapshot?.present ? { present: true, content: snapshot.content } : emptySnapshot();
}

// --------------------------------------------------------- recovery marker

/** Write the read-face degradation marker. It is written BEFORE the manifest
 * is published so a crash can never expose a half-applied generation without
 * the marker (and is re-asserted on commit). */
export function markRecoveryPending(root: string, state: RecoveryPendingState): void {
  // The marker is written before every generation and re-asserted on commit: an
  // existing symlink at state/recovery_pending.json (or a symlinked state/)
  // must never let atomicWrite clobber a file outside the store (round-3 S1).
  atomicWrite(assertStatePath(root, RECOVERY_MARKER), `${JSON.stringify(state, null, 2)}\n`);
}

export function readRecoveryPending(root: string): RecoveryPendingState | undefined {
  let raw: string;
  try {
    raw = readFileSync(recoveryMarkerPath(root), "utf-8");
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") {
      return undefined;
    }
    const state = value as Partial<RecoveryPendingState>;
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
  } catch {
    return undefined;
  }
}

/** Cheap probe used by the read face (inject/read/search): one stat per call,
 * no SQLite open. */
export function isRecoveryPending(root: string): boolean {
  return existsSync(recoveryMarkerPath(root));
}

export function clearRecoveryPending(root: string): void {
  try {
    unlinkSync(assertStatePath(root, RECOVERY_MARKER));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

/** Per-process one-shot audit for a degraded read face: the injection/read/
 * search paths can run many times per turn, one audit row per pending
 * generation is enough and keeps the audit tail readable. */
const degradedReadFaces = new Set<string>();

/** Audit that one read face degraded because recovery is pending, then return
 * the marker state. Fire-and-forget: a degraded read must never fail because
 * diagnostics could not be written. */
export function auditRecoveryDegrade(root: string, face: string): RecoveryPendingState | undefined {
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
      } finally {
        idx.close();
      }
    })
    .catch(() => void 0);
  return state;
}

// ------------------------------------------------------------ crash hooks

export type GenerationCrashPoint =
  | "after-prepare"
  | "mid-apply"
  | "after-apply"
  | "in-commit"
  | "after-commit";

/** Test-only, crash-faithful fault injection: `MEMCURIO_GENERATION_CRASH_AT`
 * names a protocol step, the child writes its pid to
 * `MEMCURIO_GENERATION_CRASH_READY` and SIGKILLs itself. A real SIGKILL (not a
 * thrown error) is what makes the crash tests reproduce the process-death
 * window; unset in every normal run, so it cannot leak into other tests. */
export function generationCrashPoint(point: GenerationCrashPoint): void {
  if (process.env.MEMCURIO_GENERATION_CRASH_AT !== point) {
    return;
  }
  const readyPath = process.env.MEMCURIO_GENERATION_CRASH_READY;
  if (readyPath) {
    try {
      writeFileSync(readyPath, `${process.pid}\n`);
    } catch {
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
export function prepareGeneration(
  root: string,
  id: string,
  beforeWorkspace: Record<string, GenerationFileSnapshot>,
  afterWorkspace: Record<string, GenerationFileSnapshot>,
  beforeBaseline: Record<string, GenerationFileSnapshot>,
  afterBaseline: Record<string, GenerationFileSnapshot>,
  scope: GenerationScope,
  options: { maxFileBytes?: number } = {},
): GenerationManifest {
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
  // Validate the id (MANIFEST_ID_RE) before any directory is created.
  generationPath(root, id);
  ensureStateDir(root, GENERATION_DIR);
  let created = false;
  try {
    ensureStateDir(root, `${GENERATION_DIR}/${id}`);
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
    const targets: GenerationTarget[] = [];
    const addTargets = (
      kind: GenerationTargetKind,
      before: Record<string, GenerationFileSnapshot>,
      after: Record<string, GenerationFileSnapshot>,
    ): void => {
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
    const manifest: GenerationManifest = {
      version: 2,
      id,
      seq: scope.seq,
      owner: scope.owner,
      phase: "prepared",
      createdAt: new Date().toISOString(),
      targets,
      ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
    };
    writeManifestFile(root, id, manifest);
    generationCrashPoint("after-prepare");
    return manifest;
  } catch (err) {
    if (created) {
      try {
        // Never let a cleanup failure hide the original error.
        rmSync(assertStatePath(root, `${GENERATION_DIR}/${id}`), { recursive: true, force: true });
      } catch {
        void 0;
      }
    }
    refreshRecoveryMarker(root);
    throw err;
  }
}

function readStagedSnapshot(root: string, manifest: GenerationManifest, target: GenerationTarget, direction: GenerationDirection): GenerationFileSnapshot {
  return readStagedSnapshotAt(generationPath(root, manifest.id), manifest, target, direction);
}

/** Read one staged side relative to an explicit generation directory. A
 *  conflict bundle carries the original generation directory under
 *  <bundle>/generation, so resolving a parked generation must not assume
 *  state/consolidation/<id> still exists. */
function readStagedSnapshotAt(baseDir: string, manifest: GenerationManifest, target: GenerationTarget, direction: GenerationDirection): GenerationFileSnapshot {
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
function targetLexicalPath(root: string, kind: GenerationTargetKind, rel: string): string {
  const safe = assertWorkspaceRel(rel);
  return kind === "workspace" ? join(memoryWorkspace(root), safe) : join(memoryWorkspace(root), ".baseline", safe);
}

/** The lock path must stay identical to src/core/workspace.ts#lockPathFor so a
 * generation apply serializes with hand edits going through
 * writeWorkspaceText/writeRolloutSummary (they share one lock per target). */
function targetLockPath(root: string, kind: GenerationTargetKind, rel: string): string {
  const safe = assertWorkspaceRel(rel);
  const lockRel = kind === "workspace" ? safe : `.baseline/${safe}`;
  return join(root, "state", "locks", `${createHash("sha1").update(resolve(memoryWorkspace(root), lockRel)).digest("hex")}.lock`);
}

interface CurrentTargetState {
  snapshot: GenerationFileSnapshot;
  /** False for a symlink, directory, or an oversized file: never compare or
   * follow such a target, always park it as a conflict. */
  regular: boolean;
  note?: string;
}

function readCurrentTarget(root: string, kind: GenerationTargetKind, rel: string, maxBytes: number): CurrentTargetState {
  const path = targetLexicalPath(root, kind, rel);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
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
  if (stat.size > maxBytes) {
    return { snapshot: emptySnapshot(), regular: false, note: `target exceeds ${maxBytes} bytes` };
  }
  return { snapshot: { present: true, content: readFileSync(path, "utf-8") }, regular: true };
}

/** Pick a fresh bundle name under state/conflicts and return it store-relative.
 *  Past 100 suffixes the old code returned an EXISTING path (idempotent
 *  conflict.json overwrite, rename into a non-empty directory); refuse loudly
 *  instead (round-3 optimality report, over-design table). */
function uniqueConflictBundle(root: string, id: string): string {
  ensureStateDir(root, CONFLICTS_DIR);
  let candidate = `${CONFLICTS_DIR}/${id}`;
  for (let index = 2; index <= 100; index += 1) {
    if (!existsSync(join(root, candidate))) {
      return candidate;
    }
    candidate = `${CONFLICTS_DIR}/${id}-${String(index)}`;
  }
  throw new Error(`cannot allocate a conflict bundle for generation ${id}: 100 suffixed bundles already exist under ${CONFLICTS_DIR}`);
}

interface ConflictBundleInput {
  manifest: GenerationManifest;
  reason: string;
  kind?: GenerationTargetKind;
  rel?: string;
  current?: CurrentTargetState;
  /** True when the bundle means the store is unsafe to commit over (a hand
   * edit / symlink / unauthenticated committed manifest); false for a stale
   * generation that was parked without writing anything. */
  blocking?: boolean;
}

/** Atomically park a generation: the current target content (when the guard
 * rejected a write), the staged after/before sides and the manifest all move
 * under state/conflicts/<id>/, so the manifest can never be retried and a
 * human can inspect exactly what was on disk and what was about to be written
 * (review S3). */
function quarantineGeneration(root: string, input: ConflictBundleInput, opts: ApplyGenerationOptions | GenerationRecoveryOptions = {}): string {
  const { manifest } = input;
  const bundleRel = uniqueConflictBundle(root, manifest.id);
  const bundle = ensureStateDir(root, bundleRel);
  const current = input.current;
  if (current?.regular && current.snapshot.present && input.kind !== undefined && input.rel !== undefined) {
    const safe = assertWorkspaceRel(input.rel);
    atomicWrite(assertStatePath(root, `${bundleRel}/current/${input.kind}/${safe}`), current.snapshot.content);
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
  atomicWrite(assertStatePath(root, `${bundleRel}/conflict.json`), `${JSON.stringify(details, null, 2)}\n`);
  const generationDirectory = generationPath(root, manifest.id);
  if (existsSync(generationDirectory)) {
    renameSync(assertStatePath(root, `${GENERATION_DIR}/${manifest.id}`), join(bundle, "generation"));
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
  (opts as ApplyGenerationOptions).onQuarantine?.({ id: manifest.id, reason: input.reason, path: bundle });
  return bundle;
}

function writeBaselineSnapshot(root: string, rel: string, snapshot: GenerationFileSnapshot): void {
  const target = resolveWorkspacePath(root, `.baseline/${assertWorkspaceRel(rel)}`);
  if (!snapshot.present) {
    try {
      unlinkSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    return;
  }
  atomicWrite(target, snapshot.content);
}

function deleteLexicalWorkspaceTarget(root: string, kind: GenerationTargetKind, rel: string): void {
  const path = targetLexicalPath(root, kind, rel);
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

/** Apply one target after proving the current content is one of the two sides
 * this generation staged (review S3). The read+write happens under the same
 * per-target file lock every other workspace writer uses, and the target must
 * be a regular file (a symlink is parked, never followed). */
function applyTarget(
  root: string,
  manifest: GenerationManifest,
  target: GenerationTarget,
  direction: GenerationDirection,
  opts: ApplyGenerationOptions,
): void {
  const desired = readStagedSnapshot(root, manifest, target, direction);
  const maxBytes = manifest.maxFileBytes ?? MAX_WORKSPACE_FILE_BYTES;
  if (desired.present && utf8ByteLength(desired.content) > maxBytes) {
    throw new Error(
      `generation ${manifest.id} refuses to write ${target.kind}/${target.rel}: staged content exceeds ${maxBytes} bytes`,
    );
  }
  withFileLock(targetLockPath(root, target.kind, target.rel), () => {
    const current = readCurrentTarget(root, target.kind, target.rel, maxBytes);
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
      } else {
        writeBaselineSnapshot(root, target.rel, desired);
      }
    } else {
      deleteLexicalWorkspaceTarget(root, target.kind, target.rel);
    }
  });
}

/** Apply one side of a generation. On an injected or real I/O failure the
 * manifest remains in place; recovery deterministically chooses either the old
 * or new side from the SQLite marker. On a hand edit (content conflict) the
 * manifest is parked under state/conflicts and removed from the recovery set. */
export function applyGeneration(
  root: string,
  manifest: GenerationManifest,
  direction: GenerationDirection,
  opts: ApplyGenerationOptions = {},
): void {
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

export function markGenerationCommitted(root: string, manifest: GenerationManifest): GenerationManifest {
  const committed: GenerationManifest = { ...manifest, phase: "committed" };
  writeManifestFile(root, manifest.id, committed);
  markRecoveryPending(root, {
    id: committed.id,
    seq: committed.seq,
    owner: committed.owner,
    at: new Date().toISOString(),
    stage: "committed",
  });
  return committed;
}

export function discardGeneration(root: string, id: string): void {
  generationPath(root, id); // validates the id before it reaches the fs call
  rmSync(assertStatePath(root, `${GENERATION_DIR}/${id}`), { recursive: true, force: true });
  refreshRecoveryMarker(root);
}

// -------------------------------------------------------------- inspecting

function parseManifest(root: string, id: string): GenerationManifest | undefined {
  try {
    return parseManifestValue(JSON.parse(readFileSync(manifestPath(root, id), "utf-8")), id);
  } catch {
    return undefined;
  }
}

/** Read a manifest that no longer lives under state/consolidation (a generation
 *  parked in a conflict bundle keeps its manifest under <bundle>/generation/). */
function parseManifestAt(directory: string, id: string): GenerationManifest | undefined {
  try {
    return parseManifestValue(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf-8")), id);
  } catch {
    return undefined;
  }
}

function parseManifestValue(value: unknown, id: string): GenerationManifest | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const manifest = value as {
    version?: unknown;
    id?: unknown;
    seq?: unknown;
    owner?: unknown;
    phase?: unknown;
    createdAt?: unknown;
    targets?: unknown;
    maxFileBytes?: unknown;
  };
  const isLegacy = manifest.version === 1;
  if (
    manifest.maxFileBytes !== undefined &&
    (typeof manifest.maxFileBytes !== "number" ||
      !Number.isSafeInteger(manifest.maxFileBytes) ||
      manifest.maxFileBytes <= 0)
  ) {
    return undefined;
  }
  const isCurrent =
    manifest.version === 2 && typeof manifest.seq === "number" && Number.isInteger(manifest.seq) && manifest.seq >= 0 && typeof manifest.owner === "string";
  const phase = manifest.phase;
  if (
    (!isCurrent && !isLegacy) ||
    manifest.id !== id ||
    (phase !== "prepared" && phase !== "committed") ||
    !Array.isArray(manifest.targets)
  ) {
    return undefined;
  }
  const rawTargets: unknown[] = manifest.targets;
  // Structural validation of every target: a manifest that parses as JSON
  // but has malformed targets would crash applyGeneration deep inside
  // recovery and wedge every subsequent start (recovery has no per-item
  // guard). Treat such manifests as invalid instead — recovery tooling can
  // then report them instead of wedging.
  for (const target of rawTargets) {
    const t = target as Partial<GenerationTarget>;
    if (
      (t.kind !== "workspace" && t.kind !== "baseline") ||
      typeof t.rel !== "string" ||
      typeof t.before?.present !== "boolean" ||
      typeof t.before?.hash !== "string" ||
      typeof t.after?.present !== "boolean" ||
      typeof t.after?.hash !== "string"
    ) {
      return undefined;
    }
  }
  const targets = rawTargets as GenerationTarget[];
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
    seq: manifest.seq as number,
    owner: manifest.owner as string,
    phase,
    createdAt,
    targets,
    ...(manifest.maxFileBytes === undefined ? {} : { maxFileBytes: manifest.maxFileBytes as number }),
  };
}

function pendingManifests(root: string): GenerationManifest[] {
  const dir = generationRoot(root);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => MANIFEST_ID_RE.test(name))
    .map((id) => parseManifest(root, id))
    .filter((manifest): manifest is GenerationManifest => Boolean(manifest))
    .sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Read-only inspection for recovery and audit. Unlike recovery, this also
 * reports an orphaned or malformed generation directory instead of silently
 * ignoring it. */
export function inspectGenerationManifests(root: string): GenerationManifestInfo[] {
  const dir = generationRoot(root);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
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
        : { id, phase: "invalid" as const };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export interface ConflictBundleInfo {
  id: string;
  path: string;
  blocking: boolean;
  reason?: string;
  at?: string;
}

/** Everything parked under state/conflicts for inspection/status. */
export function inspectConflictBundles(root: string): ConflictBundleInfo[] {
  let names: string[];
  try {
    names = readdirSync(conflictRoot(root));
  } catch {
    return [];
  }
  const bundles: ConflictBundleInfo[] = [];
  for (const name of names.filter((item) => MANIFEST_ID_RE.test(item.replace(/-\d+$/, ""))).sort()) {
    const path = join(conflictRoot(root), name);
    let meta: { blocking?: unknown; reason?: unknown; at?: unknown } | undefined;
    try {
      meta = JSON.parse(readFileSync(join(path, "conflict.json"), "utf-8")) as typeof meta;
    } catch {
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
export function unresolvedConflictBundles(root: string): string[] {
  return inspectConflictBundles(root)
    .filter((bundle) => bundle.blocking)
    .map((bundle) => bundle.path);
}

/** Generation directories that carry a manifest file this version cannot
 * parse: they may hide a half-applied side, so recovery must ask for a human
 * instead of ignoring them. */
function invalidManifestIds(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(generationRoot(root));
  } catch {
    return [];
  }
  return names
    .filter((name) => MANIFEST_ID_RE.test(name))
    .filter((name) => existsSync(manifestPath(root, name)) && parseManifest(root, name) === undefined)
    .sort();
}

/** True while any manifest, invalid manifest or blocking conflict bundle
 * remains (the exact condition the read face degrades on). */
export function hasPendingRecovery(root: string): boolean {
  return (
    pendingManifests(root).length > 0 || invalidManifestIds(root).length > 0 || unresolvedConflictBundles(root).length > 0
  );
}

/** Remove one resolved conflict bundle without replaying either staged side,
 * then re-evaluate the degradation marker; returns false when it did not exist.
 * INTERNAL/legacy helper only: api.ts no longer re-exports it and it is not a
 * model tool. Operators resolve a real conflict through
 * {@link resolveConflictBundle}; this raw discard stays for internal cleanup
 * and tests that simulate an already-handled bundle. */
/** @internal Test/fixture cleanup only: deleting a bundle does NOT roll either
 *  side back, so this is deliberately absent from the api.ts surface. Operator
 *  convergence is `conflicts resolve` / `api.integrationResolveConflict`. */
export function clearRecoveryConflict(root: string, id: string): boolean {
  // The fence also rejects a traversal-style id ("../..") that the old
  // join()+existsSync() path never validated (round-3 review S1).
  const bundle = assertStatePath(root, `${CONFLICTS_DIR}/${id}`);
  if (!existsSync(bundle)) {
    return false;
  }
  rmSync(bundle, { recursive: true, force: true });
  refreshRecoveryMarker(root);
  return true;
}

export type ConflictResolution = "rollback-to-before" | "accept-current";

export interface ConflictResolveResult {
  id: string;
  resolution: ConflictResolution;
  /** Durable path of the removed bundle (for the audit/receipt). */
  bundlePath: string;
  /** "<kind>/<rel>" targets rewritten to the resolved side. */
  written: string[];
  /** Targets whose on-disk bytes are neither the before nor the after side (a
   *  hand edit, symlink or oversized file): never overwritten by a resolution,
   *  reported so the operator knows they remain divergent. */
  kept: string[];
  /** Targets already on the resolved side. */
  unchanged: string[];
}

function locateConflictBundle(root: string, id: string, explicit?: string): string {
  const base = resolve(conflictRoot(root));
  const candidates: string[] = [];
  if (explicit !== undefined) {
    candidates.push(resolve(explicit));
  } else {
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
    } catch {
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
function writeResolvedTarget(root: string, kind: GenerationTargetKind, rel: string, snapshot: GenerationFileSnapshot): void {
  withFileLock(targetLockPath(root, kind, rel), () => {
    if (snapshot.present) {
      if (kind === "workspace") {
        atomicWrite(resolveWorkspacePath(root, rel), snapshot.content);
      } else {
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
export async function resolveConflictBundle(
  root: string,
  id: string,
  resolution: ConflictResolution,
  opts: { bundlePath?: string; actor?: string } = {},
): Promise<ConflictResolveResult> {
  const located = locateConflictBundle(root, id, opts.bundlePath);
  // A resolution removes the bundle and writes its staged sides back: validate
  // it through the same state fence as the writer that created it (S1). The
  // explicit --bundle path is accepted only when it normalizes inside
  // state/conflicts/ of THIS store.
  const bundlePath = assertStatePath(root, relative(resolve(root), located));
  const generationDir = join(bundlePath, "generation");
  const manifest = parseManifestAt(generationDir, id);
  if (!manifest) {
    throw new Error(
      `conflict bundle ${id} has no readable manifest (${bundlePath}); inspect the directory and remove it by hand`,
    );
  }
  const idx = await Index.create(indexDb(root));
  try {
    const marker = idx.consolidationGeneration();
    const committed = marker.id === manifest.id && marker.seq === manifest.seq;
    if (committed && resolution !== "accept-current") {
      throw new Error(
        `generation ${id} is the generation the database committed; rolling it back would contradict the SQLite marker. Use accept-current.`,
      );
    }
    if (!committed && resolution !== "rollback-to-before") {
      throw new Error(
        `generation ${id} was never committed by the database; there is no after side to accept. Use rollback-to-before.`,
      );
    }
    const result: ConflictResolveResult = { id, resolution, bundlePath, written: [], kept: [], unchanged: [] };
    const targets = [...manifest.targets].sort((a, b) => `${a.kind}/${a.rel}`.localeCompare(`${b.kind}/${b.rel}`));
    for (const target of targets) {
      const before = readStagedSnapshotAt(generationDir, manifest, target, "before");
      const after = readStagedSnapshotAt(generationDir, manifest, target, "after");
      const desired = resolution === "rollback-to-before" ? before : after;
      const expected = resolution === "rollback-to-before" ? after : before;
      const label = `${target.kind}/${target.rel}`;
      const current = readCurrentTarget(root, target.kind, target.rel, manifest.maxFileBytes ?? MAX_WORKSPACE_FILE_BYTES);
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
    rmSync(assertStatePath(root, relative(resolve(root), bundlePath)), { recursive: true, force: true });
    refreshRecoveryMarker(root);
    const resolveDetail = `id=${id}; written=${String(result.written.length)}; kept=${String(result.kept.length)}; actor=${opts.actor ?? "operator"}`;
    try {
      idx.audit("recovery.conflict_resolved", resolution, resolveDetail);
    } catch {
      // Diagnostics must never fail a resolution whose writes already converged.
    }
    // Convergence of a parked conflict is an operator security decision: keep
    // it in the hash-chained ledger too, out of reach of the audit window.
    recordSecurityEvent(root, { action: "recovery.conflict_resolved", ns: resolution, detail: resolveDetail });
    return result;
  } finally {
    idx.close();
  }
}

/** Recompute the read-face marker from what is actually on disk: a pending
 * manifest, an unresolved conflict bundle, or nothing (clear). */
export function refreshRecoveryMarker(root: string): void {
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
export function recoverPendingGenerations(root: string, options: GenerationRecoveryOptions): GenerationRecoveryResult {
  if (!Number.isInteger(options.seq) || options.seq < 0) {
    throw new Error(`invalid committed generation sequence: ${JSON.stringify(options.seq)}`);
  }
  const marker = options.marker;
  const recovered: string[] = [];
  const failed: GenerationRecoveryFailure[] = [];
  const skipped: string[] = [];
  const conflicts: string[] = [];
  const isLeaseLive = options.isLeaseLive ?? (() => false);
  const quarantine = (manifest: GenerationManifest, reason: string, blocking: boolean): void => {
    const bundle = quarantineGeneration(root, { manifest, reason, blocking }, options);
    conflicts.push(bundle);
    recovered.push(`${manifest.id}:isolate`);
  };
  // A kill during staging can leave a directory before manifest.json is
  // atomically published. No workspace/baseline target can have been applied
  // at that point, so this specific orphan class is safe to discard. A present
  // but malformed manifest remains untouched for manual inspection.
  let names: string[] = [];
  try {
    names = readdirSync(generationRoot(root));
  } catch {
    names = [];
  }
  for (const id of names.filter((name) => MANIFEST_ID_RE.test(name))) {
    let oldEnough = false;
    try {
      oldEnough = Date.now() - statSync(generationPath(root, id)).mtimeMs > ORPHAN_STAGING_GRACE_MS;
    } catch {
      // A concurrent cleanup won the race.
    }
    if (oldEnough && !existsSync(manifestPath(root, id))) {
      discardGeneration(root, id);
      recovered.push(`${id}:discard-orphan`);
    }
  }
  const rollbacks: GenerationManifest[] = [];
  const forwards: GenerationManifest[] = [];
  const isolates: Array<{ manifest: GenerationManifest; reason: string; blocking: boolean }> = [];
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
      } else if (manifest.phase === "committed") {
        isolates.push({ manifest, reason: "legacy-committed-without-marker", blocking: true });
      } else {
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
    } catch (err) {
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
    } catch (err) {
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
    } catch (err) {
      failed.push({ id: item.manifest.id, error: String(err) });
      recovered.push(`${item.manifest.id}:skip-failed:${String(err)}`);
    }
  }
  refreshRecoveryMarker(root);
  const pending = hasPendingRecovery(root);
  const result: GenerationRecoveryResult = { recovered, failed, skipped, conflicts, pending };
  if (pending) {
    throw new RecoveryPendingError(result);
  }
  return result;
}
