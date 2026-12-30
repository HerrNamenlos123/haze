import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Lowered, lowerExpr, lowerTypeDef } from "../Lower/Lower";
import {
  HAZE_GLOBAL_DIR,
  HAZE_STDLIB_NAME,
} from "../ModuleCompiler/ModuleCompiler";
import { Conversion } from "../Semantic/Conversion";
import type { Semantic } from "../Semantic/SemanticTypes";
import {
  BinaryOperationToString,
  EBinaryOperation,
  EUnaryOperation,
  UnaryOperationToString,
} from "../shared/AST";
import {
  getModuleGlobalNamespaceName,
  getModuleNamespaceMangledSegment,
  type ModuleConfig,
  ModuleType,
} from "../shared/Config";
import { EPrimitive, type NameSet, primitiveToString } from "../shared/common";
import { HazeErrorCode } from "../shared/ErrorCodes";
import {
  assert,
  CompilerError,
  GeneralError,
  InternalError,
  type SourceLocNotNull,
} from "../shared/Errors";
import { decodeTextFile, normalizeLineEndings } from "../shared/Text";
import { requestSync } from "../Parser/SyncBridge";
import { OutputWriter } from "./OutputWriter";

/** Bridge key for the long-lived haze-regex-compile process. */
const REGEX_BRIDGE = "regex";

// The hidden context (Axiom C209): every Haze function's first C parameter.
const CONTEXT_POINTER_TYPE = "hzstd_context_t*";
const CONTEXT_PARAMETER = "__hz_ctx";

// The C names of a block (emitStorageBlock): `__hz_tl_*` and HZSTD_TL_FIELD
// for the task-local one, `__hz_tg_*` and HZSTD_TG_FIELD for the per-thread
// one.
function blockStoragePrefix(storage: Lowered.BlockStorage): "tl" | "tg" {
  return storage === "task" ? "tl" : "tg";
}

function makeUnionMappingName(from: Lowered.TypeUseId, to: Lowered.TypeUseId) {
  return `_H_Union_Mapping_${from}_to_${to}_`;
}

/**
 * Which member of a bare-pointer union (`ref Struct | none`) is the pointer:
 * the one that is not nullish. The other is represented by NULL.
 */
function rawPointerMemberIndex(
  union: Lowered.UntaggedUnionDatatypeDef | Lowered.TaggedUnionDatatypeDef
): number {
  assert(
    union.variant === Lowered.ENode.UntaggedUnionDatatype &&
      union.optimizeAsRawPointer !== null
  );
  const index = union.members.findIndex(
    (m) => m === union.optimizeAsRawPointer
  );
  assert(index !== -1);
  return index;
}

/**
 * How each byte is spelled inside a C string literal. Printable ASCII stands
 * for itself except `"`, `\` and `?` (`??=` and friends are trigraphs under
 * -std=c11); \n \t \r are spelled by name; every other byte is a 3-digit
 * octal escape. Never \x: it is greedy and would swallow a following hex
 * digit. Never \u: C forbids it below U+00A0 and maps it through the
 * execution character set, where a Haze string is its UTF-8 bytes.
 */
const C_BYTE_SPELLING: readonly string[] = (() => {
  const named = new Map([
    ['"', '\\"'],
    ["\\", "\\\\"],
    ["?", "\\?"],
    ["\n", "\\n"],
    ["\t", "\\t"],
    ["\r", "\\r"],
  ]);
  const spelling: string[] = [];
  for (let b = 0; b < 256; b++) {
    const c = String.fromCharCode(b);
    spelling.push(
      named.get(c) ??
        (b >= 0x20 && b <= 0x7e ? c : `\\${b.toString(8).padStart(3, "0")}`)
    );
  }
  return spelling;
})();

/** A string as the inside of a C string literal, and its length in bytes. */
function escapeStringForC(str: string): [string, number] {
  assert(
    !/\p{Cs}/u.test(str),
    "a string for C holds a lone surrogate, which is no text"
  );
  const bytes = Buffer.from(str, "utf8");
  let escaped = "";
  for (const b of bytes) {
    escaped += C_BYTE_SPELLING[b];
  }
  return [escaped, bytes.length];
}

class CodeGenerator {
  private out = {
    includes: new OutputWriter(),
    cDecls: new OutputWriter(),
    // `typedef struct X X;` for every struct-backed type, ahead of every
    // other typedef. C needs no order among these, and everything after them
    // may name any struct through them: a pointer typedef only needs its
    // referee declared, not defined. Emitting each in the dependency order of
    // `type_declarations` instead put a pointer typedef first whenever the
    // pointer was reached while its own struct was still being sorted (a
    // struct holding an optional array of a union that contains the struct).
    type_forward_declarations: new OutputWriter(),
    type_declarations: new OutputWriter(),
    type_definitions: new OutputWriter(),
    // Closure env structs: after every type definition (their fields are
    // by-value copies of arbitrary types), before any function.
    closure_envs: new OutputWriter(),
    function_declarations: new OutputWriter(),
    refinement_helpers: new OutputWriter(),
    function_definitions: new OutputWriter(),
    // Only ever holds hzstd's own unity-build `#include` (see the cInjections
    // loop below) -- emitted last, after every other section, so windows.h
    // (pulled in transitively on win32) never poisons earlier declarations
    // in this same translation unit with its legacy macros (e.g. near/far).
    trailer: new OutputWriter(),
    global_variables: new OutputWriter(),
  };

  private embeddedFiles: Semantic.EmbeddedFileData[] = [];

  private get buildDir() {
    return path.join(this.moduleDir, this.buildDirName);
  }
  private inGlobalScope = false;
  private emittedTagNameFunctions = new Set<Lowered.TypeDefId>();

  /**
   * moduleDir is the module's workspace directory; buildDirName the build
   * directory in it of this build's settings ("build" for the defaults),
   * which holds the regex and embedded-file tables. Every module's lives in
   * the same-named directory of its own workspace directory.
   */
  constructor(
    public config: ModuleConfig,
    public moduleDir: string,
    public buildDirName: string,
    public allModules: [string, string, string][],
    public lr: Lowered.Module
  ) {
    if (this.config.hzstdLocation) {
      this.includeLocalHeader(
        this.config.hzstdLocation + "/hzstd/include/hzstd.h"
      );
    } else {
      this.includeLocalHeader("hzstd.h");
    }

    // Build embedded file function map
    this.buildEmbeddedFileFunctionMap();

    // const contextSymbol = this.module.globalScope.lookupSymbol(
    //   "Context",
    //   this.module.globalScope.location,
    // );
    // const context = generateUsageCode(contextSymbol.type, this.module);
    // this.out.type_declarations[mangleSymbol(contextSymbol)] = new OutputWriter()
    //   .writeLine(`struct ${context}_;`)
    //   .writeLine(`typedef struct ${context}_ ${context};`);
    if (this.config.moduleType === ModuleType.Executable) {
      // The [app] appId, for runtime code that has to name the application to
      // the desktop -- the sdl module registers it with the portals, which
      // otherwise credit whatever launched the process (a terminal) with its
      // requests. 0 without an [app] table. The appId is [A-Za-z0-9_.-] only,
      // so JSON quoting is a valid C string literal.
      const appId = this.config.app?.appId;
      this.out.function_definitions.writeLine(
        `const char *const hzstd_app_id = ${appId !== undefined ? JSON.stringify(appId) : "0"};\n`
      );
      const nsSeg = getModuleNamespaceMangledSegment(
        config.name,
        config.version,
        config.id
      );

      // `main` is a task like any other (Axiom C216, C237;
      // docs/async-runtime.md section 5.3): the C main sets up the runtime and
      // runs the main thread's scheduler, which runs the user's main as the
      // first task. The context every Haze call chain starts from (C209,
      // C390) is the task's, made by the scheduler with the defaults
      // `Context()` gives.
      //
      // Whole-program profiling (`haze run --profile`, or HAZE_PROFILE=1 on an
      // already-built binary): the main task starts with the stdlib's begin
      // hook, and the thread's last task, once no task keeps the thread alive
      // any more, runs the end hook, so the profiled region is
      // startup-through-exit without the program itself being modified. Both
      // hooks decide at runtime whether anything actually happens -- see
      // profiling.beginAutoProfiling for why this is a begin/end pair of
      // zero-argument functions, and why the enable check lives there rather
      // than being compiled in here.
      //
      // These are stdlib symbols, so a `std = "none"` build (which has no
      // `profiling` namespace to call into) has neither. Their mangled names
      // are hand-built the same way the user's own main is: `profiling` is a
      // plain top-level namespace, so it needs no module segment, and both
      // hooks are zero-argument (`Ev`) by design.
      const canAutoProfile = !config.nostdlib;
      if (canAutoProfile) {
        // Declared by hand for the same reason the names are built by hand:
        // these live in the stdlib's translation unit, not this module's, so
        // they never show up in this module's own lowered-function declarations.
        this.out.function_declarations
          .writeLine(
            `hzstd_void_t _HN9profiling18beginAutoProfilingEv(${CONTEXT_POINTER_TYPE});`
          )
          .writeLine(
            `hzstd_void_t _HN9profiling16endAutoProfilingEv(${CONTEXT_POINTER_TYPE});`
          );
      }
      this.out.function_definitions
        .writeLine("static int32_t __hz_main_task(hzstd_context_t *__hz_ctx) {")
        .pushIndent();
      if (canAutoProfile) {
        this.out.function_definitions.writeLine(
          "_HN9profiling18beginAutoProfilingEv(__hz_ctx);"
        );
      }
      this.out.function_definitions
        .writeLine(`return _HN${nsSeg}4mainEv(__hz_ctx);`)
        .popIndent()
        .writeLine("}\n");
      if (canAutoProfile) {
        this.out.function_definitions
          .writeLine(
            "static void __hz_main_thread_end(hzstd_context_t *__hz_ctx) {"
          )
          .pushIndent()
          .writeLine("_HN9profiling16endAutoProfilingEv(__hz_ctx);")
          .popIndent()
          .writeLine("}\n");
      }

      this.out.function_definitions
        .writeLine("int32_t main(int argc, const char* argv[]) {")
        .pushIndent();
      // Before anything else, so that every thread of the process inherits
      // the mask (docs/async-decisions.md S6-7).
      this.out.function_definitions.writeLine("hzstd_signals_block();");
      this.out.function_definitions.writeLine("hzstd_initialize();");

      const have = new Set<string>();
      for (const module of this.allModules) {
        const name = getModuleGlobalNamespaceName(
          module[0],
          module[1],
          module[2]
        );
        if (have.has(name)) {
          continue;
        }
        have.add(name);
        this.includeLocalHeader(
          `${this.moduleDir}/../${module[0]}/${this.buildDirName}/regex/__hz_${name}_regex_table.h`
        );
        this.out.function_definitions.writeLine(
          `hzstd_regex_init_table(__hz_${name}_regex_table, __hz_${name}_regex_table_count);`
        );
      }

      this.out.function_definitions.writeLine(
        `return hzstd_sched_run_main(__hz_main_task, ${canAutoProfile ? "__hz_main_thread_end" : "NULL"});`
      );
      this.out.function_definitions
        .popIndent()
        .writeLine("}\n");
    }
  }

  private normalizeCRLF(
    buffer: Buffer,
    isBinary: boolean,
    filename: string
  ): Buffer {
    if (isBinary) {
      // For binary files, don't modify anything
      return buffer;
    }

    // A text file is text: its line endings are normalized like source code.
    // Elaboration checked it is UTF-8; this read is a second one, and a file
    // changed in between is refused the same way, never decoded lossily.
    const decoded = decodeTextFile(buffer);
    if ("notTextAt" in decoded) {
      throw new CompilerError(
        "This file is not valid UTF-8 text",
        { filename: filename, start: decoded.notTextAt },
        HazeErrorCode.FileNotValidText
      );
    }
    return Buffer.from(normalizeLineEndings(decoded.text), "utf8");
  }

  private buildEmbeddedFileFunctionMap() {
    for (const [_id, file] of this.lr.sr.elaboratedEmbeddedFileTable) {
      this.embeddedFiles.push(file);
    }
  }

  includeSystemHeader(filename: string) {
    this.out.includes.writeLine(`#include <${filename}>`);
  }

  includeLocalHeader(filename: string) {
    this.out.includes.writeLine(`#include "${filename}"`);
  }

  undef(name: string) {
    this.out.includes.writeLine(`#undef ${name}`);
  }

  modulePrefix() {
    const modulePrefix = getModuleGlobalNamespaceName(
      this.config.name,
      this.config.version,
      this.config.id
    );
    return modulePrefix;
  }

  /**
   * Compile every regex in the module into a single .c file.
   *
   * Returns false if the helper bridge is unavailable, in which case the
   * caller falls back to one file (and one process) per regex.
   *
   * This is worth far more than avoiding the process spawn was. Compiling a
   * regex takes ~0.01ms; writing its .c file takes ~2.5ms, essentially all of
   * it filesystem and virus-scanner overhead that does not care how small the
   * file is. Collapsing a module's regexes into one file measured 62x faster
   * (3.43ms to 0.055ms per regex).
   */
  compileRegexBatch(
    regexes: Semantic.RegexData[],
    outPath: string
  ): boolean {
    const regexCompilerPath = `${HAZE_GLOBAL_DIR}/regex-compiler/haze-regex-compile`;
    mkdirSync(path.dirname(outPath), { recursive: true });

    const pathBytes = Buffer.from(outPath, "utf8");
    const chunks: Buffer[] = [
      Buffer.from(`REGEXB ${pathBytes.length} ${regexes.length}\n`, "utf8"),
      pathBytes,
    ];

    for (const regex of regexes) {
      // Every field is length-prefixed: a pattern may contain any byte,
      // newlines and spaces included, so none can be delimiter-scanned.
      const parts = [
        `__hz_${this.modulePrefix()}_regex_${regex.id}`,
        regex.pattern,
        [...regex.flags].join(""),
      ].map((f) => Buffer.from(f, "utf8"));
      chunks.push(
        Buffer.from(`${parts.map((part) => part.length).join(" ")}\n`, "utf8"),
        ...parts
      );
    }

    try {
      return (
        requestSync(
          REGEX_BRIDGE,
          regexCompilerPath,
          process.cwd(),
          Buffer.concat(chunks)
        ) !== null
      );
    } catch (e) {
      const message = (e as Error).message;
      // An installed helper predating the batch request answers this. Fall
      // back to one regex at a time rather than failing the build.
      if (message.includes("bad request header")) {
        return false;
      }
      // Otherwise the helper rejected a pattern; retrying one at a time would
      // only reproduce it.
      throw new GeneralError(`regex compilation failed:\n${message}`);
    }
  }

  compileRegex(regex: Semantic.RegexData) {
    const symbol = `__hz_${this.modulePrefix()}_regex_${regex.id}`;
    const outPath = path.join(this.buildDir, "regex", `${symbol}.c`);
    const regexCompilerPath = `${HAZE_GLOBAL_DIR}/regex-compiler/haze-regex-compile`;
    const flags = [...regex.flags].join("");
    mkdirSync(path.dirname(outPath), { recursive: true });

    // One long-lived helper for the whole build instead of one process per
    // regex literal. The spawn cost (~23ms on Windows) dwarfed the compile
    // itself (~2.5ms), and a full build here compiles several hundred
    // regexes. Batching them into one request was measured too: it would save
    // a further 4%, since the round trip is only 0.1ms of that 2.5ms.
    //
    // Every field is length-prefixed because a pattern may contain any byte,
    // newlines and spaces included, so none of them can be delimiter-scanned.
    const parts = [outPath, symbol, regex.pattern, flags].map((f) =>
      Buffer.from(f, "utf8")
    );
    const request = Buffer.concat([
      Buffer.from(
        `REGEX ${parts.map((part) => part.length).join(" ")}\n`,
        "utf8"
      ),
      ...parts,
    ]);

    try {
      const answered = requestSync(
        REGEX_BRIDGE,
        regexCompilerPath,
        process.cwd(),
        request
      );
      if (answered !== null) {
        return;
      }
    } catch (e) {
      // The helper rejected this pattern; a one-shot retry would only repeat it.
      throw new GeneralError(
        `regex compilation failed:\n${(e as Error).message}`
      );
    }

    // The bridge is unavailable (no worker threads, or the helper would not
    // start). Fall back to the original one-process-per-regex path.
    const proc = spawnSync(
      regexCompilerPath,
      [outPath, symbol, regex.pattern, flags],
      {
        encoding: "utf8", // stdout = string
        maxBuffer: 10 * 1024 * 1024,
      }
    );

    if (proc.error) {
      throw proc.error;
    }

    if (proc.status !== 0) {
      // IMPORTANT: helper prints errors to stdout
      throw new GeneralError(`regex compilation failed:\n${proc.stdout}`);
    }
  }

  regexTablePath() {
    const outDir = path.join(this.buildDir, "regex");
    const tablePath = path.join(
      outDir,
      `__hz_${this.modulePrefix()}_regex_table.c`
    );
    return tablePath;
  }

  embeddedFilePath() {
    const outDir = path.join(this.buildDir, "embedded");
    const tablePath = path.join(
      outDir,
      `__hz_${this.modulePrefix()}_embedded_table.c`
    );
    return tablePath;
  }

