// The language server's analysis side: which module every open file belongs
// to, what each module's compile reads, and running the compiler's front end
// on exactly the modules whose inputs changed.
//
// Every file belongs to one module, the innermost haze.toml whose sources
// include it, and every module is analyzed with its own haze.toml, the same
// way whoever imports it (that is how Haze compiles). A module's
// dependencies are analyzed from their sources too, and each hands its
// dependents its interface in memory, so an unsaved edit in a library reaches
// everything that imports it without a build. Nothing is written to disk.
//
// A module is analyzed again only when something it reads changed: one of
// its sources (the editor's buffer for an open file, the disk otherwise), its
// haze.toml, or the interface of a module it imports. Edits are debounced; a
// pass goes through the modules dependencies first and stops early when new
// edits arrived, so the next pass starts from the newest text.

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type {
  DependencyIdentity,
  FrontendIO,
} from "../ModuleCompiler/FrontendIO";
import {
  Cache,
  getStdlibDirectory,
  ModuleCompiler,
  parseConfig,
} from "../ModuleCompiler/ModuleCompiler";
import { reviveAST } from "../Parser/NativeParser";
import { parseTextNativeRawAsync } from "../Parser/ParserMode";
import {
  loadModuleGraph,
  ProjectCompiler,
} from "../ProjectCompiler/ProjectCompiler";
import { Semantic } from "../Semantic/SemanticTypes";
import type { ASTRoot } from "../shared/AST";
import { DEFAULT_BUILD_SETTINGS } from "../shared/BuildSettings";
import { type ModuleConfig, ModuleType } from "../shared/Config";
import { HazeErrorCode } from "../shared/ErrorCodes";
import {
  type CompilerDiagnostic,
  CompilerError,
  ErrorType,
  type SourceLoc,
  setDiagnosticSink,
  withoutColors,
} from "../shared/Errors";
import { TempIdCounter, withTempIdCounter } from "../shared/store";
import {
  decodeTextFile,
  type NotTextAt,
  normalizeLineEndings,
} from "../shared/Text";
import { ExportCollectedSymbols } from "../SymbolCollection/Export";
import {
  CompletionProbe,
  CompletionResult,
} from "../Semantic/Completion";
import { COMPLETION_LIMIT, placeholderEdit } from "./Completion";
import { LineTable } from "./EditLog";
import { IndexBuilder, offsetOfLoc, type SourceText, spanOf } from "./Index";
import {
  type CompletionList,
  type FileDiagnostic,
  type FileDiagnostics,
  type FileIndex,
  type FromWorker,
  hashText,
  Severity,
  type ToWorker,
} from "./Protocol";

const HAZE_CONFIG_FILE = "haze.toml";
const DEBOUNCE_MS = 120;

// ---------------------------------------------------------------------------
// Source texts: the editor's buffer for an open file, the disk otherwise.
// ---------------------------------------------------------------------------

function makeSourceText(
  filepath: string,
  text: string,
  version: number | null,
  notTextAt: NotTextAt | null
): SourceText {
  return {
    path: filepath,
    text: text,
    version: version,
    hash: hashText(text),
    lines: new LineTable(text),
    notTextAt: notTextAt,
  };
}

/** Where a module's front end reads each file's text. */
type TextSource = { get(filepath: string): SourceText | undefined };

class SourceTexts implements TextSource {
  private readonly open = new Map<string, SourceText>();
  private readonly disk = new Map<
    string,
    { mtimeMs: number; size: number; source: SourceText }
  >();

  setOpen(filepath: string, text: string, version: number) {
    this.open.set(filepath, makeSourceText(filepath, text, version, null));
  }

  close(filepath: string) {
    this.open.delete(filepath);
  }

  isOpen(filepath: string) {
    return this.open.has(filepath);
  }

  openPaths() {
    return [...this.open.keys()];
  }

