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
import { chmodSync, closeSync, fchmodSync, fsyncSync, ftruncateSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeSync, } from "node:fs";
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
];
// ------------------------------------------------------------------ helpers
function ledgerDir(root) {
    return join(resolve(root), "state", "security");
}
/** Sanitized class of a filesystem fault. A ledger read error is copied into
 *  the model-facing status JSON (`api.integrationStatus.securityLedger.error`),
 *  so a raw fs message — which embeds the store's absolute path — must never
 *  ride it: keep the error class only (C7 P2-7, same rule as the read faces'
 *  degraded reasons). */
function fsFailureCategory(error) {
    const candidate = error;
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
function ledgerFiles(root) {
    const dir = ledgerDir(root);
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch (err) {
        if (err.code === "ENOENT") {
            return { files: [] };
        }
        return { files: [], error: `security ledger directory is unreadable: ${fsFailureCategory(err)}` };
    }
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || !SECURITY_LEDGER_FILE_RE.test(entry.name)) {
            continue;
        }
        const path = join(dir, entry.name);
        try {
            const stat = statSync(path);
            files.push({ name: entry.name, path, size: stat.size, mtimeMs: stat.mtimeMs });
        }
        catch {
            // Vanished between readdir and stat: not part of the ledger anymore.
        }
    }
    // Lexicographic order equals chronological order for yyyy-mm names.
    return { files: files.sort((a, b) => a.name.localeCompare(b.name)) };
}
/** One-line JSON fields are flattened: a newline must never split an event
 *  across two lines (the ledger is line-oriented evidence). Codepoint-based so
 *  the control range is expressed without a control-character regex. */
function stripLineControls(value) {
    let safe = "";
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0;
        safe += code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029 ? " " : char;
    }
    return safe;
}
function cleanField(value, max) {
    if (value === undefined) {
        return "";
    }
    return stripLineControls(redactSecrets(value).text).trim().slice(0, max);
}
const ACTION_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HASH_RE = /^[0-9a-f]{64}$/;
function cleanAction(action) {
    if (typeof action !== "string") {
        return undefined;
    }
    const safe = cleanField(action, SECURITY_LEDGER_MAX_ACTION_CHARS);
    return ACTION_RE.test(safe) ? safe : undefined;
}
/** Normalize an ISO event time to the exact shape hashed/verified (millisecond
 *  ISO). Falls back to "now" so a caller mistake cannot lose the event. */
function normalizeAt(at) {
    if (typeof at === "string" && AT_RE.test(at)) {
        const parsed = new Date(at);
        if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === at) {
            return at;
        }
    }
    return new Date().toISOString();
}
function fileStamp(at) {
    return at.slice(0, 7); // "yyyy-mm"
}
/** "yyyy-mm" of the LATER month: the ledger file an append must land in. */
function maxStamp(left, right) {
    return left >= right ? left : right;
}
/** "yyyy-mm" encoded in a `ledger-<yyyy-mm>.jsonl` file name. */
function fileStampOfName(name) {
    return name.slice("ledger-".length, "ledger-".length + 7);
}
/** Month of the NEWEST ledger file on disk ("" when the ledger is empty).
 *  An append never targets a month older than this: a backfilled or
 *  clock-skewed event can live in a later file than its own `at`, so only the
 *  newest file name guarantees that lexicographic file order equals chain
 *  order (review P1-2). */
function latestLedgerStamp(files) {
    const newest = files[files.length - 1];
    return newest === undefined ? "" : fileStampOfName(newest.name);
}
/** Chain hash: every field of the event plus the previous hash, joined by a
 *  byte the JSON/sanitizer can never leave inside a field. */
