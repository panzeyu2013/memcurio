# memcurio 运维手册（安装 · 配置 · 集成 · 发布）

> 合并自原 `installation.md` / `integration-dsh.md` / `RELEASE.md`（2026-09-16 文档重组织）。
> 行为契约见 [contract.md](contract.md)；架构见 [architecture.md](architecture.md)；待办与开放决策见 [todo.md](todo.md)。

## 安装与配置

### 前置条件

- **node >= 22.13**（`node:sqlite`，零原生编译、无需 flag；22.5–22.12 窗口需要 `--experimental-sqlite`）。这是插件自身下限；宿主 DSH `0.2.2` 线要求 Node >= 24.9（`0.2.1-rc.x` 不要求），以宿主为准
- 一个可用的 **DSH profile**（`dsh` CLI，见 DeepSeek Harness 文档）
- 从源码构建还需要 **bun 1.3.14**（与 CI 对齐；`bun:test`/`bun:sqlite` 仅测试与构建期使用，运行时是 node）

### 安装（Release tarball 或本地打包）

开发者预览阶段未发布到 npm，统一从 Release tarball 或本地打包安装：

```bash
# 方式一：直接装 Release 资产（每个 tag 自动构建，附 .sha256）
dsh plugin --profile <profile> add \
  https://github.com/panzeyu2013/memcurio/releases/download/v0.0.17/memcurio-dsh-plugin-0.0.17.tgz

# 方式二：从源码本地打包
git clone https://github.com/panzeyu2013/memcurio
cd memcurio
bun install --frozen-lockfile   # prepare 只校验提交制产物，不构建
bun run build                   # tsc → dist/ + esbuild → lib/client.js（产物随仓库提交，CI 校验防漂移）
bun pm pack                     # 生成 memcurio-dsh-plugin-0.0.17.tgz
dsh plugin --profile <profile> add ./memcurio-dsh-plugin-0.0.17.tgz
```

bundle 清单（`cordis.patch.yml`）会自动把插件插入 profile，**不要手工复制配置行**。默认配置即 `scope: workspace`（按绝对工作区路径隔离存储）、`injectContext: true`（pre-step 注入）、`registerTools: true`（注册七个原生记忆工具）；记忆 UI 的 host 桥与同源传输（事件打标、快照、`/memcurio` 路由）**恒开且不是配置项**（v1.7 产品决定：没有必须关闭的场景）。

### 配置

#### 插件级配置（profile 内，全局生效）

```yaml
- insert:
    - id: memcurio
      name: '@memcurio/dsh-plugin'
      inject: [tools, llm, sessions]
      config:
        scope: workspace          # workspace | global
        injectContext: true
        registerTools: true
        # injectBudgetTokens: 2500  # 注入预算下限 128
        # storeRetentionDays: 0.5    # 孤儿 store 回收阈值（天，可用 0.5 = 12h）；0 = 关闭（默认 0.5）
        # storeTrashDays: 7          # quarantine 保留期（天），到期才 purge（默认 7）
        # storeEmptyStoreHours: 3   # 空店回收阈值（小时）；0 = 关闭（默认 3）
        # storeGcScope: all         # dsh-home | all（默认 all）
        # root: /custom/base        # 覆盖 MEMCURIO_ROOT
        # 可选固定 worker 路由；省略两者则跟随会话自身路由（按日志顺序取最后一个
        # 路由事件：model/selection 或已应用的 request/header；AgentOptions 只是创建期默认）：
        # provider: deepseek
        # model: deepseek-v4
        # writeApproval: once-per-window   # off | once-per-window（默认） | always
        # subagentExtraction: keep         # keep（默认） | skip
        # searchBackend: lexical           # lexical（默认） | fts5（派生索引，失败自动回退）
        # defaultWorkspaceEnabled: true   # 未单独设置的真实工作区默认开
        # workspaceOverrides:             # 显式覆盖；key 用 canonical 绝对路径
        #   "/root/projects/alpha":
        #     enabled: false              # 关闭该工作区；显式 off 会被 GC pin
        #   "no-cwd":
        #     enabled: true               # 共享桶默认关；明确需要时才开
```

Workspaces 面板会写同一份配置；手改时 key 必须是 canonical 路径（软链先 realpath），Windows 路径建议直接复制面板里显示的 key。defaultWorkspaceEnabled 只作用于真实工作区；no-cwd 默认关闭。关闭后不注入、不提供记忆工具、不跑抽取/整合、不新建 store；已存记忆保留，显式 off 的 store 会被 GC 保护。

#### 每 store 级配置（data root 的 config.json，首用时自动创建 `0600`）

`budget.maxInjectTokens`；`pipeline.maxUnusedDays` / `maxInputs` / `retentionDays` / `resourceRetentionDays` / `maxAgentSteps` / `consolidateRunBudgetMs`（单次自动整合的墙钟预算，默认 30 分钟）/ `consolidatePromptBudgetBytes`（system prompt 硬顶，默认 512KB）/ `workerCallHardCapMs`（单次 worker 模型调用硬上限，默认 15 分钟、含传输重试）。memcurio 不单独创建顶层数据位置：store 附属 DSH 数据根下 `＜DSH home＞/memcurio/dsh/<16 位 workspace 密钥>/`（DSH home 源为配置路径 → `$DSH_HOME` → `~/.dsh`；`MEMCURIO_ROOT`/插件 `root` 为可选覆盖）。会话缺少 `header.cwd` 时落到共享的 `no-cwd` store 并告警——不会悄悄回退到进程 cwd。

### 安装后验证

1. 在 DSH Web / 会话里让模型调用 `memory_status`（或 `memory_context`）工具，应返回当前 store 根与管线状态。
2. 开始并结束一次会话；`memory_status` 的队列与阶段计数可见自动整合的进展。
3. 想让模型"记住"某件事，直接说"记住……"并让它调用 `memory_remember`；下次会话的 pre-step 注入会包含相关上下文。

### 升级 / 回滚 / 卸载

| 操作 | 步骤 |
|---|---|
| 升级 | 拉取新代码 → `bun install --frozen-lockfile && bun run build && bun pm pack` → 用 `dsh` 的插件管理命令以新 tarball 替换旧版本。**运行时兼容门**：`dsh-app-boot` 的 `evaluatePluginCompatibility` 把包内每个 `@deepseek-ai/dsh*` peer 按**运行时版本**（prerelease 参与）判定；不满足时 `dsh plugin add` 直接 `installation rejected` 退出 1，boot 前置检查把该 bundle 标 disabled/skipped（stderr 警告，插件不加载）。因此 **DSH 运行时与插件必须成对升级**：0.0.3（peer `^0.1.7-rc.2`）装不进 0.2.x 运行时，本次对齐后的 peer `^0.2.2-rc.3` 也装不进 0.2.2-rc.2 及更早运行时（实测可安装集合是 `>=0.2.2-rc.3 <0.3.0-0`：0.2.2-rc.2、任何 0.3.0 预发布、1.0.0 同样被拒） |
| 回滚 | 重新打包旧提交（`git checkout <旧tag/commit>`）后同路径替换 |
| 卸载 | 用 `dsh` 的插件管理命令移除插件；记忆数据（`＜DSH home＞/memcurio/…`）不会被插件卸载删除，如需清理手动删除对应 store |
| 契约注意 | DSH 自身是开发者预览：**每次 DSH 升级都要重核 peer 契约**（devDeps 当前对齐 `0.2.3-alpha.2`，peer 范围 `^0.2.2-rc.3` 是下限，只支持 0.2.2-rc.3 及此后到 `<0.3.0-0` 的宿主；`cordis` peer 写 `^4.1.0 || ~4.2.0-alpha.1` 以同时覆盖 0.2.2 稳定线（4.1.0）与 0.2.3 alpha 线（4.2.0-alpha.1））。不匹配时 `dsh plugin add` 拒绝安装、boot 时该 bundle 被 disabled/skipped（见“升级”行），此时必须成对升级或回滚。另注意 **bun 的增量 lock 更新不会重解析陈旧的 peer 闭包**（0.2.0-rc.1 升级时实测：只改直接依赖后，`dsh-sandbox` 等 7 个经 peer 引入的包仍停在旧版，`--frozen-lockfile` 会把它固化进 CI）；当前 25 个 `@deepseek-ai/dsh-*` devDependencies 全部显式钉在同一版本（含 `dsh-tool-executor-native`，不再有只经 peer 引入的包），升级后仍须核对 lock/node_modules 零旧版残留。**Cordis 生态必须成组移动**（cordis / cordis-plugin-loader / cosmokit / schemastery）：`0.2.2-alpha.3` 升级时实测，loader 停在被钉住的 `1.0.7-alpha.1` 而宿主要求 `1.0.7-alpha.2` 时，测试宿主抛的是 `this.entry` 空引用（旧监听的 `this` 语义），看起来像插件 bug 而不是依赖失配——所以升级后必须逐个核对这 4 个包的解析版本 |
| peer 为何全标 optional | 7 个 `@deepseek-ai/*` peer 一律标 optional：运行期 value import 的 `dsh-tools`/`dsh-llm` 在真实 profile 里由 `dsh-base` 保证存在，标 optional 只为让开发组合（以及 `bun install`）不因缺 peer 失败或装出重复副本。这不代表缺服务可用：`tools`/`llm`/`sessions` 缺失时插件按既有契约等待注入（见 [contract.md](contract.md)） |

### 0.0.8 → 0.0.9 升级注意

- **no-cwd 默认关闭。** 0.0.8 会给没有 header.cwd 的会话共享记忆；0.0.9 默认关闭。要保留旧行为，在 profile patch 的 memcurio 配置里加 workspaceOverrides: { "no-cwd": { enabled: true } }。
- **软链工作区改用 canonical store 键。** 没有 live provenance 见证的旧 store 不会自动接管：记忆文件仍在旧目录，但该会话会改用新 canonical store。查看 <store>/state/origin.json 的 source（live/backfill，缺字段为旧格式）；需要保留旧数据时，人工确认目标后把旧 store 内容迁到 canonical store，或直接以该 canonical 路径打开会话。
- **显式关闭会留下 durable fence。** 首次显式关闭后，删掉 override 仍保持关闭；必须再次显式 enabled: true 才能重开（防止路径删除/软链改名回落到默认开启）。

### 0.0.12 → 0.0.13 升级注意

- **Settings → 记忆 页恢复可用。** 0.0.9–0.0.12 的工作区开关把 hook source 放进了注入面的普通嵌套字段，而 DSH renderer 只把注册项顶层 `hooks` 仓绑定成 `use<Name>` props；section 渲染时调用裸 source 抛错，被 slot 错误边界替换为空节点（整页空白）。0.0.13 把该 seat 移入顶层 `hooks`，并同时修好 0.2.2 设置导航行的图标行结构。升级后无需迁移配置，既有的 `workspaceOverrides` 保持原样。
- **兼容矩阵新增 `0.2.2-rc.1` 样本**（CI 与 release gate 都跑），peer 范围不变。

### 0.0.16 → 0.0.17 升级注意

