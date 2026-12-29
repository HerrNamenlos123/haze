import { join } from "node:path";
import type { ModuleCompiler } from "../ModuleCompiler/ModuleCompiler";
import {
  type ASTBinaryExpr,
  type ASTCInjectDirective,
  type ASTEnumValueDefinition,
  type ASTExpr,
  type ASTFunctionDefinition,
  type ASTGlobalVariableDefinition,
  type ASTMetaAnnotationItem,
  type ASTModuleImport,
  type ASTRoot,
  type ASTScope,
  type ASTStructDefinition,
  type ASTStructMemberDefinition,
  type ASTSymbolDefinition,
  type ASTSymbolImport,
  type ASTSymbolValueExpr,
  type ASTTaggedUnionTypeExpr,
  type ASTAliasDef,
  type ASTTypeDef,
  type ASTVariableDefinitionStatement,
  AssignmentOperationToString,
  BinaryOperationToString,
  type EAssignmentOperation,
  EBinaryOperation,
  EDatatypeMutability,
  EExternLanguage,
  EGlobalStorage,
  type EIncrOperation,
  type EOverloadedOperator,
  EUnaryOperation,
  EVariableMutability,
  UnaryOperationToString,
  type EStorageClass,
} from "../shared/AST";
import {
  ECollectionMode,
  getModuleGlobalNamespaceName,
  type ModuleConfig,
} from "../shared/Config";
import {
  type Brand,
  BrandedArray,
  EMethodType,
  EPrimitive,
  EStructCrossthread,
  ETypeModifier,
  EVariableContext,
  type LiteralValue,
} from "../shared/common";
import {
  assert,
  CompilerError,
  formatSourceLoc,
  InternalError,
  type SourceLoc,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { makeTempId, makeTempName } from "../shared/store";

const RESERVED_METHOD_NAMES = ["toString", "clone", "freezeClone"];

export type CollectionContext = {
  config: ModuleConfig;
  moduleScopeId: Collect.ScopeId;
  moduleCompiler: ModuleCompiler;

  exprNodes: BrandedArray<Collect.ExprId, Collect.Expressions>;
  symbolNodes: BrandedArray<Collect.SymbolId, Collect.Symbols>;
  typeDefNodes: BrandedArray<Collect.TypeDefId, Collect.TypeDef>;
  nsSharedInstances: BrandedArray<
    Collect.NSSharedInstanceId,
    Collect.NamespaceSharedInstance
  >;
  statementNodes: BrandedArray<Collect.StatementId, Collect.Statements>;
  scopeNodes: BrandedArray<Collect.ScopeId, Collect.Scope>;

  // Helper utilities
  overloadGroups: Set<Collect.SymbolId>;
  blockScopes: Set<Collect.ScopeId>;
  elaboratedNamespacesAndStructs: Set<Collect.TypeDefId>;

  exportedGenericSymbols: Set<Collect.SymbolId>;

  /**
   * `from m import a;` where `m` has no `a`.
   *
   * The alias is created regardless -- it is just a name bound to a member
   * access -- so nothing would ever notice the mistake unless the alias were
   * used. §D7 says an import that names something the module does not export
   * fails the build whether or not it is used, so the check is recorded here at
   * collection time and run at pre-elaboration, which is the first point where
   * the imported module's symbols are actually known.
   */
  symbolImportsToVerify: {
    aliasTypeDef: Collect.TypeDefId;
    moduleName: string;
    /** The module's generated global namespace, e.g. `m_v1_0_0_AbC12xY9`. */
    importedNamespace: string;
    /** The name in the module. */
    symbolName: string;
    /** The name it was bound to here -- differs under `as`. */
    boundName: string;
    sourceloc: SourceLoc;
  }[];
};

export function funcSymHasParameterPack(
  cc: CollectionContext,
  id: Collect.SymbolId
) {
  const funcsym = cc.symbolNodes.get(id);
  assert(funcsym.variant === Collect.ENode.FunctionSymbol);
  return funcsym.parameters.some((p) => p.kind === "param-pack");
}

export function makeCollectionContext(
  config: ModuleConfig,
  moduleCompiler: ModuleCompiler
): CollectionContext {
  const cc: CollectionContext = {
    config: config,
    moduleCompiler: moduleCompiler,
    moduleScopeId: -1 as Collect.ScopeId,

    exprNodes: new BrandedArray([]),
    typeDefNodes: new BrandedArray([]),
    nsSharedInstances: new BrandedArray([]),
    scopeNodes: new BrandedArray([]),
    symbolNodes: new BrandedArray([]),
    statementNodes: new BrandedArray([]),

    blockScopes: new Set(),
    overloadGroups: new Set(),
    exportedGenericSymbols: new Set<Collect.SymbolId>(),
    elaboratedNamespacesAndStructs: new Set(),
    symbolImportsToVerify: [],
  };

  const [_, moduleScopeId] = Collect.makeScope(cc, {
    variant: Collect.ENode.ModuleScope,
    scopes: new Set(),
    symbols: new Set(),
  });
  cc.moduleScopeId = moduleScopeId;
  return cc;
}

export namespace Collect {
  export type ExprId = Brand<number, "CollectExpr">;
  export type SymbolId = Brand<number, "CollectSymbol">;
  export type TypeDefId = Brand<number, "CollectTypeDef">;
  // export type TypeUseId = Brand<number, "CollectTypeUse">;
  export type NSSharedInstanceId = Brand<number, "CollectNSSharedInstance">;
  export type StatementId = Brand<number, "CollectStatement">;
  export type ScopeId = Brand<number, "CollectScope">;

  export enum ENode {
    ModuleScope,
    UnitScope,
    FileScope,
    ExportScope,
    FunctionScope,
    LambdaScope,
    StructLexicalScope,
    StructFieldScope,
    TypeDefScope,
    NamespaceScope,
    BlockScope,
    FunctionOverloadGroupSymbol,
    FunctionSymbol,
    VariableSymbol,
    TypeDefSymbol,
    AliasDef,
    StackArrayTypeDefinitionExpr,
    DynamicArrayTypeDefinitionExpr,
    UntaggedUnionTypeDefinitionExpr,
    TaggedUnionTypeDefinitionExpr,
    EnumTypeDef,
    StructTypeDef,
    NamespaceSharedInstance,
    NamespaceTypeDef,
    GenericTypeParameterSymbol,
    CInjectDirective,
    ExprStatement,
    IfStatement,
    ForStatement,
    ForEachStatement,
    WhileStatement,
    ReturnStatement,
    RaiseStatement,
    BreakStatement,
    ContinueStatement,
    InlineCStatement,
    BlockScopeExpr,
    VariableDefinitionStatement,
    CallableTypeDefinitionExpr,
    FunctionTypeDefinitionExpr,
    ParenthesisExpr,
    ErrorPropagationExpr,
    UnsafeExpr,
    BinaryExpr,
    TypeOfExpr,
    AnonStructTypeExpr,
    LiteralExpr,
    FStringExpr,
    UnaryExpr,
    TernaryExpr,
    ExprCallExpr,
    SpreadExpr,
    SymbolValueExpr,
    ExplicitSymbolValueExpr,
    CallableExpr,
    ExplicitCastExpr,
    ExprIsTypeExpr,
    MemberAccessExpr,
    OptionalChainingMemberAccessExpr,
    ComptimeMemberAccessExpr,
    ExprAssignmentExpr,
    AggregateLiteralExpr,
    ArraySubscriptExpr,
    TypeLiteralExpr,
    TypeModifierExpr,
    AttemptExpr,
    PreIncrExpr,
    PostIncrExpr,
    // Tuples (docs/tuples.md)
    TupleTypeDefinitionExpr,
    TupleLiteralExpr,
    TupleDestructuringStatement,
    // Specials
    ModuleImport,
    SymbolImport,
  }

  /// ===============================================================
  /// ===                         Scopes                          ===
  /// ===============================================================

  export type ModuleScope = {
    variant: ENode.ModuleScope;
    symbols: Set<Collect.SymbolId>;
    scopes: Set<Collect.ScopeId>;
  };

  export type UnitScope = {
    variant: ENode.UnitScope;
    parentScope: Collect.ScopeId;
    symbols: Set<Collect.SymbolId>;
    scopes: Set<Collect.ScopeId>;
  };

  export type FileScope = {
    variant: ENode.FileScope;
    filepath: string;
    parentScope: Collect.ScopeId;
    symbols: Set<Collect.SymbolId>;
  };

  export type FunctionScope = {
    variant: ENode.FunctionScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    blockScope: Collect.ScopeId;
    symbols: Set<Collect.SymbolId>;
  };

  export type LambdaScope = {
    variant: ENode.LambdaScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    functionScope: Collect.ScopeId;
    symbols: Set<Collect.SymbolId>;
  };

  export type StructFieldScope = {
    variant: ENode.StructFieldScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    symbols: Set<Collect.SymbolId>;
  };

  export type StructLexicalScope = {
    variant: ENode.StructLexicalScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    symbols: Set<Collect.SymbolId>;
  };

  export type TypeDefScope = {
    variant: ENode.TypeDefScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    symbols: Set<Collect.SymbolId>;
  };

  export type NamespaceScope = {
    variant: ENode.NamespaceScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    symbols: Set<Collect.SymbolId>;
  };

  export type BlockScope = {
    variant: ENode.BlockScope;
    parentScope: Collect.ScopeId;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
    statements: Collect.StatementId[];
    unsafe: boolean;
    emittedExpr: Collect.ExprId | null;
    symbols: Set<Collect.SymbolId>;
  };

  export type Scope =
    | ModuleScope
    | UnitScope
    | FileScope
    | FunctionScope
    | LambdaScope
    | StructFieldScope
    | StructLexicalScope
    | NamespaceScope
    | TypeDefScope
    | BlockScope;

  /// ===============================================================
  /// ===                          Symbols                        ===
  /// ===============================================================

  export type ParameterValue =
    | {
        kind: "normal";
        name: string;
        // null only for a closure (=>) parameter with no explicit type annotation,
        // to be inferred from context during elaboration; see Elaborate.ts callableExpr().
        type: Collect.ExprId | null;
        optional: boolean;
        // `immediate (..) => R`: the function promises to call this callable
        // synchronously inside its own body and never retain it (verified in
        // elaboration, see Elaborate.ts escape tracking). Lets a call site
        // build the closure's env on the stack and lets narrowing flow into
        // the lambda body.
        immediate: boolean;
        defaultParameterValue: Collect.ExprId | null;
        sourceloc: SourceLoc;
      }
    | {
        kind: "param-pack";
        name: string;
        sourceloc: SourceLoc;
      };

  export type FunctionSymbol = {
    variant: ENode.FunctionSymbol;
    comptime: boolean;
    parentScope: Collect.ScopeId;
    staticMethod: boolean;
    // `private fn` in a struct: only code inside the struct's body may name it.
    private: boolean;
    overloadGroup: Collect.SymbolId;
    overloadedOperator?: EOverloadedOperator;
    parameterSymbols: Set<SymbolId>;
    generics: Collect.SymbolId[];
    name: string;
    requires: FunctionRequiresBlock;
    returnType: Collect.ExprId | null;
    parameters: ParameterValue[];
    hasParamPack: boolean;
    vararg: boolean;
    export: boolean;
    pub: boolean;
    noemit: boolean;
    methodType: EMethodType;
    methodRequiredMutability:
      | EDatatypeMutability.Const
      | EDatatypeMutability.Mut
      | null;
    // `ref fn` / `stackref fn` (R&D/Storage Classes and References.md §12.3)
    methodReceiverStorage: EStorageClass.Ref | EStorageClass.Stackref | null;
    extern: EExternLanguage;
    // `:: context` on an `extern C` function without a body: it takes the
    // context first all the same (C401). Module interfaces write it for
    // `extern C` functions with a Haze body.
    declaresContext: boolean;
    sourceloc: SourceLoc;
    // The scope of the body; null for a declaration without one.
    functionScope: Collect.ScopeId | null;
    // The scope the signature is elaborated in: the function scope if there is
    // a body, else a scope of its own that holds only `context`. A default
    // parameter value is evaluated by the caller, so `context` in it is the
    // caller's context, also for a declaration without a body (a module
    // interface, a C-implemented entry).
    signatureScope: Collect.ScopeId;
    originalSourcecode: string;
  };

  export type VariableSymbol = {
    variant: ENode.VariableSymbol;
    name: string;
    comptime: boolean;
    globalValueInitializer: Collect.ExprId | null;
    // A global's own keywords; false and None for every other variable.
    export: boolean;
    extern: EExternLanguage;
    inScope: Collect.ScopeId;
    type: Collect.ExprId | null;
    mutability: EVariableMutability;
    variableContext: EVariableContext;
    // `private` on a struct member: only code inside the struct's body may name
    // it. false for everything that is not a struct member.
    private: boolean;
    // `unsafe` on a member of an atomic struct (docs/async-decisions.md S5-7).
    // false for everything that is not a struct member.
    unsafe: boolean;
    // `tasklocal` / `global` on a global variable; null for everything that is
    // not one.
    globalStorage: EGlobalStorage | null;
    sourceloc: SourceLoc;
  };

  export type TypeDefSymbol = {
    variant: ENode.TypeDefSymbol;
    name: string;
    export: boolean;
    inScope: Collect.ScopeId;
    typeDef: Collect.TypeDefId;
    sourceloc: SourceLoc;
  };

  export type FunctionOverloadGroupSymbol = {
    variant: ENode.FunctionOverloadGroupSymbol;
    parentScope: Collect.ScopeId;
    name: string;
    overloadedOperator?: EOverloadedOperator;
    overloads: Set<Collect.SymbolId>;
  };

  export type CInjectDirective = {
    variant: ENode.CInjectDirective;
    expr: Collect.ExprId;
    export: boolean;
    sourceloc: SourceLoc;
  };

  export type GenericTypeParameterSymbol = {
    variant: ENode.GenericTypeParameterSymbol;
    name: string;
    owningSymbol: Collect.SymbolId;
    sourceloc: SourceLoc;
  };

  export type Symbols =
    | FunctionSymbol
    | VariableSymbol
    | TypeDefSymbol
    | FunctionOverloadGroupSymbol
    | GenericTypeParameterSymbol
    | CInjectDirective;

  /**
   * `type Foo = Bar;` and `alias foo = m.bar;` -- one node, two keywords.
   *
   * `alias` names any symbol: a datatype, a namespace, a function overload
   * group, a global variable, an enum member, or another alias. `type` is the
   * same thing plus a check that the target resolves to a datatype, and
   * `typeOnly` is the only record of which keyword was written (§1.1).
   *
   * `import m;` synthesises one of these too, with the module's generated
   * global namespace as the target -- which is why aliasing a *symbol* through
   * this node was already proven before `alias` existed.
   */
  export type AliasDef = {
    variant: ENode.AliasDef;
    name: string;
    /** Written as `type`: the target must resolve to a datatype. */
    typeOnly: boolean;
    inScope: Collect.ScopeId;
    generics: Collect.SymbolId[];
    genericScope: Collect.ScopeId;
    target: Collect.ExprId;
    annotations: ASTMetaAnnotationItem[];
    sourceloc: SourceLoc;
  };

  export type EnumValue = {
    name: string;
    value: Collect.ExprId | null;
    sourceloc: SourceLoc;
  };

  export type EnumTypeDef = {
    variant: ENode.EnumTypeDef;
    parentScope: Collect.ScopeId;
    name: string;
    export: boolean;
    pub: boolean;
    bitflag: boolean;
    unscoped: boolean;
    extern: EExternLanguage;
    values: EnumValue[];
    noemit: boolean;
    sourceloc: SourceLoc;
    structScope: Collect.ScopeId;
    originalSourcecode: string;
  };

  export type StructTypeDef = {
    variant: ENode.StructTypeDef;
    /**
     * Written inline in a type position (`{ x: int, y: int }`) rather than
     * declared with `struct`.
     *
     * An anonymous struct is STRUCTURAL: two with the same members are one
     * type, everywhere, across modules -- so it is interned by a canonical key
     * at elaboration rather than being its own nominal identity. It has no
     * methods, operators or constructors, deliberately: if every structurally
     * identical use is the same type, "which methods apply here" has no answer.
     */
    anonymous: boolean;
    fullyQualifiedName: string;
    parentScope: Collect.ScopeId;
    generics: Collect.SymbolId[];
    optional: Set<string>;
    defaultMemberValues: {
      name: string;
      value: Collect.ExprId;
    }[];
    /**
     * `[[json.ignore]] cache: T;` -- the annotations written on a member,
     * listed only for the members that have any. They live on the struct
     * rather than on the member's VariableSymbol for the same reason the
     * defaults above do: they describe the member's role in the struct, and
     * the struct is what reflection (`T.hasFieldAttribute`) asks.
     */
    memberAnnotations: {
      name: string;
      annotations: ASTMetaAnnotationItem[];
    }[];
    name: string;
    export: boolean;
    opaque: boolean;
    plain: boolean;
    refByDefault: boolean;
    nocopy: boolean;
    // `atomic struct` (S5-7) and `crossthread` / `unsafe crossthread` (S5-4).
    atomic: boolean;
    crossthread: EStructCrossthread;
    pub: boolean;
    extern: EExternLanguage;
    noemit: boolean;
    sourceloc: SourceLoc;
    lexicalScope: Collect.ScopeId; // The lexical scope contains methods and it is the normal scope hierarchy
    fieldScope: Collect.ScopeId; // The field scope contains only member variables and is NOT part of normal hierarchy
    originalSourcecode: string;
    collectedTypeDefSymbol: Collect.SymbolId;
    annotations: ASTMetaAnnotationItem[];
  };

  export type NamespaceTypeDef = {
    variant: ENode.NamespaceTypeDef;
    parentScope: Collect.ScopeId;
    fullyQualifiedName: string;
    name: string;
    extern: EExternLanguage;
    pub: boolean;
    export: boolean;
    sharedInstance: Collect.NSSharedInstanceId;
    sourceloc: SourceLoc;
    namespaceScope: Collect.ScopeId;
    isModuleNamespace: boolean;
    moduleName: string;
    moduleId: string;
    moduleVersion: string; // "major.minor.patch"
  };

  export type TypeDef =
    | AliasDef
    | StructTypeDef
    | NamespaceTypeDef
    | EnumTypeDef;

  export type NamespaceSharedInstance = {
    variant: ENode.NamespaceSharedInstance;
    fullyQualifiedName: string;
    namespaceScopes: Set<Collect.ScopeId>;
  };

  /// ===============================================================
  /// ===                       Statements                        ===
  /// ===============================================================

  type BaseStatement = {
    owningScope: Collect.ScopeId;
    sourceloc: SourceLoc;
  };

  export type ExprStatement = BaseStatement & {
    variant: ENode.ExprStatement;
    expr: Collect.ExprId;
    // True when the statement carried no trailing `;`. Such a statement, when
    // it is the last one in an emitting scope (`do { ... }` / `attempt { ... }`),
    // is that scope's yielded value; everywhere else the value is discarded.
    emit: boolean;
  };

  export type InlineCStatement = BaseStatement & {
    variant: ENode.InlineCStatement;
    expr: Collect.ExprId;
  };

  export type ReturnStatement = BaseStatement & {
    variant: ENode.ReturnStatement;
    expr: Collect.ExprId | null;
  };

  export type RaiseStatement = BaseStatement & {
    variant: ENode.RaiseStatement;
    expr: Collect.ExprId | null;
  };

  export type BreakStatement = BaseStatement & {
    variant: ENode.BreakStatement;
  };

  export type ContinueStatement = BaseStatement & {
    variant: ENode.ContinueStatement;
  };

  export type ForStatement = BaseStatement & {
    variant: ENode.ForStatement;
    initStatement: Collect.StatementId | null;
    loopCondition: Collect.ExprId | null;
    loopIncrement: Collect.ExprId | null;
    comptime: boolean;
    body: Collect.ScopeId;
  };

  export type ForEachStatement = BaseStatement & {
    variant: ENode.ForEachStatement;
    loopVariable: string;
    // `for _ in ...`: the loop variable has a hidden name and is never read,
    // so no element is copied into anything the program can use.
    loopVariableIsPlaceholder: boolean;
    indexVariable: string | null;
    value: Collect.ExprId;
    comptime: boolean;
    body: Collect.ScopeId;
  };

  export type IfStatement = BaseStatement & {
    variant: ENode.IfStatement;
    condition: Collect.ExprId | null;
    letScopeId: Collect.ScopeId | null;
    comptime: boolean;
    thenBlock: Collect.ScopeId;
    elseif: {
      condition: Collect.ExprId | null;
      thenBlock: Collect.ScopeId;
    }[];
    elseBlock: Collect.ScopeId | null;
  };

  export type WhileStatement = BaseStatement & {
    variant: ENode.WhileStatement;
    letScopeId: Collect.ScopeId | null;
    condition: Collect.ExprId | null;
    block: Collect.ScopeId;
  };

  export type VariableDefinitionStatement = BaseStatement & {
    variant: ENode.VariableDefinitionStatement;
    variableSymbol: Collect.SymbolId;
    intrinsicTakeAddrOfValue: boolean;
    // `let stackref x = ...` (R&D/Storage Classes and References.md §5.1)
    stackref: boolean;
    comptime: boolean;
    value: Collect.ExprId | null;
  };

  // `let (a, b) = t;` is collected as three steps: the tuple bound to a
  // hidden variable, this check, then one variable per name, initialized
  // from a constant subscript of the hidden one. The check runs first, so
  // that a wrong count names the destructuring and not a subscript.
  export type TupleDestructuringStatement = BaseStatement & {
    variant: ENode.TupleDestructuringStatement;
    // The hidden variable, read.
    tuple: Collect.ExprId;
    nameCount: number;
  };

  export type Statements =
    | ExprStatement
    | TupleDestructuringStatement
    | InlineCStatement
    | ReturnStatement
    | RaiseStatement
    | BreakStatement
    | ContinueStatement
    | IfStatement
    | ForStatement
    | ForEachStatement
    | WhileStatement
    | VariableDefinitionStatement;

  export type StatementsWithoutOwningScope =
    | Omit<ExprStatement, "owningScope">
    | Omit<InlineCStatement, "owningScope">
    | Omit<ReturnStatement, "owningScope">
    | Omit<RaiseStatement, "owningScope">
    | Omit<BreakStatement, "owningScope">
    | Omit<ContinueStatement, "owningScope">
    | Omit<IfStatement, "owningScope">
    | Omit<ForStatement, "owningScope">
    | Omit<ForEachStatement, "owningScope">
    | Omit<WhileStatement, "owningScope">
    | Omit<VariableDefinitionStatement, "owningScope">
    | Omit<TupleDestructuringStatement, "owningScope">;

  /// ===============================================================
  /// ===                      Expressions                        ===
  /// ===============================================================

  type BaseExpr = {
    sourceloc: SourceLoc;
  };

  export type ParenthesisExpr = BaseExpr & {
    variant: ENode.ParenthesisExpr;
    expr: Collect.ExprId;
  };

  export type ErrorPropagationExpr = BaseExpr & {
    variant: ENode.ErrorPropagationExpr;
    expr: Collect.ExprId;
  };

  export type BlockScopeExpr = BaseExpr & {
    variant: ENode.BlockScopeExpr;
    scope: Collect.ScopeId;
  };

  export type TypeOfExpr = BaseExpr & {
    variant: ENode.TypeOfExpr;
    expr: Collect.ExprId;
  };

  /**
   * `{ x: int, y: int }` in a type position.
   *
   * Collected as a nameless StructTypeDef so that member collection, field
   * scopes, defaults and optionality all reuse the named-struct machinery
   * unchanged; this expression is only the pointer to it. What differs is
   * elaboration, where the result is interned by structural key rather than
   * given its own nominal identity.
   */
  export type AnonStructTypeExpr = BaseExpr & {
    variant: ENode.AnonStructTypeExpr;
    structTypeDef: Collect.TypeDefId;
  };

  export type BinaryExpr = BaseExpr & {
    variant: ENode.BinaryExpr;
    left: Collect.ExprId;
    right: Collect.ExprId;
    operation: EBinaryOperation;
  };

  export type UnaryExpr = BaseExpr & {
    variant: ENode.UnaryExpr;
    expr: Collect.ExprId;
    operation: EUnaryOperation;
  };

  export type ExprCallExpr = BaseExpr & {
    variant: ENode.ExprCallExpr;
    calledExpr: Collect.ExprId;
    arguments: Collect.ExprId[];
  };

  // `...expr`: expands a parameter pack into the surrounding argument list.
  // Kept as a general expression so aggregate-literal spreading can be added
  // later; elaboration rejects it anywhere it is not supported yet.
  export type SpreadExpr = BaseExpr & {
    variant: ENode.SpreadExpr;
    expr: Collect.ExprId;
  };

  export type TernaryExpr = BaseExpr & {
    variant: ENode.TernaryExpr;
    condition: Collect.ExprId;
    thenExpr: Collect.ExprId;
    else: Collect.ExprId;
  };

  export type SymbolValueExpr = BaseExpr & {
    variant: ENode.SymbolValueExpr;
    name: string;
    genericArgs: Collect.ExprId[];
  };

  export type ExplicitSymbolValueExpr = BaseExpr & {
    variant: ENode.ExplicitSymbolValueExpr;
    symbol: Collect.SymbolId;
    // Only set when the call site wrote them explicitly (`items.map<str>(f)`);
    // deduction covers the normal case.
    genericArgs?: Collect.ExprId[];
  };

  export type ExplicitCastExpr = BaseExpr & {
    variant: ENode.ExplicitCastExpr;
    expr: Collect.ExprId;
    targetType: Collect.ExprId;
  };

  export type ExprIsTypeExpr = BaseExpr & {
    variant: ENode.ExprIsTypeExpr;
    expr: Collect.ExprId;
    comparisonType: Collect.ExprId;
    inverted: boolean;
  };

  export type AggregateLiteralElement = {
    key: string | null;
    value: Collect.ExprId;
    /** `...bar`: spread every member of the value's type here (§6). */
    spread: boolean;
    sourceloc: SourceLoc;
  };

  export type AggregateLiteralExpr = BaseExpr & {
    variant: ENode.AggregateLiteralExpr;
    structType: Collect.ExprId | null;
    elements: AggregateLiteralElement[];
    allocator: Collect.ExprId | null;
  };

  export type ExprAssignmentExpr = BaseExpr & {
    variant: ENode.ExprAssignmentExpr;
    expr: Collect.ExprId;
    value: Collect.ExprId;
    operation: EAssignmentOperation;
  };

  export type PreIncrExpr = BaseExpr & {
    variant: ENode.PreIncrExpr;
    expr: ExprId;
    operation: EIncrOperation;
  };

  export type PostIncrExpr = BaseExpr & {
    variant: ENode.PostIncrExpr;
    expr: ExprId;
    operation: EIncrOperation;
  };

  export type MemberAccessExpr = BaseExpr & {
    variant: ENode.MemberAccessExpr;
    expr: Collect.ExprId;
    memberName: string;
    genericArgs: Collect.ExprId[];
  };

  export type OptionalChainingMemberAccessExpr = BaseExpr & {
    variant: ENode.OptionalChainingMemberAccessExpr;
    expr: Collect.ExprId;
    memberName: string;
    genericArgs: Collect.ExprId[];
  };

  export type ComptimeMemberAccessExpr = BaseExpr & {
    variant: ENode.ComptimeMemberAccessExpr;
    expr: Collect.ExprId;
    memberExpr: Collect.ExprId;
  };

  export type LiteralExpr = BaseExpr & {
    variant: ENode.LiteralExpr;
    literal: LiteralValue;
  };

  export type FStringExpr = BaseExpr & {
    variant: ENode.FStringExpr;
    fragments: (
      | { type: "expr"; value: Collect.ExprId }
      | { type: "text"; value: string }
    )[];
    allocator: Collect.ExprId | null;
  };

  export type ArraySubscriptIndexExpr =
    | {
        type: "index";
        value: Collect.ExprId;
      }
    | {
        type: "slice";
        start: Collect.ExprId | null;
        end: Collect.ExprId | null;
      };

  export type ArraySubscriptExpr = BaseExpr & {
    variant: ENode.ArraySubscriptExpr;
    expr: Collect.ExprId;
    indices: ArraySubscriptIndexExpr[];
  };

  export type TypeLiteralExpr = BaseExpr & {
    variant: ENode.TypeLiteralExpr;
    datatype: Collect.ExprId;
  };

  export type TypeModifierExpr = BaseExpr & {
    variant: ENode.TypeModifierExpr;
    modifier: ETypeModifier;
    type: Collect.ExprId;
  };

  export type AttemptExpr = BaseExpr & {
    variant: ENode.AttemptExpr;
    attemptScope: Collect.ScopeId;
    elseScope: Collect.ScopeId | null;
    elseVar: string | null;
    recoverScope: Collect.ScopeId | null;
    recoverVar: string | null;
  };

  export type CallableExpr = BaseExpr & {
    variant: ENode.CallableExpr;
    functionSymbol: Collect.SymbolId;
    lambdaScope: Collect.ScopeId;
  };

  /// ===============================================================
  /// ===                       Type Expressions                      ===
  /// ===============================================================

  export type FunctionRequiresBlock = {
    final: boolean;
    pure: boolean;
    noreturn: boolean;
    noreturnIf: {
      expr: Collect.ExprId;
      argIndex: number | null;
      operation: "noreturn-if-truthy" | "noreturn-if-falsy" | null;
    } | null;
  };

  export type CallableTypeDefinitionExpr = {
    variant: ENode.CallableTypeDefinitionExpr;
    parameters: {
      optional: boolean;
      type: Collect.ExprId;
    }[];
    returnType: Collect.ExprId;
    vararg: boolean;
    requires: FunctionRequiresBlock;
    mutability: EDatatypeMutability;
    sourceloc: SourceLoc;
  };

  export type FunctionTypeDefinitionExpr = {
    variant: ENode.FunctionTypeDefinitionExpr;
    parameters: {
      optional: boolean;
      type: Collect.ExprId;
    }[];
    returnType: Collect.ExprId;
    vararg: boolean;
    requires: FunctionRequiresBlock;
    mutability: EDatatypeMutability;
    // Extern_C for an `extern C (...) -> R` type (C-callable, no context);
    // None for a Haze function type.
    externLanguage: EExternLanguage;
    sourceloc: SourceLoc;
  };

  export type StackArrayTypeDefinitionExpr = {
    variant: ENode.StackArrayTypeDefinitionExpr;
    datatype: Collect.ExprId;
    // A general expression rather than a resolved bigint: it may reference a
    // generic parameter or be a comptime-constant expression, and is only
    // CTFE-evaluated to a concrete length once elaborated (see
    // elaborateDatatype's StackArrayTypeDefinitionExpr case).
    length: Collect.ExprId;
    mutability: EDatatypeMutability;
    sourceloc: SourceLoc;
  };

  // `()`, `(T,)`, `(A, B)` in type position (docs/tuples.md).
  export type TupleTypeDefinitionExpr = {
    variant: ENode.TupleTypeDefinitionExpr;
    elements: Collect.ExprId[];
    sourceloc: SourceLoc;
  };

  // `()`, `(a,)`, `(a, b)` as a value (docs/tuples.md).
  export type TupleLiteralExpr = {
    variant: ENode.TupleLiteralExpr;
    elements: Collect.ExprId[];
    sourceloc: SourceLoc;
  };

  export type DynamicArrayTypeDefinitionExpr = {
    variant: ENode.DynamicArrayTypeDefinitionExpr;
    datatype: Collect.ExprId;
    mutability: EDatatypeMutability;
    sourceloc: SourceLoc;
  };

  export type UntaggedUnionTypeDefinitionExpr = {
    variant: ENode.UntaggedUnionTypeDefinitionExpr;
    members: Collect.ExprId[];
    sourceloc: SourceLoc;
  };

  export type TaggedUnionTypeDefinitionExpr = {
    variant: ENode.TaggedUnionTypeDefinitionExpr;
    members: {
      tag: string;
      type: Collect.ExprId;
    }[];
    nodiscard: boolean;
    sourceloc: SourceLoc;
  };

  export type Expressions =
    | ParenthesisExpr
    | ErrorPropagationExpr
    | BlockScopeExpr
    | TypeOfExpr
    | BinaryExpr
    | UnaryExpr
    | SymbolValueExpr
    | ExplicitSymbolValueExpr
    | ExprCallExpr
    | SpreadExpr
    | TernaryExpr
    | ExplicitCastExpr
    | ExprIsTypeExpr
    | AggregateLiteralExpr
    | ExprAssignmentExpr
    | ComptimeMemberAccessExpr
    | OptionalChainingMemberAccessExpr
    | LiteralExpr
    | FStringExpr
    | ArraySubscriptExpr
    | CallableExpr
    | TypeLiteralExpr
    | TypeModifierExpr
    | AttemptExpr
    | MemberAccessExpr
    | CallableTypeDefinitionExpr
    | FunctionTypeDefinitionExpr
    | StackArrayTypeDefinitionExpr
    | DynamicArrayTypeDefinitionExpr
    | UntaggedUnionTypeDefinitionExpr
    | TaggedUnionTypeDefinitionExpr
    | PreIncrExpr
    | AnonStructTypeExpr
    | TupleTypeDefinitionExpr
    | TupleLiteralExpr
    | PostIncrExpr;

  export type ModuleImport = {
    variant: ENode.ModuleImport;
    mode: "path" | "module";
    name: string;
    alias: string | null;
    sourceloc: SourceLoc;
  };

  export type SymbolImport = {
    variant: ENode.SymbolImport;
    mode: "path" | "module";
    name: string;
    symbols: {
      symbol: string;
      alias: string | null;
    }[];
    sourceloc: SourceLoc;
  };

  export function makeNSSharedInstance<
    T extends Collect.NamespaceSharedInstance,
  >(cc: CollectionContext, symbol: T): [T, Collect.NSSharedInstanceId] {
    if (cc.nsSharedInstances.length === 0) {
      cc.nsSharedInstances.push({} as any);
    }
    const id = cc.nsSharedInstances.length as Collect.NSSharedInstanceId;
    cc.nsSharedInstances.push(symbol);
    return [symbol, id];
  }

  export function makeTypeDef<T extends Collect.TypeDef>(
    cc: CollectionContext,
    symbol: T
  ): [T, Collect.TypeDefId] {
    if (cc.typeDefNodes.length === 0) {
      cc.typeDefNodes.push({} as any);
    }
    const id = cc.typeDefNodes.length as Collect.TypeDefId;
    cc.typeDefNodes.push(symbol);
    return [symbol, id];
  }

  export function makeExpr<T extends Collect.Expressions>(
    cc: CollectionContext,
    symbol: T
  ): [T, Collect.ExprId] {
    if (cc.exprNodes.length === 0) {
      cc.exprNodes.push({} as any);
    }
    const id = cc.exprNodes.length as Collect.ExprId;
    cc.exprNodes.push(symbol);
    return [symbol, id];
  }

  export function makeStatement<T extends Collect.Statements>(
    cc: CollectionContext,
    symbol: T
  ): [T, Collect.StatementId] {
    if (cc.statementNodes.length === 0) {
      cc.statementNodes.push({} as any);
    }
    const id = cc.statementNodes.length as Collect.StatementId;
    cc.statementNodes.push(symbol);
    return [symbol, id];
  }

  export function makeScope<T extends Collect.Scope>(
    cc: CollectionContext,
    symbol: T
  ): [T, Collect.ScopeId] {
    if (cc.scopeNodes.length === 0) {
      cc.scopeNodes.push({} as any);
    }
    const id = cc.scopeNodes.length as Collect.ScopeId;
    cc.scopeNodes.push(symbol);
    return [symbol, id];
  }

  export function makeSymbol<T extends Collect.Symbols>(
    cc: CollectionContext,
    symbol: T
  ): [T, Collect.SymbolId] {
    if (cc.symbolNodes.length === 0) {
      cc.symbolNodes.push({} as any);
    }
    const id = cc.symbolNodes.length as Collect.SymbolId;
    cc.symbolNodes.push(symbol);
    return [symbol, id];
  }
}

function makeOverloadGroupAvailable(
  cc: CollectionContext,
  parentScopeId: Collect.ScopeId,
  name: string,
  overloadedOperator: EOverloadedOperator | undefined
) {
  // If the parent scope is not a namespace and a file instead, we have to go up one level
  // to the unit scope, to make sure function overloading works across files in the same unit,
  // because otherwise functions would be in different overload groups because their parent id
  // (the file scope) would be different.
  // This here is actually only important for stdlib functions that live directly in the file scope root,
  // for normal modules this actually doesn't even happen because they are already wrapped in the module namespace.
  const parentScope = cc.scopeNodes.get(parentScopeId);
  if (parentScope.variant === Collect.ENode.FileScope) {
    parentScopeId = parentScope.parentScope;
  }

  // Get the namespace shared instance if the parent is a namespace scope
  // This ensures overload groups are shared across all namespace scopes that share the same instance
  let namespaceSharedInstanceId: Collect.NSSharedInstanceId | null = null;
  if (parentScope.variant === Collect.ENode.NamespaceScope) {
    const owningSymbol = cc.symbolNodes.get(parentScope.owningSymbol);
    assert(owningSymbol.variant === Collect.ENode.TypeDefSymbol);
    const namespaceDef = cc.typeDefNodes.get(owningSymbol.typeDef);
    assert(namespaceDef.variant === Collect.ENode.NamespaceTypeDef);
    namespaceSharedInstanceId = namespaceDef.sharedInstance;
  }

  for (const group of cc.overloadGroups) {
    const og = cc.symbolNodes.get(group);
    assert(og.variant === Collect.ENode.FunctionOverloadGroupSymbol);

    // Check if names and operators match
    if (og.name !== name || og.overloadedOperator !== overloadedOperator) {
      continue;
    }

    // If this is a namespace scope, compare by shared instance instead of scope ID
    if (namespaceSharedInstanceId === null) {
      // Not in a namespace scope, match by parent scope ID as before
      if (og.parentScope === parentScopeId) {
        return [og, group] as const;
      }
    } else {
      const ogParentScope = cc.scopeNodes.get(og.parentScope);
      if (ogParentScope.variant === Collect.ENode.NamespaceScope) {
        const ogOwningSymbol = cc.symbolNodes.get(ogParentScope.owningSymbol);
        assert(ogOwningSymbol.variant === Collect.ENode.TypeDefSymbol);
        const ogNamespaceDef = cc.typeDefNodes.get(ogOwningSymbol.typeDef);
        assert(ogNamespaceDef.variant === Collect.ENode.NamespaceTypeDef);

        // Match by shared instance ID - this ensures functions in the same namespace
        // across different files end up in the same overload group
        if (ogNamespaceDef.sharedInstance === namespaceSharedInstanceId) {
          return [og, group] as const;
        }
      }
    }
  }

  const [g, gId] = Collect.makeSymbol(cc, {
    variant: Collect.ENode.FunctionOverloadGroupSymbol,
    name: name,
    overloads: new Set(),
    overloadedOperator: overloadedOperator,
    parentScope: parentScopeId,
  });
  cc.overloadGroups.add(gId);
  return [g, gId] as const;
}

function makeBlockScope(
  cc: CollectionContext,
  parentScope: Collect.ScopeId,
  unsafe: boolean,
  sourceloc: SourceLoc
): Collect.ScopeId {
  const parent = cc.scopeNodes.get(parentScope);
  assert(
    parent.variant === Collect.ENode.BlockScope ||
      parent.variant === Collect.ENode.FunctionScope
  );
  const [_, scopeId] = Collect.makeScope(cc, {
    variant: Collect.ENode.BlockScope,
    owningSymbol: parent.owningSymbol,
    parentScope: parentScope,
    statements: [],
    sourceloc: sourceloc,
    unsafe: unsafe,
    emittedExpr: null,
    symbols: new Set(),
  });
  cc.blockScopes.add(scopeId);
  return scopeId;
}

export function addStatement(
  cc: CollectionContext,
  parentScope: Collect.ScopeId,
  statement: Collect.StatementsWithoutOwningScope
) {
  const parent = cc.scopeNodes.get(parentScope);
  assert(parent.variant === Collect.ENode.BlockScope);
  const [st, stId] = Collect.makeStatement(cc, {
    ...statement,
    owningScope: parentScope,
  });
  parent.statements.push(stId);
  return st;
}

function defineGenericTypeParameter(
  cc: CollectionContext,
  name: string,
  functionScopeId: Collect.ScopeId,
  sourceloc: SourceLoc
) {
  rejectReservedDeclarationName(name, "A generic parameter", sourceloc);
  const functionScope = cc.scopeNodes.get(functionScopeId);
  assert(
    functionScope.variant === Collect.ENode.FunctionScope ||
      functionScope.variant === Collect.ENode.StructLexicalScope ||
      functionScope.variant === Collect.ENode.TypeDefScope
  );
  const owner = cc.symbolNodes.get(functionScope.owningSymbol);
  assert(
    owner.variant === Collect.ENode.FunctionSymbol ||
      owner.variant === Collect.ENode.TypeDefSymbol
  );
  const [_, id] = Collect.makeSymbol(cc, {
    variant: Collect.ENode.GenericTypeParameterSymbol,
    name: name,
    owningSymbol: functionScope.owningSymbol,
    sourceloc: sourceloc,
  });
  functionScope.symbols.add(id);
  return id;
}

/**
 * Insert a symbol into a scope, rejecting a name that is already taken there.
 *
 * The collector used to insert blind, and `lookupDirect` silently returned
 * whichever hit it saw first -- so two declarations of one name in one scope
 * quietly resolved to an arbitrary one of them. That was rare enough to live
 * with while the only way to introduce a name was to declare it; `import` and
 * `from ... import` make it routine, because a name now arrives from another
 * module without the reader necessarily seeing it (§1.5).
 *
 * Namespaces are exempt because reopening one is not a redeclaration -- and
 * they never reach here twice anyway, since collectSymbol reuses the existing
 * namespace symbol. Function overloads are exempt for the same reason: they
 * share one overload-group symbol.
 */
export function addSymbolToScope(
  cc: CollectionContext,
  scopeId: Collect.ScopeId,
  symbolId: Collect.SymbolId
) {
  const scope = cc.scopeNodes.get(scopeId);
  const symbol = cc.symbolNodes.get(symbolId);
  const name =
    symbol.variant === Collect.ENode.CInjectDirective ? null : symbol.name;

  if (name !== null) {
    for (const existingId of scope.symbols) {
      if (existingId === symbolId) {
        continue;
      }
      const existing = cc.symbolNodes.get(existingId);
      if (
        existing.variant === Collect.ENode.CInjectDirective ||
        existing.name !== name
      ) {
        continue;
      }
      if (isNamespaceSymbol(cc, existing) && isNamespaceSymbol(cc, symbol)) {
        continue;
      }
      // An overload group carries no source location of its own; its
      // overloads each have one.
      const previous = symbolSourceLoc(cc, existing);
      throw new CompilerError(
        `Symbol '${name}' was already declared in this scope. Previous definition: ${
          (previous && formatSourceLoc(previous)) || "<unknown>"
        }`,
        symbolSourceLoc(cc, symbol),
        HazeErrorCode.SymbolWasAlreadyDeclaredThisScopePreviousDefinition
      );
    }
  }

  scope.symbols.add(symbolId);
  return symbolId;
}

/** Where a symbol was written, for symbols that record it. */
function symbolSourceLoc(
  cc: CollectionContext,
  symbol: Collect.Symbols
): SourceLoc {
  if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
    for (const overloadId of symbol.overloads) {
      const overload = cc.symbolNodes.get(overloadId);
      assert(overload.variant === Collect.ENode.FunctionSymbol);
      return overload.sourceloc;
    }
    return null;
  }
  return symbol.sourceloc;
}

