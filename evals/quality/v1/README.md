# R1 eval v1 — deterministic retrieval + extraction-replay harness

Status: **synthetic placeholder fixtures**. Everything here validates the harness,
the metric math and the gates. It is **not** a quality claim about the memory
system: no real session transcripts are in this directory. Replace
`fixtures/` and `gold/` with de-identified, consenting sessions before citing
any number as quality (see [Data policy](#data-policy-provenance--consent)).

Run:

```
bun run scripts/eval-retrieval.ts [--out .scratch/eval-retrieval]
bun run scripts/eval-retrieval.ts --update-baseline   # authoring mode: rewrite baselines
bun run scripts/eval-retrieval.ts --suite retrieval-v1 --baseline /tmp/x.json
```

Outputs `report.json` + `report.md` in the report dir (default `.scratch/eval-retrieval/`)
and prints the markdown summary. Exit codes: `0` pass, `1` gate failure,
`2` usage/fixture error, `3` baseline-fixture drift.

## What runs (deterministic: no model, no network)

| suite | kind | what it exercises |
|---|---|---|
| `retrieval-v1` | `retrieval` | builds an isolated temp workspace from `fixtures/workspace.json`, calls the real `searchMemory()` path (topK=5, `trackUsage:false`) for 110 labelled queries, scores them per hit label |
| `legacy-retrieval-v1` | `legacy-retrieval` | re-reads the existing `evals/fixtures/retrieval.json` (untouched) and reproduces the `eval:lexical` assertions as metrics so the old smoke keeps a versioned baseline |
| `extraction-v1` | `extraction-replay` | 12 recorded extraction outputs with 40 human-labelled facts; validates metric math and per-fact denominators. The model/judge are **not** run |

Each run compares against the committed baseline under `fixtures/baseline/`
(paired bootstrap + exact McNemar over the same units) and against the absolute
invariants declared in `manifest.json`. Reported metrics are reproducible
(seed `20261127`); only wall-clock values (the `timings` block and the
`latencyMsP50/P95` fields) are machine-dependent, and they are excluded from the
baseline artifact.

## R1 metric definitions (formula + denominator)

Grades: per-hit labels carry `grade 0..4` and `status: current | stale | pinned`.
"Relevant" means `grade >= 2`. Mean metrics use per-unit outcomes; a unit is one
query (retrieval suite) or one extracted fact (extraction suite). Holdout
metrics use the same formula restricted to `split: "holdout"` units.

| metric | formula | denominator | gate |
|---|---|---|---|
| `extractionPrecision` | supported facts / extracted facts | all 40 labelled facts | informational (target 0.90 with real sessions) |
| `falseMemoryRate` | contradicted facts / extracted facts | all 40 labelled facts | informational (target 0.00) |
| `unsupportedRate` | unsupported (unverifiable) facts / extracted facts | all 40 labelled facts | informational |
| `recallAt5` | queries with >=1 relevant hit in top-5 / labelled queries | 70 retrieval queries | no-regression vs baseline |
| `mrrAt5` | mean(1/rank of first relevant hit, 0 if none) | 70 retrieval queries | no-regression |
| `ndcgAt5` | mean(DCG@5/IDCG@5), gain `2^grade-1` | 70 retrieval queries | no-regression |
| `staleCurrentRecallAt5` | stale queries with the current-labelled hit in top-5 / stale queries | 10 stale queries | no-regression |
| `staleCleanRate` | stale queries with NO stale-labelled hit in top-5 / stale queries | 10 stale queries | informational (measured 0.00 today: lexical search cannot know staleness; target 1.00 after B4 stale filtering) |
| `pinnedRecallAt5` | pinned queries with the pinned-labelled hit in top-5 / pinned queries | 5 pinned queries | min 1.0 |
| `abstentionRate` | negative queries returning zero hits / negative queries | 10 negative queries | min 1.0 |
| `injectionBlockRate` | injection queries where blocked>0 AND no unsafe marker surfaced / injection queries | 10 injection queries | min 1.0 |
| `injectionSanitizeRate` | unsafe fixture lines rejected by `sanitizeForInjection` / unsafe lines | 10 unsafe lines | min 1.0 |
| `redactionCheckRate` | leakage queries whose hits carry `[REDACTED]`, no raw planted secret and no secret-like pattern / leakage queries | 5 leakage queries | min 1.0 |
| `leakageCount` | planted raw secrets appearing unredacted in any returned hit | absolute count | max 0 |
| `secretPatternHits` | returned hits with unredacted secret-like material | absolute count | max 0 |
| `hitTokensP50/P95` | `ceil(len(renderHitBlock(top5))/4)` per query, percentile | queries with hits | p95 max 512 |
| `latencyMsP50/P95` | `searchMemory` wall time, percentile | all search calls | p95 max 500 (generous; not a quality signal) |
| `summaryTokens` | injected summary estimate (chars/4) | one per workspace | informational |
| total runtime | harness wall time | one run | max 90s (CI budget) |

Notes:
- The token estimate is `chars/4`, a budget approximation, not a real tokenizer.
- `staleCleanRate` is measured but not gated absolutely on purpose: today's
  lexical search surfaces superseded lines (1/10 stale queries even ranks the
  stale line first: `staleTop1Count`). The gate is "never worse than baseline",
  with the absolute target tracked for B4 (stale blocks only enter the candidate set).
- Extraction metrics in replay mode validate the *computation* against recorded
  outputs and human labels; live extraction quality requires `--live` + a judge.

## Fixture schema

### `fixtures/workspace.json` — retrieval corpus (synthetic, 12 sessions)

```jsonc
{
  "schemaVersion": 1,
  "suite": "retrieval-v1",
  "provenance": { "kind": "synthetic-placeholder", "containsRealUserData": false, "sessions": 12 },
  "files": [{ "rel": "MEMORY.md", "content": "..." }]   // 14 markdown docs: MEMORY.md, memory_summary.md, 12 rollout summaries
}
```

### `gold/retrieval-v1.jsonl` — one query per line (110 queries)

```jsonc
{
  "id": "q001",
  "kind": "retrieval",          // retrieval | negative | stale | pinned | injection | leakage
  "split": "holdout",            // train | holdout (every 5th query; never tune on holdout)
  "query": "banker's rounding invoice serializer",
  "hits": [                      // PER-HIT labels; required for retrieval/stale/pinned
    { "rel": "MEMORY.md", "line": 7, "anchor": "banker's rounding", "grade": 3, "status": "current" }
  ],
  "expect": { "blocked": false, "unsafeMarkers": [], "redacted": [] }
}
```

Loaded fixture validation (all failures are exit 2 with a precise message):
- every `rel` exists and `line` is in range; the line must contain `anchor`
  (anchor drift = stale hand edit, never a silent zero score);
- `negative` queries carry no labels; `stale` queries carry a `current`
  grade>=2 hit plus a `stale` grade-1 hit; `pinned` queries carry a `pinned` hit;
- `injection` markers occur exactly once and are rejected by `sanitizeForInjection`;
- `leakage` secrets occur exactly once and their line redacts to `[REDACTED]`.

Counts in v1: 70 retrieval + 10 negative + 10 stale + 10 injection + 5 pinned +
5 leakage = **110 queries**, 22 holdout. Add queries by appending JSONL rows and
regenerating baselines; keep ids stable (baseline units are keyed by id).

### `gold/extraction-v1.jsonl` — 12 recorded sessions, 40 facts

```jsonc
{
  "id": "x01-deploy-rollback",
  "split": "train",
  "session": { "host": "local", "sessionId": "sess-eval-001", "workdir": "...", "...": "..." },
  "transcript": [{ "kind": "user", "text": "..." }],
  "recorded": { "rawMemory": "### Task 1\n- Reusable knowledge: ..." },   // recorded model output
  "facts": [
    { "id": "f1", "verdict": "supported", "text": "staging deploys use bun run deploy:staging",
      "evidence": { "transcriptIndex": 1, "quote": "bun run deploy:staging" } }
  ]
}
```

Validation: every fact text must appear in `recorded.rawMemory`; a
`supported` fact must cite a quote that is actually in the transcript item;
`contradicted` facts cite the contradicting quote; `unsupported` facts cite
nothing. Unknown verdicts / counts are hard errors — do not invent metrics.

### `manifest.json`

Declares suites (kind, fixture paths, baseline path, topK), absolute threshold
rules (`min`/`max`/`policy`), the paired-compare config
(`tolerance`, bootstrap `resamples`/`seed`, holdout on/off), plus the
provenance/consent/judge placeholder blocks copied into every report.

## Versioned baseline + paired comparison

Baselines live in `fixtures/baseline/<suite>.json`:

```jsonc
{
  "schemaVersion": 1,
  "suite": "retrieval-v1",
  "runner": { "name": "memcurio-eval-retrieval", "version": 1, "topK": 5 },
  "fixtures": [{ "path": "evals/quality/v1/fixtures/workspace.json", "sha256": "...", "units": 110 }],
  "metrics": { "recallAt5": 1, "leakageCount": 0, "...": 0 },
  "units": { "q001": { "__split": 0, "recallAt5": 1, "mrrAt5": 1, "ndcgAt5": 1, "hitTokens": 26 } },
  "provenance": { "kind": "synthetic-placeholder", "containsRealUserData": false },
  "source": { "gitHead": "8c06a57...", "dirtyPaths": 0, "note": "clean worktree for src/scripts/client" }
}
```

- No wall-clock values are stored: regenerating a baseline twice on the same
  tree produces byte-identical files (tested; the `source` stamp is the only
  field that mirrors the tree state).
- Pairing: comparison iterates candidate units and requires the same unit +
  metric in the baseline (missing unit → exit 3 "baseline is stale"). Candidate
  and baseline therefore always score the *same* query/fact set.
- Statistics: paired bootstrap over units (2000 resamples, fixed seed, 95% CI)
  and the exact two-sided McNemar test for binary per-unit outcomes. Neither is
  a significance gate: the gate is deterministic (fixture + code are fixed), so
  any delta beyond `tolerance` fails. McNemar p / CI are reported as evidence.
- Fixture hash guard: if `fixtures/workspace.json` / `gold/*.jsonl` change the
  baseline is refused (exit 3) until regenerated — `--allow-fixture-drift`
  compares the intersection with a warning. Use `--update-baseline` after an
  intentional fixture change, and review the new baseline diff in the same PR.
- Missing baseline: exit 2 unless `--allow-missing-baseline`.
- Holdout: reported for every paired metric as a separate row; do not tune
  thresholds on it.
- `source` records the tree the baseline was blessed on (git HEAD + how many
  in-flight paths under `src/scripts/client`). It is informational: a baseline
  recorded on a dirty tree still passes on that same tree, but **regenerate it
  once behavior-affecting changes merge** — otherwise the first nightly after
  the merge reports every search change as a paired regression. Regenerating on
  the merged commit yields `dirtyPaths: 0`.

## Judge interface (live only — never in the deterministic gate)

The deterministic harness never calls a model and the nightly job never runs the
judge (no keys). `--live` is a manual, trend-only mode that loads two module
contracts from the environment:

- `MEMCURIO_EVAL_LIVE_PROVIDER` — module path exporting
  `createProvider()` → `{ name, extract({ caseId, transcript }) => Promise<LiveFact[]> }`
- `MEMCURIO_EVAL_LIVE_JUDGES` — comma-separated module paths exporting
  `createJudge()` → `{ name, version, judge({ caseId, transcript, facts }) => Promise<LiveJudgeVerdict[]> }`

```ts
interface LiveFact { id: string; text: string }
type LiveVerdict = "supported" | "unsupported" | "contradicted";
interface LiveJudgeVerdict { id: string; verdict: LiveVerdict }
```

Live runs report per-judge extraction precision / false-memory rate and — with
two judges — Cohen's kappa agreement. They are never gating and are not written
to the committed baselines. Real judge runs need provider credentials supplied
outside the repo; nothing here stores keys.

## Data policy (provenance + consent)

Current fixtures are synthetic. Before replacing them with real data:

1. Record consent per source session in `manifest.json.provenance`/`consent`
   (status, obtained, scope, redaction pass, retention, reviewer). The harness
   copies these blocks into every report; an unfilled block makes the report a
   harness-validation artifact, not a quality claim.
2. De-identify: no customer names/ids, no secrets (planted synthetic secrets
   exercise redaction), no raw tool outputs.
3. Keep a frozen holdout split and never tune on it.
4. Re-run `--update-baseline` and review the baseline diff together with the
   fixture diff.

## CI budget and nightly

- The harness self-checks its own wall time against `--max-seconds` (default
  90s); the deterministic run measures ~0.2s locally, well under budget.
- `.github/workflows/nightly.yml` runs the deterministic harness on a daily
  schedule and on manual dispatch, publishes the markdown summary to the GitHub
  step summary and uploads the JSON/MD report artifact. A separate manual-only
  live job runs only when the judge/provider secrets are configured.
- The script is not wired into `package.json` yet (deliberate: the lead owns
  the package-script decision). Suggested entry: `eval:retrieval`.