- **无 schema/数据迁移。** 0.0.16 的 v12 store 原样可用。
- **大文件边界更明确。** 模型面读写仍是 1 MiB 策略上限；手改 >1 MiB 的托管文档由 lenient 读面服务（8 MiB 扫描窗口，越过窗口返回空页 + `truncated` + `scanCapped`，不再误报 `exceeds file length`）；运维 snapshot/restore/purge/history 使用 64 MiB 快照上限，隐私删除和回退不再被大文件永久挡住。
- **hard purge 有了唯一生产入口**：`memcurio-restore purge --rollout-key <key> --confirm`（详见 CLI 段）。
- **FTS5 派生索引会重建一次。** 格式升到 2、规则集版本 `SANITIZER_RULES_VERSION=1` 进入 meta：升级后第一次 `fts5` 搜索会重建索引（默认 lexical 完全不受影响）；这是为了让 blocked 行的空正文在 sanitizer 规则变化后能复活，不涉及 Markdown/SQLite 记忆数据。
- **兼容矩阵四档**：rc.3 / rc.4 / rc.5 / alpha.2 都 boot；安装面不变。
- **发布 tag 不可变**：仓库 `refs/tags/v*` ruleset 禁止 update/delete；tag 触发的门禁失败时只能发新 patch 版本。

### 0.0.15 → 0.0.16 升级注意

- **`writeApproval` 默认值会改变首次写的行为。** 标准 web profile 装载了宿主审批服务，升级后第一次 `memory_remember` 会询问一次（`once-per-window`）；一次拒绝会关掉本窗口，后续 remember/forget/update 在该窗口内 fail closed。要保留 0.0.14 的无提示行为，在 profile patch 里设 `writeApproval: off`。`subagentExtraction: keep` 与 `searchBackend: lexical` 保持旧行为。
- **无新数据迁移。** 已在 v12 的 store 保持 v12；v11 store 仍按 0.0.15 的 pre-v12 快照路径迁移。
- **兼容矩阵重新覆盖 rc.3**（peer floor，也是本机 chamber 宿主）；安装面（peer 范围、tarball 布局）不变，0.0.16 仍可装在 `^0.2.2-rc.3` 到 `<0.3.0-0`。
- **tag 是发布身份的一部分。** tag 触发的门禁在发布前失败时，向前发新的 patch 版本（或在 Release 尚不存在时删除并重推 tag），不要移动已发布的 tag。

### 0.0.14 → 0.0.15 升级注意

