
// ╔═══════════════════════════════════════════════════════════════════════════════╗
// ║                        G R A M M A R   H E A D E R                            ║
// ╚═══════════════════════════════════════════════════════════════════════════════╝

parser grammar HazeParser;
options { tokenVocab=HazeLexer; }

// ╔═══════════════════════════════════════════════════════════════════════════════╗
// ║                           P A R S E R   R U L E S                             ║
// ╚═══════════════════════════════════════════════════════════════════════════════╝

prog: topLevelDeclarations EOF;
topLevelDeclarations
    : (importStatements | globalDeclaration)*
    ;

// Imports

importStatements
    : IMPORT (module=id | path=STRING_LITERAL) (AS alias=id)? SEMI?                         #ImportStatement
    | FROM (module=id | path=STRING_LITERAL) IMPORT importAs (COMMA importAs)* SEMI?        #FromImportStatement
    ;

importAs
    : symbol=id (AS alias=id)?
    ;

// Namespaces

sourceLocationPrefixRule
    : SOURCE_LOCATION_DIRECTIVE STRING_LITERAL
    ;

globalDeclarationWithSource
    : sourceLocationPrefixRule LCURLY (importStatements | globalDeclaration)* RCURLY
    ;

globalDeclaration
    : functionDefinition
    | typeDefinition
    | namespaceDefinition
    | moduleNamespaceDefinition
    | globalVariableDef
    | typeDef SEMI
    | globalDeclarationWithSource
    // The cInjectDirective must be here in global and cannot be part of topLevel directly, because
    // MANY declarations start with an optional "export" and it is ambiguous for ANTLR.
    // If "export __c__" is used, it would eagerly commit to globalDeclaration because it matches more tokens,
    // no longer matches cInjectDirective and fails.
    // So ig we have to live with the case that cInject can now live in namespaces
    | cInjectDirective
    ;

namespaceDefinition
    : (export=EXPORT)? NAMESPACE id (DOT id)* LCURLY globalDeclaration* RCURLY
    ;

// A module namespace definition carries the module name, semantic version,
// and 8-character module id (see `R&D/Hot Reload & Module Identity.md`).
// Syntax: module_namespace <name> <version> <id> { ... }
// Example: module_namespace sdl "1.0.0" "AbC12xY9" { ... }
moduleNamespaceDefinition
    : (export=EXPORT)? MODULE_NAMESPACE moduleName=id moduleVersion=STRING_LITERAL moduleId=STRING_LITERAL LCURLY globalDeclaration* RCURLY
    ;

// Directives

cInjectDirective: (export=EXPORT)? INLINEC LB expr RB SEMI?;

// Functions

externLanguage: id;

functionDefinition: (export=EXPORT)? (extern=EXTERN externLang=externLanguage? pub=PUB? noemit=NOEMIT?)? FN comptime=COMPTIME? fnName=memberNameId (LANGLE id (COMMA id)* RANGLE)? LB params RB (COLON typeExpr)? requiresBlock? (DOUBLEARROW)? (funcbody | SEMI?);
lambda: LB lambdaParams RB (COLON typeExpr)? requiresBlock? (DOUBLEARROW | SINGLEARROW) funcbody;
param: id QUESTIONMARK? COLON (typeExpr | ellipsis) (EQUALS expr)?;
params: (param (COMMA param)* (COMMA ellipsis)? COMMA?)? | ellipsis;
// Like param/params, but the type annotation is optional: closure parameters may be
// inferred from context (see Elaborate.ts callableExpr()).
lambdaParam: id QUESTIONMARK? (COLON (typeExpr | ellipsis))? (EQUALS expr)?;
lambdaParams: (lambdaParam (COMMA lambdaParam)* (COMMA ellipsis)? COMMA?)? | ellipsis;
ellipsis: ELLIPSIS;

funcbody: (rawScope | exprAsFuncbody);
rawScope: LCURLY (statement)* RCURLY;
doScope: DO UNSAFE? LCURLY (statement)* RCURLY;
exprAsFuncbody: expr;

// Variables

globalVariableDef
    : (export=EXPORT)? (extern=EXTERN externLang=externLanguage?)? pub=PUB? (TASKLOCAL | GLOBAL)? variableMutabilitySpecifier comptime=COMPTIME? id (((COLON typeExpr)? EQUALS expr) | (COLON typeExpr)) SEMI?        #GlobalVariableDefinition
    ;

