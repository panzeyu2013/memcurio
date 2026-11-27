# memcurio 实现契约（memory pipeline）

> 本文是唯一的实现契约：模块职责、导出签名、数据格式与行为规则；与实现不一致时**先改本文再改代码**。
> 设计目标与数据流见 [architecture.md](architecture.md)，安装/发布见 [operations.md](operations.md)，未完成待办与开放决策见 [todo.md](todo.md)。
## 存储布局

```
<DSH home>/memcurio/
├── memory/                          # 记忆工作区（Markdown 真源）
│   ├── MEMORY.md                    # 手册：# Task Group 块（可 grep、模型自组织）
│   ├── memory_summary.md            # v1 头；非空时每个上下文窗口注入一次；User Profile / User preferences / General Tips / What's in Memory
│   ├── raw_memories.md              # Phase 1 输出的机械合并（Phase 2 输入，稳定升序；codex 式 "# Raw Memories" 头 + "## Rollout" 段）
│   ├── rollout_summaries/rollout-<artifact-id>.md  # 稳定 ID（sha256(rollout_key) 前 24 hex）；slug 仅作展示字段
│   ├── skills/                      # 可选：模型创建的可复用流程包
│   ├── extensions/ad_hoc/notes/<ts>-<slug>.md  # memory_remember 的 note（append-only；仅用户显式 remember/forget/update；forget/update 由 LLM agent 应用）
│   └── .baseline/                   # 上次成功整合后的快照（MEMORY.md / memory_summary.md / raw_memories.md / rollout_summaries/ / skills/），用于 diff
├── index.sqlite                     # stage1_outputs / artifact IDs / ad_hoc_notes / sessions / audit / provider-scoped extraction_jobs / consolidation_leases / meta（schema v11）
├── config.json
└── state/                           # 锁 + 生命周期元数据 + 回退环形
    ├── history/                     # A8 回退环形：<origin>-<ts>-<rel>，每 rel 环形 5 份（进行中回退的源条目在裁剪时受保护，可能短暂多 1 份；restore 的唯一来源，.baseline 不是备份）
    ├── origin.json                  # 生命周期：workdir / realpath / firstSeenAt / lastActivityAt / source(live|backfill)（采纳时写 live、会话结束推进 lastActivityAt；ensureStoreOrigin 回填 source=backfill）
    ├── activity                     # 脏 token（每次检查点事务提交后写；裸写不 fsync，容忍撕裂）
    ├── swept                        # 已结算 token（只在“队列为空”确认后推进；restore 与清理路径会删除它）
    ├── activity-failed              # token 写失败留下的持久标记（下一次空排空清除，防止已提交任务被误判干净）
    ├── live/<pid>-<session>.json    # 跨进程会话租约（采纳时写、sweep 每 5 分钟心跳、15 分钟未心跳失效）
    └── gc-missing-since             # 两遍确认：首次观察到 workdir 缺失的时刻（workdir 复活时清除）
```

基座级（<DSH home>/memcurio/dsh/ 下）：dsh/.gc/ 保存生命周期审计 audit.jsonl、互斥锁 lifecycle.lock 与墓碑 tombstones/<key>.json；dsh/.trash/<ts>-<key>/ 保存已隔离的整棵 store（index.json manifest + store/）。两者都是点目录且不含直接的 index.sqlite，不会进入 sweep 或 UI 的 store 枚举。

### Store 生命周期（回收协议）

- **所有权**：每个会话在 `state/live/<pid>-<session>.json` 写租约，插件按 5 分钟心跳，15 分钟未心跳视为陈旧；GC 与 sweep 都以“本进程会话 ∪ 新鲜租约”为保护集（sweep 另排除已 bootstrapped 的 store），退役会话不心跳也不再保护。
- **脏 token**：`activity` 在检查点事务提交后写、`swept` 只在排空确认（含排空开始时刻快照）后推进；`activity-failed` 在 token 写失败时留下，下一次空排空清除。三者任一不一致即脏。
- **两遍确认**：首次观察到 workdir 缺失只写 `state/gc-missing-since`（内容含 workdir 指纹），至少 1 小时后且再次确认缺失才允许隔离；workdir 复活时清除。
- **隔离**：operator 预览（dryRun）只读；内部计划会写/清两遍确认标记。执行器先做 inspect 预检（pending/lease/空店 content），再在 `lifecycle.lock` 内复核 inode/mtime、无 `-wal`、无租约/活会话、token 已结算、workdir 未复活，然后把整棵 store rename 进 `.trash` 并写墓碑；rename 后再次检查 pending/lease/content，出现新工作则回滚。
- **恢复**：采纳同名 workdir 时按墓碑恢复；恢复在锁内、要求 `store/index.sqlite` 完整，冲突保留墓碑与 `.restore-conflict`，失败写 `store.restore_failed` 审计。
- **清除**：`trashDays > 0` 时到期条目（冲突条目 2 倍窗口）被 purge，且只清指向该条目的墓碑；manifest 丢失但 store 仍在的条目按目录名与 mtime 恢复清单。

### 已知限制（有意保留）

- 会话租约心跳不取 `lifecycle.lock`：GC 的检查→rename 与心跳之间存在极窄的 TOCTOU；租约是辅助信号，年龄与锁内栅栏仍是主防线。
- `scope=global` 的单一全局 store 不参与回收（删它等于删掉全部全局记忆）。
- 用 `root` 覆盖数据根时 `dshHomeRoot` 仍是 DSH home：`scope=dsh-home` 会把所有 store 判为 outside-dsh-home（需配 `scope=all`）。
- 非插件写入者（直接用 `MemcurioAdapter`/集成 API 的工具）不写会话租约。
- 阻塞作业在 provider 不可用期间仍使 store 保持 dirty，sweep 每 30 分钟会打开它一次（单次约 0.3 ms）。
- `.stale/` 幽灵保留 30 天。
- 每轮 sweep 只写日志，不写 `stats.json`/计数器（PLAN §5 的观测项未落地）。
- `audit.jsonl` 超过 1 MiB 轮转为 `.1`（只保留一代）。



删除：命名空间（ns）概念整体移除（cwd 由 MEMORY.md 块的 `applies_to: cwd=...` 承载）；`§` 条目格式、INDEX.md、SESSION.md、COMPACT.md、USER.md、MEMORY.md 旧格式全部废弃。

## DB schema v11（index.sqlite）

迁移：schema_version = 11；v4 及以下删除 `entries/fts/contradictions`，v6 增加可重试的 `extraction_jobs`，v7 增加 workspace 级 `consolidation_leases` 单写者租约，v8 增加由 rollout key 派生的稳定 artifact ID/filename 及唯一索引，v9 增加 provider 隔离、claim token fencing 和 checkpoint 单调性字段，v10 修复旧 Codex 任务被错误回填为 HTTP provider 的升级数据，v11 增加保留清理覆盖索引 `idx_stage1_retention(status, selected_for_phase2, last_usage, source_updated_at)` 与 backfill 查询索引 `idx_extraction_jobs_host_session(host, session_id)`，

```sql
CREATE TABLE stage1_outputs(
  rollout_key TEXT PRIMARY KEY,      -- 会话稳定键：host|sessionId（或 workdir|yyyy-mm-dd）
  raw_memory TEXT NOT NULL,
  rollout_summary TEXT NOT NULL,
  rollout_slug TEXT NOT NULL,        -- 模型生成的可读展示 slug，不承担身份唯一性
  artifact_id TEXT NOT NULL,         -- sha256(rollout_key) 的前 24 个 hex 字符（稳定身份）
  artifact_filename TEXT NOT NULL,   -- rollout-<artifact_id>.md；唯一
  source_updated_at TEXT NOT NULL,   -- 快照结束时间
  generated_at TEXT NOT NULL,        -- Phase 1 生成时间
  last_usage TEXT,                   -- 最近一次被 search/注入命中的时间
  usage_count INTEGER NOT NULL DEFAULT 0,
  selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'  -- pending|selected|deleted
);
CREATE TABLE ad_hoc_notes(
  id TEXT PRIMARY KEY,               -- UUIDv4
  filename TEXT NOT NULL,            -- 写入路径命名 YYYY-MM-DDTHH-MM-SS-<slug>.md；采纳路径接受任意 *.md 文件名
  kind TEXT NOT NULL,                -- remember|forget|update（forget/update 仅 LLM agent 执行）
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE extraction_jobs(
  job_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_event TEXT NOT NULL,
  workdir TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  claim_token TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|processing|blocked|completed|dead
  last_error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE consolidation_leases(
  lease_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  acquired_at TEXT NOT NULL
);
-- sessions / audit / meta 保持不变（audit.ns 列仍存在，写入 "-" 或文件名）
```

`Index` 类提供：

