/**
 * Security ledger (round-3 review G4 / P2-2): append-only, hash-chained JSONL
 * evidence for the security decisions that must survive the bounded audit
 * window. These tests cover the chain itself (link/hash/seq), tamper detection,
 * monthly files, 0700/0600 permissions, the fail-soft write contract, and the
 * headline property: a 20k audit prune cannot erase a security event.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as api from "../src/api.js";
import { Index } from "../src/core/db.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { purgeRollout } from "../src/core/purge.js";
import { writeWorkspaceText } from "../src/core/workspace.js";
import {
  listSecurityEvents,
  recordSecurityEvent,
  SECURITY_EVENT_ACTIONS,
  SECURITY_HEAD_REL,
  SECURITY_HEAD_VERSION,
  SECURITY_LEDGER_DIR,
  SECURITY_LEDGER_GENESIS,
  repairSecurityLedgerHead,
  securityLedgerHead,
  securityLedgerReadError,
  securityLedgerSummary,
  verifySecurityLedger,
} from "../src/core/security-ledger.js";
import type { SecurityEvent } from "../src/core/security-ledger.js";

/** Source module the concurrency test's child processes import directly. */
const LEDGER_SRC = join(import.meta.dir, "..", "src", "core", "security-ledger.ts");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "memcurio-security-ledger-"));
  ensureLayout(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function ledgerDir(): string {
  return join(root, SECURITY_LEDGER_DIR);
}

function ledgerFiles(): string[] {
  try {
    return readdirSync(ledgerDir()).filter((name) => name.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
}

function ledgerFile(name?: string): string {
  const files = ledgerFiles();
  const picked = name ?? files[files.length - 1] ?? "";
  return join(ledgerDir(), picked);
}

function readEvents(): SecurityEvent[] {
  const files = ledgerFiles();
  const events: SecurityEvent[] = [];
  for (const file of files) {
    for (const line of readFileSync(join(ledgerDir(), file), "utf8").split("\n")) {
      if (line.trim()) {
        events.push(JSON.parse(line) as SecurityEvent);
      }
    }
  }
  return events;
}

/** Chain hash exactly as the module computes it: an attacker who rewrites the
 *  tail can recompute it, so only the head checkpoint sees the rewrite. */
function chainHashFor(event: SecurityEvent): string {
  return createHash("sha256")
    .update(
      [event.prevHash, String(event.v), String(event.seq), event.at, event.action, event.ns, event.detail].join("\n"),
      "utf8",
    )
    .digest("hex");
}

describe("security ledger chain", () => {
  test("appends one JSONL event per record with a linked hash chain", () => {
    const first = recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "actor=ops; bytes=12" });
    const second = recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "exports=1; jobs=0" });
    const third = recordSecurityEvent(root, { action: "write.approval", ns: "forget", detail: "reject:forget; session=s1" });
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeDefined();

    // One monthly file, 0600 inside a 0700 directory.
    const files = ledgerFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-\d{4}-\d{2}\.jsonl$/);
    expect(statSync(ledgerDir()).mode & 0o777).toBe(0o700);
    const file = ledgerFile();
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const events = readEvents();
    expect(events).toHaveLength(3);
    expect(events[0]?.seq).toBe(1);
    expect(events[0]?.v).toBe(1);
    expect(events[0]?.prevHash).toBe(SECURITY_LEDGER_GENESIS);
    expect(events[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Each event links to the previous hash; every hash is 64 hex chars.
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]?.seq).toBe(i + 1);
      expect(events[i]?.prevHash).toBe(events[i - 1]?.hash ?? "");
    }
    for (const event of events) {
      expect(event.hash).toMatch(/^[0-9a-f]{64}$/);
    }

    const verification = verifySecurityLedger(root);
    expect(verification).toMatchObject({ ok: true, count: 3, files: files });
    expect(verification.last?.seq).toBe(3);
  });

  test("append-only: earlier lines never change when a later event is added", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    const file = ledgerFile();
    const before = readFileSync(file, "utf8");
    recordSecurityEvent(root, { action: "restore.applied", ns: "memory_summary.md", detail: "two" });
    const after = readFileSync(file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.split("\n").filter(Boolean)).toHaveLength(2);
  });

  test("rejects an invalid action and flattens multi-line detail into one line", () => {
    expect(recordSecurityEvent(root, { action: "Not A Valid Action" })).toBeUndefined();
    expect(ledgerFiles()).toHaveLength(0);
    const event = recordSecurityEvent(root, {
      action: "restore.refused",
      ns: "MEMORY.md",
      detail: "code=injection-blocked\nactor=ops\u0007second line",
    });
    expect(event).toBeDefined();
    expect(event?.detail).not.toContain("\n");
    expect(event?.detail).not.toContain("\u0007");
    expect(readFileSync(ledgerFile(), "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  });

  test("listSecurityEvents is newest-first, filters by action/prefix and honours limit", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "a" });
    recordSecurityEvent(root, { action: "restore.refused", ns: "MEMORY.md", detail: "b" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "c" });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "d" });

    expect(listSecurityEvents(root).map((event) => event.action)).toEqual([
      "notes.revoked",
      "purge.hard",
      "restore.refused",
      "restore.applied",
    ]);
    expect(listSecurityEvents(root, { action: "purge.hard" }).map((event) => event.detail)).toEqual(["c"]);
    expect(listSecurityEvents(root, { action: "restore.*" }).map((event) => event.action)).toEqual([
      "restore.refused",
      "restore.applied",
    ]);
    expect(listSecurityEvents(root, { limit: 2 }).map((event) => event.action)).toEqual([
      "notes.revoked",
      "purge.hard",
    ]);
    expect(listSecurityEvents(root, { action: "does.not.exist" })).toEqual([]);
  });

  test("verify detects a modified event (hash mismatch) and reports every problem", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "original detail" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "counts" });
    const file = ledgerFile();
    writeFileSync(file, readFileSync(file, "utf8").replace("original detail", "rewritten detail"));

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    // Both the edited event and the next link see the damage.
    expect(verification.errors.some((error) => error.includes("hash mismatch"))).toBe(true);
    const summary = securityLedgerSummary(root);
    expect(summary.chainOk).toBe(false);
    expect(summary.error).toContain("hash mismatch");
  });

  test("verify detects a deleted event (sequence gap / broken link)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "two" });
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "three" });
    const file = ledgerFile();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    // Drop the middle event: the last event's seq and prevHash no longer fit.
    writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    expect(verification.count).toBe(2);
    expect(verification.errors.some((error) => error.includes("does not continue"))).toBe(true);
    expect(verification.errors.some((error) => error.includes("prevHash"))).toBe(true);
  });

  test("a corrupt tail line is reported and skipped, valid events stay listed", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "valid" });
    const file = ledgerFile();
    writeFileSync(file, readFileSync(file, "utf8") + "not-json-at-all\n");
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    expect(verification.errors.some((error) => error.includes("unparseable"))).toBe(true);
    // The corruption is contained: the one valid event is still readable.
    expect(listSecurityEvents(root).map((event) => event.detail)).toEqual(["valid"]);
  });

  test("a torn tail without a trailing newline is truncated and repaired before the next append", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "before crash" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "second" });
    const file = ledgerFile();
    // Simulated crash between write() and the trailing newline: half a JSON line.
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);
    const before = verifySecurityLedger(root);
    expect(before.ok).toBe(false);
    expect(before.count).toBe(2);
    expect(before.errors.some((error) => error.includes("unparseable"))).toBe(true);

    // The next append repairs the tail instead of chaining behind it: before the
    // fix the new event merged into the torn line, its seq was reused and verify
    // stayed false forever.
    const afterCrash = recordSecurityEvent(root, { action: "restore.refused", ns: "MEMORY.md", detail: "after crash" });
    expect(afterCrash).toBeDefined();
    expect(afterCrash?.seq).toBe(4);
    const events = readEvents();
    for (let index = 1; index < events.length; index += 1) {
      expect(events[index]?.prevHash).toBe(events[index - 1]?.hash ?? "");
    }
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events.map((event) => event.action)).toEqual(["restore.applied", "purge.hard", "security.repaired", "restore.refused"]);
    expect(SECURITY_EVENT_ACTIONS).toContain("security.repaired");
    expect(events[2]?.ns).toBe(ledgerFiles()[0] ?? "");
    expect(events[2]?.detail).toContain("torn tail");
    expect(events[2]?.detail).toContain("dropped=");
    expect(events[3]?.detail).toBe("after crash");
    // Nothing of the torn line survives and the repaired file still ends cleanly.
    const stored = readFileSync(file, "utf8");
    expect(stored).not.toContain(torn);
    expect(stored.endsWith("\n")).toBe(true);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4 });
    expect(securityLedgerSummary(root)).toMatchObject({
      count: 4,
      chainOk: true,
      last: { seq: 4, action: "restore.refused", ns: "MEMORY.md" },
    });
    // The post-crash event is visible: no event was swallowed into the bad line.
    expect(listSecurityEvents(root, { action: "restore.refused" }).map((event) => event.detail)).toEqual(["after crash"]);
  });

  test("a ledger file that is only a torn line (no newline at all) is truncated and rebuilt", () => {
    const name = "ledger-" + new Date().toISOString().slice(0, 7) + ".jsonl";
    mkdirSync(ledgerDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir(), name), '{"v":1,"seq":1,"at":"2026-01-01T00:00:00.000Z","act');
    expect(verifySecurityLedger(root)).toMatchObject({ ok: false, count: 0 });
    expect(securityLedgerSummary(root).chainOk).toBe(false);

    const event = recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "rebuilt" });
    expect(event?.seq).toBe(2);
    const events = readEvents();
    expect(events.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(events.map((entry) => entry.action)).toEqual(["security.repaired", "restore.applied"]);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 2 });
  });

  test("a complete but invalid tail line stays as tamper evidence and is never truncated", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "valid" });
    const file = ledgerFile();
    writeFileSync(file, readFileSync(file, "utf8") + "not-json-at-all\n");
    const appended = recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "after tamper" });
    expect(appended).toBeDefined();
    // Only a non-newline-terminated tail is a crash artifact; a complete bad line
    // may be tampering, so it is preserved and verify keeps reporting it.
    expect(readFileSync(file, "utf8")).toContain("not-json-at-all");
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    expect(verification.count).toBe(2);
    expect(verification.errors.some((error) => error.includes("unparseable"))).toBe(true);
  });

  test("a complete valid tail line without a trailing newline is recovered by the append, never truncated", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    // Realistic crash: the second event line is COMPLETE JSON, but the write of
    // its trailing newline never landed. The crash artifact is the newline only,
    // so the event must be recovered, never deleted as a "torn tail".
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n$/, ""));
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);

    const appended = recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after crash" });
    expect(appended).toBeDefined();
    expect(appended?.seq).toBe(4);
    const events = readEvents();
    expect(events.map((event) => event.action)).toEqual(["restore.applied", "purge.hard", "security.repaired", "notes.revoked"]);
    // The complete event is recovered, not dropped: its content is still there.
    expect(events[1]?.detail).toBe("two");
    const repair = events[2];
    expect(repair?.ns).toBe(ledgerFiles()[0] ?? "");
    expect(repair?.detail).toContain("dropped=0B");
    expect(repair?.detail).toContain("newline restored");
    const stored = readFileSync(file, "utf8");
    expect(stored.endsWith("\n")).toBe(true);
    expect(stored).toContain('"detail":"two"');
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
  });

  test("a complete but chain-inconsistent tail line without a newline refuses the append with zero bytes written", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    // Complete JSON, valid event shape, but the edited detail no longer matches
    // the hash: that is tamper evidence, not a torn crash artifact, so the append
    // must not "repair" (truncate) it away.
    const tampered = readFileSync(file, "utf8").replace('"detail":"two"', '"detail":"rewritten"').replace(/\n$/, "");
    writeFileSync(file, tampered);
    const before = readFileSync(file, "utf8");
    const headBefore = readFileSync(join(root, SECURITY_HEAD_REL), "utf8");

    const appended = recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after tamper" });
    expect(appended).toBeUndefined();
    // Zero bytes written: no newline added, no truncation, no evidence event.
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(join(root, SECURITY_HEAD_REL), "utf8")).toBe(headBefore);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    expect(verification.count).toBe(2);
    expect(verification.errors.some((error) => error.includes("hash mismatch"))).toBe(true);

    // Complete JSON that is not even an event shape is tampering evidence too,
    // not a partial write: the append refuses without rewriting the tail.
    const completeLine = before.slice(0, before.lastIndexOf("\n") + 1);
    writeFileSync(file, `${completeLine}null`);
    const shapeBytes = readFileSync(file, "utf8");
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after shape tamper" })).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(shapeBytes);
    expect(shapeBytes.endsWith("null")).toBe(true);

    // The same refusal covers a complete event that is merely out of sequence or
    // detached from the chain (valid shape, valid hash FORMAT, wrong chain link).
    const first = JSON.parse(completeLine.trim()) as SecurityEvent;
    const outOfSeq = JSON.stringify({ ...first, seq: 5 });
    writeFileSync(file, `${completeLine}${outOfSeq}`);
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after seq tamper" })).toBeUndefined();
    expect(readFileSync(file, "utf8").endsWith(outOfSeq)).toBe(true);
    const detached = JSON.stringify({ ...first, seq: 2, prevHash: SECURITY_LEDGER_GENESIS });
    writeFileSync(file, `${completeLine}${detached}`);
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after link tamper" })).toBeUndefined();
    expect(readFileSync(file, "utf8").endsWith(detached)).toBe(true);
  });

  test("the chain continues across monthly files and verifies", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "current" });
    const future = new Date(Date.now() + 62 * 24 * 60 * 60 * 1000).toISOString();
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "future month", at: future });
    // A normal (now) event after a future-dated one appends to the latest file
    // so lexicographic file order stays chain order.
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after future" });

    const files = ledgerFiles();
    expect(files).toHaveLength(2);
    const events = readEvents();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]?.at).toBe(future);
    expect(verifySecurityLedger(root).ok).toBe(true);
  });

  test("future-first events keep the newest file: file order equals chain order", () => {
    const future = new Date(Date.now() + 62 * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();
    // A clock running ahead chains into a later month file; the next event's own
    // `at` is back in the past, so a head.at-only stamp would create an older
    // file and fork the chain (review P1-2).
    expect(recordSecurityEvent(root, { action: "restore.applied", at: future, ns: "MEMORY.md", detail: "clock ahead" })?.seq).toBe(1);
    expect(recordSecurityEvent(root, { action: "purge.hard", at: now, ns: "-", detail: "clock corrected" })?.seq).toBe(2);
    expect(recordSecurityEvent(root, { action: "notes.revoked", at: now, ns: "remember", detail: "after correction" })?.seq).toBe(3);
    expect(ledgerFiles()).toHaveLength(1);
    const events = readEvents();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]?.at).toBe(now);
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint).toMatchObject({ ok: true, expected: { seq: 3, count: 3 } });
  });

  test("two backfilled months do not create a file older than the head", () => {
    const older = new Date(Date.now() - 62 * 24 * 60 * 60 * 1000).toISOString();
    const newer = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "today" });
    // Both replays land in the current month file: a backdated event never
    // creates a month file that sorts before the chain head's file (review P1-2).
    recordSecurityEvent(root, { action: "purge.hard", at: older, ns: "-", detail: "replay-1" });
    recordSecurityEvent(root, { action: "purge.hard", at: newer, ns: "-", detail: "replay-2" });
    expect(ledgerFiles()).toHaveLength(1);
    const events = readEvents();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]?.at).toBe(older);
    expect(events[2]?.at).toBe(newer);
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint.ok).toBe(true);
  });
});