  /** Byte b's spelling inside a C string literal is at [b * 4]; see embeddedCSource. */
  private static embedEscapes:
    | { spelling: Uint8Array; length: Uint8Array }
    | undefined;

  /**
   * One embedded file's whole C source: `head`, then `content` as adjacent
   * string literals, then `tail`.
   *
   * A string literal, not a `{ 0x.., ... }` list: every list element is an
   * initializer expression clang has to parse, which was 11% of haze-notes'
   * clang time. Each byte is spelled as C_BYTE_SPELLING says. Literals are
   * split after each \n byte and before a line would pass 120 columns; adjacent
   * literals are joined after escapes are read, so a split is always safe.
   * The array gets one trailing NUL that nothing reads (the size is separate).
   *
   * Built in one Buffer rather than a string per byte: embedded fonts and
   * images are megabytes.
   */
  private static embeddedCSource(
    head: string,
    content: Buffer,
    tail: string
  ): Buffer {
    let escapes = CodeGenerator.embedEscapes;
    if (!escapes) {
      escapes = {
        spelling: new Uint8Array(256 * 4),
        length: new Uint8Array(256),
      };
      for (let b = 0; b < 256; b++) {
        const s = C_BYTE_SPELLING[b];
        for (let k = 0; k < s.length; k++) {
          escapes.spelling[b * 4 + k] = s.charCodeAt(k);
        }
        escapes.length[b] = s.length;
      }
      CodeGenerator.embedEscapes = escapes;
    }
    const { spelling, length } = escapes;

    const maxColumns = 120;
    const indent = 4;
    const tailBytes = Buffer.byteLength(tail);
    // Room that must be free before a line is opened: the newline, indent,
    // both quotes and up to maxColumns of text, and the tail after it.
    const lineRoom = maxColumns + 8 + tailBytes;

    // Mostly 4-byte escapes plus a few percent of line overhead; a file of
    // many short lines grows below.
    let out = Buffer.allocUnsafe(
      Buffer.byteLength(head) + Math.ceil(content.length * 4.3) + lineRoom + 8
    );
    let pos = out.write(head, 0, "utf8");

    if (content.length === 0) {
      pos += out.write(' ""', pos, "latin1");
    }

    // The current line's column, or 0 while no literal is open.
    let column = 0;
    for (let i = 0; i < content.length; i++) {
      const b = content[i];
      const n = length[b];
      if (column !== 0 && column + n + 1 > maxColumns) {
        out[pos++] = 0x22; // "
        column = 0;
      }
      if (column === 0) {
        if (out.length - pos < lineRoom) {
          const bigger = Buffer.allocUnsafe(
            Math.max(out.length * 2, pos + lineRoom)
          );
          out.copy(bigger, 0, 0, pos);
          out = bigger;
        }
        out[pos++] = 0x0a; // newline
        out.fill(0x20, pos, pos + indent);
        pos += indent;
        out[pos++] = 0x22; // "
        column = indent + 1;
      }
      const from = b * 4;
      for (let k = 0; k < n; k++) {
        out[pos++] = spelling[from + k];
      }
      column += n;
      if (b === 0x0a) {
        out[pos++] = 0x22; // "
        column = 0;
      }
    }
    if (column !== 0) {
      out[pos++] = 0x22; // "
    }

    pos += out.write(tail, pos, "utf8");
    return out.subarray(0, pos);
  }

  compileEmbeddedFile(embeddedFile: Semantic.EmbeddedFileData) {
    const typeName = embeddedFile.isBinary ? "binary" : "text";
    const symbol = `__hz_${this.modulePrefix()}_embedded_${typeName}_${embeddedFile.id}`;
    const outDir = path.join(this.buildDir, "embedded");
    mkdirSync(outDir, { recursive: true });
    const cFilePath = path.join(outDir, `${symbol}.c`);

    // Read the file content and normalize line endings for text files
    const rawContent = readFileSync(embeddedFile.absolutePath);
    const fileContent = this.normalizeCRLF(
      rawContent,
      embeddedFile.isBinary,
      embeddedFile.absolutePath
    );

    let head =
      "// ------------------------------------------------------------------\n";
    head += "// GENERATED FILE — DO NOT EDIT\n";
    head += `// Embedded file: ${embeddedFile.filePath} as ${embeddedFile.isBinary ? "binary" : "text"}\n`;
    head +=
      "// ------------------------------------------------------------------\n\n";

    head += "#include <stdint.h>\n";
    head += "#include <stddef.h>\n\n";

    head += `const uint8_t ${symbol}_data[] =`;

    const tail = `;\n\nconst size_t ${symbol}_size = ${fileContent.length};\n`;

    writeFileSync(
      cFilePath,
      CodeGenerator.embeddedCSource(head, fileContent, tail)
    );
  }

  compileEmbeddedFiles() {
    const outDir = path.join(this.buildDir, "embedded");
    mkdirSync(outDir, { recursive: true });

    const prefix = this.modulePrefix();
    const cPath = path.join(outDir, `__hz_${prefix}_embedded_table.c`);
    const hPath = path.join(outDir, `__hz_${prefix}_embedded_table.h`);

    // --- collect embedded files
    let maxId = 0n;
    const entries: { id: bigint; isBinary: boolean }[] = [];

    for (const [, embeddedFile] of this.lr.sr.elaboratedEmbeddedFileTable) {
      this.compileEmbeddedFile(embeddedFile);
      entries.push({ id: embeddedFile.id, isBinary: embeddedFile.isBinary });
      if (embeddedFile.id > maxId) {
        maxId = embeddedFile.id;
      }
    }

    // If no embedded files, don't generate anything
    if (entries.length === 0) {
      return;
    }

    /* =======================
     Generate HEADER (.h)
     ======================= */

    let h = "";
    h += `#ifndef __HZ_${prefix.toUpperCase()}_EMBEDDED_TABLE_H\n`;
    h += `#define __HZ_${prefix.toUpperCase()}_EMBEDDED_TABLE_H\n\n`;

    h += "#include <stddef.h>\n";
    h += "#include <stdint.h>\n\n";

    h += '#ifdef __cplusplus\nextern "C" {\n#endif\n\n';

    // Declare all embedded file data
    for (const { id, isBinary } of entries) {
      const typeName = isBinary ? "binary" : "text";
      h += `extern const uint8_t __hz_${prefix}_embedded_${typeName}_${id}_data[];\n`;
      h += `extern const size_t __hz_${prefix}_embedded_${typeName}_${id}_size;\n\n`;
    }

    h += "#ifdef __cplusplus\n}\n#endif\n\n";
    h += `#endif /* __HZ_${prefix.toUpperCase()}_EMBEDDED_TABLE_H */\n`;

    writeFileSync(hPath, h);

    /* =======================
     Generate SOURCE (.c)
     ======================= */

    let c = "";
    c +=
      "// ------------------------------------------------------------------\n";
    c += "// GENERATED FILE — DO NOT EDIT\n";
    c += "// Embedded files table\n";
    c +=
      "// ------------------------------------------------------------------\n\n";

    c += "#include <stdint.h>\n";
    c += "#include <stddef.h>\n\n";
    c += `#include "__hz_${prefix}_embedded_table.h"\n\n`;

    for (const { id, isBinary } of entries) {
      const typeName = isBinary ? "binary" : "text";
      c += `#include "__hz_${prefix}_embedded_${typeName}_${id}.c"\n`;
    }

    writeFileSync(cPath, c);
  }

  compileRegexes() {
    const outDir = path.join(this.buildDir, "regex");
    mkdirSync(outDir, { recursive: true });

    const prefix = this.modulePrefix();
    const cPath = path.join(outDir, `__hz_${prefix}_regex_table.c`);
    const hPath = path.join(outDir, `__hz_${prefix}_regex_table.h`);

    // --- collect regexes
    // -1n, not 0n: table_count is derived as maxId + 1n below, and IDs start
    // at 1 (see the generated file's header comment), so a module with zero
    // regex literals must produce table_count = 0 to match the
    // zero-length `__hz_..._regex_table[]` array actually emitted below.
    // Starting at 0n instead produced table_count = 1 for an empty table,
    // an out-of-bounds read of table[0] on every process startup for any
    // module without regex literals (caught by AddressSanitizer as a
    // global-buffer-overflow read right at the empty array's address).
    let maxId = -1n;
    const entries: { id: bigint }[] = [];
    const regexes = [...this.lr.sr.elaboratedRegexTable.values()];

    for (const regex of regexes) {
      entries.push({ id: regex.id });
      if (regex.id > maxId) {
        maxId = regex.id;
      }
    }

    // One file for the whole module; see compileRegexBatch. The per-regex
    // path remains as the fallback when the helper bridge cannot run.
    const blobsName = `__hz_${prefix}_regex_blobs.c`;
    const batched =
      regexes.length > 0 &&
      this.compileRegexBatch(regexes, path.join(outDir, blobsName));
    if (!batched) {
      for (const regex of regexes) {
        this.compileRegex(regex);
      }
    }

    /* =======================
     Generate HEADER (.h)
     ======================= */

    let h = "";
    h += `#ifndef __HZ_${prefix.toUpperCase()}_REGEX_TABLE_H\n`;
    h += `#define __HZ_${prefix.toUpperCase()}_REGEX_TABLE_H\n\n`;

    assert(this.config.hzstdLocation);
    h += "#include <stddef.h>\n";
    h += "#include <stdint.h>\n\n";
    h += `#include "${this.config.hzstdLocation}/hzstd/include/hzstd_regex.h"\n\n`;

    h += '#ifdef __cplusplus\nextern "C" {\n#endif\n\n';

    h += `extern hzstd_regex_blob_t __hz_${prefix}_regex_table[];\n`;
    h += `extern const size_t __hz_${prefix}_regex_table_count;\n\n`;

    h += "#ifdef __cplusplus\n}\n#endif\n\n";
    h += `#endif /* __HZ_${prefix.toUpperCase()}_REGEX_TABLE_H */\n`;

    writeFileSync(hPath, h);

    /* =======================
     Generate SOURCE (.c)
     ======================= */

    let c = "";
    c +=
      "// ------------------------------------------------------------------\n";
    c += "// GENERATED FILE — DO NOT EDIT\n";
    c += "// Regex blob table (IDs start at 1)\n";
    c +=
      "// ------------------------------------------------------------------\n\n";

    c += "#include <stdint.h>\n";
    c += "#include <stddef.h>\n\n";
    c += `#include "__hz_${prefix}_regex_table.h"\n\n`;

    if (batched) {
      c += `#include "${blobsName}"\n`;
    } else {
      for (const { id } of entries) {
        c += `#include "__hz_${prefix}_regex_${id}.c"\n`;
      }
    }

    c += "\n";

    c += `hzstd_regex_blob_t __hz_${prefix}_regex_table[] = {\n`;
    for (const { id } of entries) {
      c +=
        `    [${id}] = { .data = __hz_${prefix}_regex_${id}_data, ` +
        `.size = __hz_${prefix}_regex_${id}_size, .code = NULL },\n`;
    }
    c += "};\n\n";

    c += `const size_t __hz_${prefix}_regex_table_count = ${maxId + 1n};\n`;

    writeFileSync(cPath, c);
  }

  writeString() {
    const writer = new OutputWriter();

    this.compileRegexes();
    this.includeLocalHeader(this.regexTablePath());

    this.compileEmbeddedFiles();
    const embeddedTablePath = this.embeddedFilePath();
    // Check if embedded files exist
    if (this.lr.sr.elaboratedEmbeddedFileTable.size > 0) {
      this.includeLocalHeader(embeddedTablePath);
    }

    // writer.writeLine("// clang-format off\n\n");
    writer.writeLine("#define _POSIX_C_SOURCE 199309L\n");
    writer.writeLine("#define _GNU_SOURCE\n");

    writer.write("// Include section\n");
    writer.write(this.out.includes);

    writer.write("\n\n// C Injection section\n");
    writer.write(this.out.cDecls);

    writer.write("\n\n// Type forward declaration section\n");
    writer.write(this.out.type_forward_declarations);
    writer.writeLine();

    writer.write("\n\n// Type declaration section\n");
    writer.write(this.out.type_declarations);
    writer.writeLine();

    writer.write("\n\n// Type definition section\n");
    writer.write(this.out.type_definitions);
    writer.writeLine();

    writer.write("\n\n// Closure env section\n");
    writer.write(this.out.closure_envs);
    writer.writeLine();

    writer.write("\n\n// Function declaration section\n");
    writer.write(this.out.function_declarations);
    writer.writeLine();

    writer.write("\n\n// Global Variable section\n");
    writer.write(this.out.global_variables);
    writer.writeLine();

    writer.write("\n\n// Refinement helper functions\n");
    writer.write(this.out.refinement_helpers);
    writer.writeLine();

    writer.write("\n\n// Function definition section\n");
    writer.write(this.out.function_definitions);
    writer.writeLine();

    writer.write(
      "\n\n// Trailer section (hzstd unity-build splice, see hzstd_types.h comment)\n"
    );
    writer.write(this.out.trailer);
    writer.writeLine();

    // writer.writeLine("// clang-format on");

    return writer.get();
  }

