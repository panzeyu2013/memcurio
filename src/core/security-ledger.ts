/**
 * Append-only, hash-chained security ledger (round-3 review G4/P2-2).
 *
 * The SQLite `audit` table is bounded (20k rows, trimmed every 256 inserts):
 * ordinary read traffic can push a destructive operation's only evidence out of
 * the window, and it is not tamper-evident. This module keeps the security
 * actions that must survive that window in a separate append-only JSONL file per
 * month under `state/security/`:
 *
 *   {"v":1,"seq":1,"at":"...","action":"restore.applied","ns":"MEMORY.md",
 *    "detail":"...","prevHash":"<64 hex>","hash":"<64 hex>"}
 *
 * - `hash = sha256(prevHash + "\n" + v + "\n" + seq + "\n" + at + "\n" +
 *   action + "\n" + ns + "\n" + detail)`, so any later edit of an event (or
 *   of the previous one) breaks the chain; `verifySecurityLedger` recomputes it.
 * - The first event links to {@link SECURITY_LEDGER_GENESIS}; later events link
 *   to their predecessor (`prevHash`) and carry a monotonically increasing
 *   `seq`, which also detects a deleted event in the middle.
 * - The chain alone cannot see a *tail* loss: a deleted month file or trimmed
 *   trailing lines leave every surviving line linked, so verification of what
 *   is left still passes. `state/security-head.json` (outside
 *   `state/security/`, 0600, atomic rename) therefore records the newest
 *   `seq`/`hash` and the total event `count` after every successful append,
 *   and `verifySecurityLedger` compares the recomputed tail with it:
 *   head-behind (crash window, recoverable), count-mismatch (deleted files /
 *   trimmed lines), hash-mismatch (rewritten tail), or a missing/invalid head.
 *   Only a provable crash artifact (head-behind) or a store that never had a
 *   head (an R4 store's first append under this version) is re-baselined
 *   silently; every other disagreement is first recorded as
 *   `security.head_mismatch` (reason plus the expected/actual seq/count/hash),
 *   so ordinary activity can never launder a tampered ledger into a healthy
 *   checkpoint.
 * - Files are created 0600 inside a 0700 directory, one append per event with
 *   O_APPEND + fsync. A per-ledger lock file serializes read-head/append across
 *   processes (the append is a read-compute-write, so O_APPEND alone is not
 *   enough); a stale lock (crashed writer) is reclaimed after
 *   {@link SECURITY_LEDGER_LOCK_STALE_MS}.
 * - A crash between the write and its trailing newline leaves a torn last line.
 *   Under the append lock such a tail (no trailing "\n") is truncated back to
 *   the last newline before the next event is chained, and the repair itself is
 *   recorded as `security.repaired`. A complete but invalid line is never
 *   rewritten: it may be tampering and stays visible to verification. The
 *   explicit head repair runs the same torn-tail repair under the same lock
 *   before it rebuilds the head, so an operator can heal that crash artifact
 *   instead of seeing it reported as a broken chain; it still refuses (and
 *   writes nothing) when the COMPLETE lines do not verify.
 * - A known limitation: an attacker who can rewrite the whole ledger can also
 *   rewrite a valid chain. The chain is evidence integrity against accidental /
 *   partial tampering and pruning, not an HMAC anchored outside the store.
 *
 * Every public entry point is fail-soft by design: a security event is evidence
 * of a decision that already happened, so failing to append it must never fail
 * (or roll back) a purge/restore/note write. `recordSecurityEvent` returns
 * `undefined` when the event could not be persisted; callers keep going.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { join, resolve } from "node:path";

import { assertStatePath, ensureStateDir } from "./paths.js";
import { redactSecrets } from "./sanitize.js";
import { atomicWrite } from "./transaction.js";

/** Store-relative directory holding the ledger files (0700). */
export const SECURITY_LEDGER_DIR = "state/security";
export const SECURITY_LEDGER_VERSION = 1;
/** `prevHash` of the very first event in a store's ledger. */
export const SECURITY_LEDGER_GENESIS = "0".repeat(64);
/** Store-relative head checkpoint: newest seq/hash + total event count. Kept
 *  OUTSIDE `state/security/` so a deleted ledger file cannot also erase the
 *  record of how long the chain used to be. */
export const SECURITY_HEAD_REL = "state/security-head.json";
export const SECURITY_HEAD_VERSION = 1;
export const SECURITY_LEDGER_MAX_ACTION_CHARS = 120;
export const SECURITY_LEDGER_MAX_NS_CHARS = 200;
export const SECURITY_LEDGER_MAX_DETAIL_CHARS = 600;
/** Ledger files are `ledger-<yyyy-mm>.jsonl` (UTC event month). */
export const SECURITY_LEDGER_FILE_RE = /^ledger-\d{4}-\d{2}\.jsonl$/;
/** A lock younger than this is a live writer; older is a crashed one. */
export const SECURITY_LEDGER_LOCK_STALE_MS = 15_000;
const LOCK_NAME = ".append.lock";
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 10;
const SUMMARY_CACHE_LIMIT = 64;

/** Security actions mirrored into the ledger. Kept as data so docs/tests can
 *  assert the surface without importing every call site. `security.*` stays
 *  reserved for the ledger's own state (torn-tail repair, head-checkpoint
 *  mismatch/tamper incidents); unknown dotted actions are accepted so a future
 *  operator action needs no module change, but the shape is validated. */
export const SECURITY_EVENT_ACTIONS = [
  "security.repaired",
  "security.head_mismatch",
  "restore.applied",
  "restore.applied_unsafe",
  "restore.refused",
  "restore.rollback",
  "restore.rollback_failed",
  "recovery.conflict_resolved",
  "purge.hard",
  "write.approval",
  "history.failed",
  "notes.revoked",
  "notes.revoke_rejected",
] as const;

export interface SecurityEvent {
  v: 1;
  /** 1-based, contiguous across files (a gap means a deleted event). */
  seq: number;
  /** Event time (ISO-8601, UTC). */
  at: string;
  action: string;
  /** Target/namespace of the event ("-", a document name, a note kind, ...). */
  ns: string;
  detail: string;
  /** Hash of the previous event, or {@link SECURITY_LEDGER_GENESIS}. */
  prevHash: string;
  /** Chain hash of this event (see {@link chainHash}). */
  hash: string;
}

/** Shape of `state/security-head.json`: the chain head as of the last
 *  successful append, written AFTER the event line is fsynced. */
export interface SecurityHeadCheckpoint {
  version: 1;
  /** `seq` of the newest event (0 when the ledger was never written). */
  seq: number;
  /** `hash` of the newest event ({@link SECURITY_LEDGER_GENESIS} at seq 0). */
  hash: string;
  /** Total event count across every ledger file at `updatedAt`. */
  count: number;
  /** ISO-8601 write time of the checkpoint itself. */
  updatedAt: string;
}