describe("security ledger is independent of the bounded audit window", () => {
  test("auditPrune(20k) removes the audit rows but not the security evidence", async () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "before the flood" });
    recordSecurityEvent(root, { action: "restore.refused", ns: "MEMORY.md", detail: "code=injection-blocked" });
    recordSecurityEvent(root, { action: "write.approval", ns: "forget", detail: "reject:forget" });
    const before = listSecurityEvents(root).map((event) => event.hash);

    const idx = await Index.create(indexDb(root));
    try {
      // The security decision also exists in the bounded audit table ...
      idx.audit("restore.applied", "MEMORY.md", "security evidence copy");
      idx.driver.exec("BEGIN IMMEDIATE");
      try {
        for (let i = 0; i < 25_000; i += 1) {
          idx.driver.run("INSERT INTO audit(ts, action, ns, detail) VALUES (?,?,?,?)", [
            "2026-11-01T00:00:00.000Z",
            "integration.read",
            "-",
            `read row ${String(i)}`,
          ]);
        }
        idx.driver.exec("COMMIT");
      } catch (err) {
        idx.driver.exec("ROLLBACK");
        throw err;
      }
      const removed = idx.auditPrune(20_000);
      expect(removed).toBeGreaterThan(0);
      expect(idx.auditCount()).toBe(20_000);
      // ... and the prune really dropped the old security audit row ...
      expect(idx.rawAll("SELECT rowid FROM audit WHERE action='restore.applied'")).toHaveLength(0);
    } finally {
      idx.close();
    }

    // ... while the hash-chained ledger still has every event and verifies.
    const events = listSecurityEvents(root);
    expect(events).toHaveLength(3);
    expect(events.map((event) => event.hash)).toEqual(before);
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.count).toBe(3);
    expect(securityLedgerSummary(root)).toMatchObject({ count: 3, chainOk: true });
  });
});

