import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { artifactFilenameForId, artifactIdForRolloutKey } from "../src/core/artifacts.js";
import { estimateTokens } from "../src/core/budget.js";
import { memoryBlocksToken, parseMemoryBlocks } from "../src/core/capacity.js";
import { currentMemoryKeepSet, RuleConsolidateProvider, runConsolidation } from "../src/core/consolidate.js";
import { Index } from "../src/core/db.js";
import { stageSession } from "../src/core/extract.js";
import { purgeRollout } from "../src/core/purge.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { executeRestore, listRestoreHistory, planRestore } from "../src/core/restore.js";
import { searchMemory } from "../src/core/search.js";
import { readSearchIndexMeta, refreshSearchIndex } from "../src/core/search-index.js";
import { readWorkspaceText, rolloutSlugs, writeRolloutSummary, writeWorkspaceText } from "../src/core/workspace.js";
import type { ExtractProvider, RolloutSnapshot, Stage1Output } from "../src/core/extract.js";

/** Selection windows are measured against the wall clock; keep fixture rows
 *  inside the default maxUnusedDays window. */
const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

let root: string;

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

const snapshot: RolloutSnapshot = {
  sessionId: "s-purge",
  workdir: "/tmp/purge",
  host: "codex",
  messages: 2,
  tools: ["edit"],
  files: ["MEMORY.md"],
  startedAt: daysAgo(6),
  endedAt: daysAgo(5),
};

class Provider implements ExtractProvider {
  readonly name = "purge-test";
  async extract(): Promise<Stage1Output> {
    return {
      rolloutKey: "codex|s-purge",
      rawMemory: "task_group: purge\n\n### Task 1: cleanup\n\nReusable knowledge:\n- remove safely",
      rolloutSummary: "# purge recap",
      rolloutSlug: "same-readable-slug",
      sourceUpdatedAt: snapshot.endedAt,
    };
  }
}

