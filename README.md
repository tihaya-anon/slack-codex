# Slack Codex

用 Slack 控制本机 Codex 的 Socket Mode bridge。Slack 侧使用官方 Bolt for JavaScript；Codex 侧通过本机 `codex app-server` 的双向 JSON-RPC 接口创建和恢复 thread、流式接收工具活动，并将审批请求路由到 Slack。每个 Slack 线程映射到一个可恢复的 Codex thread；服务重启后映射保存在本地 `state/threads.json`。

Codex 运行期间会通过 Slack 原生 streaming API 更新同一条回复：工具调用以 task card 时间线显示，最终回复使用 Slack 的标准 Markdown 渲染。需要额外权限时，Slack thread 会显示带批准/拒绝按钮的请求；仅发起任务的 Slack 用户可以审批，批准仅对当前请求生效，5 分钟无人处理则自动拒绝。Slack 的 `markdown_text` API 字段会在服务端转换和渲染 Markdown；本项目不另加 mrkdwn 转换依赖。任务期间的 Slack Agent Session 提供原生 Stop 按钮。

## 需求

- Node.js 20+
- 本机已安装并登录 Codex CLI（`codex`）
- Slack App 的 Bot Token（`xoxb-...`）和 App-Level Token（`xapp-...`）

## 安装和运行

从 GitHub Releases 下载 `.tgz` 后，可运行 `npm install -g ./slack-codex-版本号.tgz` 安装命令。也可直接从 Release URL 安装。在运行目录准备 `.env`，配置 Slack token 和 Codex 工作目录。程序会从安装包中加载 bridge 指令。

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

### 发布

GitHub Actions 在推送 `v*` 格式的 tag（例如 `v0.1.1`）时构建并创建 GitHub Release，附上可安装的 `.tgz` 包。发布前更新 `package.json` 中的版本号，并推送对应 tag；无需 npm token。

`CODEX_WORKDIR` 默认是本项目根目录。建议显式设为你希望 Codex 操作的本机 Git 仓库。App-server 根据 `CODEX_WORKDIR` 加载项目配置，不在 `thread/start` 或 `turn/start` 上覆盖审批/沙箱设置；日志会记录 app-server 返回的有效审批策略与沙箱类型。Bridge 将 `.codex/slack-bridge-instructions.md` 作为 developer instructions 注入每个 Codex thread，并保留从项目配置读取的 developer instructions。全局登录和模型配置沿用当前系统用户的 `~/.codex`。

## Slack App 设置

1. 在 [Slack API](https://api.slack.com/apps) 用 **Your App Manifest** 创建 App，粘贴本项目的 `slack-app-manifest.json`。
2. 在 **Basic Information → App-Level Tokens** 创建带 `connections:write` scope 的 token，填入 `SLACK_APP_TOKEN`。
3. 安装 App 到 Workspace，将 Bot Token 填入 `SLACK_BOT_TOKEN`。
4. Manifest 已声明 Agent View、Socket Mode 和需要的 Bot Events。加入 `message.channels` / `message.groups` 与频道读取权限后，需要在 Slack App 设置中更新并重新安装应用，让新权限生效。邀请 Bot 到使用频道；当频道成员只有 Bot 和一位用户时，该用户可直接发消息，无需 @；多人频道仍需 @。可用 `SLACK_ALLOWED_USER_IDS` 限定用户，并可用 `SLACK_ALLOWED_CHANNEL_IDS` 限定频道。

如果是更新已有 App，保存 manifest 后重新安装到 Workspace，以应用新增的 Bot scopes。

在频道中 `@mention` Bot 开始任务；同一 thread 中再次 mention 会恢复该 Codex 会话。也可以在 Bot 的 Messages/DM 页面直接发消息。任务运行时可点击 Slack 原生 Stop 按钮中止 Codex。

使用原生 Slack 命令 `/codex new` 创建一个新的 Slack thread 作为 Codex 会话入口；回复该 thread 发送任务，在多人频道中需要 @mention Bot。`/codex list` 和 `/codex status` 查看当前频道的已保存会话，`/codex help` 查看说明。普通消息仍会继续当前 thread 的会话。更新 `slack-app-manifest.json` 后，需要在 Slack App 设置中更新 manifest 并重新安装到 Workspace，命令才会出现。

每轮开始时，Slack Agent Session 标题会使用截短后的初始 prompt；若 Codex app-server 已有 TUI 生成的 thread name，轮次结束时会同步该名称到 Slack。Slack 的普通 channel thread 根消息仍是原始用户消息，Agent Session 标题显示在 thread header 和 Agent Sessions 列表。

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

结构化 JSON Lines 日志按天写入 `logs/bridge-YYYY-MM-DD.jsonl`，默认保留 14 天。Console 输出 `info` 及以上级别，文件日志保留 `debug` 及以上级别。日志包含事件时间、级别、Slack Codex 版本、关联 request ID、Slack thread/channel/user ID、Codex thread ID、有效审批/沙箱设置、工具类型和状态、退出码、token 用量、耗时及错误类别，**不记录 Slack 消息、prompt、Codex 回复、工具参数或工具输出**。Slack 的折叠 task card 会附带 Codex session ID、最终回复摘录、上下文窗口和 thread token 用量，以及 app-server 返回时的账户用量/花费额度。Codex app-server 不提供单轮美元成本，因此不会显示估算值。工具活动仅通过 Slack task cards 展示，不会写入本地日志。

## 参考实现

- [OpenAI Codex app-server 协议](https://github.com/openai/codex/tree/main/codex-rs/app-server)：双向 JSON-RPC，支持持久化 thread、流式事件和命令/文件/权限审批请求。
- [Slack Bolt for JavaScript](https://docs.slack.dev/tools/bolt-js/)：Slack 官方 JavaScript 框架，配合 Socket Mode 收事件。
