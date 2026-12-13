import { App, LogLevel } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import HttpsProxyAgent from "https-proxy-agent";
import { CodexAppServer, type AppServerMessage, type JsonRpcId } from "./codex-app-server.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flushLogs, getLogDir, log, pruneOldLogs } from "./logger.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workdir = process.env.CODEX_WORKDIR ? path.resolve(root, process.env.CODEX_WORKDIR) : root;
const timeoutMs = Number(process.env.CODEX_TIMEOUT_SECONDS ?? "1800") * 1000;
const maxMessages = Math.max(1, Math.min(Number(process.env.SLACK_MAX_THREAD_MESSAGES ?? "20"), 100));
const allowedUsers = new Set((process.env.SLACK_ALLOWED_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const allowedChannels = new Set((process.env.SLACK_ALLOWED_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const slackProxyUrl = process.env.SLACK_HTTP_PROXY
  ?? process.env.HTTPS_PROXY ?? process.env.https_proxy
  ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
const stateDir = path.resolve(process.env.STATE_DIR ?? path.join(root, "state"));
const statePath = path.join(stateDir, "threads.json");

const botToken = process.env.SLACK_BOT_TOKEN;
const appToken = process.env.SLACK_APP_TOKEN;
const smokeTest = process.env.SLACK_SMOKE_TEST === "1";
if (!smokeTest && (!botToken || !appToken)) throw new Error("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in .env or the environment.");
const configuredBotToken = botToken ?? "xoxb-smoke-test";
const configuredAppToken = appToken ?? "xapp-smoke-test";
log("info", "bridge_initializing", {
  workdir,
  log_dir: getLogDir(),
  user_allowlist_enabled: allowedUsers.size > 0,
  allowed_user_count: allowedUsers.size,
  channel_allowlist_enabled: allowedChannels.size > 0,
  slack_proxy_enabled: Boolean(slackProxyUrl),
});
const slackAgent = slackProxyUrl ? HttpsProxyAgent(slackProxyUrl) : undefined;
const slackClientOptions = {
  ...(slackAgent ? { agent: slackAgent as unknown as import("node:http").Agent } : {}),
  timeout: 15_000,
  retryConfig: { retries: 2, minTimeout: 500, maxTimeout: 2_000, factor: 2 },
};
const slackApi = new WebClient(configuredBotToken, slackClientOptions);
let slack: App;
const threadLocks = new Set<string>();
const seenEvents = new Map<string, number>();
const activeRuns = new Map<string, { requestId: string; controller: AbortController }>();
const pendingApprovals = new Map<string, {
  appServer: CodexAppServer;
  rpcId: JsonRpcId;
  channel: string;
  messageTs: string;
  requesterId: string;
  timer: NodeJS.Timeout;
  makeResult: (decision: "accept" | "decline") => unknown;
  complete: (result: unknown) => void;
}>();
let botUserId: string | undefined;
let threadMap: Record<string, string> = {};
let smokeDispatchSeen = false;

type StreamChunk =
  | { type: "markdown_text"; text: string }
  | {
      type: "task_update";
      id: string;
      title: string;
      status: "in_progress" | "complete" | "error";
      details?: string;
      output?: string;
    };

type TaskChunk = Extract<StreamChunk, { type: "task_update" }>;

async function loadThreadMap(): Promise<void> {
  try {
    threadMap = JSON.parse(await readFile(statePath, "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function saveThreadMap(): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(threadMap, null, 2), { mode: 0o600 });
  await rename(tempPath, statePath);
}

function claimEvent(id: string): boolean {
  const now = Date.now();
  for (const [key, seenAt] of seenEvents) if (now - seenAt > 60 * 60 * 1000) seenEvents.delete(key);
  if (seenEvents.has(id)) return false;
  seenEvents.set(id, now);
  return true;
}

function safeErrorFields(error: unknown): { error_type: string; error_code?: string; error_operation?: string } {
  if (typeof error !== "object" || error === null) {
    return { error_type: typeof error };
  }
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    data?: { error?: unknown };
    original?: { code?: unknown };
    cause?: { code?: unknown };
    operation?: unknown;
  };
  const errorCode = typeof candidate.code === "string" || typeof candidate.code === "number"
    ? String(candidate.code)
    : typeof candidate.original?.code === "string" || typeof candidate.original?.code === "number"
      ? String(candidate.original.code)
      : typeof candidate.cause?.code === "string" || typeof candidate.cause?.code === "number"
        ? String(candidate.cause.code)
    : typeof candidate.data?.error === "string" ? candidate.data.error : undefined;
  return {
    error_type: typeof candidate.name === "string" ? candidate.name : "Error",
    error_code: errorCode,
    error_operation: typeof candidate.operation === "string" ? candidate.operation : undefined,
  };
}

function claimTaskStatus(status: string): TaskChunk["status"] {
  if (status === "failed" || status === "error" || status === "declined") return "error";
  if (status === "completed" || status === "complete") return "complete";
  return "in_progress";
}

type CodexItem = Record<string, any> & { id: string; type: string };

function taskFromItem(item: CodexItem, requestId: string): TaskChunk | undefined {
  const id = `${requestId}:${item.id}`;
  switch (item.type) {
    case "command_execution":
    case "commandExecution": {
      const command = String(item.command ?? "Command");
      const shortCommand = command.replace(/\s+/g, " ").slice(0, 150);
      return {
        type: "task_update",
        id,
        title: `Command: ${shortCommand}`,
        status: claimTaskStatus(String(item.status ?? "inProgress")),
        details: command.slice(0, 2500),
        output: String(item.aggregated_output ?? item.aggregatedOutput ?? "").slice(-1500) || undefined,
      };
    }
    case "file_change":
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const details = changes.map((change: any) => `${change.kind}: ${change.path}`).join("\n").slice(0, 2500);
      return {
        type: "task_update",
        id,
        title: `File changes (${changes.length})`,
        status: claimTaskStatus(String(item.status ?? "inProgress")),
        details,
      };
    }
    case "mcp_tool_call":
    case "mcpToolCall":
      return {
        type: "task_update",
        id,
        title: `Tool: ${item.server}/${item.tool}`,
        status: claimTaskStatus(String(item.status ?? "inProgress")),
        details: item.error?.message?.slice(0, 1000),
      };
    case "web_search":
    case "webSearch":
      return { type: "task_update", id, title: "Web search", status: "complete", details: String(item.query ?? "").slice(0, 1500) };
    case "todo_list":
    case "todoList":
      return {
        type: "task_update",
        id,
        title: "Plan",
        status: Array.isArray(item.items) && item.items.every((todo: any) => todo.completed) ? "complete" : "in_progress",
        details: (item.items ?? []).map((todo: any) => `${todo.completed ? "✓" : "○"} ${todo.text}`).join("\n").slice(0, 2500),
      };
    case "error":
      return { type: "task_update", id, title: "Codex reported an error", status: "error" };
    default:
      return undefined;
  }
}

class SlackRunStream {
  private ts: string;
  private openedAt = Date.now();
  private readonly taskUpdates = new Map<string, TaskChunk>();
  private readonly pending: StreamChunk[] = [];
  private readonly pendingTaskIndexes = new Map<string, number>();
  private flushing = false;
  private flushPromise: Promise<void> | undefined;
  private rotating: Promise<void> | undefined;
  private timer: NodeJS.Timeout;
  private markdownChars = 0;
  private totalMarkdownChars = 0;
  private streamFailed = false;
  private closed = false;
  private toolTaskCount = 0;
  private extraTaskCount = 0;
  private readonly overflowTaskIds = new Set<string>();

  private constructor(
    private readonly channel: string,
    private readonly threadTs: string,
    private readonly userId: string,
    private readonly teamId: string | undefined,
    private readonly requestId: string,
    ts: string,
  ) {
    this.ts = ts;
    this.timer = setInterval(() => {
      if (!this.closed && Date.now() - this.openedAt > 7 * 60 * 1000) {
        void this.rotate().catch((error: unknown) => this.failStream(error, "stream_rotation_failed"));
      }
    }, 15_000);
  }

  static async start(
    channel: string,
    threadTs: string,
    userId: string,
    teamId: string | undefined,
    requestId: string,
    workdir: string,
  ): Promise<SlackRunStream> {
    const rootTask: TaskChunk = {
      type: "task_update",
      id: `${requestId}:turn`,
      title: `Codex · ${path.basename(workdir)}`,
      status: "in_progress",
      details: "Starting Codex…",
    };
    await slack.client.apiCall("agents.sessions.setStatus", {
      channel_id: channel,
      thread_ts: threadTs,
      status: "processing",
      title: `Codex · ${path.basename(workdir)}`.slice(0, 200),
      initiator_user_id: userId,
    });
    const response = await slack.client.chat.startStream({
      channel,
      thread_ts: threadTs,
      recipient_user_id: userId,
      ...(teamId ? { recipient_team_id: teamId } : {}),
      task_display_mode: "timeline",
      chunks: [rootTask],
    });
    if (!response.ts) throw new Error("Slack did not return a stream timestamp");
    const stream = new SlackRunStream(channel, threadTs, userId, teamId, requestId, response.ts);
    stream.taskUpdates.set(rootTask.id, rootTask);
    log("info", "slack_stream_started", { request_id: requestId, channel_id: channel, thread_ts: threadTs });
    return stream;
  }

  task(item: CodexItem, eventType: "item.started" | "item.updated" | "item.completed"): void {
    const task = taskFromItem(item, this.requestId);
    if (!task) return;
    const exists = this.taskUpdates.has(task.id);
    log("debug", "codex_item_event", {
      request_id: this.requestId,
      item_type: item.type,
      item_event: eventType,
      item_status: task.status,
      ...(["file_change", "fileChange"].includes(item.type) ? { change_count: item.changes?.length ?? 0 } : {}),
      ...(["mcp_tool_call", "mcpToolCall"].includes(item.type) ? { mcp_server: item.server, mcp_tool: item.tool } : {}),
      ...(["command_execution", "commandExecution"].includes(item.type) ? { exit_code: item.exit_code ?? item.exitCode } : {}),
    });
    if (!exists && this.toolTaskCount >= 45) {
      if (!this.overflowTaskIds.has(task.id)) {
        this.overflowTaskIds.add(task.id);
        this.extraTaskCount += 1;
      }
      const overflow: TaskChunk = {
        type: "task_update",
        id: `${this.requestId}:more-tools`,
        title: "More tool activity",
        status: task.status === "error" ? "error" : task.status === "complete" ? "complete" : "in_progress",
        details: `${this.extraTaskCount} additional tool action(s). Latest: ${task.title}`,
      };
      this.enqueueTask(overflow);
      return;
    }
    if (!exists) this.toolTaskCount += 1;
    this.enqueueTask(task);
  }

  async markdown(text: string): Promise<void> {
    if (!text || this.closed || this.streamFailed) return;
    try {
      await this.enqueueMarkdown(text);
    } catch (error) {
      this.failStream(error, "stream_markdown_failed");
    }
  }

  async finish(status: "complete" | "error", fallbackOrErrorMarkdown?: string): Promise<void> {
    if (this.closed) return;
    const rootId = `${this.requestId}:turn`;
    const rootTask = this.taskUpdates.get(rootId);
    if (rootTask) {
      this.enqueueTask({
        ...rootTask,
        status,
        details: status === "complete" ? "Codex finished." : "Codex stopped with an error.",
      });
    }
    if (status === "error" && fallbackOrErrorMarkdown && !this.streamFailed) {
      await this.enqueueMarkdown(fallbackOrErrorMarkdown);
    } else if (status === "complete" && this.totalMarkdownChars === 0 && fallbackOrErrorMarkdown && !this.streamFailed) {
      await this.enqueueMarkdown(fallbackOrErrorMarkdown);
    }
    while (this.pending.length > 0 && !this.streamFailed) await this.flush();
    this.closed = true;
    clearInterval(this.timer);
    if (!this.streamFailed) {
      try {
        await slack.client.apiCall("chat.stopStream", { channel: this.channel, ts: this.ts, session_status: "active" });
      } catch (error) {
        this.failStream(error, "slack_stream_stop_failed");
      }
    } else {
      try {
        await slack.client.apiCall("agents.sessions.setStatus", {
          channel_id: this.channel,
          thread_ts: this.threadTs,
          status: "active",
        });
      } catch (error) {
        this.failStream(error, "agent_session_recovery_failed");
      }
    }
    log("info", "slack_stream_stopped", {
      request_id: this.requestId,
      channel_id: this.channel,
      thread_ts: this.threadTs,
      status,
      markdown_chars: this.markdownChars,
      tool_task_count: this.toolTaskCount + this.extraTaskCount,
    });
    if (this.streamFailed && fallbackOrErrorMarkdown) {
      await slack.client.chat.postMessage({
        channel: this.channel,
        thread_ts: this.threadTs,
        markdown_text: fallbackOrErrorMarkdown,
      });
    }
  }

  private enqueueTask(task: TaskChunk): void {
    this.taskUpdates.set(task.id, task);
    const previousIndex = this.pendingTaskIndexes.get(task.id);
    if (previousIndex !== undefined) {
      this.pending[previousIndex] = task;
      return;
    }
    this.pendingTaskIndexes.set(task.id, this.pending.length);
    this.pending.push(task);
    this.scheduleFlush();
  }

  private async enqueueMarkdown(text: string): Promise<void> {
    const pieces: string[] = [];
    for (let offset = 0; offset < text.length; offset += 9000) pieces.push(text.slice(offset, offset + 9000));
    for (const piece of pieces) {
      if (this.markdownChars + piece.length > 11_000) await this.rotate(true);
      this.markdownChars += piece.length;
      this.totalMarkdownChars += piece.length;
      const last = this.pending[this.pending.length - 1];
      if (last?.type === "markdown_text") last.text += piece;
      else this.pending.push({ type: "markdown_text", text: piece });
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (!this.closed) setTimeout(() => void this.flush(), 700).unref();
  }

  private flush(): Promise<void> {
    if (this.flushing) return this.flushPromise ?? Promise.resolve();
    if (this.pending.length === 0 || this.streamFailed || this.closed) return Promise.resolve();
    this.flushing = true;
    const chunks = this.pending.splice(0);
    this.pendingTaskIndexes.clear();
    this.flushPromise = (async () => {
      try {
        await slack.client.chat.appendStream({ channel: this.channel, ts: this.ts, chunks });
      } catch (error) {
        this.failStream(error, "slack_stream_append_failed");
      } finally {
        this.flushing = false;
        this.flushPromise = undefined;
        if (this.pending.length > 0 && !this.streamFailed) this.scheduleFlush();
      }
    })();
    return this.flushPromise;
  }

  private rotate(force = false): Promise<void> {
    if (this.rotating) {
      const existing = this.rotating;
      return existing.then(() => force ? this.rotate(true) : undefined);
    }
    this.rotating = this.rotateOnce(force).finally(() => { this.rotating = undefined; });
    return this.rotating;
  }

  private async rotateOnce(force: boolean): Promise<void> {
    if (this.closed || this.streamFailed || (!force && Date.now() - this.openedAt < 7 * 60 * 1000)) return;
    while (this.pending.length > 0 && !this.streamFailed) await this.flush();
    try {
      await slack.client.apiCall("chat.stopStream", { channel: this.channel, ts: this.ts, session_status: "processing" });
      const rootId = `${this.requestId}:turn`;
      const activeTasks = [...this.taskUpdates.values()].filter((task) => task.status === "in_progress");
      const response = await slack.client.chat.startStream({
        channel: this.channel,
        thread_ts: this.threadTs,
        recipient_user_id: this.userId,
        ...(this.teamId ? { recipient_team_id: this.teamId } : {}),
        task_display_mode: "timeline",
        chunks: [
          { type: "markdown_text", text: "Codex is continuing in a new stream segment.\n\n" },
          ...(activeTasks.length > 0 ? activeTasks : this.taskUpdates.get(rootId) ? [this.taskUpdates.get(rootId)!] : []),
        ],
      });
      if (!response.ts) throw new Error("Slack did not return a stream timestamp");
      this.ts = response.ts;
      this.openedAt = Date.now();
      this.markdownChars = 0;
      log("info", "slack_stream_rotated", { request_id: this.requestId, channel_id: this.channel, thread_ts: this.threadTs });
    } catch (error) {
      this.failStream(error, "slack_stream_rotation_failed");
    }
  }

  private failStream(error: unknown, event: string): void {
    this.streamFailed = true;
    log("error", event, {
      request_id: this.requestId,
      channel_id: this.channel,
      thread_ts: this.threadTs,
      ...safeErrorFields(error),
    });
  }
}

async function threadContext(channel: string, threadTs: string, currentTs: string): Promise<string> {
  const result = await slack.client.conversations.replies({ channel, ts: threadTs, limit: 1000 });
  const transcript = (result.messages ?? [])
    .filter((message) => message.ts && message.ts < currentTs && message.text?.trim())
    .slice(-maxMessages)
    .map((message) => `${message.user === botUserId ? "ASSISTANT" : "USER"}: ${message.text!.trim()}`)
    .join("\n");
  return transcript ? `Slack thread context (oldest first):\n${transcript}\n\n` : "";
}

function approvalDisplayText(method: string, params: Record<string, unknown>): { title: string; detail: string } {
  if (method === "item/commandExecution/requestApproval") {
    const command = typeof params.command === "string" ? params.command : "Command details unavailable";
    const cwd = typeof params.cwd === "string" ? params.cwd : workdir;
    const reason = typeof params.reason === "string" ? params.reason : "Codex needs permission to run this command.";
    return {
      title: params.kind === "humanCommand" ? "Codex requests confirmation" : "Codex requests command approval",
      detail: `${reason}\nWorking directory: \`${cwd.slice(0, 500)}\`\n\n\`\`\`\n${command.replace(/```/g, "'''").slice(0, 2500)}\n\`\`\``,
    };
  }
  if (method === "item/fileChange/requestApproval") {
    const reason = typeof params.reason === "string" ? params.reason : "Codex requests permission to apply file changes.";
    return { title: "Codex requests file change approval", detail: `${reason}\nChange item: \`${String(params.itemId ?? "unknown")}\`` };
  }
  const reason = typeof params.reason === "string" ? params.reason : "Codex requests additional permissions.";
  const permissions = params.permissions as { fileSystem?: { read?: unknown[]; write?: unknown[]; entries?: unknown[] } | null; network?: { enabled?: boolean | null } | null } | undefined;
  const paths = [...(permissions?.fileSystem?.read ?? []), ...(permissions?.fileSystem?.write ?? []), ...(permissions?.fileSystem?.entries ?? [])]
    .map((item) => typeof item === "string" ? item : JSON.stringify(item))
    .slice(0, 20)
    .map((item) => `• \`${item.slice(0, 300)}\``)
    .join("\n");
  return {
    title: "Codex requests extra permissions",
    detail: `${reason}${paths ? `\n${paths}` : ""}${permissions?.network?.enabled ? "\nNetwork access requested." : ""}`,
  };
}

async function requestSlackApproval(args: {
  appServer: CodexAppServer;
  rpcId: JsonRpcId;
  requesterId: string;
  channel: string;
  threadTs: string;
  requestId: string;
  method: string;
  params: Record<string, unknown>;
}): Promise<unknown> {
  const { appServer, rpcId, requesterId, channel, threadTs, requestId, method, params } = args;
  const approvalKey = randomUUID();
  const display = approvalDisplayText(method, params);
  const responseFor = (decision: "accept" | "decline"): unknown => {
    if (method === "item/permissions/requestApproval") {
      return decision === "accept"
        ? { permissions: params.permissions ?? {}, scope: "turn" }
        : { permissions: {}, scope: "turn" };
    }
    return { decision };
  };

  let messageTs: string;
  try {
    const message = await slack.client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `${display.title} — approval required`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${display.title}*\nRequested by <@${requesterId}>\n${display.detail}` } },
        {
          type: "actions",
          block_id: `codex_approval_${approvalKey}`,
          elements: [
            { type: "button", action_id: "codex_approve_once", text: { type: "plain_text", text: "Approve once" }, style: "primary", value: approvalKey },
            { type: "button", action_id: "codex_deny", text: { type: "plain_text", text: "Deny" }, style: "danger", value: approvalKey },
          ],
        },
      ],
    });
    if (!message.ts) throw new Error("Slack approval message did not return a timestamp");
    messageTs = message.ts;
  } catch (error) {
    log("error", "slack_approval_prompt_failed", { request_id: requestId, ...safeErrorFields(error) });
    return responseFor("decline");
  }

  return await new Promise((complete) => {
    const timer = setTimeout(() => {
      const pending = pendingApprovals.get(approvalKey);
      if (!pending) return;
      pendingApprovals.delete(approvalKey);
      pending.complete(pending.makeResult("decline"));
      void slack.client.chat.update({
        channel: pending.channel,
        ts: pending.messageTs,
        text: "Codex approval expired; request denied.",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "Codex approval expired; request denied." } }],
      }).catch((error: unknown) => log("warn", "slack_approval_update_failed", { request_id: requestId, ...safeErrorFields(error) }));
      log("info", "codex_approval_resolved", { request_id: requestId, decision: "decline", reason: "expired" });
    }, 5 * 60 * 1000);
    timer.unref();
    pendingApprovals.set(approvalKey, {
      appServer,
      rpcId,
      channel,
      messageTs,
      requesterId,
      timer,
      makeResult: responseFor,
      complete,
    });
    log("info", "codex_approval_requested", { request_id: requestId, method, channel_id: channel, thread_ts: threadTs });
  });
}

async function handleCodexApprovalRequest(args: {
  appServer: CodexAppServer;
  requestId: string;
  requesterId: string;
  channel: string;
  threadTs: string;
  message: AppServerMessage;
}): Promise<unknown> {
  const { appServer, requestId, requesterId, channel, threadTs, message } = args;
  if (!message.id || !message.method || !message.params) throw new Error("Malformed Codex approval request");
  if (!["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(message.method)) {
    log("warn", "codex_server_request_rejected", { request_id: requestId, reason: "unsupported_request_type" });
    throw new Error("Unsupported Codex app-server request");
  }
  return requestSlackApproval({
    appServer,
    rpcId: message.id,
    requesterId,
    channel,
    threadTs,
    requestId,
    method: message.method,
    params: message.params,
  });
}

async function resolveSlackApproval(approvalKey: string, userId: string, decision: "accept" | "decline"): Promise<void> {
  const pending = pendingApprovals.get(approvalKey);
  if (!pending) return;
  if (userId !== pending.requesterId) {
    log("warn", "slack_approval_rejected", { user_id: userId, reason: "not_requester" });
    await slack.client.chat.postEphemeral({ channel: pending.channel, user: userId, text: "Only the person who started this Codex task can approve it." });
    return;
  }
  pendingApprovals.delete(approvalKey);
  clearTimeout(pending.timer);
  pending.complete(pending.makeResult(decision));
  const message = decision === "accept" ? "Approved once" : "Denied";
  await slack.client.chat.update({
    channel: pending.channel,
    ts: pending.messageTs,
    text: `Codex request ${message.toLowerCase()}.`,
    blocks: [{ type: "section", text: { type: "mrkdwn", text: `*${message}* by <@${userId}>` } }],
  });
  log("info", "codex_approval_resolved", { decision, user_id: userId });
}

async function runTurn(args: {
  key: string;
  channel: string;
  threadTs: string;
  eventTs: string;
  userId: string;
  teamId?: string;
  requestId: string;
  request: string;
  controller: AbortController;
}): Promise<void> {
  const startedAt = Date.now();
  const { key, channel, threadTs, eventTs, userId, teamId, requestId, request, controller } = args;
  let stream: SlackRunStream | undefined;
  let appServer: CodexAppServer | undefined;
  let codexThreadId: string | undefined;
  let turnId: string | undefined;
  let timedOut = false;
  log("info", "codex_turn_start", { request_id: requestId, channel_id: channel, thread_ts: threadTs, user_id: userId });
  try {
    stream = await SlackRunStream.start(channel, threadTs, userId, teamId, requestId, workdir);
    const savedId = threadMap[key];
    const context = savedId ? "" : await threadContext(channel, threadTs, eventTs);
    const prompt = `${context}Latest request:\n${request}`;
    appServer = new CodexAppServer(workdir);
    appServer.setServerRequestHandler((message) => handleCodexApprovalRequest({
      appServer: appServer!,
      requestId,
      requesterId: userId,
      channel,
      threadTs,
      message,
    }));
    await appServer.initialize();
    log("info", "codex_app_server_initialized", { request_id: requestId });

    const threadParams = {
      cwd: workdir,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    };
    const threadResult = savedId
      ? await appServer.request("thread/resume", { threadId: savedId, ...threadParams })
      : await appServer.request("thread/start", threadParams);
    codexThreadId = threadResult?.thread?.id;
    if (typeof codexThreadId !== "string") throw new Error("Codex app-server did not return a thread ID");
    threadMap[key] = codexThreadId;
    await saveThreadMap();
    log("info", savedId ? "codex_thread_resumed" : "codex_thread_started", {
      request_id: requestId,
      codex_thread_id: codexThreadId,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const interruptTurn = (): void => {
      if (!appServer || !codexThreadId || !turnId) return;
      void appServer.request("turn/interrupt", { threadId: codexThreadId, turnId }).catch((error: unknown) => {
        log("warn", "codex_interrupt_failed", { request_id: requestId, ...safeErrorFields(error) });
      });
    };
    controller.signal.addEventListener("abort", interruptTurn, { once: true });
    try {
      let finalResponse = "";
      const startResult = await appServer.request("turn/start", {
        threadId: codexThreadId,
        input: [{ type: "text", text: prompt }],
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      });
      turnId = startResult?.turn?.id;
      if (typeof turnId !== "string") throw new Error("Codex app-server did not return a turn ID");
      log("info", "codex_turn_started", { request_id: requestId });
      if (controller.signal.aborted) interruptTurn();

      let outcome: "completed" | "failed" | "interrupted" = "completed";
      for (;;) {
        const message = await appServer.nextMessage();
        const params = message.params ?? {};
        if (message.method === "item/started" || message.method === "item/updated" || message.method === "item/completed") {
          const item = params.item as CodexItem | undefined;
          if (!item?.id || !item.type) continue;
          const eventType = message.method === "item/started" ? "item.started" : message.method === "item/updated" ? "item.updated" : "item.completed";
          stream.task(item, eventType);
          if (item.type === "agentMessage" && message.method === "item/completed") finalResponse = String(item.text ?? "");
        } else if (message.method === "item/agentMessage/delta") {
          const delta = typeof params.delta === "string" ? params.delta : "";
          finalResponse += delta;
          await stream.markdown(delta);
        } else if (message.method === "turn/completed") {
          const turn = params.turn as { status?: string } | undefined;
          outcome = turn?.status === "failed" ? "failed" : turn?.status === "interrupted" ? "interrupted" : "completed";
          log("info", "codex_turn_completed", { request_id: requestId, elapsed_ms: Date.now() - startedAt, status: outcome });
          break;
        } else if (message.method === "error") {
          outcome = "failed";
          log("error", "codex_app_server_error", { request_id: requestId, error_code: "app_server_error" });
          break;
        }
      }
      if (outcome === "completed") {
        await stream.finish("complete", finalResponse);
        log("info", "codex_turn_end", { request_id: requestId, elapsed_ms: Date.now() - startedAt, status: "complete" });
      } else {
        const status = outcome === "interrupted" || controller.signal.aborted ? "cancelled" : "codex_turn_failed";
        const messageText = status === "cancelled" ? "Codex was stopped." : "Codex stopped with an error.";
        await stream.finish("error", `${messageText} \`code: ${status}\` · request \`${requestId}\``);
        log("warn", "codex_turn_end", { request_id: requestId, elapsed_ms: Date.now() - startedAt, status });
      }
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", interruptTurn);
    }
  } catch (error) {
    log("error", "codex_turn_end", {
      request_id: requestId,
      elapsed_ms: Date.now() - startedAt,
      status: "error",
      ...safeErrorFields(error),
    });
    const cancelled = controller.signal.aborted && !timedOut;
    const failureCode = timedOut ? "timeout" : cancelled ? "cancelled" : safeErrorFields(error).error_code ?? "codex_error";
    const failureText = timedOut ? "Codex reached its time limit." : cancelled ? "Codex was stopped." : "Codex stopped with an error.";
    if (stream) {
      await stream.finish("error", `${failureText} \`code: ${failureCode}\` · request \`${requestId}\``);
    } else {
      try {
        await slack.client.apiCall("agents.sessions.setStatus", {
          channel_id: channel,
          thread_ts: threadTs,
          status: "active",
        });
      } catch (statusError) {
        log("warn", "agent_session_recovery_failed", { request_id: requestId, ...safeErrorFields(statusError) });
      }
      await slack.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        markdown_text: `${failureText} \`code: ${failureCode}\` · request \`${requestId}\``,
      });
    }
  } finally {
    for (const [approvalKey, pending] of pendingApprovals) {
      if (pending.appServer !== appServer) continue;
      pendingApprovals.delete(approvalKey);
      clearTimeout(pending.timer);
      pending.complete(pending.makeResult("decline"));
    }
    await appServer?.close();
  }
}

