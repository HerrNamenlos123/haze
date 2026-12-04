import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { parse } from "@ltd/j-toml";
import { getCurrentPlatform } from "../ModuleCompiler/ModuleCompiler";
import { isSubsystemFlag } from "../ModuleCompiler/WindowsAppManifest";
import type { Collect } from "../SymbolCollection/SymbolCollection";
import { assert, GeneralError } from "./Errors";
import { type Arch, detectHost, Platform } from "./HostPlatform";

export enum ModuleType {
  Library = 0,
  Executable = 1,
}

/** The machine Haze runs on and compiles for; unsupported hosts stop here (HostPlatform.ts). */
export const HOST = detectHost(process.platform, process.arch);
export const PLATFORM: Platform = HOST.platform;
export const ARCH: Arch = HOST.arch;

// `path` is null when the dependency is declared without one, which means
// "resolve it from the standard library by name" (see ProjectCompiler).
export type ModuleDependency = { name: string; path: string | null };

const MODULE_ID_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// 8 chars from a 62-symbol alphabet, ~48 bits -- matches
// `R&D/Hot Reload & Module Identity.md`. Not cryptographic; a module id
// only needs to be practically collision-free, not attacker-resistant, so
// the minor modulo bias from `byte % 62` (256 isn't a multiple of 62) is a
// non-issue at this scale.
export function generateModuleId(): string {
  const bytes = randomBytes(8);
  let id = "";
  for (let i = 0; i < 8; i++) {
    id += MODULE_ID_ALPHABET[bytes[i] % MODULE_ID_ALPHABET.length];
  }
  return id;
}

/** A valid module id that depends only on `configPath`. */
export function moduleIdFromPath(configPath: string): string {
  const digest = createHash("sha256").update(configPath).digest();
  let id = "";
  for (let i = 0; i < 8; i++) {
    id += MODULE_ID_ALPHABET[digest[i] % MODULE_ID_ALPHABET.length];
  }
  return id;
}

export type ScriptDef = {
  name: string;
  command: string;
  depends: string[] | null;
};

export class PlatformStrings {
  private all = new Set<string>();
  private win32 = new Set<string>();
  private linux = new Set<string>();

  constructor(values?: { all: string[]; win32: string[]; linux: string[] }) {
    if (values) {
      this.all = new Set(values.all);
      this.win32 = new Set(values.win32);
      this.linux = new Set(values.linux);
    }
  }

  combineForPlatform() {
    const result = this.getAll();
    if (PLATFORM === Platform.Win32) {
      result.push(...this.win32);
    }
    if (PLATFORM === Platform.Linux) {
      result.push(...this.linux);
    }
    return result;
  }

  getAll() {
    return [...this.all];
  }

  getWin32() {
    return [...this.win32];
  }

  getLinux() {
    return [...this.linux];
  }

  merge(strings: PlatformStrings) {
    this.addAll(strings.getAll());
    this.addWin32(strings.getWin32());
    this.addLinux(strings.getLinux());
  }

  addAll(flag: string | string[]) {
    if (Array.isArray(flag)) {
      for (const f of flag) {
        this.all.add(f);
      }
    } else {
      this.all.add(flag);
    }
  }

  addWin32(flag: string | string[]) {
    if (Array.isArray(flag)) {
      for (const f of flag) {
        this.win32.add(f);
      }
    } else {
      this.win32.add(flag);
    }
  }

  addLinux(flag: string | string[]) {
    if (Array.isArray(flag)) {
      for (const f of flag) {
        this.linux.add(f);
      }
    } else {
      this.linux.add(flag);
    }
  }
}

export enum ECollectionMode {
  WrapIntoModuleNamespace = 0,
  ImportUnderRootDirectly = 1,
}

export enum EModuleFileDir {
  BinaryDir = "bin",
  SourceDir = "src",
  ModuleRootDir = "root",
  AutogenDir = "autogen",
}

export type GeneratorFilePlatform = "linux" | "win32";

export type GeneratorFile =
  | {
      type: "module-file";
      module: string;
      dir: EModuleFileDir;
      path: string;
      platform?: GeneratorFilePlatform;
    }
  | {
      type: "placeholder";
    };

export type GeneratorConfig = {
  name: string;
} & (
  | {
      type: "exec";
      exec: string;
      inputs: GeneratorFile[];
      outputs: GeneratorFile[];
    }
  | {
      type: "placeholder";
    }
);

