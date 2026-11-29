import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemcurioAdapter } from "../src/engine.js";
import { addAdHocNote } from "../src/core/adhoc.js";
import {
  ADHOC_HARD_BYTES,
  ADHOC_SOFT_BYTES,
  CAPACITY_BACKOFF_MS,
  CapacityError,
  CITATION_LINE_RE,
  citationLineFilename,
  GROUP_COUNT_HARD,
  GROUP_COUNT_SOFT,
  GROUP_HARD_BYTES,
  GROUP_SOFT_BYTES,
  MEMORY_HARD_BYTES,
  MEMORY_SOFT_BYTES,
  measureMemoryCapacity,
  measureWriteCapacity,
  parseBlockHeaderFlags,
  parseCitedRolloutFilenames,
  parseMemoryBlocks,
  parseMemoryGroups,
  memoryBlockId,
  memoryBlocksToken,
  shrinkSummaryIndexToBudget,
} from "../src/core/capacity.js";
import {
  LlmLoopConsolidateProvider,
  RuleConsolidateProvider,
  WorkspaceOversizedError,
  parseCitations,
  runConsolidation,
} from "../src/core/consolidate.js";
import type { ConsolidateInput, ConsolidateProvider } from "../src/core/consolidate.js";
import { Index } from "../src/core/db.js";
import { artifactFilenameForId, artifactIdForRolloutKey } from "../src/core/artifacts.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { readWorkspaceText, writeRolloutSummary, writeWorkspaceText } from "../src/core/workspace.js";
import { status as memoryStatus } from "../src/services/memory.js";
import { daysAgo } from "./support/clock.js";
import { scriptedChannel } from "./support/consolidate-fixtures.js";

const ADHOC_HEADER = "# Task Group: ad hoc (memcurio remember)";

function group(header: string, bodyBytes: number, citations: string[] = ["rollout-a.md"]): string {
  const cite = citations.map((name) => `- rollout_summaries/${name}`).join("\n");
  return `# Task Group: ${header}\nscope: test\napplies_to: cwd=all\n\n## Task 1: work\n\n${"x".repeat(bodyBytes)}\n\n### rollout_summary_files\n\n${cite}\n`;
}

function padded(totalBytes: number): string {
  return "y".repeat(totalBytes);
}

/** Seed one stage-1 row (artifact file name derived from the rollout key) so a
 *  retention test can observe the row and its rollout-summary file. */
async function seedRow(root: string, rolloutKey: string, sourceUpdatedAt: string, status: "pending" | "deleted" = "pending"): Promise<string> {
  const artifactFilename = artifactFilenameForId(artifactIdForRolloutKey(rolloutKey));
  const idx = await Index.create(indexDb(root));
  try {
    idx.stageRestore({
      rolloutKey,
      rawMemory: `raw for ${rolloutKey}`,
      rolloutSummary: `summary for ${rolloutKey}`,
      rolloutSlug: rolloutKey.replaceAll("|", "-"),
      sourceUpdatedAt,
      checkpointRank: 2,
      checkpointSourceEvent: "session_end",
      generatedAt: daysAgo(1),
      lastUsage: null,
      usageCount: 0,
      status,
    });
  } finally {
    idx.close();
  }
  return artifactFilename;
}

describe("parseMemoryGroups / citations (shared parser)", () => {
  test("parses groups, preamble, deduped citations and the ad-hoc flag", () => {
    const memory = [
      "stray preamble",
      "# Task Group: alpha",
      "scope: a",
      "- rollout_summaries/rollout-a.md",
      "- rollout_summaries/rollout-b.md",
      "# Task Group: beta",
      "- rollout_summaries/rollout-a.md",
      ADHOC_HEADER,
      "- remember: no provenance needed",
      "",
    ].join("\n");
    const parsed = parseMemoryGroups(memory, { adhocHeader: ADHOC_HEADER });
    expect(parsed.preamble.trim()).toBe("stray preamble");
    expect(parsed.groups.map((entry) => entry.header)).toEqual([
      "# Task Group: alpha",
      "# Task Group: beta",
      ADHOC_HEADER,
    ]);
    expect(parsed.groups[0]?.citations).toEqual(["rollout-a.md", "rollout-b.md"]);
    expect(parsed.groups[1]?.citations).toEqual(["rollout-a.md"]);
    expect(parsed.groups[2]?.adhoc).toBe(true);
    expect(parsed.citedFilenames).toEqual(["rollout-a.md", "rollout-b.md"]);
    expect(parseCitedRolloutFilenames(memory)).toEqual(["rollout-a.md", "rollout-b.md"]);
    expect(parseCitations(memory)).toEqual(["rollout-a.md", "rollout-b.md"]);
  });

  test("an escaped Task Group header is body text, not a boundary", () => {
    const memory = `# Task Group: alpha\n- rollout_summaries/rollout-a.md\n\\# Task Group: fake\n`;
    const parsed = parseMemoryGroups(memory);
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.citedFilenames).toEqual(["rollout-a.md"]);
  });

  test("no groups means everything is preamble (invalid handbook)", () => {
    const parsed = parseMemoryGroups("just text");
    expect(parsed.groups).toHaveLength(0);
    expect(parsed.preamble).toBe("just text");
  });
});

