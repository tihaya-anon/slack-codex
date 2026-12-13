import { App, LogLevel } from "@slack/bolt";
import { Codex, type Thread } from "@openai/codex-sdk";
import "dotenv/config";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workdir = process.env.CODEX_WORKDIR ? path.resolve(root, process.env.CODEX_WORKDIR) : root;
const timeoutMs = Number(process.env.CODEX_TIMEOUT_SECONDS ?? "1800") * 1000;
const maxMessages = Math.max(1, Math.min(Number(process.env.SLACK_MAX_THREAD_MESSAGES ?? "20"), 100));
const allowedUsers = new Set((process.env.SLACK_ALLOWED_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const allowedChannels = new Set((process.env.SLACK_ALLOWED_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const stateDir = path.resolve(process.env.STATE_DIR ?? path.join(root, "state"));
const statePath = path.join(stateDir, "threads.json");

const botToken = process.env.SLACK_BOT_TOKEN;
const appToken = process.env.SLACK_APP_TOKEN;
if (!botToken || !appToken) throw new Error("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in .env or the environment.");
if (allowedUsers.size === 0) throw new Error("Set SLACK_ALLOWED_USER_IDS to one or more trusted Slack member IDs.");

const slack = new App({ token: botToken, appToken, socketMode: true, logLevel: LogLevel.INFO });
const codex = new Codex();
const threadLocks = new Set<string>();
const seenEvents = new Map<string, number>();
let botUserId: string | undefined;
let threadMap: Record<string, string> = {};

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

function splitSlackMessage(text: string): string[] {
  const chunks: string[] = [];
  while (text.length > 0) {
    let end = Math.min(text.length, 3800);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end);
      if (newline > 0) end = newline;
    }
    chunks.push(text.slice(0, end));
    text = text.slice(end).replace(/^\n+/, "");
  }
  return chunks;
}

async function postLong(channel: string, threadTs: string, text: string): Promise<void> {
  for (const chunk of splitSlackMessage(text || "Codex finished without a text response.")) {
    await slack.client.chat.postMessage({ channel, thread_ts: threadTs, text: chunk });
  }
}

async function threadContext(channel: string, threadTs: string, currentTs: string): Promise<string> {
  const result = await slack.client.conversations.replies({ channel, ts: threadTs, limit: 1000 });
  const transcript = (result.messages ?? [])
    .slice(-maxMessages)
    .filter((message) => message.ts !== currentTs && message.text?.trim())
    .map((message) => `${message.user === botUserId ? "ASSISTANT" : "USER"}: ${message.text!.trim()}`)
    .join("\n");
  return transcript ? `Slack thread context (oldest first):\n${transcript}\n\n` : "";
}

async function runTurn(key: string, channel: string, threadTs: string, currentTs: string, request: string): Promise<void> {
  const savedId = threadMap[key];
  const context = savedId ? "" : await threadContext(channel, threadTs, currentTs);
  const prompt = `${context}Latest request:\n${request}`;
  const thread: Thread = savedId
    ? codex.resumeThread(savedId, { workingDirectory: workdir, skipGitRepoCheck: true, sandboxMode: "workspace-write" })
    : codex.startThread({ workingDirectory: workdir, skipGitRepoCheck: true, sandboxMode: "workspace-write" });

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    let latestMessage = "";
    const { events } = await thread.runStreamed(prompt, { signal: abort.signal });
    for await (const event of events) {
      if (event.type === "thread.started") {
        threadMap[key] = event.thread_id;
        await saveThreadMap();
      } else if (event.type === "item.completed" && event.item.type === "agent_message") {
        latestMessage = event.item.text;
      } else if (event.type === "turn.failed") {
        throw new Error(event.error.message);
      }
    }
    await postLong(channel, threadTs, latestMessage || "Codex finished without a text response.");
  } finally {
    clearTimeout(timer);
  }
}

slack.event("app_mention", async ({ event, body, say, client, logger }) => {
  const threadTs = event.thread_ts ?? event.ts;
  const userId = "user" in event ? event.user : undefined;
  const channel = "channel" in event ? event.channel : undefined;
  const text = "text" in event ? event.text : "";
  if (!channel || !threadTs || !userId) return;
  if (!allowedUsers.has(userId)) {
    await say({ channel, thread_ts: threadTs, text: "You are not authorized to control this Codex instance." });
    return;
  }
  if (allowedChannels.size > 0 && !allowedChannels.has(channel)) return;
  const eventId = body.event_id ?? event.ts;
  if (!claimEvent(eventId)) return;

  const request = text.replace(new RegExp(`<@${botUserId}>`, "g"), "").trim();
  if (!request) {
    await say({ channel, thread_ts: threadTs, text: "Tell me what you want Codex to do." });
    return;
  }
  const key = `${channel}:${threadTs}`;
  if (threadLocks.has(key)) {
    await say({ channel, thread_ts: threadTs, text: "Codex is already working on this thread. Send another message when it finishes." });
    return;
  }
  threadLocks.add(key);
  await say({ channel, thread_ts: threadTs, text: `Working in \`${workdir}\`…` });
  void runTurn(key, channel, threadTs, event.ts, request).catch(async (error: unknown) => {
    logger.error(error);
    const message = error instanceof Error ? error.message : String(error);
    try {
      await client.chat.postMessage({ channel, thread_ts: threadTs, text: `Codex failed: ${message.slice(0, 2500)}` });
    } catch (slackError) {
      logger.error(slackError);
    }
  }).finally(() => threadLocks.delete(key));
});

await loadThreadMap();
if (process.env.CODEX_WORKDIR && !process.env.CODEX_WORKDIR.startsWith("/")) {
  console.warn("CODEX_WORKDIR is relative; it resolves from the project root.");
}
const auth = await slack.client.auth.test();
botUserId = auth.user_id;
console.log(`Slack Codex bridge connected as ${botUserId}; working directory: ${workdir}`);
await slack.start();
