/**
 * Schema v12 migration (Track B/B3).
 *
 * The invariants under test are the ones the plan's gate names:
 * - a v11 store is snapshotted into state/snap/pre-v12-<ts>.sqlite BEFORE any
 *   v12 object exists, and the copy is a healthy, openable pre-v12 database;
 * - the migration is idempotent (reopen creates no second snapshot) and a
 *   downgraded/re-upgraded store self-heals instead of losing data;
 * - a snapshot failure ABORTS the migration: the store stays at v11 and the old
 *   build can still open it (no snapshot, no version bump).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryBlocksToken, parseMemoryBlocks } from "../src/core/capacity.js";
import { Index, migrationTestSeam } from "../src/core/db.js";
import { ensureLayout, migrationLockPath, migrationSnapshotPath } from "../src/core/paths.js";
import { ensureSearchIndex } from "../src/core/search-index.js";
import { openDb, openDbSync } from "../src/core/sqlite.js";
import { writeWorkspaceText } from "../src/core/workspace.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mig-v12-"));
  dbPath = join(dir, "index.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function snapshotFiles(root: string): string[] {
  const snapDir = join(root, "state", "snap");
  if (!existsSync(snapDir)) return [];
  return readdirSync(snapDir).filter((name) => name.endsWith(".sqlite")).sort();
}

const DB_MODULE = join(import.meta.dir, "..", "src", "core", "db.ts");

async function waitForPath(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timeout waiting for ${path}`);
}

/** Child process that first-opens the store at a synchronized instant. The
 *  ready/go handshake makes both children enter Index.create together even when
 *  process startup is slow, so the race is real instead of serialized. */
function migrationChildScript(readyPath: string, goPath: string): string {
  const q = JSON.stringify;
  return [
    `const { existsSync, writeFileSync } = await import("node:fs");`,
    `const { Index } = await import(${q(DB_MODULE)});`,
    `writeFileSync(${q(readyPath)}, "ready");`,
    "const spin = new Int32Array(new SharedArrayBuffer(4));",
    `while (!existsSync(${q(goPath)})) { Atomics.wait(spin, 0, 0, 2); }`,
    "try {",
    `  const idx = await Index.create(${q(dbPath)});`,
    '  const version = idx.metaGet("schema_version");',
    "  idx.close();",
    "  console.log(JSON.stringify({ ok: true, version }));",
    "} catch (err) {",
    "  console.log(JSON.stringify({ ok: false, error: String(err instanceof Error ? err.message : err) }));",
    "}",
  ].join("\n");
}

/** Turn a freshly created store into the state a v11 build would leave behind:
 *  version 11 and none of the v12 objects. */
async function downgradeToV11(): Promise<void> {
  const driver = await openDb(dbPath);
  try {
    driver.exec("DROP TABLE IF EXISTS memory_block_sources");
    driver.exec("DROP TABLE IF EXISTS memory_blocks");
    driver.exec("DROP TABLE IF EXISTS memory_fts");
    driver.run("DELETE FROM meta WHERE key LIKE 'memory_blocks%' OR key IN ('memory_fts_meta', 'schema_version')");
    driver.run("INSERT INTO meta(key, value) VALUES ('schema_version', '11')");
  } finally {
    driver.close();
  }
}