describe("capacity thresholds (A12)", () => {
  test("constants match the contract", () => {
    expect(MEMORY_SOFT_BYTES).toBe(128 * 1024);
    expect(MEMORY_HARD_BYTES).toBe(224 * 1024);
    expect(GROUP_SOFT_BYTES).toBe(8 * 1024);
    expect(GROUP_HARD_BYTES).toBe(24 * 1024);
    expect(GROUP_COUNT_SOFT).toBe(24);
    expect(GROUP_COUNT_HARD).toBe(32);
    expect(ADHOC_SOFT_BYTES).toBe(16 * 1024);
    expect(ADHOC_HARD_BYTES).toBe(32 * 1024);
    expect(CAPACITY_BACKOFF_MS).toBe(6 * 60 * 60 * 1000);
  });

  test("MEMORY.md growth beyond hard is rejected with current/target bytes", () => {
    const previous = padded(200 * 1024);
    const next = padded(230 * 1024);
    const report = measureMemoryCapacity(next, previous);
    expect(report.bytes).toBe(230 * 1024);
    expect(report.previousBytes).toBe(200 * 1024);
    expect(report.violations.map((v) => v.code)).toContain("memory-hard");
    const violation = report.violations.find((v) => v.code === "memory-hard");
    expect(violation?.currentBytes).toBe(200 * 1024);
    expect(violation?.targetBytes).toBe(230 * 1024);
    expect(violation?.limitBytes).toBe(MEMORY_HARD_BYTES);
    expect(violation?.message).toContain("current 204800B");
  });

  test("a shrinking write is always allowed, even above the hard cap", () => {
    const report = measureMemoryCapacity(padded(200 * 1024), padded(300 * 1024));
    expect(report.violations).toEqual([]);
    // A same-size rewrite above hard is not growth either: a repair edit that
    // keeps the length must not deadlock the store.
    expect(measureMemoryCapacity(padded(300 * 1024), padded(300 * 1024)).violations).toEqual([]);
  });

  test("a single Task Group may not grow past the group hard cap", () => {
    const previous = group("alpha", 4 * 1024);
    const next = group("alpha", 25 * 1024);
    const report = measureMemoryCapacity(next, previous);
    const violation = report.violations.find((v) => v.code === "group-hard");
    expect(violation?.header).toBe("# Task Group: alpha");
    expect(violation?.limitBytes).toBe(GROUP_HARD_BYTES);
    // Shrinking that same group back under the cap is allowed.
    expect(measureMemoryCapacity(group("alpha", 4 * 1024), group("alpha", 40 * 1024)).violations).toEqual([]);
  });

  test("the ad-hoc group uses its own hard cap", () => {
    const previous = `${ADHOC_HEADER}\nscope: x\n\n## Reusable knowledge\n\n${padded(2 * 1024)}\n`;
    const next = `${ADHOC_HEADER}\nscope: x\n\n## Reusable knowledge\n\n${padded(ADHOC_HARD_BYTES + 100)}\n`;
    const report = measureMemoryCapacity(next, previous, { adhocHeader: ADHOC_HEADER });
    const violation = report.violations.find((v) => v.code === "adhoc-hard");
    expect(violation?.limitBytes).toBe(ADHOC_HARD_BYTES);
    // A non-ad-hoc group under 25KiB is already over the 24KiB generic cap,
    // proving the ad-hoc exemption is real rather than a missing check.
    expect(measureMemoryCapacity(group("alpha", 25 * 1024, []), group("alpha", 1024, [])).violations.length).toBeGreaterThan(0);
  });

  test("growing past the Task Group count hard cap is rejected", () => {
    const many = (count: number): string =>
      Array.from({ length: count }, (_, index) => group(`g${String(index)}`, 64)).join("\n");
    const report = measureMemoryCapacity(many(33), many(32));
    expect(report.violations.map((v) => v.code)).toContain("group-count-hard");
    expect(measureMemoryCapacity(many(33), many(33)).violations).toEqual([]);
    expect(measureMemoryCapacity(many(33), many(40)).violations).toEqual([]);
  });

  test("soft ceilings are advisory only", () => {
    const report = measureMemoryCapacity(padded(MEMORY_SOFT_BYTES + 1), "");
    expect(report.violations).toEqual([]);
    expect(report.soft.some((line) => line.includes("soft"))).toBe(true);
    const groupSoft = measureMemoryCapacity(group("alpha", GROUP_SOFT_BYTES + 1), group("alpha", 100));
    expect(groupSoft.violations).toEqual([]);
    expect(groupSoft.soft.some((line) => line.includes("# Task Group: alpha"))).toBe(true);
    const countSoft = measureMemoryCapacity(
      Array.from({ length: GROUP_COUNT_SOFT + 1 }, (_, index) => group(`g${String(index)}`, 32)).join("\n"),
      "",
    );
    expect(countSoft.violations).toEqual([]);
    expect(countSoft.soft.some((line) => line.includes("Task Group(s)"))).toBe(true);
  });

  test("only MEMORY.md is bounded by this model", () => {
    expect(measureWriteCapacity("memory_summary.md", padded(300 * 1024), padded(300 * 1024))).toBeUndefined();
    expect(measureWriteCapacity("MEMORY.md", "", padded(10))).toBeDefined();
  });

  test("R2-P2: a rejection on an already-over-hard object carries an actionable repair hint", () => {
    // Current file is ALREADY over hard (240KiB) and the candidate grows it.
    const overHard = measureMemoryCapacity(padded(250 * 1024), padded(240 * 1024)).violations[0];
    expect(overHard).toBeDefined();
    const repair = new CapacityError(overHard as NonNullable<typeof overHard>);
    expect(repair.repairHint).toContain("shrink");
    expect(repair.repairHint).toContain(`${String(MEMORY_HARD_BYTES)}B`);
    // A normal growth rejection from BELOW the ceiling is a provider mistake,
    // not a store repair condition: no repair hint.
    const growth = measureMemoryCapacity(padded(230 * 1024), padded(10)).violations[0];
    expect(growth).toBeDefined();
    expect(new CapacityError(growth as NonNullable<typeof growth>).repairHint).toBeUndefined();
  });

  test("CapacityError carries the bytes a writer needs to shrink", () => {
    const violation = measureMemoryCapacity(padded(230 * 1024), padded(200 * 1024)).violations[0];
    expect(violation).toBeDefined();
    const error = new CapacityError(violation as NonNullable<typeof violation>);
    expect(error.name).toBe("CapacityError");
    expect(error.code).toBe("memory-hard");
    expect(error.currentBytes).toBe(200 * 1024);
    expect(error.targetBytes).toBe(230 * 1024);
    expect(error.message).toContain("224B".replace("224B", String(MEMORY_HARD_BYTES)));
  });
});

