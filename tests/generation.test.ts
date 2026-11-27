import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  applyGeneration,
  clearRecoveryConflict,
  GenerationConflictError,
  inspectConflictBundles,
  inspectGenerationManifests,
  isRecoveryPending,
  prepareGeneration,
  readRecoveryPending,
  RecoveryPendingError,
  recoverPendingGenerations,
  resolveConflictBundle,
  unresolvedConflictBundles,
} from "../src/core/generation.js";
import { Index } from "../src/core/db.js";
import type { GenerationRecoveryOptions, GenerationRecoveryResult, GenerationScope } from "../src/core/generation.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { readWorkspaceText, writeWorkspaceText } from "../src/core/workspace.js";

let root: string;

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

const OWNER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function scope(seq = 1, owner = OWNER): GenerationScope {
  return { owner, seq };
}

function recover(options: Partial<GenerationRecoveryOptions> = {}): GenerationRecoveryResult {
  return recoverPendingGenerations(root, { seq: 0, ...options });
}

function snapshot(present: boolean, content = ""): { present: boolean; content: string } {
  return { present, content };
}

describe("generation commit protocol", () => {
  test("rejects unsafe targets before leaving a generation directory", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    const id = "cccccccccccccccccccccccccccccccc";
    expect(() => prepareGeneration(
      root,
      id,
      {},
      { "../escape.md": snapshot(true, "unsafe\n") },
      {},
      {},
      scope(),
    )).toThrow(/invalid workspace path/);
    expect(existsSync(join(root, "state", "consolidation", id))).toBe(false);
  });

  test("prepare publishes the read-face degradation marker; a clean recovery clears it", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old memory\n");
    const generation = prepareGeneration(
      root,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      { "MEMORY.md": snapshot(true, "old memory\n") },
      { "MEMORY.md": snapshot(true, "new memory\n") },
      {},
      {},
      scope(3),
    );
    expect(isRecoveryPending(root)).toBe(true);
    expect(readRecoveryPending(root)?.id).toBe(generation.id);
    expect(readRecoveryPending(root)?.seq).toBe(3);
    const result = recover({ seq: 0 });
    expect(result.recovered).toEqual([`${generation.id}:rollback`]);
    expect(result.pending).toBe(false);
    expect(isRecoveryPending(root)).toBe(false);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old memory\n");
  });

  test("recovery discards a pre-manifest staging orphan", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    const id = "dddddddddddddddddddddddddddddddd";
    const orphan = join(root, "state", "consolidation", id);
    mkdirSync(orphan, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(orphan, old, old);
    expect(recover().recovered).toEqual([`${id}:discard-orphan`]);
    expect(existsSync(join(root, "state", "consolidation", id))).toBe(false);
  });

  test("rolls back a partially applied generation after a crash", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old memory\n");
    writeWorkspaceText(root, "memory_summary.md", "v1\nold\n");
    // The baseline guard compares against the real .baseline file.
    mkdirSync(join(root, "memory", ".baseline"), { recursive: true });
    writeFileSync(join(root, "memory", ".baseline", "MEMORY.md"), "old memory\n");

    const generation = prepareGeneration(
      root,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      {
        "MEMORY.md": snapshot(true, "old memory\n"),
        "memory_summary.md": snapshot(true, "v1\nold\n"),
      },
      {
        "MEMORY.md": snapshot(true, "new memory\n"),
        "memory_summary.md": snapshot(true, "v1\nnew\n"),
      },
      { "MEMORY.md": snapshot(true, "old memory\n") },
      { "MEMORY.md": snapshot(true, "new memory\n") },
      scope(2),
    );

    expect(() => applyGeneration(root, generation, "after", { failAfter: 1 })).toThrow(/injected generation failure/);
    expect(recover({ seq: 0 }).recovered).toEqual([`${generation.id}:rollback`]);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old memory\n");
    expect(readWorkspaceText(root, "memory_summary.md")).toBe("v1\nold\n");
    expect(existsSync(join(root, "state", "consolidation", generation.id))).toBe(false);
  });

  test("finishes the new side when SQLite already committed the generation", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const generation = prepareGeneration(
      root,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(7),
    );
    expect(() => applyGeneration(root, generation, "after", { failAfter: 1 })).toThrow();
    expect(recover({ marker: generation.id, seq: 7 }).recovered).toEqual([`${generation.id}:forward`]);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("new\n");
    expect(readdirSync(join(root, "state", "consolidation"))).toEqual([]);
    expect(isRecoveryPending(root)).toBe(false);
  });

  test("a stale manifest can never roll back a newer committed generation (S1)", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    // The newer generation already committed: DB marker (id=committed, seq=9).
    writeWorkspaceText(root, "MEMORY.md", "committed content\n");
    const stale = prepareGeneration(
      root,
      "cccccccccccccccccccccccccccccccc",
      { "MEMORY.md": snapshot(true, "stale before\n") },
      { "MEMORY.md": snapshot(true, "stale after\n") },
      {},
      {},
      scope(4),
    );
    // A stale prepare must be isolated without touching the workspace.
    const result = recover({ marker: "dddddddddddddddddddddddddddddddd", seq: 9 });
    expect(result.recovered).toEqual([`${stale.id}:isolate`]);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("committed content\n");
    expect(existsSync(join(root, "state", "consolidation", stale.id))).toBe(false);
    // Parked for inspection but non-blocking: the stale prepare never wrote.
    expect(inspectConflictBundles(root).map((bundle) => bundle.blocking)).toEqual([false]);
    expect(result.pending).toBe(false);
    expect(isRecoveryPending(root)).toBe(false);
    expect(clearRecoveryConflict(root, stale.id)).toBe(true);
  });

  test("a committed-phase manifest without the matching marker is never forwarded (S5)", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const generation = prepareGeneration(
      root,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(3),
    );
    // Simulate a crash after markGenerationCommitted but before the DB commit
    // (or a DB restored from an older snapshot): the phase alone proves
    // nothing, the manifest is parked instead of applied.
    writeFileSync(
      join(root, "state", "consolidation", generation.id, "manifest.json"),
      JSON.stringify({ ...generation, phase: "committed" }),
    );
    expect(() => recover({ marker: "ffffffffffffffffffffffffffffffff", seq: 1 })).toThrow(RecoveryPendingError);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old\n");
    expect(inspectConflictBundles(root).map((bundle) => bundle.blocking)).toEqual([true]);
    expect(clearRecoveryConflict(root, generation.id)).toBe(true);
    expect(isRecoveryPending(root)).toBe(false);
  });

  test("a marker id whose sequence disagrees is parked, never written (S1/S5)", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const generation = prepareGeneration(
      root,
      "34343434343434343434343434343434",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(6),
    );
    // DB says this generation committed, but the persisted sequence says 5:
    // an inconsistent marker can never authorize a write in either direction.
    expect(() => recover({ marker: generation.id, seq: 5 })).toThrow(RecoveryPendingError);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old\n");
    expect(inspectConflictBundles(root).map((bundle) => bundle.blocking)).toEqual([true]);
    expect(clearRecoveryConflict(root, generation.id)).toBe(true);
    expect(isRecoveryPending(root)).toBe(false);
  });

  test("legacy (version 1) manifests follow the old authenticated rules", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const downgrade = (id: string, phase: "prepared" | "committed"): void => {
      const directory = join(root, "state", "consolidation", id);
      const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf-8")) as Record<string, unknown>;
      const { seq: _seq, owner: _owner, ...legacy } = manifest;
      writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...legacy, version: 1, phase }));
    };
    // A legacy prepared manifest with no matching marker rolls back (the old
    // pre-upgrade behaviour, still behind the content guard).
    const prepared = prepareGeneration(
      root,
      "11111111111111111111111111111111",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "legacy new\n") },
      {},
      {},
      scope(1),
    );
    downgrade(prepared.id, "prepared");
    expect(recover({ seq: 0 }).recovered).toEqual([`${prepared.id}:rollback`]);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old\n");
    // A legacy committed-phase manifest without a matching marker is not
    // trusted (S5): it is parked without writing anything.
    const committedLegacy = prepareGeneration(
      root,
      "22222222222222222222222222222222",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "legacy committed new\n") },
      {},
      {},
      scope(2),
    );
    downgrade(committedLegacy.id, "committed");
    let isolated: RecoveryPendingError | undefined;
    try {
      recover({ seq: 0 });
    } catch (err) {
      if (err instanceof RecoveryPendingError) {
        isolated = err;
      } else {
        throw err;
      }
    }
    expect(isolated?.result.recovered).toContain(`${committedLegacy.id}:isolate`);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("old\n");
    expect(unresolvedConflictBundles(root)).toHaveLength(1);
    clearRecoveryConflict(root, committedLegacy.id);
  });

  test("a malformed target does not wedge recovery of later generations", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    const good = prepareGeneration(
      root,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      { "MEMORY.md": snapshot(false) },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(1),
    );
    const badId = "ffffffffffffffffffffffffffffffff";
    const badDir = join(root, "state", "consolidation", badId);
    mkdirSync(badDir, { recursive: true });
    writeFileSync(
      join(badDir, "manifest.json"),
      JSON.stringify({
        version: 2,
        id: badId,
        seq: 1,
        owner: OWNER,
        phase: "prepared",
        createdAt: "2026-08-10T00:00:00.000Z",
        // Structurally legal JSON, but the target is malformed (no before/after).
        targets: [{ kind: "workspace", rel: "MEMORY.md" }],
      }),
    );
    // The malformed manifest is rejected by structural validation, so it
    // never enters the recovery loop (nor wedges it): the good generation is
    // still rolled back, and the malformed one stays behind for doctor/repair.
    let pendingError: RecoveryPendingError | undefined;
    try {
      recover();
    } catch (err) {
      if (err instanceof RecoveryPendingError) {
        pendingError = err;
      } else {
        throw err;
      }
    }
    const recovered = pendingError?.result.recovered ?? [];
    expect(recovered.some((item) => item.startsWith(`${good.id}:`))).toBe(true);
    expect(recovered.some((item) => item.startsWith(`${badId}:`))).toBe(false);
    expect(existsSync(join(root, "state", "consolidation", good.id))).toBe(false);
    expect(existsSync(badDir)).toBe(true);
    // An unparseable manifest may hide a half-applied side: it keeps the read
    // face degraded until a human repairs or removes it.
    expect(isRecoveryPending(root)).toBe(true);
    expect(readRecoveryPending(root)?.stage).toBe("failed");
  });

  test("a JSON-level malformed manifest is reported as invalid, not wedging", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    const badId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const badDir = join(root, "state", "consolidation", badId);
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "manifest.json"), "{ broken");
    // An unparseable manifest may hide a half-applied side: recovery refuses
    // to continue past it (blocking) and reports it instead of wedging.
    let pendingError: RecoveryPendingError | undefined;
    try {
      recover();
    } catch (err) {
      if (err instanceof RecoveryPendingError) {
        pendingError = err;
      } else {
        throw err;
      }
    }
    expect(pendingError?.result.recovered).toEqual([]);
    expect(inspectGenerationManifests(root)).toEqual([{ id: badId, phase: "invalid" }]);
    expect(isRecoveryPending(root)).toBe(true);
  });
});