describe("v11 -> v12 migration", () => {
  test("snapshots the pre-v12 store, then creates the v12 objects and bumps the version", async () => {
    const seed = await Index.create(dbPath);
    try {
      seed.stageUpsert({
        rolloutKey: "test|s1",
        rawMemory: "raw",
        rolloutSummary: "summary",
        rolloutSlug: "proj",
        sourceUpdatedAt: new Date().toISOString(),
      });
      seed.noteAdd({ id: "n1", filename: "note.md", kind: "remember", content: "fact", createdAt: new Date().toISOString() });
    } finally {
      seed.close();
    }
    await downgradeToV11();
    expect(snapshotFiles(dir)).toEqual([]);

    const idx = await Index.create(dbPath);
    try {
      expect(idx.metaGet("schema_version")).toBe("12");
      const tables = idx.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name);
      expect(tables).toContain("memory_blocks");
      expect(tables).toContain("memory_block_sources");
      expect(tables).toContain("memory_fts");
      // The seeded pre-v12 data survived the migration.
      expect(idx.stageGet("test|s1")).toBeDefined();
      expect(idx.noteGet("n1")).toBeDefined();
    } finally {
      idx.close();
    }

    // Exactly one snapshot, and it IS the pre-v12 database: it has the seeded
    // rows but none of the v12 tables (the copy is taken before the DDL).
    const snaps = snapshotFiles(dir);
    expect(snaps).toHaveLength(1);
    const snapPath = join(dir, "state", "snap", snaps[0] as string);
    // The snapshot carries the same rollout bodies as the store: owner-only.
    expect(statSync(snapPath).mode & 0o777).toBe(0o600);
    const snap = openDbSync(snapPath, true);
    try {
      expect(snap.get<{ integrity_check: string }>("PRAGMA integrity_check")?.integrity_check).toBe("ok");
      expect(snap.get<{ c: number }>("SELECT COUNT(*) AS c FROM stage1_outputs")?.c).toBe(1);
      expect(snap.get<{ c: number }>("SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('memory_blocks', 'memory_fts')")?.c).toBe(0);
      expect(snap.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("11");
    } finally {
      snap.close();
    }
  });

  test("a fresh store creates no snapshot and starts at v12", async () => {
    const idx = await Index.create(dbPath);
    try {
      expect(idx.metaGet("schema_version")).toBe("12");
    } finally {
      idx.close();
    }
    // Nothing pre-existed, so there is nothing to roll back to.
    expect(existsSync(join(dir, "state"))).toBe(false);
  });

  test("reopening a migrated store is idempotent: no second snapshot", async () => {
    const first = await Index.create(dbPath);
    first.close();
    await downgradeToV11();
    const migrated = await Index.create(dbPath);
    migrated.close();
    expect(snapshotFiles(dir)).toHaveLength(1);
    const again = await Index.create(dbPath);
    try {
      expect(again.metaGet("schema_version")).toBe("12");
    } finally {
      again.close();
    }
    expect(snapshotFiles(dir)).toHaveLength(1);
  });

  test("a downgraded v12 store re-upgrades by recreating the missing v12 objects", async () => {
    const seed = await Index.create(dbPath);
    try {
      seed.stageUpsert({
        rolloutKey: "test|keep",
        rawMemory: "raw",
        rolloutSummary: "summary",
        rolloutSlug: "keep",
        sourceUpdatedAt: new Date().toISOString(),
      });
    } finally {
      seed.close();
    }
    // Simulate an older build that never knew the v12 objects and rewrote the
    // version: the tables are dropped but the database is otherwise intact.
    await downgradeToV11();
    const upgraded = await Index.create(dbPath);
    try {
      expect(upgraded.metaGet("schema_version")).toBe("12");
      const tables = upgraded.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name);
      expect(tables).toContain("memory_blocks");
      expect(tables).toContain("memory_fts");
      expect(upgraded.stageGet("test|keep")).toBeDefined();
    } finally {
      upgraded.close();
    }
  });

  test("a v12 store that lost a v12 object self-heals on open without a new snapshot", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const driver = await openDb(dbPath);
    try {
      driver.exec("DROP TABLE memory_block_sources");
      driver.exec("DROP TABLE memory_blocks");
    } finally {
      driver.close();
    }
    const snapsBefore = snapshotFiles(dir).length;
    const healed = await Index.create(dbPath);
    try {
      const tables = healed.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name);
      expect(tables).toContain("memory_blocks");
      expect(tables).toContain("memory_block_sources");
      // The repair runs under the SAME cross-process lock as the v11 migration
      // and records one bounded audit row naming the recreated objects + lock.
      const repairs = healed.auditRecent(20).filter((row) => String(row.action) === "migration.v12_repair");
      expect(repairs).toHaveLength(1);
      expect(String(repairs[0]?.detail)).toContain("recreated=");
      expect(String(repairs[0]?.detail)).toContain("memory_block_sources");
      expect(String(repairs[0]?.detail)).toContain("lock=state/migration.lock");
    } finally {
      healed.close();
    }
    // No version change was needed, so no rollback image is written.
    expect(snapshotFiles(dir)).toHaveLength(snapsBefore);
    // The lock is released after the repair (a leftover would block later opens).
    expect(existsSync(migrationLockPath(dir))).toBe(false);
    // A second open is a no-op: the repair is not re-run.
    const reopened = await Index.create(dbPath);
    try {
      expect(reopened.auditRecent(20).filter((row) => String(row.action) === "migration.v12_repair")).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  test("a v12 self-heal waits on a live migration lock before it repairs (R4V-P2)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const raw = await openDb(dbPath);
    try {
      raw.exec("DROP TABLE memory_fts");
    } finally {
      raw.close();
    }
    // A live holder: the parent's own pid is alive, so the lock is never stale.
    const lockPath = migrationLockPath(dir);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const goPath = join(dir, "heal-lock-go");
    writeFileSync(goPath, "go"); // no start barrier: the child opens immediately
    const readyPath = join(dir, "heal-lock-ready");
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", migrationChildScript(readyPath, goPath)],
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      await waitForPath(readyPath, 20_000);
      // The child is at Index.create now. If the heal path did NOT take the
      // migration lock it would recreate memory_fts within a few ms and exit;
      // blocking here is the proof that the repair honors a live holder.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      unlinkSync(lockPath);
      const code = await child.exited;
      const stdout = child.stdout === undefined ? "" : await new Response(child.stdout).text();
      const stderr = child.stderr === undefined ? "" : await new Response(child.stderr).text();
      if (code !== 0) {
        throw new Error(`self-heal child failed (${String(code)}): ${stderr}`);
      }
      const report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { ok: boolean; version?: string };
      expect(report.ok).toBe(true);
      expect(report.version).toBe("12");
    } finally {
      child.kill();
      await child.exited.catch(() => undefined);
    }
    const healed = await Index.create(dbPath);
    try {
      expect(
        healed.driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name = 'memory_fts'"),
      ).toHaveLength(1);
      expect(healed.auditRecent(20).filter((row) => String(row.action) === "migration.v12_repair")).toHaveLength(1);
    } finally {
      healed.close();
    }
    expect(existsSync(migrationLockPath(dir))).toBe(false);
  }, 30_000);

  test("a healthy v12 open takes no migration lock (a live foreign lock is left alone)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const lockPath = migrationLockPath(dir);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const started = Date.now();
    const healthy = await Index.create(dbPath);
    try {
      expect(healthy.metaGet("schema_version")).toBe("12");
    } finally {
      healthy.close();
    }
    // The complete-store fast path must not contend for (or steal) the lock: a
    // wait here would mean every ordinary open pays the migration critical
    // section. The foreign holder's file is untouched.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(lockPath)).toBe(true);
    unlinkSync(lockPath);
  }, 30_000);

  test("a healthy v12 open takes no write transaction: a live writer does not block it (P1-1)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const writer = await openDb(dbPath);
    try {
      // A held write lock is the observable form of "this open took no write
      // transaction": the old unconditional addMissingColumns(ad_hoc_notes) did
      // BEGIN IMMEDIATE on EVERY open, so with a live writer it spent the full
      // 20s write budget and then failed the open (the read faces degraded after
      // two budgets because the failure audit wrote too). A read-only schema
      // precheck must let a complete store open without touching the write lock.
      writer.exec("BEGIN IMMEDIATE");
      const started = Date.now();
      const opened = await Index.create(dbPath);
      const elapsed = Date.now() - started;
      try {
        expect(opened.metaGet("schema_version")).toBe("12");
        // Well under WRITE_BUSY_TIMEOUT_MS (20s); the only bounded wait left is
        // the connection's best-effort WAL checkpoint (100ms).
        expect(elapsed).toBeLessThan(2_000);
      } finally {
        opened.close();
      }
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // the open never joined the transaction; nothing to roll back
      }
      writer.close();
    }
  }, 30_000);

  test("a v12 self-heal discovered after the lock-free pre-filter re-runs under the migration lock (P2-5)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const lockPath = migrationLockPath(dir);
    // Simulate a concurrent external DROP landing between migrate()'s lock-free
    // pre-filter and migrateSchema's authoritative probe. The real window is
    // microseconds wide and unobservable from a test, so the seam stands in for
    // the other process: the first (lock-free) pass drops memory_fts, the
    // re-run must hold the migration lock.
    const calls: Array<{ lockHeld: boolean; lockExists: boolean }> = [];
    migrationTestSeam.beforeV12RepairProbe = (driver, context) => {
      calls.push({ lockHeld: context.lockHeld, lockExists: existsSync(lockPath) });
      if (!context.lockHeld) {
        driver.exec("DROP TABLE memory_fts");
      }
    };
    const healed = await Index.create(dbPath).finally(() => {
      migrationTestSeam.beforeV12RepairProbe = undefined;
    });
    try {
      // Pass 1 saw the store healthy (lock-free pre-filter) and only noticed the
      // drop at the probe. It must NOT repair there: the sentinel re-runs the
      // whole pass with lockHeld=true, and the lock file is visibly held during
      // that pass.
      expect(calls).toEqual([
        { lockHeld: false, lockExists: false },
        { lockHeld: true, lockExists: true },
      ]);
      expect(
        healed.driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name = 'memory_fts'"),
      ).toHaveLength(1);
      const repairs = healed.auditRecent(20).filter((row) => String(row.action) === "migration.v12_repair");
      expect(repairs).toHaveLength(1);
      expect(String(repairs[0]?.detail)).toContain("recreated=memory_fts");
      // The detail only claims the lock because that repair pass held it.
      expect(String(repairs[0]?.detail)).toContain("lock=state/migration.lock");
      // The tripped sentinel is not a failed migration: no failure audit row.
      expect(healed.auditRecent(20).filter((row) => String(row.action) === "migration.failed")).toHaveLength(0);
    } finally {
      healed.close();
    }
    // The re-run released the lock and took no rollback image (additive repair).
    expect(existsSync(lockPath)).toBe(false);
    expect(snapshotFiles(dir)).toHaveLength(0);
  });

  test("two processes opening a v12 store that lost memory_fts repair it exactly once (R4V-P2)", async () => {
    const seed = await Index.create(dbPath);
    try {
      seed.stageUpsert({
        rolloutKey: "test|heal-race",
        rawMemory: "raw",
        rolloutSummary: "summary",
        rolloutSlug: "heal",
        sourceUpdatedAt: new Date().toISOString(),
      });
    } finally {
      seed.close();
    }
    const raw = await openDb(dbPath);
    try {
      raw.exec("DROP TABLE memory_fts");
    } finally {
      raw.close();
    }
    const goPath = join(dir, "heal-race-go");
    const children = ["a", "b"].map((tag) => {
      const readyPath = join(dir, `heal-race-ready-${tag}`);
      return {
        readyPath,
        child: Bun.spawn({
          cmd: [process.execPath, "-e", migrationChildScript(readyPath, goPath)],
          stdout: "pipe",
          stderr: "pipe",
        }),
      };
    });
    try {
      await Promise.all(children.map(({ readyPath }) => waitForPath(readyPath, 20_000)));
      writeFileSync(goPath, "go");
      const reports = await Promise.all(
        children.map(async ({ child }) => {
          const code = await child.exited;
          const stdout = child.stdout === undefined ? "" : await new Response(child.stdout).text();
          const stderr = child.stderr === undefined ? "" : await new Response(child.stderr).text();
          if (code !== 0) {
            throw new Error(`heal child failed (${String(code)}): ${stderr}`);
          }
          return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { ok: boolean; version?: string };
        }),
      );
      for (const report of reports) {
        expect(report.ok).toBe(true);
        expect(report.version).toBe("12");
      }
    } finally {
      for (const { child } of children) {
        child.kill();
      }
      await Promise.all(children.map(({ child }) => child.exited.catch(() => undefined)));
    }
    const healed = await Index.create(dbPath);
    try {
      // Only ONE process may rotate the derived meta + recreate the objects; a
      // second healer that re-cleared the meta after the winner would be a
      // regression (the loser must observe the committed repair under the lock).
      expect(healed.auditRecent(20).filter((row) => String(row.action) === "migration.v12_repair")).toHaveLength(1);
      expect(healed.driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name = 'memory_fts'")).toHaveLength(1);
      expect(healed.memoryFtsCount()).toBe(0);
      expect(healed.driver.get<{ integrity_check: string }>("PRAGMA integrity_check")?.integrity_check).toBe("ok");
      expect(healed.stageGet("test|heal-race")).toBeDefined();
    } finally {
      healed.close();
    }
    expect(existsSync(migrationLockPath(dir))).toBe(false);
    // A v12 store needs no rollback image: the repair is additive.
    expect(snapshotFiles(dir)).toEqual([]);
  }, 60_000);

  test("legacy v11 ad_hoc_notes without provenance columns gets them ALTERed", async () => {
    const legacy = await openDb(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE ad_hoc_notes(
          id TEXT PRIMARY KEY, filename TEXT NOT NULL, kind TEXT NOT NULL,
          content TEXT NOT NULL, created_at TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO meta(key, value) VALUES ('schema_version', '11');
        INSERT INTO ad_hoc_notes(id, filename, kind, content, created_at, applied)
          VALUES ('legacy', 'legacy.md', 'remember', 'old fact', '2025-01-01T00:00:00.000Z', 0);
      `);
    } finally {
      legacy.close();
    }
    const idx = await Index.create(dbPath);
    try {
      const columns = idx.driver.all<{ name: string }>("PRAGMA table_info(ad_hoc_notes)").map((row) => row.name);
      expect(columns).toContain("session_id");
      expect(columns).toContain("origin");
      expect(columns).toContain("revoked_at");
      const legacyRow = idx.noteGet("legacy");
      expect(legacyRow?.sessionId).toBeNull();
      expect(legacyRow?.origin).toBeNull();
      expect(legacyRow?.revokedAt).toBeNull();
      expect(idx.metaGet("schema_version")).toBe("12");
    } finally {
      idx.close();
    }
    expect(snapshotFiles(dir)).toHaveLength(1);
  });

  test("a snapshot failure aborts the migration and leaves the store at v11", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    await downgradeToV11();
    // An unsafe state/ tree is exactly what the fence exists for: the snapshot
    // would be written through the symlink (outside the store), so the
    // migration must refuse BEFORE touching the schema.
    const outside = mkdtempSync(join(tmpdir(), "mig-v12-outside-"));
    try {
      symlinkSync(outside, join(dir, "state"));
      await expect(Index.create(dbPath)).rejects.toThrow(/state path|symlink/i);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    const driver = await openDb(dbPath);
    try {
      expect(driver.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("11");
      const tables = driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
      expect(tables).not.toContain("memory_blocks");
    } finally {
      driver.close();
    }
  });

  test("the snapshot path is fenced inside the store", () => {
    const stamp = "2026-01-02T03-04-05-000Z";
    const path = migrationSnapshotPath(dir, stamp);
    expect(path.startsWith(`${join(dir, "state", "snap")}/`)).toBe(true);
    expect(path.endsWith(`pre-v12-${stamp}.sqlite`)).toBe(true);
    // A stamp cannot smuggle in a path component.
    const smuggled = migrationSnapshotPath(dir, "../../escape");
    expect(smuggled.startsWith(`${join(dir, "state", "snap")}/`)).toBe(true);
    expect(smuggled.includes("..")).toBe(false);
  });

  test("a self-heal invalidates the derived block/FTS meta instead of leaving a fresh empty mirror (R4V-1)", async () => {
    const content = "# Task Group: live\nscope: test\n\n- fact\n\n### rollout_summary_files\n\n- rollout_summaries/rollout-cited.md\n";
    const seed = await Index.create(dbPath);
    try {
      seed.withTransaction(() => {
        seed.blocksReplace(parseMemoryBlocks(content), {
          syncedAt: new Date().toISOString(),
          contentHash: memoryBlocksToken(content),
        });
        seed.metaSet(
          "memory_fts_meta",
          JSON.stringify({ revision: "stale", lineCount: 3, rows: 2, builtAt: new Date().toISOString(), skipped: [] }),
        );
      });
      expect(seed.memoryBlocksContentHash()).toBe(memoryBlocksToken(content));
    } finally {
      seed.close();
    }
    const raw = await openDb(dbPath);
    try {
      raw.exec("DROP TABLE memory_block_sources");
      raw.exec("DROP TABLE memory_blocks");
      raw.exec("DROP TABLE memory_fts");
    } finally {
      raw.close();
    }
    const healed = await Index.create(dbPath);
    try {
      // The token described a mirror that no longer exists. Keeping it would
      // make "fresh" report an EMPTY citation set (every citation loses its
      // retention protection) and freeze the FTS rebuild as up to date.
      expect(healed.memoryBlocksContentHash()).toBeUndefined();
      expect(healed.memoryBlocksSyncedAt()).toBeUndefined();
      expect(healed.memoryBlocksCount()).toBe(0);
      expect(healed.metaGet("memory_fts_meta")).toBeUndefined();
      const tables = healed.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name);
      for (const table of ["memory_blocks", "memory_block_sources", "memory_fts"]) {
        expect(tables).toContain(table);
      }
    } finally {
      healed.close();
    }
  });

  test("a dropped memory_fts is rebuilt by the next refresh instead of staying empty-but-current (R4V-1)", async () => {
    ensureLayout(dir);
    writeWorkspaceText(dir, "MEMORY.md", "# Task Group: search\nscope: test\n\n- durable fact about sqlite indexing\n");
    const first = await ensureSearchIndex(dir);
    expect(first.rebuilt).toBe(true);
    expect(first.meta.rows).toBeGreaterThan(0);
    const raw = await openDb(dbPath);
    try {
      raw.exec("DROP TABLE memory_fts");
    } finally {
      raw.close();
    }
    const second = await ensureSearchIndex(dir);
    expect(second.rebuilt).toBe(true);
    expect(second.meta.rows).toBe(first.meta.rows);
    const idx = await Index.create(dbPath);
    try {
      expect(idx.memoryFtsCount()).toBe(second.meta.rows);
      expect(idx.memoryFtsSearch("durable", 10).length).toBeGreaterThan(0);
    } finally {
      idx.close();
    }
  });

  test("an aborted migration removes its snapshot and audits every failure (R4V-P1)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    const driver = await openDb(dbPath);
    try {
      driver.exec("DROP TABLE memory_block_sources");
      driver.exec("DROP TABLE memory_blocks");
      driver.exec("DROP TABLE memory_fts");
      // Right NAME, wrong shape: creating the v12 indexes then fails AFTER the
      // snapshot was written, which is exactly the accumulation path under retry.
      driver.exec("CREATE TABLE memory_blocks(block_id TEXT PRIMARY KEY)");
      driver.run("DELETE FROM meta WHERE key LIKE 'memory_blocks%' OR key IN ('memory_fts_meta', 'schema_version')");
      driver.run("INSERT INTO meta(key, value) VALUES ('schema_version', '11')");
    } finally {
      driver.close();
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await expect(Index.create(dbPath)).rejects.toThrow(/deleted_at/);
      expect(snapshotFiles(dir)).toEqual([]);
    }
    const verify = await openDb(dbPath);
    try {
      expect(verify.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("11");
      expect(verify.get<{ c: number }>("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'memory_fts'")?.c).toBe(0);
      expect(verify.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit WHERE action = 'migration.failed'")?.c).toBe(3);
    } finally {
      verify.close();
    }
  });

  test("snapshot retention keeps only the newest images (R4V-P1)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    await downgradeToV11();
    const snapDir = join(dir, "state", "snap");
    mkdirSync(snapDir, { recursive: true });
    for (let index = 1; index <= 5; index += 1) {
      const path = join(snapDir, `pre-v12-old-${String(index)}.sqlite`);
      writeFileSync(path, "dummy");
      utimesSync(path, new Date(2020, 0, index), new Date(2020, 0, index));
    }
    const migrated = await Index.create(dbPath);
    try {
      expect(migrated.metaGet("schema_version")).toBe("12");
      expect(migrated.auditRecent(10).map((row) => String(row.action))).toContain("migration.v12");
    } finally {
      migrated.close();
    }
    const snaps = snapshotFiles(dir);
    expect(snaps).toHaveLength(3);
    expect(snaps).toContain("pre-v12-old-5.sqlite");
    expect(snaps).toContain("pre-v12-old-4.sqlite");
    expect(snaps.some((name) => !name.startsWith("pre-v12-old-"))).toBe(true);
  });

  test("a migration lock left by a dead process is stolen instead of blocking the open (R4V-3)", async () => {
    const seed = await Index.create(dbPath);
    seed.close();
    await downgradeToV11();
    const lockPath = migrationLockPath(dir);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, at: new Date().toISOString() }));
    const healed = await Index.create(dbPath);
    try {
      expect(healed.metaGet("schema_version")).toBe("12");
    } finally {
      healed.close();
    }
    expect(existsSync(lockPath)).toBe(false);
    expect(snapshotFiles(dir)).toHaveLength(1);
  });

  test("two processes first-opening the same v11 store both migrate and leave one pre-v12 snapshot (R4V-3)", async () => {
    const seed = await Index.create(dbPath);
    try {
      seed.stageUpsert({
        rolloutKey: "test|race",
        rawMemory: "raw",
        rolloutSummary: "summary",
        rolloutSlug: "race",
        sourceUpdatedAt: new Date().toISOString(),
      });
    } finally {
      seed.close();
    }
    for (let round = 1; round <= 2; round += 1) {
      await downgradeToV11();
      const goPath = join(dir, `race-go-${String(round)}`);
      const children = ["a", "b"].map((tag) => {
        const readyPath = join(dir, `race-ready-${String(round)}-${tag}`);
        return {
          readyPath,
          child: Bun.spawn({
            cmd: [process.execPath, "-e", migrationChildScript(readyPath, goPath)],
            stdout: "pipe",
            stderr: "pipe",
          }),
        };
      });
      try {
        await Promise.all(children.map(({ readyPath }) => waitForPath(readyPath, 20_000)));
        writeFileSync(goPath, "go");
        const reports = await Promise.all(
          children.map(async ({ child }) => {
            const code = await child.exited;
            const stdout = child.stdout === undefined ? "" : await new Response(child.stdout).text();
            const stderr = child.stderr === undefined ? "" : await new Response(child.stderr).text();
            if (code !== 0) {
              throw new Error(`migration child failed (${String(code)}): ${stderr}`);
            }
            const lastLine = stdout.trim().split("\n").at(-1) ?? "";
            return JSON.parse(lastLine) as { ok: boolean; version?: string; error?: string };
          }),
        );
        for (const report of reports) {
          expect(report.ok).toBe(true);
          expect(report.version).toBe("12");
        }
        expect(snapshotFiles(dir)).toHaveLength(round);
      } finally {
        for (const { child } of children) {
          child.kill();
        }
        await Promise.all(children.map(({ child }) => child.exited.catch(() => undefined)));
      }
    }
    // Every surviving image is a TRUE pre-v12 database, taken before the DDL by
    // the one process that won the migration lock.
    for (const name of snapshotFiles(dir)) {
      const snapshot = openDbSync(join(dir, "state", "snap", name), true);
      try {
        expect(snapshot.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("11");
        expect(
          snapshot.get<{ c: number }>("SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('memory_blocks', 'memory_fts')")?.c,
        ).toBe(0);
        expect(snapshot.get<{ c: number }>("SELECT COUNT(*) AS c FROM stage1_outputs")?.c).toBe(1);
      } finally {
        snapshot.close();
      }
    }
  }, 60_000);
});
