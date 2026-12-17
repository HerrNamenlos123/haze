import {
  BaseErrorListener,
  CharStream,
  CommonTokenStream,
  Interval,
  type ParserRuleContext,
  type TerminalNode,
} from "antlr4ng";
import {
  type ASTAggregateLiteralElement,
  type ASTRoot,
  type ASTAggregateLiteralExpr,
  type ASTArraySubscriptExpr,
  type ASTAttemptExpr,
  type ASTBinaryExpr,
  type ASTBinaryUnionTypeExpr,
  type ASTBlockScopeExpr,
  type ASTBreakStatement,
  type ASTCallableTypeExpr,
  type ASTConstTypeExpr,
  type ASTContinueStatement,
  type ASTDynamicArrayTypeExpr,
  type ASTEnumDefinition,
  type ASTEnumValueDefinition,
  type ASTErrorPropagationExpr,
  type ASTExplicitCastExpr,
  type ASTExpr,
  type ASTExprAsFuncbody,
  type ASTExprAssignmentExpr,
  type ASTExprCallExpr,
  type ASTExprComptimeMemberAccess,
  type ASTExprIsTypeExpr,
  type ASTExprMemberAccess,
  type ASTExprStatement,
  type ASTForEachStatement,
  type ASTForStatement,
  type ASTFStringExpr,
  type ASTFuncBody,
  type ASTFunctionDefinition,
  type ASTFunctionOverloading,
  type ASTFunctionRequiresBlock,
  type ASTFunctionTypeExpr,
  type ASTGlobalVariableDefinition,
  type ASTIfStatement,
  type ASTInlineCStatement,
  type ASTRefTypeExpr,
  type ASTStackrefTypeExpr,
  type ASTImmediateTypeExpr,
  type ASTAtomicTypeExpr,
  type ASTCrossthreadTypeExpr,
  type ASTLambda,
  type ASTLambdaExpr,
  type ASTLiteralExpr,
  type ASTMetaAnnotationItem,
  type ASTModuleImport,
  type ASTModuleNamespaceDefinition,
  type ASTMutTypeExpr,
  type ASTNamespaceDefinition,
  type ASTNodiscardTypeExpr,
  type ASTOptionalChainingExprMemberAccess,
  type ASTParam,
  type ASTParenthesisExpr,
  type ASTTupleDestructuringStatement,
  type ASTTupleLiteralExpr,
  type ASTTupleTypeExpr,
  type ASTPostIncrExpr,
  type ASTPreIncrExpr,
  type ASTSpreadExpr,
  type ASTRaiseStatement,
  type ASTReturnStatement,
  type ASTScope,
  type ASTStatement,
  type ASTStaticArrayTypeExpr,
  type ASTStructDefinition,
  type ASTStructMemberDefinition,
  type ASTSubscriptIndexExpr,
  type ASTSymbolImport,
  type ASTSymbolValueExpr,
  type ASTTaggedUnionTypeExpr,
  type ASTTernaryExpr,
  type ASTAliasDef,
  type ASTAnonStructType,
  type ASTTypeOfExpr,
  type ASTTypeValueExpr,
  type ASTUnaryExpr,
  type ASTVariableDefinitionStatement,
  type ASTWhileStatement,
  EAssignmentOperation,
  EBinaryOperation,
  EDatatypeMutability,
  EStorageClass,
  EExternLanguage,
  EGlobalStorage,
  EIncrOperation,
  ELiteralUnit,
  EOverloadedOperator,
  EUnaryOperation,
  EVariableMutability,
} from "../shared/AST";
import type { ModuleConfig } from "../shared/Config";
import {
  EMethodType,
  EPrimitive,
  EVariableContext,
  type LiteralValue,
} from "../shared/common";
import {
  assert,
  CompilerError,
  InternalError,
  printErrorMessage,
  type SourceLoc,
  SyntaxError,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { normalizeLineEndings } from "../shared/Text";
import { HazeLexer } from "./grammar/autogen/HazeLexer";
import {
  type AdditiveContext,
  type AggregateLiteralElementContext,
  type ArrayExprContext,
  type AssignmentContext,
  type AttemptStatementContext,
  type BooleanConstantContext,
  type BraceExprContext,
  type BreakStatementContext,
  type CInjectDirectiveContext,
  type CInlineStatementContext,
  type ComparisonContext,
  type ComptimeIfStatementContext,
  type ContinueStatementContext,
  type DoScopeContext,
  type DoStatementContext,
  type EnumContentContext,
  type EnumDefinitionContext,
  type EqualityContext,
  type ExprAsFuncbodyContext,
  type ExprStatementContext,
  type FloatLiteralContext,
  type FloatUnitLiteralContext,
  type ForEachStatementContext,
  type ForStatementContext,
  type FromImportStatementContext,
  type FunctionDefinitionContext,
  type GlobalDeclarationContext,
  type GlobalDeclarationWithSourceContext,
  type StatementWithSourceContext,
  type GlobalVariableDefinitionContext,
  HazeParser,
  type HexIntegerLiteralContext,
  type IfLetStatementConditionContext,
  type IfStatementConditionContext,
  type IfStatementContext,
  type ImportStatementContext,
  type IntegerLiteralContext,
  type IntegerUnitLiteralContext,
  type LambdaContext,
  type LambdaParamContext,
  type LambdaParamsContext,
  type LogicalContext,
  type NullishContext,
  type MetaAnnotationContext,
  type MetaAnnotationItemContext,
  type ModuleNamespaceDefinitionContext,
  type MultiplicativeContext,
  type NameExprContext,
  type NameSegmentContext,
  type NamespaceDefinitionContext,
  type NestedStructDefinitionContext,
  type ParamContext,
  type ParamsContext,
  type PostfixExprContext,
  type PrefixExprContext,
  type SpreadExprContext,
  type PrimaryExprContext,
  type ProgContext,
  type RaiseStatementContext,
  type RawScopeContext,
  type RegexLiteralContext,
  type RequiresBlockContext,
  type ReturnStatementContext,
  type SingleFStringContext,
  type SourceLocationPrefixRuleContext,
  type StringConstantContext,
  type StructContentWithSourcelocContext,
  type StructDefinitionContext,
  type StructMemberContext,
  type StructMethodContext,
  type SubscriptExprContext,
  type TernaryContext,
  type TopLevelDeclarationsContext,
  type TripleFStringContext,
  type TripleStringConstantContext,
  type AnonStructMemberContext,
  type AnonStructTypeContext,
  type StructMemberInferredContext,
  type TypeAliasDirectiveContext,
  type TypeAliasStatementContext,
  type TypeExprContext,
  type TypeExprModifiedContext,
  type TypeExprPrimaryContext,
  type TupleDestructuringStatementRuleContext,
  type TupleExprContext,
  type TupleTypeContext,
  type TypeExprSimpleContext,
  type TypeExprUnionContext,
  VariableConstContext,
  type VariableCreationStatementContext,
  type VariableCreationStatementRuleContext,
  VariableLetContext,
  type WhileLetStatementContext,
  type WhileStatementContext,
} from "./grammar/autogen/HazeParser";
import { HazeParserListener } from "./grammar/autogen/HazeParserListener";
import { REGENERATE_COMMAND, isAntlrParserCurrent } from "./AntlrGrammar";
import { parseTextNativeSync } from "./NativeParser";
import {
  assertASTsEqual,
  getParserMode,
  getParserRepoRoot,
  nativeParserAvailable,
  parseTextNativeAsync,
} from "./ParserMode";

type IfStatementCondition =
  | {
      type: "expr";
      expr: ASTExpr;
    }
  | {
      type: "let";
      name: string;
      datatype: ASTExpr | null;
      letExpr: ASTExpr;
      guardExpr: ASTExpr | null;
    };

export namespace Parser {
  class HazeErrorListener extends BaseErrorListener {
    filename: string;
    // The parser keeps its own `numberOfSyntaxErrors`, but the *lexer* does
    // not: a character no lexer rule matches was reported here and then
    // silently dropped, and the parse went on to "succeed" over a token stream
    // with a hole in it. `stdlib/hzui/src/hzui.hz` uses `^`, which is in
    // neither grammar, and ANTLR accepted the file anyway -- while the native
    // parser correctly rejected it. Counting lexer errors here is what makes
    // the two agree, and what makes ANTLR usable as an oracle at all (§8.3).
    errors = 0;

    constructor(filename: string) {
      super();
      this.filename = filename;
    }

    syntaxError(
      _recognizer: any,
      _offendingSymbol: any,
      line: number,
      column: number,
      msg: string,
      _e: any
    ) {
      this.errors++;
      printErrorMessage(
        msg,
        { filename: this.filename, start: { line: line, column: column } },
        HazeErrorCode.SyntaxError
      );
    }
  }

  function parse(
    text: string,
    listener: ASTBuilder,
    errorListenerFilename: string
  ) {
    const errorListener = new HazeErrorListener(errorListenerFilename);
    const inputStream = CharStream.fromString(text);
    const lexer = new HazeLexer(inputStream);
    lexer.removeErrorListeners();
    lexer.addErrorListener(errorListener);

    const tokenStream = new CommonTokenStream(lexer);
    const parser = new HazeParser(tokenStream);
    parser.removeErrorListeners();
    parser.addErrorListener(errorListener);

    parser.buildParseTrees = true; // Listener mode instead of Visitor mode: TODO: FIX
    parser.setProfile(true);

    parser.addParseListener(listener);

    parser.prog();
    if (parser.numberOfSyntaxErrors !== 0 || errorListener.errors !== 0) {
      throw new SyntaxError();
    }
  }

  /**
   * Checked once. A stale generated parser cannot be repaired from here -- the
   * module was imported at start-up, so regenerating on disk changes nothing
   * until the process restarts -- so this reports rather than repairs. The
   * bootstrap path regenerates ahead of the child that needs it; see
   * AntlrGrammar.ensureAntlrParserCurrent.
   */
  let antlrGrammarChecked = false;

  function assertAntlrParserCurrent() {
    if (antlrGrammarChecked) {
      return;
    }
    antlrGrammarChecked = true;
    if (isAntlrParserCurrent(getParserRepoRoot())) {
      return;
    }
    throw new Error(
      `The generated ANTLR parser is older than the grammar it comes from ` +
        `(src/Parser/grammar/*.g4).\n` +
        `A stale one is not a slower parser, it is a different language: it ` +
        `rejects syntax the grammar now accepts.\n` +
        `Run: ${REGENERATE_COMMAND}   (needs a Java runtime)`
    );
  }

  function parseWithANTLR(
    config: ModuleConfig,
    text: string,
    filename: string
  ) {
    assertAntlrParserCurrent();
    const listener = new ASTBuilder(config, filename);
    parse(text, listener, filename);
    return listener.result();
  }

  /**
   * Parse Haze source into an AST.
   *
   * Which implementation runs is controlled by the parser mode (see
   * ParserMode.ts and the --parser flag):
   *   antlr   this file's ANTLR-based parser
   *   native  the hand-written parser in compiler/haze-parser (much faster)
   *   assert  both, requiring the results to be identical
   *
   * `antlr` is only ever reached by an explicit `--parser antlr`: an
   * unavailable native parser is a hard error rather than a silent, slower and
   * differently-behaving fallback (see nativeParserAvailable).
   *
   * Source is text, so its line endings are normalized first (CRLF and a lone
   * CR become LF, see normalizeLineEndings): both parsers only ever see LF.
   */
  export function parseTextToAST(
    config: ModuleConfig,
    source: string,
    filename: string
  ) {
    const text = normalizeLineEndings(source);
    const mode = getParserMode();

    if (mode === "antlr") {
      return parseWithANTLR(config, text, filename);
    }
    nativeParserAvailable();

    if (mode === "native") {
      return parseTextNativeSync(getParserRepoRoot(), text, filename);
    }

    // assert: both parsers must agree, on every single file.
    const reference = parseWithANTLR(config, text, filename);
    const candidate = parseTextNativeSync(getParserRepoRoot(), text, filename);
    assertASTsEqual(filename, reference, candidate);
    return reference;
  }

  /**
   * Async form of parseTextToAST, used by the collection phase.
   *
   * This is the path worth taking wherever the caller can await: it talks to a
   * single long-lived parser process instead of spawning one per file, which
   * removes a process spawn (~5ms) and the runtime's start-up cost from every
   * file in the build.
   *
   * Callers that cannot await (synchronous CTFE, via collectImmediate) keep
   * using parseTextToAST above.
   */
  export async function parseTextToASTAsync(
    config: ModuleConfig,
    source: string,
    filename: string
  ): Promise<ASTRoot> {
    const text = normalizeLineEndings(source);
    const mode = getParserMode();

    if (mode === "antlr") {
      return parseWithANTLR(config, text, filename);
    }
    nativeParserAvailable();

    if (mode === "native") {
      return await parseTextNativeAsync(text, filename);
    }

    const reference = parseWithANTLR(config, text, filename);
    const candidate = await parseTextNativeAsync(text, filename);
    assertASTsEqual(filename, reference, candidate);
    return reference;
  }
}

import * as nodePath from "node:path";

// A #source override. `pin` relocates every node inside the block to one
// exact span (the historical behavior, used by generated import files).
// `offset` (line-only spec, "file:line") maps the block's contents
// line-by-line: the first line after the directive line corresponds to
// `line`, and columns pass through unchanged -- C's #line, essentially.
type SourcelocOverrideEntry =
  | { kind: "pin"; loc: SourceLoc }
  | { kind: "offset"; filename: string; line: number; anchorLine: number };

class ASTBuilder extends HazeParserListener {
  stack: any[] = [];
  private marks: number[] = [];
  sourcelocOverride: SourcelocOverrideEntry[] = [];
  private sourcelocOverridePending: boolean[] = [];

  debug = true;
  ruleTrace: string[] = [];

  constructor(
    public config: ModuleConfig,
    public filename: string
  ) {
    super();
  }

  enterEveryRule = (_ctx: ParserRuleContext) => {
    this.marks.push(this.stack.length);
  };

  exitEveryRule = (_ctx: ParserRuleContext) => {
    this.marks.pop();
  };

  private getMark(ctx: ParserRuleContext): number {
    // const mark = this.marks.pop();
    // console.log("Popping mark", ctx.constructor.name, this.getSource(ctx));
    const mark = this.marks[this.marks.length - 1];

    if (mark === undefined) {
      throw new InternalError(`Missing mark for ${ctx.constructor.name}`);
    }

    if (mark > this.stack.length) {
      throw new InternalError(
        `Invalid mark in ${ctx.constructor.name}: mark=${mark}, stack=${this.stack.length}`
      );
    }

    return mark;
  }

  result() {
    if (this.stack.length !== 1) {
      throw new Error("bad stack");
    }
    return this.stack[0];
  }

  loc(ctx: ParserRuleContext): SourceLoc {
    if (this.sourcelocOverride.length > 0) {
      const entry = this.sourcelocOverride[this.sourcelocOverride.length - 1];
      if (entry.kind === "pin") {
        return entry.loc;
      }
      // Offset mode: shift lines so that anchorLine + 1 (the first line
      // after the directive) maps to entry.line; keep columns.
      const delta = entry.line - (entry.anchorLine + 1);
      return {
        filename: entry.filename,
        start: {
          line: (ctx.start?.line ?? 0) + delta,
          column: ctx.start?.column ?? 0,
        },
        end: {
          line: (ctx.stop?.line ?? 0) + delta,
          column: ctx.stop?.column ?? 0,
        },
      };
    }

    return {
      filename: this.filename,
      start: {
        line: ctx.start?.line ?? 0,
        column: ctx.start?.column ?? 0,
      },
      end: {
        line: ctx.stop?.line ?? 0,
        column: ctx.stop?.column ?? 0,
      },
    };
  }

  exlang(
    ctx:
      | GlobalVariableDefinitionContext
      | FunctionDefinitionContext
      | StructDefinitionContext
      | TypeAliasDirectiveContext
      | EnumDefinitionContext
  ): EExternLanguage {
    if (!ctx._extern) {
      return EExternLanguage.None;
    }
    if (ctx._externLang?.getText() === "C") {
      return EExternLanguage.Extern_C;
    }
    return EExternLanguage.Extern;
  }

  globalStorage(ctx: GlobalVariableDefinitionContext): EGlobalStorage {
    if (ctx.TASKLOCAL()) {
      return EGlobalStorage.Task;
    }
    return ctx.GLOBAL() ? EGlobalStorage.Process : EGlobalStorage.Thread;
  }

  /**
   * `extern C (params) -> R` is the only marked function type. The grammar
   * also takes another language, none, and `=>`, so each mistake is named here.
   * These are syntax errors at the offending token, with the same message and
   * position as the native parser's (compiler/haze-parser typeExprModified).
   */
  private checkExternFunctionType(ctx: TypeExprModifiedContext) {
    const fail = (
      at: { line: number; column: number } | undefined | null,
      message: string
    ): never => {
      throw new CompilerError(
        message,
        {
          filename: this.filename,
          start: { line: at?.line ?? 0, column: at?.column ?? 0 },
        },
        HazeErrorCode.SyntaxError
      );
    };

    const lang = ctx._externLang;
    if (!lang) {
      fail(
        ctx.LB()?.symbol,
        "expected 'C' after 'extern' in a function type: 'extern C (...) -> R'"
      );
    } else if (lang.getText() !== "C") {
      fail(
        lang.start,
        `unknown language '${lang.getText()}' in a function type: only 'extern C (...) -> R' exists`
      );
    }
    if (ctx.DOUBLEARROW()) {
      fail(
        ctx.DOUBLEARROW()?.symbol,
        "an 'extern C' function type takes '->', not '=>': C cannot call a closure"
      );
    }
  }

  mutability(
    ctx:
      | GlobalVariableDefinitionContext
      | VariableCreationStatementRuleContext
      | TupleDestructuringStatementRuleContext
      | StructMemberContext
      | StructMemberInferredContext
  ): EVariableMutability {
    if (!ctx.variableMutabilitySpecifier) {
      return EVariableMutability.Default;
    }
    if (ctx.variableMutabilitySpecifier() instanceof VariableConstContext) {
      return EVariableMutability.Const;
    }
    if (ctx.variableMutabilitySpecifier() instanceof VariableLetContext) {
      return EVariableMutability.Let;
    }
    throw new InternalError(
      "Mutability field of variable is neither let nor const"
    );
  }

  private assignOpFromText(text: string): EAssignmentOperation {
    if (text === "=") {
      return EAssignmentOperation.Rebind;
    }
    if (text === ":=") {
      return EAssignmentOperation.Assign;
    }
    if (text === "+=") {
      return EAssignmentOperation.Add;
    }
    if (text === "-=") {
      return EAssignmentOperation.Subtract;
    }
    if (text === "*=") {
      return EAssignmentOperation.Multiply;
    }
    if (text === "/=") {
      return EAssignmentOperation.Divide;
    }
    if (text === "%=") {
      return EAssignmentOperation.Modulo;
    }

    throw new InternalError("Operator is unknown: " + text);
  }

  private unaryOpFromText(text: string): EUnaryOperation {
    if (text === "-") {
      return EUnaryOperation.Minus;
    }
    if (text === "+") {
      return EUnaryOperation.Plus;
    }
    if (text === "not" || text === "!") {
      return EUnaryOperation.Negate;
    }

    throw new InternalError("Unary operator is unknown: " + text);
  }

  private incrOpFromText(text: string): EIncrOperation {
    if (text === "++") {
      return EIncrOperation.Incr;
    }
    if (text === "--") {
      return EIncrOperation.Decr;
    }

    throw new InternalError("Increment operator is unknown: " + text);
  }

  private binaryOpFromText(text: string): EBinaryOperation {
    if (text === "*") {
      return EBinaryOperation.Multiply;
    }
    if (text === "/") {
      return EBinaryOperation.Divide;
    }
    if (text === "%") {
      return EBinaryOperation.Modulo;
    }
    if (text === "+") {
      return EBinaryOperation.Add;
    }
    if (text === "-") {
      return EBinaryOperation.Subtract;
    }
    if (text === "<") {
      return EBinaryOperation.LessThan;
    }
    if (text === ">") {
      return EBinaryOperation.GreaterThan;
    }
    if (text === "<=") {
      return EBinaryOperation.LessEqual;
    }
    if (text === ">=") {
      return EBinaryOperation.GreaterEqual;
    }
    if (text === "==") {
      return EBinaryOperation.Equal;
    }
    if (text === "!=") {
      return EBinaryOperation.NotEqual;
    }
    if (text === "&&") {
      return EBinaryOperation.BoolAnd;
    }
    if (text === "||") {
      return EBinaryOperation.BoolOr;
    }
    if (text === "|") {
      return EBinaryOperation.BitwiseOr;
    }
    if (text === "??") {
      return EBinaryOperation.NullishCoalesce;
    }

    throw new InternalError("Binary operator is not known: " + text);
  }

  private collectOperatorTokens(
    ...tokenLists: (TerminalNode | null)[][]
  ): TerminalNode[] {
    const tokens = tokenLists
      .flat()
      .filter((t): t is TerminalNode => Boolean(t));
    tokens.sort((a, b) => a.symbol.tokenIndex - b.symbol.tokenIndex);
    return tokens;
  }

  getSource(ctx: ParserRuleContext) {
    if (!(ctx.start && ctx.stop)) {
      return "<no-source>";
    }
    const interval = new Interval(ctx.start.start, ctx.stop.stop);
    return ctx.start.inputStream!.getTextFromInterval(interval);
  }

  private emptyRequires(): ASTFunctionRequiresBlock {
    return {
      final: false,
      noreturn: false,
      noreturnIf: null,
      pure: false,
      context: false,
    };
  }

  exitProg = (ctx: ProgContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError(`Prog stack mismatch: got ${produced.length}`);
    }

    this.stack.push(produced[0]);
  };

  exitTopLevelDeclarations = (ctx: TopLevelDeclarationsContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const out: any[] = [];

    for (const v of produced) {
      if (Array.isArray(v)) {
        out.push(...v);
      } else if (v != null) {
        out.push(v);
      }
    }

    this.stack.push(out);
  };

  exitCInjectDirective = (ctx: CInjectDirectiveContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError(
        `CInjectDirective expected 1 child, got ${produced.length}`
      );
    }

    this.stack.push({
      variant: "CInjectDirective",
      expr: produced[0],
      export: Boolean(ctx._export_),
      sourceloc: this.loc(ctx),
    });
  };

  exitIntegerLiteral = (ctx: IntegerLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("IntegerLiteral stack mismatch");
    }

    this.stack.push({
      type: EPrimitive.int,
      value: BigInt(ctx.INTEGER_LITERAL().getText()),
      unit: null,
    } satisfies LiteralValue);
  };

  exitHexIntegerLiteral = (ctx: HexIntegerLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("HexIntegerLiteral stack mismatch");
    }

    this.stack.push({
      type: EPrimitive.int,
      value: BigInt(ctx.HEX_INTEGER_LITERAL().getText()),
      unit: null,
    } satisfies LiteralValue);
  };

  exitFloatLiteral = (ctx: FloatLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("FloatLiteral stack mismatch");
    }

    this.stack.push({
      type: EPrimitive.real,
      value: Number(ctx.FLOAT_LITERAL().getText()),
      unit: null,
    } satisfies LiteralValue);
  };

  exitIntegerUnitLiteral = (ctx: IntegerUnitLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("IntegerUnitLiteral stack mismatch");
    }

    this.stack.push(this.makeIntegerUnitLiteral(ctx));
  };

  exitFloatUnitLiteral = (ctx: FloatUnitLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("FloatUnitLiteral stack mismatch");
    }

    this.stack.push(this.makeFloatUnitLiteral(ctx));
  };

  exitStringConstant = (ctx: StringConstantContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("StringConstant stack mismatch");
    }

    let text = ctx.STRING_LITERAL().getText();

    let prefix: "b" | null = null;
    if (text.startsWith('b"')) {
      text = text.slice(1);
      prefix = "b";
    } else if (!text.startsWith('"')) {
      throw new InternalError("Malformed string literal");
    }

    const value = this.trimAndUnescapeStringLiteral(text, 1, this.loc(ctx));

    this.stack.push({
      type: EPrimitive.str,
      prefix: prefix,
      value: value,
    } satisfies LiteralValue);
  };

  exitTripleStringConstant = (ctx: TripleStringConstantContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("TripleStringConstant stack mismatch");
    }

    const text = ctx.TRIPLE_STRING_LITERAL().getText();
    const value = this.trimAndUnescapeStringLiteral(text, 3, this.loc(ctx));

    this.stack.push({
      type: EPrimitive.str,
      prefix: null,
      value: value,
    } satisfies LiteralValue);
  };

  exitBooleanConstant = (ctx: BooleanConstantContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("BooleanConstant stack mismatch");
    }

    this.stack.push({
      type: EPrimitive.bool,
      value: ctx.getText() === "true",
    } satisfies LiteralValue);
  };

  exitMetaAnnotationItem = (ctx: MetaAnnotationItemContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let value: LiteralValue | null = null;
    if (ctx.literal()) {
      if (produced.length !== 1) {
        throw new InternalError("MetaAnnotationItem stack mismatch");
      }
      value = produced[0] as LiteralValue;
    } else if (produced.length !== 0) {
      throw new InternalError("MetaAnnotationItem stack mismatch");
    }

    this.stack.push({
      key: ctx
        .RAW_ID()
        .map((t) => t.getText())
        .join("."),
      value: value,
    } satisfies ASTMetaAnnotationItem);
  };

  exitMetaAnnotation = (ctx: MetaAnnotationContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    this.stack.push(produced as ASTMetaAnnotationItem[]);
  };

  makeIntegerUnitLiteral(ctx: IntegerUnitLiteralContext): LiteralValue {
    function parseUnitBigInt(input: string): [bigint, string] {
      const match = input.match(/^(-?\d+)([a-zA-Z%]+)$/);
      if (!match) {
        throw new Error(`Invalid format: "${input}"`);
      }

      const value = BigInt(match[1]);
      const unit = match[2];

      return [value, unit];
    }

    const [value, unit] = parseUnitBigInt(ctx.UNIT_INTEGER_LITERAL().getText());

    let literalUnit: ELiteralUnit | null = null;
    switch (unit) {
      case undefined:
        break;

      case "s":
        literalUnit = ELiteralUnit.s;
        break;

      case "ms":
        literalUnit = ELiteralUnit.ms;
        break;

      case "us":
        literalUnit = ELiteralUnit.us;
        break;

      case "ns":
        literalUnit = ELiteralUnit.ns;
        break;

      case "h":
        literalUnit = ELiteralUnit.h;
        break;

      case "m":
        literalUnit = ELiteralUnit.m;
        break;

      case "d":
        literalUnit = ELiteralUnit.d;
        break;

      default:
        throw new CompilerError(
          `The unit '${unit}' is not known to the compiler`,
          this.loc(ctx),
          HazeErrorCode.UnitNotKnownCompiler
        );
    }

    return {
      value: value,
      type: EPrimitive.int,
      unit: literalUnit,
    };
  }

  makeFloatUnitLiteral(ctx: FloatUnitLiteralContext): LiteralValue {
    function parseUnit(input: string): [number, string] {
      const match = input.match(/^(-?\d*\.?\d+)([a-zA-Z%]+)$/);
      if (!match) {
        throw new Error(`Invalid format: "${input}"`);
      }
      return [Number.parseFloat(match[1]), match[2]];
    }
    const [value, unit] = parseUnit(ctx.UNIT_FLOAT_LITERAL().getText());

    let literalUnit: ELiteralUnit | null = null;
    switch (unit) {
      case undefined:
        break;

      case "s":
        literalUnit = ELiteralUnit.s;
        break;

      case "ms":
        literalUnit = ELiteralUnit.ms;
        break;

      case "us":
        literalUnit = ELiteralUnit.us;
        break;

      case "ns":
        literalUnit = ELiteralUnit.ns;
        break;

      case "h":
        literalUnit = ELiteralUnit.h;
        break;

      case "m":
        literalUnit = ELiteralUnit.m;
        break;

      case "d":
        literalUnit = ELiteralUnit.d;
        break;

      default:
        throw new CompilerError(
          `The unit '${unit}' is not known to the compiler`,
          this.loc(ctx),
          HazeErrorCode.UnitNotKnownCompiler2
        );
    }

    return {
      value: value,
      type: EPrimitive.real,
      unit: literalUnit,
    };
  }

  exitTypeExprPrimary = (ctx: TypeExprPrimaryContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (ctx.TYPEOF()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprPrimary typeof stack mismatch");
      }

      this.stack.push({
        variant: "TypeOfExpr",
        expr: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTTypeOfExpr);
      return;
    }

    if (ctx.nameExpr() || (ctx.LB() && ctx.RB() && ctx.typeExpr())) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprPrimary stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.literal()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprPrimary literal stack mismatch");
      }

      this.stack.push({
        variant: "LiteralExpr",
        literal: produced[0] as LiteralValue,
        sourceloc: this.loc(ctx),
      } satisfies ASTLiteralExpr);
      return;
    }

    if (ctx.anonStructType() || ctx.tupleType()) {
      if (produced.length !== 1) {
        throw new InternalError(
          "TypeExprPrimary anonStructType/tupleType stack mismatch"
        );
      }
      this.stack.push(produced[0]);
      return;
    }

    throw new InternalError("TypeExprPrimary produced unexpected children");
  };

  exitTupleType = (ctx: TupleTypeContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    if (produced.length !== ctx.typeExpr().length) {
      throw new InternalError("TupleType stack mismatch");
    }
    this.stack.push({
      variant: "TupleTypeExpr",
      elements: produced as ASTExpr[],
      sourceloc: this.loc(ctx),
    } satisfies ASTTupleTypeExpr);
  };

  exitTupleExpr = (ctx: TupleExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    if (produced.length !== ctx.expr().length) {
      throw new InternalError("TupleExpr stack mismatch");
    }
    this.stack.push({
      variant: "TupleLiteralExpr",
      elements: produced as ASTExpr[],
      sourceloc: this.loc(ctx),
    } satisfies ASTTupleLiteralExpr);
  };

  exitTypeExprSimple = (ctx: TypeExprSimpleContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length < 1) {
      throw new InternalError("TypeExprSimple stack underflow");
    }

    let i = 0;
    let expr = produced[i++] as ASTExpr;

    for (const postfix of ctx.typeExprPostfix()) {
      if (postfix.DOT() && postfix.LBRACKET() && postfix.RBRACKET()) {
        if (i >= produced.length) {
          throw new InternalError(
            "TypeExprSimple comptime member access missing expression"
          );
        }

        expr = {
          variant: "ExprComptimeMemberAccess",
          expr: expr,
          memberExpr: produced[i++] as ASTExpr,
          sourceloc: this.loc(postfix),
        } satisfies ASTExprComptimeMemberAccess;
        continue;
      }

      if (postfix.DOT() || postfix.QUESTIONDOT()) {
        if (i >= produced.length) {
          throw new InternalError(
            "TypeExprSimple member access missing segment"
          );
        }

        const segment = produced[i++] as {
          name: string;
          generics: ASTExpr[];
          sourceloc: SourceLoc;
        };

        expr = {
          variant: "ExprMemberAccess",
          expr: expr,
          member: segment.name,
          generics: segment.generics,
          sourceloc: this.loc(postfix),
        } satisfies ASTExprMemberAccess;
        continue;
      }

      throw new InternalError("TypeExprSimple encountered unknown postfix");
    }

    if (i !== produced.length) {
      throw new InternalError("TypeExprSimple stack mismatch");
    }

    this.stack.push(expr);
  };

  exitTypeExprModified = (ctx: TypeExprModifiedContext) => {
    // Before the stack is touched: a listener that throws leaves ANTLR's
    // context in place, so every enclosing rule's `finally` fires this exit
    // again, and only a check that throws the same error each time survives.
    if (ctx.EXTERN()) {
      this.checkExternFunctionType(ctx);
    }

    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (ctx.typeExprSimple()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified simple stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.REF()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified ref stack mismatch");
      }

      this.stack.push({
        variant: "RefTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTRefTypeExpr);
      return;
    }

    if (ctx.STACKREF()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified stackref stack mismatch");
      }

      this.stack.push({
        variant: "StackrefTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTStackrefTypeExpr);
      return;
    }

    if (ctx.IMMEDIATE()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified immediate stack mismatch");
      }

      this.stack.push({
        variant: "ImmediateTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTImmediateTypeExpr);
      return;
    }

    if (ctx.ATOMIC()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified atomic stack mismatch");
      }

      this.stack.push({
        variant: "AtomicTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTAtomicTypeExpr);
      return;
    }

    if (ctx.CROSSTHREAD()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified crossthread stack mismatch");
      }

      this.stack.push({
        variant: "CrossthreadTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTCrossthreadTypeExpr);
      return;
    }

    if (ctx.MUT()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified mut stack mismatch");
      }

      this.stack.push({
        variant: "MutTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTMutTypeExpr);
      return;
    }

    if (ctx.CONST()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExprModified const stack mismatch");
      }

      this.stack.push({
        variant: "ConstTypeExpr",
        type: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTConstTypeExpr);
      return;
    }

    if (
      ctx.LBRACKET() &&
      ctx.RBRACKET() &&
      ctx.typeExprModified() &&
      !ctx.LB()
    ) {
      if (ctx._n) {
        if (produced.length !== 2) {
          throw new InternalError("TypeExprModified array stack mismatch");
        }

        const arraySize = produced[0] as ASTExpr;
        const inner = produced[1] as ASTExpr;
        this.stack.push({
          variant: "StaticArrayTypeExpr",
          type: inner,
          arraySize: arraySize,
          sourceloc: this.loc(ctx),
        } satisfies ASTStaticArrayTypeExpr);
      } else {
        if (produced.length !== 1) {
          throw new InternalError("TypeExprModified array stack mismatch");
        }

        const inner = produced[0] as ASTExpr;
        this.stack.push({
          variant: "DynamicArrayTypeExpr",
          type: inner,
          sourceloc: this.loc(ctx),
        } satisfies ASTDynamicArrayTypeExpr);
      }

      return;
    }

    if (ctx.params() && (ctx.DOUBLEARROW() || ctx.SINGLEARROW())) {
      let i = 0;

      const params = produced[i++] as {
        params: ASTParam[];
        ellipsis: boolean;
      };

      const returnType = produced[i++] as ASTExpr;
      const requires = ctx.requiresBlock()
        ? (produced[i++] as ASTFunctionRequiresBlock)
        : this.emptyRequires();

      if (i !== produced.length) {
        throw new InternalError("TypeExprModified function stack mismatch");
      }

      if (ctx.EXTERN()) {
        this.stack.push({
          variant: "FunctionTypeExpr",
          params: params.params,
          ellipsis: params.ellipsis,
          returnType: returnType,
          requires: requires,
          mutability: EDatatypeMutability.Default,
          externLanguage: EExternLanguage.Extern_C,
          sourceloc: this.loc(ctx),
        } satisfies ASTFunctionTypeExpr);
        return;
      }

      if (ctx.DOUBLEARROW()) {
        this.stack.push({
          variant: "CallableTypeExpr",
          params: params.params,
          ellipsis: params.ellipsis,
          returnType: returnType,
          requires: requires,
          mutability: EDatatypeMutability.Default,
          sourceloc: this.loc(ctx),
        } satisfies ASTCallableTypeExpr);
      } else {
        this.stack.push({
          variant: "FunctionTypeExpr",
          params: params.params,
          ellipsis: params.ellipsis,
          returnType: returnType,
          requires: requires,
          mutability: EDatatypeMutability.Default,
          sourceloc: this.loc(ctx),
        } satisfies ASTFunctionTypeExpr);
      }

      return;
    }

    throw new InternalError("TypeExprModified produced unexpected children");
  };

  exitTypeExprUnion = (ctx: TypeExprUnionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    if (produced.length === 0) {
      throw new InternalError("TypeExprUnion missing members");
    }

    if (produced.length === 1) {
      this.stack.push(produced[0]);
      return;
    }

    this.stack.push({
      variant: "BinaryUnionTypeExpr",
      types: produced,
      sourceloc: this.loc(ctx),
    } satisfies ASTBinaryUnionTypeExpr);
  };

  exitTypeExpr = (ctx: TypeExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (!ctx.UNION()) {
      if (produced.length !== 1) {
        throw new InternalError("TypeExpr stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    const members = produced as ASTExpr[];
    const tags = ctx.memberNameId();

    if (members.length !== tags.length) {
      throw new InternalError("TypeExpr tagged union stack mismatch");
    }

    let unionExpr: ASTExpr = {
      variant: "TaggedUnionTypeExpr",
      members: members.map((m, i) => ({
        tag: tags[i].getText(),
        type: m,
      })),
      sourceloc: this.loc(ctx),
    } satisfies ASTTaggedUnionTypeExpr;

    if (ctx.NODISCARD()) {
      unionExpr = {
        variant: "NodiscardTypeExpr",
        type: unionExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTNodiscardTypeExpr;
    }

    this.stack.push(unionExpr);
  };

  exitParam = (p: ParamContext) => {
    const start = this.getMark(p);
    const produced = this.stack.splice(start);

    let i = 0;

    assert((p.typeExpr() || p.ellipsis()) && !(p.typeExpr() && p.ellipsis()));

    // datatype is required unless it's a parameter pack (ellipsis)
    const datatype = p.typeExpr() ? produced[i++] : "param-pack";

    let defaultValue: ASTExpr | null = null;
    if (p.expr()) {
      defaultValue = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError("param stack mismatch");
    }

    if (datatype === "param-pack") {
      this.stack.push({
        kind: "param-pack",
        name: p.id().getText(),
        sourceloc: this.loc(p),
      } satisfies ASTParam);
    } else {
      this.stack.push({
        kind: "normal",
        datatype: datatype,
        name: p.id().getText(),
        optional: Boolean(p.QUESTIONMARK()),
        defaultValue: defaultValue,
        sourceloc: this.loc(p),
      } satisfies ASTParam);
    }
  };

  exitParams = (ctx: ParamsContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // produced = array of ASTParam (one per param child)

    this.stack.push({
      params: produced as ASTParam[],
      ellipsis: Boolean(ctx.ellipsis()),
    });
  };

  // Like exitParam, but the type annotation is optional: a closure parameter with
  // no explicit type is inferred from context during elaboration.
  exitLambdaParam = (p: LambdaParamContext) => {
    const start = this.getMark(p);
    const produced = this.stack.splice(start);

    let i = 0;

    assert(!(p.typeExpr() && p.ellipsis()));

    let datatype: ASTExpr | "param-pack" | null;
    if (p.ellipsis()) {
      datatype = "param-pack";
    } else if (p.typeExpr()) {
      datatype = produced[i++] as ASTExpr;
    } else {
      datatype = null;
    }

    let defaultValue: ASTExpr | null = null;
    if (p.expr()) {
      defaultValue = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError("lambdaParam stack mismatch");
    }

    if (datatype === "param-pack") {
      this.stack.push({
        kind: "param-pack",
        name: p.id().getText(),
        sourceloc: this.loc(p),
      } satisfies ASTParam);
    } else {
      this.stack.push({
        kind: "normal",
        datatype: datatype,
        name: p.id().getText(),
        optional: Boolean(p.QUESTIONMARK()),
        defaultValue: defaultValue,
        sourceloc: this.loc(p),
      } satisfies ASTParam);
    }
  };

  exitLambdaParams = (ctx: LambdaParamsContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // produced = array of ASTParam (one per lambdaParam child)

    this.stack.push({
      params: produced as ASTParam[],
      ellipsis: Boolean(ctx.ellipsis()),
    });
  };

  exitExprAsFuncbody = (ctx: ExprAsFuncbodyContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("ExprAsFuncbody stack mismatch");
    }

    const expr = produced[0] as ASTExpr;

    this.stack.push({
      variant: "ExprAsFuncBody",
      expr: expr,
    } satisfies ASTExprAsFuncbody);
  };

  /** The grammar allows a requires block after a struct's or enum's name, but
   * requirements are a function's: nothing would read them there. The native
   * parser reports the same (parser.hz, rejectRequiresBlock). */
  private rejectTypeRequirements(
    block: RequiresBlockContext | null,
    what: string
  ) {
    if (block) {
      throw new CompilerError(
        `${what} takes no requirements`,
        this.loc(block),
        HazeErrorCode.SyntaxError
      );
    }
  }

  exitRequiresBlock = (ctx: RequiresBlockContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    const block: ASTFunctionRequiresBlock = {
      final: false,
      pure: false,
      noreturn: false,
      context: false,
      noreturnIf: null,
    };

    for (const part of ctx.requiresPart()) {
      if (part.FINAL()) {
        block.final = true;
      } else if (part.PURE()) {
        block.pure = true;
      } else if (part.NORETURN()) {
        block.noreturn = true;
      } else if (part._contextFlag) {
        if (part._contextFlag.text !== "context") {
          throw new CompilerError(
            `'${part._contextFlag.text}' is not a function requirement`,
            this.loc(part),
            HazeErrorCode.SyntaxError
          );
        }
        block.context = true;
      } else if (part.NORETURNIF()) {
        if (i >= produced.length) {
          throw new InternalError("RequiresBlock stack underflow");
        }

        block.noreturnIf = {
          expr: produced[i++] as ASTExpr,
        };
      }
    }

    if (i !== produced.length) {
      throw new InternalError("RequiresBlock stack mismatch");
    }

    this.stack.push(block);
  };

  exitFunctionDefinition = (ctx: FunctionDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    // params (required)
    const params = produced[i++] as {
      params: ASTParam[];
      ellipsis: boolean;
    };

    // return type (optional)
    const returnType = ctx.typeExpr() ? (produced[i++] as ASTExpr) : undefined;

    // requires block (optional)
    const requires = ctx.requiresBlock()
      ? (produced[i++] as ASTFunctionRequiresBlock)
      : this.emptyRequires();

    // funcbody (optional)
    const funcbody = ctx.funcbody()
      ? (produced[i++] as ASTFuncBody)
      : undefined;

    if (i !== produced.length) {
      throw new InternalError(
        `FunctionDefinition stack mismatch: expected ${i}, got ${produced.length}`
      );
    }

    const generics = ctx.id().map((g) => g.getText());

    this.stack.push({
      variant: "FunctionDefinition",
      export: Boolean(ctx._export_),
      comptime: Boolean(ctx._comptime),
      noemit: Boolean(ctx._noemit),
      pub: Boolean(ctx._pub),
      externLanguage: this.exlang(ctx),
      params: params.params,
      generics: generics.map((p) => ({
        name: p,
        sourceloc: this.loc(ctx),
      })),
      requires: requires,
      static: false,
      private: false,
      methodType: EMethodType.None,
      name: ctx._fnName!.getText(),
      methodRequiredMutability: null,
      methodReceiverStorage: null,
      operatorOverloading: undefined,
      ellipsis: params.ellipsis,
      funcbody: funcbody,
      returnType: returnType,
      sourceloc: this.loc(ctx),
      originalSourcecode: this.getSource(ctx),
    } satisfies ASTFunctionDefinition);
  };

  exitLambda = (ctx: LambdaContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    const params = produced[i++] as {
      params: ASTParam[];
      ellipsis: boolean;
    };

    if (!ctx.funcbody()) {
      throw new InternalError("Lambda missing funcbody");
    }

    let returnType: ASTExpr | undefined;
    if (ctx.typeExpr()) {
      returnType = produced[i++] as ASTExpr;
    }

    // requires block (optional)
    const requires = ctx.requiresBlock()
      ? (produced[i++] as ASTFunctionRequiresBlock)
      : this.emptyRequires();

    const funcbody = produced[i++] as ASTFuncBody;

    if (i !== produced.length) {
      throw new InternalError("Lambda stack mismatch");
    }

    this.stack.push({
      variant: "Lambda",
      kind: ctx.DOUBLEARROW() ? "closure" : "function",
      params: params.params,
      ellipsis: params.ellipsis,
      scope: funcbody,
      returnType: returnType,
      requires: requires,
      sourceloc: this.loc(ctx),
    } satisfies ASTLambda);
  };

  exitGlobalVariableDefinition = (ctx: GlobalVariableDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    let datatype: ASTExpr | undefined;
    if (ctx.typeExpr()) {
      datatype = produced[i++] as ASTExpr;
    }

    let expr: ASTExpr | undefined;
    if (ctx.expr()) {
      expr = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError("GlobalVariableDefinition stack mismatch");
    }

    this.stack.push({
      variant: "GlobalVariableDefinition",
      pub: Boolean(ctx._pub),
      export: Boolean(ctx._export_),
      extern: this.exlang(ctx),
      storage: this.globalStorage(ctx),
      comptime: Boolean(ctx._comptime),
      mutability: this.mutability(ctx),
      name: ctx.id().getText(),
      sourceloc: this.loc(ctx),
      datatype: datatype,
      expr: expr,
    } satisfies ASTGlobalVariableDefinition);
  };

  /**
   * `name = <default>` — a named struct member whose type comes from its
   * default. SymbolCollection turns the missing type into `typeof(<default>)`.
   */
  exitStructMemberInferred = (ctx: StructMemberInferredContext) => {
    const expectedChildren = (ctx.metaAnnotation() ? 1 : 0) + 1;
    const start = this.stack.length - expectedChildren;
    const produced = this.stack.splice(start);

    let i = 0;
    let annotations: ASTMetaAnnotationItem[] = [];
    if (ctx.metaAnnotation()) {
      annotations = produced[i++] as ASTMetaAnnotationItem[];
    }
    const defaultValue = produced[i++] as ASTExpr;

    if (i !== produced.length) {
      throw new InternalError("StructMemberInferred stack mismatch");
    }

    this.stack.push({
      variant: "StructMember",
      name: ctx.TYPE()?.getText() ?? ctx.id()!.getText(),
      type: null,
      annotations: annotations,
      mutability: ctx.variableMutabilitySpecifier()
        ? this.mutability(ctx)
        : EVariableMutability.Default,
      optional: false,
      private: Boolean(ctx._priv),
      unsafe: Boolean(ctx._unsafeField),
      defaultValue: defaultValue,
      sourceloc: this.loc(ctx),
    } satisfies ASTStructMemberDefinition);
  };

  exitAnonStructMember = (ctx: AnonStructMemberContext) => {
    const expectedChildren = (ctx.typeExpr() ? 1 : 0) + (ctx.expr() ? 1 : 0);
    const start = this.stack.length - expectedChildren;
    const produced = this.stack.splice(start);

    let i = 0;
    const type = ctx.typeExpr() ? (produced[i++] as ASTExpr) : null;
    const defaultValue = ctx.expr() ? (produced[i++] as ASTExpr) : null;

    if (i !== produced.length) {
      throw new InternalError("AnonStructMember stack mismatch");
    }

    this.stack.push({
      variant: "StructMember",
      name: ctx._name!.getText(),
      type: type,
      annotations: [],
      mutability: EVariableMutability.Default,
      optional: Boolean(ctx.QUESTIONMARK()),
      private: false,
      unsafe: false,
      defaultValue: defaultValue,
      sourceloc: this.loc(ctx),
    } satisfies ASTStructMemberDefinition);
  };

  exitAnonStructType = (ctx: AnonStructTypeContext) => {
    const start = this.stack.length - ctx.anonStructMember().length;
    const produced = this.stack.splice(start);

    this.stack.push({
      variant: "AnonStructType",
      members: produced as ASTStructMemberDefinition[],
      sourceloc: this.loc(ctx),
    } satisfies ASTAnonStructType);
  };

  exitStructMember = (ctx: StructMemberContext) => {
    const expectedChildren =
      (ctx.metaAnnotation() ? 1 : 0) +
      (ctx.typeExpr() ? 1 : 0) +
      (ctx.expr() ? 1 : 0);
    const start = this.stack.length - expectedChildren;

    if (start < 0) {
      throw new InternalError(
        `StructMember stack underflow: text='${ctx.getText()}' type='${ctx.typeExpr()?.getText() ?? "<missing>"}' default='${ctx.expr()?.getText() ?? "<missing>"}' expected=${expectedChildren} stack=${this.stack.length}`
      );
    }

    const produced = this.stack.splice(start);

    let i = 0;

    let annotations: ASTMetaAnnotationItem[] = [];
    if (ctx.metaAnnotation()) {
      annotations = produced[i++] as ASTMetaAnnotationItem[];
    }

    const type = produced[i++] as ASTExpr;

    let defaultValue: ASTExpr | null = null;
    if (ctx.expr()) {
      defaultValue = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError(
        `StructMember stack mismatch: text='${ctx.getText()}' type='${ctx.typeExpr()?.getText() ?? "<missing>"}' default='${ctx.expr()?.getText() ?? "<missing>"}' produced=${produced.length} expected=${i}`
      );
    }

    this.stack.push({
      variant: "StructMember",
      name: ctx.TYPE()?.getText() ?? ctx.id()!.getText(),
      type: type,
      annotations: annotations,
      mutability: ctx.variableMutabilitySpecifier()
        ? this.mutability(ctx)
        : EVariableMutability.Default,
      optional: Boolean(ctx.QUESTIONMARK()),
      private: Boolean(ctx._priv),
      unsafe: Boolean(ctx._unsafeField),
      defaultValue: defaultValue,
      sourceloc: this.loc(ctx),
    } satisfies ASTStructMemberDefinition);
  };

  exitStructMethod = (ctx: StructMethodContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    // params (required)
    const params = produced[i++] as {
      params: ASTParam[];
      ellipsis: boolean;
    };

    // return type (optional)
    const returnType = ctx.typeExpr() ? (produced[i++] as ASTExpr) : undefined;

    // requires block (optional)
    const requires = ctx.requiresBlock()
      ? (produced[i++] as ASTFunctionRequiresBlock)
      : this.emptyRequires();

    // funcbody (optional)
    const funcbody = ctx.funcbody()
      ? (produced[i++] as ASTFuncBody)
      : undefined;

    if (i !== produced.length) {
      throw new InternalError("StructMethod stack mismatch");
    }

    const genericNames = ctx._generic.map((c) => {
      const t = c.getText();
      if (!t) {
        throw new InternalError("missing generic name");
      }
      return t;
    });

    if (!ctx._name?.text) {
      throw new InternalError("missing method name");
    }

    let name = ctx._name.text;
    let methodType = EMethodType.Method;
    let operatorOverloading: ASTFunctionOverloading | undefined;

    if (name === "constructor") {
      methodType = EMethodType.Constructor;
    } else if (name === "operator+") {
      operatorOverloading = { operator: EOverloadedOperator.Add };
      name = "__operator_add";
    } else if (name === "operator-") {
      operatorOverloading = { operator: EOverloadedOperator.Sub };
      name = "__operator_sub";
    } else if (name === "operator*") {
      operatorOverloading = { operator: EOverloadedOperator.Mul };
      name = "__operator_mul";
    } else if (name === "operator/") {
      operatorOverloading = { operator: EOverloadedOperator.Div };
      name = "__operator_div";
    } else if (name === "operator%") {
      operatorOverloading = { operator: EOverloadedOperator.Mod };
      name = "__operator_mod";
    } else if (name === "operator=") {
      operatorOverloading = { operator: EOverloadedOperator.Rebind };
      name = "__operator_assign";
    } else if (name === "operator:=") {
      operatorOverloading = { operator: EOverloadedOperator.Assign };
      name = "__operator_assign";
    } else if (name === "operator as") {
      operatorOverloading = { operator: EOverloadedOperator.Cast };
      name = "__operator_cast";
    } else if (name === "operator[]") {
      operatorOverloading = { operator: EOverloadedOperator.Subscript };
      name = "__operator_subscript";
    } else if (name === "operator==") {
      operatorOverloading = { operator: EOverloadedOperator.Equal };
      name = "__operator_eq";
    } else if (name === "operator!=") {
      operatorOverloading = { operator: EOverloadedOperator.NotEqual };
      name = "__operator_neq";
    } else if (name === "operator<") {
      operatorOverloading = { operator: EOverloadedOperator.LessThan };
      name = "__operator_lt";
    } else if (name === "operator>") {
      operatorOverloading = { operator: EOverloadedOperator.GreaterThan };
      name = "__operator_gt";
    } else if (name === "operator<=") {
      operatorOverloading = { operator: EOverloadedOperator.LessThanOrEqual };
      name = "__operator_lte";
    } else if (name === "operator>=") {
      operatorOverloading = {
        operator: EOverloadedOperator.GreaterThanOrEqual,
      };
      name = "__operator_gte";
    }

    let methodRequiredMutability:
      | EDatatypeMutability.Mut
      | EDatatypeMutability.Const
      | null = null;

    let methodReceiverStorage:
      | EStorageClass.Ref
      | EStorageClass.Stackref
      | null = null;

    for (const modifier of ctx.methodModifier()) {
      if (modifier.MUT()) {
        methodRequiredMutability = EDatatypeMutability.Mut;
      } else if (modifier.CONST()) {
        methodRequiredMutability = EDatatypeMutability.Const;
      } else if (modifier.REF()) {
        methodReceiverStorage = EStorageClass.Ref;
      } else if (modifier.STACKREF()) {
        methodReceiverStorage = EStorageClass.Stackref;
      }
    }

    const fn: ASTFunctionDefinition = {
      variant: "FunctionDefinition",
      comptime: Boolean(ctx._comptime),
      params: params.params,
      export: false,
      externLanguage: EExternLanguage.None,
      noemit: false,
      pub: false,
      methodType: methodType,
      methodRequiredMutability: methodRequiredMutability,
      methodReceiverStorage: methodReceiverStorage,
      name: name,
      static: Boolean(ctx._static_),
      private: Boolean(ctx._priv),
      generics: genericNames.map((n) => ({
        name: n,
        sourceloc: this.loc(ctx),
      })),
      requires: requires,
      ellipsis: params.ellipsis,
      operatorOverloading: operatorOverloading,
      returnType: returnType,
      funcbody: funcbody,
      sourceloc: this.loc(ctx),
      originalSourcecode: this.getSource(ctx),
    };

    this.stack.push([fn]);
  };

  exitEnumContent = (ctx: EnumContentContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let value: ASTExpr | null = null;

    if (ctx.expr()) {
      if (produced.length !== 1) {
        throw new InternalError("EnumContent stack mismatch");
      }
      value = produced[0] as ASTExpr;
    } else if (produced.length !== 0) {
      throw new InternalError("EnumContent stack mismatch");
    }

    this.stack.push({
      variant: "EnumValue",
      name: ctx.id().getText(),
      value: value,
      sourceloc: this.loc(ctx),
    } satisfies ASTEnumValueDefinition);
  };

  exitEnumDefinition = (ctx: EnumDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    this.rejectTypeRequirements(ctx.requiresBlock(), "an enum");

    // Every produced child must be an enum value
    for (const v of produced) {
      if (!v || v.variant !== "EnumValue") {
        throw new InternalError("EnumDefinition stack mismatch");
      }
    }

    const values = produced as ASTEnumValueDefinition[];

    this.stack.push({
      variant: "EnumDefinition",
      export: Boolean(ctx._export_),
      pub: Boolean(ctx._pub),
      bitflag: Boolean(ctx.BITFLAG()),
      unscoped: Boolean(ctx.UNSCOPED()),
      extern: this.exlang(ctx),
      name: ctx.id().getText(),
      noemit: Boolean(ctx._noemit),
      values: values,
      sourceloc: this.loc(ctx),
      originalSourcecode: this.getSource(ctx),
    } satisfies ASTEnumDefinition);
  };

  exitNestedStructDefinition = (ctx: NestedStructDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("NestedStructDefinition stack mismatch");
    }

    const def = produced[0] as ASTStructDefinition;

    this.stack.push([def]);
  };

  exitStructDefinition = (ctx: StructDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    this.rejectTypeRequirements(ctx.requiresBlock(), "a struct");

    let i = 0;
    let annotations: ASTMetaAnnotationItem[] = [];
    if (ctx.metaAnnotation()) {
      annotations = produced[i++] as ASTMetaAnnotationItem[];
    }

    const members: ASTStructMemberDefinition[] = [];
    const methods: ASTFunctionDefinition[] = [];
    const declarations: ASTStructDefinition[] = [];

    const processContent = (c: any) => {
      if (Array.isArray(c)) {
        for (const cc of c) {
          processContent(cc);
        }
        return;
      }

      switch (c.variant) {
        case "StructMember":
          members.push(c);
          break;

        case "FunctionDefinition":
          methods.push(c);
          break;

        case "StructDefinition":
          declarations.push(c);
          break;

        case "EnumDefinition":
          declarations.push(c);
          break;

        default:
          throw new InternalError(
            "StructDefinition produced unexpected child: " + String(c?.variant)
          );
      }
    };

    for (const c of produced.slice(i)) {
      processContent(c);
    }

    const name = ctx.id()[0].getText();
    const generics = ctx
      .id()
      .slice(1)
      .map((g) => g.getText());

    this.stack.push({
      variant: "StructDefinition",
      export: Boolean(ctx._export_),
      pub: Boolean(ctx._pub),
      extern: this.exlang(ctx),
      annotations: annotations,
      opaque: ctx.structModifier().some((m) => Boolean(m.OPAQUE())),
      plain: ctx.structModifier().some((m) => Boolean(m.PLAIN())),
      refByDefault: ctx.structModifier().some((m) => Boolean(m.REF())),
      nocopy: ctx.structModifier().some((m) => Boolean(m.NOCOPY())),
      atomic: ctx.structModifier().some((m) => Boolean(m.ATOMIC())),
      crossthread: ctx
        .structModifier()
        .some((m) => Boolean(m.CROSSTHREAD()) && !m.UNSAFE()),
      unsafeCrossthread: ctx
        .structModifier()
        .some((m) => Boolean(m.CROSSTHREAD()) && Boolean(m.UNSAFE())),
      name: name,
      noemit: Boolean(ctx._noemit),
      generics: generics.map((p) => ({
        name: p,
        sourceloc: this.loc(ctx),
      })),
      nestedStructs: declarations,
      members: members,
      methods: methods,
      sourceloc: this.loc(ctx),
      originalSourcecode: this.getSource(ctx),
    } satisfies ASTStructDefinition);
  };

  exitRawScope = (ctx: RawScopeContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // produced = results of ctx.statement()

    this.stack.push({
      variant: "Scope",
      sourceloc: this.loc(ctx),
      unsafe: false,
      statements: produced as ASTStatement[],
    } satisfies ASTScope);
  };

  exitDoScope = (ctx: DoScopeContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const scope: ASTScope = {
      variant: "Scope",
      unsafe: Boolean(ctx.UNSAFE()),
      statements: produced,
      sourceloc: this.loc(ctx),
    };

    this.stack.push({
      variant: "BlockScopeExpr",
      scope: scope,
      sourceloc: this.loc(ctx),
    } satisfies ASTBlockScopeExpr);
  };

  exitSubscriptExpr = (ctx: SubscriptExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (!ctx.COLON()) {
      if (produced.length !== 1) {
        throw new InternalError("SubscriptExpr index stack mismatch");
      }

      this.stack.push({
        type: "index",
        value: produced[0] as ASTExpr,
      } satisfies ASTSubscriptIndexExpr);
      return;
    }

    const hasStart = Boolean(ctx._start);
    const hasEnd = Boolean(ctx._end);

    const expected = (hasStart ? 1 : 0) + (hasEnd ? 1 : 0);
    if (produced.length !== expected) {
      throw new InternalError("SubscriptExpr slice stack mismatch");
    }

    let i = 0;
    const startExpr = hasStart ? (produced[i++] as ASTExpr) : null;
    const endExpr = hasEnd ? (produced[i++] as ASTExpr) : null;

    this.stack.push({
      type: "slice",
      start: startExpr,
      end: endExpr,
    } satisfies ASTSubscriptIndexExpr);
  };

  exitBraceExpr = (ctx: BraceExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;
    let datatype = ctx.nameExpr() ? (produced[i++] as ASTExpr) : null;
    if (ctx._ref) {
      if (!datatype) {
        throw new CompilerError(
          "'ref' on a struct literal requires a type name: `ref Foo { ... }`",
          this.loc(ctx),
          HazeErrorCode.RefModifierOnNonStruct
        );
      }
      datatype = {
        variant: "RefTypeExpr",
        type: datatype,
        sourceloc: this.loc(ctx),
      } satisfies ASTRefTypeExpr;
    }

    const elementCount = ctx.aggregateBody().aggregateLiteralElement().length;
    const elements = produced.slice(
      i,
      i + elementCount
    ) as ASTAggregateLiteralElement[];
    i += elementCount;

    const allocator = ctx.withAllocator() ? (produced[i++] as ASTExpr) : null;

    if (i !== produced.length) {
      throw new InternalError("BraceExpr stack mismatch");
    }

    this.stack.push({
      variant: "AggregateLiteralExpr",
      datatype: datatype,
      elements: elements,
      allocator: allocator,
      sourceloc: this.loc(ctx),
    } satisfies ASTAggregateLiteralExpr);
  };

  exitArrayExpr = (ctx: ArrayExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;
    const elementCount = ctx.aggregateBody().aggregateLiteralElement().length;
    const elements = produced.slice(
      i,
      i + elementCount
    ) as ASTAggregateLiteralElement[];
    i += elementCount;

    const allocator = ctx.withAllocator() ? (produced[i++] as ASTExpr) : null;

    if (i !== produced.length) {
      throw new InternalError("ArrayExpr stack mismatch");
    }

    this.stack.push({
      variant: "AggregateLiteralExpr",
      datatype: null,
      elements: elements,
      allocator: allocator,
      sourceloc: this.loc(ctx),
    } satisfies ASTAggregateLiteralExpr);
  };

  exitNameSegment = (ctx: NameSegmentContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const genericCount = ctx.genericArgs()?.genericLiteral().length ?? 0;
    if (produced.length !== genericCount) {
      throw new InternalError("NameSegment generic count mismatch");
    }

    const name = ctx.id()?.getText() ?? ctx.TYPE()?.getText();
    if (!name) {
      throw new InternalError("NameSegment missing name");
    }

    this.stack.push({
      name: name,
      generics: produced as ASTExpr[],
      sourceloc: this.loc(ctx),
    });
  };

  exitNameExpr = (ctx: NameExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== ctx.nameSegment().length) {
      throw new InternalError("NameExpr segment count mismatch");
    }

    const segments = produced as {
      name: string;
      generics: ASTExpr[];
      sourceloc: SourceLoc;
    }[];

    if (segments.length === 0) {
      throw new InternalError("NameExpr missing segments");
    }

    let expr: ASTExpr = {
      variant: "SymbolValueExpr",
      name: segments[0].name,
      generics: segments[0].generics,
      sourceloc: segments[0].sourceloc,
    } satisfies ASTSymbolValueExpr;

    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      expr = {
        variant: "ExprMemberAccess",
        expr: expr,
        member: seg.name,
        generics: seg.generics,
        sourceloc: seg.sourceloc,
      } satisfies ASTExprMemberAccess;
    }

    this.stack.push(expr);
  };

  exitPrimaryExpr = (ctx: PrimaryExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (ctx.TYPEOF()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr typeof stack mismatch");
      }

      this.stack.push({
        variant: "TypeOfExpr",
        expr: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTTypeOfExpr);
      return;
    }

    if (ctx.LB() && ctx.RB() && ctx.expr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr parenthesis stack mismatch");
      }

      this.stack.push({
        variant: "ParenthesisExpr",
        expr: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTParenthesisExpr);
      return;
    }

    if (ctx.doScope() || ctx.tupleExpr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr doScope/tupleExpr stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.TYPE() && ctx.typeExpr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr type literal stack mismatch");
      }

      this.stack.push({
        variant: "TypeValueExpr",
        datatype: produced[0] as ASTExpr,
        sourceloc: this.loc(ctx),
      } satisfies ASTTypeValueExpr);
      return;
    }

    if (ctx.lambda()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr lambda stack mismatch");
      }

      this.stack.push({
        variant: "LambdaExpr",
        lambda: produced[0] as ASTLambda,
        sourceloc: this.loc(ctx),
      } satisfies ASTLambdaExpr);
      return;
    }

    if (ctx.literal()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr literal stack mismatch");
      }

      this.stack.push({
        variant: "LiteralExpr",
        literal: produced[0] as LiteralValue,
        sourceloc: this.loc(ctx),
      } satisfies ASTLiteralExpr);
      return;
    }

    if (ctx.interpolatedString()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr fstring stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.braceExpr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr brace stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.arrayExpr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr arrayExpr stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (ctx.nameExpr()) {
      if (produced.length !== 1) {
        throw new InternalError("PrimaryExpr nameExpr stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    throw new InternalError("PrimaryExpr produced unexpected children");
  };

  exitPrefixExpr = (ctx: PrefixExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (ctx.preUnaryOp()) {
      if (produced.length !== 1) {
        throw new InternalError("PrefixExpr unary stack mismatch");
      }

      const expr = produced[0] as ASTExpr;
      const opText = ctx.preUnaryOp()!.getText();

      if (opText === "++" || opText === "--") {
        this.stack.push({
          variant: "PreIncrExpr",
          expr: expr,
          operation: this.incrOpFromText(opText),
          sourceloc: this.loc(ctx),
        } satisfies ASTPreIncrExpr);
      } else {
        this.stack.push({
          variant: "UnaryExpr",
          expr: expr,
          operation: this.unaryOpFromText(opText),
          sourceloc: this.loc(ctx),
        } satisfies ASTUnaryExpr);
      }

      return;
    }

    if (produced.length !== 1) {
      throw new InternalError("PrefixExpr stack mismatch");
    }

    this.stack.push(produced[0]);
  };

  exitSpreadExpr = (ctx: SpreadExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    if (produced.length !== 1) {
      throw new InternalError("SpreadExpr stack mismatch");
    }
    this.stack.push({
      variant: "SpreadExpr",
      expr: produced[0] as ASTExpr,
      sourceloc: this.loc(ctx),
    } satisfies ASTSpreadExpr);
  };

  exitPostfixExpr = (ctx: PostfixExprContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length < 1) {
      throw new InternalError("PostfixExpr stack underflow");
    }

    let i = 0;
    let expr = produced[i++] as ASTExpr;

    for (const postfix of ctx.postfix()) {
      if (postfix.PLUSPLUS() || postfix.MINUSMINUS()) {
        const opText = postfix.getText();
        expr = {
          variant: "PostIncrExpr",
          expr: expr,
          operation: this.incrOpFromText(opText),
          sourceloc: this.loc(postfix),
        } satisfies ASTPostIncrExpr;
        continue;
      }

      if (postfix.LB() && postfix.RB()) {
        const argCount = postfix.argList()?.argExpr().length ?? 0;
        const args = produced.slice(i, i + argCount) as ASTExpr[];
        i += argCount;

        const allocator = postfix.withAllocator()
          ? (produced[i++] as ASTExpr)
          : null;

        expr = {
          variant: "ExprCallExpr",
          calledExpr: expr,
          arguments: args,
          allocator: allocator,
          sourceloc: this.loc(postfix),
        } satisfies ASTExprCallExpr;
        continue;
      }

      if (postfix.DOT() && postfix.LBRACKET() && postfix.RBRACKET()) {
        if (i >= produced.length) {
          throw new InternalError(
            "PostfixExpr comptime member access missing expression"
          );
        }

        const memberExpr = produced[i++] as ASTExpr;

        expr = {
          variant: "ExprComptimeMemberAccess",
          expr: expr,
          memberExpr: memberExpr,
          sourceloc: this.loc(postfix),
        } satisfies ASTExprComptimeMemberAccess;
        continue;
      }

      if (postfix.LBRACKET() && postfix.RBRACKET()) {
        const indexCount = postfix.indexList()?.subscriptExpr().length ?? 0;
        const indices = produced.slice(
          i,
          i + indexCount
        ) as ASTSubscriptIndexExpr[];
        i += indexCount;

        expr = {
          variant: "ArraySubscriptExpr",
          expr: expr,
          indices: indices,
          sourceloc: this.loc(postfix),
        } satisfies ASTArraySubscriptExpr;
        continue;
      }

      if (postfix.DOT()) {
        if (i >= produced.length) {
          throw new InternalError("PostfixExpr member access missing segment");
        }

        const segment = produced[i++] as {
          name: string;
          generics: ASTExpr[];
          sourceloc: SourceLoc;
        };

        expr = {
          variant: "ExprMemberAccess",
          expr: expr,
          member: segment.name,
          generics: segment.generics,
          sourceloc: this.loc(postfix),
        } satisfies ASTExprMemberAccess;
        continue;
      } else if (postfix.QUESTIONDOT()) {
        if (i >= produced.length) {
          throw new InternalError("PostfixExpr member access missing segment");
        }

        const segment = produced[i++] as {
          name: string;
          generics: ASTExpr[];
          sourceloc: SourceLoc;
        };

        expr = {
          variant: "OptionalChainingExprMemberAccess",
          expr: expr,
          member: segment.name,
          generics: segment.generics,
          sourceloc: this.loc(postfix),
        } satisfies ASTOptionalChainingExprMemberAccess;
        continue;
      }

      if (postfix.AS() || postfix.IS() || postfix.ISNOT()) {
        if (i >= produced.length) {
          throw new InternalError("PostfixExpr AS/IS missing datatype");
        }

        const datatype = produced[i++] as ASTExpr;

        if (postfix.AS()) {
          expr = {
            variant: "ExplicitCastExpr",
            expr: expr,
            castedTo: datatype,
            sourceloc: this.loc(postfix),
          } satisfies ASTExplicitCastExpr;
        } else {
          expr = {
            variant: "ExprIsTypeExpr",
            expr: expr,
            comparisonType: datatype,
            inverted: postfix.ISNOT() !== null,
            sourceloc: this.loc(postfix),
          } satisfies ASTExprIsTypeExpr;
        }

        continue;
      }

      if (postfix.QUESTIONEXCL()) {
        expr = {
          variant: "ErrorPropagationExpr",
          expr: expr,
          sourceloc: this.loc(postfix),
        } satisfies ASTErrorPropagationExpr;
        continue;
      }

      throw new InternalError("PostfixExpr encountered unknown postfix");
    }

    if (i !== produced.length) {
      throw new InternalError("PostfixExpr stack mismatch");
    }

    this.stack.push(expr);
  };

  exitMultiplicative = (ctx: MultiplicativeContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = this.collectOperatorTokens(
      ctx.MUL(),
      ctx.DIV(),
      ctx.MOD()
    ).map((t) => t.getText());

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Multiplicative stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: this.binaryOpFromText(operators[idx]),
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitAdditive = (ctx: AdditiveContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = this.collectOperatorTokens(ctx.PLUS(), ctx.MINUS()).map(
      (t) => t.getText()
    );

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Additive stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: this.binaryOpFromText(operators[idx]),
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitComparison = (ctx: ComparisonContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = this.collectOperatorTokens(
      ctx.LANGLE(),
      ctx.RANGLE(),
      ctx.LEQ(),
      ctx.GEQ()
    ).map((t) => t.getText());

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Comparison stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: this.binaryOpFromText(operators[idx]),
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitEquality = (ctx: EqualityContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = this.collectOperatorTokens(
      ctx.DOUBLEEQUALS(),
      ctx.NOTEQUALS()
    ).map((t) => t.getText());

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Equality stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: this.binaryOpFromText(operators[idx]),
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitLogical = (ctx: LogicalContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = this.collectOperatorTokens(
      ctx.DOUBLEAND(),
      ctx.DOUBLEOR(),
      ctx.SINGLEOR()
    ).map((t) => t.getText());

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Logical stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: this.binaryOpFromText(operators[idx]),
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitNullish = (ctx: NullishContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start) as ASTExpr[];

    const operators = ctx.DOUBLEQUESTION();

    if (produced.length !== operators.length + 1) {
      throw new InternalError("Nullish stack mismatch");
    }

    let expr = produced[0];
    for (let idx = 0; idx < operators.length; idx++) {
      expr = {
        variant: "BinaryExpr",
        a: expr,
        b: produced[idx + 1],
        operation: EBinaryOperation.NullishCoalesce,
        sourceloc: this.loc(ctx),
      } satisfies ASTBinaryExpr;
    }

    this.stack.push(expr);
  };

  exitTernary = (ctx: TernaryContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (ctx.ATTEMPT()) {
      const attemptBodies = ctx.attemptBody();
      if (produced.length !== 1 + attemptBodies.length) {
        throw new InternalError("Ternary attempt stack mismatch");
      }

      let elseScope: ASTScope | null = null;
      let elseVar: string | null = null;
      let recoverScope: ASTScope | null = null;
      let recoverVar: string | null = null;

      for (let i = 0; i < attemptBodies.length; i++) {
        const body = attemptBodies[i];
        const scope = produced[i + 1] as ASTScope;
        if (body.ELSE()) {
          if (elseScope !== null) {
            throw new InternalError("Duplicate else in attempt");
          }
          elseScope = scope;
          elseVar = body.id() ? body.id()!.getText() : null;
        } else if (body.RECOVER()) {
          if (recoverScope !== null) {
            throw new InternalError("Duplicate recover in attempt");
          }
          recoverScope = scope;
          recoverVar = body.id() ? body.id()!.getText() : null;
        }
      }

      this.stack.push({
        variant: "AttemptExpr",
        attemptScope: produced[0] as ASTScope,
        elseScope: elseScope,
        elseVar: elseVar,
        recoverScope: recoverScope,
        recoverVar: recoverVar,
        sourceloc: this.loc(ctx),
      } satisfies ASTAttemptExpr);
      return;
    }

    if (!ctx.QUESTIONMARK()) {
      if (produced.length !== 1) {
        throw new InternalError("Ternary stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (produced.length !== 3) {
      throw new InternalError("Ternary stack mismatch");
    }

    this.stack.push({
      variant: "TernaryExpr",
      condition: produced[0] as ASTExpr,
      thenExpr: produced[1] as ASTExpr,
      else: produced[2] as ASTExpr,
      sourceloc: this.loc(ctx),
    } satisfies ASTTernaryExpr);
  };

  exitAssignment = (ctx: AssignmentContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (!ctx.assignOp()) {
      if (produced.length !== 1) {
        throw new InternalError("Assignment stack mismatch");
      }

      this.stack.push(produced[0]);
      return;
    }

    if (produced.length !== 2) {
      throw new InternalError("Assignment operator stack mismatch");
    }

    const target = produced[0] as ASTExpr;
    const value = produced[1] as ASTExpr;
    const opText = ctx.assignOp()!.getText();

    this.stack.push({
      variant: "ExprAssignmentExpr",
      target: target,
      value: value,
      operation: this.assignOpFromText(opText),
      sourceloc: this.loc(ctx),
    } satisfies ASTExprAssignmentExpr);
  };

  exitCInlineStatement = (ctx: CInlineStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("CInlineStatement stack mismatch");
    }

    const expr = produced[0] as ASTExpr;

    this.stack.push({
      variant: "InlineCStatement",
      expr: expr,
      sourceloc: this.loc(ctx),
    } satisfies ASTInlineCStatement);
  };

  exitExprStatement = (ctx: ExprStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("ExprStatement stack mismatch");
    }

    const expr = produced[0] as ASTExpr;

    this.stack.push({
      variant: "ExprStatement",
      expr: expr,
      semicolon: Boolean(ctx.SEMI()),
      sourceloc: this.loc(ctx),
    } satisfies ASTExprStatement);
  };

  // `do { ... }` used bare as a statement. See the grammar comment on
  // DoStatement/AttemptStatement for why these need their own alternatives.
  exitDoStatement = (ctx: DoStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("DoStatement stack mismatch");
    }

    const expr = produced[0] as ASTExpr;

    this.stack.push({
      variant: "ExprStatement",
      expr: expr,
      semicolon: Boolean(ctx.SEMI()),
      sourceloc: this.loc(ctx),
    } satisfies ASTExprStatement);
  };

  // `attempt { ... } (else|recover)? { ... }` used bare as a statement, with the
  // trailing semicolon optional. Builds the same ASTAttemptExpr as the
  // expression form (see exitTernary's ATTEMPT branch), just reached via a
  // dedicated statement alternative so it doesn't require a semicolon.
  exitAttemptStatement = (ctx: AttemptStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const attemptBodies = ctx.attemptBody();
    if (produced.length !== 1 + attemptBodies.length) {
      throw new InternalError("AttemptStatement stack mismatch");
    }

    let elseScope: ASTScope | null = null;
    let elseVar: string | null = null;
    let recoverScope: ASTScope | null = null;
    let recoverVar: string | null = null;

    for (let i = 0; i < attemptBodies.length; i++) {
      const body = attemptBodies[i];
      const scope = produced[i + 1] as ASTScope;
      if (body.ELSE()) {
        if (elseScope !== null) {
          throw new InternalError("Duplicate else in attempt");
        }
        elseScope = scope;
        elseVar = body.id() ? body.id()!.getText() : null;
      } else if (body.RECOVER()) {
        if (recoverScope !== null) {
          throw new InternalError("Duplicate recover in attempt");
        }
        recoverScope = scope;
        recoverVar = body.id() ? body.id()!.getText() : null;
      }
    }

    this.stack.push({
      variant: "ExprStatement",
      expr: {
        variant: "AttemptExpr",
        attemptScope: produced[0] as ASTScope,
        elseScope: elseScope,
        elseVar: elseVar,
        recoverScope: recoverScope,
        recoverVar: recoverVar,
        sourceloc: this.loc(ctx),
      } satisfies ASTAttemptExpr,
      semicolon: Boolean(ctx.SEMI()),
      sourceloc: this.loc(ctx),
    } satisfies ASTExprStatement);
  };

  exitReturnStatement = (ctx: ReturnStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let expr: ASTExpr | undefined;

    if (ctx.expr()) {
      if (produced.length !== 1) {
        throw new InternalError("ReturnStatement stack mismatch");
      }
      expr = produced[0] as ASTExpr;
    } else if (produced.length !== 0) {
      throw new InternalError("ReturnStatement stack mismatch");
    }

    this.stack.push({
      variant: "ReturnStatement",
      expr: expr,
      sourceloc: this.loc(ctx),
    } satisfies ASTReturnStatement);
  };

  exitBreakStatement = (ctx: BreakStatementContext) => {
    this.stack.push({
      variant: "BreakStatement",
      sourceloc: this.loc(ctx),
    } satisfies ASTBreakStatement);
  };

  exitContinueStatement = (ctx: ContinueStatementContext) => {
    this.stack.push({
      variant: "ContinueStatement",
      sourceloc: this.loc(ctx),
    } satisfies ASTContinueStatement);
  };

  exitVariableCreationStatementRule = (
    ctx: VariableCreationStatementRuleContext
  ) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    let datatype: ASTExpr | undefined;
    if (ctx.typeExpr()) {
      datatype = produced[i++] as ASTExpr;
    }

    let expr: ASTExpr | undefined;
    if (ctx.expr()) {
      expr = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError("VariableCreationStatementRule stack mismatch");
    }

    this.stack.push({
      variant: "VariableDefinitionStatement",
      mutability: this.mutability(ctx),
      stackref: Boolean(ctx._stackref),
      comptime: Boolean(ctx._comptime),
      name: ctx.id().getText(),
      sourceloc: this.loc(ctx),
      datatype: datatype,
      expr: expr,
      variableContext: EVariableContext.FunctionLocal,
    } satisfies ASTVariableDefinitionStatement);
  };

  exitTupleDestructuringStatementRule = (
    ctx: TupleDestructuringStatementRuleContext
  ) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;
    let datatype: ASTExpr | undefined;
    if (ctx.typeExpr()) {
      datatype = produced[i++] as ASTExpr;
    }
    const expr = produced[i++] as ASTExpr;
    if (i !== produced.length) {
      throw new InternalError("TupleDestructuringStatementRule stack mismatch");
    }

    this.stack.push({
      variant: "TupleDestructuringStatement",
      mutability: this.mutability(ctx),
      names: ctx.id().map((id) => id.getText()),
      datatype: datatype,
      expr: expr,
      sourceloc: this.loc(ctx),
    } satisfies ASTTupleDestructuringStatement);
  };

  exitVariableCreationStatement = (ctx: VariableCreationStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("VariableCreationStatement stack mismatch");
    }

    // passthrough
    this.stack.push(produced[0]);
  };

  exitForEachStatement = (ctx: ForEachStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 2) {
      throw new InternalError("ForEachStatement stack mismatch");
    }

    const value = produced[0] as ASTExpr;
    const body = produced[1] as ASTScope;

    this.stack.push({
      variant: "ForEachStatement",
      loopVariable: ctx.id()[0].getText(),
      indexVariable: ctx.id().length > 1 ? ctx.id()[1].getText() : null,
      value: value,
      body: body,
      sourceloc: this.loc(ctx),
      comptime: Boolean(ctx._comptime),
    } satisfies ASTForEachStatement);
  };

  exitForStatement = (ctx: ForStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    let initStatement: ASTStatement | null = null;
    if (ctx.statement()) {
      initStatement = produced[i++] as ASTStatement;
    }

    let loopCondition: ASTExpr | null = null;
    if (ctx._condition) {
      loopCondition = produced[i++] as ASTExpr;
    }

    let loopIncrement: ASTExpr | null = null;
    if (ctx._incr) {
      loopIncrement = produced[i++] as ASTExpr;
    }

    const body = produced[i++] as ASTScope;

    if (i !== produced.length) {
      throw new InternalError("ForStatement stack mismatch");
    }

    this.stack.push({
      variant: "ForStatement",
      initStatement: initStatement,
      loopCondition: loopCondition,
      loopIncrement: loopIncrement,
      body: body,
      sourceloc: this.loc(ctx),
      comptime: Boolean(ctx._comptime),
    } satisfies ASTForStatement);
  };

  exitIfStatementCondition = (ctx: IfStatementConditionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("IfStatementCondition stack mismatch");
    }

    const expr = produced[0] as ASTExpr;

    this.stack.push({
      type: "expr",
      expr: expr,
    } satisfies IfStatementCondition);
  };

  exitIfLetStatementCondition = (ctx: IfLetStatementConditionContext) => {
    assert(ctx._letExpr);

    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;

    let datatype: ASTExpr | null = null;
    if (ctx.typeExpr()) {
      datatype = produced[i++] as ASTExpr;
    }

    const letExpr = produced[i++] as ASTExpr;

    let guardExpr: ASTExpr | null = null;
    if (ctx._guardExpr) {
      guardExpr = produced[i++] as ASTExpr;
    }

    if (i !== produced.length) {
      throw new InternalError("IfLetStatementCondition stack mismatch");
    }

    this.stack.push({
      type: "let",
      name: ctx.id().getText(),
      datatype: datatype,
      letExpr: letExpr,
      guardExpr: guardExpr,
    } satisfies IfStatementCondition);
  };

  processIfStatement(
    ctx: IfStatementContext | ComptimeIfStatementContext,
    comptime: boolean
  ) {
    if (!ctx._then) {
      throw new InternalError("then scope is missing");
    }

    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const transformCondition = (cond: IfStatementCondition) => {
      if (cond.type === "let") {
        return {
          condition: cond.guardExpr,
          letCondition: {
            name: cond.name,
            type: cond.datatype,
            expr: cond.letExpr,
          },
        };
      }
      return {
        condition: cond.expr,
        letCondition: null,
      };
    };

    let i = 0;

    // --- if condition (required)
    if (i >= produced.length) {
      throw new InternalError("IfStatement missing if condition");
    }
    const ifCond = produced[i++] as IfStatementCondition;

    // --- then scope (required)
    if (i >= produced.length) {
      throw new InternalError("IfStatement missing then scope");
    }
    const thenScope = produced[i++] as ASTScope;

    // --- else-if pairs
    if (ctx._elseIfCondition.length !== ctx._elseIfThen.length) {
      throw new InternalError("inconsistent length");
    }

    const elseIfs: {
      condition: ASTExpr | null;
      letCondition: {
        name: string;
        type: ASTExpr | null;
        expr: ASTExpr;
      } | null;
      thenScope: ASTScope;
    }[] = [];

    for (let k = 0; k < ctx._elseIfCondition.length; k++) {
      const cond = produced[i++] as IfStatementCondition;
      const then = produced[i++] as ASTScope;

      elseIfs.push({
        ...transformCondition(cond),
        thenScope: then,
      });
    }

    // --- else block (optional)
    let elseBlock: ASTScope | undefined;
    if (ctx._elseBlock) {
      elseBlock = produced[i++] as ASTScope;
    }

    if (i !== produced.length) {
      throw new InternalError("IfStatement stack mismatch");
    }

    const head = transformCondition(ifCond);

    this.stack.push({
      variant: "IfStatement",
      ...head,
      thenScope: thenScope,
      sourceloc: this.loc(ctx),
      elseIfs: elseIfs,
      comptime: comptime,
      else: elseBlock,
    } satisfies ASTIfStatement);
  }

  exitIfStatement = (ctx: IfStatementContext) => {
    this.processIfStatement(ctx, false);
  };

  exitComptimeIfStatement = (ctx: ComptimeIfStatementContext) => {
    this.processIfStatement(ctx, true);
  };

  exitWhileStatement = (ctx: WhileStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 2) {
      throw new InternalError("WhileStatement stack mismatch");
    }

    const condition = produced[0];
    const body = produced[1];

    this.stack.push({
      variant: "WhileStatement",
      letCondition: null,
      condition: condition,
      body: body,
      sourceloc: this.loc(ctx),
    } satisfies ASTWhileStatement);
  };

  exitWhileLetStatement = (ctx: WhileLetStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const exprs = ctx.expr();
    assert(exprs.length >= 1 && exprs.length <= 2);

    let i = 0;

    // datatype (optional)
    const type = ctx.typeExpr() ? produced[i++] : null;

    // let expression (required)
    if (i >= produced.length) {
      throw new InternalError("WhileLetStatement missing let expr");
    }
    const letExpr = produced[i++];

    // condition (optional)
    const condition = exprs.length === 2 ? produced[i++] : null;

    // body (required)
    if (i >= produced.length) {
      throw new InternalError("WhileLetStatement missing body");
    }
    const body = produced[i++];

    if (i !== produced.length) {
      throw new InternalError("WhileLetStatement stack mismatch");
    }

    this.stack.push({
      variant: "WhileStatement",
      letCondition: {
        name: ctx.id().getText(),
        type: type,
        expr: letExpr,
      },
      condition: condition,
      body: body,
      sourceloc: this.loc(ctx),
    } satisfies ASTWhileStatement);
  };

  exitTypeAliasDirective = (ctx: TypeAliasDirectiveContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let i = 0;
    let annotations: ASTMetaAnnotationItem[] = [];
    if (ctx.metaAnnotation()) {
      annotations = produced[i++] as ASTMetaAnnotationItem[];
    }

    const datatype = produced[i++];

    if (i !== produced.length) {
      throw new InternalError("TypeAliasDirective stack mismatch");
    }

    assert(ctx._name !== null && ctx._name !== undefined);
    assert(ctx._name.getText());

    const generics = ctx
      .id()
      .slice(1)
      .map((g) => g.getText());

    this.stack.push({
      variant: "AliasDef",
      // One rule, two keywords: `type` is `alias` plus the datatype check.
      typeOnly: ctx._kw?.type === HazeLexer.TYPE,
      datatype: datatype,
      export: Boolean(ctx._export_),
      extern: this.exlang(ctx),
      generics: generics.map((p) => ({
        name: p,
        sourceloc: this.loc(ctx),
      })),
      pub: Boolean(ctx._pub),
      name: ctx._name.getText(),
      annotations: annotations,
      sourceloc: this.loc(ctx),
    } satisfies ASTAliasDef);
  };

  exitTypeAliasStatement = (ctx: TypeAliasStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("TypeAliasStatement stack mismatch");
    }

    this.stack.push(produced[0]);
  };

  exitAggregateLiteralElement = (ctx: AggregateLiteralElementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 1) {
      throw new InternalError("AggregateLiteralElement stack mismatch");
    }

    const value = produced[0];

    // A spread produces a SpreadExpr node; unwrap it and record the flag, so
    // every consumer sees a plain element with `spread` set rather than having
    // to know about a wrapper.
    if (ctx.spreadExpr()) {
      const spread = value as ASTSpreadExpr;
      this.stack.push({
        key: null,
        value: spread.expr,
        spread: true,
        sourceloc: this.loc(ctx),
      } satisfies ASTAggregateLiteralElement);
      return;
    }

    this.stack.push({
      key: ctx._key?.getText() ?? null,
      value: value,
      spread: false,
      sourceloc: this.loc(ctx),
    } satisfies ASTAggregateLiteralElement);
  };

  exitImportStatement = (ctx: ImportStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    if (produced.length !== 0) {
      throw new InternalError("ImportStatement produced unexpected children");
    }

    const alias = ctx._alias ? ctx._alias.getText() : null;

    let result: ASTModuleImport;

    if (ctx._path) {
      assert(ctx._path.text);
      result = {
        alias: alias,
        mode: "path",
        name: this.trimAndUnescapeStringLiteral(
          ctx._path.text,
          1,
          this.loc(ctx)
        ),
        sourceloc: this.loc(ctx),
        variant: "ModuleImport",
      };
    } else {
      assert(ctx._module_);
      result = {
        alias: alias,
        mode: "module",
        name: ctx._module_.getText(),
        sourceloc: this.loc(ctx),
        variant: "ModuleImport",
      };
    }

    this.stack.push(result);
  };

  exitFromImportStatement = (ctx: FromImportStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // This rule should not produce semantic children
    if (produced.length !== 0) {
      throw new InternalError(
        "FromImportStatement produced unexpected children"
      );
    }

    const symbols = ctx.importAs().map((imp) => {
      assert(imp._symbol_);
      return {
        alias: imp._alias?.getText() || null,
        symbol: imp._symbol_.getText(),
      };
    });

    let result: ASTSymbolImport;

    if (ctx._path) {
      assert(ctx._path.text);
      result = {
        symbols: symbols,
        mode: "path",
        name: this.trimAndUnescapeStringLiteral(
          ctx._path.text,
          1,
          this.loc(ctx)
        ),
        sourceloc: this.loc(ctx),
        variant: "SymbolImport",
      };
    } else {
      assert(ctx._module_);
      result = {
        symbols: symbols,
        mode: "module",
        name: ctx._module_.getText(),
        sourceloc: this.loc(ctx),
        variant: "SymbolImport",
      };
    }

    this.stack.push(result);
  };

  exitRaiseStatement = (ctx: RaiseStatementContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    let expr: ASTExpr | null = null;

    if (ctx.expr()) {
      if (produced.length !== 1) {
        throw new InternalError("RaiseStatement stack mismatch");
      }
      expr = produced[0];
    } else if (produced.length !== 0) {
      throw new InternalError("RaiseStatement unexpected children");
    }

    this.stack.push({
      variant: "RaiseStatement",
      expr: expr,
      sourceloc: this.loc(ctx),
    } satisfies ASTRaiseStatement);
  };

  exitGlobalDeclaration = (ctx: GlobalDeclarationContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // produced already contains all child results
    // some children may push arrays → flatten once

    const flat = produced.flat();

    this.stack.push(flat);
  };

  exitNamespaceDefinition = (ctx: NamespaceDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const declarations: any[] = [];
    for (const x of produced) {
      if (Array.isArray(x)) {
        declarations.push(...x);
      } else if (x != null) {
        declarations.push(x);
      }
    }

    const names = ctx
      .id()
      .map((c) => c.getText())
      .reverse();

    let current: ASTNamespaceDefinition = {
      variant: "NamespaceDefinition",
      declarations: declarations,
      export: Boolean(ctx._export_),
      name: names[0],
      sourceloc: this.loc(ctx),
    };

    for (const name of names.slice(1)) {
      current = {
        variant: "NamespaceDefinition",
        declarations: [current],
        export: Boolean(ctx._export_),
        name: name,
        sourceloc: this.loc(ctx),
      };
    }

    this.stack.push(current);
  };

  exitModuleNamespaceDefinition = (ctx: ModuleNamespaceDefinitionContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    const declarations: any[] = [];
    for (const x of produced) {
      if (Array.isArray(x)) {
        declarations.push(...x);
      } else if (x != null) {
        declarations.push(x);
      }
    }

    assert(ctx._moduleName);
    const moduleName = ctx._moduleName.getText();
    // _moduleVersion/_moduleId are Tokens (STRING_LITERAL), use .text to get value
    const moduleVersionRaw = ctx._moduleVersion?.text ?? '""';
    const moduleIdRaw = ctx._moduleId?.text ?? '""';
    // Strip surrounding quotes from the string literals
    const moduleVersion = moduleVersionRaw.slice(1, -1);
    const moduleId = moduleIdRaw.slice(1, -1);

    const node: ASTModuleNamespaceDefinition = {
      variant: "ModuleNamespaceDefinition",
      declarations: declarations,
      export: Boolean(ctx._export_),
      moduleName: moduleName,
      moduleVersion: moduleVersion,
      moduleId: moduleId,
      sourceloc: this.loc(ctx),
    };

    this.stack.push(node);
  };

  exitRegexLiteral = (ctx: RegexLiteralContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // this rule should not have semantic children
    if (produced.length !== 0) {
      throw new InternalError("RegexLiteral produced unexpected children");
    }

    const text = ctx.REGEX_LITERAL().getText();

    if (!text.startsWith('r"')) {
      throw new Error("not a regex literal");
    }

    const lastQuote = text.lastIndexOf('"');

    if (lastQuote < 2) {
      throw new Error("malformed regex literal");
    }

    const pattern = text.slice(2, lastQuote);
    const flags = text.slice(lastQuote + 1);

    const allowedFlags = new Set(["i", "m", "s", "u", "g"]);
    const flagSet = new Set<string>();

    for (const c of flags.toLowerCase()) {
      if (!allowedFlags.has(c)) {
        throw new CompilerError(
          `unknown regex flag '${c}'`,
          this.loc(ctx),
          HazeErrorCode.UnknownRegexFlag
        );
      }
      if (flagSet.has(c)) {
        throw new CompilerError(
          `duplicate regex flag '${c}'`,
          this.loc(ctx),
          HazeErrorCode.DuplicateRegexFlag
        );
      }
      flagSet.add(c);
    }

    this.stack.push({
      type: EPrimitive.Regex,
      pattern: pattern,
      flags: flagSet,
      id: null,
    } satisfies LiteralValue);
  };

  trimAndUnescapeStringLiteral(
    raw: string,
    stripQuotes: number,
    sourceloc: SourceLoc
  ): string {
    // --- strip delimiters ---
    if (stripQuotes > 0) {
      raw = raw.slice(stripQuotes, -stripQuotes);
    }

    // --- trimming semantics ---

    // trim exactly one leading newline + indentation
    if (raw.startsWith("\n")) {
      let i = 1;
      while (raw[i] === " " || raw[i] === "\t") {
        i++;
      }
      raw = raw.slice(i);
    }

    // trim exactly one trailing newline + indentation
    if (raw.endsWith("\n") || raw.endsWith(" \n") || raw.endsWith("\t\n")) {
      let i = raw.length - 1;
      if (raw[i] !== "\n") {
        return raw;
      }

      i--;
      while (i >= 0 && (raw[i] === " " || raw[i] === "\t")) {
        i--;
      }
      raw = raw.slice(0, i + 1);
    }

    // --- unescape ---

    // A literal's value is UTF-8 text. `\x` and octal escapes are raw bytes:
    // those above 0x7F go through a streaming decoder, which hands out each
    // code point once its bytes are whole. `\u` / `\U` name a code point.
    // The first problem stands. The native parser (json.hz, JsonWriter)
    // applies the same rules with a TextStream.
    const notValidText = (problem: string) =>
      new CompilerError(
        `This string literal is not valid text: ${problem}`,
        sourceloc,
        HazeErrorCode.StringLiteralNotValidText
      );
    let out = "";
    // ignoreBOM keeps an escaped U+FEFF, which the decoder would otherwise
    // drop.
    const escapes = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    // Escaped bytes are waiting in `escapes` for the rest of their code point.
    let pending = false;
    const requireWholeCharacter = () => {
      if (pending) {
        throw notValidText("its escaped bytes end inside a UTF-8 character");
      }
    };
    const escapedByte = (v: number) => {
      if (v > 255) {
        throw notValidText("an octal escape is larger than one byte (\\377)");
      }
      if (v < 0x80) {
        requireWholeCharacter();
        out += String.fromCharCode(v);
        return;
      }
      let text: string;
      try {
        text = escapes.decode(new Uint8Array([v]), { stream: true });
      } catch {
        throw notValidText("its escaped bytes are not UTF-8");
      }
      out += text;
      pending = text.length === 0;
    };
    const escapedCodepoint = (cp: number) => {
      if ((cp >= 0xd8_00 && cp <= 0xdf_ff) || cp > 0x10_ff_ff) {
        throw notValidText(
          "a \\u escape names a surrogate or no code point at all"
        );
      }
      if (cp < 0x80) {
        escapedByte(cp);
        return;
      }
      requireWholeCharacter();
      out += String.fromCodePoint(cp);
    };

    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];

      if (c !== "\\") {
        requireWholeCharacter();
        out += c;
        continue;
      }

      const n = raw[++i];
      if (n === undefined) {
        throw new CompilerError(
          "Invalid escape: trailing \\",
          sourceloc,
          HazeErrorCode.InvalidEscapeTrailing
        );
      }

      switch (n) {
        case "b":
          escapedByte(8);
          break;
        case "t":
          escapedByte(9);
          break;
        case "n":
          escapedByte(10);
          break;
        case "f":
          escapedByte(12);
          break;
        case "r":
          escapedByte(13);
          break;
        case "\\":
          escapedByte(92);
          break;
        case '"':
          escapedByte(34);
          break;

        case "x": {
          const hex = raw.slice(i + 1, i + 3);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
            throw new CompilerError(
              "Invalid \\x escape",
              sourceloc,
              HazeErrorCode.InvalidXEscape
            );
          }
          escapedByte(Number.parseInt(hex, 16));
          i += 2;
          break;
        }

        case "u": {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new CompilerError(
              "Invalid \\u escape",
              sourceloc,
              HazeErrorCode.InvalidUEscape
            );
          }
          escapedCodepoint(Number.parseInt(hex, 16));
          i += 4;
          break;
        }

        case "U": {
          const hex = raw.slice(i + 1, i + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
            throw new CompilerError(
              "Invalid \\U escape",
              sourceloc,
              HazeErrorCode.InvalidUEscape2
            );
          }
          escapedCodepoint(Number.parseInt(hex, 16));
          i += 8;
          break;
        }

        default: {
          // octal \0 - \377
          if (/[0-7]/.test(n)) {
            let oct = n;
            for (let k = 0; k < 2; k++) {
              const d = raw[i + 1];
              if (d && /[0-7]/.test(d)) {
                oct += d;
                i++;
              } else {
                break;
              }
            }
            escapedByte(Number.parseInt(oct, 8));
          } else {
            throw new CompilerError(
              `Unknown escape: \\${n}`,
              sourceloc,
              HazeErrorCode.UnknownEscape
            );
          }
        }
      }
    }
    requireWholeCharacter();

    return out;
  }

  processFStringFragments(
    ctx: SingleFStringContext | TripleFStringContext,
    exprs: ASTExpr[],
    allocator: ASTExpr | null
  ): ASTFStringExpr {
    let exprIndex = 0;

    // --- build raw fragment stream (text + expr interleaved) ---

    const perCharacterFragments = ctx.interpolatedStringFragment().map((g) => {
      if (g.interpolatedStringExpression()) {
        if (exprIndex >= exprs.length) {
          throw new InternalError("FString expression underflow");
        }

        return {
          type: "expr",
          value: exprs[exprIndex++],
        } as const;
      }
      assert(g.FSTRING_GRAPHEME());

      let text = g.FSTRING_GRAPHEME()!.getText();
      if (text === "{{") {
        text = "{";
      }
      if (text === "}}") {
        text = "}";
      }
      if (text === '\\"""') {
        text = '"""';
      }

      return {
        type: "text",
        value: text,
      } as const;
    });

    if (exprIndex !== exprs.length) {
      throw new InternalError("FString expression count mismatch");
    }

    // --- merge adjacent text fragments ---

    const combinedFragments: (
      | { type: "expr"; value: ASTExpr }
      | { type: "text"; value: string }
    )[] = [];

    for (const fragment of perCharacterFragments) {
      if (fragment.type === "expr") {
        combinedFragments.push(fragment);
      } else {
        const last =
          combinedFragments.length > 0
            ? combinedFragments[combinedFragments.length - 1]
            : null;

        if (last && last.type === "text") {
          last.value += fragment.value;
        } else {
          combinedFragments.push({
            type: "text",
            value: fragment.value,
          });
        }
      }
    }

    // --- unescape text fragments ---

    const unescapedFragments = combinedFragments.map((f) => {
      if (f.type === "text") {
        return {
          type: "text",
          value: this.trimAndUnescapeStringLiteral(f.value, 0, this.loc(ctx)),
        } as const;
      }
      return f;
    });

    // --- final AST node ---

    return {
      variant: "FStringExpr",
      fragments: unescapedFragments,
      allocator: allocator,
      sourceloc: this.loc(ctx),
    };
  }

  exitFStringCommon(ctx: SingleFStringContext | TripleFStringContext) {
    // The stack changes only once the f-string is built. An exit that throws
    // (a literal that is not valid text) is run once more by ANTLR while the
    // error unwinds (exitRule in the enclosing rule's `finally`, before the
    // context was popped); it must find the stack as it was and throw again.
    const start = this.getMark(ctx);
    const produced = this.stack.slice(start);

    let allocator: ASTExpr | null = null;
    const exprs = produced;

    if (ctx._allocatorExpr) {
      allocator = exprs.pop()!;
    }

    const result = this.processFStringFragments(
      ctx,
      exprs as ASTExpr[],
      allocator
    );

    this.stack.length = start;
    this.stack.push(result);
  }

  exitSingleFString = (ctx: SingleFStringContext) => {
    this.exitFStringCommon(ctx);
  };

  exitTripleFString = (ctx: TripleFStringContext) => {
    this.exitFStringCommon(ctx);
  };

  exitSourceLocationPrefixRule = (ctx: SourceLocationPrefixRuleContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);

    // sanity check: this rule should not produce child AST nodes
    if (produced.length !== 0) {
      throw new InternalError(
        "SourceLocationPrefixRule produced unexpected children"
      );
    }

    const result = this.computeSourceLoc(ctx);

    if (this.sourcelocOverridePending.length > 0) {
      const lastIndex = this.sourcelocOverridePending.length - 1;
      if (!this.sourcelocOverridePending[lastIndex]) {
        this.sourcelocOverridePending[lastIndex] = true;
        this.sourcelocOverride.push(result);
      }
    }
  };

  enterGlobalDeclarationWithSource = (
    _ctx: GlobalDeclarationWithSourceContext
  ) => {
    this.sourcelocOverridePending.push(false);
  };
  exitGlobalDeclarationWithSource = (
    ctx: GlobalDeclarationWithSourceContext
  ) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    const didOverride = this.sourcelocOverridePending.pop();
    if (didOverride) {
      this.sourcelocOverride.pop();
    }

    // flatten declarations (this rule semantically returns a list)
    const flat: any[] = [];
    for (const x of produced) {
      if (Array.isArray(x)) {
        flat.push(...x);
      } else if (x != null) {
        flat.push(x);
      }
    }

    this.stack.push(flat);
  };

  computeSourceLoc = (
    ctx: SourceLocationPrefixRuleContext
  ): SourcelocOverrideEntry => {
    const stringLiteral = ctx.STRING_LITERAL();
    if (!stringLiteral) {
      throw new CompilerError(
        "Missing source location filename",
        this.loc(ctx),
        HazeErrorCode.MissingSourceLocationFilename
      );
    }

    const fullPath = this.trimAndUnescapeStringLiteral(
      stringLiteral.getText(),
      1,
      this.loc(ctx)
    );

    // "path:line:col[-endcol[.endline]]"  -> pin mode (historical)
    // "path:line"                          -> offset (line-map) mode
    //
    // The two numbers after `-` are (endLine, endCol) in that order -- the
    // same order formatSourceLoc prints, since it is what writes these specs.
    // A lone `-endcol` means the span ends on the start line.
    const match = fullPath.match(
      /^(.+?):(\d+)(?::(\d+)(?:-(\d+))?(?:\.(\d+))?)?$/
    );

    if (!match) {
      throw new CompilerError(
        `Invalid source location format: expected "path/to/file.hz:line[:col[-endcol[.endline]]]", got "${fullPath}"`,
        this.loc(ctx),
        HazeErrorCode.InvalidSourceLocationFormatExpectedPathFileHz
      );
    }

    // Relative paths are resolved against the directory of the file that
    // contains the directive, so generated files can carry portable paths.
    let filename = match[1];
    if (!nodePath.isAbsolute(filename)) {
      filename = nodePath.resolve(nodePath.dirname(this.filename), filename);
    }
    const line = Number.parseInt(match[2], 10);

    if (match[3] === undefined) {
      return {
        kind: "offset",
        filename: filename,
        line: line,
        anchorLine: ctx.start?.line ?? 0,
      };
    }

    // Columns in a spec are 1-based (that is what formatSourceLoc prints and
    // what the hzui plugin emits), while a SourceLoc column is 0-based, so
    // every column read out of a spec is converted here. Mirrors specColumn()
    // in the native parser.
    const specColumn = (raw: string) =>
      Math.max(0, Number.parseInt(raw, 10) - 1);

    const startCol = specColumn(match[3]);
    // `-a.b` is (endLine, endCol); a lone `-a` is an end column on the start
    // line. Group 4 is therefore only a column when group 5 is absent.
    const endLine = match[5] ? Number.parseInt(match[4], 10) : undefined;
    const endCol = match[5]
      ? specColumn(match[5])
      : match[4]
        ? specColumn(match[4])
        : undefined;

    const result: SourceLoc = {
      filename: filename,
      start: { line: line, column: startCol },
    };

    if (endCol !== undefined) {
      if (endLine === undefined) {
        result.end = { line: line, column: endCol };
      } else {
        result.end = { line: endLine, column: endCol };
      }
    }

    return { kind: "pin", loc: result };
  };

  enterStatementWithSource = (_ctx: StatementWithSourceContext) => {
    this.sourcelocOverridePending.push(false);
  };
  exitStatementWithSource = (ctx: StatementWithSourceContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    const didOverride = this.sourcelocOverridePending.pop();
    if (didOverride) {
      this.sourcelocOverride.pop();
    }
    // Push the inner statements back individually -- the enclosing scope
    // collects them exactly as if the directive block were not there.
    for (const stmt of produced) {
      this.stack.push(stmt);
    }
  };

  enterStructContentWithSourceloc = (
    _ctx: StructContentWithSourcelocContext
  ) => {
    this.sourcelocOverridePending.push(false);
  };
  exitStructContentWithSourceloc = (ctx: StructContentWithSourcelocContext) => {
    const start = this.getMark(ctx);
    const produced = this.stack.splice(start);
    const didOverride = this.sourcelocOverridePending.pop();
    if (didOverride) {
      this.sourcelocOverride.pop();
    }

    // Push the inner contents back individually, exactly as if the directive
    // block were not there. They are re-pushed in whatever shape the
    // structContent alternatives produce -- StructMethod and
    // NestedStructDefinition wrap their node in a one-element array, while
    // StructMember pushes the node bare -- because exitStructDefinition's
    // processContent already recurses through those wrappers.
    for (const v of produced) {
      this.stack.push(v);
    }
  };
}