describe("security ledger fail-soft contract", () => {
  test("a symlinked state/security is refused without writing outside the store", () => {
    const outside = mkdtempSync(join(tmpdir(), "memcurio-security-outside-"));
    try {
      symlinkSync(outside, ledgerDir());
      expect(recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md" })).toBeUndefined();
      expect(readdirSync(outside)).toEqual([]);
      expect(verifySecurityLedger(root).ok).toBe(true); // no ledger = empty valid chain
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a ledger directory replaced by a file never throws", () => {
    // state/security replaced by a regular file: the writer cannot create dirs.
    rmSync(ledgerDir(), { recursive: true, force: true });
    writeFileSync(ledgerDir(), "not a directory");
    expect(recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md" })).toBeUndefined();
    // The read face sees an unreadable ledger directory and says so instead of
    // pretending the chain is fine.
    const summary = securityLedgerSummary(root);
    expect(summary.chainOk).toBe(false);
    expect(summary.error).toContain("unreadable");
  });

  test("summary count/last track appended events (cache invalidation)", () => {
    expect(securityLedgerSummary(root)).toEqual({ count: 0, last: null, chainOk: true, checkpointOk: true, files: 0, bytes: 0 });
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    expect(securityLedgerSummary(root)).toMatchObject({
      count: 1,
      chainOk: true,
      files: 1,
      last: { seq: 1, action: "restore.applied", ns: "MEMORY.md" },
    });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    expect(securityLedgerSummary(root)).toMatchObject({ count: 2, last: { seq: 2, action: "purge.hard" } });
  });
});

describe("append lock hardening", () => {
  function lockPath(): string {
    return join(root, "state", "security", ".append.lock");
  }

  test("a lock held by a live process is not reclaimed (the append is dropped)", async () => {
    mkdirSync(join(root, "state", "security"), { recursive: true, mode: 0o700 });
    // pid 1 is alive; a recent timestamp means "not a stale crashed holder".
    writeFileSync(lockPath(), `1|${Date.now()}`, { mode: 0o600 });
    const before = readFileSync(lockPath(), "utf8");
    const started = Date.now();
    const event = recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "locked" });
    const elapsed = Date.now() - started;
    expect(event).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(4_000);
    expect(readFileSync(lockPath(), "utf8")).toBe(before);
  }, 10_000);

  test("a dead pid's stale lock is reclaimed immediately", () => {
    mkdirSync(join(root, "state", "security"), { recursive: true, mode: 0o700 });
    // 999999 is above the Linux pid_max default here; the kill(pid,0) probe
    // reports ESRCH, so the next append reclaims the lock at once.
    writeFileSync(lockPath(), `999999|${Date.now() - 60_000}`, { mode: 0o600 });
    const event = recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "reclaimed" });
    expect(event?.seq).toBe(1);
    expect(existsSync(lockPath())).toBe(false);
    expect(verifySecurityLedger(root).ok).toBe(true);
  });
});

