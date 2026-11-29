import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  integrationCite,
  integrationContext,
  integrationList,
  integrationRead,
  integrationSearch,
  integrationStatus,
} from "../src/api.js";
import { Index } from "../src/core/db.js";
import { clearRecoveryPending, hasPendingRecovery, isRecoveryPending, prepareGeneration } from "../src/core/generation.js";
import { isReadFaceRecoveryPending, renderMemoryContext } from "../src/core/inject.js";
import { ensureLayout, indexDb, memoryWorkspace } from "../src/core/paths.js";
import { openDb } from "../src/core/sqlite.js";
import { writeWorkspaceText } from "../src/core/workspace.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "api-degraded-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const UNAVAILABLE = "(memory store unavailable)";

/** Sanitized reason of a degraded read face. Typed access, no `in` cast:
 *  every degraded face declares `reason?: string` on its exported result
 *  interface (R5 P2-3), and a healthy face simply has none. */
function reasonOf(result: { reason?: string }): string {
  return result.reason ?? "";
}

/** A store that cannot be OPENED answers the same reason class on every
 *  read face: layout (before ensureLayout) or database (Index.open). */
const STORE_UNAVAILABLE_REASON = /^store (layout|database) is unavailable: \S+$/;
/** A store that opened but cannot read a memory FILE answers the query-time
 *  structural class instead (directories are normalized to EISDIR). */
const MEMORY_FILE_UNAVAILABLE_REASON = /^store memory file is unavailable: E[A-Z0-9]+$/;

/** The five read faces must ANSWER on an unusable store, never throw, and
 *  each must say WHY with a sanitized reason (never a store path). */
async function expectDegradedReadFaces(root: string): Promise<void> {
  const search = await integrationSearch(root, "deployment token");
  expect(search.hits).toEqual([]);
  expect(search.blocked).toBe(0);
  expect(search.degraded).toBe(true);
  expect(reasonOf(search)).toMatch(STORE_UNAVAILABLE_REASON);
  expect(reasonOf(search)).not.toContain(root);

  const read = await integrationRead(root, { path: "MEMORY.md", lineOffset: 2 });
  expect(read).toMatchObject({
    path: "MEMORY.md",
    startLineNumber: 2,
    content: UNAVAILABLE,
    truncated: true,
    blocked: true,
    degraded: true,
  });
  expect(reasonOf(read)).toMatch(STORE_UNAVAILABLE_REASON);
  expect(reasonOf(read)).not.toContain(root);

  const list = await integrationList(root);
  expect(list).toMatchObject({ path: "", entries: [], truncated: false, degraded: true });
  expect(reasonOf(list)).toMatch(STORE_UNAVAILABLE_REASON);
  expect(reasonOf(list)).not.toContain(root);

  const cite = await integrationCite(root, ["MEMORY.md:1-1"]);
  expect(cite).toMatchObject({ counted: [], degraded: true });
  expect(reasonOf(cite)).toMatch(STORE_UNAVAILABLE_REASON);
  expect(reasonOf(cite)).not.toContain(root);

  const context = await integrationContext(root);
  expect(context).toMatchObject({ summary: "", instructions: "", degraded: true });
  expect(reasonOf(context)).toMatch(STORE_UNAVAILABLE_REASON);
  expect(reasonOf(context)).not.toContain(root);
}

/** Park one generation and then CLEAR the marker: the crash window where the
 *  durable manifest survives but the checkpoint marker does not (C7 P2-3). */
function parkManifestWithoutMarker(root: string): void {
  prepareGeneration(
    root,
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    { "MEMORY.md": { present: true, content: "pre-crash handbook\n" } },
    { "MEMORY.md": { present: true, content: "half-applied handbook\n" } },
    {},
    {},
    { owner: "c7-rec-owner", seq: 1 },
  );
  clearRecoveryPending(root);
  expect(isRecoveryPending(root)).toBe(false);
  expect(hasPendingRecovery(root)).toBe(true);
  expect(isReadFaceRecoveryPending(root)).toBe(true);
}

