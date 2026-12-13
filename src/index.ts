#!/usr/bin/env node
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
const packageMetadata = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { version?: string };
const slackCodexVersion = packageMetadata.version ?? "unknown";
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
const titleStatePath = path.join(stateDir, "thread-titles.json");
const slackBridgeInstructions = (await readFile(path.join(root, ".codex/slack-bridge-instructions.md"), "utf8")).trim();
const slackTurnContext = [
  "Trusted bridge metadata: this turn was delivered from Slack to a local Codex app-server session.",
  "Respond to the user's actual request using the available Codex tools. The bridge surfaces tool activity and approval requests in this Slack thread; use the normal Codex approval flow when needed, and report only outcomes you observed.",
].join("\n");

const botToken = process.env.SLACK_BOT_TOKEN;
const appToken = process.env.SLACK_APP_TOKEN;
const smokeTest = process.env.SLACK_SMOKE_TEST === "1";
if (!smokeTest && (!botToken || !appToken)) throw new Error("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in .env or the environment.");
const configuredBotToken = botToken ?? "xoxb-smoke-test";
const configuredAppToken = appToken ?? "xapp-smoke-test";
log("info", "bridge_initializing", {
  slack_codex_version: slackCodexVersion,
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
  // Network/proxy hiccups are common on this host. Keep retries bounded while
  // allowing the SDK to recover from a short outage before failing a request.
  retryConfig: { retries: 5, minTimeout: 500, maxTimeout: 5_000, factor: 2 },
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
let threadTitles: Record<string, string> = {};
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

type TokenUsageBreakdown = {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
};

type ThreadTokenUsage = {
  last?: TokenUsageBreakdown;
  total?: TokenUsageBreakdown;
  modelContextWindow?: number | null;
};

type AccountUsageSnapshot = {
  primary?: { usedPercent?: number; windowDurationMins?: number | null } | null;
  secondary?: { usedPercent?: number; windowDurationMins?: number | null } | null;
  individualLimit?: { unit?: string; used?: string; limit?: string } | null;
  credits?: { balance?: string | null; hasCredits?: boolean; unlimited?: boolean } | null;
};

function formatCount(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)).toLocaleString("en-US") : "?";
}

function sandboxPolicyKind(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return "unknown";
  const record = value as Record<string, unknown>;
  if (typeof record.type === "string") return record.type;
  const keys = Object.keys(record);
  return keys.length === 1 ? keys[0]! : "unknown";
}

