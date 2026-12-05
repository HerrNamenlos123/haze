// The analysis engine on a project of two modules, driven the way the
// server drives it, without the protocol.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  setParserMode,
  shutdownNativeParser,
  startNativeParser,
} from "../Parser/ParserMode";
import { LineTable } from "./EditLog";
import { Engine } from "./Engine";
import type {
  FileDiagnostics,
  FileIndex,
  FromWorker,
  IndexEntry,
} from "./Protocol";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

let root = "";
const file = (relative: string) => path.join(root, relative);

function write(relative: string, text: string) {
  mkdirSync(path.dirname(file(relative)), { recursive: true });
  writeFileSync(file(relative), text);
}

const LIB_SOURCE = [
  "export struct Pair {", // 0
  "    left: int;", // 1
  "    right: str;", // 2
  "}", // 3
  "", // 4
  "export fn answer(): int {", // 5
  "    return 42;", // 6
  "}", // 7
  "", // 8
  "export fn first<T>(items: []T): T {", // 9
  "    return items[0];", // 10
  "}", // 11
  "", // 12
  "export enum Color {", // 13
  "    Red,", // 14
  "    Green,", // 15
  "}", // 16
  "", // 17
  "export fn double<T>(x: T): T {", // 18
  "    return x + x;", // 19
  "}", // 20
  "", // 21
].join("\n");

const APP_SOURCE = [
  "import inner", // 0
  "", // 1
  "fn describe(value: int | str): int {", // 2
  "    if value is int {", // 3
  "        let narrowed = value;", // 4
  "        return narrowed;", // 5
  "    }", // 6
  "    return 0;", // 7
  "}", // 8
  "", // 9
  "fn main(): int {", // 10
  '    let pair = inner.Pair { left: 1, right: "x" };', // 11
  "    let n = inner.first<int>([pair.left, 2]);", // 12
  "    return inner.answer() + n + describe(3);", // 13
  "}", // 14
  "", // 15
  "fn isRed(c: inner.Color): bool {", // 16
  "    return c == inner.Color.Red;", // 17
  "}", // 18
  "", // 19
].join("\n");

beforeAll(() => {
  setParserMode("native", REPO_ROOT);
  startNativeParser();
  root = mkdtempSync(path.join(tmpdir(), "haze-lsp-engine-"));
  write(
    "demo/haze.toml",
    [
      'name = "demo"',
      'id = "AppMod01"',
      'version = "0.1.0"',
      'type = "exe"',
      "[dependencies]",
      'inner = { path = "inner" }',
      "",
    ].join("\n")
  );
  write("demo/src/main.hz", APP_SOURCE);
  write(
    "demo/inner/haze.toml",
    [
      'name = "inner"',
      'id = "InnerM01"',
      'version = "0.1.0"',
      'type = "lib"',
      "",
    ].join("\n")
  );
  write("demo/inner/src/lib.hz", LIB_SOURCE);
});

afterAll(() => {
  shutdownNativeParser();
  rmSync(root, { recursive: true, force: true });
});

/** An engine with its latest results per file, and a way to wait for idle. */
function startEngine() {
  const indexes = new Map<string, FileIndex>();
  const diagnostics = new Map<string, FileDiagnostics>();
  const logs: string[] = [];
  let idle: (() => void) | null = null;
  const engine = new Engine({
    debounceMs: 10,
    send: (message: FromWorker) => {
      if (message.type === "results") {
        for (const index of message.indexes) {
          indexes.set(index.path, index);
        }
        for (const d of message.diagnostics) {
          diagnostics.set(d.path, d);
        }
      } else if (message.type === "log") {
        logs.push(message.message);
      } else if (message.type === "idle") {
        idle?.();
      }
    },
  });
  let version = 1;
  return {
    engine: engine,
    indexes: indexes,
    diagnostics: diagnostics,
    logs: logs,
    open: (relative: string, text: string) => {
      engine.handle({
        type: "open",
        path: file(relative),
        text: text,
        version: version++,
      });
    },
    change: (relative: string, text: string) => {
      engine.handle({
        type: "change",
        path: file(relative),
        text: text,
        version: version++,
      });
    },
    idle: (): Promise<void> =>
      new Promise((resolve) => {
        idle = resolve;
      }),
  };
}