describe("bad store: model read tools degrade instead of throwing (R5)", () => {
  test("store root is a plain file (the permissions-unreadable case under root)", async () => {
    const root = join(dir, "root-is-a-file");
    writeFileSync(root, "not a store");
    await expectDegradedReadFaces(root);
    expect(reasonOf(await integrationSearch(root, "deployment token"))).toBe(
      "store layout is unavailable: ENOTDIR",
    );

    const status = await integrationStatus(root);
    expect(status.store).toMatchObject({ degraded: true, readable: false });
    expect(status.stage1).toEqual({ pending: 0, selected: 0, deleted: 0 });
  });

  test("index.sqlite is a directory", async () => {
    const root = join(dir, "index-is-a-dir");
    mkdirSync(join(root, "index.sqlite"), { recursive: true });
    await expectDegradedReadFaces(root);
    expect(reasonOf(await integrationSearch(root, "deployment token"))).toBe(
      "store database is unavailable: SQLITE_CANTOPEN",
    );
  });

  test("index.sqlite holds non-SQLite bytes (corrupt database)", async () => {
    const root = join(dir, "corrupt-index");
    ensureLayout(root);
    writeFileSync(indexDb(root), "not a sqlite database");
    await expectDegradedReadFaces(root);
    expect(reasonOf(await integrationSearch(root, "deployment token"))).toBe(
      "store database is unavailable: SQLITE_NOTADB",
    );

    // Status is the diagnostic face: the SQLite half is zeroed, the filesystem
    // half stays real, and the reason is the SAME sanitized class (no path).
    const status = await integrationStatus(root);
    expect(status.store.degraded).toBe(true);
    expect(status.store.reason).toBe("store database is unavailable: SQLITE_NOTADB");
    expect(status.store.reason).not.toContain(root);
    expect(status.stage1).toEqual({ pending: 0, selected: 0, deleted: 0 });
    expect(status.auditCount).toBe(0);
  });

  test("an unsafe state/ layout (symlink fence) degrades the read faces too", async () => {
    const root = join(dir, "symlinked-state");
    mkdirSync(join(root, "real-state"), { recursive: true });
    symlinkSync(join(root, "real-state"), join(root, "state"));
    const search = await integrationSearch(root, "anything");
    expect(search.degraded).toBe(true);
    expect(reasonOf(search)).toBe("store layout is unavailable: StateLayoutError");
    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.content).toBe(UNAVAILABLE);
    // The same open-layer reason reaches every face, read included.
    expect(reasonOf(read)).toBe("store layout is unavailable: StateLayoutError");
    expect(reasonOf(read)).not.toContain(root);
  });
});

describe("healthy store behavior is unchanged by the fail-soft path", () => {
  test("search/read/list/cite/context keep their real answers", async () => {
    const root = join(dir, "healthy");
    ensureLayout(root);
    writeWorkspaceText(
      root,
      "MEMORY.md",
      "# Task Group: proj\nscope: proj\n\n## Task 1: deploy\n\n- deployment uses the api token for auth\n",
    );
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n## User Profile\n\n- keeps summaries short\n");

    const search = await integrationSearch(root, "deployment token");
    expect(search.blocked).toBe(0);
    expect(search.degraded).toBeUndefined();
    // A healthy answer carries NO reason field: the degraded contract is
    // additive and must not leak into the success shape (R5 P2-3).
    expect(search.reason).toBeUndefined();
    expect(search.hits.length).toBeGreaterThan(0);
    expect(search.hits[0]?.rel).toBe("MEMORY.md");

    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.content).toContain("deployment uses the api token");
    expect(read.blocked).toBeUndefined();
    expect(read.degraded).toBeUndefined();
    expect(read.reason).toBeUndefined();

    const list = await integrationList(root);
    expect(list.entries.some((entry) => entry.path === "MEMORY.md")).toBe(true);
    expect(list.degraded).toBeUndefined();
    expect(list.reason).toBeUndefined();

    // The derived summary never counts as reuse: the healthy answer is the same
    // empty citation the pre-R5 code returned (and is NOT marked degraded).
    const cite = await integrationCite(root, ["memory_summary.md:1"]);
    expect(cite).toEqual({ counted: [] });
    expect(cite.reason).toBeUndefined();

    const context = await integrationContext(root);
    expect(context.summary).toContain("<<<MEMORY_SUMMARY");
    expect(context.instructions).toContain("## memory");
    expect(context.degraded).toBeUndefined();
    expect(context.reason).toBeUndefined();

    const status = await integrationStatus(root);
    expect(status.store.degraded).toBe(false);
    expect(status.stage1).toEqual({ pending: 0, selected: 0, deleted: 0 });
  });
});

