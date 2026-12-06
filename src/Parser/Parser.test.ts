import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ASTFunctionTypeExpr, EExternLanguage } from "../shared/AST";
import type { ModuleConfig } from "../shared/Config";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { CompilerError, setDiagnosticSink } from "../shared/Errors";
import {
  runStageTests,
  type StageTest,
  type StageTests,
} from "../Testing/Testing";
import { diffAST } from "./ASTDiff";
import {
  ensureNativeParser,
  NativeParserServer,
  nativeParserBuildFailure,
} from "./NativeParser";
import { Parser } from "./Parser";
import { setParserMode } from "./ParserMode";

const tests: StageTests<string, any> = [
  (): StageTest<string, any> => ({
    name: "Simple recursive function call",
    input: `
            foo(): i32 => {
                return foo();
            }
            `,
    expectedOutput: (() => [
      {
        variant: "FunctionDefinition",
        export: false,
        externLanguage: 0,
        params: [],
        generics: [],
        name: "foo",
        ellipsis: false,
        funcbody: {
          variant: "Scope",
          sourceloc: {
            filename: "src/Parser/Parser.test.ts",
            line: 2,
            column: 26,
          },
          statements: [
            {
              variant: "ReturnStatement",
              expr: {
                variant: "ExprCallExpr",
                calledExpr: {
                  variant: "SymbolValueExpr",
                  generics: [],
                  name: "foo",
                  sourceloc: {
                    filename: "src/Parser/Parser.test.ts",
                    line: 3,
                    column: 23,
                  },
                  _semantic: {},
                },
                arguments: [],
                sourceloc: {
                  filename: "src/Parser/Parser.test.ts",
                  line: 3,
                  column: 23,
                },
                _semantic: {},
              },
              sourceloc: {
                filename: "src/Parser/Parser.test.ts",
                line: 3,
                column: 16,
              },
            },
          ],
          _collect: {},
        },
        returnType: {
          variant: "NamedDatatype",
          name: "i32",
          sourceloc: {
            filename: "src/Parser/Parser.test.ts",
            line: 2,
            column: 19,
          },
          generics: [],
          nested: undefined,
          _collect: {},
        },
        sourceloc: {
          filename: "src/Parser/Parser.test.ts",
          line: 2,
          column: 12,
        },
        _collect: {},
        _semantic: {},
      },
    ])(),
  }),
  (): StageTest<string, any> => ({
    name: "Simple generic function",
    input: `
            foo<T>(): T => {}
            `,
    expectedOutput: (() => [
      {
        variant: "FunctionDefinition",
        export: false,
        externLanguage: 0,
        params: [],
        generics: [
          {
            variant: "GenericParameter",
            name: "T",
          },
        ],
        name: "foo",
        ellipsis: false,
        funcbody: {
          variant: "Scope",
          sourceloc: {
            filename: "src/Parser/Parser.test.ts",
            line: 2,
            column: 27,
          },
          statements: [],
          _collect: {},
        },
        returnType: {
          variant: "NamedDatatype",
          name: "T",
          sourceloc: {
            filename: "src/Parser/Parser.test.ts",
            line: 2,
            column: 22,
          },
          generics: [],
          nested: undefined,
          _collect: {},
        },
        sourceloc: {
          filename: "src/Parser/Parser.test.ts",
          line: 2,
          column: 12,
        },
        _collect: {},
        _semantic: {},
      },
    ])(),
  }),
];

export async function runParseTests() {
  const config: ModuleConfig = {} as any;
  const parseFunction = (input: string) =>
    Parser.parseTextToAST(config, input, "src/Parser/Parser.test.ts");
  await runStageTests("Parser", parseFunction, tests);
}

// ---------------------------------------------------------------------------
// Both parsers, side by side
//
// The native parser (compiler/haze-parser) is what every build uses; ANTLR is
// the specification it is checked against, as scripts/parser-equivalence.ts
// does over every file in the repository. Syntax that no file uses yet is
// only covered here: each case must come out of both parsers identical, or be
// rejected by both with the same H1000 at the same place.
// ---------------------------------------------------------------------------

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILENAME = "parser-test.hz";

let nativeServer: NativeParserServer | null = null;

type Outcome = { ast: unknown } | { error: unknown };

