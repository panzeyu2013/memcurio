/**
 * A8 operator-only restore surface for the two injected documents
 * (MEMORY.md / memory_summary.md).
 *
 * Design constraints (see .scratch/team/fix-plan/PLAN-REVIEW.md §2 S7):
 * - The source of truth for rollback is the append-only `state/history/` ring,
 *   NEVER `.baseline` (that snapshot only serves the consolidation diff and is
 *   advanced by every commit; restoring from it would resurrect bytes the last
 *   commit already discarded).
 * - Every write happens inside the same `withWorkspaceWriteLease` Phase 2 and
 *   hard purge take, so a restore can never interleave with a consolidation
 *   commit or a purge.
 * - CAS: the plan binds (store, rel, source hash, current hash). `confirm` must
 *   equal the current file's sha256 prefix; a file that changed between plan and
 *   execute is refused instead of silently overwritten (TOCTOU).
 * - provenance is re-validated under the lease: MEMORY.md citation lines must
 *   point at rollout summaries that still exist and are not tombstoned
 *   (stage1 `status='deleted'`). Hard purged or pruned evidence is refused;
 *   a citation whose file exists without a stage row is "degraded" and stays
 *   refused unless the operator passes `allowDegraded`.
 * - The current file is snapshotted into `state/history/<ts>-<rel>` before the
 *   write, so a restore is itself undoable.
 *
 * Not a model tool: nothing in this module is registered with the DSH tool
 * registry. The host-facing API is re-exported from api.ts by impl-recovery.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  constants as fsConstants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

import { DEFAULT_MAX_INJECT_TOKENS, evaluateSummary } from "./budget.js";
import { citationLineFilename } from "./capacity.js";
import { loadConfig } from "./config.js";
import { withWorkspaceWriteLease } from "./consolidate.js";
import { Index } from "./db.js";
import { inspectGenerationManifests, isRecoveryPending, readRecoveryPending, unresolvedConflictBundles } from "./generation.js";
import { assertStatePath, configPath, ensureStateDir, indexDb, memoryWorkspace, resolveWorkspacePath } from "./paths.js";
import { redactSecrets, sanitizeForInjection } from "./sanitize.js";
import { recordSecurityEvent } from "./security-ledger.js";
import { atomicWrite } from "./transaction.js";
import { utf8ByteLength } from "./utf8.js";
import {
  MAX_SNAPSHOT_FILE_BYTES,
  deleteWorkspaceText,
  readWorkspaceTextForSnapshot,
  writeWorkspaceTextForSnapshot,
} from "./workspace.js";

/** The only documents restore may touch. raw_memories.md is machine-rendered
 *  from SQLite (never a restore target), and rollout summaries/skills are out
 *  of scope (they carry their own provenance rules). */
export const RESTORE_RELS = ["MEMORY.md", "memory_summary.md"] as const;
export type RestoreRel = (typeof RESTORE_RELS)[number];

/** Keep at most five snapshots per document. A deeper ring only multiplies the
 *  injection surface an attacker could mine (and the disk footprint); five
 *  covers "undo the last few manual edits" without pretending to be backup. */
export const HISTORY_RING_LIMIT = 5;

/** Prefix of the current file's sha256 the operator must echo back as
 *  `confirm`. Twelve hex chars is 48 bits: enough that a human can compare it
 *  by eye and a stale plan cannot coincidentally match a rewritten file. */
export const CONFIRM_HEX_CHARS = 12;

const HISTORY_SUBDIR = "history";
const ENTRY_TS_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;
const ENTRY_NAME_RE = /^([a-z][a-z0-9_]{0,31})-(\d{8}T\d{9}Z)-(MEMORY\.md|memory_summary\.md)$/;
const ORIGIN_RE = /^[a-z][a-z0-9_]{0,31}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PLAN_ID_RE = /^[0-9a-f]{16,64}$/;
const CONFIRM_RE = /^[0-9a-f]{12}$/;

export type RestoreErrorCode =
  | "invalid-rel"
  | "invalid-source"
  | "invalid-actor"
  | "invalid-plan"
  | "root-mismatch"
  | "source-missing"
  | "source-changed"
  | "current-unreadable"
  | "confirm-mismatch"
  | "cas-mismatch"
  | "pending-generation"
  | "conflict-pending"
  | "provenance-blocked"
  | "unsafe-history"
  | "injection-blocked"
  | "write-verify-failed";

/** Every refusal carries a stable code so the CLI and tests never depend on
 *  message text. `details` stays JSON-safe for `--json` output. */
export class RestoreError extends Error {
  readonly code: RestoreErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: RestoreErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "RestoreError";
    this.code = code;
    this.details = details;
  }
}

export interface RestoreHistoryEntry {
  /** File name inside state/history/ (the source identifier). */
  entry: string;
  origin: string;
  rel: RestoreRel;
  /** ISO timestamp parsed from the entry name. */
  createdAt: string;
  bytes: number;
  sha256: string;
}

export interface RestoreProvenance {
  /** False for memory_summary.md: its routing lines cite Task Groups, not
   *  rollout files, so there is nothing to verify (restore still binds the
   *  source hash and the CAS). */
  checked: boolean;
  /** False when the restored bytes cite evidence that is provably gone. */
  ok: boolean;
  /** True when some citation points at a summary file with no stage row. */
  degraded: boolean;
  cited: string[];
  /** Cited summary files that no longer exist (pruned or hard purged). */
  missing: string[];
  /** Cited summary files whose stage row is a tombstone (status='deleted'). */
  tombstoned: string[];
  /** Cited summary files that exist but have no stage row. */
  unbacked: string[];
  /** stdout "rollout_summaries/..." references that are not formal citation
   *  lines. Reported only: a prose mention cannot resurrect evidence. */
  stray: string[];
}