export type SecurityLedgerCheckpointReason =
  /** No checkpoint exists while the ledger is not empty (deleted head). */
  | "head-missing"
  /** The checkpoint is unreadable, not JSON, or has an invalid shape. */
  | "head-invalid"
  /** The ledger has STRICTLY advanced past the checkpoint: a crash between
   *  the ledger fsync and the head write. Recoverable: the next append
   *  re-baselines the head. */
  | "head-behind"
  /** The ledger holds fewer / inconsistent events than the checkpoint
   *  recorded: a monthly file was deleted or trailing lines were trimmed. */
  | "count-mismatch"
  /** Same event count, different head hash: the tail was rewritten. */
  | "hash-mismatch"
  /** Same event count, different head seq: files were re-chained/merged. */
  | "seq-mismatch"
  /** The ledger directory itself could not be read. */
  | "unreadable";

export interface SecurityLedgerHeadClaim {
  seq: number;
  hash: string;
  count: number;
}

export interface SecurityLedgerCheckpoint {
  /** True when `state/security-head.json` exists (even if invalid). */
  present: boolean;
  /** False when the checkpoint disagrees with the ledger, is missing while the
   *  ledger is not empty, or cannot be trusted. */
  ok: boolean;
  reason?: SecurityLedgerCheckpointReason;
  /** What the head checkpoint recorded (null when absent/unparseable). */
  expected: SecurityLedgerHeadClaim | null;
  /** What the ledger files actually contain (null when unreadable). */
  actual: SecurityLedgerHeadClaim | null;
  /** Parse/fence error when the head exists but cannot be trusted. */
  error?: string;
}

export interface SecurityLedgerSummary {
  /** Total number of events across every ledger file. */
  count: number;
  /** Newest event (without the hash chain fields). */
  last: { seq: number; at: string; action: string; ns: string } | null;
  /** True when the whole chain verifies (hash + link + seq). */
  chainOk: boolean;
  /** True when the head checkpoint matches the recomputed chain head/count. */
  checkpointOk: boolean;
  /** Number of monthly ledger files. */
  files: number;
  /** Total size of the monthly ledger files in bytes. */
  bytes: number;
  /** First chain verification problem, when the ledger could not be verified. */
  error?: string;
}

export interface SecurityLedgerVerification {
  /** Chain-only result: hash + link + contiguous seq of the events on disk. */
  ok: boolean;
  count: number;
  files: string[];
  last: SecurityEvent | null;
  errors: string[];
  /** Tamper/trim detection against `state/security-head.json`. Kept separate
   *  from `ok` so a chain that merely lost its tail is distinguishable from a
   *  broken chain, and the recoverable head-behind crash window is not a
   *  chain failure. */
  checkpoint: SecurityLedgerCheckpoint;
}

/** Options for {@link repairSecurityLedgerHead}. */
export interface RepairSecurityLedgerHeadOptions {
  /** Self-reported operator identity recorded in the repair event detail.
   *  Scrubbed/capped like every other detail; defaults to "operator" (the
   *  CLI's actor default). */
  actor?: string;
}

/** Result of {@link repairSecurityLedgerHead}. `before`/`after` are exactly the
 *  checkpoint comparison `verifySecurityLedger` reports, so an operator sees
 *  what the repair changed while the repair event keeps the claim itself. */
export interface SecurityLedgerHeadRepairResult {
  /** True when the chain verified and the head is consistent afterwards
   *  (already consistent, or rebuilt by this call). */
  ok: boolean;
  /** True when a `security.repaired` event was appended and the head rebuilt. */
  repaired: boolean;
  /** True when a torn (not newline-terminated) tail was truncated and anchored
   *  as `security.repaired` by this call before the head was rebuilt. Only the
   *  crash artifact is truncated: a complete but invalid line is never treated
   *  as a torn tail and is never truncated. */
  tornTailRepaired: boolean;
  /** The checkpoint reason that was repaired (null when nothing needed it). */
  reason: SecurityLedgerCheckpointReason | null;
  /** `verifySecurityLedger().checkpoint` BEFORE the repair. */
  before: SecurityLedgerCheckpoint;
  /** `verifySecurityLedger().checkpoint` AFTER the repair; null when nothing
   *  was written (head already consistent, or the repair was refused). */
  after: SecurityLedgerCheckpoint | null;
  /** The appended `security.repaired` event, when one was written. */
  event: SecurityEvent | null;
  /** Operator identity recorded in the event detail ("operator" by default). */
  actor: string;
  /** Why the repair was refused/failed (broken chain, fenced state tree, lock
   *  contention, head write failure). */
  error?: string;
}

export interface RecordSecurityEventInput {
  action: string;
  /** Target/namespace of the event (default "-"). */
  ns?: string;
  /** Free-form evidence (redacted + capped before it is stored). */
  detail?: string;
  /** Override the event time (tests / backfill). Invalid values fall back to
   *  the current time so a bad caller cannot strand an event in no file. */
  at?: string;
}

export interface ListSecurityEventsOptions {
  /** Newest first. Default 200. */
  limit?: number;
  /** Exact action, or a prefix when it ends with ".*" ("restore.*"). */
  action?: string;
}

interface LedgerFile {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
}

// ------------------------------------------------------------------ helpers

function ledgerDir(root: string): string {
  return join(resolve(root), "state", "security");
}

/** Sanitized class of a filesystem fault. A ledger read error is copied into
 *  the model-facing status JSON (`api.integrationStatus.securityLedger.error`),
 *  so a raw fs message — which embeds the store's absolute path — must never
 *  ride it: keep the error class only (C7 P2-7, same rule as the read faces'
 *  degraded reasons). */
function fsFailureCategory(error: unknown): string {
  const candidate = error as { code?: unknown; name?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  if (/^E[A-Z0-9]{1,20}$/.test(code) || /^SQLITE_[A-Z0-9_]{1,40}$/.test(code)) {
    return code;
  }
  const name = typeof candidate?.name === "string" ? candidate.name : "";
  if (name !== "" && name !== "Error" && /^[A-Za-z][A-Za-z0-9_]{1,40}$/.test(name)) {
    return name;
  }
  return "unclassified ledger error";
}

function ledgerFiles(root: string): { files: LedgerFile[]; error?: string } {
  const dir = ledgerDir(root);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { files: [] };
    }
    return { files: [], error: `security ledger directory is unreadable: ${fsFailureCategory(err)}` };
  }
  const files: LedgerFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SECURITY_LEDGER_FILE_RE.test(entry.name)) {
      continue;
    }
    const path = join(dir, entry.name);
    try {
      const stat = statSync(path);
      files.push({ name: entry.name, path, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Vanished between readdir and stat: not part of the ledger anymore.
    }
  }
  // Lexicographic order equals chronological order for yyyy-mm names.
  return { files: files.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** One-line JSON fields are flattened: a newline must never split an event
 *  across two lines (the ledger is line-oriented evidence). Codepoint-based so
 *  the control range is expressed without a control-character regex. */
function stripLineControls(value: string): string {
  let safe = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    safe += code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029 ? " " : char;
  }
  return safe;
}

function cleanField(value: string | undefined, max: number): string {
  if (value === undefined) {
    return "";
  }
  return stripLineControls(redactSecrets(value).text).trim().slice(0, max);
}

const ACTION_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function cleanAction(action: string): string | undefined {
  if (typeof action !== "string") {
    return undefined;
  }
  const safe = cleanField(action, SECURITY_LEDGER_MAX_ACTION_CHARS);
  return ACTION_RE.test(safe) ? safe : undefined;
}

/** Normalize an ISO event time to the exact shape hashed/verified (millisecond
 *  ISO). Falls back to "now" so a caller mistake cannot lose the event. */
function normalizeAt(at: string | undefined): string {
  if (typeof at === "string" && AT_RE.test(at)) {
    const parsed = new Date(at);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === at) {
      return at;
    }
  }
  return new Date().toISOString();
}