async function loadThreadMap(): Promise<void> {
  try {
    threadMap = JSON.parse(await readFile(statePath, "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    threadTitles = JSON.parse(await readFile(titleStatePath, "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function saveThreadTitles(): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const tempPath = `${titleStatePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(threadTitles, null, 2), { mode: 0o600 });
  await rename(tempPath, titleStatePath);
}

function promptTitle(prompt: string): string {
  const normalized = prompt
    .replace(new RegExp(`<@${botUserId}>`, "g"), "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "Codex session";
  const firstSentence = normalized.split(/(?<=[.!?。！？])\s+/u, 1)[0] ?? normalized;
  const title = firstSentence.length > 80 ? `${firstSentence.slice(0, 79).trimEnd()}…` : firstSentence;
  return title.slice(0, 200);
}

async function codexThreadName(appServer: CodexAppServer, threadId: string): Promise<string | undefined> {
  const result = await appServer.request("thread/list", {
    cwd: workdir,
    includedThreadIds: [threadId],
    limit: 1,
    sortKey: "updated_at",
  });
  const thread = Array.isArray(result?.data)
    ? (result.data as Array<Record<string, unknown>>).find((candidate) => candidate.id === threadId)
    : undefined;
  return typeof thread?.name === "string" && thread.name.trim() ? thread.name.trim().slice(0, 200) : undefined;
}

async function hydrateSavedThreadTitles(): Promise<void> {
  const missing = Object.entries(threadMap).filter(([key]) => !threadTitles[key]);
  const ids = [...new Set(missing.map(([, id]) => id))].slice(0, 100);
  if (ids.length === 0) return;
  const appServer = new CodexAppServer(workdir, slackCodexVersion);
  try {
    await appServer.initialize();
    const result = await appServer.request("thread/list", {
      cwd: workdir,
      includedThreadIds: ids,
      limit: ids.length,
      sortKey: "updated_at",
      sortDirection: "desc",
    });
    const threads = Array.isArray(result?.data) ? result.data as Array<Record<string, unknown>> : [];
    const titles = new Map(threads.flatMap((thread) => {
      if (typeof thread.id !== "string") return [];
      const name = typeof thread.name === "string" && thread.name.trim() ? thread.name : thread.preview;
      const title = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 140) : "";
      return title ? [[thread.id, title] as [string, string]] : [];
    }));
    for (const [key, id] of missing) {
      const title = titles.get(id);
      if (title) threadTitles[key] = title;
    }
    await saveThreadTitles();
    log("info", "saved_thread_titles_hydrated", { mapped_session_count: missing.length, title_count: titles.size });
  } finally {
    await appServer.close();
  }
}

async function renameSlackSession(channel: string, threadTs: string, title: string, requestId: string): Promise<void> {
  try {
    await slack.client.apiCall("agents.sessions.rename", { channel_id: channel, thread_ts: threadTs, title });
    log("info", "slack_agent_session_renamed", { request_id: requestId, channel_id: channel, thread_ts: threadTs });
  } catch (error) {
    log("warn", "slack_agent_session_rename_failed", { request_id: requestId, ...safeErrorFields(error) });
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
  const errorCode = typeof candidate.data?.error === "string"
    ? candidate.data.error
    : typeof candidate.original?.code === "string" || typeof candidate.original?.code === "number"
      ? String(candidate.original.code)
      : typeof candidate.cause?.code === "string" || typeof candidate.cause?.code === "number"
        ? String(candidate.cause.code)
        : typeof candidate.code === "string" || typeof candidate.code === "number"
          ? String(candidate.code)
          : undefined;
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
  private codexSessionId: string | undefined;
  private tokenUsage: ThreadTokenUsage | undefined;
  private accountUsage: AccountUsageSnapshot | undefined;
  private summary: string | undefined;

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
    title: string,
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
      title: title.slice(0, 200),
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

  setSessionId(sessionId: string): void {
    this.codexSessionId = sessionId;
    this.refreshRootTask();
  }

  setTokenUsage(usage: ThreadTokenUsage): void {
    this.tokenUsage = usage;
    this.refreshRootTask();
  }

  setAccountUsage(usage: AccountUsageSnapshot): void {
    this.accountUsage = usage;
    this.refreshRootTask();
  }

  setSummary(summary: string): void {
    this.summary = summary.trim().slice(0, 600);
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
        details: this.rootDetails(status),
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
      try {
        await slack.client.chat.postMessage({
          channel: this.channel,
          thread_ts: this.threadTs,
          markdown_text: fallbackOrErrorMarkdown,
        });
      } catch (error) {
        // Slack delivery failure must not turn a successful Codex run into an
        // apparent Codex failure. The SDK has already exhausted its retries.
        log("error", "slack_stream_fallback_delivery_failed", {
          request_id: this.requestId,
          channel_id: this.channel,
          thread_ts: this.threadTs,
          ...safeErrorFields(error),
        });
      }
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

  private refreshRootTask(): void {
    if (this.closed) return;
    const root = this.taskUpdates.get(`${this.requestId}:turn`);
    if (root) this.enqueueTask({ ...root, details: this.rootDetails(root.status) });
  }

  private rootDetails(status: TaskChunk["status"]): string {
    const lines = [status === "complete" ? "Codex finished." : status === "error" ? "Codex stopped with an error." : "Codex is working…"];
    if (this.codexSessionId) lines.push(`Codex session: \`${this.codexSessionId}\``);
    const last = this.tokenUsage?.last;
    const total = this.tokenUsage?.total;
    const contextWindow = this.tokenUsage?.modelContextWindow;
    if (last) {
      const contextPercent = contextWindow
        ? Math.min(100, Math.max(0, Math.round(Math.max(0, (last.totalTokens ?? 0) - 12_000) / Math.max(1, contextWindow - 12_000) * 100)))
        : undefined;
      lines.push(`Latest context: ${formatCount(last.totalTokens)} tokens${contextWindow ? ` / ${formatCount(contextWindow)} (${contextPercent}% used)` : ""}.`);
    } else if (contextWindow) {
      lines.push(`Model context window: ${formatCount(contextWindow)} tokens.`);
    }
    if (total) {
      lines.push(`Thread usage: ${formatCount(total.inputTokens)} input (${formatCount(total.cachedInputTokens)} cached) + ${formatCount(total.outputTokens)} output = ${formatCount(total.totalTokens)} tokens.`);
    }
    const account = this.accountUsage;
    if (account?.primary?.usedPercent !== undefined) lines.push(`Primary usage window: ${account.primary.usedPercent}%${account.primary.windowDurationMins ? ` / ${account.primary.windowDurationMins} min` : ""}.`);
    if (account?.secondary?.usedPercent !== undefined) lines.push(`Secondary usage window: ${account.secondary.usedPercent}%${account.secondary.windowDurationMins ? ` / ${account.secondary.windowDurationMins} min` : ""}.`);
    if (account?.individualLimit) {
      const unit = account.individualLimit.unit === "usd" ? "$" : `${account.individualLimit.unit ?? "credit"} `;
      lines.push(`Account spend control: ${unit}${account.individualLimit.used} used / ${unit}${account.individualLimit.limit} limit.`);
    } else if (account?.credits?.balance) {
      lines.push(`Account credits: ${account.credits.unlimited ? "unlimited" : account.credits.balance}.`);
    }
    lines.push("Per-turn dollar cost is not reported by Codex app-server.");
    if (this.summary) {
      const plainSummary = this.summary
        .replace(/```[\s\S]*?```/g, "[code omitted]")
        .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_~]/g, "")
        .replace(/\s+/g, " ");
      const safeSummary = plainSummary.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      lines.push(`Reply summary: ${safeSummary}${this.summary.length === 600 ? "…" : ""}`);
    }
    return lines.join("\n").slice(0, 2400);
  }

  private async enqueueMarkdown(text: string): Promise<void> {
    const pieces: string[] = [];
    for (let offset = 0; offset < text.length; offset += 4000) pieces.push(text.slice(offset, offset + 4000));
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
        const batches: StreamChunk[][] = [];
        let batch: StreamChunk[] = [];
        let batchChars = 0;
        for (const chunk of chunks) {
          const chunkChars = JSON.stringify(chunk).length;
          if (batch.length > 0 && batchChars + chunkChars > 8_000) {
            batches.push(batch);
            batch = [];
            batchChars = 0;
          }
          batch.push(chunk);
          batchChars += chunkChars;
        }
        if (batch.length > 0) batches.push(batch);
        for (const chunkBatch of batches) {
          await slack.client.chat.appendStream({ channel: this.channel, ts: this.ts, chunks: chunkBatch });
        }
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

async function readAccountUsage(appServer: CodexAppServer, threadId: string): Promise<AccountUsageSnapshot | undefined> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      appServer.request("account/rateLimits/read", { threadId }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(Object.assign(new Error("Account usage read timed out"), { code: "usage_read_timeout" })), 5_000);
      }),
    ]) as Record<string, any>;
    const byLimit = result.rateLimitsByLimitId as Record<string, any> | undefined;
    const rate = byLimit?.codex ?? result.rateLimits;
    if (!rate || typeof rate !== "object") return undefined;
    return {
      primary: rate.primary,
      secondary: rate.secondary,
      individualLimit: rate.individualLimit,
      credits: rate.credits,
    };
  } catch (error) {
    log("debug", "codex_account_usage_unavailable", safeErrorFields(error));
    return undefined;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function developerInstructionsForSlack(appServer: CodexAppServer): Promise<string> {
  let configuredInstructions = "";
  try {
    const result = await appServer.request("config/read", { cwd: workdir });
    const config = result?.config as Record<string, unknown> | undefined;
    const instructions = config?.developer_instructions ?? config?.developerInstructions;
    if (typeof instructions === "string") configuredInstructions = instructions.trim();
  } catch (error) {
    log("warn", "codex_config_read_failed", safeErrorFields(error));
  }
  log("info", "slack_bridge_instructions_loaded", {
    configured_developer_instructions_present: Boolean(configuredInstructions),
  });
  return [configuredInstructions, slackBridgeInstructions].filter(Boolean).join("\n\n");
}

async function isSoloControlChannel(channel: string, userId: string): Promise<boolean> {
  const members: string[] = [];
  let cursor: string | undefined;
  do {
    const response = await slack.client.conversations.members({
      channel,
      limit: 3,
      ...(cursor ? { cursor } : {}),
    });
    members.push(...(response.members ?? []));
    if (members.length > 2) break;
    cursor = response.response_metadata?.next_cursor || undefined;
  } while (cursor);

  return members.length === 2 && members.includes(userId) && Boolean(botUserId && members.includes(botUserId));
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
    const sessionTitle = promptTitle(request);
    stream = await SlackRunStream.start(channel, threadTs, userId, teamId, requestId, workdir, sessionTitle);
    const savedId = threadMap[key];
    if (!savedId || !threadTitles[key]) {
      threadTitles[key] = sessionTitle;
      await saveThreadTitles();
    }
    const context = savedId ? "" : await threadContext(channel, threadTs, eventTs);
    const prompt = `${context}Latest request:\n${request}`;
    appServer = new CodexAppServer(workdir, slackCodexVersion);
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
      developerInstructions: await developerInstructionsForSlack(appServer),
    };
    const threadResult = savedId
      ? await appServer.request("thread/resume", { threadId: savedId, ...threadParams })
      : await appServer.request("thread/start", threadParams);
    codexThreadId = threadResult?.thread?.id;
    if (typeof codexThreadId !== "string") throw new Error("Codex app-server did not return a thread ID");
    stream.setSessionId(codexThreadId);
    threadMap[key] = codexThreadId;
    await saveThreadMap();
    const effectiveSandbox = threadResult?.sandbox;
    log("info", savedId ? "codex_thread_resumed" : "codex_thread_started", {
      request_id: requestId,
      codex_thread_id: codexThreadId,
      approval_policy: threadResult?.approvalPolicy,
      approvals_reviewer: threadResult?.approvalsReviewer,
      sandbox_policy_kind: sandboxPolicyKind(effectiveSandbox),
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
        input: [{ type: "text", text: `${slackTurnContext}\n\n${prompt}` }],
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
        } else if (message.method === "thread/tokenUsage/updated") {
          if (params.threadId !== codexThreadId || typeof params.tokenUsage !== "object" || params.tokenUsage === null) continue;
          const usage = params.tokenUsage as ThreadTokenUsage;
          stream.setTokenUsage(usage);
          log("info", "codex_thread_token_usage", {
            request_id: requestId,
            input_tokens: usage.total?.inputTokens,
            cached_input_tokens: usage.total?.cachedInputTokens,
            output_tokens: usage.total?.outputTokens,
            reasoning_output_tokens: usage.total?.reasoningOutputTokens,
            total_tokens: usage.total?.totalTokens,
            model_context_window: usage.modelContextWindow,
          });
        } else if (message.method === "turn/completed") {
          const turn = params.turn as { status?: string } | undefined;
          outcome = turn?.status === "failed" ? "failed" : turn?.status === "interrupted" ? "interrupted" : "completed";
          log("info", "codex_turn_completed", { request_id: requestId, elapsed_ms: Date.now() - startedAt, status: outcome });
          break;
        } else if (message.method === "error") {
          const serverError = params.error && typeof params.error === "object"
            ? params.error as { codexErrorInfo?: unknown; code?: unknown; willRetry?: unknown; message?: unknown }
            : undefined;
          const codexErrorInfo = serverError?.codexErrorInfo;
          const errorInfoObject = codexErrorInfo && typeof codexErrorInfo === "object"
            ? codexErrorInfo as Record<string, unknown>
            : undefined;
          const willRetry = params.willRetry === true;
          log(willRetry ? "warn" : "error", willRetry ? "codex_app_server_retrying" : "codex_app_server_error", {
            request_id: requestId,
            codex_thread_id: codexThreadId,
            error_code: typeof codexErrorInfo === "string"
              ? codexErrorInfo
              : typeof errorInfoObject?.kind === "string"
                ? errorInfoObject.kind
                : typeof errorInfoObject?.code === "string" || typeof errorInfoObject?.code === "number"
                  ? String(errorInfoObject.code)
              : typeof serverError?.code === "string" || typeof serverError?.code === "number"
                ? String(serverError.code)
                : "app_server_error",
            will_retry: willRetry,
            error_params_present: Boolean(serverError),
            error_info_type: codexErrorInfo === null ? "null" : Array.isArray(codexErrorInfo) ? "array" : typeof codexErrorInfo,
            error_info_keys: errorInfoObject ? Object.keys(errorInfoObject).sort().join(",") : undefined,
            error_message_length: typeof serverError?.message === "string" ? serverError.message.length : undefined,
            params_keys: Object.keys(params).sort().join(","),
          });
          // app-server can notify about a transient response disconnect before
          // it retries the turn itself. Keep consuming notifications in that
          // case; the eventual turn/completed event is authoritative.
          if (willRetry) continue;
          outcome = "failed";
          break;
        }
      }
      const generatedTitle = await codexThreadName(appServer, codexThreadId);
      if (generatedTitle && generatedTitle !== sessionTitle) {
        threadTitles[key] = generatedTitle;
        await saveThreadTitles();
        await renameSlackSession(channel, threadTs, generatedTitle, requestId);
      }
      stream.setSummary(finalResponse);
      const accountUsage = await readAccountUsage(appServer, codexThreadId);
      if (accountUsage) stream.setAccountUsage(accountUsage);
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
  kind: "mention" | "direct_message" | "solo_channel";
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
  const commandMatch = request.match(/^\/(new|list|status|help)(?:\s+([\s\S]*))?$/i);
  if (commandMatch) {
    const command = commandMatch[1]!.toLowerCase();
    const argument = commandMatch[2]?.trim();
    const key = `${channel}:${threadTs}`;
    if (command === "help") {
      await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: [
        "*Slack Codex commands*",
        "`/new` — start a fresh Codex session in this Slack thread (then send a task).",
        "`/status` — show the Codex session attached to this Slack thread.",
        "`/list` — list saved Slack threads and their Codex sessions for the configured `CODEX_WORKDIR`.",
        "`/help` — show this help.",
        "You can also send a normal message to continue the current session.",
      ].join("\n") });
      return;
    }
    if (command === "new") {
      if (argument) {
        await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "`/new` takes no arguments. Send your task in the next message to start a fresh session." });
        return;
      }
      delete threadMap[key];
      await saveThreadMap();
      await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "Started a fresh-session context for this Slack thread. Send a task to create the new Codex session." });
      return;
    }
    if (command === "status") {
      const sessionId = threadMap[key];
      await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: sessionId
        ? `This Slack thread is linked to Codex session \`${sessionId}\`.`
        : "This Slack thread has no Codex session yet. Send a task, or use `/new` first." });
      return;
    }
    if (command === "list") {
      if (argument) {
        await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: "`/list` takes no arguments." });
        return;
      }
      const sessions = Object.entries(threadMap).slice(-30).reverse();
      const lines = await Promise.all(sessions.map(async ([sessionKey, sessionId]) => {
        const separator = sessionKey.indexOf(":");
        const sessionChannel = sessionKey.slice(0, separator);
        const sessionThreadTs = sessionKey.slice(separator + 1);
        try {
          const permalink = await slack.client.chat.getPermalink({ channel: sessionChannel, message_ts: sessionThreadTs });
          return `• <${permalink.permalink}|Slack thread> — \`${sessionId}\``;
        } catch {
          return `• ${sessionChannel} / ${sessionThreadTs} — \`${sessionId}\``;
        }
      }));
      await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: lines.length
        ? `Saved Codex sessions for \`${workdir}\` (showing up to 30):\n${lines.join("\n")}`
        : `No saved Codex sessions for \`${workdir}\` yet.` });
      return;
    }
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
  slack_codex_version: slackCodexVersion,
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