async function handleUserMessage(args: {
  eventId: string;
  eventTs: string;
  channel: string;
  threadTs: string;
  userId: string;
  teamId?: string;
  text: string;
  kind: "mention" | "direct_message";
}): Promise<void> {
  const { eventId, eventTs, channel, threadTs, userId, teamId, text, kind } = args;
  const common = { event_id: eventId, user_id: userId, channel_id: channel, thread_ts: threadTs };
  log("info", `slack_${kind}_received`, common);
  if (allowedUsers.size > 0 && !allowedUsers.has(userId)) {
    log("warn", `slack_${kind}_rejected`, { ...common, reason: "user_not_allowlisted" });
    await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "You are not authorized to control this Codex instance." });
    return;
  }
  if (allowedChannels.size > 0 && !allowedChannels.has(channel)) {
    log("warn", `slack_${kind}_rejected`, { ...common, reason: "channel_not_allowlisted" });
    return;
  }
  if (!claimEvent(eventId)) {
    log("debug", "slack_event_duplicate", common);
    return;
  }
  const request = text.replace(new RegExp(`<@${botUserId}>`, "g"), "").trim();
  if (!request) {
    await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "Tell me what you want Codex to do." });
    return;
  }
  if (smokeTest) {
    smokeDispatchSeen = true;
    log("info", "smoke_test_codex_dispatch", { ...common, request_present: true, kind });
    return;
  }
  const key = `${channel}:${threadTs}`;
  if (threadLocks.has(key)) {
    log("warn", "codex_turn_rejected", { ...common, reason: "thread_busy" });
    await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "Codex is already working on this thread. Send another message when it finishes." });
    return;
  }
  threadLocks.add(key);
  const requestId = randomUUID();
  const controller = new AbortController();
  activeRuns.set(key, { requestId, controller });
  void runTurn({
    key,
    channel,
    threadTs,
    eventTs,
    userId,
    teamId,
    requestId,
    request,
    controller,
  }).catch((error: unknown) => {
    log("error", "codex_worker_failed", { request_id: requestId, ...safeErrorFields(error) });
  }).finally(() => {
    threadLocks.delete(key);
    activeRuns.delete(key);
  });
}