describe("A13 summary fail-soft", () => {
  const summary = [
    "v1",
    "",
    "## User Profile",
    "",
    "- profile line",
    "",
    "## User preferences",
    "",
    "## General Tips",
    "",
    "## What's in Memory",
    "",
    "### ad hoc",
    "",
    ...Array.from({ length: 40 }, (_, index) => `- topic ${String(index)}: see MEMORY.md "# Task Group: g${String(index)}"`),
    "",
  ].join("\n");

  test("drops routing index lines until the summary fits, keeping the sections", () => {
    const fitted = shrinkSummaryIndexToBudget(summary, 120);
    expect(fitted).not.toBe(summary);
    expect(fitted).toContain("## User Profile");
    expect(fitted).toContain("## User preferences");
    expect(fitted).toContain("- profile line");
    const lines = fitted.split("\n").filter((line) => line.startsWith("- topic "));
    expect(lines.length).toBeLessThan(40);
  });

  test("returns the summary unchanged when no routing line can be dropped", () => {
    const noIndex = "v1\n\n## User Profile\n\n- x\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n\n";
    expect(shrinkSummaryIndexToBudget(noIndex, 1)).toBe(noIndex);
    expect(shrinkSummaryIndexToBudget("", 10)).toBe("");
  });

  test("never drops a model-written topic index line (P2-4)", () => {
    const engineLine = '- payments: see MEMORY.md "# Task Group: payments"';
    const modelLine = "- Deploys go through the staging cluster first";
    const summary = [
      "v1",
      "",
      "## User Profile",
      "",
      `Stable traits ${"p".repeat(2000)}`,
      "",
      "## What's in Memory",
      "",
      "### ad hoc",
      "",
      engineLine,
      modelLine,
      "",
    ].join("\n");
    const fitted = shrinkSummaryIndexToBudget(summary, 120);
    // Capacity fail-soft may drop the engine routing bullet, never the model's
    // hand-written topic line (A13 keeps knowledge, drops routing detail).
    expect(fitted).not.toContain(engineLine);
    expect(fitted).toContain(modelLine);
  });
});