  generate() {
    this.includeSystemHeader("stdlib.h");
    this.includeSystemHeader("stdint.h");
    this.includeSystemHeader("inttypes.h");
    this.includeSystemHeader("stdbool.h");
    this.includeSystemHeader("stdalign.h");
    this.includeSystemHeader("limits.h");
    this.includeSystemHeader("string.h");
    this.includeSystemHeader("math.h");

    const sortedLoweredTypes: (
      | { type: "def"; id: Lowered.TypeDefId }
      | { type: "use"; id: Lowered.TypeUseId }
    )[] = [];

    this.sortTypes(new Set(), sortedLoweredTypes);

    for (const decl of this.lr.cInjections) {
      // hzstd's own unity-build splice (Main.hz) must land after every other
      // declaration in this file, not alongside ordinary top-level __c__
      // injections -- see the `trailer` section comment above.
      if (
        this.config.name === HAZE_STDLIB_NAME &&
        decl.includes('"hzstd/hzstd_main.c"')
      ) {
        this.out.trailer.writeLine(decl);
      } else {
        this.out.cDecls.writeLine(decl);
      }
    }

    for (const [_id, symbol] of this.lr.loweredFunctions) {
      this.emitFunction(symbol);
    }

    this.emitModuleMetadata();

    for (const symbolInfo of sortedLoweredTypes) {
      if (symbolInfo.type === "def") {
        const symbol = this.lr.typeDefNodes.get(symbolInfo.id);
        if (symbol.variant === Lowered.ENode.PrimitiveDatatype) {
          // All primitives are handled in hzstd
        } else if (symbol.variant === Lowered.ENode.StructDatatype) {
          if (!symbol.noemit) {
            this.out.type_forward_declarations.writeLine(
              `typedef struct ${this.mangleTypeDef(symbol)} ${this.mangleTypeDef(symbol)};`
            );
            this.out.type_definitions
              .writeLine(`struct ${this.mangleTypeDef(symbol)} {`)
              .pushIndent();
            for (const member of symbol.members) {
              // C11 atomics are sequentially consistent by default: every
              // load, store and compound assignment of the member is one
              // atomic operation (docs/async-decisions.md S5-6).
              const memberType = this.mangleTypeUse(member.type);
              this.out.type_definitions.writeLine(
                `${member.atomic ? `_Atomic(${memberType})` : memberType} ${member.name};`
              );
            }
            if (symbol.members.length === 0) {
              this.out.type_definitions.writeLine("hzstd_u8_t dummy;");
            }
            this.out.type_definitions.popIndent().writeLine("};").writeLine();
          }
        } else if (symbol.variant === Lowered.ENode.PointerDatatype) {
          this.out.type_declarations.writeLine(
            `typedef ${this.mangleTypeUse(symbol.referee)}* ${this.mangleTypeDef(symbol)};`
          );
        } else if (
          symbol.variant === Lowered.ENode.UntaggedUnionDatatype ||
          symbol.variant === Lowered.ENode.TaggedUnionDatatype
        ) {
          if (symbol.optimizeAsRawPointer) {
            this.out.type_declarations.writeLine(
              `typedef ${this.mangleTypeUse(symbol.optimizeAsRawPointer)} ${this.mangleTypeDef(
                symbol
              )};`
            );
          } else {
            this.out.type_forward_declarations.writeLine(
              `typedef struct ${this.mangleTypeDef(symbol)} ${this.mangleTypeDef(symbol)};`
            );
            this.out.type_definitions
              .writeLine(`struct ${this.mangleTypeDef(symbol)} {`)
              .pushIndent();
            this.out.type_definitions.writeLine("uint8_t tag;");
            this.out.type_definitions.writeLine("union {").pushIndent();
            const members =
              symbol.variant === Lowered.ENode.UntaggedUnionDatatype
                ? symbol.members
                : symbol.members.map((m) => m.type);
            members.forEach((m, i) => {
              this.out.type_definitions.writeLine(
                `${this.mangleTypeUse(m)} as_tag_${i};`
              );
            });
            this.out.type_definitions
              .writeLine("char as_bytes[sizeof(union{")
              .pushIndent();
            members.forEach((m, i) => {
              this.out.type_definitions.writeLine(
                `${this.mangleTypeUse(m)} as_tag_${i};`
              );
            });
            this.out.type_definitions.popIndent().writeLine("})];");
            this.out.type_definitions.popIndent().writeLine("};");
            this.out.type_definitions.popIndent().writeLine("};");
          }
        } else if (symbol.variant === Lowered.ENode.FixedArrayDatatype) {
          this.out.type_forward_declarations.writeLine(
            `typedef struct ${this.mangleTypeDef(symbol)} ${this.mangleTypeDef(symbol)};`
          );
          this.out.type_definitions
            .writeLine(`struct ${this.mangleTypeDef(symbol)} {`)
            .pushIndent();
          this.out.type_definitions.writeLine(
            `${this.mangleTypeUse(symbol.datatype)} data[${symbol.length}];`
          );
          this.out.type_definitions.popIndent().writeLine("};");
        } else if (symbol.variant === Lowered.ENode.DynamicArrayDatatype) {
          this.out.type_declarations.writeLine(
            `typedef hzstd_dynamic_array_t ${this.mangleTypeDef(symbol)};`
          );
          // this.out.type_definitions.writeLine(`struct ${this.mangleTypeDef(symbol)} {`).pushIndent();
          // this.out.type_definitions.writeLine(`hzstd_dynamic_array_t data;`);
          // this.out.type_definitions.popIndent().writeLine(`};`);
        } else if (symbol.variant === Lowered.ENode.SliceDatatype) {
          this.out.type_forward_declarations.writeLine(
            `typedef struct ${this.mangleTypeDef(symbol)} ${this.mangleTypeDef(symbol)};`
          );
          this.out.type_definitions
            .writeLine(`struct ${this.mangleTypeDef(symbol)} {`)
            .pushIndent();
          this.out.type_definitions.writeLine(
            `${this.mangleTypeUse(symbol.datatype)}* data;`
          );
          this.out.type_definitions.writeLine("uint64_t length;");
          this.out.type_definitions.popIndent().writeLine("};");
        } else if (symbol.variant === Lowered.ENode.FunctionDatatype) {
          // A Haze function type takes the context first (Axiom C209); an
          // `extern C` one is the plain C signature.
          const parameters = symbol.parameters.map(
            (p) => `${this.mangleTypeUse(p)}`
          );
          if (!symbol.externC) {
            parameters.unshift(CONTEXT_POINTER_TYPE);
          }
          this.out.type_declarations.writeLine(
            `typedef ${this.mangleTypeUse(symbol.returnType)} (*${this.mangleTypeDef(
              symbol
            )})(${parameters.join(", ")});`
          );
        } else if (symbol.variant === Lowered.ENode.CallableDatatype) {
          this.out.type_forward_declarations.writeLine(
            `typedef struct ${this.mangleTypeDef(symbol)} ${this.mangleTypeDef(symbol)};`
          );
          this.out.type_definitions
            .writeLine(`struct ${this.mangleTypeDef(symbol)} {`)
            .pushIndent();
          this.out.type_definitions.writeLine("void* env;");
          this.out.type_definitions.writeLine(
            `${this.mangleTypeDef(symbol.functionType)} fn;`
          );
          this.out.type_definitions.popIndent().writeLine("};").writeLine();
        } else if (symbol.variant === Lowered.ENode.EnumDatatype) {
          if (!symbol.noemit) {
            this.out.type_declarations.writeLine("typedef enum {").pushIndent();
            for (const value of symbol.values) {
              this.out.type_declarations.writeLine(
                `${this.mangleName(value.loweredName)} = ${this.emitExpr(value.value).out.get()},`
              );
            }
            this.out.type_declarations
              .popIndent()
              .writeLine(`} ${this.mangleName(symbol.name)} ;`);
          }
        } else if (symbol.variant === Lowered.ENode.ReactiveDatatype) {
          const wrappedTypeDef = this.lr.typeDefNodes.get(
            this.lr.typeUseNodes.get(symbol.datatype).type
          );
          // Only a deep rx.reactive<[]T>() uses the hzstd_reactive_array_t
          // representation (per-element cells + a version counter).
          // rx.shallowReactive<[]T>() is a plain hzstd_reactive_cell_t like
          // every other shallow-reactive value -- see the design note atop
          // hzstd_reactive_array.h.
          if (
            !symbol.shallow &&
            wrappedTypeDef.variant === Lowered.ENode.DynamicArrayDatatype
          ) {
            this.out.type_declarations.writeLine(
              `typedef hzstd_reactive_array_t* ${this.mangleTypeDef(symbol)};`
            );
          } else {
            this.out.type_declarations.writeLine(
              `typedef hzstd_reactive_cell_t* ${this.mangleTypeDef(symbol)};`
            );
          }
        } else if (symbol.variant === Lowered.ENode.ComputedDatatype) {
          this.out.type_declarations.writeLine(
            `typedef hzstd_computed_node_t* ${this.mangleTypeDef(symbol)};`
          );
        } else if (symbol.variant === Lowered.ENode.TypeAliasDatatype) {
          this.out.type_declarations.writeLine(
            `typedef ${this.mangleTypeUse(symbol.datatype)} ${this.mangleTypeDef(symbol)};`
          );
        } else if (symbol.variant === Lowered.ENode.LiteralDatatype) {
          // A literal datatype is just an alias for its base type
          const a = this.mangleTypeUse(symbol.baseType);
          const b = this.mangleTypeDef(symbol);
          if (a !== b) {
            this.out.type_declarations.writeLine(`typedef ${a} ${b};`);
          }
        } else {
          assert(false);
        }
      } else {
        const symbol = this.lr.typeUseNodes.get(symbolInfo.id);
        if (symbol.stackref) {
          // A stackref is {ptr, slot, gen} whatever it points at; a stackref
          // callable additionally carries the function pointer.
          const def = this.lr.typeDefNodes.get(symbol.type);
          const rep =
            def.variant === Lowered.ENode.CallableDatatype
              ? "hzstd_stackref_callable_t"
              : "hzstd_stackref_t";
          this.out.type_declarations.writeLine(
            `typedef ${rep} ${this.mangleTypeUse(symbol)};`
          );
        } else if (symbol.pointer) {
          this.out.type_declarations.writeLine(
            `typedef ${this.mangleTypeDef(symbol.type)}* ${this.mangleTypeUse(symbol)};`
          );
        } else {
          const a = this.mangleTypeDef(symbol.type);
          const b = this.mangleTypeUse(symbol);
          if (a !== b) {
            this.out.type_declarations.writeLine(`typedef ${a} ${b};`);
          }
        }
      }
    }

    for (const variable of this.lr.externGlobalVariables) {
      this.out.global_variables.writeLine(
        `extern ${this.mangleTypeUse(variable.type)} ${this.mangleName(variable.name)};`
      );
    }

    for (const statementId of this.lr.loweredGlobalVariables) {
      const statement = this.lr.statementNodes.get(statementId);
      assert(statement.variant === Lowered.ENode.VariableStatement);
      if (statement.value) {
        this.inGlobalScope = true;
        let exprValue = this.emitExpr(statement.value).out.get();
        this.inGlobalScope = false;

        if (statement.intrinsicTakeAddrOfValue) {
          exprValue = `&(${exprValue})`;
        }

        this.out.global_variables.writeLine(
          `${this.globalStorageType(statement)} ${this.mangleName(
            statement.name
          )} = ${exprValue};`
        );
      } else {
        this.out.global_variables.writeLine(
          `${this.globalStorageType(statement)} ${this.mangleName(statement.name)} = {0};`
        );
      }
    }

    this.emitStorageBlock(this.lr.loweredTaskLocals, "task");
    this.emitStorageBlock(this.lr.loweredThreadGlobals, "thread");

    for (const mapping of this.lr.loweredUnionMappings) {
      this.out.function_declarations.writeLine(
        `static inline ${this.mangleTypeUse(mapping.to)} ${makeUnionMappingName(mapping.from, mapping.to)}(${this.mangleTypeUse(mapping.from)} from);`
      );
      this.out.function_definitions
        .writeLine(
          `static inline ${this.mangleTypeUse(mapping.to)} ${makeUnionMappingName(mapping.from, mapping.to)}(${this.mangleTypeUse(mapping.from)} from) {`
        )
        .pushIndent();
      // Either side may be a bare-pointer union (Lowered optimizeAsRawPointer):
      // a pointer, NULL for its nullish member, with no tag to switch on and
      // no tagged struct to build.
      const fromUnion = this.resolveUnion(mapping.from);
      const toUnion = this.resolveUnion(mapping.to);
      const toType = this.mangleTypeUse(mapping.to);
      // `value` is the member's payload, or null for a bare pointer's NULL,
      // which has none.
      const build = (to: number, value: string | null) => {
        if (toUnion.optimizeAsRawPointer) {
          return to === rawPointerMemberIndex(toUnion) && value !== null
            ? `(${toType})(${value})`
            : `(${toType})NULL`;
        }
        return value === null
          ? `(${toType}) { .tag = ${to} }`
          : `(${toType}) { .tag = ${to}, .as_tag_${to} = ${value} }`;
      };
      const returnOrUnreachable = (to: number | undefined, value: string | null) =>
        to === undefined
          ? "__builtin_unreachable();"
          : `return ${build(to, value)};`;

      if (fromUnion.optimizeAsRawPointer) {
        const pointerIndex = rawPointerMemberIndex(fromUnion);
        const nullIndex = pointerIndex === 0 ? 1 : 0;
        this.out.function_definitions.writeLine(
          `if (from == NULL) { ${returnOrUnreachable(mapping.mapping.get(nullIndex), null)} }`
        );
        this.out.function_definitions.writeLine(
          returnOrUnreachable(mapping.mapping.get(pointerIndex), "from")
        );
      } else {
        this.out.function_definitions
          .writeLine("switch (from.tag) {")
          .pushIndent();
        for (const [from, to] of mapping.mapping) {
          this.out.function_definitions.writeLine(
            `case ${from}: ${returnOrUnreachable(to, `from.as_tag_${from}`)}`
          );
        }
        this.out.function_definitions.writeLine(
          "default: __builtin_unreachable();"
        );
        this.out.function_definitions.popIndent().writeLine("}");
      }
      this.out.function_definitions.popIndent().writeLine("}");
      // this.out.type_declarations
      //   .writeLine(`static const uint8_t ${makeUnionMappingName(mapping.from, mapping.to)}[] = {`)
      //   .pushIndent();
      // for (const [from, to] of mapping.mapping) {
      //   this.out.type_declarations.writeLine(`[${from}] = ${to},`);
      // }
      // this.out.type_declarations.popIndent().writeLine(`};`);
    }
  }