  /** The current text of a file, or undefined if there is none. */
  get(filepath: string): SourceText | undefined {
    const open = this.open.get(filepath);
    if (open) {
      return open;
    }
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(filepath);
    } catch {
      this.disk.delete(filepath);
      return;
    }
    if (!stat.isFile()) {
      return;
    }
    const cached = this.disk.get(filepath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.source;
    }
    const decoded = decodeTextFile(readFileSync(filepath));
    const source =
      "notTextAt" in decoded
        ? makeSourceText(filepath, decoded.lossyText, null, decoded.notTextAt)
        : makeSourceText(filepath, decoded.text, null, null);
    this.disk.set(filepath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      source: source,
    });
    return source;
  }
}

// ---------------------------------------------------------------------------
// Parsing: the native parser's JSON, kept for the latest text of each file,
// revived for every use (collection mutates the AST it is given).
// ---------------------------------------------------------------------------

class ParseCache {
  private readonly entries = new Map<
    string,
    { hash: string; json: Promise<string> }
  >();

  async parse(text: string, filepath: string): Promise<ASTRoot> {
    const normalized = normalizeLineEndings(text);
    const hash = hashText(normalized);
    let entry = this.entries.get(filepath);
    if (!entry || entry.hash !== hash) {
      const fresh = {
        hash: hash,
        json: parseTextNativeRawAsync(normalized, filepath),
      };
      this.entries.set(filepath, fresh);
      fresh.json.catch(() => {
        if (this.entries.get(filepath) === fresh) {
          this.entries.delete(filepath);
        }
      });
      entry = fresh;
    }
    return reviveAST(JSON.parse(await entry.json));
  }
}

// ---------------------------------------------------------------------------
// One module's front end, in memory.
// ---------------------------------------------------------------------------

type ModuleInterface = {
  identity: DependencyIdentity;
  text: string;
  hash: string;
  /** The filename the interface's unpinned parts carry; no such file exists. */
  virtualPath: string;
};

class MemoryFrontendIO implements FrontendIO {
  private readonly generated = new Map<string, string>();

  constructor(
    private readonly texts: TextSource,
    private readonly parser: ParseCache,
    private readonly autogen: string | null,
    /** Every module this one imports, directly or not, by name. */
    private readonly dependencies: Map<string, ModuleInterface>
  ) {}

  async readSource(filepath: string): Promise<string> {
    const generated = this.generated.get(filepath);
    if (generated !== undefined) {
      return generated;
    }
    const source = this.texts.get(filepath);
    if (!source) {
      throw new Error(`cannot read ${filepath}`);
    }
    if (source.notTextAt) {
      // As the build reports it (FrontendIO.ts, readSourceFile).
      throw new CompilerError(
        "This file is not valid UTF-8 text",
        { filename: filepath, start: source.notTextAt },
        HazeErrorCode.FileNotValidText
      );
    }
    return source.text;
  }

  parseSource(
    _config: ModuleConfig,
    text: string,
    filepath: string
  ): Promise<ASTRoot> {
    return this.parser.parse(text, filepath);
  }

  async writeGeneratedSource(filepath: string, text: string): Promise<void> {
    this.generated.set(filepath, text);
  }

  writeTransformDump(): void {
    // The editor never looks at it.
  }

  autogenDir(): string | null {
    return this.autogen;
  }

  dependency(name: string): DependencyIdentity | undefined {
    return this.dependencies.get(name)?.identity;
  }

  async dependencyInterface(
    _config: ModuleConfig,
    name: string
  ): Promise<{ ast: ASTRoot; filepath: string }> {
    const dependency = this.dependencies.get(name);
    if (!dependency) {
      throw new Error(`module '${name}' has no interface`);
    }
    return {
      ast: await this.parser.parse(dependency.text, dependency.virtualPath),
      filepath: dependency.virtualPath,
    };
  }
}

// ---------------------------------------------------------------------------
// The engine.
// ---------------------------------------------------------------------------

/** A module of this pass: its config and what it imports. */
type PassModule = {
  key: string;
  config: ModuleConfig;
  /** The file a single-file module is; null for a haze.toml module. */
  singleFile: string | null;
  /** Keys of the modules it imports directly. */
  deps: string[];
};

