import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Index, addMissingColumns, isPendingNote } from "../src/core/db.js";
import { artifactFilenameForId, artifactIdForRolloutKey } from "../src/core/artifacts.js";
import { memoryBlocksToken, parseMemoryBlocks } from "../src/core/capacity.js";
import { openDb } from "../src/core/sqlite.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daysAgo } from "./support/clock.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "db-"));
  dbPath = join(dir, "index.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stage = {
  rolloutKey: "test|s1",
  rawMemory: "raw",
  rolloutSummary: "summary",
  rolloutSlug: "proj-setup",
  sourceUpdatedAt: daysAgo(1),
};

describe("Index schema v12", () => {
  test("create migrates legacy stores and sets schema_version 12", async () => {
    // Simulate a legacy v4 store with the old tables.
    const driver = await openDb(dbPath);
    try {
      driver.exec(`
        CREATE TABLE entries(entry_id TEXT PRIMARY KEY, ns TEXT, kind TEXT, content TEXT, created_at TEXT, last_used_at TEXT, use_count INTEGER DEFAULT 0, value_score REAL DEFAULT 1.0, status TEXT DEFAULT 'active', pinned INTEGER DEFAULT 0);
        CREATE TABLE contradictions(entry_a TEXT, entry_b TEXT, detected_at TEXT, resolved INTEGER DEFAULT 0, reason TEXT);
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO meta(key, value) VALUES ('schema_version', '4');
      `);
    } finally {
      driver.close();
    }
    const idx = await Index.create(dbPath);
    try {
      const schema = idx.driver.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
      expect(schema?.value).toBe("12");
      const legacy = idx.driver.get<{ c: number }>(
        "SELECT count(*) AS c FROM sqlite_master WHERE name IN ('entries', 'fts', 'contradictions')",
      );
      expect(legacy?.c).toBe(0);
    } finally {
      idx.close();
    }
  });

  test("migration ALTERs tolerate a concurrent first open and roll back as a batch", async () => {
    const driverA = await openDb(dbPath);
    const driverB = await openDb(dbPath);
    try {
      driverA.exec("CREATE TABLE stage1_outputs(rollout_key TEXT PRIMARY KEY, raw_memory TEXT NOT NULL)");
      const columns = [
        { name: "artifact_id", ddl: "ALTER TABLE stage1_outputs ADD COLUMN artifact_id TEXT" },
        { name: "artifact_filename", ddl: "ALTER TABLE stage1_outputs ADD COLUMN artifact_filename TEXT" },
      ];
      // Both snapshots were taken before either ALTER: the second batch must
      // re-read the schema inside its transaction and skip, instead of failing
      // Index.create with "duplicate column name".
      addMissingColumns(driverA, "stage1_outputs", columns);
      expect(() => addMissingColumns(driverB, "stage1_outputs", columns)).not.toThrow();
      const names = driverB.all<{ name: string }>("PRAGMA table_info(stage1_outputs)").map((r) => r.name);
      expect(names).toContain("artifact_id");
      expect(names).toContain("artifact_filename");
      // A failing ALTER rolls the whole batch back: no partial schema.
      expect(() =>
        addMissingColumns(driverB, "stage1_outputs", [
          { name: "checkpoint_rank", ddl: "ALTER TABLE stage1_outputs ADD COLUMN checkpoint_rank INTEGER NOT NULL DEFAULT 0" },
          { name: "broken", ddl: "ALTER TABLE stage1_outputs ADD NOT A COLUMN" },
        ]),
      ).toThrow();
      const after = driverB.all<{ name: string }>("PRAGMA table_info(stage1_outputs)").map((r) => r.name);
      expect(after).not.toContain("checkpoint_rank");
      expect(after).not.toContain("broken");
    } finally {
      driverA.close();
      driverB.close();
    }
  });

  test("addMissingColumns with nothing missing takes no write transaction (P1-1)", async () => {
    const driverA = await openDb(dbPath);
    const driverB = await openDb(dbPath);
    try {
      driverA.exec("CREATE TABLE t(a TEXT)");
      const columns = [{ name: "a", ddl: "ALTER TABLE t ADD COLUMN a TEXT" }];
      // Hold the write lock on a second connection. The old shape opened
      // BEGIN IMMEDIATE before reading the schema, so this call would spend the
      // whole 20s write budget and then throw SQLITE_BUSY on a store that needs
      // no ALTER at all.
      driverB.exec("BEGIN IMMEDIATE");
      const started = Date.now();
      expect(() => addMissingColumns(driverA, "t", columns)).not.toThrow();
      expect(Date.now() - started).toBeLessThan(2_000);
      // The table is untouched and the writer's lock was never joined.
      expect(driverA.all<{ name: string }>("PRAGMA table_info(t)").map((row) => row.name)).toEqual(["a"]);
      driverB.exec("ROLLBACK");
    } finally {
      driverA.close();
      driverB.close();
    }
  }, 30_000);

  test("base tables exist", async () => {
    const idx = await Index.create(dbPath);
    try {
      const names = idx.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((r) => r.name);
      for (const t of ["stage1_outputs", "ad_hoc_notes", "sessions", "audit", "meta", "extraction_jobs", "consolidation_leases"]) {
        expect(names).toContain(t);
      }
    } finally {
      idx.close();
    }
  });

  test("v9 upgrades repair Codex jobs that were defaulted to HTTP", async () => {
    const initial = await Index.create(dbPath);
    try {
      initial.extractionEnqueue({
        idempotencyKey: "legacy-codex",
        host: "codex",
        provider: "http",
        sessionId: "legacy-codex-session",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:legacy-codex",
        contentHash: "legacy-codex",
        snapshotJson: JSON.stringify({ sessionId: "legacy-codex-session" }),
      });
      initial.extractionEnqueue({
        idempotencyKey: "legacy-opencode",
        host: "opencode",
        provider: "http",
        sessionId: "legacy-opencode-session",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:legacy-opencode",
        contentHash: "legacy-opencode",
        snapshotJson: JSON.stringify({ sessionId: "legacy-opencode-session" }),
      });
      initial.metaSet("schema_version", "9");
    } finally {
      initial.close();
    }

    const migrated = await Index.create(dbPath);
    try {
      expect(migrated.metaGet("schema_version")).toBe("12");
      expect(migrated.extractionList().map((job) => [job.host, job.provider])).toEqual([
        ["codex", "codex-exec"],
        ["opencode", "http"],
      ]);
      expect(migrated.extractionClaim("codex-exec")?.sessionId).toBe("legacy-codex-session");
    } finally {
      migrated.close();
    }
  });

  test("v8 upgrades backfill provider by host before workers claim", async () => {
    const initial = await Index.create(dbPath);
    try {
      for (const [host, id] of [["codex", "v8-codex"], ["opencode", "v8-opencode"]] as const) {
        initial.extractionEnqueue({
          idempotencyKey: id,
          host,
          provider: "http",
          sessionId: id,
          sourceEvent: host === "codex" ? "session_end" : "idle",
          workdir: "/tmp/proj",
          evidenceRef: `sha256:${id}`,
          contentHash: id,
          snapshotJson: JSON.stringify({ sessionId: id }),
        });
      }
    } finally {
      initial.close();
    }
    const legacy = await openDb(dbPath);
    try {
      legacy.exec("DROP INDEX IF EXISTS idx_extraction_jobs_ready");
      legacy.exec("DROP INDEX IF EXISTS idx_extraction_jobs_ready_provider");
      legacy.exec("ALTER TABLE extraction_jobs DROP COLUMN provider");
      legacy.exec("ALTER TABLE extraction_jobs DROP COLUMN claim_token");
      legacy.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '8')");
    } finally {
      legacy.close();
    }

    const migrated = await Index.create(dbPath);
    try {
      expect(migrated.metaGet("schema_version")).toBe("12");
      expect(migrated.extractionList().map((job) => [job.host, job.provider])).toEqual([
        ["codex", "codex-exec"],
        ["opencode", "http"],
      ]);
      expect(migrated.extractionClaim("codex-exec")?.sessionId).toBe("v8-codex");
    } finally {
      migrated.close();
    }
  });

  test("structural repair at v10 restores artifact columns without downgrading metadata", async () => {
    const initial = await Index.create(dbPath);
    try {
      initial.stageUpsert(stage);
    } finally {
      initial.close();
    }
    const damaged = await openDb(dbPath);
    try {
      damaged.exec("DROP INDEX IF EXISTS idx_stage1_artifact_id");
      damaged.exec("DROP INDEX IF EXISTS idx_stage1_artifact_filename");
      damaged.exec("ALTER TABLE stage1_outputs DROP COLUMN artifact_id");
      damaged.exec("ALTER TABLE stage1_outputs DROP COLUMN artifact_filename");
      damaged.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '10')");
    } finally {
      damaged.close();
    }

    const repaired = await Index.create(dbPath);
    try {
      expect(repaired.metaGet("schema_version")).toBe("12");
      expect(repaired.stageGet(stage.rolloutKey)?.artifactFilename).toMatch(/^rollout-[0-9a-f]{24}\.md$/);
    } finally {
      repaired.close();
    }
  });

  test("v11 adds the retention and backfill indexes to upgraded stores", async () => {
    const initial = await Index.create(dbPath);
    try {
      initial.stageUpsert(stage);
    } finally {
      initial.close();
    }
    const legacy = await openDb(dbPath);
    try {
      // Drop the v11 indexes first: otherwise the upgraded store still holds
      // them and CREATE INDEX IF NOT EXISTS no-ops, making the assertion below
      // vacuous even if the v11 migration itself were broken.
      legacy.exec("DROP INDEX IF EXISTS idx_stage1_retention");
      legacy.exec("DROP INDEX IF EXISTS idx_extraction_jobs_host_session");
      legacy.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '10')");
    } finally {
      legacy.close();
    }

    const migrated = await Index.create(dbPath);
    try {
      expect(migrated.metaGet("schema_version")).toBe("12");
      const indexes = migrated.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_stage1_retention', 'idx_extraction_jobs_host_session')")
        .map((r) => r.name)
        .sort();
      expect(indexes).toEqual(["idx_extraction_jobs_host_session", "idx_stage1_retention"]);
      // A fresh store gets them from BASE-adjacent migration path too.
      expect(migrated.driver.get<{ c: number }>(
        "SELECT count(*) AS c FROM pragma_index_info('idx_stage1_retention') WHERE name IN ('status', 'selected_for_phase2', 'last_usage', 'source_updated_at')",
      )?.c).toBe(4);
      expect(migrated.driver.get<{ c: number }>(
        "SELECT count(*) AS c FROM pragma_index_info('idx_extraction_jobs_host_session') WHERE name IN ('host', 'session_id')",
      )?.c).toBe(2);
    } finally {
      migrated.close();
    }
  });
});

