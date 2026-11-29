# memcurio 设置契约（DSH 0.2.2-rc.x / 0.2.3-alpha.2）

> 本文件是**设置面**的唯一真源：上游规范 → 本插件落点 → 本仓库自己的约定 → 验证矩阵 → 运维要点。
> 安装/升级步骤见 [operations.md](operations.md)；面板的 UI 呈现（几何、文案、状态）见 [ui.md](ui.md)；模块导出签名见 [contract.md](contract.md)。

## 1. 上游规范（DSH 0.2.2-rc.x / 0.2.3-alpha.2）

`0.2.2-alpha.2` 起 settings 的 fiber 访问器是 `fiber.effectiveConfig`；`0.2.2-alpha.3` 把 `Fiber.config` 的语义翻转为**原始输入**（`effectiveConfig` 才是激活对象），并把 `internal/config` 的派发形状改成 `(ownerFiber, next)` 且不绑 receiver。本插件在 `apply` 里读解析结果、不读 `Fiber.config`，表单投影的输入不变；跨字段路由校验按 identity 认领 owner、按「半边是否存在」判定候选，两代派发形状都成立（见 [settings.ts](../src/plugin/settings.ts) 的 `guardConfigResolution`）。

权威来源是 DSH 安装树里随包发布的 README（`node_modules/@deepseek-ai/...`）。完整文档在 DSH 源码仓（`docs/subsystems/settings.md`、`vendor/loader/README.md`、`boot/config-editor/README.md`），本仓库不复制全文，只固定"对第三方插件成立"的部分：

| 关注点 | 上游要求（原文要点） | 来源 |
|---|---|---|
| 表单来源 | 表单按 **profile entry id** 标识插件；只暴露 `.volatile()` 字段；普通配置仍走 Cordis 配置文件；表单保留 secret 值、拒绝过期写入 | `dsh-settings/README.md` |
| 热提交 | volatile-only 变更经 `equalExceptVolatile` → `_commitVolatile`：用 fiber 的 `internal/config` hook + schema 解析候选，在 active fiber 的 context 未变、且所有普通字段的有效值仍匹配时把新值提交进运行中的引用，并向属主 fiber 发 `loader/volatile-update`（带变更路径）；非法候选只记日志、运行值不变；监听器抛错也只记日志 | `cordis-plugin-loader/README.md`「Volatile configuration」 |
| Volatile 类型 | `Volatile<T>` 只暴露 `.get()`；`updateVolatile()`/`volatileEntries()` 由框架持有，`createVolatile()` 只复制并冻结已校验数据；消费者保留引用、不在操作之间缓存值；快照变化要单独比较 `.get()` | `cosmokit/README.md`「Config references」 |
| 持久化 | 写入目标是**活动 profile 的 Cordis patch**；home patch 与命令行 overlay 只参与优先级、不是写入目标；只有 profile 根 Include 下唯一寻址的条目可编辑；完整 config 覆盖会固定普通字段的当前原始值 | `dsh-config-editor/README.md`「Known limitations」 |
| 浏览器侧 | `ctx.configForms.get(entryId)` 取已接受值与共享写队列；快照含 `status`/`value`/`base`/`user`/`revision`/`writable`（`0.2.0` 线另有 `mode`，`0.2.1` 起上游删除该字段与进程内设置概念）；`set`/`unset` 提交单个操作、`mutate` 提交一个原子操作列表；暂存编辑器用读到的 revision 作栅栏、冲突保留草稿；`unset` 移除覆盖并恢复继承 | `dsh-client-ui-settings/README.md`「Configuration forms」+ `lib/types/client/config-form-types.d.ts:6-29`（rc.2 快照字段） |
| 重置语义 | Reset 把值恢复为 profile 覆盖**之下的那一层**（含 schema 默认），即清掉覆盖而不是写默认字面量 | `dsh-settings/README.md:37` |
| 自带页面 | `autoGenerate` 默认开；自带页面的插件在 `apply` 里注册 `ctx.inject(['settings'], child => child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)))`；子级标明策略所属的插件 fiber，settings 迟到或被替换也能接上；没有 settings 服务时业务插件照常运行（策略不取消配置读写） | `dsh-settings/README.md` |
| 旧文件退役 | Settings 启动并等 Loader 稳定后，harness home 里的 `settings.yaml` 被**一次性**导入（每个 section 写进同 id 的条目），先改名 `settings.yaml.imported` 再写；被运行组合拒绝的 section 只留在改名文件里 | `dsh-settings/README.md` |
| 服务 API | `configure(presentation, owner?)`（owner 默认 `this.ctx.fiber`）；`settings/document-updated(ns, revision)` 在该条目的 form values / availability / page policy 变化时发出（含外部改动与首次 describe，不限于"提交后"） | `dsh-settings/lib/types/index.d.ts:74-82`（configure）、`lib/types/types.d.ts:66-73`（事件）、`lib/index.js:370` / `:427-435`（实现） |

