# Qling 9.0 — 长程任务与长文档智能基线审计及 GitHub 源码对标报告

- **日期**：2026-11-25
- **仓库**：`D:\Projects\Active\AI\qling`（分支 `codex/first-run-auth`，基线 `HEAD ed75f65` + Core 5.0 / Computer Use 8.0 工作树）
- **REA 工具边界**：本机源码仓库完整可读，按 REA 规范跳过二进制逆向，采用静态依赖分析（`dep-layers.mjs --strict`）、源码路径追踪与实机环境探测。

---

## 1. 本地基线审计

### 1.1 Track A（Long-Horizon Agent Execution）现状与系统性瓶颈
| 能力域 | 现有实现 | 已具备能力 | 9.0 识别的核心缺口 |
|---|---|---|---|
| **任务契约与目标完整性** | `src/plan/task-plan.ts` | `baselineObjectiveHash`（目标哈希） | 缺少不可变 **Tier 0 `TaskContract`**（结构化约束、必需输入、交付物、验收条件、受保护区域、预算）及阶段性确定性 `GoalIntegrityChecker`。 |
| **分层依赖规划** | `src/plan/task-plan.ts`, `src/mission/manager.ts` | 扁平 `steps[]`、`Mission.dependsOn` | 缺少 4 层分层任务依赖图（`Mission → Milestone → Subtask → Action`）、节点级前置条件/输入输出/副作用分类、依赖失败传播与保留已验证成果的自适应重规划。 |
| **持久检查点与恢复** | `src/runtime/run-checkpoint.ts`, `src/execution/recovery-controller.ts` | WAL、副作用未知阻断 | 缺少统一的多层上下文分层（Tier 0–4）、按需 Rehydration 与长程漂移检测（目标偏移、约束丢失、重复执行已完成节点、跳过未完成节点）。 |

### 1.2 Track B（Long-Document Intelligence）现状与系统性瓶颈
| 能力域 | 现有实现 | 9.0 识别的核心缺口 |
|---|---|---|
| **文档解析（PDF/DOCX/MD/HTML/CSV/XLSX/PPTX）** | 无专用解析引擎（仅 `src/tools/read.ts` 纯文本按行读） | 无法结构化解析 PDF（页码、标题层级、表格、图片、扫描页检测）与 DOCX（标题样式、段落/Run、表格、页眉页脚、编号、受保护区域）。 |
| **Document AST & 分层检索** | 无 | 缺少统一 Document AST、结构感知分块（Structure-Aware Chunking）、`Document → Chapter → Section → Chunk → Evidence Span` 分层索引与混合检索（BM25 + 精确数字/术语 + 跨章节检索）。 |
| **跨章节推理与矛盾检测** | 无 | 缺少全局文档地图（Global Document Map）、跨章节数值/口径矛盾检测与统一 `EvidenceRegistry`（禁止虚构页码与来源）。 |
| **高保真局部编辑与渲染验证** | 无 | 缺少基于原始 DOCX XML 的局部编辑（Surgical Editing）、受保护区域哈希前后校验（如"封面不变"）、真实渲染页数统计与输出完整性校验。 |

### 1.3 本机 Windows 11 文档运行环境实测
- **Python 3.12**：已安装 `pymupdf` (`fitz`)、`pdfplumber`、`pypdf`、`python-docx`、`openpyxl`、`python-pptx`、`lxml`、`PIL`、`pytesseract`、`win32com`。
- **外部渲染器**：`soffice` / `libreoffice` / `pdftoppm` / `tesseract` CLI 未在 PATH 中；`pymupdf` 可原生完成 PDF 渲染与真实页数统计，DOCX 在无 Word/LibreOffice 时可进行 XML 结构与样式完整性校验并诚实标注真实渲染页数受限边界（或调用已安装的 Word COM `win32com` 导出 PDF 后由 `pymupdf` 统计真实页数）。

---

## 2. GitHub 成熟项目源码对标（已核验 Commit SHA）