describe("generation content guard", () => {
  test("a hand edit parks the generation instead of being overwritten (S3)", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const generation = prepareGeneration(
      root,
      "abababababababababababababababab",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(1),
    );
    writeWorkspaceText(root, "MEMORY.md", "user hand edit\n");
    let conflict: GenerationConflictError | undefined;
    try {
      applyGeneration(root, generation, "after");
    } catch (err) {
      if (err instanceof GenerationConflictError) {
        conflict = err;
      } else {
        throw err;
      }
    }
    expect(conflict).toBeDefined();
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("user hand edit\n");
    // current + planned + manifest are parked, the manifest never retries.
    const bundle = conflict?.detail.bundlePath ?? "";
    expect(bundle).toContain(join("state", "conflicts", generation.id));
    expect(readFileSync(join(bundle, "current", "workspace", "MEMORY.md"), "utf-8")).toBe("user hand edit\n");
    expect(existsSync(join(bundle, "generation", "workspace", "after", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(bundle, "conflict.json"))).toBe(true);
    // A second recovery does not rewrite the user's content; the blocking
    // bundle keeps the store degraded until it is resolved.
    expect(() => recover({ seq: 0 })).toThrow(RecoveryPendingError);
    expect(isRecoveryPending(root)).toBe(true);
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("user hand edit\n");
    expect(clearRecoveryConflict(root, generation.id)).toBe(true);
    expect(isRecoveryPending(root)).toBe(false);
  });

  test("a symlinked target is rejected and parked, never followed", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "old\n");
    const generation = prepareGeneration(
      root,
      "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
      { "MEMORY.md": snapshot(true, "old\n") },
      { "MEMORY.md": snapshot(true, "new\n") },
      {},
      {},
      scope(1),
    );
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside\n");
    rmSync(join(root, "memory", "MEMORY.md"), { force: true });
    symlinkSync(outside, join(root, "memory", "MEMORY.md"));
    expect(() => applyGeneration(root, generation, "after")).toThrow(GenerationConflictError);
    expect(readFileSync(outside, "utf-8")).toBe("outside\n");
    expect(unresolvedConflictBundles(root)).toHaveLength(1);
    clearRecoveryConflict(root, generation.id);
  });
});
describe("conflict resolution (R1R-2)", () => {
  const CONFLICT_ID = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

  function stageConflictingGeneration(): void {
    writeWorkspaceText(root, "MEMORY.md", "old memory\n");
    writeWorkspaceText(root, "memory_summary.md", "old summary\n");
    const generation = prepareGeneration(
      root,
      CONFLICT_ID,
      { "MEMORY.md": snapshot(true, "old memory\n"), "memory_summary.md": snapshot(true, "old summary\n") },
      { "MEMORY.md": snapshot(true, "new memory\n"), "memory_summary.md": snapshot(true, "new summary\n") },
      {},
      {},
      scope(2),
    );
    // Targets sort by their "kind/rel" label, so memory_summary.md is applied
    // first and the hand edit on MEMORY.md parks the generation mid-apply (the
    // exact mixed generation review R1R-2 probe D reproduced).
    writeWorkspaceText(root, "MEMORY.md", "hand memory\n");
    expect(() => applyGeneration(root, generation, "after")).toThrow(GenerationConflictError);
  }

  test("rollback-to-before converges a mid-apply hand edit: applied side undone, hand edit kept, block cleared", async () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    stageConflictingGeneration();
    // Partial apply really happened: the summary side was written before the
    // hand edit on MEMORY.md parked the generation.
    expect(readWorkspaceText(root, "memory_summary.md")).toBe("new summary\n");
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("hand memory\n");
    expect(inspectConflictBundles(root)[0]?.blocking).toBe(true);
    const resolved = await resolveConflictBundle(root, CONFLICT_ID, "rollback-to-before");
    expect(resolved.written).toContain("workspace/memory_summary.md");
    expect(resolved.kept).toContain("workspace/MEMORY.md");
    expect(readWorkspaceText(root, "memory_summary.md")).toBe("old summary\n");
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("hand memory\n");
    expect(unresolvedConflictBundles(root)).toEqual([]);
    expect(isRecoveryPending(root)).toBe(false);
    const idx = await Index.create(indexDb(root));
    try {
      expect(idx.auditRecent(10).map((row) => String(row.action))).toContain("recovery.conflict_resolved");
    } finally {
      idx.close();
    }
  });

  test("accept-current finishes the committed generation and never overwrites the hand edit", async () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    stageConflictingGeneration();
    // The database committed this generation before the conflict: a forward
    // recovery must be able to finish it instead of pretending it never ran.
    const idx = await Index.create(indexDb(root));
    try {
      idx.withTransaction(() => {
        idx.metaSet("consolidation_generation", CONFLICT_ID);
        idx.metaSet("consolidation_generation_seq", "2");
      });
    } finally {
      idx.close();
    }
    const resolved = await resolveConflictBundle(root, CONFLICT_ID, "accept-current");
    expect(resolved.kept).toContain("workspace/MEMORY.md");
    // The summary side was already applied; the hand-written MEMORY.md wins.
    expect(readWorkspaceText(root, "MEMORY.md")).toBe("hand memory\n");
    expect(readWorkspaceText(root, "memory_summary.md")).toBe("new summary\n");
    expect(unresolvedConflictBundles(root)).toEqual([]);
    expect(isRecoveryPending(root)).toBe(false);
  });

  test("the database marker decides which resolution is legal", async () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    stageConflictingGeneration();
    await expect(resolveConflictBundle(root, CONFLICT_ID, "accept-current")).rejects.toThrow(/never committed/);
    const idx = await Index.create(indexDb(root));
    try {
      idx.withTransaction(() => {
        idx.metaSet("consolidation_generation", CONFLICT_ID);
        idx.metaSet("consolidation_generation_seq", "2");
      });
    } finally {
      idx.close();
    }
    await expect(resolveConflictBundle(root, CONFLICT_ID, "rollback-to-before")).rejects.toThrow(/database committed/);
    const resolved = await resolveConflictBundle(root, CONFLICT_ID, "accept-current");
    expect(resolved.kept).toContain("workspace/MEMORY.md");
    expect(resolved.unchanged).toContain("workspace/memory_summary.md");
  });
});