## 2. memcurio 的落点

- **命名空间 = profile entry id = `memcurio`**：`src/plugin/settings.ts:35`（`SETTINGS_NAMESPACE`）与 `client/settings/controller.ts:27`（`NAMESPACE`）同值，且与 `cordis.patch.yml` 的条目 id 一致。
- **schema**：`Config`（`src/plugin/settings.ts`）就是该命名空间。`.volatile()`：`scope`/`injectContext`/`registerTools`/`injectBudgetTokens`/`provider`/`model`/`writeApproval`/`subagentExtraction`/`searchBackend`/`defaultWorkspaceEnabled`/`workspaceOverrides`；`root` 非 volatile → 不进表单（部署数据位置）。
- **写审批与子会话（0.0.15 新增）**：`writeApproval`（`off` | `once-per-window`（默认） | `always`）控制 `memory_remember` 写前是否向宿主审批服务要授权；`subagentExtraction`（`keep`（默认） | `skip`）控制子会话对话是否进入 Phase-1 抽取。两者都进 `settingsView`，在面板 advanced 区各自渲染为一组 radio（advanced 区共三组，第三组是下文 `searchBackend`），并与预算/范围/模型/工具同属一个原子 Save 计划（也可继续用 profile patch 写）。语义细节见 contract 的「插件」与 engine 的「审批」条目。`subagentExtraction` 与 `searchBackend` 的默认值保持历史行为；`writeApproval` 自 0.0.15 起默认 `once-per-window`，在装载了宿主审批服务的标准 web profile 里，升级后第一次 `memory_remember` 会询问一次（一次拒绝会关掉本窗口；升级注意见 CHANGELOG 与 operations）。
- **检索后端（0.0.15 新增）**：`searchBackend`（`lexical`（默认，原全量扫描行为） | `fts5`）控制 `memory_search` 的候选收集后端。fts5 走 `memory_fts` 派生索引（CJK bigram + ASCII 词前缀），索引按 workspace revision 自动重建，构建有 32MiB/250k 行预算；索引异常/查询无法表示时自动回退 lexical 并审计 `search.backend_fallback`（搜索不失败）。两者共享排序/去重/注入过滤/usage 契约，切换只影响召回范围；默认 lexical 保证升级行为不变。面板 advanced 区可改（与预算/范围/模型/工具同一原子 Save 计划），也继续支持 profile patch。
- **生命周期字段**：storeRetentionDays（默认 0.5 = 12 小时；0 = 关闭）与 storeTrashDays（默认 7 天）是 volatile；前者只决定“多久没活动的孤儿 store 可被隔离”，后者决定隔离后可恢复的保留期。两者都不影响注入与会话行为。本包自带面板不渲染这两个字段（破坏性开关，按部署配置处理）；通过 profile patch 设置，Loader 仍按 volatile 语义支持运行时改写。另有四个 profile 级键：storeGcScope（dsh-home | all，默认 all）、storeEmptyStoreHours（空店回收阈值，默认 3 小时；0 = 关闭）、storeSweepIntervalMs（稳态 sweep 周期，默认 300000 ms，供测试/运维调优）、root（数据位置）。可见度：storeRetentionDays/storeTrashDays 进 settingsView 但面板不渲染（破坏性），storeGcScope/storeEmptyStoreHours 只在 Config（profile patch）；四个键都不影响注入与会话。面板的「恢复配置默认」只覆盖**表单域设置键**（预算、范围、provider、model、工具，以及 advanced 区的 writeApproval/subagentExtraction/searchBackend）；不含注入开关（它有独立的即时恢复），也不含隐藏的 retention 覆盖；隐藏项通过 `hiddenOverridden` 在页脚提示。（`storeSweepIntervalMs` 与 `root` 同样只走部署配置。）
- **自带页面**：`installMemcurioSettings`（`src/plugin/settings.ts（installMemcurioSettings）`）用官方形状注册 `configure({ auto: false }, ctx.fiber)`，并订阅 `settings/document-updated` 只处理本命名空间。`settings` 是可选依赖（插件 `inject: [tools, llm, sessions]` 不变）：无该服务时记忆功能照常，只是没有配置页；settings 服务迟加载/被替换/被卸载都不重挂本插件。
- **浏览器侧**：`ctx.configForms.get<MemcurioSettingsView>('memcurio')`（`client/entry.ts`）。控制器读 `status`/`value`/`base`/`user`/`writable`，由 `user` 值与 decoded base 的**比较**判定“已覆盖”（存在且不等于 base；Host 对 lower-layer unset 会改写成等值 set）；值等于 composition base 时发 `unset`（恢复继承）而不是钉一个相同值。面板分两个提交域（`client/settings/section.tsx`）：
  - **即时域**：`injectContext` 开关经 `controller.writeField`/`unsetField` 单字段写，乐观更新、单字段 pending、成功 5s 撤销、失败回滚并就近报错；控制器没有全局 busy/error，`client/settings/instant.ts` 管理自己的 pending/error/undo generation。成功写后回调 `formModel.rebase()` 把暂存域的 fence 前移到新 revision，避免同页「先改表单、再开关、再保存」的自冲突；表单保存期间开关/撤销禁用，开关 pending 期间 Save 禁用。panel 卸载（切换 Settings section 或关闭对话框）时，未提交草稿由 `formModel.discard()` 丢弃；在途 Save 允许结算，成功清草稿，失败保留错误和草稿供下次打开。立即生效的开关不在这个契约里，它已经落盘。
  - **暂存域**：预算/范围/模型/工具以及 advanced 区的 writeApproval/subagentExtraction/searchBackend 由 `SettingsFormModel`（`client/settings/draft.ts`）持有草稿；`save()` 把所有变更合并成一次 `scope.mutate(ops, baselineRevision)`（`controller.writeOps`），成功后才清草稿，失败/冲突保留草稿；`provider`/`model` 永远成对原子写，半对在客户端校验层就不可达。
  - `writeOps` 按 `user` 层逐项回读校验；`expectedRevision` 用第一次编辑时读到的 revision 作栅栏。控制器只保留 `writeField`/`unsetField`/`writeOps` 三条写路径；旧的 `save/reset/resetAll/saveRoute` 兼容路径已删除，face 不再有全局 error/busy。
