import type { EMethodType, EVariableContext, LiteralValue } from "./common";
import { assert, ImpossibleSituation, type SourceLoc } from "./Errors";

export enum EVariableMutability {
  Const = 1,
  Let = 2,
  Default = 3,
}

export enum EDatatypeMutability {
  Default = 1,
  Mut = 2,
  Const = 3,
}

// Storage class of a type *use* (R&D/Storage Classes and References.md §3).
//   Value    - the value itself, lives where declared, copied on assignment
//   Ref      - a machine pointer whose validity the GC guarantees
//   Stackref - pointer + generation witness, checked on every use
// A struct is only a C memory layout; its storage class is always a property of
// the use. `ref struct X` makes bare uses of X mean `ref X` (and X can never be a
// value); `stackref T` is a stackref whatever T is (last modifier wins).
export enum EStorageClass {
  Value = 1,
  Ref = 2,
  Stackref = 3,
}

// Where a global variable's storage lives (docs/async-runtime.md section 2,
// "Globals"). Written as `tasklocal` / `global` before `let` / `const`; a global
// that names neither is `Thread`. The values are the wire spelling the native
// parser emits.
export enum EGlobalStorage {
  Thread = "thread",
  Task = "task",
  Process = "process",
}

export enum EExternLanguage {
  None = 0,
  Extern = 1,
  Extern_C = 2,
}

export enum EOverloadedOperator {
  Add = 1,
  Sub = 2,
  Mul = 3,
  Div = 4,
  Mod = 5,
  Rebind = 6,
  Assign = 7,
  Subscript = 8,
  Cast = 9,
  Equal = 10,
  NotEqual = 11,
  LessThan = 12,
  GreaterThan = 13,
  LessThanOrEqual = 14,
  GreaterThanOrEqual = 15,
}

export enum ELiteralUnit {
  s = 0,
  ms = 1,
  us = 2,
  ns = 3,
  m = 4,
  h = 5,
  d = 6,
}

export enum EIncrOperation {
  Incr = 0,
  Decr = 1,
}

export enum EUnaryOperation {
  Plus = 0,
  Minus = 1,
  Negate = 2,
}

export enum EBinaryOperation {
  Multiply = 0,
  Divide = 1,
  Modulo = 2,
  Add = 3,
  Subtract = 4,
  LessThan = 5,
  LessEqual = 6,
  GreaterThan = 7,
  GreaterEqual = 8,
  Equal = 9,
  NotEqual = 10,
  BoolAnd = 11,
  BoolOr = 12,
  BitwiseOr = 13,
  NullishCoalesce = 14,
}

export function IncrOperationToString(op: EIncrOperation): string {
  switch (op) {
    case EIncrOperation.Incr:
      return "++";
    case EIncrOperation.Decr:
      return "--";
    default:
      throw new ImpossibleSituation();
  }
}

export function UnaryOperationToString(op: EUnaryOperation): string {
  switch (op) {
    case EUnaryOperation.Plus:
      return "+";
    case EUnaryOperation.Minus:
      return "-";
    case EUnaryOperation.Negate:
      return "!";
    default:
      throw new ImpossibleSituation();
  }
}

export function AssignmentOperationToString(op: EAssignmentOperation): string {
  switch (op) {
    case EAssignmentOperation.Rebind:
      return "=";
    case EAssignmentOperation.Assign:
      return ":=";
    case EAssignmentOperation.Divide:
      return "/=";
    case EAssignmentOperation.Modulo:
      return "%=";
    case EAssignmentOperation.Add:
      return "+=";
    case EAssignmentOperation.Multiply:
      return "*=";
    case EAssignmentOperation.Subtract:
      return "-=";
    default:
      throw new ImpossibleSituation();
  }
}

export function BinaryOperationToString(op: EBinaryOperation): string {
  switch (op) {
    case EBinaryOperation.Multiply:
      return "*";
    case EBinaryOperation.Divide:
      return "/";
    case EBinaryOperation.Modulo:
      return "%";
    case EBinaryOperation.Add:
      return "+";
    case EBinaryOperation.Subtract:
      return "-";
    case EBinaryOperation.LessThan:
      return "<";
    case EBinaryOperation.LessEqual:
      return "<=";
    case EBinaryOperation.GreaterThan:
      return ">";
    case EBinaryOperation.GreaterEqual:
      return ">=";
    case EBinaryOperation.Equal:
      return "==";
    case EBinaryOperation.NotEqual:
      return "!=";
    case EBinaryOperation.BoolAnd:
      return "&&";
    case EBinaryOperation.BoolOr:
      return "||";
    case EBinaryOperation.BitwiseOr:
      return "|";
    case EBinaryOperation.NullishCoalesce:
      return "??";
    default:
      throw new ImpossibleSituation();
  }
}

