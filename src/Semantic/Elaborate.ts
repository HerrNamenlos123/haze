import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import {
  Collect,
  CONTEXT_VARIABLE_NAME,
  funcSymHasParameterPack,
  printCollectedSymbol,
} from "../SymbolCollection/SymbolCollection";
import {
  type ASTMetaAnnotationItem,
  EAssignmentOperation,
  EBinaryOperation,
  EDatatypeMutability,
  EExternLanguage,
  EIncrOperation,
  EOverloadedOperator,
  EUnaryOperation,
  EVariableMutability,
  EStorageClass,
} from "../shared/AST";
import { getModuleGlobalNamespaceName } from "../shared/Config";
import { mapOutputPath } from "../shared/OutputPaths";
import {
  EMethodType,
  EPrimitive,
  ETypeModifier,
  EVariableContext,
  type LiteralValue,
  primitiveToString,
  stringToPrimitive,
} from "../shared/common";
import {
  assert,
  assertCompilerError,
  CompilerError,
  type ElaborationPathFrame,
  ErrorType,
  formatElaborationPath,
  formatSourceLoc,
  InternalError,
  printCompilerMessage,
  printWarningMessage,
  type SourceLoc,
  type SourceLocNotNull,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { makeTempId, makeTempName } from "../shared/store";
import { decodeTextFile } from "../shared/Text";
import {
  ConditionFacts,
  type ConstraintPath,
  ConstraintSet,
} from "./Constraint";
import { Conversion } from "./Conversion";
import {
  COMPLETION_PLACEHOLDER,
  CompletionProbe,
  CompletionResult,
  type CompletionPosition,
} from "./Completion";
import { computeTypeUseFingerprint, fingerprintToHazeInt } from "./Fingerprint";
import {
  ctValueToExpr,
  EvalCTFE,
  EvalCTFEBoolean,
  EvalCTFEOrFail,
  evalCT,
  evalCTMemberAccess,
  EvalCTFENumericValue,
  getLiteralIntegerValue,
} from "./CTFE";
import {
  makeCallableDatatypeAvailable,
  makeDeferredFunctionDatatypeAvailable,
  makeDynamicArrayDatatypeAvailable,
  makeFunctionDatatypeAvailable,
  makeRawFunctionDatatypeAvailable,
  makeStackArrayDatatypeAvailable,
  makeTupleDatatypeAvailable,
  makeTypeUse,
  rejectNamespaceAsValueType,
} from "./LookupDatatype";
import { Semantic } from "./SemanticTypes";
import { findClosestByLevenshtein } from "../utils";

function isPowerOfTwo(x: bigint): boolean {
  // biome-ignore lint/suspicious/noBitwiseOperators: false
  return x > 0n && (x & (x - 1n)) === 0n;
}

// Thrown specifically when a generic parameter has zero deduction candidates (as opposed to
// conflicting ones). Callers may catch this to retry after eagerly elaborating a deferred
// closure argument to provide a missing candidate; see callExpr()'s promote-and-retry logic.
class GenericDeductionIncompleteError extends CompilerError {}

// What a call's arguments say about generic parameters: for each one, every
// type found where a parameter's declared type names it. depth=0 means T
// appeared directly as the parameter type; higher values mean T is inside a
// wrapper (reactive<T>, T[], callable<T>, Box<T>, etc.). Lower depth takes
// priority (resolveGenericDeductions).
type GenericDeductions = Map<
  Collect.SymbolId,
  { typeUseId: Semantic.TypeUseId; depth: number; paramIndex: number }[]
>;

// The arguments of a call as overload resolution and generic deduction see
// them. exprId is null for an argument not elaborated yet (a lambda literal,
// an untyped aggregate literal).
type CallArguments = {
  index: number;
  exprId: Semantic.ExprId | null;
  collectExprId?: Collect.ExprId;
}[];

// How collectGenericDeductions judges whether an argument fits a pattern.
// `explicit`: the generic arguments written at the call. `topLevel`: set only
// by overload matching, for the top level of a call argument, the one place
// the argument itself can still convert; `conversions` is true in the
// implicit-conversion tier.
type GenericShape = {
  explicit: ReadonlyMap<Collect.SymbolId, Semantic.ExprId>;
  topLevel: {
    exprId: Semantic.ExprId;
    conversions: boolean;
    sourceloc: SourceLoc;
  } | null;
};

// Array methods the compiler implements itself, as synthetic functions with
// inline C bodies (see the DynamicArrayDatatype branch of resolveMemberAccess).
// Any other name on an array is looked for in the standard library's `array`
// namespace instead -- that is what makes map/filter, and anything added later,
// ordinary Haze code rather than compiler internals.
//
// `push`, `reserve` and `clear` are deliberately NOT in this set even though
// the compiler can still build them: the standard library defines them
// (stdlib/core/src/array.hz) and gets first refusal, so the built-in versions
// now only serve a build that has no standard library at all. Moving another
// one out is the same two steps -- write the function in `array`, delete the
// name from here.
const ARRAY_BUILTIN_METHODS = new Set(["length", "insert", "remove", "pop"]);

/**
 * The calls every type value takes under a concrete name
 * (tryResolveTypeReflectionCall): only as a call, `T.hasField("x")`, never as
 * a value. Part of the member table completion reads.
 */
const TYPE_REFLECTION_CALLS: ReadonlySet<string> = new Set([
  "hasAttribute",
  "isAttributeOfType",
  "getAttribute",
  "hasField",
  "hasFieldDefault",
  "fieldDefault",
  "hasFieldAttribute",
  "isFieldAttributeOfType",
  "getFieldAttribute",
  "hasVariant",
]);

/**
 * The context intrinsics (tryContextIntrinsicCall), only as calls:
 * `context.clone(fn)` on the context variable, `Context.init(ctx, fn)` on
 * the core Context type.
 */
const CONTEXT_CLONE_CALL = "clone";
const CONTEXT_INIT_CALL = "init";

/**
 * The members a dynamic array value has under a concrete name
 * (resolveMemberAccess). A call `items.m(...)` goes to an exported
 * `array.m` first unless m is in ARRAY_BUILTIN_METHODS; the stdlib's array
 * namespace adds the rest of an array's methods (tryResolveArrayExtensionCall).
 */
const DYNAMIC_ARRAY_MEMBERS = [
  "length",
  "push",
  "reserve",
  "insert",
  "remove",
  "pop",
  "clear",
] as const;
type DynamicArrayMember = (typeof DYNAMIC_ARRAY_MEMBERS)[number];
function isDynamicArrayMember(name: string): name is DynamicArrayMember {
  return (DYNAMIC_ARRAY_MEMBERS as readonly string[]).includes(name);
}

/** The members a reactive dynamic array has (resolveMemberAccessOnReactiveArray). */
const REACTIVE_ARRAY_MEMBERS = ["length", "push", "pop", "reserve"] as const;
type ReactiveArrayMember = (typeof REACTIVE_ARRAY_MEMBERS)[number];
function isReactiveArrayMember(name: string): name is ReactiveArrayMember {
  return (REACTIVE_ARRAY_MEMBERS as readonly string[]).includes(name);
}

/** Every value's `toString()` (generateToStringMethod). */
const TO_STRING_MEMBER = "toString";
/** `length` on str, tuple and fixed array values. */
const LENGTH_MEMBER = "length";

/** What one str method is built from (see provideBuiltinMethod). */
type StrMethodSpec = {
  lowLevelFuncName: string;
  cFunction: string;
  parameters: {
    name: string;
    optional?: boolean;
    type: Semantic.TypeUseId;
  }[];
  returnType: Semantic.TypeUseId;
  trailingCArgs: string[];
  /**
   * Haze source of the method body; by default it returns
   * cFunction(this, parameters..., trailingCArgs...).
   */
  body: string | undefined;
};
type StrMethodBuilder = (name: string, sourceloc: SourceLoc) => StrMethodSpec;

/** The integer types `T.min` and `T.max` exist on. */
function hasIntegerLimits(def: Semantic.PrimitiveDatatypeDef): def is Semantic.PrimitiveDatatypeDef & {
  primitive:
    | EPrimitive.u8
    | EPrimitive.u16
    | EPrimitive.u32
    | EPrimitive.u64
    | EPrimitive.usize
    | EPrimitive.i8
    | EPrimitive.i16
    | EPrimitive.i32
    | EPrimitive.i64
    | EPrimitive.int;
} {
  return (
    def.primitive === EPrimitive.u8 ||
    def.primitive === EPrimitive.u16 ||
    def.primitive === EPrimitive.u32 ||
    def.primitive === EPrimitive.u64 ||
    def.primitive === EPrimitive.usize ||
    def.primitive === EPrimitive.i8 ||
    def.primitive === EPrimitive.i16 ||
    def.primitive === EPrimitive.i32 ||
    def.primitive === EPrimitive.i64 ||
    def.primitive === EPrimitive.int
  );
}

/** What a type value member's resolve gets from resolveMemberAccess. */
type TypeValueMemberContext = {
  expr: Semantic.Expression;
  resolvedTypeUse: Semantic.TypeUse;
  resolvedTypeDef: Semantic.TypeDef;
  generics: Collect.ExprId[];
  sourceloc: SourceLoc;
};
/** A compile-time member of a type value (see typeValueMemberTable). */
type TypeValueMember = {
  name: string;
  /** Dispatch: the entry handles the name on this kind of type. */
  appliesTo: (def: Semantic.TypeDef) => boolean;
  /** Completion offers it here; appliesTo when absent. */
  listedOn?: (def: Semantic.TypeDef) => boolean;
  resolve: (c: TypeValueMemberContext) => [Semantic.Expression, Semantic.ExprId];
};

/**
 * What an alias's target turned out to name.
 *
 *   symbol   a Collect symbol -- a function overload group, a global variable,
 *            a struct, a namespace, an enum, or a generic alias
 *   value    an expression that is a value but not a symbol, i.e. an enum
 *            member; elaborated as an ordinary expression
 *   type     anything else, including real type expressions like `int | none`;
 *            the type-valued half of the elaborator handles it
 */
/**
 * A stable, content-derived C identifier for an anonymous struct shape.
 *
 * Hashed rather than spelled out because a shape's key can be arbitrarily long
 * and arbitrarily nested, and C identifiers cannot be. The hash is FNV-1a over
 * the canonical key, so every module that writes the same shape derives the
 * same name without coordinating -- which is the whole cross-module ABI story
 * (§3.3).
 */
function anonymousStructCName(key: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < key.length; i++) {
    hash ^= BigInt(key.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `anon_${hash.toString(36)}`;
}

type AliasTarget =
  | { kind: "symbol"; symbolId: Collect.SymbolId; generics: Collect.ExprId[] }
  | { kind: "value" }
  | { kind: "type" };

// One variant of a union a member is accessed across
// (SemanticElaborator.resolveUnionMemberAccess).
type UnionDispatchVariant = {
  // Index of the variant in the union.
  tag: number;
  // The variant's type as the union stores it (what a tag check compares
  // against), and with aliases resolved.
  memberType: Semantic.TypeUseId;
  resolvedType: Semantic.TypeUseId;
  // The tag's name in a tagged union, null in an untagged one.
  label: string | null;
};

// A value a dispatch reads in every branch (a union a member is accessed
// across, a tuple indexed at run time), bound so that it is evaluated once
// however many branches refer to it.
type DispatchReceiver = {
  // Runs before the dispatch: binds a receiver that is not an lvalue path
  // to a temporary. Empty for an lvalue path, which is re-read instead.
  prelude: Semantic.StatementId[];
  // A fresh expression of the value, one per use.
  ref: () => Semantic.ExprId;
  // The dispatch works on a copy, so a write through it would be lost.
  isTemporary: boolean;
  source: Semantic.Expression;
  sourceId: Semantic.ExprId;
};

type UnionDispatchReceiver = DispatchReceiver & {
  variants: UnionDispatchVariant[];
};

// A value evaluated once into a hidden local: `statement` binds it, and every
// read goes through `symbol` (or, from collected code, its `name`).
type BoundTemporary = {
  name: string;
  symbol: Semantic.SymbolId;
  statement: Semantic.StatementId;
  value: Semantic.ExprId;
};

// A member accessed across a union, resolved on every variant but not yet
// combined.
type UnionDispatch = {
  receiver: UnionDispatchReceiver;
  memberName: string;
  // The union's type as written, for diagnostics.
  unionText: string;
  // Parallel to receiver.variants: the member on that variant, or null when
  // the variant does not have it.
  values: (Semantic.ExprId | null)[];
  // Parallel to values: what each value was read from, for diagnostics --
  // the variant itself, or for an access pushed into a field of the
  // variants, that field's type.
  owners: string[];
};

export class SemanticElaborator {
  currentContext: Semantic.ElaborationContext;
  // This is a stack, when a new current context is set, the old one is pushed here, then the old one
  // is pulled out of here and assigned to currentContext again. We need this stack to be able to
  // get debug info of where we are in the elaboration, what functions elaborated what functions,
  // to be able to produce an elaboration path for error messages.
  // Ideally, this would be combined and currentContext is just the topmost element, but it's a bigger rewrite.
  prevContextStack: Semantic.ElaborationContext[] = [];

  // Records, for every function symbol whose body is currently being elaborated (i.e. we are
  // somewhere inside its own elaborateFunctionSymbol() call), a snapshot of the elaboration path
  // as it stood the moment that function's elaboration began. Entered right after the symbol is
  // created and its own pathEntry frame exists; removed when that elaborateFunctionSymbol() call
  // returns or throws.
  //
  // This exists because a "not fully elaborated yet" (H7023/H7091) error is thrown from whichever
  // call site happens to observe the callee's still-deferred type -- which is NOT necessarily an
  // elaboration that's an ancestor of the current call stack. If some other, unrelated elaboration
  // reached the callee first and is still working through its body (a real cycle), this map is how
  // we find *that* path instead of just reporting the (possibly innocent, second-in-line) call site
  // that happened to trip the check. If the callee isn't in this map at all, its elaboration hasn't
  // started anywhere yet -- an elaboration-order issue, not a cycle -- and the error can say so
  // instead of pointing at a nonexistent recursion.
  functionElaborationInProgress: Map<
    Semantic.SymbolId,
    ElaborationPathFrame[]
  > = new Map();

  inFunction: Semantic.SymbolId | null = null;
  inAttemptExpr: Semantic.ExprId | null = null;
  // How many loop bodies (for / foreach / while) we are currently elaborating inside.
  // `break`/`continue` are only legal when this is > 0. It is deliberately reset to 0
  // when entering a new function body (see withContext): a lambda written inside a loop
  // body is its own function, and a `break` in it must not bind to the enclosing
  // function's loop -- that matches C, where a loop never spans a function boundary.
  loopDepth: number = 0;
  functionReturnsInstanceIds?: Set<Semantic.InstanceId>;
  metaFieldStructTypeId: Semantic.TypeDefId | null = null;
  metaTypeCategoryEnumTypeId: Semantic.TypeDefId | null = null;
  metaTypeValueStructTypeId: Semantic.TypeDefId | null = null;
  metaTaggedMemberStructTypeId: Semantic.TypeDefId | null = null;
  sourceLocationDefaultCallSite: SourceLoc | null = null;

  // A parameter pack referenced from inside a lambda: the pack itself is a
  // compile-time object and is never captured. Instead the lambda scope that
  // was crossed is remembered per pack-valued expression, and the concrete
  // element variable is captured where an element is actually taken out of
  // the pack (`pack[i]`, `for comptime v in pack`).
  packAccessCrossedLambda = new Map<Semantic.ExprId, Collect.ScopeId>();

  // ── Escape tracking for callable parameters ───────────────────────────────
  //
  // Decides, during the one depth-first elaboration pass, whether a callable
  // parameter can be retained by the function that receives it. A use of the
  // parameter is recorded the moment its SymbolValueExpr is produced and is
  // *consumed* again by the few constructs that provably do not retain it:
  // being the callee of a call, being forwarded to a parameter that is
  // `immediate` or already known non-escaping, or being captured by a lambda
  // that is itself built in place (`let stackref`) or passed to such a
  // parameter. Whatever is still recorded when the body is done is an
  // escape: assignment to a local, storage into a field/array, return, a
  // heap closure capture, a call through a callable value, __c__, ...
  //
  // `immediate` parameters must end with no escapes (error otherwise); for
  // every other callable parameter the result is the inferred, weaker,
  // compiler-internal `nonEscaping` flag. Both let a call site build a
  // lambda literal's env block on the stack (CallableExpr.stackEnv).
  paramUses = new Map<Semantic.SymbolId, Map<Semantic.ExprId, SourceLoc>>();
  lambdaCaptureUses = new Map<Semantic.ExprId, Semantic.ExprId[]>();
  // Functions whose body contains inline C: the C text can do anything with
  // a parameter (the synthesized array `push` stores it, for one), and the
  // tracker cannot see into it -- every callable parameter of such a
  // function counts as retained.
  functionsWithInlineC = new Set<Semantic.SymbolId>();

  isCallableishType(typeUseId: Semantic.TypeUseId): boolean {
    const use = this.sr.typeUseNodes.get(this.resolveAlias(typeUseId));
    const def = this.sr.typeDefNodes.get(use.type);
    if (def.variant === Semantic.ENode.CallableDatatype) {
      return true;
    }
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      return def.members.some((m) => this.isCallableishType(m));
    }
    if (def.variant === Semantic.ENode.TaggedUnionDatatype) {
      return def.members.some((m) => this.isCallableishType(m.type));
    }
    return false;
  }

  /**
   * The hidden receiver type for calling an operator overload on `receiver`,
   * after checking the receiver class the method requires (§12.3). Operator
   * calls build their callable by hand instead of going through member
   * access, which is where ordinary method calls get this check; without it
   * a `stackref fn operator[]` on a value receiver compiled to invalid C.
   */
  operatorReceiverType(
    methodId: Semantic.SymbolId,
    receiverTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    const method = this.sr.symbolNodes.get(methodId);
    assert(method.variant === Semantic.ENode.FunctionSymbol);
    const receiverUse = this.sr.typeUseNodes.get(
      this.resolveAlias(receiverTypeUseId)
    );
    const required = method.methodReceiverStorage;
    if (
      required === EStorageClass.Stackref &&
      receiverUse.storage === EStorageClass.Value
    ) {
      throw new CompilerError(
        `Operator ${Semantic.serializeFullSymbolName(this.sr, methodId)}() is a 'stackref fn' and requires a 'stackref' (or 'ref') receiver, but it is used on a value. Declare the receiver with 'let stackref'.`,
        sourceloc,
        HazeErrorCode.ReceiverStorageTooWeak
      );
    }
    if (
      required === EStorageClass.Ref &&
      receiverUse.storage !== EStorageClass.Ref
    ) {
      throw new CompilerError(
        `Operator ${Semantic.serializeFullSymbolName(this.sr, methodId)}() is a 'ref fn' and requires a 'ref' receiver, but it is used on a ${receiverUse.storage === EStorageClass.Value ? "value" : "stackref"}.`,
        sourceloc,
        HazeErrorCode.ReceiverStorageTooWeak
      );
    }
    return makeTypeUse(
      this.sr,
      receiverUse.type,
      EDatatypeMutability.Mut,
      required === EStorageClass.Stackref
        ? EStorageClass.Stackref
        : EStorageClass.Ref,
      sourceloc
    )[1];
  }

  isTrackedCallableParam(variableId: Semantic.SymbolId): boolean {
    const v = this.sr.symbolNodes.get(variableId);
    return (
      v.variant === Semantic.ENode.VariableSymbol &&
      v.variableContext === EVariableContext.FunctionParameter &&
      v.type !== null &&
      v.name !== "this" &&
      this.isCallableishType(v.type)
    );
  }

  recordParamUse(
    variableId: Semantic.SymbolId,
    exprId: Semantic.ExprId,
    loc: SourceLoc
  ) {
    let uses = this.paramUses.get(variableId);
    if (!uses) {
      uses = new Map();
      this.paramUses.set(variableId, uses);
    }
    uses.set(exprId, loc);
  }

  // The parameter SymbolValueExpr behind `exprId`, looking through the
  // wrappers a use may have picked up (narrowing casts of an optional
  // callable, union wrapping, dereference, parentheses).
  private paramUseBehind(
    exprId: Semantic.ExprId
  ): { variable: Semantic.SymbolId; chain: Semantic.ExprId[] } | null {
    let id = exprId;
    // The use was recorded on whatever expression the symbol lookup
    // produced -- possibly already a narrowing cast around the raw symbol
    // value -- so every id on the way down may be the recorded one.
    const chain: Semantic.ExprId[] = [];
    for (let guard = 0; guard < 16; guard++) {
      chain.push(id);
      const e = this.sr.exprNodes.get(id);
      switch (e.variant) {
        case Semantic.ENode.SymbolValueExpr: {
          const sym = this.sr.symbolNodes.get(e.symbol);
          if (
            sym.variant === Semantic.ENode.VariableSymbol &&
            this.paramUses.has(e.symbol)
          ) {
            return { variable: e.symbol, chain: chain };
          }
          return null;
        }
        case Semantic.ENode.UnionToValueCastExpr:
        case Semantic.ENode.UnionToUnionCastExpr:
        case Semantic.ENode.ValueToUnionCastExpr:
        case Semantic.ENode.ExplicitCastExpr:
        case Semantic.ENode.DereferenceExpr:
          id = e.expr;
          continue;
        default:
          return null;
      }
    }
    return null;
  }

  consumeParamUse(exprId: Semantic.ExprId) {
    const found = this.paramUseBehind(exprId);
    if (found) {
      const uses = this.paramUses.get(found.variable);
      for (const id of found.chain) {
        uses?.delete(id);
      }
    }
  }

  // The lambda literal behind `exprId` (through union wrapping/parentheses),
  // or null if the argument is not a literal closure.
  callableLiteralBehind(exprId: Semantic.ExprId): Semantic.ExprId | null {
    let id = exprId;
    for (let guard = 0; guard < 16; guard++) {
      const e = this.sr.exprNodes.get(id);
      if (e.variant === Semantic.ENode.CallableExpr) {
        return e.envType?.type === "lambda" ? id : null;
      }
      if (
        e.variant === Semantic.ENode.ValueToUnionCastExpr ||
        e.variant === Semantic.ENode.UnionToUnionCastExpr ||
        e.variant === Semantic.ENode.ExplicitCastExpr
      ) {
        id = e.expr;
        continue;
      }
      return null;
    }
    return null;
  }

  // A lambda literal that provably cannot be retained (built in place, or
  // handed to a non-retaining parameter): its captures of callable
  // parameters are not escapes either.
  consumeLambdaCaptures(lambdaExprId: Semantic.ExprId) {
    const uses = this.lambdaCaptureUses.get(lambdaExprId);
    if (!uses) {
      return;
    }
    // A lambda whose body has inline C may do anything with what it
    // captured; its captures stay escapes.
    const lambda = this.sr.exprNodes.get(lambdaExprId);
    if (
      lambda.variant === Semantic.ENode.CallableExpr &&
      this.functionsWithInlineC.has(lambda.functionSymbol)
    ) {
      return;
    }
    for (const useId of uses) {
      this.consumeParamUse(useId);
    }
  }

  calleeParamIsImmediate(
    callee: Semantic.FunctionSymbol,
    index: number
  ): boolean {
    return callee.parameterImmediate?.[index] === true;
  }

  // Does parameter `index` of `callee` promise not to retain its argument?
  calleeParamIsNonRetaining(
    callee: Semantic.FunctionSymbol,
    index: number
  ): boolean {
    if (this.calleeParamIsImmediate(callee, index)) {
      return true;
    }
    const name = callee.parameterNames[index];
    if (name === undefined) {
      return false;
    }
    for (const pId of callee.parameterSymbols) {
      const p = this.sr.symbolNodes.get(pId);
      if (p.variant !== Semantic.ENode.VariableSymbol || p.name !== name) {
        continue;
      }
      // Inferred: only trustworthy once the callee's body is done (a callee
      // still being elaborated -- recursion -- counts as retaining).
      return callee.escapeAnalysisDone === true && p.nonEscaping === true;
    }
    return false;
  }

  // Called for every argument list handed to a known function: consumes the
  // uses that are forwarded to non-retaining parameters and marks lambda
  // literals in those positions as stack-env closures.
  noteCallArguments(
    callee: Semantic.FunctionSymbol | undefined,
    args: Semantic.ExprId[]
  ) {
    if (!callee) {
      return;
    }
    args.forEach((argId, i) => {
      if (!this.calleeParamIsNonRetaining(callee, i)) {
        return;
      }
      this.consumeParamUse(argId);
      const literalId = this.callableLiteralBehind(argId);
      if (literalId !== null) {
        const literal = this.sr.exprNodes.get(literalId);
        assert(literal.variant === Semantic.ENode.CallableExpr);
        literal.stackEnv = true;
        this.consumeLambdaCaptures(literalId);
      }
    });
  }

  // Runs once the function body is elaborated: fixes every callable
  // parameter's `nonEscaping`, and rejects an `immediate` one that escaped.
  finalizeEscapeAnalysis(
    symbol: Semantic.FunctionSymbol,
    symbolId: Semantic.SymbolId
  ) {
    const opaqueBody = this.functionsWithInlineC.has(symbolId);
    for (const pId of symbol.parameterSymbols) {
      const p = this.sr.symbolNodes.get(pId);
      if (p.variant !== Semantic.ENode.VariableSymbol) {
        continue;
      }
      const uses = this.paramUses.get(pId);
      this.paramUses.delete(pId);
      if (!this.isTrackedCallableParam(pId)) {
        continue;
      }
      const remaining = uses ? [...uses.entries()] : [];
      p.nonEscaping = remaining.length === 0 && !opaqueBody;
      if (p.immediate && opaqueBody) {
        throw new CompilerError(
          `'${p.name}' is an 'immediate' parameter, but this function contains inline C, so the compiler cannot verify that it is never retained`,
          p.sourceloc ?? symbol.sourceloc,
          HazeErrorCode.ImmediateParameterEscapes
        );
      }
      if (p.immediate && remaining.length > 0) {
        throw new CompilerError(
          `'${p.name}' is an 'immediate' parameter: it may only be called, forwarded to another 'immediate' parameter, or captured by an in-place ('let stackref') closure -- this use would let it outlive the call`,
          remaining[0][1],
          HazeErrorCode.ImmediateParameterEscapes
        );
      }
    }
    symbol.escapeAnalysisDone = true;
  }
  // Pack element variable -> the pack's source name and element index, so a
  // captured element can be re-resolved as `pack[i]` (it has no name of its
  // own) when captures are propagated through nested lambdas.
  packElementOrigin = new Map<
    Semantic.SymbolId,
    { packName: string; index: number }
  >();
  // Guards against infinite recursion (and chained user-defined conversions) while
  // resolving an implicit struct-constructor conversion. While set, the conversion
  // machinery will not attempt another implicit constructor conversion.
  disallowImplicitConstructorConversion: boolean = false;

  /**
   * Set while an `operator as` conversion is being performed, so no second one
   * can run inside it.
   *
   * DELIBERATELY separate from disallowImplicitConstructorConversion. §4.1's
   * chain is "at most one user-defined conversion out, one structural bridge,
   * one user-defined conversion in":
   *
   *   Vec2 --[Vec2.operator as]--> { x: int, y: int }
   *        --[structural, §3.4  ]--> { x: int, y: int }
   *        --[Point.constructor ]--> Point
   *
   * One flag for both halves would make that whole chain impossible, because
   * resolving Point's constructor against a Vec2 needs the `as` -- while the
   * constructor guard is already set. Two flags let the PAIR compose while
   * neither can recur: never two `operator as` in sequence, never a constructor
   * feeding another constructor. Without that bound, implicit conversion
   * becomes a graph search and the language becomes C++.
   */
  disallowCastOperatorConversion: boolean = false;

  constructor(
    public sr: Semantic.Context,
    currentContext: Semantic.ElaborationContext
  ) {
    this.currentContext = currentContext;
  }

  withAdditionalConstraints<T>(constraints: ConstraintSet, fn: () => T): T {
    const c = ConstraintSet.empty();
    c.addAll(this.currentContext.constraints);
    c.addAll(constraints);
    return this.withContext(
      {
        context: Semantic.isolateElaborationContext(this.currentContext, {
          constraints: c,
          currentScope: this.currentContext.currentScope,
          genericsScope: this.currentContext.genericsScope,
          instanceDeps: this.currentContext.instanceDeps,
        }),
        inFunction: this.inFunction,
        inAttemptExpr: this.inAttemptExpr,
        functionReturnsInstanceIds: this.functionReturnsInstanceIds,
      },
      fn
    );
  }

  withScopes<T>(
    args: {
      currentScope: Collect.ScopeId;
      genericsScope: Collect.ScopeId;
    },
    fn: () => T
  ): T {
    return this.withContext(
      {
        context: Semantic.isolateElaborationContext(this.currentContext, {
          currentScope: args.currentScope,
          genericsScope: args.genericsScope,
          constraints: this.currentContext.constraints,
          instanceDeps: this.currentContext.instanceDeps,
        }),
        inFunction: this.inFunction,
        inAttemptExpr: this.inAttemptExpr,
        functionReturnsInstanceIds: this.functionReturnsInstanceIds,
      },
      fn
    );
  }

  withContext<T>(
    args: {
      context: Semantic.ElaborationContext;
      inFunction: Semantic.SymbolId | null;
      inAttemptExpr: Semantic.ExprId | null;
      functionReturnsInstanceIds?: Set<Semantic.InstanceId>;
    },
    fn: () => T
  ): T {
    // The prevContextStack is an after-hack and not a good solution, it tries to minimally touch the code.
    //
    // This MUST be try/finally: elaboration routinely does speculative attempts (overload
    // resolution, implicit-constructor-conversion probing, `attempt` expressions, ...) where a
    // CompilerError thrown deep inside fn() is caught by an ancestor and swallowed so a different
    // path can be tried instead. Without try/finally, that throw unwinds straight past the
    // pop()/restore below, leaking this frame onto prevContextStack forever and leaving
    // currentContext pointing at a context that is no longer live. The next successful elaboration
    // of the very same function then pushes a second, correct frame on top of the leaked one,
    // which is exactly why every symbol was showing up twice in the elaboration path: the first
    // (failed and abandoned) attempt's frame was never popped.
    const oldContext = this.currentContext;
    const oldAttempt = this.inAttemptExpr;
    const oldReturn = this.inFunction;
    const oldReturnIds = this.functionReturnsInstanceIds;
    const oldLoopDepth = this.loopDepth;

    this.prevContextStack.push(oldContext);
    this.currentContext = args.context;
    this.inAttemptExpr = args.inAttemptExpr;
    this.inFunction = args.inFunction;
    this.functionReturnsInstanceIds = args.functionReturnsInstanceIds;
    // Crossing into a different function (e.g. elaborating a lambda body) starts a
    // fresh loop context: loops never span a function boundary. Contexts that merely
    // add constraints or swap scopes keep the same inFunction and must preserve the
    // depth, otherwise a plain `if` inside a loop body would lose it.
    if (args.inFunction !== oldReturn) {
      this.loopDepth = 0;
    }

    try {
      return fn();
    } finally {
      this.prevContextStack.pop();
      this.loopDepth = oldLoopDepth;
      this.functionReturnsInstanceIds = oldReturnIds;
      this.inFunction = oldReturn;
      this.inAttemptExpr = oldAttempt;
      this.currentContext = oldContext;
    }
  }

  // Builds a C++-style "in instantiation of ..." elaboration path from the point of the error down
  // to (and including) the first fully concrete function, i.e. the first frame whose function no
  // longer depends on any unresolved generic parameter -- NOT simply the first frame with zero
  // generics of its own (a non-generic method of a generic struct is still not concrete until the
  // struct's generics are resolved). Frames beyond that point are just "how we eventually got
  // called from main" and aren't useful for diagnosing a generics/elaboration issue.
  //
  // Ordering: prevContextStack holds ancestors oldest-first with currentContext being the
  // innermost/live frame (the one active when the error was thrown), so appending currentContext
  // and reversing yields innermost-first, matching "from the point of the error, down".
  buildElaborationPathFromCurrentContext(): ElaborationPathFrame[] {
    const contextStack = [
      ...this.prevContextStack,
      this.currentContext,
    ].reverse();
    const path: ElaborationPathFrame[] = [];

    // A single function elaboration re-enters withContext() several times against its own
    // (already current) context object -- once per parameter with a variable symbol, once for
    // the body block, on top of the frame elaborateFunctionSymbol() itself pushed (see
    // elaborateFunctionSymbol()'s parameter loop and makeAndElaborateBlockScope() call). Those
    // re-pushes are sub-phases of the SAME instantiation, not a new nested one, and are only
    // distinguishable from genuine recursion by object identity: a true recursive call always
    // builds a brand new pathEntry (a fresh object literal per elaborateFunctionSymbol()/
    // instantiateAndElaborateStruct() call), so skipping consecutive frames that share the exact
    // same pathEntry reference collapses the sub-phase pushes without ever hiding real recursion.
    let lastEntry: Semantic.ElaborationPathEntry | undefined;

    for (const context of contextStack) {
      const entry = context.pathEntry;
      if (!entry) {
        continue; // Frame pushed for other bookkeeping, not a function/struct instantiation
      }
      if (entry === lastEntry) {
        continue; // Same instantiation re-entering withContext() for a sub-phase, not new nesting
      }
      lastEntry = entry;

      if (entry.kind === "function") {
        if (entry.id !== null) {
          const symbolId = entry.id as Semantic.SymbolId;
          const symbol = this.sr.symbolNodes.get(symbolId);
          assert(symbol.variant === Semantic.ENode.FunctionSymbol);
          // name<resolvedGenerics>, from serializeFullSymbolName(), plus the full
          // (params) -> returnType, which renders as "(...) :: deferred" while this very
          // frame's function type hasn't finished elaborating yet -- itself a useful signal.
          const name = Semantic.serializeFullSymbolName(this.sr, symbolId);
          const signature =
            symbol.type !== (-1 as Semantic.TypeDefId)
              ? `${name}${Semantic.serializeTypeDef(this.sr, symbol.type)}`
              : `${name}(...) :: not yet elaborated`;
          path.push({ signature: signature, loc: entry.sourceloc });
          if (symbol.concrete) {
            break;
          }
        } else {
          // Error happened before the Semantic.FunctionSymbol was created (e.g. while
          // elaborating this very function's parameter types) -- not concrete by definition,
          // since we never got far enough to know its type.
          path.push({
            signature: `${entry.fallbackName}(...) :: not yet elaborated`,
            loc: entry.sourceloc,
          });
        }
      } else {
        if (entry.id !== null) {
          const typeDefId = entry.id as Semantic.TypeDefId;
          const typeDef = this.sr.typeDefNodes.get(typeDefId);
          assert(typeDef.variant === Semantic.ENode.StructDatatype);
          path.push({
            signature: `struct ${Semantic.serializeTypeDef(this.sr, typeDefId)}`,
            loc: entry.sourceloc,
          });
          if (typeDef.concrete) {
            break;
          }
        } else {
          path.push({
            signature: `struct ${entry.fallbackName}<...> :: not yet elaborated`,
            loc: entry.sourceloc,
          });
        }
      }
    }

    return path;
  }

  // A "not fully elaborated yet" error is thrown from whichever call site happens to observe the
  // callee's still-deferred type -- which is a SEPARATE, unrelated elaboration from wherever the
  // callee's own elaboration is actually stuck (if it's stuck at all). CompilerError prints the
  // call-site path (built by buildElaborationPathFromCurrentContext(), passed as this error's 4th
  // constructor argument) first; this method supplies a second, clearly-labeled block giving the
  // OTHER half of the picture:
  //
  //  - If calleeSymbolId is in functionElaborationInProgress, its elaboration is genuinely still
  //    running on some other path right now -- a real cycle -- so this prints the path snapshotted
  //    at the moment THAT elaboration started, i.e. who is actually holding it open. This is a
  //    different path than the call-site one above it; it is not a continuation of it.
  //  - Otherwise the callee's elaboration hasn't been reached by anything yet: this is a plain
  //    elaboration-order issue (e.g. return-type inference needs a not-yet-visited function), not
  //    a cycle, and the message says so explicitly instead of implying recursion that isn't there.
  //
  // Returns text to append after the call-site path in the error message, or null if
  // calleeSymbolId is unknown (so nothing can be said about it).
  buildDeferredElaborationHint(
    calleeSymbolId: Semantic.SymbolId | null
  ): string | null {
    if (calleeSymbolId === null) {
      return null;
    }
    const inProgressPath =
      this.functionElaborationInProgress.get(calleeSymbolId);
    if (!inProgressPath) {
      return (
        "\n\nThis is NOT a recursive cycle: the callee's own elaboration has not started " +
        "anywhere yet. This is an elaboration-order issue instead -- the compiler reached this " +
        "call before anything gave it a reason to elaborate the callee's body/return type."
      );
    }
    return (
      "\n\nThis IS a recursive cycle: the callee is still mid-elaboration on a DIFFERENT, " +
      "unrelated path from the call site above. That other path, from where the callee's " +
      "elaboration is stuck back to where it started (nearest first):\n" +
      formatElaborationPath(inProgressPath)
    );
  }

  // Extracts the Semantic.SymbolId a called expression resolves to, when it's a direct reference
  // to a named function (plain call or bound method value) -- the two shapes callExpr() already
  // recognizes elsewhere. Returns null for anything else (e.g. a call through a plain local
  // variable holding a function value), where there's no single symbol to look up.
  symbolIdOfCalledExpr(
    calledExpr: Semantic.Expression
  ): Semantic.SymbolId | null {
    if (calledExpr.variant === Semantic.ENode.SymbolValueExpr) {
      return calledExpr.symbol;
    }
    if (calledExpr.variant === Semantic.ENode.CallableExpr) {
      return calledExpr.functionSymbol;
    }
    return null;
  }

  getFunctionSymbolReturnType(id: Semantic.SymbolId) {
    const sym = this.sr.symbolNodes.get(id);
    assert(sym.variant === Semantic.ENode.FunctionSymbol);
    // annotatedReturnType is set before the body is elaborated; use it when
    // the function type is still deferred (i.e. during body elaboration).
    if (sym.annotatedReturnType) {
      return sym.annotatedReturnType;
    }
    const type = this.sr.typeDefNodes.get(sym.type);
    if (type.variant === Semantic.ENode.FunctionDatatype) {
      return type.returnType;
    }
    assert(type.variant === Semantic.ENode.DeferredFunctionDatatype);
    return;
  }

  unwrapReactiveOrComputedIfPossible(exprId: Semantic.ExprId): Semantic.ExprId {
    // A type used as a value (`typeof(r)`, `rx.Reactive<str>`) can have a
    // reactive TYPE, but it is not a reactive cell: there is nothing to read.
    // Unwrapping it turned `typeof(r) == str` into `rx.get(r) == str`.
    if (this.isTypeValueExpr(exprId)) {
      return exprId;
    }
    const expr = this.sr.exprNodes.get(exprId);
    const resolvedTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(expr.type)
    );
    const typeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);
    if (
      typeDef.variant === Semantic.ENode.ShallowReactiveDatatype ||
      typeDef.variant === Semantic.ENode.ReactiveDatatype ||
      typeDef.variant === Semantic.ENode.ComputedDatatype
    ) {
      const result = Conversion.MakeConversion(
        this.sr,
        exprId,
        typeDef.wrappedType,
        this.currentContext.constraints,
        expr.sourceloc,
        Conversion.Mode.Implicit
      );
      if (result.ok) {
        return this.unwrapReactiveOrComputedIfPossible(result.expr);
      }
    }
    return exprId;
  }

  assertNotIntrinsic(expr: Semantic.Expression, context: string) {
    if (expr.variant === Semantic.ENode.IntrinsicSymbol) {
      throw new CompilerError(
        `Intrinsic functions (like builtin.embed_file) can only be called directly, not ${context}`,
        expr.sourceloc,
        HazeErrorCode.IntrinsicFunctionsLikeBuiltinEmbedFileCanOnly
      );
    }
  }

  binaryExpr(binaryExpr: Collect.BinaryExpr, inference: Semantic.Inference) {
    if (binaryExpr.operation === EBinaryOperation.NullishCoalesce) {
      return this.nullishCoalesce(binaryExpr, inference);
    }
    if (binaryExpr.operation === EBinaryOperation.BoolAnd) {
      let [left, leftId] = this.expr(binaryExpr.left, inference);
      this.assertNotIntrinsic(left, "used in binary operations");
      leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
      left = this.sr.exprNodes.get(leftId);

      // This builds the constraints that apply to the expr itself, the right part of the AND
      const constraints = this.currentContext.constraints.clone();
      constraints.addAll(this.conditionFacts(leftId).whenTrue);

      let [right, rightId] = this.withAdditionalConstraints(constraints, () =>
        this.expr(binaryExpr.right, inference)
      );

      rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
      right = this.sr.exprNodes.get(rightId);
      this.assertNotIntrinsic(right, "used in binary operations");

      // TODO: This was return type bool, maybe it doesn't know
      return this.sr.b.binaryExpr(
        Conversion.MakeConversionOrThrow(
          this.sr,
          leftId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          left.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        ),
        binaryExpr.operation,
        Conversion.MakeConversionOrThrow(
          this.sr,
          rightId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          right.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        ),
        binaryExpr.sourceloc
      );
    }
    if (binaryExpr.operation === EBinaryOperation.BoolOr) {
      let [left, leftId] = this.expr(binaryExpr.left, inference);
      leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
      left = this.sr.exprNodes.get(leftId);

      // The right side of || is evaluated when the left is false. Only the
      // left side's own facts: withAdditionalConstraints already merges the
      // current context.
      let [right, rightId] = this.withAdditionalConstraints(
        this.conditionFacts(leftId).whenFalse,
        () => this.expr(binaryExpr.right, inference)
      );
      rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
      right = this.sr.exprNodes.get(rightId);

      // TODO: This was return type bool, maybe it doesn't know
      return this.sr.b.binaryExpr(
        Conversion.MakeConversionOrThrow(
          this.sr,
          leftId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          left.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        ),
        binaryExpr.operation,
        Conversion.MakeConversionOrThrow(
          this.sr,
          rightId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          right.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        ),
        binaryExpr.sourceloc
      );
    }
    if (binaryExpr.operation === EBinaryOperation.BitwiseOr) {
      let [left, leftId] = this.expr(binaryExpr.left, {
        unsafe: inference?.unsafe,
      });
      let [right, rightId] = this.expr(binaryExpr.right, {
        unsafe: inference?.unsafe,
      });

      leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
      left = this.sr.exprNodes.get(leftId);
      rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
      right = this.sr.exprNodes.get(rightId);

      const leftUse = this.sr.typeUseNodes.get(left.type);
      const rightUse = this.sr.typeUseNodes.get(right.type);
      const leftDef = this.sr.typeDefNodes.get(leftUse.type);
      const rightDef = this.sr.typeDefNodes.get(rightUse.type);
      if (
        leftDef.variant === Semantic.ENode.EnumDatatype &&
        rightDef.variant === Semantic.ENode.EnumDatatype
      ) {
        if (leftUse.type !== rightUse.type) {
          throw new CompilerError(
            `Bitwise Or operation between '${Semantic.serializeTypeUse(this.sr, left.type)}' and '${Semantic.serializeTypeUse(this.sr, right.type)}' is not allowed since the enums are unrelated`,
            binaryExpr.sourceloc,
            HazeErrorCode.BitwiseOrOperationBetweenAndNotAllowedSince
          );
        }
        if (!leftDef.bitflag) {
          throw new CompilerError(
            `Bitwise Or operation on '${Semantic.serializeTypeUse(this.sr, left.type)}' is not allowed since it is not a bitflag enum`,
            binaryExpr.sourceloc,
            HazeErrorCode.BitwiseOrOperationNotAllowedSinceItNot
          );
        }

        return this.sr.b.binaryExpr(
          leftId,
          EBinaryOperation.BitwiseOr,
          rightId,
          binaryExpr.sourceloc
        );
      }
      throw new CompilerError(
        "Bitwise Or operation is only allowed on bitflag enums",
        binaryExpr.sourceloc,
        HazeErrorCode.BitwiseOrOperationOnlyAllowedBitflagEnums
      );
    }
    if (
      binaryExpr.operation === EBinaryOperation.Equal ||
      binaryExpr.operation === EBinaryOperation.NotEqual ||
      binaryExpr.operation === EBinaryOperation.LessThan ||
      binaryExpr.operation === EBinaryOperation.GreaterThan ||
      binaryExpr.operation === EBinaryOperation.LessEqual ||
      binaryExpr.operation === EBinaryOperation.GreaterEqual
    ) {
      let [left, leftId] = this.expr(binaryExpr.left, {
        unsafe: inference?.unsafe,
      });
      let [_right, rightId] = this.expr(binaryExpr.right, {
        unsafe: inference?.unsafe,
      });

      leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
      left = this.sr.exprNodes.get(leftId);
      rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
      const _right2 = this.sr.exprNodes.get(rightId);

      // Compile-time type equality: typeof(x) == typeof(y) where both are type-as-values.
      // Resolves to a bool literal by comparing canonical TypeDefIds. A type
      // named directly (`rx.Reactive<str>`) arrives as a SymbolValueExpr, so
      // both sides are normalized first.
      if (
        (binaryExpr.operation === EBinaryOperation.Equal ||
          binaryExpr.operation === EBinaryOperation.NotEqual) &&
        this.isTypeValueExpr(leftId) &&
        this.isTypeValueExpr(rightId)
      ) {
        const [leftType] = this.normalizeTypeDefValueExpr(
          leftId,
          binaryExpr.sourceloc
        );
        const [rightType] = this.normalizeTypeDefValueExpr(
          rightId,
          binaryExpr.sourceloc
        );
        const leftTypeDefId = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(leftType.type)
        ).type;
        const rightTypeDefId = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(rightType.type)
        ).type;
        const equal = leftTypeDefId === rightTypeDefId;
        return this.sr.b.literal(
          binaryExpr.operation === EBinaryOperation.Equal ? equal : !equal,
          binaryExpr.sourceloc
        );
      }

      // Fold binary operations on compile-time literal operands (enum==enum, bool&&bool, etc.)
      // Build the BinaryExpr node first so EvalCTFE can operate on it.
      if (
        left.variant === Semantic.ENode.LiteralExpr &&
        _right2.variant === Semantic.ENode.LiteralExpr
      ) {
        const built = this.sr.b.binaryExpr(
          leftId,
          binaryExpr.operation,
          rightId,
          binaryExpr.sourceloc
        ) as [Semantic.Expression, Semantic.ExprId];
        const ctResult = EvalCTFE(this.sr, built[1]);
        if (ctResult.ok) {
          return ctResult.value;
        }
        return built;
      }

      return this.compareElaboratedExprs(
        leftId,
        rightId,
        binaryExpr.operation,
        binaryExpr.sourceloc,
        inference ? { unsafe: inference.unsafe } : undefined
      );
    }
    if (binaryExpr.operation === EBinaryOperation.Add) {
      let [left, leftId] = this.expr(binaryExpr.left, inference);
      let [right, rightId] = this.expr(binaryExpr.right, inference);

      leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
      left = this.sr.exprNodes.get(leftId);
      rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
      right = this.sr.exprNodes.get(rightId);

      const resolvedLeftTypeUse = this.sr.typeUseNodes.get(
        this.resolveAlias(left.type)
      );
      // const leftType = this.sr.typeDefNodes.get(leftTypeUse.type);
      const resolvedRightTypeUse = this.sr.typeUseNodes.get(
        this.resolveAlias(right.type)
      );
      // const rightType = this.sr.typeDefNodes.get(rightTypeUse.type);
      if (
        Conversion.isString(this.sr, resolvedLeftTypeUse.type) &&
        Conversion.isString(this.sr, resolvedRightTypeUse.type)
      ) {
        const leftCTFE = EvalCTFE(this.sr, leftId);
        const rightCTFE = EvalCTFE(this.sr, rightId);

        if (leftCTFE.ok && rightCTFE.ok) {
          const leftResult = this.sr.exprNodes.get(leftCTFE.value[1]);
          const rightResult = this.sr.exprNodes.get(rightCTFE.value[1]);
          if (
            leftResult.variant === Semantic.ENode.LiteralExpr &&
            rightResult.variant === Semantic.ENode.LiteralExpr
          ) {
            assert(
              leftResult.literal.type === EPrimitive.str ||
                leftResult.literal.type === EPrimitive.cstr ||
                leftResult.literal.type === EPrimitive.ccstr
            );
            assert(
              rightResult.literal.type === EPrimitive.str ||
                rightResult.literal.type === EPrimitive.cstr ||
                rightResult.literal.type === EPrimitive.ccstr
            );
            return this.sr.b.literal(
              leftResult.literal.value + rightResult.literal.value,
              binaryExpr.sourceloc
            );
          }
        }

        return this.sr.b.callStringFormatFunc(
          [leftId, rightId],
          null,
          binaryExpr.sourceloc
        );
      }
    }

    let leftId = this.expr(binaryExpr.left, inference)[1];
    let rightId = this.expr(binaryExpr.right, inference)[1];

    leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
    rightId = this.unwrapReactiveOrComputedIfPossible(rightId);

    return this.sr.b.binaryExpr(
      leftId,
      binaryExpr.operation,
      rightId,
      binaryExpr.sourceloc
    );
  }

  exprs(exprs: Collect.ExprId[]) {
    return exprs.map((a) => this.expr(a, undefined)[1]);
  }

  assertNoGenericArgs(expr: Collect.SymbolValueExpr, functionName: string) {
    if (expr.genericArgs.length !== 0) {
      throw new CompilerError(
        `The ${functionName} function cannot take any type parameters`,
        expr.sourceloc,
        HazeErrorCode.FunctionCannotTakeAnyTypeParameters
      );
    }
  }

  assertParameterN(
    expr: Collect.ExprCallExpr,
    n: number | [number, number],
    functionName: string
  ) {
    if (Array.isArray(n)) {
      if (expr.arguments.length < n[0] || expr.arguments.length > n[1]) {
        throw new CompilerError(
          `The ${functionName} function must take between ${n[0]} and ${n[1]} parameters`,
          expr.sourceloc,
          HazeErrorCode.FunctionMustTakeBetweenAndParameters
        );
      }
    } else if (expr.arguments.length !== n) {
      throw new CompilerError(
        `The ${functionName} function must take exactly ${n} parameter(s)`,
        expr.sourceloc,
        HazeErrorCode.FunctionMustTakeExactlyParameterS
      );
    }
  }

  assertExprAllocatorType(
    allocatorExpr: Semantic.ExprId,
    sourceloc: SourceLoc
  ) {
    const realAllocatorType =
      this.elaborateBuiltinSymbolByName("hzstd_allocator_t");
    const allocatorType = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(this.sr.exprNodes.get(allocatorExpr).type)
    );
    if (allocatorType.type !== realAllocatorType) {
      throw new CompilerError(
        `The 'with' operator requires the right expression to be of type 'Allocator' (aka 'inline hzstd_allocator_t'). Has: ${Semantic.serializeTypeDef(
          this.sr,
          allocatorType.type
        )}`,
        sourceloc,
        HazeErrorCode.WithOperatorRequiresRightExpressionBeTypeAllocator
      );
    }
  }

  elaborateBuiltinSymbolByName(name: string) {
    return this.withContext(
      {
        context: Semantic.makeElaborationContext({
          currentScope: this.sr.cc.moduleScopeId,
          genericsScope: this.sr.cc.moduleScopeId,
          constraints: ConstraintSet.empty(),
        }),
        inAttemptExpr: null,
        inFunction: null,
      },
      () => {
        const collectedSymbolId = Semantic.findBuiltinSymbolByName(
          this.sr,
          name,
          null
        );
        const collectedSymbol = this.sr.cc.symbolNodes.get(collectedSymbolId);
        assert(collectedSymbol.variant === Collect.ENode.TypeDefSymbol);

        const defId = this.elaborateTypeDef(
          collectedSymbol,
          [],
          collectedSymbol.sourceloc
        );
        const symbol = this.sr.symbolNodes.get(defId);
        assert(symbol.variant === Semantic.ENode.TypeDefSymbol);
        return symbol.datatype;
      }
    );
  }

  // Shared by every builtin.embed_file_*(TPath) intrinsic: validates the
  // single argument is a string literal (or a literal-string type) and
  // resolves it against the module root. EmbedFileText/EmbedFileBinary need
  // this to embed the file's actual bytes; EmbedFilePath needs nothing more
  // than this -- it hands back the exact same absolute path as a plain
  // string, with no file reading/embedding involved, which is what lets
  // embed.watchText/watchBinary re-read the right file at runtime regardless
  // of the running process's cwd (see embed.hz).
  private resolveEmbedArgumentPath(
    callExpr: Collect.ExprCallExpr,
    intrinsicName: string
  ): { filePath: string; absolutePath: string } {
    if (callExpr.arguments.length !== 1) {
      throw new CompilerError(
        `${intrinsicName}() takes exactly 1 argument, got ${callExpr.arguments.length}`,
        callExpr.sourceloc,
        HazeErrorCode.TakesExactly1ArgumentGot
      );
    }

    // Get and elaborate the argument
    const [argExpr] = this.expr(callExpr.arguments[0], undefined);

    // Check if the argument is a string literal or a literal datatype that resolves to a string
    let filePath: string | null = null;

    if (argExpr.variant === Semantic.ENode.LiteralExpr) {
      // Direct string literal
      if (
        argExpr.literal.type === EPrimitive.str ||
        argExpr.literal.type === EPrimitive.cstr ||
        argExpr.literal.type === EPrimitive.ccstr
      ) {
        filePath = argExpr.literal.value;
      }
    } else if (argExpr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      // It's a type being used as a value - check if it's a literal datatype
      const typeUse = this.sr.typeUseNodes.get(argExpr.type);
      const typeDef = this.sr.typeDefNodes.get(typeUse.type);
      if (
        typeDef.variant === Semantic.ENode.LiteralDatatype &&
        (typeDef.literalValue.type === EPrimitive.str ||
          typeDef.literalValue.type === EPrimitive.cstr ||
          typeDef.literalValue.type === EPrimitive.ccstr)
      ) {
        filePath = typeDef.literalValue.value;
      }
    }

    if (filePath === null) {
      throw new CompilerError(
        `${intrinsicName}() argument must be a string literal or a string literal type (LiteralDatatype)`,
        callExpr.sourceloc,
        HazeErrorCode.ArgumentMustBeStringLiteralOrStringLiteral
      );
    }

    // Resolve the file path relative to the module root
    assert(this.sr.cc.moduleCompiler?.currentModuleRootDir);
    const absolutePath = path.resolve(
      this.sr.cc.moduleCompiler.currentModuleRootDir,
      filePath
    );

    return { filePath: filePath, absolutePath: absolutePath };
  }

  handleIntrinsicCall(
    intrinsicExpr: Semantic.IntrinsicValueExpr,
    callExpr: Collect.ExprCallExpr,
    _inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    switch (intrinsicExpr.intrinsicType) {
      case Semantic.EIntrinsicType.EmbedFilePath: {
        const { absolutePath } = this.resolveEmbedArgumentPath(
          callExpr,
          "builtin.embed_file_path"
        );
        return this.sr.b.literalValue(
          { type: EPrimitive.str, prefix: null, value: absolutePath },
          callExpr.sourceloc
        );
      }

      case Semantic.EIntrinsicType.EmbedFileText:
      case Semantic.EIntrinsicType.EmbedFileBinary: {
        const isBinary =
          intrinsicExpr.intrinsicType ===
          Semantic.EIntrinsicType.EmbedFileBinary;
        const funcNamePrefix = isBinary
          ? "__hz_embed_file_binary"
          : "__hz_embed_file_text";
        const intrinsicName = isBinary
          ? "builtin.embed_file_binary"
          : "builtin.embed_file_text";

        const { filePath, absolutePath } = this.resolveEmbedArgumentPath(
          callExpr,
          intrinsicName
        );

        // Load and validate the file
        let fileSize: number;
        try {
          const stats = statSync(absolutePath);
          fileSize = stats.size;

          // Check file size constraints
          const MB_50 = 50 * 1024 * 1024;
          const MB_100 = 100 * 1024 * 1024;

          if (fileSize >= MB_100) {
            throw new CompilerError(
              `Embedded file size (${(fileSize / 1024 / 1024).toFixed(2)} MB) exceeds 100 MB limit: ${absolutePath}`,
              callExpr.sourceloc,
              HazeErrorCode.EmbeddedFileSizeMBExceeds100MBLimit
            );
          }

          if (fileSize >= MB_50) {
            printWarningMessage(
              `Embedded file size (${(fileSize / 1024 / 1024).toFixed(2)} MB) exceeds 50 MB: ${absolutePath}`,
              callExpr.sourceloc,
              HazeErrorCode.EmbeddedFileSizeMBExceeds50MB
            );
          }

          const content = readFileSync(absolutePath);
          if (!isBinary) {
            const decoded = decodeTextFile(content);
            if ("notTextAt" in decoded) {
              const at = decoded.notTextAt;
              throw new CompilerError(
                `Embedded text file is not valid UTF-8 text: ${absolutePath}:${at.line}:${at.column + 1}`,
                callExpr.sourceloc,
                HazeErrorCode.EmbeddedTextNotValidText
              );
            }
          }
        } catch (error) {
          if (error instanceof CompilerError) {
            throw error;
          }
          throw new CompilerError(
            `Failed to read embedded file: ${absolutePath}\n${(error as any).message}`,
            callExpr.sourceloc,
            HazeErrorCode.FailedReadEmbeddedFile
          );
        }

        const embeddedFileId = this.sr.b.elaborateEmbeddedFile(
          absolutePath,
          filePath,
          isBinary,
          fileSize
        );

        const funcName = `${funcNamePrefix}_${embeddedFileId}`;
        let funcId = null as Semantic.SymbolId | null;
        if (this.sr.syntheticFunctions.has(funcName)) {
          funcId = this.sr.syntheticFunctions.get(funcName)!;
        } else {
          // Determine return type
          let returnType: Semantic.TypeUseId;
          if (isBinary) {
            const bytesTypeDef = this.elaborateBuiltinSymbolByName("Bytes");
            const [_bytesTypeUse, bytesTypeUseId] = makeTypeUse(
              this.sr,
              bytesTypeDef,
              EDatatypeMutability.Default,
              EStorageClass.Value,
              callExpr.sourceloc
            );
            returnType = bytesTypeUseId;
          } else {
            returnType = this.sr.b.strType();
          }

          const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
            parameters: [],
            returnType: returnType,
            requires: {
              final: true,
              pure: true,
              noreturn: false,
              noreturnIf: null,
            },
            sourceloc: callExpr.sourceloc,
            vararg: false,
          });

          const moduleName = getModuleGlobalNamespaceName(
            this.sr.cc.config.name,
            this.sr.cc.config.version,
            this.sr.cc.config.id
          );

          // Bytes starts from Bytes() and has only its buffer set: it has
          // more members than basePtr, offset and length, and a C literal
          // naming just those zeroes the rest -- `singleByte: u8 | none`
          // included, whose tag 0 is the u8, so every embedded file read as
          // one inline zero byte (cases_embed_binary.hz).
          const returnTypeName = Semantic.serializeTypeUse(this.sr, returnType);
          const code = isBinary
            ? `do unsafe { let data: ${returnTypeName} = ${returnTypeName}(); __c__("data.basePtr = (void*)__hz_${moduleName}_embedded_binary_${embeddedFileId}_data; data.offset = 0; data.length = __hz_${moduleName}_embedded_binary_${embeddedFileId}_size;"); return data; };`
            : `do unsafe { let data: ${returnTypeName} = uninitialized; __c__("data = HZSTD_STRING((const char*)__hz_${moduleName}_embedded_text_${embeddedFileId}_data, __hz_${moduleName}_embedded_text_${embeddedFileId}_size);"); return data; };`;

          const [_func, newFuncId] = this.sr.b.syntheticFunctionFromCode({
            functionTypeId: functionType,
            parameterNames: [],
            funcname: funcName,
            bodySourceCode: code,
            currentScope: this.currentContext.currentScope,
            sourceloc: callExpr.sourceloc,
            envType: { type: "lambda", captures: [] },
          });
          this.sr.syntheticFunctions.set(funcName, newFuncId);
          funcId = newFuncId;

          // Store the mapping for code generation
          this.sr.embeddedFileFunctionMap.set(newFuncId, embeddedFileId);
        }

        assert(funcId);
        const sym = this.sr.symbolNodes.get(funcId);
        assert(sym.variant === Semantic.ENode.FunctionSymbol);

        // Create a call expression that immediately calls the synthetic function with no arguments
        const funcSymbolValueId = this.sr.b.symbolValue(
          funcId,
          callExpr.sourceloc
        )[1];
        const _funcSymbolValue = this.sr.exprNodes.get(funcSymbolValueId);

        // Call the synthetic function with no arguments
        const inFunc = this.inFunction ?? undefined;
        assert(inFunc);
        return this.sr.b.callExpr(
          funcSymbolValueId,
          [],
          inFunc,
          callExpr.sourceloc
        );
      }
      default:
        assert(false);
    }

    assert(false, "Unhandled intrinsic type: " + intrinsicExpr.intrinsicType);
  }

  // `f(a, ...pack, b)` -> `f(a, pack[0], pack[1], ..., b)`, and the same for
  // a tuple `...t` (docs/tuples.md).
  //
  // Spreading is a pure desugaring on the collected tree: every spread
  // argument is replaced by one synthetic `x[i]` subscript per element, which
  // the existing comptime pack and tuple indexing then resolve to the i-th
  // element. Everything downstream (overload resolution, generic deduction,
  // the callee's own pack, optional parameters, conversions) therefore sees a
  // plain argument list and needs no knowledge of spreads: forwarding through
  // several layers of `values: ...` works the same as writing the arguments
  // out by hand, and a mismatch between the expanded types and the callee's
  // parameters fails exactly like a hand-written call would.
  //
  // A tuple must be evaluated once. A stable path (a variable, a field) is
  // re-read per element like a pack; anything else is evaluated into a
  // temporary, bound before the call and found by its hidden name while the
  // call is elaborated (see callExpr). That temporary runs before the call's
  // other arguments: wrong for left-to-right order, like every call argument
  // until all of them are evaluated into temporaries in source order (the
  // known issue of cases_evaluation_order.hz), which must then place this one
  // in order too.
  //
  // The returned node is a detached copy when anything was expanded; the
  // original call expression is never mutated, because the same collected
  // call is elaborated once per instantiation and each may see a pack or a
  // tuple of a different length.
  expandSpreadArguments(callExpr: Collect.ExprCallExpr): {
    call: Collect.ExprCallExpr;
    temporaries: BoundTemporary[];
  } {
    if (
      !callExpr.arguments.some(
        (a) => this.sr.cc.exprNodes.get(a).variant === Collect.ENode.SpreadExpr
      )
    ) {
      return { call: callExpr, temporaries: [] };
    }

    const expanded: Collect.ExprId[] = [];
    const temporaries: BoundTemporary[] = [];
    callExpr.arguments.forEach((argId, position) => {
      const arg = this.sr.cc.exprNodes.get(argId);
      if (arg.variant !== Collect.ENode.SpreadExpr) {
        expanded.push(argId);
        return;
      }

      // An untyped literal (`...[1, 2]`, `...{ a: 1 }`) cannot be a pack or
      // a tuple and would only fail later with an unrelated inference error.
      if (!IsExprDecisiveForOverloadResolution(this.sr, arg.expr)) {
        throw new CompilerError(
          `Only a parameter pack or a tuple can be spread with '...'`,
          arg.sourceloc,
          HazeErrorCode.SpreadOperandNotPackOrTuple
        );
      }
      const [operand, operandId] = this.expr(arg.expr, undefined);
      const operandType = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.resolveAlias(operand.type)).type
      );
      let elementCount: number;
      let source = arg.expr;
      if (operandType.variant === Semantic.ENode.ParameterPackDatatype) {
        assert(operandType.parameters);
        elementCount = operandType.parameters.length;
      } else if (operandType.variant === Semantic.ENode.TupleDatatype) {
        elementCount = operandType.elements.length;
        if (!this.isStableLvaluePath(operandId)) {
          const temporary = this.bindTemporary(operandId, arg.sourceloc);
          temporaries.push(temporary);
          source = Collect.makeExpr(this.sr.cc, {
            variant: Collect.ENode.SymbolValueExpr,
            name: temporary.name,
            genericArgs: [],
            sourceloc: arg.sourceloc,
          })[1];
        }
      } else {
        throw new CompilerError(
          `Only a parameter pack or a tuple can be spread with '...', but this expression is of type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, operand.type)}'`,
          arg.sourceloc,
          HazeErrorCode.SpreadOperandNotPackOrTuple
        );
      }

      for (let i = 0; i < elementCount; i++) {
        const [_, indexId] = Collect.makeExpr(this.sr.cc, {
          variant: Collect.ENode.LiteralExpr,
          literal: { type: EPrimitive.int, value: BigInt(i), unit: null },
          sourceloc: arg.sourceloc,
        });
        const [__, elementId] = Collect.makeExpr(this.sr.cc, {
          variant: Collect.ENode.ArraySubscriptExpr,
          expr: source,
          indices: [{ type: "index", value: indexId }],
          sourceloc: arg.sourceloc,
        });
        expanded.push(elementId);
      }
    });

    return {
      call: { ...callExpr, arguments: expanded },
      temporaries: temporaries,
    };
  }

  // A pack can only travel through a call by being spread; handing the whole
  // pack over as one argument is always a mistake (there is no runtime
  // object behind it), so say so instead of failing in conversion.
  assertArgumentIsNotBarePack(exprId: Semantic.ExprId) {
    const expr = this.sr.exprNodes.get(exprId);
    const typeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(expr.type).type
    );
    if (typeDef.variant === Semantic.ENode.ParameterPackDatatype) {
      throw new CompilerError(
        `A parameter pack cannot be passed as a single argument; spread it with '...' to forward its elements`,
        expr.sourceloc,
        HazeErrorCode.ParameterPackPassedWithoutSpread
      );
    }
  }

  /**
   * The compiler's own fallback for a primitive used as a constructor, for
   * builds where the standard library provides no `prim.<name>` overload set
   * (`std = "none"`, or a primitive it does not cover). Everything else goes
   * through the stdlib -- see the call site in callExpr.
   */
  builtinPrimitiveConstructor(
    primitive: EPrimitive,
    callExpr: Collect.ExprCallExpr
  ): [Semantic.Expression, Semantic.ExprId] {
    const collectedExpr = this.sr.cc.exprNodes.get(callExpr.calledExpr);
    assert(collectedExpr.variant === Collect.ENode.SymbolValueExpr);
    const callingArguments = callExpr.arguments.map(
      (a) => this.expr(a, undefined)[1]
    );
    if (primitive === EPrimitive.str) {
      assertCompilerError(
        callingArguments.length >= 1 && callingArguments.length <= 2,
        "'str' constructor must take one or two parameters",
        collectedExpr.sourceloc,
        HazeErrorCode.StrConstructorMustTakeOneOrTwoParameters
      );
      const first = this.sr.exprNodes.get(callingArguments[0]);
      const firstType = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(first.type).type
      );
      const second =
        callingArguments.length > 1
          ? this.sr.exprNodes.get(callingArguments[1])
          : null;
      const _secondType =
        callingArguments.length > 1 && second
          ? this.sr.typeDefNodes.get(this.sr.typeUseNodes.get(second.type).type)
          : null;
      if (
        firstType.variant === Semantic.ENode.PrimitiveDatatype &&
        firstType.primitive === EPrimitive.str &&
        callingArguments.length === 1
      ) {
        return [first, callingArguments[0]];
      }
      // if (
      //   callingArguments.length === 2 &&
      //   second &&
      //   secondType &&
      //   firstType.variant === Semantic.ENode.NullableReferenceDatatype &&
      //   sr.typeUseNodes.get(firstType.referee).type ===
      //     makeRawPrimitiveAvailable(sr, EPrimitive.u8) &&
      //   secondType.variant === Semantic.ENode.PrimitiveDatatype &&
      //   Conversion.isInteger(secondType.primitive)
      // ) {
      //   return Semantic.addExpr(sr, {
      //     variant: Semantic.ENode.StringConstructExpr,
      //     type: makePrimitiveAvailable(
      //       sr,
      //       EPrimitive.str,
      //       EDatatypeMutability.Const,
      //       expr.sourceloc
      //     ),
      //     value: {
      //       variant: "data-length",
      //       data: callingArguments[0],
      //       length: callingArguments[1],
      //     },
      //     isTemporary: true,
      //     sourceloc: expr.sourceloc,
      //   });
      // }
      throw new CompilerError(
        `Primitive ${primitiveToString(
          primitive
        )} constructor does not provide an overload that can take following types: (${callingArguments
          .map((a) =>
            Semantic.serializeTypeUse(this.sr, this.sr.exprNodes.get(a).type)
          )
          .join(", ")})`,
        callExpr.sourceloc,
        HazeErrorCode.PrimitiveConstructorDoesNotProvideOverloadThatCan
      );
    }
    throw new CompilerError(
      `Primitive ${primitiveToString(primitive)} is not constructible`,
      callExpr.sourceloc,
      HazeErrorCode.PrimitiveNotConstructible
    );
  }

  callExpr(
    collectedCall: Collect.ExprCallExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const { call, temporaries } = this.expandSpreadArguments(collectedCall);
    if (temporaries.length === 0) {
      return this.expandedCallExpr(call, inference);
    }

    // The spread tuples' temporaries are found by their hidden names, in this
    // scope and only while the call is elaborated (see expandSpreadArguments);
    // the call then runs after their bindings.
    const scope = this.currentContext.currentScope;
    const existing = this.sr.syntheticScopeToVariableMap.get(scope);
    const names = existing ?? new Map<string, Semantic.SymbolId>();
    if (!existing) {
      this.sr.syntheticScopeToVariableMap.set(scope, names);
    }
    for (const t of temporaries) {
      names.set(t.name, t.symbol);
    }
    try {
      const [callResult, callResultId] = this.expandedCallExpr(
        call,
        inference
      );
      const flow = Semantic.FlowResult.empty();
      let writes = Semantic.WriteResult.empty();
      for (const t of temporaries) {
        const value = this.sr.exprNodes.get(t.value);
        flow.addExitFlows(value.flow);
        writes = writes.withAll(value.writes);
      }
      flow.addAll(callResult.flow);
      writes = writes.withAll(callResult.writes);
      return this.sr.b.blockScopeExpr(
        this.sr.b.blockScope(
          temporaries.map((t) => t.statement),
          callResultId,
          collectedCall.sourceloc
        )[1],
        flow,
        writes
      );
    } finally {
      for (const t of temporaries) {
        names.delete(t.name);
      }
      if (!existing) {
        this.sr.syntheticScopeToVariableMap.delete(scope);
      }
    }
  }

  private expandedCallExpr(
    callExpr: Collect.ExprCallExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const collectedExpr = this.sr.cc.exprNodes.get(callExpr.calledExpr);

    // Detect if the callee is a non-generic struct type called with generic args.
    // In that case the generic args belong to the constructor, not the type itself.
    // e.g. TypeErasedBox<T>(value) where TypeErasedBox has 0 type params but constructor<T>
    // Primitive constructors (`int("42")`) reuse the same override: they are a
    // call to a standard library overload set, chosen the same way.
    let constructorCalleeGenericArgs: Collect.ExprId[] = [];
    let constructorCalleeSymbol: {
      symbolId: Collect.SymbolId;
      crossedLambdaScope: Collect.ScopeId | null;
    } | null = null;
    if (collectedExpr.variant === Collect.ENode.MemberAccessExpr) {
      const contextResult = this.tryContextIntrinsicCall(
        callExpr,
        collectedExpr,
        inference
      );
      if (contextResult) {
        return contextResult;
      }
      const reflectionResult = this.tryResolveTypeReflectionCall(
        collectedExpr,
        callExpr
      );
      if (reflectionResult) {
        return reflectionResult;
      }
      const extensionResult = this.tryResolveArrayExtensionCall(
        collectedExpr,
        callExpr,
        inference
      );
      if (extensionResult) {
        return extensionResult;
      }
    }
    if (collectedExpr.variant === Collect.ENode.SymbolValueExpr) {
      if (collectedExpr.name === "static_assert") {
        this.assertNoGenericArgs(collectedExpr, "static_assert");
        this.assertParameterN(callExpr, [1, 2], "static_assert");

        let second = undefined as Semantic.LiteralExpr | undefined;
        if (callExpr.arguments.length > 1) {
          const s = this.sr.exprNodes.get(
            this.expr(callExpr.arguments[1], undefined)[1]
          );

          if (
            s.variant !== Semantic.ENode.LiteralExpr ||
            (s.literal.type !== EPrimitive.str &&
              s.literal.type !== EPrimitive.cstr &&
              s.literal.type !== EPrimitive.ccstr)
          ) {
            throw new CompilerError(
              "The static_assert function requires the second parameter to be a compile-time-evaluable string, or none",
              collectedExpr.sourceloc,
              HazeErrorCode.StaticAssertFunctionRequiresSecondParameterBeCompile
            );
          }
          second = s;
        }
        const value = EvalCTFEBoolean(
          this.sr,
          this.expr(callExpr.arguments[0], undefined)[1]
        );
        if (value) {
          return this.sr.b.literal(true, collectedExpr.sourceloc);
        }
        let str = second
          ? Semantic.serializeLiteralValue(this.sr, second?.literal)
          : undefined;
        if (second && second.literal.type === EPrimitive.str) {
          str = second.literal.value; // Bypass and don't escape it to make message look better
        }
        if (str) {
          throw new CompilerError(
            str,
            callExpr.sourceloc,
            HazeErrorCode.StaticAssertFailedWithMessage
          );
        }
        throw new CompilerError(
          "static_assert evaluated to false",
          callExpr.sourceloc,
          HazeErrorCode.StaticAssertEvaluatedFalse
        );
      }
      if (collectedExpr.name === "static_print") {
        this.assertNoGenericArgs(collectedExpr, "static_print");
        this.assertParameterN(callExpr, 1, "static_print");

        const s = this.sr.exprNodes.get(
          this.expr(callExpr.arguments[0], undefined)[1]
        );
        if (
          s.variant !== Semantic.ENode.LiteralExpr ||
          (s.literal.type !== EPrimitive.str &&
            s.literal.type !== EPrimitive.cstr &&
            s.literal.type !== EPrimitive.ccstr)
        ) {
          throw new CompilerError(
            "The static_print function requires the second parameter to be a compile-time-evaluable string, or none",
            collectedExpr.sourceloc,
            HazeErrorCode.StaticPrintFunctionRequiresSecondParameterBeCompile
          );
        }
        const value = s.literal.value;
        printCompilerMessage(ErrorType.Info, null, value);
        return this.sr.b.noneExpr();
      }

      const primitive = stringToPrimitive(collectedExpr.name);
      if (primitive !== undefined) {
        assertCompilerError(
          collectedExpr.genericArgs.length === 0,
          "Primitive constructors cannot take any type parameters",
          collectedExpr.sourceloc,
          HazeErrorCode.PrimitiveConstructorsCannotTakeAnyTypeParameters
        );

        // What `int("42")` or `u8(x)` means is defined by the standard library,
        // not here: `prim.<name>` is an ordinary overload set (see
        // stdlib/core/src/parse.hz), and pointing the callee at it hands the
        // call to the normal machinery -- overload resolution, argument
        // conversion, nodiscard, error messages. Adding a conversion is adding
        // a function to that namespace; the compiler needs no knowledge of it.
        const primitiveCtorGroupId = Semantic.tryFindBuiltinSymbolByName(
          this.sr,
          `prim.${primitiveToString(primitive)}`,
          collectedExpr.sourceloc
        );
        if (primitiveCtorGroupId === null) {
          return this.builtinPrimitiveConstructor(primitive, callExpr);
        }
        constructorCalleeSymbol = {
          symbolId: primitiveCtorGroupId,
          crossedLambdaScope: null,
        };
      }
    }

    if (
      collectedExpr.variant === Collect.ENode.SymbolValueExpr &&
      collectedExpr.genericArgs.length > 0
    ) {
      const foundResult = Semantic.tryLookupSymbol(
        this.sr,
        collectedExpr.name,
        {
          startLookupInScope: this.currentContext.currentScope,
          sourceloc: collectedExpr.sourceloc,
        }
      );
      if (foundResult && foundResult.type === "collect") {
        const sym = this.sr.cc.symbolNodes.get(foundResult.id);
        if (sym.variant === Collect.ENode.TypeDefSymbol) {
          const typeDef = this.sr.cc.typeDefNodes.get(sym.typeDef);
          if (
            typeDef.variant === Collect.ENode.StructTypeDef &&
            typeDef.generics.length === 0
          ) {
            constructorCalleeGenericArgs = collectedExpr.genericArgs;
            constructorCalleeSymbol = {
              symbolId: foundResult.id,
              crossedLambdaScope: foundResult.crossedLambdaScope,
            };
          }
        }
      }
    }

    const decisiveArguments = [] as {
      index: number;
      exprId: Semantic.ExprId | null;
      collectExprId: Collect.ExprId;
    }[];
    callExpr.arguments.forEach((p, i) => {
      if (IsExprDecisiveForOverloadResolution(this.sr, p)) {
        const exprId = this.sr.e.expr(p, inference)[1];
        this.assertArgumentIsNotBarePack(exprId);
        decisiveArguments.push({
          index: i,
          exprId: exprId,
          collectExprId: p,
        });
      } else {
        decisiveArguments.push({
          index: i,
          exprId: null,
          collectExprId: p,
        });
      }
    });

    // Choose all arguments that can contribute to disambiguating an overloaded function call
    const resolveCalledExpr = () =>
      constructorCalleeSymbol === null
        ? this.sr.e.expr(callExpr.calledExpr, {
            gonnaCallFunctionWithParameterValues: decisiveArguments,
            unsafe: inference?.unsafe,
            directCallee: collectedExpr,
          })
        : this.explicitSymbolValue(
            constructorCalleeSymbol.symbolId,
            [],
            {
              gonnaCallFunctionWithParameterValues: decisiveArguments,
              unsafe: inference?.unsafe,
            },
            constructorCalleeSymbol.crossedLambdaScope,
            collectedExpr.sourceloc
          );

    let calledExpr: Semantic.Expression;
    let calledExprId: Semantic.ExprId;
    try {
      [calledExpr, calledExprId] = resolveCalledExpr();
      // Being called is the one use of a callable parameter that never
      // retains it.
      this.consumeParamUse(calledExprId);
    } catch (e) {
      // Lambda literals are never decisive up front (they are elaborated
      // once the callee -- and so whether their parameter is `immediate` --
      // is known). Two situations still need them early: generic deduction
      // with no other candidate for a parameter, and an overload set that
      // only the closure's type can disambiguate. Promote and retry once.
      const ambiguousOverload =
        e instanceof CompilerError &&
        e.code === HazeErrorCode.AmbiguousOverloadCandidates;
      if (
        !(e instanceof GenericDeductionIncompleteError) &&
        !ambiguousOverload
      ) {
        throw e;
      }

      // Promote deferred closures to decisive now (eagerly elaborate them
      // from their body, exactly as the decisive path above would have) and
      // retry once. Arguments deferred for other reasons (e.g. untyped
      // anonymous struct literals) are left alone -- they have no
      // body-inference fallback and promoting them would just relocate an
      // unrelated, unfixable failure.
      let promotedAny = false;
      callExpr.arguments.forEach((p, i) => {
        if (decisiveArguments[i].exprId !== null) {
          return;
        }
        if (!isDeferredClosureArgument(this.sr, p)) {
          return;
        }
        decisiveArguments[i] = {
          index: i,
          exprId: this.sr.e.expr(p, inference)[1],
          collectExprId: p,
        };
        promotedAny = true;
      });

      if (!promotedAny) {
        throw e;
      }
      [calledExpr, calledExprId] = resolveCalledExpr();
    }

    if (calledExpr.variant === Semantic.ENode.CallableExpr) {
      // A method callable used directly as a callee: the receiver is only
      // borrowed for the duration of the call (§12.2).
      calledExpr.immediatelyCalled = true;
    }

    // Handle intrinsic function calls
    if (calledExpr.variant === Semantic.ENode.IntrinsicSymbol) {
      return this.handleIntrinsicCall(calledExpr, callExpr, inference);
    }

    // SourceLocation() zero-arg constructor intrinsic: captures call site source location.
    // When called as a default argument, sourceLocationDefaultCallSite holds the outer
    // call site; otherwise we use the location of the SourceLocation() expression itself.
    // The callee may be a DatatypeAsValueExpr or a SymbolValueExpr (TypeDefSymbol) depending
    // on how the type alias was elaborated in the callee position.
    const calledIsTypeDef =
      calledExpr.variant === Semantic.ENode.DatatypeAsValueExpr ||
      (calledExpr.variant === Semantic.ENode.SymbolValueExpr &&
        this.sr.symbolNodes.get(calledExpr.symbol).variant ===
          Semantic.ENode.TypeDefSymbol);
    if (
      calledIsTypeDef &&
      callExpr.arguments.length === 0 &&
      this.isSourceLocationTypeDef(calledExpr.type)
    ) {
      const site = this.sourceLocationDefaultCallSite ?? callExpr.sourceloc;
      return this.synthesizeSourceLocationLiteral(calledExpr.type, site);
    }

    // `Context()`, the one way to make a context (C398).
    if (calledIsTypeDef && this.isCoreContextType(calledExpr.type)) {
      return this.contextConstructorCall(
        callExpr.arguments.length + constructorCalleeGenericArgs.length,
        callExpr.sourceloc
      );
    }

    const calledExprTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(calledExpr.type)
    );
    const calledExprType = this.sr.typeDefNodes.get(calledExprTypeUse.type);

    // Try to extract the function symbol if calling a specific function
    let calledFunctionSymbol: Semantic.FunctionSymbol | undefined;
    let calledCollectedFunctionSymbol: Collect.FunctionSymbol | undefined;
    if (calledExpr.variant === Semantic.ENode.SymbolValueExpr) {
      const sym = this.sr.symbolNodes.get(calledExpr.symbol);
      if (sym.variant === Semantic.ENode.FunctionSymbol) {
        calledFunctionSymbol = sym;
        const collectedSym = this.sr.cc.symbolNodes.get(
          sym.originalCollectedFunction
        );
        if (collectedSym.variant === Collect.ENode.FunctionSymbol) {
          calledCollectedFunctionSymbol = collectedSym;
        }
      }
    } else if (calledExpr.variant === Semantic.ENode.CallableExpr) {
      const sym = this.sr.symbolNodes.get(calledExpr.functionSymbol);
      if (sym.variant === Semantic.ENode.FunctionSymbol) {
        calledFunctionSymbol = sym;
        const collectedSym = this.sr.cc.symbolNodes.get(
          sym.originalCollectedFunction
        );
        if (collectedSym.variant === Collect.ENode.FunctionSymbol) {
          calledCollectedFunctionSymbol = collectedSym;
        }
      }
    }

    // Helper: Elaborate all calling arguments with type hints from parameter types
    // `fresh` elaborates every argument anew instead of reusing the decisive
    // ones, for a call that needs its own copy of each argument (the second
    // and later variants of a union method dispatch).
    const elaborateCallingArguments = (
      parameterTypes: {
        optional: boolean;
        type: Semantic.TypeUseId;
      }[],
      functionSymbol:
        | Semantic.FunctionSymbol
        | undefined = calledFunctionSymbol,
      fresh = false
    ): Semantic.ExprId[] => {
      return callExpr.arguments.map((arg, index) => {
        // Reuse already-elaborated decisive arguments
        if (!fresh && decisiveArguments[index]?.exprId) {
          return decisiveArguments[index].exprId;
        }

        // Elaborate with type hint for struct inference
        const paramType =
          index < parameterTypes.length
            ? parameterTypes[index].type
            : undefined;
        // A lambda literal handed to an `immediate` parameter runs inside
        // the call: narrowings at the call site hold in its body.
        const immediateCallable =
          functionSymbol !== undefined &&
          this.calleeParamIsImmediate(functionSymbol, index);
        const exprId = this.sr.e.expr(arg, {
          gonnaInstantiateStructWithType: paramType,
          unsafe: inference?.unsafe,
          immediateCallable: immediateCallable,
        })[1];
        this.assertArgumentIsNotBarePack(exprId);
        return exprId;
      });
    };

    // Helper: Validate argument count and return actual args (with defaults for optional)
    // Thin wrapper around prepareCallArguments that supplies the call site location.
    const validateAndPrepareArguments = (
      givenArgs: Semantic.ExprId[],
      parameterTypes: {
        optional: boolean;
        type: Semantic.TypeUseId;
      }[],
      hasVararg: boolean,
      hasParameterPack: boolean,
      functionSymbol?: Semantic.FunctionSymbol,
      collectedFunctionSymbol?: Collect.FunctionSymbol
    ): Semantic.ExprId[] =>
      this.prepareCallArguments(
        givenArgs,
        parameterTypes,
        hasVararg,
        hasParameterPack,
        callExpr.sourceloc,
        functionSymbol,
        collectedFunctionSymbol
      );

    // Helper: Insert implicit conversions for arguments
    // Thin wrapper around convertCallArguments that supplies argument locations.
    const convertArguments = (
      givenArgs: Semantic.ExprId[],
      parameterTypes: {
        optional: boolean;
        type: Semantic.TypeUseId;
      }[],
      hasVararg: boolean,
      hasParameterPack: boolean
    ): Semantic.ExprId[] =>
      this.convertCallArguments(
        givenArgs,
        parameterTypes,
        hasVararg,
        hasParameterPack,
        callExpr.arguments.map((a) => this.sr.cc.exprNodes.get(a).sourceloc),
        calledExpr.sourceloc,
        inference?.unsafe ?? false
      );

    if (!this.inFunction) {
      throw new CompilerError(
        "Function calls are not allowed here. Struct member default values, global constant initializers, and other compile-time contexts cannot contain function calls.",
        callExpr.sourceloc,
        HazeErrorCode.FunctionCallsAreNotAllowedHereStructMember
      );
    }
    // Call a callee of CallableDatatype (a bound method or a closure value),
    // or a plain function value that needs no `this`.
    const inFunction = this.inFunction;
    const callThroughCallable = (
      calleeId: Semantic.ExprId,
      functionSymbol: Semantic.FunctionSymbol | undefined,
      collectedFunctionSymbol: Collect.FunctionSymbol | undefined,
      freshArguments: boolean
    ): [Semantic.Expression, Semantic.ExprId] => {
      const callee = this.sr.exprNodes.get(calleeId);
      const calleeTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(callee.type)).type
      );
      assert(
        calleeTypeDef.variant === Semantic.ENode.CallableDatatype ||
          calleeTypeDef.variant === Semantic.ENode.FunctionDatatype
      );
      const ftype =
        calleeTypeDef.variant === Semantic.ENode.CallableDatatype
          ? this.sr.typeDefNodes.get(calleeTypeDef.functionType)
          : calleeTypeDef;
      // The callee's underlying function type can still be a placeholder here: a bound
      // method value (e.g. `this.foo`, wrapped in CallableDatatype) can reference a
      // function whose body -- and therefore whose inferred return type -- is still being
      // elaborated further up the call stack (a genuine, if sometimes indirect, mutual
      // recursion). The plain (unbound) function-call path below already reports this
      // clearly instead of crashing; give bound method calls the same treatment rather
      // than asserting on a reachable condition.
      if (ftype.variant === Semantic.ENode.DeferredFunctionDatatype) {
        throw new CompilerError(
          `Function ${Semantic.serializeExpr(this.sr, calleeId)} is not fully elaborated yet. If it is part of a recursive call chain, it requires a "fn foo(): T :: final" annotation and if required an explicit return type.` +
            (this.buildDeferredElaborationHint(
              this.symbolIdOfCalledExpr(callee)
            ) ?? ""),
          callExpr.sourceloc,
          HazeErrorCode.FunctionNotFullyElaboratedYetIfItPart,
          this.buildElaborationPathFromCurrentContext()
        );
      }
      assert(ftype.variant === Semantic.ENode.FunctionDatatype);
      const params = ftype.parameters;
      const hasParameterPack = params.some((p) =>
        this.isParameterPackType(p.type)
      );
      const elaboratedArgs = elaborateCallingArguments(
        params,
        functionSymbol,
        freshArguments
      );
      const preparedArgs = validateAndPrepareArguments(
        elaboratedArgs,
        params,
        ftype.vararg,
        hasParameterPack,
        functionSymbol,
        collectedFunctionSymbol
      );
      const finalArgs = convertArguments(
        preparedArgs,
        params,
        ftype.vararg,
        hasParameterPack
      );
      this.noteCallArguments(functionSymbol, finalArgs);

      return this.sr.b.callExpr(
        calleeId,
        finalArgs,
        inFunction,
        callExpr.sourceloc
      );
    };

    // A member accessed across a union and called right here
    // (resolveUnionMemberAccess), or a union of callables: the active
    // variant's callee is called directly, in its own branch of a dispatch
    // on the tag, and the result is the union of the results. Each callee
    // gets its own copy of the arguments -- only the first reuses the
    // decisive ones -- so no argument expression is shared between callees
    // whose parameters may treat it differently, and each is converted to
    // that callee's own parameter types.
    let decisiveArgumentsUsed = false;
    const callUnionDispatch = (
      dispatch: UnionDispatch
    ): [Semantic.Expression, Semantic.ExprId] => {
      const calls = dispatch.values.map((calleeId, i) =>
        calleeId === null
          ? null
          : this.withUnionVariantContext(dispatch, i, () =>
              callDispatchedCallee(calleeId)
            )
      );
      return this.buildUnionDispatch(
        dispatch.receiver,
        calls,
        this.combineUnionResultTypes(
          calls.flatMap((c) =>
            c === null ? [] : [this.sr.exprNodes.get(c).type]
          ),
          calls.some((c) => c === null),
          callExpr.sourceloc
        ),
        callExpr.sourceloc
      );
    };
    const callDispatchedCallee = (
      calleeId: Semantic.ExprId
    ): Semantic.ExprId => {
      const nested = this.unionMethodCallDispatches.get(calleeId);
      if (nested !== undefined) {
        this.unionMethodCallDispatches.delete(calleeId);
        return callUnionDispatch(nested)[1];
      }
      const callee = this.sr.exprNodes.get(calleeId);
      const calleeTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(callee.type)).type
      );
      if (
        calleeTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
        calleeTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
      ) {
        return callUnionDispatch(
          this.unionCallableDispatch(calleeId, callExpr.sourceloc)
        )[1];
      }
      let functionSymbol: Semantic.FunctionSymbol | undefined;
      let collected: Collect.FunctionSymbol | undefined;
      if (callee.variant === Semantic.ENode.CallableExpr) {
        const symbol = this.sr.symbolNodes.get(callee.functionSymbol);
        if (symbol.variant === Semantic.ENode.FunctionSymbol) {
          functionSymbol = symbol;
          const collectedSymbol = this.sr.cc.symbolNodes.get(
            symbol.originalCollectedFunction
          );
          if (collectedSymbol.variant === Collect.ENode.FunctionSymbol) {
            collected = collectedSymbol;
          }
        }
      }
      const fresh = decisiveArgumentsUsed;
      decisiveArgumentsUsed = true;
      return callThroughCallable(calleeId, functionSymbol, collected, fresh)[1];
    };
    const unionDispatch = this.unionMethodCallDispatches.get(calledExprId);
    if (unionDispatch !== undefined) {
      this.unionMethodCallDispatches.delete(calledExprId);
      return callUnionDispatch(unionDispatch);
    }
    if (
      (calledExprType.variant === Semantic.ENode.UntaggedUnionDatatype ||
        calledExprType.variant === Semantic.ENode.TaggedUnionDatatype) &&
      this.isCallableType(calledExpr.type)
    ) {
      return callUnionDispatch(
        this.unionCallableDispatch(calledExprId, callExpr.sourceloc)
      );
    }

    if (calledExprType.variant === Semantic.ENode.CallableDatatype) {
      return callThroughCallable(
        calledExprId,
        calledFunctionSymbol,
        calledCollectedFunctionSymbol,
        false
      );
    }

    if (calledExprType.variant === Semantic.ENode.DeferredFunctionDatatype) {
      throw new CompilerError(
        `Function ${Semantic.serializeExpr(this.sr, calledExprId)} is not fully elaborated yet. If it is part of a recursive call chain, it requires a "fn foo(): T :: final" annotation and if required an explicit return type.` +
          (this.buildDeferredElaborationHint(
            this.symbolIdOfCalledExpr(calledExpr)
          ) ?? ""),
        callExpr.sourceloc,
        HazeErrorCode.FunctionNotFullyElaboratedYetIfItPart,
        this.buildElaborationPathFromCurrentContext()
      );
    }
    if (calledExprType.variant === Semantic.ENode.FunctionDatatype) {
      const hasParameterPack = calledExprType.parameters.some((p) =>
        this.isParameterPackType(p.type)
      );

      const elaboratedArgs = elaborateCallingArguments(
        calledExprType.parameters
      );
      const preparedArgs = validateAndPrepareArguments(
        elaboratedArgs,
        calledExprType.parameters,
        calledExprType.vararg,
        hasParameterPack,
        calledFunctionSymbol,
        calledCollectedFunctionSymbol
      );
      let actualArgs = convertArguments(
        preparedArgs,
        calledExprType.parameters,
        calledExprType.vararg,
        hasParameterPack
      );
      this.noteCallArguments(calledFunctionSymbol, actualArgs);

      if (
        calledFunctionSymbol?.envType?.type === "method" &&
        calledFunctionSymbol.methodType === EMethodType.Method &&
        !calledFunctionSymbol.staticMethod
      ) {
        const thisLookup = Semantic.lookupSymbol(this.sr, "this", {
          startLookupInScope: this.currentContext.currentScope,
          sourceloc: callExpr.sourceloc,
        });
        const thisExprId =
          thisLookup.type === "semantic"
            ? thisLookup.id
            : this.explicitSymbolValue(
                thisLookup.id,
                [],
                inference,
                thisLookup.crossedLambdaScope,
                callExpr.sourceloc
              )[1];
        const thisArg = Conversion.MakeConversionOrThrow(
          this.sr,
          thisExprId,
          calledFunctionSymbol.envType.thisExprType,
          this.currentContext.constraints,
          callExpr.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        );
        actualArgs = [thisArg, ...actualArgs];
      }
      return this.sr.b.callExpr(
        calledExprId,
        actualArgs,
        this.inFunction,
        callExpr.sourceloc
      );
    }
    if (calledExprType.variant === Semantic.ENode.StructDatatype) {
      return this.elaborateStructConstructorCall(
        this.sr.e.resolveAlias(calledExpr.type),
        calledExprType,
        decisiveArguments,
        constructorCalleeGenericArgs,
        elaborateCallingArguments,
        callExpr.arguments.map((a) => this.sr.cc.exprNodes.get(a).sourceloc),
        callExpr.sourceloc,
        inference?.unsafe ?? false
      );
    }
    if (calledExprType.variant === Semantic.ENode.UnionTagRefDatatype) {
      assert(calledExpr.variant === Semantic.ENode.UnionTagReferenceExpr);
      const union = this.sr.typeDefNodes.get(calledExpr.unionType);
      const tagname = calledExpr.tag;
      assert(union.variant === Semantic.ENode.TaggedUnionDatatype);
      const index = union.members.findIndex((m) => m.tag === tagname);
      assert(index !== -1);
      const typeOfTag = union.members[index].type;

      const paramTypes = [
        {
          optional: false,
          type: typeOfTag,
        },
      ];
      const hasParameterPack = paramTypes.some((p) =>
        this.isParameterPackType(p.type)
      );
      const elaboratedArgs = elaborateCallingArguments(paramTypes);
      const preparedArgs = validateAndPrepareArguments(
        elaboratedArgs,
        paramTypes,
        false,
        hasParameterPack,
        undefined,
        undefined
      );
      const finalArgs = convertArguments(
        preparedArgs,
        paramTypes,
        false,
        hasParameterPack
      );

      const instanceIds = new Set<Semantic.InstanceId>();
      for (const a of finalArgs) {
        const e = this.sr.exprNodes.get(a);
        e.instanceIds.forEach((i) => instanceIds.add(i));
      }

      const e = this.sr.exprNodes.get(finalArgs[0]);
      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ValueToUnionCastExpr,
        expr: finalArgs[0],
        instanceIds: [...instanceIds],
        isTemporary: true,
        index: index,
        sourceloc: callExpr.sourceloc,
        type: makeTypeUse(
          this.sr,
          calledExpr.unionType,
          EDatatypeMutability.Default,
          EStorageClass.Value,
          calledExpr.sourceloc
        )[1],
        flow: e.flow,
        writes: e.writes,
      });
    }
    if (
      calledExprType.variant === Semantic.ENode.PrimitiveDatatype ||
      calledExprType.variant === Semantic.ENode.UntaggedUnionDatatype ||
      calledExprType.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      // An optional callable (`cb: (() => void) | none`) must be narrowed
      // first. Inside a lambda that is not passed to an `immediate`
      // parameter, a narrowing from the enclosing function does not apply.
      throw new CompilerError(
        `Expression of type ${Semantic.serializeTypeUseWithAliasAKA(this.sr, calledExpr.type)} is not callable` +
          (calledExprType.variant !== Semantic.ENode.PrimitiveDatatype
            ? " (narrow it first; an enclosing narrowing does not reach into a closure unless the closure is passed to an 'immediate' parameter)"
            : ""),
        callExpr.sourceloc,
        HazeErrorCode.ExpressionTypeNotCallable
      );
    }
    assert(
      false,
      "All cases handled " + Semantic.ENode[calledExprType.variant]
    );
  }

  // Validate argument count and fill in missing trailing arguments with defaults
  // (or `none` for optional parameters). Extracted from callExpr so it can be reused
  // when synthesizing constructor calls for implicit struct-constructor conversions.
  prepareCallArguments(
    givenArgs: Semantic.ExprId[],
    parameterTypes: {
      optional: boolean;
      type: Semantic.TypeUseId;
    }[],
    hasVararg: boolean,
    hasParameterPack: boolean,
    callSourceloc: SourceLoc,
    functionSymbol?: Semantic.FunctionSymbol,
    collectedFunctionSymbol?: Collect.FunctionSymbol
  ): Semantic.ExprId[] {
    // Count required parameters (non-optional, non-pack, without defaults)
    const requiredParams = parameterTypes.filter((p, i) => {
      // Check if this parameter has a default value
      // First try the elaborated function symbol's parameterDefaultValues
      if (functionSymbol && i < functionSymbol.parameterNames.length) {
        const paramName = functionSymbol.parameterNames[i];
        if (
          functionSymbol.parameterDefaultValues.some(
            (dv) => dv.parameterName === paramName
          )
        ) {
          return false; // Has default
        }
      }

      // Fallback to the collected function symbol
      if (
        collectedFunctionSymbol &&
        i < collectedFunctionSymbol.parameters.length
      ) {
        const param = collectedFunctionSymbol.parameters[i];
        if (param.kind === "normal" && param.defaultParameterValue !== null) {
          return false; // Has default
        }
      }

      // No default, check if it's optional or a parameter pack
      return !(p.optional || this.isParameterPackType(p.type));
    });

    // Check argument count
    if (hasVararg || hasParameterPack) {
      // Vararg and pack: at least required params needed
      assertCompilerError(
        givenArgs.length >= requiredParams.length,
        `This call requires at least ${requiredParams.length} arguments but ${givenArgs.length} were given`,
        callSourceloc,
        HazeErrorCode.ThisCallRequiresLeastArgumentsButWereGiven
      );
    } else {
      // No vararg/pack: exact match or with optional params
      const maxParams = parameterTypes.length;
      const minParams = requiredParams.length;
      assertCompilerError(
        givenArgs.length >= minParams && givenArgs.length <= maxParams,
        `This call requires ${minParams}${
          minParams === maxParams ? "" : `-${maxParams}`
        } arguments but ${givenArgs.length} were given`,
        callSourceloc,
        HazeErrorCode.ThisCallRequiresArgumentsButWereGiven
      );
    }

    // Fill in missing arguments with defaults or `none` for optional
    const result = [...givenArgs];
    for (let i = givenArgs.length; i < parameterTypes.length; i++) {
      // An empty parameter pack: nothing to fill in, it simply has no elements.
      if (this.isParameterPackType(parameterTypes[i].type)) {
        continue;
      }
      // Try to get default from elaborated function symbol first
      if (functionSymbol && i < functionSymbol.parameterNames.length) {
        const paramName = functionSymbol.parameterNames[i];
        const defaultValue = functionSymbol.parameterDefaultValues.find(
          (dv) => dv.parameterName === paramName
        );
        if (defaultValue) {
          // SourceLocation defaults must capture the call site, not the definition site.
          // Re-synthesize with the call site location and apply the parameter-type conversion.
          if (this.isSourceLocationExprId(defaultValue.value)) {
            const paramType = parameterTypes[i].type;
            const [, litId] = this.synthesizeSourceLocationLiteral(
              paramType,
              callSourceloc
            );
            result.push(
              Conversion.MakeConversionOrThrow(
                this.sr,
                litId,
                paramType,
                this.currentContext.constraints,
                callSourceloc,
                Conversion.Mode.Implicit,
                false
              )
            );
          } else {
            result.push(defaultValue.value);
          }
          continue;
        }
      }

      // If not in elaborated symbol, check collected function symbol
      if (
        collectedFunctionSymbol &&
        i < collectedFunctionSymbol.parameters.length
      ) {
        const param = collectedFunctionSymbol.parameters[i];
        assert(
          param.kind === "normal",
          "Function should be elaborated already"
        );
        if (param.defaultParameterValue !== null) {
          const defaultParamValue = param.defaultParameterValue!;
          const paramType = parameterTypes[i].type;

          const value = this.sr.cc.exprNodes.get(defaultParamValue);
          let defaultExprId: Semantic.ExprId;
          if (
            value.variant === Collect.ENode.SymbolValueExpr &&
            value.name === "default"
          ) {
            if (value.genericArgs.length !== 0) {
              throw new CompilerError(
                `'default' initializer cannot take any generics`,
                value.sourceloc,
                HazeErrorCode.DefaultInitializerCannotTakeAnyGenerics
              );
            }
            defaultExprId = Conversion.MakeDefaultValue(
              this.sr,
              paramType,
              collectedFunctionSymbol.parameters[i].sourceloc
            );
          } else {
            // Thread the outer call site so SourceLocation() defaults capture
            // where the enclosing function is called, not the definition site.
            const prevDefaultSite = this.sourceLocationDefaultCallSite;
            this.sourceLocationDefaultCallSite = callSourceloc;
            defaultExprId = this.expr(defaultParamValue, {
              gonnaInstantiateStructWithType: paramType,
              unsafe: false,
            })[1];
            this.sourceLocationDefaultCallSite = prevDefaultSite;
          }
          const convertedDefault = Conversion.MakeConversionOrThrow(
            this.sr,
            defaultExprId,
            paramType,
            this.currentContext.constraints,
            collectedFunctionSymbol.parameters[i].sourceloc,
            Conversion.Mode.Implicit,
            false
          );
          result.push(convertedDefault);
          continue;
        }
      }

      if (parameterTypes[i].optional) {
        result.push(this.sr.b.noneExpr()[1]);
      }
    }

    return result;
  }

  // Insert implicit conversions for each argument so it matches its parameter type.
  // Extracted from callExpr so it can be reused for implicit constructor conversions.
  convertCallArguments(
    givenArgs: Semantic.ExprId[],
    parameterTypes: {
      optional: boolean;
      type: Semantic.TypeUseId;
    }[],
    hasVararg: boolean,
    hasParameterPack: boolean,
    argumentSourcelocs: SourceLoc[],
    fallbackSourceloc: SourceLoc,
    unsafe: boolean
  ): Semantic.ExprId[] {
    // Find the index of the parameter pack parameter (if any)
    const packParameterIndex = hasParameterPack
      ? parameterTypes.findIndex((p) => this.isParameterPackType(p.type))
      : -1;

    // An argument a pack or C varargs take as it is goes through no
    // conversion, so nocopy (§9.2) is checked here: a named nocopy value
    // passed this way is a by-value copy into the callee.
    const passAsIs = (arg: Semantic.ExprId, index: number) => {
      const argExpr = this.sr.exprNodes.get(arg);
      if (
        Conversion.isNocopyUse(this.sr, argExpr.type) &&
        !Conversion.isFreshValue(this.sr, arg)
      ) {
        throw new CompilerError(
          `'${Semantic.serializeTypeUse(this.sr, argExpr.type)}' is 'nocopy': passing an existing value to a parameter pack or variadic parameter copies it. Pass a freshly constructed value, or a 'ref'/'stackref' to the existing one.`,
          index < argumentSourcelocs.length
            ? argumentSourcelocs[index]
            : fallbackSourceloc,
          HazeErrorCode.NocopySecondBinding
        );
      }
      return arg;
    };

    return givenArgs.map((arg, index) => {
      // If this is the parameter pack position, keep args as-is (they'll be bundled by codegen)
      if (index === packParameterIndex) {
        return passAsIs(arg, index);
      }

      // Only convert if we have a corresponding non-pack parameter
      if (
        index < parameterTypes.length &&
        !this.isParameterPackType(parameterTypes[index].type)
      ) {
        return Conversion.MakeConversionOrThrow(
          this.sr,
          arg,
          parameterTypes[index].type,
          this.currentContext.constraints,
          index < argumentSourcelocs.length
            ? argumentSourcelocs[index]
            : fallbackSourceloc,
          Conversion.Mode.Implicit,
          unsafe
        );
      }
      if (hasVararg && index >= parameterTypes.length) {
        // Vararg: pass remaining args as-is
        return passAsIs(arg, index);
      }
      // Default: pass as-is (the remaining elements of a parameter pack;
      // anything else was rejected by validation)
      return passAsIs(arg, index);
    });
  }

  // Locate and elaborate the constructor of a struct for a given argument set.
  // Returns null if the struct provides no constructor; throws (via FunctionOverloadChoose)
  // if no overload matches the given arguments.
  resolveStructConstructor(
    calledExprTypeUseId: Semantic.TypeUseId,
    calledExprType: Semantic.StructDatatypeDef,
    decisiveArguments: { index: number; exprId: Semantic.ExprId | null }[],
    constructorCalleeGenericArgs: Collect.ExprId[],
    callSourceloc: SourceLoc
  ): {
    collectedMethod: Collect.FunctionSymbol;
    elaboratedMethodId: Semantic.SymbolId;
    constructorFunctype: Semantic.FunctionDatatypeDef;
  } | null {
    const original = this.sr.cc.typeDefNodes.get(
      calledExprType.originalCollectedDefinition
    );
    assert(original.variant === Collect.ENode.StructTypeDef);

    const structScope = this.sr.cc.scopeNodes.get(original.lexicalScope);
    assert(structScope.variant === Collect.ENode.StructLexicalScope);

    const constructorOverloadGroupId = [...structScope.symbols].find((mId) => {
      const m = this.sr.cc.symbolNodes.get(mId);
      return (
        m.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        m.name === "constructor"
      );
    });
    if (!constructorOverloadGroupId) {
      return null;
    }

    let elaboratedStructCache = null as Semantic.StructDef | null;
    for (const [_, cache] of this.sr.elaboratedStructDatatypes) {
      for (const entry of cache) {
        if (
          entry.result === this.sr.typeUseNodes.get(calledExprTypeUseId).type
        ) {
          assert(elaboratedStructCache === null);
          elaboratedStructCache = entry;
        }
      }
    }
    assert(elaboratedStructCache);

    // Elaborated once, before the choice: the generic arguments written at
    // the call take part in it.
    const constructorGenericArgs = constructorCalleeGenericArgs.map((g) =>
      this.expressionAsGenericArg(g)
    );
    const constructorId = this.FunctionOverloadChoose(
      constructorOverloadGroupId,
      decisiveArguments,
      callSourceloc,
      constructorGenericArgs,
      elaboratedStructCache
    );

    const collectedMethod = this.sr.cc.symbolNodes.get(constructorId);
    assert(collectedMethod.variant === Collect.ENode.FunctionSymbol);

    const parameterPackTypes = this.prepareParameterPackTypes(
      "constructor",
      collectedMethod.parameters,
      decisiveArguments,
      callSourceloc
    );

    const elaboratedMethodId = this.withContext(
      this.structMemberContext(elaboratedStructCache),
      () => {
        const signature = this.elaborateFunctionSignature(constructorId);
        const sig = this.sr.symbolNodes.get(signature);
        assert(sig.variant === Semantic.ENode.FunctionSignature);
        return this.elaborateFunctionSymbolWithGenerics(
          signature,
          constructorGenericArgs,
          callSourceloc,
          parameterPackTypes,
          {
            type: "method",
            thisExprType: makeTypeUse(
              this.sr,
              this.sr.typeUseNodes.get(calledExprTypeUseId).type,
              EDatatypeMutability.Mut,
              EStorageClass.Ref,
              callSourceloc
            )[1],
          }
        );
      }
    );
    assert(elaboratedMethodId);
    const elaboratedMethod = this.sr.symbolNodes.get(elaboratedMethodId);
    assert(elaboratedMethod.variant === Semantic.ENode.FunctionSymbol);

    const constructorFunctype = this.sr.typeDefNodes.get(elaboratedMethod.type);
    // A constructor that calls itself while it is still being elaborated
    // finds its own type still deferred: the same recursion every other
    // function call reports (H7023), not an internal error. A probe for an
    // implicit constructor conversion catches it and finds no conversion.
    if (constructorFunctype.variant === Semantic.ENode.DeferredFunctionDatatype) {
      throw new CompilerError(
        `Function ${calledExprType.name}.constructor() is not fully elaborated yet. If it is part of a recursive call chain, it requires a "fn foo(): T :: final" annotation and if required an explicit return type.` +
          (this.buildDeferredElaborationHint(elaboratedMethodId) ?? ""),
        callSourceloc,
        HazeErrorCode.FunctionNotFullyElaboratedYetIfItPart,
        this.buildElaborationPathFromCurrentContext()
      );
    }
    assert(constructorFunctype.variant === Semantic.ENode.FunctionDatatype);

    return {
      collectedMethod: collectedMethod,
      elaboratedMethodId: elaboratedMethodId,
      constructorFunctype: constructorFunctype,
    };
  }

  // Build a call to a struct's constructor, given a way to elaborate the calling arguments.
  elaborateStructConstructorCall(
    calledExprTypeUseId: Semantic.TypeUseId,
    calledExprType: Semantic.StructDatatypeDef,
    decisiveArguments: { index: number; exprId: Semantic.ExprId | null }[],
    constructorCalleeGenericArgs: Collect.ExprId[],
    elaborateCallingArguments: (
      parameterTypes: { optional: boolean; type: Semantic.TypeUseId }[]
    ) => Semantic.ExprId[],
    argumentSourcelocs: SourceLoc[],
    callSourceloc: SourceLoc,
    unsafe: boolean
  ): [Semantic.Expression, Semantic.ExprId] {
    const resolved = this.resolveStructConstructor(
      calledExprTypeUseId,
      calledExprType,
      decisiveArguments,
      constructorCalleeGenericArgs,
      callSourceloc
    );
    if (!resolved) {
      throw new CompilerError(
        `Struct ${calledExprType.name} is called, but it does not provide a constructor`,
        callSourceloc,
        HazeErrorCode.StructCalledButItDoesNotProvideConstructor
      );
    }
    const { elaboratedMethodId, constructorFunctype } = resolved;
    const elaboratedMethod = this.sr.symbolNodes.get(elaboratedMethodId);
    assert(elaboratedMethod.variant === Semantic.ENode.FunctionSymbol);

    const hasParameterPack = constructorFunctype.parameters.some((p) =>
      this.isParameterPackType(p.type)
    );

    const elaboratedArgs = elaborateCallingArguments(
      constructorFunctype.parameters
    );
    const preparedArgs = this.prepareCallArguments(
      elaboratedArgs,
      constructorFunctype.parameters,
      constructorFunctype.vararg,
      hasParameterPack,
      callSourceloc,
      elaboratedMethod,
      undefined
    );
    const finalArgs = this.convertCallArguments(
      preparedArgs,
      constructorFunctype.parameters,
      constructorFunctype.vararg,
      hasParameterPack,
      argumentSourcelocs,
      callSourceloc,
      unsafe
    );
    assert(this.inFunction);
    return this.sr.b.callExpr(
      this.sr.b.symbolValue(elaboratedMethodId, callSourceloc)[1],
      finalArgs,
      this.inFunction,
      callSourceloc
    );
  }

  /**
   * Are these two signatures both `operator as` producing different types?
   *
   * The only case in the language where a return type distinguishes two
   * otherwise identical signatures (§4.3).
   */
  private differByCastOperatorTarget(
    a: Semantic.FunctionSignature,
    b: Semantic.FunctionSignature
  ): boolean {
    const isCast = (sig: Semantic.FunctionSignature): boolean => {
      const original = this.sr.cc.symbolNodes.get(sig.originalFunction);
      return (
        original.variant === Collect.ENode.FunctionSymbol &&
        original.overloadedOperator === EOverloadedOperator.Cast
      );
    };
    if (!(isCast(a) && isCast(b))) {
      return false;
    }
    const returnOf = (sig: Semantic.FunctionSignature) =>
      sig.returnType === null
        ? null
        : this.sr.typeUseNodes.get(this.resolveAlias(sig.returnType)).type;
    const ra = returnOf(a);
    const rb = returnOf(b);
    return ra !== null && rb !== null && ra !== rb;
  }

  /**
   * The `operator as` of `structDef` whose return type is `targetTypeUseId`
   * (§4).
   *
   * An anonymous struct deliberately has no methods, so a named type cannot
   * become one -- and that is what makes `operator as` necessary rather than
   * merely convenient. `Vec2` keeps its identity and its methods, and gains
   * structural BEHAVIOUR by declaring a conversion out; a peer type declaring a
   * constructor taking the same shape completes the bridge. A value is nominal
   * while it is spelled `Vec2`, nominal while spelled `Point`, and structural
   * in between.
   *
   * Selection is by target type, never by ranking: a struct may declare several
   * `operator as` overloads distinguished by their return type, and two that
   * both fit is an error rather than a choice.
   */
  findCastOperator(
    structDef: Semantic.StructDatatypeDef,
    targetTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): Semantic.SymbolId | null {
    const wanted = this.resolveAlias(targetTypeUseId);
    const wantedType = this.sr.typeUseNodes.get(wanted).type;

    const matches: Semantic.SymbolId[] = [];
    for (const methodId of structDef.methods) {
      const method = this.sr.symbolNodes.get(methodId);
      if (
        method.variant !== Semantic.ENode.FunctionSymbol ||
        method.generics.length > 0
      ) {
        continue;
      }
      const original = this.sr.cc.symbolNodes.get(
        method.originalCollectedFunction
      );
      if (
        original.variant !== Collect.ENode.FunctionSymbol ||
        original.overloadedOperator !== EOverloadedOperator.Cast
      ) {
        continue;
      }
      const functype = this.sr.typeDefNodes.get(method.type);
      if (functype.variant !== Semantic.ENode.FunctionDatatype) {
        continue;
      }
      const returned = this.sr.typeUseNodes.get(
        this.resolveAlias(functype.returnType)
      );
      if (returned.type === wantedType) {
        matches.push(methodId);
      }
    }

    if (matches.length > 1) {
      throw new CompilerError(
        `'${structDef.name}' declares more than one 'operator as' producing ${Semantic.serializeTypeUse(this.sr, targetTypeUseId)}`,
        sourceloc,
        HazeErrorCode.AmbiguousCastOperator
      );
    }
    return matches[0] ?? null;
  }

  /**
   * May `sourceExprId` reach `targetTypeUseId` through its own `operator as`?
   *
   * Bounded exactly as the constructor half is, and by the same flag, so the
   * two compose into §4.1's chain -- at most one conversion out, one structural
   * bridge, one conversion in -- while neither can recur. Without that bound
   * implicit conversion becomes a graph search and the language becomes C++.
   */
  findCastOperatorFor(
    sourceExprId: Semantic.ExprId,
    targetTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): Semantic.SymbolId | null {
    if (this.disallowCastOperatorConversion || !this.inFunction) {
      return null;
    }
    const sourceUse = this.sr.typeUseNodes.get(
      this.resolveAlias(this.sr.exprNodes.get(sourceExprId).type)
    );
    const sourceDef = this.sr.typeDefNodes.get(sourceUse.type);
    if (
      sourceDef.variant !== Semantic.ENode.StructDatatype ||
      sourceDef.anonymous
    ) {
      return null;
    }
    // findCastOperator scans the struct's elaborated `.methods`, which holds an
    // `operator as` only once something elaborated it: without this the
    // conversion depended on elaboration order (an Arena from memory.hz did not
    // convert inside filesystem.hz, which is elaborated first).
    this.ensureOperatorOverloadsElaborated(
      this.resolveAlias(this.sr.exprNodes.get(sourceExprId).type),
      "__operator_cast",
      sourceloc
    );
    return this.findCastOperator(sourceDef, targetTypeUseId, sourceloc);
  }

  // Determines whether `sourceExprId` can be implicitly converted to the struct type
  // `targetTypeUseId` by calling one of the struct's constructors with the single value
  // (taking default parameter values into account). Generic constructors do not count.
  // Mirrors C++ implicit conversion via a non-explicit constructor.
  canImplicitlyConstructStructFrom(
    sourceExprId: Semantic.ExprId,
    targetTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): boolean {
    // Prevent chained user-defined conversions and infinite recursion.
    if (this.disallowImplicitConstructorConversion) {
      return false;
    }
    // Constructor calls require a surrounding function context.
    if (!this.inFunction) {
      return false;
    }

    const targetUseId = this.sr.e.resolveAlias(targetTypeUseId);
    const targetDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(targetUseId).type
    );
    if (targetDef.variant !== Semantic.ENode.StructDatatype) {
      return false;
    }

    const prev = this.disallowImplicitConstructorConversion;
    this.disallowImplicitConstructorConversion = true;
    try {
      const decisiveArguments = [{ index: 0, exprId: sourceExprId }];
      let resolved: ReturnType<typeof this.resolveStructConstructor>;
      try {
        resolved = this.resolveStructConstructor(
          targetUseId,
          targetDef,
          decisiveArguments,
          [],
          sourceloc
        );
      } catch (error) {
        if (error instanceof CompletionResult) {
          throw error;
        }
        // No constructor overload matched the given value.
        return false;
      }
      if (!resolved) {
        return false;
      }
      // Generic constructors do not count.
      if (resolved.collectedMethod.generics.length > 0) {
        return false;
      }

      const params = resolved.constructorFunctype.parameters;
      if (params.length === 0 || this.isParameterPackType(params[0].type)) {
        return false;
      }

      // The value must be convertible to the first parameter via a standard conversion
      // (the recursion guard above ensures this does not chain through another constructor).
      const canConvertFirst = Conversion.CanImplicitlyConvert(
        this.sr,
        sourceExprId,
        params[0].type,
        this.currentContext.constraints,
        sourceloc
      );
      if (!canConvertFirst.ok) {
        return false;
      }

      // All remaining parameters must be optional or have a default value.
      for (let i = 1; i < resolved.collectedMethod.parameters.length; i++) {
        const p = resolved.collectedMethod.parameters[i];
        if (p.kind === "param-pack") {
          continue;
        }
        if (!(p.optional || p.defaultParameterValue !== null)) {
          return false;
        }
      }

      return true;
    } finally {
      this.disallowImplicitConstructorConversion = prev;
    }
  }

  // Build the actual constructor call that materializes an implicit struct-constructor
  // conversion of `sourceExprId` to `targetTypeUseId`, e.g. rewriting `let a: Color = "#000"`
  // into `let a: Color = Color("#000")`.
  /**
   * Materialise `operator as` as what it is: an ordinary method call on the
   * source, whose result is then reconciled with the requested target type.
   *
   * The chain guard is set for the duration, so a conversion needed INSIDE the
   * operator's own call cannot reach for another user-defined conversion --
   * never two `operator as` in sequence (§4.1).
   */
  buildCastOperatorConversion(
    sourceExprId: Semantic.ExprId,
    castOperatorId: Semantic.SymbolId,
    targetTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): Semantic.ExprId {
    const prev = this.disallowCastOperatorConversion;
    this.disallowCastOperatorConversion = true;
    try {
      const method = this.sr.symbolNodes.get(castOperatorId);
      assert(method.variant === Semantic.ENode.FunctionSymbol);
      const functype = this.sr.typeDefNodes.get(method.type);
      assert(functype.variant === Semantic.ENode.FunctionDatatype);

      const sourceUse = this.sr.typeUseNodes.get(
        this.resolveAlias(this.sr.exprNodes.get(sourceExprId).type)
      );
      const receiverStorage =
        method.methodReceiverStorage === EStorageClass.Stackref
          ? EStorageClass.Stackref
          : EStorageClass.Ref;

      const [, calleeId] = this.sr.b.callableExpr(
        castOperatorId,
        {
          type: "method",
          thisExprType: makeTypeUse(
            this.sr,
            sourceUse.type,
            EDatatypeMutability.Mut,
            receiverStorage,
            sourceloc
          )[1],
        },
        { type: "method", thisExpr: sourceExprId },
        sourceloc
      );

      const callId = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ExprCallExpr,
        instanceIds: [Semantic.makeInstanceId(this.sr)],
        calledExpr: calleeId,
        arguments: [],
        type: functype.returnType,
        sourceloc: sourceloc,
        isTemporary: true,
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
      })[1];

      // The operator's declared return type may differ from the requested
      // target in mutability or storage; reconcile with the ordinary rules.
      return Conversion.MakeConversionOrThrow(
        this.sr,
        callId,
        targetTypeUseId,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Implicit,
        false
      );
    } finally {
      this.disallowCastOperatorConversion = prev;
    }
  }

  buildImplicitConstructorConversion(
    sourceExprId: Semantic.ExprId,
    targetTypeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc,
    unsafe: boolean
  ): Semantic.ExprId {
    const prev = this.disallowImplicitConstructorConversion;
    this.disallowImplicitConstructorConversion = true;
    try {
      const targetUseId = this.sr.e.resolveAlias(targetTypeUseId);
      const targetDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(targetUseId).type
      );
      assert(targetDef.variant === Semantic.ENode.StructDatatype);

      const decisiveArguments = [{ index: 0, exprId: sourceExprId }];
      const [, callId] = this.elaborateStructConstructorCall(
        targetUseId,
        targetDef,
        decisiveArguments,
        [],
        () => [sourceExprId],
        [sourceloc],
        sourceloc,
        unsafe
      );

      // The constructor returns the struct (possibly differing in mutability/inline-ness
      // from the requested target); reconcile it with the actual target type.
      return Conversion.MakeConversionOrThrow(
        this.sr,
        callId,
        targetTypeUseId,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Implicit,
        unsafe
      );
    } finally {
      this.disallowImplicitConstructorConversion = prev;
    }
  }

  unaryExpr(
    unaryExpr: Collect.UnaryExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    let [e, eId] = this.sr.e.expr(unaryExpr.expr, undefined);

    if (unaryExpr.operation === EUnaryOperation.Negate) {
      eId = this.unwrapReactiveOrComputedIfPossible(eId);
      e = this.sr.exprNodes.get(eId);

      const boolResult = Conversion.MakeConversion(
        this.sr,
        eId,
        this.sr.b.boolType(),
        this.currentContext.constraints,
        unaryExpr.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe
      );
      if (boolResult.ok) {
        return this.sr.b.unaryExpr(
          boolResult.expr,
          EUnaryOperation.Negate,
          this.sr.b.boolType(),
          unaryExpr.sourceloc
        );
      }
    }

    if (unaryExpr.operation === EUnaryOperation.Plus) {
      return [e, eId]; // Plus does nothing.
    }
    if (unaryExpr.operation === EUnaryOperation.Minus) {
      const resultType = Conversion.makeUnaryResultType(
        this.sr,
        e.type,
        unaryExpr.operation,
        unaryExpr.sourceloc
      );
      const resultTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(resultType).type
      );
      assert(resultTypeDef.variant === Semantic.ENode.PrimitiveDatatype);

      // Here we replace the unary minus (as in "-x") with a normal subtraction (as in "(0 - x)"), because it's clearer
      // and gives us free runtime overflow checking through the existing arithmetic traps
      if (
        resultTypeDef.primitive === EPrimitive.i8 ||
        resultTypeDef.primitive === EPrimitive.i16 ||
        resultTypeDef.primitive === EPrimitive.i32 ||
        resultTypeDef.primitive === EPrimitive.i64 ||
        resultTypeDef.primitive === EPrimitive.u8 ||
        resultTypeDef.primitive === EPrimitive.u16 ||
        resultTypeDef.primitive === EPrimitive.u32 ||
        resultTypeDef.primitive === EPrimitive.u64 ||
        resultTypeDef.primitive === EPrimitive.int ||
        resultTypeDef.primitive === EPrimitive.usize
      ) {
        // resultType
        return this.sr.b.binaryExpr(
          this.sr.b.literalValue(
            {
              type: resultTypeDef.primitive,
              unit: null,
              value: 0n,
            },
            unaryExpr.sourceloc
          )[1],
          EBinaryOperation.Subtract,
          eId,
          unaryExpr.sourceloc
        );
      }
      if (
        resultTypeDef.primitive === EPrimitive.f32 ||
        resultTypeDef.primitive === EPrimitive.f64 ||
        resultTypeDef.primitive === EPrimitive.real
      ) {
        return this.sr.b.binaryExpr(
          // resultType
          this.sr.b.literalValue(
            {
              type: resultTypeDef.primitive,
              unit: null,
              value: 0,
            },
            unaryExpr.sourceloc
          )[1],
          EBinaryOperation.Subtract,
          eId,
          unaryExpr.sourceloc
        );
      }
      assert(false);
    } else if (unaryExpr.operation === EUnaryOperation.Negate) {
      // Union negation
      const aUse = this.sr.typeUseNodes.get(e.type);
      const aDef = this.sr.typeDefNodes.get(aUse.type);
      if (aDef.variant === Semantic.ENode.TaggedUnionDatatype) {
        const okTag = aDef.members.find((m) => m.tag === "Ok");
        const errTag = aDef.members.find((m) => m.tag === "Err");
        if (okTag && errTag) {
          return this.sr.b.unionTagCheckTypeIs(eId, errTag.type);
        }
      }

      return this.sr.b.unaryExpr(
        eId,
        unaryExpr.operation,
        Conversion.makeUnaryResultType(
          this.sr,
          e.type,
          unaryExpr.operation,
          unaryExpr.sourceloc
        ),
        unaryExpr.sourceloc
      );
    } else {
      assert(false);
    }
  }

  literalExpr(literalExpr: Collect.LiteralExpr, inference: Semantic.Inference) {
    if (
      literalExpr.literal.type === EPrimitive.u8 ||
      literalExpr.literal.type === EPrimitive.u16 ||
      literalExpr.literal.type === EPrimitive.u32 ||
      literalExpr.literal.type === EPrimitive.u64 ||
      literalExpr.literal.type === EPrimitive.usize ||
      literalExpr.literal.type === EPrimitive.i8 ||
      literalExpr.literal.type === EPrimitive.i16 ||
      literalExpr.literal.type === EPrimitive.i32 ||
      literalExpr.literal.type === EPrimitive.i64 ||
      literalExpr.literal.type === EPrimitive.int
    ) {
      // Special case: u64/usize are the only types where literals of the entire range do not fit in the 'int' range.
      // Therefore is the casted type is that type, allow it. For other types it does not matter because the
      // int will later just be narrowed into the target and nobody knows.
      if (inference?.gonnaInstantiateStructWithType) {
        const typeUse = this.sr.typeUseNodes.get(
          inference.gonnaInstantiateStructWithType
        );
        const typeDef = this.sr.typeDefNodes.get(typeUse.type);
        if (
          typeDef.variant === Semantic.ENode.PrimitiveDatatype &&
          (typeDef.primitive === EPrimitive.u64 ||
            typeDef.primitive === EPrimitive.usize)
        ) {
          const [u64Min, u64Max] = Conversion.getIntegerMinMax(
            typeDef.primitive
          );
          if (
            literalExpr.literal.value >= u64Min &&
            literalExpr.literal.value <= u64Max
          ) {
            return this.sr.b.literalValue(
              {
                type: typeDef.primitive,
                unit: null,
                value: literalExpr.literal.value,
              },
              literalExpr.sourceloc
            );
          }

          throw new CompilerError(
            `Value ${literalExpr.literal.value} is out of range for literal type ${primitiveToString(
              typeDef.primitive
            )}`,
            literalExpr.sourceloc,
            HazeErrorCode.ValueOutRangeLiteralType
          );
        }
      }

      const [min, max] = Conversion.getIntegerMinMax(literalExpr.literal.type);
      // An unsuffixed literal above int's range that fits u64, with nothing
      // here to give it a type (an argument elaborated before its overload is
      // chosen): it is a u64, and the conversion to wherever it goes decides,
      // as for any other literal.
      if (
        literalExpr.literal.type === EPrimitive.int &&
        literalExpr.literal.value > max
      ) {
        const [, u64Max] = Conversion.getIntegerMinMax(EPrimitive.u64);
        if (literalExpr.literal.value <= u64Max) {
          return this.sr.b.literalValue(
            {
              type: EPrimitive.u64,
              unit: null,
              value: literalExpr.literal.value,
            },
            literalExpr.sourceloc
          );
        }
      }
      if (literalExpr.literal.value < min || literalExpr.literal.value > max) {
        throw new CompilerError(
          `Value ${literalExpr.literal.value} is out of range for literal type ${primitiveToString(
            literalExpr.literal.type
          )}`,
          literalExpr.sourceloc,
          HazeErrorCode.ValueOutRangeLiteralType2
        );
      }
    }

    if (
      (literalExpr.literal.type === EPrimitive.str ||
        literalExpr.literal.type === EPrimitive.cstr ||
        literalExpr.literal.type === EPrimitive.ccstr) &&
      literalExpr.literal.prefix === "b"
    ) {
      const bytes = new TextEncoder().encode(literalExpr.literal.value);

      if (bytes.length !== 1) {
        throw new CompilerError(
          `A b"..."-prefixed string defines a single-byte ASCII character and cannot encode a non-ASCII, multi-byte character.`,
          literalExpr.sourceloc,
          HazeErrorCode.BPrefixedStringDefinesSingleByteASCIICharacter
        );
      }

      return this.sr.b.literalValue(
        {
          type: EPrimitive.u8,
          unit: null,
          value: BigInt(bytes[0]),
        },
        literalExpr.sourceloc
      );
    }

    return this.sr.b.literalValue(literalExpr.literal, literalExpr.sourceloc);
  }

  fstring(fstring: Collect.FStringExpr) {
    const knownFragments: {
      knownString: string | null;
    }[] = [];

    const fragments = fstring.fragments.map((f) => {
      if (f.type === "text") {
        knownFragments.push({
          knownString: f.value,
        });
        return this.sr.b.literal(f.value, fstring.sourceloc)[1];
      }
      const e = this.expr(f.value, {});

      let knownString: string | null = null;
      const result = evalCT(this.sr, e[1]);
      if (result !== null) {
        if (result.kind === "string") {
          knownString = result.value;
        } else if (result.kind === "int") {
          knownString = result.value.toString();
        } else if (result.kind === "float") {
          knownString = result.value.toString();
        } else if (result.kind === "bool") {
          knownString = result.value ? "true" : "false";
        }
      }

      knownFragments.push({
        knownString: knownString,
      });
      return e[1];
    });

    const allocator = fstring.allocator
      ? this.expr(fstring.allocator, {})[1]
      : null;
    if (allocator) {
      this.sr.e.assertExprAllocatorType(allocator, fstring.sourceloc);
    }

    // Compile time optimization: If all values are well known at compile time, skip formatting entirely and
    // produce a compile-time string constant, which is both faster, and allows f-strings to be used for
    // compile-time string concatentation such as for static_assert.
    if (knownFragments.every((f) => f.knownString)) {
      // Now build a compile-time string
      const result = knownFragments.map((f) => f.knownString!).join("");
      return this.sr.b.literal(result, fstring.sourceloc);
    }

    return this.sr.b.callStringFormatFunc(
      fragments,
      allocator,
      fstring.sourceloc
    );
  }

  // Compares two ALREADY-ELABORATED operands, and is the single place equality
  // and ordering are decided. Split out of elaborateBinaryExpr (which works off
  // the Collect AST) so that autogenerated structural comparison can re-enter
  // it once per member: that re-entry is exactly what makes the recursion
  // honour a member type's own operator==/operator!= instead of blindly
  // comparing that member's fields. See Conversion.typeSupportsComparison for
  // which types get a comparison at all.
  // Builds the autogenerated comparison for one pair of operands, or returns
  // null when the type is not one the compiler generates comparisons for (in
  // which case the caller falls through to the primitive/union paths, and
  // ultimately to "no safe comparison is available").
  //
  // The expansion is a plain conjunction of member comparisons, each built by
  // re-entering compareElaboratedExprs. That is deliberate rather than emitting
  // a memcmp or a hand-rolled C helper: every member is then compared the way
  // THAT member's type says it should be -- a str by contents, a nested struct
  // by its own operator if it declares one, an enum by value -- and padding
  // bytes can never affect the result.
  //
  // `!=` is the negation of `==` rather than a separate walk, so the two can
  // never disagree.
  expandStructuralComparison(
    leftId: Semantic.ExprId,
    rightId: Semantic.ExprId,
    operation: EBinaryOperation,
    sourceloc: SourceLoc,
    inference?: { unsafe?: boolean }
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const left = this.sr.exprNodes.get(leftId);
    const right = this.sr.exprNodes.get(rightId);
    const leftUse = this.sr.typeUseNodes.get(this.resolveAlias(left.type));
    const rightUse = this.sr.typeUseNodes.get(this.resolveAlias(right.type));
    if (leftUse.type !== rightUse.type) {
      return null;
    }
    if (!Conversion.typeSupportsAutogeneratedComparison(this.sr, left.type)) {
      return null;
    }

    const def = this.sr.typeDefNodes.get(leftUse.type);

    // A fixed array is compared element by element, fully unrolled -- its
    // length is part of its type, so there is nothing runtime about the walk.
    // (A DYNAMIC array is not comparable at all; see typeSupportsComparison.)
    if (def.variant === Semantic.ENode.FixedArrayDatatype) {
      const count = Number(def.length);
      if (count === 0) {
        return this.sr.b.literal(
          operation === EBinaryOperation.Equal,
          sourceloc
        );
      }
      const elements: Semantic.ExprId[] = [];
      for (let i = 0; i < count; i++) {
        const index = this.sr.b.literal(BigInt(i), sourceloc)[1];
        const l = this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.ArraySubscriptExpr,
          instanceIds: [],
          expr: leftId,
          indices: [index],
          type: def.datatype,
          isTemporary: true,
          flow: left.flow,
          writes: left.writes,
          sourceloc: sourceloc,
        })[1];
        const r = this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.ArraySubscriptExpr,
          instanceIds: [],
          expr: rightId,
          indices: [index],
          type: def.datatype,
          isTemporary: true,
          flow: right.flow,
          writes: right.writes,
          sourceloc: sourceloc,
        })[1];
        elements.push(
          this.compareElaboratedExprs(
            l,
            r,
            EBinaryOperation.Equal,
            sourceloc,
            inference
          )[1]
        );
      }
      const allEqual = this.sr.b.binaryAnd(elements, sourceloc);
      if (operation === EBinaryOperation.Equal) {
        return allEqual;
      }
      return this.sr.b.unaryExpr(
        allEqual[1],
        EUnaryOperation.Negate,
        this.sr.b.boolType(),
        sourceloc
      );
    }

    // A tuple is compared element by element, like a struct member by
    // member; `()` has one value, so it always equals itself.
    if (def.variant === Semantic.ENode.TupleDatatype) {
      if (def.elements.length === 0) {
        return this.sr.b.literal(
          operation === EBinaryOperation.Equal,
          sourceloc
        );
      }
      const parts = def.elements.map((elementType, i) => {
        const l = this.sr.b.memberAccessRaw(
          leftId,
          Semantic.tupleElementName(i),
          elementType,
          true,
          sourceloc
        )[1];
        const r = this.sr.b.memberAccessRaw(
          rightId,
          Semantic.tupleElementName(i),
          elementType,
          true,
          sourceloc
        )[1];
        return this.compareElaboratedExprs(
          l,
          r,
          EBinaryOperation.Equal,
          sourceloc,
          inference
        )[1];
      });
      const allEqual = this.sr.b.binaryAnd(parts, sourceloc);
      if (operation === EBinaryOperation.Equal) {
        return allEqual;
      }
      return this.sr.b.unaryExpr(
        allEqual[1],
        EUnaryOperation.Negate,
        this.sr.b.boolType(),
        sourceloc
      );
    }

    if (def.variant !== Semantic.ENode.StructDatatype) {
      return null;
    }

    // A struct with no members has exactly one possible value, so every
    // instance equals every other. Folding an empty conjunction would be
    // ill-formed, so this is answered directly.
    if (def.members.length === 0) {
      return this.sr.b.literal(operation === EBinaryOperation.Equal, sourceloc);
    }

    const parts: Semantic.ExprId[] = [];
    for (const memberId of def.members) {
      const member = this.sr.symbolNodes.get(memberId);
      assert(
        member.variant === Semantic.ENode.VariableSymbol && member.type !== null
      );
      const l = this.sr.b.memberAccessRaw(
        leftId,
        member.name,
        member.type,
        true,
        sourceloc
      )[1];
      const r = this.sr.b.memberAccessRaw(
        rightId,
        member.name,
        member.type,
        true,
        sourceloc
      )[1];
      parts.push(
        this.compareElaboratedExprs(
          l,
          r,
          EBinaryOperation.Equal,
          sourceloc,
          inference
        )[1]
      );
    }

    const allEqual = this.sr.b.binaryAnd(parts, sourceloc);
    if (operation === EBinaryOperation.Equal) {
      return allEqual;
    }
    return this.sr.b.unaryExpr(
      allEqual[1],
      EUnaryOperation.Negate,
      this.sr.b.boolType(),
      sourceloc
    );
  }

  // The call `receiver.operator<op>(argument)` when the receiver's type is a
  // struct declaring that operator with an overload that takes the argument;
  // null when it declares none or none of its overloads takes the argument.
  overloadedOperatorCall(
    receiverId: Semantic.ExprId,
    argumentId: Semantic.ExprId,
    operation: EBinaryOperation,
    sourceloc: SourceLoc,
    inference?: { unsafe?: boolean }
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const receiver = this.sr.exprNodes.get(receiverId);
    const receiverTypeUse = this.sr.typeUseNodes.get(
      this.resolveAlias(receiver.type)
    );
    const receiverTypeDef = this.sr.typeDefNodes.get(receiverTypeUse.type);
    if (receiverTypeDef.variant !== Semantic.ENode.StructDatatype) {
      return null;
    }

    // Map binary operations to overloaded operators
    const operatorMap: Record<EBinaryOperation, EOverloadedOperator | null> = {
      [EBinaryOperation.Equal]: EOverloadedOperator.Equal,
      [EBinaryOperation.NotEqual]: EOverloadedOperator.NotEqual,
      [EBinaryOperation.LessThan]: EOverloadedOperator.LessThan,
      [EBinaryOperation.GreaterThan]: EOverloadedOperator.GreaterThan,
      [EBinaryOperation.LessEqual]: EOverloadedOperator.LessThanOrEqual,
      [EBinaryOperation.GreaterEqual]: EOverloadedOperator.GreaterThanOrEqual,
      [EBinaryOperation.Add]: EOverloadedOperator.Add,
      [EBinaryOperation.Subtract]: EOverloadedOperator.Sub,
      [EBinaryOperation.Multiply]: EOverloadedOperator.Mul,
      [EBinaryOperation.Divide]: EOverloadedOperator.Div,
      [EBinaryOperation.Modulo]: EOverloadedOperator.Mod,
      [EBinaryOperation.BitwiseOr]: null,
      [EBinaryOperation.BoolAnd]: null,
      [EBinaryOperation.BoolOr]: null,
      [EBinaryOperation.NullishCoalesce]: null,
    };
    const overloadedOp = operatorMap[operation];
    if (overloadedOp === null) {
      return null;
    }

    const original = this.sr.cc.typeDefNodes.get(
      receiverTypeDef.originalCollectedDefinition
    );
    assert(original.variant === Collect.ENode.StructTypeDef);
    const structScope = this.sr.cc.scopeNodes.get(original.lexicalScope);
    assert(structScope.variant === Collect.ENode.StructLexicalScope);

    const overloadGroupId = [...structScope.symbols].find((mId) => {
      const m = this.sr.cc.symbolNodes.get(mId);
      return (
        m.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        m.overloadedOperator === overloadedOp
      );
    });
    if (!overloadGroupId) {
      return null;
    }

    let elaboratedStructCache = null as Semantic.StructDef | null;
    for (const [_, cache] of this.sr.elaboratedStructDatatypes) {
      for (const entry of cache) {
        if (entry.result === receiverTypeUse.type) {
          elaboratedStructCache = entry;
        }
      }
    }
    assert(elaboratedStructCache);

    const thisExprType = () =>
      makeTypeUse(
        this.sr,
        receiverTypeUse.type,
        EDatatypeMutability.Mut,
        EStorageClass.Ref,
        sourceloc
      )[1];

    // An operator whose overloads cannot take the argument is not an
    // operator for this comparison: that is an answer, not an error. Errors
    // inside the chosen operator's own signature still surface.
    let operatorId: Collect.SymbolId;
    try {
      operatorId = this.FunctionOverloadChoose(
        overloadGroupId,
        [{ index: 0, exprId: argumentId }],
        sourceloc,
        [],
        elaboratedStructCache
      );
    } catch (e) {
      if (e instanceof CompilerError) {
        return null;
      }
      throw e;
    }
    const collectedMethod = this.sr.cc.symbolNodes.get(operatorId);
    assert(collectedMethod.variant === Collect.ENode.FunctionSymbol);

    const parameterPackTypes = this.prepareParameterPackTypes(
      collectedMethod.name,
      collectedMethod.parameters,
      undefined,
      sourceloc
    );
    const elaboratedMethodId = this.withContext(
      this.structMemberContext(elaboratedStructCache),
      () =>
        this.elaborateFunctionSymbolWithGenerics(
          this.elaborateFunctionSignature(operatorId),
          [],
          sourceloc,
          parameterPackTypes,
          { type: "method", thisExprType: thisExprType() }
        )
    );
    assert(elaboratedMethodId);
    const elaboratedMethod = this.sr.symbolNodes.get(elaboratedMethodId);
    assert(elaboratedMethod.variant === Semantic.ENode.FunctionSymbol);
    const operatorFunctype = this.sr.typeDefNodes.get(elaboratedMethod.type);
    assert(operatorFunctype.variant === Semantic.ENode.FunctionDatatype);

    // A single overload is chosen without looking at the argument, so the
    // argument may still not convert to its parameter.
    const convertedArgument = Conversion.MakeConversion(
      this.sr,
      argumentId,
      operatorFunctype.parameters[0].type,
      this.currentContext.constraints,
      sourceloc,
      Conversion.Mode.Implicit,
      inference?.unsafe ?? false
    );
    if (!convertedArgument.ok) {
      return null;
    }

    // Create a callable expression that wraps the method with the this pointer
    const callableExpr = this.sr.b.callableExpr(
      elaboratedMethodId,
      { type: "method", thisExprType: thisExprType() },
      { type: "method", thisExpr: receiverId },
      sourceloc
    )[1];

    assert(this.inFunction);
    return this.sr.b.callExpr(
      callableExpr,
      [convertedArgument.expr],
      this.inFunction,
      sourceloc
    );
  }

  compareElaboratedExprs(
    leftId: Semantic.ExprId,
    rightId: Semantic.ExprId,
    operation: EBinaryOperation,
    sourceloc: SourceLoc,
    inference?: { unsafe?: boolean }
  ): [Semantic.Expression, Semantic.ExprId] {
    const left = this.sr.exprNodes.get(leftId);
    const _right2 = this.sr.exprNodes.get(rightId);

    // A declared operator decides. `==` and `!=` are symmetric: the left
    // operand's operator when it takes the right operand, else the right
    // operand's with the sides swapped (so `text == s` works like
    // `s == text`). When two different types both offer one, neither may
    // silently win. Everything else keeps its order: `a < b` and `b < a` ask
    // different questions.
    const viaLeft = this.overloadedOperatorCall(
      leftId,
      rightId,
      operation,
      sourceloc,
      inference
    );
    const symmetric =
      operation === EBinaryOperation.Equal ||
      operation === EBinaryOperation.NotEqual;
    const sameType =
      this.sr.typeUseNodes.get(this.resolveAlias(left.type)).type ===
      this.sr.typeUseNodes.get(this.resolveAlias(_right2.type)).type;
    const viaRight =
      symmetric && !sameType
        ? this.overloadedOperatorCall(
            rightId,
            leftId,
            operation,
            sourceloc,
            inference
          )
        : null;
    if (viaLeft && viaRight) {
      throw new CompilerError(
        `Both '${Semantic.serializeTypeUse(this.sr, left.type)}' and '${Semantic.serializeTypeUse(this.sr, _right2.type)}' declare an operator for this comparison; it is ambiguous which one decides`,
        sourceloc,
        HazeErrorCode.ComparisonOperatorOnBothOperands
      );
    }
    if (viaLeft) {
      return viaLeft;
    }
    if (viaRight) {
      return viaRight;
    }

    // No user-defined operator on the left type. If this is a type the
    // compiler is allowed to generate a comparison for, expand it right here,
    // member by member, and recurse through compareElaboratedExprs for each
    // pair -- so a member whose own type declares operator== uses it, and a
    // member that is itself a plain struct expands again.
    if (
      operation === EBinaryOperation.Equal ||
      operation === EBinaryOperation.NotEqual
    ) {
      const expanded = this.expandStructuralComparison(
        leftId,
        rightId,
        operation,
        sourceloc,
        inference
      );
      if (expanded) {
        return expanded;
      }
    }

    // Fall through to default comparison behavior
    const resolvedLeftTypeUseId = this.resolveAlias(left.type);
    const resolvedLeftTypeUse = this.sr.typeUseNodes.get(resolvedLeftTypeUseId);
    const resolvedRightTypeUseId = this.resolveAlias(_right2.type);
    const resolvedRightTypeUse = this.sr.typeUseNodes.get(
      resolvedRightTypeUseId
    );
    const leftTypeId = resolvedLeftTypeUse.type;
    const rightTypeId = resolvedRightTypeUse.type;
    const leftType = this.sr.typeDefNodes.get(leftTypeId);
    const rightType = this.sr.typeDefNodes.get(rightTypeId);
    const leftIsFloat = Conversion.isFloat(this.sr, leftTypeId);
    const rightIsFloat = Conversion.isFloat(this.sr, rightTypeId);
    const leftIsInteger = Conversion.isIntegerById(this.sr, leftTypeId);
    const rightIsInteger = Conversion.isIntegerById(this.sr, rightTypeId);

    if (leftIsFloat && rightIsInteger) {
      const targetTypeUseId = makeTypeUse(
        this.sr,
        leftTypeId,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1];
      rightId = Conversion.MakeConversionOrThrow(
        this.sr,
        rightId,
        targetTypeUseId,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Explicit,
        inference?.unsafe ?? false
      );
    } else if (rightIsFloat && leftIsInteger) {
      const targetTypeUseId = makeTypeUse(
        this.sr,
        rightTypeId,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1];
      leftId = Conversion.MakeConversionOrThrow(
        this.sr,
        leftId,
        targetTypeUseId,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Explicit,
        inference?.unsafe ?? false
      );
    }

    if (
      operation === EBinaryOperation.Equal ||
      operation === EBinaryOperation.NotEqual
    ) {
      if (
        (leftType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          leftType.variant === Semantic.ENode.TaggedUnionDatatype) &&
        (rightType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          rightType.variant === Semantic.ENode.TaggedUnionDatatype)
      ) {
        const leftMembers = new Set(
          leftType.variant === Semantic.ENode.TaggedUnionDatatype
            ? leftType.members.map((m) => m.type)
            : leftType.members
        );
        const rightMembers = new Set(
          rightType.variant === Semantic.ENode.TaggedUnionDatatype
            ? rightType.members.map((m) => m.type)
            : rightType.members
        );

        if (leftMembers.difference(rightMembers).size !== 0) {
          throw new CompilerError(
            `Cannot compare unions of incompatible types '${Semantic.serializeTypeUseWithAliasAKA(this.sr, resolvedLeftTypeUseId)}' and '${Semantic.serializeTypeUseWithAliasAKA(this.sr, resolvedRightTypeUseId)}'`,
            sourceloc,
            HazeErrorCode.CannotCompareUnionsIncompatibleTypesAnd
          );
        }

        // let a: (int | null | none)
        // let b: (int | null | none)
        // a == b
        // turns into
        // ((a is int && b is int) && a == b) || ((a is null && b is null) && a == b) || ((a is none && b is none) && a == b)
        // and a != b into the negation of that whole expression: values of
        // different variants are unequal, so "the same variant with other
        // contents" alone is not what `!=` means.
        //
        // Each `a == b` is the variant's own comparison, built by re-entering
        // compareElaboratedExprs exactly as a struct member's is -- so a
        // struct variant uses its operator, or is expanded member by member.

        const members = leftMembers;
        const comparisons: Semantic.ExprId[] = [];
        for (const member of members) {
          // This is (a is int && b is int)
          const narrowingCondition = this.sr.b.binaryExpr(
            this.sr.b.unionTagCheckTypeIs(leftId, member)[1],
            EBinaryOperation.BoolAnd,
            this.sr.b.unionTagCheckTypeIs(rightId, member)[1],
            sourceloc
          )[1];

          const constraints = this.currentContext.constraints.clone();
          constraints.addAll(this.conditionFacts(narrowingCondition).whenTrue);

          // This is a == b, with both narrowed to the variant
          const actualCondition = this.compareElaboratedExprs(
            Conversion.MakeConversionOrThrow(
              this.sr,
              leftId,
              member,
              constraints,
              sourceloc,
              Conversion.Mode.Implicit,
              false
            ),
            Conversion.MakeConversionOrThrow(
              this.sr,
              rightId,
              member,
              constraints,
              sourceloc,
              Conversion.Mode.Implicit,
              false
            ),
            EBinaryOperation.Equal,
            sourceloc,
            inference
          )[1];

          // This is ((...) && a == b)
          comparisons.push(
            this.sr.b.binaryExpr(
              narrowingCondition,
              EBinaryOperation.BoolAnd,
              actualCondition,
              sourceloc
            )[1]
          );
        }

        // Now combine all of those using OR
        const equal = this.sr.b.binaryOr(comparisons, sourceloc);
        if (operation === EBinaryOperation.Equal) {
          return equal;
        }
        return this.sr.b.unaryExpr(
          equal[1],
          EUnaryOperation.Negate,
          this.sr.b.boolType(),
          sourceloc
        );
      }
    }

    return this.sr.b.binaryExpr(leftId, operation, rightId, sourceloc);
  }

  expr(
    exprId: Collect.ExprId,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const preElaborated = this.preElaboratedExprs.get(exprId);
    if (preElaborated) {
      return preElaborated;
    }

    const expr = this.sr.cc.exprNodes.get(exprId);

    // A postfix chain containing a `?.` is elaborated as a unit from its top.
    if (
      this.postfixObjectOf(expr) !== null &&
      this.spineHasOptionalChaining(exprId)
    ) {
      return this.elaborateOptionalChain(exprId, inference);
    }

    let result: Semantic.Expression;
    let resultId: Semantic.ExprId;

    switch (expr.variant) {
      case Collect.ENode.BinaryExpr:
        [result, resultId] = this.binaryExpr(expr, inference);
        break;

      case Collect.ENode.ExprCallExpr:
        return this.callExpr(expr, inference);

      // Spreads are consumed by callExpr() before the arguments are
      // elaborated; reaching one here means it sits somewhere else.
      case Collect.ENode.SpreadExpr:
        throw new CompilerError(
          "'...' spread is only allowed inside a call argument list",
          expr.sourceloc,
          HazeErrorCode.SpreadNotAllowedHere
        );

      case Collect.ENode.UnaryExpr:
        return this.unaryExpr(expr, inference);

      case Collect.ENode.LiteralExpr:
        return this.literalExpr(expr, inference);

      case Collect.ENode.FStringExpr:
        return this.fstring(expr);

      case Collect.ENode.AggregateLiteralExpr:
        return this.structInstantiation(expr, inference);

      case Collect.ENode.SymbolValueExpr:
        return this.symbolValue(expr, inference);

      case Collect.ENode.ExplicitSymbolValueExpr: {
        return this.explicitSymbolValue(
          expr.symbol,
          expr.genericArgs ?? [],
          inference,
          null,
          expr.sourceloc
        );
      }

      case Collect.ENode.MemberAccessExpr:
        return this.memberAccess(expr, inference);

      case Collect.ENode.OptionalChainingMemberAccessExpr:
        return this.optionalChainingMemberAccess(expr, inference);

      case Collect.ENode.ComptimeMemberAccessExpr:
        return this.comptimeMemberAccess(expr, inference);

      case Collect.ENode.ExprAssignmentExpr:
        return this.assignmentExpr(expr, inference);

      case Collect.ENode.PreIncrExpr:
        return this.preIncrExpr(expr, inference);

      case Collect.ENode.PostIncrExpr:
        return this.postIncrExpr(expr, inference);

      case Collect.ENode.ExplicitCastExpr:
        return this.explicitCastExpr(expr, inference);

      case Collect.ENode.ParenthesisExpr:
        return this.parenthesisExpr(expr, inference);

      case Collect.ENode.TupleLiteralExpr:
        return this.tupleLiteral(expr, inference);

      case Collect.ENode.TupleTypeDefinitionExpr:
        return this.sr.b.datatypeUseAsValue(
          this.elaborateDatatype(exprId),
          expr.sourceloc
        );

      case Collect.ENode.BlockScopeExpr:
        return this.blockScopeExpr(expr, inference);

      case Collect.ENode.TypeLiteralExpr:
        return this.typeLiteral(expr);

      case Collect.ENode.TypeOfExpr: {
        return this.sr.b.datatypeUseAsValue(
          this.elaborateDatatype(exprId),
          expr.sourceloc
        );
      }

      case Collect.ENode.ArraySubscriptExpr:
        return this.arraySubscript(expr);

      case Collect.ENode.ExprIsTypeExpr:
        return this.exprIsType(expr, inference);

      case Collect.ENode.ErrorPropagationExpr:
        return this.errorPropagationExpr(expr, inference);

      case Collect.ENode.AttemptExpr:
        return this.attemptExpr(expr, inference);

      case Collect.ENode.TernaryExpr:
        return this.ternaryExpr(expr, inference);

      case Collect.ENode.CallableExpr:
        return this.callableExpr(expr, inference);

      case Collect.ENode.TypeModifierExpr:
        return this.sr.b.datatypeUseAsValue(
          this.elaborateDatatype(exprId),
          expr.sourceloc
        );

      case Collect.ENode.CallableTypeDefinitionExpr:
        return this.sr.b.datatypeUseAsValue(
          this.elaborateDatatype(exprId),
          expr.sourceloc
        );

      case Collect.ENode.DynamicArrayTypeDefinitionExpr: {
        return this.sr.b.datatypeUseAsValue(
          this.elaborateDatatype(exprId),
          expr.sourceloc
        );
      }

      default:
        assert(false, "All cases handled: " + Collect.ENode[expr.variant]);
    }

    return [result, resultId];
  }

  /**
   * Check every `from m import a;` names something `m` actually has (§2.2).
   *
   * An alias is only a name bound to a member access, so a bad import creates
   * a perfectly valid alias that simply fails when used -- and an unused one
   * would never be noticed at all. §D7 makes this eager: the build fails even
   * if nothing touches the import, and the message names both the symbol and
   * the module rather than reporting an unresolvable name somewhere else.
   */
  verifySymbolImports(): void {
    for (const pending of this.sr.cc.symbolImportsToVerify) {
      // A name the importing module also declares itself. The two land in
      // different scopes -- a `from` import goes into file scope, while a
      // top-level declaration goes into the module's namespace, which is
      // *inside* it -- so the declaration silently wins and the import is dead.
      // Different scopes, but the same problem §1.5 is about: one name, two
      // bindings, and nothing said so.
      const shadowing = this.findInOwnModuleNamespace(pending.boundName);
      if (shadowing !== null) {
        throw new CompilerError(
          `Symbol '${pending.boundName}' was already declared in this scope. Previous definition: ${
            (shadowing.sourceloc && formatSourceLoc(shadowing.sourceloc)) || ""
          }`,
          pending.sourceloc,
          HazeErrorCode.SymbolWasAlreadyDeclaredThisScopePreviousDefinition
        );
      }

      if (this.moduleHasImportedSymbol(pending.aliasTypeDef)) {
        continue;
      }
      throw new CompilerError(
        `Module '${pending.moduleName}' has no exported symbol named '${pending.symbolName}'`,
        pending.sourceloc,
        HazeErrorCode.ImportedSymbolNotFound
      );
    }
  }

  /**
   * Does the imported module actually have the member this import names?
   *
   * ONE HOP, deliberately, and not `resolveAliasTarget`. That walker answers a
   * different question -- which half of the elaborator an alias runs through --
   * and folds every outcome it cannot hand to the symbol half into
   * `{kind: "type"}`: an unresolvable name and a perfectly good
   * `type Either = Point | Tag;` are the same value to it, because both simply
   * mean "elaborate this as a type". Reading that back as "no such symbol"
   * rejected every import of an alias to a type EXPRESSION -- a union, an
   * array, a callable -- and, for an alias chain, blamed the importer for a
   * dangling re-export inside the exporting module.
   *
   * What §D7 asks is narrower and has an exact answer: does `m` have a member
   * named `a`? That is the first hop of the member access this import was
   * desugared into (see the SymbolImport case in SymbolCollection), and
   * nothing deeper. Whatever the member turns out to be -- a type, a union
   * alias, an overload group, another module's re-export, or something that
   * does not resolve two hops further along -- is somebody else's diagnostic,
   * raised where it is used and in terms the programmer can act on.
   */
  private moduleHasImportedSymbol(aliasTypeDefId: Collect.TypeDefId): boolean {
    const typedef = this.sr.cc.typeDefNodes.get(aliasTypeDefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    const access = this.sr.cc.exprNodes.get(typedef.target);
    assert(access.variant === Collect.ENode.MemberAccessExpr);

    const scope =
      typedef.genericScope === (-1 as Collect.ScopeId)
        ? typedef.inScope
        : typedef.genericScope;
    const parent = this.resolveAliasTargetExpr(access.expr, scope, new Set());

    // The module namespace is generated from a declared dependency, so failing
    // to find it is not this diagnostic's business -- say nothing rather than
    // blame the import for it.
    if (parent.kind !== "symbol") {
      return true;
    }
    const parentSymbol = this.sr.cc.symbolNodes.get(parent.symbolId);
    if (parentSymbol.variant !== Collect.ENode.TypeDefSymbol) {
      return true;
    }
    const parentDef = this.sr.cc.typeDefNodes.get(parentSymbol.typeDef);
    if (parentDef.variant !== Collect.ENode.NamespaceTypeDef) {
      return true;
    }

    return (
      this.lookupInNamespaceDirectly(
        parentDef.sharedInstance,
        access.memberName
      ) !== null
    );
  }

  /**
   * A symbol of this module's own generated namespace, by name.
   *
   * Only this module's: a name that merely exists in some dependency is not a
   * collision, and neither is one in the stdlib.
   */
  private findInOwnModuleNamespace(
    name: string
  ): { sourceloc: SourceLoc } | null {
    for (const typeDef of this.sr.cc.typeDefNodes.getAll()) {
      if (
        typeDef.variant !== Collect.ENode.NamespaceTypeDef ||
        !typeDef.isModuleNamespace ||
        typeDef.moduleName !== this.sr.cc.config.name
      ) {
        continue;
      }
      const found = this.lookupInNamespaceDirectly(
        typeDef.sharedInstance,
        name
      );
      if (found !== null) {
        const symbol = this.sr.cc.symbolNodes.get(found);
        if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
          for (const overloadId of symbol.overloads) {
            const overload = this.sr.cc.symbolNodes.get(overloadId);
            assert(overload.variant === Collect.ENode.FunctionSymbol);
            return { sourceloc: overload.sourceloc };
          }
          return { sourceloc: null };
        }
        if (symbol.variant === Collect.ENode.CInjectDirective) {
          continue;
        }
        return { sourceloc: symbol.sourceloc };
      }
    }
    return null;
  }

  topLevelScope(scopeId: Collect.ScopeId) {
    const scope = this.sr.cc.scopeNodes.get(scopeId);
    switch (scope.variant) {
      case Collect.ENode.UnitScope:
      case Collect.ENode.ModuleScope: {
        for (const symbolId of scope.symbols) {
          this.topLevelSymbol(symbolId);
        }
        for (const symbolId of scope.scopes) {
          this.topLevelScope(symbolId);
        }
        break;
      }

      case Collect.ENode.FileScope: {
        for (const symbolId of scope.symbols) {
          this.topLevelSymbol(symbolId);
        }
        break;
      }

      default:
        assert(false, (scope as any).variant.toString());
    }
  }

  /**
   * The namespace itself: its type, under its parent's. Elaborates none of its
   * members. Everything that only needs the namespace to exist (a parent of a
   * function, struct, enum or namespace; a name that resolves to it) uses
   * this, so reaching a namespace never elaborates unrelated bodies in the
   * middle of another elaboration. A member is elaborated when it is used
   * (lookup elaborates the symbol it finds) and, for the build, when the
   * top-level driver reaches the namespace (elaborateNamespaceMembers).
   */
  namespaceIdentity(namespaceId: Collect.TypeDefId): Semantic.TypeDefId {
    const namespace = this.sr.cc.typeDefNodes.get(namespaceId);
    assert(namespace.variant === Collect.ENode.NamespaceTypeDef);

    const cached = this.namespaceCacheEntry(namespace.sharedInstance);
    if (cached) {
      return cached.result;
    }

    let parentNamespace = null as Semantic.TypeDefId | null;
    const parentScope = this.sr.cc.scopeNodes.get(namespace.parentScope);
    if (parentScope.variant === Collect.ENode.NamespaceScope) {
      const namespaceSymbol = this.sr.cc.symbolNodes.get(
        parentScope.owningSymbol
      );
      assert(namespaceSymbol.variant === Collect.ENode.TypeDefSymbol);
      parentNamespace = this.namespaceIdentity(namespaceSymbol.typeDef);
    }

    const [, nsId] = this.sr.b.namespaceType(
      namespace.name,
      parentNamespace ? this.sr.b.typeDefSymbol(parentNamespace)[1] : null,
      namespaceId,
      namespace.export,
      namespace.isModuleNamespace,
      namespace.moduleName,
      namespace.moduleVersion,
      namespace.moduleId
    );
    this.sr.elaboratedNamespaceSymbols.push({
      originalSharedInstance: namespace.sharedInstance,
      substitutionContext: this.sr.e.currentContext,
      result: nsId,
      membersElaborated: false,
    });
    return nsId;
  }

  private namespaceCacheEntry(sharedInstance: Collect.NSSharedInstanceId) {
    for (const s of this.sr.elaboratedNamespaceSymbols) {
      if (s.originalSharedInstance === sharedInstance) {
        return s;
      }
    }
    return null;
  }

  /**
   * The namespace and every member of every block of it, once: the top-level
   * driver's step (preElaborateTypeDef). A member already elaborated through
   * a lookup is served from its cache. Marked before the loop, so a member
   * that reaches the namespace again finds it in progress and elaborates only
   * what it uses.
   */
  elaborateNamespaceMembers(namespaceId: Collect.TypeDefId): Semantic.TypeDefId {
    const namespace = this.sr.cc.typeDefNodes.get(namespaceId);
    assert(namespace.variant === Collect.ENode.NamespaceTypeDef);
    const sharedInstance = this.sr.cc.nsSharedInstances.get(
      namespace.sharedInstance
    );
    assert(sharedInstance.variant === Collect.ENode.NamespaceSharedInstance);

    const nsId = this.namespaceIdentity(namespaceId);
    const entry = this.namespaceCacheEntry(namespace.sharedInstance);
    assert(entry);
    if (entry.membersElaborated) {
      return nsId;
    }
    entry.membersElaborated = true;
    const ns = this.sr.typeDefNodes.get(nsId);
    assert(ns.variant === Semantic.ENode.NamespaceDatatype);

    for (const scopeId of sharedInstance.namespaceScopes) {
      const nsScope = this.sr.cc.scopeNodes.get(scopeId);
      assert(nsScope.variant === Collect.ENode.NamespaceScope);
      for (const symbolId of nsScope.symbols) {
        this.inDeclarationScope(scopeId, () => {
          const sym = this.sr.e.topLevelSymbol(symbolId);
          for (const s of sym) {
            ns.symbols.push(s);
          }
        });
      }
    }
    return nsId;
  }

  /**
   * Runs `elaborate` for a declaration in the scope it is declared in, never
   * in the context of whoever reached it: outside any function, without the
   * reacher's narrowing facts, with its own instance dependencies. Names in
   * a declaration (an enum's values, a global's type and initializer, a
   * namespace member) therefore resolve the same whether the top-level driver
   * gets there first or a lookup from another namespace does.
   */
  inDeclarationScope<T>(scopeId: Collect.ScopeId, elaborate: () => T): T {
    return this.withContext(
      {
        context: Semantic.isolateElaborationContext(this.currentContext, {
          currentScope: scopeId,
          genericsScope: scopeId,
          constraints: ConstraintSet.empty(),
          instanceDeps: {
            instanceDependsOn: new Map(),
            structMembersDependOn: new Map(),
            symbolDependsOn: new Map(),
          },
        }),
        inAttemptExpr: null,
        inFunction: null,
      },
      elaborate
    );
  }

  elaborateEnum(enumId: Collect.TypeDefId) {
    const enumValue = this.sr.cc.typeDefNodes.get(enumId);
    assert(enumValue.variant === Collect.ENode.EnumTypeDef);

    let parentNamespace = null as Semantic.SymbolId | null;
    const parentScope = this.sr.cc.scopeNodes.get(enumValue.parentScope);
    if (parentScope.variant === Collect.ENode.NamespaceScope) {
      const namespaceSymbol = this.sr.cc.symbolNodes.get(
        parentScope.owningSymbol
      );
      assert(namespaceSymbol.variant === Collect.ENode.TypeDefSymbol);
      const parentNamespaceId = this.namespaceIdentity(
        namespaceSymbol.typeDef
      );
      parentNamespace = this.sr.b.typeDefSymbol(parentNamespaceId)[1];
    } else if (parentScope.variant === Collect.ENode.StructLexicalScope) {
      const structSymbol = this.sr.cc.symbolNodes.get(parentScope.owningSymbol);
      assert(structSymbol.variant === Collect.ENode.TypeDefSymbol);
      const parentStructId = this.instantiateAndElaborateStructWithGenerics(
        structSymbol.typeDef,
        [],
        enumValue.sourceloc
      );
      parentNamespace = this.sr.b.typeDefSymbol(parentStructId)[1];
    }

    const found = getFromEnumDefCache(this.sr, enumId, {
      parentSymbol: parentNamespace,
    });
    if (found) {
      return found;
    }

    const [enumType, enumTypeId] = this.sr.b.addType<Semantic.EnumDatatypeDef>(
      this.sr,
      {
        variant: Semantic.ENode.EnumDatatype,
        concrete: true,
        extern: enumValue.extern,
        name: enumValue.name,
        noemit: enumValue.noemit,
        unscoped: enumValue.unscoped,
        bitflag: enumValue.bitflag,
        originalCollectedSymbol: enumId,
        parentSymbolId: parentNamespace,
        sourceloc: enumValue.sourceloc,
        export: enumValue.export,
        values: [],
        type: -1 as Semantic.TypeUseId,
      }
    );
    const [_, enumSymbolId] = this.sr.b.typeDefSymbol(enumTypeId);

    insertIntoEnumDefCache(this.sr, enumId, {
      substitutionContext: this.currentContext,
      parentSymbolId: parentNamespace,
      result: enumTypeId,
      resultAsTypeDefSymbol: enumSymbolId,
    });

    if (enumValue.export) {
      const parentScope = this.sr.cc.scopeNodes.get(enumValue.parentScope);
      if (parentScope.variant !== Collect.ENode.StructLexicalScope) {
        this.sr.exportedSymbols.add(enumSymbolId);
      }
    }

    const resolveEnumValueLiteral = (
      literal: LiteralValue,
      sourceloc: SourceLoc
    ): { kind: "int" | "str"; value: bigint | string } => {
      if (literal.type === EPrimitive.int) {
        return { kind: "int", value: literal.value };
      }

      if (
        literal.type === EPrimitive.str ||
        literal.type === EPrimitive.cstr ||
        literal.type === EPrimitive.ccstr
      ) {
        return { kind: "str", value: literal.value };
      }

      if (literal.type === "enum") {
        const referencedEnum = this.sr.typeDefNodes.get(literal.enumType);
        assert(referencedEnum.variant === Semantic.ENode.EnumDatatype);

        const referencedValue = referencedEnum.values.find(
          (v) => v.name === literal.valueName
        );
        if (!referencedValue) {
          throw new CompilerError(
            `Enum value '${literal.valueName}' does not exist in '${referencedEnum.name}'`,
            sourceloc,
            HazeErrorCode.EnumValueDoesNotExist
          );
        }

        const referencedExpr = this.sr.exprNodes.get(referencedValue.valueExpr);
        assert(referencedExpr.variant === Semantic.ENode.LiteralExpr);
        return resolveEnumValueLiteral(referencedExpr.literal, sourceloc);
      }

      throw new CompilerError(
        `Enum values can only be of type string or integer, not '${Semantic.serializeLiteralType(
          this.sr,
          literal
        )}'`,
        sourceloc,
        HazeErrorCode.EnumValuesCanOnlyBeTypeStringOr
      );
    };

    // A value names things from where the enum is declared, whoever reached it.
    const valueExpr = (exprId: Collect.ExprId) =>
      this.inDeclarationScope(
        enumValue.parentScope,
        () => this.expr(exprId, undefined)[1]
      );

    const getEnumType = () => {
      if (enumValue.values[0].value) {
        const [valueResult, _] = EvalCTFEOrFail(
          this.sr,
          valueExpr(enumValue.values[0].value),
          enumValue.values[0].sourceloc
        );
        assert(valueResult.variant === Semantic.ENode.LiteralExpr);

        const normalizedValue = resolveEnumValueLiteral(
          valueResult.literal,
          enumValue.values[0].sourceloc
        );

        if (normalizedValue.kind === "int") {
          return ["int", this.sr.b.intType()] as const;
        }
        if (normalizedValue.kind === "str") {
          return ["str", this.sr.b.strType()] as const;
        }
        assert(false);
      } else {
        return ["int", this.sr.b.intType()] as const;
      }
    };

    if (enumValue.values.length > 0) {
      const [enumDatatype, enumDatatypeId] = getEnumType();

      // Save type in enum so elaboration can immediately access it
      enumType.type = enumDatatypeId;

      if (enumDatatype === "int") {
        let nextValue = 0n;

        if (enumValue.bitflag) {
          nextValue = 1n;
        }

        const usedValues = new Set<bigint>();
        for (const value of enumValue.values) {
          if (value.value) {
            const [valueResult, _] = EvalCTFEOrFail(
              this.sr,
              valueExpr(value.value),
              value.sourceloc
            );
            assert(valueResult.variant === Semantic.ENode.LiteralExpr);

            const normalizedValue = resolveEnumValueLiteral(
              valueResult.literal,
              value.sourceloc
            );
            if (normalizedValue.kind !== "int") {
              throw new CompilerError(
                `This enum cannot have values with mixed datatypes '${Semantic.serializeTypeUse(
                  this.sr,
                  this.sr.b.strType()
                )}' and '${Semantic.serializeTypeUse(this.sr, enumDatatypeId)}'`,
                value.sourceloc,
                HazeErrorCode.ThisEnumCannotHaveValuesWithMixedDatatypes
              );
            }

            const normalizedIntValue = normalizedValue.value as bigint;

            if (
              enumValue.bitflag &&
              !isPowerOfTwo(normalizedIntValue) &&
              normalizedIntValue !== 0n
            ) {
              throw new CompilerError(
                "This value does not resolve to an integer that is a power of two/an integer with exactly one bit set",
                value.sourceloc,
                HazeErrorCode.ThisValueDoesNotResolveIntegerThatPower
              );
            }

            if (usedValues.has(normalizedIntValue)) {
              throw new CompilerError(
                `Multiple fields with value ${normalizedIntValue} not allowed`,
                value.sourceloc,
                HazeErrorCode.MultipleFieldsWithValueNotAllowed
              );
            }

            if (enumValue.bitflag) {
              nextValue = normalizedIntValue * 2n;
            } else {
              nextValue = normalizedIntValue + 1n;
            }

            enumType.values.push({
              name: value.name,
              type: enumDatatypeId,
              valueExpr: this.sr.b.literal(
                normalizedIntValue,
                value.sourceloc
              )[1],
              literalExpr: this.sr.b.literalValue(
                {
                  type: "enum",
                  enumType: enumTypeId,
                  valueName: value.name,
                },
                value.sourceloc
              )[1],
            });

            usedValues.add(normalizedIntValue);
          } else {
            if (enumValue.bitflag) {
              while (usedValues.has(nextValue)) {
                nextValue *= 2n;
              }
            } else {
              while (usedValues.has(nextValue)) {
                nextValue++;
              }
            }

            if (enumValue.bitflag) {
              assert(isPowerOfTwo(nextValue));
            }

            enumType.values.push({
              name: value.name,
              type: enumDatatypeId,
              valueExpr: this.sr.b.literal(nextValue, value.sourceloc)[1],
              literalExpr: this.sr.b.literalValue(
                {
                  type: "enum",
                  enumType: enumTypeId,
                  valueName: value.name,
                },
                value.sourceloc
              )[1],
            });

            if (usedValues.has(nextValue)) {
              throw new CompilerError(
                `Multiple fields with value ${nextValue} not allowed`,
                value.sourceloc,
                HazeErrorCode.MultipleFieldsWithValueNotAllowed2
              );
            }
            usedValues.add(nextValue);
          }
        }
      } else {
        if (enumValue.bitflag) {
          throw new CompilerError(
            "bitflag enums are required to have integer values",
            enumValue.sourceloc,
            HazeErrorCode.BitflagEnumsAreRequiredHaveIntegerValues
          );
        }

        const usedValues = new Set<string>();
        for (const value of enumValue.values) {
          if (value.value) {
            const [valueResult, _] = EvalCTFEOrFail(
              this.sr,
              valueExpr(value.value),
              value.sourceloc
            );
            assert(valueResult.variant === Semantic.ENode.LiteralExpr);

            const normalizedValue = resolveEnumValueLiteral(
              valueResult.literal,
              value.sourceloc
            );
            if (normalizedValue.kind !== "str") {
              throw new CompilerError(
                `This enum cannot have values with mixed datatypes '${Semantic.serializeTypeUse(
                  this.sr,
                  this.sr.b.intType()
                )}' and '${Semantic.serializeTypeUse(this.sr, enumDatatypeId)}'`,
                value.sourceloc,
                HazeErrorCode.ThisEnumCannotHaveValuesWithMixedDatatypes2
              );
            }

            const normalizedStrValue = normalizedValue.value as string;

            enumType.values.push({
              name: value.name,
              type: enumDatatypeId,
              valueExpr: this.sr.b.literal(
                normalizedStrValue,
                value.sourceloc
              )[1],
              literalExpr: this.sr.b.literalValue(
                {
                  type: "enum",
                  enumType: enumTypeId,
                  valueName: value.name,
                },
                value.sourceloc
              )[1],
            });

            if (usedValues.has(normalizedStrValue)) {
              throw new CompilerError(
                `Multiple fields with value "${normalizedStrValue}" not allowed`,
                value.sourceloc,
                HazeErrorCode.MultipleFieldsWithValueNotAllowed3
              );
            }
            usedValues.add(normalizedStrValue);
          } else {
            throw new CompilerError(
              "An enum with string values requires all values to be defined",
              value.sourceloc,
              HazeErrorCode.EnumWithStringValuesRequiresAllValuesBe
            );
          }
        }
      }
    } else {
      enumType.type = this.sr.b.intType();
      enumType.values.push({
        type: this.sr.b.intType(),
        name: `__HZ_DUMMY_ENUM_VALUE_${makeTempId()}`,
        literalExpr: this.sr.b.literal(0n, enumValue.sourceloc)[1],
        valueExpr: this.sr.b.literal(0n, enumValue.sourceloc)[1], // Not supposed to be accessed
      });
    }

    return enumTypeId;
  }

  // ── Optional chaining (`?.`) and nullish coalescing (`??`) ─────────────────
  //
  // Both follow TypeScript. A `?.` short-circuits the REST of its postfix
  // chain: in `a?.b.c()` a nullish `a` makes the whole expression yield the
  // nullish value `a` held (null stays null, none stays none), and `.c()` is
  // never evaluated. Parentheses end a chain: `(a?.b).c` accesses `.c` on the
  // `B | null` union and is an error, as in TypeScript.
  //
  // The AST nests postfix operations as ordinary expressions
  // (`Call(Member(OptMember(a, "b"), "c"))`), which is kept as is. The chain
  // is instead elaborated as a unit: the postfix spine is collected, and each
  // `?.` on it whose receiver can be nullish wraps the elaboration of all the
  // operations above it in the short-circuit block below. Operations above a
  // `?.` are elaborated through their normal elaborators, with the already
  // narrowed receiver handed in via preElaboratedExprs, so member lookup,
  // overload resolution, subscripts and reflection calls all behave exactly
  // as they do outside a chain.

  // Collect expressions whose semantic result is already known. expr()
  // consults this first; the chain elaborator uses it to hand a narrowed
  // receiver to the normal member/call/subscript elaborators.
  preElaboratedExprs: Map<
    Collect.ExprId,
    readonly [Semantic.Expression, Semantic.ExprId]
  > = new Map();

  // The operand a postfix node applies to, or null for non-postfix nodes.
  postfixObjectOf(expr: Collect.Expressions): Collect.ExprId | null {
    switch (expr.variant) {
      case Collect.ENode.MemberAccessExpr:
      case Collect.ENode.OptionalChainingMemberAccessExpr:
      case Collect.ENode.ArraySubscriptExpr:
        return expr.expr;
      case Collect.ENode.ExprCallExpr:
        return expr.calledExpr;
      default:
        return null;
    }
  }

  // Does a `?.` that still needs short-circuit handling lie on the postfix
  // spine of exprId? A `?.` whose receiver is pre-elaborated has already been
  // narrowed by the chain elaborator and behaves like a plain `.`.
  spineHasOptionalChaining(exprId: Collect.ExprId): boolean {
    let cur = exprId;
    for (;;) {
      const node = this.sr.cc.exprNodes.get(cur);
      const object = this.postfixObjectOf(node);
      if (object === null || this.preElaboratedExprs.has(object)) {
        return false;
      }
      if (node.variant === Collect.ENode.OptionalChainingMemberAccessExpr) {
        return true;
      }
      cur = object;
    }
  }

  withPreElaborated<T>(
    collectId: Collect.ExprId,
    value: readonly [Semantic.Expression, Semantic.ExprId],
    fn: () => T
  ): T {
    const previous = this.preElaboratedExprs.get(collectId);
    this.preElaboratedExprs.set(collectId, value);
    try {
      return fn();
    } finally {
      if (previous) {
        this.preElaboratedExprs.set(collectId, previous);
      } else {
        this.preElaboratedExprs.delete(collectId);
      }
    }
  }

  // Split a possibly-nullish union into its `null`/`none` members and the
  // rest. Returns null when the type is not a union containing `null` or
  // `none`, i.e. when a value of it can never be nullish.
  nullishPartsOf(typeUseId: Semantic.TypeUseId): {
    hasNull: boolean;
    hasNone: boolean;
    remaining: Semantic.TypeUseId[];
  } | null {
    const resolved = this.resolveAlias(typeUseId);
    const use = this.sr.typeUseNodes.get(resolved);
    const def = this.sr.typeDefNodes.get(use.type);
    // A bare `null` / `none` value is always nullish.
    if (resolved === this.sr.b.nullType()) {
      return { hasNull: true, hasNone: false, remaining: [] };
    }
    if (resolved === this.sr.b.noneType()) {
      return { hasNull: false, hasNone: true, remaining: [] };
    }
    let members: Semantic.TypeUseId[];
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      members = def.members;
    } else if (def.variant === Semantic.ENode.TaggedUnionDatatype) {
      members = def.members.map((m) => m.type);
    } else {
      return null;
    }
    const nullType = this.sr.b.nullType();
    const noneType = this.sr.b.noneType();
    const hasNull = members.some((m) => this.resolveAlias(m) === nullType);
    const hasNone = members.some((m) => this.resolveAlias(m) === noneType);
    if (!hasNull && !hasNone) {
      return null;
    }
    const remaining = members.filter((m) => {
      const r = this.resolveAlias(m);
      return r !== nullType && r !== noneType;
    });
    return { hasNull: hasNull, hasNone: hasNone, remaining: remaining };
  }

  // Entry point for the top of a postfix chain containing a `?.`.
  elaborateOptionalChain(
    topId: Collect.ExprId,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    // Collect the postfix spine, top first, down to the first non-postfix
    // (or already elaborated) node.
    const spine: Collect.ExprId[] = [];
    let cur = topId;
    for (;;) {
      const node = this.sr.cc.exprNodes.get(cur);
      const object = this.postfixObjectOf(node);
      if (object === null || this.preElaboratedExprs.has(object)) {
        break;
      }
      spine.push(cur);
      cur = object;
    }
    // Bottom first. Everything below the lowest `?.` is an ordinary
    // expression and is elaborated as one.
    spine.reverse();
    const lowest = spine.findIndex(
      (id) =>
        this.sr.cc.exprNodes.get(id).variant ===
        Collect.ENode.OptionalChainingMemberAccessExpr
    );
    assert(lowest !== -1, "spine has no optional chaining node");
    const ops = spine.slice(lowest);
    const baseId = this.postfixObjectOf(this.sr.cc.exprNodes.get(ops[0]))!;

    const base = this.expr(baseId, { unsafe: inference?.unsafe });
    return this.applyChainOps(ops, 0, base, inference);
  }

  // Apply ops[i..] to an already elaborated receiver.
  applyChainOps(
    ops: Collect.ExprId[],
    i: number,
    object: readonly [Semantic.Expression, Semantic.ExprId],
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    if (i >= ops.length) {
      return object;
    }
    const opId = ops[i];
    const op = this.sr.cc.exprNodes.get(opId);

    if (op.variant === Collect.ENode.OptionalChainingMemberAccessExpr) {
      // A reactive/computed receiver (e.g. `ShallowReactive<T | null>`) is
      // read first, exactly as a plain `.` would read it, so the `?.` sees
      // the value inside.
      const unwrappedId = this.unwrapReactiveOrComputedIfPossible(object[1]);
      if (unwrappedId !== object[1]) {
        object = [this.sr.exprNodes.get(unwrappedId), unwrappedId];
      }
      // A field accessed across a union with a different type per variant:
      // the rest of the chain runs on every variant's own field, and a
      // variant without the field yields `none`.
      const unionDispatch = this.unionFieldDispatches.get(object[1]);
      if (unionDispatch !== undefined) {
        return this.fuseUnionOptionalChain(
          unionDispatch,
          (value) => this.applyChainOps(ops, i, value, inference),
          op.sourceloc
        );
      }
      const parts = this.nullishPartsOf(object[0].type);
      if (parts !== null) {
        if (parts.remaining.length === 0) {
          throw new CompilerError(
            `Expression of type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, object[0].type)}' does not allow optional chaining, as it requires a union with a 'null' or 'none' variant and at least one other variant.`,
            op.sourceloc,
            HazeErrorCode.ExpressionTypeDoesNotAllowOptionalChainingAs3
          );
        }
        return this.shortCircuitChainStep(ops, i, object, parts, inference);
      }
      // The receiver can never be null or none: `?.` behaves like `.`.
    }

    // `recv.m(args)` / `recv?.m(args)` is one unit, so that the call's
    // overload resolution (which drives the member lookup) sees the member.
    const next =
      i + 1 < ops.length ? this.sr.cc.exprNodes.get(ops[i + 1]) : null;
    const isMemberNode =
      op.variant === Collect.ENode.MemberAccessExpr ||
      op.variant === Collect.ENode.OptionalChainingMemberAccessExpr;
    const isMethodCall =
      isMemberNode &&
      next !== null &&
      next.variant === Collect.ENode.ExprCallExpr &&
      next.calledExpr === opId;
    const unitTop = isMethodCall ? ops[i + 1] : opId;
    const consumed = isMethodCall ? 2 : 1;
    const isLast = i + consumed >= ops.length;

    const objectCollectId = this.postfixObjectOf(op)!;
    const result = this.withPreElaborated(objectCollectId, object, () =>
      this.expr(unitTop, isLast ? inference : { unsafe: inference?.unsafe })
    );
    return this.applyChainOps(ops, i + consumed, result, inference);
  }

  // One `?.` whose receiver can be nullish. Emits
  //
  //   do {
  //     let tmp = <receiver>;
  //     let result: <rest type> | null | none;
  //     if (tmp is not null && tmp is not none) { result = <ops[i..] on narrowed tmp>; }
  //     else if (tmp is none) { result = none; }
  //     else if (tmp is null) { result = null; }
  //     else { hzstd_unreachable(0); }  // C, see below
  //     result
  //   }
  //
  // where only the null/none variants the receiver actually has are checked
  // and added to the result type, so the chain yields exactly the nullish
  // value the receiver held.
  shortCircuitChainStep(
    ops: Collect.ExprId[],
    i: number,
    object: readonly [Semantic.Expression, Semantic.ExprId],
    parts: {
      hasNull: boolean;
      hasNone: boolean;
      remaining: Semantic.TypeUseId[];
    },
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const op = this.sr.cc.exprNodes.get(ops[i]);
    const sourceloc = op.sourceloc;
    const [receiver, receiverId] = object;

    const narrowedType = this.sr.b.untaggedUnionTypeUse(
      parts.remaining,
      sourceloc
    );

    const [tempVariable, tempVariableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: false,
      export: false,
      extern: EExternLanguage.None,
      memberOfStruct: null,
      mutability: EVariableMutability.Default,
      requiresHoisting: false,
      name: makeTempName(),
      sourceloc: sourceloc,
      parentSymbolId: null,
      // Resolved so that the tag checks below see the union itself, not an alias of it.
      type: this.resolveAlias(receiver.type),
      consumed: false,
      variableContext: EVariableContext.FunctionLocal,
    });

    const narrowingTypes: Semantic.TypeUseId[] = [];
    if (parts.hasNull) {
      narrowingTypes.push(this.sr.b.nullType());
    }
    if (parts.hasNone) {
      narrowingTypes.push(this.sr.b.noneType());
    }
    const [_, narrowingConditionId] = this.sr.b.unionTagCheckTypeIsNeitherOf(
      this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
      narrowingTypes
    );

    const constraints = this.currentContext.constraints.clone();
    constraints.addAll(this.sr.e.conditionFacts(narrowingConditionId).whenTrue);
    const narrowedValueId = Conversion.MakeConversionOrThrow(
      this.sr,
      this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
      narrowedType,
      constraints,
      sourceloc,
      Conversion.Mode.Implicit,
      false
    );
    const narrowedValue = this.sr.exprNodes.get(narrowedValueId);

    // The rest of the chain, applied to the narrowed receiver.
    const [rest, restId] = this.withAdditionalConstraints(constraints, () =>
      this.applyChainOps(ops, i, [narrowedValue, narrowedValueId], inference)
    );

    if (Conversion.isVoidById(this.sr, rest.type)) {
      // The chain produces no value (e.g. `a?.items.push(x)`): emit just
      // the guarded statement, no result variable.
      const blockScopeId = this.sr.b.blockScope(
        [
          this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.VariableStatement,
            name: tempVariable.name,
            comptime: false,
            sourceloc: sourceloc,
            value: receiverId,
            intrinsicTakeAddrOfValue: false,
            stackrefInit: null,
            variableSymbol: tempVariableId,
          })[1],
          this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.IfStatement,
            isLetBinding: false,
            condition: narrowingConditionId,
            elseIfs: [],
            sourceloc: sourceloc,
            thenBlock: this.sr.b.blockScope(
              [this.sr.b.exprStatement(restId)[1]],
              this.sr.b.noneExpr()[1],
              sourceloc
            )[1],
          })[1],
        ],
        this.sr.b.noneExpr()[1],
        sourceloc
      )[1];
      return this.sr.b.blockScopeExpr(
        blockScopeId,
        Semantic.FlowResult.fallthrough()
          .withAll(receiver.flow)
          .withAll(rest.flow),
        Semantic.WriteResult.empty()
          .withAll(receiver.writes)
          .withAll(rest.writes)
      );
    }

    const resultMembers = [rest.type];
    if (parts.hasNull) {
      resultMembers.push(this.sr.b.nullType());
    }
    if (parts.hasNone) {
      resultMembers.push(this.sr.b.noneType());
    }
    const resultType = this.sr.b.untaggedUnionTypeUse(resultMembers, sourceloc);

    const [resultVariable, resultVariableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: false,
      export: false,
      extern: EExternLanguage.None,
      memberOfStruct: null,
      mutability: EVariableMutability.Default,
      requiresHoisting: false,
      name: makeTempName(),
      sourceloc: sourceloc,
      parentSymbolId: null,
      type: resultType,
      consumed: false,
      variableContext: EVariableContext.FunctionLocal,
    });

    const assignResult = (valueId: Semantic.ExprId) =>
      this.sr.b.blockScope(
        [
          this.sr.b.exprStatement(
            this.sr.b.assignment(
              this.sr.b.symbolValue(resultVariableId, sourceloc)[1],
              EAssignmentOperation.Rebind,
              valueId,
              constraints,
              sourceloc,
              inference
            )[1]
          )[1],
        ],
        this.sr.b.noneExpr()[1],
        sourceloc
      )[1];

    const elseIfs: {
      condition: Semantic.ExprId;
      thenBlock: Semantic.BlockScopeId;
    }[] = [];
    if (parts.hasNone) {
      elseIfs.push({
        condition: this.sr.b.unionTagCheckTypeIs(
          this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
          this.sr.b.noneType()
        )[1],
        thenBlock: assignResult(this.sr.b.noneExpr()[1]),
      });
    }
    if (parts.hasNull) {
      elseIfs.push({
        condition: this.sr.b.unionTagCheckTypeIs(
          this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
          this.sr.b.nullType()
        )[1],
        thenBlock: assignResult(this.sr.b.nullExpr()[1]),
      });
    }

    const blockScopeId = this.sr.b.blockScope(
      [
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.VariableStatement,
          name: tempVariable.name,
          comptime: false,
          sourceloc: sourceloc,
          value: receiverId,
          intrinsicTakeAddrOfValue: false,
          stackrefInit: null,
          variableSymbol: tempVariableId,
        })[1],
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.VariableStatement,
          name: resultVariable.name,
          comptime: false,
          sourceloc: sourceloc,
          value: null,
          intrinsicTakeAddrOfValue: false,
          stackrefInit: null,
          variableSymbol: resultVariableId,
        })[1],
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.IfStatement,
          isLetBinding: false,
          condition: narrowingConditionId,
          elseIfs: elseIfs,
          sourceloc: sourceloc,
          thenBlock: assignResult(restId),
          // The C runtime's trap, not sys.unreachable: a call of a Haze
          // function would need a context, and reading an optional field
          // needs none (it stays legal in an `extern C` body).
          else: this.sr.b.blockScope(
            [
              this.sr.b.addStatement(this.sr, {
                variant: Semantic.ENode.InlineCStatement,
                value: "hzstd_unreachable(0);",
                sourceloc: sourceloc,
              })[1],
            ],
            this.sr.b.noneExpr()[1],
            sourceloc
          )[1],
        })[1],
      ],
      this.sr.b.symbolValue(resultVariableId, sourceloc)[1],
      sourceloc
    )[1];

    return this.sr.b.blockScopeExpr(
      blockScopeId,
      Semantic.FlowResult.fallthrough()
        .with(Semantic.FlowType.Return)
        .withAll(receiver.flow)
        .withAll(rest.flow),
      Semantic.WriteResult.empty().withAll(receiver.writes).withAll(rest.writes)
    );
  }

  // A `?.` reached through the normal dispatch. Its receiver has already
  // been narrowed by the chain elaborator (see spineHasOptionalChaining), so
  // this is a plain member access.
  optionalChainingMemberAccess(
    memberAccess: Collect.OptionalChainingMemberAccessExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    assert(
      this.preElaboratedExprs.has(memberAccess.expr),
      "optional chaining node reached outside of chain elaboration"
    );
    const [_object, objectId] = this.expr(memberAccess.expr, inference);
    return this.resolveMemberAccess(
      objectId,
      memberAccess.memberName,
      memberAccess.genericArgs,
      inference,
      memberAccess.sourceloc,
      inference?.directCallee === memberAccess
    );
  }

  // `a ?? b`: `a` unless it is null or none, in which case `b`. Emits
  //
  //   do { let tmp = a; (tmp is not null && tmp is not none) ? narrowed(tmp) : b }
  //
  // with the result type `narrowed(a) | typeof b`, so `a ?? b` with a
  // nullable `b` stays nullable and with a non-nullable `b` strips both
  // `null` and `none` from `a`.
  nullishCoalesce(
    binaryExpr: Collect.BinaryExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const sourceloc = binaryExpr.sourceloc;
    let [left, leftId] = this.expr(binaryExpr.left, {
      unsafe: inference?.unsafe,
    });
    this.assertNotIntrinsic(left, "used in binary operations");
    leftId = this.unwrapReactiveOrComputedIfPossible(leftId);
    left = this.sr.exprNodes.get(leftId);

    const parts = this.nullishPartsOf(left.type);
    if (parts === null) {
      // The left side can never be nullish, so the right side is dead. It is
      // still elaborated so that it is type-checked.
      printWarningMessage(
        `The left operand of '??' has type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, left.type)}', which can never be null or none; the right operand is never used`,
        sourceloc,
        HazeErrorCode.NullishCoalesceLeftNeverNullish
      );
      this.expr(binaryExpr.right, {
        gonnaInstantiateStructWithType: left.type,
        unsafe: inference?.unsafe,
      });
      return [left, leftId];
    }

    const narrowedType =
      parts.remaining.length > 0
        ? this.sr.b.untaggedUnionTypeUse(parts.remaining, sourceloc)
        : null;

    const [tempVariable, tempVariableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: false,
      export: false,
      extern: EExternLanguage.None,
      memberOfStruct: null,
      mutability: EVariableMutability.Default,
      requiresHoisting: false,
      name: makeTempName(),
      sourceloc: sourceloc,
      parentSymbolId: null,
      type: this.resolveAlias(left.type),
      consumed: false,
      variableContext: EVariableContext.FunctionLocal,
    });

    const tempStatement = this.sr.b.addStatement(this.sr, {
      variant: Semantic.ENode.VariableStatement,
      name: tempVariable.name,
      comptime: false,
      sourceloc: sourceloc,
      value: leftId,
      intrinsicTakeAddrOfValue: false,
      stackrefInit: null,
      variableSymbol: tempVariableId,
    })[1];

    if (narrowedType === null) {
      // The left side is ALWAYS null or none (e.g. a literal `none`): the
      // result is just the right side. The left side is still evaluated
      // for its side effects.
      const [right, rightId] = this.expr(binaryExpr.right, inference);
      const blockScopeId = this.sr.b.blockScope(
        [tempStatement],
        rightId,
        sourceloc
      )[1];
      return this.sr.b.blockScopeExpr(
        blockScopeId,
        Semantic.FlowResult.fallthrough()
          .withAll(left.flow)
          .withAll(right.flow),
        Semantic.WriteResult.empty().withAll(left.writes).withAll(right.writes)
      );
    }

    const narrowingTypes: Semantic.TypeUseId[] = [];
    if (parts.hasNull) {
      narrowingTypes.push(this.sr.b.nullType());
    }
    if (parts.hasNone) {
      narrowingTypes.push(this.sr.b.noneType());
    }
    const [condition, conditionId] = this.sr.b.unionTagCheckTypeIsNeitherOf(
      this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
      narrowingTypes
    );

    const constraints = this.currentContext.constraints.clone();
    constraints.addAll(this.sr.e.conditionFacts(conditionId).whenTrue);
    const narrowedValueId = Conversion.MakeConversionOrThrow(
      this.sr,
      this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
      narrowedType,
      constraints,
      sourceloc,
      Conversion.Mode.Implicit,
      false
    );

    // The right side is only evaluated when the left is nullish; it gets the
    // narrowed left type as a hint so that e.g. `x ?? Foo {}` infers.
    let [right, rightId] = this.expr(binaryExpr.right, {
      gonnaInstantiateStructWithType: narrowedType,
      unsafe: inference?.unsafe,
    });
    rightId = this.unwrapReactiveOrComputedIfPossible(rightId);
    right = this.sr.exprNodes.get(rightId);
    this.assertNotIntrinsic(right, "used in binary operations");

    const rightProducesValue = right.flow.has(Semantic.FlowType.Fallthrough);

    if (rightProducesValue && Conversion.isVoidById(this.sr, right.type)) {
      // `a ?? sideEffect()` with a void right side: a statement, no value.
      const blockScopeId = this.sr.b.blockScope(
        [
          tempStatement,
          this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.IfStatement,
            isLetBinding: false,
            condition: this.sr.b.unionTagCheckTypeIsAnyOf(
              this.sr.b.symbolValue(tempVariableId, sourceloc)[1],
              narrowingTypes
            )[1],
            elseIfs: [],
            sourceloc: sourceloc,
            thenBlock: this.sr.b.blockScope(
              [this.sr.b.exprStatement(rightId)[1]],
              this.sr.b.noneExpr()[1],
              sourceloc
            )[1],
          })[1],
        ],
        this.sr.b.noneExpr()[1],
        sourceloc
      )[1];
      return this.sr.b.blockScopeExpr(
        blockScopeId,
        Semantic.FlowResult.fallthrough()
          .withAll(left.flow)
          .withAll(right.flow),
        Semantic.WriteResult.empty().withAll(left.writes).withAll(right.writes)
      );
    }

    // Result type: prefer the narrowed left type if the right side converts
    // to it (`x ?? 0`, `r ?? R {}`), else the right type if the narrowed left
    // converts to it, else the union of both (`x ?? "fallback"`).
    let resultType: Semantic.TypeUseId = narrowedType;
    let thenId: Semantic.ExprId = narrowedValueId;
    let elseId: Semantic.ExprId = rightId;
    if (rightProducesValue) {
      const rightToLeft = Conversion.MakeConversion(
        this.sr,
        rightId,
        narrowedType,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
      if (rightToLeft.ok) {
        elseId = rightToLeft.expr;
      } else {
        const leftToRight = Conversion.MakeConversion(
          this.sr,
          narrowedValueId,
          right.type,
          constraints,
          sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        );
        if (leftToRight.ok) {
          resultType = right.type;
          thenId = leftToRight.expr;
        } else {
          resultType = this.sr.b.untaggedUnionTypeUse(
            [narrowedType, right.type],
            sourceloc
          );
          thenId = Conversion.MakeConversionOrThrow(
            this.sr,
            narrowedValueId,
            resultType,
            constraints,
            sourceloc,
            Conversion.Mode.Implicit,
            inference?.unsafe ?? false
          );
          elseId = Conversion.MakeConversionOrThrow(
            this.sr,
            rightId,
            resultType,
            this.currentContext.constraints,
            sourceloc,
            Conversion.Mode.Implicit,
            inference?.unsafe ?? false
          );
        }
      }
    }

    const flow = Semantic.FlowResult.fallthrough()
      .withAll(left.flow)
      .withAll(right.flow);
    const writes = Semantic.WriteResult.empty()
      .withAll(left.writes)
      .withAll(right.writes);

    const [_ternary, ternaryId] = this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.TernaryExpr,
      condition: conditionId,
      thenExpr: thenId,
      else: elseId,
      flow: flow,
      writes: writes,
      instanceIds: [],
      isTemporary: true,
      sourceloc: sourceloc,
      type: resultType,
      thenProducesValue: true,
      elseProducesValue: rightProducesValue,
    });

    const blockScopeId = this.sr.b.blockScope(
      [tempStatement],
      ternaryId,
      sourceloc
    )[1];
    return this.sr.b.blockScopeExpr(blockScopeId, flow, writes);
  }

  memberAccess(
    memberAccess: Collect.MemberAccessExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const collectedObjectExpr = this.sr.cc.exprNodes.get(memberAccess.expr);
    if (
      collectedObjectExpr.variant === Collect.ENode.SymbolValueExpr &&
      collectedObjectExpr.name === "fn"
    ) {
      throw new CompilerError(
        `'fn' intrinsic object does not have a member named '${memberAccess.memberName}'`,
        memberAccess.sourceloc,
        HazeErrorCode.FnIntrinsicObjectDoesNotHaveMemberNamed
      );
    }

    // Check for builtin namespace members (intrinsics)
    if (
      collectedObjectExpr.variant === Collect.ENode.SymbolValueExpr &&
      collectedObjectExpr.name === "builtin"
    ) {
      if (memberAccess.memberName === "embed_file_text") {
        return this.sr.b.intrinsicValue(
          Semantic.EIntrinsicType.EmbedFileText,
          memberAccess.sourceloc
        );
      }
      if (memberAccess.memberName === "embed_file_binary") {
        return this.sr.b.intrinsicValue(
          Semantic.EIntrinsicType.EmbedFileBinary,
          memberAccess.sourceloc
        );
      }
      if (memberAccess.memberName === "embed_file_path") {
        return this.sr.b.intrinsicValue(
          Semantic.EIntrinsicType.EmbedFilePath,
          memberAccess.sourceloc
        );
      }

      const builtinSymbol = this.handleBuiltinSymbolValues(
        memberAccess.memberName,
        memberAccess.genericArgs.map((g) => this.expressionAsGenericArg(g)),
        memberAccess.sourceloc
      );
      if (builtinSymbol) {
        return builtinSymbol;
      }

      throw new CompilerError(
        `builtin namespace does not define any declarations named '${memberAccess.memberName}'`,
        memberAccess.sourceloc,
        HazeErrorCode.BuiltinNamespaceDoesNotDefineAnyDeclarationsNamed
      );
    }

    let [object, objectId] = this.expr(memberAccess.expr, inference);

    return this.resolveMemberAccess(
      objectId,
      memberAccess.memberName,
      memberAccess.genericArgs,
      inference,
      memberAccess.sourceloc,
      inference?.directCallee === memberAccess
    );
  }

  comptimeMemberAccess(
    memberAccess: Collect.ComptimeMemberAccessExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const memberExprId = this.expr(memberAccess.memberExpr, undefined)[1];
    const [memberResultExpr] = EvalCTFEOrFail(
      this.sr,
      memberExprId,
      memberAccess.sourceloc
    );

    if (memberResultExpr.variant !== Semantic.ENode.LiteralExpr) {
      throw new CompilerError(
        "Compile-time member access requires the member expression to evaluate to a string literal",
        memberAccess.sourceloc,
        HazeErrorCode.CompileTimeMemberAccessRequiresMemberExpressionEvaluate
      );
    }

    const memberLiteral = memberResultExpr.literal;
    if (
      memberLiteral.type !== EPrimitive.str &&
      memberLiteral.type !== EPrimitive.cstr &&
      memberLiteral.type !== EPrimitive.ccstr
    ) {
      throw new CompilerError(
        `Compile-time member access requires the member expression to evaluate to string, got ${Semantic.serializeLiteralType(
          this.sr,
          memberLiteral
        )}`,
        memberAccess.sourceloc,
        HazeErrorCode.CompileTimeMemberAccessRequiresMemberExpressionEvaluate2
      );
    }

    const resolvedAccess: Collect.MemberAccessExpr = {
      variant: Collect.ENode.MemberAccessExpr,
      expr: memberAccess.expr,
      memberName: memberLiteral.value,
      genericArgs: [],
      sourceloc: memberAccess.sourceloc,
    };
    return this.memberAccess(
      resolvedAccess,
      inference?.directCallee === memberAccess
        ? { ...inference, directCallee: resolvedAccess }
        : inference
    );
  }

  preElaborateTypeDef(
    typeDefSymbol: Collect.TypeDefSymbol
  ): Semantic.SymbolId | null {
    const typedef = this.sr.cc.typeDefNodes.get(typeDefSymbol.typeDef);
    switch (typedef.variant) {
      case Collect.ENode.AliasDef: {
        if (typeDefSymbol.export) {
          this.sr.exportedTypeAliases.add(typeDefSymbol.typeDef);
        }
        // An alias is elaborated on demand, when something looks it up -- but
        // `type Foo = m.someFunction;` is wrong the moment it is written, not
        // the moment it is used, and an alias nobody uses would never be
        // checked at all. Resolving the target is pure Collect-level lookup
        // (no elaboration, nothing instantiated), so it is cheap enough to do
        // for every alias up front. Cycles surface here for the same reason.
        this.checkAliasTargetEagerly(typeDefSymbol.typeDef);
        return null;
      }

      case Collect.ENode.StructTypeDef: {
        // If it's concrete, act as if we tried to use it to elaborate it immediately for early errors. If generic, skip
        if (typedef.generics.length === 0) {
          return this.elaborateTypeDef(typeDefSymbol, [], typedef.sourceloc);
        }
        return null;
      }

      case Collect.ENode.NamespaceTypeDef: {
        // The top-level driver: the namespace and all of its members.
        return this.sr.b.typeDefSymbol(
          this.elaborateNamespaceMembers(typeDefSymbol.typeDef)
        )[1];
      }

      case Collect.ENode.EnumTypeDef: {
        // Do normal elaboration like usual already
        return this.elaborateTypeDef(typeDefSymbol, [], typedef.sourceloc);
      }

      default:
        assert(false, (typedef as Collect.TypeDef).variant.toString());
    }
  }

  elaborateTypeDef(
    typeDefSymbol: Collect.TypeDefSymbol,
    generics: Collect.ExprId[],
    sourceloc: SourceLoc
  ): Semantic.SymbolId {
    const genericArgs = generics.map((g) => this.expressionAsGenericArg(g));

    const typedef = this.sr.cc.typeDefNodes.get(typeDefSymbol.typeDef);
    switch (typedef.variant) {
      case Collect.ENode.AliasDef: {
        return this.sr.b.typeDefSymbol(
          this.elaborateTypeDefAlias(typeDefSymbol.typeDef, genericArgs)[1]
        )[1];
      }

      case Collect.ENode.NamespaceTypeDef: {
        return this.sr.b.typeDefSymbol(
          this.sr.e.namespaceIdentity(typeDefSymbol.typeDef)
        )[1];
      }

      case Collect.ENode.StructTypeDef: {
        const elaboratedSymbolId =
          this.instantiateAndElaborateStructWithGenerics(
            typeDefSymbol.typeDef,
            genericArgs,
            sourceloc
          );
        assert(elaboratedSymbolId);
        const elaboratedSymbol = this.sr.typeDefNodes.get(elaboratedSymbolId);
        assert(elaboratedSymbol.variant === Semantic.ENode.StructDatatype);
        return this.sr.b.typeDefSymbol(elaboratedSymbolId)[1];
      }

      case Collect.ENode.EnumTypeDef: {
        return this.sr.b.typeDefSymbol(
          this.sr.e.elaborateEnum(typeDefSymbol.typeDef)
        )[1];
      }

      default:
        assert(false, (typedef as Collect.TypeDef).variant.toString());
    }
  }

  functionOverloadGroup(
    overloadGroup: Collect.FunctionOverloadGroupSymbol,
    env: Semantic.EnvBlockType
  ) {
    const functionSymbols: Semantic.SymbolId[] = [];
    for (const id of overloadGroup.overloads) {
      const func = this.sr.cc.symbolNodes.get(id);
      assert(func.variant === Collect.ENode.FunctionSymbol);
      if (
        func.generics.length === 0 &&
        !funcSymHasParameterPack(this.sr.cc, id)
      ) {
        const signature = this.elaborateFunctionSignature(id);
        const sId = this.elaborateFunctionSymbol(
          signature,
          this.elaborateParentSymbolFromCache(func.parentScope),
          [],
          env
        );
        functionSymbols.push(sId);
      }
    }
    return functionSymbols;
  }

  variableSymbol(
    variableSymbol: Collect.VariableSymbol,
    variableSymbolId: Collect.SymbolId
  ) {
    assert(variableSymbol.variableContext === EVariableContext.Global);
    if (this.sr.elaboratedGlobalVariableSymbols.has(variableSymbolId)) {
      return [this.sr.elaboratedGlobalVariableSymbols.get(variableSymbolId)!];
    }

    if (
      variableSymbol.comptime &&
      variableSymbol.mutability !== EVariableMutability.Const
    ) {
      throw new CompilerError(
        `Comptime variables must be declared as 'const'. Use 'const comptime', not 'let comptime'.`,
        variableSymbol.sourceloc,
        HazeErrorCode.ComptimeVariablesMustBeDeclaredAsConstUse
      );
    }

    // Register the symbol (with its type/value still unresolved) before
    // elaborating its declared type or initializer. Elaborating those can
    // recursively reach a reference back to this same global (e.g. a struct
    // field type whose methods are eagerly elaborated and happen to use this
    // global) before this call would otherwise have cached itself. Without
    // registering early, that reentrant call sees a cache miss too, and both
    // calls independently finish and register a distinct GlobalVariableDefinitionSymbol,
    // producing two definitions for the same variable in the generated code.
    const [variable, variableId] = this.sr.b.variableSymbol(
      variableSymbol.name,
      null as unknown as Semantic.TypeUseId,
      variableSymbol.comptime,
      null,
      variableSymbol.mutability,
      this.elaborateParentSymbolFromCache(variableSymbol.inScope),
      variableSymbol.sourceloc
    );
    variable.export = variableSymbol.export;
    // `extern C` on a variable with an initializer defines an ordinary Haze
    // global, and one without already names the C symbol as written (it has no
    // definition symbol, see Lower.ts), so only Haze's own `extern` is kept.
    if (variableSymbol.extern === EExternLanguage.Extern) {
      variable.extern = EExternLanguage.Extern;
    }
    this.sr.elaboratedGlobalVariableSymbols.set(variableSymbolId, variableId);

    // The type and initializer name things from where the global is
    // declared, whoever reached it.
    const { type, comptimeValue, global } = this.inDeclarationScope(
      variableSymbol.inScope,
      () => {
        let type =
          (variableSymbol.type && this.elaborateDatatype(variableSymbol.type)) ||
          null;
        if (type !== null) {
          rejectNamespaceAsValueType(
            this.sr,
            type,
            `Variable '${variableSymbol.name}'`,
            variableSymbol.sourceloc
          );
        }

        let comptimeValue: Semantic.ExprId | null = null;
        let global = false;
        if (type === null) {
          if (!variableSymbol.globalValueInitializer) {
            throw new CompilerError(
              "A global constant is by definition immutable and is always required to be initialized with a value that can be evaluated at compile time.",
              variableSymbol.sourceloc,
              HazeErrorCode.GlobalConstantByDefinitionImmutableAndAlwaysRequired
            );
          }
          const [_expr, exprId] = this.sr.e.expr(
            variableSymbol.globalValueInitializer,
            undefined
          );
          type = _expr.type;
          rejectNamespaceAsValueType(
            this.sr,
            type,
            `Variable '${variableSymbol.name}'`,
            variableSymbol.sourceloc
          );
          global = true;
          comptimeValue = exprId;
        } else if (variableSymbol.globalValueInitializer) {
          // Type is provided and there's an initializer, process the initializer and convert to the declared type
          const [_expr, exprId] = this.sr.e.expr(
            variableSymbol.globalValueInitializer,
            { gonnaInstantiateStructWithType: type ?? undefined }
          );
          const conversionResult = Conversion.MakeConversionOrThrow(
            this.sr,
            exprId,
            type,
            this.currentContext.constraints,
            variableSymbol.sourceloc,
            Conversion.Mode.Implicit,
            false
          );
          global = true;
          comptimeValue = conversionResult;
        }
        return { type, comptimeValue, global };
      }
    );

    variable.type = type;
    variable.comptimeValue = comptimeValue;

    // `extern const x: T;` is another module's constant (what Export.ts writes
    // into a module's interface): declared here, defined there. A comptime one
    // carries its value, which replaces every use, so nothing is declared.
    const declaredElsewhere = variable.extern === EExternLanguage.Extern;
    if (declaredElsewhere ? comptimeValue === null : global) {
      assert(declaredElsewhere || variable.comptimeValue);
      const [_, defSymId] = this.sr.b.addSymbol(this.sr, {
        variant: Semantic.ENode.GlobalVariableDefinitionSymbol,
        comptime: variable.comptime,
        concrete: variable.concrete,
        export: variable.export,
        extern: variable.extern,
        name: variable.name,
        parentSymbolId: variable.parentSymbolId,
        sourceloc: variable.sourceloc,
        value: variable.comptimeValue,
        variableSymbol: variableId,
      });
      this.sr.elaboratedGlobalVariableDefinitionSymbols.add(defSymId);
    }

    // Constants only: a mutable global stays inside its module.
    if (
      variable.export &&
      variable.mutability === EVariableMutability.Const &&
      !declaredElsewhere
    ) {
      this.sr.exportedSymbols.add(variableId);
    }

    return [variableId];
  }

  topLevelSymbol(symbolId: Collect.SymbolId): Semantic.SymbolId[] {
    const symbol = this.sr.cc.symbolNodes.get(symbolId);
    switch (symbol.variant) {
      case Collect.ENode.TypeDefSymbol: {
        const def = this.preElaborateTypeDef(symbol);
        if (def) {
          return [def];
        }
        return [];
      }

      case Collect.ENode.FunctionOverloadGroupSymbol:
        return this.functionOverloadGroup(symbol, null);

      case Collect.ENode.VariableSymbol: {
        const ids = this.variableSymbol(symbol, symbolId);
        assert(ids.length === 1);
        const globalVarId = ids[0];
        const globalVar = this.sr.symbolNodes.get(globalVarId);
        assert(globalVar.variant === Semantic.ENode.VariableSymbol);

        return [globalVarId];
      }

      case Collect.ENode.CInjectDirective: {
        const [e, eId] = this.expr(symbol.expr, undefined);

        const result = EvalCTFE(this.sr, eId);
        if (!result.ok) {
          throw new CompilerError(
            "This expression is not evaluable at compile time",
            e.sourceloc,
            HazeErrorCode.ThisExpressionNotEvaluableCompileTime
          );
        }

        const r = result.value[0];
        assert(r.variant === Semantic.ENode.LiteralExpr);
        if (
          r.literal.type !== EPrimitive.str &&
          r.literal.type !== EPrimitive.cstr &&
          r.literal.type !== EPrimitive.ccstr
        ) {
          throw new CompilerError(
            "This intrinsic can only take compile-time-evaluable string literals",
            e.sourceloc,
            HazeErrorCode.ThisIntrinsicCanOnlyTakeCompileTimeEvaluable
          );
        }

        return [
          this.sr.b.cInject(r.literal.value, symbol.export, symbol.sourceloc),
        ];
      }

      default:
        assert(false, "Global Symbol " + symbol.variant);
    }
  }

  /**
   * Collapse an elaborated anonymous struct onto the canonical one for its
   * shape (§3.3).
   *
   * Interning by structural key is what makes an anonymous struct *structural*
   * rather than merely convertible: two identical shapes become one TypeDefId,
   * so identical-shape "conversion" is free rather than a copy, and there is
   * one C struct per shape -- which is what makes the cross-module ABI fall out
   * automatically, provided the C name is derived from the key's CONTENT and
   * never from a per-module counter.
   *
   * The key is the member names sorted canonically, each with its resolved type
   * use, its optionality and its default. Two shapes differing only in written
   * member order are therefore the same type; two with the same members but
   * different defaults are different types, still trivially convertible where
   * the semantics allow.
   */
  internAnonymousStruct(structId: Semantic.TypeDefId): Semantic.TypeDefId {
    const struct = this.sr.typeDefNodes.get(structId);
    assert(struct.variant === Semantic.ENode.StructDatatype);

    // A shape that contains itself -- `type Node = { value: int, next: ref Node
    // | none }` -- reaches this from inside its own member elaboration, where
    // its member list is still being filled. Keying it there would produce a
    // key for half a shape, and a second, different key once the members were
    // complete. Leave it alone; the call that started the elaboration interns
    // it once the members are built.
    if (!struct.membersBuilt) {
      return structId;
    }

    // Computed once per struct and remembered. Recomputing risks disagreeing
    // with the key it was registered under, which would make a struct look like
    // a duplicate of something else and get suppressed.
    const remembered = this.anonymousStructKeysByStruct.get(structId);
    if (remembered !== undefined) {
      return this.sr.internedAnonymousStructs.get(remembered) ?? structId;
    }

    const key = this.anonymousStructKey(struct);
    this.anonymousStructKeysByStruct.set(structId, key);

    // The name is content-derived and carries no module, namespace or counter,
    // so the same shape mangles to the same C identifier in every module that
    // writes it. `parentSymbolId` is null for the same reason: nesting it in a
    // module namespace would make one shape into several C types.
    struct.name = anonymousStructCName(key);
    struct.parentSymbolId = null;

    const existing = this.sr.internedAnonymousStructs.get(key);
    if (existing === structId) {
      // The same written occurrence, elaborated again and served from the
      // struct-def cache. Already canonical -- and marking it noemit here would
      // delete the one definition of the shape.
      return structId;
    }
    if (existing !== undefined) {
      // A second elaboration of a shape that already exists. The canonical one
      // is what everything gets handed; this one is left behind, named
      // identically (so any stray reference still names the right C type) but
      // emitting nothing -- two definitions of one C struct is a redefinition
      // error, and a shape is by construction defined exactly once.
      struct.noemit = true;
      return existing;
    }

    this.sr.internedAnonymousStructs.set(key, structId);
    return structId;
  }

  /**
   * The canonical structural key of an anonymous struct.
   *
   * Member types go in alias-RESOLVED, so `type Meters = int` and `int` do not
   * produce two shapes; the members are sorted by name, so written order is
   * irrelevant (D3, as reversed).
   */
  private anonymousStructKey(struct: Semantic.StructDatatypeDef): string {
    const defaults = new Map(
      struct.memberDefaultValues.map((d) => [
        d.memberName,
        Semantic.serializeExpr(this.sr, d.value),
      ])
    );

    const members = struct.members.map((memberId) => {
      const member = this.sr.symbolNodes.get(memberId);
      assert(member.variant === Semantic.ENode.VariableSymbol);
      assert(member.type);
      // The member's TYPE TEXT, not its TypeUseId. An id is a per-compilation
      // counter, so keying on one gives the same shape a different key in every
      // module -- which is precisely the failure §3.3 warns about: the C name
      // must be derived from the key's CONTENT. With ids, `helper.area`
      // mangled one way in the module that defined it and another way in the
      // module that called it, and the link failed.
      //
      // Alias-resolved, so `type Meters = int` and `int` do not make two
      // shapes; and serializeTypeUse names a nested anonymous struct
      // structurally, so nesting stays content-derived all the way down.
      const resolved = Semantic.serializeTypeUse(
        this.sr,
        this.resolveAlias(member.type)
      );
      const def = defaults.get(member.name);
      return `${member.name}:${resolved}${def === undefined ? "" : `=${def}`}`;
    });
    members.sort();
    return members.join(",");
  }

  instantiateAndElaborateStructWithGenerics(
    definedStructTypeId: Collect.TypeDefId,
    genericArgs: Semantic.ExprId[],
    sourceloc: SourceLoc
  ) {
    const definedStructType = this.sr.cc.typeDefNodes.get(definedStructTypeId);
    assert(definedStructType.variant === Collect.ENode.StructTypeDef);

    if (definedStructType.generics.length !== genericArgs.length) {
      throw new CompilerError(
        `Type ${definedStructType.name} expects ${definedStructType.generics.length} type parameters but got ${genericArgs.length}`,
        sourceloc,
        HazeErrorCode.TypeExpectsTypeParametersButGot
      );
    }

    // Filled in with the real Semantic.TypeDefId below, once instantiateAndElaborateStruct()
    // creates it (or finds it was already elaborated via the cache).
    const pathEntry: Semantic.ElaborationPathEntry = {
      kind: "struct",
      fallbackName: definedStructType.name,
      id: null,
      sourceloc: definedStructType.sourceloc,
    };

    // Always isolate (even with zero generics) so pathEntry can be attached to a context object
    // that belongs to this frame alone, never mutating the shared parent context in place.
    assert(definedStructType.lexicalScope);
    const context = Semantic.isolateElaborationContext(this.currentContext, {
      pathEntry: pathEntry,
      currentScope: this.currentContext.currentScope,
      genericsScope: this.currentContext.currentScope,
      constraints: this.currentContext.constraints,
      instanceDeps: {
        instanceDependsOn: new Map(),
        structMembersDependOn: new Map(),
        symbolDependsOn: new Map(),
      },
    });
    for (let i = 0; i < definedStructType.generics.length; i++) {
      context.substitute.set(definedStructType.generics[i], genericArgs[i]);
    }

    return this.withContext(
      {
        context: context,
        inAttemptExpr: null,
        inFunction: null,
      },
      () => this.instantiateAndElaborateStruct(definedStructTypeId, pathEntry)
    );
  }

  elaborateMethodsAndTypedefsOfStruct(semanticStructId: Semantic.TypeDefId) {
    const semanticStruct = this.sr.typeDefNodes.get(semanticStructId);
    assert(semanticStruct.variant === Semantic.ENode.StructDatatype);
    const collectedStructDef = this.sr.cc.symbolNodes.get(
      semanticStruct.originalCollectedSymbol
    );
    assert(collectedStructDef.variant === Collect.ENode.TypeDefSymbol);
    const collectedStruct = this.sr.cc.typeDefNodes.get(
      collectedStructDef.typeDef
    );
    assert(collectedStruct.variant === Collect.ENode.StructTypeDef);

    const lexicalScope = this.sr.cc.scopeNodes.get(
      collectedStruct.lexicalScope
    );
    assert(lexicalScope.variant === Collect.ENode.StructLexicalScope);
    const fieldScope = this.sr.cc.scopeNodes.get(collectedStruct.fieldScope);
    assert(fieldScope.variant === Collect.ENode.StructFieldScope);

    [...fieldScope.symbols, ...lexicalScope.symbols].forEach((symbolId) => {
      const symbol = this.sr.cc.symbolNodes.get(symbolId);
      if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
        symbol.overloads.forEach((overloadId) => {
          const overloadedFunc = this.sr.cc.symbolNodes.get(overloadId);
          assert(overloadedFunc.variant === Collect.ENode.FunctionSymbol);
          if (
            overloadedFunc.generics.length !== 0 ||
            funcSymHasParameterPack(this.sr.cc, overloadId)
          ) {
            return;
          }
          const signature = this.elaborateFunctionSignature(overloadId);
          this.elaborateFunctionSymbol(
            signature,
            this.sr.b.typeDefSymbol(semanticStructId)[1],
            [],
            {
              type: "method",
              thisExprType: makeTypeUse(
                this.sr,
                semanticStructId,
                EDatatypeMutability.Mut,
                EStorageClass.Ref,
                semanticStruct.sourceloc
              )[1],
            }
          );
        });
      } else if (symbol.variant === Collect.ENode.TypeDefSymbol) {
        const def = this.sr.cc.typeDefNodes.get(symbol.typeDef);
        if (def.variant === Collect.ENode.StructTypeDef) {
          if (def.generics.length !== 0) {
            return;
          }
          // If the nested struct is not generic, instantiate it without generics for early errors
          const subStructId = this.instantiateAndElaborateStructWithGenerics(
            symbol.typeDef,
            [],
            def.sourceloc
          );
          semanticStruct.nestedStructs.push(subStructId);
        } else if (def.variant === Collect.ENode.EnumTypeDef) {
          const enumTypeId = this.sr.e.elaborateEnum(symbol.typeDef);
          semanticStruct.nestedStructs.push(enumTypeId);
        }
      }
    });
  }

  elaborateStructMember(
    semanticStructId: Semantic.TypeDefId,
    symbol: Collect.VariableSymbol,
    onlyElaborateType = false
  ) {
    const semanticStruct = this.sr.typeDefNodes.get(semanticStructId);
    assert(semanticStruct.variant === Semantic.ENode.StructDatatype);
    const structSym = this.sr.cc.symbolNodes.get(
      semanticStruct.originalCollectedSymbol
    );
    assert(structSym.variant === Collect.ENode.TypeDefSymbol);
    const structType = this.sr.cc.typeDefNodes.get(structSym.typeDef);
    assert(structType.variant === Collect.ENode.StructTypeDef);
    assert(symbol.type);
    const typeId = this.withContext(
      {
        context: Semantic.isolateElaborationContext(this.currentContext, {
          // Start lookup in the struct itself, these are members, so both the type and
          // its generics must be found from within the struct
          currentScope: structType.lexicalScope,
          genericsScope: structType.lexicalScope,
          constraints: ConstraintSet.empty(),
          instanceDeps: {
            instanceDependsOn: new Map(),
            structMembersDependOn: new Map(),
            symbolDependsOn: new Map(),
          },
        }),
        inAttemptExpr: null,
        inFunction: null,
      },
      () => this.elaborateDatatype(symbol.type!)
    );
    if (onlyElaborateType) {
      return;
    }
    rejectNamespaceAsValueType(
      this.sr,
      typeId,
      `Field '${symbol.name}'`,
      symbol.sourceloc
    );
    const typeInstance = this.sr.typeUseNodes.get(typeId);
    const type = this.sr.typeDefNodes.get(typeInstance.type);
    const [variable, variableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      name: symbol.name,
      export: false,
      extern: EExternLanguage.None,
      requiresHoisting: false,
      mutability: EVariableMutability.Default,
      sourceloc: symbol.sourceloc,
      memberOfStruct: semanticStructId,
      type: typeId,
      consumed: false,
      variableContext: EVariableContext.MemberOfStruct,
      parentSymbolId: this.sr.b.typeDefSymbol(semanticStructId)[1],
      comptime: false,
      comptimeValue: null,
      concrete: type.concrete,
    });
    semanticStruct.members.push(variableId);
    const defaultValue = structType.defaultMemberValues.find(
      (v) => v.name === symbol.name
    );
    if (defaultValue) {
      const value = this.sr.cc.exprNodes.get(defaultValue.value);
      let defaultExprId: Semantic.ExprId;
      if (
        value.variant === Collect.ENode.SymbolValueExpr &&
        value.name === "default"
      ) {
        if (value.genericArgs.length !== 0) {
          throw new CompilerError(
            `'default' initializer cannot take any generics`,
            symbol.sourceloc,
            HazeErrorCode.DefaultInitializerCannotTakeAnyGenerics2
          );
        }
        defaultExprId = Conversion.MakeDefaultValue(
          this.sr,
          typeId,
          symbol.sourceloc
        );
      } else {
        defaultExprId = this.withContext(
          {
            context: Semantic.isolateElaborationContext(this.currentContext, {
              currentScope: structType.lexicalScope,
              genericsScope: structType.lexicalScope,
              constraints: ConstraintSet.empty(),
              instanceDeps: {
                instanceDependsOn: new Map(),
                structMembersDependOn: new Map(),
                symbolDependsOn: new Map(),
              },
            }),
            inAttemptExpr: null,
            inFunction: null,
          },
          () =>
            this.expr(defaultValue.value, {
              gonnaInstantiateStructWithType: variable.type,
              unsafe: false,
            })[1]
        );
      }
      semanticStruct.memberDefaultValues.push({
        memberName: variable.name,
        value: Conversion.MakeConversionOrThrow(
          this.sr,
          defaultExprId,
          typeId,
          ConstraintSet.empty(),
          symbol.sourceloc,
          Conversion.Mode.Implicit,
          false
        ),
      });
    }
  }

  elaborateMembersOfStruct(
    semanticStructId: Semantic.TypeDefId,
    onlyElaborateType: boolean
  ) {
    const semanticStruct = this.sr.typeDefNodes.get(semanticStructId);
    assert(semanticStruct.variant === Semantic.ENode.StructDatatype);
    const collectedStructDef = this.sr.cc.symbolNodes.get(
      semanticStruct.originalCollectedSymbol
    );
    assert(collectedStructDef.variant === Collect.ENode.TypeDefSymbol);
    const collectedStruct = this.sr.cc.typeDefNodes.get(
      collectedStructDef.typeDef
    );
    assert(collectedStruct.variant === Collect.ENode.StructTypeDef);

    const lexicalScope = this.sr.cc.scopeNodes.get(
      collectedStruct.lexicalScope
    );
    assert(lexicalScope.variant === Collect.ENode.StructLexicalScope);
    const fieldScope = this.sr.cc.scopeNodes.get(collectedStruct.fieldScope);
    assert(fieldScope.variant === Collect.ENode.StructFieldScope);
    [...fieldScope.symbols, ...lexicalScope.symbols].forEach((symbolId) => {
      const symbol = this.sr.cc.symbolNodes.get(symbolId);
      if (symbol.variant === Collect.ENode.VariableSymbol) {
        this.elaborateStructMember(semanticStructId, symbol, onlyElaborateType);
      }
    });
  }

  instantiateAndElaborateStruct(
    definedStructTypeId: Collect.TypeDefId, // The defining struct datatype to be instantiated (e.g. struct Foo<T> {})
    pathEntry: Semantic.ElaborationPathEntry
  ): Semantic.TypeDefId {
    const definedStructType = this.sr.cc.typeDefNodes.get(definedStructTypeId);
    assert(definedStructType.variant === Collect.ENode.StructTypeDef);

    const genericArgs = definedStructType.generics.map((g) => {
      const substitute = this.currentContext.substitute.get(g);
      assert(substitute);
      return substitute;
    });

    // An anonymous struct has no parent, deliberately. Nesting one inside the
    // namespace it happened to be written in would make a single shape into
    // several C types and defeat the interning it depends on (§3.3) -- and the
    // scope it was written in is often not one that names a symbol at all (a
    // type alias's generic scope, or another struct's field scope).
    const parentSymbolId = definedStructType.anonymous
      ? null
      : this.elaborateParentSymbolFromCache(definedStructType.parentScope);

    // This whole recursive stack and SCC business is a deep rabbit hole we must go down.
    // It is required in order to make sure complex chains of structs work, where one struct
    // may reference another struct, this struct has methods, those methods reference the original struct again
    // and access its fields, etc. An intricate algorithm is required to make it work, such that all structs are
    // elaborated and all of them can reference all other ones without issues of missing fields because they were
    // not elaborated yet.
    // Fun fact: This is really not trivial and the reason C++ has those shitty forward declarations and
    // incomplete structs, which simply goes around this problem and the compiler gives the problem to
    // the user instead of solving it. This is the reason C++ headers/sources with class method definitions suck.
    // We want to solve it in the compiler instead.

    // If already existing, return cached to prevent loops
    const existing = getFromStructDefCache(this.sr, definedStructTypeId, {
      genericArgs: genericArgs,
      parentSymbolId: parentSymbolId,
    });
    if (existing) {
      pathEntry.id = existing;
      const struct = this.sr.typeDefNodes.get(existing);
      assert(struct.variant === Semantic.ENode.StructDatatype);

      if (struct.membersBuilt && !struct.membersFinalized) {
        struct.membersFinalized = true;
        this.elaborateMembersOfStruct(existing, true);
      }

      if (this.currentContext.elaborationRecursiveStructStack.length === 0) {
        // This is not in a chain (or already past the end of the chain), so fix the members if required
        if (!(struct.methodsFinalized || struct.methodsInProgress)) {
          struct.methodsInProgress = false;
          struct.methodsFinalized = true;
          this.elaborateMethodsAndTypedefsOfStruct(existing);
        }
      }

      return existing;
    }

    const [struct, structId] = this.sr.b.addType<Semantic.StructDatatypeDef>(
      this.sr,
      {
        variant: Semantic.ENode.StructDatatype,
        anonymous: definedStructType.anonymous,
        name: definedStructType.name,
        generics: genericArgs,
        extern: definedStructType.extern,
        noemit: definedStructType.noemit,
        opaque: definedStructType.opaque,
        reactiveClone: false,
        plain: definedStructType.plain,
        refByDefault: definedStructType.refByDefault,
        nocopy: definedStructType.nocopy,
        membersBuilt: false,
        membersFinalized: false,
        parentSymbolId: parentSymbolId,
        members: [],
        export: definedStructType.export,
        memberDefaultValues: [],
        memberAnnotations: definedStructType.memberAnnotations.map((m) => ({
          memberName: m.name,
          annotations: m.annotations,
        })),
        methods: [],
        methodsFinalized: false,
        methodsInProgress: false,
        nestedStructs: [],
        sourceloc: definedStructType.sourceloc,
        concrete: genericArgs.every((g) => isTypeExprConcrete(this.sr, g)),
        originalCollectedDefinition: definedStructTypeId,
        originalCollectedSymbol: definedStructType.collectedTypeDefSymbol,
        annotations: definedStructType.annotations,
      }
    );
    // Now that the real typedef exists, the elaboration path can report it (with its
    // generics, once concrete is known) instead of falling back to the plain Collect name.
    pathEntry.id = structId;

    if (struct.concrete) {
      insertIntoStructDefCache(this.sr, definedStructTypeId, {
        genericArgs: genericArgs,
        parentSymbolId: parentSymbolId,
        result: structId,
        resultAsTypeDefSymbol: this.sr.b.addSymbol(this.sr, {
          variant: Semantic.ENode.TypeDefSymbol,
          datatype: structId,
        })[1],
        substitutionContext: this.currentContext,
      });

      if (definedStructType.export && struct.generics.length === 0) {
        const parentScope = this.sr.cc.scopeNodes.get(
          definedStructType.parentScope
        );
        if (parentScope.variant !== Collect.ENode.StructLexicalScope) {
          const [_, id] = this.sr.b.typeDefSymbol(structId);
          this.sr.exportedSymbols.add(id);
        }
      }

      const lexicalScope = this.sr.cc.scopeNodes.get(
        definedStructType.lexicalScope
      );
      assert(lexicalScope.variant === Collect.ENode.StructLexicalScope);
      const fieldScope = this.sr.cc.scopeNodes.get(
        definedStructType.fieldScope
      );
      assert(fieldScope.variant === Collect.ENode.StructFieldScope);

      const isRoot =
        this.currentContext.elaborationRecursiveStructStack.length === 0;
      this.currentContext.elaborationRecursiveStructStack.push(structId);

      if (isRoot) {
        struct.methodsInProgress = true;
      }

      // FIRST elaborate members
      this.elaborateMembersOfStruct(structId, false);
      struct.membersBuilt = true;

      if (isRoot) {
        // If this is a root struct of an elaboration chain, since all members are elaborated now,
        // elaborate methods and then elaborate members again, so they can elaborate their methods

        this.elaborateMethodsAndTypedefsOfStruct(structId);
        struct.methodsFinalized = true;
      }
      // If this is NOT a root struct, do NOT elaborate methods

      this.currentContext.elaborationRecursiveStructStack.pop();

      if (isRoot) {
        // Now elaborate all members again but without the stack, so they think they are the root now and fix themselves
        this.elaborateMembersOfStruct(structId, true);
        struct.membersFinalized = true;

        // Nested structs (struct Foo { struct Bar { ... } }) are pre-instantiated eagerly
        // by elaborateMethodsAndTypedefsOfStruct() above -- see the `nestedStructs.push(...)`
        // there -- while THIS struct is still the root of the recursive elaboration stack.
        // Being non-root at the time they're created, they hit the "If this is NOT a root
        // struct, do NOT elaborate methods" branch and so never get their own .methods
        // populated on the initial pass. Ordinarily a *later* lookup of that same nested
        // struct while the stack is empty would fix it up via the CACHE HIT branch above
        // (`if (!(struct.methodsFinalized || struct.methodsInProgress)) { ... }`), but if
        // the nested struct is never looked up again after this root finishes (e.g. it's
        // only ever referenced from within a sibling method's signature, such as a
        // Result<NestedStruct, E> return type resolved while the parent was still mid-
        // elaboration), it silently keeps an empty method list forever -- so operators like
        // `nestedValue := x` (and any other method call on it) fail to resolve even though
        // the method is right there in the source. Fix that up here, now that the stack is
        // empty again, exactly the same way the CACHE HIT branch would.
        this.finalizeNestedStructMethods(structId);
      }
    }

    return structId;
  }

  // See the call site above for why this is needed. Walks nested structs (recursively,
  // since a nested struct can itself contain further nested structs) and finalizes methods
  // for any that were pre-instantiated while a non-root ancestor was on the elaboration
  // stack and therefore never got the chance to elaborate their own methods.
  finalizeNestedStructMethods(structId: Semantic.TypeDefId) {
    const struct = this.sr.typeDefNodes.get(structId);
    assert(struct.variant === Semantic.ENode.StructDatatype);
    for (const nestedId of struct.nestedStructs) {
      const nested = this.sr.typeDefNodes.get(nestedId);
      if (nested.variant !== Semantic.ENode.StructDatatype) {
        continue; // nestedStructs may also contain elaborated enums
      }
      if (!(nested.methodsFinalized || nested.methodsInProgress)) {
        nested.methodsInProgress = false;
        nested.methodsFinalized = true;
        this.elaborateMethodsAndTypedefsOfStruct(nestedId);
      }
      this.finalizeNestedStructMethods(nestedId);
    }
  }

  // Last-resort method finalization for structs that no other fixup path can
  // reach. See the call site in SemanticallyAnalyze.
  //
  // instantiateAndElaborateStruct only builds a struct's method list when that
  // struct is the *root* of an elaboration chain; anything instantiated while
  // an outer struct is still on elaborationRecursiveStructStack deliberately
  // takes the "if this is NOT a root struct, do NOT elaborate methods" branch.
  // Two fixups exist for that: the CACHE HIT branch (only fires if the struct
  // is looked up again while the stack happens to be empty) and
  // finalizeNestedStructMethods (only walks `nestedStructs`, i.e. structs
  // syntactically nested inside another). Neither covers a struct that is only
  // ever reached as the *member type* of another struct, since a member is
  // always elaborated with its owner still on the stack and a pure member type
  // is never independently looked up at root level.
  //
  // Such a struct keeps an empty `methods` forever, except for the individual
  // methods that some unrelated code happened to *call* -- every call site
  // registers its own callee via elaborateFunctionSymbol. That makes the bug
  // silent and highly selective: ffi.hzstd_panic_info_t exported stringify()
  // but not print(), purely because fmt.format_to calls the former, so
  // downstream modules parsing import.hz saw a type with a missing method.
  //
  // The elaboration stack is guaranteed empty here, so finish the job.
  //
  // `includeUnexported`: also structs outside the exported interface. Only
  // completion passes it (src/Lsp/Engine.ts), to reach the bodies of methods
  // no code calls; a build never elaborates those.
  finalizeAllStructMethods(includeUnexported = false) {
    assert(this.currentContext.elaborationRecursiveStructStack.length === 0);
    // Elaborating a struct's methods can instantiate further structs (return
    // types, nested definitions), which may themselves land unfinalized, so
    // keep sweeping until a full pass finds nothing left.
    for (;;) {
      const pending: Semantic.TypeDefId[] = [];
      for (let i = 0; i < this.sr.typeDefNodes.length; i++) {
        const id = i as Semantic.TypeDefId;
        const node = this.sr.typeDefNodes.get(id);
        // The backing array can hold not-yet-populated slots while a node is
        // mid-construction; those are not structs to finalize.
        if (!node || node.variant !== Semantic.ENode.StructDatatype) {
          continue;
        }
        if (node.methodsFinalized || node.methodsInProgress) {
          continue;
        }
        // Generic definitions are templates, not instantiations -- only
        // concrete ones have a meaningful method list to build.
        if (!node.concrete || node.generics.length !== 0) {
          continue;
        }
        // Reactive clones are compiler-synthesized: they copy `methods`
        // wholesale from the struct they wrap (see makeDeepDatatypeAvailable)
        // and their members are rewritten to rx.Reactive<T>, so re-elaborating
        // the original bodies against them fails on operations the wrapper
        // does not define (e.g. unary `-` on rx.Reactive<int>). They are never
        // part of an exported interface either.
        if (node.reactiveClone) {
          continue;
        }
        // Only the exported interface is actually at stake here. Restricting
        // the sweep keeps it from force-elaborating internal methods that no
        // code calls and that were therefore never type-checked before.
        if (!node.export && !includeUnexported) {
          continue;
        }
        pending.push(id);
      }
      if (pending.length === 0) {
        return;
      }
      for (const id of pending) {
        const struct = this.sr.typeDefNodes.get(id);
        assert(struct.variant === Semantic.ENode.StructDatatype);
        // A struct earlier in this batch may have finalized this one already.
        if (struct.methodsFinalized || struct.methodsInProgress) {
          continue;
        }
        struct.methodsFinalized = true;
        this.elaborateMethodsAndTypedefsOfStruct(id);
      }
    }
  }

  elaborateVariableSymbolInScope(variableSymbolId: Collect.SymbolId) {
    const symbol = this.sr.cc.symbolNodes.get(variableSymbolId);
    assert(symbol.variant === Collect.ENode.VariableSymbol);

    // If already elaborated (e.g., parameter pack parameters), return the elaborated version
    if (this.currentContext.elaboratedVariables.has(variableSymbolId)) {
      const variableCache =
        this.currentContext.elaboratedVariables.get(variableSymbolId)!;
      const variable = this.sr.symbolNodes.get(variableCache);
      assert(variable.variant === Semantic.ENode.VariableSymbol);

      // Only if the parent symbol matches, can we reuse the variable, otherwise
      // we would wrongly reuse variables across different function monomorphizations
      const parentFunction = this.elaborateParentSymbolFromCache(
        symbol.inScope
      );
      if (parentFunction === variable.parentSymbolId) {
        return variableCache;
      }
    }

    let variableContext = EVariableContext.FunctionLocal;
    let type: Semantic.TypeUseId | null = null;

    const typeOverride =
      this.currentContext.elaborationTypeOverride.get(variableSymbolId);
    if (typeOverride) {
      type = typeOverride;
    }

    if (symbol.variableContext === EVariableContext.FunctionParameter) {
      variableContext = EVariableContext.FunctionParameter;
      if (typeOverride) {
        // A closure parameter with no explicit annotation has no Collect.ExprId
        // to elaborate here -- its type was already resolved from context and
        // stashed by callableExpr() via elaborationTypeOverride.
        type = typeOverride;
      } else {
        if (!symbol.type) {
          throw new InternalError("Parameter needs datatype");
        }
        type = this.withContext(
          {
            context: Semantic.isolateElaborationContext(this.currentContext, {
              genericsScope: symbol.inScope,
              currentScope: symbol.inScope,
              constraints: this.currentContext.constraints,
              instanceDeps: this.currentContext.instanceDeps,
            }),
            inFunction: this.inFunction,
            inAttemptExpr: this.inAttemptExpr,
          },
          () => this.elaborateDatatype(symbol.type!)
        );
      }
    } else if (symbol.variableContext === EVariableContext.ThisReference) {
      if (this.currentContext.elaboratedVariables.has(variableSymbolId)) {
        return;
      }
      assert(
        false,
        "Variable definition statement for This-Reference was encountered, but it's not yet in the variableMap. It should already be elaborated by the parent."
      );
    }
    const [_, variableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      export: false,
      extern: EExternLanguage.None,
      mutability: symbol.mutability,
      name: symbol.name,
      sourceloc: symbol.sourceloc,
      memberOfStruct: null,
      parentSymbolId: this.elaborateParentSymbolFromCache(symbol.inScope),
      comptime: symbol.comptime,
      comptimeValue: null,
      variableContext: variableContext,
      requiresHoisting: false,
      consumed: false,
      type: type,
      concrete: false,
    });
    this.currentContext.elaboratedVariables.set(variableSymbolId, variableId);
    return variableId;
  }

  prepareParameterPackTypes(
    functionName: string,
    requiredParameters: Collect.ParameterValue[],
    givenArguments:
      | {
          index: number;
          exprId: Semantic.ExprId | null;
        }[]
      | undefined,
    sourceloc: SourceLoc
  ) {
    const parameterPackTypes: Semantic.TypeUseId[] = [];

    const hasParameterPack = requiredParameters.some(
      (p) => p.kind === "param-pack"
    );
    if (hasParameterPack) {
      const numParametersWithoutPack = requiredParameters.length - 1;

      if (givenArguments === undefined) {
        throw new CompilerError(
          `Function ${functionName} uses a Parameter Pack, but there is not enough context around the function access to determine the types it is going to be called with`,
          sourceloc,
          HazeErrorCode.FunctionUsesParameterPackButThereNotEnough
        );
      }

      if (givenArguments.length < numParametersWithoutPack) {
        throw new CompilerError(
          `Function ${functionName} requires at least ${numParametersWithoutPack} parameters, but ${givenArguments.length} are given`,
          sourceloc,
          HazeErrorCode.FunctionRequiresLeastParametersButAreGiven
        );
      }

      for (let i = numParametersWithoutPack; i < givenArguments.length; i++) {
        const exprId = givenArguments[i].exprId;
        assert(exprId);
        const expr = this.sr.exprNodes.get(exprId);
        parameterPackTypes.push(expr.type);
      }
    }
    return parameterPackTypes;
  }

  // Can an untyped aggregate literal (`{}`, `{ a: 1 }`, `[1, 2]`) be built
  // as a value of this type? Mirrors what structInstantiation() accepts when
  // given the type as its hint: a struct, an array, or a union whose only
  // non-nullish member is one of those.
  /**
   * Does this untyped `{ ... }` literal match `targetTypeUse` EXACTLY (§5.1)?
   *
   * Exactly means: every required member is supplied, no excess member is
   * supplied, and every unsupplied member is optional or defaulted. Implicit
   * conversions on the supplied VALUES are permitted and deliberately do not
   * affect matching -- this decides which shape the literal takes, not whether
   * the values fit, which the ordinary rules settle afterwards.
   *
   * Returns null when the question does not apply: the target is not a struct,
   * or the literal is positional (an array literal), so the caller can fall
   * through to whatever it did before.
   */
  literalMatchesExactly(
    elements: readonly Semantic.ResolvedLiteralElement[],
    targetTypeUse: Semantic.TypeUseId
  ): boolean | null {
    const resolved = this.resolveAlias(targetTypeUse);
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(resolved).type
    );
    if (def.variant !== Semantic.ENode.StructDatatype) {
      return null;
    }
    if (elements.some((e) => e.key === null)) {
      return null;
    }

    const supplied = new Set(elements.map((e) => e.key as string));
    const defaulted = new Set(def.memberDefaultValues.map((d) => d.memberName));

    let anyMember = false;
    for (const memberId of def.members) {
      const member = this.sr.symbolNodes.get(memberId);
      if (member.variant !== Semantic.ENode.VariableSymbol) {
        continue;
      }
      anyMember = true;
      if (supplied.has(member.name)) {
        supplied.delete(member.name);
        continue;
      }
      // Not supplied: only fine if the struct can fill it in itself. An
      // optional member is given a `none` default at collection, so `defaulted`
      // covers both.
      if (!defaulted.has(member.name)) {
        return false;
      }
    }
    if (!anyMember && elements.length > 0) {
      return false;
    }
    // Anything left over is an excess member, which disqualifies the candidate
    // rather than being dropped: dropping is for a conversion between two
    // KNOWN types (§3.4), while here the excess member is the evidence that
    // this is not the shape the programmer meant.
    return supplied.size === 0;
  }

  /**
   * Which candidate an error should blame when nothing matched (§5.2).
   *
   * "First discriminating member wins": scan the literal's members in WRITTEN
   * order and take the first that exists on exactly one candidate. This is
   * reporting, not selection -- `{ a1: 0, b2: 0 }` and `{ b2: 0, a1: 0 }` both
   * select nothing, and differ only in whom they blame.
   *
   * Null when no member discriminates, so the caller lists candidates instead.
   */
  discriminatingCandidate(
    elements: readonly Semantic.ResolvedLiteralElement[],
    candidates: readonly Semantic.TypeUseId[]
  ): Semantic.TypeUseId | null {
    for (const element of elements) {
      if (element.key === null) {
        continue;
      }
      const owning = candidates.filter((candidate) =>
        this.structHasMember(candidate, element.key as string)
      );
      if (owning.length === 1) {
        return owning[0];
      }
    }
    return null;
  }

  private structHasMember(
    typeUseId: Semantic.TypeUseId,
    name: string
  ): boolean {
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type
    );
    if (def.variant !== Semantic.ENode.StructDatatype) {
      return false;
    }
    return def.members.some((memberId) => {
      const member = this.sr.symbolNodes.get(memberId);
      return (
        member.variant === Semantic.ENode.VariableSymbol && member.name === name
      );
    });
  }

  /**
   * The type an untyped literal would actually be built as.
   *
   * `Foo | none` builds a `Foo`; the nullish part is not a candidate for a
   * literal. Mirrors canBuildUntypedAggregateLiteralAs, which accepts such a
   * union for exactly that reason.
   */
  /**
   * Why this parameter cannot take the untyped `{ ... }` passed at this
   * position, or null if it can (or nothing untyped was passed).
   *
   * Two reasons, in order. The parameter may not be able to take an aggregate
   * literal at ALL -- `real` cannot -- which is what stops `p({})` against
   * `p(real)` and `p(Full)` from matching both. And per §5.1 the parameter's
   * shape may simply not be the one written: a required member missing, or an
   * excess member supplied, puts the candidate out.
   */
  untypedLiteralRejects(
    passed:
      | {
          index: number;
          exprId: Semantic.ExprId | null;
          collectExprId?: Collect.ExprId;
        }
      | undefined,
    signatureParam:
      | { kind: "normal"; type: Semantic.TypeUseId | null }
      | { kind: "param-pack" },
    index: number
  ): string | null {
    if (
      !passed ||
      passed.exprId !== null ||
      passed.collectExprId === undefined ||
      signatureParam.kind === "param-pack" ||
      signatureParam.type === null ||
      !isTypeConcrete(this.sr, signatureParam.type)
    ) {
      return null;
    }
    const literalId = this.untypedAggregateLiteralBehind(passed.collectExprId);
    if (literalId === null) {
      return null;
    }
    const paramText = Semantic.serializeTypeUse(this.sr, signatureParam.type);

    if (!this.canBuildUntypedAggregateLiteralAs(signatureParam.type)) {
      return `Parameter #${index + 1} of type ${paramText} cannot be built from an aggregate literal`;
    }

    const literal = this.sr.cc.exprNodes.get(literalId);
    assert(literal.variant === Collect.ENode.AggregateLiteralExpr);
    // Spreads are resolved first, so overload matching sees the post-spread
    // member set and needs to know nothing about spreading (§6.3). If the
    // spread source's type cannot be resolved here, the candidate simply does
    // not participate rather than being wrongly rejected.
    let resolved: Semantic.ResolvedLiteralElement[];
    try {
      resolved = this.resolveLiteralElements(literal.elements, {});
    } catch (error) {
      if (error instanceof CompletionResult) {
        throw error;
      }
      return null;
    }
    const exactly = this.literalMatchesExactly(
      resolved,
      this.untypedLiteralTargetOf(signatureParam.type)
    );
    if (exactly === false) {
      return `Parameter #${index + 1} of type ${paramText} does not match the members of this literal`;
    }
    return null;
  }

  untypedLiteralTargetOf(typeUseId: Semantic.TypeUseId): Semantic.TypeUseId {
    const resolved = this.resolveAlias(typeUseId);
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(resolved).type
    );
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      const parts = this.nullishPartsOf(resolved);
      const candidates = parts ? parts.remaining : def.members;
      if (candidates.length === 1) {
        return this.untypedLiteralTargetOf(candidates[0]);
      }
    }
    return resolved;
  }

  canBuildUntypedAggregateLiteralAs(typeUseId: Semantic.TypeUseId): boolean {
    const resolved = this.resolveAlias(typeUseId);
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(resolved).type
    );
    if (
      def.variant === Semantic.ENode.StructDatatype ||
      def.variant === Semantic.ENode.FixedArrayDatatype ||
      def.variant === Semantic.ENode.DynamicArrayDatatype
    ) {
      return true;
    }
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      const parts = this.nullishPartsOf(resolved);
      const candidates = parts ? parts.remaining : def.members;
      return (
        candidates.length === 1 &&
        this.canBuildUntypedAggregateLiteralAs(candidates[0])
      );
    }
    return false;
  }

  // The untyped aggregate literal behind a (possibly parenthesised)
  // argument, or null.
  untypedAggregateLiteralBehind(exprId: Collect.ExprId): Collect.ExprId | null {
    const expr = this.sr.cc.exprNodes.get(exprId);
    if (expr.variant === Collect.ENode.ParenthesisExpr) {
      return this.untypedAggregateLiteralBehind(expr.expr);
    }
    if (
      expr.variant === Collect.ENode.AggregateLiteralExpr &&
      expr.structType === null
    ) {
      return exprId;
    }
    return null;
  }

  /**
   * The context a member of an elaborated struct is elaborated in: the
   * struct's own substitutions (its generic parameters bound) over the
   * current context. Overload choice among the members elaborates their
   * signatures in it too (FunctionOverloadChoose's `memberOf`), so they name
   * the struct's generic parameters as the types they are bound to.
   */
  private structMemberContext(structCache: Semantic.StructDef) {
    return {
      context: Semantic.mergeSubstitutionContext(
        structCache.substitutionContext,
        this.currentContext,
        {
          currentScope: this.currentContext.currentScope,
          genericsScope: this.currentContext.currentScope,
          instanceDeps: {
            instanceDependsOn: new Map(),
            structMembersDependOn: new Map(),
            symbolDependsOn: new Map(),
          },
        }
      ),
      inFunction: null,
      inAttemptExpr: null,
    };
  }

  /**
   * Picks the overload a call means. Tiers, each tried only when the one
   * before matched nothing: non-generic overloads whose parameter types are
   * exactly the arguments' types; all overloads, concrete parameters of the
   * same type, mutability allowed to drop; all overloads, concrete parameters
   * reached by implicit conversion; overloads with a parameter pack.
   *
   * A generic overload is a candidate only where its generic parameters can
   * be deduced from the arguments (genericCandidateMisfit): each argument is
   * an instance of its parameter's type (in the implicit-conversion tier it
   * may also convert into a union, or to an explicitly given generic
   * parameter), and each generic parameter comes out as one type. When
   * several candidates of one tier remain, the one more specialized than every
   * other wins (mostSpecializedOverload): `f<T>(v: Box<T>)` over the
   * catch-all `f<T>(v: T)`, and a non-generic overload over a generic one.
   *
   * `explicitGenerics` are the generic arguments written at the call; an
   * overload is a candidate only when it has exactly that many generic
   * parameters, and they stand in for deduction.
   *
   * `memberOf`: the elaborated struct whose members (methods, constructors,
   * operators) the overloads are. Their signatures are elaborated in its
   * context (structMemberContext), so its generic parameters are the types
   * they are bound to; the arguments stay in the caller's context.
   */
  FunctionOverloadChoose(
    overloadGroupId: Collect.SymbolId,
    calledWithArgs: CallArguments | undefined,
    usageSourceLocation: SourceLoc,
    explicitGenerics: Semantic.ExprId[],
    memberOf: Semantic.StructDef | null
  ) {
    const overloadGroup = this.sr.cc.symbolNodes.get(overloadGroupId);
    assert(overloadGroup.variant === Collect.ENode.FunctionOverloadGroupSymbol);

    if (overloadGroup.overloads.size === 1) {
      return [...overloadGroup.overloads][0];
    }

    if (calledWithArgs === undefined) {
      throw new CompilerError(
        `Function '${overloadGroup.name}' is overloaded but not directly called, so there is not enough context to disambiguate the overload. Overloaded functions must be immediately called to disambiguate the call using the given arguments`,
        usageSourceLocation,
        HazeErrorCode.FunctionOverloadedButNotDirectlyCalledSoThere
      );
    }

    const signatureOf = (overloadId: Collect.SymbolId) =>
      memberOf === null
        ? this.elaborateFunctionSignature(overloadId)
        : this.withContext(this.structMemberContext(memberOf), () =>
            this.elaborateFunctionSignature(overloadId)
          );

    const explicitGenericsMismatch = (overload: Collect.FunctionSymbol) =>
      explicitGenerics.length > 0 &&
      overload.generics.length !== explicitGenerics.length
        ? `Has ${overload.generics.length} generic parameters, ${explicitGenerics.length} generic arguments given`
        : null;

    // packsOnly: the last-resort tier that considers only overloads with a
    // parameter pack (they are skipped by every other tier, see below).
    const matchSignatures = (exact: boolean, packsOnly: boolean = false) => {
      const matchingSignatures = [] as {
        matches: boolean;
        signature: Semantic.SymbolId;
        reason: string | null;
      }[];
      for (const overloadId of overloadGroup.overloads) {
        const overload = this.sr.cc.symbolNodes.get(overloadId);
        assert(overload.variant === Collect.ENode.FunctionSymbol);

        const explicitMismatch = explicitGenericsMismatch(overload);
        if (explicitMismatch !== null) {
          matchingSignatures.push({
            matches: false,
            signature: signatureOf(overloadId),
            reason: explicitMismatch,
          });
          continue;
        }

        if (exact && overload.generics.length > 0) {
          matchingSignatures.push({
            matches: false,
            signature: signatureOf(overloadId),
            reason: "Contains generic parameters (exact match not possible)",
          });
          continue;
        }

        const signatureId = signatureOf(overloadId);
        const signature = this.sr.symbolNodes.get(signatureId);
        assert(signature.variant === Semantic.ENode.FunctionSignature);

        // if (signature.parameters.length !== calledWithArgs.length) {
        //   exactCandidateSignatures.push({
        //     matches: false,
        //     signature: signatureId,
        //     reason: `Expects ${signature.parameters.length} arguments instead of ${calledWithArgs.length}`,
        //   });
        //   continue;
        // }

        // A pack overload fits almost any argument list, so it must never
        // shadow a plain overload that a later tier (implicit conversions)
        // would have accepted. Pack overloads are only considered in the
        // packsOnly tier, after every other tier failed.
        const hasPack = funcSymHasParameterPack(this.sr.cc, overloadId);
        if (hasPack !== packsOnly) {
          matchingSignatures.push({
            matches: false,
            signature: signatureId,
            reason: hasPack
              ? "Contains a parameter pack (only considered when no other overload fits)"
              : "Has no parameter pack (pack tier)",
          });
          continue;
        }

        // Calculate the actual number of arguments passed and the highest index
        const argCount = calledWithArgs.length;
        let maxArgIndex = -1;
        for (const arg of calledWithArgs) {
          if (arg.index > maxArgIndex) {
            maxArgIndex = arg.index;
          }
        }

        // If any arguments were passed, maxArgIndex is the highest index
        // Check if we're trying to pass arguments beyond what the signature accepts
        if (
          !hasPack &&
          argCount > 0 &&
          maxArgIndex >= signature.parameters.length
        ) {
          matchingSignatures.push({
            matches: false,
            signature: signatureId,
            reason: "Too many parameters given",
          });
          continue;
        }

        // Count required parameters (non-optional, without defaults)
        const requiredParamCount = overload.parameters.filter((p, _i) => {
          if (p.kind === "param-pack") {
            return false;
          }
          const hasDefault = p.defaultParameterValue !== null;
          const isOptional = p.optional;
          return !(hasDefault || isOptional);
        }).length;

        // Check if we have enough arguments for the required parameters
        // Use argCount (actual number of args) not maxArgIndex + 1
        if (argCount < requiredParamCount) {
          matchingSignatures.push({
            matches: false,
            signature: signatureId,
            reason: `Not enough parameters given (requires ${requiredParamCount}, got ${argCount})`,
          });
          continue;
        }

        let matches = true;
        let reason = null as string | null;
        signature.parameters.forEach((signatureParam, i) => {
          const passed = calledWithArgs.find((a) => a.index === i);
          if (
            !(passed && passed.exprId) ||
            signatureParam.kind === "param-pack"
          ) {
            const literalRejection = this.untypedLiteralRejects(
              passed,
              signatureParam,
              i
            );
            if (literalRejection !== null) {
              matches = false;
              reason = literalRejection;
              return;
            }
            // This parameter is not passed or is not concrete, so hope that the others are enough for a match
            // matches = false;
            // reason = `Parameter #${i + 1} does not have a concrete type`;
            return;
          }
          // Only closure (lambda) signatures ever have a null parameter type (while
          // inference is still pending), and closures are never part of a named
          // overload group -- this function only ever matches overloads of named
          // `fn` declarations, which always have concrete parameter types.
          assert(signatureParam.type !== null);

          const actuallyGivenexpression = this.sr.exprNodes.get(passed.exprId);
          const aUse = this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(actuallyGivenexpression.type)
          );
          const bUse = this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(signatureParam.type)
          );

          // Through the alias: NoInfer<T> and other aliases of generic types
          // are concrete as aliases but hold a generic parameter.
          const parameterIsConcrete = isTypeConcrete(
            this.sr,
            this.sr.e.resolveAlias(signatureParam.type)
          );
          // A parameter type that holds a generic parameter is matched by its
          // shape once all parameters are through (genericCandidateMisfit).
          if (!(exact || parameterIsConcrete)) {
            return;
          }

          if (aUse.type !== bUse.type) {
            matches = false;
            reason = `Parameter #${i + 1} has unrelated type: ${Semantic.serializeTypeUse(
              this.sr,
              actuallyGivenexpression.type
            )} != ${Semantic.serializeTypeUse(this.sr, signatureParam.type)}`;
            return;
          }

          if (aUse.storage !== bUse.storage) {
            matches = false;
            reason = `Parameter #${
              i + 1
            } has mismatching storage class (value / ref / stackref): ${Semantic.serializeTypeUse(
              this.sr,
              actuallyGivenexpression.type
            )} != ${Semantic.serializeTypeUse(this.sr, signatureParam.type)}`;
            return;
          }

          if (exact) {
            if (aUse.mutability !== bUse.mutability) {
              matches = false;
              reason = `Parameter #${i + 1} has mismatching mutability: ${Semantic.serializeTypeUse(
                this.sr,
                actuallyGivenexpression.type
              )} != ${Semantic.serializeTypeUse(this.sr, signatureParam.type)}`;
              return;
            }
          } else {
            if (
              aUse.mutability !== EDatatypeMutability.Mut &&
              bUse.mutability === EDatatypeMutability.Mut
            ) {
              matches = false;
              reason = `Parameter #${
                i + 1
              } cannot implicitly make non-mutable datatype mutable: ${Semantic.serializeTypeUse(
                this.sr,
                actuallyGivenexpression.type
              )} != ${Semantic.serializeTypeUse(this.sr, signatureParam.type)}`;
              return;
            }

            if (
              aUse.mutability !== EDatatypeMutability.Const &&
              bUse.mutability === EDatatypeMutability.Const
            ) {
              matches = false;
              reason = `Parameter #${
                i + 1
              } cannot implicitly make non-const datatype const: ${Semantic.serializeTypeUse(
                this.sr,
                actuallyGivenexpression.type
              )} != ${Semantic.serializeTypeUse(this.sr, signatureParam.type)}`;
              return;
            }
          }
          // Else it fits
        });

        // The exact tier takes no generic overload, the pack tier matches
        // only the parameters before the pack.
        if (matches && !exact && !packsOnly) {
          const misfit = this.genericCandidateMisfit(
            overload,
            signature,
            calledWithArgs,
            explicitGenerics,
            false,
            usageSourceLocation
          );
          if (misfit !== null) {
            matches = false;
            reason = misfit;
          }
        }

        matchingSignatures.push({
          matches: matches,
          signature: signatureId,
          reason: reason,
        });
      }

      return matchingSignatures;
    };

    const exactMatchingSignatures = matchSignatures(true);
    if (exactMatchingSignatures.filter((s) => s.matches).length === 1) {
      const signature = this.sr.symbolNodes.get(
        exactMatchingSignatures.find((s) => s.matches)!.signature
      );
      assert(signature.variant === Semantic.ENode.FunctionSignature);
      return signature.originalFunction;
    }

    // More than one EXACT match is normally a language-design ambiguity -- but
    // it is also the expected shape of one specific, resolvable situation, so
    // this reports rather than asserts.
    //
    // A lambda literal argument is deliberately not decisive during overload
    // matching: its type is not known until the callee is, because whether its
    // parameter is `immediate` decides whether its environment is built on the
    // stack. So a deferred lambda disqualifies NO signature, and when it is the
    // only argument that could tell two overloads apart, both of them match
    // exactly. `assert(cond, () => "...", loc)` against the (bool, str, loc)
    // and (bool, immediate () => str, loc) overloads is exactly that.
    //
    // Reporting AmbiguousOverloadCandidates hands the situation to callExpr,
    // which promotes deferred closures to decisive and retries once -- and on
    // that retry the lambda has a real callable type and picks out a single
    // overload. Asserting here instead crashed the compiler on a call that is
    // not ambiguous at all, it just could not be resolved yet.
    const exactMatches = exactMatchingSignatures.filter((s) => s.matches);
    if (exactMatches.length > 1) {
      let str = `Call to overloaded function '${overloadGroup.name}' is ambiguous: multiple functions match exactly:\n`;
      for (const candidate of exactMatches) {
        const signature = this.sr.symbolNodes.get(candidate.signature);
        assert(signature.variant === Semantic.ENode.FunctionSignature);
        const originalFunction = this.sr.cc.symbolNodes.get(
          signature.originalFunction
        );
        assert(originalFunction.variant === Collect.ENode.FunctionSymbol);
        str += `Candidate at ${
          originalFunction.sourceloc
            ? formatSourceLoc(originalFunction.sourceloc)
            : "?"
        }: ${Semantic.serializeFullSymbolName(this.sr, candidate.signature)}\n`;
      }
      throw new CompilerError(
        str,
        usageSourceLocation,
        HazeErrorCode.AmbiguousOverloadCandidates
      );
    }

    const nonExactMatchingSignatures = matchSignatures(false);
    if (nonExactMatchingSignatures.filter((s) => s.matches).length === 1) {
      const signature = this.sr.symbolNodes.get(
        nonExactMatchingSignatures.find((s) => s.matches)!.signature
      );
      assert(signature.variant === Semantic.ENode.FunctionSignature);
      return signature.originalFunction;
    }
    const nonExactMatches = nonExactMatchingSignatures.filter((s) => s.matches);
    if (nonExactMatches.length > 1) {
      const best = this.mostSpecializedOverload(
        nonExactMatches.map((s) => s.signature),
        calledWithArgs
      );
      if (best !== null) {
        return best;
      }
    }

    // When no exact/non-exact match was found, try a third tier: check whether all
    // arguments can be implicitly converted to the parameter types.  If exactly one
    // overload accepts all arguments under implicit-conversion rules, pick it.
    // Generic overloads take part like in the non-exact tier: a parameter whose
    // type holds a generic parameter is matched by its shape, the concrete ones
    // must convert (`json.stringify<T>(arena, value)` with an Arena for its
    // `allocator: Allocator`). This tier only runs when nothing matched before,
    // so it never changes which overload a call that compiled already picks.
    if (nonExactMatchingSignatures.filter((s) => s.matches).length === 0) {
      const implicitMatchingSignatures = (() => {
        const result = [] as {
          matches: boolean;
          signature: Semantic.SymbolId;
          reason: string | null;
        }[];
        for (const overloadId of overloadGroup.overloads) {
          const overload = this.sr.cc.symbolNodes.get(overloadId);
          assert(overload.variant === Collect.ENode.FunctionSymbol);

          const signatureId = signatureOf(overloadId);
          const signature = this.sr.symbolNodes.get(signatureId);
          assert(signature.variant === Semantic.ENode.FunctionSignature);

          if (funcSymHasParameterPack(this.sr.cc, overloadId)) {
            result.push({
              matches: false,
              signature: signatureId,
              reason: "Contains a parameter pack",
            });
            continue;
          }

          const explicitMismatch = explicitGenericsMismatch(overload);
          if (explicitMismatch !== null) {
            result.push({
              matches: false,
              signature: signatureId,
              reason: explicitMismatch,
            });
            continue;
          }

          const argCount = calledWithArgs!.length;
          let maxArgIndex = -1;
          for (const arg of calledWithArgs!) {
            if (arg.index > maxArgIndex) {
              maxArgIndex = arg.index;
            }
          }

          if (argCount > 0 && maxArgIndex >= signature.parameters.length) {
            result.push({
              matches: false,
              signature: signatureId,
              reason: "Too many parameters given",
            });
            continue;
          }

          const requiredParamCount = overload.parameters.filter((p) => {
            if (p.kind === "param-pack") {
              return false;
            }
            return !(p.defaultParameterValue !== null || p.optional);
          }).length;

          if (argCount < requiredParamCount) {
            result.push({
              matches: false,
              signature: signatureId,
              reason: `Not enough parameters given (requires ${requiredParamCount}, got ${argCount})`,
            });
            continue;
          }

          let matches = true;
          let reason: string | null = null;
          for (const [i, signatureParam] of signature.parameters.entries()) {
            const passed = calledWithArgs!.find((a) => a.index === i);
            if (!passed?.exprId || signatureParam.kind === "param-pack") {
              // A deferred literal is checked here too, not only in the exact
              // tier. This tier used to skip it entirely, so a literal that
              // matched NO candidate exactly still matched every one of them
              // implicitly, and the call was reported as ambiguous rather than
              // as having no candidate at all.
              const literalRejection = this.untypedLiteralRejects(
                passed,
                signatureParam,
                i
              );
              if (literalRejection !== null) {
                matches = false;
                reason = literalRejection;
                break;
              }
              continue;
            }
            // Only closure signatures ever have a null parameter type, and closures
            // are never part of a named overload group.
            assert(signatureParam.type !== null);
            if (
              !isTypeConcrete(
                this.sr,
                this.sr.e.resolveAlias(signatureParam.type)
              )
            ) {
              continue;
            }
            const conversion = Conversion.CanImplicitlyConvert(
              this.sr,
              passed.exprId,
              signatureParam.type,
              ConstraintSet.empty(),
              usageSourceLocation
            );
            if (!conversion.ok) {
              matches = false;
              reason = `Parameter #${i + 1} cannot be implicitly converted: ${conversion.error}`;
              break;
            }
          }
          if (matches) {
            const misfit = this.genericCandidateMisfit(
              overload,
              signature,
              calledWithArgs!,
              explicitGenerics,
              true,
              usageSourceLocation
            );
            if (misfit !== null) {
              matches = false;
              reason = misfit;
            }
          }
          result.push({
            matches: matches,
            signature: signatureId,
            reason: reason,
          });
        }
        return result;
      })();

      if (implicitMatchingSignatures.filter((s) => s.matches).length === 1) {
        const signature = this.sr.symbolNodes.get(
          implicitMatchingSignatures.find((s) => s.matches)!.signature
        );
        assert(signature.variant === Semantic.ENode.FunctionSignature);
        return signature.originalFunction;
      }
      const implicitMatches = implicitMatchingSignatures.filter(
        (s) => s.matches
      );
      if (implicitMatches.length > 1) {
        const best = this.mostSpecializedOverload(
          implicitMatches.map((s) => s.signature),
          calledWithArgs
        );
        if (best !== null) {
          return best;
        }
      }

      if (implicitMatchingSignatures.filter((s) => s.matches).length === 0) {
        // Last tier: overloads with a parameter pack. Their pack parameter
        // accepts anything, so only the non-pack parameters are matched.
        // If several fit, the most specific one wins -- the one whose pack
        // absorbs the fewest arguments (`f(p, fn, ops: ...)` beats
        // `f(p, ops: ...)` when called with a closure), like a non-variadic
        // overload beats a variadic one in C++.
        const packMatches = matchSignatures(false, true).filter(
          (s) => s.matches
        );
        if (packMatches.length >= 1) {
          const scored = packMatches.map((m) => {
            const signature = this.sr.symbolNodes.get(m.signature);
            assert(signature.variant === Semantic.ENode.FunctionSignature);
            const packIndex = signature.parameters.findIndex(
              (p) => p.kind === "param-pack"
            );
            assert(packIndex !== -1);
            return {
              m: m,
              absorbed: Math.max(0, calledWithArgs.length - packIndex),
            };
          });
          const best = Math.min(...scored.map((x) => x.absorbed));
          const winners = scored.filter((x) => x.absorbed === best);
          if (winners.length === 1) {
            const signature = this.sr.symbolNodes.get(winners[0].m.signature);
            assert(signature.variant === Semantic.ENode.FunctionSignature);
            return signature.originalFunction;
          }
        }

        let str = `No candidate for call to overloaded function '${overloadGroup.name}' matches arguments\n`;
        for (const candidate of nonExactMatchingSignatures) {
          const signature = this.sr.symbolNodes.get(candidate.signature);
          assert(signature.variant === Semantic.ENode.FunctionSignature);
          const originalFunction = this.sr.cc.symbolNodes.get(
            signature.originalFunction
          );
          assert(originalFunction.variant === Collect.ENode.FunctionSymbol);
          str += `Candidate at ${
            originalFunction.sourceloc
              ? formatSourceLoc(originalFunction.sourceloc)
              : "?"
          }: ${Semantic.serializeFullSymbolName(this.sr, candidate.signature)} -> `;
          assert(candidate.reason);
          str += `Failed because: ${candidate.reason}\n`;
        }
        throw new CompilerError(
          str,
          usageSourceLocation,
          HazeErrorCode.AmbiguousOverloadCandidates
        );
      }

      let str = `Call to overloaded function '${overloadGroup.name}' is ambiguous: Multiple functions fit the criteria:\n`;
      for (const candidate of implicitMatchingSignatures) {
        if (!candidate.matches) {
          continue;
        }
        const signature = this.sr.symbolNodes.get(candidate.signature);
        assert(signature.variant === Semantic.ENode.FunctionSignature);
        const originalFunction = this.sr.cc.symbolNodes.get(
          signature.originalFunction
        );
        assert(originalFunction.variant === Collect.ENode.FunctionSymbol);
        str += `Candidate at ${
          originalFunction.sourceloc
            ? formatSourceLoc(originalFunction.sourceloc)
            : "?"
        }: ${Semantic.serializeFullSymbolName(this.sr, candidate.signature)}\n`;
      }
      str +=
        "You must use explicit type annotations to disambiguate the call\n";
      throw new CompilerError(
        str,
        usageSourceLocation,
        HazeErrorCode.AmbiguousOverloadNeedsTypeAnnotation
      );
    }

    let str = `Call to overloaded function '${overloadGroup.name}' is ambiguous: Multiple functions fit the criteria:\n`;
    for (const candidate of nonExactMatchingSignatures) {
      if (!candidate.matches) {
        continue;
      }
      const signature = this.sr.symbolNodes.get(candidate.signature);
      assert(signature.variant === Semantic.ENode.FunctionSignature);
      const originalFunction = this.sr.cc.symbolNodes.get(
        signature.originalFunction
      );
      assert(originalFunction.variant === Collect.ENode.FunctionSymbol);
      str += `Candidate at ${
        originalFunction.sourceloc
          ? formatSourceLoc(originalFunction.sourceloc)
          : "?"
      }: ${Semantic.serializeFullSymbolName(this.sr, candidate.signature)}\n`;
    }
    str +=
      "You must use explicit struct initializations in order to disambiguate the call\n";
    throw new CompilerError(
      str,
      usageSourceLocation,
      HazeErrorCode.AmbiguousOverloadNeedsStructInit
    );
  }

  sequenceControlFlow(
    a: Semantic.FlowResult,
    b: Semantic.FlowResult
  ): Semantic.FlowResult {
    const out = Semantic.FlowResult.empty();

    // a is the state from all statements that came before
    // b is the new statement
    out.addAll(a);

    if (out.has(Semantic.FlowType.NoReturn)) {
      // This is actually a bad case when there is code after a noreturn function.
      // It is unreachable and should be stripped but we will just keep it and ignore the problem.
    }

    if (b.has(Semantic.FlowType.Raise)) {
      out.add(Semantic.FlowType.Raise);
    }
    if (b.has(Semantic.FlowType.Return)) {
      out.add(Semantic.FlowType.Return);
    }
    // Break and Continue are exit flows just like Return/Raise: they leave the
    // current scope. They keep propagating outward until the innermost
    // enclosing loop absorbs them (see the loop statements in elaborateStatement).
    if (b.has(Semantic.FlowType.Break)) {
      out.add(Semantic.FlowType.Break);
    }
    if (b.has(Semantic.FlowType.Continue)) {
      out.add(Semantic.FlowType.Continue);
    }

    if (
      b.has(Semantic.FlowType.NoReturn) &&
      !(
        out.has(Semantic.FlowType.Raise) ||
        out.has(Semantic.FlowType.Return) ||
        out.has(Semantic.FlowType.Break) ||
        out.has(Semantic.FlowType.Continue)
      )
    ) {
      out.add(Semantic.FlowType.NoReturn);
    }

    if (!b.has(Semantic.FlowType.Fallthrough)) {
      // b no-fallthrough stops every fallthrough up to this point
      out.remove(Semantic.FlowType.Fallthrough);
    }

    return out;
  }

  /**
   * Runs fn() with the loop nesting level increased by one, so that `break` and
   * `continue` statements elaborated inside know they have an enclosing loop to
   * bind to. Must wrap the elaboration of a loop *body* only -- never the
   * condition or increment expression, which sit outside the loop body in C and
   * cannot contain a break/continue targeting this loop.
   */
  withinLoopBody<T>(fn: () => T): T {
    this.loopDepth++;
    try {
      return fn();
    } finally {
      this.loopDepth--;
    }
  }

  /**
   * Folds the flow result of a loop body into the flow result of the loop
   * statement itself. A loop is the absorption point for Break and Continue:
   * both jump to a place inside/just after this very loop, so neither escapes
   * to the enclosing scope. Return and Raise, on the other hand, do escape and
   * are propagated as-is.
   *
   * The loop statement always keeps Fallthrough. That is intentional even for a
   * body that never falls through (e.g. `while cond { return; }`) because the
   * condition may be false on the very first evaluation, so control can always
   * reach the statement after the loop. Deciding that an infinite loop without
   * a reachable break is NoReturn would need proof that the condition is
   * statically true, which this analysis does not attempt.
   */
  absorbLoopBodyFlow(
    resultFlow: Semantic.FlowResult,
    bodyFlow: Semantic.FlowResult
  ) {
    for (const f of bodyFlow.get()) {
      if (
        f === Semantic.FlowType.Break ||
        f === Semantic.FlowType.Continue ||
        f === Semantic.FlowType.Fallthrough
      ) {
        continue;
      }
      resultFlow.add(f);
    }
    resultFlow.add(Semantic.FlowType.Fallthrough);
  }

  makeAndElaborateBlockScope(
    sourceScopeId: Collect.ScopeId,
    args: { lastExprIsEmit: boolean; unsafe?: boolean }
  ) {
    const sourceScope = this.sr.cc.scopeNodes.get(sourceScopeId);
    assert(
      sourceScope.variant !== Collect.ENode.ModuleScope &&
        sourceScope.variant !== Collect.ENode.UnitScope &&
        sourceScope.variant !== Collect.ENode.FileScope
    );
    const [scope, scopeId] = this.sr.b.addBlockScope(this.sr, {
      variant: Semantic.ENode.BlockScope,
      statements: [],
      emittedExpr: -1 as Semantic.ExprId,
      sourceloc: sourceScope.sourceloc,
    });
    const { flow, writes } = this.elaborateRawBlockScope(
      {
        targetScopeId: scopeId,
        sourceScopeId: sourceScopeId,
        unsafe: args.unsafe ?? false,
      },
      args.lastExprIsEmit
    );
    assert(scope.emittedExpr !== -1);
    return {
      flow: flow,
      scope: scope,
      scopeId: scopeId,
      writes: writes,
    };
  }

  elaborateRawBlockScope(
    args: {
      sourceScopeId: Collect.ScopeId;
      targetScopeId: Semantic.BlockScopeId;
      unsafe: boolean;
    },
    lastExprIsEmit: boolean
  ) {
    const scope = this.sr.cc.scopeNodes.get(args.sourceScopeId);
    assert(scope.variant === Collect.ENode.BlockScope);

    const blockScope = this.sr.blockScopeNodes.get(args.targetScopeId);
    assert(blockScope.variant === Semantic.ENode.BlockScope);

    let blockFlow = Semantic.FlowResult.fallthrough();
    const blockWrites = Semantic.WriteResult.empty();
    this.withScopes(
      {
        currentScope: args.sourceScopeId,
        genericsScope: args.sourceScopeId,
      },
      () => {
        for (const sId of scope.symbols) {
          const sym = this.sr.cc.symbolNodes.get(sId);
          if (sym.variant === Collect.ENode.VariableSymbol) {
            this.elaborateVariableSymbolInScope(sId);
          } else if (sym.variant === Collect.ENode.TypeDefSymbol) {
            this.preElaborateTypeDef(sym);
          } else {
            assert(false);
          }
        }

        const statements = [...scope.statements];
        statements.forEach((sId, index) => {
          assert(this.inFunction);

          let gonnaInstantiateStructWithType: Semantic.TypeUseId | undefined;

          if (
            this.sr.cc.statementNodes.get(sId).variant ===
            Collect.ENode.ReturnStatement
          ) {
            // For return type inference
            gonnaInstantiateStructWithType = this.getFunctionSymbolReturnType(
              this.inFunction
            );
          }

          const {
            flow: statementFlow,
            writes: statementWrites,
            statementId,
          } = this.elaborateStatement(sId, {
            gonnaInstantiateStructWithType: gonnaInstantiateStructWithType,
            unsafe: scope.unsafe || args.unsafe,
          });
          if (!statementId) {
            return;
          }

          const statement = this.sr.statementNodes.get(statementId);
          blockFlow = this.sequenceControlFlow(blockFlow, statementFlow);
          blockWrites.addAll(statementWrites);

          // A scope yields the value of its last expression statement only
          // when that statement carries no trailing semicolon -- `do { x }`
          // yields x, `do { x; }` yields none. The semicolon is the whole
          // rule; nothing else about the statement makes it an emit.
          const collectedStatement = this.sr.cc.statementNodes.get(sId);
          if (
            lastExprIsEmit &&
            statement.variant === Semantic.ENode.ExprStatement &&
            collectedStatement.variant === Collect.ENode.ExprStatement &&
            collectedStatement.emit &&
            index === statements.length - 1 &&
            // If it's void (as by calling a void function at the end), we ignore it, don't emit and
            // later let it be turned into "none" instead.
            !Conversion.isVoidById(
              this.sr,
              this.sr.exprNodes.get(statement.expr).type
            )
          ) {
            blockScope.emittedExpr = statement.expr;
          } else {
            blockScope.statements.push(statementId);
          }
        });
      }
    );

    if (blockScope.emittedExpr === -1) {
      // Still nothing returned, so return "none" which is our replacement for void
      blockScope.emittedExpr = this.sr.b.literalValue(
        {
          type: EPrimitive.none,
        },
        blockScope.sourceloc
      )[1];
    }

    assert(blockScope.emittedExpr !== -1);
    return {
      flow: blockFlow,
      writes: blockWrites,
    };
  }

  /**
   * Why a candidate's generic parameters reject a call, or null: an argument
   * does not fit a parameter type that holds a generic parameter, or the
   * arguments deduce one of the candidate's generic parameters as two
   * different types or not at all, on which inferGenericArgumentsFromCallSite
   * would fail.
   * Every generic parameter a candidate's types name is its own: members of a
   * generic struct are chosen in the struct's context (structMemberContext).
   * `explicitGenerics` are empty or exactly as many as the candidate's generic
   * parameters (FunctionOverloadChoose checks the count). `conversions`: the
   * implicit-conversion tier asks, where an argument may still convert into a
   * union or to an explicitly given generic parameter.
   */
  private genericCandidateMisfit(
    overload: Collect.FunctionSymbol,
    signature: Semantic.FunctionSignature,
    calledWithArgs: CallArguments,
    explicitGenerics: Semantic.ExprId[],
    conversions: boolean,
    sourceloc: SourceLoc
  ): string | null {
    assert(
      explicitGenerics.length === 0 ||
        explicitGenerics.length === overload.generics.length
    );
    const explicit = new Map<Collect.SymbolId, Semantic.ExprId>();
    explicitGenerics.forEach((g, i) => explicit.set(overload.generics[i], g));

    const { deductions, misfit } = this.collectCallSiteDeductions(
      signature,
      calledWithArgs,
      explicit,
      { conversions: conversions },
      sourceloc
    );
    if (misfit !== null) {
      const param = signature.parameters[misfit];
      assert(param.kind === "normal" && param.type !== null);
      return `Parameter #${misfit + 1} does not fit ${Semantic.serializeTypeUse(this.sr, param.type)}`;
    }
    for (const genericId of deductions.keys()) {
      assert(
        overload.generics.includes(genericId),
        "Overload matching met a generic parameter that is not the candidate's own"
      );
    }
    const { types, conflict } = this.resolveGenericDeductions(deductions);
    if (conflict !== null) {
      const genericSym = this.sr.cc.symbolNodes.get(conflict);
      assert(genericSym.variant === Collect.ENode.GenericTypeParameterSymbol);
      return `The arguments deduce generic parameter '${genericSym.name}' as different types`;
    }
    // Without generic arguments at the call, every generic parameter must be
    // deduced. A deferred argument (a lambda) may still deduce one once
    // callExpr promotes it, so then the candidate stays.
    if (
      explicitGenerics.length === 0 &&
      calledWithArgs.every((a) => a.exprId !== null)
    ) {
      const undeduced = overload.generics.find((g) => !types.has(g));
      if (undeduced !== undefined) {
        const genericSym = this.sr.cc.symbolNodes.get(undeduced);
        assert(genericSym.variant === Collect.ENode.GenericTypeParameterSymbol);
        return `The arguments do not deduce generic parameter '${genericSym.name}'`;
      }
    }
    return null;
  }

  /**
   * Of several overloads that all accept a call, the one more specialized
   * than every other, or null. A is at least as specialized as B when B's
   * parameter types accept A's at every position the call passes, each of A's
   * own generic parameters standing for some type and each of B's bound to one
   * type throughout (collectGenericDeductions, A's parameter types as the
   * arguments). More specialized means this holds one way only: `Box<T>` over
   * `T`, `Map<str, V>` over `Map<K, V>`, `f(int)` over `f<T>(T)`,
   * `f<T>(T, T)` over `f<T, U>(T, U)`. Storage and mutability play no part.
   */
  private mostSpecializedOverload(
    signatureIds: Semantic.SymbolId[],
    calledWithArgs: CallArguments
  ): Collect.SymbolId | null {
    const signatures = signatureIds.map((id) => {
      const signature = this.sr.symbolNodes.get(id);
      assert(signature.variant === Semantic.ENode.FunctionSignature);
      return signature;
    });

    const typeDefOf = (typeUseId: Semantic.TypeUseId) =>
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(typeUseId)).type;

    const atLeastAsSpecialized = (
      a: Semantic.FunctionSignature,
      b: Semantic.FunctionSignature
    ) => {
      const bFunc = this.sr.cc.symbolNodes.get(b.originalFunction);
      assert(bFunc.variant === Collect.ENode.FunctionSymbol);
      const deductions: GenericDeductions = new Map();
      for (const arg of calledWithArgs) {
        const pa = a.parameters[arg.index];
        const pb = b.parameters[arg.index];
        // Both took the call, so both have a parameter at every index it
        // passes, and neither has a pack (the pack tier ranks on its own).
        assert(pa?.kind === "normal" && pb?.kind === "normal");
        assert(pa.type !== null && pb.type !== null);
        // B's type as declared, alias included: NoInfer<T> binds nothing.
        if (
          !this.collectGenericDeductions(
            this.sr.typeUseNodes.get(pb.type).type,
            pa.type,
            0,
            arg.index,
            deductions,
            { explicit: new Map(), topLevel: null }
          )
        ) {
          return false;
        }
      }
      return bFunc.generics.every((g) => {
        const found = deductions.get(g) ?? [];
        return found.every(
          (c) => typeDefOf(c.typeUseId) === typeDefOf(found[0].typeUseId)
        );
      });
    };

    for (const candidate of signatures) {
      const beatsAll = signatures.every(
        (other) =>
          other === candidate ||
          (atLeastAsSpecialized(candidate, other) &&
            !atLeastAsSpecialized(other, candidate))
      );
      if (beatsAll) {
        return candidate.originalFunction;
      }
    }
    return null;
  }

  /** Is this declared parameter type the standard library's NoInfer<T>? */
  private isNoInferType(typeUseId: Semantic.TypeUseId): boolean {
    const typeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(typeUseId).type
    );
    return (
      typeDef.variant === Semantic.ENode.TypeAliasDatatype &&
      typeDef.name === "NoInfer"
    );
  }

  /**
   * Walks a parameter's declared type (the pattern) and an argument's type in
   * lockstep. Every generic parameter the pattern names records the type at
   * its position in `out`: that is generic deduction. The result says whether
   * the argument is an instance of the pattern: the same constructor wherever
   * the pattern has one (the same generic struct, the same kind of array, a
   * slice, a reactive or callable type, a union with corresponding members),
   * the identical type wherever the pattern is concrete, and anything where it
   * is a generic parameter. Deduction only collects; overload resolution drops
   * a generic candidate whose argument does not fit, and ranks two candidates
   * by walking one's parameter types against the other's
   * (FunctionOverloadChoose).
   *
   * A walk never stops early where it collects into `out`, so deduction
   * collects the same whether or not the argument fits. A union deduces
   * nothing.
   *
   * `shape.explicit` holds the generic arguments written at the call: their
   * parameters record nothing and fit only their own type. `shape.topLevel` is
   * set by overload matching for the top level of a call argument, the one
   * place an argument can still convert: in the implicit-conversion tier a
   * value converts into a union with a member for it, and to an explicitly
   * given generic parameter like to any concrete parameter.
   */
  private collectGenericDeductions(
    patternTypeDefId: Semantic.TypeDefId,
    argTypeUseId: Semantic.TypeUseId,
    depth: number,
    paramIndex: number,
    out: GenericDeductions,
    shape: GenericShape
  ): boolean {
    const patternDef = this.sr.typeDefNodes.get(patternTypeDefId);
    const resolvedArgTypeUseId = this.sr.e.resolveAlias(argTypeUseId);
    const argTypeUse = this.sr.typeUseNodes.get(resolvedArgTypeUseId);
    const argTypeDef = this.sr.typeDefNodes.get(argTypeUse.type);
    const typeDefOf = (typeUseId: Semantic.TypeUseId) =>
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(typeUseId)).type;
    // Below the top level nothing converts any more.
    const innerShape: GenericShape =
      shape.topLevel === null
        ? shape
        : { explicit: shape.explicit, topLevel: null };
    // One position further in, collecting into the same deductions.
    const inner = (
      patternUseId: Semantic.TypeUseId,
      innerArgTypeUseId: Semantic.TypeUseId
    ) =>
      this.collectGenericDeductions(
        this.sr.typeUseNodes.get(patternUseId).type,
        innerArgTypeUseId,
        depth + 1,
        paramIndex,
        out,
        innerShape
      );
    // A union member against an argument's type, for the shape only.
    const fitsMember = (
      patternUseId: Semantic.TypeUseId,
      innerArgTypeUseId: Semantic.TypeUseId
    ) =>
      this.collectGenericDeductions(
        this.sr.typeUseNodes.get(patternUseId).type,
        innerArgTypeUseId,
        depth + 1,
        paramIndex,
        new Map(),
        innerShape
      );
    // In the implicit-conversion tier, whether the call argument itself
    // converts into one of these union members.
    const convertsIntoMember = (
      members: Semantic.TypeUseId[],
      top: NonNullable<GenericShape["topLevel"]>
    ) =>
      members.some((member) =>
        isTypeConcrete(this.sr, this.sr.e.resolveAlias(member))
          ? Conversion.CanImplicitlyConvert(
              this.sr,
              top.exprId,
              member,
              ConstraintSet.empty(),
              top.sourceloc
            ).ok
          : fitsMember(member, resolvedArgTypeUseId)
      );

    switch (patternDef.variant) {
      case Semantic.ENode.GenericParameterDatatype: {
        const given = shape.explicit.get(patternDef.collectedParameter);
        if (given === undefined) {
          const key = patternDef.collectedParameter;
          if (!out.has(key)) {
            out.set(key, []);
          }
          out.get(key)!.push({
            typeUseId: argTypeUseId,
            depth: depth,
            paramIndex: paramIndex,
          });
          return true;
        }
        const givenExpr = this.sr.exprNodes.get(given);
        if (givenExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
          return false;
        }
        if (shape.topLevel !== null && shape.topLevel.conversions) {
          return Conversion.CanImplicitlyConvert(
            this.sr,
            shape.topLevel.exprId,
            givenExpr.type,
            ConstraintSet.empty(),
            shape.topLevel.sourceloc
          ).ok;
        }
        return typeDefOf(givenExpr.type) === argTypeUse.type;
      }
      case Semantic.ENode.ReactiveDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.ReactiveDatatype &&
          inner(patternDef.wrappedType, argTypeDef.wrappedType)
        );
      }
      case Semantic.ENode.ShallowReactiveDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype &&
          inner(patternDef.wrappedType, argTypeDef.wrappedType)
        );
      }
      case Semantic.ENode.ComputedDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.ComputedDatatype &&
          inner(patternDef.wrappedType, argTypeDef.wrappedType)
        );
      }
      case Semantic.ENode.DeepDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.DeepDatatype &&
          inner(patternDef.originalType, argTypeDef.originalType)
        );
      }
      // `[N]T` binds N, a generic parameter, to the argument's length the
      // way any parameter binds to a type: N's deduction is the length as a
      // literal type (`const 3`), and an N given explicitly must equal it.
      case Semantic.ENode.FixedArrayDatatype: {
        if (argTypeDef.variant !== Semantic.ENode.FixedArrayDatatype) {
          return false;
        }
        if (patternDef.lengthParameter === null) {
          if (patternDef.length !== argTypeDef.length) {
            return false;
          }
        } else {
          const lengthParameter = this.sr.typeDefNodes.get(
            patternDef.lengthParameter
          );
          assert(
            lengthParameter.variant === Semantic.ENode.GenericParameterDatatype
          );
          const lengthType = this.sr.b.literalType(
            { type: EPrimitive.int, unit: null, value: argTypeDef.length },
            argTypeUse.sourceloc
          );
          const given = shape.explicit.get(lengthParameter.collectedParameter);
          if (given !== undefined) {
            if (
              typeDefOf(this.evaluateExpressionToDatatype(given)) !==
              typeDefOf(lengthType)
            ) {
              return false;
            }
          } else {
            const key = lengthParameter.collectedParameter;
            if (!out.has(key)) {
              out.set(key, []);
            }
            out.get(key)!.push({
              typeUseId: lengthType,
              depth: depth + 1,
              paramIndex: paramIndex,
            });
          }
        }
        return inner(patternDef.datatype, argTypeDef.datatype);
      }
      // A tuple pattern, `(A, B)`, matches a tuple of the same length
      // element by element.
      case Semantic.ENode.TupleDatatype: {
        if (
          argTypeDef.variant !== Semantic.ENode.TupleDatatype ||
          patternDef.elements.length !== argTypeDef.elements.length
        ) {
          return false;
        }
        // Every element is walked, so a failing one still leaves the others'
        // deductions recorded, as the struct generics case does.
        let all = true;
        patternDef.elements.forEach((element, i) => {
          if (!inner(element, argTypeDef.elements[i])) {
            all = false;
          }
        });
        return all;
      }
      case Semantic.ENode.DynamicArrayDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
          inner(patternDef.datatype, argTypeDef.datatype)
        );
      }
      case Semantic.ENode.SliceDatatype: {
        return (
          argTypeDef.variant === Semantic.ENode.SliceDatatype &&
          inner(patternDef.datatype, argTypeDef.datatype)
        );
      }
      case Semantic.ENode.CallableDatatype: {
        if (argTypeDef.variant !== Semantic.ENode.CallableDatatype) {
          return false;
        }
        const patternFunc = this.sr.typeDefNodes.get(patternDef.functionType);
        assert(patternFunc.variant === Semantic.ENode.FunctionDatatype);
        const argFunc = this.sr.typeDefNodes.get(argTypeDef.functionType);
        assert(argFunc.variant === Semantic.ENode.FunctionDatatype);
        return this.collectGenericDeductionsFromFunctionTypes(
          patternFunc,
          argFunc,
          depth + 1,
          paramIndex,
          out,
          innerShape
        );
      }
      case Semantic.ENode.FunctionDatatype: {
        if (argTypeDef.variant !== Semantic.ENode.FunctionDatatype) {
          return false;
        }
        return this.collectGenericDeductionsFromFunctionTypes(
          patternDef,
          argTypeDef,
          depth + 1,
          paramIndex,
          out,
          innerShape
        );
      }
      case Semantic.ENode.StructDatatype: {
        // `Box<T>` against a `Box<int>`: the same generic struct, so each of
        // its type arguments deduces from the argument's in the same position.
        if (
          argTypeDef.variant !== Semantic.ENode.StructDatatype ||
          patternDef.originalCollectedSymbol !==
            argTypeDef.originalCollectedSymbol ||
          patternDef.generics.length !== argTypeDef.generics.length
        ) {
          return false;
        }
        let fits = true;
        for (let i = 0; i < patternDef.generics.length; i++) {
          const patternArg = this.sr.exprNodes.get(patternDef.generics[i]);
          const actualArg = this.sr.exprNodes.get(argTypeDef.generics[i]);
          if (patternArg.variant !== Semantic.ENode.DatatypeAsValueExpr) {
            // A value in the pattern (`Buffer<16>`): only the same value fits.
            fits =
              Semantic.canonicalizeGenericExpr(
                this.sr,
                patternDef.generics[i]
              ) ===
                Semantic.canonicalizeGenericExpr(
                  this.sr,
                  argTypeDef.generics[i]
                ) && fits;
            continue;
          }
          const patternArgDefId = typeDefOf(patternArg.type);
          if (actualArg.variant === Semantic.ENode.DatatypeAsValueExpr) {
            fits =
              this.collectGenericDeductions(
                patternArgDefId,
                actualArg.type,
                depth + 1,
                paramIndex,
                out,
                innerShape
              ) && fits;
            continue;
          }
          // A value argument (`Buffer<16>`) deduces nothing. It fits where
          // the pattern names a generic parameter, and where that parameter
          // was given explicitly, only as that same value.
          const patternArgDef = this.sr.typeDefNodes.get(patternArgDefId);
          if (
            patternArgDef.variant !== Semantic.ENode.GenericParameterDatatype
          ) {
            fits = false;
            continue;
          }
          const given = shape.explicit.get(patternArgDef.collectedParameter);
          fits =
            (given === undefined ||
              Semantic.canonicalizeGenericExpr(this.sr, given) ===
                Semantic.canonicalizeGenericExpr(
                  this.sr,
                  argTypeDef.generics[i]
                )) &&
            fits;
        }
        return fits;
      }
      case Semantic.ENode.UntaggedUnionDatatype: {
        if (patternDef.concrete) {
          return argTypeUse.type === patternTypeDefId;
        }
        const top = shape.topLevel;
        if (argTypeDef.variant !== Semantic.ENode.UntaggedUnionDatatype) {
          return (
            top !== null &&
            top.conversions &&
            convertsIntoMember(patternDef.members, top)
          );
        }
        const eachArgMemberFits = argTypeDef.members.every((m) =>
          patternDef.members.some((p) => fitsMember(p, m))
        );
        if (top !== null && top.conversions) {
          // A union widens into one that has a member for each of its own.
          return eachArgMemberFits;
        }
        // An instance has the pattern's members, no more: `T | none` is no
        // `int | str | none`. While a union deduces nothing this cannot
        // change a choice (an explicit T is one type, an undeduced T drops
        // the candidate), so no test can tell it is here.
        return (
          eachArgMemberFits &&
          argTypeDef.members.length === patternDef.members.length &&
          patternDef.members.every((p) =>
            argTypeDef.members.some((m) => fitsMember(p, m))
          )
        );
      }
      case Semantic.ENode.TaggedUnionDatatype: {
        if (patternDef.concrete) {
          return argTypeUse.type === patternTypeDefId;
        }
        if (argTypeDef.variant === Semantic.ENode.TaggedUnionDatatype) {
          return (
            argTypeDef.members.length === patternDef.members.length &&
            argTypeDef.members.every(
              (m, i) =>
                m.tag === patternDef.members[i].tag &&
                fitsMember(patternDef.members[i].type, m.type)
            )
          );
        }
        const top = shape.topLevel;
        return (
          top !== null &&
          top.conversions &&
          convertsIntoMember(
            patternDef.members.map((m) => m.type),
            top
          )
        );
      }
      case Semantic.ENode.TypeAliasDatatype: {
        // An alias is transparent to deduction. NoInfer<T>
        // (stdlib/core/src/util.hz) is matched like a T but deduces nothing.
        return this.collectGenericDeductions(
          typeDefOf(patternDef.targetType),
          argTypeUseId,
          depth,
          paramIndex,
          patternDef.name === "NoInfer" ? new Map() : out,
          shape
        );
      }
      default: {
        // Every constructor that can hold a generic parameter is a case
        // above; what is left is concrete and fits only itself.
        assert(
          "concrete" in patternDef && patternDef.concrete,
          `Generic deduction has no rule for a non-concrete ${Semantic.ENode[patternDef.variant]}`
        );
        return argTypeUse.type === patternTypeDefId;
      }
    }
  }

  private collectGenericDeductionsFromFunctionTypes(
    patternFunc: Semantic.FunctionDatatypeDef,
    argFunc: Semantic.FunctionDatatypeDef,
    depth: number,
    paramIndex: number,
    out: GenericDeductions,
    shape: GenericShape
  ): boolean {
    let fits = patternFunc.parameters.length === argFunc.parameters.length;
    const paramCount = Math.min(
      patternFunc.parameters.length,
      argFunc.parameters.length
    );
    for (let i = 0; i < paramCount; i++) {
      const innerPattern = this.sr.typeUseNodes.get(
        patternFunc.parameters[i].type
      );
      fits =
        this.collectGenericDeductions(
          innerPattern.type,
          argFunc.parameters[i].type,
          depth,
          paramIndex,
          out,
          shape
        ) && fits;
    }
    const returnPattern = this.sr.typeUseNodes.get(patternFunc.returnType);
    fits =
      this.collectGenericDeductions(
        returnPattern.type,
        argFunc.returnType,
        depth,
        paramIndex,
        out,
        shape
      ) && fits;
    return fits;
  }

  // A deferred call argument (not yet elaborated, so its overall type is unknown)
  // may still be a closure literal with some of its own parameters explicitly
  // typed. Those annotations alone can seed generic deduction even though the
  // closure as a whole can't be elaborated yet -- e.g. `foo((a: string, b) =>
  // ...)` passed to `fn foo<T>(cb: (a: T, b: T) => void)`, where T is only ever
  // recoverable from `a`'s own annotation. Once T is deduced this way and
  // substituted into the callee's signature, the normal callableExpr() injection
  // path (run once the argument is actually elaborated, later) fills in `b` from
  // the now-concrete expected type.
  private collectGenericDeductionsFromDeferredClosureParams(
    param: Semantic.FunctionSignature["parameters"][number],
    collectExprId: Collect.ExprId,
    paramIndex: number,
    out: GenericDeductions,
    shape: GenericShape
  ): void {
    if (param.kind !== "normal" || param.type === null) {
      return;
    }

    let expr = this.sr.cc.exprNodes.get(collectExprId);
    while (expr.variant === Collect.ENode.ParenthesisExpr) {
      expr = this.sr.cc.exprNodes.get(expr.expr);
    }
    if (expr.variant !== Collect.ENode.CallableExpr) {
      return;
    }
    const funcSym = this.sr.cc.symbolNodes.get(expr.functionSymbol);
    if (funcSym.variant !== Collect.ENode.FunctionSymbol) {
      return;
    }

    const patternTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(param.type)
    );
    const patternTypeDef = this.sr.typeDefNodes.get(patternTypeUse.type);
    if (patternTypeDef.variant !== Semantic.ENode.CallableDatatype) {
      return;
    }
    const patternFuncTypeDef = this.sr.typeDefNodes.get(
      patternTypeDef.functionType
    );
    if (patternFuncTypeDef.variant !== Semantic.ENode.FunctionDatatype) {
      return;
    }

    funcSym.parameters.forEach((p, j) => {
      if (p.kind !== "normal" || p.type === null) {
        return;
      }
      const patternParam = patternFuncTypeDef.parameters[j];
      if (!patternParam) {
        return;
      }
      const elaboratedType = this.elaborateDatatype(p.type, {
        noSubstituteGenerics: true,
      });
      const patternParamTypeUse = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(patternParam.type)
      );
      // Deduction only: the closure as a whole is checked once elaborated.
      this.collectGenericDeductions(
        patternParamTypeUse.type,
        elaboratedType,
        1,
        paramIndex,
        out,
        shape
      );
    });
  }

  /**
   * Walks every parameter of a signature against the argument passed for it
   * (collectGenericDeductions): the shared first half of generic deduction
   * and of overload matching. `misfit` is the first parameter whose type holds
   * a generic parameter and whose argument does not fit it, or null.
   * `matching` is null for deduction, which ignores the fit; overload
   * matching says whether its tier converts arguments.
   */
  private collectCallSiteDeductions(
    functionSignature: Semantic.FunctionSignature,
    calledWithArgs: CallArguments,
    explicit: ReadonlyMap<Collect.SymbolId, Semantic.ExprId>,
    matching: { conversions: boolean } | null,
    sourceloc: SourceLoc
  ): { deductions: GenericDeductions; misfit: number | null } {
    const deductions: GenericDeductions = new Map();
    let misfit: number | null = null;

    for (let i = 0; i < functionSignature.parameters.length; i++) {
      const param = functionSignature.parameters[i];
      assert(param.kind !== "param-pack");

      const actualArg = calledWithArgs.find((arg) => arg.index === i);
      if (!actualArg) {
        continue;
      }

      // `NoInfer<T>` (stdlib/core/src/util.hz) marks a parameter that follows
      // another one instead of competing with it: it converts like a T but
      // contributes nothing to working out what T is. Checked before the alias
      // is resolved away, because resolving it is exactly what erases the mark.
      // Its argument still has to have a T's shape.
      const noInfer = param.type !== null && this.isNoInferType(param.type);

      if (actualArg.exprId === null) {
        // The argument is deferred (not yet elaborated), so its overall type
        // isn't known -- but if it's a closure with some of its own parameters
        // explicitly typed, those annotations alone can still seed a deduction
        // (e.g. `foo((a: string, b) => ...)` where the callee's generic is only
        // ever recoverable from `a`'s own annotation, nowhere else in the call).
        if (!noInfer) {
          assert(
            actualArg.collectExprId !== undefined,
            "A deferred call argument always carries its collected expression"
          );
          this.collectGenericDeductionsFromDeferredClosureParams(
            param,
            actualArg.collectExprId,
            i,
            deductions,
            { explicit: explicit, topLevel: null }
          );
        }
        continue;
      }

      // A literal deduces its own comptime literal type (`1` is `const 1`).
      // An enum value has none (literalType asserts): its type is the enum.
      const actualExpr = this.sr.exprNodes.get(actualArg.exprId);
      let argTypeUseId: Semantic.TypeUseId;
      if (
        actualExpr.variant === Semantic.ENode.LiteralExpr &&
        actualExpr.literal.type !== "enum"
      ) {
        argTypeUseId = this.sr.b.literalType(actualExpr.literal, sourceloc);
      } else {
        argTypeUseId = actualExpr.type;
      }

      // `param` is the callee's own declared parameter type, which as a type
      // annotation (not a closure literal) is never inferred -- only a lambda's
      // own signature can have a null parameter type, and this signature always
      // belongs to the named function being called, never to a lambda argument.
      assert(param.type !== null);
      const paramTypeUseId = this.sr.e.resolveAlias(param.type);
      const paramTypeUse = this.sr.typeUseNodes.get(paramTypeUseId);
      const fits = this.collectGenericDeductions(
        paramTypeUse.type,
        argTypeUseId,
        0,
        i,
        noInfer ? new Map() : deductions,
        {
          explicit: explicit,
          topLevel:
            matching === null
              ? null
              : {
                  exprId: actualArg.exprId,
                  conversions: matching.conversions,
                  sourceloc: sourceloc,
                },
        }
      );
      if (
        !fits &&
        misfit === null &&
        !isTypeConcrete(this.sr, paramTypeUseId)
      ) {
        misfit = i;
      }
    }

    return { deductions: deductions, misfit: misfit };
  }

  /**
   * The second half of generic deduction: one type per generic parameter from
   * what collectCallSiteDeductions found, by these rules:
   *   1. Among all candidates, keep only those with the minimum depth (direct > wrapped).
   *   2. If all minimum-depth candidates agree on the resolved type → accept.
   *   3. If they disagree → `conflict` names the generic parameter.
   * A generic parameter with no candidate at all is absent from `types`.
   */
  private resolveGenericDeductions(deductions: GenericDeductions): {
    types: Map<Collect.SymbolId, Semantic.TypeUseId>;
    conflict: Collect.SymbolId | null;
  } {
    const types = new Map<Collect.SymbolId, Semantic.TypeUseId>();

    for (const [genericId, candidates] of deductions) {
      // A literal argument deduces its own comptime literal type (`1` binds T
      // to `const 1`, not to `int`), which is a worse answer than a real type
      // deduced from any other position in the same call: `push(items, 1)`
      // must take T from the array. Literal candidates are therefore only used
      // when nothing else deduced that parameter -- and every case this
      // discards was previously either a conflict error or a failed conversion,
      // so no call that used to compile changes meaning.
      const nonLiteralCandidates = candidates.filter(
        (c) =>
          this.sr.typeDefNodes.get(
            this.sr.typeUseNodes.get(this.sr.e.resolveAlias(c.typeUseId)).type
          ).variant !== Semantic.ENode.LiteralDatatype
      );
      const usableCandidates =
        nonLiteralCandidates.length > 0 ? nonLiteralCandidates : candidates;

      const minDepth = Math.min(...usableCandidates.map((c) => c.depth));
      const primaryCandidates = usableCandidates.filter(
        (c) => c.depth === minDepth
      );

      const firstResolved = this.sr.e.resolveAlias(
        primaryCandidates[0].typeUseId
      );
      const allAgree = primaryCandidates.every(
        (c) => this.sr.e.resolveAlias(c.typeUseId) === firstResolved
      );

      if (!allAgree) {
        return { types: types, conflict: genericId };
      }

      types.set(genericId, primaryCandidates[0].typeUseId);
    }

    return { types: types, conflict: null };
  }

  // The call's arguments with every deferred closure elaborated whose
  // parameters left for inference get concrete types from the callee's
  // declared parameter type once `deduced` is substituted into it; null when
  // there is no such closure. A closure that still misses a type stays
  // deferred.
  private elaborateClosuresAgainstDeducedParameters(
    collectedFunc: Collect.FunctionSymbol,
    args: CallArguments,
    deduced: ReadonlyMap<Collect.SymbolId, Semantic.TypeUseId>,
    sourceloc: SourceLoc
  ): CallArguments | null {
    const bound = new Map<Collect.SymbolId, Semantic.ExprId>();
    for (const [g, type] of deduced) {
      bound.set(g, this.sr.b.datatypeUseAsValue(type, sourceloc)[1]);
    }
    let elaboratedAny = false;
    const result = args.map((arg) => {
      if (arg.exprId !== null || arg.collectExprId === undefined) {
        return arg;
      }
      const inferredParams = closureParametersLeftForInference(
        this.sr,
        arg.collectExprId
      );
      const declared = collectedFunc.parameters[arg.index];
      if (
        inferredParams.length === 0 ||
        declared === undefined ||
        declared.kind !== "normal" ||
        declared.type === null
      ) {
        return arg;
      }
      const expected = this.elaborateDeclaredParameterType(
        collectedFunc,
        declared.type,
        bound
      );
      const expectedDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.resolveAlias(expected)).type
      );
      if (expectedDef.variant !== Semantic.ENode.CallableDatatype) {
        return arg;
      }
      const expectedFunc = this.sr.typeDefNodes.get(expectedDef.functionType);
      assert(expectedFunc.variant === Semantic.ENode.FunctionDatatype);
      if (
        !inferredParams.every((i) => {
          const p = expectedFunc.parameters[i];
          return p !== undefined && this.isConcreteType(p.type);
        })
      ) {
        return arg;
      }
      elaboratedAny = true;
      return {
        ...arg,
        exprId: this.sr.e.expr(arg.collectExprId, {
          gonnaInstantiateStructWithType: expected,
          immediateCallable: declared.immediate,
        })[1],
      };
    });
    return elaboratedAny ? result : null;
  }

  // Whether a type holds no generic placeholder anywhere.
  private isConcreteType(typeUseId: Semantic.TypeUseId): boolean {
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type
    );
    assert("concrete" in def, `${Semantic.ENode[def.variant]} has no concreteness`);
    return def.concrete;
  }

  inferGenericArgumentsFromCallSite(
    functionSignatureId: Semantic.SymbolId,
    collectedFunctionSymbolId: Collect.SymbolId,
    inference: Semantic.Inference,
    sourceloc: SourceLoc
  ): Semantic.ExprId[] | null {
    const functionSignature = this.sr.symbolNodes.get(functionSignatureId);
    assert(functionSignature.variant === Semantic.ENode.FunctionSignature);

    const collectedFunc = this.sr.cc.symbolNodes.get(collectedFunctionSymbolId);
    assert(collectedFunc.variant === Collect.ENode.FunctionSymbol);

    if (collectedFunc.generics.length === 0) {
      return null;
    }

    if (!inference?.gonnaCallFunctionWithParameterValues) {
      return null;
    }

    // Deduction only runs when no generic argument was written at the call,
    // and it ignores whether the arguments have their parameters' shapes: a
    // misfit simply deduces nothing there, and the argument's conversion
    // reports it.
    const deduce = (args: CallArguments) =>
      this.resolveGenericDeductions(
        this.collectCallSiteDeductions(
          functionSignature,
          args,
          new Map(),
          null,
          sourceloc
        ).deductions
      );
    let { types: inferredTypes, conflict } = deduce(
      inference.gonnaCallFunctionWithParameterValues
    );

    // A generic only a closure's result reveals (`map`'s U) while the
    // closure's parameters come from the other arguments (`map`'s T): the
    // closure is elaborated against the parameter types deduced so far, and
    // its type deduces the rest. This elaboration only feeds deduction; the
    // call elaborates the closure again against the substituted signature.
    if (
      conflict === null &&
      collectedFunc.generics.some((g) => !inferredTypes.has(g))
    ) {
      const withClosures = this.elaborateClosuresAgainstDeducedParameters(
        collectedFunc,
        inference.gonnaCallFunctionWithParameterValues,
        inferredTypes,
        sourceloc
      );
      if (withClosures !== null) {
        ({ types: inferredTypes, conflict } = deduce(withClosures));
      }
    }
    if (conflict !== null) {
      const genericSym = this.sr.cc.symbolNodes.get(conflict);
      assert(genericSym.variant === Collect.ENode.GenericTypeParameterSymbol);
      throw new CompilerError(
        `Conflicting deductions for generic parameter '${genericSym.name}' of function '${collectedFunc.name}'. Please specify it explicitly.`,
        sourceloc,
        HazeErrorCode.ConflictingDeductionsGenericParameterFunctionPleaseSpecifyIt
      );
    }

    // Verify every generic parameter was covered and build the result.
    const inferredGenericArgs: Semantic.ExprId[] = [];
    for (const genericParamSymbolId of collectedFunc.generics) {
      const inferredType = inferredTypes.get(genericParamSymbolId);
      if (!inferredType) {
        const genericSym = this.sr.cc.symbolNodes.get(genericParamSymbolId);
        assert(genericSym.variant === Collect.ENode.GenericTypeParameterSymbol);
        throw new GenericDeductionIncompleteError(
          `Could not infer generic parameter '${genericSym.name}' for function '${collectedFunc.name}'. Please specify it explicitly.`,
          sourceloc,
          HazeErrorCode.CouldNotInferGenericParameterFunctionPleaseSpecify
        );
      }

      const typeAsExpr = this.sr.b.datatypeUseAsValue(inferredType, sourceloc);
      inferredGenericArgs.push(typeAsExpr[1]);
    }

    return inferredGenericArgs;
  }

  // ── The hidden context (Axiom C209, C390-C406) ────────────────────────────
  //
  // Every Haze function and lambda has an implicit variable `context`
  // (collected by SymbolCollection's defineContextVariable, like `this`). It is
  // a value of the core `Context` type (stdlib/core/src/context.hz): reading it
  // copies, writing a member or the whole value goes through to the current
  // context, and no reference to it can be formed. Lowering turns it into the
  // hidden context pointer every Haze function receives. `extern C` functions
  // have none.

  // The core context struct (`hzstd_context_t`, aliased as `Context`): its
  // Collect typedef, its Semantic typedef and the value type every `context`
  // has. null in a build without the core module; resolved once.
  private coreContext:
    | {
        collectTypeDef: Collect.TypeDefId;
        typeDef: Semantic.TypeDefId;
        typeUse: Semantic.TypeUseId;
      }
    | null
    | undefined = undefined;

  coreContextType() {
    if (this.coreContext !== undefined) {
      return this.coreContext;
    }
    this.coreContext = null;
    const structSymbolId = Semantic.tryFindBuiltinSymbolByName(
      this.sr,
      "hzstd_context_t",
      null
    );
    if (structSymbolId === null) {
      return null;
    }
    const structSymbol = this.sr.cc.symbolNodes.get(structSymbolId);
    if (structSymbol.variant !== Collect.ENode.TypeDefSymbol) {
      return null;
    }
    const [structTypeDef, valueTypeDef] = this.withContext(
      {
        context: Semantic.makeElaborationContext({
          currentScope: this.sr.cc.moduleScopeId,
          genericsScope: this.sr.cc.moduleScopeId,
          constraints: ConstraintSet.empty(),
        }),
        inAttemptExpr: null,
        inFunction: null,
      },
      () => {
        const symbol = this.sr.symbolNodes.get(
          this.elaborateTypeDef(structSymbol, [], structSymbol.sourceloc)
        );
        assert(symbol.variant === Semantic.ENode.TypeDefSymbol);
        // `context` is a `Context`, so diagnostics say so rather than
        // naming the C struct.
        const aliasSymbolId = Semantic.tryFindBuiltinSymbolByName(
          this.sr,
          "Context",
          null
        );
        const aliasSymbol =
          aliasSymbolId === null
            ? null
            : this.sr.cc.symbolNodes.get(aliasSymbolId);
        if (
          aliasSymbol?.variant === Collect.ENode.TypeDefSymbol &&
          this.sr.cc.typeDefNodes.get(aliasSymbol.typeDef).variant ===
            Collect.ENode.AliasDef
        ) {
          const aliasTypeDef = this.elaborateTypeDefAlias(
            aliasSymbol.typeDef,
            []
          )[1];
          const aliasUse = makeTypeUse(
            this.sr,
            aliasTypeDef,
            EDatatypeMutability.Default,
            EStorageClass.Value,
            structSymbol.sourceloc
          )[1];
          if (
            this.sr.typeUseNodes.get(this.resolveAlias(aliasUse)).type ===
            symbol.datatype
          ) {
            return [symbol.datatype, aliasTypeDef] as const;
          }
        }
        return [symbol.datatype, symbol.datatype] as const;
      }
    );
    this.coreContext = {
      collectTypeDef: structSymbol.typeDef,
      typeDef: structTypeDef,
      typeUse: makeTypeUse(
        this.sr,
        valueTypeDef,
        EDatatypeMutability.Default,
        EStorageClass.Value,
        structSymbol.sourceloc
      )[1],
    };
    return this.coreContext;
  }

  // Is this type (through aliases) the core `Context`?
  isCoreContextType(typeUseId: Semantic.TypeUseId): boolean {
    const core = this.coreContextType();
    return (
      core !== null &&
      this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type ===
        core.typeDef
    );
  }

  // Does this collected symbol name the core `Context` type, directly or
  // through aliases? Decided on the collected symbols, without elaborating
  // the callee, so it is safe to ask about any `X.init(...)`.
  isCoreContextCollectSymbol(symbolId: Collect.SymbolId): boolean {
    let symbol = this.sr.cc.symbolNodes.get(symbolId);
    if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
      return false;
    }
    const def = this.sr.cc.typeDefNodes.get(symbol.typeDef);
    if (def.variant === Collect.ENode.AliasDef) {
      if (def.generics.length > 0) {
        return false;
      }
      const target = this.resolveAliasTarget(symbol.typeDef);
      if (target.kind !== "symbol" || target.generics.length > 0) {
        return false;
      }
      symbol = this.sr.cc.symbolNodes.get(target.symbolId);
      if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
        return false;
      }
    } else if (def.variant !== Collect.ENode.StructTypeDef) {
      return false;
    }
    const core = this.coreContextType();
    return core !== null && symbol.typeDef === core.collectTypeDef;
  }

  // Elaborates the implicit `context` of a Haze function or lambda into its
  // own context's variable map. It is not a parameter: it is the hidden
  // context pointer, which lowering passes first.
  elaborateContextVariable(
    func: Collect.FunctionSymbol,
    functionSymbolId: Semantic.SymbolId,
    context: Semantic.ElaborationContext
  ) {
    if (!func.functionScope) {
      return;
    }
    const functionScope = this.sr.cc.scopeNodes.get(func.functionScope);
    assert(functionScope.variant === Collect.ENode.FunctionScope);
    for (const sId of functionScope.symbols) {
      const collected = this.sr.cc.symbolNodes.get(sId);
      if (
        collected.variant !== Collect.ENode.VariableSymbol ||
        collected.variableContext !== EVariableContext.ContextReference
      ) {
        continue;
      }
      const core = this.coreContextType();
      const [, variableId] = this.sr.b.addSymbol(this.sr, {
        variant: Semantic.ENode.VariableSymbol,
        export: false,
        extern: EExternLanguage.None,
        mutability: EVariableMutability.Default,
        name: collected.name,
        sourceloc: collected.sourceloc,
        memberOfStruct: null,
        parentSymbolId: functionSymbolId,
        comptime: false,
        comptimeValue: null,
        variableContext: EVariableContext.ContextReference,
        requiresHoisting: false,
        // A build without the core module has no Context type; `context`
        // is then unusable (see symbolValue), everything else still works.
        type: core?.typeUse ?? null,
        concrete: true,
      });
      context.elaboratedVariables.set(sId, variableId);
      return;
    }
  }

  // `context` named where no implicit `context` is in scope: inside an
  // `extern C` function (H7219), or outside of any function.
  contextNotAvailable(sourceloc: SourceLoc): CompilerError {
    let scopeId = this.currentContext.currentScope;
    for (let guard = 0; guard < 10000; guard++) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      if (scope.variant === Collect.ENode.FunctionScope) {
        const owner = this.sr.cc.symbolNodes.get(scope.owningSymbol);
        if (
          owner.variant === Collect.ENode.FunctionSymbol &&
          owner.extern === EExternLanguage.Extern_C
        ) {
          return new CompilerError(
            `'context' does not exist in the 'extern C' function '${owner.name}': C calls it without a context. To run Haze code from it, take a 'Context' parameter and use 'Context.init(ctx, () => { ... })'.`,
            sourceloc,
            HazeErrorCode.ContextInExternCFunction
          );
        }
        break;
      }
      if (scope.variant === Collect.ENode.ModuleScope) {
        break;
      }
      scopeId = scope.parentScope;
    }
    return new CompilerError(
      `'context' only exists inside a Haze function`,
      sourceloc,
      HazeErrorCode.SymbolWasNotDeclaredThisScope
    );
  }

  // The implicit `context` an expression names, looking through member
  // accesses and subscripts on it (all of which designate storage inside the
  // current context), or null.
  contextVariableBehind(exprId: Semantic.ExprId): Semantic.SymbolId | null {
    let id = exprId;
    for (let guard = 0; guard < 64; guard++) {
      const e = this.sr.exprNodes.get(id);
      switch (e.variant) {
        case Semantic.ENode.SymbolValueExpr: {
          const symbol = this.sr.symbolNodes.get(e.symbol);
          return symbol.variant === Semantic.ENode.VariableSymbol &&
            symbol.variableContext === EVariableContext.ContextReference
            ? e.symbol
            : null;
        }
        case Semantic.ENode.MemberAccessExpr:
        case Semantic.ENode.ArraySubscriptExpr:
        case Semantic.ENode.UnionToValueCastExpr:
          id = e.expr;
          continue;
        default:
          return null;
      }
    }
    return null;
  }

  // `Context()`: the only way to make a context (C398). An ordinary call of
  // the C function behind it, so it needs no context and is legal in an
  // `extern C` body.
  contextConstructorCall(
    argumentCount: number,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    if (argumentCount !== 0) {
      throw new CompilerError(
        `Context() takes no arguments: a context is made only by 'Context()', which gives the defaults, or by copying one`,
        sourceloc,
        HazeErrorCode.ThisCallRequiresArgumentsButWereGiven
      );
    }
    if (!this.inFunction) {
      throw new CompilerError(
        "Function calls are not allowed here. Struct member default values, global constant initializers, and other compile-time contexts cannot contain function calls.",
        sourceloc,
        HazeErrorCode.FunctionCallsAreNotAllowedHereStructMember
      );
    }
    const defaultFnId = Semantic.tryFindBuiltinSymbolByName(
      this.sr,
      "ffi.hzstd_context_default",
      sourceloc
    );
    if (defaultFnId === null) {
      throw new InternalError(
        "Context() needs ffi.hzstd_context_default from the core module"
      );
    }
    const [, calleeId] = this.explicitSymbolValue(
      defaultFnId,
      [],
      undefined,
      null,
      sourceloc
    );
    return this.sr.b.callExpr(calleeId, [], this.inFunction, sourceloc);
  }

  // `context.clone(body)` (initValue null; C396, C397) and
  // `Context.init(value, body)` (C401): runs `body`, a callable with no
  // parameters, under a new context that lives in the calling frame, and
  // yields its value. `body` is used like an `immediate` argument: it runs
  // inside the expression, so a lambda literal gets its env on the stack and
  // sees the narrowings in effect here.
  contextScopeExpr(
    what: string,
    initValueArg: Collect.ExprId | null,
    bodyArg: Collect.ExprId,
    inference: Semantic.Inference,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const core = this.coreContextType();
    assert(core);
    if (!this.inFunction) {
      throw new CompilerError(
        `${what}() is not allowed here: it runs code, which only a function can do`,
        sourceloc,
        HazeErrorCode.FunctionCallsAreNotAllowedHereStructMember
      );
    }
    const inFunction = this.inFunction;

    let initValueId: Semantic.ExprId | null = null;
    if (initValueArg !== null) {
      const [, valueId] = this.expr(initValueArg, {
        gonnaInstantiateStructWithType: core.typeUse,
        unsafe: inference?.unsafe,
      });
      initValueId = Conversion.MakeConversionOrThrow(
        this.sr,
        valueId,
        core.typeUse,
        this.currentContext.constraints,
        this.sr.cc.exprNodes.get(initValueArg).sourceloc ?? sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
    }

    const [body, bodyId] = this.expr(bodyArg, {
      unsafe: inference?.unsafe,
      immediateCallable: true,
    });
    const bodyLoc = this.sr.cc.exprNodes.get(bodyArg).sourceloc ?? sourceloc;
    const bodyTypeText = Semantic.serializeTypeUse(this.sr, body.type);
    const bodyDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(body.type)).type
    );
    const functionTypeDef =
      bodyDef.variant === Semantic.ENode.CallableDatatype
        ? this.sr.typeDefNodes.get(bodyDef.functionType)
        : bodyDef;
    if (functionTypeDef.variant === Semantic.ENode.DeferredFunctionDatatype) {
      throw new CompilerError(
        `Function ${Semantic.serializeExpr(this.sr, bodyId)} is not fully elaborated yet. If it is part of a recursive call chain, it requires a "fn foo(): T :: final" annotation and if required an explicit return type.`,
        bodyLoc,
        HazeErrorCode.FunctionNotFullyElaboratedYetIfItPart,
        this.buildElaborationPathFromCurrentContext()
      );
    }
    if (
      functionTypeDef.variant !== Semantic.ENode.FunctionDatatype ||
      functionTypeDef.parameters.length !== 0 ||
      functionTypeDef.vararg
    ) {
      throw new CompilerError(
        `${what}() runs a closure under the new context: its last argument must be a callable without parameters, like '() => { ... }', but it is '${bodyTypeText}'`,
        bodyLoc,
        HazeErrorCode.NoSuitableConversionFound
      );
    }
    if (functionTypeDef.externC) {
      throw new CompilerError(
        `${what}() runs a closure under the new context, but '${bodyTypeText}' is an 'extern C' function, which has no context`,
        bodyLoc,
        HazeErrorCode.NoSuitableConversionFound
      );
    }

    // Never retained: a callable parameter handed over is not an escape, and
    // a lambda literal's env lives in the calling frame.
    this.consumeParamUse(bodyId);
    const literalId = this.callableLiteralBehind(bodyId);
    if (literalId !== null) {
      const literal = this.sr.exprNodes.get(literalId);
      assert(literal.variant === Semantic.ENode.CallableExpr);
      literal.stackEnv = true;
      this.consumeLambdaCaptures(literalId);
    }

    const flow = Semantic.FlowResult.empty();
    const writes = Semantic.WriteResult.empty();
    for (const id of initValueId === null ? [bodyId] : [initValueId, bodyId]) {
      const e = this.sr.exprNodes.get(id);
      flow.addAll(e.flow);
      writes.addAll(e.writes);
    }
    flow.remove(Semantic.FlowType.Fallthrough);
    flow.add(
      functionTypeDef.requires.noreturn
        ? Semantic.FlowType.NoReturn
        : Semantic.FlowType.Fallthrough
    );

    // What runs under the context is not known here, like any call.
    const functionSymbol = this.sr.symbolNodes.get(inFunction);
    assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
    functionSymbol.isImpure = true;

    return this.sr.b.addExpr<Semantic.ContextScopeExpr>(this.sr, {
      variant: Semantic.ENode.ContextScopeExpr,
      instanceIds: [],
      initValue: initValueId,
      body: bodyId,
      type: functionTypeDef.returnType,
      isTemporary: true,
      sourceloc: sourceloc,
      flow: flow,
      writes: writes,
    });
  }

  // `context.clone(...)` / `Context.init(...)` (both intrinsics on the
  // context), or null when the call is something else.
  tryContextIntrinsicCall(
    callExpr: Collect.ExprCallExpr,
    callee: Collect.MemberAccessExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] | null {
    if (
      callee.memberName !== CONTEXT_CLONE_CALL &&
      callee.memberName !== CONTEXT_INIT_CALL
    ) {
      return null;
    }
    const object = this.sr.cc.exprNodes.get(callee.expr);
    if (
      object.variant !== Collect.ENode.SymbolValueExpr ||
      object.genericArgs.length !== 0
    ) {
      return null;
    }

    if (
      callee.memberName === CONTEXT_CLONE_CALL &&
      object.name === CONTEXT_VARIABLE_NAME
    ) {
      // Resolves the name like any read: H7219 in an `extern C` function.
      const [, contextId] = this.expr(callee.expr, undefined);
      if (this.contextVariableBehind(contextId) === null) {
        return null;
      }
      if (callee.genericArgs.length !== 0 || callExpr.arguments.length !== 1) {
        throw new CompilerError(
          `context.clone() takes exactly one argument: the closure to run under a copy of the current context, like 'context.clone(() => { ... })'`,
          callExpr.sourceloc,
          HazeErrorCode.ThisCallRequiresArgumentsButWereGiven
        );
      }
      return this.contextScopeExpr(
        "context.clone",
        null,
        callExpr.arguments[0],
        inference,
        callExpr.sourceloc
      );
    }

    if (callee.memberName === CONTEXT_INIT_CALL) {
      const found = Semantic.tryLookupSymbol(this.sr, object.name, {
        startLookupInScope: this.currentContext.currentScope,
        sourceloc: object.sourceloc,
      });
      if (
        !found ||
        found.type !== "collect" ||
        !this.isCoreContextCollectSymbol(found.id)
      ) {
        return null;
      }
      if (callee.genericArgs.length !== 0 || callExpr.arguments.length !== 2) {
        throw new CompilerError(
          `Context.init() takes exactly two arguments: the context value to start from and the closure to run under it, like 'Context.init(ctx, () => { ... })'`,
          callExpr.sourceloc,
          HazeErrorCode.ThisCallRequiresArgumentsButWereGiven
        );
      }
      return this.contextScopeExpr(
        "Context.init",
        callExpr.arguments[0],
        callExpr.arguments[1],
        inference,
        callExpr.sourceloc
      );
    }

    return null;
  }

  // An `extern C` function has no context (C402), so nothing in its body may
  // need one (H7220): no call of Haze code, which receives the caller's
  // context, and no runtime entry that can run Haze code (reading a
  // computed, writing a reactive). Lambdas written in the body are Haze
  // functions with their own context and are not entered; running them, or
  // any Haze code, under a context is what `Context.init` is for.
  checkExternCBodyNeedsNoContext(fn: Semantic.FunctionSymbol) {
    if (fn.scope === null) {
      return;
    }
    const fail = (what: string, sourceloc: SourceLoc): never => {
      throw new CompilerError(
        `${what} needs a context, which the 'extern C' function '${fn.name}' does not have. Take a 'Context' parameter and run Haze code under it: 'Context.init(ctx, () => { ... })'.`,
        sourceloc ?? fn.sourceloc,
        HazeErrorCode.ContextNeededInExternCFunction
      );
    };
    const typeDefOf = (typeUseId: Semantic.TypeUseId) =>
      this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type
      );
    const calleeName = (calleeId: Semantic.ExprId): string => {
      const callee = this.sr.exprNodes.get(calleeId);
      if (callee.variant === Semantic.ENode.SymbolValueExpr) {
        return `'${Semantic.serializeFullSymbolName(this.sr, callee.symbol)}'`;
      }
      if (
        callee.variant === Semantic.ENode.CallableExpr &&
        callee.envType?.type === "method"
      ) {
        return `'${Semantic.serializeFullSymbolName(this.sr, callee.functionSymbol)}'`;
      }
      return `'${Semantic.serializeExpr(this.sr, calleeId)}'`;
    };

    // Expressions can be shared between parents (a default argument, an
    // argument reused by a dispatch); each is checked once.
    const seen = new Set<Semantic.ExprId>();
    const block = (blockId: Semantic.BlockScopeId) => {
      const scope = this.sr.blockScopeNodes.get(blockId);
      scope.statements.forEach(statement);
      if (scope.emittedExpr) {
        expr(scope.emittedExpr);
      }
    };
    const statement = (statementId: Semantic.StatementId) => {
      const s = this.sr.statementNodes.get(statementId);
      switch (s.variant) {
        case Semantic.ENode.InlineCStatement:
        case Semantic.ENode.BreakStatement:
        case Semantic.ENode.ContinueStatement:
          return;
        case Semantic.ENode.ReturnStatement:
          if (s.expr) {
            expr(s.expr);
          }
          return;
        case Semantic.ENode.RaiseStatement:
          expr(s.expr);
          return;
        case Semantic.ENode.VariableStatement:
          if (s.value) {
            expr(s.value);
          }
          return;
        case Semantic.ENode.ExprStatement:
          expr(s.expr);
          return;
        case Semantic.ENode.IfStatement:
          expr(s.condition);
          block(s.thenBlock);
          for (const e of s.elseIfs) {
            expr(e.condition);
            block(e.thenBlock);
          }
          if (s.else) {
            block(s.else);
          }
          return;
        case Semantic.ENode.WhileStatement:
          expr(s.condition);
          block(s.thenBlock);
          return;
        case Semantic.ENode.ForStatement:
          if (s.initStatement !== null) {
            statement(s.initStatement);
          }
          if (s.loopCondition !== null) {
            expr(s.loopCondition);
          }
          if (s.loopIncrement !== null) {
            expr(s.loopIncrement);
          }
          block(s.body);
          return;
        case Semantic.ENode.ForEachStatement: {
          expr(s.arrayExpr);
          // Each element is read through every Reactive/Computed layer it
          // has; a computed one is evaluated, which can run Haze code.
          const arrayDef = typeDefOf(this.sr.exprNodes.get(s.arrayExpr).type);
          if (
            arrayDef.variant === Semantic.ENode.FixedArrayDatatype ||
            arrayDef.variant === Semantic.ENode.DynamicArrayDatatype
          ) {
            let elementDef = typeDefOf(arrayDef.datatype);
            for (let guard = 0; guard < 64; guard++) {
              if (elementDef.variant === Semantic.ENode.ComputedDatatype) {
                fail("Iterating over computed values", s.sourceloc);
              }
              if (
                elementDef.variant !== Semantic.ENode.ReactiveDatatype &&
                elementDef.variant !== Semantic.ENode.ShallowReactiveDatatype
              ) {
                break;
              }
              elementDef = typeDefOf(elementDef.wrappedType);
            }
          }
          block(s.body);
          return;
        }
        default: {
          const unhandled: never = s;
          assert(false, `${(unhandled as Semantic.Statement).variant}`);
        }
      }
    };
    const expr = (exprId: Semantic.ExprId) => {
      if (seen.has(exprId)) {
        return;
      }
      seen.add(exprId);
      const e = this.sr.exprNodes.get(exprId);
      switch (e.variant) {
        case Semantic.ENode.SymbolValueExpr:
        case Semantic.ENode.IntrinsicSymbol:
        case Semantic.ENode.DatatypeAsValueExpr:
        case Semantic.ENode.UnionTagReferenceExpr:
        case Semantic.ENode.LiteralExpr:
          return;

        case Semantic.ENode.ExprCallExpr: {
          const calleeDef = typeDefOf(this.sr.exprNodes.get(e.calledExpr).type);
          if (
            calleeDef.variant === Semantic.ENode.CallableDatatype ||
            (calleeDef.variant === Semantic.ENode.FunctionDatatype &&
              !calleeDef.externC)
          ) {
            fail(`Calling ${calleeName(e.calledExpr)}`, e.sourceloc);
          }
          expr(e.calledExpr);
          e.arguments.forEach(expr);
          return;
        }
        case Semantic.ENode.ComputedReadExpr:
          return fail("Reading a computed value", e.sourceloc);
        case Semantic.ENode.ReactiveWriteExpr:
          return fail("Writing a reactive value", e.sourceloc);
        case Semantic.ENode.ContextScopeExpr:
          if (e.initValue === null) {
            return fail("context.clone()", e.sourceloc);
          }
          // The body runs under the context Context.init sets up.
          expr(e.initValue);
          expr(e.body);
          return;
        case Semantic.ENode.CallableExpr:
          // Making a closure needs no context; its body is a function of its
          // own, run by whoever calls it.
          if (e.envValue?.type === "method") {
            expr(e.envValue.thisExpr);
          } else if (e.envValue?.type === "lambda") {
            e.envValue.captures.forEach((c) => expr(c.value));
          }
          return;

        case Semantic.ENode.MemberAccessExpr:
        case Semantic.ENode.AddressOfExpr:
        case Semantic.ENode.DereferenceExpr:
        case Semantic.ENode.ExplicitCastExpr:
        case Semantic.ENode.UnaryExpr:
        case Semantic.ENode.ValueToUnionCastExpr:
        case Semantic.ENode.UnionToValueCastExpr:
        case Semantic.ENode.UnionToUnionCastExpr:
        case Semantic.ENode.UnionTagCheckExpr:
        case Semantic.ENode.AttemptErrorPropagationExpr:
        case Semantic.ENode.PreIncrExpr:
        case Semantic.ENode.PostIncrExpr:
          expr(e.expr);
          return;
        case Semantic.ENode.SizeofExpr:
        case Semantic.ENode.AlignofExpr:
          expr(e.valueExpr);
          return;
        case Semantic.ENode.ReactiveReadExpr:
          expr(e.value);
          return;
        case Semantic.ENode.BlockScopeExpr:
          block(e.block);
          return;
        case Semantic.ENode.ExprAssignmentExpr:
          expr(e.target);
          expr(e.value);
          return;
        case Semantic.ENode.BinaryExpr:
          expr(e.left);
          expr(e.right);
          return;
        case Semantic.ENode.TernaryExpr:
          expr(e.condition);
          expr(e.thenExpr);
          expr(e.else);
          return;
        case Semantic.ENode.AttemptExpr:
          expr(e.attemptScopeExpr);
          if (e.elseScopeExpr !== null) {
            expr(e.elseScopeExpr);
          }
          if (e.recoverScopeExpr !== null) {
            expr(e.recoverScopeExpr);
          }
          return;
        case Semantic.ENode.UnionMemberSelectExpr:
          expr(e.union);
          for (const branch of e.branches) {
            if (branch.condition !== null) {
              expr(branch.condition);
            }
            expr(branch.value);
          }
          return;
        case Semantic.ENode.StructLiteralExpr:
          e.assign.forEach((a) => expr(a.value));
          if (e.allocator !== null) {
            expr(e.allocator);
          }
          return;
        case Semantic.ENode.ArrayLiteralExpr:
          e.elements.forEach(expr);
          if (e.allocator !== null) {
            expr(e.allocator);
          }
          return;
        case Semantic.ENode.ArraySubscriptExpr:
          expr(e.expr);
          e.indices.forEach(expr);
          return;
        case Semantic.ENode.ArraySliceExpr:
          expr(e.expr);
          for (const index of e.indices) {
            if (index.start !== null) {
              expr(index.start);
            }
            if (index.end !== null) {
              expr(index.end);
            }
          }
          return;
        case Semantic.ENode.StringSubscriptExpr:
          expr(e.expr);
          expr(e.index);
          return;
        case Semantic.ENode.StringConstructExpr:
          expr(e.value.data);
          expr(e.value.length);
          return;
        default: {
          const unhandled: never = e;
          assert(false, `${(unhandled as Semantic.Expression).variant}`);
        }
      }
    };

    // Default arguments are evaluated by the caller and are part of each
    // call's arguments, so a call made here is checked with its defaults.
    block(fn.scope);
  }

  elaborateFunctionSymbolWithGenerics(
    functionSignatureId: Semantic.SymbolId,
    genericArgs: Semantic.ExprId[],
    usageSourceLocation: SourceLoc,
    paramPackTypes: Semantic.TypeUseId[],
    env: Semantic.EnvBlockType
  ) {
    const functionSignature = this.sr.symbolNodes.get(functionSignatureId);
    assert(functionSignature.variant === Semantic.ENode.FunctionSignature);
    const func = this.sr.cc.symbolNodes.get(functionSignature.originalFunction);
    assert(func.variant === Collect.ENode.FunctionSymbol);

    if (func.generics.length !== genericArgs.length) {
      throw new CompilerError(
        `Function ${func.name} expects ${func.generics.length} type parameters but got ${genericArgs.length}`,
        usageSourceLocation,
        HazeErrorCode.FunctionExpectsTypeParametersButGot
      );
    }

    if (
      !func.functionScope &&
      (func.generics.length !== 0 ||
        funcSymHasParameterPack(this.sr.cc, functionSignature.originalFunction))
    ) {
      throw new CompilerError(
        `Non-Extern function '${func.name}' is generic or uses a parameter pack, but does not define a body. (Generic functions cannot be forward declared)`,
        func.sourceloc,
        HazeErrorCode.NonExternFunctionGenericOrUsesParameterPack
      );
    }

    let context = this.currentContext;

    if (
      func.generics.length !== 0 ||
      funcSymHasParameterPack(this.sr.cc, functionSignature.originalFunction)
    ) {
      assert(func.functionScope);
      context = Semantic.isolateElaborationContext(context, {
        currentScope: context.currentScope,
        genericsScope: context.currentScope,
        constraints: context.constraints,
        instanceDeps: {
          instanceDependsOn: new Map(),
          structMembersDependOn: new Map(),
          symbolDependsOn: new Map(),
        },
      });
      for (let i = 0; i < func.generics.length; i++) {
        context.substitute.set(func.generics[i], genericArgs[i]);
      }
    }

    return this.withContext(
      {
        context: context,
        inAttemptExpr: null,
        inFunction: null,
      },
      () =>
        this.elaborateFunctionSymbol(
          functionSignatureId,
          functionSignature.parentSymbolId,
          paramPackTypes,
          env
        )
    );
  }

  elaborateFunctionSymbol(
    functionSignatureId: Semantic.SymbolId,
    parentSymbolId: Semantic.SymbolId | null,
    paramPackTypes: Semantic.TypeUseId[],
    env: Semantic.EnvBlockType,
    args?: { bypassCache?: boolean; immediateClosure?: boolean }
  ): Semantic.SymbolId {
    const functionSignature = this.sr.symbolNodes.get(functionSignatureId);
    assert(functionSignature.variant === Semantic.ENode.FunctionSignature);

    const func = this.sr.cc.symbolNodes.get(functionSignature.originalFunction);
    assert(func.variant === Collect.ENode.FunctionSymbol);

    // Filled in with the real Semantic.SymbolId below, once it exists (or once we find it was
    // already elaborated via the cache). Until then the elaboration path falls back to this name.
    const pathEntry: Semantic.ElaborationPathEntry = {
      kind: "function",
      fallbackName: func.name,
      id: null,
      sourceloc: func.sourceloc,
    };

    const newContext = Semantic.isolateElaborationContext(this.currentContext, {
      pathEntry: pathEntry,
      genericsScope: func.functionScope || func.parentScope,
      currentScope: func.functionScope || func.parentScope,
      // A lambda body (bypassCache is the lambda path) does not inherit the
      // creation site's narrowings: nobody knows when it will run and what
      // the captured variables hold by then. Unless it is a literal passed
      // to an `immediate` parameter, which runs inside the call.
      constraints:
        args?.bypassCache && !args?.immediateClosure
          ? ConstraintSet.empty()
          : this.currentContext.constraints,
      instanceDeps: {
        instanceDependsOn: new Map(),
        structMembersDependOn: new Map(),
        symbolDependsOn: new Map(),
      },
    });

    // Set to the freshly created symbol id below (inside the withContext callback) only when
    // we're actually starting a brand new elaboration of this function's body, never on a cache
    // hit -- see functionElaborationInProgress's doc comment on the class field.
    let startedFreshElaborationOf: Semantic.SymbolId | null = null;
    try {
      return this.withContext(
        {
          context: newContext,
          inAttemptExpr: null,
          inFunction: null,
        },
        () => {
          // The way this works is that first we define all generic substitutions outside of the function in the context,
          // and then we elaborate the function symbol here. For that, we get the raw generics and retrieve substitutions
          // for all of them. All substitutions must be available. This means that the system works very well, because
          // if we elaborate a generic function from itself recursively, we automatically get the correct substitution.
          const genericArgs = func.generics.map((g) => {
            const substitute = newContext.substitute.get(g);
            assert(substitute);
            return substitute;
          });

          const existing = args?.bypassCache
            ? undefined
            : getFromFuncDefCache(this.sr, functionSignature.originalFunction, {
                genericArgs: genericArgs,
                paramPackTypes: paramPackTypes,
                parentSymbolId: parentSymbolId,
              });
          if (existing) {
            pathEntry.id = existing;
            return existing;
          }

          let childOf = null as Semantic.TypeDefId | null;
          if (parentSymbolId) {
            const parentSym = this.sr.symbolNodes.get(parentSymbolId);
            if (parentSym.variant === Semantic.ENode.TypeDefSymbol) {
              childOf = parentSym.datatype;
            }
          }

          // We need to define the symbol very early and then wrestle with setting attributes, because
          // we must define the method BEFORE elaborating any parameters or return types, to support
          // complex recursive usage patterns between structs and methods and types.
          const [symbol, symbolId] =
            this.sr.b.addSymbol<Semantic.FunctionSymbol>(this.sr, {
              variant: Semantic.ENode.FunctionSymbol,
              type: -1 as Semantic.TypeDefId, // Assigned later
              annotatedReturnType: null,
              export: func.export,
              generics: genericArgs,
              staticMethod: func.staticMethod,
              parameterPack: false, // set later
              parameterDefaultValues: [], // set later
              methodOf: childOf,
              methodType: func.methodType,
              parentSymbolId: parentSymbolId,
              overloadedOperator: func.overloadedOperator,
              noemit: func.noemit,
              extern: func.extern,
              parameterSymbols: new Set<Semantic.SymbolId>(),
              envType: null,
              parameterNames: func.parameters.map((p) => p.name),
              parameterImmediate: func.parameters.map(
                (p) => p.kind === "normal" && p.immediate
              ),
              methodRequiredMutability: func.methodRequiredMutability,
              methodReceiverStorage: func.methodReceiverStorage,
              returnedDatatypes: new Set(),
              // A lambda literal is collected (and named) exactly once at its
              // source location, but with bypassCache set it may be elaborated
              // many times from that same Collect symbol -- e.g. once per
              // iteration of a `for comptime` unrolled loop, each capturing a
              // different outer variable. Two such closures would otherwise
              // mangle to the identical C symbol name (their declared
              // parameter list is the same; captures aren't part of the name),
              // producing "redefinition"/"conflicting types" errors from the C
              // compiler. Suffix with a fresh id per real elaboration so every
              // instance gets its own name; named functions (which rely on the
              // cache and never hit this branch) are unaffected.
              name: args?.bypassCache
                ? `${func.name}_${makeTempId()}`
                : func.name,
              sourceloc: func.sourceloc,
              createsInstanceIds: new Set(),
              returnStatements: new Set(),
              returnsInstanceIds: new Set(),
              isImpure: false,
              instanceDepsSnapshot: this.sr.e.currentContext.instanceDeps,
              scope: null,
              concrete: false, // assigned later
              originalCollectedFunction: functionSignature.originalFunction,
            });
          // Now that the real symbol exists, the elaboration path can report it (with its
          // generics, once concrete is known) instead of falling back to the plain Collect name.
          pathEntry.id = symbolId;
          // Record the path as of right now, so that if some other, unrelated elaboration later
          // observes this function's type still deferred, it can report *this* -- the actual chain
          // holding its elaboration open -- rather than just its own (possibly innocent) call site.
          startedFreshElaborationOf = symbolId;
          this.functionElaborationInProgress.set(
            symbolId,
            this.buildElaborationPathFromCurrentContext()
          );

          if (childOf) {
            const parent = this.sr.typeDefNodes.get(childOf);
            assert(
              parent.variant === Semantic.ENode.StructDatatype ||
                parent.variant === Semantic.ENode.NamespaceDatatype
            );
            if (parent.variant === Semantic.ENode.StructDatatype) {
              parent.methods.push(symbolId);
            }
          }

          // This insert must happen even when bypassCache is set: nested scopes
          // elaborated below (the closure body) look their own parent function
          // back up through this same cache via elaborateParentSymbolFromCache().
          // bypassCache only suppresses the early-return *read* above, so a
          // lambda always gets a fresh symbolId here -- it does not skip
          // publishing that fresh symbolId for the nested lookup to find.
          insertIntoFuncDefCache(this.sr, functionSignature.originalFunction, {
            genericArgs: genericArgs,
            paramPackTypes: paramPackTypes,
            parentSymbolId: parentSymbolId,
            result: symbolId,
            substitutionContext: newContext,
          });
          this.currentContext.elaboratedParameterPacks.set(
            functionSignature.originalFunction,
            paramPackTypes
          );

          symbol.annotatedReturnType =
            (func.returnType && this.elaborateDatatype(func.returnType)) ||
            functionSignature.returnType ||
            null;

          if (func.vararg && func.extern !== EExternLanguage.Extern_C) {
            throw new CompilerError(
              `A C-Style Vararg parameter pack may only be used on extern "C" functions`,
              func.sourceloc,
              HazeErrorCode.CStyleVarargParameterPackMayOnlyBe
            );
          }

          const parameters = func.parameters
            .map((p, i) => {
              if (p.kind === "param-pack") {
                if (i !== func.parameters.length - 1) {
                  throw new CompilerError(
                    "A Parameter Pack may only appear at the very end of the parameter list",
                    func.sourceloc,
                    HazeErrorCode.ParameterPackMayOnlyAppearVeryEndParameter
                  );
                }
                if (func.extern !== EExternLanguage.None) {
                  throw new CompilerError(
                    "A Parameter Pack may not be used on an extern function",
                    func.sourceloc,
                    HazeErrorCode.ParameterPackMayNotBeUsedExternFunction
                  );
                }
                symbol.parameterPack = true;

                assert(func.functionScope);
                const functionScope = this.sr.cc.scopeNodes.get(
                  func.functionScope
                );
                assert(functionScope.variant === Collect.ENode.FunctionScope);
                const packVariable = [...functionScope.symbols].find((s) => {
                  const sym = this.sr.cc.symbolNodes.get(s);
                  return (
                    sym.variant === Collect.ENode.VariableSymbol &&
                    sym.name === p.name
                  );
                });
                assert(packVariable);

                const [_, paramPackId] = this.sr.b.addType(this.sr, {
                  variant: Semantic.ENode.ParameterPackDatatype,
                  parameters: paramPackTypes.map((t, i) => {
                    const [_, variableId] = this.sr.b.addSymbol(this.sr, {
                      variant: Semantic.ENode.VariableSymbol,
                      comptime: false,
                      comptimeValue: null,
                      concrete: true,
                      name: `__param_pack_${i}`,
                      export: false,
                      extern: EExternLanguage.None,
                      memberOfStruct: null,
                      mutability: EVariableMutability.Default,
                      parentSymbolId: symbolId,
                      requiresHoisting: false,
                      type: t,
                      consumed: false,
                      variableContext: EVariableContext.FunctionParameter,
                      sourceloc: func.sourceloc,
                    });
                    this.packElementOrigin.set(variableId, {
                      packName: p.name,
                      index: i,
                    });
                    return variableId;
                  }),
                  concrete: paramPackTypes.every((t) =>
                    isTypeConcrete(this.sr, t)
                  ),
                });
                const paramPackVariableId = this.sr.b.addSymbol(this.sr, {
                  variant: Semantic.ENode.VariableSymbol,
                  comptime: false,
                  comptimeValue: null,
                  consumed: false,
                  concrete: true,
                  requiresHoisting: false,
                  name: "__param_pack",
                  export: false,
                  extern: EExternLanguage.None,
                  memberOfStruct: null,
                  mutability: EVariableMutability.Default,
                  parentSymbolId: symbolId,
                  type: makeTypeUse(
                    this.sr,
                    paramPackId,
                    EDatatypeMutability.Const,
                    EStorageClass.Value,
                    func.sourceloc
                  )[1],
                  variableContext: EVariableContext.FunctionParameter,
                  sourceloc: func.sourceloc,
                })[1];
                newContext.elaboratedVariables.set(
                  packVariable,
                  paramPackVariableId
                );
                return {
                  optional: false,
                  type: makeTypeUse(
                    this.sr,
                    paramPackId,
                    EDatatypeMutability.Const,
                    EStorageClass.Value,
                    func.sourceloc
                  )[1],
                };
              }
              if (p.type === null) {
                // Closure parameter with no explicit annotation -- its type was
                // already resolved from context and validated non-null by
                // callableExpr(), which built `functionSignature` before this
                // function was called.
                const sigParam = functionSignature.parameters[i];
                assert(sigParam.kind === "normal" && sigParam.type !== null);
                return {
                  optional: p.optional,
                  type: sigParam.type,
                };
              }
              return {
                optional: p.optional,
                type: this.elaborateDatatype(p.type),
              };
            })
            .filter((p) => Boolean(p))
            .map((p) => p!);

          // Validate that non-default parameters don't follow default or optional parameters
          let hasSeenDefaultOrOptional = false;
          for (let i = 0; i < func.parameters.length; i++) {
            const param = func.parameters[i];
            if (param.kind === "normal") {
              const hasDefault = param.defaultParameterValue !== null;
              const isOptional = param.optional;

              if (hasSeenDefaultOrOptional && !hasDefault && !isOptional) {
                throw new CompilerError(
                  `Non-default parameter '${param.name}' cannot follow a default or optional parameter`,
                  param.sourceloc,
                  HazeErrorCode.NonDefaultParameterCannotFollowDefaultOrOptional
                );
              }

              if (hasDefault || isOptional) {
                hasSeenDefaultOrOptional = true;
              }
            } else {
              assert(i === func.parameters.length - 1);
            }
          }

          if (func.methodType === EMethodType.Method && !func.staticMethod) {
            assert(parentSymbolId);
            // The receiver's storage class is the method's own business
            // (`stackref fn` / `ref fn` / plain), whatever the caller's env said:
            // callers only know the struct. Normalised here so every entry point
            // (struct pre-elaboration, operators, member access, implicit this)
            // agrees. (§12.3)
            if (env?.type === "method") {
              const thisUse = this.sr.typeUseNodes.get(env.thisExprType);
              const wanted =
                func.methodReceiverStorage === EStorageClass.Stackref
                  ? EStorageClass.Stackref
                  : EStorageClass.Ref;
              if (thisUse.storage !== wanted) {
                env = {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    thisUse.type,
                    thisUse.mutability,
                    wanted,
                    func.sourceloc
                  )[1],
                };
              }
            }
            symbol.envType = env;
          }

          symbol.type = makeDeferredFunctionDatatypeAvailable(this.sr, {
            parameters: parameters,
            vararg: func.vararg,
            sourceloc: func.sourceloc,
          });
          symbol.concrete = this.sr.typeDefNodes.get(symbol.type).concrete;

          // Before the default parameter values: one may name `context`.
          this.elaborateContextVariable(func, symbolId, newContext);

          // Elaborate default parameter values
          if (symbol.concrete) {
            for (const param of func.parameters) {
              // Skip parameter pack parameters - they don't have default values
              if (param.kind === "param-pack") {
                continue;
              }
              if (param.defaultParameterValue) {
                const value = this.sr.cc.exprNodes.get(
                  param.defaultParameterValue
                );
                let defaultExprId: Semantic.ExprId;
                if (
                  value.variant === Collect.ENode.SymbolValueExpr &&
                  value.name === "default"
                ) {
                  if (value.genericArgs.length !== 0) {
                    throw new CompilerError(
                      `'default' initializer cannot take any generics`,
                      param.sourceloc,
                      HazeErrorCode.DefaultInitializerCannotTakeAnyGenerics3
                    );
                  }
                  const paramType = parameters.find((_p, i) => {
                    if (func.parameters[i].kind === "param-pack") {
                      return false;
                    }
                    return func.parameters[i].name === param.name;
                  })?.type;
                  if (!paramType) {
                    throw new CompilerError(
                      `Cannot find type for parameter '${param.name}'`,
                      param.sourceloc,
                      HazeErrorCode.CannotFindTypeParameter
                    );
                  }
                  defaultExprId = Conversion.MakeDefaultValue(
                    this.sr,
                    paramType,
                    param.sourceloc
                  );
                } else {
                  const paramType = parameters.find((_p, i) => {
                    if (func.parameters[i].kind === "param-pack") {
                      return false;
                    }
                    return func.parameters[i].name === param.name;
                  })?.type;
                  defaultExprId = this.expr(param.defaultParameterValue, {
                    gonnaInstantiateStructWithType: paramType,
                    unsafe: false,
                  })[1];
                }
                const paramType = parameters.find((_p, i) => {
                  if (func.parameters[i].kind === "param-pack") {
                    return false;
                  }
                  return func.parameters[i].name === param.name;
                })?.type;
                if (paramType) {
                  symbol.parameterDefaultValues.push({
                    parameterName: param.name,
                    value: Conversion.MakeConversionOrThrow(
                      this.sr,
                      defaultExprId,
                      paramType,
                      this.currentContext.constraints,
                      param.sourceloc,
                      Conversion.Mode.Implicit,
                      false
                    ),
                  });
                }
              }
            }
          }

          let noreturnIf: {
            expr: Collect.ExprId;
            argIndex: number;
            operation: "noreturn-if-truthy" | "noreturn-if-falsy";
          } | null = null;
          if (func.requires.noreturnIf) {
            // We do not care about function-type identity since we don't set it, since the
            // Deferred Function Type does not have requirements per definition anyways, therefore
            // it is enough if we just set it once after the function has been elaborated.
            let [e, eId] = [
              this.sr.cc.exprNodes.get(func.requires.noreturnIf.expr),
              func.requires.noreturnIf.expr,
            ];

            let negateCondition = false;
            const unwrapParenthesis = () => {
              if (e.variant === Collect.ENode.ParenthesisExpr) {
                eId = e.expr;
                e = this.sr.cc.exprNodes.get(eId);
              }
            };

            unwrapParenthesis();
            if (
              e.variant === Collect.ENode.UnaryExpr &&
              e.operation === EUnaryOperation.Negate
            ) {
              negateCondition = !negateCondition;
              eId = e.expr;
              e = this.sr.cc.exprNodes.get(eId);
              unwrapParenthesis();
            }

            if (
              e.variant === Collect.ENode.SymbolValueExpr &&
              e.genericArgs.length === 0
            ) {
              const name = e.name;
              const paramIndex = symbol.parameterNames.findIndex(
                (p) => p === name
              );
              if (paramIndex === -1) {
                throw new CompilerError(
                  `The condition accesses a symbol ('${name}') which is not a parameter of the function. For now, only parameters may be accessed in conditions.`,
                  e.sourceloc,
                  HazeErrorCode.ConditionAccessesSymbolWhichNotParameterFunctionNow
                );
              }

              assert(paramIndex >= 0 && paramIndex < parameters.length);
              const param = parameters[paramIndex];
              const paramTypeUse = this.sr.typeUseNodes.get(param.type);
              const paramTypeDef = this.sr.typeDefNodes.get(paramTypeUse.type);

              if (
                paramTypeDef.variant !== Semantic.ENode.PrimitiveDatatype ||
                paramTypeDef.primitive !== EPrimitive.bool
              ) {
                throw new CompilerError(
                  "Currently, noreturn_if() conditions are only allowed to access bool parameters, other types are not implemented yet",
                  e.sourceloc,
                  HazeErrorCode.CurrentlyNoreturnIfConditionsAreOnlyAllowedAccess
                );
              }

              noreturnIf = {
                expr: func.requires.noreturnIf.expr,
                argIndex: paramIndex,
                operation: negateCondition
                  ? "noreturn-if-falsy"
                  : "noreturn-if-truthy",
              };
            } else {
              throw new CompilerError(
                "Unsupported expression in noreturn_if() construct",
                e.sourceloc,
                HazeErrorCode.UnsupportedExpressionNoreturnIfConstruct
              );
            }
          }

          if (func.requires.final) {
            const returnType =
              symbol.annotatedReturnType || this.sr.b.voidType();
            symbol.type = makeRawFunctionDatatypeAvailable(this.sr, {
              parameters: parameters,
              returnType: returnType,
              vararg: func.vararg,
              externC: symbol.extern === EExternLanguage.Extern_C,
              requires: {
                final: func.requires.final,
                noreturn: func.requires.noreturn,
                pure: func.requires.pure,
                noreturnIf: noreturnIf,
              },
              sourceloc: func.sourceloc,
            });
          }

          if (!(func.functionScope || func.requires.final)) {
            throw new CompilerError(
              `Function '${func.name}' does not have a body, so nothing can be inferred by the compiler. Therefore it requires manual constraints as well as a ':: final' annotation to fix the constraints.`,
              func.sourceloc,
              HazeErrorCode.FunctionDoesNotHaveBodySoNothingCan
            );
          }

          if (symbol.concrete) {
            if (!func.requires.final) {
              const funcType = this.sr.typeDefNodes.get(symbol.type);
              assert(
                funcType.variant === Semantic.ENode.DeferredFunctionDatatype
              );
              for (const paramId of funcType.parameters) {
                const paramUse = this.sr.typeUseNodes.get(paramId.type);
                const paramType = this.sr.typeDefNodes.get(paramUse.type);

                if (
                  (paramType.variant === Semantic.ENode.StructDatatype &&
                    paramUse.storage !== EStorageClass.Value &&
                    paramUse.mutability === EDatatypeMutability.Mut) ||
                  (paramType.variant === Semantic.ENode.DynamicArrayDatatype &&
                    paramUse.mutability === EDatatypeMutability.Mut) ||
                  (paramType.variant === Semantic.ENode.UntaggedUnionDatatype &&
                    paramType.members.some((m) => {
                      const typeUse = this.sr.typeUseNodes.get(m);
                      const typeDef = this.sr.typeDefNodes.get(typeUse.type);
                      return (
                        (typeDef.variant === Semantic.ENode.StructDatatype ||
                          typeDef.variant ===
                            Semantic.ENode.DynamicArrayDatatype) &&
                        typeUse.mutability === EDatatypeMutability.Mut
                      );
                    })) ||
                  (paramType.variant === Semantic.ENode.TaggedUnionDatatype &&
                    paramType.members.some((m) => {
                      const typeUse = this.sr.typeUseNodes.get(m.type);
                      const typeDef = this.sr.typeDefNodes.get(typeUse.type);
                      return (
                        (typeDef.variant === Semantic.ENode.StructDatatype ||
                          typeDef.variant ===
                            Semantic.ENode.DynamicArrayDatatype) &&
                        typeUse.mutability === EDatatypeMutability.Mut
                      );
                    }))
                ) {
                  symbol.isImpure = true;
                }
              }
            }

            if (func.functionScope) {
              // With scope
              const functionScope = this.sr.cc.scopeNodes.get(
                func.functionScope
              );
              assert(functionScope.variant === Collect.ENode.FunctionScope);

              if (symbol.methodType === EMethodType.Method) {
                const collectedThisRefId = [...functionScope.symbols].find(
                  (sId) => {
                    const sym = this.sr.cc.symbolNodes.get(sId);
                    return (
                      sym.variant === Collect.ENode.VariableSymbol &&
                      sym.name === "this"
                    );
                  }
                );
                assert(collectedThisRefId);
                const collectedThisRef =
                  this.sr.cc.symbolNodes.get(collectedThisRefId);
                assert(
                  collectedThisRef.variant === Collect.ENode.VariableSymbol
                );

                assert(symbol.methodOf);
                // The hidden receiver: a pointer (`ref Foo`) for a plain or `ref`
                // method, the checked reference for a `stackref fn`. (§12)
                const thisRef = makeTypeUse(
                  this.sr,
                  symbol.methodOf,
                  symbol.methodRequiredMutability ??
                    EDatatypeMutability.Default,
                  symbol.methodReceiverStorage === EStorageClass.Stackref
                    ? EStorageClass.Stackref
                    : EStorageClass.Ref,
                  func.sourceloc
                )[1];
                // A plain `fn` on a value struct gets a raw pointer with no
                // witness (§12.2); `ref fn`, `stackref fn` and every method of
                // a `ref struct` get a receiver that stays valid on its own.
                const receiverDef = this.sr.typeDefNodes.get(symbol.methodOf);
                const uncheckedReceiver =
                  symbol.methodReceiverStorage === null &&
                  receiverDef.variant === Semantic.ENode.StructDatatype &&
                  !receiverDef.refByDefault;
                const variableId = this.sr.b.addSymbol(this.sr, {
                  variant: Semantic.ENode.VariableSymbol,
                  memberOfStruct: symbol.methodOf,
                  uncheckedReceiver: uncheckedReceiver,
                  mutability: EVariableMutability.Default,
                  name: collectedThisRef.name,
                  type: thisRef,
                  comptime: false,
                  comptimeValue: null,
                  requiresHoisting: false,
                  concrete: isTypeConcrete(this.sr, thisRef),
                  export: false,
                  extern: EExternLanguage.None,
                  parentSymbolId: symbol.parentSymbolId,
                  sourceloc: symbol.sourceloc,
                  variableContext: EVariableContext.FunctionParameter,
                })[1];
                newContext.elaboratedVariables.set(
                  collectedThisRefId,
                  variableId
                );
                symbol.parameterSymbols.add(variableId);
              }

              for (const sId of functionScope.symbols) {
                const varSymbol = this.sr.cc.symbolNodes.get(sId);
                if (
                  varSymbol.variant === Collect.ENode.VariableSymbol &&
                  // Elaborated above; it is no parameter.
                  varSymbol.variableContext !==
                    EVariableContext.ContextReference
                ) {
                  this.withContext(
                    {
                      context: newContext,
                      inFunction: symbolId,
                      inAttemptExpr: null,
                    },
                    () => {
                      const varSymId = this.elaborateVariableSymbolInScope(sId);
                      if (varSymId) {
                        symbol.parameterSymbols.add(varSymId);
                        const collectedParam = func.parameters.find(
                          (p) =>
                            p.kind === "normal" && p.name === varSymbol.name
                        );
                        if (
                          collectedParam?.kind === "normal" &&
                          collectedParam.immediate
                        ) {
                          const v = this.sr.symbolNodes.get(varSymId);
                          assert(v.variant === Semantic.ENode.VariableSymbol);
                          if (!v.type || !this.isCallableishType(v.type)) {
                            throw new CompilerError(
                              `'immediate' requires a callable (or optional callable) parameter, but '${v.name}' is '${v.type ? Semantic.serializeTypeUse(this.sr, v.type) : "?"}'`,
                              collectedParam.sourceloc,
                              HazeErrorCode.ImmediateOnNonCallable
                            );
                          }
                          v.immediate = true;
                        }
                      }
                    }
                  );
                }
              }

              const { scopeId, flow } = this.withContext(
                {
                  context: newContext,
                  inFunction: symbolId,
                  functionReturnsInstanceIds: symbol.returnsInstanceIds,
                  inAttemptExpr: null,
                },
                () =>
                  this.makeAndElaborateBlockScope(functionScope.blockScope, {
                    lastExprIsEmit: false,
                  })
              );
              symbol.scope = scopeId;
              this.finalizeEscapeAnalysis(symbol, symbolId);
              if (symbol.extern === EExternLanguage.Extern_C) {
                this.checkExternCBodyNeedsNoContext(symbol);
              }

              if (func.name === "main" && parentSymbolId) {
                const modulePrefix = getModuleGlobalNamespaceName(
                  this.sr.cc.config.name,
                  this.sr.cc.config.version,
                  this.sr.cc.config.id
                );
                const parentDef = this.sr.symbolNodes.get(parentSymbolId);
                assert(parentDef.variant === Semantic.ENode.TypeDefSymbol);
                const parent = this.sr.typeDefNodes.get(parentDef.datatype);
                if ("name" in parent && parent.name === modulePrefix) {
                  if (this.sr.globalMainFunction !== null) {
                    const existing = this.sr.symbolNodes.get(
                      this.sr.globalMainFunction
                    );
                    assert(existing.variant === Semantic.ENode.FunctionSymbol);
                    if (existing.sourceloc) {
                      throw new CompilerError(
                        `Multiply defined main function: Previous definition at ${formatSourceLoc(
                          existing.sourceloc
                        )}`,
                        func.sourceloc,
                        HazeErrorCode.MultiplyDefinedMainFunctionPreviousDefinition
                      );
                    }
                    throw new CompilerError(
                      "Multiply defined main function",
                      func.sourceloc,
                      HazeErrorCode.MultiplyDefinedMainFunction
                    );
                  }
                  this.sr.globalMainFunction = symbolId;
                }
              }

              Semantic.getInstanceDepsGraph(
                symbol.instanceDepsSnapshot,
                symbol.returnsInstanceIds
              ).forEach((d) => symbol.returnsInstanceIds.add(d));

              // Add "none" as a returned value if nothing is returned. This is only for the return type.
              if (
                flow.has(Semantic.FlowType.Fallthrough) &&
                !func.requires.noreturn &&
                !func.requires.final
              ) {
                symbol.returnedDatatypes.add(this.sr.b.noneType());
              }

              if (!func.requires.final) {
                let inferredReturnType: Semantic.TypeUseId | null =
                  symbol.annotatedReturnType;
                if (!inferredReturnType) {
                  if (symbol.returnedDatatypes.size === 0) {
                    inferredReturnType = this.sr.b.voidType();
                  } else if (symbol.returnedDatatypes.size === 1) {
                    inferredReturnType = [...symbol.returnedDatatypes][0];
                  } else {
                    inferredReturnType = this.sr.b.untaggedUnionTypeUse(
                      [...symbol.returnedDatatypes],
                      symbol.sourceloc
                    );
                  }
                }

                // If anything is returned that is a reference, like an object or an array, then it must be considered impure,
                // even if the return type is not mutable, because objects are required to have "identity" and multiple calls
                // cannot be collapsed into a single one because otherwise two different objects would have the same identity.
                const returnUse = this.sr.typeUseNodes.get(inferredReturnType);
                const returnDef = this.sr.typeDefNodes.get(returnUse.type);
                if (
                  returnDef.variant === Semantic.ENode.StructDatatype ||
                  returnDef.variant === Semantic.ENode.DynamicArrayDatatype ||
                  (returnDef.variant === Semantic.ENode.UntaggedUnionDatatype &&
                    returnDef.members.some((m) => {
                      const typeUse = this.sr.typeUseNodes.get(m);
                      const typeDef = this.sr.typeDefNodes.get(typeUse.type);
                      return (
                        typeDef.variant === Semantic.ENode.StructDatatype ||
                        typeDef.variant === Semantic.ENode.DynamicArrayDatatype
                      );
                    })) ||
                  (returnDef.variant === Semantic.ENode.TaggedUnionDatatype &&
                    returnDef.members.some((m) => {
                      const typeUse = this.sr.typeUseNodes.get(m.type);
                      const typeDef = this.sr.typeDefNodes.get(typeUse.type);
                      return (
                        typeDef.variant === Semantic.ENode.StructDatatype ||
                        typeDef.variant === Semantic.ENode.DynamicArrayDatatype
                      );
                    }))
                ) {
                  symbol.isImpure = true;
                }

                symbol.type = makeRawFunctionDatatypeAvailable(this.sr, {
                  parameters: parameters,
                  returnType: inferredReturnType,
                  vararg: func.vararg,
                  externC: symbol.extern === EExternLanguage.Extern_C,
                  requires: {
                    final: true,
                    pure:
                      func.requires.pure ||
                      !(func.requires.final || symbol.isImpure),
                    noreturn:
                      func.requires.noreturn ||
                      (flow.has(Semantic.FlowType.NoReturn) &&
                        !flow.has(Semantic.FlowType.Fallthrough) &&
                        !flow.has(Semantic.FlowType.Return)),
                    noreturnIf: noreturnIf,
                  },
                  sourceloc: func.sourceloc,
                });
                const functype = this.sr.typeDefNodes.get(symbol.type);
                assert(functype.variant === Semantic.ENode.FunctionDatatype);

                // Fix returning "none" if nothing is returned but the function returns "none", except it returns 'void'
                if (
                  flow.has(Semantic.FlowType.Fallthrough) &&
                  !Conversion.isVoidById(this.sr, functype.returnType)
                ) {
                  assert(symbol.scope);
                  const bodyScope = this.sr.blockScopeNodes.get(symbol.scope);
                  const statementId = this.sr.b.addStatement(this.sr, {
                    variant: Semantic.ENode.ReturnStatement,
                    expr: this.sr.b.noneExpr()[1],
                    sourceloc: func.sourceloc,
                  })[1];
                  bodyScope.statements.push(statementId);
                  symbol.returnStatements.add(statementId);
                }

                // Now the return type has been fixed, so we have to go over all return statements now
                // and insert implicit type conversions to the return type in order to convert between unions implicitly.
                // Important if: 'Foo' and 'str' is returned, then the return type is 'Foo | str', so in each
                // return statement, 'Foo' must be implicitly converted to 'Foo | str'.
                for (const sId of symbol.returnStatements) {
                  const statement = this.sr.statementNodes.get(sId);
                  if (statement.variant === Semantic.ENode.ReturnStatement) {
                    if (statement.expr) {
                      // Convert an existing value
                      const returnedExpr = this.sr.exprNodes.get(
                        statement.expr
                      );
                      if (returnedExpr.type !== inferredReturnType) {
                        statement.expr = Conversion.MakeConversionOrThrow(
                          this.sr,
                          statement.expr,
                          inferredReturnType,
                          ConstraintSet.empty(),
                          statement.sourceloc,
                          Conversion.Mode.Implicit,
                          false
                        );
                      }
                    } else {
                      // Insert a "none" value if no value was returned at all
                      if (Conversion.isNoneById(this.sr, inferredReturnType)) {
                        statement.expr = this.sr.b.noneExpr()[1];
                      } else if (
                        Conversion.isVoidById(this.sr, inferredReturnType)
                      ) {
                        // The only valid place where a return statement can actually return nothing
                      } else {
                        if (statement.sourceloc) {
                          console.log(formatSourceLoc(statement.sourceloc));
                        }
                        assert(
                          false,
                          "TODO: Fix return type checking properly"
                        );
                      }
                    }
                  }
                }
              }
            } else {
              // Function declaration without body
            }

            if (
              symbol.export &&
              symbol.generics.length === 0 &&
              !funcSymHasParameterPack(
                this.sr.cc,
                symbol.originalCollectedFunction
              )
            ) {
              this.sr.exportedSymbols.add(symbolId);
            }
          }

          return symbolId;
        }
      );
    } finally {
      if (startedFreshElaborationOf !== null) {
        this.functionElaborationInProgress.delete(startedFreshElaborationOf);
      }
    }
  }

  /**
   * Bumped once per unrolled `for comptime` iteration.
   *
   * Nothing about a local alias's cache key varies between the iterations of an
   * unrolled loop -- same collected node, no generics, same enclosing function
   * -- so iteration 2 would otherwise be handed iteration 1's already-resolved
   * type. This is the part of the key that does vary (§1.6). It never resets:
   * two different unrollings must never share a value, and monotonic is the
   * cheapest way to guarantee that, nesting included.
   */
  comptimeUnrollGeneration = 0;

  /**
   * The structural key each anonymous struct was interned under.
   *
   * Memoised rather than recomputed: a shape's key depends on its members'
   * types, and a struct that is re-interned after anything downstream has been
   * elaborated could otherwise produce a slightly different key and be mistaken
   * for a duplicate of a different shape.
   */
  anonymousStructKeysByStruct = new Map<Semantic.TypeDefId, string>();
  private strMethods: ReadonlyMap<string, StrMethodBuilder> | null = null;
  private typeValueMembers: ReadonlyMap<
    string,
    readonly TypeValueMember[]
  > | null = null;

  /**
   * The generation an alias should be cached under.
   *
   * Only aliases declared inside a function body can be affected: a `for
   * comptime` unrolls statements, and only a block scope holds statements. A
   * global or namespace alias always keys on 0, so it caches exactly as before.
   * A local alias in an ordinary function also effectively keys on a constant,
   * because nothing bumps the counter while it is elaborated.
   */
  aliasUnrollGeneration(typedefId: Collect.TypeDefId): number {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    const scope = this.sr.cc.scopeNodes.get(typedef.inScope);
    return scope.variant === Collect.ENode.BlockScope
      ? this.comptimeUnrollGeneration
      : 0;
  }

  /**
   * The `type` keyword's one check (§1.1), made eagerly.
   *
   * Silent when the target cannot be resolved statically -- an unresolvable
   * name is somebody else's diagnostic, raised where it is actually used, and
   * guessing here would only produce a worse message.
   */
  checkAliasTargetEagerly(typedefId: Collect.TypeDefId): void {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    if (!typedef.typeOnly) {
      return;
    }
    const target = this.resolveAliasTarget(typedefId);
    if (target.kind === "value") {
      this.checkAliasIsTypeValued(typedefId, typedef.sourceloc);
      return;
    }
    if (
      target.kind === "symbol" &&
      !this.aliasTargetIsTypeLike(target.symbolId)
    ) {
      this.checkAliasIsTypeValued(typedefId, typedef.sourceloc);
    }
  }

  /**
   * What an alias's target names, resolved at the Collect level.
   *
   * An `alias` may name a datatype, but it may equally name a function overload
   * group, a global variable, a namespace, an enum member or another alias
   * (§1.2). Only the first of those is a *type*, and the elaborator's two halves
   * are completely different: a type-valued alias produces a
   * `TypeAliasDatatype` wrapping the target type, while a symbol-valued one has
   * to disappear entirely and let the target be elaborated exactly as if it had
   * been written at the use site. This is what decides which half runs.
   *
   * Resolution happens in the alias's *definition* scope, never the use site
   * (§1.5) -- otherwise an alias imported into another file would resolve
   * against the importer's namespace.
   */
  resolveAliasTarget(
    typedefId: Collect.TypeDefId,
    visited: Set<Collect.TypeDefId> = new Set()
  ): AliasTarget {
    if (visited.has(typedefId)) {
      const typedef = this.sr.cc.typeDefNodes.get(typedefId);
      assert(typedef.variant === Collect.ENode.AliasDef);
      throw new CompilerError(
        `Alias '${typedef.name}' is defined in terms of itself, through a chain of aliases with no type in it`,
        typedef.sourceloc,
        HazeErrorCode.AliasCycleWithoutIndirection
      );
    }
    visited.add(typedefId);

    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    // A synthesised `import m;` alias has no generic scope; its target is a
    // bare generated namespace name and resolves in the file scope.
    const scope =
      typedef.genericScope === (-1 as Collect.ScopeId)
        ? typedef.inScope
        : typedef.genericScope;

    return this.resolveAliasTargetExpr(typedef.target, scope, visited);
  }

  private resolveAliasTargetExpr(
    exprId: Collect.ExprId,
    scope: Collect.ScopeId,
    visited: Set<Collect.TypeDefId>
  ): AliasTarget {
    const expr = this.sr.cc.exprNodes.get(exprId);

    if (expr.variant === Collect.ENode.SymbolValueExpr) {
      const found = Semantic.tryLookupSymbol(this.sr, expr.name, {
        startLookupInScope: scope,
        sourceloc: expr.sourceloc,
      });
      if (!found || found.type !== "collect") {
        return { kind: "type" };
      }
      return this.classifyAliasTargetSymbol(
        found.id,
        expr.genericArgs,
        visited
      );
    }

    if (expr.variant === Collect.ENode.MemberAccessExpr) {
      const parent = this.resolveAliasTargetExpr(expr.expr, scope, visited);
      if (parent.kind !== "symbol") {
        return { kind: "type" };
      }
      const parentSymbol = this.sr.cc.symbolNodes.get(parent.symbolId);
      if (parentSymbol.variant !== Collect.ENode.TypeDefSymbol) {
        return { kind: "type" };
      }
      const parentDef = this.sr.cc.typeDefNodes.get(parentSymbol.typeDef);

      if (parentDef.variant === Collect.ENode.NamespaceTypeDef) {
        const member = this.lookupInNamespaceDirectly(
          parentDef.sharedInstance,
          expr.memberName
        );
        if (member === null) {
          return { kind: "type" };
        }
        return this.classifyAliasTargetSymbol(
          member,
          expr.genericArgs,
          visited
        );
      }

      if (parentDef.variant === Collect.ENode.EnumTypeDef) {
        // An enum member is a value, not a symbol -- there is nothing to
        // delegate to, so the target is elaborated as an ordinary expression.
        // §1.2 predicted this one falls out of symbol delegation, and it does.
        if (parentDef.values.some((v) => v.name === expr.memberName)) {
          return { kind: "value" };
        }
        return { kind: "type" };
      }

      return { kind: "type" };
    }

    return { kind: "type" };
  }

  /** Where a resolved target symbol lands: a type, a value, or a chained alias. */
  private classifyAliasTargetSymbol(
    symbolId: Collect.SymbolId,
    generics: Collect.ExprId[],
    visited: Set<Collect.TypeDefId>
  ): AliasTarget {
    const symbol = this.sr.cc.symbolNodes.get(symbolId);

    if (symbol.variant === Collect.ENode.TypeDefSymbol) {
      const def = this.sr.cc.typeDefNodes.get(symbol.typeDef);
      if (def.variant === Collect.ENode.AliasDef) {
        // A chain resolves transitively to whatever it ends at (§1.2). An
        // alias with its own generic parameters is a real type constructor and
        // stops the walk: `alias BI<T> = Boxed<T>` has to be elaborated, not
        // delegated to.
        if (def.generics.length > 0 || generics.length > 0) {
          return { kind: "symbol", symbolId: symbolId, generics: generics };
        }
        return this.resolveAliasTarget(symbol.typeDef, visited);
      }
      return { kind: "symbol", symbolId: symbolId, generics: generics };
    }

    return { kind: "symbol", symbolId: symbolId, generics: generics };
  }

  /**
   * Look a name up in one namespace and nowhere else.
   *
   * `tryLookupSymbol` on a namespace scope falls through to the enclosing scope
   * when it finds nothing, which is right for an unqualified name and wrong for
   * a qualified one: `m.foo` must not quietly resolve to an outer `foo`. A
   * namespace can also be reopened in several files, so all the scopes of its
   * shared instance have to be consulted.
   */
  private lookupInNamespaceDirectly(
    sharedInstanceId: Collect.NSSharedInstanceId,
    name: string
  ): Collect.SymbolId | null {
    const instance = this.sr.cc.nsSharedInstances.get(sharedInstanceId);
    assert(instance.variant === Collect.ENode.NamespaceSharedInstance);
    for (const scopeId of instance.namespaceScopes) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      assert(scope.variant === Collect.ENode.NamespaceScope);
      for (const symbolId of scope.symbols) {
        const symbol = this.sr.cc.symbolNodes.get(symbolId);
        if (
          symbol.variant !== Collect.ENode.CInjectDirective &&
          symbol.name === name
        ) {
          return symbolId;
        }
      }
    }
    return null;
  }

  /** Does this Collect symbol name a type, rather than a value? */
  private aliasTargetIsTypeLike(symbolId: Collect.SymbolId): boolean {
    const symbol = this.sr.cc.symbolNodes.get(symbolId);
    if (symbol.variant === Collect.ENode.GenericTypeParameterSymbol) {
      return true;
    }
    if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
      return false;
    }
    const def = this.sr.cc.typeDefNodes.get(symbol.typeDef);
    return (
      def.variant === Collect.ENode.StructTypeDef ||
      def.variant === Collect.ENode.NamespaceTypeDef ||
      def.variant === Collect.ENode.EnumTypeDef ||
      def.variant === Collect.ENode.AliasDef
    );
  }

  /**
   * `type` is `alias` plus this check. Raised where the target is known, which
   * is the earliest point the keyword can be validated at all.
   */
  private checkAliasIsTypeValued(
    typedefId: Collect.TypeDefId,
    sourceloc: SourceLoc
  ): void {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    if (!typedef.typeOnly) {
      return;
    }
    throw new CompilerError(
      `'${typedef.name}' is declared with 'type', but its target is not a datatype. Use 'alias' instead.`,
      typedef.sourceloc ?? sourceloc,
      HazeErrorCode.AliasTargetIsNotADatatype
    );
  }

  /**
   * Elaborate an alias's target as a plain value expression, in the alias's own
   * definition scope. The path for a target that is a value but not a symbol --
   * in practice an enum member.
   */
  elaborateAliasTargetAsValue(
    typedefId: Collect.TypeDefId,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    const scope =
      typedef.genericScope === (-1 as Collect.ScopeId)
        ? typedef.inScope
        : typedef.genericScope;

    const context = Semantic.isolateElaborationContext(this.currentContext, {
      currentScope: scope,
      genericsScope: scope,
      constraints: this.currentContext.constraints,
      instanceDeps: {
        instanceDependsOn: new Map(),
        structMembersDependOn: new Map(),
        symbolDependsOn: new Map(),
      },
    });

    return this.withContext(
      {
        context: context,
        inFunction: this.inFunction,
        inAttemptExpr: this.inAttemptExpr,
      },
      () => this.expr(typedef.target, inference)
    );
  }

  /**
   * The forwarding half of §1.3: hand the use site's generic arguments to the
   * alias's target, which was written with none of its own.
   *
   * Returns null when the target is not something that takes generics at all,
   * so the caller can fall through to the ordinary arity error rather than
   * report something confusing.
   */
  elaborateForwardedGenericAlias(
    typedefId: Collect.TypeDefId,
    genericArgs: Semantic.ExprId[]
  ): [Semantic.TypeDef, Semantic.TypeDefId] | null {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);

    const target = this.resolveAliasTarget(typedefId);
    if (target.kind !== "symbol" || target.generics.length > 0) {
      return null;
    }
    const targetSymbol = this.sr.cc.symbolNodes.get(target.symbolId);
    if (targetSymbol.variant !== Collect.ENode.TypeDefSymbol) {
      return null;
    }
    const targetDef = this.sr.cc.typeDefNodes.get(targetSymbol.typeDef);

    let aliasedTypeDefId: Semantic.TypeDefId;
    if (targetDef.variant === Collect.ENode.StructTypeDef) {
      const instantiated = this.instantiateAndElaborateStructWithGenerics(
        targetSymbol.typeDef,
        genericArgs,
        typedef.sourceloc
      );
      assert(instantiated);
      aliasedTypeDefId = instantiated;
    } else if (targetDef.variant === Collect.ENode.AliasDef) {
      aliasedTypeDefId = this.elaborateTypeDefAlias(
        targetSymbol.typeDef,
        genericArgs
      )[1];
    } else {
      return null;
    }

    const parent = this.elaborateParentSymbolFromCache(typedef.inScope);
    const cached = getFromAliasDefCache(this.sr, typedefId, {
      genericArgs: genericArgs,
      parentSymbolId: parent,
      unrollGeneration: this.aliasUnrollGeneration(typedefId),
    });
    if (cached) {
      return [this.sr.typeDefNodes.get(cached), cached];
    }

    const [t, tId] = this.sr.b.addType<Semantic.TypeAliasDatatypeDef>(this.sr, {
      variant: Semantic.ENode.TypeAliasDatatype,
      targetType: makeTypeUse(
        this.sr,
        aliasedTypeDefId,
        EDatatypeMutability.Default,
        EStorageClass.Value,
        typedef.sourceloc
      )[1],
      generics: genericArgs,
      name: typedef.name,
      parentSymbolId: parent,
      concrete: true,
      annotations: typedef.annotations,
      unrollIndex: this.aliasUnrollGeneration(typedefId),
    });
    insertIntoAliasDefCache(this.sr, typedefId, {
      genericArgs: genericArgs,
      parentSymbolId: parent,
      unrollGeneration: this.aliasUnrollGeneration(typedefId),
      result: tId,
      resultAsTypeDefSymbol: this.sr.b.typeDefSymbol(tId)[1],
      substitutionContext: this.currentContext,
    });
    return [t, tId];
  }

  elaborateTypeDefAlias(
    typedefId: Collect.TypeDefId,
    genericArgs: Semantic.ExprId[]
  ): [Semantic.TypeDef, Semantic.TypeDefId] {
    const typedef = this.sr.cc.typeDefNodes.get(typedefId);
    assert(typedef.variant === Collect.ENode.AliasDef);
    if (typedef.generics.length !== genericArgs.length) {
      // Generic forwarding (§1.3): an alias that declares no parameters of its
      // own, whose target is written without arguments, passes the use site's
      // generics straight to the target. `alias F = G;` then `F<int>`.
      //
      // This is load-bearing rather than a convenience: `from m import
      // someGenericFn` generates its alias at collection time, when the
      // target's arity lives in another module and is not yet known. It also
      // removes a standing annoyance, namely that a `type` alias used to
      // require the arity up front.
      if (typedef.generics.length === 0 && genericArgs.length > 0) {
        const forwarded = this.elaborateForwardedGenericAlias(
          typedefId,
          genericArgs
        );
        if (forwarded) {
          return forwarded;
        }
      }
      throw new CompilerError(
        `Type ${typedef.name} expects ${typedef.generics.length} type parameters but got ${genericArgs.length}`,
        typedef.sourceloc,
        HazeErrorCode.TypeExpectsTypeParametersButGot2
      );
    }

    const parent = this.elaborateParentSymbolFromCache(typedef.inScope);

    // Find in cache
    const cached = getFromAliasDefCache(this.sr, typedefId, {
      genericArgs: genericArgs,
      parentSymbolId: parent,
      unrollGeneration: this.aliasUnrollGeneration(typedefId),
    });
    if (cached) {
      return [this.sr.typeDefNodes.get(cached), cached];
    }

    // Alias targets must always resolve in the alias definition scope, not the usage site.
    // Using the alias generic scope keeps generic parameters visible while naturally falling
    // back to the alias parent scope for non-generic names.
    assert(typedef.genericScope !== (-1 as Collect.ScopeId));
    const context = Semantic.isolateElaborationContext(this.currentContext, {
      currentScope: typedef.genericScope,
      genericsScope: typedef.genericScope,
      constraints: this.currentContext.constraints,
      instanceDeps: {
        instanceDependsOn: new Map(),
        structMembersDependOn: new Map(),
        symbolDependsOn: new Map(),
      },
    });

    for (let i = 0; i < typedef.generics.length; i++) {
      context.substitute.set(typedef.generics[i], genericArgs[i]);
    }

    return this.withContext(
      {
        context: context,
        inFunction: this.inFunction,
        inAttemptExpr: this.inAttemptExpr,
      },
      () => {
        const aliasedTypeId = this.elaborateDatatype(typedef.target);
        const [t, tId] = this.sr.b.addType<Semantic.TypeAliasDatatypeDef>(
          this.sr,
          {
            variant: Semantic.ENode.TypeAliasDatatype,
            targetType: aliasedTypeId,
            generics: genericArgs,
            name: typedef.name,
            parentSymbolId: parent,
            concrete: true,
            annotations: typedef.annotations,
            unrollIndex: this.aliasUnrollGeneration(typedefId),
          }
        );
        insertIntoAliasDefCache(this.sr, typedefId, {
          genericArgs: genericArgs,
          parentSymbolId: parent,
          unrollGeneration: this.aliasUnrollGeneration(typedefId),
          result: tId,
          resultAsTypeDefSymbol: this.sr.b.typeDefSymbol(tId)[1],
          substitutionContext: context,
        });
        return [t, tId];
      }
    );
  }

  evaluateExpressionToDatatype(exprId: Semantic.ExprId) {
    const expr = this.sr.exprNodes.get(exprId);

    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      return expr.type;
    }

    if (expr.variant === Semantic.ENode.SymbolValueExpr) {
      const symbol = this.sr.symbolNodes.get(expr.symbol);
      if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
        return makeTypeUse(
          this.sr,
          symbol.datatype,
          EDatatypeMutability.Default,
          EStorageClass.Value,
          expr.sourceloc
        )[1];
      }
    }

    if (expr.variant === Semantic.ENode.LiteralExpr) {
      // Exception: For "none" and "null" literals, since they are both values and types at the same time
      // (unlike all other primitive types), there is a special case that reinterprets the literal as a type
      // if required, because none and null types are also parsed as conventional symbol value expressions.
      if (
        expr.literal.type === EPrimitive.null ||
        expr.literal.type === EPrimitive.none
      ) {
        return this.sr.b.primitiveType(expr.literal.type, expr.sourceloc);
      }

      // Any other literal (an integer, a bool, a string, ...) reinterpreted as
      // a "literal type" -- this is what makes a value usable in a type-only
      // syntactic position, e.g. a comptime-constant integer forwarded as a
      // generic argument (`createStaticArray<int, N>` where `N` is `const
      // comptime N = 4;`), or as the element count in `[N]T`. literalType()
      // asserts on enum literals (not supported as literal types yet), so
      // fall through to the generic error below for those instead of
      // crashing.
      if (expr.literal.type !== "enum") {
        return this.sr.b.literalType(expr.literal, expr.sourceloc);
      }
    }

    throw new CompilerError(
      `Expression '${Semantic.serializeExpr(this.sr, exprId)}' does not evaluate to a datatype`,
      expr.sourceloc,
      HazeErrorCode.ExpressionDoesNotEvaluateDatatype
    );
  }

  /**
   * `mut` means "the holder may mutate through this". It only makes sense on
   * something that *is* a reference: a `ref`/`stackref` struct, a dynamic
   * array (a GC pointer), or a union of those. On a value struct the callee
   * got a copy and nothing could be mutated through it, so it is an error
   * (R&D/Storage Classes and References.md §3.3).
   */
  assertMutApplicable(typeUse: Semantic.TypeUse, sourceloc: SourceLoc) {
    const typeDef = this.sr.typeDefNodes.get(typeUse.type);
    if (
      typeDef.variant === Semantic.ENode.StructDatatype &&
      typeUse.storage === EStorageClass.Value
    ) {
      throw new CompilerError(
        `'mut' cannot be applied to '${Semantic.serializeTypeUse(this.sr, makeTypeUse(this.sr, typeUse.type, typeUse.mutability, typeUse.storage, sourceloc)[1])}': it is a value, and nothing can be mutated through a copy. Use 'mut ref ...' or 'mut stackref ...'`,
        sourceloc,
        HazeErrorCode.MutModifierOnValueType
      );
    }
  }

  elaborateDatatype(
    typeId: Collect.ExprId,
    args?: { noSubstituteGenerics?: boolean }
  ): Semantic.TypeUseId {
    const type = this.sr.cc.exprNodes.get(typeId);
    switch (type.variant) {
      case Collect.ENode.SymbolValueExpr: {
        if (this.isCompletionPlaceholder(type.name)) {
          throw this.completeScope("type");
        }
        return this.evaluateExpressionToDatatype(this.expr(typeId, {})[1]);
      }

      case Collect.ENode.TypeOfExpr: {
        const [expr] = this.expr(type.expr, {});
        return expr.type;
      }

      case Collect.ENode.AnonStructTypeExpr: {
        // Elaborate the written shape exactly as a named struct would be, then
        // hand it to the intern table: two `{ x: int, y: int }` written in
        // different places -- or in different modules -- are one type, not two
        // convertible ones (§3.3).
        const written = this.instantiateAndElaborateStructWithGenerics(
          type.structTypeDef,
          [],
          type.sourceloc
        );
        return makeTypeUse(
          this.sr,
          this.internAnonymousStruct(written),
          EDatatypeMutability.Default,
          EStorageClass.Value,
          type.sourceloc
        )[1];
      }

      case Collect.ENode.TypeModifierExpr: {
        const typeUseId = this.elaborateDatatype(type.type);
        const tUse = this.sr.typeUseNodes.get(typeUseId);
        assert(tUse);

        switch (type.modifier) {
          case ETypeModifier.Mut: {
            // Resolve through any alias chain to find the underlying type def.
            // If it's a union, mut must distribute into each variant — the union
            // container itself is never mutated directly (assignment replaces or
            // narrows, never mutates the discriminant wrapper).
            const resolvedTypeUseId = this.resolveAlias(typeUseId);
            const resolvedTypeUse = this.sr.typeUseNodes.get(resolvedTypeUseId);
            const resolvedTypeDef = this.sr.typeDefNodes.get(
              resolvedTypeUse.type
            );
            if (
              resolvedTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
            ) {
              const mutMembers = resolvedTypeDef.members.map((memberId) => {
                const memberUse = this.sr.typeUseNodes.get(memberId);
                this.assertMutApplicable(memberUse, type.sourceloc);
                return makeTypeUse(
                  this.sr,
                  memberUse.type,
                  EDatatypeMutability.Mut,
                  memberUse.storage,
                  type.sourceloc
                )[1];
              });
              return this.sr.b.untaggedUnionTypeUse(mutMembers, type.sourceloc);
            }
            this.assertMutApplicable(resolvedTypeUse, type.sourceloc);
            return makeTypeUse(
              this.sr,
              tUse.type,
              EDatatypeMutability.Mut,
              tUse.storage,
              type.sourceloc
            )[1];
          }

          case ETypeModifier.Const: {
            return makeTypeUse(
              this.sr,
              tUse.type,
              EDatatypeMutability.Const,
              tUse.storage,
              type.sourceloc
            )[1];
          }

          case ETypeModifier.Ref: {
            const resolvedTypeUse = this.sr.typeUseNodes.get(
              this.resolveAlias(typeUseId)
            );
            const resolvedTypeDef = this.sr.typeDefNodes.get(
              resolvedTypeUse.type
            );
            if (
              resolvedTypeDef.variant !== Semantic.ENode.StructDatatype &&
              resolvedTypeDef.variant !==
                Semantic.ENode.GenericParameterDatatype
            ) {
              throw new CompilerError(
                `'ref' can only be applied to struct types, but '${Semantic.serializeTypeUse(this.sr, typeUseId)}' is not a struct`,
                type.sourceloc,
                HazeErrorCode.RefModifierOnNonStruct
              );
            }
            // Last modifier wins: `ref` on top of anything is a ref.
            return makeTypeUse(
              this.sr,
              tUse.type,
              tUse.mutability,
              EStorageClass.Ref,
              type.sourceloc
            )[1];
          }

          case ETypeModifier.Stackref: {
            const resolvedTypeUse = this.sr.typeUseNodes.get(
              this.resolveAlias(typeUseId)
            );
            const resolvedTypeDef = this.sr.typeDefNodes.get(
              resolvedTypeUse.type
            );
            if (
              resolvedTypeDef.variant !== Semantic.ENode.StructDatatype &&
              resolvedTypeDef.variant !== Semantic.ENode.CallableDatatype &&
              resolvedTypeDef.variant !==
                Semantic.ENode.GenericParameterDatatype
            ) {
              throw new CompilerError(
                `'stackref' can only be applied to struct or callable types, but '${Semantic.serializeTypeUse(this.sr, typeUseId)}' is neither`,
                type.sourceloc,
                HazeErrorCode.StackrefModifierOnNonStructOrCallable
              );
            }
            // Last modifier wins: `stackref T` is a stackref whatever T is.
            return makeTypeUse(
              this.sr,
              tUse.type,
              tUse.mutability,
              EStorageClass.Stackref,
              type.sourceloc
            )[1];
          }

          default:
            assert(false, String(type.modifier));
            throw new Error();
        }
      }

      case Collect.ENode.MemberAccessExpr: {
        const leftExpr = this.sr.cc.exprNodes.get(type.expr);
        if (
          leftExpr.variant === Collect.ENode.SymbolValueExpr &&
          leftExpr.name === "builtin"
        ) {
          if (leftExpr.genericArgs.length !== 0) {
            throw new CompilerError(
              `'builtin' Namespace cannot take generic arguments`,
              type.sourceloc,
              HazeErrorCode.BuiltinNamespaceCannotTakeGenericArguments
            );
          }
          const builtinSymbol = this.handleBuiltinSymbolValues(
            type.memberName,
            type.genericArgs.map((g) => this.expressionAsGenericArg(g)),
            type.sourceloc
          );
          if (builtinSymbol) {
            const result = this.evaluateExpressionToDatatype(builtinSymbol[1]);
            return result;
          }
        }

        if (this.isCompletionPlaceholder(type.memberName)) {
          throw this.completeMembers(this.expr(type.expr, {})[1], "type");
        }
        const result = this.resolveMemberAccess(
          this.expr(type.expr, {})[1],
          type.memberName,
          type.genericArgs,
          {},
          type.sourceloc
        )[1];
        return this.evaluateExpressionToDatatype(result);
      }

      case Collect.ENode.ExprCallExpr: {
        assert(false);
        throw new Error();
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.CallableTypeDefinitionExpr: {
        // No interning, Callable datatypes must be completely unique for every callable due to the env block.
        // but they can be converted between one another through type erasure.
        // Every Callable Datatype consists of Function Datatype + This Pointer + Env Block.
        // The Function Datatype is interned normally, but the callable itself is not.
        // Later in lowering, the env block disappears into a void*, therefore the callables are interned there,
        // which is why some callables with different name but identical layout disappear.

        const functype = makeRawFunctionDatatypeAvailable(this.sr, {
          parameters: type.parameters.map((p) => ({
            optional: p.optional,
            symbol: null,
            type: this.elaborateDatatype(p.type),
          })),
          returnType: this.elaborateDatatype(type.returnType),
          vararg: type.vararg,
          requires: {
            final: true,
            pure: type.requires.pure,
            noreturn: type.requires.noreturn,
            noreturnIf: type.requires.noreturnIf,
          },
          sourceloc: type.sourceloc,
        });

        return makeCallableDatatypeAvailable(this.sr, {
          functionType: functype,
          sourceloc: type.sourceloc,
        });
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.FunctionTypeDefinitionExpr: {
        const result = makeFunctionDatatypeAvailable(this.sr, {
          parameters: type.parameters.map((p) => ({
            optional: p.optional,
            type: this.elaborateDatatype(p.type),
          })),
          returnType: this.elaborateDatatype(type.returnType),
          vararg: type.vararg,
          mutability: type.mutability,
          externC: type.externLanguage === EExternLanguage.Extern_C,
          requires: {
            final: true,
            pure: type.requires.pure,
            noreturn: type.requires.noreturn,
            noreturnIf: type.requires.noreturnIf,
          },
          sourceloc: type.sourceloc,
        });
        return result;
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.StackArrayTypeDefinitionExpr: {
        // The size is a general expression -- typically a literal, but it
        // may also reference a generic parameter (`N`) or be a
        // comptime-constant expression (`N + 1`) -- so elaborate it as a
        // value first and then CTFE-evaluate it down to a concrete integer,
        // the same way any other comptime-constant expression is resolved.
        const lengthExprId = this.expr(type.length, undefined)[1];
        const lengthExpr = this.sr.exprNodes.get(lengthExprId);

        // Function signatures are elaborated once "ungrounded" (generics left
        // as bare GenericParameterDatatype placeholders, with no substitution
        // available yet) purely to compute a cache identity -- see
        // elaborateFunctionSignature(). `N` isn't bound to a real value in
        // that pass, so CTFE can't succeed yet; that's expected, not an
        // error. The real, substituted elaboration happens again per
        // call-site instantiation (elaborateFunctionSymbol), where `N` is
        // concrete and this placeholder length is discarded in favor of the
        // real one.
        // The placeholder remembers N, so that overload resolution can
        // deduce it from an argument's length (collectGenericDeductions).
        if (
          lengthExpr.variant === Semantic.ENode.DatatypeAsValueExpr &&
          this.sr.typeDefNodes.get(
            this.sr.typeUseNodes.get(lengthExpr.type).type
          ).variant === Semantic.ENode.GenericParameterDatatype
        ) {
          return makeStackArrayDatatypeAvailable(
            this.sr,
            this.elaborateDatatype(type.datatype),
            0n,
            type.mutability,
            EStorageClass.Value,
            type.sourceloc,
            this.sr.typeUseNodes.get(lengthExpr.type).type
          );
        }

        const length = EvalCTFENumericValue(
          this.sr,
          lengthExprId,
          type.sourceloc
        );

        return makeStackArrayDatatypeAvailable(
          this.sr,
          this.elaborateDatatype(type.datatype),
          length,
          type.mutability,
          EStorageClass.Value,
          type.sourceloc
        );
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.DynamicArrayTypeDefinitionExpr: {
        return makeDynamicArrayDatatypeAvailable(
          this.sr,
          this.elaborateDatatype(type.datatype),
          type.mutability,
          EStorageClass.Value,
          type.sourceloc
        );
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      // case Collect.ENode.NamedDatatype: {
      //   const primitive = stringToPrimitive(type.name);
      //   if (primitive) {
      //     if (type.genericArgs.length > 0) {
      //       throw new CompilerError(`Type ${type.name} is not generic`, type.sourceloc);
      //     }
      //     return makePrimitiveAvailable(this.sr, primitive, type.mutability, type.sourceloc);
      //   }

      //   if (type.name === "false" || type.name === "true") {
      //     if (type.genericArgs.length !== 0) {
      //       throw new CompilerError(
      //         `A false/true-type cannot have generic arguments`,
      //         type.sourceloc,
      //       );
      //     }
      //     return this.sr.b.literalType(
      //       {
      //         type: EPrimitive.bool,
      //         value: type.name === "true",
      //       },
      //       type.sourceloc,
      //     );
      //   }

      //   if (type.name === "rx") {
      //     if (type.genericArgs.length !== 0) {
      //       throw new CompilerError(`A namespace cannot have generic parameters`, type.sourceloc);
      //     }

      //     if (type.innerNested) {
      //       const innerTypeUse = this.sr.cc.typeUseNodes.get(type.innerNested);
      //       if (innerTypeUse.variant === Collect.ENode.NamedDatatype) {

      //         if (innerTypeUse.name === "Reactive") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.Reactive<T> requires exactly 1 generic argument`,
      //               type.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(
      //               `rx.Reactive<T> cannot be inline`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.Reactive<T> is not a namespace`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.Reactive<T> requires T to resolve to a datatype`,
      //               type.sourceloc,
      //             );
      //           }

      //           return makeReactiveDatatypeAvailable(
      //             this.sr,
      //             genericArgExpr.type,
      //             innerTypeUse.mutability,
      //             innerTypeUse.sourceloc,
      //           );
      //         }

      //         if (innerTypeUse.name === "UnwrapReactive") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.UnwrapReactive<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(
      //               `rx.UnwrapReactive<T> cannot be inline`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.UnwrapReactive<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr, genericArgExprId] = this.expr(
      //             innerTypeUse.genericArgs[0],
      //             undefined,
      //           );
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.UnwrapReactive<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const expr = this.sr.exprNodes.get(
      //             this.sr.e.unwrapReactiveOrComputedIfPossible(genericArgExprId),
      //           );
      //           return expr.type;
      //         }

      //         if (innerTypeUse.name === "IsReactive") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.IsReactive<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(`IsReactive<T> cannot be inline`, innerTypeUse.sourceloc);
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.IsReactive<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.IsReactive<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const typeUse = this.sr.typeUseNodes.get(genericArgExpr.type);
      //           const typeDef = this.sr.typeDefNodes.get(typeUse.type);
      //           return this.sr.b.literalType(
      //             {
      //               type: EPrimitive.bool,
      //               value: typeDef.variant === Semantic.ENode.ReactiveDatatype,
      //             },
      //             innerTypeUse.sourceloc,
      //           );
      //         }
      //         if (innerTypeUse.name === "IsShallowReactive") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.IsShallowReactive<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(
      //               `IsShallowReactive<T> cannot be inline`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.IsShallowReactive<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.IsShallowReactive<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const typeUse = this.sr.typeUseNodes.get(genericArgExpr.type);
      //           const typeDef = this.sr.typeDefNodes.get(typeUse.type);
      //           return this.sr.b.literalType(
      //             {
      //               type: EPrimitive.bool,
      //               value: typeDef.variant === Semantic.ENode.ShallowReactiveDatatype,
      //             },
      //             innerTypeUse.sourceloc,
      //           );
      //         }
      //         if (innerTypeUse.name === "IsComputed") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(`IsComputed<T> cannot be inline`, innerTypeUse.sourceloc);
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const typeUse = this.sr.typeUseNodes.get(genericArgExpr.type);
      //           const typeDef = this.sr.typeDefNodes.get(typeUse.type);
      //           return this.sr.b.literalType(
      //             {
      //               type: EPrimitive.bool,
      //               value: typeDef.variant === Semantic.ENode.ComputedDatatype,
      //             },
      //             innerTypeUse.sourceloc,
      //           );
      //         }

      //         if (innerTypeUse.name === "IsComputed") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(`IsComputed<T> cannot be inline`, innerTypeUse.sourceloc);
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.IsComputed<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const typeUse = this.sr.typeUseNodes.get(genericArgExpr.type);
      //           const typeDef = this.sr.typeDefNodes.get(typeUse.type);
      //           return this.sr.b.literalType(
      //             {
      //               type: EPrimitive.bool,
      //               value: typeDef.variant === Semantic.ENode.ComputedDatatype,
      //             },
      //             innerTypeUse.sourceloc,
      //           );
      //         }

      //         if (innerTypeUse.name === "Computed") {
      //           if (innerTypeUse.genericArgs.length !== 1) {
      //             throw new CompilerError(
      //               `rx.Computed<T> requires exactly 1 generic argument`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           if ((innerTypeUse.storage === EStorageClass.Value)) {
      //             throw new CompilerError(`Computed<T> cannot be inline`, innerTypeUse.sourceloc);
      //           }

      //           if (innerTypeUse.innerNested) {
      //             throw new CompilerError(
      //               `rx.Computed<T> does not have children`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           const [genericArgExpr] = this.expr(innerTypeUse.genericArgs[0], undefined);
      //           if (genericArgExpr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      //             throw new CompilerError(
      //               `rx.Computed<T> requires T to resolve to a datatype`,
      //               innerTypeUse.sourceloc,
      //             );
      //           }

      //           return makeComputedDatatypeAvailable(
      //             this.sr,
      //             genericArgExpr.type,
      //             innerTypeUse.mutability,
      //             innerTypeUse.sourceloc,
      //           );
      //         }
      //       }
      //     }
      //   }

      //   // Generic placeholders (e.g. T) are anchored to genericsScope and must keep
      //   // their visibility/precedence even if currentScope temporarily moves.
      //   const genericScopeResult = Semantic.tryLookupSymbol(this.sr, type.name, {
      //     startLookupInScope: this.currentContext.genericsScope,
      //     sourceloc: type.sourceloc,
      //   });

      //   let foundResult:
      //     | { type: "semantic"; id: Semantic.ExprId; crossedLambdaScope: Collect.ScopeId | null }
      //     | { type: "collect"; id: Collect.SymbolId; crossedLambdaScope: Collect.ScopeId | null }
      //     | undefined;

      //   if (
      //     genericScopeResult &&
      //     genericScopeResult.type === "collect" &&
      //     this.sr.cc.symbolNodes.get(genericScopeResult.id).variant ===
      //       Collect.ENode.GenericTypeParameterSymbol
      //   ) {
      //     foundResult = genericScopeResult;
      //   } else {
      //     foundResult = Semantic.tryLookupSymbol(this.sr, type.name, {
      //       startLookupInScope: this.currentContext.currentScope,
      //       sourceloc: type.sourceloc,
      //     });
      //   }

      //   if (!foundResult) {
      //     throw new CompilerError(
      //       `Symbol '${type.name}' was not declared in this scope`,
      //       type.sourceloc,
      //     );
      //   }
      //   if (foundResult.type === "semantic") {
      //     const e = this.sr.exprNodes.get(foundResult.id);
      //     if (e.variant === Semantic.ENode.DatatypeAsValueExpr) {
      //       return e.type;
      //     }
      //     assert(false);
      //   }
      //   let foundId = foundResult.id;
      //   let found = this.sr.cc.symbolNodes.get(foundId);

      //   if (found.variant === Collect.ENode.GenericTypeParameterSymbol) {
      //     const mappedTo = this.currentContext.substitute.get(foundId);
      //     if (mappedTo && !args?.noSubstituteGenerics) {
      //       const mapped = this.sr.exprNodes.get(mappedTo);
      //       if (mapped.variant === Semantic.ENode.DatatypeAsValueExpr) {
      //         return mapped.type;
      //       } else if (mapped.variant === Semantic.ENode.LiteralExpr) {
      //         // Convert literal expression to a literal datatype
      //         return this.sr.b.literalType(mapped.literal, type.sourceloc);
      //       } else {
      //         throw new CompilerError(
      //           `Generic placeholder '${type.name}' resolves to value '${Semantic.serializeExpr(
      //             this.sr,
      //             mappedTo,
      //           )}', which cannot be used as a datatype`,
      //           type.sourceloc,
      //         );
      //       }
      //     } else {
      //       return makeTypeUse(
      //         this.sr,
      //         this.sr.b.addType(this.sr, {
      //           variant: Semantic.ENode.GenericParameterDatatype,
      //           name: found.name,
      //           collectedParameter: foundId,
      //           concrete: false,
      //         })[1],
      //         type.mutability,
      //         false,
      //         type.sourceloc,
      //       )[1];
      //     }
      //   } else if (found.variant === Collect.ENode.TypeDefSymbol) {
      //     const typedef = this.sr.cc.typeDefNodes.get(found.typeDef);
      //     if (typedef.variant === Collect.ENode.TypeDefAlias) {
      //       return this.elaborateTypeDefAlias(
      //         typedef,
      //         type.genericArgs,
      //         type.innerNested,
      //         type.mutability,
      //         type.storage,
      //         type.sourceloc,
      //       );
      //     } else if (typedef.variant === Collect.ENode.StructTypeDef) {
      //       const generics = type.genericArgs.map((g) => {
      //         return this.withContext(
      //           {
      //             context: this.currentContext,
      //             inAttemptExpr: null,
      //             inFunction: null,
      //           },
      //           () => this.expressionAsGenericArg(g),
      //         );
      //       });

      //       const structId = this.instantiateAndElaborateStructWithGenerics(
      //         found.typeDef,
      //         generics,
      //         type.sourceloc,
      //       );
      //       const struct = this.sr.typeDefNodes.get(structId);
      //       assert(struct.variant === Semantic.ENode.StructDatatype);
      //       const structScope = this.sr.cc.scopeNodes.get(typedef.lexicalScope);
      //       assert(structScope.variant === Collect.ENode.StructLexicalScope);

      //       if (type.innerNested) {
      //         // Here we need to merge the context from the parent into the child
      //         let cachedParentSubstitutions = undefined as Semantic.ElaborationContext | undefined;
      //         const entry = this.sr.elaboratedStructDatatypes.get(found.typeDef);

      //         for (const cache of entry || []) {
      //           if (
      //             cache.canonicalizedGenerics.length === generics.length &&
      //             cache.canonicalizedGenerics.every(
      //               (g, i) => g === Semantic.canonicalizeGenericExpr(this.sr, generics[i]),
      //             )
      //           ) {
      //             cachedParentSubstitutions = cache.substitutionContext;
      //             break;
      //           }
      //         }
      //         assert(cachedParentSubstitutions);
      //         return this.withContext(
      //           {
      //             context: Semantic.mergeSubstitutionContext(
      //               cachedParentSubstitutions,
      //               this.currentContext,
      //               {
      //                 currentScope: typedef.lexicalScope,
      //                 genericsScope: this.currentContext.genericsScope,
      //                 instanceDeps: {
      //                   instanceDependsOn: new Map(),
      //                   structMembersDependOn: new Map(),
      //                   symbolDependsOn: new Map(),
      //                 },
      //               },
      //             ),
      //             inAttemptExpr: null,
      //             inFunction: null,
      //           },
      //           () => {
      //             // Use the outermost modifiers and ignore the inner ones
      //             const typeUseId = this.lookupAndElaborateDatatype(type.innerNested!);
      //             const typeUse = this.sr.typeUseNodes.get(typeUseId);
      //             return makeTypeUse(
      //               this.sr,
      //               typeUse.type,
      //               type.mutability,
      //               type.storage,
      //               type.sourceloc,
      //             )[1];
      //           },
      //         );
      //       } else {
      //         return makeTypeUse(
      //           this.sr,
      //           structId,
      //           type.mutability,
      //           type.storage,
      //           type.sourceloc,
      //         )[1];
      //       }
      //     } else if (typedef.variant === Collect.ENode.NamespaceTypeDef) {
      //       if (!type.innerNested) {
      //         return makeTypeUse(
      //           this.sr,
      //           this.namespace(found.typeDef),
      //           type.mutability,
      //           type.storage,
      //           type.sourceloc,
      //         )[1];
      //       }
      //       return this.withContext(
      //         {
      //           context: Semantic.isolateElaborationContext(this.currentContext, {
      //             currentScope: typedef.namespaceScope,
      //             genericsScope: this.currentContext.genericsScope,
      //             constraints: this.currentContext.constraints,
      //             instanceDeps: {
      //               instanceDependsOn: new Map(),
      //               structMembersDependOn: new Map(),
      //               symbolDependsOn: new Map(),
      //             },
      //           }),
      //           inAttemptExpr: null,
      //           inFunction: null,
      //         },
      //         () => {
      //           // Use the outermost modifiers and ignore the inner ones
      //           const typeUseId = this.lookupAndElaborateDatatype(type.innerNested!);
      //           const typeUse = this.sr.typeUseNodes.get(typeUseId);
      //           return makeTypeUse(
      //             this.sr,
      //             typeUse.type,
      //             type.mutability,
      //             type.storage,
      //             type.sourceloc,
      //           )[1];
      //         },
      //       );
      //     } else if (typedef.variant === Collect.ENode.EnumTypeDef) {
      //       return makeTypeUse(
      //         this.sr,
      //         this.enum(found.typeDef),
      //         type.mutability,
      //         type.storage,
      //         type.sourceloc,
      //       )[1];
      //     }
      //   }
      //   throw new CompilerError(
      //     `Symbol '${type.name}' cannot be used as a datatype here`,
      //     type.sourceloc,
      //   );
      // }

      // case Collect.ENode.ParameterPackDatatypeExpr: {
      //   return this.sr.b.paramPackTypeUse(
      //     EDatatypeMutability.Default,
      //     type.sourceloc
      //   );
      // }

      case Collect.ENode.UntaggedUnionTypeDefinitionExpr: {
        const rawMembers = type.members.map((m) => this.elaborateDatatype(m));
        return this.sr.b.untaggedUnionTypeUse(rawMembers, type.sourceloc);
      }

      case Collect.ENode.TupleTypeDefinitionExpr: {
        const elements = type.elements.map((e) => {
          const element = this.elaborateDatatype(e);
          this.rejectVoidTupleElement(element, type.sourceloc);
          return element;
        });
        return makeTupleDatatypeAvailable(
          this.sr,
          elements,
          EDatatypeMutability.Default,
          type.sourceloc
        );
      }

      case Collect.ENode.TaggedUnionTypeDefinitionExpr: {
        const rawMembers = type.members.map((m) => ({
          tag: m.tag,
          type: this.elaborateDatatype(m.type),
        }));
        return this.sr.b.taggedUnionTypeUse(
          rawMembers,
          type.nodiscard,
          type.sourceloc
        );
      }

      case Collect.ENode.LiteralExpr: {
        return this.sr.b.literalType(type.literal, type.sourceloc);
      }

      case Collect.ENode.BinaryExpr: {
        if (type.operation === EBinaryOperation.BitwiseOr) {
          const leftType = this.evaluateExpressionToDatatype(
            this.expr(type.left, {})[1]
          );
          const rightType = this.evaluateExpressionToDatatype(
            this.expr(type.right, {})[1]
          );
          return this.sr.b.untaggedUnionTypeUse(
            [leftType, rightType],
            type.sourceloc
          );
        } else {
          throw new CompilerError(
            `Unexpected binary operation on a datatype`,
            type.sourceloc,
            HazeErrorCode.UnexpectedBinaryOperationDatatype
          );
        }
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      default:
        assert(false, Collect.ENode[(type as any).variant]);
    }
  }

  /**
   * A closure holds a *copy* of every variable it captured by value
   * (R&D/Storage Classes and References.md §7.1). Writing to that copy from
   * inside the closure would be a silent no-op for the outer variable, which
   * is exactly the JavaScript-style shared-counter code this model replaces,
   * so it is rejected with a pointer at the fix: share it through a stackref.
   * Writes *through* a reference reached from the copy (`captured.refField.x`)
   * are fine -- they mutate the shared object, not the copy.
   */
  assertNotWriteToByValueCapture(
    targetExprId: Semantic.ExprId,
    sourceloc: SourceLoc
  ) {
    // Find the root symbol of the assignment target, stopping at any link
    // that goes through a reference.
    let cur = this.sr.exprNodes.get(targetExprId);
    while (true) {
      if (cur.variant === Semantic.ENode.MemberAccessExpr) {
        const objExpr = this.sr.exprNodes.get(cur.expr);
        const objUse = this.sr.typeUseNodes.get(
          this.resolveAlias(objExpr.type)
        );
        const objDef = this.sr.typeDefNodes.get(objUse.type);
        if (
          objDef.variant !== Semantic.ENode.StructDatatype ||
          objUse.storage !== EStorageClass.Value
        ) {
          return;
        }
        cur = objExpr;
        continue;
      }
      if (cur.variant === Semantic.ENode.UnionToValueCastExpr) {
        cur = this.sr.exprNodes.get(cur.expr);
        continue;
      }
      // A field selected across a union's variants is written in place,
      // exactly like a member of the variant itself.
      if (cur.variant === Semantic.ENode.UnionMemberSelectExpr) {
        cur = this.sr.exprNodes.get(cur.branches[0].value);
        continue;
      }
      break;
    }
    if (cur.variant !== Semantic.ENode.SymbolValueExpr) {
      return;
    }
    const symbolId = cur.symbol;
    const rootSymbol = this.sr.symbolNodes.get(symbolId);

    // Innermost enclosing lambda scope, if any.
    let scopeId = this.currentContext.currentScope;
    let lambdaScopeId: Collect.ScopeId | null = null;
    while (true) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      if (scope.variant === Collect.ENode.LambdaScope) {
        lambdaScopeId = scopeId;
        break;
      }
      if (!("parentScope" in scope)) {
        break;
      }
      scopeId = scope.parentScope;
    }
    const lambdaId =
      lambdaScopeId === null
        ? undefined
        : this.currentContext.elaboratedLambdaExprs.get(lambdaScopeId);
    const lambda =
      lambdaId === undefined ? null : this.sr.exprNodes.get(lambdaId);
    const capture =
      lambda &&
      lambda.variant === Semantic.ENode.CallableExpr &&
      lambda.envType?.type === "lambda"
        ? lambda.envType.captures.find(
            (c) => c.capturedSymbol === symbolId && c.byValue
          )
        : undefined;
    if (!capture) {
      // Not a write inside a capturing closure. But a write in the declaring
      // scope *after* some closure took a by-value copy leaves that closure
      // with a stale value -- the same shared-state mistake from the other side.
      const staleAt =
        rootSymbol.variant === Semantic.ENode.VariableSymbol
          ? this.staleByValueCapture(rootSymbol)
          : null;
      if (rootSymbol.variant === Semantic.ENode.VariableSymbol && staleAt) {
        // A warning, not an error: the closure may well be finished by now,
        // and for one that was stored or handed to a retaining function that
        // is not knowable locally.
        const msg = `'${rootSymbol.name}' was captured by value by a closure at ${formatSourceLoc(staleAt)}; if that closure is still alive, it keeps the old value. To share it, declare it as a stack reference ('let stackref ${rootSymbol.name} = Box(...)') or a 'ref'.`;
        printWarningMessage(
          msg,
          sourceloc,
          HazeErrorCode.WriteAfterByValueCapture
        );
        return;
      }
      return;
    }
    throw new CompilerError(
      `Cannot assign to '${capture.name}' inside this closure: it is captured by value, so the closure only holds a copy and the outer variable would not change. To share it, declare it as a stack reference (e.g. 'let stackref ${capture.name} = Box(...)') or a 'ref'.`,
      sourceloc,
      HazeErrorCode.WriteToByValueCapture
    );
  }

  // Where a closure that may still be alive took a by-value copy of
  // `variable`, or null if no such closure exists. A lambda literal handed
  // straight to a non-retaining parameter (CallableExpr.stackEnv) is gone
  // when that call returns, so `acc = fold(() => ... acc ...)` -- and any
  // write after it -- leaves no copy behind to go stale. A closure nested
  // inside it took its own copy and is judged on its own.
  staleByValueCapture(variable: Semantic.VariableSymbol): SourceLoc | null {
    for (const capture of variable.byValueCaptures ?? []) {
      const lambda = this.sr.exprNodes.get(capture.lambda);
      assert(lambda.variant === Semantic.ENode.CallableExpr);
      if (!lambda.stackEnv) {
        return capture.sourceloc;
      }
    }
    return null;
  }

  assignmentExpr(
    assignment: Collect.ExprAssignmentExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const [targetExpr, targetExprId] = this.expr(assignment.expr, {
      unsafe: inference?.unsafe,
    });
    this.rejectTupleDynamicWrite(targetExprId, assignment.sourceloc);

    // A field accessed across a union with a different type per variant:
    // assign every variant's own field, the value converted for each.
    const unionWrite = this.unionFieldDispatches.get(targetExprId);
    if (unionWrite !== undefined) {
      return this.distributeUnionWrite(
        unionWrite,
        assignment.sourceloc,
        (valueId) =>
          this.withPreElaborated(
            assignment.expr,
            [this.sr.exprNodes.get(valueId), valueId],
            () => this.assignmentExpr(assignment, inference)
          )[1]
      );
    }

    // Fix assignment to unions. This is so you can assign a union if the union was already narrowed (unnarrowing it here)
    let targetExprUnionUnwrappedId = targetExprId;
    if (targetExpr.variant === Semantic.ENode.UnionToValueCastExpr) {
      targetExprUnionUnwrappedId = targetExpr.expr;
    }
    const targetExprUnionUnwrapped = this.sr.exprNodes.get(
      targetExprUnionUnwrappedId
    );

    const [valueExpr, valueExprId] = this.expr(assignment.value, {
      gonnaInstantiateStructWithType: targetExprUnionUnwrapped.type,
      unsafe: inference?.unsafe,
    });

    this.assertNotIntrinsic(valueExpr, "assigned to a variable");
    this.assertNotWriteToByValueCapture(targetExprId, assignment.sourceloc);

    const lhsTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(targetExpr.type)
    );
    const lhsType = this.sr.typeDefNodes.get(lhsTypeUse.type);

    if (
      assignment.operation === EAssignmentOperation.Assign &&
      lhsType.variant === Semantic.ENode.StructDatatype
    ) {
      // The scan below sees only overloads something already elaborated, so
      // `x := y` depended on elaboration order: a struct's `operator:=` from
      // another module was missing ("no matching assignment operator") until
      // an unrelated use elaborated it.
      this.ensureOperatorOverloadsElaborated(
        targetExpr.type,
        "__operator_assign",
        assignment.sourceloc
      );
      // Try to find a matching overload
      let exactMatchId: Semantic.SymbolId | undefined;
      let convertedValueExprId: Semantic.ExprId = valueExprId;
      lhsType.methods.forEach((m) => {
        const method = this.sr.symbolNodes.get(m);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        if (method.overloadedOperator !== EOverloadedOperator.Assign) {
          return;
        }

        const ftype = this.sr.typeDefNodes.get(method.type);
        assert(ftype.variant === Semantic.ENode.FunctionDatatype);

        if (ftype.parameters.length !== 1) {
          return;
        }

        const unwrappedValueExprId =
          this.unwrapReactiveOrComputedIfPossible(valueExprId);
        const conversion = Conversion.MakeConversion(
          this.sr,
          unwrappedValueExprId,
          ftype.parameters[0].type,
          this.currentContext.constraints,
          assignment.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        );
        if (!conversion.ok) {
          return;
        }

        if (exactMatchId !== undefined) {
          throw new CompilerError(
            "Operator access is ambiguous",
            assignment.sourceloc,
            HazeErrorCode.OperatorAccessAmbiguous
          );
        }
        exactMatchId = m;
        convertedValueExprId = conversion.expr;
      });

      if (exactMatchId) {
        const method = this.sr.symbolNodes.get(exactMatchId);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        const instanceIds: Semantic.InstanceId[] = [];

        assert(this.sr.e.inFunction);
        const functionSymbol = this.sr.symbolNodes.get(this.sr.e.inFunction);
        assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
        instanceIds.forEach((i) => functionSymbol.createsInstanceIds.add(i));

        // Note:
        // For control flow and write analysis, only target and value are required and
        // LHS handling is not required, since this is not a symbol value access with a primitive read
        // and instead an operator overload that translates into a function call
        // (and very likely then performs an actual symbol write inside of the operator).
        // We do not care about it here because the CallExpr then internally
        // will insert a write if the operator actually is a mutating method.

        const calledExpr = this.sr.b.callableExpr(
          exactMatchId,
          {
            type: "method",
            thisExprType: makeTypeUse(
              this.sr,
              this.sr.typeUseNodes.get(targetExpr.type).type,
              EDatatypeMutability.Mut,
              EStorageClass.Ref,
              assignment.sourceloc
            )[1],
          },
          {
            type: "method",
            thisExpr: targetExprId,
          },
          assignment.sourceloc
        )[1];

        assert(this.inFunction);
        return this.sr.b.callExpr(
          calledExpr,
          [convertedValueExprId],
          this.inFunction,
          assignment.sourceloc
        );
      }

      throw new CompilerError(
        `Expression of type '${Semantic.serializeTypeUseWithAliasAKA(
          this.sr,
          targetExpr.type
        )}' is not a valid LHS, no matching assignment operator overload exists`,
        assignment.sourceloc,
        HazeErrorCode.ExpressionTypeNotValidLHSNoMatchingAssignment
      );
    }

    if (
      assignment.operation === EAssignmentOperation.Assign &&
      (lhsType.variant === Semantic.ENode.ShallowReactiveDatatype ||
        lhsType.variant === Semantic.ENode.ReactiveDatatype)
    ) {
      if (targetExpr.isTemporary) {
        throw new CompilerError(
          `Cannot assign to a temporary of type ${Semantic.serializeTypeUse(this.sr, targetExpr.type)}`,
          assignment.sourceloc,
          HazeErrorCode.CannotAssignTemporaryType2
        );
      }

      const writes = this.sr.b.updateLHSDependencies(
        targetExprId,
        targetExpr.instanceIds
      );

      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ReactiveWriteExpr,
        instanceIds: [...targetExpr.instanceIds],
        value: Conversion.MakeConversionOrThrow(
          this.sr,
          valueExprId,
          lhsType.wrappedType,
          this.currentContext.constraints,
          assignment.sourceloc,
          Conversion.Mode.Implicit,
          inference?.unsafe ?? false
        ),
        target: targetExprId,
        type: targetExpr.type,
        sourceloc: assignment.sourceloc,
        isTemporary: true,
        flow: targetExpr.flow.withAll(valueExpr.flow),
        writes: targetExpr.writes.withAll(valueExpr.writes).withAll(writes),
      });
    }

    // Compound assignment on reactive types: x += 1, x -= 1, etc.
    // Desugars to ReactiveWriteExpr(target, BinaryExpr(ReactiveReadExpr(target), value, op))
    if (
      assignment.operation !== EAssignmentOperation.Rebind &&
      assignment.operation !== EAssignmentOperation.Assign &&
      (lhsType.variant === Semantic.ENode.ReactiveDatatype ||
        lhsType.variant === Semantic.ENode.ShallowReactiveDatatype)
    ) {
      const innerTypeId = lhsType.wrappedType;
      const innerTypeDefId = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(innerTypeId)
      ).type;
      const rhsTypeDefId = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(valueExpr.type)
      ).type;
      const opTextMap: Record<number, string> = {
        [EAssignmentOperation.Add]: "+=",
        [EAssignmentOperation.Subtract]: "-=",
        [EAssignmentOperation.Multiply]: "*=",
        [EAssignmentOperation.Divide]: "/=",
        [EAssignmentOperation.Modulo]: "%=",
      };
      this.checkCompoundAssignmentTypes(
        innerTypeDefId,
        rhsTypeDefId,
        opTextMap[assignment.operation] ?? "?=",
        Semantic.serializeTypeUse(this.sr, innerTypeId),
        Semantic.serializeTypeUse(this.sr, valueExpr.type),
        assignment.sourceloc
      );
      const convertedValueId = Conversion.MakeConversionOrThrow(
        this.sr,
        valueExprId,
        innerTypeId,
        this.currentContext.constraints,
        assignment.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
      const [_, readId] = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ReactiveReadExpr,
        instanceIds: [],
        value: targetExprId,
        type: innerTypeId,
        sourceloc: assignment.sourceloc,
        isTemporary: true,
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
      });
      const opToBinary: Record<number, EBinaryOperation> = {
        [EAssignmentOperation.Add]: EBinaryOperation.Add,
        [EAssignmentOperation.Subtract]: EBinaryOperation.Subtract,
        [EAssignmentOperation.Multiply]: EBinaryOperation.Multiply,
        [EAssignmentOperation.Divide]: EBinaryOperation.Divide,
        [EAssignmentOperation.Modulo]: EBinaryOperation.Modulo,
      };
      // innerTypeId
      const [__, sumId] = this.sr.b.binaryExpr(
        readId,
        opToBinary[assignment.operation],
        convertedValueId,
        assignment.sourceloc
      );
      const writes = this.sr.b.updateLHSDependencies(
        targetExprId,
        valueExpr.instanceIds
      );
      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ReactiveWriteExpr,
        instanceIds: [...targetExpr.instanceIds],
        value: sumId,
        target: targetExprId,
        type: targetExpr.type,
        sourceloc: assignment.sourceloc,
        isTemporary: true,
        flow: targetExpr.flow.withAll(valueExpr.flow),
        writes: targetExpr.writes.withAll(valueExpr.writes).withAll(writes),
      });
    }

    // Compound assignment operators: type-check per target-realm semantics
    if (
      assignment.operation !== EAssignmentOperation.Rebind &&
      assignment.operation !== EAssignmentOperation.Assign
    ) {
      const lhsTypeUseResolved = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(targetExprUnionUnwrapped.type)
      );
      const rhsTypeUseResolved = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(valueExpr.type)
      );
      const opTextMap: Record<number, string> = {
        [EAssignmentOperation.Add]: "+=",
        [EAssignmentOperation.Subtract]: "-=",
        [EAssignmentOperation.Multiply]: "*=",
        [EAssignmentOperation.Divide]: "/=",
        [EAssignmentOperation.Modulo]: "%=",
      };
      const opText = opTextMap[assignment.operation] ?? "?=";
      this.checkCompoundAssignmentTypes(
        lhsTypeUseResolved.type,
        rhsTypeUseResolved.type,
        opText,
        Semantic.serializeTypeUse(this.sr, targetExprUnionUnwrapped.type),
        Semantic.serializeTypeUse(this.sr, valueExpr.type),
        assignment.sourceloc
      );
      // An integer mutating a float (allowed above) is computed in the
      // float's realm: lowering emits `target = target OP value`, whose
      // operands must share one type.
      const compoundValueId =
        Conversion.isFloat(this.sr, lhsTypeUseResolved.type) &&
        Conversion.isIntegerById(this.sr, rhsTypeUseResolved.type)
          ? Conversion.MakeConversionOrThrow(
              this.sr,
              valueExprId,
              targetExprUnionUnwrapped.type,
              this.currentContext.constraints,
              assignment.sourceloc,
              Conversion.Mode.Implicit,
              inference?.unsafe ?? false
            )
          : valueExprId;
      // Emit compound assignment node; lowering collapses it to target = target OP value
      const writes = this.sr.b.updateLHSDependencies(
        targetExprUnionUnwrappedId,
        valueExpr.instanceIds
      );
      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ExprAssignmentExpr,
        instanceIds: [...valueExpr.instanceIds],
        value: compoundValueId,
        target: targetExprUnionUnwrappedId,
        operation: assignment.operation,
        type: targetExprUnionUnwrapped.type,
        sourceloc: assignment.sourceloc,
        isTemporary: true,
        flow: targetExpr.flow.withAll(valueExpr.flow),
        writes: targetExpr.writes.withAll(valueExpr.writes).withAll(writes),
      });
    }

    return this.sr.b.assignment(
      targetExprUnionUnwrappedId,
      assignment.operation,
      valueExprId,
      this.currentContext.constraints,
      assignment.sourceloc,
      inference
    );
  }

  checkCompoundAssignmentTypes(
    lhsTypeId: Semantic.TypeDefId,
    rhsTypeId: Semantic.TypeDefId,
    opText: string,
    lhsTypeText: string,
    rhsTypeText: string,
    sourceloc: import("../shared/Errors").SourceLoc
  ) {
    const lhsIsInteger = Conversion.isIntegerById(this.sr, lhsTypeId);
    const lhsIsFloat = Conversion.isFloat(this.sr, lhsTypeId);
    const rhsIsInteger = Conversion.isIntegerById(this.sr, rhsTypeId);
    const rhsIsFloat = Conversion.isFloat(this.sr, rhsTypeId);

    if (!(lhsIsInteger || lhsIsFloat)) {
      throw new CompilerError(
        `Operator '${opText}' requires a numeric left-hand side, got '${lhsTypeText}'`,
        sourceloc,
        HazeErrorCode.OperatorRequiresNumericLeftHandSideGot
      );
    }
    if (!(rhsIsInteger || rhsIsFloat)) {
      throw new CompilerError(
        `Operator '${opText}' requires a numeric right-hand side, got '${rhsTypeText}'`,
        sourceloc,
        HazeErrorCode.OperatorRequiresNumericRightHandSideGot
      );
    }
    if (lhsIsInteger && rhsIsFloat) {
      throw new CompilerError(
        `Cannot use '${opText}' to mutate integer '${lhsTypeText}' with a floating-point value '${rhsTypeText}': approximate values cannot implicitly mutate exact integer realms. Use an explicit conversion (e.g. 'value.floor() as ${lhsTypeText}') to choose a rounding strategy`,
        sourceloc,
        HazeErrorCode.CannotUseMutateIntegerWithFloatingPointValue
      );
    }
    if (lhsIsFloat && rhsIsFloat && lhsTypeId !== rhsTypeId) {
      throw new CompilerError(
        `Cannot use '${opText}' between different floating-point realms '${lhsTypeText}' and '${rhsTypeText}': explicit precision realms must not silently mix. Cast the right-hand side to '${lhsTypeText}' first`,
        sourceloc,
        HazeErrorCode.CannotUseBetweenDifferentFloatingPointRealmsAnd
      );
    }
    // All other combos (integer+integer, float+integer) are allowed by target-realm semantics
  }

  // Shared reactive desugaring for ++/--: emits ReactiveWriteExpr(target, ReactiveReadExpr(target) OP 1)
  private incrReactiveExpr(
    exprNode: Semantic.Expression,
    exprId: Semantic.ExprId,
    operation: EIncrOperation,
    opStr: string,
    sourceloc: import("../shared/Errors").SourceLoc,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const typeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(exprNode.type)).type
    ) as Semantic.ReactiveDatatypeDef | Semantic.ShallowReactiveDatatypeDef;
    const innerTypeId = typeDef.wrappedType;
    const innerTypeDefId = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(innerTypeId)
    ).type;
    const innerIsInteger = Conversion.isIntegerById(this.sr, innerTypeDefId);
    const innerIsFloat = Conversion.isFloat(this.sr, innerTypeDefId);
    if (!(innerIsInteger || innerIsFloat)) {
      throw new CompilerError(
        `'${opStr}' can only be applied to reactive values wrapping numeric types, got '${Semantic.serializeTypeUse(this.sr, exprNode.type)}'`,
        sourceloc,
        HazeErrorCode.CanOnlyBeAppliedReactiveValuesWrappingNumeric
      );
    }
    const oneLiteral = innerIsFloat
      ? this.sr.b.literal(1.0, sourceloc)
      : this.sr.b.literal(1n, sourceloc);
    const oneId = Conversion.MakeConversionOrThrow(
      this.sr,
      oneLiteral[1],
      innerTypeId,
      this.currentContext.constraints,
      sourceloc,
      Conversion.Mode.Implicit,
      inference?.unsafe ?? false
    );
    const [_, readId] = this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.ReactiveReadExpr,
      instanceIds: [],
      value: exprId,
      type: innerTypeId,
      sourceloc: sourceloc,
      isTemporary: true,
      flow: Semantic.FlowResult.fallthrough(),
      writes: Semantic.WriteResult.empty(),
    });
    const binaryOp =
      operation === EIncrOperation.Incr
        ? EBinaryOperation.Add
        : EBinaryOperation.Subtract;
    // innerTypeId,
    const [__, sumId] = this.sr.b.binaryExpr(
      readId,
      binaryOp,
      oneId,
      sourceloc
    );
    const writes = this.sr.b.updateLHSDependencies(
      exprId,
      exprNode.instanceIds
    );
    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.ReactiveWriteExpr,
      instanceIds: [...exprNode.instanceIds],
      value: sumId,
      target: exprId,
      type: exprNode.type,
      sourceloc: sourceloc,
      isTemporary: true,
      flow: exprNode.flow,
      writes: exprNode.writes.withAll(writes),
    });
  }

  preIncrExpr(
    preIncr: Collect.PreIncrExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const [exprNode, exprId] = this.expr(preIncr.expr, {
      unsafe: inference?.unsafe,
    });
    this.rejectTupleDynamicWrite(exprId, preIncr.sourceloc);

    // Across a union with a different type per variant: every variant's own
    // field (see assignmentExpr).
    const unionWrite = this.unionFieldDispatches.get(exprId);
    if (unionWrite !== undefined) {
      return this.distributeUnionWrite(
        unionWrite,
        preIncr.sourceloc,
        (valueId) =>
          this.withPreElaborated(
            preIncr.expr,
            [this.sr.exprNodes.get(valueId), valueId],
            () => this.preIncrExpr(preIncr, inference)
          )[1]
      );
    }
    const typeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(exprNode.type)
    );
    const lhsTypeDef = this.sr.typeDefNodes.get(typeUse.type);

    if (
      lhsTypeDef.variant === Semantic.ENode.ReactiveDatatype ||
      lhsTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype
    ) {
      const opStr = preIncr.operation === EIncrOperation.Incr ? "++" : "--";
      return this.incrReactiveExpr(
        exprNode,
        exprId,
        preIncr.operation,
        opStr,
        preIncr.sourceloc,
        inference
      );
    }

    const lhsIsInteger = Conversion.isIntegerById(this.sr, typeUse.type);
    const lhsIsFloat = Conversion.isFloat(this.sr, typeUse.type);
    if (!(lhsIsInteger || lhsIsFloat)) {
      const opStr = preIncr.operation === EIncrOperation.Incr ? "++" : "--";
      throw new CompilerError(
        `Prefix '${opStr}' can only be applied to numeric types, got '${Semantic.serializeTypeUse(this.sr, exprNode.type)}'`,
        preIncr.sourceloc,
        HazeErrorCode.PrefixCanOnlyBeAppliedNumericTypesGot
      );
    }
    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.PreIncrExpr,
      expr: exprId,
      operation: preIncr.operation,
      instanceIds: [...exprNode.instanceIds],
      type: exprNode.type,
      sourceloc: preIncr.sourceloc,
      isTemporary: true,
      flow: exprNode.flow,
      writes: exprNode.writes,
    });
  }

  postIncrExpr(
    postIncr: Collect.PostIncrExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const [exprNode, exprId] = this.expr(postIncr.expr, {
      unsafe: inference?.unsafe,
    });
    this.rejectTupleDynamicWrite(exprId, postIncr.sourceloc);

    // Across a union with a different type per variant: every variant's own
    // field (see assignmentExpr).
    const unionWrite = this.unionFieldDispatches.get(exprId);
    if (unionWrite !== undefined) {
      return this.distributeUnionWrite(
        unionWrite,
        postIncr.sourceloc,
        (valueId) =>
          this.withPreElaborated(
            postIncr.expr,
            [this.sr.exprNodes.get(valueId), valueId],
            () => this.postIncrExpr(postIncr, inference)
          )[1]
      );
    }
    const typeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(exprNode.type)
    );
    const lhsTypeDef = this.sr.typeDefNodes.get(typeUse.type);

    if (
      lhsTypeDef.variant === Semantic.ENode.ReactiveDatatype ||
      lhsTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype
    ) {
      const opStr = postIncr.operation === EIncrOperation.Incr ? "++" : "--";
      return this.incrReactiveExpr(
        exprNode,
        exprId,
        postIncr.operation,
        opStr,
        postIncr.sourceloc,
        inference
      );
    }

    const lhsIsInteger = Conversion.isIntegerById(this.sr, typeUse.type);
    const lhsIsFloat = Conversion.isFloat(this.sr, typeUse.type);
    if (!(lhsIsInteger || lhsIsFloat)) {
      const opStr = postIncr.operation === EIncrOperation.Incr ? "++" : "--";
      throw new CompilerError(
        `Postfix '${opStr}' can only be applied to numeric types, got '${Semantic.serializeTypeUse(this.sr, exprNode.type)}'`,
        postIncr.sourceloc,
        HazeErrorCode.PostfixCanOnlyBeAppliedNumericTypesGot
      );
    }
    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.PostIncrExpr,
      expr: exprId,
      operation: postIncr.operation,
      instanceIds: [...exprNode.instanceIds],
      type: exprNode.type,
      sourceloc: postIncr.sourceloc,
      isTemporary: true,
      flow: exprNode.flow,
      writes: exprNode.writes,
    });
  }

  elaborateParentSymbolFromCache(
    parentScopeId: Collect.ScopeId
  ): Semantic.SymbolId | null {
    const parentScope = this.sr.cc.scopeNodes.get(parentScopeId);
    if (parentScope.variant === Collect.ENode.StructLexicalScope) {
      // This parenting works by elaborating the lexical parent on demand. If we somehow got into it, to access one
      // of its children, then we must have the substitution context from the parent, and it must also be cached.
      // So we take the lexical parent, substitute all generics, and then use the cache to get the finished parent.
      const parentStructSymbol = this.sr.cc.symbolNodes.get(
        parentScope.owningSymbol
      );
      assert(parentStructSymbol.variant === Collect.ENode.TypeDefSymbol);
      const parentStruct = this.sr.cc.typeDefNodes.get(
        parentStructSymbol.typeDef
      );
      assert(parentStruct.variant === Collect.ENode.StructTypeDef);
      const parentGenericArgs = parentStruct.generics.map((g) => {
        const subst = this.currentContext.substitute.get(g);
        assert(subst);
        return subst;
      });

      const parentOwning = this.sr.cc.symbolNodes.get(parentScope.owningSymbol);
      assert(parentOwning.variant === Collect.ENode.TypeDefSymbol);
      const entries = this.sr.elaboratedStructDatatypes.get(
        parentOwning.typeDef
      );

      for (const cache of entries || []) {
        if (
          cache.canonicalizedGenerics.length === parentGenericArgs.length &&
          cache.canonicalizedGenerics.every(
            (g, i) =>
              g ===
              Semantic.canonicalizeGenericExpr(this.sr, parentGenericArgs[i])
          )
        ) {
          return this.sr.b.typeDefSymbol(cache.result)[1];
        }
      }
      assert(false, "Parent struct not found in cache: Impossible");
    } else if (parentScope.variant === Collect.ENode.NamespaceScope) {
      const sym = this.sr.cc.symbolNodes.get(parentScope.owningSymbol);
      assert(sym.variant === Collect.ENode.TypeDefSymbol);
      const namespace = this.namespaceIdentity(sym.typeDef);
      return this.sr.b.typeDefSymbol(namespace)[1];
    } else if (parentScope.variant === Collect.ENode.FunctionScope) {
      const collectedFunc = this.sr.cc.symbolNodes.get(
        parentScope.owningSymbol
      );
      assert(collectedFunc.variant === Collect.ENode.FunctionSymbol);

      const funcGenericArgs = collectedFunc.generics.map((g) => {
        const subst = this.currentContext.substitute.get(g);
        assert(subst);
        return subst;
      });

      const parameterPack = this.currentContext.elaboratedParameterPacks.get(
        parentScope.owningSymbol
      );
      assert(parameterPack);

      const entries = this.sr.elaboratedFuncdefSymbols.get(
        parentScope.owningSymbol
      );
      // Search most-recently-inserted first: a lambda created fresh on each
      // iteration of a `for comptime` unrolled loop shares its cache key
      // (originalFunction/genericArgs/paramPackTypes) with every other
      // iteration's lambda at the same source location, so several entries
      // can legitimately coexist here. This lookup only ever runs while a
      // function's own body is being elaborated (looking up its own parent),
      // and that function's entry was just inserted immediately before body
      // elaboration began -- so the newest matching entry is always the
      // right one; an older entry with the same key belongs to an earlier
      // iteration's already-finished closure.
      for (let i = (entries || []).length - 1; i >= 0; i--) {
        const cache = entries![i];
        if (
          cache.canonicalizedGenerics.length === funcGenericArgs.length &&
          cache.canonicalizedGenerics.every(
            (g, i) =>
              g ===
              Semantic.canonicalizeGenericExpr(this.sr, funcGenericArgs[i])
          ) &&
          cache.paramPackTypes.length === parameterPack.length &&
          cache.paramPackTypes.every((t, i) => parameterPack[i] === t)
        ) {
          return cache.result;
        }
      }
      assert(false, "Parent function not found in cache: Impossible");
    } else if (parentScope.variant === Collect.ENode.LambdaScope) {
      const collectedFunc = this.sr.cc.symbolNodes.get(
        parentScope.owningSymbol
      );
      assert(collectedFunc.variant === Collect.ENode.FunctionSymbol);

      const funcGenericArgs = collectedFunc.generics.map((g) => {
        const subst = this.currentContext.substitute.get(g);
        assert(subst);
        return subst;
      });

      const parameterPack = this.currentContext.elaboratedParameterPacks.get(
        parentScope.owningSymbol
      );
      assert(parameterPack);

      const entries = this.sr.elaboratedFuncdefSymbols.get(
        parentScope.owningSymbol
      );
      // Search most-recently-inserted first -- see the identical comment in
      // the FunctionScope branch above for why.
      for (let i = (entries || []).length - 1; i >= 0; i--) {
        const cache = entries![i];
        if (
          cache.canonicalizedGenerics.length === funcGenericArgs.length &&
          cache.canonicalizedGenerics.every(
            (g, i) =>
              g ===
              Semantic.canonicalizeGenericExpr(this.sr, funcGenericArgs[i])
          ) &&
          cache.paramPackTypes.length === parameterPack.length &&
          cache.paramPackTypes.every((t, i) => parameterPack[i] === t)
        ) {
          return cache.result;
        }
      }
      assert(false, "Parent function not found in cache: Impossible");
    } else if (
      parentScope.variant === Collect.ENode.ModuleScope ||
      parentScope.variant === Collect.ENode.FileScope
    ) {
      return null;
    } else if (parentScope.variant === Collect.ENode.BlockScope) {
      // Go up recursively until a function or struct is found. This is
      // the case for closures that are defined on the inside of other functions.
      return this.elaborateParentSymbolFromCache(parentScope.parentScope);
    }
    assert(false);
  }

  // A parameter type as the function declares it, in the function's own
  // scope: its generic parameters in `bound` stand for their types (as
  // type values), every other one stays a generic placeholder (the
  // signature passes none).
  private elaborateDeclaredParameterType(
    functionSymbol: Collect.FunctionSymbol,
    paramType: Collect.ExprId,
    bound: ReadonlyMap<Collect.SymbolId, Semantic.ExprId>
  ): Semantic.TypeUseId {
    const isolatedContext = Semantic.isolateElaborationContext(
      this.currentContext,
      {
        currentScope: functionSymbol.functionScope || functionSymbol.parentScope,
        genericsScope:
          functionSymbol.functionScope || functionSymbol.parentScope,
        constraints: ConstraintSet.empty(),
        instanceDeps: {
          instanceDependsOn: new Map(),
          structMembersDependOn: new Map(),
          symbolDependsOn: new Map(),
        },
      }
    );
    // Remove this function's own generic substitutions so they don't leak from
    // an outer instantiation (e.g. format_to_proxy<T=X> nested via f-strings).
    for (const gId of functionSymbol.generics) {
      isolatedContext.substitute.delete(gId);
      const type = bound.get(gId);
      if (type !== undefined) {
        isolatedContext.substitute.set(gId, type);
      }
    }
    return this.withContext(
      {
        context: isolatedContext,
        inAttemptExpr: null,
        inFunction: null,
      },
      () => this.elaborateDatatype(paramType, { noSubstituteGenerics: true })
    );
  }

  elaborateFunctionSignature(
    functionSymbolId: Collect.SymbolId
  ): Semantic.SymbolId {
    const functionSymbol = this.sr.cc.symbolNodes.get(functionSymbolId);
    assert(functionSymbol.variant === Collect.ENode.FunctionSymbol);

    const genericPlaceholders = functionSymbol.generics.map((gId) => {
      const g = this.sr.cc.symbolNodes.get(gId);
      assert(g.variant === Collect.ENode.GenericTypeParameterSymbol);
      return this.sr.b.addType(this.sr, {
        variant: Semantic.ENode.GenericParameterDatatype,
        name: g.name,
        collectedParameter: gId,
        concrete: false,
      })[1];
    });

    const parent = this.elaborateParentSymbolFromCache(
      functionSymbol.parentScope
    );

    const cachedSignature = () => {
      for (const signatureId of this.sr.elaboratedFunctionSignatures.get(
        functionSymbolId
      ) ?? []) {
        const signature = this.sr.symbolNodes.get(signatureId);
        assert(signature.variant === Semantic.ENode.FunctionSignature);
        if (
          signature.genericPlaceholders.length === genericPlaceholders.length &&
          signature.genericPlaceholders.every(
            (g, i) => g === genericPlaceholders[i]
          ) &&
          signature.parentSymbolId === parent
        ) {
          return signatureId;
        }
      }
      return null;
    };
    const cached = cachedSignature();
    if (cached !== null) {
      return cached;
    }

    // The parameter and return types are elaborated before the signature is
    // cached, never after: a signature in the cache is complete. Elaborating a
    // type can elaborate unrelated code (a type named in another namespace
    // elaborates that namespace, function bodies included) that asks for this
    // same signature. A signature cached first was then found without its
    // parameters, and overload choices depended on source file order. Such a
    // nested request builds and caches the signature itself; it is used here.
    const parameters: Semantic.FunctionSignature["parameters"] =
      functionSymbol.parameters.map((p) => {
        if (p.kind === "param-pack") {
          return {
            kind: "param-pack",
          };
        } else if (p.type === null) {
          // Closure parameter with no explicit type annotation -- left unresolved
          // here; callableExpr() fills it in from context before the signature is
          // used any further, or throws a CompilerError if it can't be inferred.
          return {
            kind: "normal",
            name: p.name,
            type: null,
            immediate: p.immediate,
          };
        } else {
          return {
            kind: "normal",
            name: p.name,
            type: this.elaborateDeclaredParameterType(
              functionSymbol,
              p.type,
              new Map()
            ),
            immediate: p.immediate,
          };
        }
      });

    const returnType =
      functionSymbol.returnType &&
      this.withContext(
        {
          context: Semantic.isolateElaborationContext(this.currentContext, {
            currentScope:
              functionSymbol.functionScope || functionSymbol.parentScope,
            genericsScope:
              functionSymbol.functionScope || functionSymbol.parentScope,
            constraints: ConstraintSet.empty(),
            instanceDeps: {
              instanceDependsOn: new Map(),
              structMembersDependOn: new Map(),
              symbolDependsOn: new Map(),
            },
          }),
          inAttemptExpr: null,
          inFunction: null,
        },
        () => this.elaborateDatatype(functionSymbol.returnType!)
      );

    const builtMeanwhile = cachedSignature();
    if (builtMeanwhile !== null) {
      return builtMeanwhile;
    }

    const [signature, signatureId] =
      this.sr.b.addSymbol<Semantic.FunctionSignature>(this.sr, {
        variant: Semantic.ENode.FunctionSignature,
        genericPlaceholders: genericPlaceholders,
        originalFunction: functionSymbolId,
        extern: functionSymbol.extern,
        name: functionSymbol.name,
        parentSymbolId: parent,
        parameters: parameters,
        returnType: returnType,
      });
    if (!this.sr.elaboratedFunctionSignatures.get(functionSymbolId)) {
      this.sr.elaboratedFunctionSignatures.set(functionSymbolId, []);
    }
    this.sr.elaboratedFunctionSignatures
      .get(functionSymbolId)!
      .push(signatureId);

    let parentName = "";
    if (parent) {
      parentName = Semantic.serializeFullSymbolName(this.sr, parent);
    }

    const cacheCodename =
      (parent ? parentName + "." : "") +
      functionSymbol.name +
      "|" +
      signature.parameters
        .map((p) => {
          if (p.kind === "param-pack") {
            return "...";
          } else if (p.type === null) {
            return "<inferred>";
          } else {
            return Semantic.serializeTypeUse(this.sr, p.type);
          }
        })
        .join("|");

    for (const sigId of this.sr.elaboratedFunctionSignaturesByName.get(
      cacheCodename
    ) || []) {
      const sig = this.sr.symbolNodes.get(sigId);
      assert(sig.variant === Semantic.ENode.FunctionSignature);
      if (
        sig.name === signature.name &&
        sig.parentSymbolId === signature.parentSymbolId &&
        sig.genericPlaceholders.length ===
          signature.genericPlaceholders.length &&
        sig.genericPlaceholders.every(
          (p, i) => signature.genericPlaceholders[i] === p
        ) &&
        sig.parameters.length === signature.parameters.length &&
        sig.parameters.every((p, i) => {
          if (
            signature.parameters[i].kind === "param-pack" ||
            p.kind === "param-pack"
          ) {
            return (
              signature.parameters[i].kind === "param-pack" &&
              p.kind === "param-pack"
            );
          }
          return signature.parameters[i].type === p.type;
        }) &&
        // `operator as` is the one place a return type is part of the
        // signature. It takes NO parameters, so two of them on one struct are
        // identical by the ordinary rule -- yet §4.3 requires a struct to be
        // able to declare several, distinguished by what they produce, since
        // that is the only thing that can distinguish them. Selection is by
        // target type, so the return type is exactly what makes them different
        // functions rather than a redefinition.
        !this.differByCastOperatorTarget(sig, signature)
      ) {
        const ori = this.sr.cc.symbolNodes.get(sig.originalFunction);
        assert(ori.variant === Collect.ENode.FunctionSymbol);
        throw new CompilerError(
          `A conflicting function with the same signature is already defined.${
            ori.sourceloc
              ? " Existing definition at: " + formatSourceLoc(ori.sourceloc)
              : ""
          }`,
          functionSymbol.sourceloc,
          HazeErrorCode.ConflictingFunctionWithSameSignatureAlreadyDefined
        );
      }
    }

    if (!this.sr.elaboratedFunctionSignaturesByName.get(cacheCodename)) {
      this.sr.elaboratedFunctionSignaturesByName.set(cacheCodename, []);
    }
    this.sr.elaboratedFunctionSignaturesByName
      .get(cacheCodename)!
      .push(signatureId);

    return signatureId;
  }

  elaborateFunctionSymbolDirectly(
    symbolId: Collect.SymbolId,
    explicitGenericArgs: Semantic.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc
  ) {
    const funcsym = this.sr.cc.symbolNodes.get(symbolId);
    assert(funcsym.variant === Collect.ENode.FunctionSymbol);
    const paramPackTypes = this.prepareParameterPackTypes(
      funcsym.name,
      funcsym.parameters,
      inference?.gonnaCallFunctionWithParameterValues,
      sourceloc
    );
    const functionSignatureId = this.elaborateFunctionSignature(symbolId);
    const functionSignature = this.sr.symbolNodes.get(functionSignatureId);
    assert(functionSignature.variant === Semantic.ENode.FunctionSignature);
    // Try to infer generic arguments if none were provided
    let genericArgs = explicitGenericArgs;
    if (genericArgs.length === 0 && funcsym.generics.length > 0) {
      const inferredArgs = this.inferGenericArgumentsFromCallSite(
        functionSignatureId,
        symbolId,
        inference,
        sourceloc
      );
      if (inferredArgs !== null) {
        genericArgs = inferredArgs;
      }
    }
    let env: Semantic.EnvBlockType = null;
    if (funcsym.methodType === EMethodType.Method && !funcsym.staticMethod) {
      assert(functionSignature.parentSymbolId);
      const parentSymbol = this.sr.symbolNodes.get(
        functionSignature.parentSymbolId
      );
      assert(parentSymbol.variant === Semantic.ENode.TypeDefSymbol);
      env = {
        type: "method",
        thisExprType: makeTypeUse(
          this.sr,
          parentSymbol.datatype,
          funcsym.methodRequiredMutability ?? EDatatypeMutability.Default,
          funcsym.methodReceiverStorage === EStorageClass.Stackref
            ? EStorageClass.Stackref
            : EStorageClass.Ref,
          sourceloc
        )[1],
      };
    }

    const functionSymbolId = this.elaborateFunctionSymbolWithGenerics(
      functionSignatureId,
      genericArgs,
      sourceloc,
      paramPackTypes,
      env
    );
    const functionSymbol = this.sr.symbolNodes.get(functionSymbolId);
    assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);

    const elaboratedFunctionType = this.sr.typeDefNodes.get(
      functionSymbol.type
    );
    if (
      elaboratedFunctionType.variant === Semantic.ENode.DeferredFunctionDatatype
    ) {
      throw new CompilerError(
        `Function ${functionSymbol.name}() is not fully elaborated yet. If it is part of a recursive call chain, it requires a "fn foo(): T :: final" annotation and if required an explicit return type.` +
          (this.buildDeferredElaborationHint(functionSymbolId) ?? ""),
        sourceloc,
        HazeErrorCode.FunctionNotFullyElaboratedYetIfItPart2,
        this.buildElaborationPathFromCurrentContext()
      );
    }

    return this.sr.b.symbolValue(functionSymbolId, sourceloc);
  }

  elaborateFunctionFromOverloadGroup(
    overloadGroupId: Collect.SymbolId,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc
  ) {
    const overloadGroup = this.sr.cc.symbolNodes.get(overloadGroupId);
    assert(overloadGroup.variant === Collect.ENode.FunctionOverloadGroupSymbol);

    // Elaborated once, before the choice: the generic arguments written at
    // the call take part in it.
    const genericArgs = generics.map((g) => this.expressionAsGenericArg(g));
    const chosenOverloadId = this.FunctionOverloadChoose(
      overloadGroupId,
      inference?.gonnaCallFunctionWithParameterValues,
      sourceloc,
      genericArgs,
      null
    );

    return this.elaborateFunctionSymbolDirectly(
      chosenOverloadId,
      genericArgs,
      inference,
      sourceloc
    );
  }

  elaborateSymbolInNamespace(
    namespaceId: Collect.TypeDefId,
    symbolId: Collect.SymbolId,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const namespace = this.sr.cc.typeDefNodes.get(namespaceId);
    assert(namespace.variant === Collect.ENode.NamespaceTypeDef);

    const symbol = this.sr.cc.symbolNodes.get(symbolId);
    switch (symbol.variant) {
      case Collect.ENode.FunctionOverloadGroupSymbol: {
        // This is a function in a namespace, such as fmt.print()
        return this.elaborateFunctionFromOverloadGroup(
          symbolId,
          generics,
          inference,
          sourceloc
        );
      }

      case Collect.ENode.TypeDefSymbol: {
        const typeDefSymbol = this.elaborateTypeDef(
          symbol,
          generics,
          sourceloc
        );
        return this.sr.b.symbolValue(typeDefSymbol, sourceloc);
      }

      case Collect.ENode.VariableSymbol: {
        // A global declared inside a namespace, reached as `m.counter`.
        //
        // This case did not exist: a namespace-scoped global fell straight into
        // the assert(false) below, so `m.counter` was an internal crash rather
        // than either a value or a diagnostic -- while the identical
        // declaration at file scope worked fine. explicitSymbolValue already
        // knows how to elaborate a global from its Collect symbol (it elaborates
        // the top-level symbol on demand and then looks it up), and the
        // namespace it happens to live in changes nothing about that, so this
        // hands straight over to it.
        return this.explicitSymbolValue(
          symbolId,
          generics,
          inference,
          null,
          sourceloc
        );
      }

      default:
        break;
    }
    throw new CompilerError(
      `'${(symbol as { name?: string }).name ?? "symbol"}' cannot be used as a value here`,
      sourceloc,
      HazeErrorCode.SymbolIsNotAValue
    );
  }

  resolveMemberAccessInStruct(
    exprId: Semantic.ExprId,
    name: string,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc,
    isTypeAccess: boolean = false
  ): [Semantic.Expression, Semantic.ExprId] | null {
    let genericArgs = generics.map((g) => this.expressionAsGenericArg(g));

    const expr = this.sr.exprNodes.get(exprId);
    const exprTypeUse = this.sr.typeUseNodes.get(expr.type);
    const resolvedExprTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(expr.type)
    );
    const exprTypeDef = this.sr.typeDefNodes.get(resolvedExprTypeUse.type);
    assert(exprTypeDef.variant === Semantic.ENode.StructDatatype);

    const memberId = exprTypeDef.members.find((mId) => {
      const m = this.sr.symbolNodes.get(mId);
      assert(m.variant === Semantic.ENode.VariableSymbol);
      return m.name === name;
    });

    if (memberId) {
      if (genericArgs.length > 0) {
        throw new CompilerError(
          `Member '${name}' does not expect any type arguments, but ${genericArgs.length} are given`,
          sourceloc,
          HazeErrorCode.MemberDoesNotExpectAnyTypeArgumentsBut
        );
      }
      const member = this.sr.symbolNodes.get(memberId);
      assert(member.variant === Semantic.ENode.VariableSymbol && member.type);

      // Check if we're accessing a member of a comptime struct value.
      // Try to evaluate the object at compile time; this covers both the case
      // where the object is a SymbolValueExpr pointing to a comptime variable
      // and the case where symbolValue() already inlined the comptimeValue
      // directly (e.g. a StructLiteralExpr), so the SymbolValueExpr wrapper
      // is absent.
      try {
        const ctValue = evalCT(this.sr, exprId);
        if (ctValue !== null) {
          const fieldValue = evalCTMemberAccess(this.sr, ctValue, name);
          if (fieldValue !== null) {
            return ctValueToExpr(this.sr, fieldValue, sourceloc);
          }
        }
      } catch {
        // If evaluation fails, fall through to regular member access
      }

      return this.sr.b.memberAccess(
        exprId,
        name,
        this.currentContext.constraints,
        sourceloc
      );
    }

    if (exprTypeDef.originalCollectedDefinition === (-1 as Collect.TypeDefId)) {
      return null;
    }
    const collectedStruct = this.sr.cc.typeDefNodes.get(
      exprTypeDef.originalCollectedDefinition
    );
    assert(collectedStruct.variant === Collect.ENode.StructTypeDef);
    const structScope = this.sr.cc.scopeNodes.get(collectedStruct.lexicalScope);
    assert(structScope.variant === Collect.ENode.StructLexicalScope);
    const overloadGroupId = [...structScope.symbols].find((mId) => {
      const m = this.sr.cc.symbolNodes.get(mId);
      return (
        m.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        m.name === name
      );
    });

    if (overloadGroupId) {
      const overloadGroup = this.sr.cc.symbolNodes.get(overloadGroupId);
      assert(
        overloadGroup.variant === Collect.ENode.FunctionOverloadGroupSymbol
      );

      let elaboratedStructCache = null as Semantic.StructDef | null;
      for (const [_, cache] of this.sr.elaboratedStructDatatypes) {
        for (const entry of cache) {
          if (entry.result === resolvedExprTypeUse.type) {
            elaboratedStructCache = entry;
          }
        }
      }
      assert(elaboratedStructCache);

      const chosenOverloadId = this.FunctionOverloadChoose(
        overloadGroupId,
        inference?.gonnaCallFunctionWithParameterValues,
        sourceloc,
        genericArgs,
        elaboratedStructCache
      );

      const collectedMethod = this.sr.cc.symbolNodes.get(chosenOverloadId);
      assert(collectedMethod.variant === Collect.ENode.FunctionSymbol);

      const parameterPackTypes = this.prepareParameterPackTypes(
        overloadGroup.name,
        collectedMethod.parameters,
        inference?.gonnaCallFunctionWithParameterValues,
        sourceloc
      );

      const elaboratedMethodId = this.withContext(
        this.structMemberContext(elaboratedStructCache),
        () => {
          const functionSignatureId =
            this.elaborateFunctionSignature(chosenOverloadId);

          // Try to infer generic arguments if none were provided
          if (genericArgs.length === 0 && collectedMethod.generics.length > 0) {
            // Need to elaborate in a temporary context to infer types
            const inferredArgs = this.inferGenericArgumentsFromCallSite(
              functionSignatureId,
              chosenOverloadId,
              inference,
              sourceloc
            );
            if (inferredArgs !== null) {
              genericArgs = inferredArgs;
            }
          }

          const methodEnv: Semantic.EnvBlockType = collectedMethod.staticMethod
            ? null
            : {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  resolvedExprTypeUse.type,
                  EDatatypeMutability.Mut,
                  collectedMethod.methodReceiverStorage ===
                    EStorageClass.Stackref
                    ? EStorageClass.Stackref
                    : EStorageClass.Ref,
                  sourceloc
                )[1],
              };
          return this.elaborateFunctionSymbolWithGenerics(
            functionSignatureId,
            genericArgs,
            sourceloc,
            parameterPackTypes,
            methodEnv
          );
        }
      );
      assert(elaboratedMethodId);
      const elaboratedMethod = this.sr.symbolNodes.get(elaboratedMethodId);
      assert(elaboratedMethod.variant === Semantic.ENode.FunctionSymbol);

      if (elaboratedMethod.staticMethod) {
        if (!isTypeAccess) {
          throw new CompilerError(
            `Method ${Semantic.serializeFullSymbolName(
              this.sr,
              elaboratedMethodId
            )}() is static but is called through an object`,
            sourceloc,
            HazeErrorCode.MethodStaticButCalledThroughObject
          );
        }
        return this.sr.b.symbolValue(elaboratedMethodId, sourceloc);
      }

      if (isTypeAccess) {
        throw new CompilerError(
          `Method ${Semantic.serializeFullSymbolName(
            this.sr,
            elaboratedMethodId
          )}() is not static but is called through the type — did you mean to add 'static'?`,
          sourceloc,
          HazeErrorCode.MethodNotStaticButCalledThroughTypeDid
        );
      }

      // A value is mutable in place unless it is const; a reference is
      // mutable through only if it is `mut`.
      const receiverStorage = resolvedExprTypeUse.storage;
      const receiverMutable =
        receiverStorage === EStorageClass.Value
          ? resolvedExprTypeUse.mutability !== EDatatypeMutability.Const
          : resolvedExprTypeUse.mutability === EDatatypeMutability.Mut;
      if (
        !receiverMutable &&
        elaboratedMethod.methodRequiredMutability === EDatatypeMutability.Mut
      ) {
        throw new CompilerError(
          `Method ${Semantic.serializeFullSymbolName(
            this.sr,
            elaboratedMethodId
          )}() can mutate the object but is not called on an object that is mutable. Is it called on a const object?`,
          sourceloc,
          HazeErrorCode.MethodCanMutateObjectButNotCalledObject
        );
      }

      // Receiver class required by `stackref fn` / `ref fn` (§12.3).
      const requiredReceiver = elaboratedMethod.methodReceiverStorage;
      if (
        requiredReceiver === EStorageClass.Stackref &&
        receiverStorage === EStorageClass.Value
      ) {
        throw new CompilerError(
          `Method ${Semantic.serializeFullSymbolName(this.sr, elaboratedMethodId)}() is a 'stackref fn' and requires a 'stackref' (or 'ref') receiver, but it is called on a value. Declare the receiver with 'let stackref'.`,
          sourceloc,
          HazeErrorCode.ReceiverStorageTooWeak
        );
      }
      if (
        requiredReceiver === EStorageClass.Ref &&
        receiverStorage !== EStorageClass.Ref
      ) {
        throw new CompilerError(
          `Method ${Semantic.serializeFullSymbolName(this.sr, elaboratedMethodId)}() is a 'ref fn' and requires a 'ref' receiver, but it is called on a ${receiverStorage === EStorageClass.Value ? "value" : "stackref"}.`,
          sourceloc,
          HazeErrorCode.ReceiverStorageTooWeak
        );
      }

      if (
        resolvedExprTypeUse.mutability !== EDatatypeMutability.Const &&
        elaboratedMethod.methodRequiredMutability === EDatatypeMutability.Const
      ) {
        throw new CompilerError(
          `Method ${Semantic.serializeFullSymbolName(
            this.sr,
            elaboratedMethodId
          )}() requires the object it is called on to be const (fully immutable).`,
          sourceloc,
          HazeErrorCode.MethodRequiresObjectItCalledBeConstFully
        );
      }

      const [callable, callableId] = this.sr.b.callableExpr(
        elaboratedMethodId,
        {
          type: "method",
          thisExprType: makeTypeUse(
            this.sr,
            exprTypeUse.type,
            EDatatypeMutability.Mut,
            requiredReceiver === EStorageClass.Stackref
              ? EStorageClass.Stackref
              : EStorageClass.Ref,
            sourceloc
          )[1],
        },
        {
          type: "method",
          thisExpr: exprId,
        },
        sourceloc
      );
      if (
        receiverStorage === EStorageClass.Stackref &&
        requiredReceiver !== EStorageClass.Stackref
      ) {
        // Bound on a stackref receiver: the callable carries the receiver's
        // witness and checks it on every invocation (§12.4).
        const callableUse = this.sr.typeUseNodes.get(callable.type);
        callable.type = makeTypeUse(
          this.sr,
          callableUse.type,
          callableUse.mutability,
          EStorageClass.Stackref,
          sourceloc
        )[1];
      }
      return [callable, callableId] as const;
    }

    const typeDefId = [...structScope.symbols].find((mId) => {
      const m = this.sr.cc.symbolNodes.get(mId);
      return m.variant === Collect.ENode.TypeDefSymbol && m.name === name;
    });
    if (typeDefId) {
      const typeDefSymbol = this.sr.cc.symbolNodes.get(typeDefId);
      if (typeDefSymbol.variant === Collect.ENode.TypeDefSymbol) {
        const typeSymbolId = this.elaborateTypeDef(
          typeDefSymbol,
          generics,
          sourceloc
        );
        const typeSymbol = this.sr.symbolNodes.get(typeSymbolId);
        assert(typeSymbol.variant === Semantic.ENode.TypeDefSymbol);
        return this.sr.b.datatypeDefAsValue(typeSymbol.datatype, sourceloc);
      }
    }

    return null;
  }

  resolveMemberAccessInStructForDeep(
    exprId: Semantic.ExprId,
    name: string,
    generics: Collect.ExprId[],
    _inference: Semantic.Inference,
    sourceloc: SourceLoc,
    clonedTypeDef: Semantic.StructDatatypeDef
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const memberId = clonedTypeDef.members.find((mId) => {
      const m = this.sr.symbolNodes.get(mId);
      assert(m.variant === Semantic.ENode.VariableSymbol);
      return m.name === name;
    });

    if (memberId) {
      if (generics.length > 0) {
        throw new CompilerError(
          `Member '${name}' does not expect any type arguments, but ${generics.length} are given`,
          sourceloc,
          HazeErrorCode.MemberDoesNotExpectAnyTypeArgumentsBut2
        );
      }
      const member = this.sr.symbolNodes.get(memberId);
      assert(member.variant === Semantic.ENode.VariableSymbol && member.type);
      return this.sr.b.memberAccessRaw(
        exprId,
        name,
        member.type,
        false,
        sourceloc
      );
    }

    return null;
  }

  generateToStringMethod(exprId: Semantic.ExprId, sourceloc: SourceLoc) {
    const expr = this.sr.exprNodes.get(exprId);
    const exprTypeUse = this.sr.typeUseNodes.get(expr.type);
    const funcname = `__hz_value_to_string_${Semantic.mangleTypeUse(this.sr, expr.type).name}`;

    let [func, funcId] = [null, null] as [
      Semantic.FunctionSymbol | null,
      Semantic.SymbolId | null,
    ];
    if (this.sr.syntheticFunctions.has(funcname)) {
      funcId = this.sr.syntheticFunctions.get(funcname)!;
      assert(funcId);
      const sym = this.sr.symbolNodes.get(funcId);
      assert(sym.variant === Semantic.ENode.FunctionSymbol);
      func = sym;
    } else {
      const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
        parameters: [],
        returnType: this.sr.b.strType(),
        requires: {
          final: true,
          pure: false,
          noreturn: false,
          noreturnIf: null,
        },
        sourceloc: sourceloc,
        vararg: false,
      });

      // This MUST be a callable because we want toString() to NOT have parameters. Therefore
      // we must get the value itself into the function without requiring an argument later.
      // Therefore we create a callable and get the value into the callable, such that later the
      // callable can simply be called without arguments because the value is already inside the callable.
      const code = "return fmt.format(this);";
      [func, funcId] = this.sr.b.syntheticFunctionFromCode({
        functionTypeId: functionType,
        parameterNames: [],
        funcname: funcname,
        bodySourceCode: code,
        currentScope: this.currentContext.currentScope,
        sourceloc: sourceloc,
        envType: {
          type: "method",
          thisExprType: makeTypeUse(
            this.sr,
            exprTypeUse.type,
            EDatatypeMutability.Mut,
            EStorageClass.Ref,
            sourceloc
          )[1],
        },
      });
      this.sr.syntheticFunctions.set(funcname, funcId);
    }

    assert(func && funcId);

    return this.sr.b.callableExpr(
      funcId,
      {
        type: "method",
        thisExprType: makeTypeUse(
          this.sr,
          exprTypeUse.type,
          EDatatypeMutability.Mut,
          EStorageClass.Ref,
          sourceloc
        )[1],
      },
      {
        type: "method",
        thisExpr: exprId,
      },
      sourceloc
    );
  }

  // Whether an expression denotes a TYPE rather than a runtime value: exactly
  // the forms normalizeTypeDefValueExpr() below turns into a
  // DatatypeAsValueExpr, plus that node itself.
  isTypeValueExpr(exprId: Semantic.ExprId): boolean {
    const expr = this.sr.exprNodes.get(exprId);
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      return true;
    }
    if (expr.variant !== Semantic.ENode.SymbolValueExpr) {
      return false;
    }
    const symbol = this.sr.symbolNodes.get(expr.symbol);
    if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
      return true;
    }
    return (
      symbol.variant === Semantic.ENode.VariableSymbol &&
      symbol.comptime &&
      symbol.comptimeValue !== null &&
      this.sr.exprNodes.get(symbol.comptimeValue).variant ===
        Semantic.ENode.DatatypeAsValueExpr
    );
  }

  // A struct/type name used directly as a value (e.g. A.prettyName) produces a
  // SymbolValueExpr(TypeDefSymbol). Normalize it to DatatypeAsValueExpr so that
  // type-meta properties work identically to typeof(A).prettyName.
  normalizeTypeDefValueExpr(
    exprId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    let expr = this.sr.exprNodes.get(exprId);
    if (expr.variant === Semantic.ENode.SymbolValueExpr) {
      const symbol = this.sr.symbolNodes.get(expr.symbol);
      if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
        [expr, exprId] = this.sr.b.datatypeDefAsValue(
          symbol.datatype,
          sourceloc
        );
      } else if (
        symbol.variant === Semantic.ENode.VariableSymbol &&
        symbol.comptime &&
        symbol.comptimeValue !== null
      ) {
        const cvExpr = this.sr.exprNodes.get(symbol.comptimeValue);
        if (cvExpr.variant === Semantic.ENode.DatatypeAsValueExpr) {
          expr = cvExpr;
          exprId = symbol.comptimeValue;
        }
      }
    }
    return [expr, exprId];
  }

  // -------------------------------------------------------------------------
  // Completion (src/Semantic/Completion.ts). Only the language server sets
  // the probe; a build never does, and every hook below tests it first.
  // -------------------------------------------------------------------------

  completionProbe: CompletionProbe | null = null;

  /**
   * Elaborates, before anything else, the declaration the completion
   * placeholder stands in: the innermost function around `at` declared in a
   * file, namespace or struct (a method through its struct). So the
   * placeholder is met first, and an error elsewhere in the module does not
   * stop completion. Nothing for a generic function or struct: only an
   * instantiation has a body to elaborate.
   */
  elaborateDeclarationAt(at: SourceLocNotNull) {
    const contains = (loc: SourceLoc) =>
      loc !== null &&
      loc.end !== undefined &&
      loc.filename === at.filename &&
      (loc.start.line < at.start.line ||
        (loc.start.line === at.start.line &&
          loc.start.column <= at.start.column)) &&
      (loc.end.line > at.start.line ||
        (loc.end.line === at.start.line && loc.end.column >= at.start.column));
    let innermost: Collect.FunctionSymbol | null = null;
    for (let i = 0; i < this.sr.cc.symbolNodes.length; i++) {
      const symbol = this.sr.cc.symbolNodes.get(i as Collect.SymbolId);
      if (
        !symbol ||
        symbol.variant !== Collect.ENode.FunctionSymbol ||
        !contains(symbol.sourceloc)
      ) {
        continue;
      }
      const parent = this.sr.cc.scopeNodes.get(symbol.parentScope);
      if (
        parent.variant !== Collect.ENode.FileScope &&
        parent.variant !== Collect.ENode.NamespaceScope &&
        parent.variant !== Collect.ENode.StructLexicalScope
      ) {
        continue;
      }
      if (innermost === null || contains(innermost.sourceloc)) {
        // The first one found, or one inside the one found so far.
        innermost = symbol;
      }
    }
    if (innermost === null || innermost.generics.length !== 0) {
      return;
    }
    const parent = this.sr.cc.scopeNodes.get(innermost.parentScope);
    if (parent.variant === Collect.ENode.StructLexicalScope) {
      const owner = this.sr.cc.symbolNodes.get(parent.owningSymbol);
      assert(owner.variant === Collect.ENode.TypeDefSymbol);
      const struct = this.sr.cc.typeDefNodes.get(owner.typeDef);
      if (
        struct.variant !== Collect.ENode.StructTypeDef ||
        struct.generics.length !== 0
      ) {
        return;
      }
      this.inDeclarationScope(owner.inScope, () =>
        this.topLevelSymbol(parent.owningSymbol)
      );
      return;
    }
    const group = innermost.overloadGroup;
    this.inDeclarationScope(innermost.parentScope, () =>
      this.topLevelSymbol(group)
    );
  }

  /** Whether `name` is the completion placeholder of a running probe. */
  private isCompletionPlaceholder(name: string) {
    return this.completionProbe !== null && name === COMPLETION_PLACEHOLDER;
  }

  /**
   * Everything a bare name at the placeholder can be: the names lookup sees
   * from the current scope (walkLookupScopes, innermost first, so a shadowed
   * name is offered as the inner one), then the primitive types. A type
   * position takes only types.
   */
  private completeScope(position: CompletionPosition): CompletionResult {
    const probe = this.completionProbe;
    assert(probe !== null);
    Semantic.walkLookupScopes(
      this.sr,
      this.currentContext.currentScope,
      (source) => {
        if (source.kind === "synthetic") {
          if (position === "expression") {
            for (const [name, id] of source.variables) {
              probe.offer(name, "variable", () => {
                const symbol = this.sr.symbolNodes.get(id);
                return symbol.variant === Semantic.ENode.VariableSymbol &&
                  symbol.type
                  ? Semantic.serializeTypeUse(this.sr, symbol.type)
                  : null;
              });
            }
          }
        } else {
          for (const symbolId of source.symbols) {
            const symbol = this.sr.cc.symbolNodes.get(symbolId);
            if (!Semantic.isNameableSymbol(this.sr.cc, symbol, false)) {
              continue;
            }
            if (
              symbol.variant === Collect.ENode.VariableSymbol &&
              symbol.variableContext === EVariableContext.FunctionLocal &&
              this.declaredAfterProbe(symbol.sourceloc)
            ) {
              continue;
            }
            this.offerCollectedSymbol(symbol, position);
          }
        }
        return probe.full ? true : undefined;
      }
    );
    for (const name of Object.keys(EPrimitive)) {
      if (Number.isNaN(Number(name)) && stringToPrimitive(name)) {
        probe.offer(name, "primitive");
      }
    }
    return probe.result(position);
  }

  /** A local declared after the placeholder is not in scope there yet. */
  private declaredAfterProbe(loc: SourceLoc) {
    const at = this.completionProbe?.at ?? null;
    if (at === null || loc === null || loc.filename !== at.filename) {
      return false;
    }
    return (
      loc.start.line > at.start.line ||
      (loc.start.line === at.start.line && loc.start.column > at.start.column)
    );
  }

  private offerCollectedSymbol(
    symbol: Collect.Symbols,
    position: CompletionPosition
  ) {
    const probe = this.completionProbe;
    assert(probe !== null);
    switch (symbol.variant) {
      case Collect.ENode.FunctionOverloadGroupSymbol:
        if (position === "expression") {
          probe.offer(symbol.name, "function");
        }
        return;
      case Collect.ENode.TypeDefSymbol: {
        const typedef = this.sr.cc.typeDefNodes.get(symbol.typeDef);
        switch (typedef.variant) {
          case Collect.ENode.StructTypeDef:
            probe.offer(symbol.name, "struct");
            return;
          case Collect.ENode.NamespaceTypeDef:
            probe.offer(symbol.name, "namespace");
            return;
          case Collect.ENode.EnumTypeDef:
            probe.offer(symbol.name, "enum");
            return;
          case Collect.ENode.AliasDef:
            probe.offer(symbol.name, "typeAlias");
            return;
          default:
            return;
        }
      }
      case Collect.ENode.GenericTypeParameterSymbol:
        probe.offer(symbol.name, "typeParameter");
        return;
      case Collect.ENode.VariableSymbol:
        if (position === "expression") {
          probe.offer(
            symbol.name,
            symbol.comptime || symbol.mutability === EVariableMutability.Const
              ? "constant"
              : "variable"
          );
        }
        return;
      default:
        return;
    }
  }

  /**
   * The members `receiver.` has: the same receivers, in the same order, as
   * resolveMemberAccess resolves a name on, and from the same tables.
   */
  private completeMembers(
    receiverId: Semantic.ExprId,
    position: CompletionPosition
  ): CompletionResult {
    const probe = this.completionProbe;
    assert(probe !== null);
    let [expr, exprId] = this.normalizeTypeDefValueExpr(receiverId, null);
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      this.offerTypeValueMembers(expr.type, position);
      return probe.result(position);
    }
    if (position === "type") {
      // Only a type value has members that are types.
      return probe.result(position);
    }

    const preUnwrap = this.typeDefOf(expr.type);
    if (preUnwrap.variant === Semantic.ENode.ReactiveDatatype) {
      const inner = this.typeDefOf(preUnwrap.wrappedType);
      if (inner.variant === Semantic.ENode.DynamicArrayDatatype) {
        for (const name of REACTIVE_ARRAY_MEMBERS) {
          probe.offer(name, name === LENGTH_MEMBER ? "field" : "method");
        }
        return probe.result(position);
      }
    }

    exprId = this.unwrapReactiveOrComputedIfPossible(exprId);
    [expr, exprId] = this.narrowUnionReceiver(exprId, null);
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      this.offerTypeValueMembers(expr.type, position);
      return probe.result(position);
    }
    if (this.contextVariableBehind(exprId) !== null) {
      probe.offer(CONTEXT_CLONE_CALL, "method");
    }
    const exprType = this.typeDefOf(expr.type);
    if (exprType.variant === Semantic.ENode.DeepDatatype) {
      const cloned = this.typeDefOf(exprType.clonedType);
      assert(cloned.variant === Semantic.ENode.StructDatatype);
      this.offerStructFields(cloned);
    } else if (exprType.variant === Semantic.ENode.StructDatatype) {
      this.offerStructFields(exprType);
      this.offerStructScope(exprType, "value");
    } else if (
      exprType.variant === Semantic.ENode.PrimitiveDatatype &&
      exprType.primitive === EPrimitive.str
    ) {
      probe.offer(LENGTH_MEMBER, "field", () => "int");
      for (const name of this.strMethodTable().keys()) {
        probe.offer(name, "method");
      }
    } else if (exprType.variant === Semantic.ENode.DynamicArrayDatatype) {
      for (const name of DYNAMIC_ARRAY_MEMBERS) {
        probe.offer(name, name === LENGTH_MEMBER ? "field" : "method");
      }
      this.offerArrayExtensions(() => true);
    } else if (exprType.variant === Semantic.ENode.FixedArrayDatatype) {
      probe.offer(LENGTH_MEMBER, "field", () => "int");
      // What tryResolveArrayExtensionCall accepts on a fixed array.
      this.offerArrayExtensions(
        (name, extensionId) =>
          Semantic.tryFindBuiltinSymbolByName(
            this.sr,
            `array.fixedArray${name.charAt(0).toUpperCase()}${name.slice(1)}`,
            null
          ) !== null ||
          this.arrayMethodReceiverGenericIndex(extensionId) !== null ||
          this.arrayMethodHasFixedArrayForm(extensionId)
      );
    } else if (exprType.variant === Semantic.ENode.TupleDatatype) {
      probe.offer(LENGTH_MEMBER, "field", () => "int");
    } else if (
      exprType.variant === Semantic.ENode.NamespaceDatatype ||
      exprType.variant === Semantic.ENode.EnumDatatype ||
      exprType.variant === Semantic.ENode.ParameterPackDatatype
    ) {
      this.offerTypeValueMembers(expr.type, position);
    } else if (
      exprType.variant === Semantic.ENode.UntaggedUnionDatatype ||
      exprType.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      // Across a union: every variant must be a struct, and a member any
      // of them has can be accessed (resolveUnionMemberAccess).
      const { variants } = this.unionDispatchVariants(exprId);
      const structs = variants.map((v) => this.typeDefOf(v.resolvedType));
      if (structs.every((s) => s.variant === Semantic.ENode.StructDatatype)) {
        for (const struct of structs) {
          assert(struct.variant === Semantic.ENode.StructDatatype);
          this.offerStructFields(struct);
          this.offerStructScope(struct, "union");
        }
      }
    }
    probe.offer(TO_STRING_MEMBER, "method");
    return probe.result(position);
  }

  private offerStructFields(struct: Semantic.StructDatatypeDef) {
    const probe = this.completionProbe;
    assert(probe !== null);
    for (const memberId of struct.members) {
      const member = this.sr.symbolNodes.get(memberId);
      assert(member.variant === Semantic.ENode.VariableSymbol);
      probe.offer(member.name, "field", () =>
        member.type ? Semantic.serializeTypeUse(this.sr, member.type) : null
      );
    }
  }

  /**
   * A struct's methods and nested types, as resolveMemberAccessInStruct
   * takes them: instance methods on a value, static methods and nested
   * types on the type, fields and instance methods across a union.
   */
  private offerStructScope(
    struct: Semantic.StructDatatypeDef,
    access: "value" | "type" | "union"
  ) {
    const probe = this.completionProbe;
    assert(probe !== null);
    if (struct.originalCollectedDefinition === (-1 as Collect.TypeDefId)) {
      return;
    }
    const collected = this.sr.cc.typeDefNodes.get(
      struct.originalCollectedDefinition
    );
    assert(collected.variant === Collect.ENode.StructTypeDef);
    const scope = this.sr.cc.scopeNodes.get(collected.lexicalScope);
    assert(scope.variant === Collect.ENode.StructLexicalScope);
    for (const symbolId of scope.symbols) {
      const symbol = this.sr.cc.symbolNodes.get(symbolId);
      if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
        const wantStatic = access === "type";
        const fits = [...symbol.overloads].some((overloadId) => {
          const overload = this.sr.cc.symbolNodes.get(overloadId);
          assert(overload.variant === Collect.ENode.FunctionSymbol);
          return overload.staticMethod === wantStatic;
        });
        if (fits) {
          probe.offer(symbol.name, "method");
        }
      } else if (
        symbol.variant === Collect.ENode.TypeDefSymbol &&
        access === "type"
      ) {
        this.offerCollectedSymbol(symbol, "type");
      }
    }
  }

  /** The `array` namespace's functions, as calls on an array value. */
  private offerArrayExtensions(
    accepts: (name: string, extensionId: Collect.SymbolId) => boolean
  ) {
    const probe = this.completionProbe;
    assert(probe !== null);
    const arrayNs = Semantic.tryFindBuiltinSymbolByName(this.sr, "array", null);
    if (arrayNs === null) {
      return;
    }
    const symbol = this.sr.cc.symbolNodes.get(arrayNs);
    if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
      return;
    }
    const ns = this.sr.cc.typeDefNodes.get(symbol.typeDef);
    if (ns.variant !== Collect.ENode.NamespaceTypeDef) {
      return;
    }
    const instance = this.sr.cc.nsSharedInstances.get(ns.sharedInstance);
    assert(instance.variant === Collect.ENode.NamespaceSharedInstance);
    for (const scopeId of instance.namespaceScopes) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      assert(scope.variant === Collect.ENode.NamespaceScope);
      for (const memberId of scope.symbols) {
        const member = this.sr.cc.symbolNodes.get(memberId);
        if (
          member.variant !== Collect.ENode.FunctionOverloadGroupSymbol ||
          ARRAY_BUILTIN_METHODS.has(member.name) ||
          probe.full
        ) {
          continue;
        }
        // tryResolveArrayExtensionCall goes by name, as here.
        const extensionId = Semantic.tryFindBuiltinSymbolByName(
          this.sr,
          `array.${member.name}`,
          null
        );
        if (extensionId !== null && accepts(member.name, extensionId)) {
          probe.offer(member.name, "method");
        }
      }
    }
  }

  /**
   * What a type value `T.` has: the member table's entries for its kind of
   * type, the reflection calls, and what the type itself declares (static
   * methods and nested types, enum values, union tags, namespace members).
   */
  private offerTypeValueMembers(
    typeUseId: Semantic.TypeUseId,
    position: CompletionPosition
  ) {
    const probe = this.completionProbe;
    assert(probe !== null);
    const def = this.typeDefOf(typeUseId);
    if (def.variant === Semantic.ENode.DeepDatatype) {
      this.offerTypeValueMembers(def.clonedType, position);
      return;
    }
    if (def.variant === Semantic.ENode.NamespaceDatatype) {
      this.offerNamespaceMembers(def, position);
      return;
    }
    if (def.variant === Semantic.ENode.StructDatatype) {
      this.offerStructScope(def, "type");
    }
    if (position === "type") {
      return;
    }
    if (def.variant === Semantic.ENode.EnumDatatype) {
      for (const value of def.values) {
        probe.offer(value.name, "enumMember", () => def.name);
      }
    }
    if (def.variant === Semantic.ENode.TaggedUnionDatatype) {
      for (const member of def.members) {
        probe.offer(member.tag, "enumMember");
      }
    }
    for (const [name, entries] of this.typeValueMemberTable()) {
      if (entries.some((entry) => (entry.listedOn ?? entry.appliesTo)(def))) {
        probe.offer(name, "constant");
      }
    }
    for (const name of TYPE_REFLECTION_CALLS) {
      probe.offer(name, "method");
    }
    const core = this.coreContextType();
    if (
      core !== null &&
      def.variant === Semantic.ENode.StructDatatype &&
      def.originalCollectedDefinition === core.collectTypeDef
    ) {
      probe.offer(CONTEXT_INIT_CALL, "method");
    }
  }

  /** A namespace's members, as resolveMemberAccess finds them by name. */
  private offerNamespaceMembers(
    namespace: Semantic.NamespaceDatatypeDef,
    position: CompletionPosition
  ) {
    const probe = this.completionProbe;
    assert(probe !== null);
    const collected = this.sr.cc.typeDefNodes.get(namespace.collectedNamespace);
    assert(collected.variant === Collect.ENode.NamespaceTypeDef);
    const instance = this.sr.cc.nsSharedInstances.get(collected.sharedInstance);
    assert(instance.variant === Collect.ENode.NamespaceSharedInstance);
    for (const scopeId of instance.namespaceScopes) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      assert(scope.variant === Collect.ENode.NamespaceScope);
      for (const symbolId of scope.symbols) {
        this.offerCollectedSymbol(this.sr.cc.symbolNodes.get(symbolId), position);
      }
    }
    if (position === "type") {
      return;
    }
    // Unscoped enum values, after everything declared under its own name.
    for (const scopeId of instance.namespaceScopes) {
      const scope = this.sr.cc.scopeNodes.get(scopeId);
      assert(scope.variant === Collect.ENode.NamespaceScope);
      for (const symbolId of scope.symbols) {
        const symbol = this.sr.cc.symbolNodes.get(symbolId);
        if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
          continue;
        }
        const typedef = this.sr.cc.typeDefNodes.get(symbol.typeDef);
        if (typedef.variant !== Collect.ENode.EnumTypeDef || !typedef.unscoped) {
          continue;
        }
        const enumDef = this.sr.typeDefNodes.get(
          this.elaborateEnum(symbol.typeDef)
        );
        assert(enumDef.variant === Semantic.ENode.EnumDatatype);
        for (const value of enumDef.values) {
          probe.offer(value.name, "enumMember", () => enumDef.name);
        }
      }
    }
  }

  /**
   * A union receiver narrowed by the constraints in force, as symbolValue
   * narrows a name: so that e.g. `props.ref.id` works when `props.ref is not
   * null` was checked in an enclosing &&. Anything else comes back as is.
   */
  narrowUnionReceiver(
    exprId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    let expr = this.sr.exprNodes.get(exprId);
    const preNarrowTypeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(expr.type)).type
    );
    if (
      preNarrowTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
      preNarrowTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      const members =
        preNarrowTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
          ? preNarrowTypeDef.members.map((m) => this.sr.e.resolveAlias(m))
          : preNarrowTypeDef.members.map((m) =>
              this.sr.e.resolveAlias(m.type)
            );
      const narrowing = Conversion.typeNarrowing(this.sr);
      narrowing.addVariants(members);
      narrowing.constrainFromConstraints(
        this.currentContext.constraints,
        exprId
      );
      const singleTag = Conversion.narrowedSingleTag(
        members,
        narrowing.possibleVariants
      );
      if (singleTag !== null) {
        const tag = members.findIndex(
          (m) => m === [...narrowing.possibleVariants][0]
        );
        assert(tag !== -1);
        exprId = this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.UnionToValueCastExpr,
          instanceIds: [],
          expr: exprId,
          tag: tag,
          isTemporary: false,
          canBeUnwrappedForLHS: true,
          sourceloc: sourceloc,
          type: [...narrowing.possibleVariants][0],
          flow: expr.flow,
          writes: expr.writes,
        })[1];
        expr = this.sr.exprNodes.get(exprId);
      } else if (
        Conversion.narrowsToSubset(members, narrowing.possibleVariants)
      ) {
        const newUnion = this.sr.b.untaggedUnionTypeUse(
          [...narrowing.possibleVariants],
          sourceloc
        );
        exprId = this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.UnionToUnionCastExpr,
          instanceIds: [],
          expr: exprId,
          castComesFromNarrowingAndMayBeUnwrapped: true,
          isTemporary: false,
          sourceloc: sourceloc,
          type: newUnion,
          flow: expr.flow,
          writes: expr.writes,
        })[1];
        expr = this.sr.exprNodes.get(exprId);
      }
    }
    return [expr, exprId];
  }

  resolveMemberAccess(
    exprId: Semantic.ExprId,
    name: string,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc,
    // The access is the callee of the call being elaborated (see
    // Inference.directCallee). Only a method accessed across a union cares.
    isDirectCallee = false
  ): [Semantic.Expression, Semantic.ExprId] {
    if (this.isCompletionPlaceholder(name)) {
      throw this.completeMembers(exprId, "expression");
    }
    let expr: Semantic.Expression;
    [expr, exprId] = this.normalizeTypeDefValueExpr(exprId, sourceloc);

    // If the expression is a runtime value whose declared type is our comptime-only
    // hzstd_meta_type_t placeholder, attempt compile-time evaluation. This handles
    // cases like `variants[0].prettyName` (literal index, comptime-evaluable).
    // If evaluation fails the index is non-comptime, which is a user error.
    if (expr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      const exprTypeUseForCheck = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(expr.type)
      );
      const exprTypeDefForCheck = this.sr.typeDefNodes.get(
        exprTypeUseForCheck.type
      );
      if (
        exprTypeDefForCheck.variant === Semantic.ENode.StructDatatype &&
        exprTypeDefForCheck.originalCollectedDefinition ===
          (-1 as Collect.TypeDefId) &&
        exprTypeDefForCheck.name === "hzstd_meta_type_t"
      ) {
        const ctResult = evalCT(this.sr, exprId);
        if (ctResult !== null && ctResult.kind === "type") {
          [expr, exprId] = this.sr.b.datatypeUseAsValue(
            ctResult.typeUseId,
            sourceloc
          );
        } else {
          throw new CompilerError(
            `Type values cannot exist at runtime; use 'for comptime' or a compile-time index to access type array elements`,
            sourceloc,
            HazeErrorCode.TypeValuesCannotExistRuntimeUseComptimeOr
          );
        }
      }
    }

    // Handle datatypes BEFORE reactive unwrapping
    // TODO: Why? Can't remember
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      const resolvedTypeUse = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(expr.type)
      );
      const resolvedTypeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);

      // Members every type value has under a concrete name (the member
      // table); a name the table has for other kinds of types falls through
      // to the members the type itself declares, below.
      for (const member of this.typeValueMemberTable().get(name) ?? []) {
        if (member.appliesTo(resolvedTypeDef)) {
          return member.resolve({
            expr,
            resolvedTypeUse,
            resolvedTypeDef,
            generics,
            sourceloc,
          });
        }
      }
      if (resolvedTypeDef.variant === Semantic.ENode.TupleDatatype) {
        return this.tupleTypeMember(
          resolvedTypeDef,
          expr.type,
          name,
          sourceloc
        );
      }

      if (resolvedTypeDef.variant === Semantic.ENode.ParameterPackDatatype) {
        throw new CompilerError(
          `Parameter Pack does not have a member named '${name}'`,
          sourceloc,
          HazeErrorCode.ParameterPackDoesNotHaveMemberNamed
        );
      }

      if (resolvedTypeDef.variant === Semantic.ENode.DeepDatatype) {
        return this.resolveMemberAccess(
          this.sr.b.datatypeUseAsValue(
            resolvedTypeDef.clonedType,
            sourceloc
          )[1],
          name,
          generics,
          inference,
          sourceloc
        );
      }

      if (resolvedTypeDef.variant === Semantic.ENode.StructDatatype) {
        const result = this.resolveMemberAccessInStruct(
          exprId,
          name,
          generics,
          inference,
          sourceloc,
          true
        );
        if (result) {
          return result;
        }
      }

      if (resolvedTypeDef.variant === Semantic.ENode.EnumDatatype) {
        if (generics.length !== 0) {
          throw new CompilerError(
            `Enums cannot take generic arguments`,
            sourceloc,
            HazeErrorCode.EnumsCannotTakeGenericArguments
          );
        }

        for (const value of resolvedTypeDef.values) {
          if (value.name === name) {
            return [
              this.sr.exprNodes.get(value.literalExpr),
              value.literalExpr,
            ];
          }
        }

        throw new CompilerError(
          `Enum '${Semantic.serializeTypeUse(this.sr, expr.type)}' does not have a value named '${name}'`,
          sourceloc,
          HazeErrorCode.EnumDoesNotHaveValueNamed
        );
      }

      if (resolvedTypeDef.variant === Semantic.ENode.TaggedUnionDatatype) {
        if (generics.length !== 0) {
          throw new CompilerError(
            `Unions cannot take generic arguments`,
            sourceloc,
            HazeErrorCode.UnionsCannotTakeGenericArguments
          );
        }

        for (const member of resolvedTypeDef.members) {
          if (member.tag === name) {
            return this.sr.b.addExpr(this.sr, {
              variant: Semantic.ENode.UnionTagReferenceExpr,
              instanceIds: [],
              isTemporary: true,
              tag: name,
              unionType: resolvedTypeUse.type,
              type: makeTypeUse(
                this.sr,
                this.sr.b.unionTagRefTypeDef(),
                EDatatypeMutability.Default,
                EStorageClass.Value,
                sourceloc
              )[1],
              sourceloc: sourceloc,
              flow: Semantic.FlowResult.fallthrough(),
              writes: Semantic.WriteResult.empty(),
            });
          }
        }

        throw new CompilerError(
          `Union '${Semantic.serializeTypeUse(this.sr, expr.type)}' does not have a tag named '${name}'`,
          sourceloc,
          HazeErrorCode.UnionDoesNotHaveTagNamed
        );
      }

      if (resolvedTypeDef.variant === Semantic.ENode.NamespaceDatatype) {
        assert(resolvedTypeDef.variant === Semantic.ENode.NamespaceDatatype);
        const collectedNamespace = this.sr.cc.typeDefNodes.get(
          resolvedTypeDef.collectedNamespace
        );
        assert(collectedNamespace.variant === Collect.ENode.NamespaceTypeDef);
        const collectedNSSharedInstance = this.sr.cc.nsSharedInstances.get(
          collectedNamespace.sharedInstance
        );
        assert(
          collectedNSSharedInstance.variant ===
            Collect.ENode.NamespaceSharedInstance
        );

        for (const scopeId of collectedNSSharedInstance.namespaceScopes) {
          const scope = this.sr.cc.scopeNodes.get(scopeId);
          assert(scope.variant === Collect.ENode.NamespaceScope);
          for (const symbolId of scope.symbols) {
            const symbol = this.sr.cc.symbolNodes.get(symbolId);
            if (
              symbol.variant !== Collect.ENode.CInjectDirective &&
              symbol.name === name
            ) {
              return this.elaborateSymbolInNamespace(
                resolvedTypeDef.collectedNamespace,
                symbolId,
                generics,
                inference,
                sourceloc
              );
            }
          }

          // Now check if there are unscoped enums in the namespace, they have lower priority than scoped types
          for (const symbolId of scope.symbols) {
            const symbol = this.sr.cc.symbolNodes.get(symbolId);
            if (symbol.variant === Collect.ENode.TypeDefSymbol) {
              const typedef = this.sr.cc.typeDefNodes.get(symbol.typeDef);
              if (
                typedef.variant === Collect.ENode.EnumTypeDef &&
                typedef.unscoped
              ) {
                const semanticTypedef = this.sr.typeDefNodes.get(
                  this.elaborateEnum(symbol.typeDef)
                );
                assert(semanticTypedef.variant === Semantic.ENode.EnumDatatype);
                for (const e of semanticTypedef.values) {
                  if (e.name === name) {
                    return [
                      this.sr.exprNodes.get(e.literalExpr),
                      e.literalExpr,
                    ] as const;
                  }
                }
              }
            }
          }
        }

        throw new CompilerError(
          `Namespace '${collectedNamespace.name}' does not define any declarations named '${name}'`,
          sourceloc,
          HazeErrorCode.NamespaceDoesNotDefineAnyDeclarationsNamed
        );

        // lookupAndElaborateStaticStructAccess(
        //   namespaceOrStructValueId: Semantic.ExprId,
        //   name: string,
        //   memberAccessExpr: Collect.MemberAccessExpr,
        //   inference: Semantic.Inference,
        // ) {
        //   const namespaceOrStructValue = this.sr.exprNodes.get(namespaceOrStructValueId);
        //   assert(namespaceOrStructValue.variant === Semantic.ENode.DatatypeAsValueExpr);
        //   const semanticStruct = this.sr.typeDefNodes.get(
        //     this.sr.typeUseNodes.get(namespaceOrStructValue.type).type,
        //   );
        //   assert(semanticStruct.variant === Semantic.ENode.StructDatatype);
        //   const collectedStruct = this.sr.cc.typeDefNodes.get(semanticStruct.originalCollectedDefinition);
        //   assert(collectedStruct.variant === Collect.ENode.StructTypeDef);
        //   const structScope = this.sr.cc.scopeNodes.get(collectedStruct.lexicalScope);
        //   assert(structScope.variant === Collect.ENode.StructLexicalScope);

        //   const typedef = this.sr.typeUseNodes.get(namespaceOrStructValue.type).type;

        //   let elaboratedStructCache = null as Semantic.StructDef | null;
        //   for (const [_, cache] of this.sr.elaboratedStructDatatypes) {
        //     for (const entry of cache) {
        //       if (entry.result === typedef) {
        //         elaboratedStructCache = entry;
        //       }
        //     }
        //   }
        //   assert(elaboratedStructCache);

        //   for (const symbolId of structScope.symbols) {
        //     const s = this.withContext(
        //       {
        //         context: Semantic.mergeSubstitutionContext(
        //           elaboratedStructCache.substitutionContext,
        //           this.currentContext,
        //           {
        //             currentScope: this.currentContext.currentScope,
        //             genericsScope: this.currentContext.currentScope,
        //             instanceDeps: {
        //               instanceDependsOn: new Map(),
        //               structMembersDependOn: new Map(),
        //               symbolDependsOn: new Map(),
        //             },
        //           },
        //         ),
        //         inAttemptExpr: null,
        //         inFunction: null,
        //       },
        //       () =>
        //         this.elaborateMemberFromExpr(
        //           symbolId,
        //           name,
        //           memberAccessExpr.genericArgs,
        //           memberAccessExpr.sourceloc,
        //           inference,
        //         ),
        //     );
        //     if (s) {
        //       const symbol = this.sr.exprNodes.get(s[1]);
        //       assert(symbol.variant === Semantic.ENode.SymbolValueExpr);
        //       const sym = this.sr.symbolNodes.get(symbol.symbol);

        //       if (sym.variant === Semantic.ENode.FunctionSymbol) {
        //         if (!sym.staticMethod) {
        //           throw new CompilerError(
        //             `Method ${Semantic.serializeFullSymbolName(
        //               this.sr,
        //               symbol.symbol,
        //             )} is not static but is used in a static context`,
        //             memberAccessExpr.sourceloc,
        //           );
        //         }
        //       }
        //       return s;
        //     }
        //   }

        //   throw new CompilerError(
        //     `Struct '${collectedStruct.name}' does not define any declarations named '${memberAccessExpr.memberName}'`,
        //     memberAccessExpr.sourceloc,
        //   );
        // }
      }

      throw new CompilerError(
        `Datatype '${Semantic.serializeTypeUse(
          this.sr,
          expr.type
        )}' does not have a member named '${name}'`,
        sourceloc,
        HazeErrorCode.DatatypeDoesNotHaveMemberNamed
      );
    }

    // Deep Reactive<DynamicArray<T>> member access must be intercepted BEFORE the
    // generic reactive unwrap, because these members (push/pop/length/reserve)
    // operate on the hzstd_reactive_array_t wrapper itself, not on a plain array.
    //
    // ShallowReactive<DynamicArray<T>> is deliberately NOT intercepted here: a
    // shallow-reactive array has no hzstd_reactive_array_t wrapper at all (see
    // rx.shallowReactive in reactive.hz) -- it's a plain hzstd_reactive_cell_t
    // like every other shallow-reactive value. So it falls through to the
    // generic reactive unwrap just below, which converts it to a plain
    // DynamicArrayDatatype, and member access resolves against that normally
    // (giving .push/.pop/.length/indexing as plain, untracked array ops).
    {
      const preUnwrapResolvedTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(expr.type)).type
      );
      if (
        preUnwrapResolvedTypeDef.variant === Semantic.ENode.ReactiveDatatype
      ) {
        const innerTypeDef = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(preUnwrapResolvedTypeDef.wrappedType)
          ).type
        );
        if (innerTypeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
          return this.resolveMemberAccessOnReactiveArray(
            exprId,
            name,
            preUnwrapResolvedTypeDef,
            innerTypeDef,
            sourceloc
          );
        }
      }
    }

    // Any dot access to any reactive value should first unwrap the reactive value, always
    exprId = this.unwrapReactiveOrComputedIfPossible(exprId);
    expr = this.sr.exprNodes.get(exprId);

    // Constraint-based narrowing for union types after reactive unwrap.
    [expr, exprId] = this.narrowUnionReceiver(exprId, sourceloc);

    const exprTypeUse = this.sr.typeUseNodes.get(expr.type);
    const resolvedExprTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(expr.type)
    );
    const exprType = this.sr.typeDefNodes.get(resolvedExprTypeUse.type);

    if (name === TO_STRING_MEMBER) {
      return this.generateToStringMethod(exprId, sourceloc);
    }

    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      // Call again recursively and handle on the top, to unwrap
      return this.resolveMemberAccess(
        exprId,
        name,
        generics,
        inference,
        sourceloc
      );
    }

    // Deep<T> — transparent access to the cloned struct's members
    if (exprType.variant === Semantic.ENode.DeepDatatype) {
      const clonedTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(exprType.clonedType))
          .type
      );
      assert(clonedTypeDef.variant === Semantic.ENode.StructDatatype);
      const result = this.resolveMemberAccessInStructForDeep(
        exprId,
        name,
        generics,
        inference,
        sourceloc,
        clonedTypeDef
      );
      if (result) {
        return result;
      }
    }

    // And here the remaining rest, based on the datatype
    if (exprType.variant === Semantic.ENode.StructDatatype) {
      const result = this.resolveMemberAccessInStruct(
        exprId,
        name,
        generics,
        inference,
        sourceloc
      );
      if (result) {
        return result;
      }
    }

    if (
      exprType.variant === Semantic.ENode.PrimitiveDatatype &&
      exprType.primitive === EPrimitive.str
    ) {
      if (name === LENGTH_MEMBER) {
        return this.sr.b.memberAccessRaw(
          exprId,
          "length",
          this.sr.b.intType(),
          true,
          sourceloc
        );
      }

      const provideBuiltinMethod = (
        lowLevelFuncName: string,
        cFunction: string,
        parameters: {
          name: string;
          optional?: boolean;
          type: Semantic.TypeUseId;
        }[],
        returnType: Semantic.TypeUseId,
        trailingCArgs: string[] = [],
        // Haze source of the method body; by default it returns
        // cFunction(this, parameters..., trailingCArgs...).
        body?: string
      ) => {
        let [func, funcId] = [null, null] as [
          Semantic.FunctionSymbol | null,
          Semantic.SymbolId | null,
        ];

        const thisPtrType = makeTypeUse(
          this.sr,
          exprTypeUse.type,
          EDatatypeMutability.Mut,
          EStorageClass.Ref,
          sourceloc
        )[1];

        if (this.sr.syntheticFunctions.has(lowLevelFuncName)) {
          funcId = this.sr.syntheticFunctions.get(lowLevelFuncName)!;
          assert(funcId);
          const sym = this.sr.symbolNodes.get(funcId);
          assert(sym.variant === Semantic.ENode.FunctionSymbol);
          func = sym;
        } else {
          const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
            parameters: parameters.map((p) => ({
              optional: p.optional ?? false,
              type: p.type,
            })),
            returnType: returnType,
            requires: {
              final: true,
              pure: false,
              noreturn: false,
              noreturnIf: null,
            },
            sourceloc: sourceloc,
            vararg: false,
          });

          const argList = [
            ...parameters.map((p) => p.name),
            ...trailingCArgs,
          ].join(", ");
          const code =
            body ??
            `__c__("return ${cFunction}(this${argList.length > 0 ? ", " + argList : ""});");`;

          [func, funcId] = this.sr.b.syntheticFunctionFromCode({
            functionTypeId: functionType,
            parameterNames: parameters.map((p) => p.name),
            funcname: lowLevelFuncName,
            bodySourceCode: code,
            currentScope: this.currentContext.currentScope,
            sourceloc: sourceloc,
            envType: {
              type: "method",
              thisExprType: thisPtrType,
            },
          });
          this.sr.syntheticFunctions.set(lowLevelFuncName, funcId);
        }

        assert(func && funcId);

        return this.sr.b.callableExpr(
          funcId,
          {
            type: "method",
            thisExprType: thisPtrType,
          },
          {
            type: "method",
            thisExpr: exprId,
          },
          sourceloc
        );
      };

      const strMethod = this.strMethodTable().get(name);
      if (strMethod !== undefined) {
        const spec = strMethod(name, sourceloc);
        return provideBuiltinMethod(
          spec.lowLevelFuncName,
          spec.cFunction,
          spec.parameters,
          spec.returnType,
          spec.trailingCArgs,
          spec.body
        );
      }

      // TODO: Turn this into a slice [N]u8
      // if (expr.memberName === "data") {
      //   return Semantic.addExpr(sr, {
      //     variant: Semantic.ENode.MemberAccessExpr,
      //     isTemporary: true,
      //     sourceloc: expr.sourceloc,
      //     type: makeNullableReferenceDatatypeAvailable(
      //       sr,
      //       makePrimitiveAvailable(
      //         sr,
      //         EPrimitive.u8,
      //         EDatatypeMutability.Const,
      //         expr.sourceloc
      //       ),
      //       EDatatypeMutability.Const,
      //       expr.sourceloc
      //     ),
      //     expr: objectId,
      //     memberName: "data",
      //   });
      // }
      throw new CompilerError(
        `Datatype '${Semantic.serializeTypeUse(
          this.sr,
          expr.type
        )}' does not have a member named '${name}'`,
        sourceloc,
        HazeErrorCode.DatatypeDoesNotHaveMemberNamed2
      );
    } else if (exprType.variant === Semantic.ENode.DynamicArrayDatatype) {
      const dynamicArrayMembers: Record<
        DynamicArrayMember,
        () => [Semantic.Expression, Semantic.ExprId] | null
      > = {
        length: () => {
          for (const fieldId of exprType.syntheticFields) {
            const field = this.sr.symbolNodes.get(fieldId);
            if (
              field.variant === Semantic.ENode.VariableSymbol &&
              field.name === "length" &&
              name === "length"
            ) {
              return this.sr.b.memberAccessRaw(
                exprId,
                "length",
                this.sr.b.intType(),
                true,
                sourceloc
              );
            }
          }
          return null;
        },
        push: () => {
            const funcname = `__hz_dynamic_array_push_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [
                  {
                    optional: false,
                    type: exprType.datatype,
                  },
                ],
                returnType: this.sr.b.voidType(),
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const name = Semantic.mangleTypeUse(this.sr, exprType.datatype);
              const code = `__c__("HZSTD_ARRAY_PUSH(this, ${
                name.wasMangled ? "_H" + name.name : name.name
              }, element);");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: ["element"],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
        reserve: () => {
            const funcname = `__hz_dynamic_array_reserve_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [
                  {
                    optional: false,
                    type: this.sr.b.intType(),
                  },
                ],
                returnType: this.sr.b.voidType(),
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const code = `__c__("hzstd_dynamic_array_reserve(this, capacity);");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: ["capacity"],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
          // array.insert(index, element) -- shift right, O(n) memmove.
          // The counterpart to push() for the middle of the array; without it
          // callers have to rebuild the whole array to add one element, which
          // turns every line insertion in a text buffer into an O(document)
          // copy.
        insert: () => {
            const funcname = `__hz_dynamic_array_insert_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [
                  {
                    optional: false,
                    type: this.sr.b.intType(),
                  },
                  {
                    optional: false,
                    type: exprType.datatype,
                  },
                ],
                returnType: this.sr.b.voidType(),
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const name = Semantic.mangleTypeUse(this.sr, exprType.datatype);
              const code = `__c__("HZSTD_ARRAY_INSERT(this, ${
                name.wasMangled ? "_H" + name.name : name.name
              }, index, element);");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: ["index", "element"],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
          // array.remove(index) -- shift left, returns the removed element.
        remove: () => {
            const funcname = `__hz_dynamic_array_remove_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [
                  {
                    optional: false,
                    type: this.sr.b.intType(),
                  },
                ],
                returnType: exprType.datatype,
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const name = Semantic.mangleTypeUse(this.sr, exprType.datatype);
              const code = `__c__("return HZSTD_ARRAY_REMOVE(this, ${
                name.wasMangled ? "_H" + name.name : name.name
              }, index);");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: ["index"],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
        pop: () => {
            const funcname = `__hz_dynamic_array_pop_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [],
                returnType: exprType.datatype,
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const name = Semantic.mangleTypeUse(this.sr, exprType.datatype);
              const code = `__c__("return HZSTD_ARRAY_POP(this, ${
                name.wasMangled ? "_H" + name.name : name.name
              });");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: [],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
        clear: () => {
            const funcname = `__hz_dynamic_array_clear_${
              Semantic.mangleTypeUse(this.sr, exprType.datatype).name
            }`;

            let [func, funcId] = [null, null] as [
              Semantic.FunctionSymbol | null,
              Semantic.SymbolId | null,
            ];
            if (this.sr.syntheticFunctions.has(funcname)) {
              funcId = this.sr.syntheticFunctions.get(funcname)!;
              assert(funcId);
              const sym = this.sr.symbolNodes.get(funcId);
              assert(sym.variant === Semantic.ENode.FunctionSymbol);
              func = sym;
            } else {
              const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
                parameters: [],
                returnType: this.sr.b.voidType(),
                requires: {
                  final: true,
                  pure: false,
                  noreturn: false,
                  noreturnIf: null,
                },
                sourceloc: sourceloc,
                vararg: false,
              });

              const code = `__c__("hzstd_dynamic_array_clear(this);");`;

              [func, funcId] = this.sr.b.syntheticFunctionFromCode({
                functionTypeId: functionType,
                parameterNames: [],
                funcname: funcname,
                bodySourceCode: code,
                currentScope: this.currentContext.currentScope,
                sourceloc: sourceloc,
                envType: {
                  type: "method",
                  thisExprType: makeTypeUse(
                    this.sr,
                    exprTypeUse.type,
                    EDatatypeMutability.Mut,
                    EStorageClass.Ref,
                    sourceloc
                  )[1],
                },
              });
              this.sr.syntheticFunctions.set(funcname, funcId);
            }

            assert(func && funcId);

            return this.sr.b.callableExpr(
              funcId,
              {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  exprTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              },
              {
                type: "method",
                thisExpr: exprId,
              },
              sourceloc
            );
        },
      };
      const dynamicArrayMember = isDynamicArrayMember(name)
        ? dynamicArrayMembers[name]()
        : null;
      if (dynamicArrayMember !== null) {
        return dynamicArrayMember;
      }
      throw new CompilerError(
        `Datatype '${Semantic.serializeTypeUse(
          this.sr,
          expr.type
        )}' does not have a member named '${name}'`,
        sourceloc,
        HazeErrorCode.DatatypeDoesNotHaveMemberNamed3
      );
    } else if (exprType.variant === Semantic.ENode.TupleDatatype) {
      if (name === LENGTH_MEMBER) {
        return this.sr.b.literalValue(
          {
            type: EPrimitive.int,
            unit: null,
            value: BigInt(exprType.elements.length),
          },
          sourceloc
        );
      }
      throw new CompilerError(
        `A tuple has no member named '${name}': '${Semantic.serializeTypeUse(this.sr, expr.type)}' reaches its elements by index, as in 't[0]'`,
        sourceloc,
        HazeErrorCode.TupleHasNoMember
      );
    } else if (exprType.variant === Semantic.ENode.FixedArrayDatatype) {
      if (name === LENGTH_MEMBER) {
        return this.sr.b.literalValue(
          {
            type: EPrimitive.int,
            unit: null,
            value: exprType.length,
          },
          sourceloc
        );
      }
      throw new CompilerError(
        `Datatype '${Semantic.serializeTypeUse(
          this.sr,
          expr.type
        )}' does not have a member named '${name}'`,
        sourceloc,
        HazeErrorCode.DatatypeDoesNotHaveMemberNamed4
      );
    } else if (
      exprType.variant === Semantic.ENode.NamespaceDatatype ||
      exprType.variant === Semantic.ENode.EnumDatatype
    ) {
      // Call itself recursively and wrap in a datatype, to let the handler above handle it
      const typeAsValue = this.sr.b.datatypeDefAsValue(
        exprTypeUse.type,
        sourceloc
      )[1];
      return this.resolveMemberAccess(
        typeAsValue,
        name,
        generics,
        inference,
        sourceloc
      );
    } else if (exprType.variant === Semantic.ENode.ParameterPackDatatype) {
      return this.resolveMemberAccess(
        this.sr.b.datatypeUseAsValue(expr.type, sourceloc)[1],
        name,
        generics,
        inference,
        sourceloc
      );
    }

    if (
      exprType.variant === Semantic.ENode.UntaggedUnionDatatype ||
      exprType.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      return this.resolveUnionMemberAccess(
        exprId,
        name,
        generics,
        inference,
        sourceloc,
        isDirectCallee
      );
    }

    throw new CompilerError(
      `Expression of type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, expr.type)}' does not have a member called ${name}`,
      sourceloc,
      HazeErrorCode.ExpressionTypeDoesNotHaveMemberCalled
    );
  }

  // ── Member access across a union ────────────────────────────────────────
  //
  // `u.x` where every variant of `u` is a struct: `x` is resolved on each
  // variant exactly as it would be on that struct alone, and the results are
  // combined by dispatching on the runtime tag. A variant that does not
  // declare `x` contributes `none` -- Haze's `undefined` -- instead of
  // failing. Only a member that no variant declares is an error: that access
  // could never be valid.
  //
  //   u.field     the active variant's field. Declared with one type by
  //               every variant, it is an lvalue selecting that field
  //               (UnionMemberSelectExpr). Otherwise its type is the union
  //               of the declared types, plus `none` for the variants
  //               without it.
  //   u.m(args)   the active variant's `m` called with `args`: overloads,
  //               generic deduction, default arguments and implicit
  //               conversions are all resolved per variant, and the result
  //               is the union of the results. Nothing is called for a
  //               variant without `m` -- its arguments are not evaluated,
  //               as with `?.()` -- and it yields `none`. (callExpr)
  //   u.m         the active variant's bound method, typed as the union of
  //               the variants' callable types; calling such a union
  //               dispatches the same way.
  //
  // A field whose type differs between the variants yields a union VALUE,
  // but it stays distributable: a member access on it, a write to it, `++`,
  // or a `?.` after it is pushed into every variant instead of being applied
  // to a copy, so `u.pos.x = 1` and `u.pos.scale(2.0)` reach the union's own
  // storage whatever the variants' `pos` types are.

  // Accesses across a union whose results are still per variant, keyed by
  // the expression resolveUnionMemberAccess returned for them.
  //
  // unionMethodCallDispatches: accessed as the callee of a call. The key is
  // a placeholder that callExpr() replaces with the dispatched call right
  // after resolving its callee.
  //
  // unionFieldDispatches: accessed as a value, with results that could not
  // be selected as one lvalue. The key is the combined value; a later member
  // access, write or `?.` on it is fused into the variants.
  unionMethodCallDispatches = new Map<Semantic.ExprId, UnionDispatch>();
  // Values a tuple yielded for an index known only at run time: copies,
  // which a write must not target (rejectTupleDynamicWrite).
  tupleDynamicElements = new Set<Semantic.ExprId>();
  unionFieldDispatches = new Map<Semantic.ExprId, UnionDispatch>();

  resolveUnionMemberAccess(
    receiverId: Semantic.ExprId,
    name: string,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc,
    isDirectCallee: boolean
  ): [Semantic.Expression, Semantic.ExprId] {
    const fused = this.fuseUnionMemberAccess(
      receiverId,
      name,
      generics,
      inference,
      sourceloc,
      isDirectCallee
    );
    if (fused !== null) {
      return fused;
    }

    const receiverExpr = this.sr.exprNodes.get(receiverId);
    const unionText = Semantic.serializeTypeUseWithAliasAKA(
      this.sr,
      receiverExpr.type
    );
    const { unionId, variants } = this.unionDispatchVariants(receiverId);
    const unionExpr = this.sr.exprNodes.get(unionId);

    // Every variant must be a struct: a member of `none`, `null` or `int`
    // is not undefined, it is an error.
    const nonStructs = variants.filter(
      (v) =>
        this.typeDefOf(v.resolvedType).variant !== Semantic.ENode.StructDatatype
    );
    if (nonStructs.length > 0) {
      const onlyNullish = nonStructs.every(
        (v) =>
          v.resolvedType === this.sr.b.nullType() ||
          v.resolvedType === this.sr.b.noneType()
      );
      throw new CompilerError(
        `Cannot access '${name}' on a value of type '${unionText}': accessing a member across a union requires every variant to be a struct, but ${this.listUnionVariants(nonStructs)} ${nonStructs.length === 1 ? "is" : "are"} not. ` +
          (onlyNullish
            ? `Use '?.' to access '${name}' only when the value is not null or none.`
            : `Narrow the value with 'is' first.`),
        sourceloc,
        HazeErrorCode.UnionMemberAccessNonStructVariant
      );
    }

    const kinds = variants.map((v) =>
      this.unionVariantMemberKind(v.resolvedType, name)
    );
    const typeIndex = kinds.indexOf("type");
    if (typeIndex !== -1) {
      throw new CompilerError(
        `Cannot access '${name}' on a value of type '${unionText}': in ${this.unionVariantName(variants[typeIndex])} it is a nested type, and only fields and methods can be accessed across a union.`,
        sourceloc,
        HazeErrorCode.UnionMemberNotFieldOrMethod
      );
    }
    if (kinds.every((k) => k === null)) {
      throw new CompilerError(
        `Cannot access '${name}' on a value of type '${unionText}': none of its variants (${this.listUnionVariants(variants)}) has a member named '${name}'.`,
        sourceloc,
        HazeErrorCode.UnionMemberMissingInVariant
      );
    }

    // A union with a single possible variant (a one-tag union) needs no
    // dispatch at all.
    if (variants.length === 1) {
      return this.resolveMemberAccess(
        this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.UnionToValueCastExpr,
          instanceIds: [],
          expr: unionId,
          tag: variants[0].tag,
          tagProven: true,
          canBeUnwrappedForLHS: false,
          isTemporary: unionExpr.isTemporary,
          sourceloc: sourceloc,
          type: variants[0].resolvedType,
          flow: unionExpr.flow,
          writes: unionExpr.writes,
        })[1],
        name,
        generics,
        inference,
        sourceloc,
        isDirectCallee
      );
    }

    // The dispatch is a branch on the runtime tag: it needs a function body
    // to live in (a global initializer is a constant expression in C).
    if (!this.inFunction) {
      throw new CompilerError(
        `Cannot access '${name}' on a value of type '${unionText}' here: accessing a member across a union dispatches on the runtime tag, which is only possible inside a function body.`,
        sourceloc,
        HazeErrorCode.UnionMemberAccessOutsideFunction
      );
    }

    const receiver = this.bindUnionDispatchReceiver(
      unionId,
      variants,
      sourceloc
    );
    return this.completeUnionMemberAccess(
      {
        receiver: receiver,
        memberName: name,
        unionText: unionText,
        owners: variants.map((v) => this.unionVariantName(v)),
        values: variants.map((v, i) =>
          kinds[i] === null
            ? null
            : this.resolveMemberAccess(
                this.unionVariantValue(receiver, v, sourceloc),
                name,
                generics,
                inference,
                sourceloc
              )[1]
        ),
      },
      isDirectCallee,
      sourceloc
    );
  }

  // `u.a.b` where `u.a` was accessed across a union with a different type
  // per variant: access `.b` on every variant's `a` instead of on the
  // combined copy, so the result keeps reaching the union's storage. Returns
  // null when `receiverId` is no such access -- or one it cannot be pushed
  // into, because some variant lacks `a` or has a value there that is no
  // struct: the ordinary path reports that exactly as for any union.
  private fuseUnionMemberAccess(
    receiverId: Semantic.ExprId,
    name: string,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    sourceloc: SourceLoc,
    isDirectCallee: boolean
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const dispatch = this.unionFieldDispatches.get(receiverId);
    if (dispatch === undefined) {
      return null;
    }
    const present: Semantic.ExprId[] = [];
    for (const value of dispatch.values) {
      if (value === null) {
        return null;
      }
      const def = this.typeDefOf(this.sr.exprNodes.get(value).type);
      if (
        def.variant !== Semantic.ENode.StructDatatype &&
        def.variant !== Semantic.ENode.UntaggedUnionDatatype &&
        def.variant !== Semantic.ENode.TaggedUnionDatatype
      ) {
        return null;
      }
      present.push(value);
    }

    // A struct-valued variant without the member contributes `none`, as it
    // would in the combined union; a union-valued one is accessed across in
    // turn. Only when no variant has the member is it an error.
    const values = present.map((value) => {
      const type = this.sr.exprNodes.get(value).type;
      if (this.typeDefOf(type).variant === Semantic.ENode.StructDatatype) {
        const kind = this.unionVariantMemberKind(type, name);
        if (kind === null) {
          return null;
        }
        if (kind === "type") {
          throw new CompilerError(
            `Cannot access '${name}' on a value of type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, this.sr.exprNodes.get(receiverId).type)}': in '${Semantic.serializeTypeUse(this.sr, type)}' it is a nested type, and only fields and methods can be accessed across a union.`,
            sourceloc,
            HazeErrorCode.UnionMemberNotFieldOrMethod
          );
        }
      }
      return this.resolveMemberAccess(
        value,
        name,
        generics,
        inference,
        sourceloc,
        isDirectCallee
      )[1];
    });
    const unionText = Semantic.serializeTypeUseWithAliasAKA(
      this.sr,
      this.sr.exprNodes.get(receiverId).type
    );
    if (values.every((v) => v === null)) {
      throw new CompilerError(
        `Cannot access '${name}' on a value of type '${unionText}': none of its variants has a member named '${name}'.`,
        sourceloc,
        HazeErrorCode.UnionMemberMissingInVariant
      );
    }
    return this.completeUnionMemberAccess(
      {
        receiver: dispatch.receiver,
        memberName: name,
        unionText: unionText,
        owners: present.map(
          (value) =>
            `'${Semantic.serializeTypeUse(this.sr, this.sr.exprNodes.get(value).type)}'`
        ),
        values: values,
      },
      isDirectCallee,
      sourceloc
    );
  }

  // Turn the per-variant results of an access into the expression the
  // access stands for.
  private completeUnionMemberAccess(
    dispatch: UnionDispatch,
    isDirectCallee: boolean,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const variants = dispatch.receiver.variants;

    if (isDirectCallee) {
      // Each variant's member is what gets called in its branch, so each
      // has to be callable. callExpr() finds the dispatch under a
      // placeholder of its own (a copy of one member: a nested dispatch may
      // already be registered under the member itself).
      dispatch.values.forEach((value, i) => {
        if (value !== null && !this.isCallableUnionValue(value)) {
          throw new CompilerError(
            `Cannot call '${dispatch.memberName}' on a value of type '${dispatch.unionText}': in ${dispatch.owners[i]} it is a field of type '${Semantic.serializeTypeUse(this.sr, this.sr.exprNodes.get(value).type)}', which cannot be called.`,
            sourceloc,
            HazeErrorCode.UnionMemberNotCallable
          );
        }
      });
      const first = dispatch.values.find((v) => v !== null);
      assert(first !== undefined && first !== null);
      const [placeholder, placeholderId] = this.sr.b.addExpr(this.sr, {
        ...this.sr.exprNodes.get(first),
      });
      this.unionMethodCallDispatches.set(placeholderId, dispatch);
      return [placeholder, placeholderId];
    }

    const results = dispatch.values.map((v) =>
      v === null ? null : this.sr.exprNodes.get(v)
    );
    const types = results.flatMap((r) => (r === null ? [] : [r.type]));
    const resolvedTypes = types.map((t) => this.resolveAlias(t));

    // Declared by every variant with one type, as a plain field: select it
    // in place.
    if (
      results.every(
        (r) =>
          r !== null &&
          (r.variant === Semantic.ENode.MemberAccessExpr ||
            r.variant === Semantic.ENode.UnionMemberSelectExpr)
      ) &&
      resolvedTypes.every((t) => t === resolvedTypes[0])
    ) {
      const [select, selectId] = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.UnionMemberSelectExpr,
        instanceIds: [
          ...new Set(results.flatMap((r) => (r === null ? [] : r.instanceIds))),
        ],
        memberName: dispatch.memberName,
        union: dispatch.receiver.sourceId,
        branches: variants.map((v, i) => {
          const value = dispatch.values[i];
          assert(value !== null);
          return {
            condition:
              i === variants.length - 1
                ? null
                : this.unionDispatchCondition(dispatch.receiver, v),
            value: value,
          };
        }),
        type: types.every((t) => t === types[0]) ? types[0] : resolvedTypes[0],
        isTemporary: dispatch.receiver.isTemporary,
        sourceloc: sourceloc,
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
      });
      if (dispatch.receiver.prelude.length === 0) {
        return [select, selectId];
      }
      return this.sr.b.blockScopeExpr(
        this.sr.b.blockScope(dispatch.receiver.prelude, selectId, sourceloc)[1],
        dispatch.receiver.source.flow,
        dispatch.receiver.source.writes
      );
    }

    const combined = this.buildUnionDispatch(
      dispatch.receiver,
      dispatch.values,
      this.combineUnionResultTypes(
        types,
        dispatch.values.some((v) => v === null),
        sourceloc
      ),
      sourceloc
    );
    this.unionFieldDispatches.set(combined[1], dispatch);
    return combined;
  }

  // The type of a union access's combined result: the one type every
  // variant produced, or else the union of them, with `none` for the
  // variants that did not have the member. A call that produces nothing
  // (`void`) in some variants contributes `none` there too; one that
  // produces nothing in every variant produces nothing.
  private combineUnionResultTypes(
    types: Semantic.TypeUseId[],
    hasMissing: boolean,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    const valued = types.filter((t) => !Conversion.isVoidById(this.sr, t));
    if (valued.length === 0) {
      return this.sr.b.voidType();
    }
    const needsNone = hasMissing || valued.length !== types.length;
    const merged = this.mergeInferredCallableTypes(valued, sourceloc);
    const resolved = merged.map((t) => this.resolveAlias(t));
    if (!needsNone && resolved.every((t) => t === resolved[0])) {
      return merged.every((t) => t === merged[0]) ? merged[0] : resolved[0];
    }
    // A literal type (`const 3`, deduced by one variant) is one value of its
    // base type: where the base type is in the union too, it adds nothing.
    const present = new Set(resolved);
    const members = resolved.filter((t) => {
      const def = this.typeDefOf(t);
      return !(
        def.variant === Semantic.ENode.LiteralDatatype &&
        present.has(this.resolveAlias(def.type))
      );
    });
    return this.sr.b.untaggedUnionTypeUse(
      needsNone ? [...members, this.sr.b.noneType()] : members,
      sourceloc
    );
  }

  // Two methods declared with the same signature can still get different
  // callable types, because purity is inferred from the body. Such types
  // become one, impure unless all are pure (a pure callable converts to an
  // impure one), so that binding them across a union does not produce a
  // union of what the programmer sees as one type.
  private mergeInferredCallableTypes(
    types: Semantic.TypeUseId[],
    sourceloc: SourceLoc
  ): Semantic.TypeUseId[] {
    const keyOf = (typeUseId: Semantic.TypeUseId): string | null => {
      const use = this.sr.typeUseNodes.get(this.resolveAlias(typeUseId));
      const def = this.sr.typeDefNodes.get(use.type);
      if (def.variant !== Semantic.ENode.CallableDatatype) {
        return null;
      }
      const fn = this.sr.typeDefNodes.get(def.functionType);
      if (
        fn.variant !== Semantic.ENode.FunctionDatatype ||
        fn.requires.noreturnIf !== null
      ) {
        return null;
      }
      return JSON.stringify([
        use.storage,
        use.mutability,
        fn.parameters.map((p) => [this.resolveAlias(p.type), p.optional]),
        this.resolveAlias(fn.returnType),
        fn.vararg,
        fn.requires.noreturn,
      ]);
    };
    const groups = new Map<string, Semantic.TypeUseId[]>();
    for (const t of types) {
      const key = keyOf(t);
      if (key !== null) {
        groups.set(key, [...(groups.get(key) ?? []), t]);
      }
    }
    return types.map((t) => {
      const key = keyOf(t);
      const group = key === null ? undefined : groups.get(key);
      if (group === undefined || group.length === 1) {
        return t;
      }
      const functionTypes = group.map((g) => {
        const def = this.typeDefOf(g);
        assert(def.variant === Semantic.ENode.CallableDatatype);
        const fn = this.sr.typeDefNodes.get(def.functionType);
        assert(fn.variant === Semantic.ENode.FunctionDatatype);
        return fn;
      });
      if (
        functionTypes.every(
          (f) => f.requires.pure === functionTypes[0].requires.pure
        )
      ) {
        return t;
      }
      const use = this.sr.typeUseNodes.get(this.resolveAlias(t));
      const merged = makeCallableDatatypeAvailable(this.sr, {
        functionType: makeRawFunctionDatatypeAvailable(this.sr, {
          parameters: functionTypes[0].parameters,
          returnType: functionTypes[0].returnType,
          vararg: functionTypes[0].vararg,
          requires: {
            final: true,
            pure: false,
            noreturn: functionTypes[0].requires.noreturn,
            noreturnIf: null,
          },
          sourceloc: sourceloc,
        }),
        sourceloc: sourceloc,
      });
      const mergedUse = this.sr.typeUseNodes.get(merged);
      return makeTypeUse(
        this.sr,
        mergedUse.type,
        use.mutability,
        use.storage,
        sourceloc
      )[1];
    });
  }

  // A value that can be called in a dispatch branch: a method or closure, a
  // plain function, a union of those, or a nested dispatch placeholder.
  private isCallableUnionValue(valueId: Semantic.ExprId): boolean {
    if (this.unionMethodCallDispatches.has(valueId)) {
      return true;
    }
    return this.isCallableType(this.sr.exprNodes.get(valueId).type);
  }

  private isCallableType(typeUseId: Semantic.TypeUseId): boolean {
    const def = this.typeDefOf(typeUseId);
    if (
      def.variant === Semantic.ENode.CallableDatatype ||
      def.variant === Semantic.ENode.FunctionDatatype
    ) {
      return true;
    }
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      return def.members.every((m) => this.isCallableType(m));
    }
    if (def.variant === Semantic.ENode.TaggedUnionDatatype) {
      return def.members.every((m) => this.isCallableType(m.type));
    }
    return false;
  }

  // The variants a union-typed expression is dispatched over. A union
  // narrowed to some of its variants by an `is` check dispatches on the
  // original union, over the variants still possible: the narrowing cast
  // would build a new union value, and a write through that copy would be
  // lost.
  private unionDispatchVariants(receiverId: Semantic.ExprId): {
    unionId: Semantic.ExprId;
    variants: UnionDispatchVariant[];
  } {
    const receiverExpr = this.sr.exprNodes.get(receiverId);
    let unionId = receiverId;
    let possible: Set<Semantic.TypeUseId> | null = null;
    if (
      receiverExpr.variant === Semantic.ENode.UnionToUnionCastExpr &&
      receiverExpr.castComesFromNarrowingAndMayBeUnwrapped
    ) {
      const narrowed = this.typeDefOf(receiverExpr.type);
      assert(narrowed.variant === Semantic.ENode.UntaggedUnionDatatype);
      possible = new Set(narrowed.members.map((m) => this.resolveAlias(m)));
      unionId = receiverExpr.expr;
    }
    const unionDef = this.typeDefOf(this.sr.exprNodes.get(unionId).type);
    assert(
      unionDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
        unionDef.variant === Semantic.ENode.TaggedUnionDatatype
    );
    const members =
      unionDef.variant === Semantic.ENode.UntaggedUnionDatatype
        ? unionDef.members.map((m) => ({ type: m, label: null }))
        : unionDef.members.map((m) => ({ type: m.type, label: m.tag }));
    const variants: UnionDispatchVariant[] = [];
    members.forEach((m, tag) => {
      const resolvedType = this.resolveAlias(m.type);
      if (possible === null || possible.has(resolvedType)) {
        variants.push({
          tag: tag,
          memberType: m.type,
          resolvedType: resolvedType,
          label: m.label,
        });
      }
    });
    assert(variants.length > 0);
    return { unionId: unionId, variants: variants };
  }

  // A callee whose type is a union of callables (`let f = u.m`, then
  // `f(args)`): call the active one, each with the call's arguments.
  unionCallableDispatch(
    calleeId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): UnionDispatch {
    const { unionId, variants } = this.unionDispatchVariants(calleeId);
    const receiver = this.bindUnionDispatchReceiver(
      unionId,
      variants,
      sourceloc
    );
    return {
      receiver: receiver,
      memberName: Semantic.serializeExpr(this.sr, calleeId),
      unionText: Semantic.serializeTypeUseWithAliasAKA(
        this.sr,
        this.sr.exprNodes.get(calleeId).type
      ),
      owners: variants.map((v) => this.unionVariantName(v)),
      values: variants.map((v) =>
        this.unionVariantValue(receiver, v, sourceloc)
      ),
    };
  }

  // Run `fn` for one variant of a dispatch, naming the variant in any error
  // it reports. Errors the callee resolution retries on pass unchanged.
  withUnionVariantContext<T>(
    dispatch: UnionDispatch,
    index: number,
    fn: () => T
  ): T {
    try {
      return fn();
    } catch (e) {
      if (
        e instanceof CompilerError &&
        !(e instanceof GenericDeductionIncompleteError) &&
        e.code !== HazeErrorCode.AmbiguousOverloadCandidates
      ) {
        throw new CompilerError(
          `In variant ${dispatch.owners[index]} of '${dispatch.unionText}' ('${dispatch.memberName}'): ${e.rawMessage}`,
          e.loc,
          e.code,
          e.elaborationPath
        );
      }
      throw e;
    }
  }

  // A write (`=`, `+=`, `++`, ...) to a field accessed across a union with a
  // different type per variant: performed on every variant's own field, each
  // with the value converted for it. Every variant must have the field.
  distributeUnionWrite(
    dispatch: UnionDispatch,
    sourceloc: SourceLoc,
    writeBranch: (valueId: Semantic.ExprId) => Semantic.ExprId
  ): [Semantic.Expression, Semantic.ExprId] {
    const missing = dispatch.owners.filter(
      (_, i) => dispatch.values[i] === null
    );
    if (missing.length > 0) {
      throw new CompilerError(
        `Cannot write to '${dispatch.memberName}' on a value of type '${dispatch.unionText}': ${this.listNames(missing)} ${missing.length === 1 ? "does" : "do"} not have a member named '${dispatch.memberName}'. Reading it there yields 'none', but it cannot be written.`,
        sourceloc,
        HazeErrorCode.UnionMemberMissingInVariant
      );
    }
    if (dispatch.receiver.isTemporary) {
      throw new CompilerError(
        `Cannot write to '${dispatch.memberName}' on a temporary of type '${dispatch.unionText}'`,
        sourceloc,
        HazeErrorCode.CannotAssignTemporaryType
      );
    }
    const writes = dispatch.values.map((value, i) => {
      assert(value !== null);
      return this.withUnionVariantContext(dispatch, i, () =>
        writeBranch(value)
      );
    });
    return this.buildUnionDispatch(
      dispatch.receiver,
      writes,
      this.combineUnionResultTypes(
        writes.map((w) => this.sr.exprNodes.get(w).type),
        false,
        sourceloc
      ),
      sourceloc
    );
  }

  // `u.a?.rest` where `u.a` was accessed across a union: apply `?.rest` to
  // every variant's own `a` (see fuseUnionMemberAccess). A variant without
  // `a` yields `none`, exactly what `?.` makes of the `none` it read there.
  fuseUnionOptionalChain(
    dispatch: UnionDispatch,
    applyRest: (
      value: readonly [Semantic.Expression, Semantic.ExprId]
    ) => readonly [Semantic.Expression, Semantic.ExprId],
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const results = dispatch.values.map((value, i) =>
      value === null
        ? null
        : this.withUnionVariantContext(
            dispatch,
            i,
            () => applyRest([this.sr.exprNodes.get(value), value])[1]
          )
    );
    return this.buildUnionDispatch(
      dispatch.receiver,
      results,
      this.combineUnionResultTypes(
        results.flatMap((r) =>
          r === null ? [] : [this.sr.exprNodes.get(r).type]
        ),
        results.some((r) => r === null),
        sourceloc
      ),
      sourceloc
    );
  }

  private typeDefOf(typeUseId: Semantic.TypeUseId): Semantic.TypeDef {
    return this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type
    );
  }

  // What `name` is on a struct: a field, a method, a nested type, or
  // nothing.
  private unionVariantMemberKind(
    structTypeUseId: Semantic.TypeUseId,
    name: string
  ): "field" | "method" | "type" | null {
    const struct = this.typeDefOf(structTypeUseId);
    assert(struct.variant === Semantic.ENode.StructDatatype);
    const isField = struct.members.some((memberId) => {
      const member = this.sr.symbolNodes.get(memberId);
      return (
        member.variant === Semantic.ENode.VariableSymbol && member.name === name
      );
    });
    if (isField) {
      return "field";
    }
    if (struct.originalCollectedDefinition === (-1 as Collect.TypeDefId)) {
      return null;
    }
    const collected = this.sr.cc.typeDefNodes.get(
      struct.originalCollectedDefinition
    );
    assert(collected.variant === Collect.ENode.StructTypeDef);
    const scope = this.sr.cc.scopeNodes.get(collected.lexicalScope);
    assert(scope.variant === Collect.ENode.StructLexicalScope);
    for (const symbolId of scope.symbols) {
      const symbol = this.sr.cc.symbolNodes.get(symbolId);
      if (
        symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        symbol.name === name
      ) {
        return "method";
      }
      if (
        symbol.variant === Collect.ENode.TypeDefSymbol &&
        symbol.name === name
      ) {
        return "type";
      }
    }
    return null;
  }

  private unionVariantName(variant: UnionDispatchVariant): string {
    const typeText = Semantic.serializeTypeUse(this.sr, variant.memberType);
    return variant.label === null
      ? `'${typeText}'`
      : `'${variant.label}' (${typeText})`;
  }

  private listUnionVariants(variants: UnionDispatchVariant[]): string {
    return this.listNames(variants.map((v) => this.unionVariantName(v)));
  }

  private listNames(names: string[]): string {
    if (names.length <= 1) {
      return names.join("");
    }
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }

  // Bind the union a member is accessed across. An lvalue path made of
  // variables, fields, dereferences and constant subscripts is re-read by
  // every branch, so a write or a mutating call reaches the union's own
  // storage. Anything else is evaluated once into a temporary.
  private bindUnionDispatchReceiver(
    unionId: Semantic.ExprId,
    variants: UnionDispatchVariant[],
    sourceloc: SourceLoc
  ): UnionDispatchReceiver {
    return {
      ...this.bindDispatchReceiver(unionId, sourceloc),
      variants: variants,
    };
  }

  // Bind a value a dispatch reads in every branch: a union accessed across,
  // a tuple indexed at run time. As for bindUnionDispatchReceiver.
  private bindDispatchReceiver(
    unionId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): DispatchReceiver {
    const source = this.sr.exprNodes.get(unionId);
    if (this.isStableLvaluePath(unionId)) {
      return {
        prelude: [],
        ref: () => this.cloneStableLvaluePath(unionId),
        isTemporary: source.isTemporary,
        source: source,
        sourceId: unionId,
      };
    }

    const temporary = this.bindTemporary(unionId, sourceloc);
    return {
      prelude: [temporary.statement],
      ref: () => this.sr.b.symbolValue(temporary.symbol, sourceloc)[1],
      isTemporary: true,
      source: source,
      sourceId: unionId,
    };
  }

  // A hidden local holding a value evaluated once, and the statement that
  // binds it; the caller places that statement before every read.
  private bindTemporary(
    valueId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): BoundTemporary {
    const value = this.sr.exprNodes.get(valueId);
    const [tempVariable, tempVariableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: false,
      export: false,
      extern: EExternLanguage.None,
      memberOfStruct: null,
      mutability: EVariableMutability.Default,
      requiresHoisting: false,
      name: makeTempName(),
      sourceloc: sourceloc,
      parentSymbolId: null,
      // Resolved so that the tag checks see a union itself, not an alias.
      type: this.resolveAlias(value.type),
      consumed: false,
      variableContext: EVariableContext.FunctionLocal,
    });
    const statement = this.sr.b.addStatement(this.sr, {
      variant: Semantic.ENode.VariableStatement,
      name: tempVariable.name,
      comptime: false,
      sourceloc: sourceloc,
      value: valueId,
      intrinsicTakeAddrOfValue: false,
      stackrefInit: null,
      variableSymbol: tempVariableId,
    })[1];
    return {
      name: tempVariable.name,
      symbol: tempVariableId,
      statement: statement,
      value: valueId,
    };
  }

  // An lvalue that evaluates without side effects, so re-reading it once
  // per branch is the same as reading it once.
  private isStableLvaluePath(exprId: Semantic.ExprId): boolean {
    const expr = this.sr.exprNodes.get(exprId);
    switch (expr.variant) {
      case Semantic.ENode.SymbolValueExpr:
        return true;
      case Semantic.ENode.MemberAccessExpr:
        return !expr.isTemporary && this.isStableLvaluePath(expr.expr);
      case Semantic.ENode.DereferenceExpr:
        return this.isStableLvaluePath(expr.expr);
      // A checked union cast lowers to an rvalue (see its codegen); only a
      // proven one keeps the path addressable.
      case Semantic.ENode.UnionToValueCastExpr:
        return expr.tagProven === true && this.isStableLvaluePath(expr.expr);
      case Semantic.ENode.ArraySubscriptExpr:
        return (
          this.isStableLvaluePath(expr.expr) &&
          expr.indices.every((i) => {
            const index = this.sr.exprNodes.get(i);
            return (
              index.variant === Semantic.ENode.SymbolValueExpr ||
              index.variant === Semantic.ENode.LiteralExpr
            );
          })
        );
      // A field selected across a union of a stable path (`u.inner` in
      // `u.inner.value`): its branches re-read that path, so it is one too.
      case Semantic.ENode.UnionMemberSelectExpr:
        return (
          !expr.isTemporary &&
          expr.branches.every((b) => this.isStableLvaluePath(b.value))
        );
      default:
        return false;
    }
  }

  // A copy of a stable lvalue path, so that no expression node has two
  // parents.
  private cloneStableLvaluePath(exprId: Semantic.ExprId): Semantic.ExprId {
    const expr = this.sr.exprNodes.get(exprId);
    switch (expr.variant) {
      case Semantic.ENode.SymbolValueExpr:
      case Semantic.ENode.LiteralExpr:
        return this.sr.b.addExpr(this.sr, { ...expr })[1];
      case Semantic.ENode.MemberAccessExpr:
      case Semantic.ENode.DereferenceExpr:
      case Semantic.ENode.UnionToValueCastExpr:
        return this.sr.b.addExpr(this.sr, {
          ...expr,
          expr: this.cloneStableLvaluePath(expr.expr),
        })[1];
      case Semantic.ENode.ArraySubscriptExpr:
        return this.sr.b.addExpr(this.sr, {
          ...expr,
          expr: this.cloneStableLvaluePath(expr.expr),
          indices: expr.indices.map((i) => this.cloneStableLvaluePath(i)),
        })[1];
      case Semantic.ENode.UnionTagCheckExpr:
        return this.sr.b.addExpr(this.sr, {
          ...expr,
          expr: this.cloneStableLvaluePath(expr.expr),
        })[1];
      case Semantic.ENode.UnionMemberSelectExpr:
        return this.sr.b.addExpr(this.sr, {
          ...expr,
          branches: expr.branches.map((b) => ({
            condition:
              b.condition === null
                ? null
                : this.cloneStableLvaluePath(b.condition),
            value: this.cloneStableLvaluePath(b.value),
          })),
        })[1];
      default:
        assert(false, "not a stable lvalue path");
    }
  }

  // The union's value as one of its variants. The dispatch has tested the
  // tag already, so the cast carries no check of its own.
  private unionVariantValue(
    receiver: UnionDispatchReceiver,
    variant: UnionDispatchVariant,
    sourceloc: SourceLoc
  ): Semantic.ExprId {
    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.UnionToValueCastExpr,
      instanceIds: [],
      expr: receiver.ref(),
      tag: variant.tag,
      tagProven: true,
      canBeUnwrappedForLHS: false,
      isTemporary: false,
      sourceloc: sourceloc,
      type: variant.resolvedType,
      flow: Semantic.FlowResult.fallthrough(),
      writes: Semantic.WriteResult.empty(),
    })[1];
  }

  private unionDispatchCondition(
    receiver: UnionDispatchReceiver,
    variant: UnionDispatchVariant
  ): Semantic.ExprId {
    const checkId = this.sr.b.unionTagCheckTypeIs(
      receiver.ref(),
      variant.memberType
    )[1];
    const check = this.sr.exprNodes.get(checkId);
    assert(check.variant === Semantic.ENode.UnionTagCheckExpr);
    check.tagIndices = [variant.tag];
    return checkId;
  }

  // One value per variant, chosen by the tag:
  //
  //   { <prelude>; let r: T;
  //     if (u is V0) { r = values[0]; } else if ... else { r = values[n-1]; }
  //     r }
  //
  // A null value (a variant without the member) stores `none`, and so does
  // a value that produces nothing, after running it. A void T needs no
  // result variable.
  buildUnionDispatch(
    receiver: UnionDispatchReceiver,
    values: (Semantic.ExprId | null)[],
    resultType: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const variants = receiver.variants;
    assert(values.length === variants.length && values.length >= 2);
    const last = variants.length - 1;
    // The last variant needs no test: it is the only one left.
    return this.buildDispatch(
      receiver.prelude,
      [receiver.source],
      variants.slice(0, last).map((v, i) => ({
        condition: this.unionDispatchCondition(receiver, v),
        value: values[i],
      })),
      { kind: "value", value: values[last] },
      resultType,
      sourceloc
    );
  }

  // One value per branch, chosen by the first condition that holds:
  //
  //   { <prelude>; let r: T;
  //     if (c0) { r = v0; } else if ... else { <otherwise> }
  //     r }
  //
  // `otherwise` is either one more value (a union's last variant) or
  // statements that never fall through (a tuple index out of range panics,
  // tupleDispatch). `sources` are the expressions the prelude evaluates once.
  private buildDispatch(
    prelude: Semantic.StatementId[],
    sources: Semantic.Expression[],
    branches: { condition: Semantic.ExprId; value: Semantic.ExprId | null }[],
    otherwise:
      | { kind: "value"; value: Semantic.ExprId | null }
      | { kind: "statements"; statements: Semantic.StatementId[] },
    resultType: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    assert(branches.length >= 1);
    const statements = [...prelude];
    let resultVariableId: Semantic.SymbolId | null = null;
    if (!Conversion.isVoidById(this.sr, resultType)) {
      const [resultVariable, id] = this.sr.b.addSymbol(this.sr, {
        variant: Semantic.ENode.VariableSymbol,
        comptime: false,
        comptimeValue: null,
        concrete: false,
        export: false,
        extern: EExternLanguage.None,
        memberOfStruct: null,
        mutability: EVariableMutability.Default,
        requiresHoisting: false,
        name: makeTempName(),
        sourceloc: sourceloc,
        parentSymbolId: null,
        type: resultType,
        consumed: false,
        variableContext: EVariableContext.FunctionLocal,
      });
      resultVariableId = id;
      statements.push(
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.VariableStatement,
          name: resultVariable.name,
          comptime: false,
          sourceloc: sourceloc,
          value: null,
          intrinsicTakeAddrOfValue: false,
          stackrefInit: null,
          variableSymbol: id,
        })[1]
      );
    }

    const branch = (valueId: Semantic.ExprId | null) => {
      const branchStatements: Semantic.StatementId[] = [];
      let stored: Semantic.ExprId | null = valueId;
      if (
        valueId !== null &&
        (resultVariableId === null ||
          Conversion.isVoidById(this.sr, this.sr.exprNodes.get(valueId).type))
      ) {
        branchStatements.push(this.sr.b.exprStatement(valueId)[1]);
        stored = null;
      }
      if (resultVariableId !== null) {
        branchStatements.push(
          this.sr.b.exprStatement(
            this.sr.b.assignment(
              this.sr.b.symbolValue(resultVariableId, sourceloc)[1],
              EAssignmentOperation.Rebind,
              stored ?? this.sr.b.noneExpr()[1],
              this.currentContext.constraints,
              sourceloc,
              undefined
            )[1]
          )[1]
        );
      }
      return this.sr.b.blockScope(
        branchStatements,
        this.sr.b.noneExpr()[1],
        sourceloc
      )[1];
    };

    const otherwiseBlock =
      otherwise.kind === "value"
        ? branch(otherwise.value)
        : this.sr.b.blockScope(
            otherwise.statements,
            this.sr.b.noneExpr()[1],
            sourceloc
          )[1];
    statements.push(
      this.sr.b.addStatement(this.sr, {
        variant: Semantic.ENode.IfStatement,
        isLetBinding: false,
        condition: branches[0].condition,
        thenBlock: branch(branches[0].value),
        elseIfs: branches.slice(1).map((b) => ({
          condition: b.condition,
          thenBlock: branch(b.value),
        })),
        else: otherwiseBlock,
        sourceloc: sourceloc,
      })[1]
    );

    const flow = Semantic.FlowResult.empty();
    let writes = Semantic.WriteResult.empty();
    for (const source of sources) {
      flow.addExitFlows(source.flow);
      writes = writes.withAll(source.writes);
    }
    const values = branches.map((b) => b.value);
    if (otherwise.kind === "value") {
      values.push(otherwise.value);
    }
    for (const valueId of values) {
      if (valueId === null) {
        flow.add(Semantic.FlowType.Fallthrough);
        continue;
      }
      const value = this.sr.exprNodes.get(valueId);
      flow.addAll(value.flow);
      writes = writes.withAll(value.writes);
    }
    return this.sr.b.blockScopeExpr(
      this.sr.b.blockScope(
        statements,
        resultVariableId === null
          ? this.sr.b.noneExpr()[1]
          : this.sr.b.symbolValue(resultVariableId, sourceloc)[1],
        sourceloc
      )[1],
      flow,
      writes
    );
  }

  // Only ever reached for the DEEP case (rx.reactive<[]T>()) -- see the call
  // site's comment. ShallowReactive<[]T> has no hzstd_reactive_array_t
  // wrapper to operate on and never reaches this function.
  private resolveMemberAccessOnReactiveArray(
    exprId: Semantic.ExprId,
    name: string,
    preUnwrapTypeDef: Semantic.ReactiveDatatypeDef,
    innerArrayType: Semantic.DynamicArrayDatatypeDef,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const expr = this.sr.exprNodes.get(exprId);
    assert(preUnwrapTypeDef.variant === Semantic.ENode.ReactiveDatatype);

    // After type promotion, deep-reactive inner array elements are Reactive<T>.
    const promotedElemTypeId = innerArrayType.datatype;
    const promotedElemTypeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(promotedElemTypeId).type
    );
    assert(promotedElemTypeDef.variant === Semantic.ENode.ReactiveDatatype);
    // User-facing element type (T, not Reactive<T>)
    const userElemTypeId = promotedElemTypeDef.wrappedType;

    const cName = (typeId: Semantic.TypeUseId): string => {
      const m = Semantic.mangleTypeUse(this.sr, typeId);
      return m.wasMangled ? "_H" + m.name : m.name;
    };
    const promotedElemCName = cName(promotedElemTypeId);
    const userElemCName = cName(userElemTypeId);

    const thisExprTypeId = makeTypeUse(
      this.sr,
      this.sr.typeUseNodes.get(expr.type).type,
      EDatatypeMutability.Mut,
      EStorageClass.Ref,
      sourceloc
    )[1];

    const ensureSyntheticMethod = (
      funcname: string,
      paramTypes: { name: string; type: Semantic.TypeUseId }[],
      returnType: Semantic.TypeUseId,
      bodyCode: string
    ): Semantic.SymbolId => {
      if (this.sr.syntheticFunctions.has(funcname)) {
        return this.sr.syntheticFunctions.get(funcname)!;
      }
      const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
        parameters: paramTypes.map((p) => ({ optional: false, type: p.type })),
        returnType: returnType,
        requires: {
          final: true,
          pure: false,
          noreturn: false,
          noreturnIf: null,
        },
        sourceloc: sourceloc,
        vararg: false,
      });
      const [, funcId] = this.sr.b.syntheticFunctionFromCode({
        functionTypeId: functionType,
        parameterNames: paramTypes.map((p) => p.name),
        funcname: funcname,
        bodySourceCode: bodyCode,
        currentScope: this.currentContext.currentScope,
        sourceloc: sourceloc,
        envType: { type: "method", thisExprType: thisExprTypeId },
      });
      this.sr.syntheticFunctions.set(funcname, funcId);
      return funcId;
    };

    const makeCallable = (funcId: Semantic.SymbolId) =>
      this.sr.b.callableExpr(
        funcId,
        { type: "method", thisExprType: thisExprTypeId },
        { type: "method", thisExpr: exprId },
        sourceloc
      );

    const members: Record<
      ReactiveArrayMember,
      () => [Semantic.Expression, Semantic.ExprId]
    > = {
      length: () => {
        return this.sr.b.memberAccessRaw(
          exprId,
          "length",
          this.sr.b.intType(),
          true,
          sourceloc
        );
      },
      push: () => {
        const suffix = Semantic.mangleTypeUse(this.sr, userElemTypeId).name;
        const funcname = `__hz_reactive_array_push_${suffix}`;
        // A notifying mutation runs the effects it triggers under the
        // method's own context (hzstd_reactive_array.h).
        const body = `__c__("HZSTD_REACTIVE_ARRAY_PUSH(*__hz_ctx, this, ${promotedElemCName}, HZSTD_REACTIVE_CELL_CREATE(${promotedElemCName}, ${userElemCName}, element));");`;
        return makeCallable(
          ensureSyntheticMethod(
            funcname,
            [{ name: "element", type: userElemTypeId }],
            this.sr.b.voidType(),
            body
          )
        );
      },
      pop: () => {
        const funcname = `__hz_reactive_array_pop_${
          Semantic.mangleTypeUse(this.sr, promotedElemTypeId).name
        }`;
        const body = `__c__("return HZSTD_REACTIVE_ARRAY_POP(*__hz_ctx, this, ${promotedElemCName});");`;
        return makeCallable(
          ensureSyntheticMethod(funcname, [], promotedElemTypeId, body)
        );
      },
      reserve: () => {
        const funcname = `__hz_reactive_array_reserve_${
          Semantic.mangleTypeUse(this.sr, promotedElemTypeId).name
        }`;
        const body = `__c__("hzstd_dynamic_array_reserve(this->data, (size_t)capacity);");`;
        return makeCallable(
          ensureSyntheticMethod(
            funcname,
            [{ name: "capacity", type: this.sr.b.intType() }],
            this.sr.b.voidType(),
            body
          )
        );
      },
    };
    if (isReactiveArrayMember(name)) {
      return members[name]();
    }

    throw new CompilerError(
      `Reactive dynamic array does not have a member named '${name}'`,
      sourceloc,
      HazeErrorCode.ReactiveDynamicArrayDoesNotHaveMemberNamed
    );
  }

  evalCTFEStringArgument(
    argExprId: Collect.ExprId,
    functionName: string,
    sourceloc: SourceLoc
  ): string {
    const [valueResult] = EvalCTFEOrFail(
      this.sr,
      this.expr(argExprId, undefined)[1],
      sourceloc
    );
    if (
      valueResult.variant !== Semantic.ENode.LiteralExpr ||
      (valueResult.literal.type !== EPrimitive.str &&
        valueResult.literal.type !== EPrimitive.cstr &&
        valueResult.literal.type !== EPrimitive.ccstr)
    ) {
      throw new CompilerError(
        `The ${functionName} function requires a compile-time-evaluable string argument`,
        sourceloc,
        HazeErrorCode.FunctionRequiresCompileTimeEvaluableStringArgument
      );
    }
    return valueResult.literal.value;
  }

  literalValueMatchesTypeDef(
    literalValue: LiteralValue,
    typeDefId: Semantic.TypeDefId
  ): boolean {
    switch (literalValue.type) {
      case EPrimitive.str:
      case EPrimitive.cstr:
      case EPrimitive.ccstr:
        return Conversion.isStr(this.sr, typeDefId);
      case EPrimitive.bool:
        return Conversion.isBoolean(this.sr, typeDefId);
      case EPrimitive.f32:
      case EPrimitive.f64:
      case EPrimitive.real:
        return Conversion.isFloat(this.sr, typeDefId);
      case EPrimitive.i8:
      case EPrimitive.i16:
      case EPrimitive.i32:
      case EPrimitive.i64:
      case EPrimitive.u8:
      case EPrimitive.u16:
      case EPrimitive.u32:
      case EPrimitive.u64:
      case EPrimitive.usize:
      case EPrimitive.int:
        return Conversion.isIntegerById(this.sr, typeDefId);
      default: {
        const typeDef = this.sr.typeDefNodes.get(typeDefId);
        return (
          typeDef.variant === Semantic.ENode.PrimitiveDatatype &&
          typeDef.primitive === literalValue.type
        );
      }
    }
  }

  // Intercepts call-syntax type reflection functions (T.hasAttribute("k"), T.isAttributeOfType<U>("k"),
  // T.getAttribute<U>("k"), T.hasField("name"), their per-field twins T.hasFieldAttribute("name", "k")
  // etc., U.hasVariant<V>()) before generic call resolution runs, since these operate
  // on the type itself (its struct/alias definition) rather than on a callable member.
  // Returns null when the base expression is not a type value, so normal call resolution can proceed
  // (e.g. if a real struct happens to define an instance method with one of these names).
  /**
   * `items.map(f)` for any method the compiler does not implement itself.
   *
   * The call is rewritten to `array.map(items, f)` -- a plain call to a plain
   * standard library function (stdlib/core/src/array.hz) with the receiver as
   * its first argument -- and handed back to callExpr. Everything after the
   * rewrite is the normal path: generic deduction over the element type,
   * overload resolution, argument conversion, and the usual errors.
   *
   * Returns null whenever this is not an array extension call, so ordinary
   * member resolution (a struct field, a builtin, a real method) is untouched.
   * The receiver is only elaborated once a standard library function of that
   * name is known to exist, which keeps the speculative work to calls that are
   * about to be rewritten anyway.
   */
  tryResolveArrayExtensionCall(
    collectedExpr: Collect.MemberAccessExpr,
    callExpr: Collect.ExprCallExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const name = collectedExpr.memberName;
    if (ARRAY_BUILTIN_METHODS.has(name)) {
      return null;
    }

    const extensionId = Semantic.tryFindBuiltinSymbolByName(
      this.sr,
      `array.${name}`,
      collectedExpr.sourceloc
    );
    if (extensionId === null) {
      return null;
    }

    const [object, objectId] = this.expr(collectedExpr.expr, undefined);
    const objectTypeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(object.type)).type
    );
    const receiverGeneric = this.arrayMethodReceiverGenericIndex(extensionId);
    if (objectTypeDef.variant === Semantic.ENode.FixedArrayDatatype) {
      const inPlace = this.tryResolveFixedArrayInPlaceCall(
        collectedExpr,
        callExpr,
        objectId,
        inference
      );
      // A method that takes the array type generically (`sum<A>(items: A)`)
      // or has a fixed-array form (`findIndex<T, N>(items: [N]T, ...)`)
      // takes a fixed array too, by value like any argument: it only reads.
      if (
        inPlace !== null ||
        (receiverGeneric === null &&
          !this.arrayMethodHasFixedArrayForm(extensionId))
      ) {
        return inPlace;
      }
    } else if (objectTypeDef.variant !== Semantic.ENode.DynamicArrayDatatype) {
      return null;
    }

    // The receiver's type is never written at the call: `x.sumAs<u64>()`
    // gives S, and A, the generic the receiver is typed by, is typeof(x).
    // Without written arguments deduction finds the same A by itself.
    let genericArgs = collectedExpr.genericArgs;
    if (receiverGeneric !== null && genericArgs.length > 0) {
      const receiverType = Collect.makeExpr(this.sr.cc, {
        variant: Collect.ENode.TypeOfExpr,
        expr: collectedExpr.expr,
        sourceloc: collectedExpr.sourceloc,
      })[1];
      genericArgs = [
        ...genericArgs.slice(0, receiverGeneric),
        receiverType,
        ...genericArgs.slice(receiverGeneric),
      ];
    }

    const calleeId = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.ExplicitSymbolValueExpr,
      symbol: extensionId,
      genericArgs: genericArgs,
      sourceloc: collectedExpr.sourceloc,
    })[1];
    const [rewritten] = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.ExprCallExpr,
      calledExpr: calleeId,
      arguments: [collectedExpr.expr, ...callExpr.arguments],
      sourceloc: callExpr.sourceloc,
    });
    return this.callExpr(rewritten, inference);
  }

  /**
   * Whether an array method, or one of its overloads, takes a fixed array
   * as its receiver (`fn findIndex<T, N>(items: [N]T, ...)`): overload
   * resolution then picks that form for a fixed array.
   */
  private arrayMethodHasFixedArrayForm(extensionId: Collect.SymbolId): boolean {
    const symbol = this.sr.cc.symbolNodes.get(extensionId);
    const functions =
      symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol
        ? [...symbol.overloads].map((id) => this.sr.cc.symbolNodes.get(id))
        : [symbol];
    return functions.some((fn) => {
      if (fn.variant !== Collect.ENode.FunctionSymbol) {
        return false;
      }
      const receiver = fn.parameters[0];
      return (
        receiver !== undefined &&
        receiver.kind === "normal" &&
        receiver.type !== null &&
        this.sr.cc.exprNodes.get(receiver.type).variant ===
          Collect.ENode.StackArrayTypeDefinitionExpr
      );
    });
  }

  /**
   * The index of the generic parameter an array method's first parameter,
   * the receiver, is typed by (`A` in `fn sumAs<S, A>(items: A)`), or null
   * when the receiver has a concrete shape such as `[]T`, or the name is an
   * overload set.
   */
  private arrayMethodReceiverGenericIndex(
    extensionId: Collect.SymbolId
  ): number | null {
    let symbol = this.sr.cc.symbolNodes.get(extensionId);
    if (
      symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
      symbol.overloads.size === 1
    ) {
      symbol = this.sr.cc.symbolNodes.get([...symbol.overloads][0]);
    }
    if (symbol.variant !== Collect.ENode.FunctionSymbol) {
      return null;
    }
    const receiver = symbol.parameters[0];
    if (!receiver || receiver.kind !== "normal" || receiver.type === null) {
      return null;
    }
    const typeExpr = this.sr.cc.exprNodes.get(receiver.type);
    if (
      typeExpr.variant !== Collect.ENode.SymbolValueExpr ||
      typeExpr.genericArgs.length > 0
    ) {
      return null;
    }
    const index = symbol.generics.findIndex((g) => {
      const generic = this.sr.cc.symbolNodes.get(g);
      return (
        generic.variant === Collect.ENode.GenericTypeParameterSymbol &&
        generic.name === typeExpr.name
      );
    });
    return index === -1 ? null : index;
  }

  /**
   * `a.sort(f)` where `a` is a fixed array.
   *
   * A fixed array is a value, so a standard library function only ever gets
   * a copy of it. A method that changes the array in place has a fixed-array
   * form instead, `array.fixedArray<Name>` (stdlib/core/src/array.hz), that
   * takes the array type and its element type explicitly and returns the
   * changed copy. The call becomes
   *
   *   a = array.fixedArraySort<typeof(a), typeof(a).elementType>(a, f)
   *
   * (`typeof` only reads the type; nothing is evaluated for it). `a` is read
   * and written once each, so it must name the same storage both times
   * without side effects: a stable lvalue path (variables, fields, elements
   * at a variable or constant index). The value of the call is the
   * assignment's, the sorted array, where the dynamic-array form gives void.
   *
   * Returns null when the method has no fixed-array form; the caller then
   * passes the array by value to a method typed by the array type itself
   * (`sum<A>(items: A)`), and leaves anything else to ordinary member
   * resolution.
   */
  private tryResolveFixedArrayInPlaceCall(
    collectedExpr: Collect.MemberAccessExpr,
    callExpr: Collect.ExprCallExpr,
    objectId: Semantic.ExprId,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const name = collectedExpr.memberName;
    const fixedName = `fixedArray${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    const fixedId = Semantic.tryFindBuiltinSymbolByName(
      this.sr,
      `array.${fixedName}`,
      collectedExpr.sourceloc
    );
    if (fixedId === null) {
      return null;
    }
    if (collectedExpr.genericArgs.length > 0) {
      throw new CompilerError(
        `'${name}' on a fixed array takes no generic arguments`,
        collectedExpr.sourceloc,
        HazeErrorCode.FixedArrayInPlaceMethodGenericArguments
      );
    }
    if (!this.isStableLvaluePath(objectId)) {
      throw new CompilerError(
        `'${name}' changes a fixed array in place, so it needs the array's own storage: a variable, a field, or an element at a variable or constant index. Bind anything else to a variable first.`,
        collectedExpr.sourceloc,
        HazeErrorCode.FixedArrayInPlaceMethodNeedsLvalue
      );
    }

    const loc = collectedExpr.sourceloc;
    const arrayType = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.TypeOfExpr,
      expr: collectedExpr.expr,
      sourceloc: loc,
    })[1];
    const elementType = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.MemberAccessExpr,
      expr: Collect.makeExpr(this.sr.cc, {
        variant: Collect.ENode.TypeOfExpr,
        expr: collectedExpr.expr,
        sourceloc: loc,
      })[1],
      memberName: "elementType",
      genericArgs: [],
      sourceloc: loc,
    })[1];
    const calleeId = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.ExplicitSymbolValueExpr,
      symbol: fixedId,
      genericArgs: [arrayType, elementType],
      sourceloc: loc,
    })[1];
    const callId = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.ExprCallExpr,
      calledExpr: calleeId,
      arguments: [collectedExpr.expr, ...callExpr.arguments],
      sourceloc: callExpr.sourceloc,
    })[1];
    const assignmentId = Collect.makeExpr(this.sr.cc, {
      variant: Collect.ENode.ExprAssignmentExpr,
      expr: collectedExpr.expr,
      value: callId,
      operation: EAssignmentOperation.Rebind,
      sourceloc: callExpr.sourceloc,
    })[1];
    return this.expr(assignmentId, inference);
  }

  tryResolveTypeReflectionCall(
    collectedExpr: Collect.MemberAccessExpr,
    callExpr: Collect.ExprCallExpr
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const memberName = collectedExpr.memberName;
    if (!TYPE_REFLECTION_CALLS.has(memberName)) {
      return null;
    }

    const [, baseExprId] = this.expr(collectedExpr.expr, undefined);
    const [expr] = this.normalizeTypeDefValueExpr(
      baseExprId,
      callExpr.sourceloc
    );
    if (expr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
      return null;
    }

    // For field lookup, resolve through aliases to get the actual struct members.
    // For annotation lookup, check the immediate type def (before alias resolution)
    // so that annotations on a type alias (e.g. [[json.discriminator="kind"]] type C = A|B)
    // are found on C itself, not on the resolved union type which has no annotations.
    const resolvedTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(expr.type)
    );
    const resolvedTypeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);

    const unresolvedTypeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(expr.type).type
    );

    if (memberName === "hasField") {
      this.assertParameterN(callExpr, 1, "hasField");
      const fieldName = this.evalCTFEStringArgument(
        callExpr.arguments[0],
        "hasField",
        callExpr.sourceloc
      );
      const hasField =
        resolvedTypeDef.variant === Semantic.ENode.StructDatatype &&
        resolvedTypeDef.members.some((memberId) => {
          const member = this.sr.symbolNodes.get(memberId);
          return (
            member.variant === Semantic.ENode.VariableSymbol &&
            member.name === fieldName
          );
        });
      return this.sr.b.literal(hasField, callExpr.sourceloc);
    }

    // Whether a union has V among its members (`U.hasVariant<none>()`): the
    // existential that `for comptime V in U.variants` cannot express, since an
    // unrolled loop has nowhere to accumulate an answer. False for anything
    // that is not a union, so it can sit on the right of a comptime `&&`
    // (which elaborates both sides) behind a category check.
    if (memberName === "hasVariant") {
      this.assertParameterN(callExpr, 0, memberName);
      if (collectedExpr.genericArgs.length !== 1) {
        throw new CompilerError(
          `The ${memberName} function requires exactly one type parameter`,
          callExpr.sourceloc,
          HazeErrorCode.FunctionRequiresExactlyOneTypeParameter
        );
      }
      const variantExpr = this.sr.exprNodes.get(
        this.expressionAsGenericArg(collectedExpr.genericArgs[0])
      );
      const variantTypeDef = this.sr.typeUseNodes.get(
        this.resolveAlias(variantExpr.type)
      ).type;
      const hasVariant =
        resolvedTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype &&
        resolvedTypeDef.members.some(
          (m) =>
            this.sr.typeUseNodes.get(this.resolveAlias(m)).type ===
            variantTypeDef
        );
      return this.sr.b.literal(hasVariant, callExpr.sourceloc);
    }

    // A field's declared default (`count: int = 3`): whether there is one,
    // and the value itself -- the very expression a struct literal that
    // omits the field is filled with (see makeStructLiteral), so anything
    // built from it (json.parse filling an absent key) agrees with a literal
    // by construction.
    if (memberName === "hasFieldDefault" || memberName === "fieldDefault") {
      this.assertParameterN(callExpr, 1, memberName);
      const fieldName = this.evalCTFEStringArgument(
        callExpr.arguments[0],
        memberName,
        callExpr.sourceloc
      );
      const fieldDefault =
        resolvedTypeDef.variant === Semantic.ENode.StructDatatype
          ? resolvedTypeDef.memberDefaultValues.find(
              (d) => d.memberName === fieldName
            )
          : undefined;
      if (memberName === "hasFieldDefault") {
        return this.sr.b.literal(
          fieldDefault !== undefined,
          callExpr.sourceloc
        );
      }
      if (fieldDefault === undefined) {
        throw new CompilerError(
          `Field '${fieldName}' of '${Semantic.serializeTypeUse(this.sr, expr.type)}' has no default value`,
          callExpr.sourceloc,
          HazeErrorCode.FieldHasNoDefaultValue
        );
      }
      return [this.sr.exprNodes.get(fieldDefault.value), fieldDefault.value];
    }

    // The same three questions are asked of the type itself
    // (`T.hasAttribute("k")`) or of one of its fields
    // (`T.hasFieldAttribute("cache", "json.ignore")`), which takes the
    // field's name as an extra first argument. A field's annotations are
    // found through aliases, like every other field lookup above.
    const fieldName =
      memberName === "hasFieldAttribute" ||
      memberName === "isFieldAttributeOfType" ||
      memberName === "getFieldAttribute"
        ? this.evalFieldAttributeFieldName(callExpr, memberName)
        : null;

    let annotations: ASTMetaAnnotationItem[];
    let annotatedStruct: Semantic.StructDatatypeDef | null = null;
    if (fieldName !== null) {
      annotatedStruct = this.fieldReflectionStruct(resolvedTypeDef);
      annotations =
        annotatedStruct?.memberAnnotations.find(
          (m) => m.memberName === fieldName
        )?.annotations ?? [];
    } else {
      this.assertParameterN(callExpr, 1, memberName);
      annotations =
        unresolvedTypeDef.variant === Semantic.ENode.StructDatatype ||
        unresolvedTypeDef.variant === Semantic.ENode.TypeAliasDatatype
          ? unresolvedTypeDef.annotations
          : [];
    }

    const key = this.evalCTFEStringArgument(
      callExpr.arguments[fieldName === null ? 0 : 1],
      memberName,
      callExpr.sourceloc
    );
    const found = annotations.find((a) => a.key === key);
    const annotatedName =
      fieldName === null
        ? `type ${Semantic.serializeTypeUse(this.sr, expr.type)}`
        : `field '${fieldName}' of type ${Semantic.serializeTypeUse(this.sr, expr.type)}`;

    if (memberName === "hasAttribute" || memberName === "hasFieldAttribute") {
      return this.sr.b.literal(found !== undefined, callExpr.sourceloc);
    }

    if (collectedExpr.genericArgs.length !== 1) {
      throw new CompilerError(
        `The ${memberName} function requires exactly one type parameter`,
        callExpr.sourceloc,
        HazeErrorCode.FunctionRequiresExactlyOneTypeParameter
      );
    }
    const genericSemanticExprId = this.expressionAsGenericArg(
      collectedExpr.genericArgs[0]
    );
    const genericExpr = this.sr.exprNodes.get(genericSemanticExprId);
    const genericTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(genericExpr.type)
    );

    if (
      memberName === "isAttributeOfType" ||
      memberName === "isFieldAttributeOfType"
    ) {
      const matches =
        found !== undefined &&
        found.value !== null &&
        this.literalValueMatchesTypeDef(found.value, genericTypeUse.type);
      return this.sr.b.literal(matches, callExpr.sourceloc);
    }

    // getAttribute / getFieldAttribute
    if (found === undefined) {
      if (fieldName === null) {
        throw new CompilerError(
          `Type ${Semantic.serializeTypeUse(this.sr, expr.type)} does not have an attribute named '${key}'`,
          callExpr.sourceloc,
          HazeErrorCode.TypeDoesNotHaveAttributeNamed
        );
      }
      const fieldExists =
        annotatedStruct?.members.some((memberId) => {
          const member = this.sr.symbolNodes.get(memberId);
          return (
            member.variant === Semantic.ENode.VariableSymbol &&
            member.name === fieldName
          );
        }) ?? false;
      if (!fieldExists) {
        throw new CompilerError(
          `Struct '${Semantic.serializeTypeUse(this.sr, expr.type)}' does not have a field named '${fieldName}'`,
          callExpr.sourceloc,
          HazeErrorCode.StructDoesNotHaveFieldNamed
        );
      }
      throw new CompilerError(
        `Field '${fieldName}' of type ${Semantic.serializeTypeUse(this.sr, expr.type)} does not have an attribute named '${key}'`,
        callExpr.sourceloc,
        HazeErrorCode.FieldDoesNotHaveAttributeNamed
      );
    }
    if (found.value === null) {
      return this.sr.b.literalValue(
        { type: EPrimitive.none },
        callExpr.sourceloc
      );
    }
    if (!this.literalValueMatchesTypeDef(found.value, genericTypeUse.type)) {
      throw new CompilerError(
        `Attribute '${key}' on ${annotatedName} has a value that is not of type '${Semantic.serializeTypeUse(this.sr, genericExpr.type)}'`,
        callExpr.sourceloc,
        HazeErrorCode.AttributeTypeHasValueThatNotType
      );
    }
    return this.sr.b.literalValue(found.value, callExpr.sourceloc);
  }

  /** The field-name argument of `T.hasFieldAttribute("field", "key")` and friends. */
  private evalFieldAttributeFieldName(
    callExpr: Collect.ExprCallExpr,
    functionName: string
  ): string {
    this.assertParameterN(callExpr, 2, functionName);
    return this.evalCTFEStringArgument(
      callExpr.arguments[0],
      functionName,
      callExpr.sourceloc
    );
  }

  /**
   * The struct whose fields `T.hasFieldAttribute` and friends describe: the
   * (alias-resolved) struct itself, or for a Deep<T> the reactive clone it
   * stands for. The clone matters because a reactive struct is serialized
   * through it -- json.stringify(cache.data) walks the fields of a Deep<T> --
   * and it carries the original's member annotations. null for a type that
   * has no fields to ask about.
   */
  private fieldReflectionStruct(
    typeDef: Semantic.TypeDef
  ): Semantic.StructDatatypeDef | null {
    if (typeDef.variant === Semantic.ENode.DeepDatatype) {
      const cloned = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(typeDef.clonedType).type
      );
      return cloned.variant === Semantic.ENode.StructDatatype ? cloned : null;
    }
    return typeDef.variant === Semantic.ENode.StructDatatype ? typeDef : null;
  }

  makeArrayLiteral(
    arrayTypeUseId: Semantic.TypeUseId,
    elements: Collect.AggregateLiteralElement[],
    allocator: Semantic.ExprId | null,
    sourceloc: SourceLoc,
    _inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    // Through the alias, not around it: an array literal is just as valid
    // against `type Row = []int` (or against a NoInfer<[]T> parameter) as it is
    // against the array type spelled out, and without this the alias reaches
    // the assert below and takes the compiler down.
    arrayTypeUseId = this.resolveAlias(arrayTypeUseId);
    const arrayUse = this.sr.typeUseNodes.get(arrayTypeUseId);
    const array = this.sr.typeDefNodes.get(arrayUse.type);
    assert(
      array.variant === Semantic.ENode.FixedArrayDatatype ||
        array.variant === Semantic.ENode.DynamicArrayDatatype
    );

    const values: Semantic.ExprId[] = [];
    for (const m of elements) {
      if (m.key) {
        throw new CompilerError(
          `An array literal requires all elements to be plain values and not 'key: value'-pairs.`,
          sourceloc,
          HazeErrorCode.ArrayLiteralRequiresAllElementsBePlainValues
        );
      }

      const exprId = Conversion.MakeConversionOrThrow(
        this.sr,
        this.expr(m.value, {
          gonnaInstantiateStructWithType: array.datatype,
        })[1],
        array.datatype,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Implicit,
        false
      );

      values.push(exprId);
    }

    if (
      array.variant === Semantic.ENode.FixedArrayDatatype &&
      BigInt(array.length) !== BigInt(values.length)
    ) {
      throw new CompilerError(
        `Array datatype requires ${array.length} elements, but ${values.length} are given`,
        sourceloc,
        HazeErrorCode.ArrayDatatypeRequiresElementsButAreGiven
      );
    }

    let mutability = arrayUse.mutability;
    if (mutability === EDatatypeMutability.Default) {
      mutability = EDatatypeMutability.Mut;
    }

    return this.sr.b.arrayLiteral(
      makeTypeUse(
        this.sr,
        arrayUse.type,
        mutability,
        arrayUse.storage,
        sourceloc
      )[1],
      values,
      this.inFunction,
      allocator,
      sourceloc
    );
  }

  makeStructLiteral(
    typeUseId: Semantic.TypeUseId,
    elements: readonly Semantic.ResolvedLiteralElement[],
    allocator: Semantic.ExprId | null,
    sourceloc: SourceLoc,
    inference: Semantic.Inference
  ): [Semantic.StructLiteralExpr, Semantic.ExprId] {
    const structUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(typeUseId)
    );
    const struct = this.sr.typeDefNodes.get(structUse.type);
    assert(struct.variant === Semantic.ENode.StructDatatype);

    if (struct.opaque) {
      const originalSymbol = this.sr.cc.typeDefNodes.get(
        struct.originalCollectedDefinition
      );
      assert(originalSymbol.variant === Collect.ENode.StructTypeDef);

      let scopeId = this.currentContext.currentScope;
      let correctStruct = false;
      while (true) {
        const scope = this.sr.cc.scopeNodes.get(scopeId);
        if (
          scope.variant !== Collect.ENode.BlockScope &&
          scope.variant !== Collect.ENode.FunctionScope &&
          scope.variant !== Collect.ENode.StructLexicalScope
        ) {
          break;
        }

        if (scope.owningSymbol === originalSymbol.collectedTypeDefSymbol) {
          correctStruct = true;
          break;
        }
        scopeId = scope.parentScope;
      }

      if (!correctStruct) {
        throw new CompilerError(
          `Struct '${Semantic.serializeTypeDef(
            this.sr,
            structUse.type
          )}' is marked as 'opaque' and therefore no struct literals are allowed outside of its own definition. Did you mean to call a constructor instead?`,
          sourceloc,
          HazeErrorCode.StructMarkedAsOpaqueAndThereforeNoStruct
        );
      }
    }

    let remainingMembers = struct.members.map((mId) => {
      const m = this.sr.symbolNodes.get(mId);
      assert(m.variant === Semantic.ENode.VariableSymbol);
      return m.name;
    });
    const assignedMembers: string[] = [];
    const assign: {
      name: string;
      value: Semantic.ExprId;
    }[] = [];
    for (const m of elements) {
      if (!m.key) {
        throw new CompilerError(
          `A struct literal requires all elements to be 'key: value'-pairs. Direct symbols and spreading objects is not implemented yet.`,
          sourceloc,
          HazeErrorCode.StructLiteralRequiresAllElementsBeKeyValue
        );
      }

      const variableId = struct.members.find((mmId) => {
        const mm = this.sr.symbolNodes.get(mmId);
        assert(mm.variant === Semantic.ENode.VariableSymbol);
        return mm.name === m.key;
      });

      if (!variableId) {
        // A member a SPREAD contributed that this target does not have is
        // dropped, not an error (§6.3): `let p: Vec2 = { ...bigThing }` takes
        // x and y. Dropping costs nothing because the result is always copied
        // into a known layout. A member the programmer WROTE stays an error --
        // they named something that does not exist.
        if (!m.written) {
          continue;
        }
        const options = struct.members.map((mmId) => {
          const mm = this.sr.symbolNodes.get(mmId);
          assert(mm.variant === Semantic.ENode.VariableSymbol);
          return mm.name;
        });
        const closest = findClosestByLevenshtein(m.key, options);
        const didYouMean =
          closest !== -1 ? ` Did you mean '${options[closest]}'?` : "";
        throw new CompilerError(
          `${Semantic.serializeTypeDef(this.sr, structUse.type)} does not have a member named '${
            m.key
          }'.${didYouMean}`,
          sourceloc,
          HazeErrorCode.DoesNotHaveMemberNamed
        );
      }
      const variable = this.sr.symbolNodes.get(variableId);
      assert(variable.variant === Semantic.ENode.VariableSymbol);

      // A member cannot be assigned twice HERE any more, because §6.1's
      // resolution collapsed repeats before this point: last write wins, and
      // the discarded one produced the §6.2 warning. Reaching this with a
      // duplicate would be an internal error.
      assert(
        !assignedMembers.includes(m.key),
        `member '${m.key}' survived resolution twice`
      );

      // A written member elaborates against the member's own type, so an
      // untyped nested literal still infers. A spread-contributed one is
      // already elaborated -- it is a member access on the spread source.
      const eId =
        m.value.kind === "semantic"
          ? m.value.id
          : this.expr(m.value.id, {
              gonnaInstantiateStructWithType: variable.type || undefined,
            })[1];

      assert(variable.type);
      const convertedExprId = Conversion.MakeConversionOrThrow(
        this.sr,
        eId,
        variable.type,
        this.currentContext.constraints,
        m.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );

      remainingMembers = remainingMembers.filter((mm) => mm !== m.key);
      assign.push({
        value: convertedExprId,
        name: m.key,
      });
      assignedMembers.push(m.key);
    }

    for (const m of remainingMembers) {
      const defaultValue = struct.memberDefaultValues.find(
        (v) => v.memberName === m
      );
      if (defaultValue) {
        remainingMembers = remainingMembers.filter((mm) => mm !== m);
        assign.push({
          name: m,
          value: defaultValue.value,
        });
        assignedMembers.push(m);
      }
    }

    assertCompilerError(
      remainingMembers.length === 0,
      `Members ${remainingMembers.join(", ")} were not assigned and no default value is known`,
      sourceloc,
      HazeErrorCode.MembersWereNotAssignedAndNoDefaultValue
    );

    let mutability = structUse.mutability;
    if (mutability === EDatatypeMutability.Default) {
      mutability = EDatatypeMutability.Mut;
    }

    return this.sr.b.structLiteral(
      makeTypeUse(
        this.sr,
        structUse.type,
        mutability,
        structUse.storage,
        sourceloc
      )[1],
      assign,
      this.inFunction,
      allocator,
      sourceloc
    );
  }

  isSourceLocationExprId(exprId: Semantic.ExprId): boolean {
    let id = exprId;
    for (;;) {
      const expr = this.sr.exprNodes.get(id);
      if (expr.variant === Semantic.ENode.ExplicitCastExpr) {
        id = expr.expr;
      } else if (expr.variant === Semantic.ENode.StructLiteralExpr) {
        return this.isSourceLocationTypeDef(expr.type);
      } else {
        return false;
      }
    }
  }

  isSourceLocationTypeDef(typeUseId: Semantic.TypeUseId): boolean {
    const resolvedTypeUse = this.sr.typeUseNodes.get(
      this.resolveAlias(typeUseId)
    );
    const typeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);
    return (
      typeDef.variant === Semantic.ENode.StructDatatype &&
      typeDef.name === "hzstd_source_location_t"
    );
  }

  synthesizeSourceLocationLiteral(
    typeUseId: Semantic.TypeUseId,
    site: SourceLoc
  ): [Semantic.StructLiteralExpr, Semantic.ExprId] {
    // As the binary states it: without debug info, no absolute path of the
    // machine that built it (see OutputPaths).
    const sourceFile = site?.filename ?? "";
    const filename = this.sr.moduleCompiler.settings.debugInfo ? sourceFile : mapOutputPath(sourceFile);
    const line = site?.start?.line ?? 0;
    const column = site ? site.start.column + 1 : 0;

    assert(
      !(filename !== "" && line === 0),
      "synthesizeSourceLocationLiteral: filename present but line is 0"
    );
    assert(
      !(line !== 0 && column === 0),
      "synthesizeSourceLocationLiteral: line present but column is 0"
    );

    const [, filenameId] = this.sr.b.literal(filename, site);
    const [, lineId] = this.sr.b.literal(BigInt(line), site);
    const [, columnId] = this.sr.b.literal(BigInt(column), site);

    const resolvedTypeUse = this.sr.typeUseNodes.get(
      this.resolveAlias(typeUseId)
    );
    const structTypeDefId = resolvedTypeUse.type;

    const mutTypeUseId = makeTypeUse(
      this.sr,
      structTypeDefId,
      EDatatypeMutability.Mut,
      EStorageClass.Value,
      site
    )[1];

    return this.sr.b.structLiteral(
      mutTypeUseId,
      [
        { name: "_filename", value: filenameId },
        { name: "_line", value: lineId },
        { name: "_column", value: columnId },
      ],
      this.inFunction,
      null,
      site
    );
  }

  ensureMetaFieldStructType(sourceloc: SourceLoc): Semantic.TypeUseId {
    if (this.metaFieldStructTypeId !== null) {
      return makeTypeUse(
        this.sr,
        this.metaFieldStructTypeId,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1];
    }

    const [metaFieldStruct, metaFieldStructId] =
      this.sr.b.addType<Semantic.StructDatatypeDef>(this.sr, {
        variant: Semantic.ENode.StructDatatype,
        anonymous: false,
        name: "hzstd_meta_field_t",
        noemit: true,
        generics: [],
        opaque: false,
        plain: true,
        reactiveClone: false,
        // Was a non-inline (reference) struct before the value-default flip; keep it.
        refByDefault: true,
        nocopy: false,
        export: false,
        extern: EExternLanguage.Extern_C,
        members: [],
        membersBuilt: true,
        membersFinalized: true,
        memberDefaultValues: [],
        memberAnnotations: [],
        methods: [],
        methodsInProgress: false,
        methodsFinalized: true,
        nestedStructs: [],
        parentSymbolId: null,
        sourceloc: sourceloc,
        concrete: true,
        originalCollectedDefinition: -1 as Collect.TypeDefId,
        originalCollectedSymbol: -1 as Collect.SymbolId,
        annotations: [],
      });

    const [_, nameMemberId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: true,
      export: false,
      extern: EExternLanguage.None,
      requiresHoisting: false,
      memberOfStruct: metaFieldStructId,
      mutability: EVariableMutability.Const,
      name: "name",
      parentSymbolId: null,
      sourceloc: sourceloc,
      type: this.sr.b.strType(),
      variableContext: EVariableContext.MemberOfStruct,
    } satisfies Semantic.VariableSymbol);
    metaFieldStruct.members.push(nameMemberId);

    this.metaFieldStructTypeId = metaFieldStructId;
    return makeTypeUse(
      this.sr,
      metaFieldStructId,
      EDatatypeMutability.Const,
      EStorageClass.Value,
      sourceloc
    )[1];
  }

  ensureMetaTypeValueType(sourceloc: SourceLoc): Semantic.TypeUseId {
    if (this.metaTypeValueStructTypeId !== null) {
      return makeTypeUse(
        this.sr,
        this.metaTypeValueStructTypeId,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1];
    }
    const [_, structId] = this.sr.b.addType<Semantic.StructDatatypeDef>(
      this.sr,
      {
        variant: Semantic.ENode.StructDatatype,
        anonymous: false,
        name: "hzstd_meta_type_t",
        noemit: true,
        generics: [],
        opaque: false,
        plain: true,
        reactiveClone: false,
        // Was a non-inline (reference) struct before the value-default flip; keep it.
        refByDefault: true,
        nocopy: false,
        export: false,
        extern: EExternLanguage.Extern_C,
        members: [],
        membersBuilt: true,
        membersFinalized: true,
        memberDefaultValues: [],
        memberAnnotations: [],
        methods: [],
        methodsInProgress: false,
        methodsFinalized: true,
        nestedStructs: [],
        parentSymbolId: null,
        sourceloc: sourceloc,
        concrete: true,
        originalCollectedDefinition: -1 as Collect.TypeDefId,
        originalCollectedSymbol: -1 as Collect.SymbolId,
        annotations: [],
      }
    );
    this.metaTypeValueStructTypeId = structId;
    return makeTypeUse(
      this.sr,
      structId,
      EDatatypeMutability.Const,
      EStorageClass.Value,
      sourceloc
    )[1];
  }

  ensureMetaTaggedMemberStructType(sourceloc: SourceLoc): Semantic.TypeUseId {
    if (this.metaTaggedMemberStructTypeId !== null) {
      return makeTypeUse(
        this.sr,
        this.metaTaggedMemberStructTypeId,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1];
    }
    const [metaTaggedMemberStruct, structId] =
      this.sr.b.addType<Semantic.StructDatatypeDef>(this.sr, {
        variant: Semantic.ENode.StructDatatype,
        anonymous: false,
        name: "hzstd_meta_tagged_member_t",
        noemit: true,
        generics: [],
        opaque: false,
        plain: true,
        reactiveClone: false,
        // Was a non-inline (reference) struct before the value-default flip; keep it.
        refByDefault: true,
        nocopy: false,
        export: false,
        extern: EExternLanguage.Extern_C,
        members: [],
        membersBuilt: true,
        membersFinalized: true,
        memberDefaultValues: [],
        memberAnnotations: [],
        methods: [],
        methodsInProgress: false,
        methodsFinalized: true,
        nestedStructs: [],
        parentSymbolId: null,
        sourceloc: sourceloc,
        concrete: true,
        originalCollectedDefinition: -1 as Collect.TypeDefId,
        originalCollectedSymbol: -1 as Collect.SymbolId,
        annotations: [],
      });

    const [_tag, tagMemberId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: true,
      export: false,
      extern: EExternLanguage.None,
      requiresHoisting: false,
      memberOfStruct: structId,
      mutability: EVariableMutability.Const,
      name: "tag",
      parentSymbolId: null,
      sourceloc: sourceloc,
      type: this.sr.b.strType(),
      variableContext: EVariableContext.MemberOfStruct,
    } satisfies Semantic.VariableSymbol);
    metaTaggedMemberStruct.members.push(tagMemberId);

    const typeFieldType = this.ensureMetaTypeValueType(sourceloc);
    const [_type, typeMemberId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: true,
      export: false,
      extern: EExternLanguage.None,
      requiresHoisting: false,
      memberOfStruct: structId,
      mutability: EVariableMutability.Const,
      name: "type",
      parentSymbolId: null,
      sourceloc: sourceloc,
      type: typeFieldType,
      variableContext: EVariableContext.MemberOfStruct,
    } satisfies Semantic.VariableSymbol);
    metaTaggedMemberStruct.members.push(typeMemberId);

    this.metaTaggedMemberStructTypeId = structId;
    return makeTypeUse(
      this.sr,
      structId,
      EDatatypeMutability.Const,
      EStorageClass.Value,
      sourceloc
    )[1];
  }

  ensureMetaTypeCategoryEnumType(sourceloc: SourceLoc): Semantic.TypeDefId {
    if (this.metaTypeCategoryEnumTypeId !== null) {
      return this.metaTypeCategoryEnumTypeId;
    }

    const typeCategorySymbolId = Semantic.findBuiltinSymbolByName(
      this.sr,
      "meta.TypeCategory",
      sourceloc
    );
    const typeCategorySymbol = this.sr.cc.symbolNodes.get(typeCategorySymbolId);
    assert(typeCategorySymbol.variant === Collect.ENode.TypeDefSymbol);

    const typeCategoryDef = this.sr.cc.typeDefNodes.get(
      typeCategorySymbol.typeDef
    );
    assert(typeCategoryDef.variant === Collect.ENode.EnumTypeDef);

    const typeCategoryEnumTypeId = this.elaborateEnum(
      typeCategorySymbol.typeDef
    );
    this.metaTypeCategoryEnumTypeId = typeCategoryEnumTypeId;
    return typeCategoryEnumTypeId;
  }

  getDatatypeCategoryName(typeDef: Semantic.TypeDef): string {
    switch (typeDef.variant) {
      case Semantic.ENode.NamespaceDatatype:
        return "Namespace";

      case Semantic.ENode.StructDatatype:
        return "Struct";

      case Semantic.ENode.EnumDatatype:
        return "Enum";

      case Semantic.ENode.PrimitiveDatatype:
        return "Primitive";

      case Semantic.ENode.FunctionDatatype:
      case Semantic.ENode.DeferredFunctionDatatype:
        return "Function";

      case Semantic.ENode.CallableDatatype:
        return "Callable";

      case Semantic.ENode.FixedArrayDatatype:
        return "Array";

      case Semantic.ENode.TupleDatatype:
        return "Tuple";

      case Semantic.ENode.DynamicArrayDatatype:
        return "DynamicArray";

      case Semantic.ENode.SliceDatatype:
        return "Slice";

      case Semantic.ENode.UntaggedUnionDatatype:
      case Semantic.ENode.UnionTagRefDatatype:
        return "Union";

      case Semantic.ENode.TaggedUnionDatatype:
        return "TaggedUnion";

      case Semantic.ENode.ReactiveDatatype:
        return "Reactive";

      case Semantic.ENode.ShallowReactiveDatatype:
        return "ShallowReactive";

      case Semantic.ENode.ComputedDatatype:
        return "Computed";

      case Semantic.ENode.DeepDatatype:
        return "Deep";

      case Semantic.ENode.GenericParameterDatatype:
        return "Generic";

      case Semantic.ENode.LiteralDatatype:
        return "Literal";

      case Semantic.ENode.ParameterPackDatatype:
        return "ParameterPack";

      default:
        assert(false);
        throw new Error();
    }
  }

  /**
   * The compile-time members of a type value (`T.prettyName`, `T.fields`),
   * by name: the member table both member access (resolveMemberAccess) and
   * completion read. A name can have one entry per kind of type it exists on
   * (`length`: fixed arrays, parameter packs); dispatch takes the first
   * entry that applies, and a type a name does not apply to looks the name
   * up in its own members instead.
   */
  typeValueMemberTable(): ReadonlyMap<string, readonly TypeValueMember[]> {
    if (this.typeValueMembers !== null) {
      return this.typeValueMembers;
    }
    const entries: TypeValueMember[] = [
      {
        name: "prettyName",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          Semantic.serializeTypeUse(this.sr, expr.type),
          sourceloc
        );
        },
      },
      {
        name: "mangledName",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const name = Semantic.mangleTypeUse(this.sr, expr.type);
        return this.sr.b.literal(
          name.wasMangled ? "_H" + name.name : name.name,
          sourceloc
        );
        },
      },
      {
        name: "fingerprint",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const fingerprint = computeTypeUseFingerprint(this.sr, expr.type);
        return this.sr.b.literalValue(
          {
            type: EPrimitive.int,
            unit: null,
            value: fingerprintToHazeInt(fingerprint),
          },
          sourceloc
        );
        },
      },
      {
        name: "category",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const typeCategoryEnumTypeId =
          this.ensureMetaTypeCategoryEnumType(sourceloc);
        return this.sr.b.literalValue(
          {
            type: "enum",
            enumType: typeCategoryEnumTypeId,
            valueName: this.getDatatypeCategoryName(resolvedTypeDef),
          },
          sourceloc
        );
        },
      },
      {
        name: "baseType",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        // For literal types, unwrap to their value type first
        let innerTypeDefId = resolvedTypeUse.type;
        if (resolvedTypeDef.variant === Semantic.ENode.LiteralDatatype) {
          const innerTypeUse = this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(resolvedTypeDef.type)
          );
          innerTypeDefId = innerTypeUse.type;
        }
        const innerTypeDef = this.sr.typeDefNodes.get(innerTypeDefId);
        const defaultMutability =
          innerTypeDef.variant === Semantic.ENode.PrimitiveDatatype
            ? EDatatypeMutability.Const
            : EDatatypeMutability.Default;
        // Strip all modifiers: default mutability, no inline
        const baseTypeUseId = makeTypeUse(
          this.sr,
          innerTypeDefId,
          defaultMutability,
          EStorageClass.Value,
          sourceloc
        )[1];
        return this.sr.b.datatypeUseAsValue(baseTypeUseId, sourceloc);
        },
      },
      {
        name: "isConst",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          resolvedTypeUse.mutability === EDatatypeMutability.Const,
          sourceloc
        );
        },
      },
      {
        name: "isMut",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          resolvedTypeUse.mutability === EDatatypeMutability.Mut,
          sourceloc
        );
        },
      },
      {
        name: "isRef",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          resolvedTypeUse.storage === EStorageClass.Ref,
          sourceloc
        );
        },
      },
      {
        name: "isStackref",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          resolvedTypeUse.storage === EStorageClass.Stackref,
          sourceloc
        );
        },
      },
      {
        name: "isValue",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        return this.sr.b.literal(
          resolvedTypeUse.storage === EStorageClass.Value,
          sourceloc
        );
        },
      },
      {
        name: "withoutConst",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const newMutability =
          resolvedTypeUse.mutability === EDatatypeMutability.Const
            ? EDatatypeMutability.Default
            : resolvedTypeUse.mutability;
        const newTypeUseId = makeTypeUse(
          this.sr,
          resolvedTypeUse.type,
          newMutability,
          resolvedTypeUse.storage,
          sourceloc
        )[1];
        return this.sr.b.datatypeUseAsValue(newTypeUseId, sourceloc);
        },
      },
      {
        name: "withoutMut",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const newMutability =
          resolvedTypeUse.mutability === EDatatypeMutability.Mut
            ? EDatatypeMutability.Default
            : resolvedTypeUse.mutability;
        const newTypeUseId = makeTypeUse(
          this.sr,
          resolvedTypeUse.type,
          newMutability,
          resolvedTypeUse.storage,
          sourceloc
        )[1];
        return this.sr.b.datatypeUseAsValue(newTypeUseId, sourceloc);
        },
      },
      {
        name: "valueType",
        appliesTo: () => true,
        listedOn: (def) => def.variant === Semantic.ENode.StructDatatype,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        // The value form of a struct type, through any alias/modifier chain
        // (`type Bar = mut ref Foo; Bar.valueType == Foo`). Only exists on
        // struct types. Note this bypasses a `ref struct`'s always-ref default
        // deliberately: it is the one sanctioned way to name such a value
        // (compiler-internal uses like building a Deep<T> in place).
        if (resolvedTypeDef.variant !== Semantic.ENode.StructDatatype) {
          throw new CompilerError(
            `'.valueType' only exists on struct types, but '${Semantic.serializeTypeUse(this.sr, expr.type)}' is not a struct`,
            sourceloc,
            HazeErrorCode.ValueTypeOnNonStruct
          );
        }
        const newTypeUseId = this.sr.b.addTypeInstance<Semantic.TypeUse>(
          this.sr,
          {
            type: resolvedTypeUse.type,
            mutability: EDatatypeMutability.Default,
            storage: EStorageClass.Value,
            sourceloc: sourceloc,
          }
        )[1];
        return this.sr.b.datatypeUseAsValue(newTypeUseId, sourceloc);
        },
      },
      {
        name: "isNoDiscard",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        const isNoDiscard =
          resolvedTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
            ? resolvedTypeDef.nodiscard
            : false;
        return this.sr.b.literal(isNoDiscard, sourceloc);
        },
      },
      {
        name: "withoutNoDiscard",
        appliesTo: () => true,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
        if (
          resolvedTypeDef.variant === Semantic.ENode.TaggedUnionDatatype &&
          resolvedTypeDef.nodiscard
        ) {
          // Get or create the same tagged union without the nodiscard flag
          const nonNodiscardTypeUseId = this.sr.b.taggedUnionTypeUse(
            resolvedTypeDef.members,
            false,
            sourceloc
          );
          const nonNodiscardTypeDefId = this.sr.typeUseNodes.get(
            nonNodiscardTypeUseId
          ).type;
          const newTypeUseId = makeTypeUse(
            this.sr,
            nonNodiscardTypeDefId,
            resolvedTypeUse.mutability,
            resolvedTypeUse.storage,
            sourceloc
          )[1];
          return this.sr.b.datatypeUseAsValue(newTypeUseId, sourceloc);
        }
        // Not nodiscard: return the resolved type unchanged
        return this.sr.b.datatypeUseAsValue(
          this.sr.e.resolveAlias(expr.type),
          sourceloc
        );
        },
      },
      {
        name: "elementType",
        appliesTo: (def) =>
          (def.variant === Semantic.ENode.DynamicArrayDatatype || def.variant === Semantic.ENode.FixedArrayDatatype),
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
          assert(
            resolvedTypeDef.variant === Semantic.ENode.DynamicArrayDatatype ||
              resolvedTypeDef.variant === Semantic.ENode.FixedArrayDatatype
          );
        return this.sr.b.datatypeUseAsValue(
          resolvedTypeDef.datatype,
          sourceloc
        );
        },
      },
      {
        name: "length",
        appliesTo: (def) =>
          def.variant === Semantic.ENode.FixedArrayDatatype,
        resolve: (c) => {
          const { expr, resolvedTypeUse, resolvedTypeDef, sourceloc } = c;
          assert(resolvedTypeDef.variant === Semantic.ENode.FixedArrayDatatype);
        return this.sr.b.literalValue(
          {
            type: EPrimitive.int,
            unit: null,
            value: resolvedTypeDef.length,
          },
          sourceloc
        );
        },
      },
      {
        name: "length",
        appliesTo: (def) => def.variant === Semantic.ENode.ParameterPackDatatype,
        resolve: (c) => {
          const { resolvedTypeDef, sourceloc } = c;
          assert(resolvedTypeDef.variant === Semantic.ENode.ParameterPackDatatype);
          if (resolvedTypeDef.parameters === null) {
            throw new CompilerError(
              "Parameter Pack is not substituted yet and does not have enough context to know its length",
              sourceloc,
              HazeErrorCode.ParameterPackNotSubstitutedYetAndDoesNot
            );
          }
          return this.sr.b.literalValue(
            {
              type: EPrimitive.int,
              unit: null,
              value: BigInt(resolvedTypeDef.parameters.length),
            },
            sourceloc
          );
        },
      },
      {
        name: "literalValue",
        appliesTo: (def) => def.variant === Semantic.ENode.LiteralDatatype,
        resolve: (c) => {
          const { resolvedTypeDef, sourceloc } = c;
          assert(resolvedTypeDef.variant === Semantic.ENode.LiteralDatatype);
          return this.sr.b.literalValue(resolvedTypeDef.literalValue, sourceloc);
        },
      },
      {
        name: "fields",
        appliesTo: (def) => def.variant === Semantic.ENode.StructDatatype,
        resolve: (c) => {
          const { resolvedTypeDef, sourceloc } = c;
          assert(resolvedTypeDef.variant === Semantic.ENode.StructDatatype);
          // We need this to be able to iterate over rx.Deep<> values at compile time
          // if (resolvedTypeDef.reactiveClone) {
          //   throw new CompilerError(
          //     `Datatype ${Semantic.serializeTypeUse(this.sr, expr.type)} does not support '.fields' reflection`,
          //     sourceloc
          //   );
          // }

          const metaFieldType = this.ensureMetaFieldStructType(sourceloc);
          const reflectedFields: Semantic.ExprId[] = [];

          for (const memberId of resolvedTypeDef.members) {
            const member = this.sr.symbolNodes.get(memberId);
            assert(member.variant === Semantic.ENode.VariableSymbol);

            const fieldNameExprId = this.sr.b.literal(
              member.name,
              sourceloc
            )[1];
            const fieldExprId = this.sr.b.structLiteral(
              metaFieldType,
              [{ name: "name", value: fieldNameExprId }],
              this.inFunction,
              null,
              sourceloc
            )[1];
            reflectedFields.push(fieldExprId);
          }

          const reflectedType = makeStackArrayDatatypeAvailable(
            this.sr,
            metaFieldType,
            BigInt(reflectedFields.length),
            EDatatypeMutability.Const,
            EStorageClass.Value,
            sourceloc
          );

          return this.sr.b.arrayLiteral(
            reflectedType,
            reflectedFields,
            this.inFunction,
            null,
            sourceloc
          );
        },
      },
      {
        name: "variants",
        appliesTo: (def) =>
          def.variant === Semantic.ENode.UntaggedUnionDatatype ||
          def.variant === Semantic.ENode.TaggedUnionDatatype,
        resolve: (c) => {
          const { resolvedTypeDef, generics, sourceloc } = c;
          if (resolvedTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype) {
          const memberExprs = resolvedTypeDef.members.map(
            (typeUseId) => this.sr.b.datatypeUseAsValue(typeUseId, sourceloc)[1]
          );
          const elemType = this.ensureMetaTypeValueType(sourceloc);
          const arrayType = makeStackArrayDatatypeAvailable(
            this.sr,
            elemType,
            BigInt(memberExprs.length),
            EDatatypeMutability.Const,
            EStorageClass.Value,
            sourceloc
          );
          return this.sr.b.arrayLiteral(
            arrayType,
            memberExprs,
            this.inFunction,
            null,
            sourceloc
          );
          }
          assert(resolvedTypeDef.variant === Semantic.ENode.TaggedUnionDatatype);
          if (generics.length !== 0) {
            throw new CompilerError(
              `Unions cannot take generic arguments`,
              sourceloc,
              HazeErrorCode.UnionsCannotTakeGenericArguments
            );
          }
          const metaTaggedMemberType =
            this.ensureMetaTaggedMemberStructType(sourceloc);
          const memberExprs = resolvedTypeDef.members.map((member) => {
            const tagExprId = this.sr.b.literal(member.tag, sourceloc)[1];
            const typeExprId = this.sr.b.datatypeUseAsValue(
              member.type,
              sourceloc
            )[1];
            return this.sr.b.structLiteral(
              metaTaggedMemberType,
              [
                { name: "tag", value: tagExprId },
                { name: "type", value: typeExprId },
              ],
              this.inFunction,
              null,
              sourceloc
            )[1];
          });
          const arrayType = makeStackArrayDatatypeAvailable(
            this.sr,
            metaTaggedMemberType,
            BigInt(memberExprs.length),
            EDatatypeMutability.Const,
            EStorageClass.Value,
            sourceloc
          );
          return this.sr.b.arrayLiteral(
            arrayType,
            memberExprs,
            this.inFunction,
            null,
            sourceloc
          );
        },
      },
      ...(["length", "elements"] as const).map(
        (name): TypeValueMember => ({
          name,
          appliesTo: (def) => def.variant === Semantic.ENode.TupleDatatype,
          resolve: (c) => {
            assert(c.resolvedTypeDef.variant === Semantic.ENode.TupleDatatype);
            return this.tupleTypeMember(
              c.resolvedTypeDef,
              c.expr.type,
              name,
              c.sourceloc
            );
          },
        })
      ),
      ...(["min", "max"] as const).map(
        (name): TypeValueMember => ({
          name,
          appliesTo: (def) =>
            def.variant === Semantic.ENode.PrimitiveDatatype &&
            hasIntegerLimits(def),
          resolve: (c) =>
            this.integerLimitMember(
              c.resolvedTypeUse.type,
              name,
              c.sourceloc
            ),
        })
      ),
      ...(["fromByte", "fromCodePoint", "isScalarValue"] as const).map(
        (name): TypeValueMember => ({
          name,
          appliesTo: (def) =>
            def.variant === Semantic.ENode.PrimitiveDatatype &&
            def.primitive === EPrimitive.str,
          resolve: (c) => this.strTypeFunctionMember(name, c.sourceloc),
        })
      ),
    ];
    const table = new Map<string, TypeValueMember[]>();
    for (const entry of entries) {
      const list = table.get(entry.name);
      if (list === undefined) {
        table.set(entry.name, [entry]);
      } else {
        list.push(entry);
      }
    }
    this.typeValueMembers = table;
    return table;
  }

  /**
   * The str methods by name: the member table both member access and
   * completion read. Each entry gives what provideBuiltinMethod builds the
   * method from; the types are made when the entry is asked for.
   */
  strMethodTable(): ReadonlyMap<string, StrMethodBuilder> {
    if (this.strMethods !== null) {
      return this.strMethods;
    }
    // The str methods. Their C side is hzstd_text.h, where the rules are:
    // byte offsets, a negative position wraps once and then lies on a
    // band, searches only match whole characters, cutting inside a code
    // point panics (between the code points of one character is allowed),
    // and walks are the count* methods.
    const b = this.sr.b;
    const optionalInt = (paramName: string) => ({
      name: paramName,
      optional: true,
      type: b.optionalIntType(),
    });
    // A union `int | none` argument as the (value, has) pair C takes.
    const cOptionalInt = (paramName: string) =>
      `${paramName}.tag == 0 ? ${paramName}.as_tag_0 : 0, ${paramName}.tag == 0`;
    const searchParam = () => ({ name: "search", type: b.strType() });
    // `int | none` result: C returns -1 for none.
    const optionalIntBody = (call: string) =>
      `let found: int = 0; __c__("found = ${call};"); if found < 0 { return none; } return found;`;
    // The operation a panic message names, as a trailing C argument.
    const operationName = (method: string) => [`\\"str.${method}\\"`];
    const strMethod = (
      lowLevelFuncName: string,
      cFunction: string,
      parameters: StrMethodSpec["parameters"],
      returnType: Semantic.TypeUseId,
      trailingCArgs: string[] = [],
      body?: string
    ): StrMethodSpec => ({
      lowLevelFuncName,
      cFunction,
      parameters,
      returnType,
      trailingCArgs,
      body,
    });
    const table = new Map<string, StrMethodBuilder>();
    const add = (names: string[], build: StrMethodBuilder) => {
      for (const n of names) {
        table.set(n, build);
      }
    };
    add(["at"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_at_",
        "hzstd_text_at",
        [{ name: "index", type: b.intType() }],
        b.u8Type(),
        operationName("at")
      );
    });
    add(["findIndex", "findLastIndex"], (name, sourceloc) => {
      const cFunction =
        name === "findIndex"
          ? "hzstd_text_find_index"
          : "hzstd_text_find_last_index";
      return strMethod(
        name === "findIndex"
          ? "__hz_str_find_index_"
          : "__hz_str_find_last_index_",
        cFunction,
        [searchParam(), optionalInt("position")],
        b.optionalIntType(),
        [],
        optionalIntBody(
          `${cFunction}(this, search, ${cOptionalInt("position")})`
        )
      );
    });
    add(["contains", "startsWith"], (name, sourceloc) => {
      const cFunction =
        name === "contains"
          ? "hzstd_text_contains"
          : "hzstd_text_starts_with";
      return strMethod(
        name === "contains"
          ? "__hz_str_contains_"
          : "__hz_str_starts_with_",
        cFunction,
        [searchParam(), optionalInt("position")],
        b.boolType(),
        [],
        `__c__("return ${cFunction}(this, search, ${cOptionalInt("position")});");`
      );
    });
    add(["endsWith"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_ends_with_",
        "hzstd_text_ends_with",
        [searchParam(), optionalInt("endPosition")],
        b.boolType(),
        [],
        `__c__("return hzstd_text_ends_with(this, search, ${cOptionalInt("endPosition")});");`
      );
    });
    add(["slice"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_slice_",
        "hzstd_text_slice",
        [optionalInt("start"), optionalInt("end")],
        b.strType(),
        [],
        `__c__("return hzstd_text_slice(this, ${cOptionalInt("start")}, ${cOptionalInt("end")}, \\"str.slice\\");");`
      );
    });
    add(["split"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_split_",
        "hzstd_text_split",
        [{ name: "separator", type: b.strType() }, optionalInt("limit")],
        makeDynamicArrayDatatypeAvailable(
          this.sr,
          b.strType(),
          EDatatypeMutability.Mut,
          EStorageClass.Value,
          sourceloc
        ),
        [],
        `__c__("return hzstd_text_split(hzstd_make_heap_allocator(), this, separator, ${cOptionalInt("limit")});");`
      );
    });
    add(["replace", "replaceFirst", "replaceLast"], (name, sourceloc) => {
      const modes: Record<string, string> = {
        replace: "hzstd_text_replace_all",
        replaceFirst: "hzstd_text_replace_first",
        replaceLast: "hzstd_text_replace_last",
      };
      const mode = modes[name];
      return strMethod(
        `__hz_str_${name}_`,
        "hzstd_text_replace",
        [searchParam(), { name: "replacement", type: b.strType() }],
        b.strType(),
        [],
        `__c__("return hzstd_text_replace(hzstd_make_heap_allocator(), this, search, replacement, ${mode});");`
      );
    });
    add(["repeat"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_repeat_",
        "hzstd_text_repeat",
        [{ name: "count", type: b.intType() }],
        b.strType(),
        [],
        `__c__("return hzstd_text_repeat(hzstd_make_heap_allocator(), this, count);");`
      );
    });
    add(["padStart", "padEnd"], (name, sourceloc) => {
      return strMethod(
        name === "padStart" ? "__hz_str_pad_start_" : "__hz_str_pad_end_",
        "hzstd_text_pad",
        [
          { name: "length", type: b.intType() },
          {
            name: "pad",
            optional: true,
            type: b.untaggedUnionTypeUse([b.strType(), b.noneType()], null),
          },
        ],
        b.strType(),
        [],
        `__c__("return hzstd_text_pad(hzstd_make_heap_allocator(), this, length, pad.tag == 0 ? pad.as_tag_0 : HZSTD_STRING(\\" \\", 1), ${name === "padStart"});");`
      );
    });
    add(["trim", "trimStart", "trimEnd"], (name, sourceloc) => {
      return strMethod(
        `__hz_str_${name}_`,
        "hzstd_text_trim",
        [],
        b.strType(),
        [],
        `__c__("return hzstd_text_trim(this, ${name !== "trimEnd"}, ${name !== "trimStart"});");`
      );
    });
    add(["characterAt"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_character_at_",
        "hzstd_text_character_at",
        [{ name: "offset", type: b.intType() }],
        b.strType(),
        operationName("characterAt")
      );
    });
    add(["nextCharacterOffset"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_next_character_offset_",
        "hzstd_text_next_character_offset",
        [{ name: "offset", type: b.intType() }],
        b.intType(),
        operationName("nextCharacterOffset")
      );
    });
    add(["previousCharacterOffset"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_previous_character_offset_",
        "hzstd_text_previous_character_offset",
        [{ name: "offset", type: b.intType() }],
        b.intType(),
        operationName("previousCharacterOffset")
      );
    });
    add(["isCharacterBoundary"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_is_character_boundary_",
        "hzstd_text_is_boundary",
        [{ name: "offset", type: b.intType() }],
        b.boolType()
      );
    });
    add(["countCharacters"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_count_characters_",
        "hzstd_text_count_characters",
        [],
        b.intType()
      );
    });
    add(["countCharacterOffset"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_count_character_offset_",
        "hzstd_text_count_character_offset",
        [{ name: "count", type: b.intType() }],
        b.intType()
      );
    });
    add(["countColumns"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_count_columns_",
        "hzstd_text_count_columns",
        [],
        b.intType()
      );
    });
    // Code points: the level below characters, for code that really
    // works on them (a decoder, a protocol that counts them, a stream's
    // pieces, which are cut between code points). Text as the user sees
    // it is characters: use the character methods above unless you know
    // you need code points. Same rules as the character methods: the
    // offset methods panic out of range and inside a code point,
    // isCodePointBoundary never panics, countCodePoints walks.
    add(["codePointAt"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_code_point_at_",
        "hzstd_text_code_point_at",
        [{ name: "offset", type: b.intType() }],
        b.intType(),
        operationName("codePointAt")
      );
    });
    add(["nextCodePointOffset"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_next_code_point_offset_",
        "hzstd_text_next_code_point_offset",
        [{ name: "offset", type: b.intType() }],
        b.intType(),
        operationName("nextCodePointOffset")
      );
    });
    add(["previousCodePointOffset"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_previous_code_point_offset_",
        "hzstd_text_previous_code_point_offset",
        [{ name: "offset", type: b.intType() }],
        b.intType(),
        operationName("previousCodePointOffset")
      );
    });
    add(["isCodePointBoundary"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_is_code_point_boundary_",
        "hzstd_text_is_code_point_boundary",
        [{ name: "offset", type: b.intType() }],
        b.boolType()
      );
    });
    add(["countCodePoints"], (name, sourceloc) => {
      return strMethod(
        "__hz_str_count_code_points_",
        "hzstd_text_count_code_points",
        [],
        b.intType()
      );
    });
    this.strMethods = table;
    return table;
  }

  /** `int.max`, `u8.min`: an integer type's limits. */
  integerLimitMember(
    typeDefId: Semantic.TypeDefId,
    name: "min" | "max",
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const datatypeValue = this.sr.typeDefNodes.get(typeDefId);
    assert(
      datatypeValue.variant === Semantic.ENode.PrimitiveDatatype &&
        hasIntegerLimits(datatypeValue)
    );
    return this.sr.b.literalValue(
      {
        type: datatypeValue.primitive,
        unit: null,
        value: Conversion.getIntegerMinMax(datatypeValue.primitive)[
          name === "min" ? 0 : 1
        ],
      },
      sourceloc
    );
  }

  /**
   * str.fromByte(u8) (ASCII only), str.fromCodePoint(int) (a code point,
   * the level below characters: see the str code point methods) and
   * str.isScalarValue(int) (whether fromCodePoint takes the value).
   */
  strTypeFunctionMember(
    name: "fromByte" | "fromCodePoint" | "isScalarValue",
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const fromByte = name === "fromByte";
    const isScalarValue = name === "isScalarValue";
    const funcname = {
      fromByte: "__hz_str_from_byte",
      fromCodePoint: "__hz_str_from_code_point",
      isScalarValue: "__hz_str_is_scalar_value",
    }[name];

    let [func, funcId] = [null, null] as [
      Semantic.FunctionSymbol | null,
      Semantic.SymbolId | null,
    ];
    if (this.sr.syntheticFunctions.has(funcname)) {
      funcId = this.sr.syntheticFunctions.get(funcname)!;
      assert(funcId);
      const sym = this.sr.symbolNodes.get(funcId);
      assert(sym.variant === Semantic.ENode.FunctionSymbol);
      func = sym;
    } else {
      const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
        parameters: [
          {
            optional: false,
            type: fromByte ? this.sr.b.u8Type() : this.sr.b.intType(),
          },
        ],
        returnType: isScalarValue
          ? this.sr.b.boolType()
          : this.sr.b.strType(),
        requires: {
          final: true,
          pure: false,
          noreturn: false,
          noreturnIf: null,
        },
        sourceloc: sourceloc,
        vararg: false,
      });

      const cFunction = fromByte
        ? "hzstd_text_from_byte"
        : "hzstd_text_from_code_point";
      const code = isScalarValue
        ? `__c__("return hzstd_text_is_scalar_value(value);");`
        : `__c__("return ${cFunction}(hzstd_make_heap_allocator(), value);");`;

      [func, funcId] = this.sr.b.syntheticFunctionFromCode({
        functionTypeId: functionType,
        parameterNames: ["value"],
        funcname: funcname,
        bodySourceCode: code,
        currentScope: this.currentContext.currentScope,
        sourceloc: sourceloc,
        envType: null,
      });
      this.sr.syntheticFunctions.set(funcname, funcId);
    }

    assert(func && funcId);

    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.SymbolValueExpr,
      instanceIds: [],
      symbol: funcId,
      isTemporary: true,
      sourceloc: sourceloc,
      type: makeTypeUse(
        this.sr,
        func.type,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      )[1],
      flow: Semantic.FlowResult.fallthrough(),
      writes: Semantic.WriteResult.empty(),
    });
  }

  elaborateStatement(
    statementId: Collect.StatementId,
    inference: Semantic.Inference
  ): {
    statementId: Semantic.StatementId | null;
    flow: Semantic.FlowResult;
    writes: Semantic.WriteResult;
  } {
    const s = this.sr.cc.statementNodes.get(statementId);

    switch (s.variant) {
      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.InlineCStatement: {
        const [e, eId] = this.expr(s.expr, undefined);

        const result = EvalCTFE(this.sr, eId);
        if (!result.ok) {
          throw new CompilerError(
            "This expression is not evaluable at compile time",
            e.sourceloc,
            HazeErrorCode.ThisExpressionNotEvaluableCompileTime2
          );
        }

        const r = result.value[0];
        assert(r.variant === Semantic.ENode.LiteralExpr);
        if (
          r.literal.type !== EPrimitive.str &&
          r.literal.type !== EPrimitive.cstr &&
          r.literal.type !== EPrimitive.ccstr
        ) {
          throw new CompilerError(
            "This intrinsic can only take compile-time-evaluable string literals",
            e.sourceloc,
            HazeErrorCode.ThisIntrinsicCanOnlyTakeCompileTimeEvaluable2
          );
        }

        if (this.inFunction !== null) {
          this.functionsWithInlineC.add(this.inFunction);
        }
        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.InlineCStatement,
            value: r.literal.value,
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.IfStatement: {
        if (s.comptime) {
          if (!s.condition) {
            throw new CompilerError(
              `Comptime 'if let' statements not supported yet`,
              s.sourceloc,
              HazeErrorCode.ComptimeIfLetStatementsNotSupportedYet
            );
          }
          const [conditionExpr, conditionExprId] = this.expr(
            s.condition,
            undefined
          );
          if (EvalCTFEBoolean(this.sr, conditionExprId)) {
            const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
              s.thenBlock,
              {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              }
            );
            // The condition runs, then the block: in sequence, so a block that
            // always returns does not fall through.
            const resultFlow = this.sequenceControlFlow(conditionExpr.flow, flow);
            const resultWrites = Semantic.WriteResult.empty();
            resultWrites.addAll(conditionExpr.writes);
            resultWrites.addAll(writes);
            // If true, control flow is exactly the flow of the 'then'-block. Only one comptime block can be active
            return {
              statementId: this.sr.b.exprStatement(
                this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
              )[1],
              flow: resultFlow,
              writes: resultWrites,
            };
          }

          for (const elif of s.elseif) {
            if (!elif.condition) {
              throw new CompilerError(
                `Comptime 'if let' statements not supported yet`,
                s.sourceloc,
                HazeErrorCode.ComptimeIfLetStatementsNotSupportedYet2
              );
            }
            const [elifConditionExpr, elifConditionExprId] = this.expr(
              elif.condition,
              undefined
            );
            if (EvalCTFEBoolean(this.sr, elifConditionExprId)) {
              const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
                elif.thenBlock,
                {
                  lastExprIsEmit: false,
                  unsafe: inference?.unsafe,
                }
              );
              const resultFlow = this.sequenceControlFlow(
                this.sequenceControlFlow(conditionExpr.flow, elifConditionExpr.flow),
                flow
              );
              const resultWrites = Semantic.WriteResult.empty();
              resultWrites.addAll(conditionExpr.writes);
              resultWrites.addAll(elifConditionExpr.writes);
              resultWrites.addAll(writes);
              // If true, control flow is exactly the flow of the 'then'-block. Only one comptime block can be active
              return {
                statementId: this.sr.b.exprStatement(
                  this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
                )[1],
                flow: resultFlow,
                writes: resultWrites,
              };
            }
          }

          if (s.elseBlock) {
            const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
              s.elseBlock,
              {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              }
            );
            let resultFlow = conditionExpr.flow;
            // Every elseif condition was checked but not taken, then the block ran
            for (const elif of s.elseif) {
              const [elifConditionExpr] = this.expr(elif.condition!, undefined);
              resultFlow = this.sequenceControlFlow(resultFlow, elifConditionExpr.flow);
            }
            resultFlow = this.sequenceControlFlow(resultFlow, flow);
            const resultWrites = Semantic.WriteResult.empty();
            resultWrites.addAll(conditionExpr.writes);
            // Add writes from all elseif conditions that were checked but not taken
            for (const elif of s.elseif) {
              const [elifConditionExpr] = this.expr(elif.condition!, undefined);
              resultWrites.addAll(elifConditionExpr.writes);
            }
            resultWrites.addAll(writes);
            // If true, control flow is exactly the flow of the 'then'-block. Only one comptime block can be active
            return {
              statementId: this.sr.b.exprStatement(
                this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
              )[1],
              flow: resultFlow,
              writes: resultWrites,
            };
          }

          // Nothing applies, entire statement collapses to nothing
          // But we still need to track flows/writes from all condition evaluations
          const resultFlow = Semantic.FlowResult.fallthrough();
          resultFlow.addAll(conditionExpr.flow);
          const resultWrites = Semantic.WriteResult.empty();
          resultWrites.addAll(conditionExpr.writes);
          for (const elif of s.elseif) {
            const [elifConditionExpr] = this.expr(elif.condition!, undefined);
            resultFlow.addAll(elifConditionExpr.flow);
            resultWrites.addAll(elifConditionExpr.writes);
          }
          return {
            statementId: null,
            flow: resultFlow,
            writes: resultWrites,
          };
        }
        // Non-comptime
        let thenFacts: ConditionFacts;
        const branchFlows: {
          // What is known when the branch is passed over (its condition false).
          whenFalse: ConstraintSet;
          flow: Semantic.FlowResult;
        }[] = [];

        const resultFlow = Semantic.FlowResult.empty();
        const resultWrites = Semantic.WriteResult.empty();

        let resultingConditionId: Semantic.ExprId | null = null;
        if (s.letScopeId) {
          const scope = this.sr.cc.scopeNodes.get(s.letScopeId);
          assert(scope.variant === Collect.ENode.BlockScope);
          assert(scope.statements.length === 2);
          const letStatement = this.sr.cc.statementNodes.get(
            scope.statements[0]
          );
          assert(
            letStatement.variant === Collect.ENode.VariableDefinitionStatement
          );

          // If the let syntax is used, then the letScope contains the variable (as in let ID = <expr>)
          // and s.condition contains the if-guard if available

          assert(letStatement.value);
          const sym = this.sr.cc.symbolNodes.get(letStatement.variableSymbol);
          assert(sym.variant === Collect.ENode.VariableSymbol);
          const [variableSymbolExpr, variableSymbolExprId] = this.expr(
            Collect.makeExpr(this.sr.cc, {
              variant: Collect.ENode.SymbolValueExpr,
              genericArgs: [],
              name: sym.name,
              sourceloc: s.sourceloc,
            })[1],
            undefined
          );
          resultFlow.addExitFlows(variableSymbolExpr.flow);
          resultWrites.addAll(variableSymbolExpr.writes);
          const variableAsBoolResult = Conversion.MakeConversion(
            this.sr,
            variableSymbolExprId,
            this.sr.b.boolType(),
            this.currentContext.constraints,
            s.sourceloc,
            Conversion.Mode.Implicit,
            false
          );

          // If the variable itself is convertible to bool, we do not need a guard.
          // If it is not convertible to bool, we absolutely need a guard.

          if (variableAsBoolResult.ok) {
            assert(letStatement.value);
            thenFacts = this.conditionFacts(variableAsBoolResult.expr);
            const [assignmentExpr, assignmentExprId] = this.sr.b.assignment(
              variableSymbolExprId,
              EAssignmentOperation.Rebind,
              this.expr(letStatement.value!, undefined)[1],
              this.currentContext.constraints,
              s.sourceloc,
              inference
            );
            const conditionFromLet = this.sr.b.blockScopeExpr(
              this.sr.b.blockScope(
                [this.sr.b.exprStatement(assignmentExprId)[1]],
                variableAsBoolResult.expr,
                s.sourceloc
              )[1],
              Semantic.FlowResult.fallthrough().withAll(assignmentExpr.flow),
              Semantic.WriteResult.empty().withAll(assignmentExpr.writes)
            )[1];

            if (s.condition) {
              // Variable is convertible to bool and we have guard, combine both
              const [guardExpr, guardExprId] = this.expr(
                s.condition!,
                undefined
              );
              resultFlow.addExitFlows(guardExpr.flow);
              resultWrites.addAll(guardExpr.writes);
              resultingConditionId = this.withAdditionalConstraints(
                thenFacts.whenTrue,
                () =>
                  this.sr.b.binaryAnd(
                    [
                      conditionFromLet,
                      Conversion.MakeConversionOrThrow(
                        this.sr,
                        guardExprId,
                        this.sr.b.boolType(),
                        this.currentContext.constraints,
                        s.sourceloc,
                        Conversion.Mode.Implicit,
                        false
                      ),
                    ],
                    s.sourceloc
                  )[1]
              );
              thenFacts = thenFacts.and(this.conditionFacts(guardExprId));
            } else {
              // Variable is convertible to bool but no guard, only use value
              resultingConditionId = conditionFromLet;
            }
          } else if (s.condition) {
            // Variable is NOT convertible to bool but we have a guard, use only guard: Keep as-is
            const [e, eId] = this.expr(s.condition, undefined);
            resultFlow.addExitFlows(e.flow);
            resultWrites.addAll(e.writes);
            thenFacts = this.conditionFacts(eId);

            const [assignmentExpr, assignmentExprId] = this.sr.b.assignment(
              variableSymbolExprId,
              EAssignmentOperation.Rebind,
              this.expr(letStatement.value!, undefined)[1],
              this.currentContext.constraints,
              s.sourceloc,
              inference
            );
            resultingConditionId = this.sr.b.blockScopeExpr(
              this.sr.b.blockScope(
                [this.sr.b.exprStatement(assignmentExprId)[1]],
                eId,
                s.sourceloc
              )[1],
              Semantic.FlowResult.fallthrough().withAll(assignmentExpr.flow),
              Semantic.WriteResult.empty().withAll(assignmentExpr.writes)
            )[1];
          } else {
            // Variable is neither convertible to bool nor we have a guard, error
            throw new CompilerError(
              `The type of the 'if let' expression is not implicitly convertible to bool, therefore a guard of the form 'if let a; b' is required.`,
              s.sourceloc,
              HazeErrorCode.TypeIfLetExpressionNotImplicitlyConvertibleBool
            );
          }
        } else {
          assert(s.condition);
          const [e, eId] = this.expr(s.condition, undefined);
          resultingConditionId = this.unwrapReactiveOrComputedIfPossible(eId);
          resultFlow.addExitFlows(e.flow);
          resultWrites.addAll(e.writes);
          thenFacts = this.conditionFacts(resultingConditionId);
        }

        // Before applying constraints
        const boolCondition = Conversion.MakeConversionOrThrow(
          this.sr,
          resultingConditionId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          s.sourceloc,
          Conversion.Mode.Implicit,
          false
        );

        const [ifStatement, ifStatementId] =
          this.sr.b.addStatement<Semantic.IfStatement>(this.sr, {
            variant: Semantic.ENode.IfStatement,
            isLetBinding: Boolean(s.letScopeId),
            condition: boolCondition,
            thenBlock: -1 as Semantic.BlockScopeId,
            elseIfs: [],
            else: undefined,
            sourceloc: s.sourceloc,
          });

        const { flow, writes, scopeId } = this.withAdditionalConstraints(
          thenFacts.whenTrue,
          () =>
            this.makeAndElaborateBlockScope(s.thenBlock, {
              lastExprIsEmit: false,
              unsafe: inference?.unsafe,
            })
        );
        ifStatement.thenBlock = scopeId;
        resultWrites.addAll(writes);
        branchFlows.push({
          flow: flow,
          whenFalse: thenFacts.whenFalse,
        });

        // A later branch is entered with every earlier condition false,
        // `!A && !B`: what each one's falsity tells (and ONLY that).
        const passedOver = thenFacts.whenFalse.clone();
        s.elseif.forEach((e) => {
          assert(e.condition);

          const thisBranchPrevConstraints = passedOver.clone();

          // Evaluate condition with the constraints from previous branches
          const [conditionExprData, conditionExpr] =
            this.withAdditionalConstraints(thisBranchPrevConstraints, () =>
              this.expr(e.condition!, undefined)
            );
          resultFlow.addExitFlows(conditionExprData.flow);
          resultWrites.addAll(conditionExprData.writes);

          const unwrappedConditionExpr =
            this.unwrapReactiveOrComputedIfPossible(conditionExpr);
          const boolCondition = Conversion.MakeConversionOrThrow(
            this.sr,
            unwrappedConditionExpr,
            this.sr.b.boolType(),
            thisBranchPrevConstraints,
            s.sourceloc,
            Conversion.Mode.Implicit,
            false
          );

          // ONLY this elseIf's condition.
          const thisBranchFacts = this.conditionFacts(unwrappedConditionExpr);
          passedOver.addAll(thisBranchFacts.whenFalse);

          // This now contains ALL the conditions that actually apply to the scope
          const scopeConstraints = this.currentContext.constraints.clone();
          scopeConstraints.addAll(thisBranchPrevConstraints);
          scopeConstraints.addAll(thisBranchFacts.whenTrue);

          const { flow, writes, scopeId } = this.withAdditionalConstraints(
            scopeConstraints,
            () =>
              this.makeAndElaborateBlockScope(e.thenBlock, {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              })
          );
          resultWrites.addAll(writes);
          branchFlows.push({
            flow: flow,
            whenFalse: thisBranchFacts.whenFalse,
          });

          ifStatement.elseIfs.push({
            condition: boolCondition,
            thenBlock: scopeId,
          });
        });

        if (s.elseBlock) {
          // This now contains ALL the conditions that actually apply to the scope
          const scopeConstraints = this.currentContext.constraints.clone();
          scopeConstraints.addAll(passedOver);

          const { flow, writes, scopeId } = this.withAdditionalConstraints(
            scopeConstraints,
            () =>
              this.makeAndElaborateBlockScope(s.elseBlock!, {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              })
          );
          resultWrites.addAll(writes);
          branchFlows.push({
            flow: flow,
            whenFalse: ConstraintSet.empty(),
          });
          ifStatement.else = scopeId;
        }

        for (const { flow } of branchFlows) {
          for (const e of flow.get()) {
            if (
              e === Semantic.FlowType.Raise ||
              e === Semantic.FlowType.Return ||
              e === Semantic.FlowType.Break ||
              e === Semantic.FlowType.Continue
            ) {
              resultFlow.add(e);
            }
          }
        }

        if (!s.elseBlock) {
          branchFlows.push({
            flow: Semantic.FlowResult.fallthrough(),
            whenFalse: ConstraintSet.empty(), // IMPORTANT: no constraints
          });
        }

        if (
          branchFlows.some((b) => b.flow.has(Semantic.FlowType.Fallthrough))
        ) {
          resultFlow.add(Semantic.FlowType.Fallthrough);
        }

        // What is known after the chain. The code after it is reached only
        // through a branch that falls through, and a branch is only entered
        // with every condition before it false. So the conditions of the
        // branches BEFORE the first one that falls through are all false
        // afterwards -- each on its own, `!A && !B`, since each was
        // evaluated and passed over.
        //
        // Nothing is known about the conditions after that branch: it was
        // taken without them being evaluated at all. Narrowing by an exiting
        // branch further down the chain would claim, for
        // `if a { work(); } else if x is none { return; }`, that x is not
        // none afterwards.
        //
        // branchFlows is in chain order, and ends with the else (or the
        // implicit one, which falls through). With no branch falling through
        // the code after the chain is unreachable.
        const firstFallthrough = branchFlows.findIndex((b) =>
          b.flow.has(Semantic.FlowType.Fallthrough)
        );
        for (let i = 0; i < firstFallthrough; i++) {
          this.currentContext.constraints.addAll(branchFlows[i].whenFalse);
        }

        return {
          statementId: ifStatementId,
          flow: resultFlow,
          writes: resultWrites,
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.WhileStatement: {
        let resultingConditionId: Semantic.ExprId | null = null;

        const resultFlow = Semantic.FlowResult.fallthrough();
        const resultWrites = Semantic.WriteResult.empty();

        const conditionConstraints = ConstraintSet.empty();
        if (s.letScopeId) {
          const scope = this.sr.cc.scopeNodes.get(s.letScopeId);
          assert(scope.variant === Collect.ENode.BlockScope);
          assert(scope.statements.length === 2);
          const letStatement = this.sr.cc.statementNodes.get(
            scope.statements[0]
          );
          assert(
            letStatement.variant === Collect.ENode.VariableDefinitionStatement
          );

          // If the let syntax is used, then the letScope contains the variable (as in let ID = <expr>)
          // and s.condition contains the if-guard if available

          assert(letStatement.value);
          const sym = this.sr.cc.symbolNodes.get(letStatement.variableSymbol);
          assert(sym.variant === Collect.ENode.VariableSymbol);
          const [variableSymbolExpr, variableSymbolExprId] = this.expr(
            Collect.makeExpr(this.sr.cc, {
              variant: Collect.ENode.SymbolValueExpr,
              genericArgs: [],
              name: sym.name,
              sourceloc: s.sourceloc,
            })[1],
            undefined
          );
          resultFlow.addExitFlows(variableSymbolExpr.flow);
          resultWrites.addAll(variableSymbolExpr.writes);
          const variableAsBoolResult = Conversion.MakeConversion(
            this.sr,
            variableSymbolExprId,
            this.sr.b.boolType(),
            this.currentContext.constraints,
            s.sourceloc,
            Conversion.Mode.Implicit,
            false
          );

          // If the variable itself is convertible to bool, we do not need a guard.
          // If it is not convertible to bool, we absolutely need a guard.

          if (variableAsBoolResult.ok) {
            assert(letStatement.value);
            conditionConstraints.addAll(
              this.conditionFacts(variableAsBoolResult.expr).whenTrue
            );
            const [assignmentExpr, assignmentExprId] = this.sr.b.assignment(
              variableSymbolExprId,
              EAssignmentOperation.Rebind,
              this.expr(letStatement.value!, undefined)[1],
              this.currentContext.constraints,
              s.sourceloc,
              inference
            );
            const conditionFromLet = this.sr.b.blockScopeExpr(
              this.sr.b.blockScope(
                [this.sr.b.exprStatement(assignmentExprId)[1]],
                variableAsBoolResult.expr,
                s.sourceloc
              )[1],
              Semantic.FlowResult.fallthrough().withAll(assignmentExpr.flow),
              Semantic.WriteResult.empty().withAll(assignmentExpr.writes)
            )[1];

            if (s.condition) {
              // Variable is convertible to bool and we have guard, combine both
              const [guardExpr, guardExprId] = this.expr(
                s.condition!,
                undefined
              );
              resultFlow.addExitFlows(guardExpr.flow);
              resultWrites.addAll(guardExpr.writes);
              resultingConditionId = this.withAdditionalConstraints(
                conditionConstraints,
                () =>
                  this.sr.b.binaryAnd(
                    [
                      conditionFromLet,
                      Conversion.MakeConversionOrThrow(
                        this.sr,
                        guardExprId,
                        this.sr.b.boolType(),
                        this.currentContext.constraints,
                        s.sourceloc,
                        Conversion.Mode.Implicit,
                        false
                      ),
                    ],
                    s.sourceloc
                  )[1]
              );
              conditionConstraints.addAll(
                this.conditionFacts(guardExprId).whenTrue
              );
            } else {
              // Variable is convertible to bool but no guard, only use value
              resultingConditionId = conditionFromLet;
            }
          } else if (s.condition) {
            // Variable is NOT convertible to bool but we have a guard, use only guard: Keep as-is
            const [e, eId] = this.expr(s.condition, undefined);
            resultFlow.addExitFlows(e.flow);
            resultWrites.addAll(e.writes);
            conditionConstraints.addAll(this.conditionFacts(eId).whenTrue);

            const [assignmentExpr, assignmentExprId] = this.sr.b.assignment(
              variableSymbolExprId,
              EAssignmentOperation.Rebind,
              this.expr(letStatement.value!, undefined)[1],
              this.currentContext.constraints,
              s.sourceloc,
              inference
            );
            resultingConditionId = this.sr.b.blockScopeExpr(
              this.sr.b.blockScope(
                [this.sr.b.exprStatement(assignmentExprId)[1]],
                eId,
                s.sourceloc
              )[1],
              Semantic.FlowResult.fallthrough().withAll(assignmentExpr.flow),
              Semantic.WriteResult.empty().withAll(assignmentExpr.writes)
            )[1];
          } else {
            // Variable is neither convertible to bool nor we have a guard, error
            throw new CompilerError(
              `The type of the 'while let' expression is not implicitly convertible to bool, therefore a 'while let ... if ...'-guard is required.`,
              s.sourceloc,
              HazeErrorCode.TypeWhileLetExpressionNotImplicitlyConvertibleBool
            );
          }
        } else {
          assert(s.condition);
          const [e, eId] = this.expr(s.condition, undefined);
          resultingConditionId = eId;
          resultFlow.addExitFlows(e.flow);
          resultWrites.addAll(e.writes);
          conditionConstraints.addAll(
            this.conditionFacts(resultingConditionId).whenTrue
          );
        }

        assert(resultingConditionId);
        const boolCondition = Conversion.MakeConversionOrThrow(
          this.sr,
          resultingConditionId,
          this.sr.b.boolType(),
          this.currentContext.constraints,
          s.sourceloc,
          Conversion.Mode.Implicit,
          false
        );

        const { flow, writes, scopeId } = this.withAdditionalConstraints(
          conditionConstraints,
          () =>
            this.withinLoopBody(() =>
              this.makeAndElaborateBlockScope(s.block, {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              })
            )
        );
        this.absorbLoopBodyFlow(resultFlow, flow);
        resultWrites.addAll(writes);

        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.WhileStatement,
            isLetBinding: Boolean(s.letScopeId),
            condition: boolCondition,
            thenBlock: scopeId,
            sourceloc: s.sourceloc,
          })[1],
          flow: resultFlow,
          writes: resultWrites,
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.BreakStatement: {
        if (this.loopDepth === 0) {
          throw new CompilerError(
            `A 'break' statement may only appear inside a loop`,
            s.sourceloc,
            HazeErrorCode.BreakStatementOutsideOfLoop
          );
        }
        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.BreakStatement,
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.break(),
          writes: Semantic.WriteResult.empty(),
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.ContinueStatement: {
        if (this.loopDepth === 0) {
          throw new CompilerError(
            `A 'continue' statement may only appear inside a loop`,
            s.sourceloc,
            HazeErrorCode.ContinueStatementOutsideOfLoop
          );
        }
        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ContinueStatement,
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.continue(),
          writes: Semantic.WriteResult.empty(),
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.ReturnStatement: {
        if (!this.inFunction) {
          throw new CompilerError(
            `Cannot return in this context, it's not in a function context`,
            s.sourceloc,
            HazeErrorCode.CannotReturnThisContextItSNotFunction
          );
        }

        const functionSymbol = this.sr.symbolNodes.get(this.inFunction);
        assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);

        if (s.expr) {
          let eId: Semantic.ExprId;

          const returnType = functionSymbol.annotatedReturnType;
          if (returnType) {
            // The function return type is explicit, so do proper conversions
            eId = Conversion.MakeConversionOrThrow(
              this.sr,
              this.expr(s.expr, {
                gonnaInstantiateStructWithType: returnType,
              })[1],
              returnType,
              this.currentContext.constraints,
              s.sourceloc,
              Conversion.Mode.Implicit,
              false
            );
          } else {
            // The function return type NOT known, so we must infer it
            const [result, resultId] = this.expr(s.expr, {
              gonnaInstantiateStructWithType: undefined,
            });
            eId = resultId;
            functionSymbol.returnedDatatypes.add(result.type);
          }

          const expression = this.sr.exprNodes.get(eId);
          assert(this.functionReturnsInstanceIds);
          expression.instanceIds.forEach((i) =>
            this.functionReturnsInstanceIds!.add(i)
          );

          const resultId = this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ReturnStatement,
            expr: eId,
            sourceloc: s.sourceloc,
          })[1];
          functionSymbol.returnStatements.add(resultId);
          return {
            statementId: resultId,
            flow: Semantic.FlowResult.return(),
            writes: Semantic.WriteResult.empty(),
          };
        }
        const resultId = this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.ReturnStatement,
          sourceloc: s.sourceloc,
        })[1];
        functionSymbol.returnStatements.add(resultId);
        return {
          statementId: resultId,
          flow: Semantic.FlowResult.return(),
          writes: Semantic.WriteResult.empty(),
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.VariableDefinitionStatement: {
        let uninitialized = false;
        if (s.value) {
          const value = this.sr.cc.exprNodes.get(s.value);
          if (
            value.variant === Collect.ENode.SymbolValueExpr &&
            value.name === "uninitialized"
          ) {
            if (value.genericArgs.length !== 0) {
              throw new CompilerError(
                `The 'uninitialized' directive requires 0 type arguments`,
                s.sourceloc,
                HazeErrorCode.UninitializedDirectiveRequires0TypeArguments
              );
            }
            if (!inference?.unsafe) {
              throw new CompilerError(
                `The 'uninitialized' directive may only appear in an explicit unsafe block`,
                s.sourceloc,
                HazeErrorCode.UninitializedDirectiveMayOnlyAppearExplicitUnsafeBlock
              );
            }
            uninitialized = true;
          }
        }

        const collectedVariableSymbol = this.sr.cc.symbolNodes.get(
          s.variableSymbol
        );
        assert(
          collectedVariableSymbol.variant === Collect.ENode.VariableSymbol
        );
        const variableSymbolId = this.currentContext.elaboratedVariables.get(
          s.variableSymbol
        );
        assert(variableSymbolId);
        const variableSymbol = this.sr.symbolNodes.get(variableSymbolId);
        assert(variableSymbol.variant === Semantic.ENode.VariableSymbol);

        if (
          collectedVariableSymbol.comptime &&
          variableSymbol.mutability !== EVariableMutability.Const
        ) {
          throw new CompilerError(
            `Comptime variables must be declared as 'const'. Use 'const comptime', not 'let comptime'.`,
            s.sourceloc,
            HazeErrorCode.ComptimeVariablesMustBeDeclaredAsConstUse2
          );
        }

        if (collectedVariableSymbol.type) {
          variableSymbol.type = this.withContext(
            {
              context: Semantic.isolateElaborationContext(this.currentContext, {
                currentScope: s.owningScope,
                genericsScope: s.owningScope,
                constraints: this.currentContext.constraints,
                instanceDeps: {
                  instanceDependsOn: new Map(),
                  structMembersDependOn: new Map(),
                  symbolDependsOn: new Map(),
                },
              }),
              inFunction: this.inFunction,
              inAttemptExpr: this.inAttemptExpr,
            },
            () => this.elaborateDatatype(collectedVariableSymbol.type!)
          );
          assert(variableSymbol.type);
          rejectNamespaceAsValueType(
            this.sr,
            variableSymbol.type,
            `Variable '${variableSymbol.name}'`,
            s.sourceloc
          );
        }

        if (variableSymbol.type) {
          const typeUse = this.sr.typeUseNodes.get(variableSymbol.type);
          if (
            variableSymbol.mutability === EVariableMutability.Const &&
            typeUse.mutability === EDatatypeMutability.Mut
          ) {
            printWarningMessage(
              `This 'mut' modifier will be overruled by the 'const' declaration and have no effect`,
              s.sourceloc,
              HazeErrorCode.ThisMutModifierWillBeOverruledByConst
            );
          }
        }

        let valueId: Semantic.ExprId | undefined;
        if (s.value) {
          const sValue = this.sr.cc.exprNodes.get(s.value);
          if (
            sValue.variant === Collect.ENode.SymbolValueExpr &&
            sValue.name === "default"
          ) {
            if (sValue.genericArgs.length !== 0) {
              throw new CompilerError(
                `'default' initializer cannot take any generics`,
                s.sourceloc,
                HazeErrorCode.DefaultInitializerCannotTakeAnyGenerics4
              );
            }
            if (!variableSymbol.type) {
              throw new CompilerError(
                `Variable initializations with a 'default' initializer require an explicit datatype to be specified`,
                s.sourceloc,
                HazeErrorCode.VariableInitializationsWithDefaultInitializerRequireExplicitData
              );
            }
            valueId = Conversion.MakeDefaultValue(
              this.sr,
              variableSymbol.type,
              s.sourceloc
            );
          } else {
            valueId =
              (!uninitialized &&
                s.value &&
                this.expr(s.value, {
                  gonnaInstantiateStructWithType:
                    variableSymbol.type ?? undefined,
                  unsafe: inference?.unsafe,
                })[1]) ||
              undefined;
          }
        }
        const value = valueId && this.sr.exprNodes.get(valueId);

        if (!((valueId && value) || uninitialized)) {
          throw new CompilerError(
            `Variable '${variableSymbol.name}' requires an initialization value`,
            s.sourceloc,
            HazeErrorCode.VariableRequiresInitializationValue
          );
        }

        if (value?.variant === Semantic.ENode.DatatypeAsValueExpr) {
          throw new CompilerError(
            "A variable cannot be assigned a datatype",
            value.sourceloc,
            HazeErrorCode.VariableCannotBeAssignedDatatype
          );
        }

        // `let stackref x = <value>`: the one place a stackref is created.
        let stackrefInit: Semantic.StackrefInit = null;
        if (s.stackref) {
          if (!this.inFunction) {
            throw new CompilerError(
              `'let stackref' is not allowed at global scope: a stack reference needs a scope to live in`,
              s.sourceloc,
              HazeErrorCode.StackrefOnGlobal
            );
          }
          if (!valueId || !value || uninitialized) {
            throw new CompilerError(
              `'let stackref ${variableSymbol.name}' must be initialised from a value, a ref, a stackref or a lambda literal`,
              s.sourceloc,
              HazeErrorCode.StackrefInitializerNotAllowed
            );
          }
          // No reference to the context can be formed (C393), not even one
          // that would only look like it refers to the current context.
          if (this.contextVariableBehind(valueId) !== null) {
            throw new CompilerError(
              `No reference to 'context' can be formed: 'context' is a value. Copy it with 'let ${variableSymbol.name} = context;'.`,
              s.sourceloc,
              HazeErrorCode.ContextReferenceFormed
            );
          }
          // The annotation, if any, names the *pointee* type: `let stackref x: T`
          // means x: stackref T. Convert the value to it first.
          if (variableSymbol.type) {
            const annotated = this.sr.typeUseNodes.get(variableSymbol.type);
            if (annotated.storage === EStorageClass.Stackref) {
              throw new CompilerError(
                `'let stackref ${variableSymbol.name}: T' names the referenced type; write the type without 'stackref' (or drop the 'stackref' on 'let' to declare a plain variable of stackref type)`,
                s.sourceloc,
                HazeErrorCode.StackrefInitializerNotAllowed
              );
            }
            valueId = Conversion.MakeConversionOrThrow(
              this.sr,
              valueId,
              variableSymbol.type,
              this.currentContext.constraints,
              s.sourceloc,
              Conversion.Mode.Implicit,
              inference?.unsafe ?? false
            );
          }
          const srcExpr = this.sr.exprNodes.get(valueId);
          const srcUse = this.sr.typeUseNodes.get(
            this.resolveAlias(srcExpr.type)
          );
          const srcDef = this.sr.typeDefNodes.get(srcUse.type);
          if (srcDef.variant === Semantic.ENode.CallableDatatype) {
            if (srcUse.storage === EStorageClass.Stackref) {
              stackrefInit = "from-stackref";
            } else if (
              srcExpr.variant === Semantic.ENode.CallableExpr &&
              srcExpr.envValue?.type === "lambda"
            ) {
              stackrefInit = "lambda";
              // Built in place: capturing a callable parameter here does
              // not let it outlive the frame (a stored stackref callable
              // is witness-checked before its env is ever touched).
              this.consumeLambdaCaptures(valueId);
              srcExpr.builtInPlace = true;
            } else if (
              srcExpr.variant === Semantic.ENode.CallableExpr &&
              srcExpr.envValue?.type === "method"
            ) {
              throw new CompilerError(
                `'let stackref ${variableSymbol.name}' cannot bind a method: bind it on a stackref receiver instead ('let stackref obj = ...; let f = obj.method')`,
                s.sourceloc,
                HazeErrorCode.StackrefInitializerNotAllowed
              );
            } else {
              throw new CompilerError(
                `'let stackref ${variableSymbol.name}' must be initialised directly with a lambda literal to build the closure in place; a callable from another expression cannot be moved. Use 'let ${variableSymbol.name}: stackref (...) => ... = value' for a plain stackref variable.`,
                s.sourceloc,
                HazeErrorCode.StackrefInitializerNotAllowed
              );
            }
          } else if (srcDef.variant === Semantic.ENode.StructDatatype) {
            if (srcUse.storage === EStorageClass.Stackref) {
              stackrefInit = "from-stackref";
            } else if (srcUse.storage === EStorageClass.Ref) {
              stackrefInit = "from-ref";
            } else {
              if (
                !Conversion.isFreshValue(this.sr, valueId) &&
                Conversion.isNocopyType(this.sr, srcUse.type)
              ) {
                throw new CompilerError(
                  `'let stackref ${variableSymbol.name}' would copy '${Semantic.serializeTypeUse(this.sr, srcExpr.type)}', which is 'nocopy'. Only a temporary can initialise a stackref to a nocopy value (e.g. 'let stackref w = Writer()').`,
                  s.sourceloc,
                  HazeErrorCode.NocopySecondBinding
                );
              }
              stackrefInit = "copy-value";
            }
          } else {
            throw new CompilerError(
              `'let stackref' can only reference a struct or a callable, but the value has type '${Semantic.serializeTypeUse(this.sr, srcExpr.type)}'. Wrap a primitive in a struct (e.g. Box(value))`,
              s.sourceloc,
              HazeErrorCode.StackrefModifierOnNonStructOrCallable
            );
          }
          // x: stackref T. A copied value is x's own fresh buffer, so the
          // reference to it is mutable (like any `let` local); a reference
          // obtained from a ref/stackref inherits that reference's mutability.
          const stackrefMutability =
            stackrefInit === "copy-value" || stackrefInit === "lambda"
              ? EDatatypeMutability.Mut
              : srcUse.mutability;
          variableSymbol.type = makeTypeUse(
            this.sr,
            srcUse.type,
            stackrefMutability,
            EStorageClass.Stackref,
            s.sourceloc
          )[1];
        }

        if (!variableSymbol.type) {
          variableSymbol.type = value?.type || null;
          if (variableSymbol.type) {
            rejectNamespaceAsValueType(
              this.sr,
              variableSymbol.type,
              `Variable '${variableSymbol.name}'`,
              value?.sourceloc ?? s.sourceloc
            );
          }

          // if (variableSymbol.type && value) {
          //   const variableSymbolType = this.sr.typeUseNodes.get(variableSymbol.type);
          //   const variableSymbolTypeDef = this.sr.typeDefNodes.get(variableSymbolType.type);
          //   if (variableSymbol.mutability === EVariableMutability.Const) {
          //   } else {
          // THIS IS WRONG ISN'T IT???? REFERENCES????
          //     // If a const T value is assigned to a let variable,
          //     // a copy is made which makes the copied value fully mutable.
          //     variableSymbol.type = makeTypeUse(
          //       this.sr,
          //       variableSymbolType.type,
          //       EDatatypeMutability.Mut,
          //       variableSymbolType.storage,
          //       variableSymbolType.unique,
          //       s.sourceloc
          //     )[1];
          //   }
          // }
        }
        assert(variableSymbol.type);

        // Now change the mutability of the variable
        if (variableSymbol.mutability === EVariableMutability.Const) {
          const typeUse = this.sr.typeUseNodes.get(variableSymbol.type);
          if (typeUse.mutability !== EDatatypeMutability.Const) {
            variableSymbol.type = makeTypeUse(
              this.sr,
              typeUse.type,
              EDatatypeMutability.Const,
              typeUse.storage,
              s.sourceloc
            )[1];
          }
        }

        variableSymbol.concrete = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(variableSymbol.type).type
        ).concrete;
        const variableSymbolType = this.sr.typeUseNodes.get(
          variableSymbol.type
        );
        const variableSymbolTypeDef = this.sr.typeDefNodes.get(
          variableSymbolType.type
        );

        if (
          variableSymbolTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
          variableSymbolTypeDef.primitive === EPrimitive.void
        ) {
          throw new CompilerError(
            `A variable cannot be assigned a 'void' value`,
            value?.sourceloc || s.sourceloc,
            HazeErrorCode.VariableCannotBeAssignedVoidValue
          );
        }

        if (
          variableSymbolTypeDef.variant === Semantic.ENode.UnionTagRefDatatype
        ) {
          throw new CompilerError(
            `A variable cannot be assigned a value of type ${Semantic.serializeTypeDef(
              this.sr,
              variableSymbolType.type
            )}`,
            value?.sourceloc || s.sourceloc,
            HazeErrorCode.VariableCannotBeAssignedValueType
          );
        }

        if (variableSymbol.mutability === EVariableMutability.Const) {
          // assert(false, "TODO");
        } else {
          // if (variableSymbol)
        }

        if (variableSymbol.comptime) {
          assert(valueId);
          const r = evalCT(this.sr, valueId);
          if (r === null) {
            throw new CompilerError(
              "This expression is not evaluable at compile time",
              s.sourceloc,
              HazeErrorCode.ThisExpressionNotEvaluableCompileTime3
            );
          }
          // Keep symbol-based propagation as expression IDs; CTValue is the evaluator.
          variableSymbol.comptimeValue = valueId;
        }

        if (value) {
          Semantic.addSymbolDeps(
            this.sr.e.currentContext,
            variableSymbolId,
            value.instanceIds
          );
        }

        // if (value) {
        //   const valueType = sr.typeDefNodes.get(sr.typeUseNodes.get(value.type).type);
        //   if (
        //     variableSymbolTypeDef.variant === Semantic.ENode.StructDatatype &&
        //     valueType.variant === Semantic.ENode.StructDatatype &&
        //     (valueType.clonability === EClonability.NonClonableFromAttribute ||
        //       valueType.clonability === EClonability.NonClonableFromMembers) &&
        //     !value.isTemporary
        //   ) {
        //     const msg =
        //       valueType.clonability === EClonability.NonClonableFromAttribute
        //         ? "marked as 'nonclonable'"
        //         : "non-clonable because it contains raw pointers or other non-clonable structures";
        //     throw new CompilerError(
        //       `This assignment of type '${serializeTypeUse(
        //         sr,
        //         value.type
        //       )}' would create a copy of the struct, but the struct definition is ${msg}`,
        //       s.sourceloc
        //     );
        //   }
        // }

        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.VariableStatement,
            mutability: variableSymbol.mutability,
            comptime: collectedVariableSymbol.comptime,
            intrinsicTakeAddrOfValue: s.intrinsicTakeAddrOfValue,
            stackrefInit: stackrefInit,
            name: variableSymbol.name,
            variableSymbol: variableSymbolId,
            value:
              (valueId &&
                (stackrefInit === "copy-value" || stackrefInit === "lambda"
                  ? // The value stays what it is; lowering copies it into the
                    // stack buffer / builds the closure in place.
                    valueId
                  : Conversion.MakeConversionOrThrow(
                      this.sr,
                      valueId,
                      variableSymbol.type,
                      this.currentContext.constraints,
                      s.sourceloc,
                      Conversion.Mode.Implicit,
                      inference?.unsafe ?? false
                    ))) ||
              null,
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty().with(variableSymbolId),
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.ExprStatement: {
        const [e, eId] = this.expr(s.expr, undefined);

        const typeUse = this.sr.typeUseNodes.get(e.type);
        if (Conversion.isNodiscardById(this.sr, typeUse.type)) {
          throw new CompilerError(
            `This expression produces a value of type '${Semantic.serializeTypeUse(this.sr, e.type)}' which must be handled`,
            s.sourceloc,
            HazeErrorCode.ThisExpressionProducesValueTypeWhichMustBe
          );
        }

        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ExprStatement,
            expr: eId,
            sourceloc: s.sourceloc,
          })[1],
          flow: e.flow,
          writes: e.writes,
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      case Collect.ENode.ForStatement: {
        if (s.comptime) {
          assert(
            false,
            "Comptime for loops are not implemented yet (comptime for-each is)"
          );
        }

        const loopCondition = s.loopCondition
          ? Conversion.MakeConversionOrThrow(
              this.sr,
              this.expr(s.loopCondition, {})[1],
              this.sr.b.boolType(),
              this.currentContext.constraints,
              s.sourceloc,
              Conversion.Mode.Implicit,
              false
            )
          : null;
        const loopIncrement = s.loopIncrement
          ? this.expr(s.loopIncrement, {})[1]
          : null;

        const {
          flow: bodyFlow,
          writes,
          scopeId,
        } = this.withinLoopBody(() =>
          this.makeAndElaborateBlockScope(s.body, {
            lastExprIsEmit: false,
            unsafe: inference?.unsafe,
          })
        );
        const flow = Semantic.FlowResult.empty();
        this.absorbLoopBodyFlow(flow, bodyFlow);

        if (s.initStatement) {
          const {
            flow: letStatementFlow,
            writes: letStatementWrites,
            statementId,
          } = this.elaborateStatement(s.initStatement, {});
          flow.addAll(letStatementFlow);
          writes.addAll(letStatementWrites);
          return {
            statementId: this.sr.b.addStatement(this.sr, {
              variant: Semantic.ENode.ForStatement,
              body: scopeId,
              initStatement: statementId,
              loopCondition: loopCondition,
              loopIncrement: loopIncrement,
              sourceloc: s.sourceloc,
            })[1],
            flow: flow,
            writes: writes,
          };
        }
        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ForStatement,
            body: scopeId,
            initStatement: null,
            loopCondition: loopCondition,
            loopIncrement: loopIncrement,
            sourceloc: s.sourceloc,
          })[1],
          flow: flow,
          writes: writes,
        };
      }

      // =================================================================================================================
      // =================================================================================================================
      // =================================================================================================================

      // See Collect.TupleDestructuringStatement: the hidden variable is bound
      // already, the names follow; this only checks that they fit.
      case Collect.ENode.TupleDestructuringStatement: {
        const [, tupleId] = this.expr(s.tuple, undefined);
        // The tuple as written: without the hidden binding's `const`.
        const tupleTypeText = Semantic.serializeTypeDef(
          this.sr,
          this.sr.typeUseNodes.get(
            this.resolveAlias(this.sr.exprNodes.get(tupleId).type)
          ).type
        );
        const tuple = this.tupleTypeOf(tupleId);
        if (!tuple) {
          throw new CompilerError(
            `Only a tuple can be destructured, not '${tupleTypeText}'`,
            s.sourceloc,
            HazeErrorCode.TupleDestructuringNotATuple
          );
        }
        if (tuple.elements.length !== s.nameCount) {
          throw new CompilerError(
            `Destructuring binds ${s.nameCount} ${s.nameCount === 1 ? "name" : "names"}, but '${tupleTypeText}' has ${tuple.elements.length} ${tuple.elements.length === 1 ? "element" : "elements"}`,
            s.sourceloc,
            HazeErrorCode.TupleDestructuringCountMismatch
          );
        }
        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ExprStatement,
            expr: this.sr.b.noneExpr()[1],
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        };
      }

      case Collect.ENode.ForEachStatement: {
        if (s.comptime) {
          const valueId = this.expr(s.value, undefined)[1];

          const getComptimeListItems = (
            exprId: Semantic.ExprId
          ): {
            items: Semantic.ExprId[];
            elementType: Semantic.TypeUseId;
          } | null => {
            const expr = this.sr.exprNodes.get(exprId);
            if (expr.variant === Semantic.ENode.ArrayLiteralExpr) {
              const arrayType = this.sr.typeDefNodes.get(
                this.sr.typeUseNodes.get(this.sr.e.resolveAlias(expr.type)).type
              );
              if (
                arrayType.variant !== Semantic.ENode.FixedArrayDatatype &&
                arrayType.variant !== Semantic.ENode.DynamicArrayDatatype
              ) {
                return null;
              }
              return {
                items: expr.elements,
                elementType: arrayType.datatype,
              };
            }

            if (expr.variant === Semantic.ENode.SymbolValueExpr) {
              const sym = this.sr.symbolNodes.get(expr.symbol);
              if (
                sym.variant === Semantic.ENode.VariableSymbol &&
                sym.comptimeValue
              ) {
                return getComptimeListItems(sym.comptimeValue);
              }
              return null;
            }

            if (
              expr.variant === Semantic.ENode.ComputedReadExpr ||
              expr.variant === Semantic.ENode.ReactiveReadExpr
            ) {
              return getComptimeListItems(expr.value);
            }

            return null;
          };

          const comptimeList = getComptimeListItems(valueId);
          if (comptimeList) {
            if (!this.sr.syntheticScopeToVariableMap.has(s.body)) {
              this.sr.syntheticScopeToVariableMap.set(s.body, new Map());
            }
            const syntheticMap = this.sr.syntheticScopeToVariableMap.get(
              s.body
            )!;

            const [_, loopValueSymbolId] = this.sr.b.addSymbol(this.sr, {
              variant: Semantic.ENode.VariableSymbol,
              comptime: true,
              comptimeValue: null,
              concrete: true,
              export: false,
              extern: EExternLanguage.None,
              requiresHoisting: false,
              memberOfStruct: null,
              mutability: EVariableMutability.Const,
              name: s.loopVariable,
              parentSymbolId: null,
              sourceloc: s.sourceloc,
              type: comptimeList.elementType,
              variableContext: EVariableContext.FunctionLocal,
            } satisfies Semantic.VariableSymbol);

            let loopIndex: undefined | Semantic.VariableSymbol;
            let loopIndexId: undefined | Semantic.SymbolId;
            if (s.indexVariable) {
              [loopIndex, loopIndexId] = this.sr.b.addSymbol(this.sr, {
                variant: Semantic.ENode.VariableSymbol,
                comptime: true,
                comptimeValue: null,
                concrete: true,
                export: false,
                extern: EExternLanguage.None,
                requiresHoisting: false,
                memberOfStruct: null,
                mutability: EVariableMutability.Const,
                name: s.indexVariable,
                parentSymbolId: null,
                sourceloc: s.sourceloc,
                type: makePrimitiveAvailable(
                  this.sr,
                  EPrimitive.int,
                  EDatatypeMutability.Const,
                  s.sourceloc
                ),
                variableContext: EVariableContext.FunctionLocal,
              } satisfies Semantic.VariableSymbol);
            }

            const resultWrites = Semantic.WriteResult.empty();
            const resultFlow = Semantic.FlowResult.fallthrough();
            const allScopes: Semantic.StatementId[] = [];
            // The map belongs to the body's collected scope, which every
            // instantiation of the enclosing function shares: a call in the
            // body can elaborate another instantiation and so this same loop,
            // nested. Each iteration puts back what was bound before it, so
            // the nested loop leaves the outer iteration's variables intact.
            const outerLoopValue = syntheticMap.get(s.loopVariable);
            const outerLoopIndex = s.indexVariable
              ? syntheticMap.get(s.indexVariable)
              : undefined;
            const restoreBindings = () => {
              if (outerLoopValue === undefined) {
                syntheticMap.delete(s.loopVariable);
              } else {
                syntheticMap.set(s.loopVariable, outerLoopValue);
              }
              if (s.indexVariable) {
                if (outerLoopIndex === undefined) {
                  syntheticMap.delete(s.indexVariable);
                } else {
                  syntheticMap.set(s.indexVariable, outerLoopIndex);
                }
              }
            };

            for (let i = 0; i < comptimeList.items.length; i++) {
              const loopValueSymbol =
                this.sr.symbolNodes.get(loopValueSymbolId);
              assert(loopValueSymbol.variant === Semantic.ENode.VariableSymbol);
              loopValueSymbol.comptimeValue = comptimeList.items[i];
              syntheticMap.set(s.loopVariable, loopValueSymbolId);

              if (s.indexVariable) {
                assert(loopIndexId && loopIndex);
                loopIndex.comptimeValue = this.sr.b.literalValue(
                  {
                    type: EPrimitive.int,
                    unit: null,
                    value: BigInt(i),
                  },
                  s.sourceloc
                )[1];
                syntheticMap.set(s.indexVariable, loopIndexId);
              }

              const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
                s.body,
                {
                  lastExprIsEmit: false,
                  unsafe: inference?.unsafe,
                }
              );
              resultFlow.addAll(flow);
              resultWrites.addAll(writes);

              restoreBindings();

              allScopes.push(
                this.sr.b.exprStatement(
                  this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
                )[1]
              );
            }

            resultFlow.add(Semantic.FlowType.Fallthrough);

            return {
              statementId: this.sr.b.exprStatement(
                this.sr.b.blockScopeExpr(
                  this.sr.b.blockScope(
                    allScopes,
                    this.sr.b.noneExpr()[1],
                    s.sourceloc
                  )[1],
                  resultFlow,
                  resultWrites
                )[1]
              )[1],
              flow: resultFlow,
              writes: resultWrites,
            };
          }

          const comptimeTuple = this.tupleTypeOf(valueId);
          if (comptimeTuple) {
            return this.comptimeForEachOverTuple(
              s,
              valueId,
              comptimeTuple,
              inference
            );
          }

          const r = EvalCTFE(this.sr, valueId);
          if (!r.ok) {
            throw new CompilerError(
              r.error,
              s.sourceloc,
              HazeErrorCode.CtfeStatementEvaluationFailed
            );
          }
          const comptimeValue = r.value[0];
          if (comptimeValue.variant !== Semantic.ENode.SymbolValueExpr) {
            throw new CompilerError(
              "For each loop over something other than a parameter pack is not implemented yet",
              s.sourceloc,
              HazeErrorCode.EachLoopOverSomethingOtherThanParameterPack
            );
          }
          const comptimeExpr = this.sr.typeDefNodes.get(
            this.sr.typeUseNodes.get(comptimeValue.type).type
          );
          if (comptimeExpr.variant !== Semantic.ENode.ParameterPackDatatype) {
            throw new CompilerError(
              "For each loop over something other than a parameter pack is not implemented yet",
              s.sourceloc,
              HazeErrorCode.EachLoopOverSomethingOtherThanParameterPack2
            );
          }

          if (!this.sr.syntheticScopeToVariableMap.has(s.body)) {
            this.sr.syntheticScopeToVariableMap.set(s.body, new Map());
          }
          const syntheticMap = this.sr.syntheticScopeToVariableMap.get(s.body)!;

          assert(comptimeExpr.parameters);

          let loopIndex: undefined | Semantic.VariableSymbol;
          let loopIndexId: undefined | Semantic.SymbolId;
          if (s.indexVariable) {
            [loopIndex, loopIndexId] = this.sr.b.addSymbol(this.sr, {
              variant: Semantic.ENode.VariableSymbol,
              comptime: true,
              comptimeValue: null,
              concrete: true,
              export: false,
              extern: EExternLanguage.None,
              requiresHoisting: false,
              memberOfStruct: null,
              mutability: EVariableMutability.Const,
              name: s.indexVariable,
              parentSymbolId: null,
              sourceloc: s.sourceloc,
              type: makePrimitiveAvailable(
                this.sr,
                EPrimitive.int,
                EDatatypeMutability.Const,
                s.sourceloc
              ),
              variableContext: EVariableContext.FunctionLocal,
            } satisfies Semantic.VariableSymbol);
          }

          const resultWrites = Semantic.WriteResult.empty();
          const resultFlow = Semantic.FlowResult.fallthrough();
          const allScopes: Semantic.StatementId[] = [];
          // As for the list above: put back what an outer elaboration of this
          // same loop had bound, rather than deleting it.
          const outerLoopValue = syntheticMap.get(s.loopVariable);
          const outerLoopIndex = s.indexVariable
            ? syntheticMap.get(s.indexVariable)
            : undefined;
          for (let i = 0; i < comptimeExpr.parameters.length; i++) {
            const semanticParamId = comptimeExpr.parameters[i];
            const paramValue = this.sr.symbolNodes.get(semanticParamId);
            assert(paramValue.variant === Semantic.ENode.VariableSymbol);
            assert(paramValue.type);

            // Each iteration is a distinct scope with distinct bindings, so
            // anything cached per-scope inside the body must not be shared
            // with the previous one (§1.6).
            this.comptimeUnrollGeneration++;
            syntheticMap.set(s.loopVariable, semanticParamId);
            const crossedLambda = this.packAccessCrossedLambda.get(valueId);
            if (crossedLambda) {
              this.addCaptureToLambda(
                crossedLambda,
                this.sr.b.symbolValue(semanticParamId, s.sourceloc)[1],
                semanticParamId
              );
            }
            if (s.indexVariable) {
              assert(loopIndexId && loopIndex);
              loopIndex.comptimeValue = this.sr.b.literalValue(
                {
                  type: EPrimitive.int,
                  unit: null,
                  value: BigInt(i),
                },
                s.sourceloc
              )[1];
              syntheticMap.set(s.indexVariable, loopIndexId);
            }
            const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
              s.body,
              {
                lastExprIsEmit: false,
                unsafe: inference?.unsafe,
              }
            );
            resultFlow.addAll(flow);
            resultWrites.addAll(writes);
            if (s.indexVariable) {
              if (outerLoopIndex === undefined) {
                syntheticMap.delete(s.indexVariable);
              } else {
                syntheticMap.set(s.indexVariable, outerLoopIndex);
              }
            }
            if (outerLoopValue === undefined) {
              syntheticMap.delete(s.loopVariable);
            } else {
              syntheticMap.set(s.loopVariable, outerLoopValue);
            }

            allScopes.push(
              this.sr.b.exprStatement(
                this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
              )[1]
            );
          }

          resultFlow.add(Semantic.FlowType.Fallthrough);

          return {
            statementId: this.sr.b.exprStatement(
              this.sr.b.blockScopeExpr(
                this.sr.b.blockScope(
                  allScopes,
                  this.sr.b.noneExpr()[1],
                  s.sourceloc
                )[1],
                resultFlow,
                resultWrites
              )[1]
            )[1],
            flow: resultFlow,
            writes: resultWrites,
          };
        }
        // Runtime for-each loop: for element in array {}
        // Elaborate to semantic ForEachStatement, let lowering handle conversion to for-loop

        // Step 1: Elaborate the array expression. Transparently unwrap any
        // number of Reactive/ShallowReactive/Computed layers around the
        // iterable itself, so `for x in someReactiveArray` works directly
        // without requiring the caller to unwrap/cast it first -- exactly
        // the same unwrap every other usage site (binary ops, member
        // access, function arguments, ...) already gets for free.
        let [arrayExpr, arrayExprId] = this.expr(s.value, undefined);
        arrayExprId = this.unwrapReactiveOrComputedIfPossible(arrayExprId);
        arrayExpr = this.sr.exprNodes.get(arrayExprId);
        const arrayTypeUse = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(arrayExpr.type)
        );
        const arrayType = this.sr.typeDefNodes.get(arrayTypeUse.type);

        const loopTuple = this.tupleTypeOf(arrayExprId);
        if (loopTuple) {
          return this.forEachOverTuple(s, arrayExprId, loopTuple, inference);
        }

        // Step 2: Validate it's an array and extract element type
        if (
          arrayType.variant !== Semantic.ENode.FixedArrayDatatype &&
          arrayType.variant !== Semantic.ENode.DynamicArrayDatatype
        ) {
          throw new CompilerError(
            `For-each loop requires an array type, but got '${Semantic.serializeTypeUse(this.sr, arrayExpr.type)}'`,
            s.sourceloc,
            HazeErrorCode.EachLoopRequiresArrayTypeButGot
          );
        }

        // A deep reactive array (rx.reactive<[]T>()) promotes its element
        // type to Reactive<T> so subscript reads/writes stay individually
        // trackable (see makeReactiveDatatypeAvailable) -- but the loop body
        // should see a plain, already-read T, matching every other
        // reactive-unwrap usage site. Peel any Reactive/ShallowReactive/
        // Computed layers off the element type here for the loop variable's
        // declared type; Lower.ts's ForEachStatement handling mirrors this
        // exact peel to emit the matching read(s) for the per-iteration value.
        let elementTypeUse = arrayType.datatype;
        {
          let elementTypeDef = this.sr.typeDefNodes.get(
            this.sr.typeUseNodes.get(this.sr.e.resolveAlias(elementTypeUse))
              .type
          );
          while (
            elementTypeDef.variant === Semantic.ENode.ReactiveDatatype ||
            elementTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype ||
            elementTypeDef.variant === Semantic.ENode.ComputedDatatype
          ) {
            elementTypeUse = elementTypeDef.wrappedType;
            elementTypeDef = this.sr.typeDefNodes.get(
              this.sr.typeUseNodes.get(this.sr.e.resolveAlias(elementTypeUse))
                .type
            );
          }
        }

        // The loop variable is a copy of each element. For nocopy elements
        // that is a second binding (§9.2); they are used in place through
        // `arr[i]` instead (§8). A `_` loop variable binds nothing.
        if (
          !s.loopVariableIsPlaceholder &&
          Conversion.isNocopyUse(this.sr, elementTypeUse)
        ) {
          throw new CompilerError(
            `'for ${s.loopVariable} in ...' would copy every element, and '${Semantic.serializeTypeUse(this.sr, elementTypeUse)}' is 'nocopy'. Iterate by index and use the elements in place: 'for (let i = 0; i < arr.length; i++) { arr[i]... }'.`,
            s.sourceloc,
            HazeErrorCode.NocopySecondBinding
          );
        }

        // Step 3: Create loop variable (element) with the array's element type
        const [_, loopVariableId] = this.sr.b.addSymbol(this.sr, {
          variant: Semantic.ENode.VariableSymbol,
          comptime: false,
          comptimeValue: null,
          concrete: true,
          requiresHoisting: false,
          export: false,
          extern: EExternLanguage.None,
          memberOfStruct: null,
          mutability: EVariableMutability.Const,
          name: s.loopVariable,
          parentSymbolId: null,
          sourceloc: s.sourceloc,
          type: elementTypeUse,
          variableContext: EVariableContext.FunctionLocal,
        });

        // Step 4: Create index variable if specified
        let indexVariableId: Semantic.SymbolId | null = null;
        if (s.indexVariable) {
          indexVariableId = this.sr.b.addSymbol(this.sr, {
            variant: Semantic.ENode.VariableSymbol,
            comptime: false,
            comptimeValue: null,
            concrete: true,
            export: false,
            extern: EExternLanguage.None,
            memberOfStruct: null,
            mutability: EVariableMutability.Const,
            name: s.indexVariable,
            parentSymbolId: null,
            sourceloc: s.sourceloc,
            requiresHoisting: false,
            type: makePrimitiveAvailable(
              this.sr,
              EPrimitive.int,
              EDatatypeMutability.Const,
              s.sourceloc
            ),
            variableContext: EVariableContext.FunctionLocal,
          })[1];
        }

        // Step 5: Register variables in synthetic scope map so they're available in body
        if (!this.sr.syntheticScopeToVariableMap.has(s.body)) {
          this.sr.syntheticScopeToVariableMap.set(s.body, new Map());
        }
        const syntheticMap = this.sr.syntheticScopeToVariableMap.get(s.body)!;
        syntheticMap.set(s.loopVariable, loopVariableId);
        if (s.indexVariable && indexVariableId) {
          syntheticMap.set(s.indexVariable, indexVariableId);
        }

        // Step 6: Elaborate the loop body
        const {
          flow: bodyFlow,
          writes,
          scopeId,
        } = this.withinLoopBody(() =>
          this.makeAndElaborateBlockScope(s.body, {
            lastExprIsEmit: false,
            unsafe: inference?.unsafe,
          })
        );

        // Step 7: Clean up synthetic scope
        syntheticMap.delete(s.loopVariable);
        if (s.indexVariable) {
          syntheticMap.delete(s.indexVariable);
        }

        // Step 8: Emit ForEachStatement in clean semantic form
        // Lowering will convert this to a traditional for-loop, where the index
        // increment stays in the for-increment clause -- so a `continue` in the
        // body still advances the iteration and cannot loop forever.
        const flow = Semantic.FlowResult.empty();
        this.absorbLoopBodyFlow(flow, bodyFlow);

        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.ForEachStatement,
            arrayExpr: arrayExprId,
            loopVariable: loopVariableId,
            indexVariable: indexVariableId,
            body: scopeId,
            sourceloc: s.sourceloc,
          })[1],
          flow: flow,
          writes: writes,
        };
      }

      case Collect.ENode.RaiseStatement: {
        const [e, eId] = s.expr
          ? this.expr(s.expr, undefined)
          : this.sr.b.noneExpr();

        if (!this.inAttemptExpr) {
          throw new CompilerError(
            `A 'raise' statement can only be used in conjunction with a attempt/else construct, no corresponding construct for this statement is found`,
            s.sourceloc,
            HazeErrorCode.RaiseStatementCanOnlyBeUsedConjunctionWith
          );
        }

        const expr = this.sr.exprNodes.get(this.inAttemptExpr);
        assert(expr.variant === Semantic.ENode.AttemptExpr);
        expr.errorTypesCaught.add(e.type);

        return {
          statementId: this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.RaiseStatement,
            expr: eId,
            toAttemptExpr: this.inAttemptExpr,
            sourceloc: s.sourceloc,
          })[1],
          flow: Semantic.FlowResult.empty().with(Semantic.FlowType.Raise),
          writes: Semantic.WriteResult.empty(),
        };
      }

      default:
        assert(false);
    }
  }

  applyBinaryExprConstraints(
    constraints: ConstraintSet,
    exprId: Semantic.ExprId,
    literalExprId: Semantic.ExprId,
    operation: EBinaryOperation
  ) {
    const expr = this.sr.exprNodes.get(exprId);
    const literalExpr = this.sr.exprNodes.get(literalExprId);
    assert(literalExpr.variant === Semantic.ENode.LiteralExpr);

    if (
      literalExpr.literal.type !== EPrimitive.i8 &&
      literalExpr.literal.type !== EPrimitive.i16 &&
      literalExpr.literal.type !== EPrimitive.i32 &&
      literalExpr.literal.type !== EPrimitive.i64 &&
      literalExpr.literal.type !== EPrimitive.int &&
      literalExpr.literal.type !== EPrimitive.usize &&
      literalExpr.literal.type !== EPrimitive.u8 &&
      literalExpr.literal.type !== EPrimitive.u16 &&
      literalExpr.literal.type !== EPrimitive.u32 &&
      literalExpr.literal.type !== EPrimitive.u64
    ) {
      return;
    }

    switch (operation) {
      case EBinaryOperation.Equal:
      case EBinaryOperation.NotEqual:
      case EBinaryOperation.GreaterEqual:
      case EBinaryOperation.GreaterThan:
      case EBinaryOperation.LessEqual:
      case EBinaryOperation.LessThan: {
        const path = this.extractConstraintPath(exprId);
        if (path) {
          constraints.addPath(path, {
            kind: "comparison",
            operation: operation,
            value: literalExprId,
          });
          return;
        }

        if (expr.variant === Semantic.ENode.SymbolValueExpr) {
          const symbol = this.sr.symbolNodes.get(expr.symbol);
          if (
            symbol.variant !== Semantic.ENode.VariableSymbol ||
            !symbol.type
          ) {
            return;
          }
          constraints.add({
            constraintValue: {
              kind: "comparison",
              operation: operation,
              value: literalExprId,
            },
            variableSymbol: expr.symbol,
          });
        }
        break;
      }

      default:
        break;
    }
  }

  extractConstraintPath(exprId: Semantic.ExprId): ConstraintPath | null {
    return this.sr.b.extractConstraintPath(exprId);
  }

  /**
   * What the condition `exprId` tells about values when it is true and when
   * it is false (see ConditionFacts).
   */
  conditionFacts(exprId: Semantic.ExprId): ConditionFacts {
    const expr = this.sr.exprNodes.get(exprId);
    const resolvedExprTypeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(expr.type)).type
    );

    if (
      expr.variant === Semantic.ENode.ExplicitCastExpr &&
      Conversion.isBoolean(
        this.sr,
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(expr.type)).type
      )
    ) {
      return this.conditionFacts(expr.expr);
    }

    if (
      expr.variant === Semantic.ENode.UnaryExpr &&
      expr.operation === EUnaryOperation.Negate
    ) {
      return this.conditionFacts(expr.expr).not();
    }

    // The facts of a leaf condition, which hold exactly when it is true.
    const constraints = ConstraintSet.empty();

    if (expr.variant === Semantic.ENode.BinaryExpr) {
      if (expr.operation === EBinaryOperation.BoolAnd) {
        return this.conditionFacts(expr.left).and(
          this.conditionFacts(expr.right)
        );
      }
      if (expr.operation === EBinaryOperation.BoolOr) {
        return this.conditionFacts(expr.left).or(
          this.conditionFacts(expr.right)
        );
      }
      const rightValue = EvalCTFE(this.sr, expr.right);
      if (
        rightValue.ok &&
        rightValue.value[0].variant === Semantic.ENode.LiteralExpr
      ) {
        this.applyBinaryExprConstraints(
          constraints,
          expr.left,
          rightValue.value[1],
          expr.operation
        );
        return ConditionFacts.leaf(constraints);
      }

      const leftValue = EvalCTFE(this.sr, expr.left);
      if (
        leftValue.ok &&
        leftValue.value[0].variant === Semantic.ENode.LiteralExpr
      ) {
        this.applyBinaryExprConstraints(
          constraints,
          expr.right,
          leftValue.value[1],
          expr.operation
        );
      }
      return ConditionFacts.leaf(constraints);
    }

    if (expr.variant === Semantic.ENode.UnionTagCheckExpr) {
      let unionExpr = this.sr.exprNodes.get(expr.expr);

      // If the union expression has been narrowed (wrapped in UnionToUnionCastExpr), unwrap it
      while (
        unionExpr.variant === Semantic.ENode.UnionToUnionCastExpr &&
        unionExpr.castComesFromNarrowingAndMayBeUnwrapped
      ) {
        unionExpr = this.sr.exprNodes.get(unionExpr.expr);
      }

      // Try to extract constraint path (handles variables, members, and subscripts)
      const path = this.extractConstraintPath(expr.expr);
      if (path) {
        for (const comparisonType of expr.comparisonTypesAnd) {
          const resolved = this.sr.e.resolveAlias(comparisonType);
          constraints.addPath(path, {
            kind: "union",
            operation: expr.invertCheck ? "isNot" : "is",
            typeDef: this.sr.typeUseNodes.get(resolved).type,
          });
        }
      }

      // Legacy: also add symbol-based constraint for backward compatibility
      if (unionExpr.variant === Semantic.ENode.SymbolValueExpr) {
        for (const comparisonType of expr.comparisonTypesAnd) {
          const resolved = this.sr.e.resolveAlias(comparisonType);
          constraints.add({
            constraintValue: {
              kind: "union",
              operation: expr.invertCheck ? "isNot" : "is",
              typeDef: this.sr.typeUseNodes.get(resolved).type,
            },
            variableSymbol: unionExpr.symbol,
          });
        }
      }
    }

    // Boolean context narrowing: if (expr) where expr is union with null/none
    if (resolvedExprTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype) {
      const memberDefs = resolvedExprTypeDef.members.map((m) => {
        const resolved = this.sr.e.resolveAlias(m);
        return this.sr.typeUseNodes.get(resolved).type;
      });
      const path = this.extractConstraintPath(exprId);

      if (path) {
        if (memberDefs.includes(this.sr.b.nullTypeDef())) {
          constraints.addPath(path, {
            kind: "union",
            operation: "isNot",
            typeDef: this.sr.b.nullTypeDef(),
          });
        }
        if (memberDefs.includes(this.sr.b.noneTypeDef())) {
          constraints.addPath(path, {
            kind: "union",
            operation: "isNot",
            typeDef: this.sr.b.noneTypeDef(),
          });
        }
      }

      // Legacy: keep symbol-based constraints for backward compatibility
      if (expr.variant === Semantic.ENode.SymbolValueExpr) {
        if (memberDefs.includes(this.sr.b.nullTypeDef())) {
          constraints.add({
            constraintValue: {
              kind: "union",
              operation: "isNot",
              typeDef: this.sr.b.nullTypeDef(),
            },
            variableSymbol: expr.symbol,
          });
        }
        if (memberDefs.includes(this.sr.b.noneTypeDef())) {
          constraints.add({
            constraintValue: {
              kind: "union",
              operation: "isNot",
              typeDef: this.sr.b.noneTypeDef(),
            },
            variableSymbol: expr.symbol,
          });
        }
      }
    }

    if (
      expr.variant === Semantic.ENode.SymbolValueExpr &&
      resolvedExprTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      const okTag = resolvedExprTypeDef.members.find((m) => m.tag === "Ok");
      const errTag = resolvedExprTypeDef.members.find((m) => m.tag === "Err");
      if (okTag && errTag) {
        const path = this.extractConstraintPath(exprId);
        if (path) {
          const okResolved = this.sr.e.resolveAlias(okTag.type);
          constraints.addPath(path, {
            kind: "union",
            operation: "is",
            typeDef: this.sr.typeUseNodes.get(okResolved).type,
          });
        }
        // Legacy
        const okResolved2 = this.sr.e.resolveAlias(okTag.type);
        constraints.add({
          constraintValue: {
            kind: "union",
            operation: "is",
            typeDef: this.sr.typeUseNodes.get(okResolved2).type,
          },
          variableSymbol: expr.symbol,
        });
      }
    }

    return ConditionFacts.leaf(constraints);
  }

  /**
   * Build a fresh anonymous struct type from an untyped `{ ... }` literal.
   *
   * Every element must be named: a positional element has no member name to
   * give the shape, and there is no declared type here to take one from.
   */
  anonymousStructFromLiteral(
    elements: readonly Semantic.ResolvedLiteralElement[],
    sourceloc: SourceLoc,
    inference: Semantic.Inference
  ): Semantic.TypeUseId {
    const [struct, structId] = this.sr.b.addType<Semantic.StructDatatypeDef>(
      this.sr,
      {
        variant: Semantic.ENode.StructDatatype,
        anonymous: true,
        name: "",
        noemit: false,
        generics: [],
        opaque: false,
        plain: false,
        reactiveClone: false,
        refByDefault: false,
        nocopy: false,
        export: false,
        extern: EExternLanguage.None,
        members: [],
        membersBuilt: true,
        membersFinalized: true,
        memberDefaultValues: [],
        memberAnnotations: [],
        methods: [],
        methodsInProgress: false,
        methodsFinalized: true,
        nestedStructs: [],
        parentSymbolId: null,
        sourceloc: sourceloc,
        concrete: true,
        originalCollectedDefinition: -1 as Collect.TypeDefId,
        originalCollectedSymbol: -1 as Collect.SymbolId,
        annotations: [],
      }
    );

    for (const element of elements) {
      if (element.key === null) {
        throw new CompilerError(
          "A struct literal with no inferable type must name every member: there is nothing here to take the names from.",
          element.sourceloc ?? sourceloc,
          HazeErrorCode.ThisStructAnonymousAndMustBeTypeInferred
        );
      }
      const [valueExpr] =
        element.value.kind === "semantic"
          ? [this.sr.exprNodes.get(element.value.id)]
          : this.expr(element.value.id, inference);
      const memberId = this.sr.b.addSymbol(this.sr, {
        variant: Semantic.ENode.VariableSymbol,
        comptime: false,
        comptimeValue: null,
        concrete: true,
        export: false,
        extern: EExternLanguage.None,
        requiresHoisting: false,
        memberOfStruct: structId,
        mutability: EVariableMutability.Default,
        name: element.key,
        parentSymbolId: null,
        sourceloc: element.sourceloc ?? sourceloc,
        type: valueExpr.type,
        variableContext: EVariableContext.MemberOfStruct,
      } satisfies Semantic.VariableSymbol)[1];
      struct.members.push(memberId);
    }

    return makeTypeUse(
      this.sr,
      this.internAnonymousStruct(structId),
      EDatatypeMutability.Default,
      EStorageClass.Value,
      sourceloc
    )[1];
  }

  /**
   * §6.1: process a literal's elements left to right into an ordered map.
   *
   *   a named element `b: 0`   sets `b`
   *   a spread `...bar`        sets every member of bar's TYPE, in that type's
   *                            declared order, each to `bar.<member>`
   *   a later element setting the same name REPLACES the earlier one
   *
   * Last write wins, exactly as in JavaScript. The accumulated map is then the
   * literal's member set and the ordinary rules take over -- constructed as the
   * inferred target, or materialised as an anonymous struct when nothing is
   * inferable (§3.4). Because the member set is computed here, §5's
   * discrimination sees the post-spread members and needs to know nothing about
   * spreading at all.
   *
   * A spread desugars completely: `{ ...bar, b: 0 }` becomes `{ a: bar.a, b: 0 }`,
   * so `Lower` and `Codegen` need no changes -- there is no runtime spread,
   * exactly as pack spread already desugars to `pack[i]`.
   */
  resolveLiteralElements(
    elements: readonly Collect.AggregateLiteralElement[],
    inference: Semantic.Inference,
    /**
     * Filled with one `let <temp> = <source>;` per spread. The caller must
     * execute these before the literal: §6.3 requires the source to be
     * evaluated EXACTLY ONCE, in position, even if every one of its members is
     * later overwritten -- `{ ...f(), a: 0, b: 0 }` still calls f(). Without a
     * temporary the call is duplicated once per member, and a fully shadowed
     * spread disappears entirely along with its side effects.
     */
    spreadBindings?: Semantic.StatementId[]
  ): Semantic.ResolvedLiteralElement[] {
    // Positional elements (an array literal) have no member names to build a
    // map out of, and no spread to resolve. Left exactly as written.
    if (elements.every((e) => !e.spread && e.key === null)) {
      return elements.map((e) => ({
        key: e.key,
        value: { kind: "collect", id: e.value },
        written: true,
        sourceloc: e.sourceloc,
      }));
    }

    const resolved: Semantic.ResolvedLiteralElement[] = [];
    const indexByKey = new Map<string, number>();

    const set = (element: Semantic.ResolvedLiteralElement) => {
      if (element.key === null) {
        resolved.push(element);
        return;
      }
      const existing = indexByKey.get(element.key);
      if (existing !== undefined) {
        // §6.2: overwriting a member the programmer WROTE OUT discards their
        // value, so writing it was pointless. Overwriting one a spread
        // contributed is the entire point of spreading and never warns --
        // `{ ...defaults, ...overrides }` is its most common use, and warning
        // there would make the feature unusable.
        if (resolved[existing].written) {
          printWarningMessage(
            `'${element.key}' is overwritten later in this literal and has no effect.${
              element.written
                ? " Remove it, or keep only the one you meant."
                : " Remove it, or move it after the spread if it was meant as the override."
            }`,
            resolved[existing].sourceloc,
            HazeErrorCode.MemberOverwrittenHasNoEffect
          );
        }
        resolved[existing] = element;
        return;
      }
      indexByKey.set(element.key, resolved.length);
      resolved.push(element);
    };

    for (const element of elements) {
      if (!element.spread) {
        set({
          key: element.key,
          value: { kind: "collect", id: element.value },
          written: true,
          sourceloc: element.sourceloc,
        });
        continue;
      }

      // The source is elaborated ONCE, here, in position -- even if every one
      // of its members is later overwritten. `{ ...f(), a: 0, b: 0 }` still
      // calls f(); eliding a fully shadowed spread would drop its side effects.
      const [sourceExpr, sourceExprId] = this.expr(element.value, inference);
      const sourceUse = this.sr.typeUseNodes.get(
        this.resolveAlias(sourceExpr.type)
      );
      const sourceDef = this.sr.typeDefNodes.get(sourceUse.type);

      if (sourceDef.variant !== Semantic.ENode.StructDatatype) {
        throw new CompilerError(
          `Only a struct can be spread into a literal; '${Semantic.serializeTypeUse(this.sr, sourceExpr.type)}' is not one. (Array spreading is a separate feature.)`,
          element.sourceloc,
          HazeErrorCode.SpreadOfNonStruct
        );
      }
      if (sourceDef.opaque) {
        throw new CompilerError(
          `'${Semantic.serializeTypeDef(this.sr, sourceUse.type)}' is opaque and exposes no member set to spread.`,
          element.sourceloc,
          HazeErrorCode.SpreadOfOpaqueStruct
        );
      }
      // Spreading copies every member out of the source: for a nocopy value
      // that is a second binding (§9.2), unless the source is a fresh value.
      // Out of a ref/stackref it duplicates an object that keeps existing, so
      // it is rejected even from a temporary (as `let x: W = someRef` is).
      //
      // This closes the spread, not field access: `W { n: a.n }` still
      // rebuilds a nocopy value from its members one by one. Preventing that
      // needs private fields, which do not exist yet; until then the stdlib's
      // nocopy types rely on `opaque` and on not being used adversarially.
      if (
        Conversion.isNocopyType(this.sr, sourceUse.type) &&
        (sourceUse.storage !== EStorageClass.Value ||
          !Conversion.isFreshValue(this.sr, sourceExprId))
      ) {
        throw new CompilerError(
          `'${Semantic.serializeTypeUse(this.sr, sourceExpr.type)}' is 'nocopy': spreading it would copy it into a second value. Spread a freshly constructed value, or reference the existing one instead.`,
          element.sourceloc,
          HazeErrorCode.NocopySecondBinding
        );
      }

      // Bind the source to a temporary and read the members off THAT, so it is
      // evaluated exactly once however many members it contributes and however
      // many of them are later overwritten (§6.3, §6.5).
      let readFromId = sourceExprId;
      if (spreadBindings) {
        const tempName = makeTempName();
        const [, tempVariableId] = this.sr.b.addSymbol(this.sr, {
          variant: Semantic.ENode.VariableSymbol,
          comptime: false,
          comptimeValue: null,
          concrete: false,
          export: false,
          extern: EExternLanguage.None,
          memberOfStruct: null,
          mutability: EVariableMutability.Default,
          requiresHoisting: false,
          name: tempName,
          sourceloc: element.sourceloc,
          parentSymbolId: null,
          type: sourceExpr.type,
          variableContext: EVariableContext.FunctionLocal,
        });
        spreadBindings.push(
          this.sr.b.addStatement(this.sr, {
            variant: Semantic.ENode.VariableStatement,
            name: tempName,
            comptime: false,
            sourceloc: element.sourceloc,
            value: sourceExprId,
            intrinsicTakeAddrOfValue: false,
            stackrefInit: null,
            variableSymbol: tempVariableId,
          })[1]
        );
        readFromId = this.sr.b.symbolValue(
          tempVariableId,
          element.sourceloc
        )[1];
      }
      const readFrom = this.sr.exprNodes.get(readFromId);

      for (const memberId of sourceDef.members) {
        const member = this.sr.symbolNodes.get(memberId);
        if (member.variant !== Semantic.ENode.VariableSymbol) {
          continue;
        }
        assert(member.type);
        const accessId = this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.MemberAccessExpr,
          instanceIds: [...readFrom.instanceIds],
          expr: readFromId,
          memberName: member.name,
          type: member.type,
          sourceloc: element.sourceloc,
          isTemporary: true,
          flow: readFrom.flow,
          writes: readFrom.writes,
        })[1];
        set({
          key: member.name,
          value: { kind: "semantic", id: accessId },
          // Contributed by a spread, not written out: a later element may
          // replace it silently.
          written: false,
          sourceloc: element.sourceloc,
        });
      }
    }

    return resolved;
  }

  /**
   * `[...arr]` is a separate feature and out of scope (§6.3), so a spread that
   * turns out to be building an ARRAY is rejected rather than silently ignored.
   */
  rejectSpreadIntoArray(structInst: Collect.AggregateLiteralExpr): void {
    const spread = structInst.elements.find((e) => e.spread);
    if (spread) {
      throw new CompilerError(
        "'...' cannot spread into an array literal; only a struct literal accepts a spread.",
        spread.sourceloc,
        HazeErrorCode.SpreadOfNonStruct
      );
    }
  }

  structInstantiation(
    structInst: Collect.AggregateLiteralExpr,
    inference: Semantic.Inference
  ): readonly [Semantic.Expression, Semantic.ExprId] {
    const [expr, exprId] = this.structInstantiationInner(structInst, inference);
    const bindings = this.pendingSpreadBindings.pop();
    if (bindings === undefined || bindings.length === 0) {
      return [expr, exprId];
    }
    // The spread sources have to be evaluated before the literal is built, and
    // exactly once (§6.3). A block scope is the vehicle: `{ let t = f(); <the
    // literal, reading t> }`. There is still no runtime spread -- the literal
    // itself is the same per-member struct literal it would have been.
    const [, blockId] = this.sr.b.blockScope(
      bindings,
      exprId,
      structInst.sourceloc
    );
    const [blockExpr, blockExprId] = this.sr.b.blockScopeExpr(
      blockId,
      expr.flow,
      expr.writes
    );
    blockExpr.type = expr.type;
    blockExpr.instanceIds = [
      ...expr.instanceIds,
    ] as typeof blockExpr.instanceIds;
    return [blockExpr, blockExprId];
  }

  /** Spread bindings collected by the structInstantiation currently running. */
  private pendingSpreadBindings: Semantic.StatementId[][] = [];

  private structInstantiationInner(
    structInst: Collect.AggregateLiteralExpr,
    inference: Semantic.Inference
  ) {
    // §6.1 first: the literal's member set is what everything below decides
    // against -- which candidate it discriminates to (§5), which members the
    // target still needs, and, with nothing to infer from, what shape it makes
    // for itself. Spreading is resolved before any of that, so none of it has
    // to know spreading exists.
    const spreadBindings: Semantic.StatementId[] = [];
    this.pendingSpreadBindings.push(spreadBindings);
    const elements = this.resolveLiteralElements(
      structInst.elements,
      inference,
      spreadBindings
    );

    let structId = undefined as Semantic.TypeUseId | undefined;
    if (structInst.structType) {
      structId = this.withContext(
        {
          context: Semantic.isolateElaborationContext(this.currentContext, {
            currentScope: this.currentContext.currentScope,
            genericsScope: this.currentContext.currentScope,
            constraints: this.currentContext.constraints,
            instanceDeps: {
              instanceDependsOn: new Map(),
              structMembersDependOn: new Map(),
              symbolDependsOn: new Map(),
            },
          }),
          inAttemptExpr: null,
          inFunction: null,
        },
        () => this.elaborateDatatype(structInst.structType!)
      );
    } else if (inference?.gonnaInstantiateStructWithType) {
      structId = inference?.gonnaInstantiateStructWithType;
    }

    if (!structId) {
      // Nothing to infer from, so the literal makes its own type: a fresh
      // anonymous struct built from the members it actually has (§3.4). This
      // is what turns `let foo = { x: 0, y: 0 };` from an error into a
      // perfectly ordinary declaration.
      //
      // Only when there is genuinely NO context. An inferred target that
      // cannot be satisfied stays an error rather than silently falling back
      // to a different type -- falling back there would replace a precise
      // "this member does not exist" with a mystifying type mismatch later.
      structId = this.anonymousStructFromLiteral(
        elements,
        structInst.sourceloc,
        inference
      );
    }

    const struct = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.sr.e.resolveAlias(structId)).type
    );
    if (struct.variant === Semantic.ENode.StructDatatype) {
      return this.makeStructLiteral(
        structId,
        elements,
        structInst.allocator
          ? this.expr(structInst.allocator, undefined)[1]
          : null,
        structInst.sourceloc,
        inference
      );
    }

    if (struct.variant === Semantic.ENode.UntaggedUnionDatatype) {
      const isNullOrNone = (typeUseId: Semantic.TypeUseId): boolean => {
        const def = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(typeUseId).type
        );
        if (def.variant !== Semantic.ENode.PrimitiveDatatype) {
          return false;
        }
        return (
          def.primitive === EPrimitive.none || def.primitive === EPrimitive.null
        );
      };

      const nonNullMembers = struct.members.filter((m) => !isNullOrNone(m));

      // §5.1: with more than one struct member in the union, the literal's own
      // members decide which one it is. Unions and overload sets are treated
      // identically at this level -- the same exactly-one-match rule, and the
      // same hard ambiguity error rather than any kind of tie-break.
      if (nonNullMembers.length > 1) {
        const structMembers = nonNullMembers.filter((m) =>
          Conversion.isStruct(
            this.sr,
            this.sr.typeUseNodes.get(this.resolveAlias(m)).type
          )
        );
        const matching = structMembers.filter(
          (m) => this.literalMatchesExactly(elements, m) === true
        );

        if (matching.length === 1) {
          return this.makeStructLiteral(
            matching[0],
            elements,
            structInst.allocator
              ? this.expr(structInst.allocator, undefined)[1]
              : null,
            structInst.sourceloc,
            inference
          );
        }

        if (matching.length > 1) {
          // No tie-breaking, deliberately. If it is 100% unambiguous what the
          // user meant, do exactly that; if it is not, never guess.
          throw new CompilerError(
            `This literal matches more than one member of '${Semantic.serializeTypeUse(this.sr, structId)}' (${matching
              .map((m) => Semantic.serializeTypeUse(this.sr, m))
              .join(
                ", "
              )}). Write the type explicitly to say which one is meant.`,
            structInst.sourceloc,
            HazeErrorCode.AmbiguousLiteralCandidates
          );
        }

        if (structMembers.length > 0) {
          // Nothing matched. §5.2 picks who to blame: the first member of the
          // literal that exists on exactly one candidate.
          const blamed = this.discriminatingCandidate(elements, structMembers);
          if (blamed !== null) {
            return this.makeStructLiteral(
              blamed,
              elements,
              structInst.allocator
                ? this.expr(structInst.allocator, undefined)[1]
                : null,
              structInst.sourceloc,
              inference
            );
          }
          throw new CompilerError(
            `This literal matches no member of '${Semantic.serializeTypeUse(this.sr, structId)}' (${structMembers
              .map((m) => Semantic.serializeTypeUse(this.sr, m))
              .join(", ")}).`,
            structInst.sourceloc,
            HazeErrorCode.NoCandidateForLiteral
          );
        }
      }

      if (
        nonNullMembers.length === 1 &&
        nonNullMembers.length < struct.members.length
      ) {
        const picked = nonNullMembers[0];
        const pickedUse = this.sr.typeUseNodes.get(picked);
        const pickedDef = this.sr.typeDefNodes.get(pickedUse.type);

        if (Conversion.isStruct(this.sr, pickedUse.type)) {
          return this.makeStructLiteral(
            picked,
            elements,
            structInst.allocator
              ? this.expr(structInst.allocator, undefined)[1]
              : null,
            structInst.sourceloc,
            inference
          );
        }

        if (
          pickedDef.variant === Semantic.ENode.FixedArrayDatatype ||
          pickedDef.variant === Semantic.ENode.DynamicArrayDatatype
        ) {
          this.rejectSpreadIntoArray(structInst);
          return this.makeArrayLiteral(
            picked,
            structInst.elements,
            structInst.allocator
              ? this.expr(structInst.allocator, undefined)[1]
              : null,
            structInst.sourceloc,
            inference
          );
        }
      }
    }

    if (
      struct.variant === Semantic.ENode.FixedArrayDatatype ||
      struct.variant === Semantic.ENode.DynamicArrayDatatype
    ) {
      this.rejectSpreadIntoArray(structInst);
      return this.makeArrayLiteral(
        structId,
        structInst.elements,
        structInst.allocator
          ? this.expr(structInst.allocator, undefined)[1]
          : null,
        structInst.sourceloc,
        inference
      );
    }

    throw new CompilerError(
      `Type '${Semantic.serializeTypeUse(
        this.sr,
        structId
      )}' is not a valid type for an aggregate literal`,
      structInst.sourceloc,
      HazeErrorCode.TypeNotValidTypeAggregateLiteral
    );
  }

  resolveAlias(
    aliasId: Semantic.TypeUseId,
    visited: Set<Semantic.TypeUseId> = new Set()
  ): Semantic.TypeUseId {
    if (visited.has(aliasId)) {
      return aliasId;
    }
    visited.add(aliasId);
    const use = this.sr.typeUseNodes.get(aliasId);
    const def = this.sr.typeDefNodes.get(use.type);
    if (def.variant !== Semantic.ENode.TypeAliasDatatype) {
      return aliasId;
    }
    const targetId = this.resolveAlias(def.targetType, visited);
    // Modifiers stack through aliases (`type Bar = mut Foo; ref Bar`): whatever
    // this use added on top of the alias is re-applied to the resolved target.
    // `use.storage` is already the effective class (makeTypeUse inherits the
    // target's class when no modifier was written), so it is always right;
    // Default mutability means "inherit".
    const targetUse = this.sr.typeUseNodes.get(targetId);
    const mutability =
      use.mutability === EDatatypeMutability.Default
        ? targetUse.mutability
        : use.mutability;
    if (
      targetUse.storage === use.storage &&
      targetUse.mutability === mutability
    ) {
      return targetId;
    }
    return makeTypeUse(
      this.sr,
      targetUse.type,
      mutability,
      use.storage,
      use.sourceloc
    )[1];
  }

  /**
   * Whether a variable of this type is captured by value (copied into the env
   * at closure creation) or by reference (the pointer it already is). Anything
   * that is a GC-managed reference in C (ref struct, dynamic array, reactive
   * cells, callables) is shared; everything else -- primitives, value structs,
   * fixed arrays, unions, and stackrefs (a copy of the *reference*) -- is copied.
   */
  isCapturedByValue(typeUseId: Semantic.TypeUseId): boolean {
    const typeUse = this.sr.typeUseNodes.get(this.resolveAlias(typeUseId));
    const typeDef = this.sr.typeDefNodes.get(typeUse.type);
    switch (typeDef.variant) {
      case Semantic.ENode.DynamicArrayDatatype:
      case Semantic.ENode.ShallowReactiveDatatype:
      case Semantic.ENode.ReactiveDatatype:
      case Semantic.ENode.ComputedDatatype:
        return false;
      case Semantic.ENode.CallableDatatype:
        // A callable is a {fn, env} value (env already shared); copying it
        // into the env is both correct and required (it is not pointer-sized).
        return true;
      case Semantic.ENode.StructDatatype:
        return typeUse.storage !== EStorageClass.Ref;
      default:
        return true;
    }
  }

  addCaptureToLambda(
    lambdaScopeId: Collect.ScopeId,
    resultingExprId: Semantic.ExprId,
    capturedVariableId: Semantic.SymbolId
  ) {
    const capturedVariable = this.sr.symbolNodes.get(capturedVariableId);
    assert(capturedVariable.variant === Semantic.ENode.VariableSymbol);
    assert(capturedVariable.type);

    // A global is never a capture. Name lookup reports "this crossed a lambda
    // scope" for a global exactly as it does for a local -- the walk out to the
    // declaration passes through the same LambdaScope either way -- but only a
    // local needs an env slot: it lives in a frame the closure can outlive,
    // whereas a global is one storage location that the generated C addresses
    // by name from any function, the lambda body included. Giving one an env
    // slot copied it in at closure creation, so the closure read a snapshot
    // that went stale the moment anyone wrote the global, and an assignment
    // from inside the closure was rejected with H7189 -- whose advice, "declare
    // it as a stack reference", does not exist at global scope. It also must
    // not be recorded in byValueCaptures, or an ordinary write to the global
    // further down the enclosing function would warn H7190 about a copy that
    // is not there. See testsuite/src/cases_global_not_captured.hz.
    if (capturedVariable.variableContext === EVariableContext.Global) {
      return;
    }

    const resultingExpr = this.sr.exprNodes.get(resultingExprId);

    const byValue = this.isCapturedByValue(capturedVariable.type);
    if (byValue) {
      // A struct, or a fixed array / union holding one by value.
      if (Conversion.isNocopyUse(this.sr, capturedVariable.type)) {
        const capDef = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(this.resolveAlias(capturedVariable.type))
            .type
        );
        throw new CompilerError(
          capDef.variant === Semantic.ENode.StructDatatype
            ? `'${capturedVariable.name}' is a 'nocopy' value and cannot be captured by a closure (that would copy it). Declare it with 'let stackref' and capture the reference instead.`
            : `'${capturedVariable.name}' holds a 'nocopy' value and cannot be captured by a closure (that would copy it). Keep it inside a struct declared with 'let stackref' (or a 'ref' struct) and capture that reference instead.`,
          resultingExpr.sourceloc,
          HazeErrorCode.NocopySecondBinding
        );
      }
    }

    const lambdaScope = this.sr.cc.scopeNodes.get(lambdaScopeId);
    assert(lambdaScope.variant === Collect.ENode.LambdaScope);
    const lambda =
      this.sr.e.currentContext.elaboratedLambdaExprs.get(lambdaScopeId);
    assert(lambda);
    const lambdaExpr = this.sr.exprNodes.get(lambda);
    assert(lambdaExpr.variant === Semantic.ENode.CallableExpr);
    assert(lambdaExpr.envType?.type === "lambda");
    assert(lambdaExpr.envValue?.type === "lambda");

    if (
      !lambdaExpr.envValue.captures.find(
        (c) => c.variable === capturedVariableId
      )
    ) {
      // Use the original variable type and a raw symbol reference for the env slot.
      // The capture stores a pointer to the variable; any narrowing casts on
      // resultingExprId are contextual and must not bleed into the closure env block.
      const rawValueId = this.sr.b.symbolValue(
        capturedVariableId,
        resultingExpr.sourceloc
      )[1];
      lambdaExpr.envType.captures.push({
        name: capturedVariable.name,
        type: capturedVariable.type,
        capturedSymbol: capturedVariableId,
        byValue: byValue,
      });
      lambdaExpr.envValue.captures.push({
        variable: capturedVariableId,
        value: rawValueId,
      });
      if (byValue) {
        capturedVariable.byValueCaptures ??= [];
        capturedVariable.byValueCaptures.push({
          lambda: lambda,
          sourceloc: resultingExpr.sourceloc,
        });
      }
      // Capturing a callable parameter is an escape unless the lambda turns
      // out to be non-retained itself (consumeLambdaCaptures).
      if (this.isTrackedCallableParam(capturedVariableId)) {
        this.recordParamUse(
          capturedVariableId,
          rawValueId,
          resultingExpr.sourceloc
        );
        let list = this.lambdaCaptureUses.get(lambda);
        if (!list) {
          list = [];
          this.lambdaCaptureUses.set(lambda, list);
        }
        list.push(rawValueId);
      }
    }
  }

  handleBuiltinSymbolValues(
    name: string,
    generics: Semantic.ExprId[],
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] | null {
    const assertGenericArgCount = (count: number) => {
      if (generics.length !== count) {
        throw new CompilerError(
          `builtin.${name}<T> requires exactly ${count} generic ${count === 1 ? "argument" : "arguments"}`,
          sourceloc,
          HazeErrorCode.BuiltinTRequiresExactlyGeneric
        );
      }
    };

    const assertExprIsDatatype = (
      args: string,
      arg: string,
      exprId: Semantic.ExprId
    ) => {
      const expr = this.sr.exprNodes.get(exprId);
      if (expr.variant !== Semantic.ENode.DatatypeAsValueExpr) {
        throw new CompilerError(
          `builtin.${name}${args} requires ${arg} to resolve to a datatype`,
          sourceloc,
          HazeErrorCode.BuiltinRequiresResolveDatatype
        );
      }
      return expr;
    };

    if (name === "__hz_shallow_reactive_t") {
      assertGenericArgCount(1);
      const T = assertExprIsDatatype("<T>", "T", generics[0]);
      return this.sr.b.datatypeDefAsValue(
        makeRawShallowReactiveDatatypeAvailable(this.sr, T.type),
        sourceloc
      );
    }
    if (name === "__hz_unwrap_reactive_t") {
      assertGenericArgCount(1);
      assertExprIsDatatype("<T>", "T", generics[0]);

      const expr = this.sr.exprNodes.get(generics[0]);
      const resolvedTypeUse = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(expr.type)
      );
      const typeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);
      if (
        typeDef.variant === Semantic.ENode.ShallowReactiveDatatype ||
        typeDef.variant === Semantic.ENode.ReactiveDatatype ||
        typeDef.variant === Semantic.ENode.ComputedDatatype
      ) {
        return this.sr.b.datatypeUseAsValue(typeDef.wrappedType, sourceloc);
      }
      return [this.sr.exprNodes.get(generics[0]), generics[0]];
    }
    if (name === "__hz_deep_t") {
      assertGenericArgCount(1);
      const T = assertExprIsDatatype("<T>", "T", generics[0]);
      const deepTypeUseId = makeDeepDatatypeAvailable(
        this.sr,
        T.type,
        sourceloc
      );
      return this.sr.b.datatypeUseAsValue(deepTypeUseId, sourceloc);
    }
    if (name === "__hz_reactive_t") {
      assertGenericArgCount(1);
      const T = assertExprIsDatatype("<T>", "T", generics[0]);
      // Apply DynamicArray promotion: Reactive<[]T> → Reactive<[]Reactive<T>>
      let wrappedTypeId = T.type;
      const wrappedTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(wrappedTypeId).type
      );
      if (wrappedTypeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
        const reactiveElemType = makeReactiveDatatypeAvailable(
          this.sr,
          wrappedTypeDef.datatype,
          EDatatypeMutability.Default,
          sourceloc
        );
        wrappedTypeId = makeDynamicArrayDatatypeAvailable(
          this.sr,
          reactiveElemType,
          EDatatypeMutability.Default,
          EStorageClass.Value,
          sourceloc
        );
        // DynamicArray is not a struct — go directly to makeRaw without Deep
        return this.sr.b.datatypeDefAsValue(
          makeRawReactiveDatatypeAvailable(this.sr, wrappedTypeId),
          sourceloc
        );
      }
      // Apply Deep transformation before wrapping in Reactive
      const deepWrappedTypeId = makeDeepDatatypeAvailable(
        this.sr,
        wrappedTypeId,
        sourceloc
      );
      return this.sr.b.datatypeDefAsValue(
        makeRawReactiveDatatypeAvailable(this.sr, deepWrappedTypeId),
        sourceloc
      );
    }
    if (name === "__hz_computed_t") {
      assertGenericArgCount(1);
      const T = assertExprIsDatatype("<T>", "T", generics[0]);
      return this.sr.b.datatypeDefAsValue(
        makeRawComputedDatatypeAvailable(this.sr, T.type),
        sourceloc
      );
    }

    return null;
  }

  explicitSymbolValue(
    symbolId: Collect.SymbolId,
    generics: Collect.ExprId[],
    inference: Semantic.Inference,
    crossedLambdaScope: Collect.ScopeId | null,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const genericArgs = generics.map((g) => this.expressionAsGenericArg(g));
    const symbol = this.sr.cc.symbolNodes.get(symbolId);
    if (
      symbol.variant === Collect.ENode.TypeDefSymbol &&
      this.sr.cc.typeDefNodes.get(symbol.typeDef).variant ===
        Collect.ENode.AliasDef
    ) {
      // The symbol-valued half of the alias elaborator (§1.1).
      //
      // A type-valued alias becomes a TypeAliasDatatype wrapping its target, so
      // it keeps its own identity in diagnostics. A symbol-valued one must do
      // the opposite and vanish: the alias resolves to the target's OWN
      // overload group / variable and is elaborated through the target's normal
      // path, so that generic deduction and overload selection see exactly what
      // they would have seen had the target been written here (§1.3). A wrapper
      // signature would sit between callExpr's deduction and the target and
      // break inference in both directions.
      const target = this.resolveAliasTarget(symbol.typeDef);

      if (
        target.kind === "symbol" &&
        !this.aliasTargetIsTypeLike(target.symbolId)
      ) {
        const targetSymbol = this.sr.cc.symbolNodes.get(target.symbolId);
        if (
          targetSymbol.variant === Collect.ENode.VariableSymbol &&
          targetSymbol.variableContext !== EVariableContext.Global
        ) {
          // A local or a parameter is a reference binding wearing an alias
          // costume, and a separate feature (§1.2).
          throw new CompilerError(
            `'${targetSymbol.name}' is a local variable or parameter and cannot be aliased`,
            sourceloc,
            HazeErrorCode.AliasTargetIsNotAliasable
          );
        }
        this.checkAliasIsTypeValued(symbol.typeDef, sourceloc);
        // Generics written at the use site forward to the target when the
        // target itself was written without any: `alias id = m.identity;`
        // then `id<int>(9)` (§1.3).
        const [delegated, delegatedId] = this.explicitSymbolValue(
          target.symbolId,
          target.generics.length > 0 ? target.generics : generics,
          inference,
          crossedLambdaScope,
          sourceloc
        );
        // The alias name rides on the expression so diagnostics can report the
        // name the programmer wrote rather than the target's (§1.4). Nothing
        // below the semantic layer reads it.
        if (delegated.variant === Semantic.ENode.SymbolValueExpr) {
          const aliasDef = this.sr.cc.typeDefNodes.get(symbol.typeDef);
          assert(aliasDef.variant === Collect.ENode.AliasDef);
          delegated.aliasedVia = aliasDef.name;
        }
        return [delegated, delegatedId];
      }

      if (target.kind === "value") {
        // An enum member: a value with no symbol behind it, so the target
        // expression is elaborated as an ordinary expression, in the alias's
        // own definition scope.
        this.checkAliasIsTypeValued(symbol.typeDef, sourceloc);
        const [valueExpr, valueExprId] = this.elaborateAliasTargetAsValue(
          symbol.typeDef,
          inference
        );
        return [valueExpr, valueExprId];
      }

      return this.sr.b.datatypeDefAsValue(
        this.elaborateTypeDefAlias(symbol.typeDef, genericArgs)[1],
        sourceloc
      );
    }

    if (symbol.variant === Collect.ENode.VariableSymbol) {
      if (genericArgs.length !== 0) {
        throw new CompilerError(
          "A variable access cannot have a type parameter list",
          sourceloc,
          HazeErrorCode.VariableAccessCannotHaveTypeParameterList
        );
      }
      let elaboratedSymbolId = undefined as Semantic.SymbolId | undefined;
      if (symbol.variableContext === EVariableContext.Global) {
        // In case it's not elaborated yet, may happen
        this.topLevelSymbol(symbolId);
        elaboratedSymbolId =
          this.sr.elaboratedGlobalVariableSymbols.get(symbolId);
      } else {
        elaboratedSymbolId =
          this.currentContext.elaboratedVariables.get(symbolId);
      }
      assert(
        elaboratedSymbolId,
        "Variable was not elaborated here: " + symbol.name
      );
      const elaboratedSymbol = this.sr.symbolNodes.get(elaboratedSymbolId);
      if (elaboratedSymbol.variant === Semantic.ENode.VariableSymbol) {
        // assert(elaboratedSymbol.type);
        if (!elaboratedSymbol.type) {
          throw new CompilerError(
            `Symbol '${elaboratedSymbol.name}' cannot be used before it's declared`,
            sourceloc,
            HazeErrorCode.SymbolCannotBeUsedBeforeItSDeclared
          );
        }
        if (elaboratedSymbol.comptime && elaboratedSymbol.comptimeValue) {
          return [
            this.sr.exprNodes.get(elaboratedSymbol.comptimeValue),
            elaboratedSymbol.comptimeValue,
          ];
        }

        let resultingExprId = this.sr.b.symbolValue(
          elaboratedSymbolId,
          sourceloc
        )[1];

        // `this` in a plain method of a value struct is a hidden pointer; as
        // a value expression it is `*this`: an lvalue of the struct's value
        // type (member writes go through, whole-value use copies) -- so the
        // pointer itself can never escape (§12.2).
        if (
          elaboratedSymbol.name === "this" &&
          elaboratedSymbol.memberOfStruct !== null
        ) {
          const thisUse = this.sr.typeUseNodes.get(elaboratedSymbol.type);
          const thisDef = this.sr.typeDefNodes.get(thisUse.type);
          if (
            thisUse.storage === EStorageClass.Ref &&
            thisDef.variant === Semantic.ENode.StructDatatype &&
            !thisDef.refByDefault
          ) {
            const valueType = makeTypeUse(
              this.sr,
              thisUse.type,
              thisUse.mutability === EDatatypeMutability.Const
                ? EDatatypeMutability.Const
                : EDatatypeMutability.Default,
              EStorageClass.Value,
              sourceloc
            )[1];
            const symExpr = this.sr.exprNodes.get(resultingExprId);
            resultingExprId = this.sr.b.addExpr(this.sr, {
              variant: Semantic.ENode.DereferenceExpr,
              instanceIds: [],
              expr: resultingExprId,
              type: valueType,
              isTemporary: false,
              sourceloc: sourceloc,
              flow: symExpr.flow,
              writes: symExpr.writes,
            })[1];
          }
        }

        const resolvedSymbolTypeUse = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(elaboratedSymbol.type)
        );
        const type = this.sr.typeDefNodes.get(resolvedSymbolTypeUse.type);
        if (
          type.variant === Semantic.ENode.UntaggedUnionDatatype ||
          type.variant === Semantic.ENode.TaggedUnionDatatype
        ) {
          const resultingExpr = this.sr.exprNodes.get(resultingExprId);

          const members =
            type.variant === Semantic.ENode.UntaggedUnionDatatype
              ? type.members.map((m) => this.sr.e.resolveAlias(m))
              : type.members.map((m) => this.sr.e.resolveAlias(m.type));

          const narrowing = Conversion.typeNarrowing(this.sr);
          narrowing.addVariants(members);
          narrowing.constrainFromConstraints(
            this.currentContext.constraints,
            resultingExprId
          );

          assert(narrowing.possibleVariants.size <= members.length);
          const singleTag = Conversion.narrowedSingleTag(
            members,
            narrowing.possibleVariants
          );
          if (singleTag !== null) {
            // Only one value remains: Union to Value
            const tag = members.findIndex(
              (m) => m === [...narrowing.possibleVariants][0]
            );
            assert(tag !== -1);

            resultingExprId = this.sr.b.addExpr(this.sr, {
              variant: Semantic.ENode.UnionToValueCastExpr,
              instanceIds: [],
              expr: resultingExprId,
              tag: tag,
              isTemporary: false,
              canBeUnwrappedForLHS: true,
              sourceloc: sourceloc,
              type: [...narrowing.possibleVariants][0],
              flow: resultingExpr.flow,
              writes: resultingExpr.writes,
            })[1];
          } else if (
            Conversion.narrowsToSubset(members, narrowing.possibleVariants)
          ) {
            // If multiple values remain but they are not equal: Union to Union (e.g. A | B | null to A | B)

            // We do not need type checking since the source is the same union and narrowing can only remove members
            // Not like in Conversion, there we actually need it
            const newUnion = this.sr.b.untaggedUnionTypeUse(
              [...narrowing.possibleVariants],
              sourceloc
            );

            resultingExprId = this.sr.b.addExpr(this.sr, {
              variant: Semantic.ENode.UnionToUnionCastExpr,
              instanceIds: [],
              expr: resultingExprId,
              castComesFromNarrowingAndMayBeUnwrapped: true,
              isTemporary: false,
              sourceloc: sourceloc,
              type: newUnion,
              flow: resultingExpr.flow,
              writes: resultingExpr.writes,
            })[1];
          }
        }

        // Apply narrowing for reactive-wrapped union symbols (e.g. Reactive<A | B> narrowed via `if value is A`),
        // and for computed ones (Computed<A | none> narrowed via `if value`)
        if (
          type.variant === Semantic.ENode.ReactiveDatatype ||
          type.variant === Semantic.ENode.ShallowReactiveDatatype ||
          type.variant === Semantic.ENode.ComputedDatatype
        ) {
          const wrappedTypeUse = this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(type.wrappedType)
          );
          const wrappedTypeDef = this.sr.typeDefNodes.get(wrappedTypeUse.type);
          if (
            wrappedTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
            wrappedTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
          ) {
            const unwrappedId =
              this.unwrapReactiveOrComputedIfPossible(resultingExprId);
            const unwrappedExpr = this.sr.exprNodes.get(unwrappedId);
            const members =
              wrappedTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
                ? wrappedTypeDef.members.map((m) => this.sr.e.resolveAlias(m))
                : wrappedTypeDef.members.map((m) =>
                    this.sr.e.resolveAlias(m.type)
                  );
            const narrowing = Conversion.typeNarrowing(this.sr);
            narrowing.addVariants(members);
            narrowing.constrainFromConstraints(
              this.currentContext.constraints,
              unwrappedId
            );
            assert(narrowing.possibleVariants.size <= members.length);
            const singleTag = Conversion.narrowedSingleTag(
              members,
              narrowing.possibleVariants
            );
            if (singleTag !== null) {
              const tag = members.findIndex(
                (m) => m === [...narrowing.possibleVariants][0]
              );
              assert(tag !== -1);
              resultingExprId = this.sr.b.addExpr(this.sr, {
                variant: Semantic.ENode.UnionToValueCastExpr,
                instanceIds: [],
                expr: unwrappedId,
                tag: tag,
                isTemporary: false,
                canBeUnwrappedForLHS: true,
                sourceloc: sourceloc,
                type: [...narrowing.possibleVariants][0],
                flow: unwrappedExpr.flow,
                writes: unwrappedExpr.writes,
              })[1];
            } else if (
              Conversion.narrowsToSubset(members, narrowing.possibleVariants)
            ) {
              const newUnion = this.sr.b.untaggedUnionTypeUse(
                [...narrowing.possibleVariants],
                sourceloc
              );
              resultingExprId = this.sr.b.addExpr(this.sr, {
                variant: Semantic.ENode.UnionToUnionCastExpr,
                instanceIds: [],
                expr: unwrappedId,
                castComesFromNarrowingAndMayBeUnwrapped: true,
                isTemporary: false,
                sourceloc: sourceloc,
                type: newUnion,
                flow: unwrappedExpr.flow,
                writes: unwrappedExpr.writes,
              })[1];
            }
            // else: no narrowing possible, leave resultingExprId as reactive
          }
        }

        if (this.isTrackedCallableParam(elaboratedSymbolId)) {
          this.recordParamUse(elaboratedSymbolId, resultingExprId, sourceloc);
        }

        if (crossedLambdaScope) {
          const varTypeDef = this.sr.typeDefNodes.get(
            this.sr.typeUseNodes.get(elaboratedSymbol.type).type
          );
          if (varTypeDef.variant === Semantic.ENode.ParameterPackDatatype) {
            this.packAccessCrossedLambda.set(
              resultingExprId,
              crossedLambdaScope
            );
          } else {
            this.addCaptureToLambda(
              crossedLambdaScope,
              resultingExprId,
              elaboratedSymbolId
            );
          }
        }

        return [
          this.sr.exprNodes.get(resultingExprId),
          resultingExprId,
        ] as const;
      }
      if (
        elaboratedSymbol.variant === Semantic.ENode.TypeDefSymbol &&
        this.sr.typeDefNodes.get(elaboratedSymbol.datatype).variant ===
          Semantic.ENode.ParameterPackDatatype
      ) {
        return this.sr.b.symbolValue(elaboratedSymbolId, sourceloc);
      }
      assert(false);
    } else if (symbol.variant === Collect.ENode.FunctionSymbol) {
      return this.elaborateFunctionSymbolDirectly(
        symbolId,
        generics.map((g) => this.expressionAsGenericArg(g)),
        inference,
        sourceloc
      );
    } else if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
      return this.elaborateFunctionFromOverloadGroup(
        symbolId,
        generics,
        inference,
        sourceloc
      );
    } else if (symbol.variant === Collect.ENode.TypeDefSymbol) {
      return this.sr.b.symbolValue(
        this.elaborateTypeDef(symbol, generics, sourceloc),
        sourceloc
      );
    } else if (symbol.variant === Collect.ENode.GenericTypeParameterSymbol) {
      const mappedToId = this.currentContext.substitute.get(symbolId);
      if (mappedToId) {
        const mappedTo = this.sr.exprNodes.get(mappedToId);
        if (mappedTo.variant === Semantic.ENode.DatatypeAsValueExpr) {
          return [mappedTo, mappedToId];
        }
        if (mappedTo.variant === Semantic.ENode.LiteralExpr) {
          return [mappedTo, mappedToId];
        }
        assert(false);
      } else {
        const genericId = this.sr.b.addType(this.sr, {
          variant: Semantic.ENode.GenericParameterDatatype,
          name: symbol.name,
          collectedParameter: symbolId,
          concrete: false,
        })[1];
        return this.sr.b.datatypeDefAsValue(genericId, sourceloc);
      }
    }
    throw new CompilerError(
      `Symbol cannot be used as a value: Code ${symbol.variant}`,
      sourceloc,
      HazeErrorCode.SymbolCannotBeUsedAsValueCode
    );
  }

  symbolValue(
    symbolValue: Collect.SymbolValueExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    if (this.isCompletionPlaceholder(symbolValue.name)) {
      throw this.completeScope("expression");
    }
    if (symbolValue.name === "null") {
      return this.sr.b.literalValue(
        {
          type: EPrimitive.null,
        },
        symbolValue.sourceloc
      );
    }
    if (symbolValue.name === "none") {
      return this.sr.b.literalValue(
        {
          type: EPrimitive.none,
        },
        symbolValue.sourceloc
      );
    }

    const primitive = stringToPrimitive(symbolValue.name);
    if (primitive) {
      if (symbolValue.genericArgs.length > 0) {
        throw new CompilerError(
          `Type ${symbolValue.name} is not generic`,
          symbolValue.sourceloc,
          HazeErrorCode.TypeNotGeneric
        );
      }
      return this.sr.b.datatypeUseAsValue(
        this.sr.b.primitiveType(primitive, symbolValue.sourceloc),
        symbolValue.sourceloc
      );
    }

    if (symbolValue.name === CONTEXT_VARIABLE_NAME) {
      // Only ever the implicit variable of the enclosing Haze function or
      // lambda: nothing else may be declared under this name (H7222).
      const found = Semantic.tryLookupSymbol(this.sr, symbolValue.name, {
        startLookupInScope: this.currentContext.currentScope,
        sourceloc: symbolValue.sourceloc,
      });
      if (!found || found.type !== "collect") {
        throw this.contextNotAvailable(symbolValue.sourceloc);
      }
      if (this.coreContextType() === null) {
        throw new CompilerError(
          `'context' needs the core module's 'Context' type, which this build does not have`,
          symbolValue.sourceloc,
          HazeErrorCode.SymbolWasNotDeclaredThisScope
        );
      }
    }

    const foundResult = Semantic.lookupSymbol(this.sr, symbolValue.name, {
      startLookupInScope: this.currentContext.currentScope,
      sourceloc: symbolValue.sourceloc,
    });

    if (foundResult.type === "semantic") {
      const found = this.sr.exprNodes.get(foundResult.id);
      if (found.variant === Semantic.ENode.SymbolValueExpr) {
        const variable = this.sr.symbolNodes.get(found.symbol);
        if (variable.variant === Semantic.ENode.VariableSymbol) {
          if (variable.comptime && variable.comptimeValue) {
            return [
              this.sr.exprNodes.get(variable.comptimeValue),
              variable.comptimeValue,
            ];
          }

          if (foundResult.crossedLambdaScope) {
            this.addCaptureToLambda(
              foundResult.crossedLambdaScope,
              foundResult.id,
              found.symbol
            );
          }
        }
      }
      return [this.sr.exprNodes.get(foundResult.id), foundResult.id];
    }

    const symbolId = foundResult.id;

    return this.explicitSymbolValue(
      symbolId,
      symbolValue.genericArgs,
      inference,
      foundResult.crossedLambdaScope,
      symbolValue.sourceloc
    );
  }

  errorPropagationExpr(
    errPropExpr: Collect.ErrorPropagationExpr,
    inference: Semantic.Inference
  ) {
    const [leftExpr, leftExprId] = this.expr(errPropExpr.expr, inference);

    const typeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(leftExpr.type)
    );
    const typeDef = this.sr.typeDefNodes.get(typeUse.type);

    if (typeDef.variant !== Semantic.ENode.TaggedUnionDatatype) {
      throw new CompilerError(
        `The '?!' error propagation operator can only be used on expressions with a tagged union type`,
        errPropExpr.sourceloc,
        HazeErrorCode.ErrorPropagationOperatorCanOnlyBeUsedExpressions
      );
    }

    const srcOkTag = typeDef.members.find((m) => m.tag === "Ok");
    const srcErrTag = typeDef.members.find((m) => m.tag === "Err");

    if (!(srcOkTag && srcErrTag)) {
      throw new CompilerError(
        `The '?!' error propagation operator can only be used on tagged union types that provide both a Ok and a Err tag.`,
        errPropExpr.sourceloc,
        HazeErrorCode.ErrorPropagationOperatorCanOnlyBeUsedTagged
      );
    }

    const srcOkIndex = typeDef.members.findIndex((m) => m.tag === "Ok");
    const srcErrIndex = typeDef.members.findIndex((m) => m.tag === "Err");

    if (this.inAttemptExpr) {
      // short circuit and build an expr for lowering instead of rewriting to a return statement
      const expr = this.sr.exprNodes.get(this.inAttemptExpr);
      assert(expr.variant === Semantic.ENode.AttemptExpr);
      expr.errorTypesCaught.add(srcErrTag.type);

      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.AttemptErrorPropagationExpr,
        expr: leftExprId,
        srcErrTagIndex: srcErrIndex,
        srcErrTagType: srcErrTag.type,
        srcOkTagIndex: srcOkIndex,
        srcOkTagType: srcOkTag.type,
        instanceIds: [],
        isTemporary: true,
        sourceloc: errPropExpr.sourceloc,
        toAttemptExpr: this.inAttemptExpr,
        type: srcOkTag.type,
        flow: Semantic.FlowResult.fallthrough()
          .with(Semantic.FlowType.Raise)
          .withAll(leftExpr.flow),
        writes: Semantic.WriteResult.empty().withAll(leftExpr.writes),
      });
    }

    assert(this.inFunction);
    const functionSymbol = this.sr.symbolNodes.get(this.inFunction);
    assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
    const functionType = this.sr.typeDefNodes.get(functionSymbol.type);
    assert(
      functionType.variant === Semantic.ENode.FunctionDatatype ||
        functionType.variant === Semantic.ENode.DeferredFunctionDatatype
    );

    const [tempVariable, tempVariableId] = this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: false,
      export: false,
      extern: EExternLanguage.None,
      memberOfStruct: null,
      mutability: EVariableMutability.Default,
      requiresHoisting: false,
      name: makeTempName(),
      sourceloc: errPropExpr.sourceloc,
      parentSymbolId: null,
      type: leftExpr.type,
      consumed: false,
      variableContext: EVariableContext.FunctionLocal,
    });

    const returnResult = () => {
      const errValue = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.UnionToValueCastExpr,
        expr: symbolValue(),
        instanceIds: [],
        sourceloc: errPropExpr.sourceloc,
        isTemporary: true,
        canBeUnwrappedForLHS: false,
        tag: srcErrIndex,
        type: srcErrTag.type,
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
      })[1];
      if (functionType.variant === Semantic.ENode.FunctionDatatype) {
        return Conversion.MakeConversionOrThrow(
          this.sr,
          errValue,
          srcErrTag.type,
          ConstraintSet.empty(),
          errPropExpr.sourceloc,
          Conversion.Mode.Implicit,
          false
        );
      }
      return errValue;
    };

    const symbolValue = () =>
      this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.SymbolValueExpr,
        instanceIds: [],
        symbol: tempVariableId,
        isTemporary: true,
        sourceloc: errPropExpr.sourceloc,
        type: leftExpr.type,
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
      })[1];

    const returnStatement = () => {
      const statementId = this.sr.b.addStatement(this.sr, {
        variant: Semantic.ENode.ReturnStatement,
        expr: returnResult(),
        sourceloc: errPropExpr.sourceloc,
      })[1];
      functionSymbol.returnStatements.add(statementId);
      leftExpr.instanceIds.forEach((id) =>
        functionSymbol.returnsInstanceIds.add(id)
      );
      functionSymbol.returnedDatatypes.add(srcErrTag.type);
      return statementId;
    };

    const blockScopeId = this.sr.b.blockScope(
      [
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.VariableStatement,
          name: tempVariable.name,
          comptime: false,
          sourceloc: errPropExpr.sourceloc,
          value: leftExprId,
          intrinsicTakeAddrOfValue: false,
          stackrefInit: null,
          variableSymbol: tempVariableId,
        })[1],
        this.sr.b.addStatement(this.sr, {
          variant: Semantic.ENode.IfStatement,
          isLetBinding: false,
          // Must test the TEMP, not `leftExprId`: the operand is already
          // evaluated by the VariableStatement above, and re-using its expr
          // here emits it a second time (every side effect twice).
          condition: this.sr.b.unionTagCheckTypeIs(
            symbolValue(),
            srcErrTag.type
          )[1],
          elseIfs: [],
          sourceloc: errPropExpr.sourceloc,
          thenBlock: this.sr.b.blockScope(
            [returnStatement()],
            this.sr.b.noneExpr()[1],
            errPropExpr.sourceloc
          )[1],
        })[1],
      ],
      this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.UnionToValueCastExpr,
        expr: symbolValue(),
        instanceIds: [],
        isTemporary: true,
        canBeUnwrappedForLHS: false,
        sourceloc: errPropExpr.sourceloc,
        tag: srcOkIndex,
        type: srcOkTag.type,
        flow: leftExpr.flow,
        writes: leftExpr.writes,
      })[1],
      errPropExpr.sourceloc
    )[1];

    return this.sr.b.blockScopeExpr(
      blockScopeId,
      Semantic.FlowResult.fallthrough()
        .with(Semantic.FlowType.Return)
        .withAll(leftExpr.flow),
      Semantic.WriteResult.empty().withAll(leftExpr.writes)
    );
  }

  exprIsType(
    exprIsType: Collect.ExprIsTypeExpr,
    inference: Semantic.Inference
  ) {
    const comparisonType = this.elaborateDatatype(exprIsType.comparisonType);
    let [sourceExpr, sourceExprId] = this.expr(exprIsType.expr, {
      unsafe: inference?.unsafe,
    });
    sourceExprId = this.unwrapReactiveOrComputedIfPossible(sourceExprId);
    sourceExpr = this.sr.exprNodes.get(sourceExprId);

    const resolvedSourceExprTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(sourceExpr.type)
    );
    const sourceExprTypeDef = this.sr.typeDefNodes.get(
      resolvedSourceExprTypeUse.type
    );

    if (
      sourceExpr.variant !== Semantic.ENode.DatatypeAsValueExpr &&
      (sourceExprTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
        sourceExprTypeDef.variant === Semantic.ENode.TaggedUnionDatatype)
    ) {
      const memberTypes =
        sourceExprTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
          ? sourceExprTypeDef.members
          : sourceExprTypeDef.members.map((m) => m.type);
      // Resolve aliases on both sides for the membership check
      const resolvedComparisonType = this.resolveAlias(comparisonType);
      const matchingMember = memberTypes.find(
        (m) => this.resolveAlias(m) === resolvedComparisonType
      );
      if (!matchingMember) {
        throw new CompilerError(
          `This comparison is always false, as '${Semantic.serializeTypeUse(
            this.sr,
            comparisonType
          )}' is not a member of the union '${Semantic.serializeTypeUse(this.sr, sourceExpr.type)}'.`,
          exprIsType.sourceloc,
          HazeErrorCode.ThisComparisonAlwaysFalseAsNotMemberUnion
        );
      }

      return exprIsType.inverted
        ? this.sr.b.unionTagCheckTypeIsNeitherOf(sourceExprId, [matchingMember])
        : this.sr.b.unionTagCheckTypeIs(sourceExprId, matchingMember);
    }
    // It is not a union, so the 'is' operator is not meaningful to distinguish anything, therefore
    // all other types will result in a compile time true/false constant.
    // Limiting is and making it a compile error would seriously negatively affect how pleasant the operator is to use.
    // Resolve aliases and compare full TypeUseIds (including modifiers like const/mut/inline).
    const typesMatch =
      this.resolveAlias(sourceExpr.type) === this.resolveAlias(comparisonType);
    return this.sr.b.literal(
      exprIsType.inverted ? !typesMatch : typesMatch,
      exprIsType.sourceloc
    );
  }

  // Operator overloads (e.g. `operator[]`) are only added to a struct's elaborated
  // `.methods` list as a side effect of `elaborateFunctionSymbol` actually running for
  // them. Named member/method access (`resolveMemberAccessInStruct`) looks candidates up
  // by name in the struct's *collected* (pre-semantic) scope and force-elaborates them on
  // demand, so it never misses one. Operator-overload resolution (below, for `x[i]`)
  // instead just scans whatever already happens to be in the elaborated `.methods` list --
  // which silently omits any overload nothing has ever triggered the elaboration of yet,
  // making resolution depend on incidental elaboration order rather than what's declared.
  // Call this first to force every overload of the given kind into existence (matching
  // the on-demand-elaboration behavior named access already has) before scanning.
  private ensureOperatorOverloadsElaborated(
    exprTypeUseId: Semantic.TypeUseId,
    overloadGroupName: string,
    sourceloc: SourceLoc
  ) {
    const resolvedTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(exprTypeUseId)
    );
    const exprType = this.sr.typeDefNodes.get(resolvedTypeUse.type);
    if (exprType.variant !== Semantic.ENode.StructDatatype) {
      return;
    }
    if (exprType.originalCollectedDefinition === (-1 as Collect.TypeDefId)) {
      return;
    }
    const collectedStruct = this.sr.cc.typeDefNodes.get(
      exprType.originalCollectedDefinition
    );
    assert(collectedStruct.variant === Collect.ENode.StructTypeDef);
    const structScope = this.sr.cc.scopeNodes.get(collectedStruct.lexicalScope);
    assert(structScope.variant === Collect.ENode.StructLexicalScope);
    const overloadGroupId = [...structScope.symbols].find((mId) => {
      const m = this.sr.cc.symbolNodes.get(mId);
      return (
        m.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        m.name === overloadGroupName
      );
    });
    if (!overloadGroupId) {
      return;
    }
    const overloadGroup = this.sr.cc.symbolNodes.get(overloadGroupId);
    assert(overloadGroup.variant === Collect.ENode.FunctionOverloadGroupSymbol);

    let elaboratedStructCache: Semantic.StructDef | null = null;
    for (const [_, cache] of this.sr.elaboratedStructDatatypes) {
      for (const entry of cache) {
        if (entry.result === resolvedTypeUse.type) {
          elaboratedStructCache = entry;
        }
      }
    }
    assert(elaboratedStructCache);

    for (const overloadId of overloadGroup.overloads) {
      const func = this.sr.cc.symbolNodes.get(overloadId);
      assert(func.variant === Collect.ENode.FunctionSymbol);
      if (
        func.generics.length !== 0 ||
        funcSymHasParameterPack(this.sr.cc, overloadId)
      ) {
        // Matches functionOverloadGroup()'s own restriction: generics/param-packs
        // need call-site argument types to instantiate and can't be blindly forced.
        continue;
      }

      this.withContext(
        this.structMemberContext(elaboratedStructCache),
        () => {
          const functionSignatureId =
            this.elaborateFunctionSignature(overloadId);
          const methodEnv: Semantic.EnvBlockType = func.staticMethod
            ? null
            : {
                type: "method",
                thisExprType: makeTypeUse(
                  this.sr,
                  resolvedTypeUse.type,
                  EDatatypeMutability.Mut,
                  EStorageClass.Ref,
                  sourceloc
                )[1],
              };
          this.elaborateFunctionSymbolWithGenerics(
            functionSignatureId,
            [],
            sourceloc,
            [],
            methodEnv
          );
        }
      );
    }
  }

  // ── Tuples (docs/tuples.md) ────────────────────────────────────────────

  // The compile-time-only type of a type value (hzstd_meta_type_t).
  private isMetaTypeValueType(typeUseId: Semantic.TypeUseId): boolean {
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(this.resolveAlias(typeUseId)).type
    );
    return (
      def.variant === Semantic.ENode.StructDatatype &&
      def.originalCollectedDefinition === (-1 as Collect.TypeDefId) &&
      def.name === "hzstd_meta_type_t"
    );
  }

  // The tuple type of an elaborated value, aliases resolved, or null.
  private tupleTypeOf(exprId: Semantic.ExprId): Semantic.TupleDatatypeDef | null {
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(
        this.resolveAlias(this.sr.exprNodes.get(exprId).type)
      ).type
    );
    return def.variant === Semantic.ENode.TupleDatatype ? def : null;
  }

  private rejectVoidTupleElement(
    typeUseId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ) {
    if (Conversion.isVoidById(this.sr, typeUseId)) {
      throw new CompilerError(
        "'void' has no value and cannot be a tuple element",
        sourceloc,
        HazeErrorCode.TupleElementIsVoid
      );
    }
  }

  // The index's value when it is known at compile time, which is exactly what
  // CTFE evaluates: literals, comptime variables, generic value parameters,
  // `for comptime` indices and arithmetic on those. null: known only at run
  // time.
  private compileTimeTupleIndex(indexId: Semantic.ExprId): bigint | null {
    const ct = evalCT(this.sr, indexId);
    if (ct === null) {
      return null;
    }
    if (ct.kind === "int") {
      return ct.value;
    }
    if (ct.kind === "type") {
      const def = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(ct.typeUseId).type
      );
      if (def.variant === Semantic.ENode.LiteralDatatype) {
        const value = getLiteralIntegerValue(def.literalValue);
        if (value) {
          return value[0];
        }
      }
    }
    throw new CompilerError(
      "A tuple index must be an integer",
      this.sr.exprNodes.get(indexId).sourceloc,
      HazeErrorCode.TupleIndexNotInteger
    );
  }

  // `t[i]` with `i` known at compile time: element i, with its own type.
  private tupleElement(
    tupleId: Semantic.ExprId,
    tuple: Semantic.TupleDatatypeDef,
    index: bigint,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    if (index < 0n || index >= BigInt(tuple.elements.length)) {
      throw new CompilerError(
        `Index ${index} is out of range for the tuple '${Semantic.serializeTypeUse(this.sr, this.sr.exprNodes.get(tupleId).type)}' of length ${tuple.elements.length}`,
        sourceloc,
        HazeErrorCode.TupleIndexOutOfRange
      );
    }
    const i = Number(index);
    return this.sr.b.memberAccessRaw(
      tupleId,
      Semantic.tupleElementName(i),
      tuple.elements[i],
      this.sr.exprNodes.get(tupleId).isTemporary,
      sourceloc
    );
  }

  // The union of a tuple's element types: what a run-time index yields.
  private tupleElementUnion(
    tupleId: Semantic.ExprId,
    tuple: Semantic.TupleDatatypeDef,
    what: string,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    if (tuple.elements.length === 0) {
      throw new CompilerError(
        `${what} the empty tuple '()': it has no element, so there is no element type`,
        sourceloc,
        HazeErrorCode.TupleEmptyHasNoElement
      );
    }
    if (!this.inFunction) {
      throw new CompilerError(
        `${what} a tuple is only possible inside a function body`,
        sourceloc,
        HazeErrorCode.TupleDynamicAccessOutsideFunction
      );
    }
    void tupleId;
    return this.sr.b.untaggedUnionTypeUse(tuple.elements, sourceloc);
  }

  // `t[i]` with `i` known only at run time: the element as the union of all
  // element types, chosen by comparing the index, and a panic when it is out
  // of range.
  private tupleDynamicElement(
    tupleId: Semantic.ExprId,
    tuple: Semantic.TupleDatatypeDef,
    indexId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const resultType = this.tupleElementUnion(
      tupleId,
      tuple,
      "Indexing at run time",
      sourceloc
    );
    const indexDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(
        this.resolveAlias(this.sr.exprNodes.get(indexId).type)
      ).type
    );
    if (
      indexDef.variant !== Semantic.ENode.PrimitiveDatatype ||
      !Conversion.isInteger(indexDef.primitive)
    ) {
      throw new CompilerError(
        "A tuple index must be an integer",
        sourceloc,
        HazeErrorCode.TupleIndexNotInteger
      );
    }
    // Evaluated once, into an `int` the out-of-range panic can print.
    const intType = makePrimitiveAvailable(
      this.sr,
      EPrimitive.int,
      EDatatypeMutability.Default,
      sourceloc
    );
    const indexSymbolId = this.loopLocal(
      makeTempName(),
      intType,
      EVariableMutability.Default,
      sourceloc
    );
    const indexBinding = this.localDefinition(
      indexSymbolId,
      Conversion.MakeConversionOrThrow(
        this.sr,
        indexId,
        intType,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Explicit,
        false
      ),
      sourceloc
    );
    const element = this.tupleDispatch(
      this.bindDispatchReceiver(tupleId, sourceloc),
      [indexBinding],
      [this.sr.exprNodes.get(indexId)],
      indexSymbolId,
      tuple,
      resultType,
      sourceloc
    );
    this.tupleDynamicElements.add(element[1]);
    return element;
  }

  // The element an index known only at run time selects has no single type
  // to write, so it is read-only (docs/tuples.md).
  private rejectTupleDynamicWrite(
    targetId: Semantic.ExprId,
    sourceloc: SourceLoc
  ) {
    if (this.tupleDynamicElements.has(targetId)) {
      throw new CompilerError(
        "An element of a tuple can only be written through an index known at compile time",
        sourceloc,
        HazeErrorCode.TupleDynamicIndexWrite
      );
    }
  }

  // The element at the index held by the `int` local `indexSymbolId`.
  private tupleDispatch(
    tuple: DispatchReceiver,
    indexPrelude: Semantic.StatementId[],
    indexSources: Semantic.Expression[],
    indexSymbolId: Semantic.SymbolId,
    tupleDef: Semantic.TupleDatatypeDef,
    resultType: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const index = () => this.sr.b.symbolValue(indexSymbolId, sourceloc)[1];
    const branches = tupleDef.elements.map((elementType, k) => ({
      condition: this.compareElaboratedExprs(
        index(),
        this.sr.b.literal(BigInt(k), sourceloc)[1],
        EBinaryOperation.Equal,
        sourceloc
      )[1],
      value: Conversion.MakeConversionOrThrow(
        this.sr,
        this.sr.b.memberAccessRaw(
          tuple.ref(),
          Semantic.tupleElementName(k),
          elementType,
          true,
          sourceloc
        )[1],
        resultType,
        this.currentContext.constraints,
        sourceloc,
        Conversion.Mode.Implicit,
        false
      ),
    }));
    // The runtime's own panic, with an array's message (hzstd_array.h). A
    // compiler-made fmt.format call here would instantiate it a second time
    // under the same C name (see arraySubscript).
    const indexSymbol = this.sr.symbolNodes.get(indexSymbolId);
    assert(indexSymbol.variant === Semantic.ENode.VariableSymbol);
    const panic = this.sr.b.addStatement(this.sr, {
      variant: Semantic.ENode.InlineCStatement,
      value: `hzstd_panic_fmt("tuple index out of range [%" PRId64 "] with length %" PRId64, (hzstd_int_t)${indexSymbol.name}, (hzstd_int_t)${tupleDef.elements.length});`,
      sourceloc: sourceloc,
    })[1];
    return this.buildDispatch(
      [...tuple.prelude, ...indexPrelude],
      [tuple.source, ...indexSources],
      branches,
      { kind: "statements", statements: [panic] },
      resultType,
      sourceloc
    );
  }

  // A member of a tuple TYPE: `T.length`, and `T.elements`, the element
  // types as a compile-time array like a union's `T.variants`.
  private tupleTypeMember(
    tuple: Semantic.TupleDatatypeDef,
    tupleType: Semantic.TypeUseId,
    name: string,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    if (name === "length") {
      return this.sr.b.literalValue(
        {
          type: EPrimitive.int,
          unit: null,
          value: BigInt(tuple.elements.length),
        },
        sourceloc
      );
    }
    if (name === "elements") {
      const elementExprs = tuple.elements.map(
        (e) => this.sr.b.datatypeUseAsValue(e, sourceloc)[1]
      );
      const arrayType = makeStackArrayDatatypeAvailable(
        this.sr,
        this.ensureMetaTypeValueType(sourceloc),
        BigInt(elementExprs.length),
        EDatatypeMutability.Const,
        EStorageClass.Value,
        sourceloc
      );
      return this.sr.b.arrayLiteral(
        arrayType,
        elementExprs,
        this.inFunction,
        null,
        sourceloc
      );
    }
    throw new CompilerError(
      `The tuple type '${Semantic.serializeTypeUse(this.sr, tupleType)}' has no member named '${name}'; it has 'length' and 'elements'`,
      sourceloc,
      HazeErrorCode.TupleHasNoMember
    );
  }

  // The tuple type a literal of this many elements is expected to have: the
  // context's type when it is such a tuple, or the one such tuple among the
  // members of an expected union.
  private expectedTupleType(
    inference: Semantic.Inference,
    elementCount: number
  ): { use: Semantic.TypeUseId; def: Semantic.TupleDatatypeDef } | null {
    const expected = inference?.gonnaInstantiateStructWithType;
    if (expected === undefined) {
      return null;
    }
    const resolvedUse = this.resolveAlias(expected);
    const def = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(resolvedUse).type
    );
    if (def.variant === Semantic.ENode.TupleDatatype) {
      return def.elements.length === elementCount
        ? { use: expected, def: def }
        : null;
    }
    if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      const candidates = def.members.flatMap((m) => {
        const memberDef = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(this.resolveAlias(m)).type
        );
        return memberDef.variant === Semantic.ENode.TupleDatatype &&
          memberDef.elements.length === elementCount
          ? [{ use: m, def: memberDef }]
          : [];
      });
      return candidates.length === 1 ? candidates[0] : null;
    }
    return null;
  }

  // `()`, `(a,)`, `(a, b)`: a value of the lowered struct. An element takes
  // its type from the context's tuple type when there is one, and makes its
  // own type otherwise, as an anonymous struct's member does.
  tupleLiteral(
    expr: Collect.TupleLiteralExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const expected = this.expectedTupleType(inference, expr.elements.length);
    const elementIds = expr.elements.map((e, i) => {
      const expectedElement = expected?.def.elements[i];
      const [element, elementId] = this.expr(e, {
        gonnaInstantiateStructWithType: expectedElement,
        unsafe: inference?.unsafe,
      });
      if (element.variant === Semantic.ENode.DatatypeAsValueExpr) {
        throw new CompilerError(
          `'${Semantic.serializeTypeUse(this.sr, element.type)}' is a type, not a value; a tuple type is written where a type is expected, or as 'type (A, B)'`,
          element.sourceloc,
          HazeErrorCode.TupleElementIsAType
        );
      }
      this.rejectVoidTupleElement(element.type, element.sourceloc);
      if (expectedElement === undefined) {
        return elementId;
      }
      return Conversion.MakeConversionOrThrow(
        this.sr,
        elementId,
        expectedElement,
        this.currentContext.constraints,
        element.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
    });

    const tupleType = expected
      ? expected.use
      : makeTupleDatatypeAvailable(
          this.sr,
          elementIds.map((id) => this.sr.exprNodes.get(id).type),
          EDatatypeMutability.Default,
          expr.sourceloc
        );

    const flow = Semantic.FlowResult.fallthrough();
    const writes = Semantic.WriteResult.empty();
    const instanceIds = new Set<Semantic.InstanceId>();
    for (const id of elementIds) {
      const element = this.sr.exprNodes.get(id);
      flow.addAll(element.flow);
      writes.addAll(element.writes);
      if ("instanceIds" in element) {
        element.instanceIds.forEach((i) => instanceIds.add(i));
      }
    }
    return this.sr.b.addExpr<Semantic.StructLiteralExpr>(this.sr, {
      variant: Semantic.ENode.StructLiteralExpr,
      instanceIds: [...instanceIds],
      assign: elementIds.map((id, i) => ({
        name: Semantic.tupleElementName(i),
        value: id,
      })),
      type: tupleType,
      inFunction: this.inFunction,
      allocator: null,
      sourceloc: expr.sourceloc,
      isTemporary: true,
      flow: flow,
      writes: writes,
    });
  }

  // The loop variable's definition goes in front of the body it serves.
  private prependToBlockScope(
    scopeId: Semantic.BlockScopeId,
    statements: Semantic.StatementId[]
  ) {
    const scope = this.sr.blockScopeNodes.get(scopeId);
    scope.statements.unshift(...statements);
  }

  // A loop variable is a copy of each element (as for an array).
  private rejectNocopyTupleLoop(
    s: Collect.ForEachStatement,
    tuple: Semantic.TupleDatatypeDef
  ) {
    if (s.loopVariableIsPlaceholder) {
      return;
    }
    for (const element of tuple.elements) {
      if (Conversion.isNocopyUse(this.sr, element)) {
        throw new CompilerError(
          `'for ${s.loopVariable} in ...' would copy every element, and '${Semantic.serializeTypeUse(this.sr, element)}' is 'nocopy'. Use the elements in place: 't[0]...'.`,
          s.sourceloc,
          HazeErrorCode.NocopySecondBinding
        );
      }
    }
  }

  private loopLocal(
    name: string,
    type: Semantic.TypeUseId,
    mutability: EVariableMutability,
    sourceloc: SourceLoc
  ): Semantic.SymbolId {
    return this.sr.b.addSymbol(this.sr, {
      variant: Semantic.ENode.VariableSymbol,
      comptime: false,
      comptimeValue: null,
      concrete: true,
      export: false,
      extern: EExternLanguage.None,
      requiresHoisting: false,
      memberOfStruct: null,
      mutability: mutability,
      name: name,
      parentSymbolId: null,
      sourceloc: sourceloc,
      type: type,
      variableContext: EVariableContext.FunctionLocal,
    } satisfies Semantic.VariableSymbol)[1];
  }

  private localDefinition(
    symbolId: Semantic.SymbolId,
    value: Semantic.ExprId,
    sourceloc: SourceLoc
  ): Semantic.StatementId {
    const symbol = this.sr.symbolNodes.get(symbolId);
    assert(symbol.variant === Semantic.ENode.VariableSymbol);
    return this.sr.b.addStatement(this.sr, {
      variant: Semantic.ENode.VariableStatement,
      name: symbol.name,
      comptime: false,
      sourceloc: sourceloc,
      value: value,
      intrinsicTakeAddrOfValue: false,
      stackrefInit: null,
      variableSymbol: symbolId,
    })[1];
  }

  // `for x, i in t`: a plain counting loop over the elements, `x` being the
  // element as a run-time index yields it (the union of the element types).
  //
  //   { <bind t>; for (let k = 0; k < n; k = k + 1) { const x = t[k];
  //     const i = k; <body> } }
  //
  // `i` is a copy of the counter, so the body cannot move the loop.
  private forEachOverTuple(
    s: Collect.ForEachStatement,
    tupleId: Semantic.ExprId,
    tuple: Semantic.TupleDatatypeDef,
    inference: Semantic.Inference
  ): {
    statementId: Semantic.StatementId;
    flow: Semantic.FlowResult;
    writes: Semantic.WriteResult;
  } {
    const sourceloc = s.sourceloc;
    const elementType = this.tupleElementUnion(
      tupleId,
      tuple,
      `'for ${s.loopVariable} in ...' over`,
      sourceloc
    );
    this.rejectNocopyTupleLoop(s, tuple);
    const intType = makePrimitiveAvailable(
      this.sr,
      EPrimitive.int,
      EDatatypeMutability.Default,
      sourceloc
    );

    const receiver = this.bindDispatchReceiver(tupleId, sourceloc);
    const counterId = this.loopLocal(
      makeTempName(),
      intType,
      EVariableMutability.Default,
      sourceloc
    );
    const counter = () => this.sr.b.symbolValue(counterId, sourceloc)[1];

    const loopVariableId = this.loopLocal(
      s.loopVariable,
      elementType,
      EVariableMutability.Const,
      sourceloc
    );
    // `const int`, as an array loop's index: the same type, so a generic
    // function it is passed to is instantiated once.
    const indexVariableId = s.indexVariable
      ? this.loopLocal(
          s.indexVariable,
          makePrimitiveAvailable(
            this.sr,
            EPrimitive.int,
            EDatatypeMutability.Const,
            sourceloc
          ),
          EVariableMutability.Const,
          sourceloc
        )
      : null;

    if (!this.sr.syntheticScopeToVariableMap.has(s.body)) {
      this.sr.syntheticScopeToVariableMap.set(s.body, new Map());
    }
    const syntheticMap = this.sr.syntheticScopeToVariableMap.get(s.body)!;
    syntheticMap.set(s.loopVariable, loopVariableId);
    if (s.indexVariable && indexVariableId) {
      syntheticMap.set(s.indexVariable, indexVariableId);
    }
    const {
      flow: bodyFlow,
      writes,
      scopeId,
    } = this.withinLoopBody(() =>
      this.makeAndElaborateBlockScope(s.body, {
        lastExprIsEmit: false,
        unsafe: inference?.unsafe,
      })
    );
    syntheticMap.delete(s.loopVariable);
    if (s.indexVariable) {
      syntheticMap.delete(s.indexVariable);
    }

    const elementStatements = [
      this.localDefinition(
        loopVariableId,
        this.tupleDispatch(
          { ...receiver, prelude: [] },
          [],
          [],
          counterId,
          tuple,
          elementType,
          sourceloc
        )[1],
        sourceloc
      ),
    ];
    if (indexVariableId) {
      elementStatements.push(
        this.localDefinition(indexVariableId, counter(), sourceloc)
      );
    }
    this.prependToBlockScope(scopeId, elementStatements);

    const forStatement = this.sr.b.addStatement(this.sr, {
      variant: Semantic.ENode.ForStatement,
      body: scopeId,
      initStatement: this.localDefinition(
        counterId,
        this.sr.b.literal(0n, sourceloc)[1],
        sourceloc
      ),
      loopCondition: this.compareElaboratedExprs(
        counter(),
        this.sr.b.literal(BigInt(tuple.elements.length), sourceloc)[1],
        EBinaryOperation.LessThan,
        sourceloc
      )[1],
      loopIncrement: this.sr.b.assignment(
        counter(),
        EAssignmentOperation.Rebind,
        this.sr.b.binaryExpr(
          counter(),
          EBinaryOperation.Add,
          this.sr.b.literal(1n, sourceloc)[1],
          sourceloc
        )[1],
        this.currentContext.constraints,
        sourceloc,
        undefined
      )[1],
      sourceloc: sourceloc,
    })[1];

    const flow = Semantic.FlowResult.empty();
    flow.addExitFlows(receiver.source.flow);
    this.absorbLoopBodyFlow(flow, bodyFlow);
    const loopWrites = writes.withAll(receiver.source.writes);
    return {
      statementId: this.sr.b.exprStatement(
        this.sr.b.blockScopeExpr(
          this.sr.b.blockScope(
            [...receiver.prelude, forStatement],
            this.sr.b.noneExpr()[1],
            sourceloc
          )[1],
          flow,
          loopWrites
        )[1]
      )[1],
      flow: flow,
      writes: loopWrites,
    };
  }

  // `for comptime x, i in t`: unrolled, each `x` an element with its own
  // type and `i` its compile-time index, as over a parameter pack.
  private comptimeForEachOverTuple(
    s: Collect.ForEachStatement,
    tupleId: Semantic.ExprId,
    tuple: Semantic.TupleDatatypeDef,
    inference: Semantic.Inference
  ): {
    statementId: Semantic.StatementId;
    flow: Semantic.FlowResult;
    writes: Semantic.WriteResult;
  } {
    const sourceloc = s.sourceloc;
    this.rejectNocopyTupleLoop(s, tuple);
    const receiver = this.bindDispatchReceiver(tupleId, sourceloc);

    if (!this.sr.syntheticScopeToVariableMap.has(s.body)) {
      this.sr.syntheticScopeToVariableMap.set(s.body, new Map());
    }
    const syntheticMap = this.sr.syntheticScopeToVariableMap.get(s.body)!;
    const outerLoopValue = syntheticMap.get(s.loopVariable);
    const outerLoopIndex = s.indexVariable
      ? syntheticMap.get(s.indexVariable)
      : undefined;

    let loopIndexId: Semantic.SymbolId | undefined;
    if (s.indexVariable) {
      loopIndexId = this.sr.b.addSymbol(this.sr, {
        variant: Semantic.ENode.VariableSymbol,
        comptime: true,
        comptimeValue: null,
        concrete: true,
        export: false,
        extern: EExternLanguage.None,
        requiresHoisting: false,
        memberOfStruct: null,
        mutability: EVariableMutability.Const,
        name: s.indexVariable,
        parentSymbolId: null,
        sourceloc: sourceloc,
        type: makePrimitiveAvailable(
          this.sr,
          EPrimitive.int,
          EDatatypeMutability.Const,
          sourceloc
        ),
        variableContext: EVariableContext.FunctionLocal,
      } satisfies Semantic.VariableSymbol)[1];
    }

    const resultWrites = receiver.source.writes.withAll(
      Semantic.WriteResult.empty()
    );
    const resultFlow = Semantic.FlowResult.fallthrough();
    resultFlow.addExitFlows(receiver.source.flow);
    const allScopes: Semantic.StatementId[] = [...receiver.prelude];
    for (let i = 0; i < tuple.elements.length; i++) {
      // Each iteration is a distinct scope with distinct bindings (§1.6).
      this.comptimeUnrollGeneration++;
      const loopValueId = this.loopLocal(
        s.loopVariable,
        tuple.elements[i],
        EVariableMutability.Const,
        sourceloc
      );
      syntheticMap.set(s.loopVariable, loopValueId);
      if (s.indexVariable) {
        assert(loopIndexId);
        const loopIndex = this.sr.symbolNodes.get(loopIndexId);
        assert(loopIndex.variant === Semantic.ENode.VariableSymbol);
        loopIndex.comptimeValue = this.sr.b.literalValue(
          { type: EPrimitive.int, unit: null, value: BigInt(i) },
          sourceloc
        )[1];
        syntheticMap.set(s.indexVariable, loopIndexId);
      }

      const { flow, writes, scopeId } = this.makeAndElaborateBlockScope(
        s.body,
        {
          lastExprIsEmit: false,
          unsafe: inference?.unsafe,
        }
      );
      this.prependToBlockScope(scopeId, [
        this.localDefinition(
          loopValueId,
          this.sr.b.memberAccessRaw(
            receiver.ref(),
            Semantic.tupleElementName(i),
            tuple.elements[i],
            true,
            sourceloc
          )[1],
          sourceloc
        ),
      ]);
      resultFlow.addAll(flow);
      resultWrites.addAll(writes);

      if (outerLoopValue === undefined) {
        syntheticMap.delete(s.loopVariable);
      } else {
        syntheticMap.set(s.loopVariable, outerLoopValue);
      }
      if (s.indexVariable) {
        if (outerLoopIndex === undefined) {
          syntheticMap.delete(s.indexVariable);
        } else {
          syntheticMap.set(s.indexVariable, outerLoopIndex);
        }
      }

      allScopes.push(
        this.sr.b.exprStatement(
          this.sr.b.blockScopeExpr(scopeId, flow, writes)[1]
        )[1]
      );
    }
    resultFlow.add(Semantic.FlowType.Fallthrough);

    return {
      statementId: this.sr.b.exprStatement(
        this.sr.b.blockScopeExpr(
          this.sr.b.blockScope(allScopes, this.sr.b.noneExpr()[1], sourceloc)[1],
          resultFlow,
          resultWrites
        )[1]
      )[1],
      flow: resultFlow,
      writes: resultWrites,
    };
  }


  arraySubscript(arraySubscript: Collect.ArraySubscriptExpr) {
    if (arraySubscript.indices.length > 1) {
      throw new CompilerError(
        "Multidimensional array subscripting is not implemented yet",
        arraySubscript.sourceloc,
        HazeErrorCode.MultidimensionalArraySubscriptingNotImplementedYet
      );
    }
    let [value, valueId] = this.expr(arraySubscript.expr, undefined);

    const rawIndex = arraySubscript.indices[0];
    if (rawIndex.type === "slice") {
      const indices: {
        start: Semantic.ExprId | null;
        end: Semantic.ExprId | null;
      }[] = [
        {
          end: null,
          start: null,
        },
      ];

      if (rawIndex.start) {
        const [startIndex, startIndexId] = this.expr(rawIndex.start, undefined);
        indices[0].start = startIndexId;
        const startIndexType = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(startIndex.type).type
        );
        if (
          startIndexType.variant !== Semantic.ENode.PrimitiveDatatype ||
          !Conversion.isInteger(startIndexType.primitive)
        ) {
          throw new CompilerError(
            "Only integers can be used to index arrays",
            arraySubscript.sourceloc,
            HazeErrorCode.OnlyIntegersCanBeUsedIndexArrays
          );
        }
      }
      if (rawIndex.end) {
        const [endIndex, endIndexId] = this.expr(rawIndex.end, undefined);
        indices[0].end = endIndexId;
        const endIndexType = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(endIndex.type).type
        );
        if (
          endIndexType.variant !== Semantic.ENode.PrimitiveDatatype ||
          !Conversion.isInteger(endIndexType.primitive)
        ) {
          throw new CompilerError(
            "Only integers can be used to index arrays",
            arraySubscript.sourceloc,
            HazeErrorCode.OnlyIntegersCanBeUsedIndexArrays2
          );
        }
      }

      const valueType = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(value.type).type
      );

      if (
        valueType.variant !== Semantic.ENode.FixedArrayDatatype &&
        valueType.variant !== Semantic.ENode.DynamicArrayDatatype
      ) {
        throw new CompilerError(
          `Expression of type ${Semantic.serializeTypeUseWithAliasAKA(this.sr, value.type)} cannot be subscripted`,
          arraySubscript.sourceloc,
          HazeErrorCode.ExpressionTypeCannotBeSubscripted
        );
      }

      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ArraySliceExpr,
        instanceIds: [],
        expr: valueId,
        indices: indices,
        type: makeDynamicArrayDatatypeAvailable(
          this.sr,
          valueType.datatype,
          EDatatypeMutability.Default,
          EStorageClass.Value,
          arraySubscript.sourceloc
        ),
        sourceloc: arraySubscript.sourceloc,
        isTemporary: true,
        flow: value.flow,
        writes: value.writes,
      });
    }
    // Compile-time struct field type lookup: MyStruct["fieldName"] → DatatypeAsValueExpr for field type
    {
      let [normalizedValue, normalizedValueId] = this.normalizeTypeDefValueExpr(
        valueId,
        arraySubscript.sourceloc
      );
      // If still not a DatatypeAsValueExpr, try to resolve hzstd_meta_type_t via CTFE
      // (e.g. T.variants[0]["field"] where variants[0] has type hzstd_meta_type_t)
      if (normalizedValue.variant !== Semantic.ENode.DatatypeAsValueExpr) {
        const typeUseForCheck = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(normalizedValue.type)
        );
        const typeDefForCheck = this.sr.typeDefNodes.get(typeUseForCheck.type);
        if (
          typeDefForCheck.variant === Semantic.ENode.StructDatatype &&
          typeDefForCheck.originalCollectedDefinition ===
            (-1 as Collect.TypeDefId) &&
          typeDefForCheck.name === "hzstd_meta_type_t"
        ) {
          const ctResult = evalCT(this.sr, normalizedValueId);
          if (ctResult !== null && ctResult.kind === "type") {
            [normalizedValue, normalizedValueId] = this.sr.b.datatypeUseAsValue(
              ctResult.typeUseId,
              arraySubscript.sourceloc
            );
          }
        }
      }
      if (normalizedValue.variant === Semantic.ENode.DatatypeAsValueExpr) {
        const resolvedTypeUse = this.sr.typeUseNodes.get(
          this.sr.e.resolveAlias(normalizedValue.type)
        );
        const resolvedTypeDef = this.sr.typeDefNodes.get(resolvedTypeUse.type);
        if (resolvedTypeDef.variant === Semantic.ENode.StructDatatype) {
          const fieldName = this.evalCTFEStringArgument(
            rawIndex.value,
            "datatype field access",
            arraySubscript.sourceloc
          );
          for (const memberId of resolvedTypeDef.members) {
            const member = this.sr.symbolNodes.get(memberId);
            if (
              member.variant === Semantic.ENode.VariableSymbol &&
              member.name === fieldName
            ) {
              assert(member.type !== null);
              return this.sr.b.datatypeUseAsValue(
                member.type,
                arraySubscript.sourceloc
              );
            }
          }
          throw new CompilerError(
            `Struct '${Semantic.serializeTypeUse(this.sr, normalizedValue.type)}' does not have a field named '${fieldName}'`,
            arraySubscript.sourceloc,
            HazeErrorCode.StructDoesNotHaveFieldNamed
          );
        }
      }
    }

    const [index, indexId] = this.expr(rawIndex.value, undefined);
    const indexType = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(index.type).type
    );

    // ShallowReactive<DynamicArray<T>> has no hzstd_reactive_array_t wrapper
    // (see reactive.hz) -- unwrap it to the plain array here so the generic
    // subscript logic below applies, giving a plain, untracked element read.
    // This must happen BEFORE exprType/valueType are captured, since those
    // are used by the plain-array path just below.
    {
      const preUnwrapTypeDef = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(value.type)).type
      );
      if (preUnwrapTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype) {
        const innerTypeDef = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(preUnwrapTypeDef.wrappedType)
          ).type
        );
        if (innerTypeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
          valueId = this.unwrapReactiveOrComputedIfPossible(valueId);
          value = this.sr.exprNodes.get(valueId);
        }
      }
    }

    const exprTypeUse = this.sr.typeUseNodes.get(value.type);
    const exprType = this.sr.typeDefNodes.get(exprTypeUse.type);
    const valueType = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(value.type).type
    );

    // Intercept deep Reactive<DynamicArray<T>> subscript before plain array
    // handling -- indexing it needs to go through the hzstd_reactive_array_t
    // wrapper for per-element tracking, which elaborateReactiveArraySubscript
    // sets up. (Shallow was already unwrapped above.)
    {
      const resolvedExprType = this.sr.typeDefNodes.get(
        this.sr.typeUseNodes.get(this.sr.e.resolveAlias(value.type)).type
      );
      if (resolvedExprType.variant === Semantic.ENode.ReactiveDatatype) {
        const innerTypeDef = this.sr.typeDefNodes.get(
          this.sr.typeUseNodes.get(
            this.sr.e.resolveAlias(resolvedExprType.wrappedType)
          ).type
        );
        if (innerTypeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
          return this.elaborateReactiveArraySubscript(
            valueId,
            innerTypeDef,
            indexId,
            arraySubscript.sourceloc
          );
        }
      }
    }

    if (
      exprType.variant === Semantic.ENode.FixedArrayDatatype ||
      exprType.variant === Semantic.ENode.DynamicArrayDatatype
    ) {
      if (
        indexType.variant !== Semantic.ENode.PrimitiveDatatype ||
        !Conversion.isInteger(indexType.primitive)
      ) {
        throw new CompilerError(
          "Only integers can be used to index arrays",
          arraySubscript.sourceloc,
          HazeErrorCode.OnlyIntegersCanBeUsedIndexArrays3
        );
      }

      // An array of types (`T.elements`, `T.variants`) exists only at
      // compile time, so an index past its end can never run: it is an error
      // here, not a panic.
      if (
        exprType.variant === Semantic.ENode.FixedArrayDatatype &&
        this.isMetaTypeValueType(exprType.datatype)
      ) {
        const known = evalCT(this.sr, indexId);
        if (
          known !== null &&
          known.kind === "int" &&
          (known.value < 0n || known.value >= exprType.length)
        ) {
          throw new CompilerError(
            `Index ${known.value} is out of range for the compile-time array of ${exprType.length} types`,
            arraySubscript.sourceloc,
            HazeErrorCode.TupleIndexOutOfRange
          );
        }
      }

      if (
        valueType.variant !== Semantic.ENode.FixedArrayDatatype &&
        valueType.variant !== Semantic.ENode.DynamicArrayDatatype
      ) {
        throw new CompilerError(
          `Expression of type ${Semantic.serializeTypeUseWithAliasAKA(this.sr, value.type)} cannot be subscripted`,
          arraySubscript.sourceloc,
          HazeErrorCode.ExpressionTypeCannotBeSubscripted2
        );
      }

      // `arr[i]` denotes storage INSIDE the array, not a copy, so when
      // the array itself is `mut` the element has to be mutable too --
      // otherwise an in-place edit like `lines[i].insert(...)` is
      // rejected and callers must rebuild the whole array to change one
      // element.
      //
      // Restricted to mut DYNAMIC arrays of struct elements on purpose:
      // widening this to every subscript re-mangles common value types
      // (int/str/...) and makes generic stdlib functions such as
      // fmt.format_to monomorphize twice, which is a duplicate-symbol
      // error at C compile time.
      let elementTypeUse = valueType.datatype;
      if (
        valueType.variant === Semantic.ENode.DynamicArrayDatatype &&
        exprTypeUse.mutability === EDatatypeMutability.Mut
      ) {
        const elemUse = this.sr.typeUseNodes.get(elementTypeUse);
        const elemDef = this.sr.typeDefNodes.get(elemUse.type);
        if (
          elemDef.variant === Semantic.ENode.StructDatatype &&
          elemUse.mutability !== EDatatypeMutability.Mut
        ) {
          elementTypeUse = makeTypeUse(
            this.sr,
            elemUse.type,
            EDatatypeMutability.Mut,
            elemUse.storage,
            arraySubscript.sourceloc
          )[1];
        }
      }

      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.ArraySubscriptExpr,
        instanceIds: [],
        expr: valueId,
        indices: [indexId],
        type: elementTypeUse,
        sourceloc: arraySubscript.sourceloc,
        isTemporary: false,
        flow: value.flow,
        writes: value.writes,
      });
    }

    {
      const tuple = this.tupleTypeOf(valueId);
      if (tuple) {
        if (arraySubscript.indices.length !== 1) {
          throw new CompilerError(
            "A tuple takes exactly one index",
            arraySubscript.sourceloc,
            HazeErrorCode.TupleIndexNotInteger
          );
        }
        const known = this.compileTimeTupleIndex(indexId);
        if (known !== null) {
          return this.tupleElement(
            valueId,
            tuple,
            known,
            arraySubscript.sourceloc
          );
        }
        return this.tupleDynamicElement(
          valueId,
          tuple,
          indexId,
          arraySubscript.sourceloc
        );
      }
    }

    if (valueType.variant === Semantic.ENode.ParameterPackDatatype) {
      assert(valueType.parameters);
      const index = EvalCTFENumericValue(
        this.sr,
        indexId,
        this.sr.exprNodes.get(indexId).sourceloc
      );
      if (index < 0 || index >= valueType.parameters.length) {
        throw new CompilerError(
          `Array out of bounds: Index ${index} does not name a parameter in parameter pack of length ${valueType.parameters.length}.`,
          arraySubscript.sourceloc,
          HazeErrorCode.ArrayOutOfBoundsInComptimeParameterPack
        );
      }
      const param = valueType.parameters[Number(index)];
      const [elementExpr, elementId] = this.sr.b.symbolValue(
        param,
        arraySubscript.sourceloc
      );
      const crossedLambda = this.packAccessCrossedLambda.get(valueId);
      if (crossedLambda) {
        this.addCaptureToLambda(crossedLambda, elementId, param);
      }
      return [elementExpr, elementId] as const;
    }

    if (
      exprType.variant === Semantic.ENode.PrimitiveDatatype &&
      // ONLY pure Haze strings are allowed, c strings cannot be indexed directly because the length is not known
      // and it cannot be bounds checked. If indexing is required, first convert the c string to a haze string.
      exprType.primitive === EPrimitive.str
    ) {
      if (arraySubscript.indices.length !== 1) {
        throw new CompilerError(
          "Strings cannot be indexed in multiple dimensions",
          arraySubscript.sourceloc,
          HazeErrorCode.StringsCannotBeIndexedMultipleDimensions
        );
      }
      return this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.StringSubscriptExpr,
        expr: valueId,
        index: indexId,
        instanceIds: [],
        isTemporary: true,
        sourceloc: arraySubscript.sourceloc,
        type: this.sr.b.u8Type(),
        flow: value.flow,
        writes: value.writes,
      });
    }
    if (exprType.variant === Semantic.ENode.StructDatatype) {
      this.ensureOperatorOverloadsElaborated(
        value.type,
        "__operator_subscript",
        arraySubscript.sourceloc
      );

      const overloads = new Set<Semantic.SymbolId>();

      for (const mId of exprType.methods) {
        const method = this.sr.symbolNodes.get(mId);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        if (method.overloadedOperator === EOverloadedOperator.Subscript) {
          overloads.add(mId);
        }
      }

      // First try to find exact match
      let exactMatchId = undefined as Semantic.SymbolId | undefined;
      for (const mId of overloads) {
        const method = this.sr.symbolNodes.get(mId);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        const ftype = this.sr.typeDefNodes.get(method.type);
        assert(ftype.variant === Semantic.ENode.FunctionDatatype);

        if (ftype.parameters.length !== 1) {
          continue;
        }
        if (
          this.sr.typeUseNodes.get(ftype.parameters[0].type).type !==
          this.sr.typeUseNodes.get(index.type).type
        ) {
          continue;
        }

        // Exact match found
        if (exactMatchId !== undefined) {
          throw new CompilerError(
            "Operator access is ambiguous",
            value.sourceloc,
            HazeErrorCode.OperatorAccessAmbiguous2
          );
        }
        exactMatchId = mId;
      }
      if (exactMatchId) {
        const method = this.sr.symbolNodes.get(exactMatchId);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        const ftype = this.sr.typeDefNodes.get(method.type);
        assert(ftype.variant === Semantic.ENode.FunctionDatatype);

        const instanceIds: Semantic.InstanceId[] = [];

        assert(this.inFunction);
        const functionSymbol = this.sr.symbolNodes.get(this.inFunction);
        assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
        instanceIds.forEach((i) => functionSymbol.createsInstanceIds.add(i));

        return this.sr.b.addExpr(this.sr, {
          variant: Semantic.ENode.ExprCallExpr,
          instanceIds: instanceIds,
          arguments: [indexId],
          calledExpr: this.sr.b.callableExpr(
            exactMatchId,
            {
              type: "method",
              thisExprType: this.operatorReceiverType(
                exactMatchId,
                value.type,
                arraySubscript.sourceloc
              ),
            },
            {
              type: "method",
              thisExpr: valueId,
            },
            arraySubscript.sourceloc
          )[1],
          type: ftype.returnType,
          sourceloc: arraySubscript.sourceloc,
          isTemporary: true,
          flow: value.flow,
          writes: value.writes,
        });
      }

      throw new CompilerError(
        `No exact overloaded operator in type '${Semantic.serializeTypeUseWithAliasAKA(
          this.sr,
          value.type
        )}' for index type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, index.type)}' is available`,
        value.sourceloc,
        HazeErrorCode.NoExactOverloadedOperatorTypeIndexTypeAvailable
      );
    }
    throw new CompilerError(
      `Expression of type '${Semantic.serializeTypeUseWithAliasAKA(this.sr, value.type)}' cannot be subscripted`,
      value.sourceloc,
      HazeErrorCode.ExpressionTypeCannotBeSubscripted3
    );
  }

  // Only ever reached for the DEEP case (rx.reactive<[]T>()) -- see the call
  // site's comment. ShallowReactive<[]T> is unwrapped to a plain array
  // before subscripting and never reaches this function.
  private elaborateReactiveArraySubscript(
    exprId: Semantic.ExprId,
    innerArrayType: Semantic.DynamicArrayDatatypeDef,
    indexId: Semantic.ExprId,
    sourceloc: SourceLoc
  ): [Semantic.Expression, Semantic.ExprId] {
    const expr = this.sr.exprNodes.get(exprId);
    // innerArrayType.datatype is Reactive<T> (deep-reactive promotion).
    const promotedElemTypeId = innerArrayType.datatype;
    const promotedElemMangle = Semantic.mangleTypeUse(
      this.sr,
      promotedElemTypeId
    );
    const promotedElemCName = promotedElemMangle.wasMangled
      ? "_H" + promotedElemMangle.name
      : promotedElemMangle.name;

    const funcname = `__hz_reactive_array_get_${promotedElemMangle.name}`;

    const thisExprTypeId = makeTypeUse(
      this.sr,
      this.sr.typeUseNodes.get(expr.type).type,
      EDatatypeMutability.Mut,
      EStorageClass.Ref,
      sourceloc
    )[1];

    let funcId: Semantic.SymbolId;
    if (this.sr.syntheticFunctions.has(funcname)) {
      funcId = this.sr.syntheticFunctions.get(funcname)!;
    } else {
      const functionType = makeRawFunctionDatatypeAvailable(this.sr, {
        parameters: [{ optional: false, type: this.sr.b.intType() }],
        returnType: promotedElemTypeId,
        requires: {
          final: true,
          pure: false,
          noreturn: false,
          noreturnIf: null,
        },
        sourceloc: sourceloc,
        vararg: false,
      });
      const body = `__c__("HZSTD_REACTIVE_ARRAY_READ_TRACK(this); return HZSTD_DYNAMIC_ARRAY_GET(this->data, ${promotedElemCName}, index);");`;
      const [, id] = this.sr.b.syntheticFunctionFromCode({
        functionTypeId: functionType,
        parameterNames: ["index"],
        funcname: funcname,
        bodySourceCode: body,
        currentScope: this.currentContext.currentScope,
        sourceloc: sourceloc,
        envType: { type: "method", thisExprType: thisExprTypeId },
      });
      funcId = id;
      this.sr.syntheticFunctions.set(funcname, id);
    }

    const callableId = this.sr.b.callableExpr(
      funcId,
      { type: "method", thisExprType: thisExprTypeId },
      { type: "method", thisExpr: exprId },
      sourceloc
    )[1];

    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.ExprCallExpr,
      instanceIds: [],
      arguments: [indexId],
      calledExpr: callableId,
      type: promotedElemTypeId,
      sourceloc: sourceloc,
      isTemporary: true,
      flow: expr.flow,
      writes: expr.writes,
    });
  }

  parenthesisExpr(
    parenthesisExpr: Collect.ParenthesisExpr,
    inference: Semantic.Inference
  ) {
    return this.expr(parenthesisExpr.expr, inference);
  }

  explicitCastExpr(
    castExpr: Collect.ExplicitCastExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const targetType = this.elaborateDatatype(castExpr.targetType);
    const castedExpr = this.sr.cc.exprNodes.get(castExpr.expr);
    let innerInference: Semantic.Inference | undefined;
    if (castedExpr.variant === Collect.ENode.AggregateLiteralExpr) {
      innerInference = {
        gonnaInstantiateStructWithType: targetType,
      };
    } else if (castedExpr.variant === Collect.ENode.ParenthesisExpr) {
      const innerExpr = this.sr.cc.exprNodes.get(castedExpr.expr);
      if (innerExpr.variant === Collect.ENode.AggregateLiteralExpr) {
        innerInference = {
          gonnaInstantiateStructWithType: targetType,
        };
      }
    }

    const result = Conversion.MakeConversionOrThrow(
      this.sr,
      this.expr(castExpr.expr, innerInference)[1],
      targetType,
      this.currentContext.constraints,
      castExpr.sourceloc,
      Conversion.Mode.Explicit,
      inference?.unsafe ?? false
    );
    return [this.sr.exprNodes.get(result), result];
  }

  // postIncr(postIncr: Collect.PostIncrExpr) {
  //   // const [e, eId] = this.expr(postIncr.expr, undefined);

  //   // const unwrappedValueId = this.unwrapReactiveOrComputedIfPossible(eId);

  //   // // this.sr.e.assignmentExpr
  //   // this.sr.b.assignment(eId);
  //   //   this.sr.b.binaryExpr(eId, unwrappedValueId);

  //   // if (postIncr.operation === EIncrOperation.Incr) {
  //   //   // x++ -> x = x + 1
  //   // }

  //   // const instanceIds: Semantic.InstanceId[] = [];
  //   // const writes = this.sr.b.updateLHSDependencies(eId, instanceIds);

  //   // this.sr.b.addExpr(this.sr, {
  //   //   variant: Semantic.ENode.PostIncrExpr,
  //   //   instanceIds: [],
  //   //   type: e.type,
  //   //   expr: eId,
  //   //   operation: postIncr.operation,
  //   //   sourceloc: postIncr.sourceloc,
  //   //   isTemporary: true,
  //   //   flow: e.flow,
  //   //   writes: Semantic.WriteResult.empty().withAll(writes),
  //   // });

  //   assert(this.inFunction);
  //   const functionSymbol = this.sr.symbolNodes.get(this.inFunction);
  //   assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);

  //   const [blockScope, blockScopeId] = Collect.makeScope(this.sr.cc, {
  //     variant: Collect.ENode.BlockScope,
  //     owningSymbol: functionSymbol.originalCollectedFunction,
  //     parentScope: this.currentContext.currentScope,
  //     sourceloc: postIncr.sourceloc,
  //     statements: [],
  //     emittedExpr: null,
  //     unsafe: true,
  //     symbols: new Set(),
  //   });

  //   const [e, eId] = this.expr(postIncr.expr, undefined);

  //   const tmpVar = defineVariableSymbol(
  //     this.sr.cc,
  //     {
  //       variant: Collect.ENode.VariableSymbol,
  //       name: "*__tmp",
  //       comptime: false,
  //       type: null,
  //       mutability: EVariableMutability.Let,
  //       globalValueInitializer: null,
  //       variableContext: EVariableContext.FunctionLocal,
  //       sourceloc: postIncr.sourceloc,
  //     },
  //     blockScopeId,
  //   )[1];
  //   addStatement(this.sr.cc, blockScopeId, {
  //     variant: Collect.ENode.VariableDefinitionStatement,
  //     sourceloc: postIncr.sourceloc,
  //     value: Collect.makeExpr(this.sr.cc, {
  //       variant: Collect.ENode.SymbolValueExpr,
  //       genericArgs: [],
  //       name: "uninitialized",
  //       sourceloc: postIncr.sourceloc,
  //     })[1],
  //     comptime: false,
  //     variableSymbol: tmpVar,
  //   });

  //   // addStatement(cc, blockScopeId, {
  //   //   variant: Collect.ENode.ExprStatement,
  //   //   expr: collectExpr(cc, astStatement.expr, { currentParentScope: blockScopeId }),
  //   //   sourceloc: astStatement.sourceloc,
  //   // });

  //   const collectedExprId = Collect.makeExpr(this.sr.cc, {
  //     variant: Collect.ENode.BlockScopeExpr,
  //     scope: blockScopeId,
  //     sourceloc: postIncr.sourceloc,
  //   })[1];

  //   return this.expr(collectedExprId, undefined);

  //   // const [e, eId] = lowerExpr(lr, expr.expr, flattened, instanceInfo);

  //   const statements: Lowered.StatementId[] = [];
  //   const [_, tempvarId] = storeInTempVarAndGet(lr, e.type, eId, expr.sourceloc, statements);

  //   statements.push(
  //     Lowered.addStatement(lr, {
  //       variant: Lowered.ENode.ExprStatement,
  //       expr: Lowered.addExpr(lr, {
  //         variant: Lowered.ENode.ExprAssignmentExpr,
  //         target: eId,
  //         assignRefTarget: false,
  //         type: e.type,
  //         value: Lowered.addExpr(lr, {
  //           variant: Lowered.ENode.BinaryExpr,
  //           left: eId,
  //           operation:
  //             expr.operation === EIncrOperation.Incr
  //               ? EBinaryOperation.Add
  //               : EBinaryOperation.Subtract,
  //           plainResultType: lr.typeUseNodes.get(e.type).type,
  //           right: lowerExpr(
  //             lr,
  //             lr.sr.b.literal(1n, expr.sourceloc)[1],
  //             statements,
  //             instanceInfo,
  //           )[1],
  //           type: e.type,
  //         })[1],
  //       })[1],
  //       sourceloc: expr.sourceloc,
  //     })[1],
  //   );

  //   return Lowered.addExpr(lr, {
  //     variant: Lowered.ENode.BlockScopeExpr,
  //     block: Lowered.addBlockScope(lr, {
  //       definesVariables: true,
  //       statements: statements,
  //       emittedExpr: tempvarId,
  //     })[1],
  //     sourceloc: expr.sourceloc,
  //     type: lowerTypeUse(lr, expr.type),
  //   });
  // }

  // preIncr(preIncr: Collect.PreIncrExpr) {
  //   const [e, eId] = this.expr(preIncr.expr, undefined);

  //   const instanceIds: Semantic.InstanceId[] = [];
  //   const writes = this.sr.b.updateLHSDependencies(eId, instanceIds);

  //   return this.sr.b.addExpr(this.sr, {
  //     variant: Semantic.ENode.PreIncrExpr,
  //     instanceIds: instanceIds,
  //     type: e.type,
  //     expr: eId,
  //     operation: preIncr.operation,
  //     sourceloc: preIncr.sourceloc,
  //     isTemporary: true,
  //     flow: e.flow,
  //     writes: Semantic.WriteResult.empty().withAll(writes),
  //   });
  // }

  blockScopeExpr(
    blockScopeExpr: Collect.BlockScopeExpr,
    inference: Semantic.Inference
  ) {
    const { flow, scope, scopeId, writes } = this.withScopes(
      {
        currentScope: blockScopeExpr.scope,
        genericsScope: blockScopeExpr.scope,
      },
      () =>
        this.makeAndElaborateBlockScope(blockScopeExpr.scope, {
          lastExprIsEmit: true,
          unsafe: inference?.unsafe,
        })
    );

    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.BlockScopeExpr,
      instanceIds: [],
      block: scopeId,
      flow: flow,
      writes: writes,
      isTemporary: true,
      // `do { a }` hands out a copy of `a`, and a local declared inside the
      // block is no different: there is no last-use move (§9.3).
      emitsNamedValue: !Conversion.isFreshValue(this.sr, scope.emittedExpr),
      type: this.sr.exprNodes.get(scope.emittedExpr).type,
      sourceloc: blockScopeExpr.sourceloc,
    });
  }

  callableExpr(
    callable: Collect.CallableExpr,
    inference: Semantic.Inference
  ): [Semantic.Expression, Semantic.ExprId] {
    const functionSignatureId = this.elaborateFunctionSignature(
      callable.functionSymbol
    );
    const functionSignature = this.sr.symbolNodes.get(functionSignatureId);
    assert(functionSignature.variant === Semantic.ENode.FunctionSignature);

    const collectedFuncSym = this.sr.cc.symbolNodes.get(
      callable.functionSymbol
    );
    assert(collectedFuncSym.variant === Collect.ENode.FunctionSymbol);

    const hasInferredParams = functionSignature.parameters.some(
      (p) => p.kind === "normal" && p.type === null
    );

    // If the call site tells us what callable type is expected, and the lambda has
    // no explicit return-type annotation and/or has parameters with no explicit
    // type, inject the missing types from the expected callable type so that
    // struct-literal inference and parameter-type inference work inside the body.
    // Explicit annotations are never overwritten -- we only ever assign into a
    // parameter slot that is still null. Only a concrete type is injected:
    // generic deduction elaborates a closure against a callee parameter type
    // whose undeduced generics are still placeholders (its result type, as
    // in `map`'s U), and such a return type comes from the body instead.
    if (
      inference?.gonnaInstantiateStructWithType &&
      (functionSignature.returnType === null || hasInferredParams)
    ) {
      const expectedTypeUse = this.sr.typeUseNodes.get(
        this.sr.e.resolveAlias(inference.gonnaInstantiateStructWithType)
      );
      const expectedTypeDef = this.sr.typeDefNodes.get(expectedTypeUse.type);
      if (expectedTypeDef.variant === Semantic.ENode.CallableDatatype) {
        const funcTypeDef = this.sr.typeDefNodes.get(
          expectedTypeDef.functionType
        );
        if (funcTypeDef.variant === Semantic.ENode.FunctionDatatype) {
          if (
            functionSignature.returnType === null &&
            this.isConcreteType(funcTypeDef.returnType)
          ) {
            functionSignature.returnType = funcTypeDef.returnType;
          }
          functionSignature.parameters.forEach((p, i) => {
            if (p.kind !== "normal" || p.type !== null) {
              return;
            }
            const expectedParam = funcTypeDef.parameters[i];
            if (expectedParam && this.isConcreteType(expectedParam.type)) {
              p.type = expectedParam.type;
            }
          });
        }
      }
    }

    // Any parameter whose type is still unknown could not be inferred from
    // context (and wasn't given explicitly) -- this is the only case in which
    // closure parameter inference is a user-facing error.
    const stillMissing = functionSignature.parameters.find(
      (p) => p.kind === "normal" && p.type === null
    );
    if (stillMissing) {
      assert(stillMissing.kind === "normal");
      throw new CompilerError(
        `Cannot infer the type of closure parameter '${stillMissing.name}'. Please add an explicit type annotation.`,
        callable.sourceloc,
        HazeErrorCode.CannotInferClosureParameterType
      );
    }

    // Thread the resolved types into the parameter variables used inside the
    // closure body. A closure parameter with no explicit annotation has no
    // Collect.ExprId to elaborate from, so elaborateVariableSymbolInScope()
    // can't derive its type the normal way -- give it the type resolved above
    // via elaborationTypeOverride instead (the same mechanism already used for
    // attempt/else/recover error-binding types).
    if (hasInferredParams) {
      assert(collectedFuncSym.functionScope !== null);
      const functionScope = this.sr.cc.scopeNodes.get(
        collectedFuncSym.functionScope
      );
      assert(functionScope.variant === Collect.ENode.FunctionScope);
      collectedFuncSym.parameters.forEach((p, i) => {
        if (p.kind !== "normal" || p.type !== null) {
          return;
        }
        const sigParam = functionSignature.parameters[i];
        assert(sigParam.kind === "normal" && sigParam.type !== null);
        const varSymId = [...functionScope.symbols].find((sId) => {
          const s = this.sr.cc.symbolNodes.get(sId);
          return (
            s.variant === Collect.ENode.VariableSymbol && s.name === p.name
          );
        });
        assert(varSymId !== undefined);
        this.currentContext.elaborationTypeOverride.set(
          varSymId,
          sigParam.type
        );
      });
    }

    const envType: Semantic.EnvBlockType = {
      type: "lambda",
      captures: [],
    };
    const envValue: Semantic.EnvBlockValue = {
      type: "lambda",
      captures: [],
    };

    // We have to do this very weirdly, because we need to define the callable expression.
    // To do so, we need to elaborate the function. But as soon as the function elaborates,
    // the body is elaborated, which does the SymbolValueExpr. This uses the context
    // and tries to find the CallableExpr. But it does not exist yet. So we have to do this
    // half baked to create the callable, THEN put the callable in the context,
    // THEN elaborate the function, and THEN put everything back together.
    const [callableExpr, callableExprId] = this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.CallableExpr,
      functionSymbol: -1 as Semantic.SymbolId,
      instanceIds: [],
      isTemporary: true,
      sourceloc: callable.sourceloc,
      envType: envType,
      envValue: envValue,
      type: -1 as Semantic.TypeUseId,
      flow: Semantic.FlowResult.fallthrough(),
      writes: Semantic.WriteResult.empty(),
    });
    this.currentContext.elaboratedLambdaExprs.set(
      callable.lambdaScope,
      callableExprId
    );

    // bypassCache: the func-def cache is keyed by (originalFunction, genericArgs,
    // paramPackTypes, parentSymbolId) -- none of which vary between two lambda
    // literals at the very same source location with the very same (empty)
    // generics, e.g. a closure created fresh on each iteration of a `for
    // comptime` unrolled loop. Without bypassing it here, the second and later
    // iterations would silently reuse the FIRST iteration's already-elaborated
    // closure -- including its capture list -- even though each iteration's
    // closure captures a distinct outer variable (a fresh per-iteration `let`).
    // Concretely this used to produce a closure function with zero parameters
    // that referenced a captured variable as a bare (uncaptured, out-of-scope)
    // identifier in the generated C. Named function generic instantiation
    // (elaborateFunctionSymbolWithGenerics) legitimately wants this cache;
    // lambdas, which are always elaborated fresh per call to callableExpr(),
    // must not participate in it.
    const elaboratedFunctionId = this.elaborateFunctionSymbol(
      functionSignatureId,
      functionSignature.parentSymbolId,
      [],
      envType,
      {
        bypassCache: true,
        immediateClosure: inference?.immediateCallable === true,
      }
    );
    const elaboratedFunction = this.sr.symbolNodes.get(elaboratedFunctionId);
    assert(elaboratedFunction.variant === Semantic.ENode.FunctionSymbol);

    // Now everything is known, so we can fix it up
    callableExpr.functionSymbol = elaboratedFunctionId;
    callableExpr.type = makeCallableDatatypeAvailable(this.sr, {
      functionType: elaboratedFunction.type,
      sourceloc: callable.sourceloc,
    });

    // Make the lambda transitive. Simply access all captures once by name, but outside of the lambda itself,
    // so if captures go across multiple lambdas, they will recursively be applied to all of them.
    for (const c of envValue.captures) {
      const varsym = this.sr.symbolNodes.get(c.variable);
      assert(varsym.variant === Semantic.ENode.VariableSymbol);
      const packOrigin = this.packElementOrigin.get(c.variable);
      if (packOrigin) {
        // A parameter pack element is only reachable as `pack[i]`.
        const [, packId] = Collect.makeExpr(this.sr.cc, {
          variant: Collect.ENode.SymbolValueExpr,
          genericArgs: [],
          name: packOrigin.packName,
          sourceloc: null,
        });
        const [, indexId] = Collect.makeExpr(this.sr.cc, {
          variant: Collect.ENode.LiteralExpr,
          literal: {
            type: EPrimitive.int,
            value: BigInt(packOrigin.index),
            unit: null,
          },
          sourceloc: null,
        });
        this.expr(
          Collect.makeExpr(this.sr.cc, {
            variant: Collect.ENode.ArraySubscriptExpr,
            expr: packId,
            indices: [{ type: "index", value: indexId }],
            sourceloc: null,
          })[1],
          undefined
        );
        continue;
      }
      // This synthetic re-resolution is not a use of the variable (the real
      // one was recorded inside the lambda body); the capture it may add to
      // an enclosing lambda is recorded by addCaptureToLambda as usual.
      const [, transitiveId] = this.expr(
        Collect.makeExpr(this.sr.cc, {
          variant: Collect.ENode.SymbolValueExpr,
          genericArgs: [],
          name: varsym.name,
          sourceloc: null,
        })[1],
        undefined
      );
      this.consumeParamUse(transitiveId);
    }

    // Now we know what is being captured, overwrite the env block of the function (globally unique so we can mutate it)
    elaboratedFunction.envType = envType;

    return [callableExpr, callableExprId];
  }

  ternaryExpr(ternary: Collect.TernaryExpr, inference: Semantic.Inference) {
    const [condition, conditionId] = this.expr(ternary.condition, {
      unsafe: inference?.unsafe,
    });

    const facts = this.conditionFacts(conditionId);

    let [then, thenId] = this.withAdditionalConstraints(facts.whenTrue, () =>
      this.expr(ternary.thenExpr, inference)
    );
    let [_else, elseId] = this.withAdditionalConstraints(facts.whenFalse, () =>
      this.expr(ternary.else, inference)
    );

    const flow = Semantic.FlowResult.empty();
    flow.addAll(then.flow);
    flow.addAll(_else.flow);

    const writes = Semantic.WriteResult.empty();
    writes.addAll(then.writes);
    writes.addAll(_else.writes);

    const resultTypes: Semantic.TypeUseId[] = [];
    if (then.flow.has(Semantic.FlowType.Fallthrough)) {
      resultTypes.push(then.type);
    }
    if (_else.flow.has(Semantic.FlowType.Fallthrough)) {
      resultTypes.push(_else.type);
    }

    let resultType: Semantic.TypeUseId | undefined;
    if (resultTypes.length === 0) {
      resultType = this.sr.b.noneType();
    } else {
      resultType = this.sr.b.untaggedUnionTypeUse(
        resultTypes,
        ternary.sourceloc
      );
    }

    if (then.flow.has(Semantic.FlowType.Fallthrough)) {
      thenId = Conversion.MakeConversionOrThrow(
        this.sr,
        thenId,
        resultType,
        this.currentContext.constraints,
        condition.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
    }
    if (_else.flow.has(Semantic.FlowType.Fallthrough)) {
      elseId = Conversion.MakeConversionOrThrow(
        this.sr,
        elseId,
        resultType,
        this.currentContext.constraints,
        condition.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      );
    }

    return this.sr.b.addExpr(this.sr, {
      variant: Semantic.ENode.TernaryExpr,
      condition: Conversion.MakeConversionOrThrow(
        this.sr,
        conditionId,
        this.sr.b.boolType(),
        this.currentContext.constraints,
        condition.sourceloc,
        Conversion.Mode.Implicit,
        inference?.unsafe ?? false
      ),
      thenExpr: thenId,
      else: elseId,
      flow: flow,
      writes: writes,
      instanceIds: [],
      isTemporary: true,
      sourceloc: ternary.sourceloc,
      type: resultType,
      thenProducesValue: then.flow.has(Semantic.FlowType.Fallthrough),
      elseProducesValue: _else.flow.has(Semantic.FlowType.Fallthrough),
    });
  }

  attemptExpr(attempt: Collect.AttemptExpr, inference: Semantic.Inference) {
    if (attempt.elseScope === null && attempt.recoverScope === null) {
      throw new InternalError(
        "attempt without else or recover block is not yet implemented in elaboration"
      );
    }

    const uniqueId = makeTempId();
    const [attemptExpr, attemptExprId] =
      this.sr.b.addExpr<Semantic.AttemptExpr>(this.sr, {
        variant: Semantic.ENode.AttemptExpr,
        attemptScopeExpr: -1 as Semantic.ExprId,
        elseScopeExpr: null,
        recoverScopeExpr: null,
        instanceIds: [],
        attemptScopeReturnsType: null,
        elseScopeReturnsType: null,
        recoverScopeReturnsType: null,
        errorTypesCaught: new Set(),
        uniqueId: uniqueId,
        errorLabel: `__attempt_error_label_${uniqueId}`,
        recoverLabel: `__attempt_recover_label_${uniqueId}`,
        resultLabel: `__attempt_result_label_${uniqueId}`,
        errorResultVarname: `__attempt_error_${uniqueId}`,
        panicInfoVarname: `__attempt_panic_info_${uniqueId}`,
        isTemporary: true,
        hasErrorVar: Boolean(attempt.elseVar),
        hasRecoverVar: Boolean(attempt.recoverVar),
        sourceloc: attempt.sourceloc,
        type: -1 as Semantic.TypeUseId,
        errorResultTypeIsUnion: false,
        errorResultType: -1 as Semantic.TypeUseId,
        panicInfoType: null,
        flow: Semantic.FlowResult.empty(),
        writes: Semantic.WriteResult.empty(),
      });

    // ───────────────────────────────────────────────────────────────────────────
    // Attempt block
    // raise statements inside register with this attempt only when else handles them
    // ───────────────────────────────────────────────────────────────────────────
    const {
      flow: attemptFlow,
      writes: attemptWrites,
      scope: attemptScope,
      scopeId: attemptScopeId,
    } = this.withScopes(
      {
        currentScope: attempt.attemptScope,
        genericsScope: attempt.attemptScope,
      },
      () => {
        if (attempt.elseScope !== null) {
          this.inAttemptExpr = attemptExprId;
        }
        return this.makeAndElaborateBlockScope(attempt.attemptScope, {
          lastExprIsEmit: true,
          unsafe: inference?.unsafe,
        });
      }
    );

    // ───────────────────────────────────────────────────────────────────────────
    // Else block (handles raise errors)
    // ───────────────────────────────────────────────────────────────────────────
    const errorUnion =
      attemptExpr.errorTypesCaught.size > 0
        ? this.sr.b.untaggedUnionTypeUse(
            [...attemptExpr.errorTypesCaught],
            attempt.sourceloc
          )
        : this.sr.b.noneType();

    attemptExpr.errorResultType = errorUnion;

    const errorResultTypeUse = this.sr.typeUseNodes.get(
      this.sr.e.resolveAlias(errorUnion)
    );
    const errorResultTypeDef = this.sr.typeDefNodes.get(
      errorResultTypeUse.type
    );
    // TODO: Verify that this line ACTUALLY is correct, and cannot incorrectly trigger
    // when the return type happens to be a union, not because the union was created, but
    // because only one path returns and this one path happens to be a union, then the union
    // must not be created during lowering because it already has been.
    attemptExpr.errorResultTypeIsUnion =
      errorResultTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype;

    let elseFlow = Semantic.FlowResult.empty();
    let elseWrites = Semantic.WriteResult.empty();
    let elseScope: Semantic.BlockScope | null = null;
    let elseScopeId: Semantic.BlockScopeId = -1 as Semantic.BlockScopeId;

    if (attempt.elseScope !== null) {
      const elseBlockScope = this.sr.cc.scopeNodes.get(attempt.elseScope);
      assert(elseBlockScope.variant === Collect.ENode.BlockScope);

      let errorVarDefStatement: Collect.VariableDefinitionStatement | null =
        null;
      if (elseBlockScope.statements.length === 2) {
        const s = this.sr.cc.statementNodes.get(elseBlockScope.statements[0]);
        assert(s.variant === Collect.ENode.VariableDefinitionStatement);
        errorVarDefStatement = s;
      }

      const elseResult = this.withScopes(
        { currentScope: attempt.elseScope, genericsScope: attempt.elseScope },
        () => {
          if (errorVarDefStatement) {
            this.currentContext.elaborationTypeOverride.set(
              errorVarDefStatement.variableSymbol,
              errorUnion
            );
          }
          return this.makeAndElaborateBlockScope(attempt.elseScope!, {
            lastExprIsEmit: true,
            unsafe: inference?.unsafe,
          });
        }
      );
      elseFlow = elseResult.flow;
      elseWrites = elseResult.writes;
      elseScope = elseResult.scope;
      elseScopeId = elseResult.scopeId;
    }

    // ───────────────────────────────────────────────────────────────────────────
    // Recover block (handles panics — PanicInfo | none error variable)
    // ───────────────────────────────────────────────────────────────────────────
    let recoverFlow = Semantic.FlowResult.empty();
    let recoverWrites = Semantic.WriteResult.empty();
    let recoverScope: Semantic.BlockScope | null = null;
    let recoverScopeId: Semantic.BlockScopeId = -1 as Semantic.BlockScopeId;

    if (attempt.recoverScope !== null) {
      // Resolve ffi.hzstd_panic_info_t.  The recover block is only ever reached
      // via the panic longjmp, which unconditionally sets _hz_panic_stacktrace
      // before jumping, so the PanicInfo is always present — no | none needed.
      const panicInfoCollectSymbolId = Semantic.findBuiltinSymbolByName(
        this.sr,
        "sys.PanicInfo",
        attempt.sourceloc
      );
      const panicInfoCollectSymbol = this.sr.cc.symbolNodes.get(
        panicInfoCollectSymbolId
      );
      assert(panicInfoCollectSymbol.variant === Collect.ENode.TypeDefSymbol);
      const panicInfoSemanticSymbolId = this.elaborateTypeDef(
        panicInfoCollectSymbol,
        [],
        attempt.sourceloc
      );
      const panicInfoSemanticSymbol = this.sr.symbolNodes.get(
        panicInfoSemanticSymbolId
      );
      assert(panicInfoSemanticSymbol.variant === Semantic.ENode.TypeDefSymbol);
      const panicInfoTypeUse = makeTypeUse(
        this.sr,
        panicInfoSemanticSymbol.datatype,
        EDatatypeMutability.Const,
        EStorageClass.Value,
        attempt.sourceloc
      )[1];
      attemptExpr.panicInfoType = panicInfoTypeUse;

      const recoverBlockScope = this.sr.cc.scopeNodes.get(attempt.recoverScope);
      assert(recoverBlockScope.variant === Collect.ENode.BlockScope);

      let recoverVarDefStatement: Collect.VariableDefinitionStatement | null =
        null;
      if (recoverBlockScope.statements.length === 2) {
        const s = this.sr.cc.statementNodes.get(
          recoverBlockScope.statements[0]
        );
        assert(s.variant === Collect.ENode.VariableDefinitionStatement);
        recoverVarDefStatement = s;
      }

      const recoverResult = this.withScopes(
        {
          currentScope: attempt.recoverScope,
          genericsScope: attempt.recoverScope,
        },
        () => {
          if (recoverVarDefStatement) {
            this.currentContext.elaborationTypeOverride.set(
              recoverVarDefStatement.variableSymbol,
              panicInfoTypeUse
            );
          }
          return this.makeAndElaborateBlockScope(attempt.recoverScope!, {
            lastExprIsEmit: true,
            unsafe: inference?.unsafe,
          });
        }
      );
      recoverFlow = recoverResult.flow;
      recoverWrites = recoverResult.writes;
      recoverScope = recoverResult.scope;
      recoverScopeId = recoverResult.scopeId;
    }

    // ───────────────────────────────────────────────────────────────────────────
    // FLOW + WRITES
    // ───────────────────────────────────────────────────────────────────────────
    const resultFlow = Semantic.FlowResult.empty();
    resultFlow.addAll(attemptFlow);
    if (attempt.elseScope !== null) {
      resultFlow.addAll(elseFlow);
    }
    if (attempt.recoverScope !== null) {
      resultFlow.addAll(recoverFlow);
    }

    const canFallthrough =
      attemptFlow.has(Semantic.FlowType.Fallthrough) ||
      (attempt.elseScope !== null &&
        elseFlow.has(Semantic.FlowType.Fallthrough)) ||
      (attempt.recoverScope !== null &&
        recoverFlow.has(Semantic.FlowType.Fallthrough));

    if (canFallthrough) {
      resultFlow.add(Semantic.FlowType.Fallthrough);
    } else {
      resultFlow.add(Semantic.FlowType.NoReturn);
    }

    const resultWrites = Semantic.WriteResult.empty();
    resultWrites.addAll(attemptWrites);
    if (attempt.elseScope !== null) {
      resultWrites.addAll(elseWrites);
    }
    if (attempt.recoverScope !== null) {
      resultWrites.addAll(recoverWrites);
    }

    attemptExpr.flow = resultFlow;
    attemptExpr.writes = resultWrites;

    // ───────────────────────────────────────────────────────────────────────────
    // RESULT TYPE
    // ───────────────────────────────────────────────────────────────────────────
    const memberSet = new Set<Semantic.TypeUseId>();

    if (attemptFlow.has(Semantic.FlowType.Fallthrough)) {
      attemptExpr.attemptScopeReturnsType = this.sr.exprNodes.get(
        attemptScope.emittedExpr
      ).type;
      memberSet.add(attemptExpr.attemptScopeReturnsType);
    }

    if (
      attempt.elseScope !== null &&
      elseFlow.has(Semantic.FlowType.Fallthrough)
    ) {
      assert(elseScope !== null);
      attemptExpr.elseScopeReturnsType = this.sr.exprNodes.get(
        elseScope.emittedExpr
      ).type;
      memberSet.add(attemptExpr.elseScopeReturnsType);
    }

    if (
      attempt.recoverScope !== null &&
      recoverFlow.has(Semantic.FlowType.Fallthrough)
    ) {
      assert(recoverScope !== null);
      attemptExpr.recoverScopeReturnsType = this.sr.exprNodes.get(
        recoverScope.emittedExpr
      ).type;
      memberSet.add(attemptExpr.recoverScopeReturnsType);
    }

    const resultType =
      memberSet.size > 0
        ? this.sr.b.untaggedUnionTypeUse([...memberSet], attempt.sourceloc)
        : this.sr.b.noneType();

    attemptExpr.type = resultType;

    // ───────────────────────────────────────────────────────────────────────────
    // BLOCK EXPRESSIONS
    // ───────────────────────────────────────────────────────────────────────────
    const attemptScopeExprId = this.sr.b.blockScopeExpr(
      attemptScopeId,
      attemptFlow,
      attemptWrites
    )[1];

    attemptExpr.attemptScopeExpr = attemptExpr.attemptScopeReturnsType
      ? Conversion.MakeConversionOrThrow(
          this.sr,
          attemptScopeExprId,
          resultType,
          this.currentContext.constraints,
          attemptScope.sourceloc,
          Conversion.Mode.Implicit,
          false
        )
      : attemptScopeExprId;

    if (attempt.elseScope !== null) {
      const elseExprId = this.sr.b.blockScopeExpr(
        elseScopeId,
        elseFlow,
        elseWrites
      )[1];

      attemptExpr.elseScopeExpr = attemptExpr.elseScopeReturnsType
        ? Conversion.MakeConversionOrThrow(
            this.sr,
            elseExprId,
            resultType,
            this.currentContext.constraints,
            elseScope!.sourceloc,
            Conversion.Mode.Implicit,
            false
          )
        : elseExprId;
    }

    if (attempt.recoverScope !== null) {
      const recoverExprId = this.sr.b.blockScopeExpr(
        recoverScopeId,
        recoverFlow,
        recoverWrites
      )[1];

      attemptExpr.recoverScopeExpr = attemptExpr.recoverScopeReturnsType
        ? Conversion.MakeConversionOrThrow(
            this.sr,
            recoverExprId,
            resultType,
            this.currentContext.constraints,
            recoverScope!.sourceloc,
            Conversion.Mode.Implicit,
            false
          )
        : recoverExprId;
    }

    // ───────────────────────────────────────────────────────────────────────────
    // ERROR VARIABLE (else block)
    // ───────────────────────────────────────────────────────────────────────────
    if (attemptExpr.hasErrorVar) {
      assert(elseScope !== null);
      assert(elseScope.statements.length === 1);
      const vardef = this.sr.statementNodes.get(elseScope.statements[0]);
      assert(vardef.variant === Semantic.ENode.VariableStatement);

      vardef.value = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.SymbolValueExpr,
        instanceIds: [],
        isTemporary: false,
        sourceloc: attemptExpr.sourceloc,
        symbol: this.sr.b.variableSymbol(
          attemptExpr.errorResultVarname,
          errorUnion,
          false,
          null,
          EVariableMutability.Let,
          null,
          attemptExpr.sourceloc
        )[1],
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
        type: errorUnion,
      })[1];
    }

    // ───────────────────────────────────────────────────────────────────────────
    // RECOVER VARIABLE (recover block)
    // ───────────────────────────────────────────────────────────────────────────
    if (attemptExpr.hasRecoverVar) {
      assert(recoverScope !== null);
      assert(recoverScope.statements.length === 1);
      const vardef = this.sr.statementNodes.get(recoverScope.statements[0]);
      assert(vardef.variant === Semantic.ENode.VariableStatement);

      vardef.value = this.sr.b.addExpr(this.sr, {
        variant: Semantic.ENode.SymbolValueExpr,
        instanceIds: [],
        isTemporary: false,
        sourceloc: attemptExpr.sourceloc,
        symbol: this.sr.b.variableSymbol(
          attemptExpr.panicInfoVarname,
          attemptExpr.panicInfoType!,
          false,
          null,
          EVariableMutability.Let,
          null,
          attemptExpr.sourceloc
        )[1],
        flow: Semantic.FlowResult.fallthrough(),
        writes: Semantic.WriteResult.empty(),
        type: attemptExpr.panicInfoType!,
      })[1];
    }

    return [attemptExpr, attemptExprId] as const;
  }

  typeLiteral(literal: Collect.TypeLiteralExpr) {
    return this.sr.b.datatypeUseAsValue(
      this.elaborateDatatype(literal.datatype),
      literal.sourceloc
    );
  }

  expressionAsGenericArg(collectExprId: Collect.ExprId) {
    const [expr, exprId] = this.sr.e.expr(collectExprId, undefined);
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      return exprId;
    }
    if (expr.variant === Semantic.ENode.LiteralExpr) {
      return exprId;
    }
    throw new CompilerError(
      "This expression is not suitable as a generic type argument or literal value",
      expr.sourceloc,
      HazeErrorCode.ThisExpressionNotSuitableAsGenericTypeArgument2
    );
  }

  private isParameterPackType(typeUseId: Semantic.TypeUseId): boolean {
    const typeUse = this.sr.typeUseNodes.get(typeUseId);
    const typeDef = this.sr.typeDefNodes.get(typeUse.type);
    return typeDef.variant === Semantic.ENode.ParameterPackDatatype;
  }
}

export function printSubstitutionContext(
  sr: Semantic.Context,
  context: Semantic.ElaborationContext
) {
  console.info(`Substitutions: (${[...context.substitute.values()].length})`);
  for (const [fromId, toId] of context.substitute) {
    printCollectedSymbol(sr.cc, fromId, 0, false);
    console.info(` -> ${Semantic.serializeExpr(sr, toId)}`);
  }
}

function getFromFuncDefCache(
  sr: Semantic.Context,
  symbolId: Collect.SymbolId,
  args: {
    genericArgs: Semantic.ExprId[];
    paramPackTypes: Semantic.TypeUseId[];
    parentSymbolId: Semantic.SymbolId | null;
  }
) {
  const functionSymbol = sr.cc.symbolNodes.get(symbolId);
  // Validity check for myself
  assert(functionSymbol.variant === Collect.ENode.FunctionSymbol);

  const entries = sr.elaboratedFuncdefSymbols.get(symbolId);
  if (entries === undefined) {
    return;
  }

  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );
  // Pack types compared THROUGH aliases, for the same reason
  // canonicalizeGenericExpr resolves: two spellings of one type must not
  // instantiate the function twice. They mangle identically now, so a second
  // instantiation is not a second symbol -- it is the same C function defined
  // twice in one translation unit.
  const resolvedPackTypes = args.paramPackTypes.map((t) =>
    sr.e.resolveAlias(t)
  );

  for (const entry of entries) {
    if (
      entry.parentSymbolId === args.parentSymbolId &&
      entry.canonicalizedGenerics.length === canonicalizedGenerics.length &&
      entry.canonicalizedGenerics.every(
        (g, index) => g === canonicalizedGenerics[index]
      ) &&
      entry.paramPackTypes.length === resolvedPackTypes.length &&
      entry.paramPackTypes.every(
        (g, index) => sr.e.resolveAlias(g) === resolvedPackTypes[index]
      )
    ) {
      return entry.result;
    }
  }

  return;
}

function insertIntoFuncDefCache(
  sr: Semantic.Context,
  symbolId: Collect.SymbolId,
  args: {
    genericArgs: Semantic.ExprId[];
    paramPackTypes: Semantic.TypeUseId[];
    substitutionContext: Semantic.ElaborationContext;
    result: Semantic.SymbolId;
    parentSymbolId: Semantic.SymbolId | null;
  }
) {
  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );

  let entries = sr.elaboratedFuncdefSymbols.get(symbolId);
  if (!entries) {
    sr.elaboratedFuncdefSymbols.set(symbolId, []);
    entries = sr.elaboratedFuncdefSymbols.get(symbolId)!;
  }

  entries.push({
    canonicalizedGenerics: canonicalizedGenerics,
    paramPackTypes: args.paramPackTypes,
    parentSymbolId: args.parentSymbolId,
    result: args.result,
    substitutionContext: args.substitutionContext,
  });
}

export function getFromStructDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    genericArgs: Semantic.ExprId[];
    parentSymbolId: Semantic.SymbolId | null;
  }
) {
  const entries = sr.elaboratedStructDatatypes.get(symbolId);
  if (entries === undefined) {
    return;
  }

  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );

  for (const entry of entries) {
    if (
      entry.parentSymbolId === args.parentSymbolId &&
      entry.canonicalizedGenerics.length === canonicalizedGenerics.length &&
      entry.canonicalizedGenerics.every(
        (g, index) => g === canonicalizedGenerics[index]
      )
    ) {
      return entry.result;
    }
  }

  return;
}

export function insertIntoStructDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    genericArgs: Semantic.ExprId[];
    substitutionContext: Semantic.ElaborationContext;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
    parentSymbolId: Semantic.SymbolId | null;
  }
) {
  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );

  let entries = sr.elaboratedStructDatatypes.get(symbolId);
  if (!entries) {
    sr.elaboratedStructDatatypes.set(symbolId, []);
    entries = sr.elaboratedStructDatatypes.get(symbolId)!;
  }

  entries.push({
    canonicalizedGenerics: canonicalizedGenerics,
    parentSymbolId: args.parentSymbolId,
    result: args.result,
    substitutionContext: args.substitutionContext,
    resultAsTypeDefSymbol: args.resultAsTypeDefSymbol,
  });
}

export function getFromAliasDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    genericArgs: Semantic.ExprId[];
    parentSymbolId: Semantic.SymbolId | null;
    unrollGeneration: number;
  }
) {
  const entries = sr.elaboratedTypeAliasSymbols.get(symbolId);
  if (entries === undefined) {
    return;
  }

  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );

  for (const entry of entries) {
    if (
      entry.parentSymbolId === args.parentSymbolId &&
      entry.unrollGeneration === args.unrollGeneration &&
      entry.canonicalizedGenerics.length === canonicalizedGenerics.length &&
      entry.canonicalizedGenerics.every(
        (g, index) => g === canonicalizedGenerics[index]
      )
    ) {
      return entry.result;
    }
  }

  return;
}

export function insertIntoAliasDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    genericArgs: Semantic.ExprId[];
    substitutionContext: Semantic.ElaborationContext;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
    parentSymbolId: Semantic.SymbolId | null;
    unrollGeneration: number;
  }
) {
  const canonicalizedGenerics = args.genericArgs.map((g) =>
    Semantic.canonicalizeGenericExpr(sr, g)
  );

  let entries = sr.elaboratedTypeAliasSymbols.get(symbolId);
  if (!entries) {
    sr.elaboratedTypeAliasSymbols.set(symbolId, []);
    entries = sr.elaboratedTypeAliasSymbols.get(symbolId)!;
  }

  entries.push({
    canonicalizedGenerics: canonicalizedGenerics,
    parentSymbolId: args.parentSymbolId,
    unrollGeneration: args.unrollGeneration,
    result: args.result,
    substitutionContext: args.substitutionContext,
    resultAsTypeDefSymbol: args.resultAsTypeDefSymbol,
  });
}

export function getFromEnumDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    parentSymbol: Semantic.SymbolId | null;
  }
) {
  const entries = sr.elaboratedEnumSymbols.get(symbolId);
  if (entries === undefined) {
    return;
  }

  for (const entry of entries) {
    if (entry.parentSymbolId === args.parentSymbol) {
      return entry.result;
    }
  }

  return;
}

export function insertIntoEnumDefCache(
  sr: Semantic.Context,
  symbolId: Collect.TypeDefId,
  args: {
    substitutionContext: Semantic.ElaborationContext;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
    parentSymbolId: Semantic.SymbolId | null;
  }
) {
  let entries = sr.elaboratedEnumSymbols.get(symbolId);
  if (!entries) {
    sr.elaboratedEnumSymbols.set(symbolId, []);
    entries = sr.elaboratedEnumSymbols.get(symbolId)!;
  }

  entries.push({
    parentSymbolId: args.parentSymbolId,
    result: args.result,
    substitutionContext: args.substitutionContext,
    resultAsTypeDefSymbol: args.resultAsTypeDefSymbol,
  });
}

export function makeLiteralDatatypeAvailable(
  sr: Semantic.Context,
  literalValue: LiteralValue,
  sourceloc: SourceLoc
): Semantic.TypeDefId {
  for (const id of sr.elaboratedLiteralTypes) {
    const s = sr.typeDefNodes.get(id);
    assert(s.variant === Semantic.ENode.LiteralDatatype);
    if (s.literalValue.type === literalValue.type) {
      if (s.literalValue.type === "enum") {
        assert(literalValue.type === "enum");
        if (
          s.literalValue.enumType === literalValue.enumType &&
          s.literalValue.valueName === literalValue.valueName
        ) {
          return id;
        }
      } else if (s.literalValue.type === EPrimitive.Regex) {
        // Regex is skipped, we consider them unique. Mainly because i'm lazy.
      } else if (s.literalValue.type === EPrimitive.null) {
        assert(literalValue.type === EPrimitive.null);
        return id;
      } else if (s.literalValue.type === EPrimitive.none) {
        assert(literalValue.type === EPrimitive.none);
        return id;
      } else {
        assert(
          literalValue.type !== EPrimitive.none &&
            literalValue.type !== EPrimitive.null &&
            literalValue.type !== EPrimitive.Regex &&
            literalValue.type !== "enum"
        );
        if (s.literalValue.value === literalValue.value) {
          return id;
        }
      }
    }
  }
  assert(literalValue.type !== "enum"); // TODO
  const [_, sId] = sr.b.addType(sr, {
    variant: Semantic.ENode.LiteralDatatype,
    concrete: true,
    sourceloc: sourceloc,
    type: makePrimitiveAvailable(
      sr,
      literalValue.type,
      EDatatypeMutability.Const,
      sourceloc
    ),
    literalValue: literalValue,
  });
  sr.elaboratedLiteralTypes.push(sId);
  return sId;
}

export function makeRawPrimitiveAvailable(
  sr: Semantic.Context,
  primitive: EPrimitive
): Semantic.TypeDefId {
  for (const id of sr.elaboratedPrimitiveTypes) {
    const s = sr.typeDefNodes.get(id);
    assert(s.variant === Semantic.ENode.PrimitiveDatatype);
    if (s.primitive === primitive) {
      return id;
    }
  }
  assert(primitive);
  const [_, sId] = sr.b.addType(sr, {
    variant: Semantic.ENode.PrimitiveDatatype,
    primitive: primitive,
    concrete: true,
  });
  sr.elaboratedPrimitiveTypes.push(sId);
  return sId;
}

export function makeVoidType(sr: Semantic.Context) {
  return makePrimitiveAvailable(
    sr,
    EPrimitive.void,
    EDatatypeMutability.Default,
    null
  );
}

export function makeComputedDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId,
  mutability: EDatatypeMutability,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  return makeTypeUse(
    sr,
    makeRawComputedDatatypeAvailable(sr, wrappedType),
    mutability,
    EStorageClass.Value,
    sourceloc
  )[1];
}

export function makeRawComputedDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId
): Semantic.TypeDefId {
  wrappedType = sr.e.resolveAlias(wrappedType);
  const wrappedTypeUse = sr.typeUseNodes.get(wrappedType);
  const wrappedTypeDef = sr.typeDefNodes.get(wrappedTypeUse.type);

  // Example: Computed<Computed<T>> -> Computed<T>
  // If the inner type T is already a computed, simply unwrap it and use it directly
  if (wrappedTypeDef.variant === Semantic.ENode.ComputedDatatype) {
    return wrappedTypeUse.type;
  }

  // This is no longer true, Computed should NOT unwrap inner state because it breaks deep reactivity propagation.
  // // Example: Computed<ShallowReactive<T>> -> Computed<T>
  // // If the inner type T is a reactive, unwrap it because a computed supersedes a reactive
  // if (wrappedTypeDef.variant === Semantic.ENode.ReactiveDatatype) {
  //   wrappedType = wrappedTypeDef.wrappedType; // Unwrap T but then make T -> Computed<T>
  // }

  for (const id of sr.elaboratedComputedTypes) {
    const s = sr.typeDefNodes.get(id);
    assert(s.variant === Semantic.ENode.ComputedDatatype);
    if (s.wrappedType === wrappedType) {
      return id;
    }
  }
  const [_, sId] = sr.b.addType(sr, {
    variant: Semantic.ENode.ComputedDatatype,
    wrappedType: wrappedType,
    concrete: isTypeConcrete(sr, wrappedType),
  });
  sr.elaboratedComputedTypes.push(sId);
  return sId;
}

export function makeReactiveDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId,
  mutability: EDatatypeMutability,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  // Reactive<DynamicArray<T>> is promoted to Reactive<DynamicArray<Reactive<T>>>.
  // This gives each element its own reactive cell so subscript reads and
  // per-element writes are tracked independently from structural mutations.
  const wrappedTypeDef = sr.typeDefNodes.get(
    sr.typeUseNodes.get(wrappedType).type
  );
  if (wrappedTypeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
    const reactiveElemType = makeReactiveDatatypeAvailable(
      sr,
      wrappedTypeDef.datatype,
      EDatatypeMutability.Default,
      sourceloc
    );
    wrappedType = makeDynamicArrayDatatypeAvailable(
      sr,
      reactiveElemType,
      EDatatypeMutability.Default,
      EStorageClass.Value,
      sourceloc
    );
    // DynamicArray is not a struct — no Deep wrapping needed
    return makeTypeUse(
      sr,
      makeRawReactiveDatatypeAvailable(sr, wrappedType),
      mutability,
      EStorageClass.Value,
      sourceloc
    )[1];
  }

  // Apply Deep transformation: for structs this produces a DeepDatatypeDef;
  // for all other types it is the identity.
  const deepWrappedType = makeDeepDatatypeAvailable(sr, wrappedType, sourceloc);

  return makeTypeUse(
    sr,
    makeRawReactiveDatatypeAvailable(sr, deepWrappedType),
    mutability,
    EStorageClass.Value,
    sourceloc
  )[1];
}

export function makeShallowReactiveDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId,
  mutability: EDatatypeMutability,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  return makeTypeUse(
    sr,
    makeRawShallowReactiveDatatypeAvailable(sr, wrappedType),
    mutability,
    EStorageClass.Value,
    sourceloc
  )[1];
}

export function makeRawReactiveDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId
): Semantic.TypeDefId {
  const wrappedTypeUse = sr.typeUseNodes.get(wrappedType);
  const wrappedTypeDef = sr.typeDefNodes.get(wrappedTypeUse.type);

  // Idempotency: Reactive<Reactive<T>> -> Reactive<T>
  if (wrappedTypeDef.variant === Semantic.ENode.ReactiveDatatype) {
    return wrappedTypeUse.type;
  }

  for (const id of sr.elaboratedReactiveTypes) {
    const s = sr.typeDefNodes.get(id);
    assert(
      s.variant === Semantic.ENode.ReactiveDatatype ||
        s.variant === Semantic.ENode.ShallowReactiveDatatype
    );
    if (s.wrappedType === wrappedType) {
      return id;
    }
  }

  const [_, sId] = sr.b.addType(sr, {
    variant: Semantic.ENode.ReactiveDatatype,
    wrappedType: wrappedType,
    concrete: isTypeConcrete(sr, wrappedType),
  });
  sr.elaboratedReactiveTypes.push(sId);

  return sId;
}

export function makeDeepDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  const resolvedWrappedType = sr.e.resolveAlias(wrappedType);
  const wrappedTypeUse = sr.typeUseNodes.get(resolvedWrappedType);
  const wrappedTypeDef = sr.typeDefNodes.get(wrappedTypeUse.type);

  // For non-structs: Deep<T> is the identity — return T unchanged
  if (wrappedTypeDef.variant !== Semantic.ENode.StructDatatype) {
    return wrappedType;
  }

  // Idempotency: already a reactive clone struct — don't wrap again
  if (wrappedTypeDef.reactiveClone) {
    return resolvedWrappedType;
  }

  // Cache lookup
  for (const entry of sr.elaboratedDeepTypes) {
    if (entry.originalTypeId === wrappedTypeUse.type) {
      return makeTypeUse(
        sr,
        entry.deepTypeDefId,
        EDatatypeMutability.Default,
        EStorageClass.Value,
        sourceloc
      )[1];
    }
  }

  // Create the reactified clone struct
  const [newStruct, newStructId] = sr.b.addType<Semantic.StructDatatypeDef>(
    sr,
    {
      variant: Semantic.ENode.StructDatatype,
      anonymous: false,
      export: false,
      extern: EExternLanguage.None,
      generics: wrappedTypeDef.generics,
      refByDefault: wrappedTypeDef.refByDefault,
      nocopy: wrappedTypeDef.nocopy,
      membersBuilt: false,
      reactiveClone: true,
      membersFinalized: false,
      methodsFinalized: false,
      memberDefaultValues: wrappedTypeDef.memberDefaultValues,
      // Carried over like the type-level annotations: a reactive struct is
      // serialized through its clone (json.stringify(cache.data)), so a
      // [[json.ignore]] member must stay ignored there too.
      memberAnnotations: wrappedTypeDef.memberAnnotations,
      members: [],
      methods: wrappedTypeDef.methods,
      methodsInProgress: false,
      name: wrappedTypeDef.name,
      nestedStructs: wrappedTypeDef.nestedStructs,
      noemit: false,
      opaque: wrappedTypeDef.opaque,
      originalCollectedDefinition: wrappedTypeDef.originalCollectedDefinition,
      originalCollectedSymbol: wrappedTypeDef.originalCollectedSymbol,
      parentSymbolId: wrappedTypeDef.parentSymbolId,
      plain: wrappedTypeDef.plain,
      sourceloc: wrappedTypeDef.sourceloc,
      concrete: wrappedTypeDef.concrete,
      annotations: wrappedTypeDef.annotations,
    }
  );
  const structSymbol = sr.b.typeDefSymbol(newStructId)[1];

  for (const memberId of wrappedTypeDef.members) {
    const member = sr.symbolNodes.get(memberId);
    assert(member.variant === Semantic.ENode.VariableSymbol);
    assert(member.type);
    const newMember = sr.b.addSymbol(sr, {
      variant: Semantic.ENode.VariableSymbol,
      name: member.name,
      comptime: member.comptime,
      comptimeValue: member.comptimeValue,
      concrete: member.concrete,
      export: member.export,
      extern: member.extern,
      memberOfStruct: newStructId,
      mutability: member.mutability,
      parentSymbolId: structSymbol,
      requiresHoisting: member.requiresHoisting,
      sourceloc: member.sourceloc,
      type: makeReactiveDatatypeAvailable(
        sr,
        member.type,
        EDatatypeMutability.Default,
        member.sourceloc
      ),
      variableContext: member.variableContext,
    })[1];
    newStruct.members.push(newMember);
  }

  const clonedTypeUseId = makeTypeUse(
    sr,
    newStructId,
    EDatatypeMutability.Default,
    EStorageClass.Value,
    newStruct.sourceloc
  )[1];

  // Create the DeepDatatypeDef wrapping the original type and the cloned struct
  const [_, deepTypeDefId] = sr.b.addType<Semantic.DeepDatatypeDef>(sr, {
    variant: Semantic.ENode.DeepDatatype,
    originalType: resolvedWrappedType,
    clonedType: clonedTypeUseId,
    concrete: isTypeConcrete(sr, wrappedType),
  });

  sr.elaboratedDeepTypes.push({
    originalTypeId: wrappedTypeUse.type,
    deepTypeDefId: deepTypeDefId,
  });

  return makeTypeUse(
    sr,
    deepTypeDefId,
    EDatatypeMutability.Default,
    EStorageClass.Value,
    sourceloc
  )[1];
}

export function makeRawShallowReactiveDatatypeAvailable(
  sr: Semantic.Context,
  wrappedType: Semantic.TypeUseId
): Semantic.TypeDefId {
  const wrappedTypeUse = sr.typeUseNodes.get(wrappedType);
  const wrappedTypeDef = sr.typeDefNodes.get(wrappedTypeUse.type);

  // Example: ShallowReactive<ShallowReactive<T>> -> ShallowReactive<T>
  // If the inner type T is already reactive, simply unwrap it and use it directly
  if (wrappedTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype) {
    return wrappedTypeUse.type;
  }

  // Reactive and Computed should stay separate and never collapse.
  // // Example: ShallowReactive<Computed<T>> -> Computed<T>
  // // If the inner type T is a computed, unwrap it because a computed supersedes a reactive
  // if (wrappedTypeDef.variant === Semantic.ENode.ComputedDatatype) {
  //   return wrappedTypeUse.type; // Use computed directly
  // }

  for (const id of sr.elaboratedReactiveTypes) {
    const s = sr.typeDefNodes.get(id);
    assert(
      s.variant === Semantic.ENode.ReactiveDatatype ||
        s.variant === Semantic.ENode.ShallowReactiveDatatype
    );
    if (s.wrappedType === wrappedType) {
      return id;
    }
  }
  const [_, sId] = sr.b.addType(sr, {
    variant: Semantic.ENode.ShallowReactiveDatatype,
    wrappedType: wrappedType,
    concrete: isTypeConcrete(sr, wrappedType),
  });
  sr.elaboratedReactiveTypes.push(sId);
  return sId;
}

export function makePrimitiveAvailable(
  sr: Semantic.Context,
  primitive: EPrimitive,
  mutability: EDatatypeMutability,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  return makeTypeUse(
    sr,
    makeRawPrimitiveAvailable(sr, primitive),
    mutability,
    EStorageClass.Value,
    sourceloc
  )[1];
}

export function isTypeExprConcrete(sr: Semantic.Context, id: Semantic.ExprId) {
  const expr = sr.exprNodes.get(id);
  if (
    expr.variant === Semantic.ENode.LiteralExpr ||
    expr.variant === Semantic.ENode.DatatypeAsValueExpr
  ) {
    const typeInstance = sr.typeUseNodes.get(sr.e.resolveAlias(expr.type));
    const symbol = sr.typeDefNodes.get(typeInstance.type);
    assert("concrete" in symbol);
    return symbol.concrete;
  }
  assert(false);
}

export function isTypeConcrete(sr: Semantic.Context, id: Semantic.TypeUseId) {
  const typeInstance = sr.typeUseNodes.get(id);
  const symbol = sr.typeDefNodes.get(typeInstance.type);
  assert("concrete" in symbol);
  return symbol.concrete;
}

export function IsExprDecisiveForOverloadResolution(
  sr: Semantic.Context,
  exprId: Collect.ExprId
): boolean {
  const expr = sr.cc.exprNodes.get(exprId);

  switch (expr.variant) {
    case Collect.ENode.AggregateLiteralExpr: {
      return expr.structType !== null;
    }

    case Collect.ENode.ParenthesisExpr: {
      return IsExprDecisiveForOverloadResolution(sr, expr.expr);
    }

    // A tuple literal is made of call arguments, as it were: it can be
    // elaborated on its own exactly when each element can (docs/tuples.md).
    case Collect.ENode.TupleLiteralExpr: {
      return expr.elements.every((e) =>
        IsExprDecisiveForOverloadResolution(sr, e)
      );
    }

    // A callable with no explicit return type annotation, or with any parameter
    // left for inference, is NOT decisive: the missing type(s) may need to be
    // inferred from the expected parameter type (e.g. a callable-typed parameter
    // or generic argument), so it must be elaborated after the overload is
    // resolved and that type is known. If the expected type turns out to depend
    // on this very closure (e.g. a generic parameter that can only be deduced
    // from it), callExpr() will catch the resulting GenericDeductionIncompleteError
    // and promote it to decisive on retry — see isDeferredClosureArgument below.
    // Never decisive: a lambda literal is elaborated only once the callee is
    // resolved, because whether its parameter is `immediate` decides which
    // narrowings its body may assume (see callExpr's elaborateCallingArguments).
    // callExpr() promotes it on retry if generic deduction or overload
    // resolution turns out to need it -- see isDeferredClosureArgument.
    case Collect.ENode.CallableExpr: {
      return false;
    }

    default:
      return true;
  }
}

// Identifies arguments that IsExprDecisiveForOverloadResolution deferred because they are
// lambda literals (as opposed to e.g. untyped anonymous struct literals, which are also
// deferred but have no body-inference fallback and must never be promoted). Used by
// callExpr()'s promote-and-retry logic after a failed generic deduction or an ambiguous
// overload set.
//
// A lambda with a parameter left for inference is excluded: it can only ever be
// elaborated once the callee's signature supplies that parameter's type, so promoting
// it cannot succeed -- it would just fail with "cannot infer" instead of letting the
// OTHER deferred closures (the ones that can stand alone) be promoted and deduce the
// generics it needs. E.g. `watch(() => n, (v, old) => ...)`: the getter is promoted,
// T is deduced from it, and the callback is elaborated afterwards against the
// substituted signature exactly like any other deferred closure.
// The positions of a lambda literal's parameters written without a type;
// empty for any other expression.
function closureParametersLeftForInference(
  sr: Semantic.Context,
  exprId: Collect.ExprId
): number[] {
  const expr = sr.cc.exprNodes.get(exprId);
  if (expr.variant === Collect.ENode.ParenthesisExpr) {
    return closureParametersLeftForInference(sr, expr.expr);
  }
  if (expr.variant !== Collect.ENode.CallableExpr) {
    return [];
  }
  const funcSym = sr.cc.symbolNodes.get(expr.functionSymbol);
  if (funcSym.variant !== Collect.ENode.FunctionSymbol) {
    return [];
  }
  const positions: number[] = [];
  funcSym.parameters.forEach((p, i) => {
    if (p.kind === "normal" && p.type === null) {
      positions.push(i);
    }
  });
  return positions;
}

function isDeferredClosureArgument(
  sr: Semantic.Context,
  exprId: Collect.ExprId
): boolean {
  const expr = sr.cc.exprNodes.get(exprId);
  if (expr.variant === Collect.ENode.ParenthesisExpr) {
    return isDeferredClosureArgument(sr, expr.expr);
  }
  if (expr.variant !== Collect.ENode.CallableExpr) {
    return false;
  }
  const funcSym = sr.cc.symbolNodes.get(expr.functionSymbol);
  if (funcSym.variant !== Collect.ENode.FunctionSymbol) {
    return false;
  }
  return !funcSym.parameters.some(
    (p) => p.kind === "normal" && p.type === null
  );
}