### 2.1 Track A：长程任务执行对标
| 项目 | 仓库 | 核验 Commit SHA (`HEAD`) | 核心模式与 Qling 9.0 吸收决策 |
|---|---|---|---|
| **LangGraph** | `langchain-ai/langgraph` | `7830b91a24e657a8167e2dbf40c3fa5a77ef5d93` | 状态图节点检查点、Interrupt/Resume、不可重复副作用隔离 → 吸收为 Qling 9.0 `TaskDag` + `RecoveryReconciliation`。 |
| **OpenHands SDK** | `OpenHands/software-agent-sdk` | `45cf668c5e2af38c6cc8c2eb6ae4f0d6f828e4c3` | 事件驱动状态、Condensation 确定性状态栏 → 吸收为 Tier 0–4 上下文分层与结构化压缩校验。 |
| **Temporal** | `temporalio/temporal` | `c70df1608ab79154dda9d22ab5abc2078725abb3` | Durable Execution、幂等 Activity 边界与状态对账（不引入其服务端，仅吸收本地持久化对账模式）。 |
| **OpenAI Agents SDK** | `openai/openai-agents-python` | `91fb508a8931016efa793b033147d08cd20308cf` | Runner 生命周期、Guardrails 与结构化契约校验。 |
| **Microsoft Agent Framework（前提纠偏）** | `microsoft/autogen` (`83909851`) & `microsoft/semantic-kernel` (`ff22ec32`) | 已核验 | `microsoft/agent-framework` 仓库不存在，以官方 `autogen` 与 `semantic-kernel` 替代对标。 |

### 2.2 Track B：长文档智能系统对标
| 项目 | 仓库 | 核验 Commit SHA (`HEAD`) | 许可证 / Windows 适配性 | Qling 9.0 吸收模式（不整包引入） |
|---|---|---|---|---|
| **Docling** | `docling-project/docling` | `5bfd7c18efad03efa2b48ff6716f222369e5c1b6` | MIT / 重模型依赖 | 统一 **DoclingDocument AST**（Section/Heading/Paragraph/Table/Figure/PageBreak + 坐标与页码溯源）。 |
| **PyMuPDF** | `pymupdf/PyMuPDF` | `938f5a4c8cdbe502a09ca95ab6dab624b4abfebe` | AGPL/Commercial / 本机已装 | 轻量高速版面感知 PDF 解析（字号分级识别标题、表格/图片计数、扫描页检测、页面渲染与真实页数）。 |
| **Marker** | `datalab-to/marker` | `b578dc88412984b7531bd4a5b4886eb2d2c58da1` | GPL-3.0 / GPU 重依赖 | 仅借鉴阅读顺序与扫描页降级策略，不引入 GPL 依赖。 |
| **Unstructured** | `Unstructured-IO/unstructured` | `2653935aa783e72b89b345cf63a74324962cdd75` | Apache-2.0 / 依赖较重 | 借鉴按格式分派解析器 + 结构感知分块（by-title chunking）。 |
| **LlamaIndex** | `run-llama/llama_index` | `99d7433f6f71888951379ccca9294e272442c832` | MIT / Python 框架 | 借鉴 `Document → Chapter → Section → Chunk` 分层索引与 Metadata 过滤检索。 |
| **Haystack** | `deepset-ai/haystack` | `279a24d914fdf80efe6a8edecbf1e85d8398a140` | Apache-2.0 / Python 框架 | 借鉴混合检索（BM25 + 精确数值/术语匹配 + 分数融合）。 |
| **Microsoft GraphRAG** | `microsoft/graphrag` | `34b2b67ae4601ad0b47bcd179fbe3f2a23aa0857` | MIT / 高 LLM 成本 | 借鉴 Global Document Map 导航 + 跨章节实体/指标一致性核查，避免高昂全图构建成本。 |

### 2.3 参考评测基准核验
- **长上下文/文档问答**：LongBench / LongBench v2（MIT）、RULER（Apache-2.0）、QASPER（CC-BY-4.0）、FinanceBench（Apache-2.0）——适合评估检索召回与引用溯源，但**不能替代高保真 DOCX 局部编辑、受保护区域完整性与真实分页验证**。
- **长程代理**：SWE-bench / Terminal-Bench —— 适合评估多步代码与工具恢复。
- Qling 9.0 将构建**本地可复现的双轨基准套件**（`scripts/eval-qling-9.mjs`），覆盖合成长任务（20+/50+ 步依赖、约束漂移、中断恢复、副作用对账）与真实 PDF/DOCX/Markdown 长文档（50–150+ 页合成多章节/多表格/含矛盾指标 PDF、带受保护封面与样式的 DOCX 局部手术式编辑与真实渲染校验）。
