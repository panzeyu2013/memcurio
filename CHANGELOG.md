# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.17] - 2026-11-30

A follow-up hardening pass for the 0.0.16 review residues: oversized-file operations, derived-index rule provenance, ledger lock/evidence, eval locator fidelity, and immutable release tags. No schema/data migration.

### Changed

- **The compatibility matrix covers rc.4 as well.** CI and the release gate now boot `0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5` and `0.2.3-alpha.2`; the rc.4 republish is no longer an untested "can install" claim.
- **Operator snapshots use a separate 64 MiB bound.** The model-facing 1 MiB read/write policy is unchanged; `readWorkspaceTextForSnapshot`/`writeWorkspaceTextForSnapshot` and the generation manifest's optional `maxFileBytes` let a hard purge, consolidation snapshot or operator restore handle a hand-edited >1 MiB `MEMORY.md` without weakening normal readers.
- **The FTS5 derived index carries its sanitizer rule-set version.** `SEARCH_INDEX_FORMAT` is 2 and `SearchIndexMeta.sanitizer` records `SANITIZER_RULES_VERSION`; an index built under different injection/secret rules is rebuilt on the next `fts5` search instead of serving blocked rows whose body was deliberately emptied. Default `lexical` behavior is unchanged (the index is opt-in).

### Added

- **An operator entry for hard purge.** `bun scripts/memcurio-restore.ts purge --root <store> --rollout-key <host|session> [--export <path>]... --confirm [--actor ops] [--json]` is now the production caller of `purgeRollout`: it requires an existing store with `index.sqlite`, refuses without `--confirm`, mirrors `purge.hard` into the security ledger with counts + self-reported actor (never the purged key), and exits 0/1/2 for success/not-found/usage.
- **Read-page scan state is explicit.** `readMemory` exposes `scanCapped` when a request starts beyond the 8 MiB lenient scan window and returns an empty truncated page with no `nextLineOffset` (a continuation would loop).

### Fixed

- **A >8 MiB read no longer reports "line offset exceeds file length".** The old bounded scanner treated the scanned prefix as the whole file; a deep offset now returns `content: ""`, `truncated: true`, `scanCapped: true`.
- **A >1 MiB hand-edited document no longer blocks hard purge, restore or consolidation snapshots.** The shared snapshot module reads/writes under the 64 MiB operator bound and the purge generation records `maxFileBytes` in its manifest, so crash recovery forwards/rolls back the same large target. The ad-hoc instructions file uses the same bounded read before its inline cap.
- **The security ledger's append lock uses the workspace lock discipline.** Holder tokens are `pid|timestamp`, a dead pid is reclaimed immediately, a live holder is not stolen merely because the lock is 15 s old, and release/stale-reclaim verify the moved file's content/inode/mtime before unlinking (no more path-level unlink races).
- **A fully unparseable ledger is not listed as an empty one.** `security list` exits 1 when the ledger has zero parseable events and parse errors (while a partially torn/tampered ledger still lists the valid prefix).
- **`security verify` distinguishes a crash tail from suspected tampering.** A failing verification now carries `tails` (`newline`/`truncated`/`tampered`); a pure truncated tail names `--repair-head --confirm` instead of "treat the evidence as suspect".
- **Repair evidence no longer duplicates the current claim.** `security.repaired` detail's `prev=` is the checkpoint before the repair (on-disk head), not the ledger's `actual=`; `prev`/`expected`/`actual` are no longer conflated.
- **The eval retrieval harness credits gold labels through duplicate-line locators.** `rankedHits` checks every production `locators` entry (primary first), so a legitimately duplicated boilerplate line with a labelled locator is no longer graded 0 while its unlabelled twin counts as current.
- **CLI read/operator commands refuse a missing store root.** `conflicts list|resolve`, `notes list|revoke|compact` join `security` and `purge` in exiting 2/1 for a bad `--root` instead of printing an empty result.
- **Dead/test-only surfaces are explicit.** The unused strict `workspace.snapshotWorkspace` helper is removed; `clearRecoveryConflict` is marked `@internal` in core (it stays out of `api.ts`) and the contract/todo no longer present it as an operator surface.
- **Release tags are immutable at the repository level.** A `refs/tags/v*` ruleset denies update/deletion, so a failed tag run must be fixed forward with a new patch version; the provenance/green-CI gate now reads the remote annotated tag via the API because `actions/checkout` materializes a peeled local ref.

### Upgrade notes