slack.command("/codex", async ({ ack, command }) => {
  const [subcommand = "help", ...rest] = command.text.trim().split(/\s+/);
  const argument = rest.join(" ");
  log("info", "slack_command_received", {
    command: command.command,
    subcommand: subcommand || "help",
    channel_id: command.channel_id,
    user_id: command.user_id,
  });
  let acknowledged = false;
  const reply = async (text: string): Promise<void> => {
    await ack({ response_type: "ephemeral", text });
    acknowledged = true;
  };
  try {
  const channelSessions = Object.entries(threadMap).filter(([key]) => key.startsWith(`${command.channel_id}:`));
  if (subcommand === "help") {
    await reply([
      "Codex commands: `/codex new`, `/codex list`, `/codex status`, `/codex help`.",
      "`new` creates a new Slack thread to use as a fresh session. Reply to the bot's message with a task; in shared channels, mention the bot in your reply.",
      "Normal messages in existing Slack threads continue their attached Codex sessions.",
    ].join("\n"));
    return;
  }
  if (subcommand === "new") {
    if (argument) {
      await reply("Usage: `/codex new`");
      return;
    }
    await reply("Creating a fresh Codex session thread…");
    const created = await slack.client.chat.postMessage({
      channel: command.channel_id,
      text: `Fresh Codex session for <@${command.user_id}>. Reply in this thread with a task${command.channel_name === "directmessage" ? "." : "; in shared channels, mention the bot."}`,
    });
    if (created.ts) {
      await slack.client.chat.postMessage({
        channel: command.channel_id,
        thread_ts: created.ts,
        text: "This thread is ready. Send a task to start the Codex session.",
      });
    }
    return;
  }
  if (subcommand === "status") {
    const latest = channelSessions.at(-1);
    if (!latest) {
      await reply("No Codex sessions are saved for this channel yet.");
      return;
    }
    const title = threadTitles[latest[0]] ?? `Session ${latest[1].slice(0, 8)}`;
    const threadTs = latest[0].slice(command.channel_id.length + 1);
    await reply(`Latest session: *${title}*\nThread ${threadTs} · ID \`${latest[1].slice(0, 8)}\``);
    return;
  }
  if (subcommand === "list") {
    if (argument) {
      await reply("Usage: `/codex list`");
      return;
    }
    const sessions = channelSessions.slice(-20).reverse();
    if (sessions.length === 0) {
      await reply("No Codex sessions are saved for this channel yet.");
      return;
    }
    const lines = sessions.map(([key, id]) => {
      const threadTs = key.slice(command.channel_id.length + 1);
      const title = threadTitles[key] ?? `Session ${id.slice(0, 8)}`;
      return `• *${title}* · thread ${threadTs} · ID \`${id.slice(0, 8)}\``;
    });
    await reply(`Recent Codex sessions (up to 20):\n${lines.join("\n")}`);
    return;
  }
  await reply("Unknown subcommand. Try `/codex help`.");
  } catch (error) {
    log("error", "slack_command_failed", {
      command: command.command,
      subcommand: subcommand || "help",
      channel_id: command.channel_id,
      user_id: command.user_id,
      ...safeErrorFields(error),
    });
    if (!acknowledged) {
      try {
        await reply("The Codex command handler hit an error. Check the local bridge log for `slack_command_failed`.");
      } catch (responseError) {
        log("error", "slack_command_error_response_failed", safeErrorFields(responseError));
      }
    }
  }
});

slack.event("message", async ({ event, body }) => {
  if (("subtype" in event && event.subtype) || ("bot_id" in event && event.bot_id) || !event.user || !event.text) return;
  const common = {
    eventId: body.event_id ?? event.ts,
    eventTs: event.ts,
    channel: event.channel,
    threadTs: event.thread_ts ?? event.ts,
    userId: event.user,
    teamId: body.team_id,
    text: event.text,
  };
  if (event.channel_type === "im") {
    await handleUserMessage({ ...common, kind: "direct_message" });
    return;
  }
  if (event.channel_type !== "channel" && event.channel_type !== "group") return;
  if (botUserId && event.text.includes(`<@${botUserId}>`)) return;
  try {
    if (!await isSoloControlChannel(event.channel, event.user)) return;
  } catch (error) {
    log("warn", "slack_solo_channel_check_failed", {
      channel_id: event.channel,
      ...safeErrorFields(error),
    });
    return;
  }
  await handleUserMessage({ ...common, kind: "solo_channel" });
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
void hydrateSavedThreadTitles().catch((error: unknown) => {
  log("warn", "saved_thread_titles_hydration_failed", safeErrorFields(error));
});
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