typeDef
    : metaAnnotation? (export=EXPORT)? (extern=EXTERN externLang=externLanguage?)? pub=PUB? kw=(TYPE | ALIAS) name=id (LANGLE generic+=id (COMMA generic+=id)* RANGLE)? EQUALS typeExpr        #TypeAliasDirective
    ;

variableMutabilitySpecifier
    : LET                               #VariableLet
    | CONST                             #VariableConst
    ;

// Type Expressions

literal
    : (TRUE | FALSE)                            #BooleanConstant
    | UNIT_INTEGER_LITERAL                      #IntegerUnitLiteral
    | UNIT_FLOAT_LITERAL                        #FloatUnitLiteral
    | INTEGER_LITERAL                           #IntegerLiteral
    | HEX_INTEGER_LITERAL                       #HexIntegerLiteral
    | FLOAT_LITERAL                             #FloatLiteral
    | STRING_LITERAL                            #StringConstant
    | TRIPLE_STRING_LITERAL                     #TripleStringConstant
    | REGEX_LITERAL                             #RegexLiteral
    ;

interpolatedString
    : FSTRING_START (interpolatedStringFragment)* FSTRING_END (WITH allocatorExpr=expr)?            #SingleFString
    | FTRIPLE_STRING_START (interpolatedStringFragment)* FTRIPLE_END (WITH allocatorExpr=expr)?     #TripleFString
    ;

interpolatedStringFragment: FSTRING_GRAPHEME | interpolatedStringExpression;
interpolatedStringExpression: LCURLY expr RCURLY;

metaAnnotationItem
    : RAW_ID (DOT RAW_ID)* (EQUALS literal)?
    ;

metaAnnotation
    : LBRACKET LBRACKET metaAnnotationItem (COMMA metaAnnotationItem)* COMMA? RBRACKET RBRACKET
    ;

typeExprPrimary
    : nameExpr
    | literal // Literal types such as 5, true or "Foo"
    | TYPEOF LB expr RB
    | LB typeExpr RB
    | tupleType
    | anonStructType
    ;

// A tuple type (docs/tuples.md): `()` is the empty tuple, `(T,)` has one
// element, `(A, B)` two. `(T)` without a comma is only parentheses (the
// alternative above). Its own rule, so that no accessor of typeExprPrimary
// turns into a list.
tupleType
    : LB RB
    | LB typeExpr COMMA (typeExpr (COMMA typeExpr)* COMMA?)? RB
    ;

// A structurally-typed struct written inline: `{ x: real, y: real }`.
// Value only -- `ref { ... }` is deliberately not expressible, because an
// anonymous struct has no identity to hang a reference on. Commas and
// semicolons are both accepted as separators, in named struct bodies too.
// A member may omit its type when a default gives it one (`test = true`).
anonStructType
    : LCURLY (anonStructMember (memberSeparator anonStructMember)* memberSeparator?)? RCURLY
    ;

memberSeparator
    : COMMA
    | SEMI
    ;

anonStructMember
    : name=memberNameId QUESTIONMARK? COLON typeExpr (EQUALS expr)?
    | name=memberNameId EQUALS expr
    ;

typeArgList
    : typeExpr (COMMA typeExpr)*
    ;

typeExprPostfix
    // | LBRACKET typeExpr RBRACKET // Type Subscripting not supported yet
    : DOT LBRACKET typeExpr RBRACKET
    | (DOT | QUESTIONDOT) nameSegment
    ;

typeExprSimple
    : typeExprPrimary typeExprPostfix*
    ;

typeExprModified
    : REF typeExprModified
    | STACKREF typeExprModified
    // `immediate (x: T) => R` on a parameter: the callee promises to invoke
    // the callable synchronously inside the call and never retain it. Only
    // valid on parameter types; SymbolCollection strips it into a flag.
    | IMMEDIATE typeExprModified
    // `atomic int` (a struct field's or a global's type), `atomic []T`, and
    // `crossthread (x: T) => R` (docs/async-decisions.md S5-4, S5-6, S5-9).
    // What they apply to is checked when the type is resolved.
    | ATOMIC typeExprModified
    | CROSSTHREAD typeExprModified
    | MUT typeExprModified
    | CONST typeExprModified
    // The array size is a general expression (a literal, a generic
    // parameter like `N`, or a comptime-constant expression like `N + 1`),
    // not just a literal token: it gets CTFE-evaluated down to a concrete
    // integer during elaboration, once any generics it references are bound.
    | LBRACKET n=expr RBRACKET typeExprModified
    | LBRACKET RBRACKET typeExprModified
    // The return type takes a union, as in TypeScript: `() => A | B` returns
    // `A | B`; a union with a function in it wraps it, `(() => A) | B`.
    | LB params RB (DOUBLEARROW | SINGLEARROW) typeExpr requiresBlock?
    // `extern C (params) -> R`: a function type without a context, the only
    // kind C can call. Only `C` and only `->` are valid; the language and the
    // arrow are left open here so the AST builder can name the mistake.
    | EXTERN externLang=externLanguage? LB params RB (DOUBLEARROW | SINGLEARROW) typeExpr requiresBlock?
    | typeExprSimple
    ;