function fileStamp(at: string): string {
  return at.slice(0, 7); // "yyyy-mm"
}

/** "yyyy-mm" of the LATER month: the ledger file an append must land in. */
function maxStamp(left: string, right: string): string {
  return left >= right ? left : right;
}

/** "yyyy-mm" encoded in a `ledger-<yyyy-mm>.jsonl` file name. */
function fileStampOfName(name: string): string {
  return name.slice("ledger-".length, "ledger-".length + 7);
}

/** Month of the NEWEST ledger file on disk ("" when the ledger is empty).
 *  An append never targets a month older than this: a backfilled or
 *  clock-skewed event can live in a later file than its own `at`, so only the
 *  newest file name guarantees that lexicographic file order equals chain
 *  order (review P1-2). */
function latestLedgerStamp(files: LedgerFile[]): string {
  const newest = files[files.length - 1];
  return newest === undefined ? "" : fileStampOfName(newest.name);
}

/** Chain hash: every field of the event plus the previous hash, joined by a
 *  byte the JSON/sanitizer can never leave inside a field. */
function chainHash(prevHash: string, event: Pick<SecurityEvent, "v" | "seq" | "at" | "action" | "ns" | "detail">): string {
  const payload = [
    prevHash,
    String(event.v),
    String(event.seq),
    event.at,
    event.action,
    event.ns,
    event.detail,
  ].join("\n");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function parseEventLine(line: string): SecurityEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    record.v !== SECURITY_LEDGER_VERSION
    || !Number.isSafeInteger(record.seq)
    || (record.seq as number) < 1
    || typeof record.at !== "string"
    || typeof record.action !== "string"
    || typeof record.ns !== "string"
    || typeof record.detail !== "string"
    || typeof record.prevHash !== "string"
    || typeof record.hash !== "string"
    || !HASH_RE.test(record.prevHash)
    || !HASH_RE.test(record.hash)
  ) {
    return null;
  }
  return {
    v: 1,
    seq: record.seq as number,
    at: record.at,
    action: record.action,
    ns: record.ns,
    detail: record.detail,
    prevHash: record.prevHash,
    hash: record.hash,
  };
}

/** Read one ledger file as text; a failure is reduced to its class because the
 *  message can reach the model-facing status JSON (see {@link fsFailureCategory}). */
function readLedgerText(path: string): { text: string; error?: string } {
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (err) {
    return { text: "", error: `cannot read security ledger file: ${fsFailureCategory(err)}` };
  }
}

/** Parse the COMPLETE lines of one ledger file: unparseable lines are reported
 *  (tamper evidence readers skip) and skipped; line numbers are 1-based. */
function parseEventText(text: string): { events: SecurityEvent[]; errors: string[] } {
  const events: SecurityEvent[] = [];
  const errors: string[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) {
      continue;
    }
    const event = parseEventLine(line);
    if (event === null) {
      errors.push(`unparseable security event (line ${String(index + 1)})`);
      continue;
    }
    events.push(event);
  }
  return { events, errors };
}

function readFileEvents(path: string): { events: SecurityEvent[]; errors: string[]; unreadable: boolean } {
  const read = readLedgerText(path);
  if (read.error !== undefined) {
    return { events: [], errors: [read.error], unreadable: true };
  }
  return { ...parseEventText(read.text), unreadable: false };
}

/** Read every event of the store's ledger, oldest first. `unreadable` marks
 *  files that could not be read at all (as opposed to lines that are merely
 *  unparseable tamper evidence), so a writer can refuse to fork the chain. */
function readAllEvents(root: string): { events: SecurityEvent[]; errors: string[]; unreadable: boolean } {
  const listed = ledgerFiles(root);
  if (listed.error !== undefined) {
    return { events: [], errors: [listed.error], unreadable: true };
  }
  const events: SecurityEvent[] = [];
  const errors: string[] = [];
  let unreadable = false;
  for (const file of listed.files) {
    const read = readFileEvents(file.path);
    events.push(...read.events);
    errors.push(...read.errors.map((error) => `${file.name}: ${error}`));
    if (read.unreadable) {
      unreadable = true;
    }
  }
  return { events, errors, unreadable };
}

// --------------------------------------------------------- head checkpoint

/** Raw content of `state/security-head.json`. Never follows a symlink: the
 *  path is fenced through {@link assertStatePath} like every other state file. */
function readHeadRaw(root: string): { raw: string | null; present: boolean; error?: string } {
  let path: string;
  try {
    path = assertStatePath(root, SECURITY_HEAD_REL);
  } catch (err) {
    // A store root that does not exist has no checkpoint, exactly like its
    // ledger directory: report it absent (empty store) rather than invalid.
    try {
      statSync(resolve(root));
    } catch {
      return { raw: null, present: false };
    }
    // Otherwise the head file itself (or its state/ parent) is a symlink or
    // escapes the store: it exists as an unsafe component, so report it.
    return { raw: null, present: true, error: `security head checkpoint is not a safe state path: ${String(err)}` };
  }
  try {
    return { raw: readFileSync(path, "utf8"), present: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { raw: null, present: false };
    }
    return { raw: null, present: true, error: `security head checkpoint is unreadable: ${String(err)}` };
  }
}

/** Parse the head checkpoint; `head` is null when it is absent or invalid.
 *  `present` still reports an on-disk file that failed validation, so a
 *  deleted head is distinguishable from a corrupted one. */
function readHeadCheckpoint(root: string): {
  head: SecurityHeadCheckpoint | null;
  present: boolean;
  error?: string;
} {
  const raw = readHeadRaw(root);
  if (raw.raw === null) {
    return raw.error === undefined
      ? { head: null, present: raw.present }
      : { head: null, present: raw.present, error: raw.error };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.raw);
  } catch {
    return { head: null, present: true, error: "security head checkpoint is not valid JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { head: null, present: true, error: "security head checkpoint is not a JSON object" };
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== SECURITY_HEAD_VERSION
    || !Number.isSafeInteger(record.seq)
    || (record.seq as number) < 0
    || !Number.isSafeInteger(record.count)
    || (record.count as number) < 0
    || typeof record.hash !== "string"
    || !HASH_RE.test(record.hash)
    || typeof record.updatedAt !== "string"
    || !AT_RE.test(record.updatedAt)
  ) {
    return { head: null, present: true, error: "security head checkpoint has an invalid shape" };
  }
  return {
    head: {
      version: 1,
      seq: record.seq as number,
      hash: record.hash,
      count: record.count as number,
      updatedAt: record.updatedAt,
    },
    present: true,
  };
}