function parseWithAntlr(source: string): Outcome {
  // A syntax error is printed before it is thrown; the thrown error is what
  // these tests compare.
  setDiagnosticSink(() => {});
  try {
    return {
      ast: Parser.parseTextToAST({} as ModuleConfig, source, FILENAME),
    };
  } catch (e) {
    return { error: e };
  } finally {
    setDiagnosticSink(null);
  }
}

async function parseWithNative(source: string): Promise<Outcome> {
  if (!nativeServer) {
    throw new Error("the native parser server was not started");
  }
  try {
    return { ast: await nativeServer.parseText(source, FILENAME) };
  } catch (e) {
    return { error: e };
  }
}

/** Parses with both, requires identical ASTs, and returns the AST. */
async function parseBoth(source: string): Promise<unknown> {
  const antlr = parseWithAntlr(source);
  const native = await parseWithNative(source);
  if ("error" in antlr) {
    throw antlr.error;
  }
  if ("error" in native) {
    throw native.error;
  }
  expect(diffAST(antlr.ast, native.ast)).toEqual([]);
  return antlr.ast;
}

/** Both reject with the same syntax error; returns it. */
async function rejectBoth(source: string) {
  const describeError = (outcome: Outcome) => {
    expect("error" in outcome).toBe(true);
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(CompilerError);
    const e = error as CompilerError;
    return {
      code: e.code,
      message: e.rawMessage,
      line: e.loc?.start.line,
      column: e.loc?.start.column,
    };
  };
  const antlr = describeError(parseWithAntlr(source));
  const native = describeError(await parseWithNative(source));
  expect(native).toEqual(antlr);
  expect(antlr.code).toBe(HazeErrorCode.SyntaxError);
  return antlr;
}

/** Every FunctionTypeExpr in an AST, in no particular order. */
function functionTypes(ast: unknown): ASTFunctionTypeExpr[] {
  const found: ASTFunctionTypeExpr[] = [];
  const stack: unknown[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") {
      continue;
    }
    if ((node as { variant?: unknown }).variant === "FunctionTypeExpr") {
      found.push(node as ASTFunctionTypeExpr);
    }
    stack.push(...Object.values(node as Record<string, unknown>));
  }
  return found;
}

function countMarked(ast: unknown) {
  const types = functionTypes(ast);
  return {
    externC: types.filter((t) => t.externLanguage === EExternLanguage.Extern_C)
      .length,
    haze: types.filter((t) => t.externLanguage === undefined).length,
  };
}

/** Starts the native parser server for the enclosing describe block. */
function useBothParsers() {
  beforeAll(() => {
    // Rebuilds the native parser only when its sources changed.
    if (!ensureNativeParser(REPO_ROOT)) {
      throw new Error(nativeParserBuildFailure());
    }
    setParserMode("antlr", REPO_ROOT);
    nativeServer = new NativeParserServer(REPO_ROOT);
    nativeServer.start();
  }, 600_000);

  afterAll(() => {
    nativeServer?.stop();
    nativeServer = null;
  });
}

describe("`type` as a name, in both parsers", () => {
  useBothParsers();

  // `type` is a keyword (`type X = ...`), and still a name wherever a member
  // or a function is named (memberNameId in the grammar, memberName() in the
  // native parser).
  const positions: [string, string][] = [
    ["method", "struct S { mut fn type(text: str) {} }"],
    ["free function", "fn type(text: str) {}"],
    ["generic free function", "fn type<T>(t: T) {}"],
    ["data member", "struct S { type: str; }"],
    ["anonymous struct member", "type A = { type: str, n: i32 };"],
    ["tagged union tag", "type U = union { type: i32, other: str };"],
    ["member access and call", 'fn f(s: S) { s.type("x"); let t = s.type; }'],
    ["struct literal key", "fn f() { let s = S { type: 1 }; }"],
  ];

  for (const [position, source] of positions) {
    test(position, async () => {
      const ast = await parseBoth(source);
      const text = JSON.stringify(ast, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value
      );
      expect(text).toMatch(/"(name|tag|member|key)":"type"/);
    });
  }
});

type FunctionTypeNode = {
  variant: string;
  returnType: { variant: string };
  types: { variant: string }[];
};

