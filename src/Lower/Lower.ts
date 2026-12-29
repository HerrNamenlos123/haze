import { Collect } from "../SymbolCollection/SymbolCollection";
import { Conversion } from "../Semantic/Conversion";
import {
  isCFunction,
  makePrimitiveAvailable,
  makeVoidType,
} from "../Semantic/Elaborate";
import {
  makeRawFunctionDatatypeAvailable,
  makeTypeUse,
} from "../Semantic/LookupDatatype";
import { Semantic } from "../Semantic/SemanticTypes";
import {
  BinaryOperationToString,
  EAssignmentOperation,
  EBinaryOperation,
  EDatatypeMutability,
  EExternLanguage,
  EIncrOperation,
  type EUnaryOperation,
  UnaryOperationToString,
  EStorageClass,
  EGlobalStorage,
  EVariableMutability,
} from "../shared/AST";
import {
  type Brand,
  BrandedArray,
  EPrimitive,
  EVariableContext,
  type LiteralValue,
  type NameSet,
} from "../shared/common";
import {
  assert,
  InternalError,
  printWarningMessage,
  type SourceLoc,
  CompilerError,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { makeTempId, makeTempName } from "../shared/store";

const ENABLE_IMMEDIATE_CALLABLE_CALL_OPTIMIZATION = true;

export namespace Lowered {
  export type FunctionId = Brand<number, "LoweredFunction">;
  export type TypeUseId = Brand<number, "LoweredTypeUse">;
  export type TypeDefId = Brand<number, "LoweredTypeDef">;
  export type StatementId = Brand<number, "LoweredStatement">;
  export type ExprId = Brand<number, "LoweredExpression">;
  export type BlockScopeId = Brand<number, "LoweredBlockScope">;

  export enum ENode {
    CInjectDirective = 0,
    // Symbols
    VariableSymbol = 1,
    GlobalVariableDefinitionSymbol = 2,
    FunctionSymbol = 3,
    // Datatypes
    FunctionDatatype = 4,
    BlockScope = 5,
    StructDatatype = 6,
    PointerDatatype = 7,
    CallableDatatype = 8,
    PrimitiveDatatype = 9,
    GenericParameterDatatype = 10,
    NamespaceDatatype = 11,
    FixedArrayDatatype = 12,
    DynamicArrayDatatype = 13,
    SliceDatatype = 14,
    ReactiveDatatype = 15,
    ComputedDatatype = 16,
    UntaggedUnionDatatype = 17,
    TaggedUnionDatatype = 18,
    EnumDatatype = 19,
    LiteralDatatype = 20,
    // Type Use
    TypeUse = 21,
    // Statements
    InlineCStatement = 22,
    WhileStatement = 23,
    IfStatement = 24,
    ForStatement = 25,
    VariableStatement = 26,
    ExprStatement = 27,
    BlockScopeExpr = 28,
    ReturnStatement = 29,
    LabelJumpStatement = 30,
    LabelDefinitionStatement = 31,
    BreakStatement = 58,
    ContinueStatement = 59,
    // Expressions
    ParenthesisExpr = 32,
    BinaryExpr = 33,
    LiteralExpr = 34,
    UnaryExpr = 35,
    ExprCallExpr = 36,
    SymbolValueExpr = 37,
    NamespaceOrStructValueExpr = 38,
    SizeofExpr = 39,
    AlignofExpr = 40,
    DatatypeAsValueExpr = 41,
    ExplicitCastExpr = 42,
    ValueToUnionCastExpr = 43,
    UnionToValueCastExpr = 44,
    UnionToUnionCastExpr = 45,
    UnionTagCheckExpr = 46,
    MemberAccessExpr = 47,
    CallableExpr = 48,
    AddressOfExpr = 49,
    DereferenceExpr = 50,
    ExprAssignmentExpr = 51,
    StructLiteralExpr = 52,
    ArrayLiteralExpr = 53,
    ArraySubscriptExpr = 54,
    ArraySliceExpr = 55,
    StringSubscriptExpr = 56,
    StringConstructExpr = 57,
    // Read through a stackref: checks the generation witness and yields the
    // raw pointer (HZSTD_STACKREF_DEREF). The ONE lowering path for every
    // access through a `stackref` (R&D/Storage Classes and References.md §5.3).
    StackrefDerefExpr = 58,
    // An operation on an atomic field or global (docs/async-decisions.md S5-6).
    AtomicOpExpr = 59,
    // Dummy
    Dummy = 60,
    AttemptFrameStatement = 61,

    TypeAliasDatatype,
  }

  export type TagMapping = {
    from: Lowered.TypeUseId;
    to: Lowered.TypeUseId;
    mapping: Map<number, number>;
  };

  export type Module = {
    sr: Semantic.Context;

    functionNodes: BrandedArray<Lowered.FunctionId, Lowered.FunctionSymbol>;
    typeUseNodes: BrandedArray<Lowered.TypeUseId, Lowered.TypeUse>;
    typeDefNodes: BrandedArray<Lowered.TypeDefId, Lowered.TypeDef>;
    exprNodes: BrandedArray<Lowered.ExprId, Lowered.Expression>;
    statementNodes: BrandedArray<Lowered.StatementId, Lowered.Statement>;
    blockScopeNodes: BrandedArray<Lowered.BlockScopeId, Lowered.BlockScope>;
    cInjections: string[];

    loweredTypeDefs: Map<Semantic.TypeDefId, Lowered.TypeDefId>;
    /** Lowered function types by vararg, return type and parameters, to intern equivalent ones. */
    loweredFunctionTypesByShape: Map<string, Lowered.TypeDefId>;
    /** Lowered callable types by the lowered function type they wrap, to intern them. */
    loweredCallablesByFunctionType: Map<Lowered.TypeDefId, Lowered.TypeDefId>;
    loweredTypeUses: Map<Semantic.TypeUseId, Lowered.TypeUseId>;
    loweredFunctions: Map<Semantic.SymbolId, Lowered.FunctionId>;
    loweredPointers: Map<Lowered.TypeUseId, Lowered.TypeDefId>;
    // While a write into an element of an atomic array is lowered
    // (lowerAtomicArrayElementWrite): the Semantic expressions already
    // evaluated or replaced (the element, by the pointer the lock handed out),
    // and the write itself, which is lowered the ordinary way inside.
    atomicElementSubstitutions: Map<Semantic.ExprId, Lowered.ExprId>;
    atomicElementWrites: Set<Semantic.ExprId>;
    // The module's C globals: `const`, `global` and `extern` ones.
    loweredGlobalVariables: Lowered.StatementId[];
    // The module's `tasklocal let` variables: the fields of its task-local
    // block, with their initial values (docs/async-decisions.md TL-1).
    loweredTaskLocals: Lowered.StatementId[];
    // Its module-level `let` variables: the fields of its per-thread block,
    // with their initial values (S5-12, the same scheme as TL-1).
    loweredThreadGlobals: Lowered.StatementId[];
    // Constants of other modules, which only need a C declaration here.
    externGlobalVariables: { name: NameSet; type: Lowered.TypeUseId }[];
    loweredGlobalVariableSymbols: Map<Semantic.SymbolId, Lowered.StatementId>;

    loweredUnionMappings: TagMapping[];

    // Maps captured symbol IDs to override info for the function currently being lowered.
    // suppressHoisting: true when the capture type is a non-inline struct (already a pointer),
    // so we must NOT add the extra * that would be added for hoisted union captures.
    currentFunctionCaptureTypeMap: Map<
      Semantic.SymbolId,
      { loweredType: Lowered.TypeUseId; suppressHoisting: boolean }
    >;

    // The function whose body is being lowered: every function with a body,
    // `extern C` ones included, has its `__hz_ctx` parameter (Axiom C209,
    // C401, C402). Code outside a function body (global initializers, enum
    // values) has none. null outside one.
    currentFunction: { name: string } | null;
    // The C types `hzstd_context_t` and `hzstd_context_t *` (hzstd_types.h),
    // made on first use. Never emitted: hzstd declares them.
    contextTypes: {
      value: Lowered.TypeUseId;
      pointer: Lowered.TypeUseId;
    } | null;
  };

  export function addTypeUse<T extends Lowered.TypeUse>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.TypeUseId] {
    if (lr.typeUseNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.typeUseNodes.push(undefined as any);
    }
    const id = lr.typeUseNodes.length as Lowered.TypeUseId;
    lr.typeUseNodes.push(n);
    return [n, id];
  }

  export function addTypeDef<T extends Lowered.TypeDef>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.TypeDefId] {
    if (lr.typeDefNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.typeDefNodes.push(undefined as any);
    }
    const id = lr.typeDefNodes.length as Lowered.TypeDefId;
    lr.typeDefNodes.push(n);
    return [n, id];
  }

  export function addBlockScope<T extends Lowered.BlockScope>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.BlockScopeId] {
    if (lr.blockScopeNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.blockScopeNodes.push(undefined as any);
    }
    const id = lr.blockScopeNodes.length as Lowered.BlockScopeId;
    lr.blockScopeNodes.push(n);
    return [n, id];
  }

  export function addExpr<T extends Lowered.Expression>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.ExprId] {
    if (lr.exprNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.exprNodes.push(undefined as any);
    }
    const id = lr.exprNodes.length as Lowered.ExprId;
    lr.exprNodes.push(n);
    return [n, id];
  }

  export function addStatement<T extends Lowered.Statement>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.StatementId] {
    if (lr.statementNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.statementNodes.push(undefined as any);
    }
    const id = lr.statementNodes.length as Lowered.StatementId;
    lr.statementNodes.push(n);
    return [n, id];
  }

  export function addFunction<T extends Lowered.FunctionSymbol>(
    lr: Lowered.Module,
    n: T
  ): [T, Lowered.FunctionId] {
    if (lr.functionNodes.length === 0) {
      // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
      lr.functionNodes.push(undefined as any);
    }
    const id = lr.functionNodes.length as Lowered.FunctionId;
    lr.functionNodes.push(n);
    return [n, id];
  }

  export type BinaryExpr = {
    variant: ENode.BinaryExpr;
    left: ExprId;
    operation: EBinaryOperation;
    right: ExprId;
    plainResultType: TypeDefId;
    type: TypeUseId;
  };

  export type UnaryExpr = {
    variant: ENode.UnaryExpr;
    expr: ExprId;
    operation: EUnaryOperation;
    type: TypeUseId;
  };

  export type ExprCallExpr = {
    variant: ENode.ExprCallExpr;
    expr: ExprId;
    arguments: ExprId[];
    // The `hzstd_context_t *` the callee receives as its first C argument,
    // ahead of `arguments`: set exactly when the callee is a Haze function
    // (Axiom C209). null for a call of an `extern C` function or function
    // value, and for the runtime's C functions and macros (C211).
    context: ExprId | null;
    type: TypeUseId;
  };

  export type CallableExpr = {
    variant: ENode.CallableExpr;
    envType: EnvBlockType;
    envValue: EnvBlockValue;
    function: FunctionId;
    type: TypeUseId;
    // Where the callable expression itself sits in the Haze source. Codegen
    // pins a #line to it around the closure env allocation, so that an
    // allocation made for a lambda deep inside a long multi-line statement is
    // attributed to the lambda's line, not to "statement line + however many
    // physical C lines the generated expression happened to span so far".
    sourceloc: SourceLoc;
    // The env block may live in the enclosing statement's frame: the
    // callable is a lambda literal passed to a parameter its callee never
    // retains (see Semantic.CallableExpr.stackEnv).
    stackEnv: boolean;
  };

  export type DereferenceExpr = {
    variant: ENode.DereferenceExpr;
    expr: ExprId;
    type: TypeUseId;
  };

  export type AddressOfExpr = {
    variant: ENode.AddressOfExpr;
    expr: ExprId;
    type: TypeUseId;
  };

  export type StackrefDerefExpr = {
    variant: ENode.StackrefDerefExpr;
    // An expression of stackref storage (a `hzstd_stackref_t` in C), or for a
    // stackref callable the `.env` member of it.
    expr: ExprId;
    // The resulting pointer type (`T*`, or cptr for a callable env).
    type: TypeUseId;
  };

  export type SizeofExpr = {
    variant: ENode.SizeofExpr;
    value: ExprId;
    type: TypeUseId;
  };

  export type AlignofExpr = {
    variant: ENode.AlignofExpr;
    value: ExprId;
    type: TypeUseId;
  };

  export type DatatypeAsValueExpr = {
    variant: ENode.DatatypeAsValueExpr;
    type: TypeUseId;
  };

  export type ExplicitCastExpr = {
    variant: ENode.ExplicitCastExpr;
    expr: ExprId;
    type: TypeUseId;
    integerNarrowingRange: { min: bigint; max: bigint } | null;
  };

  export type ValueToUnionCastExpr = {
    variant: ENode.ValueToUnionCastExpr;
    expr: ExprId;
    optimizeExprToNullptr: boolean;
    index: number;
    type: TypeUseId;
  };

  export type UnionToValueCastExpr = {
    variant: ENode.UnionToValueCastExpr;
    expr: ExprId;
    index: number;
    optimizeExprToNullptr: boolean;
    needsRefinementAssertion: boolean;
    type: TypeUseId;
  };

  export type UnionToUnionCastExpr = {
    variant: ENode.UnionToUnionCastExpr;
    expr: ExprId;
    tagMapping: TagMapping;
    optimizeExprToNullptr: boolean;
    needsRefinementAssertion: boolean;
    type: TypeUseId;
  };

  export type UnionTagCheckExpr = {
    variant: ENode.UnionTagCheckExpr;
    expr: ExprId;
    tags: number[];
    optimizeExprToNullptr: boolean;
    invertCheck: boolean;
    type: TypeUseId;
  };

  export type ExprMemberAccessExpr = {
    variant: ENode.MemberAccessExpr;
    expr: ExprId;
    memberName: string;
    requiresDeref: boolean;
    type: TypeUseId;
  };

  export type LiteralExpr = {
    variant: ENode.LiteralExpr;
    literal: LiteralValue;
    type: TypeUseId;
  };

  // The blocks of module-level variables the context reaches (TL-1, S5-12).
  export type BlockStorage = "task" | "thread";

  export type SymbolValueExpr = {
    variant: ENode.SymbolValueExpr;
    name: NameSet;
    type: TypeUseId;
    // A variable of a block the current context reaches: the name is its
    // field in the module's task-local block (`tasklocal let`,
    // HZSTD_TL_FIELD) or per-thread block (a module-level `let`,
    // HZSTD_TG_FIELD).
    storage?: BlockStorage;
  };

  export type ExprAssignmentExpr = {
    variant: ENode.ExprAssignmentExpr;
    value: ExprId;
    target: ExprId;
    assignRefTarget: boolean;
    type: TypeUseId;
  };

  /**
   * One atomic operation on a place declared `atomic` (a struct field or a
   * global, docs/async-decisions.md S5-6), sequentially consistent: a
   * compound assignment or ++/-- as one read-modify-write (`returnOld` for
   * x++ and x--), `exchange(v)`, `compareExchange(expected, desired)`. A plain
   * load or store needs no node: C11 makes every access of an `_Atomic`
   * object atomic.
   */
  export type AtomicOpExpr = {
    variant: ENode.AtomicOpExpr;
    target: ExprId;
    op:
      | {
          kind: "rmw";
          operation: EBinaryOperation;
          value: ExprId;
          returnOld: boolean;
        }
      | { kind: "exchange"; value: ExprId }
      | { kind: "compareExchange"; expected: ExprId; desired: ExprId };
    type: TypeUseId;
  };

  export type StructInstantiationExpr = {
    variant: ENode.StructLiteralExpr;
    type: TypeUseId;
    memberAssigns: {
      name: string;
      value: ExprId;
    }[];
  };

  export type ArrayLiteralExpr = {
    variant: ENode.ArrayLiteralExpr;
    values: ExprId[];
    type: TypeUseId;
  };

  export type ArraySubscriptExpr = {
    variant: ENode.ArraySubscriptExpr;
    expr: ExprId;
    index: ExprId;
    type: TypeUseId;
  };

  export type ArraySliceExpr = {
    variant: ENode.ArraySliceExpr;
    expr: ExprId;
    start: ExprId;
    end: ExprId;
    type: TypeUseId;
  };

  export type StringSubscriptExpr = {
    variant: ENode.StringSubscriptExpr;
    expr: ExprId;
    index: ExprId;
    type: TypeUseId;
  };

  export type StringConstructExpr = {
    variant: ENode.StringConstructExpr;
    value: {
      data: ExprId;
      length: ExprId;
    };
    type: TypeUseId;
  };

  export type BlockScopeExpr = {
    variant: ENode.BlockScopeExpr;
    block: BlockScopeId;
    type: TypeUseId;
    sourceloc: SourceLoc;
  };

  export type Expression =
    | ExprCallExpr
    | BinaryExpr
    | UnaryExpr
    | CallableExpr
    | StructInstantiationExpr
    | ExprAssignmentExpr
    | AtomicOpExpr
    | DereferenceExpr
    | AddressOfExpr
    | StackrefDerefExpr
    | SizeofExpr
    | AlignofExpr
    | DatatypeAsValueExpr
    | ExplicitCastExpr
    | ValueToUnionCastExpr
    | UnionToValueCastExpr
    | UnionToUnionCastExpr
    | UnionTagCheckExpr
    | ExprMemberAccessExpr
    | LiteralExpr
    | ArrayLiteralExpr
    | ArraySubscriptExpr
    | ArraySliceExpr
    | BlockScopeExpr
    | StringSubscriptExpr
    | StringConstructExpr
    | SymbolValueExpr;

  export type BlockScope = {
    statements: StatementId[];
    definesVariables: boolean;
    emittedExpr: ExprId | null;
  };

  export type Statement =
    | InlineCStatement
    | AttemptFrameStatement
    | ReturnStatement
    | BreakStatement
    | ContinueStatement
    | LabelJumpStatement
    | LabelDefinitionStatement
    | VariableStatement
    | IfStatement
    | ForStatement
    | WhileStatement
    | ExprStatement;

  export type InlineCStatement = {
    variant: ENode.InlineCStatement;
    value: string;
    sourceloc: SourceLoc;
  };

  // Brackets an attempt body for the code generator's exit bookkeeping: the
  // HAZE_ATTEMPT macro pushes a recovery frame, and every way out of the
  // body (goto to the result label, return, break, continue) must pop it.
  // "enter" makes the frame an entry on the same exit stack as stackref
  // scopes; "leave" removes it again. Neither emits code by itself.
  export type AttemptFrameStatement = {
    variant: ENode.AttemptFrameStatement;
    action: "enter" | "leave";
    sourceloc: SourceLoc;
  };

  export type VariableStatement = {
    variant: ENode.VariableStatement;
    name: NameSet;
    type: TypeUseId;
    variableContext: EVariableContext;
    intrinsicTakeAddrOfValue: boolean;
    value: ExprId | null;
    // A global of an atomic primitive type (`global let n: atomic int`, S5-6):
    // C11 `_Atomic`. false for every local.
    atomic: boolean;
    // `let stackref x = ...` (see Semantic.StackrefInit). For "copy-value" the
    // value has the pointee type and codegen copies it into a stack buffer;
    // for "lambda" the value is the CallableExpr to build in place.
    stackrefInit: Semantic.StackrefInit;
    sourceloc: SourceLoc;
  };

  export type ReturnStatement = {
    variant: ENode.ReturnStatement;
    expr: ExprId | null;
    sourceloc: SourceLoc;
  };

  export type BreakStatement = {
    variant: ENode.BreakStatement;
    sourceloc: SourceLoc;
  };

  export type ContinueStatement = {
    variant: ENode.ContinueStatement;
    sourceloc: SourceLoc;
  };

  export type LabelJumpStatement = {
    variant: ENode.LabelJumpStatement;
    labelName: string;
    sourceloc: SourceLoc;
  };

  export type LabelDefinitionStatement = {
    variant: ENode.LabelDefinitionStatement;
    labelName: string;
    sourceloc: SourceLoc;
  };

  export type IfStatement = {
    variant: ENode.IfStatement;
    condition: ExprId;
    thenBlock: BlockScopeId;
    elseIfs: {
      condition: ExprId;
      thenBlock: BlockScopeId;
    }[];
    else?: BlockScopeId;
    sourceloc: SourceLoc;
  };

  export type ForStatement = {
    variant: ENode.ForStatement;
    initStatements: StatementId[];
    loopCondition: ExprId | null;
    loopIncrement: ExprId | null;
    body: BlockScopeId;
    sourceloc: SourceLoc;
  };

  export type WhileStatement = {
    variant: ENode.WhileStatement;
    condition: ExprId;
    thenBlock: BlockScopeId;
    sourceloc: SourceLoc;
  };

  export type ExprStatement = {
    variant: ENode.ExprStatement;
    expr: ExprId;
    sourceloc: SourceLoc;
  };

  // C name of the env struct of a lambda's main function. Must match
  // CodeGenerator.mangleName's rule for the function name itself.
  export function closureEnvStructName(name: NameSet): string {
    return (
      (name.wasMangled ? "_H" + name.mangledName : name.mangledName) + "_env_t"
    );
  }

  export type EnvBlockType =
    | {
        type: "method";
        thisExprType: Lowered.TypeUseId;
      }
    | {
        type: "lambda";
        // The env block is a C struct with one field `c<i>` per capture
        // (named by closureEnvStructName). byValue: the field holds a *copy*
        // of the value made at closure creation (inline in the heap block,
        // or in a stack struct when the closure is built in place by `let
        // stackref`) and the lambda reads it through a pointer to that
        // field. Otherwise the field is the GC pointer itself.
        captures: { name: string; type: Lowered.TypeUseId; byValue: boolean }[];
      }
    | null;

  export type EnvBlockValue =
    | {
        type: "method";
        // The receiver as the method's hidden `this` parameter wants it: a
        // pointer (deref'd through the witness if the receiver was a
        // stackref), or the stackref itself for a `stackref fn`.
        thisExpr: Lowered.ExprId;
        // For a plain method bound on a stackref receiver: the receiver's
        // stackref, carried as the callable's env so every invocation checks
        // the witness first (§12.4).
        thisStackref: Lowered.ExprId | null;
      }
    | {
        type: "lambda";
        captures: Lowered.ExprId[];
      }
    | null;

  export type FunctionSymbol = {
    variant: ENode.FunctionSymbol;
    name: NameSet;
    type: TypeDefId;
    parameterNames: string[];
    externLanguage: EExternLanguage;
    isLibraryLocal: boolean;
    exported: boolean;
    noreturn: boolean;
    envType: EnvBlockType;
    // For closures, the main FunctionSymbol is the native one with all captures directly passed.
    // Those native functions have a corresponding trampoline function for generic env-block calls.
    // This trampoline function then has isClosureTrampolineFor set back to the original function.
    // This is the core of the closure optimization, which makes methods fast.
    closureTrampoline: Lowered.FunctionId | null;
    isClosureTrampolineFor: Lowered.FunctionId | null;
    scope: BlockScopeId | null;
    sourceloc: SourceLoc;
  };

  export type TypeUse = {
    variant: ENode.TypeUse;
    mutability: EDatatypeMutability;
    type: TypeDefId;
    // C representation: `pointer` -> `T*` (a `ref`), `stackref` ->
    // `hzstd_stackref_t` / `hzstd_stackref_callable_t`. Both false -> `T`.
    pointer: boolean;
    stackref: boolean;
    name: NameSet;
    sourceloc: SourceLoc;
  };

  export type TypeDef =
    | StructDatatypeDef
    | CallableDatatypeDef
    | PrimitiveDatatypeDef
    | FunctionDatatypeDef
    | PointerDatatypeDef
    | FixedArrayDatatypeDef
    | DynamicArrayDatatype
    | SliceDatatype
    | TypeAliasDatatype
    | ReactiveDatatype
    | ComputedDatatype
    | UntaggedUnionDatatypeDef
    | TaggedUnionDatatypeDef
    | EnumDatatypeDef
    | LiteralDatatypeDef;

  export type PointerDatatypeDef = {
    variant: ENode.PointerDatatype;
    name: NameSet;
    referee: TypeUseId;
  };

  export type CallableDatatypeDef = {
    variant: ENode.CallableDatatype;
    name: NameSet;
    functionType: TypeDefId;
  };

  export type PrimitiveDatatypeDef = {
    variant: ENode.PrimitiveDatatype;
    name: NameSet;
    primitive: EPrimitive;
  };

  export type StructDatatypeDef = {
    variant: ENode.StructDatatype;
    noemit: boolean;
    name: NameSet;
    members: {
      name: string;
      type: TypeUseId;
      // `n: atomic int` (docs/async-decisions.md S5-6): C11 `_Atomic`.
      atomic: boolean;
    }[];
  };

  export type FunctionDatatypeDef = {
    variant: ENode.FunctionDatatype;
    name: NameSet;
    parameters: TypeUseId[];
    returnType: TypeUseId;
    vararg: boolean;
    // See Semantic.FunctionDatatypeDef.externC. false: a Haze function type,
    // whose C form takes `hzstd_context_t *` ahead of `parameters` (the
    // function-pointer typedef, and the signature of every function of this
    // type). true: the plain C signature, no context.
    externC: boolean;
  };

  export type FixedArrayDatatypeDef = {
    variant: ENode.FixedArrayDatatype;
    datatype: TypeUseId;
    name: NameSet;
    length: bigint;
  };

  export type DynamicArrayDatatype = {
    variant: ENode.DynamicArrayDatatype;
    datatype: TypeUseId;
    name: NameSet;
  };

  export type TypeAliasDatatype = {
    variant: ENode.TypeAliasDatatype;
    datatype: TypeUseId;
    name: NameSet;
  };

  export type SliceDatatype = {
    variant: ENode.SliceDatatype;
    datatype: TypeUseId;
    name: NameSet;
  };

  export type ComputedDatatype = {
    variant: ENode.ComputedDatatype;
    datatype: TypeUseId;
    name: NameSet;
  };

  export type ReactiveDatatype = {
    variant: ENode.ReactiveDatatype;
    datatype: TypeUseId;
    // true for rx.shallowReactive<T>(), false for rx.reactive<T>() (deep).
    // Both collapse to this single Lowered node, but the C representation
    // differs when `datatype` is a DynamicArrayDatatype: shallow is a plain
    // hzstd_reactive_cell_t*, deep is a hzstd_reactive_array_t*. See the
    // shallow-array design note atop hzstd_reactive_array.h.
    shallow: boolean;
    name: NameSet;
  };

  export type UntaggedUnionDatatypeDef = {
    variant: ENode.UntaggedUnionDatatype;
    members: TypeUseId[];
    optimizeAsRawPointer: TypeUseId | null;
    name: NameSet;
  };

  export type TaggedUnionDatatypeDef = {
    variant: ENode.TaggedUnionDatatype;
    members: {
      tag: string;
      type: TypeUseId;
    }[];
    optimizeAsRawPointer: TypeUseId | null;
    name: NameSet;
  };

  export type EnumDatatypeDef = {
    variant: ENode.EnumDatatype;
    values: {
      originalName: string;
      loweredName: NameSet;
      value: ExprId;
    }[];
    type: TypeUseId;
    noemit: boolean;
    name: NameSet;
  };

  export type LiteralDatatypeDef = {
    variant: ENode.LiteralDatatype;
    baseType: TypeUseId;
    literalValue: LiteralValue;
    name: NameSet;
  };

  export function resolveAlias(
    lr: Lowered.Module,
    typeUseId: Lowered.TypeUseId,
    visited: Set<Lowered.TypeUseId> = new Set()
  ): Lowered.TypeUseId {
    if (visited.has(typeUseId)) {
      return typeUseId;
    }
    visited.add(typeUseId);
    const use = lr.typeUseNodes.get(typeUseId);
    const def = lr.typeDefNodes.get(use.type);
    if (def.variant !== Lowered.ENode.TypeAliasDatatype) {
      return typeUseId;
    }
    return resolveAlias(lr, def.datatype, visited);
  }
}