- **开发与验证宿主对齐 DSH `0.2.3-alpha.2`。** 25 个 `@deepseek-ai/dsh-*` devDependencies 全部改为 `0.2.3-alpha.2`，Cordis 生态随之移动（`cordis ~4.2.0-alpha.1`、`cordis-plugin-loader ~1.2.0-alpha.1`、`cosmokit 1.10.0-alpha.1`）。运行时依赖 `schemastery` 仍是 `~3.19.0`：alpha 宿主自带 3.20 线，两份并存，宿主用 `schema.toJSON()` 重建表单、不依赖 `instanceof`。lock 必须整体重建，增量安装会把旧 peer 闭包固化。
- **安装面不变：6 个 dsh-* peer 仍是 `^0.2.2-rc.3`。** 该范围在 `dsh-app-boot` 的 `includePrerelease` 判定下同时接受 `0.2.2-rc.5` 与 `0.2.3-alpha.2`，因此 0.2.2 稳定线的部署与 alpha 宿主都能装。`cordis` peer 放宽为 `^4.1.0 || ~4.2.0-alpha.1`（该 peer 标 optional，宿主兼容门也不判定它）。
- **兼容矩阵改为两条线**：`SUPPORTED_HOSTS = ["0.2.2-rc.5", "0.2.3-alpha.2"]`，CI 与 release gate 都 boot；`0.2.2-rc.3`/`rc.4` 仍可安装但不再取样。
- **行为适配（对旧宿主不变）**：0.2.3 的 `system/message` 可能只携带章节增量，指南行改为按 `source.sections` 累计；组装上下文优先读 `context.session`（新字段），旧宿主的 `agent`/`scope` 形态保留。
- **测试宿主**：0.2.3 的 `system-prompt` 注入 `sessionProjections`、`tools` 注入 `systemPrompt`，`tests/support/host.ts` 相应挂载 `dsh-session-projection` 并调整挂载顺序；`tests/client-settings-renderer.test.ts` 为 0.2.3 renderer 的 `modules` 注入补桩。
- **记忆数据升到 schema v12（首次打开 v11 库会先做整库快照）。** v12 新增 `memory_blocks` / `memory_block_sources`（MEMORY.md 块镜像与 provenance）与 `memory_fts`（FTS5 派生索引），以及 `ad_hoc_notes` 的 `session_id` / `origin` / `revoked_at` 三列。v11→v12 的首次打开在 `state/migration.lock` 内先把整库 `VACUUM INTO state/snap/pre-v12-<stamp>.sqlite`（保留最新 3 份、副本完整性校验），再建对象并写 `schema_version=12`；任一步失败都会中止打开、store 保持 v11（旧版本仍可打开，失败快照被删除）。降级后再升级走加法自愈：已 v12 store 缺对象时在同一把 `state/migration.lock` 内重新探测/重建（事务内重算缺失集合；等待者读到 0 缺失时不进事务、只重跑同一组幂等 `CREATE … IF NOT EXISTS`，不重复重建、不清派生 meta、不审计；锁外预筛之后才被外部并发 DROP 打出的缺对象不会无锁修复——整轮改到锁内重跑；提交后记一条有界 audit `migration.v12_repair`），健康 v12 打开不取锁、不创建 `state/`、也不取写事务（v12 列已齐时只读预检后直接返回）；v11→v12 迁移失败时 busy 类错误跳过 `migration.failed` 审计（不再为诊断多花一个 20s 写预算；打开仍失败并保持 v11），其余失败照常审计；自愈不写快照、不改版本。升级前建议备份 `memory/`、`index.sqlite`、`config.json`、`state/pruned/`、`state/history/`、`state/snap/`、`state/security/` 与 `state/security-head.json`；回滚到 0.0.14 时旧代码忽略未知表/列，但块镜像、FTS 与 note revoke 状态不再被维护。
- **新增三个 profile 设置键。** `writeApproval`（`off` | `once-per-window` 默认 | `always`）、`subagentExtraction`（`keep` 默认 | `skip`）与 `searchBackend`（`lexical` 默认 = 历史行为 | `fts5` opt-in 派生索引，失败自动回退 lexical 并审计 `search.backend_fallback`）：既有部署行为不变；面板 advanced 区可直接改，也可继续手写 profile patch。
- **新的运维/评测面。** MEMORY.md / memory_summary.md 的 `state/history/` 回退环入口 `bun scripts/memcurio-restore.ts list|plan|apply`（源码检出内运行：tarball 不含 `scripts/`/`src/`）；`state/conflicts/` 泊位用 `conflicts list|resolve` 收敛；ad-hoc note 可用 `notes list|revoke` 查看来源/撤销未应用 note，消耗配额的是文件而非 applied 状态，`notes compact --revoked-before <days> --confirm` 回收过期 revoked 墓碑的行+文件并按 `notes.compacted` 镜像 ledger；restore/purge/recovery/审批/revoke 决策另写 `state/security/ledger-<yyyy-mm>.jsonl` 哈希链（`api.verifySecurityLedger` 校验）；MEMORY.md 的 Task Group 另镜像进 v12 块表（含 `pinned:`/`stale:` 头标志的保留保护）。删除操作仍是两阶段（outbox → `state/pruned` 归档 → ledger），审计 `prune.*` / `history.*` / `blocks.*`。真实数据 eval v2 在 `evals/quality/v2/`（`bun run eval:collect verify` + `bun run eval:retrieval:v2`），已接入 CI 与 nightly。详见本文「Restore / 安全账本 / 修剪归档」与 `docs/contract.md`。
- **安全账本新增 head 检查点与 `security verify|list`。** 账本头（最新 `seq`/`hash`、总 `count`、`updatedAt`）写在 `state/security-head.json`（0600、原子替换、在事件行 fsync 之后写），用于发现「链自身仍然自洽、但尾部被裁掉或最新月文件被删」的情况；备份/迁移必须带上这个文件（见「修剪归档与备份口径」）。升级后一个 R4 store（有账本、无 head）第一次 `security verify` 会报 `head-missing` 并以 1 退出，这是可见的升级态而非链损坏：下一次安全事件会按账本重建 head，或直接 `security verify --repair-head --confirm` 显式重建。月度账本文件不能单独删/移走（会让 `count`/`seq` 与 head 不一致，`security verify` 判失败）；轮转/外送只能复制，或把 `state/security/` 与 head 一起归档（等价于从空账本开始）。`api.integrationStatus.securityLedger` 增加 `checkpointOk`/`bytes`。详见「安全账本（state/security）」。
- **eval v2 覆盖 v12 块标志并扩大隐私扫描。** fixture 的 `MEMORY.md` 现有 12 个 Task Group、其中 8 个带 `pinned: user`、1 个带 `stale: true`（由 gold stale pair 机械映射，anchor 映射失败即 build exit 2）；gold 的 MEMORY.md `line` 因插入 flag 行整体重钉（anchor 校验仍在，drift 即 exit 2）。`bun run eval:collect verify` 的隐私扫描新增 `manifest.json`、`README.md` 与两个 `fixtures/baseline/*.json`（fail-closed），并补扫 `fixtures/workspace.json` 的 JSON 元数据（把 `files[].content` 置空后的**整个 workspace 对象**序列化扫描，未知字段也 fail-closed，与拼接的正文分开扫描）；Windows 家目录路径按大小写不敏感匹配，`C:\Users`、`C:/Users` 与无盘符 `\Users\` 都命中；重复行豁免只认两条规范块头 `pinned: user` / `stale: true`（非规范前缀仍按证据行要求全局唯一，重复即 exit 2）。v2 报告头渲染 de-identified 真实会话 caveat 而不是 v1 synthetic 警告。
- **eval v2 的 gold 是 line-exclusive，并进入 PR 门禁。** `manifest.gold.lineStatusPolicy = "line-exclusive"` 是默认策略：同一 fixture line 在整个 query set 里只能是 `current` 或 `stale`（`pinned` 正交），`validateGoldQueries` 遇到跨 query 冲突即 exit 2；只有显式声明 `per-query` 并在 manifest 里填写非空 `gold.lineStatusNote`（旧别名 `gold.note` 兼容）的 fixture 才能混用（本 fixture 不混用；`eval:collect build` 对 per-query 声明写 `lineStatusNote`、对 line-exclusive 保留 `note`，committed manifest 仍可逐字节重建）。因此 `P0-2` 保留行的 current 半是 `rollout_summaries/s11-final-gate.md:9`（R2-1 修复），q021 改钉到该行，`MEMORY.md:79` 只由 stale 查询引用。CI（`.github/workflows/ci.yml`）在 `eval:lexical` 之后追加 `eval:collect verify` 与 `eval:retrieval:v2`（确定性、无模型、无网络、<1s），与 nightly 同一条 lane。

### 0.0.13 → 0.0.14 升级注意

- **宿主必须先升到 DSH `0.2.2-rc.3`（或此后到 `<0.3.0-0` 的版本）。** 0.0.14 的 6 个 dsh-* peer 全部改为 `^0.2.2-rc.3`，`dsh plugin add` 在 0.2.2-rc.2 及更早宿主上直接 `installation rejected`（实测 rc.1 拒绝并自动还原 profile）。先升宿主不会破坏已在运行的 0.0.13：0.0.13 在同一 rc.3 宿主上仍可安装、组合并启动。过渡窗口内 rc.3 宿主 + 尚未升级的 0.0.13 会把每次注入显示为两行（宿主上下文行 + 0.0.13 的自绘行），升级到 0.0.14 后恢复单行（仅视觉差异）。回滚时宿主与插件成对回滚。
- **会话转录里的"记忆注入"行改由宿主渲染。** DSH `0.2.2-rc.2` 起宿主把每个追加的非 user `user/message` 渲染为可见的"上下文注入"折叠行（标签取 durable source kind `memcurio`，正文为模型可见文本），插件不再注册自定义 `memcurio-injection` 行——否则同一事件会渲染两行。升级后旧会话里此前不可见的历史注入消息会首次出现在转录中（日志本身未变）。
- **兼容矩阵只保留 `0.2.2-rc.3` 一个样本**；CI 与 release gate 不再 boot rc.1/alpha/0.2.0/0.2.1 线。仓库 devDeps 与运行时 `schemastery` 同步到该线（cordis `4.1.0` / loader `1.1.0` / schemastery `3.19.0` / cosmokit `1.9.0`）。
- 记忆数据无迁移：store 布局与 `memory/*.md` 不变，升级只替换代码与依赖。

### 0.0.11 → 0.0.12 升级注意

- **宿主线移到 DSH `0.2.2-alpha.3`。** Cordis 生态成组移动（`cordis 4.0.6-alpha.2` / `cordis-plugin-loader 1.0.7-alpha.2` / `schemastery 3.18.6-alpha.2`），插件的 24 个 `dsh-*` 开发依赖与运行时 `schemastery` 同步；`cordis` peer 增加 `^4.0.6-alpha.2` 分支（严格 semver 不把预发布算进 `^4.0.4`）。兼容矩阵样本为 `0.2.0-rc.1` / `0.2.1-rc.2` / `0.2.1-rc.5` / `0.2.2-alpha.3`。
- **跨字段路由校验加固。** `provider`/`model` 成对规则改按「半边是否存在」判定（未求值的 `!!js` 表达式算存在），owner 用 identity 认领；0.0.11 在 alpha.3 宿主上会把单边路由写进运行态。升级后首次启动若报 `must be set together`，按错误提示修 profile patch 里该条目的 config 再 reload。
- **被拒的写仍被 Loader 记为成功。** 上游 `_commitVolatile` 吞错并保留被拒的原始值：运行态不变，但下次重启会在 `apply` 报错。写入路径以 `dsh-config-editor` 的预检为闸；遇到该报错时补全或清空这一对即可恢复。

### 0.0.10 → 0.0.11 升级注意

- **摘要有了写后契约。** 首次整合会就地修复 `memory_summary.md` 的标题结构（只补/改首行与缺失段落，不删正文），随后要求它落在注入预算内（默认 2,458 token）。有模型通道时会要求模型压缩一次；没有模型通道的安装不会被判失败，超预算或含 rollout 指针只记 `summary_unresolved` 审计，注入侧仍按中间截断处理。升级前建议备份 `memory/memory_summary.md` 与 `.baseline/memory_summary.md`。
- **失败会暂停。** 连续 3 次失败且没有更新的输入后自动触发暂停，状态以 `paused` 暴露；6 小时后允许一次探针（`consolidate.auto_reprobe`），成功一次即恢复并清零。无需手改 store meta；确需立即恢复时按上文「Consolidation pause and manual reset」清理 5 个 meta 键。
- **请求超限不再直接失败。** Phase-2 请求触到 2.5 MB 上限时会先丢弃最旧的工具交换继续跑；此前这类 store 会稳定报 `INPUT_BUDGET_EXCEEDED`。
- **任务块不会因"看起来过期"被删。** 只有证据（rollout 摘要）被删的块才会移除；raw 输入在后续批次回流时块会被重建，所以不要依赖"删了就会消失"。

### 0.0.9 → 0.0.10 升级注意

- **回收默认开启。** 0.0.10 默认空店 3 小时、孤儿 12 小时、trash 7 天、scope all；首次启动可能把符合条件（路径已消失/空店）的 store 移入 trash，7 天内可恢复。要退回 0.0.9 的 opt-in 行为：storeRetentionDays: 0 且 storeEmptyStoreHours: 0。
- **受保护对象不变。** 显式关闭的 workspace、live 会话/lease、global 共享 store、no-cwd 都不会被自动回收；orphan 回收仍要求路径消失 + 两遍确认。

### 从 DSH Settings 页配置（推荐）

设置面的完整契约（上游 0.1.7 规范、本插件落点、本仓库约定、验证矩阵）见 [settings.md](settings.md)。运维速览：

- 可调整项 `scope` / `injectContext` / `registerTools` / `injectBudgetTokens` / `provider` / `model` / `writeApproval` / `subagentExtraction` / `searchBackend`；`root`（数据位置）属部署级，不进表单；生命周期字段 storeRetentionDays / storeTrashDays 是破坏性开关，同样只作为 profile 配置项（不进面板）；默认开启，0 可显式关闭，调整仍需编辑 profile patch。
- 生效：`injectContext`/预算/路由/`searchBackend` 即时；`scope` 对新会话生效；`registerTools` 重启生效。
- UI 写入热生效（volatile 原地提交）；手改 YAML 默认也热生效（默认 base 启用 `dsh-hmr`，监视两份用户 patch 并即时 reconcile；禁用/无 HMR 才需要下次启动）；被 home patch 或命令行 overlay 覆盖的字段，表单写入会被拒。

面板由包的浏览器半侧提供（`dsh.client` 声明 + 预构建 `lib/client.js`，随 tarball 发布；运行期 require 为平台 seed 的 `react` + `react/jsx-runtime`，`pack:check` 会校验 require 纯度）。面板把设置分为「立即生效」（记忆注入开关）与「保存后生效」（预算/范围/模型/工具）两域，被覆盖字段显示「已修改」并可单字段恢复，批量按钮只覆盖表单域 5 个键；写入未落地时在字段旁/footer 报错而不是静默成功。逐域语义、revision 栅栏与生效规则见 [settings.md](settings.md)。

### 常见问题

- **为什么没有 CLI / MCP / 独立服务？** memcurio 是 DSH 单模块：模型路由由宿主提供，运维操作（整合/重试/审计）将逐步内化为插件 host 服务与未来的可视化界面（见 [docs/todo.md](todo.md)）。
- **数据在哪、怎么手动查看/编辑？** `＜DSH home＞/memcurio/dsh/<key>/memory/` 下：`MEMORY.md` 是整合后的手册（可直接编辑，下次整合的 baseline diff 会把它当作输入）、`memory_summary.md`（首行必须是 `v1`）、`rollout_summaries/`、`extensions/ad_hoc/notes/`；SQLite 在 store 根 `＜DSH home＞/memcurio/dsh/<key>/index.sqlite`。`state/` 下：锁与生命周期元数据（origin/activity/swept/activity-failed/live/gc-missing-since）、`history/`（文档回退环）、`pruned/`（删除归档）、`snap/`（v11→v12 迁移前整库快照，保留 3 份）、`security/`（哈希链安全账本）、`security-head.json`（账本 head 检查点，刻意放在 `security/` 之外）、`consolidation/` 与 `conflicts/`（半应用 generation/冲突泊位）、`recovery_pending.json`（读面降级标记）、`migration.lock`（v11→v12 迁移与 v12 缺对象自愈的临界区，正常关闭即删除）。编辑 `MEMORY.md` 后下一次自动整合会把改动折入（编辑本身即"工作"）。
- **记忆没有被注入？** 检查 store 是否为空、`injectContext` 是否开启、注入是否因内容未变化被去重（决策消息已持久化时不会重复注入）；DSH 会话无 `header.cwd` 时会告警并使用 no-cwd store。若日志有 `memcurio: pre-step injection failed (store degraded; memory will not be injected)`，说明静态注入的读或审计写失败：该 warn 按 (store, error) 5 分钟去重，store 侧另按 1 小时冷却写**一条有界** `adapter.static_context_degraded`（detail=`phase=read|audit, category=<脱敏类别>`，不含路径）；该 store 只读/不可写时审计也写不进，只能靠 warn。先看 `memory_status.store.degraded/reason`，修好 summary 结构或 store 权限后下一次 pre-step 自动恢复注入。
- **为什么模型说"没有权限/没有路由"？** 会话尚无 `request/header` 路由且插件未固定 `provider`/`model` 时，worker 调用不可用；durable job 会保持 pending 等待路由，不会烧重试预算。
- **为什么 worker 报 `no adapter registered for provider "deepseek-official"`？** `deepseek-official` 是 DSH web 的部署默认（`dsh-agent-default-model` 填进 `AgentOptions`），不一定是你为会话选的模型。memcurio 只把 `AgentOptions` 当作"会话还没有任何路由"时的种子；一旦会话有 `model/selection` 或 `request/header`，worker 就跟随它。若这条错误仍出现，说明该会话确实没有可用的选择/头（例如从未发过请求），或 profile 缺少对应适配器。
- **提示词注入/泄密怎么防？** 记忆写入面做注入扫描与脱敏；读出路径（注入与 `memory_read`）再脱敏 + 注入过滤；证据自污染（插件注入消息进入抽取）被排除；所有写操作有审计记录。
- **`memory_status` 显示 `blocked(capacity)` 或 `notes.deferred > 0`？** 手册/ad hoc 组触到硬上限（MEMORY.md 224KiB、ad hoc 32KiB 等），自动整合被 park 为 blocked(capacity)（6h 退避，不烧失败预算），rule 写不下的 remember 被 defer 并计数。按 `capacity.softWarnings` 与 status 的 `consolidation.repairHint`（审计 `consolidate.capacity_repair`，同一文本存在 meta `consolidation_capacity_repair_hint`）手工压缩对应文档；回到 hard 以下会自动清退避并审计 `consolidate.capacity_repaired`。>1MiB 的手改托管文档无法进入生成协议，需要手工拆分/裁剪（审计 `consolidate.oversized` 给出文件名）。
- **搜索/读记忆返回 degraded 或空结果？** 先看 `memory_status.recovery.degraded` 与 `store.degraded/reason`：recovery pending（`state/recovery_pending.json` 或残留 generation manifest/未解决冲突）时读面主动降级而不是给半应用内容；store 打不开或 memory 文件结构性坏掉时读面返回降级占位 + 脱敏 reason（`store layout/database is unavailable: <SQLITE_*|E*|类名>`、read/context 的 `store memory file is unavailable: <E*>`），写面仍 fail-closed。重启/下一次采纳会先跑恢复；仍 pending 时看审计 `recovery.pending`，用 `memcurio-restore conflicts list|resolve` 收敛冲突泊位后即可恢复；结构性坏文件（如 `MEMORY.md` 被换成目录）修好目录后立即恢复，不需要重启。
- **`blocked(recovery)` 是什么意思？** 自动整合在恢复无法证明 store 安全时 park（kind=recovery，不烧 attempts），与 `blocked(capacity)` 同属确定性等待态；修好恢复后下一轮用户活动即重试。
- **`searchBackend: fts5` 的检索结果和默认不同？** fts5 用 `memory_fts` 派生索引取候选：二字 CJK 与 ASCII 词前缀能命中（`deploy` 命中 `deployment`），但故意不复现 lexical 的「任意 ASCII 中缀子串」召回，所以默认仍是 `lexical`。索引在 MEMORY.md / rollout summaries / skills 变化后按 revision 重建（首次搜索会付出一次构建成本；单次构建有 2s 墙钟预算，超预算或超 32MiB/250k 行会放弃本次构建/截断，回退 lexical 并审计；同一 revision 不重复重试，文件变化后自动重试）；查询无法被索引语法表示或索引异常时自动回退 lexical，审计 `search.backend_fallback`，搜索本身不会失败。
- **怎么确认安全动作的账本没被改？** `state/security/ledger-<yyyy-mm>.jsonl` 是 sha256 链（`seq` 连续、`prevHash` 链接前一条），另有 `state/security-head.json` 记录最新 `seq`/`hash`/总 `count`：链自身看不见「尾部被裁掉」和「最新月文件被删」，这两类由 head 检查点发现。在源码检出内跑 `bun scripts/memcurio-restore.ts security verify --root <store>`（链或 head 任一失败 exit 1，干净 exit 0），或调 `api.verifySecurityLedger(root)`（`ok` 只判链，`checkpoint` 判 head：`present/ok/reason?/expected/actual`）；`memory_status.securityLedger` 的 `chainOk`/`checkpointOk` 是同源投影，`security list` 列出事件。head 缺失/不一致时可跑一次 `security verify --repair-head --confirm` 显式重建（链坏拒绝；先追加 `security.repaired` 证据再按账本重建）。它只证明「本地文件未被局部改写/裁剪」，不抗有写权限者的整链+head 重算，也不抗整体删除（见本文「安全账本」与 Known limitations）。

### 从源码开发

```bash
bun run test          # 全量测试（并行隔离）
bun run test:coverage # CI 门禁：串行 + 覆盖率下限
bun run test:serial   # 单进程隔离（排障）
bun run typecheck     # src/tests/scripts/client 全覆盖
bun run lint          # biome lint（格式化器有意禁用）
bun run build         # tsc → dist/ + esbuild → lib/client.js
bun run pack:check    # 构建 + tarball 白名单门禁
bun run eval:lexical  # 确定性检索/安全基线（v1）
bun run eval:retrieval      # v1 harness 全量（retrieval/legacy/extraction 指标 + baseline 回归）
bun run eval:retrieval:v2   # 真实数据 fixture（evals/quality/v2）
bun run eval:collect verify # v2 fixture 隐私/consent/provenance + 离线 rebuild 一致性
```

详细设计原则与提交规范见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## DSH 集成面

### Why a single DSH-native package

DSH plugins are Cordis modules with a package manifest and profile patch. Since the single-host convergence the engine is no longer host-agnostic middleware: it consumes the host's `ctx.llm` route directly, so core and plugin share one package, one release cadence, and one issue tracker. The model-channel abstraction (`LlmChannel` in `src/core/channel.ts`) is the only seam between the pipeline and the host, and the DSH plugin implements it over `ctx.llm`.

### What it integrates

- `session/created`, `session/event`, `session/flush`, and `session/disposed` map to the durable Memcurio session lifecycle.
- `agent/pre-step` injects the memory summary once per context window — the session's first step, and again after a compaction re-arms it. Steady-state turns inject nothing (codex parity: memory is a window snapshot, not per-turn recall) and the model searches through the memory tools. Extraction evidence admits only user-authored messages and assistant turns, so injected memory and machine messages can never feed back into itself.
- Successful compactions (and model-free `compaction/prune` events) prune the evidence parts their `shadowedSeqs` cover, keeping the bounded evidence window focused on the live surface. Only seqs that actually carried evidence are tagged for the bridge; tool-result/annotation prunes are not reported as memory-evidence prunes.
- `tools/result` records successful filesystem and shell reads as usage telemetry (relative operands are resolved against the session workdir first); the native `memory_cite` call registers the memory entries and rollout ids a reply relied on (audited as `integration.cite`), so rollouts the model cites without searching still count. Assistant text is never parsed for telemetry.
- Seven native tools are registered: `memory_search`, `memory_list`, `memory_read`, `memory_remember`, `memory_status`, `memory_context`, and `memory_cite`.
- Phase-1 extraction and Phase-2 consolidation reuse DSH's `ctx.llm` route. Phase 1 is one **native tool-calling** turn: the model calls `save_extraction` (payload) or `skip_extraction` (no-op), and no text protocol is parsed. Phase 2 is a **native tool-calling** agent loop: `list_files` / `read_file` / `write_file` / `finish` schemas are forwarded through the provider's tools field, tool results travel back as correlated tool-result messages, and the provider's reasoning content is replayed on each assistant turn (thinking-mode APIs reject a tool-call message that lost its reasoning_content). A host channel without a native tool-calling turn reports the run as incomplete and the deterministic rule provider takes over — there is no JSON-in-prose fallback. The latest `request/header` route is used unless `provider` and `model` are pinned in the `memcurio` entry config (resolved live from its volatile references).
- Automatic Phase-2 consolidation (codex-style) is **demand-driven**: `turn/end` and the first live session of a store (bootstrap) call `maybeConsolidate`; the dormant-store sweep drains Phase-1 work only and no detached retry timer exists, so an idle process issues no model calls. It is store-scoped: neither the session-retire abort nor the 30s retire budget schedules or cancels it. Its inputs (`raw_memories.md` + rollout summaries) are synced to disk before the provider runs, so the agent and provenance validation share one view; the workspace diff is exposed to the agent as the virtual `phase2_workspace_diff.md` index (never inlined into the prompt): artifact bodies (raw memories, rollout summaries) stay on disk for budgeted paged reads while editable documents keep their inline diff, and the index is capped at min(4 MiB, the per-run read budget minus the reserved share) so it is always fully readable. A failed model run commits nothing and writes a 1h `retry_at`; the next user-activity trigger retries. Host/caller aborts are recorded as `consolidate.auto_aborted` and never arm the backoff; the deterministic rule provider runs only when no model route is available. The per-call 120s cap is gone: the host idle watchdog bounds a stalled stream and a 30-minute `consolidateRunBudgetMs` bounds one run.
- The first live session of a store now also runs one demand-driven Phase-2 trigger (bootstrap) after the recovery drain, so the store's retention prune and first consolidation happen at session start — the same point codex's startup pipeline runs. Host/caller aborts (`session retired`, plugin unload) are recorded as `consolidate.auto_aborted` and never arm the failure backoff; a missing model route is a waiting state (`consolidate.auto_unavailable`), not a failure. Worker calls carry no plugin wall clock: liveness comes from the host idle watchdog (pi-ai default 300 s, route-configurable) and the per-run `consolidateRunBudgetMs`; the extraction job lease is renewed while a call streams.
- Operator revive: dead-lettered extraction jobs can be requeued through the `@memcurio/dsh-plugin/api` entry (`integrationRequeueDeadExtractions(root, jobId?)`), which audits `extract.requeued`; the plugin itself never revives them automatically.
- **Consolidation pause and manual reset.** Three consecutive failed autonomous runs with no newer input pause the automatic trigger and audit `consolidate.auto_exhausted` once (the counter lives in the store meta as `consolidation_auto_attempts`; a note or stage row created **after** the last failure resets it). While paused, the run itself writes nothing: the store keeps serving its last good summary (the retention prune and the Phase-1 drain are independent of it). A pause is bounded: after six hours one probe is allowed (`consolidate.auto_reprobe`), so a manual repair or a new build recovers without touching the store. To resume immediately, fix the cause (the audit row names it) and delete `consolidation_auto_attempts`, `consolidation_auto_failed`, `consolidation_auto_retry_at`, `consolidation_auto_kind` and `consolidation_auto_exhausted` from `index.sqlite`'s `meta` table; the next user-activity trigger still has to clear the normal 6h success cooldown and any `retry_at` deadline. `consolidation()` and `integrationStatus` expose `paused`.
- Per-store recovery drains run for the first live session of a store and, independently, a bounded periodic sweep drains dormant stores once a worker route is known — so crash recovery covers every workspace, not only the one that happens to open a session. Sessions restored from disk replay their event log — including `tool/call` + `tool/result` telemetry — so pre-restart activity is not lost.

### Storage isolation

The default `scope: workspace` derives an opaque SHA-256 key from the absolute working directory and stores data under:

```text
<DSH home>/memcurio/dsh/<16-hex-workspace-key>/
```

This prevents two DSH Web workspaces from sharing memories accidentally. Set `scope: global` only when deliberate cross-project memory is desired. `root` changes the base directory; `MEMCURIO_ROOT` remains the environment fallback.

A session without a `header.cwd` (the field is optional in DSH) never falls back to the daemon process cwd — that would silently share memory across workspaces that happen to share a cwd. Instead it deterministically uses `<DSH home>/memcurio/dsh/no-cwd/` and logs a warning so the degraded isolation is visible.

### Store lifecycle (dormant sweep + reclamation)

A store publishes its dirty token (state/activity) after every checkpoint transaction commits, and state/swept records the token the last drain settled. The dormant sweep reads the three token files (activity, swept, activity-failed) and opens a store only when they disagree, so a settled store is never opened again; a failed token write leaves state/activity-failed, which keeps the store dirty until a later empty drain clears it. Every plugin start performs one bounded full pass (8 stores per tick) that ignores the tokens, once a worker route is known and excluding stores owned by live sessions and bootstrapped roots; a permanently blocked job keeps the store dirty and the pass revisits it until the queue is drained. The sweep never consolidates: Phase 2 stays demand-driven (turn/end, store bootstrap). Reclamation runs on a 6-hour timer and once 60 seconds after apply. The boot pass is skipped when both switches are off and no trash/ directory exists; when it runs it reclaims expired trash and, if enabled, may also quarantine. The operator API exposes a read-only plan, a restore and the lifecycle audit; audit.jsonl rotates at 1 MiB to audit.jsonl.1. Turning the two reclamation switches off stops new isolation but does not freeze trash that is already past storeTrashDays. A queue that has not written its token for seven days no longer blocks an orphan's reclamation. The empty-store tier ignores whether the workspace path still exists by design, but live sessions, session leases and unsettled tokens still block it.

A second, cheaper tier reclaims stores that never produced any memory content (no document, rollout summary or ad-hoc note, no staged rows) once storeEmptyStoreHours is set (default 3; 0 = off). Reclamation is on by default (storeRetentionDays: 0.5 = 12h; 0 = off); storeGcScope defaults to all and dsh-home narrows the orphan tier to <DSH home>/worktrees. Stores whose workspace has an explicit workspaceOverrides entry with enabled:false are added to the GC protected roots, so neither the orphan nor the empty tier automatically reclaims them; remove the explicit override or delete the store explicitly to reclaim the space. Removing a workspace from DSH's workspace registry does not delete the folder or the memcurio store; deleting the folder makes the store an orphan subject to the rules above. When enabled, a store is quarantined only if its recorded workspace path (raw and canonical spelling) is gone, its last activity is older than the threshold, it lives under the selected scope (all by default; dsh-home restricts the orphan tier to <DSH home>/worktrees/**), its tokens are settled, and a live transaction confirms extractionPendingCount() == 0 with no consolidation lease. Quarantine renames the store into <base>/dsh/.trash/ (restorable for storeTrashDays), writes a per-key tombstone, and audits the move; a post-rename re-check rolls the move back if a job appeared in the meantime. Orphan moves require two independent passes (a one-hour confirmation marker), a fresh session lease written by any process blocks the move, and a restore conflict keeps its data for twice the trash window before expiring. Adopting a workspace whose store was quarantined restores it from the trash instead of starting empty.

### Restore（MEMORY.md / memory_summary.md 回退，仅运维）

`.baseline` 只服务整合 diff，**不是备份**。回退来源是 store 内 `state/history/`（0.0.15 起）：每个删除/覆盖 `MEMORY.md`、`memory_summary.md` 的写者（restore 自己、整合提交、hard purge）在破坏性写前留档一条 `<origin>-<ts>-<rel>`（origin = `restore` | `consolidate` | `purge`），每个文档环形保留 5 份（restore 在裁剪时会保护本次回退的源条目，可能短暂多 1 份）；history 写入失败是 fail-soft（审计 `history.failed`，不阻断提交）。restore 是运维动作，**不是** purge 的撤销：硬 purge 掉的证据不能通过 `MEMORY.md` 回退复活——回退一份引用已删证据的旧手册会被 provenance 阻断（`provenance-blocked`，有意）；但 `memory_summary.md` 不做 provenance 校验，回退 `origin=purge` 的 summary 条目可能把摘要里的 purge 内容写回（见 Known limitations）。

入口是**源码检出（git checkout）**里的 bun 脚本——发布 tarball 只含 `dist/`、`lib/` 等 allowlist 文件，不含 `scripts/` 与 `src/`，装好的 profile 里没有这个脚本；不新增 bin、不注册模型工具：

```bash
bun scripts/memcurio-restore.ts list  --root <store> [--rel MEMORY.md] [--json]
bun scripts/memcurio-restore.ts plan  --root <store> --rel MEMORY.md [--source latest|<entry>] [--json]
bun scripts/memcurio-restore.ts apply --root <store> --rel memory_summary.md --source <entry> \
    --confirm <sha12> [--dry-run] [--allow-degraded] [--allow-unsafe] [--actor ops] [--json]
# 冲突泊位（state/conflicts/<id>/）的 operator 收敛入口：
bun scripts/memcurio-restore.ts conflicts list --root <store> [--json]
bun scripts/memcurio-restore.ts conflicts resolve --root <store> --id <bundle-id> \
    --resolution rollback-to-before|accept-current [--actor ops] [--json]
# ad-hoc note 的来源/撤销（B7）：列出全部 note（含 applied/revoked），撤销一个从未应用的 note
bun scripts/memcurio-restore.ts notes list --root <store> [--json]
bun scripts/memcurio-restore.ts notes revoke --root <store> --id <note-id> [--reason ops] [--actor ops]
# 配额回收（B7 follow-up）：只删「revoked_at 早于 N 天且 never-applied」的 note 行+文件；必填 --confirm
bun scripts/memcurio-restore.ts notes compact --root <store> --revoked-before <days> --confirm [--actor ops] [--json]
# 安全账本（G4）：整链 + head 检查点校验（发现时 exit 1；usage error exit 2）；新→旧列出事件
bun scripts/memcurio-restore.ts security verify --root <store> [--json]
# 显式重建 head（R5 P2-1）：链坏/完整非法行拒绝；否则先补/截残尾（每条记 security.repaired）再按账本重建 head；无 --confirm 为 usage error
bun scripts/memcurio-restore.ts security verify --root <store> --repair-head --confirm [--actor ops] [--json]
bun scripts/memcurio-restore.ts security list --root <store> [--limit <n>] [--action <action|prefix.*>] [--json]
# 硬 purge（隐私删除，唯一生产入口）：stage 行/artifact/派生 FTS+block/会话+jobs/审计/Markdown 引用；必填 --rollout-key + --confirm
bun scripts/memcurio-restore.ts purge --root <store> --rollout-key <host|session> [--export <path>]... --confirm [--actor ops] [--json]
```

**本地信任边界（重要）**：这个 CLI 不是认证过的运维通道，就是源码树里的普通 `bun` 脚本——任何能写 store 的本地进程（包括被宿主允许执行 bash、且对 store 有写权限的模型会话）都能运行它。`state/history/` 条目身份只按文件名识别（无 HMAC），`--actor` 由调用者自报（默认 `operator`），所以审计行证明「发生了什么」，不证明「谁授权的」；restore/purge 等安全动作另镜像到 `state/security` 哈希链（同样不是 HMAC，见「安全账本」）。把宿主/沙箱的 store 写权限当作这条运维面的真实边界。

`notes list` 每行输出 id/kind/applied/revoked/file/session/origin（`--json` 输出原始 JSON，含 `fileExists`/`fileBytes`）；`notes revoke` 只写 tombstone（`revoked_at`）：行与文件保留、永远不再合并/采纳；`applied` 的 note 拒绝撤销（exit 1，提示走 forget/purge），合法撤销/被拒尝试分别审计 `notes.revoked` / `notes.revoke_rejected` 并镜像到 security ledger。
`purge` 是 hard purge 的唯一生产入口（0.0.17 起）：`--rollout-key` 必填，`--confirm` 必填（不可逆隐私删除），`--export` 可重复；store root 必须存在且带 `index.sqlite`（错路径不会创建空店）。它删 stage 行/artifact、派生 FTS+block、会话/jobs、审计引用与被引用 Markdown，先对历史环留档，COMMIT 后把 `purge.hard` 镜像进账本（detail 只含计数 + 自报 actor，不含被删 key）；`--json` 输出 `PurgeResult`，成功 exit 0，无该 stage 行 exit 1，usage error exit 2。
`notes compact` 是 notes 配额（512 个 .md / 8MiB）打满后的产品内回收入口：只回收「`revoked_at` 严格早于 now-N 天且 `applied=0`」的墓碑，先删文件再删行（文件已缺失的行照删、计 0 字节；文件是目录/符号链接逃逸/无法安全删除时保留行与文件，retained 计数）；applied（已合并记忆）与 pending（仍待整合）永不触碰，行删除在事务内再按同样条件守卫，删除数与 `notes.compacted` audit 同事务。`--revoked-before` 必填（0..1000000 整天，0 = 所有 revoked note）；缺 `--revoked-before`/`--confirm`、非法天数、把该 flag 用在其它子命令都是 usage error（exit 2），成功（含 0 删除）exit 0；deleted>0 时另外镜像 security ledger 的 `notes.compacted`（actor 入 detail，fail-soft，写不进不改变已完成的回收）。
`conflicts list` / `notes list` 与 security 命令一样先做 root 守卫（不存在/不是目录 exit 2，不可读 exit 1），不会把错路径读成空结果。`conflicts list` 输出每个泊位的 `{ id, path, blocking, reason?, at? }`；`conflicts resolve` 由 DB marker 决定合法方向（未提交的 generation 只能 `rollback-to-before`，已提交的只能 `accept-current`，反向会被拒绝而不是静默损坏），只重写仍在预期侧的 target（手改 target 保留并计入 `kept`），成功删 bundle、刷新降级标记并审计 `recovery.conflict_resolved`；语义等价于 `api.integrationResolveConflict`。`clearRecoveryConflict` 已从 `api.ts` 导出面移除（它只删 bundle 不回滚，core 标 `@internal`，仅供 fixture 清理）；唯一入口是 `conflicts resolve` / `api.integrationResolveConflict`。

- `--root` 省略时用 `MEMCURIO_ROOT` / `~/.memcurio`；plan 打印当前文件 sha256 前 12 位作为 `confirm` 与 provenance 结论；apply 必须回传同一个 confirm。plan 之后文件被手改/整合改写 → `cas-mismatch`（TOCTOU 拒绝），重新 plan 即可。
- apply 全程在 store 的 workspace write lease 内：先拒绝未完成的 generation/recovery marker/`state/conflicts/` 冲突（`pending-generation`/`conflict-pending`），再在 lease 内重算 provenance（citation 指向已删/墓碑 rollout → `provenance-blocked`；文件存在但无 stage 行的 degraded 历史需 `--allow-degraded`）。
- 成功时先把当前文件快照进 `state/history/`（origin=restore，可再次回退），再原子写 + 回读 sha256 校验；回读/写后 provenance 失败会用快照原路写回。审计：`restore.applied`（或 `restore.applied_unsafe`）/ `restore.dry_run` / `restore.refused` / `restore.rollback`（actor 入 detail）。
- `--dry-run` 走同一 lease 与全部检查但不写文件、不留档、不推进任何状态，只写 `restore.dry_run` 审计。
- **注入门**：history 源内容命中注入扫描时 `apply` 默认拒绝（`RestoreError.code = "injection-blocked"`，审计 `restore.refused`）；只有显式 `--allow-unsafe` 才写入，审计动作记为 `restore.applied_unsafe`。`--allow-unsafe` 只放宽注入扫描，不放宽 provenance/CAS/confirm/lease；只有 `apply` 接受该 flag（其它子命令按 usage error 拒绝）。`--dry-run` 不拒绝（不写盘），只在 `restore.dry_run` 的 detail 带 `unsafe=1`；`plan` 只把注入命中作为 warning 报告。
- 限制：只覆盖两个文档（rollout summaries/skills 不在此面）；history 环只含写者实际改动前的版本（restore / 整合提交 / hard purge），rollout 证据的删除副本在 `state/pruned` + `prune_ledger`，不在 history；符号链接的 history 目录/条目一律拒绝；恢复后 `.baseline` 故意不推进，下一次整合把恢复内容当手动编辑重新折入（不会覆盖恢复结果）。
- 回退一次坏整合/硬 purge：先 `list` 找 `origin=consolidate` 或 `origin=purge` 的条目，再 `plan`/`apply`（若旧手册引用已删证据，plan 会 `provenance-blocked`——这是有意的安全语义，不要用 `--allow-degraded` 绕过）。

### 安全账本（state/security）

SQLite `audit` 表只保留最新 20k 行（读流量会把旧行挤出），所以必须长期留存的安全决策另写一份按月追加、哈希链接的 JSONL：

```text
<store>/state/security/ledger-<yyyy-mm>.jsonl   # 每行一个事件；同目录 .append.lock 串行化跨进程追加
<store>/state/security-head.json                # head 检查点（最新 seq/hash + 总 count + updatedAt；0600）
```

- **事件形状**：`{v:1, seq, at, action, ns, detail, prevHash, hash}`；`hash = sha256(prevHash + "\n" + v + "\n" + seq + "\n" + at + "\n" + action + "\n" + ns + "\n" + detail)`；`seq` 跨月连续，`prevHash` 链接前一条（首条链接 64 个 0），改写/删除中间事件都会在校验时暴露。字段先脱敏、去掉换行/控制符并截断（action 120 / ns 200 / detail 600）。
- **动作表（14）**：`security.repaired`（残尾修复）、`security.head_mismatch`（head 与账本不一致、被重算前的证据）、`restore.applied` / `restore.applied_unsafe` / `restore.refused` / `restore.rollback` / `restore.rollback_failed`、`recovery.conflict_resolved`、`purge.hard`、`write.approval`、`history.failed`、`notes.revoked`、`notes.revoke_rejected`、`notes.compacted`（过期 revoked 墓碑的配额回收）；`security.*` 保留给账本自身状态。
- **锁**：`.append.lock` 复用 workspace 文件锁的 `pid|timestamp` holder；死 pid 立即回收，活 holder 不会因 15s mtime 被抢，release 只删仍带本进程 token 的锁（避免抢锁者互相 unlink）。
- **fail-soft**：只读 store、抢不到 `.append.lock`、`state/` 围栏失败、账本文件不可读时事件直接丢弃（返回 `undefined`），绝不让 purge/restore/note 写失败或回滚；事件写入是 `O_APPEND` + `fsync`。崩溃在「写事件」与「写换行」之间留下的残尾，由下一次 append 或 `security verify --repair-head --confirm` 持锁时按三态处理：完整合法且链上自洽 → 只补一个换行（事件保留，记 `dropped=0B`）；完整 JSON 但非法 → 视为篡改，append 丢弃本次事件、repair 拒绝，二者都零字节写；不是完整 JSON 的半行 → 截到最后一个换行并记 dropped 字节。处理的残尾会先写 `security.repaired` 证据（append 自身写入失败时按 fail-soft 丢弃本次事件，不保证证据落地）；完整但非法的行**绝不重写**（可能是篡改，留给校验报告）。
- **head 检查点**：`{version:1, seq, hash, count, updatedAt}`，由 append 在同一把锁内、事件行 fsync **之后**原子替换（0600）；写失败 fail-soft（事件仍在，verify 报 `head-behind`/`head-missing`，下一次 append 重算或显式 `--repair-head` 重建）。它的作用是让「链本身仍自洽、但尾部被裁掉/最新月文件被删」可见。
- **校验语义**：`api.verifySecurityLedger(root)` 返回 `{ ok, count, files, last, errors, checkpoint }`；`ok` **只判链**（hash/prevHash/连续 seq，短链仍可能 ok），`checkpoint = {present, ok, reason?, expected, actual, error?}` 判 head，`reason` 有 7 种：`head-missing`（账本非空但无 head）、`head-invalid`（不可读/非 JSON/形状非法）、`head-behind`（账本严格领先 head：崩溃窗口，可恢复）、`count-mismatch`（事件数不一致：删月/裁掉完整尾行）、`hash-mismatch`（count/seq 相同但尾 hash 不同：尾改写）、`seq-mismatch`（count 相同但尾 seq 不同）、`unreadable`（账本目录不可读）；`expected`/`actual` 各带 `{seq, hash, count}`。`api.securityLedgerSummary(root)` 返回 count/last/chainOk/**checkpointOk**/**bytes**/files（`memory_status.securityLedger` 同源）；`api.securityLedgerHead(root)` 返回 head 原文；`api.listSecurityEvents(root, { limit, action })` 新→旧（`action` 支持 `restore.*` 前缀）。
- **CLI**：`bun scripts/memcurio-restore.ts security verify --root <store> [--json]`（链或 head 任一失败 exit 1；干净 exit 0；usage error exit 2；`--json` 原样输出 `SecurityLedgerVerification`（失败时含 `tails` 残尾分类，纯崩溃残尾提示 `--repair-head --confirm` 而不是「疑似篡改」））；`security verify --root <store> --repair-head --confirm [--actor ops] [--json]`（显式重建 head，`--json` 输出 `SecurityLedgerHeadRepairResult`（含 `tornTails`）；链坏或完整非法行 exit 1 且零字节写；只要残尾已被改过（补换行/截断），结果就带 `tornTails`；若证据行也未锚定（append/head 写失败且 `event` 为 null），CLI 输出「ledger already changed, evidence NOT anchored / do not retry」，证据行已锚定只是 head 未重建时则提示「head not rebuilt + 事件已锚定、勿重复」——两类都不说 nothing written（真正一字节未写时才说 nothing written）；修复成功或无需修复 exit 0；缺 `--confirm`、`--repair-head` 用于非 verify、`--confirm` 用于非 repair 的 verify 都是 usage error 2；`--dry-run` 只属于 apply，其它命令带 `--dry-run` 也是 usage error 2）；`security list --root <store> [--limit <n>] [--action <action|prefix.*>] [--json]`（新→旧，exit 0；整份账本零可解析事件时 exit 1，不把替换/损坏账本读成空账本）。`--limit`/`--action` 只属于 `security list`（用在 verify 上是 usage error 2）；`--confirm` 只属于 apply 或 `security verify --repair-head`，其余命令带 `--confirm`（裸或带值）均为 usage error 2。**root 守卫**：`security verify|list`（含 repair）先检查 `--root`——不存在/不是目录 → exit 2，存在但不可读 → exit 1（fail-soft 的账本读取器不会把错误路径读成健康空账本）。与 restore 一样：源码检出内运行、本地信任边界（tarball 不含 `scripts/`）。
- **修复语义**：静默路径不变——可证明的崩溃窗口（`head-behind`）与「没有 head」的首次/升级场景由下一次 append 重算；其余 head 不一致（`head-invalid`/`count|hash|seq-mismatch`）先在账本追加 `security.head_mismatch`（detail 带 reason/expected/actual），再按账本重算 head —— 一次无关的安全事件不会把篡改洗成健康。需要立刻收敛时用显式 `security verify --repair-head --confirm`：同一 append 锁内先验链，**链坏或末尾完整非法行拒绝**（账本与 head 一字节不写，不把链坏/篡改洗成健康头）；否则先按三态处理残尾（完整合法只缺换行 → 补换行、事件保留；半行 → 截断记 dropped），每个改动过的残尾各记一条 `security.repaired`（ns=账本文件名，detail 带 action/dropped）；**head 一致且无残尾时幂等 no-op**；head 不一致时再追加 `security.repaired`（detail 带 reason + prev/expected/actual + actor）并按账本文件重建 head（count 从磁盘重算）。空账本以零 head（`seq 0` / genesis / `count 0`）为基线。失败时返回 `ok:false`：`tornTails` 仍列出已改动的残尾，`after:null` 只表示 head 未重建（不表示账本未变）。修复**不修完整账本行**：完整但 hash/prevHash/seq 错的行仍只由 verify 报告，绝不重写。
- **轮转/备份**：月度文件只增不删、没有大小上限；**不要单独删除/移走旧月文件**（会让 `seq` 不连续 + `count` 与 head 不一致，`security verify` 判失败）。外送=复制；确需归档时把整个 `state/security/` 连同 `state/security-head.json` 一起移走（等价于从空账本重新开始）。备份/迁移必须同时带这两个路径。
- **信任边界（重要）**：head 与账本同受 store 写权限约束，不是 HMAC、也没有 store 外的锚点——能重写账本的本地写者同样能改/删 head。删掉单个文件（只删 head / 只删某月 / 裁尾）会报对应 checkpoint 原因；把 `state/security/` 与 `state/security-head.json` **一起**删掉后，verify 会把 store 当作「从未写过账本」的健康空账本（`present:false`、`ok:true`），本地无法检测，只有外送/外部锚定才能防整体删除。
- **限制**：`SECURITY_EVENT_ACTIONS` 之外的诊断动作（`warn.promptware` / `recovery.*` / `store_gc` / `adapter.static_context_degraded` 等）仍只在有界 audit 表。