- **低层继承与冲突恢复**：Host 对 lower-layer 提供的字段执行 unset 时会改写成 `set(inherited)`（README:74），因此客户端把「user 值 == decoded base」视为未覆盖，并接受这种等值 set 作为 reset 成功；否则所有 `scope`/`injectContext`/`registerTools` 的恢复都会被误报失败。冲突（revision 变化）后 form baseline 推进到当前 revision，Save 可显式重试；inline 的 Discard draft 丢草稿并采用 host 值。invalid 时 Save 仍可点，但只展开高级区并聚焦首错、不写 host；保存期间字段 disabled，结束后焦点回到 footer 状态区；panel 卸载时若没有在途保存则 `formModel.discard()` 丢弃草稿（页面上有 configHint 提示）；在途 Save 会继续结算，成功清草稿，失败保留错误和草稿供下次打开。rebase 只在开关写入恰好把 revision 推进 1 且 baseline 等于开关前 revision 时发生，否则保留旧 fence 让 Save 报 conflict。
- **无 secret 字段**：本插件没有 secret 类配置，上游"表单保留 secret 值"这条在此无适用对象。
- **持久化**：写经由 ui-settings 的共享镜像与写队列落到活动 profile patch；磁盘上的外部改动由该镜像重载，本插件不再多接一个 remote 监听。
- **生效语义**：`injectContext`/`injectBudgetTokens`/`provider`/`model`/`writeApproval`/`subagentExtraction`/`searchBackend` 即时（volatile 引用原地更新，不重挂插件）；`scope` 只对新会话生效；`registerTools` 需要重启（volatile 写入不重跑 `apply`）。
- **worker 路由**：`provider`/`model` 是可选的固定 worker 路由（固定优先）；省略则跟随会话自身路由——**按日志顺序取最后一个路由事件**（`model/selection`，或已应用的 `request/header`；后者代表该轮实际使用的路由），与上游投影 `next = pending ?? lastUsed` 在正常序列下等价。`AgentOptions` 只在日志里没有任何路由事件时作种子（上游 controller 此时回落"当前部署默认"；差异只在部署默认随后变更且会话从未发过请求时可见，worker 调用不可达）。见 [contract.md](contract.md) 的模型通道条目。