describe("function types return a union, in both parsers", () => {
  useBothParsers();

  // As in TypeScript: `() => A | B` returns `A | B`; a union with a function
  // in it wraps the function, `(() => A) | B`.
  const datatype = async (source: string) =>
    ((await parseBoth(source)) as { datatype: FunctionTypeNode }[])[0]
      .datatype;

  test("`() => A | B` returns A | B", async () => {
    const type = await datatype("type T = () => A | none;");
    expect(type.variant).toBe("CallableTypeExpr");
    expect(type.returnType.variant).toBe("BinaryUnionTypeExpr");
  });

  test("`(a: i32) -> A | B` returns A | B", async () => {
    const type = await datatype("type T = (a: i32) -> A | none;");
    expect(type.variant).toBe("FunctionTypeExpr");
    expect(type.returnType.variant).toBe("BinaryUnionTypeExpr");
  });

  test("a wrapped function is a member of the union", async () => {
    const type = await datatype("type T = (() => A) | none;");
    expect(type.variant).toBe("BinaryUnionTypeExpr");
    expect(type.types[0].variant).toBe("CallableTypeExpr");
  });

  test("a function returning a function returning A | B", async () => {
    const type = (await datatype(
      "type T = () => () => A | none;"
    )) as unknown as { returnType: FunctionTypeNode };
    expect(type.returnType.variant).toBe("CallableTypeExpr");
    expect(type.returnType.returnType.variant).toBe("BinaryUnionTypeExpr");
  });

  test("a requires block after the union", async () => {
    const type = await datatype("type T = () => A | none :: pure;");
    expect(type.returnType.variant).toBe("BinaryUnionTypeExpr");
  });

  test("a struct member, as TextInput's caretBox", async () => {
    await parseBoth("struct S { caretBox: () => Box | none; }");
  });
});

// Malformed source with non-ASCII text where the native parser cut token
// text from inside a code point: a stray multi-byte character became a
// one-byte token, and an unterminated regex literal had every body byte cut
// out as a flag. The server panicked ("Bytes.string: the bytes are not valid
// UTF-8") instead of reporting the syntax error.
describe("non-ASCII text in malformed source, in the native parser", () => {
  useBothParsers();

  for (const [source, message] of [
    ["fn main(): int { let \u20acx = 1; return 0; }", "Unexpected character"],
    ["fn \u20ac() {}", "Unexpected character"],
    ["fn main(): int { let x = 1 \u20ac 2; return 0; }", "Unexpected character"],
    ['fn main(): int { let x = r"\u00e9\n; return 0; }', "Unterminated regex literal"],
  ]) {
    test(source, async () => {
      const outcome = await parseWithNative(source);
      expect("error" in outcome).toBe(true);
      const error = (outcome as { error: unknown }).error;
      expect(error).toBeInstanceOf(CompilerError);
      expect((error as CompilerError).rawMessage).toBe(message);
    });
  }

  test("the server still parses afterwards", async () => {
    expect("ast" in (await parseWithNative("fn f() {}"))).toBe(true);
  });
});

