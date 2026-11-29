# memcurio · DeepSeek Harness 记忆插件

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-green?logo=node.js)](https://nodejs.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[English](docs/README.en.md) · 简体中文

**memcurio 让 DeepSeek Harness（DSH）跨会话记住你的工作区。** 它是一个 DSH 原生 Cordis 插件（本仓库即唯一交付物 `@memcurio/dsh-plugin`）：把宿主自己的会话生命周期变成持久、按工作区隔离的记忆，按需注入回 agent loop，注册七个原生记忆工具，并随包发布浏览器半侧。

**不需要额外模型凭据，没有后台 daemon，没有向量数据库**——模型访问走宿主自己的 `ctx.llm` 路由，引擎核心零运行时依赖（`node:sqlite`），唯一运行时依赖是配置面用的 schemastery。

> 状态：开发者预览（v0.0.14，未上 registry，按带校验和的 Release tarball 安装）。自动记忆闭环已可用；崩溃恢复（半应用 generation 前滚/回滚 + 冲突泊位/收敛 + 读面降级）、运维回退（`state/history` → `MEMORY.md`/`memory_summary.md`）、两阶段修剪（outbox → `state/pruned` 归档 → ledger，citation keep-set 保护）与容量闸（软/硬上限、blocked(capacity)、deferred notes）已可用；Unreleased 另有 schema v12（MEMORY.md 块镜像 + `pinned:`/块级保留保护、ad-hoc note 来源/撤销/过期墓碑回收）、可选的 FTS5 检索后端（`searchBackend`，默认 lexical）与 `state/security` 哈希链安全账本；孤儿 store 的隔离/恢复/清除（默认开启：空店 3h / 孤儿 12h / trash 7 天；0 可关闭）已可用；可视化记忆工作台是下一里程碑，见 [docs/todo.md](docs/todo.md)。

## 核心优点

| 能力 | 说明 |
|---|---|
| **DSH 原生，零外部服务** | 模型访问只走宿主 `ctx.llm`：没有 API key、HTTP provider、独立 CLI/MCP 或常驻进程；store 依附 DSH home，默认一个绝对工作区一个隔离 store（`scope: workspace`） |
| **Codex 式两阶段记忆管线** | Phase 1 抽取由 durable SQLite 队列 + 分离 worker 产出 rollout 摘要与 raw memory；Phase 2 整合由模型直接改写 `MEMORY.md`。记什么由模型判断，引擎只负责校验、原子写与安全 |
| **Markdown 是事实来源** | `memory/*.md` 人类可读、可直接编辑；SQLite 只存 stage-1 与派生物；generation manifest v2（id/seq/owner 认证）+ baseline + 事务日志让整合「要么全旧、要么全新」，崩溃可恢复 |
| **崩溃可恢复、坏改动可回退** | 半应用的 generation 由下一次入口自动前滚/回滚；无法证明安全的 store 读面主动降级（不给模型半应用内容）；手改导致的冲突泊位到 `state/conflicts/`，由 `memcurio-restore conflicts resolve` 收敛；`MEMORY.md`/`memory_summary.md` 的每次覆盖/删除先写 `state/history/` 环（5 份），运维可回退一次坏整合 |
| **用量驱动的遗忘（两阶段、可恢复）** | 原生只读工具（含 read/shell/grep 读 `MEMORY.md` 按所读 Task Group 的 citation 计）与 `memory_cite` 的命中计入用量，窗口外且未被手册 citation 引用的记忆被淘汰（keep-set：被引用的行/文件无条件保留；块头 `pinned: user` 的 sources 永不淘汰）；物理删除先登记 `prune_outbox`、COMMIT 后归档到 `state/pruned/` 再删除并记 `prune_ledger`，崩溃/失败自动续做；`MEMORY.md` 中仅被剪除证据支撑的块由基线 diff 外科删除（混合块保留）；没有 active/stale/archived 状态机 |
| **渐进式披露，而非每轮灌上下文** | `memory_summary.md` 每个上下文窗口至多注入一次（会话首轮 / compaction 后 / 空库 INIT 落地后），2500 token 预算、超预算中间截断；空库一个 token 都不发；模型用七个原生工具按需检索 |
| **默认安全** | 写入注入扫描 + 读出再过滤、密钥脱敏、目录 `0700` / 文件 `0600`、工作区围栏、逐次写入审计；restore/purge/recovery/审批/note-revoke 等安全动作另写 `state/security` 哈希链（append-only + 连续 seq，可用 `api.verifySecurityLedger` 校验）；`memory_remember` 只在用户显式要求时触发，且 remember/forget/update 走宿主审批（`writeApproval` 默认 once-per-window；无审批通道时破坏性写 fail closed）；容量硬上限（`MEMORY.md` 224KiB 等）阻挡失控增长，超限 state 以 `blocked(capacity)`/deferred 可见 |
| **中文与多语言一等公民** | CJK bigram 检索扩展 + CJK 感知 token 估算（中文提示词同样检索得到）；Settings 面板与界面文案 i18n |
| **按工作区开关记忆** | Settings → Memory → Workspaces 可按 canonical 路径关闭/开启某个工作区的记忆；关闭后不注入、不提供记忆工具、不后台抽取/整合、不新建 store，已存记忆保留；显式关闭的 store 还会被 GC 保护 |
| **浏览器半侧随包发布** | Settings「记忆」面板、会话转录的宿主上下文注入行与七个工具行、注入/写入 Toast；同源 `/memcurio` snapshot + SSE，断流自动降级轮询 |
| **子会话可控** | 子会话默认与顶层会话一样参与抽取；`subagentExtraction: skip` 可只让子会话消费记忆、不把其对话变成新记忆（静态注入预算自动降为会话的 1/4） |

## 设计理念

- **证据驱动的复杂度** —— 不预设向量数据库或知识图谱。检索先用词法（IDF + 短语奖励），另提供可选的 FTS5 派生索引后端（`searchBackend: fts5`，CJK bigram + ASCII 前缀；失败自动回退 lexical，默认仍是 lexical）；升级路径 trigram → tokenization → embedding，只有实测不达标才升级。
- **Markdown 真源不可让步** —— 人类可编辑的 `MEMORY.md` 是最终事实来源，SQLite 只是可再生的派生物；两者的一致性由回归测试钉住。
- **通用接口，差异隔离** —— `src/core/` 不认识任何宿主和语言：DSH 集成只存在于 `src/plugin/` + `engine.ts`，CJK/拉丁逻辑与模型通道走可插拔边界。换宿主不必动核心。
- **每一次变更都可审计、可恢复** —— 所有写入经过审计事务边界；破坏性操作（剪枝、保留清理、整合提交）确定性、幂等、可由 generation manifest 恢复，引擎级入口默认 dry-run。

## 工作原理

```
DSH 生命周期事件（session / pre-step / tools / compaction / turn）
  │
  ├─▶ Phase 1 抽取    durable SQLite 队列 → 分离 worker（走会话 ctx.llm）
  │                   产出 rollout 摘要 + raw memory（stage-1 存储）
  │
  ├─▶ Phase 2 整合    模型基于 diff 直接改写 Markdown（出处校验 + 注入/密钥/围栏检查）
  │                   失败零提交并按退避重试；无模型路由时才用确定性 rule provider
  │
  ├─▶ 注入            每个上下文窗口至多一次 memory_summary.md
  │                   （脱敏 + 注入扫描 + 预算裁剪；空库不注入）
  │
  └─▶ 反馈闭环        原生只读命中 + memory_cite → usage_count / last_usage
                      → 选择窗口淘汰闲置记忆，基线 diff 外科删除引用块
```

- **注入**在 pre-step 执行，稳态轮次不注入，模型通过记忆工具主动检索。
- **抽取**证据只收用户消息与 assistant 回合，注入内容永远不会反馈进自身。
- **整合**期间模型从不直接编辑记忆文件；输入先落盘，模型与出处校验看到同一份文件。
- **遗忘**基于使用窗口（`maxUnusedDays`，默认 30 天）：窗口外 stage-1 输出被剪除，但被手册 citation 引用的证据（keep-set）保留；删除是两阶段的（先登记 outbox，COMMIT 后归档再删），崩溃可续做。
- **恢复**是内建路径而不是运维手工：半应用 generation 在入口自动收敛，冲突泊位用 `memcurio-restore conflicts resolve` 收敛，文档回退用 `memcurio-restore list|plan|apply`。

细节见 [docs/architecture.md](docs/architecture.md)；完整行为契约见 [docs/contract.md](docs/contract.md)；运维入口（restore/conflicts/修剪归档/备份）见 [docs/operations.md](docs/operations.md)。

## 快速开始

要求 node >= 22.13（`node:sqlite`，无需 flag）与一个可用的 DSH profile。注意：这是**本插件**的下限；宿主 DSH `0.2.2` 线自身要求 Node >= 24.9、`0.2.3-alpha` 线要求 `^24.22.3 || >=26.13.1`（`0.2.1-rc.x` 不要求），宿主版本要求以 DSH 为准。尚未发布 registry，直接装 Release 里的 tarball：

```bash
dsh plugin --profile <profile> add \
  https://github.com/panzeyu2013/memcurio/releases/download/v0.0.14/memcurio-dsh-plugin-0.0.14.tgz
```

从源码构建（开发用）：

```bash
git clone https://github.com/panzeyu2013/memcurio && cd memcurio
bun install --frozen-lockfile
bun run build          # tsc → dist/ + esbuild → lib/client.js（产物已提交，CI 校验不漂移）
bun pm pack            # → memcurio-dsh-plugin-0.0.14.tgz
dsh plugin --profile <profile> add ./memcurio-dsh-plugin-0.0.14.tgz
```

`cordis.patch.yml` 会把插件自动插入 profile，默认 `scope: workspace` / `injectContext: true` / `registerTools: true`，无需手改配置。

- 记忆数据在 `<DSH home>/memcurio/dsh/<workspace 密钥>/`（DSH home = 配置路径 → `$DSH_HOME` → `~/.dsh`），每个工作区一个隔离 store。
- 在 DSH **Settings → Memory** 面板调整 `scope`、注入预算、worker 路由与 **Workspaces** 开关，契约见 [docs/settings.md](docs/settings.md)。
- `workspaceOverrides` 的 key 是 canonical 绝对路径（`no-cwd` 为保留值），value 为 `{ enabled: boolean }`；默认 `defaultWorkspaceEnabled: true`，无 cwd 的共享桶默认关闭。示例：
  ```yaml
  workspaceOverrides:
    "/root/projects/alpha":
      enabled: false
  ```
- 验证安装：让模型调用 `memory_status`，应返回当前 store 与管线状态。

升级、回滚、卸载与 FAQ 见 [docs/operations.md](docs/operations.md)。

## 七个原生记忆工具

| 工具 | 用途 |
|---|---|
| `memory_search` | 记忆检索入口：先用任务关键词搜记忆，再翻仓库；命中带 `rel:line` 定位 |
| `memory_list` | 浏览记忆工作区（`MEMORY.md`、`rollout_summaries/`、`skills/`） |
| `memory_read` | 按行读取记忆文件（读时再脱敏 + 注入过滤） |
| `memory_remember` | 用户显式要求时写入 append-only note（`remember` / `forget` / `update`），下次整合生效 |
| `memory_status` | 查看当前 store 与管线状态 |
| `memory_context` | 取回当前记忆上下文（摘要已注入时优先用注入） |
| `memory_cite` | 声明本轮实际检索过的记忆文件与 rollout，驱动用量遥测 |

## 数据与配置

- **记忆数据**：`<DSH home>/memcurio/dsh/<workspace 密钥>/` 下的 `memory/`（Markdown 真源）、`index.sqlite`（stage-1、审计、任务、租约、prune outbox/ledger、v12 块镜像 `memory_blocks`/`memory_block_sources` 与 FTS 索引 `memory_fts`）、`config.json`，以及 `state/`（回退环 `history/`、删除归档 `pruned/`、迁移前整库快照 `snap/`、安全账本 `security/`、半应用 generation `consolidation/`、冲突泊位 `conflicts/`、读面降级标记 `recovery_pending.json` 等运行状态）。
- **插件配置**：profile 内的 `scope` / `injectContext` / `registerTools` / `injectBudgetTokens` / `provider` / `model` / `writeApproval` / `subagentExtraction` / `searchBackend` / `defaultWorkspaceEnabled` / `workspaceOverrides`（生命周期/回收键见 [docs/operations.md](docs/operations.md)），推荐在 Settings 页修改。
- **运维入口**：`bun scripts/memcurio-restore.ts list|plan|apply`（文档回退）、`… conflicts list|resolve`（冲突泊位收敛）、`… notes list|revoke|compact`（ad-hoc note 来源/撤销、过期墓碑配额回收）与 `… security verify|list`（账本校验/事件列表；head 缺失或与账本不一致时 `… security verify --repair-head --confirm` 显式重建）；安全账本在 `state/security/`，校验入口是 `api.verifySecurityLedger`。全部须在**源码检出**内运行（tarball 不含 `scripts/`/`src/`），细节、本地信任边界与备份口径见 [docs/operations.md](docs/operations.md)。
- **环境变量**：`DSH_HOME`、`MEMCURIO_ROOT`（覆盖数据基目录）、`MEMCURIO_LLM_PROVIDER=none`（禁用 LLM 整合，回落确定性 rule provider）。

## 同类项目与定位

DSH 生态已有其他记忆插件，社区也有通用记忆层。memcurio 的差异点是：**深度绑定 DSH 生命周期、Codex 式两阶段管线、Markdown 真源、零外部依赖**。

| 项目 | 形态 | 定位差异 |
|---|---|---|
| [dsh-mneme](https://github.com/slow-stack/mneme) | DSH 跨会话记忆插件（npm 发布） | 同生态同类，侧重后台合并、冲突裁决与记忆面板；memcurio 侧重抽取—整合管线、Markdown 真源与用量驱动遗忘 |
| [dsh-memory](https://github.com/hr98w/dsh-memory) | DSH bundle，`$DSH_HOME/memory` Markdown + 索引 | 同样是 Markdown 优先、渐进披露；memcurio 另有 stage-1 存储、整合提交与审计/恢复机制 |
| [MemOS](https://github.com/MemTensor/MemOS) | 通用记忆 OS，含 DSH 云端/本地插件 | 通用平台 vs 宿主原生插件；云端方案需要 API key 与外部服务 |
| [claude-mem](https://github.com/thedotmack/claude-mem) · [mem0](https://github.com/mem0ai/mem0) · [Letta](https://github.com/letta-ai/letta) · [Zep/Graphiti](https://github.com/getzep/graphiti) · [basic-memory](https://github.com/basicmachines-co/basic-memory) | 跨宿主记忆服务 / 框架 / MCP | 需要独立服务、向量库或 MCP 宿主；memcurio 不引入额外进程，模型路由复用宿主 |

## 文档

| 文档 | 内容 |
|---|---|
| [docs/README.en.md](docs/README.en.md) | English README（本页英文版） |
| [docs/README.md](docs/README.md) | 文档索引：每类事实的唯一真源与阅读路径 |
| [docs/architecture.md](docs/architecture.md) | 架构：分层、存储布局、模块地图、数据流、与 Codex 的对齐与差异 |
| [docs/contract.md](docs/contract.md) | 实现契约：模块职责、导出签名、schema v12（块镜像/notes revoke/FTS）、行为规则 |
| [docs/settings.md](docs/settings.md) | 设置契约：可编辑键、持久化目标与生效时机 |
| [docs/ui.md](docs/ui.md) | 记忆 UI 契约：面与入口、host 服务层、写语义、实时性 |
| [docs/operations.md](docs/operations.md) | 运维手册：安装、配置、restore/conflicts/修剪归档、DSH 集成、发布 |
| [evals/quality/v1/README.md](evals/quality/v1/README.md) | R1 eval v1：确定性检索/抽取回归 harness 的指标、baseline 与数据策略 |
| [evals/quality/v2/README.md](evals/quality/v2/README.md) | R1 eval v2：去标识真实会话 fixture（retrieval-v2/extraction-v2）的 collect/verify、隐私与 baseline |
| [docs/todo.md](docs/todo.md) | 未完成待办与开放决策 |
| [CHANGELOG.md](CHANGELOG.md) | 行为变化 |

## 开发

工具链 bun 1.3.14（与 CI 对齐）；发布运行时是 node（CI 有 node 冒烟导入插件入口）。

```bash
bun run test          # 全量测试（并行隔离，默认；本机 28 核 ~2.6s）
bun run test:coverage # CI 门禁：串行 + 覆盖率下限（函数 90 / 行 93）
bun run test:serial   # 单进程隔离（排障/对比覆盖率）
bun run smoke:node    # node:sqlite 驱动实跑（node >= 22.13，需 node 在 PATH）
bun run typecheck     # src / tests / scripts / client
bun run lint          # biome lint（格式化器有意禁用，紧凑风格）
bun run build         # tsc → dist/ + esbuild → lib/client.js（提交制，CI 防漂移）
bun run pack:check    # 构建 + tarball 白名单门禁
bun run eval:lexical  # 确定性检索/安全基线（v1）
bun run eval:retrieval      # R1 eval harness（retrieval/extraction 指标 + baseline 回归；见 evals/quality/v1/README.md）
bun run eval:retrieval:v2   # 真实数据 fixture（evals/quality/v2）
bun run eval:collect verify # v2 fixture 隐私/consent/provenance + 离线 rebuild
bun run verify:workflows    # CI action pin 与 release 结构校验
```

设计原则、代码风格、测试与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

[MIT](LICENSE) © memcurio contributors
