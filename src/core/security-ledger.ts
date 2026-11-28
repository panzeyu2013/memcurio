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
 * - Files are created 0600 inside a 0700 directory, one append per event with
 *   O_APPEND + fsync. A per-ledger lock file serializes read-head/append across
 *   processes (the append is a read-compute-write, so O_APPEND alone is not
 *   enough); a stale lock (crashed writer) is reclaimed after
 *   {@link SECURITY_LEDGER_LOCK_STALE_MS}.
 * - A crash between the write and its trailing newline leaves a torn last line.
 *   Under the append lock such a tail (no trailing "\n") is truncated back to
 *   the last newline before the next event is chained, and the repair itself is
 *   recorded as `security.repaired`. A complete but invalid line is never
 *   rewritten: it may be tampering and stays visible to verification.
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

/** Store-relative directory holding the ledger files (0700). */
export const SECURITY_LEDGER_DIR = "state/security";
export const SECURITY_LEDGER_VERSION = 1;
/** `prevHash` of the very first event in a store's ledger. */
export const SECURITY_LEDGER_GENESIS = "0".repeat(64);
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
const HASH_TAIL_BYTES = 256 * 1024;
const SUMMARY_CACHE_LIMIT = 64;

/** Security actions mirrored into the ledger. Kept as data so docs/tests can
 *  assert the surface without importing every call site. `security.*` stays
 *  reserved for the ledger's own state (torn-tail repair, rotation/tamper
 *  incidents); unknown dotted actions are accepted so a future operator action
 *  needs no module change, but the shape is validated. */