function isNamespaceSymbol(
  cc: CollectionContext,
  symbol: Collect.Symbols
): boolean {
  return (
    symbol.variant === Collect.ENode.TypeDefSymbol &&
    cc.typeDefNodes.get(symbol.typeDef).variant ===
      Collect.ENode.NamespaceTypeDef
  );
}

/**
 * The implicit `context` of every Haze function and lambda (Axiom C209, C392).
 *
 * It is resolved like `this`: a collected variable in the function's own scope
 * (EVariableContext.ContextReference), so a lambda finds its own and never
 * captures the outer one (C404). Nothing else may be found under the bare name,
 * or the current context could be shadowed (H7222). Struct fields, methods and
 * enum members named `context` stay legal: they are reached through a value.
 */
export const CONTEXT_VARIABLE_NAME = "context";

/**
 * `_` stands in for a variable that binds nothing (docs/placeholder.md). A
 * variable declared as `_` is stored under a fresh hidden name, so lookup can
 * never find it and any number of them fit in one scope; reading `_` is an
 * error (H7237), and nothing but a variable can be declared as `_` (H7238).
 */
export const PLACEHOLDER_NAME = "_";

/** The name a declared variable is stored under: a fresh hidden one for `_`. */
export function placeholderOrName(name: string): string {
  return name === PLACEHOLDER_NAME ? makeTempName() : name;
}

