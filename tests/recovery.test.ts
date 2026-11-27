/**
 * A1 recovery/durability: unit + integration coverage for the generation
 * crash protocol (S1–S5, P1-1/P1-2), the read-face degradation and the
 * conflict parking rules. Real SIGKILL / cross-process cases live in
 * tests/recovery-crash.test.ts.
 *
 * Matrix mapping (ROADMAP §7 + PLAN-REVIEW §6):
 *  T1 prepare crash            -> "T1: a prepared-but-unapplied generation"
 *  T2 apply mid-crash          -> "T2: a partially applied generation"
 *  T3 SQLite txn crash         -> crash file (real SIGKILL inside BEGIN)
 *  T4 COMMIT-then-crash        -> "T4: recovery forwards only the committed
 *                                 generation" + ":616 uses the marker"
 *  T5/T10 hand-edit conflict   -> "T5/T10: a hand edit parks the generation"
 *  T6 provider error           -> "T6: a failing provider commits nothing"
 *  T7 prune failure            -> A2 scope (TODO: prune owner)
 *  T8 restore CAS              -> A8 scope (TODO: restore owner)
 *  T9 stale manifest           -> "T9: a stale manifest is isolated"
 *  T11 lease fencing           -> "T11: ..." (three tests)
 *  T12 recovery crashed again  -> crash file (SIGKILL mid-recovery) +
 *                                 "T12: a failed pass can be repaired"
 *  T13 recovery failure aborts -> "T13: recovery failure aborts the run"
 *  paused                      -> "T11: paused store recovery is skipped"
 *  read-only                   -> a true EROFS store is not reproducible under
 *                                 root in CI; the corrupt-staged-side tests
 *                                 cover the same "cannot write safely" branch
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addAdHocNote } from "../src/core/adhoc.js";
import { artifactFilenameForId, artifactIdForRolloutKey } from "../src/core/artifacts.js";
import { generationRecoveryOptions, RuleConsolidateProvider, recoverWorkspaceState, runConsolidation, syncArtifacts } from "../src/core/consolidate.js";
import { MemcurioAdapter } from "../src/engine.js";
import type { ConsolidatePlan } from "../src/core/consolidate.js";
import { Index } from "../src/core/db.js";
import {
  applyGeneration,
  clearRecoveryConflict,
  inspectConflictBundles,
  isRecoveryPending,
  prepareGeneration,
  readRecoveryPending,
  RecoveryPendingError,
  recoverPendingGenerations,
  unresolvedConflictBundles,
} from "../src/core/generation.js";
import type { GenerationManifest } from "../src/core/generation.js";
import { renderMemoryContext } from "../src/core/inject.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { readMemory } from "../src/core/read.js";
import { searchMemory } from "../src/core/search.js";
import { loadBaseline, readWorkspaceText, writeWorkspaceText } from "../src/core/workspace.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recovery-"));
  ensureLayout(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const OWNER = "recovery-test-owner";

function snapshot(present: boolean, content = ""): { present: boolean; content: string } {
  return { present, content };
}

function memorySnapshot(rel: string): { present: boolean; content: string } {
  const path = join(dir, "memory", rel);
  return existsSync(path) ? { present: true, content: readFileSync(path, "utf-8") } : snapshot(false);
}

function prepareMemoryChange(id: string, seq: number, owner = OWNER, next = "new memory\n"): GenerationManifest {
  return prepareGeneration(
    dir,
    id,
    { "MEMORY.md": memorySnapshot("MEMORY.md"), "memory_summary.md": memorySnapshot("memory_summary.md") },
    { "MEMORY.md": snapshot(true, next), "memory_summary.md": snapshot(true, next) },
    {},
    {},
    { owner, seq },
  );
}

function seedStore(): void {
  writeWorkspaceText(dir, "MEMORY.md", "old memory\n");
  writeWorkspaceText(dir, "memory_summary.md", "old summary\n");
}

async function auditActions(limit = 60): Promise<string[]> {
  const idx = await Index.create(indexDb(dir));
  try {
    return idx.auditRecent(limit).map((row) => String(row.action));
  } finally {
    idx.close();
  }
}

async function waitForAudit(action: string): Promise<boolean> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if ((await auditActions()).includes(action)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

describe("read-face degradation while recovery is pending (P1-1)", () => {
  test("inject/read/search degrade and audit, then recover to normal", async () => {
    seedStore();
    prepareMemoryChange("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1);
    expect(isRecoveryPending(dir)).toBe(true);
    // Injection skips the summary instead of injecting a mixed view.
    expect(renderMemoryContext(dir)).toBe("");
    // Read returns a safe placeholder, never the half-state content.
    const read = await readMemory(dir, { path: "MEMORY.md" });
    expect(read.content).toContain("crash recovery is pending");
    expect(read.truncated).toBe(true);
    // Search degrades to no hits.
    expect((await searchMemory(dir, "memory", 5)).hits).toEqual([]);
    expect(await waitForAudit("recovery.degraded")).toBe(true);
    // Recovery resolves the manifest (no marker yet -> rollback) and clears
    // the degradation marker; the read face serves content again.
    expect(recoverPendingGenerations(dir, { seq: 0 }).recovered).toEqual(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:rollback"]);
    expect(isRecoveryPending(dir)).toBe(false);
    expect(renderMemoryContext(dir)).toContain("old summary");
    expect((await readMemory(dir, { path: "MEMORY.md" })).content).toBe("old memory\n");
    expect((await searchMemory(dir, "old memory", 5)).hits.length).toBeGreaterThan(0);
  });
});

describe("T1/T2: crash windows", () => {
  test("T1: a prepared-but-unapplied generation rolls back; readers never see it", async () => {
    seedStore();
    prepareMemoryChange("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 1);
    expect((await searchMemory(dir, "new memory", 3)).hits).toEqual([]);
    const result = recoverPendingGenerations(dir, { seq: 0 });
    expect(result.recovered).toEqual(["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:rollback"]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("old summary\n");
    expect(loadBaseline(dir)).toEqual({});
    expect(isRecoveryPending(dir)).toBe(false);
  });

  test("T2: a partially applied generation is rolled back, never left mixed", async () => {
    writeWorkspaceText(dir, "MEMORY.md", "alpha\n");
    writeWorkspaceText(dir, "memory_summary.md", "alpha summary\n");
    const generation = prepareMemoryChange("cccccccccccccccccccccccccccccccc", 1, OWNER, "beta\n");
    expect(() => applyGeneration(dir, generation, "after", { failAfter: 1 })).toThrow(/injected generation failure/);
    // Half-applied on disk: exactly one target is already the new side (the
    // apply sorts by "kind/rel": memory_summary.md < MEMORY.md).
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("beta\n");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("alpha\n");
    // Readers are fenced off while the mixed state exists.
    expect(isRecoveryPending(dir)).toBe(true);
    expect((await searchMemory(dir, "new memory", 3)).hits).toEqual([]);
    // Rollback restores BOTH files to the old generation.
    expect(recoverPendingGenerations(dir, { seq: 0 }).recovered).toEqual(["cccccccccccccccccccccccccccccccc:rollback"]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("alpha\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("alpha summary\n");
    expect((await searchMemory(dir, "beta", 3)).hits).toEqual([]);
    expect((await searchMemory(dir, "alpha", 3)).hits.length).toBeGreaterThan(0);
  });
});

describe("T4: the committed generation wins", () => {
  test("recovery forwards only the generation the database committed", () => {
    seedStore();
    const generation = prepareMemoryChange("dddddddddddddddddddddddddddddddd", 4);
    expect(() => applyGeneration(dir, generation, "after", { failAfter: 1 })).toThrow();
    const result = recoverPendingGenerations(dir, { marker: generation.id, seq: 4 });
    expect(result.recovered).toEqual([`${generation.id}:forward`]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("new memory\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("new memory\n");
    expect(isRecoveryPending(dir)).toBe(false);
    expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(false);
  });

  test("syncArtifacts' abort path uses the committed marker (:616), never rolls a commit back", async () => {
    seedStore();
    const generation = prepareMemoryChange("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", 3);
    // Publish the commit marker exactly like the commit transaction does.
    const idx = await Index.create(indexDb(dir));
    try {
      idx.withTransaction(() => {
        idx.metaSet("consolidation_generation", generation.id);
        idx.metaSet("consolidation_generation_seq", String(generation.seq));
      });
    } finally {
      idx.close();
    }
    // A syncArtifacts call whose own apply fails mid-way (oversized artifact).
    const plan: ConsolidatePlan = {
      selected: [],
      pruned: [],
      artifacts: { "raw_memories.md": "# Raw Memories\n\nNo raw memories yet.\n", "rollout_summaries/huge.md": "x".repeat(1024 * 1024 + 16) },
      notes: [],
      diff: [],
      preview: "test",
      changed: true,
    };
    const reader = await Index.create(indexDb(dir));
    let recoveryOptions: Parameters<typeof syncArtifacts>[3];
    try {
      const committed = reader.consolidationGeneration();
      recoveryOptions = {
        ...(committed.id !== undefined ? { marker: committed.id } : {}),
        seq: committed.seq,
        isLeaseLive: () => false,
      };
    } finally {
      reader.close();
    }
    expect(() => syncArtifacts(dir, plan, { owner: "sync-owner", seq: generation.seq + 1 }, recoveryOptions)).toThrow(/exceeds/);
    // The pending committed generation was finished forward, not rolled back.
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("new memory\n");
    expect(isRecoveryPending(dir)).toBe(false);
    expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(false);
  });
});

describe("T5/T10: hand-edit conflict parking", () => {
  test("a hand edit on a recovery side parks the generation and blocks the store", async () => {
    seedStore();
    prepareMemoryChange("ffffffffffffffffffffffffffffffff", 1);
    // The user edits the handbook after the generation was staged: recovery
    // must never overwrite it, neither forward nor backward.
    writeWorkspaceText(dir, "MEMORY.md", "user hand edit\n");
    await expect(runConsolidation(dir, new RuleConsolidateProvider(), { execute: true })).rejects.toBeInstanceOf(
      RecoveryPendingError,
    );
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("user hand edit\n");
    expect(isRecoveryPending(dir)).toBe(true);
    const bundles = inspectConflictBundles(dir);
    expect(bundles).toHaveLength(1);
    expect(bundles[0]?.blocking).toBe(true);
    const bundlePath = bundles[0]?.path ?? "";
    expect(readFileSync(join(bundlePath, "current", "workspace", "MEMORY.md"), "utf-8")).toBe("user hand edit\n");
    expect(existsSync(join(bundlePath, "generation", "workspace", "after", "MEMORY.md"))).toBe(true);
    expect(await waitForAudit("recovery.conflict")).toBe(true);
    // Operator resolution clears the block.
    expect(clearRecoveryConflict(dir, "ffffffffffffffffffffffffffffffff")).toBe(true);
    expect(isRecoveryPending(dir)).toBe(false);
  });
});

describe("T9: stale manifest isolation", () => {
  test("a stale manifest is isolated without writing and does not block commits", async () => {
    await addAdHocNote(dir, "remember this fact", "remember");
    const first = await runConsolidation(dir, new RuleConsolidateProvider(), { execute: true });
    expect(first.message).toContain("consolidated");
    const idx = await Index.create(indexDb(dir));
    let committed: { id?: string; seq: number } = { seq: 0 };
    try {
      committed = idx.consolidationGeneration();
    } finally {
      idx.close();
    }
    expect(committed.id).toBeDefined();
    expect(committed.seq).toBeGreaterThanOrEqual(1);
    // Plant a manifest claiming the already-committed sequence under another
    // id (a stale prepare): it must never write over the commit.
    const committedMemory = readWorkspaceText(dir, "MEMORY.md");
    prepareGeneration(
      dir,
      "99999999999999999999999999999999",
      { "MEMORY.md": snapshot(true, "stale before\n") },
      { "MEMORY.md": snapshot(true, "stale after\n") },
      {},
      {},
      { owner: OWNER, seq: committed.seq },
    );
    await addAdHocNote(dir, "another fact", "remember");
    const second = await runConsolidation(dir, new RuleConsolidateProvider(), { execute: true });
    expect(second.message).toContain("consolidated");
    expect(readWorkspaceText(dir, "MEMORY.md")).toContain(committedMemory.trim());
    expect(readWorkspaceText(dir, "MEMORY.md")).not.toContain("stale after");
    const bundles = inspectConflictBundles(dir);
    expect(bundles).toHaveLength(1);
    expect(bundles[0]?.blocking).toBe(false);
    expect(existsSync(join(dir, "state", "consolidation", "99999999999999999999999999999999"))).toBe(false);
    expect(isRecoveryPending(dir)).toBe(false);
    expect(clearRecoveryConflict(dir, "99999999999999999999999999999999")).toBe(true);
  });
});

describe("T11: lease fencing", () => {
  test("a busy lease skips recovery without failing adoption; expiry recovers", async () => {
    seedStore();
    const generation = prepareGeneration(
      dir,
      "abababababababababababababababab",
      { "MEMORY.md": snapshot(true, "old memory\n") },
      { "MEMORY.md": snapshot(true, "new memory\n") },
      {},
      {},
      { owner: "live-writer", seq: 1 },
    );
    const live = await Index.create(indexDb(dir));
    try {
      expect(live.consolidationAcquire("workspace", "live-writer", new Date().toISOString(), 60_000)).toBe(true);
    } finally {
      live.close();
    }
    // Contention is not failure: adoption continues and the manifest stays.
    const skipped = await recoverWorkspaceState(dir, { reason: "test" });
    expect(skipped.status).toBe("skipped");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(true);
    expect(isRecoveryPending(dir)).toBe(true);
    // The live writer disappeared; its lease is stale, so recovery fences by
    // owner and rolls the abandoned generation back.
    const release = await Index.create(indexDb(dir));
    try {
      release.driver.run("UPDATE consolidation_leases SET lease_until = ? WHERE lease_key = ?", [
        new Date(Date.now() - 1000).toISOString(),
        "workspace",
      ]);
    } finally {
      release.close();
    }
    const recovered = await recoverWorkspaceState(dir, { reason: "test" });
    expect(recovered.status).toBe("recovered");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(isRecoveryPending(dir)).toBe(false);
  });

  test("recovery never touches a manifest whose owner lease is live", async () => {
    seedStore();
    prepareGeneration(
      dir,
      "babababababababababababababababa",
      { "MEMORY.md": snapshot(true, "old memory\n") },
      { "MEMORY.md": snapshot(true, "new memory\n") },
      {},
      {},
      { owner: "live-writer", seq: 1 },
    );
    const live = await Index.create(indexDb(dir));
    try {
      live.consolidationAcquire("workspace", "live-writer", new Date().toISOString(), 60_000);
    } finally {
      live.close();
    }
    const idx = await Index.create(indexDb(dir));
    let marker: { id?: string; seq: number } = { seq: 0 };
    try {
      marker = idx.consolidationGeneration();
    } finally {
      idx.close();
    }
    let pending: RecoveryPendingError | undefined;
    try {
      recoverPendingGenerations(dir, {
        ...(marker.id !== undefined ? { marker: marker.id } : {}),
        seq: marker.seq,
        isLeaseLive: () => true,
      });
    } catch (err) {
      if (err instanceof RecoveryPendingError) {
        pending = err;
      } else {
        throw err;
      }
    }
    expect(pending?.result.skipped).toEqual(["babababababababababababababababa:skip-lease"]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
  });

  test("R1R-3: an owner-held lease does not fence its own failed generation (immediate rollback)", async () => {
    seedStore();
    const generation = prepareMemoryChange("acacacacacacacacacacacacacacacac", 1, "own-writer");
    // The commit apply fails after the first (only) target was written; the
    // database has no commit for this generation.
    expect(() => applyGeneration(dir, generation, "after", { failAfter: 1 })).toThrow(/injected generation failure/);
    // One target was written before the injected failure: a half-applied
    // generation the immediate rollback must converge.
    expect(readWorkspaceText(dir, "MEMORY.md") !== "old memory\n" || readWorkspaceText(dir, "memory_summary.md") !== "old summary\n").toBe(true);
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.consolidationAcquire("workspace", "own-writer", new Date().toISOString(), 60_000)).toBe(true);
      // The plain options treat the CALLER's live lease as a live writer and
      // skip its own manifest — the "immediate rollback" was a no-op.
      let skipped: RecoveryPendingError | undefined;
      try {
        recoverPendingGenerations(dir, generationRecoveryOptions(idx));
      } catch (err) {
        if (err instanceof RecoveryPendingError) {
          skipped = err;
        } else {
          throw err;
        }
      }
      expect(skipped?.result.skipped).toEqual([`${generation.id}:skip-lease`]);
      expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(true);
      // Owner-dead options (used by every failure path under the live lease)
      // roll the generation back immediately.
      const result = recoverPendingGenerations(dir, generationRecoveryOptions(idx, "own-writer"));
      expect(result.recovered).toContain(`${generation.id}:rollback`);
      expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
      expect(readWorkspaceText(dir, "memory_summary.md")).toBe("old summary\n");
      expect(isRecoveryPending(dir)).toBe(false);
    } finally {
      idx.consolidationRelease("workspace", "own-writer");
      idx.close();
    }
  });

  test("the apply fence stops writing when the lease is lost (ContentionError 后不写)", () => {
    seedStore();
    const generation = prepareMemoryChange("cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", 1);
    let calls = 0;
    expect(() =>
      applyGeneration(dir, generation, "after", {
        fence: () => {
          calls += 1;
          if (calls > 1) {
            throw new Error("workspace lease lost");
          }
        },
      }),
    ).toThrow(/workspace lease lost/);
    expect(calls).toBe(2);
    expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(true);
    expect(recoverPendingGenerations(dir, { seq: 0 }).recovered).toEqual([`${generation.id}:rollback`]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
  });

  test("a paused store skips recovery without writing", async () => {
    seedStore();
    const generation = prepareMemoryChange("dededeadedededeadedededeadededede", 1);
    const outcome = await recoverWorkspaceState(dir, { reason: "test", isPaused: () => true });
    expect(outcome.status).toBe("skipped");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(existsSync(join(dir, "state", "consolidation", generation.id))).toBe(true);
    const resumed = await recoverWorkspaceState(dir, { reason: "test" });
    expect(resumed.status).toBe("recovered");
    expect(isRecoveryPending(dir)).toBe(false);
  });
});

describe("T12: a failed recovery pass can be repaired and retried", () => {
  test("a torn staged side fails the pass; a repair lets the next pass finish", () => {
    seedStore();
    const generation = prepareMemoryChange("fefefefefefefefefefefefefefefefe", 5);
    // Rollback reads the staged BEFORE side; tear the second target's side so
    // the first target is applied and the pass must fail on the torn one.
    const stagedBefore = join(dir, "state", "consolidation", generation.id, "workspace", "before", "MEMORY.md");
    writeFileSync(stagedBefore, "torn content\n");
    let first: RecoveryPendingError | undefined;
    try {
      recoverPendingGenerations(dir, { seq: 0 });
    } catch (err) {
      if (err instanceof RecoveryPendingError) {
        first = err;
      } else {
        throw err;
      }
    }
    expect(first?.result.failed).toHaveLength(1);
    expect(isRecoveryPending(dir)).toBe(true);
    // Operator repair: restore the staged content and its recorded hash. The
    // first target may already be applied — idempotence must tolerate that.
    const generationDir = join(dir, "state", "consolidation", generation.id);
    const manifest = JSON.parse(readFileSync(join(generationDir, "manifest.json"), "utf-8")) as GenerationManifest;
    const target = manifest.targets.find((item) => item.kind === "workspace" && item.rel === "MEMORY.md");
    if (target === undefined) {
      throw new Error("the repaired staged target is missing from the manifest");
    }
    writeFileSync(stagedBefore, "old memory\n");
    target.before.hash = createHash("sha256")
      .update(JSON.stringify({ present: true, content: "old memory\n" }))
      .digest("hex");
    writeFileSync(join(generationDir, "manifest.json"), JSON.stringify(manifest));
    const second = recoverPendingGenerations(dir, { seq: 0 });
    expect(second.recovered).toEqual([`${generation.id}:rollback`]);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("old summary\n");
    expect(isRecoveryPending(dir)).toBe(false);
  });
});

describe("T13: recovery failure aborts the consolidation run", () => {
  test("a corrupt manifest stops runConsolidation before any plan/commit", async () => {
    writeWorkspaceText(dir, "MEMORY.md", "old memory\n");
    await addAdHocNote(dir, "pending note that would be committed", "remember");
    const generation = prepareMemoryChange("acacacacacacacacacacacacacacacac", 1);
    // A corrupt staged BEFORE side makes the rollback fail permanently, so
    // recovery can never make the store safe and the run must abort.
    writeFileSync(join(dir, "state", "consolidation", generation.id, "workspace", "before", "MEMORY.md"), "corrupt\n");
    await expect(runConsolidation(dir, new RuleConsolidateProvider(), { execute: true })).rejects.toBeInstanceOf(RecoveryPendingError);
    // Nothing was committed: baseline untouched, note still pending, marker on.
    expect(loadBaseline(dir)).toEqual({});
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(isRecoveryPending(dir)).toBe(true);
    expect(readRecoveryPending(dir)?.stage).toBe("prepared");
    expect(await waitForAudit("recovery.pending")).toBe(true);
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.consolidationGeneration().id).toBeUndefined();
      expect(idx.noteList().every((note) => !note.applied)).toBe(true);
    } finally {
      idx.close();
    }
    expect(unresolvedConflictBundles(dir)).toHaveLength(0);
  });

  test("T6: a failing provider commits nothing and leaves no pending generation", async () => {
    await addAdHocNote(dir, "a note", "remember");
    const provider = {
      name: "failing",
      async consolidate(): Promise<never> {
        throw new Error("provider exploded");
      },
    };
    await expect(runConsolidation(dir, provider, { execute: true })).rejects.toThrow(/provider exploded/);
    expect(isRecoveryPending(dir)).toBe(false);
    expect(loadBaseline(dir)).toEqual({});
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.noteList().every((note) => !note.applied)).toBe(true);
      expect(idx.stageList()).toEqual([]);
    } finally {
      idx.close();
    }
  });
});

/** R2-1 regression: the engine's entry-side retention prune used to run BEFORE
 *  crash recovery. A generation crashed between apply(after) and COMMIT leaves
 *  the after-side handbook on disk; the prune read its citations, deleted the
 *  evidence only the ROLLBACK (before) side cited, and recovery then restored a
 *  dangling citation that no model-backed consolidation could ever commit. */