### 修剪归档（state/pruned）与备份口径

删除是两阶段的：整合提交事务只把待删文件登记进 `prune_outbox`，COMMIT 之后才逐个复制到 `state/pruned/<stamp>/<rel>`、unlink、并写 `prune_ledger`（bytes + archiveRel，幂等）。因此：

- **备份/迁移一个 store 时，除 `memory/`、`index.sqlite`、`config.json` 外，还要带上 `state/pruned/`**（唯一可恢复的删除副本）、`state/history/`（文档回退环）、`state/snap/`（v11→v12 迁移前整库快照，降级/重升级的唯一回滚镜像）、`state/security/`（哈希链安全账本，属于 append-only 证据）与 `state/security-head.json`（账本 head 检查点，负责发现尾裁剪/删月；丢它会让 `security verify` 报 head-missing）。只复制 `memory/` 会丢掉这些可恢复/可审计副本；`state/consolidation/`、`state/conflicts/`、`state/recovery_pending.json`、`state/migration.lock`、`state/security/.append.lock` 属于运行中状态，停机备份时可不带，带上的话恢复后按 pending/锁处理（读面先降级、下一次 run 恢复）。
- 归档按保留期清理（`resourceRetentionDays`，最少 1 天）；`prune_ledger` 有 2 万行上限的自动裁剪。清理归档不会影响记忆正文，只失去该批删除的副本。
- 崩溃/失败时 outbox 行保留，下一次 run 开头自动 drain（审计 `prune.recovered`/`prune.done`/`prune.failed`）；不会出现「行已删、文件还在」的无声泄漏。
- 冲突泊位 `state/conflicts/<id>/` 携带完整快照，收敛前不要手工删目录（会失去可恢复的 before 侧）。