log("info", "slack_auth_test_started");
let auth;
if (smokeTest) {
  auth = { user_id: process.env.SMOKE_BOT_USER_ID ?? "U_SMOKE_BOT", bot_id: "B_SMOKE_BOT" };
  log("info", "smoke_test_mode_enabled");
} else {
  try {
    auth = await slackApi.auth.test();
  } catch (error) {
    log("error", "slack_auth_test_failed", safeErrorFields(error));
    await flushLogs();
    process.exit(1);
  }
}
botUserId = auth.user_id;
slack = new App({
  token: configuredBotToken,
  botId: auth.bot_id,
  botUserId: auth.user_id,
  appToken: configuredAppToken,
  socketMode: true,
  logLevel: LogLevel.ERROR,
  clientOptions: slackClientOptions,
});
log("info", "bridge_started", {
  bot_user_id: botUserId,
  workdir,
  log_dir: getLogDir(),
  node_version: process.version,
  log_retention_days: Number(process.env.LOG_RETENTION_DAYS ?? "14"),
  user_allowlist_enabled: allowedUsers.size > 0,
  allowed_user_count: allowedUsers.size,
});

slack.event("app_mention", async ({ event, body }) => {
  if (!event.user) return;
  await handleUserMessage({
    eventId: body.event_id ?? event.ts,
    eventTs: event.ts,
    channel: event.channel,
    threadTs: event.thread_ts ?? event.ts,
    userId: event.user,
    teamId: body.team_id,
    text: event.text,
    kind: "mention",
  });
});

