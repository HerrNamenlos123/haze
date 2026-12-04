// A minimal language-server client for tests: spawns `haze lsp` from this
// checkout and speaks JSON-RPC over its stdio with Content-Length framing.

import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

type Message = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
};

export type PublishedDiagnostics = {
  uri: string;
  diagnostics: {
    message: string;
    range: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
  }[];
};

export class TestLspClient {
  private proc: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private notificationWaiters: {
    match: (m: Message) => boolean;
    resolve: (m: Message) => void;
  }[] = [];
  readonly notifications: Message[] = [];
  stderr = "";

  /** `command`: the server to run; this checkout's dev compiler by default. */
  constructor(command: string[] = ["bun", "run", "src/main.ts", "lsp"]) {
    this.proc = spawn(command[0], command.slice(1), {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: "development" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
  }

  private drain() {
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length: (\d+)/i.exec(header);
      if (!m) {
        throw new Error(`bad LSP header: ${header}`);
      }
      const length = Number(m[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) {
        return;
      }
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      this.dispatch(JSON.parse(body) as Message);
    }
  }

  private dispatch(message: Message) {
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        waiter?.reject(new Error(message.error.message));
      } else {
        waiter?.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      // A request from the server (registerCapability, workDoneProgress):
      // accept it.
      this.send({ id: message.id, result: null });
      return;
    }
    this.notifications.push(message);
    for (const waiter of [...this.notificationWaiters]) {
      if (waiter.match(message)) {
        this.notificationWaiters.splice(
          this.notificationWaiters.indexOf(waiter),
          1
        );
        waiter.resolve(message);
      }
    }
  }

  private send(message: object) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.proc.stdin?.write(
      `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`
    );
  }

  request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject: reject,
      });
      this.send({ id: id, method: method, params: params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method: method, params: params });
  }

  /** The first notification (already received or later) that matches. */
  waitForNotification(
    match: (m: Message) => boolean,
    timeoutMs: number
  ): Promise<Message> {
    const seen = this.notifications.find(match);
    if (seen) {
      return Promise.resolve(seen);
    }
    return new Promise<Message>((resolve, reject) => {
      const waiter = { match: match, resolve: resolve };
      this.notificationWaiters.push(waiter);
      setTimeout(() => {
        const index = this.notificationWaiters.indexOf(waiter);
        if (index >= 0) {
          this.notificationWaiters.splice(index, 1);
          reject(
            new Error(
              `no matching notification within ${timeoutMs} ms; received:\n${this.notifications
                .map((n) => JSON.stringify(n).slice(0, 300))
                .join("\n")
                .slice(-4000)}\nserver stderr:\n${this.stderr.slice(-2000)}`
            )
          );
        }
      }, timeoutMs);
    });
  }

  /** Diagnostics published for `uri` that satisfy `accept`. */
  waitForDiagnostics(
    uri: string,
    accept: (d: PublishedDiagnostics) => boolean,
    timeoutMs: number
  ): Promise<PublishedDiagnostics> {
    return this.waitForNotification(
      (m) =>
        m.method === "textDocument/publishDiagnostics" &&
        (m.params as PublishedDiagnostics).uri === uri &&
        accept(m.params as PublishedDiagnostics),
      timeoutMs
    ).then((m) => m.params as PublishedDiagnostics);
  }

  async initialize(rootDir: string) {
    await this.request("initialize", {
      processId: process.pid,
      rootUri: `file://${rootDir}`,
      capabilities: {
        workspace: {
          didChangeWatchedFiles: { dynamicRegistration: true },
        },
        window: { workDoneProgress: true },
      },
    });
    this.notify("initialized", {});
  }

  async shutdown() {
    try {
      await Promise.race([
        this.request("shutdown", null),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      this.notify("exit", null);
    } finally {
      setTimeout(() => this.proc.kill("SIGKILL"), 500);
    }
  }
}