describe("audit write failure never fails a successful read", () => {
  test("a store that rejects audit inserts still answers search/read/list/cite", async () => {
    const root = join(dir, "audit-rejecting");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- audit trigger fact\n");
    const idx = await Index.create(indexDb(root));
    try {
      idx.driver.exec(
        "CREATE TRIGGER audit_reject BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit blocked'); END",
      );
    } finally {
      idx.close();
    }

    const search = await integrationSearch(root, "audit trigger fact");
    expect(search.hits.length).toBeGreaterThan(0);
    expect(search.degraded).toBeUndefined();

    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.content).toContain("audit trigger fact");

    const list = await integrationList(root);
    expect(list.entries.length).toBeGreaterThan(0);

    expect(await integrationCite(root, ["memory_summary.md:1"])).toEqual({ counted: [] });
  });
});

describe("one recovery verdict across the read faces and injection (C7 P2-3)", () => {
  test("a manifest-only crash window degrades the five faces and withholds injection", async () => {
    const root = join(dir, "manifest-only");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "pre-crash handbook\n");
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n## User Profile\n\n- summary from before the crash\n");
    parkManifestWithoutMarker(root);

    // INJECTION: the pre-crash summary used to reach the model because the
    // renderer only stat()ed the marker, while context/status already reported
    // the same store degraded.
    expect(renderMemoryContext(root)).toBe("");

    // The FIVE read faces agree on one verdict.
    const search = await integrationSearch(root, "pre-crash");
    expect(search).toMatchObject({ hits: [], blocked: 0, degraded: true });
    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read).toMatchObject({
      degraded: true,
      content: "(memcurio memory is temporarily unavailable: crash recovery is pending)",
    });
    const list = await integrationList(root);
    expect(list.degraded).toBe(true);
    // Names are metadata: the listing still answers while degraded.
    expect(list.entries.map((entry) => entry.path)).toContain("MEMORY.md");
    expect(await integrationCite(root, ["MEMORY.md:1-1"])).toEqual({ counted: [], degraded: true });
    expect(await integrationContext(root)).toEqual({
      summary: "",
      instructions: "",
      degraded: true,
      reason: "recovery is pending",
    });

    const status = await integrationStatus(root);
    expect(status.recovery.degraded).toBe(true);
    // `pending` still reports the marker only: a manifest-only window has no
    // marker id to show, but it is not a healthy store either.
    expect(status.recovery.pending).toBeNull();
  });

  test("the OR predicate does not widen a healthy store into degraded", async () => {
    const root = join(dir, "no-pending");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- fact one\n");
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n- keeps summaries short\n");
    expect(isReadFaceRecoveryPending(root)).toBe(false);
    const search = await integrationSearch(root, "fact");
    expect(search.degraded).toBeUndefined();
    expect(search.hits.length).toBeGreaterThan(0);
    expect(renderMemoryContext(root)).toContain("keeps summaries short");
  });
});