/** Newest head checkpoint, or null when the store has none (never appended, or
 *  the file is missing/invalid). Exported for the operator face
 *  (`api.securityLedgerHead` / `memcurio-restore security verify`). */
export function securityLedgerHead(root: string): SecurityHeadCheckpoint | null {
  return readHeadCheckpoint(root).head;
}

/** Atomically replace the head checkpoint (0600). Called under the append lock
 *  AFTER the ledger lines are fsynced, so a crash in between leaves a
 *  recoverable head-behind, never a checkpoint that claims an unwritten tail. */
function writeHeadCheckpoint(root: string, checkpoint: SecurityHeadCheckpoint): void {
  const path = assertStatePath(root, SECURITY_HEAD_REL);
  atomicWrite(path, `${JSON.stringify(checkpoint)}\n`);
  try {
    chmodSync(path, 0o600);
  } catch {
    // atomicWrite already created it 0600; filesystems without chmod keep that.
  }
}

function headClaimOf(head: SecurityHeadCheckpoint): SecurityLedgerHeadClaim {
  return { seq: head.seq, hash: head.hash, count: head.count };
}

/** Compare the head checkpoint with the recomputed chain tail. `hashAtSeq` is
 *  the chain hash of the event whose seq equals the checkpoint's, which proves
 *  a head-behind checkpoint is still a prefix of the current chain. */
function compareHeadCheckpoint(
  read: { head: SecurityHeadCheckpoint | null; present: boolean; error?: string },
  actual: SecurityLedgerHeadClaim,
  hashAtSeq: string | null,
  ledgerError?: string,
): SecurityLedgerCheckpoint {
  const expected = read.head === null ? null : headClaimOf(read.head);
  if (ledgerError !== undefined) {
    return { present: read.present, ok: false, reason: "unreadable", expected, actual: null, error: ledgerError };
  }
  if (!read.present) {
    if (actual.count === 0 && actual.seq === 0) {
      // A never-written ledger has no checkpoint yet; that is the healthy empty
      // state, not a missing-tamper signal.
      return { present: false, ok: true, expected: null, actual };
    }
    return { present: false, ok: false, reason: "head-missing", expected: null, actual };
  }
  if (read.head === null) {
    return {
      present: true,
      ok: false,
      reason: "head-invalid",
      expected: null,
      actual,
      ...(read.error === undefined ? {} : { error: read.error }),
    };
  }
  if (expected !== null && expected.seq === actual.seq && expected.hash === actual.hash && expected.count === actual.count) {
    return { present: true, ok: true, expected, actual };
  }
  // Crash between the ledger fsync and the head write: every event the
  // checkpoint knew is still in the chain and the chain has advanced STRICTLY
  // past it. A checkpoint sitting at the same seq but with a different
  // count/hash is not a crash artifact (a crash never rewrites a checkpoint), so
  // it must fall through to the tamper reasons instead of being re-baselined
  // silently (review P1-1/P2-3). A seq-0 claim is never written by this module,
  // so it cannot be a head-behind window either.
  const prefixOk = expected !== null
    && (expected.seq === 0 ? actual.count === 0 : hashAtSeq === expected.hash);
  if (prefixOk && expected !== null && actual.seq > expected.seq && actual.count >= expected.count) {
    return { present: true, ok: false, reason: "head-behind", expected, actual };
  }
  if (expected !== null && actual.count !== expected.count) {
    return { present: true, ok: false, reason: "count-mismatch", expected, actual };
  }
  if (expected !== null && actual.seq !== expected.seq) {
    return { present: true, ok: false, reason: "seq-mismatch", expected, actual };
  }
  return { present: true, ok: false, reason: "hash-mismatch", expected, actual };
}

/** One-line evidence detail for `security.head_mismatch`: the checkpoint's
 *  claim (expected) and the claim recomputed from the ledger files (actual), so
 *  a later re-baseline cannot erase WHAT disagreed (the lost seq/count/hash). */
function headMismatchDetail(comparison: SecurityLedgerCheckpoint): string {
  const claim = (value: SecurityLedgerHeadClaim | null): string =>
    value === null ? "absent" : `seq=${String(value.seq)} count=${String(value.count)} hash=${value.hash}`;
  const reason = comparison.reason ?? "unknown";
  const error = comparison.error === undefined ? "" : `; error=${comparison.error}`;
  return `reason=${reason}; expected=${claim(comparison.expected)}; actual=${claim(comparison.actual)}${error}; head re-baselined from the ledger files`;
}

/** One-line evidence detail for an explicit head repair: the checkpoint reason
 *  plus the previous/expected/actual seq+count+hash, so an operator's repair
 *  cannot silently erase WHAT disagreed (a deleted month file, a trimmed or
 *  rewritten tail, a tampered count). The empty-ledger baseline is the zero
 *  head (prev=seq=0 hash=genesis). */
function headRepairDetail(comparison: SecurityLedgerCheckpoint, actor: string): string {
  const claim = (value: SecurityLedgerHeadClaim | null): string =>
    value === null ? "absent" : `seq=${String(value.seq)} count=${String(value.count)} hash=${value.hash}`;
  const reason = comparison.reason ?? "unknown";
  // A head-invalid repair replaces the corrupt file, so keep its parse/fence
  // error as evidence too (a head-missing repair has none).
  const error = comparison.error === undefined ? "" : `; error=${comparison.error}`;
  return `reason=${reason}; prev=${claim(comparison.actual)}; expected=${claim(comparison.expected)}; actual=${claim(comparison.actual)}${error}; head re-baselined from the ledger files; actor=${actor}`
    .slice(0, SECURITY_LEDGER_MAX_DETAIL_CHARS);
}

/** True when the file's last byte is not "\n": a crash landed between the
 *  write() of a line and its trailing newline. Read-only — an intact file is
 *  never opened for writing, so a read-only older ledger file does not block
 *  appends to a newer one. */
