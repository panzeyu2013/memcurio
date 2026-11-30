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
│   ├── extensions/ad_hoc/notes/<ts>-<slug>.md  # memory_remember 的 note（仅用户显式 remember/forget/update；revoke 只置 DB 墓碑 revoked_at，文件与行保留；过期墓碑可经 `notes compact`（core `compactRevokedNotes`）回收行+文件以释放 notes 配额；forget/update 由 LLM agent 应用）
│   └── .baseline/                   # 上次成功整合后的快照（MEMORY.md / memory_summary.md / raw_memories.md / rollout_summaries/ / skills/），用于 diff
├── index.sqlite                     # stage1_outputs / ad_hoc_notes（v12 provenance+revoke）/ sessions / audit / provider-scoped extraction_jobs / consolidation_leases / prune_outbox / prune_ledger / meta / memory_blocks / memory_block_sources / memory_fts（schema v12）
├── config.json
└── state/                           # 锁 + 生命周期元数据 + 回退环形 + 恢复/修剪工作区
    ├── history/                     # A8 回退环形：<origin>-<ts>-<rel>，每 rel 环形 5 份（写者 restore/consolidate/purge；进行中回退的源条目在裁剪时受保护，可能短暂多 1 份；restore 的唯一来源，.baseline 不是备份）
    ├── consolidation/<generation-id>/  # A1 generation manifest + before/after 文件快照；只由 generation 协议写入，提交/回滚后清除
    ├── conflicts/<id>/              # A1 冲突泊位：conflict.json（blocking/reason/at）+ generation/ 快照；阻塞新提交与读面，需 operator 收敛（见「冲突收敛」）
    ├── recovery_pending.json        # 读面降级标记：存在时 search/list/read/inject/cite 降级；store 安全后由 recovery 清除
    ├── pruned/<stamp>/<rel>         # A2 修剪归档：物理删除前的原文件副本（每批一个 UTC 目录），至少保留一个保留期窗口（≥1 天）
    ├── snap/pre-v12-<stamp>.sqlite  # v11→v12 迁移前整库快照（VACUUM INTO + 副本 integrity_check；保留最新 3 份，迁移成功后裁掉更旧的；迁移失败即中止打开，store 保持 v11）
    ├── migration.lock               # 跨进程迁移锁：v11→v12 快照 + v12 DDL 与「已 v12 store 缺对象自愈」共用一个临界区（O_EXCL + pid 存活判定；活锁最多等 60s；持有者 pid 已死即回收、pid 不可读宽限 5s、锁龄 >10min 兜底回收；健康 v12 打开不取锁）
    ├── security/                    # G4 安全动作哈希链账本 ledger-<yyyy-mm>.jsonl（+ .append.lock）；只增不改，见「security-ledger.ts」段
    ├── security-head.json           # G4 账本 head 检查点（最新 seq/hash + 总 count + updatedAt；0600、原子写）；刻意放在 security/ 之外，见「security-ledger.ts」段
    ├── origin.json                  # 生命周期：workdir / realpath / firstSeenAt / lastActivityAt / source(live|backfill)（采纳时写 live、会话结束推进 lastActivityAt；ensureStoreOrigin 回填 source=backfill）
    ├── activity                     # 脏 token（每次检查点事务提交后写；裸写不 fsync，容忍撕裂）
    ├── swept                        # 已结算 token（只在“队列为空”确认后推进；restore 与清理路径会删除它）
    ├── activity-failed              # token 写失败留下的持久标记（下一次空排空清除，防止已提交任务被误判干净）
    ├── live/<pid>-<session>.json    # 跨进程会话租约（采纳时写、sweep 每 5 分钟心跳、15 分钟未心跳失效）
    └── gc-missing-since             # 两遍确认：首次观察到 workdir 缺失的时刻（workdir 复活时清除）
```

基座级（<DSH home>/memcurio/dsh/ 下）：dsh/.gc/ 保存生命周期审计 audit.jsonl、互斥锁 lifecycle.lock 与墓碑 tombstones/<key>.json；dsh/.trash/<ts>-<key>/ 保存已隔离的整棵 store（index.json manifest + store/）。两者都是点目录且不含直接的 index.sqlite，不会进入 sweep 或 UI 的 store 枚举。`state/` 树的每次写入/归档/清理都先过 `assertStatePath` 统一围栏（逐段 lstat 不跟随 symlink + realpath 包含性；符号链接/越界一律拒绝并审计），布局初始化（`ensureLayout`）也会整体校验（S1）。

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

## DB schema v12（index.sqlite）

迁移：schema_version = 12；v4 及以下删除 `entries/fts/contradictions`，v6 增加可重试的 `extraction_jobs`，v7 增加 workspace 级 `consolidation_leases` 单写者租约，v8 增加由 rollout key 派生的稳定 artifact ID/filename 及唯一索引，v9 增加 provider 隔离、claim token fencing 和 checkpoint 单调性字段，v10 修复旧 Codex 任务被错误回填为 HTTP provider 的升级数据，v11 增加保留清理覆盖索引 `idx_stage1_retention(status, selected_for_phase2, last_usage, source_updated_at)` 与 backfill 查询索引 `idx_extraction_jobs_host_session(host, session_id)`，v12（Track B）增加 `ad_hoc_notes` 的 `session_id` / `origin` / `revoked_at` 三列、`memory_blocks` / `memory_block_sources` 块镜像表、`memory_fts` FTS5 行索引及 `idx_memory_blocks_live` / `idx_ad_hoc_notes_revoked` / `idx_memory_block_sources_artifact`。

v11→v12 的打开路径是一个受保护临界区（R4V-3）：先取 `state/migration.lock`（`O_EXCL` + pid 存活判定；活锁最多等 60s；持有者 pid 已死即回收、pid 不可读宽限 5s、锁龄 >10min 兜底回收；抢锁前比对 inode/mtime/size 防误删新锁），**再**在创建/ALTER 任何 v12 对象之前把整库 `VACUUM INTO state/snap/pre-v12-<stamp>.sqlite`：先做磁盘空间与 `PRAGMA integrity_check` 预检、复制后校验副本可打开且完整，成功后只保留最新 `MIGRATION_SNAPSHOT_KEEP = 3` 份；任一步失败都中止本次打开（store 保持 v11，旧版本仍可打开，失败快照删除并审计）。随后 v12 DDL 在 `BEGIN IMMEDIATE` 内执行并写 `schema_version=12`；成功审计 `migration.v12`，非 busy 失败审计 `migration.failed`——busy 类失败说明另一个写者仍持锁、打开本身可重试且没有提交任何东西，因此跳过失败审计以免再花一个 busy 预算（打开仍抛错、store 保持 v11）。同一把锁也是「已 v12 store 缺对象」自愈的临界区（见下）。

v12 对象刻意**不放进** `BASE`：健康 v12 store 的打开不取锁、不创建 `state/`，也**不取写事务**——`BASE` 的 `CREATE … IF NOT EXISTS` 对已存在对象是 no-op，`ad_hoc_notes` 的 v12 三列由 `addMissingColumns` 先做只读 `PRAGMA table_info` 预检，列全在即返回，只有缺列才 `BEGIN IMMEDIATE`（事务内仍重读 schema）；连接 bootstrap 仅余一次 best-effort `wal_checkpoint(TRUNCATE)`（100ms 预算，不是写事务）。只有缺对象（降级写回、手工 DROP）才走加法自愈，且与 v11→v12 迁移**共用** `state/migration.lock`（R4V-P2）：缺对象探测只是锁外预筛，取得锁后重新读 `schema_version` 并在 `BEGIN IMMEDIATE` 内**重算**缺失集合，只有集合非空才清派生 meta 并 `CREATE TABLE IF NOT EXISTS` 重建（同一事务）；等赢家修复完成的等待者读到 0 缺失：不进事务、不 COMMIT、只重跑同一组幂等 `CREATE … IF NOT EXISTS`，不清 meta、不再审计。锁外预筛之后的第二次探测若发现缺对象而本轮**未持锁**（预筛与探测之间被外部并发 DROP，P2-5），在 `BEGIN IMMEDIATE` **之前**抛内部哨兵、由 `migrateStore` 捕获后在 `withMigrationLock` 内整轮重跑（哨兵不携带事务，不会自我死锁；重跑先重读版本，赢家已修复则集合为 0、成为 no-op），因此不存在无锁自愈路径，审计 detail 的 `lock=` 声明也恒为真（测试缝：`core/db.ts` 导出 `@internal` 的 `migrationTestSeam`，只在 v12 缺失探测前回调 `{ lockHeld }`，供单元测试注入「预筛之后的外部 DROP」；生产代码从不设置它，也不在 `api.ts` 宿主面）。提交成功后记**一条有界 audit** `migration.v12_repair`（detail=`recreated=<对象列表>, lock=state/migration.lock`；best-effort——诊断写失败不影响已完成的打开），自愈不写 `state/snap` 快照、不改版本。清派生 meta（`memory_blocks_content_hash` / `memory_blocks_synced_at` / `memory_fts_meta`）与重建同事务，避免「空表 + 新鲜 token」把 keep-set/FTS 误判为最新（R4V-1）；`ad_hoc_notes` 三列用幂等 `ALTER TABLE` 补齐（在版本分支之前、每次打开幂等；列已齐时只读预检后直接返回，不取事务）。`prune_outbox` / `prune_ledger` 与 `idx_prune_ledger_deleted` 是更早的纯新增表，由 `BASE` 在每次打开时 `CREATE TABLE IF NOT EXISTS` 创建（旧库重开即获得两表，旧代码忽略未知表，降级安全；它们不单独对应一次版本 bump）。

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
  applied INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,                   -- v12 来源：写入该 note 的会话（legacy 行为 NULL）
  origin TEXT,                       -- v12 来源：来源通道（宿主工具名 / "adoption" 等）
  revoked_at TEXT                    -- v12 墓碑：非 NULL = 已撤销，永不合并、永不再采纳（行与文件保留）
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
-- A2 两阶段 prune（纯新增，不升 v12）：commit 事务只登记待物理删除的意图
CREATE TABLE IF NOT EXISTS prune_outbox(
  generation_id TEXT NOT NULL,        -- 登记该删除的提交批次 id（commit 事务内写入）
  rel TEXT NOT NULL,                  -- workspace 相对路径（rollout_summaries/… 或 extensions/…）
  staged_at TEXT NOT NULL,
  PRIMARY KEY(generation_id, rel)
);
-- 已完成的物理删除（幂等键同上）+ 归档位置；审计/状态查询用，不作为可再删候选
CREATE TABLE IF NOT EXISTS prune_ledger(
  generation_id TEXT NOT NULL,
  rel TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  archive_rel TEXT,                   -- state/pruned/<stamp>/<rel>；文件早已丢失时为 NULL
  PRIMARY KEY(generation_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_prune_ledger_deleted ON prune_ledger(deleted_at DESC);
-- v12（Track B）：MEMORY.md 块镜像、块→source 关系与 FTS5 行索引。刻意不放进 BASE，
-- 这样 state/snap 的 pre-v12 快照是真正的迁移前库；缺对象时由打开路径加法自愈。
CREATE TABLE IF NOT EXISTS memory_blocks(
  block_id TEXT PRIMARY KEY,          -- sha256(trimmed header)[:16]（capacity.memoryBlockId）
  task_group TEXT NOT NULL,           -- "# Task Group: ..." 头（块在手册中的身份）
  first_seen_at TEXT NOT NULL,
  last_reinforced_at TEXT NOT NULL,
  last_exposed_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,  -- 块头 `pinned:` 标志（pinned 块的 sources 永不被保留清理）
  importance REAL NOT NULL DEFAULT 1,
  stale INTEGER NOT NULL DEFAULT 0,   -- 块头 `stale:` 标志：只把块降级为剪枝候选，不提供保护
  content_hash TEXT NOT NULL,         -- 整块正文 sha256；变化 = reinforced
  deleted_at TEXT                     -- 手册中消失的块软删；sources 保留（历史 provenance 证据）
);
CREATE TABLE IF NOT EXISTS memory_block_sources(
  block_id TEXT NOT NULL,
  rollout_key TEXT NOT NULL,          -- stage1 行存在时为真实 key；rowless citation 用 "~<filename>" 合成
  artifact_filename TEXT NOT NULL,
  PRIMARY KEY(block_id, rollout_key)
);
CREATE INDEX IF NOT EXISTS idx_memory_block_sources_artifact ON memory_block_sources(artifact_filename);
CREATE INDEX IF NOT EXISTS idx_memory_blocks_live ON memory_blocks(deleted_at, stale);
CREATE INDEX IF NOT EXISTS idx_ad_hoc_notes_revoked ON ad_hoc_notes(revoked_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  rel UNINDEXED,
  line UNINDEXED,
  text,                               -- 命中行正文；blocked 行为空串
  blocked UNINDEXED,
  grams,                              -- 预分词：小写词 token + 相邻 CJK bigram（blocked 行只存 grams，不存正文）
  tokenize='unicode61'
);
-- sessions / audit / meta 保持不变（audit.ns 列仍存在，写入 "-" 或文件名）
```

`Index` 类提供：