describe("security ledger head checkpoint (tail-loss detection)", () => {
  function headPath(): string {
    return join(root, SECURITY_HEAD_REL);
  }

  /** Two monthly files: one current-month event, then two future-dated events.
   *  Appends target the LATER month, so file order stays chain order. */
  function seedTwoMonths(): string[] {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "current" });
    const future = new Date(Date.now() + 62 * 24 * 60 * 60 * 1000).toISOString();
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "future", at: future });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after future" });
    return ledgerFiles();
  }

  test("a 0600 head checkpoint is written after every append and verifies", () => {
    // A fresh store is healthy without a checkpoint: nothing was appended yet.
    expect(securityLedgerHead(root)).toBeNull();
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ present: false, ok: true, expected: null });
    expect(securityLedgerSummary(root)).toMatchObject({ count: 0, chainOk: true, checkpointOk: true, bytes: 0 });

    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });

    const events = readEvents();
    const head = securityLedgerHead(root);
    expect(head).not.toBeNull();
    expect(head).toMatchObject({ version: SECURITY_HEAD_VERSION, seq: 2, count: 2 });
    expect(head?.hash).toBe(events[1]?.hash);
    expect(head?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The checkpoint lives OUTSIDE state/security/ (a ledger-dir wipe cannot
    // erase the record of how long the chain used to be), 0600.
    expect(readdirSync(ledgerDir())).not.toContain("security-head.json");
    expect(statSync(headPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(headPath(), "utf8"))).toEqual(head);

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint).toMatchObject({
      present: true,
      ok: true,
      expected: { seq: 2, count: 2 },
      actual: { seq: 2, count: 2 },
    });
    expect(verification.checkpoint.expected).toEqual(verification.checkpoint.actual);
    expect(securityLedgerSummary(root)).toMatchObject({
      count: 2,
      chainOk: true,
      checkpointOk: true,
      files: 1,
      bytes: statSync(ledgerFile()).size,
    });
  });

  test("a deleted monthly ledger file is detected by the count comparison", () => {
    const files = seedTwoMonths();
    expect(files).toHaveLength(2);
    expect(securityLedgerSummary(root)).toMatchObject({ files: 2, checkpointOk: true });
    // Delete the OLDER month: the surviving lines still hash-link each other
    // but no longer start at seq 1, so the chain check catches this one too.
    rmSync(join(ledgerDir(), files[0] as string));
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(false);
    expect(verification.checkpoint).toMatchObject({
      present: true,
      ok: false,
      reason: "count-mismatch",
      expected: { seq: 3, count: 3 },
      actual: { seq: 3, count: 2 },
    });
    expect(securityLedgerSummary(root)).toMatchObject({ chainOk: false, checkpointOk: false });
  });

  test("a deleted NEWEST month file is the tail loss the chain alone cannot see", () => {
    const files = seedTwoMonths();
    // The surviving file is a complete, internally valid chain (seq 1 ...) and
    // verifySecurityLedger's chain check passes; only the head checkpoint knows
    // events seq 2/3 ever existed.
    rmSync(join(ledgerDir(), files[1] as string));
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.count).toBe(1);
    expect(verification.checkpoint).toMatchObject({
      present: true,
      ok: false,
      reason: "count-mismatch",
      expected: { count: 3 },
      actual: { count: 1 },
    });
    expect(securityLedgerSummary(root)).toMatchObject({ chainOk: true, checkpointOk: false, files: 1 });
  });

  test("trimmed tail lines leave security.head_mismatch evidence and are never healed silently", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "restore.refused", ns: "MEMORY.md", detail: "two" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "three" });
    const file = ledgerFile();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);

    const verification = verifySecurityLedger(root);
    // The two surviving lines are a perfect chain: only the checkpoint sees the
    // trimmed event. This is the failure mode the whole-file / line-trim risk
    // was about.
    expect(verification.ok).toBe(true);
    expect(verification.count).toBe(2);
    expect(verification.checkpoint).toMatchObject({
      present: true,
      ok: false,
      reason: "count-mismatch",
      expected: { seq: 3, count: 3 },
      actual: { seq: 2, count: 2 },
    });
    expect(verification.checkpoint.expected?.hash).not.toBe(verification.checkpoint.actual?.hash);
    expect(securityLedgerSummary(root)).toMatchObject({ chainOk: true, checkpointOk: false });

    // The next append FIRST records the mismatch (expected vs actual claim) and
    // only then re-baselines the head: ordinary activity can no longer launder a
    // trimmed ledger into a healthy checkpoint (review P1-1).
    const healed = recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after trim" });
    expect(healed?.seq).toBe(4);
    const mismatchEvents = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(mismatchEvents).toHaveLength(1);
    expect(mismatchEvents[0]?.seq).toBe(3);
    expect(mismatchEvents[0]?.ns).toBe(SECURITY_HEAD_REL);
    expect(mismatchEvents[0]?.detail).toContain("reason=count-mismatch");
    expect(mismatchEvents[0]?.detail).toContain("expected=seq=3 count=3");
    expect(mismatchEvents[0]?.detail).toContain("actual=seq=2 count=2");
    expect(SECURITY_EVENT_ACTIONS).toContain("security.head_mismatch");
    // The checkpoint is consistent again, but the evidence of WHAT was lost
    // stays in the chain.
    const afterHeal = verifySecurityLedger(root);
    expect(afterHeal.ok).toBe(true);
    expect(afterHeal.count).toBe(4);
    expect(afterHeal.checkpoint).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
    expect(securityLedgerSummary(root).checkpointOk).toBe(true);
    // A second ordinary append does not repeat the incident.
    recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after heal" });
    expect(listSecurityEvents(root, { action: "security.head_mismatch" })).toHaveLength(1);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 5, count: 5 });
  });

  test("a rewritten tail event leaves security.head_mismatch evidence when healed", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "evidence" });
    const file = ledgerFile();
    const events = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SecurityEvent);
    const rewritten = events[1] as SecurityEvent;
    // Attacker rewrites the destructive event into a benign one and recomputes
    // its hash: the surviving chain is internally consistent.
    rewritten.action = "write.approval";
    rewritten.detail = "benign";
    rewritten.hash = chainHashFor(rewritten);
    const rewrittenHash = rewritten.hash;
    writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const tampered = verifySecurityLedger(root);
    expect(tampered.ok).toBe(true);
    expect(tampered.checkpoint).toMatchObject({ ok: false, reason: "hash-mismatch" });

    recordSecurityEvent(root, { action: "write.approval", ns: "other", detail: "ordinary activity" });
    const healed = verifySecurityLedger(root);
    expect(healed.ok).toBe(true);
    expect(healed.checkpoint.ok).toBe(true);
    // The rewritten tail is gone, but WHAT it replaced is now part of the chain:
    // the mismatch event pins the expected (original) and actual (rewritten) hash.
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.detail).toContain("reason=hash-mismatch");
    expect(evidence[0]?.detail).toContain("expected=seq=2 count=2 hash=");
    expect(evidence[0]?.detail).toContain(rewrittenHash);
  });

  test("a deleted NEWEST month file leaves security.head_mismatch evidence before the re-baseline", () => {
    const files = seedTwoMonths();
    rmSync(join(ledgerDir(), files[1] as string));
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({
      reason: "count-mismatch",
      expected: { seq: 3, count: 3 },
      actual: { seq: 1, count: 1 },
    });

    const appended = recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after loss" });
    // seq 2/3 were lost with the file; the mismatch event takes seq 2 and the
    // real event seq 3, so the surviving chain stays contiguous.
    expect(appended?.seq).toBe(3);
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.seq).toBe(2);
    expect(evidence[0]?.detail).toContain("expected=seq=3 count=3");
    expect(evidence[0]?.detail).toContain("actual=seq=1 count=1");
    expect(verifySecurityLedger(root).ok).toBe(true);
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
  });

  test("a tampered head.count is evidence, not truth: the append rebuilds it from disk", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "a" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "b" });
    const saved = JSON.parse(readFileSync(headPath(), "utf8")) as Record<string, unknown>;
    saved.count = 7;
    writeFileSync(headPath(), JSON.stringify(saved));
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({
      reason: "count-mismatch",
      expected: { count: 7 },
      actual: { count: 2 },
    });

    // The mismatch event takes seq 3 and the real event seq 4.
    const appended = recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "next" });
    expect(appended?.seq).toBe(4);
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.detail).toContain("expected=seq=2 count=7");
    expect(evidence[0]?.detail).toContain("actual=seq=2 count=2");
    // Rebuilt from the ledger files: count 4, not the tampered 7 -> 8 drift.
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
    recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "later" });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 5, count: 5 });
    // The incident is reported once, not on every later append.
    expect(listSecurityEvents(root, { action: "security.head_mismatch" })).toHaveLength(1);
  });

  test("an unwritable (symlinked) head path is fail-soft and its mismatch is recorded", () => {
    const outside = join(root, "outside-head.json");
    writeFileSync(outside, "do-not-touch");
    symlinkSync(outside, headPath());
    const event = recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "append" });
    // The head could not be written (fenced), so the append records the mismatch
    // and still persists the evidence line.
    expect(event?.seq).toBe(2);
    expect(readFileSync(outside, "utf8")).toBe("do-not-touch");
    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint).toMatchObject({ present: true, ok: false, reason: "head-invalid" });
    expect(securityLedgerHead(root)).toBeNull();
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.detail).toContain("reason=head-invalid");
    expect(evidence[0]?.detail).toContain("not a safe state path");
  });

  test("head deletion is reported and the next append records the loss before recreating it", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    // Cache the summary first: deleting the head must still invalidate it.
    expect(securityLedgerSummary(root).checkpointOk).toBe(true);
    unlinkSync(headPath());

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint).toMatchObject({
      present: false,
      ok: false,
      reason: "head-missing",
      expected: null,
      actual: { seq: 2, count: 2 },
    });
    expect(securityLedgerSummary(root)).toMatchObject({ chainOk: true, checkpointOk: false });

    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    // The mismatch is appended FIRST (seq 3), then the caller's event (seq 4):
    // a non-empty ledger whose head vanished is never re-baselined silently,
    // or deleting state/security-head.json + trimming the newest lines would
    // launder the loss into a healthy checkpoint (review P1-1).
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.detail).toContain("reason=head-missing");
    expect(evidence[0]?.detail).toContain("actual=seq=2 count=2");
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
    expect(securityLedgerSummary(root).checkpointOk).toBe(true);
  });

  test("deleting the head and trimming the newest line cannot be laundered by the next append (review P1-1)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    unlinkSync(headPath());
    // Drop the newest event line (the one that mentions "three") while the
    // head is absent: without the mismatch evidence the surviving chain still
    // links, so verify alone would only report head-missing until the append.
    const ledgerText = readFileSync(ledgerFile(), "utf8");
    const lines = ledgerText.split("\n");
    const kept = lines.filter((line) => !line.includes('"three"'));
    expect(kept.length).toBe(lines.length - 1);
    writeFileSync(ledgerFile(), kept.join("\n"));

    recordSecurityEvent(root, { action: "notes.compacted", ns: "remember", detail: "four" });
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.detail).toContain("reason=head-missing");
    expect(evidence[0]?.detail).toContain("actual=seq=2 count=2");
    // surviving 2 + mismatch + caller event
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
  });

  test("a head-behind checkpoint (crash window) is detected and healed by the next append", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const checkpointAfterTwo = readFileSync(headPath(), "utf8");
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    // Crash between the ledger fsync and the head write: the checkpoint is one
    // event behind, which is recoverable (the events themselves are durable).
    writeFileSync(headPath(), checkpointAfterTwo);

    const behind = verifySecurityLedger(root);
    expect(behind.ok).toBe(true);
    expect(behind.count).toBe(3);
    expect(behind.checkpoint).toMatchObject({
      present: true,
      ok: false,
      reason: "head-behind",
      expected: { seq: 2, count: 2 },
      actual: { seq: 3, count: 3 },
    });
    // Head content is part of the summary cache key, not only the file stats.
    expect(securityLedgerSummary(root).checkpointOk).toBe(false);

    recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "four" });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
    // A provable crash window (the chain strictly advanced past the checkpoint)
    // is not a tamper finding: it heals without a head_mismatch event.
    expect(listSecurityEvents(root, { action: "security.head_mismatch" })).toHaveLength(0);
  });

  test("a corrupted head checkpoint is reported, then replaced by the next append", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    writeFileSync(headPath(), "{ this is not the checkpoint }");

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.checkpoint).toMatchObject({ present: true, ok: false, reason: "head-invalid", expected: null });
    expect(verification.checkpoint.error).toContain("not valid JSON");
    expect(securityLedgerSummary(root).checkpointOk).toBe(false);

    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    const evidence = listSecurityEvents(root, { action: "security.head_mismatch" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.seq).toBe(3);
    expect(evidence[0]?.detail).toContain("reason=head-invalid");
    expect(evidence[0]?.detail).toContain("not valid JSON");
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
  });

  test("the head checkpoint follows events across monthly files", () => {
    const files = seedTwoMonths();
    expect(files).toHaveLength(2);
    const head = securityLedgerHead(root);
    expect(head).toMatchObject({ seq: 3, count: 3 });
    expect(head?.hash).toBe(readEvents()[2]?.hash);
    const bytes = files.reduce((total, name) => total + statSync(join(ledgerDir(), name)).size, 0);
    expect(securityLedgerSummary(root)).toMatchObject({
      count: 3,
      files: 2,
      bytes,
      chainOk: true,
      checkpointOk: true,
    });
    const verification = verifySecurityLedger(root);
    expect(verification.files).toEqual(files);
    expect(verification.checkpoint).toMatchObject({ ok: true, expected: { count: 3 }, actual: { count: 3 } });
  });

  test("the api surface exposes verify/list/summary/head", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "api" });
    expect(typeof api.verifySecurityLedger).toBe("function");
    expect(typeof api.listSecurityEvents).toBe("function");
    expect(typeof api.securityLedgerSummary).toBe("function");
    expect(typeof api.securityLedgerHead).toBe("function");
    expect(api.securityLedgerHead(root)).toMatchObject({ seq: 1, count: 1 });
    expect(api.verifySecurityLedger(root).checkpoint.ok).toBe(true);
    expect(api.securityLedgerSummary(root).checkpointOk).toBe(true);
  });

  test("concurrent appends from two processes keep one chain and a matching head", async () => {
    const appendAll = (count: number) => {
      const script = [
        `import { recordSecurityEvent } from ${JSON.stringify(LEDGER_SRC)};`,
        `const root = ${JSON.stringify(root)};`,
        `for (let i = 0; i < ${String(count)}; i += 1) {`,
        "  const event = recordSecurityEvent(root, { action: 'restore.applied', ns: 'MEMORY.md', detail: 'child-' + i });",
        "  if (event === undefined) { console.error('append failed at ' + i); process.exit(3); }",
        "}",
      ].join("\n");
      return Bun.spawn({ cmd: [process.execPath, "-e", script], stdout: "pipe", stderr: "pipe" });
    };
    const children = [appendAll(8), appendAll(8)];
    const codes = await Promise.all(children.map((child) => child.exited));
    const stderr = await Promise.all(
      children.map((child) => (child.stderr === undefined ? "" : new Response(child.stderr).text())),
    );
    expect(stderr).toEqual(["", ""]);
    expect(codes).toEqual([0, 0]);

    const verification = verifySecurityLedger(root);
    expect(verification.ok).toBe(true);
    expect(verification.count).toBe(16);
    expect(verification.checkpoint).toMatchObject({ present: true, ok: true, actual: { seq: 16, count: 16 } });
    // The last writer's head write covers the whole serialized chain, not its
    // own events only.
    expect(verification.checkpoint.expected).toEqual(verification.checkpoint.actual);
    expect(securityLedgerSummary(root)).toMatchObject({ count: 16, chainOk: true, checkpointOk: true });
  }, 30_000);
});

