import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogFields = Record<string, string | number | boolean | null | undefined>;
const levelWeight: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const consoleMinLevel: LogLevel = "info";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logDir = process.env.LOG_DIR ? path.resolve(projectRoot, process.env.LOG_DIR) : path.join(projectRoot, "logs");
const configuredRetentionDays = Number(process.env.LOG_RETENTION_DAYS ?? "14");
const retentionDays = Number.isFinite(configuredRetentionDays) ? Math.max(1, configuredRetentionDays) : 14;
let fileQueue: Promise<void> = Promise.resolve();

function dayStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

/** Writes metadata only. Callers must never pass message text, prompts, command output, or tool arguments. */
export function log(level: LogLevel, event: string, fields: LogFields = {}): void {
  const now = new Date();
  const record = {
    timestamp: now.toISOString(),
    level,
    event,
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
  };
  const line = `${JSON.stringify(record)}\n`;
  if (levelWeight[level] >= levelWeight[consoleMinLevel]) {
    const output = level === "error" ? process.stderr : process.stdout;
    output.write(line);
  }

  // The file log intentionally keeps debug records even when console output is quieter.
  const filePath = path.join(logDir, `bridge-${dayStamp(now)}.jsonl`);
  fileQueue = fileQueue
    .then(async () => {
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      await appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
    })
    .catch((error: unknown) => {
      // Do not include exception messages here; they can contain request data.
      const fallback = {
        timestamp: new Date().toISOString(),
        level: "error",
        event: "log_write_failed",
        error_code: errorCode(error),
      };
      process.stderr.write(`${JSON.stringify(fallback)}\n`);
    });
}

export async function flushLogs(): Promise<void> {
  await fileQueue;
}

export async function pruneOldLogs(): Promise<void> {
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const names = await readdir(logDir);
  await Promise.all(names.map(async (name) => {
    const match = /^bridge-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!match) return;
    const fileDate = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (Number.isFinite(fileDate) && fileDate < cutoff) {
      await rm(path.join(logDir, name), { force: true });
    }
  }));
}

export function getLogDir(): string {
  return logDir;
}
