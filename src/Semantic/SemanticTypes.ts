import {
  HAZE_STDLIB_NAME,
  type ModuleCompiler,
} from "../ModuleCompiler/ModuleCompiler";
import { getModuleNamespaceMangledSegment } from "../shared/Config";
import {
  Collect,
  type CollectionContext,
  printCollectedExpr,
} from "../SymbolCollection/SymbolCollection";
import {
  type ASTMetaAnnotationItem,
  BinaryOperationToString,
  type EAssignmentOperation,
  type EBinaryOperation,
  EDatatypeMutability,
  EExternLanguage,
  EGlobalStorage,
  type EIncrOperation,
  EOverloadedOperator,
  type EUnaryOperation,
  type EVariableMutability,
  UnaryOperationToString,
  EStorageClass,
} from "../shared/AST";
import {
  type Brand,
  BrandedArray,
  type EMethodType,
  EPrimitive,
  type EStructCrossthread,
  type EVariableContext,
  type LiteralValue,
  type NameSet,
  primitiveToString,
  realLiteralText,
} from "../shared/common";
import {
  assert,
  CompilerError,
  InternalError,
  type SourceLoc,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { ConstraintSet } from "./Constraint";
import { SemanticElaborator } from "./Elaborate";
import { SemanticBuilder } from "./SemanticBuilder";

export namespace Semantic {
  export type SymbolId = Brand<number, "SemanticSymbol">;
  export type StatementId = Brand<number, "SemanticStatement">;
  export type ExprId = Brand<number, "SemanticExpr">;
  export type BlockScopeId = Brand<number, "SemanticBlockScope">;
  export type TypeDefId = Brand<number, "SemanticTypeDef">;
  export type TypeUseId = Brand<number, "SemanticTypeUse">;
  export type InstanceId = Brand<number, "SemanticInstance">;

  export enum EIntrinsicType {
    EmbedFileText,
    EmbedFileBinary,
    // Returns the same absolute path EmbedFileText/EmbedFileBinary already
    // resolve (relative to the module root) as a plain compile-time string,
    // with no embedding of file content at all -- see
    // Elaborate.ts's resolveEmbedArgumentPath, which both this and the two
    // above share so that resolution only happens in one place. Used by
    // embed.watchText/watchBinary to know what absolute file to re-read at
    // runtime, independent of the running process's cwd.
    EmbedFilePath,
    Unreachable,
  }

  export enum ENode {
    CInjectDirectiveSymbol,
    // Symbols
    VariableSymbol,
    GlobalVariableDefinitionSymbol,
    FunctionSymbol,
    FunctionSignature,
    StructSignature,
    TypeDefSymbol,
    IntrinsicSymbol,
    // Datatypes
    FunctionDatatype,
    DeferredFunctionDatatype,
    BlockScope,
    EnumDatatype,
    LiteralDatatype,
    TypeAliasDatatype,
    StructDatatype,
    CallableDatatype,
    ParameterPackDatatype,
    PrimitiveDatatype,
    GenericParameterDatatype,
    ReactiveDatatype,
    ShallowReactiveDatatype,
    ComputedDatatype,
    DeepDatatype,
    NamespaceDatatype,
    FixedArrayDatatype,
    DynamicArrayDatatype,
    SliceDatatype,
    UntaggedUnionDatatype,
    TaggedUnionDatatype,
    UnionTagRefDatatype,
    // Statements
    InlineCStatement,
    WhileStatement,
    IfStatement,
    ForStatement,
    ForEachStatement,
    VariableStatement,
    ExprStatement,
    BlockScopeExpr,
    ReturnStatement,
    RaiseStatement,
    BreakStatement,
    ContinueStatement,
    // Expressions
    ParenthesisExpr,
    AttemptErrorPropagationExpr,
    BinaryExpr,
    LiteralExpr,
    UnaryExpr,
    TernaryExpr,
    ExprCallExpr,
    SymbolValueExpr,
    DatatypeAsValueExpr,
    UnionTagReferenceExpr,
    SizeofExpr,
    AlignofExpr,
    ExplicitCastExpr,
    AttemptExpr,
    ValueToUnionCastExpr,
    UnionToValueCastExpr,
    UnionToUnionCastExpr,
    UnionTagCheckExpr,
    UnionMemberSelectExpr,
    MemberAccessExpr,
    CallableExpr,
    AddressOfExpr,
    DereferenceExpr,
    ExprAssignmentExpr,
    AtomicOpExpr,
    StructLiteralExpr,
    ArrayLiteralExpr,
    ArraySubscriptExpr,
    ArraySliceExpr,
    StringSubscriptExpr,
    StringConstructExpr,
    ReactiveWriteExpr,
    ReactiveReadExpr,
    ComputedReadExpr,
    PreIncrExpr,
    PostIncrExpr,
    ContextScopeExpr,
    // A tuple type (docs/tuples.md). Last, so no other variant's number moves.
    TupleDatatype,
    // Dummy
    Dummy,
  }

  export type CInjectDirectiveSymbol = {
    variant: ENode.CInjectDirectiveSymbol;
    value: string;
    sourceloc: SourceLoc;
  };

  export type VariableSymbol = {
    variant: ENode.VariableSymbol;
    name: string;
    memberOfStruct: TypeDefId | null;
    // Struct members only: declared `private`, so only code inside the struct's
    // body may name it (Elaborate.assertMemberAccessible). Absent = not private.
    private?: boolean;
    // Struct members only: declared `unsafe` in an atomic struct, so the
    // crossing rule does not look at its type (S5-7, S5-8). Absent = not unsafe.
    unsafe?: boolean;
    // Struct members and globals only: the storage is an atomic primitive
    // (`n: atomic int`, S5-6). `type` is the plain primitive: reading one
    // gives the plain type, a write stores, compound assignment and ++/-- are
    // one atomic read-modify-write. Absent = not atomic.
    atomic?: boolean;
    type: TypeUseId | null;
    mutability: EVariableMutability;
    export: boolean;
    extern: EExternLanguage;
    variableContext: EVariableContext;
    // Parameters only. `immediate`: declared with `immediate` (callable
    // must be invoked synchronously inside the body, never retained --
    // verified). `nonEscaping`: the same property, inferred; valid once the
    // owning function's escapeAnalysisDone is set.
    immediate?: boolean;
    nonEscaping?: boolean;
    // Legacy: variables used to be hoisted to the heap when captured. Captures
    // now copy (by value) or share the pointer (refs); this is never set.
    requiresHoisting: boolean;
    // The closures that captured this variable by value (§7.1): a later
    // assignment in the declaring scope leaves any of them that is still
    // alive with a stale copy, which is warned about (H7190, see
    // Elaborate.ts staleByValueCapture).
    byValueCaptures?: { lambda: ExprId; sourceloc: SourceLoc }[];
    // The hidden `this` of a plain `fn` method of a value struct: a raw
    // pointer the caller lends for the duration of the call, with no witness
    // (§12.2). A closure may capture it only if the closure cannot outlive
    // the call (Lower.ts rejects the rest with H7218).
    uncheckedReceiver?: boolean;
    parentSymbolId: SymbolId | null;
    sourceloc: SourceLoc;
    comptime: boolean;
    comptimeValue: ExprId | null;
    concrete: boolean;
  };

  export type GlobalVariableDefinitionSymbol = {
    variant: ENode.GlobalVariableDefinitionSymbol;
    variableSymbol: SymbolId;
    name: string;
    value: ExprId | null;
    export: boolean;
    extern: EExternLanguage;
    // `tasklocal` / `global` / neither (docs/async-runtime.md, "Globals").
    storage: EGlobalStorage;
    parentSymbolId: SymbolId | null;
    sourceloc: SourceLoc;
    comptime: boolean;
    concrete: boolean;
  };

  export type FunctionSignature = {
    variant: ENode.FunctionSignature;
    originalFunction: Collect.SymbolId;
    genericPlaceholders: Semantic.TypeDefId[];
    name: string;
    extern: EExternLanguage;
    parentSymbolId: SymbolId | null;
    parameters: (
      | {
          kind: "normal";
          name: string;
          // null only while a closure parameter's type is still being inferred from
          // context; resolved to a concrete type (or a CompilerError) before the
          // signature is used to elaborate the function body. See Elaborate.ts
          // callableExpr().
          type: TypeUseId | null;
          immediate: boolean;
        }
      | {
          kind: "param-pack";
        }
    )[];
    returnType: Semantic.TypeUseId | null;
  };

  export type FunctionSymbol = {
    variant: ENode.FunctionSymbol;
    staticMethod: boolean;
    name: string;
    type: TypeDefId;
    noemit: boolean;
    generics: Semantic.ExprId[];
    parameterNames: string[];
    // Aligned with parameterNames: declared `immediate`. Lives here (not
    // only on the parameter variables) so a body-less declaration -- an
    // imported function -- still carries its contract.
    parameterImmediate?: boolean[];
    parameterPack: boolean;
    parameterDefaultValues: {
      parameterName: string;
      value: Semantic.ExprId;
    }[];
    methodRequiredMutability:
      | EDatatypeMutability.Const
      | EDatatypeMutability.Mut
      | null;
    // `ref fn` / `stackref fn` (R&D/Storage Classes and References.md §12.3)
    methodReceiverStorage: EStorageClass.Ref | EStorageClass.Stackref | null;
    extern: EExternLanguage;
    scope: Semantic.BlockScopeId | null;
    overloadedOperator?: EOverloadedOperator;
    parameterSymbols: Set<Semantic.SymbolId>;
    // Set once the body has been elaborated and every parameter's
    // `nonEscaping` is final (see Elaborate.ts finalizeEscapeAnalysis).
    escapeAnalysisDone?: boolean;
    export: boolean;
    envType: EnvBlockType;
    createsInstanceIds: Set<Semantic.InstanceId>;
    returnsInstanceIds: Set<Semantic.InstanceId>;
    returnStatements: Set<Semantic.StatementId>;
    isImpure: boolean;
    returnedDatatypes: Set<Semantic.TypeUseId>;
    instanceDepsSnapshot: InstanceDeps;
    annotatedReturnType: Semantic.TypeUseId | null;
    methodType: EMethodType;
    methodOf: TypeDefId | null;
    sourceloc: SourceLoc;
    parentSymbolId: SymbolId | null;
    originalCollectedFunction: Collect.SymbolId;
    concrete: boolean;
  };

  export type TypeDefSymbol = {
    variant: ENode.TypeDefSymbol;
    datatype: TypeDefId;
  };

  export type IntrinsicSymbol = {
    variant: ENode.IntrinsicSymbol;
    intrinsicType: EIntrinsicType;
    sourceloc: SourceLoc;
  };

  export type BlockScope = {
    variant: ENode.BlockScope;
    statements: StatementId[];
    emittedExpr: ExprId;
    sourceloc: SourceLoc;
  };

  export type FunctionRequireBlock = {
    final: boolean;
    pure: boolean;
    noreturn: boolean;
    noreturnIf: {
      expr: Collect.ExprId;
      argIndex: number | null;
      operation: "noreturn-if-truthy" | "noreturn-if-falsy" | null;
    } | null;
  };

  export type FunctionDatatypeDef = {
    variant: ENode.FunctionDatatype;
    parameters: {
      optional: boolean;
      type: TypeUseId;
    }[];
    returnType: TypeUseId;
    vararg: boolean;
    requires: FunctionRequireBlock;
    concrete: boolean;
    // An `extern C (...) -> R` function type: what C can call. It has no
    // hidden context. Every other function type is a Haze one, whose
    // functions receive the caller's context as their first C parameter
    // (Axiom C209, C402). Part of the type's identity: a Haze and an
    // `extern C` function type are never the same type.
    externC: boolean;
  };

  export type DeferredFunctionDatatypeDef = {
    variant: ENode.DeferredFunctionDatatype;
    parameters: {
      optional: boolean;
      type: TypeUseId;
    }[];
    vararg: boolean;
    concrete: boolean;
  };

  export type EnumValue = {
    name: string;
    type: TypeUseId;
    valueExpr: ExprId; // This is the actual integer value, used for code generation (e.g. 0 or "red")
    literalExpr: ExprId; // This is the high level literal, used for further elaboration (e.g. Color.Red)
  };

  export type EnumDatatypeDef = {
    variant: ENode.EnumDatatype;
    name: string;
    noemit: boolean;
    export: boolean;
    unscoped: boolean;
    bitflag: boolean;
    extern: EExternLanguage;
    values: EnumValue[];
    parentSymbolId: SymbolId | null;
    sourceloc: SourceLoc;
    type: TypeUseId;
    concrete: boolean;
    originalCollectedSymbol: Collect.TypeDefId;
  };

  export type LiteralDatatypeDef = {
    variant: ENode.LiteralDatatype;
    literalValue: LiteralValue;
    sourceloc: SourceLoc;
    type: TypeUseId;
    concrete: boolean;
  };

  export type StructDatatypeDef = {
    variant: ENode.StructDatatype;
    /**
     * Written inline as `{ x: int, y: int }` rather than declared.
     *
     * `name` still holds something -- a content-derived identifier, so the same
     * shape mangles identically in every module -- but that name is for C, not
     * for the reader: an anonymous struct prints as its members (§3.1).
     */
    anonymous: boolean;
    name: string;
    noemit: boolean;
    generics: ExprId[];
    opaque: boolean;
    plain: boolean;
    reactiveClone: boolean;
    refByDefault: boolean;
    nocopy: boolean;
    // `atomic struct` (docs/async-decisions.md S5-7) and `crossthread` /
    // `unsafe crossthread` (S5-4).
    atomic: boolean;
    crossthread: EStructCrossthread;
    export: boolean;
    extern: EExternLanguage;
    members: Semantic.SymbolId[];
    membersBuilt: boolean;
    membersFinalized: boolean;
    memberDefaultValues: {
      memberName: string;
      value: Semantic.ExprId;
    }[];
    /**
     * Annotations written on individual members (`[[json.ignore]] cache: T;`),
     * only for the members that have any. What `T.hasFieldAttribute` and
     * friends read, and part of the fingerprint.
     */
    memberAnnotations: {
      memberName: string;
      annotations: ASTMetaAnnotationItem[];
    }[];
    methods: Semantic.SymbolId[];
    methodsInProgress: boolean;
    methodsFinalized: boolean;
    nestedStructs: Semantic.TypeDefId[];
    parentSymbolId: SymbolId | null;
    sourceloc: SourceLoc;
    concrete: boolean;
    originalCollectedDefinition: Collect.TypeDefId;
    originalCollectedSymbol: Collect.SymbolId;
    annotations: ASTMetaAnnotationItem[];
  };

  export type ParameterPackDatatypeDef = {
    variant: ENode.ParameterPackDatatype;
    parameters: Semantic.SymbolId[] | null;
    concrete: boolean;
  };

  export type CallableDatatypeDef = {
    variant: ENode.CallableDatatype;
    functionType: TypeDefId;
    // `crossthread (...) => R` (S5-4): only closures whose environment,
    // parameters and result cross threads convert to it. Part of the type's
    // identity; the C layout is the same as the plain closure's.
    crossthread: boolean;
    concrete: boolean;
  };

  export type PrimitiveDatatypeDef = {
    variant: ENode.PrimitiveDatatype;
    primitive: EPrimitive;
    concrete: boolean;
  };

  export type FixedArrayDatatypeDef = {
    variant: ENode.FixedArrayDatatype;
    datatype: TypeUseId;
    length: bigint;
    // `[N]T` in a signature not yet instantiated: N's GenericParameterDatatype,
    // which deduction binds to an argument's length (`length` is then a
    // placeholder 0). null once the length is a number.
    lengthParameter: TypeDefId | null;
    concrete: boolean;
    syntheticFields: SymbolId[]; // This is for synthetic fields to have symbol ids, such as ".length", for narrowing.
  };

  export type DynamicArrayDatatypeDef = {
    variant: ENode.DynamicArrayDatatype;
    datatype: TypeUseId;
    // `atomic []T` (S5-9): every operation takes the array's lock. Part of
    // the type's identity: only an array literal converts to it, and it
    // never converts to `[]T`.
    atomic: boolean;
    concrete: boolean;
    syntheticFields: SymbolId[]; // This is for synthetic fields to have symbol ids, such as ".length", for narrowing.
  };

  export type SliceDatatypeDef = {
    variant: ENode.SliceDatatype;
    datatype: TypeUseId;
    concrete: boolean;
  };

  /**
   * `()`, `(A,)`, `(A, B)` (docs/tuples.md): a value type holding one value
   * per element, in order. Lowered to a plain value struct whose member
   * `tupleElementName(i)` holds element i; that name exists only below Haze,
   * which reaches the elements by index. Interned by content, like an
   * anonymous struct (makeTupleDatatypeAvailable).
   */
  export type TupleDatatypeDef = {
    variant: ENode.TupleDatatype;
    elements: TypeUseId[];
    concrete: boolean;
  };

  /** The member of the lowered struct that holds element `index` of a tuple. */
  export function tupleElementName(index: number): string {
    return `_${index}`;
  }

  export type UntaggedUnionDatatypeDef = {
    variant: ENode.UntaggedUnionDatatype;
    members: TypeUseId[];
    concrete: boolean;
  };

  export type TaggedUnionDatatypeDef = {
    variant: ENode.TaggedUnionDatatype;
    members: {
      tag: string;
      type: TypeUseId;
    }[];
    nodiscard: boolean;
    concrete: boolean;
  };

  export type UnionTagRefDatatypeDef = {
    variant: ENode.UnionTagRefDatatype;
    concrete: boolean;
  };

  export type GenericParameterDatatypeDef = {
    variant: ENode.GenericParameterDatatype;
    name: string;
    collectedParameter: Collect.SymbolId;
    concrete: boolean;
  };

  export type ReactiveDatatypeDef = {
    variant: ENode.ReactiveDatatype;
    wrappedType: TypeUseId;
    concrete: boolean;
  };

  export type ShallowReactiveDatatypeDef = {
    variant: ENode.ShallowReactiveDatatype;
    wrappedType: TypeUseId;
    concrete: boolean;
  };

  export type ComputedDatatypeDef = {
    variant: ENode.ComputedDatatype;
    wrappedType: TypeUseId;
    concrete: boolean;
  };

  export type DeepDatatypeDef = {
    variant: ENode.DeepDatatype;
    originalType: TypeUseId;
    clonedType: TypeUseId;
    concrete: boolean;
  };

  export type NamespaceDatatypeDef = {
    variant: ENode.NamespaceDatatype;
    name: string;
    export: boolean;
    parentSymbolId: SymbolId | null;
    symbols: Semantic.SymbolId[];
    collectedNamespace: Collect.TypeDefId;
    concrete: boolean; // For consistency, always true
    isModuleNamespace: boolean;
    moduleName: string;
    moduleId: string;
    moduleVersion: string; // "major.minor.patch"
  };

  export type TypeAliasDatatypeDef = {
    variant: ENode.TypeAliasDatatype;
    name: string;
    generics: ExprId[];
    parentSymbolId: SymbolId | null;
    targetType: Semantic.TypeUseId;
    concrete: boolean; // For consistency, always true
    annotations: ASTMetaAnnotationItem[];
    /**
     * Which unrolled `for comptime` iteration produced this alias (§1.6).
     *
     * One `type Elem = typeof(v);` inside an unrolled loop is genuinely several
     * different types, one per iteration -- and each emits its own C typedef.
     * They all carry the same written name, so without something to tell them
     * apart the C compiler sees `typedef long Elem;` followed by `typedef str
     * Elem;` and rejects the redefinition.
     *
     * Deliberately part of the MANGLED name only, never the pretty one:
     * diagnostics say `Elem`, exactly as the programmer wrote it. 0 for every
     * alias outside an unrolling, which is the overwhelming majority, and which
     * mangles identically to how it always did.
     */
    unrollIndex: number;
  };

  export type TypeDef =
    | GenericParameterDatatypeDef
    | NamespaceDatatypeDef
    | DeferredFunctionDatatypeDef
    | FunctionDatatypeDef
    | StructDatatypeDef
    | EnumDatatypeDef
    | LiteralDatatypeDef
    | FixedArrayDatatypeDef
    | TupleDatatypeDef
    | DynamicArrayDatatypeDef
    | SliceDatatypeDef
    | ShallowReactiveDatatypeDef
    | ReactiveDatatypeDef
    | ComputedDatatypeDef
    | DeepDatatypeDef
    | ParameterPackDatatypeDef
    | UntaggedUnionDatatypeDef
    | TaggedUnionDatatypeDef
    | CallableDatatypeDef
    | PrimitiveDatatypeDef
    | UnionTagRefDatatypeDef
    | TypeAliasDatatypeDef;

  export type TypeUse = {
    type: TypeDefId;
    mutability: EDatatypeMutability;
    // Always the *effective* storage class (a `ref struct` use is never Value);
    // see makeTypeUse in LookupDatatype.ts.
    storage: EStorageClass;
    sourceloc: SourceLoc;
  };

  export type Symbol =
    | CInjectDirectiveSymbol
    | VariableSymbol
    | GlobalVariableDefinitionSymbol
    | FunctionSignature
    | TypeDefSymbol
    | FunctionSymbol
    | IntrinsicSymbol;

  export type BaseExpr = {
    type: TypeUseId;
    flow: FlowResult;
    writes: WriteResult;
    isTemporary: boolean;
    sourceloc: SourceLoc;
  };

  export type ExprMemberAccessExpr = BaseExpr & {
    variant: ENode.MemberAccessExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    memberName: string;
  };

  export type EnvBlockType =
    | {
        type: "method";
        thisExprType: TypeUseId;
      }
    | {
        type: "lambda";
        captures: {
          name: string;
          type: TypeUseId;
          capturedSymbol: SymbolId;
          // Capture rule (R&D/Storage Classes and References.md §7.1): a stack
          // value (primitive, value struct, stackref, ...) is copied into the
          // env at creation; a ref / dynamic array / reactive / callable is
          // captured as the pointer it already is.
          byValue: boolean;
        }[];
      }
    | null;

  export type EnvBlockValue =
    | {
        type: "method";
        thisExpr: ExprId;
      }
    | {
        type: "lambda";
        captures: {
          variable: SymbolId;
          value: ExprId;
        }[];
      }
    | null;

  export type CallableExpr = BaseExpr & {
    variant: ENode.CallableExpr;
    instanceIds: InstanceId[];
    envType: EnvBlockType;
    envValue: EnvBlockValue;
    functionSymbol: SymbolId;
    // Set by call elaboration when this callable is the callee of a call
    // expression. A method on a value receiver may only be used this way
    // (R&D/Storage Classes and References.md §12.4).
    immediatelyCalled?: boolean;
    // Set by call elaboration when this lambda literal is passed to a
    // parameter the callee provably never retains (`immediate`, or inferred
    // non-escaping): the env block can live in the caller's frame for the
    // duration of the call instead of on the heap.
    stackEnv?: boolean;
    // Set when this lambda literal is the initialiser of a `let stackref`:
    // its env is built in the stackref's own buffer and every call checks
    // that scope's witness first (§7.3), so it cannot run after the frame
    // that created it is gone.
    builtInPlace?: boolean;
  };

  /**
   * One member of a struct literal after §6.1's spread resolution.
   *
   * `value` is either still a collected expression (a member the programmer
   * wrote, elaborated later against the member's own type so inference works)
   * or an already-elaborated one (a member a spread contributed, which is a
   * member access on the spread source and has no target to infer against).
   */
  export type ResolvedLiteralElement = {
    key: string | null;
    value:
      | { kind: "collect"; id: Collect.ExprId }
      | { kind: "semantic"; id: Semantic.ExprId };
    /** Written out by the programmer, as opposed to contributed by a spread. */
    written: boolean;
    sourceloc: SourceLoc;
  };

  export type SymbolValueExpr = BaseExpr & {
    variant: ENode.SymbolValueExpr;
    instanceIds: InstanceId[];
    symbol: SymbolId;
    /**
     * The alias this reference was reached through, if any (§1.4).
     *
     * A type-valued alias keeps its identity in the type itself -- a
     * TypeAliasDatatype prints as the alias and resolves to the target. A
     * symbol-valued one cannot: it elaborates to a SymbolValueExpr pointing at
     * a SHARED elaborated FunctionSymbol, and the same function may be reached
     * by several aliases and by its real name. So the alias name lives on the
     * expression instead.
     *
     * Read only by diagnostic construction and serializeExpr; `Lower` and
     * `Codegen` ignore it entirely. A wrapping AliasExpr node would be more
     * principled, but it forces every expression `switch` in an 18,000-line
     * file to learn to unwrap it, and one missed site becomes a wrong-code bug
     * rather than a wrong-message bug.
     */
    aliasedVia?: string;
  };

  export type IntrinsicValueExpr = BaseExpr & {
    variant: ENode.IntrinsicSymbol;
    instanceIds: InstanceId[];
    intrinsicType: EIntrinsicType;
  };

  export type DatatypeAsValueExpr = BaseExpr & {
    variant: ENode.DatatypeAsValueExpr;
    instanceIds: InstanceId[];
  };

  export type UnionTagReferenceExpr = BaseExpr & {
    variant: ENode.UnionTagReferenceExpr;
    instanceIds: InstanceId[];
    unionType: TypeDefId;
    tag: string;
  };

  export type SizeofExpr = BaseExpr & {
    variant: ENode.SizeofExpr;
    instanceIds: InstanceId[];
    valueExpr: ExprId;
  };

  export type AlignofExpr = BaseExpr & {
    variant: ENode.AlignofExpr;
    instanceIds: InstanceId[];
    valueExpr: ExprId;
  };

  export type ExprAssignmentExpr = BaseExpr & {
    variant: ENode.ExprAssignmentExpr;
    instanceIds: InstanceId[];
    value: ExprId;
    target: ExprId;
    operation: EAssignmentOperation;
  };

  // `place.exchange(v)` / `place.compareExchange(expected, desired)` on a
  // place declared atomic (docs/async-decisions.md S5-6). `args` are
  // converted to the place's plain type.
  export type AtomicOpExpr = BaseExpr & {
    variant: ENode.AtomicOpExpr;
    instanceIds: InstanceId[];
    target: ExprId;
    op: "exchange" | "compareExchange";
    args: ExprId[];
  };

  export type PreIncrExpr = BaseExpr & {
    variant: ENode.PreIncrExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    operation: EIncrOperation;
  };

  export type PostIncrExpr = BaseExpr & {
    variant: ENode.PostIncrExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    operation: EIncrOperation;
  };

  export type DereferenceExpr = BaseExpr & {
    variant: ENode.DereferenceExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
  };

  export type AddressOfExpr = BaseExpr & {
    variant: ENode.AddressOfExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
  };

  export type ExplicitCastExpr = BaseExpr & {
    variant: ENode.ExplicitCastExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    integerNarrowingRange: { min: bigint; max: bigint } | null;
  };

  export type AttemptExpr = BaseExpr & {
    variant: ENode.AttemptExpr;
    instanceIds: InstanceId[];
    attemptScopeExpr: ExprId;
    attemptScopeReturnsType: TypeUseId | null;
    elseScopeExpr: ExprId | null;
    elseScopeReturnsType: TypeUseId | null;
    recoverScopeExpr: ExprId | null;
    recoverScopeReturnsType: TypeUseId | null;
    errorTypesCaught: Set<TypeUseId>;
    errorLabel: string;
    recoverLabel: string;
    resultLabel: string;
    errorResultVarname: string;
    errorResultType: TypeUseId;
    errorResultTypeIsUnion: boolean;
    panicInfoVarname: string;
    panicInfoType: TypeUseId | null;
    uniqueId: bigint;
    hasErrorVar: boolean;
    hasRecoverVar: boolean;
  };

  export type ValueToUnionCastExpr = BaseExpr & {
    variant: ENode.ValueToUnionCastExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    index: number;
  };

  export type UnionToValueCastExpr = BaseExpr & {
    variant: ENode.UnionToValueCastExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    canBeUnwrappedForLHS: boolean; // This is if the cast originates from a constrained symbol value access
    tag: number;
    // The tag was already tested by the surrounding code (a union member
    // dispatch branch), so no refinement assertion is needed and the cast
    // stays an lvalue when its operand is one.
    tagProven?: boolean;
  };

  export type UnionToUnionCastExpr = BaseExpr & {
    variant: ENode.UnionToUnionCastExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    castComesFromNarrowingAndMayBeUnwrapped: boolean;
  };

  export type UnionTagCheckExpr = BaseExpr & {
    variant: ENode.UnionTagCheckExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    comparisonTypesAnd: TypeUseId[];
    invertCheck: boolean;
    // Explicit tag indices to test, parallel to comparisonTypesAnd. Needed
    // for a tagged union whose tags share a type, where the type alone does
    // not identify the tag.
    tagIndices?: number[];
  };

  // `u.field` where `u` is a union whose every variant is a struct declaring
  // `field` with the same type (Elaborate.ts, resolveUnionMemberAccess). It
  // is an lvalue: it lowers to a pointer to the field of whichever variant
  // the tag selects, so reads, writes and mutating method calls all reach
  // the union's own storage.
  export type UnionMemberSelectExpr = BaseExpr & {
    variant: ENode.UnionMemberSelectExpr;
    instanceIds: InstanceId[];
    memberName: string;
    // The union the member is selected from. Each branch holds its own copy
    // of this expression; this one is for diagnostics and root walks only.
    union: ExprId;
    // Tested in order. The last branch has no condition: it is taken when
    // no earlier one matched.
    branches: { condition: ExprId | null; value: ExprId }[];
  };

  export type AttemptErrorPropagationExpr = BaseExpr & {
    variant: ENode.AttemptErrorPropagationExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    srcOkTagIndex: number;
    srcOkTagType: TypeUseId;
    srcErrTagIndex: number;
    srcErrTagType: TypeUseId;
    toAttemptExpr: ExprId;
  };

  export type BinaryExpr = BaseExpr & {
    variant: ENode.BinaryExpr;
    instanceIds: InstanceId[];
    left: ExprId;
    right: ExprId;
    operation: EBinaryOperation;
  };

  export type UnaryExpr = BaseExpr & {
    variant: ENode.UnaryExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    operation: EUnaryOperation;
  };

  export type TernaryExpr = BaseExpr & {
    variant: ENode.TernaryExpr;
    instanceIds: InstanceId[];
    condition: ExprId;
    thenExpr: ExprId;
    else: ExprId;
    thenProducesValue: boolean;
    elseProducesValue: boolean;
  };

  export type ExprCallExpr = BaseExpr & {
    variant: ENode.ExprCallExpr;
    instanceIds: InstanceId[];
    calledExpr: ExprId;
    arguments: ExprId[];
  };

  export type StructLiteralExpr = BaseExpr & {
    variant: ENode.StructLiteralExpr;
    instanceIds: InstanceId[];
    assign: {
      name: string;
      value: ExprId;
    }[];
    inFunction: SymbolId | null;
    allocator: ExprId | null;
  };

  export type LiteralExpr = BaseExpr & {
    variant: ENode.LiteralExpr;
    instanceIds: InstanceId[];
    literal: LiteralValue;
  };

  export type ArrayLiteralExpr = BaseExpr & {
    variant: ENode.ArrayLiteralExpr;
    instanceIds: InstanceId[];
    elements: ExprId[];
    inFunction: SymbolId | null;
    allocator: ExprId | null;
  };

  export type ArraySubscriptExpr = BaseExpr & {
    variant: ENode.ArraySubscriptExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    indices: ExprId[];
  };

  export type ArraySliceExpr = BaseExpr & {
    variant: ENode.ArraySliceExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    indices: {
      start: ExprId | null;
      end: ExprId | null;
    }[];
  };

  export type StringSubscriptExpr = BaseExpr & {
    variant: ENode.StringSubscriptExpr;
    instanceIds: InstanceId[];
    expr: ExprId;
    index: ExprId;
  };

  export type StringConstructExpr = BaseExpr & {
    variant: ENode.StringConstructExpr;
    instanceIds: InstanceId[];
    value: {
      variant: "data-length";
      data: ExprId;
      length: ExprId;
    };
  };

  export type ReactiveReadExpr = BaseExpr & {
    variant: ENode.ReactiveReadExpr;
    instanceIds: InstanceId[];
    value: ExprId;
  };

  export type ComputedReadExpr = BaseExpr & {
    variant: ENode.ComputedReadExpr;
    instanceIds: InstanceId[];
    value: ExprId;
  };

  export type ReactiveWriteExpr = BaseExpr & {
    variant: ENode.ReactiveWriteExpr;
    instanceIds: InstanceId[];
    value: ExprId;
    target: ExprId;
  };

  export type BlockScopeExpr = BaseExpr & {
    variant: ENode.BlockScopeExpr;
    instanceIds: InstanceId[];
    block: BlockScopeId;
    // A user-written `do` block whose emitted value is an existing binding
    // (`do { a }`, or a local declared inside the block): it is an rvalue,
    // but it hands out a copy of something that still exists, so for
    // `nocopy` (§9) it is not a fresh value. See Conversion.isFreshValue.
    // `isTemporary` stays true: lowering relies on it to materialise the
    // block's result before taking its address.
    emitsNamedValue?: boolean;
  };

  export type Expression =
    | ExprMemberAccessExpr
    | SymbolValueExpr
    | IntrinsicValueExpr
    | DatatypeAsValueExpr
    | UnionTagReferenceExpr
    | SizeofExpr
    | AlignofExpr
    | BlockScopeExpr
    | ExprAssignmentExpr
    | AtomicOpExpr
    | UnaryExpr
    | BinaryExpr
    | CallableExpr
    | AddressOfExpr
    | DereferenceExpr
    | ExplicitCastExpr
    | ReactiveWriteExpr
    | AttemptExpr
    | ReactiveReadExpr
    | ValueToUnionCastExpr
    | StringSubscriptExpr
    | UnionToValueCastExpr
    | ComputedReadExpr
    | UnionToUnionCastExpr
    | UnionTagCheckExpr
    | UnionMemberSelectExpr
    | AttemptErrorPropagationExpr
    | TernaryExpr
    | ExprCallExpr
    | StructLiteralExpr
    | LiteralExpr
    | ArrayLiteralExpr
    | ArraySubscriptExpr
    | ArraySliceExpr
    | StringConstructExpr
    | PreIncrExpr
    | PostIncrExpr
    | ContextScopeExpr;

  // `context.clone(body)` (Axiom C396, C397): runs `body` under a copy of the
  // current context that lives in the calling frame, and yields the body's
  // value. The caller's own context is untouched, so
  // it is in effect again afterwards (a checkpoint), also after a panic.
  export type ContextScopeExpr = BaseExpr & {
    variant: ENode.ContextScopeExpr;
    instanceIds: InstanceId[];
    // The closure run under the new context: a callable `() => T`, usually a
    // lambda literal whose env lives in the calling frame (stackEnv).
    body: ExprId;
  };

  // =============================================

  export type InlineCStatement = {
    variant: ENode.InlineCStatement;
    value: string;
    sourceloc: SourceLoc;
  };

  export type ReturnStatement = {
    variant: ENode.ReturnStatement;
    expr?: ExprId;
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

  export type RaiseStatement = {
    variant: ENode.RaiseStatement;
    expr: ExprId;
    toAttemptExpr: ExprId;
    sourceloc: SourceLoc;
  };

  export type IfStatement = {
    variant: ENode.IfStatement;
    isLetBinding: boolean;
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
    initStatement: StatementId | null;
    loopCondition: ExprId | null;
    loopIncrement: ExprId | null;
    body: BlockScopeId;
    sourceloc: SourceLoc;
  };

  export type ForEachStatement = {
    variant: ENode.ForEachStatement;
    arrayExpr: ExprId;
    loopVariable: SymbolId;
    indexVariable: SymbolId | null;
    body: BlockScopeId;
    sourceloc: SourceLoc;
  };

  export type WhileStatement = {
    variant: ENode.WhileStatement;
    isLetBinding: boolean;
    condition: ExprId;
    thenBlock: BlockScopeId;
    sourceloc: SourceLoc;
  };

  // How a `let stackref x = ...` obtains its reference
  // (R&D/Storage Classes and References.md §5.1):
  //   copy-value    the value is copied into x's own stack buffer; the scope
  //                 registers a generation slot
  //   from-ref      x points at the GC object, immortal generation
  //   from-stackref the reference is copied
  //   lambda        a lambda literal is built in place in x's buffer (§7.3)
  export type StackrefInit =
    | "copy-value"
    | "from-ref"
    | "from-stackref"
    | "lambda"
    | null;

  export type VariableStatement = {
    variant: ENode.VariableStatement;
    name: string;
    value: ExprId | null;
    comptime: boolean;
    variableSymbol: SymbolId;
    intrinsicTakeAddrOfValue: boolean;
    stackrefInit: StackrefInit;
    sourceloc: SourceLoc;
  };

  export type ExprStatement = {
    variant: ENode.ExprStatement;
    expr: ExprId;
    sourceloc: SourceLoc;
  };

  export type Statement =
    | InlineCStatement
    | ReturnStatement
    | RaiseStatement
    | BreakStatement
    | ContinueStatement
    | VariableStatement
    | IfStatement
    | ForStatement
    | ForEachStatement
    | WhileStatement
    | ExprStatement;

  export type Inference =
    | undefined
    | {
        gonnaCallFunctionWithParameterValues?: {
          index: number;
          exprId: Semantic.ExprId | null;
          // The original, unelaborated call argument. Always present, even when
          // exprId is null (the argument was deferred), so a deferred closure
          // argument's own explicit parameter types can still seed generic
          // deduction. See Elaborate.ts inferGenericArgumentsFromCallSite().
          collectExprId: Collect.ExprId;
        }[];
        gonnaInstantiateStructWithType?: Semantic.TypeUseId;
        unsafe?: boolean;
        // The expression is a lambda literal passed to an `immediate`
        // parameter: it runs synchronously inside the call, so the
        // creation-point narrowings are valid inside its body.
        immediateCallable?: boolean;
        // The callee node of the call being elaborated. A member access that
        // IS this node is called immediately, which lets a method access
        // across a union dispatch the call itself instead of building a
        // method value first (Elaborate.ts, resolveUnionMemberAccess).
        directCallee?: Collect.Expressions;
      };

  export type RegexData = {
    pattern: string;
    flags: Set<string>;
    id: bigint;
  };

  export type EmbeddedFileData = {
    filePath: string; // Relative to module root
    absolutePath: string; // Resolved absolute path
    isBinary: boolean;
    id: bigint; // Unique ID for this embedded file
    fileSize: number; // Size in bytes
  };

  export type EnumDef = {
    substitutionContext: Semantic.ElaborationContext;
    parentSymbolId: Semantic.SymbolId | null;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
  };
  export type EnumDefCache = Map<Collect.TypeDefId, EnumDef[]>;

  export type AliasDef = {
    substitutionContext: Semantic.ElaborationContext;
    canonicalizedGenerics: string[];
    parentSymbolId: Semantic.SymbolId | null;
    /**
     * Which unrolled `for comptime` iteration this entry belongs to (§1.6).
     *
     * The other three key parts are all identical across the iterations of one
     * unrolled loop -- the same collected AST node, no generics, the same
     * enclosing function -- so without this, iteration 2 hits iteration 1's
     * entry and gets back a type resolved under iteration 1's substitution.
     * When the iterations' types happen to be compatible that is a silent
     * miscompile rather than an error, which is why this ranks above the other
     * alias bugs.
     *
     * 0 for every alias outside a comptime unrolling, so ordinary aliases cache
     * exactly as before.
     */
    unrollGeneration: number;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
  };
  export type AliasDefCache = Map<Collect.TypeDefId, AliasDef[]>;

  export type StructDef = {
    canonicalizedGenerics: string[];
    substitutionContext: Semantic.ElaborationContext;
    parentSymbolId: Semantic.SymbolId | null;
    result: Semantic.TypeDefId;
    resultAsTypeDefSymbol: Semantic.SymbolId;
  };
  export type StructDefCache = Map<Collect.TypeDefId, StructDef[]>;

  export type FuncDef = {
    canonicalizedGenerics: string[];
    paramPackTypes: Semantic.TypeUseId[];
    substitutionContext: Semantic.ElaborationContext;
    result: Semantic.SymbolId;
    parentSymbolId: Semantic.SymbolId | null;
  };
  export type FuncDefCache = Map<Collect.SymbolId, FuncDef[]>;

  export type Context = {
    cc: CollectionContext;

    moduleCompiler: ModuleCompiler;

    e: SemanticElaborator; // "e" = "Elaborator"
    b: SemanticBuilder; // "b" = "Builder"

    nextInstanceId: Semantic.InstanceId;

    blockScopeNodes: BrandedArray<Semantic.BlockScopeId, Semantic.BlockScope>;
    symbolNodes: BrandedArray<Semantic.SymbolId, Semantic.Symbol>;
    exprNodes: BrandedArray<Semantic.ExprId, Semantic.Expression>;
    statementNodes: BrandedArray<Semantic.StatementId, Semantic.Statement>;
    typeDefNodes: BrandedArray<Semantic.TypeDefId, Semantic.TypeDef>;
    typeUseNodes: BrandedArray<Semantic.TypeUseId, Semantic.TypeUse>;

    overloadedOperators: Semantic.FunctionSymbol[];

    elaboratedFunctionSignatures: Map<Collect.SymbolId, Semantic.SymbolId[]>;
    elaboratedFunctionSignaturesByName: Map<string, Semantic.SymbolId[]>;

    elaboratedStructDatatypes: StructDefCache;
    elaboratedFuncdefSymbols: FuncDefCache;
    /**
     * Anonymous struct shapes, by canonical structural key (§3.3). One entry
     * per SHAPE, not per written occurrence: `{ x: int }` written in five
     * places is one type here.
     */
    internedAnonymousStructs: Map<string, Semantic.TypeDefId>;
    elaboratedUntaggedUnions: Map<string, Semantic.TypeDefId>;
    elaboratedTaggedUnions: Map<string, Semantic.TypeDefId>;
    elaboratedNamespaceSymbols: {
      originalSharedInstance: Collect.NSSharedInstanceId;
      substitutionContext: Semantic.ElaborationContext;
      result: Semantic.TypeDefId;
      /** Set once elaborateNamespaceMembers ran (or runs) for it. */
      membersElaborated: boolean;
    }[];
    elaboratedEnumSymbols: EnumDefCache;
    elaboratedTypeAliasSymbols: AliasDefCache;
    elaboratedTypeDefSymbols: SymbolId[];

    // Those are GlobalVariableDefinitionSymbols
    elaboratedGlobalVariableDefinitionSymbols: Set<Semantic.SymbolId>;

    // Those are VariableSymbols
    elaboratedGlobalVariableSymbols: Map<Collect.SymbolId, Semantic.SymbolId>;
    // Function-local variable symbols are cached per function call because they are separate for each generic instance.

    elaboratedLiteralTypes: Semantic.TypeDefId[];
    elaboratedPrimitiveTypes: Semantic.TypeDefId[];
    elaboratedDeepTypes: {
      originalTypeId: Semantic.TypeDefId;
      deepTypeDefId: Semantic.TypeDefId;
    }[];
    elaboratedReactiveTypes: Semantic.TypeDefId[];
    elaboratedComputedTypes: Semantic.TypeDefId[];
    // These were plain arrays walked linearly on every lookup: O(n) per
    // call and quadratic over a build, and together the largest single cost
    // in elaboration and lowering.
    //
    // They are now indexed rather than scanned. Where a lookup is a plain
    // equality it becomes a Map; where it compares a whole signature the
    // entries are bucketed by something cheap and exact (return type, and
    // parameter count) and the *original* comparison still runs inside the
    // bucket. Nothing is packed into a synthetic key, so no assumption is
    // made about enum ranges and no key string is built per call.
    functionTypeCache: Map<
      Semantic.TypeUseId,
      Map<number, Semantic.TypeDefId[]>
    >;
    callableTypeCache: Map<Semantic.TypeDefId, Semantic.TypeDefId>;
    // The `crossthread` callables, by function type (S5-4).
    crossthreadCallableTypeCache: Map<Semantic.TypeDefId, Semantic.TypeDefId>;
    deferredFunctionTypeCache: Map<number, Semantic.TypeDefId[]>;
    // Left as scans: both resolve aliases as they compare, so a precomputed
    // index could go stale, and neither showed up in the profile.
    fixedArrayTypeCache: Semantic.TypeDefId[];
    dynamicArrayTypeCache: Semantic.TypeDefId[];
    tupleTypeCache: Semantic.TypeDefId[];
    typeInstanceCache: Map<
      Semantic.TypeDefId,
      Map<EDatatypeMutability, Map<EStorageClass, Semantic.TypeUseId>>
    >;

    // Structural fingerprints (see Fingerprint.ts for the full invariants
    // this depends on). Computed once, permanently memoized, never
    // recomputed or invalidated within a compilation.
    typeDefFingerprints: Map<Semantic.TypeDefId, bigint>;
    typeUseFingerprints: Map<Semantic.TypeUseId, bigint>;
    typeDefFingerprintInProgress: Set<Semantic.TypeDefId>;

    syntheticFunctions: Map<string, Semantic.SymbolId>;

    syntheticScopeToVariableMap: Map<
      Collect.ScopeId,
      Map<string, Semantic.SymbolId>
    >;

    nextRegexId: bigint;
    elaboratedRegexInternMap: Map<string, bigint>; // This maps the pattern/flag key to the ID
    elaboratedRegexTable: Map<bigint, RegexData>; // This maps the regex ID to the actual data

    nextEmbeddedFileId: bigint;
    elaboratedEmbeddedFileInternMap: Map<string, bigint>; // This maps the absolute path to the ID
    elaboratedEmbeddedFileTable: Map<bigint, EmbeddedFileData>; // This maps the ID to the actual data
    embeddedFileFunctionMap: Map<Semantic.SymbolId, bigint>; // This maps synthetic function IDs to embedded file IDs

    exportedCollectedSymbols: Set<number>;

    exportedSymbols: Set<Semantic.SymbolId>;
    exportedTypeAliases: Set<Collect.TypeDefId>;

    cInjections: Semantic.SymbolId[];
    globalMainFunction: Semantic.SymbolId | null;
  };

  export function canonicalizeGenericExpr(
    sr: Semantic.Context,
    exprId: Semantic.ExprId
  ) {
    const expr = sr.exprNodes.get(exprId);
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      // Through the alias, not at it. This string is the key the struct and
      // alias instantiation caches dedupe on, so an alias left unresolved
      // here makes `Box<Alias>` and `Box<Real>` two unrelated instantiations
      // of one generic -- H4001 between a type and itself, with the two
      // spellings printed side by side. Aliases are transparent "everywhere
      // types are compared" (R&D/Aliases, Anonymous Structs and
      // Spreading.md §0.1) and to generic deduction "in both directions"
      // (§1.3); this is one of the places that has to hold it up.
      // resolveAlias re-applies whatever `ref`/`mut` the use added on top,
      // so `Box<ref Alias>` still keys apart from `Box<Alias>`.
      return sr.e.resolveAlias(expr.type).toString();
    }
    if (expr.variant === Semantic.ENode.LiteralExpr) {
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
        return expr.literal.enumType.toString() + "|" + expr.literal.valueName;
      }
      return (
        primitiveToString(expr.literal.type) +
        "_" +
        expr.literal.value.toString()
      );
    }
    throw new CompilerError(
      "This expression is not suitable as a generic type argument or literal value",
      expr.sourceloc,
      HazeErrorCode.ThisExpressionNotSuitableAsGenericTypeArgument
    );
  }

  /**
   * Name index for the scope walk in tryLookupSymbol.
   *
   * lookupDirect used to walk every symbol in a scope and keep the ones whose
   * name matched. Every one of its branches requires that name equality, so
   * restricting the walk to the symbols actually carrying that name is exactly
   * equivalent -- and buckets keep insertion order, so it still returns the
   * same first match. Module scopes hold thousands of symbols and the walk ran
   * once per scope in every lookup chain.
   *
   * Scope symbol sets are append-only (nothing in the compiler removes from
   * one), so the index is extended rather than rebuilt: on growth only the
   * entries past those already indexed are visited. That matters because
   * elaboration keeps adding symbols -- every synthetic function does -- and
   * rebuilding a module-scope index on each addition would put the quadratic
   * behaviour straight back.
   */
  const scopeNameIndex = new WeakMap<
    Set<Collect.SymbolId>,
    { indexed: number; byName: Map<string, Collect.SymbolId[]> }
  >();

  const NO_SYMBOLS: Collect.SymbolId[] = [];

  function symbolsNamed(
    cc: Semantic.Context["cc"],
    symbols: Set<Collect.SymbolId>,
    name: string
  ): Collect.SymbolId[] {
    let index = scopeNameIndex.get(symbols);
    if (!index) {
      index = { indexed: 0, byName: new Map() };
      scopeNameIndex.set(symbols, index);
    }

    if (index.indexed !== symbols.size) {
      let seen = 0;
      for (const id of symbols) {
        if (seen++ < index.indexed) {
          continue;
        }
        const symbolName = (cc.symbolNodes.get(id) as { name?: unknown }).name;
        if (typeof symbolName !== "string") {
          continue; // cannot match: every branch below compares a name
        }
        const bucket = index.byName.get(symbolName);
        if (bucket) {
          bucket.push(id);
        } else {
          index.byName.set(symbolName, [id]);
        }
      }
      index.indexed = symbols.size;
    }

    return index.byName.get(name) ?? NO_SYMBOLS;
  }

  /**
   * One place a name lookup looks (walkLookupScopes): the variables a
   * synthetic function's scope binds, or the symbols of one scope.
   */
  export type LookupSource =
    | { kind: "synthetic"; variables: Map<string, Semantic.SymbolId> }
    | { kind: "symbols"; symbols: Set<Collect.SymbolId> };

  /**
   * The scopes a lookup from `start` sees, innermost first, in the order
   * lookup tries them: a scope's synthetic variables, then its symbols; every
   * block of a namespace; a file, then the other files of its unit; and
   * nothing above the module scope. `crossedLambdaScope` is the innermost
   * lambda scope crossed before the source (a lambda's own symbols are not
   * behind it). Stops at the first value `visit` returns. Name lookup
   * (tryLookupSymbol) and completion (Elaborate.ts completeScope) both walk this,
   * so they see the same names in the same order.
   */
  export function walkLookupScopes<T>(
    sr: Semantic.Context,
    start: Collect.ScopeId,
    visit: (
      source: LookupSource,
      crossedLambdaScope: Collect.ScopeId | null
    ) => T | undefined
  ): T | undefined {
    const cc = sr.cc;
    let scopeId = start;
    let crossedLambdaScope: Collect.ScopeId | null = null;
    for (;;) {
      const variables = sr.syntheticScopeToVariableMap.get(scopeId);
      if (variables) {
        const found = visit(
          { kind: "synthetic", variables },
          crossedLambdaScope
        );
        if (found !== undefined) {
          return found;
        }
      }

      const scope = cc.scopeNodes.get(scopeId);
      switch (scope.variant) {
        case Collect.ENode.NamespaceScope: {
          const ns = cc.symbolNodes.get(scope.owningSymbol);
          assert(ns.variant === Collect.ENode.TypeDefSymbol);
          const nsTd = cc.typeDefNodes.get(ns.typeDef);
          assert(nsTd.variant === Collect.ENode.NamespaceTypeDef);
          const instance = cc.nsSharedInstances.get(nsTd.sharedInstance);
          assert(instance.variant === Collect.ENode.NamespaceSharedInstance);
          for (const nsScope of instance.namespaceScopes) {
            const sc = cc.scopeNodes.get(nsScope);
            assert(sc.variant === Collect.ENode.NamespaceScope);
            const found = visit(
              { kind: "symbols", symbols: sc.symbols },
              crossedLambdaScope
            );
            if (found !== undefined) {
              return found;
            }
          }
          scopeId = scope.parentScope;
          continue;
        }

        case Collect.ENode.LambdaScope:
        case Collect.ENode.ModuleScope:
        case Collect.ENode.UnitScope:
        case Collect.ENode.FileScope:
        case Collect.ENode.BlockScope:
        case Collect.ENode.TypeDefScope:
        case Collect.ENode.StructLexicalScope:
        case Collect.ENode.FunctionScope: {
          const found = visit(
            { kind: "symbols", symbols: scope.symbols },
            crossedLambdaScope
          );
          if (found !== undefined) {
            return found;
          }

          if (scope.variant === Collect.ENode.ModuleScope) {
            return undefined;
          }

          if (scope.variant === Collect.ENode.FileScope) {
            // File Scope -> Don't go higher but look in adjacent files in the same unit, then go higher
            const unitScope = cc.scopeNodes.get(scope.parentScope);
            assert(unitScope.variant === Collect.ENode.UnitScope);

            for (const file of unitScope.scopes) {
              if (file === scopeId) {
                continue; // Prevent infinite recursion with itself
              }

              const fileScope = cc.scopeNodes.get(file);
              assert(fileScope.variant === Collect.ENode.FileScope);

              const found = visit(
                { kind: "symbols", symbols: fileScope.symbols },
                crossedLambdaScope
              );
              if (found !== undefined) {
                return found;
              }
            }
          }

          if (
            scope.variant === Collect.ENode.LambdaScope &&
            crossedLambdaScope === null
          ) {
            crossedLambdaScope = scopeId;
          }
          scopeId = scope.parentScope;
          continue;
        }

        default:
          assert(false, "Unknown scope type: " + (scope as any).variant);
      }
    }
  }

  /**
   * Whether a symbol a lookup meets can be named: what tryLookupSymbol
   * accepts once the name matched. `pubRequired` keeps only `pub` functions,
   * structs and namespaces.
   */
  export function isNameableSymbol(
    cc: Semantic.Context["cc"],
    s: Collect.Symbols,
    pubRequired: boolean
  ): boolean {
    if (s.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
      return [...s.overloads].some((o) => {
        const func = cc.symbolNodes.get(o);
        assert(func.variant === Collect.ENode.FunctionSymbol);
        return !pubRequired || func.pub;
      });
    }
    if (s.variant === Collect.ENode.TypeDefSymbol) {
      const typedef = cc.typeDefNodes.get(s.typeDef);
      if (typedef.name !== s.name) {
        return false;
      }
      switch (typedef.variant) {
        case Collect.ENode.StructTypeDef:
        case Collect.ENode.NamespaceTypeDef:
          // Caution: a namespace lookup returns the actual namespace definition and NOT the shared instance.
          // Because the lookup must also resolve generics and to do that, it needs to know the correct scopes
          // and the parent scope stack must be valid, which is not the case with the shared instance as it has multiple.
          return !pubRequired || typedef.pub;
        case Collect.ENode.AliasDef:
        case Collect.ENode.EnumTypeDef:
          return true;
        default:
          return false;
      }
    }
    if (s.variant === Collect.ENode.GenericTypeParameterSymbol) {
      return true;
    }
    if (s.variant === Collect.ENode.VariableSymbol) {
      return !pubRequired;
    }
    return false;
  }

  export function tryLookupSymbol(
    sr: Semantic.Context,
    name: string,
    args: {
      startLookupInScope: Collect.ScopeId;
      sourceloc: SourceLoc;
      pubRequired?: boolean;
    }
  ):
    | {
        type: "semantic";
        id: Semantic.ExprId;
        crossedLambdaScope: Collect.ScopeId | null;
      }
    | {
        type: "collect";
        id: Collect.SymbolId;
        crossedLambdaScope: Collect.ScopeId | null;
      }
    | undefined {
    const cc = sr.cc;
    const pubRequired = args.pubRequired ?? false;
    return walkLookupScopes(
      sr,
      args.startLookupInScope,
      (
        source,
        crossedLambdaScope
      ):
        | {
            type: "semantic";
            id: Semantic.ExprId;
            crossedLambdaScope: Collect.ScopeId | null;
          }
        | {
            type: "collect";
            id: Collect.SymbolId;
            crossedLambdaScope: Collect.ScopeId | null;
          }
        | undefined => {
        if (source.kind === "synthetic") {
          const symbolId = source.variables.get(name);
          if (symbolId === undefined) {
            return undefined;
          }
          const symbol = sr.symbolNodes.get(symbolId);
          assert(symbol.variant === Semantic.ENode.VariableSymbol);
          assert(symbol.type);
          return {
            id: sr.b.symbolValue(symbolId, args.sourceloc)[1],
            type: "semantic",
            crossedLambdaScope,
          };
        }
        for (const id of symbolsNamed(cc, source.symbols, name)) {
          if (isNameableSymbol(cc, cc.symbolNodes.get(id), pubRequired)) {
            return { id, type: "collect", crossedLambdaScope };
          }
        }
        return undefined;
      }
    );
  }

  export function lookupSymbol(
    sr: Semantic.Context,
    name: string,
    args: { startLookupInScope: Collect.ScopeId; sourceloc: SourceLoc }
  ) {
    const found = tryLookupSymbol(sr, name, args);
    if (found) {
      return found;
    }
    throw new CompilerError(
      `Symbol '${name}' was not declared in this scope`,
      args.sourceloc,
      HazeErrorCode.SymbolWasNotDeclaredThisScope
    );
  }

  /**
   * Like findBuiltinSymbolByName, but yields null instead of throwing when the
   * path does not exist. Used for standard library hooks the compiler asks for
   * but can do without -- e.g. the primitive constructor overload sets, which a
   * `std = "none"` build has no stdlib to provide.
   */
  export function tryFindBuiltinSymbolByName(
    sr: Semantic.Context,
    symbolPath: string,
    sourceloc: SourceLoc
  ): Collect.SymbolId | null {
    const names = symbolPath.split(".");

    let scope = sr.cc.moduleScopeId;
    let symbolId: Collect.SymbolId | undefined;

    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const isLast = i === names.length - 1;

      const symbolResult = tryLookupSymbol(sr, name, {
        startLookupInScope: scope,
        sourceloc: sourceloc,
      });

      if (!symbolResult || symbolResult.type === "semantic") {
        return null;
      }
      symbolId = symbolResult.id;

      if (!isLast) {
        const symbol = sr.cc.symbolNodes.get(symbolId);
        if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
          return null;
        }
        const symbolDef = sr.cc.typeDefNodes.get(symbol.typeDef);
        if (symbolDef.variant === Collect.ENode.StructTypeDef) {
          scope = symbolDef.lexicalScope;
        } else if (symbolDef.variant === Collect.ENode.NamespaceTypeDef) {
          scope = symbolDef.namespaceScope;
        } else {
          return null;
        }
      }
    }

    return symbolId ?? null;
  }

  export function findBuiltinSymbolByName(
    sr: Semantic.Context,
    symbolPath: string,
    sourceloc: SourceLoc
  ): Collect.SymbolId {
    const names = symbolPath.split(".");

    let scope = sr.cc.moduleScopeId;
    let symbolId: Collect.SymbolId | undefined;

    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const isLast = i === names.length - 1;

      const symbolResult = tryLookupSymbol(sr, name, {
        startLookupInScope: scope,
        sourceloc: sourceloc,
      });

      if (!symbolResult) {
        throw new InternalError(
          `Symbol '${symbolPath}' was expected to be defined but '${name}' could not be found`
        );
      }

      if (symbolResult.type === "semantic") {
        throw new InternalError(
          `Symbol '${name}' resolved to a semantic expression, not a symbol`
        );
      }
      symbolId = symbolResult.id;

      const symbol = sr.cc.symbolNodes.get(symbolId);
      if (!isLast) {
        // Intermediate symbol must introduce a scope
        if (symbol.variant !== Collect.ENode.TypeDefSymbol) {
          throw new InternalError(
            `Symbol '${name}' of '${symbolPath}' was expected to be a namespace or struct, but it is not`
          );
        }

        const symbolDef = sr.cc.typeDefNodes.get(symbol.typeDef);
        if (symbolDef.variant === Collect.ENode.StructTypeDef) {
          scope = symbolDef.lexicalScope;
        } else if (symbolDef.variant === Collect.ENode.NamespaceTypeDef) {
          scope = symbolDef.namespaceScope;
        } else {
          throw new InternalError(
            `Symbol '${name}' of '${symbolPath}' was expected to be a namespace or struct, but it is not`
          );
        }
      }
    }

    assert(symbolId);
    return symbolId;
  }

  export function getInstanceDepsGraph(
    deps: InstanceDeps,
    instanceIds: Set<Semantic.InstanceId>
  ) {
    const instances = new Set<Semantic.InstanceId>();

    const processInstance = (inst: Semantic.InstanceId) => {
      if (instances.has(inst)) {
        return;
      }

      instances.add(inst);
      getInstanceDeps(deps, inst).forEach((d) => {
        processInstance(d);
      });
      getAllStructMemberInstanceDeps(deps, inst).forEach((d) => {
        processInstance(d);
      });
    };

    instanceIds.forEach((d) => {
      processInstance(d);
    });
    return instances;
  }

  export function getSymbolDeps(
    deps: InstanceDeps,
    symbolId: Semantic.SymbolId
  ) {
    const map = deps.symbolDependsOn.get(symbolId);
    if (!map) {
      return [];
    }

    return [...map];
  }

  export function addSymbolDeps(
    context: ElaborationContext,
    symbolId: Semantic.SymbolId,
    dependency: Semantic.InstanceId | Semantic.InstanceId[]
  ) {
    let map = context.instanceDeps.symbolDependsOn.get(symbolId);

    if (!map) {
      const set = new Set<Semantic.InstanceId>();
      context.instanceDeps.symbolDependsOn.set(symbolId, set);
      map = set;
    }

    if (Array.isArray(dependency)) {
      for (const d of dependency) {
        map.add(d);
      }
    } else {
      map.add(dependency);
    }
  }

  export function getInstanceDeps(
    deps: InstanceDeps,
    instanceId: Semantic.InstanceId
  ) {
    const map = deps.instanceDependsOn.get(instanceId);
    if (!map) {
      return [];
    }

    return [...map];
  }

  export function addInstanceDeps(
    deps: InstanceDeps,
    instanceId: Semantic.InstanceId,
    dependency: Semantic.InstanceId | Semantic.InstanceId[]
  ) {
    let map = deps.instanceDependsOn.get(instanceId);

    if (!map) {
      const set = new Set<Semantic.InstanceId>();
      deps.instanceDependsOn.set(instanceId, set);
      map = set;
    }

    if (Array.isArray(dependency)) {
      for (const d of dependency) {
        map.add(d);
      }
    } else {
      map.add(dependency);
    }
  }

  export function getAllStructMemberInstanceDeps(
    deps: InstanceDeps,
    instanceId: Semantic.InstanceId
  ) {
    const innerMap = deps.structMembersDependOn.get(instanceId);
    if (!innerMap) {
      return new Set<Semantic.InstanceId>();
    }

    const all = new Set<Semantic.InstanceId>();
    innerMap.forEach((e, _k) => {
      e.forEach((i) => {
        all.add(i);
      });
    });
    return all;
  }

  export function getStructMemberInstanceDeps(
    deps: InstanceDeps,
    instanceId: Semantic.InstanceId,
    member: Semantic.SymbolId
  ) {
    const innerMap = deps.structMembersDependOn.get(instanceId);
    if (!innerMap) {
      return new Set<Semantic.InstanceId>();
    }

    let set = innerMap.get(member);
    if (!set) {
      set = new Set<Semantic.InstanceId>();
      innerMap.set(member, set);
    }

    return [...set];
  }

  export function addStructMemberInstanceDeps(
    deps: InstanceDeps,
    instanceId: Semantic.InstanceId,
    member: Semantic.SymbolId,
    dependency: Semantic.InstanceId | Semantic.InstanceId[]
  ) {
    let innerMap = deps.structMembersDependOn.get(instanceId);
    if (!innerMap) {
      innerMap = new Map<Semantic.SymbolId, Set<Semantic.InstanceId>>();
      deps.structMembersDependOn.set(instanceId, innerMap);
    }

    let set = innerMap.get(member);
    if (!set) {
      set = new Set<Semantic.InstanceId>();
      innerMap.set(member, set);
    }

    if (Array.isArray(dependency)) {
      for (const d of dependency) {
        set.add(d);
      }
    } else {
      set.add(dependency);
    }
  }

  export type InstanceDeps = {
    instanceDependsOn: Map<Semantic.InstanceId, Set<Semantic.InstanceId>>;
    structMembersDependOn: Map<
      Semantic.InstanceId,
      Map<Semantic.SymbolId, Set<Semantic.InstanceId>>
    >;
    symbolDependsOn: Map<Semantic.SymbolId, Set<Semantic.InstanceId>>;
  };

  // Identifies the thing being elaborated by a single withContext() frame, for building
  // an elaboration path (a la a C++ "instantiation of ..." backtrace) in error messages.
  // `id` starts out null and is filled in by the caller once the real Semantic symbol/typedef
  // has been created (both function and struct elaboration create their symbol partway through
  // their own withContext callback, after the frame has already been pushed). Until it is filled
  // in, `fallbackName` is used instead so the frame is still reported if an error happens before
  // the real symbol exists.
  export type ElaborationPathEntry = {
    kind: "function" | "struct";
    fallbackName: string;
    id: Semantic.SymbolId | Semantic.TypeDefId | null;
    // Definition site of the function/struct being elaborated (not a call site: a symbol can be
    // called/instantiated from many places, but its definition is unambiguous and always available).
    sourceloc: SourceLoc;
  };

  export type ElaborationContext = {
    // Set only on frames pushed directly for a function or struct (generic) instantiation.
    // Frames pushed for other bookkeeping reasons (e.g. member access, default parameter
    // values) leave this undefined and are skipped when building the elaboration path.
    pathEntry?: ElaborationPathEntry;
    substitute: Map<Collect.SymbolId, Semantic.ExprId>;
    currentScope: Collect.ScopeId; // This is the scope in which we are elaborating and it changes (e.g. A<i32> when elaborating A<i32>.B)
    genericsScope: Collect.ScopeId; // This is the scope for generics which does not change (e.g. A<i32>.B<u8> => i32 and u8 are elaborated in the same scope)
    constraints: ConstraintSet;
    instanceDeps: InstanceDeps;

    elaborationTypeOverride: Map<Collect.SymbolId, Semantic.TypeUseId>;
    elaboratedVariables: Map<Collect.SymbolId, Semantic.SymbolId>;
    elaboratedLambdaExprs: Map<Collect.ScopeId, Semantic.ExprId>;
    elaboratedParameterPacks: Map<Collect.SymbolId, Semantic.TypeUseId[]>;
    elaborationRecursiveStructStack: Semantic.TypeDefId[];
  };

  export function makeElaborationContext(args: {
    currentScope: Collect.ScopeId;
    genericsScope: Collect.ScopeId;
    constraints: ConstraintSet;
  }): ElaborationContext {
    return {
      substitute: new Map(),
      constraints: args.constraints,
      currentScope: args.currentScope,
      genericsScope: args.genericsScope,
      instanceDeps: {
        instanceDependsOn: new Map(),
        structMembersDependOn: new Map(),
        symbolDependsOn: new Map(),
      },
      elaboratedVariables: new Map(),
      elaboratedParameterPacks: new Map(),
      elaboratedLambdaExprs: new Map(),
      elaborationTypeOverride: new Map(),
      elaborationRecursiveStructStack: [],
    };
  }

  export function isolateElaborationContext(
    parent: ElaborationContext,
    args: {
      pathEntry?: ElaborationPathEntry;
      currentScope: Collect.ScopeId;
      genericsScope: Collect.ScopeId;
      constraints: ConstraintSet;
      instanceDeps: InstanceDeps;
    }
  ): ElaborationContext {
    return {
      pathEntry: args.pathEntry,
      substitute: new Map(parent.substitute),
      constraints: args.constraints.clone(),
      currentScope: args.currentScope,
      genericsScope: args.genericsScope,
      instanceDeps: args.instanceDeps,

      elaboratedVariables: new Map(parent.elaboratedVariables),
      elaboratedParameterPacks: new Map(parent.elaboratedParameterPacks),
      elaboratedLambdaExprs: new Map(parent.elaboratedLambdaExprs),
      elaborationTypeOverride: new Map(parent.elaborationTypeOverride),
      elaborationRecursiveStructStack: [
        ...parent.elaborationRecursiveStructStack,
      ],
    };
  }

  export function mergeSubstitutionContext(
    a: ElaborationContext,
    b: ElaborationContext,
    args: {
      currentScope: Collect.ScopeId;
      genericsScope: Collect.ScopeId;
      instanceDeps: InstanceDeps;
    }
  ): ElaborationContext {
    // THE ORDER OF [a, b] IS VERY IMPORTANT, DO NOT MIX UP!!!
    const constraints = ConstraintSet.empty();
    constraints.addAll(a.constraints);
    constraints.addAll(b.constraints);
    return {
      substitute: new Map([...a.substitute, ...b.substitute]),
      constraints: constraints,
      currentScope: args.currentScope,
      genericsScope: args.genericsScope,
      instanceDeps: args.instanceDeps,
      elaboratedVariables: new Map([
        ...a.elaboratedVariables,
        ...b.elaboratedVariables,
      ]),
      elaboratedLambdaExprs: new Map([
        ...a.elaboratedLambdaExprs,
        ...b.elaboratedLambdaExprs,
      ]),
      elaboratedParameterPacks: new Map([
        ...a.elaboratedParameterPacks,
        ...b.elaboratedParameterPacks,
      ]),
      elaborationTypeOverride: new Map([
        ...a.elaborationTypeOverride,
        ...b.elaborationTypeOverride,
      ]),
      elaborationRecursiveStructStack: [
        ...a.elaborationRecursiveStructStack,
        ...b.elaborationRecursiveStructStack,
      ],
    };
  }

  export function makeInstanceId(sr: Semantic.Context) {
    return sr.nextInstanceId++ as Semantic.InstanceId;
  }

  export function SemanticallyAnalyze(
    moduleCompiler: ModuleCompiler,
    cc: CollectionContext,
    isLibrary: boolean,
    moduleName: string,
    _moduleVersion: string
  ) {
    const sr = makeContext(moduleCompiler, cc);
    analyzeInto(sr, isLibrary, moduleName);
    return sr;
  }

  /**
   * An empty analysis of a collected module. Separate from analyzeInto so a
   * reader that wants what was elaborated before an error (the language
   * server) keeps the context when analysis throws.
   */
  export function makeContext(
    moduleCompiler: ModuleCompiler,
    cc: CollectionContext
  ): Semantic.Context {
    const sr: Semantic.Context = {
      overloadedOperators: [],

      moduleCompiler: moduleCompiler,
      cc: cc,

      e: undefined as any,
      b: undefined as any,

      nextInstanceId: 1 as Semantic.InstanceId,

      elaboratedFunctionSignatures: new Map(),
      elaboratedFunctionSignaturesByName: new Map(),
      elaboratedDeepTypes: [],

      elaboratedLiteralTypes: [],
      elaboratedStructDatatypes: new Map(),
      elaboratedFuncdefSymbols: new Map(),
      internedAnonymousStructs: new Map(),
      elaboratedUntaggedUnions: new Map(),
      elaboratedTaggedUnions: new Map(),
      elaboratedEnumSymbols: new Map(),
      elaboratedTypeAliasSymbols: new Map(),
      elaboratedPrimitiveTypes: [],
      elaboratedReactiveTypes: [],
      elaboratedComputedTypes: [],
      elaboratedNamespaceSymbols: [],
      elaboratedGlobalVariableDefinitionSymbols: new Set(),
      elaboratedTypeDefSymbols: [],
      functionTypeCache: new Map(),
      callableTypeCache: new Map(),
      crossthreadCallableTypeCache: new Map(),
      deferredFunctionTypeCache: new Map(),
      fixedArrayTypeCache: [],
      dynamicArrayTypeCache: [],
      tupleTypeCache: [],
      typeInstanceCache: new Map(),

      typeDefFingerprints: new Map(),
      typeUseFingerprints: new Map(),
      typeDefFingerprintInProgress: new Set(),

      syntheticFunctions: new Map(),

      blockScopeNodes: new BrandedArray<
        Semantic.BlockScopeId,
        Semantic.BlockScope
      >([]),
      symbolNodes: new BrandedArray<Semantic.SymbolId, Semantic.Symbol>([]),
      typeDefNodes: new BrandedArray<Semantic.TypeDefId, Semantic.TypeDef>([]),
      statementNodes: new BrandedArray<
        Semantic.StatementId,
        Semantic.Statement
      >([]),
      typeUseNodes: new BrandedArray<Semantic.TypeUseId, Semantic.TypeUse>([]),
      exprNodes: new BrandedArray<Semantic.ExprId, Semantic.Expression>([]),

      syntheticScopeToVariableMap: new Map(),

      exportedCollectedSymbols: new Set(),
      elaboratedGlobalVariableSymbols: new Map(),
      exportedTypeAliases: new Set(),

      elaboratedRegexInternMap: new Map(),
      elaboratedRegexTable: new Map(),
      nextRegexId: 0n,

      elaboratedEmbeddedFileInternMap: new Map(),
      elaboratedEmbeddedFileTable: new Map(),
      nextEmbeddedFileId: 0n,

      embeddedFileFunctionMap: new Map(),

      cInjections: [],
      globalMainFunction: null,

      exportedSymbols: new Set(),
    };

    const context = makeElaborationContext({
      currentScope: cc.moduleScopeId,
      genericsScope: cc.moduleScopeId,
      constraints: ConstraintSet.empty(),
    });

    sr.e = new SemanticElaborator(sr, context);
    sr.b = new SemanticBuilder(sr);
    return sr;
  }

  /** Elaborates the whole module into sr; throws at the first error. */
  export function analyzeInto(
    sr: Semantic.Context,
    isLibrary: boolean,
    moduleName: string
  ) {
    // Before anything else: an import that names a symbol the module does not
    // have fails the build, used or not (§2.2, §D7). Running it first means the
    // diagnostic names the import rather than surfacing later as an
    // unresolvable name deep inside whatever happened to use it.
    sr.e.verifySymbolImports();

    sr.e.topLevelScope(sr.cc.moduleScopeId);
    // What a signature whose elaboration failed (an error something recovered
    // from) left waiting, now that nothing is being built.
    sr.e.runDeferredStructMethodPasses();
    assert(sr.e.deferredStructMethodPasses.length === 0);

    // Structs reached only as another struct's member type never get their
    // method list built during the recursive elaboration above, which silently
    // drops every uncalled method from the exported module interface. The
    // elaboration stack is empty again here, so sweep up whatever was missed --
    // see finalizeAllStructMethods for the full explanation.
    sr.e.finalizeAllStructMethods();

    // The crossing rule's declaration checks (S5-2), now that every type is
    // elaborated in full.
    sr.e.checkThreadingDeclarations();

    if (moduleName !== HAZE_STDLIB_NAME) {
      if (isLibrary) {
        if (sr.globalMainFunction) {
          throw new CompilerError(
            "main function is defined, but not allowed because module is built as library",
            null,
            HazeErrorCode.MainFunctionDefinedButNotAllowedBecauseModule
          );
        }
      } else {
        if (!sr.globalMainFunction) {
          throw new CompilerError(
            "No main function is defined in global scope",
            null,
            HazeErrorCode.NoMainFunctionDefinedGlobalScope
          );
        }

        const mainFunctionSymbol = sr.symbolNodes.get(sr.globalMainFunction);
        assert(mainFunctionSymbol.variant === Semantic.ENode.FunctionSymbol);
        const mainFunctionType = sr.typeDefNodes.get(mainFunctionSymbol.type);
        assert(mainFunctionType.variant === Semantic.ENode.FunctionDatatype);
        const returnType = sr.typeDefNodes.get(
          sr.typeUseNodes.get(mainFunctionType.returnType).type
        );
        if (
          returnType.variant !== Semantic.ENode.PrimitiveDatatype ||
          returnType.primitive !== EPrimitive.int
        ) {
          throw new CompilerError(
            "Main function must return int",
            mainFunctionSymbol.sourceloc,
            HazeErrorCode.MainFunctionMustReturnInt
          );
        }
      }
    }
  }

  /**
   * Whether a place is declared atomic (docs/async-decisions.md S5-6): a
   * struct field `n: atomic int` or a global `global let n: atomic int`. Its
   * type is the plain primitive; how it is accessed is the place's.
   */
  export function isAtomicPlace(
    sr: Semantic.Context,
    placeId: Semantic.ExprId
  ): boolean {
    const place = sr.exprNodes.get(placeId);
    if (place.variant === Semantic.ENode.SymbolValueExpr) {
      const symbol = sr.symbolNodes.get(place.symbol);
      return (
        symbol.variant === Semantic.ENode.VariableSymbol &&
        symbol.atomic === true
      );
    }
    if (place.variant === Semantic.ENode.MemberAccessExpr) {
      const object = sr.exprNodes.get(place.expr);
      const def = sr.typeDefNodes.get(
        sr.typeUseNodes.get(sr.e.resolveAlias(object.type)).type
      );
      if (def.variant !== Semantic.ENode.StructDatatype) {
        return false;
      }
      return def.members.some((memberId) => {
        const member = sr.symbolNodes.get(memberId);
        return (
          member.variant === Semantic.ENode.VariableSymbol &&
          member.name === place.memberName &&
          member.atomic === true
        );
      });
    }
    return false;
  }

  export function serializeMutability(typeUse: TypeUse) {
    // Outer to inner: `mut ref Foo` is mut(ref(Foo)).
    let s = "";
    if (typeUse.mutability === EDatatypeMutability.Const) {
      s += "const ";
    } else if (typeUse.mutability === EDatatypeMutability.Mut) {
      s += "mut ";
    }

    if (typeUse.storage === EStorageClass.Ref) {
      s += "ref ";
    } else if (typeUse.storage === EStorageClass.Stackref) {
      s += "stackref ";
    }

    return s;
  }

  export function serializeTypeUseWithAliasAKA(
    sr: Semantic.Context,
    datatypeId: Semantic.TypeUseId
  ): string {
    const pretty = serializeTypeUse(sr, datatypeId);
    const alias = serializeTypeUse(sr, sr.e.resolveAlias(datatypeId));
    if (pretty !== alias) {
      return `${pretty} (a.k.a ${alias})`;
    }
    return pretty;
  }

  export function serializeTypeUse(
    sr: Semantic.Context,
    datatypeId: Semantic.TypeUseId
  ): string {
    const datatype = sr.typeUseNodes.get(datatypeId);
    const names = getNamespaceChainFromDatatype(sr, datatype.type);

    let mut = serializeMutability(datatype);

    const typeDef = sr.typeDefNodes.get(datatype.type);
    if (
      typeDef.variant === Semantic.ENode.PrimitiveDatatype ||
      typeDef.variant === Semantic.ENode.ParameterPackDatatype ||
      typeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
      typeDef.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      mut = "";
    } else if (
      typeDef.variant === Semantic.ENode.StructDatatype &&
      datatype.storage === EStorageClass.Value &&
      datatype.mutability === EDatatypeMutability.Mut
    ) {
      // Mutability through a value is meaningless (and `mut Foo` on a value is
      // an error when written by a user); internal literals are created Mut,
      // so never print it back out, or exports would not re-parse.
      mut = "";
    }

    return mut + names.map((n) => n.pretty).join(".");
  }

  export function serializeLiteralType(
    sr: Semantic.Context,
    value: LiteralValue
  ) {
    if (value.type === "enum") {
      const enumType = sr.typeDefNodes.get(value.enumType);
      assert(
        enumType.variant === Semantic.ENode.EnumDatatype &&
          enumType.parentSymbolId
      );
      const def = sr.symbolNodes.get(enumType.parentSymbolId);
      assert(def.variant === Semantic.ENode.TypeDefSymbol);
      const parent = Semantic.getNamespaceChainFromDatatype(sr, def.datatype);
      return `${parent.map((p) => p.pretty).join(".")}.${value.valueName}`;
    }
    return primitiveToString(value.type);
  }

  export function serializeLiteralValue(
    sr: Semantic.Context,
    value: LiteralValue
  ) {
    if (value.type === EPrimitive.str) {
      return `${JSON.stringify(value.value)}`;
    }
    if (value.type === EPrimitive.cstr || value.type === EPrimitive.ccstr) {
      return `${JSON.stringify(value.value)}`;
    }
    if (value.type === EPrimitive.bool) {
      return `${value.value ? "true" : "false"}`;
    }
    if (value.type === EPrimitive.int) {
      return `${value.value}`;
    }
    if (value.type === EPrimitive.real) {
      return realLiteralText(value.value);
    }
    if (value.type === EPrimitive.f32 || value.type === EPrimitive.f64) {
      return `(${realLiteralText(value.value)} as ${primitiveToString(value.type)})`;
    }
    if (value.type === EPrimitive.null) {
      return "null";
    }
    if (value.type === EPrimitive.Regex) {
      return `r"${value.pattern}"${[...value.flags].join("")}`;
    }
    if (value.type === EPrimitive.none) {
      return "none";
    }
    if (value.type === "enum") {
      const parent = Semantic.getNamespaceChainFromDatatype(sr, value.enumType);
      const result = `${parent.map((p) => p.pretty).join(".")}.${value.valueName}`;
      return result;
    }
    return `(${value.value} as ${primitiveToString(value.type)})`;
  }

  export function getTypeDefChainFromDatatype(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): Semantic.TypeDefId[] {
    const type = sr.typeDefNodes.get(typeId);

    if (
      type.variant !== Semantic.ENode.StructDatatype &&
      type.variant !== Semantic.ENode.EnumDatatype &&
      type.variant !== Semantic.ENode.NamespaceDatatype
    ) {
      return [typeId];
    }

    if (type.parentSymbolId) {
      const sym = sr.symbolNodes.get(type.parentSymbolId);
      assert(sym.variant === Semantic.ENode.TypeDefSymbol);
      return [...getTypeDefChainFromDatatype(sr, sym.datatype), typeId];
    }
    return [typeId];
  }

  export function getNamespaceChainFromDatatype(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ) {
    const type = sr.typeDefNodes.get(typeId);

    if (
      type.variant !== Semantic.ENode.StructDatatype &&
      type.variant !== Semantic.ENode.EnumDatatype &&
      type.variant !== Semantic.ENode.NamespaceDatatype &&
      type.variant !== Semantic.ENode.TypeAliasDatatype
    ) {
      const mangle = mangleTypeDef(sr, typeId);
      return [
        {
          pretty: serializeTypeDef(sr, typeId),
          mangled: mangle.name,
          wasMangled: mangle.wasMangled,
          isMonomorphized: false,
          isExported: false,
          isModuleNamespace: false,
          moduleName: "",
          moduleId: "",
          moduleVersion: "",
        },
      ];
    }

    // The unroll index rides along in the mangled segment only (see
    // TypeAliasDatatypeDef.unrollIndex): same written name, distinct C types.
    const mangledName =
      type.variant === Semantic.ENode.TypeAliasDatatype && type.unrollIndex > 0
        ? `${type.name}_u${type.unrollIndex}`
        : type.name;
    let mangledSegment = mangledName.length + mangledName;
    if (
      type.variant === Semantic.ENode.NamespaceDatatype &&
      type.isModuleNamespace
    ) {
      // Was a hand-rebuilt duplicate of getModuleNamespaceMangledSegment
      // (Config.ts) that had already drifted (missing the "-"->"_"
      // sanitization the shared function does) -- now just calls it, so
      // there's exactly one place that knows this encoding, and it
      // automatically includes the module id.
      mangledSegment = getModuleNamespaceMangledSegment(
        type.moduleName,
        type.moduleVersion,
        type.moduleId
      );
    }
    const isModNs =
      type.variant === Semantic.ENode.NamespaceDatatype &&
      type.isModuleNamespace;
    const current = {
      // An anonymous struct has no name a reader or a re-parsing consumer could
      // use -- its `name` is a content-derived C identifier. It prints as its
      // members, which is exactly the syntax that produced it, so an exported
      // signature containing one re-parses in the consumer and interns back to
      // the same type (§3.5).
      pretty:
        type.variant === Semantic.ENode.StructDatatype && type.anonymous
          ? serializeAnonymousStruct(sr, type)
          : type.name,
      mangled: mangledSegment,
      wasMangled: true,
      isMonomorphized: false,
      isExported:
        type.variant !== Semantic.ENode.TypeAliasDatatype && type.export,
      isModuleNamespace: isModNs,
      moduleName: isModNs
        ? (type as Semantic.NamespaceDatatypeDef).moduleName
        : "",
      moduleId: isModNs ? (type as Semantic.NamespaceDatatypeDef).moduleId : "",
      moduleVersion: isModNs
        ? (type as Semantic.NamespaceDatatypeDef).moduleVersion
        : "",
    };
    if (
      (type.variant === Semantic.ENode.StructDatatype ||
        type.variant === Semantic.ENode.TypeAliasDatatype) &&
      type.generics.length > 0
    ) {
      current.isMonomorphized = true;
      current.pretty += `<${type.generics.map((g) => serializeExpr(sr, g)).join(", ")}>`;
      current.mangled += `I${type.generics
        .map((g) => {
          const expr = sr.exprNodes.get(g);
          if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
            return mangleTypeUse(sr, expr.type).name;
          }
          if (expr.variant === Semantic.ENode.LiteralExpr) {
            return mangleLiteralValue(sr, g).name;
          }
          assert(false);
        })
        .join("")}E`;
    }

    let fragments = [current];
    if (type.parentSymbolId) {
      const sym = sr.symbolNodes.get(type.parentSymbolId);
      if (sym.variant === Semantic.ENode.TypeDefSymbol) {
        fragments = [
          ...getNamespaceChainFromDatatype(sr, sym.datatype),
          current,
        ];
      } else if (sym.variant === Semantic.ENode.FunctionSymbol) {
        if (sym.parentSymbolId) {
          fragments = [
            ...getNamespaceChainFromSymbol(sr, sym.parentSymbolId),
            current,
          ];
        }
      } else {
        assert(false);
      }
    }
    return fragments;
  }

  export function getNamespaceChainFromSymbol(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ) {
    const symbol = sr.symbolNodes.get(symbolId);

    if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
      return getNamespaceChainFromDatatype(sr, symbol.datatype);
    }

    assert(
      symbol.variant === Semantic.ENode.FunctionSymbol ||
        symbol.variant === Semantic.ENode.VariableSymbol ||
        symbol.variant === Semantic.ENode.FunctionSignature ||
        symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
    );

    const current = {
      pretty: symbol.name,
      mangled: symbol.name.length + symbol.name,
      wasMangled: true,
      isMonomorphized: false,
      isExported:
        symbol.variant !== Semantic.ENode.FunctionSignature && symbol.export,
      isModuleNamespace: false,
      moduleName: "",
      moduleId: "",
      moduleVersion: "",
    };
    if (
      symbol.variant === Semantic.ENode.FunctionSymbol &&
      symbol.generics.length > 0
    ) {
      current.isMonomorphized = true;
      current.pretty += `<${symbol.generics.map((g) => serializeExpr(sr, g)).join(", ")}>`;
      current.mangled += `I${symbol.generics
        .map((g) => {
          const expr = sr.exprNodes.get(g);
          if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
            return mangleTypeUse(sr, expr.type).name;
          }
          if (expr.variant === Semantic.ENode.LiteralExpr) {
            return mangleLiteralValue(sr, g).name;
          }
          assert(false);
        })
        .join("")}E`;
    }

    let fragments = [current];
    if (symbol.parentSymbolId) {
      const sym = sr.symbolNodes.get(symbol.parentSymbolId);
      if (sym.variant === Semantic.ENode.TypeDefSymbol) {
        fragments = [
          ...getNamespaceChainFromDatatype(sr, sym.datatype),
          current,
        ];
      } else if (sym.variant === Semantic.ENode.FunctionSymbol) {
        fragments = [
          ...getNamespaceChainFromSymbol(sr, symbol.parentSymbolId),
          current,
        ];
      } else {
        assert(false, Semantic.ENode[sym.variant]);
      }
    }
    return fragments;
  }

  /**
   * `{ x: int, y: int }` -- an anonymous struct as the programmer would write
   * it, in DECLARED member order rather than the canonical sorted order used
   * for interning. The sort exists so two orderings are one type; showing the
   * reader a reordered version of what they wrote would be gratuitous.
   */
  /**
   * Guards against a shape that contains itself, which is legal and common:
   * `type Node = { value: int, next: ref Node | none }`. Printing one member at
   * a time would recurse forever, so a re-entry prints `{ ... }`.
   */
  const anonymousStructsBeingSerialized = new Set<Semantic.StructDatatypeDef>();

  function serializeAnonymousStruct(
    sr: Semantic.Context,
    struct: Semantic.StructDatatypeDef
  ): string {
    if (anonymousStructsBeingSerialized.has(struct)) {
      return "{ ... }";
    }
    anonymousStructsBeingSerialized.add(struct);
    try {
      return serializeAnonymousStructMembers(sr, struct);
    } finally {
      anonymousStructsBeingSerialized.delete(struct);
    }
  }

  function serializeAnonymousStructMembers(
    sr: Semantic.Context,
    struct: Semantic.StructDatatypeDef
  ): string {
    const defaults = new Map(
      struct.memberDefaultValues.map((d) => [d.memberName, d.value])
    );
    const members = struct.members.map((memberId) => {
      const member = sr.symbolNodes.get(memberId);
      assert(member.variant === Semantic.ENode.VariableSymbol);
      assert(member.type);
      const def = defaults.get(member.name);
      return `${member.name}: ${serializeTypeUse(sr, member.type)}${
        def === undefined ? "" : ` = ${serializeExpr(sr, def)}`
      }`;
    });
    return members.length === 0 ? "{ }" : `{ ${members.join(", ")} }`;
  }

  export function serializeTypeDef(
    sr: Semantic.Context,
    datatypeId: Semantic.TypeDefId,
    args?: { functionTypeAsCallable?: boolean }
  ): string {
    const datatype = sr.typeDefNodes.get(datatypeId);

    switch (datatype.variant) {
      case Semantic.ENode.PrimitiveDatatype:
        return primitiveToString(datatype.primitive);

      case Semantic.ENode.GenericParameterDatatype:
        return datatype.name;

      case Semantic.ENode.EnumDatatype:
      case Semantic.ENode.StructDatatype:
        if (
          datatype.variant === Semantic.ENode.StructDatatype &&
          datatype.anonymous
        ) {
          // Structural, so it prints as its members. Its `name` is a
          // content-derived C identifier and would tell the reader nothing.
          return serializeAnonymousStruct(sr, datatype);
        }
        if (datatype.extern === EExternLanguage.Extern_C) {
          return datatype.name;
        }
        return getNamespaceChainFromDatatype(sr, datatypeId)
          .map((n) => n.pretty)
          .join(".");

      case Semantic.ENode.TypeAliasDatatype: {
        return getNamespaceChainFromDatatype(sr, datatypeId)
          .map((n) => n.pretty)
          .join(".");
      }

      case Semantic.ENode.FunctionDatatype: {
        const blocks = [] as string[];
        if (datatype.requires.final) {
          blocks.push("final");
        }
        if (datatype.requires.noreturn) {
          blocks.push("noreturn");
        }
        if (datatype.requires.pure) {
          blocks.push("pure");
        }
        if (datatype.requires.noreturnIf) {
          blocks.push(
            `noreturn_if(${printCollectedExpr(sr.cc, datatype.requires.noreturnIf.expr)})`
          );
        }
        // `extern C` is part of the type (no context, C-callable): exported
        // signatures are re-parsed by the consumer, and diagnostics name it.
        return `(${datatype.externC ? "extern C " : ""}(${datatype.parameters
          .map(
            (p, i) =>
              `arg_${i}${p.optional ? "?" : ""}: ${serializeTypeUse(sr, p.type)}`
          )
          .join(
            ", "
          )}${datatype.vararg ? ", ..." : ""}) ${args?.functionTypeAsCallable ? "=>" : "->"} (${serializeTypeUse(
          sr,
          datatype.returnType
        )}) ${blocks.length > 0 ? ":: " + blocks.join(", ") : ""})`;
      }

      case Semantic.ENode.DeferredFunctionDatatype:
        return `(${datatype.parameters.map((p) => serializeTypeUse(sr, p.type)).join(", ")}${
          datatype.vararg ? ", ..." : ""
        }) :: deferred`;

      case Semantic.ENode.CallableDatatype:
        return `${datatype.crossthread ? "crossthread " : ""}${serializeTypeDef(sr, datatype.functionType, { functionTypeAsCallable: true })}`;

      case Semantic.ENode.NamespaceDatatype:
        return getNamespaceChainFromDatatype(sr, datatypeId)
          .map((n) => n.pretty)
          .join(".");

      case Semantic.ENode.FixedArrayDatatype: {
        const length =
          datatype.lengthParameter === null
            ? `${datatype.length}`
            : serializeTypeDef(sr, datatype.lengthParameter);
        return `[${length}]${serializeTypeUse(sr, datatype.datatype)}`;
      }

      // As written, and re-parsable by a consumer of an exported signature.
      case Semantic.ENode.TupleDatatype: {
        const elements = datatype.elements.map((e) => serializeTypeUse(sr, e));
        return elements.length === 1
          ? `(${elements[0]},)`
          : `(${elements.join(", ")})`;
      }

      case Semantic.ENode.DynamicArrayDatatype:
        return `${datatype.atomic ? "atomic " : ""}[](${serializeTypeUse(sr, datatype.datatype)})`;

      case Semantic.ENode.UntaggedUnionDatatype: {
        return (
          "(" +
          datatype.members.map((m) => serializeTypeUse(sr, m)).join(" | ") +
          ")"
        );
      }

      case Semantic.ENode.TaggedUnionDatatype: {
        return (
          `${datatype.nodiscard ? "nodiscard " : ""}union { ` +
          datatype.members
            .map((m) => `${m.tag}: ${serializeTypeUse(sr, m.type)}`)
            .join(", ") +
          " }"
        );
      }

      case Semantic.ENode.UnionTagRefDatatype: {
        return "<union-tag>";
      }

      case Semantic.ENode.ReactiveDatatype: {
        return `rx.Reactive<${serializeTypeUse(sr, datatype.wrappedType)}>`;
      }

      case Semantic.ENode.ShallowReactiveDatatype: {
        return `rx.ShallowReactive<${serializeTypeUse(sr, datatype.wrappedType)}>`;
      }

      case Semantic.ENode.DeepDatatype: {
        return `rx.Deep<${serializeTypeUse(sr, datatype.originalType)}>`;
      }

      case Semantic.ENode.ComputedDatatype: {
        return `rx.Computed<${serializeTypeUse(sr, datatype.wrappedType)}>`;
      }

      case Semantic.ENode.ParameterPackDatatype:
        if (datatype.parameters === null) {
          return "...";
        }
        return `Pack[${datatype.parameters.map((p) => {
          const param = sr.symbolNodes.get(p);
          assert(param.variant === Semantic.ENode.VariableSymbol);
          assert(param.type);
          return `${param.name}: ${serializeTypeUse(sr, param.type)}`;
        })}]`;

      case Semantic.ENode.LiteralDatatype: {
        const literal = datatype.literalValue;
        if (literal.type === EPrimitive.bool) {
          return literal.value ? "true" : "false";
        }
        if (
          literal.type === EPrimitive.str ||
          literal.type === EPrimitive.cstr ||
          literal.type === EPrimitive.ccstr
        ) {
          return `"${literal.value}"`;
        }
        if (literal.type === EPrimitive.null) {
          return "null";
        }
        if (literal.type === EPrimitive.none) {
          return "none";
        }
        if (literal.type === EPrimitive.Regex) {
          return `r"${literal.pattern}"${[...literal.flags]}`;
        }
        if (literal.type === "enum") {
          // Handle enum literals
          return `${Semantic.serializeTypeDef(sr, literal.enumType)}.${literal.valueName}`;
        }
        return `${literal.value}`;
      }

      default:
        throw new InternalError("Not handled: ");
    }
  }

  export function isSymbolExported(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ) {
    const symbol = sr.symbolNodes.get(symbolId);
    assert(
      symbol.variant === Semantic.ENode.FunctionSymbol ||
        symbol.variant === Semantic.ENode.FunctionSignature ||
        symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
    );

    if (symbol.extern === EExternLanguage.Extern_C) {
      return false;
    }

    const names = getNamespaceChainFromSymbol(sr, symbolId);
    return (
      names.some((n) => n.isExported) || ("export" in symbol && symbol.export)
    );
  }

  export function isSymbolMonomorphized(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ) {
    const symbol = sr.symbolNodes.get(symbolId);
    assert(
      symbol.variant === Semantic.ENode.FunctionSymbol ||
        symbol.variant === Semantic.ENode.FunctionSignature ||
        symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
    );

    if (symbol.extern === EExternLanguage.Extern_C) {
      return false;
    }

    const names = getNamespaceChainFromSymbol(sr, symbolId);
    return names.some((n) => n.isMonomorphized);
  }

  export function serializeFullSymbolName(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ) {
    const symbol = sr.symbolNodes.get(symbolId);

    if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
      return serializeTypeDef(sr, symbol.datatype);
    }

    assert(
      symbol.variant === Semantic.ENode.FunctionSymbol ||
        symbol.variant === Semantic.ENode.FunctionSignature ||
        symbol.variant === Semantic.ENode.VariableSymbol ||
        symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
    );

    if (symbol.extern === EExternLanguage.Extern_C) {
      return symbol.name;
    }

    const names = getNamespaceChainFromSymbol(sr, symbolId);
    return names.map((n) => n.pretty).join(".");
  }

  /** Is this elaborated function a `fn operator as()`? See mangleSymbol. */
  function isCastOperator(
    sr: Semantic.Context,
    symbol: Semantic.FunctionSymbol
  ): boolean {
    const original = sr.cc.symbolNodes.get(symbol.originalCollectedFunction);
    return (
      original.variant === Collect.ENode.FunctionSymbol &&
      original.overloadedOperator === EOverloadedOperator.Cast
    );
  }

  export function mangleSymbol(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ) {
    const symbol = sr.symbolNodes.get(symbolId);
    assert(
      symbol.variant === Semantic.ENode.FunctionSymbol ||
        symbol.variant === Semantic.ENode.VariableSymbol ||
        symbol.variant === Semantic.ENode.GlobalVariableDefinitionSymbol
    );

    if (symbol.extern === EExternLanguage.Extern_C) {
      return {
        name: symbol.name,
        wasMangled: false,
      };
    }

    let functionParameterPart = "";
    if (symbol.variant === Semantic.ENode.FunctionSymbol) {
      const ftype = sr.typeDefNodes.get(symbol.type);
      assert(ftype.variant === Semantic.ENode.FunctionDatatype);
      functionParameterPart += ftype.parameters
        .map((p) => mangleTypeUse(sr, p.type).name)
        .join("");
      if (ftype.parameters.length === 0 && !ftype.vararg) {
        functionParameterPart += "v";
      }
      if (ftype.vararg) {
        functionParameterPart += "V";
      }
      // `operator as` is the one function whose RETURN type is part of its
      // identity: it takes no parameters, so a struct's several cast operators
      // are otherwise indistinguishable and mangle to one C name. §4.3 requires
      // several to be declarable, distinguished by what they produce -- so what
      // they produce has to be in the name.
      if (isCastOperator(sr, symbol)) {
        functionParameterPart += `_to_${mangleTypeUse(sr, ftype.returnType).name}`;
      }
    }

    const names = getNamespaceChainFromSymbol(sr, symbolId);
    if (names.length === 1) {
      return {
        name: names[0].mangled + functionParameterPart,
        wasMangled: true,
      };
    }
    return {
      name: `N${names.map((n) => n.mangled).join("")}E` + functionParameterPart,
      wasMangled: true,
    };
  }

  let CallableUniqueCounter = 1;
  const CallableManglingHashStore = new Map<
    Semantic.CallableDatatypeDef,
    number
  >();

  export function makeNameSetSymbol(
    sr: Semantic.Context,
    symbolId: Semantic.SymbolId
  ): NameSet {
    const mangled = mangleSymbol(sr, symbolId);
    const pretty = serializeFullSymbolName(sr, symbolId);
    return {
      mangledName: mangled.name,
      prettyName: pretty,
      wasMangled: mangled.wasMangled,
    };
  }

  export function makeNameSetTypeDef(
    sr: Semantic.Context,
    typeDefId: Semantic.TypeDefId
  ): NameSet {
    const mangled = mangleTypeDef(sr, typeDefId);
    const pretty = serializeTypeDef(sr, typeDefId);
    return {
      mangledName: mangled.name,
      prettyName: pretty,
      wasMangled: mangled.wasMangled,
    };
  }

  export function makeNameSetTypeUse(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): NameSet {
    const mangled = mangleTypeUse(sr, typeUseId);
    const pretty = serializeTypeUse(sr, typeUseId);
    return {
      mangledName: mangled.name,
      prettyName: pretty,
      wasMangled: mangled.wasMangled,
    };
  }

  export function mangleTypeUse(
    sr: Semantic.Context,
    typeInstanceId: Semantic.TypeUseId
  ) {
    // An alias is not a C type of its own -- it mangles as whatever it
    // resolves to, storage and mutability stacked on by resolveAlias.
    //
    // Mangling it under its OWN name instead was a hard collision, not a
    // cosmetic one: `from m import Props` puts a FILE-scoped alias in every
    // file that writes it, each a distinct type node, all with a namespace
    // chain of length 1 -- so each mangled to a bare `5Props`, and any
    // structural type built on one (`() => Props` interns a callable struct)
    // emitted `struct _HClFE_f_5Props` once PER FILE. Two files importing one
    // name from one module produced a C translation unit that redefined a
    // struct. Resolved, they are one name and one definition, which is also
    // what "resolves to the target" in R&D/Aliases, Anonymous Structs and
    // Spreading.md §0.1 means once it reaches codegen.
    {
      const aliasVariant = sr.typeDefNodes.get(
        sr.typeUseNodes.get(typeInstanceId).type
      ).variant;
      if (aliasVariant === Semantic.ENode.TypeAliasDatatype) {
        const resolved = sr.e.resolveAlias(typeInstanceId);
        // A cyclic alias resolves to itself; fall through to the branch below
        // rather than recursing forever.
        if (resolved !== typeInstanceId) {
          return mangleTypeUse(sr, resolved);
        }
      }
    }

    const typeInstance = sr.typeUseNodes.get(typeInstanceId);

    const def = mangleTypeDef(sr, typeInstance.type);

    const typeDefVariant = sr.typeDefNodes.get(typeInstance.type).variant;
    if (
      typeDefVariant === Semantic.ENode.StructDatatype ||
      typeDefVariant === Semantic.ENode.DynamicArrayDatatype
    ) {
      if (typeInstance.storage === EStorageClass.Stackref) {
        def.name = "s" + def.name;
      } else if (typeInstance.storage === EStorageClass.Ref) {
        def.name = "p" + def.name;
      } else {
        def.name = "i" + def.name;
      }
      def.wasMangled = true;
    } else if (
      typeDefVariant === Semantic.ENode.CallableDatatype &&
      typeInstance.storage === EStorageClass.Stackref
    ) {
      def.name = "s" + def.name;
      def.wasMangled = true;
    } else if (typeDefVariant === Semantic.ENode.TypeAliasDatatype) {
      // Only a cyclic alias reaches here now -- everything else was resolved
      // at the top. An alias use that adds a storage class on top of the
      // alias target (`stackref StringWriter`) is a different C type from the
      // plain alias.
      const aliasDef = sr.typeDefNodes.get(typeInstance.type);
      assert(aliasDef.variant === Semantic.ENode.TypeAliasDatatype);
      const targetUse = sr.typeUseNodes.get(
        sr.e.resolveAlias(aliasDef.targetType)
      );
      if (typeInstance.storage !== targetUse.storage) {
        def.name =
          (typeInstance.storage === EStorageClass.Stackref
            ? "s"
            : typeInstance.storage === EStorageClass.Ref
              ? "p"
              : "i") + def.name;
        def.wasMangled = true;
      }
    }

    const typeVariant = sr.typeDefNodes.get(typeInstance.type).variant;
    const mutabilityIsMeaningless =
      typeVariant === Semantic.ENode.ParameterPackDatatype ||
      typeVariant === Semantic.ENode.UntaggedUnionDatatype ||
      typeVariant === Semantic.ENode.TaggedUnionDatatype ||
      typeVariant === Semantic.ENode.PrimitiveDatatype;
    if (!mutabilityIsMeaningless) {
      if (typeInstance.mutability === EDatatypeMutability.Const) {
        def.name = "c" + def.name;
        def.wasMangled = true;
      } else if (typeInstance.mutability === EDatatypeMutability.Mut) {
        def.name = "m" + def.name;
        def.wasMangled = true;
      }
    }

    return def;
  }

  export function mangleTypeDef(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): { name: string; wasMangled: boolean } {
    const type = sr.typeDefNodes.get(typeId);

    // Mangling scheme:
    //
    // These letters must not overlap from left to right, in any order, otherwise
    // mangling is non reversible and demangling becomes impossible, and conflicts appear.
    //
    // Modifiers
    // p -> ref / pointer (for structs)
    // i -> value (for structs)
    // s -> stackref (for structs and callables)
    // c -> const
    // m -> mutable
    // r -> reactive clone (TODO: Is this still relevant with rx.Deep<T>?)
    // Types
    // N -> Start of Namespace
    // I -> Start of Template
    // Cl -> Callable
    // F -> Function (and some other characters)
    // A -> Static Array
    // D -> Dynamic Array
    // S -> Slice
    // U -> UntaggedUnion
    // T -> TaggedUnion
    // R -> Reactive
    // Rs -> ShallowReactive
    // Rd -> rx.Deep<T>
    // C -> Computed
    // L -> Literal (including some other characters like b)

    switch (type.variant) {
      case Semantic.ENode.StructDatatype: {
        if (type.extern === EExternLanguage.Extern_C) {
          return {
            name: type.name,
            wasMangled: false,
          };
        }

        let prefix = "";
        if (type.reactiveClone) {
          prefix += "r";
        }

        const names = getNamespaceChainFromDatatype(sr, typeId);
        if (names.length === 1) {
          return {
            name: prefix + names[0].mangled,
            wasMangled: true,
          };
        }
        return {
          name: prefix + `N${names.map((n) => n.mangled).join("")}E`,
          wasMangled: true,
        };
      }

      case Semantic.ENode.NamespaceDatatype: {
        const names = getNamespaceChainFromDatatype(sr, typeId);
        if (names.length === 1) {
          return {
            name: names[0].mangled,
            wasMangled: true,
          };
        }
        return {
          name: `N${names.map((n) => n.mangled).join("")}E`,
          wasMangled: true,
        };
      }

      case Semantic.ENode.CallableDatatype: {
        if (!CallableManglingHashStore.has(type)) {
          CallableManglingHashStore.set(type, CallableUniqueCounter++);
        }
        const uniqueID = CallableManglingHashStore.get(type);
        assert(uniqueID);

        const func = mangleTypeDef(sr, type.functionType);

        // A crossthread closure has the plain closure's layout, but it is a
        // type of its own (S5-4), so code generic over it gets its own name.
        return {
          name: (type.crossthread ? "Ct" : "Cl") + func.name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.PrimitiveDatatype: {
        if (type.primitive === EPrimitive.Regex) {
          return {
            name: "hzstd_regex_t",
            wasMangled: false,
          };
        }
        return {
          name: "hzstd_" + primitiveToString(type.primitive) + "_t",
          wasMangled: false,
        };
      }

      case Semantic.ENode.FunctionDatatype: {
        let params = "";
        for (const p of type.parameters) {
          const ppt = sr.typeUseNodes.get(p.type);
          const pp = sr.typeDefNodes.get(ppt.type);
          if (pp.variant === Semantic.ENode.ParameterPackDatatype) {
            assert(
              pp.parameters !== null,
              "Cannot mangle an unresolved parameter pack"
            );
            for (const packParam of pp.parameters) {
              const packParamS = sr.symbolNodes.get(packParam);
              assert(packParamS.variant === Semantic.ENode.VariableSymbol);
              assert(packParamS.type);
              params += mangleTypeUse(sr, packParamS.type).name;
            }
          } else {
            params += mangleTypeUse(sr, p.type).name;
          }
        }
        let requires = "_";
        if (type.requires.final) {
          requires += "f";
        }
        if (type.requires.noreturn) {
          requires += "n";
        }
        if (type.requires.noreturnIf) {
          requires += "ni";
          requires += type.requires.noreturnIf.argIndex?.toString();
          if (type.requires.noreturnIf.operation === "noreturn-if-truthy") {
            requires += "t";
          }
          requires += "f";
        }
        if (type.requires.pure) {
          requires += "p";
        }
        // An `extern C` function type has no context parameter, so it lowers
        // to a different C type than the Haze one with the same signature.
        if (type.externC) {
          requires += "c";
        }
        requires += "_";
        return {
          name:
            "F" +
            params +
            "E" +
            requires +
            mangleTypeUse(sr, type.returnType).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.FixedArrayDatatype: {
        return {
          name: "A" + type.length + "_" + mangleTypeUse(sr, type.datatype).name,
          wasMangled: true,
        };
      }

      // "T" + count is a tagged union; "Tp" + count cannot be one.
      case Semantic.ENode.TupleDatatype: {
        return {
          name:
            "Tp" +
            type.elements.length.toString() +
            "_" +
            type.elements.map((e) => mangleTypeUse(sr, e).name).join("_"),
          wasMangled: true,
        };
      }

      case Semantic.ENode.DynamicArrayDatatype: {
        // `atomic []T` (S5-9) is a type of its own with the same C layout.
        return {
          name:
            (type.atomic ? "XaD" : "D") + mangleTypeUse(sr, type.datatype).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.SliceDatatype: {
        return {
          name: "S" + mangleTypeUse(sr, type.datatype).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.UntaggedUnionDatatype: {
        return {
          name:
            "U" +
            type.members.length.toString() +
            "_" +
            type.members.map((m) => mangleTypeUse(sr, m).name).join("_"),
          wasMangled: true,
        };
      }

      case Semantic.ENode.TaggedUnionDatatype: {
        return {
          name:
            "T" +
            type.members.length.toString() +
            "_" +
            type.members
              .map((m) => `${m.tag}${mangleTypeUse(sr, m.type).name}`)
              .join("_"),
          wasMangled: true,
        };
      }

      case Semantic.ENode.EnumDatatype: {
        if (type.extern === EExternLanguage.Extern_C) {
          return {
            name: type.name,
            wasMangled: false,
          };
        }
        let parent = "";
        if (type.parentSymbolId) {
          const sym = sr.symbolNodes.get(type.parentSymbolId);
          assert(sym.variant === Semantic.ENode.TypeDefSymbol);
          parent += mangleTypeDef(sr, sym.datatype).name;
        }
        return {
          name: parent + type.name.length + type.name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.ParameterPackDatatype: {
        return {
          name:
            type.parameters
              ?.map((p) => {
                const sym = sr.symbolNodes.get(p);
                assert(
                  sym.variant === Semantic.ENode.VariableSymbol && sym.type
                );
                return mangleTypeUse(sr, sym.type).name;
              })
              .join("") ?? "_",
          wasMangled: true,
        };
      }

      case Semantic.ENode.TypeAliasDatatype: {
        assert(type.concrete);

        // NOT resolved to the target here, unlike mangleTypeUse above: a
        // typedef name cannot carry a storage class, so an alias whose target
        // is a `ref struct` would come back without the `p` its own target
        // type USE has -- and `typedef Match* X;` would be emitted under the
        // plain struct's name. The alias keeps a name of its own; nothing
        // else refers to it, because every use resolves past it.
        const names = getNamespaceChainFromDatatype(sr, typeId);
        if (names.length === 1) {
          return {
            name: names[0].mangled,
            wasMangled: true,
          };
        }
        return {
          name: `N${names.map((n) => n.mangled).join("")}E`,
          wasMangled: true,
        };
      }

      case Semantic.ENode.UnionTagRefDatatype: {
        assert(false, "Union tag ref cannot be mangled");
        throw new Error();
      }

      case Semantic.ENode.GenericParameterDatatype: {
        return {
          name: type.name.length + type.name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.ReactiveDatatype: {
        return {
          name: "R" + mangleTypeUse(sr, type.wrappedType).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.ShallowReactiveDatatype: {
        return {
          name: "Rs" + mangleTypeUse(sr, type.wrappedType).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.DeepDatatype: {
        return {
          name: "Rd" + mangleTypeUse(sr, type.clonedType).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.ComputedDatatype: {
        return {
          name: "C" + mangleTypeUse(sr, type.wrappedType).name,
          wasMangled: true,
        };
      }

      case Semantic.ENode.LiteralDatatype: {
        const literal = type.literalValue;
        const literalType = literal.type;
        if (literalType === EPrimitive.bool) {
          return {
            name: `Lb${literal.value ? "1" : "0"}E`,
            wasMangled: true,
          };
        }
        if (
          literalType === EPrimitive.str ||
          literalType === EPrimitive.cstr ||
          literalType === EPrimitive.ccstr
        ) {
          const utf8 = new TextEncoder().encode(literal.value);
          let base64 = btoa(String.fromCharCode(...utf8));
          // make it C-identifier-safe: base64 → base64url (replace +/ with _)
          base64 = base64
            .replace(/\+/g, "_")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
          return {
            name: `Ls${base64}E`,
            wasMangled: true,
          };
        }
        if (literalType === EPrimitive.null) {
          return {
            name: "4null",
            wasMangled: true,
          };
        }
        if (literalType === EPrimitive.none) {
          return {
            name: "4none",
            wasMangled: true,
          };
        }
        if (literalType === EPrimitive.Regex) {
          return {
            name: "5Regex",
            wasMangled: true,
          };
        }
        if (literalType === "enum") {
          const enumType = sr.typeDefNodes.get(literal.enumType);
          assert(
            enumType.variant === Semantic.ENode.EnumDatatype &&
              enumType.parentSymbolId
          );
          const enumParentSym = sr.symbolNodes.get(enumType.parentSymbolId);
          assert(enumParentSym.variant === Semantic.ENode.TypeDefSymbol);
          return {
            name: `Le${mangleTypeDef(sr, enumParentSym.datatype).name}_${literal.valueName}`,
            wasMangled: true,
          };
        }
        // A numeric literal type. Its value is what makes it this type --
        // `1 | 2` and `1 | 3` are different, and a generic instantiated over
        // each must not become one C function defined twice -- and so is its
        // primitive: `1` as a u8 is not `1` as an int.
        const name = primitiveToString(literalType);
        const value = literal.value
          .toString()
          .replace(/-/g, "n")
          .replace(/\./g, "_")
          .replace(/\+/g, "p");
        return {
          name: `L${name.length}${name}${value}E`,
          wasMangled: true,
        };
      }

      default:
        throw new InternalError("Unhandled variant: " + type.variant);
    }
  }

  export function mangleLiteralValue(sr: Semantic.Context, exprId: ExprId) {
    const expr = sr.exprNodes.get(exprId);
    assert(expr.variant === Semantic.ENode.LiteralExpr);
    const literal = expr.literal;
    const literalType = literal.type;
    if (literalType === EPrimitive.bool) {
      return {
        name: `Lb${literal.value ? "1" : "0"}E`,
        wasMangled: true,
      };
    }
    if (
      literalType === EPrimitive.str ||
      literalType === EPrimitive.cstr ||
      literalType === EPrimitive.ccstr
    ) {
      const utf8 = new TextEncoder().encode(literal.value);
      let base64 = btoa(String.fromCharCode(...utf8));
      // make it C-identifier-safe: base64 → base64url (replace +/ with _)
      base64 = base64
        .replace(/\+/g, "_")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      return {
        name: `Ls${base64}E`,
        wasMangled: true,
      };
    }
    if (literalType === EPrimitive.null) {
      return {
        name: "4null",
        wasMangled: true,
      };
    }
    if (literalType === EPrimitive.none) {
      return {
        name: "4none",
        wasMangled: true,
      };
    }
    if (literalType === EPrimitive.Regex) {
      return {
        name: "5Regex",
        wasMangled: true,
      };
    }
    if (literalType === "enum") {
      const enumType = sr.typeDefNodes.get(literal.enumType);
      assert(
        enumType.variant === Semantic.ENode.EnumDatatype &&
          enumType.parentSymbolId
      );

      const sym = sr.symbolNodes.get(enumType.parentSymbolId);
      assert(sym.variant === Semantic.ENode.TypeDefSymbol);

      const parent = mangleTypeDef(sr, sym.datatype);
      if (parent.wasMangled) {
        return {
          name: parent.name + literal.valueName.length + literal.valueName,
          wasMangled: true,
        };
      }
      return {
        name: literal.valueName,
        wasMangled: false,
      };
    }
    if (Number.isInteger(literalType)) {
      assert(typeof literal.value === "bigint");
      return {
        name:
          literal.value < 0 ? `Lin${-literal.value}E` : `Li${literal.value}E`,
        wasMangled: true,
      };
    }
    const repr = literal.value.toString().replace("-", "n").replace(".", "_");
    return {
      name: `Lf${repr}E`,
      wasMangled: true,
    };
  }

  export function serializeExpr(
    sr: Semantic.Context,
    exprId: Semantic.ExprId
  ): string {
    const expr = sr.exprNodes.get(exprId);

    switch (expr.variant) {
      case Semantic.ENode.BinaryExpr:
        return `(${serializeExpr(sr, expr.left)} ${BinaryOperationToString(
          expr.operation
        )} ${serializeExpr(sr, expr.right)})`;

      case Semantic.ENode.ValueToUnionCastExpr: {
        return `(${serializeExpr(sr, expr.expr)} as (${serializeTypeUse(sr, expr.type)}))`;
      }

      case Semantic.ENode.UnionToValueCastExpr: {
        return `(${serializeExpr(sr, expr.expr)} as tag ${expr.tag})`;
      }

      case Semantic.ENode.UnionTagCheckExpr: {
        const operator = expr.invertCheck ? "is not" : "is";
        return `(${serializeExpr(sr, expr.expr)} ${operator} [${expr.comparisonTypesAnd
          .map((t) => {
            return Semantic.serializeTypeUse(sr, t);
          })
          .join(", ")}])`;
      }

      case Semantic.ENode.UnionToUnionCastExpr: {
        return `(${serializeExpr(sr, expr.expr)} as (${serializeTypeUse(sr, expr.type)}))`;
      }

      case Semantic.ENode.UnionMemberSelectExpr: {
        return `${serializeExpr(sr, expr.union)}.${expr.memberName}`;
      }

      case Semantic.ENode.UnaryExpr:
        return `(${UnaryOperationToString(expr.operation)} ${serializeExpr(sr, expr.expr)})`;

      case Semantic.ENode.SizeofExpr:
        return `sizeof(${serializeExpr(sr, expr.valueExpr)})`;

      case Semantic.ENode.AtomicOpExpr:
        return `${serializeExpr(sr, expr.target)}.${expr.op}(${expr.args.map((a) => serializeExpr(sr, a)).join(", ")})`;

      case Semantic.ENode.AlignofExpr:
        return `alignof(${serializeExpr(sr, expr.valueExpr)})`;

      case Semantic.ENode.ExplicitCastExpr:
        return `(${serializeExpr(sr, expr.expr)} as ${serializeTypeUse(sr, expr.type)})`;

      case Semantic.ENode.ExprCallExpr:
        return `(${serializeExpr(sr, expr.calledExpr)}(${expr.arguments
          .map((a) => serializeExpr(sr, a))
          .join(", ")}))`;

      case Semantic.ENode.SymbolValueExpr: {
        const symbol = sr.symbolNodes.get(expr.symbol);
        // Report the name the programmer actually wrote. Naming the target
        // instead sends the reader looking for a symbol their file never
        // mentions.
        if (expr.aliasedVia !== undefined) {
          return expr.aliasedVia;
        }
        if (symbol.variant === Semantic.ENode.VariableSymbol) {
          return symbol.name;
        }
        if (symbol.variant === Semantic.ENode.TypeDefSymbol) {
          return Semantic.serializeTypeDef(sr, symbol.datatype);
        }
        if (symbol.variant === Semantic.ENode.FunctionSymbol) {
          const generic =
            symbol.generics.length > 0
              ? "<" +
                symbol.generics.map((g) => serializeExpr(sr, g)).join(", ") +
                ">"
              : "";
          return serializeFullSymbolName(sr, expr.symbol) + generic;
        }
        throw new InternalError("Symbol not supported: " + symbol.variant);
      }

      case Semantic.ENode.StructLiteralExpr: {
        const typeUse = sr.typeUseNodes.get(expr.type);
        const baseName = getNamespaceChainFromDatatype(sr, typeUse.type)
          .map((n) => n.pretty)
          .join(".");
        const literal = `${baseName} { ${expr.assign
          .map((a) => `${a.name}: ${serializeExpr(sr, a.value)}`)
          .join(", ")} }`;
        if (
          typeUse.storage !== EStorageClass.Value ||
          typeUse.mutability !== EDatatypeMutability.Default
        ) {
          return `(${literal}) as ${serializeTypeUse(sr, expr.type)}`;
        }
        return literal;
      }

      case Semantic.ENode.LiteralExpr: {
        return serializeLiteralValue(sr, expr.literal);
      }

      case Semantic.ENode.MemberAccessExpr:
        return `(${serializeExpr(sr, expr.expr)}.${expr.memberName})`;

      case Semantic.ENode.CallableExpr: {
        const parts = [] as string[];
        parts.push(serializeFullSymbolName(sr, expr.functionSymbol));
        return `Callable(${parts.join(", ")})`;
      }

      case Semantic.ENode.BlockScopeExpr: {
        return "do { ... }";
      }

      case Semantic.ENode.AddressOfExpr:
        return `&${serializeExpr(sr, expr.expr)}`;

      case Semantic.ENode.DereferenceExpr:
        return `*${serializeExpr(sr, expr.expr)}`;

      case Semantic.ENode.ExprAssignmentExpr:
        return `${serializeExpr(sr, expr.target)} = ${serializeExpr(sr, expr.value)}`;

      case Semantic.ENode.DatatypeAsValueExpr:
        return `${serializeTypeUse(sr, expr.type)}`;

      case Semantic.ENode.ArrayLiteralExpr: {
        return `([${expr.elements
          .map((v) => serializeExpr(sr, v))
          .join(", ")}] as (${Semantic.serializeTypeUse(sr, expr.type)}))`;
      }

      case Semantic.ENode.ArraySubscriptExpr: {
        const indices: string[] = [];
        for (const index of expr.indices) {
          indices.push(serializeExpr(sr, index));
        }
        return `${serializeExpr(sr, expr.expr)}[${indices.join(", ")}]`;
      }

      case Semantic.ENode.StringSubscriptExpr: {
        const indices: string[] = [];
        indices.push(serializeExpr(sr, expr.index));
        return `${serializeExpr(sr, expr.expr)}[${indices.join(", ")}]`;
      }

      case Semantic.ENode.StringConstructExpr: {
        if (expr.value.variant === "data-length") {
          return `str(${serializeExpr(sr, expr.value.data)}, ${serializeExpr(
            sr,
            expr.value.length
          )})`;
        }
        assert(false);
        throw new Error();
      }

      case Semantic.ENode.AttemptExpr: {
        return "attempt {...} else {...}";
      }

      case Semantic.ENode.AttemptErrorPropagationExpr: {
        return `(${Semantic.serializeExpr(sr, expr.expr)})?!`;
      }

      case Semantic.ENode.ComputedReadExpr: {
        return `(${Semantic.serializeExpr(sr, expr.value)})`;
      }

      case Semantic.ENode.UnionTagReferenceExpr: {
        return `${Semantic.serializeTypeDef(sr, expr.unionType)}.${expr.tag}`;
      }

      case Semantic.ENode.ArraySliceExpr: {
        const indices: string[] = [];
        for (const index of expr.indices) {
          if (index.start && index.end) {
            indices.push(
              serializeExpr(sr, index.start) +
                ":" +
                serializeExpr(sr, index.end)
            );
          } else if (index.start) {
            indices.push(serializeExpr(sr, index.start));
          } else if (index.end) {
            indices.push(serializeExpr(sr, index.end));
          } else {
            assert(false);
          }
        }
        return `${serializeExpr(sr, expr.expr)}[${indices.join(", ")}]`;
      }

      case Semantic.ENode.IntrinsicSymbol: {
        switch (expr.intrinsicType) {
          case Semantic.EIntrinsicType.EmbedFileText:
            return "builtin.embed_file_text";
          case Semantic.EIntrinsicType.EmbedFileBinary:
            return "builtin.embed_file_binary";
          case Semantic.EIntrinsicType.EmbedFilePath:
            return "builtin.embed_file_path";
          default:
            break;
        }
        assert(false, "Unknown intrinsic type");
        throw new Error();
      }

      default:
        assert(false, Semantic.ENode[expr.variant]);
    }
  }

  export enum FlowType {
    NoReturn = 0, // Control never comes back: Program terminates or infinite loop
    Return = 1, // Control exits the current context and returns from the containing function
    Raise = 2, // Control exits the current context and jumps to the nearest attempt/else construct
    Fallthrough = 3, // Control continues normally
    Break = 4, // Control exits the current context and jumps past the end of the innermost enclosing loop
    Continue = 5, // Control exits the current context and jumps to the next iteration of the innermost enclosing loop
  }

  export class FlowResult {
    private set = new Set<FlowType>();

    private constructor() {}

    static empty() {
      return new FlowResult();
    }

    static fallthrough() {
      const result = new FlowResult();
      result.add(FlowType.Fallthrough);
      return result;
    }

    static return() {
      const result = new FlowResult();
      result.add(FlowType.Return);
      return result;
    }

    static break() {
      const result = new FlowResult();
      result.add(FlowType.Break);
      return result;
    }

    static continue() {
      const result = new FlowResult();
      result.add(FlowType.Continue);
      return result;
    }

    clone() {
      const result = new FlowResult();
      result.addAll(this);
      return result;
    }

    get() {
      return this.set;
    }

    has(type: FlowType) {
      return this.set.has(type);
    }

    add(type: FlowType) {
      this.set.add(type);
    }

    remove(type: FlowType) {
      this.set.delete(type);
    }

    addAll(result: FlowResult) {
      for (const a of result.set) {
        this.set.add(a);
      }
    }

    with(type: FlowType) {
      const result = this.clone();
      result.add(type);
      return result;
    }

    withAll(r: FlowResult) {
      const result = this.clone();
      result.addAll(r);
      return result;
    }

    addExitFlows(src: FlowResult) {
      for (const f of src.get()) {
        if (f !== FlowType.Fallthrough) {
          this.add(f);
        }
      }
    }
  }

  export class WriteResult {
    private set = new Set<Semantic.SymbolId>();

    private constructor() {}

    static empty() {
      return new WriteResult();
    }

    clone() {
      const result = new WriteResult();
      result.addAll(this);
      return result;
    }

    get() {
      return this.set;
    }

    add(type: Semantic.SymbolId) {
      this.set.add(type);
    }

    has(id: Semantic.SymbolId) {
      return this.set.has(id);
    }

    addAll(result: WriteResult) {
      for (const a of result.set) {
        this.set.add(a);
      }
    }

    with(type: Semantic.SymbolId) {
      const result = this.clone();
      result.add(type);
      return result;
    }

    withAll(r: WriteResult) {
      const result = this.clone();
      result.addAll(r);
      return result;
    }
  }
}