function chainHash(prevHash, event) {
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
function parseEventLine(line) {
    let value;
    try {
        value = JSON.parse(line);
    }
    catch {
        return null;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value;
    if (record.v !== SECURITY_LEDGER_VERSION
        || !Number.isSafeInteger(record.seq)
        || record.seq < 1
        || typeof record.at !== "string"
        || typeof record.action !== "string"
        || typeof record.ns !== "string"
        || typeof record.detail !== "string"
        || typeof record.prevHash !== "string"
        || typeof record.hash !== "string"
        || !HASH_RE.test(record.prevHash)
        || !HASH_RE.test(record.hash)) {
        return null;
    }
    return {
        v: 1,
        seq: record.seq,
        at: record.at,
        action: record.action,
        ns: record.ns,
        detail: record.detail,
        prevHash: record.prevHash,
        hash: record.hash,
    };
}
function readFileEvents(path) {
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch (err) {
        return { events: [], errors: [`cannot read security ledger file: ${fsFailureCategory(err)}`], unreadable: true };
    }
    const events = [];
    const errors = [];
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
    return { events, errors, unreadable: false };
}
/** Read every event of the store's ledger, oldest first. `unreadable` marks
 *  files that could not be read at all (as opposed to lines that are merely
 *  unparseable tamper evidence), so a writer can refuse to fork the chain. */
function readAllEvents(root) {
    const listed = ledgerFiles(root);
    if (listed.error !== undefined) {
        return { events: [], errors: [listed.error], unreadable: true };
    }
    const events = [];
    const errors = [];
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
function readHeadRaw(root) {
    let path;
    try {
        path = assertStatePath(root, SECURITY_HEAD_REL);
    }
    catch (err) {
        // A store root that does not exist has no checkpoint, exactly like its
        // ledger directory: report it absent (empty store) rather than invalid.
        try {
            statSync(resolve(root));
        }
        catch {
            return { raw: null, present: false };
        }
        // Otherwise the head file itself (or its state/ parent) is a symlink or
        // escapes the store: it exists as an unsafe component, so report it.
        return { raw: null, present: true, error: `security head checkpoint is not a safe state path: ${String(err)}` };
    }
    try {
        return { raw: readFileSync(path, "utf8"), present: true };
    }
    catch (err) {
        if (err.code === "ENOENT") {
            return { raw: null, present: false };
        }
        return { raw: null, present: true, error: `security head checkpoint is unreadable: ${String(err)}` };
    }
}
/** Parse the head checkpoint; `head` is null when it is absent or invalid.
 *  `present` still reports an on-disk file that failed validation, so a
 *  deleted head is distinguishable from a corrupted one. */
function readHeadCheckpoint(root) {
    const raw = readHeadRaw(root);
    if (raw.raw === null) {
        return raw.error === undefined
            ? { head: null, present: raw.present }
            : { head: null, present: raw.present, error: raw.error };
    }
    let value;
    try {
        value = JSON.parse(raw.raw);
    }
    catch {
        return { head: null, present: true, error: "security head checkpoint is not valid JSON" };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { head: null, present: true, error: "security head checkpoint is not a JSON object" };
    }
    const record = value;
    if (record.version !== SECURITY_HEAD_VERSION
        || !Number.isSafeInteger(record.seq)
        || record.seq < 0
        || !Number.isSafeInteger(record.count)
        || record.count < 0
        || typeof record.hash !== "string"
        || !HASH_RE.test(record.hash)
        || typeof record.updatedAt !== "string"
        || !AT_RE.test(record.updatedAt)) {
        return { head: null, present: true, error: "security head checkpoint has an invalid shape" };
    }
    return {
        head: {
            version: 1,
            seq: record.seq,
            hash: record.hash,
            count: record.count,
            updatedAt: record.updatedAt,
        },
        present: true,
    };
}
/** Newest head checkpoint, or null when the store has none (never appended, or
 *  the file is missing/invalid). Exported for the operator face
 *  (`api.securityLedgerHead` / `memcurio-restore security verify`). */
export function securityLedgerHead(root) {
    return readHeadCheckpoint(root).head;
}
/** Atomically replace the head checkpoint (0600). Called under the append lock
 *  AFTER the ledger lines are fsynced, so a crash in between leaves a
 *  recoverable head-behind, never a checkpoint that claims an unwritten tail. */
function writeHeadCheckpoint(root, checkpoint) {
    const path = assertStatePath(root, SECURITY_HEAD_REL);
    atomicWrite(path, `${JSON.stringify(checkpoint)}\n`);
    try {
        chmodSync(path, 0o600);
    }
    catch {
        // atomicWrite already created it 0600; filesystems without chmod keep that.
    }
}
function headClaimOf(head) {
    return { seq: head.seq, hash: head.hash, count: head.count };
}
/** Compare the head checkpoint with the recomputed chain tail. `hashAtSeq` is
 *  the chain hash of the event whose seq equals the checkpoint's, which proves
 *  a head-behind checkpoint is still a prefix of the current chain. */
function compareHeadCheckpoint(read, actual, hashAtSeq, ledgerError) {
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
function headMismatchDetail(comparison) {
    const claim = (value) => value === null ? "absent" : `seq=${String(value.seq)} count=${String(value.count)} hash=${value.hash}`;
    const reason = comparison.reason ?? "unknown";
    const error = comparison.error === undefined ? "" : `; error=${comparison.error}`;
    return `reason=${reason}; expected=${claim(comparison.expected)}; actual=${claim(comparison.actual)}${error}; head re-baselined from the ledger files`;
}
/** One-line evidence detail for an explicit head repair: the checkpoint reason
 *  plus the previous/expected/actual seq+count+hash, so an operator's repair
 *  cannot silently erase WHAT disagreed (a deleted month file, a trimmed or
 *  rewritten tail, a tampered count). The empty-ledger baseline is the zero
 *  head (prev=seq=0 hash=genesis). */
function headRepairDetail(comparison, actor) {
    const claim = (value) => value === null ? "absent" : `seq=${String(value.seq)} count=${String(value.count)} hash=${value.hash}`;
    const reason = comparison.reason ?? "unknown";
    // A head-invalid repair replaces the corrupt file, so keep its parse/fence
    // error as evidence too (a head-missing repair has none).
    const error = comparison.error === undefined ? "" : `; error=${comparison.error}`;
    return `reason=${reason}; prev=${claim(comparison.actual)}; expected=${claim(comparison.expected)}; actual=${claim(comparison.actual)}${error}; head re-baselined from the ledger files; actor=${actor}`
        .slice(0, SECURITY_LEDGER_MAX_DETAIL_CHARS);
}
/**
 * Truncate a torn last line (one that does not end in "\n") and return how many
 * bytes were dropped; `null` means the file already ends with a newline.
 * Only a non-newline-terminated tail is touched: a complete but invalid line
 * may be evidence of tampering and is left visible to verification. Called
 * under the append lock, before the chain head is read for the new event.
 */
function repairTornTail(file) {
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
    }
    finally {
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
    }
    finally {
        closeSync(fd);
    }
}
// --------------------------------------------------------------------- lock
function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
            // last-resort busy wait when Atomics.wait is unavailable
        }
    }
}
/** Serialize read-head + append across processes. Returns the lock path or
 *  null when the lock cannot be taken (the event is then dropped, never
 *  appended out of chain order). */
