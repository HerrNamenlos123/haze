# Tuples

Language rules for tuples. Status 2026-12-04: implemented as written here, enforced by
`testsuite/src/cases_tuples.hz` and the "tuples, in both parsers" block of
`src/Parser/Parser.test.ts`. Not yet in the Axiom graph, which has no claim about tuples.

Every rule is marked: **[user]** stated by the user on 2026-12-04, **[proposal]** chosen by the
implementer and waiting for the user's confirmation, **[open]** undecided.

## Syntax

- **[user]** `()` is the empty tuple. (The request said "empty union"; read as the empty tuple,
  Rust's unit and Python's `()`. See Q1.)
- **[user]** `(a)` is only parentheses, in expressions and in types.
- **[user]** `(a,)` is a tuple of one element; `(a, b)`, `(a, b, c)` and so on are tuples of
  two or more.
- **[user]** The same forms are types: `()`, `(int,)`, `(int, str)`.
- **[user]** Where parentheses already mean something, that meaning stays: a lambda's parameter
  list `(a, b) => ...`, a call's argument list `f(a, b)`, a function type `(a: int) => R`, the
  `for (...; ...; ...)` header. Inside them a type can be a tuple: `(a: (b, c), d) => {}` is a
  lambda whose first parameter takes a tuple. A tuple passed as an argument needs its own
  parentheses: `f((a, b))`.
- **[proposal]** A trailing comma is allowed in every tuple form with at least one element:
  `(a, b,)` is `(a, b)`.

## Semantics

- **[user]** A tuple is a normal value type: copied on assignment, argument passing and return,
  like a plain struct. It is lowered to a plain C struct with generated member names, one per
  element.
- **[proposal]** The generated names (`_0`, `_1`, ...) exist only in C. Haze code reaches the
  elements only by index: `t._0` is an error.
- **[proposal]** Two tuple types are the same type exactly when they have the same element types
  in the same order (structural, interned by content, like anonymous structs).
- **[proposal]** An element type is anything a member of a plain struct may be, with the same
  checks (no `void`; `ref` and handle types are allowed, as in a props struct).
- **[proposal]** `==` and `!=` compare element by element, as for structs.
- **[user]** A tuple being constructed converts element by element when its type comes from
  where it goes (an annotated variable, a parameter, a return type, an element of a typed
  array): each element takes the ordinary implicit conversion to its element type.
  `fn f(): (int, int) { return (a, b); }` with `a: i32` and `b: u32` is valid, and so is
  `g((a, b))` for `fn g(t: (int, int))`. Without context each element infers on its own, as in
  `let x = 1;`.
- **[user]** A tuple that already exists (a variable, a field, a call's result, any value that
  is not being constructed right there) never converts to another tuple type: a `(int, int)`
  passed as `(i32, u32)`, or a `(i32, u32)` passed as `(int, int)`, is a compile error. The way
  to pass it is to construct a new tuple from its elements, `g((t[0], t[1]))`, which converts
  each element by the rule above.
- **[proposal]** "Being constructed" is a tuple literal, also inside parentheses; nested tuple
  literals convert the same way, level by level. Only the mutability of a whole tuple value
  may change (a copy into a `const` binding), as for a value struct.
- **[proposal]** A tuple literal takes part in overload resolution like the call arguments it
  is made of: it is decisive when all its elements are, and an overload whose parameter is a
  tuple type matches it when every element converts to that parameter's element type.
- **[user]** Generic code works with tuples like with any value type (`Box<(int, str)>`,
  deducing `A` and `B` from a `(A, B)` parameter).

## Access with an index known at compile time

- **[user]** `t[i]`, with `i` known at compile time, is element `i` with its exact type.
- **[proposal]** "Known at compile time" is exactly what CTFE evaluates: literals, `comptime`
  variables, generic value parameters, `for comptime` loop indices, and arithmetic on those.
  A plain `let i = 0;` is not known at compile time (CTFE does not read it).
- **[user]** An index known at compile time that names no element is a compile error. Negative
  indices name no element (no Python-style counting from the end).