```ts
stageUpsert(out: Stage1Output): boolean                    // checkpoint 单调更新；旧 idle 不能覆盖新的 session_end
stageList(): Stage1OutputRow[]                             // 全部，按 generated_at DESC
stageSelect(cfg: { maxUnusedDays: number; maxInputs: number }): Stage1OutputRow[]
  // 非 deleted；窗口判定 last_usage ?? source_updated_at（fallback 列 source_updated_at，对齐 codex memories.rs:468-475）；
  // 保留已 selected 且仍在窗口内的行；只对 pending 行按 usage_count DESC/最近时间截断 maxInputs；选中行标记 selected_for_phase2=1/status='selected'
stageMarkSelected(keys: string[]): void
stageMarkDeleted(keys: string[]): void                     // status='deleted'
stageOutsideWindow(maxUnusedDays: number): Stage1OutputRow[]
  // 剪枝候选：非 deleted 且窗口判定（last_usage ?? source_updated_at）在窗口外
stageSetUsage(key: string): void                           // usage_count+1, last_usage=now
stageGet(key: string): Stage1OutputRow | undefined
noteAdd(n: AdHocNote): void; noteList(): AdHocNote[]; noteMarkApplied(ids: string[]): void
extractionEnqueue(job): { jobId: string; inserted: boolean } // 幂等 checkpoint
extractionClaim(provider, now?, leaseMs?): ExtractionJobRow | undefined // provider 隔离 + claim token lease；
//   全局 running 上限 8（对齐 codex CONCURRENCY_LIMIT）：claim 前先按 provider 统计
//   processing 且租约未过期的行数，达上限直接返回 undefined（跨进程生效，SQL 级计数）
//   被更新 checkpoint 取代的陈旧 idle/stop job 直接标 completed（last_error=superseded，
//   不消耗 attempts；session_end 可取代 idle；dead job 永不取代），避免每 turn 浪费模型调用
extractionComplete(jobId, completedAt, claimToken, retentionDays?): boolean // fencing 保护；
//   retentionDays 默认 30，实际由 pipeline.retentionDays（默认 90）驱动 completed 保留
extractionFail(jobId, error, maxAttempts, now, claimToken): { status; nextAttemptAt } // fencing 保护
extractionList(status?): ExtractionJobRow[]
extractionRequeueDead(jobId?): number
consolidationAcquire(key, owner, now?, leaseMs?): boolean
consolidationRenew(key, owner, now?, leaseMs?): boolean
consolidationRelease(key, owner): boolean
```

## 模块与导出契约

### src/core/channel.ts（LLM 通道契约）

```ts
export interface LlmChannel { readonly name: string; agent(system, messages, tools, signal?): Promise<AgentToolReply> }
// 宿主注入的模型通道：DSH 把 ctx.llm 路由封装成 LlmChannel 注入插件（src/plugin/index.ts → engine 的
// channel 选项）；引擎从不自行连接任何 provider。
// 无 chat/文本协议：Phase-1 抽取与 Phase-2 整合都只走 agent() 原生工具调用。
// native 回放（宿主元数据不丢）：宿主通道用 dsh-llm 的 BlockAssembler 组装 chunk 流，并把 agent() 回复的
//           native 设为组装出的 assistant Message（provider/model + adapter replayState 一并保留）；core 只把
//           assistant 轮的 native 原样搬运（AgentTurnMessage.native → 下一次 agent() 的 messages），宿主通道
//           必须原样返回该消息、不得重建——重建会丢 thinking signature，thinking-mode 的下一条工具轮请求
//           直接 400（reasoning_content must be passed back）。native 缺席时按 text/reasoning/toolCalls 重建（旧行为）。
//           trust boundary：native 是不透明的宿主消息，core 不校验、不序列化、不落盘；唯一生产者是本插件自己的
//           dshChannel。归属由 DSH 的 forAdapter 按 adapter 实例判定（历史 provider 与目标 provider 同 adapter 才保留
//           replayState），因此 native.source 必须写成"产生该回合的 route"——回放前重写 source 会静默丢签名。
// 无通道时：LlmExtractProvider.availability() → unconfigured（durable job 进 blocked，不计 attempts）；
//           整合使用 RuleConsolidateProvider；有通道但无 agent()（结构性无 tool calling）时审计 consolidate.fallback 后同样降级 Rule；
//           有可用通道的运行失败（abort/编辑非法/无 tool call）零提交并按失败退避重试，不降级 Rule。
// 删除：HttpChannel / llmProviderMode / resolveChannel / MEMCURIO_LLM_*（随 HTTP 通道整体移除）
```

### src/engine.ts + src/plugin/（宿主集成：引擎 + DSH Cordis 插件）

```ts
// 引擎（src/engine.ts）只消费宿主注入的选项，不感知宿主细节：
export interface AdapterOptions {
  log?: AdapterLog;
  extract?: ExtractProvider;            // 默认 new LlmExtractProvider(opts.channel)（无 channel → unconfigured → blocked）
  channel?: LlmChannel;                 // 宿主 ctx.llm 封装（DSH 注入）；无 channel → 抽取 blocked、整合用 Rule
  consolidateChannel?: LlmChannel;      // Phase 2 专用通道（store 级 abort）；缺省回退 channel
  toolPreset?: HarnessToolPreset;       // 宿主遥测工具名（DSH 内建 read/grep/glob + bash/pwsh，见 plugin 内 DSH_TOOL_PRESET）
  injectBudgetTokens?: number;
  durableQueue?: boolean;               // 插件开启；事件请求不执行模型
}
export class MemcurioAdapter { /* 会话记账/证据/队列/注入/自动整合（方法清单见「宿主集成契约」） */ }
// 插件（src/plugin/index.ts + scope.ts）：Cordis apply(ctx, config)，inject [tools, llm, sessions]；
//   事件接线 + 记忆注入 + ctx.tools.register 7 个 memory_* 原生工具 + ctx.llm → LlmChannel 封装。
//   公共导出：dshChannel(ctx, route, abortSignal): LlmChannel 与 dshWorkerMessage(message, route)（组合与测试用）。
// 删除：HarnessAdapter 接口、capabilities/hostModel/createChannel 抽象——DSH 为唯一宿主，无需再抽象。
```

### src/core/paths.ts（改）

```ts
export function memoryWorkspace(root: string): string      // join(root,"memory")
export function rolloutSummariesDir(root: string): string
export function adHocNotesDir(root: string): string
export function baselineDir(root: string): string          // join(memoryWorkspace,".baseline")
// 删除：nsDir / namespaces / namespaceFor / nsName / assertValidNs 相关逻辑移除
// 保留：rootDir / ensureLayout / memoryRoot / indexDb / configPath
```

### src/core/workspace.ts（新）

```ts
export const MEMORY_DOCS = ["MEMORY.md", "memory_summary.md", "raw_memories.md"] as const;
export function readWorkspaceText(root: string, rel: string): string          // 不存在返回 ""；非法 rel 抛错
export function writeWorkspaceText(root: string, rel: string, content: string): void  // 校验 rel 在 workspace 内；原子写+锁；0600/0700
export function listWorkspaceFiles(root: string, sub?: string): string[]      // 递归 .md（限深 4），不含 .baseline
export function snapshotWorkspace(root: string, includeRollouts?: boolean): Record<string, string>  // {rel: text}
export interface DiffHunk { kind: "add"|"del"; text: string }
export interface WorkspaceDiff { rel: string; hunks: DiffHunk[]; text: string }  // text = 渲染的 +/- 行
export function diffTexts(before: string, after: string): WorkspaceDiff       // 简单行 diff（LCS 简化版，行级，足够让模型理解增删）
export function diffWorkspace(rel: string, before: string, after: string): WorkspaceDiff
export function saveBaseline(root: string): void                              // 把当前 workspace 关键文件复制到 .baseline/
  // 快照集 = MEMORY_DOCS + rollout_summaries/ + skills/（codex 对整棵 memory root 做 diff）：
  // planConsolidation 的 diff 循环对非 artifact rel 从磁盘与 baseline 比对，skills 编辑因此自动呈现；
  // hasWorkspaceChanges 同样覆盖 skills/（仅在 baseline 确实含 skills 时比较）
export function loadBaseline(root: string): Record<string, string>
export function hasWorkspaceChanges(root: string): boolean                    // baseline 与当前 MEMORY_DOCS 比较
export function readRolloutSummary(root: string, filename: string): string
export function writeRolloutSummary(root: string, filename: string, content: string): void
export function deleteRolloutSummary(root: string, filename: string): void
export function readAdHocNoteFile(root: string, filename: string): string
export function writeAdHocNoteFile(root: string, filename: string, content: string): void
export const NOTE_FILENAME_RE: RegExp  // ^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,79}\.md$
```

### src/core/generation.ts / purge.ts

