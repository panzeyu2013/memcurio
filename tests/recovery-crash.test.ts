/**
 * A1 recovery/durability: real process-death coverage. Every crash here is a
 * SIGKILL delivered by the child to itself at a named protocol step
 * (MEMCURIO_GENERATION_CRASH_AT), so the tests reproduce the power-loss window
 * instead of simulating it with a thrown error. The hook is inert unless the
 * env var is set in the child, so it cannot leak into any other test.
 *
 * Matrix mapping (ROADMAP §7 + PLAN-REVIEW §6):
 *  T1 SIGKILL after prepare           -> rollback, readers fenced
 *  T2 SIGKILL mid-apply               -> rollback, no mixed generation
 *  T3 SIGKILL inside the SQLite txn   -> DB rolled back, rollback, baseline old
 *  T4 SIGKILL after COMMIT before mark-> forward from the DB marker
 *  T12 SIGKILL during recovery        -> next pass converges (no wedge)
 *  T11 double-process lease           -> busy lease skips recovery, expiry wins
 *  P1-1 second adopted process        -> a fresh process recovers the store
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addAdHocNote } from "../src/core/adhoc.js";
import { RuleConsolidateProvider, runConsolidation } from "../src/core/consolidate.js";
import { Index } from "../src/core/db.js";
import { isRecoveryPending, prepareGeneration, readRecoveryPending } from "../src/core/generation.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { loadBaseline, readWorkspaceText, writeWorkspaceText } from "../src/core/workspace.js";

const SRC = join(import.meta.dir, "..", "src");
const GEN = join(SRC, "core", "generation.ts");
const PATHS = join(SRC, "core", "paths.ts");
const WS = join(SRC, "core", "workspace.ts");
const CONSOLIDATE = join(SRC, "core", "consolidate.ts");
const ADHOC = join(SRC, "core", "adhoc.ts");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recovery-crash-"));
  ensureLayout(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const OWNER = "child-workspace-lease";
const GEN_ID = "crashcrashcrashcrashcrashcrashcc";

interface ChildResult {
  signal: string | null;
  code: number | null;
  stderr: string;
}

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

/** Run a child that is expected to SIGKILL itself at `point`; waits for the
 * ready handshake first so a script error cannot look like a crash. */
async function crashChild(script: string, point: string, timeoutMs = 20_000): Promise<ChildResult> {
  const readyPath = join(dir, `ready-${point.replaceAll(/[^a-z]+/gi, "-")}-${String(Date.now())}`);
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", script],
    env: { ...process.env, MEMCURIO_GENERATION_CRASH_AT: point, MEMCURIO_GENERATION_CRASH_READY: readyPath },
    stdout: "ignore",
    stderr: "pipe",
  });
  const code = await child.exited;
  const signal = child.signalCode === undefined || child.signalCode === null ? null : String(child.signalCode);
  const stderr = child.stderr === undefined ? "" : await new Response(child.stderr).text();
  // A SIGKILL can land between the ready-file write and this process observing
  // it, so judge the crash by the handshake file (written by the crash hook),
  // never by which promise settled first.
  if (!existsSync(readyPath)) {
    throw new Error(`child exited before the crash point (code=${String(code)} signal=${String(signal)})\nchild stderr:\n${stderr}`);
  }
  if (signal !== "SIGKILL") {
    throw new Error(`expected SIGKILL at ${point}, got code=${String(code)} signal=${String(signal)}\nchild stderr:\n${stderr}`);
  }
  void waitForPath;
  void timeoutMs;
  return { signal, code, stderr };
}

