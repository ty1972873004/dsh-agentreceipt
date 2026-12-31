# dsh-agentreceipt

**给 DeepSeek Harness（DSH）的 AgentReceipt 插件：每轮对话结束自动生成一张验收回执——改了什么、有没有越界、测试跑没跑、花了多少 token 和费用。**

[AgentReceipt](https://github.com/ty1972873004/agentreceipt) 是一个确定性的「AI 编程代理验收单」工具：读取 git 改动、跑测试命令、解析会话日志。`dsh-agentreceipt` 把它接进 DSH：不需要手动执行命令，每个 `turn/end` 自动为这一轮生成回执，写到 `~/.dsh/agentreceipt/`（可配置），并在 DSH 日志里输出一行摘要。

## 它和 DSH 里已有回执/账本插件的区别

| 插件 | 关注点 |
|---|---|
| `dsh-receipt` / `dsh-receipts` | 执行轨迹回执、会话日志用量与影响报告 |
| `dsh-cost-ledger` | 逐轮 token / 费用台账与悬浮面板 |
| **`dsh-agentreceipt`** | **验收结论**：改动分类、任务范围外文件、测试证据（本轮实际跑过的测试命令 / 退出码 / 可选复跑）、风险规则、`PASS` / `NEEDS REVIEW` / `FAIL`，并把 token、模型、工具调用、命令与费用作为「交付账单」附在同一张回执里 |

它不重复做仪表盘，也不做会话审计；它回答的是「这一轮 agent 的交付能不能收」。

## 功能

- **每轮自动出回执**：监听 `session/event` 的 `turn/end`，取本轮事件切片（`turn/start` … `turn/end`），不会把历史对话混进回执。
- **验收内容**：git 改动分类与统计、范围检查（`scope.out-of-scope`、`scope.large-change`）、敏感文件 / 配置改动 / 新依赖 / 测试被删或跳过 / 缺少测试等规则、`PASS` / `NEEDS REVIEW` / `FAIL` 结论。
- **会话成本**：从本轮 `assistant/message`（或 `assistant/chunk` 的 usage）聚合 input / output / cache / reasoning tokens，模型取自 `request/header`；命令与工具调用取自 `tool/call` 与 `tools/result`；结合仓库 `.agentreceipt.yml` 的 `session.pricing` 估算费用。
- **测试证据**：默认不重跑测试（`testEvidence.status: skipped`），把本轮 `tool/call` 里跑过的命令列在 `Commands run`；开启 `runTests` 后会用仓库测试命令（或 `testCommand`）实际运行并记录退出码与通过数。
- **落盘文件**：
  - `<outputDir>/latest.json`、`latest.md` —— 最近一轮回执
  - `<outputDir>/<时间>-<sessionRef>-turn-<n>.json|md` —— 每轮历史回执
  - `<outputDir>/index.jsonl` —— 一行一条索引（时间、结论、文件数、测试状态、费用）
- **失败安全**：不在 git 仓库、配置非法等错误只写 warning 日志，不影响 DSH 会话。

## 安装

先安装 [AgentReceipt](https://github.com/ty1972873004/agentreceipt)（本插件依赖 npm 包 `agentreceipt@^0.2.0`），然后：

```bash
dsh plugin --profile web add dsh-agentreceipt
```

确认该 profile 的 `package.json` 里 `dsh.profile.bundles` 包含 `dsh-agentreceipt`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-agentreceipt"]
    }
  }
}
```

重启 DSH 即可。也可以在 DSH 的 Plugins 页面搜索 `dsh-agentreceipt` 安装。

> 插件安装在 profile 的 `node_modules` 里，`npm install -g` 不生效。

## 配置

在 profile 的 patch 层（或 `cordis.patch.yml`）里配置插件条目：

```yaml
- insert:
    - id: agentreceipt
      name: 'dsh-agentreceipt'
      config:
        outputDir: ~/.dsh/agentreceipt   # 默认 $DSH_HOME/agentreceipt
        runTests: false                  # true = 每轮结束实际运行测试命令
        testCommand: ""                  # 留空 = 使用仓库配置或自动探测（npm test / pytest / make test）
```

费用估算使用被检查仓库根目录的 `.agentreceipt.yml`：

```yaml
session:
  pricing:
    deepseek-v4.1-flash: { input: 0.28, output: 0.42, cache_read: 0.07 }
    claude-sonnet-4-5: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }
```

没有匹配定价时回执仍会给出 token 数，费用显示为 `not available`。

## 回执示例

`latest.md` 节选：

```markdown
<!-- agentreceipt -->
# AgentReceipt

**Conclusion: NEEDS REVIEW**

**Task:** change a to 2 and run the tests

## What changed

**Total:** 1 file, +1 / -1
- Source: 1 file, +1 / -1

| File | Category | Status | + | - |
|---|---|---|---|---|
| `src/app.js` | source | modified | 1 | 1 |

## Scope

- **Assessed:** no — task mentions no changed path or module

## Test evidence

- **Status:** skipped

## Session & cost

- **Source:** dsh (session session-test-1)
- **Model:** deepseek-v4.1-flash
- **Tokens:** 1,500 input / 300 output / 40 reasoning
- **Estimated cost:** $0.0006 (from configured pricing)
- **Tool calls:** 1
- **Duration:** 6s
- **Commands run:** `npm test`

## Findings

| Severity | Rule | Title | Details |
|---|---|---|---|
| medium | `tests.missing` | Source changes without tests | No related test changes for: src/app.js |
```

## 限制

- 只对插件加载期间发生的实时 `turn/end` 生成回执，不回溯历史会话。
- 依赖 DSH 的 session / tools 事件结构（当前在 DSH 0.4.0-rc.2 上开发）；DSH 仍是 developer preview，升级后如事件字段变化需要适配。
- 费用是估算值，实际账单以 provider 为准；Claude Code 的 `cost-state` 权威费用由 `agentreceipt` CLI 读取，DSH 侧没有该字段。
- 不在 git 仓库里的工作区不会生成回执，只记录 warning。

## 开发

```bash
npm install
npm test
```

测试用 `node --test`，覆盖事件切片、任务提取、usage / 工具调用聚合，以及真实临时 git 仓库上的回执写入。

## License

MIT

---

## English summary

`dsh-agentreceipt` is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that hooks `session/event` (`turn/end`) and `tools/result`, builds an [AgentReceipt](https://github.com/ty1972873004/agentreceipt) for every turn (what changed, scope, test evidence, tokens, cost, tool calls), and writes `latest.json` / `latest.md`, per-turn receipts, and `index.jsonl` to `$DSH_HOME/agentreceipt` (configurable). Install with `dsh plugin --profile <name> add dsh-agentreceipt` and add `dsh-agentreceipt` to `dsh.profile.bundles`.