describe("A12 provider write_file gate", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "capacity-"));
    ensureLayout(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function input(workspace: Record<string, string>): ConsolidateInput {
    return { workspace, diff: [], notes: [], memoryRoot: join(dir, "memory"), injectBudgetTokens: 2500 };
  }

  test("growing MEMORY.md past hard is refused inside the tool result with byte numbers", async () => {
    const prompts: Array<{ system: string; user: string }> = [];
    const channel = scriptedChannel(
      [
        { calls: [{ name: "write_file", args: { rel: "MEMORY.md", content: padded(250 * 1024) } }] },
        { calls: [{ name: "finish", args: { report: "done" } }] },
      ],
      prompts,
    );
    const provider = new LlmLoopConsolidateProvider(undefined, channel);
    const result = await provider.consolidate(input({ "MEMORY.md": padded(10 * 1024) }));
    expect(result.edits.some((edit) => edit.rel === "MEMORY.md")).toBe(false);
    expect(result.rejected.some((entry) => entry.reason.startsWith("capacity"))).toBe(true);
    const toolText = prompts.map((entry) => entry.user).join("\n");
    expect(toolText).toContain("rejected: capacity");
    expect(toolText).toContain(`current ${String(10 * 1024)}B`);
    expect(toolText).toContain(`target ${String(250 * 1024)}B`);
  });

  test("a shrinking write is staged even when the file is already above hard", async () => {
    const channel = scriptedChannel([
      { calls: [{ name: "write_file", args: { rel: "MEMORY.md", content: padded(200 * 1024) } }] },
      { calls: [{ name: "finish", args: { report: "shrunk" } }] },
    ]);
    const provider = new LlmLoopConsolidateProvider(undefined, channel);
    const result = await provider.consolidate(input({ "MEMORY.md": padded(300 * 1024) }));
    expect(result.edits).toEqual([{ rel: "MEMORY.md", content: padded(200 * 1024) }]);
  });
});