- **No data migration.** v12 stores stay v12; a v11 store still takes the pre-v12 snapshot on first open.
- **One FTS index rebuild on the first opt-in `fts5` search** after this upgrade (format 2 / sanitizer version 1). `lexical` deployments pay nothing and see identical search behavior.
- **A pushed `v*` tag can no longer be moved or deleted.** If a tag-triggered gate fails, publish a new patch version (the release workflow's tag provenance/green-CI gate expects an annotated tag at the commit).

## [0.0.16] - 2026-11-29

A release-gate and correctness hardening pass after the 0.0.15 post-release review. No memory data migration; the install surface (peers, tarball layout) is unchanged.

### Changed

- **The compatibility matrix covers the peer floor again.** CI and the release gate now boot `0.2.2-rc.3` (the `^0.2.2-rc.3` floor and the local chamber deployment), `0.2.2-rc.5` and `0.2.3-alpha.2`. The rc.3 line installs and boots the packed tarball through the real `dsh plugin add` gate and serves the `/memcurio` surface.
- **The release gate is no longer weaker than CI.** It runs the parallel suite (`bun run test`) in addition to `test:coverage`, and publication is tag-push-only: a manual dispatch runs the gate, notes and pack but never creates a tag or a Release. A tag must be an annotated tag at the run's commit, and a completed CI run on `main` for that commit must be green (push main, wait, then tag). The workflow rejects a lightweight or re-pointed tag before any mutation.

### Fixed

- **The browser transport declares its route anonymous.** DSH `0.2.3-alpha.2` defaults `WebRoute.auth` to `required`, so the host's admission layer answered 401 (no session peer) or 503 (no authorize listener) before the plugin's own token/origin gate; the probe's session cookie only masked it. The `/memcurio` route now registers `auth: "anonymous"` (older hosts ignore the field), and the compatibility probe asserts the plugin's 403/405/404 surface **without** a host session cookie.
- **A missing security-ledger head on a non-empty ledger is evidence, not a silent re-baseline.** Deleting `state/security-head.json` and trimming the newest ledger lines used to let the next ordinary append recompute a healthy head with no `security.head_mismatch`; the append now records the mismatch (surviving seq/count) before re-baselining. Only the empty-ledger first append stays silent (an R4 store's upgrade path).
- **An opt-in FTS5 rebuild cannot stall the host on a held write lock.** The rebuild transaction now runs with a 250 ms busy budget and does not retry a busy `BEGIN`; a busy fallback audit is bounded the same way. With another process holding the write lock, an `fts5` search used to block the event loop for 82–102 s before silently falling back; it now falls back in well under a second and audits `search.backend_fallback`.
- **A host 401 is treated as offline by the client.** The transport and the chamber workspace inventory now classify 401 like 403 (drop the memoized boot payload / stop polling and back off) instead of retrying forever, matching the "never 401-loop" contract.
- **The committed eval v2 baselines were re-blessed on a clean `src/scripts/client` tree** (the 0.0.15 files recorded `gitHead=67c31d8, dirtyPaths=5`); a new gate asserts the committed baselines carry `dirtyPaths: 0`.
- **Documentation corrections.** `writeApproval` is documented as the one new setting whose default (`once-per-window`) changes upgrade behavior — the 0.0.15 upgrade note wrongly claimed all three settings preserved previous behavior; the 0.0.15 search bullet is narrowed to its actual delta (locators, UTF-8/line/wall-clock budgets, explicit truncation, topK clamp, pending notes in the budget, oversize files skipped) rather than re-crediting 0.0.14's IDF/phrase/dedup/per-file cap; the contract no longer claims the search path writes `warn.promptware`; the operations probe/matrix/release-flow text matches the three-host matrix, the anonymous route and the tag-push-only publication.

### Upgrade notes

- **`writeApproval` still defaults to `once-per-window`.** In a standard web profile with the host approval service mounted, the first `memory_remember` after upgrading asks once; one denial closes the window (subsequent remember/forget/update in that window fail closed). Set `writeApproval: off` in the profile patch to keep 0.0.14's no-prompt behavior. `subagentExtraction: keep` and `searchBackend: lexical` keep their previous behavior.
- **No new data migration.** Stores already on v12 stay v12; a v11 store still takes the pre-v12 snapshot on first open (0.0.15 behavior).
- **The tag is now part of the release identity.** If a tag-triggered gate fails before publication, fix forward with a new patch version (or delete/re-push the tag only while no Release exists); never re-point a published tag.

## [0.0.15] - 2026-11-29

### Added

- **Crash recovery and a degraded read face.** Every Phase-2 commit now parks its after-side in a generation manifest v2 authenticated by `(id, seq, owner)`, and the next entry point (adoption, sweep, consolidation) forwards the generation the database committed or rolls an uncommitted one back. A store that still needs recovery writes `state/recovery_pending.json` and every read path degrades instead of serving half-applied content (`memory_context`/injection empty, `memory_search` empty but flagged `degraded`, `memory_list` names-only with `degraded: true`, `memory_read` placeholder, `memory_cite` counts nothing). The same degradation now covers a store that cannot be **opened** at all (unreadable/mislaid layout, a directory or non-SQLite bytes at `index.sqlite`, a symlinked/fenced `state/`): search returns an empty `degraded` answer plus a sanitized `reason`, list an empty page, read a withheld placeholder, context an empty shape, cite counts nothing, and `memory_status` keeps its full shape with `store.degraded`/`reason` (the reason is an error/SQLite result class, never a store path); write faces still fail closed. Hand-edit conflicts are parked under `state/conflicts/` and converge through `memcurio-restore.ts conflicts list|resolve --resolution rollback-to-before|accept-current` (or `api.integrationResolveConflict`); the direction is decided by the database marker, and operator bytes are never overwritten. There is no clear-only convergence export left (`clearRecoveryConflict` was removed from the `api.ts` surface) because deleting a bundle does not roll anything back.
- **The degraded read face names its reason and covers query-time faults.** The five read faces now export their result interfaces (`DegradedReadFace` plus `IntegrationSearchResult`/`ListResult`/`ReadResult`/`ContextResult`/`CiteResult`) with optional `degraded`/`reason`, so a consumer compiled against `dist/api.d.ts` reads the sanitized class instead of casting through `in`; a healthy answer keeps the exact pre-R5 shape. `integrationContext` reports recovery pending as `{summary:"", instructions:"", degraded:true, reason:"recovery is pending"}` (decided before the store is opened, on the same OR of the marker and a leftover manifest/blocking conflict that `memory_status.recovery.degraded` uses), and `integrationRead`/`integrationContext` answer a query-time structural fault after a successful open (a directory at `MEMORY.md`/`memory_summary.md`, `EISDIR`/`ENOTDIR`/`EACCES`/`EPERM`/`ELOOP`/`ENAMETOOLONG`/`EIO`/`EMFILE`/`ENFILE`, or the core "memory path is not a file" refusal normalized to `EISDIR`) with the same degraded placeholder and `store memory file is unavailable: <class>` instead of throwing out of the model tool call. Reasons stay sanitized (SQLite primary code / `E*` / error class, never a path or raw driver message); invalid paths, offsets and cursors, a missing file, the pause gate and every write face keep failing closed, and `integrationCite` keeps its exact recovery shape (`counted: []`, no reason) with only the store-unavailable branch carrying one.
- **Operator restore for `MEMORY.md` / `memory_summary.md`.** `bun scripts/memcurio-restore.ts list|plan|apply` resolves a hash-bound plan against the `state/history/` ring and applies it under the workspace write lease with provenance blockers: citations to deleted or tombstoned rollouts refuse the restore, and the current file is snapshotted before the write so the action itself is revertible. The history ring now has three producers — restore, consolidation commits (`origin=consolidate`) and hard purge (`origin=purge`) — so a bad consolidation can be reverted; evidence removed by a purge cannot be resurrected through a `MEMORY.md` restore (provenance deliberately blocks citations to deleted or tombstoned rollouts); a `memory_summary.md` restore has no citation provenance, so treat the guarantee as `MEMORY.md`-only. Restoring history bytes that match the injection scan is refused by default (`injection-blocked`); `--allow-unsafe` writes them and records `restore.applied_unsafe` instead of `restore.applied`.
- **Two-phase, recoverable pruning with a citation keep-set.** `prune_outbox` and `prune_ledger` are additive tables that an old v11 store creates on open (the later v12 migration adopts them), and physical deletion now happens only after COMMIT: files are copied to `state/pruned/<stamp>/`, unlinked, and recorded in the ledger, so a crash between commit and unlink self-heals on the next run. Rows and summary files cited by the handbook are protected regardless of age, and a handbook that cannot be read in full skips destructive pruning for that round instead of deleting citations it failed to see.
- **Capacity gates with a visible blocked state.** Soft/hard ceilings (`MEMORY.md` 128/224 KiB, one Task Group 8/24 KiB, 24/32 groups, the ad hoc remember group 16/32 KiB) are enforced at write and commit time; a growing write past the hard limit is rejected and parks automatic consolidation as `blocked(capacity)` for six hours without consuming the failure brake, while shrinking is always allowed so an oversized legacy store can heal itself. Remember notes the rule provider cannot fit are deferred (kept pending) and reported as `consolidation.deferredNotes`; a `>1MiB` hand-edited managed document gets an actionable repair hint and the same capacity park instead of three opaque failures.
- **A ranked lexical search window and oversized-file read survival.** Search now scores candidates with IDF plus a phrase bonus, de-duplicates identical lines across the workspace into one hit with a locator list, caps hits per file, and enforces a 32 MiB per-call scan budget whose cutoff is surfaced as `truncated`; unapplied ad-hoc notes are searchable (marked `pending`) and `topK` defaults to 10 and clamps into `[1, 50]` instead of throwing. The read face serves hand-edited `>1MiB` files (injection uses a head+tail window, `memory_read` a streaming line window) and returns explicit `blocked` (injection scan) or `degraded` (recovery pending) placeholders that never count as usage.
- **Write approval and subagent extraction policy.** Two new profile settings: `writeApproval` (`off` / `once-per-window` (default) / `always`) asks the host approval service before `memory_remember` writes — additive remember proceeds with a self-audit when nobody can be asked, destructive forget/update fail closed, and a granted window is reusable only for the same note kind; `subagentExtraction` (`keep` (default) / `skip`) keeps a child session's turns out of Phase-1 extraction, producing no evidence, no checkpoint job and a quarter-size injection budget (summary-lite). Both keys are present in `settingsView` and rendered as advanced radios on the settings panel.
- **A deterministic quality harness (eval v1).** `evals/quality/v1/` ships versioned baselines and metric gates for retrieval (`retrieval-v1`, `legacy-retrieval-v1`) and extraction replay (`extraction-v1`), runnable with `bun run eval:retrieval` and daily in the new nightly workflow (live judge runs are manual, secrets-gated and trend-only). No real session data is included; the fixtures are explicitly synthetic placeholders.
- **Schema v12: a `MEMORY.md` block mirror with source-level retention protection.** The new `memory_blocks`/`memory_block_sources` tables mirror every Task Group (identity = sha256 of the trimmed header) and the rollout summaries it cites, rebuilt from a content token at adoption/bootstrap/drain. A block header may carry `pinned: user` (that block's sources are never pruned) or `stale: true` (the block only contributes prune candidates, no protection); a pinned block's sources survive a same-block rewrite, and a handbook that cannot be read in full skips the rebuild instead of silently dropping citation protection. Rebuilds audit `blocks.backfill`, degraded skips audit `blocks.skipped_degraded`. Retention flags are operator-owned: a consolidation edit that drops (or adds) a `pinned:`/`stale:` flag on a surviving block is rejected before commit, so a provider rewrite can no longer silently unpin a source; only a hand edit of `MEMORY.md` changes the flags. A hard purge outranks a pin and cascades through the derived tables (the artifact's `memory_fts` rows and `memory_block_sources` references are deleted and the derived meta tokens cleared in the same transaction).
- **Note provenance and revocation.** `ad_hoc_notes` gains `session_id`/`origin`/`revoked_at`: `memory_remember` records who wrote a note, and a never-applied note can be tombstoned through `bun scripts/memcurio-restore.ts notes list|revoke` or `api.listNotesExtended`/`revokeNote`. The row and its file stay on disk; the note is never merged or re-adopted, and an applied note cannot be revoked (the result points at the forget/purge path). `notes.revoked`/`notes.revoke_rejected` are audited and mirrored into the security ledger; `isPendingNote` is now the one "still needs consolidation" predicate shared by status, search and the engine.
- **Revoked-note compaction reclaims the notes quota.** Revocation is deliberately a tombstone, so revoked note files kept counting toward the `extensions/ad_hoc/notes` quota (512 `.md` / 8 MiB) forever and a full quota had no in-product recovery. `compactRevokedNotes` (operator CLI `notes compact --root <store> --revoked-before <days> --confirm [--actor] [--json]`) now reclaims tombstones strictly older than the cutoff, measured on `revoked_at`: the file is removed before its row, a row whose file is already gone is still reclaimed at 0 bytes, and a row whose file is not a safe regular file (directory/symlink escape/unlink failure) keeps both row and file so orphan adoption can never re-import it; applied memory and pending consolidation input are never touched, and the row delete is re-guarded in SQL so two concurrent compactions reclaim each note exactly once. The delete shares one transaction with a bounded `notes.compacted` audit row, `--revoked-before` accepts whole days `0..1000000` (`0` = every revoked note), a missing `--confirm`/`--revoked-before` or an invalid day count exits 2, and a successful reclaim is mirrored into the hash-chained ledger as `notes.compacted` — the security ledger's fourteenth action — with the self-reported actor (fail-soft: a read-only ledger never turns a completed compaction into a failed command).
- **An opt-in FTS5 search backend.** The new `searchBackend` setting (`lexical` (default) | `fts5`) selects how `memory_search` collects candidates: the `memory_fts` index stores lowercased word tokens plus adjacent CJK bigrams (so two-character CJK queries can match), while `memory_fts_meta` carries a format policy version, a workspace revision and the built row count. The index rebuilds under one transaction when the revision or format changes (or the body no longer matches its meta), within a 32 MiB / 250k-line budget; any index failure or unrepresentable query falls back to the lexical backend and audits `search.backend_fallback`. Ranking, de-duplication, injection filtering and usage accounting stay shared, and `lexical` remains the default because fts5 deliberately does not reproduce arbitrary ASCII mid-word substring recall.
- **Preview retrieval follows the live backend.** `services/memory.search` and `services/inject.simulate` accept an optional `backend` (`lexical`/`fts5`) and forward it to the core search, and `AdapterOptions.searchBackend` is a live accessor that `buildDynamicContext` re-reads on every build, so a host integration previewing retrieval uses the same path as the model-facing `memory_search` after the setting is flipped. An omitted accessor stays on lexical, only the literal `"fts5"` opts in, a throwing accessor degrades to lexical instead of failing the retrieval, and callers that pass no backend keep the reference lexical behavior.
- **A hash-chained security ledger.** Decisions that must outlive the bounded 20k-row `audit` table are appended to `state/security/ledger-<yyyy-mm>.jsonl` as an `O_APPEND`+fsync sha256 chain (contiguous `seq`, `prevHash` link, cross-process `.append.lock`): 14 actions cover restore/purge/recovery-conflict/approval/history/note-revoke/note-compaction plus the ledger's own `security.repaired`/`security.head_mismatch` evidence, a crash-torn tail is repaired by the tri-state rules below and recorded as `security.repaired`, and every write is fail-soft so evidence never fails a business action. `api.verifySecurityLedger`/`listSecurityEvents`/`securityLedgerSummary` expose verification, listing and a status summary, which `memory_status.securityLedger` also reports. A head checkpoint at `state/security-head.json` (0600, replaced atomically under the append lock **after** the event line is fsynced) records the newest `seq`/`hash`, the total `count` and `updatedAt`, so a deleted month file or a trimmed tail is visible even when the surviving lines still link: `api.verifySecurityLedger` gains a `checkpoint` block (`present`/`ok`/`reason` + `expected`/`actual`, reasons `head-missing`/`head-invalid`/`head-behind`/`count-mismatch`/`hash-mismatch`/`seq-mismatch`/`unreadable`; the chain `ok` stays chain-only) and a non-crash disagreement is appended as `security.head_mismatch` (reason + expected/actual) before the head is re-baselined, so one ordinary append cannot launder tampering into a healthy checkpoint; `securityLedgerSummary` and `memory_status.securityLedger` add `checkpointOk`/`bytes`, `api.securityLedgerHead` exposes the raw checkpoint, and the operator CLI adds `security verify|list` (exit 0 clean, 1 finding, 2 usage). The chain is evidence against local/partial tampering only: a local writer who can rewrite the whole directory can recompute it and the head (it is not an HMAC), and deleting both `state/security/` and the head file makes the store look like a never-written empty ledger.
- **An explicit repair for the security-ledger head.** `repairSecurityLedgerHead` (operator CLI `bun scripts/memcurio-restore.ts security verify --repair-head --confirm`) rebuilds `state/security-head.json` when `security verify` reports `head-missing`/`head-invalid`/`count|hash|seq-mismatch` (or re-baselines a recoverable `head-behind`): the chain is verified first under the same append lock and a broken chain (or a complete-but-invalid final line) is refused without writing a byte, a crash-torn tail is classified in three states before the rebuild (a complete, chain-consistent event that only lost its trailing newline is recovered by restoring it — the event is kept and 0 bytes are dropped; an incomplete JSON prefix is truncated back to the last newline; a complete-but-invalid line refuses the whole repair with zero bytes written) with one `security.repaired` per changed tail (`ns` = ledger file, detail = action + dropped bytes), an inconsistent head is anchored by a `security.repaired` event (reason + previous/expected/actual seq/count/hash + self-reported actor) and only then rebuilt from the ledger files (the `count` is recomputed from disk, never taken from the disagreeing head; an empty ledger re-baselines to the zero head), a consistent head with no unterminated tail is an idempotent no-op, and a head-write failure returns `ok:false` instead of throwing. The result carries `tornTails: [{ns, droppedBytes, action}]` even when the evidence append or head write fails — `after: null` no longer means the ledger is unchanged — and the CLI then never claims "nothing written": an unanchored evidence line prints "ledger already changed, evidence NOT anchored / do not retry", while an anchored event only missing the head write prints "already anchored — do not retry". The CLI needs `--confirm` (a bare `--confirm` acknowledges the repair), refuses a missing/unreadable `--root` and a broken chain with the documented exit codes, and the evidence semantics are unchanged: complete ledger lines are never rewritten (a torn tail is repaired by restoring a missing final newline or dropping an incomplete prefix, by repair or the next append), a broken chain is never rebuilt from, and the trust boundary stays "not HMAC, no external anchor" — repair aligns the head with the surviving ledger, it cannot recover deleted events and does not make a wholesale deletion detectable.
- **A real-session eval v2 fixture and collector.** `evals/quality/v2/` commits a de-identified single-operator fixture (12 sessions, 125 retrieval queries, 40 labelled extraction facts) with privacy/consent/provenance validation and a byte-identical offline rebuild; the v12 block flags are covered by real data (12 Task Groups: 8 carry `pinned: user`, 1 carries `stale: true` mapped mechanically from the gold stale pairs; gold `line` fields were re-pinned for the inserted flag lines and are anchor-validated), the privacy scan now also covers `manifest.json`, `README.md` and both `fixtures/baseline/*.json` surfaces (fail-closed), and the report header renders the de-identified real-session caveat plus the provenance/consent line for v2 runs instead of the v1 synthetic warning. `bun run eval:collect verify` checks it, `bun run eval:retrieval:v2` runs it, and the nightly workflow now runs both next to the v1 harness.
- **A pre-v12 migration safety net.** The first open of a v11 store takes `state/migration.lock`, copies the whole database to `state/snap/pre-v12-<stamp>.sqlite` (space and integrity precheck, verified copy, newest 3 kept) **before** any v12 object is created, then runs the v12 DDL and `schema_version=12` under one `BEGIN IMMEDIATE`. A failed snapshot or DDL aborts the open and leaves the store at v11; outcomes audit `migration.v12`/`migration.failed` (a busy-class failure is retryable and skips the failure-audit row — the open still aborts at the previous version with one busy budget, not two), and a v12 store that later loses an object self-heals additively (derived meta cleared in the same transaction).
- **The remaining boundary regressions are pinned by tests.** Repairing a crash-torn ledger tail next to a `count-mismatch` head now covers both evidence rows; a >64 KiB unterminated tail is truncated by the backward chunked scan rather than from the file start; several ledger files with torn tails are each repaired and anchored with one `security.repaired`; the default and explicit `--backend lexical` eval reports normalize to the same keys (ignoring command/timings/latency); the remaining Windows home-path cells (lowercase backslash, uppercase forward slash, drive-less `\Users\`, JSON double-escape) are injected across `sessions/selection.json`, workspace content and workspace metadata (9/9 forms); a per-query `gold.note` alias rebuilds to `lineStatusNote` while a missing note is exit 2; and README/baseline privacy injections fail `eval:collect verify` naming the target. The v12 self-heal lock, revoked-note compaction and preview-backend paths above carry their own tests (migration-v12 / adhoc / operator-cli / services / engine / plugin-telemetry).
- **A degraded static injection leaves one bounded audit row.** When `buildStaticContext` cannot read the managed summary (a directory at `memory_summary.md`, an unopenable store) or cannot write its own `adapter.static_context` injection row, it now records at most one `adapter.static_context_degraded` audit row per hour before rethrowing — `phase=read|audit` plus a sanitized category (errno/SQLite result class/error class only, never a path or raw driver message; the cooldown lives in store meta `static_context_degraded_at`). The plugin keeps owning the host warning and its 5-minute de-duplication, so a pre-step that retries in the same window produces one store row and one warning instead of one per step; on a read-only/unwritable store the degrading condition is exactly what prevents recording it, so that best-effort write is swallowed and the warning stays the only channel — injection itself still never fails the model step.

### Changed

- **The development host line is DSH `0.2.3-alpha.2`, and the plugin adapts to it without moving the install floor.** All 25 `@deepseek-ai/dsh-*` devDependencies move to that release and the Cordis ecosystem moves with them (`cordis ~4.2.0-alpha.1`, `cordis-plugin-loader ~1.2.0-alpha.1`, `cosmokit 1.10.0-alpha.1`); the runtime `schemastery` dependency stays on the published `3.19.0`. The lockfile is regenerated from scratch, because an incremental `bun install` keeps the stale peer closure. The 6 `dsh-*` peers stay `^0.2.2-rc.3` — that range accepts `0.2.2-rc.5` and `0.2.3-alpha.2` alike under the host's `includePrerelease` gate — and only the `cordis` peer widens to `^4.1.0 || ~4.2.0-alpha.1`.
- **The compatibility matrix samples two host lines.** `SUPPORTED_HOSTS` and the CI matrix now boot `0.2.2-rc.5` (current stable) and `0.2.3-alpha.2` (development host); `0.2.2-rc.3`/`rc.4` remain installable but are no longer sampled.
- **The guide row follows incremental system messages.** Since 0.2.3 a `system/message` may carry only the changed system-prompt sections (`source.sections` + `contentIndex`, with `reset`/`complete`/`retired`) instead of the whole prompt. The browser row now accumulates its own section: a delta that names it replaces the text, a delta for other sources keeps the predecessor's text and marks the state unchanged, and retirement or a reset that omits it withdraws the row. Legacy whole-prompt payloads keep the old scan, so the row behaves the same on 0.2.2 hosts.
- **Prompt assembly reads the session field first.** `sessionIdOfAssembly` now tries `context.session` (the 0.2.3 assembly field) before falling back to the agent- and scope-shaped contexts older hosts pass; the registered section name is exported as `MEMCURIO_READ_PATH_SECTION` and pinned against the browser half's `GUIDE_SECTION_NAME` by a test.
- **Status surfaces expose the new state.** `api.integrationStatus` (the `memory_status` tool) now reports `capacity` (bytes/soft/hard, groups, ad hoc group, `overSoft`/`overHard`, `unreadable`), `notes.deferred`, `consolidation.blocked`/`deferredNotes`, a `recovery` block (`pending`, `degraded` = marker OR leftover manifests/blocking conflicts, committed generation, parked conflicts; the same projection is served by `services/memory.status` and the snapshot), `store` (readable/writable/read-only/degraded) and `securityLedger` (count/last/chainOk/files); the workbench snapshot carries the same capacity and consolidation fields plus `notesQuota` (the snapshot's `capacity` field has no browser consumer yet; it is pinned by `tests/snapshot.test.ts` and reserved for the workbench status face).
- **The retrieval backend is a settings field.** `searchBackend` joins the volatile settings schema and the settings panel's advanced zone (staged in the same atomic Save plan as the other advanced radios); the plugin passes the live value to `memory_search`, so the switch applies to the next search without a remount.
- **Write receipts cover operator and recovery actions.** `restore.applied`, `restore.applied_unsafe`, `restore.rollback` and `recovery.conflict_resolved` now produce write receipts (shared exact action set in `src/services/write-path.ts` and `client/ui/model.ts`); `restore.dry_run`/`restore.refused` and read-face recovery diagnostics remain non-write audit rows.
- **FTS5 A/B evaluation and stricter privacy/ledger repair.** `eval:retrieval --backend lexical|fts5` runs the same harness against both backends; the committed `docs/fts-preview-eval.md` records the v2 A/B (recall/MRR/NDCG identical, 0 fallbacks, hitTokens +0.19 with a CI containing 0) and keeps `lexical` as the default, with the minimum change set for flipping. The legacy-retrieval suite now records the same backend evidence (`extra.backend`, `searchIndexBuildMs`, `searchBackendFallbacks`) as the retrieval suite, an extraction-only selection warns on stderr that `--backend fts5` has no effect, and the v2 `--backend fts5 --no-gate` parity/regression contract is pinned by tests. `eval:collect verify` now scans the whole `fixtures/workspace.json` object with `files[].content` blanked (unknown metadata fields fail closed) and recognizes Windows home paths case-insensitively in `C:\Users`, `C:/Users` and drive-less `\Users\` forms. `security verify --repair-head --confirm` now classifies a crash-torn tail in three states (restore a missing final newline for a complete chain-consistent event, truncate only an incomplete prefix, refuse a complete-but-invalid line with zero bytes), anchors one `security.repaired` per changed tail, reports `tornTails` even on failure, and never reports "nothing written" once ledger bytes changed.
- **The eval v2 gold policy is line-exclusive, and CI runs the fixture.** `manifest.gold.lineStatusPolicy = "line-exclusive"` makes `validateGoldQueries` reject a fixture line labelled both `current` and `stale` across queries (exit 2; a fixture can only opt into per-query labels by declaring `per-query` and documenting why). The `P0-2` retention line is the stale half of its pair, so q021 now targets the current half at `rollout_summaries/s11-final-gate.md:9` and `MEMORY.md:79` is only a stale answer; duplicate-line exemptions narrow to exactly the two canonical flag lines (`pinned: user`, `stale: true` — a non-canonical prefix is evidence and must stay unique), `eval:collect verify` also scans the whole `fixtures/workspace.json` object (every doc's `content` blanked, so unknown/future fields fail closed) besides the concatenated contents, the per-query escape hatch now requires a non-empty `manifest.gold.lineStatusNote` (`manifest.gold.note` is still read as a compatibility alias) and `eval:collect build` preserves the declared policy — writing `lineStatusNote` for a per-query fixture and the legacy `note` for line-exclusive ones, so the committed manifest still rebuilds byte-identically — and `.github/workflows/ci.yml` now runs `eval:collect verify` + `eval:retrieval:v2` next to `eval:lexical` (deterministic, no model, no network).
- **The node smoke covers the planner and snapshot read surfaces.** `bun run smoke:node` now also runs, against a temp store under `node:sqlite`, a focused `planStoreGc` slice (an orphan store with a dead workdir must surface as a `workdir-missing` candidate and the plan must stay a read-only preview) and a `buildSnapshot` slice (summary + handbook round-trip into the manual layer, the static injection preview and the receipt array), so the release gate proves those surfaces on the production driver instead of the bun suite alone. A runtime that cannot load the modules fails the script with the reason printed — there is no silent skip.
- **The release gate runs the deterministic eval chain itself.** `release.yml`'s Full gate now runs `eval:lexical`, `eval:collect verify` and `eval:retrieval:v2` next to `test:coverage` (the same secret-free chain as `ci.yml`/`nightly.yml`), so a tag-triggered release can no longer publish while the v2 fixture privacy scan or a retrieval baseline is red in the parallel CI run; `tests/gates/release-integrity.test.ts` asserts the parity in both directions.

### Fixed

- **The chamber shell resolves each entry's own boot payload.** A chamber page renders N instances in one document, so an instance's webserver index (and its per-process memcurio token) never reaches `globalThis.__MEMCURIO_UI__`; the settings inventory now reads `ctx.chamberBasePath`, fetches the entry's own index through that per-entry proxy when the page carries no payload (memoized per entry, in-flight requests shared, 10s timeout), distinguishes "no payload for this entry" (`unavailable`) from a retryable read failure (`error`), and drops the memo on a 403 so a retry re-reads the index. The live UI transport still requires the page-global payload; moving it to the same per-entry resolution is tracked in `docs/todo.md`. New `tests/client-ui-boot.test.ts` covers parsing/cache/403 invalidation and the settings inventory states.
- **A mid-apply hand edit no longer blocks a store forever.** A content conflict parks the generation instead of leaving a mixed state, and the parked bundle is either converged in-process (roll back the applied side, keep the hand edit) or handed to the operator with `conflicts resolve`; the reverse direction is refused because it would contradict the database marker.
- **A failed provider no longer deletes evidence.** The pre-provider artifact sync publishes only additions/updates: plan-pruned rollout summaries stay on disk until the commit transaction stages them in the prune outbox, and are archived+unlinked only after COMMIT. A run that fails or is aborted leaves the evidence and the diff for the next retry.
- **Retention and the orphan sweep respect handbook citations.** A rollout summary cited by `MEMORY.md` survives the age window even after re-extraction reset its selection flag, and a summary whose citation is the only remaining evidence is not swept as an orphan; the citation parser is shared with provenance validation so the keep-set cannot drift from what the validator accepts.
- **Retention skips instead of deleting when the handbook is unreadable.** An existing `MEMORY.md` that cannot be read in full (oversized hand edit, I/O error) is treated as "citations unknown" and all destructive pruning is skipped for that round with an audit row, instead of looking like "no citations".
- **Rule-only stores no longer deadlock on the ad hoc ceiling.** Remember notes that no longer fit under the hard ceiling are deferred (kept pending) and surfaced in status, so the deterministic provider keeps consolidating other work instead of failing the whole run with `CapacityError` forever.
- **A full `MEMORY.md` produces a repair path, not a silent pause.** Over-hard growth is rejected as `blocked(capacity)` with a repair hint and a six-hour backoff (failure attempts are untouched); once the document is back under the hard limit the backoff and hint clear automatically with `consolidate.capacity_repaired`. Documents above 1 MiB get a one-time `consolidate.oversized` repair hint rather than three opaque failures.
- **A citation to evidence that is being deleted no longer fails the whole run.** A citation to a summary the database tombstoned and this run deletes is dropped from the edit — the citation line, or the whole Task Group when it has no provenance left (ad-hoc groups keep their block) — and audited as `consolidate.citation_dropped`; a citation to an on-disk summary that merely lacks a stage row rescues the file from the deletion set (audited as `citation_rescued`). Citing a file that does not exist at all is still a failed run, because that is a model-output error.
- **Native `read`/`grep`/`cat` hits on `MEMORY.md` count their block provenance.** A native filesystem tool reading the handbook now credits the rollout summaries cited by the Task Group blocks it actually read (same parser as `memory_read`, merged into one usage bump per interaction and deduplicated per rollout), so the selection window sees reuse that arrives through the host's own tools; `memory_summary.md` still counts for nothing.
- **Approval cannot launder consent across note kinds, and ordinary forks are not subagents.** A `once-per-window` grant is reusable only for the exact note kind the host approved; a session counts as a subagent only by the host's `origin`/`delegationDepth` markers (a plain fork is not one). Extraction-skipped subagents no longer enqueue empty session-end jobs or replay tool evidence, and blocked/degraded memory reads no longer inflate usage telemetry.
- **The entry-side retention prune runs behind crash recovery and inside the workspace write lease.** When a generation is still pending, the entry point first attempts recovery under the lease; if the store is still not safe it skips that round's destructive prune (audited, de-duplicated) instead of deleting evidence a half-applied rollback still needs. The prune itself now holds the workspace write lease, and another process holding it skips the round (audited once) instead of pruning unlocked.
- **A v12 self-heal no longer races the migration lock.** An already-v12 store that lost `memory_blocks`/`memory_block_sources`/`memory_fts` (downgrade, manual DROP) used to recompute the missing set outside any transaction and rebuild without the cross-process lock, so two opening processes could each clear the derived meta and race the DDL. The additive repair now takes the same `state/migration.lock` as the v11→v12 migration, re-reads `schema_version` and recomputes the missing set inside one `BEGIN IMMEDIATE` (only the winner clears `memory_blocks_content_hash`/`memory_blocks_synced_at`/`memory_fts_meta` and recreates the objects; a waiter that observes a completed repair opens no transaction and only re-runs the idempotent `CREATE ... IF NOT EXISTS` DDL, clearing no derived meta and auditing nothing), records one bounded `migration.v12_repair` audit row naming the recreated objects and the lock, and writes no rollback snapshot. The lock-free object pre-filter cannot reopen the old window either: if the authoritative probe inside `migrateSchema` finds an object missing while the pass holds no lock (an external concurrent `DROP` landed after the pre-filter), it raises an internal sentinel before `BEGIN` and `migrateStore` re-runs the whole pass under `state/migration.lock` (the re-run re-reads the version, so a winner's repair no-ops), which means no repair path exists without the lock and the audit's `lock=` claim is true by construction; an `@internal` `migrationTestSeam` (not on the `api.ts` surface) injects that drop for the regression test. A healthy v12 open still takes no lock and creates no `state/`.
- **A healthy open no longer takes the write lock.** `addMissingColumns` used to open `BEGIN IMMEDIATE` on every store open even when every v12 column already existed, so a live writer made every open spend the full 20s busy budget and the failed-migration audit added a second one — read faces degraded after ~40s and the synchronous SQLite wait stalled the host event loop. The repair now runs a read-only `PRAGMA table_info` precheck and returns without a transaction when nothing is missing (a genuinely missing column still starts the transaction and re-reads the schema inside it, so the concurrent first-open duplicate-column semantics are unchanged), and a busy-class migration failure skips its `migration.failed` audit row instead of paying a second budget for a retryable open (the open still aborts, the store stays at its previous version, and non-busy failures still audit).
- **The lease fence and the structural read guard match their contracts.** `consolidationLeaseOwner` no longer throws a `TypeError` when there is no lease row (bun:sqlite's `get()` returns `null` there while node:sqlite returns `undefined`; it is null-safe now and both return `undefined`). The read-face structural guard also relabeled an errno raised on a caller-named path as a store fault (a read of `MEMORY.md/nested` answered degraded `ENOTDIR` instead of the caller's error); the errno and message branches now share the same "managed documents only" rule, so caller paths keep their descriptive error while `MEMORY.md`/`memory_summary.md` themselves still degrade.
- **The opt-in FTS5 backend stays inside the budget it promised.** The candidate ceiling is probed by the same single `LIMIT MAX+1` MATCH the answer needs (an over-ceiling match falls back to lexical, an exact-ceiling match still answers from the index, and the second full `count(*) MATCH` is gone), and the post-MATCH fetch/re-rank phase now obeys the caller's `maxScanMs` wall clock sampled every 256 rows: an over-budget re-rank falls back and audits `search.backend_fallback` instead of returning a partial candidate set.
- **A lexical search no longer creates the derived index.** On a store without `index.sqlite` the pending-note lookup answers empty without opening or migrating the index (the default search path used to create and migrate it), so search stays a pure read; an existing store still serves unapplied notes.
- **Injection scans and redacts only the window it injects.** The summary is fitted to the inject budget (middle truncation keeps head and tail) before `sanitizeForInjection`/`redactSecrets`, so a hand-edited ~1 MiB summary no longer pays a whole-document scan/redact on every pre-step or `memory_context` call; promptware in the omitted middle cannot block the block because it never reaches the model, while promptware inside the injected window still blanks the whole block with one `warn.promptware` audit.

### Upgrade notes

- **Memory data migrates to schema v12 on first open.** v12 adds `memory_blocks`/`memory_block_sources`/`memory_fts` and three `ad_hoc_notes` columns. A v11 store is copied whole to `state/snap/pre-v12-<stamp>.sqlite` (newest 3 kept) before any v12 object is created, under `state/migration.lock`; the schema switch and `schema_version=12` then run in one transaction. A failed snapshot or DDL aborts the open — the store keeps v11 and an older build can still open it. Rolling back after a successful migration also works (unknown tables/columns are ignored), but the block mirror, FTS index and note revocations stop being maintained; re-upgrading heals missing v12 objects under the same `state/migration.lock` (one bounded `migration.v12_repair` audit row, no new snapshot).
- Back up `memory/`, `index.sqlite`, `config.json`, `state/history/`, `state/pruned/`, `state/snap/`, `state/security/` and its `state/security-head.json` head checkpoint before the first run on the new build; the last five hold the only revertible copies of overwritten documents, pruned evidence, the pre-migration database image and the append-only security ledger (the head is what lets `security verify` detect a trimmed tail or deleted month file).
- `searchBackend` defaults to `lexical`, so an existing deployment searches exactly as before; `fts5` is opt-in and builds/refreshes the derived index on the next search (and after workspace changes). Index failures fall back to lexical and are audited, so enabling it cannot break search.
- Three profile settings default to the previous behavior (`writeApproval: once-per-window`, `subagentExtraction: keep`, `searchBackend: lexical`), so an existing deployment behaves as before until it opts in. All are hot-reloadable (panel or profile patch).
- A revoked ad-hoc note is permanent: the row and file are kept as evidence but the note is never merged, and an **applied** note cannot be revoked — remove committed memory through the existing forget/purge path instead.

## [0.0.14] - 2026-11-14

### Changed

- **The node smoke script races two processes on one store.** `bun run smoke:node` now spawns two node children that hand off through ready/go files and write ad-hoc notes into the same store, asserting that both wrote every note with no failures. The release gate therefore exercises the production `node:sqlite` connection bootstrap/retry path across processes instead of only in one process.
- **The development host line is DSH `0.2.2-rc.3`.** All 25 pinned `@deepseek-ai/dsh-*` devDependencies move to that release and the Cordis ecosystem moves with them (`cordis ~4.1.0`, `cordis-plugin-loader ~1.1.0`, `schemastery ~3.19.0` as the runtime dependency); every symbol this plugin imports stays compatible with rc.2/rc.3. The lockfile is regenerated from scratch because an incremental `bun install` keeps the stale Cordis peer closure.
- **The compatibility matrix samples only the latest supported host.** `SUPPORTED_HOSTS` and the CI matrix collapse to `0.2.2-rc.3` (the peer floor and the only matrix-sampled line), so the release gate boots that host alone.

### Removed

- **The custom "memory injection" chat row is gone; the host renders the injection.** Since DSH `0.2.2-rc.2` the host projects every appended non-user `user/message` as a visible context row (`isVisibleChatNode` no longer filters ordinary `context` nodes), so the plugin's own `memcurio-injection` node definition and keyed cell would render a duplicate row next to the host's. The lane, its module and its tests are removed; the durable source kind stays, and the host row labels itself `memcurio` with the model-facing text as its body. **Breaking:** the 6 dsh-* peers move to `^0.2.2-rc.3`, so the installable host set is `>=0.2.2-rc.3 <0.3.0-0` and older hosts reject the package at `dsh plugin add` time.

### Fixed

- **Schema setup retries the same busy window as the connection bootstrap.** `Index.create` runs the idempotent base schema + migrations as the first writes on a fresh connection, and another process's WAL recovery can still outlive the open: those statements now share the bounded busy retry, while an ordinary lock wait (which already spent the 20 s busy budget) still propagates. Read-only connections stay deliberately pragma-free: they never switch journal modes and WAL readers do not contend with the writer lock, so a busy budget there would only turn a fast failure into a long synchronous wait.
- **Two processes can open the same store without a spurious `SQLITE_BUSY`.** A writable connection switched `journal_mode = WAL` before installing `busy_timeout`, and the WAL switch/recovery is the first statement that can need the store lock: when a second process owned the store (a gateway host plus a CLI/tool, or two hosts sharing `DSH_HOME`), a connection open could fail with `database is locked` before any busy handler existed. The handler is now installed first, and the bootstrap statements retry busy-class failures inside one wall-clock budget because SQLite deliberately bypasses the busy handler for `SQLITE_BUSY_RECOVERY`/`SQLITE_BUSY_SNAPSHOT` (another process recovering or checkpointing the WAL); an ordinary lock wait that already spent the 20 s busy budget aborts immediately instead of re-arming another full wait, and node's extended busy codes (recovery 261 / snapshot 517) are classified by their primary code. Two processes writing ad-hoc notes together failed 17 of 96 writes on the old shape; changing only the pragma order still raced 4 times in an amplified four-writer probe (0 of 320 after the retry), and a connection whose bootstrap still fails is closed before the error escapes. Read-only connections still skip the write pragmas, and a non-busy setup error still propagates immediately.
- **The post-open permission checkpoint is best-effort again.** `openDb` merges the WAL into the 0600 main file for permission hygiene; once the write connection carries a 20 s busy budget it would inherit it, so a live cross-process reader could stall the event loop for the full budget. The checkpoint now runs under a 100 ms budget and restores the write budget on every path (a busy checkpoint normally returns a `busy` row instead of throwing; the catch only covers drivers that throw). `tests/sqlite.test.ts` pins the pragma order, busy classification, the retry budget and the checkpoint restore; `tests/sqlite-open-busy.test.ts` runs the two-process failure mode end to end through a ready/go handshake.

### Upgrade notes

- Upgrade the DSH host to `0.2.2-rc.3` (or a later version below 0.3.0) before installing this package; the host-first order is required, and installing 0.0.13 on the new host is safe in the meantime. Until this package is upgraded, keeping 0.0.13 on the rc.3 host renders every injection twice (the host context row plus 0.0.13's custom row); installing 0.0.14 restores a single row (visual only, the session log is unchanged).
- Old sessions will show previously hidden durable memory-injection messages as host context rows after the host upgrade (the log is unchanged). Legacy sources written before 0.1.7 keep the retired `kind: "plugin"` and therefore label as `plugin` in the host row.
- No memory data migration: stores, `memory/*.md` and `index.sqlite` are untouched by the upgrade; roll the host and the plugin back as a pair.

## [0.0.13] - 2026-11-06

### Changed

- **The compatibility matrix samples DSH `0.2.2-rc.1`.** The release-candidate line deployments run joins `SUPPORTED_HOSTS`, the CI matrix and the release gate next to the peer floor and the `0.2.2-alpha.3` sample, so the packed plugin is install/compose/boot-probed on the line this release is deployed against.

### Fixed

- **The Memory settings page is no longer blank.** Since 0.0.9 the workspace control rode in the settings registration's inject face as a nested value: `workspace: { useWorkspace: <observable source> }`. The DSH slot renderer binds only the registration's TOP-LEVEL `hooks` compartment into `use<Name>` props, so the nested source reached the section verbatim; the component called a bare `{ getSnapshot, subscribe }` object as a hook (`TypeError: props.seat.useWorkspace is not a function`) and the slot error boundary replaced the whole memcurio section with an empty node — Settings → 记忆 showed a blank panel. The source now lives in `hooks.workspace` (bound to `useWorkspace`) and the workspace model rides as a plain prop; a panel-level regression test mounts the seat and asserts the workspace block renders, and a real-renderer contract test drives the shipped registration through the published `dsh-client-ui-renderer` slot machinery so a regression to the nested shape fails on the slot boundary.
- **The settings-nav book mark matches the 0.2.2 host row shape.** The 0.2.2-rc.1 settings shell wraps a nav row's glyph in the row's icon span, so the old `:scope > svg` probe never tagged the Memcurio row and the stylesheet never hid the fallback gear glyph. The probe now accepts the glyph anywhere inside the row (still requiring our exact nav label), and the mask rule hides the shell glyph wherever it sits.

## [0.0.12] - 2026-11-04

### Changed

- **The development host line is DSH `0.2.2-alpha.3`.** All 24 pinned `@deepseek-ai/dsh-*` devDependencies move to that release and the Cordis ecosystem moves with them (`cordis ~4.0.6-alpha.2`, `cordis-plugin-loader ~1.0.7-alpha.2`, `schemastery ~3.18.6-alpha.2`). The loader pin is part of the change, not a detail: a tree left on `1.0.7-alpha.1` fails inside the test host with `this.entry` on a null receiver, which reads like a plugin bug instead of the dependency mismatch it is. `@biomejs/biome` is pinned to `2.5.12` because `2.5.15` and later reject the commented `biome.json` (2.5.12–2.5.14 parse it).
- **The compatibility matrix samples the current lines**: `0.2.0-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.5`, `0.2.2-alpha.3` (`0.2.1-rc.5` is the current `latest`; its host code is identical to `rc.4`, which the matrix sampled before — three client bundles differ in size only).

### Fixed

- **The cross-field route rule survives the Cordis config-dispatch change.** DSH `0.2.2-alpha.3` ships Cordis `4.0.6-alpha.2`, whose `internal/config` waterfall calls listeners as `(ownerFiber, next)` with no receiver (`this` is null), replacing the `(raw, next)`-with-`this`-as-owner shape. The previous listener read the candidate from the first argument and the owner from `this`, so on that line the rule never ran: the settings editor's pre-write `fiber.resolveConfig()` accepted a lone `provider` (or `model`) half, a volatile update committed it to the running config, and the refusal the plugin documents happened nowhere. The listener now takes the candidate from the continuation and decides ownership by identity (the argument list contains this fiber, or `this` is this fiber), so both published shapes refuse the half; a mutant that drops the owner test is still caught.
- **The pair rule judges presence, not string-ness.** The guard runs before the loader interpolates `!!js` expressions, so a candidate that kept an expression `provider` and cleared `model` looked half-absent to a string-only rule and was accepted (the legitimate "expression provider plus plain model" was refused for the same reason). A half now counts as set unless it is `undefined`, `null` or an absent key, and a non-string half is left to the schema; `tests/loader-config.test.ts` covers both directions.
- **A config object cannot impersonate the owner.** Ownership used to be duck-typed (`uid: number` plus `ctx: object`), so a profile carrying those keys skipped the rule entirely on the older dispatch shape. It is now identity-only, with a regression case for the impersonating candidate.
- **An unknown dispatch shape fails loudly.** A dispatch without a continuation used to veto the resolution silently; the guard now throws, and `scripts/probe-guard-contract.mjs` pins the contract on every matrix host.
- **A refused write names its recovery path.** The Loader reports a refused volatile write as success and keeps the rejected value in the profile entry, so the failure surfaced at the next activation as a bare pair-rule error; it now says where the value lives and how to clear it.
- **The compatibility probe refuses to validate an artifact it did not pack.** A warm bun cache can serve an older tarball for the same name@version (it did during this work), so the probe now compares the installed module against the tree on disk before the host assertions.
- **The guard is covered through the real seam.** `tests/loader-config.test.ts` drove a hand-built `waterfall(thisArg, "internal/config", …)` call that only the older convention reaches — on the line it was written for it stayed green while the production path was dead. It now drives `fiber.resolveConfig()` (the edit-time gate) and a Loader update, asserting that a refused candidate never reaches the running config, and reads the running config through `effectiveConfig` so the `Fiber.config` semantics flip is covered too.

## [0.0.11] - 2026-11-01

### Changed

- **memory_summary.md is a budgeted contract, not a free-form digest.** The injected summary has a hard token budget (injection budget minus the 42-token framing; 2,458 by default) and one contract evaluation shared by every gate: an exact `v1` first line, the four sections outside fenced code, no concrete `rollout_summaries/<file>.md` pointer, and the body inside the budget. The tool gate stages the losslessly repaired text and rejects only what a model must fix; the pre-commit gate validates the effective workspace file, so an untouched legacy summary is repaired and committed instead of failing the run; the routing index is budget-rendered with exact anchors (a name too long to fit loses its anchor rather than emitting an unsearchable key) and a model-written topic index is preserved.
- **Phase-2 no longer dies on the request-size ceiling.** When the transcript crosses the 2.5 MB ceiling the loop drops the oldest tool exchanges and keeps going; a store whose workspace had outgrown the ceiling (the live store: 2,573,289 bytes) otherwise failed every run with `INPUT_BUDGET_EXCEEDED`.
- **Scheduled prompts state the contract.** Phase-1 says "task history, not a user profile" and keeps only durable steps; Phase-2 states the concrete violation when the current summary is invalid, so a forced repair run knows what to fix.

### Fixed

- **The deterministic writer never fails on a summary it cannot repair.** The rule provider is exempt by capability, not by violation code: an unresolved rollout pointer or an over-budget body is audited (`summary_unresolved(...)` in `consolidate.done`) and the store keeps consolidating; its structural repairs persist on the next run, and a handbook with no summary is initialized instead of being treated as a no-op.
- **The failure pause engages, is bounded and is visible.** The counter resets only for input newer than the last failure, pauses after 3 failures with no new input, audits `consolidate.auto_exhausted` once, and allows one probe after 6 hours (`consolidate.auto_reprobe`) so a manual repair or a new build is not blocked by hand-editing store meta. `consolidation()` and `integrationStatus` report `paused`; a successful run clears the flag.
- **A failing Phase-2 no longer pins every turn/end on the same run.** The automatic trigger reads its own failure counter (previously written but never read); one deterministic failure, a 25-step loop or an oversized request used to retry forever.

### Upgrade notes

- The first consolidation after upgrading may rewrite `memory_summary.md`: a legacy file is repaired in place (header/sections only, no content dropped) and a model route may be asked to fit it into the budget. Stores without a model route keep consolidating; an over-budget or pointer-bearing summary is audited (`summary_unresolved`) instead of failing. Back up `memory/memory_summary.md` (and `.baseline/memory_summary.md`) before the first run if the file matters.
- A store that was previously stuck in a failure loop may show `paused` until the next input or until the 6-hour probe; no store meta editing is required.
- Blocks are never deleted for looking stale: only blocks whose rollout evidence is gone are removed (a raw input that returns in a later batch would re-create them).

### Notes

- Prompt-only expectations (no status/date/version lines, topic-style routing labels, "only what happened belongs in the rollout summary") are contracts on the model, not machine gates; only the four structural rules and the budget are enforced.

## [0.0.10] - 2026-11-01

### Changed

- **Store reclamation is on by default.** A built-in profile now uses storeRetentionDays=0.5 (12 hours), storeEmptyStoreHours=3, storeTrashDays=7 and storeGcScope=all. An explicit 0 disables the orphan or empty tier; explicit-off workspaces, live sessions/leases, global shared stores and no-cwd remain protected. This reverses 0.0.9's opt-in default; set 0 before starting if a profile must not reclaim.

### Upgrade notes

- On the first start after upgrading, orphan stores whose workspace path is gone and whose last activity is older than 12 hours may be quarantined; empty stores older than 3 hours may be quarantined. Both stay restorable in trash for 7 days. Set storeRetentionDays: 0 and storeEmptyStoreHours: 0 to keep 0.0.9's opt-in behavior.

## [0.0.9] - 2026-10-31

### Added

- **Per-workspace memory switches.** `defaultWorkspaceEnabled` and a canonical-path `workspaceOverrides` document let Settings → Memory → Workspaces turn memory on or off for one workspace. A disabled workspace creates no store, injects no summary or read-path guide, hides the seven native tools from that agent (with a handler backstop), skips event/telemetry collection and Phase 1/2, passes the store over in the dormant sweep, and answers `/memcurio/snapshot` with 404 `memory-disabled`. Existing memories are kept; an explicit disable requires an explicit override to re-enable, while a global default-off window can be re-enabled normally. Both start at the current session sequence without replaying seed history, including pre-disable history (durable `disabled`/`defaultOff` fences in `state/workspace-gates.json` survive restarts; a deleted path without an explicit override fails closed). Explicit `enabled:false` stores are added to the GC protected roots. `no-cwd` is a shared bucket and is off by default. The Settings block is metadata-only through `GET /memcurio/workspaces`; it never reads memory content.
- **Adapter pause/resume.** `MemcurioAdapter.pause()` stops retry timers and autonomous drains without disposing, and `processExtractionQueue`/`stageSession` check the gate before staging or completing so a provider that returns after a disable cannot write memory.
- **Additive `isPaused` API.** `integrationSearch/List/Read/Remember/Cite` accept an optional `isPaused` predicate; existing signatures are unchanged.

### Fixed (core)

- **Byte caps are encoder-exact.** Extraction fields, the consolidation prompt clamp, the workspace diff render and the workspace write guard all use one UTF-8 encoder-based counter and clip; a lone surrogate is counted as the three bytes the encoder writes, so a 200 KB cap can no longer accept a 273 KB field or let a write produce a file the read path refuses.
- **Extraction fields clip in linear time.** The old trim-one-unit loop re-encoded the remaining string each iteration (O(n²), ~2.6 s for 500 KB); a byte-aware bisection clips the same payload in ~133 ms without splitting surrogate pairs.

### Fixed (workspace gate)

- **Reopening a workspace from the panel now works.** Turning a workspace on writes an explicit enabled:true instead of an unset; the ever-disabled fence (and no-cwd's own default) can only be reopened by an explicit enable, so the panel no longer paints "On" while the runtime stays off. Undo writes the previous value explicitly for the same reason; reset-all keeps fenced workspaces honestly off.
- **The panel paints the host's effective state.** GET /memcurio/workspaces now returns enabled including the ever-disabled fence plus followsDefault/fenced/truncated; policy, override and fence are evaluated with the same canonical+original lookup keys as the runtime (a fence recorded on a symlink's spelling stays visible after retarget); no-cwd rows show Off even when the global default is on, and the 500-row cap sorts before truncating. Reset-all reloads the inventory before painting, so a default-off workspace no longer looks On while the runtime is Off.
- **One shared write gate.** The staged form, the instant switch and the workspace toggles now serialize on the controller; a second writer returns errNotReady instead of losing the config-form fold and reporting a false refusal.
- **An unreadable workspace-gates.json only suppresses replay.** It no longer disables every workspace without an override, and a corrupt marker is still never overwritten with an empty document.
- **A fenced session no longer re-injects its summary.** The once-per-window latch is recomputed from seed events on re-enable (and reset by compaction/end) without replaying evidence.
- **Symlinked workspaces are keyed by their canonical target.** A legacy store is reused only when state/origin.json carries a live witness (first adoption) for the same canonical path, or a backfilled origin on a non-symlink spelling; backfill never certifies a symlink's later target, the first witness is never rewritten, and a dangling target cannot become proof. global scope keeps sharing one store without a canonical fence. Retargeting a link can no longer read another workspace's memory. Disabled sessions no longer refresh a store lease, and planStoreGc already skips stores without origin.

### Changed

- **The controller's legacy write API is gone.** `save/reset/resetAll/saveRoute/resetRoute`, the global `busy/errorCode` face fields and the legacy tests were removed; the instant switch and the staged form now drive only `writeField`/`unsetField`/`writeOps`, so route pairing and reset semantics have one implementation. The settings section was split into `chrome.tsx` and `fields.tsx` for reviewability.

- **The settings panel is now a two-zone settings surface.** The memory
  injection switch applies immediately (optimistic paint, per-field pending,
  5s undo, verified rollback); budget, storage scope, memory-processing model
  and register-tools form one staged configuration zone with a single Save,
  per-field "changed / reset", one atomic `mutate` carrying the captured
  revision, preserved drafts on refusal/conflict, and a footer status area.
  A successful instant switch rebases the staged form's revision fence, and
  the two zones never commit concurrently (the switch is disabled while the
  form saves, Save while the switch is pending), so editing the switch before
  saving a draft cannot create a self-inflicted conflict. Leaving the
  configuration page (switching sections or closing Settings) discards staged
  drafts, matching the visible copy under the zone label and the official
  form's unmount contract. A save already in flight is allowed to settle:
  success clears the draft, failure keeps it and the error for the next open.
- **A conflict is recoverable, and resetting a lower-layer field is not
  reported as a failure.** A conflicted Save advances the staged form's fence
  to the latest revision, so the preserved draft can be saved again (or
  discarded with the inline "Discard draft" action). The Host rewrites an
  unset of a field supplied by a lower layer into an equal set of the
  inherited value (dsh-settings README:74); the client now accepts that
  outcome and treats a user value equal to the decoded base as "not overridden",
  so `scope`/`injectContext`/`registerTools` resets no longer show a false
  failure or a permanent Changed badge.
- **Save remains clickable on an invalid form.** Clicking it expands the
  advanced section and focuses the first invalid field without writing the
  Host; the field errors, not a disabled button, are the signal. The switch
  error now has its own `aria-describedby` id, the visible switch label
  toggles the control, the form has an accessible name, the token unit is in
  the budget field's description, and focus returns to the footer status when
  a save settles.
- **The config zone renders its "leaving this page discards drafts" hint** and
  the budget hint names the relevant memory store rather than claiming a
  global default; the scope hint keeps the "existing memories are not moved"
  caveat. Provider/model is edited as either the inherited default (the copy
  follows the session, or the deployment default when the deployment pins a
  pair) or a fixed pair, and a fixed pair is always written atomically.
  Register-tools is a checkbox with a restart tag
  instead of a switch. Advanced fields are collapsed by default and surface
  their changed/unsaved/invalid counts.
- **Status and errors are no longer colour-only.** The header uses a text
  status chip (injection on/off, saving, failed, read-only, unavailable); field
  errors sit under their field with `aria-describedby`; the footer announces
  saved/unsaved/failed/conflict; focus moves to the first invalid field; the
  advanced panel and all inputs carry their labels/ARIA wiring.
- **The budget hint reflects the relevant memory store's configuration.** The
  panel no longer presents the engine's 2500 fallback as a global default: it
  says empty uses the relevant memory store's `<store>/config.json`
  `budget.maxInjectTokens` (built-in 2500), and a deployment base value is
  shown as such. Clearing a non-overridden budget restores the effective value
  instead of leaving a blank invalid-looking field.
- **The settings bundle now uses JSX and the seeded `react/jsx-runtime`.**
  `lib/client.js` still requires only platform seed modules
  (`react`, `react/jsx-runtime`); the panel is split into typed components and
  two framework-free models (`SettingsFormModel`, `InjectionSwitchModel`).

### Fixed (settings panel)

- **A write can no longer freeze the panel.** Every transport write has a
  15 s deadline: a settings RPC that never settles now answers `errTimeout`,
  resets the pending/saving state and keeps the draft, instead of leaving Save
  disabled (and the panel still locked after reopening) until a page reload.
  A late answer is ignored; retrying fences against the newer revision and
  reports a conflict rather than overwriting.
- **A draft typed back to the effective value releases the revision fence.**
  The fence is captured per pending operation, so an abandoned edit no longer
  makes the next, unrelated Save look stale and report a false conflict.
- **A refusal that the Host already landed settles instead of dead-ending.**
  When the read-back fails but nothing is left to write, the form reports
  "Saved" (the Host already holds those values) instead of showing "Save
  again" with Save disabled and only "Discard" as an exit.
- **The instant switch and the staged form no longer show contradictory
  errors.** A successful save clears the switch's stale failure copy, so
  "Save failed" and "Saved" cannot sit on screen together.
- **The settings-nav mark no longer depends on render order.** If the
  settings.action seat commits before the dialog's nav, a short-lived waiter
  marks the row as soon as the nav appears and hands over to the dialog-scoped
  observer (which still restores the tag when the shell rebuilds the row).
- **The bulk reset no longer claims to clear hidden lifecycle overrides.**
  `storeRetentionDays` / `storeTrashDays` are volatile but deliberately not
  rendered; the panel now reports them via `hiddenOverridden` and the bulk
  action is "Reset configuration defaults", covering only the five form
  setting keys (budget, scope, provider, model, tools) and not the instant
  injection switch. The old "reset all overrides" wording was false when either hidden
  key was overridden.
- **The settings-nav observer no longer watches document.body or listens to
  every click/keydown.** The probe observes only the settings dialog's nav, so
  chat streaming and composer typing no longer schedule page-wide marking
  work.

### Upgrade notes

- **`no-cwd` sessions are off by default.** v0.0.8 kept a shared memory bucket for sessions without `header.cwd`; v0.0.9 gates it off unless explicitly enabled with `workspaceOverrides: { "no-cwd": { enabled: true } }`.
- **Symlinked workspaces use the canonical store key.** A legacy store without a live provenance witness is not adopted automatically: its files stay on disk, but the session uses the canonical store instead. Inspect `<store>/state/origin.json` (`source: live|backfill`; a missing field is the old format).
- **An explicit off leaves a durable fence.** After the first explicit disable, removing the override keeps the workspace off; one explicit `enabled:true` is required to reopen it (path deletion/symlink renames must not fall back to default-on).

## [0.0.8] - 2026-10-28

### Added

- **`memory_read` returns `nextLineOffset` when a read is truncated** (line or
  token cap). Pass it back as `lineOffset` to continue without overlap; when it
  equals the requested offset the single line exceeds `maxTokens` and the cap
  must be raised. The tool description and `docs/contract.md` document the
  continuation contract.

### Changed

- **Aligned development tooling to DSH `0.2.2-alpha.2`.** Every
  `@deepseek-ai/dsh-*` devDependency pin moved together; `@deepseek-ai/cordis`
  follows `~4.0.6-alpha.1`. The packaged manifest's only dependency change is
  the `@deepseek-ai/schemastery` range
  (`~3.18.6-alpha.1`): on 0.2.2+ the config schema shares the host's copy; on
  rc.x profiles a nested copy remains; the host recognizes schemastery schemas
  structurally (`Symbol.for("schemastery")` + `meta`/`type`) and rebuilds form
  schemas from `toJSON()`, so the second copy is inert.
- **The test host now composes a tool executor.** 0.2.2-alpha.2 moves tool
  execution out of `dsh-tools` into a plugin (`dsh-base` mounts
  `dsh-tool-executor-native`), and prompt assembly asks that executor for
  tool schemas. `tests/support/host.ts` composes the production-shaped host
  and `executeOne()` wraps the batch API, so tool tests still assert one call
  at a time.
- **CI and the release gate probe the supported host matrix.** The probe
  installs the packed tarball into isolated profiles for the peer floor plus
  one sample per published line (`0.2.0-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.4`,
  `0.2.2-alpha.2`), composes the bundle, boots the web host and asserts the
  mounted surface: the plugin's forbidden body, HEAD 405, a valid-token
  snapshot dispatch (404 `unknown-session`), the served client bundle and an
  unknown route 404. The release job runs the same matrix before any Release
  mutation.

### Fixed

- **`compaction/prune` tags only evidence-bearing sequences.** The engine now
  reports whether `messageRemoved` actually dropped a part, and the plugin tags
  the bridge's prune row with just those seqs; tool-result/annotation prunes no
  longer surface as memory-evidence prunes.

### Security

- **The injected memory block is framed by a per-injection nonce and a
  data-only warning.** Model-authored memory can no longer close the
  `>>>MEMORY_SUMMARY` boundary early (the close carries an unpredictable
  nonce), and the block states explicitly that its contents are data, not
  instructions.

## [0.0.7] - 2026-10-27

### Changed

- Consolidation prompts address task groups by their exact name in the summary
  index, and rollout provenance stays task-local (a task no longer cites another
  task's rollout files).
- A queue with no token write for seven days no longer blocks an orphan's
  reclamation; every enqueue primitive (including queueExtraction) moves the
  dirty token; ghost directories left by a late settle move under .stale/ and
  expire after 30 days; the GC purges inherited trash once, 60 seconds after
  apply; audit.jsonl rotates at 1 MiB to audit.jsonl.1 and the reader follows
  the rotation.
- The reclamation inventory is visible while both switches are off, and purge
  stays independent of retention; restore takes the lifecycle lock, requires a
  database that passes quick_check, and refuses a partially deleted copy
  instead of auditing it as success.
- The dormant sweep now fires on the transition to a known worker route instead of on every session creation, and the policy-rejected dead-letter requeue is one-shot per store (a store that keeps failing no longer revives every cycle).

### Added

- **Store lifecycle: token-driven sweep and optional reclamation.** Every
  durable checkpoint publishes a dirty token (state/activity) after its
  transaction commits, and the dormant sweep settles it (state/swept) only
  after a drain proves the queue empty. A store is now opened only when the two
  tokens differ, so an orphaned workspace is visited once instead of every
  sweep; a failed token write leaves state/activity-failed, which keeps the
  store dirty until a later empty drain clears it. Each plugin start still runs
  one bounded full pass that ignores the tokens, covering a crash between a
  commit and its token write.
- **storeRetentionDays / storeTrashDays settings** (volatile). Reclamation is
  off by default (0); when enabled it quarantines a store whose recorded
  workspace path is gone, whose last activity is older than the threshold,
  whose tokens are settled and whose queue/lease check is clean, moving it into
  dsh/.trash/ behind a tombstone so a recreated workspace restores its memory
  instead of starting empty. A second tier reclaims stores that never produced
  any memory content once storeEmptyStoreHours is set (default 0 = off).
  Orphan moves require two independent passes, a fresh session lease in any
  process blocks them, and conflicted trash entries expire after twice the
  trash window. dsh/.gc/audit.jsonl records plan snapshots (when candidates exist), quarantine, rollback,
  purge and restore.
- **integrationStoreGcPlan / integrationStoreGcRestore / integrationLifecycleAudit** operator API for a
  read-only reclamation inventory, a manual restore and the lifecycle audit.
- **storeGcScope / storeEmptyStoreHours** profile keys: keep reclamation inside
  the worktrees tree (default) or allow it everywhere; empty-store reclamation
  is its own switch, off by default.

## [0.0.6] - 2026-10-19

### Changed

- **Aligned to DSH `0.2.1-rc.2`**: every `@deepseek-ai/dsh-*` devDependency
  pin moved together, `@deepseek-ai/cordis` / `cordis-plugin-loader` follow the
  platform's `4.0.5` / `1.0.6`, and `@deepseek-ai/dsh-invariants` is dropped —
  upstream stopped publishing it with the 0.2.1 line (the eleven packages that
  shipped an `./invariant` companion dropped those entry points with it) and
  this package only ever listed it as a devDependency. The peer range stays
  `^0.2.0-rc.1`: the runtime compatibility gate still accepts
  `>=0.2.0-rc.1 <0.3.0-0`.

### Fixed

- **The settings panel no longer requires a snapshot field the 0.2.1 Host
  removed**: `ConfigFormSnapshot.mode` (process-local settings for a remote
  browser) is modelled as an optional legacy signal, so the 0.2.0 line keeps
  reporting those clients as read-only instead of unexposed, while a 0.2.1
  Host — which decides availability apart from writability — renders
  `unavailable` and never paints a ready dot for an unexposed namespace.
- **The compatibility contract test follows the reworked gate**: the 0.2.1
  line renames `evaluatePluginCompatibility`'s rejection payload from `peers`
  to `requirements`; the test reads whichever shape the installed gate
  exposes and pins the same six unmet peers either way.
- **An unexposed namespace has its own state**: the panel paints a hollow dot
  (with the namespace copy) instead of borrowing the read-only grey, a failed
  write names the failure in the dot's tooltip, and loading / read-only /
  unexposed / error / in-flight states are each covered by a panel test.

## [0.0.5] - 2026-10-11

### Fixed

- **Phase-2 input is bounded (no more megabyte prompts)**: the workspace diff is
  no longer inlined into the consolidation system prompt. It is rendered into a
  virtual `phase2_workspace_diff.md` (4 MiB cap with an explicit truncation
  marker) that the agent reads through `read_file` — which is now paged
  (`offset`/`limit`, 20 KB default, 200 KB cap). Pending notes and extension
  instructions stay inline but are byte-capped, and the assembled prompt has a
  hard ceiling (`pipeline.consolidatePromptBudgetBytes`, default 512 KB; a run
  that exceeds it fails with `INPUT_BUDGET_EXCEEDED` instead of sending the
  prompt). This removes the deterministic "1.55 MB prompt / 120 s timeout"
  livelock for stores with large backlogs.
- **Phase-2 scheduling is demand-driven**: the dormant-store sweep and the
  detached 1 h retry timer no longer run consolidation. `turn/end` and the first
  live session of a store are the only triggers, so an idle process issues zero
  model calls; pending volume no longer bypasses the 6 h success cooldown
  (`consolidation_auto_retry_at` gates the next attempt 1 h after a failure).
- **Worker time and abort semantics**: the hardcoded 120 s per-call wall clock is
  removed. The host idle watchdog bounds a stalled stream, a 30-minute
  `consolidateRunBudgetMs` bounds one run, and transient provider failures get
  two bounded transport retries with jitter. Failures are now classified
  (aborted / timeout / provider / unknown) and caller or host aborts never arm
  the failure backoff; the same classification keeps session-retire aborts from
  consuming extraction attempts (released, not failed).
- **Extraction retry budget aligned with Codex stage 1**: fixed 1 h retry delay
  with a 3-attempt budget (was 1 s/2 s/4 s/8 s and dead after ~15 s).
- **Operator surfaces**: `memory_status` / the snapshot now expose
  `attempts`, `retryAt` and `lastErrorKind`; dead-lettered extraction jobs can
  be revived through the exported `@memcurio/dsh-plugin/api` entry
  (`integrationRequeueDeadExtractions`, audited as `extract.requeued`).
- **Residual hardening**: a run with changes rejects a `finish` that never read
  the workspace diff (bounded corrective loop), so a blind no-op can no longer
  mark inputs as consumed silently; unconsumed notes keep their urgency on an
  hourly retry gate instead of being stranded for the 6 h cooldown; and a
  per-store `pipeline.workerCallHardCapMs` (default 15 min, retries included)
  bounds a worker stream that keeps trickling without ever going idle.
- **Review hardening (round 3)**: the virtual diff is now an *index* for
  artifact bodies (raw memories and rollout summaries stay on disk and are read
  through the budgeted pager) while editable documents keep their inline diff —
  so a megabyte backlog produces a small, fully readable change list instead of
  a truncated one, and the read budget keeps a reserved share for the files the
  agent must rewrite. The diff header states the paging habit that fits
  `maxAgentSteps`; SQLite-style timestamps are normalized to UTC before note
  freshness comparison; workspace-lease contention is typed like all other
  contention.
- **Review hardening (round 2)**: the virtual diff is capped to what one run's
  read budget can actually read (with a truncation marker and disk-file
  fallback guidance); the request ceiling now counts tool-call arguments and
  host-native replay payloads; single-flight consolidation is store-scoped,
  returns the shared promise, and expires after an hour if a run never settles;
  note freshness compares parsed timestamps (unparseable values count as new);
  internal invariant failures back off six hours; contention is typed instead of
  message-matched; the no-op audit list is pinned by name in tests, and
  `scripts/prepare.mjs` verifies the new `dist/api.*` entry point.
- **Review hardening (round 1)**: abort releases now hand the claim attempt
  back, so repeated retirements cannot dead-letter a rollout; a host-reported
  `ABORTED` without a local abort is a provider failure (backoff applies) and
  429 is transient; a missing route or an input-contention race defers without
  recording a failure; only notes created after the last successful run bypass
  the success cooldown; `read_file` exposes and enforces its `offset`/`limit`
  schema, pages on UTF-8 code-point boundaries, and a 1 MB per-run read budget
  plus a 2.5 MB request ceiling bound the whole transcript.

## [0.0.4] - 2026-09-28

First release since `v0.0.2`: it also carries the changes documented under
`0.0.3` below, which were prepared but never tagged (that section records the
post-`0.0.2` fixes already in this tree).

### Changed

- **Aligned to DSH `0.2.0-rc.1`**: peer ranges moved from `^0.1.7-rc.2` to
  `^0.2.0-rc.1` and every direct `@deepseek-ai/dsh-*` devDependency pin moved
  to `0.2.0-rc.1` together, plus explicit pins for the six packages that only
  arrive through peer closure (`dsh-app-boot`, `dsh-launch-environment`,
  `dsh-package-manifest`, `dsh-ptc-runtime`, `dsh-sandbox`,
  `dsh-sandbox-policy`) — bun's incremental lock update otherwise keeps the
  old versions and `--frozen-lockfile` freezes that stale closure. Every
  `@deepseek-ai/dsh-*` in the lock is now `0.2.0-rc.1`. The runtime's
  compatibility gate compares each `@deepseek-ai/dsh*` peer against the single
  running dsh version, so the runtime and this plugin now move as one pair:
  a `^0.2.0-rc.1` build is rejected on 0.1.7 and a `^0.1.7-rc.2` build is
  rejected (and boot-disabled) on 0.2.x. The DSH release itself is a version
  alignment plus a `dsh-session` crash-recovery refactor: every audited
  package is byte-identical in `lib/` to `0.1.7-rc.2` except `dsh-session`
  (five files) and `dsh-commands` (an event-map member reorder with no
  semantic change); every client bundle is byte-identical; and the only public
  export change is the new `dsh-session` `ToolCallRecovery`; no memcurio
  source change was required. `cordis` stays at `^4.0.4`.

### Fixed

- **The worker replays the host's own assistant message**: the DSH channel
  assembled each reply from individual stream chunks and rebuilt the assistant
  turn from text/reasoning/tool calls alone, dropping the adapter replay
  metadata (`finish.replayState`, which carries the provider thinking
  signature). On a thinking-mode provider the next tool turn then had no
  `reasoning_content` and the upstream rejected it with `400 … The
  reasoning_content in the thinking mode must be passed back to the API`,
  which is why automatic Phase 2 had been failing since 2026-09-24. The
  channel now feeds the raw stream into DSH's own `BlockAssembler` and
  returns the assembled message as an opaque `native` payload
  (`AgentToolReply.native` / `AgentTurnMessage.native`); the core carries it
  back verbatim and `dshWorkerMessage` returns it unchanged, so the adapter
  can restore the real thinking signature. A tool call without a name now
  fails the step loudly instead of being dropped from an otherwise replayed
  turn. Assembly through the host's own assembler also changes a few edge
  behaviors deliberately: text/reasoning follow the closing block rather than
  the delta sum, multiple reasoning blocks are merged, tool calls keep stream
  order, a missing call id becomes `call-<index>`, and a `max-tokens` stop
  drops tool calls (a length-truncated Phase-1 extraction is retried instead
  of dispatching a partial `save_extraction`). Known residual: when an
  adapter's replay envelope does not align with the emitted blocks, DSH's
  assembler drops the whole envelope (no thinking signature, no diagnostic) —
  upstream behavior, not something to paper over with a compat fallback here.

## [0.0.3] - 2026-09-27

### Fixed

- **The worker follows the session's own model route**: `agent/pre-step`
  seeded the worker route from `AgentOptions`, which
  `dsh-agent-default-model` fills with the deployment default (in the web
  profile `deepseek-official`) — it overwrote the route learned from the
  session's `request/header` on every step, so extraction asked for a
  provider the session never used and failed with `no adapter registered for
  provider "deepseek-official"`. The session's logged route now wins — the
  last route event in log order, `model/selection` (the route the next
  request will run under) or `request/header` (the last applied one) — and
  the agent options only seed a route while the session has none.
- **Malformed session events no longer throw inside the plugin**: both route
  readers now take a complete provider/model pair structurally — a
  `request/header` payload that is null, scalar, or missing `header.config`,
  and a `model/selection` without two non-empty strings, are ignored instead
  of raising a TypeError in the synchronous `session/event` listener; the
  adopted-session (seed) route fold gained the regression test it lacked.

## [0.0.2] - 2026-09-27

### Removed

- Repository hygiene: the unused `tests/fixtures.ts` helper, scratch and stale
  verification output (`.dsh-tmp/`, regenerable `.smoke/` artifacts, empty
  placeholder directories), the dead `.gitignore` `/cli` rule, and historical
  round/verification commentary in `docs/` (current contracts and open work
  only, per CONTRIBUTING).

### Fixed

- **Phase 2 no longer quietly produces empty memory**: the plan's artifacts
  (`raw_memories.md` + rollout summaries) are materialized on disk before the
  provider runs — the documented `syncArtifacts` step was never invoked — so
  the agent and the provenance validation share one view and citations of
  freshly staged rollout summaries are accepted instead of rejected as
  "does not exist".
- **The deterministic rule provider ingests real content again**: a
  frontmatter-only fragment no longer becomes a phantom `general` Task Group
  that claimed the row's citation and made the real block be skipped as a
  duplicate. Rule-provider output is a handbook body again, not citation-only
  shells.
- **A failed model consolidation commits nothing**: transient failures
  (abort, invalid edit, input race) no longer fall back to a rule provider that
  consumed the batch into degraded memory and advanced the baseline. The
  workspace diff, the pending notes and the selection survive for the next
  retry under the failure backoff, and the engine arms its own codex-style
  `retry_at` timer (unref'd, cleared by dispose) instead of depending on the
  next host event; the rule provider still runs when no model route is
  available, and a structurally unusable channel (no `agent` method) keeps the
  audited `consolidate.fallback` capability path.
- **A fresh store's guide and summary now arrive together**: the pre-step
  window latch is set only by a non-empty injection, so the `## memory` guide
  no longer appears alone on the step after Phase 2 writes the store's INIT
  `memory_summary.md` while the `MEMORY_SUMMARY` block it promises waits for
  the next context window. The freshly written summary is injected on the next
  step, and a non-empty snapshot still latches the window (one snapshot per
  window).
- **The rc.2 alignment is enforced by the dev tree too**: the exact rc.2 peers
  the dev dependencies require (`dsh-attachment`, `dsh-commands`,
  `dsh-home-paths`, `dsh-scope`, `dsh-session-projection`, `dsh-user-approval`)
  and the Loader used by the new volatile-commit integration test are declared
  explicitly, so `bun test`/`tsc` run against the rc.2 graph instead of
  silently resolving pre-rc.2 copies under hoisting.
- **Resumed pre-0.1.7 sessions keep their tool telemetry**: the seed replay
  reads the call id from the `tool-result` content block when the tool-role
  message carries none, matching the legacy message-source arm that already
  recognizes those durable logs.

### Changed

- **Aligned to DSH `0.1.7-rc.2`** (peer range `^0.1.7-rc.2`, cordis `^4.0.4`).
  Upstream replaced the settings-namespace registry: the plugin's own `Config`
  schema is now the `memcurio` settings namespace (keyed by the profile entry
  id), its editable fields are schema-marked `volatile` so a Settings write
  updates the running plugin's references without a remount, and writes land
  in the active profile patch instead of `<DSH home>/settings.yaml`. The
  browser half binds `ctx.configForms.get("memcurio")` instead of
  `ctx.settingsScope.bind`, suppresses the auto-generated page when the
  settings service resolves, and the plugin no longer hard-injects `settings`
  (a settings-less profile keeps the full memory runtime). Injected memory
  messages carry this package's own merged `memcurio` message-source kind
  (legacy `plugin`-kind durable logs stay recognized), tool results use the
  0.1.7 tool-role message shape, and the cross-field provider/model rule moved
  to a config-resolution guard. The browser half now reads the viewed session
  from the `uiSession` session-scope adapter (`adapter.current.key`) — the
  0.1.7 seam that owns the main conversation binding — instead of the retired
  `sessions.list.current` field, so the memory transport follows session
  switches again. The injected-memory transcript row ships as a custom
  chat-node kind (`memcurio-injection`: a conversation-node definition plus a
  keyed `conversation.chat.node` cell) because 0.1.7 filters ordinary
  `context` nodes out of the transcript; the client declares
  `@deepseek-ai/dsh-client-ui-session` in `dsh.client.inject`, and the
  platform seed table mirrored by the bundle build gained
  `@deepseek-ai/dsh-client-ui-dockkit`.
- **Automatic Phase 2 is store-scoped**: it runs after `turn/end` and from the
  bounded dormant-store sweep instead of inside the 30s session-retire budget.
  A plugin-lifetime abort (not the session's) keeps a run alive across session
  retirement, and a retired store re-enters the sweep instead of waiting for a
  new session. Extraction draining at retirement is unchanged; leftover work
  stays durable.

## [0.0.1] - 2026-09-16

First release of `@memcurio/dsh-plugin`, a memory and context-management plugin for the
DeepSeek Harness (DSH): the engine, the Cordis plugin and the browser half ship in one
package (developer preview). The durable memory pipeline (two-phase extraction and
consolidation over Markdown + SQLite, safe read-path injection, usage telemetry, full
audit trail) and the shipped browser half (Settings panel, the memory-injection rows for
both the message half and the system-prompt guide half, write toasts, six memory tool
rows, served over a same-origin snapshot + SSE route) are complete and tested. The full
memory workbench over the store remains the next milestone.

### Added

- **Durable memory pipeline** (per-workspace stores anchored under the DSH
  home): two-phase extraction/consolidation over Markdown + SQLite, safe
  read-path injection, usage telemetry with forgetting-window retention,
  full audit trail, ad-hoc notes, developer-preview dry-run discipline.
- **DSH host plugin**: session lifecycle wiring, six native memory tools,
  worker queue lanes with durable retries, automatic Phase-2 consolidation,
  promptware-injection scan + secret redaction on every write path.
- **Memory-workbench host half**: read services (search/status/usage/queue/
  audit/intent drafts), injection simulator (previews never count usage
  telemetry), delta projector, snapshot assembly, and a host bridge
  (event tags, audit-tail/job diffs, evidence source) gated by
  `config.hostBridge` (off by default).
- **Memory-workbench client half** (framework-free view model): nine-kind
  delta folds, evidence window, star bookmarks, read-only cross-store
  browsing, per-job queue semantics — verified by unit tests only until the
  S0 spike pins the real browser slots/transport.
- **Release mechanics**: committed `dist/` with drift check, `pack:check`
  allowlist, `prepare` artifact verification (no build on consumer
  machines), tag-driven GitHub Release shipping the packed
  `memcurio-dsh-plugin-<version>.tgz` with a `.sha256` sidecar; npm
  publishing is prepared (`publishConfig.access: public`) but disabled in
  the release workflow until a token/provenance decision is made — see
  `docs/operations.md`.

- **Settings panel (browser half)**: the package now declares `dsh.client`
  (`platform: "web"` + official client inject rows) and ships a prebuilt
  `lib/client.js` (esbuild bundle wrapped in the official
  `window.__ModuleLoader__.load({ id, factory })` shape; the only runtime
  require is the platform-seeded `react`). The panel registers the
  `settings.section` slot as "Memory/记忆": scope select, injection/tools/
  bridge toggles, token budget, provider/model route, per-field override
  badges with reset, bulk reset, and post-write verification (a resolved but
  unlanded host write reports failure instead of a silent success).
  `pack:check` now enforces the artifact shape; CI/release drift-check
  `dist/` and `lib/`.

- **`memcurio` settings namespace** (`@deepseek-ai/dsh-settings`): the plugin
  now hard-injects the DSH `settings` service and registers its namespace via
  `ctx.settings.installSection`, so users configure the plugin from the DSH
  Settings page — `scope`, `injectContext`, `registerTools`,
  `injectBudgetTokens`, `hostBridge`, `provider`, `model`. The profile config
  stays the composition base; the user layer persists to
  `<DSH home>/settings.yaml`. Injection toggle, budget, host bridge and the
  worker route apply live; `scope` applies to new sessions; `registerTools`
  applies at the next plugin apply (restart); `root` is read-only.

- `scripts/probe-dsh-profile.sh`: installs the packaged plugin into an isolated
  DSH profile and verifies the composed tree (`--dump-config`) carries the
  `memcurio` row; verified green against real DSH 0.1.5-rc.1 (boot still needs
  a Node.js runtime — the web app does not start under bun, with or without
  this plugin).

- **Guide row refined (v1.9.4)**: the row reads just "记忆指南 / Memory
  guide" and anchors immediately ABOVE the system-prompt card by mirroring the
  official `requestPromptAnchor` rule (turn start for a first step, step start
  otherwise, minus a hair) - the placement `dsh-chamber-mcp` gives its
  registered-tools row. The measured facts (characters, named tools) moved from
  the collapsed line into the expanded body's first line, so the closed row is
  a quiet one-liner.
- **System-prompt guide row (v1.9.2)**: the read-path guide moved into the
  system prompt in v1.9, which left that injection invisible - the transcript
  row only covered the injected `user/message`. A new derived row
  (`memcurio-guide-injected`, `client/ui/guide-row.ts`) now announces it the way
  `dsh-chamber-mcp` announces registered MCP tools: the harness's own
  `system/message` events are scanned for the section marker, the section is
  hashed, and ONE disclosure row is emitted when the hash changes (a constant
  guide yields at most one row per session, and nothing when the prompt carries
  none). It anchors a hair above the system-prompt card, uses the shipped
  disclosure geometry with the book mark leading, and expands into the injected
  guide text. Nothing is written into the session: a foreign private session
  event would make the stored log unopenable on 0.1.5 (no public append path
  can set `ignorable: true`), so the row is derived, never persisted.
- **Memory visibility surfaces (G5/G6)**: the **memory injection row** on
  the session transcript — an injected memory message reads
  "记忆注入 / Memory injection" (the plugin's own row, which shadows the
  shipped chat context cell and forwards every non-memcurio context node back
  to the shipped renderer), transient injection/write toasts, the `memcurio`
  Settings section (memory ON/OFF switch first row), and custom transcript
  rows for the six native memory tools. The main mark is an inline
  book-and-ribbon SVG, which also leads the memory injection row on the
  transcript; injection toasts use the platform context-injection glyph,
  inlined so the bundle still requires only `react`.
- **Authenticated memory transport**: `GET /memcurio/snapshot` (full-state
  read) and `GET /memcurio/events?session=<id>&after=<seq>` (SSE deltas with
  bounded replay) on `ctx.webServer`. The route carries its own guard — a
  required per-process token delivered through the boot payload
  (`globalThis.__MEMCURIO_UI__`), loopback peer, loopback `Host`,
  `Origin === Host`, `Sec-Fetch-Site`, no CORS headers, `no-store` — and
  the client falls back to 1–3 s polling with a degraded badge, or stays
  offline (never 403-looping) when the page has no token.
- **Per-store delta attribution**: every bridge delivery carries its store
  root, SSE streams only receive their own store's batches, frames carry the
  root, and the client re-checks it against its last snapshot.
- **Reconnect replay**: a bounded frame history answers
  `?after=<lastSeq>` on reconnect (replay before subscribe); a cursor older
  than the buffer receives a `snapshot-ready` marker instead of a silent gap.

- **Citations are a native tool call (v2.0).** The read-path guide now tells the
  model to call `memory_cite` once before the final answer with the memory
  entries and rollout ids the reply used, instead of appending a
  `<memcurio-citation>` text block. The tool validates and bounds its arguments
  (≤100 refs each), registers usage through the same selection window, audits as
  `integration.cite`, and feeds the UI citation node; the client registers the
  seventh keyed `tool.call.toolview` row. There is no text-block fallback: the
  old parser and its `turn/end` harvest are removed, and assistant text is
  never parsed for telemetry.
- **Phase-1 extraction is a native tool turn.** The extraction provider no
  longer asks the model for a JSON object in prose: it sends two tool schemas
  (`save_extraction` with the payload, `skip_extraction` for the no-op gate)
  through the same `agent()` channel and reads the single call. Field formats
  live in the tool schemas, so the system prompt carries only how to make the
  call. The tolerant JSON extractor (`src/core/json.ts`), the `LlmChannel.chat`
  text turn and the plugin's text transport are removed; malformed or missing
  calls fail the durable job instead of being repaired from prose.
- **System-prompt guide trimmed to tool-call rules.** The read-path guide no
  longer restates tool bodies (their schemas already describe them) and carries
  only the decision boundary, quick-pass budget, staleness rules, the
  `memory_cite` call and the write gate. The client's "memory tools" count is
  now the registered set instead of a scan of the section text.

### Fixed

- **Extraction survives the injection scanner's false positives**: a Phase-1
  reply that trips the scanner is now REPAIRED line-wise (the offending lines
  are dropped, the rollout survives) instead of being rejected into a dead
  letter; a reply that is still unsafe after repair (whole-reply promptware)
  keeps failing. Dead jobs already killed by the old policy gate are requeued
  once at plugin start.
- **Malformed/truncated extraction replies no longer dead-letter**: the JSON
  reader escapes raw control characters inside string literals and closes a
  reply truncated at the output-token cap before giving up.
- **Injection text compacted (v1.9.1)**: the dynamic block lost its per-line
  `[memcurio] ` prefix (one `Memory hits:` header instead), every hit is
  whitespace-collapsed and capped at 220 chars with `…`, and the summary block
  uses a one-line label with `<<<MEMORY_SUMMARY` / `>>>MEMORY_SUMMARY`
  delimiters instead of two `=========` banner lines. The read-path guide was
  cut from 3,387 to 1,554 chars with the same contracts. The engine and the
  workbench simulator share one formatter, so previews cannot drift.
- **The read-path guide is a system-prompt section now (v1.9)**: how-to-use
  instructions no longer ride an injected user message. The plugin registers
  `memcurio-read-path` through `ctx.systemPrompt.section()` (order 2950, next
  to the tool schemas), so the model still learns the decision boundary, the
  quick-pass budget, the citation contract and the write gate — but the
  transcript carries memory **data** only.
- **Injected messages carry memory content only**: with the guide prompt-side,
  `renderStaticContext()` is the sanitized summary block alone, and a store
  without a summary injects nothing at all (no guide, no placeholder). The
  summary latch still tracks content changes, so a summary arriving later is
  injected once.
- **No filesystem paths in model-facing text**: the guide and the
  `memory_context` result name the memory tools (`memory_search`,
  `memory_list`, `memory_read`, `memory_remember`) instead of absolute store
  paths — the store lives outside the session workspace, and the model must
  never be pointed at it. Citation locators are entry ids (they feed usage
  telemetry), not paths.
- **Skilled dynamic retrieval**: the pre-step query is no longer the raw
  message dump — it is built from the newest non-plugin user text with code
  fences, URLs, paths, markup and stop words removed (`src/core/query.ts`).
  Search now scores in two passes with inverse document frequency, adds a
  phrase bonus for multi-word queries, drops duplicated lines, and caps hits
  per entry so one verbose file cannot fill the window.
- **Store bootstrap runs on the first session, not on a startup list**: the
  session list is empty while a plugin applies, so the startup drain (and the
  policy dead-letter requeue) never ran in the live composition. Each store is
  now bootstrapped once, when its first session is adopted.
- **The retire budget reserves room for consolidation**: a slow extraction
  drain used to consume the whole 30 s retire budget, after which the runtime
  abort disposed the adapter before the automatic Phase-2 pass could run —
  consolidation was starved on every event. The drain now stops at a deadline
  leaving a 10 s slice for consolidation.
- **Every session keeps its store binding**: the browser transport resolved a
  session through a last-writer-wins root map, so a subagent (or a second tab)
  in the same workspace evicted the GUI's binding and its snapshot 404ed. The
  bridge now maps every registered session id to its root.
- **A missing worker route no longer parks the queue**: the channel falls back
  to the last route observed anywhere in the process (a session that retires
  during shutdown now keeps a usable route) and the engine re-probes a blocked
  provider every 5 minutes instead of waiting for a host event.
- **Automatic consolidation falls back to the rule provider** when the LLM
  provider fails (no tool call parsed, an edit citing a missing artifact, an
  aborted call): unapplied notes and stage-1 rows still land, audited as
  `consolidate.fallback`, and the next cycle tries the LLM again.
- **Unapplied ad-hoc notes are searchable** before consolidation (marked
  `pending` in the hit shape) instead of being invisible until the next
  Phase-2 run; applied notes are skipped to avoid double-reporting.
- **Settings overrides now clear themselves**: writing a field back to its
  composition base — the memory switch toggled off and on again, the worker
  route typed back to the base pair, the budget returned to its base — now
  clears the user-layer override instead of pinning an equal value, so the
  "overridden" badge and its reset action disappear on their own.
- **The worker route row no longer crams**: its control group (provider input,
  model input, Save button) occupies its own full-width line beneath the label
  and note, instead of squeezing the note into a narrow column beside it.

- **Only user-authored messages become evidence.** Extraction evidence now
  admits DSH's `source.kind === "user"` and assistant turns. A subagent
  settlement, a child's `send_message` report, a goal round, an instruction
  projection and a plugin injection no longer enter evidence as the user's own
  statements — the previous filter excluded only plugin-sourced messages, so a
  child agent's report was extracted as the strongest preference evidence.
- **Audit round: data-integrity and concurrency hardening.** `redactSecrets`
  now returns the raw text with only the matched spans replaced — Cyrillic,
  Greek and fullwidth text is no longer rewritten by the detection fold —
  while homoglyph/zero-width-obfuscated secrets are still redacted;
  stale-lock reclaim snapshots content + inode + mtime and re-verifies them
  after an atomic rename, and a holder releases only its own lock;
  concurrent first-open migrations re-read the schema inside
  `BEGIN IMMEDIATE` and tolerate a duplicate column; `raw_memories.md`
  rotates its byte-capped window and keeps dropped rows pending instead of
  marking them integrated; workspace listings skip symlinks and directories;
  pending notes are read from the file (the source of truth);
  `pipeline.maxInputs` validation matches its clamp.
- **Session lifecycle recovery.** An event-lane failure is surfaced once and
  cleared instead of poisoning every later pre-step, flush and memory tool; a
  dispose racing an extraction drain stops before the next job instead of
  burning an attempt; a policy-repaired extraction audits `extract.repaired`.
- **Memory UI realtime fixes.** Switching sessions rebinds the SSE stream;
  reconnects close the previous stream and drop already-applied frames; a
  stale browse response cannot overwrite a newer store; a browsed store
  disappearing folds back to the current store; snapshots without a valid
  store are dropped instead of throwing; and warning/bookkeeping audit rows no
  longer raise the unread badge or a "memory updated" toast.
- **Preview and presentation parity.** Workbench and `memory_context` previews
  use the live inject budget; the projector duplicate window is really
  LRU; the browser transport hands the route to the next live instance on
  unload; and the guide is omitted when native tools are disabled.
- **Release and packaging gates.** The release workflow treats only a
  confirmed "release not found" as absent (any other `gh` failure fails
  closed); `pack-check` fails loudly when the bun dry-run output cannot be
  parsed; release notes fall back to a non-empty `[Unreleased]`; the package
  pins `packageManager` and declares the missing settings peer as optional.
- **Phase 2 is a real tool-calling agent loop.** The consolidation provider no
  longer asks the model to emit a JSON object in prose: the host channel now
  exposes a native tool turn (`agent()` over DSH's `llm.stream` tools field),
  the model calls `list_files` / `read_file` / `write_file` / `finish`
  schemas, and tool results travel back as correlated tool-result messages. A
  channel without native tool calling reports the run as incomplete and the
  deterministic rule provider takes over — the JSON-in-prose protocol and its
  parser are removed. The live instance had never succeeded at the old protocol
  ("no tool call parsed": four failures plus a rule fallback).
- **Thinking-mode tool replay.** With the tool loop live, every follow-up
  request failed with `400 invalid_request_error: The reasoning_content in the
  thinking mode must be passed back to the API` (reproduced against the live
  route): the loop dropped the provider's reasoning when echoing the tool-call
  assistant message. `AgentToolReply`/`AgentTurnMessage` now carry reasoning
  and the DSH channel maps it to a reasoning block that the adapter replays as
  `reasoning_content`.
- **Dead AGENTS.md injection removed.** `renderBaselineSection` /
  `updateAgentsMd` / `injectBaseline` had no callers, wrote absolute store
  paths into a project `AGENTS.md` (contradicting the path-free guide) and
  could follow a symlinked `AGENTS.md` outside the workspace. The whole
  marker-managed baseline surface is gone.
- **Blocked extractions no longer hot-loop.** A route-less provider parked jobs
  as blocked, and `scheduleNextWake()` then replaced the 5-minute probe with a
  ~100 ms retry (live-observed: 7.5 wakeups/s for 17 minutes, 15,052 audit rows
  = 97% of the table). The wake is now suppressed while the provider is blocked.
- **Usage telemetry counts only what the model receives.** `searchMemory`
  registered every matching candidate line as reuse, so one broad query bumped
  11 stage rows while showing 6 files and refreshed their retention window.
  Only the surfaced hits (and the rollout a MEMORY.md citation names) count.
- **Dormant stores drain.** Recovery was bound to the first live session of a
  store, so a workspace whose sessions had all ended kept an expired processing
  lease and pending jobs forever (live: one store with 1 expired-lease
  processing job, 2 pending, 1 blocked, zero extracted rows). A bounded sweep
  now drains every store root once a worker route is known.
- **CJK retrieval.** A Chinese sentence was one un-matchable token for the
  substring scanner; query terms now expand into adjacent two-character grams,
  and the first dynamic query with zero hits is audited
  (`adapter.dynamic_miss`) instead of failing silently. (The dynamic path now
  serves the injection simulator and the engine API only: the plugin's
  per-turn dynamic injection was removed in the same cycle.)
- **Work-driven consolidation trigger.** A three-row pending batch, a pending
  row older than two hours, or an unapplied note bypasses the 6 h success
  cooldown (the failure backoff still applies); a successful run clears the
  stale `consolidation_auto_failed` marker.
- **Injected messages stop claiming a form they cannot satisfy.**
  `form: "recall"` only renders a platform recall body when the source also
  carries `references` (label/retainedMessages/omittedMessages/truncated); the
  summary block is opaque context and memcurio's own row renders it anyway.
- Removed the reserved-but-inert `pipeline.minUsage` knob (validated,
  persisted and documented, but never read by selection). Config files that
  still carry it keep loading; the key is ignored.
- Dynamic memory hits are derived from the injection budget (≈1 hit per 176
  tokens, clamped to 4–8) instead of a second hard-coded limit (simulator and
  engine API; the per-turn dynamic injection itself was removed in this cycle).
- Citation usage counts one unique rollout key once per call: naming the same
  memory both as a `rollout_summaries/<file>.md` entry and as its bare
  `host|sessionId` key no longer bumps `usage_count` twice.

### Changed

- The workbench snapshot reports the real deployment knobs (`settings.maxInjectTokens`
  from the store config, `settings.consolidationCooldownMs` from the engine's
  automatic-consolidation window) instead of placeholders, and a blocked
  `memory_read` no longer counts as memory reuse (usage is registered only when
  the injection scan lets the content through).
- The browser half gained an automated regression net (`tests/client-panel-render.test.ts`):
  the shipped `lib/client.js` is loaded through the official module-loader
  contract, its `settings.section` registration and `hooks`→`useFace` seat are
  asserted against the framework's own conversion rule, and the panel is
  rendered with real `react-dom` under jsdom (repaint on transport
  notification, atomic route-pair writes, readOnly-while-busy, locale-keyed
  failures).

- **Aligned to DSH `0.1.5-rc.1`** (current npm `latest`; peers now
  `^0.1.5-rc.1`). The only contract delta encountered was
  `assistant/message` events carrying a required `stream` record; plugin
  runtime code was already compatible. The rc.1 spike ledger (removed from
  the tree by the 2026-09-16 docs reorg) was verified against `0.1.2-rc.1`
  artifacts and must be re-checked on the run target.
- Test fixtures that encoded absolute August dates in the 30-day usage
  window were made clock-independent (`daysAgo()` helpers), so the suite no
  longer rots as wall-clock time advances.

- **The memory switch row carries no explainer (v1.9.3)**: the Settings row for
  memory injection is label + switch only. The `injectContextNote` line
  (per-step evaluation / unchanged content is not re-injected) was removed from
  both dictionaries and from the row; the injection semantics are implementation
  detail, not panel copy. The panel assertion follows.
- **Memory tool rows always lead with the book mark**: running, settled, error
  and interrupted states all render memcurio's book; a terminal state only
  colours the mark (error/warning token) instead of swapping it for the shipped
  status dot, so all six native memory tool rows carry one leading glyph.
- **Static injection is guide-first**: every new session receives the read-path
  guide; the `memory_summary.md` block is appended only when the store
  actually has a summary, so an empty store no longer puts the
  `(memcurio memory not consolidated yet)` placeholder into the model's
  context (the preview API reports the summary as an empty string).
- `hostBridge` is now always **on**: the browser transport sink ships with
  the package and the switch was removed from Config, the `memcurio`
  settings namespace and the Settings panel (no supported scenario needs it
  off).
- The session header carries no memcurio surface: the injection indicator is
  kept as the workbench status surface but is deliberately not registered.

- **Context injection is a context-window snapshot (codex parity).** The
  per-turn dynamic recall injection is removed: `agent/pre-step` injects the
  summary once when a window opens — the session's first step, and again after
  `compaction/end` — and steady-state turns inject nothing, so the model
  reaches the store through the memory tools. The summary cap rises to 2,500
  tokens and an over-budget summary is middle-truncated (head and tail
  survive; a head-only cut silently dropped the newest sections). Tool budgets
  follow codex: `memory_search` defaults to and caps at 200 results,
  `memory_list` at 2,000 entries, `memory_read` at 20,000 tokens; the
  pipeline defaults move to `maxUnusedDays` 30 (the unused window) and
  `maxInputs` 256 (new inputs per consolidation batch; the selected backlog
  stays in the batch because memcurio consolidates incrementally).
- **Browser/delta field surface trimmed to what is produced and read.** The
  injection preview's `dynamicText` is gone end to end: per-turn dynamic
  recall was already removed in v2.1, so that field could only ever be empty —
  the client toast now announces the static summary only. The
  `inject-updated` delta no longer carries the unread `workdir`, and the
  snapshot no longer reports the constant
  `realtime: { mode: "polling", degraded: false }` placeholder (connection
  mode is transport state, set by `onMode`). The host write-path filter
  (bridge + snapshot) moved into `src/services/write-path.ts` and is pinned
  to the browser copy by `tests/write-path.test.ts`.
- **Prompts follow Codex's composition; note writing stays explicit-ask.**
  The read-path guide is composed like Codex's `memories/read_path.md`
  (decision boundary, memory layout, quick pass + budget, verification and
  disclosure, citation requirements, updating memories), and the Phase 1/2
  prompts gained Codex's sectioning (safety/hygiene/no-filler rules, no-op
  gate, high-signal buckets, rollout reading order, outcome triage). Two
  adaptations stay deliberate: the layout is path-free (memory is reached
  through the tools) and citations are the native `memory_cite` call rather
  than a text block. `memory_remember` keeps the explicit-user-request gate
  — matching Codex's `ad_hoc_note` — while gaining an optional `kind`
  (remember|forget|update, default remember); forget/update notes are applied
  by the LLM consolidation agent, and the deterministic rule provider keeps
  merging remember notes only. Safety is unchanged: redaction + injection
  scan at the entry point, append-only notes, audit, and consolidation as the
  only writer of `MEMORY.md`.
- The read-path guide now ships only while the session's store has a
  non-empty `memory_summary.md` (Codex parity: its
  `build_memory_tool_developer_instructions` returns `None` for an empty
  store), in the system prompt and in the workbench injection preview alike.
  A store with nothing to inject emits no memory instructions at all.
- Phase 2 INIT is guaranteed: a consolidation run that finds no schema-valid
  `memory_summary.md` now leaves one behind even when the provider produced
  no summary edit (the rule provider already regenerated it; the new guard in
  `runConsolidation` covers the LLM path). Both the read-path guide and the
  window injection key off that file, so the first memory can no longer strand
  a store without memory instructions.
- The browser store's delta fold compares trimmed static text when the delta
  carries it, so a whitespace-only difference no longer reads as a fresh
  injection (matching the snapshot fold).
- `LlmChannel` gains an optional `agent()` native tool turn; hosts that do
  not implement it lose the LLM consolidation path (rule fallback) rather than
  receiving a text protocol.
- **The read-path guide now tracks what the process can actually do.** It is
  gated on the apply-time `registerTools` decision (the setting still takes
  effect on restart) and on the session's store having an *injectable* summary:
  a summary the injection scan blocks counts as absent, and an empty or
  schema-invalid summary is repaired by the Phase-2 INIT guard instead of
  silently disabling memory instructions.
- **A forget/update note no longer hot-loops the rule provider.** Without a
  model channel those kinds are unfulfillable, so they stay pending without
  counting as urgent work; every turn/end previously ran a full Phase 2 pass
  that could not consume them and bypassed the 6 h success cooldown.
- **Phase-2 note settlement is evidence-based.** `finish.applied_notes` is
  honored only when the run actually rewrote `MEMORY.md` (otherwise the note
  stays pending and the report says so), and the prompt now documents
  `kind: update` alongside remember/forget. The synthesized INIT summary is
  recorded as `init=memory_summary.md` on the `consolidate.done` audit row
  and in the run message (the provider's own report stays untouched).
- **CI toolchain moved off the deprecated Node 20 action runtime.** Both
  workflows pin `oven-sh/setup-bun` to v2.2.0 (a node24 build) and
  smoke-import the plugin entry under node 22 (the supported floor) *and*
  node 24. The release gate also composes notes into a missing `.smoke/`
  directory and the refuse guard asks gh for `isDraft` instead of the
  nonexistent `draft` field — the two defects the first v0.0.1 publication
  attempt exposed.
- **The system-prompt guide is now contract-only.** The read-path section keeps
  the decision boundary, the staleness disclosure, the citation obligation, the
  explicit-ask write gate and a user-precedence clause, and its heading is
  `## memory` (was `## memcurio memory`, kept in sync with the client's
  `GUIDE_HEADING`). The retrieval mechanics (memory layout, quick-pass steps and
  budget) moved into the `memory_search` / `memory_list` / `memory_read` /
  `memory_cite` tool descriptions, and citations are now scoped to the files the
  model actually searched or read — relying on the injected summary alone
  requires no `memory_cite`.

### Removed

- **Dead pre-SQLite transaction machinery and unused helpers.** `Transaction`,
  `truncateLog`, `rotateLog`, `paths.txnLog`, `ids.newNoteId`,
  `workspace.restoreBaseline`, `workspace.existsDir` and the snapshot status
  aliases are gone: the audit trail lives in SQLite, and nothing had called
  them since the single-plugin convergence (only their own tests did).

- **Pre-S0 workbench scaffold.** `client/types.ts`, `client/index.ts` and
  `tests/client-types.test.ts` are gone: they were never part of the built
  bundle (`client/entry.ts` is the only entry) and their client-side delta
  vocabulary had drifted from the shipped `client/ui/wire.ts`. The memory
  workbench (M0) will be built on the shipped store/transport;
  `client/README.md` now documents the shipped half only.

### Known limitations (this release)

- The full memory **workbench** over the store is not assembled yet: the shipped browser
  half covers the Settings panel, the memory-injection rows (message half and
  system-prompt guide half), write toasts and the six tool rows; the workbench
  view-model, host bridge and delta protocol are delivered as verified pre-work.
- DSH itself is a developer preview: every DSH upgrade needs a peer-contract re-check
  (currently aligned with `0.1.5-rc.1`).
- npm publish and node:sqlite-driven test runs require an environment with credentials /
  a node >= 22.13 binary (CI covers them).