describe("query-time structural faults fail soft (R5 P2-4)", () => {
  test("MEMORY.md is a directory: memory_read degrades with an EISDIR class", async () => {
    const root = join(dir, "memory-is-a-dir");
    ensureLayout(root);
    mkdirSync(join(memoryWorkspace(root), "MEMORY.md"));
    // The store OPENS; only the file is structurally unreadable, so this is a
    // query-time fault and used to throw "memory path is not a file" out of
    // the model tool call.
    const read = await integrationRead(root, { path: "MEMORY.md", lineOffset: 3 });
    expect(read).toMatchObject({
      path: "MEMORY.md",
      startLineNumber: 3,
      content: UNAVAILABLE,
      truncated: true,
      blocked: true,
      degraded: true,
    });
    expect(reasonOf(read)).toMatch(MEMORY_FILE_UNAVAILABLE_REASON);
    expect(reasonOf(read)).toBe("store memory file is unavailable: EISDIR");
    // The reason is a category only: no store root, no tmp path, no rel path.
    expect(reasonOf(read)).not.toContain(root);
    expect(reasonOf(read)).not.toContain(tmpdir());
    expect(reasonOf(read)).not.toContain("MEMORY.md");

    // C7 P2-4: cite used to be the one face that still threw
    // "memory path is not a file" here (it resolved provenance through
    // withReadIndex, before the query-time guard). It now answers the same
    // degraded shape as read/context.
    const cite = await integrationCite(root, ["MEMORY.md:1-1"]);
    expect(cite).toMatchObject({ counted: [], degraded: true });
    expect(reasonOf(cite)).toBe("store memory file is unavailable: EISDIR");
    expect(reasonOf(cite)).not.toContain(root);
    expect(reasonOf(cite)).not.toContain(tmpdir());
    // A citation that never reads MEMORY.md is not degraded: the guard is
    // bounded to the file the resolution actually touches.
    expect(await integrationCite(root, ["rollout_summaries/unknown.md:1-1"])).toEqual({ counted: [] });

    // The store itself is healthy: the other faces keep their real answers
    // (the directory is visible in a listing, no degraded marker).
    const list = await integrationList(root);
    expect(list.degraded).toBeUndefined();
    expect(list.entries).toContainEqual({ path: "MEMORY.md", type: "directory" });
    const search = await integrationSearch(root, "anything");
    expect(search.degraded).toBeUndefined();
  });

  test("memory_summary.md is a directory: memory_context degrades instead of throwing", async () => {
    const root = join(dir, "summary-is-a-dir");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- fact one\n");
    mkdirSync(join(memoryWorkspace(root), "memory_summary.md"));
    const context = await integrationContext(root);
    expect(context).toMatchObject({ summary: "", instructions: "", degraded: true });
    expect(reasonOf(context)).toBe("store memory file is unavailable: EISDIR");
    expect(reasonOf(context)).not.toContain(root);
    expect(reasonOf(context)).not.toContain(tmpdir());
    expect(reasonOf(context)).not.toContain("memory_summary.md");

    // Once the summary is a file again the healthy answer is unchanged.
    rmSync(join(memoryWorkspace(root), "memory_summary.md"), { recursive: true, force: true });
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n## User Profile\n\n- keeps summaries short\n");
    const healthy = await integrationContext(root);
    expect(healthy.summary).toContain("<<<MEMORY_SUMMARY");
    expect(healthy.instructions).toContain("## memory");
    expect(healthy.degraded).toBeUndefined();
    expect(healthy.reason).toBeUndefined();
  });
});

describe("the structural guard never relabels a caller path as a store fault (C7 P2-5)", () => {
  test("reading a real directory keeps the descriptive caller error", async () => {
    const root = join(dir, "caller-dir");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- fact one\n");
    mkdirSync(join(memoryWorkspace(root), "skills", "proj"), { recursive: true });

    // These paths exist and are DIRECTORIES the caller named. The store is
    // healthy, so the fault is the caller's argument, not "store memory file is
    // unavailable" — the read face must still throw the descriptive error.
    await expect(integrationRead(root, { path: "rollout_summaries" })).rejects.toThrow("memory path is not a file");
    await expect(integrationRead(root, { path: "skills/proj" })).rejects.toThrow("memory path is not a file");

    // The managed documents keep the fail-soft contract: a directory where the
    // store's own file belongs is a store fault (covered above), and the healthy
    // read is unchanged.
    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.degraded).toBeUndefined();
    expect(read.content).toContain("fact one");
    const context = await integrationContext(root); // summary is absent: empty, healthy
    expect(context.degraded).toBeUndefined();
  });

  test("a path BELOW a managed file keeps the caller's errno error (P2-2)", async () => {
    const root = join(dir, "caller-below-file");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- fact one\n");
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n- summary fact\n");

    // MEMORY.md is a FILE: a path underneath it fails with the caller's own
    // ENOTDIR (lstat of the nested component). The errno branch of the
    // structural guard used to classify ANY ENOTDIR as a store fault, so this
    // was answered `{degraded: true, reason: "... ENOTDIR"}` instead of the
    // descriptive error the caller's argument deserves (C7 P2-5 contract).
    await expect(integrationRead(root, { path: "MEMORY.md/nested" })).rejects.toThrow(/ENOTDIR/);
    await expect(integrationRead(root, { path: "memory_summary.md/nested" })).rejects.toThrow(/ENOTDIR/);

    // The managed documents themselves still fail soft (covered above) and a
    // healthy read is unchanged.
    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.degraded).toBeUndefined();
    expect(read.content).toContain("fact one");
  });
});