const callSysPanic = (
  lr: Lowered.Module,
  message: string,
  steps: bigint,
  instanceInfo: InstanceInfo
) => {
  const flattened: Lowered.StatementId[] = [];
  const id = Lowered.addStatement(lr, {
    variant: Lowered.ENode.ExprStatement,
    expr: makeIntrinsicCall(
      lr,
      "hzstd_panic_str_n",
      [
        lowerExpr(
          lr,
          lr.sr.b.literal(message, null)[1],
          flattened,
          instanceInfo
        )[1],
        lowerExpr(
          lr,
          lr.sr.b.literal(steps, null)[1],
          flattened,
          instanceInfo
        )[1],
      ],
      lowerTypeUse(lr, lr.sr.b.voidType())
    )[1],
    sourceloc: null,
  })[1];
  assert(flattened.length === 0);
  return id;
};

const storeInTempVarAndGetIfRequired = (
  lr: Lowered.Module,
  type: Lowered.TypeUseId,
  value: Lowered.ExprId | null,
  sourceloc: SourceLoc,
  flattened: Lowered.StatementId[],
  varname?: string
): [Lowered.Expression, Lowered.ExprId] => {
  if (value) {
    const expr = lr.exprNodes.get(value);
    if (
      expr.variant === Lowered.ENode.LiteralExpr ||
      expr.variant === Lowered.ENode.SymbolValueExpr
    ) {
      return [expr, value];
    }
  }

  return storeInTempVarAndGet(lr, type, value, sourceloc, flattened, varname);
};

const storeInTempVarAndGet = (
  lr: Lowered.Module,
  type: Lowered.TypeUseId,
  value: Lowered.ExprId | null,
  sourceloc: SourceLoc,
  flattened: Lowered.StatementId[],
  varname?: string
): [Lowered.Expression, Lowered.ExprId] => {
  if (varname === undefined) {
    varname = makeTempName();
  }
  flattened.push(
    Lowered.addStatement(lr, {
      variant: Lowered.ENode.VariableStatement,
      atomic: false,
      stackrefInit: null,
      name: {
        prettyName: varname,
        mangledName: varname,
        wasMangled: false,
      },
      type: type,
      intrinsicTakeAddrOfValue: false,
      variableContext: EVariableContext.FunctionLocal,
      value: value,
      sourceloc: sourceloc,
    })[1]
  );
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.SymbolValueExpr,
    name: {
      prettyName: varname,
      mangledName: varname,
      wasMangled: false,
    },
    type: type,
  });
};

const lowerExprAndWrapFlattenedStatements = (
  lr: Lowered.Module,
  exprId: Semantic.ExprId,
  instanceInfo: InstanceInfo
) => {
  const flattenedStatements: Lowered.StatementId[] = [];
  const [e, eId] = lowerExpr(lr, exprId, flattenedStatements, instanceInfo);

  if (flattenedStatements.length === 0) {
    return [e, eId] as const;
  }

  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.BlockScopeExpr,
    sourceloc: lr.sr.exprNodes.get(exprId).sourceloc,
    block: Lowered.addBlockScope(lr, {
      definesVariables: true,
      emittedExpr: eId,
      statements: flattenedStatements,
    })[1],
    type: e.type,
  });
};

// The C types of the hidden context, `hzstd_context_t` and a pointer to it.
// Plain names, never emitted: hzstd_types.h declares the struct.
function contextTypes(lr: Lowered.Module) {
  if (lr.contextTypes) {
    return lr.contextTypes;
  }
  const [_struct, structId] = Lowered.addTypeDef<Lowered.StructDatatypeDef>(
    lr,
    {
      variant: Lowered.ENode.StructDatatype,
      noemit: true,
      name: {
        prettyName: "Context",
        mangledName: "hzstd_context_t",
        wasMangled: false,
      },
      members: [],
    }
  );
  const use = (pointer: boolean) =>
    Lowered.addTypeUse(lr, {
      variant: Lowered.ENode.TypeUse,
      mutability: EDatatypeMutability.Default,
      name: {
        prettyName: pointer ? "Context*" : "Context",
        mangledName: pointer ? "hzstd_context_t*" : "hzstd_context_t",
        wasMangled: false,
      },
      pointer: pointer,
      stackref: false,
      sourceloc: null,
      type: structId,
    })[1];
  lr.contextTypes = { value: use(false), pointer: use(true) };
  return lr.contextTypes;
}

// Throws unless code is being lowered inside a function body, the only place
// with a context; for generated C that names `__hz_ctx` itself. See
// currentContextPointer.
function requireContext(
  lr: Lowered.Module,
  what: string,
  sourceloc: SourceLoc
) {
  if (!lr.currentFunction) {
    throw new InternalError(
      `${what} needs a context, but code outside a function has none`,
      sourceloc ?? undefined
    );
  }
}

// Where a module-level variable lives when it is not one C global: a
// `tasklocal let` in its module's task-local block (TL-1), a plain `let` in
// its module's per-thread block (S5-12). Every `const` is a constant, one C
// global (TL-8, S5-12: never written, so once per task or thread and once
// per process cannot be told apart), and a `global` variable is one C
// global, atomic or const (C199). null: a C global.
function blockStorageOf(
  definition: Semantic.GlobalVariableDefinitionSymbol,
  variable: Semantic.VariableSymbol
): Lowered.BlockStorage | null {
  if (variable.mutability === EVariableMutability.Const) {
    return null;
  }
  if (definition.storage === EGlobalStorage.Task) {
    return "task";
  }
  if (definition.storage === EGlobalStorage.Thread) {
    return "thread";
  }
  return null;
}

// The `hzstd_context_t *` of the function being lowered: its own `__hz_ctx`
// parameter, which every function with a body has (Axiom C209, C402). `what`
// names the construct that needs it; outside a function body it is an
// internal error.
function currentContextPointer(
  lr: Lowered.Module,
  what: string,
  sourceloc: SourceLoc
): Lowered.ExprId {
  requireContext(lr, what, sourceloc);
  return contextParameter(lr);
}

// `__hz_ctx`, the context parameter of a Haze function (C209), unchecked: for
// the bodies Lower builds itself (closure trampolines).
function contextParameter(lr: Lowered.Module): Lowered.ExprId {
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.SymbolValueExpr,
    name: {
      prettyName: "__hz_ctx",
      mangledName: "__hz_ctx",
      wasMangled: false,
    },
    type: contextTypes(lr).pointer,
  })[1];
}

// The whole current context, an lvalue of type `hzstd_context_t`:
// `(*__hz_ctx)`, runtime data and settings. Only `context.clone` copies it;
// Haze's `context` is its `settings`, and the runtime's entry points that can
// run Haze code get the pointer (C400).
function currentContextValue(
  lr: Lowered.Module,
  what: string,
  sourceloc: SourceLoc
): Lowered.ExprId {
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.DereferenceExpr,
    expr: currentContextPointer(lr, what, sourceloc),
    type: contextTypes(lr).value,
  })[1];
}

// A call of one of the runtime's C functions or macros (hzstd_*, HZSTD_*):
// never a context (C211). An entry point that can run Haze code takes the
// context by value as an ordinary first argument (see currentContextValue).
function makeIntrinsicCall(
  lr: Lowered.Module,
  functionName: string,
  callArguments: Lowered.ExprId[],
  returnType: Lowered.TypeUseId
) {
  const [functype, functypeId] = Lowered.addTypeDef(lr, {
    variant: Lowered.ENode.FunctionDatatype,
    parameters: callArguments.map((a) => lr.exprNodes.get(a).type),
    returnType: returnType,
    name: {
      prettyName: functionName,
      mangledName: functionName,
      wasMangled: false,
    },
    autoret: false,
    vararg: false,
    externC: true,
  });
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.ExprCallExpr,
    context: null,
    arguments: callArguments,
    expr: Lowered.addExpr(lr, {
      variant: Lowered.ENode.SymbolValueExpr,
      name: functype.name,
      type: Lowered.addTypeUse(lr, {
        variant: Lowered.ENode.TypeUse,
        mutability: EDatatypeMutability.Default,
        name: functype.name,
        pointer: false,
        stackref: false,
        sourceloc: null,
        type: functypeId,
      })[1],
    })[1],
    takesReturnArena: false,
    type: returnType,
  });
}

// A static `const char*` literal (never a dynamically-formatted string) for
// hzstd's allocation-instrumentation `dataType` parameters (see the big
// comment on hzstd_heap_allocate_n in hzstd_memory.h) -- compiled to a plain
// C string literal (HZSTD's hzstd_ccstr_t), costing nothing at runtime
// whether or not a profiler is attached.
function makeAllocationDataTypeLiteral(
  lr: Lowered.Module,
  value: string,
  sourceloc: SourceLoc
): Lowered.ExprId {
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.LiteralExpr,
    literal: {
      type: EPrimitive.ccstr,
      prefix: null,
      value: value,
    },
    type: lowerTypeUse(
      lr,
      makePrimitiveAvailable(
        lr.sr,
        EPrimitive.ccstr,
        EDatatypeMutability.Const,
        sourceloc
      )
    ),
  })[1];
}

// True iff `reactiveTypeUseId` is a deep `rx.reactive<[]T>()` (never a
// ShallowReactive) whose wrapped type is a dynamic array. Those are backed
// by hzstd_reactive_array_t, not hzstd_reactive_cell_t, so a whole-value
// `:=` or read has to go through hzstd_reactive_array_write/_read instead of
// the generic HZSTD_REACTIVE_CELL_WRITE/_READ macros -- see the design note
// atop hzstd_reactive_array.h.
function isDeepReactiveArray(
  lr: Lowered.Module,
  reactiveTypeUseId: Semantic.TypeUseId
): boolean {
  const typeDef = lr.sr.typeDefNodes.get(
    lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(reactiveTypeUseId)).type
  );
  if (typeDef.variant !== Semantic.ENode.ReactiveDatatype) {
    return false;
  }
  const innerTypeDef = lr.sr.typeDefNodes.get(
    lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(typeDef.wrappedType)).type
  );
  return innerTypeDef.variant === Semantic.ENode.DynamicArrayDatatype;
}

// Reads through one Reactive<T>/ShallowReactive<T> cell. Mirrors the
// non-array branch of the ReactiveReadExpr case below -- factored out so
// ForEachStatement lowering can apply the same read per array element
// (deep reactive arrays store each element as its own plain
// hzstd_reactive_cell_t, never as a nested hzstd_reactive_array_t, so this
// is always the right read regardless of nesting depth -- see the
// create-from-plain helper in hzstd_reactive_array.h).
function lowerReactiveCellRead(
  lr: Lowered.Module,
  rawExprId: Lowered.ExprId,
  targetTypeUseId: Lowered.TypeUseId,
  sourceloc: SourceLoc
): Lowered.ExprId {
  const targetType = lr.typeUseNodes.get(targetTypeUseId);
  return makeIntrinsicCall(
    lr,
    "HZSTD_REACTIVE_CELL_READ",
    [
      // A tracked read: it registers with the running task's computed.
      currentContextPointer(lr, "A reactive read", sourceloc),
      Lowered.addExpr(lr, {
        variant: Lowered.ENode.SymbolValueExpr,
        name: targetType.name,
        type: targetTypeUseId,
      })[1],
      rawExprId,
    ],
    targetTypeUseId
  )[1];
}

// Reads through one Computed<T>. Mirrors the ComputedReadExpr case below --
// factored out so ForEachStatement lowering can apply the same read per
// array element.
function lowerComputedCellRead(
  lr: Lowered.Module,
  rawExprId: Lowered.ExprId,
  rawTypeUseId: Lowered.TypeUseId,
  targetTypeUseId: Lowered.TypeUseId,
  sourceloc: SourceLoc
): Lowered.ExprId {
  const statements: Lowered.StatementId[] = [];
  storeInTempVarAndGet(
    lr,
    rawTypeUseId,
    rawExprId,
    sourceloc,
    statements,
    "__tmp_computed"
  );
  const result = storeInTempVarAndGet(
    lr,
    targetTypeUseId,
    null,
    sourceloc,
    statements,
    "__tmp_result"
  )[1];
  // Evaluating the computed runs Haze code: it gets this function's context.
  requireContext(lr, "Reading a computed", sourceloc);
  statements.push(
    Lowered.addStatement(lr, {
      variant: Lowered.ENode.InlineCStatement,
      value: `void* __slot = hzstd_computed_read(__hz_ctx, __tmp_computed);
hzstd_slot_read(&__tmp_result, __slot, sizeof(__tmp_result));`,
      sourceloc: sourceloc,
    })[1]
  );
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.BlockScopeExpr,
    block: Lowered.addBlockScope(lr, {
      definesVariables: true,
      emittedExpr: result,
      statements: statements,
    })[1],
    type: targetTypeUseId,
    sourceloc: sourceloc,
  })[1];
}

// Peels every Reactive/ShallowReactive/Computed layer off a per-iteration
// array element value, mirroring the same peel Elaborate.ts already applied
// to compute the ForEachStatement loop variable's (fully unwrapped) type.
// `rawSemTypeUseId` is the array's *un-peeled* Semantic element type
// (DynamicArrayDatatype.datatype); the returned expr's type matches the
// loop variable's declared (peeled) type exactly.
function lowerForEachElementRead(
  lr: Lowered.Module,
  rawExprId: Lowered.ExprId,
  rawSemTypeUseId: Semantic.TypeUseId,
  sourceloc: SourceLoc
): Lowered.ExprId {
  let value = rawExprId;
  let semTypeUseId = rawSemTypeUseId;
  let semTypeDef = lr.sr.typeDefNodes.get(
    lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(semTypeUseId)).type
  );
  while (
    semTypeDef.variant === Semantic.ENode.ReactiveDatatype ||
    semTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype ||
    semTypeDef.variant === Semantic.ENode.ComputedDatatype
  ) {
    const nextSemTypeUseId = semTypeDef.wrappedType;
    const nextTypeUseId = lowerTypeUse(lr, nextSemTypeUseId);
    value =
      semTypeDef.variant === Semantic.ENode.ComputedDatatype
        ? lowerComputedCellRead(
            lr,
            value,
            lowerTypeUse(lr, semTypeUseId),
            nextTypeUseId,
            sourceloc
          )
        : lowerReactiveCellRead(lr, value, nextTypeUseId, sourceloc);
    semTypeUseId = nextSemTypeUseId;
    semTypeDef = lr.sr.typeDefNodes.get(
      lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(semTypeUseId)).type
    );
  }
  return value;
}

const shouldBeOptimizedToNullptr = (
  lr: Lowered.Module,
  loweredUnionType: Lowered.TypeUseId,
  valueType: Semantic.TypeUseId
) => {
  const unionTypeDef = lr.typeDefNodes.get(
    lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredUnionType)).type
  );
  assert(
    unionTypeDef.variant === Lowered.ENode.UntaggedUnionDatatype ||
      unionTypeDef.variant === Lowered.ENode.TaggedUnionDatatype
  );
  if (unionTypeDef.optimizeAsRawPointer) {
    const exprTypeDef = lr.sr.typeDefNodes.get(
      lr.sr.typeUseNodes.get(valueType).type
    );
    if (
      exprTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      (exprTypeDef.primitive === EPrimitive.none ||
        exprTypeDef.primitive === EPrimitive.null)
    ) {
      return true;
    }
  }
  return false;
};

type InstanceInfo = {
  returnedInstanceIds: Set<Semantic.InstanceId>;
};

/** Whether a Semantic expression is an atomic array (`atomic []T`, S5-9). */
// Whether `expr` is the copy of an atomic array's element, read under its
// lock (the ArraySubscriptExpr lowering below): an rvalue, never storage.
function isAtomicArrayElementRead(lr: Lowered.Module, expr: Lowered.Expression): boolean {
  if (expr.variant !== Lowered.ENode.ExprCallExpr) {
    return false;
  }
  const callee = lr.exprNodes.get(expr.expr);
  return (
    callee.variant === Lowered.ENode.SymbolValueExpr &&
    callee.name.mangledName === "HZSTD_ATOMIC_ARRAY_GET"
  );
}

function isAtomicArray(lr: Lowered.Module, arrayId: Semantic.ExprId): boolean {
  const array = lr.sr.exprNodes.get(arrayId);
  const def = lr.sr.typeDefNodes.get(
    lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(array.type)).type
  );
  return def.variant === Semantic.ENode.DynamicArrayDatatype && def.atomic;
}

/**
 * A write into the storage of an atomic array (docs/async-decisions.md
 * S5-9): `arr[i] = v`, `arr[i] += v`, `arr[i].x = v`, `arr[i].n++`,
 * `arr[i].n.exchange(v)` is one operation under the array's lock, so another
 * task or thread never sees half of it, and nothing hands out a pointer into
 * the storage beyond it. The array, the index, the values and any index
 * further inside are evaluated first, outside the lock; then
 * hzstd_atomic_array_enter_element takes the lock and checks the index, the
 * write itself is lowered the ordinary way with the element replaced by the
 * pointer the lock handed out, and the lock is let go of. Returns null when
 * the target does not lie in an atomic array's storage: a write through a
 * reference held in one (`arr[i].field = v` with `ref` elements) writes the
 * referenced struct, not the array.
 */
function lowerAtomicArrayElementWrite(
  lr: Lowered.Module,
  writeId: Semantic.ExprId,
  targetId: Semantic.ExprId,
  valueIds: Semantic.ExprId[],
  instanceInfo: InstanceInfo
): [Lowered.Expression, Lowered.ExprId] | null {
  // From the place outwards, through the steps that stay in the element's own
  // storage, to the element of the atomic array.
  const innerIndices: Semantic.ExprId[] = [];
  let element: Semantic.ArraySubscriptExpr | null = null;
  let elementId: Semantic.ExprId | null = null;
  let curId = targetId;
  for (;;) {
    const cur = lr.sr.exprNodes.get(curId);
    if (
      cur.variant !== Semantic.ENode.MemberAccessExpr &&
      cur.variant !== Semantic.ENode.ArraySubscriptExpr
    ) {
      return null;
    }
    const object = lr.sr.exprNodes.get(cur.expr);
    const objectUse = lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(object.type));
    const objectDef = lr.sr.typeDefNodes.get(objectUse.type);
    if (cur.variant === Semantic.ENode.ArraySubscriptExpr) {
      if (
        objectDef.variant === Semantic.ENode.DynamicArrayDatatype &&
        objectDef.atomic
      ) {
        element = cur;
        elementId = curId;
        break;
      }
      if (objectDef.variant !== Semantic.ENode.FixedArrayDatatype) {
        return null;
      }
      innerIndices.push(...cur.indices);
    } else if (
      objectDef.variant !== Semantic.ENode.StructDatatype ||
      objectUse.storage !== EStorageClass.Value
    ) {
      return null;
    }
    curId = cur.expr;
  }
  assert(element !== null && elementId !== null);
  assert(element.indices.length === 1);

  const sourceloc = lr.sr.exprNodes.get(writeId).sourceloc;
  const ctx = () =>
    currentContextPointer(
      lr,
      "Writing an element of an atomic array",
      sourceloc
    );
  const block: Lowered.StatementId[] = [];
  const evaluate = (id: Semantic.ExprId): Lowered.ExprId => {
    const lowered = lowerExpr(lr, id, block, instanceInfo)[1];
    return storeInTempVarAndGet(
      lr,
      lr.exprNodes.get(lowered).type,
      lowered,
      sourceloc,
      block
    )[1];
  };
  // Evaluated in source order, before the lock is taken.
  const array = evaluate(element.expr);
  const index = evaluate(element.indices[0]);
  const evaluated: Semantic.ExprId[] = [];
  for (const id of [...innerIndices.reverse(), ...valueIds]) {
    lr.atomicElementSubstitutions.set(id, evaluate(id));
    evaluated.push(id);
  }
  const elementType = lowerTypeUse(lr, element.type);
  const pointer = storeInTempVarAndGet(
    lr,
    makeLowerTypeUse(lr, makePointerType(lr, elementType), false)[1],
    makeIntrinsicCall(
      lr,
      "hzstd_atomic_array_enter_element",
      [ctx(), array, index],
      makeLowerTypeUse(lr, makePointerType(lr, elementType), false)[1]
    )[1],
    sourceloc,
    block
  )[1];
  lr.atomicElementSubstitutions.set(
    elementId,
    Lowered.addExpr(lr, {
      variant: Lowered.ENode.DereferenceExpr,
      expr: pointer,
      type: elementType,
    })[1]
  );
  lr.atomicElementWrites.add(writeId);
  const write = lowerExpr(lr, writeId, block, instanceInfo)[1];
  lr.atomicElementWrites.delete(writeId);
  lr.atomicElementSubstitutions.delete(elementId);
  for (const id of evaluated) {
    lr.atomicElementSubstitutions.delete(id);
  }
  const writeType = lr.exprNodes.get(write).type;
  const result = storeInTempVarAndGet(
    lr,
    writeType,
    write,
    sourceloc,
    block
  )[1];
  const voidType = lowerTypeUse(lr, lr.sr.b.voidType());
  block.push(
    Lowered.addStatement(lr, {
      variant: Lowered.ENode.ExprStatement,
      expr: makeIntrinsicCall(
        lr,
        "hzstd_atomic_array_leave",
        [ctx(), array],
        voidType
      )[1],
      sourceloc: sourceloc,
    })[1]
  );
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.BlockScopeExpr,
    sourceloc: sourceloc,
    block: Lowered.addBlockScope(lr, {
      definesVariables: true,
      statements: block,
      emittedExpr: result,
    })[1],
    type: writeType,
  });
}

// The compound assignments and the arithmetic each one performs.
const COMPOUND_ASSIGNMENT_OPERATIONS = new Map<
  EAssignmentOperation,
  EBinaryOperation
>([
  [EAssignmentOperation.Add, EBinaryOperation.Add],
  [EAssignmentOperation.Subtract, EBinaryOperation.Subtract],
  [EAssignmentOperation.Multiply, EBinaryOperation.Multiply],
  [EAssignmentOperation.Divide, EBinaryOperation.Divide],
  [EAssignmentOperation.Modulo, EBinaryOperation.Modulo],
]);

// Whether evaluating `id` runs no code: a variable or literal, reached through
// member accesses, casts, `&` and `*` only.
function isPlainValue(lr: Lowered.Module, id: Lowered.ExprId): boolean {
  const e = lr.exprNodes.get(id);
  switch (e.variant) {
    case Lowered.ENode.SymbolValueExpr:
    case Lowered.ENode.LiteralExpr:
      return true;
    case Lowered.ENode.MemberAccessExpr:
    case Lowered.ENode.ExplicitCastExpr:
    case Lowered.ENode.AddressOfExpr:
    case Lowered.ENode.DereferenceExpr:
    case Lowered.ENode.StackrefDerefExpr:
      return isPlainValue(lr, e.expr);
    default:
      return false;
  }
}

// Whether a call of `callee` (see lowerCallOf) runs no code of its own before
// the callee itself: a plain value, or a callable made of plain values (a
// method's receiver, a lambda's captures).
function isEvaluatedCallee(
  lr: Lowered.Module,
  callee: Lowered.Expression
): boolean {
  if (callee.variant !== Lowered.ENode.CallableExpr) {
    return (
      callee.variant === Lowered.ENode.SymbolValueExpr ||
      callee.variant === Lowered.ENode.LiteralExpr ||
      ((callee.variant === Lowered.ENode.MemberAccessExpr ||
        callee.variant === Lowered.ENode.ExplicitCastExpr) &&
        isPlainValue(lr, callee.expr))
    );
  }
  const env = callee.envValue;
  if (env?.type === "method") {
    return (
      isPlainValue(lr, env.thisExpr) &&
      (env.thisStackref === null || isPlainValue(lr, env.thisStackref))
    );
  }
  if (env?.type === "lambda") {
    return env.captures.every((c) => isPlainValue(lr, c));
  }
  return true;
}