function acquireLedgerLock(dir) {
    const lock = join(dir, LOCK_NAME);
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
        try {
            const fd = openSync(lock, "wx", 0o600);
            try {
                writeSync(fd, String(process.pid));
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            return lock;
        }
        catch (err) {
            if (err.code !== "EEXIST") {
                return null;
            }
        }
        try {
            if (Date.now() - lstatSync(lock).mtimeMs > SECURITY_LEDGER_LOCK_STALE_MS) {
                unlinkSync(lock);
                continue;
            }
        }
        catch {
            // Lock vanished between open and lstat: retry immediately.
            continue;
        }
        if (Date.now() >= deadline) {
            return null;
        }
        sleepSync(LOCK_RETRY_MS);
    }
}
function releaseLedgerLock(lock) {
    if (lock === null) {
        return;
    }
    try {
        unlinkSync(lock);
    }
    catch {
        // Already gone (stale reclaim) — nothing to release.
    }
}
// ------------------------------------------------------------------- writer
function prepareLedgerDir(root) {
    try {
        const dir = ensureStateDir(root, SECURITY_LEDGER_DIR);
        try {
            chmodSync(dir, 0o700);
        }
        catch {
            // A filesystem without chmod (or not the owner) keeps its mode; the
            // state/ fence already proved the path stays inside the store.
        }
        return dir;
    }
    catch {
        return null;
    }
}
/** Append ONE already-chained event line to its monthly file (O_APPEND + fsync,
 *  0600). The caller must hold the append lock and have proven the chain head;
 *  the fsync makes the evidence durable before the head checkpoint claims it. */