export enum EAssignmentOperation {
  Rebind = 0,
  Assign = 1,
  Add = 2,
  Subtract = 3,
  Multiply = 4,
  Divide = 5,
  Modulo = 6,
}

export type ASTDeferredType = {
  variant: "Deferred";
};

export type ASTFunctionRequiresBlock = {
  final: boolean;
  pure: boolean;
  noreturn: boolean;
  // `:: context`: an `extern C` function that takes the context first (C401)
  // although it is declared without a body (module interfaces, C entries).
  context: boolean;
  noreturnIf: {
    expr: ASTExpr;
  } | null;
};

export type ASTFunctionOverloading =
  | {
      operator:
        | EOverloadedOperator.Add
        | EOverloadedOperator.Sub
        | EOverloadedOperator.Mul
        | EOverloadedOperator.Div
        | EOverloadedOperator.Mod;
    }
  | {
      operator: EOverloadedOperator.Cast;
      // castTarget: ASTTypeUse;
    }
  | {
      operator: EOverloadedOperator.Subscript;
    }
  | {
      operator: EOverloadedOperator.Equal;
    }
  | {
      operator: EOverloadedOperator.NotEqual;
    }
  | {
      operator: EOverloadedOperator.LessThan;
    }
  | {
      operator: EOverloadedOperator.LessThanOrEqual;
    }
  | {
      operator: EOverloadedOperator.GreaterThan;
    }
  | {
      operator: EOverloadedOperator.GreaterThanOrEqual;
    }
  | {
      operator: EOverloadedOperator.Assign;
    }
  | {
      operator: EOverloadedOperator.Rebind;
    };

export type ASTFunctionDefinition = {
  variant: "FunctionDefinition";
  export: boolean;
  comptime?: boolean;
  pub: boolean;
  externLanguage: EExternLanguage;
  operatorOverloading?: ASTFunctionOverloading;
  generics: {
    name: string;
    sourceloc: SourceLoc;
  }[];
  requires: ASTFunctionRequiresBlock;
  name: string;
  noemit: boolean;
  static: boolean;
  // `private fn` inside a struct: only code inside the struct's body may name it.
  private: boolean;
  params: ASTParam[];
  ellipsis: boolean;
  returnType?: ASTExpr;
  methodType: EMethodType;
  methodRequiredMutability:
    | EDatatypeMutability.Const
    | EDatatypeMutability.Mut
    | null;
  // `ref fn` / `stackref fn`: the receiver must have (at least) this storage
  // class and `this` is nameable inside with that type. null = plain `fn`: the
  // receiver is a hidden pointer and bare `this` is an error (§12).
  methodReceiverStorage: EStorageClass.Ref | EStorageClass.Stackref | null;
  funcbody?: ASTFuncBody;
  sourceloc: SourceLoc;
  originalSourcecode: string;
};

export type ASTParam =
  | {
      kind: "normal";
      name: string;
      // null only for a closure (=>) parameter with no explicit type annotation;
      // regular `fn` parameters and non-capturing (->) function literals always
      // have a datatype, enforced by the grammar / SymbolCollection respectively.
      datatype: ASTExpr | null;
      optional: boolean;
      defaultValue: ASTExpr | null;
      sourceloc: SourceLoc;
    }
  | {
      kind: "param-pack";
      name: string;
      sourceloc: SourceLoc;
    };