describe("a read face pays at most one write budget (P1-1)", () => {
  test("a live writer's lock does not make a healthy read face degrade", async () => {
    const root = join(dir, "read-face-busy");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- budget fact\n");
    const seed = await Index.create(indexDb(root));
    seed.close();

    const writer = await openDb(indexDb(root));
    // Another connection holds the write lock for the WHOLE read. Before the
    // P1-1 fix the open itself took BEGIN IMMEDIATE (wait 20s, fail) and the
    // failed-migration audit spent a SECOND budget: the face answered degraded
    // after ~40s. The open's schema precheck is now read-only, so the only write
    // left is the face's best-effort audit INSERT: one swallowed budget, and the
    // answer stays healthy.
    writer.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    let elapsed = -1;
    const list = await (async () => {
      try {
        return await integrationList(root);
      } finally {
        elapsed = Date.now() - started;
        try {
          writer.exec("ROLLBACK");
        } catch {
          // the read face never joined the writer's transaction
        }
        writer.close();
      }
    })();
    expect(list.degraded).toBeUndefined();
    expect(list.entries.some((entry) => entry.path === "MEMORY.md")).toBe(true);
    // One write budget is 20s; two budgets (the old regression) are >40s.
    expect(elapsed).toBeLessThan(35_000);
  }, 60_000);
});

describe("the structural guard never widens caller-error or gate semantics", () => {
  test("invalid paths/parameters and the pause gate still throw on a healthy store", async () => {
    const root = join(dir, "guard-scope");
    ensureLayout(root);
    writeWorkspaceText(root, "MEMORY.md", "# Task Group: proj\n\n- fact one\n");
    symlinkSync(join(memoryWorkspace(root), "MEMORY.md"), join(memoryWorkspace(root), "link.md"));

    // Parameter and path errors are the caller errors, not store faults.
    await expect(integrationRead(root, { path: "MEMORY.md", lineOffset: 0 })).rejects.toThrow("line_offset must be >= 1");
    await expect(integrationRead(root, { path: "missing.md" })).rejects.toThrow("memory path not found");
    await expect(integrationRead(root, { path: "../escape.md" })).rejects.toThrow("invalid memory path");
    await expect(integrationRead(root, { path: "link.md" })).rejects.toThrow("must not be a symlink");
    await expect(integrationList(root, { cursor: "nope" })).rejects.toThrow("invalid cursor");

    // The pause gate keeps failing closed on every face it guards.
    await expect(integrationRead(root, { path: "MEMORY.md", isPaused: () => true })).rejects.toThrow("memory is disabled");
    await expect(integrationSearch(root, "fact", 10, { isPaused: () => true })).rejects.toThrow("memory is disabled");
    await expect(integrationList(root, { isPaused: () => true })).rejects.toThrow("memory is disabled");
    await expect(integrationCite(root, ["MEMORY.md:1-1"], { isPaused: () => true })).rejects.toThrow("memory is disabled");
  });
});
describe("model-facing status never leaks the store path (C7 P2-7)", () => {
  test("a broken security ledger directory reports a sanitized category only", async () => {
    const root = join(dir, "ledger-dir-is-a-file");
    ensureLayout(root);
    writeFileSync(join(root, "state", "security"), "not a directory");
    const status = await integrationStatus(root);
    expect(status.securityLedger.chainOk).toBe(false);
    // Previously the raw fs message (`scandir '/…/state/security'`) reached
    // the model tool result; only the sanitized class may ride it now.
    expect(status.securityLedger.error).toBe("security ledger directory is unreadable: ENOTDIR");
    expect(status.securityLedger.error ?? "").not.toContain("scandir");
    // The contract has exactly two fields that NAME the store (top-level `root`
    // and `store.root`); every other value in the answer must be path-free.
    const { root: storeRoot, store, ...rest } = status;
    expect(storeRoot).toBe(root);
    expect(store.root).toBe(root);
    expect(JSON.stringify(rest)).not.toContain(root);
    expect(JSON.stringify(rest)).not.toContain(tmpdir());
  });
});
