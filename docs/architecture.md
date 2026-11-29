# Memcurio 架构

> 实现契约见 [contract.md](./contract.md)（模块职责、导出签名、数据格式、行为规则以该文档为准）。

## 分层架构

```
Harness 层          DeepSeek Harness（唯一宿主；Cordis 生命周期）
                        │  DSH 事件（session lifecycle / pre-step / tools / compaction / turn）+ ctx.llm 通道
                        ▼
插件层（薄壳）        src/plugin/（Cordis 插件）
                        │  只做两件事：事件翻译 → 统一会话模型；通道注入 → 组装上下文
                        ▼
核心引擎              Phase 1 抽取（模型判断"什么值得记"）
                        Phase 2 整合（模型直接改写 MEMORY.md）
                        读路径（memory_summary 注入 + 自检索指引）
                        选择窗口遗忘（窗口外 stage1 剪除 + diff 外科删除）
                        ad-hoc notes（用户显式 remember/forget/update）
                        安全层（脱敏 / 注入扫描 / 原子写 / 权限）
                        审计/原子写基础设施（audit + 单文件原子写 + workspace lease/revision + generation manifest recovery）
```

- **写记忆的决策交给模型**：Phase 1 抽取（session 结束 → 模型产出 rollout_summary/raw_memory），Phase 2 整合（模型基于 diff 直接改写 MEMORY.md 文档）；
- **遗忘 = 选择窗口 + diff 驱动的外科删除**：不再有 active/stale/archived 状态机；窗口外 stage1 标记 deleted，其 rollout_summary 与 MEMORY.md 引用块被剪除；
- **引擎只做安全与基础设施**：原子写、密钥脱敏、注入扫描、审计、沙箱（模型写文件走引擎校验）；
- **用户显式操作走 ad-hoc note**：仅在用户明确要求 remember/forget/update 时调用 memory_remember（与 codex ad_hoc_note 一致）；kind 默认 remember，forget/update 由 LLM 整合 agent 语义执行，下次整合时生效。v12 起 note 另带 session/origin 来源与 revoke 墓碑：撤销只对从未应用的 note 生效，行与文件保留、永不合并；过期墓碑可由 `notes compact`（core `compactRevokedNotes`）按墓碑年龄回收行+文件以释放 notes 配额，applied/pending 永不参与，文件不是安全常规文件时保留行。

## 存储布局

默认 `scope: workspace`：每个绝对工作区一个 store，落在 `<DSH home>/memcurio/dsh/<sha256-16 密钥>/`；无 cwd 会话固定共享 `dsh/no-cwd/`。`scope: global` 时 store 即 `<DSH home>/memcurio/` 本身（下图扁平方块）。每个 store 内：

```
<DSH home>/memcurio/dsh/<workspace-key>/     （scope: global 则为 <DSH home>/memcurio/）
├── memory/                          # 记忆工作区（Markdown 真源）
│   ├── MEMORY.md                    # 手册：# Task Group 块（可 grep、模型自组织）
│   ├── memory_summary.md            # v1 头；非空时每窗口注入一次；四段 + 预算 ≤ maxInjectTokens-42 token 的写后契约；User Profile / User preferences / General Tips / What's in Memory
│   ├── raw_memories.md              # Phase 1 输出的机械合并（Phase 2 输入，稳定升序）
│   ├── rollout_summaries/rollout-<artifact-id>.md  # 稳定 ID；slug 仅作展示字段
│   ├── skills/                      # 可选：模型创建的可复用流程包
│   ├── extensions/ad_hoc/notes/<ts>-<slug>.md  # memory_remember 的 note（仅用户显式 remember/forget/update；revoke=DB 墓碑 revoked_at，文件保留；forget/update 由 LLM agent 应用）
│   └── .baseline/                   # 上次成功整合后的快照（用于 diff）
├── index.sqlite                     # stage1_outputs / ad_hoc_notes（provenance+revoke）/ sessions / audit / extraction_jobs / consolidation_leases / prune_outbox / prune_ledger / meta / memory_blocks / memory_block_sources / memory_fts（schema v12；位于 store 根）
├── config.json
└── state/                           # 锁 + 生命周期元数据 + 恢复/回退/修剪工作区：
                                     #   origin.json / activity / swept / activity-failed / live/ / gc-missing-since
                                     #   consolidation/<id>/（A1 generation manifest + before/after 快照）
                                     #   conflicts/<id>/（A1 冲突泊位：conflict.json + generation/；阻塞提交与读面，需 operator 收敛）
                                     #   recovery_pending.json（读面降级标记；恢复安全后清除）
                                     #   history/<origin>-<ts>-<rel>（A8 回退环形，每 rel 5 份；写者 restore/consolidate/purge；.baseline 不是备份）
                                     #   pruned/<stamp>/<rel>（A2 物理删除前的归档副本，至少保留一个保留期）
                                     #   snap/pre-v12-<stamp>.sqlite（v11→v12 前的整库快照，保留 3 份）＋ migration.lock（v11→v12 快照+DDL 与「已 v12 store 缺对象自愈」的临界区；健康 v12 打开既不加锁、也不会仅为加锁创建 state/，且不取写事务——note 列补齐先做只读 `PRAGMA table_info` 预检，列全在时不会 `BEGIN IMMEDIATE`；锁外缺对象预筛只是快路——第二次探测发现缺对象即整轮改持锁重跑，不存在无锁修复窗口）
                                     #   security/ledger-<yyyy-mm>.jsonl（G4 安全动作哈希链，只增不改；+ .append.lock）＋ security-head.json（head 检查点：最新 seq/hash/count + updatedAt；0600、原子写）
```

