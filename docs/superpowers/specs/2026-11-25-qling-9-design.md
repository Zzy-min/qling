# Qling 9.0 — Long-Horizon Agent & Long-Document Intelligence 架构规格（Spec）

- **日期**：2026-11-25
- **状态**：Approved for Implementation
- **分层纪律**：严格遵循 `scripts/dep-layers.mjs --strict`（`forbidden reverse edges: 0`）。

---

## Track A：Long-Horizon Agent Execution（`src/plan/`）

### 1. Immutable `TaskContract` & `GoalIntegrityChecker`（`src/plan/task-contract.ts`）
- **数据结构 `TaskContract`**：
  - `contractId`, `missionId`, `originalGoal`, `goalHash`（不可变 SHA-256）, `userConstraints[]`, `requiredInputs[]`, `deliverables[]`, `acceptanceCriteria[]`, `protectedRegions[]`, `riskBoundaries[]`, `budget`（`maxWallClockMs`, `maxTokens`, `maxModelCalls`, `maxToolCalls`, `maxCostUsd`, `maxRepairAttempts`, `maxConcurrency`）, `unresolvedQuestions[]`, `createdAt`, `version`。
  - 持久化：基于 `atomicWriteJson` 落盘，支持加载与版本化校验；禁止上下文压缩或重规划悄悄修改 `goalHash` 或静默删除 `userConstraints`。
- **`checkGoalIntegrity(contract, snapshot)`**：
  - 在任务分解后、阶段完成后、计划变更后、上下文压缩后、恢复后、最终交付前运行确定性核查：
    - 校验 `goalHash` 一致性（目标漂移检测）；
    - 校验所有 `userConstraints` 是否仍在保留集（约束丢失检测）；
    - 校验所有必需 `deliverables` 与 `acceptanceCriteria` 是否达到 `verified`（虚假完成拦截）；
    - 检测重复执行已完成节点或跳过未满足前置条件的节点（漂移检测）。
- **5-Tier Context Assembly & Rehydration（`assembleTieredContext`）**：
  - `Tier 0`：Immutable `TaskContract`（永不裁剪）；
  - `Tier 1`：Active Working Context（当前步骤、活跃文件、近期工具结果）；
  - `Tier 2`：Mission State（阶段进度、已验证成果、已知失败、待办）；
  - `Tier 3`：Retrievable History（按需从历史/证据索引恢复，不靠模糊摘要猜测）；
  - `Tier 4`：External Artifacts（内容哈希引用 `artifact://sha256/...`，按需 rehydrate）。

### 2. Hierarchical `TaskDag`（`src/plan/task-dag.ts`）
- 支持 4 层层级结构：`mission` → `milestone` → `subtask` → `action`。
- 每个节点 `TaskDagNode` 包含：`id`, `level`, `parentId`, `objective`, `preconditions[]`, `dependsOn[]`, `inputs[]`, `outputs[]`, `status`（`pending | ready | running | verified | failed | blocked | skipped`）, `verification`, `retryPolicy`, `sideEffect`（`none | workspace | process | network | external`）, `idempotent`, `sideEffectStatus`（`none | committed | unknown`）, `artifactRefs[]`。
- 核心能力：
  - `getRunnableNodes(maxConcurrent)`：仅返回所有 `dependsOn` 均为 `verified` 且资源不冲突的节点；
  - `propagateDependencyFailures()`：上游节点 `failed` 时自动将下游依赖节点标记为 `blocked` 并记录原因；
  - `replanPreservingVerified(reason, updates)`：触发重规划时**强制保留所有已 `verified` 节点和已提交/未知副作用记录**，防止从头重做或重复副作用；
  - `reconcileRecoveryState()`：恢复时识别 `sideEffectStatus === "unknown"` 节点，禁止自动重试并标记需人工核查/外部状态对账。

---

## Track B：Long-Document Intelligence（`src/documents/` + `scripts/doc_engine.py`）

### 3. Document AST & Structure-Aware Parser（`src/documents/types.ts`, `src/documents/parser.ts`, `scripts/doc_engine.py`）
- **统一 `DocumentAST`**：
  - 支持格式：`pdf`, `docx`, `md`, `txt`, `html`, `csv`, `xlsx`, `pptx`。
  - 节点类型：`document | section | heading | paragraph | table | figure | caption | list | equation | footnote | reference | page_break`。
  - 每个节点保留：`nodeId`, `type`, `sourceFile`, `page`, `sectionPath[]`, `text`, `style`, `bbox?`, `parentId`, `offset`, `confidence`。
  - **文档类型识别**：自动识别 `text_pdf | scanned_pdf | hybrid_pdf | table_heavy | structured_docx | markdown | html | tabular | presentation`，并在 PDF 解析时显式报告表格数、图片数、低文本扫描页列表（绝不无提示丢失）。
  - **内容哈希解析缓存**：以文件 SHA-256 + 解析器版本作为缓存键，文件变更后自动失效，避免重复解析数百页文档。