function appendEventLine(root, event, stamp) {
    const rel = `${SECURITY_LEDGER_DIR}/ledger-${stamp}.jsonl`;
    const path = assertStatePath(root, rel);
    const fd = openSync(path, "a", 0o600);
    try {
        fchmodSync(fd, 0o600);
        writeSync(fd, `${JSON.stringify(event)}\n`);
        // The ledger is evidence: flush the append before the caller continues.
        // Missing one fsync on crash would break the chain at the last line.
        fsyncSync(fd);
    }
    finally {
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
export function recordSecurityEvent(root, input) {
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
        const repairs = [];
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
        const actualClaim = {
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
        const appends = [];
        let seq = actualClaim.seq;
        let prevHash = actualClaim.hash;
        // Never append to a month older than the newest ledger FILE on disk (not
        // just the month of the chain head's own `at`): a backfilled or
        // clock-skewed event can live in a later file than its timestamp, and only
        // the newest file name keeps lexicographic file order equal to chain order
        // (review P1-2).
        let lastStamp = maxStamp(head === null ? "" : fileStamp(head.at), latestLedgerStamp(listed.files));
        const next = (fields) => {
            seq += 1;
            const event = {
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
            }
            catch {
                // The ledger line is the evidence; a stale/missing head is reported by
                // verifySecurityLedger (head-behind / head-invalid) and re-baselined by
                // the next append.
            }
        }
        summaryCache.delete(resolve(root));
        return event;
    }
    catch {
        return undefined;
    }
    finally {
        releaseLedgerLock(lock);
    }
}
/**
 * Explicitly rebuild `state/security-head.json` from the ledger files — the
 * operator recovery path for the head states `security verify` reports but never
 * fixes on its own (`head-missing`, `head-invalid`, `count|hash|seq-mismatch`;
 * an explicit repair also re-baselines a recoverable `head-behind` window).
 *
 * Runs under the SAME append lock as `recordSecurityEvent`, so a rebuild cannot
 * interleave with (or be clobbered by) a concurrent append. The chain is
 * verified first and a BROKEN chain is refused without writing anything: the
 * evidence may be tampered, and rebuilding the head of a broken ledger would
 * launder that damage into a healthy checkpoint.
 *
 * On success the rebuild is anchored in the chain itself: a `security.repaired`
 * event (`ns=state/security-head.json`, detail = reason + previous/expected/
 * actual seq+count+hash) is appended and the new head points at that event, so
 * `verifySecurityLedger` is fully healthy again AND the mismatch stays visible.
 * An empty ledger is re-baselined from the zero head (seq 0 / genesis), exactly
 * like the state before the first append.
 *
 * Idempotent: a consistent head is a no-op (`ok:true`, `repaired:false`), so
 * running the CLI twice is safe. Failures are returned, never thrown (the
 * operator sees `ok:false` + `error` and the CLI exits 1).
 */
export function repairSecurityLedgerHead(root, options = {}) {
    const actor = cleanField(options.actor, 60) || "operator";
    const refused = (before, error) => ({
        ok: false,
        repaired: false,
        reason: null,
        before,
        after: null,
        event: null,
        actor,
        error,
    });
    const dir = prepareLedgerDir(root);
    if (dir === null) {
        return refused(verifySecurityLedger(root).checkpoint, "cannot prepare the security ledger directory (store root unreadable or state/ is fenced)");
    }
    const lock = acquireLedgerLock(dir);
    if (lock === null) {
        return refused(verifySecurityLedger(root).checkpoint, "cannot acquire the security ledger append lock (another writer holds it)");
    }
    try {
        const verification = verifySecurityLedger(root);
        if (!verification.ok) {
            return refused(verification.checkpoint, `security ledger chain is broken, refusing to rebuild the head: ${verification.errors.slice(0, 2).join("; ")}`);
        }
        if (verification.checkpoint.ok) {
            return { ok: true, repaired: false, reason: null, before: verification.checkpoint, after: null, event: null, actor };
        }
        const actual = verification.checkpoint.actual;
        const reason = verification.checkpoint.reason ?? "head-missing";
        if (actual === null) {
            return refused(verification.checkpoint, "security ledger chain head could not be computed");
        }
        const nowAt = new Date().toISOString();
        const event = {
            v: SECURITY_LEDGER_VERSION,
            seq: actual.seq + 1,
            at: nowAt,
            action: "security.repaired",
            ns: SECURITY_HEAD_REL,
            detail: headRepairDetail(verification.checkpoint, actor),
            prevHash: actual.hash,
            hash: "",
        };
        event.hash = chainHash(event.prevHash, event);
        // Never target a month older than the newest ledger file on disk: the same
        // file-order-equals-chain-order rule the append path enforces.
        const newestStamp = latestLedgerStamp(ledgerFiles(root).files);
        const stamp = newestStamp === "" ? fileStamp(nowAt) : maxStamp(newestStamp, fileStamp(nowAt));
        let appended = false;
        try {
            appendEventLine(root, event, stamp);
            appended = true;
            writeHeadCheckpoint(root, {
                version: SECURITY_HEAD_VERSION,
                seq: event.seq,
                hash: event.hash,
                // Rebuilt from the ledger files, never from the disagreed checkpoint:
                // the number of events actually on disk after this append.
                count: actual.count + 1,
                updatedAt: nowAt,
            });
        }
        catch (err) {
            return {
                ok: false,
                repaired: false,
                reason,
                before: verification.checkpoint,
                after: null,
                event: appended ? event : null,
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
            reason,
            before: verification.checkpoint,
            after,
            event,
            actor,
            ...(afterOk ? {} : { error: `head rebuilt but the ledger no longer verifies: ${afterVerification.errors[0] ?? after.reason ?? "unknown"}` }),
        };
    }
    finally {
        releaseLedgerLock(lock);
    }
}
// ------------------------------------------------------------------- readers
/** Ledger events, NEWEST first. Malformed lines are skipped (they are reported
 *  by {@link verifySecurityLedger}); a filter of "restore.*" selects a prefix. */
export function listSecurityEvents(root, options = {}) {
    const { events } = readAllEvents(root);
    const filter = options.action;
    const selected = filter === undefined
        ? events
        : filter.endsWith(".*")
            ? events.filter((event) => event.action.startsWith(filter.slice(0, -1)))
            : events.filter((event) => event.action === filter);
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : 200;
    return selected.slice(Math.max(0, selected.length - limit)).reverse();
}
/** Human-readable reason the ledger may not be fully READ, or null when every
 *  monthly file is readable. Unparseable lines are tamper evidence that readers
 *  may skip and are NOT a read error; an unreadable directory or monthly file is,
 *  because `listSecurityEvents` would otherwise return an empty/partial list
 *  indistinguishable from a never-written ledger (operator CLI guard, R5 P2-2). */
export function securityLedgerReadError(root) {
    const read = readAllEvents(root);
    if (!read.unreadable) {
        return null;
    }
    return read.errors[0] ?? "security ledger is unreadable";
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
export function verifySecurityLedger(root) {
    const listed = ledgerFiles(root);
    const files = listed.files.map((file) => file.name);
    const headCheckpoint = readHeadCheckpoint(root);
    const errors = [];
    if (listed.error !== undefined) {
        return {
            ok: false,
            count: 0,
            files,
            last: null,
            errors: [listed.error],
            checkpoint: compareHeadCheckpoint(headCheckpoint, { seq: 0, hash: SECURITY_LEDGER_GENESIS, count: 0 }, null, listed.error),
        };
    }
    const checkpointSeq = headCheckpoint.head?.seq ?? -1;
    let hashAtCheckpointSeq = null;
    let expectedSeq = 1;
    let prevHash = SECURITY_LEDGER_GENESIS;
    let count = 0;
    let last = null;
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
            if (event.seq === checkpointSeq && hashAtCheckpointSeq === null) {
                hashAtCheckpointSeq = event.hash;
            }
            expectedSeq = event.seq + 1;
            prevHash = event.hash;
            last = event;
        }
    }
    const actual = {
        seq: last?.seq ?? 0,
        hash: last?.hash ?? SECURITY_LEDGER_GENESIS,
        count,
    };
    return {
        ok: errors.length === 0,
        count,
        files,
        last,
        errors,
        checkpoint: compareHeadCheckpoint(headCheckpoint, actual, hashAtCheckpointSeq),
    };
}
const summaryCache = new Map();
/** Cache identity of a ledger state: the file signatures PLUS the head
 *  checkpoint content, so deleting/rewriting the head invalidates a cached
 *  summary even when the monthly files are unchanged. */
function cacheKeyOf(files, headRaw) {
    const head = headRaw === null ? "<missing>" : createHash("sha256").update(headRaw).digest("hex");
    return `${files.map((file) => `${file.name}:${String(file.size)}:${String(file.mtimeMs)}`).join("|")}#${head}`;
}
/** Cheap status projection for `api.integrationStatus`: count / last / chainOk,
 *  plus the head-checkpoint result and total bytes. Verification is cached per
 *  (files + head) state so a status read does not re-hash an unchanged ledger;
 *  any append or head update invalidates it. */
export function securityLedgerSummary(root) {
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
    const value = {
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
        ...(verification.errors.length > 0 ? { error: verification.errors[0] } : {}),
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
