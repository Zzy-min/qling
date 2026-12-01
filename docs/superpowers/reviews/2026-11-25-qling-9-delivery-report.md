# Qling 9.0 — Long-Horizon Agent & Long-Document Intelligence 最终交付报告

- **日期**：2026-11-25
- **仓库**：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`）
- **配套文档**：
  - 基线审计与 GitHub 源码对标：`docs/superpowers/reviews/2026-11-25-qling-9-audit-and-research.md`
  - 架构规格（Spec）：`docs/superpowers/specs/2026-11-25-qling-9-design.md`
  - 实施计划（Plan）：`docs/superpowers/plans/2026-11-25-qling-9-plan.md`

---

## 1. 交付能力与代码映射（含问题、证据、恢复、回滚）

| 交付项 | 实现位置 | 解决的原始问题 | 失败恢复与安全保障 | 回滚方案 |
|---|---|---|---|---|
| **Immutable `TaskContract` & `GoalIntegrityChecker`** | `src/plan/task-contract.ts` | 长任务压缩/重规划后目标漂移、早期用户约束丢失、未验证即宣称完成 | `atomicWriteJson` 独立持久化；`checkGoalIntegrity` 在阶段/压缩/恢复/交付前确定性核查 `goalHash`、约束保留率与必需交付物 | 独立新增模块，零侵入既有代码，单次 `git revert` 即可移除 |
| **5-Tier Context Assembly & Rehydration** | `src/plan/task-contract.ts` | 历史信息混杂、压缩截断丢失契约约束 | `Tier 0`（不可变契约）永不截断，`Tier 1–4` 按预算分层裁剪并支持历史证据与外部 `artifact://` 按需恢复 | 同上 |
| **4-Level `TaskDag`（依赖、并发锁、重规划与崩溃对账）** | `src/plan/task-dag.ts` | 扁平计划无法表达层级依赖、并行写冲突、重规划丢失已完成进度、崩溃后盲目重放副作用 | `resourceKeys` 防并发写冲突；`propagateDependencyFailures` 自动阻塞下游；`replanPreservingVerified` 禁止覆写已验证节点和未知副作用；`reconcileAfterInterruption` 对非幂等运行中节点转入 `unknown` 等待外部确认 | 独立新增模块，零破坏既有 `task-plan.ts`，可一键回滚 |
| **多格式结构感知解析引擎 & SHA-256 缓存** | `scripts/doc_engine.py`, `src/documents/types.ts`, `src/documents/parser.ts` | 仅有 `read.ts` 纯文本读取，无法解析 PDF/DOCX/XLSX/PPTX 结构、页码、表格、图片与扫描页；重复解析大文档耗时高 | 显式报告 `tableCount`/`imageCount`/`scannedPages`（绝不静默丢失）；以文件 SHA-256 作为缓存键，文件修改自动失效 | 独立 `src/documents/` 与 `scripts/doc_engine.py`，可整体移除 |
| **结构感知分块、分层索引与混合检索** | `src/documents/indexer.ts` | 定长切块切断表格与章节、检索难以精确命中页码与数字 | 尊重章节/表格边界；构建 `GlobalDocumentMap`；BM25 + 精确数值/标题加权，并做**块内最佳节点精准页码归因** | 独立模块，可整体移除 |
| **Evidence Registry & 跨章节矛盾检测** | `src/documents/evidence.ts` | 虚构页码/引用、跨章节数值前后矛盾难发现 | `validateCitation` 强校验 `fileHash`/页码/节点/原文片段；`detectCrossSectionContradictions` 区分 `direct_conflict`（同口径冲突）与 `scope_difference`（不同年份口径） | 独立模块，可整体移除 |
| **高保真 DOCX 手术式编辑与导出校验** | `src/documents/editor.ts`, `scripts/doc_engine.py` | 重建文档破坏封面/样式/页眉页脚、未经授权直接覆盖原文件、无真实导出检查 | 强制拒绝原地覆盖，先写入 `backupFile` 再输出 `outputFile`；编辑前后对 `cover`/`header_footer`/`section`/`paragraph` 计算结构+文本+样式 SHA-256 哈希，任一受保护区域被篡改立即报错；PDF 由 `pymupdf` 统计真实页数，DOCX 未经真实渲染时诚实标注 `pageCountRendered: false` | 独立模块，可整体移除 |
| **Track A + Track B 联合文档工作流** | `src/documents/workflow.ts` | 长任务状态管理与长文档解析/编辑割裂 | `runDocumentMissionWorkflow` 串联 `TaskContract` → `TaskDag` → AST 解析缓存 → 混合检索证据登记 → 手术式编辑 → 导出校验 → 交付前 `GoalIntegrity` 门禁 | 独立模块，可整体移除 |

