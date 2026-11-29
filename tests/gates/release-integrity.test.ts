import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePackedPaths } from "../../scripts/pack-output.js";

const repoRoot = join(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// bun pm pack dry-run parsing (pack-check allowlist gate)
// ---------------------------------------------------------------------------

describe("packed-path parsing", () => {
  test("reads one path per packed line", () => {
    const output = "bun pm pack v1.3.14\npacked 12345 package.json\npacked 67 dist/plugin/index.js\n";
    expect(parsePackedPaths(output)).toEqual(["package.json", "dist/plugin/index.js"]);
  });

  test("fails closed when the dry-run format no longer matches", () => {
    expect(() => parsePackedPaths("bun pm pack v1.3.14\nsome future listing format\n")).toThrow(
      /refusing to pass the package allowlist gate/,
    );
  });

  test("fails closed on empty output", () => {
    expect(() => parsePackedPaths("\n")).toThrow(/empty file list/);
  });
});

// ---------------------------------------------------------------------------
// Release notes composition (scripts/release-notes.mjs)
// ---------------------------------------------------------------------------

const releaseNotesScript = join(repoRoot, "scripts", "release-notes.mjs");

const MIXED_CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "",
  "- unreleased change",
  "",
  "## [1.2.3] - 2026-01-02",
  "",
  "### Fixed",
  "",
  "- dated fix",
  "",
].join("\n");

function writeChangelog(text: string): string {
  const path = join(tempDir("memcurio-changelog-"), "CHANGELOG.md");
  writeFileSync(path, text, "utf8");
  return path;
}

function runReleaseNotes(version: string, changelogPath: string): { status: number | null; stderr: string; notes: string } {
  const out = join(tempDir("memcurio-notes-"), "notes.md");
  const result = spawnSync(
    process.execPath,
    [releaseNotesScript, version, "--out", out, "--changelog", changelogPath],
    { encoding: "utf8" },
  );
  return {
    status: result.status,
    stderr: result.stderr ?? "",
    notes: result.status === 0 ? readFileSync(out, "utf8") : "",
  };
}