typeExprUnion
    : typeExprModified (SINGLEOR typeExprModified)*
    ;

typeExpr
    : typeExprUnion
    | NODISCARD? UNION LCURLY (memberNameId COLON typeExprUnion COMMA)+ (memberNameId COLON typeExprUnion COMMA?) RCURLY
    ;

genericLiteral
    : typeExpr
    ;

structContentWithSourceloc
    : sourceLocationPrefixRule LCURLY structContent* RCURLY
    ;

structContent
    : structContentWithSourceloc                                                                            #StructContentWithSourcelocAlt
    | metaAnnotation? priv=PRIVATE? unsafeField=UNSAFE? variableMutabilitySpecifier? (id | TYPE) QUESTIONMARK? COLON typeExpr (EQUALS expr)? memberSeparator?          #StructMember
    | metaAnnotation? priv=PRIVATE? unsafeField=UNSAFE? variableMutabilitySpecifier? (id | TYPE) EQUALS expr memberSeparator?                                          #StructMemberInferred
    | priv=PRIVATE? static=STATIC? methodModifier* FN comptime=COMPTIME? name=(RAW_ID | TYPE | OPERATORASSIGN | OPERATORREBIND | OPERATORPLUS | OPERATORMINUS | OPERATORMUL | OPERATORDIV | OPERATORMOD | OPERATORSUBSCRIPT | OPERATORAS | OPERATOREQ | OPERATORNEQ | OPERATORLT | OPERATORGT | OPERATORLTE | OPERATORGTE) (LANGLE generic+=id (COMMA generic+=id)* RANGLE)? LB params RB (COLON typeExpr)? requiresBlock? (funcbody | SEMI?)    #StructMethod
    | structDefinition                                                                                      #NestedStructDefinition
    | enumDefinition                                                                                      #NestedStructDefinition
    ;

enumContent
    : id (EQUALS expr)?
    ;

enumDefinition
    : (export=EXPORT)? (extern=EXTERN externLang=externLanguage)? pub=PUB? noemit=NOEMIT? ENUM BITFLAG? UNSCOPED? id requiresBlock? LCURLY (((content+=enumContent COMMA)+ (content+=enumContent COMMA?)?) | (content+=enumContent COMMA?))? RCURLY (SEMI)?
    ;

// Receiver-class / mutability modifiers on a method, in any order: `mut fn`,
// `stackref fn`, `mut ref fn`, ...
methodModifier
    : MUT
    | CONST
    | REF
    | STACKREF
    ;

// Struct definition modifiers, in any order.
structModifier
    : OPAQUE
    | PLAIN
    | REF
    | NOCOPY
    | ATOMIC
    | CROSSTHREAD
    | UNSAFE CROSSTHREAD
    ;

structDefinition
    : metaAnnotation? (export=EXPORT)? (extern=EXTERN externLang=externLanguage)? pub=PUB? noemit=NOEMIT? structModifier* STRUCT id (LANGLE id (COMMA id)* RANGLE)? requiresBlock? LCURLY (content+=structContent)* RCURLY (SEMI)?
    ;

typeDefinition
    : structDefinition
    | enumDefinition
    ;

// Expressions

nameSegment
    : (id | TYPE) genericArgs?
    ;

nameExpr
    : nameSegment (DOT nameSegment)*
    ;

primaryExpr
    // `lambda` must be tried before the bare `LB expr RB` parenthesis alternative:
    // since closure parameter types are now optional, a single untyped parameter
    // like `(x)` is a token-for-token prefix of both a parenthesized identifier
    // expression and a one-parameter lambda, and only the arrow after the closing
    // `)` disambiguates them. ANTLR resolves genuine alternative ties by picking
    // whichever is listed first, so `lambda` has to come first here.
    : lambda
    | LB expr RB
    | tupleExpr
    | doScope
    | TYPE typeExpr
    | TYPEOF LB expr RB
    | literal
    | interpolatedString
    | arrayExpr
    | braceExpr
    | nameExpr
    ;