export type GeneratorGraphNode = {
  config: GeneratorConfig;
  dependsOn: string[];
};

// [app] -- how an executable presents itself on the desktop. The compiler
// turns it into a desktop entry next to the binary (see DesktopEntry.ts), and
// on Windows links it as a console program that Windows starts without a
// console window (see WindowsAppManifest.ts).
export type AppConfig = {
  appId: string;
  displayName: string;
  // Absolute; written relative to the haze.toml.
  icon?: string;
  categories: string[];
};

export type ModuleConfig = {
  name: string;
  // 8-character mixed-case alphanumeric module identity, distinct from
  // `name` -- see `R&D/Hot Reload & Module Identity.md`. Auto-generated and
  // persisted into haze.toml on first parse if absent; strictly validated
  // (exactly 8 chars, [0-9A-Za-z]) if present, since the module-namespace
  // mangling scheme (`getModuleNamespaceMangledSegment`) relies on this
  // being a fixed 8-character width with no length prefix.
  id: string;
  version: string;
  description?: string;
  license?: string;
  authors?: string[];
  scripts: {
    any: ScriptDef[];
    win32: ScriptDef[];
    linux: ScriptDef[];
  };
  source:
    | { type: "src-dir"; dirpath: string }
    | { type: "single-file"; filepath: string };
  nostdlib: boolean;
  moduleType: ModuleType;
  configFilePath?: string;
  dependencies: ModuleDependency[];
  // [plugins] table -- dependency-style entries. Non-inheriting: a plugin
  // applies only to the source files of the module whose haze.toml declares
  // it. The compiler core knows nothing about what any plugin does -- see
  // src/Plugins/PluginInterface.ts. Every entry must also appear in
  // [dependencies], pointing at the same package: see getPlugins.
  plugins: { name: string; path: string }[];
  linkerFlags: PlatformStrings;
  interfaceLinkerFlags: PlatformStrings;
  compilerFlags: PlatformStrings;
  macros: PlatformStrings;
  interfaceMacros: PlatformStrings;
  includeDirs: PlatformStrings;
  hzstdLocation: string | null;
  platform: PlatformString;
  includeSourceloc: boolean;
  generators: GeneratorConfig[];
  app?: AppConfig;
};

export type PlatformString =
  | "linux-x64"
  | "linux-arm64"
  | "win32-x64"
  | "win32-arm64";

export type ModuleLibMetadata = {
  platform: PlatformString;
  filename: string;
  type: "static" | "shared";
};

// export type ExportData = {
//   nodes: ImpExp.Node[];
// };

// export type ExportData = {
//   nodes: Collect.Node[];
// };

export type CompileCommands = CompileCommandEntry[];

export type CompileCommandEntry = {
  /**
   * The working directory where the compilation command is executed.
   * Usually the project root or the directory containing the source file.
   */
  directory: string;

  /**
   * The full compiler invocation used to compile this file.
   * It may include compiler, flags, defines, include paths, etc.
   * Example: "clang -std=c17 -Iinclude -c out/main.c"
   */
  command?: string;

  /**
   * Alternative to `command`, introduced by some tools (like Ninja/CMake)
   * for better structured command data. Only one of `command` or
   * `arguments` is required.
   */
  arguments?: string[];

  /**
   * The absolute or relative path to the source file.
   * clangd resolves it relative to `directory` if not absolute.
   */
  file: string;

  /**
   * Optional. Some tools add this when the output object file path differs
   * from the source name.
   */
  output?: string;
};

export type ExportData = {
  exported: Set<Collect.SymbolId>;
};

export type ModuleMetadata = {
  compilerVersion: string;
  fileformatVersion: number;
  /**
   * The fingerprint of the hzstd the module was compiled against
   * (HzstdFingerprint.ts); null in metadata written before compilers
   * recorded it.
   */
  hzstdFingerprint: string | null;
  name: string;
  id: string;
  version: string;
  libs: ModuleLibMetadata[];
  includeDirs: PlatformStrings;
  interfaceMacros: PlatformStrings;
  linkerFlags: PlatformStrings;
  interfaceLinkerFlags: PlatformStrings;
  fullModuleGraph: [string, string, string][];
  compileCommands: CompileCommands;
  importFile: "import.hz";
};