export type ASTGlobalVariableDefinition = {
  variant: "GlobalVariableDefinition";
  export: boolean;
  comptime: boolean;
  pub: boolean;
  extern: EExternLanguage;
  storage: EGlobalStorage;
  mutability: EVariableMutability;
  name: string;
  datatype?: ASTExpr;
  expr?: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTInlineCStatement = {
  variant: "InlineCStatement";
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTBlockScopeExpr = {
  variant: "BlockScopeExpr";
  scope: ASTScope;
  sourceloc: SourceLoc;
};

export type ASTExprStatement = {
  variant: "ExprStatement";
  expr: ASTExpr;
  // Was the statement terminated by a `;`? Purely syntactic, but load-bearing:
  // an expression statement WITHOUT a semicolon that sits last in an emitting
  // scope (`do { ... }`, `attempt { ... }`) is that scope's yielded value; with
  // a semicolon, the value is discarded and the scope yields `none`.
  semicolon: boolean;
  sourceloc: SourceLoc;
};

export type ASTReturnStatement = {
  variant: "ReturnStatement";
  expr?: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTBreakStatement = {
  variant: "BreakStatement";
  sourceloc: SourceLoc;
};

export type ASTContinueStatement = {
  variant: "ContinueStatement";
  sourceloc: SourceLoc;
};

export type ASTVariableDefinitionStatement = {
  variant: "VariableDefinitionStatement";
  mutability: EVariableMutability;
  // `let stackref x = ...`: the one place a stackref is created (§5.1).
  stackref: boolean;
  comptime: boolean;
  name: string;
  datatype?: ASTExpr;
  expr?: ASTExpr;
  variableContext: EVariableContext;
  sourceloc: SourceLoc;
};

export type ASTIfStatement = {
  variant: "IfStatement";
  condition: ASTExpr | null;
  letCondition: {
    name: string;
    type: ASTExpr | null;
    expr: ASTExpr;
  } | null;
  thenScope: ASTScope;
  comptime: boolean;
  elseIfs: {
    condition: ASTExpr | null;
    letCondition: {
      name: string;
      type: ASTExpr | null;
      expr: ASTExpr;
    } | null;
    thenScope: ASTScope;
  }[];
  else?: ASTScope;
  sourceloc: SourceLoc;
};

export type ASTForStatement = {
  variant: "ForStatement";
  initStatement: ASTStatement | null;
  loopCondition: ASTExpr | null;
  loopIncrement: ASTExpr | null;
  comptime: boolean;
  body: ASTScope;
  sourceloc: SourceLoc;
};

export type ASTRaiseStatement = {
  variant: "RaiseStatement";
  expr: ASTExpr | null;
  sourceloc: SourceLoc;
};

// `let (a, b) = t;` (docs/tuples.md): every name binds one element of a tuple,
// in order; `datatype` annotates the whole tuple.
export type ASTTupleDestructuringStatement = {
  variant: "TupleDestructuringStatement";
  mutability: EVariableMutability;
  names: string[];
  datatype?: ASTExpr;
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTForEachStatement = {
  variant: "ForEachStatement";
  loopVariable: string;
  indexVariable: string | null;
  value: ASTExpr;
  comptime: boolean;
  body: ASTScope;
  sourceloc: SourceLoc;
};

export type ASTWhileStatement = {
  variant: "WhileStatement";
  letCondition: {
    name: string;
    type: ASTExpr | null;
    expr: ASTExpr;
  } | null;
  condition: ASTExpr | null;
  body: ASTScope;
  sourceloc: SourceLoc;
};

/**
 * `type Foo = Bar;` and `alias foo = m.bar;` -- one node, two keywords.
 *
 * `alias` is the general symbol alias: its target may be a datatype, a
 * namespace, a function overload group, a global variable or an enum member.
 * `type` is `alias` plus one check -- that the target resolves to a datatype --
 * and `typeOnly` is what records which keyword was written so that check can be
 * made. Past that point the two are indistinguishable and produce byte-identical
 * output (§1.1 of R&D/Aliases, Anonymous Structs and Spreading.md).
 */
export type ASTAliasDef = {
  variant: "AliasDef";
  /** Written as `type` rather than `alias`: the target must be a datatype. */
  typeOnly: boolean;
  name: string;
  datatype: ASTExpr;
  generics: {
    name: string;
    sourceloc: SourceLoc;
  }[];
  export: boolean;
  pub: boolean;
  extern: EExternLanguage;
  annotations: ASTMetaAnnotationItem[];
  sourceloc: SourceLoc;
};

export type ASTStatement =
  | ASTInlineCStatement
  | ASTExprStatement
  | ASTRaiseStatement
  | ASTForStatement
  | ASTForEachStatement
  | ASTReturnStatement
  | ASTBreakStatement
  | ASTContinueStatement
  | ASTVariableDefinitionStatement
  | ASTTupleDestructuringStatement
  | ASTIfStatement
  | ASTAliasDef
  | ASTWhileStatement;

export type ASTScope = {
  variant: "Scope";
  statements: ASTStatement[];
  unsafe: boolean;
  sourceloc: SourceLoc;
};

export type ASTParenthesisExpr = {
  variant: "ParenthesisExpr";
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

// `()`, `(a,)`, `(a, b)` as a value (docs/tuples.md). `(a)` is a
// ParenthesisExpr.
export type ASTTupleLiteralExpr = {
  variant: "TupleLiteralExpr";
  elements: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTErrorPropagationExpr = {
  variant: "ErrorPropagationExpr";
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTLambdaExpr = {
  variant: "LambdaExpr";
  lambda: ASTLambda;
  sourceloc: SourceLoc;
};

export type ASTAttemptExpr = {
  variant: "AttemptExpr";
  attemptScope: ASTScope;
  elseScope: ASTScope | null;
  elseVar: string | null;
  recoverScope: ASTScope | null;
  recoverVar: string | null;
  sourceloc: SourceLoc;
};

export type ASTLiteralExpr = {
  variant: "LiteralExpr";
  literal: LiteralValue;
  sourceloc: SourceLoc;
};

export type ASTFStringExpr = {
  variant: "FStringExpr";
  fragments: (
    | { type: "expr"; value: ASTExpr }
    | { type: "text"; value: string }
  )[];
  allocator: ASTExpr | null;
  sourceloc: SourceLoc;
};

export type ASTPostIncrExpr = {
  variant: "PostIncrExpr";
  expr: ASTExpr;
  operation: EIncrOperation;
  sourceloc: SourceLoc;
};

// `...expr`. Only meaningful inside a call argument list today (parameter
// pack expansion); kept as a general expression node so that aggregate
// literal spreading can be added without touching the parsers.
export type ASTSpreadExpr = {
  variant: "SpreadExpr";
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTExprCallExpr = {
  variant: "ExprCallExpr";
  calledExpr: ASTExpr;
  arguments: ASTExpr[];
  allocator: ASTExpr | null;
  sourceloc: SourceLoc;
};

export type ASTExprMemberAccess = {
  variant: "ExprMemberAccess";
  expr: ASTExpr;
  member: string;
  generics: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTOptionalChainingExprMemberAccess = {
  variant: "OptionalChainingExprMemberAccess";
  expr: ASTExpr;
  member: string;
  generics: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTExprComptimeMemberAccess = {
  variant: "ExprComptimeMemberAccess";
  expr: ASTExpr;
  memberExpr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTAggregateLiteralElement = {
  key: string | null;
  value: ASTExpr;
  /**
   * `...bar` -- spread every member of `bar`'s type into the literal (§6).
   *
   * An explicit flag rather than inferred from a null key, because a null key
   * ALREADY means "positional" (an array literal element), and the two are
   * different things.
   */
  spread: boolean;
  sourceloc: SourceLoc;
};

export type ASTAggregateLiteralExpr = {
  variant: "AggregateLiteralExpr";
  datatype: ASTExpr | null;
  elements: ASTAggregateLiteralElement[];
  allocator: ASTExpr | null;
  sourceloc: SourceLoc;
};

export type ASTTernaryExpr = {
  variant: "TernaryExpr";
  condition: ASTExpr;
  thenExpr: ASTExpr;
  else: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTPreIncrExpr = {
  variant: "PreIncrExpr";
  expr: ASTExpr;
  operation: EIncrOperation;
  sourceloc: SourceLoc;
};

export type ASTUnaryExpr = {
  variant: "UnaryExpr";
  expr: ASTExpr;
  operation: EUnaryOperation;
  sourceloc: SourceLoc;
};

export type ASTExplicitCastExpr = {
  variant: "ExplicitCastExpr";
  expr: ASTExpr;
  castedTo: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTExprIsTypeExpr = {
  variant: "ExprIsTypeExpr";
  expr: ASTExpr;
  comparisonType: ASTExpr;
  inverted: boolean;
  sourceloc: SourceLoc;
};

export type ASTSubscriptIndexExpr =
  | {
      type: "slice";
      start: ASTExpr | null;
      end: ASTExpr | null;
    }
  | {
      type: "index";
      value: ASTExpr;
    };

export type ASTArraySubscriptExpr = {
  variant: "ArraySubscriptExpr";
  expr: ASTExpr;
  indices: ASTSubscriptIndexExpr[];
  sourceloc: SourceLoc;
};

export type ASTBinaryExpr = {
  variant: "BinaryExpr";
  a: ASTExpr;
  b: ASTExpr;
  operation: EBinaryOperation;
  sourceloc: SourceLoc;
};

export type ASTExprAssignmentExpr = {
  variant: "ExprAssignmentExpr";
  target: ASTExpr;
  value: ASTExpr;
  operation: EAssignmentOperation;
  sourceloc: SourceLoc;
};

export type ASTSymbolValueExpr = {
  variant: "SymbolValueExpr";
  name: string;
  generics: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTConstTypeExpr = {
  variant: "ConstTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTMutTypeExpr = {
  variant: "MutTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTRefTypeExpr = {
  variant: "RefTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTStackrefTypeExpr = {
  variant: "StackrefTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

// `immediate T` -- only meaningful on a parameter's type (see HazeParser.g4).
export type ASTImmediateTypeExpr = {
  variant: "ImmediateTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

// `atomic T` (docs/async-decisions.md S5-6, S5-9): on a struct field's or a
// global's type an atomic primitive (`atomic int`), anywhere an atomic dynamic
// array (`atomic []T`). What T may be is checked when the type is resolved.
export type ASTAtomicTypeExpr = {
  variant: "AtomicTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

// `crossthread (x: T) => R` (S5-4): a closure type only closures whose
// environment, parameters and result cross threads convert to.
export type ASTCrossthreadTypeExpr = {
  variant: "CrossthreadTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTDynamicArrayTypeExpr = {
  variant: "DynamicArrayTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTStaticArrayTypeExpr = {
  variant: "StaticArrayTypeExpr";
  type: ASTExpr;
  // A general expression, not just a literal: it may reference a generic
  // parameter (`N`) or be a comptime-constant expression (`N + 1`). It gets
  // CTFE-evaluated down to a concrete integer during elaboration.
  arraySize: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTNodiscardTypeExpr = {
  variant: "NodiscardTypeExpr";
  type: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTCallableTypeExpr = {
  variant: "CallableTypeExpr";
  params: ASTParam[];
  ellipsis: boolean;
  returnType: ASTExpr;
  requires: ASTFunctionRequiresBlock;
  mutability: EDatatypeMutability;
  sourceloc: SourceLoc;
};

export type ASTFunctionTypeExpr = {
  variant: "FunctionTypeExpr";
  params: ASTParam[];
  ellipsis: boolean;
  returnType: ASTExpr;
  requires: ASTFunctionRequiresBlock;
  mutability: EDatatypeMutability;
  // `extern C (...) -> R`: Extern_C. Absent or None: a Haze function type.
  externLanguage?: EExternLanguage;
  sourceloc: SourceLoc;
};

export type ASTBinaryUnionTypeExpr = {
  // int | real
  variant: "BinaryUnionTypeExpr";
  types: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTTaggedUnionTypeExpr = {
  // union { Foo: int, Bar: real }
  variant: "TaggedUnionTypeExpr";
  members: {
    tag: string;
    type: ASTExpr;
  }[];
  sourceloc: SourceLoc;
};

// `()`, `(T,)`, `(A, B)` as a type (docs/tuples.md). `(T)` is only
// parentheses and leaves no node of its own.
export type ASTTupleTypeExpr = {
  variant: "TupleTypeExpr";
  elements: ASTExpr[];
  sourceloc: SourceLoc;
};

export type ASTTypeValueExpr = {
  // This is the "type mut[]mut Foo" syntax, which switches from expression syntax to type syntax in the parser and
  // allows a type to appear in a place where a normal expression is expected.
  // The distinction is only relevant in the parser, so this is a direct pass-through node to preserve the parsed
  // syntax. In the collection step, it will simply be unwrapped and skipped.
  variant: "TypeValueExpr";
  datatype: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTTypeOfExpr = {
  // This is the "typeof(<expr>)" syntax, which bridges expression land and type land, to infer type from runtime values.
  variant: "TypeOfExpr";
  expr: ASTExpr;
  sourceloc: SourceLoc;
};

export type ASTExpr =
  | ASTParenthesisExpr
  | ASTTupleLiteralExpr
  | ASTTupleTypeExpr
  | ASTErrorPropagationExpr
  | ASTBlockScopeExpr
  | ASTLambdaExpr
  | ASTAttemptExpr
  | ASTLiteralExpr
  | ASTFStringExpr
  | ASTPostIncrExpr
  | ASTExprCallExpr
  | ASTSpreadExpr
  | ASTExprMemberAccess
  | ASTOptionalChainingExprMemberAccess
  | ASTExprComptimeMemberAccess
  | ASTTernaryExpr
  | ASTAggregateLiteralExpr
  | ASTPreIncrExpr
  | ASTUnaryExpr
  | ASTExplicitCastExpr
  | ASTExprIsTypeExpr
  | ASTArraySubscriptExpr
  | ASTBinaryExpr
  | ASTExprAssignmentExpr
  | ASTSymbolValueExpr
  | ASTConstTypeExpr
  | ASTMutTypeExpr
  | ASTRefTypeExpr
  | ASTStackrefTypeExpr
  | ASTImmediateTypeExpr
  | ASTAtomicTypeExpr
  | ASTCrossthreadTypeExpr
  | ASTDynamicArrayTypeExpr
  | ASTStaticArrayTypeExpr
  | ASTNodiscardTypeExpr
  | ASTCallableTypeExpr
  | ASTFunctionTypeExpr
  | ASTBinaryUnionTypeExpr
  | ASTTaggedUnionTypeExpr
  | ASTTypeValueExpr
  | ASTAnonStructType
  | ASTTypeOfExpr;

export type ASTLambda = {
  variant: "Lambda";
  kind: "closure" | "function";
  params: ASTParam[];
  ellipsis: boolean;
  returnType?: ASTExpr;
  scope: ASTFuncBody;
  requires: ASTFunctionRequiresBlock;
  sourceloc: SourceLoc;
};

export type ASTExprAsFuncbody = {
  variant: "ExprAsFuncBody";
  expr: ASTExpr;
};

export type ASTFuncBody = ASTScope | ASTExprAsFuncbody;

export type ASTCInjectDirective = {
  variant: "CInjectDirective";
  expr: ASTExpr;
  export: boolean;
  sourceloc: SourceLoc;
};

export type ASTMetaAnnotationItem = {
  key: string;
  value: LiteralValue | null;
};

/**
 * A structurally-typed struct written inline in a type position:
 * `fn draw(p: { x: real, y: real })`.
 *
 * Structural, not nominal: two of these with the same members are the SAME
 * type, everywhere, across modules — unlike `struct Foo { }`, where two
 * identical declarations are two types. Value only, and deliberately without
 * methods, operators or constructors: if every structurally identical use is
 * one type, "which methods apply here" has no answer. That restriction is
 * exactly why `operator as` (§4) has to exist.
 */
export type ASTAnonStructType = {
  variant: "AnonStructType";
  members: ASTStructMemberDefinition[];
  sourceloc: SourceLoc;
};

export type ASTStructMemberDefinition = {
  variant: "StructMember";
  name: string;
  /**
   * null when the member omitted its type and takes it from its default
   * (`test = true`). Anonymous structs are how named structs declare interfaces
   * to each other, so `call_foo(args: { id: int, test = true })` is a primary
   * case rather than a convenience.
   */
  type: ASTExpr | null;
  defaultValue: ASTExpr | null;
  optional: boolean;
  // `private x: T` inside a struct: only code inside the struct's body may
  // name it. Always false in an anonymous struct type.
  private: boolean;
  // `private unsafe x: T` in an atomic struct (S5-7): its type is not checked
  // by the crossing rule. Always false in an anonymous struct type.
  unsafe: boolean;
  mutability: EVariableMutability;
  annotations: ASTMetaAnnotationItem[];
  sourceloc: SourceLoc;
};

export type ASTEnumValueDefinition = {
  variant: "EnumValue";
  name: string;
  value: ASTExpr | null;
  sourceloc: SourceLoc;
};

export type ASTEnumDefinition = {
  variant: "EnumDefinition";
  export: boolean;
  extern: EExternLanguage;
  name: string;
  noemit: boolean;
  pub: boolean;
  bitflag: boolean;
  unscoped: boolean;
  values: ASTEnumValueDefinition[];
  sourceloc: SourceLoc;
  originalSourcecode: string;
};

export type ASTStructDefinition = {
  variant: "StructDefinition";
  export: boolean;
  extern: EExternLanguage;
  name: string;
  noemit: boolean;
  opaque: boolean;
  plain: boolean;
  // `ref struct`: every bare use of this struct is `ref`; it can never be a value.
  refByDefault: boolean;
  // `nocopy struct`: no second binding of a value of this type may ever be created.
  nocopy: boolean;
  // `atomic struct` (S5-7): every field atomic, const or unsafe; needs `ref`.
  atomic: boolean;
  // `crossthread struct` (S5-4): the compiler checks that it crosses threads.
  crossthread: boolean;
  // `unsafe crossthread struct` (S5-4): its author promises it crosses.
  unsafeCrossthread: boolean;
  pub: boolean;
  generics: {
    name: string;
    sourceloc: SourceLoc;
  }[];
  members: ASTStructMemberDefinition[];
  methods: ASTFunctionDefinition[];
  nestedStructs: ASTStructDefinition[];
  annotations: ASTMetaAnnotationItem[];
  sourceloc: SourceLoc;
  originalSourcecode: string;
};

export type ASTTypeDef =
  | ASTStructDefinition
  | ASTNamespaceDefinition
  | ASTModuleNamespaceDefinition
  | ASTAliasDef
  | ASTEnumDefinition;

export type ASTNamespaceDefinition = {
  variant: "NamespaceDefinition";
  export: boolean;
  name: string;
  declarations: ASTSymbolDefinition[];
  sourceloc: SourceLoc;
};

export type ASTModuleNamespaceDefinition = {
  variant: "ModuleNamespaceDefinition";
  export: boolean;
  moduleName: string;
  moduleId: string;
  moduleVersion: string; // "major.minor.patch"
  declarations: ASTSymbolDefinition[];
  sourceloc: SourceLoc;
};

export type ASTModuleImport = {
  variant: "ModuleImport";
  mode: "path" | "module";
  name: string;
  alias: string | null;
  sourceloc: SourceLoc;
};

export type ASTSymbolImport = {
  variant: "SymbolImport";
  mode: "path" | "module";
  name: string;
  symbols: {
    symbol: string;
    alias: string | null;
  }[];
  sourceloc: SourceLoc;
};

export type ASTSymbolDefinition =
  | ASTFunctionDefinition
  | ASTTypeDef
  | ASTNamespaceDefinition
  | ASTModuleNamespaceDefinition
  | ASTAliasDef
  | ASTGlobalVariableDefinition;

export type ASTTopLevelDeclaration =
  | ASTCInjectDirective
  | ASTModuleImport
  | ASTSymbolImport
  | ASTSymbolDefinition;

export type ASTRoot = ASTTopLevelDeclaration[];

export function buildASTDatatype(
  nestedName: (string | [string, string[]])[],
  sourceloc: SourceLoc
) {
  const buildType = (
    parentType: ASTExpr | null,
    nestedName: string | [string, string[]]
  ): ASTExpr => {
    let name = "";
    let generics = [] as string[];
    if (Array.isArray(nestedName)) {
      assert(nestedName.length === 2);
      name = nestedName[0];
      generics = nestedName[1];
    } else {
      name = nestedName;
    }

    if (parentType) {
      return {
        variant: "ExprMemberAccess",
        generics: generics.map((g) => buildASTDatatype([g], sourceloc)),
        expr: parentType,
        member: name,
        sourceloc: sourceloc,
      };
    }
    return {
      variant: "SymbolValueExpr",
      generics: generics.map((g) => buildASTDatatype([g], sourceloc)),
      name: name,
      sourceloc: sourceloc,
    };
  };
  let t: ASTExpr | null = null;
  for (const name of nestedName) {
    t = buildType(t, name);
  }
  assert(t);
  return t;
}