/** The index entry at a line and the n-th occurrence of `word` on it. */
function entryAt(
  index: FileIndex | undefined,
  text: string,
  line: number,
  word: string,
  occurrence = 1
): IndexEntry | undefined {
  const lines = new LineTable(text);
  const lineText = lines.lineText(line);
  let at = -1;
  for (let i = 0; i < occurrence; i++) {
    at = lineText.indexOf(word, at + 1);
  }
  expect(at).toBeGreaterThanOrEqual(0);
  const offset = lines.starts[line] + at;
  return index?.entries.find((e) => e.start <= offset && offset < e.end);
}

test("hover and definition across modules, with narrowing and generics", async () => {
  const s = startEngine();
  const done = s.idle();
  s.open("demo/src/main.hz", APP_SOURCE);
  await done;
  const main = s.indexes.get(file("demo/src/main.hz"));
  expect(
    s.diagnostics.get(file("demo/src/main.hz"))?.diagnostics ?? []
  ).toEqual([]);

  // A call into the other module: its signature, and its real source.
  const answer = entryAt(main, APP_SOURCE, 13, "answer");
  expect(answer?.hover).toContain("fn answer(): int");
  expect(answer?.definitions.map((d) => [d.path, d.span.range.start])).toEqual([
    [file("demo/inner/src/lib.hz"), { line: 5, character: 10 }],
  ]);

  // A generic from the other module: the instantiation, and its real source
  // (not the generated interface).
  const first = entryAt(main, APP_SOURCE, 12, "first");
  expect(first?.hover).toContain("fn first(items: [](int)): int");
  expect(first?.definitions.map((d) => [d.path, d.span.range.start])).toEqual([
    [file("demo/inner/src/lib.hz"), { line: 9, character: 10 }],
  ]);

  // A field of a struct from the other module.
  const left = entryAt(main, APP_SOURCE, 12, "left");
  expect(left?.hover).toContain("left: int");
  expect(left?.definitions.map((d) => [d.path, d.span.range.start])).toEqual([
    [file("demo/inner/src/lib.hz"), { line: 1, character: 4 }],
  ]);

  // A local, at its declaration and at a use.
  expect(entryAt(main, APP_SOURCE, 11, "pair")?.hover).toContain(
    "let pair: inner.Pair"
  );
  expect(
    entryAt(main, APP_SOURCE, 12, "pair")?.definitions[0]?.span.range.start
  ).toEqual({
    line: 11,
    character: 8,
  });

  // A type named in a parameter's annotation.
  expect(entryAt(main, APP_SOURCE, 16, "Color")?.hover).toContain(
    "enum inner.Color"
  );
  expect(
    entryAt(main, APP_SOURCE, 16, "Color")?.definitions[0]?.span.range.start
  ).toEqual({
    line: 13,
    character: 12,
  });

  // Narrowing: the type the code sees there.
  const narrowedUse = entryAt(main, APP_SOURCE, 4, "value");
  expect(narrowedUse?.hover).toContain("value: int");
  expect(narrowedUse?.hover).toContain("narrowed from");
  expect(entryAt(main, APP_SOURCE, 2, "value")?.hover).toContain(
    "value: (str | int)"
  );
});

test("an unsaved library edit reaches its dependents; unchanged modules are not analyzed again", async () => {
  const s = startEngine();
  let done = s.idle();
  s.open("demo/src/main.hz", APP_SOURCE);
  s.open("demo/inner/src/lib.hz", LIB_SOURCE);
  await done;
  const initial = s.engine.analyses;

  // A body edit that keeps every declaration where it is: the library's
  // interface is the same, so only the library runs again.
  done = s.idle();
  s.change(
    "demo/inner/src/lib.hz",
    LIB_SOURCE.replace("return 42;", "return 43;")
  );
  await done;
  expect(s.engine.analyses).toBe(initial + 1);

  // Renaming an exported function changes the interface: the dependent runs
  // again and now fails where it calls the old name.
  done = s.idle();
  s.change(
    "demo/inner/src/lib.hz",
    LIB_SOURCE.replace("fn answer()", "fn reply()")
  );
  await done;
  expect(s.engine.analyses).toBe(initial + 3);
  const errors = s.diagnostics.get(file("demo/src/main.hz"))?.diagnostics ?? [];
  expect(errors.map((d) => d.span.range.start.line)).toContain(13);
});

