# Slack Codex

用 Slack 控制本机 Codex 的 Socket Mode bridge。Slack 侧使用官方 Bolt for JavaScript；Codex 侧通过本机 `codex app-server` 的双向 JSON-RPC 接口创建和恢复 thread、流式接收工具活动，并将审批请求路由到 Slack。每个 Slack 线程映射到一个可恢复的 Codex thread；服务重启后映射保存在本地 `state/threads.json`。

Codex 运行期间会通过 Slack 原生 streaming API 更新同一条回复：工具调用以 task card 时间线显示，最终回复使用 Slack 的标准 Markdown 渲染。需要额外权限时，Slack thread 会显示带批准/拒绝按钮的请求；仅发起任务的 Slack 用户可以审批，批准仅对当前请求生效，5 分钟无人处理则自动拒绝。Slack 的 `markdown_text` API 字段会在服务端转换和渲染 Markdown；本项目不另加 mrkdwn 转换依赖。任务期间的 Slack Agent Session 提供原生 Stop 按钮。

## 需求

- Node.js 20+
- 本机已安装并登录 Codex CLI（`codex`）
- Slack App 的 Bot Token（`xoxb-...`）和 App-Level Token（`xapp-...`）

## 安装和运行

```sh
npm install
cp .env.example .env
# 编辑 .env，填好 token、授权 Slack 用户 ID 和 CODEX_WORKDIR
npm run dev
```

也可以编译后运行：

```sh
npm run build
npm start
```

`CODEX_WORKDIR` 默认是本项目根目录。建议显式设为你希望 Codex 操作的本机 Git 仓库。App-server 使用 `workspace-write` 沙箱与 `on-request` 审批；项目级 Codex 配置来自 `CODEX_WORKDIR/.codex/config.toml`，全局登录和模型配置沿用当前系统用户的 `~/.codex`。

## Slack App 设置

1. 在 [Slack API](https://api.slack.com/apps) 用 **Your App Manifest** 创建 App，粘贴本项目的 `slack-app-manifest.json`。
2. 在 **Basic Information → App-Level Tokens** 创建带 `connections:write` scope 的 token，填入 `SLACK_APP_TOKEN`。
3. 安装 App 到 Workspace，将 Bot Token 填入 `SLACK_BOT_TOKEN`。
4. Manifest 已声明 Agent View、Socket Mode 和需要的 Bot Events。邀请 Bot 到使用频道；可用 `SLACK_ALLOWED_USER_IDS` 限定用户，并可用 `SLACK_ALLOWED_CHANNEL_IDS` 限定频道。

如果是更新已有 App，保存 manifest 后重新安装到 Workspace，以应用新增的 Bot scopes。

在频道中 `@mention` Bot 开始任务；同一 thread 中再次 mention 会恢复该 Codex 会话。也可以在 Bot 的 Messages/DM 页面直接发消息。任务运行时可点击 Slack 原生 Stop 按钮中止 Codex。

## 配置

| 变量 | 必需 | 默认 | 说明 |
| --- | --- | --- | --- |
| `SLACK_BOT_TOKEN` | 是 | — | Slack Bot Token |
| `SLACK_APP_TOKEN` | 是 | — | Socket Mode App-Level Token |
| `SLACK_ALLOWED_USER_IDS` | 否 | 空（允许所有用户） | 可运行 Codex 的 Slack 用户 ID 白名单，逗号分隔；留空或不设置时不限制用户 |
| `SLACK_HTTP_PROXY` | 否 | `HTTPS_PROXY` / `HTTP_PROXY` | Slack API 和 Socket Mode 使用的 HTTP(S) 代理；bridge 显式将该代理交给 Slack SDK |
| `SLACK_ALLOWED_CHANNEL_IDS` | 否 | 任意可访问频道 | Slack Channel ID 白名单（包括需要启用的 DM conversation ID），逗号分隔 |
| `CODEX_WORKDIR` | 否 | 项目根目录 | Codex 工作目录 |
| `CODEX_TIMEOUT_SECONDS` | 否 | `1800` | 单轮最大运行秒数 |
| `SLACK_MAX_THREAD_MESSAGES` | 否 | `20` | 首次映射线程时读取的上下文条数 |
| `STATE_DIR` | 否 | `./state` | Slack thread 到 Codex thread 的本地映射目录 |
| `LOG_DIR` | 否 | `./logs` | 结构化 JSONL 日志目录 |
| `LOG_RETENTION_DAYS` | 否 | `14` | 日志保留天数 |

审批按钮仅允许当前任务发起人使用；Codex 的 `workspace-write` 会保护 Git 元数据目录，需要写 `.git` 的命令会通过 Slack 请求一次性审批。多人使用时，应设置非空的 `SLACK_ALLOWED_USER_IDS`。

不要把 `.env` 或 `state/` 提交到 Git。Bot token 可发 Slack 消息；允许的 Slack 用户可以让本机 Codex 在 `CODEX_WORKDIR` 中读写和执行操作。`SLACK_ALLOWED_USER_IDS` 留空时，任何能向 Bot 发消息的用户都可触发 Codex，请仅在排查或可信工作区中这样配置。

## 日志和隐私

结构化 JSON Lines 日志按天写入 `logs/bridge-YYYY-MM-DD.jsonl`，默认保留 14 天。日志包含事件时间、级别、关联 request ID、Slack thread/channel/user ID、Codex thread ID、工具类型和状态、退出码、token 用量、耗时及错误类别，**不记录 Slack 消息、prompt、Codex 回复、工具参数或工具输出**。工具活动仅通过 Slack task cards 展示，不会写入本地日志。

## 参考实现

- [OpenAI Codex app-server 协议](https://github.com/openai/codex/tree/main/codex-rs/app-server)：双向 JSON-RPC，支持持久化 thread、流式事件和命令/文件/权限审批请求。
- [Slack Bolt for JavaScript](https://docs.slack.dev/tools/bolt-js/)：Slack 官方 JavaScript 框架，配合 Socket Mode 收事件。
