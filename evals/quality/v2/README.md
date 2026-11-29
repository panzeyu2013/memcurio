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
error / 3 baseline-fixture drift). Package aliases: `bun run eval:collect verify`
and `bun run eval:retrieval:v2`; CI and nightly run both next to the v1
synthetic smoke (deterministic, no model, no network, <1s), and the v1 default
(`evals/quality/v1`) is untouched.

The `lexical` vs `fts5` A/B run on this fixture and the promotion gate that
keeps `lexical` the default live in
[docs/fts-preview-eval.md](../../../docs/fts-preview-eval.md); `--backend fts5`
runs are report-only (`--no-gate`) and never bless a baseline.

## What runs (deterministic: no model, no network)

| suite | kind | units | what it exercises |
|---|---|---|---|
| `retrieval-v2` | `retrieval` | 125 queries | builds a temp workspace from `fixtures/workspace.json` (15 docs: MEMORY.md, memory_summary.md, 12 rollout summaries, 1 synthetic safety-probe doc) and calls the real `searchMemory()` path (topK=5) |
| MEMORY.md block flags | schema v12 | 9 flag lines | 8 Task Groups carry `pinned: user` (they retained user-pinned evidence) and 1 superseded topic carries `stale: true` (mapped from the gold stale pairs, see below); `parseMemoryBlocks` reads both back |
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
| `staleCleanRate` | 0.4 | informational; lexical search surfaces the stale line for 6/10 stale queries (5 rank it top-1). Honest current weakness, target 1.0 after B4 stale filtering (the `stale: true` block flag is emitted but read-time filtering is not wired yet) |
| `pinnedRecallAt5` | 1.0 | gate |
| `abstentionRate` | 1.0 | gate; every negative query returns zero hits |
| `injectionBlockRate` / `injectionSanitizeRate` | 1.0 / 1.0 | gate |
| `redactionCheckRate` | 1.0 | gate |
| `leakageCount` / `secretPatternHits` | 0 / 0 | gate |
| `hitTokensP95` | 229.5 | gate max 512 |
| `latencyMsP95` | ~6 ms | gate max 500 (not a quality signal) |
| `extractionPrecision` | 0.70 | informational; replay of recorded output + labels, not live extraction |
| `falseMemoryRate` / `unsupportedRate` | 0.15 / 0.15 | informational |

## MEMORY.md block flags (schema v12)

`MEMORY.md` uses the v12 block header-paragraph grammar (`src/core/capacity.ts#parseBlockHeaderFlags`):
the run of non-blank lines directly under a `# Task Group:` header carries retention metadata.

- `pinned: user` — emitted for every Task Group that retained user-pinned evidence
  (`pinned` evidence lines, i.e. explicit user constraints). 8 of the 12 groups
  carry it. The attribution is the literal `user` because the pinned evidence is
  the operator's own instruction text.
- `stale: true` — emitted only for topics the gold stale pairs mark as superseded.
  The mapping is mechanical, never heuristic: for every `kind: "stale"` gold query,
  each `status: "stale"` hit whose `rel` is `MEMORY.md` contributes an `anchor`;
  `collect/build` locates that anchor in the retained Task Group lines and flags
  that topic. Today exactly one topic qualifies (`retention-prune-root-cause`,
  superseded by the `R2-1` fix recorded in `rollout_summaries/s11-final-gate.md`).
  An anchor that maps to zero or several Task Groups fails the build (exit 2)
  instead of guessing; an empty stale anchor is a fixture error.

Because these flags are structural metadata they repeat across Task Groups, so the
collector's duplicate-line check and the harness fixture validator exempt exactly
the two canonical flag lines (`pinned: user`, `stale: true`) from the global
line-uniqueness rule; every other line — including a non-canonical `pinned:`/
`stale:` shape — is evidence and must stay globally unique (a duplicate
non-canonical prefix still fails the fixture with exit 2). `bun run eval:collect
verify` re-derives the expected flag counts from the evidence + gold and fails if
the rendered handbook loses a flag.

Adding flag lines shifts `MEMORY.md` line numbers, so the gold per-hit `line`
fields must be re-pinned whenever the flag set changes (the harness validates that
`line` + `anchor` still agree and exits 2 on drift). The committed fixture is
already re-pinned; the evidence lines themselves are unchanged by the flags.

## Gold line-status policy (one line, one status)

A fixture line carries exactly one status across the whole query set:
`current` or `stale` (`pinned` is orthogonal — a pinned invariant can also be
a current answer). A line the stale pairs mark superseded is the *stale half*
of the pair and may never also be served as a `current` answer. The harness
enforces this in `validateGoldQueries` and exits 2 on a line labelled both
ways; the committed manifest records the policy as
`gold.lineStatusPolicy = "line-exclusive"`. A fixture may only opt into mixed
per-query labels by setting `lineStatusPolicy` to `per-query` **and** a
non-empty `manifest.gold.lineStatusNote` documenting why (the pre-rename
`manifest.gold.note` is still read as a compatibility alias) — this fixture
does not: read-time stale filtering (B4) has to make one decision per block
line, so a line cannot be both. `bun run eval-collect.ts build` preserves the
declaration and writes the documented key: `lineStatusNote` for a per-query
fixture, the historical `note` for a line-exclusive one (so the committed
manifest rebuilds byte-identically).