// A tuple value (docs/tuples.md), the same shapes as `tupleType`. A lambda's
// parameter list and a call's argument list keep their meaning: `lambda` is
// tried first, and arguments are parsed by `argList`, never by this rule.
tupleExpr
    : LB RB
    | LB expr COMMA (expr (COMMA expr)* COMMA?)? RB
    ;

subscriptExpr
    : expr
    | start=expr? COLON end=expr?
    ;

requiresPart
    : NORETURN
    | NORETURNIF LB expr RB
    | FINAL
    | PURE
    // `context`: an `extern C` function that takes the context first (C401),
    // not a keyword elsewhere; the AST builder rejects any other name.
    | contextFlag=RAW_ID
    | LB requiresPart RB
    ;

requiresBlock
    : DOUBLECOLON requiresPart (COMMA requiresPart)*
    ;

aggregateLiteralElement
    : (key=memberNameId COLON)? value=expr
    // `...bar` inside a brace literal spreads a STRUCT's members. Same token
    // and same node as the argument-list spread, two contexts the semantic
    // layer keeps apart: only a parameter pack may be spread into an argument
    // list, only a struct into a brace literal, and neither position ever
    // accepts the other's operand (§6.4).
    | spreadExpr
    ;

genericArgs
    : LANGLE genericLiteral (COMMA genericLiteral)* RANGLE
    ;

withAllocator
    : WITH expr
    ;

postfixExpr
    : primaryExpr postfix*
    ;

prefixExpr
    : preUnaryOp prefixExpr
    | postfixExpr
    ;


preUnaryOp
    : MINUSMINUS
    | PLUSPLUS
    | PLUS
    | MINUS
    | NOT
    ;

indexList
    : subscriptExpr (COMMA subscriptExpr)* COMMA?
    ;

// `...expr` spreads a compile-time parameter pack into the argument list:
// `f(a, ...pack, b)` becomes `f(a, pack[0], pack[1], ..., b)`. The node is a
// general SpreadExpr so that object/array spreading can reuse it later; the
// semantic layer decides where it is allowed.
spreadExpr
    : ELLIPSIS expr
    ;

argExpr
    : spreadExpr
    | expr
    ;

argList
    : argExpr (COMMA argExpr)* COMMA?
    ;

aggregateBody
    : aggregateLiteralElement?
      (COMMA aggregateLiteralElement)*
      COMMA?
    ;

arrayExpr
    : LBRACKET aggregateBody RBRACKET withAllocator?
    ;

// `ref Foo { ... }` is a struct literal whose type is `ref Foo`: it allocates
// (R&D/Storage Classes and References.md §6.1).
braceExpr
    : ref=REF? nameExpr? LCURLY aggregateBody RCURLY withAllocator?
    ;

postfix
    : PLUSPLUS
    | MINUSMINUS
    | LB argList? RB withAllocator?
    | LBRACKET indexList RBRACKET
    | DOT LBRACKET expr RBRACKET
    | (DOT | QUESTIONDOT) nameSegment
    | QUESTIONEXCL
    | AS typeExpr
    | IS typeExpr
    | ISNOT typeExpr
    ;

multiplicative
    : prefixExpr ((MUL|DIV|MOD) prefixExpr)*
    ;

additive
    : multiplicative ((PLUS|MINUS) multiplicative)*
    ;

comparison
    : additive ((LANGLE|RANGLE|LEQ|GEQ) additive)*
    ;

equality
    : comparison ((DOUBLEEQUALS|NOTEQUALS) comparison)*
    ;

logical
    : equality ((DOUBLEAND|DOUBLEOR|SINGLEOR) equality)*
    ;

nullish
    : logical (DOUBLEQUESTION logical)*
    ;

attemptBody
    : ELSE id? rawScope
    | RECOVER id? rawScope
    ;

ternary
    : nullish (QUESTIONMARK expr COLON ternary)?
    | ATTEMPT rawScope attemptBody*
    ;

assignment
    : ternary (assignOp assignment)?
    ;

assignOp
    : EQUALS
    | COLONEQUALS
    | PLUSEQ
    | MINUSEQ
    | MULEQ
    | DIVEQ
    | MODEQ
    ;

expr
    : assignment
    ;