/** Round-3 review S1: every write/cleanup under state/ goes through the one
 *  state fence (paths.ts#assertStatePath), so a hand-placed symlink inside the
 *  state tree can never redirect a marker/manifest/archive write or a cleanup
 *  outside the store. */
describe("state tree fence (R3-S1)", () => {
  test("a symlinked recovery marker is refused and its target is never written", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    const outside = mkdtempSync(join("/tmp", "memcurio-outside-"));
    try {
      const victim = join(outside, "victim.txt");
      writeFileSync(victim, "ORIGINAL-USER-DATA\n");
      symlinkSync(victim, join(root, "state", "recovery_pending.json"));
      const id = "dddddddddddddddddddddddddddddddd";
      expect(() =>
        prepareGeneration(root, id, {}, { "MEMORY.md": snapshot(true, "after\n") }, {}, {}, scope()),
      ).toThrow(/symlink|unsafe state path/);
      expect(readFileSync(victim, "utf-8")).toBe("ORIGINAL-USER-DATA\n");
      // The aborted prepare removed its own generation directory.
      expect(existsSync(join(root, "state", "consolidation", id))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a symlinked state/ directory is refused before any state write", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    mkdirSync(join(root, "memory"), { recursive: true });
    const outside = mkdtempSync(join("/tmp", "memcurio-outside-"));
    try {
      symlinkSync(outside, join(root, "state"));
      const id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
      expect(() =>
        prepareGeneration(root, id, {}, { "MEMORY.md": snapshot(true, "after\n") }, {}, {}, scope()),
      ).toThrow(/symlink|unsafe state path/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("clearRecoveryConflict rejects a traversal id instead of deleting outside the store", () => {
    root = mkdtempSync(join("/tmp", "memcurio-generation-"));
    ensureLayout(root);
    expect(() => clearRecoveryConflict(root, "../../outside")).toThrow(/unsafe state path/);
  });
});