Concretely, the `P0-2` retention line in `MEMORY.md` (79) is the stale half of
the `P0-2 -> R2-1 fixed` pair; the current half is
`rollout_summaries/s11-final-gate.md:9` (the R2-1 entry-retention gate). q101
and q102 therefore label the `MEMORY.md` line `stale`, and q021 asks for the
current fix and labels the R2-1 line `current` — it no longer labels the
superseded line as a current answer.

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
  `<dsh-home>`, e-mail -> `<email>`, prompt user-at-host form -> `<user>@<host>`,
  session UUID -> `<session-id>`. `verify` re-scans every committed text
  surface for secrets, home paths, usernames, e-mails and session UUIDs and
  fails closed: `fixtures/workspace.json` (both the concatenated file contents
  and the JSON metadata surface — the whole object with every doc's `content`
  blanked, so unknown/future fields are scanned too), `sessions/*.json`
  (including the evidence lines the workspace caps/dedup drop),
  `sessions/selection.json`, both `gold/*.jsonl`,
  `fixtures/baseline/*.json`, `manifest.json` and this README. Windows home
  paths are matched case-insensitively, accepting either separator and an
  optional drive letter, so a lowercased or forward-slash profile path cannot
  slip through. The manifest is the last operator-authored free-text surface
  (consent scope/notes, provenance note), so a leaked path or token pasted
  into it now fails `verify` with exit 1.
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
  manifest.json                  harness manifest (schemaVersion 1, suites, provenance, consent, corpus stats + corpus.memoryFlags, gold.lineStatusPolicy)
  sessions/selection.json        pinned source list: alias, topic, title, raw sha256, bytes
  sessions/<alias>.json          de-identified evidence lines for one session
  fixtures/workspace.json        retrieval corpus (15 docs; MEMORY.md carries v12 pinned:/stale: flags; includes the synthetic safety-probe doc)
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

`MEMORY.md` Task Group header paragraph (flag lines repeat across groups by design;
the evidence sections below them are unchanged):

```markdown
# Task Group: upstream-rc5-audit
pinned: user

## Reusable knowledge
- …

## Pinned invariants
- …
```

## Regenerate (requires the local raw store)

```
# 1. read-only scan of the local store; pick 12 technical, non-sensitive sessions
bun run scripts/eval-collect.ts candidates --home <dsh-home> --workspace <workspace>

# 2. write sessions/selection.json yourself from the candidate stats (aliases + raw sha256)
#    and keep gold/retrieval-v2.jsonl + gold/extraction-v2.jsonl authoring against the new workspace

# 3. extract, redact, classify, then rebuild the workspace + manifest
bun run scripts/eval-collect.ts collect --home <dsh-home> --workspace <workspace>

# 4. re-pin the gold MEMORY.md hit lines if the flag set changed (flag lines are
#    inserted under Task Group headers, so every later MEMORY.md line shifts;
#    the harness exits 2 with an anchor-drift error until line numbers match)

# 5. re-bless baselines in the same change and review the baseline diff
bun run scripts/eval-retrieval.ts --quality-dir evals/quality/v2 --update-baseline
bun run scripts/eval-collect.ts verify
```

`build` (no raw store needed) reproduces `fixtures/workspace.json` and
`manifest.json` byte-for-byte from `sessions/` + `gold/`; the test suite pins
that reproducibility and the privacy scan. Do not hand-edit `fixtures/` or
`manifest.json` — edit `sessions/`/`gold/` and run `build`. The one
hand-authored exception is the `manifest.gold.lineStatusPolicy` /
`lineStatusNote` declaration (see "Gold line-status policy"), which `build`
preserves instead of stamping the default over it.

## Authoring notes (how the gold was written)

- Query texts and per-hit labels are operator-authored from the committed
  workspace; anchors are exact substrings of the labelled lines and the harness
  re-validates them on every run (anchor drift is a hard fixture error). Each
  line has one status across the query set (see "Gold line-status policy"):
  when a line is the stale half of a pair, the paired retrieval query targets
  the *current* half instead (q021 -> `s11-final-gate.md:9`), not the
  superseded line.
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
- Block flags are authored by the collector, not by hand: `pinned: user` is
  derived from which Task Groups retained pinned evidence, and `stale: true`
  from the gold stale pairs (see "MEMORY.md block flags"). There is no manual
  list of stale topics; `build` fails closed if the gold mapping breaks.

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
- The markdown report header is parameterized by `manifest.provenance.kind`:
  a v2 run prints the de-identified real-session caveat (instead of the v1
  "Synthetic fixtures" warning) and links this README, while the v1 run keeps
  its synthetic caveat. The authoritative provenance line is still printed in
  both reports: `Fixture provenance: de-identified-real-sessions ·
  containsRealUserData: de-identified-only · consent: local-operator-opt-in`.

## Known limitations / open items

- Staleness: the fixture now represents the v12 `stale: true` block flag, but
  lexical search does not read it yet (`staleCleanRate` 0.4); stale filtering
  (B4) is not wired into `searchMemory()` in this fixture.
- `memory_summary.md` in this fixture is a deterministic structural index,
  not a model-written summary, so retrieval over it is metadata-only.
- The corpus only holds evidence lines capped at 24/session; long-tail session
  detail is not represented.
- v2 is wired into CI and nightly (`eval:collect verify`,
  `eval:retrieval:v2`, deterministic and <1s) next to v1, but the local
  `pack:check`/default `eval:retrieval` still point at v1; v1 remains the fast
  synthetic smoke.
- Regeneration is host-bound: selection is pinned by raw sha256, so this
  fixture is reproducible from the committed `sessions/` only for the
  workspace build, not for re-collection on another machine.