/** Run a child to completion and return its stdout. */
async function runChild(script: string): Promise<string> {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", script],
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await child.exited;
  const stdout = child.stdout === undefined ? "" : await new Response(child.stdout).text();
  const stderr = child.stderr === undefined ? "" : await new Response(child.stderr).text();
  if (code !== 0) {
    throw new Error(`child failed (${String(code)})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
  return stdout;
}

async function storeGeneration(): Promise<{ id?: string; seq: number }> {
  const idx = await Index.create(indexDb(dir));
  try {
    return idx.consolidationGeneration();
  } finally {
    idx.close();
  }
}

async function expireWorkspaceLease(): Promise<void> {
  const idx = await Index.create(indexDb(dir));
  try {
    idx.driver.run("UPDATE consolidation_leases SET lease_until = ? WHERE lease_key = ?", [
      new Date(Date.now() - 1000).toISOString(),
      "workspace",
    ]);
  } finally {
    idx.close();
  }
}

const prelude = (): string => `
const { prepareGeneration, applyGeneration, recoverPendingGenerations } = await import(${JSON.stringify(GEN)});
const { ensureLayout } = await import(${JSON.stringify(PATHS)});
const { writeWorkspaceText, readWorkspaceText } = await import(${JSON.stringify(WS)});
const { runConsolidation, RuleConsolidateProvider } = await import(${JSON.stringify(CONSOLIDATE)});
const { addAdHocNote } = await import(${JSON.stringify(ADHOC)});
const root = ${JSON.stringify(dir)};
const snapshot = (present, content) => ({ present, content });
`;

describe("SIGKILL crash windows", () => {
  test("T1: SIGKILL after prepare -> rollback; readers stay fenced until recovery", async () => {
    const result = await crashChild(
      `${prelude()}
ensureLayout(root);
writeWorkspaceText(root, "MEMORY.md", "old memory\\n");
writeWorkspaceText(root, "memory_summary.md", "old summary\\n");
prepareGeneration(root, ${JSON.stringify(GEN_ID)},
  { "MEMORY.md": snapshot(true, "old memory\\n"), "memory_summary.md": snapshot(true, "old summary\\n") },
  { "MEMORY.md": snapshot(true, "new memory\\n"), "memory_summary.md": snapshot(true, "new summary\\n") },
  {}, {}, { owner: ${JSON.stringify(OWNER)}, seq: 1 });
console.log("survived prepare");
`,
      "after-prepare",
    );
    expect(result.signal).toBe("SIGKILL");
    expect(isRecoveryPending(dir)).toBe(true);
    expect(readRecoveryPending(dir)?.seq).toBe(1);
    expect((await storeGeneration()).id).toBeUndefined();
    // A fresh process (adoption) is the recovery owner.
    const stdout = await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
    const outcome = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { status: string };
    expect(outcome.status).toBe("recovered");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("old summary\n");
    expect(isRecoveryPending(dir)).toBe(false);
  }, 40_000);

  test("T2: SIGKILL mid-apply -> rollback; no reader ever sees the mixed generation", async () => {
    const result = await crashChild(
      `${prelude()}
ensureLayout(root);
writeWorkspaceText(root, "MEMORY.md", "alpha\\n");
writeWorkspaceText(root, "memory_summary.md", "alpha summary\\n");
const generation = prepareGeneration(root, ${JSON.stringify(GEN_ID)},
  { "MEMORY.md": snapshot(true, "alpha\\n"), "memory_summary.md": snapshot(true, "alpha summary\\n") },
  { "MEMORY.md": snapshot(true, "beta\\n"), "memory_summary.md": snapshot(true, "beta summary\\n") },
  {}, {}, { owner: ${JSON.stringify(OWNER)}, seq: 1 });
applyGeneration(root, generation, "after");
console.log("survived apply");
`,
      "mid-apply",
    );
    expect(result.signal).toBe("SIGKILL");
    // Half-applied on disk (memory_summary sorted first): readers are fenced.
    expect(isRecoveryPending(dir)).toBe(true);
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("beta summary\n");
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("alpha\n");
    await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("alpha\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("alpha summary\n");
    expect(isRecoveryPending(dir)).toBe(false);
  }, 40_000);

  test("T3: SIGKILL inside the SQLite commit transaction -> DB rolled back, files rolled back", async () => {
    const result = await crashChild(
      `${prelude()}
ensureLayout(root);
await addAdHocNote(root, "a remembered fact", "remember");
await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });
console.log("survived commit");
`,
      "in-commit",
    );
    expect(result.signal).toBe("SIGKILL");
    // The database transaction died with the process: no marker, no selected
    // row, the note is still pending and the baseline never advanced.
    expect((await storeGeneration()).id).toBeUndefined();
    const idx = await Index.create(indexDb(dir));
    try {
      expect(idx.noteList().every((note) => !note.applied)).toBe(true);
      expect(idx.stageList().filter((row) => row.status === "selected")).toEqual([]);
    } finally {
      idx.close();
    }
    expect(isRecoveryPending(dir)).toBe(true);
    // Files (including the baseline side) were already applied before the
    // transaction; a rollback restores every target to the pre-run state. The
    // crashed writer's workspace lease is a zombie until the TTL, so expire it
    // exactly like the next sweep does before the fresh process recovers.
    await expireWorkspaceLease();
    await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("");
    expect(loadBaseline(dir)).toEqual({});
    expect(isRecoveryPending(dir)).toBe(false);
  }, 40_000);

  test("T4: SIGKILL after COMMIT but before the mark -> forward from the DB marker", async () => {
    const result = await crashChild(
      `${prelude()}
ensureLayout(root);
await addAdHocNote(root, "a remembered fact", "remember");
await runConsolidation(root, new RuleConsolidateProvider(), { execute: true });
console.log("survived commit");
`,
      "after-commit",
    );
    expect(result.signal).toBe("SIGKILL");
    // The database commit won: the marker is published, the manifest is still
    // pending and the read face is degraded until recovery finishes.
    const committed = await storeGeneration();
    expect(committed.id).toBeDefined();
    expect(committed.seq).toBeGreaterThanOrEqual(1);
    expect(isRecoveryPending(dir)).toBe(true);
    const committedMemory = readWorkspaceText(dir, "MEMORY.md");
    expect(committedMemory).toContain("a remembered fact");
    // The crashed writer's lease is a zombie; expire it exactly like the next
    // sweep after the TTL does, then a fresh process recovers forward.
    await expireWorkspaceLease();
    await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe(committedMemory);
    expect(readWorkspaceText(dir, "memory_summary.md")).not.toBe("");
    expect(loadBaseline(dir)["MEMORY.md"]).toBe(committedMemory);
    expect(isRecoveryPending(dir)).toBe(false);
    // The committed generation was finished, not rolled back.
    expect(existsSync(join(dir, "state", "consolidation", committed.id ?? ""))).toBe(false);
    expect((await storeGeneration()).id).toBe(committed.id);
  }, 40_000);

  test("R1R-1: SIGKILL after the artifact sync apply -> rollback, never a committed-without-marker block", async () => {
    const result = await crashChild(
      `${prelude()}
const { syncArtifacts, withWorkspaceWriteLease, generationScope, generationRecoveryOptions } = await import(${JSON.stringify(CONSOLIDATE)});
const plan = { selected: [], pruned: [], artifacts: { "raw_memories.md": ${JSON.stringify("# Raw Memories\n\nmerged projection\n")} }, notes: [], diff: [], preview: "p", changed: true };
await withWorkspaceWriteLease(root, (idx, renew, owner) => {
  syncArtifacts(root, plan, generationScope(idx, owner), generationRecoveryOptions(idx));
});
console.log("survived sync");
`,
      "after-apply",
    );
    expect(result.signal).toBe("SIGKILL");
    expect(isRecoveryPending(dir)).toBe(true);
    // The artifact sync has no SQLite commit of its own: a "committed" manifest
    // it cannot authenticate used to block recovery forever (review R1R-1).
    expect(readRecoveryPending(dir)?.stage).toBe("prepared");
    expect(readWorkspaceText(dir, "raw_memories.md")).toBe("# Raw Memories\n\nmerged projection\n");
    // A fresh process rolls the artifact side back (artifacts are recomputable).
    // The crashed writer's lease is a zombie until the TTL, so expire it exactly
    // like the next sweep does.
    await expireWorkspaceLease();
    const stdout = await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
    const outcome = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { status: string; conflicts: string[] };
    expect(outcome.status).toBe("recovered");
    expect(outcome.conflicts).toEqual([]);
    expect(readWorkspaceText(dir, "raw_memories.md")).toBe("");
    expect(isRecoveryPending(dir)).toBe(false);
    // Not wedged: a normal consolidation converges instead of reporting
    // "committed-without-authenticated-marker".
    await addAdHocNote(dir, "a remembered fact", "remember");
    await runConsolidation(dir, new RuleConsolidateProvider(), { execute: true });
    expect(readWorkspaceText(dir, "MEMORY.md")).toContain("a remembered fact");
  }, 40_000);

  test("T12: SIGKILL during recovery -> the next pass converges", async () => {
    // Committed marker + pending manifest with two targets, staged AFTER side.
    writeWorkspaceText(dir, "MEMORY.md", "old memory\n");
    writeWorkspaceText(dir, "memory_summary.md", "old summary\n");
    const generation = prepareGeneration(
      dir,
      GEN_ID,
      { "MEMORY.md": { present: true, content: "old memory\n" }, "memory_summary.md": { present: true, content: "old summary\n" } },
      { "MEMORY.md": { present: true, content: "new memory\n" }, "memory_summary.md": { present: true, content: "new summary\n" } },
      {},
      {},
      { owner: OWNER, seq: 2 },
    );
    const idx = await Index.create(indexDb(dir));
    try {
      idx.withTransaction(() => {
        idx.metaSet("consolidation_generation", generation.id);
        idx.metaSet("consolidation_generation_seq", String(generation.seq));
      });
    } finally {
      idx.close();
    }
    // First recovery pass is killed after its first target.
    const result = await crashChild(
      `${prelude()}
const marker = { marker: ${JSON.stringify(GEN_ID)}, seq: 2 };
recoverPendingGenerations(root, marker);
console.log("survived recovery");
`,
      "mid-apply",
    );
    expect(result.signal).toBe("SIGKILL");
    expect(isRecoveryPending(dir)).toBe(true);
    // Second pass finishes the forward apply; both files end on one generation.
    await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "sweep" });
console.log(JSON.stringify(outcome));
`);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("new memory\n");
    expect(readWorkspaceText(dir, "memory_summary.md")).toBe("new summary\n");
    expect(isRecoveryPending(dir)).toBe(false);
    expect(existsSync(join(dir, "state", "consolidation", GEN_ID))).toBe(false);
  }, 40_000);
});