### 4. Structure-Aware Chunking, Hierarchical Index & Hybrid Retrieval（`src/documents/indexer.ts`）
- **结构感知分块**：按章节/标题层级、段落与表格完整边界切块（禁止暴力定长截断表格或跨章节拼接），每块绑定精确 `page`、`sectionPath`、`nodeIds`。
- **多层索引**：`Document → Chapter → Section → Chunk → EvidenceSpan`，生成 `GlobalDocumentMap`（章节目录、表格索引、关键指标摘要）。
- **混合检索（`hybridSearch`）**：融合 BM25 词频评分 + 精确数字/术语/章节标题加权 + 元数据过滤（`pageRange`, `sectionPrefix`, `nodeTypes`），返回带 `citation`（`file`, `page`, `sectionPath`, `nodeId`, `quote`）的排序结果。

### 5. Evidence Registry, Cross-Section Contradiction Detection & Citation Grounding（`src/documents/evidence.ts`）
- **`EvidenceRegistry`**：登记每条事实的 `evidenceId`, `sourceFile`, `fileHash`, `page`, `sectionPath`, `nodeId`, `quote`, `retrievalMethod`, `verified`, `timestamp`。
- **`validateCitation(citation, ast)`**：强校验引用指向的页码、节点与原文片段确实存在于 AST 中，拦截虚构页码/虚构数据。
- **`detectCrossSectionContradictions(ast)`**：抽取跨章节同指标数值（支持中文/英文指标名 + 数值/单位/年份），区分**同口径冲突**（真实矛盾）与**不同年份/口径差异**（合理差异）。

### 6. High-Fidelity Surgical Document Editing & Export Validation（`src/documents/editor.ts` + `scripts/doc_engine.py`）
- **`EditSpec`**：`sourceFile`, `backupFile`（强制自动备份原文件，绝不未经授权直接覆盖）, `outputFile`, `operations[]`（`replace_paragraph`, `update_section`, `update_table_cell`, `append_to_section`, `delete_paragraph`）, `protectedRegions[]`（如 `"cover"`, `"header_footer"`, 指定标题/段落索引）。
- **DOCX 手术式编辑（Python `python-docx`）**：直接操作原始 OOXML 段落/Run/单元格，保留样式、字体、表格、页眉页脚与图片；编辑前后对每个受保护区域计算结构+文本+样式 SHA-256 哈希，任一受保护区域被意外改动即判定失败。
- **渲染与导出验证（`validateDocumentExport`）**：
  - 校验输出文件存在、格式可打开（`zipfile` + `python-docx` / `pymupdf`）、章节覆盖、表格/图片数量一致、受保护区域 100% 完好；
  - 对 PDF 由 `pymupdf` 统计真实页数并支持页面渲染验证；对 DOCX 若本机具备 Word COM / LibreOffice 则真实渲染导出 PDF 后统计真实页数，否则诚实标记 `pageCountRendered: false`（严禁通过段落数猜页数）。

---

## 联合工作流与双轨评测（`src/documents/workflow.ts`, `tests/unit/qling-9.test.mjs`, `scripts/eval-qling-9.mjs`）
- **Document Mission Workflow**：把 Track A（`TaskContract` + `TaskDag` + `GoalIntegrityChecker` + Checkpoint）与 Track B（`DocumentAST` + `HybridSearch` + `EvidenceRegistry` + `SurgicalEdit` + `ExportValidation`）无缝串联，支持中断恢复后复用已验证的解析缓存与里程碑。
- **专项双轨评测（`scripts/eval-qling-9.mjs`）**：
  - 长任务：20+ 步 / 50+ 步 DAG 依赖、目标漂移拦截、约束丢失拦截、副作用未知恢复对账、重规划保留已验证成果；
  - 长文档：60 页合成多章节多表格含跨章节矛盾 PDF（验证解析完整性、缓存加速、混合检索 Recall@5 / MRR、矛盾检测、引用落地防幻觉）、复杂多节含受保护封面/表格/页眉页脚 DOCX 手术式编辑与受保护区域哈希验证。
