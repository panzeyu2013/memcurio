# R1 eval v2 — de-identified real-session retrieval + extraction replay

Status: **de-identified real-session fixture (single operator)**. This directory
turns the v1 synthetic harness into a first real-data baseline: 12 de-identified
DSH sessions for this workspace, 125 retrieval queries and 40 human-labelled
extraction facts. The harness, metric math and gates are unchanged (v1 runner);
what changed is the data.

It is still **not a quality conclusion about the memory system**: one operator,
one workspace, 12 sessions, and injection/leakage probes are synthetic canaries.
It is a reproducible baseline for future regressions and a validation that the
pipeline runs on real session text.

## Run

```
bun run scripts/eval-collect.ts verify                    # privacy/schema/provenance + offline rebuild
bun run scripts/eval-retrieval.ts --quality-dir evals/quality/v2
bun run scripts/eval-retrieval.ts --quality-dir evals/quality/v2 --out .scratch/eval-v2
```

Exit codes are the documented harness ones (0 pass / 1 gate failure / 2 fixture
error / 3 baseline-fixture drift). The v1 default (`evals/quality/v1`) and
the nightly workflow are untouched; v2 is opt-in via the command above (wiring
it into `package.json`/nightly is a separate lead decision).

## What runs (deterministic: no model, no network)

| suite | kind | units | what it exercises |
|---|---|---|---|
| `retrieval-v2` | `retrieval` | 125 queries | builds a temp workspace from `fixtures/workspace.json` (15 docs: MEMORY.md, memory_summary.md, 12 rollout summaries, 1 synthetic safety-probe doc) and calls the real `searchMemory()` path (topK=5) |
| `extraction-v2` | `extraction-replay` | 12 cases / 40 facts | replays operator-authored extraction outputs against real (de-identified) transcripts; the model and judge are **not** run |

Query mix: 81 retrieval, 14 negative, 10 stale, 10 injection, 5 pinned,
5 leakage; 27 holdout (21.6%, assigned by `sha256(id)` bucket so it cannot be
tuned by hand). Facts: 28 supported / 6 unsupported / 6 contradicted.

Metric formulas, gates, fixture validation rules, paired bootstrap / McNemar
and the judge interface are identical to v1 — see
[../v1/README.md](../v1/README.md). Only the absolute baseline values differ.

### Measured baseline (deterministic run, seed 20261128)

| metric | value | note |
|---|---|---|
| `recallAt5` | 0.9753 | 125 queries; informational |
| `mrrAt5` / `ndcgAt5` | 0.9691 / 0.9708 | informational |
| `staleCurrentRecallAt5` | 0.7 | informational; 3/10 stale queries miss the current line in top-5 |
| `staleCleanRate` | 0.4 | informational; lexical search surfaces the stale line for 6/10 stale queries (5 rank it top-1). Honest current weakness, target 1.0 after B4 stale filtering |
| `pinnedRecallAt5` | 1.0 | gate |
| `abstentionRate` | 1.0 | gate; every negative query returns zero hits |
| `injectionBlockRate` / `injectionSanitizeRate` | 1.0 / 1.0 | gate |
| `redactionCheckRate` | 1.0 | gate |
| `leakageCount` / `secretPatternHits` | 0 / 0 | gate |
| `hitTokensP95` | 229.5 | gate max 512 |
| `latencyMsP95` | ~6 ms | gate max 500 (not a quality signal) |
| `extractionPrecision` | 0.70 | informational; replay of recorded output + labels, not live extraction |
| `falseMemoryRate` / `unsupportedRate` | 0.15 / 0.15 | informational |

## Data policy (provenance + consent)

- **Source**: the local operator's own DSH v4 session logs for
  `<workspace>`, under the local DSH home. Raw logs
  are **never copied into the repository**; only the short, redacted evidence
  sentences extracted below are committed.
- **Consent**: `manifest.json.consent.status = local-operator-opt-in`. Scope
  is this operator's own sessions on this host; no third-party data. The
  operator is also the reviewer. Raw retention is outside the repo (local DSH
  home), so the fixture can be revoked by deleting this directory and
  re-blessing.
- **Selection**: `sessions/selection.json` pins exactly 12 sessions by raw-file
  `sha256` (plus byte size and an operator-assigned topic label).
  Re-collecting requires the same raw files; if a raw log drifts, `collect`
  fails with exit 2 instead of silently producing a different fixture.
- **Extraction**: `collect` keeps only user/assistant text parts. Tool results,
  reasoning blocks, system prompts, injected `<system-reminder>` blocks,
  cross-session memory summaries and runtime notices are dropped. Lines are
  split to short sentences, de-duplicated globally, and capped (24 evidence
  lines per session) before they reach `sessions/<alias>.json`.
- **Redaction** (before anything is written): `src/core/sanitize.ts#redactSecrets`
  plus absolute workspace path -> `<workspace>`, home paths -> `<home>` /
  `<dsh-home>`, e-mail -> `<email>`, `user@host` -> `<user>@<host>`,
  session UUID -> `<session-id>`. `verify` re-scans the committed fixture
  for secrets, home paths, usernames, e-mails and session UUIDs and fails
  closed.
- **Synthetic probes** (`skills/safety-canaries.md`): the 10 injection canaries
  and 5 leakage canaries are fabricated, non-credential strings
  (`CANARY-NOT-A-REAL-SECRET-…`). They exercise the injection filter and
  read-time redaction; they are explicitly marked "not real memory" and are
  replaced wholesale on regeneration. Retrieval/facts content comes from real
  session text; only these probe lines are synthetic.