// A call of an already lowered callee: a function (`->`, or a named one) or a
// callable (`=>`). Whether the callee takes a context is a fact of its
// function type (Lowered.FunctionDatatypeDef.externC); a callable is always
// Haze code (a lambda's or a bound method's trampoline). `context` yields
// the `hzstd_context_t *` to hand a Haze callee and is not evaluated for a C
// one. `lowerArguments` lowers the call's own arguments, after the callee.
function lowerCallOf(
  lr: Lowered.Module,
  calledExpr: Lowered.Expression,
  calledExprId: Lowered.ExprId,
  lowerArguments: () => Lowered.ExprId[],
  type: Lowered.TypeUseId,
  flattened: Lowered.StatementId[],
  context: () => Lowered.ExprId
): [Lowered.Expression, Lowered.ExprId] {
  const calledExprType = lr.typeUseNodes.get(
    Lowered.resolveAlias(lr, calledExpr.type)
  );
  const calledExprTypeDef = lr.typeDefNodes.get(calledExprType.type);
  assert(
    calledExprTypeDef.variant === Lowered.ENode.FunctionDatatype ||
      calledExprTypeDef.variant === Lowered.ENode.CallableDatatype
  );
  const contextFor = (functionType: Lowered.TypeDefId) => {
    const def = lr.typeDefNodes.get(functionType);
    assert(def.variant === Lowered.ENode.FunctionDatatype);
    return def.externC ? null : context();
  };

  if (calledExprTypeDef.variant === Lowered.ENode.CallableDatatype) {
    if (
      calledExpr.variant === Lowered.ENode.CallableExpr &&
      calledExpr.envValue?.type === "method" &&
      ENABLE_IMMEDIATE_CALLABLE_CALL_OPTIMIZATION
    ) {
      // A method is immediately called -> Optimize callable object away
      // As optimization, switch back from the trampoline function to the native function
      const trampolineFunction = lr.functionNodes.get(calledExpr.function);
      assert(trampolineFunction.isClosureTrampolineFor);
      const nativeFunction = lr.functionNodes.get(
        trampolineFunction.isClosureTrampolineFor
      );

      // calledExpr.envValue.thisExpr may have been wrapped in an
      // AddressOfExpr so it fits into a single env-block pointer slot
      // (see the "method" envValue construction below). The native
      // function's own 'this' parameter is forced non-inline, which only
      // actually yields a pointer in C for struct/array receivers; for
      // struct-backed primitive receivers (e.g. 'str') it stays by-value,
      // so unwrap back to the original by-value expression in that case.
      let nativeThisExpr = calledExpr.envValue.thisExpr;
      if (nativeFunction.envType?.type === "method") {
        const nativeThisParamIsPointer = lr.typeUseNodes.get(
          Lowered.resolveAlias(lr, nativeFunction.envType.thisExprType)
        ).pointer;
        if (!nativeThisParamIsPointer) {
          const envThisExpr = lr.exprNodes.get(calledExpr.envValue.thisExpr);
          if (envThisExpr.variant === Lowered.ENode.AddressOfExpr) {
            nativeThisExpr = envThisExpr.expr;
          }
        }
      }

      return Lowered.addExpr<Lowered.ExprCallExpr>(lr, {
        variant: Lowered.ENode.ExprCallExpr,
        expr: Lowered.addExpr(lr, {
          variant: Lowered.ENode.SymbolValueExpr,
          name: nativeFunction.name,
          type: calledExpr.type,
        })[1],
        context: contextFor(nativeFunction.type),
        arguments: [nativeThisExpr, ...lowerArguments()],
        type: type,
      });
    }
    // The callable is from a variable with unknown origin or a real lambda -> Actually call the callable properly
    const callableTmp = storeInTempVarAndGetIfRequired(
      lr,
      calledExpr.type,
      calledExprId,
      null,
      flattened
    )[1];
    if (calledExprType.stackref) {
      // Stackref callable {fn, env: hzstd_stackref_t}: check the witness,
      // then call fn(ctx, env.ptr, args). The method body / lambda never
      // knows it was reached through a stackref (§12.4). `fn` is stored as
      // `void *`; it is cast back to exactly the function type it was made
      // from, context parameter included.
      const fnPtrType = makeLowerTypeUse(
        lr,
        calledExprTypeDef.functionType,
        false
      )[1];
      return Lowered.addExpr<Lowered.ExprCallExpr>(lr, {
        variant: Lowered.ENode.ExprCallExpr,
        expr: Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExplicitCastExpr,
          expr: Lowered.addExpr(lr, {
            variant: Lowered.ENode.MemberAccessExpr,
            memberName: "fn",
            requiresDeref: false,
            type: lowerTypeUse(lr, lr.sr.b.cptrType()),
            expr: callableTmp,
          })[1],
          type: fnPtrType,
          integerNarrowingRange: null,
        })[1],
        context: contextFor(calledExprTypeDef.functionType),
        arguments: [
          Lowered.addExpr(lr, {
            variant: Lowered.ENode.StackrefDerefExpr,
            expr: Lowered.addExpr(lr, {
              variant: Lowered.ENode.MemberAccessExpr,
              expr: callableTmp,
              requiresDeref: false,
              memberName: "env",
              type: lowerTypeUse(lr, lr.sr.b.cptrType()),
            })[1],
            type: lowerTypeUse(lr, lr.sr.b.cptrType()),
          })[1],
          ...lowerArguments(),
        ],
        type: type,
      });
    }
    return Lowered.addExpr<Lowered.ExprCallExpr>(lr, {
      variant: Lowered.ENode.ExprCallExpr,
      expr: Lowered.addExpr(lr, {
        variant: Lowered.ENode.MemberAccessExpr,
        memberName: "fn",
        requiresDeref: false,
        type: calledExpr.type,
        expr: callableTmp,
      })[1],
      context: contextFor(calledExprTypeDef.functionType),
      arguments: [
        Lowered.addExpr(lr, {
          variant: Lowered.ENode.MemberAccessExpr,
          expr: callableTmp,
          requiresDeref: false,
          memberName: "env",
          type: lowerTypeUse(lr, lr.sr.b.cptrType()),
        })[1],
        ...lowerArguments(),
      ],
      type: type,
    });
  }
  // A named function or a `->` function value: Haze or `extern C` by its type.
  return Lowered.addExpr<Lowered.ExprCallExpr>(lr, {
    variant: Lowered.ENode.ExprCallExpr,
    expr: calledExprId,
    context: contextFor(calledExprType.type),
    arguments: lowerArguments(),
    type: type,
  });
}