const getStringArray = (v: any) => {
  if (!Array.isArray(v)) {
    throw new GeneralError(
      "Inconsistent module config: Expected string array instead of '" + v + "'"
    );
  }
  for (const s of v) {
    if (typeof s !== "string") {
      throw new GeneralError(
        "Inconsistent module config: Expected string instead of '" + s + "'"
      );
    }
  }
  return v as string[];
};

export function parseModuleMetadata(metadata: string): ModuleMetadata {
  const obj = JSON.parse(metadata);

  const getString = (v: any) => {
    if (typeof v !== "string") {
      throw new GeneralError(
        "Inconsistent module config: Expected string instead of '" + v + "'"
      );
    }
    return v as string;
  };

  function getStringAnyOf<T extends string>(v: any, options: string[]): T {
    if (typeof v !== "string") {
      throw new GeneralError(
        "Inconsistent module config: Expected string instead of '" + v + "'"
      );
    }
    if (!options.includes(v)) {
      throw new GeneralError(
        "Inconsistent module config: Expected any of '" + options + "'"
      );
    }
    return v as T;
  }

  const getNumber = (v: any) => {
    if (typeof v !== "number") {
      throw new GeneralError(
        "Inconsistent module config: Expected number instead of '" + v + "'"
      );
    }
    return v as number;
  };

  const getLibs = (v: any): ModuleLibMetadata[] => {
    if (!Array.isArray(v)) {
      throw new GeneralError(
        "Inconsistent module config: Expected object array instead of '" +
          v +
          "'"
      );
    }
    const libs: ModuleLibMetadata[] = [];
    for (const obj of v) {
      if (typeof obj !== "object") {
        throw new GeneralError(
          "Inconsistent module config: Expected object instead of '" + v + "'"
        );
      }
      libs.push({
        filename: getString(obj["filename"]),
        platform: getStringAnyOf<PlatformString>(obj["platform"], [
          "linux-x64",
          "linux-arm64",
          "win32-x64",
          "win32-arm64",
        ]),
        type: getStringAnyOf<"static" | "shared">(obj["type"], [
          "static",
          "shared",
        ]),
      });
    }
    return libs;
  };

  return {
    compilerVersion: getString(obj["compilerVersion"]),
    fileformatVersion: getNumber(obj["fileformatVersion"]),
    hzstdFingerprint:
      obj["hzstdFingerprint"] === undefined
        ? null
        : getString(obj["hzstdFingerprint"]),
    name: getString(obj["name"]),
    id: getString(obj["id"]),
    version: getString(obj["version"]),
    libs: getLibs(obj["libs"]),
    includeDirs: new PlatformStrings({
      all: getStringArray(obj["includeDirs"]["all"]),
      win32: getStringArray(obj["includeDirs"]["win32"]),
      linux: getStringArray(obj["includeDirs"]["linux"]),
    }),
    linkerFlags: new PlatformStrings({
      all: getStringArray(obj["linkerFlags"]["all"]),
      win32: getStringArray(obj["linkerFlags"]["win32"]),
      linux: getStringArray(obj["linkerFlags"]["linux"]),
    }),
    interfaceLinkerFlags: new PlatformStrings({
      all: getStringArray(obj["interfaceLinkerFlags"]["all"]),
      win32: getStringArray(obj["interfaceLinkerFlags"]["win32"]),
      linux: getStringArray(obj["interfaceLinkerFlags"]["linux"]),
    }),
    interfaceMacros: new PlatformStrings({
      all: getStringArray(obj["interfaceMacros"]["all"]),
      win32: getStringArray(obj["interfaceMacros"]["win32"]),
      linux: getStringArray(obj["interfaceMacros"]["linux"]),
    }),
    fullModuleGraph: obj["fullModuleGraph"],
    compileCommands: obj["compileCommands"],
    importFile: "import.hz",
  };
}