describe("hard purge", () => {

  test("a purge never grows memory_summary.md (the rule rebuild is guarded)", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-grow-"));
    ensureLayout(root);
    await stageSession(root, snapshot, new Provider());
    await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });

    // 20 Task Groups: the engine rebuild would add twelve router lines plus the
    // collapsed tail, while the current index is a single short line.
    const groups = Array.from(
      { length: 20 },
      (_, i) => `# Task Group: g${String(i + 1)}\nscope: cwd=/tmp\n\n## Task 1: t\n\n- f\n`,
    ).join("\n");
    writeWorkspaceText(root, "MEMORY.md", groups);
    writeWorkspaceText(
      root,
      "memory_summary.md",
      'v1\n\n## User Profile\n\n- p\n\n## User preferences\n\n## General Tips\n\n## What\'s in Memory\n\n- g1: see MEMORY.md "# Task Group: g1"\n',
    );

    const before = estimateTokens(readWorkspaceText(root, "memory_summary.md").trim());
    await purgeRollout(root, "codex|s-purge");
    const after = estimateTokens(readWorkspaceText(root, "memory_summary.md").trim());
    expect(after).toBeLessThanOrEqual(before);
  });

  test("a >1MiB hand-edited MEMORY.md does not block a privacy purge", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-oversize-"));
    ensureLayout(root);
    const idx = await Index.create(indexDb(root));
    try {
      idx.stageUpsert({
        rolloutKey: "codex|s-big",
        rawMemory: "raw",
        rolloutSummary: "# big recap",
        rolloutSlug: "big",
        sourceUpdatedAt: daysAgo(1),
      });
    } finally {
      idx.close();
    }
    const filler = Array.from({ length: 16_000 }, (_, i) => `- reusable fact ${String(i)} ${"x".repeat(64)}`).join("\n");
    const big = `# Task Group: keep\n\n${filler}\n\n# Task Group: drop\n\n### rollout_summary_files\n\n- rollout_summaries/big.md\n\nPRIVATE_PURGE_FACT\n`;
    expect(Buffer.byteLength(big, "utf-8")).toBeGreaterThan(1024 * 1024);
    writeFileSync(join(root, "memory", "MEMORY.md"), big, "utf-8");

    const result = await purgeRollout(root, "codex|s-big");
    expect(result).not.toBeNull();
    const after = readFileSync(join(root, "memory", "MEMORY.md"), "utf-8");
    expect(after).not.toContain("PRIVATE_PURGE_FACT");
    expect(after).not.toContain("Task Group: drop");
    expect(after).toContain("Task Group: keep");
  });

  test("removes local stage, artifact, queue/session data, markdown support, and named export records", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-"));
    ensureLayout(root);
    await stageSession(root, snapshot, new Provider());
    await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });
    const artifactFilename = artifactFilenameForId(artifactIdForRolloutKey("codex|s-purge"));
    writeWorkspaceText(
      root,
      "MEMORY.md",
      `${readWorkspaceText(root, "MEMORY.md")}\n# Task Group: legacy citation\n\n### rollout_summary_files\n\n- rollout_summaries/same-readable-slug.md\n\n# Task Group: mixed sensitive facts\n\nprivate fact A\n\n### rollout_summary_files\n\n- rollout_summaries/same-readable-slug.md\n- rollout_summaries/other-rollout.md\n\n# Task Group: citationless legacy output\n\nPRIVATE_SOURCE_FACT\n`,
    );
    writeWorkspaceText(root, "skills/private/SKILL.md", "# Private skill\n\nPRIVATE_SOURCE_FACT\n");
    writeWorkspaceText(root, "skills/related/SKILL.md", "# Related skill\n\nSee rollout_summaries/same-readable-slug.md\n");
    const exportPath = join(root, "backup.jsonl");
    writeFileSync(exportPath, `${JSON.stringify({ type: "stage1", rolloutKey: "codex|s-purge", rawMemory: "secret" })}\n`);

    const idx = await Index.create(indexDb(root));
    try {
      idx.recordSession("s-purge", "codex", "/tmp/purge", new Date().toISOString());
      idx.extractionEnqueue({
        idempotencyKey: "purge-job",
        host: "codex",
        sessionId: "s-purge",
        sourceEvent: "session_end",
        workdir: "/tmp/purge",
        evidenceRef: "sha256:purge",
        contentHash: "purge",
        snapshotJson: JSON.stringify(snapshot),
      });
      idx.audit("test", "codex|s-purge", "codex|s-purge secret detail");
    } finally {
      idx.close();
    }

    const result = await purgeRollout(root, "codex|s-purge", [exportPath]);
    expect(result?.artifactFilename).toBe(artifactFilename);
    expect(result?.exportRecords).toBe(1);
    expect(readFileSync(exportPath, "utf-8")).toBe("");
    expect(rolloutSlugs(root)).toEqual([]);
    expect(readWorkspaceText(root, "raw_memories.md")).toBe("# Raw Memories\n\nNo raw memories yet.\n");
    expect(readWorkspaceText(root, "MEMORY.md")).not.toContain("Task Group: purge");
    // Blocks citing only the purged artifact are removed; mixed and
    // citationless blocks are preserved so unrelated content survives.
    expect(readWorkspaceText(root, "MEMORY.md")).not.toContain("legacy citation");
    expect(readWorkspaceText(root, "MEMORY.md")).toContain("mixed sensitive facts");
    expect(readWorkspaceText(root, "MEMORY.md")).toContain("PRIVATE_SOURCE_FACT");
    expect(readWorkspaceText(root, "skills/private/SKILL.md")).toBe("# Private skill\n\nPRIVATE_SOURCE_FACT\n");
    expect(readWorkspaceText(root, "skills/related/SKILL.md")).toBe("");
    expect(result?.skillsRemoved).toBe(1);

    const idx2 = await Index.create(indexDb(root));
    try {
      expect(idx2.stageGet("codex|s-purge")).toBeUndefined();
      expect(idx2.extractionList()).toHaveLength(0);
      expect(idx2.driver.get("SELECT * FROM sessions WHERE session_id='s-purge'")).toBeNull();
      expect(idx2.auditRecent(20).some((row) => String(row.action) === "purge.hard")).toBe(true);
      expect(idx2.auditRecent(20).some((row) => String(row.detail).includes("codex|s-purge"))).toBe(false);
      expect(idx2.auditRecent(20).some((row) => String(row.detail).includes(artifactIdForRolloutKey("codex|s-purge")))).toBe(false);
    } finally {
      idx2.close();
    }
  });

  test("rebuilds from surviving published sources without projecting unrelated pending rows", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-"));
    ensureLayout(root);
    const idx = await Index.create(indexDb(root));
    try {
      idx.stageUpsert({
        rolloutKey: "codex|target",
        rawMemory: "task_group: target\ncwd: /tmp/target\n\n### Task 1\n\nReusable knowledge:\n- TARGET_PRIVATE_FACT",
        rolloutSummary: "target recap",
        rolloutSlug: "target",
        sourceUpdatedAt: daysAgo(5),
      });
      idx.stageUpsert({
        rolloutKey: "codex|survivor",
        rawMemory: "task_group: survivor\ncwd: /tmp/survivor\n\n### Task 1\n\nReusable knowledge:\n- SURVIVING_FACT",
        rolloutSummary: "survivor recap",
        rolloutSlug: "survivor",
        sourceUpdatedAt: daysAgo(5),
      });
    } finally {
      idx.close();
    }
    await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });
    const idx2 = await Index.create(indexDb(root));
    try {
      idx2.stageUpsert({
        rolloutKey: "codex|pending",
        rawMemory: "task_group: pending\n\nReusable knowledge:\n- UNSELECTED_PENDING_FACT",
        rolloutSummary: "pending recap",
        rolloutSlug: "pending",
        sourceUpdatedAt: daysAgo(4),
      });
    } finally {
      idx2.close();
    }

    await purgeRollout(root, "codex|target");
    const raw = readWorkspaceText(root, "raw_memories.md");
    const memory = readWorkspaceText(root, "MEMORY.md");
    expect(raw).toContain("SURVIVING_FACT");
    expect(memory).toContain("SURVIVING_FACT");
    expect(raw).not.toContain("TARGET_PRIVATE_FACT");
    expect(memory).not.toContain("TARGET_PRIVATE_FACT");
    expect(raw).not.toContain("UNSELECTED_PENDING_FACT");
    expect(memory).not.toContain("UNSELECTED_PENDING_FACT");
  });

  test("refuses a malformed named export before changing the store", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-"));
    ensureLayout(root);
    await stageSession(root, snapshot, new Provider());
    const exportPath = join(root, "broken.jsonl");
    writeFileSync(exportPath, "not-json\n");
    await expect(purgeRollout(root, "codex|s-purge", [exportPath])).rejects.toThrow(/malformed JSONL/);
    const idx = await Index.create(indexDb(root));
    try {
      expect(idx.stageGet("codex|s-purge")).toBeDefined();
    } finally {
      idx.close();
    }
  });

  test("the purge transaction cascades into the v12 block/FTS derived stores (R4C-2)", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-v12-"));
    ensureLayout(root);
    const key = "codex|s-purge-v12";
    const artifactFilename = artifactFilenameForId(artifactIdForRolloutKey(key));
    const TOKEN = "PURGED_ONLY_TOKEN";
    const seed = await Index.create(indexDb(root));
    try {
      seed.stageRestore({
        rolloutKey: key,
        rawMemory: `raw memory ${TOKEN}`,
        rolloutSummary: `# recap\n\n${TOKEN}\n`,
        rolloutSlug: "purge-v12",
        sourceUpdatedAt: daysAgo(400),
        checkpointRank: 2,
        checkpointSourceEvent: "session_end",
        generatedAt: daysAgo(1),
        lastUsage: null,
        usageCount: 0,
        status: "pending",
      });
    } finally {
      seed.close();
    }
    writeRolloutSummary(root, artifactFilename, `# recap\n\n${TOKEN}\n`);
    // TOKEN lives only in the artifact/raw memory, never in MEMORY.md, so any
    // surviving index row carrying it is attributable to the purged evidence.
    const memory = [
      "# Task Group: purged pinned",
      "scope: test",
      "pinned: user",
      "",
      "## Task 1: work",
      "",
      "- a pinned fact",
      "",
      "### rollout_summary_files",
      "",
      `- rollout_summaries/${artifactFilename}`,
      "",
    ].join("\n");
    writeWorkspaceText(root, "MEMORY.md", memory);
    writeWorkspaceText(
      root,
      "memory_summary.md",
      "v1\n\n## User Profile\n\n- p\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n\n- (no memory yet)\n",
    );
    const backfill = await Index.create(indexDb(root));
    try {
      backfill.withTransaction(() => {
        backfill.blocksReplace(parseMemoryBlocks(memory), {
          syncedAt: new Date().toISOString(),
          contentHash: memoryBlocksToken(memory),
        });
      });
    } finally {
      backfill.close();
    }
    await refreshSearchIndex(root);
    const rel = `rollout_summaries/${artifactFilename}`;
    const before = await Index.create(indexDb(root));
    try {
      expect(before.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM memory_fts WHERE rel = ?", [rel])[0]?.c ?? 0).toBeGreaterThan(0);
      expect(before.blockSources().some((row) => row.artifactFilename === artifactFilename)).toBe(true);
      expect(readSearchIndexMeta(before)).toBeDefined();
      expect(before.blocksList().some((block) => block.pinned)).toBe(true);
    } finally {
      before.close();
    }

    // A pre-v12 migration snapshot is a full copy of the old index and may
    // still contain the purged body; a hard purge must retire it too.
    const snapshotDir = join(root, "state", "snap");
    mkdirSync(snapshotDir, { recursive: true });
    const staleSnapshot = join(snapshotDir, "pre-v12-purge-test.sqlite");
    writeFileSync(staleSnapshot, "snapshot");

    await purgeRollout(root, key);
    expect(existsSync(staleSnapshot)).toBe(false);

    const after = await Index.create(indexDb(root));
    try {
      // The index body, its meta and the block sources are cleaned inside the
      // purge transaction: no later search/backfill is needed to close the leak.
      expect(after.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM memory_fts WHERE rel = ?", [rel])[0]?.c ?? 0).toBe(0);
      expect(after.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM memory_fts WHERE text LIKE ?", [`%${TOKEN}%`])[0]?.c ?? 0).toBe(0);
      expect(readSearchIndexMeta(after)).toBeUndefined();
      expect(after.memoryBlocksContentHash()).toBeUndefined();
      // A hard purge outranks a pin: the deleted artifact must not survive in
      // the pinned keep-set through memory_block_sources.
      expect(after.blockSources().filter((row) => row.artifactFilename === artifactFilename)).toEqual([]);
      const keep = currentMemoryKeepSet(root, after);
      expect(keep.pinned ?? []).not.toContain(artifactFilename);
      expect(keep.filenames).not.toContain(artifactFilename);
      // The next drain backfill rebuilds from the post-purge handbook and must
      // not resurrect the deleted filename.
      const healedMemory = readWorkspaceText(root, "MEMORY.md");
      after.withTransaction(() => {
        after.blocksReplace(parseMemoryBlocks(healedMemory), {
          syncedAt: new Date().toISOString(),
          contentHash: memoryBlocksToken(healedMemory),
        });
      });
      expect(after.blockKeepFilenames().pinned).not.toContain(artifactFilename);
      expect(after.blockSources().filter((row) => row.artifactFilename === artifactFilename)).toEqual([]);
      // The receipt proves the cascade ran with counts, without re-introducing
      // the purged filename into the audit surface.
      const receipt = after.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action = 'purge.hard'");
      expect(receipt[0]?.detail).toMatch(/derived_fts=[1-9]/);
      expect(receipt[0]?.detail).toMatch(/derived_sources=[1-9]/);
      expect(receipt[0]?.detail).toMatch(/snapshots=1/);
      expect(receipt[0]?.detail).not.toContain(artifactFilename);
    } finally {
      after.close();
    }
    // A later fts5 search rebuilds the index from the post-purge workspace and
    // must not find the deleted body.
    const searched = await searchMemory(root, TOKEN, 10, { backend: "fts5", trackUsage: false });
    expect(searched.hits).toHaveLength(0);
  });
});