type ModuleState = {
  /** Inputs of the last analysis. */
  inputHash: string | null;
  /** Inputs the published index was built from; null: none built. */
  indexedHash: string | null;
  /** The interface of the last analysis that succeeded (libraries). */
  iface: ModuleInterface | null;
  /** Files this module last published diagnostics for. */
  published: Set<string>;
};

export type EngineOptions = {
  /** Called with everything the engine reports. */
  send: (message: FromWorker) => void;
  debounceMs?: number;
};

export class Engine {
  private readonly texts = new SourceTexts();
  private readonly parser = new ParseCache();
  private readonly modules = new Map<string, ModuleState>();
  private readonly send: (message: FromWorker) => void;
  private readonly debounceMs: number;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** Analyses run so far (tests read it). */
  analyses = 0;
  /** The newest completion request; an older one still waiting is dropped. */
  private latestCompletion = -1;
  private readonly cancelledCompletions = new Set<number>();
  /**
   * One front end at a time: a pass takes it per module and a completion
   * request between two of them, so a request waits for at most the module
   * running when it came in.
   */
  private frontEnd: Promise<void> = Promise.resolve();

  constructor(options: EngineOptions) {
    this.send = options.send;
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  }

  handle(message: ToWorker) {
    switch (message.type) {
      case "complete":
        void this.complete(message);
        return;
      case "cancelCompletion":
        this.cancelledCompletions.add(message.id);
        return;
      case "open":
      case "change":
        this.texts.setOpen(message.path, message.text, message.version);
        break;
      case "close":
        this.texts.close(message.path);
        break;
      case "diskChanged":
        // Nothing to keep: every pass reads the disk again.
        break;
      default:
        throw new Error(`unknown message ${JSON.stringify(message)}`);
    }
    this.generation++;
    this.schedule();
  }