### 2.1 按工作区开关记忆（workspace gate）

- **字段**：`defaultWorkspaceEnabled`（volatile boolean，默认 `true`）与 `workspaceOverrides`（volatile dict；key 为 canonical 绝对路径或保留值 `no-cwd`，value 为 `{ enabled: boolean }`）。两者都不进自动生成表单；Workspaces 区块由本包面板渲染。
- **默认**：真实工作区跟随 `defaultWorkspaceEnabled`；`no-cwd` 是共享桶，**默认关闭**，只能用显式 `{ enabled: true }` 开启。
- **优先级**：`registerTools=false` 全局关闭工具；`injectContext=false` 全局关闭自动注入；`workspace off` 对该工作区关闭注入、工具、抽取/整合与新建 store；`scope` 只决定存储布局。详见下表。
- **关闭语义**：不注入、不注册可见的记忆工具（`agent.ctx.tools.restrict`，未知工具名/无 agents 服务时由 handler 兜底拒绝）、不采集消息/工具命中/compaction、不跑 Phase 1/2、不新建 store、`/memcurio/snapshot` 404。已存 markdown/SQLite 不动；显式关闭的 store 在 GC 计划里作为 protected root，不被 orphan/empty 档自动回收。`defaultWorkspaceEnabled:false` 会写独立的 `defaultOff` fence：重启后恢复默认开启时可以正常重开，但不会 replay 默认关闭期间的历史。显式 `enabled:false` 另写 `disabled` fence，且需要显式开启 override 才能重开。重新开启需要显式 override（避免路径删除/软链改名后回落默认开启），从当前 seq 起采集，不 replay 任何种子历史（包括关闭前）；跨重启由 `<base>/state/workspace-gates.json` 的 ever-disabled 标记继续阻止回灌。**标记文件不可读时只抑制 replay，不把工作区整体判为关闭**（策略仍按实时配置生效）；损坏文件不会被空文档覆盖。
- **写入**：Workspaces 开关是叶子级即时写；默认行写 `defaultWorkspaceEnabled`。工作区**开启永远写显式 `set ... enabled:true`**（ever-disabled fence 与 `no-cwd` 的独立默认都只能被显式 true 重开）；关闭时，若关闭正是当前全局默认则不写（显式 off 才写 false）。"恢复工作区开关"（reset-all）统一发 `unset ["workspaceOverrides", key]`，被 fence 的工作区会如实保持关闭，面板按服务端有效值显示。全部写入共用控制器级单写闸：任何一次写入在途时其他写入返回 `errNotReady`，避免同一 config form 的折叠被并发写破坏。控制器新增 `workspaceFace()`/`writeWorkspaceOverride`/`unsetWorkspaceOverride`/`writeWorkspaceDefault`/`unsetWorkspaceDefault`/`resetWorkspaceOverrides`，与既有 `SettingsFace` 分离。
- **热更新**：`settings/document-updated` 只在 describe 时发；手改 profile patch/HMR 必须靠插件顶层 ctx 的 `loader/volatile-update`。两者都触发 `workspaceGate.refresh()` 与 live runtime/agent reconcile。
- **inventory**：`GET /memcurio/workspaces?session=<id>`（同源 token/loopback/Host/Origin 守卫，GET only）返回 path/label/enabled/explicit/followsDefault/fenced/hasStore/current/registered/missing/sharedStore 元数据，**不读记忆正文/不打开 SQLite**；`enabled` 是含 ever-disabled fence 的最终有效值，`followsDefault` 表示该行是否随全局默认（`no-cwd` 恒 false），`fenced` 表示需要显式开启才能重开；explicit/enabled/fence 与 runtime 一样用 canonical+original 的 lookup keys 评估（软链重指向后仍按原拼写上的 fence 显示）；行数超过 500 时先排序后截断并带 `truncated`。`ctx.workspaceRegistry` 可选，缺失时用 live sessions + store origin + overrides。
- **路径身份**：policy 与 store 都按 canonical realpath 识别工作区；旧版按 `sha256(resolve(workdir))` 生成的 store 只在其 `state/origin.json` 提供 live provenance（首个会话见证；非软链拼写可由 backfill 证明）且属于同一 canonical 路径时才继续使用，否则使用 canonical 键的新 store（软链重指向、dangling 目标重建与 origin 回填都不会读到另一个工作区的记忆）。路径移动后旧 key 成为 orphan，需要重新设置。
- **GC**：默认 `storeRetentionDays=0.5`（12h）、`storeEmptyStoreHours=3`、`storeTrashDays=7`、`storeGcScope=all`，默认开启；显式 0 可分别关闭两档。显式关闭的 store 会被 pin；没有 origin 的旧 store 按 fail-closed 保护。关闭不是删除/遗忘，也不阻止人工删除；`scope: global` 下关闭只 gate 该会话，共享 store 仍可能服务其他工作区。