现状约束：cwd 由 MEMORY.md 块的 `applies_to: cwd=...` 承载，不使用命名空间（ns）、`§` 条目格式、INDEX.md、SESSION.md、COMPACT.md、USER.md。模型访问仅来自宿主注入的 `ctx.llm` 通道；`MEMCURIO_LLM_PROVIDER=none` 保留为 Phase-2 熔断门禁（`src/engine.ts`）。memcurio 只作为 DeepSeek Harness 的 Cordis 插件分发（仓库根单包 `@memcurio/dsh-plugin`），没有独立 CLI/MCP/HTTP LLM 通道。

### Workspace gate 元数据

policy key 是 canonical 绝对路径（`no-cwd` 为保留值）；store 目录同样以 canonical realpath 派生（`sha256(realpath(resolve(workdir)))[:16]`）。旧版按 `sha256(resolve(workdir))` 生成的 store 只在其 `state/origin.json` 提供可信 provenance（`source:"live"` 的首个见证；非软链拼写下 realpath 与 workdir 相同）且属于同一 canonical 工作区时才复用；`source:"backfill"` 的启动回填只记录历史拼写，不作为软链证明。否则使用 canonical 键的新 store——软链重指向、dangling 目标重建与 origin 回填都不会把旧工作区的记忆交给新目标。除 store 外的唯一 gate 状态在：

```
<DSH home>/memcurio/state/workspace-gates.json
{
  "version": 1,
  "disabled":  { "<canonical path>": "<ISO timestamp>" },
  "defaultOff": { "<canonical path>": "<ISO timestamp>" }
}
```

它分别记“该工作区曾被显式关闭”（`disabled`，需显式开启才能重开）和“曾经处于全局默认关闭窗口”（`defaultOff`，可直接随默认开启重开，但同样阻止历史回灌）；文件不可读时只抑制 replay（不把工作区判为关闭），且写入拒绝用空文档覆盖损坏文件；它不存任何记忆内容。显式关闭的 store 另由 GC 的 protected roots 保护，没有 origin 的旧 store 在补 origin 前也按 fail-closed 保护。

## 模块地图