// `moduleId` is threaded in here too, not just `getModuleNamespaceMangledSegment`
// below -- this function produces the prefix for global C symbols emitted
// directly by the compiler (`__hz_<prefix>_module_info`, `..._regex_table`,
// etc, see CodeGenerator.ts), which link into the same final binary as
// every other module's symbols. Without `id` here, two unrelated modules
// that happened to share a name+version (module names aren't required to
// be globally unique -- see `R&D/Hot Reload & Module Identity.md`) would
// collide with a duplicate-symbol link error, same failure mode the type/
// function mangling scheme is protected against below.
export function getModuleGlobalNamespaceName(
  moduleName: string,
  moduleVersion: string,
  moduleId: string
) {
  // `name` deliberately stays first: unlike `getModuleNamespaceMangledSegment`
  // below (a machine-encoded C-mangling scheme, never re-parsed as Haze
  // source), this function's result is also used as a literal Haze
  // *identifier* -- the module's own root namespace name gets this value
  // directly (`SymbolCollection.ts`'s "ModuleNamespaceDefinition" case), and
  // that name later gets re-embedded into generated/synthesized Haze source
  // text that's parsed again (e.g. `SemanticBuilder.syntheticFunctionFromCode`,
  // used by generator bindings like SDL's callback registration). `moduleId`
  // can start with a digit (valid per its own schema, e.g. "5on3vWOk"), which
  // would make the result an invalid identifier if placed first. `name` is
  // already required to be identifier-safe today (this exact assumption
  // predates `id`), so keeping it first guarantees the whole result always
  // starts with a valid identifier character regardless of what `id` is.
  return `${moduleName.replaceAll("-", "_")}_${moduleId}_v${moduleVersion.replaceAll(".", "_")}`;
}

/** Build the mangled segment for a module namespace using the HM encoding.
 *  Format: HM<id><nameLen><name><majorLen><major><minorLen><minor><patchLen><patch>
 *  `id` is always exactly 8 raw characters -- no length prefix needed, unlike
 *  `name` (user-chosen, variable-length). See `ConfigParser.MODULE_ID_PATTERN`.
 *  Example: id "AbC12xY9", "test" v0.1.0 → "HMAbC12xY9_4test101110"
 */
export function getModuleNamespaceMangledSegment(
  moduleName: string,
  moduleVersion: string,
  moduleId: string
): string {
  const name = moduleName.replaceAll("-", "_");
  const [major = "0", minor = "0", patch = "0"] = moduleVersion.split(".");
  // Trailing '_' terminates the patch field; without it the next segment's
  // leading digit would merge into the patch during demangling.
  return `HM${moduleId}_${name.length}${name}_${major}_${minor}_${patch}_`;
}

export class ConfigParser {
  configPath: string;

  constructor(hazeConfigFile: string, startDir?: string, explicitDir?: string) {
    let configPath = undefined as string | undefined;
    if (explicitDir) {
      configPath = join(explicitDir, hazeConfigFile);
      if (!existsSync(configPath)) {
        throw new GeneralError(`'${configPath}' does not exist.`);
      }
    } else {
      configPath = this.findUpwards(hazeConfigFile, startDir);
    }
    if (!configPath) {
      throw new GeneralError(
        `No '${hazeConfigFile}' file found in any parent directory. Are you in the correct directory?`
      );
    }
    // Absolute from here on. Everything downstream is derived from this path --
    // `source.dirpath`, the search roots for `[dependencies]` paths, and hence
    // every filename handed to the parser and stamped into `sourceloc` -- so a
    // relative `--dir` (or a relative dep path) would otherwise make source
    // locations relative to whatever directory the compiler happened to run in.
    this.configPath = resolve(configPath);
  }

  findUpwards(filename: string, startDir?: string): string | undefined {
    let dir = startDir || process.cwd();
    while (dir !== dirname(dir)) {
      const filePath = join(dir, filename);
      if (existsSync(filePath)) {
        return filePath;
      }
      dir = dirname(dir);
    }
    return;
  }

  getString(toml: any, field: string): string {
    if (typeof toml[field] === "string") {
      return toml[field];
    }
    if (field in toml) {
      throw new GeneralError(
        `Field '${field}' in file ${this.configPath} must be of type string`
      );
    }
    throw new GeneralError(
      `Required field '${field}' is missing in ${this.configPath}`
    );
  }

  getOptionalString(toml: any, field: string): string | undefined {
    if (typeof toml[field] === "string") {
      return toml[field];
    }
    if (field in toml) {
      throw new GeneralError(
        `Field '${field}' in file ${this.configPath} must be of type string`
      );
    }
    return;
  }

  getOptionalStringAnyOf(
    toml: any,
    field: string,
    options: string[]
  ): string | undefined {
    if (typeof toml[field] === "string") {
      if (options.includes(toml[field])) {
        return toml[field];
      }
      throw new GeneralError(
        `Field '${field}' in file ${this.configPath} must be any of '${options}'`
      );
    }
    if (field in toml) {
      throw new GeneralError(
        `Field '${field}' in file ${this.configPath} must be of type string`
      );
    }
    return;
  }

