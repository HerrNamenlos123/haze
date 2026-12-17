// End-to-end tests of `haze lsp` over stdio: the real server process, driven
// the way an editor drives it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TestLspClient } from "./TestClient";

let root = "";

const MAIN = [
  "import inner", // 0
  "", // 1
  "fn main(): int {", // 2
  "    let value = inner.answer();", // 3
  "    return value;", // 4
  "}", // 5
  "", // 6
  "fn helper(): int {", // 7
  "    let other = 5;", // 8
  "    return other;", // 9
  "}", // 10
  "", // 11
].join("\n");

type Position = { line: number; character: number };
const at = (text: string, line: number, word: string): Position => ({
  line: line,
  character: text.split("\n")[line].indexOf(word),
});

function write(relative: string, text: string) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const uriOf = (relative: string) => `file://${path.join(root, relative)}`;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "haze-lsp-test-"));
  // A project whose library module lives in a subdirectory: two haze.toml
  // files on one path, and every file belongs to the innermost one.
  write(
    "outer/haze.toml",
    [
      'name = "outer"',
      'id = "Outer001"',
      'version = "0.1.0"',
      'type = "exe"',
      "[dependencies]",
      'inner = { path = "inner" }',
      "",
    ].join("\n")
  );
  write("outer/src/main.hz", MAIN);
  write(
    "outer/inner/haze.toml",
    [
      'name = "inner"',
      'id = "Inner001"',
      'version = "0.1.0"',
      'type = "lib"',
      "",
    ].join("\n")
  );
  write(
    "outer/inner/src/a.hz",
    "export fn answer(): int {\n    return 42;\n}\n"
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a file is analyzed in its own module, from the unsaved buffer", async () => {
  const client = new TestLspClient();
  try {
    await client.initialize(root);
    const uri = uriOf("outer/inner/src/a.hz");
    // On disk the function is fine; the editor holds an unsaved type error.
    client.notify("textDocument/didOpen", {
      textDocument: {
        uri: uri,
        languageId: "haze",
        version: 1,
        text: 'export fn answer(): int {\n    return "forty-two";\n}\n',
      },
    });
    const published = await client.waitForDiagnostics(
      uri,
      (d) => d.diagnostics.length > 0,
      30_000
    );
    expect(published.diagnostics.map((d) => d.range.start.line)).toContain(1);
  } finally {
    await client.shutdown();
  }
}, 40_000);

test("hover and definition answer across edits made after the analysis", async () => {
  const client = new TestLspClient();
  try {
    await client.initialize(root);
    const uri = uriOf("outer/src/main.hz");
    const analyzed = (after: number) =>
      client.waitForNotification(
        (m) =>
          client.notifications.indexOf(m) >= after &&
          m.method === "window/logMessage" &&
          /^outer: /.test((m.params as { message: string }).message),
        30_000
      );
    const hover = async (p: Position) =>
      (
        await client.request<{ contents: { value: string } } | null>(
          "textDocument/hover",
          { textDocument: { uri: uri }, position: p }
        )
      )?.contents.value ?? null;

    client.notify("textDocument/didOpen", {
      textDocument: { uri: uri, languageId: "haze", version: 1, text: MAIN },
    });
    await analyzed(0);
    expect(await hover(at(MAIN, 3, "answer"))).toContain("fn answer(): int");
    const definition = await client.request<
      { uri: string; range: { start: Position } }[]
    >("textDocument/definition", {
      textDocument: { uri: uri },
      position: at(MAIN, 3, "answer"),
    });
    expect(definition.map((d) => [d.uri, d.range.start])).toEqual([
      [uriOf("outer/inner/src/a.hz"), { line: 0, character: 10 }],
    ]);

    // Two lines in at the top: until the next analysis, the old index
    // answers at the new positions.
    const shifted = `// one\n// two\n${MAIN}`;
    let before = client.notifications.length;
    client.notify("textDocument/didChange", {
      textDocument: { uri: uri, version: 2 },
      contentChanges: [
        {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
          },
          text: "// one\n// two\n",
        },
      ],
    });
    expect(await hover(at(shifted, 5, "answer"))).toContain("fn answer(): int");
    expect(await hover(at(shifted, 11, "other"))).toContain("let other: int");
    await analyzed(before);

    // A type error in main(): helper() after it is not elaborated, so its
    // hover comes from the last complete index, carried to the new text.
    const broken = shifted.replace("return value;", 'return "x";');
    before = client.notifications.length;
    client.notify("textDocument/didChange", {
      textDocument: { uri: uri, version: 3 },
      contentChanges: [{ text: broken }],
    });
    await analyzed(before);
    expect(await hover(at(broken, 11, "other"))).toContain("let other: int");
    const published = await client.waitForDiagnostics(
      uri,
      (d) => d.diagnostics.length > 0,
      10_000
    );
    expect(published.diagnostics.map((d) => d.range.start.line)).toEqual([6]);
  } finally {
    await client.shutdown();
  }
}, 60_000);

test("completion after a dot answers with the receiver's members", async () => {
  const client = new TestLspClient();
  try {
    await client.initialize(root);
    const uri = uriOf("outer/src/main.hz");
    const text = MAIN.replace(
      "    return value;",
      '    let name = "x";\n    name.\n    return value;'
    );
    client.notify("textDocument/didOpen", {
      textDocument: { uri: uri, languageId: "haze", version: 1, text: text },
    });
    const list = await client.request<{
      isIncomplete: boolean;
      items: { label: string; kind: number; detail?: string }[];
    } | null>("textDocument/completion", {
      textDocument: { uri: uri },
      position: { line: 5, character: "    name.".length },
    });
    expect(list).not.toBeNull();
    // LSP CompletionItemKind: Field 5, Method 2.
    expect(list!.items.find((i) => i.label === "length")).toEqual({
      label: "length",
      kind: 5,
      detail: "int",
    });
    expect(list!.items.find((i) => i.label === "contains")?.kind).toBe(2);
    expect(list!.isIncomplete).toBe(false);
  } finally {
    await client.shutdown();
  }
}, 60_000);

/** A haze/status notification's params, or null for any other message. */
function statusOf(m: {
  method?: string;
  params?: unknown;
}): { state: string; message: string } | null {
  if (m.method !== "haze/status" || typeof m.params !== "object" || !m.params) {
    return null;
  }
  const state = "state" in m.params ? m.params.state : undefined;
  const message = "message" in m.params ? m.params.message : undefined;
  if (typeof state !== "string" || typeof message !== "string") {
    throw new Error(`malformed haze/status: ${JSON.stringify(m.params)}`);
  }
  return { state: state, message: message };
}

test("haze/status reports the module being analyzed, then ready", async () => {
  const client = new TestLspClient();
  try {
    await client.initialize(root);
    client.notify("textDocument/didOpen", {
      textDocument: {
        uri: uriOf("outer/src/main.hz"),
        languageId: "haze",
        version: 1,
        text: MAIN,
      },
    });
    const analyzing = await client.waitForNotification(
      (m) => statusOf(m)?.message.startsWith("outer ") ?? false,
      30_000
    );
    expect(statusOf(analyzing)?.state).toBe("analyzing");
    await client.waitForNotification(
      (m) =>
        statusOf(m)?.state === "ready" &&
        client.notifications.indexOf(m) >
          client.notifications.indexOf(analyzing),
      30_000
    );
    const states = client.notifications.flatMap((m) => {
      const status = statusOf(m);
      return status ? [status.state] : [];
    });
    expect(states).not.toContain("failed");
  } finally {
    await client.shutdown();
  }
}, 60_000);