describe("release notes", () => {
  test("uses the dated section and warns when [Unreleased] is non-empty", () => {
    const { status, stderr, notes } = runReleaseNotes("1.2.3", writeChangelog(MIXED_CHANGELOG));
    expect(status).toBe(0);
    expect(notes).toContain("dated fix");
    expect(notes).not.toContain("unreleased change");
    expect(stderr).toContain("fold it into the dated section");
  });

  test("falls back to a non-empty [Unreleased] when the version section is absent", () => {
    const { status, stderr, notes } = runReleaseNotes("9.9.9", writeChangelog(MIXED_CHANGELOG));
    expect(status).toBe(0);
    expect(notes).toContain("unreleased change");
    expect(notes).toContain("Composed from the CHANGELOG [Unreleased] section");
    expect(stderr).toContain("using the [Unreleased] block");
  });

  test("fails when neither section has content", () => {
    const empty = "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-01-02\n";
    const { status, stderr } = runReleaseNotes("9.9.9", writeChangelog(empty));
    expect(status).toBe(1);
    expect(stderr).toContain("prepare the release section first");
  });

  test("parses the version when a flag precedes it", () => {
    const changelogPath = writeChangelog(MIXED_CHANGELOG);
    const out = join(tempDir("memcurio-notes-"), "notes.md");
    // The old positional scan took the flag VALUE as the version.
    const result = spawnSync(
      process.execPath,
      [releaseNotesScript, "--changelog", changelogPath, "1.2.3", "--out", out],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("dated fix");
  });

  test("creates a missing output directory (CI trees have no .smoke/)", () => {
    const changelogPath = writeChangelog(MIXED_CHANGELOG);
    const out = join(tempDir("memcurio-notes-"), "nested", "deeper", "notes.md");
    const result = spawnSync(process.execPath, [releaseNotesScript, "1.2.3", "--out", out, "--changelog", changelogPath], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("dated fix");
  });

  test("does not warn when [Unreleased] is empty", () => {
    const dated = "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-01-02\n\n### Fixed\n\n- dated fix\n";
    const { status, stderr } = runReleaseNotes("1.2.3", writeChangelog(dated));
    expect(status).toBe(0);
    expect(stderr).not.toContain("Unreleased");
  });
});

// ---------------------------------------------------------------------------
// Release gate self-containment (both workflows, structural)
// ---------------------------------------------------------------------------

function workflow(file: string): string {
  return readFileSync(join(repoRoot, ".github", "workflows", file), "utf8");
}

/** Comment lines carry no instruction: a commented-out command must not
 *  satisfy an invariant. */
function instructions(yml: string): string {
  return yml
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

/** A bare `bun run test` step (parallel mode), as opposed to test:coverage. */
const PARALLEL_SUITE = /^\s*(?:- run: )?bun run test\s*$/m;

/** True when some line of `text` runs exactly `command` — either as a plain
 *  run-block line (arbitrary indentation) or as a `- run: <command>` list
 *  item. A longer command merely containing the text does not count, and
 *  `instructions()` has already dropped commented-out lines. */
function runsCommand(text: string, command: string): boolean {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*(?:-\\s*run:\\s*)?${escaped}\\s*$`, "m").test(text);
}

/** Deterministic, secret-free eval chain also enforced by ci.yml and
 *  nightly.yml (no model, no network, no credentials). */
const DETERMINISTIC_EVAL_COMMANDS = [
  "bun run eval:lexical",
  "bun run eval:retrieval",
  "bun run eval:collect verify",
  "bun run eval:retrieval:v2",
] as const;

describe("release gate self-containment", () => {
  test("the release gate runs both the parallel suite and the coverage floor", () => {
    // release.yml states the gate must be self-contained: tag-triggered
    // workflows race CI, so a red CI job elsewhere cannot block a release.
    // CI runs the parallel suite AND the serial coverage suite (the parallel
    // mode fails in ways the isolated run cannot see), so the release gate
    // must not be weaker than CI.
    const gate = instructions(workflow("release.yml"));
    expect(gate).toContain("bun run test:coverage");
    expect(gate).toMatch(PARALLEL_SUITE);
  });

  test("release creation is tag-push-only and the tag is proven at this commit", () => {
    // A dispatch (or a moved tag) must never create a lightweight tag at a
    // branch head and publish it. The workflow requires an annotated tag at
    // GITHUB_SHA, a green main-branch CI run for that commit, and a
    // tag-name from github.ref_name (never a version string that could
    // disagree with the pushed tag).
    const release = workflow("release.yml");
    expect(release).toContain("Verify tag provenance");
    expect(release).toContain("Require a green CI run on main");
    expect(release).toContain("tag_name: " + "$" + "{{ github.ref_name }}");
    const create = release.slice(release.indexOf("Create GitHub Release"));
    expect(create).toContain("github.event_name == 'push'");
  });

  test("the release gate runs the same deterministic eval chain as ci", () => {
    // Tag-triggered workflows race CI, so a red privacy/retrieval eval in the
    // parallel CI run cannot block the Release: the release gate must run the
    // chain itself (docs/operations.md "same gate" promise). Assert parity in
    // both directions so neither workflow can silently drop a command.
    const ci = instructions(workflow("ci.yml"));
    const gate = instructions(workflow("release.yml"));
    for (const command of DETERMINISTIC_EVAL_COMMANDS) {
      expect(runsCommand(ci, command), `ci.yml no longer runs the deterministic eval command "${command}"`).toBe(true);
      expect(
        runsCommand(gate, command),
        `release.yml "Full gate" is missing the deterministic eval command "${command}" (must match ci.yml's eval chain)`,
      ).toBe(true);
    }
  });

  test("the eval parity check tolerates indentation and ignores commented-out commands", () => {
    expect(runsCommand("          bun run eval:lexical\n", "bun run eval:lexical")).toBe(true);
    expect(runsCommand("      - run: bun run eval:lexical\n", "bun run eval:lexical")).toBe(true);
    // A commented-out command carries no instruction (instructions() strips it).
    expect(runsCommand(instructions("      # bun run eval:lexical\n"), "bun run eval:lexical")).toBe(false);
    // A longer, unrelated command must not satisfy the invariant by substring.
    expect(runsCommand("bun run eval:lexical:extra\n", "bun run eval:lexical")).toBe(false);
  });

  test("both workflows exercise the node:sqlite driver", () => {
    for (const file of ["ci.yml", "release.yml"]) {
      expect(instructions(workflow(file))).toContain("bun run smoke:node");
    }
  });

  test("ci runs the node smoke on both supported node lines and keeps the parallel suite", () => {
    const ci = instructions(workflow("ci.yml"));
    expect(ci.match(/bun run smoke:node/g) ?? []).toHaveLength(2);
    // The serial coverage run is the floor; the parallel mode fails differently
    // (per-file worker isolation), so CI must keep running it too.
    expect(ci).toMatch(PARALLEL_SUITE);
  });

  test("the workflow verifier runs after the toolchain is pinned", () => {
    // It used to run before setup-bun on the runner's preinstalled node; the
    // pin is only meaningful if the verifier comes after it.
    for (const file of ["ci.yml", "release.yml"]) {
      const text = workflow(file);
      const bunStep = text.indexOf("oven-sh/setup-bun");
      const verifyStep = text.indexOf("Verify workflow action pins");
      expect(bunStep).toBeGreaterThan(-1);
      expect(verifyStep).toBeGreaterThan(bunStep);
      expect(instructions(text)).not.toContain("node scripts/verify-workflow-action-pins.mjs");
    }
  });

  test("no workflow swallows a failing step", () => {
    for (const file of ["ci.yml", "release.yml"]) {
      expect(instructions(workflow(file))).not.toMatch(/\|\|\s*true/);
    }
  });
});