```ts
stageUpsert(out: Stage1Output): boolean                    // checkpoint 单调更新；旧 idle 不能覆盖新的 session_end
stageRestore(out: Stage1Output): void                      // test-only（R3-O4：生产恢复/回放不走它，删除需同步 tests/db.test.ts）
stageList(): Stage1OutputRow[]                             // 全部，按 generated_at DESC
stageSelectRows(cfg: { maxUnusedDays: number; maxInputs: number }): Stage1OutputRow[]
  // 非 deleted；窗口判定 last_usage ?? source_updated_at（fallback 列 source_updated_at，对齐 codex memories.rs:468-475）；
  // 保留已 selected 且仍在窗口内的行；只对 pending 行按 usage_count DESC/最近时间截断 maxInputs；选中行另由调用方标记
stageMarkSelected(keys: string[]): void
stageMarkDeleted(keys: string[]): void                     // status='deleted'，保留 selected 标记（曾整合的行不物理回收）
stageOutsideWindow(maxUnusedDays: number): Stage1OutputRow[]
  // 剪枝候选：非 deleted 且窗口判定（last_usage ?? source_updated_at）在窗口外
stageArtifactFilenames(): string[]                         // 库内仍存在的 artifact 文件名 = 文件层 keep-set
stageKeysForArtifactFilenames(filenames): string[]         // citation 文件名 → rollout_key keep-set（A3）
stagePruneRetention(batch = 200, maxUnusedDays?, keepKeys?): { rollout_key; artifact_filename }[]
  // 物理回收 deleted 且从未 selected 的行；maxUnusedDays>0 时另回收 COALESCE(last_usage, source_updated_at) 超窗的行；
  // keepKeys（citation keep-set）无条件保护；单条 DELETE…RETURNING 原子（TEMP keep 表避免绑定变量上限）
stageSetUsage(key: string): void                           // usage_count+1, last_usage=now
stageGet(key) / stageBySlug(slug) / stageByArtifactFilename(filename) / stagePurge(rolloutKey)
noteAdd(n) / noteList() / noteMarkApplied(ids) / noteSyncContent(id, content)   // noteSyncContent 记录合并后文件内容，检测原地编辑
  // noteAdd 额外接受 v12 来源字段 { sessionId, origin }；noteMarkApplied 只应用「未 applied 且未 revoked」的行并返回实际应用的 id
noteGet(id) / noteRevoke(id, revokedAt): "revoked"|"already_revoked"|"applied"|"not_found"
  // B7 墓碑：只允许撤销从未 applied 的 note（行与文件保留、只写 revoked_at，二次 revoke 不动时间戳；
  // applied 的 note 必须走 forget/purge 路径，不能借 revoke 改写已提交记忆）
extractionEnqueue(job): { jobId: string; inserted: boolean } // 幂等 checkpoint
extractionClaim(provider, now?, leaseMs?): ExtractionJobRow | undefined // provider 隔离 + claim token lease；
//   全局 running 上限 8（对齐 codex CONCURRENCY_LIMIT）：claim 前先按 provider 统计
//   processing 且租约未过期的行数，达上限直接返回 undefined（跨进程生效，SQL 级计数）
//   被更新 checkpoint 取代的陈旧 idle/stop job 直接标 completed（last_error=superseded，
//   不消耗 attempts；session_end 可取代 idle；dead job 永不取代），避免每 turn 浪费模型调用
extractionComplete(jobId, completedAt, claimToken, retentionDays?): boolean // fencing 保护；
//   retentionDays 默认 30，实际由 pipeline.retentionDays（默认 90）驱动 completed 保留
extractionFail(jobId, error, maxAttempts, now, claimToken): { status; nextAttemptAt } // fencing 保护
extractionRelease / extractionRenew / extractionLeaseOwned / extractionBlockClaim（provider 配置态）/
extractionBlockProvider / extractionUnblockProvider / extractionRequeuePolicyRejected /
extractionPendingCount / extractionPruneCompleted / extractionPruneDead / extractionNextWakeAt / extractionList
consolidationAcquire(key, owner, now?, leaseMs?) / consolidationRenew / consolidationRelease / consolidationLeaseActive / consolidationLeaseOwner
//   consolidationLeaseOwner(key, now?)：无租约行或已过期 → undefined（bun:sqlite 的 get() 无行返回 null、node:sqlite 返回
//   undefined；实现按 row == null 判定，不依赖驱动返回形状）
pruneOutboxStage(generationId, rels, stagedAt?): string[]          // commit 事务内登记待物理删除（INSERT OR IGNORE 幂等），返回新登记 rel
pruneOutboxList() / pruneOutboxCount() / pruneOutboxDelete(generationId, rel)
pruneLedgerRecord({ generationId, rel, deletedAt?, bytes?, archiveRel? }): boolean  // 完成一次物理删除（幂等）；true=首次记录
pruneLedgerHas(generationId, rel) / pruneLedgerCount() / pruneLedgerPrune(maxRows = 20000) / pruneLedgerRecent(limit = 20)
// —— v12 块镜像与 FTS 派生索引 ——
blocksReplace(drafts, { syncedAt, contentHash }): { inserted; updated; reinforced; softDeleted; sources }
  // 由一次 MEMORY.md 解析整表重建（调用方包 withTransaction）：首见 insert；块内容 hash 变化记 reinforced；
  // 从手册消失的块软删（deleted_at 置位、sources 保留）；每块 sources 全量替换，但 pinned 块的旧 sources
  // 不被同块改写清掉（保护高于引用文本）；rowless citation 用 "~<filename>" 合成 rollout_key；
  // 结尾写 memory_blocks_content_hash / memory_blocks_synced_at
memoryBlocksContentHash() / memoryBlocksSyncedAt() / memoryBlocksCount() / blocksList({ includeDeleted? }) /
blockSources() / blockKeepFilenames(): { cited: string[]; pinned: string[] }
  // blockKeepFilenames 是 v12 keep-set 的 SQL 侧：pinned 块的 sources 无条件保护（含软删块），
  // live 且非 stale 块的 sources 组成 citation keep-set；调用方必须先用内容 token 证明镜像与当前文件一致
memoryFtsDefinition() / memoryFtsClear() / memoryFtsInsert(rows) / memoryFtsCount() /
memoryFtsSearch(expression, limit) / memoryFtsMatchCount(expression)
  // 派生 FTS 索引原语；整表重建由 search-index.ts 在一个事务里 DELETE+INSERT（并发搜索只看到旧/新快照）。
  // memoryFtsDefinition 用于拒绝「同名普通表」被当成 FTS5 索引

audit(action, ns, detail) / auditRecent(limit) / auditCount() / auditPrune(maxRows = 20000) / purgeAuditMatches(values) / purgeAuditExact(values)
// audit 是 BEST-EFFORT 证据：每 256 次写入触发 auditPrune（只留最新 20k 行），读流量可把旧行挤出；它本身不是防篡改账本。
// 必须长期留存的安全动作另镜像到 state/security 哈希链 + state/security-head.json 检查点（见「security-ledger.ts」段；链与 head 都不是 HMAC/外部锚定）。
metaGet(key) / metaSet(key, value) / metaDelete(key)
consolidationGeneration(): { id?: string; seq: number }    // 已提交 (id, seq) 标记：recovery 前滚/回滚的唯一权威
withTransaction(work: () => void)                          // BEGIN IMMEDIATE + busy 有界重试；禁止嵌套
```

#### v12 块镜像与 `pinned:` / `stale:` 头标志

- `memory_blocks` 的 `block_id` = `sha256(trimmed "# Task Group: ..." header)[:16]`（`capacity.memoryBlockId`）：改块名 = 新块（旧块软删、sources 保留），块内编辑只改变 `content_hash`/`last_reinforced_at`。
- 块头下面第一段（到第一个空行为止）里的元数据行承载保留语义：`pinned: user`（值非 false/0/no/off/none 即视为 pinned，缺省值记 "user"）表示**该块引用的 sources 永不进入 prune 候选**；`stale: true` 只把块降级为剪枝候选、不提供保护。正文里长得像 `pinned:` 的事实行不改变保留语义。
- `pinned:` / `stale:` 是**运维方拥有的元数据**：整合提交对 MEMORY.md 的编辑经过 `validateBlockFlagPreservation`——provider 既不能删除也不能新增一个既存块的 retention 标志（保留块头即视为同一块；删块/改名不算 unpin，软删镜像行保留 pin），违反即整轮拒绝、零提交（rule provider 同样受约束）。手改 MEMORY.md 是显式改动路径，下一次块镜像 backfill 采用新标志。
- hard purge 高于 pin：显式删除目标 rollout 时，其 artifact 的 `memory_block_sources` 引用与 `memory_fts` 行同事务级联清理（见 purge 段）。
- 重建由 engine 的 drain/adoption/bootstrap 触发（`syncMemoryBlocks`，按 `memory_blocks_content_hash` 内容 token 判定，健康路径只读）：手册读不全（oversize/不可读）时不重建镜像、keep-set 回退到解析器并审计 `blocks.skipped_degraded`（同一 size 只记一次）；重建成功审计 `blocks.backfill`；空表 + 匹配 token 视为 lost，强制重建（R4V-1）。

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
  searchBackend?: () => "lexical" | "fts5";   // B5 预览面：buildDynamicContext 的 live 取后端（缺省 lexical；只认 "fts5"，accessor 抛错→lexical）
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
// state/ 统一围栏（R3-S1）：assertStateLayout(root)（ensureLayout 末尾也会调用）/ assertStatePath(root, rel) /
// ensureStateDir(root, rel)；StateLayoutError 表示某段是符号链接或 realpath 越出 store——state 内写入/归档/清理必须先过它
// 删除：nsDir / namespaces / namespaceFor / nsName / assertValidNs 相关逻辑移除
// 保留：rootDir / ensureLayout / memoryRoot / indexDb / configPath
// —— v12 迁移快照与锁（B3/R4V-3）——
export const MIGRATION_SNAPSHOT_DIR = "state/snap";
export const MIGRATION_LOCK_REL = "state/migration.lock";
export const MIGRATION_SNAPSHOT_KEEP = 3;                    // 保留最新 3 份 pre-v12 快照
export function migrationLockPath(root): string              // state/ 围栏 + assertStatePath
export function migrationSnapshotPath(root, stamp): string   // pre-v12-<filename-safe stamp>.sqlite（stamp 里点号折成 -，防 ".."）
export function listMigrationSnapshots(root): string[]       // 仅 pre-v12-*.sqlite，lstat 拒符号链接/非常规文件，mtime 新→旧
export function pruneMigrationSnapshots(root, keep = 3): string[]   // 裁掉多余快照（best effort，磁盘卫生不是迁移前提）
```

### src/core/workspace.ts（新）

```ts
export const MEMORY_DOCS = ["MEMORY.md", "memory_summary.md", "raw_memories.md"] as const;
export const MAX_WORKSPACE_FILE_BYTES = 1 MiB; export const MAX_SNAPSHOT_FILE_BYTES = 64 MiB;
export function readWorkspaceText(root: string, rel: string): string          // 不存在返回 ""；非法 rel 抛错；>1MiB 抛错（模型面策略上限）
export function readWorkspaceTextForSnapshot(root: string, rel: string): string  // 运维快照/回退读：同语义，上限 64MiB（手改大文件可读）
export function writeWorkspaceText(root: string, rel: string, content: string): void  // 校验 rel 在 workspace 内；原子写+锁；0600/0700；上限 1MiB
export function writeWorkspaceTextForSnapshot(root: string, rel: string, content: string): void  // 回退写：上限 64MiB
export function listWorkspaceFiles(root: string, sub?: string): string[]      // 递归 .md（限深 4），不含 .baseline
export function workspaceFileHasContent(root: string, rel: string): boolean    // 只 stat，不 strict-read 手改大文件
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

### src/core/generation.ts（A1 提交协议 + 崩溃恢复 + 冲突收敛）/ purge.ts

```ts
export interface GenerationFileSnapshot { present: boolean; content: string }
export type GenerationDirection = "before" | "after";
export interface GenerationScope { owner: string; seq: number }
export interface GenerationManifest {
  version: 2; id: string; seq: number; owner: string;
  phase: "prepared" | "committed"; createdAt: string;
  targets: Array<{ kind: "workspace"|"baseline"; rel: string; before: {...hash}; after: {...hash} }>;
  maxFileBytes?: number;               // 可选：operator 快照代的写上限（默认 1MiB 策略；purge 用 64MiB）；恢复从 manifest 读取
  legacy?: true;                       // 旧（无 seq/owner）manifest：只按 SQLite marker 前滚
}
export interface GenerationRecoveryResult { recovered: string[]; failed: { id; error }[]; skipped: string[]; conflicts: string[]; pending: boolean }
export class GenerationConflictError extends Error   // 当前内容既非 before 也非 after（手改/符号链接/超限）→ 泊位 state/conflicts，永不重试
export class RecoveryPendingError extends Error      // recovery 无法证明 store 安全 → 本次 run 必须中止（读面保持降级）

export function prepareGeneration(root, id, beforeWorkspace, afterWorkspace, beforeBaseline, afterBaseline,
  scope: GenerationScope, options?: { maxFileBytes?: number }): GenerationManifest
  // 先写 state/recovery_pending.json（读面降级）再落 manifest；id/seq/owner 三元组供恢复认证
export function applyGeneration(root, manifest, direction, opts?: { failAfter?; fence?(owner); onQuarantine? }): void
export function markGenerationCommitted(root, manifest) / discardGeneration(root, id) / refreshRecoveryMarker(root)
export function recoverPendingGenerations(root, options: { marker?: string; seq: number; isLeaseLive?; onQuarantine? }): GenerationRecoveryResult
  // 权威判定：DB (id, seq) 匹配 → 前滚 after；manifest.seq > DB seq → 回滚 before；
  // legacy committed 无 marker / id 对 seq 不符 / 更旧 manifest → 泊位 conflicts（blocking）且不写盘；owner 租约仍活 → skip
export function markRecoveryPending / readRecoveryPending / isRecoveryPending / clearRecoveryPending
export function auditRecoveryDegrade(root, face): RecoveryPendingState | undefined   // 每个 (face,id) 进程内只审计一次
export function inspectGenerationManifests(root): GenerationManifestInfo[]
export function inspectConflictBundles(root): ConflictBundleInfo[]   // 读 state/conflicts/*/conflict.json（{id,path,blocking,reason?,at?}）
export function unresolvedConflictBundles(root): string[]            // blocking=true 的 bundle 路径
export function hasPendingRecovery(root): boolean                    // 任一 manifest/invalid manifest/未解决冲突 → 读面降级
export function clearRecoveryConflict(root, id): boolean
  // @internal legacy/test-only：`api.ts` 已不再导出（只删 bundle 不回滚，会留下混合态）；唯一收敛入口 resolveConflictBundle / integrationResolveConflict / CLI conflicts resolve
export type ConflictResolution = "rollback-to-before" | "accept-current";
export interface ConflictResolveResult { id; resolution; bundlePath; written: string[]; kept: string[]; unchanged: string[] }
export async function resolveConflictBundle(root, id, resolution: ConflictResolution,
  opts?: { bundlePath?: string; actor?: string }): Promise<ConflictResolveResult>
  // 方向由 DB marker 决定：从未提交的 generation 只能 rollback-to-before，已提交的只能 accept-current（错方向拒绝而非静默损坏）；
  // 只重写仍处于预期侧的 target，手改 target 保留并计入 kept；删除 bundle、刷新降级标记、审计 recovery.conflict_resolved

export async function purgeRollout(root, rolloutKey, exportPaths?, injectBudgetTokens?,
  options?: { actor?: string }): Promise<PurgeResult | null>
// 唯一生产入口：`bun scripts/memcurio-restore.ts purge --root <store> --rollout-key <key> --confirm`
// （root 必须存在且带 index.sqlite；成功 exit 0 / 无 stage 行 exit 1 / usage 2；--actor 自报进 detail）。
// 运维快照读用 64MiB 上限（手改 >1MiB 的 MEMORY.md 不再挡住隐私删除）；generation 带 maxFileBytes=64MiB，
// 恢复按 manifest 的同值前滚/回滚。
// hard purge 本地 stage1、稳定 artifact、raw/MEMORY 支持、queue/session/audit 引用；
// v12 派生物在同一事务里级联（R4C-2）：删除该 artifact 的 memory_fts 行与 memory_block_sources 引用，
// 并清 memory_fts_meta / memory_blocks_content_hash / memory_blocks_synced_at，使下一次 backfill/search
// 从 purge 后的 workspace 重建；hard purge 高于 pin。purge.hard 审计/账本 detail 带 derived_fts=<n> / derived_sources=<n>；
// 破坏半径收敛：只删除引用目标 rollout 的 skills（key/artifact/legacy 引用）与
// 唯一引用其 artifact 的 MEMORY.md 块，mixed/无引用块与无关 skill 保留；
// 破坏性写前把将改动的 MEMORY.md / memory_summary.md 镜像进 state/history（origin=purge；fail-soft，审计 history.failed），
// purge.hard detail 末尾带 history=<n>；
// 仅对显式指定且格式正确的 JSONL export 做 scrub，远端/未列出的备份不在本地权限范围。
```

冲突收敛语义（A1/操作面）：
- 泊位 bundle 携带完整 manifest 与 before/after 两份快照；operator 入口是 `scripts/memcurio-restore.ts conflicts list|resolve` 或 `api.integrationResolveConflict`（均在 workspace write lease 内）。脚本须在源码检出内运行，本地信任边界见 restore 段。
- 自动路径只在「本次进程刚写坏」时收敛（commit 前 apply 失败 → rollback-to-before，保留手改）；失败则 bundle 留在磁盘阻塞后续提交，直到 operator 收敛或手工处理。
- 收敛成功清 `recovery_pending.json`（若不再有其它 pending/冲突），读面立即恢复；`clearRecoveryConflict` 不再是运维入口。

### src/core/restore.ts（新，A8 运维回退面）

只给运维（CLI 脚本 + `api.ts`），**不注册为模型工具**；但脚本本身是源码检出里的普通 bun 脚本（tarball 不含 `scripts/`/`src/`），无认证、`--actor` 自报、history 身份只按文件名识别——本地信任边界是「能写 store 的本地进程」，不是「模型不可达」。可回退文档白名单：`MEMORY.md` / `memory_summary.md`。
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
  // 写前镜像：删除/覆盖 MEMORY.md|memory_summary.md 的写者在破坏性写之前、workspace write lease 内留档；
  // 生产写者 = restore（origin=restore，apply 覆盖前） + 整合提交（origin=consolidate，仅当本次 run 实际改动该文档）
  //   + hard purge（origin=purge，破坏性写前）；写前文件不存在则无镜像可记。
  // 名字 <origin>-<YYYYMMDDTHHMMSSmmmZ>-<rel>；原子写、0600、目录 0700；同毫秒冲突向前进位，绝不覆盖已有条目；
  // 每 rel 环形 5 份（HISTORY_RING_LIMIT），新写者只让环更快轮转。history 写入失败是 fail-soft（审计 history.failed，不阻断提交）。
export async function planRestore(root: string, rel: RestoreRel, source: string): Promise<RestorePlan>
  // source = "latest" | 条目文件名；不写 workspace/history/audit（打开 store DB 与常规读路径一致：可建表/迁移，但 plan 不写业务行）。
  // plan 绑定 (root realpath, rel, source sha256/bytes, current 存在性+sha256)；confirm = 当前文件 sha256 前 12 hex
  // provenance（仅 MEMORY.md）：正式 citation 行 `- rollout_summaries/<file>.md` 必须指向仍存在的 summary 文件，
  //   且该文件没有 tombstone 的 stage 行；文件在而 stage 行缺失 = degraded；memory_summary.md 不适用（checked=false）
  // safety（plan 阶段诊断、不阻断）：注入扫描 / 脱敏命中 / summary 契约违规；execute 阶段注入命中默认 fail-closed
  // blockers：A1 的 pending generation manifest、recovery pending marker（state/recovery_pending.json）、
  //   state/conflicts/ 未解决冲突；plan 只报告，execute 在 lease 内重新采集