describe("entry retention prune vs crash recovery (R2-1)", () => {
  const SUMMARY = ["v1", "", "## User Profile", "", "- profile line", "", "## User preferences", "", "## General Tips", "", "## What's in Memory", "", "- (no memory yet)", ""].join("\n");

  async function seedRetentionRow(rolloutKey: string, sourceUpdatedAt: string): Promise<string> {
    const idx = await Index.create(indexDb(dir));
    try {
      idx.stageRestore({
        rolloutKey,
        rawMemory: `raw for ${rolloutKey}`,
        rolloutSummary: `summary for ${rolloutKey}`,
        rolloutSlug: rolloutKey.replaceAll("|", "-"),
        sourceUpdatedAt,
        checkpointRank: 2,
        checkpointSourceEvent: "session_end",
        generatedAt: new Date().toISOString(),
        lastUsage: null,
        usageCount: 0,
        status: "pending",
      });
    } finally {
      idx.close();
    }
    const filename = artifactFilenameForId(artifactIdForRolloutKey(rolloutKey));
    writeWorkspaceText(dir, `rollout_summaries/${filename}`, `evidence for ${rolloutKey}`);
    return filename;
  }

  function handbook(entries: Array<{ group: string; file: string }>): string {
    return entries
      .map((entry) => [
        `# Task Group: ${entry.group}`,
        "scope: test",
        "applies_to: cwd=all",
        "",
        "## Task 1: work",
        "",
        "- durable fact",
        "",
        "### rollout_summary_files",
        "",
        `- rollout_summaries/${entry.file}`,
        "",
      ].join("\n"))
      .join("\n");
  }

  /** Simulate the T2/T3 window: after-side applied to disk, DB marker never
   *  committed, only the before/after MEMORY.md sides staged. */
  function crashAfterApply(id: string, beforeMemory: string, afterMemory: string): void {
    writeWorkspaceText(dir, "MEMORY.md", afterMemory);
    writeWorkspaceText(dir, "memory_summary.md", SUMMARY);
    const generation = prepareGeneration(
      dir,
      id,
      { "MEMORY.md": snapshot(true, beforeMemory), "memory_summary.md": snapshot(true, SUMMARY) },
      { "MEMORY.md": snapshot(true, afterMemory), "memory_summary.md": snapshot(true, SUMMARY) },
      {},
      {},
      { owner: "dead-writer", seq: 1 },
    );
    applyGeneration(dir, generation, "after");
  }

  test("the engine recovers the pending generation before pruning its rollback evidence", async () => {
    const keepFile = await seedRetentionRow("test|r2one-keep", new Date().toISOString());
    const rollbackFile = await seedRetentionRow("test|r2one-rollback", "2020-01-01T00:00:00.000Z");
    const before = handbook([
      { group: "keep", file: keepFile },
      { group: "rollback-only", file: rollbackFile },
    ]);
    const after = handbook([{ group: "keep", file: keepFile }]);
    crashAfterApply("r2one00000000000000000000000000", before, after);
    expect(isRecoveryPending(dir)).toBe(true);

    const adapter = new MemcurioAdapter({ root: dir });
    await adapter.maybeConsolidate();
    adapter.dispose();

    // Recovery ran first (its own audit namespace proves the entry gate), the
    // rollback restored the rolling-back handbook, and the retention prune no
    // longer deleted the evidence that side cites.
    expect(isRecoveryPending(dir)).toBe(false);
    const idx = await Index.create(indexDb(dir));
    try {
      const recovered = idx.rawAll<{ ns: string }>(
        "SELECT ns FROM audit WHERE action = 'recovery.generations'",
      );
      expect(recovered.some((row) => row.ns === "pre-prune")).toBe(true);
      expect(idx.stageGet("test|r2one-rollback")).toBeDefined();
      expect(idx.stageGet("test|r2one-keep")).toBeDefined();
    } finally {
      idx.close();
    }
    const memory = readWorkspaceText(dir, "MEMORY.md");
    expect(memory).toContain(`rollout_summaries/${rollbackFile}`);
    expect(existsSync(join(dir, "memory", "rollout_summaries", rollbackFile))).toBe(true);
  });

  test("a store that cannot be recovered skips the destructive prune and parks blocked(recovery)", async () => {
    const keepFile = await seedRetentionRow("test|r2one-keep2", new Date().toISOString());
    const rollbackFile = await seedRetentionRow("test|r2one-rollback2", "2020-01-01T00:00:00.000Z");
    const before = handbook([
      { group: "keep", file: keepFile },
      { group: "rollback-only", file: rollbackFile },
    ]);
    crashAfterApply("r2one00000000000000000000000001", before, handbook([{ group: "keep", file: keepFile }]));
    // A hand edit lands between the crash and the next run: the rollback target
    // is neither side, so recovery parks a blocking conflict and stays pending.
    writeWorkspaceText(dir, "MEMORY.md", handbook([{ group: "hand", file: keepFile }]));
    const adapter = new MemcurioAdapter({ root: dir });
    await adapter.maybeConsolidate();
    adapter.dispose();

    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.metaGet("consolidation_auto_kind")).toBe("recovery");
      const skipped = idx.rawAll<{ detail: string }>(
        "SELECT detail FROM audit WHERE action = 'prune.failed' AND detail LIKE '%crash recovery is pending%'",
      );
      expect(skipped.length).toBeGreaterThan(0);
      // Nothing destructive ran: the rollback-only evidence is still on disk.
      expect(idx.stageGet("test|r2one-rollback2")).toBeDefined();
    } finally {
      idx.close();
    }
    expect(existsSync(join(dir, "memory", "rollout_summaries", rollbackFile))).toBe(true);
    expect(unresolvedConflictBundles(dir).length).toBeGreaterThan(0);
  });
});
