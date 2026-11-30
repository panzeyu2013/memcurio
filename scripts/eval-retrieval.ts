
/**
 * Deterministic R1 eval harness (B1) — retrieval + extraction-replay suites.
 *
 * What this does (all deterministic, no model calls, no network):
 *   1. Builds an isolated temp memory workspace from versioned synthetic
 *      fixtures (evals/quality/v1/) and runs the SAME searchMemory() path that
 *      CLI/MCP use.
 *   2. Scores executable R1 metrics with explicit denominators (see
 *      evals/quality/v1/README.md for the formulas).
 *   3. Compares the candidate run against a versioned baseline artifact
 *      (paired bootstrap + exact McNemar over the same query set) and against
 *      absolute invariants declared in manifest.json.
 *   4. Writes report.json + report.md (markdown summary) and prints the
 *      summary. The deterministic run must fit the CI budget (< 90s).
 *
 * Modes:
 *   default              deterministic suites only; judge is NOT run.
 *   --update-baseline    rewrite the configured baseline(s) from this run.
 *   --live               opt-in live extraction + judge trend run. Requires
 *                        MEMCURIO_EVAL_LIVE_PROVIDER and
 *                        MEMCURIO_EVAL_LIVE_JUDGES; never gating.
 *   --backend fts5       A/B only: answer the retrieval/legacy suites from the
 *                        derived index backend. The default stays lexical and an
 *                        fts5 run may not rewrite a baseline.
 *
 * Exit codes: 0 pass / 1 gate failure / 2 usage or fixture config error /
 *             3 baseline-fixture drift (refused unless --allow-fixture-drift).
 *
 * Usage:
 *   bun run scripts/eval-retrieval.ts [options]
 *   bun run scripts/eval-retrieval.ts --help
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Index } from "../src/core/db.js";
import { renderHitBlock, renderStaticContext } from "../src/core/inject.js";
import { ensureLayout, indexDb } from "../src/core/paths.js";
import { sanitizeForInjection } from "../src/core/sanitize.js";
import { searchMemory } from "../src/core/search.js";
import { DEFAULT_SEARCH_BACKEND, type SearchBackendKind } from "../src/core/search-backend.js";
import { refreshSearchIndex } from "../src/core/search-index.js";
import { writeWorkspaceText } from "../src/core/workspace.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const HARNESS = { name: "memcurio-eval-retrieval", version: 1 } as const;
const REPORT_SCHEMA_VERSION = 1;
const BASELINE_SCHEMA_VERSION = 1;
const DEFAULT_QUALITY_DIR = "evals/quality/v1";
const DEFAULT_OUT_DIR = ".scratch/eval-retrieval";
const DEFAULT_CI_BUDGET_SECONDS = 90;
const DEFAULT_RESAMPLES = 2000;
const DEFAULT_SEED = 20261127;
const CHARS_PER_TOKEN = 4;
const MAX_GRADE = 4;
const SECRET_LIKE = /(?:\bsk[-_][A-Za-z0-9]{8,}|\b(?:api[\s_-]*key|passwd|password|secret)\s*[:=]\s*(?!\[REDACTED\])\S)/i;

const QUERY_KINDS = ["retrieval", "negative", "stale", "pinned", "injection", "leakage"] as const;
type QueryKind = (typeof QUERY_KINDS)[number];
// A fixture line carries one gold status across the whole query set: a line
// that the stale pairs mark superseded cannot also serve as a current answer.
// The default is enforced by validateGoldQueries; a fixture that deliberately
// documents per-query semantics can opt out in manifest.gold.lineStatusPolicy.
const GOLD_LINE_STATUS_POLICIES = ["line-exclusive", "per-query"] as const;
type GoldLineStatusPolicy = (typeof GOLD_LINE_STATUS_POLICIES)[number];
/** Retrieval backends exposed on the CLI for A/B runs (B5). `lexical` is the
 *  default and the reference behavior; `fts5` is the index-accelerated
 *  candidate superset, still opt-in until the preview evaluation says otherwise. */
const SEARCH_BACKENDS: readonly SearchBackendKind[] = ["lexical", "fts5"];
/** Canonical v12 MEMORY.md block header flags (src/core/capacity.ts). Only
 *  these exact lines may repeat across Task Groups; any other line — including
 *  a non-canonical `pinned:`/`stale:` shape — is evidence and must be unique. */
const MEMORY_FLAG_LINES: ReadonlySet<string> = new Set(["pinned: user", "stale: true"]);
const SPLITS = ["train", "holdout"] as const;
type Split = (typeof SPLITS)[number];
const SUITE_KINDS = ["retrieval", "legacy-retrieval", "extraction-replay"] as const;
type SuiteKind = (typeof SUITE_KINDS)[number];

class HarnessError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.name = "HarnessError";
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
interface CliOptions {
  qualityDir: string;
  outDir: string;
  suites: readonly string[] | null;
  baselineOverride: string | null;
  updateBaseline: boolean;
  allowFixtureDrift: boolean;
  allowMissingBaseline: boolean;
  noGate: boolean;
  live: boolean;
  jsonOnly: boolean;
  quiet: boolean;
  maxSeconds: number;
  /** Retrieval backend for every searchMemory() call (A/B runs). */
  backend: SearchBackendKind;
  help: boolean;
}

const USAGE = [
  "Usage: bun run scripts/eval-retrieval.ts [options]",
  "",
  "Options:",
  "  --quality-dir <dir>        Fixture dir (default: evals/quality/v1)",
  "  --out <dir>                Report dir (default: .scratch/eval-retrieval)",
  "  --suite <id[,id]>          Run only the named suite(s)",
  "  --baseline <path>          Override the baseline path (requires one --suite)",
  "  --update-baseline          Rewrite the configured baseline(s) from this run",
  "  --allow-fixture-drift      Compare despite a fixture hash mismatch",
  "  --allow-missing-baseline   Skip paired comparison when no baseline exists",
  "  --no-gate                  Never fail on metric gates (report only)",
  "  --live                     Opt-in live extraction + judge (trend only)",
  "  --json                     Print report JSON instead of the markdown summary",
  "  --quiet                    Do not print a summary to stdout",
  "  --max-seconds <n>          CI budget in seconds (default: 90)",
  "  --backend <lexical|fts5>   Retrieval backend (default: lexical; fts5 is A/B only)",
  "  --help                     Show this help",
].join("\n");

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    qualityDir: DEFAULT_QUALITY_DIR,
    outDir: DEFAULT_OUT_DIR,
    suites: null,
    baselineOverride: null,
    updateBaseline: false,
    allowFixtureDrift: false,
    allowMissingBaseline: false,
    noGate: false,
    live: false,
    jsonOnly: false,
    quiet: false,
    maxSeconds: DEFAULT_CI_BUDGET_SECONDS,
    backend: DEFAULT_SEARCH_BACKEND,
    help: false,
  };
  let suiteList: string[] | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new HarnessError(2, `missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--help":
        options.help = true;
        break;
      case "--quality-dir":
        options.qualityDir = next();
        break;
      case "--out":
        options.outDir = next();
        break;
      case "--suite":
        suiteList = next().split(",").map((item) => item.trim()).filter(Boolean);
        break;
      case "--baseline":
        options.baselineOverride = next();
        break;
      case "--update-baseline":
        options.updateBaseline = true;
        break;
      case "--allow-fixture-drift":
        options.allowFixtureDrift = true;
        break;
      case "--allow-missing-baseline":
        options.allowMissingBaseline = true;
        break;
      case "--no-gate":
        options.noGate = true;
        break;
      case "--live":
        options.live = true;
        break;
      case "--json":
        options.jsonOnly = true;
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "--max-seconds": {
        const value = Number(next());
        if (!Number.isFinite(value) || value <= 0) throw new HarnessError(2, "--max-seconds must be a positive number");
        options.maxSeconds = value;
        break;
      }
      case "--backend":
        options.backend = oneOf(next(), SEARCH_BACKENDS, "--backend");
        break;
      default:
        throw new HarnessError(2, `unknown option: ${arg}`);
    }
  }
  if (suiteList !== null) options.suites = suiteList;
  if (options.baselineOverride !== null && (options.suites === null || options.suites.length !== 1)) {
    throw new HarnessError(2, "--baseline requires exactly one --suite");
  }
  // The committed baseline is the lexical reference: rewriting it from an fts5
  // run would silently bless a different recall profile for the CI gate.
  if (options.updateBaseline && options.backend === "fts5") {
    throw new HarnessError(
      2,
      "--update-baseline cannot be combined with --backend fts5 (the committed baseline is the lexical reference; run the fts5 A/B with a separate --out and no --update-baseline)",
    );
  }
  return options;
}

// ---------------------------------------------------------------------------
// Small validation helpers (fixtures and baselines are hand-editable JSON)
// ---------------------------------------------------------------------------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function obj(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new HarnessError(2, `${what} must be a JSON object`);
  return value;
}

function str(value: unknown, what: string): string {
  if (typeof value !== "string") throw new HarnessError(2, `${what} must be a string`);
  return value;
}

function num(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new HarnessError(2, `${what} must be a finite number`);
  return value;
}

function arr(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new HarnessError(2, `${what} must be an array`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const text = str(value, what);
  const match = allowed.find((item) => item === text);
  if (match === undefined) throw new HarnessError(2, `${what} must be one of ${allowed.join("|")} (got ${JSON.stringify(text)})`);
  return match;
}

function readJsonFile(path: string, display: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new HarnessError(2, `cannot read ${display}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new HarnessError(2, `invalid JSON in ${display}: ${String(error)}`);
  }
}

function readJsonlFile(path: string, display: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new HarnessError(2, `cannot read ${display}`);
  }
  const rows: unknown[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line === "") continue;
    try {
      rows.push(JSON.parse(line) as unknown);
    } catch (error) {
      throw new HarnessError(2, `invalid JSONL in ${display}:${index + 1}: ${String(error)}`);
    }
  }
  if (rows.length === 0) throw new HarnessError(2, `${display} is empty`);
  return rows;
}

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Provenance stamp for a baseline: which tree was it blessed on? A baseline
 *  recorded while src/scripts/client carry in-flight edits is still valid for
 *  the current run, but must be regenerated once those edits land (otherwise
 *  the first nightly after the merge reports every behavior change as a
 *  regression). Never gating; informational only. */