export async function executeRestore(root: string, plan: RestorePlan,
  opts?: { confirm?: string; actor?: string; dryRun?: boolean; allowDegraded?: boolean; allowUnsafe?: boolean }): Promise<RestoreResult>
  // allowUnsafe 只放宽注入扫描（步骤 2 之后、写入之前的注入门）；provenance/CAS/confirm/lease 一律不放宽。
```

executeRestore 的写路径全部在 `withWorkspaceWriteLease` 内（与 Phase 2 / hard purge 同一把 `workspace` lease），顺序：

1. 重算 blockers；重读 source 条目并比对 plan 的 sha256/bytes（变了 → `source-changed`）；重读当前文件比对存在性与 sha256（变了 → `cas-mismatch`）；
   `confirm` 必须等于当前 sha256 前 12 hex（缺省/不符 → `confirm-mismatch`）。CAS 绑定覆盖 store/rel/source/current，plan 后改文件一律拒绝（TOCTOU）。
2. 在 lease 内重算 provenance：citation 指向已删除/墓碑 rollout → `provenance-blocked`；仅"文件存在但无 stage 行"的 degraded 历史默认同样拒绝，`allowDegraded` 显式放行。
   （注入门，在步骤 3 之前）：`plan.safety.injection` 非空且非 dryRun → 抛 `injection-blocked`（`details.injection` 带命中列表）并审计 `restore.refused`；仅 `allowUnsafe:true` 放行，写入成功时审计 `restore.applied_unsafe` 而不是 `restore.applied`。dryRun 不拒绝，`restore.dry_run` detail 带 `unsafe=1`。
3. 当前文件存在时先写一条 `origin=restore` 的 history 快照（即回退前内容；裁剪时保护 plan 的 source 条目），再 `writeWorkspaceText` 原子写。
4. 回读 sha256 必须等于 plan.target → 否则用快照原路写回并抛 `write-verify-failed`；写后再次校验 provenance，失败同样回滚并抛 `provenance-blocked`。
5. 审计：`restore.applied` / `restore.applied_unsafe` / `restore.dry_run` / `restore.refused`（lease 内拒绝，detail 带 code 与 actor）/ `restore.rollback` / `restore.rollback_failed`。

错误码（`RestoreError.code`）：`invalid-rel` / `invalid-source` / `invalid-actor` / `invalid-plan` / `source-missing` /
`source-changed` / `current-unreadable` / `confirm-mismatch` / `cas-mismatch` / `pending-generation` / `conflict-pending` /
`provenance-blocked` / `injection-blocked` / `unsafe-history` / `write-verify-failed`（只有 `injection-blocked` 可用 `allowUnsafe` 放行）。root 必须已存在且是目录（plan 不在不存在的路径上创建 index.sqlite）。

restore **不**推进 `.baseline`、不写 generation marker：恢复后的字节等价一次手工编辑，下一次整合按 diff 重新折入。
history 目录与条目必须是真实文件（目录/条目符号链接、越出 store 的 realpath 一律 `unsafe-history`；读取用 `O_NOFOLLOW` + 1 MiB 上限）。

history 的边界（契约）：环只覆盖 `MEMORY.md` / `memory_summary.md`。rollout 证据的删除副本在 `state/pruned` 归档 + `prune_ledger`，
不在 history 里；因此回退一份引用已删证据的旧手册会被 provenance 阻断（`provenance-blocked`，A8 既有语义，有意为之）。但 provenance 只覆盖 `MEMORY.md`：`memory_summary.md` 没有 citation 可校验（`RestoreProvenance.checked=false`），回退 `origin=purge` 的 summary 条目会把摘要内容原样写回——硬删除承诺只在 `MEMORY.md` 的 citation 层成立，`state/history`/`state/pruned` 本身是保留期受限的副本。
回退一次坏整合/硬 purge 的操作方式 = `memcurio-restore list|plan|apply` 选择 `origin=consolidate|purge` 的条目；history 字节若命中注入扫描，apply 默认 `injection-blocked`，需 `--allow-unsafe` 并审计 `restore.applied_unsafe`。

### src/core/security-ledger.ts（G4，哈希链安全账本）

`audit` 表是 20k 行有界证据（读流量可把旧行挤出），因此必须长期留存的安全决策另写一份**按月的追加式 JSONL** 到 `state/security/`：

```ts
export const SECURITY_LEDGER_DIR = "state/security";
export const SECURITY_HEAD_REL = "state/security-head.json";  // head 检查点；刻意放在 state/security/ 之外
export const SECURITY_LEDGER_VERSION = 1;
export const SECURITY_HEAD_VERSION = 1;
export const SECURITY_LEDGER_GENESIS = "0".repeat(64);       // 首事件 prevHash
export const SECURITY_LEDGER_FILE_RE = /^ledger-\d{4}-\d{2}\.jsonl$/;   // UTC 月分文件
// .append.lock 复用 workspace 文件锁：holder=pid|timestamp，死 pid 立即回收，活 holder 不因 15s mtime 被抢；release/reclaim 都先比对 content/inode/mtime
export const SECURITY_EVENT_ACTIONS = [security.repaired, security.head_mismatch, restore.applied, restore.applied_unsafe,
  restore.refused, restore.rollback, restore.rollback_failed, recovery.conflict_resolved, purge.hard, write.approval,
  history.failed, notes.revoked, notes.revoke_rejected, notes.compacted] as const;   // 14 项；`security.*` 保留给账本自身状态
export interface SecurityEvent { v: 1; seq: number; at: string; action: string; ns: string; detail: string; prevHash: string; hash: string }
export interface SecurityHeadCheckpoint { version: 1; seq: number; hash: string; count: number; updatedAt: string }
export interface SecurityLedgerHeadClaim { seq: number; hash: string; count: number }
export type SecurityLedgerCheckpointReason = "head-missing" | "head-invalid" | "head-behind"
  | "count-mismatch" | "hash-mismatch" | "seq-mismatch" | "unreadable"
export interface SecurityLedgerCheckpoint { present: boolean; ok: boolean; reason?: SecurityLedgerCheckpointReason;
  expected: SecurityLedgerHeadClaim | null; actual: SecurityLedgerHeadClaim | null; error?: string }
export interface SecurityLedgerSummary { count; last: { seq; at; action; ns } | null; chainOk: boolean; checkpointOk: boolean; files: number; bytes: number; error? }
export interface SecurityLedgerTailInfo { ns: string; action: "newline" | "truncated" | "tampered"; droppedBytes: number; reason?: string }
export interface SecurityLedgerVerification { ok: boolean; count: number; files: string[]; last: SecurityEvent | null; errors: string[];
  tails?: SecurityLedgerTailInfo[];   // 仅在失败时出现：逐文件残尾分类（崩溃工件 vs 完整非法行）
  checkpoint: SecurityLedgerCheckpoint }
export function recordSecurityEvent(root, { action, ns?, detail?, at? }): SecurityEvent | undefined
  // fail-soft：写不进（只读 store/锁竞争/state 围栏/账本文件不可读）返回 undefined，绝不抛错、绝不回滚业务动作；
  // 单条 append：O_APPEND + fsync，字段先 redactSecrets + 去换行/控制符 + 长度上限（action 120 / ns 200 / detail 600）；
  // 持锁读完整账本后写事件行；事件行 fsync 之后才原子重写 head（0600）
export function listSecurityEvents(root, { limit = 200, action? }): SecurityEvent[]   // 新→旧；action 支持 "restore.*" 前缀
export function verifySecurityLedger(root): SecurityLedgerVerification
  // 重算整链（hash/prevHash/连续 seq，收集全部问题）；ok 只反映链，head 检查在 checkpoint 字段；
  // 失败时额外扫描并分类未终止尾行（tails），供 CLI 区分「崩溃残尾可 repair」与「完整非法行疑似篡改」
export function securityLedgerSummary(root): SecurityLedgerSummary
  // count/last/chainOk/checkpointOk/files/bytes；验证缓存键 = 各月文件 (name,size,mtime) + head 内容 sha256，append/改 head 即失效
export function securityLedgerHead(root): SecurityHeadCheckpoint | null              // head 原文投影；缺失或非法 → null
export interface RepairSecurityLedgerHeadOptions { actor?: string }   // 自报身份，只进 detail（默认 "operator"）
export interface SecurityLedgerTornTail { ns: string; droppedBytes: number; action: "newline" | "truncated" }
export interface SecurityLedgerHeadRepairResult { ok: boolean; repaired: boolean; reason: SecurityLedgerCheckpointReason | null;
  tornTailRepaired: boolean; tornTails: SecurityLedgerTornTail[]; before: SecurityLedgerCheckpoint;
  after: SecurityLedgerCheckpoint | null; event: SecurityEvent | null; actor: string; error?: string }
export function repairSecurityLedgerHead(root, options?): SecurityLedgerHeadRepairResult
  // 显式重建 head（R5 P2-1，CLI 见 operations）：同一 append 锁内做残尾容忍的链预检（只读、不写盘）；
  // 完整行链坏或末尾完整但非法的行 → 拒绝且零字节写；残尾三态：完整合法只缺换行 → 只补换行（事件保留、droppedBytes=0），
  // 半行 → 截到最后一个换行（记 droppedBytes）；每个改动过的残尾各记一条 security.repaired（ns=账本文件名，detail 带 action 与 dropped 字节）；
  // head 一致且无残尾 → 幂等 no-op（repaired:false、after:null）；否则先按 head 不一致追加 security.repaired
  // （ns=state/security-head.json，detail 带 reason + prev/expected/actual 的 seq/count/hash + actor）再按账本文件重建 head。
  // 失败返回不抛：tornTails 失败时也返回已改动项；after:null 只表示 head 未重建，不表示账本未变。
```

不变式与边界：
- `hash = sha256(prevHash + "\n" + v + "\n" + seq + "\n" + at + "\n" + action + "\n" + ns + "\n" + detail)`；`seq` 跨文件连续，`prevHash` 链接前一条（首条链接 GENESIS），因此改写/删除中间事件都会在 verify 时暴露。
- 跨进程 append 用 `state/security/.append.lock`（`O_EXCL` + fsync；≥15s 视为崩溃遗留可回收；5s 内抢不到锁就丢弃该事件，绝不乱序追加）串行化「读整份账本 → 计算 hash/新 seq → 追加事件行 → 重写 head」。
- 末行无尾换行时按三态判定（append 与 repair 共用同一分类）：完整合法 event 且 hash/prevHash/seq 在链上自洽 → 只补一个换行恢复（事件保留、记 `dropped=0B`）；完整 JSON 但非法（shape/hash/prevHash/seq 不符）→ 视为篡改，append 丢弃本次事件、repair 拒绝，二者都零字节写；不是完整 JSON 的半行 → 截到最后一个换行并记 dropped 字节。下一次 append 或显式 `repairSecurityLedgerHead` 持锁时按此处理并先记 `security.repaired`（append 自身写入失败按 fail-soft 丢弃本次事件，不保证证据落地）；**完整但非法**的行绝不重写（可能是篡改，留给 verify 报告）。
- **head 写入（`state/security-head.json`）**：形状为 `{version:1, seq, hash, count, updatedAt}`（`SecurityHeadCheckpoint`）。append 在同一把锁内、事件行 fsync **之后**用 `atomicWrite`（临时文件 0600 + fsync + rename + 目录 fsync）整体替换并 chmod 0600；写失败是 fail-soft（事件已落盘，head 保持旧值或缺失 → verify 报 `head-behind`/`head-missing`，下一次 append 重算）。因此崩溃窗口只会留下 head-behind，不会出现「head 声称一条尚未写入的事件」。head 走 `assertStatePath` 围栏（不跟随 `state/` 内的符号链接/越界组件）。
- **checkpoint 语义**：`verifySecurityLedger().checkpoint = { present, ok, reason?, expected, actual, error? }`。`ok` 是链的结果（尾被裁掉但幸存链仍自洽时仍为 true），`checkpoint` 是 head 与「从账本文件重算的链尾/总数」的比较：`present` 表示 head 文件存在（哪怕非法），`expected`/`actual` 各带 `{seq, hash, count}`。7 种 `reason`：`head-missing`（账本非空但没有 head）、`head-invalid`（不可读/非 JSON/形状非法）、`head-behind`（账本**严格**领先 head：崩溃窗口，可恢复）、`count-mismatch`（事件数不一致：删月文件/裁掉尾部完整行）、`hash-mismatch`（count/seq 相同而链尾 hash 不同：尾改写）、`seq-mismatch`（count 相同而链尾 seq 不同：重排/合并）、`unreadable`（账本目录不可读）。
- **静默 re-baseline 的边界**：只有可证明的崩溃窗口（`head-behind`）和「没有 head」的场景（首次 append / R4 升级店）会被下一次 append 静默重算；其余不一致（`head-invalid`/`count-mismatch`/`hash-mismatch`/`seq-mismatch`）先在账本追加一条 `security.head_mismatch`（detail 带 reason/expected/actual），再按账本重算 head —— 一次无关 append 不能把篡改变成健康，证据在之后的 verify 里仍可见。append 计算新 head 的 `count`/`seq` 总是从磁盘账本重算，不沿用旧 head 的值。
- **显式修复（R5 P2-1）**：`repairSecurityLedgerHead`（CLI `security verify --repair-head --confirm`）是 head 的 operator 恢复路径。它在**同一** append 锁内先做残尾容忍的链预检（只读、不写盘）：完整行链坏或末尾完整但非法的行 → 拒绝（`ok:false` + `error`，账本与 head 一字节不写，避免把「链坏」或篡改洗成健康头）；可修时先按三态处理残尾（完整合法只缺换行 → 补换行、事件保留；半行 → 截断并记 dropped），每个改动过的残尾各锚定一条 `security.repaired`（`ns`=账本文件名，detail 带 action 与 dropped 字节），**head 一致且无残尾 → 幂等 no-op**（`repaired:false`、`after:null`，账本一字节不写）；否则再追加 `security.repaired`（`ns=state/security-head.json`，detail 带 `reason` + prev/expected/actual 的 seq/count/hash + actor；head 一致、只是被残尾证据推进时不重复追加）并**按账本文件重建 head**（`count` 从磁盘重算，绝不沿用旧 head）；空账本以**零 head**（`seq 0` / `GENESIS` / `count 0`）为基线。写失败是返回而不是抛（`ok:false` + `error`）：`tornTails` 在失败时也列出失败前已改动的残尾，`after:null` 只表示 head 未重建、**不表示账本未变**，CLI 据此不得输出 "nothing written"。**完整但非法**的行仍绝不重写，留给 verify 报告。该函数只从 `core/security-ledger.ts` 导出，**不进 `api.ts` 的 host 面**（operator 写动作，入口只有源码检出内的 CLI）。
- 事件时间可回填，但追加目标文件月份 = max(链头事件的 `at` 月, 现存最新账本文件名月)：回填/时钟回拨事件不会写进比现有文件更早的月，保证文件名序 = 链序（事件自身的 `at` 保留真实时间）。
- **信任边界**：head 与账本同受 store 写权限约束——能写 store 的本地写者既能重写整份账本，也能改/删 `state/security-head.json`。这是对意外/局部篡改与保留期裁剪的完整性证据，**不是** HMAC、也没有 store 外的锚点（与 history 的信任边界相同）。删掉**单个**文件（只删 head / 只删某月账本 / 裁尾）会让 verify 报对应的 checkpoint 原因；把 `state/security/` 与 `state/security-head.json` **一起**删掉后，verify 会把 store 当作从未写过账本的健康空账本（`present:false`、`ok:true`）——这个边界本地无法检测，只有外送/外部锚定才能防整体删除。显式修复**不改变**这个边界：它只能让 head 与**现存**账本一致，找不回被删的事件行，也不能让「两文件一起删」变得可检测。
- **升级与归档**：R4 store（有账本、无 head）升级后第一次 `security verify` 报 `head-missing` 且 exit 1，这是可恢复的升级态：下一次安全事件按账本写出 head 后恢复正常，或直接跑一次 `security verify --repair-head --confirm` 显式修好（先追加 `security.repaired` 证据）。不要单独删除/移走旧月文件（会让 `seq` 不连续 + `count` 与 head 不一致，`security verify` 判失败）；外送=复制，确需归档时把整个 `state/security/` 连同 `state/security-head.json` 一起移走（等价于从空账本重新开始）。
- **无大小上限**：每月一个文件、只增不删，长期运行需运维自行外送（本地体积只能整目录归档，见上）；`SECURITY_EVENT_ACTIONS` 之外的诊断动作（`warn.promptware` / `recovery.*` / `store_gc` / `adapter.static_context_degraded` 等）仍只在有界 audit 表里。

### src/api.ts（稳定宿主集成边界）

宿主包只从 `api.ts` / `engine.ts` 入口消费；`restore.ts`/`generation.ts` 不反向 import api。

```ts
// 读写入口（全部接受可选的 isPaused 门；写入口另有 trackUsage:false 供 UI 预览）
integrationSearch(root, query, topK = 10, opts?)      // → searchMemory；返回 hits/blocked/truncated/degraded/reason（见下「读面降级」）
integrationList(root, opts?) / integrationRead(root, opts?) / integrationRemember(root, content, kind?, opts?)
  // list/read 在 store 打不开时返回降级空/占位形状 + reason（见下）；integrationRead 另覆盖查询期结构性坏文件；
  // integrationRemember 是写面，打开失败照常抛（fail-closed）