describe("stage1_outputs", () => {
  test("upsert, get, list", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.stageUpsert(stage);
      const row = idx.stageGet("test|s1");
      expect(row?.rawMemory).toBe("raw");
      expect(row?.rolloutSlug).toBe("proj-setup");
      expect(row?.status).toBe("pending");
      expect(row?.usageCount).toBe(0);
      expect(idx.stageList()).toHaveLength(1);

      // Upsert replaces content but never resurrects a deleted row.
      idx.stageUpsert({ ...stage, rawMemory: "raw v2" });
      expect(idx.stageGet("test|s1")?.rawMemory).toBe("raw v2");
      expect(idx.stageList()).toHaveLength(1);

      idx.stageMarkDeleted(["test|s1"]);
      expect(idx.stageGet("test|s1")?.status).toBe("deleted");
      idx.stageUpsert({ ...stage, rawMemory: "raw v3" });
      expect(idx.stageGet("test|s1")?.status).toBe("pending");
      idx.stageMarkSelected(["test|s1"]);
      expect(idx.stageGet("test|s1")?.status).toBe("selected");
      expect(idx.stageSelectRows({ maxUnusedDays: 30, maxInputs: 10 }).map((r) => r.rolloutKey)).toContain("test|s1");
      idx.stageUpsert({ ...stage, rawMemory: "raw v4" });
      expect(idx.stageGet("test|s1")?.status).toBe("pending");
    } finally {
      idx.close();
    }
  });

  test("a stale idle checkpoint cannot overwrite a newer session_end result", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.stageUpsert({
        ...stage,
        rawMemory: "FINAL",
        sourceUpdatedAt: daysAgo(2),
        sourceEvent: "session_end",
      });
      expect(idx.stageUpsert({
        ...stage,
        rawMemory: "OLD IDLE",
        sourceUpdatedAt: daysAgo(1),
        sourceEvent: "idle",
      })).toBe(false);
      expect(idx.stageGet(stage.rolloutKey)?.rawMemory).toBe("FINAL");
      expect(idx.stageGet(stage.rolloutKey)?.checkpointSourceEvent).toBe("session_end");
    } finally {
      idx.close();
    }
  });

  test("selection window and ranking", async () => {
    const idx = await Index.create(dbPath);
    try {
      const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
      const recent = new Date().toISOString();
      idx.stageUpsert({ ...stage, rolloutKey: "a", sourceUpdatedAt: old });
      idx.stageUpsert({ ...stage, rolloutKey: "b", sourceUpdatedAt: recent });
      idx.stageUpsert({ ...stage, rolloutKey: "c", sourceUpdatedAt: recent });
      // a has a RECENT generated_at but an ancient source_updated_at: the
      // selection window must fall back to source_updated_at (codex
      // memories.rs:468-475), not generated_at, so a stays outside.
      idx.driver.run("UPDATE stage1_outputs SET generated_at = ? WHERE rollout_key = 'a'", [recent]);
      idx.stageSetUsage("c");
      idx.stageSetUsage("c");

      const selected = idx.stageSelectRows({ maxUnusedDays: 30, maxInputs: 10 });
      expect(selected.map((r) => r.rolloutKey)).not.toContain("a");
      expect(selected.map((r) => r.rolloutKey)).toContain("c");
      expect(selected[0]?.rolloutKey).toBe("c"); // usage_count first

      const outside = idx.stageOutsideWindow(30);
      expect(outside.map((r) => r.rolloutKey)).toEqual(["a"]);
    } finally {
      idx.close();
    }
  });

  test("stageBySlug and stageSetUsage", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.stageUpsert(stage);
      expect(idx.stageBySlug("proj-setup")?.rolloutKey).toBe("test|s1");
      idx.stageSetUsage("test|s1");
      const row = idx.stageGet("test|s1");
      expect(row?.usageCount).toBe(1);
      expect(row?.lastUsage).not.toBeNull();
    } finally {
      idx.close();
    }
  });

  test("same model slug receives distinct stable artifact identities", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.stageUpsert({ ...stage, rolloutKey: "same|a", rolloutSlug: "same-slug" });
      idx.stageUpsert({ ...stage, rolloutKey: "same|b", rolloutSlug: "same-slug" });
      const first = idx.stageGet("same|a");
      const second = idx.stageGet("same|b");
      expect(first?.artifactId).toBe(artifactIdForRolloutKey("same|a"));
      expect(second?.artifactId).toBe(artifactIdForRolloutKey("same|b"));
      expect(first?.artifactFilename).toBe(artifactFilenameForId(first?.artifactId ?? ""));
      expect(first?.artifactFilename).not.toBe(second?.artifactFilename);
      expect(idx.stageByArtifactFilename(second?.artifactFilename ?? "")?.rolloutKey).toBe("same|b");
    } finally {
      idx.close();
    }
  });

  test("stagePruneRetention recycles deleted rows stalest-first", async () => {
    const idx = await Index.create(dbPath);
    try {
      // DROP the retention index for this test: with idx_stage1_retention
      // present the planner can satisfy LIMIT 2 directly from the index scan
      // order, so these assertions would pass even if the ORDER BY were
      // removed from the SQL (revert-insensitive). Without the index the
      // recycle order proves the ORDER BY is real. Fresh temp store per test,
      // so dropping it here cannot leak into other tests.
      idx.driver.exec("DROP INDEX IF EXISTS idx_stage1_retention");
      // Insert the freshest row FIRST: an unordered LIMIT 2 would select c and
      // a (insertion order), so these assertions prove stalest-first ordering
      // is real rather than an artifact of rowid order.
      idx.stageUpsert({ ...stage, rolloutKey: "c", sourceUpdatedAt: "2026-03-01T00:00:00.000Z" });
      idx.stageUpsert({ ...stage, rolloutKey: "a", sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
      idx.stageUpsert({ ...stage, rolloutKey: "b", sourceUpdatedAt: "2026-02-01T00:00:00.000Z" });
      idx.stageSetUsage("c"); // last_usage newest → c is the freshest
      // A deleted row that was selected for phase 2 must never be recycled.
      idx.stageUpsert({ ...stage, rolloutKey: "d", sourceUpdatedAt: "2026-04-01T00:00:00.000Z" });
      idx.stageMarkSelected(["d"]);
      idx.stageMarkDeleted(["a", "b", "c", "d"]);
      expect(idx.stagePruneRetention(2).map((r) => r.rollout_key)).toEqual(["a", "b"]);
      // Stalest-first: a (no usage, Jan 1) then b (no usage, Feb 1) are
      // recycled before c (recently used), despite c being inserted first.
      expect(idx.stageList().map((r) => r.rolloutKey).sort()).toEqual(["c", "d"]);
      // The default batch (200) recycles the remaining never-selected row.
      expect(idx.stagePruneRetention()).toHaveLength(1);
      // The selected-for-phase-2 row survives every retention pass.
      expect(idx.stageList().map((r) => r.rolloutKey)).toEqual(["d"]);
      expect(idx.stagePruneRetention()).toHaveLength(0);
      expect(idx.stageList().map((r) => r.rolloutKey)).toEqual(["d"]);
    } finally {
      idx.close();
    }
  });

  test("stagePruneRetention clamps giant maxUnusedDays instead of overflowing", async () => {
    const idx = await Index.create(dbPath);
    try {
      // A direct-API caller can pass days ~1e7: unguarded Date arithmetic
      // overflows toISOString's year range and throws RangeError. The clamp
      // (36_500d, the config.ts upper bound) must keep the prune working.
      idx.stageUpsert({ ...stage, rolloutKey: "giant", sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
      expect(() => idx.stagePruneRetention(200, 1e7)).not.toThrow();
      // The clamped cutoff (~100y ago) keeps the 2026 pending row inside the
      // window: only the deleted-row predicate would recycle it.
      expect(idx.stageGet("giant")?.status).toBe("pending");
      idx.stageMarkDeleted(["giant"]);
      expect(() => idx.stagePruneRetention(200, 1e7)).not.toThrow();
      expect(idx.stageGet("giant")).toBeUndefined();
      // Non-finite days degrade to the no-cutoff path (deleted rows only).
      idx.stageUpsert({ ...stage, rolloutKey: "nan-row", sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
      idx.stageMarkDeleted(["nan-row"]);
      expect(() => idx.stagePruneRetention(200, Number.NaN)).not.toThrow();
      expect(idx.stageGet("nan-row")).toBeUndefined();
    } finally {
      idx.close();
    }
  });

  test("stageArtifactFilenames returns the keep-set of referenced artifacts", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.stageUpsert({ ...stage, rolloutKey: "keep|a" });
      idx.stageUpsert({ ...stage, rolloutKey: "keep|b" });
      const names = idx.stageArtifactFilenames();
      const aFilename = idx.stageGet("keep|a")?.artifactFilename ?? "";
      const bFilename = idx.stageGet("keep|b")?.artifactFilename ?? "";
      expect(names).toHaveLength(2);
      expect(names).toContain(aFilename);
      expect(names).toContain(bFilename);
      idx.stagePurge("keep|a");
      expect(idx.stageArtifactFilenames()).toEqual([bFilename]);
    } finally {
      idx.close();
    }
  });

  test("stagePruneRetention recycles age-expired pending rows only when maxUnusedDays is given", async () => {
    const idx = await Index.create(dbPath);
    try {
      const old = "2026-01-01T00:00:00.000Z";
      const recent = new Date().toISOString();
      // Pending (never deleted, never selected) with an old source_updated_at
      // and no usage: recycled only when maxUnusedDays ages it out.
      idx.stageUpsert({ ...stage, rolloutKey: "pending-old", sourceUpdatedAt: old });
      // Same vintage but recently used: COALESCE picks last_usage → survives.
      idx.stageUpsert({ ...stage, rolloutKey: "pending-used-recent", sourceUpdatedAt: old });
      idx.stageSetUsage("pending-used-recent");
      // Deleted rows are recycled regardless of age.
      idx.stageUpsert({ ...stage, rolloutKey: "deleted-old", sourceUpdatedAt: old });
      idx.stageMarkDeleted(["deleted-old"]);
      idx.stageUpsert({ ...stage, rolloutKey: "deleted-recent", sourceUpdatedAt: recent });
      idx.stageMarkDeleted(["deleted-recent"]);
      // A selected row must survive even when deleted AND old.
      idx.stageUpsert({ ...stage, rolloutKey: "selected-old", sourceUpdatedAt: old });
      idx.stageMarkSelected(["selected-old"]);
      idx.stageMarkDeleted(["selected-old"]);
      const pendingOldFilename = idx.stageGet("pending-old")?.artifactFilename ?? null;

      // maxUnusedDays omitted → current predicate: only deleted rows recycle,
      // stalest-first. Pending rows (even 90+ days old) must survive.
      expect(idx.stagePruneRetention().map((r) => r.rollout_key)).toEqual(["deleted-old", "deleted-recent"]);
      expect(idx.stageList().map((r) => r.rolloutKey).sort()).toEqual(["pending-old", "pending-used-recent", "selected-old"]);

      // maxUnusedDays given → the old never-used pending row ages out too; the
      // recently-used pending row survives; returned rows carry artifact_filename.
      const rows = idx.stagePruneRetention(200, 60);
      expect(rows).toEqual([{ rollout_key: "pending-old", artifact_filename: pendingOldFilename }]);
      expect(idx.stageList().map((r) => r.rolloutKey).sort()).toEqual(["pending-used-recent", "selected-old"]);

      // maxUnusedDays <= 0 must NOT wipe pending rows (guard against a 0
      // default being read as "recycle everything").
      expect(idx.stagePruneRetention(200, 0)).toHaveLength(0);
      expect(idx.stageList().map((r) => r.rolloutKey).sort()).toEqual(["pending-used-recent", "selected-old"]);
      expect(idx.stagePruneRetention(200, -1)).toHaveLength(0);
      expect(idx.stageList().map((r) => r.rolloutKey).sort()).toEqual(["pending-used-recent", "selected-old"]);
    } finally {
      idx.close();
    }
  });
});

describe("ad_hoc_notes", () => {
  test("add, list, mark applied", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.noteAdd({ id: "n1", filename: "2026-08-10T00-00-00-note.md", kind: "remember", content: "x", createdAt: "2026-08-10T00:00:00.000Z" });
      idx.noteAdd({ id: "n2", filename: "2026-08-10T00-00-01-note.md", kind: "forget", content: "y", createdAt: "2026-08-10T00:00:01.000Z" });
      const rows = idx.noteList();
      expect(rows).toHaveLength(2);
      expect(rows[0]?.kind).toBe("remember");
      expect(rows[1]?.applied).toBe(false);
      idx.noteMarkApplied(["n1"]);
      expect(idx.noteList().find((n) => n.id === "n1")?.applied).toBe(true);
    } finally {
      idx.close();
    }
  });

  test("noteMarkApplied returns the ids it applied and never applies a revoked note (R4V-P2)", async () => {
    const idx = await Index.create(dbPath);
    try {
      const createdAt = "2026-01-01T00:00:00.000Z";
      idx.noteAdd({ id: "pending", filename: "pending.md", kind: "remember", content: "a", createdAt });
      idx.noteAdd({ id: "revoked", filename: "revoked.md", kind: "remember", content: "b", createdAt });
      idx.noteAdd({ id: "done", filename: "done.md", kind: "remember", content: "c", createdAt, applied: true });
      expect(idx.noteRevoke("revoked", "2026-01-02T00:00:00.000Z")).toBe("revoked");

      // A revoked row must not become "revoked + applied": the tombstone claims
      // it was never merged. An already-applied row is not re-applied either,
      // so the caller can tell exactly which notes this commit consumed.
      expect(idx.noteMarkApplied(["pending", "revoked", "done"])).toEqual(["pending"]);
      expect(idx.noteGet("pending")?.applied).toBe(true);
      expect(idx.noteGet("revoked")?.applied).toBe(false);
      expect(idx.noteGet("revoked")?.revokedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(idx.noteMarkApplied([])).toEqual([]);
    } finally {
      idx.close();
    }
  });

  test("isPendingNote is the one pending definition shared by every surface (R4V-P4)", () => {
    expect(isPendingNote({ applied: false, revokedAt: null })).toBe(true);
    expect(isPendingNote({ applied: false })).toBe(true);
    expect(isPendingNote({ applied: false, revokedAt: "2026-01-01T00:00:00.000Z" })).toBe(false);
    expect(isPendingNote({ applied: true, revokedAt: null })).toBe(false);
    expect(isPendingNote({ applied: true, revokedAt: "2026-01-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("sessions + audit", () => {
  test("record/end/close sessions and audit", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.recordSession("s1", "codex", "/tmp/proj", "2026-08-10T00:00:00.000Z");
      idx.endSession("s1", "2026-08-10T01:00:00.000Z");
      idx.audit("test", "-", "detail");
      expect(idx.auditCount()).toBe(1);
      expect(idx.auditRecent(1)[0]?.detail).toBe("detail");
      idx.closeAllSessions(new Date().toISOString(), "codex");
    } finally {
      idx.close();
    }
    const idx2 = await Index.create(dbPath);
    try {
      expect(() => idx2.closeAllSessions(new Date().toISOString(), "nope")).toThrow(/unknown host/);
    } finally {
      idx2.close();
    }
  });

  test("closeAllSessions with a workdir only closes that project's sessions", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.recordSession("live-other", "opencode", "/other/proj", "2026-08-10T00:00:00.000Z");
      idx.recordSession("live-mine", "opencode", "/my/proj", "2026-08-10T00:00:00.000Z");
      idx.recordSession("ended-other", "opencode", "/other/proj", "2026-08-10T00:00:00.000Z");
      idx.endSession("ended-other", "2026-08-10T01:00:00.000Z");
      idx.closeAllSessions("2026-08-10T02:00:00.000Z", "opencode", "/my/proj");
      const rows = idx.rawAll<{ session_id: string; ended_at: string | null }>(
        "SELECT session_id, ended_at FROM sessions",
      );
      const byId = Object.fromEntries(rows.map((row) => [row.session_id, row.ended_at]));
      expect(byId["live-mine"]).toBe("2026-08-10T02:00:00.000Z");
      // Other projects' live sessions must not be touched by this instance.
      expect(byId["live-other"]).toBeNull();
      expect(byId["ended-other"]).toBe("2026-08-10T01:00:00.000Z");
    } finally {
      idx.close();
    }
  });

  test("audit purge treats wildcards literally and does not overmatch identifier prefixes", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.audit("one", "safe", "literal 100% marker");
      idx.audit("two", "safe", "unrelated detail");
      idx.audit("short", "safe", "codex|s1 (session_end)");
      idx.audit("long", "safe", "codex|s10 (session_end)");
      expect(idx.purgeAuditMatches(["%"])).toBe(1);
      expect(idx.purgeAuditMatches(["codex|s1"])).toBe(1);
      expect(idx.auditRecent(10).map((row) => row.action)).toEqual(["long", "two"]);
    } finally {
      idx.close();
    }
  });

  test("audit retention keeps only the newest configured rows", async () => {
    const idx = await Index.create(dbPath);
    try {
      for (let index = 0; index < 6; index++) {
        idx.audit(`event-${index}`, "safe", String(index));
      }
      expect(idx.auditPrune(2)).toBe(4);
      expect(idx.auditRecent(10).map((row) => row.action)).toEqual(["event-5", "event-4"]);
    } finally {
      idx.close();
    }
  });

  test("audit flattens line and tab control characters at write time", async () => {
    const idx = await Index.create(dbPath);
    try {
      // A hand-placed note filename or session id must not be able to forge
      // extra audit log lines (or break `memcurio audit` rendering).
      idx.audit("a\nforge", "safe", "note\n2026-01-01T00-00-00.md\tcontent");
      idx.audit("safe", "s\nx", "line1\r\nline2");
      // U+2028/U+2029 (line/paragraph separators) and U+0085 (NEL) are legal
      // in Linux filenames but split `memcurio audit` CLI output; they must
      // be flattened too, not just \n \r \t.
      idx.audit("safe", "u\u20282028", "note\u2028mid\u2029end\u0085tab\tcontent");
      const rows = idx.auditRecent(10);
      expect(rows.map((row) => String(row.action))).toEqual(["safe", "safe", "a forge"]);
      expect(rows.map((row) => String(row.ns))).toEqual(["u 2028", "s x", "safe"]);
      expect(rows.map((row) => String(row.detail))).toEqual([
        "note mid end tab content",
        "line1 line2",
        "note 2026-01-01T00-00-00.md content",
      ]);
      expect(
        rows.some((row) => /[\n\r\t\u2028\u2029\u0085]/.test(String(row.detail))),
      ).toBe(false);
    } finally {
      idx.close();
    }
  });
});

