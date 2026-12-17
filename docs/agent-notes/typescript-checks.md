# TypeScript checks

How to type-check the compiler, its tests and scripts, and what each config guards.

Verified 2026-12-17 against async-runtime ae7de2a5 plus the uncommitted tsc fixes.

- `bunx tsc -p .` (tsconfig.json): src, scripts, stdlib, fuzzymatchtest with Bun's types
  (`@types/bun`, pinned devDependency); `**/__haze__` excluded (scratch projects there hold
  broken .ts files that stopped tsc before any semantic check). noEmit: Bun and esbuild run the
  sources, tsc only checks.
- `bunx tsc -p tsconfig.node.json`: src without tests and without Bun's types. The compiler must
  also run under Node (scripts/build.js); an unguarded Bun API is a type error here. A Bun-only
  fast path declares its own optional `Bun` (src/ModuleCompiler/FileStamps.ts).
- `codeeditor/syntax-engine` and `extension/` are packages of their own: `bun install`, then
  `bunx tsc -p .` in the folder (extension: `--noEmit`).
- No gate step runs these; run all of them after TypeScript changes.
- The generated ANTLR listener needs its ParseTreeListener import type-only
  (verbatimModuleSyntax); scripts/generate-parser.ts (`bun run generate-parser`) rewrites it after
  generating. An autogen/ generated before that keeps the value import until regenerated.
