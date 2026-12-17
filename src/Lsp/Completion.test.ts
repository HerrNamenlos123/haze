// Completion through the analysis engine: the placeholder at the cursor, the
// elaborator's lists, on a project of two modules, driven the way the server
// drives the engine.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  setParserMode,
  shutdownNativeParser,
  startNativeParser,
} from "../Parser/ParserMode";
import { COMPLETION_LIMIT } from "./Completion";
import { Engine } from "./Engine";
import type { CompletionList, FromWorker } from "./Protocol";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
/** A completion analyzes a module with the standard library: give it time. */
const TIMEOUT_MS = 60_000;

let root = "";
const file = (relative: string) => path.join(root, relative);

function write(relative: string, text: string) {
  mkdirSync(path.dirname(file(relative)), { recursive: true });
  writeFileSync(file(relative), text);
}

const LIB_SOURCE = [
  "export struct Pair {",
  "    left: int;",
  "    right: str;",
  "    fn sum(): int {",
  "        return this.left;",
  "    }",
  "    static fn zero(): Pair {",
  '        return Pair { left: 0, right: "" };',
  "    }",
  "}",
  "",
  "export fn answer(): int {",
  "    return 42;",
  "}",
  "",
  "export enum Color {",
  "    Red,",
  "    Green,",
  "}",
  "",
].join("\n");

const MAIN = "demo/src/main.hz";

beforeAll(() => {
  setParserMode("native", REPO_ROOT);
  startNativeParser();
  root = mkdtempSync(path.join(tmpdir(), "haze-lsp-completion-"));
  write(
    "demo/haze.toml",
    [
      'name = "demo"',
      'id = "CompApp1"',
      'version = "0.1.0"',
      'type = "exe"',
      "[dependencies]",
      'inner = { path = "inner" }',
      "",
    ].join("\n")
  );
  write(
    "demo/inner/haze.toml",
    [
      'name = "inner"',
      'id = "CompLib1"',
      'version = "0.1.0"',
      'type = "lib"',
      "",
    ].join("\n")
  );
  write("demo/inner/src/lib.hz", LIB_SOURCE);
  write(MAIN, "fn main(): int {\n    return 0;\n}\n");
});

afterAll(() => {
  shutdownNativeParser();
  rmSync(root, { recursive: true, force: true });
});

/**
 * The completion list at the `|` in `source`, as main.hz of the demo
 * module. The file is opened and analyzed first, as in the editor.
 */
async function completeAt(source: string): Promise<{
  list: CompletionList | null;
  logs: string[];
}> {
  const cursor = source.indexOf("|");
  expect(cursor).toBeGreaterThanOrEqual(0);
  const text = source.slice(0, cursor) + source.slice(cursor + 1);
  const logs: string[] = [];
  let idle: (() => void) | null = null;
  let answered: ((list: CompletionList | null) => void) | null = null;
  const engine = new Engine({
    debounceMs: 10,
    send: (message: FromWorker) => {
      if (message.type === "log") {
        logs.push(message.message);
      } else if (message.type === "idle") {
        idle?.();
      } else if (message.type === "completion") {
        answered?.(message.list);
      }
    },
  });
  const analyzed = new Promise<void>((resolve) => {
    idle = resolve;
  });
  engine.handle({ type: "open", path: file(MAIN), text: text, version: 1 });
  await analyzed;
  const answer = new Promise<CompletionList | null>((resolve) => {
    answered = resolve;
  });
  engine.handle({
    type: "complete",
    id: 1,
    path: file(MAIN),
    offset: cursor,
    version: 1,
  });
  return { list: await answer, logs: logs };
}

const labels = (list: CompletionList | null) =>
  (list?.items ?? []).map((i) => i.label);

test(
  "a struct value lists its fields and instance methods, not static ones",
  async () => {
    const { list } = await completeAt(
      [
        "import inner",
        "fn main(): int {",
        '    let pair = inner.Pair { left: 1, right: "x" };',
        "    let n = pair.|;",
        "    return 0;",
        "}",
      ].join("\n")
    );
    const names = labels(list);
    expect(names).toContain("left");
    expect(names).toContain("right");
    expect(names).toContain("sum");
    expect(names).toContain("toString");
    expect(names).not.toContain("zero");
    expect(list?.items.find((i) => i.label === "left")).toEqual({
      label: "left",
      kind: "field",
      detail: "int",
    });
  },
  TIMEOUT_MS
);

test(
  "typed letters filter in order; the struct type lists static methods and type members",
  async () => {
    const typed = await completeAt(
      [
        "import inner",
        "fn main(): int {",
        '    let pair = inner.Pair { left: 1, right: "x" };',
        "    let n = pair.rg|;",
        "    return 0;",
        "}",
      ].join("\n")
    );
    expect(labels(typed.list)).toEqual(["right"]);

    const type = await completeAt(
      [
        "import inner",
        "fn main(): int {",
        "    let p = inner.Pair.|;",
        "    return 0;",
        "}",
      ].join("\n")
    );
    const names = labels(type.list);
    expect(names).toContain("zero");
    expect(names).toContain("prettyName");
    expect(names).toContain("fields");
    expect(names).toContain("hasField");
    expect(names).not.toContain("sum");
    expect(names).not.toContain("left");
  },
  TIMEOUT_MS
);