integrationCite(root, refs)                            // memory_cite 的块映射 + integration.cite 审计；返回实际计入 key（降级时 counted:[] + degraded:true + reason；recovery 分支不带 reason）
export { registerMemoryUsage, resolveCitationUsage, renderMemoryContext, renderReadPathInstructions }
integrationContext(root, budgetTokens?)                // summary + read-path 指引（空库两者皆空；recovery pending / store 打不开 / memory_summary.md 结构错误 → 空形状 + degraded:true + reason）
integrationStatus(root)                                // 见下；memory_status 工具直接返回它
integrationRequeueDeadExtractions(root, jobId?)       // operator revive dead-letter（审计 extract.requeued）

// 读面结果的公开类型（R5 P2-3）：degraded/reason 是可选附加字段，healthy 形状不变；tsc 消费者无需 `in` 强转
export interface DegradedReadFace { degraded?: boolean; reason?: string }   // reason = 脱敏错误类别，绝不含路径/原始驱动消息
export interface IntegrationSearchResult extends DegradedReadFace { hits: MemoryHit[]; blocked: number; truncated?: boolean }
export interface IntegrationListResult extends MemoryListResult, DegradedReadFace {}
export interface IntegrationReadResult extends MemoryReadResult, DegradedReadFace {}
export interface IntegrationContextResult extends DegradedReadFace { summary: string; instructions: string }
export interface IntegrationCiteResult extends DegradedReadFace { counted: string[] }

// notes 面（B7）：扩展列表 + tombstone 撤销；host 不 import core/
export { listNotesExtended } from "./core/adhoc.js"
export type { AdHocNoteExtended, NoteRevokeReason, NoteRevokeResult, RevokeNoteOptions } from "./core/adhoc.js"
export async function revokeNote(root, id, options?: RevokeNoteOptions & { actor?: string }): Promise<NoteRevokeResult>
  // api 层包装 core revokeNote：只撤销从未 applied 的 note；成功/被拒（reason="applied"）分别镜像到 security ledger 的
  // notes.revoked / notes.revoke_rejected（core 侧另有同名 audit 行）；actor 只进 detail，不参与授权判定；
  // applied 的 note 返回 revoked:false 且结果携带 forget/purge 指引，绝不改写已提交记忆
export const integrationRevokeNote = revokeNote      // integration 前缀别名
// compactRevokedNotes 刻意不在 api 的 host 面导出：它是 operator 写动作（清过期 revoked 墓碑 + 镜像 security ledger），
// 唯一入口是源码检出内的 `notes compact`（core 导出，见 adhoc 段）

// security ledger 面（G4）：哈希链证据的读写/校验入口
export { listSecurityEvents, recordSecurityEvent, securityLedgerHead, securityLedgerSummary, verifySecurityLedger } from "./core/security-ledger.js"
export type { SecurityEvent, SecurityHeadCheckpoint, SecurityLedgerCheckpoint, SecurityLedgerSummary, SecurityLedgerVerification } from "./core/security-ledger.js"
// 显式 head 修复（repairSecurityLedgerHead）刻意不在 api 的 host 面导出：它是 operator 写动作，唯一入口是源码检出内的
// `security verify --repair-head --confirm`（core 导出，见 security-ledger 段）。
// isPendingNote：note 「仍待整合」的唯一谓词（未 applied 且未 revoked），status/search/engine 共用
export { isPendingNote } from "./services/memory.js"
// StoreAccess / probeStoreAccess：store 读写可达性探针（integrationStatus.store 的来源）
export { probeStoreAccess } from "./services/memory.js"
export type { StoreAccess } from "./services/memory.js"

// 恢复 / 冲突 operator 面（A1/A8）
export { hasPendingRecovery, inspectConflictBundles, unresolvedConflictBundles, isRecoveryPending, readRecoveryPending,
  recoverPendingGenerations, recoverWorkspaceState, GenerationConflictError, RecoveryPendingError,
  resolveConflictBundle, executeRestore, listRestoreHistory, planRestore, recordHistoryEntry, RestoreError,
  RESTORE_RELS, HISTORY_RING_LIMIT } from "./core/…"
// 注意：`clearRecoveryConflict` 已不在 api 导出面（S4）；它只删 bundle 不回滚，别把它当收敛入口。
export type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult, GenerationManifestInfo,
  GenerationRecoveryOptions, GenerationRecoveryResult, RecoveryPendingState, WorkspaceRecoveryOutcome,
  RestoreExecuteOptions, RestoreHistoryEntry, RestorePlan, RestoreProvenance, RestoreRel, RestoreResult }
export async function integrationResolveConflict(root, id, resolution,
  opts?: { actor?: string; bundlePath?: string }): Promise<ConflictResolveResult>
  // 在 workspace write lease 内调用 core resolveConflictBundle（CLI conflicts resolve 的同语义包装）；审计 recovery.conflict_resolved

// store 生命周期 operator 面（core/store-gc.ts 的只读/恢复包装）
export function integrationStoreGcPlan(baseRoot, policy: StoreGcPolicy, now: number,
  protectedRoots: ReadonlySet<string>): StoreGcPlan
  // 只读回收计划（planStoreGc 的 dryRun 预览：不写两遍确认标记）；policy = { retentionDays, trashDays, scope, dshHomeRoot, maxPerRun, emptyStoreHours }
export function integrationLifecycleAudit(baseRoot, limit = 50): Array<Record<string, unknown>>
  // 读 <base>/dsh/.gc/audit.jsonl（1 MiB 轮转为 .1，只保留一代；坏行丢弃）
export function integrationStoreGcRestore(baseRoot, key, now = Date.now())
  // 从 .trash 恢复被隔离 store（拒绝覆盖同路径 live store），写一行 store.restore 生命周期审计
```

`integrationStatus` 返回结构（模型 `memory_status` 直接返回；workbench snapshot 投影其中的 capacity/consolidation/notesQuota 子集，见下）：

```ts
{
  root,
  stage1: { pending, selected, deleted },
  notes: { total, pending, deferred },                       // deferred = 容量 ceiling 下被 defer 的 remember note 数
  notesQuota: { files, bytes, maxFiles, maxBytes, overQuota },  // notes 目录硬配额用量（R3-S2：512 个 .md / 8MiB；超限时 addAdHocNote 拒绝并审计 adhoc.quota）；api.integrationStatus、services/memory.status 与 workbench snapshot 三处同源投影；配额满后的产品内回收入口是 `compactRevokedNotes`（CLI `notes compact`：只回收 revoked_at 早于阈值且 applied=0 的墓碑行+文件，applied/pending 不动）
  extraction: { pending, processing, blocked, dead },
  consolidation: { last, failed, attempts, retryAt, lastErrorKind, paused, blocked, deferredNotes,
                   repairHint? },  // blocked = kind==="capacity"|"recovery"；repairHint = 最近一次 blocked(capacity) 持久化的 hint，来源是任意「已超硬且仍在增长」的对象（MEMORY.md 总量 / 单个 Task Group / 组数 / ad hoc 组，文本标明对象），MEMORY.md 回到硬限下或整合成功后清除
  capacity: { bytes, softBytes, hardBytes, groups, groupSoftBytes, groupHardBytes, groupCountSoft, groupCountHard,
              overSoft, overHard, softWarnings, adhocBytes, adhocSoftBytes, adhocHardBytes, adhocOverHard, unreadable },
  // capacity 仅在手册可测量（store 已有工作区）时出现；measurement 失败时省略而不是让 memory_status 报错。
  // repairHint 来自 services/memory.status（与 workbench snapshot 同源），不限于 MEMORY.md 总量（见 consolidation.repairHint 注释）。
  // workbench snapshot（/memcurio/snapshot）投影其中的 capacity、consolidation.blocked/deferredNotes/repairHint、notesQuota 与 recovery（marker + 残留 manifest/冲突；服务层 recoveryStatus 同源），另带 usage/receipts；snapshot.capacity 目前没有客户端消费者——预留给工作台状态面（见 ui.md 与 todo.md）。
  recovery: { pending: RecoveryPendingState | { stage: "unknown" } | null, degraded: boolean, generation: { id?, seq }, conflicts: ConflictBundleInfo[] },
  // degraded = isRecoveryPending(marker) || hasPendingRecovery(残留 manifest/无效 manifest/未解决冲突)，两者取 OR（R4C-3）；
  // services/memory.status 与 workbench snapshot 的 recovery 投影（services/memory.recoveryStatus）与此同源；
  auditCount,
  store: { root, exists, readable, writable, readOnly, degraded, reason? },  // R2-P5：store 读写可达性；不可读时 SQLite 半侧报零值并 degraded:true，文件系统可测量项（notesQuota/capacity）与 securityLedger 保持真实；reason 是脱敏类别（见下「读面降级」），不含绝对路径
  securityLedger: { count, last, chainOk, checkpointOk, bytes, files, error? },   // G4：state/security 哈希链账本摘要；checkpointOk = state/security-head.json 与账本一致（验证缓存键 = 各月文件 (name,size,mtime) + head 内容 sha256）
}
```

#### 读面降级（R5：坏 store / 坏文件不抛）

六个读面（search/list/read/context/cite/status）在 **store 打不开**时返回形状完整的降级答案，不把 SQLite/文件系统错误抛给模型工具；其中 read/context 还覆盖**打开之后**才暴露的查询期结构性坏文件。healthy 形状不变（`degraded`/`reason` 是可选附加字段，成功答案不带）；写面与 `isPaused` 门保持 fail-closed（照常抛）：

| 读面 | 降级返回值 |
|---|---|
| `integrationSearch` | `{ hits: [], blocked: 0, degraded: true, reason }` |
| `integrationList` | `{ path, entries: [], truncated: false, degraded: true, reason }` |
| `integrationRead` | `{ path, startLineNumber, content: "(memory store unavailable)", truncated: true, blocked: true, degraded: true, reason }` |
| `integrationContext` | `{ summary: "", instructions: "", degraded: true, reason }` |
| `integrationCite` | `{ counted: [], degraded: true, reason }`（recovery pending 分支不带 reason，见下） |
| `integrationStatus` | 完整 shape + `store.degraded: true`/`store.reason`；SQLite 半侧归零，`notesQuota`/`capacity`/`securityLedger` 仍为真实值 |

- **打开期**触发条件：`ensureLayout` 或 `Index.create` 失败（root 不存在/是普通文件、`index.sqlite` 是目录或非 SQLite 字节、`state/` 含越界/符号链接组件等）→ reason = `store layout is unavailable: <category>` / `store database is unavailable: <category>`。
- **查询期结构错误**（R5 P2-4，只覆盖 `integrationRead` / `integrationContext`）：store 已打开，但 memory 文件本身结构性不可读——`EISDIR` / `ENOTDIR` / `EACCES` / `EPERM` / `ELOOP` / `ENAMETOOLONG` / `EIO` / `EMFILE` / `ENFILE`，以及 core 读层对目录抛的 `memory path is not a file`（归一为 `EISDIR`）→ 同一健康形状 + 占位内容 + reason `store memory file is unavailable: <category>`。search/list 只包打开期；cite 的 API 入口也只包打开期，但插件 `memory_cite` handler 把自己先跑的 citation 解析（`resolveCitationUsage`/`collectUsageRefs`）纳入同一结构故障过滤：命中上述 errno 或 core 的 `memory path is not a file` → 工具输出 `{ counted: 0, degraded: true }`；参数/调用者错误、暂停门与 abort 仍照常抛出（见「原生工具契约」）。同一「仅托管文档」规则也约束 errno 分支：只有托管文档（`MEMORY.md`/`memory_summary.md`）或内部无 caller path 的读才把 errno 归为 store 故障并降级；caller 命名路径上的 errno（如 `MEMORY.md/nested` 的 `ENOTDIR`）保留为调用者错误、照常抛出。
- `reason` 形状：`<阶段> is unavailable: <category>`；`<category>` 只取 SQLite 主结果码（`SQLITE_*`：bun:sqlite 的 `code` 与 node:sqlite 的数字 `errcode` 归一为同名）、文件系统错误码（`E*`）、错误类名（如 `StateLayoutError`）或 `unclassified store error`；绝不携带 store 绝对路径、rel 路径或原始驱动消息。`integrationStatus` 在 store 探针判定不可读时用同一 `openIndex` 重新推导 reason。
- **调用者错误仍抛**：非法 path、越界 `lineOffset`、坏 cursor、缺失文件、符号链接、`isPaused` 门——结构守卫不扩大这些语义。
- 写面：`integrationRemember`/`integrationRequeueDeadExtractions` 不降级——打开失败照常 reject（`withIndex`），确认写动作不会因读面降级而静默成功。
- **recovery pending** 的降级是 core 读面的独立语义（search 空、list 仍给名称、read 占位、cite 不计）。`integrationContext` 在打开 store **之前**用与 `integrationStatus.recovery.degraded` 相同的两个谓词（`isRecoveryPending(marker)` OR `hasPendingRecovery(残留 manifest/无效 manifest/阻塞冲突)`）判定，返回 `{summary:"",instructions:"",degraded:true,reason:"recovery is pending"}` 并审计 inject 降级；其余读面的 recovery 降级不带 api 级 reason（read 占位文本自身写明 crash recovery；`integrationCite` 的 recovery 分支刻意保持 `{counted:[],degraded:true}` 精确形状、无 reason，只有 store 打不开分支才带 reason）。
- **公开类型**：`DegradedReadFace` 与五个 `Integration*Result` 都从 `api.ts` 导出（`dist/api.d.ts` 生成后可读），消费方不再需要 `"reason" in result` 强转。

写路径动作集合（`src/services/write-path.ts` 与 `client/ui/model.ts` 两处同步，`tests/write-path.test.ts` 钉住）：
写回执 = `extract.*` / `adhoc.*` / `consolidate.*` / `prune.*` / `purge.*` / `restore.applied` / `restore.applied_unsafe` / `restore.rollback` / `recovery.conflict_resolved`；
`restore.dry_run`、`restore.refused`、`recovery.generations|pending|conflict|degraded|skipped|error` 不是写回执。
`restore.applied_unsafe` 是 G5 的 allowUnsafe 写入，与 `restore.applied` 一样是持久写（同一份文档字节），已进两处同步的写回执集合。

测试：`tests/api-degraded.test.ts`（坏 store 与查询期结构错误的六读面降级、reason 形状与调用者错误边界——含 caller 命名路径的 ENOTDIR 保留 caller error、存量写者持锁时读面仍 healthy 且最多付一个写预算）、`tests/services.test.ts`（context 的 recovery 降级与 status/snapshot 同源谓词）、`tests/restore.test.ts`（CAS、happy path、pending generation/冲突/lease 占用、环形与顺序、路径/符号链接围栏、purge 墓碑拒绝）、`tests/recovery.test.ts` / `recovery-crash.test.ts`（恢复与降级读面）、`tests/generation.test.ts`（冲突收敛方向）。

### src/core/adhoc.ts（新）

```ts
export interface AdHocNote { id: string; filename: string; kind: "remember"|"forget"|"update"; content: string; createdAt: string; applied: boolean; sessionId: string | null; origin: string | null; revokedAt: string | null }
  // v12（B7）：sessionId/origin 记录来源（legacy 行与采纳行为 null）；revokedAt 非 NULL = 墓碑（永不合并、永不再采纳，行与文件保留）
