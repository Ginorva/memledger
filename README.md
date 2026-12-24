# MemLedger (`dsh-memledger`)

[![npm version](https://img.shields.io/npm/v/dsh-memledger)](https://www.npmjs.com/package/dsh-memledger)
[![Awesome DSH Plugin listed](https://img.shields.io/badge/Awesome%20DSH%20Plugin-listed-6d8cff)](https://awesome-dsh-plugin.com/p/Ginorva/memledger/)
[![dshfind](https://dshfind.com/api/badge/Ginorva/memledger)](https://dshfind.com/api/card/Ginorva/memledger?lang=zh)

**[中文](README.md)** | **[English](README.en.md)** | **[GitHub](https://github.com/Ginorva/memledger)** | **[Gitee](https://gitee.com/ginorva/mem-ledger)** | **[npm](https://www.npmjs.com/package/dsh-memledger)**

> **问同一个问题，花更少时间、一次拿到更准确答案。**  
> 空间有地图，时间有台账——面向 AI 编程的零依赖工程记忆与**防倒车安全带**（Node.js `>= 20`）。不抢现有通用记忆插件的位置，可与 **Mnemon / Auto-Memory / Prime Memory** 等直接叠加共存；所有数据以纯文本 Markdown / JSON 保存在项目 `docs/` 目录（或仓外私密 Vault 目录）中，并在 **Claude Code、Codex、DSH、WorkBuddy、Cursor、Windsurf、Cline、OpenCode、Gemini CLI** 之间共享同一份代码骨架与决策台账。

| 你已有的 Memory 插件 | **MemLedger 补上的工程护栏** |
|---|---|
| 记住你是谁、对话偏好、历史聊过什么 | 记住**某一行/某符号为什么这样改、哪个方案曾被否决** |
| 跨会话语义召回笔记与上下文 | 改代码前 `file::symbol` 防倒车体检，改完后自动跑可验证契约 |
| 依赖模型总结，旧结论容易跟新代码打架 | 符号锚点漂移检测 + 报错命中历史信号秒召回 + 真实拦截账单 |

---

## AI 又把你上周修好的 bug 改回去了？

不用先信什么「Recall 100%」或「省了多少 token」。进你的任意 Git 仓库，先跑一行只读命令（30 秒、零写入、不装依赖）：

```bash
npx dsh-memledger autopsy
```

它会直接拿**你自己的 git 历史**吐出「这个仓最容易翻车的 3 个地方」：反复修 ≥ 2 次的热点文件、历史 `revert` / `hotfix` 倒车点，以及高频改动却没有对应测试兜底的裸奔文件。

接上之后，MemLedger 也不靠自嗨总分证明自己——它只记**能复核的抓现行账单**（`npx dsh-memledger receipts`）：

```text
🧾 最近 7 天抓现行账单：共 4 次真实拦截（防倒车 2 / 报错秒召回 1 / 契约抓真错 1 / 拦重复 0）
  - [防倒车拦截] CL-20261214-155 · lib/ledger-manager.js — 命中 repeated-repair
  - [报错秒召回] CL-20261222-173 · lib/atomic-write.js — EPERM 残锁解法直接提示
  - [契约抓真错] C-057 · mem-ledger — 退出码 1（期望 0）
```

<details>
<summary>展开查看完整能力与架构（v0.6.x）</summary>

- **代码骨架地图（Repo Map）**：AST 级提取导出符号与签名生成紧凑地图，避免新会话盲扫大文件。
- **符号级变更台账（Change Ledger）**：以 `文件::符号` 锚定“做了什么”与“为什么做 / 为什么否决”，改前预检重复修复、锚点漂移与回滚风险。
- **失败召回与可执行契约**：报错命中历史信号时秒级提示过往解法；支持 `routing / adherence / scope` 三段契约评分与有效约束数统计。
- **v0.6.0 可靠性与安全加固**：原子写 + Windows 写锁 `EPERM` 退避与残锁保护、Windows 路径大小写同一性、本地日历日与 Unicode 码点截断、读侧编码归一化、`asOf` 真时点过滤、取代关系双向标注、真实 `git commit` / 分支采集、`scope-fence` 内核路径围栏、Web 路由回环准入、托管块统一边界校验、两阶段幂等键、14 天可逆退役、append-only 人工确认记录、上下文压缩重锚定与活锁守卫。
- **v0.5.0 / v0.4.0 底座**：旁挂机器验签、`patrol`、`review --subagent`、在线 ML + Shadow 对照臂 `eval`、仓外 Vault、密钥脱敏与回扫、AES-256-GCM 加密导出、MCP `2026-07-28`、DSH `0.3.x` 适配与 **WorkBuddy** 全栈包。

</details>

---

## 👀 界面与终端预览

> 以下 DSH 视图由插件真实前端代码（`lib/client.js`）以脱敏示例数据离线渲染，终端图与 `lib/autopsy.js` / `lib/incidents.js` 输出格式保持一致。

![MemLedger DSH 看板：骨架与台账双栏视图](docs/assets/skeleton-and-ledger.png)

| 效能总览（评分环 · 实证信噪比 · 排序模型） | 契约跑分（权重 5 防踩坑用例 · 漂移与回归债务） |
| :---: | :---: |
| ![MemLedger 效能总览仪表盘](docs/assets/dashboard.png) | ![MemLedger 契约跑分面板](docs/assets/contract-suites.png) |

![MemLedger 终端体检与抓现行账单（autopsy / receipts）](docs/assets/cli-autopsy-receipts.png)

---

## 🚀 分平台安装指南

> 环境要求：**Node.js >= 20**。各平台按自身原生机制接入，均共享同一套项目本地台账。

### 1. Claude Code

**方式一：通过插件市场安装（推荐，自动配置 MCP + 失败召回 Hook + Skill）**
```bash
# GitHub
claude plugin marketplace add Ginorva/memledger
claude plugin install memledger@memledger-marketplace

# Gitee 镜像
claude plugin marketplace add https://gitee.com/ginorva/mem-ledger.git
claude plugin install memledger@memledger-marketplace
```

**方式二：通过 CLI 写入当前项目或用户配置**
```bash
# 当前项目（写入 .mcp.json、.claude/settings.json、CLAUDE.md）
npx dsh-memledger init --target claude --scope project

# 或全局用户级（按工作区自动识别）
npx dsh-memledger init --target claude --scope user
```

---

### 2. OpenAI Codex

**方式一：通过插件市场安装**
```bash
# GitHub
codex plugin marketplace add https://github.com/Ginorva/memledger.git

# Gitee 镜像
codex plugin marketplace add https://gitee.com/ginorva/mem-ledger.git
```

**方式二：通过 CLI 写入配置（`.codex/config.toml` + `AGENTS.md`）**
```bash
# 当前项目
npx dsh-memledger init --target codex --scope project

# 或全局用户级（~/.codex/config.toml + ~/.codex/AGENTS.md）
npx dsh-memledger init --target codex --scope user
```

---

### 3. DeepSeek Harness (DSH)

在 DSH 客户端的**插件市场**中搜索 `dsh-memledger` 一键安装即可。

安装后除自动注册 Agent 工具、失败自动召回与按需规则外，还会在 DSH 客户端扩展视图中提供只读看板（入口名称为「台账与地图」，随 DSH 界面扩展机制自动挂载）：
- **📊 效能总览**：工具调用、决策沉淀、实证信噪比、排序模型与风险拦截统计；
- **🗺 骨架与台账**：代码文件/导出签名浏览与决策历史检索；
- **🧪 契约跑分**：验收用例、历史分数趋势与覆盖情况（仅展示，不触发命令执行）。

---

### 4. Cursor

自动配置 `.cursor/mcp.json` 与 `.cursor/rules/memledger.mdc`：
```bash
npx dsh-memledger init --target cursor --scope project
```
如需手动配置 `.cursor/mcp.json`：
```json
{
  "mcpServers": {
    "memledger": {
      "command": "npx",
      "args": ["-y", "--package=dsh-memledger", "memledger-mcp", "--platform=cursor", "--mode=core"]
    }
  }
}
```

---

### 5. Windsurf

自动配置 MCP 与 `.windsurf/rules/memledger.md`：
```bash
# 全局 MCP（~/.codeium/windsurf/mcp_config.json）+ 项目规则
npx dsh-memledger init --target windsurf --scope user
```

---

### 6. Cline

自动配置 `.cline/mcp_settings.json` 与 `.clinerules/memledger.md`：
```bash
npx dsh-memledger init --target cline --scope project
```

---

### 7. OpenCode

自动在 `opencode.json` 中注册本地 MCP 并更新 `AGENTS.md`：
```bash
npx dsh-memledger init --target opencode --scope project
```

---

### 8. Gemini CLI

自动配置 `.gemini/settings.json` 与 `GEMINI.md`：
```bash
npx dsh-memledger init --target gemini --scope project
```

---

### 9. WorkBuddy

自动配置 `.workbuddy/mcp.json`、`PostToolUse` / `PostToolUseFailure` Hook（`.workbuddy/settings.json`）、`.workbuddy/skills/memledger/SKILL.md` 与规则文件（项目级 `AGENTS.md` / `CODEBUDDY.md`，用户级 `~/.workbuddy/rules/memledger.md`）：
```bash
# 当前项目
npx dsh-memledger init --target workbuddy --scope project

# 或全局用户级（~/.workbuddy/）
npx dsh-memledger init --target workbuddy --scope user
```
> 首次在 WorkBuddy 接入新 MCP 后，请在界面「插件 / MCP 服务器」面板中对 `memledger` 点一次 **Trust** 确认连接。也可运行 `npm run build:workbuddy-connector` 生成可直接提交 WorkBuddy Connector 开放平台的标准连接器包（`dist/workbuddy-connector/`）。

<details>
<summary>💡 提示：多平台组合初始化与状态检查</summary>

- 支持逗号组合多个平台，或用 `--target all` 一次初始化全部 8 个外部平台：
  ```bash
  npx dsh-memledger init --target cursor,opencode,gemini,workbuddy --scope project
  npx dsh-memledger init --target all --scope project
  ```
- 若通过临时 `npx` 运行 `init`，适配器会自动写入稳定的 `npx -y --package=dsh-memledger` 启动命令（也可显式传 `--npx`），避免指向失效的临时缓存目录。
- 检查当前项目的各平台配置与台账状态：
  ```bash
  npx dsh-memledger doctor
  ```
- 若全局安装 `npm i -g dsh-memledger`，可直接使用短命令 `memledger`、`memledger-mcp`、`memledger-hook`。

</details>

---

## 🤖 工具与运行模式

### 核心与扩展工具列表

| 工具 | 所属模式 | 触发时机 | 作用 |
|---|---|---|---|
| `ledger_map` | `core` / `readonly` / `full` | 探索项目 / 结构变动后 | 生成或按 `scope` 查询项目 AST 骨架地图 |
| `ledger_check` | `core` / `readonly` / `full` | 修改文件之前 | 检查目标路径/符号的历史决策、重复修复、搁置否决与回滚风险 |
| `ledger_search` | `core` / `readonly` / `full` | 排查历史原因或报错时 | 按关键词、报错特征或锚点检索台账 |
| `ledger_add` | `core` / `full` | 方案落地、搁置或回退后 | 追加决策因果记录（使用 `文件::符号` 锚点，禁用行号） |
| `ledger_verify` | `readonly` / `full` | 交付前整体检查 | 检查已落地锚点是否存活、需求链接与契约是否完整（也可通过 `npx dsh-memledger verify` 执行） |
| `ledger_requirement` | `full`（DSH 全量） | 跨多处改动或需明确验收口径时 | 建档与追踪需求文档 |
| `ledger_suite` | `full`（DSH 全量） | 改完代码 / 交付前 | 登记与运行声明式可执行验收用例 |
| `ledger_bootstrap` | `full`（DSH 全量） | 老项目首次接入 | 从 Git 历史或已有文档生成首版台账（默认不覆盖已有台账） |

### MCP 工具裁剪模式

在通过 MCP 接入时，可通过 `--mode` 控制暴露给模型的工具数量，减少首轮上下文开销：

| 模式 | 暴露工具 | 适用场景 |
|---|---|---|
| `--mode=core`（默认） | `ledger_map`, `ledger_check`, `ledger_search`, `ledger_add` | 日常开发查重与决策沉淀 |
| `--mode=readonly` | `ledger_map`, `ledger_check`, `ledger_search`, `ledger_verify` | 只读审计与代码评审 |
| `--mode=full` | 全部 8 个工具 | 需要直接管理需求与契约套件 |

### `ledger_check` 风险裁决说明

| 裁决标识 | 含义 | 建议动作 |
|---|---|---|
| `rollback-risk` | 🔴 历史修复对应的代码文件已丢失 | 立即停手核查，防止重复踩坑 |
| `anchor-rotated` | 🟠 文件仍在，但目标符号被重命名或删除 | 核对近期重构是否无意删改了原逻辑 |
| `repeated-repair` | 🟡 同一符号已发生多次修复 | 先读历次原因，避免继续叠补丁 |
| `shelved` | ⚠️ 曾尝试过但被决策搁置或否决 | 核对重启条件是否满足，勿重走老路 |
| `already-done` | 🟢 已有已落地实现且锚点存活 | 直接复用既有实现 |
| `unrecorded` | ⚪ 暂无历史记录 | 正常推进，关键改动完成后调用 `ledger_add` |
| `foreign-anchor` | ⚪ 锚点指向关联的其他仓库 | 前往对应仓库确认 |

---

## 🛡️ 权限边界与多仓共享

- **人工权威保护**：支持区分人工（`operator`）与自动化（`agent` / `tool`）记录。通过 MCP 通道调用 `ledger_add` 无法写入或覆盖 `operator` 级否决记录；需要记录最高权威的人工决策时，通过本地 CLI 执行（`--keywords` 至少需提供 2 个检索词）：
  ```bash
  npx dsh-memledger add --operator --title "禁用方案 X" --type 决策 --status 搁置 --anchor "src/auth.js::verifyToken" --why "存在并发竞态风险" --keywords "并发竞态,权限边界"
  ```
- **跨仓库聚合检索与安全隔离（`.memledger.json`）**：在工作区根目录添加 `.memledger.json`（亦兼容旧版 `.dsh/memledger.json`），即可聚合关联仓库台账、开启仓外 Vault 存储或内网/严格防泄露策略：
  ```json
  {
    "ledgers": [
      { "path": "../core/docs/变更台账.md", "label": "核心库" }
    ],
    "storage": "external",
    "redactPrivateNet": true,
    "strictSecretBlock": false,
    "review": {
      "onlyHighRisk": true,
      "uncoveredOnly": true,
      "subagent": false,
      "runner": "auto",
      "maxPerRun": 3
    }
  }
  ```

<details>
<summary>📐 展开查看：台账条目字段示例与 CLI 常用命令</summary>

### 标准条目字段（保存于 `docs/变更台账.md`）

| 字段 | 说明 | 示例 |
|---|---|---|
| **日期 / 类型 / 状态** | 变更时间、分类与当前状态 | `2026-12-01` / `修复` / `已落地` |
| **仓 / 需求** | 所属仓库与可选的需求 ID | `auth-service` / `RQ-20261201-01` |
| **背景 / 改动** | 问题背景与实际技术变更 | `高并发下令牌校验重复穿透缓存` |
| **为什么 / 取舍** | 决策依据、代价或搁置重启条件 | `使用单飞请求合并，避免下游超时雪崩` |
| **锚点** | 物理定位（`文件::符号`，禁行号） | `src/auth.js::verifyToken` |
| **信号 / 关键词** | 报错特征词与检索关键词 | `ECONNRESET` / `令牌校验, 缓存穿透` |

### CLI 常用命令
```bash
npx dsh-memledger init      --target <platform|all> [--scope project|user] [--mode core|readonly|full] [--npx] [--gitignore|--git-exclude]
npx dsh-memledger doctor    [--root <dir>]
npx dsh-memledger check     --paths <file1,file2> [--query <text>]
npx dsh-memledger map       [--scope <dir>]
npx dsh-memledger search    [--query <text>] [--detail] [--all]
npx dsh-memledger add       --title <t> --type <tp> --status <st> --anchor <a> --why <w> --keywords <k1,k2> [--operator]
npx dsh-memledger verify    [--secrets|--patrol|--probe|--review|--eval] [--apply] [--root <dir>]
npx dsh-memledger patrol    [--apply] [--probes] [--root <dir>]
npx dsh-memledger review    [<CL-id>|--pending] [--packet] [--subagent] [--runner auto|claude|codex|command|none] [--high-risk] [--uncovered-only] [--all]
npx dsh-memledger eval      [--root <dir>] [--json]
npx dsh-memledger security  [--external|--local] [--storage-root <dir>] [--migrate] [--gitignore|--git-exclude] [--ignore-ledger] [--template] [--private-net] [--strict-secret]
npx dsh-memledger export    [--out <file.enc>] [--passphrase <p>]
npx dsh-memledger import    --in <file.enc> [--passphrase <p>] [--force] [--dry-run]
```

</details>

---

## 🛠️ 本地开发与测试

```bash
git clone https://github.com/Ginorva/memledger.git && cd memledger
# 或 Gitee 镜像：git clone https://gitee.com/ginorva/mem-ledger.git && cd mem-ledger
npm test
```

---

## 🏛️ 致敬与参考

- **[Aider](https://github.com/paul-gauthier/aider)**：Repo Map 骨架压缩理念
- **[Mem0](https://github.com/mem0ai/mem0) & ADR**：负向记忆（Negative Memory）与架构决策记录范式
- **[DeepSeek Harness](https://github.com/deepseek-ai)**：插件生态与工具契约规范

---

## 📄 License

MIT License © 2026 Ginorva / MemLedger Contributors