describe("extraction_jobs", () => {
  test("configuration-blocked work does not consume attempts and can be reactivated", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.extractionEnqueue({
        idempotencyKey: "blocked-http",
        host: "opencode",
        provider: "http",
        sessionId: "blocked",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:blocked",
        contentHash: "blocked",
        snapshotJson: JSON.stringify({ sessionId: "blocked" }),
      });
      expect(idx.extractionBlockProvider("http", "missing key")).toBe(1);
      expect(idx.extractionList("blocked")[0]?.attempts).toBe(0);
      expect(idx.extractionPendingCount()).toBe(1);
      expect(idx.extractionNextWakeAt("http")).toBeUndefined();
      expect(idx.extractionUnblockProvider("http", "2026-08-11T00:00:00.000Z")).toBe(1);
      expect(idx.extractionList("pending")[0]?.attempts).toBe(0);
    } finally {
      idx.close();
    }
  });

  test("unblocking preserves attempts already spent on model failures", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "failed-then-blocked",
        host: "opencode",
        provider: "http",
        sessionId: "failed-then-blocked",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:failed-then-blocked",
        contentHash: "failed-then-blocked",
        snapshotJson: JSON.stringify({ sessionId: "failed-then-blocked" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      const claim = idx.extractionClaim("http", "2026-08-11T00:00:00.000Z", 10_000);
      expect(claim?.attempts).toBe(1);
      expect(idx.extractionFail(queued.jobId, "model failed", 5, "2026-08-11T00:00:01.000Z", claim?.claimToken).status).toBe("pending");
      expect(idx.extractionBlockProvider("http", "missing key", "2026-08-11T00:00:02.000Z")).toBe(1);
      expect(idx.extractionUnblockProvider("http", "2026-08-11T00:00:03.000Z")).toBe(1);
      expect(idx.extractionList("pending")[0]?.attempts).toBe(1);
    } finally {
      idx.close();
    }
  });

  test("configuration blocking also captures expired processing leases", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.extractionEnqueue({
        idempotencyKey: "expired-before-block",
        host: "opencode",
        provider: "http",
        sessionId: "expired-before-block",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:expired-before-block",
        contentHash: "expired-before-block",
        snapshotJson: JSON.stringify({ sessionId: "expired-before-block" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      expect(idx.extractionClaim("http", "2026-08-11T00:00:00.000Z", 1_000)?.status).toBe("processing");
      expect(idx.extractionBlockProvider("http", "missing key", "2026-08-11T00:00:02.000Z")).toBe(1);
      expect(idx.extractionList("blocked")).toHaveLength(1);
      expect(idx.extractionNextWakeAt("http")).toBeUndefined();
    } finally {
      idx.close();
    }
  });

  test("claims only the requested provider queue", async () => {
    const idx = await Index.create(dbPath);
    try {
      const codex = idx.extractionEnqueue({
        idempotencyKey: "provider-codex",
        host: "codex",
        provider: "codex-exec",
        sessionId: "s-codex",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:codex",
        contentHash: "codex",
        snapshotJson: JSON.stringify({ sessionId: "s-codex" }),
      });
      idx.extractionEnqueue({
        idempotencyKey: "provider-http",
        host: "opencode",
        provider: "http",
        sessionId: "s-http",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:http",
        contentHash: "http",
        snapshotJson: JSON.stringify({ sessionId: "s-http" }),
      });
      expect(idx.extractionClaim("codex-exec")?.jobId).toBe(codex.jobId);
      expect(idx.extractionList("pending").map((job) => job.provider)).toEqual(["http"]);
    } finally {
      idx.close();
    }
  });

  test("claim is refused once the provider hits the global running cap (8)", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued: string[] = [];
      for (let n = 0; n < 8; n += 1) {
        const job = idx.extractionEnqueue({
          idempotencyKey: `cap-${n}`,
          host: "opencode",
          provider: "cap-test",
          sessionId: `cap-${n}`,
          sourceEvent: "idle",
          workdir: "/tmp/proj",
          evidenceRef: `sha256:cap-${n}`,
          contentHash: `cap-${n}`,
          snapshotJson: JSON.stringify({ sessionId: `cap-${n}` }),
          createdAt: "2026-08-11T00:00:00.000Z",
        });
        queued.push(job.jobId);
        // Each claim sees the previously claimed jobs with live leases.
        expect(idx.extractionClaim("cap-test", "2026-08-11T00:00:00.000Z", 60_000)?.status).toBe("processing");
      }
      const ninth = idx.extractionEnqueue({
        idempotencyKey: "cap-9",
        host: "opencode",
        provider: "cap-test",
        sessionId: "cap-9",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:cap-9",
        contentHash: "cap-9",
        snapshotJson: JSON.stringify({ sessionId: "cap-9" }),
        // Same timestamp as the claim: the time-based next_attempt_at filter
        // must NOT be what refuses this claim — the running cap must be.
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      // Ninth claim refused: 8 jobs already processing with live leases. The
      // job stays pending for a later drain, and the other providers' queues
      // are unaffected.
      expect(idx.extractionClaim("cap-test", "2026-08-11T00:00:00.000Z", 60_000)).toBeUndefined();
      expect(idx.extractionList("processing")).toHaveLength(8);
      expect(idx.extractionList("pending")).toHaveLength(1);
      // Completing one job frees a slot while the other leases are alive.
      idx.extractionComplete(queued[0] ?? "", "2026-08-11T00:00:30.000Z");
      expect(idx.extractionClaim("cap-test", "2026-08-11T00:00:30.000Z", 60_000)?.jobId).toBe(ninth.jobId);
      // Expired leases also free slots: a crashed worker's job is reclaimable.
      expect(idx.extractionClaim("cap-test", "2026-08-11T02:00:00.000Z", 60_000)).toBeDefined();
    } finally {
      idx.close();
    }
  });

  test("superseded checkpoints are skipped instead of claimed", async () => {
    const idx = await Index.create(dbPath);
    try {
      const older = idx.extractionEnqueue({
        idempotencyKey: "superseded-a",
        host: "codex",
        provider: "http",
        sessionId: "s-superseded",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:a",
        contentHash: "a",
        snapshotJson: JSON.stringify({ sessionId: "s-superseded" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      const newer = idx.extractionEnqueue({
        idempotencyKey: "superseded-b",
        host: "codex",
        provider: "http",
        sessionId: "s-superseded",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:b",
        contentHash: "b",
        snapshotJson: JSON.stringify({ sessionId: "s-superseded" }),
        createdAt: "2026-08-11T00:00:01.000Z",
      });
      // Claim skips the stale idle checkpoint and takes the newer one.
      const claim = idx.extractionClaim("http", "2026-08-11T00:00:02.000Z");
      expect(claim?.jobId).toBe(newer.jobId);
      expect(idx.extractionList("completed").some((job) => job.jobId === older.jobId)).toBe(true);
      expect(idx.extractionList("completed").find((job) => job.jobId === older.jobId)?.lastError).toContain("superseded");
      // A final session_end supersedes a pending idle checkpoint too.
      idx.extractionEnqueue({
        idempotencyKey: "superseded-idle-before-end",
        host: "codex",
        provider: "http",
        sessionId: "s-end",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:idle",
        contentHash: "idle",
        snapshotJson: JSON.stringify({ sessionId: "s-end" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      idx.extractionEnqueue({
        idempotencyKey: "superseded-end",
        host: "codex",
        provider: "http",
        sessionId: "s-end",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:end",
        contentHash: "end",
        snapshotJson: JSON.stringify({ sessionId: "s-end" }),
        createdAt: "2026-08-11T00:00:01.000Z",
      });
      expect(idx.extractionClaim("http", "2026-08-11T00:00:02.000Z")?.sourceEvent).toBe("session_end");
      // A dead newer job does NOT supersede: the older checkpoint remains the
      // claimable fallback so dead-lettered work can still be retried.
      idx.extractionEnqueue({
        idempotencyKey: "superseded-fallback",
        host: "codex",
        provider: "http",
        sessionId: "s-fallback",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:fallback-old",
        contentHash: "fallback-old",
        snapshotJson: JSON.stringify({ sessionId: "s-fallback" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      const dead = idx.extractionEnqueue({
        idempotencyKey: "superseded-dead",
        host: "codex",
        provider: "http",
        sessionId: "s-fallback",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:fallback-dead",
        contentHash: "fallback-dead",
        snapshotJson: JSON.stringify({ sessionId: "s-fallback" }),
        createdAt: "2026-08-11T00:00:01.000Z",
      });
      idx.rawAll("UPDATE extraction_jobs SET status='dead' WHERE job_id=?", [dead.jobId]);
      expect(idx.extractionClaim("http", "2026-08-11T00:00:02.000Z")?.sourceEvent).toBe("idle");
    } finally {
      idx.close();
    }
  });

  test("a stale worker cannot acknowledge a job after lease takeover", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "lease-test",
        host: "codex",
        provider: "lease-test",
        sessionId: "s-lease",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:lease",
        contentHash: "lease",
        snapshotJson: JSON.stringify({ sessionId: "s-lease" }),
        createdAt: "2026-08-11T00:00:00.000Z",
      });
      const first = idx.extractionClaim("lease-test", "2026-08-11T00:00:00.000Z", 1_000);
      const second = idx.extractionClaim("lease-test", "2026-08-11T00:00:02.000Z", 10_000);
      expect(first?.attempts).toBe(1);
      expect(second?.attempts).toBe(2);
      expect(idx.extractionComplete(queued.jobId, "2026-08-11T00:00:04.000Z", first?.claimToken)).toBe(false);
      expect(idx.extractionList("processing")).toHaveLength(1);
      expect(idx.extractionComplete(queued.jobId, "2026-08-11T00:00:03.000Z", second?.claimToken)).toBe(true);
      expect(idx.extractionList("completed")).toHaveLength(1);
    } finally {
      idx.close();
    }
  });

  test("dead-letter jobs can be explicitly requeued", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "dead-requeue",
        host: "codex",
        provider: "dead-test",
        sessionId: "s-dead",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:dead",
        contentHash: "dead",
        snapshotJson: JSON.stringify({ sessionId: "s-dead" }),
      });
      const claimed = idx.extractionClaim("dead-test", new Date().toISOString(), 10_000);
      expect(claimed?.jobId).toBe(queued.jobId);
      idx.extractionFail(queued.jobId, "provider down", 1, new Date().toISOString(), claimed?.claimToken);
      expect(idx.extractionList("dead")).toHaveLength(1);
      expect(idx.extractionRequeueDead(queued.jobId)).toBe(1);
      expect(idx.extractionList("pending")).toHaveLength(1);
      expect(idx.extractionList("dead")).toHaveLength(0);
    } finally {
      idx.close();
    }
  });

  test("extractionRelease hands the claim attempt back", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "release-test",
        host: "codex",
        provider: "release-test",
        sessionId: "s-release",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:release",
        contentHash: "release",
        snapshotJson: JSON.stringify({ sessionId: "s-release" }),
      });
      const claimed = idx.extractionClaim("release-test", new Date().toISOString(), 10_000);
      expect(claimed?.attempts).toBe(1);
      expect(idx.extractionRelease(queued.jobId, "memcurio: session retired", claimed?.claimToken ?? "")).toBe(true);
      const pending = idx.extractionList("pending")[0];
      expect(pending?.status).toBe("pending");
      // The claim counted one attempt; the release hands it back so aborts
      // never eat the retry budget (review P1-1).
      expect(pending?.attempts).toBe(0);
      // The release re-arms with a short delay so an aborted drain cannot
      // hot-loop the same claim.
      expect(Date.parse(pending?.nextAttemptAt ?? "") - Date.now()).toBeGreaterThan(30_000);
    } finally {
      idx.close();
    }
  });

  test("repeated aborts do not exhaust the retry budget", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "abort-budget",
        host: "codex",
        provider: "abort-budget",
        sessionId: "s-abort",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:abort",
        contentHash: "abort",
        snapshotJson: JSON.stringify({ sessionId: "s-abort" }),
      });
      for (let i = 0; i < 3; i += 1) {
        const now = new Date().toISOString();
        const claimed = idx.extractionClaim("abort-budget", now, 10_000);
        expect(claimed?.attempts).toBe(1);
        expect(idx.extractionRelease(queued.jobId, "retired", claimed?.claimToken ?? "", now)).toBe(true);
        expect(idx.extractionList("pending")[0]?.attempts).toBe(0);
        idx.driver.run("UPDATE extraction_jobs SET next_attempt_at = ? WHERE job_id = ?", [now, queued.jobId]);
      }
      // One real provider failure after three aborts must still retry, not die.
      const now = new Date().toISOString();
      const claimed = idx.extractionClaim("abort-budget", now, 10_000);
      const failed = idx.extractionFail(queued.jobId, "provider down", undefined, now, claimed?.claimToken);
      expect(failed.status).toBe("pending");
      expect(idx.extractionList("pending")[0]?.attempts).toBe(1);
      expect(idx.extractionList("dead")).toHaveLength(0);
    } finally {
      idx.close();
    }
  });

  test("the default retry budget is three attempts one hour apart", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "budget-test",
        host: "codex",
        provider: "budget-test",
        sessionId: "s-budget",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:budget",
        contentHash: "budget",
        snapshotJson: JSON.stringify({ sessionId: "s-budget" }),
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const now = new Date().toISOString();
        const claimed = idx.extractionClaim("budget-test", now, 10_000);
        expect(claimed?.attempts).toBe(attempt);
        const result = idx.extractionFail(queued.jobId, "provider down", undefined, now, claimed?.claimToken);
        if (attempt < 3) {
          expect(result.status).toBe("pending");
          expect(Date.parse(result.nextAttemptAt ?? "") - Date.parse(now)).toBe(60 * 60_000);
          idx.driver.run("UPDATE extraction_jobs SET next_attempt_at = ? WHERE job_id = ?", [now, queued.jobId]);
        } else {
          expect(result.status).toBe("dead");
        }
      }
      expect(idx.extractionList("dead")).toHaveLength(1);
    } finally {
      idx.close();
    }
  });

  test("dead-letter retention removes expired terminal failures", async () => {
    const idx = await Index.create(dbPath);
    try {
      const queued = idx.extractionEnqueue({
        idempotencyKey: "dead-retention",
        host: "codex",
        provider: "dead-retention",
        sessionId: "dead-retention",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:dead-retention",
        contentHash: "dead-retention",
        snapshotJson: JSON.stringify({ sessionId: "dead-retention" }),
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const claimed = idx.extractionClaim("dead-retention", "2026-01-01T00:00:00.000Z", 10_000);
      expect(idx.extractionFail(queued.jobId, "permanent", 1, "2026-01-01T00:00:01.000Z", claimed?.claimToken).status).toBe("dead");
      expect(idx.extractionPruneDead("2026-08-11T00:00:00.000Z", 90, 1_000)).toBe(1);
      expect(idx.extractionList("dead")).toHaveLength(0);
    } finally {
      idx.close();
    }
  });

  test("reports the next wake only for the requested provider", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.extractionEnqueue({
        idempotencyKey: "wake-http",
        host: "opencode",
        provider: "http",
        sessionId: "s-http",
        sourceEvent: "idle",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:http",
        contentHash: "http",
        snapshotJson: JSON.stringify({ sessionId: "s-http" }),
        createdAt: "2026-08-11T01:00:00.000Z",
      });
      idx.extractionEnqueue({
        idempotencyKey: "wake-codex",
        host: "codex",
        provider: "codex-exec",
        sessionId: "s-codex",
        sourceEvent: "session_end",
        workdir: "/tmp/proj",
        evidenceRef: "sha256:codex",
        contentHash: "codex",
        snapshotJson: JSON.stringify({ sessionId: "s-codex" }),
        createdAt: "2026-08-11T02:00:00.000Z",
      });
      expect(idx.extractionNextWakeAt("http")).toBe("2026-08-11T01:00:00.000Z");
      expect(idx.extractionNextWakeAt("codex-exec")).toBe("2026-08-11T02:00:00.000Z");
      expect(idx.extractionNextWakeAt("missing")).toBeUndefined();
    } finally {
      idx.close();
    }
  });

  test("completed job retention removes old and excess terminal rows only", async () => {
    const idx = await Index.create(dbPath);
    try {
      for (const [n, completedAt] of [
        ["old", "2026-01-01T00:00:00.000Z"],
        ["new", "2026-08-10T00:00:00.000Z"],
        ["newer", "2026-08-11T00:00:00.000Z"],
      ] as const) {
        const queued = idx.extractionEnqueue({
          idempotencyKey: `retention-${n}`,
          host: "opencode",
          provider: "retention",
          sessionId: n,
          sourceEvent: "idle",
          workdir: "/tmp/proj",
          evidenceRef: `sha256:${n}`,
          contentHash: n,
          snapshotJson: JSON.stringify({ sessionId: n }),
          createdAt: completedAt,
        });
        const claimed = idx.extractionClaim("retention", completedAt, 10_000);
        expect(claimed?.jobId).toBe(queued.jobId);
        expect(idx.extractionComplete(queued.jobId, completedAt, claimed?.claimToken)).toBe(true);
      }
      // The completion path already removed the expired row; the explicit
      // cap then keeps only the most recent terminal record.
      expect(idx.extractionPruneCompleted("2026-08-11T00:00:00.000Z", 30, 1)).toBe(1);
      expect(idx.extractionList("completed").map((job) => job.sessionId)).toEqual(["newer"]);
    } finally {
      idx.close();
    }
  });
});