| 设置 | 自动注入 | 记忆工具 | 抽取/整合 | 首次建 store |
|---|---|---|---|---|
| `scope` | 不变 | 不变 | 不变 | 决定布局 |
| `injectContext=false` | 全关 | 不变 | 不变 | 仍建 |
| `registerTools=false` | 不变 | 全关 | 不变 | 仍建 |
| workspace `enabled:false` | 该工作区关 | 该工作区关 | 该工作区关 | 不建 |
| `defaultWorkspaceEnabled=false` | 未覆盖工作区关 | 同上 | 同上 | 不建 |

## 3. 本仓库自己的约定（非上游要求）

- **成对规则**：`provider`/`model` 必须同时给出；config-resolution 守卫在 Loader 落盘前拒绝半对与空串（`src/plugin/settings.ts（assertRoutePair）`）。这是本插件的领域规则，不是上游契约。
- **写审批/子会话的边界**：`writeApproval` 只影响 `memory_remember` 的写前审批，不影响工具可见性；`once-per-window` 下宿主授权只对同一 kind 复用（remember 的授权不会放行 forget/update），无审批通道/策略 never/子会话时加法 remember 自审放行、破坏性 forget/update fail closed。`subagentExtraction: skip` 只停子会话的 Phase-1 证据采集（不产生 checkpoint/job），不影响其静态注入（1/4 预算）与记忆工具。手写 profile patch 的示例：
  ```yaml
  config:
    writeApproval: once-per-window   # off | once-per-window | always
    subagentExtraction: skip         # keep | skip
  ```