describe("A12/A13 commit gate and engine blocked(capacity)", () => {
  let dir: string;
  let prevRoot: string | undefined;
  let prevProvider: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "capacity-run-"));
    ensureLayout(dir);
    prevRoot = process.env.MEMCURIO_ROOT;
    prevProvider = process.env.MEMCURIO_LLM_PROVIDER;
    process.env.MEMCURIO_ROOT = dir;
    delete process.env.MEMCURIO_LLM_PROVIDER;
  });

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.MEMCURIO_ROOT;
    else process.env.MEMCURIO_ROOT = prevRoot;
    if (prevProvider === undefined) delete process.env.MEMCURIO_LLM_PROVIDER;
    else process.env.MEMCURIO_LLM_PROVIDER = prevProvider;
    rmSync(dir, { recursive: true, force: true });
  });

  test("a provider edit that grows MEMORY.md past hard fails the run with CapacityError and keeps the handbook", async () => {
    await addAdHocNote(dir, "a durable fact", "remember");
    const oversizedEdit: ConsolidateProvider = {
      name: "rule",
      async consolidate(): Promise<Awaited<ReturnType<RuleConsolidateProvider["consolidate"]>>> {
        return {
          edits: [{ rel: "MEMORY.md", content: padded(300 * 1024) }],
          report: "grew too much",
          rejected: [],
          consumedNoteFilenames: [],
          completed: true,
        };
      },
    };
    await expect(runConsolidation(dir, oversizedEdit, { execute: true })).rejects.toBeInstanceOf(CapacityError);
    // The store is untouched: capacity never deletes a block to make room.
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("");
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.auditRecent(20).map((row) => String(row.action))).not.toContain("consolidate.done");
    } finally {
      idx.close();
    }
  });

  test("rule-only remember writes fail soft at the ad hoc ceiling instead of blocking the store", async () => {
    const adapter = new MemcurioAdapter({ durableQueue: true });
    for (let i = 0; i < 40; i += 1) {
      await addAdHocNote(dir, `remember fact ${String(i)} ${"z".repeat(900)}`, "remember");
    }
    await adapter.maybeConsolidate();
    const idx = await Index.create(indexDb(dir));
    try {
      // R1T-4: the deterministic writer has no model that could move ad-hoc
      // facts into Task Groups. A full ad hoc group used to throw CapacityError
      // on EVERY later run and park the store as blocked(capacity) forever.
      // Now the notes that fit are committed, the rest stay pending and the
      // deferral is visible (meta + audit), with no blocked state and no
      // attempts consumed.
      expect(idx.metaGet("consolidation_auto_kind")).toBeUndefined();
      expect(idx.metaGet("consolidation_auto_attempts")).toBeUndefined();
      const deferred = Number.parseInt(idx.metaGet("consolidation_deferred_notes") ?? "0", 10);
      expect(deferred).toBeGreaterThan(0);
      expect(idx.noteList().filter((note) => !note.applied).length).toBeGreaterThanOrEqual(deferred);
      const actions = idx.auditRecent(40).map((row) => String(row.action));
      expect(actions).toContain("consolidate.capacity_soft");
      expect(actions).toContain("consolidate.done");
    } finally {
      idx.close();
    }
    const memory = readWorkspaceText(dir, "MEMORY.md");
    expect(memory).toContain(ADHOC_HEADER);
    const state = await memoryStatus(dir);
    // The user-visible surfaces report the deferral instead of silence.
    expect(state.consolidation.deferredNotes).toBeGreaterThan(0);
    expect(state.notes.deferred).toBeGreaterThan(0);
    // The group sits just under its hard ceiling (the next note would exceed
    // it), which is exactly why the remaining notes were deferred.
    expect(state.capacity.adhocBytes).toBeGreaterThan(ADHOC_SOFT_BYTES);
    expect(state.capacity.adhocHardBytes).toBe(ADHOC_HARD_BYTES);
    expect(state.consolidation.blocked).toBe(false);
  });

  test("a >1MiB handbook does not let the entry prune delete cited evidence (R1T-3)", async () => {
    const adapter = new MemcurioAdapter({ durableQueue: true });
    const citedFile = await seedRow(dir, "test|cited-oversized", daysAgo(400));
    writeRolloutSummary(dir, citedFile, "cited recap");
    // A hand-edited handbook above the strict reader limit that still cites the
    // old row. The strict keep-set used to return [] here, so the entry prune
    // deleted the cited row and its file.
    writeFileSync(
      join(dir, "memory", "MEMORY.md"),
      `# Task Group: cited\nscope: test\napplies_to: cwd=all\n\n## Task 1: work\n\n- fact\n\n### rollout_summary_files\n\n- rollout_summaries/${citedFile}\n\n${"x".repeat(1024 * 1024 + 128)}`,
    );
    await adapter.maybeConsolidate();
    const idx = await Index.create(indexDb(dir));
    try {
      // Fail-safe: the citation set is unknown, nothing destructive ran.
      expect(idx.stageGet("test|cited-oversized")).toBeDefined();
      expect(idx.auditRecent(40).map((row) => String(row.action))).toContain("prune.failed");
      const skipped = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action = 'prune.failed'");
      expect(skipped.some((row) => row.detail.includes("retention skipped"))).toBe(true);
    } finally {
      idx.close();
    }
    expect(existsSync(join(dir, "memory", "rollout_summaries", citedFile))).toBe(true);
  });

  test("a >1MiB MEMORY.md parks auto consolidation as blocked(capacity) without burning attempts (R1P-5)", async () => {
    const adapter = new MemcurioAdapter({ durableQueue: true });
    writeFileSync(join(dir, "memory", "MEMORY.md"), "x".repeat(1024 * 1024 + 1));
    await addAdHocNote(dir, "trigger work", "remember");
    await adapter.maybeConsolidate();
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.metaGet("consolidation_auto_kind")).toBe("capacity");
      const retryAt = Date.parse(idx.metaGet("consolidation_auto_retry_at") ?? "");
      expect(retryAt - Date.now()).toBeGreaterThan(5.5 * 60 * 60 * 1000);
      // Acceptance brake untouched: a deterministic repair condition must not
      // exhaust the pause budget (it used to take 3 "unknown" failures).
      expect(idx.metaGet("consolidation_auto_attempts")).toBeUndefined();
      const actions = idx.auditRecent(40).map((row) => String(row.action));
      expect(actions).toContain("consolidate.auto_capacity_blocked");
      expect(actions).toContain("consolidate.oversized");
    } finally {
      idx.close();
    }
    const state = await memoryStatus(dir);
    expect(state.consolidation.blocked).toBe(true);
    expect(state.consolidation.kind).toBe("capacity");
    expect(state.capacity.unreadable).toBe(true);
    expect(state.capacity.bytes).toBe(1024 * 1024 + 1);
  });

  test("R2-P2: an over-hard hand-edited handbook parks blocked(capacity) with a repair hint, not a retry loop", async () => {
    const adapter = new MemcurioAdapter({ durableQueue: true });
    // Hand-edited handbook above the 224KiB hard ceiling but below the 1MiB
    // strict limit: the old >1MiB repair path never fires.
    writeFileSync(join(dir, "memory", "MEMORY.md"), "Legacy paragraph kept by hand.\n".repeat(7500));
    writeFileSync(
      join(dir, "memory", "memory_summary.md"),
      "v1\n\n## User Profile\n\n- probe\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n\n- (no memory yet)\n",
    );
    const seed = await Index.create(indexDb(dir));
    try {
      seed.stageUpsert({
        rolloutKey: "host|r2p2-row",
        rawMemory: "task_group: proj\ncwd: /tmp/proj\n\n### Task 1: setup\n\nReusable knowledge:\n- NEW_FACT_FROM_STAGE1",
        rolloutSummary: "recap",
        rolloutSlug: "new-row",
        sourceUpdatedAt: new Date().toISOString(),
        sourceEvent: "turn/end",
      });
    } finally {
      seed.close();
    }

    await adapter.maybeConsolidate();
    const state = await memoryStatus(dir);
    expect(state.consolidation.blocked).toBe(true);
    expect(state.consolidation.kind).toBe("capacity");
    expect(state.consolidation.repairHint).toContain("shrink");
    expect(state.capacity.overHard).toBe(true);
    const after = await Index.create(indexDb(dir));
    let blockedReceipts: number;
    try {
      // Deterministic repair condition: no retry budget consumed (it used to
      // take three "unknown" failures), and the hint is persisted once.
      expect(after.metaGet("consolidation_auto_attempts")).toBeUndefined();
      expect(after.metaGet("consolidation_capacity_repair_hint")).toContain("shrink");
      const receipts = after.rawAll<{ detail: string }>(
        "SELECT detail FROM audit WHERE action = 'consolidate.auto_capacity_blocked'",
      );
      expect(receipts[0]?.detail).toContain("repair=1");
      blockedReceipts = receipts.length;
      expect(after.auditRecent(40).map((row) => String(row.action))).toContain("consolidate.capacity_repair");
      expect(after.stageGet("host|r2p2-row")?.status).toBe("pending");
    } finally {
      after.close();
    }
    // Inside the six-hour backoff a second trigger must not re-run the doomed
    // provider: the old behaviour retried the same deterministic failure.
    await adapter.maybeConsolidate();
    const again = await Index.create(indexDb(dir));
    try {
      expect(
        again.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action = 'consolidate.auto_capacity_blocked'").length,
      ).toBe(blockedReceipts);
    } finally {
      again.close();
    }

    // Operator repair: shrinking MEMORY.md below the ceiling resumes the
    // trigger immediately (no 6h wait) and clears the blocked/repair state.
    writeWorkspaceText(dir, "MEMORY.md", "# Task Group: keep\n\n## Task 1: work\n\n- fact\n");
    await adapter.maybeConsolidate();
    const resumed = await Index.create(indexDb(dir));
    try {
      const actions = resumed.auditRecent(40).map((row) => String(row.action));
      expect(actions).toContain("consolidate.capacity_repaired");
      expect(actions).toContain("consolidate.auto");
      expect(resumed.metaGet("consolidation_capacity_repair_hint")).toBeUndefined();
      expect(resumed.metaGet("consolidation_auto_kind")).toBeUndefined();
      expect(resumed.stageGet("host|r2p2-row")?.status).toBe("selected");
    } finally {
      resumed.close();
    }
    const repairedState = await memoryStatus(dir);
    expect(repairedState.consolidation.blocked).toBe(false);
    expect(repairedState.consolidation.repairHint).toBeUndefined();
  });

  test("the state surface reports the MEMORY.md capacity report", async () => {
    writeWorkspaceText(dir, "MEMORY.md", `# Task Group: alpha\nscope: test\n\n## Task 1: work\n\n- fact\n`);
    const state = await memoryStatus(dir);
    expect(state.capacity.bytes).toBeGreaterThan(0);
    expect(state.capacity.groups).toBe(1);
    expect(state.capacity.hardBytes).toBe(MEMORY_HARD_BYTES);
    expect(state.capacity.softBytes).toBe(MEMORY_SOFT_BYTES);
    expect(state.capacity.groupHardBytes).toBe(GROUP_HARD_BYTES);
  });

  test("the engine entry prune honors the handbook keep-set (A3)", async () => {
    const adapter = new MemcurioAdapter({ durableQueue: true });
    const citedFile = artifactFilenameForId(artifactIdForRolloutKey("dsh|cited"));
    const uncitedFile = artifactFilenameForId(artifactIdForRolloutKey("dsh|uncited"));
    const idx = await Index.create(indexDb(dir));
    try {
      for (const [rolloutKey, generator] of [
        ["dsh|cited", citedFile],
        ["dsh|uncited", uncitedFile],
      ] as const) {
        idx.stageRestore({
          rolloutKey,
          rawMemory: "raw",
          rolloutSummary: "summary",
          rolloutSlug: rolloutKey.replace("dsh|", ""),
          sourceUpdatedAt: daysAgo(200),
          checkpointRank: 2,
          checkpointSourceEvent: "session_end",
          generatedAt: daysAgo(200),
          lastUsage: null,
          usageCount: 0,
          status: "pending",
        });
        void generator;
      }
    } finally {
      idx.close();
    }
    writeRolloutSummary(dir, citedFile, "cited recap");
    writeRolloutSummary(dir, uncitedFile, "uncited recap");
    writeWorkspaceText(
      dir,
      "MEMORY.md",
      `# Task Group: cited\nscope: test\n\n## Task 1: work\n\n- fact\n\n### rollout_summary_files\n\n- rollout_summaries/${citedFile}\n`,
    );
    await adapter.maybeConsolidate();
    // The entry-side age recycle protects the cited row and its artifact; the
    // uncited one is gone (same keep-set as the orphan sweep).
    const after = await Index.create(indexDb(dir));
    try {
      expect(after.stageGet("dsh|cited")).toBeDefined();
      expect(after.stageGet("dsh|uncited")).toBeUndefined();
    } finally {
      after.close();
    }
    // The plan re-renders the protected row's artifact from its stage-1
    // summary, so the file survives with the row's content.
    expect(readWorkspaceText(dir, `rollout_summaries/${citedFile}`)).toBe("summary\n");
    expect(readWorkspaceText(dir, `rollout_summaries/${uncitedFile}`)).toBe("");
  });

  test("a >1MiB legacy file fails with a one-time repair hint instead of a generic error", async () => {
    writeFileSync(join(dir, "memory", "MEMORY.md"), "x".repeat(1024 * 1024 + 1));
    await addAdHocNote(dir, "trigger", "remember");
    await expect(runConsolidation(dir, new RuleConsolidateProvider(), { execute: true })).rejects.toBeInstanceOf(
      WorkspaceOversizedError,
    );
    await expect(runConsolidation(dir, new RuleConsolidateProvider(), { execute: true })).rejects.toBeInstanceOf(
      WorkspaceOversizedError,
    );
    const idx = await Index.create(indexDb(dir));
    try {
      const rows = idx.rawAll<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit WHERE action = 'consolidate.oversized'",
      );
      expect(rows[0]?.n).toBe(1);
      expect(idx.metaGet("oversized_repair_hint")).toBe("1");
      // Dry-run reports the same actionable error without writing anything.
      await expect(runConsolidation(dir, new RuleConsolidateProvider(), { execute: false })).rejects.toBeInstanceOf(
        WorkspaceOversizedError,
      );
    } finally {
      idx.close();
    }
  });
});