export function lowerExpr(
  lr: Lowered.Module,
  exprId: Semantic.ExprId,
  flattened: Lowered.StatementId[],
  instanceInfo: InstanceInfo,
  args?: {
    noLambdaHoisting?: boolean;
  }
): [Lowered.Expression, Lowered.ExprId] {
  const expr = lr.sr.exprNodes.get(exprId);

  const substituted = lr.atomicElementSubstitutions.get(exprId);
  if (substituted !== undefined) {
    return [lr.exprNodes.get(substituted), substituted];
  }
  if (
    (expr.variant === Semantic.ENode.ExprAssignmentExpr ||
      expr.variant === Semantic.ENode.AtomicOpExpr ||
      expr.variant === Semantic.ENode.PreIncrExpr ||
      expr.variant === Semantic.ENode.PostIncrExpr) &&
    !lr.atomicElementWrites.has(exprId)
  ) {
    const target =
      expr.variant === Semantic.ENode.ExprAssignmentExpr ||
      expr.variant === Semantic.ENode.AtomicOpExpr
        ? expr.target
        : expr.expr;
    let values: Semantic.ExprId[] = [];
    if (expr.variant === Semantic.ENode.ExprAssignmentExpr) {
      values = [expr.value];
    } else if (expr.variant === Semantic.ENode.AtomicOpExpr) {
      values = expr.args;
    }
    const atomic = lowerAtomicArrayElementWrite(
      lr,
      exprId,
      target,
      values,
      instanceInfo
    );
    if (atomic !== null) {
      return atomic;
    }
  }

  switch (expr.variant) {
    case Semantic.ENode.ExprCallExpr: {
      const [calledExpr, calledExprId] = lowerExpr(
        lr,
        expr.calledExpr,
        flattened,
        instanceInfo
      );
      return lowerCallOf(
        lr,
        calledExpr,
        calledExprId,
        () =>
          expr.arguments.map(
            (a) => lowerExpr(lr, a, flattened, instanceInfo)[1]
          ),
        lowerTypeUse(lr, expr.type),
        flattened,
        // A Haze callee runs under the caller's own context (C209, C404).
        () => currentContextPointer(lr, "A call of a Haze function", expr.sourceloc)
      );
    }

    case Semantic.ENode.BinaryExpr: {
      const typeId = lowerTypeUse(lr, expr.type);
      const type = lr.typeUseNodes.get(typeId);

      // Through any alias: an operand narrowed out of an alias-spelled
      // union (`rx.UnwrapReactive<str> | none`) is typed by the alias, and
      // is every bit as much a str as one spelled plainly.
      const leftExpr = lr.sr.exprNodes.get(expr.left);
      const leftType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(leftExpr.type)).type
      );
      const rightExpr = lr.sr.exprNodes.get(expr.right);
      const rightType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(rightExpr.type)).type
      );

      // A string literal type ("Line") is a str in C as well.
      const isStr = (t: Semantic.TypeDef) =>
        (t.variant === Semantic.ENode.PrimitiveDatatype &&
          t.primitive === EPrimitive.str) ||
        (t.variant === Semantic.ENode.LiteralDatatype &&
          t.literalValue.type === EPrimitive.str);
      if (isStr(leftType) || isStr(rightType)) {
        assert(isStr(leftType) && isStr(rightType));
        if (
          expr.operation === EBinaryOperation.Equal ||
          expr.operation === EBinaryOperation.NotEqual
        ) {
          return makeIntrinsicCall(
            lr,
            expr.operation === EBinaryOperation.Equal
              ? "hzstd_strings_equal"
              : "!hzstd_strings_equal",
            [
              lowerExpr(lr, expr.left, flattened, instanceInfo)[1],
              lowerExpr(lr, expr.right, flattened, instanceInfo)[1],
            ],
            lowerTypeUse(lr, lr.sr.b.boolType())
          );
        }
        assert(false, "not implemented");
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BinaryExpr,
        left: lowerExpr(lr, expr.left, flattened, instanceInfo)[1],
        right: lowerExpr(lr, expr.right, flattened, instanceInfo)[1],
        operation: expr.operation,
        type: typeId,
        plainResultType: type.type,
      });
    }

    case Semantic.ENode.UnaryExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnaryExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        operation: expr.operation,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.SymbolValueExpr: {
      const symbol = lr.sr.symbolNodes.get(expr.symbol);
      assert(
        symbol.variant === Semantic.ENode.VariableSymbol ||
          symbol.variant === Semantic.ENode.FunctionSymbol
      );

      if (symbol.variant === Semantic.ENode.VariableSymbol) {
        assert(symbol.type);

        if (symbol.variableContext === EVariableContext.ContextReference) {
          // `context` (Axiom C392, C473): the settings of the function's own
          // hidden context, an lvalue `(*__hz_ctx).settings` over its
          // `__hz_ctx` parameter. Reading copies the settings, assigning
          // writes only them (C474, C567); the runtime data next to them is
          // never named. Every function and lambda has its own context, so it
          // is never a capture.
          return Lowered.addExpr(lr, {
            variant: Lowered.ENode.MemberAccessExpr,
            memberName: "settings",
            requiresDeref: false,
            type: lowerTypeUse(lr, symbol.type),
            expr: Lowered.addExpr(lr, {
              variant: Lowered.ENode.DereferenceExpr,
              expr: currentContextPointer(lr, "'context'", expr.sourceloc),
              type: contextTypes(lr).value,
            })[1],
          });
        }

        const globalVariableStatementId = [
          ...lr.sr.elaboratedGlobalVariableDefinitionSymbols,
        ].find((d) => {
          const symbol = lr.sr.symbolNodes.get(d);
          assert(
            symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
          );
          return symbol.variableSymbol === expr.symbol;
        });

        const name = symbol.name;

        const prettyName = name;
        let mangledName = name;
        let wasMangled = false;
        if (globalVariableStatementId) {
          const globalVariableStatement = lr.sr.symbolNodes.get(
            globalVariableStatementId
          );
          assert(
            globalVariableStatement.variant ===
              Semantic.ENode.GlobalVariableDefinitionSymbol
          );
          const mangled = Semantic.mangleSymbol(lr.sr, expr.symbol);
          mangledName = mangled.name;
          wasMangled = mangled.wasMangled;
        }

        if (globalVariableStatementId) {
          const definition = lr.sr.symbolNodes.get(globalVariableStatementId);
          assert(
            definition.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
          );
          const storage = blockStorageOf(definition, symbol);
          if (storage !== null) {
            // A field of this module's block in the running task or thread:
            // reached through the context, so it exists only inside a
            // function. User code can reach this (a global's initializer, a
            // struct default one uses), so it is a diagnostic, not
            // requireContext's internal error. One code per kind of storage
            // (docs/async-decisions.md S5-I5).
            if (!lr.currentFunction) {
              if (storage === "task") {
                throw new CompilerError(
                  `The task-local variable '${name}' exists once per task, and code outside a function runs in no task`,
                  expr.sourceloc,
                  HazeErrorCode.TaskLocalOutsideFunction
                );
              }
              throw new CompilerError(
                `The variable '${name}' exists once per thread, and code outside a function runs on no thread`,
                expr.sourceloc,
                HazeErrorCode.ThreadGlobalOutsideFunction
              );
            }
            return Lowered.addExpr(lr, {
              variant: Lowered.ENode.SymbolValueExpr,
              name: {
                prettyName: prettyName,
                mangledName: mangledName,
                wasMangled: wasMangled,
              },
              type: lowerTypeUse(lr, symbol.type),
              storage: storage,
            });
          }
        }

        const captureOverride = lr.currentFunctionCaptureTypeMap.get(
          expr.symbol
        );
        if (captureOverride) {
          // A by-value capture is a `T *name` parameter of the lambda: read it
          // through the pointer. (A nested closure capturing it again reads the
          // value the same way, then copies it into its own env.)
          const effectiveName = captureOverride.suppressHoisting
            ? symbol.name
            : "*" + symbol.name;
          return Lowered.addExpr(lr, {
            variant: Lowered.ENode.SymbolValueExpr,
            name: {
              prettyName: effectiveName,
              mangledName: effectiveName,
              wasMangled: false,
            },
            type: captureOverride.loweredType,
          });
        }
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.SymbolValueExpr,
          name: {
            prettyName: prettyName,
            mangledName: mangledName,
            wasMangled: wasMangled,
          },
          type: lowerTypeUse(lr, symbol.type),
        });
      }
      lowerSymbol(lr, expr.symbol);
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.SymbolValueExpr,
        name: Semantic.makeNameSetSymbol(lr.sr, expr.symbol),
        type: makeLowerTypeUse(lr, lowerTypeDef(lr, symbol.type), false)[1],
      });
    }

    case Semantic.ENode.AddressOfExpr: {
      const [loweredOperand, loweredOperandId] = lowerExpr(
        lr,
        expr.expr,
        flattened,
        instanceInfo
      );
      // A refinement-checked union unwrap (e.g. `bytes` in a method call
      // like `w.lastContent.getAt(i)` where lastContent is a union field
      // narrowed to its Bytes variant) evaluates to a plain value, not an
      // addressable lvalue -- see its codegen in CodeGenerator.ts for why
      // (a real stack-use-after-scope, confirmed by AddressSanitizer, used
      // to lurk here otherwise). Storing it in a genuine statement-scoped
      // temp var here, only for this specific "someone actually needs its
      // address" case, gives AddressOfExpr something safe to point at
      // without needing general statement flattening (not yet implemented
      // in this compiler) for the common, address-not-needed case.
      const addressableOperandId =
        loweredOperand.variant === Lowered.ENode.UnionToValueCastExpr &&
        loweredOperand.needsRefinementAssertion
          ? storeInTempVarAndGetIfRequired(
              lr,
              loweredOperand.type,
              loweredOperandId,
              null,
              flattened
            )[1]
          : loweredOperandId;
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.AddressOfExpr,
        expr: addressableOperandId,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.DereferenceExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.DereferenceExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.ExplicitCastExpr: {
      const [loweredExpr, loweredExprId] = lowerExpr(
        lr,
        expr.expr,
        flattened,
        instanceInfo
      );
      const targetTypeId = lowerTypeUse(lr, expr.type);
      const exprType = lr.typeUseNodes.get(loweredExpr.type);
      const exprTypeDef = lr.typeDefNodes.get(exprType.type);
      const targetType = lr.typeUseNodes.get(targetTypeId);
      const targetTypeDef = lr.typeDefNodes.get(targetType.type);

      if (loweredExpr.type === targetTypeId) {
        return [lr.exprNodes.get(loweredExprId), loweredExprId];
      }

      // Do not cast if the cast doesn't actually do anything in the generated C, because
      // doing it would cause the left side of assignments to be casted to the same time
      // (because multiple haze types map to the same C type), and the C compiler rejects it.
      if (
        targetTypeDef === exprTypeDef &&
        // ref -> stackref changes the C representation; never elide it
        targetType.stackref === exprType.stackref
      ) {
        const fromIsConst = exprType.mutability === EDatatypeMutability.Const;
        const toIsConst = targetType.mutability === EDatatypeMutability.Const;
        if (fromIsConst === toIsConst) {
          return [lr.exprNodes.get(loweredExprId), loweredExprId];
        }
      }

      if (
        exprTypeDef.variant === Lowered.ENode.StructDatatype &&
        targetTypeDef.variant === Lowered.ENode.PointerDatatype &&
        loweredExpr.type === targetTypeDef.referee
      ) {
        // Auto-referencing a struct value to pass it as a pointer receiver
        // (e.g. a method call on a union-narrowed field). Same concern as
        // Semantic.ENode.AddressOfExpr above: a refinement-checked union
        // unwrap evaluates to a plain value, not an addressable lvalue, so
        // it needs hoisting into a real temp var before its address can be
        // taken safely -- see that case for the full rationale.
        const addressableExprId =
          loweredExpr.variant === Lowered.ENode.UnionToValueCastExpr &&
          loweredExpr.needsRefinementAssertion
            ? storeInTempVarAndGetIfRequired(
                lr,
                loweredExpr.type,
                loweredExprId,
                null,
                flattened
              )[1]
            : loweredExprId;
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.AddressOfExpr,
          expr: addressableExprId,
          type: targetTypeId,
        });
      }

      if (
        exprTypeDef.variant === Lowered.ENode.PointerDatatype &&
        targetTypeDef.variant === Lowered.ENode.StructDatatype &&
        exprTypeDef.referee === targetTypeId
      ) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.DereferenceExpr,
          expr: loweredExprId,
          type: targetTypeId,
        });
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.ExplicitCastExpr,
        expr: loweredExprId,
        type: targetTypeId,
        integerNarrowingRange: expr.integerNarrowingRange,
      });
    }

    case Semantic.ENode.MemberAccessExpr: {
      const accessedExpr = lr.sr.exprNodes.get(expr.expr);
      const accessedExprTypeUse = lr.sr.typeUseNodes.get(
        lr.sr.e.resolveAlias(accessedExpr.type)
      );
      const accessedExprTypeDef = lr.sr.typeDefNodes.get(
        accessedExprTypeUse.type
      );

      let structTypeDef = accessedExprTypeDef;
      let isInline = accessedExprTypeUse.storage === EStorageClass.Value;
      let isDeepAccess = false;
      if (accessedExprTypeDef.variant === Semantic.ENode.DeepDatatype) {
        const clonedTypeUse = lr.sr.typeUseNodes.get(
          lr.sr.e.resolveAlias(accessedExprTypeDef.clonedType)
        );
        const clonedTypeDef = lr.sr.typeDefNodes.get(clonedTypeUse.type);
        if (clonedTypeDef.variant === Semantic.ENode.StructDatatype) {
          structTypeDef = clonedTypeDef;
          // lowerTypeUse never adds C pointer indirection for DeepDatatype (only for
          // StructDatatype/DynamicArrayDatatype), so member access never uses '->'.
          isDeepAccess = true;
        }
      }

      // An atomic array's length is read under its lock (S5-9).
      if (
        accessedExprTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
        accessedExprTypeDef.atomic
      ) {
        assert(expr.memberName === "length");
        return makeIntrinsicCall(
          lr,
          "hzstd_atomic_array_length",
          [
            currentContextPointer(
              lr,
              "Reading the length of an atomic array",
              expr.sourceloc
            ),
            lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
          ],
          lowerTypeUse(lr, expr.type)
        );
      }

      // A deep reactive array's length is a tracked read (CodeGenerator emits
      // HZSTD_REACTIVE_ARRAY_LENGTH with the context): it registers with the
      // running task's computed.
      if (accessedExprTypeDef.variant === Semantic.ENode.ReactiveDatatype) {
        requireContext(lr, "Reading a reactive array's length", expr.sourceloc);
      }

      let objectExprId = lowerExpr(lr, expr.expr, flattened, instanceInfo)[1];
      // A tuple is always a value (makeTupleDatatypeAvailable).
      let requiresDeref = isDeepAccess
        ? false
        : !(
            (structTypeDef.variant === Semantic.ENode.StructDatatype ||
              structTypeDef.variant === Semantic.ENode.TupleDatatype) &&
            isInline
          );
      if (
        structTypeDef.variant === Semantic.ENode.StructDatatype &&
        accessedExprTypeUse.storage === EStorageClass.Stackref
      ) {
        // Every read through a stackref goes through the checked deref.
        objectExprId = makeStackrefDeref(
          lr,
          objectExprId,
          accessedExprTypeUse.type
        );
        requiresDeref = true;
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.MemberAccessExpr,
        expr: objectExprId,
        requiresDeref: requiresDeref,
        memberName: expr.memberName,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.LiteralExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.LiteralExpr,
        literal: expr.literal,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.StructLiteralExpr: {
      const structType = lowerTypeUse(lr, expr.type);
      const semanticTypeUse = lr.sr.typeUseNodes.get(expr.type);

      const structTypeUse = lr.typeUseNodes.get(structType);
      if (structTypeUse.pointer) {
        const [_, structExprId] = Lowered.addExpr(lr, {
          variant: Lowered.ENode.StructLiteralExpr,
          type: makeLowerTypeUse(
            lr,
            lowerTypeDef(lr, semanticTypeUse.type),
            true
          )[1],
          memberAssigns: expr.assign.map((a) => ({
            name: a.name,
            value: lowerExpr(lr, a.value, flattened, instanceInfo)[1],
          })),
        });

        let allocatorExprId: Lowered.ExprId;
        if (expr.allocator) {
          allocatorExprId = lowerExpr(
            lr,
            expr.allocator,
            flattened,
            instanceInfo
          )[1];
        } else {
          allocatorExprId = makeIntrinsicCall(
            lr,
            "hzstd_make_heap_allocator",
            [],
            lowerTypeUse(
              lr,
              makeTypeUse(
                lr.sr,
                lr.sr.e.elaborateBuiltinSymbolByName("hzstd_allocator_t"),
                EDatatypeMutability.Default,
                EStorageClass.Value,
                expr.sourceloc
              )[1]
            )
          )[1];
        }

        const structTypeExprId = Lowered.addExpr(lr, {
          variant: Lowered.ENode.DatatypeAsValueExpr,
          type: makeLowerTypeUse(lr, structTypeUse.type, false)[1],
        })[1];

        const dataTypeExprId = makeAllocationDataTypeLiteral(
          lr,
          `struct ${Semantic.serializeTypeUse(lr.sr, expr.type)}`,
          expr.sourceloc
        );

        const [result, resultId] = makeIntrinsicCall(
          lr,
          "HZSTD_ALLOC_STRUCT",
          [allocatorExprId, structTypeExprId, structExprId, dataTypeExprId],
          structType
        );

        return [result, resultId];
      }
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.StructLiteralExpr,
        type: structType,
        memberAssigns: expr.assign.map((a) => ({
          name: a.name,
          value: lowerExpr(lr, a.value, flattened, instanceInfo)[1],
        })),
      });
    }

    // case Semantic.ENode.PreIncrExpr: {
    //   const [e, eId] = lowerExpr(lr, expr.expr, flattened, instanceInfo);

    //   const statements: Lowered.StatementId[] = [];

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
    //       emittedExpr: eId,
    //     })[1],
    //     sourceloc: expr.sourceloc,
    //     type: lowerTypeUse(lr, expr.type),
    //   });
    // }

    case Semantic.ENode.ArrayLiteralExpr: {
      const typeUse = lr.sr.typeUseNodes.get(expr.type);
      const typeDef = lr.sr.typeDefNodes.get(typeUse.type);
      if (typeDef.variant === Semantic.ENode.FixedArrayDatatype) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ArrayLiteralExpr,
          values: expr.elements.map(
            (v) => lowerExpr(lr, v, flattened, instanceInfo)[1]
          ),
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (typeDef.variant === Semantic.ENode.DynamicArrayDatatype) {
        const elements = expr.elements.map(
          (v) => lowerExpr(lr, v, flattened, instanceInfo)[1]
        );
        const rawType = lr.sr.typeUseNodes.get(expr.type).type;
        const arrayType = lowerTypeUse(
          lr,
          makeTypeUse(
            lr.sr,
            rawType,
            EDatatypeMutability.Default,
            EStorageClass.Value,
            expr.sourceloc
          )[1]
        );
        const elementType = lowerTypeUse(lr, typeDef.datatype);

        const returns = false;
        if (expr.inFunction) {
          const funcsym = lr.sr.symbolNodes.get(expr.inFunction);
          assert(funcsym.variant === Semantic.ENode.FunctionSymbol);
          if (
            expr.instanceIds.some((id) => funcsym.returnsInstanceIds.has(id))
          ) {
            // returns = true;
          }
        }

        let allocatorId: Lowered.ExprId;
        if (expr.allocator) {
          allocatorId = lowerExpr(
            lr,
            expr.allocator,
            flattened,
            instanceInfo
          )[1];
        } else {
          allocatorId = makeIntrinsicCall(
            lr,
            "hzstd_make_heap_allocator",
            [],
            lowerTypeUse(
              lr,
              makeTypeUse(
                lr.sr,
                lr.sr.e.elaborateBuiltinSymbolByName("hzstd_allocator_t"),
                EDatatypeMutability.Default,
                EStorageClass.Value,
                expr.sourceloc
              )[1]
            )
          )[1];
        }

        const lengthExpr = lowerExpr(
          lr,
          lr.sr.b.literal(BigInt(elements.length), expr.sourceloc)[1],
          flattened,
          instanceInfo
        );

        const arrayDataTypeExprId = makeAllocationDataTypeLiteral(
          lr,
          `[](${Semantic.serializeTypeUse(lr.sr, typeDef.datatype)})`,
          expr.sourceloc
        );

        const statements: Lowered.StatementId[] = [];
        const tempVar = storeInTempVarAndGet(
          lr,
          arrayType,
          makeIntrinsicCall(
            lr,
            "HZSTD_DYNAMIC_ARRAY_CREATE",
            [
              allocatorId,
              Lowered.addExpr(lr, {
                variant: Lowered.ENode.DatatypeAsValueExpr,
                type: elementType,
              })[1],
              lengthExpr[1],
              arrayDataTypeExprId,
            ],
            arrayType
          )[1],
          expr.sourceloc,
          statements
        );

        const voidType = lowerTypeUse(lr, lr.sr.b.voidType());
        for (const element of elements) {
          const variable = storeInTempVarAndGet(
            lr,
            elementType,
            element,
            expr.sourceloc,
            statements
          )[1];
          const call = makeIntrinsicCall(
            lr,
            "HZSTD_DYNAMIC_ARRAY_PUSH",
            [tempVar[1], variable],
            voidType
          )[1];
          statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.ExprStatement,
              expr: call,
              sourceloc: expr.sourceloc,
            })[1]
          );
        }

        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.BlockScopeExpr,
          block: Lowered.addBlockScope(lr, {
            definesVariables: true,
            statements: statements,
            emittedExpr: tempVar[1],
          })[1],
          sourceloc: expr.sourceloc,
          type: arrayType,
        });
      }
      assert(false);
      throw new Error();
    }

    case Semantic.ENode.StringSubscriptExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.StringSubscriptExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        index: lowerExpr(lr, expr.index, flattened, instanceInfo)[1],
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.ArraySubscriptExpr: {
      assert(expr.indices.length === 1);
      // An element of an atomic array is read as a copy, under its lock
      // (S5-9). A write into one never gets here: see
      // lowerAtomicArrayElementWrite.
      if (isAtomicArray(lr, expr.expr)) {
        return makeIntrinsicCall(
          lr,
          "HZSTD_ATOMIC_ARRAY_GET",
          [
            currentContextPointer(
              lr,
              "Reading an element of an atomic array",
              expr.sourceloc
            ),
            lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
            Lowered.addExpr(lr, {
              variant: Lowered.ENode.DatatypeAsValueExpr,
              type: lowerTypeUse(lr, expr.type),
            })[1],
            lowerExpr(lr, expr.indices[0], flattened, instanceInfo)[1],
          ],
          lowerTypeUse(lr, expr.type)
        );
      }
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.ArraySubscriptExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        index: lowerExpr(lr, expr.indices[0], flattened, instanceInfo)[1],
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.ArraySliceExpr: {
      assert(expr.indices.length === 1);
      const arrayId = lowerExpr(lr, expr.expr, flattened, instanceInfo)[1];
      const semanticArray = lr.sr.exprNodes.get(expr.expr);
      const arrayType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(semanticArray.type).type
      );
      assert(arrayType.variant === Semantic.ENode.FixedArrayDatatype);

      const startIndex = expr.indices[0].start
        ? lowerExpr(lr, expr.indices[0].start, flattened, instanceInfo)[1]
        : Lowered.addExpr(lr, {
            variant: Lowered.ENode.LiteralExpr,
            literal: {
              type: EPrimitive.usize,
              unit: null,
              value: 0n,
            },
            type: lowerTypeUse(
              lr,
              makePrimitiveAvailable(
                lr.sr,
                EPrimitive.usize,
                EDatatypeMutability.Const,
                expr.sourceloc
              )
            ),
          })[1];
      const endIndex = expr.indices[0].end
        ? lowerExpr(lr, expr.indices[0].end, flattened, instanceInfo)[1]
        : Lowered.addExpr(lr, {
            variant: Lowered.ENode.LiteralExpr,
            literal: {
              type: EPrimitive.usize,
              unit: null,
              value: BigInt(arrayType.length),
            },
            type: lowerTypeUse(
              lr,
              makePrimitiveAvailable(
                lr.sr,
                EPrimitive.usize,
                EDatatypeMutability.Const,
                expr.sourceloc
              )
            ),
          })[1];

      let sliceExprId = arrayId;
      const array = lr.exprNodes.get(arrayId);
      if (array.variant === Lowered.ENode.ArrayLiteralExpr) {
        sliceExprId = storeInTempVarAndGet(
          lr,
          array.type,
          arrayId,
          expr.sourceloc,
          flattened
        )[1];
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.ArraySliceExpr,
        expr: sliceExprId,
        start: startIndex,
        end: endIndex,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.CallableExpr: {
      lowerSymbol(lr, expr.functionSymbol);

      let envType: Lowered.EnvBlockType = null;
      let envValue: Lowered.EnvBlockValue = null;

      if (expr.envValue?.type === "method") {
        const thisExpr = lr.sr.exprNodes.get(expr.envValue.thisExpr);

        let loweredThisExpression = lowerExpr(
          lr,
          expr.envValue.thisExpr,
          flattened,
          instanceInfo
        )[1];
        const structPointerType = lowerTypeUse(lr, thisExpr.type);
        let tempId = loweredThisExpression;
        // thisExpr.isTemporary reflects the *semantic* analysis, computed
        // before lowering ever runs -- it doesn't know that a refinement-
        // checked union unwrap (e.g. calling a method through a union field
        // narrowed to one variant) now lowers to a plain rvalue (see
        // UnionToValueCastExpr's codegen), not an addressable lvalue like it
        // used to. Widening the check here catches that case too, so its
        // receiver still gets hoisted into a real temp var before
        // AddressOfExpr takes its address below.
        // The same applies to a member (of a member ...) of such an unwrap:
        // `narrowed.b.method()` is a member of an rvalue and is an rvalue
        // itself, so walk down the member-access chain to its root.
        let loweredThisRoot = lr.exprNodes.get(loweredThisExpression);
        while (
          loweredThisRoot.variant === Lowered.ENode.MemberAccessExpr &&
          !loweredThisRoot.requiresDeref
        ) {
          loweredThisRoot = lr.exprNodes.get(loweredThisRoot.expr);
        }
        // An element of an atomic array is read as a copy, which is an
        // rvalue as well (HZSTD_ATOMIC_ARRAY_GET, S5-9): `arr[i].method()`
        // and an `operator as` on it need the copy in a temp to point at.
        const thisNeedsHoisting =
          thisExpr.isTemporary ||
          (loweredThisRoot.variant === Lowered.ENode.UnionToValueCastExpr &&
            loweredThisRoot.needsRefinementAssertion) ||
          isAtomicArrayElementRead(lr, loweredThisRoot);
        if (thisNeedsHoisting) {
          tempId = storeInTempVarAndGet(
            lr,
            lowerTypeUse(lr, thisExpr.type),
            loweredThisExpression,
            expr.sourceloc,
            flattened
          )[1];
        }

        const receiverResolved = lr.typeUseNodes.get(
          Lowered.resolveAlias(lr, structPointerType)
        );
        // An alias use may add the storage class on top of its target
        // (`stackref StringWriter`): the unresolved use carries it.
        const receiverUnresolved = lr.typeUseNodes.get(structPointerType);
        const receiverLowered = {
          stackref: receiverUnresolved.stackref || receiverResolved.stackref,
          pointer: receiverUnresolved.pointer || receiverResolved.pointer,
        };
        const calledFunctionSymbol = lr.sr.symbolNodes.get(expr.functionSymbol);
        assert(calledFunctionSymbol.variant === Semantic.ENode.FunctionSymbol);
        const methodWantsStackref =
          calledFunctionSymbol.methodReceiverStorage === EStorageClass.Stackref;
        let thisStackref: Lowered.ExprId | null = null;
        if (receiverLowered.stackref) {
          // Stackref receiver.
          if (methodWantsStackref) {
            loweredThisExpression = tempId;
          } else {
            // Plain method: it takes the hidden pointer, checked once here.
            const receiverSemanticUse = lr.sr.typeUseNodes.get(
              lr.sr.e.resolveAlias(thisExpr.type)
            );
            loweredThisExpression = makeStackrefDeref(
              lr,
              tempId,
              receiverSemanticUse.type
            );
            thisStackref = tempId;
          }
        } else if (receiverLowered.pointer) {
          if (methodWantsStackref) {
            // ref -> stackref (immortal) for a `stackref fn`
            loweredThisExpression = Lowered.addExpr(lr, {
              variant: Lowered.ENode.ExplicitCastExpr,
              expr: tempId,
              type: lowerTypeUse(
                lr,
                expr.envType!.type === "method"
                  ? expr.envType!.thisExprType
                  : thisExpr.type
              ),
              integerNarrowingRange: null,
            })[1];
          } else {
            loweredThisExpression = tempId;
          }
        } else {
          // Value receiver: a method may only be called on it immediately;
          // the hidden pointer is the address of the value (§12.2).
          if (!expr.immediatelyCalled && !methodWantsStackref) {
            const recvDef = lr.sr.typeDefNodes.get(
              lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(thisExpr.type)).type
            );
            if (recvDef.variant === Semantic.ENode.StructDatatype) {
              throw new CompilerError(
                `A method cannot be bound on a value receiver: the closure would keep a pointer to a value that may not outlive it. Declare the receiver with 'let stackref' (or use a 'ref') and bind the method on that.`,
                expr.sourceloc,
                HazeErrorCode.BoundMethodOnValueReceiver
              );
            }
          }
          loweredThisExpression = Lowered.addExpr(lr, {
            variant: Lowered.ENode.AddressOfExpr,
            expr: tempId,
            type: structPointerType,
          })[1];
        }
        envType = {
          type: "method",
          thisExprType: lowerTypeUse(
            lr,
            expr.envType?.type === "method"
              ? expr.envType.thisExprType
              : thisExpr.type
          ),
        };
        envValue = {
          type: "method",
          thisExpr: loweredThisExpression,
          thisStackref: thisStackref,
        };
      } else if (expr.envValue?.type === "lambda") {
        assert(expr.envType?.type === "lambda");
        // `this` of a plain method on a value struct is a raw pointer the
        // caller lends for the duration of the call, with no witness
        // (R&D/Storage Classes and References.md §12.2). A closure may keep it
        // only if the closure provably runs inside that call: its env lives on
        // the stack for a non-retaining parameter, it is built in place by
        // `let stackref` (and so checked against this frame), or it is invoked
        // on the spot. Anything else could read the receiver after it is gone
        // (I1). Checked here, on the final tree, so that lambdas elaborated
        // speculatively during overload resolution cannot leave stale state.
        if (!expr.stackEnv && !expr.builtInPlace && !expr.immediatelyCalled) {
          for (const c of expr.envValue.captures) {
            const captured = lr.sr.symbolNodes.get(c.variable);
            if (
              captured.variant === Semantic.ENode.VariableSymbol &&
              captured.uncheckedReceiver
            ) {
              throw new CompilerError(
                `This closure captures 'this' and can outlive the call, but 'this' in a plain method of a value struct is only lent for the duration of the call: the closure could run after the receiver is gone. Declare the method 'stackref fn' (or 'mut stackref fn') so the closure holds a checked reference that panics instead. Alternatively capture a copy ('let copy = this;'), build the closure in place with 'let stackref', or pass it straight to an 'immediate' parameter.`,
                expr.sourceloc,
                HazeErrorCode.ThisCapturedByEscapingClosure
              );
            }
          }
        }
        envType = {
          type: "lambda",
          captures: expr.envType.captures.map((c) => ({
            name: c.name,
            type: lowerTypeUse(lr, c.type),
            byValue: c.byValue,
          })),
        };
        envValue = {
          type: "lambda",
          captures: expr.envValue.captures.map(
            (c) => lowerExpr(lr, c.value, flattened, instanceInfo)[1]
          ),
        };
      }

      const functionSymbol = lr.sr.symbolNodes.get(expr.functionSymbol);
      assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);

      const loweredFuncId = lowerSymbol(lr, expr.functionSymbol);
      assert(loweredFuncId);

      let callableFunc = loweredFuncId;

      if (expr.envValue != null) {
        const loweredFunc = lr.functionNodes.get(loweredFuncId);
        assert(loweredFunc.variant === Lowered.ENode.FunctionSymbol);
        assert(loweredFunc.closureTrampoline);
        callableFunc = loweredFunc.closureTrampoline;
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.CallableExpr,
        function: callableFunc,
        envType: envType,
        envValue: envValue,
        stackEnv: expr.stackEnv === true,
        sourceloc: expr.sourceloc,
        type: lowerTypeUse(lr, expr.type),
        functionType: makeLowerTypeUse(
          lr,
          lowerTypeDef(lr, functionSymbol.type),
          false
        )[1],
      });
    }

    case Semantic.ENode.ExprAssignmentExpr: {
      const loweredTarget = lowerExpr(
        lr,
        expr.target,
        flattened,
        instanceInfo
      )[1];
      const loweredValue = lowerExpr(
        lr,
        expr.value,
        flattened,
        instanceInfo
      )[1];
      // A compound assignment of an atomic place is one read-modify-write
      // (S5-6), not a load and a store.
      const atomicOperation = COMPOUND_ASSIGNMENT_OPERATIONS.get(
        expr.operation
      );
      if (
        atomicOperation !== undefined &&
        Semantic.isAtomicPlace(lr.sr, expr.target)
      ) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.AtomicOpExpr,
          target: loweredTarget,
          op: {
            kind: "rmw",
            operation: atomicOperation,
            value: loweredValue,
            returnOld: false,
          },
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (
        expr.operation === EAssignmentOperation.Rebind ||
        expr.operation === EAssignmentOperation.Assign
      ) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: loweredValue,
          assignRefTarget: expr.operation === EAssignmentOperation.Assign,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (expr.operation === EAssignmentOperation.Add) {
        const typeId = lowerTypeUse(lr, expr.type);
        const type = lr.typeUseNodes.get(typeId);
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.BinaryExpr,
            left: loweredTarget,
            right: loweredValue,
            operation: EBinaryOperation.Add,
            type: typeId,
            plainResultType: type.type,
          })[1],
          assignRefTarget: false,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (expr.operation === EAssignmentOperation.Subtract) {
        const typeId = lowerTypeUse(lr, expr.type);
        const type = lr.typeUseNodes.get(typeId);
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.BinaryExpr,
            left: loweredTarget,
            right: loweredValue,
            operation: EBinaryOperation.Subtract,
            type: typeId,
            plainResultType: type.type,
          })[1],
          assignRefTarget: false,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (expr.operation === EAssignmentOperation.Multiply) {
        const typeId = lowerTypeUse(lr, expr.type);
        const type = lr.typeUseNodes.get(typeId);
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.BinaryExpr,
            left: loweredTarget,
            right: loweredValue,
            operation: EBinaryOperation.Multiply,
            type: typeId,
            plainResultType: type.type,
          })[1],
          assignRefTarget: false,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (expr.operation === EAssignmentOperation.Divide) {
        const typeId = lowerTypeUse(lr, expr.type);
        const type = lr.typeUseNodes.get(typeId);
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.BinaryExpr,
            left: loweredTarget,
            right: loweredValue,
            operation: EBinaryOperation.Divide,
            type: typeId,
            plainResultType: type.type,
          })[1],
          assignRefTarget: false,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      if (expr.operation === EAssignmentOperation.Modulo) {
        const typeId = lowerTypeUse(lr, expr.type);
        const type = lr.typeUseNodes.get(typeId);
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          target: loweredTarget,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.BinaryExpr,
            left: loweredTarget,
            right: loweredValue,
            operation: EBinaryOperation.Modulo,
            type: typeId,
            plainResultType: type.type,
          })[1],
          assignRefTarget: false,
          type: lowerTypeUse(lr, expr.type),
        });
      }
      assert(false);
      throw new Error();
    }

    case Semantic.ENode.AtomicOpExpr: {
      const target = lowerExpr(lr, expr.target, flattened, instanceInfo)[1];
      const args = expr.args.map(
        (a) => lowerExpr(lr, a, flattened, instanceInfo)[1]
      );
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.AtomicOpExpr,
        target: target,
        op:
          expr.op === "exchange"
            ? { kind: "exchange", value: args[0] }
            : { kind: "compareExchange", expected: args[0], desired: args[1] },
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.PreIncrExpr: {
      // ++x / --x: collapse to ExprAssignmentExpr(target, target OP 1)
      const loweredExpr = lowerExpr(lr, expr.expr, flattened, instanceInfo)[1];
      const typeId = lowerTypeUse(lr, expr.type);
      const type = lr.typeUseNodes.get(typeId);
      const typeDef = lr.typeDefNodes.get(type.type);
      assert(typeDef.variant === Lowered.ENode.PrimitiveDatatype);
      const one = Lowered.addExpr(lr, {
        variant: Lowered.ENode.LiteralExpr,
        literal: (Conversion.isInteger(typeDef.primitive)
          ? { type: typeDef.primitive, value: 1n, unit: null }
          : { type: typeDef.primitive, value: 1, unit: null }) as LiteralValue,
        type: typeId,
      })[1];
      // On an atomic place, one read-modify-write (S5-6).
      if (Semantic.isAtomicPlace(lr.sr, expr.expr)) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.AtomicOpExpr,
          target: loweredExpr,
          op: {
            kind: "rmw",
            operation:
              expr.operation === EIncrOperation.Incr
                ? EBinaryOperation.Add
                : EBinaryOperation.Subtract,
            value: one,
            returnOld: false,
          },
          type: typeId,
        });
      }
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.ExprAssignmentExpr,
        target: loweredExpr,
        value: Lowered.addExpr(lr, {
          variant: Lowered.ENode.BinaryExpr,
          left: loweredExpr,
          right: one,
          operation:
            expr.operation === EIncrOperation.Incr
              ? EBinaryOperation.Add
              : EBinaryOperation.Subtract,
          type: typeId,
          plainResultType: type.type,
        })[1],
        assignRefTarget: false,
        type: typeId,
      });
    }

    case Semantic.ENode.PostIncrExpr: {
      // x++ / x--: collapse to BlockScopeExpr that saves the old value, mutates via
      // ExprAssignmentExpr(target, BinaryExpr(target, 1, Add/Sub)), and returns old value.
      // This mirrors PreIncrExpr but wraps the whole thing so the pre-mutation value is returned.
      const loweredExpr = lowerExpr(lr, expr.expr, flattened, instanceInfo)[1];
      const typeId = lowerTypeUse(lr, expr.type);
      const type = lr.typeUseNodes.get(typeId);
      const typeDef = lr.typeDefNodes.get(type.type);
      assert(typeDef.variant === Lowered.ENode.PrimitiveDatatype);
      const one = Lowered.addExpr(lr, {
        variant: Lowered.ENode.LiteralExpr,
        literal: (Conversion.isInteger(typeDef.primitive)
          ? { type: typeDef.primitive, value: 1n, unit: null }
          : { type: typeDef.primitive, value: 1, unit: null }) as LiteralValue,
        type: typeId,
      })[1];
      // On an atomic place, one read-modify-write that yields the old value
      // (S5-6).
      if (Semantic.isAtomicPlace(lr.sr, expr.expr)) {
        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.AtomicOpExpr,
          target: loweredExpr,
          op: {
            kind: "rmw",
            operation:
              expr.operation === EIncrOperation.Incr
                ? EBinaryOperation.Add
                : EBinaryOperation.Subtract,
            value: one,
            returnOld: true,
          },
          type: typeId,
        });
      }
      const blockStatements: Lowered.StatementId[] = [];
      const [_savedExpr, savedExprId] = storeInTempVarAndGet(
        lr,
        typeId,
        loweredExpr,
        expr.sourceloc,
        blockStatements
      );
      const mutateExprId = Lowered.addExpr(lr, {
        variant: Lowered.ENode.ExprAssignmentExpr,
        target: loweredExpr,
        value: Lowered.addExpr(lr, {
          variant: Lowered.ENode.BinaryExpr,
          left: loweredExpr,
          right: one,
          operation:
            expr.operation === EIncrOperation.Incr
              ? EBinaryOperation.Add
              : EBinaryOperation.Subtract,
          type: typeId,
          plainResultType: type.type,
        })[1],
        assignRefTarget: false,
        type: typeId,
      })[1];
      blockStatements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.ExprStatement,
          expr: mutateExprId,
          sourceloc: expr.sourceloc,
        })[1]
      );
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        sourceloc: expr.sourceloc,
        block: Lowered.addBlockScope(lr, {
          definesVariables: true,
          statements: blockStatements,
          emittedExpr: savedExprId,
        })[1],
        type: typeId,
      });
    }

    case Semantic.ENode.SizeofExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.SizeofExpr,
        value: lowerExpr(lr, expr.valueExpr, flattened, instanceInfo)[1],
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.AlignofExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.AlignofExpr,
        value: lowerExpr(lr, expr.valueExpr, flattened, instanceInfo)[1],
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.BlockScopeExpr: {
      return Lowered.addExpr<Lowered.BlockScopeExpr>(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: lowerBlockScope(lr, expr.block, instanceInfo),
        type: lowerTypeUse(lr, expr.type),
        sourceloc: expr.sourceloc,
      });
    }

    case Semantic.ENode.StringConstructExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.StringConstructExpr,
        type: lowerTypeUse(lr, expr.type),
        value: {
          data: lowerExpr(lr, expr.value.data, flattened, instanceInfo)[1],
          length: lowerExpr(lr, expr.value.length, flattened, instanceInfo)[1],
        },
      });
    }

    case Semantic.ENode.DatatypeAsValueExpr: {
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.DatatypeAsValueExpr,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.ValueToUnionCastExpr: {
      const exprType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(expr.type)).type
      );
      assert(
        exprType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          exprType.variant === Semantic.ENode.TaggedUnionDatatype
      );

      const loweredUnionId = lowerTypeUse(lr, expr.type);
      const loweredUnion = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredUnionId)).type
      );
      assert(
        loweredUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredUnion.variant === Lowered.ENode.TaggedUnionDatatype
      );

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.ValueToUnionCastExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        optimizeExprToNullptr: shouldBeOptimizedToNullptr(
          lr,
          loweredUnionId,
          lr.sr.exprNodes.get(expr.expr).type
        ),
        index: expr.index,
        type: loweredUnionId,
      });
    }

    case Semantic.ENode.UnionToValueCastExpr: {
      const sourceExpr = lr.sr.exprNodes.get(expr.expr);
      const sourceType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(sourceExpr.type)).type
      );
      assert(
        sourceType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          sourceType.variant === Semantic.ENode.TaggedUnionDatatype
      );

      const loweredUnionId = lowerTypeUse(lr, sourceExpr.type);
      const loweredUnion = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredUnionId)).type
      );
      assert(
        loweredUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredUnion.variant === Lowered.ENode.TaggedUnionDatatype
      );

      const [loweredInner, loweredInnerId] = lowerExpr(
        lr,
        expr.expr,
        flattened,
        instanceInfo
      );
      const loweredInnerTypeDef = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredInner.type)).type
      );
      // If the inner expression was already lowered to a non-union type (e.g. a captured
      // variable whose type was overridden to the narrowed type), no union member access
      // is needed — the value is already the right type.
      if (
        loweredInnerTypeDef.variant !== Lowered.ENode.UntaggedUnionDatatype &&
        loweredInnerTypeDef.variant !== Lowered.ENode.TaggedUnionDatatype
      ) {
        return [loweredInner, loweredInnerId];
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnionToValueCastExpr,
        expr: loweredInnerId,
        optimizeExprToNullptr: shouldBeOptimizedToNullptr(
          lr,
          loweredUnionId,
          lr.sr.exprNodes.get(expr.expr).type
        ),
        needsRefinementAssertion: !expr.tagProven,
        index: expr.tag,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.UnionMemberSelectExpr: {
      // A pointer to the member of whichever variant the tag selects,
      // dereferenced -- so the whole expression is an lvalue:
      //
      //   (*({ T* p; if (c0) { p = &v0; } else if (c1) { p = &v1; }
      //         else { p = &vN; } p; }))
      //
      // Every branch value is a member access on a proven (unchecked) union
      // cast of an lvalue path, which lowers without hoisting anything, so
      // the pointers aim at the union's own storage and outlive the block.
      const valueTypeId = lowerTypeUse(lr, expr.type);
      const pointerTypeId = makeLowerTypeUse(
        lr,
        makePointerType(lr, valueTypeId),
        false
      )[1];

      const statements: Lowered.StatementId[] = [];
      const pointerVariableId = storeInTempVarAndGet(
        lr,
        pointerTypeId,
        null,
        expr.sourceloc,
        statements
      )[1];

      const branchBlock = (valueId: Semantic.ExprId) => {
        const branchStatements: Lowered.StatementId[] = [];
        const loweredValueId = lowerExpr(
          lr,
          valueId,
          branchStatements,
          instanceInfo
        )[1];
        branchStatements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.ExprStatement,
            expr: Lowered.addExpr(lr, {
              variant: Lowered.ENode.ExprAssignmentExpr,
              target: pointerVariableId,
              value: Lowered.addExpr(lr, {
                variant: Lowered.ENode.AddressOfExpr,
                expr: loweredValueId,
                type: pointerTypeId,
              })[1],
              assignRefTarget: false,
              type: pointerTypeId,
            })[1],
            sourceloc: expr.sourceloc,
          })[1]
        );
        return Lowered.addBlockScope(lr, {
          definesVariables: true,
          statements: branchStatements,
          emittedExpr: null,
        })[1];
      };

      assert(expr.branches.length >= 2);
      const conditional = expr.branches.slice(0, -1);
      const last = expr.branches[expr.branches.length - 1];
      const conditionOf = (branch: (typeof expr.branches)[number]) => {
        assert(branch.condition !== null);
        return lowerExpr(lr, branch.condition, statements, instanceInfo)[1];
      };
      statements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.IfStatement,
          condition: conditionOf(conditional[0]),
          thenBlock: branchBlock(conditional[0].value),
          elseIfs: conditional.slice(1).map((branch) => ({
            condition: conditionOf(branch),
            thenBlock: branchBlock(branch.value),
          })),
          else: branchBlock(last.value),
          sourceloc: expr.sourceloc,
        })[1]
      );

      const blockExprId = Lowered.addExpr<Lowered.BlockScopeExpr>(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: Lowered.addBlockScope(lr, {
          definesVariables: true,
          statements: statements,
          emittedExpr: pointerVariableId,
        })[1],
        type: pointerTypeId,
        sourceloc: expr.sourceloc,
      })[1];
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.DereferenceExpr,
        expr: blockExprId,
        type: valueTypeId,
      });
    }

    case Semantic.ENode.ReactiveWriteExpr: {
      // The target and value are lowered into `flattened`, the enclosing
      // statement list, like any other operand: whatever they need declared
      // first (an `if let` binding, the temporaries of `?.` and `??`) has to
      // come before the write itself.
      const reactiveTypeId = lowerTypeUse(lr, expr.type);
      const reactiveType = lr.typeUseNodes.get(reactiveTypeId);

      const valueExpr = lr.sr.exprNodes.get(expr.value);
      const valueExprTypeId = lowerTypeUse(lr, valueExpr.type);
      const valueExprType = lr.typeUseNodes.get(valueExprTypeId);

      if (isDeepReactiveArray(lr, expr.type)) {
        // expr.value was already converted (in Elaborate.ts) to this
        // reactive type's wrappedType, which for a deep array is the
        // promoted `[]Reactive<T>` -- exactly what hzstd_reactive_array_t's
        // `data` field holds. No per-element repacking needed, just swap it in.
        return makeIntrinsicCall(
          lr,
          "hzstd_reactive_array_write",
          [
            // A write delivers the effects it triggers (watchers): Haze
            // code, run under the writer's context, whose pointer the
            // runtime gets for this call (C400, C401).
            currentContextPointer(lr, "A reactive write", expr.sourceloc),
            lowerExpr(lr, expr.target, flattened, instanceInfo)[1],
            lowerExpr(lr, expr.value, flattened, instanceInfo)[1],
          ],
          reactiveTypeId
        );
      }

      return makeIntrinsicCall(
        lr,
        "HZSTD_REACTIVE_CELL_WRITE",
        [
          // See hzstd_reactive_array_write above.
          currentContextPointer(lr, "A reactive write", expr.sourceloc),
          Lowered.addExpr(lr, {
            variant: Lowered.ENode.SymbolValueExpr,
            name: reactiveType.name,
            type: reactiveTypeId,
          })[1],
          Lowered.addExpr(lr, {
            variant: Lowered.ENode.SymbolValueExpr,
            name: valueExprType.name,
            type: valueExprTypeId,
          })[1],
          // Reactive Value
          lowerExpr(lr, expr.target, flattened, instanceInfo)[1],
          // Value
          lowerExpr(lr, expr.value, flattened, instanceInfo)[1],
        ],
        reactiveTypeId
      );
    }

    case Semantic.ENode.ComputedReadExpr: {
      const statements: Lowered.StatementId[] = [];

      const reactiveType = lowerTypeUse(
        lr,
        lr.sr.exprNodes.get(expr.value).type
      );
      const valueType = lowerTypeUse(lr, expr.type);

      storeInTempVarAndGet(
        lr,
        reactiveType,
        lowerExpr(lr, expr.value, statements, instanceInfo)[1],
        expr.sourceloc,
        statements,
        "__tmp_computed"
      );

      const result = storeInTempVarAndGet(
        lr,
        valueType,
        null,
        expr.sourceloc,
        statements,
        "__tmp_result"
      )[1];

      // Evaluating the computed runs Haze code: it gets this function's
      // context.
      requireContext(lr, "Reading a computed", expr.sourceloc);
      statements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.InlineCStatement,
          value: `void* __slot = hzstd_computed_read(__hz_ctx, __tmp_computed);
hzstd_slot_read(&__tmp_result, __slot, sizeof(__tmp_result));`,
          sourceloc: expr.sourceloc,
        })[1]
      );

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: Lowered.addBlockScope(lr, {
          definesVariables: true,
          emittedExpr: result,
          statements: statements,
        })[1],
        type: valueType,
        sourceloc: expr.sourceloc,
      });
    }

    case Semantic.ENode.ReactiveReadExpr: {
      const statements: Lowered.StatementId[] = [];

      const valueTypeId = lowerTypeUse(lr, expr.type);
      const valueType = lr.typeUseNodes.get(valueTypeId);

      if (isDeepReactiveArray(lr, lr.sr.exprNodes.get(expr.value).type)) {
        // Hand back the backing array of per-element Reactive<T> cells
        // directly -- that already IS this reactive type's promoted
        // `[]Reactive<T>` wrapped value, see hzstd_reactive_array_read.
        return makeIntrinsicCall(
          lr,
          "hzstd_reactive_array_read",
          [
            // A tracked read: it registers with the running task's computed.
            currentContextPointer(lr, "A reactive read", expr.sourceloc),
            lowerExpr(lr, expr.value, statements, instanceInfo)[1],
          ],
          valueTypeId
        );
      }

      return makeIntrinsicCall(
        lr,
        "HZSTD_REACTIVE_CELL_READ",
        [
          // A tracked read: it registers with the running task's computed.
          currentContextPointer(lr, "A reactive read", expr.sourceloc),
          Lowered.addExpr(lr, {
            variant: Lowered.ENode.SymbolValueExpr,
            name: valueType.name,
            type: valueTypeId,
          })[1],
          lowerExpr(lr, expr.value, statements, instanceInfo)[1],
        ],
        valueTypeId
      );
    }

    case Semantic.ENode.UnionToUnionCastExpr: {
      const sourceExpr = lr.sr.exprNodes.get(expr.expr);
      const sourceType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(sourceExpr.type)).type
      );
      assert(
        sourceType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          sourceType.variant === Semantic.ENode.TaggedUnionDatatype
      );

      const loweredSourceUnionId = lowerTypeUse(lr, sourceExpr.type);
      const loweredSourceUnion = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredSourceUnionId)).type
      );
      assert(
        loweredSourceUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredSourceUnion.variant === Lowered.ENode.TaggedUnionDatatype
      );

      const loweredTargetUnionId = lowerTypeUse(lr, expr.type);
      const loweredTargetUnion = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredTargetUnionId)).type
      );
      assert(
        loweredTargetUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredTargetUnion.variant === Lowered.ENode.TaggedUnionDatatype
      );

      // Either side may be a bare-pointer union (`ref Struct | none`, see
      // optimizeAsRawPointer); the mapping is built the same way regardless,
      // and the code generator reads and builds each representation.
      let mapping = lr.loweredUnionMappings.find(
        (m) => m.from === loweredSourceUnionId && m.to === loweredTargetUnionId
      );

      // Both unions may have different values (due to either narrowing or expansion)
      // And since it is a conversion mapping, only the overlapping ones need to be mapped.
      // Therefore, only the members that appear in BOTH unions are mapped, the others are ignored.

      // A member of an untagged union is kept as spelled, so one side may
      // name a member through an alias the other side spells out (`PH`
      // against `(e: int) => none`): the same member, matched with aliases
      // resolved. Failing that, a member matches the same type with another
      // mutability (`mut ref A` against `ref A`, which the semantic check only
      // allows as mut-to-plain): both are the same C type.
      const sameMember = (
        a: (typeof loweredSourceUnion.members)[number],
        b: (typeof loweredTargetUnion.members)[number]
      ) => {
        if (typeof a === "object" || typeof b === "object") {
          return a === b;
        }
        return Lowered.resolveAlias(lr, a) === Lowered.resolveAlias(lr, b);
      };
      const sameMemberButMutability = (
        a: (typeof loweredSourceUnion.members)[number],
        b: (typeof loweredTargetUnion.members)[number]
      ) => {
        if (typeof a === "object" || typeof b === "object") {
          return false;
        }
        const ua = lr.typeUseNodes.get(Lowered.resolveAlias(lr, a));
        const ub = lr.typeUseNodes.get(Lowered.resolveAlias(lr, b));
        return ua.type === ub.type && ua.pointer === ub.pointer && ua.stackref === ub.stackref;
      };
      const targetOf = (source: (typeof loweredSourceUnion.members)[number]) => {
        const exact = loweredTargetUnion.members.findIndex((m) =>
          sameMember(source, m)
        );
        if (exact !== -1) {
          return exact;
        }
        return loweredTargetUnion.members.findIndex((m) =>
          sameMemberButMutability(source, m)
        );
      };

      if (mapping) {
        // Verify existing entry
        loweredSourceUnion.members.forEach((source, sourceIndex) => {
          const targetIndex = targetOf(source);
          if (targetIndex !== -1) {
            assert(mapping!.mapping.get(sourceIndex) === targetIndex);
          }
        });
      } else {
        mapping = {
          from: loweredSourceUnionId,
          to: loweredTargetUnionId,
          mapping: new Map(),
        };
        lr.loweredUnionMappings.push(mapping);

        // Fill new entry
        loweredSourceUnion.members.forEach((source, sourceIndex) => {
          const targetIndex = targetOf(source);
          if (targetIndex !== -1) {
            mapping!.mapping.set(sourceIndex, targetIndex);
          }
        });
      }

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnionToUnionCastExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        optimizeExprToNullptr: false,
        needsRefinementAssertion: expr.castComesFromNarrowingAndMayBeUnwrapped,
        tagMapping: mapping,
        type: loweredTargetUnionId,
      });
    }

    case Semantic.ENode.UnionTagCheckExpr: {
      const sourceExpr = lr.sr.exprNodes.get(expr.expr);
      const sourceType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(sourceExpr.type)).type
      );
      assert(
        sourceType.variant === Semantic.ENode.UntaggedUnionDatatype ||
          sourceType.variant === Semantic.ENode.TaggedUnionDatatype
      );

      const loweredUnionId = lowerTypeUse(lr, sourceExpr.type);
      const loweredUnion = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredUnionId)).type
      );
      assert(
        loweredUnion.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredUnion.variant === Lowered.ENode.TaggedUnionDatatype
      );

      const comparisonTypes = expr.comparisonTypesAnd.map((comparisonType) =>
        lowerTypeUse(lr, comparisonType)
      );

      if (loweredUnion.optimizeAsRawPointer) {
        assert(comparisonTypes.length === 1);

        // Whether the user wanted to invert it
        let invertCheck = expr.invertCheck;

        const compTypeUse = lr.typeUseNodes.get(comparisonTypes[0]);
        const compType = lr.typeDefNodes.get(compTypeUse.type);
        const isNullLike =
          compType.variant === Lowered.ENode.PrimitiveDatatype &&
          (compType.primitive === EPrimitive.null ||
            compType.primitive === EPrimitive.none);
        // The codegen base is a NULL check (== NULL).
        // `is Foo` (non-null type) needs != NULL → invert.
        // `is none` (null-like type) needs == NULL → no invert.
        // Combine with the user's own invertCheck flag.
        if (!isNullLike) {
          invertCheck = !invertCheck;
        }

        return Lowered.addExpr(lr, {
          variant: Lowered.ENode.UnionTagCheckExpr,
          expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
          optimizeExprToNullptr: !!loweredUnion.optimizeAsRawPointer,
          invertCheck: invertCheck,
          tags: [],
          type: loweredUnionId,
        });
      }
      const unionMembers =
        loweredUnion.variant === Lowered.ENode.UntaggedUnionDatatype
          ? loweredUnion.members
          : loweredUnion.members.map((m) => m.type);

      const tags: number[] = [];
      comparisonTypes.forEach((t, i) => {
        const tag =
          expr.tagIndices?.[i] ?? unionMembers.findIndex((m) => m === t);
        assert(tag !== -1);
        tags.push(tag);
      });

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnionTagCheckExpr,
        expr: lowerExpr(lr, expr.expr, flattened, instanceInfo)[1],
        optimizeExprToNullptr: !!loweredUnion.optimizeAsRawPointer,
        invertCheck: expr.invertCheck,
        tags: tags,
        type: loweredUnionId,
      });
    }

    case Semantic.ENode.AttemptErrorPropagationExpr: {
      const attemptExpr = lr.sr.exprNodes.get(expr.toAttemptExpr);
      assert(attemptExpr.variant === Semantic.ENode.AttemptExpr);

      const [scope, scopeId] = Lowered.addBlockScope<Lowered.BlockScope>(lr, {
        definesVariables: true,
        statements: [],
        emittedExpr: null,
      });

      const innerExpr = lr.sr.exprNodes.get(expr.expr);
      const srcUnionUse = lowerTypeUse(lr, innerExpr.type);
      const loweredInnerExpr = storeInTempVarAndGet(
        lr,
        srcUnionUse,
        lowerExpr(lr, expr.expr, scope.statements, instanceInfo)[1],
        expr.sourceloc,
        scope.statements
      );

      let errorValue = Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnionToValueCastExpr,
        expr: loweredInnerExpr[1],
        index: expr.srcErrTagIndex,
        type: srcUnionUse,
        needsRefinementAssertion: false,
        optimizeExprToNullptr: shouldBeOptimizedToNullptr(
          lr,
          srcUnionUse,
          innerExpr.type
        ),
      })[1];

      const loweredErrorUnionType = lowerTypeUse(
        lr,
        attemptExpr.errorResultType
      );

      const targetUnionUse = lr.sr.typeUseNodes.get(
        lr.sr.e.resolveAlias(attemptExpr.errorResultType)
      );
      const targetUnionDef = lr.sr.typeDefNodes.get(targetUnionUse.type);
      if (attemptExpr.errorResultTypeIsUnion) {
        assert(targetUnionDef.variant === Semantic.ENode.UntaggedUnionDatatype);
        const targetIndex = targetUnionDef.members.findIndex(
          (m) => m === expr.srcErrTagType
        );
        assert(targetIndex !== -1);

        errorValue = Lowered.addExpr(lr, {
          variant: Lowered.ENode.ValueToUnionCastExpr,
          expr: errorValue,
          index: targetIndex,
          type: loweredErrorUnionType,
          optimizeExprToNullptr: shouldBeOptimizedToNullptr(
            lr,
            loweredErrorUnionType,
            innerExpr.type
          ),
        })[1];
      }

      const loweredValueUnionDef = lr.typeDefNodes.get(
        lr.typeUseNodes.get(Lowered.resolveAlias(lr, loweredInnerExpr[0].type))
          .type
      );
      assert(
        loweredValueUnionDef.variant === Lowered.ENode.UntaggedUnionDatatype ||
          loweredValueUnionDef.variant === Lowered.ENode.TaggedUnionDatatype
      );
      scope.statements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.IfStatement,
          condition: Lowered.addExpr(lr, {
            variant: Lowered.ENode.UnionTagCheckExpr,
            expr: loweredInnerExpr[1],
            invertCheck: false,
            tags: [expr.srcErrTagIndex],
            optimizeExprToNullptr:
              loweredValueUnionDef.optimizeAsRawPointer !== null,
            type: lowerTypeUse(lr, expr.srcErrTagType),
          })[1],
          elseIfs: [],
          thenBlock: Lowered.addBlockScope(lr, {
            definesVariables: false,
            emittedExpr: null,
            statements: [
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.ExprStatement,
                expr: Lowered.addExpr(lr, {
                  variant: Lowered.ENode.ExprAssignmentExpr,
                  target: Lowered.addExpr(lr, {
                    variant: Lowered.ENode.SymbolValueExpr,
                    name: {
                      mangledName: attemptExpr.errorResultVarname,
                      prettyName: attemptExpr.errorResultVarname,
                      wasMangled: false,
                    },
                    type: loweredErrorUnionType,
                  })[1],
                  type: loweredErrorUnionType,
                  value: errorValue,
                  assignRefTarget: false,
                })[1],
                sourceloc: expr.sourceloc,
              })[1],
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.LabelJumpStatement,
                labelName: attemptExpr.errorLabel,
                sourceloc: expr.sourceloc,
              })[1],
            ],
          })[1],
          sourceloc: expr.sourceloc,
          else: undefined,
        })[1]
      );

      scope.emittedExpr = Lowered.addExpr(lr, {
        variant: Lowered.ENode.UnionToValueCastExpr,
        expr: loweredInnerExpr[1],
        index: expr.srcOkTagIndex,
        needsRefinementAssertion: false,
        optimizeExprToNullptr:
          loweredValueUnionDef.optimizeAsRawPointer !== null,
        type: lowerTypeUse(lr, expr.srcOkTagType),
      })[1];

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: scopeId,
        sourceloc: expr.sourceloc,
        type: lowerTypeUse(lr, expr.type),
      });
    }

    case Semantic.ENode.AttemptExpr: {
      // This scope contains everything
      const [enclosingBlockScope, enclosingBlockScopeId] =
        Lowered.addBlockScope<Lowered.BlockScope>(lr, {
          definesVariables: true,
          emittedExpr: null,
          statements: [],
        });

      const attemptResultType = lowerTypeUse(lr, expr.type);

      const resultVarId = storeInTempVarAndGet(
        lr,
        attemptResultType,
        null,
        expr.sourceloc,
        enclosingBlockScope.statements,
        `__attempt_result_${expr.uniqueId}`
      )[1];
      enclosingBlockScope.emittedExpr = resultVarId;

      // Internal error variable for raise/else flow
      storeInTempVarAndGet(
        lr,
        lowerTypeUse(lr, expr.errorResultType),
        null,
        expr.sourceloc,
        enclosingBlockScope.statements,
        expr.errorResultVarname
      );

      // Internal panic info variable for recover flow
      const hasRecover = expr.recoverScopeExpr !== null;
      if (hasRecover) {
        storeInTempVarAndGet(
          lr,
          lowerTypeUse(lr, expr.panicInfoType!),
          null,
          expr.sourceloc,
          enclosingBlockScope.statements,
          expr.panicInfoVarname
        );

        // Open wrapping macro — the attempt body runs inside this macro call so
        // the platform can intercept panics and jump to the recover label.
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.InlineCStatement,
            value: `HAZE_ATTEMPT(${expr.uniqueId}ULL, ${expr.recoverLabel}, ({`,
            sourceloc: expr.sourceloc,
          })[1]
        );
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.AttemptFrameStatement,
            action: "enter",
            sourceloc: expr.sourceloc,
          })[1]
        );
      }

      // ── Attempt scope ──────────────────────────────────────────────────────
      const loweredAttemptScopeExpr = lowerExpr(
        lr,
        expr.attemptScopeExpr,
        enclosingBlockScope.statements,
        instanceInfo
      );

      if (expr.attemptScopeReturnsType) {
        assert(resultVarId);
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.ExprStatement,
            expr: Lowered.addExpr(lr, {
              variant: Lowered.ENode.ExprAssignmentExpr,
              assignRefTarget: false,
              target: resultVarId,
              type: attemptResultType,
              value: loweredAttemptScopeExpr[1],
            })[1],
            sourceloc: expr.sourceloc,
          })[1]
        );
        // This `goto` leaves the HAZE_ATTEMPT block from inside its body.
        // The code generator pops the recovery frame on this jump (and on
        // every other way out: return/break/continue), because the frame is
        // an entry on its exit stack between the AttemptFrameStatement
        // enter/leave pair -- a frame must never outlive its stack storage:
        // the panic machinery longjmps into the *topmost* frame, so a leaked
        // one would resurrect a dead stack frame.
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.LabelJumpStatement,
            labelName: expr.resultLabel,
            sourceloc: expr.sourceloc,
          })[1]
        );
      } else {
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.ExprStatement,
            expr: loweredAttemptScopeExpr[1],
            sourceloc: expr.sourceloc,
          })[1]
        );
        enclosingBlockScope.statements.push(
          callSysPanic(
            lr,
            "noreturn function tried to return",
            0n,
            instanceInfo
          )
        );
      }

      if (hasRecover) {
        // Close the HAZE_ATTEMPT macro — everything above ran inside the macro.
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.AttemptFrameStatement,
            action: "leave",
            sourceloc: expr.sourceloc,
          })[1]
        );
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.InlineCStatement,
            value: `}));`,
            sourceloc: expr.sourceloc,
          })[1]
        );
      }

      // ── Else scope (raise error handler) ───────────────────────────────────
      const hasElse = expr.elseScopeExpr !== null;
      if (hasElse) {
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.LabelDefinitionStatement,
            labelName: expr.errorLabel,
            sourceloc: expr.sourceloc,
          })[1]
        );

        const loweredElseScopeExpr = lowerExpr(
          lr,
          expr.elseScopeExpr!,
          enclosingBlockScope.statements,
          instanceInfo
        );

        if (expr.elseScopeReturnsType) {
          assert(resultVarId);
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.ExprStatement,
              expr: Lowered.addExpr(lr, {
                variant: Lowered.ENode.ExprAssignmentExpr,
                assignRefTarget: false,
                target: resultVarId,
                type: attemptResultType,
                value: loweredElseScopeExpr[1],
              })[1],
              sourceloc: expr.sourceloc,
            })[1]
          );
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.LabelJumpStatement,
              labelName: expr.resultLabel,
              sourceloc: expr.sourceloc,
            })[1]
          );
        } else {
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.ExprStatement,
              expr: loweredElseScopeExpr[1],
              sourceloc: expr.sourceloc,
            })[1]
          );
          enclosingBlockScope.statements.push(
            callSysPanic(
              lr,
              "noreturn function tried to return",
              0n,
              instanceInfo
            )
          );
        }
      }

      // ── Recover scope (panic handler) ──────────────────────────────────────
      if (hasRecover) {
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.LabelDefinitionStatement,
            labelName: expr.recoverLabel,
            sourceloc: expr.sourceloc,
          })[1]
        );

        // Populate the PanicInfo variable from the task's panic_info, which the
        // recovery's last step (hzstd_panic_adopt_report) filled with a GC copy
        // of the panic's report.
        enclosingBlockScope.statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.InlineCStatement,
            // The panic handed its info to the task (hzstd_task_t.panic_info).
            value: `${expr.panicInfoVarname} = __hz_ctx->task->panic_info;`,
            sourceloc: expr.sourceloc,
          })[1]
        );

        const loweredRecoverScopeExpr = lowerExpr(
          lr,
          expr.recoverScopeExpr!,
          enclosingBlockScope.statements,
          instanceInfo
        );

        if (expr.recoverScopeReturnsType) {
          assert(resultVarId);
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.ExprStatement,
              expr: Lowered.addExpr(lr, {
                variant: Lowered.ENode.ExprAssignmentExpr,
                assignRefTarget: false,
                target: resultVarId,
                type: attemptResultType,
                value: loweredRecoverScopeExpr[1],
              })[1],
              sourceloc: expr.sourceloc,
            })[1]
          );
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.LabelJumpStatement,
              labelName: expr.resultLabel,
              sourceloc: expr.sourceloc,
            })[1]
          );
        } else {
          enclosingBlockScope.statements.push(
            Lowered.addStatement(lr, {
              variant: Lowered.ENode.ExprStatement,
              expr: loweredRecoverScopeExpr[1],
              sourceloc: expr.sourceloc,
            })[1]
          );
          enclosingBlockScope.statements.push(
            callSysPanic(
              lr,
              "noreturn function tried to return",
              0n,
              instanceInfo
            )
          );
        }
      }

      enclosingBlockScope.statements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.LabelDefinitionStatement,
          labelName: expr.resultLabel,
          sourceloc: expr.sourceloc,
        })[1]
      );
      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: enclosingBlockScopeId,
        sourceloc: expr.sourceloc,
        type: attemptResultType,
      });
    }

    case Semantic.ENode.ContextScopeExpr: {
      // `context.clone(body)` (Axiom C396, C397):
      //
      //   ({ <body>;  hzstd_context_t __hz_ctxN = *__hz_ctx;
      //      <body>(&__hz_ctxN, ...); })
      //
      // In source order, like a call: the callee expression first, then it
      // runs. The current context is copied after the body expression is
      // evaluated (which may write it, `context.clone(mk())`). The copy holds
      // the same runtime data (the same task and thread: identity is never
      // changed, C474) and a copy of the settings.
      //
      // The new context is a local of this frame and the body is called with
      // its address, so nothing is allocated (a lambda literal body has its
      // env on the stack too, see CallableExpr.stackEnv). The caller's own
      // context is never written: it is in effect again however the body is
      // left, a recovered panic included, with nothing to restore.
      const statements: Lowered.StatementId[] = [];
      const ctxName = `__hz_ctx${makeTempId()}`;
      const ctxNameSet: NameSet = {
        prettyName: ctxName,
        mangledName: ctxName,
        wasMangled: false,
      };
      const { value: ctxType, pointer: ctxPointerType } = contextTypes(lr);
      const pushContextCopy = (copied: Lowered.ExprId) =>
        statements.push(
          Lowered.addStatement(lr, {
            variant: Lowered.ENode.VariableStatement,
            atomic: false,
            stackrefInit: null,
            name: ctxNameSet,
            type: ctxType,
            variableContext: EVariableContext.FunctionLocal,
            intrinsicTakeAddrOfValue: false,
            value: copied,
            sourceloc: expr.sourceloc,
          })[1]
        );

      // The body is called right here, like the callee of a call: a method
      // bound on a value receiver only has to outlive this call (§12.2).
      let bodyExpr = lr.sr.exprNodes.get(expr.body);
      while (bodyExpr.variant === Semantic.ENode.ExplicitCastExpr) {
        bodyExpr = lr.sr.exprNodes.get(bodyExpr.expr);
      }
      if (bodyExpr.variant === Semantic.ENode.CallableExpr) {
        bodyExpr.immediatelyCalled = true;
      }
      let [body, bodyId] = lowerExpr(lr, expr.body, statements, instanceInfo);
      // Whatever the call below would still evaluate (a callee returned by a
      // call, a receiver behind an index) is evaluated into a temporary
      // first, so the copy sees every write it makes.
      if (!isEvaluatedCallee(lr, body)) {
        [body, bodyId] = storeInTempVarAndGet(
          lr,
          body.type,
          bodyId,
          expr.sourceloc,
          statements
        );
      }
      pushContextCopy(currentContextValue(lr, "context.clone()", expr.sourceloc));
      const call = lowerCallOf(
        lr,
        body,
        bodyId,
        () => [],
        lowerTypeUse(lr, expr.type),
        statements,
        () =>
          Lowered.addExpr(lr, {
            variant: Lowered.ENode.AddressOfExpr,
            expr: Lowered.addExpr(lr, {
              variant: Lowered.ENode.SymbolValueExpr,
              name: ctxNameSet,
              type: ctxType,
            })[1],
            type: ctxPointerType,
          })[1]
      )[1];

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: Lowered.addBlockScope(lr, {
          definesVariables: true,
          statements: statements,
          emittedExpr: call,
        })[1],
        type: lowerTypeUse(lr, expr.type),
        sourceloc: expr.sourceloc,
      });
    }

    case Semantic.ENode.TernaryExpr: {
      const variableType = lowerTypeUse(lr, expr.type);

      const outStatements = [] as Lowered.StatementId[];

      const resultVariableId = storeInTempVarAndGet(
        lr,
        variableType,
        null,
        expr.sourceloc,
        outStatements
      )[1];

      const thenStatements = [] as Lowered.StatementId[];
      let thenExpr = lowerExpr(
        lr,
        expr.thenExpr,
        thenStatements,
        instanceInfo
      )[1];
      if (expr.thenProducesValue) {
        thenExpr = Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          assignRefTarget: false,
          target: resultVariableId,
          type: variableType,
          value: thenExpr,
        })[1];
      }

      const elseStatements = [] as Lowered.StatementId[];
      let elseExpr = lowerExpr(lr, expr.else, elseStatements, instanceInfo)[1];
      if (expr.elseProducesValue) {
        elseExpr = Lowered.addExpr(lr, {
          variant: Lowered.ENode.ExprAssignmentExpr,
          assignRefTarget: false,
          target: resultVariableId,
          type: variableType,
          value: elseExpr,
        })[1];
      }

      outStatements.push(
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.IfStatement,
          condition: lowerExpr(
            lr,
            expr.condition,
            outStatements,
            instanceInfo
          )[1],
          elseIfs: [],
          sourceloc: expr.sourceloc,
          thenBlock: Lowered.addBlockScope(lr, {
            definesVariables: false,
            statements: [
              ...thenStatements,
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.ExprStatement,
                expr: thenExpr,
                sourceloc: expr.sourceloc,
              })[1],
            ],
            emittedExpr: lowerExpr(
              lr,
              lr.sr.b.noneExpr()[1],
              [],
              instanceInfo
            )[1],
          })[1],
          else: Lowered.addBlockScope(lr, {
            definesVariables: false,
            statements: [
              ...elseStatements,
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.ExprStatement,
                expr: elseExpr,
                sourceloc: expr.sourceloc,
              })[1],
            ],
            emittedExpr: lowerExpr(
              lr,
              lr.sr.b.noneExpr()[1],
              [],
              instanceInfo
            )[1],
          })[1],
        })[1]
      );

      return Lowered.addExpr(lr, {
        variant: Lowered.ENode.BlockScopeExpr,
        block: Lowered.addBlockScope(lr, {
          definesVariables: false,
          statements: outStatements,
          emittedExpr: resultVariableId,
        })[1],
        sourceloc: expr.sourceloc,
        type: variableType,
      });
    }

    default:
      assert(
        false,
        "All cases handled " + Semantic.ENode[(expr as any).variant]
      );
  }
}