/** `null` for `_`: a binding that may be absent altogether. */
export function placeholderOrNull(name: string | null): string | null {
  return name === PLACEHOLDER_NAME ? null : name;
}

export function rejectDeclarationNamedPlaceholder(
  name: string,
  what: string,
  sourceloc: SourceLoc
) {
  if (name === PLACEHOLDER_NAME) {
    throw new CompilerError(
      `${what} cannot be named '_': '_' only stands in for a variable that binds nothing, and nothing else can be named '_'.`,
      sourceloc,
      HazeErrorCode.PlaceholderNamesNoDeclaration
    );
  }
}

// Every declaration that is not a variable: neither `context` nor `_`.
// (A variable declared as `_` has its hidden name by the time it gets here.)
export function rejectReservedDeclarationName(
  name: string,
  what: string,
  sourceloc: SourceLoc
) {
  rejectDeclarationNamedPlaceholder(name, what, sourceloc);
  if (name === CONTEXT_VARIABLE_NAME) {
    throw new CompilerError(
      `${what} cannot be named 'context': 'context' names the current context of every Haze function and cannot be declared. Choose another name.`,
      sourceloc,
      HazeErrorCode.DeclarationNamedContext
    );
  }
}

/** Defines the implicit `context` in a function's or lambda's own scope, or in the signature scope of a declaration without a body. */
function defineContextVariable(
  cc: CollectionContext,
  functionScopeId: Collect.ScopeId,
  sourceloc: SourceLoc
) {
  defineVariableSymbol(
    cc,
    {
      variant: Collect.ENode.VariableSymbol,
      comptime: false,
      // Assignable: `context = c` replaces the whole current context (C399).
      mutability: EVariableMutability.Default,
      name: CONTEXT_VARIABLE_NAME,
      sourceloc: sourceloc,
      type: null,
      globalValueInitializer: null,
      export: false,
      extern: EExternLanguage.None,
      variableContext: EVariableContext.ContextReference,
      private: false,
      unsafe: false,
      globalStorage: null,
    },
    functionScopeId
  );
}

export function defineVariableSymbol(
  cc: CollectionContext,
  declared: Omit<Collect.VariableSymbol, "inScope">,
  scope: Collect.ScopeId
) {
  if (declared.variableContext === EVariableContext.MemberOfStruct) {
    rejectDeclarationNamedPlaceholder(
      declared.name,
      "A field",
      declared.sourceloc
    );
  }
  // A parameter list gets its hidden names where it is built, so that the
  // function's parameters and their variables carry the same name.
  assert(
    declared.variableContext !== EVariableContext.FunctionParameter ||
      declared.name !== PLACEHOLDER_NAME
  );
  const variable = { ...declared, name: placeholderOrName(declared.name) };
  if (
    variable.variableContext !== EVariableContext.MemberOfStruct &&
    variable.variableContext !== EVariableContext.ContextReference
  ) {
    rejectReservedDeclarationName(
      variable.name,
      variable.variableContext === EVariableContext.FunctionParameter
        ? "A parameter"
        : "A variable",
      variable.sourceloc
    );
  }
  const sc = cc.scopeNodes.get(scope);
  for (const id of sc.symbols) {
    const s = cc.symbolNodes.get(id);
    if (
      s.variant === Collect.ENode.VariableSymbol &&
      s.name === variable.name
    ) {
      throw new CompilerError(
        `Symbol '${variable.name}' was already declared in this scope. Previous definition: ${
          (s.sourceloc && formatSourceLoc(s.sourceloc)) || ""
        }`,
        variable.sourceloc,
        HazeErrorCode.SymbolWasAlreadyDeclaredThisScopePreviousDefinition
      );
    }
  }

  const [varsym, varSymId] = Collect.makeSymbol<Collect.VariableSymbol>(cc, {
    ...variable,
    inScope: scope,
  });
  sc.symbols.add(varSymId);
  return [varsym, varSymId] as const;
}

