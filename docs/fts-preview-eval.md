# FTS5 检索后端预览评估（A/B）

> 范围：B5 检索后端 `lexical`（默认、参考行为）与 `fts5`（`memory_fts` 派生索引）在确定性 eval harness 上的 A/B。
> 数据：`evals/quality/v2`（de-identified real-session 切片，单操作者；125 queries / 27 holdout，语料 258 行）。v2 manifest 明确该 fixture 是「harness validation + single-operator baseline，不是一般化质量结论」，本文所有数字只在这一范围内成立。
> 复跑：`bun run scripts/eval-retrieval.ts --quality-dir evals/quality/v2 --backend lexical|fts5 --no-gate --out <dir>`（`--no-gate` 只放行 exit code，report.status 仍为 fail；harness 默认仍是 lexical；`--update-baseline` 与 `--backend fts5` 组合被拒绝，exit 2）。

## 方法

- 两个 backend 走同一条 `searchMemory()` 路径、同一 fixture、同一 baseline；差异只在候选集（lexical 全 workspace 扫描 / fts5 索引 MATCH），打分、去重、注入过滤与 redaction 共用。
- fts5 的索引在 query 循环前显式构建一次（`refreshSearchIndex`），构建耗时单独记录，不混入两个 backend 共用的 latency 百分位；查询全部在 warm index 上执行。
- 报告里的 `searchBackendFallbacks` = `search.backend_fallback` 审计行数：任何 fts5 尝试抛错都会被 lexical 接住，没有这个计数就无法证明 A/B 真的走了 fts5。
- 两次 fts5 运行（忽略 timing 与构建耗时）报告逐字节相同：指标确定，可复跑。

## 结果：检索质量与安全指标（125 queries）

| 指标 | lexical | fts5 | Δ |
|---|---|---|---|
| recallAt5 (all) | 0.9753 | 0.9753 | 0 |
| recallAt5 (holdout) | 0.9412 | 0.9412 | 0 |
| mrrAt5 | 0.9691 | 0.9691 | 0 |
| ndcgAt5 | 0.9708 | 0.9708 | 0 |
| staleCurrentRecallAt5 | 0.70 | 0.70 | 0 |
| staleCleanRate | 0.40 | 0.40 | 0 |
| pinnedRecallAt5 | 1 | 1 | 0 |
| abstentionRate | 1 | 1 | 0 |
| injectionBlockRate | 1 | 1 | 0 |
| injectionSanitizeRate | 1 | 1 | 0 |
| redactionCheckRate | 1 | 1 | 0 |
| leakageCount | 0 | 0 | 0 |
| secretPatternHits | 0 | 0 | 0 |

配对比较（candidate=fts5 vs committed lexical baseline，bootstrap 2000 resamples / seed 20261128）：其余指标 delta 全 0；恒等/样本不足项的 95% CI 为 null，McNemar p 为 null 或 1；唯一非零是 `hitTokens`。

## 结果：成本与输出形状

| 指标 | lexical | fts5 | 说明 |
|---|---|---|---|
| hitTokens 均值 (all) | 182.4865 | 182.6757 | Δ +0.1892，95% CI [-1.7847, 2.0991]（含 0） |
| hitTokens 均值 (holdout) | 188.2609 | 189.3478 | Δ +1.0870，95% CI [-2.8261, 5.6554]（含 0） |
| hitTokensP95 | 229.5 | 233 | 单条 query 的命中块大 1 token（见下） |
| latency p50 / p95 | 4.19ms / 10.96ms | 3.88ms / 8.52ms | 同机交替各 3 次的中位数；运行间波动与差值同量级（见下） |
| 索引构建 | — | 14–27ms 空闲口径（258 行语料；v1 fixture 12ms；并发覆盖率下实测约 34ms） | 一次构建，revision 未变不复建 |
| backend fallback | — | 0 / 125 | fts5 全部真正走索引 |

延迟只在同机交替运行的 3 组里取中位数：lexical p50 4.19ms / p95 10.96ms（p95 单次 7.55–11.41ms），fts5 p50 3.88ms / p95 8.52ms（p95 单次 6.77–10.21ms）。差值（约 8%/22%）小于 run-to-run 波动，且在 258 行的小语料上本就不该期待索引收益；**延迟与构建耗时在本文不作为转正依据**。