test(
  "a namespace lists its members; in a type position only its types",
  async () => {
    const value = labels(
      (
        await completeAt(
          [
            "import inner",
            "fn main(): int {",
            "    let x = inner.|;",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(value).toContain("Pair");
    expect(value).toContain("Color");
    expect(value).toContain("answer");

    const type = labels(
      (
        await completeAt(
          [
            "import inner",
            "fn take(p: inner.|) {}",
            "fn main(): int {",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(type).toContain("Pair");
    expect(type).toContain("Color");
    expect(type).not.toContain("answer");
  },
  TIMEOUT_MS
);

test(
  "enum values, str and array members, integer limits",
  async () => {
    const color = labels(
      (
        await completeAt(
          [
            "import inner",
            "fn main(): int {",
            "    let c = inner.Color.|;",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(color).toContain("Red");
    expect(color).toContain("Green");

    const text = labels(
      (
        await completeAt(
          [
            "fn main(): int {",
            '    let s = "abc";',
            "    let n = s.|;",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(text).toContain("length");
    expect(text).toContain("contains");
    expect(text).toContain("trimStart");

    const array = labels(
      (
        await completeAt(
          [
            "fn main(): int {",
            "    let items: []int = [1, 2, 3];",
            "    items.|;",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(array).toContain("length");
    expect(array).toContain("push");
    expect(array).toContain("pop");
    // From the standard library's `array` namespace.
    expect(array).toContain("map");

    const int = labels(
      (
        await completeAt(
          ["fn main(): int {", "    let m = int.|;", "    return 0;", "}"].join(
            "\n"
          )
        )
      ).list
    );
    expect(int).toContain("min");
    expect(int).toContain("max");
    expect(int).toContain("prettyName");
  },
  TIMEOUT_MS
);

test(
  "a bare name: locals declared before the cursor and module functions; a type position only types",
  async () => {
    const value = labels(
      (
        await completeAt(
          [
            "fn helperOne(): int {",
            "    return 1;",
            "}",
            "fn main(): int {",
            "    let hello = 2;",
            "    let x = he|;",
            "    let hereAfter = 3;",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(value).toContain("hello");
    expect(value).toContain("helperOne");
    expect(value).not.toContain("hereAfter");

    const type = labels(
      (
        await completeAt(
          [
            "struct Holder {",
            "    value: int;",
            "}",
            "fn holderOf(): int {",
            "    return 1;",
            "}",
            "fn main(): int {",
            "    let h: Hol| = Holder { value: 1 };",
            "    return 0;",
            "}",
          ].join("\n")
        )
      ).list
    );
    expect(type).toContain("Holder");
    expect(type).not.toContain("holderOf");
  },
  TIMEOUT_MS
);

test(
  "at most the limit, marked incomplete, without a prefix",
  async () => {
    const { list } = await completeAt(
      ["fn main(): int {", "    let x = |;", "    return 0;", "}"].join("\n")
    );
    expect(list).not.toBeNull();
    expect(list!.items.length).toBeLessThanOrEqual(COMPLETION_LIMIT);
    if (list!.items.length === COMPLETION_LIMIT) {
      expect(list!.incomplete).toBe(true);
    }
  },
  TIMEOUT_MS
);

test(
  "completes inside a method no code calls, and despite an error in another function",
  async () => {
    const { list } = await completeAt(
      [
        "fn broken(): int {",
        '    return "not an int";',
        "}",
        "struct Box {",
        "    inside: int;",
        "    fn unused(): int {",
        "        return this.ins|;",
        "    }",
        "}",
        "fn main(): int {",
        "    return 0;",
        "}",
      ].join("\n")
    );
    expect(labels(list)).toEqual(["inside"]);
  },
  TIMEOUT_MS
);

test(
  "a newer request supersedes one still waiting; a cancelled one is answered null",
  async () => {
    const text = [
      "import inner",
      "fn main(): int {",
      '    let pair = inner.Pair { left: 1, right: "x" };',
      "    let n = pair.;",
      "    return 0;",
      "}",
    ].join("\n");
    const offset = text.indexOf("pair.;") + "pair.".length;
    const answers = new Map<number, CompletionList | null>();
    let idle: (() => void) | null = null;
    let allAnswered: (() => void) | null = null;
    const engine = new Engine({
      debounceMs: 10,
      send: (message: FromWorker) => {
        if (message.type === "idle") {
          idle?.();
        } else if (message.type === "completion") {
          answers.set(message.id, message.list);
          if (answers.size === 3) {
            allAnswered?.();
          }
        }
      },
    });
    const analyzed = new Promise<void>((resolve) => {
      idle = resolve;
    });
    engine.handle({ type: "open", path: file(MAIN), text: text, version: 1 });
    await analyzed;
    const done = new Promise<void>((resolve) => {
      allAnswered = resolve;
    });
    const request = (id: number) =>
      engine.handle({
        type: "complete",
        id: id,
        path: file(MAIN),
        offset: offset,
        version: 1,
      });
    request(1);
    request(2);
    engine.handle({ type: "cancelCompletion", id: 2 });
    request(3);
    await done;
    // All three came in before any started: only the newest runs.
    expect(answers.get(1)).toBeNull();
    expect(answers.get(2)).toBeNull();
    expect(labels(answers.get(3) ?? null)).toContain("left");
  },
  TIMEOUT_MS
);
