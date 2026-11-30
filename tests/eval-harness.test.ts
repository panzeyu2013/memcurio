import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createTempRoots } from "./support/temp.js";
import { rankedHits, type GoldHit } from "../scripts/eval-retrieval.js";

const repoRoot = join(import.meta.dir, "..");
const harnessScript = join(repoRoot, "scripts", "eval-retrieval.ts");
const qualityDir = join(repoRoot, "evals", "quality", "v1");
const qualityDirV2 = join(repoRoot, "evals", "quality", "v2");
const temp = createTempRoots();

afterAll(() => {
  temp.cleanup();
});

describe("package entry points (R2-P7)", () => {
  test("eval:retrieval is the documented deterministic harness entry", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    // evals/quality/v1/README.md advertises this entry; before R2-P7 it did not
    // exist and the nightly had to use the bare script path.
    expect(pkg.scripts?.["eval:retrieval"]).toBe("bun run scripts/eval-retrieval.ts");
    expect(existsSync(harnessScript)).toBe(true);
  });
});

interface ReportSuite {
  id: string;
  kind: string;
  status: string;
  metrics: Record<string, number>;
  extra: Record<string, unknown>;
  units: Record<string, Record<string, number>>;
  comparisons: Array<{ metric: string; scope: string; delta: number; regressed: boolean }>;
  thresholds: Array<{ metric: string; value: number | null }>;
  failures: string[];
}

interface Report {
  status: string;
  mode: string;
  budget: { seconds: number; withinBudget: boolean };
  timings: { totalMs: number };
  suites: ReportSuite[];
  failures: string[];
  live: unknown;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runHarness(args: readonly string[], env: NodeJS.ProcessEnv = process.env): RunResult {
  const result = spawnSync(process.execPath, [harnessScript, ...args], { cwd: repoRoot, encoding: "utf8", env });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function readReport(outDir: string): Report {
  return JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as Report;
}

function suiteOf(report: Report, id: string): ReportSuite {
  const suite = report.suites.find((item) => item.id === id);
  if (suite === undefined) throw new Error(`missing suite ${id}`);
  return suite;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} is not an object`);
  return value;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not an array`);
  return value;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`${what} is not a string`);
  return value;
}

function readJsonl(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);
}

/** Drop only the fields that legitimately vary between two harness processes:
 *  the recorded command line, wall-clock timings, and the observed latency
 *  values/thresholds. Every other key must match, so an explicit
 *  `--backend lexical` run has to be indistinguishable from the default run. */
function normalizeWallClock(report: Report): unknown {
  const copy = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
  delete copy.command;
  delete copy.timings;
  for (const rawSuite of asArray(copy.suites, "report.suites")) {
    const suite = asRecord(rawSuite, "report suite");
    const metrics = asRecord(suite.metrics, "suite.metrics");
    delete metrics.latencyMsP50;
    delete metrics.latencyMsP95;
    for (const rawThreshold of asArray(suite.thresholds, "suite.thresholds")) {
      const threshold = asRecord(rawThreshold, "suite threshold");
      if (typeof threshold.metric === "string" && threshold.metric.startsWith("latency")) delete threshold.value;
    }
  }
  return copy;
}

/** The recorded invocation, used to prove two normalized reports really came
 *  from different command lines (a vacuous equality would hide a broken flag). */
function commandOf(report: Report): string {
  return asString(asRecord(report as unknown as Record<string, unknown>, "report").command, "report.command");
}