describe("explicit security ledger head repair (R5 P2-1)", () => {
  function headPath(): string {
    return join(root, SECURITY_HEAD_REL);
  }

  test("head-missing: repair rebuilds the head from the ledger and appends security.repaired evidence", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    const ledgerHash = readEvents()[2]?.hash ?? "";
    unlinkSync(headPath());
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ present: false, ok: false, reason: "head-missing" });

    const result = repairSecurityLedgerHead(root, { actor: "ops-repair" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: false, reason: "head-missing", actor: "ops-repair" });
    expect(result.before.expected).toBeNull();
    expect(result.before.actual).toMatchObject({ seq: 3, count: 3 });
    expect(result.event).toMatchObject({ seq: 4, action: "security.repaired", ns: SECURITY_HEAD_REL });
    expect(result.event?.prevHash).toBe(ledgerHash);
    expect(result.event?.detail).toContain("reason=head-missing");
    expect(result.event?.detail).toContain("prev=absent");
    expect(result.event?.detail).toContain("actor=ops-repair");
    expect(result.after).toMatchObject({ present: true, ok: true, expected: { seq: 4, count: 4 } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4, hash: result.event?.hash });

    // The rebuilt head is consistent and the next ordinary append keeps it so.
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(5);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 5, count: 5 });
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);

    // Idempotent: a second repair is a no-op, not a second evidence event.
    const again = repairSecurityLedgerHead(root);
    expect(again).toMatchObject({ ok: true, repaired: false, tornTailRepaired: false, reason: null, after: null, event: null });
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(1);
  });

  test("trimmed tail: repair re-baselines from the surviving chain and records the lost claim", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "restore.refused", ns: "MEMORY.md", detail: "two" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "three" });
    const file = ledgerFile();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const lostHash = (JSON.parse(lines[2] ?? "{}") as SecurityEvent).hash;
    writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);
    const before = verifySecurityLedger(root);
    expect(before).toMatchObject({ ok: true, count: 2 });
    expect(before.checkpoint).toMatchObject({
      ok: false,
      reason: "count-mismatch",
      expected: { seq: 3, count: 3 },
      actual: { seq: 2, count: 2 },
    });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, reason: "count-mismatch" });
    expect(result.event?.seq).toBe(3);
    expect(result.event?.detail).toContain("reason=count-mismatch");
    expect(result.event?.detail).toContain(`expected=seq=3 count=3 hash=${lostHash}`);
    expect(result.event?.detail).toContain("actual=seq=2 count=2 hash=");
    expect(result.after).toMatchObject({ ok: true, expected: { seq: 3, count: 3 } });
    const healed = verifySecurityLedger(root);
    expect(healed).toMatchObject({ ok: true, count: 3 });
    expect(healed.checkpoint.ok).toBe(true);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(4);
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
  });

  test("rewritten tail: repair keeps the expected/actual hashes as evidence", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "evidence" });
    const file = ledgerFile();
    const events = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SecurityEvent);
    const expectedHash = events[1]?.hash ?? "";
    const rewritten = events[1] as SecurityEvent;
    rewritten.action = "write.approval";
    rewritten.detail = "benign";
    rewritten.hash = chainHashFor(rewritten);
    const actualHash = rewritten.hash;
    writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const tampered = verifySecurityLedger(root);
    expect(tampered.ok).toBe(true);
    expect(tampered.checkpoint).toMatchObject({ ok: false, reason: "hash-mismatch" });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, reason: "hash-mismatch" });
    expect(result.event?.seq).toBe(3);
    expect(result.event?.detail).toContain(`expected=seq=2 count=2 hash=${expectedHash}`);
    expect(result.event?.detail).toContain(`actual=seq=2 count=2 hash=${actualHash}`);
    expect(verifySecurityLedger(root).checkpoint.ok).toBe(true);
    expect(recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "after repair" })?.seq).toBe(4);
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
  });

  test("a tampered head.count is repaired from the ledger files, never trusted", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "a" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "b" });
    const saved = JSON.parse(readFileSync(headPath(), "utf8")) as Record<string, unknown>;
    saved.count = 7;
    writeFileSync(headPath(), JSON.stringify(saved));
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({
      ok: false,
      reason: "count-mismatch",
      expected: { count: 7 },
      actual: { count: 2 },
    });

    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: true, repaired: true, reason: "count-mismatch" });
    expect(result.event?.detail).toContain("expected=seq=2 count=7");
    expect(result.event?.detail).toContain("actual=seq=2 count=2");
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 3, count: 3 } });
    // Normal appends keep working on the rebuilt head (count from the ledger).
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(4);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
  });

  test("a broken chain is refused: nothing is written and no head is rebuilt", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    // Edit a complete line without re-hashing it: the chain (not the head) fails.
    writeFileSync(file, readFileSync(file, "utf8").replace("one", "rewritten"));
    const ledgerBefore = readFileSync(file, "utf8");
    const headBefore = readFileSync(headPath(), "utf8");

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: false, repaired: false, tornTailRepaired: false, event: null, after: null });
    expect(result.error).toContain("chain is broken");
    expect(result.error).toContain("hash mismatch");
    // Evidence and head are untouched: a broken chain is never re-baselined.
    expect(readFileSync(file, "utf8")).toBe(ledgerBefore);
    expect(readFileSync(headPath(), "utf8")).toBe(headBefore);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);
    expect(verifySecurityLedger(root).ok).toBe(false);
  });

  test("an empty ledger with a stale head is re-baselined from the zero head", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    for (const name of ledgerFiles()) {
      unlinkSync(join(ledgerDir(), name));
    }
    const before = verifySecurityLedger(root);
    expect(before).toMatchObject({ ok: true, count: 0 });
    expect(before.checkpoint).toMatchObject({ ok: false, reason: "count-mismatch", expected: { seq: 3, count: 3 } });
    expect(before.checkpoint.actual).toMatchObject({ seq: 0, count: 0, hash: SECURITY_LEDGER_GENESIS });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, reason: "count-mismatch" });
    expect(result.event?.seq).toBe(1);
    expect(result.event?.prevHash).toBe(SECURITY_LEDGER_GENESIS);
    expect(result.event?.detail).toContain("prev=seq=3 count=3 hash=");
    expect(result.after).toMatchObject({ ok: true, expected: { seq: 1, count: 1 } });
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 1 });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 1, count: 1 });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(2);
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 2, count: 2 } });
  });

  test("a healthy empty ledger is a no-op and a fenced ledger directory is refused", () => {
    const noop = repairSecurityLedgerHead(root);
    expect(noop).toMatchObject({ ok: true, repaired: false, reason: null, event: null, after: null });
    expect(noop.before).toMatchObject({ present: false, ok: true });
    expect(ledgerFiles()).toHaveLength(0);

    rmSync(ledgerDir(), { recursive: true, force: true });
    writeFileSync(ledgerDir(), "not a directory");
    const refused = repairSecurityLedgerHead(root);
    expect(refused).toMatchObject({ ok: false, repaired: false, event: null });
    expect(refused.error).toContain("cannot prepare the security ledger directory");
  });

  test("a head-behind crash window can also be repaired explicitly (reason recorded)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const checkpointAfterTwo = readFileSync(headPath(), "utf8");
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    writeFileSync(headPath(), checkpointAfterTwo);
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: false, reason: "head-behind" });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, reason: "head-behind" });
    expect(result.event?.seq).toBe(4);
    expect(result.event?.detail).toContain("reason=head-behind");
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
  });

  test("a torn crash tail is truncated and anchored by the explicit repair (one evidence event)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    const headBefore = readFileSync(headPath(), "utf8");
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);
    // A crash artifact is not permanent chain damage: before this fix the
    // explicit repair refused the very tail the append path truncates.
    expect(verifySecurityLedger(root).ok).toBe(false);

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null, after: { ok: true } });
    expect(result.event).toMatchObject({ seq: 3, action: "security.repaired", ns: ledgerFiles()[0] ?? "" });
    expect(result.event?.detail).toContain("dropped=");
    expect(result.event?.detail).toContain("torn tail");
    // The changed tail is reported on the result (the CLI prints it on failure too).
    expect(result.tornTails).toEqual([{ ns: ledgerFiles()[0] ?? "", droppedBytes: torn.length, action: "truncated" }]);
    // Exactly ONE repair event: the torn tail is anchored and the consistent
    // head is advanced to it (no invented head-behind evidence).
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(1);
    const stored = readFileSync(file, "utf8");
    expect(stored).not.toContain(torn);
    expect(stored.endsWith("\n")).toBe(true);
    expect(readFileSync(headPath(), "utf8")).not.toBe(headBefore);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 3, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
    // A later append continues the chain instead of merging into the repaired tail.
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(4);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    // Idempotent: the tail is gone, so a second repair writes no evidence.
    const again = repairSecurityLedgerHead(root);
    expect(again).toMatchObject({ ok: true, repaired: false, tornTailRepaired: false, event: null, after: null });
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(1);
  });

  test("a complete event that only lost its trailing newline is restored by the explicit repair (never deleted)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const events = lines.map((line) => JSON.parse(line) as SecurityEvent);
    // Realistic crash: the second event line is complete, only its trailing
    // newline is missing AND the head checkpoint did not advance past the first
    // event. Before P1-1 this was "truncated", silently deleting the event.
    writeFileSync(file, lines.join("\n"));
    writeFileSync(
      headPath(),
      `${JSON.stringify({ version: SECURITY_HEAD_VERSION, seq: events[0]?.seq, hash: events[0]?.hash, count: 1, updatedAt: events[0]?.at })}\n`,
    );
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({
      reason: "head-behind",
      actual: { seq: 2, count: 2 },
    });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: "head-behind", actor: "ops" });
    // The pre-repair checkpoint is the UN-truncated one: the recovered event
    // counts, so the crash window is head-behind (not count-mismatch).
    expect(result.before).toMatchObject({
      reason: "head-behind",
      expected: { seq: 1, count: 1 },
      actual: { seq: 2, count: 2 },
    });
    expect(result.tornTails).toEqual([{ ns: ledgerFiles()[0] ?? "", droppedBytes: 0, action: "newline" }]);
    // Tail evidence first, then the head-repair evidence (the head was behind).
    expect(result.event).toMatchObject({ seq: 4, action: "security.repaired", ns: SECURITY_HEAD_REL });
    const stored = readFileSync(file, "utf8");
    expect(stored).toContain('"detail":"two"');
    expect(stored.endsWith("\n")).toBe(true);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
  });

  test("a complete event with a missing newline and a CONSISTENT head is recovered without inventing a head repair", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    // Only the trailing newline is missing: verification/checkpoint are already
    // green (the complete line parses), but the append path used to truncate it.
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n$/, ""));
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 2, checkpoint: { ok: true } });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null });
    expect(result.tornTails).toEqual([{ ns: ledgerFiles()[0] ?? "", droppedBytes: 0, action: "newline" }]);
    expect(result.event).toMatchObject({ seq: 3, action: "security.repaired", ns: ledgerFiles()[0] ?? "" });
    expect(result.event?.detail).toContain("newline restored");
    const stored = readFileSync(file, "utf8");
    expect(stored).toContain('"detail":"one"');
    expect(stored).toContain('"detail":"two"');
    expect(stored.endsWith("\n")).toBe(true);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 3, checkpoint: { ok: true } });
  });

  test("a complete but chain-inconsistent tail without a newline is refused with zero bytes written", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    // Complete JSON with a valid event shape, but the edited detail no longer
    // matches the hash: potential tampering, NOT a crash artifact. The newline
    // is not even added and no event is appended.
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace('"detail":"two"', '"detail":"rewritten"').replace(/\n$/, ""),
    );
    const ledgerBefore = readFileSync(file, "utf8");
    const headBefore = readFileSync(headPath(), "utf8");

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({
      ok: false,
      repaired: false,
      tornTailRepaired: false,
      tornTails: [],
      event: null,
      after: null,
    });
    expect(result.error).toContain("complete but invalid");
    expect(result.error).toContain("potential tampering");
    expect(result.error).toContain("hash mismatch");
    // `before` is verify's view of the UN-repaired ledger (the complete tail
    // line is countable), not a truncated scan.
    expect(result.before).toEqual(verifySecurityLedger(root).checkpoint);
    expect(result.before.actual).toMatchObject({ seq: 2, count: 2 });
    // Zero bytes written: no newline restore, no truncation, no evidence event.
    expect(readFileSync(file, "utf8")).toBe(ledgerBefore);
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(false);
    expect(readFileSync(headPath(), "utf8")).toBe(headBefore);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);
    expect(verifySecurityLedger(root).ok).toBe(false);

    // A tail that parses as JSON but is not an event (no shape) is tamper
    // evidence as well: it is refused without being completed or truncated.
    const completeLine = ledgerBefore.slice(0, ledgerBefore.lastIndexOf("\n") + 1);
    writeFileSync(file, `${completeLine}null`);
    const shapeBefore = readFileSync(file, "utf8");
    const shapeResult = repairSecurityLedgerHead(root);
    expect(shapeResult).toMatchObject({ ok: false, repaired: false, tornTails: [], event: null, after: null });
    expect(shapeResult.error).toContain("does not match the security event shape");
    expect(readFileSync(file, "utf8")).toBe(shapeBefore);
    expect(readFileSync(file, "utf8").endsWith("null")).toBe(true);
  });

  test("a truncation whose evidence append fails reports the changed tail: the ledger is already different", () => {
    // Put the events in a PAST month and block the CURRENT month's ledger path
    // with a directory: the evidence append then fails with EISDIR (the same
    // shape as ENOSPC/EACCES after the truncation already happened). The past
    // month is date-relative so the block target stays the CURRENT month.
    const nowDate = new Date();
    const past = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - 2, 5)).toISOString();
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one", at: past });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two", at: past });
    const file = ledgerFile();
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);
    const bytesBefore = readFileSync(file).length;
    mkdirSync(join(ledgerDir(), `ledger-${new Date().toISOString().slice(0, 7)}.jsonl`), { recursive: true });

    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: false, repaired: false, tornTailRepaired: true, event: null, after: null });
    expect(result.error).toContain("cannot append the security ledger repair evidence");
    // The result says WHAT changed even though the evidence is not anchored, so
    // the CLI can never report "nothing written" for this run.
    expect(result.tornTails).toHaveLength(1);
    expect(result.tornTails[0]).toMatchObject({ ns: ledgerFiles()[0] ?? "", action: "truncated" });
    expect(result.tornTails[0]?.droppedBytes).toBe(torn.length);
    const bytesAfter = readFileSync(file).length;
    expect(bytesAfter).toBe(bytesBefore - torn.length);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);
    // The surviving chain still verifies (the checkpoint already described it),
    // which is exactly why the dropped bytes must be reported: nothing else on
    // disk records them any more.
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, checkpoint: { ok: true } });
  });

  test("a head write failure after a tail repair keeps both the changed tail and the anchored evidence on the result", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    const outside = join(root, "outside-head.json");
    writeFileSync(outside, "do-not-touch");
    unlinkSync(headPath());
    symlinkSync(outside, headPath());
    const file = ledgerFile();
    const torn = '{"v":1,"seq":2,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);

    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: false, repaired: false, tornTailRepaired: true, after: null });
    expect(result.error).toContain("cannot write the rebuilt security head");
    expect(result.tornTails).toEqual([{ ns: ledgerFiles()[0] ?? "", droppedBytes: torn.length, action: "truncated" }]);
    // The evidence lines (tail + head-invalid) are already anchored; the tail
    // bytes are already gone: a "nothing written" report would be wrong twice.
    expect(result.event?.seq).toBe(3);
    expect(result.event?.ns).toBe(SECURITY_HEAD_REL);
    expect(readFileSync(file, "utf8")).not.toContain(torn);
    expect(readFileSync(outside, "utf8")).toBe("do-not-touch");
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(2);
  });

  test("a torn tail with a missing head repairs both: tail evidence, then head rebuild evidence", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    unlinkSync(headPath());
    const file = ledgerFile();
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: "head-missing" });
    expect(result.event).toMatchObject({ seq: 4, action: "security.repaired", ns: SECURITY_HEAD_REL });
    expect(result.event?.detail).toContain("reason=head-missing");
    expect(result.event?.detail).toContain("actual=seq=2 count=2");
    expect(result.after).toMatchObject({ ok: true, expected: { seq: 4, count: 4 } });
    // Anchored order: tail evidence seq 3, then the head rebuild evidence seq 4.
    expect(listSecurityEvents(root).map((event) => [event.seq, event.ns])).toEqual([
      [4, SECURITY_HEAD_REL],
      [3, ledgerFiles()[0] ?? ""],
      [2, "-"],
      [1, "MEMORY.md"],
    ]);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(5);
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 5, count: 5 } });
  });

  test("a torn tail next to a complete-but-invalid line is refused with nothing truncated or rewritten", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const file = ledgerFile();
    const headBefore = readFileSync(headPath(), "utf8");
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    // One COMPLETE line is rewritten without re-hashing (tamper evidence) while
    // a crash artifact sits on the tail: the refusal must write NOTHING, so the
    // torn tail is not truncated either.
    writeFileSync(file, readFileSync(file, "utf8").replace("one", "rewritten") + torn);
    const ledgerBefore = readFileSync(file, "utf8");

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: false, repaired: false, tornTailRepaired: false, event: null, after: null });
    expect(result.error).toContain("chain is broken");
    expect(result.error).toContain("hash mismatch");
    expect(readFileSync(file, "utf8")).toBe(ledgerBefore);
    expect(readFileSync(file, "utf8")).toContain(torn);
    expect(readFileSync(file, "utf8")).toContain("rewritten");
    expect(readFileSync(headPath(), "utf8")).toBe(headBefore);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);
    expect(verifySecurityLedger(root).ok).toBe(false);
  });

  test("a file that is only a torn line is re-baselined from the zero head by the explicit repair", () => {
    const name = `ledger-${new Date().toISOString().slice(0, 7)}.jsonl`;
    mkdirSync(ledgerDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir(), name), '{"v":1,"seq":1,"at":"2026-01-01T00:00:00.000Z","act');
    expect(verifySecurityLedger(root)).toMatchObject({ ok: false, count: 0 });

    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null });
    expect(result.event).toMatchObject({ seq: 1, action: "security.repaired", ns: name, prevHash: SECURITY_LEDGER_GENESIS });
    expect(result.event?.detail).toContain("dropped=");
    expect(result.after).toMatchObject({ ok: true, expected: { seq: 1, count: 1 } });
    expect(listSecurityEvents(root).map((event) => event.seq)).toEqual([1]);
    expect(securityLedgerHead(root)).toMatchObject({ seq: 1, count: 1 });
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 1, checkpoint: { ok: true } });
  });

  test("a torn tail in an older month is truncated and anchored in the newest file", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "current" });
    const future = new Date(Date.now() + 62 * 24 * 60 * 60 * 1000).toISOString();
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "future month", at: future });
    const older = ledgerFiles()[0] ?? "";
    const torn = '{"v":1,"seq":9,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(join(ledgerDir(), older), readFileSync(join(ledgerDir(), older), "utf8") + torn);

    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null });
    expect(result.event).toMatchObject({ seq: 3, action: "security.repaired", ns: older });
    expect(readFileSync(join(ledgerDir(), older), "utf8")).not.toContain(torn);
    // The evidence line is chained into the NEWEST file so lexicographic file
    // order stays chain order, even though the damage was in an older month.
    expect(readFileSync(join(ledgerDir(), ledgerFiles()[1] ?? ""), "utf8")).toContain('"seq":3');
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 3, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
  });

  test("a torn tail next to a count-mismatch head repairs both (tail evidence, then head evidence)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    recordSecurityEvent(root, { action: "notes.revoked", ns: "remember", detail: "three" });
    const name = ledgerFiles()[0] ?? "";
    const file = ledgerFile();
    // A tampered head.count (claims 2 of the 3 events on disk) AND a crash-torn
    // half line in the same store: the repair must truncate the crash artifact
    // first and then anchor the count mismatch, so neither damage is laundered.
    const saved = JSON.parse(readFileSync(headPath(), "utf8")) as Record<string, unknown>;
    saved.count = 2;
    writeFileSync(headPath(), JSON.stringify(saved));
    const torn = '{"v":1,"seq":4,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';
    writeFileSync(file, readFileSync(file, "utf8") + torn);
    const before = verifySecurityLedger(root);
    expect(before.checkpoint).toMatchObject({
      ok: false,
      reason: "count-mismatch",
      expected: { seq: 3, count: 2 },
      actual: { seq: 3, count: 3 },
    });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: "count-mismatch" });
    expect(result.before).toEqual(before.checkpoint);
    expect(result.tornTails).toEqual([{ ns: name, droppedBytes: torn.length, action: "truncated" }]);
    // The tail evidence comes first (seq 4), then the head mismatch (seq 5).
    expect(result.event).toMatchObject({ seq: 5, action: "security.repaired", ns: SECURITY_HEAD_REL });
    expect(result.event?.detail).toContain("reason=count-mismatch");
    expect(result.event?.detail).toContain("prev=seq=3 count=2 hash=");
    expect(result.event?.detail).toContain("expected=seq=3 count=2 hash=");
    expect(result.event?.detail).toContain("actual=seq=3 count=3 hash=");
    expect(listSecurityEvents(root).map((event) => [event.seq, event.ns])).toEqual([
      [5, SECURITY_HEAD_REL],
      [4, name],
      [3, "remember"],
      [2, "-"],
      [1, "MEMORY.md"],
    ]);
    expect(result.after).toMatchObject({ ok: true, expected: { seq: 5, count: 5 } });
    const stored = readFileSync(file, "utf8");
    expect(stored).not.toContain(torn);
    expect(stored.endsWith("\n")).toBe(true);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 5, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 5, count: 5 });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(6);
    expect(verifySecurityLedger(root).checkpoint).toMatchObject({ ok: true, expected: { seq: 6, count: 6 } });
  });

  test("a >64KiB torn tail is truncated by the backward chunked scan, not from the file start", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "two" });
    const name = ledgerFiles()[0] ?? "";
    const file = ledgerFile();
    const intact = readFileSync(file);
    // Half a JSON line larger than one 64KiB backward-scan chunk: the first
    // chunk holds no newline at all, so the scan must keep moving backwards
    // instead of truncating from the file start and losing both events.
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","ns":"x","detail":"'
      + "x".repeat(70 * 1024);
    expect(torn.length).toBeGreaterThan(64 * 1024);
    writeFileSync(file, Buffer.concat([intact, Buffer.from(torn, "utf8")]));
    expect(verifySecurityLedger(root)).toMatchObject({ ok: false, count: 2, checkpoint: { ok: true } });

    const result = repairSecurityLedgerHead(root, { actor: "ops" });
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null });
    expect(result.tornTails).toEqual([{ ns: name, droppedBytes: torn.length, action: "truncated" }]);
    expect(result.event).toMatchObject({ seq: 3, action: "security.repaired", ns: name });
    expect(result.event?.detail).toContain(`dropped=${String(torn.length)}B`);
    // Only the crash artifact is gone: the intact events survive byte-for-byte
    // and the evidence line is chained after them.
    const repaired = readFileSync(file);
    expect(repaired.subarray(0, intact.length).equals(intact)).toBe(true);
    expect(repaired.length).toBeGreaterThan(intact.length);
    expect(repaired[repaired.length - 1]).toBe(0x0a);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 3, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 3, count: 3 });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(4);
  });

  test("multiple files with repairable tails are repaired in one pass, one evidence event per file", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "jan", at: "2026-01-05T00:00:00.000Z" });
    recordSecurityEvent(root, { action: "purge.hard", ns: "-", detail: "feb", at: "2026-02-05T00:00:00.000Z" });
    const seeded = ledgerFiles();
    expect(seeded).toEqual(["ledger-2026-01.jsonl", "ledger-2026-02.jsonl"]);
    const [janName, febName] = seeded;
    if (janName === undefined || febName === undefined) throw new Error("two monthly ledger files expected");
    const janPath = join(ledgerDir(), janName);
    const febPath = join(ledgerDir(), febName);
    // Jan lost only the trailing newline of its COMPLETE event; Feb carries a
    // half-line crash artifact. Both are repairable.
    writeFileSync(janPath, readFileSync(janPath, "utf8").replace(/\n$/, ""));
    const torn = '{"v":1,"seq":3,"at":"2026-01-01T00:00:00.000Z","action":"restore.refused","prevHash":"0';

    // Three-state control: a COMPLETE but invalid tail is tampering, not a crash
    // artifact, so this exact store is refused with the ledger and head
    // byte-identical (the repairable states are not collapsed into "truncate").
    const febIntact = readFileSync(febPath, "utf8");
    writeFileSync(febPath, febIntact + "null");
    const janBefore = readFileSync(janPath, "utf8");
    const headBefore = readFileSync(headPath(), "utf8");
    const refused = repairSecurityLedgerHead(root);
    expect(refused).toMatchObject({ ok: false, repaired: false, tornTailRepaired: false, tornTails: [], event: null });
    expect(refused.error).toContain("does not match the security event shape");
    expect(readFileSync(janPath, "utf8")).toBe(janBefore);
    expect(readFileSync(febPath, "utf8")).toBe(febIntact + "null");
    expect(readFileSync(headPath(), "utf8")).toBe(headBefore);
    expect(listSecurityEvents(root, { action: "security.repaired" })).toHaveLength(0);

    // One repair pass anchors one evidence event per repairable file, oldest
    // file first: the newline-only state is recovered without dropping a byte,
    // the half line is truncated with its dropped byte count.
    writeFileSync(febPath, febIntact + torn);
    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: true, repaired: true, tornTailRepaired: true, reason: null });
    expect(result.tornTails).toEqual([
      { ns: janName, droppedBytes: 0, action: "newline" },
      { ns: febName, droppedBytes: torn.length, action: "truncated" },
    ]);
    const repairs = listSecurityEvents(root, { action: "security.repaired" });
    expect(repairs.map((event) => [event.seq, event.ns])).toEqual([
      [4, febName],
      [3, janName],
    ]);
    expect(repairs[1]?.detail).toContain("dropped=0B");
    expect(repairs[1]?.detail).toContain("newline restored");
    expect(repairs[0]?.detail).toContain(`dropped=${String(torn.length)}B`);
    // The recovered Jan event is kept (never truncated); Feb loses only the torn
    // bytes and both files end cleanly.
    expect(readFileSync(janPath, "utf8")).toBe(janBefore + "\n");
    expect(readFileSync(janPath, "utf8")).toContain('"detail":"jan"');
    expect(readFileSync(febPath, "utf8")).toBe(febIntact);
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 4, checkpoint: { ok: true } });
    expect(securityLedgerHead(root)).toMatchObject({ seq: 4, count: 4 });
    // Idempotent: a second repair is a real no-op, then ordinary appends resume.
    expect(repairSecurityLedgerHead(root)).toMatchObject({ ok: true, repaired: false, tornTailRepaired: false, event: null });
    expect(recordSecurityEvent(root, { action: "history.failed", ns: "purge", detail: "after repair" })?.seq).toBe(5);
  });

  test("a head path that cannot be written refuses after anchoring the event (fail-soft evidence)", () => {
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    const outside = join(root, "outside-head.json");
    writeFileSync(outside, "do-not-touch");
    unlinkSync(headPath());
    symlinkSync(outside, headPath());
    const result = repairSecurityLedgerHead(root);
    expect(result).toMatchObject({ ok: false, repaired: false, after: null });
    expect(result.error).toContain("cannot write the rebuilt security head");
    // The evidence line is anchored even when the head write is fenced; the
    // outside file is never followed, and the corrupt-head reason is kept.
    expect(result.event?.seq).toBe(2);
    expect(result.event?.detail).toContain("reason=head-invalid");
    expect(result.event?.detail).toContain("error=security head checkpoint is not a safe state path");
    expect(readFileSync(outside, "utf8")).toBe("do-not-touch");
    expect(verifySecurityLedger(root)).toMatchObject({ ok: true, count: 2, checkpoint: { reason: "head-invalid" } });
  });

  test("securityLedgerReadError reports an unreadable ledger but not tamper lines", () => {
    expect(securityLedgerReadError(root)).toBeNull();
    recordSecurityEvent(root, { action: "restore.applied", ns: "MEMORY.md", detail: "one" });
    expect(securityLedgerReadError(root)).toBeNull();
    // A complete but invalid line is tamper evidence a reader may skip, not a
    // read error: verify reports it and list still shows the valid events.
    writeFileSync(ledgerFile(), `${readFileSync(ledgerFile(), "utf8")}not-json-at-all\n`);
    expect(securityLedgerReadError(root)).toBeNull();
    // An unreadable ledger directory must not read as an empty ledger.
    rmSync(ledgerDir(), { recursive: true, force: true });
    writeFileSync(ledgerDir(), "not a directory");
    expect(securityLedgerReadError(root)).toContain("security ledger directory is unreadable");
  });
  test("a ledger read error carries a sanitized class only, never the store path (C7 P2-7)", () => {
    rmSync(ledgerDir(), { recursive: true, force: true });
    writeFileSync(ledgerDir(), "not a directory");
    // The status projection copies this string into the model-facing JSON: a
    // raw fs message embeds the absolute store path, so only the class may
    // remain.
    const summary = securityLedgerSummary(root);
    expect(summary.error).toBe("security ledger directory is unreadable: ENOTDIR");
    expect(summary.error ?? "").not.toContain(root);
    expect(summary.error ?? "").not.toContain(tmpdir());
    // The operator CLI guard reads the same sanitized error.
    const readError = securityLedgerReadError(root);
    expect(readError).toBe("security ledger directory is unreadable: ENOTDIR");
    expect(readError ?? "").not.toContain(root);
  });
});