- **预算下限**：`injectBudgetTokens >= 128` 由 schema 拒绝（表单只做前置提示）。空值 = `unset`：实际回退顺序是会话所属（按 scope 解析）的 `<store>/config.json` 的 `budget.maxInjectTokens` → 内置 2500；面板只读插件命名空间，所以 hint 写「留空时使用对应记忆存储的配置（内置 2,500）」，不能把它说成全局默认。
- **等值 pin 的边界**：Host 官方 contract 仍以 user presence 标记 override；本面板为让 reset 徽标/验证符合 Host 的 `set(inherited)` 回写，把“存在且等于 decoded base”视为 inherited。副作用：如果 profile 里已有一个历史上的等值 key，而部署 base 之后发生变化，它可能变成 stale pin；这是 Host 的 unset limitation，需 Host 修复或手动清理 profile patch。
- **默认来源的边界**：预算与 route 能区分显式 deployment base（预算 hint、route default label）；injection/tools 只显示 `Default: on/off`，因为 `ConfigFormSnapshot.base` 已包含 schema 默认，客户端无法可靠区分“部署显式设置”与“内置默认”。同理，user 层如果有一个**等于 schema 默认**的历史键（例如 `scope: "workspace"`），它既不算覆盖也不会被面板清除；行为等价于未设置，需要清理时改 profile patch。
- **写入边界**：每次写入有 15s 截止（`WRITE_DEADLINE_MS`，测试可注入更短值）。超时返回 `errTimeout`、复位 pending/saving，草稿保留；迟到的成功由 Host 镜像通知反映，重试会撞上 revision 栅栏并走冲突路径，不会静默覆盖。这条边界保证“任何写都有界结算”，否则一次悬挂的 RPC 会让面板重开后仍锁死。
- **面板语义**：两提交域；逐字段「已修改 + 恢复默认」；批量按钮是「恢复配置默认」，覆盖表单域设置键（含 advanced 区的 writeApproval/subagentExtraction/searchBackend，不含注入开关）——隐藏的 storeRetentionDays/storeTrashDays 通过 `hiddenOverridden` 在页脚提示但不在这条批量路径里（破坏性生命周期设置仍由部署配置管理）；路由是二选一：继承默认（默认项的文案随 base 显示为「跟随当前会话」或「使用部署默认」）或「固定模型」，固定时两半必填；注册工具是 checkbox +「重启后生效」；失败/冲突保留草稿并在字段与 footer 报错；状态 chip 带文字，不再只靠颜色。细节见 [ui.md](ui.md)。
- **`root` 归部署方**：永不进表单，也不做 volatile（避免把数据根写进用户覆盖层）。
- **文档纪律**：设置契约只写在本文件；operations.md 只保留安装/操作步骤，ui.md 只保留呈现细节。

## 4. 验证矩阵