describe("cross-process lease fencing", () => {
  test("T11: a live lease skips recovery; the lease expiry lets it recover", async () => {
    writeWorkspaceText(dir, "MEMORY.md", "old memory\n");
    const readyPath = join(dir, "lease-ready");
    const outputPath = join(dir, "lease-holder.json");
    prepareGeneration(
      dir,
      GEN_ID,
      { "MEMORY.md": { present: true, content: "old memory\n" } },
      { "MEMORY.md": { present: true, content: "new memory\n" } },
      {},
      {},
      { owner: "live-process", seq: 1 },
    );
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `const { Index } = await import(${JSON.stringify(join(SRC, "core", "db.ts"))});
const { indexDb } = await import(${JSON.stringify(PATHS)});
const root = ${JSON.stringify(dir)};
const idx = await Index.create(indexDb(root));
const acquired = idx.consolidationAcquire("workspace", "live-process", new Date().toISOString(), 60_000);
await Bun.write(${JSON.stringify(readyPath)}, JSON.stringify({ acquired }));
await new Promise((resolve) => setTimeout(resolve, 60_000));
`,
      ],
      env: { ...process.env },
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      await waitForPath(readyPath, 20_000);
      // A live writer owns the lease: recovery is skipped, adoption survives.
      await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "adoption" });
console.log(JSON.stringify(outcome));
`);
      expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
      expect(isRecoveryPending(dir)).toBe(true);
      expect(existsSync(join(dir, "state", "consolidation", GEN_ID))).toBe(true);
    } finally {
      child.kill();
      await child.exited.catch(() => undefined);
      void outputPath;
    }
    // Lease holder is gone; its lease is stale after the TTL (expire it like
    // the next sweep does) and recovery fences by owner.
    await expireWorkspaceLease();
    await runChild(`${prelude()}
const outcome = await (await import(${JSON.stringify(CONSOLIDATE)})).recoverWorkspaceState(root, { reason: "sweep" });
console.log(JSON.stringify(outcome));
`);
    expect(readWorkspaceText(dir, "MEMORY.md")).toBe("old memory\n");
    expect(isRecoveryPending(dir)).toBe(false);
  }, 40_000);
});