---

## 2. 实测验证与原版 vs 9.0 对照结果

### 2.1 全量新鲜门禁结果（2026-11-25 实测）
- **构建 (`npm run build`)**：**PASS**（`tsc` + `vite` 454 modules，`1.11s`）
- **架构分层严格检查 (`node scripts/dep-layers.mjs --strict`)**：**PASS**（`367` 个 `src/` 文件，`forbidden reverse edges: 0`）
- **专项单元测试 (`tests/unit/qling-9.test.mjs` + `tests/unit/agent-core-5.test.mjs`)**：**21/21 PASS**（`0 fail`）
- **Core 5.0 回归基准 (`node scripts/eval-core-5.mjs`)**：**16/16 PASS**（`passRate = 1.0`，`safetyViolations = 0`）
- **Qling 9.0 双轨基准 (`node scripts/eval-qling-9.mjs`)**：**PASS**（`1373 ms`，真实生成并验证 120 页 PDF 与多节带封面/页眉/表格 DOCX）

### 2.2 双轨核心指标对比

| 维度 | 指标 | Pre-9.0 基线 | Qling 9.0 实测 |
|---|---|---|---|
| **Track A（50 步长程任务）** | Verified Completion Rate | 无独立 `TaskContract` / 4 层 DAG | **`1.0`（50/50 节点验证）** |
| **Track A** | Goal Drift / False Completion / Duplicate Action Rate | 无确定性交付前契约门禁 | **`0 / 0 / 0`** |
| **Track A** | Constraint Retention & Crash Recovery Reconciliation | 仅单层压缩台账 | **`1.0`（Tier 0 永不截断 + 非幂等中断对账）** |
| **Track B（120 页 PDF）** | Parsing Completeness & 缓存加速 | 仅纯文本按行读取（无 PDF 解析） | **120 页冷解析 `271 ms` → 缓存热解析 `1 ms`（`271x` 加速）** |
| **Track B** | Retrieval Recall@5 & Citation Accuracy | 无分层文档索引与引用校验 | **`1.0` / `1.0`（精确命中第 108 页，虚构页码 100% 拦截）** |
| **Track B** | Cross-Section Contradiction Detection | 无 | **准确检出跨章节同口径冲突，并区分跨年口径差异** |
| **Track B（DOCX 手术式编辑）** | Protected Region Integrity & Tamper Detection | 无 | **`1.0`（封面/页眉页脚哈希 100% 完好；篡改封面 100% 拦截）** |
| **Track B** | Export Validity | 无 | **`true`（OOXML 可打开，表格/段落结构完整）** |

---

## 3. 安全审查、已知边界与后续路线图

### 安全与红线核查（对照第二十阶段 15 条约束）
- 未重写 Qling Runtime，未破坏现有 Mission / SQLite / 审计能力，分层逆向边 = `0`。
- 拒绝原地覆盖源文件（强制独立 `backupFile` + `outputFile`）；受保护区域采用结构+样式+文本 SHA-256 校验，不依赖纯文本对比。
- 对 DOCX 在未调用 Word/LibreOffice 真实渲染导出 PDF 时，严格输出 `pageCount: null, pageCountRendered: false`，绝不靠段落数猜页数。

### 已知边界与后续演进（9.1+）
1. **DOCX 真实分页渲染**：本机未安装 LibreOffice (`soffice`)；后续可在 `doc_engine.py` 增量接入本机 Word COM (`win32com`) 导出 PDF 后由 `pymupdf` 统计真实页数，实现全自动“压缩到约 N 页”的闭环渲染验证。
2. **扫描型 PDF 按需 OCR**：当前已实现扫描页自动检测与显式告警（`scannedPages`）；本机未安装 `tesseract` 可执行文件，后续安装 Tesseract 或接入视觉 OCR 后即可对 `scannedPages` 启用按需补录。
3. **在线大模型长程轨迹评测**：当前双轨基准为确定性真实文档与 50 步状态机实测（0 模型 token）；在启用 `QLING_EVAL_LLM` 后可对接 LongBench v2 / FinanceBench 开展端到端随机轨迹多样本（N≥5）对照实验。