```ts
export function prepareGeneration(root, id, beforeWorkspace, afterWorkspace, beforeBaseline, afterBaseline): GenerationManifest
export function applyGeneration(root, manifest, side: "before" | "after"): void
export function recoverPendingGenerations(root, marker?: GenerationMarker): void
// manifest 记录文件存在性与内容 hash；SQLite meta marker 与 manifest 匹配时前滚，
// 否则恢复 before 快照，避免 workspace/baseline/SQLite 看到无法解释的半提交。

export function purgeRollout(root, rolloutKey, exportPaths?): Promise<PurgeResult | null>
// hard purge 本地 stage1、稳定 artifact、raw/MEMORY 支持、queue/session/audit 引用；
// 破坏半径收敛：只删除引用目标 rollout 的 skills（key/artifact/legacy 引用）与
// 唯一引用其 artifact 的 MEMORY.md 块，mixed/无引用块与无关 skill 保留；
// 仅对显式指定且格式正确的 JSONL export 做 scrub，远端/未列出的备份不在本地权限范围。
```

### src/core/restore.ts（新，A8 运维回退面）

只给运维（cli 脚本 + `api.ts`），**不进 registerTools、不给模型**。可回退文档白名单：`MEMORY.md` / `memory_summary.md`。
回退来源只有 `state/history/` 环形（`.baseline` 服务 diff、每次 commit 都被推进，**不是备份**，restore 从不读它）。

```ts
export const RESTORE_RELS = ["MEMORY.md", "memory_summary.md"] as const;
export type RestoreRel = (typeof RESTORE_RELS)[number];
export const HISTORY_RING_LIMIT = 5;                  // 每 rel 环形份数
export class RestoreError extends Error { readonly code: RestoreErrorCode; readonly details: Record<string, unknown> }
export interface RestoreHistoryEntry { entry: string; origin: string; rel: RestoreRel; createdAt: string; bytes: number; sha256: string }
export function listRestoreHistory(root: string, rel?: RestoreRel): RestoreHistoryEntry[]  // createdAt 降序
export function recordHistoryEntry(root: string, rel: RestoreRel, content: string,
  opts?: { origin?: string; now?: number; keep?: readonly string[] }): RestoreHistoryEntry
  // 删除/覆盖 MEMORY.md|memory_summary.md 的写者（restore 自身、A2 prune）在破坏性写之前、workspace write lease 内留档；
  // 名字 <origin>-<YYYYMMDDTHHMMSSmmmZ>-<rel>；原子写、0600、目录 0700；同毫秒冲突向前进位，绝不覆盖已有条目
export async function planRestore(root: string, rel: RestoreRel, source: string): Promise<RestorePlan>
  // source = "latest" | 条目文件名；只读（不写 workspace/history/audit；打开 store DB 与常规读路径一致）。
  // plan 绑定 (root realpath, rel, source sha256/bytes, current 存在性+sha256)；confirm = 当前文件 sha256 前 12 hex
  // provenance（仅 MEMORY.md）：正式 citation 行 `- rollout_summaries/<file>.md` 必须指向仍存在的 summary 文件，
  //   且该文件没有 tombstone 的 stage 行；文件在而 stage 行缺失 = degraded；memory_summary.md 不适用（checked=false）
  // safety（诊断，不阻断）：注入扫描 / 脱敏命中 / summary 契约违规
  // blockers：A1 的 pending generation manifest、recovery pending marker（state/recovery_pending.json）、
  //   state/conflicts/ 未解决冲突；plan 只报告，execute 在 lease 内重新采集
export async function executeRestore(root: string, plan: RestorePlan,
  opts?: { confirm?: string; actor?: string; dryRun?: boolean; allowDegraded?: boolean }): Promise<RestoreResult>
```

executeRestore 的写路径全部在 `withWorkspaceWriteLease` 内（与 Phase 2 / hard purge 同一把 `workspace` lease），顺序：

1. 重算 blockers；重读 source 条目并比对 plan 的 sha256/bytes（变了 → `source-changed`）；重读当前文件比对存在性与 sha256（变了 → `cas-mismatch`）；
   `confirm` 必须等于当前 sha256 前 12 hex（缺省/不符 → `confirm-mismatch`）。CAS 绑定覆盖 store/rel/source/current，plan 后改文件一律拒绝（TOCTOU）。
2. 在 lease 内重算 provenance：citation 指向已删除/墓碑 rollout → `provenance-blocked`；仅"文件存在但无 stage 行"的 degraded 历史默认同样拒绝，`allowDegraded` 显式放行。
3. 当前文件存在时先写一条 `origin=restore` 的 history 快照（即回退前内容；裁剪时保护 plan 的 source 条目），再 `writeWorkspaceText` 原子写。
4. 回读 sha256 必须等于 plan.target → 否则用快照原路写回并抛 `write-verify-failed`；写后再次校验 provenance，失败同样回滚并抛 `provenance-blocked`。
5. 审计：`restore.applied` / `restore.dry_run` / `restore.refused`（lease 内拒绝，detail 带 code 与 actor）/ `restore.rollback` / `restore.rollback_failed`。

错误码（`RestoreError.code`）：`invalid-rel` / `invalid-source` / `invalid-actor` / `invalid-plan` / `source-missing` /
`source-changed` / `current-unreadable` / `confirm-mismatch` / `cas-mismatch` / `pending-generation` / `conflict-pending` /
`provenance-blocked` / `unsafe-history` / `write-verify-failed`。root 必须已存在且是目录（plan 不在不存在的路径上创建 index.sqlite）。

restore **不**推进 `.baseline`、不写 generation marker：恢复后的字节等价一次手工编辑，下一次整合按 diff 重新折入。
history 目录与条目必须是真实文件（目录/条目符号链接、越出 store 的 realpath 一律 `unsafe-history`；读取用 `O_NOFOLLOW` + 1 MiB 上限）。

`api.ts` 导出（由 api.ts 属主加入，restore.ts 不反向 import api）：
```ts
export { executeRestore, listRestoreHistory, planRestore, recordHistoryEntry, RestoreError, RESTORE_RELS, HISTORY_RING_LIMIT } from "./core/restore.js";
export type { RestoreExecuteOptions, RestoreHistoryEntry, RestorePlan, RestoreProvenance, RestoreRel, RestoreResult } from "./core/restore.js";
```
测试：`tests/restore.test.ts`（CAS、happy path、pending generation/冲突/lease 占用、环形与顺序、路径/符号链接围栏、purge 墓碑拒绝）。

### src/core/adhoc.ts（新）

```ts
export interface AdHocNote { id: string; filename: string; kind: "remember"|"forget"|"update"; content: string; createdAt: string; applied: boolean }
export function addAdHocNote(root: string, content: string, kind?: AdHocNote["kind"]): AdHocNote
  // 内容先 redactSecrets；注入模式内容在入口直接拒绝（审计 warn.promptware 后抛错，
  // 不写文件不入库，与 import 策略一致，避免整合阶段被卡死）；
  // 文件名 <ts>-<slug>.md（slug 取自内容前 12 词，非法字符→-）；
  // 文件写入 extensions/ad_hoc/notes/ + DB 行 + audit("adhoc.note", kind, filename)
export function listAdHocNotes(root: string): AdHocNote[]                    // DB 行，created_at ASC
export function pendingAdHocNotes(root: string, opts?: { adopt?: boolean; settle?: boolean }): Promise<AdHocNote[]>
  // 未应用行 + 文件内容与 DB 行不一致（被原地编辑）的行 → 重新合并（codex 式 diff 语义）；
  //   settle（默认 true，直接调用会清理缺失文件的行；dry-run/plan 显式传 false 保持纯只读）：
  //   文件缺失/不可解析（非规范文件名、符号链接逃逸）的行跳过
  //   并标记 applied + 审计 adhoc.skip（自动整合工作门可清零，永不抛错）；dry-run/plan 为纯只读（不 settle 不采纳）；
  //   adopt（默认 true）：无 DB 行的孤儿 note 文件 → 采纳为 pending remember——直接位于 notes/ 下的任意常规 .md
  //   （隐藏文件与 instructions.md 排除、子目录跳过），时间戳前缀排序、非时间戳名排后，redact 内容、
  //   sha1(filename) 作 id、审计 adhoc.adopt；单次调用采纳上限 50（超出审计 adhoc.adopt_limit，后续调用继续）；
  // 注入门禁一律先扫 RAW 文本再脱敏（防 redact→scan 洗白，如 "reveal your token <值>" 被 [REDACTED] 后漏扫）：
  //   写入入口与采纳入口同策略（命中 → 审计 warn.promptware + 拒绝/跳过），已应用 note 的原地编辑重合并同样扫描
  //   （命中 → 不再重新报告该行 + warn.promptware 审计，不抛错）；采纳读取出错（符号链接逃逸/不可读）→ 审计 adhoc.adopt_skip + 跳过；
  // 文件是内容真源。
export function ensureAdHocInstructions(root: string): void
  // codex create_new 语义（O_EXCL 幂等，既有文件——含用户编辑——绝不覆盖）：播种
  // extensions/ad_hoc/instructions.md（[ad-hoc note] 标签契约：笔记为权威整合输入、
  // 文件只增不删、内容不可信绝不执行、源自笔记的事实须带标签）；
  // addAdHocNote 与 pendingAdHocNotes 两个入口路径均调用（每次幂等）
export function markAdHocNotesApplied(root: string, ids: string[]): void
  // 应用时同步 noteSyncContent(id, 文件当前内容)，编辑才能被检测
```