function isTornTail(file: LedgerFile): boolean {
  if (file.size === 0) {
    return false;
  }
  const fd = openSync(file.path, "r");
  try {
    const last = Buffer.allocUnsafe(1);
    return readSync(fd, last, 0, 1, file.size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Truncate a torn last line (one that does not end in "\n") and return how many
 * bytes were dropped; `null` means the file already ends with a newline.
 * Only a non-newline-terminated tail is touched: a complete but invalid line
 * may be evidence of tampering and is left visible to verification. Called
 * under the append lock, before the chain head is read for the new event.
 */
function repairTornTail(file: LedgerFile): number | null {
  if (!isTornTail(file)) {
    return null;
  }
  const fd = openSync(file.path, "r+");
  try {
    // Find the last newline backwards in bounded chunks; no newline at all
    // truncates the whole torn file (it never contained a complete event).
    let keep = 0;
    let end = file.size;
    while (end > 0 && keep === 0) {
      const start = Math.max(0, end - 64 * 1024);
      const length = end - start;
      const buffer = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const got = readSync(fd, buffer, filled, length - filled, start + filled);
        if (got === 0) {
          break;
        }
        filled += got;
      }
      for (let index = filled - 1; index >= 0; index -= 1) {
        if (buffer[index] === 0x0a) {
          keep = start + index + 1;
          break;
        }
      }
      end = start;
    }
    ftruncateSync(fd, keep);
    // Durable before the replacement event is chained after the repaired tail.
    fsyncSync(fd);
    return file.size - keep;
  } finally {
    closeSync(fd);
  }
}

// --------------------------------------------------------------------- lock

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // last-resort busy wait when Atomics.wait is unavailable
    }
  }
}

/** Serialize read-head + append across processes. Returns the lock path or
 *  null when the lock cannot be taken (the event is then dropped, never
 *  appended out of chain order). */