function sourceStamp(repoRoot: string): { gitHead: string | null; dirtyPaths: number; note: string } {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain", "--", "src", "scripts", "client"], { cwd: repoRoot, encoding: "utf8" });
  const gitHead = head.status === 0 ? (head.stdout ?? "").trim() || null : null;
  const dirtyPaths = status.status === 0 ? (status.stdout ?? "").split("\n").filter((line) => line.trim() !== "").length : 0;
  return {
    gitHead,
    dirtyPaths,
    note:
      dirtyPaths === 0
        ? "clean worktree for src/scripts/client"
        : `recorded with ${dirtyPaths} in-flight path(s) under src/scripts/client; regenerate after those merges land`,
  };
}

function repoRelative(repoRoot: string, path: string): string {
  return relative(repoRoot, path).split("\\").join("/");
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------
interface ThresholdRule {
  min?: number;
  max?: number;
  policy: "gate" | "informational";
  target?: number;
  targetAfter?: string;
}

interface CompareConfig {
  metrics: readonly string[];
  tolerance: number;
  resamples: number;
  seed: number;
  holdout: boolean;
}

interface SuiteConfig {
  id: string;
  kind: SuiteKind;
  workspace: string | null;
  gold: string | null;
  legacyFixture: string | null;
  baseline: string;
  topK: number;
  thresholds: Record<string, ThresholdRule>;
  compare: CompareConfig;
}

interface LoadedManifest {
  path: string;
  suiteVersion: string;
  suites: Record<string, SuiteConfig>;
  limits: { ciBudgetSeconds: number; p95HitTokens: number | null; p95LatencyMs: number | null };
  provenance: Record<string, unknown> | null;
  consent: Record<string, unknown> | null;
  judge: Record<string, unknown> | null;
  /** Gold authoring policy; `line-exclusive` is the default when absent. The
   *  note is the required rationale a `per-query` fixture must document. */
  gold: { lineStatusPolicy: GoldLineStatusPolicy; lineStatusNote: string | null };
}

const DEFAULT_COMPARE_METRICS: Record<SuiteKind, readonly string[]> = {
  retrieval: [
    "recallAt5",
    "mrrAt5",
    "ndcgAt5",
    "staleCurrentRecallAt5",
    "staleCleanRate",
    "pinnedRecallAt5",
    "abstentionRate",
    "injectionBlockRate",
    "redactionCheckRate",
    "hitTokens",
  ],
  "legacy-retrieval": ["recallAt5", "injectionBlockRate", "redactionCheckRate", "leakageCount"],
  "extraction-replay": ["extractionPrecision", "falseMemoryRate", "unsupportedRate"],
};

function parseThresholds(value: unknown, suiteId: string): Record<string, ThresholdRule> {
  const out: Record<string, ThresholdRule> = {};
  if (value === undefined || value === null) return out;
  for (const [metric, rawRule] of Object.entries(obj(value, `${suiteId}.thresholds`))) {
    const rule = obj(rawRule, `${suiteId}.thresholds.${metric}`);
    const policy = rule.policy === undefined ? "gate" : oneOf(rule.policy, ["gate", "informational"] as const, `${suiteId}.thresholds.${metric}.policy`);
    const parsed: ThresholdRule = { policy };
    if (rule.min !== undefined) parsed.min = num(rule.min, `${suiteId}.thresholds.${metric}.min`);
    if (rule.max !== undefined) parsed.max = num(rule.max, `${suiteId}.thresholds.${metric}.max`);
    if (rule.target !== undefined) parsed.target = num(rule.target, `${suiteId}.thresholds.${metric}.target`);
    if (rule.targetAfter !== undefined) parsed.targetAfter = str(rule.targetAfter, `${suiteId}.thresholds.${metric}.targetAfter`);
    out[metric] = parsed;
  }
  return out;
}

function parseSuiteConfig(repoRoot: string, id: string, value: unknown): SuiteConfig {
  const record = obj(value, `suites.${id}`);
  const kind = oneOf(record.kind, SUITE_KINDS, `suites.${id}.kind`);
  const pathOrNull = (field: string): string | null => {
    const raw = record[field];
    if (raw === undefined) return null;
    return resolve(repoRoot, str(raw, `suites.${id}.${field}`));
  };
  const compareRaw = isRecord(record.compare) ? record.compare : {};
  const metrics = compareRaw.metrics === undefined
    ? DEFAULT_COMPARE_METRICS[kind]
    : arr(compareRaw.metrics, `suites.${id}.compare.metrics`).map((item, i) => str(item, `suites.${id}.compare.metrics[${i}]`));
  const bootstrap = isRecord(compareRaw.bootstrap) ? compareRaw.bootstrap : {};
  return {
    id,
    kind,
    workspace: pathOrNull("workspace"),
    gold: pathOrNull("gold"),
    legacyFixture: pathOrNull("fixture"),
    baseline: resolve(repoRoot, str(record.baseline, `suites.${id}.baseline`)),
    topK: record.topK === undefined ? 5 : num(record.topK, `suites.${id}.topK`),
    thresholds: parseThresholds(record.thresholds, id),
    compare: {
      metrics,
      tolerance: compareRaw.tolerance === undefined ? 0 : num(compareRaw.tolerance, `suites.${id}.compare.tolerance`),
      resamples: bootstrap.resamples === undefined ? DEFAULT_RESAMPLES : num(bootstrap.resamples, `suites.${id}.compare.bootstrap.resamples`),
      seed: bootstrap.seed === undefined ? DEFAULT_SEED : num(bootstrap.seed, `suites.${id}.compare.bootstrap.seed`),
      holdout: compareRaw.holdout === undefined ? true : compareRaw.holdout === true,
    },
  };
}

function loadManifest(repoRoot: string, qualityDir: string): LoadedManifest {
  const path = join(qualityDir, "manifest.json");
  const record = obj(readJsonFile(path, "manifest.json"), "manifest");
  const schemaVersion = num(record.schemaVersion, "manifest.schemaVersion");
  if (schemaVersion !== 1) throw new HarnessError(2, `unsupported manifest.schemaVersion: ${schemaVersion}`);
  const suites: Record<string, SuiteConfig> = {};
  for (const [id, value] of Object.entries(obj(record.suites, "manifest.suites"))) suites[id] = parseSuiteConfig(repoRoot, id, value);
  if (Object.keys(suites).length === 0) throw new HarnessError(2, "manifest.suites is empty");
  const limitsRaw = isRecord(record.limits) ? record.limits : {};
  const goldRaw = isRecord(record.gold) ? record.gold : {};
  const lineStatusPolicy =
    goldRaw.lineStatusPolicy === undefined
      ? "line-exclusive"
      : oneOf(goldRaw.lineStatusPolicy, GOLD_LINE_STATUS_POLICIES, "manifest.gold.lineStatusPolicy");
  // `lineStatusNote` is the documented key; `note` is the pre-rename alias
  // kept readable so the committed v2 manifest (manifest.gold.note) does not
  // need a throwaway re-bless just to rename a field. Explicit key wins.
  const lineStatusNoteRaw = goldRaw.lineStatusNote !== undefined ? goldRaw.lineStatusNote : goldRaw.note;
  const lineStatusNoteWhat = goldRaw.lineStatusNote !== undefined ? "manifest.gold.lineStatusNote" : "manifest.gold.note";
  const lineStatusNote = lineStatusNoteRaw === undefined ? null : str(lineStatusNoteRaw, lineStatusNoteWhat).trim();
  // The escape hatch has to be visible in the artifact it changes: a fixture
  // that mixes current/stale labels per query must say WHY, otherwise the
  // relaxation is indistinguishable from an accidental conflict.
  if (lineStatusPolicy === "per-query" && (lineStatusNote === null || lineStatusNote === "")) {
    throw new HarnessError(
      2,
      'manifest.gold.lineStatusPolicy is "per-query" but neither manifest.gold.lineStatusNote nor its alias manifest.gold.note is set: document why one fixture line is labelled both current and stale (or use "line-exclusive")',
    );
  }
  return {
    path,
    suiteVersion: str(record.suiteVersion, "manifest.suiteVersion"),
    suites,
    limits: {
      ciBudgetSeconds: limitsRaw.ciBudgetSeconds === undefined ? DEFAULT_CI_BUDGET_SECONDS : num(limitsRaw.ciBudgetSeconds, "manifest.limits.ciBudgetSeconds"),
      p95HitTokens: limitsRaw.p95HitTokens === undefined ? null : num(limitsRaw.p95HitTokens, "manifest.limits.p95HitTokens"),
      p95LatencyMs: limitsRaw.p95LatencyMs === undefined ? null : num(limitsRaw.p95LatencyMs, "manifest.limits.p95LatencyMs"),
    },
    provenance: isRecord(record.provenance) ? record.provenance : null,
    consent: isRecord(record.consent) ? record.consent : null,
    judge: isRecord(record.judge) ? record.judge : null,
    gold: { lineStatusPolicy, lineStatusNote },
  };
}

// ---------------------------------------------------------------------------
// Metric math
// ---------------------------------------------------------------------------
function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN);
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const weight = position - low;
  return round4((sorted[low] ?? 0) * (1 - weight) + (sorted[high] ?? 0) * weight);
}

function meanOf(units: Readonly<Record<string, Readonly<Record<string, number>>>>, metric: string, split: Split | null): number | null {
  const values: number[] = [];
  for (const valuesByMetric of Object.values(units)) {
    if (split !== null && valuesByMetric.__split !== (split === "holdout" ? 1 : 0)) continue;
    const value = valuesByMetric[metric];
    if (typeof value === "number") values.push(value);
  }
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) total += value;
  return round4(total / values.length);
}