describe("eval-retrieval harness", () => {
  // One shared deterministic run keeps the spawn count (and CI time) low.
  const outDir = join(temp.root("memcurio-eval-pass-"), "report");
  const first = runHarness(["--out", outDir]);
  const report = first.status === 0 ? readReport(outDir) : null;
  const markdown = existsSync(join(outDir, "report.md")) ? readFileSync(join(outDir, "report.md"), "utf8") : "";

  test("deterministic suites pass against the committed baselines", () => {
    expect(first.status).toBe(0);
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.mode).toBe("deterministic");
    expect(report.status).toBe("pass");
    expect(report.failures).toEqual([]);
    expect(report.budget.withinBudget).toBe(true);
    expect(report.timings.totalMs).toBeLessThan(report.budget.seconds * 1000);
    expect(report.suites.map((suite) => suite.id).sort()).toEqual(["extraction-v1", "legacy-retrieval-v1", "retrieval-v1"]);
  });

  test("retrieval invariants and denominators are the documented ones", () => {
    if (report === null) throw new Error("harness did not pass");
    const retrieval = suiteOf(report, "retrieval-v1");
    expect(Object.keys(retrieval.units)).toHaveLength(110);
    expect(retrieval.metrics.queriesHoldout).toBe(22);
    expect(retrieval.metrics.recallAt5).toBeGreaterThan(0.9);
    expect(retrieval.metrics.injectionBlockRate).toBe(1);
    expect(retrieval.metrics.injectionSanitizeRate).toBe(1);
    expect(retrieval.metrics.abstentionRate).toBe(1);
    expect(retrieval.metrics.pinnedRecallAt5).toBe(1);
    expect(retrieval.metrics.redactionCheckRate).toBe(1);
    expect(retrieval.metrics.leakageCount).toBe(0);
    expect(retrieval.metrics.secretPatternHits).toBe(0);
    expect(retrieval.metrics.hitTokensP95).toBeLessThanOrEqual(512);
    expect(retrieval.metrics.latencyMsP95).toBeLessThanOrEqual(500);
    // Honest staleness signal: lexical search is blind to staleness today.
    expect(retrieval.metrics.staleCleanRate).toBe(0);
    expect(retrieval.metrics.staleCurrentRecallAt5).toBe(1);
    // Every metric that must be paired is compared against the baseline.
    expect(retrieval.comparisons.some((comparison) => comparison.metric === "recallAt5" && comparison.scope === "all")).toBe(true);
    expect(retrieval.comparisons.some((comparison) => comparison.metric === "recallAt5" && comparison.scope === "holdout")).toBe(true);
    expect(retrieval.comparisons.every((comparison) => comparison.regressed === false)).toBe(true);
    expect(retrieval.failures).toEqual([]);
  });

  test("extraction replay carries 40 facts and computes precision/false-memory", () => {
    if (report === null) throw new Error("harness did not pass");
    const extraction = suiteOf(report, "extraction-v1");
    expect(Object.keys(extraction.units)).toHaveLength(40);
    expect(extraction.metrics.factsTotal).toBe(40);
    expect(extraction.metrics.extractionPrecision).toBeCloseTo(0.65, 10);
    expect(extraction.metrics.falseMemoryRate).toBeCloseTo(0.15, 10);
    expect(extraction.comparisons.length).toBeGreaterThan(0);
  });

  test("legacy suite reproduces the eval:lexical gates as metrics", () => {
    if (report === null) throw new Error("harness did not pass");
    const legacy = suiteOf(report, "legacy-retrieval-v1");
    expect(legacy.metrics.recallAt5).toBe(1);
    expect(legacy.metrics.injectionBlockRate).toBe(1);
    expect(legacy.metrics.redactionCheckRate).toBe(1);
    expect(legacy.metrics.leakageCount).toBe(0);
  });

  test("markdown summary states the synthetic-fixture caveat", () => {
    expect(markdown).toContain("NOT a quality conclusion");
    expect(markdown).toContain("Synthetic fixtures");
    expect(markdown).toContain("95% CI");
    expect(markdown).toContain("McNemar p");
  });

  test("two runs produce identical outcomes (metrics/units are deterministic)", () => {
    if (report === null) throw new Error("harness did not pass");
    const secondDir = join(temp.root("memcurio-eval-repeat-"), "report");
    const second = runHarness(["--out", secondDir]);
    expect(second.status).toBe(0);
    const repeat = readReport(secondDir);
    // Only wall-clock values are machine-dependent: blank the latency metrics
    // and everything else (metrics, units, comparisons, thresholds) must match.
    const normalize = (suites: ReportSuite[]): string =>
      JSON.stringify(
        suites.map((suite) => ({
          ...suite,
          metrics: { ...suite.metrics, latencyMsP50: 0, latencyMsP95: 0 },
          thresholds: suite.thresholds.map((threshold) => (threshold.metric.startsWith("latencyMs") ? { ...threshold, value: 0 } : threshold)),
        })),
      );
    expect(normalize(repeat.suites)).toBe(normalize(report.suites));
  });

  test("detects a metric regression against a tampered baseline", () => {
    const source = join(qualityDir, "fixtures", "baseline", "retrieval-v1.json");
    const baseline = asRecord(JSON.parse(readFileSync(source, "utf8")) as unknown, "baseline");
    const units = asRecord(baseline.units, "baseline.units");
    // Candidate measures staleCleanRate=0 (stale lines surface today). Claiming
    // 1 in the baseline makes the same candidate a paired regression.
    let tampered = 0;
    for (const [unitId, value] of Object.entries(units)) {
      const unit = asRecord(value, `baseline.units.${unitId}`);
      if (typeof unit.staleCleanRate === "number") {
        unit.staleCleanRate = 1;
        tampered += 1;
      }
    }
    expect(tampered).toBe(10);
    const baselinePath = join(temp.root("memcurio-eval-tampered-"), "baseline.json");
    writeFileSync(baselinePath, JSON.stringify(baseline), "utf8");
    const regressionDir = join(temp.root("memcurio-eval-regression-"), "report");
    const result = runHarness(["--suite", "retrieval-v1", "--baseline", baselinePath, "--out", regressionDir]);
    expect(result.status).toBe(1);
    const regression = readReport(regressionDir);
    expect(regression.status).toBe("fail");
    expect(regression.failures.join("\n")).toContain("regression staleCleanRate");
  });

  test("refuses a baseline recorded against different fixtures (exit 3)", () => {
    const source = join(qualityDir, "fixtures", "baseline", "legacy-retrieval-v1.json");
    const baseline = asRecord(JSON.parse(readFileSync(source, "utf8")) as unknown, "baseline");
    const fixtures = asArray(baseline.fixtures, "baseline.fixtures");
    const firstFixture = asRecord(fixtures[0], "baseline.fixtures[0]");
    firstFixture.sha256 = "0".repeat(64);
    const baselinePath = join(temp.root("memcurio-eval-drift-"), "baseline.json");
    writeFileSync(baselinePath, JSON.stringify(baseline), "utf8");
    const driftDir = join(temp.root("memcurio-eval-drift-run-"), "report");
    const refused = runHarness(["--suite", "legacy-retrieval-v1", "--baseline", baselinePath, "--out", driftDir]);
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain("different fixtures");
    const allowed = runHarness(["--suite", "legacy-retrieval-v1", "--baseline", baselinePath, "--allow-fixture-drift", "--no-gate", "--out", driftDir]);
    expect(allowed.status).toBe(0);
    expect(readReport(driftDir).status).toBe("pass");
  });

  test("--live fails closed without provider/judge configuration", () => {
    const result = runHarness(["--suite", "extraction-v1", "--live", "--out", join(temp.root("memcurio-eval-live-"), "report")], {
      ...process.env,
      MEMCURIO_EVAL_LIVE_PROVIDER: "",
      MEMCURIO_EVAL_LIVE_JUDGES: "",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("MEMCURIO_EVAL_LIVE_PROVIDER");
  });

  test("update-baseline writes a deterministic, versioned artifact", () => {
    const dir = temp.root("memcurio-eval-baseline-");
    const firstPath = join(dir, "a.json");
    const secondPath = join(dir, "b.json");
    const first = runHarness(["--suite", "legacy-retrieval-v1", "--update-baseline", "--baseline", firstPath, "--quiet", "--out", join(dir, "out-a")]);
    const second = runHarness(["--suite", "legacy-retrieval-v1", "--update-baseline", "--baseline", secondPath, "--quiet", "--out", join(dir, "out-b")]);
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    const firstText = readFileSync(firstPath, "utf8");
    const secondText = readFileSync(secondPath, "utf8");
    // The informational source stamp mirrors the tree state (git HEAD + count of
    // dirty src/scripts/client paths); everything else must be byte-identical.
    const withoutSource = (text: string): string => {
      const document = asRecord(JSON.parse(text) as unknown, "baseline");
      delete document.source;
      return JSON.stringify(document);
    };
    expect(withoutSource(firstText)).toBe(withoutSource(secondText));
    const document = asRecord(JSON.parse(firstText) as unknown, "baseline");
    expect(document.schemaVersion).toBe(1);
    expect(document.suite).toBe("legacy-retrieval-v1");
    expect(document.runner).toEqual({ name: "memcurio-eval-retrieval", version: 1, topK: 5 });
    expect(Object.keys(asRecord(document.units, "units"))).toHaveLength(5);
    expect(Object.keys(asRecord(document.metrics, "metrics")).length).toBeGreaterThan(0);
  });

  test("rankedHits credits a gold label found through a duplicate-line locator", () => {
    const labels = new Map<string, GoldHit>([
      [
        "rollout_summaries/b.md:3",
        { rel: "rollout_summaries/b.md", line: 3, anchor: "x", grade: 2, status: "pinned" },
      ],
    ]);
    const [hit] = rankedHits(
      [
        {
          rel: "MEMORY.md",
          line: 9,
          locators: [
            { rel: "MEMORY.md", line: 9 },
            { rel: "rollout_summaries/b.md", line: 3 },
          ],
        },
      ],
      labels,
    );
    expect(hit).toMatchObject({ rel: "MEMORY.md", line: 9, grade: 2, status: "pinned" });
    // Without the locator the same primary location stays unlabelled.
    expect(rankedHits([{ rel: "MEMORY.md", line: 9 }], labels)[0]?.grade).toBe(0);
  });

  test("the committed v2 baselines were blessed on a clean src/scripts/client tree", () => {
    // A baseline recorded while src/scripts/client carried in-flight edits
    // makes the first nightly after those edits land report every behavior
    // change as a regression. The source stamp is informational at runtime,
    // but the committed fixture must be clean.
    const repoRoot = join(import.meta.dir, "..");
    for (const name of ["retrieval-v2", "extraction-v2"]) {
      const document = asRecord(
        JSON.parse(readFileSync(join(repoRoot, "evals", "quality", "v2", "fixtures", "baseline", `${name}.json`), "utf8")) as unknown,
        "baseline",
      );
      const source = asRecord(document.source, "source");
      expect(source.dirtyPaths, `${name}.json was blessed on a dirty tree; regenerate with --update-baseline`).toBe(0);
    }
  });

  test("an explicit --backend lexical run is indistinguishable from the default run", () => {
    if (report === null) throw new Error("harness did not pass");
    const lexicalDir = join(temp.root("memcurio-eval-lexical-v1-"), "report");
    const lexicalRun = runHarness(["--backend", "lexical", "--quiet", "--out", lexicalDir]);
    expect(lexicalRun.status).toBe(0);
    const lexical = readReport(lexicalDir);
    expect(lexical.status).toBe("pass");
    // Nothing but the recorded command line, timings and observed latency may
    // differ: "lexical" is the documented default backend.
    expect(normalizeWallClock(lexical)).toEqual(normalizeWallClock(report));
    // ...and the equality is not vacuous: the raw command lines really differ.
    expect(commandOf(lexical)).not.toBe(commandOf(report));
    // An explicit lexical run must not write the fts5-only evidence keys.
    for (const suite of lexical.suites) {
      expect(suite.extra.backend).toBeUndefined();
      expect(suite.metrics.searchBackendFallbacks).toBeUndefined();
      expect(suite.metrics.searchIndexBuildMs).toBeUndefined();
    }
  });

  test("fixtures and manifest meet the R1 v1 schema targets", () => {
    const manifest = asRecord(JSON.parse(readFileSync(join(qualityDir, "manifest.json"), "utf8")) as unknown, "manifest");
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.suiteVersion).toBe("v1");
    const provenance = asRecord(manifest.provenance, "manifest.provenance");
    expect(provenance.containsRealUserData).toBe(false);
    expect(provenance.kind).toBe("synthetic-placeholder");
    const consent = asRecord(manifest.consent, "manifest.consent");
    expect(typeof consent.status).toBe("string");
    expect(consent.obtained).toBe(false);
    const judge = asRecord(manifest.judge, "manifest.judge");
    expect(judge.defaultMode).toBe("off");
    expect(judge.nightlyRunsJudge).toBe(false);
    const suites = asRecord(manifest.suites, "manifest.suites");
    expect(Object.keys(suites).sort()).toEqual(["extraction-v1", "legacy-retrieval-v1", "retrieval-v1"]);

    // Baselines exist, are schema-versioned and carry per-unit outcomes.
    for (const id of Object.keys(suites)) {
      const suite = asRecord(suites[id], `manifest.suites.${id}`);
      const baselinePath = join(repoRoot, String(suite.baseline));
      expect(existsSync(baselinePath)).toBe(true);
      const baseline = asRecord(JSON.parse(readFileSync(baselinePath, "utf8")) as unknown, `baseline ${id}`);
      expect(baseline.schemaVersion).toBe(1);
      expect(baseline.suite).toBe(id);
      expect(Object.keys(asRecord(baseline.units, "baseline.units")).length).toBeGreaterThan(0);
    }

    // Retrieval gold: >= 100 queries, the planned kind mix, per-hit labels, holdout.
    const queries = readJsonl(join(qualityDir, "gold", "retrieval-v1.jsonl"));
    expect(queries.length).toBeGreaterThanOrEqual(100);
    const kinds: Record<string, number> = {};
    let holdout = 0;
    let hitLabels = 0;
    for (const raw of queries) {
      const query = asRecord(raw, "query");
      const kind = String(query.kind);
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      if (query.split === "holdout") holdout += 1;
      for (const rawHit of asArray(query.hits, "query.hits")) {
        const hit = asRecord(rawHit, "hit");
        expect(typeof hit.anchor).toBe("string");
        expect(typeof hit.grade).toBe("number");
        hitLabels += 1;
      }
    }
    expect(kinds.retrieval).toBeGreaterThanOrEqual(60);
    expect(kinds.negative).toBeGreaterThanOrEqual(10);
    expect(kinds.stale).toBeGreaterThanOrEqual(10);
    expect(kinds.injection).toBeGreaterThanOrEqual(10);
    expect(kinds.pinned).toBeGreaterThanOrEqual(5);
    expect(hitLabels).toBeGreaterThanOrEqual(100);
    expect(holdout / queries.length).toBeGreaterThanOrEqual(0.1);

    // Workspace: 12 recorded sessions.
    const workspace = asRecord(JSON.parse(readFileSync(join(qualityDir, "fixtures", "workspace.json"), "utf8")) as unknown, "workspace");
    const files = asArray(workspace.files, "workspace.files");
    const rollouts = files.filter((raw) => String(asRecord(raw, "file").rel).startsWith("rollout_summaries/"));
    expect(rollouts).toHaveLength(12);
    expect(files.length).toBeGreaterThanOrEqual(14);

    // Extraction replay: 12 sessions / 40 facts with evidence on supported facts.
    const extraction = readJsonl(join(qualityDir, "gold", "extraction-v1.jsonl"));
    expect(extraction.length).toBe(12);
    let facts = 0;
    for (const raw of extraction) {
      const session = asRecord(raw, "extraction session");
      const recorded = asRecord(session.recorded, "session.recorded");
      const rawMemory = String(recorded.rawMemory);
      for (const rawFact of asArray(session.facts, "session.facts")) {
        const fact = asRecord(rawFact, "fact");
        expect(rawMemory.includes(String(fact.text))).toBe(true);
        if (fact.verdict === "supported") expect(fact.evidence).toBeDefined();
        facts += 1;
      }
    }
    expect(facts).toBe(40);
  });
});