- **[proposal]** `t[i] = v` (and `+=`, `++`) with an index known at compile time writes the
  element in place when `t` is mutable, like writing a struct field.

## Access with an index known only at run time

- **[user]** `t[i]` with `i` not known at compile time (a loop counter of a plain `for`) is
  valid. Its type is the union of all element types, and the value really is that union: its
  tag says which element type it holds, and `is` narrows it.
- **[proposal]** Equal element types collapse in that union, as in every union:
  `(int, str, int)[i]` is `int | str`, `(int, int)[i]` is `int`.
- **[user]** An index out of range is a run-time panic, as for arrays
  (`tuple index out of range [5] with length 2`).
- **[proposal]** The index must have an integer type, as for arrays.
- **[proposal]** Writing through a run-time index (`t[i] = v`) is a compile error: the element
  type it would write is not known.
- **[proposal]** A run-time index into `()` is a compile error: every index is out of range and
  the result type would be an empty union.
- **[proposal]** The tuple and the index are each evaluated once.

## Length and type introspection

- **[user]** `t.length` is the element count, known at compile time, like a fixed array's.
- **[user]** For a tuple type `T`, compile-time introspection gives an array of the element
  types that can be iterated (`for comptime E in T.elements`) and indexed (`T.elements[0]`),
  like `T.fields` of a struct and `T.variants` of a union. **[open]** The name `elements` (Q2).
- **[user]** An introspection index known at compile time that names no element is a compile
  error. (The same check now covers `T.variants` and `T.fields`: an array of types exists only
  at compile time, so an index past its end is an error, never a panic.)
- **[proposal]** `T.length` is the element count of a tuple type; `T.category` is
  `meta.TypeCategory.Tuple`. Any other member of a tuple type or value is a compile error.
- **[proposal]** Tuples are not compile-time values: CTFE does not evaluate a tuple literal, so
  `(1, 2) == (1, 2)` is compared at run time.

## Destructuring

- **[user]** `let (a, b) = t;` binds each element to its own variable. **[proposal]** `const`
  works the same way.
- **[user]** The number of names must equal the tuple's length exactly; more or fewer names is a
  compile error. Destructuring anything that is not a tuple is a compile error.
- **[proposal]** `let (a) = t;` is a syntax error: the names take the tuple's own shape, so one
  name needs its comma (`let (a,) = t;`). By the syntax rule `(a)` would only be parentheses,
  which silently binds the whole tuple. `let () = t;` is a syntax error too.
- **[user]** `_` in place of a name binds nothing: `let (a, _) = t;`, `let (_, _) = t;`. It still
  counts as one of the names. See `docs/placeholder.md`.

## Spreading

- **[user]** `f(...t)` passes the elements of the tuple `t` as separate arguments, in order:
  `f(a, ...t, b)` with `t: (int, str)` is `f(a, t[0], t[1], b)`. It works wherever a call takes
  arguments (functions, methods, constructors, callables, generic functions) and is resolved at
  compile time: overloads, generic deduction and defaults see one argument per element, each a
  value of its element type (an existing tuple's elements, so they convert as values, not as
  literals).
- **[user]** The elements of a spread tuple can fill a parameter pack, also mixed with other
  arguments and with other spreads (`f(...t, ...pack)`).
- **[proposal]** `...()` passes nothing. The tuple is evaluated exactly once: a variable, field
  or constant subscript path is read per element; anything else (a call, a literal) is
  evaluated into a temporary.
- **[user]** Arguments are evaluated in their written order. Known issue (user, 2026-12-04:
  accepted until the general fix): that temporary is evaluated before the whole call, so
  `f(g(), ...make())` runs `make()` before `g()`. Every call argument is still emitted inline
  into C, whose argument order is unspecified (`testsuite/src/cases_evaluation_order.hz`). The
  fix evaluates every argument into a temporary in source order, and the spread's temporary
  takes its place among them.
- **[proposal]** Spreading anything that is neither a tuple nor a parameter pack is a compile
  error, as before.

## Loops

- **[user]** `for x in t` iterates the elements; `x` has the union type of a run-time index.
  **[proposal]** `for x, i in t` also gives the index, as for arrays.