describe("security actions wired into the destructive store paths", () => {
  /** Minimal hard-purge fixture: one stage row + its artifact, cited by a
   *  MEMORY.md block so the purge has a document to rewrite. */
  async function seedPurgeable(rolloutKey: string, citation: boolean): Promise<{ filename: string }> {
    ensureLayout(root);
    const idx = await Index.create(indexDb(root));
    let filename = "";
    try {
      idx.stageUpsert({
        rolloutKey,
        rawMemory: "raw",
        rolloutSummary: "summary body",
        rolloutSlug: rolloutKey.replace(/[^a-zA-Z0-9-]/g, "-"),
        sourceUpdatedAt: new Date().toISOString(),
      });
      filename = idx.stageGet(rolloutKey)?.artifactFilename ?? "";
    } finally {
      idx.close();
    }
    writeWorkspaceText(root, `rollout_summaries/${filename}`, "summary body");
    writeWorkspaceText(
      root,
      "MEMORY.md",
      citation
        ? `# Task Group: t\nscope: t\n\n### rollout_summary_files\n\n- rollout_summaries/${filename}\n`
        : "# Task Group: t\nscope: t\n\n- fact\n",
    );
    return { filename };
  }

  test("purge.hard is mirrored with counts only, never the purged identifier", async () => {
    const { filename } = await seedPurgeable("dsh|s-purge", true);
    const result = await purgeRollout(root, "dsh|s-purge");
    expect(result).not.toBeNull();

    const events = listSecurityEvents(root, { action: "purge.hard" });
    expect(events).toHaveLength(1);
    expect(events[0]?.ns).toBe("-");
    expect(events[0]?.detail).toContain("exports=0");
    expect(events[0]?.detail).toContain("history=1");
    // Hard purge scrubs the rollout identifier from every evidence surface; the
    // ledger follows the same rule (counts only, no rollout key/artifact).
    expect(events[0]?.detail).not.toContain("dsh|s-purge");
    expect(events[0]?.detail).not.toContain(filename);
    expect(verifySecurityLedger(root).ok).toBe(true);
  });

  test("a destructive write whose pre-write snapshot failed is mirrored as history.failed", async () => {
    await seedPurgeable("dsh|s-hist", true);
    // The history ring is unusable: recordPreWriteHistory catches the failure,
    // audits it, and the purge continues (a purge must not wedge on evidence).
    rmSync(join(root, "state", "history"), { recursive: true, force: true });
    writeFileSync(join(root, "state", "history"), "not a directory");
    const result = await purgeRollout(root, "dsh|s-hist");
    expect(result).not.toBeNull();

    const actions = listSecurityEvents(root).map((event) => event.action);
    expect(actions).toContain("history.failed");
    expect(actions).toContain("purge.hard");
    const failed = listSecurityEvents(root, { action: "history.failed" })[0];
    expect(failed?.ns).toBe("purge");
    expect(failed?.detail).toContain("MEMORY.md");
    expect(verifySecurityLedger(root).ok).toBe(true);
  });
});