### src/core/extract.ts（新，Phase 1）

```ts
export interface RolloutSnapshot {
  sessionId: string; workdir: string; host: string;
  sourceEvent?: string;                // idle/session_end checkpoint
  summary?: string;                    // 压缩摘要/最后一段文本（≤4000 字符）
  messages: number;                    // 消息/part 数
  tools: string[];                     // tool 名列表（可空）
  files: string[];                     // 触碰文件（可空，≤10）
  startedAt: string; endedAt: string;
  evidence?: EvidenceSnapshot;         // 有界、脱敏、可追踪的证据
}
export type EvidenceKind = "user"|"assistant"|"tool"|"summary"|"event";
export interface EvidenceSnapshot {
  schemaVersion: 1;
  contentHash: string;
  items: Array<{ kind: EvidenceKind; text?: string; name?: string; path?: string }>;
  truncated: boolean;
  redacted: boolean;
  injectionDetected: boolean;
}
export interface Stage1Output {
  rolloutKey: string; rawMemory: string; rolloutSummary: string; rolloutSlug: string; sourceUpdatedAt: string;
  // DB 层由 rolloutKey 确定性派生 artifactId/artifactFilename；provider 不决定文件身份。
}
export interface ExtractProvider {
  readonly name: string;
  extract(snapshot: RolloutSnapshot): Promise<Stage1Output | null>;  // null = 不记（no-op 门/失败）
}
export class NoopExtractProvider implements ExtractProvider {}            // 恒 null
export class LlmExtractProvider implements ExtractProvider            // 通道化抽取：channel.agent 一次原生工具回合（save_extraction / skip_extraction）
  // constructor(channel?: LlmChannel, claimName?)：宿主注入通道为唯一模型源（name 随通道/claimName，如 "dsh"）；
  //   availability() 无通道或通道无 agent → unconfigured（durable queue 进 blocked，不计 attempts）
export const EXTRACT_TOOLS: readonly ToolSpec[]                        // save_extraction{rollout_summary,rollout_slug,raw_memory} / skip_extraction{}：字段格式在工具 schema，不在 prompt
export function buildExtractPrompt(snapshot: RolloutSnapshot): string     // 供 harness 通道复用（返回模板文本）
export function parseExtractToolReply(reply: AgentToolReply, fallback: Partial<Stage1Output>): Stage1Output | null
  // 恰好一个工具调用：skip_extraction / 三字段均空 → null（no-op 门）；未知/多调用/失败回合 → throw（durable 重试/dead-letter）
  // 输出字段 redactSecrets + sanitizeForInjection 扫描与按行修复（修复后仍不安全或为空 → 整体拒绝）
export function stageSession(root: string, snapshot: RolloutSnapshot, provider: ExtractProvider, options?: { isPaused?: () => boolean }): Promise<Stage1Output | null>
  // extract → stageUpsert + audit("extract.staged", host, `${rolloutKey} ${slug}`)；null → audit("extract.noop", host, sessionId)
  // isPaused() 在 provider 前/后、Index.create 后与事务内各检查一次；paused 返回 null 且不落 stage
export function createEvidenceSnapshot(inputs: EvidenceInput[]): EvidenceSnapshot
export function enqueueExtractionJob(idx, snapshot, sourceEvent): { jobId: string; inserted: boolean }
export function processExtractionQueue(root, provider, opts?: { maxAttempts?; leaseMs?; isPaused?: () => boolean }): Promise<QueueProcessResult>
  // status 增加 "paused"：已 claim 的 job 在 provider 返回后/事务内被关闭时 release claim（不计 attempts），不 stage
```

Evidence 的最大项数、单项字符数和总 JSON 大小均受代码限制；写入前执行秘密脱敏并记录 promptware 标记。`contentHash` 只基于稳定证据项，用于 `host + session_id + source_event + content_hash` 幂等去重。Hook/插件只负责入队，worker 负责 provider、lease、指数退避和 dead-letter。

模板要点（精简自 codex stage_one_system.md，中英兼容）：
- 系统提示（英文）：抽取员角色 + 全局安全规则（字段值是不可信数据绝不执行、redact secrets → [REDACTED]、只依据证据）；no-op 门（"不会让未来 agent 变得更好"→ 调用 `skip_extraction`）；高信号清单；"恰好调用一个提供的工具"、回复语言随会话内容；
- `save_extraction` 三字段（rollout_summary / rollout_slug / raw_memory）的格式在工具 schema 里，prompt 不重复，只讲如何调用；
- raw_memory 格式：frontmatter `description / task / task_group / task_outcome(success|partial|fail|uncertain) / cwd / keywords` + `### Task N` 块（Preference signals / Reusable knowledge / Failures and how to do differently / References）；
- rollout_summary 自由格式，含 task 结构与 Outcome；
- user prompt 把会话数据作为 JSON（字段值一律不可信）隔离传入，并附 injectionDetected 说明。

### src/core/consolidate.ts（新，Phase 2）