```
src/
├── api.ts           稳定的宿主集成边界（integration* 读写入口 + 类型导出；坏 store/坏文件的读面降级占位 + 脱敏 reason，写面 fail-closed；宿主包只从 api/engine 入口消费）
├── engine.ts        宿主集成引擎（MemcurioAdapter：会话记账 / durable checkpoint / worker / 注入 / 压缩上下文 / 自动整合）
├── core/
│   ├── adhoc.ts        ad-hoc notes（add/list/pending/markApplied + 脱敏 + v12 provenance/revoke 墓碑 + compactRevokedNotes 过期墓碑配额回收）
│   ├── consolidate.ts  Phase 2 整合（planConsolidation / syncArtifacts / Rule + LlmLoop（name=llm-loop）provider / runConsolidation）
│   │                    + A2 两阶段 prune（scan → outbox → drain：archive/ledger）+ A3 citation keep-set + workspace 写租约
│   ├── artifacts.ts    rollout key → stable artifact id/filename
│   ├── channel.ts      LlmChannel 契约（宿主 ctx.llm 注入的模型通道；引擎不直连任何 provider；
│   │                   assistant 轮的 native/opaque 回放字段承载宿主 replayState，core 只原样搬运）
│   ├── db.ts           stage1_outputs / ad_hoc_notes / sessions / audit / extraction_jobs / consolidation_leases / prune_outbox / prune_ledger / meta / memory_blocks / memory_block_sources / memory_fts（schema v12 + 迁移/快照/锁 + v12 缺对象自愈；未持锁的第二次探测发现缺对象 → 整轮持锁重跑）
│   ├── events.ts       事件模型（host/event 校验，不变）
│   ├── extract.ts      Phase 1 抽取（EvidenceSnapshot/队列 → Stage1Output；save_extraction/skip_extraction 原生工具回合 + 校验/脱敏）
│   ├── ids.ts          UUIDv4 id（newEntryId / derivedEntryId）
│   ├── inject.ts       读路径注入（renderMemoryContext 摘要区块 / renderReadPathInstructions 系统提示指南；renderHitBlock 动态块只服务模拟器）
│   │                   recovery pending 时整段不注入并审计（不注入半应用 generation）
│   ├── paths.ts        布局（0700）+ memory workspace 路径
│   ├── purge.ts        本地 rollout hard purge（只删引用目标的 skills/块）与显式 JSONL export scrub
│   ├── read.ts         读路径 list/read 表面（listMemory / readMemory；blocked/degraded 占位、>1MiB 流式行窗口、usage 映射）
│   ├── sanitize.ts     注入扫描 + 密钥脱敏（不变）
│   ├── search.ts       读路径检索（searchMemory：IDF + phrase 排序、整行去重 locators、32MiB 扫描预算、注入过滤 + usage 记账；
│   │                   B5 后端由 opts.backend/searchBackend 选择，lexical 为默认参考路径）
│   ├── search-backend.ts  检索后端接口（lexical 全量扫描 / fts5 派生索引；fts5 失败回退 lexical 并审计 search.backend_fallback）
│   ├── search-index.ts  memory_fts 派生索引（CJK bigram + ASCII 前缀、revision/format、单事务重建、32MiB/250k 行预算）
│   ├── store-meta.ts   生命周期元数据（origin / activity / swept / activity-failed / live 租约 / 两遍确认标记）
│   ├── store-gc.ts     回收（计划 / 锁内栅栏 / 隔离·回滚 / 墓碑 / restore / purge / 审计）
│   ├── sqlite.ts       驱动按运行时分流：bun → bun:sqlite，node（>=22.5）→ node:sqlite（双驱动）
│   ├── transaction.ts  原子写 + 文件锁（含 stale 回收；不变）
│   ├── generation.ts   A1 提交协议：generation manifest v2（id/seq/owner 认证）、before/after 快照、提交标记、
│   │                   崩溃恢复（前滚/回滚）、state/conflicts 冲突泊位与 rollback-to-before / accept-current 收敛
│   ├── restore.ts      A8 运维回退：state/history 环形 → MEMORY.md / memory_summary.md（CAS + provenance 阻断；不进模型工具）
│   ├── security-ledger.ts  G4 安全动作账本：state/security/ledger-<yyyy-mm>.jsonl 哈希链 + state/security-head.json 检查点（14 动作含 notes.compacted、残尾修复、head 不一致证据、fail-soft；非 HMAC）
│   ├── capacity.ts     A12/A13 容量模型：软/硬字节、组数、ad hoc 组、summary index 预算收紧、write/commit 闸
│   ├── lenient.ts      超限读面：>1MiB 文件 head+tail / 流式行窗口，读路径不再因手改大文件整体抛错
│   ├── workspace.ts    工作区读写/快照/diff/baseline（MEMORY_DOCS / snapshot / diffTexts / saveBaseline）
│   ├── budget.ts       token 估算 + 裁剪（不变）
│   └── config.ts       config.json（budget + pipeline 配置）
├── services/         UI host 读服务与事件投影（纯 node、无 DSH 依赖；barrel 别名 usageList/queueList/auditList/auditCount）
│   ├── context.ts       store 解析/列举（resolveStoreRoot / listStores，含 no-cwd 与 global 标记）
│   ├── memory.ts        memory.search/list/read/status 包装（预览 trackUsage:false；status 另投影 recovery/store/notesQuota，search 透传 degraded/truncated 与可选 retrieval backend）
│   ├── inject.ts        staticParts/staticContext + 注入模拟器（simulate，trackUsage:false；透传 degraded/truncated 与可选 retrieval backend）
│   ├── usage.ts / queue.ts / audit.ts   用量、队列（counts+jobs，错误脱敏）、审计（list/count，object=ns）
│   ├── intent.ts        意图草稿（remember/update/remove 中文模板，不落库）
│   ├── projector.ts     8 类 InputRecord → 9 类脱敏 delta（inject/usage/citation/evidence/prune/queue 单 job/memory-list/receipt/snapshot-ready）
│   ├── snapshot.ts      buildSnapshot 全量装配（store 列表/注入预览/条目+usage/队列/雷达/近 60 收据/设置）
│   └── write-path.ts    审计动作的写路径判定（bridge 与 snapshot 共用；客户端在 ui/model.ts 保有同语义副本，tests/write-path.test.ts 钉住一致性）
├── plugin/
│   ├── index.ts        DSH Cordis 插件（事件接线、记忆注入、7 个原生工具（含 memory_cite）、ctx.llm 通道封装（BlockAssembler 组装 + native 原样回放）、settings live 读取）
│   ├── bridge.ts       host 桥接层（store 注册表、事件打标 → 投影器、审计尾/任务行 diff、快照入口、sink 可挂接；恒开 + live configure）
│   ├── settings.ts     插件 entry 配置 schema（= `memcurio` 设置命名空间：volatile live 视图、路由成对校验、可选 settings 服务接线、defaultWorkspaceEnabled/workspaceOverrides）
│   ├── workspace-policy.ts   canonical path/no-cwd 策略、override 归一化、live gate（默认 + 逐工作区）
│   ├── workspace-gate-meta.ts  ever-disabled 持久标记（跨重启不 replay）
│   ├── workspace-inventory.ts  元数据 inventory（registry/session/store/override 合并）
│   └── scope.ts        workspace 作用域隔离（<DSH home>/memcurio/dsh/<workspace-key>/ 派生；DSH home = 配置 → $DSH_HOME → ~/.dsh）
client/                浏览器半侧：entry.ts + settings/*（Settings 面板）+ ui/*（注入/写入可见性、wire 词汇、传输客户端），`dsh.client` + `lib/client.js`（记忆工作台 M0 见 docs/todo.md）
docs/
├── README.md        文档索引（每类事实的唯一真源 + 阅读路径）
├── architecture.md  本文档：分层架构、存储布局、模块地图、数据流
├── contract.md      实现契约：模块职责、导出签名、schema、行为规则
├── ui.md            记忆 UI 契约：面、槽位、传输、写语义、非功能要求
├── operations.md    运维手册：安装、配置、DSH 集成、发布
├── todo.md          未完成待办与开放决策
└── README.en.md     英文用户入口
```