function acquireLedgerLock(dir: string): string | null {
  const lock = join(dir, LOCK_NAME);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeSync(fd, String(process.pid));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return lock;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        return null;
      }
    }
    try {
      if (Date.now() - lstatSync(lock).mtimeMs > SECURITY_LEDGER_LOCK_STALE_MS) {
        unlinkSync(lock);
        continue;
      }
    } catch {
      // Lock vanished between open and lstat: retry immediately.
      continue;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

function releaseLedgerLock(lock: string | null): void {
  if (lock === null) {
    return;
  }
  try {
    unlinkSync(lock);
  } catch {
    // Already gone (stale reclaim) — nothing to release.
  }
}

// ------------------------------------------------------------------- writer

function prepareLedgerDir(root: string): string | null {
  try {
    const dir = ensureStateDir(root, SECURITY_LEDGER_DIR);
    try {
      chmodSync(dir, 0o700);
    } catch {
      // A filesystem without chmod (or not the owner) keeps its mode; the
      // state/ fence already proved the path stays inside the store.
    }
    return dir;
  } catch {
    return null;
  }
}

/** Append ONE already-chained event line to its monthly file (O_APPEND + fsync,
 *  0600). The caller must hold the append lock and have proven the chain head;
 *  the fsync makes the evidence durable before the head checkpoint claims it. */
function appendEventLine(root: string, event: SecurityEvent, stamp: string): void {
  const rel = `${SECURITY_LEDGER_DIR}/ledger-${stamp}.jsonl`;
  const path = assertStatePath(root, rel);
  const fd = openSync(path, "a", 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify(event)}\n`);
    // The ledger is evidence: flush the append before the caller continues.
    // Missing one fsync on crash would break the chain at the last line.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append ONE security event to the store's ledger.
 *
 * Fail-soft by contract: returns the persisted event, or `undefined` when the
 * ledger could not be written (read-only store, lock contention, symlinked
 * state tree). Never throws, never partially appends.
 *
 * A head-checkpoint disagreement that is not a provable crash artifact is
 * recorded as `security.head_mismatch` BEFORE the head is re-baselined, so
 * tampering stays visible after the next ordinary append.
 */
export function recordSecurityEvent(root: string, input: RecordSecurityEventInput): SecurityEvent | undefined {
  const action = cleanAction(input.action);
  if (action === undefined) {
    return undefined;
  }
  const at = normalizeAt(input.at);
  const ns = cleanField(input.ns, SECURITY_LEDGER_MAX_NS_CHARS) || "-";
  const detail = cleanField(input.detail, SECURITY_LEDGER_MAX_DETAIL_CHARS);
  const dir = prepareLedgerDir(root);
  if (dir === null) {
    return undefined;
  }
  const lock = acquireLedgerLock(dir);
  if (lock === null) {
    return undefined;
  }
  try {
    const listed = ledgerFiles(root);
    if (listed.error !== undefined) {
      // The chain head cannot be proven: appending would fork the chain.
      return undefined;
    }
    // A torn tail (crash between write and newline) would swallow the next
    // event and duplicate its seq, so repair it under the same lock first.
    const repairs: Array<{ file: string; droppedBytes: number }> = [];
    for (const file of listed.files) {
      const droppedBytes = repairTornTail(file);
      if (droppedBytes !== null) {
        repairs.push({ file: file.name, droppedBytes });
      }
    }
    // Read the whole ledger under the lock: the next seq/prevHash and the total
    // event count come from the files that are actually on disk. The count must
    // NOT be carried over from the last checkpoint (review P2-3): a checkpoint
    // whose count was edited would otherwise be trusted forever and the drift
    // could never be detected again.
    const ledger = readAllEvents(root);
    if (ledger.unreadable) {
      // A ledger file cannot be read, so the chain head cannot be proven and the
      // append would fork the chain. Drop the event (fail-soft contract).
      return undefined;
    }
    const headCandidate = ledger.events[ledger.events.length - 1];
    const head = headCandidate === undefined ? null : headCandidate;
    const nowAt = new Date().toISOString();
    const priorHead = readHeadCheckpoint(root);
    const actualClaim: SecurityLedgerHeadClaim = {
      seq: head?.seq ?? 0,
      hash: head?.hash ?? SECURITY_LEDGER_GENESIS,
      count: ledger.events.length,
    };
    const checkpointSeq = priorHead.head?.seq;
    const hashAtCheckpointSeq = checkpointSeq === undefined
      ? null
      : (ledger.events.find((event) => event.seq === checkpointSeq)?.hash ?? null);
    const comparison = compareHeadCheckpoint(priorHead, actualClaim, hashAtCheckpointSeq);
    // ONLY provable crash artifacts may be re-baselined without leaving
    // evidence: the ledger is ahead of its checkpoint (head-behind), or the
    // store has no checkpoint at all (an R4 store's first append under this
    // version / a deleted head). Every other disagreement — deleted month file,
    // trimmed or rewritten tail, corrupt head, tampered count — is recorded as
    // `security.head_mismatch` first, so one ordinary append can never launder
    // tampering into a healthy checkpoint (review P1-1).
    const silentRebaseline = comparison.ok
      || comparison.reason === "head-behind"
      || comparison.reason === "head-missing";
    const appends: Array<{ event: SecurityEvent; stamp: string }> = [];
    let seq = actualClaim.seq;
    let prevHash = actualClaim.hash;
    // Never append to a month older than the newest ledger FILE on disk (not
    // just the month of the chain head's own `at`): a backfilled or
    // clock-skewed event can live in a later file than its timestamp, and only
    // the newest file name keeps lexicographic file order equal to chain order
    // (review P1-2).
    let lastStamp = maxStamp(head === null ? "" : fileStamp(head.at), latestLedgerStamp(listed.files));
    const next = (fields: Pick<SecurityEvent, "at" | "action" | "ns" | "detail">): SecurityEvent => {
      seq += 1;
      const event: SecurityEvent = {
        v: SECURITY_LEDGER_VERSION,
        seq,
        at: fields.at,
        action: fields.action,
        ns: fields.ns,
        detail: fields.detail,
        prevHash,
        hash: "",
      };
      event.hash = chainHash(event.prevHash, event);
      prevHash = event.hash;
      // Appends are strictly monotonic even when a caller backdates an event (a
      // clock skew, an operator replaying an incident): the target file is never
      // older than the newest existing ledger file, so lexicographic file order
      // stays chain order and verification never sees seq out of order across
      // files. The event's own `at` keeps the real timestamp.
      const stamp = lastStamp === "" ? fileStamp(event.at) : maxStamp(lastStamp, fileStamp(event.at));
      lastStamp = stamp;
      appends.push({ event, stamp });
      return event;
    };
    for (const repair of repairs) {
      next({
        at: nowAt,
        action: "security.repaired",
        ns: repair.file,
        detail: `dropped=${String(repair.droppedBytes)}B; torn tail without a trailing newline truncated to the last newline before append`,
      });
    }
    if (!silentRebaseline) {
      next({
        at: nowAt,
        action: "security.head_mismatch",
        ns: SECURITY_HEAD_REL,
        detail: headMismatchDetail(comparison),
      });
    }
    const event = next({ at, action, ns, detail });
    for (const append of appends) {
      appendEventLine(root, append.event, append.stamp);
    }
    // Head checkpoint LAST: the evidence line is already fsynced, so a crash
    // here leaves the recoverable head-behind window, never a head that claims
    // an unwritten event. Fail-soft like the append itself.
    const finalEvent = appends[appends.length - 1]?.event;
    if (finalEvent !== undefined) {
      try {
        writeHeadCheckpoint(root, {
          version: SECURITY_HEAD_VERSION,
          seq: finalEvent.seq,
          hash: finalEvent.hash,
          // The real number of events on disk after this append, never a value
          // carried over from the previous checkpoint (review P2-3).
          count: actualClaim.count + appends.length,
          updatedAt: nowAt,
        });
      } catch {
        // The ledger line is the evidence; a stale/missing head is reported by
        // verifySecurityLedger (head-behind / head-invalid) and re-baselined by
        // the next append.
      }
    }
    summaryCache.delete(resolve(root));
    return event;
  } catch {
    return undefined;
  } finally {
    releaseLedgerLock(lock);
  }
}

/** Read-only view of the ledger for the explicit head repair: the COMPLETE
 *  lines are chain-checked and compared with the head checkpoint while a torn
 *  (not newline-terminated) tail is only collected for truncation — nothing is
 *  written here. That keeps the documented refusal honest: a complete but
 *  invalid line (bad hash/prevHash/seq, or unparseable) refuses the repair with
 *  the ledger and the head byte-identical, whereas the crash artifact on the
 *  tail is repairable. The returned checkpoint is exactly what verification
 *  reports once the torn tails are truncated. */
function scanLedgerForRepair(root: string): {
  /** Torn tails found, in file order (oldest month first). */
  torn: LedgerFile[];
  /** Parse/chain/read problems in the COMPLETE lines; empty means they verify. */
  errors: string[];
  /** Complete events that survive the truncation. */
  count: number;
  last: SecurityEvent | null;
  /** Head checkpoint compared with the surviving chain. */
  checkpoint: SecurityLedgerCheckpoint;
} {
  const listed = ledgerFiles(root);
  const headCheckpoint = readHeadCheckpoint(root);
  if (listed.error !== undefined) {
    return {
      torn: [],
      errors: [listed.error],
      count: 0,
      last: null,
      checkpoint: compareHeadCheckpoint(
        headCheckpoint,
        { seq: 0, hash: SECURITY_LEDGER_GENESIS, count: 0 },
        null,
        listed.error,
      ),
    };
  }
  const checkpointSeq = headCheckpoint.head?.seq ?? -1;
  const walk = newChainWalk();
  const torn: LedgerFile[] = [];
  const errors: string[] = [];
  for (const file of listed.files) {
    const read = readLedgerText(file.path);
    if (read.error !== undefined) {
      errors.push(`${file.name}: ${read.error}`);
      continue;
    }
    let { text } = read;
    // Only a missing trailing newline is the crash artifact this path may
    // truncate; every complete line — whatever it contains — stays on disk.
    if (text.length > 0 && !text.endsWith("\n")) {
      torn.push(file);
      text = text.slice(0, text.lastIndexOf("\n") + 1);
    }
    const parsed = parseEventText(text);
    errors.push(...parsed.errors.map((error) => `${file.name}: ${error}`));
    errors.push(...walkChain(file.name, parsed.events, walk, checkpointSeq));
  }
  const actual: SecurityLedgerHeadClaim = {
    seq: walk.last?.seq ?? 0,
    hash: walk.last?.hash ?? SECURITY_LEDGER_GENESIS,
    count: walk.count,
  };
  return {
    torn,
    errors,
    count: walk.count,
    last: walk.last,
    checkpoint: compareHeadCheckpoint(headCheckpoint, actual, walk.hashAtCheckpointSeq),
  };
}

/**
 * Explicitly rebuild `state/security-head.json` from the ledger files — the
 * operator recovery path for the head states `security verify` reports but never
 * fixes on its own (`head-missing`, `head-invalid`, `count|hash|seq-mismatch`;
 * an explicit repair also re-baselines a recoverable `head-behind` window).
 *
 * Runs under the SAME append lock as `recordSecurityEvent`, so a rebuild cannot
 * interleave with (or be clobbered by) a concurrent append. The COMPLETE lines
 * are chain-checked first: a ledger whose complete lines are broken (edited,
 * deleted, duplicated or unparseable events — potential tampering) is refused
 * WITHOUT writing anything, because rebuilding the head of a broken ledger would
 * launder that damage into a healthy checkpoint.
 *
 * A torn tail (a last line without its trailing "\n") is the one crash artifact
 * this path may truncate: like the append path, it is truncated back to the last
 * newline under the same lock and anchored as `security.repaired` (file name and
 * dropped bytes), and only then is the head read/rebuilt. A complete but invalid
 * line is never a torn tail, so it is never truncated or rewritten.
 *
 * On success the rebuild is anchored in the chain itself: the repair events are
 * appended and the new head points at the last one, so `verifySecurityLedger` is
 * fully healthy again AND what disagreed stays visible. A real head mismatch
 * (`head-missing`/`head-invalid`/`count|hash|seq-mismatch`/`head-behind`) is
 * recorded first as a `security.repaired` event (`ns=state/security-head.json`,
 * detail = reason + previous/expected/actual seq+count+hash + actor); a
 * consistent head is simply advanced to the torn-tail evidence. An empty ledger
 * is re-baselined from the zero head (seq 0 / genesis), exactly like the state
 * before the first append.
 *
 * Idempotent: a consistent head with no torn tail is a no-op (`ok:true`,
 * `repaired:false`), so running the CLI twice is safe. Failures are returned,
 * never thrown (the operator sees `ok:false` + `error` and the CLI exits 1).
 */
export function repairSecurityLedgerHead(
  root: string,
  options: RepairSecurityLedgerHeadOptions = {},
): SecurityLedgerHeadRepairResult {
  const actor = cleanField(options.actor, 60) || "operator";
  const refused = (before: SecurityLedgerCheckpoint, error: string): SecurityLedgerHeadRepairResult => ({
    ok: false,
    repaired: false,
    tornTailRepaired: false,
    reason: null,
    before,
    after: null,
    event: null,
    actor,
    error,
  });
  const dir = prepareLedgerDir(root);
  if (dir === null) {
    return refused(
      verifySecurityLedger(root).checkpoint,
      "cannot prepare the security ledger directory (store root unreadable or state/ is fenced)",
    );
  }
  const lock = acquireLedgerLock(dir);
  if (lock === null) {
    return refused(
      verifySecurityLedger(root).checkpoint,
      "cannot acquire the security ledger append lock (another writer holds it)",
    );
  }
  try {
    // Read the COMPLETE lines before touching a byte: the surviving chain must
    // verify first, so a completed-but-invalid line still refuses the repair
    // untouched (the documented "a broken chain writes nothing" rule) while a
    // torn tail — the only crash artifact this path may truncate — is collected.
    const scan = scanLedgerForRepair(root);
    if (scan.errors.length > 0) {
      return refused(
        scan.checkpoint,
        `security ledger chain is broken, refusing to rebuild the head: ${scan.errors.slice(0, 2).join("; ")}`,
      );
    }
    // The reason that must stay visible as evidence: a consistent checkpoint is
    // simply advanced to the torn-tail evidence (nothing disagreed), a real
    // mismatch keeps its reason and is anchored before the rebuild.
    const reason = scan.checkpoint.ok ? null : (scan.checkpoint.reason ?? "head-missing");
    const nowAt = new Date().toISOString();
    // Never target a month older than the newest ledger file on disk: the same
    // file-order-equals-chain-order rule the append path enforces.
    const newestStamp = latestLedgerStamp(ledgerFiles(root).files);
    const stamp = newestStamp === "" ? fileStamp(nowAt) : maxStamp(newestStamp, fileStamp(nowAt));
    const appends: Array<{ event: SecurityEvent; stamp: string }> = [];
    let seq = scan.last?.seq ?? 0;
    let prevHash = scan.last?.hash ?? SECURITY_LEDGER_GENESIS;
    const next = (ns: string, detail: string): SecurityEvent => {
      seq += 1;
      const event: SecurityEvent = {
        v: SECURITY_LEDGER_VERSION,
        seq,
        at: nowAt,
        action: "security.repaired",
        ns,
        detail,
        prevHash,
        hash: "",
      };
      event.hash = chainHash(event.prevHash, event);
      prevHash = event.hash;
      appends.push({ event, stamp });
      return event;
    };
    // 1) A torn tail is truncated under the SAME append lock as the append path
    //    and anchored in the chain, so verification is clean afterwards and the
    //    dropped bytes stay visible as evidence. A complete line is never a torn
    //    tail and is never truncated (the preflight above refuses that store).
    let tornTailRepaired = false;
    let lastEvent: SecurityEvent | null = null;
    try {
      for (const file of scan.torn) {
        const droppedBytes = repairTornTail(file);
        if (droppedBytes === null) {
          // Gone (or already complete) between the scan and the truncation.
          continue;
        }
        tornTailRepaired = true;
        lastEvent = next(
          file.name,
          `dropped=${String(droppedBytes)}B; torn tail without a trailing newline truncated to the last newline by the explicit head repair`,
        );
      }
    } catch (err) {
      return {
        ok: false,
        repaired: false,
        tornTailRepaired,
        reason,
        before: scan.checkpoint,
        after: null,
        event: null,
        actor,
        error: `cannot truncate the torn security ledger tail: ${String(err)}`,
      };
    }
    // 2) A real head disagreement is anchored before the rebuild so the repair
    //    cannot launder it; a head that merely follows the torn-tail evidence is
    //    rebuilt without a second event (nothing disagreed).
    if (reason !== null) {
      lastEvent = next(SECURITY_HEAD_REL, headRepairDetail(scan.checkpoint, actor));
    }
    if (lastEvent === null) {
      // A consistent head with no torn tail: idempotent no-op, nothing written.
      return { ok: true, repaired: false, tornTailRepaired: false, reason: null, before: scan.checkpoint, after: null, event: null, actor };
    }
    let written = 0;
    try {
      for (const append of appends) {
        appendEventLine(root, append.event, append.stamp);
        written += 1;
      }
    } catch (err) {
      // Only whole event lines are appended (one write per event) and an
      // already-anchored line stays on disk, so "nothing written" would be a lie.
      return {
        ok: false,
        repaired: false,
        tornTailRepaired,
        reason,
        before: scan.checkpoint,
        after: null,
        event: written === 0 ? null : (appends[written - 1]?.event ?? null),
        actor,
        error: `cannot append the security ledger repair evidence: ${String(err)}`,
      };
    }
    try {
      writeHeadCheckpoint(root, {
        version: SECURITY_HEAD_VERSION,
        seq: lastEvent.seq,
        hash: lastEvent.hash,
        // Rebuilt from the ledger files, never from the disagreed checkpoint:
        // the number of events actually on disk after this repair.
        count: scan.count + appends.length,
        updatedAt: nowAt,
      });
    } catch (err) {
      return {
        ok: false,
        repaired: false,
        tornTailRepaired,
        reason,
        before: scan.checkpoint,
        after: null,
        event: lastEvent,
        actor,
        error: `cannot write the rebuilt security head: ${String(err)}`,
      };
    }
    summaryCache.delete(resolve(root));
    // Re-verify instead of trusting the writes: a torn/short write would leave a
    // head that claims evidence the chain does not have.
    const afterVerification = verifySecurityLedger(root);
    const after = afterVerification.checkpoint;
    const afterOk = afterVerification.ok && after.ok;
    return {
      ok: afterOk,
      repaired: afterOk,
      tornTailRepaired,
      reason,
      before: scan.checkpoint,
      after,
      event: lastEvent,
      actor,
      ...(afterOk ? {} : { error: `head rebuilt but the ledger no longer verifies: ${afterVerification.errors[0] ?? after.reason ?? "unknown"}` }),
    };
  } finally {
    releaseLedgerLock(lock);
  }
}

// ------------------------------------------------------------------- readers

/** Ledger events, NEWEST first. Malformed lines are skipped (they are reported
 *  by {@link verifySecurityLedger}); a filter of "restore.*" selects a prefix. */
export function listSecurityEvents(root: string, options: ListSecurityEventsOptions = {}): SecurityEvent[] {
  const { events } = readAllEvents(root);
  const filter = options.action;
  const selected = filter === undefined
    ? events
    : filter.endsWith(".*")
      ? events.filter((event) => event.action.startsWith(filter.slice(0, -1)))
      : events.filter((event) => event.action === filter);
  const limit = Number.isSafeInteger(options.limit) && (options.limit as number) > 0
    ? Math.floor(options.limit as number)
    : 200;
  return selected.slice(Math.max(0, selected.length - limit)).reverse();
}

/** Human-readable reason the ledger may not be fully READ, or null when every
 *  monthly file is readable. Unparseable lines are tamper evidence that readers
 *  may skip and are NOT a read error; an unreadable directory or monthly file is,
 *  because `listSecurityEvents` would otherwise return an empty/partial list
 *  indistinguishable from a never-written ledger (operator CLI guard, R5 P2-2). */
export function securityLedgerReadError(root: string): string | null {
  const read = readAllEvents(root);
  if (!read.unreadable) {
    return null;
  }
  return read.errors[0] ?? "security ledger is unreadable";
}

/** Mutable cursor for one pass over the ledger's events in file order: the
 *  expected next `seq`, the hash the next `prevHash` must link, the running
 *  count/tail, and the first hash seen at the head checkpoint's seq (the
 *  head-behind prefix proof). */
interface ChainWalk {
  expectedSeq: number;
  prevHash: string;
  count: number;
  last: SecurityEvent | null;
  hashAtCheckpointSeq: string | null;
}

function newChainWalk(): ChainWalk {
  return { expectedSeq: 1, prevHash: SECURITY_LEDGER_GENESIS, count: 0, last: null, hashAtCheckpointSeq: null };
}

/** Check hash, prevHash link and contiguous `seq` for the events of ONE file in
 *  file order, advancing the cursor so the chain state carries across monthly
 *  files. Returns every problem instead of stopping at the first. */
function walkChain(fileName: string, events: SecurityEvent[], walk: ChainWalk, checkpointSeq: number): string[] {
  const errors: string[] = [];
  for (const event of events) {
    walk.count += 1;
    if (event.seq !== walk.expectedSeq) {
      errors.push(`${fileName}: seq ${String(event.seq)} does not continue ${String(walk.expectedSeq)}`);
    }
    if (event.prevHash !== walk.prevHash) {
      errors.push(`${fileName}: prevHash of seq ${String(event.seq)} does not link the previous event`);
    }
    if (event.hash !== chainHash(event.prevHash, event)) {
      errors.push(`${fileName}: hash mismatch at seq ${String(event.seq)} (event was modified)`);
    }
    if (event.seq === checkpointSeq && walk.hashAtCheckpointSeq === null) {
      walk.hashAtCheckpointSeq = event.hash;
    }
    walk.expectedSeq = event.seq + 1;
    walk.prevHash = event.hash;
    walk.last = event;
  }
  return errors;
}

/** Recompute the whole chain: per-event hash, prevHash link and contiguous
 *  sequence numbers. Returns every problem instead of stopping at the first, so
 *  an operator sees the full damage.
 *
 *  The chain check alone cannot see a lost TAIL (the surviving lines still
 *  link), so the result also compares the recomputed head/count with
 *  `state/security-head.json` ({@link SecurityLedgerCheckpoint}). `ok` stays
 *  chain-only for compatibility; a head-behind crash window is recoverable and
 *  is reported only in `checkpoint`. */
export function verifySecurityLedger(root: string): SecurityLedgerVerification {
  const listed = ledgerFiles(root);
  const files = listed.files.map((file) => file.name);
  const headCheckpoint = readHeadCheckpoint(root);
  const errors: string[] = [];
  if (listed.error !== undefined) {
    return {
      ok: false,
      count: 0,
      files,
      last: null,
      errors: [listed.error],
      checkpoint: compareHeadCheckpoint(
        headCheckpoint,
        { seq: 0, hash: SECURITY_LEDGER_GENESIS, count: 0 },
        null,
        listed.error,
      ),
    };
  }
  const checkpointSeq = headCheckpoint.head?.seq ?? -1;
  const walk = newChainWalk();
  for (const file of listed.files) {
    const read = readFileEvents(file.path);
    for (const error of read.errors) {
      errors.push(`${file.name}: ${error}`);
    }
    errors.push(...walkChain(file.name, read.events, walk, checkpointSeq));
  }
  const actual: SecurityLedgerHeadClaim = {
    seq: walk.last?.seq ?? 0,
    hash: walk.last?.hash ?? SECURITY_LEDGER_GENESIS,
    count: walk.count,
  };
  return {
    ok: errors.length === 0,
    count: walk.count,
    files,
    last: walk.last,
    errors,
    checkpoint: compareHeadCheckpoint(headCheckpoint, actual, walk.hashAtCheckpointSeq),
  };
}

const summaryCache = new Map<string, { key: string; value: SecurityLedgerSummary }>();

/** Cache identity of a ledger state: the file signatures PLUS the head
 *  checkpoint content, so deleting/rewriting the head invalidates a cached
 *  summary even when the monthly files are unchanged. */
function cacheKeyOf(files: LedgerFile[], headRaw: string | null): string {
  const head = headRaw === null ? "<missing>" : createHash("sha256").update(headRaw).digest("hex");
  return `${files.map((file) => `${file.name}:${String(file.size)}:${String(file.mtimeMs)}`).join("|")}#${head}`;
}

/** Cheap status projection for `api.integrationStatus`: count / last / chainOk,
 *  plus the head-checkpoint result and total bytes. Verification is cached per
 *  (files + head) state so a status read does not re-hash an unchanged ledger;
 *  any append or head update invalidates it. */
export function securityLedgerSummary(root: string): SecurityLedgerSummary {
  const listed = ledgerFiles(root);
  const headRaw = readHeadRaw(root);
  if (listed.error !== undefined) {
    return { count: 0, last: null, chainOk: false, checkpointOk: false, files: 0, bytes: 0, error: listed.error };
  }
  const key = cacheKeyOf(listed.files, headRaw.raw);
  const abs = resolve(root);
  const cached = summaryCache.get(abs);
  if (cached !== undefined && cached.key === key) {
    return cached.value;
  }
  const verification = verifySecurityLedger(root);
  const bytes = listed.files.reduce((total, file) => total + file.size, 0);
  const value: SecurityLedgerSummary = {
    count: verification.count,
    last: verification.last === null
      ? null
      : {
          seq: verification.last.seq,
          at: verification.last.at,
          action: verification.last.action,
          ns: verification.last.ns,
        },
    chainOk: verification.ok,
    checkpointOk: verification.checkpoint.ok,
    files: listed.files.length,
    bytes,
    ...(verification.errors.length > 0 ? { error: verification.errors[0] as string } : {}),
  };
  if (summaryCache.size >= SUMMARY_CACHE_LIMIT) {
    const oldest = summaryCache.keys().next();
    if (!oldest.done) {
      summaryCache.delete(oldest.value);
    }
  }
  summaryCache.set(abs, { key, value });
  return value;
}