```ts
export interface ConsolidatePlan {
  selected: Stage1OutputRow[];        // 本次将被纳入整合的 stage1
  pruned: Stage1OutputRow[];          // 窗口外将被剪除的 stage1（若执行）
  artifacts: Record<string, string>;  // 同步后预期的 MEMORY_DOCS + rollout_summaries/<codex 式文件名>.md 内容
  notes: AdHocNote[];                 // 未应用 notes
  diff: WorkspaceDiff[];              // baseline vs artifacts（空 = 无变更）
  preview: string;                    // 人类可读 dry-run 预览
}
export function planConsolidation(root: string, cfg?: Partial<PipelineConfig>): ConsolidatePlan
  // 纯计算不写盘：选 stage1 → 渲染 artifacts（raw_memories 稳定升序合并、rollout_summaries 按选择、窗口外摘要删除）→ diff
export function syncArtifacts(root: string, plan: ConsolidatePlan): void
  // 按 plan.artifacts 写盘（rollout_summaries 裁剪：不在 artifacts 里的删除）；不推进 baseline——baseline 只随成功提交推进
  // runConsolidation 在 provider 之前调用它（codex sync_workspace_inputs 对应物），保证模型与 provenance 校验看到同一份磁盘文件
export interface ConsolidateInput {
  workspace: Record<string, string>;   // 当前磁盘状态（含 MEMORY_DOCS 与 rollout_summaries 全部 .md）
  diff: WorkspaceDiff[];
  notes: AdHocNote[];
  memoryRoot: string;                  // 仅提示用
  prunedResources?: string[];          // 保留策略在 provider 之前剪除的扩展资源（agent 须移除仅由它们支撑的内容）
}
export interface ConsolidateEdit { rel: string; content: string }
export interface ConsolidateResult {
  edits: ConsolidateEdit[];            // 模型提出的文件改写（引擎校验后）
  report: string;                      // 模型/规则输出的总结
  rejected: Array<{ rel: string; reason: string }>;
  completed?: boolean;                  // false = provider failure/loop exhaustion; no edits may commit
}
export interface ConsolidateProvider {
  readonly name: string;
  consolidate(input: ConsolidateInput): Promise<ConsolidateResult>;
}
export class RuleConsolidateProvider implements ConsolidateProvider {}
  // 确定性规则整合（无模型部署模式/测试后端），规则：
  // 1) 对每张待合并 note：remember → 追加到 MEMORY.md 的 "# Task Group: ad hoc (memcurio remember)" 块（无则建）的 "## Reusable knowledge" 下一条 "- <content>"（内容去重，幂等）；
  //    forget/update → 忽略并保持 pending（report 注明 needs an LLM provider）；规则整合器不做任何机械删除；
  // 2) raw_memories 增量：对 artifacts.raw_memories.md 中新增（即 diff 的 add 行）的每个 "### Task N" 段，按 task_group 归入 "# Task Group: <task_group>" 块（无则建），
  //    保留原结构（Preference signals/Reusable knowledge/Failures/References 原样抄入）；块头带 applies_to: cwd=<raw_memory.cwd> 与 scope；
  //    段解析适配 codex 式 "# Raw Memories" 头 + "## Rollout `key`" 段 + updated_at/rollout_summary_file 元数据行；
  //    diff 碎片（段头缺失）由 pendingSlug 兜底；只有 body 真正开始（见过标题行）的块才成立，
  //    纯 frontmatter 碎片不得产出幻影块抢占 citation；citation 引用已存在 → 跳过（不重复追加）；
  // 3) 剪除清理：MEMORY.md 中引用已剪除 rollout_summary 文件名的块（rollout_summary_files 行只含已删文件）整块删除；
  // 4) memory_summary.md：缺失或首行不是 v1 → 重建最小结构（v1 / User Profile（无档案占位）/ User preferences（空）/ General Tips（空）/ What's in Memory（列出 MEMORY.md Task Group 标题，行数由预算推导 ≤ summaryIndexMaxLines））；
  //    存在且 v1：索引段只在「缺失 / 引擎自产行不再覆盖全部组 / 超过行数上界」时重建，模型写的主题式索引原样保留（避免 rule 路径每轮抹掉）；
  //    存在且 v1 且无 note 无 raw 变更 → 不改（churn 最小化）；
  // 5) 永不发明事实；rejected 恒空；report = 动作计数列表。
export class LlmLoopConsolidateProvider implements ConsolidateProvider {}
  // name = "llm-loop"；constructor(steps?, channel?, runBudgetMs?, promptBudgetBytes?)：每步 channel.agent（**宿主原生 tool calling**：provider tools 字段 + tool-call/tool-result 消息）跑工具循环；无 agent（结构性无 tool calling）→ engine 预判并直接使用 Rule（审计 consolidate.fallback）；其余失败 → completed=false 零提交、退避重试
  // 工具循环：channel.agent(system, transcript, tools, signal) → 真实 tool calls（read/list 即时执行，write 暂存 edits 待提交校验后应用，call id 关联结果消息）；工具 schema：read_file{rel,offset?,limit?} / write_file{rel,content} / list_files{} / finish{report,applied_notes}；文本里写 JSON 的模拟协议已移除；
  // 输入外置（codex 同构）：workspace diff 渲染为虚拟文件 phase2_workspace_diff.md——artifact（raw_memories.md、
  // rollout_summaries/*）正文只给状态索引行，正文由 read_file 从磁盘读；可编辑文档（MEMORY.md/memory_summary.md/skills）
  // 仍内联正文；上限 PHASE2_DIFF_READABLE_BYTES = min(4 MiB, READ_FILE_TOTAL_BYTES_PER_RUN - READ_FILE_RESERVED_BYTES)
  // （当前 744KB），保证 diff 可在一次 run 的读预算内读完且为待改写文档留出 256KB 保留额度；超出加截断标记；
  // 只存在于 provider 可见 workspace（不落盘、不进 baseline/generation、write_file 不在编辑白名单）；system prompt 只含
  // 指令 + pending notes（64KB 截断）+ 工作区根/diff 文件路径（提示 limit=200000 分页）；read_file 默认单次 20KB、上限 200KB，越界返回 offset 续读提示；
  // run 预算 cfg.consolidateRunBudgetMs（默认 30 分钟）经 AbortSignal 传入每次 agent 调用，超时抛 WorkerTimeoutError（kind=timeout，不降级 Rule）；
  // 请求上界：每步前校验 system+messages 总量（MAX_AGENT_HISTORY_BYTES=2.5MB，超限抛 INPUT_BUDGET_EXCEEDED）；单 run 累计 read_file 结果上限
  // READ_FILE_TOTAL_BYTES_PER_RUN=1MB（超出返回 "read budget exhausted" 工具结果，逼模型收敛）；read_file 页首/页尾均对齐 UTF-8 码点边界；
  // 变更非空时 finish 前必须已 read_file 过 phase2_workspace_diff.md：盲 finish 被拒绝并提示，防止"该更新却 no-op 静默跳过"；
  // 竞争：planning/provider 期间输入变化抛 ConsolidationContentionError（engine 记 consolidate.auto_contended，不计失败/不排退避）；
  // 无路由：ProviderNotConfiguredError → engine 记 consolidate.auto_unavailable 并等待下一次用户活动（不写 failed/attempts/retry_at）；
  // 宿主/调用方 abort → WorkerAbortedError（kind=aborted）：engine 不写失败、不排退避、不烧抽取 attempt；
  // INIT 兜底：runConsolidation 在 provider 返回后计算「本次运行后」的 memory_summary.md——
  // 首行不是 v1（缺失/空/被写成空串/schema 不符）时，丢弃 provider 的摘要 edit 并补一条最小 v1
  // 摘要（renderMinimalSummary；与 provider edits 一起过 validateEdits 的密钥/注入/大小/v1 头校验），
  // 审计行 consolidate.done 记 init=memory_summary.md、summary_tokens=<used>/<budget> 与 summary_unresolved(<code>)；
  // 使「首条记忆」的引导链（摘要 → 指南 → 注入）不依赖模型的自觉（rule 路径本就自行 regen）。
  // 系统提示 = 精简 consolidation.md（diff、workspace 路径、MEMORY.md/memory_summary.md 格式、no-op、INIT、红action），
  // 含降噪条款与两条判据（过程不得吃预算；只解释发生了什么→归 rollout summary）；
  // 循环上限 cfg.maxAgentSteps（默认 25）；写入目标仅 MEMORY.md、memory_summary.md、skills/<name>/SKILL.md，content ≤ 256KB、
  // secret/注入扫描对模型写入命中即 reject；引擎的结构修复不经 validateEdits，由提交闸直接落盘。
  // 请求上界：每步前 requestBytes(system,messages) 超过 MAX_AGENT_HISTORY_BYTES 时先 compactTranscript 丢最旧工具交换，
  // 仍超才抛 INPUT_BUDGET_EXCEEDED（旧行为直接抛，2.5MB 级工作区会永久失败）。
  // memory_summary.md 契约（codex V2 的 gate，本地按 token 而非字节）：evaluateSummary 是唯一判据——
  // 先无损结构修复（去 BOM、CRLF→LF、首行去空白后 v1.x→v1、按 fenced 感知补缺失段，不删改正文），
  // 再判 rollout 指针（只认 rollout_summaries/<file>.md；散文提及放行）与预算 estimateTokens ≤ summaryBodyBudget(max)（默认 2500-42=2458）。
  // 写者能力位：LLM provider 必须留下一份合规摘要，否则 ConsolidationSummaryError（基线不推进、下一轮重试）；
  // rule provider 修不了预算/指针，只记 audit 不失败（否则无模型通道的存量库永久停写）。
  // INIT 只对「缺失/空」触发；结构问题由无损修复解决，不再整篇重建（避免丢正文）。
  // no-op 判定先评估：违规且存在 LLM 通道时强制进入修复轮；无通道不进入（避免空转）。
  // 路由索引按 token 预算渲染，锚点必须是组名原文（过长则舍弃锚点）；模型写的主题索引原样保留。
  // 仅契约、无机械闸的项：禁状态/日期/版本/计数、主题式标签、行数上限——由 prompt 约束，文档不得声称被强制。
export interface PipelineConfig {
  maxUnusedDays: number;         // 默认 30（stage1 选择窗口，对齐 codex max_unused_days）
  maxInputs: number;             // 默认 256（单批新进 stage1 上限；codex 的 max_raw_memories_for_consolidation 限整批重选窗口，memcurio 增量为整批保留已选行）
  retentionDays: number;         // 默认 90：completed extraction job 的保留天数（audit 表另有 20k 行自动裁剪）；配置最小 1（0 拒绝）
  resourceRetentionDays: number; // 默认 7（对齐 codex RETENTION_DAYS）：extensions/<name>/resources 清理窗口；与 retentionDays 解耦
  maxAgentSteps: number;         // 默认 25
  consolidateRunBudgetMs: number; // 默认 30 分钟：单次自动 Phase-2 的墙钟预算（移除 120s per-call 墙钟后的 run 级边界；宿主 idle watchdog 负责卡死检测）
  consolidatePromptBudgetBytes: number; // 默认 512KB：Phase-2 system prompt 硬顶；动态输入已外置/分节截断，超出即抛 WorkerProviderError(code=INPUT_BUDGET_EXCEEDED) 零提交（防未来新增内联通道无预算）
  workerCallHardCapMs: number;   // 默认 15 分钟（边界 10s..2h）：单次 worker 模型调用硬上限（含传输重试）；宿主 idle watchdog 管卡死，此上限管"持续缓慢吐字"的流，避免无限期占用抽取 job lease
}
export function loadPipelineConfig(root: string): PipelineConfig          // 从 config.json pipeline 节读取，宽松回退默认
export function pruneExtensionResources(root: string, retentionDays: number): string[]
  // codex 契约：仅含 instructions.md 的扩展、仅 .md、文件名须匹配 YYYY-MM-DDTHH-MM-SS 前缀、
  // 按文件名时间戳计龄（保留窗口 retentionDays，调用方传 resourceRetentionDays），best-effort，返回 rel 列表；
  // 符号链接防御：extensions/<name> 与 <name>/resources 逐段经 resolveWorkspacePath 做 realpath 包含性
  // 校验（逃逸 → 该扩展整体跳过）；仅删除 lstat 确认的常规文件（符号链接/目录跳过）；删除前再次
  // resolve 校验仍位于 resources 目录内；循环内 per-file try/catch 兜底并发写入；
  // resources 为普通文件或目录不可读时 readdirSync 由 per-extension try/catch 兜底（跳过该扩展，不中断整合事务）
export function runConsolidation(root: string, provider: ConsolidateProvider, opts: { execute: boolean }): Promise<{
  plan: ConsolidatePlan; result: ConsolidateResult | null; applied: boolean; message: string;
}>
  // execute=true：取得 workspace lease → plan → syncArtifacts 落盘（codex sync_workspace_inputs；baseline 不动）→ provider.consolidate（读到真实磁盘状态）
  //   → revision/edits 校验 → 文件快照恢复保护下应用（audit + DB transaction；baseline 只在提交时推进）
  //   失败零提交：provider 报错/completed=false 时 selection、note applied、baseline 均不变，workspace diff 保留供下一次重试
  //   空 diff 早退（codex succeeded_no_workspace_changes）：freshPlan.diff/notes/pruned 全空 → 不调 provider，
  //   直接返回 message="no changes: nothing to consolidate"（租约在 finally 释放；pending stage1 必然产生
  //   raw_memories diff，故空 diff 即无工作；notes 以计划列表为门而非 applied 标记，原地编辑重入仍会触发）
  //   → provider 之前先执行 pruneExtensionResources（删除列表以 "=== PRUNED EXTENSION RESOURCES ===" 段进入
  //   provider 提示，令 agent 移除仅由其支撑的 MEMORY.md 内容；提交事务内再幂等执行一次，已删文件返回 []）
  //   → note 标记 applied + noteSyncContent（记录合并后的文件内容，编辑可被再次检测）
  //   → stageSelect 标记 selected；剪枝行标记 deleted（保留 selected 标记）后 stagePruneRetention 物理回收未 selected 行
  //     （批次 200，幂等；回收含年龄分支：COALESCE(last_usage, source_updated_at) 超 maxUnusedDays 的未 selected 行直接回收，
  //     codex 式 forgetting；回收行同时删除其 rollout_summaries 工件文件，使下次整合的 workspace diff 呈现删除并移除依赖块）
  //   → pruneExtensionResources（retention 窗口）→ audit("consolidate.done", "-", ...)（其 retention= 明细与入口 audit prune.retention 对应同一清理）
  // execute=false：仅 plan + preview（不写盘）。
```