层例外（文档化）：`services/context.ts` 复用 `plugin/scope.ts` 的 `workspaceStoreRoot`——scope.ts 只依赖 node 内建（纯叶子、无 DSH 依赖、无环）；向 scope.ts 新增任何导入前须重新评估此例外。

分发：仓库根即单一包 `@memcurio/dsh-plugin`（`cordis.patch.yml` 为 bundle manifest）。`bun run build`（tsc → dist/ + esbuild → `lib/client.js` loader 产物）后 `bun pm pack` 得到 tarball，`dsh plugin --profile <profile> add <tarball>` 装入 DSH profile 即完成安装；无其他分发面（无 bin、无 CLI/MCP 包）。

## 数据流

### 写路径

```
session 事件（DSH：session lifecycle + turn/end + compaction 摘要）
  → 插件组装有界、脱敏 EvidenceSnapshot（消息/工具/文件/压缩摘要）
  → SQLite extraction_jobs（幂等键 + lease + retry/dead-letter；`blocked` 是配置等待态，路由/模型可用后自动复活，另有 5 分钟慢探兜底）
  → worker 执行 Phase 1 抽取：模型回合只调用 save_extraction（载荷字段格式在工具 schema）或 skip_extraction（no-op 门）→ 校验（redactSecrets + 注入扫描**按行修复**，修复后仍不安全或为空才拒绝）→ stage1_outputs（raw_memory / rollout_summary / slug）
  → stage1 DB（stageUpsert + audit）
  → Phase 2 整合（consolidate.ts；**需求驱动**：turn/end 与 store 首个活会话 bootstrap 触发 maybeConsolidate，
       休眠清扫与 detached 定时器都不再驱动 Phase 2，store 级 abort，不占用退役 30s 预算）：
       planConsolidation 选窗口内 stage1（A3 keep-set：lenient 读 MEMORY.md 的 citation，读不全则本轮不剪枝）→ 渲染 artifacts（raw_memories 升序合并 / rollout_summaries）
       → 先恢复：lease 内 recoverPendingGenerations 收敛上次半应用 generation；仍不安全则本次中止（读面保持降级）
       → syncArtifacts 经 generation 协议把 artifacts 落盘（只发布新增/更新，pruned 文件保留到 COMMIT 后；
         baseline 只随成功提交推进，失败保留 diff 供重试）
       → provider 输入**外置**：workspace diff 渲染成虚拟文件 phase2_workspace_diff.md（上限 = min(4 MiB, 单 run 读预算-64KB)，
         保证 diff 能在一次 run 的读预算内读完；超出加截断标记）放进 provider 可见 workspace，
         system prompt 只给路径/notes，diff 永不内联、read_file 分页读取
       → provider（有可用路由时 llm-loop，run 预算默认 30 分钟；无路由或通道无 agent() 时 Rule 并审计 consolidate.fallback；
         LLM 运行失败零提交并写 retry_at（1h 后才允许下一次用户活动重试）；连续 3 次且无更新输入时暂停自动触发（6h 后允许一次探针），宿主/退役 abort 不记失败、不烧抽取 attempt；
         INIT：落盘前 workspace 无 v1 摘要时由 runConsolidation 兜底补最小 v1 摘要）仅改写白名单文档（MEMORY.md / memory_summary.md / 批准的 skill）
       → keep-set 用 provider 写后的 MEMORY.md 重算 → 容量闸（增长越过硬上限抛 CapacityError → blocked(capacity)）
         → generation prepare/apply（after）+ revision/lease 复查
       → DB 事务：audit + note 标记 applied + noteSyncContent + stageMarkSelected/stageMarkDeleted + stagePruneRetention（keepKeys 保护）
         + pruneOutboxStage（plan 删除 + retention 文件 + 扩展资源）+ meta 提交 (id, seq) + saveBaseline
       → COMMIT 后 drainPruneOutbox：state/pruned 归档 → unlink → prune_ledger（幂等；失败留 outbox 下次自愈）
        → v12 块镜像 backfill（syncMemoryBlocks：内容 token 驱动；MEMORY.md Task Group → memory_blocks + memory_block_sources，
          解析 pinned:/stale: 头标志；手册读不全时不重建并审计 blocks.skipped_degraded，重建审计 blocks.backfill）
  → MEMORY.md 改写完成（模型组织 Task Group，引擎只做校验/原子写/脱敏/注入扫描）
```