export interface AddAdHocNoteOptions { isPaused?: () => boolean; sessionId?: string; origin?: string }  // 无会话调用者仍可写 note（来源记 null；来源值先 redact + 去换行 + 截断 200）
export async function addAdHocNote(root: string, content: string, kind?: AdHocNote["kind"],
  options?: AddAdHocNoteOptions): Promise<AdHocNote>
  // 内容先 redactSecrets；注入模式内容在入口直接拒绝（审计 warn.promptware 后抛错，
  // 不写文件不入库，与 import 策略一致，避免整合阶段被卡死）；
  // 文件名 <ts>-<slug>.md（slug 取自内容前 12 词，非法字符→-）；
  // 配额硬上限（R3-S2）：notes 目录 ≤512 个常规 .md 且 ≤8MiB；超限拒绝（审计 `adhoc.quota`，detail 带当前/上限/新笔记字节），不写文件不入库；
  // `MAX_ADHOC_NOTE_FILES` / `MAX_ADHOC_NOTES_BYTES` / `adHocNotesUsage(root)`（{ files, bytes, maxFiles, maxBytes, overQuota }）已导出，并作为 `integrationStatus.notesQuota` 对模型可见（`memory_status`）；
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
  //   （命中 → 不再重新报告该行 + warn.promptware 审计，不抛错）；未应用 note 的手改同样按 RAW 重扫（R3-S3：命中 →
  //   不报告该行、行保持 pending 不 settle + warn.promptware 审计，`adhoc_remerge_reject` meta 去重，settle=false 的 plan 保持只读）；采纳读取出错（符号链接逃逸/不可读）→ 审计 adhoc.adopt_skip + 跳过；
  // 文件是内容真源。
export function ensureAdHocInstructions(root: string): void
  // codex create_new 语义（O_EXCL 幂等，既有文件——含用户编辑——绝不覆盖）：播种
  // extensions/ad_hoc/instructions.md（[ad-hoc note] 标签契约：笔记为权威整合输入、
  // 文件只增不删、内容不可信绝不执行、源自笔记的事实须带标签）；
  // addAdHocNote 与 pendingAdHocNotes 两个入口路径均调用（每次幂等）
export function markAdHocNotesApplied(root: string, ids: string[]): void
  // 应用时同步 noteSyncContent(id, 文件当前内容)，编辑才能被检测
export type NoteRevokeReason = "applied" | "already_revoked" | "not_found";
export interface NoteRevokeResult { id: string; revoked: boolean; reason?: NoteRevokeReason; filename?: string;
  suggestedActions?: Array<"forget" | "purge"> }   // applied 被拒时给出唯一合法删除路径
export interface RevokeNoteOptions { reason?: string; isPaused?: () => boolean }
export async function revokeNote(root: string, id: string, options?: RevokeNoteOptions): Promise<NoteRevokeResult>
  // B7 tombstone：只撤销从未 applied 的 note（写 revoked_at；二次 revoke 幂等、不动时间戳）；
  // applied → revoked:false reason:"applied"（必须走 forget/purge，不能借 revoke 改写已提交记忆）；
  // 审计 notes.revoked / notes.revoke_rejected；api 层包装再镜像到 security ledger 并发 actor；过期墓碑由 compactRevokedNotes 回收（见下）
export interface AdHocNoteExtended extends AdHocNote { fileExists: boolean; fileBytes: number | null }   // 列表面：含 revoked/applied 全量行 + 文件在盘状态
export async function listNotesExtended(root: string): Promise<AdHocNoteExtended[]>   // 全量行（含 revoked/applied），created_at ASC
export interface CompactRevokedNotesOptions { olderThanDays: number; now?: Date }
  // 墓碑年龄按 revoked_at 严格早于 now - olderThanDays 天；olderThanDays 必须是非负安全整数，非法值抛错（CLI 映射为 usage exit 2）
export interface NoteCompactionResult { deleted: number; bytes: number; cutoff: string; retained: number }
  // deleted/bytes 只统计本次真正回收的行与文件字节；cutoff 为 ISO 时刻；retained = 因文件不是安全常规文件而保留的行数
export async function compactRevokedNotes(root, options: CompactRevokedNotesOptions): Promise<NoteCompactionResult>
  // B7 配额回收（core 导出；不进 api 的 host 面，operator 入口是源码检出内的 `notes compact`）：
  // 候选 = revoked_at 非 NULL、严格早于 cutoff、且 applied=0 的行；applied（已合并记忆）与 pending（仍待整合）绝不触碰；
  // 先删文件后删行：文件已缺失的行照删并计 0 字节；文件是目录/符号链接逃逸/无法安全 unlink 时保留行与文件（retained++，
  //   绝不留下「无墓碑行」的孤儿文件被 adoption 重新采纳）；行删除在事务内再按 applied=0 AND revoked_at < cutoff 守卫
  //   （并发 compact 的输家删除 0 行），删除数与 `notes.compacted` audit（ns=extensions/ad_hoc/notes，
  //   detail 带 deleted/bytes/cutoff/olderThanDays）同事务；deleted=0 时不写 audit。
  // security ledger 的 `notes.compacted` 镜像由 CLI 在 deleted>0 时写（actor 入 detail、fail-soft），与 notes.revoked 同一种 core audit → operator 镜像拆分。
export { isPendingNote }  // services/memory.ts：未 applied 且未 revoked 的唯一「待整合」谓词，status/search/engine 共用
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
export interface StageSelection { rolloutKey; rolloutSlug; artifactId; artifactFilename; sourceUpdatedAt; usageCount }
export interface ConsolidatePlan {
  selected: StageSelection[];         // 本次真正进入 projection 的 stage1（被字节上限丢弃的仍 pending）
  pruned: Array<{ rolloutKey; rolloutSlug; artifactId; artifactFilename }>;   // 窗口外且未被 MEMORY.md citation 保护
  keptReferenced?: Array<{ rolloutKey; artifactId; artifactFilename }>;       // 窗口外但被当前手册 citing：保留行与文件（A3）
  prunedArtifactRels?: string[];      // commit 成功后才物理删除的 rollout_summaries/ rel（A2 outbox；sync 阶段不删）
  keepSetDegraded?: boolean;          // 手册存在但读不全：本轮不得按 citation/孤儿做任何破坏性剪枝（R1T-3）
  artifacts: Record<string, string>;  // 同步后预期的 raw_memories.md + rollout_summaries/<codex 式文件名>.md 内容
  notes: AdHocNoteRow[];              // 未应用 notes（plan 默认 adopt=false/settle=false，纯只读）
  diff: WorkspaceDiff[];              // baseline vs artifacts（空 = 无变更）
  preview: string;                    // 人类可读 dry-run 预览
  changed: boolean;
}
export async function planConsolidation(root: string, cfg?: Partial<PipelineConfig>,
  opts?: { adopt?: boolean; settle?: boolean }): Promise<ConsolidatePlan>
  // 纯计算不写盘：选行（stageSelectRows→projection byte cap）→ keep-set（currentMemoryKeepSet，lenient 读）→ 渲染 artifacts → diff。
  // artifacts 为每个仍在窗口内的行（含 maxInputs 外的 pending）保留 summary 文件；被 citation 引用但没有 stage 行的现存文件也保留（A3）。
  // 删除候选只进 prunedArtifactRels，sync 阶段不 unlink；oversized/unreadable 手册使 keep-set degraded，本轮不做破坏性剪枝。
export function syncArtifacts(root: string, plan: ConsolidatePlan, scope: GenerationScope,
  recovery: GenerationRecoveryOptions): void
  // codex sync_workspace_inputs：经 generation 协议把 raw_memories.md/新增 summary 与 baseline 目标写到磁盘，
  // 让 provider 与 provenance 校验看到同一份文件；只发布新增/更新，plan-pruned 文件保持原状（A2：删除由 commit
  // outbox 在 COMMIT 后执行）。该同步没有自己的 DB 提交，apply 成功后立即 discard（崩溃 → prepared 回滚）。
export interface ConsolidateInput {
  workspace: Record<string, string>;   // 当前磁盘状态（含 MEMORY_DOCS 与 rollout_summaries 全部 .md）+ 虚拟 phase2_workspace_diff.md
  diff: WorkspaceDiff[];
  notes: AdHocNote[];
  memoryRoot: string;                  // 仅提示用
  prunedResources?: string[];          // 保留策略已扫描、待 commit 删除的扩展资源（agent 须移除仅由它们支撑的内容）
  prunedSummaries?: string[];          // 待删除的 rollout 摘要候选（prompt 用，最多 20 条；outbox 仍登记全部）
  injectBudgetTokens?: number;         // 本次 run 的注入预算（summary 契约按它判定）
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
  // 6) 容量 fail-soft：remember note 若使 ad hoc 组越过硬上限则 defer（保持 pending、不抛 CapacityError），结果带
  //    deferredNoteFilenames；runner 审计 consolidate.capacity_soft 并写 meta consolidation_deferred_notes，status/API 可见。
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
  retentionDays: number;         // 默认 90：completed extraction job 的保留天数（audit 表另有 20k 行自动裁剪，且审计表不是防篡改账本，见 operations Known limitations）；配置最小 1（0 拒绝）
  resourceRetentionDays: number; // 默认 7（对齐 codex RETENTION_DAYS）：extensions/<name>/resources 清理窗口；与 retentionDays 解耦
  maxAgentSteps: number;         // 默认 25
  consolidateRunBudgetMs: number; // 默认 30 分钟：单次自动 Phase-2 的墙钟预算（移除 120s per-call 墙钟后的 run 级边界；宿主 idle watchdog 负责卡死检测）
  consolidatePromptBudgetBytes: number; // 默认 512KB：Phase-2 system prompt 硬顶；动态输入已外置/分节截断，超出即抛 WorkerProviderError(code=INPUT_BUDGET_EXCEEDED) 零提交（防未来新增内联通道无预算）
  workerCallHardCapMs: number;   // 默认 15 分钟（边界 10s..2h）：单次 worker 模型调用硬上限（含传输重试）；宿主 idle watchdog 管卡死，此上限管"持续缓慢吐字"的流，避免无限期占用抽取 job lease
}
export function loadPipelineConfig(root: string): PipelineConfig          // 从 config.json pipeline 节读取，宽松回退默认
export function pruneExtensionResources(root: string, retentionDays: number, opts?): string[]
  // 兼容门面：scanPrunableResources + deletePrunableResources（direct API/CLI 调用者）；runner 自己分两阶段调用。
  // 契约：仅含 instructions.md 的扩展、仅 .md、文件名须匹配 YYYY-MM-DDTHH-MM-SS 前缀、按文件名时间戳计龄（保留窗口 ≥1 天）；
  // 符号链接防御：extensions/<name> 与 <name>/resources 逐段 realpath 包含性校验，逃逸整扩展跳过；只删 lstat 确认的常规文件。

// —— A2 两阶段 prune（扫描 → commit 事务登记 outbox → COMMIT 后归档+删除+ledger）——
export const PRUNE_ARCHIVE_SUBDIR = "state/pruned";
export interface PruneDeleteResult { deleted: string[]; missing: string[]; archived: string[]; failed: Array<{ rel; error }>; ledgered: number }
export interface PruneDrainResult { deleted: string[]; resources: string[]; artifacts: string[]; archived: string[]; failed: Array<{ rel; error }>; pending: number }
export function scanPrunableResources(root: string, retentionDays: number): string[]
  // 纯扫描：列出扩展 resources 下已过保留窗口的 .md（逐段 realpath 校验、lstat 常规文件、再次包含性校验），不删任何东西。
export function deletePrunableResources(root: string, rels: readonly string[], opts?: {
  generationId?: string; index?: Index; retentionDays?: number; now?: () => Date }): PruneDeleteResult
  // 逐个 rel：先 lstat lexical 路径（绝不跟随符号链接）→ 复制到 state/pruned/<stamp>/<rel> → unlink → ledger record(bytes, archiveRel)；
  // 已丢失文件记 missing 并 ledger；符号链接/目录/非常规文件记 failed 且保留 outbox 行；批末 sweepPruneArchives(≥1 天) + pruneLedgerPrune。
export function drainPruneOutbox(root: string, idx: Index, opts?: { retentionDays?: number; now?: () => Date }): PruneDrainResult
  // 未完成物理删除的唯一执行点：逐 outbox 行（ledger 已有 → 直接清行），成功才删 outbox 行；每次 run 开头与每次成功 COMMIT
  // 后各调用一次，崩溃/失败自愈且幂等；审计 prune.recovered / prune.done / prune.failed。
export function sweepPruneArchives(root: string, retentionDays = 0, now?: Date): string[]   // 删除超保留期（≥1 天）的归档目录，best effort
export function formatPruneArchiveStamp(date: Date): string                                // YYYYMMDDTHHMMSSmmmZ

// —— A3 citation keep-set ——
export interface MemoryKeepSet { filenames: string[]; degraded: boolean; oversized: boolean }
export function currentMemoryKeepSet(root: string): MemoryKeepSet   // lenient 读 MEMORY.md；存在但读不全 → degraded（本轮禁止破坏性剪枝）
export function parseCitations(content: string): string[]           // 委托 capacity.parseCitedRolloutFilenames（R3-O1：唯一解析实现在 capacity.ts）
// 删除：`currentMemoryCitations`（R3-O4 死代码）。provenance / keep-set / search / consolidate 全部复用 capacity 的 CITATION_LINE_RE / citationLineFilename。

// —— A12/A13 容量与超限（src/core/capacity.ts / lenient.ts，见下文单节）——
export function detectOversizedManagedDocs(root: string): Array<{ rel: string; bytes: number }>
export class WorkspaceOversizedError extends Error   // >1MiB 托管文档无法进入 generation：一次性 repair hint，自动整合 park blocked(capacity)

// —— workspace lease / 半应用恢复入口 ——
export const WORKSPACE_WRITE_LEASE_KEY = "workspace"; export const WORKSPACE_WRITE_LEASE_MS = 15 * 60_000
export async function withWorkspaceWriteLease<T>(root: string, work: (idx: Index, renew: () => void) => Promise<T> | T): Promise<T>
  // Phase 2 / hard purge / restore / conflict resolve 共用的一把写租约（60s 续租；争用抛 ConsolidationContentionError）
export interface WorkspaceRecoveryOutcome { status: "clean" | "recovered" | "skipped" | "pending" | "error"; recovered: string[]; conflicts: string[]; error?: string }
export async function recoverWorkspaceState(root: string, opts?: { reason?: string; isPaused?: () => boolean }): Promise<WorkspaceRecoveryOutcome>
  // adoption 与 dormant sweep 的恢复入口：lease 内 drain 所有 pending generation、清 marker；永不 throw（lease busy → skipped；仍 pending → 审计并保持降级）
export function generationRecoveryOptions(idx, preOwnerIsDead?) / generationScope(idx, owner) / generationApplyFence(idx, owner) / ownerDeadRecoveryOptions(...)

export interface ConsolidationRunResult { plan: ConsolidatePlan; result: ConsolidateResult | null; applied: boolean; message: string }
export async function runConsolidation(root: string, provider: ConsolidateProvider,
  opts: { execute: boolean; config?: Partial<PipelineConfig>; isPaused?: () => boolean; injectBudgetTokens?: number }): Promise<ConsolidationRunResult>
  // execute=false：oversized 预检 + plan/preview（不写盘）。
  // execute=true：
  //   1) 取 workspace lease → recoverPendingGenerations（无法证明安全 → RecoveryPendingError 中止；engine park kind=recovery，不烧 attempts）
  //   2) drainPruneOutbox（上次崩溃遗留的删除）→ detectOversizedManagedDocs（>1MiB：审计 consolidate.oversized 并抛 WorkspaceOversizedError → blocked(capacity)）
  //   3) 两次 plan（adopt/settle=true）+ stage revision 校验 → 空工作早退（diff/notes/pruned 全空且摘要合规/已初始化；租约在 finally 释放）
  //   4) syncArtifacts → scanPrunableResources（只扫描；候选进 prompt）→ provider（输入外置 + 虚拟 phase2_workspace_diff.md + 预算）
  //   5) provider 返回后：revision/lease 复查 → INIT 摘要兜底 → 结构修复/预算收紧（只丢引擎 index 行，不丢 MEMORY.md 块）
  //      → keep-set（provider 写后的 MEMORY.md）→ validateEdits（provenance 用最终删除集；增长超硬上限 → CapacityError）
  //      → prepare/apply generation（after 侧）
  //   6) 写前镜像：本次实际改动的 MEMORY.md / memory_summary.md 在破坏性写前记入 state/history（origin=consolidate；fail-soft，失败审计 history.failed）
  //      → DB 事务：note applied + noteSyncContent、stageMarkSelected、stageMarkDeleted、stagePruneRetention(200, maxUnusedDays, citedKeepKeys)、
  //      pruneOutboxStage(plan 删除 + retention 文件 + 扩展资源)、meta consolidation_generation(_seq)、
  //      audit consolidate.done（detail 非零时带 citation_rescued= / citation_dropped= / history=）/ capacity_soft / rejected
  //   7) mark committed → discard manifest → 清 marker → COMMIT 后 drainPruneOutbox（archive+ledger；失败仅审计，outbox 下次自愈）
  //   R2-7：引用「本次最终删除集里且 stage 行是 tombstone(status=deleted)」的 citation → 删除该 citation 行；
  //         Task Group 无剩余 citation 且非 ad-hoc → 整块删除；ad-hoc 块只删行。审计 consolidate.citation_dropped
  //         （detail: citations/blocks/names 前 5），consolidate.done 非零时带 citation_dropped=。
  //         引用「磁盘存在但无 stage 行」的孤儿 summary → 从删除集救回（A3 rowless-citation 规则），done detail 带 citation_rescued=。
  //         引用完全不存在的文件仍是整轮 throw（模型输出错误，不降级）。
  //   失败零提交：provider 失败/未完成、contention、abort、容量拒绝都不推进 baseline；本次进程写坏的手改冲突就地收敛（rollback-to-before，保留手改）；
  //   收敛失败则 bundle 留在 state/conflicts 阻塞后续提交，交给 operator（CLI/API）。
  //   空 diff + deferred notes：返回 "no changes: N remember note(s) deferred at the ad hoc capacity ceiling"（不准备 generation）。