describe("extern C function types, in both parsers", () => {
  useBothParsers();

  // [position, source, extern C function types, Haze function types]
  const positions: [string, string, number, number][] = [
    ["type alias", "type F = extern C (a: i32) -> i32;", 1, 0],
    [
      "extern C type alias",
      "extern C type F = extern C (a: i32, b: cptr) -> void;",
      1,
      0,
    ],
    [
      "extern C declaration: parameter and return type",
      "extern C fn f(cb: extern C (x: i32) -> i32): extern C () -> void;",
      2,
      0,
    ],
    [
      "extern C function with a body",
      "extern C fn f(cb: extern C (x: i32) -> i32): i32 { return cb(1); }",
      1,
      0,
    ],
    [
      "Haze function: parameter and return type",
      "fn f(cb: extern C (x: i32) -> i32): extern C () -> i32 { return g; }",
      2,
      0,
    ],
    [
      "struct fields",
      "struct S { cb: extern C (ud: cptr) -> void; maybe: (extern C () -> void) | none = none }",
      2,
      0,
    ],
    [
      "extern C struct field",
      "extern C struct T { fn_: extern C (a: i32) -> i32; }",
      1,
      0,
    ],
    [
      "methods",
      "struct M { fn set(cb: extern C () -> void): extern C () -> void { return cb; } static fn s(x: extern C (a: i32) -> i32) {} }",
      3,
      0,
    ],
    [
      "generic arguments",
      "fn h() { let a: Array<extern C () -> void> = []; let b = foo<extern C () -> void>(x); }",
      2,
      0,
    ],
    [
      "generic function",
      "fn gen<T>(cb: extern C (x: T) -> T): T { return cb(x); }",
      1,
      0,
    ],
    [
      "variables",
      "let g: extern C () -> void = h; fn v() { let l: extern C () -> void = h; }",
      2,
      0,
    ],
    [
      "lambda parameters",
      "fn l() { let a = (cb: extern C () -> void) => cb(); let b = (cb: extern C () -> void) -> { cb(); }; }",
      2,
      0,
    ],
    [
      "casts and type tests",
      "fn c() { let p = x as extern C () -> void; let q = y is extern C () -> void; }",
      2,
      0,
    ],
    [
      "unions",
      "type U = none | (extern C () -> void) | (extern C (a: i32) -> i32);",
      2,
      0,
    ],
    [
      "tagged union member",
      "fn tu(a: union { x: extern C () -> void, y: i32 }) {}",
      1,
      0,
    ],
    [
      "arrays",
      "type A = []extern C () -> void; type B = [4]extern C () -> void;",
      2,
      0,
    ],
    [
      "nested",
      "type N = extern C (cb: extern C () -> void) -> extern C () -> i32;",
      3,
      0,
    ],
    [
      "inside Haze function types",
      "type H = () -> extern C () -> void; type K = (cb: extern C () -> void) => extern C () -> void;",
      3,
      1,
    ],
    [
      "immediate parameter",
      "type I = (cb: immediate extern C () -> void) -> void;",
      1,
      1,
    ],
    [
      "statement alias and type value",
      "fn st() { type L = extern C () -> void; let t = type extern C () -> void; }",
      2,
      0,
    ],
    [
      "namespace and #source",
      'namespace ns { export type CB = extern C (ud: cptr) -> void; } #source "f.hz:3:1" { type S = extern C () -> void; }',
      2,
      0,
    ],
  ];

  for (const [position, source, externC, haze] of positions) {
    test(position, async () => {
      expect(countMarked(await parseBoth(source))).toEqual({
        externC: externC,
        haze: haze,
      });
    });
  }

  test("the node: parameters, variadic, requires block, span from `extern`", async () => {
    const ast = (await parseBoth(
      "type X = extern C (fmt: ccstr, ...) -> i32 :: pure;"
    )) as { datatype: ASTFunctionTypeExpr }[];
    const type = ast[0].datatype;
    expect(type.variant).toBe("FunctionTypeExpr");
    expect(type.externLanguage).toBe(EExternLanguage.Extern_C);
    expect(type.params.length).toBe(1);
    expect(type.ellipsis).toBe(true);
    expect(type.requires.pure).toBe(true);
    expect(type.sourceloc.start).toEqual({ line: 1, column: 9 });
  });

  test("as every function type, `-> A | B` returns A | B", async () => {
    const ast = (await parseBoth("type U = extern C () -> void | none;")) as {
      datatype: FunctionTypeNode & { externLanguage: EExternLanguage };
    }[];
    expect(ast[0].datatype.variant).toBe("FunctionTypeExpr");
    expect(ast[0].datatype.externLanguage).toBe(EExternLanguage.Extern_C);
    expect(ast[0].datatype.returnType.variant).toBe("BinaryUnionTypeExpr");
  });

  test("a wrapped extern C function is a member of the union", async () => {
    const ast = (await parseBoth(
      "type U = (extern C () -> void) | none;"
    )) as { datatype: FunctionTypeNode }[];
    expect(ast[0].datatype.variant).toBe("BinaryUnionTypeExpr");
    expect(ast[0].datatype.types[0].variant).toBe("FunctionTypeExpr");
  });

  test("Haze function types carry no marker", async () => {
    const ast = await parseBoth(
      "type H = (a: i32) -> i32; type C = (a: i32) => i32;"
    );
    expect(countMarked(ast)).toEqual({ externC: 0, haze: 1 });
  });

  test("error: `=>` after `extern C`", async () => {
    const error = await rejectBoth("type X = extern C (a: i32) => i32;");
    expect(error.message).toContain("'->', not '=>'");
    expect([error.line, error.column]).toEqual([1, 27]);
  });

  test("error: `=>` after `extern C`, on a later line", async () => {
    const error = await rejectBoth(
      "struct S {\n    cb: extern C () => void;\n}"
    );
    expect(error.message).toContain("'->', not '=>'");
    expect([error.line, error.column]).toEqual([2, 20]);
  });

  test("error: a language other than C", async () => {
    const error = await rejectBoth("fn q(cb: extern Rust (a: i32) -> i32) {}");
    expect(error.message).toContain("unknown language 'Rust'");
    expect([error.line, error.column]).toEqual([1, 16]);
  });

  test("error: no language", async () => {
    const error = await rejectBoth("type X = extern (a: i32) -> i32;");
    expect(error.message).toContain("expected 'C' after 'extern'");
    expect([error.line, error.column]).toEqual([1, 16]);
  });
});

