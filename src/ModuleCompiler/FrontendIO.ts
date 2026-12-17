// What a module's front end (collect, analyze, export) reads and writes
// outside the compiler itself.
//
// A build reads its sources and its dependencies' built interfaces from disk
// and writes what it generates into its workspace (DiskFrontendIO). The
// language server compiles the same modules the same way, but reads the
// editor's unsaved buffers, hands interfaces from module to module in memory
// and writes nothing (src/Lsp/). Every such access goes through this
// interface, so both run one and the same front end.

import fs, { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { CompilerError } from "../shared/Errors";
import { decodeTextFile } from "../shared/Text";
import path from "node:path";
import { reviveAST } from "../Parser/NativeParser";
import { Parser } from "../Parser/Parser";
import { getParserMode, parseTextNativeRawAsync } from "../Parser/ParserMode";
import type { ASTRoot } from "../shared/AST";
import {
  type ModuleConfig,
  type ModuleMetadata,
  parseModuleMetadata,
} from "../shared/Config";
import {
  MODULE_IMPORT_FILE,
  moduleInterfaceDir,
  moduleMetadataFile,
} from "../shared/Workspace";

/** What a dependent's front end needs to know of a dependency's identity. */
export type DependencyIdentity = Pick<
  ModuleMetadata,
  "name" | "version" | "id" | "fullModuleGraph"
>;

export type FrontendIO = {
  /** The text of one of the module's source files. */
  readSource(filepath: string): Promise<string>;

  /** A source text (already through the module's plugins) as an AST. */
  parseSource(
    config: ModuleConfig,
    text: string,
    filepath: string
  ): Promise<ASTRoot>;

  /**
   * A source the compile generates itself (build_settings.hz); the compile
   * then reads it back through readSource.
   */
  writeGeneratedSource(filepath: string, text: string): Promise<void>;

  /** A plugin's output, kept for inspection only and never read back. */
  writeTransformDump(filepath: string, text: string): void;

  /** The directory the module's generators wrote sources into, or null. */
  autogenDir(): string | null;

  /** A dependency's identity, or undefined when it is not available. */
  dependency(name: string): DependencyIdentity | undefined;

  /**
   * A dependency's interface (its import.hz), parsed, and the filename its
   * parts without a `#source` pin carry.
   */
  dependencyInterface(
    config: ModuleConfig,
    name: string
  ): Promise<{ ast: ASTRoot; filepath: string }>;
};

/** A dependency's built metadata in a workspace, or undefined if not built. */
export function readBuiltModuleMetadata(
  workspaceDir: string,
  moduleName: string,
  buildDirName: string
): ModuleMetadata | undefined {
  const file = moduleMetadataFile(workspaceDir, moduleName, buildDirName);
  if (!existsSync(file)) {
    return;
  }
  return parseModuleMetadata(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------
// Dependency interfaces (import.hz), parsed once per process.
//
// Every module imports the interfaces of all its transitive dependencies, so a
// haze-notes build parsed stdlib's 195 KB interface 26 times: 107 parses and
// 89 MB of AST JSON from the native parser per full build. The parser's JSON
// is now kept per file, and each importing module decodes its own copy:
// collection mutates the AST it is given (it folds `-literal` into the
// literal, for one), so an AST object must never be shared between modules.
// A file is parsed again when its mtime or size changes, i.e. when its module
// was rebuilt. Without the native parser (--parser antlr or assert) there is no
// JSON to keep, and every module parses for itself.
// ---------------------------------------------------------------------------

const parsedInterfaces = new Map<
  string,
  { stamp: string; json: Promise<string> }
>();

/** A source file's text. A file that is not UTF-8 does not compile. */
export async function readSourceFile(filepath: string): Promise<string> {
  const decoded = decodeTextFile(await readFile(filepath));
  if ("notTextAt" in decoded) {
    throw new CompilerError(
      "This file is not valid UTF-8 text",
      { filename: filepath, start: decoded.notTextAt },
      HazeErrorCode.FileNotValidText
    );
  }
  return decoded.text;
}

async function parseBuiltInterface(
  config: ModuleConfig,
  filepath: string
): Promise<ASTRoot> {
  if (getParserMode() !== "native") {
    const text = await readSourceFile(filepath);
    return await Parser.parseTextToASTAsync(config, text, filepath);
  }
  const stat = fs.statSync(filepath);
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  let entry = parsedInterfaces.get(filepath);
  if (!entry || entry.stamp !== stamp) {
    const fresh = {
      stamp: stamp,
      json: readSourceFile(filepath).then((text) =>
        parseTextNativeRawAsync(text, filepath)
      ),
    };
    parsedInterfaces.set(filepath, fresh);
    // A failed parse is reported by the module that asked and not kept.
    fresh.json.catch(() => {
      if (parsedInterfaces.get(filepath) === fresh) {
        parsedInterfaces.delete(filepath);
      }
    });
    entry = fresh;
  }
  return reviveAST(JSON.parse(await entry.json));
}

/** The build's front end: sources and interfaces on disk, outputs written. */
export class DiskFrontendIO implements FrontendIO {
  constructor(
    private readonly workspaceDir: string,
    private readonly moduleName: string,
    private readonly buildDirName: string
  ) {}

  readSource(filepath: string): Promise<string> {
    return readSourceFile(filepath);
  }

  parseSource(
    config: ModuleConfig,
    text: string,
    filepath: string
  ): Promise<ASTRoot> {
    return Parser.parseTextToASTAsync(config, text, filepath);
  }

  async writeGeneratedSource(filepath: string, text: string): Promise<void> {
    // Written only when missing or different, so its stamp stays put.
    if (existsSync(filepath) && readFileSync(filepath, "utf8") === text) {
      return;
    }
    await mkdir(path.dirname(filepath), { recursive: true });
    await writeFile(filepath, text);
  }

  writeTransformDump(filepath: string, text: string): void {
    try {
      fs.mkdirSync(path.dirname(filepath), { recursive: true });
      fs.writeFileSync(filepath, text, "utf8");
    } catch {
      // Inspection aid only -- never fail the build over it.
    }
  }

  autogenDir(): string {
    return path.join(this.workspaceDir, this.moduleName, "autogen");
  }

  dependency(name: string): DependencyIdentity | undefined {
    return readBuiltModuleMetadata(this.workspaceDir, name, this.buildDirName);
  }

  async dependencyInterface(
    config: ModuleConfig,
    name: string
  ): Promise<{ ast: ASTRoot; filepath: string }> {
    const filepath = path.join(
      moduleInterfaceDir(this.workspaceDir, name, this.buildDirName),
      MODULE_IMPORT_FILE
    );
    return {
      ast: await parseBuiltInterface(config, filepath),
      filepath: filepath,
    };
  }
}