export const SECURITY_EVENT_ACTIONS = [
  "security.repaired",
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

export interface SecurityLedgerSummary {
  /** Total number of events across every ledger file. */
  count: number;
  /** Newest event (without the hash chain fields). */
  last: { seq: number; at: string; action: string; ns: string } | null;
  /** True when the whole chain verifies (hash + link + seq). */
  chainOk: boolean;
  /** Number of monthly ledger files. */
  files: number;
  /** First verification problem, when the ledger could not be verified. */
  error?: string;
}

export interface SecurityLedgerVerification {
  ok: boolean;
  count: number;
  files: string[];
  last: SecurityEvent | null;
  errors: string[];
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

function ledgerFiles(root: string): { files: LedgerFile[]; error?: string } {
  const dir = ledgerDir(root);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { files: [] };
    }
    return { files: [], error: `security ledger directory is unreadable: ${String(err)}` };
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

function readFileEvents(path: string): { events: SecurityEvent[]; errors: string[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return { events: [], errors: [`cannot read security ledger file: ${String(err)}`] };
  }
  const events: SecurityEvent[] = [];
  const errors: string[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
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

/** Read every event of the store's ledger, oldest first. */
function readAllEvents(root: string): { events: SecurityEvent[]; errors: string[] } {
  const listed = ledgerFiles(root);
  if (listed.error !== undefined) {
    return { events: [], errors: [listed.error] };
  }
  const events: SecurityEvent[] = [];
  const errors: string[] = [];
  for (const file of listed.files) {
    const read = readFileEvents(file.path);
    events.push(...read.events);
    errors.push(...read.errors.map((error) => `${file.name}: ${error}`));
  }
  return { events, errors };
}

/** Last event of the ledger (newest file, newest line), used as the chain head.
 *  Reads only files that exist; a corrupt tail is skipped backwards. */
function readHeadEvent(root: string): SecurityEvent | null {
  const listed = ledgerFiles(root);
  if (listed.error !== undefined) {
    return null;
  }
  for (let index = listed.files.length - 1; index >= 0; index -= 1) {
    const file = listed.files[index];
    if (file === undefined || file.size === 0) {
      continue;
    }
    const event = readHeadOfFile(file);
    if (event !== null) {
      return event;
    }
  }
  return null;
}

function readHeadOfFile(file: LedgerFile): SecurityEvent | null {
  const scanTail = (bytes: number): SecurityEvent | null => {
    const start = Math.max(0, file.size - bytes);
    let buffer: Buffer;
    try {
      const fd = openSync(file.path, "r");
      try {
        buffer = Buffer.allocUnsafe(file.size - start);
        let offset = 0;
        while (offset < buffer.length) {
          const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
          if (read === 0) {
            break;
          }
          offset += read;
        }
        buffer = buffer.subarray(0, offset);
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
    const lines = buffer.toString("utf8").split("\n");
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
      const line = lines[lineIndex];
      if (line === undefined || !line.trim()) {
        continue;
      }
      const event = parseEventLine(line);
      if (event !== null) {
        return event;
      }
    }
    return null;
  };
  const tail = scanTail(Math.min(file.size, HASH_TAIL_BYTES));
  if (tail !== null) {
    return tail;
  }
  // A torn/corrupt tail larger than the scan window: read the whole file so the
  // chain head is still the last *valid* event (the corruption itself is
  // reported by verifySecurityLedger, not silently chained into a new event).
  return scanTail(file.size);
}

/**
 * Truncate a torn last line (one that does not end in "\n") and return how many
 * bytes were dropped; `null` means the file already ends with a newline.
 * Only a non-newline-terminated tail is touched: a complete but invalid line
 * may be evidence of tampering and is left visible to verification. Called
 * under the append lock, before the chain head is read for the new event.
 */
function repairTornTail(file: LedgerFile): number | null {
  if (file.size === 0) {
    return null;
  }
  // Check the tail read-only first: an intact file is never opened for writing,
  // so a read-only older ledger file does not block appends to a newer one.
  let torn = false;
  const readFd = openSync(file.path, "r");
  try {
    const last = Buffer.allocUnsafe(1);
    torn = readSync(readFd, last, 0, 1, file.size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(readFd);
  }
  if (!torn) {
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

/**
 * Append ONE security event to the store's ledger.
 *
 * Fail-soft by contract: returns the persisted event, or `undefined` when the
 * ledger could not be written (read-only store, lock contention, symlinked
 * state tree). Never throws, never partially appends.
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
    const head = readHeadEvent(root);
    const nowAt = new Date().toISOString();
    const appends: Array<{ event: SecurityEvent; stamp: string }> = [];
    let seq = head?.seq ?? 0;
    let prevHash = head?.hash ?? SECURITY_LEDGER_GENESIS;
    let lastStamp = head === null ? "" : fileStamp(head.at);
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
      // older than the head's month, so lexicographic file order stays chain
      // order and verification never sees seq out of order across files. The
      // event's own `at` keeps the real timestamp.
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
    const event = next({ at, action, ns, detail });
    for (const append of appends) {
      const rel = `${SECURITY_LEDGER_DIR}/ledger-${append.stamp}.jsonl`;
      const path = assertStatePath(root, rel);
      const fd = openSync(path, "a", 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeSync(fd, `${JSON.stringify(append.event)}\n`);
        // The ledger is evidence: flush the append before the caller continues.
        // Missing one fsync on crash would break the chain at the last line.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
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

/** Recompute the whole chain: per-event hash, prevHash link and contiguous
 *  sequence numbers. Returns every problem instead of stopping at the first, so
 *  an operator sees the full damage. */
export function verifySecurityLedger(root: string): SecurityLedgerVerification {
  const listed = ledgerFiles(root);
  const files = listed.files.map((file) => file.name);
  const errors: string[] = [];
  if (listed.error !== undefined) {
    return { ok: false, count: 0, files, last: null, errors: [listed.error] };
  }
  let expectedSeq = 1;
  let prevHash = SECURITY_LEDGER_GENESIS;
  let count = 0;
  let last: SecurityEvent | null = null;
  for (const file of listed.files) {
    const read = readFileEvents(file.path);
    for (const error of read.errors) {
      errors.push(`${file.name}: ${error}`);
    }
    for (const event of read.events) {
      count += 1;
      if (event.seq !== expectedSeq) {
        errors.push(`${file.name}: seq ${String(event.seq)} does not continue ${String(expectedSeq)}`);
      }
      if (event.prevHash !== prevHash) {
        errors.push(`${file.name}: prevHash of seq ${String(event.seq)} does not link the previous event`);
      }
      if (event.hash !== chainHash(event.prevHash, event)) {
        errors.push(`${file.name}: hash mismatch at seq ${String(event.seq)} (event was modified)`);
      }
      expectedSeq = event.seq + 1;
      prevHash = event.hash;
      last = event;
    }
  }
  return { ok: errors.length === 0, count, files, last, errors };
}

const summaryCache = new Map<string, { key: string; value: SecurityLedgerSummary }>();

function cacheKeyOf(files: LedgerFile[]): string {
  return files.map((file) => `${file.name}:${String(file.size)}:${String(file.mtimeMs)}`).join("|");
}

/** Cheap status projection for `api.integrationStatus`: count / last / chainOk.
 *  Verification is cached per (file name, size, mtime) state so a status read
 *  does not re-hash an unchanged ledger; any append invalidates it. */
export function securityLedgerSummary(root: string): SecurityLedgerSummary {
  const listed = ledgerFiles(root);
  if (listed.error !== undefined) {
    return { count: 0, last: null, chainOk: false, files: 0, error: listed.error };
  }
  const key = cacheKeyOf(listed.files);
  const abs = resolve(root);
  const cached = summaryCache.get(abs);
  if (cached !== undefined && cached.key === key) {
    return cached.value;
  }
  const verification = verifySecurityLedger(root);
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
    files: listed.files.length,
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
