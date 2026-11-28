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
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Index } from "../src/core/db.js";
import { openDb, openDbSync } from "../src/core/sqlite.js";
import { migrationSnapshotPath } from "../src/core/paths.js";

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

/** Turn a freshly created store into the state a v11 build would leave behind:
 *  version 11 and none of the v12 objects. */
async function downgradeToV11(): Promise<void> {
  const driver = await openDb(dbPath);
  try {
    driver.exec("DROP TABLE IF EXISTS memory_block_sources");
    driver.exec("DROP TABLE IF EXISTS memory_blocks");
    driver.exec("DROP TABLE IF EXISTS memory_fts");
    driver.run("DELETE FROM meta WHERE key LIKE 'memory_blocks%' OR key = 'schema_version'");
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
    } finally {
      healed.close();
    }
    // No version change was needed, so no rollback image is written.
    expect(snapshotFiles(dir)).toHaveLength(snapsBefore);
  });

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
});