// ---------------------------------------------------------------------------
// Release fail-closed guard (the release.yml refuse step)
// ---------------------------------------------------------------------------

const hasBash = spawnSync("bash", ["--version"]).status === 0;
const hasJq = spawnSync("jq", ["--version"]).status === 0;

/** Extract the refuse step's shell block so the test exercises the shipped
 *  script text instead of a drifting copy. */
function refuseStepScript(): string {
  const yml = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
  const step = yml.indexOf("- name: Refuse re-publishing an existing release");
  if (step < 0) throw new Error("release.yml: refuse step not found");
  const runAt = yml.indexOf("run: |", step);
  if (runAt < 0) throw new Error("release.yml: refuse step has no run block");
  const lines = yml.slice(runAt + "run: |".length).split("\n").slice(1);
  const body: string[] = [];
  let indent: number | undefined;
  for (const line of lines) {
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const current = line.length - line.trimStart().length;
    if (indent === undefined) indent = current;
    if (current < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n").replaceAll("$" + "{{ env.PKG_VERSION }}", "9.9.9");
}

const GH_STUB = [
  "#!/usr/bin/env bash",
  'printf "%s\\n" "$*" >> "$STUB_LOG"',
  'case "$STUB_MODE" in',
  // Emulate gh's real field validation: the shipped step must ask for
  // isDraft (there is no `draft` field) or the lookup would exit 1.
  "  published|draft)",
  '    if [[ "$*" == *"release delete"* ]]; then exit 0; fi',
  "    if [[ \"$*\" != *isDraft* ]]; then echo \"Unknown JSON field: \\\"draft\\\"\" >&2; exit 1; fi",
  "    if [ \"$STUB_MODE\" = \"draft\" ]; then printf '{\"id\":1,\"isDraft\":true}\\n'; else printf '{\"id\":1,\"isDraft\":false}\\n'; fi",
  "    exit 0 ;;",
  '  notfound) echo "release not found" >&2 ; exit 1 ;;',
  '  notfound-http) echo "HTTP 404: Not Found (https://api.github.com/example/releases/tags/v9.9.9)" >&2 ; exit 1 ;;',
  '  rate-limit) echo "HTTP 403: API rate limit exceeded" >&2 ; exit 1 ;;',
  '  network) echo "dial tcp: i/o timeout" >&2 ; exit 1 ;;',
  '  server-error) echo "HTTP 502: Bad Gateway" >&2 ; exit 1 ;;',
  "esac",
  'echo "unexpected STUB_MODE: $STUB_MODE" >&2',
  "exit 2",
].join("\n");

function runRefuseGuard(mode: string): { status: number | null; stdout: string; stderr: string; calls: string } {
  const dir = tempDir("memcurio-gh-");
  const logPath = join(dir, "calls.log");
  writeFileSync(logPath, "");
  const stubPath = join(dir, "gh");
  writeFileSync(stubPath, GH_STUB, "utf8");
  chmodSync(stubPath, 0o755);
  const result = spawnSync("bash", ["-c", refuseStepScript()], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      STUB_MODE: mode,
      STUB_LOG: logPath,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    calls: readFileSync(logPath, "utf8"),
  };
}

describe("release refuse guard", () => {
  test.skipIf(!hasBash || !hasJq)("deletes a stale draft and proceeds", () => {
    const { status, calls } = runRefuseGuard("draft");
    expect(status).toBe(0);
    expect(calls).toContain("release delete v9.9.9 --yes --cleanup-tag=false");
  });

  test.skipIf(!hasBash || !hasJq)("fails closed on a published release", () => {
    const { status, stdout, stderr, calls } = runRefuseGuard("published");
    expect(status).toBe(1);
    expect(stdout + stderr).toContain("already published");
    expect(calls).not.toContain("release delete");
  });

  test.skipIf(!hasBash || !hasJq)("treats gh not-found as absent", () => {
    const { status, calls } = runRefuseGuard("notfound");
    expect(status).toBe(0);
    expect(calls).not.toContain("release delete");
  });

  test.skipIf(!hasBash || !hasJq)("fails closed on a bare HTTP 404 (proxy / non-gh error)", () => {
    // Only gh's explicit "release not found" proves absence; a bare 404 can
    // come from a proxy and must not authorize a re-release.
    const { status, stdout, stderr, calls } = runRefuseGuard("notfound-http");
    expect(status).toBe(1);
    expect(stdout + stderr).toContain("failing closed");
    expect(calls).not.toContain("release delete");
  });

  for (const mode of ["rate-limit", "network", "server-error"]) {
    test.skipIf(!hasBash || !hasJq)(`fails closed on ${mode}`, () => {
      const { status, stdout, stderr, calls } = runRefuseGuard(mode);
      expect(status).toBe(1);
      expect(stdout + stderr).toContain("failing closed");
      expect(calls).not.toContain("release delete");
    });
  }
});
