// `haze lsp`: the Haze language server over stdio.
//
// This thread speaks the protocol and owns the editor's documents; the
// analysis runs in a worker (AnalysisWorker.ts, Engine.ts). The worker's
// results are for the document versions it read, and the editor moves on in
// the meantime, so every position is carried across the edits since
// (EditLog.ts): hover and definition answer at once from the newest index,
// and diagnostics land where their text is now.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  type CompletionItem as LspCompletionItem,
  CompletionItemKind,
  type CompletionList as LspCompletionList,
  createConnection,
  type Diagnostic,
  DiagnosticSeverity,
  DidChangeWatchedFilesNotification,
  type Hover,
  type InitializeParams,
  type Location as LspLocation,
  ProposedFeatures,
  type Range,
  TextDocumentSyncKind,
  type WorkDoneProgressServerReporter,
} from "vscode-languageserver/node";
import { URI } from "vscode-uri";
import { getSourceRoot, isInstalledBuild } from "../shared/InstallPaths";
import type { WorkerData } from "./AnalysisWorker";
import { EditLog, LineTable } from "./EditLog";
import type { CompletionItemKind as HazeCompletionKind } from "../Semantic/Completion";
import {
  type CompletionList,
  type FileDiagnostic,
  type FileDiagnostics,
  type FileIndex,
  type FromWorker,
  hashText,
  type IndexEntry,
  type Location,
  Severity,
  type Span,
  type TextVersion,
  type ToWorker,
} from "./Protocol";

type Document = {
  uri: string;
  text: string;
  version: number;
  lines: LineTable;
  log: EditLog;
  /** The version and text hash the document was opened with. */
  openedVersion: number;
  openedHash: string;
};

type FileIndexes = {
  /** The newest index, maybe of an analysis that stopped at an error. */
  latest: FileIndex | null;
  /** The newest index of an analysis that went through. */
  complete: FileIndex | null;
};

/**
 * The analysis worker's entry: in a source checkout, the file next to this
 * one; in a compiled haze, the second entrypoint its `bun build --compile`
 * embedded (package.json build, scripts/install.ts), which Bun finds by its
 * path below src/.
 */
function analysisWorkerEntry(): URL | string {
  const source = new URL("./AnalysisWorker.ts", import.meta.url);
  return existsSync(fileURLToPath(source)) ? source : "./Lsp/AnalysisWorker.ts";
}

/** Server-to-client notification with the analysis state, see sendStatus. */
const STATUS_NOTIFICATION = "haze/status";

const LSP_COMPLETION_KINDS: Record<HazeCompletionKind, CompletionItemKind> = {
  field: CompletionItemKind.Field,
  method: CompletionItemKind.Method,
  function: CompletionItemKind.Function,
  variable: CompletionItemKind.Variable,
  constant: CompletionItemKind.Constant,
  struct: CompletionItemKind.Struct,
  enum: CompletionItemKind.Enum,
  enumMember: CompletionItemKind.EnumMember,
  typeAlias: CompletionItemKind.Interface,
  namespace: CompletionItemKind.Module,
  typeParameter: CompletionItemKind.TypeParameter,
  primitive: CompletionItemKind.Keyword,
  keyword: CompletionItemKind.Keyword,
};

function uriToPath(uri: string): string {
  return path.resolve(URI.parse(uri).fsPath);
}

function pathToUri(filepath: string): string {
  return URI.file(filepath).toString();
}