describe("consolidation_leases", () => {
  test("only one owner can hold a workspace lease until release/expiry", async () => {
    const idx = await Index.create(dbPath);
    try {
      expect(idx.consolidationAcquire("workspace", "one", "2026-08-11T00:00:00.000Z", 1_000)).toBe(true);
      expect(idx.consolidationAcquire("workspace", "two", "2026-08-11T00:00:00.500Z", 1_000)).toBe(false);
      expect(idx.consolidationAcquire("workspace", "two", "2026-08-11T00:00:01.001Z", 1_000)).toBe(true);
      expect(idx.consolidationRelease("workspace", "one")).toBe(false);
      expect(idx.consolidationRelease("workspace", "two")).toBe(true);
    } finally {
      idx.close();
    }
  });

  test("consolidationLeaseOwner returns undefined when there is no lease row (P2-1)", async () => {
    const idx = await Index.create(dbPath);
    try {
      // bun:sqlite's get() returns NULL for "no row" while node:sqlite returns
      // undefined; the old `row !== undefined` guard dereferenced the null row
      // and threw a TypeError (the call site is a lease fence used by recovery).
      expect(idx.consolidationLeaseOwner("workspace")).toBeUndefined();
      expect(idx.consolidationLeaseOwner("workspace", "1970-01-01T00:00:00.000Z")).toBeUndefined();
      // Same contract on an expired row's key: no live owner, no throw.
      expect(idx.consolidationAcquire("workspace", "expired", "2026-08-11T00:00:00.000Z", 1_000)).toBe(true);
      expect(idx.consolidationLeaseOwner("workspace", "2026-08-11T00:00:00.500Z")).toBe("expired");
      expect(idx.consolidationLeaseOwner("workspace", "2026-08-11T00:00:01.001Z")).toBeUndefined();
    } finally {
      idx.close();
    }
  });
});