  getOptionalStringArray(toml: any, field: string): string[] | undefined {
    if (Array.isArray(toml[field])) {
      const array = toml[field];
      array.forEach((s) => {
        if (typeof s !== "string") {
          throw new GeneralError(
            `Element '${s}' of field '${field}' in file ${this.configPath} must be of type string`
          );
        }
      });
      return array;
    }
    if (field in toml) {
      throw new GeneralError(
        `Field '${field}' in file ${this.configPath} must be an array`
      );
    }
    return;
  }

  getScripts(scriptInput: any) {
    const scripts = [] as {
      name: string;
      command: string;
      depends: string[] | null;
    }[];
    if (scriptInput) {
      for (const [name, cmd] of Object.entries(scriptInput)) {
        if (name === "linux" || name === "win32") {
          continue;
        }
        if (typeof cmd === "string") {
          scripts.push({
            name: name,
            command: cmd,
            depends: null,
          });
        } else if (typeof cmd === "object" && cmd !== null) {
          if (!("command" in cmd)) {
            throw new GeneralError(
              `Script '${name}' in file ${this.configPath} requires a 'command' attribute`
            );
          }
          if (typeof cmd.command !== "string") {
            throw new GeneralError(
              `Script '${name}' in file ${this.configPath} requires the 'command' attribute to be a string`
            );
          }
          let depends = null as string[] | null;
          if ("depends" in cmd) {
            if (typeof cmd.depends === "string") {
              depends = [cmd.depends];
            } else if (Array.isArray(cmd.depends)) {
              depends = cmd.depends.map((a) => {
                if (typeof a !== "string") {
                  throw new GeneralError(
                    `Script '${name}' in file ${this.configPath} requires all 'depends' globs to be strings`
                  );
                }
                return a;
              });
            } else {
              throw new GeneralError(
                `Script '${name}' in file ${this.configPath} requires a 'command' attribute`
              );
            }
          }
          scripts.push({
            name: name,
            command: cmd.command,
            depends: depends,
          });
        } else {
          throw new GeneralError(
            `Script '${name}' in file ${this.configPath} has unsupported type`
          );
        }
      }
    }
    return scripts;
  }

  getDependencies(toml: any) {
    const deps = [] as ModuleDependency[];
    if (toml["dependencies"]) {
      for (const [name, props] of Object.entries(toml["dependencies"])) {
        if (typeof props !== "object" || props === null) {
          throw new GeneralError(
            `Dependency props for dependency '${name}' in file ${this.configPath} must be an object`
          );
        }
        if ("path" in props && typeof props["path"] !== "string") {
          throw new GeneralError(
            `Dependency path '${props["path"]}' in file ${this.configPath} must be of type string`
          );
        }
        deps.push({
          name: name,
          path: "path" in props ? (props["path"] as string) : null,
        });
      }
    }
    return deps;
  }

  // Mirrors getDependencies: [plugins] entries are { path = "..." } tables.
  //
  // A plugin package must ALSO be declared as a dependency of the same
  // module, and point at the same place. `[plugins]` only registers a
  // transformer; it does not put the package on the module's import path.
  // A transformer that generates code referencing its own runtime helpers
  // (hzui emits `from hzui import ...` into every .hzui file) therefore
  // produced code that could not resolve its own import -- reported as
  // H2007 against a generated line the user never wrote, in a file whose
  // haze.toml looked complete. Declared in both tables, with a real
  // dependency edge, that generated import resolves like any other.
  getPlugins(toml: any, dependencies: ModuleDependency[]) {
    const plugins = [] as { name: string; path: string }[];
    if (toml["plugins"]) {
      for (const [name, props] of Object.entries(toml["plugins"])) {
        if (typeof props !== "object" || props === null) {
          throw new GeneralError(
            `Plugin props for plugin '${name}' in file ${this.configPath} must be an object`
          );
        }
        if (!("path" in props) || typeof props["path"] !== "string") {
          throw new GeneralError(
            `Plugin '${name}' in file ${this.configPath} requires a path attribute of type string`
          );
        }
        const path = props["path"] as string;
        const dependency = dependencies.find((d) => d.name === name);
        if (!dependency) {
          throw new GeneralError(
            `Plugin '${name}' in file ${this.configPath} is not also declared as a dependency.\n` +
              `  A [plugins] entry only registers the transformer; it does not make '${name}' importable.\n` +
              `  Code the plugin generates cannot then reference its own runtime helpers.\n` +
              `  Add it to [dependencies] as well:\n` +
              `\n` +
              `    [dependencies]\n` +
              `    ${name} = { path = "${path}" }`
          );
        }
        // A dependency declared without a path resolves out of the standard
        // library, which is not knowable from here -- ProjectCompiler does
        // that lookup, and reports it far better than a guess would.
        if (
          dependency.path !== null &&
          resolve(dirname(this.configPath), dependency.path) !==
            resolve(dirname(this.configPath), path)
        ) {
          throw new GeneralError(
            `Plugin '${name}' in file ${this.configPath} points at a different package than the dependency of the same name.\n` +
              `  [plugins]      ${name} = { path = "${path}" }\n` +
              `  [dependencies] ${name} = { path = "${dependency.path}" }\n` +
              `  Both must name the same package: the transformer that runs and the module its generated code imports are one and the same.`
          );
        }
        plugins.push({ name: name, path: path });
      }
    }
    return plugins;
  }