test("a syntax error keeps the last index; a type error gives a partial one", async () => {
  const s = startEngine();
  let done = s.idle();
  s.open("demo/src/main.hz", APP_SOURCE);
  await done;
  const complete = s.indexes.get(file("demo/src/main.hz"));
  expect(complete?.complete).toBe(true);

  // Unparseable: nothing is analyzed, the index stays as it was.
  done = s.idle();
  s.change("demo/src/main.hz", `${APP_SOURCE}fn broken( {\n`);
  await done;
  expect(s.indexes.get(file("demo/src/main.hz"))).toBe(complete);
  const syntax = s.diagnostics.get(file("demo/src/main.hz"))?.diagnostics ?? [];
  expect(syntax.map((d) => [d.span.range.start.line, d.code])).toEqual([
    [19, "H1000"],
  ]);

  // A type error in main(): what was elaborated before it is indexed.
  done = s.idle();
  s.change(
    "demo/src/main.hz",
    APP_SOURCE.replace("describe(3)", "describe(pair)")
  );
  await done;
  const partial = s.indexes.get(file("demo/src/main.hz"));
  expect(partial?.complete).toBe(false);
  const text = APP_SOURCE.replace("describe(3)", "describe(pair)");
  expect(entryAt(partial, text, 4, "narrowed")?.hover).toContain(
    "let narrowed: int"
  );
  const errors = s.diagnostics.get(file("demo/src/main.hz"))?.diagnostics ?? [];
  expect(errors.map((d) => d.span.range.start.line)).toEqual([13]);
});

test("an error inside a library's generic instantiated here is shown in its real source", async () => {
  const s = startEngine();
  const done = s.idle();
  const text = APP_SOURCE.replace(
    "    return inner.answer() + n + describe(3);",
    "    let twice = inner.double<inner.Pair>(pair);\n    return inner.answer() + n + describe(3);"
  );
  s.open("demo/src/main.hz", text);
  await done;
  // The compiler records no instantiation chain for it, so it is shown
  // where the compiler puts it: the library's real source (through the
  // #source pins of the generic export), naming whose compile met it.
  expect(
    s.diagnostics.get(file("demo/src/main.hz"))?.diagnostics ?? []
  ).toEqual([]);
  const inLib = s.diagnostics.get(file("demo/inner/src/lib.hz"));
  expect(inLib?.owner).toBe(file("demo/haze.toml"));
  expect(
    inLib?.diagnostics.map((d) => [
      d.span.range.start.line,
      d.message.endsWith("(compiling demo)"),
    ])
  ).toEqual([[19, true]]);
});

test("a source file on disk that is not UTF-8 is an error, as in the build", async () => {
  // A Latin-1 e-acute (0xE9) on line 1 (0-based), after `// caf`.
  const bad = "demo/inner/src/latin1.hz";
  mkdirSync(path.dirname(file(bad)), { recursive: true });
  writeFileSync(
    file(bad),
    Buffer.concat([
      Buffer.from("fn latin1() {}\n// caf"),
      Buffer.from([0xe9]),
      Buffer.from("\n"),
    ])
  );
  try {
    const s = startEngine();
    const done = s.idle();
    s.open("demo/src/main.hz", APP_SOURCE);
    await done;
    const inBad = s.diagnostics.get(file(bad))?.diagnostics ?? [];
    expect(
      inBad.map((d) => [d.span.range.start.line, d.code, d.message])
    ).toEqual([[1, "H1016", expect.stringContaining("not valid UTF-8 text")]]);
  } finally {
    rmSync(file(bad));
  }
});