export interface RestoreSafety {
  safe: boolean;
  injection: string[];
  secrets: boolean;
  /** For memory_summary.md only: contract violation code (rollout/budget). */
  summaryViolation: string | null;
}

export interface RestorePlan {
  version: 1;
  id: string;
  createdAt: string;
  /** Canonical (realpath) store root the plan is bound to. */
  root: string;
  rel: RestoreRel;
  source: RestoreHistoryEntry;
  current: { present: boolean; sha256: string; bytes: number };
  /** Current file sha256 prefix the operator must pass to executeRestore. */
  confirm: string;
  target: { sha256: string; bytes: number };
  provenance: RestoreProvenance;
  safety: RestoreSafety;
  /** Reasons executeRestore will refuse right now (pending generation,
   *  conflicts, recovery markers). Informational: execute re-collects them. */
  blockers: string[];
  warnings: string[];
}

export interface RestoreExecuteOptions {
  /** Required unless `dryRun`: CONFIRM_HEX_CHARS of the current file sha256. */
  confirm?: string;
  /** Recorded in the audit row (default: "operator"). */
  actor?: string;
  /** Validate everything, write nothing. */
  dryRun?: boolean;
  /** Accept a "degraded" history whose citations exist only as files. */
  allowDegraded?: boolean;
  /** Accept content that matches an injection pattern. Off by default: a
   *  restore writes bytes an operator selected, but those bytes are injected
   *  into every later session, so a hit is refused unless the operator
   *  explicitly overrides it (round-3 review G5). Only this gate is relaxed:
   *  provenance, CAS, confirm and the lease stay enforced. */
  allowUnsafe?: boolean;
}

export interface RestoreResult {
  status: "applied" | "dry-run";
  rel: RestoreRel;
  root: string;
  source: RestoreHistoryEntry;
  previous: { present: boolean; sha256: string; bytes: number };
  written: { sha256: string; bytes: number };
  confirm: string;
  degraded: boolean;
  provenance: RestoreProvenance;
  safety: RestoreSafety;
  warnings: string[];
  /** Pre-restore snapshot recorded in state/history (absent = nothing to save). */
  historyEntry: string | null;
  actor: string;
  /** Written audit action: `restore.applied_unsafe` is the normal action plus
   *  the operator override for an injection-patterned payload. */
  audit: "restore.applied" | "restore.applied_unsafe" | "restore.dry_run";
}

// --------------------------------------------------------------- primitives

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRestoreRel(rel: unknown): RestoreRel {
  if (typeof rel === "string" && (RESTORE_RELS as readonly string[]).includes(rel)) {
    return rel as RestoreRel;
  }
  throw new RestoreError("invalid-rel", `restore only supports ${RESTORE_RELS.join(" / ")} (got ${JSON.stringify(rel)})`);
}

/** Store root must already exist: a restore into a path that is not a store
 *  would create an index.sqlite as a side effect of "planning", so the operator
 *  gets a loud error instead. */
function canonicalStoreRoot(root: string): string {
  if (typeof root !== "string" || !root.trim()) {
    throw new RestoreError("invalid-plan", "store root must be a non-empty string");
  }
  const abs = resolve(root);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    throw new RestoreError("invalid-plan", `store root does not exist: ${abs}`);
  }
  if (!lstatSync(real).isDirectory()) {
    throw new RestoreError("invalid-plan", `store root is not a directory: ${real}`);
  }
  return real;
}

function formatEntryTs(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}${iso.slice(20, 23)}Z`;
}

function parseEntryTs(ts: string): string | null {
  const match = ENTRY_TS_RE.exec(ts);
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, millis] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${millis}Z`;
  const parsed = new Date(iso);
  // The round-trip rejects out-of-range components: Date normalizes month 13
  // instead of failing, and a normalized timestamp would break the ring order.
  return Number.isNaN(parsed.getTime()) || formatEntryTs(parsed.getTime()) !== ts ? null : parsed.toISOString();
}

function historyDir(root: string): string {
  return join(root, "state", HISTORY_SUBDIR);
}

type HistoryDirState = { kind: "missing" } | { kind: "ok"; dir: string } | { kind: "unsafe"; reason: string };

/** state/history/ must be a real directory inside the store: a symlink (or a
 *  symlinked state/) could redirect reads and the ring writer outside the
 *  store. `realpath` containment is checked on top of lstat so a bind mount
 *  or a replaced parent cannot slip through. */
function inspectHistoryDir(root: string): HistoryDirState {
  const dir = historyDir(root);
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "unsafe", reason: `history directory is unreadable: ${String(err)}` };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { kind: "unsafe", reason: "state/history is not a regular directory (symlink or file)" };
  }
  // Reuse the store-wide state fence (paths.ts) instead of a second
  // lstat+realpath implementation: a symlinked state/ parent or an escaping
  // mount must fail here exactly like it does for generation/prune state.
  try {
    assertStatePath(root, "state/history");
  } catch (err) {
    return { kind: "unsafe", reason: String(err) };
  }
  let real: string;
  try {
    real = realpathSync(dir);
  } catch (err) {
    return { kind: "unsafe", reason: `history directory is unreadable: ${String(err)}` };
  }
  return { kind: "ok", dir: real };
}