describe("transactions", () => {
  test("withTransaction commits and rolls back", async () => {
    const idx = await Index.create(dbPath);
    try {
      idx.withTransaction(() => {
        idx.stageUpsert(stage);
      });
      expect(idx.stageList()).toHaveLength(1);
      expect(() =>
        idx.withTransaction(() => {
          throw new Error("boom");
        }),
      ).toThrow(/boom/);
      expect(idx.stageList()).toHaveLength(1);
      expect(() => idx.withTransaction(() => idx.withTransaction(() => {}))).toThrow(/nested/);
    } finally {
      idx.close();
    }
  });
});

test("sqlite driver keeps the DB file private (0600)", async () => {
  const idx = await Index.create(dbPath);
  idx.close();
  const { statSync } = await import("node:fs");
  expect(statSync(dbPath).mode & 0o777).toBe(0o600);
});

test("unparsable config files do not affect DB open", async () => {
  writeFileSync(join(dir, "config.json"), "not json");
  const idx = await Index.create(dbPath);
  try {
    const version = idx.driver.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
    expect(version?.value).toBe("12");
    expect(idx.stageList()).toEqual([]);
  } finally {
    idx.close();
  }
});

describe("stagePruneRetention keepKeys (A3)", () => {
  function seedFullRow(
    idx: Index,
    rolloutKey: string,
    opts: { sourceUpdatedAt: string; status?: "pending" | "selected" | "deleted"; checkpointRank?: number },
  ): void {
    idx.stageRestore({
      rolloutKey,
      rawMemory: "raw",
      rolloutSummary: "summary",
      rolloutSlug: rolloutKey.replaceAll("|", "-"),
      sourceUpdatedAt: opts.sourceUpdatedAt,
      checkpointRank: opts.checkpointRank ?? 1,
      checkpointSourceEvent: "session_end",
      generatedAt: daysAgo(1),
      lastUsage: null,
      usageCount: 0,
      status: opts.status ?? "pending",
    });
  }

  test("a cited row survives even when re-extraction reset selected_for_phase2", async () => {
    const idx = await Index.create(dbPath);
    try {
      // A row that was consolidated and then re-extracted: stageUpsert resets
      // selected_for_phase2 to 0 (higher checkpoint rank), so the flag-based
      // filter alone would recycle it on the next window expiry.
      seedFullRow(idx, "keep|1", { sourceUpdatedAt: daysAgo(200), status: "selected", checkpointRank: 0 });
      idx.stageUpsert({
        rolloutKey: "keep|1",
        rawMemory: "raw",
        rolloutSummary: "summary",
        rolloutSlug: "keep-1",
        sourceUpdatedAt: daysAgo(200),
        sourceEvent: "session_end",
      });
      expect(idx.stageGet("keep|1")?.selectedForPhase2).toBe(false);
      seedFullRow(idx, "drop|1", { sourceUpdatedAt: daysAgo(200), status: "pending" });
      // Names that no row carries are ignored rather than throwing.
      const pruned = idx.stagePruneRetention(200, 90, ["keep|1", "missing|row"]);
      expect(pruned.map((row) => row.rollout_key)).toEqual(["drop|1"]);
      expect(idx.stageGet("keep|1")).toBeDefined();
      expect(idx.stageGet("drop|1")).toBeUndefined();
    } finally {
      idx.close();
    }
  });

  test("the keep-set protects deleted rows too, and a later call without keepKeys prunes them", async () => {
    const idx = await Index.create(dbPath);
    try {
      seedFullRow(idx, "keep|deleted", { sourceUpdatedAt: daysAgo(5), status: "deleted" });
      seedFullRow(idx, "drop|deleted", { sourceUpdatedAt: daysAgo(5), status: "deleted" });
      expect(idx.stagePruneRetention(1, undefined, ["keep|deleted"]).map((row) => row.rollout_key)).toEqual([
        "drop|deleted",
      ]);
      expect(idx.stageGet("keep|deleted")).toBeDefined();
      // Once the citation is gone the keep-set is empty and the row is
      // recyclable again (the protection is per-run, not permanent).
      expect(idx.stagePruneRetention(200).map((row) => row.rollout_key)).toEqual(["keep|deleted"]);
      expect(idx.stageGet("keep|deleted")).toBeUndefined();
    } finally {
      idx.close();
    }
  });
});