  getApp(toml: any): AppConfig | undefined {
    const app = toml["app"];
    if (app === undefined) {
      return;
    }
    if (typeof app !== "object" || app === null || Array.isArray(app)) {
      throw new GeneralError(
        `Field 'app' in file ${this.configPath} must be a table`
      );
    }
    const appId = this.getString(app, "appId");
    // It names the desktop entry file, and the desktop matches windows to it.
    if (!/^[A-Za-z0-9_.-]+$/.test(appId)) {
      throw new GeneralError(
        `Field 'appId' in file ${this.configPath} may only contain [A-Za-z0-9_.-], ` +
          `usually in reverse-DNS form like 'io.github.user.AppName' (got '${appId}')`
      );
    }
    const icon = this.getOptionalString(app, "icon");
    return {
      appId: appId,
      displayName: this.getString(app, "displayName"),
      icon:
        icon !== undefined
          ? resolve(dirname(this.configPath), icon)
          : undefined,
      categories: this.getOptionalStringArray(app, "categories") ?? [],
    };
  }

  static readonly MODULE_ID_PATTERN = /^[0-9A-Za-z]{8}$/;

  // Validates an existing `id` against the exact schema, or generates and
  // persists a new one if absent. Must only be called once every other
  // required field has already validated successfully (see call site) --
  // an id is never generated for a file that's about to fail validation
  // elsewhere. A reader that must not write (the language server) gets an
  // id derived from the config file's path instead, the same every time.
  async resolveModuleId(toml: any, readOnly: boolean): Promise<string> {
    if (typeof toml["id"] === "string") {
      const id = toml["id"];
      if (!ConfigParser.MODULE_ID_PATTERN.test(id)) {
        throw new GeneralError(
          `Field 'id' in file ${this.configPath} must be exactly 8 characters, each one of [0-9A-Za-z] (got '${id}'). ` +
            `This is a strict requirement, not a formatting nitpick -- the module-namespace mangling scheme depends on 'id' always being exactly 8 raw characters.`
        );
      }
      return id;
    }
    if ("id" in toml) {
      throw new GeneralError(
        `Field 'id' in file ${this.configPath} must be of type string`
      );
    }
    if (readOnly) {
      return moduleIdFromPath(this.configPath);
    }
    const generated = generateModuleId();
    await this.persistGeneratedModuleId(generated);
    return generated;
  }

  // Targeted textual insertion, not parse-mutate-restringify: the TOML
  // library in use (`@ltd/j-toml`) does not round-trip-preserve comments,
  // whitespace, or key order on `stringify`. Only a single `id = "..."`
  // line is added, immediately after the (required, already-validated)
  // `name` line -- nothing else in the file is touched.
  private async persistGeneratedModuleId(id: string): Promise<void> {
    const content = await readFile(this.configPath, "utf-8");
    const lines = content.split("\n");
    const nameLineIndex = lines.findIndex((line) => /^\s*name\s*=/.test(line));
    assert(
      nameLineIndex !== -1,
      `Could not find the 'name' field textually in ${this.configPath} to insert the generated 'id' next to it`
    );
    lines.splice(nameLineIndex + 1, 0, `id = "${id}"`);
    await writeFile(this.configPath, lines.join("\n"));
  }