function parseEntryName(name: string): { origin: string; rel: RestoreRel; createdAt: string } | null {
  const match = ENTRY_NAME_RE.exec(name);
  if (!match) {
    return null;
  }
  const origin = match[1] ?? "";
  const entryRel = match[3];
  if (!ORIGIN_RE.test(origin) || (entryRel !== "MEMORY.md" && entryRel !== "memory_summary.md")) {
    return null;
  }
  const createdAt = parseEntryTs(match[2] ?? "");
  return createdAt ? { origin, rel: entryRel, createdAt } : null;
}

/** Read one history entry without following symlinks and without ever
 *  allocating more than the workspace cap. O_NOFOLLOW closes the lstat→open
 *  race a hand-placed symlink could otherwise exploit. */
function readHistoryFile(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new RestoreError("source-missing", `restore history entry is missing: ${path}`);
    }
    if (code === "ELOOP") {
      throw new RestoreError("unsafe-history", `restore history entry is a symlink: ${path}`);
    }
    throw new RestoreError("unsafe-history", `restore history entry is unreadable: ${String(err)}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new RestoreError("unsafe-history", `restore history entry is not a regular file: ${path}`);
    }
    if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
      throw new RestoreError("unsafe-history", `restore history entry exceeds ${MAX_SNAPSHOT_FILE_BYTES} bytes: ${path}`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) {
        break;
      }
      offset += read;
    }
    // A file that grew between fstat and read is suspicious (only the ring
    // writer touches it, under the lease): refuse instead of truncating.
    if (offset !== buffer.length) {
      throw new RestoreError("unsafe-history", `restore history entry changed while reading: ${path}`);
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function makeHistoryEntry(name: string, content: string): RestoreHistoryEntry {
  const parsed = parseEntryName(name);
  if (!parsed) {
    throw new RestoreError("invalid-source", `invalid restore history entry name: ${JSON.stringify(name)}`);
  }
  return {
    entry: name,
    origin: parsed.origin,
    rel: parsed.rel,
    createdAt: parsed.createdAt,
    bytes: utf8ByteLength(content),
    sha256: sha256Hex(content),
  };
}

function historyIds(root: string, rel: RestoreRel): string[] {
  const state = inspectHistoryDir(root);
  if (state.kind === "missing") {
    return [];
  }
  if (state.kind === "unsafe") {
    throw new RestoreError("unsafe-history", state.reason);
  }
  let names: string[];
  try {
    names = readdirSync(state.dir);
  } catch (err) {
    throw new RestoreError("unsafe-history", `restore history directory is unreadable: ${String(err)}`);
  }
  const entries: Array<{ name: string; createdAt: string }> = [];
  for (const name of names) {
    const parsed = parseEntryName(name);
    if (!parsed || parsed.rel !== rel) {
      continue;
    }
    try {
      if (!lstatSync(join(state.dir, name)).isFile()) {
        continue;
      }
    } catch {
      continue;
    }
    entries.push({ name, createdAt: parsed.createdAt });
  }
  // Newest first. Sorting by the full name would order by origin first (each
  // origin has a different length), so two writers could make "latest" lie;
  // the parsed timestamp is the only chronological key.
  return entries
    .sort((a, b) => {
      const byTs = b.createdAt.localeCompare(a.createdAt);
      return byTs !== 0 ? byTs : b.name.localeCompare(a.name);
    })
    .map((entry) => entry.name);
}

function readEntry(root: string, rel: RestoreRel, name: string): { entry: RestoreHistoryEntry; content: string } {
  const parsed = parseEntryName(name);
  if (!parsed || parsed.rel !== rel) {
    throw new RestoreError("invalid-source", `restore history entry does not belong to ${rel}: ${JSON.stringify(name)}`);
  }
  const state = inspectHistoryDir(root);
  if (state.kind === "missing") {
    throw new RestoreError("source-missing", `no restore history for ${rel}`);
  }
  if (state.kind === "unsafe") {
    throw new RestoreError("unsafe-history", state.reason);
  }
  const content = readHistoryFile(join(state.dir, name));
  return { entry: makeHistoryEntry(name, content), content };
}

function resolveSource(root: string, rel: RestoreRel, source: string): { entry: RestoreHistoryEntry; content: string } {
  if (typeof source !== "string" || !source.trim()) {
    throw new RestoreError("invalid-source", "restore source must be \"latest\" or a history entry name");
  }
  const wanted = source.trim();
  if (wanted === "latest") {
    const ids = historyIds(root, rel);
    const newest = ids[0];
    if (!newest) {
      throw new RestoreError("source-missing", `no restore history for ${rel}`);
    }
    return readEntry(root, rel, newest);
  }
  // Only a bare entry file name is accepted: no paths, no traversal, no globs.
  if (wanted !== wanted.split("/").pop() || wanted.includes("\\") || wanted.includes("..")) {
    throw new RestoreError("invalid-source", `restore source must be a bare history entry name: ${JSON.stringify(wanted)}`);
  }
  if (!ENTRY_NAME_RE.test(wanted)) {
    throw new RestoreError("invalid-source", `invalid restore history entry name: ${JSON.stringify(wanted)}`);
  }
  return readEntry(root, rel, wanted);
}

export function listRestoreHistory(root: string, rel?: RestoreRel): RestoreHistoryEntry[] {
  const storeRoot = canonicalStoreRoot(root);
  const rels: readonly RestoreRel[] = rel === undefined ? RESTORE_RELS : [assertRestoreRel(rel)];
  const entries: RestoreHistoryEntry[] = [];
  for (const current of rels) {
    for (const name of historyIds(storeRoot, current)) {
      try {
        const content = readHistoryFile(join(historyDir(storeRoot), name));
        entries.push(makeHistoryEntry(name, content));
      } catch {
        // A single unreadable/oversized entry must not hide the rest of the
        // ring from the operator listing; planning for it still fails loudly.
      }
    }
  }
  return entries.sort((a, b) => {
    const byTs = b.createdAt.localeCompare(a.createdAt);
    return byTs !== 0 ? byTs : a.entry.localeCompare(b.entry);
  });
}

// ------------------------------------------------------------ history writer

function ensureHistoryDir(root: string): string {
  // The store-wide state fence (paths.ts) creates/validates state/history and
  // rejects a symlinked component or an escaping mount; the RestoreError code
  // stays stable for the CLI/tests.
  try {
    return ensureStateDir(root, `state/${HISTORY_SUBDIR}`);
  } catch (err) {
    throw new RestoreError("unsafe-history", `cannot prepare state/${HISTORY_SUBDIR}: ${String(err)}`);
  }
}

/** Trim the per-document ring. `keep` protects entries an in-flight restore
 *  still needs (its plan source): evicting the source while the restore fails
 *  would destroy the only copy of the version the operator asked for. A
 *  protected entry may leave the ring one entry over the limit until the next
 *  write trims it again. */
function pruneHistoryRing(root: string, rel: RestoreRel, keep: ReadonlySet<string> = new Set()): string[] {
  const ids = historyIds(root, rel);
  const removed: string[] = [];
  for (const name of ids.slice(HISTORY_RING_LIMIT)) {
    if (keep.has(name)) {
      continue;
    }
    try {
      unlinkSync(assertStatePath(root, `state/${HISTORY_SUBDIR}/${name}`));
      removed.push(name);
    } catch {
      // best effort: a stale entry is better than failing the restore
    }
  }
  return removed;
}

/** Append one immutable snapshot to state/history/ and trim the per-document
 *  ring. Exported for the writers that own deletion/overwrite decisions (hard
 *  purge, retention prune): call it BEFORE the destructive write, inside the
 *  workspace write lease. Restore itself uses origin "restore". */
export function recordHistoryEntry(
  root: string,
  rel: RestoreRel,
  content: string,
  opts: { origin?: string; now?: number; keep?: readonly string[] } = {},
): RestoreHistoryEntry {
  const storeRoot = canonicalStoreRoot(root);
  const safeRel = assertRestoreRel(rel);
  if (typeof content !== "string") {
    throw new RestoreError("invalid-source", "history content must be a string");
  }
  if (utf8ByteLength(content) > MAX_SNAPSHOT_FILE_BYTES) {
    throw new RestoreError("invalid-source", `history content exceeds ${MAX_SNAPSHOT_FILE_BYTES} bytes`);
  }
  const origin = opts.origin ?? "restore";
  if (!ORIGIN_RE.test(origin)) {
    throw new RestoreError("invalid-source", `invalid history origin: ${JSON.stringify(origin)}`);
  }
  const dir = ensureHistoryDir(storeRoot);
  // Milliseconds are the ring's resolution; a same-ms collision (two writes in
  // one tick, or a caller-supplied clock) is resolved forward by 1 ms so an
  // existing entry is never overwritten.
  let stamp = Number.isFinite(opts.now) ? Math.floor(opts.now as number) : Date.now();
  let name = `${origin}-${formatEntryTs(stamp)}-${safeRel}`;
  for (let attempt = 0; existsSync(join(dir, name)) && attempt < 1000; attempt += 1) {
    stamp += 1;
    name = `${origin}-${formatEntryTs(stamp)}-${safeRel}`;
  }
  atomicWrite(assertStatePath(storeRoot, `state/${HISTORY_SUBDIR}/${name}`), content);
  pruneHistoryRing(storeRoot, safeRel, new Set(opts.keep ?? []));
  return makeHistoryEntry(name, content);
}

// ---------------------------------------------------------------- inspection

function storeInjectBudget(root: string): number {
  try {
    if (existsSync(configPath(root))) {
      return loadConfig(root).budget.maxInjectTokens;
    }
  } catch {
    void 0;
  }
  return DEFAULT_MAX_INJECT_TOKENS;
}

function analyzeSafety(root: string, rel: RestoreRel, content: string): RestoreSafety {
  const injection = sanitizeForInjection(content).flags;
  const secrets = redactSecrets(content).redacted;
  const summaryViolation = rel === "memory_summary.md" && content.trim()
    ? evaluateSummary(content, storeInjectBudget(root)).violation?.code ?? null
    : null;
  return { safe: injection.length === 0 && !secrets && summaryViolation === null, injection, secrets, summaryViolation };
}

const STRAY_REFERENCE_RE = /rollout_summaries\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md)/g;

function artifactFileExists(root: string, name: string): boolean {
  try {
    const path = resolveWorkspacePath(root, `rollout_summaries/${name}`);
    // provenance is only satisfied by a real file: a symlink could point at
    // bytes that appear in no rollout at all.
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function analyzeProvenance(idx: Index | null, root: string, rel: RestoreRel, content: string): RestoreProvenance {
  if (rel !== "MEMORY.md") {
    return { checked: false, ok: true, degraded: false, cited: [], missing: [], tombstoned: [], unbacked: [], stray: [] };
  }
  const cited = new Set<string>();
  // Same citation grammar as the capacity keep-set and the consolidation
  // provenance validator (capacity.ts): restore must never accept a citation
  // those two would reject, or it can resurrect a block they consider dangling
  // (round-3 optimality O1).
  for (const line of content.split("\n")) {
    const name = citationLineFilename(line);
    if (name) {
      cited.add(name);
    }
  }
  const missing: string[] = [];
  const tombstoned: string[] = [];
  const unbacked: string[] = [];
  for (const name of [...cited].sort()) {
    if (!artifactFileExists(root, name)) {
      missing.push(name);
      continue;
    }
    const row = idx?.stageByArtifactFilename(name);
    if (row?.status === "deleted") {
      tombstoned.push(name);
    } else if (!row) {
      unbacked.push(name);
    }
  }
  const stray = [...content.matchAll(STRAY_REFERENCE_RE)]
    .map((match) => match[1] ?? "")
    .filter((name) => name && !cited.has(name))
    .filter((name, index, all) => all.indexOf(name) === index)
    .sort();
  return {
    checked: true,
    ok: missing.length === 0 && tombstoned.length === 0,
    degraded: unbacked.length > 0,
    cited: [...cited].sort(),
    missing,
    tombstoned,
    unbacked,
    stray,
  };
}

interface BlockerReport {
  blockers: string[];
  kind: "pending-generation" | "conflict-pending" | null;
}

/** Conditions that make a restore unsafe even with a valid CAS: an uncommitted
 *  generation could roll the restored file back/forward during the next
 *  startup, an unresolved A1 conflict means a hand edit is already parked, and
 *  a recovery marker means the store has not converged yet. The signals are
 *  A1's own read-only helpers (generation.ts), so restore cannot drift from the
 *  recovery protocol it has to respect. */
function collectBlockers(root: string): BlockerReport {
  const blockers: string[] = [];
  if (isRecoveryPending(root)) {
    const state = readRecoveryPending(root);
    blockers.push(`recovery pending marker (${state?.stage ?? "unknown"}${state?.id ? `: ${state.id}` : ""})`);
  }
  try {
    for (const info of inspectGenerationManifests(root)) {
      blockers.push(`pending generation ${info.id} (${info.phase})`);
    }
  } catch (err) {
    blockers.push(`generation inspection failed: ${String(err)}`);
  }
  try {
    for (const bundle of unresolvedConflictBundles(root)) {
      blockers.push(`unresolved recovery conflict ${relative(root, bundle) || bundle}`);
    }
  } catch (err) {
    blockers.push(`conflict inspection failed: ${String(err)}`);
  }
  const kind = blockers.length === 0
    ? null
    : (blockers.some((blocker) => blocker.startsWith("pending generation") || blocker.startsWith("recovery pending"))
      ? "pending-generation"
      : "conflict-pending");
  return { blockers, kind };
}

interface CurrentSnapshot {
  present: boolean;
  content: string;
  sha256: string;
  bytes: number;
}

function readCurrentSnapshot(root: string, rel: RestoreRel): CurrentSnapshot {
  // Resolve LEXICALLY first (`memory/<rel>`), never through the realpath helper:
  // resolveWorkspacePath follows a symlinked final component, so a hand-placed
  // `MEMORY.md -> raw_memories.md` link would be accepted as "the current
  // MEMORY.md", the CAS hash would be computed on its target and the restore
  // write would land in raw_memories.md while the audit named MEMORY.md (review
  // R1R-4). The generation protocol never follows a symlinked target either:
  // park it as unreadable so the operator has to remove the link first.
  const lexical = join(memoryWorkspace(root), rel);
  let present: boolean;
  try {
    const stat = lstatSync(lexical);
    present = true;
    if (stat.isSymbolicLink()) {
      throw new RestoreError("current-unreadable", `current ${rel} is a symlink (never followed)`);
    }
    if (!stat.isFile()) {
      throw new RestoreError("current-unreadable", `current ${rel} is not a regular file`);
    }
  } catch (err) {
    if (err instanceof RestoreError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      present = false;
    } else {
      throw new RestoreError("current-unreadable", `cannot inspect current ${rel}: ${String(err)}`);
    }
  }
  if (!present) {
    return { present: false, content: "", sha256: sha256Hex(""), bytes: 0 };
  }
  let content: string;
  try {
    // Operator restore must be able to plan against a hand-edited >1 MiB file
    // (the same file the lenient read face serves); the strict 1 MiB policy cap
    // still governs model-facing writes.
    content = readWorkspaceTextForSnapshot(root, rel);
  } catch (err) {
    throw new RestoreError("current-unreadable", `cannot read current ${rel}: ${String(err)}`);
  }
  return { present: true, content, sha256: sha256Hex(content), bytes: utf8ByteLength(content) };
}

async function openReadIndex(root: string): Promise<Index | null> {
  // planRestore must stay read-only: on a store without a database there are no
  // stage rows to consult, and creating index.sqlite would be a planning side
  // effect.
  if (!existsSync(indexDb(root))) {
    return null;
  }
  const idx = await Index.create(indexDb(root));
  return idx;
}

function buildWarnings(rel: RestoreRel, current: CurrentSnapshot, provenance: RestoreProvenance, safety: RestoreSafety): string[] {
  const warnings: string[] = [];
  if (!current.present) {
    warnings.push("current file is missing; confirm is the sha256 of empty content");
  }
  if (!provenance.checked) {
    warnings.push(`provenance citation check does not apply to ${rel}`);
  }
  if (provenance.degraded) {
    warnings.push(
      `${String(provenance.unbacked.length)} cited summary file(s) exist without a stage1 row (degraded provenance)`,
    );
  }
  if (provenance.stray.length) {
    warnings.push(`${String(provenance.stray.length)} non-citation rollout_summaries/ reference(s) were not verified`);
  }
  if (!safety.safe) {
    if (safety.injection.length) {
      warnings.push(`restored bytes match injection pattern(s): ${safety.injection.map((flag) => flag.slice(0, 40)).join(" | ")}`);
    }
    if (safety.secrets) {
      warnings.push("restored bytes contain secret-like values (redacted on read/injection, stored verbatim)");
    }
    if (safety.summaryViolation) {
      warnings.push(`memory_summary.md violates the summary contract (${safety.summaryViolation}); the next consolidation repairs it`);
    }
  }
  return warnings;
}

// -------------------------------------------------------------------- plan

async function buildPlan(root: string, rel: RestoreRel, source: string): Promise<RestorePlan> {
  const storeRoot = canonicalStoreRoot(root);
  const safeRel = assertRestoreRel(rel);
  const { entry, content } = resolveSource(storeRoot, safeRel, source);
  const current = readCurrentSnapshot(storeRoot, safeRel);
  const idx = await openReadIndex(storeRoot);
  try {
    const provenance = analyzeProvenance(idx, storeRoot, safeRel, content);
    const safety = analyzeSafety(storeRoot, safeRel, content);
    const { blockers } = collectBlockers(storeRoot);
    return {
      version: 1,
      id: randomUUID().replaceAll("-", ""),
      createdAt: new Date().toISOString(),
      root: storeRoot,
      rel: safeRel,
      source: entry,
      current: { present: current.present, sha256: current.sha256, bytes: current.bytes },
      confirm: current.sha256.slice(0, CONFIRM_HEX_CHARS),
      target: { sha256: sha256Hex(content), bytes: utf8ByteLength(content) },
      provenance,
      safety,
      blockers,
      warnings: buildWarnings(safeRel, current, provenance, safety),
    };
  } finally {
    idx?.close();
  }
}

/** Read-only: resolves the source and current bytes, computes the CAS confirm
 *  value and the provenance/safety verdict for the operator. Writes nothing. */
export async function planRestore(root: string, rel: RestoreRel, source: string): Promise<RestorePlan> {
  return buildPlan(root, rel, source);
}

// ----------------------------------------------------------------- execute

/** Reject a shape that could only come from a corrupted/hand-edited plan: the
 *  CAS binding is only meaningful when every field it covers is well-formed. */
function assertPlanShape(plan: RestorePlan): void {
  if (!isRecord(plan)) {
    throw new RestoreError("invalid-plan", "restore plan is not an object");
  }
  if (plan.version !== 1 || typeof plan.id !== "string" || !PLAN_ID_RE.test(plan.id)) {
    throw new RestoreError("invalid-plan", "restore plan version/id is invalid");
  }
  const rel = assertRestoreRel(plan.rel);
  const source = plan.source;
  if (
    !isRecord(source)
    || typeof source.entry !== "string"
    || !ENTRY_NAME_RE.test(source.entry)
    || source.rel !== rel
    || typeof source.sha256 !== "string"
    || !SHA256_RE.test(source.sha256)
    || !Number.isSafeInteger(source.bytes)
    || source.bytes < 0
    || source.bytes > MAX_SNAPSHOT_FILE_BYTES
  ) {
    throw new RestoreError("invalid-plan", "restore plan source binding is invalid");
  }
  const current = plan.current;
  if (
    !isRecord(current)
    || typeof current.present !== "boolean"
    || typeof current.sha256 !== "string"
    || !SHA256_RE.test(current.sha256)
    || !Number.isSafeInteger(current.bytes)
    || current.bytes < 0
    || current.bytes > MAX_SNAPSHOT_FILE_BYTES
  ) {
    throw new RestoreError("invalid-plan", "restore plan current-file binding is invalid");
  }
  const target = plan.target;
  if (
    !isRecord(target)
    || typeof target.sha256 !== "string"
    || !SHA256_RE.test(target.sha256)
    || !Number.isSafeInteger(target.bytes)
    || target.bytes < 0
    || target.bytes > MAX_SNAPSHOT_FILE_BYTES
  ) {
    throw new RestoreError("invalid-plan", "restore plan target binding is invalid");
  }
  if (typeof plan.confirm !== "string" || plan.confirm !== current.sha256.slice(0, CONFIRM_HEX_CHARS)) {
    throw new RestoreError("invalid-plan", "restore plan confirm value does not match its current-file hash");
  }
  if (typeof plan.root !== "string" || !plan.root.trim()) {
    throw new RestoreError("invalid-plan", "restore plan root is invalid");
  }
}

function normalizeActor(actor: string | undefined): string {
  if (actor === undefined) {
    return "operator";
  }
  const value = actor.trim();
  if (!value || value.length > 200) {
    throw new RestoreError("invalid-actor", "restore actor must be 1-200 characters");
  }
  if (Array.from(value).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029;
  })) {
    throw new RestoreError("invalid-actor", "restore actor must not contain control characters");
  }
  return value;
}

function confirmMatches(provided: string, expected: string): boolean {
  const value = provided.trim().toLowerCase();
  return CONFIRM_RE.test(value) && value === expected.toLowerCase();
}

function refuse(idx: Index, plan: RestorePlan, actor: string, error: RestoreError): never {
  // A refusal is a security decision (fail-closed on provenance/injection/CAS):
  // it rides the hash-chained ledger as well as the bounded audit table, so a
  // read-traffic audit prune cannot erase the only trace of it (G4).
  const securityDetail = `code=${error.code}; actor=${actor}; ${error.message}`;
  try {
    idx.audit("restore.refused", plan.rel, securityDetail);
  } catch {
    // The refusal must still propagate if the audit write fails.
  }
  recordSecurityEvent(plan.root, { action: "restore.refused", ns: plan.rel, detail: securityDetail });
  throw error;
}

function rollbackWrite(root: string, rel: RestoreRel, previous: CurrentSnapshot, idx: Index, actor: string, reason: string): boolean {
  try {
    if (previous.present) {
      writeWorkspaceTextForSnapshot(root, rel, previous.content);
    } else {
      deleteWorkspaceText(root, rel);
    }
    const detail = `actor=${actor}; reason=${reason}; restored=${previous.present ? "previous" : "absent"}`;
    idx.audit("restore.rollback", rel, detail);
    recordSecurityEvent(root, { action: "restore.rollback", ns: rel, detail });
    return true;
  } catch (err) {
    const detail = `actor=${actor}; reason=${reason}; error=${String(err)}`;
    try {
      idx.audit("restore.rollback_failed", rel, detail);
    } catch {
      void 0;
    }
    recordSecurityEvent(root, { action: "restore.rollback_failed", ns: rel, detail });
    return false;
  }
}

function resultOf(
  status: RestoreResult["status"],
  root: string,
  plan: RestorePlan,
  previous: CurrentSnapshot,
  provenance: RestoreProvenance,
  safety: RestoreSafety,
  warnings: string[],
  historyEntry: string | null,
  actor: string,
  audit?: RestoreResult["audit"],
): RestoreResult {
  return {
    status,
    rel: plan.rel,
    root,
    source: plan.source,
    previous: { present: previous.present, sha256: previous.sha256, bytes: previous.bytes },
    written: { sha256: plan.target.sha256, bytes: plan.target.bytes },
    confirm: plan.confirm,
    degraded: provenance.degraded,
    provenance,
    safety,
    warnings,
    historyEntry,
    actor,
    audit: audit ?? (status === "dry-run" ? "restore.dry_run" : "restore.applied"),
  };
}

/** Apply (or dry-run) a plan. All checks are repeated inside the workspace
 *  write lease: the plan may be minutes old and purge/consolidation/other
 *  operators are the expected concurrency. */
export async function executeRestore(
  root: string,
  plan: RestorePlan,
  opts: RestoreExecuteOptions = {},
): Promise<RestoreResult> {
  assertPlanShape(plan);
  const storeRoot = canonicalStoreRoot(root);
  const planRoot = canonicalStoreRoot(plan.root);
  if (planRoot !== storeRoot) {
    throw new RestoreError("invalid-plan", "restore plan was built for a different store root");
  }
  const rel = plan.rel;
  const dryRun = opts.dryRun === true;
  const allowDegraded = opts.allowDegraded === true;
  const allowUnsafe = opts.allowUnsafe === true;
  const actor = normalizeActor(opts.actor);
  const expectedConfirm = plan.current.sha256.slice(0, CONFIRM_HEX_CHARS);
  if (opts.confirm !== undefined && !confirmMatches(opts.confirm, expectedConfirm)) {
    throw new RestoreError(
      "confirm-mismatch",
      `confirm does not match the planned current-file hash (expected ${expectedConfirm}; replan with planRestore)`,
    );
  }
  if (!dryRun && opts.confirm === undefined) {
    throw new RestoreError("confirm-mismatch", `confirm is required for a restore (current ${rel} sha256 prefix: ${expectedConfirm})`);
  }

  return withWorkspaceWriteLease(storeRoot, async (idx, renew) => {
    const { blockers, kind } = collectBlockers(storeRoot);
    if (blockers.length && kind !== null) {
      refuse(idx, plan, actor, new RestoreError(kind, `restore refused: ${blockers.join("; ")}`, { blockers }));
    }
    let source: { entry: RestoreHistoryEntry; content: string };
    try {
      source = resolveSource(storeRoot, rel, plan.source.entry);
    } catch (err) {
      if (err instanceof RestoreError) {
        refuse(idx, plan, actor, err);
      }
      throw err;
    }
    if (source.entry.sha256 !== plan.source.sha256 || source.entry.bytes !== plan.source.bytes) {
      refuse(idx, plan, actor, new RestoreError("source-changed", "restore history entry changed after the plan; replan"));
    }
    let current: CurrentSnapshot;
    try {
      current = readCurrentSnapshot(storeRoot, rel);
    } catch (err) {
      if (err instanceof RestoreError) {
        refuse(idx, plan, actor, err);
      }
      throw err;
    }
    if (current.present !== plan.current.present || current.sha256 !== plan.current.sha256) {
      refuse(idx, plan, actor, new RestoreError(
        "cas-mismatch",
        `current ${rel} changed after the plan (planned ${plan.confirm}, now ${current.sha256.slice(0, CONFIRM_HEX_CHARS)}); replan`,
        { planned: plan.confirm, current: current.sha256.slice(0, CONFIRM_HEX_CHARS) },
      ));
    }
    const confirmValue = opts.confirm;
    if (confirmValue !== undefined && !confirmMatches(confirmValue, current.sha256.slice(0, CONFIRM_HEX_CHARS))) {
      refuse(idx, plan, actor, new RestoreError("confirm-mismatch", "confirm does not match the current file hash"));
    }
    const provenance = analyzeProvenance(idx, storeRoot, rel, source.content);
    const safety = analyzeSafety(storeRoot, rel, source.content);
    const warnings = buildWarnings(rel, current, provenance, safety);
    if (!provenance.ok || (provenance.degraded && !allowDegraded)) {
      const reason = !provenance.ok
        ? `restored ${rel} cites deleted/tombstoned rollout evidence: ${[...provenance.missing, ...provenance.tombstoned].join(", ")}`
        : `restored ${rel} has degraded provenance (${String(provenance.unbacked.length)} unbacked citation(s)); pass allowDegraded to accept`;
      refuse(idx, plan, actor, new RestoreError("provenance-blocked", reason, {
        missing: provenance.missing,
        tombstoned: provenance.tombstoned,
        unbacked: provenance.unbacked,
      }));
    }
    // G5: restored bytes are injected into every later session. A target that
    // matches an injection pattern is refused by default (dry-run stays
    // read-only and only reports it); the operator must pass allowUnsafe.
    const injectionHits = safety.injection.length;
    if (!dryRun && injectionHits > 0 && !allowUnsafe) {
      refuse(idx, plan, actor, new RestoreError(
        "injection-blocked",
        `restored ${rel} would inject content matching ${String(injectionHits)} injection pattern(s); pass allowUnsafe to accept`,
        { injection: safety.injection },
      ));
    }
    if (dryRun) {
      idx.audit(
        "restore.dry_run",
        rel,
        `source=${plan.source.entry}; actor=${actor}; from=${current.sha256.slice(0, CONFIRM_HEX_CHARS)}; to=${plan.target.sha256.slice(0, CONFIRM_HEX_CHARS)}; degraded=${provenance.degraded ? "1" : "0"}; unsafe=${injectionHits > 0 ? "1" : "0"}`,
      );
      return resultOf("dry-run", storeRoot, plan, current, provenance, safety, warnings, null, actor);
    }
    // Snapshot the pre-restore bytes first: if the write below fails or the
    // provenance re-check finds a race, this entry is what an operator would
    // restore from (and it makes the restore itself undoable).
    let historyEntry: string | null = null;
    if (current.present) {
      try {
        historyEntry = recordHistoryEntry(storeRoot, rel, current.content, {
          origin: "restore",
          keep: [plan.source.entry],
        }).entry;
      } catch (err) {
        refuse(idx, plan, actor, err instanceof RestoreError ? err : new RestoreError("unsafe-history", `cannot record pre-restore history: ${String(err)}`));
      }
    }
    renew();
    try {
      writeWorkspaceTextForSnapshot(storeRoot, rel, source.content);
    } catch (err) {
      const detail = `code=write-verify-failed; actor=${actor}; ${String(err)}`;
      idx.audit("restore.refused", rel, detail);
      recordSecurityEvent(storeRoot, { action: "restore.refused", ns: rel, detail });
      throw new RestoreError("write-verify-failed", `failed to write ${rel}: ${String(err)}`, { historyEntry });
    }
    renew();
    const after = readWorkspaceTextForSnapshot(storeRoot, rel);
    if (sha256Hex(after) !== plan.target.sha256) {
      const rolledBack = rollbackWrite(storeRoot, rel, current, idx, actor, "readback hash mismatch");
      throw new RestoreError(
        "write-verify-failed",
        `${rel} readback hash does not match the planned target`,
        { expected: plan.target.sha256, actual: sha256Hex(after), rolledBack, historyEntry },
      );
    }
    // Post-write provenance: purge/prune cannot interleave inside the lease, so
    // a mismatch here means the DB changed in a way we could not predict
    // (recovery thread, direct API write). Roll back to the pre-image rather
    // than leave unverifiable bytes in the injected document.
    const postProvenance = analyzeProvenance(idx, storeRoot, rel, after);
    if (!postProvenance.ok || (postProvenance.degraded && !allowDegraded)) {
      const rolledBack = rollbackWrite(storeRoot, rel, current, idx, actor, "post-write provenance check failed");
      throw new RestoreError(
        "provenance-blocked",
        `${rel} failed the post-write provenance check; ${rolledBack ? "pre-restore bytes were restored" : "ROLLBACK FAILED"}`,
        { provenance: postProvenance, rolledBack, historyEntry },
      );
    }
    // An operator-forced unsafe write is a distinct audit action: evidence
    // readers must be able to tell it apart from a normal restore (G5).
    const appliedAudit: RestoreResult["audit"] = injectionHits > 0 ? "restore.applied_unsafe" : "restore.applied";
    const appliedDetail = `source=${plan.source.entry}; actor=${actor}; previous=${current.present ? current.sha256.slice(0, CONFIRM_HEX_CHARS) : "absent"}; target=${plan.target.sha256.slice(0, CONFIRM_HEX_CHARS)}; bytes=${String(plan.target.bytes)}; backup=${historyEntry ?? "none"}; degraded=${postProvenance.degraded ? "1" : "0"}; unsafe=${injectionHits > 0 ? "1" : "0"}`;
    idx.audit(appliedAudit, rel, appliedDetail);
    recordSecurityEvent(storeRoot, { action: appliedAudit, ns: rel, detail: appliedDetail });
    return resultOf("applied", storeRoot, plan, current, postProvenance, safety, warnings, historyEntry, actor, appliedAudit);
  });
}
