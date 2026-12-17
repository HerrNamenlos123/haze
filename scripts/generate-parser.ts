// Generates the ANTLR parser from HazeLexer.g4 and HazeParser.g4 into
// src/Parser/grammar/autogen/ (gitignored); `bun run generate-parser`.
// src/Parser/AntlrGrammar.ts decides when it runs.
//
// ANTLR's TypeScript template imports ParseTreeListener, an interface, as a
// value; under verbatimModuleSyntax (tsconfig.json) that is a type error. It
// is the same in antlr4ng-cli 2.0.0 (final, deprecated) and its successor
// antlr-ng 1.0.11, so the import is made type-only here, after generation.

import * as child_process from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const grammarDir = path.join(repoRoot, "src", "Parser", "grammar");

const generated = child_process.spawnSync(
  "npx antlr4ng-cli -Dlanguage=TypeScript -visitor HazeLexer.g4 HazeParser.g4 -o autogen",
  { cwd: grammarDir, stdio: "inherit", shell: true }
);
if (generated.status !== 0) {
  process.exit(generated.status ?? 1);
}

const listenerPath = path.join(grammarDir, "autogen", "HazeParserListener.ts");
const valueImport =
  'import { ErrorNode, ParseTreeListener, ParserRuleContext, TerminalNode } from "antlr4ng";';
const typeImport =
  'import { ErrorNode, type ParseTreeListener, ParserRuleContext, TerminalNode } from "antlr4ng";';
const listener = fs.readFileSync(listenerPath, "utf8");
if (listener.split(valueImport).length !== 2) {
  console.error(
    `${listenerPath}: the generated import of ParseTreeListener is not the expected line; ` +
      `update scripts/generate-parser.ts for the new ANTLR template.`
  );
  process.exit(1);
}
fs.writeFileSync(listenerPath, listener.replace(valueImport, typeImport), "utf8");
