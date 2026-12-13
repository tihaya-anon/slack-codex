import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type JsonRpcId = string | number;

export type AppServerMessage = {
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};

class MessageQueue {
  private readonly messages: AppServerMessage[] = [];
  private readonly waiters: Array<{ resolve: (value: AppServerMessage) => void; reject: (error: Error) => void }> = [];
  private closedError: Error | undefined;

  push(message: AppServerMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(message);
    else this.messages.push(message);
  }

  next(): Promise<AppServerMessage> {
    const message = this.messages.shift();
    if (message) return Promise.resolve(message);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  close(error: Error): void {
    this.closedError = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }
}

export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly messages = new MessageQueue();
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly requestMethods = new Map<JsonRpcId, string>();
  private readonly serverRequests = new Set<Promise<void>>();
  private nextId = 1;
  private closed = false;
  private serverRequestHandler: ((message: AppServerMessage) => Promise<unknown>) | undefined;
  private readonly ready: Promise<void>;

  constructor(cwd: string, private readonly clientVersion = "unknown") {
    this.child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.ready = new Promise((resolve, reject) => {
      this.child.once("spawn", resolve);
      this.child.once("error", reject);
    });

    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => this.receiveLine(line));
    // Drain stderr so a verbose app-server cannot block on a full pipe. Do not
    // persist it: diagnostics may contain command or user supplied content.
    this.child.stderr.resume();
    this.child.on("close", (code) => {
      this.closed = true;
      const error = new Error(`Codex app-server exited (${code ?? "signal"})`);
      this.messages.close(error);
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      this.requestMethods.clear();
    });
  }

  setServerRequestHandler(handler: (message: AppServerMessage) => Promise<unknown>): void {
    this.serverRequestHandler = handler;
  }

  async initialize(): Promise<void> {
    await this.ready;
    await this.request("initialize", {
      clientInfo: { name: "slack-codex", title: "Slack Codex", version: this.clientVersion },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    });
    this.notify("initialized", {});
  }

  async request(method: string, params: Record<string, unknown>): Promise<any> {
    await this.ready;
    if (this.closed) throw new Error("Codex app-server is closed");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.requestMethods.delete(id);
        reject(Object.assign(new Error("Codex app-server request timed out"), { code: "app_server_timeout" }));
      }, 120_000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.requestMethods.set(id, method);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.write({ method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  nextMessage(): Promise<AppServerMessage> {
    return this.messages.next();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    const forceTimer = setTimeout(() => this.child.kill("SIGTERM"), 1_500);
    forceTimer.unref();
    await Promise.race([
      new Promise<void>((resolve) => this.child.once("close", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    clearTimeout(forceTimer);
    if (!this.child.killed) this.child.kill("SIGTERM");
    await Promise.allSettled([...this.serverRequests]);
  }

  private receiveLine(line: string): void {
    let message: AppServerMessage;
    try {
      message = JSON.parse(line) as AppServerMessage;
    } catch {
      this.messages.close(Object.assign(new Error("Invalid JSON from Codex app-server"), { code: "app_server_invalid_json" }));
      return;
    }
    if (message.id !== undefined && message.method) {
      const work = this.handleServerRequest(message).finally(() => this.serverRequests.delete(work));
      this.serverRequests.add(work);
      return;
    }
    if (message.id !== undefined) {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      const method = this.requestMethods.get(message.id);
      this.requestMethods.delete(message.id);
      if (message.error) {
        request.reject(Object.assign(new Error("Codex app-server request failed"), {
          code: String(message.error.code ?? "app_server_error"),
          operation: method,
        }));
      } else {
        request.resolve(message.result);
      }
      return;
    }
    this.messages.push(message);
  }

  private async handleServerRequest(message: AppServerMessage): Promise<void> {
    if (message.id === undefined || !this.serverRequestHandler) {
      if (message.id !== undefined) this.respondError(message.id, -32601, "Unsupported request");
      return;
    }
    try {
      const result = await this.serverRequestHandler(message);
      this.respond(message.id, result);
    } catch {
      this.respondError(message.id, -32603, "Request could not be handled");
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}
