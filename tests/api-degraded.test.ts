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
import { ensureLayout, indexDb, memoryWorkspace } from "../src/core/paths.js";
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