export function startLsp(): Promise<never> {
  if (!process.argv.includes("--stdio")) {
    process.argv.push("--stdio");
  }
  const connection = createConnection(ProposedFeatures.all);
  const documents = new Map<string, Document>();
  const indexes = new Map<string, FileIndexes>();
  /** Per file, the latest diagnostics of every module that reported some. */
  const heldDiagnostics = new Map<string, Map<string, FileDiagnostics>>();

  const worker = new Worker(analysisWorkerEntry(), {
    workerData: {
      // Where a dev compiler finds (and builds) the native parser; an
      // installed one uses the parser it ships.
      repoRoot: isInstalledBuild() ? process.cwd() : getSourceRoot(),
    } satisfies WorkerData,
  });
  const toWorker = (message: ToWorker | { type: "shutdown" }) =>
    worker.postMessage(message);
  // The editor's status display (the VS Code extension's status bar item).
  // "analyzing" while a pass works through modules, "ready" once the worker
  // is idle, "failed" once the worker is gone and nothing will be analyzed.
  // Clients that do not know the notification ignore it.
  const sendStatus = (status: {
    state: "analyzing" | "ready" | "failed";
    message: string;
  }) => {
    void connection.sendNotification(STATUS_NOTIFICATION, status);
  };
  let shuttingDown = false;
  worker.on("error", (error) => {
    connection.console.error(
      `analysis worker failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
    );
  });
  worker.on("exit", (code) => {
    if (!shuttingDown) {
      sendStatus({
        state: "failed",
        message: `analysis worker exited (code ${code})`,
      });
    }
    // No answer will come: let the editor stop waiting.
    for (const answer of pendingCompletions.values()) {
      answer(null);
    }
    pendingCompletions.clear();
  });

  // -------------------------------------------------------------------------
  // Versions: from a result's version of a file to the editor's, and back.
  // -------------------------------------------------------------------------

  /**
   * The version of `doc` a result for `of` stands for: its own version, or,
   * for a result read from disk, the opened version if the document was
   * opened with that very text. Null: the result is for another text.
   */
  const versionIn = (doc: Document, of: TextVersion): number | null => {
    let version: number | null = of.version;
    if (version === null && of.textHash === doc.openedHash) {
      version = doc.openedVersion;
    }
    return version !== null && doc.log.covers(version) ? version : null;
  };

  /** A span of a result, in the editor's current text; null if edited away. */
  const currentRange = (of: TextVersion, span: Span): Range | null => {
    const doc = documents.get(of.path);
    if (!doc) {
      return span.range;
    }
    const version = versionIn(doc, of);
    if (version === null) {
      return null;
    }
    const start = doc.log.fromVersion(span.start, version);
    const end = doc.log.fromVersion(
      Math.max(span.start, span.end - 1),
      version
    );
    if (start === null || end === null) {
      return null;
    }
    return {
      start: doc.lines.positionAt(start),
      end: doc.lines.positionAt(end + (span.end > span.start ? 1 : 0)),
    };
  };

  const currentLocation = (location: Location): LspLocation | null => {
    const range = currentRange(location, location.span);
    return range ? { uri: pathToUri(location.path), range: range } : null;
  };

  /** Forgets edits no held result refers to any more. */
  const trimLog = (filepath: string) => {
    const doc = documents.get(filepath);
    if (!doc) {
      return;
    }
    const held: TextVersion[] = [];
    const fileIndexes = indexes.get(filepath);
    if (fileIndexes?.latest) {
      held.push(fileIndexes.latest);
    }
    if (fileIndexes?.complete) {
      held.push(fileIndexes.complete);
    }
    for (const diagnostics of heldDiagnostics.get(filepath)?.values() ?? []) {
      held.push(diagnostics);
    }
    let oldest = doc.version;
    for (const of of held) {
      const version = versionIn(doc, of);
      if (version !== null && version < oldest) {
        oldest = version;
      }
    }
    doc.log.forgetThrough(oldest - 1);
  };

  // -------------------------------------------------------------------------
  // Results from the worker.
  // -------------------------------------------------------------------------

  const toLspDiagnostic = (
    of: TextVersion,
    d: FileDiagnostic
  ): Diagnostic | null => {
    const range = currentRange(of, d.span);
    if (!range) {
      return null;
    }
    return {
      range: range,
      severity:
        d.severity === Severity.Warning
          ? DiagnosticSeverity.Warning
          : DiagnosticSeverity.Error,
      message: d.message,
      code: d.code,
      source: "haze",
      relatedInformation: d.related.flatMap((r) => {
        const location = currentLocation(r.location);
        return location ? [{ location: location, message: r.message }] : [];
      }),
    };
  };

  /** Completion requests the worker has not answered yet, by id. */
  const pendingCompletions = new Map<
    number,
    (list: CompletionList | null) => void
  >();
  let nextCompletionId = 0;

  let progress: Promise<WorkDoneProgressServerReporter | null> =
    Promise.resolve(null);
  let clientShowsProgress = false;
  let watchFiles = false;

  worker.on("message", (message: FromWorker) => {
    switch (message.type) {
      case "results": {
        for (const index of message.indexes) {
          const held = indexes.get(index.path) ?? {
            latest: null,
            complete: null,
          };
          held.latest = index;
          if (index.complete) {
            held.complete = index;
          }
          indexes.set(index.path, held);
          trimLog(index.path);
        }
        const touched = new Set<string>();
        for (const file of message.diagnostics) {
          let owners = heldDiagnostics.get(file.path);
          if (!owners) {
            owners = new Map();
            heldDiagnostics.set(file.path, owners);
          }
          if (file.diagnostics.length > 0) {
            owners.set(file.owner, file);
          } else {
            owners.delete(file.owner);
          }
          touched.add(file.path);
        }
        for (const filepath of touched) {
          const owners = [...(heldDiagnostics.get(filepath)?.values() ?? [])];
          void connection.sendDiagnostics({
            uri: pathToUri(filepath),
            diagnostics: owners.flatMap((file) =>
              file.diagnostics.flatMap((d) => {
                const lsp = toLspDiagnostic(file, d);
                return lsp ? [lsp] : [];
              })
            ),
          });
          if (owners.length === 0) {
            heldDiagnostics.delete(filepath);
          }
          trimLog(filepath);
        }
        break;
      }
      case "log":
        connection.console.log(message.message);
        break;
      case "progress":
        if (message.state !== "end") {
          sendStatus({ state: "analyzing", message: message.message });
        }
        if (!clientShowsProgress) {
          break;
        }
        if (message.state === "begin") {
          progress = connection.window
            .createWorkDoneProgress()
            .then((reporter) => {
              reporter.begin("Haze", undefined, message.message);
              return reporter;
            })
            .catch(() => null);
        } else if (message.state === "report") {
          void progress.then((r) => r?.report(message.message));
        } else {
          void progress.then((r) => r?.done());
          progress = Promise.resolve(null);
        }
        break;
      case "completion": {
        const pending = pendingCompletions.get(message.id);
        pendingCompletions.delete(message.id);
        pending?.(message.list);
        break;
      }
      case "idle":
        sendStatus({ state: "ready", message: "" });
        break;
      default:
        connection.console.error(
          `unknown message from the analysis worker: ${JSON.stringify(message)}`
        );
    }
  });

  // -------------------------------------------------------------------------
  // Answers.
  // -------------------------------------------------------------------------

  /** The index entry under the cursor in an open document. */
  const entryAt = (
    uri: string,
    position: { line: number; character: number },
    endInclusive: boolean
  ): { entry: IndexEntry; index: FileIndex } | null => {
    const filepath = uriToPath(uri);
    const doc = documents.get(filepath);
    const held = indexes.get(filepath);
    if (!doc || !held) {
      return null;
    }
    const offset = doc.lines.offsetAt(position);
    if (offset === null) {
      return null;
    }
    for (const index of [held.latest, held.complete]) {
      if (!index) {
        continue;
      }
      const version = versionIn(doc, index);
      if (version === null) {
        continue;
      }
      const at = doc.log.toVersion(offset, version);
      if (at === null) {
        continue;
      }
      const entry = findEntry(index.entries, at, endInclusive);
      if (entry) {
        return { entry: entry, index: index };
      }
    }
    return null;
  };

  connection.onHover((params): Hover | null => {
    const found = entryAt(params.textDocument.uri, params.position, false);
    if (!found?.entry.hover) {
      return null;
    }
    const range = currentRange(found.index, {
      start: found.entry.start,
      end: found.entry.end,
      range: { start: params.position, end: params.position },
    });
    return {
      contents: { kind: "markdown", value: found.entry.hover },
      range: range ?? undefined,
    };
  });

  connection.onDefinition((params): LspLocation[] => {
    const found = entryAt(params.textDocument.uri, params.position, true);
    if (!found) {
      return [];
    }
    return found.entry.definitions.flatMap((d) => {
      const location = currentLocation(d);
      return location ? [location] : [];
    });
  });

  connection.onCompletion(
    (params, token): Promise<LspCompletionList | null> | null => {
      const filepath = uriToPath(params.textDocument.uri);
      const doc = documents.get(filepath);
      if (!doc) {
        return null;
      }
      const offset = doc.lines.offsetAt(params.position);
      if (offset === null) {
        return null;
      }
      const id = nextCompletionId++;
      const answer = new Promise<CompletionList | null>((resolve) => {
        pendingCompletions.set(id, resolve);
      });
      token.onCancellationRequested(() =>
        toWorker({ type: "cancelCompletion", id: id })
      );
      toWorker({
        type: "complete",
        id: id,
        path: filepath,
        offset: offset,
        version: doc.version,
      });
      return answer.then((list) =>
        list === null
          ? null
          : {
              isIncomplete: list.incomplete,
              items: list.items.map(
                (item): LspCompletionItem => ({
                  label: item.label,
                  kind: LSP_COMPLETION_KINDS[item.kind],
                  detail: item.detail ?? undefined,
                })
              ),
            }
      );
    }
  );

  // -------------------------------------------------------------------------
  // Documents.
  // -------------------------------------------------------------------------

  connection.onInitialize((params: InitializeParams) => {
    clientShowsProgress = params.capabilities.window?.workDoneProgress === true;
    watchFiles =
      params.capabilities.workspace?.didChangeWatchedFiles
        ?.dynamicRegistration === true;
    return {
      capabilities: {
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
        },
        hoverProvider: true,
        definitionProvider: true,
        completionProvider: { triggerCharacters: ["."] },
      },
    };
  });

  connection.onInitialized(() => {
    if (watchFiles) {
      // Files changed outside the editor (a git checkout, another editor)
      // and files created or deleted change what modules read.
      void connection.client.register(DidChangeWatchedFilesNotification.type, {
        watchers: [
          { globPattern: "**/*.hz" },
          { globPattern: "**/*.hzui" },
          { globPattern: "**/haze.toml" },
        ],
      });
    }
  });

  connection.onDidOpenTextDocument((params) => {
    const filepath = uriToPath(params.textDocument.uri);
    const text = params.textDocument.text;
    const version = params.textDocument.version;
    documents.set(filepath, {
      uri: params.textDocument.uri,
      text: text,
      version: version,
      lines: new LineTable(text),
      log: new EditLog(version),
      openedVersion: version,
      openedHash: hashText(text),
    });
    toWorker({ type: "open", path: filepath, text: text, version: version });
  });

  connection.onDidChangeTextDocument((params) => {
    const filepath = uriToPath(params.textDocument.uri);
    const doc = documents.get(filepath);
    if (!doc) {
      return;
    }
    const version = params.textDocument.version;
    for (const change of params.contentChanges) {
      let edit: { offset: number; deleted: number; text: string };
      if ("range" in change) {
        const start = doc.lines.offsetAt(change.range.start);
        const end = doc.lines.offsetAt(change.range.end);
        if (start === null || end === null) {
          connection.console.error(
            `change outside ${filepath} (version ${version}); reopen the file`
          );
          return;
        }
        edit = { offset: start, deleted: end - start, text: change.text };
      } else {
        // The whole text: as an edit of what really changed, so positions
        // outside it still map.
        edit = smallestEdit(doc.text, change.text);
      }
      doc.text =
        doc.text.slice(0, edit.offset) +
        edit.text +
        doc.text.slice(edit.offset + edit.deleted);
      doc.lines = new LineTable(doc.text);
      doc.log.record({
        version: version,
        offset: edit.offset,
        deleted: edit.deleted,
        inserted: edit.text.length,
      });
    }
    doc.version = version;
    toWorker({
      type: "change",
      path: filepath,
      text: doc.text,
      version: version,
    });
  });

  connection.onDidCloseTextDocument((params) => {
    const filepath = uriToPath(params.textDocument.uri);
    documents.delete(filepath);
    toWorker({ type: "close", path: filepath });
  });

  connection.onDidChangeWatchedFiles((params) => {
    toWorker({
      type: "diskChanged",
      paths: params.changes.map((c) => uriToPath(c.uri)),
    });
  });

  connection.onShutdown(async () => {
    shuttingDown = true;
    toWorker({ type: "shutdown" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await worker.terminate();
  });

  connection.listen();
  return new Promise<never>(() => undefined);
}

/** `before` to `after` as one edit: the part between their common ends. */
export function smallestEdit(before: string, after: string) {
  let prefix = 0;
  const shorter = Math.min(before.length, after.length);
  while (prefix < shorter && before[prefix] === after[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < shorter - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    offset: prefix,
    deleted: before.length - prefix - suffix,
    text: after.slice(prefix, after.length - suffix),
  };
}

/** The entry whose identifier holds `offset` (or ends there). */
function findEntry(
  entries: IndexEntry[],
  offset: number,
  endInclusive: boolean
): IndexEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const e = entries[mid];
    if (offset < e.start) {
      hi = mid - 1;
    } else if (offset > e.end || (offset === e.end && !endInclusive)) {
      lo = mid + 1;
    } else {
      return e;
    }
  }
  return null;
}