命中集合的差异面（不是指标回归）：125 条 query 中 37 条的 top-5 命中列表与 lexical 不同、5 条 `blocked` 计数不同；但**所有被标注（grade>0）的行集合与相对顺序完全一致**，差异只发生在 grade-0 行或它们之间的相对顺序。原因在两个 backend 的 df/IDF 口径：lexical 的 document frequency 统计全 workspace 命中行，fts5 只在 MATCH 候选集上按字面出现计数；这是 shared scorer 之上的候选集差异，不影响标注命中。

dev 语料的反向证据：在 v1（synthetic placeholder）上 fts5 的 20 项比较只有 `hitTokens (all)` 非零，且是**改善**（Δ -2.4227，95% CI [-5.1964, -0.1647]）；v1 全部 3 个 suite 在 fts5 下 exit 0。即 hitTokens 的方向是 fixture 相关的噪声级差异，不是 fts5 的系统性退化。

## 判定

**质量门槛：PASS（可转正）。** Recall@5 = 0.9753 ≥ 0.80，且与 lexical 完全持平（all/holdout 均 Δ0）；pinned/abstention/injection/redaction/leakage 等安全与契约指标全等；0 fallback；索引构建轻量（十几毫秒），查询延迟与 lexical 同量级（小语料上不足以证明收益）。

**默认后端：本轮不切换，保持 lexical。** 切默认不是「改一个常量」，而是一次需要单独评审的变更，理由按最坏后果排序：

1. **证据面不足以支撑默认切换**：v2 是单操作者、258 行的 de-identified 切片，manifest 自己声明不是一般化质量结论。fts5 的两个真实设计目标（大语料下索引的延迟收益、混合 CJK+ASCII 的覆盖/回退）在小语料上无法区分；lexical 的「任意子串 ASCII 召回」正是 fts5 有意不复现的能力（`search-backend.ts` 文件头），该风险在 v2 上没有出现，也没有被证伪。
2. **确定性门禁会立刻红**：committed baseline 是 lexical 的。把默认切成 fts5 后 `eval:retrieval:v2` 因 `hitTokens` 均值 +0.19（tolerance=0）exit 1，必须先按 fts5 重 bless baseline 并说明 delta；这是 release 级动作，不能夹带在预览评估里（`--update-baseline --backend fts5` 已被 harness 拒绝，防止误 bless）。
3. **预览面不一致**：工作台 `services/memory.search`、注入模拟器、`Adapter.buildDynamicContext` 仍不传 backend（见 `docs/todo.md` 的 FTS 预览路径条目），切默认后这些面会展示 lexical 结果，用户看到的两套检索行为不一致。
4. **没有可复现的大语料 A/B**：能复现 fts5 优势的语料（≥2 万行、混合 CJK+ASCII）尚未进入 fixture；在小语料上「打平」既不能证明转正收益，也不能证明没有回退。

### 转正（切默认）的最小变更集

1. 用大语料 fixture（保留 v2 作为回归集）重跑本文 A/B，要求：Recall@5 ≥ 0.80、ΔRecall@5（holdout）≥ -0.01、pinned/abstention/injection/redaction/leakage 全等、`searchBackendFallbacks` 为 0 或逐条解释。
2. 新增 fts5 的 baseline 并重 bless，`eval:retrieval:v2` 的 `hitTokens` 门槛按新证据重新定（不再是 lexical 的 delta-0）；`--update-baseline --backend fts5` 的禁令届时改成显式 `--bless-backend fts5` 之类的窄口子。
3. 把 live `searchBackend` 设置透传到预览面，或在 UI 标明预览为 lexical。
4. 转正后保留 lexical 作为 fallback 参照：fts5 失败必须继续回退 lexical 并审计，不得因为「默认」而把回退降级成静默。

## 残余风险

- 小语料无法暴露 fts5 在大语料上的 df 漂移与候选上限（`SEARCH_INDEX_MAX_CANDIDATES`）行为；相关列级风险（CJK bigram df、混合 script 回退）只有单测覆盖。
- `hitTokens` 的 fixture 相关波动意味着「质量打平」的结论对语料构成敏感；任何新 fixture 都要重跑本文而不是外推。
- 本评估没有测量索引在真实大 store 上的构建/回退耗时与延迟收益（只测了 258 行语料、十几到二十几毫秒的构建；本机 run-to-run 波动大于两后端差值）。