### Known limitations

- The entry-side retention prune runs after the crash-recovery gate **and inside the workspace write lease**: when another process holds the lease the round's prune is skipped (audited once) instead of running unlocked, so a cross-process generation can no longer race the destructively pruned evidence set.
- **Size bounds:** model-facing reads/writes keep the 1 MiB policy cap; a hand-edited >1 MiB managed document is served by the lenient reader (8 MiB scan window; a request past it returns an empty `scanCapped` page, never a false "exceeds file length"), while operator snapshot/restore/purge/history use the 64 MiB snapshot bound so privacy deletion and revert are not blocked by a large hand edit.
- `memcurio-restore plan` does not write workspace/history/audit rows, but it opens the store database through the normal read path, so a first-ever plan on a store without `index.sqlite` can create/migrate the file (run `list`/`plan` on a copy if a byte-level read-only check is required).
- DSH exposes no compaction-prompt injection seam, so DSH compaction summaries are produced without memcurio context; the plugin consumes the summary as evidence instead.
- The worker model route follows the session's own log — the last route event in order (`model/selection`, or the last applied `request/header`) — or the pinned `provider`/`model`; `AgentOptions` only seed a route when the session has none yet, so the deployment default (`deepseek-official`) never overrides the model the session actually runs. In multi-tenant gateway deployments the session owner can steer the worker's model route (evidence is redacted before it leaves).
- `memory_summary.md` restores have no provenance check: only `MEMORY.md` citations are validated against surviving/tombstoned rollouts, so restoring an `origin=purge` summary entry can reintroduce summary text a hard purge removed. `state/history/` and `state/pruned/` are retention-bounded copies, not an erasable-delete guarantee; for an irreversible purge, delete the matching history/pruned entries (and the summary rows) as well. A hard purge itself now also removes the `state/snap/pre-v12-*` migration snapshots (full copies of the old index that can still contain the purged rows) and keeps every snapshot owner-only (0600).
- The SQLite `audit` table is bounded evidence, not a tamper-evident ledger: automatic pruning keeps the newest 20,000 rows and `memory_read` writes an `integration.read` row per call, so heavy read traffic can evict older `restore.*`/`purge.*`/`recovery.*`/`write.approval` rows. The security-relevant actions are mirrored into `state/security/ledger-<yyyy-mm>.jsonl` (append-only sha256 chain with contiguous seq), but that chain is **not HMAC-anchored outside the store**: a local writer who can rewrite the whole directory can recompute it, and the monthly files have no size cap (rotate/ship them yourself). Actions outside `SECURITY_EVENT_ACTIONS` (`warn.promptware`, `recovery.*`, `store_gc`, `adapter.static_context_degraded`) remain in the bounded table only. The lifecycle `dsh/.gc/audit.jsonl` is only rotated one generation (1 MiB). Treat all of these as operational diagnostics; ship rows to an external sink if durable evidence is required.
- The security ledger's head checkpoint (`state/security-head.json`) lives inside the same store and is only as trustworthy as store write access: a writer who can rewrite the ledger can rewrite the head too, and deleting both `state/security/` and the head file makes `security verify` report a healthy never-written ledger. The explicit repair path (`security verify --repair-head --confirm`) does not change that boundary: it only aligns the head with the ledger files that still exist — it cannot recover deleted events, never rewrites a ledger line, and cannot detect a wholesale deletion (a deleted ledger+head pair still compares as the healthy zero-head state, so the repair is a no-op). An explicit repair can restore the missing trailing newline of a complete crash-torn event or truncate an incomplete crash artifact, but it never rewrites a complete ledger line: a complete-but-invalid line is still reported, not repaired; export the ledger to an external sink if you need evidence against a writer with store access.