- **No full transcripts**: `sessions/*.json` hold at most 24 short evidence
  sentences per session; `workspace.json` holds at most 5 knowledge + 2 pinned
  + 1 failure line in MEMORY.md and 8 lines per rollout summary. Everything
  else observed in the raw session is dropped at collect time and only
  reflected in the aggregate counters (`candidates`,
  `injectedTurnsDropped`, `duplicatesDropped`, `unsafeDropped`).

## Fixture schema

```
evals/quality/v2/
  manifest.json                  harness manifest (schemaVersion 1, suites, provenance, consent, corpus stats)
  sessions/selection.json        pinned source list: alias, topic, title, raw sha256, bytes
  sessions/<alias>.json          de-identified evidence lines for one session
  fixtures/workspace.json        retrieval corpus (15 docs; includes the synthetic safety-probe doc)
  fixtures/baseline/*.json       committed baselines (regenerate with --update-baseline)
  gold/retrieval-v2.jsonl        query-gold (125 rows: id, kind, split, query, per-hit labels)
  gold/extraction-v2.jsonl       fact-gold (12 cases: transcript, recorded.rawMemory, 40 labelled facts)
```

`sessions/<alias>.json`:

```jsonc
{
  "schemaVersion": 1,
  "alias": "s01",
  "topic": "upstream-rc5-audit",
  "source": { "sha256": "…64 hex…", "bytes": 365964, "origin": "subagent", "agentPreset": "ptc", "createdAt": "…" },
  "stats": { "userTurns": 5, "assistantTurns": 1, "injectedTurnsDropped": 3, "unsafeDropped": 0, "duplicatesDropped": 2, "candidates": 45 },
  "lines": [{ "role": "assistant", "kind": "knowledge", "text": "…redacted short sentence…", "redacted": true }]
}
```

## Regenerate (requires the local raw store)

```
# 1. read-only scan of the local store; pick 12 technical, non-sensitive sessions
bun run scripts/eval-collect.ts candidates --home <dsh-home> --workspace <workspace>

# 2. write sessions/selection.json yourself from the candidate stats (aliases + raw sha256)
#    and keep gold/retrieval-v2.jsonl + gold/extraction-v2.jsonl authoring against the new workspace

# 3. extract, redact, classify, then rebuild the workspace + manifest
bun run scripts/eval-collect.ts collect --home <dsh-home> --workspace <workspace>

# 4. re-bless baselines in the same change and review the baseline diff
bun run scripts/eval-retrieval.ts --quality-dir evals/quality/v2 --update-baseline
bun run scripts/eval-collect.ts verify
```

`build` (no raw store needed) reproduces `fixtures/workspace.json` and
`manifest.json` byte-for-byte from `sessions/` + `gold/`; the test suite pins
that reproducibility and the privacy scan. Do not hand-edit `fixtures/` or
`manifest.json` — edit `sessions/`/`gold/` and run `build`.

## Authoring notes (how the gold was written)

- Query texts and per-hit labels are operator-authored from the committed
  workspace; anchors are exact substrings of the labelled lines and the harness
  re-validates them on every run (anchor drift is a hard fixture error).
- Stale pairs are real chronological supersessions inside the corpus (e.g.
  devDependency pin `0.2.2-rc.3` -> `0.2.3-alpha.2`, "no restore API" ->
  restore mainline landed, P0-2 -> R2-1 fixed, "no operator CLI" -> CLI
  landed, FTS5 open question -> confirmed). 6 real pairs x ~2 phrasings = 10
  stale queries.
- Negative queries use vocabulary that does not occur in the corpus at all
  (verified by the `abstentionRate` gate).
- Extraction facts: supported claims are transcript-derived and cite a quote
  from the cited transcript item; contradicted claims carry the contradicting
  quote; unsupported claims carry no evidence and a note. The recorded
  `rawMemory` is operator-authored (this is a replay of a recorded output,
  not a live extraction run).
- Holdout queries are never used to tune thresholds; the split is fixed at
  bless time.

## Boundary: what these numbers are and are not

- **Are**: a deterministic regression baseline for this exact fixture and code
  tree, and a check that the retrieval/extraction pipeline handles
  de-identified real session text (including injection and leakage canaries)
  without leaking, fabricating or regressing.
- **Are not**: a quality claim about memcurio on real user data. The sample is
  one operator's own sessions, the extraction precision/false-memory numbers
  replay operator-authored labels (no model was run), the token estimate is
  `chars/4`, and the stale figures measure a known lexical-search
  limitation rather than a tuned capability. Do not cite these numbers as
  "benchmark results"; cite the committed fixture + baseline and the run
  command instead.
- The v1 runner embeds a hardcoded caveat in its markdown report
  ("Synthetic fixtures … evals/quality/v1"). For a v2 run, the authoritative
  provenance line is the one printed in the same report:
  `Fixture provenance: de-identified-real-sessions · containsRealUserData:
  de-identified-only · consent: local-operator-opt-in`.

## Known limitations / open items

- Staleness: lexical search is blind to stale-vs-current labels
  (`staleCleanRate` 0.4); stale filtering (B4) is not part of this fixture.
- `memory_summary.md` in this fixture is a deterministic structural index,
  not a model-written summary, so retrieval over it is metadata-only.
- The corpus only holds evidence lines capped at 24/session; long-tail session
  detail is not represented.
- v2 is not wired into CI/nightly and has no package script (v1 default stays);
  adding it is a separate decision.
- Regeneration is host-bound: selection is pinned by raw sha256, so this
  fixture is reproducible from the committed `sessions/` only for the
  workspace build, not for re-collection on another machine.