| 规范点 | 证据 |
|---|---|
| volatile 原地提交、非法候选不动引用 | `tests/loader-config.test.ts`（真实 Loader：同一 config 对象 + ref 原地变化） |
| 半对/空串在解析层被拒、且不落盘 | `tests/settings.test.ts`「a lone route half is refused at resolution time」、「empty provider/model is refused by the resolution guard」、`tests/loader-config.test.ts`（半对不落盘） |
| 守卫只作用于本条目、随插件 fiber 退出 | `tests/settings.test.ts`「the guard claims only this entry and leaves with the plugin fiber」 |
| 表单只暴露 volatile 字段、默认值与校验 | `tests/settings.test.ts`「provides the composition defaults and validates every field」「plain values and absent fields fall back exactly like the Loader defaults」 |
| 新设置键进 settingsView、默认值（`writeApproval` 自 0.0.15 起为 `once-per-window`，其余保持历史行为）、面板 advanced radio 原子保存 | `tests/settings.test.ts`（settingsView 形状/默认/volatile）、`tests/settings-advanced.test.ts`（客户端解码、两组 radio（writeApproval/subagentExtraction）的 staging/原子 Save ops、reset 为 unset）、`tests/client-settings-form.test.ts`（searchBackend 这一组 radio 的同套 staging/原子 Save/reset 语义）、`tests/client-settings-panel.test.ts`（既有挂载用例覆盖 advanced 区渲染） |
| A10 审批策略表（mode × kind × 通道/策略/子会话/窗口） | `tests/plugin-approval.test.ts`（remember→forget 不复用授权、无通道时破坏性写 fail closed） |
| 自带页面 + 按命名空间过滤的条目变化事件 | `tests/settings.test.ts`「suppresses the generated page and reports post-commit changes for memcurio only」 |
| 浏览器侧快照/覆盖判定/set-unset 语义 | `tests/client-settings.test.ts`（base-aware overridden、revert、host 拒绝/继承回写、`writeField`/`writeOps` revision 栅栏、隐藏 retention） |
| 暂存表单草稿/校验/原子计划/失败保留/冲突 | `tests/client-settings-form.test.ts`（预算/路由/范围/工具以及 searchBackend（lexical/fts5）的 plan、base 值=unset、revision/conflict） |
| 面板注册与两域渲染/路由成对/可访问性 | `tests/client-settings-panel.test.ts`（即时开关 pending/undo/rollback、预算内联错误、单次 mutate、隐藏生命周期提示、loading/unavailable/read-only）；searchBackend 的草稿键/字段往返（默认 lexical、切到 fts5、重置为 unset）见 `tests/client-settings-form.test.ts` 与 `tests/client-settings-panel.test.ts` |
| 导航标记的对话框范围/行重建 | `tests/client-nav-mark.test.ts` |
| 无 settings 服务时照常运行（install 只在服务存在时接线） | `tests/settings.test.ts`（无 provider 的 harness）+ `src/plugin/settings.ts（apply 的 undefined 守卫）` ；**迟到/替换/卸载场景无测试**（结构证据：`src/plugin/index.ts:121` 的 inject 不含 settings） |
| 客户端 bundle 纯净性与白名单 | `bun run pack:check`、`tests/gates/bundle-drift.test.ts` |

## 5. 运维要点

- `writeApproval`/`subagentExtraction` 也是 volatile：面板 advanced 区或手写 patch 都热生效（下一次 `memory_remember`/子会话采纳即按新值），无需重启。
- `searchBackend` 同样 volatile：下一次 `memory_search` 即按新后端执行（插件把它作为 live 值传给 `integrationSearch`；工作台预览面 `memory.search`/`inject.simulate` 可显式传 `backend`，会话 Adapter 的 `buildDynamicContext` 跟随 live 值）；切换到 fts5 后的首次搜索会构建/重建派生索引，失败自动回退 lexical 并审计 `search.backend_fallback` 到 bounded audit 表。
- UI 写入**热生效**（volatile 原地提交）。手改 YAML 默认也热生效：默认组合在存在 `profileContext` 时插入并启用 `dsh-hmr`（`dsh-base/cordis.patch.yml` "Profile configuration reloads by default"），它监视 `profiles/<profile>/cordis.patch.yml` 与 home patch 两份用户 patch，改动即时 `reconcileProfilePatches`（volatile 字段原地提交、普通字段重挂条目）；只有组合禁用或不含 HMR 时，手改才需要下次启动。
- 被 home patch 或命令行 overlay 覆盖的字段，表单写入会被拒（上游行为）——先移除更高优先级的覆盖再改。
- 从 0.1.5 世代升级：旧的 `<DSH home>/settings.yaml` 由 DSH 一次性导入并改名为 `settings.yaml.imported`；memcurio 不再有独立的设置文件，写入落到活动 profile patch。
- 某个字段"清空"= 发 `unset` 回到 composition base（`cordis.patch.yml` 的 config 层），不是写默认字面量。