### Settings integration

The settings contract has its own document: [settings.md](settings.md) — namespace identity, volatile field set, persistence target, per-key apply timing and the verification matrix. Operationally: the browser-side Settings panel (settings.section slot) **ships with this package** (`dsh.client` + `lib/client.js`), together with the memory visibility surfaces (the host-rendered context-injection row, the system-prompt guide row, injection/write toasts, seven keyed `memory_*` tool rows) served over the same-origin `/memcurio` snapshot/SSE route. The session header deliberately carries no memcurio surface: the injection-indicator component stays unregistered for the future workbench status surface. Real-Web rendering, slot governance and the route's token/session binding are still S0 verification items.

### Settings coupling and profile requirements

A hand-edited profile patch with a malformed route, budget or scope fails config resolution, so the plugin does not mount at all — a loud boot failure, unlike a settings-less profile, which simply has no configuration page. Fix the patch (or clear the entry's config) and reload. A lone provider/model half is refused by the resolution guard before the config editor persists it.

Settings integration is optional (the upstream 0.1.7 pattern): the plugin does not inject `settings`, so a profile without the service (`dsh-sdk-minimal`) keeps the full memory runtime, and unloading/remounting the settings provider no longer restarts memcurio. When the service resolves, the plugin registers the auto-page-off policy for its own panel (pattern and owner fiber: [settings.md](settings.md)) and listens for `settings/document-updated` on its own namespace to refresh the bridge and warn about the two delayed knobs.

### Profile smoke probe

The legacy manual probe `scripts/probe-dsh-profile.sh` packs the committed tree (`bun pm pack --ignore-scripts`) and installs that tarball into an isolated DSH profile; it asserts that (a) the packaged entry imports from the profile, and (b) the composed tree (`dsh --profile … --dump-config`) carries the `memcurio` row with its inject list and config. The CI matrix below supersedes it for release decisions.

`scripts/probe-compat.ts` is the version matrix used by CI and the release gate. For one host version it installs the CLI, materializes a `web` profile, packs this package, runs the real `dsh plugin add` gate against it, materializes the host bundles with bun (the gate itself forwards to pnpm; bun's flat tree is node-resolvable, but the matrix does not boot a pnpm-hoisted tree — recorded as a todo), composes the tree, boots the web host under Node and asserts the surface: root 200; `/memcurio/snapshot` 403 with a bogus token **and no session cookie** (the plugin registers the route with `auth: "anonymous"`; DSH >= 0.2.3-alpha.2 defaults `WebRoute.auth` to `required`, so a 401/503 here proves the host admission layer intercepted instead of the plugin's token gate) and the plugin's `forbidden` body; HEAD 405 (route-specific method guard); a **valid token read from the boot payload** reaches the dispatcher and returns 404 `unknown-session`; the revisioned client bundle link in the boot payload fetches 200 and contains the client code; an unknown `/memcurio-*` path returns 404. `--all` runs every `SUPPORTED_HOSTS` entry (`0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5` and `0.2.3-alpha.2`) and `--clean` removes each successful work directory. `--work` is confined to `.dsh-tmp` or the OS temporary directory. Booting the web app requires a real Node.js runtime: under bun even the plugin-free baseline fails to activate the web app's loader entries.

### Profile-plane facts

In a composed `web`-family profile the root plane provides the services this plugin injects — `llm` (`@deepseek-ai/dsh-llm`), `tools` (`@deepseek-ai/dsh-tools`), its executor (`@deepseek-ai/dsh-tool-executor-native`, mounted by `dsh-base` next to the registry) and `session` (`@deepseek-ai/dsh-session`), plus the optional settings surface (`@deepseek-ai/dsh-settings` with its config editor), while the web-app layer merely disables concrete entries (`tool-bash`, `tool-pwsh`, `tool-jobs`, `tool-fs`, `tool-fs-search`, `agent-instructions`, `skill-*`). Consequences: a root-plane insert row (this package's `cordis.patch.yml`) is the right mounting point, and because the built-in fs tools are disabled in the web profile, read-hit telemetry comes from this plugin's own `memory_read`/`memory_search` tools.

### Validation boundary

Local suites cover strict TypeScript compilation against the published DSH `0.2.3-alpha.2` devDependency packages (plugin sources and tests), deterministic workspace isolation (including the no-cwd fallback), lifecycle and compaction regressions, event-lane/worker-lane queue behavior (model work never blocks pre-step or flush; retire drains pending extractions under a bounded budget while store-scoped Phase 2 keeps running, aborts in-flight extraction calls and disposes the adapter so retry timers cannot burn dead-letter attempts), automatic Phase-2 triggering, citation and native read-tool usage telemetry, seed replay (tool telemetry rebuild), and the public integration read/write surface (including the injection gate on memory reads). The usage-telemetry preset is pinned to the DSH built-in tool names (`read`/`grep`/`glob`/`bash`/`pwsh`). The suite runs on a test host that mounts the tool registry and its native executor together, mirroring `dsh-base`; `tests/support/host.ts` is the single composition point. Tool calls execute through that executor (`executeOne()` wraps the batch API). A separate compatibility matrix installs the packed tarball into an isolated profile for each `SUPPORTED_HOSTS` entry (`0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5`, `0.2.3-alpha.2`), composes the bundle, boots the web host and asserts the mounted surface (forbidden body, HEAD 405, valid-token snapshot dispatch, served client bundle, unknown route 404). Not covered as an automated suite: a full application turn against a live model. DSH is itself a developer preview, so peer versions and event schemas must be rechecked on every DSH upgrade.

The `0.2.0-rc.1` alignment was verified statically against the published packages and the frontend bundle: every audited `lib/` file is byte-identical to `0.1.7-rc.2` except the `dsh-session` repair refactor and a `dsh-commands` event-map member reorder, the client bundles are byte-identical, the platform seed table is unchanged, and the runtime compatibility gate accepts the aligned `^0.2.0-rc.1` peers on 0.2.x while rejecting them on 0.1.x. The 0.2.0 line is booted by the compatibility matrix (`0.2.0-rc.1`).

The `0.2.1-rc.2` line removes `ConfigFormSnapshot.mode` (0.2.1-alpha.3: process-local settings ended once every authenticated browser synced through the Host document) and renames `evaluatePluginCompatibility`'s rejection payload from `peers` to `requirements` (0.2.1-alpha.4). The plugin mirrors the removed field as an optional legacy signal, so the `0.2.0` line keeps reporting a remote browser as read-only rather than unexposed, and the compatibility test defensively accepts either diagnostic shape (`peers` or `requirements`). Every symbol the plugin imports is unchanged (the session format version stays 4); `dsh-tools` dropped `'both'` from its published `ToolPresentationMode` and `dsh-llm` dropped its INVARIANT handling, neither of which the plugin uses. `@deepseek-ai/dsh-invariants` is not published on the 0.2.1 line and was only ever a devDependency.

The `0.2.2-alpha.2` line moves tool execution out of `dsh-tools` into an executor plugin: `dsh-base` mounts `@deepseek-ai/dsh-tool-executor-native` unconditionally (PTC is an opt-in overlay), `ctx.tools.execute` now takes a batch and delegates it to the selected executor, and prompt assembly asks that executor for the tool schemas. The plugin's registration contract (`ctx.tools.register(defineTool(...))`), its prompt section API and the `tools/result` event are unchanged, so shipped code is untouched; test hosts must mount an executor. The same line raises the host's Node floor to 24.9 (the plugin's own floor stays 22.13), renames the settings fiber accessor to `effectiveConfig` (same value), and adds optional `optionalDependencies` / `dsh.bundle.platforms` / `listedByDefault` manifest fields. The plugin's runtime `schemastery` range now follows the host's `~3.19.0` so the config schema shares the host's copy on the supported line; the host recognizes schemastery schemas through `Symbol.for("schemastery")` + `meta`/`type` and rebuilds form schemas from `toJSON()`.

The `0.2.2-alpha.3` line moves the Cordis ecosystem as one set (`cordis 4.0.6-alpha.2`, `cordis-plugin-loader 1.0.7-alpha.2`, `schemastery 3.18.6-alpha.2`, `cosmokit 1.8.7-alpha.2`) and is otherwise a host-side feature release (`dsh-schedule` and its client surface, workspace/sidebar UI, `dsh-plugin-manager`, `dsh-api-session-controller`). Of the plugin's 24 pinned devDependencies only seven change code — `dsh-app-boot`, `dsh-client-ui-settings` (types and README), `dsh-commands`, `dsh-llm`, `dsh-session-projection`, `dsh-settings`, `dsh-system-prompt` — and every surface the plugin imports stays compatible: `dsh-agent`/`dsh-session`/`dsh-tools`/`dsh-compaction`/`dsh-home-paths`/`dsh-scope` are manifest-only; `dsh-system-prompt` only adds the `TOOL_APPLY_PATCH`/`TOOL_SCHEDULE` priorities; `dsh-llm` turns `GenerateOptions.purpose` into a generic whose default admits no member (`purpose?: never`), so a caller that passes one must declare it and the plugin passes none; `dsh-settings` keeps `configure()`'s owner identity (`fiber.ctx.fiber === fiber`, measured); the `tool.call.toolview` and `conversation.chat.node` keyed slot definitions are unchanged while their owner props gained additive fields (`ToolFileInjected`, `resolveFilePath`), and the frontend platform seed table is unchanged. `settings.section.icon` is live in the published shell (`renderSlot` with a fallback in `dsh-client-ui-settings-general`) but no occupant registers it; the plugin keeps its nav-mark probe for now. The one behavior change that reaches the plugin is Cordis `4.0.6-alpha.2` dispatching `internal/config` as `(fiber, next)` with no receiver (`this` is null) instead of `(raw, next)` bound to the owner fiber: the cross-field route guard now takes the candidate from the continuation, decides ownership by identity, judges presence instead of string-ness (an unevaluated `!!js` half counts), and refuses an unknown dispatch shape loudly; `tests/loader-config.test.ts` drives `fiber.resolveConfig()` — the config editor's pre-write gate — and `scripts/probe-guard-contract.mjs` re-runs the same contract against every matrix host. `Fiber.config` also flipped from the resolved config to raw input (`effectiveConfig` is the activation object), `Fiber.store` became `committed`, and `Impl.fiber` became `Impl.ctx`; the plugin reads none of those at runtime. The loader pin matters as much as Cordis: a tree left on `cordis-plugin-loader 1.0.7-alpha.1` fails inside the test host with `this.entry` on a null receiver, which reads like a plugin bug rather than a dependency mismatch. Residual upstream behavior: the loader's volatile commit swallows a refused candidate (`warn`, reports success) and keeps the rejected raw until the next update; the editor path is gated by `resolveConfig`, and `apply()`'s `assertRoutePair` fails such an entry loudly on restart.

The `0.2.2-rc.1`..`0.2.2-rc.3` line is the peer-floor line (installable `>=0.2.2-rc.3 <0.3.0-0`); the compatibility matrix samples all four `SUPPORTED_HOSTS` above, including the rc.3 peer floor and rc.4. rc.2 makes ordinary appended context nodes visible in the chat transcript (this package's custom injection row was removed in 0.0.14; the host row now carries the injection), moves the `HarnessError` base into the new `@deepseek-ai/dsh-error` package, adds structured tool-error identities/codes in `dsh-tools`, adds batched `Session.append` and the `hoc` slot kind, and ships `src/` inside every package tarball (plus `docs/` in the umbrella CLI package); every symbol this plugin imports is unchanged. rc.3 is a version-only republish for these packages plus one experimental chat-import plugin, so the plugin targets `^0.2.2-rc.3` as its peer floor; `rc.4`/`rc.5` stay installable, and the matrix samples all three lines (`0.2.2-rc.3`, `0.2.2-rc.5`, `0.2.3-alpha.2`). The rc.2 and rc.3 `settings-general` shell differ only in the embedded version string, and the injected client packages have byte-identical `lib/client.js` and `lib/types` between rc.2 and rc.3; the rc.1 client shell predates the rc.2 bundle rewrite and is not covered by that equality claim.

The 0.1.7-rc.2 alignment was additionally smoke-checked by hand against the installed rc.2 tree: `dsh --dump-config` composed the `memcurio` row with `inject: [tools, llm, sessions]` and resolved the new `Config` schema (scope/injectContext/registerTools defaults) in an isolated profile, and a Node boot of that profile served the page with the client row in `__DSH_BOOT__` plus this plugin's `webserver/index-inject` payload (`globalThis.__MEMCURIO_UI__ = { basePath, token }`). The `/memcurio` route answered 403 without the plugin token and 404 (`no-store`) with it in a session-less environment, i.e. mounted and guarded.

## 发布流程

### Current release vehicle

- **Tag-driven GitHub Release** shipping the packed
  `memcurio-dsh-plugin-<version>.tgz` (+ `.sha256` sidecar) as the asset.
  Install per instance:
  `dsh plugin --profile <profile> add https://github.com/<owner>/memcurio/releases/download/v<version>/memcurio-dsh-plugin-<version>.tgz`
  (or `add file:./memcurio-dsh-plugin-<version>.tgz` after a local pack).
- **npm publishing is prepared but disabled**: `publishConfig.access: public`
  is set; the release workflow keeps the `npm publish` step commented out
  with a comment block explaining the re-enable path (add the `NPM_TOKEN`
  repository secret, restore `id-token: write` for `--provenance`).

### CI

```
ci.yml       push main + tags v* + pull_request + workflow_dispatch
             → bun install --frozen-lockfile → build → typecheck → lint
             → test (parallel) + test:coverage (floor 90/93) → artifact existence → pack:check
             → eval:lexical → eval:retrieval → eval:collect verify → eval:retrieval:v2
             → dist/lib drift → bun pm pack --dry-run
             → npm pack --dry-run → node import + smoke:node (node 22 与 24)
             → compat matrix (SUPPORTED_HOSTS = 0.2.2-rc.3 + 0.2.2-rc.5 + 0.2.3-alpha.2)
nightly.yml  schedule (03:23 UTC) + workflow_dispatch
             → deterministic R1 eval harness（retrieval-v1 / legacy-retrieval-v1 / extraction-v1；不调模型、无 secret）
             → 真实数据 fixture v2：eval:collect verify（隐私/consent/provenance + 离线 rebuild 一致性）+ retrieval-v2/extraction-v2
             → 与 committed baseline 比较 + manifest 不变量；live-extraction 只手动 dispatch 且需 secrets（趋势，不 gate）
release.yml  tag v* (tag-push-only) or workflow_dispatch(version) for the gate only
             → tag provenance (annotated tag at GITHUB_SHA) + a green CI run on main for the same commit
             → same gate (含 test + test:coverage、smoke:node 与 eval:lexical / eval:retrieval / eval:collect verify / eval:retrieval:v2 确定性 eval 链)
             → compatibility matrix (--all, sequential)
             → tag/version sanity → notes → pack + sha256
             → refuse-published → GitHub Release (+ tgz/sha256 assets); dispatch never mutates
```

Both workflows run `bun run verify:workflows` (after setup-bun, so it
depends on no runner-preinstalled toolchain): every
action must be a 40-hex commit SHA with a `# vX.Y.Z` comment (no moving
majors), the same action must not be pinned twice, and the release invariants
(serialized publication, gate before mutation, fail-closed refuse step,
dry-run guards) are asserted. The refuse step itself accepts only gh's explicit
not-found stderr/HTTP 404 as "release absent" and fails closed on every other
gh failure (regression-tested by `tests/gates/release-integrity.test.ts` under
`bun test`). Bump pins by hand (`git ls-remote <repo>
refs/tags/<tag>^{}`), update both workflows in one commit, re-run
`bun run verify:workflows`. The compatibility matrix runs on hosted runners: each probe installs a
throwaway DSH profile under `.dsh-tmp/probe-compat/` and boots it with Node,
so no pre-existing DSH install is needed. A full browser/agent turn remains
outside the automated lane.

### Local pre-flight (run before tagging)

```sh
bun install --frozen-lockfile
bun run build && bun run typecheck && bun run lint && bun run test && bun run test:coverage
bun run pack:check          # rebuild + allowlist + dist reverse check
bun run smoke:node          # node:sqlite driver + store-gc plan/snapshot subset (needs node on PATH)
bun run eval:lexical        # deterministic retrieval/safety baseline (v1)
bun run eval:retrieval      # v1 harness (retrieval/legacy/extraction + baseline)
bun run eval:retrieval:v2   # real-data fixture v2 (evals/quality/v2)
bun run eval:collect verify # v2 privacy/consent/provenance + offline rebuild
bun run verify:workflows    # action pins + release structure
bun pm pack --dry-run       # tarball content dry-run
bun run pack:tgz            # → .smoke/memcurio-dsh-plugin-<version>.tgz (dist + lib/client.js)
node scripts/release-notes.mjs <version> --out /tmp/release-notes.md   # dated section, else [Unreleased]
```

All must be green and `git status --short` empty except the release commit.

### Versioning

- SemVer; the first functional release is **v0.0.1** (developer preview).
- `package.json#version` and the git tag `vX.Y.Z` MUST agree — the release
  workflow fails otherwise. The `CHANGELOG.md` section should carry the same
  version; note selection for a missing/empty dated section falls back as
  described below.
- Notes come from the dated `## [X.Y.Z]` section; when that section is
  missing/empty the workflow falls back to a non-empty `[Unreleased]` block
  (so notes cannot silently lag the tree), and when both are empty it fails.
  A non-empty `[Unreleased]` next to a dated section only warns, so fold it
  into the dated section during prep.

### Steps

1. **Release prep**: move the `CHANGELOG.md` `[Unreleased]` content into a new
   dated `## [X.Y.Z] - YYYY-MM-DD` section (leaving `[Unreleased]` empty),
   bump `package.json#version` to the same X.Y.Z, and update any tarball-name
   examples in `README.md` / `docs/*` that embed the version. Commit
   (`docs(release): prepare vX.Y.Z` style).
   The section must describe what actually ships: fold the `[Unreleased]`
   block into it (and leave `[Unreleased]` empty) rather than tagging a stale
   snapshot. `v0.0.1` (in-tree section dated 2026-09-16) is already tagged and
   published; later `[Unreleased]` work is folded in during this prep (the
   notes gate warns when it has not been).
2. Run the local pre-flight above.
3. Push `main` and **wait for the CI run on that commit to finish green**
   (`gh run list --workflow ci.yml --branch main --limit 1` →
   `gh run watch <id> --exit-status`). The Release workflow refuses to publish
   a tag whose commit has no successful main-branch CI run: the tag-triggered
   CI run races the Release and cannot prove it.
4. Validate the workflow itself with one dispatch (`version: X.Y.Z`, no
   `dry_run` needed — a dispatch never mutates a Release): it runs the gate,
   notes and pack only. Then create the **annotated** tag and push it:
   `git tag -a vX.Y.Z -m "memcurio vX.Y.Z" && git push origin vX.Y.Z`.
   Release creation is tag-push-only; the repository has a tag ruleset that
   denies update/deletion of `refs/tags/v*`, so a pushed tag is immutable. If
   the tag run fails, fix forward with a **new patch version**; delete/re-push
   is intentionally unavailable.
5. The `Release` workflow (`.github/workflows/release.yml`) re-runs the full
   gate (parallel suite + coverage + deterministic eval chain + compatibility
   matrix), verifies tag provenance and green main CI, composes notes from the
   CHANGELOG, packs the tarball + sha256, refuses to overwrite an existing
   published release, and creates the GitHub Release with the tgz assets.
6. Sanity-install the release asset into a real DSH profile:
   `dsh plugin --profile <profile> add <asset-url>` then restart the
   instance (profile bundle list changed).

#### Manual dispatch / dry run

`workflow_dispatch` with `version` runs the gate, notes and pack only —
release creation is tag-push-only, so a dispatch never creates a tag or a
Release. Chamber norm: validate any workflow/script/pin change with one dry
run before the formal tag.

### Requirements per environment

- CI/release runners: bun 1.3.14 (pinned via `packageManager` and setup-bun, same as local) + node 22
  (the supported floor) and node 24 (current LTS; the pinned actions themselves run on node24). The plugin
  entry runs under node:sqlite once the host loads it, and CI imports `dist/plugin/index.js` on both.
- Local smoke of the tarball into a real DSH instance needs a live
  `dsh` CLI + profile (see `docs/operations.md` for the
  real-environment probe scope). The sandbox/CI gates cover everything else
  deterministically.
- npm publishing additionally requires an `NPM_TOKEN` secret and a
  provenance decision (`id-token: write` + `--provenance`).

### Safety norms

- Never re-publish over an existing published release (workflow fails
  closed; stale drafts are deleted first). Only gh's explicit not-found signal
  counts as "no release yet" — network, rate-limit and 5xx errors fail the
  gate closed instead of falling through to an overwrite.
- Tag pushes run the same CI chain as `main`, including the parallel suite,
  the secret-free deterministic eval chain
  (`eval:lexical`/`eval:retrieval`/`eval:collect verify`/`eval:retrieval:v2`)
  and the four-host compatibility matrix — a tag can never carry an untested
  commit or a commit whose main-branch CI did not finish green.
- A tag that was pushed is part of the release identity: the gate requires an
  annotated tag at `GITHUB_SHA`, and the `refs/tags/v*` ruleset denies
  update/deletion, so a failed tag run is fixed forward with a new patch
  version; a tag can never be re-pointed.
- `dist/` and `lib/` are committed and drift-checked in CI and in the release gate (`git diff --exit-code -- dist/ lib/`);
  `prepare` only verifies artifacts (consumers never build).
- `*.tgz` and `.smoke/` are git-ignored; the release artifact is exactly the
  bytes the local gates produced (sha256 sidecar shipped alongside).