/** Every node of one variant in an AST, in walk order. */
function nodesOf(ast: unknown, variant: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const walk = (node: unknown) => {
    if (node === null || typeof node !== "object") {
      return;
    }
    const record = node as Record<string, unknown>;
    if (record["variant"] === variant) {
      found.push(record);
    }
    for (const [key, value] of Object.entries(record)) {
      if (key !== "sourceloc") {
        walk(value);
      }
    }
  };
  walk(ast);
  return found;
}

describe("tuples, in both parsers (docs/tuples.md)", () => {
  useBothParsers();

  const tupleSizes = async (source: string, variant: string) =>
    nodesOf(await parseBoth(source), variant).map(
      (n) => (n["elements"] as unknown[]).length
    );

  test("values: (), (a,), (a, b), (a, b,), nested", async () => {
    const sizes = await tupleSizes(
      "fn f() { let a = (); let b = (x,); let c = (x, y); let d = (x, y,); let e = ((x, y), z); }",
      "TupleLiteralExpr"
    );
    expect(sizes).toEqual([0, 1, 2, 2, 2, 2]);
  });

  test("values: (a) is only parentheses", async () => {
    const ast = await parseBoth("fn f() { let a = (x); let b = ((x)); }");
    expect(nodesOf(ast, "TupleLiteralExpr")).toEqual([]);
    expect(nodesOf(ast, "ParenthesisExpr").length).toBe(3);
  });

  test("types: (), (T,), (A, B), nested; (T) is only parentheses", async () => {
    const sizes = await tupleSizes(
      "type A = (); type B = (int,); type C = (int, str); type D = ((int, str), bool,); type E = (int);",
      "TupleTypeExpr"
    );
    expect(sizes).toEqual([0, 1, 2, 2, 2]);
  });

  test("types: function types keep their parentheses", async () => {
    const ast = await parseBoth(
      "type F = () => int; type G = (a: int, b: str) => (int, str); type H = (t: (int, str)) -> ();"
    );
    // `=>` makes a callable type, `->` a function type.
    expect(nodesOf(ast, "CallableTypeExpr").length).toBe(2);
    expect(nodesOf(ast, "FunctionTypeExpr").length).toBe(1);
    expect(
      nodesOf(ast, "TupleTypeExpr").map((n) => (n["elements"] as []).length)
    ).toEqual([2, 2, 0]);
  });

  test("lambdas keep their parameter lists; a parameter may take a tuple", async () => {
    const ast = await parseBoth(
      "fn f() { let a = (p: (int, str), d) => {}; let b = (x, y) => x; let c = () => 1; let d = (x): (int, str) => (x, \"s\"); }"
    );
    expect(nodesOf(ast, "LambdaExpr").length).toBe(4);
    expect(
      nodesOf(ast, "TupleTypeExpr").map((n) => (n["elements"] as []).length)
    ).toEqual([2, 2]);
    expect(
      nodesOf(ast, "TupleLiteralExpr").map((n) => (n["elements"] as []).length)
    ).toEqual([2]);
  });

  test("calls keep their argument lists; a tuple argument has its own parentheses", async () => {
    const ast = await parseBoth("fn f() { g((1, 2)); g(1, 2); }");
    const calls = nodesOf(ast, "ExprCallExpr");
    expect(calls.map((c) => (c["arguments"] as []).length)).toEqual([1, 2]);
    expect(nodesOf(ast, "TupleLiteralExpr").length).toBe(1);
  });

  test("destructuring: let, const, one name with its comma, an annotation", async () => {
    const ast = await parseBoth(
      "fn f() { let (a, b) = t; const (c,) = t; let (d, e,): (int, str) = t; }"
    );
    const statements = nodesOf(ast, "TupleDestructuringStatement");
    expect(statements.map((s) => s["names"])).toEqual([
      ["a", "b"],
      ["c"],
      ["d", "e"],
    ]);
    expect(nodesOf(ast, "TupleTypeExpr").length).toBe(1);
  });

  test("destructuring: one name without its comma, or none, is rejected", async () => {
    for (const source of ["fn f() { let (a) = t; }", "fn f() { let () = t; }"]) {
      expect("error" in parseWithAntlr(source)).toBe(true);
      expect("error" in (await parseWithNative(source))).toBe(true);
    }
  });
});