slack.event("message", async ({ event, body }) => {
  if (event.channel_type !== "im" || ("subtype" in event && event.subtype) || ("bot_id" in event && event.bot_id) || !event.user || !event.text) return;
  await handleUserMessage({
    eventId: body.event_id ?? event.ts,
    eventTs: event.ts,
    channel: event.channel,
    threadTs: event.thread_ts ?? event.ts,
    userId: event.user,
    teamId: body.team_id,
    text: event.text,
    kind: "direct_message",
  });
});

slack.event("agent_session_stopped", async ({ event }) => {
  const stopped = event as unknown as { channel: string; thread_ts: string; user: string };
  const key = `${stopped.channel}:${stopped.thread_ts}`;
  const active = activeRuns.get(key);
  if (!active) {
    log("warn", "slack_stop_requested_without_active_run", {
      channel_id: stopped.channel,
      thread_ts: stopped.thread_ts,
      user_id: stopped.user,
    });
    return;
  }
  active.controller.abort();
  log("info", "slack_stop_requested", {
    request_id: active.requestId,
    channel_id: stopped.channel,
    thread_ts: stopped.thread_ts,
    user_id: stopped.user,
  });
});

slack.action("codex_approve_once", async ({ ack, body, action }) => {
  await ack();
  if ("user" in body && body.user?.id && "value" in action && action.value) {
    await resolveSlackApproval(action.value, body.user.id, "accept");
  }
});