/** Round-3 review O1: one citation grammar backs the keep-set, the provenance
 *  validator and usage telemetry. The divergent copies are gone, so the
 *  no-space variant below cannot be "usage evidence" that no other consumer
 *  protects or validates. */
describe("one citation grammar (R3-O1)", () => {
  test("a no-space bullet is not a citation for ANY consumer", () => {
    const memory = [
      "# Task Group: alpha",
      "-rollout_summaries/no-space.md",
      "- rollout_summaries/with-space.md",
      "",
    ].join("\n");
    expect(citationLineFilename("-rollout_summaries/no-space.md")).toBeUndefined();
    expect(CITATION_LINE_RE.exec("-rollout_summaries/no-space.md")).toBeNull();
    expect(citationLineFilename("- rollout_summaries/with-space.md")).toBe("with-space.md");
    expect(parseMemoryGroups(memory).citedFilenames).toEqual(["with-space.md"]);
    expect(parseCitedRolloutFilenames(memory)).toEqual(["with-space.md"]);
    // The consolidation keeper/provenance entry point agrees.
    expect(parseCitations(memory)).toEqual(["with-space.md"]);
  });

  test("the grammar name allowlist keeps hand-edited paths out", () => {
    expect(citationLineFilename("- rollout_summaries/../escape.md")).toBeUndefined();
    expect(citationLineFilename("- rollout_summaries/a b.md")).toBeUndefined();
    expect(citationLineFilename("- rollout_summaries/valid-name_1.md")).toBe("valid-name_1.md");
  });
});