  async parseConfig(
    sourceloc?: boolean,
    readOnly = false
  ): Promise<ModuleConfig> {
    const content = await readFile(this.configPath, "utf-8");
    // j-toml rejects every multi-line string unless told how to join its
    // lines, and [scripts] commands are naturally written as one.
    const toml = parse(content, { bigint: false, joiner: "\n" });

    // Absent 'type' means executable: a project is an app unless it opts into
    // being a library with type = "lib".
    const type = this.getOptionalStringAnyOf(toml, "type", ["lib", "exe"]);
    const moduleType =
      type === "lib" ? ModuleType.Library : ModuleType.Executable;

    // Parsed before the config literal below: getPlugins cross-checks every
    // [plugins] entry against these.
    const dependencies = this.getDependencies(toml);

    const config: ModuleConfig = {
      name: this.getString(toml, "name"),
      // Placeholder -- resolved (validated or generated+persisted) at the
      // very end of this function, after every other field below has
      // already validated successfully. An id must never be generated for
      // a file that's about to fail validation elsewhere.
      id: "",
      version: this.getString(toml, "version"),
      authors: this.getOptionalStringArray(toml, "authors"),
      description: this.getOptionalString(toml, "description"),
      license: this.getOptionalString(toml, "license"),
      scripts: {
        any: this.getScripts(toml["scripts"]),
        win32:
          ((toml as any)?.scripts?.win32 &&
            this.getScripts((toml as any)["scripts"]?.win32)) ||
          [],
        linux:
          ((toml as any)?.scripts?.linux &&
            this.getScripts((toml as any)["scripts"]?.linux)) ||
          [],
      },
      dependencies: dependencies,
      plugins: this.getPlugins(toml, dependencies),
      source: {
        type: "src-dir",
        dirpath: join(
          dirname(this.configPath),
          this.getOptionalString(toml, "src") || "src"
        ),
      },
      configFilePath: this.configPath,
      moduleType: moduleType,
      nostdlib: this.getOptionalStringAnyOf(toml, "std", ["none"]) === "none",
      linkerFlags: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      interfaceLinkerFlags: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      compilerFlags: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      macros: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      interfaceMacros: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      includeDirs: new PlatformStrings({
        all: [],
        win32: [],
        linux: [],
      }),
      hzstdLocation: null,
      platform: getCurrentPlatform(),
      includeSourceloc: sourceloc ?? true,
      generators: [],
      app: this.getApp(toml),
    };

    const linker = toml["linker"] as any;
    config.linkerFlags.addAll(
      (linker && this.getOptionalStringArray(linker, "flags")) || []
    );
    config.linkerFlags.addWin32(
      (linker?.win32 && this.getOptionalStringArray(linker.win32, "flags")) ||
        []
    );
    config.linkerFlags.addLinux(
      (linker?.linux && this.getOptionalStringArray(linker.linux, "flags")) ||
        []
    );
    // haze chooses how an [app] is linked on Windows (WindowsAppManifest.ts):
    // a subsystem flag of the module's own would contradict that.
    if (config.app) {
      const own = [
        ...config.linkerFlags.getAll(),
        ...config.linkerFlags.getWin32(),
      ].find(isSubsystemFlag);
      if (own !== undefined) {
        throw new GeneralError(
          `File ${this.configPath} declares an [app] but links with '${own}': haze links ` +
            `every [app] on Windows as a console program that Windows starts without a ` +
            `console window (src/ModuleCompiler/WindowsAppManifest.ts). Remove the flag.`
        );
      }
    }

    const compiler = toml["compiler"] as any;
    config.compilerFlags.addAll(
      (compiler && this.getOptionalStringArray(compiler, "flags")) || []
    );
    config.compilerFlags.addWin32(
      (compiler?.win32 &&
        this.getOptionalStringArray(compiler.win32, "flags")) ||
        []
    );
    config.compilerFlags.addLinux(
      (compiler?.linux &&
        this.getOptionalStringArray(compiler.linux, "flags")) ||
        []
    );

    config.macros.addAll(
      (compiler && this.getOptionalStringArray(compiler, "defines")) || []
    );
    config.macros.addWin32(
      (compiler?.win32 &&
        this.getOptionalStringArray(compiler.win32, "defines")) ||
        []
    );
    config.macros.addLinux(
      (compiler?.linux &&
        this.getOptionalStringArray(compiler.linux, "defines")) ||
        []
    );

    const _interface = toml["interface"] as any;
    if (_interface) {
      const compiler = _interface["compiler"] as any;
      config.interfaceMacros.addAll(
        (compiler && this.getOptionalStringArray(compiler, "defines")) || []
      );
      config.interfaceMacros.addWin32(
        (compiler?.win32 &&
          this.getOptionalStringArray(compiler.win32, "defines")) ||
          []
      );
      config.interfaceMacros.addLinux(
        (compiler?.linux &&
          this.getOptionalStringArray(compiler.linux, "defines")) ||
          []
      );

      const linker = _interface["linker"] as any;
      config.interfaceLinkerFlags.addAll(
        (linker && this.getOptionalStringArray(linker, "flags")) || []
      );
      config.interfaceLinkerFlags.addWin32(
        (linker?.win32 && this.getOptionalStringArray(linker.win32, "flags")) ||
          []
      );
      config.interfaceLinkerFlags.addLinux(
        (linker?.linux && this.getOptionalStringArray(linker.linux, "flags")) ||
          []
      );
    }

    const generators = toml["generator"] as any;
    if (generators) {
      for (const [key, _value] of Object.entries(generators)) {
        if (typeof _value !== "object" || _value === null) {
          throw new GeneralError(
            `Generator '${key}' is expected to be an object`
          );
        }
        const value = _value as Record<string, unknown>;
        if (!value["exec"]) {
          throw new GeneralError(
            `Generator '${key}' is expected to have an 'exec' attribute`
          );
        }
        const generator: GeneratorConfig = {
          name: key,
          exec: value["exec"] as string,
          inputs: [],
          outputs: [],
          type: "exec",
        };

        if (!(value["inputs"] && Array.isArray(value["inputs"]))) {
          throw new GeneralError(
            `Generator '${key}' is expected to be an 'inputs' attribute with an array value`
          );
        }
        if (!(value["outputs"] && Array.isArray(value["outputs"]))) {
          throw new GeneralError(
            `Generator '${key}' is expected to be an 'inputs' attribute with an array value`
          );
        }

        const parseFile = (type: "input" | "output", file: any) => {
          if (file["module"]) {
            if (typeof file["module"] !== "string") {
              throw new GeneralError(
                `Generator '${key}' defines an invalid ${type}: 'module' property is expected to be a string`
              );
            }
            if (typeof file["path"] !== "string") {
              throw new GeneralError(
                `Generator '${key}' defines an invalid ${type}: 'path' property is expected to be a string`
              );
            }
            if (typeof file["dir"] !== "string") {
              throw new GeneralError(
                `Generator '${key}' defines an invalid ${type}: 'module' property is expected to be a string`
              );
            }
            const dirStr = file["dir"] as string;
            let dir: EModuleFileDir | null = null;
            switch (dirStr) {
              case "autogen":
                dir = EModuleFileDir.AutogenDir;
                break;
              case "bin":
                dir = EModuleFileDir.BinaryDir;
                break;
              case "src":
                dir = EModuleFileDir.SourceDir;
                break;
              case "root":
                dir = EModuleFileDir.ModuleRootDir;
                break;
              default:
                throw new GeneralError(
                  `Generator '${key}' defines an invalid ${type}: 'dir' property can only be: ["bin", "root", "src"]`
                );
            }
            let filePlatform: GeneratorFilePlatform | undefined;
            if (file["platform"] !== undefined) {
              if (
                file["platform"] !== "linux" &&
                file["platform"] !== "win32"
              ) {
                throw new GeneralError(
                  `Generator '${key}' defines an invalid ${type}: 'platform' must be "linux" or "win32", got "${file["platform"]}"`
                );
              }
              filePlatform = file["platform"] as GeneratorFilePlatform;
            }
            const f: GeneratorFile = {
              module: file["module"] as string,
              dir: dir,
              type: "module-file",
              path: file["path"] as string,
              platform: filePlatform,
            };
            return f;
          }
          throw new GeneralError(
            `Generator '${key}' defines an invalid input: Only module-directories are supported yet`
          );
        };

        generator.type = "exec";
        assert(generator.type === "exec");
        for (const input of Object.values(value["inputs"])) {
          generator.inputs.push(parseFile("input", input));
        }
        for (const output of Object.values(value["outputs"])) {
          generator.outputs.push(parseFile("output", output));
        }

        config.generators.push(generator);
      }
    }

    // Last step, deliberately: every other field above has already
    // validated successfully by this point.
    config.id = await this.resolveModuleId(toml, readOnly);

    return config;
  }
}