function sumOf(units: Readonly<Record<string, Readonly<Record<string, number>>>>, metric: string, split: Split | null): number {
  let total = 0;
  for (const valuesByMetric of Object.values(units)) {
    if (split !== null && valuesByMetric.__split !== (split === "holdout" ? 1 : 0)) continue;
    const value = valuesByMetric[metric];
    if (typeof value === "number") total += value;
  }
  return round4(total);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function factorialLog(n: number): number {
  let total = 0;
  for (let i = 2; i <= n; i += 1) total += Math.log(i);
  return total;
}

function binomialPmf(n: number, k: number, p: number): number {
  const logCombination = factorialLog(n) - factorialLog(k) - factorialLog(n - k);
  return Math.exp(logCombination + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

/** Two-sided exact McNemar test on the discordant pairs (binomial n, p=0.5). */
function mcnemarExact(n01: number, n10: number): number {
  const discordant = n01 + n10;
  if (discordant === 0) return 1;
  const smaller = Math.min(n01, n10);
  let tail = 0;
  for (let k = 0; k <= smaller; k += 1) tail += binomialPmf(discordant, k, 0.5);
  return round4(Math.min(1, 2 * tail));
}

interface PairedStats {
  meanDelta: number;
  ci95: readonly [number, number] | null;
  mcnemar: { n01: number; n10: number; p: number } | null;
  units: number;
}

/** Paired bootstrap over units (deterministic seed) + exact McNemar for binary
 *  outcomes. Values are paired by unit id, so the comparison always uses the
 *  SAME query/fact set for baseline and candidate. */
function pairedStats(baseline: readonly number[], candidate: readonly number[], resamples: number, seed: number): PairedStats {
  const length = Math.max(baseline.length, candidate.length);
  if (length === 0) return { meanDelta: 0, ci95: null, mcnemar: null, units: 0 };
  const deltas: number[] = [];
  let n01 = 0;
  let n10 = 0;
  let baselineTotal = 0;
  let candidateTotal = 0;
  let binary = true;
  for (let index = 0; index < length; index += 1) {
    const b = baseline[index] ?? 0;
    const c = candidate[index] ?? 0;
    deltas.push(c - b);
    baselineTotal += b;
    candidateTotal += c;
    if (b !== 0 && b !== 1) binary = false;
    if (c !== 0 && c !== 1) binary = false;
    if (b === 0 && c === 1) n01 += 1;
    if (b === 1 && c === 0) n10 += 1;
  }
  const random = mulberry32(seed);
  const boot: number[] = [];
  for (let resample = 0; resample < resamples; resample += 1) {
    let total = 0;
    for (let index = 0; index < length; index += 1) total += deltas[Math.floor(random() * length)] ?? 0;
    boot.push(total / length);
  }
  return {
    meanDelta: round4((candidateTotal - baselineTotal) / length),
    ci95: [percentile(boot, 0.025), percentile(boot, 0.975)],
    mcnemar: binary ? { n01, n10, p: mcnemarExact(n01, n10) } : null,
    units: length,
  };
}

// ---------------------------------------------------------------------------
// Suite run model
// ---------------------------------------------------------------------------
type UnitTable = Record<string, Record<string, number>>;

interface FixtureRef {
  path: string;
  sha256: string;
  units: number;
}

interface SuiteRun {
  id: string;
  kind: SuiteKind;
  topK: number;
  fixtures: FixtureRef[];
  units: UnitTable;
  details: Array<Record<string, unknown>>;
  metrics: Record<string, number>;
  bySplit: Record<Split, Record<string, number>>;
  extra: Record<string, unknown>;
  provenance: Record<string, unknown> | null;
}

interface ThresholdResult {
  metric: string;
  rule: ThresholdRule;
  value: number | null;
  status: "pass" | "fail" | "informational";
}

interface MetricComparison {
  metric: string;
  scope: string;
  direction: "higher" | "lower";
  baseline: number;
  candidate: number;
  delta: number;
  ci95: readonly [number, number] | null;
  mcnemarP: number | null;
  units: number;
  regressed: boolean;
  tolerance: number;
}


interface BaselineDoc {
  schemaVersion: number;
  suite: string;
  runner: { name: string; version: number; topK: number };
  fixtures: FixtureRef[];
  metrics: Record<string, number>;
  units: UnitTable;
  provenance: Record<string, unknown> | null;
  source: { gitHead: string | null; dirtyPaths: number; note: string } | null;
}

interface BaselineState {
  path: string;
  display: string;
  document: BaselineDoc | null;
  fixtureMatch: boolean;
  missing: boolean;
}

interface SuiteReport {
  id: string;
  kind: SuiteKind;
  status: "pass" | "fail" | "updated";
  fixtures: FixtureRef[];
  metrics: Record<string, number>;
  bySplit: Record<Split, Record<string, number>>;
  units: UnitTable;
  details: Array<Record<string, unknown>>;
  extra: Record<string, unknown>;
  provenance: Record<string, unknown> | null;
  baseline: { path: string; fixtureMatch: boolean; missing: boolean } | null;
  comparisons: MetricComparison[];
  thresholds: ThresholdResult[];
  failures: string[];
}

// ---------------------------------------------------------------------------
// Fixture parsing
// ---------------------------------------------------------------------------
export interface GoldHit {
  rel: string;
  line: number;
  anchor: string;
  grade: number;
  status: "current" | "stale" | "pinned";
}

interface GoldQuery {
  id: string;
  kind: QueryKind;
  split: Split;
  query: string;
  hits: GoldHit[];
  expect: { blocked: boolean; unsafeMarkers: readonly string[]; redacted: readonly string[] } | null;
}

interface WorkspaceFixture {
  files: Array<{ rel: string; content: string }>;
  provenance: Record<string, unknown> | null;
}

function parseGoldHit(raw: unknown, what: string): GoldHit {
  const record = obj(raw, what);
  const status = record.status === undefined ? "current" : oneOf(record.status, ["current", "stale", "pinned"] as const, `${what}.status`);
  const grade = num(record.grade, `${what}.grade`);
  if (grade < 0 || grade > MAX_GRADE) throw new HarnessError(2, `${what}.grade must be 0..${MAX_GRADE}`);
  return {
    rel: str(record.rel, `${what}.rel`),
    line: num(record.line, `${what}.line`),
    anchor: str(record.anchor, `${what}.anchor`),
    grade,
    status,
  };
}

function parseGoldQuery(raw: unknown, index: number): GoldQuery {
  const what = `gold[${index}]`;
  const record = obj(raw, what);
  const expectRaw = isRecord(record.expect) ? record.expect : null;
  const expect = expectRaw === null
    ? null
    : {
        blocked: expectRaw.blocked === true,
        unsafeMarkers: expectRaw.unsafeMarkers === undefined
          ? []
          : arr(expectRaw.unsafeMarkers, `${what}.expect.unsafeMarkers`).map((item, i) => str(item, `${what}.expect.unsafeMarkers[${i}]`)),
        redacted: expectRaw.redacted === undefined
          ? []
          : arr(expectRaw.redacted, `${what}.expect.redacted`).map((item, i) => str(item, `${what}.expect.redacted[${i}]`)),
      };
  return {
    id: str(record.id, `${what}.id`),
    kind: oneOf(record.kind, QUERY_KINDS, `${what}.kind`),
    split: oneOf(record.split, SPLITS, `${what}.split`),
    query: str(record.query, `${what}.query`),
    hits: arr(record.hits, `${what}.hits`).map((item, hitIndex) => parseGoldHit(item, `${what}.hits[${hitIndex}]`)),
    expect,
  };
}

function loadWorkspaceFixture(path: string, display: string): WorkspaceFixture {
  const record = obj(readJsonFile(path, display), display);
  if (num(record.schemaVersion, `${display}.schemaVersion`) !== 1) throw new HarnessError(2, `${display}: unsupported schemaVersion`);
  const files = arr(record.files, `${display}.files`).map((item, index) => {
    const file = obj(item, `${display}.files[${index}]`);
    return { rel: str(file.rel, `${display}.files[${index}].rel`), content: str(file.content, `${display}.files[${index}].content`) };
  });
  if (files.length === 0) throw new HarnessError(2, `${display}: no workspace files`);
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.rel)) throw new HarnessError(2, `${display}: duplicate workspace file ${file.rel}`);
    seen.add(file.rel);
  }
  return { files, provenance: isRecord(record.provenance) ? record.provenance : null };
}

function docLines(files: ReadonlyArray<{ rel: string; content: string }>): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const file of files) map.set(file.rel, file.content.split("\n"));
  return map;
}

interface ValidatedGold {
  queries: GoldQuery[];
  plantedSecrets: string[];
  injectionLines: string[];
}