describe("prune outbox and ledger (A2)", () => {
  test("outbox staging is idempotent on (generation_id, rel)", async () => {
    const idx = await Index.create(dbPath);
    try {
      expect(idx.pruneOutboxStage("gen-1", ["rollout_summaries/a.md", "extensions/x/resources/old.md"])).toEqual([
        "rollout_summaries/a.md",
        "extensions/x/resources/old.md",
      ]);
      expect(idx.pruneOutboxStage("gen-1", ["rollout_summaries/a.md", "rollout_summaries/b.md"])).toEqual([
        "rollout_summaries/b.md",
      ]);
      expect(idx.pruneOutboxCount()).toBe(3);
      expect(idx.pruneOutboxList().map((row) => row.rel)).toEqual([
        "extensions/x/resources/old.md",
        "rollout_summaries/a.md",
        "rollout_summaries/b.md",
      ]);
      idx.pruneOutboxDelete("gen-1", "rollout_summaries/a.md");
      expect(idx.pruneOutboxList().map((row) => row.rel)).not.toContain("rollout_summaries/a.md");
    } finally {
      idx.close();
    }
  });

  test("ledger recording is idempotent and counts only the first record", async () => {
    const idx = await Index.create(dbPath);
    try {
      expect(idx.pruneLedgerRecord({ generationId: "gen-1", rel: "rollout_summaries/a.md", bytes: 12, archiveRel: "state/pruned/x/a.md" })).toBe(true);
      expect(idx.pruneLedgerRecord({ generationId: "gen-1", rel: "rollout_summaries/a.md", bytes: 12 })).toBe(false);
      expect(idx.pruneLedgerRecord({ generationId: "gen-2", rel: "rollout_summaries/a.md", bytes: 0 })).toBe(true);
      expect(idx.pruneLedgerCount()).toBe(2);
      expect(idx.pruneLedgerHas("gen-1", "rollout_summaries/a.md")).toBe(true);
      expect(idx.pruneLedgerHas("gen-1", "rollout_summaries/missing.md")).toBe(false);
      const recent = idx.pruneLedgerRecent(10);
      expect(recent).toHaveLength(2);
      expect(recent.some((row) => row.archiveRel === "state/pruned/x/a.md" && row.bytes === 12)).toBe(true);
    } finally {
      idx.close();
    }
  });

  test("outbox and ledger survive a reopen (a crash leaves durable intents)", async () => {
    const first = await Index.create(dbPath);
    try {
      first.pruneOutboxStage("crashed-gen", ["extensions/x/resources/old.md"]);
    } finally {
      first.close();
    }
    const second = await Index.create(dbPath);
    try {
      expect(second.pruneOutboxList().map((row) => row.generationId)).toEqual(["crashed-gen"]);
      expect(second.pruneLedgerCount()).toBe(0);
    } finally {
      second.close();
    }
  });

  test("the ledger is bounded like the audit table (P2-6)", async () => {
    const idx = await Index.create(dbPath);
    try {
      for (let i = 0; i < 400; i += 1) {
        idx.pruneLedgerRecord({ generationId: `gen-${String(i)}`, rel: `rollout_summaries/${String(i)}.md`, bytes: i });
      }
      expect(idx.pruneLedgerCount()).toBe(400);
      // Below the cap: nothing removed.
      expect(idx.pruneLedgerPrune(300)).toBe(0);
      expect(idx.pruneLedgerCount()).toBe(400);
      // Above the cap: oldest rows go, the most recent survive.
      const removed = idx.pruneLedgerPrune(100);
      expect(removed).toBeGreaterThanOrEqual(400 - 100 - 255);
      expect(idx.pruneLedgerCount()).toBeLessThanOrEqual(100);
      expect(idx.pruneLedgerHas("gen-399", "rollout_summaries/399.md")).toBe(true);
      expect(idx.pruneLedgerHas("gen-0", "rollout_summaries/0.md")).toBe(false);
    } finally {
      idx.close();
    }
  });

  test("the keep-set resolution is one batched lookup, not N+1 (P2-5)", async () => {
    const idx = await Index.create(dbPath);
    try {
      const filenames: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const artifactFilename = artifactFilenameForId(artifactIdForRolloutKey(`batch|${String(i)}`));
        idx.stageRestore({
          rolloutKey: `batch|${String(i)}`,
          rawMemory: "raw",
          rolloutSummary: "summary",
          rolloutSlug: `batch-${String(i)}`,
          sourceUpdatedAt: daysAgo(1),
          checkpointRank: 1,
          checkpointSourceEvent: "session_end",
          generatedAt: daysAgo(1),
          lastUsage: null,
          usageCount: 0,
          status: "pending",
        });
        filenames.push(artifactFilename);
      }
      const keys = idx.stageKeysForArtifactFilenames([...filenames, "unknown-row.md", filenames[0] as string]);
      expect(keys.sort()).toEqual(["batch|0", "batch|1", "batch|2", "batch|3", "batch|4"]);
      expect(idx.stageKeysForArtifactFilenames([])).toEqual([]);
    } finally {
      idx.close();
    }
  });
});