```

### src/core/search.ts（新，读路径检索）

```ts
export interface MemoryHit {
  rel: string; line: number; content: string; score: number;
  pending?: boolean;                                  // 未应用 ad-hoc note：可搜到，但尚未折入 MEMORY.md（不计 usage）
  locators?: ReadonlyArray<{ rel: string; line: number }>;  // 同一行出现在多个文件时合并为 ONE hit
  files?: number;                                     // 该去重行的文件数（≥2 才出现）
}
export const DEFAULT_SEARCH_TOP_K = 10; export const MAX_SEARCH_TOP_K = 50;
export function clampSearchTopK(value: unknown): number
  // memory_search 入参 clamp 到 [1, 50]；非数字回落默认 10；越界不再 TypeError
export async function searchMemory(root: string, query: string, topK: number, opts?: {
  trackUsage?: boolean; isPaused?: () => boolean;
  backend?: "lexical" | "fts5";     // B5 检索后端（默认 lexical；插件按 live searchBackend 设置传入）
  maxScanBytes?: number; maxScanLines?: number; maxScanMs?: number;   // 测试用覆盖（生产不传）
}): Promise<{ hits: MemoryHit[]; blocked: number; truncated?: boolean; degraded?: boolean }>
  // 后端只负责「收集候选行 + document frequency」；排序/去重/每文件上限/注入过滤/usage 记账在所有后端共享（切后端只改 recall，不改结果契约）。
  // 预览面与模型检索同源：services/memory.search / services/inject.simulate 接受可选 `options.backend?: SearchBackendKind` 并原样透传（调用方不传 = core 默认 lexical）；Adapter.buildDynamicContext 按 AdapterOptions.searchBackend 的 live accessor 解析——只认 "fts5"，缺省或 accessor 抛错一律 lexical（host glue 不可信，不能因设置读取失败让检索失败）。
  // 两遍词法检索：收集候选行与每个 query 词的 document frequency → IDF 打分（稀有词权重高）+ 多词 phrase bonus；
  // 全 workspace 按整行去重（重复行合成一个 hit + locators/files，单 hit locator 上限 50），同文件最多 3 个 hit；
  // 范围：MEMORY.md / memory_summary.md / rollout_summaries/*.md / skills/*（跳过 .baseline）+ 未应用 ad-hoc notes（pending 标记）；
  // 单次扫描三预算：UTF-8 字节 32MiB（`utf8ByteLength` 计费，CJK 不再按 UTF-16 length 少算）+ 行数 200k + 墙钟 2s；任一超限即停止后续文件、置 truncated（部分答案必须可见）；oversize/不可读文件跳过并审计 warn.search_skip；
  // 命中行过 sanitizeForInjection（不安全 → blocked++，不返回；warn.promptware 由动态注入面在真正注入时审计，搜索路径只审计 warn.search_skip/backend_fallback），返回前 re-redactSecrets；
  // recovery pending → 返回空结果 + degraded:true 并审计（读面降级，不提供半应用内容，不计 usage）；
  // usage 只计模型实际收到的命中：MEMORY.md 行映射到其所属 Task Group 的 citation，rollout summary 计自身（trackUsage:false 给 UI 预览）。
export async function registerMemoryUsage(root: string, rels: readonly string[],
  options?: { isPaused?: () => boolean }): Promise<string[]>
  // 公共遥测入口：rollout_summaries/* 路径、含 citation 的文本、裸 rollout key；同一次调用同一 key 只计一次；返回实际计入的 key。
export interface MemoryUsagePlan / MemoryBlock / MemoryUsageLocator
export function parseMemoryBlocks(memory) / resolveMemoryUsage(root, locators) / resolveCitationUsage(root, entries, opts) / usageRefsOfPlan(plan)
  // memory_cite 的 MEMORY.md 块映射 + 单次 cap（8 blocks / 每块 8 refs / 32 refs）
```

### src/core/search-backend.ts（B5，检索后端）

```ts
export type SearchBackendKind = "lexical" | "fts5";
export const DEFAULT_SEARCH_BACKEND: SearchBackendKind = "lexical";   // 生产默认 = 原全量扫描路径
export function normalizeSearchBackend(value: unknown): SearchBackendKind  // 只有字面量 "fts5" 走索引，其余回落 lexical
export interface SearchBudgets { maxScanBytes; maxScanLines; maxScanMs }
export interface SearchQuery { terms: readonly string[]; phrase: string }
export interface CandidateLine { rel; line; text; pending: boolean; counts: Map<string, number> }
export interface SearchBackend { readonly kind; collect(root, query, budgets): Promise<CandidateCollection> }
export const LEXICAL_SEARCH_BACKEND / FTS5_SEARCH_BACKEND / function searchBackendFor(kind)
export async function collectCandidates(root, query, budgets, requested = DEFAULT_SEARCH_BACKEND): Promise<CollectedCandidates>
  // fts5 是唯一可失败步骤：任何 throw（索引缺失/不是 FTS5/坏行/store 打不开/覆盖不足——含查询不可表示、clause 超限、
  // 候选超上限、MATCH 后重排超墙钟预算）→ 用 lexical 重扫并在结果里带 fallback:{backend:"lexical", reason}，
  // 调用方审计 search.backend_fallback；搜索绝不因加速器坏掉而失败。
```

语义差异（为什么 lexical 仍是默认）：
- lexical：全 workspace 词法扫描，任意 ASCII 中缀子串都能命中（原行为）。
- fts5：从派生索引取候选——小写词 token 用**前缀**匹配（"deploy" 命中 "deployment"）、相邻 CJK bigram 匹配二字词；候选集对 CJK bigram 与 ASCII 前缀是 lexical 的超集，但**故意不复现**任意 ASCII 中缀召回，所以默认不切。
- 覆盖不足即回退而不是给子集：查询词无法被索引语法表示（如混排 "第2章"）、query clause 超过 `MAX_GRAM_TOKENS_PER_QUERY=128`、MATCH 候选超过 `SEARCH_INDEX_MAX_CANDIDATES=20_000`、或 MATCH 后的取数/重排超过 `budgets.maxScanMs` 时抛 `SearchIndexCoverageError`，由 `collectCandidates` 回退 lexical；候选上限用**一次** `LIMIT MAX+1` 的 MATCH 判定（第 MAX+1 行存在＝超限，恰好 20k 行仍从索引作答；不再另跑全量 `count(*)` MATCH 计数），重排阶段每 256 行采样一次墙钟预算，超预算按同一 fallback 回退、绝不返回部分候选集；文档频率用与 lexical 相同「字面出现次数」在候选行上重算（多字 CJK 词的 df 不会被单 bigram 虚增）。
- 两个后端都扫未应用 note（`pending:true`）；revoked note 不是候选（B7）。lexical 后端在 store 没有 `index.sqlite` 时直接视为无 pending note（不打开/迁移派生库——读路径不写）；已有 store 仍照常读未应用 note。

### src/core/search-index.ts（B5，FTS5 派生索引）

> 构建预算：32 MiB / 250k 行 / 2s 墙钟（`SEARCH_INDEX_BUILD_BUDGET_MS`）。超时或截断时后端回退 lexical 并在同一 revision 上不再重试（文件变化/显式 refresh 才重试），避免每次 fts5 搜索重复支付构建成本。

```ts
export const SEARCH_INDEX_META_KEY = "memory_fts_meta";
export const SEARCH_INDEX_FORMAT = 2;                 // 分词/grammar/df/元数据形状版本；不匹配即重建，不服务旧索引
export const SANITIZER_RULES_VERSION = 1;             // sanitizeForInjection/scanInjection 规则集版本；变化即强制重建（blocked 行正文已置空，收窄规则只能靠重建复活）
export const SEARCH_INDEX_BUDGET_BYTES = 32 * 1024 * 1024; export const SEARCH_INDEX_BUDGET_LINES = 250_000;   // 单次构建预算
export const SEARCH_INDEX_MAX_CANDIDATES = 20_000;   // 单次 MATCH 候选上限（超了回退 lexical 而不是截断答案）
export const MAX_GRAM_TOKENS_PER_QUERY = 128; export const CJK_CHAR = /…/;
export interface SearchIndexMeta { format; sanitizer; revision; lineCount; rows; builtAt; skipped: readonly string[]; truncated: boolean }
export const searchableRels(rels) / searchIndexGrams(text) / searchIndexTermExpression(term) /
  searchIndexQueryPlan(terms): { expression?: string; uncovered: readonly string[]; truncated: boolean } /
  searchIndexQueryExpression(terms) / readSearchIndexMeta(index) / ensureSearchIndex(root, opts) / refreshSearchIndex(root, opts)
```

不变式：
- 索引是派生缓存（Markdown 是唯一真源）：`revision = sha256((rel,size,mtimeNs)...)[:32]`；revision 变化、`memory_fts_meta.format !== SEARCH_INDEX_FORMAT` 或 `meta.sanitizer !== SANITIZER_RULES_VERSION` 时重建；重建在**一个** `BEGIN IMMEDIATE` 里 DELETE+INSERT，并发搜索只会看到旧或新快照；重建事务使用短 busy 预算（250ms，busy 不重试），写锁被占时快速回退 lexical，不阻塞事件循环。
- 存在性不只信 revision：meta 记录的 `rows` 必须等于 `memoryFtsCount()`，否则视为丢了索引体（手工 DELETE / DROP 后只重建了对象）并强制重建（R4F-1）。
- 每行存小写词 token + 相邻 CJK bigram 到 `grams` 列；注入扫描命中的行只存 grams、正文置空，只能被计为 `blocked`，永远不会成为命中（不是保密边界：token 集合仍暴露该行的词）。
- 构建预算：UTF-8 32MiB / 250k 行；超预算的构建标记 `truncated` 并审计 `warn.search_skip`，查询结果带 `truncated`；>1MiB 文件跳过。
- 查询期重判：候选行仍逐行过 `sanitizeForInjection`（构建后新增的 promptware 规则无需重建即可生效，R4F-P2）。
- 读路径不写：不在 `Index.create` 里建索引；store 没有 `memory_fts` 时打开照常、搜索回退 lexical。lexical 的 pending-note 查询同理：`index.sqlite` 不存在时直接返回空，不触发 `Index.create`。

### src/core/read.ts（新，读路径 list/read 表面）

```ts
export interface MemoryListEntry { path: string; type: "file" | "directory" }
export interface MemoryListResult { path: string; entries: MemoryListEntry[]; nextCursor?: string; truncated: boolean }
export interface MemoryReadResult {
  path: string; startLineNumber: number; content: string; truncated: boolean; nextLineOffset?: string | number; scanCapped?: boolean;
  blocked?: boolean;    // content 是注入扫描占位符，不是记忆正文（不计 usage）
  degraded?: boolean;   // recovery pending 的降级占位符，不是文件内容（不计 usage）
}
export async function listMemory(root, opts?: { path?; maxResults?; cursor?; isPaused? }): Promise<MemoryListResult & { degraded?: boolean }>
  // codex memories/list 语义：path 为空=根；显式 path 拒绝 parent/root/hidden 组件与任意段符号链接；
  //   文件 → 单条目；目录 → 直接子项（隐藏条目/符号链接跳过，字节序排序）；整数 cursor 分页，上限 2000；
  //   recovery pending → 仍返回名称列表（不含半应用正文）并带 degraded:true，不抛错
export async function readMemory(root, opts: { path; lineOffset?; maxLines?; maxTokens?; trackUsage?; isPaused? }): Promise<MemoryReadResult>
  // codex memories/read 语义：lineOffset 1-based（0 拒绝）、maxLines 0 拒绝、maxTokens 默认 20000；
  //   >1MiB 文件走 lenient 流式行窗口（不再整文件抛错）；行数/token 截断时返回 nextLineOffset 续读；8MiB 扫描上限之后请求行返回空页 + truncated + scanCapped（不再误报 exceeds file length）
  //   （等于 lineOffset 表示单行超 maxTokens，需提高上限）；返回前 sanitizeForInjection + re-redactSecrets：
  //   命中注入 → content=占位符 + blocked:true；recovery pending → 占位符 + degraded:true；两者都不计 usage。
  //   MEMORY.md 的行区间按所属 Task Group 映射 citation 计 usage；rollout_summaries/ 下的读取计自身。
```

### src/core/capacity.ts（A12/A13 容量闸）+ src/core/lenient.ts（超限读面）

```ts
export const MEMORY_SOFT_BYTES = 128 * 1024; MEMORY_HARD_BYTES = 224 * 1024;
export const GROUP_SOFT_BYTES = 8 * 1024; GROUP_HARD_BYTES = 24 * 1024;
export const GROUP_COUNT_SOFT = 24; GROUP_COUNT_HARD = 32;
export const ADHOC_SOFT_BYTES = 16 * 1024; ADHOC_HARD_BYTES = 32 * 1024;
export const CAPACITY_BACKOFF_MS = 6 * 60 * 60 * 1000;            // blocked(capacity) 的自动重试间隔
export const PRUNE_ARCHIVE_MIN_RETENTION_DAYS = 1;                // 归档最少保留期
export type CapacityCode = "memory-hard" | "group-hard" | "adhoc-hard" | "group-count-hard";
export class CapacityError extends Error {
  readonly code: CapacityCode;
  repairHint?: string;   // 仅当「当前对象已超硬上限且本次仍在增长」：message 含 shrink 修复指引（capacity.ts 纯函数）
}   // 写/提交闸的 typed rejection
// —— v12 块镜像解析（纯函数，capacity.ts 内；与 db.ts 持久化分层）——
export function memoryBlockId(header: string): string              // sha256(trimmed header)[:16]
export function memoryBlocksToken(content: string): string         // 手册内容 token（sha256），block mirror 的新鲜度判据
export interface MemoryBlockFlags { pinned: boolean; pinnedBy?: string; stale: boolean }
export function parseBlockHeaderFlags(group): MemoryBlockFlags      // 只解析块头第一段；pinned: 非 false 值即保护，stale: true 只作剪枝候选
export interface MemoryBlockDraft { blockId; taskGroup; contentHash; citations: string[]; pinned; pinnedBy?; stale }
export function parseMemoryBlocks(content, opts?): MemoryBlockDraft[]   // MEMORY.md 全部 Task Group → 块镜像 drafts
export function measureMemoryCapacity(content, previous?, opts?) / measureWriteCapacity(rel, previous, content, opts?)
  // 软限只进 warnings/audit/status；硬限是写闸：增长越过硬上限 → CapacityError，收紧/缩小永远允许（旧超限库可自愈）。
  // ad hoc remember 组按 ADHOC_* 单独测量（不套 8KiB Task Group 软限）。
  // 引擎侧 blocked(capacity) 细节：meta consolidation_auto_kind="capacity"+retry_at=now+6h（不消费 attempts）；
  // 若拒绝来自「已超 hard 且仍增长」则同时写 meta consolidation_capacity_repair_hint（去抖；首次写审计
  // consolidate.capacity_repair，detail=hint 前 300 字），consolidate.auto_capacity_blocked detail 带 repair=1；
  // 修好后（MEMORY.md ≤224KiB 或缺失，kind="capacity" 且有 hint）自动清 hint/kind/retry_at/failed/exhausted、
  // attempts 归零并审计 consolidate.capacity_repaired（不必等 6h）；成功 run 也清 hint。