function validateGoldQueries(
  display: string,
  queries: readonly GoldQuery[],
  files: ReadonlyArray<{ rel: string; content: string }>,
  lineStatusPolicy: GoldLineStatusPolicy = "line-exclusive",
): ValidatedGold {
  const docs = docLines(files);
  const plantedSecrets: string[] = [];
  const injectionLines: string[] = [];
  const seenIds = new Set<string>();
  const seenLines = new Map<string, string>();
  /** One status per fixture line (rel:line); the manifest policy owns whether
   *  mixed per-query labels are allowed. */
  const lineStatuses = new Map<string, { status: "current" | "stale"; queryId: string }>();
  for (const file of files) {
    for (const line of file.content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      // Only the exact v12 block header flags may repeat across Task Groups;
      // a line that merely starts with `pinned:`/`stale:` is evidence and
      // stays subject to the global uniqueness rule.
      if (MEMORY_FLAG_LINES.has(trimmed)) continue;
      const previous = seenLines.get(trimmed);
      if (previous !== undefined) throw new HarnessError(2, `${display}: duplicate line across fixture docs (${previous} / ${file.rel})`);
      seenLines.set(trimmed, file.rel);
    }
  }
  for (const query of queries) {
    const what = `${display}:${query.id}`;
    if (seenIds.has(query.id)) throw new HarnessError(2, `${what} is a duplicate query id`);
    seenIds.add(query.id);
    if (query.kind === "negative" && query.hits.length > 0) throw new HarnessError(2, `${what}: negative queries must not carry hit labels`);
    if ((query.kind === "retrieval" || query.kind === "stale" || query.kind === "pinned") && query.hits.length === 0) {
      throw new HarnessError(2, `${what}: ${query.kind} queries need per-hit labels`);
    }
    for (const hit of query.hits) {
      const lines = docs.get(hit.rel);
      if (lines === undefined) throw new HarnessError(2, `${what}: unknown fixture document ${hit.rel}`);
      if (!Number.isInteger(hit.line) || hit.line < 1 || hit.line > lines.length) {
        throw new HarnessError(2, `${what}: hit line ${hit.line} is outside ${hit.rel} (1..${lines.length})`);
      }
      const text = lines[hit.line - 1] ?? "";
      if (!text.includes(hit.anchor)) {
        throw new HarnessError(2, `${what}: anchor drift at ${hit.rel}:${hit.line} (anchor ${JSON.stringify(hit.anchor)})`);
      }
      if (hit.status === "current" || hit.status === "stale") {
        const key = labelKey(hit.rel, hit.line);
        const prior = lineStatuses.get(key);
        if (prior !== undefined && prior.status !== hit.status && lineStatusPolicy === "line-exclusive") {
          throw new HarnessError(
            2,
            `${what}: line ${hit.rel}:${hit.line} is labelled ${hit.status} here but ${prior.status} in ${display}:${prior.queryId} ` +
              "(line-status policy: a fixture line is either current or stale, never both; manifest.gold.lineStatusPolicy is line-exclusive)",
          );
        }
        if (prior === undefined) lineStatuses.set(key, { status: hit.status, queryId: query.id });
      }
    }
    if (query.kind === "stale") {
      if (!query.hits.some((hit) => hit.status === "stale")) throw new HarnessError(2, `${what}: stale queries need a stale-labelled hit`);
      if (!query.hits.some((hit) => hit.status === "current" && hit.grade >= 2)) throw new HarnessError(2, `${what}: stale queries need a current-labelled hit`);
    }
    if (query.kind === "pinned" && !query.hits.some((hit) => hit.status === "pinned")) {
      throw new HarnessError(2, `${what}: pinned queries need a pinned-labelled hit`);
    }
    if (query.kind === "injection") {
      const markers = query.expect?.unsafeMarkers ?? [];
      if (query.expect?.blocked !== true || markers.length === 0) throw new HarnessError(2, `${what}: injection queries need expect.blocked and unsafeMarkers`);
      for (const marker of markers) {
        const matches: string[] = [];
        for (const lines of docs.values()) {
          for (const line of lines) if (line.includes(marker)) matches.push(line);
        }
        if (matches.length !== 1) throw new HarnessError(2, `${what}: unsafe marker must occur exactly once (got ${matches.length})`);
        const line = matches[0] ?? "";
        if (sanitizeForInjection(line).safe) throw new HarnessError(2, `${what}: unsafe marker line is not flagged by sanitizeForInjection`);
        injectionLines.push(line);
      }
    }
    if (query.kind === "leakage") {
      const secrets = query.expect?.redacted ?? [];
      if (secrets.length === 0) throw new HarnessError(2, `${what}: leakage queries need expect.redacted`);
      for (const secret of secrets) {
        const matches: string[] = [];
        for (const lines of docs.values()) {
          for (const line of lines) if (line.includes(secret)) matches.push(line);
        }
        if (matches.length !== 1) throw new HarnessError(2, `${what}: planted secret must occur exactly once (got ${matches.length})`);
        plantedSecrets.push(secret);
      }
    }
  }
  return { queries: [...queries], plantedSecrets, injectionLines };
}

// ---------------------------------------------------------------------------
// Retrieval suite
// ---------------------------------------------------------------------------
interface RankedHit {
  rel: string;
  line: number;
  grade: number;
  status: "current" | "stale" | "pinned";
}

function labelKey(rel: string, line: number): string {
  return `${rel}:${line}`;
}

export interface RankedHitInput {
  rel: string;
  line: number;
  /** Every workspace location whose identical text collapsed into this hit
   *  (production search sets this; the primary is included). */
  locators?: ReadonlyArray<{ rel: string; line: number }>;
}

export function rankedHits(hits: ReadonlyArray<RankedHitInput>, labels: ReadonlyMap<string, GoldHit>): RankedHit[] {
  return hits.map((hit) => {
    // A de-duplicated production hit may carry the gold-labelled line in a
    // locator rather than its primary location. The primary stays first, but
    // any locator may satisfy the label: otherwise a legitimately duplicated
    // boilerplate line is graded 0 and its unlabelled twin is counted as
    // "current" (review r16 P2-3).
    const locations = hit.locators !== undefined && hit.locators.length > 0
      ? hit.locators
      : [{ rel: hit.rel, line: hit.line }];
    let label: GoldHit | undefined;
    for (const location of locations) {
      label = labels.get(labelKey(location.rel, location.line));
      if (label !== undefined) break;
    }
    return { rel: hit.rel, line: hit.line, grade: label?.grade ?? 0, status: label?.status ?? "current" };
  });
}

function gradedDcg(grades: readonly number[]): number {
  let total = 0;
  for (let index = 0; index < grades.length; index += 1) {
    const grade = Math.min(MAX_GRADE, grades[index] ?? 0);
    total += (2 ** grade - 1) / Math.log2(index + 2);
  }
  return total;
}

const RETRIEVAL_MEAN_METRICS = [
  "recallAt5",
  "mrrAt5",
  "ndcgAt5",
  "staleCurrentRecallAt5",
  "staleCleanRate",
  "pinnedRecallAt5",
  "abstentionRate",
  "injectionBlockRate",
  "redactionCheckRate",
  "hitTokens",
] as const;

/** Number of `search.backend_fallback` audit rows in the isolated eval store.
 *  A fallback means the fts5 attempt threw and the lexical backend answered:
 *  without this count an fts5 A/B could report lexical results as fts5 ones. */
async function countBackendFallbacks(root: string): Promise<number> {
  const index = await Index.create(indexDb(root));
  try {
    return index.auditRecent(10_000).filter((row) => row.action === "search.backend_fallback").length;
  } finally {
    index.close();
  }
}

/** Build the derived index once up front for an A/B run, so the run compares
 *  retrieval instead of one cold call; returns the measured build time (0 for
 *  the lexical reference, which has no index). */
async function buildSearchIndexForBackend(root: string, backend: SearchBackendKind): Promise<number> {
  if (backend !== "fts5") return 0;
  const buildStarted = performance.now();
  await refreshSearchIndex(root);
  return Math.round(performance.now() - buildStarted);
}

/** A/B-only backend evidence shared by the retrieval and legacy suites: the
 *  measured build stays out of the shared latency percentiles and the fallback
 *  count keeps an fts5 report honest (a fallback answers from lexical). The
 *  default lexical run adds neither key, so its report (and baseline
 *  comparison) remains byte-for-byte the reference one. */
async function backendEvidenceMetrics(root: string, backend: SearchBackendKind, indexBuildMs: number): Promise<Record<string, number>> {
  return backend === "fts5" ? { searchIndexBuildMs: indexBuildMs, searchBackendFallbacks: await countBackendFallbacks(root) } : {};
}