  sortTypes(
    appliedTypes: Set<Lowered.TypeDef | Lowered.TypeUse>,
    sortedLoweredTypes: (
      | { type: "def"; id: Lowered.TypeDefId }
      | { type: "use"; id: Lowered.TypeUseId }
    )[]
  ) {
    // This function processes the type in the sense that it goes over all types that this type depends on,
    // and if there is a direct relationship, then that type is processed, which sorts it first.
    // This is required because C has a very strict requirement on ordering of struct definitions that depend on another
    const processTypeDef = (typeId: Lowered.TypeDefId) => {
      const type = this.lr.typeDefNodes.get(typeId);

      if (appliedTypes.has(type)) {
        return;
      }

      if (type.variant === Lowered.ENode.FunctionDatatype) {
        appliedTypes.add(type);
        for (const p of type.parameters) {
          processTypeUse(p);
        }
        processTypeUse(type.returnType);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.CallableDatatype) {
        appliedTypes.add(type);
        processTypeDef(type.functionType);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.StructDatatype) {
        appliedTypes.add(type);
        for (const m of type.members) {
          const type = this.lr.typeUseNodes.get(m.type);
          const typeDef = this.lr.typeDefNodes.get(type.type);
          // Pointer-like types do not matter, only direct usages are bad.
          // Unions with optimizeAsRawPointer are emitted as pointer typedefs in C,
          // so they don't create a struct-level dependency on the inner type.
          const isPointerLike =
            typeDef.variant === Lowered.ENode.PointerDatatype ||
            typeDef.variant === Lowered.ENode.DynamicArrayDatatype ||
            ((typeDef.variant === Lowered.ENode.UntaggedUnionDatatype ||
              typeDef.variant === Lowered.ENode.TaggedUnionDatatype) &&
              typeDef.optimizeAsRawPointer !== null);
          if (!isPointerLike) {
            processTypeUse(m.type);
          }
        }
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.PrimitiveDatatype) {
        appliedTypes.add(type);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.PointerDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.referee);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.FixedArrayDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.datatype);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.DynamicArrayDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.datatype);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.UntaggedUnionDatatype) {
        appliedTypes.add(type);
        if (type.optimizeAsRawPointer) {
          processTypeUse(type.optimizeAsRawPointer);
        } else {
          for (const m of type.members) {
            processTypeUse(m);
          }
        }
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.TaggedUnionDatatype) {
        appliedTypes.add(type);
        if (type.optimizeAsRawPointer) {
          processTypeUse(type.optimizeAsRawPointer);
        } else {
          for (const m of type.members) {
            processTypeUse(m.type);
          }
        }
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.EnumDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.type);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.ReactiveDatatype) {
        appliedTypes.add(type);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.ComputedDatatype) {
        appliedTypes.add(type);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.TypeAliasDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.datatype);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else if (type.variant === Lowered.ENode.LiteralDatatype) {
        appliedTypes.add(type);
        processTypeUse(type.baseType);
        sortedLoweredTypes.push({ type: "def", id: typeId });
      } else {
        assert(false);
      }
    };

    const processTypeUse = (typeId: Lowered.TypeUseId) => {
      const type = this.lr.typeUseNodes.get(typeId);
      if (appliedTypes.has(type)) {
        return;
      }
      appliedTypes.add(type);
      processTypeDef(type.type);
      sortedLoweredTypes.push({ type: "use", id: typeId });
    };

    for (const [_id, t] of this.lr.loweredTypeDefs) {
      processTypeDef(t);
    }
    for (const [_id, t] of this.lr.loweredTypeUses) {
      processTypeUse(t);
    }
    for (const [_id, t] of this.lr.loweredPointers) {
      processTypeDef(t);
    }
  }

  primitiveToC(primitive: EPrimitive) {
    assert(primitive !== EPrimitive.null, "null should be handled specially");
    return "hzstd_" + primitiveToString(primitive) + "_t";
  }

  mangleTypeDef(type: Lowered.TypeDef | Lowered.TypeDefId): string {
    if (typeof type !== "object") {
      type = this.lr.typeDefNodes.get(type);
    }
    return this.mangleName(type.name);
  }

  // The C type of a global's storage: C11 `_Atomic` for an atomic primitive
  // (docs/async-decisions.md S5-6), sequentially consistent.
  globalStorageType(statement: Lowered.VariableStatement): string {
    const type = this.mangleTypeUse(statement.type);
    return statement.atomic ? `_Atomic(${type})` : type;
  }

  mangleTypeUse(type: Lowered.TypeUse | Lowered.TypeUseId): string {
    if (typeof type !== "object") {
      type = this.lr.typeUseNodes.get(type);
    }
    return this.mangleName(type.name);
  }

  mangleFunctionSymbol(
    func: Lowered.FunctionSymbol | Lowered.FunctionId
  ): string {
    if (typeof func !== "object") {
      func = this.lr.functionNodes.get(func);
    }
    return this.mangleName(func.name);
  }

  mangleName(name: NameSet): string {
    if (name.wasMangled) {
      return "_H" + name.mangledName;
    }
    return name.mangledName;
  }

  /** The union a (possibly aliased) type use names. */
  resolveUnion(
    typeUseId: Lowered.TypeUseId
  ): Lowered.UntaggedUnionDatatypeDef | Lowered.TaggedUnionDatatypeDef {
    const union = this.lr.typeDefNodes.get(
      this.lr.typeUseNodes.get(Lowered.resolveAlias(this.lr, typeUseId)).type
    );
    assert(
      union.variant === Lowered.ENode.UntaggedUnionDatatype ||
        union.variant === Lowered.ENode.TaggedUnionDatatype
    );
    return union;
  }

  unionVariantPrettyName(
    union: Lowered.UntaggedUnionDatatypeDef | Lowered.TaggedUnionDatatypeDef,
    index: number
  ): string {
    if (union.variant === Lowered.ENode.TaggedUnionDatatype) {
      return union.members[index].tag;
    }
    return this.lr.typeUseNodes.get(union.members[index]).name.prettyName;
  }

  ensureUnionTagNameFunction(typeDefId: Lowered.TypeDefId): string {
    const union = this.lr.typeDefNodes.get(typeDefId);
    assert(
      union.variant === Lowered.ENode.UntaggedUnionDatatype ||
        union.variant === Lowered.ENode.TaggedUnionDatatype
    );
    const fnName = `__hz_tag_name_${this.mangleTypeDef(union)}`;
    if (this.emittedTagNameFunctions.has(typeDefId)) {
      return fnName;
    }
    this.emittedTagNameFunctions.add(typeDefId);
    this.out.refinement_helpers
      .writeLine(`static const char* ${fnName}(uint8_t tag) {`)
      .pushIndent()
      .writeLine("switch (tag) {")
      .pushIndent();
    for (let i = 0; i < union.members.length; i++) {
      const name = this.unionVariantPrettyName(union, i);
      this.out.refinement_helpers.writeLine(
        `case ${i}: return "${escapeStringForC(name)[0]}";`
      );
    }
    this.out.refinement_helpers
      .writeLine('default: return "<unknown>";')
      .popIndent()
      .writeLine("}")
      .popIndent()
      .writeLine("}");
    return fnName;
  }

  intFormatSpec(primitive: EPrimitive): string {
    switch (primitive) {
      case EPrimitive.i8:
        return "PRId8";
      case EPrimitive.i16:
        return "PRId16";
      case EPrimitive.i32:
        return "PRId32";
      case EPrimitive.i64:
      case EPrimitive.int:
        return "PRId64";
      case EPrimitive.u8:
        return "PRIu8";
      case EPrimitive.u16:
        return "PRIu16";
      case EPrimitive.u32:
        return "PRIu32";
      case EPrimitive.u64:
      case EPrimitive.usize:
        return "PRIu64";
      default:
        assert(false);
    }
  }

  makeCheckedBinaryArithmeticFunction(
    _leftId: Lowered.ExprId,
    _rightId: Lowered.ExprId,
    plainResultTypeId: Lowered.TypeDefId,
    operation: EBinaryOperation
  ) {
    const plainResultType = this.lr.typeDefNodes.get(plainResultTypeId);

    let opStr = "";
    switch (operation) {
      case EBinaryOperation.Add:
        opStr = "add";
        break;
      case EBinaryOperation.Subtract:
        opStr = "sub";
        break;
      case EBinaryOperation.Multiply:
        opStr = "mul";
        break;
      case EBinaryOperation.Divide:
        opStr = "div";
        break;
      case EBinaryOperation.Modulo:
        opStr = "mod";
        break;
      default:
        assert(false);
    }

    return `hzstd_arithmetic_${opStr}_${this.mangleName(plainResultType.name)}`;
  }

  functionSignatureParts(symbol: Lowered.FunctionSymbol) {
    const ftype = this.lr.typeDefNodes.get(symbol.type);
    assert(ftype.variant === Lowered.ENode.FunctionDatatype);

    const params = ftype.parameters.map((p, i) => ({
      type: this.mangleTypeUse(p),
      name: symbol.parameterNames[i],
    }));
    // Every Haze function receives its caller's context first, ahead of
    // `this` and the captures (Axiom C209); an `extern C` function keeps its
    // C signature (C402).
    if (!ftype.externC) {
      params.unshift({ type: CONTEXT_POINTER_TYPE, name: CONTEXT_PARAMETER });
    }
    return {
      mangledName: this.mangleFunctionSymbol(symbol),
      returnType: this.mangleTypeUse(ftype.returnType),
      params: params,
      vararg: ftype.vararg,
    };
  }

  // ── Generational stack references: scope bookkeeping ──────────────────────
  //
  // A block scope *participates* iff it directly declares a `let stackref`
  // that copies a value or builds a lambda in place. Such a scope calls
  // hzstd_stackref_scope_enter(ctx) at its start and hzstd_stackref_scope_exit(ctx)
  // on every way out: fall-through, `return`, `break`, `continue`, and the
  // `goto` an attempt/recover uses to leave its body. Exits are emitted as
  // plain calls (no jumps): the return value is evaluated into a temp first,
  // then the exits run, then the temp is returned -- so a returned expression
  // may still read through the scope's own stackrefs.
  // (R&D/Storage Classes and References.md §4.3, §5.2)
  // Every entry is something that must be left on the way out: a
  // participating stackref scope (exit call), or an attempt's recovery frame
  // (pop) -- see Lowered.AttemptFrameStatement.
  private stackrefScopeStack: (
    | { kind: "stackref"; slot: string }
    | { kind: "frame" }
  )[] = [];
  private loopStackrefMarks: number[] = [];
  private labelStackrefMarks = new Map<string, number>();
  private stackrefSlotCounter = 0;
  // This module's blocks of variables the context reaches: the task-local
  // block (docs/async-decisions.md TL-1, TL-2) of its `tasklocal let`
  // variables, and the per-thread block (S5-12, the same scheme in a second
  // index space) of its module-level `let` variables. Each is a C struct of
  // the variables, their initial values as the block's initial image (C518),
  // and the descriptor hzstd finds the block by. File-local: only this
  // module's code reaches them; another module calls its functions, which
  // find their own blocks, so no module knows another's layout. The layout
  // fingerprint (with the module name the key for hot reload, TL-10) covers
  // the field names and their layouts (layoutSignature), and the block's size
  // and alignment.
  private emitStorageBlock(
    statements: Lowered.StatementId[],
    storage: Lowered.BlockStorage
  ) {
    if (statements.length === 0) {
      return;
    }
    const prefix = blockStoragePrefix(storage);
    const fields: string[] = [];
    const signature: string[] = [];
    const initializers: string[] = [];
    for (const statementId of statements) {
      const statement = this.lr.statementNodes.get(statementId);
      assert(statement.variant === Lowered.ENode.VariableStatement);
      const name = this.mangleName(statement.name);
      fields.push(`${this.mangleTypeUse(statement.type)} ${name};`);
      signature.push(
        `${name}:${this.layoutSignature(statement.type, new Set())};`
      );
      if (statement.value) {
        this.inGlobalScope = true;
        let value = this.emitExpr(statement.value).out.get();
        this.inGlobalScope = false;
        if (statement.intrinsicTakeAddrOfValue) {
          value = `&(${value})`;
        }
        initializers.push(`.${name} = ${value}`);
      }
    }
    const layout = fields.join(" ");
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(signature.join(""))) {
      hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    const module = getModuleNamespaceMangledSegment(
      this.config.name,
      this.config.version,
      this.config.id
    );
    const block = `__hz_${prefix}_block_t`;
    const initial = `__hz_${prefix}_initial`;
    const out = this.out.global_variables;
    out.writeLine(`typedef struct { ${layout} } ${block};`);
    out.writeLine(
      `static const ${block} ${initial} = { ${initializers.length > 0 ? initializers.join(", ") : "0"} };`
    );
    out.writeLine(
      `static hzstd_tl_desc_t __hz_${prefix}_desc = { .abi_version = HZSTD_TL_ABI_VERSION, .align = (uint32_t)_Alignof(${block}), .size = sizeof(${block}), .initial = &${initial}, .module = ${JSON.stringify(module)}, .fingerprint = UINT64_C(0x${hash.toString(16)}) ^ ((uint64_t)sizeof(${block}) << 32) ^ (uint64_t)_Alignof(${block}) };`
    );
  }

  // What a value of this type occupies, field by field: a C type name does
  // not tell a struct's fields apart (two orders of the same fields have one
  // name), so inline structs, unions and fixed arrays are spelled out. A
  // pointer is a pointer, whatever it points to.
  private layoutSignature(
    typeUseId: Lowered.TypeUseId,
    open: Set<Lowered.TypeDefId>
  ): string {
    const use = this.lr.typeUseNodes.get(typeUseId);
    const name = this.mangleTypeUse(typeUseId);
    if (use.pointer || use.stackref) {
      return name;
    }
    const def = this.lr.typeDefNodes.get(use.type);
    // An inline type cannot contain itself; `open` only guards the walk.
    if (open.has(use.type)) {
      return name;
    }
    open.add(use.type);
    let inner: string | null = null;
    if (def.variant === Lowered.ENode.StructDatatype) {
      inner = def.members
        .map((m) => `${m.name}:${this.layoutSignature(m.type, open)}`)
        .join(",");
    } else if (def.variant === Lowered.ENode.FixedArrayDatatype) {
      inner = `${def.length}x${this.layoutSignature(def.datatype, open)}`;
    } else if (def.variant === Lowered.ENode.UntaggedUnionDatatype) {
      inner = def.members.map((m) => this.layoutSignature(m, open)).join("|");
    } else if (def.variant === Lowered.ENode.TaggedUnionDatatype) {
      inner = def.members
        .map((m) => `${m.tag}=${this.layoutSignature(m.type, open)}`)
        .join("|");
    }
    open.delete(use.type);
    return inner === null ? name : `${name}{${inner}}`;
  }

  private currentFunctionReturnType = "void";

  private scopeParticipates(scope: Lowered.BlockScope): boolean {
    return scope.statements.some((sid) => {
      const st = this.lr.statementNodes.get(sid);
      return (
        st.variant === Lowered.ENode.VariableStatement &&
        (st.stackrefInit === "copy-value" || st.stackrefInit === "lambda")
      );
    });
  }

  /** Exit calls for every participating scope above `downTo` (innermost first). */
  private emitStackrefExits(writer: OutputWriter, downTo: number) {
    for (let i = this.stackrefScopeStack.length - 1; i >= downTo; i--) {
      if (this.stackrefScopeStack[i].kind === "frame") {
        writer.writeLine("hzstd_pop_panic_recovery_frame(__hz_ctx);");
      } else {
        writer.writeLine("hzstd_stackref_scope_exit(__hz_ctx);");
      }
    }
  }

  private currentStackrefSlot(): string {
    for (let i = this.stackrefScopeStack.length - 1; i >= 0; i--) {
      const entry = this.stackrefScopeStack[i];
      if (entry.kind === "stackref") {
        return entry.slot;
      }
    }
    assert(false, "let stackref outside of a participating scope");
  }

  /**
   * `let stackref f = (...) => { ... }`: build the closure in place. The env
   * block is a stack array in the current scope; by-value captures are copied
   * into stack locals next to it (no heap at all), ref captures are the
   * pointers they already are. The result is a stackref callable whose
   * witness is the enclosing participating scope's
   * (R&D/Storage Classes and References.md §7.3).
   */
  emitCallableInPlace(
    exprId: Lowered.ExprId,
    name: string,
    slot: string
  ): { temp: OutputWriter; out: OutputWriter; value: string } {
    const expr = this.lr.exprNodes.get(exprId);
    assert(expr.variant === Lowered.ENode.CallableExpr);
    const tempWriter = new OutputWriter();
    const outWriter = new OutputWriter();
    const func = this.lr.functionNodes.get(expr.function);
    let env = "HZSTD_STACKREF_IMMORTAL(__hz_ctx, NULL)";
    if (
      expr.envValue?.type === "lambda" &&
      expr.envType?.type === "lambda" &&
      expr.envValue.captures.length > 0
    ) {
      const envVar = `__hz_env_${name}`;
      const envStruct = this.closureEnvStructNameFor(expr.function);
      // The env struct itself lives on the stack here; by-value captures
      // are copied into its fields, shared ones are the pointers.
      outWriter.writeLine(`${envStruct} ${envVar};`);
      expr.envValue.captures.forEach((c, i) => {
        const e = this.emitExpr(c);
        tempWriter.write(e.temp);
        outWriter.writeLine(`${envVar}.c${i} = ${e.out.get()};`);
      });
      env = `HZSTD_STACKREF_MAKE(__hz_ctx, &${envVar}, ${slot})`;
    } else if (expr.envValue?.type === "method") {
      assert(false, "a bound method cannot be built in place by let stackref");
    }
    const value = `((hzstd_stackref_callable_t) { .fn = (void*)${this.mangleName(func.name)}, .env = ${env} })`;
    return { temp: tempWriter, out: outWriter, value: value };
  }

  private emittedEnvStructs = new Set<Lowered.FunctionId>();
  private stackEnvCounter = 0;
  // The source location whose #line directive is currently in effect for the
  // statement being emitted (null when none was emitted -- sourceloc disabled,
  // or a synthesized statement). An expression that needs a #line of its own
  // in the middle of a statement (see the closure env allocation in
  // emitExpr/CallableExpr) restores this one afterwards, so the attribution of
  // everything that follows in the same statement is unchanged by its presence.
  private currentStatementSourceloc: SourceLocNotNull | null = null;

  // `#line` pins only the NEXT physical line of C; each physical line after it
  // counts up from there. The codegen emits one directive per Haze statement
  // (see emitStatement), which is exactly right for everything that is one line
  // of C -- and silently wrong for anything inside a long multi-line expression:
  // a runtime call on the 50th generated line of a statement is reported by the
  // line table as `statement line + 49`, a number that describes the generated
  // C's layout, not the program. This returns the directive that pins `loc`
  // right here, on its own line, for exactly that case.
  private lineDirective(loc: SourceLocNotNull): string {
    return `\n#line ${loc.start.line} ${JSON.stringify(loc.filename)}\n`;
  }

  // A CallableExpr points at the trampoline; the env struct is named after
  // the lambda's main function.
  private closureEnvStructNameFor(funcId: Lowered.FunctionId): string {
    const func = this.lr.functionNodes.get(funcId);
    const main =
      func.isClosureTrampolineFor !== null
        ? this.lr.functionNodes.get(func.isClosureTrampolineFor)
        : func;
    return Lowered.closureEnvStructName(main.name);
  }

  // The env block of a lambda with captures: one struct, one field per
  // capture (`c0`, `c1`, ...). By-value captures live inline in it, so a
  // closure is exactly one allocation regardless of how many values it
  // captures; shared captures are the pointers they already are.
  private emitClosureEnvStruct(symbolId: Lowered.FunctionId) {
    const symbol = this.lr.functionNodes.get(symbolId);
    if (
      symbol.isClosureTrampolineFor !== null ||
      symbol.envType?.type !== "lambda" ||
      symbol.envType.captures.length === 0 ||
      this.emittedEnvStructs.has(symbolId)
    ) {
      return;
    }
    this.emittedEnvStructs.add(symbolId);
    const name = Lowered.closureEnvStructName(symbol.name);
    this.out.closure_envs.writeLine(`typedef struct ${name} {`).pushIndent();
    symbol.envType.captures.forEach((c, i) => {
      this.out.closure_envs.writeLine(`${this.mangleTypeUse(c.type)} c${i};`);
    });
    this.out.closure_envs.popIndent().writeLine(`} ${name};`);
  }

  emitFunction(symbolId: Lowered.FunctionId) {
    const symbol = this.lr.functionNodes.get(symbolId);
    this.emitClosureEnvStruct(symbolId);
    const { mangledName, returnType, params, vararg } =
      this.functionSignatureParts(symbol);

    let signature = "";
    if (symbol.isLibraryLocal) {
      signature += "static ";
    }

    if (symbol.noreturn) {
      signature += "_Noreturn ";
    }

    signature += returnType + " " + mangledName + "(";
    signature += params.map((p) => `${p.type} ${p.name}`).join(", ");
    if (vararg) {
      signature += ", ...";
    }
    signature += ")";

    this.out.function_declarations.writeLine(signature + ";");

    if (symbol.scope) {
      const savedStack = this.stackrefScopeStack;
      const savedMarks = this.loopStackrefMarks;
      const savedLabels = this.labelStackrefMarks;
      const savedRet = this.currentFunctionReturnType;
      this.stackrefScopeStack = [];
      this.loopStackrefMarks = [];
      this.labelStackrefMarks = new Map();
      this.currentFunctionReturnType = returnType;

      this.out.function_definitions.writeLine(signature + " {").pushIndent();
      const s = this.emitScope(symbol.scope);
      this.out.function_definitions.write(s.temp);
      this.out.function_definitions.write(s.out);
      this.out.function_definitions.popIndent().writeLine("}").writeLine();

      this.stackrefScopeStack = savedStack;
      this.loopStackrefMarks = savedMarks;
      this.labelStackrefMarks = savedLabels;
      this.currentFunctionReturnType = savedRet;
    }

    if (symbol.closureTrampoline) {
      this.emitFunction(symbol.closureTrampoline);
    }
  }

  // Emits the single genuinely-exported symbol for this module: a
  // hzstd_module_metadata_t global listing every `export fn`/`export extern
  // C fn` by name, alongside a same-order table of generated trampolines
  // (currently identity wrappers -- refcounting hooks land later). Everything
  // else about a module's callable surface is meant to be discovered by
  // walking these tables, not via individual OS-level symbol exports.
  emitModuleMetadata() {
    const exportedFunctionIds: Lowered.FunctionId[] = [];
    for (const fId of this.lr.loweredFunctions.values()) {
      const symbol = this.lr.functionNodes.get(fId);
      if (symbol.exported) {
        exportedFunctionIds.push(fId);
      }
    }

    const prefix = this.modulePrefix();
    const functionsArrayName = `__hz_${prefix}_module_functions`;
    const trampolineArrayName = `__hz_${prefix}_module_trampoline_functions`;
    const metadataName = `__hz_${prefix}_module_info`;

    const functionEntries: string[] = [];
    const trampolineEntries: string[] = [];

    for (const fId of exportedFunctionIds) {
      const symbol = this.lr.functionNodes.get(fId);
      const { mangledName, returnType, params, vararg } =
        this.functionSignatureParts(symbol);
      const [escapedName, nameLen] = escapeStringForC(mangledName);
      const nameLiteral = `HZSTD_STRING("${escapedName}", ${nameLen})`;

      functionEntries.push(
        `{ .name = ${nameLiteral}, .function_ptr = (void*)&${mangledName} }`
      );

      // Varargs can't be generically forwarded to another vararg function
      // without va_list plumbing (e.g. the exported `printf` wrapper) -- for
      // those, the trampoline table just points at the real function too.
      if (vararg) {
        trampolineEntries.push(
          `{ .name = ${nameLiteral}, .function_ptr = (void*)&${mangledName} }`
        );
        continue;
      }

      const trampolineName = `__hz_modtramp_${mangledName}`;
      const paramList = params.map((p) => `${p.type} ${p.name}`).join(", ");
      // By-ref parameters carry a leading "*" baked into their name (so
      // `${type} ${name}` renders as a valid pointer declaration, and uses
      // of the name elsewhere in the original function body read as a
      // dereference). Forwarding the pointer itself onward -- as opposed to
      // using its value -- needs the name with that "*" stripped back off.
      const argList = params
        .map((p) => (p.name.startsWith("*") ? p.name.slice(1) : p.name))
        .join(", ");
      const trampolineSignature = `static ${returnType} ${trampolineName}(${paramList})`;

      this.out.function_declarations.writeLine(trampolineSignature + ";");
      this.out.function_definitions
        .writeLine(trampolineSignature + " {")
        .pushIndent();
      this.out.function_definitions.writeLine("// refcount hook: none yet");
      if (returnType === "hzstd_void_t") {
        this.out.function_definitions.writeLine(`${mangledName}(${argList});`);
        this.out.function_definitions.writeLine("// refcount hook: none yet");
        this.out.function_definitions.writeLine("return;");
      } else {
        this.out.function_definitions.writeLine(
          `${returnType} __hz_r = ${mangledName}(${argList});`
        );
        this.out.function_definitions.writeLine("// refcount hook: none yet");
        this.out.function_definitions.writeLine("return __hz_r;");
      }
      this.out.function_definitions.popIndent().writeLine("}").writeLine();

      trampolineEntries.push(
        `{ .name = ${nameLiteral}, .function_ptr = (void*)&${trampolineName} }`
      );
    }

    const count = exportedFunctionIds.length;

    if (count > 0) {
      this.out.global_variables
        .writeLine(
          `static const hzstd_module_function_entry_t ${functionsArrayName}[] = {`
        )
        .pushIndent();
      for (const entry of functionEntries) {
        this.out.global_variables.writeLine(entry + ",");
      }
      this.out.global_variables.popIndent().writeLine("};");

      this.out.global_variables
        .writeLine(
          `static const hzstd_module_function_entry_t ${trampolineArrayName}[] = {`
        )
        .pushIndent();
      for (const entry of trampolineEntries) {
        this.out.global_variables.writeLine(entry + ",");
      }
      this.out.global_variables.popIndent().writeLine("};");
    }

    const [escapedModuleName, moduleNameLen] = escapeStringForC(
      this.config.name
    );
    const [escapedVersion, versionLen] = escapeStringForC(this.config.version);
    const [escapedModuleId, moduleIdLen] = escapeStringForC(this.config.id);

    this.out.global_variables
      .writeLine(`hzstd_module_metadata_t ${metadataName} = {`)
      .pushIndent();
    this.out.global_variables.writeLine(
      `.module_id = HZSTD_STRING("${escapedModuleId}", ${moduleIdLen}),`
    );
    this.out.global_variables.writeLine(
      `.module_name = HZSTD_STRING("${escapedModuleName}", ${moduleNameLen}),`
    );
    this.out.global_variables.writeLine(
      `.version = HZSTD_STRING("${escapedVersion}", ${versionLen}),`
    );
    this.out.global_variables.writeLine(
      `.functions = { .entries = ${count > 0 ? functionsArrayName : "NULL"}, .count = ${count} },`
    );
    this.out.global_variables.writeLine(
      `.trampoline_functions = { .entries = ${count > 0 ? trampolineArrayName : "NULL"}, .count = ${count} },`
    );
    this.out.global_variables.popIndent().writeLine("};");
  }

  emitScope(scopeId: Lowered.BlockScopeId): {
    temp: OutputWriter;
    out: OutputWriter;
  } {
    const scope = this.lr.blockScopeNodes.get(scopeId);

    const tempWriter = new OutputWriter();
    const outWriter = new OutputWriter();

    // Labels defined in this scope are targets of forward gotos from nested
    // scopes (attempt/recover): record how deep the stackref stack is here so
    // the jump can exit everything opened below it.
    for (const sid of scope.statements) {
      const st = this.lr.statementNodes.get(sid);
      if (st.variant === Lowered.ENode.LabelDefinitionStatement) {
        this.labelStackrefMarks.set(st.labelName, this.stackrefScopeStack.length);
      }
    }

    const participates = this.scopeParticipates(scope);
    if (participates) {
      const slot = `__hz_slot_${this.stackrefSlotCounter++}`;
      outWriter.writeLine(`size_t ${slot} = hzstd_stackref_scope_enter(__hz_ctx);`);
      this.stackrefScopeStack.push({ kind: "stackref", slot });
    }

    let returned = false;
    for (const statementId of scope.statements) {
      const statement = this.lr.statementNodes.get(statementId);
      if (returned) {
        // Ignore dead code and skip it without warning.
        // Usually dead code is stripped entirely in elaboration and never reaches lowering,
        // but in some cases like comptime functions, dead code can get through because
        // in the highlevel elaboration, it isn't dead code, but with monomorphization applied,
        // then turns into dead code. So we can just skip it.
        continue;
      }

      if (
        statement.variant === Lowered.ENode.ReturnStatement ||
        statement.variant === Lowered.ENode.BreakStatement ||
        statement.variant === Lowered.ENode.ContinueStatement
      ) {
        // break/continue end the scope just like a return: they jump elsewhere
        // in the enclosing loop, so any statement after them is unreachable.
        returned = true;
      }

      const s = this.emitStatement(statementId);
      // Interleave: each statement's setup code (temp) is emitted immediately
      // before that statement rather than being hoisted to the function top.
      // This is required for assertion temps that reference variables which
      // are only declared later in the scope.
      outWriter.write(s.temp);
      outWriter.write(s.out);
    }

    if (participates) {
      const top = this.stackrefScopeStack.pop();
      assert(top && top.kind === "stackref", "exit stack out of sync");
      if (!returned) {
        // Fall-through exit. (A return/break/continue/goto already emitted
        // the exit for this scope on its own path.)
        outWriter.writeLine("hzstd_stackref_scope_exit(__hz_ctx);");
      }
    }

    return { temp: tempWriter, out: outWriter };
  }

  emitStatement(
    statementId: Lowered.StatementId,
    noSourceloc = false
  ): {
    temp: OutputWriter;
    out: OutputWriter;
  } {
    const statement = this.lr.statementNodes.get(statementId);

    // Mirrors the per-variant `#line` emission below: exactly those statements
    // get a directive, and this is what it says. Saved/restored around the
    // statement so a nested block never leaves its own location behind for the
    // enclosing statement's remaining expressions.
    const outerStatementSourceloc = this.currentStatementSourceloc;
    this.currentStatementSourceloc =
      statement.sourceloc &&
      this.lr.sr.cc.config.includeSourceloc &&
      !noSourceloc
        ? statement.sourceloc
        : null;
    try {
      return this.emitStatementImpl(statement, noSourceloc);
    } finally {
      this.currentStatementSourceloc = outerStatementSourceloc;
    }
  }

  private emitStatementImpl(
    statement: Lowered.Statement,
    noSourceloc: boolean
  ): {
    temp: OutputWriter;
    out: OutputWriter;
  } {
    const tempWriter = new OutputWriter();
    const outWriter = new OutputWriter();
    switch (statement.variant) {
      case Lowered.ENode.ReturnStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        if (statement.expr) {
          const exprWriter = this.emitExpr(statement.expr);
          tempWriter.write(exprWriter.temp);
          if (this.stackrefScopeStack.length > 0) {
            // Evaluate first (it may read through this scope's stackrefs),
            // then leave every participating scope, then return the temp.
            outWriter.writeLine(
              `${this.currentFunctionReturnType} __hz_ret = ${exprWriter.out.get()};`
            );
            this.emitStackrefExits(outWriter, 0);
            outWriter.writeLine("return __hz_ret;");
          } else {
            outWriter.writeLine("return " + exprWriter.out.get() + ";");
          }
        } else {
          this.emitStackrefExits(outWriter, 0);
          outWriter.writeLine("return;");
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.BreakStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        this.emitStackrefExits(
          outWriter,
          this.loopStackrefMarks[this.loopStackrefMarks.length - 1] ?? 0
        );
        outWriter.writeLine("break;");
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.ContinueStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        this.emitStackrefExits(
          outWriter,
          this.loopStackrefMarks[this.loopStackrefMarks.length - 1] ?? 0
        );
        outWriter.writeLine("continue;");
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.VariableStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        if (statement.stackrefInit === "copy-value" && statement.value) {
          // let stackref x = <value>: copy into x's own stack buffer, then
          // point at it with the enclosing scope's witness.
          const valueExpr = this.lr.exprNodes.get(statement.value);
          const exprWriter = this.emitExpr(statement.value);
          tempWriter.write(exprWriter.temp);
          const buf = `__hz_buf_${this.mangleName(statement.name)}`;
          outWriter.writeLine(
            `${this.mangleTypeUse(valueExpr.type)} ${buf} = ${exprWriter.out.get()};`
          );
          outWriter.writeLine(
            `${this.mangleTypeUse(statement.type)} ${this.mangleName(statement.name)} = HZSTD_STACKREF_MAKE(__hz_ctx, &${buf}, ${this.currentStackrefSlot()});`
          );
          return { temp: tempWriter, out: outWriter };
        }

        if (statement.stackrefInit === "lambda" && statement.value) {
          const built = this.emitCallableInPlace(
            statement.value,
            this.mangleName(statement.name),
            this.currentStackrefSlot()
          );
          tempWriter.write(built.temp);
          outWriter.write(built.out);
          outWriter.writeLine(
            `${this.mangleTypeUse(statement.type)} ${this.mangleName(statement.name)} = ${built.value};`
          );
          return { temp: tempWriter, out: outWriter };
        }

        outWriter.write(
          `${this.mangleTypeUse(statement.type)} ${this.mangleName(statement.name)}`
        );

        if (statement.value) {
          const exprWriter = this.emitExpr(statement.value);
          tempWriter.write(exprWriter.temp);

          let exprValue = exprWriter.out.get();

          if (statement.intrinsicTakeAddrOfValue) {
            exprValue = `&(${exprValue})`;
          }

          outWriter.writeLine(` = ${exprValue};`);
        } else {
          const statementType = this.lr.typeUseNodes.get(statement.type);
          const statementTypeDef = this.lr.typeDefNodes.get(statementType.type);
          if (
            statementTypeDef.variant === Lowered.ENode.StructDatatype &&
            statementTypeDef.members.length === 0
          ) {
            outWriter.writeLine(";");
          } else {
            outWriter.writeLine(" = {0};");
          }
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.ExprStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }

        const statementExpr = this.lr.exprNodes.get(statement.expr);
        const statementExprTypeUse = this.lr.typeUseNodes.get(
          statementExpr.type
        );
        const statementExprTypeDef = this.lr.typeDefNodes.get(
          statementExprTypeUse.type
        );
        const isVoid =
          statementExprTypeDef.variant === Lowered.ENode.PrimitiveDatatype &&
          statementExprTypeDef.primitive === EPrimitive.void;

        const exprWriter = this.emitExpr(statement.expr);
        tempWriter.write(exprWriter.temp);

        if (isVoid) {
          outWriter.writeLine(`${exprWriter.out.get()};`);
        } else {
          outWriter.writeLine(`(void)(${exprWriter.out.get()});`);
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.AttemptFrameStatement: {
        if (statement.action === "enter") {
          this.stackrefScopeStack.push({ kind: "frame" });
        } else {
          const top = this.stackrefScopeStack.pop();
          assert(top && top.kind === "frame", "exit stack out of sync");
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.InlineCStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        outWriter.writeLine(statement.value);
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.ForStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }

        const loopCondition = statement.loopCondition
          ? this.emitExpr(statement.loopCondition)
          : null;
        if (loopCondition) {
          tempWriter.write(loopCondition.temp);
        }

        const loopIncrement = statement.loopIncrement
          ? this.emitExpr(statement.loopIncrement)
          : null;
        if (loopIncrement) {
          tempWriter.write(loopIncrement.temp);
        }

        const initStatements = statement.initStatements.map((s) => {
          const a = this.emitStatement(s, true);
          tempWriter.write(a.temp);
          return a.out.get();
        });
        assert(
          initStatements.length === 1,
          "The init statement in a for loop cannot be so complex that it requires multiple statements in C"
        );

        outWriter
          .writeLine(
            `for (${initStatements[0] ?? ""} ${loopCondition ? loopCondition.out.get() : ""}; ${
              loopIncrement ? "(void)(" + loopIncrement.out.get() + ")" : ""
            }) {`
          )
          .pushIndent();

        this.loopStackrefMarks.push(this.stackrefScopeStack.length);
        const scope = this.emitScope(statement.body);
        this.loopStackrefMarks.pop();
        tempWriter.write(scope.temp);
        outWriter.write(scope.out);
        outWriter.popIndent().writeLine("}");
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.WhileStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        const exprWriter = this.emitExpr(statement.condition);
        tempWriter.write(exprWriter.temp);
        outWriter.writeLine(`while (${exprWriter.out.get()}) {`).pushIndent();
        this.loopStackrefMarks.push(this.stackrefScopeStack.length);
        const scope = this.emitScope(statement.thenBlock);
        this.loopStackrefMarks.pop();
        tempWriter.write(scope.temp);
        outWriter.write(scope.out);
        outWriter.popIndent().writeLine("}");
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.IfStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        const exprWriter = this.emitExpr(statement.condition);
        tempWriter.write(exprWriter.temp);
        outWriter.writeLine(`if (${exprWriter.out.get()}) {`).pushIndent();
        const scope = this.emitScope(statement.thenBlock);
        tempWriter.write(scope.temp);
        outWriter.write(scope.out);
        outWriter.popIndent().writeLine("}");
        for (const elseif of statement.elseIfs) {
          const exprWriter = this.emitExpr(elseif.condition);
          tempWriter.write(exprWriter.temp);
          outWriter
            .writeLine(`else if (${exprWriter.out.get()}) {`)
            .pushIndent();
          const s = this.emitScope(elseif.thenBlock);
          tempWriter.write(s.temp);
          outWriter.write(s.out);
          outWriter.popIndent().writeLine("}");
        }
        if (statement.else) {
          outWriter.writeLine("else {").pushIndent();
          const scope = this.emitScope(statement.else);
          tempWriter.write(scope.temp);
          outWriter.write(scope.out);
          outWriter.popIndent().writeLine("}");
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.LabelJumpStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        {
          const mark = this.labelStackrefMarks.get(statement.labelName);
          if (mark !== undefined) {
            this.emitStackrefExits(outWriter, mark);
          }
        }
        outWriter.writeLine(`goto ${statement.labelName};`).pushIndent();
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.LabelDefinitionStatement: {
        if (
          statement.sourceloc &&
          this.lr.sr.cc.config.includeSourceloc &&
          !noSourceloc
        ) {
          outWriter.writeLine(
            `#line ${statement.sourceloc.start.line} ${JSON.stringify(
              statement.sourceloc.filename
            )}`
          );
        }
        // The semicolon is for safety because a label at the end of a scope it not valid standard C
        // but with the semicolon it is
        outWriter.writeLine(`${statement.labelName}:;`).pushIndent();
        return { temp: tempWriter, out: outWriter };
      }

      default:
        throw new InternalError("Unknown statement type: ");
    }
  }

  emitExpr(exprId: Lowered.ExprId): { temp: OutputWriter; out: OutputWriter } {
    const expr = this.lr.exprNodes.get(exprId);

    if (!expr) {
      throw new InternalError("Expr is null", undefined, 1);
    }
    const tempWriter = new OutputWriter();
    const outWriter = new OutputWriter();
    switch (expr.variant) {
      case Lowered.ENode.ExprCallExpr: {
        // A Haze callee gets the context first (see Lowered.ExprCallExpr).
        const args = (
          expr.context !== null
            ? [expr.context, ...expr.arguments]
            : expr.arguments
        ).map((a) => {
          const r = this.emitExpr(a);
          tempWriter.write(r.temp);
          return r.out.get();
        });
        const callExprWriter = this.emitExpr(expr.expr);
        tempWriter.write(callExprWriter.temp);
        // const funcname = this.mangleNestedName(this.lr.functions.get(expr.functionSymbol)!);
        // outWriter.write(`_H${funcname}`);
        let callee = callExprWriter.out.get();
        const calleeExpr = this.lr.exprNodes.get(expr.expr);
        if (
          calleeExpr.variant === Lowered.ENode.SymbolValueExpr &&
          calleeExpr.name.mangledName.startsWith("*")
        ) {
          // A `->` value captured by a closure is read through its env
          // pointer (`*hv`): `*hv(x)` would call `hv` and dereference the
          // result.
          callee = `(${callee})`;
        }
        outWriter.write(callee + "(" + args.join(", ") + ")");

        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.StructLiteralExpr: {
        outWriter
          .writeLine(`((${this.mangleTypeUse(expr.type)}) { `)
          .pushIndent();
        for (const assign of expr.memberAssigns) {
          const exprWriter = this.emitExpr(assign.value);
          tempWriter.write(exprWriter.temp);
          outWriter.writeLine(`.${assign.name} = ${exprWriter.out.get()}, `);
        }
        outWriter.popIndent().write(" })");
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.MemberAccessExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);

        const e = this.lr.exprNodes.get(expr.expr);
        const eTypeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, e.type)
        );
        const eTypeDef = this.lr.typeDefNodes.get(eTypeUse.type);

        if (eTypeDef.variant === Lowered.ENode.StructDatatype) {
          let exprCode = exprWriter.out.get();

          let requiresParens = true;
          if (e.variant === Lowered.ENode.SymbolValueExpr) {
            // This is still a bit of a hack, we should find a better solution for hoisting
            // by introducing another compiler phase and separating
            // lowering and code generation further, so we can lower into a real
            // AST that has C features, and only THEN actually emit C code.
            // Currently the issue is that we go straight from lowering to C code,
            // and lowering is actually mainly a cleanup and optimization pass,
            // but the output it produces does not actually represent the raw C language.
            if (!e.name.mangledName.startsWith("*")) {
              requiresParens = false;
            }
          }
          if (requiresParens) {
            exprCode = `(${exprCode})`;
          }

          if (expr.requiresDeref) {
            outWriter.write(exprCode + "->" + expr.memberName);
          } else {
            outWriter.write(exprCode + "." + expr.memberName);
          }
        } else if (
          eTypeDef.variant === Lowered.ENode.PrimitiveDatatype &&
          eTypeDef.primitive === EPrimitive.str &&
          expr.memberName === "length"
        ) {
          outWriter.write("(" + exprWriter.out.get() + ")." + expr.memberName);
        } else if (
          eTypeDef.variant === Lowered.ENode.CallableDatatype &&
          (expr.memberName === "env" || expr.memberName === "fn")
        ) {
          outWriter.write("(" + exprWriter.out.get() + ")." + expr.memberName);
        } else if (
          eTypeDef.variant === Lowered.ENode.DynamicArrayDatatype &&
          expr.memberName === "length"
        ) {
          outWriter.write(
            "hzstd_dynamic_array_size(" + exprWriter.out.get() + ")"
          );
        } else if (
          eTypeDef.variant === Lowered.ENode.ReactiveDatatype &&
          expr.memberName === "length"
        ) {
          // A tracked read under the current context (Lower required one).
          outWriter.write(
            "HZSTD_REACTIVE_ARRAY_LENGTH(__hz_ctx, " + exprWriter.out.get() + ")"
          );
        } else {
          assert(false);
        }

        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.SymbolValueExpr: {
        if (expr.storage !== undefined) {
          // The field of this module's block in the task or thread the
          // current context runs (emitStorageBlock).
          const prefix = blockStoragePrefix(expr.storage);
          outWriter.write(
            `HZSTD_${prefix.toUpperCase()}_FIELD(__hz_ctx, __hz_${prefix}_desc, __hz_${prefix}_block_t, ${this.mangleName(expr.name)})`
          );
        } else {
          outWriter.write(this.mangleName(expr.name));
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.BlockScopeExpr: {
        const block = this.lr.blockScopeNodes.get(expr.block);
        if (block.emittedExpr) {
          outWriter.writeLine("({").pushIndent();
          const scope = this.emitScope(expr.block);
          tempWriter.write(scope.temp);
          outWriter.write(scope.out);
          const emitted = this.emitExpr(block.emittedExpr);
          // Into the BLOCK, not the enclosing statement's tempWriter: the
          // trailing expression may name locals the scope above just declared,
          // so its temps have to sit inside the same `({ ... })`. Dropping them
          // (as this did) leaves `out` referring to names that were never
          // declared -- a lone `&__hz_senv_2` with no `__hz_senv_2` anywhere,
          // which is the same failure the CallableDatatype conversion above
          // documents.
          outWriter.write(emitted.temp);
          outWriter
            .writeLine(emitted.out.get() + ";")
            .popIndent()
            .write("})");
        } else {
          outWriter.writeLine("({").pushIndent();
          const scope = this.emitScope(expr.block);
          tempWriter.write(scope.temp);
          outWriter.write(scope.out);
          outWriter.popIndent().write("})");
        }
        return { temp: tempWriter, out: outWriter };
      }

      case Lowered.ENode.StackrefDerefExpr: {
        // The one checked read through a stackref: `HZSTD_STACKREF_DEREF(ctx, T, ref)`
        // yields `T*` after comparing the generation witness.
        const e = this.emitExpr(expr.expr);
        tempWriter.write(e.temp);
        const ptrUse = this.lr.typeUseNodes.get(expr.type);
        const pointee = ptrUse.pointer
          ? this.mangleTypeDef(ptrUse.type)
          : "void";
        outWriter.write(`HZSTD_STACKREF_DEREF(__hz_ctx, ${pointee}, ${e.out.get()})`);
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.ExplicitCastExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);

        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, expr.type)
        );
        const type = this.lr.typeDefNodes.get(typeUse.type);

        {
          // ref -> stackref: free, immortal generation (slot 0).
          const targetUse = this.lr.typeUseNodes.get(expr.type);
          const srcUse = this.lr.typeUseNodes.get(
            this.lr.exprNodes.get(expr.expr).type
          );
          if (targetUse.stackref && !srcUse.stackref) {
            const srcDef = this.lr.typeDefNodes.get(
              this.lr.typeUseNodes.get(
                Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.expr).type)
              ).type
            );
            if (srcDef.variant === Lowered.ENode.CallableDatatype) {
              // GC-backed callable -> stackref callable
              outWriter.write(
                `({ ${this.mangleTypeUse(this.lr.exprNodes.get(expr.expr).type)} __tmp = ${exprWriter.out.get()}; (${this.mangleTypeUse(expr.type)}){ .fn = (void*)__tmp.fn, .env = HZSTD_STACKREF_IMMORTAL(__hz_ctx, __tmp.env) }; })`
              );
            } else {
              outWriter.write(
                `((${this.mangleTypeUse(expr.type)})HZSTD_STACKREF_IMMORTAL(__hz_ctx, ${exprWriter.out.get()}))`
              );
            }
            return { out: outWriter, temp: tempWriter };
          }
        }
        if (
          type.variant === Lowered.ENode.PrimitiveDatatype &&
          type.primitive === EPrimitive.cptr
        ) {
          const sourceExpr = this.lr.exprNodes.get(expr.expr);
          const exprTypeUse = this.lr.typeUseNodes.get(sourceExpr.type);
          const exprType = this.lr.typeDefNodes.get(exprTypeUse.type);
          if (
            exprType.variant === Lowered.ENode.PrimitiveDatatype &&
            exprType.primitive === EPrimitive.none
          ) {
            outWriter.write(`((${this.mangleTypeUse(expr.type)})NULL)`);
            return { out: outWriter, temp: tempWriter };
          }
        }

        if (type.variant === Lowered.ENode.CallableDatatype) {
          const sourceExpr = this.lr.exprNodes.get(expr.expr);
          const exprTypeUse = this.lr.typeUseNodes.get(sourceExpr.type);
          const exprType = this.lr.typeDefNodes.get(exprTypeUse.type);
          if (exprType.variant === Lowered.ENode.CallableDatatype) {
            outWriter.write(
              // exprWriter, NOT a second emitExpr(expr.expr): re-emitting
              // builds a fresh set of statement temps (a stack closure env,
              // a hoisted lvalue) whose declarations land in a tempWriter
              // that is thrown away here, leaving this `out` referring to
              // names that were never declared -- `__hz_senv_1` next to a
              // lone `__hz_senv_0`.
              `({ ${this.mangleTypeUse(sourceExpr.type)} __tmp = ${exprWriter.out.get()}; (${this.mangleTypeUse(expr.type)}){ .env=__tmp.env, .fn=__tmp.fn }; })`
            );
            return { out: outWriter, temp: tempWriter };
          }
        }

        if (expr.integerNarrowingRange === null || this.inGlobalScope) {
          outWriter.write(
            `((${this.mangleTypeUse(expr.type)})(${exprWriter.out.get()}))`
          );
        } else {
          // Resolve source primitive to determine which bounds need runtime
          // checking and emit bound literals cast to the source type —
          // avoiding any signed/unsigned promotion mismatch in the comparison.
          const tgtResolvedId = Lowered.resolveAlias(this.lr, expr.type);
          const tgtTypeUse = this.lr.typeUseNodes.get(tgtResolvedId);

          const srcResolvedId = Lowered.resolveAlias(
            this.lr,
            this.lr.exprNodes.get(expr.expr).type
          );
          const srcTypeDef = this.lr.typeDefNodes.get(
            this.lr.typeUseNodes.get(srcResolvedId).type
          );
          assert(srcTypeDef.variant === Lowered.ENode.PrimitiveDatatype);
          const srcPrimitive = srcTypeDef.primitive;
          const [srcMin, srcMax] = Conversion.getIntegerMinMax(srcPrimitive);
          const { min: tgtMin, max: tgtMax } = expr.integerNarrowingRange;
          const needsLower = srcMin < tgtMin;
          const needsUpper = srcMax > tgtMax;

          type IntLiteralPrimitive =
            | EPrimitive.i8
            | EPrimitive.i16
            | EPrimitive.i32
            | EPrimitive.i64
            | EPrimitive.u8
            | EPrimitive.u16
            | EPrimitive.u32
            | EPrimitive.u64
            | EPrimitive.usize
            | EPrimitive.int;
          const emitBound = (v: bigint) => {
            const flattened: Lowered.StatementId[] = [];
            const lowered = lowerExpr(
              this.lr,
              this.lr.sr.b.literalValue(
                {
                  type: srcPrimitive as IntLiteralPrimitive,
                  unit: null,
                  value: v,
                },
                null
              )[1],
              flattened,
              { returnedInstanceIds: new Set() }
            )[1];
            return this.emitExpr(lowered).out.get();
          };

          const parts: string[] = [];
          if (needsLower) {
            parts.push(`__hz_tmp < ${emitBound(tgtMin)}`);
          }
          if (needsUpper) {
            parts.push(`__hz_tmp > ${emitBound(tgtMax)}`);
          }

          if (parts.length === 0) {
            outWriter.write(
              `((${this.mangleTypeUse(expr.type)})(${exprWriter.out.get()}))`
            );
          } else {
            const targetPrettyName = tgtTypeUse.name.prettyName;
            const fmtSpec = this.intFormatSpec(srcPrimitive);
            outWriter.write(
              `HZ_ASSERT_INT_RANGE(${exprWriter.out.get()}, ${this.mangleTypeUse(expr.type)}, (${parts.join(" || ")}), "${targetPrettyName}", ${fmtSpec})`
            );
          }
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.ValueToUnionCastExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);
        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, expr.type)
        );
        const union = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          union.variant === Lowered.ENode.UntaggedUnionDatatype ||
            union.variant === Lowered.ENode.TaggedUnionDatatype
        );

        if (union.optimizeAsRawPointer) {
          if (expr.optimizeExprToNullptr) {
            outWriter.write(`((${this.mangleTypeUse(expr.type)})(0))`);
          } else {
            outWriter.write(
              `((${this.mangleTypeUse(expr.type)})(${exprWriter.out.get()}))`
            );
          }
        } else {
          // Reuse the exprWriter computed (and whose .temp was already
          // hoisted) above -- re-invoking this.emitExpr(expr.expr) here
          // used to silently re-run codegen for the same node a second
          // time, discarding *that* call's .temp. Usually harmless
          // (identical output both times), but if the sub-expression's
          // codegen allocates a fresh unique temp name as a side effect
          // (makeTempName()'s counter, e.g. the refinement-checked union
          // unwrap below), the second call mints a *different* name than
          // the one actually declared via the first call's hoisted .temp,
          // producing a reference to a never-declared identifier.
          outWriter.write(
            `((${this.mangleTypeUse(expr.type)}) { .tag = ${expr.index}, .as_tag_${
              expr.index
            } = ${exprWriter.out.get()} })`
          );
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.UnionToValueCastExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);
        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.expr).type)
        );
        const union = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          union.variant === Lowered.ENode.UntaggedUnionDatatype ||
            union.variant === Lowered.ENode.TaggedUnionDatatype
        );

        if (union.optimizeAsRawPointer) {
          // Casting nullable pointer union to a target type.
          // If target is none/null, emit a none struct literal — the value itself is a pointer.
          const targetTypeDef = this.lr.typeDefNodes.get(
            this.lr.typeUseNodes.get(Lowered.resolveAlias(this.lr, expr.type))
              .type
          );
          if (
            targetTypeDef.variant === Lowered.ENode.PrimitiveDatatype &&
            (targetTypeDef.primitive === EPrimitive.none ||
              targetTypeDef.primitive === EPrimitive.null)
          ) {
            outWriter.write(`(${this.mangleTypeUse(expr.type)}){}`);
          } else {
            outWriter.write(`(${this.emitExpr(expr.expr).out.get()})`);
          }
        } else if (expr.needsRefinementAssertion) {
          // This node now always evaluates to a plain VALUE, not an
          // addressable lvalue -- see the AddressOfExpr case above for how
          // callers that need a reference to it (method calls on a stack
          // value, etc.) get one safely instead. It used to return an
          // lvalue by declaring `__v` inside this same throwaway `({ ... })`
          // block and dereferencing a pointer into it from an outer
          // `*(...)` sitting *outside* that block -- a genuine stack-use-
          // after-scope (__v's lifetime formally ends at its own block's
          // closing `}`, before that outer dereference), confirmed by
          // AddressSanitizer. This compiler doesn't do statement flattening
          // yet (that's the whole reason GNU statement-expressions are used
          // so pervasively here), so __v can't simply be hoisted to a real
          // preceding statement -- it has to stay self-contained. Evaluating
          // HZ_GET_UNION_TAG as this block's own trailing expression keeps
          // the dereference inside __v's lifetime, where it belongs; the
          // block's overall result is an rvalue (GNU statement-expression
          // results always are), which is fine for a plain value use.
          const inner = this.emitExpr(expr.expr).out.get();
          const type = this.lr.typeUseNodes.get(
            this.lr.exprNodes.get(expr.expr).type
          );
          const tagNameFn = this.ensureUnionTagNameFunction(typeUse.type);
          const expectedName = this.unionVariantPrettyName(union, expr.index);
          outWriter.write(
            `({ ${this.mangleName(type.name)} __v = ${inner}; HZ_GET_UNION_TAG(__v, ${expr.index}, "${escapeStringForC(expectedName)[0]}", ${tagNameFn}); })`
          );
        } else {
          outWriter.write(
            `((${this.emitExpr(expr.expr).out.get()}).as_tag_${expr.index})`
          );
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.UnionToUnionCastExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);
        // The target may be named through an alias (`type TextStyleOp = A | B`
        // from another module); the cast needs the union itself.
        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, expr.type)
        );
        const union = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          union.variant === Lowered.ENode.UntaggedUnionDatatype ||
            union.variant === Lowered.ENode.TaggedUnionDatatype
        );

        const source = this.resolveUnion(expr.tagMapping.from);
        const mapped = [...expr.tagMapping.mapping];
        const isIdentity =
          source.optimizeAsRawPointer !== null &&
          union.optimizeAsRawPointer !== null &&
          mapped.length === source.members.length &&
          mapped.length === union.members.length &&
          mapped.every(([from, to]) => from === to);

        if (isIdentity) {
          // The same two members, so the same pointer means the same value.
          outWriter.write(exprWriter.out.get());
        } else if (source.optimizeAsRawPointer) {
          // A bare-pointer source has no tag, so HZ_ASSERT_UNION_SET cannot
          // check it. A refinement can only have dropped one of its two
          // members, and which one is a NULL check.
          const inner = exprWriter.out.get();
          const mappingName = makeUnionMappingName(
            expr.tagMapping.from,
            expr.tagMapping.to
          );
          const pointerIndex = rawPointerMemberIndex(source);
          const keepsPointer = expr.tagMapping.mapping.has(pointerIndex);
          const keepsNull = expr.tagMapping.mapping.has(
            pointerIndex === 0 ? 1 : 0
          );
          if (expr.needsRefinementAssertion && !(keepsPointer && keepsNull)) {
            const kept = keepsPointer ? pointerIndex : 1 - pointerIndex;
            const expected = escapeStringForC(
              this.unionVariantPrettyName(source, kept)
            )[0];
            const found = escapeStringForC(
              this.unionVariantPrettyName(source, 1 - kept)
            )[0];
            outWriter.write(
              `(__extension__({ __typeof__(${inner}) __hz_tmp = (${inner}); if (!(__hz_tmp ${keepsPointer ? "!=" : "=="} NULL)) hzstd_panic_fmt("Haze runtime assertion failed: union refinement invalidated - expected active variant '%s' from previous refinement, but found active variant '%s' at access site", "${expected}", "${found}"); ${mappingName}(__hz_tmp); }))`
            );
          } else {
            outWriter.write(`(${mappingName}(${inner}))`);
          }
        } else {
          const mappingName = makeUnionMappingName(
            expr.tagMapping.from,
            expr.tagMapping.to
          );
          if (expr.needsRefinementAssertion) {
            const validTags = [...expr.tagMapping.mapping.keys()];
            const condition = validTags
              .map((t) => `__hz_tmp.tag == ${t}`)
              .join(" || ");
            const srcTypeUse = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, expr.tagMapping.from)
            );
            const srcUnion = this.lr.typeDefNodes.get(srcTypeUse.type);
            assert(
              srcUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
                srcUnion.variant === Lowered.ENode.TaggedUnionDatatype
            );
            const tagNameFn = this.ensureUnionTagNameFunction(srcTypeUse.type);
            const validSetStr = validTags
              .map((t) => this.unionVariantPrettyName(srcUnion, t))
              .join(" | ");
            outWriter.write(
              `HZ_ASSERT_UNION_SET(${this.emitExpr(expr.expr).out.get()}, (${condition}), ${mappingName}, "${validSetStr}", ${tagNameFn})`
            );
          } else {
            outWriter.write(
              `(${mappingName}(${this.emitExpr(expr.expr).out.get()}))`
            );
          }
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.UnionTagCheckExpr: {
        const exprWriter = this.emitExpr(expr.expr);
        tempWriter.write(exprWriter.temp);
        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.expr).type)
        );
        const union = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          union.variant === Lowered.ENode.UntaggedUnionDatatype ||
            union.variant === Lowered.ENode.TaggedUnionDatatype
        );

        const operator = expr.invertCheck ? "!=" : "==";
        if (union.optimizeAsRawPointer) {
          assert(expr.optimizeExprToNullptr);
          outWriter.write(
            `((${this.emitExpr(expr.expr).out.get()}) ${operator} NULL)`
          );
        } else if (expr.tags.length === 1) {
          outWriter.write(
            `((${this.emitExpr(expr.expr).out.get()}).tag ${operator} ${expr.tags[0]})`
          );
        } else {
          const exprType = this.lr.typeUseNodes.get(expr.type);
          outWriter.write(
            `({ ${this.mangleName(exprType.name)} __value = ${this.emitExpr(
              expr.expr
            ).out.get()}; ${expr.tags
              .map((t) => `__value.tag ${operator} ${t}`)
              .join(expr.invertCheck ? " && " : " || ")}; })`
          );
        }
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.UnaryExpr:
        switch (expr.operation) {
          case EUnaryOperation.Minus:
          case EUnaryOperation.Plus:
          case EUnaryOperation.Negate: {
            const writer = this.emitExpr(expr.expr);
            tempWriter.write(writer.temp);
            outWriter.write(
              "(" +
                UnaryOperationToString(expr.operation) +
                "(" +
                writer.out.get() +
                "))"
            );
            break;
          }
          default:
            assert(false);
        }
        return { out: outWriter, temp: tempWriter };

      case Lowered.ENode.BinaryExpr:
        switch (expr.operation) {
          case EBinaryOperation.Multiply:
          case EBinaryOperation.Divide:
          case EBinaryOperation.Modulo:
          case EBinaryOperation.Add:
          case EBinaryOperation.Subtract: {
            const leftWriter = this.emitExpr(expr.left);
            const rightWriter = this.emitExpr(expr.right);
            tempWriter.write(leftWriter.temp);
            tempWriter.write(rightWriter.temp);

            const left = this.lr.exprNodes.get(expr.left);
            const leftType = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, left.type)
            );
            const leftTypeDef = this.lr.typeDefNodes.get(leftType.type);
            const right = this.lr.exprNodes.get(expr.right);
            const rightType = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, right.type)
            );
            const rightTypeDef = this.lr.typeDefNodes.get(rightType.type);
            assert(
              leftTypeDef.variant === Lowered.ENode.PrimitiveDatatype &&
                rightTypeDef.variant === Lowered.ENode.PrimitiveDatatype &&
                leftTypeDef.primitive === rightTypeDef.primitive
            );
            if (Conversion.isInteger(leftTypeDef.primitive)) {
              const functionName = this.makeCheckedBinaryArithmeticFunction(
                expr.left,
                expr.right,
                expr.plainResultType,
                expr.operation
              );
              outWriter.write(
                functionName +
                  "(" +
                  leftWriter.out.get() +
                  ", " +
                  rightWriter.out.get() +
                  ")"
              );
            } else {
              outWriter.write(
                "(" +
                  leftWriter.out.get() +
                  " " +
                  BinaryOperationToString(expr.operation) +
                  " " +
                  rightWriter.out.get() +
                  ")"
              );
            }
            break;
          }

          case EBinaryOperation.LessEqual:
          case EBinaryOperation.LessThan:
          case EBinaryOperation.GreaterEqual:
          case EBinaryOperation.GreaterThan: {
            const leftWriter = this.emitExpr(expr.left);
            const rightWriter = this.emitExpr(expr.right);
            tempWriter.write(leftWriter.temp);
            tempWriter.write(rightWriter.temp);

            const leftType = this.lr.typeDefNodes.get(
              this.lr.typeUseNodes.get(
                Lowered.resolveAlias(
                  this.lr,
                  this.lr.exprNodes.get(expr.left).type
                )
              ).type
            );
            const rightType = this.lr.typeDefNodes.get(
              this.lr.typeUseNodes.get(
                Lowered.resolveAlias(
                  this.lr,
                  this.lr.exprNodes.get(expr.right).type
                )
              ).type
            );

            let left = leftWriter.out.get();
            let right = rightWriter.out.get();
            // References compare by identity (the machine pointer); a stackref
            // contributes its `.ptr` only -- its generation is not identity.
            const leftUse = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.left).type)
            );
            const rightUse = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.right).type)
            );
            if (leftUse.stackref) {
              left = `((${leftWriter.out.get()}).ptr)`;
            }
            if (rightUse.stackref) {
              right = `((${rightWriter.out.get()}).ptr)`;
            }
            if (leftUse.stackref !== rightUse.stackref) {
              left = `((void*)${left})`;
              right = `((void*)${right})`;
            }
            if (
              leftType.variant === Lowered.ENode.PrimitiveDatatype &&
              rightType.variant === Lowered.ENode.PrimitiveDatatype &&
              Conversion.isInteger(leftType.primitive) &&
              Conversion.isInteger(rightType.primitive)
            ) {
              const leftSigned = Conversion.isSignedInteger(leftType.primitive);
              const rightSigned = Conversion.isSignedInteger(
                rightType.primitive
              );

              const plan: IntComparisonPlan = {
                leftBits: Conversion.getIntegerBits(leftType.primitive),
                rightBits: Conversion.getIntegerBits(rightType.primitive),
                leftUnsigned: !leftSigned,
                rightUnsigned: !rightSigned,
              };

              outWriter.write(
                emitIntCompare(left, right, plan, expr.operation)
              );
              break;
            }

            outWriter.write(
              "(" +
                leftWriter.out.get() +
                " " +
                BinaryOperationToString(expr.operation) +
                " " +
                rightWriter.out.get() +
                ")"
            );
            break;
          }

          case EBinaryOperation.Equal:
          case EBinaryOperation.NotEqual: {
            const leftWriter = this.emitExpr(expr.left);
            const rightWriter = this.emitExpr(expr.right);
            tempWriter.write(leftWriter.temp);
            tempWriter.write(rightWriter.temp);

            const leftType = this.lr.typeDefNodes.get(
              this.lr.typeUseNodes.get(
                Lowered.resolveAlias(
                  this.lr,
                  this.lr.exprNodes.get(expr.left).type
                )
              ).type
            );
            const rightType = this.lr.typeDefNodes.get(
              this.lr.typeUseNodes.get(
                Lowered.resolveAlias(
                  this.lr,
                  this.lr.exprNodes.get(expr.right).type
                )
              ).type
            );

            let left = leftWriter.out.get();
            let right = rightWriter.out.get();
            // References compare by identity (the machine pointer); a stackref
            // contributes its `.ptr` only -- its generation is not identity.
            const leftUse = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.left).type)
            );
            const rightUse = this.lr.typeUseNodes.get(
              Lowered.resolveAlias(this.lr, this.lr.exprNodes.get(expr.right).type)
            );
            if (leftUse.stackref) {
              left = `((${leftWriter.out.get()}).ptr)`;
            }
            if (rightUse.stackref) {
              right = `((${rightWriter.out.get()}).ptr)`;
            }
            if (leftUse.stackref !== rightUse.stackref) {
              left = `((void*)${left})`;
              right = `((void*)${right})`;
            }
            // A callable is compared as the pair it actually is: WHICH function,
            // and WHICH captured environment. Two closures built from the same
            // lambda are equal only when they share an env block -- so a handler
            // rebuilt on every render never equals last render's, while one
            // built once and handed around does. A stackref callable carries a
            // checked reference rather than a bare pointer, so only the address
            // it guards takes part (its generation is a fact about time, not
            // about which environment this is).
            if (
              leftType.variant === Lowered.ENode.CallableDatatype &&
              rightType.variant === Lowered.ENode.CallableDatatype
            ) {
              const envOf = (operand: string, isStackref: boolean) =>
                isStackref
                  ? `((void*)(${operand}).env.ptr)`
                  : `((void*)(${operand}).env)`;
              const equal =
                `(((void*)(${left}).fn) == ((void*)(${right}).fn) && ` +
                `${envOf(left, !!leftUse.stackref)} == ${envOf(
                  right,
                  !!rightUse.stackref
                )})`;
              outWriter.write(
                expr.operation === EBinaryOperation.Equal
                  ? equal
                  : `(!${equal})`
              );
              break;
            }

            if (
              leftType.variant === Lowered.ENode.PrimitiveDatatype &&
              rightType.variant === Lowered.ENode.PrimitiveDatatype &&
              Conversion.isInteger(leftType.primitive) &&
              Conversion.isInteger(rightType.primitive)
            ) {
              const leftSigned = Conversion.isSignedInteger(leftType.primitive);
              const rightSigned = Conversion.isSignedInteger(
                rightType.primitive
              );

              const plan: IntComparisonPlan = {
                leftBits: Conversion.getIntegerBits(leftType.primitive),
                rightBits: Conversion.getIntegerBits(rightType.primitive),
                leftUnsigned: !leftSigned,
                rightUnsigned: !rightSigned,
              };

              outWriter.write(
                emitIntCompare(left, right, plan, expr.operation)
              );
              break;
            }

            outWriter.write(
              "(" +
                left +
                " " +
                BinaryOperationToString(expr.operation) +
                " " +
                right +
                ")"
            );
            break;
          }

          case EBinaryOperation.BoolAnd:
          case EBinaryOperation.BoolOr: {
            const leftWriter = this.emitExpr(expr.left);
            const rightWriter = this.emitExpr(expr.right);
            tempWriter.write(leftWriter.temp);
            tempWriter.write(rightWriter.temp);
            outWriter.write(
              "(" +
                leftWriter.out.get() +
                " " +
                BinaryOperationToString(expr.operation) +
                " " +
                rightWriter.out.get() +
                ")"
            );
            break;
          }

          case EBinaryOperation.BitwiseOr: {
            const leftWriter = this.emitExpr(expr.left);
            const rightWriter = this.emitExpr(expr.right);
            tempWriter.write(leftWriter.temp);
            tempWriter.write(rightWriter.temp);
            outWriter.write(
              "(" +
                leftWriter.out.get() +
                " " +
                BinaryOperationToString(expr.operation) +
                " " +
                rightWriter.out.get() +
                ")"
            );
            break;
          }

          default:
            assert(false);
        }
        return { out: outWriter, temp: tempWriter };

      case Lowered.ENode.CallableExpr: {
        let env = "NULL";
        if (expr.envValue?.type === "method") {
          assert(expr.envType?.type === "method");
          const thisTypeUse = this.lr.typeUseNodes.get(
            Lowered.resolveAlias(this.lr, expr.envType.thisExprType)
          );
          if (expr.envValue.thisStackref !== null) {
            // Plain method bound on a stackref receiver -> stackref callable:
            // env is the receiver's witness, checked at every invocation.
            const sref = this.emitExpr(expr.envValue.thisStackref);
            tempWriter.write(sref.temp);
            const func = this.lr.functionNodes.get(expr.function);
            outWriter.write(
              `((${this.mangleTypeUse(expr.type)}) { .fn = (void*)${this.mangleName(func.name)}, .env = ${sref.out.get()} })`
            );
            return { out: outWriter, temp: tempWriter };
          }
          const thisExpr = this.emitExpr(expr.envValue.thisExpr);
          tempWriter.write(thisExpr.temp);
          if (thisTypeUse.stackref) {
            // `stackref fn` bound: keep a heap copy of the stackref as env.
            env = `HZSTD_HOIST(hzstd_stackref_t, ${thisExpr.out.get()})`;
          } else if (thisTypeUse.pointer) {
            // The pointer itself is the env: no allocation.
            env = `(void*)(${thisExpr.out.get()})`;
          } else {
            env = `HZSTD_ENV_BLOCK_FOR_THIS_PTR(${thisExpr.out.get()})`;
          }
        } else if (
          expr.envValue?.type === "lambda" &&
          expr.envValue.captures.length > 0
        ) {
          assert(expr.envType?.type === "lambda");
          const envStruct = this.closureEnvStructNameFor(expr.function);
          if (expr.stackEnv) {
            // The callee provably never retains this closure (`immediate`
            // or inferred non-escaping parameter): the env is a temp of the
            // enclosing statement, which outlives the call. No allocation.
            const envVar = `__hz_senv_${this.stackEnvCounter++}`;
            tempWriter.writeLine(`${envStruct} ${envVar};`);
            expr.envValue.captures.forEach((c, i) => {
              const e = this.emitExpr(c);
              tempWriter.write(e.temp);
              tempWriter.writeLine(`${envVar}.c${i} = ${e.out.get()};`);
            });
            env = `(void*)&${envVar}`;
          } else {
            // One allocation for the whole env; by-value captures are copied
            // straight into their field (no per-capture heap cell).
            const setters = expr.envValue.captures.map((c, i) => {
              const e = this.emitExpr(c);
              tempWriter.write(e.temp);
              return `env->c${i} = ${e.out.get()};`;
            });
            // Pinned to the lambda's own line (and the enclosing statement's
            // line restored afterwards) -- see lineDirective. Without this, a
            // lambda that is the Nth argument of a big multi-line call had its
            // env allocation attributed to `statement line + N-ish` by the
            // line table: a line that is usually a comment, a closing paren or
            // an unrelated statement, and that no amount of searching the
            // generated C can explain.
            const pinLine =
              this.lr.sr.cc.config.includeSourceloc && expr.sourceloc
                ? this.lineDirective(expr.sourceloc)
                : "";
            const restoreLine =
              pinLine !== "" && this.currentStatementSourceloc !== null
                ? this.lineDirective(this.currentStatementSourceloc)
                : "";
            env = `({ ${pinLine}${envStruct}* env = hzstd_heap_allocate(sizeof(${envStruct}), "Closure env"); ${setters.join(" ")} (void*)env; ${restoreLine}})`;
          }
        }
        const func = this.lr.functionNodes.get(expr.function);
        outWriter.write(
          `((${this.mangleTypeUse(
            expr.type
          )}) { .fn = ${this.mangleName(func.name)}, .env = ${env} })`
        );
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.AddressOfExpr: {
        // expr.expr is guaranteed addressable here: Lower.ts's handling of
        // Semantic.ENode.AddressOfExpr hoists a refinement-checked union
        // unwrap (which evaluates to a plain value, not an lvalue -- see
        // that case above) into a real statement-scoped temp var before
        // ever constructing this node, specifically so plain `&` is always
        // safe here.
        const e = this.emitExpr(expr.expr);
        tempWriter.write(e.temp);
        outWriter.write("&" + e.out.get());
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.DereferenceExpr: {
        const e = this.emitExpr(expr.expr);
        tempWriter.write(e.temp);
        // Parenthesised: `(*this).x`, not `*this.x`.
        outWriter.write("(*" + e.out.get() + ")");
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.SizeofExpr: {
        const e = this.emitExpr(expr.value);
        tempWriter.write(e.temp);
        outWriter.write("sizeof(" + e.out.get() + ")");
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.AlignofExpr: {
        const e = this.emitExpr(expr.value);
        tempWriter.write(e.temp);
        outWriter.write("alignof(" + e.out.get() + ")");
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.AtomicOpExpr: {
        // The place is `_Atomic` (C11), so these are sequentially consistent
        // (docs/async-decisions.md S5-6). Its address is taken once.
        const target = this.emitExpr(expr.target);
        tempWriter.write(target.temp);
        const targetExpr = this.lr.exprNodes.get(expr.target);
        const plainType = this.mangleTypeUse(targetExpr.type);
        const place = `__typeof__(&(${target.out.get()})) __hz_atomic = &(${target.out.get()});`;
        const op = expr.op;
        if (op.kind === "exchange") {
          const value = this.emitExpr(op.value);
          tempWriter.write(value.temp);
          outWriter.write(
            `({ ${place} ${plainType} __hz_value = ${value.out.get()}; atomic_exchange(__hz_atomic, __hz_value); })`
          );
          return { out: outWriter, temp: tempWriter };
        }
        if (op.kind === "compareExchange") {
          const expected = this.emitExpr(op.expected);
          const desired = this.emitExpr(op.desired);
          tempWriter.write(expected.temp);
          tempWriter.write(desired.temp);
          outWriter.write(
            `({ ${place} ${plainType} __hz_expected = ${expected.out.get()}; ${plainType} __hz_desired = ${desired.out.get()}; atomic_compare_exchange_strong(__hz_atomic, &__hz_expected, __hz_desired); })`
          );
          return { out: outWriter, temp: tempWriter };
        }
        // A read-modify-write is a compare-and-swap loop, so the arithmetic
        // is Haze's own (overflow checked), exactly as `x = x + v` computes it.
        const value = this.emitExpr(op.value);
        tempWriter.write(value.temp);
        const typeDef = this.lr.typeDefNodes.get(
          this.lr.typeUseNodes.get(
            Lowered.resolveAlias(this.lr, targetExpr.type)
          ).type
        );
        assert(typeDef.variant === Lowered.ENode.PrimitiveDatatype);
        const next = Conversion.isInteger(typeDef.primitive)
          ? `${this.makeCheckedBinaryArithmeticFunction(expr.target, op.value, this.lr.typeUseNodes.get(Lowered.resolveAlias(this.lr, targetExpr.type)).type, op.operation)}(__hz_old, __hz_value)`
          : `(__hz_old ${BinaryOperationToString(op.operation)} __hz_value)`;
        outWriter.write(
          `({ ${place} ${plainType} __hz_value = ${value.out.get()}; ${plainType} __hz_old = atomic_load(__hz_atomic); ${plainType} __hz_new; do { __hz_new = ${next}; } while (!atomic_compare_exchange_weak(__hz_atomic, &__hz_old, __hz_new)); ${op.returnOld ? "__hz_old" : "__hz_new"}; })`
        );
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.ExprAssignmentExpr: {
        const target = this.emitExpr(expr.target);
        const value = this.emitExpr(expr.value);
        tempWriter.write(target.temp);
        tempWriter.write(value.temp);

        const targetExpr = this.lr.exprNodes.get(expr.target);
        const typeUse = this.lr.typeUseNodes.get(
          Lowered.resolveAlias(this.lr, targetExpr.type)
        );
        const typeDef = this.lr.typeDefNodes.get(typeUse.type);

        if (
          typeDef.variant === Lowered.ENode.PrimitiveDatatype ||
          typeDef.variant === Lowered.ENode.FunctionDatatype ||
          typeDef.variant === Lowered.ENode.CallableDatatype ||
          typeDef.variant === Lowered.ENode.ReactiveDatatype ||
          typeDef.variant === Lowered.ENode.LiteralDatatype ||
          typeDef.variant === Lowered.ENode.ComputedDatatype ||
          typeDef.variant === Lowered.ENode.EnumDatatype ||
          typeDef.variant === Lowered.ENode.PointerDatatype
        ) {
          outWriter.write(
            "(" + target.out.get() + " = " + value.out.get() + ")"
          );
        } else if (
          typeDef.variant === Lowered.ENode.StructDatatype ||
          typeDef.variant === Lowered.ENode.DynamicArrayDatatype ||
          // A fixed array is a C struct ({ T data[N]; }): assigned, copied.
          typeDef.variant === Lowered.ENode.FixedArrayDatatype
        ) {
          if (expr.assignRefTarget) {
            outWriter.write(
              "(*" + target.out.get() + " = " + value.out.get() + ")"
            );
          } else {
            outWriter.write(
              "(" + target.out.get() + " = " + value.out.get() + ")"
            );
          }
        } else if (
          typeDef.variant === Lowered.ENode.UntaggedUnionDatatype ||
          typeDef.variant === Lowered.ENode.TaggedUnionDatatype
        ) {
          if (expr.assignRefTarget) {
            outWriter.write(
              "(*" + target.out.get() + " = " + value.out.get() + ")"
            );
          } else {
            outWriter.write(
              "(" + target.out.get() + " = " + value.out.get() + ")"
            );
          }
        } else {
          assert(false);
        }

        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.ArrayLiteralExpr: {
        const values = expr.values.map((v) => {
          const e = this.emitExpr(v);
          tempWriter.write(e.temp);
          return e.out;
        });

        const typeUse = this.lr.typeUseNodes.get(expr.type);
        const typeDef = this.lr.typeDefNodes.get(typeUse.type);
        if (typeDef.variant === Lowered.ENode.FixedArrayDatatype) {
          outWriter.write(
            `(${this.mangleTypeUse(expr.type)}){ .data = {${values
              .map((v) => v.get())
              .join(", ")}} }`
          );
        } else if (typeDef.variant === Lowered.ENode.DynamicArrayDatatype) {
          assert(false, "should have been transpiled away");
        } else {
          assert(false);
        }

        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.StringSubscriptExpr: {
        const e = this.emitExpr(expr.expr);
        tempWriter.write(e.temp);
        const index = this.emitExpr(expr.index);

        const typeUse = this.lr.typeUseNodes.get(
          this.lr.exprNodes.get(expr.expr).type
        );
        const typeDef = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          typeDef.variant === Lowered.ENode.PrimitiveDatatype &&
            typeDef.primitive === EPrimitive.str
        );

        tempWriter.write(index.temp);
        outWriter.write(
          `hzstd_text_byte(${e.out.get()}, ${index.out.get()})`
        );
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.ArraySubscriptExpr: {
        const e = this.emitExpr(expr.expr);
        tempWriter.write(e.temp);
        const index = this.emitExpr(expr.index);

        const typeUse = this.lr.typeUseNodes.get(
          this.lr.exprNodes.get(expr.expr).type
        );
        const typeDef = this.lr.typeDefNodes.get(typeUse.type);
        assert(
          typeDef.variant === Lowered.ENode.FixedArrayDatatype ||
            typeDef.variant === Lowered.ENode.DynamicArrayDatatype
        );

        const elementType = this.lr.typeUseNodes.get(typeDef.datatype);

        if (typeDef.variant === Lowered.ENode.FixedArrayDatatype) {
          tempWriter.write(index.temp);
          outWriter.write(
            `HZSTD_ARRAY_GET(${e.out.get()}, ${index.out.get()}, ${typeDef.length})`
          );
          return { out: outWriter, temp: tempWriter };
        }
        if (typeDef.variant === Lowered.ENode.DynamicArrayDatatype) {
          tempWriter.write(index.temp);
          outWriter.write(
            `HZSTD_DYNAMIC_ARRAY_GET(${e.out.get()}, ${this.mangleName(
              elementType.name
            )}, ${index.out.get()})`
          );
          return { out: outWriter, temp: tempWriter };
        }
        assert(false);
        throw new Error();
      }

      case Lowered.ENode.ArraySliceExpr: {
        const e = this.emitExpr(expr.expr);
        const sliceType = this.lr.typeUseNodes.get(expr.type);
        const arrayExpr = this.lr.exprNodes.get(expr.expr);
        const arrayExprType = this.lr.typeUseNodes.get(arrayExpr.type);
        const arrayExprTypeDef = this.lr.typeDefNodes.get(arrayExprType.type);
        assert(arrayExpr.variant !== Lowered.ENode.ArrayLiteralExpr);
        assert(arrayExprTypeDef.variant === Lowered.ENode.FixedArrayDatatype);

        tempWriter.write(e.temp);
        const startIndex = this.emitExpr(expr.start);
        const endIndex = this.emitExpr(expr.end);
        tempWriter.write(startIndex.temp);
        tempWriter.write(endIndex.temp);

        const array = e.out.get();
        outWriter.write(
          `(${this.mangleTypeUse(
            sliceType
          )}){ .data=(${array}).data + ${startIndex.out.get()}, .length=(${endIndex.out.get()} - ${startIndex.out.get()}) }`
        );
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.DatatypeAsValueExpr: {
        outWriter.write(this.mangleTypeUse(expr.type));
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.StringConstructExpr: {
        const data = this.emitExpr(expr.value.data);
        tempWriter.write(data.temp);

        const length = this.emitExpr(expr.value.length);
        tempWriter.write(length.temp);

        // outWriter.write(
        //   `(hzstd_str_t){ .data=(hzstd_ccstr_t)${data.out.get()}, .length=${length.out.get()} }`
        // );
        outWriter.write(`HZSTD_STRING(${data.out.get()}, ${length.out.get()})`);
        return { out: outWriter, temp: tempWriter };
      }

      case Lowered.ENode.LiteralExpr: {
        function stringifyWithDecimal(num: number) {
          // toString() prints -0 as "0": the literal -0.0 would lose its sign.
          if (Object.is(num, -0)) {
            return "-0.0";
          }
          // Its exponent form ("1e+21", "1e-7") is a valid C literal as it
          // is; ".0" after it would not be.
          const s = num.toString();
          return s.includes(".") || s.includes("e") ? s : s + ".0";
        }

        if (expr.literal.type === EPrimitive.cstr) {
          outWriter.write(
            `(hzstd_cstr_t)(${JSON.stringify(expr.literal.value)})`
          );
        } else if (expr.literal.type === EPrimitive.ccstr) {
          outWriter.write(
            `(hzstd_ccstr_t)(${JSON.stringify(expr.literal.value)})`
          );
        } else if (expr.literal.type === EPrimitive.str) {
          const [value, length] = escapeStringForC(expr.literal.value);
          outWriter.write(`HZSTD_STRING("${value}", ${length})`);
        } else if (expr.literal.type === EPrimitive.bool) {
          outWriter.write(
            `(${this.primitiveToC(expr.literal.type)})(${expr.literal.value ? "1" : "0"})`
          );
        } else if (expr.literal.type === EPrimitive.null) {
          outWriter.write("(hzstd_null_t){}");
        } else if (expr.literal.type === EPrimitive.none) {
          outWriter.write("(hzstd_none_t){}");
        } else if (expr.literal.type === EPrimitive.Regex) {
          assert(expr.literal.id !== null);
          const ns = getModuleGlobalNamespaceName(
            this.config.name,
            this.config.version,
            this.config.id
          );
          outWriter.write(
            `(hzstd_regex_t){ .blob = &__hz_${ns}_regex_table[${expr.literal.id}] }`
          );
        } else if (expr.literal.type === EPrimitive.f32) {
          outWriter.write(
            `(${this.primitiveToC(expr.literal.type)})(${stringifyWithDecimal(
              expr.literal.value
            )}f)`
          );
        } else if (
          expr.literal.type === EPrimitive.f64 ||
          expr.literal.type === EPrimitive.real
        ) {
          outWriter.write(
            `(${this.primitiveToC(expr.literal.type)})(${stringifyWithDecimal(expr.literal.value)})`
          );
        } else if (expr.literal.type === "enum") {
          const enumTypeId = lowerTypeDef(this.lr, expr.literal.enumType);
          const enumType = this.lr.typeDefNodes.get(enumTypeId);
          assert(enumType.variant === Lowered.ENode.EnumDatatype);
          const value = enumType.values.find((v) => {
            assert(expr.literal.type === "enum");
            return v.originalName === expr.literal.valueName;
          });
          assert(value);
          outWriter.write(`(${this.mangleName(value.loweredName)})`);
        } else {
          let postfix = "";
          switch (expr.literal.type) {
            case EPrimitive.i8:
            case EPrimitive.i16:
              postfix = "";
              break;

            case EPrimitive.i32:
              postfix = "L";
              break;

            case EPrimitive.i64:
            case EPrimitive.int:
              postfix = "LL";
              break;

            case EPrimitive.u8:
            case EPrimitive.u16:
              postfix = "U";
              break;

            case EPrimitive.u32:
              postfix = "UL";
              break;

            case EPrimitive.u64:
            case EPrimitive.usize:
              postfix = "ULL";
              break;

            default:
              assert(false);
              break;
          }
          let value = expr.literal.value.toString() + postfix;
          if (expr.literal.value === -2147483648n) {
            value = "INT_MIN";
          }
          if (expr.literal.value === -9223372036854775808n) {
            value = "LLONG_MIN";
          }
          outWriter.write(
            `(${this.primitiveToC(expr.literal.type)})(${value})`
          );
        }
        return { out: outWriter, temp: tempWriter };
      }

      default:
        assert(
          false,
          "All cases handled: " + Lowered.ENode[(expr as any).variant]
        );
    }
  }
}

type IntComparisonPlan = {
  leftUnsigned: boolean;
  rightUnsigned: boolean;
  leftBits: number;
  rightBits: number;
};

function cIntType(bits: number, signed: boolean): string {
  if (signed) {
    switch (bits) {
      case 8:
        return "hzstd_i8_t";
      case 16:
        return "hzstd_i16_t";
      case 32:
        return "hzstd_i32_t";
      case 64:
        return "hzstd_i64_t";
      default:
        throw new Error("invalid signed bit width");
    }
  }
  switch (bits) {
    case 8:
      return "hzstd_u8_t";
    case 16:
      return "hzstd_u16_t";
    case 32:
      return "hzstd_u32_t";
    case 64:
      return "hzstd_u64_t";
    default:
      throw new Error("invalid unsigned bit width");
  }
}

// Emits a cast only if EITHER bit width or signedness differ
function maybeCast(
  expr: string,
  fromBits: number,
  fromSigned: boolean,
  toBits: number,
  toSigned: boolean
): string {
  if (fromBits === toBits && fromSigned === toSigned) {
    return expr;
  }
  return `((${cIntType(toBits, toSigned)})(${expr}))`;
}

function nextSignedWidth(bits: number): number {
  if (bits <= 8) {
    return 16;
  }
  if (bits <= 16) {
    return 32;
  }
  if (bits <= 32) {
    return 64;
  }
  return 64;
}

function negResultForEquality(op: EBinaryOperation): string {
  return op === EBinaryOperation.NotEqual ? "1" : "0";
}

function negResultForOrdering(
  op: EBinaryOperation,
  signedIsLeft: boolean
): string {
  // signed < 0 case
  if (signedIsLeft) {
    if (op === EBinaryOperation.LessThan) {
      return "1";
    }
    if (op === EBinaryOperation.LessEqual) {
      return "1";
    }
    if (op === EBinaryOperation.GreaterThan) {
      return "0";
    }
    if (op === EBinaryOperation.GreaterEqual) {
      return "0";
    }
  } else {
    // unsigned vs signed < 0
    if (op === EBinaryOperation.LessThan) {
      return "0";
    }
    if (op === EBinaryOperation.LessEqual) {
      return "0";
    }
    if (op === EBinaryOperation.GreaterThan) {
      return "1";
    }
    if (op === EBinaryOperation.GreaterEqual) {
      return "1";
    }
  }

  // equality handled elsewhere
  throw new Error("not an ordering op");
}

// Core comparison emitter
export function emitIntCompare(
  lhs: string,
  rhs: string,
  p: {
    leftUnsigned: boolean;
    rightUnsigned: boolean;
    leftBits: number;
    rightBits: number;
  },
  operation: EBinaryOperation
): string {
  const op = BinaryOperationToString(operation);

  const leftSigned = !p.leftUnsigned;
  const rightSigned = !p.rightUnsigned;
  const maxBits = Math.max(p.leftBits, p.rightBits);

  // ------------------------------------------------------------
  // signed / signed
  // ------------------------------------------------------------
  if (leftSigned && rightSigned) {
    const l = maybeCast(lhs, p.leftBits, true, maxBits, true);
    const r = maybeCast(rhs, p.rightBits, true, maxBits, true);
    return `((${l}) ${op} (${r}))`;
  }

  // ------------------------------------------------------------
  // unsigned / unsigned
  // ------------------------------------------------------------
  if (!(leftSigned || rightSigned)) {
    const l = maybeCast(lhs, p.leftBits, false, maxBits, false);
    const r = maybeCast(rhs, p.rightBits, false, maxBits, false);
    return `((${l}) ${op} (${r}))`;
  }

  // ------------------------------------------------------------
  // mixed signedness (ℤ semantics)
  //
  // signed < 0 => fixed result
  // otherwise widen BOTH to unsigned(maxBits) and compare
  // ------------------------------------------------------------

  const wideBits = nextSignedWidth(maxBits);
  const wideType = cIntType(wideBits, false);

  const lWide = `((${wideType})(${lhs}))`;
  const rWide = `((${wideType})(${rhs}))`;

  // signed (left) vs unsigned (right)
  if (leftSigned && !rightSigned) {
    if (
      operation === EBinaryOperation.Equal ||
      operation === EBinaryOperation.NotEqual
    ) {
      return `((${lhs}) < 0 ? ${negResultForEquality(operation)} : (${lWide} ${op} ${rWide}))`;
    }

    return `((${lhs}) < 0 ? ${negResultForOrdering(operation, true)} : (${lWide} ${op} ${rWide}))`;
  }

  // unsigned (left) vs signed (right)
  if (!leftSigned && rightSigned) {
    if (
      operation === EBinaryOperation.Equal ||
      operation === EBinaryOperation.NotEqual
    ) {
      return `((${rhs}) < 0 ? ${negResultForEquality(operation)} : (${lWide} ${op} ${rWide}))`;
    }

    return `((${rhs}) < 0 ? ${negResultForOrdering(operation, false)} : (${lWide} ${op} ${rWide}))`;
  }

  throw new Error("unreachable");
}

export function generateCode(
  config: ModuleConfig,
  moduleDir: string,
  buildDirName: string,
  allModules: [string, string, string][],
  lr: Lowered.Module
): string {
  const gen = new CodeGenerator(
    config,
    moduleDir,
    buildDirName,
    allModules,
    lr
  );
  gen.generate();
  return gen.writeString();
}