describe("schema v12 memory blocks", () => {
  test("base tables include the block mirror and the FTS table exists for B5 to fill", async () => {
    const idx = await Index.create(dbPath);
    try {
      const names = idx.driver
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name);
      for (const table of ["memory_blocks", "memory_block_sources", "memory_fts"]) {
        expect(names).toContain(table);
      }
      // B3 only CREATES the FTS table (B5 fills it); the schema must already be
      // usable so the next task cannot discover a broken tokenizer/schema.
      idx.driver.run(
        "INSERT INTO memory_fts(rel, line, text, blocked, grams) VALUES ('MEMORY.md', '3', 'hello world', '0', '你好')",
      );
      const hits = idx.driver.all<{ rel: string }>("SELECT rel FROM memory_fts WHERE memory_fts MATCH ?", ["hello"]);
      expect(hits.map((row) => row.rel)).toEqual(["MEMORY.md"]);
    } finally {
      idx.close();
    }
  });

  function handbookWith(blocks: Array<{ header: string; flags?: string[]; citations?: string[] }>): string {
    return blocks
      .map((block) => {
        const flags = block.flags ?? [];
        const citations = (block.citations ?? []).map((name) => `- rollout_summaries/${name}`).join("\n");
        return [
          `# Task Group: ${block.header}`,
          "scope: test",
          ...flags,
          "",
          "## Task 1: work",
          "",
          "- fact",
          "",
          ...(citations ? ["### rollout_summary_files", "", citations, ""] : []),
        ].join("\n");
      })
      .join("\n");
  }

  function seedRow(idx: Index, rolloutKey: string): string {
    idx.stageUpsert({
      rolloutKey,
      rawMemory: "raw",
      rolloutSummary: "summary",
      rolloutSlug: rolloutKey.replaceAll("|", "-"),
      sourceUpdatedAt: daysAgo(1),
    });
    return artifactFilenameForId(artifactIdForRolloutKey(rolloutKey));
  }

  test("blocksReplace mirrors blocks and sources, resolves rollout keys and soft-deletes removed blocks", async () => {
    const idx = await Index.create(dbPath);
    try {
      const fileA = seedRow(idx, "blocks|a");
      const fileB = seedRow(idx, "blocks|b");
      const first = handbookWith([
        { header: "alpha", flags: ["pinned: user"], citations: [fileA] },
        { header: "beta", flags: ["stale: true"], citations: [fileB] },
      ]);
      const firstToken = memoryBlocksToken(first);
      const firstAt = "2026-01-01T00:00:00.000Z";
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(first), { syncedAt: firstAt, contentHash: firstToken });
      });
      expect(idx.memoryBlocksContentHash()).toBe(firstToken);
      expect(idx.memoryBlocksSyncedAt()).toBe(firstAt);
      const blocks = idx.blocksList();
      expect(blocks).toHaveLength(2);
      const alpha = blocks.find((block) => block.taskGroup === "# Task Group: alpha");
      const beta = blocks.find((block) => block.taskGroup === "# Task Group: beta");
      expect(alpha?.pinned).toBe(true);
      expect(alpha?.stale).toBe(false);
      expect(alpha?.firstSeenAt).toBe(firstAt);
      expect(beta?.pinned).toBe(false);
      expect(beta?.stale).toBe(true);
      // Sources carry the real rollout key when the stage row exists.
      const sources = idx.blockSources();
      expect(sources.map((source) => source.artifactFilename).sort()).toEqual([fileA, fileB].sort());
      expect(sources.find((source) => source.artifactFilename === fileA)?.rolloutKey).toBe("blocks|a");

      // Pinned sources are protected regardless of classification; a stale
      // block only contributes prune candidates (never keep evidence).
      expect(idx.blockKeepFilenames()).toEqual({ cited: [], pinned: [fileA] });

      // Rewrite: alpha disappears (soft delete, pinned sources survive), beta
      // changes (reinforced).
      const second = handbookWith([
        { header: "beta", flags: ["stale: true"], citations: [fileB, "rollout-beta-extra.md"] },
      ]);
      const secondAt = "2026-01-02T00:00:00.000Z";
      idx.withTransaction(() => {
        const sync = idx.blocksReplace(parseMemoryBlocks(second), {
          syncedAt: secondAt,
          contentHash: memoryBlocksToken(second),
        });
        expect(sync.softDeleted).toBe(1);
        expect(sync.reinforced).toBe(1);
      });
      const after = idx.blocksList();
      const softAlpha = after.find((block) => block.taskGroup === "# Task Group: alpha");
      expect(softAlpha?.deletedAt).toBe(secondAt);
      expect(softAlpha?.pinned).toBe(true);
      expect(after.find((block) => block.taskGroup === "# Task Group: beta")?.lastReinforcedAt).toBe(secondAt);
      // The pinned block is soft-deleted but its source stays protected.
      expect(idx.blockKeepFilenames()).toEqual({ cited: [], pinned: [fileA] });

      // A block that reappears is undeleted and keeps its first_seen_at.
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(first), { syncedAt: secondAt, contentHash: firstToken });
      });
      const restored = idx.blocksList().find((block) => block.taskGroup === "# Task Group: alpha");
      expect(restored?.deletedAt).toBeNull();
      expect(restored?.firstSeenAt).toBe(firstAt);
    } finally {
      idx.close();
    }
  });

  test("a rowless citation is recorded with a synthetic key instead of being dropped", async () => {
    const idx = await Index.create(dbPath);
    try {
      const rowless = "rollout-rowless-citation.md";
      const handbook = handbookWith([{ header: "rowless", citations: [rowless] }]);
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(handbook), {
          syncedAt: "2026-01-01T00:00:00.000Z",
          contentHash: memoryBlocksToken(handbook),
        });
      });
      const sources = idx.blockSources();
      expect(sources).toHaveLength(1);
      expect(sources[0]?.artifactFilename).toBe(rowless);
      // Synthetic prefix: the file is the only evidence, there is no stage row
      // whose key could be resolved.
      expect(sources[0]?.rolloutKey).toBe(`~${rowless}`);
      // A live non-stale block's source is keep evidence.
      expect(idx.blockKeepFilenames()).toEqual({ cited: [rowless], pinned: [] });
    } finally {
      idx.close();
    }
  });

  test("a pinned block keeps its sources across a same-block rewrite until an explicit unpin (R4V-2)", async () => {
    const idx = await Index.create(dbPath);
    try {
      const fileA = seedRow(idx, "pinned|a");
      const fileB = seedRow(idx, "pinned|b");
      const first = handbookWith([{ header: "pinned", flags: ["pinned: user"], citations: [fileA] }]);
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(first), {
          syncedAt: "2026-01-01T00:00:00.000Z",
          contentHash: memoryBlocksToken(first),
        });
      });
      expect(idx.blockKeepFilenames()).toEqual({ cited: [], pinned: [fileA] });

      // SAME header + SAME pinned flag, citation replaced. The pin is a user
      // guarantee, so the old source must survive the rebuild: deleting it here
      // would make it a prune candidate on the very next plan.
      const rewritten = handbookWith([{ header: "pinned", flags: ["pinned: user"], citations: [fileB] }]);
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(rewritten), {
          syncedAt: "2026-01-02T00:00:00.000Z",
          contentHash: memoryBlocksToken(rewritten),
        });
      });
      expect(idx.blockKeepFilenames().pinned.sort()).toEqual([fileA, fileB].sort());
      const block = idx.blocksList()[0];
      expect(block?.lastReinforcedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(block?.firstSeenAt).toBe("2026-01-01T00:00:00.000Z");

      // An explicit unpin restores normal replacement: the citation the
      // handbook no longer carries stops being keep evidence.
      const unpinned = handbookWith([{ header: "pinned", citations: [fileB] }]);
      idx.withTransaction(() => {
        idx.blocksReplace(parseMemoryBlocks(unpinned), {
          syncedAt: "2026-01-03T00:00:00.000Z",
          contentHash: memoryBlocksToken(unpinned),
        });
      });
      expect(idx.blockKeepFilenames().pinned).toEqual([]);
      expect(idx.blockSources().map((source) => source.artifactFilename)).toEqual([fileB]);
    } finally {
      idx.close();
    }
  });
});