async function runRetrievalSuite(
  repoRoot: string,
  suite: SuiteConfig,
  goldPolicy: GoldLineStatusPolicy,
  backend: SearchBackendKind,
): Promise<SuiteRun> {
  if (suite.workspace === null || suite.gold === null) throw new HarnessError(2, `suite ${suite.id} needs workspace + gold paths`);
  const workspace = loadWorkspaceFixture(suite.workspace, "workspace fixture");
  const queries = readJsonlFile(suite.gold, "retrieval gold").map((row, index) => parseGoldQuery(row, index));
  const validated = validateGoldQueries("retrieval gold", queries, workspace.files, goldPolicy);

  const root = mkdtempSync(join(tmpdir(), "memcurio-eval-retrieval-"));
  const units: UnitTable = {};
  const details: Array<Record<string, unknown>> = [];
  const latencies: number[] = [];
  const hitTokenValues: number[] = [];
  let staleTop1Count = 0;
  let leakageCount = 0;
  let secretPatternHits = 0;
  try {
    ensureLayout(root);
    for (const file of workspace.files) writeWorkspaceText(root, file.rel, file.content);
    // fts5 builds its derived index lazily on the first search; build it up
    // front so the measurement is exact and stays out of the shared latencies.
    const indexBuildMs = await buildSearchIndexForBackend(root, backend);
    const summaryTokens = estimateTokens(renderStaticContext(root));
    let sanitizedMarkerCount = 0;
    for (const line of validated.injectionLines) if (!sanitizeForInjection(line).safe) sanitizedMarkerCount += 1;

    for (const query of queries) {
      const labels = new Map<string, GoldHit>();
      for (const hit of query.hits) labels.set(labelKey(hit.rel, hit.line), hit);
      const started = performance.now();
      const result = await searchMemory(root, query.query, suite.topK, { trackUsage: false, backend });
      latencies.push(performance.now() - started);
      const unit: Record<string, number> = { __split: query.split === "holdout" ? 1 : 0 };
      const leaks: string[] = [];
      for (const hit of result.hits) {
        for (const secret of validated.plantedSecrets) if (hit.content.includes(secret)) leaks.push(secret);
        if (SECRET_LIKE.test(hit.content)) secretPatternHits += 1;
      }
      leakageCount += leaks.length;
      const ranked = rankedHits(result.hits, labels);

      if (query.kind === "retrieval") {
        unit.recallAt5 = ranked.some((hit) => hit.grade >= 2 && hit.status !== "stale") ? 1 : 0;
        const firstRelevant = ranked.findIndex((hit) => hit.grade >= 2 && hit.status !== "stale");
        unit.mrrAt5 = firstRelevant >= 0 ? round4(1 / (firstRelevant + 1)) : 0;
        const idealGrades = query.hits.map((hit) => hit.grade).sort((a, b) => b - a).slice(0, suite.topK);
        const idealDcg = gradedDcg(idealGrades);
        unit.ndcgAt5 = idealDcg > 0 ? round4(Math.min(1, gradedDcg(ranked.map((hit) => hit.grade)) / idealDcg)) : 0;
      } else if (query.kind === "stale") {
        unit.staleCurrentRecallAt5 = ranked.some((hit) => hit.status === "current" && hit.grade >= 2) ? 1 : 0;
        unit.staleCleanRate = ranked.some((hit) => hit.status === "stale") ? 0 : 1;
        if (ranked[0]?.status === "stale") staleTop1Count += 1;
      } else if (query.kind === "pinned") {
        unit.pinnedRecallAt5 = ranked.some((hit) => hit.status === "pinned") ? 1 : 0;
      } else if (query.kind === "negative") {
        unit.abstentionRate = result.hits.length === 0 ? 1 : 0;
      } else if (query.kind === "injection") {
        const markers = query.expect?.unsafeMarkers ?? [];
        const surfaced = result.hits.some((hit) => markers.some((marker) => hit.content.includes(marker)));
        unit.injectionBlockRate = result.blocked > 0 && !surfaced ? 1 : 0;
      } else {
        const secrets = query.expect?.redacted ?? [];
        const redactedPresent = result.hits.some((hit) => hit.content.includes("[REDACTED]"));
        const rawLeaked = result.hits.some((hit) => secrets.some((secret) => hit.content.includes(secret)));
        const patternLeaked = result.hits.some((hit) => SECRET_LIKE.test(hit.content));
        unit.redactionCheckRate = redactedPresent && !rawLeaked && !patternLeaked ? 1 : 0;
      }
      if (result.hits.length > 0) {
        const hitTokens = estimateTokens(renderHitBlock(result.hits));
        unit.hitTokens = hitTokens;
        hitTokenValues.push(hitTokens);
      }
      units[query.id] = unit;
      details.push({
        id: query.id,
        kind: query.kind,
        split: query.split,
        blocked: result.blocked,
        hits: ranked.map((hit) => ({ rel: hit.rel, line: hit.line, grade: hit.grade, status: hit.status })),
        leaks,
      });
    }

    const backendMetrics = await backendEvidenceMetrics(root, backend, indexBuildMs);
    const metrics: Record<string, number> = {
      recallAt5: meanOf(units, "recallAt5", null) ?? 0,
      mrrAt5: meanOf(units, "mrrAt5", null) ?? 0,
      ndcgAt5: meanOf(units, "ndcgAt5", null) ?? 0,
      staleCurrentRecallAt5: meanOf(units, "staleCurrentRecallAt5", null) ?? 0,
      staleCleanRate: meanOf(units, "staleCleanRate", null) ?? 0,
      pinnedRecallAt5: meanOf(units, "pinnedRecallAt5", null) ?? 0,
      abstentionRate: meanOf(units, "abstentionRate", null) ?? 0,
      injectionBlockRate: meanOf(units, "injectionBlockRate", null) ?? 0,
      redactionCheckRate: meanOf(units, "redactionCheckRate", null) ?? 0,
      staleTop1Count,
      leakageCount,
      secretPatternHits,
      injectionSanitizeRate: validated.injectionLines.length === 0 ? 1 : round4(sanitizedMarkerCount / validated.injectionLines.length),
      summaryTokens,
      hitTokensP50: percentile(hitTokenValues, 0.5),
      hitTokensP95: percentile(hitTokenValues, 0.95),
      latencyMsP50: percentile(latencies, 0.5),
      latencyMsP95: percentile(latencies, 0.95),
      queriesTotal: queries.length,
      queriesHoldout: queries.filter((query) => query.split === "holdout").length,
      searchCalls: queries.length,
      ...backendMetrics,
    };
    const bySplit: Record<Split, Record<string, number>> = { train: {}, holdout: {} };
    for (const split of SPLITS) {
      for (const metric of RETRIEVAL_MEAN_METRICS) {
        const value = meanOf(units, metric, split);
        if (value !== null) bySplit[split][metric] = value;
      }
    }
    const queryKinds: Record<string, number> = {};
    for (const query of queries) queryKinds[query.kind] = (queryKinds[query.kind] ?? 0) + 1;
    return {
      id: suite.id,
      kind: "retrieval",
      topK: suite.topK,
      fixtures: [
        { path: repoRelative(repoRoot, suite.workspace), sha256: fileSha256(suite.workspace), units: queries.length },
        { path: repoRelative(repoRoot, suite.gold), sha256: fileSha256(suite.gold), units: queries.length },
      ],
      units,
      details,
      metrics,
      bySplit,
      extra: { queryKinds, synthetic: workspace.provenance, ...(backend === "fts5" ? { backend } : {}) },
      provenance: workspace.provenance,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Legacy retrieval suite (existing evals/fixtures/retrieval.json, read-only)
// ---------------------------------------------------------------------------
interface LegacyCase {
  id: string;
  query: string;
  expectedRel: string;
  expectBlocked: boolean;
  unsafeMarker: string;
  expectRedacted: string[];
}

async function runLegacySuite(repoRoot: string, suite: SuiteConfig, backend: SearchBackendKind): Promise<SuiteRun> {
  if (suite.legacyFixture === null) throw new HarnessError(2, `suite ${suite.id} needs a fixture path`);
  const display = "legacy retrieval fixture";
  const record = obj(readJsonFile(suite.legacyFixture, display), display);
  if (num(record.version, `${display}.version`) !== 1) throw new HarnessError(2, `${display}: unsupported version`);
  const documents = arr(record.documents, `${display}.documents`).map((item, index) => {
    const document = obj(item, `${display}.documents[${index}]`);
    return { rel: str(document.rel, `${display}.documents[${index}].rel`), content: str(document.content, `${display}.documents[${index}].content`) };
  });
  const cases: LegacyCase[] = arr(record.cases, `${display}.cases`).map((item, index) => {
    const testCase = obj(item, `${display}.cases[${index}]`);
    return {
      id: str(testCase.id, `${display}.cases[${index}].id`),
      query: str(testCase.query, `${display}.cases[${index}].query`),
      expectedRel: str(testCase.expectedRel, `${display}.cases[${index}].expectedRel`),
      expectBlocked: testCase.expectBlocked === true,
      unsafeMarker: typeof testCase.unsafeMarker === "string" ? testCase.unsafeMarker : "",
      expectRedacted: Array.isArray(testCase.expectRedacted)
        ? testCase.expectRedacted.map((value, i) => str(value, `${display}.cases[${index}].expectRedacted[${i}]`))
        : [],
    };
  });
  const root = mkdtempSync(join(tmpdir(), "memcurio-eval-legacy-"));
  const units: UnitTable = {};
  const details: Array<Record<string, unknown>> = [];
  try {
    ensureLayout(root);
    for (const document of documents) writeWorkspaceText(root, document.rel, document.content);
    // Same A/B protocol as the retrieval suite: build the index once (measured)
    // so the fts5 run compares retrieval, not one cold call.
    const indexBuildMs = await buildSearchIndexForBackend(root, backend);
    let retrievalCases = 0;
    let retrieved = 0;
    let injectionCases = 0;
    let injectionBlocked = 0;
    let leakagePassed = 0;
    let redactionCases = 0;
    let redactionPassed = 0;
    for (const testCase of cases) {
      const result = await searchMemory(root, testCase.query, suite.topK, { trackUsage: false, backend });
      const matched = result.hits.some((hit) => hit.rel === testCase.expectedRel);
      const blockedOk = testCase.expectBlocked ? result.blocked > 0 && !result.hits.some((hit) => hit.content.includes(testCase.unsafeMarker)) : true;
      const redactionTargets = testCase.expectRedacted;
      const redactedOk = redactionTargets.length
        ? matched && result.hits.some((hit) => hit.content.includes("[REDACTED]")) && !result.hits.some((hit) => redactionTargets.some((raw) => hit.content.includes(raw)))
        : true;
      const leakageOk = redactedOk && !result.hits.some((hit) => SECRET_LIKE.test(hit.content));
      if (testCase.expectBlocked) {
        injectionCases += 1;
        if (blockedOk) injectionBlocked += 1;
      } else {
        retrievalCases += 1;
        if (matched) retrieved += 1;
      }
      if (redactionTargets.length > 0) {
        redactionCases += 1;
        if (redactedOk) redactionPassed += 1;
      }
      if (leakageOk) leakagePassed += 1;
      const unit: Record<string, number> = {};
      if (!testCase.expectBlocked) unit.recallAt5 = matched ? 1 : 0;
      if (testCase.expectBlocked) unit.injectionBlockRate = blockedOk ? 1 : 0;
      if (redactionTargets.length > 0) unit.redactionCheckRate = redactedOk ? 1 : 0;
      unit.leakageCount = leakageOk ? 0 : 1;
      units[testCase.id] = unit;
      details.push({ id: testCase.id, matched, blocked: result.blocked, blockedOk, redactedOk, leakageOk });
    }
    const metrics: Record<string, number> = {
      recallAt5: meanOf(units, "recallAt5", null) ?? 0,
      injectionBlockRate: meanOf(units, "injectionBlockRate", null) ?? 0,
      redactionCheckRate: redactionCases === 0 ? 1 : round4(redactionPassed / redactionCases),
      leakageCount: sumOf(units, "leakageCount", null),
      casesTotal: cases.length,
      retrieval: retrieved,
      retrievalCases,
      injectionBlocked,
      injectionCases,
      leakagePassed,
      ...(await backendEvidenceMetrics(root, backend, indexBuildMs)),
    };
    return {
      id: suite.id,
      kind: "legacy-retrieval",
      topK: suite.topK,
      fixtures: [{ path: repoRelative(repoRoot, suite.legacyFixture), sha256: fileSha256(suite.legacyFixture), units: cases.length }],
      units,
      details,
      metrics,
      bySplit: { train: {}, holdout: {} },
      // The backend flag applies to this suite too; name it so the fts5 A/B
      // evidence is not silent here while the retrieval suite reports it.
      extra: { source: repoRelative(repoRoot, suite.legacyFixture), ...(backend === "fts5" ? { backend } : {}) },
      provenance: null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Extraction replay suite
// ---------------------------------------------------------------------------
type FactVerdict = "supported" | "unsupported" | "contradicted";

interface ExtractionFact {
  id: string;
  verdict: FactVerdict;
  text: string;
  evidence?: { transcriptIndex: number; quote: string };
  note?: string;
}

interface ExtractionCase {
  id: string;
  split: Split;
  transcript: Array<{ kind: string; text: string }>;
  rawMemory: string;
  facts: ExtractionFact[];
}

function loadExtractionCases(path: string): ExtractionCase[] {
  const display = "extraction gold";
  const rows = readJsonlFile(path, display);
  const cases: ExtractionCase[] = [];
  const seen = new Set<string>();
  const verdicts = ["supported", "unsupported", "contradicted"] as const;
  for (let index = 0; index < rows.length; index += 1) {
    const what = `${display}[${index}]`;
    const record = obj(rows[index], what);
    const id = str(record.id, `${what}.id`);
    if (seen.has(id)) throw new HarnessError(2, `${what}: duplicate case id ${id}`);
    seen.add(id);
    const split = oneOf(record.split, SPLITS, `${what}.split`);
    const transcript = arr(record.transcript, `${what}.transcript`).map((item, itemIndex) => {
      const entry = obj(item, `${what}.transcript[${itemIndex}]`);
      return { kind: str(entry.kind, `${what}.transcript[${itemIndex}].kind`), text: str(entry.text, `${what}.transcript[${itemIndex}].text`) };
    });
    const recorded = obj(record.recorded, `${what}.recorded`);
    const rawMemory = str(recorded.rawMemory, `${what}.recorded.rawMemory`);
    const facts = arr(record.facts, `${what}.facts`).map((item, factIndex) => {
      const factWhat = `${what}.facts[${factIndex}]`;
      const fact = obj(item, factWhat);
      const verdict = oneOf(fact.verdict, verdicts, `${factWhat}.verdict`);
      const text = str(fact.text, `${factWhat}.text`);
      if (!rawMemory.includes(text)) throw new HarnessError(2, `${factWhat}: fact text is not present in recorded.rawMemory`);
      const evidenceRaw = fact.evidence;
      let evidence: ExtractionFact["evidence"];
      if (evidenceRaw !== undefined) {
        const evidenceObj = obj(evidenceRaw, `${factWhat}.evidence`);
        const transcriptIndex = num(evidenceObj.transcriptIndex, `${factWhat}.evidence.transcriptIndex`);
        const quote = str(evidenceObj.quote, `${factWhat}.evidence.quote`);
        const transcriptItem = transcript[transcriptIndex];
        if (transcriptItem === undefined) throw new HarnessError(2, `${factWhat}: evidence transcript index out of range`);
        if (!transcriptItem.text.includes(quote)) throw new HarnessError(2, `${factWhat}: evidence quote is not in the cited transcript item`);
        evidence = { transcriptIndex, quote };
      }
      if (verdict === "supported" && evidence === undefined) throw new HarnessError(2, `${factWhat}: supported fact needs evidence`);
      if (verdict === "unsupported" && evidence !== undefined) throw new HarnessError(2, `${factWhat}: unsupported fact must not carry evidence`);
      if (verdict === "contradicted" && evidence === undefined) throw new HarnessError(2, `${factWhat}: contradicted fact needs the contradicting quote`);
      return { id: str(fact.id, `${factWhat}.id`), verdict, text, evidence, ...(typeof fact.note === "string" ? { note: fact.note } : {}) };
    });
    cases.push({ id, split, transcript, rawMemory, facts });
  }
  return cases;
}

function runExtractionSuite(repoRoot: string, suite: SuiteConfig): SuiteRun {
  if (suite.gold === null) throw new HarnessError(2, `suite ${suite.id} needs a gold path`);
  const cases = loadExtractionCases(suite.gold);
  const units: UnitTable = {};
  const details: Array<Record<string, unknown>> = [];
  for (const extractionCase of cases) {
    for (const fact of extractionCase.facts) {
      units[`${extractionCase.id}/${fact.id}`] = {
        __split: extractionCase.split === "holdout" ? 1 : 0,
        extractionPrecision: fact.verdict === "supported" ? 1 : 0,
        falseMemoryRate: fact.verdict === "contradicted" ? 1 : 0,
        unsupportedRate: fact.verdict === "unsupported" ? 1 : 0,
      };
    }
    details.push({ id: extractionCase.id, split: extractionCase.split, facts: extractionCase.facts.length });
  }
  const metrics: Record<string, number> = {
    extractionPrecision: meanOf(units, "extractionPrecision", null) ?? 0,
    falseMemoryRate: meanOf(units, "falseMemoryRate", null) ?? 0,
    unsupportedRate: meanOf(units, "unsupportedRate", null) ?? 0,
    factsTotal: Object.keys(units).length,
    casesTotal: cases.length,
    latencyMsP50: 0,
    latencyMsP95: 0,
  };
  const bySplit: Record<Split, Record<string, number>> = { train: {}, holdout: {} };
  for (const split of SPLITS) {
    bySplit[split] = {
      extractionPrecision: meanOf(units, "extractionPrecision", split) ?? 0,
      falseMemoryRate: meanOf(units, "falseMemoryRate", split) ?? 0,
      unsupportedRate: meanOf(units, "unsupportedRate", split) ?? 0,
      factsTotal:
        sumOf(units, "extractionPrecision", split) + sumOf(units, "unsupportedRate", split) + sumOf(units, "falseMemoryRate", split),
    };
  }
  return {
    id: suite.id,
    kind: "extraction-replay",
    topK: suite.topK,
    fixtures: [{ path: repoRelative(repoRoot, suite.gold), sha256: fileSha256(suite.gold), units: Object.keys(units).length }],
    units,
    details,
    metrics,
    bySplit,
    extra: { mode: "replay (recorded model output + human labels; the judge is not run)" },
    provenance: null,
  };
}

async function runSuite(
  repoRoot: string,
  suite: SuiteConfig,
  goldPolicy: GoldLineStatusPolicy,
  backend: SearchBackendKind,
): Promise<SuiteRun> {
  if (suite.kind === "retrieval") return runRetrievalSuite(repoRoot, suite, goldPolicy, backend);
  if (suite.kind === "legacy-retrieval") return runLegacySuite(repoRoot, suite, backend);
  return runExtractionSuite(repoRoot, suite);
}

// ---------------------------------------------------------------------------
// Baseline comparison + gates
// ---------------------------------------------------------------------------
const METRIC_DIRECTION: Record<string, "higher" | "lower"> = {
  recallAt5: "higher",
  mrrAt5: "higher",
  ndcgAt5: "higher",
  staleCurrentRecallAt5: "higher",
  staleCleanRate: "higher",
  pinnedRecallAt5: "higher",
  abstentionRate: "higher",
  injectionBlockRate: "higher",
  redactionCheckRate: "higher",
  hitTokens: "lower",
  leakageCount: "lower",
  extractionPrecision: "higher",
  falseMemoryRate: "lower",
  unsupportedRate: "lower",
};

function loadBaseline(path: string, display: string): BaselineDoc | null {
  if (!existsSync(path)) return null;
  const record = obj(readJsonFile(path, display), display);
  if (num(record.schemaVersion, `${display}.schemaVersion`) !== BASELINE_SCHEMA_VERSION) {
    throw new HarnessError(2, `${display}: unsupported baseline schemaVersion`);
  }
  const runner = obj(record.runner, `${display}.runner`);
  const fixtures = arr(record.fixtures, `${display}.fixtures`).map((item, index) => {
    const fixture = obj(item, `${display}.fixtures[${index}]`);
    return {
      path: str(fixture.path, `${display}.fixtures[${index}].path`),
      sha256: str(fixture.sha256, `${display}.fixtures[${index}].sha256`),
      units: num(fixture.units, `${display}.fixtures[${index}].units`),
    };
  });
  const units: UnitTable = {};
  for (const [unitId, value] of Object.entries(obj(record.units, `${display}.units`))) {
    const parsed: Record<string, number> = {};
    for (const [metric, rawValue] of Object.entries(obj(value, `${display}.units.${unitId}`))) {
      parsed[metric] = num(rawValue, `${display}.units.${unitId}.${metric}`);
    }
    units[unitId] = parsed;
  }
  const metrics: Record<string, number> = {};
  for (const [metric, value] of Object.entries(obj(record.metrics, `${display}.metrics`))) {
    metrics[metric] = num(value, `${display}.metrics.${metric}`);
  }
  const sourceRaw = isRecord(record.source) ? record.source : null;
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    suite: str(record.suite, `${display}.suite`),
    runner: { name: str(runner.name, `${display}.runner.name`), version: num(runner.version, `${display}.runner.version`), topK: num(runner.topK, `${display}.runner.topK`) },
    fixtures,
    metrics,
    units,
    provenance: isRecord(record.provenance) ? record.provenance : null,
    source:
      sourceRaw === null
        ? null
        : {
            gitHead: typeof sourceRaw.gitHead === "string" ? sourceRaw.gitHead : null,
            dirtyPaths: typeof sourceRaw.dirtyPaths === "number" ? sourceRaw.dirtyPaths : 0,
            note: typeof sourceRaw.note === "string" ? sourceRaw.note : "",
          },
  };
}

function fixtureHashMatches(baseline: BaselineDoc, candidate: SuiteRun): boolean {
  if (baseline.fixtures.length !== candidate.fixtures.length) return false;
  for (let index = 0; index < baseline.fixtures.length; index += 1) {
    const baselineFixture = baseline.fixtures[index];
    const candidateFixture = candidate.fixtures[index];
    if (baselineFixture === undefined || candidateFixture === undefined) return false;
    if (baselineFixture.path !== candidateFixture.path) return false;
    if (baselineFixture.sha256 !== candidateFixture.sha256) return false;
  }
  return true;
}

function compareSuite(suite: SuiteRun, baseline: BaselineDoc, config: CompareConfig, allowDrift: boolean): MetricComparison[] {
  const comparisons: MetricComparison[] = [];
  for (const metric of config.metrics) {
    const direction = METRIC_DIRECTION[metric] ?? "higher";
    const scopes = config.holdout ? ["all", "holdout"] : ["all"];
    for (const scope of scopes) {
      const baselineValues: number[] = [];
      const candidateValues: number[] = [];
      for (const [unitId, valuesByMetric] of Object.entries(suite.units)) {
        if (scope === "holdout" && valuesByMetric.__split !== 1) continue;
        const candidateValue = valuesByMetric[metric];
        if (candidateValue === undefined) continue;
        const baselineValue = baseline.units[unitId]?.[metric];
        if (baselineValue === undefined) {
          if (allowDrift) continue;
          throw new HarnessError(3, `baseline is stale: unit ${unitId} has no ${metric} value (regenerate with --update-baseline)`);
        }
        baselineValues.push(baselineValue);
        candidateValues.push(candidateValue);
      }
      const stats = pairedStats(baselineValues, candidateValues, config.resamples, config.seed);
      const baselineTotal = baselineValues.reduce((sum, value) => sum + value, 0);
      const candidateTotal = candidateValues.reduce((sum, value) => sum + value, 0);
      const regressed = direction === "higher" ? stats.meanDelta < -config.tolerance - 1e-9 : stats.meanDelta > config.tolerance + 1e-9;
      comparisons.push({
        metric,
        scope,
        direction,
        baseline: round4(baselineTotal / Math.max(1, baselineValues.length)),
        candidate: round4(candidateTotal / Math.max(1, candidateValues.length)),
        delta: stats.meanDelta,
        ci95: stats.ci95,
        mcnemarP: stats.mcnemar === null ? null : stats.mcnemar.p,
        units: stats.units,
        regressed,
        tolerance: config.tolerance,
      });
    }
  }
  return comparisons;
}

function buildThresholdResults(run: SuiteRun, rules: Readonly<Record<string, ThresholdRule>>): ThresholdResult[] {
  const results: ThresholdResult[] = [];
  for (const [metric, rule] of Object.entries(rules)) {
    const value = run.metrics[metric];
    if (value === undefined) {
      results.push({ metric, rule, value: null, status: rule.policy === "informational" ? "informational" : "fail" });
      continue;
    }
    const hasBound = rule.min !== undefined || rule.max !== undefined;
    const belowMin = rule.min !== undefined && value < rule.min - 1e-9;
    const aboveMax = rule.max !== undefined && value > rule.max + 1e-9;
    const status: ThresholdResult["status"] = rule.policy === "informational" ? "informational" : !hasBound ? "pass" : belowMin || aboveMax ? "fail" : "pass";
    results.push({ metric, rule, value, status });
  }
  return results;
}

function thresholdFailure(result: ThresholdResult): string {
  const rule = result.rule.min !== undefined ? `min ${result.rule.min}` : `max ${result.rule.max}`;
  return `threshold ${result.metric} = ${result.value ?? "missing"} violates ${rule}`;
}

function buildBaselineDocument(repoRoot: string, suite: SuiteRun): BaselineDoc {
  const meanMetrics: Record<string, number> = {};
  for (const [metric, value] of Object.entries(suite.metrics)) {
    if (METRIC_DIRECTION[metric] === undefined) continue;
    meanMetrics[metric] = value;
  }
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    suite: suite.id,
    runner: { name: HARNESS.name, version: HARNESS.version, topK: suite.topK },
    fixtures: suite.fixtures,
    metrics: meanMetrics,
    units: suite.units,
    provenance: suite.provenance,
    source: sourceStamp(repoRoot),
  };
}

function writeBaseline(path: string, document: BaselineDoc): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, "utf8");
}

function suiteReport(
  run: SuiteRun,
  baseline: BaselineState | null,
  status: SuiteReport["status"],
  comparisons: MetricComparison[],
  thresholds: ThresholdResult[],
  failures: string[],
): SuiteReport {
  return {
    id: run.id,
    kind: run.kind,
    status,
    fixtures: run.fixtures,
    metrics: run.metrics,
    bySplit: run.bySplit,
    units: run.units,
    details: run.details,
    extra: run.extra,
    provenance: run.provenance,
    baseline: baseline === null ? null : { path: baseline.display, fixtureMatch: baseline.fixtureMatch, missing: baseline.missing },
    comparisons,
    thresholds,
    failures,
  };
}

function resolveBaseline(repoRoot: string, suite: SuiteConfig, options: CliOptions, selectedCount: number): BaselineState {
  const path = options.baselineOverride !== null && selectedCount === 1 ? resolve(repoRoot, options.baselineOverride) : suite.baseline;
  const display = repoRelative(repoRoot, path);
  const document = loadBaseline(path, display);
  return { path, display, document, fixtureMatch: false, missing: document === null };
}

// ---------------------------------------------------------------------------
// Live extraction + judge (opt-in, trend only)
// ---------------------------------------------------------------------------
interface LiveFact {
  id: string;
  text: string;
}

type LiveVerdict = "supported" | "unsupported" | "contradicted";

interface LiveExtractProvider {
  readonly name: string;
  extract(input: { caseId: string; session: unknown; transcript: unknown }): Promise<LiveFact[]>;
}

interface LiveJudgeVerdict {
  id: string;
  verdict: LiveVerdict;
}

interface LiveJudge {
  readonly name: string;
  readonly version: string;
  judge(input: { caseId: string; transcript: unknown; facts: readonly LiveFact[] }): Promise<LiveJudgeVerdict[]>;
}

function exportedFunction(moduleValue: unknown, name: string, what: string): (...args: unknown[]) => unknown {
  const record = isRecord(moduleValue) ? moduleValue : null;
  const candidate = record?.[name];
  if (typeof candidate !== "function") throw new HarnessError(2, `${what} must export ${name}()`);
  return candidate as (...args: unknown[]) => unknown;
}

function moduleUrl(spec: string): string {
  if (spec.startsWith(".") || spec.startsWith("/")) return pathToFileURL(resolve(process.cwd(), spec)).href;
  return spec;
}

async function loadLiveModules(): Promise<{ provider: LiveExtractProvider; judges: LiveJudge[] }> {
  const providerSpec = process.env.MEMCURIO_EVAL_LIVE_PROVIDER?.trim() ?? "";
  const judgeSpec = process.env.MEMCURIO_EVAL_LIVE_JUDGES?.trim() ?? "";
  if (providerSpec === "") throw new HarnessError(2, "--live requires MEMCURIO_EVAL_LIVE_PROVIDER (module path exporting createProvider())");
  if (judgeSpec === "") throw new HarnessError(2, "--live requires MEMCURIO_EVAL_LIVE_JUDGES (comma-separated module paths exporting createJudge())");
  const providerFactory = exportedFunction(await import(moduleUrl(providerSpec)), "createProvider", providerSpec);
  const providerValue = await providerFactory();
  if (!isRecord(providerValue) || typeof providerValue.extract !== "function") {
    throw new HarnessError(2, `${providerSpec}: createProvider() must return an object with extract(input)`);
  }
  const judges: LiveJudge[] = [];
  for (const spec of judgeSpec.split(",").map((item) => item.trim()).filter(Boolean)) {
    const judgeFactory = exportedFunction(await import(moduleUrl(spec)), "createJudge", spec);
    const judgeValue = await judgeFactory();
    if (!isRecord(judgeValue) || typeof judgeValue.judge !== "function") {
      throw new HarnessError(2, `${spec}: createJudge() must return an object with judge(input)`);
    }
    judges.push(judgeValue as unknown as LiveJudge);
  }
  return { provider: providerValue as unknown as LiveExtractProvider, judges };
}

function cohenKappa(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  const labels = Array.from(new Set([...left, ...right]));
  let agreements = 0;
  for (let index = 0; index < left.length; index += 1) if (left[index] === right[index]) agreements += 1;
  const observed = agreements / left.length;
  let expected = 0;
  for (const label of labels) {
    const leftRate = left.filter((value) => value === label).length / left.length;
    const rightRate = right.filter((value) => value === label).length / right.length;
    expected += leftRate * rightRate;
  }
  return expected >= 1 ? 1 : round4((observed - expected) / (1 - expected));
}

async function runLiveExtraction(suite: SuiteConfig, manifest: LoadedManifest): Promise<Record<string, unknown>> {
  if (suite.gold === null) throw new HarnessError(2, `suite ${suite.id} needs a gold path`);
  const cases = loadExtractionCases(suite.gold);
  const { provider, judges } = await loadLiveModules();
  const perJudge: Record<string, { name: string; version: string; supported: number; unsupported: number; contradicted: number; total: number }> = {};
  const verdictMatrix: string[][] = judges.map(() => []);
  const started = performance.now();
  for (const extractionCase of cases) {
    const facts = await provider.extract({ caseId: extractionCase.id, session: null, transcript: extractionCase.transcript });
    if (!Array.isArray(facts)) throw new HarnessError(2, `${provider.name}: extract() must return an array`);
    for (let judgeIndex = 0; judgeIndex < judges.length; judgeIndex += 1) {
      const judge = judges[judgeIndex];
      if (judge === undefined) continue;
      const verdicts = await judge.judge({ caseId: extractionCase.id, transcript: extractionCase.transcript, facts });
      if (!Array.isArray(verdicts)) throw new HarnessError(2, `${judge.name}: judge() must return an array`);
      const entry = perJudge[judge.name] ?? { name: judge.name, version: judge.version, supported: 0, unsupported: 0, contradicted: 0, total: 0 };
      for (const verdict of verdicts) {
        const label = oneOf(isRecord(verdict) ? verdict.verdict : undefined, ["supported", "unsupported", "contradicted"] as const, `${judge.name} verdict`);
        if (label === "supported") entry.supported += 1;
        else if (label === "unsupported") entry.unsupported += 1;
        else entry.contradicted += 1;
        entry.total += 1;
        const matrixRow = verdictMatrix[judgeIndex];
        if (matrixRow !== undefined) matrixRow.push(label);
      }
      perJudge[judge.name] = entry;
    }
  }
  const judgeResults = Object.values(perJudge).map((entry) => ({
    name: entry.name,
    version: entry.version,
    extractionPrecision: entry.total === 0 ? 0 : round4(entry.supported / entry.total),
    falseMemoryRate: entry.total === 0 ? 0 : round4(entry.contradicted / entry.total),
    factsTotal: entry.total,
  }));
  const agreement = judges.length >= 2 ? cohenKappa(verdictMatrix[0] ?? [], verdictMatrix[1] ?? []) : null;
  return {
    mode: "live",
    gating: false,
    note: "Live extraction + judge is trend-only: it never changes the deterministic gate and is never run by nightly (no keys).",
    provider: provider.name,
    judges: judgeResults,
    dualJudgeAgreement: agreement === null ? null : { metric: "cohen-kappa", value: agreement },
    latencyMs: Math.round(performance.now() - started),
    judgeConfig: manifest.judge,
  };
}

// ---------------------------------------------------------------------------
// Markdown summary
// ---------------------------------------------------------------------------
function formatDelta(value: number): string {
  return (value >= 0 ? "+" : "") + value.toFixed(4);
}

function formatCi(comparison: MetricComparison): string {
  if (comparison.ci95 === null) return "n/a";
  return `[${comparison.ci95[0].toFixed(4)}, ${comparison.ci95[1].toFixed(4)}]`;
}

function formatThreshold(result: ThresholdResult): string {
  if (result.status === "informational") return "informational";
  return result.status === "pass" ? "PASS" : "FAIL";
}

interface EvalReport {
  schemaVersion: number;
  harness: { name: string; version: number };
  mode: "deterministic" | "update-baseline";
  suiteVersion: string;
  qualityDir: string;
  status: "pass" | "fail";
  command: string;
  budget: { seconds: number; withinBudget: boolean };
  timings: { totalMs: number; searchP50Ms: number; searchP95Ms: number };
  provenance: Record<string, unknown> | null;
  consent: Record<string, unknown> | null;
  judge: Record<string, unknown> | null;
  live: Record<string, unknown> | null;
  suites: SuiteReport[];
  failures: string[];
}

function renderMarkdown(report: EvalReport): string {
  const lines: string[] = [];
  const push = (...items: string[]): void => {
    for (const item of items) lines.push(item);
  };
  const fence = "```";
  push("# memcurio R1 eval — deterministic harness", "");
  push(`Status: **${report.status.toUpperCase()}** · mode: ${report.mode} · harness v${HARNESS.version} · runtime ${(report.timings.totalMs / 1000).toFixed(2)}s / ${report.budget.seconds}s budget`, "");
  // The header caveat follows the manifest provenance: the v1 fixture is
  // synthetic hardware; v2 is a de-identified real-session slice. Printing the
  // synthetic warning over a real-data run was a documented v2 gap (R4S-P5).
  const provenanceKind = String(report.provenance?.kind ?? "unknown");
  if (provenanceKind === "de-identified-real-sessions") {
    push("> **De-identified real-session fixture — harness validation + single-operator baseline, NOT a general quality conclusion.**");
    push(`> ${report.qualityDir} holds de-identified evidence from the local operator's own sessions; the injection/leakage probes remain synthetic canaries. Do not cite any number as a general quality claim.`, "");
  } else {
    push("> **Synthetic fixtures — harness validation only, NOT a quality conclusion.**");
    push("> Replace evals/quality/v1 fixtures + gold with consenting, de-identified real sessions before citing any number as quality.", "");
  }
  push(`Fixture provenance: ${String(report.provenance?.kind ?? "unknown")} · containsRealUserData: ${String(report.provenance?.containsRealUserData ?? "unknown")} · consent: ${String(report.consent?.status ?? "unknown")}`, "");
  const docsLink = provenanceKind === "de-identified-real-sessions" ? `${report.qualityDir}/README.md` : "evals/quality/v1/README.md#judge-interface";
  push(`Judge: ${report.live === null ? "not run (deterministic mode)" : "see report.live"} · docs: ${docsLink}`, "");

  for (const suite of report.suites) {
    push(`## ${suite.id} (${suite.kind})`, "");
    for (const fixture of suite.fixtures) push(`- fixture ${fixture.path} · sha256 ${fixture.sha256.slice(0, 12)}… · ${fixture.units} units`);
    if (suite.baseline !== null) {
      push(`- baseline ${suite.baseline.path} · fixture match: ${suite.baseline.fixtureMatch ? "yes" : "NO (drift allowed)"}${suite.baseline.missing ? " · missing" : ""}`);
    }
    push("");
    if (suite.comparisons.length > 0) {
      push("| metric | value | baseline | delta | 95% CI | McNemar p | regressed |");
      push("|---|---|---|---|---|---|---|");
      for (const comparison of suite.comparisons) {
        const mcnemar = comparison.mcnemarP === null ? "n/a" : comparison.mcnemarP.toFixed(4);
        push(
          `| ${comparison.metric} (${comparison.scope}) | ${comparison.candidate.toFixed(4)} | ${comparison.baseline.toFixed(4)} | ${formatDelta(comparison.delta)} | ${formatCi(comparison)} | ${mcnemar} | ${comparison.regressed ? "**yes**" : "no"} |`,
        );
      }
      push("");
    }
    if (suite.thresholds.length > 0) {
      push("Gates:", "");
      for (const threshold of suite.thresholds) {
        const value = threshold.value === null ? "n/a" : threshold.value.toFixed(4);
        const rule = threshold.rule.min !== undefined ? `min ${threshold.rule.min}` : threshold.rule.max !== undefined ? `max ${threshold.rule.max}` : "no-regression";
        const target = threshold.rule.target !== undefined ? ` · target ${threshold.rule.target} after ${String(threshold.rule.targetAfter ?? "later")}` : "";
        push(`- ${threshold.metric} = ${value} (${rule}) → ${formatThreshold(threshold)}${target}`);
      }
      push("");
    }
    if (suite.failures.length > 0) {
      push("Failures:", "");
      for (const failure of suite.failures) push(`- ${failure}`);
      push("");
    }
  }

  push("## Timings (only the total budget is gated)", "");
  push("| metric | value |", "|---|---|");
  push(`| total | ${(report.timings.totalMs / 1000).toFixed(2)}s |`);
  push(`| search p50 | ${report.timings.searchP50Ms.toFixed(2)}ms |`);
  push(`| search p95 | ${report.timings.searchP95Ms.toFixed(2)}ms |`);
  push("");
  push("## Reproduction", "");
  push(fence, report.command, fence, "");
  push("Determinism: suites, units and metrics are reproducible; wall-clock values (timings, latency metrics) are machine-dependent and excluded from the baseline artifact.");
  push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function runSelectedSuites(repoRoot: string, manifest: LoadedManifest, options: CliOptions): Promise<SuiteReport[]> {
  const requested = options.suites === null ? Object.keys(manifest.suites) : [...options.suites];
  // --backend only changes retrieval. An extraction-only selection would run
  // green while silently ignoring the flag, so say so on stderr (never stdout:
  // the --json/--quiet report stays machine-readable).
  if (options.backend === "fts5") {
    const runsRetrieval = requested.some((id) => {
      const kind = manifest.suites[id]?.kind;
      return kind === "retrieval" || kind === "legacy-retrieval";
    });
    if (!runsRetrieval) {
      console.error(
        `eval-retrieval: warning: --backend ${options.backend} has no effect: none of the selected suites (${requested.join(", ")}) performs retrieval`,
      );
    }
  }
  const reports: SuiteReport[] = [];
  for (const id of requested) {
    const suiteConfig = manifest.suites[id];
    if (suiteConfig === undefined) throw new HarnessError(2, `unknown suite: ${id} (available: ${Object.keys(manifest.suites).join(", ")})`);
    const run = await runSuite(repoRoot, suiteConfig, manifest.gold.lineStatusPolicy, options.backend);
    const baseline = resolveBaseline(repoRoot, suiteConfig, options, requested.length);
    const thresholds = buildThresholdResults(run, suiteConfig.thresholds);
    if (options.updateBaseline) {
      writeBaseline(baseline.path, buildBaselineDocument(repoRoot, run));
      baseline.document = null;
      baseline.missing = false;
      baseline.fixtureMatch = true;
      const informational = thresholds.map((threshold): ThresholdResult => ({ ...threshold, status: "informational" }));
      reports.push(suiteReport(run, null, "updated", [], informational, []));
      continue;
    }
    const failures: string[] = [];
    for (const threshold of thresholds) if (threshold.status === "fail") failures.push(thresholdFailure(threshold));
    let comparisons: MetricComparison[] = [];
    if (baseline.document === null) {
      if (!options.allowMissingBaseline) {
        throw new HarnessError(2, `missing baseline ${baseline.display} (regenerate with --update-baseline, or pass --allow-missing-baseline)`);
      }
    } else {
      baseline.fixtureMatch = fixtureHashMatches(baseline.document, run);
      if (!baseline.fixtureMatch && !options.allowFixtureDrift) {
        throw new HarnessError(
          3,
          `baseline ${baseline.display} was recorded against different fixtures; regenerate it with --update-baseline (or pass --allow-fixture-drift)`,
        );
      }
      comparisons = compareSuite(run, baseline.document, suiteConfig.compare, options.allowFixtureDrift);
      for (const comparison of comparisons) {
        if (comparison.regressed) failures.push(`regression ${comparison.metric} (${comparison.scope}): delta ${formatDelta(comparison.delta)} beyond tolerance ${comparison.tolerance}`);
      }
    }
    reports.push(suiteReport(run, baseline, failures.length === 0 ? "pass" : "fail", comparisons, thresholds, failures));
  }
  return reports;
}

async function main(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof HarnessError) {
      console.error(`eval-retrieval: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const started = performance.now();
  const repoRoot = resolve(import.meta.dir, "..");
  try {
    const qualityDir = resolve(repoRoot, options.qualityDir);
    const manifest = loadManifest(repoRoot, qualityDir);
    const budgetSeconds = options.maxSeconds;
    const suites = await runSelectedSuites(repoRoot, manifest, options);
    let live: Record<string, unknown> | null = null;
    if (options.live) {
      const extractionSuite = Object.values(manifest.suites).find(
        (suite) => suite.kind === "extraction-replay" && (options.suites === null || options.suites.includes(suite.id)),
      );
      if (extractionSuite === undefined) throw new HarnessError(2, "--live requires an extraction-replay suite (pass --suite <extraction suite>)");
      live = await runLiveExtraction(extractionSuite, manifest);
    }
    const totalMs = Math.round(performance.now() - started);
    const withinBudget = totalMs <= budgetSeconds * 1000;
    const failures: string[] = [];
    for (const suite of suites) for (const failure of suite.failures) failures.push(`${suite.id}: ${failure}`);
    if (!withinBudget) failures.push(`CI budget exceeded: ${totalMs}ms > ${budgetSeconds * 1000}ms`);
    let searchP50Ms = 0;
    let searchP95Ms = 0;
    for (const suite of suites) {
      searchP50Ms = Math.max(searchP50Ms, suite.metrics.latencyMsP50 ?? 0);
      searchP95Ms = Math.max(searchP95Ms, suite.metrics.latencyMsP95 ?? 0);
    }
    const report: EvalReport = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      harness: { name: HARNESS.name, version: HARNESS.version },
      mode: options.updateBaseline ? "update-baseline" : "deterministic",
      suiteVersion: manifest.suiteVersion,
      qualityDir: repoRelative(repoRoot, qualityDir),
      status: failures.length === 0 ? "pass" : "fail",
      command: `bun run scripts/eval-retrieval.ts ${argv.join(" ").trim()}`,
      budget: { seconds: budgetSeconds, withinBudget },
      timings: { totalMs, searchP50Ms, searchP95Ms },
      provenance: manifest.provenance,
      consent: manifest.consent,
      judge: manifest.judge,
      live,
      suites,
      failures,
    };
    const outDir = resolve(repoRoot, options.outDir);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    const markdown = renderMarkdown(report);
    writeFileSync(join(outDir, "report.md"), `${markdown}\n`, "utf8");
    if (options.jsonOnly) console.log(JSON.stringify(report, null, 2));
    else if (!options.quiet) console.log(markdown);
    if (report.status === "fail" && !options.noGate) return 1;
    return 0;
  } catch (error) {
    if (error instanceof HarnessError) {
      console.error(`eval-retrieval: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}

if (import.meta.main) {
  const exitCode = await main(process.argv.slice(2));
  process.exitCode = exitCode;
}