- **[proposal]** `for comptime x, i in t` unrolls, and each `x` has its element's exact type
  (as `for comptime` over a parameter pack does).
- **[proposal]** `for x in ()` is a compile error (no element type, as above); `for comptime x in
  ()` runs zero times.

## No silent dropping

- **[user]** Every rule that can be checked at compile time fails the compile; nothing is
  dropped, truncated or padded silently.
- **[user]** Every rule here is enforced by cases in `testsuite/`.

## Implementation (the concepts reused wait for the user's confirmation)

- Semantic type kind `TupleDatatype` (`SemanticTypes.ts`, element type list), interned by
  content in `makeTupleDatatypeAvailable` (`LookupDatatype.ts`), mangled `Tp<n>_<elements>`,
  lowered in `Lower.ts` to a `Lowered.StructDatatypeDef` with members `Semantic.tupleElementName(i)`
  (`_0`, `_1`, ...). Not an anonymous struct with a flag: that would leak `T.fields`, `t._0` and
  struct conversions into tuples.
- A tuple value is a semantic `StructLiteralExpr` of the tuple type; a compile-time index is a
  `MemberAccessExpr` of the generated name. Both are the lowered struct, so `Lower.ts` and the
  C generator needed almost nothing.
- A run-time index (`tupleDynamicElement`) reuses the dispatch builder of union member access:
  `buildUnionDispatch` became `buildDispatch` (explicit conditions, and an `else` that is either
  one more value or statements) plus `bindDispatchReceiver`. The out-of-range branch calls the
  runtime's `hzstd_panic_fmt` with an array's message; a compiler-made `fmt.format` call there
  instantiates it a second time under the same C name.
- `for x in t` is a counting `for` built in `forEachOverTuple`; `for comptime x in t`
  (`comptimeForEachOverTuple`) unrolls beside the pack and list unrolling.
- `let (a, b) = t;` is desugared in `SymbolCollection.ts`: a hidden plain binding, a
  `TupleDestructuringStatement` check (count and tuple-ness), then one variable per name from a
  constant subscript.
- Both parsers changed together: `src/Parser/grammar/HazeParser.g4` with `src/Parser/Parser.ts`,
  and `compiler/haze-parser/src/parser.hz` (including two lookahead fixes: a lambda's tuple
  return type, and a tuple type followed by an arrow). `scripts/parser-equivalence.ts` and
  `src/Parser/Parser.test.ts` guard them.
- Construction converts in `Conversion.ts` (`buildConversionPlan`, plan
  `tuple-literal-elements`): a `StructLiteralExpr` of a tuple type is rebuilt as the target type,
  each element through the ordinary implicit plan; any other tuple expression is refused
  (H7239). `IsExprDecisiveForOverloadResolution` makes a tuple literal decisive exactly when its
  elements are, so a lambda element waits for the parameter type.
- Spreading extends the pack spread (`expandSpreadArguments`, docs/agent-notes/parameter-pack-spread.md):
  `...t` becomes `t[i]` subscripts; a tuple that is not a stable path is bound by
  `bindTemporary` (shared with `bindDispatchReceiver`), found during the call through
  `syntheticScopeToVariableMap` under its hidden name, and `callExpr` wraps the call in a block
  after that binding.
- Error codes H7227 to H7236 and H7239 (H7237 and H7238 are the placeholder's).

## Open questions

- Q1: `()` is the empty tuple (unit), not an empty union?
- Q2: `T.elements` as the name of the element-type array?
- Q3: Nested destructuring (`let ((a, b), c) = t;`): now, later, never? (Placeholders were
  answered on 2026-12-04: `docs/placeholder.md`.)
- Q5: In scope now or later: JSON, hashing and map keys, tuples in reactive state? (Printing
  exists since ea05a099: `fmt` prints `(1,"a")`.)
- **[user]** `const` means deeply immutable. Known bug, not fixed yet (user, 2026-12-04: not
  now): `const t = (1, 2); t[0] = 3;` compiles, exactly as `const p = P { x: 1 }; p.x = 3;` does
  for a value struct. The fix goes into the shared assignment check, for structs and tuples
  alike.