slack.action("codex_deny", async ({ ack, body, action }) => {
  await ack();
  if ("user" in body && body.user?.id && "value" in action && action.value) {
    await resolveSlackApproval(action.value, body.user.id, "decline");
  }
});

log("info", "state_load_started");
if (smokeTest) {
  const eventTs = "1700000000.000001";
  const smokeUserId = allowedUsers.values().next().value ?? "U_SMOKE_USER";
  const smokeChannelId = allowedChannels.values().next().value ?? "C_SMOKE_TEST";
  await slack.processEvent({
    ack: async () => undefined,
    body: {
      type: "event_callback",
      team_id: "T_SMOKE_TEST",
      api_app_id: "A_SMOKE_TEST",
      event_id: "EvSmokeTest",
      event_time: 1700000000,
      event: {
        type: "app_mention",
        user: smokeUserId,
        text: `<@${botUserId}> run smoke test`,
        ts: eventTs,
        channel: smokeChannelId,
        event_ts: eventTs,
      },
    },
  });
  await flushLogs();
  if (!smokeDispatchSeen) throw new Error("Smoke test failed: app_mention did not reach Codex dispatch.");
  log("info", "smoke_test_passed", { event_type: "app_mention", dispatch_reached: true });
  await flushLogs();
  process.exit(0);
}
await loadThreadMap();
log("info", "state_load_completed");
await pruneOldLogs();
log("info", "log_retention_cleanup_completed");
setInterval(() => {
  void pruneOldLogs().catch((error: unknown) => log("warn", "log_retention_cleanup_failed", safeErrorFields(error)));
}, 24 * 60 * 60 * 1000).unref();
log("info", "slack_socket_starting");
try {
  await slack.start();
  log("info", "slack_socket_connected");
} catch (error) {
  log("error", "slack_start_failed", safeErrorFields(error));
  await flushLogs();
  process.exit(1);
}