function collectTypeDef(
  cc: CollectionContext,
  item: ASTTypeDef,
  args: {
    currentParentScope: Collect.ScopeId;
  }
): Collect.SymbolId {
  if (item === null) {
    assert(false);
  }
  if (item.variant !== "ModuleNamespaceDefinition") {
    rejectReservedDeclarationName(
      item.name,
      item.variant === "NamespaceDefinition" ? "A namespace" : "A type",
      item.sourceloc
    );
  }
  switch (item.variant) {
    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "NamespaceDefinition": {
      const parent = cc.scopeNodes.get(args.currentParentScope);
      assert(
        parent.variant === Collect.ENode.FileScope ||
          parent.variant === Collect.ENode.NamespaceScope ||
          parent.variant === Collect.ENode.ModuleScope
      );

      let fullyQualifiedName = "";
      if (parent.variant === Collect.ENode.NamespaceScope) {
        const ns = cc.symbolNodes.get(parent.owningSymbol);
        assert(ns.variant === Collect.ENode.TypeDefSymbol);
        const nsTd = cc.typeDefNodes.get(ns.typeDef);
        assert(nsTd.variant === Collect.ENode.NamespaceTypeDef);
        fullyQualifiedName += nsTd.fullyQualifiedName + ".";
      }
      fullyQualifiedName += item.name;

      let [existingNamespace, existingNamespaceId] = [
        undefined as undefined | Collect.NamespaceTypeDef,
        -1 as Collect.TypeDefId,
      ];
      let namespaceSymbolId = -1 as Collect.SymbolId;
      for (const id of parent.symbols) {
        const sym = cc.symbolNodes.get(id);
        if (sym.variant === Collect.ENode.TypeDefSymbol) {
          const typedef = cc.typeDefNodes.get(sym.typeDef);
          if (
            typedef.variant === Collect.ENode.NamespaceTypeDef &&
            typedef.name === item.name
          ) {
            [existingNamespace, existingNamespaceId] = [typedef, sym.typeDef];
            namespaceSymbolId = id;
            break;
          }
          if (
            typedef.variant === Collect.ENode.StructTypeDef &&
            typedef.name === item.name
          ) {
            throw new CompilerError(
              `Symbol '${
                item.name
              }' has already been declared as a Struct, which cannot be extended by a namespace. Original definition: ${
                (typedef.sourceloc && formatSourceLoc(typedef.sourceloc)) || ""
              }`,
              item.sourceloc,
              HazeErrorCode.SymbolHasAlreadyBeenDeclaredAsStructWhich
            );
          }
        }
      }

      if (existingNamespaceId === -1) {
        let [sharedInstance, sharedInstanceId] = [
          undefined as undefined | Collect.NamespaceSharedInstance,
          -1 as Collect.NSSharedInstanceId,
        ];
        cc.nsSharedInstances.getAll().forEach((instance, id) => {
          if (instance.fullyQualifiedName === fullyQualifiedName) {
            sharedInstance = instance;
            sharedInstanceId = id as Collect.NSSharedInstanceId;
          }
        });

        if (sharedInstanceId === -1) {
          [sharedInstance, sharedInstanceId] = Collect.makeNSSharedInstance(
            cc,
            {
              variant: Collect.ENode.NamespaceSharedInstance,
              fullyQualifiedName: fullyQualifiedName,
              namespaceScopes: new Set(),
            }
          );
        }

        [existingNamespace, existingNamespaceId] = Collect.makeTypeDef(cc, {
          variant: Collect.ENode.NamespaceTypeDef,
          fullyQualifiedName: fullyQualifiedName,
          sharedInstance: sharedInstanceId,
          name: item.name,
          export: item.export,
          extern: EExternLanguage.None,
          pub: false,
          namespaceScope: -1 as Collect.ScopeId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          isModuleNamespace: false,
          moduleName: "",
          moduleId: "",
          moduleVersion: "",
        });
        namespaceSymbolId = Collect.makeSymbol(cc, {
          variant: Collect.ENode.TypeDefSymbol,
          inScope: args.currentParentScope,
          typeDef: existingNamespaceId,
          export: item.export,
          name: item.name,
          sourceloc: item.sourceloc,
        })[1];
        const [_, namespaceScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.NamespaceScope,
          owningSymbol: namespaceSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          symbols: new Set(),
        });
        assert(sharedInstance);
        existingNamespace.namespaceScope = namespaceScopeId;
        sharedInstance.namespaceScopes.add(namespaceScopeId);
        cc.elaboratedNamespacesAndStructs.add(existingNamespaceId);
      }

      assert(existingNamespace);
      for (const s of item.declarations) {
        const namespaceScope = cc.scopeNodes.get(
          existingNamespace.namespaceScope
        );
        assert(namespaceScope.variant === Collect.ENode.NamespaceScope);
        if (s.variant === "GlobalVariableDefinition") {
          collectGlobalDirective(cc, s, {
            currentParentScope: existingNamespace.namespaceScope,
          });
        } else {
          const decl = collectSymbol(cc, s, {
            currentParentScope: existingNamespace.namespaceScope,
          });
          namespaceScope.symbols.add(decl);
        }
      }
      return namespaceSymbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "StructDefinition": {
      rejectPrivateOutsideOpaque(item);
      rejectMisplacedThreadingModifiers(item);
      const parent = cc.scopeNodes.get(args.currentParentScope);
      assert(
        parent.variant === Collect.ENode.FileScope ||
          parent.variant === Collect.ENode.NamespaceScope ||
          parent.variant === Collect.ENode.ModuleScope ||
          parent.variant === Collect.ENode.StructLexicalScope
      );

      let fullyQualifiedName = "";
      if (parent.variant === Collect.ENode.NamespaceScope) {
        const ns = cc.symbolNodes.get(parent.owningSymbol);
        assert(ns.variant === Collect.ENode.TypeDefSymbol);
        const nsTd = cc.typeDefNodes.get(ns.typeDef);
        assert(nsTd.variant === Collect.ENode.NamespaceTypeDef);
        fullyQualifiedName += nsTd.fullyQualifiedName + ".";
      } else if (parent.variant === Collect.ENode.StructLexicalScope) {
        const ns = cc.symbolNodes.get(parent.owningSymbol);
        assert(ns.variant === Collect.ENode.TypeDefSymbol);
        const nsTd = cc.typeDefNodes.get(ns.typeDef);
        assert(nsTd.variant === Collect.ENode.StructTypeDef);
        fullyQualifiedName += nsTd.fullyQualifiedName + ".";
      }
      fullyQualifiedName += item.name;

      for (const id of cc.elaboratedNamespacesAndStructs) {
        const sym = cc.typeDefNodes.get(id);
        if (
          sym.variant === Collect.ENode.NamespaceTypeDef &&
          sym.fullyQualifiedName === fullyQualifiedName
        ) {
          throw new CompilerError(
            `Symbol '${fullyQualifiedName}' has already been declared as a Namespace, which cannot be extended by a struct. Original definition: ${
              (sym.sourceloc && formatSourceLoc(sym.sourceloc)) || ""
            }`,
            item.sourceloc,
            HazeErrorCode.SymbolHasAlreadyBeenDeclaredAsNamespaceWhich
          );
        }
        if (
          sym.variant === Collect.ENode.StructTypeDef &&
          sym.fullyQualifiedName === fullyQualifiedName
        ) {
          throw new CompilerError(
            `Struct '${item.name}' is already declared in this scope. Original definition: ${
              (sym.sourceloc && formatSourceLoc(sym.sourceloc)) || ""
            }`,
            item.sourceloc,
            HazeErrorCode.StructAlreadyDeclaredThisScopeOriginalDefinition
          );
        }
      }

      const [struct, structId] = Collect.makeTypeDef<Collect.StructTypeDef>(
        cc,
        {
          variant: Collect.ENode.StructTypeDef,
          anonymous: false,
          name: item.name,
          fullyQualifiedName: fullyQualifiedName,
          generics: [],
          optional: new Set(
            item.members.filter((m) => m.optional).map((m) => m.name)
          ),
          defaultMemberValues: [],
          memberAnnotations: item.members
            .filter((m) => m.annotations.length > 0)
            .map((m) => ({ name: m.name, annotations: m.annotations })),
          export: item.export,
          extern: item.extern,
          opaque: item.opaque,
          plain: item.plain,
          refByDefault: item.refByDefault,
          nocopy: item.nocopy,
          atomic: item.atomic,
          crossthread: structCrossthread(item),
          pub: false,
          noemit: item.noemit,
          lexicalScope: -1 as Collect.ScopeId,
          fieldScope: -1 as Collect.ScopeId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          originalSourcecode: item.originalSourcecode,
          collectedTypeDefSymbol: -1 as Collect.SymbolId,
          annotations: item.annotations,
        }
      );
      const structSymbolId = Collect.makeSymbol<Collect.TypeDefSymbol>(cc, {
        variant: Collect.ENode.TypeDefSymbol,
        inScope: args.currentParentScope,
        name: item.name,
        export: item.export,
        typeDef: structId,
        sourceloc: item.sourceloc,
      })[1];
      struct.collectedTypeDefSymbol = structSymbolId;
      const [lexicalScope, lexicalScopeId] =
        Collect.makeScope<Collect.StructLexicalScope>(cc, {
          variant: Collect.ENode.StructLexicalScope,
          owningSymbol: structSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          symbols: new Set(),
        });
      struct.lexicalScope = lexicalScopeId;
      const fieldScopeId = Collect.makeScope<Collect.StructFieldScope>(cc, {
        variant: Collect.ENode.StructFieldScope,
        owningSymbol: structSymbolId,
        parentScope: lexicalScopeId,
        sourceloc: item.sourceloc,
        symbols: new Set(),
      })[1];
      struct.fieldScope = fieldScopeId;
      cc.elaboratedNamespacesAndStructs.add(structId);

      for (const g of item.generics) {
        const generic = defineGenericTypeParameter(
          cc,
          g.name,
          lexicalScopeId,
          g.sourceloc
        );
        struct.generics.push(generic);
      }

      for (const s of item.nestedStructs) {
        const decl = collectTypeDef(cc, s, {
          currentParentScope: lexicalScopeId,
        });
        lexicalScope.symbols.add(decl);
      }

      for (const m of item.members) {
        if (m.defaultValue) {
          struct.defaultMemberValues.push({
            name: m.name,
            value: collectExpr(cc, m.defaultValue, {
              currentParentScope: fieldScopeId,
            }),
          });
        } else if (m.optional) {
          struct.defaultMemberValues.push({
            name: m.name,
            value: Collect.makeExpr(cc, {
              variant: Collect.ENode.SymbolValueExpr,
              genericArgs: [],
              name: "none",
              sourceloc: m.sourceloc,
            })[1],
          });
        }
        collectSymbol(cc, m, {
          currentParentScope: fieldScopeId,
        });
      }

      for (const m of item.methods) {
        const funcsym = collectSymbol(cc, m, {
          currentParentScope: lexicalScopeId,
        });
        lexicalScope.symbols.add(funcsym);
      }

      if (item.export && item.generics.length > 0) {
        cc.exportedGenericSymbols.add(structSymbolId);
      }

      return structSymbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "EnumDefinition": {
      const parent = cc.scopeNodes.get(args.currentParentScope);
      assert(
        parent.variant === Collect.ENode.FileScope ||
          parent.variant === Collect.ENode.NamespaceScope ||
          parent.variant === Collect.ENode.ModuleScope ||
          parent.variant === Collect.ENode.StructLexicalScope
      );

      const [enumType, enumTypeId] = Collect.makeTypeDef<Collect.EnumTypeDef>(
        cc,
        {
          variant: Collect.ENode.EnumTypeDef,
          name: item.name,
          export: item.export,
          extern: item.extern,
          pub: false,
          noemit: item.noemit,
          bitflag: item.bitflag,
          unscoped: item.unscoped,
          values: [],
          structScope: -1 as Collect.ScopeId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          originalSourcecode: item.originalSourcecode,
        }
      );
      const typedefSymbolId = Collect.makeSymbol<Collect.TypeDefSymbol>(cc, {
        variant: Collect.ENode.TypeDefSymbol,
        inScope: args.currentParentScope,
        name: item.name,
        export: item.export,
        typeDef: enumTypeId,
        sourceloc: item.sourceloc,
      })[1];
      const structScopeId = Collect.makeScope<Collect.TypeDefScope>(cc, {
        variant: Collect.ENode.TypeDefScope,
        owningSymbol: typedefSymbolId,
        parentScope: args.currentParentScope,
        sourceloc: item.sourceloc,
        symbols: new Set(),
      })[1];
      enumType.structScope = structScopeId;

      for (const m of item.values) {
        rejectDeclarationNamedPlaceholder(
          m.name,
          "An enum member",
          item.sourceloc
        );
        if (m.value) {
          enumType.values.push({
            name: m.name,
            value: collectExpr(cc, m.value, {
              currentParentScope: structScopeId,
            }),
            sourceloc: m.sourceloc,
          });
        } else {
          enumType.values.push({
            name: m.name,
            value: null,
            sourceloc: m.sourceloc,
          });
        }
        collectSymbol(cc, m, {
          currentParentScope: structScopeId,
        });
      }

      // if (item.export) {
      //   cc.exportedSymbols.exported.add(typedefSymbolId);
      // }

      return typedefSymbolId;
    }

    case "AliasDef": {
      return collectGlobalDirective(cc, item, {
        currentParentScope: args.currentParentScope,
      });
    }

    case "ModuleNamespaceDefinition": {
      const canonicalName = getModuleGlobalNamespaceName(
        item.moduleName,
        item.moduleVersion,
        item.moduleId
      );
      const symId = collectTypeDef(
        cc,
        {
          variant: "NamespaceDefinition",
          declarations: item.declarations,
          export: item.export,
          name: canonicalName,
          sourceloc: item.sourceloc,
        },
        args
      );
      const sym = cc.symbolNodes.get(symId);
      assert(sym.variant === Collect.ENode.TypeDefSymbol);
      const td = cc.typeDefNodes.get(sym.typeDef);
      assert(td.variant === Collect.ENode.NamespaceTypeDef);
      td.isModuleNamespace = true;
      td.moduleName = item.moduleName;
      td.moduleId = item.moduleId;
      td.moduleVersion = item.moduleVersion;
      return symId;
    }

    default:
      assert(false, "All cases handled " + (item as ASTTypeDef).variant);
  }
}

// function collectTypeUse(
//   cc: CollectionContext,
//   item: ASTTypeExpr,
//   args: {
//     currentParentScope: Collect.ScopeId;
//   },
// ): Collect.TypeUseId {
//   if (item === null) {
//     assert(false);
//   }
//   // Type annotations are expression-backed; preserve them as-is for elaboration.
//   return Collect.makeTypeUse(cc, {
//     variant: Collect.ENode.TypeExprDatatype,
//     expr: collectExpr(cc, item, args),
//     sourceloc: item.sourceloc,
//   })[1];
// }

function wrapASTTypeInNoneUnion(datatype: ASTExpr): ASTExpr {
  return {
    variant: "BinaryUnionTypeExpr",
    types: [
      datatype,
      {
        variant: "SymbolValueExpr",
        name: "none",
        generics: [],
        sourceloc: datatype.sourceloc,
      },
    ],
    sourceloc: datatype.sourceloc,
  } satisfies ASTExpr;
}

function collectSymbol(
  cc: CollectionContext,
  item:
    | ASTFunctionDefinition
    | ASTStructMemberDefinition
    | ASTCInjectDirective
    | ASTSymbolDefinition
    | ASTEnumValueDefinition,
  args: {
    currentParentScope: Collect.ScopeId;
  }
): Collect.SymbolId {
  if (item === null) {
    assert(false);
  }
  switch (item.variant) {
    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "FunctionDefinition": {
      // A method or constructor is reached through its struct; a free
      // function would be found by its bare name.
      if (item.methodType === EMethodType.None) {
        rejectReservedDeclarationName(item.name, "A function", item.sourceloc);
      } else {
        rejectDeclarationNamedPlaceholder(
          item.name,
          "A method",
          item.sourceloc
        );
      }
      const [overloadGroup, overloadGroupId] = makeOverloadGroupAvailable(
        cc,
        args.currentParentScope,
        item.name,
        item.operatorOverloading?.operator
      );

      if (item.static && item.methodType !== EMethodType.Method) {
        throw new CompilerError(
          `A function that is not a method cannot be marked as 'static'`,
          item.sourceloc,
          HazeErrorCode.FunctionThatNotMethodCannotBeMarkedAs
        );
      }

      if (
        item.methodType === EMethodType.Method &&
        RESERVED_METHOD_NAMES.includes(item.name)
      ) {
        throw new CompilerError(
          `'${item.name}' is a reserved name, it cannot be used in userland.`,
          item.sourceloc,
          HazeErrorCode.ReservedNameItCannotBeUsedUserland
        );
      }

      const parameters = item.params.map((p) => {
        if (p.kind === "param-pack") {
          return {
            kind: "param-pack",
            name: placeholderOrName(p.name),
            sourceloc: p.sourceloc,
          } satisfies Collect.ParameterValue;
        } else {
          // Grammar-enforced: only closure (=>) lambda parameters may omit their
          // type; a regular `fn` parameter always has one.
          assert(p.datatype !== null);
          let datatype = p.datatype;
          let immediate = false;
          if (datatype.variant === "ImmediateTypeExpr") {
            immediate = true;
            datatype = datatype.type;
          }
          if (p.optional) {
            datatype = wrapASTTypeInNoneUnion(datatype);
          }

          return {
            kind: "normal",
            name: placeholderOrName(p.name),
            type: collectExpr(cc, datatype, args),
            optional: p.optional,
            immediate: immediate,
            defaultParameterValue: p.defaultValue
              ? collectExpr(cc, p.defaultValue, args)
              : null,
            sourceloc: p.sourceloc,
          } satisfies Collect.ParameterValue;
        }
      });
      const [functionSymbol, functionSymbolId] =
        Collect.makeSymbol<Collect.FunctionSymbol>(cc, {
          variant: Collect.ENode.FunctionSymbol,
          comptime: Boolean(item.comptime),
          export: item.export,
          extern: item.externLanguage,
          generics: [],
          name: item.name,
          staticMethod: item.static,
          private: item.private,
          overloadGroup: overloadGroupId,
          parameters: parameters,
          hasParamPack: parameters.some((p) => p.kind === "param-pack"),
          parentScope: args.currentParentScope,
          methodType: item.methodType,
          overloadedOperator: item.operatorOverloading?.operator,
          parameterSymbols: new Set(),
          pub: item.pub,
          requires: {
            final: item.requires.final,
            pure: item.requires.pure,
            noreturn: item.requires.noreturn,
            noreturnIf: item.requires.noreturnIf
              ? {
                  expr: collectExpr(cc, item.requires.noreturnIf.expr, args),
                  argIndex: null,
                  operation: null,
                }
              : null,
          },
          noemit: item.noemit,
          vararg: item.ellipsis,
          returnType:
            (item.returnType && collectExpr(cc, item.returnType, args)) || null,
          methodRequiredMutability: item.methodRequiredMutability,
          methodReceiverStorage: item.methodReceiverStorage,
          sourceloc: item.sourceloc,
          functionScope: null,
          signatureScope: -1 as Collect.ScopeId,
          declaresContext: item.requires.context,
          originalSourcecode: item.originalSourcecode,
        });
      overloadGroup.overloads.add(functionSymbolId);
      // Every other function takes the context anyway, or (a C function)
      // never: the flag says it of a C-named one without a body only.
      if (
        item.requires.context &&
        item.externLanguage !== EExternLanguage.Extern_C
      ) {
        throw new CompilerError(
          `':: context' is only for an 'extern C' function: every other function takes the context already`,
          item.sourceloc,
          HazeErrorCode.ContextRequirementOutsideExternCDeclaration
        );
      }
      if (item.requires.context && item.funcbody) {
        throw new CompilerError(
          `':: context' is only for an 'extern C' function without a body: one with a Haze body takes the context already`,
          item.sourceloc,
          HazeErrorCode.ContextRequirementOutsideExternCDeclaration
        );
      }

      if (item.funcbody) {
        const [functionScope, functionScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.FunctionScope,
          owningSymbol: functionSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          blockScope: -1 as Collect.ScopeId,
          symbols: new Set(),
        });
        functionSymbol.functionScope = functionScopeId;
        functionSymbol.signatureScope = functionScopeId;

        if (item.funcbody.variant === "ExprAsFuncBody") {
          item.funcbody = {
            variant: "Scope",
            statements: [
              {
                variant: "ReturnStatement",
                sourceloc: item.sourceloc,
                expr: item.funcbody.expr,
              },
            ],
            unsafe: false,
            sourceloc: item.sourceloc,
          };
        }

        const blockScopeId = collectScope(cc, item.funcbody, {
          currentParentScope: functionScopeId,
        });
        functionScope.blockScope = blockScopeId;

        for (const g of item.generics) {
          const generic = defineGenericTypeParameter(
            cc,
            g.name,
            functionScopeId,
            g.sourceloc
          );
          functionSymbol.generics.push(generic);
        }

        if (item.methodType === EMethodType.Method) {
          defineVariableSymbol(
            cc,
            {
              variant: Collect.ENode.VariableSymbol,
              comptime: false,
              mutability: EVariableMutability.Default,
              name: "this",
              sourceloc: functionSymbol.sourceloc,
              type: null,
              globalValueInitializer: null,
              export: false,
              extern: EExternLanguage.None,
              variableContext: EVariableContext.ThisReference,
              private: false,
              unsafe: false,
              globalStorage: null,
            },
            functionScopeId
          );
        }

        // Every function with a Haze body has a context, an `extern C` one
        // too: C passes it as the first parameter (C401, C402).
        defineContextVariable(cc, functionScopeId, functionSymbol.sourceloc);

        for (const p of parameters) {
          const varsymId = defineVariableSymbol(
            cc,
            {
              variant: Collect.ENode.VariableSymbol,
              comptime: false,
              mutability: EVariableMutability.Let,
              name: p.name,
              sourceloc: p.sourceloc,
              type: p.type ?? null,
              globalValueInitializer: null,
              export: false,
              extern: EExternLanguage.None,
              variableContext: EVariableContext.FunctionParameter,
              private: false,
              unsafe: false,
              globalStorage: null,
            },
            functionScopeId
          )[1];
          functionSymbol.parameterSymbols.add(varsymId);
        }
      } else {
        // No body: the signature gets a scope of its own, holding only
        // `context` for the default parameter values (the caller's context).
        const [, signatureScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.BlockScope,
          owningSymbol: functionSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          statements: [],
          unsafe: false,
          emittedExpr: null,
          symbols: new Set<Collect.SymbolId>(),
        });
        functionSymbol.signatureScope = signatureScopeId;
        defineContextVariable(cc, signatureScopeId, functionSymbol.sourceloc);
      }

      if (
        item.export &&
        (item.generics.length > 0 ||
          funcSymHasParameterPack(cc, functionSymbolId))
      ) {
        cc.exportedGenericSymbols.add(functionSymbolId);
      }

      return overloadGroupId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "EnumDefinition":
    case "AliasDef":
    case "NamespaceDefinition":
    case "StructDefinition": {
      return collectTypeDef(cc, item, args);
    }

    case "ModuleNamespaceDefinition": {
      // Synthesize a NamespaceDefinition using the canonical name, then mark it as a module namespace
      const canonicalName = getModuleGlobalNamespaceName(
        item.moduleName,
        item.moduleVersion,
        item.moduleId
      );
      const symId = collectTypeDef(
        cc,
        {
          variant: "NamespaceDefinition",
          declarations: item.declarations,
          export: item.export,
          name: canonicalName,
          sourceloc: item.sourceloc,
        },
        args
      );
      // Mark the created namespace as a module namespace with semantic version info
      const sym = cc.symbolNodes.get(symId);
      assert(sym.variant === Collect.ENode.TypeDefSymbol);
      const td = cc.typeDefNodes.get(sym.typeDef);
      assert(td.variant === Collect.ENode.NamespaceTypeDef);
      td.isModuleNamespace = true;
      td.moduleName = item.moduleName;
      td.moduleId = item.moduleId;
      td.moduleVersion = item.moduleVersion;
      return symId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "CInjectDirective": {
      return collectGlobalDirective(cc, item, args);
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "StructMember": {
      // A member may omit its type when a default gives it one (`test = true`),
      // which is what makes `call_foo(args: { id: int, test = true })` -- an
      // anonymous struct used as an interface between named structs --
      // writable at all. `typeof` already exists and already elaborates, so the
      // omitted type simply *is* `typeof(<default>)`; nothing downstream has to
      // learn about a second kind of member.
      if (item.type === null) {
        assert(
          item.defaultValue,
          "a struct member with no type must have a default"
        );
      }
      let datatype: ASTExpr = item.type ?? {
        variant: "TypeOfExpr",
        expr: item.defaultValue as ASTExpr,
        sourceloc: item.sourceloc,
      };
      if (item.optional) {
        datatype = {
          variant: "BinaryExpr",
          a: datatype,
          b: {
            variant: "SymbolValueExpr",
            name: "none",
            generics: [],
            sourceloc: item.sourceloc,
          },
          operation: EBinaryOperation.BitwiseOr,
          sourceloc: item.sourceloc,
        } satisfies ASTBinaryExpr;
      }

      const memberId = defineVariableSymbol(
        cc,
        {
          variant: Collect.ENode.VariableSymbol,
          name: item.name,
          comptime: false,
          mutability: item.mutability,
          sourceloc: item.sourceloc,
          type: collectExpr(cc, datatype, {
            currentParentScope: args.currentParentScope,
          }),
          globalValueInitializer: null,
          export: false,
          extern: EExternLanguage.None,
          variableContext: EVariableContext.MemberOfStruct,
          private: item.private,
          unsafe: item.unsafe,
          globalStorage: null,
        },
        args.currentParentScope
      )[1];
      return memberId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "EnumValue": {
      const memberId = defineVariableSymbol(
        cc,
        {
          variant: Collect.ENode.VariableSymbol,
          name: item.name,
          comptime: false,
          mutability: EVariableMutability.Const,
          sourceloc: item.sourceloc,
          // This type is a placeholder and will later be replaced during elaboration
          type: collectExpr(
            cc,
            {
              variant: "SymbolValueExpr",
              name: "void",
              generics: [],
              sourceloc: item.sourceloc,
            },
            args
          ),
          globalValueInitializer: null,
          export: false,
          extern: EExternLanguage.None,
          variableContext: EVariableContext.MemberOfStruct,
          private: false,
          unsafe: false,
          globalStorage: null,
        },
        args.currentParentScope
      )[1];
      return memberId;
    }

    default:
      assert(false, "All cases handled " + item.variant);
  }
}

/**
 * `private` exists only in an opaque struct (user decision 2026-11-23). A
 * member hidden from outside makes the struct more than plain data: a literal
 * written outside would have to set the hidden member or could not exist, so
 * the struct is made only by its own code, which is what `opaque` means.
 * `opaque` marks where plain data, which owns nothing and is freely
 * referenced, ends.
 */
function rejectPrivateOutsideOpaque(item: ASTStructDefinition) {
  if (item.opaque) {
    return;
  }
  const member = [...item.members, ...item.methods].find((m) => m.private);
  if (!member) {
    return;
  }
  throw new CompilerError(
    `'${member.name}' is private, so '${item.name}' is no longer plain data and only its own code can make one: declare it 'opaque struct ${item.name}'`,
    member.sourceloc,
    HazeErrorCode.PrivateMemberOfNonOpaqueStruct
  );
}

/**
 * `crossthread` (checked) or `unsafe crossthread` (promised) on a struct
 * (docs/async-decisions.md S5-4); writing both says two different things.
 */
function structCrossthread(item: ASTStructDefinition): EStructCrossthread {
  if (item.crossthread && item.unsafeCrossthread) {
    throw new CompilerError(
      `'${item.name}' is declared both 'crossthread' (checked by the compiler) and 'unsafe crossthread' (promised by its author): keep one`,
      item.sourceloc,
      HazeErrorCode.CrossthreadModifierConflict
    );
  }
  if (item.unsafeCrossthread) {
    return EStructCrossthread.Unsafe;
  }
  return item.crossthread
    ? EStructCrossthread.Checked
    : EStructCrossthread.None;
}

/**
 * The declaration rules of atomic structs (S5-7) that need no types: an
 * atomic struct is a `ref struct` (copying a value would read its unsafe
 * members without their mutex), and an `unsafe` member exists only in an
 * atomic struct and is `private` (C173): only the struct's own methods,
 * which take the mutex, may reach it. Which types the members have is
 * checked when the struct is elaborated.
 */
function rejectMisplacedThreadingModifiers(item: ASTStructDefinition) {
  if (item.atomic && !item.refByDefault) {
    throw new CompilerError(
      `'${item.name}' is atomic, so it must be a reference: declare it 'atomic ref struct ${item.name}' (copying a value would read its members without their lock)`,
      item.sourceloc,
      HazeErrorCode.AtomicStructNotRef
    );
  }
  for (const member of item.members) {
    if (!member.unsafe) {
      continue;
    }
    if (!item.atomic) {
      throw new CompilerError(
        `'${member.name}' is 'unsafe', which only a member of an atomic struct can be: declare 'atomic ref struct ${item.name}'`,
        member.sourceloc,
        HazeErrorCode.UnsafeFieldOutsideAtomicStruct
      );
    }
    if (!member.private) {
      throw new CompilerError(
        `'${member.name}' is 'unsafe', so only the struct's own methods may reach it: declare it 'private unsafe ${member.name}'`,
        member.sourceloc,
        HazeErrorCode.UnsafeFieldNotPrivate
      );
    }
  }
}

/**
 * `tasklocal` and `global` name where a global's storage lives
 * (docs/async-runtime.md, "Globals"). `tasklocal` lives in its module's
 * task-local block (docs/async-decisions.md TL-1 to TL-10; `tasklocal const` is
 * a constant), `global let` and `global const` are process-wide C globals
 * whose types must be atomic or const and cross threads (S5-12, checked once
 * the type is known: Elaborate.checkProcessGlobal). Neither combines with
 * `extern` or `comptime`.
 */
function rejectGlobalStorageCombinations(item: ASTGlobalVariableDefinition) {
  if (item.storage === EGlobalStorage.Thread) {
    return;
  }
  const keyword = item.storage === EGlobalStorage.Task ? "tasklocal" : "global";
  if (item.extern !== EExternLanguage.None) {
    throw new CompilerError(
      `'${keyword}' cannot be combined with 'extern'`,
      item.sourceloc,
      HazeErrorCode.StorageClassCombination
    );
  }
  if (item.comptime) {
    throw new CompilerError(
      `'${keyword}' cannot be combined with 'comptime'`,
      item.sourceloc,
      HazeErrorCode.StorageClassCombination
    );
  }
}

function collectGlobalDirective(
  cc: CollectionContext,
  item:
    | ASTAliasDef
    | ASTCInjectDirective
    | ASTGlobalVariableDefinition
    | ASTModuleImport
    | ASTSymbolImport,
  args: {
    currentParentScope: Collect.ScopeId;
  }
) {
  if (item === null) {
    assert(false);
  }
  switch (item.variant) {
    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "CInjectDirective": {
      const symbolId = Collect.makeSymbol(cc, {
        variant: Collect.ENode.CInjectDirective,
        expr: collectExpr(cc, item.expr, {
          currentParentScope: args.currentParentScope,
        }),
        export: item.export,
        sourceloc: item.sourceloc,
      })[1];
      cc.scopeNodes.get(args.currentParentScope).symbols.add(symbolId);
      // if (item.export) {
      //   cc.exportedSymbols.exported.add(symbolId);
      // }
      return symbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "GlobalVariableDefinition": {
      rejectGlobalStorageCombinations(item);
      if (item.export || item.extern !== EExternLanguage.None) {
        rejectDeclarationNamedPlaceholder(
          item.name,
          item.export ? "An exported variable" : "An extern variable",
          item.sourceloc
        );
      }
      const variableSymbolId = defineVariableSymbol(
        cc,
        {
          variant: Collect.ENode.VariableSymbol,
          name: item.name,
          comptime: item.comptime,
          type:
            (item.datatype &&
              collectExpr(cc, item.datatype, {
                currentParentScope: args.currentParentScope,
              })) ||
            null,
          globalValueInitializer: item.expr
            ? collectExpr(cc, item.expr, {
                currentParentScope: args.currentParentScope,
              })
            : null,
          export: item.export,
          extern: item.extern,
          mutability: item.mutability,
          variableContext: EVariableContext.Global,
          private: false,
          unsafe: false,
          globalStorage: item.storage,
          sourceloc: item.sourceloc,
        },
        args.currentParentScope
      )[1];
      return variableSymbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "AliasDef": {
      rejectReservedDeclarationName(item.name, "An alias", item.sourceloc);
      const [genericsScope, genericsScopeId] =
        Collect.makeScope<Collect.TypeDefScope>(cc, {
          variant: Collect.ENode.TypeDefScope,
          owningSymbol: -1 as Collect.SymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          symbols: new Set(),
        });

      const [alias, aliasId] = Collect.makeTypeDef<Collect.AliasDef>(cc, {
        variant: Collect.ENode.AliasDef,
        typeOnly: item.typeOnly,
        inScope: args.currentParentScope,
        name: item.name,
        generics: [],
        genericScope: genericsScopeId,
        target: collectExpr(cc, item.datatype, {
          currentParentScope: genericsScopeId,
        }),
        annotations: item.annotations,
        sourceloc: item.sourceloc,
      });
      const symbolId = Collect.makeSymbol(cc, {
        variant: Collect.ENode.TypeDefSymbol,
        inScope: args.currentParentScope,
        name: item.name,
        export: item.export,
        typeDef: aliasId,
        sourceloc: item.sourceloc,
      })[1];
      genericsScope.owningSymbol = symbolId;
      addSymbolToScope(cc, args.currentParentScope, symbolId);
      // if (item.export) {
      //   cc.exportedSymbols.exported.add(symbolId);
      // }

      for (const g of item.generics) {
        const generic = defineGenericTypeParameter(
          cc,
          g.name,
          genericsScopeId,
          g.sourceloc
        );
        alias.generics.push(generic);
      }

      return symbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ModuleImport": {
      const dependency = cc.config.dependencies.find(
        (d) => d.name === item.name
      );
      if (!dependency) {
        throw new CompilerError(
          `Cannot find import '${item.name}': No such module`,
          item.sourceloc,
          HazeErrorCode.CannotFindImportNoSuchModule
        );
      }
      const metadata = cc.moduleCompiler.io.dependency(dependency.name);
      if (!metadata) {
        throw new CompilerError(
          `Cannot find import '${item.name}': the module is not available`,
          item.sourceloc,
          HazeErrorCode.CannotFindImportNoSuchModule
        );
      }
      const importedNamespace = getModuleGlobalNamespaceName(
        metadata.name,
        metadata.version,
        metadata.id
      );
      // `import m as n;` binds the module namespace under `n`. The `as` clause
      // parsed correctly all along but was never read here, so the alias was
      // always named after the module and `as` was silently ignored (bug 2 of
      // §0.2).
      const boundName = item.alias ?? item.name;
      rejectReservedDeclarationName(boundName, "An import", item.sourceloc);
      const [alias, aliasId] = Collect.makeTypeDef<Collect.AliasDef>(cc, {
        variant: Collect.ENode.AliasDef,
        // A module namespace is a datatype, so this is the `type` subset.
        typeOnly: true,
        inScope: args.currentParentScope,
        target: collectExpr(
          cc,
          {
            variant: "SymbolValueExpr",
            name: importedNamespace,
            generics: [],
            sourceloc: null,
          },
          args
        ),
        generics: [],
        genericScope: -1 as Collect.ScopeId,
        name: boundName,
        annotations: [],
        sourceloc: item.sourceloc,
      });
      const symbolId = Collect.makeSymbol(cc, {
        variant: Collect.ENode.TypeDefSymbol,
        inScope: args.currentParentScope,
        typeDef: aliasId,
        export: false,
        name: boundName,
        sourceloc: item.sourceloc,
      })[1];
      addSymbolToScope(cc, args.currentParentScope, symbolId);

      const structScopeId = Collect.makeScope<Collect.TypeDefScope>(cc, {
        variant: Collect.ENode.TypeDefScope,
        owningSymbol: symbolId,
        parentScope: args.currentParentScope,
        sourceloc: item.sourceloc,
        symbols: new Set(),
      })[1];
      alias.genericScope = structScopeId;

      return symbolId;
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "SymbolImport": {
      // `from m import a, b as c;` desugars to two aliases in file scope:
      //
      //   alias a = m_v1_0_0_AbC12xY9.a;
      //   alias c = m_v1_0_0_AbC12xY9.b;
      //
      // That is the whole feature. Overload sets, generics, error naming and C
      // emission are all inherited from `alias` (§1), which is why the alias
      // had to exist first -- this adds no mechanism of its own.
      if (item.mode === "path") {
        throw new CompilerError(
          `Cannot import from '${item.name}': importing by path is not supported`,
          item.sourceloc,
          HazeErrorCode.CannotFindImportNoSuchModule
        );
      }

      const dependency = cc.config.dependencies.find(
        (d) => d.name === item.name
      );
      if (!dependency) {
        throw new CompilerError(
          `Cannot find import '${item.name}': No such module`,
          item.sourceloc,
          HazeErrorCode.CannotFindImportNoSuchModule
        );
      }
      const metadata = cc.moduleCompiler.io.dependency(dependency.name);
      if (!metadata) {
        throw new CompilerError(
          `Cannot find import '${item.name}': the module is not available`,
          item.sourceloc,
          HazeErrorCode.CannotFindImportNoSuchModule
        );
      }
      const importedNamespace = getModuleGlobalNamespaceName(
        metadata.name,
        metadata.version,
        metadata.id
      );

      let lastSymbolId = -1 as Collect.SymbolId;
      for (const imported of item.symbols) {
        // `b as c` binds `c`. Only the listed names are bound -- `m` itself is
        // NOT, so it still has to be a declared dependency to be named (§2.2).
        const boundName = imported.alias ?? imported.symbol;
        rejectReservedDeclarationName(boundName, "An import", item.sourceloc);

        const [genericsScope, genericsScopeId] =
          Collect.makeScope<Collect.TypeDefScope>(cc, {
            variant: Collect.ENode.TypeDefScope,
            owningSymbol: -1 as Collect.SymbolId,
            parentScope: args.currentParentScope,
            sourceloc: item.sourceloc,
            symbols: new Set(),
          });

        const [, aliasId] = Collect.makeTypeDef<Collect.AliasDef>(cc, {
          variant: Collect.ENode.AliasDef,
          // An imported symbol may be a function, a global or an enum member
          // just as easily as a type, so this is never the `type` subset.
          typeOnly: false,
          inScope: args.currentParentScope,
          name: boundName,
          generics: [],
          genericScope: genericsScopeId,
          target: collectExpr(
            cc,
            {
              variant: "ExprMemberAccess",
              expr: {
                variant: "SymbolValueExpr",
                name: importedNamespace,
                generics: [],
                sourceloc: item.sourceloc,
              },
              member: imported.symbol,
              generics: [],
              sourceloc: item.sourceloc,
            },
            { currentParentScope: genericsScopeId }
          ),
          annotations: [],
          sourceloc: item.sourceloc,
        });

        const symbolId = Collect.makeSymbol(cc, {
          variant: Collect.ENode.TypeDefSymbol,
          inScope: args.currentParentScope,
          typeDef: aliasId,
          export: false,
          name: boundName,
          sourceloc: item.sourceloc,
        })[1];
        genericsScope.owningSymbol = symbolId;
        addSymbolToScope(cc, args.currentParentScope, symbolId);

        // An import that names something the module does not export fails the
        // build whether or not anything uses it (§D7). Recorded here and
        // checked at pre-elaboration, where the module's symbols are known.
        cc.symbolImportsToVerify.push({
          aliasTypeDef: aliasId,
          moduleName: item.name,
          importedNamespace: importedNamespace,
          symbolName: imported.symbol,
          boundName: boundName,
          sourceloc: item.sourceloc,
        });

        lastSymbolId = symbolId;
      }

      return lastSymbolId;
    }

    default:
      assert(false, "" + (item as any).variant);
  }
}

function collectScope(
  cc: CollectionContext,
  item: ASTScope,
  args: {
    currentParentScope: Collect.ScopeId;
  }
): Collect.ScopeId {
  if (item === null) {
    assert(false);
  }
  const blockScopeId = makeBlockScope(
    cc,
    args.currentParentScope,
    item.unsafe,
    item.sourceloc
  );
  for (const astStatement of item.statements) {
    switch (astStatement.variant) {
      case "ExprStatement": {
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.ExprStatement,
          expr: collectExpr(cc, astStatement.expr, {
            currentParentScope: blockScopeId,
          }),
          emit: !astStatement.semicolon,
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      case "IfStatement": {
        let conditionLetScopeId: Collect.ScopeId = blockScopeId;
        if (astStatement.letCondition) {
          conditionLetScopeId = collectScope(
            cc,
            {
              variant: "Scope",
              unsafe: true,
              statements: [
                {
                  variant: "VariableDefinitionStatement",
                  name: astStatement.letCondition.name,
                  stackref: false,
                  comptime: false,
                  mutability: EVariableMutability.Let,
                  sourceloc: astStatement.sourceloc,
                  variableContext: EVariableContext.FunctionLocal,
                  datatype: astStatement.letCondition.type ?? undefined,
                  expr: astStatement.letCondition.expr,
                },
              ],
              sourceloc: item.sourceloc,
            },
            {
              currentParentScope: blockScopeId,
            }
          );
          addStatement(cc, blockScopeId, {
            variant: Collect.ENode.ExprStatement,
            expr: Collect.makeExpr(cc, {
              variant: Collect.ENode.BlockScopeExpr,
              scope: conditionLetScopeId,
              sourceloc: astStatement.sourceloc,
            })[1],
            emit: false,
            sourceloc: astStatement.sourceloc,
          });
        }

        addStatement(cc, conditionLetScopeId, {
          variant: Collect.ENode.IfStatement,
          comptime: astStatement.comptime,
          letScopeId:
            conditionLetScopeId === blockScopeId ? null : conditionLetScopeId,
          condition: astStatement.condition
            ? collectExpr(cc, astStatement.condition, {
                currentParentScope: conditionLetScopeId,
              })
            : null,
          thenBlock: collectScope(cc, astStatement.thenScope, {
            currentParentScope: conditionLetScopeId,
          }),
          elseBlock:
            (astStatement.else &&
              collectScope(cc, astStatement.else, {
                currentParentScope: conditionLetScopeId,
              })) ||
            null,
          elseif: astStatement.elseIfs.map((e) => {
            if (e.letCondition) {
              throw new CompilerError(
                `'if let' bindings in else-if branches are not supported yet`,
                item.sourceloc,
                HazeErrorCode.IfLetBindingsElseIfBranchesAreNot
              );
            }

            return {
              condition: e.condition
                ? collectExpr(cc, e.condition, {
                    currentParentScope: conditionLetScopeId,
                  })
                : null,
              thenBlock: collectScope(cc, e.thenScope, {
                currentParentScope: conditionLetScopeId,
              }),
            };
          }),
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      case "InlineCStatement": {
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.InlineCStatement,
          expr: collectExpr(cc, astStatement.expr, {
            currentParentScope: blockScopeId,
          }),
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      case "ReturnStatement":
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.ReturnStatement,
          expr:
            (astStatement.expr &&
              collectExpr(cc, astStatement.expr, {
                currentParentScope: blockScopeId,
              })) ||
            null,
          sourceloc: astStatement.sourceloc,
        });
        break;

      case "BreakStatement":
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.BreakStatement,
          sourceloc: astStatement.sourceloc,
        });
        break;

      case "ContinueStatement":
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.ContinueStatement,
          sourceloc: astStatement.sourceloc,
        });
        break;

      case "RaiseStatement":
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.RaiseStatement,
          expr:
            (astStatement.expr &&
              collectExpr(cc, astStatement.expr, {
                currentParentScope: blockScopeId,
              })) ||
            null,
          sourceloc: astStatement.sourceloc,
        });
        break;

      case "WhileStatement": {
        // Simulate the entire while loop being wrapped in a scope, for the let condition (while let x = <expr> && x)
        // Then it is rewritten to { let x = <expr>; while x = <expr> && x {} }. (not exactly true though...)
        let letScopeId: Collect.ScopeId = blockScopeId;

        if (astStatement.letCondition) {
          letScopeId = collectScope(
            cc,
            {
              variant: "Scope",
              unsafe: true,
              statements: [
                {
                  variant: "VariableDefinitionStatement",
                  name: astStatement.letCondition.name,
                  stackref: false,
                  comptime: false,
                  mutability: EVariableMutability.Let,
                  sourceloc: astStatement.sourceloc,
                  variableContext: EVariableContext.FunctionLocal,
                  datatype: astStatement.letCondition.type ?? undefined,
                  expr: astStatement.letCondition.expr,
                },
              ],
              sourceloc: item.sourceloc,
            },
            {
              currentParentScope: blockScopeId,
            }
          );
          addStatement(cc, blockScopeId, {
            variant: Collect.ENode.ExprStatement,
            expr: Collect.makeExpr(cc, {
              variant: Collect.ENode.BlockScopeExpr,
              scope: letScopeId,
              sourceloc: astStatement.sourceloc,
            })[1],
            emit: false,
            sourceloc: astStatement.sourceloc,
          });
        }

        addStatement(cc, letScopeId, {
          variant: Collect.ENode.WhileStatement,
          letScopeId: letScopeId === blockScopeId ? null : letScopeId,
          condition: astStatement.condition
            ? collectExpr(cc, astStatement.condition, {
                currentParentScope: letScopeId,
              })
            : null,
          block: collectScope(cc, astStatement.body, {
            currentParentScope: letScopeId,
          }),
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      case "AliasDef": {
        rejectReservedDeclarationName(
          astStatement.name,
          "An alias",
          astStatement.sourceloc
        );
        // The generics scope has to exist BEFORE the target is collected, and
        // the target has to be collected inside it -- otherwise the alias's own
        // type parameters are not in scope for its own right-hand side.
        //
        // This is bug 3 of §0.2: this case hardcoded `generics: []`, never read
        // `astStatement.generics`, and collected the target in the block scope,
        // so `type F<T> = G<T>;` inside a function body failed with "Type F
        // expects 0 type parameters but got 1". The global path (above) always
        // did this correctly; only the local one did not.
        const [genericsScope, genericsScopeId] =
          Collect.makeScope<Collect.TypeDefScope>(cc, {
            variant: Collect.ENode.TypeDefScope,
            owningSymbol: -1 as Collect.SymbolId,
            parentScope: blockScopeId,
            sourceloc: astStatement.sourceloc,
            symbols: new Set(),
          });

        const [typeDef, typeDefId] = Collect.makeTypeDef<Collect.AliasDef>(cc, {
          variant: Collect.ENode.AliasDef,
          typeOnly: astStatement.typeOnly,
          inScope: blockScopeId,
          name: astStatement.name,
          generics: [],
          genericScope: genericsScopeId,
          target: collectExpr(cc, astStatement.datatype, {
            currentParentScope: genericsScopeId,
          }),
          annotations: astStatement.annotations,
          sourceloc: astStatement.sourceloc,
        });
        const symbolId = Collect.makeSymbol(cc, {
          variant: Collect.ENode.TypeDefSymbol,
          inScope: blockScopeId,
          typeDef: typeDefId,
          export: astStatement.export,
          name: astStatement.name,
          sourceloc: astStatement.sourceloc,
        })[1];
        genericsScope.owningSymbol = symbolId;
        addSymbolToScope(cc, blockScopeId, symbolId);

        for (const g of astStatement.generics) {
          typeDef.generics.push(
            defineGenericTypeParameter(cc, g.name, genericsScopeId, g.sourceloc)
          );
        }

        break;
      }

      case "TupleDestructuringStatement": {
        // See Collect.TupleDestructuringStatement.
        const hiddenName = makeTempName();
        const [, hiddenSymbolId] = defineVariableSymbol(
          cc,
          {
            variant: Collect.ENode.VariableSymbol,
            name: hiddenName,
            comptime: false,
            type: astStatement.datatype
              ? collectExpr(cc, astStatement.datatype, {
                  currentParentScope: blockScopeId,
                })
              : null,
            // A plain binding: the names carry the written `let` or `const`.
            // A `const` one would refuse to hold a value that cannot be
            // frozen (an array) before the check could say it is no tuple.
            mutability: EVariableMutability.Let,
            globalValueInitializer: null,
            export: false,
            extern: EExternLanguage.None,
            variableContext: EVariableContext.FunctionLocal,
            private: false,
            unsafe: false,
            globalStorage: null,
            sourceloc: astStatement.sourceloc,
          },
          blockScopeId
        );
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.VariableDefinitionStatement,
          sourceloc: astStatement.sourceloc,
          value: collectExpr(cc, astStatement.expr, {
            currentParentScope: blockScopeId,
          }),
          comptime: false,
          intrinsicTakeAddrOfValue: false,
          stackref: false,
          variableSymbol: hiddenSymbolId,
        });
        const readHidden = (): ASTSymbolValueExpr => ({
          variant: "SymbolValueExpr",
          name: hiddenName,
          generics: [],
          sourceloc: astStatement.sourceloc,
        });
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.TupleDestructuringStatement,
          sourceloc: astStatement.sourceloc,
          tuple: collectExpr(cc, readHidden(), {
            currentParentScope: blockScopeId,
          }),
          nameCount: astStatement.names.length,
        });
        astStatement.names.forEach((name, index) => {
          const [, symbolId] = defineVariableSymbol(
            cc,
            {
              variant: Collect.ENode.VariableSymbol,
              name: name,
              comptime: false,
              type: null,
              mutability: astStatement.mutability,
              globalValueInitializer: null,
              export: false,
              extern: EExternLanguage.None,
              variableContext: EVariableContext.FunctionLocal,
              private: false,
              unsafe: false,
              globalStorage: null,
              sourceloc: astStatement.sourceloc,
            },
            blockScopeId
          );
          addStatement(cc, blockScopeId, {
            variant: Collect.ENode.VariableDefinitionStatement,
            sourceloc: astStatement.sourceloc,
            value: collectExpr(
              cc,
              {
                variant: "ArraySubscriptExpr",
                expr: readHidden(),
                indices: [
                  {
                    type: "index",
                    value: {
                      variant: "LiteralExpr",
                      literal: {
                        type: EPrimitive.int,
                        unit: null,
                        value: BigInt(index),
                      },
                      sourceloc: astStatement.sourceloc,
                    },
                  },
                ],
                sourceloc: astStatement.sourceloc,
              },
              { currentParentScope: blockScopeId }
            ),
            comptime: false,
            intrinsicTakeAddrOfValue: false,
            stackref: false,
            variableSymbol: symbolId,
          });
        });
        break;
      }

      case "VariableDefinitionStatement": {
        const [_, variableSymbolId] = defineVariableSymbol(
          cc,
          {
            variant: Collect.ENode.VariableSymbol,
            name: astStatement.name,
            comptime: astStatement.comptime,
            type:
              (astStatement.datatype &&
                collectExpr(cc, astStatement.datatype, {
                  currentParentScope: blockScopeId,
                })) ||
              null,
            mutability: astStatement.mutability,
            globalValueInitializer: null,
            export: false,
            extern: EExternLanguage.None,
            variableContext: astStatement.variableContext,
            private: false,
            unsafe: false,
            globalStorage: null,
            sourceloc: astStatement.sourceloc,
          },
          blockScopeId
        );
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.VariableDefinitionStatement,
          sourceloc: astStatement.sourceloc,
          value:
            (astStatement.expr &&
              collectExpr(cc, astStatement.expr, {
                currentParentScope: blockScopeId,
              })) ||
            null,
          comptime: astStatement.comptime,
          intrinsicTakeAddrOfValue: false,
          stackref: astStatement.stackref,
          variableSymbol: variableSymbolId,
        });
        break;
      }

      case "ForStatement": {
        // Simulate the entire for loop being wrapped in a scope, for the init condition (let i = 0;)
        let forScopeId = makeBlockScope(
          cc,
          blockScopeId,
          false,
          item.sourceloc
        );
        let explicitInitStatement: Collect.StatementId | null = null;
        if (astStatement.initStatement) {
          forScopeId = collectScope(
            cc,
            {
              variant: "Scope",
              unsafe: false,
              statements: [astStatement.initStatement],
              sourceloc: item.sourceloc,
            },
            {
              currentParentScope: blockScopeId,
            }
          );

          // Now extract the statement from the scope. It's important that it's in there such that symbol lookup works,
          // but for the further elaboration we can also extract it and access directly while also being in the scope.
          const scope = cc.scopeNodes.get(forScopeId);
          assert(scope.variant === Collect.ENode.BlockScope);
          assert(scope.statements.length === 1);
          explicitInitStatement = [...scope.statements][0];
        }

        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.ExprStatement,
          expr: Collect.makeExpr(cc, {
            variant: Collect.ENode.BlockScopeExpr,
            scope: forScopeId,
            sourceloc: astStatement.sourceloc,
          })[1],
          emit: false,
          sourceloc: astStatement.sourceloc,
        });

        addStatement(cc, forScopeId, {
          variant: Collect.ENode.ForStatement,
          comptime: astStatement.comptime,
          loopCondition: astStatement.loopCondition
            ? collectExpr(cc, astStatement.loopCondition, {
                currentParentScope: forScopeId,
              })
            : null,
          loopIncrement: astStatement.loopIncrement
            ? collectExpr(cc, astStatement.loopIncrement, {
                currentParentScope: forScopeId,
              })
            : null,
          initStatement: explicitInitStatement,
          body: collectScope(cc, astStatement.body, {
            currentParentScope: forScopeId,
          }),
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      case "ForEachStatement": {
        const loopVariable = placeholderOrName(astStatement.loopVariable);
        const indexVariable = placeholderOrNull(astStatement.indexVariable);
        rejectReservedDeclarationName(
          loopVariable,
          "A loop variable",
          astStatement.sourceloc
        );
        if (indexVariable) {
          rejectReservedDeclarationName(
            indexVariable,
            "A loop variable",
            astStatement.sourceloc
          );
        }
        addStatement(cc, blockScopeId, {
          variant: Collect.ENode.ForEachStatement,
          value: collectExpr(cc, astStatement.value, {
            currentParentScope: blockScopeId,
          }),
          body: collectScope(cc, astStatement.body, {
            currentParentScope: blockScopeId,
          }),
          comptime: astStatement.comptime,
          loopVariable: loopVariable,
          loopVariableIsPlaceholder:
            astStatement.loopVariable === PLACEHOLDER_NAME,
          indexVariable: indexVariable,
          sourceloc: astStatement.sourceloc,
        });
        break;
      }

      default:
        assert(false, "" + (astStatement as any).variant);
    }
  }

  return blockScopeId;
}

const collectTaggedUnionDefinition = (
  cc: CollectionContext,
  item: ASTTaggedUnionTypeExpr,
  args: { currentParentScope: Collect.ScopeId },
  nodiscard: boolean
): Collect.ExprId =>
  Collect.makeExpr(cc, {
    variant: Collect.ENode.TaggedUnionTypeDefinitionExpr,
    members: item.members.map((m) => ({
      tag: m.tag,
      type: collectExpr(cc, m.type, args),
    })),
    nodiscard: nodiscard,
    sourceloc: item.sourceloc,
  })[1];

function collectExpr(
  cc: CollectionContext,
  item: ASTExpr,
  args: {
    currentParentScope: Collect.ScopeId;
  }
): Collect.ExprId {
  if (item === null) {
    assert(false);
  }
  switch (item.variant) {
    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "BlockScopeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.BlockScopeExpr,
        scope: collectScope(cc, item.scope, {
          currentParentScope: args.currentParentScope,
        }),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ParenthesisExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ParenthesisExpr,
        expr: collectExpr(cc, item.expr, args),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ErrorPropagationExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ErrorPropagationExpr,
        expr: collectExpr(cc, item.expr, args),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "BinaryExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.BinaryExpr,
        left: collectExpr(cc, item.a, args),
        right: collectExpr(cc, item.b, args),
        operation: item.operation,
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "LiteralExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.LiteralExpr,
        literal: item.literal,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "FStringExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.FStringExpr,
        fragments: item.fragments.map((f) => {
          if (f.type === "text") {
            return {
              type: "text",
              value: f.value,
            };
          }
          return {
            type: "expr",
            value: collectExpr(cc, f.value, {
              currentParentScope: args.currentParentScope,
            }),
          };
        }),
        allocator: item.allocator
          ? collectExpr(cc, item.allocator, args)
          : null,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "SymbolValueExpr":
      if (item.name === PLACEHOLDER_NAME) {
        throw new CompilerError(
          "'_' is a placeholder, not a variable: it binds nothing, so it cannot be read or assigned.",
          item.sourceloc,
          HazeErrorCode.PlaceholderCannotBeRead
        );
      }
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.SymbolValueExpr,
        name: item.name,
        genericArgs: item.generics.map((g) => {
          if (g.variant === "LiteralExpr") {
            return collectExpr(cc, g, args);
          }

          if (g.variant === "TypeValueExpr") {
            return Collect.makeExpr(cc, {
              variant: Collect.ENode.TypeLiteralExpr,
              sourceloc: g.sourceloc,
              datatype: collectExpr(cc, g.datatype, args),
            })[1];
          }

          return Collect.makeExpr(cc, {
            variant: Collect.ENode.TypeLiteralExpr,
            sourceloc: item.sourceloc,
            datatype: collectExpr(cc, g, args),
          })[1];
        }),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "LambdaExpr": {
      if (item.lambda.scope.variant === "ExprAsFuncBody") {
        item.lambda.scope = {
          variant: "Scope",
          statements: [
            {
              variant: "ReturnStatement",
              sourceloc: item.sourceloc,
              expr: item.lambda.scope.expr,
            },
          ],
          unsafe: false,
          sourceloc: item.sourceloc,
        };
      }

      if (item.lambda.ellipsis) {
        throw new CompilerError(
          "A Lambda Function is not allowed to have unchecked, C-style variadic arguments",
          item.sourceloc,
          HazeErrorCode.LambdaFunctionNotAllowedHaveUncheckedCStyle
        );
      }

      const callableName = `__hz_callable_${makeTempId()}`;

      const parentScopeId = args.currentParentScope;

      const overloadGroup = Collect.makeSymbol(cc, {
        variant: Collect.ENode.FunctionOverloadGroupSymbol,
        name: callableName,
        overloads: new Set(),
        parentScope: args.currentParentScope,
      });
      if (item.lambda.requires.context) {
        throw new CompilerError(
          `':: context' is only for an 'extern C' function: a lambda takes the context already`,
          item.sourceloc,
          HazeErrorCode.ContextRequirementOutsideExternCDeclaration
        );
      }
      const [functionSymbol, functionSymbolId] = Collect.makeSymbol(cc, {
        variant: Collect.ENode.FunctionSymbol,
        comptime: false,
        export: false,
        extern: EExternLanguage.None,
        declaresContext: false,
        functionScope: -1 as Collect.ScopeId,
        signatureScope: -1 as Collect.ScopeId,
        generics: [],
        methodRequiredMutability: null,
        methodReceiverStorage: null,
        methodType: EMethodType.None,
        name: callableName,
        noemit: false,
        originalSourcecode: "",
        overloadGroup: overloadGroup[1],
        parameterSymbols: new Set(),
        parameters: item.lambda.params.map((p) => {
          if (p.kind === "param-pack") {
            throw new CompilerError(
              "Lambda functions cannot have parameter packs",
              p.sourceloc,
              HazeErrorCode.LambdaFunctionsCannotHaveParameterPacks
            );
          }
          let datatype = p.datatype;
          let immediate = false;
          if (datatype && datatype.variant === "ImmediateTypeExpr") {
            immediate = true;
            datatype = datatype.type;
          }
          return {
            kind: "normal",
            name: placeholderOrName(p.name),
            optional: p.optional,
            immediate: immediate,
            defaultParameterValue: p.defaultValue
              ? collectExpr(cc, p.defaultValue, args)
              : null,
            sourceloc: p.sourceloc,
            // null means the type is inferred from context; only valid for
            // kind === "closure" lambdas, enforced just below.
            type: datatype ? collectExpr(cc, datatype, args) : null,
          };
        }),
        hasParamPack: false,
        parentScope: parentScopeId,
        pub: false,
        requires: {
          final: item.lambda.requires.final,
          pure: item.lambda.requires.pure,
          noreturn: item.lambda.requires.noreturn,
          noreturnIf: item.lambda.requires.noreturnIf
            ? {
                expr: collectExpr(
                  cc,
                  item.lambda.requires.noreturnIf.expr,
                  args
                ),
                argIndex: null,
                operation: null,
              }
            : null,
        },
        returnType: item.lambda.returnType
          ? collectExpr(cc, item.lambda.returnType, args)
          : null,
        sourceloc: item.lambda.sourceloc,
        staticMethod: false,
        private: false,
        vararg: false,
      });

      if (item.lambda.kind === "closure") {
        const [lambdaScope, lambdaScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.LambdaScope,
          owningSymbol: functionSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          functionScope: -1 as Collect.ScopeId,
          symbols: new Set(),
        });

        const [functionScope, functionScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.FunctionScope,
          owningSymbol: functionSymbolId,
          parentScope: lambdaScopeId,
          sourceloc: item.sourceloc,
          blockScope: -1 as Collect.ScopeId,
          symbols: new Set(),
        });
        lambdaScope.functionScope = functionScopeId;
        functionSymbol.functionScope = functionScopeId;
        functionSymbol.signatureScope = functionScopeId;
        functionScope.blockScope = collectScope(cc, item.lambda.scope, {
          currentParentScope: functionScopeId,
        });
        // Its own `context`, never the creator's: a closure runs under the
        // context of whoever calls it (C404).
        defineContextVariable(cc, functionScopeId, item.sourceloc);

        for (const p of functionSymbol.parameters) {
          const varsymId = defineVariableSymbol(
            cc,
            {
              variant: Collect.ENode.VariableSymbol,
              comptime: false,
              mutability: EVariableMutability.Let,
              name: p.name,
              sourceloc: p.sourceloc,
              type: p.type,
              globalValueInitializer: null,
              export: false,
              extern: EExternLanguage.None,
              variableContext: EVariableContext.FunctionParameter,
              private: false,
              unsafe: false,
              globalStorage: null,
            },
            functionScopeId
          )[1];
          functionSymbol.parameterSymbols.add(varsymId);
        }

        return Collect.makeExpr(cc, {
          variant: Collect.ENode.CallableExpr,
          functionSymbol: functionSymbolId,
          lambdaScope: lambdaScopeId,
          sourceloc: item.sourceloc,
        })[1];
      } else {
        const [functionScope, functionScopeId] = Collect.makeScope(cc, {
          variant: Collect.ENode.FunctionScope,
          owningSymbol: functionSymbolId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          blockScope: -1 as Collect.ScopeId,
          symbols: new Set(),
        });
        functionSymbol.functionScope = functionScopeId;
        functionSymbol.signatureScope = functionScopeId;
        functionScope.blockScope = collectScope(cc, item.lambda.scope, {
          currentParentScope: functionScopeId,
        });
        // A `->` function literal is a Haze function too: its own `context`,
        // which also keeps the enclosing function's from being found here.
        defineContextVariable(cc, functionScopeId, item.sourceloc);

        for (const p of functionSymbol.parameters) {
          if (p.kind === "normal" && p.type === null) {
            throw new CompilerError(
              "Parameter type inference is only supported for closures ('=>'), not for non-capturing function literals ('->'). Please add an explicit type annotation, or use '=>' instead.",
              p.sourceloc,
              HazeErrorCode.ParameterTypeInferenceOnlySupportedForClosures
            );
          }
          const varsymId = defineVariableSymbol(
            cc,
            {
              variant: Collect.ENode.VariableSymbol,
              comptime: false,
              mutability: EVariableMutability.Let,
              name: p.name,
              sourceloc: p.sourceloc,
              type: p.type,
              globalValueInitializer: null,
              export: false,
              extern: EExternLanguage.None,
              variableContext: EVariableContext.FunctionParameter,
              private: false,
              unsafe: false,
              globalStorage: null,
            },
            functionScopeId
          )[1];
          functionSymbol.parameterSymbols.add(varsymId);
        }

        return Collect.makeExpr(cc, {
          variant: Collect.ENode.ExplicitSymbolValueExpr,
          symbol: functionSymbolId,
          sourceloc: item.sourceloc,
        })[1];
      }
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "AggregateLiteralExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.AggregateLiteralExpr,
        structType: item.datatype ? collectExpr(cc, item.datatype, args) : null,
        elements: item.elements.map((m) => ({
          key: m.key,
          value: collectExpr(cc, m.value, args),
          spread: m.spread,
          sourceloc: m.sourceloc,
        })),
        allocator: item.allocator
          ? collectExpr(cc, item.allocator, args)
          : null,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "UnaryExpr":
      // Here, we do a small canonicalization: If we encounter Unary-Negative + Positive Integer Literal, we turn it
      // into just an Integer Literal and make the value negative. This allows for much cleaner elaboration and compile-
      // time evaluation, and it also solves the well known C-quirk with -(2^63-1) underflowing to 0 instead of LONG_MIN

      if (
        item.operation === EUnaryOperation.Minus &&
        item.expr.variant === "LiteralExpr" &&
        (item.expr.literal.type === EPrimitive.u8 ||
          item.expr.literal.type === EPrimitive.u16 ||
          item.expr.literal.type === EPrimitive.u32 ||
          item.expr.literal.type === EPrimitive.u64 ||
          item.expr.literal.type === EPrimitive.usize ||
          item.expr.literal.type === EPrimitive.i8 ||
          item.expr.literal.type === EPrimitive.i16 ||
          item.expr.literal.type === EPrimitive.i32 ||
          item.expr.literal.type === EPrimitive.i64 ||
          item.expr.literal.type === EPrimitive.int ||
          item.expr.literal.type === EPrimitive.f32 ||
          item.expr.literal.type === EPrimitive.f64 ||
          item.expr.literal.type === EPrimitive.real)
      ) {
        item.expr.literal.value = -item.expr.literal.value; // This is the raw pure-tree AST, so we can safely mutate it
        const result = collectExpr(cc, item.expr, args);
        return result;
      }

      return Collect.makeExpr(cc, {
        variant: Collect.ENode.UnaryExpr,
        expr: collectExpr(cc, item.expr, args),
        operation: item.operation,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "PreIncrExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.PreIncrExpr,
        expr: collectExpr(cc, item.expr, args),
        operation: item.operation,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "PostIncrExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.PostIncrExpr,
        expr: collectExpr(cc, item.expr, args),
        operation: item.operation,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ExprMemberAccess":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.MemberAccessExpr,
        expr: collectExpr(cc, item.expr, args),
        memberName: item.member,
        genericArgs: item.generics.map((g) => {
          if (g.variant === "LiteralExpr") {
            return collectExpr(cc, g, args);
          }

          if (g.variant === "TypeValueExpr") {
            return Collect.makeExpr(cc, {
              variant: Collect.ENode.TypeLiteralExpr,
              sourceloc: g.sourceloc,
              datatype: collectExpr(cc, g.datatype, args),
            })[1];
          }

          return Collect.makeExpr(cc, {
            variant: Collect.ENode.TypeLiteralExpr,
            sourceloc: item.sourceloc,
            datatype: collectExpr(cc, g, args),
          })[1];
        }),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "OptionalChainingExprMemberAccess":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.OptionalChainingMemberAccessExpr,
        expr: collectExpr(cc, item.expr, args),
        memberName: item.member,
        genericArgs: item.generics.map((g) => {
          if (g.variant === "LiteralExpr") {
            return collectExpr(cc, g, args);
          }

          if (g.variant === "TypeValueExpr") {
            return Collect.makeExpr(cc, {
              variant: Collect.ENode.TypeLiteralExpr,
              sourceloc: g.sourceloc,
              datatype: collectExpr(cc, g.datatype, args),
            })[1];
          }

          return Collect.makeExpr(cc, {
            variant: Collect.ENode.TypeLiteralExpr,
            sourceloc: item.sourceloc,
            datatype: collectExpr(cc, g, args),
          })[1];
        }),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ExprComptimeMemberAccess":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ComptimeMemberAccessExpr,
        expr: collectExpr(cc, item.expr, args),
        memberExpr: collectExpr(cc, item.memberExpr, args),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ExprIsTypeExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ExprIsTypeExpr,
        expr: collectExpr(cc, item.expr, args),
        comparisonType: collectExpr(cc, item.comparisonType, args),
        inverted: item.inverted,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ExplicitCastExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ExplicitCastExpr,
        expr: collectExpr(cc, item.expr, args),
        targetType: collectExpr(cc, item.castedTo, args),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ExprAssignmentExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ExprAssignmentExpr,
        expr: collectExpr(cc, item.target, args),
        value: collectExpr(cc, item.value, args),
        operation: item.operation,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "SpreadExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.SpreadExpr,
        expr: collectExpr(cc, item.expr, args),
        sourceloc: item.sourceloc,
      })[1];

    case "ExprCallExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ExprCallExpr,
        calledExpr: collectExpr(cc, item.calledExpr, args),
        arguments: item.arguments.map((a) => collectExpr(cc, a, args)),
        allocator: item.allocator
          ? collectExpr(cc, item.allocator, args)
          : null,
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ArraySubscriptExpr":
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.ArraySubscriptExpr,
        expr: collectExpr(cc, item.expr, args),
        indices: item.indices.map((i) => {
          if (i.type === "index") {
            return {
              type: "index",
              value: collectExpr(cc, i.value, args),
            };
          }
          return {
            type: "slice",
            start: i.start ? collectExpr(cc, i.start, args) : null,
            end: i.end ? collectExpr(cc, i.end, args) : null,
          };
        }),
        sourceloc: item.sourceloc,
      })[1];

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "TypeValueExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeLiteralExpr,
        datatype: collectExpr(cc, item.datatype, {
          currentParentScope: args.currentParentScope,
        }),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "TypeOfExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeOfExpr,
        expr: collectExpr(cc, item.expr, args),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "AnonStructType": {
      // A nameless StructTypeDef, so member collection, the field scope,
      // defaults and optionality are all the named-struct code unchanged.
      // Identity is what differs, and that is settled at elaboration: this
      // definition is interned away by structural key, so two `{ x: int }`
      // written in different places become one type.
      //
      // No lexical scope of its own beyond the field scope: an anonymous struct
      // has no methods, no nested types and no generic parameters to hold.
      const [struct, structId] = Collect.makeTypeDef<Collect.StructTypeDef>(
        cc,
        {
          variant: Collect.ENode.StructTypeDef,
          anonymous: true,
          name: "",
          fullyQualifiedName: "",
          generics: [],
          optional: new Set(
            item.members.filter((m) => m.optional).map((m) => m.name)
          ),
          defaultMemberValues: [],
          // The grammar gives an anonymous struct's members no annotations.
          memberAnnotations: [],
          export: false,
          extern: EExternLanguage.None,
          opaque: false,
          plain: false,
          refByDefault: false,
          nocopy: false,
          atomic: false,
          crossthread: EStructCrossthread.None,
          pub: false,
          noemit: false,
          lexicalScope: -1 as Collect.ScopeId,
          fieldScope: -1 as Collect.ScopeId,
          parentScope: args.currentParentScope,
          sourceloc: item.sourceloc,
          originalSourcecode: "",
          collectedTypeDefSymbol: -1 as Collect.SymbolId,
          annotations: [],
        }
      );

      // A TypeDefSymbol is created but deliberately never added to any scope:
      // the struct is anonymous, so nothing may find it by name -- but the
      // member-elaboration path reaches a struct's fields THROUGH its symbol
      // (StructDatatype.originalCollectedSymbol), so one has to exist.
      const structSymbolId = Collect.makeSymbol<Collect.TypeDefSymbol>(cc, {
        variant: Collect.ENode.TypeDefSymbol,
        inScope: args.currentParentScope,
        name: "",
        export: false,
        typeDef: structId,
        sourceloc: item.sourceloc,
      })[1];
      struct.collectedTypeDefSymbol = structSymbolId;

      // The field scope hangs off the scope the type was WRITTEN in, so member
      // types resolve there -- an anonymous struct introduces no scope of its
      // own for names to hide in.
      const lexicalScopeId = Collect.makeScope<Collect.StructLexicalScope>(cc, {
        variant: Collect.ENode.StructLexicalScope,
        owningSymbol: structSymbolId,
        parentScope: args.currentParentScope,
        sourceloc: item.sourceloc,
        symbols: new Set(),
      })[1];
      struct.lexicalScope = lexicalScopeId;
      const fieldScopeId = Collect.makeScope<Collect.StructFieldScope>(cc, {
        variant: Collect.ENode.StructFieldScope,
        owningSymbol: structSymbolId,
        parentScope: lexicalScopeId,
        sourceloc: item.sourceloc,
        symbols: new Set(),
      })[1];
      struct.fieldScope = fieldScopeId;

      for (const m of item.members) {
        if (m.defaultValue) {
          struct.defaultMemberValues.push({
            name: m.name,
            value: collectExpr(cc, m.defaultValue, {
              currentParentScope: fieldScopeId,
            }),
          });
        } else if (m.optional) {
          struct.defaultMemberValues.push({
            name: m.name,
            value: Collect.makeExpr(cc, {
              variant: Collect.ENode.SymbolValueExpr,
              genericArgs: [],
              name: "none",
              sourceloc: m.sourceloc,
            })[1],
          });
        }
        collectSymbol(cc, m, { currentParentScope: fieldScopeId });
      }

      return Collect.makeExpr(cc, {
        variant: Collect.ENode.AnonStructTypeExpr,
        structTypeDef: structId,
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "ConstTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Const,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "MutTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Mut,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "RefTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Ref,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "StackrefTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Stackref,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "AtomicTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Atomic,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "CrossthreadTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TypeModifierExpr,
        type: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        modifier: ETypeModifier.Crossthread,
        sourceloc: item.sourceloc,
      })[1];
    }

    // Parameter collection strips `immediate` into the parameter's flag
    // before the type is collected; reaching it here means it was written
    // somewhere it does not belong.
    case "ImmediateTypeExpr": {
      throw new CompilerError(
        "'immediate' is only allowed on a parameter's type",
        item.sourceloc,
        HazeErrorCode.ImmediateOnlyOnParameters
      );
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "DynamicArrayTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.DynamicArrayTypeDefinitionExpr,
        datatype: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        mutability: EDatatypeMutability.Default,
        sourceloc: item.sourceloc,
      })[1];
    }

    case "StaticArrayTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.StackArrayTypeDefinitionExpr,
        datatype: collectExpr(cc, item.type, {
          currentParentScope: args.currentParentScope,
        }),
        length: collectExpr(cc, item.arraySize, {
          currentParentScope: args.currentParentScope,
        }),
        mutability: EDatatypeMutability.Default,
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "FunctionTypeExpr": {
      const parameters = item.params.map((p) => {
        if (p.kind === "param-pack") {
          throw new CompilerError(
            `Function datatypes cannot have parameter packs`,
            item.sourceloc,
            HazeErrorCode.FunctionDatatypesCannotHaveParameterPacks
          );
        }

        // Grammar-enforced: this is a type-level `(T) => T` annotation, not a
        // closure literal, so every parameter always has an explicit type.
        assert(p.datatype !== null);
        let datatype = p.datatype;
        if (p.optional) {
          datatype = wrapASTTypeInNoneUnion(datatype);
        }
        if (p.defaultValue) {
          throw new CompilerError(
            `Function datatypes cannot define default parameter values`,
            item.sourceloc,
            HazeErrorCode.FunctionDatatypesCannotDefineDefaultParameterValues
          );
        }

        return {
          optional: p.optional,
          type: collectExpr(cc, datatype, args),
        };
      });

      if (item.requires.context) {
        throw new CompilerError(
          `':: context' is only for an 'extern C' function, not a function type: a Haze function type takes the context already`,
          item.sourceloc,
          HazeErrorCode.ContextRequirementOutsideExternCDeclaration
        );
      }
      const requires = {
        final: item.requires.final,
        pure: item.requires.pure,
        noreturn: item.requires.noreturn,
        noreturnIf: item.requires.noreturnIf
          ? {
              expr: collectExpr(cc, item.requires.noreturnIf.expr, args),
              argIndex: null,
              operation: null,
            }
          : null,
      } satisfies Collect.FunctionRequiresBlock;

      return Collect.makeExpr(cc, {
        variant: Collect.ENode.FunctionTypeDefinitionExpr,
        parameters: parameters,
        returnType: collectExpr(cc, item.returnType, args),
        vararg: item.ellipsis,
        requires: requires,
        mutability: item.mutability,
        externLanguage: item.externLanguage ?? EExternLanguage.None,
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "CallableTypeExpr": {
      const parameters = item.params.map((p) => {
        if (p.kind === "param-pack") {
          throw new CompilerError(
            `Function datatypes cannot have parameter packs`,
            item.sourceloc,
            HazeErrorCode.FunctionDatatypesCannotHaveParameterPacks2
          );
        }

        // Grammar-enforced: this is a type-level `(T) => T` annotation, not a
        // closure literal, so every parameter always has an explicit type.
        assert(p.datatype !== null);
        let datatype = p.datatype;
        if (p.optional) {
          datatype = wrapASTTypeInNoneUnion(datatype);
        }
        if (p.defaultValue) {
          throw new CompilerError(
            `Function datatypes cannot define default parameter values`,
            item.sourceloc,
            HazeErrorCode.FunctionDatatypesCannotDefineDefaultParameterValues2
          );
        }

        return {
          optional: p.optional,
          type: collectExpr(cc, datatype, args),
        };
      });

      if (item.requires.context) {
        throw new CompilerError(
          `':: context' is only for an 'extern C' function, not a function type: a Haze function type takes the context already`,
          item.sourceloc,
          HazeErrorCode.ContextRequirementOutsideExternCDeclaration
        );
      }
      const requires = {
        final: item.requires.final,
        pure: item.requires.pure,
        noreturn: item.requires.noreturn,
        noreturnIf: item.requires.noreturnIf
          ? {
              expr: collectExpr(cc, item.requires.noreturnIf.expr, args),
              argIndex: null,
              operation: null,
            }
          : null,
      } satisfies Collect.FunctionRequiresBlock;

      return Collect.makeExpr(cc, {
        variant: Collect.ENode.CallableTypeDefinitionExpr,
        parameters: parameters,
        returnType: collectExpr(cc, item.returnType, args),
        vararg: item.ellipsis,
        requires: requires,
        mutability: item.mutability,
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "TupleTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TupleTypeDefinitionExpr,
        elements: item.elements.map((e) => collectExpr(cc, e, args)),
        sourceloc: item.sourceloc,
      })[1];
    }

    case "TupleLiteralExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TupleLiteralExpr,
        elements: item.elements.map((e) => collectExpr(cc, e, args)),
        sourceloc: item.sourceloc,
      })[1];
    }

    case "BinaryUnionTypeExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.UntaggedUnionTypeDefinitionExpr,
        members: item.types.map((t) => collectExpr(cc, t, args)),
        sourceloc: item.sourceloc,
      })[1];
    }

    case "TaggedUnionTypeExpr": {
      return collectTaggedUnionDefinition(cc, item, args, false);
    }

    case "NodiscardTypeExpr": {
      if (item.type.variant !== "TaggedUnionTypeExpr") {
        throw new CompilerError(
          "nodiscard can only be applied to tagged unions",
          item.sourceloc,
          HazeErrorCode.NodiscardCanOnlyBeAppliedTaggedUnions
        );
      }

      return collectTaggedUnionDefinition(cc, item.type, args, true);
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    case "AttemptExpr": {
      const wrapScope = (
        innerScope: ASTScope,
        varName: string | null
      ): Collect.ScopeId =>
        collectScope(
          cc,
          {
            variant: "Scope",
            unsafe: true,
            statements: [
              ...(varName
                ? [
                    {
                      variant: "VariableDefinitionStatement",
                      name: varName,
                      stackref: false,
                      comptime: false,
                      mutability: EVariableMutability.Let,
                      sourceloc: item.sourceloc,
                      variableContext: EVariableContext.FunctionLocal,
                      datatype: undefined,
                      expr: {
                        variant: "SymbolValueExpr",
                        generics: [],
                        name: "uninitialized",
                        sourceloc: item.sourceloc,
                      },
                    } as ASTVariableDefinitionStatement,
                  ]
                : []),
              {
                // No semicolon: this wrapper exists only to give the handler
                // variable a scope, so the inner block's value has to pass
                // straight through it as the handler's own value.
                variant: "ExprStatement",
                expr: {
                  variant: "BlockScopeExpr",
                  scope: innerScope,
                  sourceloc: item.sourceloc,
                },
                semicolon: false,
                sourceloc: item.sourceloc,
              },
            ],
            sourceloc: item.sourceloc,
          },
          { currentParentScope: args.currentParentScope }
        );

      return Collect.makeExpr(cc, {
        variant: Collect.ENode.AttemptExpr,
        attemptScope: collectScope(cc, item.attemptScope, args),
        elseScope: item.elseScope
          ? wrapScope(item.elseScope, placeholderOrNull(item.elseVar))
          : null,
        elseVar: placeholderOrNull(item.elseVar),
        recoverScope: item.recoverScope
          ? wrapScope(item.recoverScope, placeholderOrNull(item.recoverVar))
          : null,
        recoverVar: placeholderOrNull(item.recoverVar),
        sourceloc: item.sourceloc,
      })[1];
    }

    case "TernaryExpr": {
      return Collect.makeExpr(cc, {
        variant: Collect.ENode.TernaryExpr,
        condition: collectExpr(cc, item.condition, {
          currentParentScope: args.currentParentScope,
        }),
        thenExpr: collectExpr(cc, item.thenExpr, {
          currentParentScope: args.currentParentScope,
        }),
        else: collectExpr(cc, item.else, {
          currentParentScope: args.currentParentScope,
        }),
        sourceloc: item.sourceloc,
      })[1];
    }

    // =================================================================================================================
    // =================================================================================================================
    // =================================================================================================================

    default:
      assert(false, "All cases handled " + (item as ASTExpr).variant);
  }
}