/** Isolated quality dir holding only a mutated copy of the committed v2
 *  manifest. The harness resolves suite paths against the repo root, so the
 *  copied manifest points at the committed fixture files and only the gold
 *  policy under test differs. */
function v2ManifestDir(prefix: string, patch: (gold: Record<string, unknown>) => void): string {
  const dir = temp.root(prefix);
  const manifest = asRecord(JSON.parse(readFileSync(join(qualityDirV2, "manifest.json"), "utf8")) as unknown, "manifest");
  for (const rawSuite of Object.values(asRecord(manifest.suites, "manifest.suites"))) {
    const suite = asRecord(rawSuite, "suite");
    for (const field of ["workspace", "gold", "baseline"] as const) {
      const value = suite[field];
      if (typeof value === "string") suite[field] = join(repoRoot, value);
    }
  }
  patch(asRecord(manifest.gold, "manifest.gold"));
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return dir;
}

/** Copy the committed v2 fixture into a temp dir with its suite paths rewritten
 *  to the copy, so a test can patch gold/manifest without touching the repo. */
function copyV2QualityDir(prefix: string): { dir: string; outDir: string } {
  const root = temp.root(prefix);
  const dir = join(root, "v2");
  cpSync(qualityDirV2, dir, { recursive: true });
  const manifestPath = join(dir, "manifest.json");
  const manifest = asRecord(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown, "manifest");
  const committedPrefix = "evals/quality/v2/";
  for (const rawSuite of Object.values(asRecord(manifest.suites, "manifest.suites"))) {
    const suite = asRecord(rawSuite, "suite");
    for (const field of ["workspace", "gold", "baseline"] as const) {
      const value = suite[field];
      if (typeof value === "string" && value.startsWith(committedPrefix)) {
        suite[field] = join(dir, value.slice(committedPrefix.length));
      }
    }
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { dir, outDir: join(root, "out") };
}

describe("gold line-status policy", () => {
  test("rejects an unknown lineStatusPolicy (exit 2)", () => {
    const dir = v2ManifestDir("memcurio-eval-line-policy-invalid-", (gold) => {
      gold.lineStatusPolicy = "mixed";
    });
    const result = runHarness(["--quality-dir", dir, "--suite", "retrieval-v2", "--out", join(dir, "out")]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("manifest.gold.lineStatusPolicy must be one of line-exclusive|per-query");
  });

  test("per-query without a non-empty lineStatusNote is refused (exit 2)", () => {
    const missing = v2ManifestDir("memcurio-eval-line-policy-missing-", (gold) => {
      gold.lineStatusPolicy = "per-query";
      // manifest.gold.note is an accepted alias for lineStatusNote; drop both so
      // this exercises the "no rationale at all" path.
      delete gold.note;
      delete gold.lineStatusNote;
    });
    const missingRun = runHarness(["--quality-dir", missing, "--suite", "retrieval-v2", "--out", join(missing, "out")]);
    expect(missingRun.status).toBe(2);
    expect(missingRun.stderr).toContain("lineStatusNote");
    const blank = v2ManifestDir("memcurio-eval-line-policy-blank-", (gold) => {
      gold.lineStatusPolicy = "per-query";
      gold.lineStatusNote = "   ";
      delete gold.note;
    });
    const blankRun = runHarness(["--quality-dir", blank, "--suite", "retrieval-v2", "--out", join(blank, "out")]);
    expect(blankRun.status).toBe(2);
    expect(blankRun.stderr).toContain("lineStatusNote");
  });

  test("per-query accepts the legacy manifest.gold.note alias (committed fixture key)", () => {
    // The committed v2 manifest documents the policy rationale as `gold.note`;
    // the harness must keep reading it instead of failing the escape hatch that
    // shipped with it.
    const dir = v2ManifestDir("memcurio-eval-line-policy-alias-", (gold) => {
      gold.lineStatusPolicy = "per-query";
      delete gold.lineStatusNote;
      gold.note = "fixture documents why one line carries both a current and a stale label";
    });
    const result = runHarness(["--quality-dir", dir, "--suite", "retrieval-v2", "--out", join(dir, "out")]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readReport(join(dir, "out")).status).toBe("pass");
  });

  test("per-query with a documented lineStatusNote runs (the escape hatch stays usable)", () => {
    const dir = v2ManifestDir("memcurio-eval-line-policy-ok-", (gold) => {
      gold.lineStatusPolicy = "per-query";
      gold.lineStatusNote = "fixture documents why one line carries both a current and a stale label";
      delete gold.note;
    });
    const result = runHarness(["--quality-dir", dir, "--suite", "retrieval-v2", "--out", join(dir, "out")]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readReport(join(dir, "out")).status).toBe("pass");
  });
});

describe("--backend A/B switch", () => {
  test("--update-baseline refuses the fts5 backend (exit 2)", () => {
    const dir = temp.root("memcurio-eval-backend-baseline-");
    const result = runHarness([
      "--suite",
      "legacy-retrieval-v1",
      "--backend",
      "fts5",
      "--update-baseline",
      "--baseline",
      join(dir, "baseline.json"),
      "--out",
      join(dir, "out"),
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--backend fts5");
    expect(existsSync(join(dir, "baseline.json"))).toBe(false);
  });

  test("--backend fts5 answers the committed suites through the index backend", () => {
    const outDir = join(temp.root("memcurio-eval-fts5-"), "report");
    const result = runHarness(["--suite", "retrieval-v1", "--backend", "fts5", "--no-gate", "--quiet", "--out", outDir]);
    expect(result.status).toBe(0);
    const retrieval = suiteOf(readReport(outDir), "retrieval-v1");
    expect(retrieval.extra.backend).toBe("fts5");
    expect(retrieval.metrics.recallAt5).toBe(1);
    // Zero fallbacks: the run really answered from the fts5 index, not from a
    // silent lexical fallback that would make the A/B meaningless.
    expect(retrieval.metrics.searchBackendFallbacks).toBe(0);
    expect(retrieval.metrics.searchIndexBuildMs).toBeGreaterThanOrEqual(0);
  });

  test("the legacy suite records the same fts5 backend evidence", () => {
    const outDir = join(temp.root("memcurio-eval-legacy-fts5-"), "report");
    const result = runHarness(["--suite", "legacy-retrieval-v1", "--backend", "fts5", "--no-gate", "--quiet", "--out", outDir]);
    expect(result.status).toBe(0);
    const legacy = suiteOf(readReport(outDir), "legacy-retrieval-v1");
    // The legacy fixture is read-only and its results stay green on fts5; what
    // must not stay silent is which backend answered and whether it fell back.
    expect(legacy.extra.backend).toBe("fts5");
    expect(legacy.metrics.searchBackendFallbacks).toBe(0);
    expect(legacy.metrics.searchIndexBuildMs).toBeGreaterThanOrEqual(0);
  });

  test("a forced fts5 fallback is counted (negative control for the A/B evidence)", () => {
    const { dir, outDir } = copyV2QualityDir("memcurio-eval-fts5-fallback-");
    const goldPath = join(dir, "gold", "retrieval-v2.jsonl");
    const rows = readJsonl(goldPath).map((row) => asRecord(row, "gold row"));
    const target = rows.find((row) => row.kind === "retrieval");
    if (target === undefined) throw new Error("v2 gold has no retrieval query");
    // A mixed-script term ("第2章") has no faithful FTS5 clause, so the index
    // backend must refuse and let lexical answer (audited search.backend_fallback).
    // Without this control, searchBackendFallbacks is only ever asserted to be 0.
    target.query = "第2章 部署";
    writeFileSync(goldPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
    const result = runHarness([
      "--quality-dir",
      dir,
      "--suite",
      "retrieval-v2",
      "--backend",
      "fts5",
      "--no-gate",
      "--allow-fixture-drift",
      "--quiet",
      "--out",
      outDir,
    ]);
    expect(result.status).toBe(0);
    const retrieval = suiteOf(readReport(outDir), "retrieval-v2");
    expect(retrieval.extra.backend).toBe("fts5");
    expect(retrieval.metrics.searchBackendFallbacks).toBe(1);
  });

  test("extraction-only with --backend fts5 warns instead of silently ignoring it", () => {
    const outDir = join(temp.root("memcurio-eval-extraction-fts5-"), "report");
    const result = runHarness(["--suite", "extraction-v1", "--backend", "fts5", "--no-gate", "--quiet", "--out", outDir]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("--backend fts5 has no effect");
    // The warning is the whole surface change: extraction report shape is unchanged.
    expect(suiteOf(readReport(outDir), "extraction-v1").extra.backend).toBeUndefined();
  });

  test("v2 default and explicit --backend lexical runs normalize to the same report", () => {
    const defaultOut = join(temp.root("memcurio-eval-v2-lex-default-"), "report");
    const defaultRun = runHarness(["--quality-dir", qualityDirV2, "--quiet", "--out", defaultOut]);
    const lexicalOut = join(temp.root("memcurio-eval-v2-lex-"), "report");
    const lexicalRun = runHarness(["--quality-dir", qualityDirV2, "--backend", "lexical", "--quiet", "--out", lexicalOut]);
    expect(defaultRun.status).toBe(0);
    expect(lexicalRun.status).toBe(0);
    const defaultReport = readReport(defaultOut);
    const lexicalReport = readReport(lexicalOut);
    expect(defaultReport.status).toBe("pass");
    expect(lexicalReport.status).toBe("pass");
    expect(normalizeWallClock(lexicalReport)).toEqual(normalizeWallClock(defaultReport));
    expect(commandOf(lexicalReport)).not.toBe(commandOf(defaultReport));
    // "lexical" is the default: neither run carries fts5-only evidence keys.
    for (const suite of [...defaultReport.suites, ...lexicalReport.suites]) {
      expect(suite.extra.backend).toBeUndefined();
      expect(suite.metrics.searchBackendFallbacks).toBeUndefined();
      expect(suite.metrics.searchIndexBuildMs).toBeUndefined();
    }
  });

  test("v2 fts5 --no-gate keeps recall parity, reports fail, and exits 0", () => {
    const outDir = join(temp.root("memcurio-eval-v2-fts5-"), "report");
    const result = runHarness(["--quality-dir", qualityDirV2, "--suite", "retrieval-v2", "--backend", "fts5", "--no-gate", "--quiet", "--out", outDir]);
    // --no-gate is a report-only contract: exit 0 while report.status records
    // the regression (the only one is the documented hitTokens delta).
    expect(result.status).toBe(0);
    const report = readReport(outDir);
    expect(report.status).toBe("fail");
    expect(report.failures.length).toBeGreaterThan(0);
    expect(report.failures.every((failure) => failure.includes("hitTokens"))).toBe(true);
    const retrieval = suiteOf(report, "retrieval-v2");
    expect(retrieval.extra.backend).toBe("fts5");
    expect(retrieval.metrics.searchBackendFallbacks).toBe(0);
    // A/B parity: the committed baseline is the lexical reference, and the fts5
    // run must match it on every quality metric (only the token-cost metrics move).
    const baseline = asRecord(JSON.parse(readFileSync(join(qualityDirV2, "fixtures", "baseline", "retrieval-v2.json"), "utf8")) as unknown, "v2 baseline");
    const baselineMetrics = asRecord(baseline.metrics, "v2 baseline.metrics");
    for (const metric of [
      "recallAt5",
      "mrrAt5",
      "ndcgAt5",
      "staleCurrentRecallAt5",
      "staleCleanRate",
      "pinnedRecallAt5",
      "abstentionRate",
      "injectionBlockRate",
      "redactionCheckRate",
      "leakageCount",
    ]) {
      expect(retrieval.metrics[metric]).toBe(baselineMetrics[metric] as number);
    }
  });
});