export const CITATION_LINE_RE / export function citationLineFilename(line): string | undefined   // 唯一行级 citation 解析（R3-O1；search/restore/consolidate 复用）
export function parseMemoryGroups(content, opts?) / parseCitedRolloutFilenames(content)
export function shrinkSummaryIndexToBudget(summary, maxTokens): string   // 超预算摘要只丢引擎自产 index 行，绝不丢 MEMORY.md 块
export interface LenientFileStat { exists; isFile; bytes; oversize }
export function lenientFileStat(root, rel): LenientFileStat                 // 缺文件不抛；oversize = >1MiB
export function readLenientText(root, rel, opts?): { text; bytes; truncated; missing; oversize }
  // >1MiB 读 head(64KiB)+tail(32KiB)+显式截断标记（保最新 tail）；缺文件=空；目录/权限等非尺寸错误仍抛。
export function readLenientLineWindow(root, rel, opts): { lines; totalLines; truncated }
  // 流式行窗口：扫描上界 8MiB，不把整文件读进内存；供 memory_read 与 keep-set 使用。
```

### src/core/inject.ts（新，读路径）

```ts
export function renderMemoryContext(root: string, budgetTokens?: number): string
  // 读 memory_summary.md（lenient 读：>1MiB 取 head+tail）→ 先按 token 预算 truncateMiddle 中间截断（保头尾）
  // → 只对实际注入的窗口文本做 sanitize 过滤与 redact（默认 2500 token）：窗口内命中 → 整块占位提示并 audit
  // warn.promptware；被截掉的中间段不会到达模型，其中的 promptware 不阻塞注入；若无 summary：返回空串（不注入占位符）。
  // recovery pending → 返回空串并审计（绝不注入半应用 generation 的混合内容）；该降级空注入不写注入指纹，
  // 恢复清除 marker 后下一步会重新注入（R2-P1）。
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
memory_search { query, topK? }        → searchMemory；topK 默认 10、clamp [1,50]；按 live 插件设置 searchBackend 选后端（默认 lexical；fts5 失败自动回退并审计 search.backend_fallback）；touch 关联 stage1；注入扫描过滤；扫描预算耗尽时结果带 truncated；store 打不开时返回 `hits: [], degraded: true, reason`（脱敏类别）
memory_list { path?, maxResults?, cursor? }   → listMemory（codex memories/list 语义：隐藏条目/符号链接跳过、整数 cursor 分页、目录/文件条目；recovery pending 时 degraded:true 空结果；store 打不开时空页 + degraded:true）
memory_read { path, lineOffset?, maxLines?, maxTokens? } → readMemory（codex memories/read 语义：1-based 行偏移、行数/token 截断、截断时返回 `nextLineOffset` 续读（等于 lineOffset 表示单行超 maxTokens，需提高上限）、读取时重新脱敏；blocked/degraded 占位不计 usage；store 打不开或 memory 文件查询期结构性不可读（如 MEMORY.md 被换成目录）时返回 blocked+degraded 的占位 + 脱敏 reason，不抛）
memory_remember { content, kind? }    → ad-hoc note（返回 filename；kind 默认 remember，forget/update 由 LLM 整合 agent 应用）；description 与 codex ad_hoc_note 一致：仅在用户明确要求 remember/forget/update 时使用（软门槛，handler 只校验 kind 枚举）；写入前过 A10 审批表
memory_status {}                      → pipeline 状态（integrationStatus：stage1/notes{total,pending,deferred}/notesQuota{files,bytes,maxFiles,maxBytes,overQuota}/extraction/consolidation{...,blocked,deferredNotes,repairHint?}/capacity/recovery{pending,degraded,generation,conflicts}/auditCount/store{readable,writable,readOnly,degraded,reason?}/securityLedger{count,last,chainOk,checkpointOk,bytes,files,error?}；store 打不开时仍是同一 shape，SQLite 半侧归零、store.degraded/reason 标出）
memory_context {}                     → renderMemoryContext + read path 指引（模型自行检索入口；recovery pending 时 `{summary:"",instructions:"",degraded:true,reason:"recovery is pending"}`；store 打不开或 memory_summary.md 查询期结构性不可读时空形状 + degraded:true + reason）
memory_cite { entries[], rolloutIds? } → registerMemoryUsage（文件定位符 + 裸 rollout key）；工具输出 `{ counted: <条数> }`，审计 integration.cite；recovery pending 或 store 打不开时输出 `{ counted: 0, degraded: true }` 且不计 usage（api.integrationCite 对应 `{ counted: [] }`；工具输出不带 reason——recovery 分支保持精确形状，store 打不开分支的 api reason 不回传；handler 先跑的 `resolveCitationUsage`/`collectUsageRefs` 也在同一 structural-fault 过滤内：store 打开后 memory 文件查询期结构错误（`EISDIR`/`ENOTDIR`/`EACCES`/`EPERM`/`ELOOP`/`ENAMETOOLONG`/`EIO`/`EMFILE`/`ENFILE`、core 的 "memory path is not a file"）→ `{ counted: 0, degraded: true }`；参数/调用者错误、暂停门与 abort 仍抛，不降级）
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
  searchBackend?: () => "lexical" | "fts5";   // B5 预览面：buildDynamicContext 的 live 取后端（缺省 lexical；只认 "fts5"，accessor 抛错→lexical）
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
  memoryUsageFromPath(filePath): Promise<void>              // 只读工具读取记忆文件（绝对路径）→ registerMemoryUsage；
                                                             // 原生 read / shell cat / grep 读 MEMORY.md 时按 core/read.ts 同一 block→citation 解析器
                                                             // 计入所引 rollout summary（单次交互合并成一次 registerMemoryUsage，同一 rollout 只计一次；
                                                             // memory_summary.md 仍不计）
  // citation 遥测（无文本解析）：memory_cite 工具 → api.integrationCite(root, refs)
  //   = registerMemoryUsage + integration.cite 审计；同一 rollout 的“文件条目 + 裸 key”两种写法在同一次调用内只计一次 usage。
  sessionIdle(id): Promise<void>                            // durable checkpoint
  sessionCompacted(id, summary?): Promise<void>             // 压缩摘要入 snapshot.summary + 证据
  sessionEnded(id): Promise<{staged; queued}>               // durable 模式原子入队 + 结束 sessions
  processPendingExtractions(limit?): Promise<QueueDrainResult[]> // worker drain；completed/retry/dead 结果
  maybeConsolidate(): Promise<void>                         // 自动 Phase 2（codex 式后台任务对应物；需求驱动：turn/end + store 首个活会话 bootstrap；
                                                             // 休眠清扫与 detached 定时器都不调用它——空闲进程零模型调用）：
                                                             // 入口先做恢复门（R2-1）：isRecoveryPending/hasPendingRecovery 时先 recoverWorkspaceState(reason="pre-prune")，
                                                             //   只有 clean/recovered 且无 pending 才继续下面的破坏性 prune；仍 pending/skipped/error 则本轮跳过
                                                             //   （audit prune.failed detail 含 "entry retention skipped: crash recovery is pending"，meta retention_skipped_recovery 去抖），
                                                             //   其余流程继续（runConsolidation 内部仍会先 recovery，失败按 blocked(recovery) park）。
                                                             // 入口保留清理（两阶段：stagePruneRetention 批次 200 + 入口 outbox 登记，best-effort、
                                                             // 不受冷却/退避影响；含 maxUnusedDays 年龄分支；keep-set 语义：仅回收行删除其
                                                             // rollout_summaries 工件文件，仍在库的行/被手册 citation 保护的行与文件保留——下次整合的
                                                             // workspace diff 因此呈现删除并移除依赖块，孤儿 summary 顺带清扫；保留清理走与 commit 相同的
                                                             // prune_outbox → state/pruned 归档 → prune_ledger，不再绕过审计直接 unlink）；
                                                             // 有 pending notes 或未 selected 的 pending stage1 则整合
                                                             // （可用 channel ? LlmLoopConsolidateProvider : RuleConsolidateProvider；
                                                             // 结构性无 agent 的 channel 审计 consolidate.fallback 后降级 Rule）；
                                                             // 失败零提交：写 consolidation_auto_failed/_attempts/_retry_at/_kind（绝对 retry_at = now + 1h；
                                                             // kind=internal 的内部不变量失败改为 +6h；下一次用户活动触发才允许重试；无 detached 定时器）；
                                                             // 宿主/调用方 abort（WorkerAbortedError）审计 consolidate.auto_aborted：不计失败、不排退避；
                                                             // 无路由（consolidate.auto_unavailable）与竞争/租约（ConsolidationContentionError → consolidate.auto_contended）
                                                             // 均为等待态：不写 failed/attempts/retry_at；
                                                             // 确定性容量拒绝（CapacityError / WorkspaceOversizedError / RecoveryPendingError）park 为
                                                             // blocked(capacity|recovery)：写 kind + retry_at=now+6h，不消耗 attempts 刹车；
                                                             // pending 积压不绕过 6h 成功冷却；note 触发的偏离是有界的——"晚于上次成功（按解析时间比较，
                                                             // 无法解析的时间戳按新处理）"的 actionable note 立即绕冷却；被上一轮成功遗留未消费的 note
                                                             // 走 consolidation_note_retry_at 门（+1h，最多每小时重试一次），消费后清除；入口的破坏性清理（含 entry retention prune）在 recovery 收敛后于同一把 workspace lease 内执行（lease 被外部 writer 占用时本轮跳过并审计一次），Phase 2 的提交同样持该 lease；
                                                             // 进程内为 store 级 single-flight（按 root 共享同一 promise，1h TTL 安全阀）；
                                                             // store 级通道（consolidateChannel）不随会话退役 abort
  buildStaticContext(workdir, budgetTokens?): Promise<string>  // 仅摘要区块（renderMemoryContext；read_path 指南是 system prompt section；空库返回空串）；非空注入审计 adapter.static_context
                                                               // 失败路径（读抛错，或读成功但注入审计写失败）先按 1h 冷却写一条有界 adapter.static_context_degraded
                                                               // （detail=`phase=read|audit, category=<脱敏类别>`，只取 errno/SQLite 主结果码/错误类名，绝不含路径或原始驱动消息；
                                                               // 冷却时间存 store meta `static_context_degraded_at`）再原样 rethrow 给插件既有 warn 去重；审计本身 best-effort——
                                                               // 只读/不可写 store 无法记录时静默吞掉，绝不掩盖原始错误
  buildDynamicContext(workdir, query, budgetTokens?): Promise<string>  // searchMemory 预算派生 4–8 命中拼接（MIN/MAX_DYNAMIC_HITS，sanitized）——引擎 API；插件不再每轮调用；后端按 AdapterOptions.searchBackend 的 live accessor 解析（缺省/抛错→lexical，仅 "fts5" 生效）
}
```

### src/plugin/index.ts + scope.ts（DSH Cordis 插件）

- Cordis 模块：`name = "memcurio"`、`inject: [tools, llm, sessions]`；导出的 `Config` schema 含 scope/injectContext/registerTools/injectBudgetTokens/provider/model/writeApproval/subagentExtraction/searchBackend/storeRetentionDays/storeTrashDays/storeGcScope/storeEmptyStoreHours/storeSweepIntervalMs/root/defaultWorkspaceEnabled/workspaceOverrides（hostBridge 不是配置项，桥恒开；writeApproval/subagentExtraction/searchBackend 既进 settingsView 也在面板 advanced 区可编辑，见 [settings.md](settings.md)）。`workspaceOverrides` 的 value 是 `{ enabled: boolean }`，key 是 canonical 绝对路径或 `no-cwd`；`defaultWorkspaceEnabled` 只作用于真实工作区，`no-cwd` 默认关闭。DSH 0.1.7 起该 schema 即 `memcurio` 设置命名空间（键为 profile 条目 id）；命名空间、volatile 字段、持久化目标与可选 `settings` 服务的完整契约见 [settings.md](settings.md)。`scope: workspace`（默认）按 canonical realpath 的 sha256 前 16 hex 派生 `<DSH home>/memcurio/dsh/<key>/` 存储根（旧 resolve 键的 store 仅在 origin 提供 live provenance 且证明同一 canonical 路径时复用；backfill 只对非软链拼写有效），无 cwd 会话固定落入 `no-cwd` store；`global` 关闭隔离；`MEMCURIO_ROOT` 为旧/覆盖 env（读取在 plugin apply()，scope.ts 只提供 dshHome 解析与 workspaceStoreRoot）；
- Workspace gate：`src/plugin/workspace-policy.ts`（canonical/original lookup、no-cwd 默认关闭、object override 归一化、raw-identity live gate）、`workspace-gate-meta.ts`（`<base>/state/workspace-gates.json` ever-disabled 标记；不可读时只抑制 replay、不把工作区判为关闭，且拒绝覆盖损坏文件；只有显式 `enabled:false` 才写 `disabled`，全局默认关闭窗口写 `defaultOff`）、`workspace-inventory.ts`（registry/session/store/override 合并，仅元数据；`enabled` 为含 fence 的有效值，另带 `followsDefault/fenced/truncated`）。统一的 `workspaceEnabled(keys)` = live policy ∧ ¬(everDisabled ∧ 无显式 override)，被 ensureSession/sweep/工具可见性/inventory 共用。`ensureSession` 先算 policy 再决定 lightweight runtime 或 adoption；disabled 不 restore、不建 adapter session、不 bootstrap、不注册 bridge。`startRuntime` 首次采纳时按 `everDisabled` 决定是否 full replay，重新开启从当前 seq 起；`disableRuntime` abort gate signal、`adapter.pause()`、清 pendingCompactions、清 bootstrap；`retireSession` 对 disabled/never-adopted 只 dispose 不 sessionEnded。`agent(ctx.inject(["agents"]))` 对 disabled 工作区安装 `agent.ctx.tools.restrict({deny: MEMORY_TOOL_NAMES})`，每个 handler 还有 `requireMemoryEnabled` 兜底；`ctx.on("loader/volatile-update")` 与 settings onChange 都触发 reconcile。`sweepDormantStores` 按 store origin 过滤，`runStoreGc` 把显式 off store 加入 protected roots（orphan/empty 两档），无 origin 的旧 store 由 planStoreGc 按 `no-origin` skip（不回收）；`/memcurio/workspaces` 只返回元数据；disabled runtime/retired disabled session 的 `/memcurio/snapshot` 返回 404 `memory-disabled`，unknown session 返回 `unknown-session`。
- 检索后端接线（B5）：`memory_search` 每次按 `searchBackendMode(live())` 传 backend；会话 Adapter 构造时传 `searchBackend: () => searchBackendMode(live())`（volatile 设置，每次 build 重读、不缓存），因此保留的 `buildDynamicContext` 预览面与工作台 services 的 `backend` 参数都跟随 live 设置（未传 = core 默认 lexical）；accessor 抛错时引擎回退 lexical，不让检索失败。原生工具 handler 另见「原生工具契约」：`memory_cite` 的 store 结构故障过滤（先跑的 citation 解析一并包住）与 `memory_search` 的 backend 透传都在 handler 层完成。
- 事件接线：session/created、session/event、session/flush、session/disposed → durable 会话生命周期（sessionCreated / messageSeen / toolExecuted / sessionIdle / sessionEnded）；disabled runtime 的 event/tools/compaction 分支先 gate；`tools/result` 计入使用遥测；成功的 compaction 与 `compaction/prune` 按 `shadowedSeqs` 剪除证据 part（messageRemoved / messageRemovedByMessage），且只有实际命中证据的 seq 才进入 prune tag（工具结果/注释类 prune 不上报为记忆证据 prune）；`turn/end` 触发 worker drain（citation 遥测只来自 memory_cite 工具，不存在文本收割）；
- 系统提示接入：读路径指南注册为系统提示 section `memcurio-read-path`（导出常量 `MEMCURIO_READ_PATH_SECTION`，浏览器侧 `client/ui/guide-row.ts` 的 `GUIDE_SECTION_NAME` 必须同串，由测试钉住）。section 文本按精确条件给出：本进程注册了原生工具、且该会话 store 有可注入的 `memory_summary.md`（注入扫描通过）；否则为空串（0.2.3 起空文本等价于撤回）。
- 组装上下文解析：`sessionIdOfAssembly` 依次读 `context.session`（0.2.3 起宿主单列字段）、`context.agent`、`context.scope`，取第一个可用的会话 id；旧宿主形态保持可用。
- 增量系统消息：0.2.3 起 `system/message` 可只携带章节更新（`source.sections` + `contentIndex`，含 `reset`/`complete`/`retired`），浏览器侧的指南行按 `source.sections` 累计自己的章节：本消息带该 section 则替换、仅涉及其它来源则继承上一状态（并标 unchanged，不重复成行）、retired 或 reset 缺失则撤回；无 `source.sections` 的旧式整段消息仍按整段文本扫描。
- 注入（对齐 codex）：只做上下文窗口快照——`agent/pre-step` 仅在窗口未注入时发一份摘要区块（2500 token 预算，超预算中间截断保头尾；区块用 per-injection nonce 定界并带 data-only 警告，正文无法提前闭合），会话首轮、空库 INIT 摘要落地后的第一步与 `compaction/end` 之后各一次（`staticInjected` 闩只由非空注入置位，空库不闩，避免指南先于摘要出现）；不做每轮检索注入。证据只认 `source.kind === "user"` 与 assistant，`subagent-settled` / `agent-message` / `goal` / `memcurio` 等机器消息不进用户证据（防回注 feed-back）；本插件注入消息的 source kind 为合并声明的 `memcurio`，旧日志的 `plugin` kind 仍被识别；
- 模型通道：`ctx.llm` 路由封装为 LlmChannel（name="dsh"；优先 config.provider/model 固定，否则跟随会话自身路由——按日志顺序取最后一个路由事件：`model/selection`（下一次请求将使用的选择）或最近一次已应用的 `request/header`；`AgentOptions` 只在此前两者都缺失时作种子，避免部署默认 `deepseek-official` 覆盖会话实际使用的模型）；封装无自有墙钟（宿主 idle watchdog 负责卡死检测），带 2 次传输层重试（仅瞬态 5xx/timeout，abort 不重试），失败经 `failure.code`/`signal.reason` 归一为 WorkerAborted/Timeout/ProviderError；抽取通道透传会话 abort，Phase 2 另用 store 级 `consolidateChannel`（插件生命周期 abort）；无路由/未配置 → LlmExtractProvider unconfigured → durable job 进 blocked（不计 attempts，配置恢复后重新激活）；无可用通道（或结构性无 agent）时整合用 Rule（见 engine.maybeConsolidate）；
- 写审批（A10）：`memory_remember` 的 remember 是加法写、forget/update 是破坏性写；策略表 `writeApprovalVerdict`（纯函数，`tests/plugin-approval.test.ts` 钉住）：
  mode `off` → 加法写自审放行、破坏性写 fail closed；无审批通道/会话策略 `never`/子会话 → 加法写放行、破坏性写 fail closed；
  `once-per-window`（默认）下窗口拒绝对所有写生效，窗口授权只对「同一 kind 的重复请求」复用；宿主审批经可选 approval 服务
  （`ctx.inject(["approval"])`，缺失即无交互通道），每次结果写 `write.approval` 审计（证据，从不作为决策输入）；detail 带 `<decision>; session=<id>; tool=<toolName>; call=<host callId>`（R3-S5 可归因），审计写失败时 `ctx.logger.warn` 并在 store meta 自增 `write_approval_audit_failures`（证据失败路径显式化）。
- 子会话（A11）：`subagentExtraction: keep|skip`（默认 `keep`）。`skip` 时该子会话不采集消息/工具证据、不产生 checkpoint/session_end job、退役不 drain；
  静态注入预算为会话预算的 1/4（summary-lite）；isSubagent 只认宿主 header 的 `origin === "subagent"` 或 `delegationDepth > 0`（parentSession 存在不算，防普通 fork 误判）。
- 恢复/运维面（A1/A8）：adoption 与 dormant sweep 调 `recoverWorkspaceState`（lease 内 drain 半应用 generation；busy → skipped 不阻塞采纳）；读面 recovery pending 时
  统一降级（inject 空、search 空、list/read degraded 占位、cite 不计）；conflict 收敛与 restore 只给 operator（`scripts/memcurio-restore.ts` + `api.*`），不进 registerTools；脚本须在源码检出内运行，本地信任边界与注入门见 restore 段与 operations「Restore」。
- Adapter gate：`MemcurioAdapter.pause()/resume()/isPaused()` 只停自主工作（retry timer、drain、maybeConsolidate、idle/end/sessionEnded、settle）而不 dispose；构造参数 `pauseWhen` 供休眠 sweep 逐提交点复核策略，`consolidatePaused` 供 workspace-scoped Phase 2 在提交前中止（global scope 省略）；`processExtractionQueue` 接受 `isPaused`，在 provider 返回后、stage/complete 前再检查并 release claim（返回 `paused`），`stageSession` 同样检查。
- 生命周期：插件加载时先 drain pending durable jobs（崩溃恢复）；store 会话从磁盘回放事件日志（含 tool 遥测重建）；turn/end 与 store 首个活会话 bootstrap 触发 worker drain + maybeConsolidate（需求驱动，空闲零调用）；会话退休只在 30s 预算内 drain 抽取（超时 abort 在飞抽取调用后 dispose，queue 稍后重试），被 abort 的抽取 job 走 `extractionRelease`（不计 attempts），Phase 2 由 store 级通道继续，退役 store 仍进入休眠清扫范围（只 drain Phase-1，不再驱动 Phase 2）；
- 事件/worker 双 lane 队列：事件 lane 只做记账/入队（不执行模型），worker lane 单轮上限 8 job，配合 `extractionClaim` 的跨进程 running 上限 8（见「DB schema」）。

## 测试契约

运行方式（仓库根目录）：
- `bun run test` = `bun test --parallel`：每个文件独立全局对象，并按 CPU 起多 worker。默认入口。
- `bun run test:serial` = `bun test --isolate`：单进程串行隔离，排障/对比覆盖率时用。
- `bun run test:coverage`：串行运行全套并强制覆盖率下限（函数 90% / 行 93%，见 `scripts/check-coverage.ts`）。并行 worker 的覆盖率聚合会低报，因此门禁固定串行。CI 与发布门跑的都是这条命令（比并行慢数倍，预留时长按它算）。
- `bun run test:shared` = `bun test`：所有文件共享一个进程与全局，比默认入口慢数倍且不隔离；只用于复现「单文件在原环境下的行为」，不要当作快速反馈入口。
- `bun run smoke:node` = `node scripts/smoke-node-sqlite.mjs`：在 node 上真实打开/建表/写入/读取（node >= 22.13），需要 node 在 PATH 上；另跑 store-gc plan（orphan store 的 `workdir-missing` 候选、只读预览）与 workbench `buildSnapshot`（manual 条目、静态注入预览、receipts 数组）子集；模块加载失败即 exit 1 并打印原因，不静默跳过。
- 全局状态约定：替换 `globalThis`（DOM/fetch）或 `process.env` 的测试必须恢复；浏览器侧统一用 `tests/support/dom.ts` 的 `installDom()` + `afterAll(restore)`，时区用 `tests/support/clock.ts` 的 `withTimeZone()`（bun 会缓存已解析的时区，把 `TZ` 设回 undefined 不会复原）。需要固定 store root 的 core 测试用 `MEMCURIO_ROOT` 指向临时目录并在 afterEach 恢复。

分层与文件：
- core（单元/集成）：workspace / adhoc / extract / extract-pause / consolidate / consolidate-llm / search / search-fts / query / read / inject / generation / purge / db / migration-v12 / config / paths / sanitize / budget / transaction / events / ids / store-gc / store-meta / utf8 / capacity / restore / recovery / recovery-crash / security-ledger / summary-contract。db 覆盖 v8/v9→v12 迁移、claim fencing、blocked 配置态、terminal retention、lease（含 `consolidationLeaseOwner` 无行/过期行 → undefined 的跨驱动契约）、prune outbox/ledger 的幂等与裁剪（prune 两表由 BASE 每次打开创建，无独立迁移测试，属实现事实）；migration-v12 覆盖 pre-v12 快照（内容/保留 3 份/失败中止与清理）、迁移锁（跨进程互斥/陈旧回收）、v12 自愈（缺对象重建 + 派生 meta 清理，自愈与迁移共用锁：锁内重算、两进程并发只修一次、等待者不重建/不清 meta/不审计、健康 v12 打开不取锁且持锁写者下打开 <2s 证明不取写事务）与 note 列 ALTER；自愈锁窗口由 `@internal` 的 `migrationTestSeam`（仅测试设置、不在 `api.ts` 面）注入「预筛之后的外部 DROP」，钉住「未持锁发现缺对象 → 哨兵在 BEGIN 前抛出 → 整轮持锁重跑 → detail 的 lock= 成立」；adhoc 覆盖 note provenance/revoke 与 revoked-note compact（只回收过期墓碑、applied/pending 不动、文件非普通文件保留行、配额释放、并发恰一次）；search-fts 覆盖 CJK bigram/ASCII 前缀、格式版本不匹配重建、空表+同 revision 强制重建、候选上限（单查 `LIMIT MAX+1`、不调用全量计数）/重排超 `maxScanMs` 回退 lexical、读路径不创建派生索引、blocked 行只存 grams；security-ledger 覆盖链哈希/seq/prevHash 验证、残尾三态（完整合法缺换行 → 补换行恢复；半行 → 截断；完整非法 → 零字节拒绝）与 `tornTails`（含失败路径）、锁与 fail-soft、动作表与 summary 缓存、显式 head 修复（head-missing/裁尾/尾改写/篡改 count/坏链拒绝/空账本零 head/head-behind/幂等/围栏拒写）、残尾+count-mismatch head 组合、>64KiB 半行残尾的反向分块截断、多文件各带残尾的一次修复（每文件一条 security.repaired 证据）；sqlite 覆盖驱动 bootstrap（pragma 顺序、busy 分类与有界重试、schema 初始化重试、权限 checkpoint 恢复、初始化失败关闭句柄）；consolidate 覆盖 Rule 全路径与容量 defer，consolidate-llm 覆盖 LlmLoop（nudge、工具循环、run budget）；generation 覆盖 manifest 认证/recovery/冲突泊位/收敛方向；recovery 与 recovery-crash 覆盖崩溃点、degraded 读面与恢复入口；restore 覆盖 CAS、history 环形、provenance/pending 阻塞、符号链接围栏；capacity 覆盖软/硬闸、ad hoc defer 与 visible degraded 状态；store-gc 覆盖规划、隔离区、双重围栏与恢复；utf8.test.ts 覆盖 `clipUtf8`/`utf8ByteLength` 对编码器的保真（含孤立代理）。
- 集成：plugin.test.ts（manifest/peer/配置 schema、会话采纳、生命周期）、plugin-scope.test.ts（根布局/脏 token/选择与轮转）、plugin-telemetry.test.ts（证据/usage/路由、memory_cite 查询期结构故障降级与参数/调用者/abort 边界、live searchBackend → buildDynamicContext 接线、pre-step 注入降级：两次重试只 1 条 warn（R2-P5）与 1 条 store 审计）、plugin-channel.test.ts（worker 通道：重试/abort/硬上限/replay）、plugin-injection.test.ts（guide、摘要注入、context window、memory_cite、recovery 降级）、plugin-tools.test.ts（7 个原生工具成功路径 + 无 session 守卫 + memory_status 的 capacity/deferred/blocked 形状）、plugin-approval.test.ts（A10 审批策略表）、plugin-agent-gate / plugin-tool-gate / plugin-workspace-gate（工作区 gate 三层）、engine.test.ts（自动整合失败/退避/单飞/路由/blocked(capacity|recovery)、buildDynamicContext 的 live backend 与缺省/抛错回退 lexical、buildStaticContext 降级审计：读失败 1h 内只 1 条有界审计 + rethrow、不可写店不掩盖错误并在修复后恢复注入）、engine-pause.test.ts、bridge.test.ts 与 plugin-bridge.test.ts（HostBridge 单元 + 真实 ctx 接线）、settings.test.ts / settings-advanced.test.ts / settings-host-contract.test.ts / loader-config.test.ts（实时设置、新键、Host 写入语义与真实 Loader）、ui-transport.test.ts（真实 HTTP/SSE）、store-lifecycle.test.ts、workspace-inventory.test.ts、workspace-gate-meta.test.ts、extract-pause.test.ts；operator CLI 有 tests/operator-cli.test.ts（restore/conflicts list|resolve、security verify|list 与 `--repair-head --confirm`、notes compact 的 `--revoked-before`/`--confirm` 参数与 ledger 镜像；参数/退出码/不写入语义）。
- 跨进程：sqlite-open-busy.test.ts（双进程同 store 的打开/写入回归，ready/go 握手保证并发）；transaction.test.ts（文件锁/原子写的跨进程语义）。
- services：services.test.ts（含 services/memory.search 与 inject.simulate 的 backend 透传：默认 lexical、显式 fts5 真正建索引、fallback 审计）、snapshot.test.ts、projector.test.ts、write-path.test.ts（host/client 过滤器一致性 + 精确写动作集合）。
- client：client-settings.test.ts（controller）、client-settings-form.test.ts（staged form；含 searchBackend lexical/fts5 往返）、client-settings-panel.test.ts（真实 react-dom 面板 + 已构建 bundle）、client-settings-renderer.test.ts（真实 renderer slot）、client-nav-mark.test.ts、client-toast.test.ts、client-ui-core.test.ts（model/wire/transport）、client-ui-components.test.ts（组件渲染）、client-ui-boot.test.ts（chamber 逐 entry boot payload：index 解析/按 entry 缓存/403 失效；settings inventory 的 `unavailable` 与可重试 `error`）、client-workspaces.test.ts、client-workspace-panel.test.ts、guide-row.test.ts。
- 门禁/仓库（tests/gates）：bundle-drift.test.ts（已构建 bundle 漂移）、compat-matrix.test.ts（ci.yml 矩阵）、lock-closure.test.ts（bun.lock 闭包：dsh 单版本与 Cordis 生态）、release-integrity.test.ts（pack allowlist 与 release 拒绝规则）；eval-harness.test.ts（确定性 eval harness 的指标/门禁，见 evals/quality/v1/README.md；另钉默认与显式 `--backend lexical` 报告归一后逐键相等——忽略 command/timings/latency）、eval-collect.test.ts（v2 collector：隐私扫描覆盖 sessions/gold/manifest/README/baselines 与 workspace.json 的整个对象（每条 doc 的 content 置空，未知字段 fail-closed），README/baseline 注入失败必须 exit 1 且点名对应 target；Windows 家目录路径大小写不敏感/正斜杠/无盘符，9/9 组合（小写反斜杠、大写正斜杠、无盘符 `\Users\`、JSON 双转义）分布在 sessions/selection.json、workspace content 与 workspace metadata 三面；consent/provenance、离线 rebuild 逐字节一致、v2 fixture 的 manifest 不变量与 baseline、pinned/stale 块标志与 gold line 重钉、重复行豁免只认两条规范 flag 行、per-query 声明的 lineStatusNote 往返（gold.note 为兼容别名））；eval-retrieval 的 fixture 校验还钉 gold line 状态策略（line-exclusive 下同一 line 不能既 current 又 stale，per-query 需 manifest 显式提供 `gold.lineStatusNote`（`gold.note` 为兼容别名）），以及 `--backend fts5` 的 v2/legacy suite 证据与 fallback 负控。
- Node 运行时：bun 测试永远走 bun:sqlite；`bun run smoke:node` 在 CI 的 node 22 与 node 24 上都执行真实的打开/建表/写入/读取，并跑两个 node 进程对同一 store 的打开/写入竞态（ready/go 握手），覆盖 node:sqlite 驱动的跨进程 bootstrap/retry；同一脚本还跑 store-gc plan 与 `buildSnapshot` 子集，模块不可加载即失败（无静默 skip）。
- support（测试专用，不被发布代码引用）：host.ts（生产同构 host + executeOne）、settings-fake.ts（Host 写入语义，由 settings-host-contract.test.ts 钉住）、settings-port.ts（统一 fake port）、consolidate-fixtures.ts（scripted native channel + 回合渲染）、temp.ts（临时根注册表）、dom.ts（jsdom + 全局恢复）、async.ts（waitFor/sleep）、clock.ts（daysAgo/withTimeZone）、adhoc-writer-process.ts（跨进程 ad-hoc writer 子进程，ready/go 握手）。

新增测试：先选层并复用 support；禁止用固定 sleep 等待异步副作用（用 `waitFor` 轮询）；新增/重命名文件时同步更新本节。