function makeVoidPointerType(lr: Lowered.Module) {
  const voidTypeId = lowerTypeUse(lr, makeVoidType(lr.sr));
  if (lr.loweredPointers.has(voidTypeId)) {
    return lr.loweredPointers.get(voidTypeId)!;
  }

  const [newVoid, newVoidId] = Lowered.addTypeDef(lr, {
    variant: Lowered.ENode.PointerDatatype,
    referee: voidTypeId,
    name: {
      mangledName: "pvoid",
      prettyName: "void*",
      wasMangled: true,
    },
  });
  lr.loweredPointers.set(voidTypeId, newVoidId);
  return newVoidId;
}

// `T*` for any lowered type use (including one that is itself a pointer,
// such as a `ref` struct). One typedef per referee, emitted as
// `typedef T* __hz_ptr_T;`.
function makePointerType(
  lr: Lowered.Module,
  refereeTypeId: Lowered.TypeUseId
): Lowered.TypeDefId {
  const cached = lr.loweredPointers.get(refereeTypeId);
  if (cached !== undefined) {
    return cached;
  }
  const referee = lr.typeUseNodes.get(refereeTypeId);
  const refereeName = referee.name.wasMangled
    ? "_H" + referee.name.mangledName
    : referee.name.mangledName;
  const mangledName = "__hz_ptr_" + refereeName;
  // Distinct uses can share a C name (e.g. differing only in mutability);
  // they must share the typedef too.
  for (const existingId of lr.loweredPointers.values()) {
    if (lr.typeDefNodes.get(existingId).name.mangledName === mangledName) {
      lr.loweredPointers.set(refereeTypeId, existingId);
      return existingId;
    }
  }
  const [_pointer, pointerId] = Lowered.addTypeDef(lr, {
    variant: Lowered.ENode.PointerDatatype,
    referee: refereeTypeId,
    name: {
      mangledName: mangledName,
      prettyName: referee.name.prettyName + "*",
      wasMangled: false,
    },
  });
  lr.loweredPointers.set(refereeTypeId, pointerId);
  return pointerId;
}