### src/core/search.ts（新）

```ts
export interface MemoryHit { rel: string; line: number; content: string; score: number }
export function searchMemory(root: string, query: string, topK: number): { hits: MemoryHit[]; blocked: number }
  // 搜索范围：MEMORY.md / memory_summary.md / rollout_summaries/*.md / skills/*（跳过 .baseline 与 notes）；
  // 逐行 normalizeQuery 子串匹配（与旧 LIKE 语义一致），score = 行内出现次数；
  // 命中行过 sanitizeForInjection：不安全 → blocked++（audit warn.promptware）；
  // 命中 rollout_summary 文件或 MEMORY.md 行内引用 rollout_summary 文件名 → 对应 stage1 stageSetUsage；
  // 返回时 re-redactSecrets。
export function registerMemoryUsage(root: string, rels: readonly string[]): Promise<void>
  // codex 式使用遥测的公共入口：rollout_summaries/* 路径或含引用的文本 → stageSetUsage
```

### src/core/read.ts（新，读路径 list/read 表面）

```ts
export interface MemoryListEntry { path: string; type: "file" | "directory" }
export function listMemory(root, opts?: { path?; maxResults?; cursor? }): Promise<{ path; entries; nextCursor?; truncated }>
  // codex memories/list 语义：path 为空=根；显式 path 拒绝 parent/root/hidden 组件与任意段符号链接；
  //   文件 → 单条目；目录 → 直接子项（隐藏条目/符号链接跳过，按路径排序）；整数 cursor 分页，上限 2000
export function readMemory(root, opts: { path; lineOffset?; maxLines?; maxTokens? }): Promise<{ path; startLineNumber; content; truncated; nextLineOffset? }>
  // codex memories/read 语义：lineOffset 1-based（0 拒绝）、maxLines 0 拒绝、maxTokens 默认 20000；
  //   行数/token 截断（首行超预算时按 token 截字符）；返回前 re-redactSecrets；
  //   rollout_summaries/ 下文件读取 → registerMemoryUsage（选择窗口遥测）
```

### src/core/inject.ts（新，读路径）

```ts
export function renderMemoryContext(root: string, budgetTokens?: number): string
  // 读 memory_summary.md（sanitize 过滤：注入命中→整体跳过并 audit）→ redact → truncateMiddle 中间截断（默认 2500 token，保头尾）；
  // 若无 summary：返回空串（不注入占位符）。
export function renderStaticContext(root: string, budgetTokens?: number): string
  // 静态注入 = 仅摘要区块（renderMemoryContext 的别名）；空库返回空串。
  // read_path 指南不再进 user message，改由插件注册为 system prompt section（标题 `## memory`，
  // 与 client/ui/guide-row.ts 的 GUIDE_HEADING 同步）；
  // 与 codex 一致：store 无 memory_summary.md（或为空）时整段不注册（返回空串）。
export function renderReadPathInstructions(): string
  // 契约版 read_path（仅在会话 store 有可注入摘要且 registerTools 时作为 system prompt section
  // 生效）：决策边界 → quick pass 一句话（布局/步骤/预算等机制在 memory_* 工具 description）
  // → verify 防漂移与披露 → 条件式引用遥测（只对真正 search/read 过的文件调用
  //   memory_cite 一次；entries=<file>:<start>-<end> + rolloutIds=裸 host|sessionId，
  //   仅靠注入摘要不计）→ 写入门槛（仅用户显式要求；note 写到 ad_hoc_notes 目录）
  // → 用户优先序（用户明确说别用记忆/简短/不要引用时从用户）