describe("schema v12 ad_hoc_notes provenance and revoke", () => {
  test("provenance lands, only a never-applied note is revocable, and refusal is explicit", async () => {
    const idx = await Index.create(dbPath);
    try {
      const createdAt = "2026-01-01T00:00:00.000Z";
      idx.noteAdd({
        id: "note-open",
        filename: "open.md",
        kind: "remember",
        content: "open fact",
        createdAt,
        sessionId: "session-1",
        origin: "memory_remember",
      });
      idx.noteAdd({ id: "note-applied", filename: "applied.md", kind: "remember", content: "merged", createdAt, applied: true });
      const open = idx.noteGet("note-open");
      expect(open?.sessionId).toBe("session-1");
      expect(open?.origin).toBe("memory_remember");
      expect(open?.revokedAt).toBeNull();
      expect(idx.noteGet("note-applied")?.sessionId).toBeNull();

      const revokedAt = "2026-01-02T00:00:00.000Z";
      expect(idx.noteRevoke("note-open", revokedAt)).toBe("revoked");
      expect(idx.noteGet("note-open")?.revokedAt).toBe(revokedAt);
      expect(idx.noteRevoke("note-open", "2026-01-03T00:00:00.000Z")).toBe("already_revoked");
      expect(idx.noteGet("note-open")?.revokedAt).toBe(revokedAt);
      // An applied note is already part of memory: revoking the row would
      // silently rewrite committed memory.
      expect(idx.noteRevoke("note-applied", revokedAt)).toBe("applied");
      expect(idx.noteGet("note-applied")?.revokedAt).toBeNull();
      expect(idx.noteRevoke("missing", revokedAt)).toBe("not_found");
    } finally {
      idx.close();
    }
  });
});

