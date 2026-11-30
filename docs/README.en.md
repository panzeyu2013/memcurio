# memcurio · Memory plugin for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-green?logo=node.js)](https://nodejs.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](../CONTRIBUTING.md)

English · [简体中文](../README.md)

**memcurio gives DeepSeek Harness (DSH) a durable memory of your workspace, across sessions.** It is a DSH-native Cordis plugin (this repository is the single deliverable package `@memcurio/dsh-plugin`): it turns the harness's own session lifecycle into persistent, workspace-scoped memories, injects them back into the agent loop, and registers seven native memory tools plus the browser half.

**No extra model credentials, no background daemon, no vector database** — model access runs exclusively over the harness's own `ctx.llm` route. The engine core has zero runtime dependencies (`node:sqlite`); the only runtime dependency is the schemastery schema library used by the config surface.

> Status: developer preview (v0.0.17, not on a registry yet; install from the checksummed Release tarball). The automatic memory loop is usable; crash recovery (forward/rollback of half-applied generations, conflict parking/resolution, a degraded read face), operator restore (`state/history` → `MEMORY.md`/`memory_summary.md`), two-phase pruning (outbox → `state/pruned` archive → ledger, with a citation keep-set) and capacity gates (soft/hard ceilings, `blocked(capacity)`, deferred notes) are available; this release adds schema v12 (a `MEMORY.md` block mirror with `pinned:` source protection and ad-hoc note provenance/revoke/compaction), an optional FTS5 retrieval backend (`searchBackend`, default `lexical`) and a hash-chained `state/security` ledger; quarantining/restoring/purging orphan stores (on by default: empty 3h / orphan 12h / trash 7d; set 0 to disable) is available; the visual memory workbench is the next milestone — see [todo.md](todo.md).

## Why memcurio