export function CollectImmediate(
  cc: CollectionContext,
  ast: ASTRoot,
  parentScope: Collect.ScopeId
) {
  const parent = cc.scopeNodes.get(parentScope);
  for (const decl of ast) {
    if (
      decl.variant === "CInjectDirective" ||
      decl.variant === "ModuleImport" ||
      decl.variant === "GlobalVariableDefinition" ||
      decl.variant === "AliasDef" ||
      decl.variant === "SymbolImport"
    ) {
      collectGlobalDirective(cc, decl, {
        currentParentScope: parentScope,
      });
    } else {
      const symbolId = collectSymbol(cc, decl, {
        currentParentScope: parentScope,
      });
      // Through the duplicate check, so a declaration colliding with a name an
      // `import`/`from ... import` already bound in this file is reported
      // rather than silently shadowing (or being shadowed by) it.
      addSymbolToScope(cc, parentScope, symbolId);
    }
  }
}

export function CollectFile(
  cc: CollectionContext,
  ast: ASTRoot,
  parentScope: Collect.ScopeId,
  filepath: string,
  moduleName: string,
  moduleVersion: string,
  moduleId: string,
  wrapInModuleNamespace: ECollectionMode
) {
  const parent = cc.scopeNodes.get(parentScope);
  assert(
    parent.variant === Collect.ENode.UnitScope ||
      parent.variant === Collect.ENode.ModuleScope
  );

  if (wrapInModuleNamespace === ECollectionMode.ImportUnderRootDirectly) {
    // Mode 1: Import directly in root - no wrapping, place symbols directly in parent scope
    CollectImmediate(cc, ast, parentScope);
  } else if (
    wrapInModuleNamespace === ECollectionMode.WrapIntoModuleNamespace
  ) {
    // Mode 2: Wrap in module namespace
    // Structure: Module > Unit (parentScope) > File > Namespace (shared via NamespaceSharedInstance) > symbols

    // Create file scope under the unit
    const [fileScope, fileScopeId] = Collect.makeScope<Collect.FileScope>(cc, {
      variant: Collect.ENode.FileScope,
      filepath: filepath,
      parentScope: parentScope,
      symbols: new Set(),
    });
    parent.scopes.add(fileScopeId);

    // Separate directives (imports, C inject) from regular declarations
    const namespacedDeclarations: ASTSymbolDefinition[] = [];
    for (const decl of ast) {
      if (
        decl.variant === "CInjectDirective" ||
        decl.variant === "ModuleImport" ||
        decl.variant === "SymbolImport"
      ) {
        // Place directives in file scope
        collectGlobalDirective(cc, decl, {
          currentParentScope: fileScopeId,
        });
      } else {
        // Regular declarations go into the namespace
        namespacedDeclarations.push(decl);
      }
    }

    // Create or reuse the module namespace (e.g., Foo_v1_0_0)
    // The namespace is shared across all files in the same unit via NamespaceSharedInstance
    if (namespacedDeclarations.length > 0) {
      const globalNamespaceSymId = collectTypeDef(
        cc,
        {
          variant: "NamespaceDefinition",
          declarations: namespacedDeclarations,
          export: true,
          name: getModuleGlobalNamespaceName(
            moduleName,
            moduleVersion,
            moduleId
          ),
          sourceloc: null,
        },
        {
          currentParentScope: fileScopeId,
        }
      );
      // Mark this namespace as the module root namespace with semantic version info
      const globalNsSym = cc.symbolNodes.get(globalNamespaceSymId);
      assert(globalNsSym.variant === Collect.ENode.TypeDefSymbol);
      const globalNsTd = cc.typeDefNodes.get(globalNsSym.typeDef);
      assert(globalNsTd.variant === Collect.ENode.NamespaceTypeDef);
      globalNsTd.isModuleNamespace = true;
      globalNsTd.moduleName = moduleName;
      globalNsTd.moduleId = moduleId;
      globalNsTd.moduleVersion = moduleVersion;
      fileScope.symbols.add(globalNamespaceSymId);

      // Also register in the ModuleScope so that synthetic functions injected
      // at module-root level (e.g. for array push) can resolve cross-module
      // type names such as test_v0_1_0.Page from any scope.
      const unitScopeNode = cc.scopeNodes.get(parentScope);
      assert(unitScopeNode.variant === Collect.ENode.UnitScope);
      const moduleScopeNode = cc.scopeNodes.get(unitScopeNode.parentScope);
      if (moduleScopeNode.variant === Collect.ENode.ModuleScope) {
        moduleScopeNode.symbols.add(globalNamespaceSymId);
      }
    }
  } else {
    assert(false, "Unknown collection mode");
  }
}