### 读路径

```
SYSTEM PROMPT（与工具 schema 同区，order 2950）：read_path 指南的**契约版**（标题 `## memory`；决策边界 / verify 防漂移与披露 / 条件式 citation 遥测：只对真正 search/read 过的文件调用 memory_cite，仅靠注入摘要不计 / 写入门槛：仅用户显式要求，只写 note / 用户优先序）——检索机制（布局、quick pass 步骤与预算）已下沉到 memory_* 工具 description，system 段不再常驻；全文无文件系统路径；**仅当该会话 store 的 memory_summary.md 非空且通过注入扫描（可注入）、且本进程确实注册了记忆工具（registerTools 的 apply 期快照，改设置需重启）时才注册**（codex 同款：空摘要 → None → 什么都不发）
注入的 user message：只放记忆内容本体 —— memory_summary.md 非空时以摘要区块注入（先按预算中间截断保头尾，再只对注入窗口脱敏 + 注入扫描）；空库什么都不发（无占位符、无指南、无 system prompt 段）
模型自检索：按需调用 memory_* 工具（各自 schema 自带说明，不经文件系统）；memory_search 的后端由 live 设置 searchBackend 决定：
  默认 lexical 全量扫描；fts5 走 memory_fts 派生索引（CJK bigram + ASCII 前缀），索引过期/缺对象时单事务重建，
  覆盖不足/候选超上限/重排超墙钟预算/索引异常时回退 lexical 并审计 search.backend_fallback（搜索永不因加速器失败）；预览面同源：services 的 memory.search / inject.simulate 接受可选 backend 透传（未传=lexical），会话 Adapter 的 buildDynamicContext 跟随 AdapterOptions.searchBackend live accessor（缺省/抛错→lexical）
注入（对齐 codex）：每个上下文窗口至多注入一次整份 memory_summary.md（2500 token 预算；超预算按 codex 式中间截断保头尾，截断后只对注入窗口做脱敏/注入扫描——窗口外的 promptware 不注入、不阻塞），时机为会话首轮、空库的 INIT 摘要落地后的第一步与 compaction/end 之后（窗口闩只由非空注入置位：空库不闩，保证 `## memory` 指南与摘要同一步出现），稳态轮次不注入；检索由模型经 memory_search 主动发起（引擎仍保留 buildDynamicContext 与模拟器 API）
注入线格式（引擎与 simulator 共用）：摘要块 = 一行标签 + 一行 data-only 警告 + 带 per-injection nonce 的 `<<<MEMORY_SUMMARY:<nonce>` / `>>>MEMORY_SUMMARY:<nonce>` 定界（记忆正文即使含字面标记也无法提前闭合）；动态块（一行 "Memory hits:" + 每行 "rel:line content"，空白折叠、220 字符截断）只服务注入模拟器，不再进入会话上下文
使用遥测：read 类工具 filePath 命中 + grep/rg/search/list 的 args.path 目录读（按子目录内记忆文件计数）+ shell 工具命令串词法解析（白名单只读命令、绝不执行）+ memory_cite 原生调用 + search/read 命中 + 原生 read/shell cat/grep 读 MEMORY.md 时按所读 Task Group 的 citation 计（同一交互合并、每 rollout 一次；memory_summary.md 不计）
  → 引用 rollout_summaries 的 stage1 usage_count / last_usage（选择窗口依据）