| Capability | Detail |
|---|---|
| **DSH-native, zero external services** | Model access goes through the host `ctx.llm` only: no API key, no HTTP provider, no separate CLI/MCP, no resident process. Stores live under the DSH home, one isolated store per absolute workspace by default (`scope: workspace`) |
| **Codex-style two-phase pipeline** | Phase 1 extraction runs in a durable SQLite queue drained by a detached worker and produces rollout summaries + raw memories; Phase 2 consolidation has the model rewrite `MEMORY.md` directly. The model decides what to remember; the engine only validates, writes atomically, and enforces safety |
| **Markdown is the source of truth** | `memory/*.md` is human-readable and directly editable; SQLite holds only stage-1 outputs and derived state. A generation manifest v2 (authenticated by id/seq/owner) + baseline + transaction journal make consolidation all-old-or-all-new and crash-recoverable |
| **Crash-recoverable, revertible** | A half-applied generation is forwarded or rolled back automatically at the next entry point; a store that cannot be proven safe degrades its read face (no half-applied content reaches the model); hand-edit conflicts are parked under `state/conflicts/` and resolved with `memcurio-restore conflicts resolve`; every overwrite/removal of `MEMORY.md`/`memory_summary.md` first writes a `state/history/` ring entry (5 per document), so an operator can revert a bad consolidation |
| **Usage-driven forgetting (two-phase, recoverable)** | Native read-only tool hits (including `read`/shell/`grep` on `MEMORY.md`, credited through the Task Group blocks they read) and `memory_cite` calls feed per-rollout usage; memories outside the usage window are pruned unless the handbook cites them (keep-set: cited rows/files always survive, and sources of a `pinned: user` block are never pruned). Physical deletion is staged in `prune_outbox`, then after COMMIT the files are archived under `state/pruned/`, unlinked and recorded in `prune_ledger` — a crash or failure resumes on the next run. `MEMORY.md` blocks supported only by pruned evidence are surgically removed via baseline diffing (mixed blocks survive). No active/stale/archived state machine |
| **Progressive disclosure, not per-turn context stuffing** | `memory_summary.md` is injected at most once per context window (session start, after compaction, or after an empty store's INIT summary lands), budget-capped at 2,500 tokens with middle truncation; an empty store emits nothing at all; the model retrieves on demand through seven native tools |
| **Safe by default** | Injection scanning on write plus re-filtering on read, secret redaction, `0700` directories / `0600` files, workspace confinement, an audit row on every write; security-relevant decisions (restore/purge/recovery/approval/note revoke) are also appended to the hash-chained `state/security` ledger plus a `state/security-head.json` checkpoint that exposes a trimmed tail or a deleted month file (verify with `security verify` / `api.verifySecurityLedger`); `memory_remember` fires only when the user explicitly asks and goes through host approval (`writeApproval`, default once-per-window; destructive forget/update fail closed without an approval channel); hard capacity ceilings (`MEMORY.md` 224KiB and friends) stop runaway growth, with `blocked(capacity)`/deferred notes visible in status |
| **CJK and i18n as first-class citizens** | CJK bigram query expansion and a CJK-aware token estimator (Chinese prompts retrieve too); Settings panel and UI copy are localized |
| **Browser half ships in the package** | Settings "Memory" panel, the host-rendered context-injection row and seven tool rows in the transcript, injection/write toasts; served over a same-origin `/memcurio` snapshot + SSE route with automatic polling degradation |
| **Per-workspace switches** | The Settings panel turns memory on/off for each workspace and for new/unlisted workspaces. Off means no injection, no memory tools, no extraction/consolidation and no new store; existing memories are kept. An explicit off is durable across restarts and needs an explicit on to reopen; `no-cwd` is off by default |
| **Subagents under control** | Subagent sessions feed extraction like top-level sessions by default; `subagentExtraction: skip` makes them consume memory without turning their turns into new memories (their static injection budget drops to a quarter of the session budget) |

## Design philosophy

- **Evidence-driven complexity** — no vector database or knowledge graph is assumed. Retrieval starts lexical (IDF + phrase bonus), with an optional FTS5 derived-index backend (`searchBackend: fts5`, CJK bigrams + ASCII prefixes; falls back to lexical on any index failure — the default stays lexical); the upgrade path is trigram → tokenization → embedding, taken only when measurement demands it.
- **Markdown source of truth is non-negotiable** — the human-editable `MEMORY.md` is the final authority; SQLite is a derived, regenerable cache whose consistency is pinned by regression tests.
- **Generic interfaces, isolated differences** — `src/core/` knows zero hosts and zero languages: DSH integration lives only in `src/plugin/` + `engine.ts`, while CJK/Latin logic and the model channel sit behind pluggable boundaries. Swapping hosts does not touch the core.
- **Every change is auditable and recoverable** — all writes pass through audited transaction boundaries; destructive operations (pruning, retention cleanup, consolidation commits) are deterministic, idempotent and recoverable via the generation manifest, and engine-level entry points default to dry-run.

## How it works

```
DSH lifecycle events (session / pre-step / tools / compaction / turn)
  │
  ├─▶ Phase 1 extraction   durable SQLite queue → detached worker (session ctx.llm)
  │                        produces rollout summaries + raw memories (stage-1)
  │
  ├─▶ Phase 2 consolidation model rewrites Markdown from a diff
  │                        (provenance checks + injection/secret/confinement gates)
  │                        a failed run commits nothing and retries; the
  │                        deterministic rule provider runs only with no model route
  │
  ├─▶ Injection            memory_summary.md at most once per context window
  │                        (redaction + injection scan + budget clipping; empty store → nothing)
  │
  └─▶ Feedback loop        native read hits + memory_cite → usage_count / last_usage
                           → the selection window ages out unused memory and
                             baseline diffing surgically removes cited-only blocks
```

- **Injection** happens at pre-step; steady-state turns inject nothing and the model reaches the store through the memory tools.
- **Extraction** admits only user-authored messages and assistant turns, so injected memory never feeds back into itself.
- **Consolidation** never lets the model edit memory files directly; inputs are materialized on disk first, so the model and provenance validation share one view.
- **Forgetting** is window-based (`maxUnusedDays`, default 30 days): stage-1 outputs outside the window are pruned unless the handbook cites them (keep-set). Deletion is two-phase (staged in the outbox, archived after COMMIT, recorded in the ledger), so a crash resumes it.
- **Recovery** is a built-in path, not manual surgery: half-applied generations converge at the next entry point, conflict bundles are resolved with `memcurio-restore conflicts resolve`, and documents are reverted with `memcurio-restore list|plan|apply`.

Full detail: [architecture.md](architecture.md); behavior contract: [contract.md](contract.md); operator surfaces (restore/conflicts/prune archive/backups): [operations.md](operations.md).

## Quick start

Requires node >= 22.13 (`node:sqlite`, no flag) and a working DSH profile. That floor is the plugin's own; the DSH `0.2.2` line itself requires Node >= 24.9 (`0.2.1-rc.x` does not), so the host's requirement wins. The package is not on a registry yet: install the Release tarball directly:

```bash
dsh plugin --profile <profile> add \
  https://github.com/panzeyu2013/memcurio/releases/download/v0.0.17/memcurio-dsh-plugin-0.0.17.tgz
```

Building from source (development):

```bash
git clone https://github.com/panzeyu2013/memcurio && cd memcurio
bun install --frozen-lockfile
bun run build          # tsc → dist/ + esbuild → lib/client.js (artifacts committed; CI guards drift)
bun pm pack            # → memcurio-dsh-plugin-0.0.17.tgz
dsh plugin --profile <profile> add ./memcurio-dsh-plugin-0.0.17.tgz
```

`cordis.patch.yml` inserts the plugin into the profile automatically with defaults `scope: workspace` / `injectContext: true` / `registerTools: true`; do not hand-edit the config.

- Memory data lives under `<DSH home>/memcurio/dsh/<workspace-key>/` (DSH home = configured path → `$DSH_HOME` → `~/.dsh`), one isolated store per workspace.
- Adjust `scope`, the injection budget, the worker route and the per-workspace switches from the DSH **Settings → Memory** panel; the contract is in [settings.md](settings.md).
- Verify an install by having the model call `memory_status`; it reports the current store and pipeline state.

Upgrade, rollback, uninstall and FAQ: [operations.md](operations.md).

## The seven native tools

| Tool | Purpose |
|---|---|
| `memory_search` | The memory-pass entry point: search memory with task keywords before deep repo exploration; hits carry `rel:line` locators |
| `memory_list` | Browse the memory workspace (`MEMORY.md`, `rollout_summaries/`, `skills/`) |
| `memory_read` | Read a memory file by line (re-redacted and injection-filtered on read) |
| `memory_remember` | Append-only ad-hoc note when the user explicitly asks (`remember` / `forget` / `update`); applied at the next consolidation |
| `memory_status` | Inspect the current store and pipeline status |
| `memory_context` | Recover the current memory context (prefer the injected summary when present) |
| `memory_cite` | Record the memory files and rollouts this reply actually used, driving usage telemetry |

## Data and configuration

- **Memory data**: under `<DSH home>/memcurio/dsh/<workspace-key>/` — `memory/` (Markdown source of truth), `index.sqlite` (stage-1, audit, jobs, lease, prune outbox/ledger, the v12 `memory_blocks`/`memory_block_sources` mirror and the `memory_fts` index), `config.json`, plus `state/` (history ring, `pruned/` archive, pre-migration `snap/`, security ledger `security/` + head checkpoint `security-head.json`, half-applied `consolidation/`, conflict `conflicts/`, the read-face degradation marker `recovery_pending.json`, and other runtime state).
- **Plugin config**: `scope` / `injectContext` / `registerTools` / `injectBudgetTokens` / `provider` / `model` / `writeApproval` / `subagentExtraction` / `searchBackend` / `defaultWorkspaceEnabled` / `workspaceOverrides` in the profile entry; prefer the Settings page (including the **Workspaces** block).
- **Operator surfaces**: `bun scripts/memcurio-restore.ts list|plan|apply` (document restore), `… conflicts list|resolve` (conflict resolution), `… notes list|revoke|compact` (ad-hoc note provenance/revoke/quota compaction) and `… security verify|list` (chain + head-checkpoint verification and event listing; a missing/inconsistent head is rebuilt explicitly with `… security verify --repair-head --confirm`, which refuses a broken chain and records `security.repaired` evidence first); the hash-chained security ledger lives in `state/security/` with its head checkpoint in `state/security-head.json`, and both are verified through `security verify` / `api.verifySecurityLedger`. Run all of these from a **source checkout** (the published tarball ships only `dist/`/`lib/`). Details, local trust boundary and backup guidance: [operations.md](operations.md).
- **Environment**: `DSH_HOME`, `MEMCURIO_ROOT` (override the data base), `MEMCURIO_LLM_PROVIDER=none` (disable LLM consolidation; falls back to the deterministic rule provider).

## Related projects and positioning

The DSH ecosystem already has other memory plugins, and the wider community has general-purpose memory layers. memcurio's difference: **deep integration with the DSH lifecycle, a Codex-style two-phase pipeline, Markdown as the source of truth, and zero external dependencies.**

| Project | Form | Positioning |
|---|---|---|
| [dsh-mneme](https://github.com/slow-stack/mneme) | DSH cross-session memory plugin (npm) | Same ecosystem and category; focused on background merging, conflict arbitration and a memory panel. memcurio focuses on the extraction-consolidation pipeline, Markdown source of truth and usage-driven forgetting |
| [dsh-memory](https://github.com/hr98w/dsh-memory) | DSH bundle; `$DSH_HOME/memory` Markdown + index | Also Markdown-first with progressive disclosure; memcurio additionally ships stage-1 storage, consolidation commits and audit/recovery |
| [MemOS](https://github.com/MemTensor/MemOS) | General memory OS with cloud/local DSH plugins | General platform vs host-native plugin; the cloud route needs an API key and an external service |
| [claude-mem](https://github.com/thedotmack/claude-mem) · [mem0](https://github.com/mem0ai/mem0) · [Letta](https://github.com/letta-ai/letta) · [Zep/Graphiti](https://github.com/getzep/graphiti) · [basic-memory](https://github.com/basicmachines-co/basic-memory) | Cross-host memory services / frameworks / MCP | Need a separate service, vector store or MCP host; memcurio adds no extra process and reuses the host's model route |

## Documentation

| Doc | Content |
|---|---|
| [../README.md](../README.md) | 简体中文 README |
| [README.md](README.md) | Documentation index: the single source of truth per topic, plus reading paths |
| [architecture.md](architecture.md) | Architecture: layers, storage layout, module map, data flow, Codex alignment and deviations |
| [contract.md](contract.md) | Implementation contract: module responsibilities, exports, schema v12 (block mirror / notes revoke+compaction / FTS), behavior rules |
| [settings.md](settings.md) | Settings contract: editable keys, persistence target, apply timing |
| [ui.md](ui.md) | Memory-UI contract: surfaces and entry, host service layer, write semantics, realtime |
| [operations.md](operations.md) | Operations: install, configure, restore/conflicts/notes compaction, prune archive, DSH integration, release |
| [../evals/quality/v1/README.md](../evals/quality/v1/README.md) | R1 eval v1: deterministic retrieval/extraction regression harness (metrics, baselines, data policy) |
| [../evals/quality/v2/README.md](../evals/quality/v2/README.md) | R1 eval v2: de-identified real-session fixture (retrieval-v2 / extraction-v2), collect/verify, privacy and baselines |
| [todo.md](todo.md) | Open work and open decisions |
| [../CHANGELOG.md](../CHANGELOG.md) | Behavior changes per release |

## Development

The dev toolchain runs on bun 1.3.14 (pinned to match CI); the shipped runtime is node (a CI node smoke imports the plugin entry).

```bash
bun run test          # full suite (parallel, isolated by file; ~9s on 28 cores, machine-dependent)
bun run test:coverage # CI gate: serial + coverage floors (90% functions / 93% lines)
bun run test:serial   # single-process isolation (debugging)
bun run smoke:node    # real node:sqlite exercise (node >= 22.13, node on PATH)
bun run typecheck     # src / tests / scripts / client
bun run lint          # biome lint (formatter intentionally disabled; compact style)
bun run build         # tsc → dist/ + esbuild → lib/client.js (committed; CI guards drift)
bun run pack:check    # build + tarball allowlist gate
bun run eval:lexical  # deterministic retrieval/safety baseline (v1)
bun run eval:retrieval      # R1 eval harness (retrieval/extraction metrics + baseline regression; see evals/quality/v1/README.md)
bun run eval:retrieval:v2   # real-data fixture (evals/quality/v2)
bun run eval:collect verify # v2 fixture privacy/consent/provenance + offline rebuild
bun run verify:workflows    # CI action-pin and release-structure checks
```

See [../CONTRIBUTING.md](../CONTRIBUTING.md) for design principles, code style, testing and commit conventions.

## License

[MIT](../LICENSE) © memcurio contributors