describe("string literals are UTF-8 text, in both parsers", () => {
  useBothParsers();

  // `\x` and octal escapes are raw bytes, which must make whole UTF-8
  // characters; `\u` / `\U` name a code point. The value is what both parsers
  // agree on, as text.
  const accepted: [string, string, string][] = [
    ["two-byte \\x run", String.raw`"\xC3\xA9"`, "é"],
    ["four-byte \\x run", String.raw`"\xF0\x9F\x98\x80"`, "😀"],
    ["ASCII by \\x and octal", String.raw`"a\x41\101"`, "aAA"],
    ["\\u and \\U", String.raw`"é\U0001F600"`, "é😀"],
    ["octal bytes", String.raw`"\303\251"`, "é"],
    ["starts with a combining mark (escaped)", '"́x"', "́x"],
    ["starts with a combining mark (literal)", '"́x"', "́x"],
    ["f-string text", String.raw`f"\xC3\xA9{x}"`, "é"],
    ["an escaped U+FEFF", String.raw`"\xEF\xBB\xBFx"`, "\uFEFFx"],
    ["\\u after escaped bytes", String.raw`"\xC3\xA9\u00E9"`, "éé"],
  ];

  for (const [name, literal, value] of accepted) {
    test(`accepts ${name}`, async () => {
      const ast = await parseBoth(`fn f() { let s = ${literal}; }`);
      expect(JSON.stringify(ast)).toContain(JSON.stringify(value));
    });
  }

  const rejected: [string, string, string][] = [
    ["a cut-off character", String.raw`"\xC3"`, "end inside a UTF-8 character"],
    ["a cut-off character before text", String.raw`"\xC3x"`, "end inside a UTF-8 character"],
    ["a byte that starts no character", String.raw`"\xFF"`, "are not UTF-8"],
    ["a stray continuation byte", String.raw`"\x80"`, "are not UTF-8"],
    ["an overlong form", String.raw`"\xE0\x80\xA9"`, "are not UTF-8"],
    ["an encoded surrogate", String.raw`"\xED\xA0\x80"`, "are not UTF-8"],
    ["a \\u surrogate", String.raw`"\uD800"`, "names a surrogate"],
    ["a \\U past U+10FFFF", String.raw`"\U00110000"`, "no code point at all"],
    ["an octal escape past one byte", String.raw`"\777"`, "larger than one byte"],
    ["a cut-off character in f-string text", String.raw`f"\xC3{x}"`, "end inside a UTF-8 character"],
    // A sequence is not UTF-8 from its first wrong byte on, cut off or not.
    ["a cut-off overlong form", String.raw`"\xE0\x80"`, "are not UTF-8"],
    ["a cut-off surrogate", String.raw`"\xED\xA0"`, "are not UTF-8"],
    ["a \\u after a cut-off character", String.raw`"\xC3\u00E9"`, "end inside a UTF-8 character"],
    ["the first problem stands", String.raw`"\xFF\xC3"`, "are not UTF-8"],
  ];

  for (const [name, literal, problem] of rejected) {
    test(`rejects ${name}`, async () => {
      const source = `fn f() { let s = ${literal}; }`;
      const describeError = (outcome: Outcome) => {
        expect("error" in outcome).toBe(true);
        const e = (outcome as { error: unknown }).error as CompilerError;
        expect(e).toBeInstanceOf(CompilerError);
        return {
          message: e.rawMessage,
          line: e.loc?.start.line,
          column: e.loc?.start.column,
        };
      };
      const antlr = describeError(parseWithAntlr(source));
      const native = describeError(await parseWithNative(source));
      expect(native).toEqual(antlr);
      expect(antlr.message).toStartWith("This string literal is not valid text: ");
      expect(antlr.message).toContain(problem);
    });
  }
});
