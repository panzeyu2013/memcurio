/**
 * Security ledger (round-3 review G4 / P2-2): append-only, hash-chained JSONL
 * evidence for the security decisions that must survive the bounded audit
 * window. These tests cover the chain itself (link/hash/seq), tamper detection,
 * monthly files, 0700/0600 permissions, the fail-soft write contract, and the
 * headline property: a 20k audit prune cannot erase a security event.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Index } from "../src/core/db.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { purgeRollout } from "../src/core/purge.js";
import { writeWorkspaceText } from "../src/core/workspace.js";
import {
  listSecurityEvents,
  recordSecurityEvent,
  SECURITY_EVENT_ACTIONS,
  SECURITY_LEDGER_DIR,
  SECURITY_LEDGER_GENESIS,
  securityLedgerSummary,
  verifySecurityLedger,
} from "../src/core/security-ledger.js";
import type { SecurityEvent } from "../src/core/security-ledger.js";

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
    expect(securityLedgerSummary(root)).toEqual({ count: 0, last: null, chainOk: true, files: 0 });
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