```

### Workspace gate 路径

```
Settings / profile patch: defaultWorkspaceEnabled + workspaceOverrides
  → volatile commit / loader/volatile-update
  → WorkspaceGate.refresh()（canonical + original lookup，no-cwd 独立默认）
  → reconcile: live runtime enable/disable + per-agent tools.restrict + bridge/snapshot gate
  → disabled: adapter.pause()（不建 store、不注入、不采集、不跑 Phase 1/2、dormant sweep 跳过）
  → re-enable: adapter.resume()，从当前 seq 起采集，不 replay 种子历史（包括关闭前）；路径删除且无显式 override 时 fail closed
  → 显式 off store 加入 GC protected roots（orphan/empty 两档都不自动回收）
```

`MemcurioAdapter.pause()/resume()` 是核心层唯一的 gate 接口；`processExtractionQueue` 在 provider 返回后、stage/complete 前再用 `isPaused` 检查一次并 release claim，避免“关闭后仍落 stage”。

### 遗忘路径

```
prune（引擎内自动执行，无 CLI；两阶段、可恢复）：
  选择窗口（maxUnusedDays / usage）外候选 → 被当前 MEMORY.md citation 引用的行/文件整行保留（A3 keep-set；
  手册存在但读不全时本轮跳过所有破坏性剪枝）→ 窗口外且未引用的行标 deleted，整合时由 diff 外科删除引用块
  → commit 事务只把物理删除登记进 prune_outbox（事务内不 unlink）
  → COMMIT 后 drainPruneOutbox：复制到 state/pruned/<stamp>/ → 删除 → 记 prune_ledger（崩溃/失败由下次 run 开头自愈）
  → stagePruneRetention 回收从未 selected 的 deleted 行（批次 200，keepKeys 保护 citation 行）
  → 扩展 resources 保留期清理走同一 outbox/archive/ledger 路径（provider 前只扫描，COMMIT 后删除）
```

### 崩溃恢复 · 冲突收敛 · 运维回退

```
崩溃恢复（A1，每次 run 入口 / adoption / dormant sweep）
  写路径先把 after 侧经 generation manifest v2 落盘并存 before/after 快照 → DB 事务提交 (id, seq) → 清 manifest
  崩溃后 recoverPendingGenerations：DB (id,seq) 匹配 → 前滚 after；manifest.seq > DB seq → 回滚 before；
  其余（legacy committed 无 marker / seq 不符 / 更旧）→ 泊位 state/conflicts/<id>/ 且不写盘（blocking）
  入口破坏性 prune 先过恢复门：pending 时先 recoverWorkspaceState；仍不安全则本轮跳过 prune（只删除空窗，
  避免回滚侧 citation 指向已被剪掉的证据），其余流程继续，整合内部会按 blocked(recovery) 处理；
   入口 prune 本身在 workspace write lease 内同步执行（被外部 writer 占用则跳过并审计一次，下一轮补）
  → 期间 state/recovery_pending.json 存在：search/list/read/context/inject/cite 统一降级，绝不提供半应用内容
    （store 打不开或 memory 文件查询期结构错误时，read/context 也返回降级占位 + 脱敏 reason；写面仍 fail-closed）
  → 恢复安全后清 marker；未解决冲突阻塞后续提交，直到 operator 收敛
冲突收敛（A1，operator）
  scripts/memcurio-restore.ts conflicts list|resolve --id --resolution rollback-to-before|accept-current
  ← api.integrationResolveConflict（workspace write lease 内）
  方向由 DB marker 决定（未提交只能 rollback；已提交只能 accept）；只改仍在预期侧的 target，手改 target 保留并报告；
  成功删 bundle、刷 marker、审计 recovery.conflict_resolved