/** Track B/B4: the pure block parser that feeds the v12 block tables. */
describe("MEMORY.md block parser (v12)", () => {
  function block(header: string, headerLines: string[], bodyLines: string[] = ["- fact"]): string {
    return [
      `# Task Group: ${header}`,
      "scope: test",
      ...headerLines,
      "",
      "## Task 1: work",
      "",
      ...bodyLines,
      "",
      "### rollout_summary_files",
      "",
      "- rollout_summaries/rollout-a.md",
      "",
    ].join("\n");
  }

  function flagsOf(header: string, headerLines: string[], bodyLines: string[] = ["- fact"]) {
    const parsed = parseMemoryGroups(block(header, headerLines, bodyLines));
    const group = parsed.groups[0];
    if (group === undefined) throw new Error("no group parsed");
    return parseBlockHeaderFlags(group);
  }

  test("pinned and stale are read from the header paragraph", () => {
    expect(flagsOf("alpha", ["pinned: user"])).toEqual({ pinned: true, pinnedBy: "user", stale: false });
    expect(flagsOf("alpha", ["stale: true"])).toEqual({ pinned: false, stale: true });
    expect(flagsOf("alpha", ["pinned: user", "stale: true"])).toEqual({ pinned: true, pinnedBy: "user", stale: true });
    // Explicit negatives keep their retention meaning.
    expect(flagsOf("alpha", ["pinned: false", "stale: false"]).pinned).toBe(false);
    expect(flagsOf("alpha", ["pinned: false", "stale: false"]).stale).toBe(false);
    expect(flagsOf("alpha", ["pinned: 0", "stale: no"]).pinned).toBe(false);
    // A bare "pinned:" defaults to the user as the pinning party.
    expect(flagsOf("alpha", ["pinned:"])).toEqual({ pinned: true, pinnedBy: "user", stale: false });
  });

  test("body facts never change retention flags", () => {
    // The metadata paragraph ends at the first blank line: a pinned:/stale:
    // looking FACT inside the block body must not protect or degrade it.
    const flags = flagsOf("alpha", [], ["pinned: user", "stale: true"]);
    expect(flags).toEqual({ pinned: false, stale: false });
  });

  test("parseMemoryBlocks derives stable identity, content hashes and citations", () => {
    const original = `${block("alpha", ["pinned: user"])}\n${block("beta", [])}`;
    const drafts = parseMemoryBlocks(original);
    expect(drafts).toHaveLength(2);
    expect(drafts.map((draft) => draft.taskGroup)).toEqual(["# Task Group: alpha", "# Task Group: beta"]);
    expect(drafts[0]?.blockId).toBe(memoryBlockId("# Task Group: alpha"));
    expect(drafts[1]?.blockId).toBe(memoryBlockId("# Task Group: beta"));
    // Identity is the header: renaming the block is a different block.
    expect(memoryBlockId("# Task Group: alpha")).not.toBe(memoryBlockId("# Task Group: alpha-renamed"));
    expect(drafts[0]?.citations).toEqual(["rollout-a.md"]);
    expect(drafts[0]?.pinned).toBe(true);
    expect(drafts[1]?.pinned).toBe(false);
    // A body edit keeps the identity but changes the content hash (reinforced).
    const edited = original.replace("- fact", "- edited fact");
    const editedDrafts = parseMemoryBlocks(edited);
    expect(editedDrafts[0]?.blockId).toBe(drafts[0]?.blockId);
    expect(editedDrafts[0]?.contentHash).not.toBe(drafts[0]?.contentHash);
    // The whole-file content token is what drives the backfill.
    expect(memoryBlocksToken(original)).not.toBe(memoryBlocksToken(edited));
    expect(memoryBlocksToken(original)).toBe(memoryBlocksToken(original));
  });

  test("the ad hoc group is parsed like any other block and carries no citations", () => {
    const adhoc = "# Task Group: ad hoc (memcurio remember)\nscope: entries added directly via memcurio remember\n\n- remembered fact\n";
    const drafts = parseMemoryBlocks(adhoc, { adhocHeader: "# Task Group: ad hoc (memcurio remember)" });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.citations).toEqual([]);
  });
});

