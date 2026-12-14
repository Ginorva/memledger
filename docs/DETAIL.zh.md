# MemLedger (`dsh-memledger`)

![左侧代码骨架地图，右侧决策台账卡片，以决策图谱连接](preview.svg)

面向 AI 编程的**空间代码地图 + 时间变更台账**双闭环工程记忆插件，台账数据纯文本保存在项目 `docs/` 目录中，可在 **DSH、Claude Code、Codex、Cursor、Windsurf、Cline、OpenCode、Gemini CLI** 之间共享。

- **代码骨架地图（`ledger_map`）**：提取导出符号与签名生成紧凑地图，不全盘扫代码即可定位模块边界。
- **符号级变更台账（`ledger_check` / `ledger_add` / `ledger_search`）**：以 `文件::符号` 为锚点沉淀“做了什么”与“为什么做 / 为什么否决”，改前预检重复修复、搁置否决与符号漂移/回滚风险。
- **失败自动召回与可执行契约（`ledger_verify` / `ledger_suite`）**：命令报错命中历史信号时自动提示过往解法；关键逻辑可绑定轻量声明式断言防回归。
- **DSH 只读看板（「台账与地图」）**：在客户端扩展视图中展示效能统计、骨架与决策检索、契约跑分趋势。
- **v0.4.0 核心加固**：兼容 DSH `0.3.0-rc.1` 与 MCP `2026-07-28`，具备写前 `pending` 回执、写侧脱敏与只读回扫、作用域强制过滤、旁挂组级哈希链重放、引用真采纳（`ledger_cite`）、TIMR 接口错配诊断及 Freehand 极简无流程 `descriptive` 规则变体。
