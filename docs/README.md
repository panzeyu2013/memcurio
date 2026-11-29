# memcurio 文档索引

> 每份文档只有一个职责：**每类事实的唯一真源**。实现与文档不一致视为缺陷——先改文档，再改代码。

## 文档地图

| 文档 | 唯一负责的事实 | 主要读者 |
|---|---|---|
| [../README.md](../README.md) | 中文用户入口（仓库根 README）：定位、核心优点、快速开始 | 使用者 |
| [README.en.md](README.en.md) | English user entry: positioning, capabilities, quick start | users |
| [architecture.md](architecture.md) | 分层架构、存储布局、模块地图、数据流（含崩溃恢复/冲突收敛/回退/容量/审批） | 贡献者 |
| [contract.md](contract.md) | 实现契约：模块职责、导出签名、数据格式（schema v12：块镜像 + notes provenance/revoke/compact + FTS5；迁移快照/锁/缺对象自愈）、FTS/SearchBackend、security ledger、generation/恢复/restore/prune/容量语义、读路径行为、测试契约 | 贡献者（改代码前必读） |
| [settings.md](settings.md) | 设置契约：上游 DSH 0.2.2 线 / 0.2.3-alpha 宿主规范（当前矩阵 `0.2.2-rc.5` 与 `0.2.3-alpha.2`）、插件落点、本仓库约定、验证矩阵 | 插件/客户端贡献者、运维 |
| [ui.md](ui.md) | 记忆 UI 契约：入口与面、host 服务层、写语义铁律、实时性通道、安全与非功能要求 | 客户端/插件贡献者 |
| [operations.md](operations.md) | 安装、运行/升级与发布操作、Restore/conflicts/notes revoke·compact、安全账本、修剪归档与备份、DSH 集成面、FAQ、源码开发 | 运维/部署 |
| [../evals/quality/v1/README.md](../evals/quality/v1/README.md) | R1 eval v1：确定性检索/抽取回归 harness 的指标定义、baseline、门禁与数据策略 | 评测/回归贡献者 |
| [../evals/quality/v2/README.md](../evals/quality/v2/README.md) | R1 eval v2：去标识真实会话 fixture（retrieval-v2 / extraction-v2）的 collect/verify、隐私与 consent 策略、baseline | 评测/回归贡献者 |
| [fts-preview-eval.md](fts-preview-eval.md) | FTS5 后端 `lexical` vs `fts5` 的 A/B 评估、转正门槛与最小变更集（默认仍 lexical） | 检索/评测/发布贡献者 |
| [todo.md](todo.md) | 未完成待办（Release Gate R1）、集成/UI 遗留、开放决策 | 所有人（开放工作唯一入口） |
| [settings-panel-redesign.md](settings-panel-redesign.md) | 设置页双提交域重构的**设计记录**（2026-10，非契约）：问题盘点、方案取舍、交互与可访问性规格 | 客户端/设置面贡献者 |

仓库根的 [README.md](../README.md) 是中文用户入口，[README.en.md](README.en.md) 是对应英文版；[CHANGELOG.md](../CHANGELOG.md) 记录每次发布的行为变化。

## 阅读路径

- **只是想用**：根 [README.md](../README.md)（中文）/ [README.en.md](README.en.md)（English）→ [operations.md](operations.md) 的「安装与配置」。
- **要改引擎/管线**：[architecture.md](architecture.md) → [contract.md](contract.md) → [todo.md](todo.md) 的未完成项。
- **要改 UI/客户端**：[ui.md](ui.md) → [contract.md](contract.md) 的模块契约 → [todo.md](todo.md)。
- **要改设置面/表单**：[settings.md](settings.md) → [ui.md](ui.md) 的「入口」与 Settings 面 → [settings-panel-redesign.md](settings-panel-redesign.md)（设计理由，非契约）→ [contract.md](contract.md)。
- **要发版**：[operations.md](operations.md) 的「发布流程」→ [CHANGELOG.md](../CHANGELOG.md)。
- **要修复/回退记忆（运维）**：[operations.md](operations.md) 的「Restore」「修剪归档（state/pruned）与备份口径」→ [contract.md](contract.md) 的 generation/restore/prune 段 → [architecture.md](architecture.md) 的「崩溃恢复 · 冲突收敛 · 运维回退」。
- **要改检索/评测**：[contract.md](contract.md) 的 search / search-backend / search-index / read 段 → [evals/quality/v1/README.md](../evals/quality/v1/README.md)（合成 fixture）→ [evals/quality/v2/README.md](../evals/quality/v2/README.md)（真实数据 fixture，`bun run eval:collect verify` + `bun run eval:retrieval:v2`，CI 与 nightly 覆盖）→ [fts-preview-eval.md](fts-preview-eval.md)（lexical vs fts5 A/B 与转正门槛）。

## 文档纪律

- 一个事实只写一处：架构不重复契约细节，契约不重复 UI 面描述，UI 不重复安装步骤；跨文档只放链接。
- 轮次流水不进文档：逐轮历史看 `git log` 与 `CHANGELOG.md`；[todo.md](todo.md) 只保留未完成待办与开放决策，完成即删除。
- 一次性验证报告不随仓库分发：证据留在提交信息里，不进文档；唯一常驻例外是 [fts-preview-eval.md](fts-preview-eval.md)（它承载后端转正决策，需要随代码演进复跑）。
