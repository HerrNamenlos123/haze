import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  State,
} from "vscode-languageclient/node";

// The Haze language server: start, stop and restart it, and show its state in
// the status bar. The server runs `haze lsp` over stdio; the command comes from
// the `haze.server.*` settings.

/** What the status bar item shows. */
type ServerState =
  | { kind: "stopped" }
  | { kind: "starting" }
  | { kind: "analyzing"; message: string }
  | { kind: "ready" }
  | { kind: "crashed"; message: string };

/** The server's `haze/status` notification (src/Lsp/Server.ts, sendStatus). */
type StatusNotification = {
  state: "analyzing" | "ready" | "failed";
  message: string;
};

const STATUS_NOTIFICATION = "haze/status";

let client: LanguageClient | undefined;
// Set while we stop the client ourselves, so the client's Stopped state is
// told apart from a server that died.
let stopping = false;
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
// Start and stop run one after another, never interleaved.
let queue: Promise<void> = Promise.resolve();

function serialized(run: () => Promise<void>): Promise<void> {
  queue = queue.then(run, run);
  return queue;
}

function setState(next: ServerState) {
  switch (next.kind) {
    case "stopped":
      statusItem.text = "$(circle-slash) Haze";
      statusItem.tooltip = "Haze language server: stopped";
      statusItem.backgroundColor = undefined;
      break;
    case "starting":
      statusItem.text = "$(loading~spin) Haze";
      statusItem.tooltip = "Haze language server: starting";
      statusItem.backgroundColor = undefined;
      break;
    case "analyzing":
      statusItem.text = "$(sync~spin) Haze";
      statusItem.tooltip = `Haze language server: analyzing ${next.message}`;
      statusItem.backgroundColor = undefined;
      break;
    case "ready":
      statusItem.text = "$(check) Haze";
      statusItem.tooltip = "Haze language server: ready";
      statusItem.backgroundColor = undefined;
      break;
    case "crashed":
      statusItem.text = "$(error) Haze";
      statusItem.tooltip = `Haze language server: ${next.message}`;
      statusItem.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.errorBackground"
      );
      break;
    default: {
      const unknown: never = next;
      throw new Error(`unknown server state ${JSON.stringify(unknown)}`);
    }
  }
}

/** The server command from the settings; an empty cwd means VS Code's. */
function serverCommand(): { command: string; args: string[]; cwd: string } {
  const config = vscode.workspace.getConfiguration("haze.server");
  return {
    command: config.get<string>("command", "haze"),
    args: config.get<string[]>("args", ["lsp"]),
    cwd: config.get<string>("cwd", ""),
  };
}

function serverOptions(): ServerOptions {
  const server = serverCommand();
  return {
    command: server.command,
    args: server.args,
    options: server.cwd ? { cwd: server.cwd } : undefined,
  };
}

function describeCommand(): string {
  const server = serverCommand();
  const line = [server.command, ...server.args].join(" ");
  return server.cwd ? `${line} (in ${server.cwd})` : line;
}

async function startClient(): Promise<void> {
  if (client) {
    return;
  }
  setState({ kind: "starting" });
  const clientOptions: LanguageClientOptions = {
    // .hzui components are module sources too (compiled by the hzui plugin).
    documentSelector: [{ language: "haze" }, { language: "hzui" }],
    outputChannel: output,
    traceOutputChannel: output,
  };
  const next = new LanguageClient(
    "haze",
    "Haze Language Server",
    serverOptions(),
    clientOptions
  );
  next.onDidChangeState((event) => {
    if (client !== next) {
      return;
    }
    if (event.newState === State.Starting) {
      setState({ kind: "starting" });
    } else if (event.newState === State.Running) {
      setState({ kind: "analyzing", message: "" });
    } else if (event.newState === State.Stopped && !stopping) {
      setState({ kind: "crashed", message: "the server stopped" });
    }
  });
  next.onNotification(STATUS_NOTIFICATION, (status: StatusNotification) => {
    if (client !== next) {
      return;
    }
    if (status.state === "analyzing") {
      setState({ kind: "analyzing", message: status.message });
    } else if (status.state === "ready") {
      setState({ kind: "ready" });
    } else {
      setState({ kind: "crashed", message: status.message });
    }
  });
  client = next;
  try {
    await next.start();
  } catch (error) {
    client = undefined;
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`could not start ${describeCommand()}: ${message}`);
    setState({ kind: "crashed", message: `could not start: ${message}` });
    const choice = await vscode.window.showErrorMessage(
      `Haze language server could not start (${describeCommand()}): ${message}`,
      "Open Settings",
      "Show Output"
    );
    if (choice === "Open Settings") {
      void vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "haze.server"
      );
    } else if (choice === "Show Output") {
      output.show(true);
    }
  }
}

async function stopClient(): Promise<void> {
  const running = client;
  if (!running) {
    setState({ kind: "stopped" });
    return;
  }
  stopping = true;
  try {
    if (running.isRunning()) {
      await running.stop();
    }
  } catch (error) {
    output.appendLine(
      `stopping the server failed: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    stopping = false;
    client = undefined;
    setState({ kind: "stopped" });
  }
}

const start = () => serialized(startClient);
const stop = () => serialized(stopClient);
const restart = () =>
  serialized(async () => {
    await stopClient();
    await startClient();
  });

/** The status bar item's click: the actions that fit the current state. */
async function pickAction() {
  const running = client !== undefined;
  const actions: { label: string; run: () => unknown }[] = [];
  if (running) {
    actions.push({ label: "$(debug-restart) Restart", run: restart });
    actions.push({ label: "$(debug-stop) Stop", run: stop });
  } else {
    actions.push({ label: "$(debug-start) Start", run: start });
  }
  actions.push({ label: "$(output) Show Output", run: () => output.show(true) });
  actions.push({
    label: "$(gear) Settings",
    run: () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "haze."),
  });
  const choice = await vscode.window.showQuickPick(actions, {
    placeHolder:
      typeof statusItem.tooltip === "string" ? statusItem.tooltip : undefined,
  });
  await choice?.run();
}

export async function activate(ctx: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel("Haze Language Server");
  statusItem = vscode.window.createStatusBarItem(
    "haze.status",
    vscode.StatusBarAlignment.Left
  );
  statusItem.name = "Haze Language Server";
  statusItem.command = "haze.serverActions";
  setState({ kind: "stopped" });
  statusItem.show();

  ctx.subscriptions.push(
    output,
    statusItem,
    vscode.commands.registerCommand("haze.startServer", start),
    vscode.commands.registerCommand("haze.stopServer", stop),
    vscode.commands.registerCommand("haze.restartServer", restart),
    vscode.commands.registerCommand("haze.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("haze.serverActions", pickAction),
    vscode.workspace.onDidChangeConfiguration((event) => {
      // A new command takes effect on the next start: restart a running server.
      if (event.affectsConfiguration("haze.server") && client) {
        void restart();
      }
    })
  );

  if (vscode.workspace.getConfiguration("haze.server").get("autoStart", true)) {
    await start();
  }
}

export async function deactivate() {
  await stop();
}