export function printCollectedDatatype(
  cc: CollectionContext,
  typeId: Collect.ExprId | null
): string {
  if (typeId === null) {
    return "?";
  }
  const type = cc.exprNodes.get(typeId);
  switch (type.variant) {
    // case Collect.ENode.NamedDatatype: {
    //   let str = "";
    //   let n: Collect.NamedDatatype | null = type;
    //   while (n) {
    //     if (str !== "") {
    //       str += ".";
    //     }
    //     str += n.name;
    //     if (n.genericArgs.length > 0) {
    //       str += "<" + n.genericArgs.map((g) => printCollectedExpr(cc, g)).join(", ") + ">";
    //     }
    //     n =
    //       (n.innerNested && (cc.typeUseNodes.get(n.innerNested) as Collect.NamedDatatype)) || null;
    //     assert(n === null || n.variant === Collect.ENode.NamedDatatype);
    //   }

    //   let s = "";
    //   if (type.inline) {
    //     s += "inline ";
    //   }
    //   if (type.mutability === EDatatypeMutability.Const) {
    //     s += "const ";
    //   }
    //   if (type.mutability === EDatatypeMutability.Mut) {
    //     s += "mut ";
    //   }
    //   return s + str;
    // }

    case Collect.ENode.StackArrayTypeDefinitionExpr: {
      // type.length is a general expression (may reference a generic
      // parameter), not a literal, so there's nothing more specific than its
      // expr id to print here without a full expr-printer.
      return `[<expr ${type.length}>]${printCollectedDatatype(cc, type.datatype)}`;
    }

    case Collect.ENode.DynamicArrayTypeDefinitionExpr: {
      return `[]${printCollectedDatatype(cc, type.datatype)}`;
    }

    case Collect.ENode.UntaggedUnionTypeDefinitionExpr: {
      return (
        "(" +
        type.members.map((m) => printCollectedDatatype(cc, m)).join(" | ") +
        ")"
      );
    }

    case Collect.ENode.TupleTypeDefinitionExpr: {
      const elements = type.elements.map((e) => printCollectedDatatype(cc, e));
      return elements.length === 1
        ? `(${elements[0]},)`
        : `(${elements.join(", ")})`;
    }

    case Collect.ENode.TaggedUnionTypeDefinitionExpr: {
      return (
        `${type.nodiscard ? "nodiscard " : ""}union {` +
        type.members
          .map((m) => `${m.tag}: ${printCollectedDatatype(cc, m.type)}`)
          .join(", ") +
        "}"
      );
    }

    case Collect.ENode.FunctionTypeDefinitionExpr: {
      const signature = `(${type.parameters
        .map(
          (p, i) =>
            `param${i}${p.optional ? "?" : ""}: ${printCollectedDatatype(cc, p.type)}`
        )
        .join(", ")}${type.vararg ? ", ..." : ""}) -> ${printCollectedDatatype(
        cc,
        type.returnType
      )}`;
      if (type.externLanguage === EExternLanguage.Extern_C) {
        // The marker is part of the type: without it the consumer re-parses a
        // Haze function type, which C cannot call. Parenthesized, so it reads
        // the same inside a union or after `[]`.
        return `(extern C ${signature})`;
      }
      return signature;
    }

    case Collect.ENode.CallableTypeDefinitionExpr: {
      const requireFragments: string[] = [];
      if (type.requires.final) {
        requireFragments.push("final");
      }
      if (type.requires.noreturn) {
        requireFragments.push("noreturn");
      }
      if (type.requires.noreturnIf) {
        requireFragments.push(`noreturn_if(${type.requires.noreturnIf.expr})`);
      }
      if (type.requires.pure) {
        requireFragments.push("pure");
      }

      const requires =
        requireFragments.length > 0 ? ":: " + requireFragments.join(", ") : "";

      return `((${type.parameters.map((p, i) => {
        if (p.optional) {
          return `arg_${i}?: ${printCollectedDatatype(cc, p.type)}`;
        }
        return `arg_${i}: ${printCollectedDatatype(cc, p.type)}`;
      })}${type.vararg ? ", ..." : ""}) => ${printCollectedDatatype(cc, type.returnType)}${requires})`;
    }

    case Collect.ENode.AnonStructTypeExpr: {
      // Printed back out as the source that produced it, because the consumer
      // RE-PARSES this text. That works precisely because §3.2 made the shape
      // writable syntax: an anonymous struct's exported form is just the type
      // the programmer wrote, and re-parsing it in the consumer produces the
      // same shape, which interns to the same type (§3.5).
      const struct = cc.typeDefNodes.get(type.structTypeDef);
      assert(struct.variant === Collect.ENode.StructTypeDef);
      const fieldScope = cc.scopeNodes.get(struct.fieldScope);
      assert(fieldScope.variant === Collect.ENode.StructFieldScope);

      const defaults = new Map(
        struct.defaultMemberValues.map((d) => [d.name, d.value])
      );
      const members: string[] = [];
      for (const symbolId of fieldScope.symbols) {
        const member = cc.symbolNodes.get(symbolId);
        if (member.variant !== Collect.ENode.VariableSymbol || !member.type) {
          continue;
        }
        // An optional member's type already carries the `| none` the collector
        // added, so re-emitting `?` too would double it.
        const written = printCollectedDatatype(cc, member.type);
        const def = defaults.get(member.name);
        // A defaulted member's default is printed as well: two shapes with the
        // same members but different defaults are DIFFERENT types (§3.3), so
        // dropping it here would silently merge them across the boundary.
        members.push(
          `${member.name}: ${written}${
            def === undefined ? "" : ` = ${printCollectedExpr(cc, def)}`
          }`
        );
      }
      return members.length === 0 ? "{ }" : `{ ${members.join(", ")} }`;
    }

    case Collect.ENode.SymbolValueExpr:
    case Collect.ENode.TypeModifierExpr:
    case Collect.ENode.BinaryExpr:
    case Collect.ENode.MemberAccessExpr: {
      return printCollectedExpr(cc, typeId);
    }

    default:
      assert(false, (type as any).variant.toString());
  }
}