/** R2-5: a hard purge overwrites the managed documents before deleting the
 *  evidence they cite; it now records the pre-purge image (origin=purge). */
describe("history production writers (R2-5)", () => {
  test("a hard purge snapshots the pre-purge documents; restoring deleted evidence is refused", async () => {
    root = mkdtempSync(join(tmpdir(), "purge-history-"));
    ensureLayout(root);
    const idx = await Index.create(indexDb(root));
    try {
      idx.stageUpsert({
        rolloutKey: "codex|purge-history-target",
        rawMemory: "task_group: target\n\n### Task 1\n\nReusable knowledge:\n- TARGET_FACT",
        rolloutSummary: "target recap",
        rolloutSlug: "target",
        sourceUpdatedAt: daysAgo(5),
      });
      idx.stageUpsert({
        rolloutKey: "codex|purge-history-survivor",
        rawMemory: "task_group: survivor\n\n### Task 1\n\nReusable knowledge:\n- SURVIVOR_FACT",
        rolloutSummary: "survivor recap",
        rolloutSlug: "survivor",
        sourceUpdatedAt: daysAgo(5),
      });
    } finally {
      idx.close();
    }
    await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });
    const preMemory = readWorkspaceText(root, "MEMORY.md");
    expect(preMemory).toContain("Task Group: target");
    await purgeRollout(root, "codex|purge-history-target");
    expect(readWorkspaceText(root, "MEMORY.md")).not.toContain("Task Group: target");

    const entry = listRestoreHistory(root, "MEMORY.md").find((item) => item.origin === "purge");
    expect(entry).toBeDefined();
    const idx2 = await Index.create(indexDb(root));
    try {
      const receipt = idx2.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action = 'purge.hard'");
      expect(receipt[0]?.detail).toContain("history=");
    } finally {
      idx2.close();
    }
    // The pre-purge handbook cites the purged artifact: the A8 provenance gate
    // refuses to resurrect a dangling citation instead of silently degrading.
    const plan = await planRestore(root, "MEMORY.md", entry?.entry as string);
    await expect(executeRestore(root, plan, { confirm: plan.confirm })).rejects.toMatchObject({
      code: "provenance-blocked",
    });
  });
});