运维回退（A8，operator-only，不进模型工具）
  state/history 环形（每 rel 5 份；写者 restore / consolidate 提交 / hard purge，origin 记录来源）
  → plan（CAS：root/rel/source sha256/bytes/current sha/confirm）
  → execute 在 workspace write lease 内：重算 provenance（citation 指向已删/墓碑 rollout → 阻断；degraded 需显式放行）
  → 当前文件先写成 origin=restore 的 history 快照 → 原子写 → 回读校验 → 审计 restore.applied/dry_run/refused/rollback
  注入扫描命中默认拒绝（injection-blocked）；operator 显式 --allow-unsafe 才写并单独审计 restore.applied_unsafe；
   信任边界：CLI 是源码检出脚本（tarball 不含 scripts/），任何能写 store 的进程都能执行；history 不认证、--actor 自报；
   audit 是 20k 行裁剪的 best-effort 证据，不是防篡改账本（安全动作另镜像到 state/security 哈希链，见下）
   不推进 .baseline、不写 generation marker：恢复内容等价一次手工编辑，下次整合按 diff 重新折入
安全账本（G4，state/security/ledger-<yyyy-mm>.jsonl + state/security-head.json）
  14 个必须长期留存的动作（security.repaired / security.head_mismatch / restore.* / recovery.conflict_resolved /
  purge.hard / write.approval / history.failed / notes.revoked / notes.revoke_rejected / notes.compacted）以 sha256 链 + 连续 seq 追加；
  O_APPEND+fsync、跨进程 .append.lock、残尾三态（完整合法缺换行→补换行恢复；半行→截断；完整非法→拒绝且零字节写）记 security.repaired（append 或显式 repair）；事件 fsync 之后原子写 head（seq/hash/count，0600），
  「链仍自洽但尾被裁/最新月被删」由 head 检查点发现（verify.checkpoint 7 种 reason；summary.checkpointOk/bytes）；
  operator 入口 scripts/memcurio-restore.ts security verify|list（exit 0 clean / 1 finding / 2 usage）；
  head 显式修复 security verify --repair-head --confirm：同一 append 锁内先验链（链坏/完整非法行拒绝、零字节写），
  否则先处理残尾并逐条记 security.repaired，再按 head 状态追加证据（reason + prev/expected/actual + actor）并按账本文件重建 head（空账本=零 head；head 一致且无残尾时幂等）
  非崩溃类 head 不一致先记 security.head_mismatch 再重建头（head-behind 崩溃窗口除外）；
  fail-soft（写不进不影响业务动作）；head 与账本同受 store 写权限约束，能重写整份文件的本地写者可重算链与 head，
  两者一起删除会退化成健康空账本，故非 HMAC/外部锚定；无大小上限（月度文件只增）
```

### 容量（A12/A13）与 deferred

```
MEMORY.md 软 128KiB / 硬 224KiB；单 Task Group 软 8KiB / 硬 24KiB；组数软 24 / 硬 32；ad hoc remember 组软 16KiB / 硬 32KiB
写闸：增长越过硬上限 → CapacityError（不写盘）；收紧/缩小永远允许（旧超限库可自愈）
commit 闸：validateEdits 用同一模型复检，超硬 → CapacityError → 自动整合 park blocked(capacity)（6h 退避，不烧 attempts）
  若拒绝来自「已超 hard 且本次仍增长」，额外记 repair hint（meta + audit repair=1，去抖）；手册回到 hard 以下后
  自动清退避并 audit consolidate.capacity_repaired（不必等 6h）
摘要预算：超预算只丢引擎自产 routing index 行，绝不丢 MEMORY.md 块
rule provider：remember note 放不进 ad hoc 硬上限 → defer（保持 pending）+ audit consolidate.capacity_soft + status.deferredNotes，
  不把整轮 run 变成永久 CapacityError
>1MiB 手改托管文档：无法进入 generation → 一次性 repair hint + blocked(capacity)（不消耗失败预算）
读面：search 跳过 oversize 文件并审计；read 走流式行窗口；inject 走 head+tail；keep-set 读不全时跳过破坏性剪枝
```

### 写入门禁（A10 审批）与子会话（A11）

```
memory_remember 写入 → A10 审批策略表（writeApproval：off | once-per-window(默认) | always）
  remember（加法写）：无审批通道/策略 never/子会话/off → 自审放行（审计 write.approval，证据不是授权）
  forget/update（破坏性写）：必须交互式批准；无通道/never/子会话/off → fail closed
  once-per-window：窗口拒绝全局生效；窗口授权只复用给同一 kind 的重复请求
子会话（subagentExtraction：keep(默认) | skip）
  isSubagent 只认 header origin="subagent" 或 delegationDepth>0（parentSession 存在不算）
  skip：不采集消息/工具证据、不产生 checkpoint/session_end job、退役不 drain；静态注入预算为会话的 1/4（summary-lite）