/** A collected literal as source text; see the LiteralExpr case below. */
function printCollectedLiteralValue(value: LiteralValue): string {
  switch (value.type) {
    case EPrimitive.str:
    case EPrimitive.cstr:
    case EPrimitive.ccstr:
      return JSON.stringify(value.value);
    case EPrimitive.bool:
      return value.value ? "true" : "false";
    case EPrimitive.null:
      return "null";
    case EPrimitive.none:
      return "none";
    case EPrimitive.Regex:
      return `r"${value.pattern}"${[...value.flags].join("")}`;
    default:
      break;
  }
  if (value.type === "enum") {
    // Unreachable from collected source, but a wrong answer here would be a
    // silently mis-exported default rather than a visible failure.
    throw new InternalError(
      "an enum literal cannot appear in a collected expression"
    );
  }
  // Every remaining primitive is numeric, and a bare number re-parses as
  // whatever the member's declared type says.
  return `${value.value}`;
}

export const printCollectedExpr = (
  cc: CollectionContext,
  exprId: Collect.ExprId
): string => {
  const expr = cc.exprNodes.get(exprId);
  switch (expr.variant) {
    case Collect.ENode.ParenthesisExpr: {
      return `(${printCollectedExpr(cc, expr.expr)})`;
    }

    case Collect.ENode.TupleLiteralExpr: {
      const elements = expr.elements.map((e) => printCollectedExpr(cc, e));
      return elements.length === 1
        ? `(${elements[0]},)`
        : `(${elements.join(", ")})`;
    }

    case Collect.ENode.BlockScopeExpr: {
      printCollectedScope(cc, expr.scope, 0);
      return `Scope: [${expr.scope}]`;
    }

    case Collect.ENode.LiteralExpr: {
      // Used to be the literal string "literal", which was harmless while
      // nothing re-parsed the output. An anonymous struct's DEFAULT is part of
      // its identity -- two shapes with the same members and different defaults
      // are different types (§3.3) -- so an exported shape has to carry its
      // defaults as real source, and `verbose: bool = literal` does not parse.
      //
      // Semantic.serializeLiteralValue needs an elaborated context this side
      // does not have; it is not needed either, because a literal at collection
      // time is always a primitive. Enum members are member accesses here, not
      // literals, and only become literal values after elaboration.
      return printCollectedLiteralValue(expr.literal);
    }

    case Collect.ENode.FStringExpr: {
      return `f"${expr.fragments
        .map((f) => {
          if (f.type === "expr") {
            return "{" + printCollectedExpr(cc, f.value) + "}";
          }
          return f.value;
        })
        .join(
          ""
        )}"${expr.allocator ? "with " + printCollectedExpr(cc, expr.allocator) : ""}`;
    }

    case Collect.ENode.BinaryExpr: {
      return `(${printCollectedExpr(cc, expr.left)} ${BinaryOperationToString(
        expr.operation
      )} ${printCollectedExpr(cc, expr.right)})`;
    }

    case Collect.ENode.UnaryExpr: {
      return `(${UnaryOperationToString(expr.operation)} ${printCollectedExpr(cc, expr.expr)})`;
    }

    case Collect.ENode.SpreadExpr: {
      return `...${printCollectedExpr(cc, expr.expr)}`;
    }

    case Collect.ENode.ExprCallExpr: {
      return `${printCollectedExpr(cc, expr.calledExpr)}(${expr.arguments
        .map((a) => printCollectedExpr(cc, a))
        .join(", ")})`;
    }

    case Collect.ENode.SymbolValueExpr: {
      let str = expr.name;
      if (expr.genericArgs.length > 0) {
        str +=
          "<" +
          expr.genericArgs.map((g) => printCollectedExpr(cc, g)).join(", ") +
          ">";
      }
      return str;
    }

    case Collect.ENode.AggregateLiteralExpr: {
      let type = "";
      if (expr.structType) {
        type = printCollectedDatatype(cc, expr.structType);
      }
      return (
        `${type}{` +
        expr.elements
          .map((a) => {
            if (a.key) {
              return `${a.key}: ${printCollectedExpr(cc, a.value)}`;
            }
            return `${printCollectedExpr(cc, a.value)}`;
          })
          .join(", ") +
        "}"
      );
    }

    case Collect.ENode.ExplicitCastExpr: {
      return `${printCollectedExpr(cc, expr.expr)} as ${printCollectedDatatype(
        cc,
        expr.targetType
      )}`;
    }

    case Collect.ENode.MemberAccessExpr: {
      let str = `${printCollectedExpr(cc, expr.expr)}.${expr.memberName}`;
      if (expr.genericArgs.length > 0) {
        str +=
          "<" +
          expr.genericArgs.map((g) => printCollectedExpr(cc, g)).join(", ") +
          ">";
      }
      return str;
    }

    case Collect.ENode.ComptimeMemberAccessExpr: {
      return `${printCollectedExpr(cc, expr.expr)}.[${printCollectedExpr(cc, expr.memberExpr)}]`;
    }

    case Collect.ENode.ExprAssignmentExpr: {
      return `${printCollectedExpr(cc, expr.expr)} ${AssignmentOperationToString(
        expr.operation
      )} ${printCollectedExpr(cc, expr.value)}`;
    }

    case Collect.ENode.ArraySubscriptExpr: {
      const indices: string[] = [];
      for (const index of expr.indices) {
        if (index.type === "index") {
          indices.push(printCollectedExpr(cc, index.value));
        } else if (index.start && index.end) {
          indices.push(
            printCollectedExpr(cc, index.start) +
              ":" +
              printCollectedExpr(cc, index.end)
          );
        } else if (index.start) {
          indices.push(printCollectedExpr(cc, index.start) + ":");
        } else if (index.end) {
          indices.push(":" + printCollectedExpr(cc, index.end));
        } else {
          assert(false);
        }
      }
      return `${printCollectedExpr(cc, expr.expr)}[${indices.join(", ")}]`;
    }

    case Collect.ENode.TypeLiteralExpr: {
      return `${printCollectedDatatype(cc, expr.datatype)}`;
    }

    case Collect.ENode.TypeModifierExpr: {
      if (expr.modifier === ETypeModifier.Const) {
        return `const ${printCollectedDatatype(cc, expr.type)}`;
      } else if (expr.modifier === ETypeModifier.Mut) {
        return `mut ${printCollectedDatatype(cc, expr.type)}`;
      } else if (expr.modifier === ETypeModifier.Ref) {
        return `ref ${printCollectedDatatype(cc, expr.type)}`;
      } else if (expr.modifier === ETypeModifier.Stackref) {
        return `stackref ${printCollectedDatatype(cc, expr.type)}`;
      } else if (expr.modifier === ETypeModifier.Atomic) {
        return `atomic ${printCollectedDatatype(cc, expr.type)}`;
      } else if (expr.modifier === ETypeModifier.Crossthread) {
        return `crossthread ${printCollectedDatatype(cc, expr.type)}`;
      }
      assert(false);
      throw new Error();
    }

    case Collect.ENode.ErrorPropagationExpr: {
      return `${printCollectedExpr(cc, expr.expr)}?!`;
    }

    case Collect.ENode.TypeOfExpr: {
      return `typeof(${printCollectedDatatype(cc, expr.expr)})`;
    }

    case Collect.ENode.DynamicArrayTypeDefinitionExpr:
    case Collect.ENode.UntaggedUnionTypeDefinitionExpr:
    case Collect.ENode.TupleTypeDefinitionExpr:
    case Collect.ENode.CallableTypeDefinitionExpr:
    case Collect.ENode.FunctionTypeDefinitionExpr:
    case Collect.ENode.TaggedUnionTypeDefinitionExpr: {
      return printCollectedDatatype(cc, exprId);
    }

    default:
      assert(false, (expr as any).variant.toString());
  }
};

