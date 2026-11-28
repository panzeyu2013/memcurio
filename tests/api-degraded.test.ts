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
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { writeWorkspaceText } from "../src/core/workspace.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "api-degraded-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const UNAVAILABLE = "(memory store unavailable)";

/** Only the search face carries the sanitized reason (the other faces report
 *  the degradation by the `degraded` marker alone, keeping their shapes). */
function reasonOf(result: object): string {
  return "reason" in result ? String((result as { reason?: unknown }).reason) : "";
}

/** The five read faces must ANSWER on an unusable store, never throw. */
async function expectDegradedReadFaces(root: string): Promise<void> {
  const search = await integrationSearch(root, "deployment token");
  expect(search.hits).toEqual([]);
  expect(search.blocked).toBe(0);
  expect(search.degraded).toBe(true);
  expect(reasonOf(search)).toMatch(/^store (layout|database) is unavailable: \S+$/);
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

  const list = await integrationList(root);
  expect(list).toMatchObject({ path: "", entries: [], truncated: false, degraded: true });

  const cite = await integrationCite(root, ["MEMORY.md:1-1"]);
  expect(cite).toEqual({ counted: [], degraded: true });

  const context = await integrationContext(root);
  expect(context).toEqual({ summary: "", instructions: "", degraded: true });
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
    expect(search.hits.length).toBeGreaterThan(0);
    expect(search.hits[0]?.rel).toBe("MEMORY.md");

    const read = await integrationRead(root, { path: "MEMORY.md" });
    expect(read.content).toContain("deployment uses the api token");
    expect(read.blocked).toBeUndefined();
    expect(read.degraded).toBeUndefined();

    const list = await integrationList(root);
    expect(list.entries.some((entry) => entry.path === "MEMORY.md")).toBe(true);
    expect(list.degraded).toBeUndefined();

    // The derived summary never counts as reuse: the healthy answer is the same
    // empty citation the pre-R5 code returned (and is NOT marked degraded).
    expect(await integrationCite(root, ["memory_summary.md:1"])).toEqual({ counted: [] });

    const context = await integrationContext(root);
    expect(context.summary).toContain("<<<MEMORY_SUMMARY");
    expect(context.instructions).toContain("## memory");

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