```

## 与 Codex 记忆管线的对齐与差异

管线结构、prompt 分节与读路径契约对齐 OpenAI Codex 的 memories 设计（`read_path.md` / `stage_one_system.md` / `consolidation.md`），并按 memcurio 的接缝适配。已知差异：

- **检索** —— 带排序的词法检索（IDF + 短语奖励、CJK bigram），不是 Codex 的子串匹配；另提供可选的 FTS5 派生索引后端（`searchBackend`，默认 lexical；见 contract 的 search-backend/search-index 段），没有 `match_mode`/`context_lines`/`normalized` 参数。
- **引用** —— 原生 `memory_cite` 工具，不是 `<oai-mem-citation>` 文本块。
- **安全证据** —— memcurio 另把 restore/purge/recovery/approval/note-revoke 决策镜像到 `state/security` 的哈希链账本（Codex 只有日志），并用 `state/security-head.json` 检查点发现链自身看不见的尾裁剪/删月；链与 head 都不抗有 store 写权限者的全量重写，见 contract 的 security-ledger 段。
- **注入面** —— 插件来源 user message + system prompt 指南（DSH 没有 developer 角色注入缝）；Codex 把两部分渲染进同一个 developer 片段。两边都在 store 无摘要时什么都不发。
- **Token 估算** —— CJK 感知 estimator（CJK 1 token/字、ASCII 0.25），不是 Codex 的固定 4 bytes/token。
- **工具参数越界** —— 直接报错，不 clamp 到上限。
- **整合输入** —— `maxInputs` 限每批新增输入；Codex 的 `max_raw_memories_for_consolidation` 限整批重选窗口。
- **Phase-2 prompt 构成** —— Codex 把 git diff 写成 `phase2_workspace_diff.md`（4 MiB 截断）并只给路径；memcurio 同构（虚拟文件 + 路径 + `read_file` 分页），但文件只在 provider workspace 内、不落盘，因此不进入 baseline/generation。
- **Phase-2 触发与重试** —— Codex 在每个有输入的 turn 调用、由 claim 闸门（6h 成功冷却 / 1h retry_at / lease）限流，失败 1h 后由下一次用户活动重试；memcurio 额外在连续 3 次失败后暂停（可见为 paused），memcurio 对齐：只保留 turn/end 与 store bootstrap 两个触发，清除 sweep/detached timer；pending 积压不再绕过成功冷却。note 触发是显式产品偏离且**有界**：只有在上次成功之后创建（按解析时间比较）的 actionable note 才能绕过冷却；无法解析的时间戳按"新"处理（保守）。无路由（`consolidate.auto_unavailable`）与输入/租约竞争（`consolidate.auto_contended`）是**等待态**：不写 failed/attempts/retry_at。
- **Worker 时间预算** —— Codex pipeline 无 per-call 超时（lease+心跳）；memcurio 同样移除 120s 墙钟，宿主 idle watchdog（默认 300s）负责卡死检测，另加一个 30 分钟/次的 Phase-2 run 预算与 2 次传输层重试（对齐 ModelClient 的 request_max_retries）。
- **默认开启** —— 插件默认注入；Codex 的 `memories` feature 默认关闭。
- **无模型时的整合** —— Codex 没有无模型整合器；memcurio 为无路由部署（`MEMCURIO_LLM_PROVIDER=none`）与结构性不可用通道保留确定性 rule provider，但绝不用它做失败时的静默降级。
- **note 载荷** —— 写入门槛与 Codex 一致（仅用户显式要求），形状不同：memcurio 的 `memory_remember` 收 `content` + 可选 `kind`（remember|forget|update），文件名由服务端生成；Codex 的 `ad_hoc_note` 由模型提供文件名 + note 原文。
- **prompt 构成** —— 一处刻意拆分：Codex 把布局与 quick-pass 机制留在提示词里，memcurio 的 system 段只放契约，检索机制下沉到工具 description。
- **崩溃恢复与运维面** —— Codex 依赖 generation/checkpoint 语义但不提供文档回退环、冲突收敛 CLI 或读面降级标记；memcurio 额外提供 `state/history` 回退、`state/conflicts` 泊位 + `conflicts resolve`、以及 recovery pending 时的统一读面降级（宁可空答也不给半应用内容）。
- **容量闸** —— Codex 无软/硬字节与组数上限；memcurio 在写入/提交两处强制上限，超限不失败而是 park `blocked(capacity)`（可修复后自动恢复），rule 路径的 remember 走 defer 而非永久失败。
- **写入审批** —— Codex 的 ad-hoc note 依赖模型遵守 `ask`；memcurio 在工具 handler 里对 remember/forget/update 走宿主审批策略表（默认 once-per-window），无通道时破坏性写 fail closed。

## 里程碑状态

见 [todo.md](todo.md) 的未完成待办与开放决策。