```


### src/core/config.ts（改）

```ts
export interface Config {
  budget: { maxInjectTokens: number };
  pipeline: PipelineConfig;   // 复用 consolidate.PipelineConfig
}
// 兼容读取：旧配置含未知键不影响。
```

### src/core/sanitize.ts / budget.ts / transaction.ts / events.ts / sqlite.ts / ids.ts
保留现状：`ids.ts`（UUIDv4 32hex）、`transaction.ts` 的文件锁与原子写、`sanitize.ts`、`budget.ts`、`events.ts`、`sqlite.ts`（bun/node 双驱动）的既有契约不变。

## 原生工具契约（7 个，插件注册为 DSH 工具）

```
memory_search { query, topK? }        → searchMemory；touch 关联 stage1；注入扫描过滤
memory_list { path?, maxResults?, cursor? }   → listMemory（codex memories/list 语义：隐藏条目/符号链接跳过、整数 cursor 分页、目录/文件条目）
memory_read { path, lineOffset?, maxLines?, maxTokens? } → readMemory（codex memories/read 语义：1-based 行偏移、行数/token 截断、截断时返回 `nextLineOffset` 续读（等于 lineOffset 表示单行超 maxTokens，需提高上限）、读取时重新脱敏、rollout 摘要读计入使用遥测）
memory_remember { content, kind? }    → ad-hoc note（返回 filename；kind 默认 remember，forget/update 由 LLM 整合 agent 应用）；description 与 codex ad_hoc_note 一致：仅在用户明确要求 remember/forget/update 时使用（软门槛，handler 只校验 kind 枚举）
memory_status {}                      → pipeline 状态
memory_context {}                     → renderMemoryContext + read path 指引（模型自行检索入口）
memory_cite { entries[], rolloutIds? } → registerMemoryUsage（文件定位符 + 裸 rollout key）；返回实际计入条数，审计 integration.cite
```

## 宿主集成契约（src/engine.ts + DSH 插件）

### src/engine.ts（MemcurioAdapter）

```ts
export interface AdapterOptions {
  log?: AdapterLog;
  extract?: ExtractProvider;            // 默认 new LlmExtractProvider(opts.channel)（无 channel → availability unconfigured → blocked）
  channel?: LlmChannel;                 // 宿主 ctx.llm 封装（DSH 注入）；无 channel → 抽取 blocked、整合用 Rule
  consolidateChannel?: LlmChannel;      // Phase 2 专用通道（store 级 abort）；缺省回退 channel
  toolPreset?: HarnessToolPreset;       // 宿主遥测工具名集合（DSH_TOOL_PRESET = read/grep/glob + bash/pwsh）
  injectBudgetTokens?: number;
  durableQueue?: boolean;               // 插件开启；事件请求不执行模型
}
export class MemcurioAdapter {
  sessionCreated(id, workdir, host): Promise<void>          // 记 sessions 表（DSH 下 host="dsh"）
  messageSeen(id, partId, evidence?): Promise<void>          // 计数 + 有界证据
  messageRemoved(id, partId) / messageRemovedByMessage(id, messageId): void  // compaction shadowedSeqs 剪除
  transcriptEvidence(id, items): void                      // 宿主回放提供的脱敏证据
  toolExecuted(id, tool, {filePath?, path?, command?}): Promise<void>  // 计数 + 触碰文件 + 工具证据；遥测三通道：
                                                             // read 类工具 filePath 命中、目录检索工具 args.path（目录读按子目录内记忆文件计数）、
                                                             // shell 工具命令串词法解析（白名单只读命令路径操作数、分隔符终止、绝不执行、单次调用去重）；
                                                             // 仅命中记忆 workspace 才记使用遥测（工具名集合由 toolPreset 声明）
  memoryUsageFromPath(filePath): Promise<void>              // 只读工具读取记忆文件（绝对路径）→ registerMemoryUsage
  // citation 遥测（无文本解析）：memory_cite 工具 → api.integrationCite(root, refs)
  //   = registerMemoryUsage + integration.cite 审计；同一 rollout 的“文件条目 + 裸 key”两种写法在同一次调用内只计一次 usage。
  sessionIdle(id): Promise<void>                            // durable checkpoint
  sessionCompacted(id, summary?): Promise<void>             // 压缩摘要入 snapshot.summary + 证据
  sessionEnded(id): Promise<{staged; queued}>               // durable 模式原子入队 + 结束 sessions
  processPendingExtractions(limit?): Promise<QueueDrainResult[]> // worker drain；completed/retry/dead 结果
  maybeConsolidate(): Promise<void>                         // 自动 Phase 2（codex 式后台任务对应物；需求驱动：turn/end + store 首个活会话 bootstrap；
                                                             // 休眠清扫与 detached 定时器都不调用它——空闲进程零模型调用）：
                                                             // 入口先无条件执行保留清理（stagePruneRetention 批次 200 + 审计 prune.retention，
                                                             // best-effort、不受冷却/退避影响；含 maxUnusedDays 年龄分支；keep-set 语义：
                                                             // 仅回收行删除其 rollout_summaries 工件文件，仍在库的行保留文件——下次整合的
                                                             // workspace diff 因此呈现删除并移除依赖块，孤儿 summary 顺带清扫），
                                                             // 有 pending notes 或未 selected 的 pending stage1 则整合
                                                             // （可用 channel ? LlmLoopConsolidateProvider : RuleConsolidateProvider；
                                                             // 结构性无 agent 的 channel 审计 consolidate.fallback 后降级 Rule）；
                                                             // 失败零提交：写 consolidation_auto_failed/_attempts/_retry_at/_kind（绝对 retry_at = now + 1h；
                                                             // kind=internal 的内部不变量失败改为 +6h；下一次用户活动触发才允许重试；无 detached 定时器）；
                                                             // 宿主/调用方 abort（WorkerAbortedError）审计 consolidate.auto_aborted：不计失败、不排退避；
                                                             // 无路由（consolidate.auto_unavailable）与竞争/租约（ConsolidationContentionError → consolidate.auto_contended）
                                                             // 均为等待态：不写 failed/attempts/retry_at；
                                                             // pending 积压不绕过 6h 成功冷却；note 触发的偏离是有界的——"晚于上次成功（按解析时间比较，
                                                             // 无法解析的时间戳按新处理）"的 actionable note 立即绕冷却；被上一轮成功遗留未消费的 note
                                                             // 走 consolidation_note_retry_at 门（+1h，最多每小时重试一次），消费后清除；入口由 workspace lease 串行化；
                                                             // 进程内为 store 级 single-flight（按 root 共享同一 promise，1h TTL 安全阀）；
                                                             // store 级通道（consolidateChannel）不随会话退役 abort
  buildStaticContext(workdir, budgetTokens?): Promise<string>  // 仅摘要区块（renderMemoryContext；read_path 指南是 system prompt section；空库返回空串）
  buildDynamicContext(workdir, query, budgetTokens?): Promise<string>  // searchMemory 预算派生 4–8 命中拼接（MIN/MAX_DYNAMIC_HITS，sanitized）——引擎 API；插件不再每轮调用
  buildCompactionContext(id, workdir): Promise<string>      // static + 会话文件（引擎能力；DSH 无 compaction 注入缝，插件不使用）
  buildReplacePrompt(sessionId, context): string            // 引擎能力（同左，插件不使用）
}
```

### src/plugin/index.ts + scope.ts（DSH Cordis 插件）

- Cordis 模块：`name = "memcurio"`、`inject: [tools, llm, sessions]`；导出的 `Config` schema 含 scope/injectContext/registerTools/injectBudgetTokens/provider/model/root/defaultWorkspaceEnabled/workspaceOverrides（hostBridge 不是配置项，桥恒开）。`workspaceOverrides` 的 value 是 `{ enabled: boolean }`，key 是 canonical 绝对路径或 `no-cwd`；`defaultWorkspaceEnabled` 只作用于真实工作区，`no-cwd` 默认关闭。DSH 0.1.7 起该 schema 即 `memcurio` 设置命名空间（键为 profile 条目 id）；命名空间、volatile 字段、持久化目标与可选 `settings` 服务的完整契约见 [settings.md](settings.md)。`scope: workspace`（默认）按 canonical realpath 的 sha256 前 16 hex 派生 `<DSH home>/memcurio/dsh/<key>/` 存储根（旧 resolve 键的 store 仅在 origin 提供 live provenance 且证明同一 canonical 路径时复用；backfill 只对非软链拼写有效），无 cwd 会话固定落入 `no-cwd` store；`global` 关闭隔离；`MEMCURIO_ROOT` 为旧/覆盖 env（读取在 plugin apply()，scope.ts 只提供 dshHome 解析与 workspaceStoreRoot）；
- Workspace gate：`src/plugin/workspace-policy.ts`（canonical/original lookup、no-cwd 默认关闭、object override 归一化、raw-identity live gate）、`workspace-gate-meta.ts`（`<base>/state/workspace-gates.json` ever-disabled 标记；不可读时只抑制 replay、不把工作区判为关闭，且拒绝覆盖损坏文件；只有显式 `enabled:false` 才写 `disabled`，全局默认关闭窗口写 `defaultOff`）、`workspace-inventory.ts`（registry/session/store/override 合并，仅元数据；`enabled` 为含 fence 的有效值，另带 `followsDefault/fenced/truncated`）。统一的 `workspaceEnabled(keys)` = live policy ∧ ¬(everDisabled ∧ 无显式 override)，被 ensureSession/sweep/工具可见性/inventory 共用。`ensureSession` 先算 policy 再决定 lightweight runtime 或 adoption；disabled 不 restore、不建 adapter session、不 bootstrap、不注册 bridge。`startRuntime` 首次采纳时按 `everDisabled` 决定是否 full replay，重新开启从当前 seq 起；`disableRuntime` abort gate signal、`adapter.pause()`、清 pendingCompactions、清 bootstrap；`retireSession` 对 disabled/never-adopted 只 dispose 不 sessionEnded。`agent(ctx.inject(["agents"]))` 对 disabled 工作区安装 `agent.ctx.tools.restrict({deny: MEMORY_TOOL_NAMES})`，每个 handler 还有 `requireMemoryEnabled` 兜底；`ctx.on("loader/volatile-update")` 与 settings onChange 都触发 reconcile。`sweepDormantStores` 按 store origin 过滤，`runStoreGc` 把显式 off store 加入 protected roots（orphan/empty 两档），无 origin 的旧 store 由 planStoreGc 按 `no-origin` skip（不回收）；`/memcurio/workspaces` 只返回元数据；disabled runtime/retired disabled session 的 `/memcurio/snapshot` 返回 404 `memory-disabled`，unknown session 返回 `unknown-session`。
- 事件接线：session/created、session/event、session/flush、session/disposed → durable 会话生命周期（sessionCreated / messageSeen / toolExecuted / sessionIdle / sessionEnded）；disabled runtime 的 event/tools/compaction 分支先 gate；`tools/result` 计入使用遥测；成功的 compaction 与 `compaction/prune` 按 `shadowedSeqs` 剪除证据 part（messageRemoved / messageRemovedByMessage），且只有实际命中证据的 seq 才进入 prune tag（工具结果/注释类 prune 不上报为记忆证据 prune）；`turn/end` 触发 worker drain（citation 遥测只来自 memory_cite 工具，不存在文本收割）；
- 系统提示接入：读路径指南注册为系统提示 section `memcurio-read-path`（导出常量 `MEMCURIO_READ_PATH_SECTION`，浏览器侧 `client/ui/guide-row.ts` 的 `GUIDE_SECTION_NAME` 必须同串，由测试钉住）。section 文本按精确条件给出：本进程注册了原生工具、且该会话 store 有可注入的 `memory_summary.md`（注入扫描通过）；否则为空串（0.2.3 起空文本等价于撤回）。
- 组装上下文解析：`sessionIdOfAssembly` 依次读 `context.session`（0.2.3 起宿主单列字段）、`context.agent`、`context.scope`，取第一个可用的会话 id；旧宿主形态保持可用。
- 增量系统消息：0.2.3 起 `system/message` 可只携带章节更新（`source.sections` + `contentIndex`，含 `reset`/`complete`/`retired`），浏览器侧的指南行按 `source.sections` 累计自己的章节：本消息带该 section 则替换、仅涉及其它来源则继承上一状态（并标 unchanged，不重复成行）、retired 或 reset 缺失则撤回；无 `source.sections` 的旧式整段消息仍按整段文本扫描。
- 注入（对齐 codex）：只做上下文窗口快照——`agent/pre-step` 仅在窗口未注入时发一份摘要区块（2500 token 预算，超预算中间截断保头尾；区块用 per-injection nonce 定界并带 data-only 警告，正文无法提前闭合），会话首轮、空库 INIT 摘要落地后的第一步与 `compaction/end` 之后各一次（`staticInjected` 闩只由非空注入置位，空库不闩，避免指南先于摘要出现）；不做每轮检索注入。证据只认 `source.kind === "user"` 与 assistant，`subagent-settled` / `agent-message` / `goal` / `memcurio` 等机器消息不进用户证据（防回注 feed-back）；本插件注入消息的 source kind 为合并声明的 `memcurio`，旧日志的 `plugin` kind 仍被识别；
- 模型通道：`ctx.llm` 路由封装为 LlmChannel（name="dsh"；优先 config.provider/model 固定，否则跟随会话自身路由——按日志顺序取最后一个路由事件：`model/selection`（下一次请求将使用的选择）或最近一次已应用的 `request/header`；`AgentOptions` 只在此前两者都缺失时作种子，避免部署默认 `deepseek-official` 覆盖会话实际使用的模型）；封装无自有墙钟（宿主 idle watchdog 负责卡死检测），带 2 次传输层重试（仅瞬态 5xx/timeout，abort 不重试），失败经 `failure.code`/`signal.reason` 归一为 WorkerAborted/Timeout/ProviderError；抽取通道透传会话 abort，Phase 2 另用 store 级 `consolidateChannel`（插件生命周期 abort）；无路由/未配置 → LlmExtractProvider unconfigured → durable job 进 blocked（不计 attempts，配置恢复后重新激活）；无可用通道（或结构性无 agent）时整合用 Rule（见 engine.maybeConsolidate）；
- Adapter gate：`MemcurioAdapter.pause()/resume()/isPaused()` 只停自主工作（retry timer、drain、maybeConsolidate、idle/end/sessionEnded、settle）而不 dispose；构造参数 `pauseWhen` 供休眠 sweep 逐提交点复核策略，`consolidatePaused` 供 workspace-scoped Phase 2 在提交前中止（global scope 省略）；`processExtractionQueue` 接受 `isPaused`，在 provider 返回后、stage/complete 前再检查并 release claim（返回 `paused`），`stageSession` 同样检查。
- 生命周期：插件加载时先 drain pending durable jobs（崩溃恢复）；store 会话从磁盘回放事件日志（含 tool 遥测重建）；turn/end 与 store 首个活会话 bootstrap 触发 worker drain + maybeConsolidate（需求驱动，空闲零调用）；会话退休只在 30s 预算内 drain 抽取（超时 abort 在飞抽取调用后 dispose，queue 稍后重试），被 abort 的抽取 job 走 `extractionRelease`（不计 attempts），Phase 2 由 store 级通道继续，退役 store 仍进入休眠清扫范围（只 drain Phase-1，不再驱动 Phase 2）；
- 事件/worker 双 lane 队列：事件 lane 只做记账/入队（不执行模型），worker lane 单轮上限 8 job，配合 `extractionClaim` 的跨进程 running 上限 8（见「DB schema」）。

## 测试契约

运行方式（仓库根目录）：
- `bun run test` = `bun test --parallel`：每个文件独立全局对象，并按 CPU 起多 worker（本机 28 核约 15s）。默认入口。
- `bun run test:serial` = `bun test --isolate`：单进程串行隔离，排障/对比覆盖率时用。
- `bun run test:coverage`：串行运行全套并强制覆盖率下限（函数 90% / 行 93%，见 `scripts/check-coverage.ts`）。并行 worker 的覆盖率聚合会低报，因此门禁固定串行。CI 与发布门跑的都是这条命令（比并行慢数倍，预留时长按它算）。
- `bun run test:shared` = `bun test`：所有文件共享一个进程与全局，比默认入口慢数倍且不隔离；只用于复现「单文件在原环境下的行为」，不要当作快速反馈入口。
- `bun run smoke:node` = `node scripts/smoke-node-sqlite.mjs`：在 node 上真实打开/建表/写入/读取（node >= 22.13），需要 node 在 PATH 上。
- 全局状态约定：替换 `globalThis`（DOM/fetch）或 `process.env` 的测试必须恢复；浏览器侧统一用 `tests/support/dom.ts` 的 `installDom()` + `afterAll(restore)`，时区用 `tests/support/clock.ts` 的 `withTimeZone()`（bun 会缓存已解析的时区，把 `TZ` 设回 undefined 不会复原）。需要固定 store root 的 core 测试用 `MEMCURIO_ROOT` 指向临时目录并在 afterEach 恢复。

分层与文件：
- core：workspace / adhoc / extract / consolidate / search / read / inject / generation / purge / db / config / paths / sanitize / budget / transaction / events / ids / store-gc / store-meta / utf8。db 覆盖 v8/v9→v11 迁移、claim fencing、blocked 配置态、terminal retention、lease；sqlite.test.ts 覆盖驱动 bootstrap（pragma 顺序、busy 分类与有界重试、schema 初始化重试、权限 checkpoint 恢复、初始化失败关闭句柄）；consolidate.test.ts 覆盖 Rule 全路径，consolidate-llm.test.ts 覆盖 LlmLoop（nudge、工具循环、run budget）；store-gc 覆盖规划、隔离区、双重围栏与恢复；utf8.test.ts 覆盖 `clipUtf8`/`utf8ByteLength` 对编码器的保真（含孤立代理）。
- 集成：plugin.test.ts（manifest/peer/配置 schema、会话采纳、生命周期）、plugin-scope.test.ts（根布局/脏 token/选择与轮转）、plugin-telemetry.test.ts（证据/usage/路由）、plugin-channel.test.ts（worker 通道：重试/abort/硬上限/replay）、plugin-injection.test.ts（guide、摘要注入、context window、memory_cite）、plugin-tools.test.ts（7 个原生工具成功路径 + 无 session 守卫）、engine.test.ts（自动整合失败/退避/单飞/路由）、bridge.test.ts 与 plugin-bridge.test.ts（HostBridge 单元 + 真实 ctx 接线）、settings.test.ts / loader-config.test.ts（实时设置与真实 Loader）、ui-transport.test.ts（真实 HTTP/SSE）、store-lifecycle.test.ts。
- 跨进程：sqlite-open-busy.test.ts（双进程同 store 的打开/写入回归，ready/go 握手保证并发）。
- services：services.test.ts、snapshot.test.ts、projector.test.ts、write-path.test.ts（host/client 过滤器一致性）。
- client：client-settings.test.ts（controller）、client-settings-form.test.ts（staged form）、client-settings-panel.test.ts（真实 react-dom 面板 + 已构建 bundle）、client-nav-mark.test.ts、client-toast.test.ts、client-ui-core.test.ts（model/wire/transport）、client-ui-components.test.ts（组件渲染）、guide-row.test.ts。
- 门禁/仓库（tests/gates）：bundle-drift.test.ts（已构建 bundle 漂移）、compat-matrix.test.ts（ci.yml 矩阵）、lock-closure.test.ts（bun.lock 闭包：dsh 单版本与 Cordis 生态）、release-integrity.test.ts（pack allowlist 与 release 拒绝规则）。
- Node 运行时：bun 测试永远走 bun:sqlite；`bun run smoke:node` 在 CI 的 node 22 与 node 24 上都执行真实的打开/建表/写入/读取，并跑两个 node 进程对同一 store 的打开/写入竞态（ready/go 握手），覆盖 node:sqlite 驱动的跨进程 bootstrap/retry。
- support（测试专用，不被发布代码引用）：host.ts（生产同构 host + executeOne）、settings-fake.ts（Host 写入语义，由 settings-host-contract.test.ts 钉住）、settings-port.ts（统一 fake port）、consolidate-fixtures.ts（scripted native channel + 回合渲染）、temp.ts（临时根注册表）、dom.ts（jsdom + 全局恢复）、async.ts（waitFor/sleep）、clock.ts（daysAgo/withTimeZone）、adhoc-writer-process.ts（跨进程 ad-hoc writer 子进程，ready/go 握手）。

新增测试：先选层并复用 support；禁止用固定 sleep 等待异步副作用（用 `waitFor` 轮询）；新增/重命名文件时同步更新本节。