export const printCollectedScope = (
  cc: CollectionContext,
  scopeId: Collect.ScopeId,
  indent: number
) => {
  const scope = cc.scopeNodes.get(scopeId);
  const print = (str: string, _indent = 0) => {
    console.info(`Scope[${scopeId}]` + " ".repeat(indent + _indent) + str);
  };

  switch (scope.variant) {
    case Collect.ENode.ModuleScope:
      print(`ModuleScope id=${scopeId}`);
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      break;

    case Collect.ENode.UnitScope:
      print(`- UnitScope id=${scopeId}`);
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      break;

    case Collect.ENode.FileScope:
      print(`- FileScope id=${scopeId} ${scope.filepath}`);
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 4);
      }
      break;

    case Collect.ENode.StructLexicalScope: {
      print("{");
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      print("}");
      break;
    }

    case Collect.ENode.FunctionScope: {
      print("{");
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      printCollectedScope(cc, scope.blockScope, indent + 2);
      print("}");
      break;
    }

    case Collect.ENode.NamespaceScope: {
      print("{");
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      print("}");
      break;
    }

    case Collect.ENode.BlockScope: {
      print("Block {");
      for (const id of scope.symbols) {
        printCollectedSymbol(cc, id, indent + 2);
      }
      for (const id of scope.statements) {
        printCollectedStatement(cc, id, indent + 2);
      }
      print("}");
      break;
    }

    default:
      assert(false, (scope as any).variant.toString());
  }
};

export const printCollectedStatement = (
  cc: CollectionContext,
  statementId: Collect.StatementId,
  indent: number
) => {
  const statement = cc.statementNodes.get(statementId);
  const print = (str: string, _indent = 0) => {
    console.info(
      `Statement[${statementId}]` + " ".repeat(indent + _indent) + str
    );
  };

  switch (statement.variant) {
    case Collect.ENode.ExprStatement: {
      print(`${printCollectedExpr(cc, statement.expr)};`);
      break;
    }

    case Collect.ENode.ReturnStatement: {
      if (statement.expr) {
        print(`return ${printCollectedExpr(cc, statement.expr)};`);
      } else {
        print("return;");
      }
      break;
    }

    case Collect.ENode.BreakStatement: {
      print("break;");
      break;
    }

    case Collect.ENode.ContinueStatement: {
      print("continue;");
      break;
    }

    case Collect.ENode.IfStatement: {
      print(
        `If (${statement.condition ? printCollectedExpr(cc, statement.condition) : "TBD"})`
      );
      printCollectedScope(cc, statement.thenBlock, indent + 2);
      for (const elif of statement.elseif) {
        print(
          `ElseIf (${elif.condition ? printCollectedExpr(cc, elif.condition) : "TBD"})`
        );
        printCollectedScope(cc, elif.thenBlock, indent + 2);
      }
      if (statement.elseBlock) {
        print("Else");
        printCollectedScope(cc, statement.elseBlock, indent + 2);
      }
      break;
    }

    case Collect.ENode.WhileStatement: {
      print(
        `while (${statement.condition ? printCollectedExpr(cc, statement.condition) : "TBD"})`
      );
      printCollectedScope(cc, statement.block, indent + 2);
      break;
    }

    case Collect.ENode.VariableDefinitionStatement: {
      if (statement.value) {
        print(
          `var ${statement.variableSymbol} = ${printCollectedExpr(cc, statement.value)};`
        );
      } else {
        print(`var ${statement.variableSymbol};`);
      }
      break;
    }

    case Collect.ENode.InlineCStatement: {
      print(`__c__(${printCollectedExpr(cc, statement.expr)})`);
      break;
    }

    case Collect.ENode.TupleDestructuringStatement: {
      print(
        `destructure ${printCollectedExpr(cc, statement.tuple)} into ${statement.nameCount}`
      );
      break;
    }

    case Collect.ENode.ForStatement: {
      print(`for ${statement.comptime ? "comptime " : ""}(...)`);
      printCollectedScope(cc, statement.body, indent + 2);
      break;
    }

    case Collect.ENode.ForEachStatement: {
      print(
        `for ${statement.comptime ? "comptime " : ""}${
          statement.loopVariable
        } in ${printCollectedExpr(cc, statement.value)}`
      );
      printCollectedScope(cc, statement.body, indent + 2);
      break;
    }

    default:
      assert(false, (statement as any).variant.toString());
  }
};

export const printCollectedSymbol = (
  cc: CollectionContext,
  symbolId: Collect.SymbolId,
  indent: number,
  newline = true
) => {
  const symbol = cc.symbolNodes.get(symbolId);
  const print = (str: string, _indent = 0) => {
    const msg = `Symbol[${symbolId}]` + " ".repeat(indent + _indent) + str;
    if (newline) {
      console.info(msg);
    } else {
      process.stdout.write(msg);
    }
  };

  switch (symbol.variant) {
    case Collect.ENode.VariableSymbol:
      print(
        `- VariableSymbol id=${symbolId} name=${symbol.name} type=${printCollectedDatatype(
          cc,
          symbol.type
        )}`
      );
      break;

    case Collect.ENode.GenericTypeParameterSymbol:
      print(`- Generic ${symbol.name}`);
      break;

    case Collect.ENode.FunctionOverloadGroupSymbol:
      print(`- ${symbol.name}()`);
      for (const id of symbol.overloads) {
        printCollectedSymbol(cc, id, indent + 4);
      }
      break;

    case Collect.ENode.FunctionSymbol: {
      const ftype =
        "(" +
        symbol.parameters
          .map((p) => {
            if (p.kind === "param-pack") {
              return "...";
            } else {
              return `${p.name}: ${printCollectedDatatype(cc, p.type)}`;
            }
          })
          .join(", ") +
        ") -> " +
        printCollectedDatatype(cc, symbol.returnType);
      print(`- ${symbol.comptime ? "comptime " : ""}${ftype}`);
      if (symbol.functionScope) {
        printCollectedScope(cc, symbol.functionScope, indent + 4);
      }
      break;
    }

    case Collect.ENode.TypeDefSymbol: {
      const typedef = cc.typeDefNodes.get(symbol.typeDef);
      switch (typedef.variant) {
        case Collect.ENode.StructTypeDef: {
          print(`- struct ${typedef.name}`);
          printCollectedScope(cc, typedef.lexicalScope, indent + 4);
          break;
        }

        case Collect.ENode.NamespaceTypeDef: {
          print(`- namespace ${typedef.name}`);
          printCollectedScope(cc, typedef.namespaceScope, indent + 4);
          break;
        }

        case Collect.ENode.AliasDef: {
          print(
            `type ${typedef.name} = ${printCollectedDatatype(cc, typedef.target)};`
          );
          break;
        }

        case Collect.ENode.EnumTypeDef: {
          print(`enum ${typedef.name} {`);
          for (const value of typedef.values) {
            if (value.value) {
              print(
                `${value.name} = ${printCollectedExpr(cc, value.value)}`,
                indent + 2
              );
            } else {
              print(`${value.name}`, indent + 2);
            }
          }
          print("}");
          break;
        }

        default:
          assert(false, (typedef as any).variant.toString());
      }
      break;
    }

    case Collect.ENode.CInjectDirective: {
      print(`- __c__(${printCollectedExpr(cc, symbol.expr)})`);
      break;
    }

    // case Collect.ENode.ModuleImport: {
    //   if (symbol.mode === "module") {
    //     print(`import ${symbol.name}${symbol.alias ? " as " + symbol.alias : ""}`);
    //   } else {
    //     print(`import "${symbol.name}"${symbol.alias ? " as " + symbol.alias : ""}`);
    //   }
    //   break;
    // }

    // case Collect.ENode.SymbolImport: {
    //   let symbols: string[] = [];
    //   for (const s of symbol.symbols) {
    //     if (s.alias) {
    //       symbols.push(`${s.symbol} as ${s.alias}`);
    //     } else {
    //       symbols.push(`${s.symbol}`);
    //     }
    //   }
    //   if (symbol.mode === "module") {
    //     print(`from ${symbol.name} import ${symbols.join(", ")}`);
    //   } else {
    //     print(`from "${symbol.name}" import ${symbols.join(", ")}`);
    //   }
    //   break;
    // }

    default:
      assert(false, (symbol as any).variant.toString());
  }
};

export function PrettyPrintCollected(cc: CollectionContext) {
  printCollectedScope(cc, cc.moduleScopeId, 2);
}