/**
 * Wrap a stackref-typed lowered expression in the checked dereference,
 * yielding a `T*` (the struct's ref/pointer use). This is the single lowering
 * path for reading through a stackref (R&D/Storage Classes and References.md §5.3).
 */
function makeStackrefDeref(
  lr: Lowered.Module,
  stackrefExprId: Lowered.ExprId,
  structTypeDefId: Semantic.TypeDefId
): Lowered.ExprId {
  const pointerType = makeLowerTypeUse(
    lr,
    lowerTypeDef(lr, structTypeDefId),
    true
  )[1];
  return Lowered.addExpr(lr, {
    variant: Lowered.ENode.StackrefDerefExpr,
    expr: stackrefExprId,
    type: pointerType,
  })[1];
}

function makeLowerTypeUse(
  lr: Lowered.Module,
  typeDefId: Lowered.TypeDefId,
  pointer: boolean
) {
  const typeDef = lr.typeDefNodes.get(typeDefId);
  return Lowered.addTypeUse(lr, {
    variant: Lowered.ENode.TypeUse,
    name: typeDef.name,
    mutability: EDatatypeMutability.Default,
    pointer: pointer,
    stackref: false,
    type: typeDefId,
    sourceloc: null,
  });
}

export function lowerTypeDef(
  lr: Lowered.Module,
  typeId: Semantic.TypeDefId
): Lowered.TypeDefId {
  const type = lr.sr.typeDefNodes.get(typeId);

  if (type.variant === Semantic.ENode.StructDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.StructDatatypeDef>(lr, {
      variant: Lowered.ENode.StructDatatype,
      noemit: type.noemit,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
      members: [],
    });
    lr.loweredTypeDefs.set(typeId, pId);

    p.members = type.members.map((mId) => {
      const m = lr.sr.symbolNodes.get(mId);
      assert(m.variant === Semantic.ENode.VariableSymbol);
      assert(m.type);
      return {
        name: m.name,
        type: lowerTypeUse(lr, m.type),
        atomic: m.atomic === true,
      };
    });

    return pId;
  }
  // A tuple is a plain value struct, one member per element
  // (docs/tuples.md).
  if (type.variant === Semantic.ENode.TupleDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.StructDatatypeDef>(lr, {
      variant: Lowered.ENode.StructDatatype,
      noemit: false,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
      members: [],
    });
    lr.loweredTypeDefs.set(typeId, pId);
    // An element is never atomic: `atomic` is a field's or a global's
    // modifier (docs/async-decisions.md S5-3).
    p.members = type.elements.map((element, i) => ({
      name: Semantic.tupleElementName(i),
      type: lowerTypeUse(lr, element),
      atomic: false,
    }));
    return pId;
  }
  if (type.variant === Semantic.ENode.PrimitiveDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.PrimitiveDatatypeDef>(lr, {
      variant: Lowered.ENode.PrimitiveDatatype,
      primitive: type.primitive,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.FunctionDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const parameters: Lowered.TypeUseId[] = [];

    for (const p of type.parameters) {
      const pp = lr.sr.typeUseNodes.get(p.type);
      const typeDef = lr.sr.typeDefNodes.get(pp.type);
      if (typeDef.variant === Semantic.ENode.ParameterPackDatatype) {
        for (const packParam of typeDef.parameters || []) {
          const sym = lr.sr.symbolNodes.get(packParam);
          assert(sym.variant === Semantic.ENode.VariableSymbol);
          assert(sym.type);
          parameters.push(lowerTypeUse(lr, sym.type));
        }
      } else {
        parameters.push(lowerTypeUse(lr, p.type));
      }
    }

    const returnType = lowerTypeUse(lr, type.returnType);

    // Now additionally intern equivalent function types, that were not equivalent in elaboration
    // but are not equivalent after lowering. By shape, in a map: scanning every lowered type
    // for every function type was quadratic and about half of all lowering time.
    // The marker is part of the shape: a Haze and an `extern C` function
    // type of the same parameters differ in C by the context parameter.
    const shape = `${type.externC ? "C" : "H"}|${type.vararg ? 1 : 0}|${returnType}|${parameters.join(",")}`;
    const equivalent = lr.loweredFunctionTypesByShape.get(shape);
    if (equivalent !== undefined) {
      lr.loweredTypeDefs.set(typeId, equivalent);
      return equivalent;
    }

    const [p, pId] = Lowered.addTypeDef<Lowered.FunctionDatatypeDef>(lr, {
      variant: Lowered.ENode.FunctionDatatype,
      parameters: parameters,
      returnType: returnType,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
      vararg: type.vararg,
      externC: type.externC,
    });
    lr.loweredTypeDefs.set(typeId, pId);
    lr.loweredFunctionTypesByShape.set(shape, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.CallableDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    // Produce a new function type that respects the env block
    const additionalArgs: {
      optional: boolean;
      type: Semantic.TypeUseId;
    }[] = [];
    additionalArgs.push({
      optional: false,
      type: lr.sr.b.cptrType(),
    });

    const semFType = lr.sr.typeDefNodes.get(type.functionType);
    assert(semFType.variant === Semantic.ENode.FunctionDatatype);
    // `fn` is always Haze code (a lambda's or a bound method's trampoline):
    // `R (*)(hzstd_context_t *, void *env, params...)`.
    const ftypeId = lowerTypeDef(
      lr,
      makeRawFunctionDatatypeAvailable(lr.sr, {
        parameters: [...additionalArgs, ...semFType.parameters],
        requires: semFType.requires,
        returnType: semFType.returnType,
        sourceloc: null,
        vararg: semFType.vararg,
        externC: false,
      })
    );
    const ftype = lr.typeDefNodes.get(ftypeId);
    assert(ftype.variant === Lowered.ENode.FunctionDatatype);

    // Callables are unique per function type in elaboration, but several of
    // those can lower to the same function type (e.g. `(values: ...) => int`
    // instantiated with an empty pack and a plain `() => int`): their env
    // block is a `void*` either way, so they are the same C struct. Intern.
    const sameStruct = lr.loweredCallablesByFunctionType.get(ftypeId);
    if (sameStruct !== undefined) {
      lr.loweredTypeDefs.set(typeId, sameStruct);
      return sameStruct;
    }

    const [_, pId] = Lowered.addTypeDef<Lowered.CallableDatatypeDef>(lr, {
      variant: Lowered.ENode.CallableDatatype,
      functionType: ftypeId,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    lr.loweredCallablesByFunctionType.set(ftypeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.FixedArrayDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.FixedArrayDatatypeDef>(lr, {
      variant: Lowered.ENode.FixedArrayDatatype,
      datatype: lowerTypeUse(lr, type.datatype),
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
      length: type.length,
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.DynamicArrayDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.DynamicArrayDatatype>(lr, {
      variant: Lowered.ENode.DynamicArrayDatatype,
      datatype: lowerTypeUse(lr, type.datatype),
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.SliceDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const [p, pId] = Lowered.addTypeDef<Lowered.SliceDatatype>(lr, {
      variant: Lowered.ENode.SliceDatatype,
      datatype: lowerTypeUse(lr, type.datatype),
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.UntaggedUnionDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    let optimizeAsRawPointer: Lowered.TypeUseId | null = null;
    if (type.members.length === 2) {
      // Is optimized if either 'Foo | null' or 'Foo | none'. 'Foo | null | none' can NOT be optimized (length != 2)
      //
      // Alias-RESOLVED, or the representation would depend on how a member
      // happened to be spelled: `ref Node | none` where `Node` is an alias saw
      // a TypeAliasDatatype rather than a StructDatatype and fell through to
      // the tagged representation. That is wrong on its own (two spellings of
      // one type laid out differently), and it also puts the union back into
      // the struct's C dependency graph, which for a self-referential type
      // means the struct's own typedef is emitted before its forward
      // declaration and the C compiler rejects the file. Same class as the
      // union-member deduplication bug that already had to be fixed here.
      const use1 = lr.sr.typeUseNodes.get(
        lr.sr.e.resolveAlias(type.members[0])
      );
      const def1 = lr.sr.typeDefNodes.get(use1.type);
      const use2 = lr.sr.typeUseNodes.get(
        lr.sr.e.resolveAlias(type.members[1])
      );
      const def2 = lr.sr.typeDefNodes.get(use2.type);
      // Only a plain `ref` is a nullable C pointer; a stackref is a struct
      // and gets the ordinary tagged representation.
      if (
        def1.variant === Semantic.ENode.StructDatatype &&
        use1.storage === EStorageClass.Ref &&
        def2.variant === Semantic.ENode.PrimitiveDatatype &&
        (def2.primitive === EPrimitive.none ||
          def2.primitive === EPrimitive.null)
      ) {
        optimizeAsRawPointer = lowerTypeUse(lr, type.members[0]);
      }
      if (
        def2.variant === Semantic.ENode.StructDatatype &&
        use2.storage === EStorageClass.Ref &&
        def1.variant === Semantic.ENode.PrimitiveDatatype &&
        (def1.primitive === EPrimitive.none ||
          def1.primitive === EPrimitive.null)
      ) {
        optimizeAsRawPointer = lowerTypeUse(lr, type.members[1]);
      }
    }

    const canonicalMembers = type.members.map((m) => lowerTypeUse(lr, m));

    // Do another cache lookup for deduplication
    for (const [id, unionId] of lr.loweredTypeDefs) {
      const union = lr.typeDefNodes.get(unionId);
      if (
        union.variant === Lowered.ENode.UntaggedUnionDatatype &&
        union.optimizeAsRawPointer === optimizeAsRawPointer &&
        union.members.length === canonicalMembers.length &&
        union.members.every((m, i) => m === canonicalMembers[i])
      ) {
        return unionId;
      }
    }

    const [p, pId] = Lowered.addTypeDef<Lowered.UntaggedUnionDatatypeDef>(lr, {
      variant: Lowered.ENode.UntaggedUnionDatatype,
      members: canonicalMembers,
      optimizeAsRawPointer: optimizeAsRawPointer,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.TaggedUnionDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const members = type.members.map((m) => ({
      tag: m.tag,
      type: lowerTypeUse(lr, m.type),
    }));

    // Do another cache lookup for deduplication
    for (const [id, unionId] of lr.loweredTypeDefs) {
      const union = lr.typeDefNodes.get(unionId);
      if (
        union.variant === Lowered.ENode.TaggedUnionDatatype &&
        union.members.length === members.length &&
        union.members.every(
          (m, i) => m.tag === members[i].tag && m.type === members[i].type
        )
      ) {
        return unionId;
      }
    }

    const [p, pId] = Lowered.addTypeDef<Lowered.TaggedUnionDatatypeDef>(lr, {
      variant: Lowered.ENode.TaggedUnionDatatype,
      members: members,
      optimizeAsRawPointer: null,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.DeepDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    // Deep<T> is transparent in codegen — same C layout as the cloned struct
    const clonedTypeUse = lr.sr.typeUseNodes.get(type.clonedType);
    const lowered = lowerTypeDef(lr, clonedTypeUse.type);
    lr.loweredTypeDefs.set(typeId, lowered);
    return lowered;
  }
  if (type.variant === Semantic.ENode.ComputedDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const wrapped = lowerTypeUse(lr, type.wrappedType);

    // Do another cache lookup for deduplication (should not be needed ?!?)
    for (const [_, reactiveId] of lr.loweredTypeDefs) {
      const reactive = lr.typeDefNodes.get(reactiveId);
      if (
        reactive.variant === Lowered.ENode.ComputedDatatype &&
        reactive.datatype === wrapped
      ) {
        return reactiveId;
      }
    }

    const [_, pId] = Lowered.addTypeDef<Lowered.ComputedDatatype>(lr, {
      variant: Lowered.ENode.ComputedDatatype,
      datatype: wrapped,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (
    type.variant === Semantic.ENode.ReactiveDatatype ||
    type.variant === Semantic.ENode.ShallowReactiveDatatype
  ) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const wrapped = lowerTypeUse(lr, type.wrappedType);
    const shallow = type.variant === Semantic.ENode.ShallowReactiveDatatype;

    // Do another cache lookup for deduplication (should not be needed ?!?)
    for (const [_, reactiveId] of lr.loweredTypeDefs) {
      const reactive = lr.typeDefNodes.get(reactiveId);
      if (
        reactive.variant === Lowered.ENode.ReactiveDatatype &&
        reactive.datatype === wrapped &&
        reactive.shallow === shallow
      ) {
        return reactiveId;
      }
    }

    const [_, pId] = Lowered.addTypeDef<Lowered.ReactiveDatatype>(lr, {
      variant: Lowered.ENode.ReactiveDatatype,
      datatype: wrapped,
      shallow: shallow,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.EnumDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    const enumName = Semantic.makeNameSetTypeDef(lr.sr, typeId);
    const flattened: Lowered.StatementId[] = [];
    const [p, pId] = Lowered.addTypeDef<Lowered.EnumDatatypeDef>(lr, {
      variant: Lowered.ENode.EnumDatatype,
      values: type.values.map((m) => ({
        originalName: m.name,
        loweredName: {
          prettyName: enumName.prettyName + "." + m.name,
          mangledName:
            type.extern === EExternLanguage.Extern_C
              ? m.name
              : enumName.mangledName + "_" + m.name,
          wasMangled: type.extern !== EExternLanguage.Extern_C,
        },
        value: lowerExpr(lr, m.valueExpr, flattened, {
          returnedInstanceIds: new Set(),
        })[1],
      })),
      noemit: type.noemit,
      type: lowerTypeUse(lr, type.type),
      name: enumName,
    });
    lr.loweredTypeDefs.set(typeId, pId);
    assert(flattened.length === 0);
    return pId;
  }
  if (type.variant === Semantic.ENode.LiteralDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    // Lower the base type of the literal datatype
    const baseType = lowerTypeUse(lr, type.type);
    const [p, pId] = Lowered.addTypeDef<Lowered.LiteralDatatypeDef>(lr, {
      variant: Lowered.ENode.LiteralDatatype,
      baseType: baseType,
      literalValue: type.literalValue,
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.TypeAliasDatatype) {
    if (lr.loweredTypeDefs.has(typeId)) {
      return lr.loweredTypeDefs.get(typeId)!;
    }
    // Lower the base type of the literal datatype
    const [p, pId] = Lowered.addTypeDef<Lowered.TypeAliasDatatype>(lr, {
      variant: Lowered.ENode.TypeAliasDatatype,
      datatype: lowerTypeUse(lr, type.targetType),
      name: Semantic.makeNameSetTypeDef(lr.sr, typeId),
    });
    lr.loweredTypeDefs.set(typeId, pId);
    return pId;
  }
  if (type.variant === Semantic.ENode.ParameterPackDatatype) {
    assert(false, "A Parameter Pack cannot be lowered");
  } else {
    throw new InternalError("Unhandled variant: " + type.variant);
  }
}

function lowerTypeUse(
  lr: Lowered.Module,
  typeId: Semantic.TypeUseId
): Lowered.TypeUseId {
  const typeUse = lr.sr.typeUseNodes.get(typeId);
  if (lr.loweredTypeUses.has(typeId)) {
    return lr.loweredTypeUses.get(typeId)!;
  }

  const resolvedTypeUse = lr.sr.typeUseNodes.get(lr.sr.e.resolveAlias(typeId));

  const typeDef = lr.sr.typeDefNodes.get(resolvedTypeUse.type);
  const originalTypeDef = lr.sr.typeDefNodes.get(typeUse.type);
  const isStructOrArrayDef =
    typeDef.variant === Semantic.ENode.StructDatatype ||
    typeDef.variant === Semantic.ENode.DynamicArrayDatatype;
  const isStackref =
    typeUse.storage === EStorageClass.Stackref &&
    (typeDef.variant === Semantic.ENode.StructDatatype ||
      typeDef.variant === Semantic.ENode.CallableDatatype);
  let pointer = false;
  if (!isStackref && isStructOrArrayDef) {
    if (originalTypeDef.variant === Semantic.ENode.TypeAliasDatatype) {
      // The alias typedef in C already carries the alias target's own storage
      // class, so only wrap again when *this* use adds ref-ness on top of a
      // non-ref target (`type V = Vec2; ref V`). Wrapping a target that is
      // already a pointer would produce a double pointer.
      //
      // The comparison has to be against the alias TARGET's storage, not
      // against the resolved use. resolveAlias() deliberately stacks this use's
      // own modifiers onto the target -- that is how `type Bar = mut Foo; ref
      // Bar` works -- so resolvedTypeUse.storage is always exactly
      // typeUse.storage, and comparing them could never be true. `ref
      // <alias-to-a-value-struct>` therefore never became a pointer, while
      // mangleTypeUse (which compares against the target correctly) still gave
      // it the `p` prefix of a pointer type: the C output ended up with a
      // pointer-named typedef aliasing the struct by value, and clang rejected
      // every use of it.
      const aliasTargetUse = lr.sr.typeUseNodes.get(
        lr.sr.e.resolveAlias(originalTypeDef.targetType)
      );
      pointer =
        typeUse.storage === EStorageClass.Ref &&
        aliasTargetUse.storage !== EStorageClass.Ref;
    } else {
      pointer =
        originalTypeDef.variant === Semantic.ENode.StructDatatype
          ? typeUse.storage === EStorageClass.Ref
          : // dynamic arrays are always a GC pointer in C
            originalTypeDef.variant === Semantic.ENode.DynamicArrayDatatype;
    }
  }
  const id = Lowered.addTypeUse(lr, {
    variant: Lowered.ENode.TypeUse,
    mutability: typeUse.mutability,
    name: Semantic.makeNameSetTypeUse(lr.sr, typeId),
    pointer: pointer,
    stackref: isStackref,
    sourceloc: typeUse.sourceloc,
    type: -1 as Lowered.TypeDefId,
  })[1];
  lr.loweredTypeUses.set(typeId, id);

  lr.typeUseNodes.get(id).type = lowerTypeDef(lr, typeUse.type); // AFTER cache insert
  return id;
}

function lowerStatement(
  lr: Lowered.Module,
  statementId: Semantic.StatementId,
  instanceInfo: InstanceInfo
): Lowered.StatementId[] {
  const statement = lr.sr.statementNodes.get(statementId);
  switch (statement.variant) {
    case Semantic.ENode.VariableStatement: {
      const flattened: Lowered.StatementId[] = [];
      const variableSymbol = lr.sr.symbolNodes.get(statement.variableSymbol);
      assert(variableSymbol.variant === Semantic.ENode.VariableSymbol);
      assert(variableSymbol.type);

      let name = statement.name;
      let value =
        statement.value &&
        lowerExpr(lr, statement.value, flattened, instanceInfo)[1];
      if (value && variableSymbol.requiresHoisting) {
        const original = storeInTempVarAndGet(
          lr,
          lr.exprNodes.get(value).type,
          value,
          null,
          flattened
        )[1];
        value = makeIntrinsicCall(
          lr,
          "HZSTD_HOIST",
          [
            Lowered.addExpr(lr, {
              variant: Lowered.ENode.DatatypeAsValueExpr,
              type: lowerTypeUse(lr, variableSymbol.type),
            })[1],
            original,
          ],
          lowerTypeUse(lr, variableSymbol.type)
        )[1];
        name = "*" + name;
      }

      const [s, sId] = Lowered.addStatement<Lowered.Statement>(lr, {
        variant: Lowered.ENode.VariableStatement,
        atomic: false,
        stackrefInit: statement.stackrefInit,
        name: {
          mangledName: name,
          prettyName: name,
          wasMangled: false,
        },
        intrinsicTakeAddrOfValue: statement.intrinsicTakeAddrOfValue,
        type: lowerTypeUse(lr, variableSymbol.type),
        value: value,
        variableContext: variableSymbol.variableContext,
        sourceloc: statement.sourceloc,
      });
      return [...flattened, sId];
    }

    case Semantic.ENode.IfStatement: {
      const [s, sId] = Lowered.addStatement<Lowered.Statement>(lr, {
        variant: Lowered.ENode.IfStatement,
        condition: lowerExprAndWrapFlattenedStatements(
          lr,
          statement.condition,
          instanceInfo
        )[1],
        thenBlock: lowerBlockScope(lr, statement.thenBlock, instanceInfo),
        elseIfs: statement.elseIfs.map((e) => ({
          condition: lowerExprAndWrapFlattenedStatements(
            lr,
            e.condition,
            instanceInfo
          )[1],
          thenBlock: lowerBlockScope(lr, e.thenBlock, instanceInfo),
        })),
        else:
          statement.else && lowerBlockScope(lr, statement.else, instanceInfo),
        sourceloc: statement.sourceloc,
      });
      return [sId];
    }

    case Semantic.ENode.ForStatement: {
      const [_, sId] = Lowered.addStatement<Lowered.ForStatement>(lr, {
        variant: Lowered.ENode.ForStatement,
        initStatements: statement.initStatement
          ? lowerStatement(lr, statement.initStatement, instanceInfo)
          : [],
        loopCondition: statement.loopCondition
          ? lowerExprAndWrapFlattenedStatements(
              lr,
              statement.loopCondition,
              instanceInfo
            )[1]
          : null,
        loopIncrement: statement.loopIncrement
          ? lowerExprAndWrapFlattenedStatements(
              lr,
              statement.loopIncrement,
              instanceInfo
            )[1]
          : null,
        body: lowerBlockScope(lr, statement.body, instanceInfo),
        sourceloc: statement.sourceloc,
      });
      return [sId];
    }

    case Semantic.ENode.ForEachStatement: {
      const semanticForeachStmt = statement as Semantic.ForEachStatement;
      const arrayType = lr.sr.typeDefNodes.get(
        lr.sr.typeUseNodes.get(
          lr.sr.exprNodes.get(semanticForeachStmt.arrayExpr).type
        ).type
      );
      assert(
        arrayType.variant === Semantic.ENode.FixedArrayDatatype ||
          arrayType.variant === Semantic.ENode.DynamicArrayDatatype
      );
      // Lowered once: the statements the iterable hoists (an `attempt`'s
      // labels, its side effects) must come out once.
      const flattenedArrayStatements: Lowered.StatementId[] = [];
      const [loweredArray, loweredArrayId] = lowerExpr(
        lr,
        semanticForeachStmt.arrayExpr,
        flattenedArrayStatements,
        instanceInfo
      );
      const [_arrayVar, arrayVarId] = storeInTempVarAndGet(
        lr,
        loweredArray.type,
        loweredArrayId,
        semanticForeachStmt.sourceloc,
        flattenedArrayStatements
      );

      const intTypeUse = lowerTypeUse(
        lr,
        makePrimitiveAvailable(
          lr.sr,
          EPrimitive.int,
          EDatatypeMutability.Const,
          semanticForeachStmt.sourceloc
        )
      );
      const boolTypeUse = lowerTypeUse(
        lr,
        makePrimitiveAvailable(
          lr.sr,
          EPrimitive.bool,
          EDatatypeMutability.Const,
          semanticForeachStmt.sourceloc
        )
      );
      const indexVarName = makeTempName();
      const indexName = {
        prettyName: indexVarName,
        mangledName: indexVarName,
        wasMangled: false,
      };

      const [_indexInitStmt, indexInitStmtId] =
        Lowered.addStatement<Lowered.VariableStatement>(lr, {
          variant: Lowered.ENode.VariableStatement,
          atomic: false,
          stackrefInit: null,
          name: indexName,
          type: intTypeUse,
          variableContext: EVariableContext.FunctionLocal,
          intrinsicTakeAddrOfValue: false,
          value: Lowered.addExpr(lr, {
            variant: Lowered.ENode.LiteralExpr,
            literal: { type: EPrimitive.int, value: 0n, unit: null },
            type: intTypeUse,
          })[1],
          sourceloc: semanticForeachStmt.sourceloc,
        });

      const indexSymbolExpr = Lowered.addExpr(lr, {
        variant: Lowered.ENode.SymbolValueExpr,
        name: indexName,
        type: intTypeUse,
      })[1];

      // An atomic array (S5-9, S5-C3): every step is one operation under the
      // array's lock that checks the length again and copies the element out,
      // so the loop ends where the array ends at that step, never reads past
      // it, and the body runs without the lock.
      const atomicElement =
        arrayType.variant === Semantic.ENode.DynamicArrayDatatype &&
        arrayType.atomic
          ? storeInTempVarAndGet(
              lr,
              lowerTypeUse(lr, arrayType.datatype),
              null,
              semanticForeachStmt.sourceloc,
              flattenedArrayStatements
            )[1]
          : null;

      const loopConditionExpr =
        atomicElement !== null
          ? makeIntrinsicCall(
              lr,
              "HZSTD_ATOMIC_ARRAY_NEXT",
              [
                currentContextPointer(
                  lr,
                  "A loop over an atomic array",
                  semanticForeachStmt.sourceloc
                ),
                arrayVarId,
                indexSymbolExpr,
                atomicElement,
              ],
              boolTypeUse
            )[1]
          : Lowered.addExpr(lr, {
              variant: Lowered.ENode.BinaryExpr,
              left: indexSymbolExpr,
              operation: EBinaryOperation.LessThan,
              right:
                arrayType.variant === Semantic.ENode.DynamicArrayDatatype
                  ? Lowered.addExpr(lr, {
                      variant: Lowered.ENode.MemberAccessExpr,
                      expr: arrayVarId,
                      memberName: "length",
                      requiresDeref: false,
                      type: intTypeUse,
                    })[1]
                  : Lowered.addExpr(lr, {
                      variant: Lowered.ENode.LiteralExpr,
                      literal: {
                        type: EPrimitive.int,
                        value: (arrayType as Semantic.FixedArrayDatatypeDef)
                          .length,
                        unit: null,
                      },
                      type: intTypeUse,
                    })[1],
              plainResultType: lr.typeUseNodes.get(boolTypeUse).type,
              type: boolTypeUse,
            })[1];

      const loopIncrementExpr = Lowered.addExpr(lr, {
        variant: Lowered.ENode.ExprAssignmentExpr,
        target: indexSymbolExpr,
        assignRefTarget: false,
        type: intTypeUse,
        value: Lowered.addExpr(lr, {
          variant: Lowered.ENode.BinaryExpr,
          left: indexSymbolExpr,
          operation: EBinaryOperation.Add,
          plainResultType: lr.typeUseNodes.get(intTypeUse).type,
          right: Lowered.addExpr(lr, {
            variant: Lowered.ENode.LiteralExpr,
            literal: { type: EPrimitive.int, value: 1n, unit: null },
            type: intTypeUse,
          })[1],
          type: intTypeUse,
        })[1],
      })[1];

      const bodyScope = lr.sr.blockScopeNodes.get(semanticForeachStmt.body);
      const bodyStatements: Lowered.StatementId[] = [];

      const loopVariable = lr.sr.symbolNodes.get(
        semanticForeachStmt.loopVariable
      ) as Semantic.VariableSymbol;
      assert(loopVariable.type);

      const flattened = [] as Lowered.StatementId[];

      const loopVarType = lowerTypeUse(lr, arrayType.datatype);
      let loopVariableName = loopVariable.name;
      let loopVariableValue =
        atomicElement ??
        Lowered.addExpr(lr, {
          variant: Lowered.ENode.ArraySubscriptExpr,
          expr: arrayVarId,
          index: indexSymbolExpr,
          type: loopVarType,
        })[1];
      // A deep reactive array's elements are Reactive<T> cells (see
      // Elaborate.ts's matching peel of the loop variable's declared type)
      // -- read through however many layers deep that goes so the body sees
      // a plain, already-read value.
      loopVariableValue = lowerForEachElementRead(
        lr,
        loopVariableValue,
        arrayType.datatype,
        semanticForeachStmt.sourceloc
      );
      if (loopVariable.requiresHoisting) {
        const original = storeInTempVarAndGet(
          lr,
          lr.exprNodes.get(loopVariableValue).type,
          loopVariableValue,
          null,
          flattened
        )[1];
        loopVariableValue = makeIntrinsicCall(
          lr,
          "HZSTD_HOIST",
          [
            Lowered.addExpr(lr, {
              variant: Lowered.ENode.DatatypeAsValueExpr,
              type: lowerTypeUse(lr, loopVariable.type),
            })[1],
            original,
          ],
          lowerTypeUse(lr, loopVariable.type)
        )[1];
        loopVariableName = "*" + loopVariableName;
      }

      flattened.push(
        Lowered.addStatement<Lowered.VariableStatement>(lr, {
          variant: Lowered.ENode.VariableStatement,
          atomic: false,
          stackrefInit: null,
          name: {
            prettyName: loopVariableName,
            mangledName: loopVariableName,
            wasMangled: false,
          },
          type: lowerTypeUse(lr, loopVariable.type!),
          variableContext: loopVariable.variableContext,
          intrinsicTakeAddrOfValue: false,
          value: loopVariableValue,
          sourceloc: semanticForeachStmt.sourceloc,
        })[1]
      );

      bodyStatements.push(...flattened);

      if (semanticForeachStmt.indexVariable) {
        const indexVariable = lr.sr.symbolNodes.get(
          semanticForeachStmt.indexVariable
        ) as Semantic.VariableSymbol;
        bodyStatements.push(
          Lowered.addStatement<Lowered.VariableStatement>(lr, {
            variant: Lowered.ENode.VariableStatement,
            atomic: false,
            stackrefInit: null,
            name: {
              prettyName: indexVariable.name,
              mangledName: indexVariable.name,
              wasMangled: false,
            },
            type: intTypeUse,
            variableContext: indexVariable.variableContext,
            value: indexSymbolExpr,
            intrinsicTakeAddrOfValue: false,
            sourceloc: semanticForeachStmt.sourceloc,
          })[1]
        );
      }

      for (const stmt of bodyScope.statements) {
        bodyStatements.push(...lowerStatement(lr, stmt, instanceInfo));
      }

      const [_lowerBody, lowerBodyId] = Lowered.addBlockScope(lr, {
        definesVariables: true,
        statements: bodyStatements,
        emittedExpr: bodyScope.emittedExpr
          ? lowerExpr(
              lr,
              bodyScope.emittedExpr,
              bodyStatements,
              instanceInfo
            )[1]
          : Lowered.addExpr(lr, {
              variant: Lowered.ENode.LiteralExpr,
              literal: { type: EPrimitive.none, value: "" },
              type: lowerTypeUse(lr, makeVoidType(lr.sr)),
            })[1],
      });

      return [
        ...flattenedArrayStatements,
        Lowered.addStatement<Lowered.ForStatement>(lr, {
          variant: Lowered.ENode.ForStatement,
          initStatements: [indexInitStmtId],
          loopCondition: loopConditionExpr,
          loopIncrement: loopIncrementExpr,
          body: lowerBodyId,
          sourceloc: semanticForeachStmt.sourceloc,
        })[1],
      ];
    }

    case Semantic.ENode.WhileStatement: {
      const [s, sId] = Lowered.addStatement<Lowered.Statement>(lr, {
        variant: Lowered.ENode.WhileStatement,
        condition: lowerExprAndWrapFlattenedStatements(
          lr,
          statement.condition,
          instanceInfo
        )[1],
        thenBlock: lowerBlockScope(lr, statement.thenBlock, instanceInfo),
        sourceloc: statement.sourceloc,
      });
      return [sId];
    }

    case Semantic.ENode.ExprStatement: {
      const flattened: Lowered.StatementId[] = [];
      const loweredExprId = lowerExpr(
        lr,
        statement.expr,
        flattened,
        instanceInfo
      )[1];
      const loweredExpr = lr.exprNodes.get(loweredExprId);

      // Elide pure compile-time placeholders like static_print, which lower to a literal none.
      // Keep all other expressions (including side-effecting calls that return none).
      if (
        loweredExpr.variant === Lowered.ENode.LiteralExpr &&
        loweredExpr.literal.type === EPrimitive.none
      ) {
        return flattened;
      }

      const [s, sId] = Lowered.addStatement<Lowered.Statement>(lr, {
        variant: Lowered.ENode.ExprStatement,
        expr: loweredExprId,
        sourceloc: statement.sourceloc,
      });
      return [...flattened, sId];
    }

    case Semantic.ENode.ReturnStatement: {
      const flattened: Lowered.StatementId[] = [];
      const value = statement.expr
        ? lowerExpr(lr, statement.expr, flattened, instanceInfo)[1]
        : null;
      const [s, sId] = Lowered.addStatement<Lowered.Statement>(lr, {
        variant: Lowered.ENode.ReturnStatement,
        expr: value,
        sourceloc: statement.sourceloc,
      });
      return [...flattened, sId];
    }

    case Semantic.ENode.BreakStatement: {
      return [
        Lowered.addStatement<Lowered.BreakStatement>(lr, {
          variant: Lowered.ENode.BreakStatement,
          sourceloc: statement.sourceloc,
        })[1],
      ];
    }

    case Semantic.ENode.ContinueStatement: {
      return [
        Lowered.addStatement<Lowered.ContinueStatement>(lr, {
          variant: Lowered.ENode.ContinueStatement,
          sourceloc: statement.sourceloc,
        })[1],
      ];
    }

    case Semantic.ENode.InlineCStatement: {
      return [
        Lowered.addStatement<Lowered.InlineCStatement>(lr, {
          variant: Lowered.ENode.InlineCStatement,
          value: statement.value,
          sourceloc: statement.sourceloc,
        })[1],
      ];
    }

    case Semantic.ENode.RaiseStatement: {
      const semanticExpr = lr.sr.exprNodes.get(statement.expr);

      const attemptExpr = lr.sr.exprNodes.get(statement.toAttemptExpr);
      assert(attemptExpr.variant === Semantic.ENode.AttemptExpr);

      const flattened: Lowered.StatementId[] = [];
      const loweredExpr = lowerExpr(
        lr,
        statement.expr,
        flattened,
        instanceInfo
      );

      let resultExpr = loweredExpr[1];

      const loweredErrorUnionType = lowerTypeUse(
        lr,
        attemptExpr.errorResultType
      );

      if (attemptExpr.errorResultTypeIsUnion) {
        const targetUnionUse = lr.sr.typeUseNodes.get(
          attemptExpr.errorResultType
        );
        const targetUnionDef = lr.sr.typeDefNodes.get(targetUnionUse.type);
        assert(targetUnionDef.variant === Semantic.ENode.UntaggedUnionDatatype);
        const targetIndex = targetUnionDef.members.findIndex(
          (m) => m === semanticExpr.type
        );
        assert(targetIndex !== -1);

        resultExpr = Lowered.addExpr(lr, {
          variant: Lowered.ENode.ValueToUnionCastExpr,
          expr: resultExpr,
          index: targetIndex,
          optimizeExprToNullptr: shouldBeOptimizedToNullptr(
            lr,
            loweredErrorUnionType,
            semanticExpr.type
          ),
          type: loweredErrorUnionType,
        })[1];
      }

      return [
        ...flattened,
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.ExprStatement,
          expr: Lowered.addExpr(lr, {
            variant: Lowered.ENode.ExprAssignmentExpr,
            assignRefTarget: false,
            target: Lowered.addExpr(lr, {
              variant: Lowered.ENode.SymbolValueExpr,
              name: {
                mangledName: attemptExpr.errorResultVarname,
                prettyName: attemptExpr.errorResultVarname,
                wasMangled: false,
              },
              type: loweredErrorUnionType,
            })[1],
            value: resultExpr,
            type: loweredErrorUnionType,
          })[1],
          sourceloc: statement.sourceloc,
        })[1],
        Lowered.addStatement(lr, {
          variant: Lowered.ENode.LabelJumpStatement,
          labelName: attemptExpr.errorLabel,
          sourceloc: statement.sourceloc,
        })[1],
      ];
    }

    default:
      throw new InternalError("Unhandled case: ");
  }
}

function lowerBlockScope(
  lr: Lowered.Module,
  semanticScopeId: Semantic.BlockScopeId,
  instanceInfo: InstanceInfo
): Lowered.BlockScopeId {
  const blockScope = lr.sr.blockScopeNodes.get(semanticScopeId);
  assert(blockScope.variant === Semantic.ENode.BlockScope);

  // If the scope contains a while loop with a let binding, we have to remove the value from initialization (was too hard in collection and elaboration)
  if (blockScope.statements.length === 2) {
    const first = lr.sr.statementNodes.get(blockScope.statements[0]);
    const second = lr.sr.statementNodes.get(blockScope.statements[1]);
    if (
      first.variant === Semantic.ENode.VariableStatement &&
      second.variant === Semantic.ENode.WhileStatement &&
      second.isLetBinding
    ) {
      // Yes it is one, strip it now
      first.value = null;
    }
  }

  // If the scope contains an if statement with a let binding, we have to remove the value from initialization (was too hard in collection and elaboration)
  if (blockScope.statements.length === 2) {
    const first = lr.sr.statementNodes.get(blockScope.statements[0]);
    const second = lr.sr.statementNodes.get(blockScope.statements[1]);
    if (
      first.variant === Semantic.ENode.VariableStatement &&
      second.variant === Semantic.ENode.IfStatement &&
      second.isLetBinding
    ) {
      // Yes it is one, strip it now
      first.value = null;
    }
  }

  if (
    blockScope.emittedExpr === null &&
    blockScope.statements.length === 2 &&
    lr.sr.statementNodes.get(blockScope.statements[1]).variant ===
      Semantic.ENode.ForStatement
  ) {
    // If this is a block scope of the form
    // ({
    //   <some-statement>
    //   for (<some-statement>; <>; <>) {}
    // })
    // Then it is the scope, that was used for the for loop. It was used for elaboration and type checking.
    // Then we must remove this scope and only lower the for loop itself, because we no longer need the
    // duplicated <some-statement>.
    // Since we can't directly return a statement instead of a block scope, we return an empty scope
    // and let the optimization logic remove the scope because it's redundant.
    return Lowered.addBlockScope(lr, {
      definesVariables: false,
      emittedExpr: null,
      statements: lowerStatement(lr, blockScope.statements[1], instanceInfo),
    })[1];
  }

  let containsVariables = false;
  const statements: Lowered.StatementId[] = [];

  // undefined = no return, null = return nothing, expr = return expr
  let returnedExpr: Lowered.ExprId | null | undefined;
  let returnedSourceloc: SourceLoc = null;
  // Set once a break/continue has been emitted in this scope. Unlike a return,
  // these are emitted in place (they jump within the enclosing loop, so there is
  // nothing to hoist to the end of the scope), but everything following them in
  // the same scope is just as unreachable and gets stripped the same way.
  let jumpedOutOfScope = false;
  let firstStrippedStatement = null as SourceLoc | null;
  let lastStrippedStatement = null as SourceLoc | null;

  const usesDefer = false;

  for (const s of blockScope.statements) {
    const statement = lr.sr.statementNodes.get(s);
    if (statement.variant === Semantic.ENode.VariableStatement) {
      containsVariables = true;
    }

    for (const statementId of lowerStatement(lr, s, instanceInfo)) {
      const innerStatement = lr.statementNodes.get(statementId);

      if (returnedExpr !== undefined || jumpedOutOfScope) {
        // We have already returned or jumped out of this scope, but have more stuff,
        // so remember what code is stripped for the warning
        if (!firstStrippedStatement) {
          firstStrippedStatement = innerStatement.sourceloc;
        }
        lastStrippedStatement = innerStatement.sourceloc;
        continue; // Don't push
      }

      if (
        innerStatement.variant === Lowered.ENode.BreakStatement ||
        innerStatement.variant === Lowered.ENode.ContinueStatement
      ) {
        // Emitted in place (it is a jump inside the enclosing loop), but it ends
        // this scope: anything after it is unreachable.
        jumpedOutOfScope = true;
        statements.push(statementId);
        continue;
      }

      if (innerStatement.variant === Lowered.ENode.ReturnStatement) {
        // If we find a return statement, store the returned expression separately, and strip everything after
        returnedSourceloc = innerStatement.sourceloc;
        if (innerStatement.expr) {
          // Only store in extra variable if necessary
          const thisReturnedExpression = lr.exprNodes.get(innerStatement.expr);
          if (
            thisReturnedExpression.variant === Lowered.ENode.SymbolValueExpr ||
            !usesDefer
          ) {
            returnedExpr = innerStatement.expr;
          } else {
            returnedExpr = storeInTempVarAndGet(
              lr,
              lr.exprNodes.get(innerStatement.expr).type,
              innerStatement.expr,
              innerStatement.sourceloc,
              statements
            )[1];
          }
        } else {
          returnedExpr = null;
        }
        continue; // do not push the normal return statement
      }

      statements.push(statementId);
    }
  }

  if (firstStrippedStatement && lastStrippedStatement) {
    const location: SourceLoc = {
      filename: firstStrippedStatement.filename,
      start: firstStrippedStatement.start,
      end: lastStrippedStatement.end,
    };
    printWarningMessage(
      "Dead code detected and stripped",
      location,
      HazeErrorCode.DeadCodeDetectedAndStripped
    );
  }

  assert(blockScope.emittedExpr !== -1);
  const emitted = lowerExpr(
    lr,
    blockScope.emittedExpr,
    statements,
    instanceInfo
  )[1];

  if (returnedExpr !== undefined) {
    statements.push(
      Lowered.addStatement(lr, {
        variant: Lowered.ENode.ReturnStatement,
        expr: returnedExpr,
        // The original return's location, not null: this is the statement the
        // returned expression is emitted under, and when the expression is
        // not just a symbol read (it is evaluated right here, in the emitted
        // return), it is the only #line any runtime call inside it -- an
        // allocation, a panic -- can be attributed to. A null here made the
        // line table count on from whatever statement came before.
        sourceloc: returnedSourceloc,
      })[1]
    );
  }

  // Flatten block scopes that don't define variables to remove redundant scopes and make code more readable
  const flattenedStatements: Lowered.StatementId[] = [];
  for (const s of statements) {
    const statement = lr.statementNodes.get(s);
    if (statement.variant === Lowered.ENode.ExprStatement) {
      const expr = lr.exprNodes.get(statement.expr);
      if (expr.variant === Lowered.ENode.BlockScopeExpr) {
        const blockScope = lr.blockScopeNodes.get(expr.block);

        // If the ExprStatement (doesnt yield a value) contains a block scope, eliminate the
        // block scope's yield if possible
        if (blockScope.emittedExpr) {
          const expr = lr.exprNodes.get(blockScope.emittedExpr);
          if (
            expr.variant === Lowered.ENode.LiteralExpr &&
            expr.literal.type === EPrimitive.none
          ) {
            blockScope.emittedExpr = null;
          }
        }

        // Flatten trivial scopes
        if (!(blockScope.definesVariables || blockScope.emittedExpr)) {
          flattenedStatements.push(...blockScope.statements);
          continue;
        }
      }
    }
    flattenedStatements.push(s);
  }

  const [_, scopeId] = Lowered.addBlockScope<Lowered.BlockScope>(lr, {
    statements: flattenedStatements,
    definesVariables: containsVariables,
    emittedExpr: emitted,
  });
  return scopeId;
}

// export function mangleParameterNames(sr: SemanticResult, functionSymbolId: Semantic.Id) {
//   const functionSymbol = sr.nodes.get(functionSymbolId);
//   assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
//   const semanticFtype = sr.nodes.get(functionSymbol.type);
//   assert(semanticFtype.variant === Semantic.ENode.FunctionDatatype);

//   if (functionSymbol.extern === EExternLanguage.Extern_C) {
//     return "";
//   }

//   let parameterMangling = "";
//   for (const p of semanticFtype.parameters) {
//     const pp = sr.nodes.get(p);
//     if (pp.variant === Semantic.ENode.ParameterPackDatatypeSymbol) {
//       for (const ppp of pp.parameters) {
//         const pv = sr.nodes.get(ppp);
//         assert(pv.variant === Semantic.ENode.VariableSymbol);
//         assert(pv.type);
//         parameterMangling += mangleDatatype(sr, pv.type);
//       }
//     } else {
//       parameterMangling += mangleDatatype(sr, p);
//     }
//   }
//   return parameterMangling;
// }

function lowerSymbol(lr: Lowered.Module, symbolId: Semantic.SymbolId) {
  const symbol = lr.sr.symbolNodes.get(symbolId);

  switch (symbol.variant) {
    case Semantic.ENode.FunctionSymbol: {
      if (lr.loweredFunctions.has(symbolId)) {
        return lr.loweredFunctions.get(symbolId)!;
      }
      if (symbol.noemit) {
        return;
      }

      const parameterNames: string[] = [...symbol.parameterNames];
      const functype = lr.sr.typeDefNodes.get(symbol.type);
      assert(functype.variant === Semantic.ENode.FunctionDatatype);
      const paramPackId = functype.parameters.find((p) => {
        const ppt = lr.sr.typeUseNodes.get(p.type);
        const pp = lr.sr.typeDefNodes.get(ppt.type);
        return pp.variant === Semantic.ENode.ParameterPackDatatype;
      });
      if (paramPackId) {
        const paramPackt = lr.sr.typeUseNodes.get(paramPackId.type);
        const paramPack = lr.sr.typeDefNodes.get(paramPackt.type);
        assert(paramPack.variant === Semantic.ENode.ParameterPackDatatype);
        parameterNames.pop();
        for (const p of paramPack.parameters || []) {
          const pp = lr.sr.symbolNodes.get(p);
          assert(pp.variant === Semantic.ENode.VariableSymbol);
          parameterNames.push(pp.name);
        }
      }

      const originalFuncType = lr.sr.typeDefNodes.get(symbol.type);
      assert(originalFuncType.variant === Semantic.ENode.FunctionDatatype);

      // The parameter list with the pack (if any) replaced by its elements,
      // so that it lines up with `parameterNames` above. The lowered function
      // type expands the pack the same way (see lowerTypeDef), and the
      // trampoline below indexes parameters by name position.
      const expandedParameters: {
        optional: boolean;
        type: Semantic.TypeUseId;
      }[] = [];
      for (const p of originalFuncType.parameters) {
        const pp = lr.sr.typeDefNodes.get(lr.sr.typeUseNodes.get(p.type).type);
        if (pp.variant === Semantic.ENode.ParameterPackDatatype) {
          for (const packParam of pp.parameters || []) {
            const sym = lr.sr.symbolNodes.get(packParam);
            assert(sym.variant === Semantic.ENode.VariableSymbol);
            assert(sym.type);
            expandedParameters.push({ optional: false, type: sym.type });
          }
        } else {
          expandedParameters.push(p);
        }
      }
      assert(expandedParameters.length === parameterNames.length);

      const hoistedParams = new Set<Semantic.VariableSymbol>();
      for (const param of symbol.parameterSymbols) {
        const sym = lr.sr.symbolNodes.get(param);
        assert(sym.variant === Semantic.ENode.VariableSymbol);
        if (sym.requiresHoisting) {
          const i = parameterNames.findIndex((n) => n === sym.name);
          assert(i !== -1);
          parameterNames[i] = `__hz_${parameterNames[i]}_unhoisted`;
          hoistedParams.add(sym);
        }
      }

      const mainFuncParameters = [...expandedParameters];
      const mainFuncParameterNames = [...parameterNames];
      const trampolineFuncParameters = [...expandedParameters];
      const trampolineFuncParameterNames = [...parameterNames];

      let envType: Lowered.EnvBlockType = null;
      let makeTrampoline = false;
      let methodThisIsAlreadyPointer = false;
      let methodThisIsStackref = false;
      if (symbol.envType?.type === "method") {
        const loweredThisExprType = lowerTypeUse(
          lr,
          symbol.envType.thisExprType
        );
        // The function's own 'this' parameter is forced non-inline. For
        // struct/array receivers that actually yields a pointer in C; for
        // struct-backed primitive receivers (e.g. 'str') it stays by-value,
        // since primitives are never pointer-wrapped (see lowerTypeUse).
        methodThisIsAlreadyPointer = lr.typeUseNodes.get(
          Lowered.resolveAlias(lr, loweredThisExprType)
        ).pointer;
        methodThisIsStackref = lr.typeUseNodes.get(
          Lowered.resolveAlias(lr, loweredThisExprType)
        ).stackref;
        envType = {
          type: "method",
          thisExprType: loweredThisExprType,
        };
        mainFuncParameterNames.unshift("this");
        mainFuncParameters.unshift({
          optional: false,
          type: symbol.envType.thisExprType,
        });
        trampolineFuncParameterNames.unshift("__hz_env");
        trampolineFuncParameters.unshift({
          optional: false,
          type: lr.sr.b.cptrType(),
        });
        makeTrampoline = true;
      } else if (symbol.envType?.type === "lambda") {
        envType = {
          type: "lambda",
          captures: symbol.envType.captures.map((c) => ({
            name: c.name,
            type: lowerTypeUse(lr, c.type),
            byValue: c.byValue,
          })),
        };
        for (let i = symbol.envType.captures.length - 1; i >= 0; i--) {
          let name = symbol.envType.captures[i].name;
          if (symbol.envType.captures[i].byValue) {
            // The env slot points at the copy; the parameter is `T *name`.
            name = "*" + name;
          }
          mainFuncParameterNames.unshift(name);
          mainFuncParameters.unshift({
            optional: false,
            type: symbol.envType.captures[i].type,
          });
        }
        trampolineFuncParameterNames.unshift("__hz_env");
        trampolineFuncParameters.unshift({
          optional: false,
          type: lr.sr.b.cptrType(),
        });
        makeTrampoline = true;
      }

      // A C function (`extern C` without a Haze body) keeps its C
      // signature; every function with a Haze body, `extern C` ones included,
      // takes the caller's context first (Axiom C209, C401, C402). The
      // function's type says which (Semantic.FunctionDatatypeDef.externC).
      const externC = originalFuncType.externC;
      const collected = lr.sr.cc.symbolNodes.get(
        symbol.originalCollectedFunction
      );
      if (
        collected.variant !== Collect.ENode.FunctionSymbol ||
        externC !== isCFunction(collected)
      ) {
        throw new InternalError(
          `The function type of '${symbol.name}' and its declaration disagree on whether it is a C function`,
          symbol.sourceloc ?? undefined
        );
      }
      if (externC && makeTrampoline) {
        throw new InternalError(
          `An 'extern C' function cannot be a method or a closure: '${symbol.name}'`,
          symbol.sourceloc ?? undefined
        );
      }
      const newFuncType = makeRawFunctionDatatypeAvailable(lr.sr, {
        parameters: mainFuncParameters,
        returnType: originalFuncType.returnType,
        sourceloc: symbol.sourceloc,
        requires: {
          final: originalFuncType.requires.final,
          pure: originalFuncType.requires.pure,
          noreturn: originalFuncType.requires.noreturn,
          noreturnIf: originalFuncType.requires.noreturnIf,
        },
        vararg: false,
        externC: externC,
      });

      const monomorphized = Semantic.isSymbolMonomorphized(lr.sr, symbolId);
      const exported = Semantic.isSymbolExported(lr.sr, symbolId);

      // Normal function
      const [f, fId] = Lowered.addFunction<Lowered.FunctionSymbol>(lr, {
        variant: Lowered.ENode.FunctionSymbol,
        name: Semantic.makeNameSetSymbol(lr.sr, symbolId),
        parameterNames: mainFuncParameterNames,
        type: lowerTypeDef(lr, newFuncType),
        noreturn: originalFuncType.requires.noreturn,
        envType: envType,
        closureTrampoline: null,
        isClosureTrampolineFor: null,
        isLibraryLocal:
          monomorphized ||
          (!exported &&
            symbol.extern !== EExternLanguage.Extern_C &&
            symbol.scope !== null),
        // `exported` above (Semantic.isSymbolExported) answers "does this
        // need real C linkage" -- always false for extern C, and true for
        // some non-`export` symbols like the module's own `main`. The
        // module metadata table needs the literal Haze `export` keyword
        // instead (true for both `export fn` and `export extern C fn`).
        exported: symbol.export,
        scope: null,
        sourceloc: symbol.sourceloc,
        externLanguage: symbol.extern,
      });
      lr.loweredFunctions.set(symbolId, fId);

      // console.log("Func ", f.name.mangledName, symbol.envType);

      const remainingInstances = new Set(symbol.createsInstanceIds);
      symbol.returnsInstanceIds.forEach((i) => remainingInstances.delete(i));

      if (makeTrampoline) {
        const name = Semantic.makeNameSetSymbol(lr.sr, symbolId);
        name.mangledName += "_trampoline";
        name.prettyName += "_trampoline";
        const [trampoline, trampolineId] =
          Lowered.addFunction<Lowered.FunctionSymbol>(lr, {
            variant: Lowered.ENode.FunctionSymbol,
            name: name,
            parameterNames: trampolineFuncParameterNames,
            // `(hzstd_context_t *__hz_ctx, void *__hz_env, params...)`: it
            // hands its context on to the native function.
            type: lowerTypeDef(
              lr,
              makeRawFunctionDatatypeAvailable(lr.sr, {
                parameters: trampolineFuncParameters,
                returnType: originalFuncType.returnType,
                sourceloc: symbol.sourceloc,
                requires: {
                  final: originalFuncType.requires.final,
                  pure: originalFuncType.requires.pure,
                  noreturn: originalFuncType.requires.noreturn,
                  noreturnIf: originalFuncType.requires.noreturnIf,
                },
                vararg: false,
                externC: false,
              })
            ),
            noreturn: originalFuncType.requires.noreturn,
            envType: envType,
            closureTrampoline: null,
            isClosureTrampolineFor: null,
            isLibraryLocal:
              monomorphized ||
              (!exported &&
                symbol.extern !== EExternLanguage.Extern_C &&
                symbol.scope !== null),
            exported: false,
            scope: null,
            sourceloc: symbol.sourceloc,
            externLanguage: symbol.extern,
          });
        f.closureTrampoline = trampolineId;
        trampoline.isClosureTrampolineFor = fId;

        if (symbol.scope) {
          const statements: Lowered.StatementId[] = [];
          if (envType?.type === "method") {
            if (methodThisIsStackref) {
              // `stackref fn` bound as a callable: the env holds a heap copy
              // of the receiver's stackref (still checked on every use).
              statements.push(
                Lowered.addStatement(lr, {
                  variant: Lowered.ENode.InlineCStatement,
                  sourceloc: f.sourceloc,
                  value:
                    "hzstd_stackref_t this = *(hzstd_stackref_t*)__hz_env;",
                })[1]
              );
            } else if (methodThisIsAlreadyPointer) {
              // The env *is* the receiver pointer: a ref, or the checked
              // `.ptr` of a stackref callable's env (§12.4). No block.
              statements.push(
                Lowered.addStatement(lr, {
                  variant: Lowered.ENode.InlineCStatement,
                  sourceloc: f.sourceloc,
                  value: "void* this = __hz_env;",
                })[1]
              );
            } else {
              statements.push(
                Lowered.addStatement(lr, {
                  variant: Lowered.ENode.VariableStatement,
                  atomic: false,
                  stackrefInit: null,
                  sourceloc: f.sourceloc,
                  name: {
                    mangledName: "this",
                    prettyName: "this",
                    wasMangled: false,
                  },
                  type: envType.thisExprType,
                  variableContext: EVariableContext.FunctionLocal,
                  intrinsicTakeAddrOfValue: false,
                  value: makeIntrinsicCall(
                    lr,
                    "HZSTD_ENV_BLOCK_GET_THIS",
                    [
                      Lowered.addExpr(lr, {
                        variant: Lowered.ENode.DatatypeAsValueExpr,
                        type: envType.thisExprType,
                      })[1],
                      Lowered.addExpr(lr, {
                        variant: Lowered.ENode.SymbolValueExpr,
                        type: lowerTypeUse(lr, lr.sr.b.cptrType()),
                        name: {
                          mangledName: "__hz_env",
                          prettyName: "__hz_env",
                          wasMangled: false,
                        },
                      })[1],
                    ],
                    envType.thisExprType
                  )[1],
                })[1]
              );
            }
            const args: Lowered.ExprId[] = [];
            for (let i = 0; i < parameterNames.length; i++) {
              args.push(
                Lowered.addExpr(lr, {
                  variant: Lowered.ENode.SymbolValueExpr,
                  type: lowerTypeUse(lr, expandedParameters[i].type),
                  name: {
                    mangledName: parameterNames[i],
                    prettyName: parameterNames[i],
                    wasMangled: false,
                  },
                })[1]
              );
            }
            statements.push(
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.ReturnStatement,
                sourceloc: f.sourceloc,
                expr: Lowered.addExpr(lr, {
                  variant: Lowered.ENode.ExprCallExpr,
                  context: contextParameter(lr),
                  arguments: [
                    Lowered.addExpr(lr, {
                      variant: Lowered.ENode.SymbolValueExpr,
                      type: envType.thisExprType,
                      name: {
                        mangledName: "this",
                        prettyName: "this",
                        wasMangled: false,
                      },
                    })[1],
                    ...args,
                  ],
                  expr: Lowered.addExpr(lr, {
                    variant: Lowered.ENode.SymbolValueExpr,
                    type: lowerTypeUse(lr, lr.sr.b.cptrType()),
                    name: f.name,
                  })[1],
                  type: lowerTypeUse(lr, lr.sr.b.voidType()),
                })[1],
              })[1]
            );
          } else if (envType?.type === "lambda") {
            const args: Lowered.ExprId[] = [];
            // The env block is one struct with a field per capture (see
            // Lowered.closureEnvStructName / CodeGenerator's emission of
            // it): a by-value capture's field IS the copy, so the lambda
            // gets its address; a shared capture's field is the pointer.
            const envStruct = Lowered.closureEnvStructName(f.name);
            envType.captures.forEach((c, i) => {
              statements.push(
                Lowered.addStatement(lr, {
                  variant: Lowered.ENode.InlineCStatement,
                  sourceloc: f.sourceloc,
                  value: c.byValue
                    ? `void* ${c.name} = &((${envStruct}*)__hz_env)->c${i};`
                    : `void* ${c.name} = ((${envStruct}*)__hz_env)->c${i};`,
                })[1]
              );
              args.push(
                Lowered.addExpr(lr, {
                  variant: Lowered.ENode.SymbolValueExpr,
                  type: lowerTypeUse(lr, lr.sr.b.cptrType()),
                  name: {
                    mangledName: c.name,
                    prettyName: c.name,
                    wasMangled: false,
                  },
                })[1]
              );
            });
            for (let i = 0; i < parameterNames.length; i++) {
              args.push(
                Lowered.addExpr(lr, {
                  variant: Lowered.ENode.SymbolValueExpr,
                  type: lowerTypeUse(lr, expandedParameters[i].type),
                  name: {
                    mangledName: parameterNames[i],
                    prettyName: parameterNames[i],
                    wasMangled: false,
                  },
                })[1]
              );
            }
            statements.push(
              Lowered.addStatement(lr, {
                variant: Lowered.ENode.ReturnStatement,
                sourceloc: f.sourceloc,
                expr: Lowered.addExpr(lr, {
                  variant: Lowered.ENode.ExprCallExpr,
                  context: contextParameter(lr),
                  arguments: args,
                  expr: Lowered.addExpr(lr, {
                    variant: Lowered.ENode.SymbolValueExpr,
                    type: lowerTypeUse(lr, lr.sr.b.cptrType()),
                    name: f.name,
                  })[1],
                  type: lowerTypeUse(lr, lr.sr.b.voidType()),
                })[1],
              })[1]
            );
          } else {
            assert(false);
          }

          trampoline.scope = Lowered.addBlockScope(lr, {
            definesVariables: true,
            statements: statements,
            emittedExpr: null,
          })[1];
        }
      }

      const prevCaptureTypeMap = lr.currentFunctionCaptureTypeMap;
      lr.currentFunctionCaptureTypeMap = new Map();
      if (symbol.envType?.type === "lambda") {
        for (const cap of symbol.envType.captures) {
          lr.currentFunctionCaptureTypeMap.set(cap.capturedSymbol, {
            loweredType: lowerTypeUse(lr, cap.type),
            suppressHoisting: !cap.byValue,
          });
        }
      }

      const prevFunction = lr.currentFunction;
      lr.currentFunction = { name: symbol.name };
      f.scope =
        (symbol.scope &&
          lowerBlockScope(lr, symbol.scope, {
            returnedInstanceIds: symbol.returnsInstanceIds,
          })) ||
        null;
      lr.currentFunction = prevFunction;

      lr.currentFunctionCaptureTypeMap = prevCaptureTypeMap;

      if (f.scope) {
        const scope = lr.blockScopeNodes.get(f.scope);
        const statements: Lowered.StatementId[] = [];
        for (const param of hoistedParams) {
          assert(param.type);

          const paramType = lowerTypeUse(lr, param.type);

          const unhoistedName = `__hz_${param.name}_unhoisted`;
          storeInTempVarAndGet(
            lr,
            paramType,
            makeIntrinsicCall(
              lr,
              "HZSTD_HOIST",
              [
                Lowered.addExpr(lr, {
                  variant: Lowered.ENode.DatatypeAsValueExpr,
                  type: paramType,
                })[1],
                Lowered.addExpr(lr, {
                  variant: Lowered.ENode.SymbolValueExpr,
                  name: {
                    mangledName: unhoistedName,
                    prettyName: param.name,
                    wasMangled: false,
                  },
                  type: paramType,
                })[1],
              ],
              paramType
            )[1],
            null,
            statements,
            "*" + param.name
          );
        }
        scope.statements.unshift(...statements.reverse());
      }

      // Remove last "none" expression to make C simpler
      if (f.scope && Conversion.isVoidById(lr.sr, functype.returnType)) {
        const scope = lr.blockScopeNodes.get(f.scope);
        if (scope.emittedExpr) {
          const expr = lr.exprNodes.get(scope.emittedExpr);
          const exprType = lr.typeDefNodes.get(
            lr.typeUseNodes.get(expr.type).type
          );
          assert(
            exprType.variant === Lowered.ENode.PrimitiveDatatype &&
              exprType.primitive === EPrimitive.none
          );
          scope.emittedExpr = null;
        }
      }

      break;
    }

    case Semantic.ENode.TypeDefSymbol: {
      const datatypeId = symbol.datatype;
      const datatype = lr.sr.typeDefNodes.get(datatypeId);

      switch (datatype.variant) {
        case Semantic.ENode.EnumDatatype:
        case Semantic.ENode.StructDatatype: {
          if (datatype.noemit) {
            return;
          }
          lowerTypeDef(lr, datatypeId);
          break;
        }

        case Semantic.ENode.PrimitiveDatatype:
        case Semantic.ENode.FunctionDatatype:
        case Semantic.ENode.CallableDatatype: {
          lowerTypeDef(lr, datatypeId);
          break;
        }

        case Semantic.ENode.NamespaceDatatype: {
          for (const s of datatype.symbols) {
            lowerSymbol(lr, s);
          }
          break;
        }

        default:
          throw new InternalError("Unhandled variant: " + symbol.variant);
      }
      break;
    }

    case Semantic.ENode.VariableSymbol: {
      if (symbol.variableContext !== EVariableContext.Global) {
        return;
      }
      assert(false, "not implemented");
      throw new Error();
    }

    case Semantic.ENode.GlobalVariableDefinitionSymbol: {
      if (lr.loweredGlobalVariableSymbols.has(symbolId)) {
        return;
      }

      const variableSymbol = lr.sr.symbolNodes.get(symbol.variableSymbol);
      assert(variableSymbol.variant === Semantic.ENode.VariableSymbol);
      assert(variableSymbol.type);

      const name = Semantic.makeNameSetSymbol(lr.sr, symbolId);
      if (symbol.extern === EExternLanguage.Extern) {
        lr.externGlobalVariables.push({
          name: name,
          type: lowerTypeUse(lr, variableSymbol.type),
        });
        return;
      }
      const flattened: Lowered.StatementId[] = [];
      // A global's initializer is outside every function: it has no
      // context, whichever function's body happens to be lowered right now.
      const prevFunction = lr.currentFunction;
      lr.currentFunction = null;
      let value =
        symbol.value &&
        lowerExpr(lr, symbol.value, flattened, {
          returnedInstanceIds: new Set(),
        })[1];
      lr.currentFunction = prevFunction;
      if (value && variableSymbol.requiresHoisting) {
        const original = storeInTempVarAndGet(
          lr,
          lr.exprNodes.get(value).type,
          value,
          null,
          flattened
        )[1];
        value = makeIntrinsicCall(
          lr,
          "HZSTD_HOIST",
          [
            Lowered.addExpr(lr, {
              variant: Lowered.ENode.DatatypeAsValueExpr,
              type: lowerTypeUse(lr, variableSymbol.type),
            })[1],
            original,
          ],
          lowerTypeUse(lr, variableSymbol.type)
        )[1];
        name.mangledName = "*" + name.mangledName;
      }

      const [_, pId] = Lowered.addStatement<Lowered.VariableStatement>(lr, {
        variant: Lowered.ENode.VariableStatement,
        atomic: variableSymbol.atomic === true,
        stackrefInit: null,
        name: name,
        intrinsicTakeAddrOfValue: false,
        type: lowerTypeUse(lr, variableSymbol.type),
        variableContext: EVariableContext.Global,
        value: value,
        sourceloc: symbol.sourceloc,
      });
      assert(
        flattened.length === 0,
        "Global variables cannot take multi line expressions, rewrite it as scope expression: "
      );
      const storage = blockStorageOf(symbol, variableSymbol);
      if (storage !== null) {
        // Hoisting would make the field a pointer; nothing hoists a global.
        assert(!variableSymbol.requiresHoisting);
        if (storage === "task") {
          lr.loweredTaskLocals.push(pId);
        } else {
          lr.loweredThreadGlobals.push(pId);
        }
      } else {
        lr.loweredGlobalVariables.push(pId);
      }
      lr.loweredGlobalVariableSymbols.set(symbolId, pId);
      return;
    }

    default:
      throw new InternalError("Unhandled variant: " + symbol.variant);
  }
}

const print = (str: string, indent = 0) => {
  console.info(" ".repeat(indent) + str);
};

function serializeLoweredExpr(
  lr: Lowered.Module,
  exprId: Lowered.ExprId
): string {
  const expr = lr.exprNodes.get(exprId);

  switch (expr.variant) {
    case Lowered.ENode.BinaryExpr:
      return `(${serializeLoweredExpr(lr, expr.left)} ${BinaryOperationToString(
        expr.operation
      )} ${serializeLoweredExpr(lr, expr.left)})`;

    case Lowered.ENode.UnaryExpr:
      return `(${UnaryOperationToString(expr.operation)}${serializeLoweredExpr(lr, expr.expr)})`;

    case Lowered.ENode.UnionToValueCastExpr:
      return `(${lr.typeUseNodes.get(expr.type).name.prettyName})${serializeLoweredExpr(
        lr,
        expr.expr
      )}`;

    case Lowered.ENode.ValueToUnionCastExpr:
      return `(${lr.typeUseNodes.get(expr.type).name.prettyName})${serializeLoweredExpr(
        lr,
        expr.expr
      )}`;

    case Lowered.ENode.UnionToUnionCastExpr:
      return `(${serializeLoweredExpr(lr, expr.expr)} as ${
        lr.typeUseNodes.get(expr.type).name.prettyName
      })`;

    case Lowered.ENode.UnionTagCheckExpr:
      return `((${serializeLoweredExpr(lr, expr.expr)}) is union tags [${expr.tags}])`;

    case Lowered.ENode.ExplicitCastExpr: {
      const exprType = lr.typeUseNodes.get(expr.type);
      return `(${serializeLoweredExpr(lr, expr.expr)} as ${exprType.name.prettyName})`;
    }

    case Lowered.ENode.ExprCallExpr:
      return `((${serializeLoweredExpr(lr, expr.expr)})(${expr.arguments
        .map((a) => serializeLoweredExpr(lr, a))
        .join(", ")}))`;

    case Lowered.ENode.SymbolValueExpr:
      return expr.name.prettyName;

    case Lowered.ENode.BlockScopeExpr:
      return "{ ... }";

    case Lowered.ENode.StringConstructExpr:
      return `str(${serializeLoweredExpr(lr, expr.value.data)}, ${serializeLoweredExpr(
        lr,
        expr.value.length
      )})`;

    case Lowered.ENode.ArrayLiteralExpr: {
      const t = lr.typeUseNodes.get(expr.type);
      return `(${t.name.prettyName})[${expr.values
        .map((v) => serializeLoweredExpr(lr, v))
        .join(", ")}]`;
    }

    case Lowered.ENode.StringSubscriptExpr:
      return `(${serializeLoweredExpr(lr, expr.expr)})[${serializeLoweredExpr(lr, expr.index)}]`;

    case Lowered.ENode.ArraySubscriptExpr:
      return `(${serializeLoweredExpr(lr, expr.expr)})[${serializeLoweredExpr(lr, expr.index)}]`;

    case Lowered.ENode.ArraySliceExpr:
      return `(${serializeLoweredExpr(lr, expr.expr)})[${serializeLoweredExpr(
        lr,
        expr.start
      )}:${serializeLoweredExpr(lr, expr.end)}]`;

    case Lowered.ENode.StructLiteralExpr: {
      const exprType = lr.typeUseNodes.get(expr.type);
      return `${exprType.name.prettyName} { ${expr.memberAssigns
        .map((a) => `${a.name}: ${serializeLoweredExpr(lr, a.value)}`)
        .join(", ")} }`;
    }

    case Lowered.ENode.DatatypeAsValueExpr: {
      const t = lr.typeUseNodes.get(expr.type);
      return t.name.prettyName;
    }

    case Lowered.ENode.LiteralExpr: {
      const exprType = lr.typeUseNodes.get(expr.type);
      const type = lr.typeDefNodes.get(exprType.type);
      if (
        type.variant === Lowered.ENode.PrimitiveDatatype &&
        type.primitive === EPrimitive.str
      ) {
        assert(expr.literal.type === EPrimitive.str);
        return `${JSON.stringify(expr.literal.value)}`;
      }
      if (expr.literal.type === EPrimitive.cstr) {
        return `${JSON.stringify(expr.literal.value)}`;
      }
      if (expr.literal.type === EPrimitive.ccstr) {
        return `${JSON.stringify(expr.literal.value)}`;
      }
      if (expr.literal.type === EPrimitive.null) {
        return "null";
      }
      if (expr.literal.type === EPrimitive.none) {
        return "none";
      }
      if (expr.literal.type === EPrimitive.Regex) {
        return "Regex";
      }
      if (expr.literal.type === "enum") {
        return "Enum Literal";
      }
      return `${expr.literal.value}`;
    }

    case Lowered.ENode.MemberAccessExpr:
      return `(${serializeLoweredExpr(lr, expr.expr)}.${expr.memberName})`;

    case Lowered.ENode.CallableExpr: {
      const func = lr.functionNodes.get(expr.function);
      return `Callable(${func.name.prettyName})`;
    }

    case Lowered.ENode.AddressOfExpr:
      return `&${serializeLoweredExpr(lr, expr.expr)}`;

    case Lowered.ENode.DereferenceExpr:
      return `*${serializeLoweredExpr(lr, expr.expr)}`;

    case Lowered.ENode.ExprAssignmentExpr:
      return `${serializeLoweredExpr(lr, expr.target)} = ${serializeLoweredExpr(lr, expr.value)}`;

    case Lowered.ENode.AtomicOpExpr:
      return `atomic ${expr.op.kind} ${serializeLoweredExpr(lr, expr.target)}`;

    case Lowered.ENode.SizeofExpr:
      return `sizeof(${serializeLoweredExpr(lr, expr.value)})`;

    case Lowered.ENode.AlignofExpr:
      return `alignof(${serializeLoweredExpr(lr, expr.value)})`;

    default:
      throw new Error();
  }
}

export function printStatement(
  lr: Lowered.Module,
  sId: Lowered.StatementId,
  indent = 0
) {
  const s = lr.statementNodes.get(sId);

  switch (s.variant) {
    case Lowered.ENode.ExprStatement:
      print(serializeLoweredExpr(lr, s.expr) + ";", indent);
      break;

    case Lowered.ENode.InlineCStatement:
      print("__c__(" + JSON.stringify(s.value) + ")", indent);
      break;

    case Lowered.ENode.ReturnStatement:
      print(
        "return" + (s.expr ? ` ${serializeLoweredExpr(lr, s.expr)}` : "") + ";",
        indent
      );
      break;

    case Lowered.ENode.BreakStatement:
      print("break;", indent);
      break;

    case Lowered.ENode.ContinueStatement:
      print("continue;", indent);
      break;

    case Lowered.ENode.VariableStatement: {
      const type = lr.typeUseNodes.get(s.type);
      print(
        "var " +
          s.name.prettyName +
          ": " +
          type.name.prettyName +
          (s.value ? " = " + serializeLoweredExpr(lr, s.value) : "") +
          ";",
        indent
      );
      break;
    }

    case Lowered.ENode.IfStatement:
      print(`If ${serializeLoweredExpr(lr, s.condition)} {`, indent);
      printScope(lr, s.thenBlock, indent);
      for (const elseif of s.elseIfs) {
        print(
          `} else if ${serializeLoweredExpr(lr, elseif.condition)} {`,
          indent
        );
        printScope(lr, elseif.thenBlock, indent);
      }
      if (s.else) {
        print("} else {", indent);
        printScope(lr, s.else, indent);
      }
      print("}", indent);
      break;

    case Lowered.ENode.WhileStatement:
      print(`While ${serializeLoweredExpr(lr, s.condition)} {`, indent);
      printScope(lr, s.thenBlock, indent);
      print("}", indent);
      break;

    default:
      throw new Error();
  }
}

function printScope(
  lr: Lowered.Module,
  scopeId: Lowered.BlockScopeId,
  indent = 0
) {
  const scope = lr.blockScopeNodes.get(scopeId);
  for (const s of scope.statements) {
    printStatement(lr, s, indent + 4);
  }
}

function printLoweredFunction(lr: Lowered.Module, fId: Lowered.FunctionId) {
  const f = lr.functionNodes.get(fId);
  if (f.scope) {
    print(f.name.prettyName + "():");
    printScope(lr, f.scope);
    print("\n");
  } else {
    print(f.name.prettyName + "()\n");
  }
}

export function PrettyPrintLowered(lr: Lowered.Module) {
  print("C Declarations:");
  for (const d of lr.cInjections) {
    print("C Decl " + JSON.stringify(d));
  }

  print("Lowered Types:");
  for (const t of [...lr.loweredTypeDefs.values()]) {
    // printLoweredType(lr, t);
  }

  print("Lowered Functions:");
  for (const t of [...lr.loweredFunctions.values()]) {
    printLoweredFunction(lr, t);
  }
}

export function LowerModule(sr: Semantic.Context): Lowered.Module {
  const lr: Lowered.Module = {
    sr: sr,

    blockScopeNodes: new BrandedArray<Lowered.BlockScopeId, Lowered.BlockScope>(
      []
    ),
    exprNodes: new BrandedArray<Lowered.ExprId, Lowered.Expression>([]),
    functionNodes: new BrandedArray<Lowered.FunctionId, Lowered.FunctionSymbol>(
      []
    ),
    statementNodes: new BrandedArray<Lowered.StatementId, Lowered.Statement>(
      []
    ),
    typeUseNodes: new BrandedArray<Lowered.TypeUseId, Lowered.TypeUse>([]),
    typeDefNodes: new BrandedArray<Lowered.TypeDefId, Lowered.TypeDef>([]),

    cInjections: [],

    loweredTypeUses: new Map(),
    loweredTypeDefs: new Map(),
    loweredFunctionTypesByShape: new Map(),
    loweredCallablesByFunctionType: new Map(),
    loweredFunctions: new Map(),
    loweredPointers: new Map(),
    atomicElementSubstitutions: new Map(),
    atomicElementWrites: new Set(),
    loweredGlobalVariables: [],
    loweredTaskLocals: [],
    loweredThreadGlobals: [],
    externGlobalVariables: [],
    loweredGlobalVariableSymbols: new Map(),

    loweredUnionMappings: [],

    currentFunctionCaptureTypeMap: new Map(),
    currentFunction: null,
    contextTypes: null,
  };

  for (const [key, entries] of sr.elaboratedFuncdefSymbols) {
    for (const entry of entries) {
      lowerSymbol(lr, entry.result);
    }
  }
  for (const [key, entries] of sr.elaboratedStructDatatypes) {
    for (const entry of entries) {
      lowerSymbol(lr, entry.resultAsTypeDefSymbol);
    }
  }
  for (const [key, entries] of sr.elaboratedEnumSymbols) {
    for (const entry of entries) {
      lowerSymbol(lr, entry.resultAsTypeDefSymbol);
    }
  }
  for (const symbol of sr.elaboratedGlobalVariableDefinitionSymbols) {
    lowerSymbol(lr, symbol);
  }

  for (const primitive of sr.elaboratedPrimitiveTypes) {
    lowerTypeDef(lr, primitive);
  }

  for (const id of sr.cInjections) {
    const injection = sr.symbolNodes.get(id);
    assert(injection.variant === Semantic.ENode.CInjectDirectiveSymbol);
    lr.cInjections.push(injection.value);
  }

  // PrettyPrintLowered(lr);
  // RenderCollectedSymbolTree(lr);

  return lr;
}