  private schedule() {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pass();
    }, this.debounceMs);
  }

  private log(message: string) {
    this.send({ type: "log", message: message });
  }

  private state(key: string): ModuleState {
    let state = this.modules.get(key);
    if (!state) {
      state = {
        inputHash: null,
        indexedHash: null,
        iface: null,
        published: new Set(),
      };
      this.modules.set(key, state);
    }
    return state;
  }

  /** One pass over everything the open files need. */
  private async pass() {
    if (this.running) {
      // The running pass sees the new generation and schedules again.
      return;
    }
    this.running = true;
    const generation = this.generation;
    let progressStarted = false;
    try {
      const plan = await this.plan();
      const order = plan.order;
      for (let i = 0; i < order.length; i++) {
        if (this.generation !== generation) {
          break;
        }
        const module = plan.modules.get(order[i])!;
        const work = await this.needsAnalysis(module, plan);
        if (!work) {
          continue;
        }
        if (!progressStarted) {
          this.send({ type: "progress", state: "begin", message: "Analyzing" });
          progressStarted = true;
        }
        this.send({
          type: "progress",
          state: "report",
          message: `${module.config.name} (${i + 1}/${order.length})`,
        });
        await this.exclusive(() => this.analyze(module, plan, work));
        // Let new edits in before the next module.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } catch (error) {
      this.log(
        `analysis pass failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      );
    } finally {
      if (progressStarted) {
        this.send({ type: "progress", state: "end", message: "" });
      }
      this.running = false;
      if (this.generation !== generation) {
        this.schedule();
      } else if (!this.timer) {
        this.send({ type: "idle" });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Which modules, in which order.
  // -------------------------------------------------------------------------

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.frontEnd.then(run);
    this.frontEnd = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async plan(options: { reportConfigErrors: boolean } = { reportConfigErrors: true }) {
    const modules = new Map<string, PassModule>();
    /** Modules owning an open file, with the open files they own. */
    const openOwners = new Map<string, string[]>();
    const configErrors: FileDiagnostics[] = [];
    const stdlibDir = await getStdlibDirectory();

    for (const file of this.texts.openPaths()) {
      let root: PassModule;
      try {
        root = await this.ownerOf(file);
      } catch (error) {
        configErrors.push(...this.configError(file, error));
        continue;
      }
      openOwners.set(root.key, [...(openOwners.get(root.key) ?? []), file]);
      if (modules.has(root.key)) {
        continue;
      }
      let graph: Awaited<ReturnType<typeof loadModuleGraph>>;
      try {
        graph = await loadModuleGraph(root.config, stdlibDir, {
          followDependencies: root.singleFile === null,
          sourceloc: true,
          readOnly: true,
        });
      } catch (error) {
        configErrors.push(...this.configError(file, error));
        continue;
      }
      const keyOf = (config: ModuleConfig) =>
        config === root.config ? root.key : moduleKey(config, null);
      for (const [, entry] of graph) {
        const key = keyOf(entry.config);
        if (modules.has(key)) {
          continue;
        }
        modules.set(key, {
          key: key,
          config: entry.config,
          singleFile: entry.config === root.config ? root.singleFile : null,
          deps: entry.effectiveDeps.map((name) => {
            const dep = graph.get(name);
            if (!dep) {
              throw new Error(`module '${name}' missing from its graph`);
            }
            return keyOf(dep.config);
          }),
        });
      }
    }
    if (configErrors.length > 0 && options.reportConfigErrors) {
      this.send({ type: "results", indexes: [], diagnostics: configErrors });
    }

    // Dependencies before their dependents.
    const order: string[] = [];
    const seen = new Set<string>();
    const visit = (key: string) => {
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      for (const dep of modules.get(key)!.deps) {
        visit(dep);
      }
      order.push(key);
    };
    for (const key of modules.keys()) {
      visit(key);
    }
    return { modules: modules, openOwners: openOwners, order: order };
  }

  /** The module a file belongs to: the innermost haze.toml that has it. */
  private async ownerOf(file: string): Promise<PassModule> {
    let dir = path.dirname(file);
    for (;;) {
      if (existsSync(path.join(dir, HAZE_CONFIG_FILE))) {
        const config = await parseConfig(undefined, dir, true, true);
        if (
          path.basename(file) === HAZE_CONFIG_FILE &&
          path.dirname(file) === dir
        ) {
          return {
            key: moduleKey(config, null),
            config: config,
            singleFile: null,
            deps: [],
          };
        }
        const sources = await this.compilerFor(
          config,
          null
        ).listProjectSourceFiles();
        if (sources.includes(file)) {
          return {
            key: moduleKey(config, null),
            config: config,
            singleFile: null,
            deps: [],
          };
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    // In no module's sources: compiled on its own, as `haze build <file>`.
    const config = await new ProjectCompiler().getConfig(file, undefined, true);
    return {
      key: moduleKey(config, file),
      config: config,
      singleFile: file,
      deps: [],
    };
  }

  /** Where a module's generators left their sources, or null. */
  private autogenDirOf(config: ModuleConfig): string | null {
    if (!config.generators.some((g) => g.type === "exec")) {
      return null;
    }
    let dir = path.dirname(config.configFilePath ?? "");
    for (;;) {
      const candidate = path.join(dir, "__haze__", config.name, "autogen");
      if (existsSync(candidate)) {
        return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        return null;
      }
      dir = parent;
    }
  }

  private compilerFor(
    config: ModuleConfig,
    dependencies: Map<string, ModuleInterface> | null,
    texts: TextSource = this.texts
  ) {
    const autogen = this.autogenDirOf(config);
    const root = config.configFilePath
      ? path.dirname(config.configFilePath)
      : path.dirname(
          config.source.type === "single-file" ? config.source.filepath : "."
        );
    const workspace = autogen
      ? path.dirname(path.dirname(autogen))
      : path.join(root, "__haze__");
    const compiler = new ModuleCompiler(
      config,
      new Cache(),
      workspace,
      path.join(workspace, config.name),
      false,
      false,
      DEFAULT_BUILD_SETTINGS,
      new MemoryFrontendIO(
        texts,
        this.parser,
        autogen,
        dependencies ?? new Map()
      )
    );
    compiler.currentModuleRootDir = root;
    return compiler;
  }

  /** Every module a module imports, directly or not, by name. */
  private dependencyClosure(
    module: PassModule,
    modules: Map<string, PassModule>
  ): Map<string, PassModule> {
    const closure = new Map<string, PassModule>();
    const visit = (key: string) => {
      const dep = modules.get(key)!;
      if (closure.has(dep.config.name)) {
        return;
      }
      closure.set(dep.config.name, dep);
      for (const next of dep.deps) {
        visit(next);
      }
    };
    for (const dep of module.deps) {
      visit(dep);
    }
    return closure;
  }

  // -------------------------------------------------------------------------
  // Whether a module must run, and running it.
  // -------------------------------------------------------------------------

  private async needsAnalysis(
    module: PassModule,
    plan: Awaited<ReturnType<Engine["plan"]>>
  ): Promise<{ inputHash: string; sources: string[] } | null> {
    const state = this.state(module.key);
    const inputs: string[] = [
      module.key,
      module.config.configFilePath
        ? (this.texts.get(module.config.configFilePath)?.hash ?? "-")
        : "-",
    ];
    const sources = await this.compilerFor(
      module.config,
      null
    ).listProjectSourceFiles();
    for (const file of sources) {
      inputs.push(file, this.texts.get(file)?.hash ?? "missing");
    }
    for (const [name, dep] of [
      ...this.dependencyClosure(module, plan.modules),
    ].sort(([a], [b]) => (a < b ? -1 : 1))) {
      inputs.push(name, this.state(dep.key).iface?.hash ?? "none");
    }
    const inputHash = hashText(inputs.join("\n"));
    const wantsIndex = plan.openOwners.has(module.key);
    if (
      state.inputHash === inputHash &&
      (!wantsIndex || state.indexedHash === inputHash)
    ) {
      return null;
    }
    return { inputHash: inputHash, sources: sources };
  }

  private async analyze(
    module: PassModule,
    plan: Awaited<ReturnType<Engine["plan"]>>,
    work: { inputHash: string; sources: string[] }
  ) {
    const state = this.state(module.key);
    const closure = this.dependencyClosure(module, plan.modules);
    const interfaces = new Map<string, ModuleInterface>();
    const missing: string[] = [];
    for (const [name, dep] of closure) {
      const iface = this.state(dep.key).iface;
      if (iface) {
        interfaces.set(name, iface);
      } else {
        missing.push(name);
      }
    }

    const compiler = this.compilerFor(module.config, interfaces);
    const isLibrary = module.config.moduleType === ModuleType.Library;
    const diagnostics: CompilerDiagnostic[] = [];
    // What the analysis got to; the context also when it threw part way.
    const result = {
      sr: null as Semantic.Context | null,
      interfaceText: null as string | null,
      thrown: null as unknown,
    };
    const started = performance.now();
    this.analyses++;
    setDiagnosticSink((d) => diagnostics.push(d));
    try {
      await withTempIdCounter(new TempIdCounter(), async () => {
        await compiler.addInternalBuiltinSources();
        await compiler.collectImports();
        await compiler.addProjectSourceFiles();
        const context = Semantic.makeContext(compiler, compiler.cc);
        result.sr = context;
        Semantic.analyzeInto(context, isLibrary, module.config.name);
        if (isLibrary) {
          result.interfaceText = ExportCollectedSymbols(context);
        }
      });
    } catch (error) {
      result.thrown = error;
    } finally {
      setDiagnosticSink(null);
    }
    const analyzed = performance.now();
    const { sr, interfaceText, thrown } = result;

    state.inputHash = work.inputHash;
    if (interfaceText !== null) {
      const text = interfaceText;
      const hash = hashText(text);
      if (state.iface?.hash !== hash) {
        state.iface = {
          identity: {
            name: module.config.name,
            version: module.config.version,
            id: module.config.id,
            fullModuleGraph: [
              [module.config.name, module.config.version, module.config.id],
              ...[...closure.values()].map(
                (d) =>
                  [d.config.name, d.config.version, d.config.id] as [
                    string,
                    string,
                    string,
                  ]
              ),
            ],
          },
          text: text,
          hash: hash,
          virtualPath: path.join(
            path.dirname(
              module.config.configFilePath ?? module.singleFile ?? "."
            ),
            "__haze__",
            module.config.name,
            "lsp",
            "import.hz"
          ),
        };
      }
    }

    // Own files: everything it collected from its sources.
    const own = new Map<string, SourceText>();
    for (const file of work.sources) {
      const source = this.texts.get(file);
      if (source) {
        own.set(file, source);
      }
    }
    const wantsIndex = plan.openOwners.has(module.key);
    let indexes: FileIndex[] = [];
    if (wantsIndex && sr !== null) {
      const builder = new IndexBuilder(sr, module.config.name, own, (p) =>
        this.texts.get(p)
      );
      indexes = builder.build(thrown === null);
    }
    if (wantsIndex) {
      // The best index these inputs give, also when it is partial.
      state.indexedHash = work.inputHash;
    }
    const indexed = performance.now();

    const published = this.diagnosticsOf(
      module,
      own,
      diagnostics,
      thrown,
      missing,
      wantsIndex
    );
    for (const file of state.published) {
      if (!published.some((d) => d.path === file)) {
        const source = this.texts.get(file);
        published.push({
          path: file,
          owner: module.key,
          version: source?.version ?? null,
          textHash: source?.hash ?? "",
          diagnostics: [],
        });
      }
    }
    state.published = new Set(
      published.filter((d) => d.diagnostics.length > 0).map((d) => d.path)
    );
    this.send({ type: "results", indexes: indexes, diagnostics: published });
    this.log(
      `${module.config.name}: ${thrown === null ? "ok" : "failed"} in ${Math.round(
        analyzed - started
      )} ms${wantsIndex ? `, index ${Math.round(indexed - analyzed)} ms` : ""}`
    );
    if (thrown !== null && !(thrown instanceof CompilerError)) {
      this.log(
        `${module.config.name}: ${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}`
      );
    }
  }

  // -------------------------------------------------------------------------
  // Completion.
  // -------------------------------------------------------------------------

  private async complete(request: Extract<ToWorker, { type: "complete" }>) {
    this.latestCompletion = request.id;
    let list: CompletionList | null = null;
    try {
      list = await this.exclusive(async () =>
        request.id === this.latestCompletion &&
        !this.cancelledCompletions.has(request.id)
          ? this.completeAt(request)
          : null
      );
    } catch (error) {
      this.log(
        `completion failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      );
    }
    this.cancelledCompletions.delete(request.id);
    this.send({ type: "completion", id: request.id, list: list });
  }

  /**
   * Runs the front end of the file's module on its text with the completion
   * placeholder at the cursor, until the elaborator meets the placeholder and
   * lists what fits there (src/Semantic/Completion.ts).
   */
  private async completeAt(
    request: Extract<ToWorker, { type: "complete" }>
  ): Promise<CompletionList | null> {
    const source = this.texts.get(request.path);
    if (!source || source.version !== request.version) {
      return null;
    }
    const edit = placeholderEdit(request.path, source.text, request.offset);
    if (edit === null) {
      return null;
    }
    const plan = await this.plan({ reportConfigErrors: false });
    let module: PassModule | undefined;
    for (const [key, files] of plan.openOwners) {
      if (files.includes(request.path)) {
        module = plan.modules.get(key);
      }
    }
    if (!module) {
      return null;
    }
    // Its dependencies as a pass would bring them up to date, first: a
    // request can come before the pass that gives them their interfaces.
    const closure = this.dependencyClosure(module, plan.modules);
    const closureKeys = new Set([...closure.values()].map((d) => d.key));
    for (const key of plan.order) {
      if (!closureKeys.has(key)) {
        continue;
      }
      const dep = plan.modules.get(key)!;
      const work = await this.needsAnalysis(dep, plan);
      if (work) {
        await this.analyze(dep, plan, work);
      }
    }
    const interfaces = new Map<string, ModuleInterface>();
    for (const [name, dep] of closure) {
      const iface = this.state(dep.key).iface;
      if (iface) {
        interfaces.set(name, iface);
      }
    }
    const edited = makeSourceText(request.path, edit.text, source.version, null);
    const compiler = this.compilerFor(module.config, interfaces, {
      get: (filepath) =>
        filepath === request.path ? edited : this.texts.get(filepath),
    });
    const isLibrary = module.config.moduleType === ModuleType.Library;
    const probe = new CompletionProbe(edit.prefix, COMPLETION_LIMIT, edit.at);
    const started = performance.now();
    let found: CompletionResult | null = null;
    /** Why the placeholder was not reached, for the log. */
    let stoppedAt: string | null = null;
    setDiagnosticSink(() => {});
    try {
      await withTempIdCounter(new TempIdCounter(), async () => {
        await compiler.addInternalBuiltinSources();
        await compiler.collectImports();
        await compiler.addProjectSourceFiles();
        const context = Semantic.makeContext(compiler, compiler.cc);
        context.e.completionProbe = probe;
        context.e.elaborateDeclarationAt(edit.at);
        Semantic.analyzeInto(context, isLibrary, module.config.name);
        // The placeholder can sit in a method no code calls, which a build
        // never elaborates.
        context.e.finalizeAllStructMethods(true);
      });
    } catch (error) {
      if (error instanceof CompletionResult) {
        found = error;
      } else if (error instanceof CompilerError) {
        stoppedAt = withoutColors(error.message);
      } else {
        throw error;
      }
    } finally {
      setDiagnosticSink(null);
    }
    this.log(
      `completion in ${path.basename(request.path)}: ${found === null ? `not reached${stoppedAt === null ? "" : ` (stopped at: ${stoppedAt})`}` : `${found.items.length} items${found.incomplete ? "+" : ""}`} in ${Math.round(performance.now() - started)} ms`
    );
    return found === null
      ? null
      : { items: found.items, incomplete: found.incomplete };
  }

  // -------------------------------------------------------------------------
  // Diagnostics.
  // -------------------------------------------------------------------------

  private spanOfLoc(source: SourceText, loc: NonNullable<SourceLoc>) {
    const start = offsetOfLoc(source, loc.start.line, loc.start.column) ?? 0;
    let end = loc.end
      ? (offsetOfLoc(source, loc.end.line, loc.end.column) ?? start)
      : start;
    // The span's end is the start of its last token: take in that token.
    while (end < source.text.length && /[A-Za-z0-9_]/.test(source.text[end])) {
      end++;
    }
    if (end <= start) {
      end = Math.min(source.text.length, start + 1);
    }
    return spanOf(source, start, end);
  }

  private diagnosticsOf(
    module: PassModule,
    own: Map<string, SourceText>,
    reported: CompilerDiagnostic[],
    thrown: unknown,
    missing: string[],
    wantsWarnings: boolean
  ): FileDiagnostics[] {
    type Frame = { signature: string; loc: NonNullable<SourceLoc> };
    const all: { diag: CompilerDiagnostic; frames: Frame[] }[] = reported.map(
      (d) => ({ diag: d, frames: [] })
    );
    if (thrown instanceof CompilerError) {
      all.push({
        diag: {
          type: ErrorType.Error,
          message: thrown.rawMessage,
          loc: thrown.loc,
          code: thrown.code,
        },
        frames: thrown.elaborationPath.flatMap((f) =>
          f.loc ? [{ signature: f.signature, loc: f.loc }] : []
        ),
      });
    } else if (thrown !== null) {
      all.push({
        diag: {
          type: ErrorType.Error,
          message: `internal compiler error: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        },
        frames: [],
      });
    }
    for (const name of missing) {
      all.push({
        diag: {
          type: ErrorType.Error,
          message: `module '${name}' has errors and no earlier analysis without errors: its declarations are missing here`,
        },
        frames: [],
      });
    }

    const configFile =
      module.config.configFilePath ?? module.singleFile ?? undefined;
    const byFile = new Map<string, FileDiagnostic[]>();
    const push = (file: string, diagnostic: FileDiagnostic) => {
      byFile.set(file, [...(byFile.get(file) ?? []), diagnostic]);
    };

    for (const { diag, frames } of all) {
      if (diag.type === ErrorType.Warning && !wantsWarnings) {
        continue;
      }
      const severity =
        diag.type === ErrorType.Warning ? Severity.Warning : Severity.Error;
      const code = diag.code !== undefined ? `H${diag.code}` : undefined;
      const related: FileDiagnostic["related"] = [];
      for (const frame of frames) {
        const source = this.texts.get(frame.loc.filename);
        if (source) {
          related.push({
            location: {
              path: source.path,
              version: source.version,
              textHash: source.hash,
              span: this.spanOfLoc(source, frame.loc),
            },
            message: `in ${frame.signature}`,
          });
        }
      }
      const loc = diag.loc;
      // Where it is shown: its own place if that is one of this module's
      // files, else the nearest frame of the elaboration that is (an error
      // inside a library's generic code, instantiated from here).
      const target =
        (loc && own.has(loc.filename) ? loc : null) ??
        frames.find((f) => own.has(f.loc.filename))?.loc ??
        null;
      if (target) {
        const source = own.get(target.filename)!;
        if (target !== loc && loc) {
          const real = this.texts.get(loc.filename);
          if (real) {
            related.unshift({
              location: {
                path: real.path,
                version: real.version,
                textHash: real.hash,
                span: this.spanOfLoc(real, loc),
              },
              message: "the error",
            });
          }
        }
        push(target.filename, {
          span: this.spanOfLoc(source, target),
          severity: severity,
          message: diag.message,
          code: code,
          related: related,
        });
      } else if (loc && this.texts.get(loc.filename)) {
        // In another module's file, with no frame of this module's to show
        // it at: there, saying whose compile met it.
        const source = this.texts.get(loc.filename)!;
        push(loc.filename, {
          span: this.spanOfLoc(source, loc),
          severity: severity,
          message: `${diag.message} (compiling ${module.config.name})`,
          code: code,
          related: related,
        });
      } else if (configFile) {
        const source = this.texts.get(configFile);
        if (source) {
          push(configFile, {
            span: spanOf(source, 0, Math.min(1, source.text.length)),
            severity: severity,
            message: diag.message,
            code: code,
            related: related,
          });
        }
      }
    }

    const result: FileDiagnostics[] = [];
    for (const [file, diagnostics] of byFile) {
      const source = this.texts.get(file)!;
      result.push({
        path: file,
        owner: module.key,
        version: source.version,
        textHash: source.hash,
        diagnostics: diagnostics,
      });
    }
    return result;
  }

  private configError(file: string, error: unknown): FileDiagnostics[] {
    const message = error instanceof Error ? error.message : String(error);
    this.log(`cannot place ${file} in a module: ${message}`);
    const source = this.texts.get(file);
    if (!source) {
      return [];
    }
    return [
      {
        path: file,
        owner: `config:${file}`,
        version: source.version,
        textHash: source.hash,
        diagnostics: [
          {
            span: spanOf(source, 0, Math.min(1, source.text.length)),
            severity: Severity.Error,
            message: withoutColors(message),
            related: [],
          },
        ],
      },
    ];
  }
}

function moduleKey(config: ModuleConfig, singleFile: string | null) {
  return singleFile !== null
    ? `single:${singleFile}`
    : (config.configFilePath ?? `single:${config.name}`);
}