// Statements & Conditionals

variableCreation
    : variableMutabilitySpecifier stackref=STACKREF? comptime=COMPTIME? id (((COLON typeExpr)? EQUALS expr) | (COLON typeExpr)) SEMI? #VariableCreationStatementRule
    // `let (a, b) = t;` binds every element of a tuple (docs/tuples.md). The
    // names take the tuple's own shape: one name needs its comma, `(a,)`,
    // since `(a)` would only be parentheses.
    | variableMutabilitySpecifier LB id COMMA (id (COMMA id)* COMMA?)? RB (COLON typeExpr)? EQUALS expr SEMI? #TupleDestructuringStatementRule
    ;

ifStatementConditionImpl
    : ifExpr=expr #IfStatementCondition
    | LET id (COLON typeExpr)? EQUALS letExpr=expr (SEMI guardExpr=expr)? #IfLetStatementCondition
    ;

// Dedicated rule (NOT a labeled alternative): parse-time listeners only
// receive enter events for real rules, and the #source machinery needs its
// enter hook to fire before the inner statements are walked.
statementWithSource
    : sourceLocationPrefixRule LCURLY statement* RCURLY
    ;

statement
    : INLINEC LB expr RB SEMI?                                                      #CInlineStatement
    // #source at statement position: relocates the statements inside. With a
    // line-only spec ("file:line") the contents are mapped line-by-line
    // (offset mode); with a full span ("file:line:col[-endcol][.endline]")
    // every node inside is pinned to that span, as at global scope.
    | statementWithSource                                                           #StatementWithSourceStmt
    | typeDef SEMI                                                                  #TypeAliasStatement
    // These two must come before ExprStatement: `do { ... }` and `attempt { ... }`
    // are also reachable as plain expressions (primaryExpr / ternary), so without
    // a dedicated statement form, using either bare as a statement falls through
    // to the generic expression rule -- where a missing semicolon after the
    // closing '}' derails the parser rather than ending the statement (it can
    // misinterpret the block as an anonymous struct literal and report a
    // confusing, disconnected error far from the real problem). Listing them
    // here, before ExprStatement, keeps the block forms on a rule that ends at
    // the brace.
    //
    // Their SEMI is the same one ExprStatement has, and means the same thing:
    // present, the block's value is discarded; absent, a block sitting last in
    // an emitting scope hands its value out (`do { do { 7 } }` is 7).
    | doScope SEMI?                                                                 #DoStatement
    | ATTEMPT rawScope attemptBody* SEMI?                                          #AttemptStatement
    // The `;` is optional, and its absence is what makes a scope yield a value:
    // an expression statement without one, sitting last in an emitting scope
    // (`do { ... }`, `attempt { ... }`), IS that scope's value; with one, the
    // value is discarded and the scope yields `none`. Elsewhere a missing `;`
    // simply discards the value, exactly as `variableCreation` and the two
    // block-statement forms above already do.
    | expr SEMI?                                                                    #ExprStatement
    | RETURN expr? SEMI                                                             #ReturnStatement
    | RAISE expr? SEMI                                                              #RaiseStatement
    | BREAK SEMI                                                                    #BreakStatement
    | CONTINUE SEMI                                                                 #ContinueStatement
    | variableCreation                                                              #VariableCreationStatement
    | IF ifCondition=ifStatementConditionImpl then=rawScope (ELSE IF elseIfCondition+=ifStatementConditionImpl elseIfThen+=rawScope)* (ELSE elseBlock=rawScope)? #IfStatement
    | IF COMPTIME ifCondition=ifStatementConditionImpl then=rawScope (ELSE IF COMPTIME elseIfCondition+=ifStatementConditionImpl elseIfThen+=rawScope)* (ELSE elseBlock=rawScope)? #ComptimeIfStatement
    | FOR comptime=COMPTIME? id (COMMA id)? IN expr rawScope                        #ForEachStatement
    | FOR comptime=COMPTIME? LB statement? SEMI condition=expr? SEMI incr=expr? RB rawScope #ForStatement
    | WHILE expr rawScope                                                           #WhileStatement
    | WHILE LET id (COLON typeExpr)? EQUALS expr (SEMI expr)? rawScope              #WhileLetStatement
    ;

memberNameId
    : id
    | TYPE
    ;

// `immediate` is contextual: a modifier in type position (typeExprModified
// lists it first), an ordinary identifier everywhere else.
id
    : RAW_ID
    | IMMEDIATE
    ;
