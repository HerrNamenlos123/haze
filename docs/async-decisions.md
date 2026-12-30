# Async runtime: implementation decisions

Every implementation decision taken on branch `async-runtime` (user, 2026-11-17: "rather complain
afterwards than design into the void"), with why and the alternatives rejected. The design itself is
in Axiom (S3, S4) and `docs/async-runtime.md`; the stages are in `docs/async-implementation-plan.md`.
Questions that would change a claim in Axiom are not decided here: they are listed under "Blocked".

Error codes: main took H7225 to H7240 (fixed arrays, tuples) while this branch was open, so the
branch's codes moved to H7241 to H7262 in their order on 2026-12-17 (H7225 is now H7241, H7238 is
H7250, H7250 is H7262); every code below is the new number. H7231 left the branch before that.

Run of 2026-11-17 (unattended, started 01:10 Vienna time on main 8fc71ae9).

## How the run works

- **W1. Worktree.** The branch lives in `.claude/worktrees/async-runtime`, not in the main
  checkout, so the main checkout stays on `main` for other sessions (several sessions often share
  it). Lanes get their own worktrees and branches and are merged into `async-runtime`.
- **W2. Targeted test runs.** The test runner takes `HAZE_TEST_FILTER`, a regex over case names
  (`testsuite/src/framework.hz`, `runAll`); an invalid regex panics. The gate sets no filter. Why:
  the full suite takes about 7 minutes; work in progress needs one case file at a time.

## Stage 0: compiler prerequisites

### Writes (C453, C456 to C460, C596, C601 to C603)

- **S0-1. `mut` is enforced on every write form.** Only a `mut` reference changes the data it
  points to (C601); a reference without a modifier cannot (C602, new error H7241
  `WriteThroughNonMutReference`); const data never changes (C596, new error H7242
  `WriteToConstData`). Checked for assignment, compound assignment, `++`, `--`, element writes,
  member writes, the array mutators and mut methods called on a value that lives inside data
  reached through a reference.
  Why: these are Axiom's definitions, and const is only sound with them: const data may be viewed
  through a reference without a modifier (a parameter `h: H` takes const data), which is harmless
  only if such a reference cannot write. Before, only mut methods were checked (H7095); assignment,
  `++`, element writes and `push` went through plain and const references alike (probes: a
  `const []int` parameter accepted `a[0] = 9` and `a.push(3)`).
  Rejected: (a) forbid converting const data to a plain reference and leave plain references
  writable: keeps old code compiling, but leaves the compiler contradicting C602 and stops plain
  parameters from taking const data; (b) warnings: C419, no mistake may go unnoticed.
  Consequence for code: `let xs: []int = []; xs.push(1)` becomes `let xs: mut []int = []`; a method
  that changes fields is `mut fn`; a field whose referenced data is changed is declared `mut`; a
  function returning something the caller changes returns `mut T`. stdlib/core and the test suite
  were migrated with stage 0, everything else on 2026-12-17 except stdlib/single_instance (see
  "What no longer compiles").
- **S0-2. One write check.** `assertWritable` in `src/Semantic/Elaborate.ts` is the only place
  that decides whether a place may be written; every write form calls it. It replaces
  `assertNotWriteToByValueCapture`, whose name no longer described it. It walks from the place
  outwards: value steps (members of value structs, elements of fixed arrays, union variants) stay
  inside the variable's storage; the first reference decides by its mutability; a const value or a
  member declared `const` (C166) on the way is const data.
- **S0-3. Captures.** Every write to a captured variable's own storage is H7189: assignment,
  compound assignment, `++`, `--`, a member or element write into a captured value, a mut method on
  a captured value, and rebinding a captured reference (`r = other` would change only the closure's
  own pointer: the environment is written, C460). Writes through a captured reference reach the
  shared object and are fine. A captured reactive cell is written through, never rebound, so
  `cell = v` stays allowed. Before: only `=` and compound assignment on by-value captures were
  rejected (probes: `count++`, `v.bump()`, `a[0] = 5`, `r = other` all compiled and silently did
  nothing).
- **S0-4. Deep const.** A member, an element and a loop variable reached through const data are
  const (C603). A primitive, an enum or a literal read out of const data keeps its type: it is a
  copy, and what const means for those is not defined (C454). Without this, a `mut` field reached
  through const data was writable.
- **S0-5. An element is what its array declares.** The old rule "`arr[i]` of a `mut []S` is
  `mut S`" (`arraySubscript`) is removed: it turned plain and even const elements into `mut`
  (review findings: `mut []const R` and a plain parameter stored into a `mut []R` were writable).
  A value element of a `mut` array is changed in place as before (`lines[i].insert(...)`); a
  reference element changes its data only if declared so: `mut []mut R`. `mut` is not deep
  otherwise: a `mut` field reached through a plain reference stays `mut` (only const is deep,
  C603); S0-21 keeps that sound.
- **S0-6. A const value can not be changed in place.** `const v = V { x: 1 }; v.x = 2` is H7242,
  the same rule the compiler already applied to mut methods on const values. C454 leaves const on
  values undefined; this follows the existing method rule and changes when C454 is decided.
- **S0-7. Rebinding stays free.** Assigning a variable itself is allowed (C453: a variable can
  always be replaced), including a `const` local of a primitive, as before.

### Fixes from the adversarial review (11 confirmed findings, all fixed test-first)

- **S0-21. Const data may be seen or copied without const only if no `mut` is reachable.** A
  const-to-plain conversion (a parameter, a variable, a value copy, a union variant) and a call of
  a method that is not `const fn` on const data are allowed only when the type reaches no `mut`
  reference; otherwise that plain view could change the const data (C603). One rule in one place
  (`Conversion.mutabilityChange`, and `unionMemberConverts` for union members, which have no
  expression of their own), used by plain conversions and both union paths; value-to-union and
  union-to-union matching each kept their own copy of the rules before (const to plain unchecked,
  changeable to const never).
  Rejected: making a plain reference strip `mut` from everything it reaches (sound too, but then a
  generic `[]T` with `T = mut R` can no longer hand its elements to a `T` parameter, which breaks
  filter, map and every generic over arrays of `mut` references).
- **S0-22. Const reaches union variants** (`Conversion.constOf`): a const union is const in every
  variant, so narrowing keeps it; `const (A | B)`, `const` declarations and const members of union
  type use it too.
- **S0-23. `this` of a value struct's method** is a hidden pointer typed by the method's own
  mutability; the write check now follows it (a method that is not `mut` wrote its fields).
- **S0-24. `:=` is a call of the chosen `operator:=`.** A `mut fn operator:=` needs a `mut`
  receiver (or a writable value that is not const); a plain `fn operator:=` (json's Proxy, which
  writes through C) does not. Assigning a captured reference with `:=` is not a rebinding.
- **S0-25. Module constants** (`const`, `global const`) are never written, themselves or any part of
  their value (before, `global const g: int = 5; g = 6` compiled).
- **S0-26. A `const` member holds const data** (its type is const), so reading it is const and
  constructing it needs data that can become const.
- **S0-27. Private constructors** are checked where every constructor call is built
  (`S()`, implicit conversion through a constructor).
- **S0-28. Array types include their element's mutability** (`LookupDatatype`). Before, `[]R`,
  `[]mut R` and `[]const R` were one type, shaped by whichever the compiler saw first. A dynamic
  array may be seen with fewer rights on its elements through a reference that cannot change the
  array (`mut []mut R` as `[]R`), also when the value enters a union; a union of one array type
  does not become a union of another (Lower maps union members by type: convert the array before
  it enters the union, as chrome-trace.hz now does). Fixed arrays convert only with identical
  element types (they are distinct C structs).
- **S0-29. A closure literal can become const** when it captures only copies that can (a closure's
  environment is never written, C460); `const f = () => 5` was rejected.
- **S0-30. A store into a temporary is rejected for every write form** (`mk().x++` produced invalid
  C and evaluated `mk()` twice). A mut method on a temporary stays allowed.
- Not fixed (pre-existing, in the ledger): writes through a narrowed union local miscompile; an
  assignment to `this` in a value method trips an assertion; slices assert in Lower; some
  diagnostics name internals (`__operator_eq`, `__param_pack_0`) or point into the stdlib's
  import.hz.

### Private members (C173, C174) and the storage keywords (lane S)

- **S0-17. `private` on fields and methods** (operators included); not on nested types. Reachable
  only from code lexically inside the struct's body (its methods, lambdas in them, field defaults,
  methods of nested structs). Outside: reads, writes, calls, method values, struct literals naming
  the field, spreads, comptime access by name: H7243. Generic code is judged where it is written.
  Module interfaces keep `private`.
- **S0-18. Operators are checked where every method call is built** (`SemanticBuilder.callableExpr`):
  `a == b`, `a[i]`, `x as T`, `x := v` call the method without naming it. Found by lane S as a
  hole after its checks in member access; fixed test-first.
- **S0-17a. `private` only in an opaque struct** (user, 2026-11-23: H7249 otherwise, checked where
  the struct is collected, `rejectPrivateOutsideOpaque`). A member hidden from outside makes the
  struct more than plain data: a literal written outside would have to set it or could not exist,
  so only the struct's own code makes one, which is what `opaque` says. `opaque` marks where plain
  data (owning nothing, freely referenced) ends. A nested struct needs its own `opaque`.
  Consequences: a literal of such a struct outside is H7118 and a spread H7206 (never H7243);
  `Future<T>` is `opaque ref struct`; json writes and reads such a struct only through its hooks,
  also when every private field is `[[json.ignore]]`d (user, 2026-11-23: "opaque requires
  hooks"; before, such a struct was written without the ignored fields). Made unreachable, kept until the user decides:
  json's and traverse's per-field private checks after their opaque check, the private check of a
  spread, the private check of a struct literal's named fields.
- **S0-19. Serializers never reach inside an encapsulated struct** (user, 2026-11-18). A struct
  with a private field, or an opaque one, is no plain data any more (a private method alone
  changes nothing: no serializer calls methods): its inside is its own code's
  business, so free copying and serializing no longer hold. New reflection: `T.isFieldPrivate(name)`
  (a field T lacks is H7161) and `T.isOpaque`. json writes such a struct only through its
  `[[json.serialize]]` hook or with every private field `[[json.ignore]]`d, and reads one only
  through its `[[json.parse]]` hook: field-wise construction sets fields from outside, an ignored
  private one included (with its default), which H7243 forbids and the struct's invariants need
  its own code for. traverse has no hooks, so it never walks one (`assertWalkable` in write, read,
  describe, `readStruct`, `writeStruct`); one inside a plain struct is caught as well, since the
  field walk (the alternative to copying plain memory) is compiled either way. Every rejection is one static assert naming
  the field, not H7243 from inside the stdlib. This covers S1-12's special guards: Context, Logger
  and Allocator are opaque, so json and traverse refuse them by the general rule (the special
  guards are gone). Deep `rx.reactive` of
  a struct with private fields is still rejected by H7243 (not a serializer; unchanged).
  Reflection still lists private fields; the metadata queries answer for them unchecked, and
  compiler-generated member-wise operations (structural `==`, `default`) are not "outside".
- **S0-20. `tasklocal` and `global` keywords** on module-level `let`/`const`, both parsers, kept in
  module interfaces. Until their storage exists: `tasklocal` is the former H7231, `global let` is the former H7231
  (C199: needs an atomic type, which does not exist yet), `global const` is accepted (today every
  global is process-wide), `extern`/`comptime` with either is H7244. The refusal sits in symbol
  collection (`rejectUnavailableGlobalStorage`), the one place to remove when storage is built. The
  storage kind is carried to `GlobalVariableDefinitionSymbol.storage`, which nothing reads yet (a
  mutant flipping it survives; the first reader needs its test).

### Conversions into const (C597)

- **S0-8.** Changeable data never becomes const without a copy. A conversion into const is
  accepted only for: a struct or array literal whose every element can become const (it is created
  const), seeing through implicit conversions of the elements; a value whose copy holds no
  reference to changeable data (primitives, enums, literals, and value structs, fixed arrays and
  unions built only of those or of const references); data that is const already; and the
  explicit unsafe cast (C171). Rejected: the old rules "any literal" (a literal holding a reference
  to changeable data made that data const) and "any value struct" (a copy is shallow, C465).
  Newly accepted: a fixed array of primitives copied into const (it is a copy).
- **S0-9.** The error message no longer recommends `.freezeClone()`, which does not exist (deep
  clone is open, C339).

### Array mutators

- **S0-10.** `insert`, `remove`, `pop` (compiler-owned) need a `mut` array (H7241, H7242);
  `push`, `reserve`, `clear` and `sort` in `stdlib/core/src/array.hz` take `mut []T`, so a plain
  array argument is H4001 (the ordinary rule for a `mut` parameter). The compiler's own `push`,
  `reserve`, `clear` (kept for builds without a standard library) are checked like the others.

- **S0-11. Writing a reactive cell needs a `mut` reference to it** (user, 2026-11-18: "writes
  always need mut"; first version left it open). A cell is a reference (C456): `cell := v`,
  compound assignment, `++`, `--` and the deep array mutators (`push`, `pop`, `reserve`) change
  the data it points to (`assertCellWritable`: H7241 through a plain reference, H7242 through
  const data). `=` rebinds the place holding the cell, an ordinary store checked by
  `assertWritable` (before, both returned early for every cell, so rebinding a captured cell or
  one held by const data also went through). A deep reactive value is one value: its members and
  elements carry the rights of the reference to the whole (`deepReactiveRights`, mut and const
  alike), so a member of a `mut` cell is a `mut` cell (`rx.assign` recurses with them) and one of
  a const cell is const (it was neither). A new cell is its creator's to write:
  `rx.reactive` and `rx.shallowReactive` return `mut`; `rx.assign` takes `mut`. A field or
  parameter whose cell is written is declared `mut`, like an array (S0-1). Writing a deep array
  element (`a[i] := v`) stays H7082 as before (ledger); passing `a[i]` to a `mut` parameter
  works through a `mut` array. Rejected: a write-time walk to the outermost cell without typing
  the parts (nested cells could not be handed on as `mut`, so `rx.assign` and props would need
  the whole value).
- **S0-12. `mut T` on a generic parameter.** When `T` is bound to a value struct, `mut T` means
  nothing and is dropped (as `makeTypeUse` already does), so generic code can write `mut T` for the
  references `T` may stand for (json.hz builds its results in a `let result: mut T`). `mut`
  written directly on a value type stays H7176. Rejected: `if comptime T.isValue` branches around
  every such variable.
- **S0-13. (Withdrawn.)** A workaround for stores into the elevated elements of S0-5's old rule;
  gone with that rule.
- **S0-14. A literal of a const type checks what it holds.** `let c: const []R = [r]` creates
  const data, so every element must be able to become const (C603); before, the elements were
  converted to the plain element type and changeable data became const through the literal.
  Types used as values (`T.variants`) are compile-time constants and always qualify.
- **S0-15. The native parser dropped `const` on struct members** (ANTLR said const, the native
  parser, which every build uses, said default; nothing in the tree had a const member, so parser
  equivalence never saw it). Fixed in lane S with parse tests.
- **S0-16. The headless stdlib path test leaves the gate** (`scripts/run-tests.sh`): SDL,
  ui_layout and fontstash no longer compile (S0-1), and stage 1 removes `Context.init`, which they
  use. It returns with their migration. `DEVELOPMENT.md` "What the test gate covers" still lists
  it (stale, not edited). Back in the gate since the migration of 2026-12-17.

## Stage 1: the context rework (C209, C390 to C406, C468 to C477, C500 to C510, C567 to C569)

- **S1-1. C layout.** `hzstd_context_t { task, thread, settings }`; `hzstd_context_settings_t
  { allocator, logger, userBox1, userBox2 }` (hzstd_types.h), field names equal to the Haze names
  so Haze declares the C struct directly. A logger is `{ write(ctx, state, text), state }`, `write` returning `hzstd_none_t`, the C type
  of a Haze `extern C` function that returns nothing (S1-11); a user
  box is `{ value, fingerprint, type_name }`, empty when `value` is NULL. Rejected: Haze-generated
  settings layouts (C568 wants one layout in every program, also across compilers).
- **S1-2. `Context` is opaque** (an `extern C noemit opaque struct`): its fields are readable and
  writable, but `Context {}` is rejected, so only `Context()` or a copy makes one (C398).
- **S1-3. `context` lowers to `(*__hz_ctx).settings`.** Reading copies the settings, assigning
  writes only them (C474, C567); `context.clone` copies the whole struct, so the copy keeps the
  same task and thread.
- **S1-4. An `extern C` function with a Haze body is a Haze function with a C name** (C401,
  C402): it takes the context first and its type is a Haze function type. One rule decides,
  `isCFunction`: `extern C`, no body, no `:: context`. Rejected: an implicit context parameter on
  an otherwise C-typed function (two meanings for one type).
- **S1-5. `:: context`** declares, without a body, an `extern C` function that takes the context.
  Needed because module interfaces carry no bodies: without it an importer called such a function
  without a context (a crash, found by the module-boundary case). It also lets C implement an entry
  that receives the context. Elsewhere it is H7245. Rejected: a second, mangled Haze symbol per
  such function (two symbols for one function), a link-name attribute (new syntax with no other
  use).
- **S1-6. Runtime entry points take `hzstd_context_t *`** (C400: the pointer is valid only during
  the call); the generated code passes `__hz_ctx`.
- **S1-7. One thread-local lookup.** `hzstd_context_for_current_thread()` (C504) reads the thread's
  struct from one `_Thread_local`, the only such lookup (C502); it panics on a thread Haze does not
  manage (C505). The main thread and its task are statics until threads exist (stage 5).
- **S1-8. `sys.contextPtr()` names `__hz_ctx` in inline C**, the one place allowed to (a
  function's `__hz_ctx` is its caller's pointer, C209). Rejected: a compiler intrinsic (more code
  for the same one line).
- **S1-9. Stubs for the settings** (plan: mostly stubs): `sys.log` through the context's logger
  (default: a line to stderr), `sys.makeUserBox<T>` / `sys.userBoxValue<T>` (panics on a type
  mismatch, like TypeErasedBox). Allocations and log lines are not routed through the context yet.
  `makeUserBox(7)` deduces the literal type `const 7`; give `<int>` (generic deduction keeps
  literal types).
- **S1-10. Retired:** `Context.init`, H7219, H7220, `checkExternCBodyNeedsNoContext`,
  `hzstd_context_init`, `hzstd_context_default`, Lower's `hasContext`.
- **S1-11. C slots that hold Haze functions have the Haze function's C type exactly.** A Haze
  function returning nothing returns `hzstd_none_t` in C, so the logger's `write` returns
  `hzstd_none_t`, not `void` (UBSan found the call through a `void` pointer; the test now assigns
  the Haze function without a cast, which clang rejects on a mismatch). Rejected: emitting `void`
  for Haze-bodied `extern C` functions (S1-4 makes them Haze functions whose values Haze calls as
  returning `hzstd_none_t`; two C types for one function).

Fixes from the adversarial review of stage 1 (3 confirmed findings, all fixed test-first):

- **S1-12. Logger and Allocator are opaque**, like Context (C399: a zero one has NULL function
  pointers; `context.logger = Logger {}` then crashed in `sys.log`). `json.parse` and
  `traverse.readStruct` static-assert on Context, Logger and Allocator, nested ones included
  (since S0-19's revision by the general rule: all three are opaque).
  Rejected: a NULL check in `hzstd_log` (it would make an invalid context look valid).
- **S1-13. A declaration without a body has a signature scope** holding only `context`
  (`Collect.FunctionSymbol.signatureScope`; for a function with a body it is the function scope).
  A default parameter value is evaluated by the caller, so `context` in it is the caller's; an
  exported function with such a default failed in every importer (H3002), since interfaces carry
  no bodies. Rejected: giving body-less declarations a function scope (`functionScope` means "has
  a body" in isCFunction and the body elaboration).
- **S1-14. `:: context` with a body is H7245** (a Haze body takes the context already). Structs and
  enums take no requirements: the grammar allowed a block there that nothing read (the native
  parser dropped it, the ANTLR builder failed with an internal error); both now report "a struct
  takes no requirements" at the `::`. Rejected: rejecting only `context` there (one more special
  case on a block that means nothing).

## Task-local storage (contract section 3, C200 to C202, C207, C208, C285, C377, C469, C518, C598)

The problem: a program is many modules, built by slightly different compilers, each with task-local
variables the others do not know. A call into a library and back must still reach the caller
module's own task-locals, although they do not exist in the library the context passed through.

- **TL-1. The task struct is the task's storage.** `hzstd_task_t` has two parts:
  - hzstd's own per-task state (recovery frames, panic info, reactive tracking, held stackref
    slots, later cleanup registrations and held locks). hzstd is linked once per program, but its
    headers are compiled into every module: the generated code reads the panic info, the
    stackref table and the recovery frames through hzstd's macros (stage 2), as it reads cells,
    arrays and frames already. So every module of a program has to be built against the same
    hzstd headers; TL-4 covers only what a module's own compiler lays out, its task-local block
    (review 2026-11-18: this item used to say generated code reads only the fields of TL-4);
  - a table of **module blocks**: every module that declares `tasklocal` variables gets one block,
    a C struct of its task-locals laid out by the compiler that built the module.
- **TL-2. Blocks are found by a process-wide index, never by offset.** Each module emits a static
  descriptor (`hzstd_tl_desc_t`: ABI version, size, alignment, the initial image, the module's
  name and a layout fingerprint, and the index). The index is assigned on first use under a
  process-wide lock and never reused; index 0 means "not registered yet". A module reaches its
  block as `ctx->task->tl_blocks[desc.index]`: the context carries the task (stage 1), so the
  path through a library that knows nothing of the block is irrelevant. This is the user's
  "indices plus per-thread tables" idea, with the tables per task (the values are per task, C202)
  and the same scheme reserved for per-thread globals in stage 5 (per-thread blocks in
  `hzstd_thread_t`, their own index space).
- **TL-3. The fast path is two loads, a bounds check and a null check**, inline in the generated
  code: `i = desc.index` (an atomic relaxed load, a plain load on x86-64 and AArch64);
  `if (i < task->tl_capacity && (b = task->tl_blocks[i]))` use `b`; otherwise one call to the slow
  path. Slot 0 is never filled, so an unregistered module (index 0) always takes the slow path,
  which registers it. No platform thread-local lookup on any access (C207, C208, C502).
- **TL-4. ABI of the block.** To reach its block, generated code reads `hzstd_context_t.task`
  (first field) and `hzstd_task_t.tl_blocks` and `tl_capacity` (the task struct's first two
  fields). They never move; the descriptor carries `HZSTD_TL_ABI_VERSION`, and registering a
  descriptor of another version panics with a message that names the module (C419). Everything
  else generated code reads of hzstd comes from hzstd's headers, the same for every module of a
  program (TL-1); nothing checks that yet (ledger).
- **TL-5. Blocks are made on first use.** The slow path grows the task's table if needed and
  allocates the block (GC memory, scanned), initialized from the descriptor's initial image. A task
  that never touches a module's task-locals pays nothing for them.
- **TL-6. A new task copies its parent's blocks (C285); runtime state is never copied.** At spawn
  (stage 3), every block the parent has made is copied (a plain C struct copy, which is exactly a
  Haze value copy: references are shared, and tasks of one thread share data without locks, C217).
  A block the parent never made still holds the initial values in the parent, so making it from
  the initial image later in the child is the same thing. hzstd's own state (TL-1) is initialized
  fresh for every task, so the active reactive watcher and the rest are never inherited. A
  thread's first task has no parent: everything starts from the initial images (C518).
- **TL-7. `__rx_activeWatcher` leaves Haze.** The reactive core's tracking state belongs to the
  task (C377) and must not be inherited, so the Haze global `__rx_activeWatcher` (reactive.hz)
  moves into hzstd's reactive state in the task struct, read and written through hzstd functions.
  Rejected: a `tasklocal` with a "do not inherit" flag (a second policy for one variable; nothing
  else needs it).
- **TL-8. `tasklocal const`** is a constant like `const`: it can never change, so one copy per
  task is indistinguishable from one per program, and it gets no block.
- **TL-9. A `tasklocal` of a `nocopy` type is rejected**: a new task copies its parent's value
  (C285), which would be a second binding.
- **TL-10. Hot reload stays possible.** A module reloaded with the same name and layout
  fingerprint gets its old index back, so existing tasks keep their values; a changed layout
  gets a new index and starts from the initial image. Nothing here caches a block address across
  a call.
- Rejected: one contiguous per-task area with per-module offsets (growing it moves values that
  stack references may point into, and offsets of modules loaded later are unknown to existing
  tasks); offsets fixed at link time (a library compiled elsewhere cannot know them); platform TLS
  (C207); a per-thread table indexed by task (one more load per access, and a task's values would
  live in the thread's table).

As built (2026-11-18, the user's go "task-local storage and stage 2"):

- **TL-11. The compiler builds one block per module.** `tasklocal let` variables are the fields
  of a file-local C struct `__hz_tl_block_t`, their initializers its initial image
  `__hz_tl_initial` (C constant expressions, like every global's), and `__hz_tl_desc` describes
  it: module (its mangled namespace segment), size, alignment, and a layout fingerprint (FNV-1a
  of the field names and C types, mixed with the block's size and alignment). An access is the
  lvalue `HZSTD_TL_FIELD(__hz_ctx, __hz_tl_desc, __hz_tl_block_t, field)` (Lower marks the
  SymbolValueExpr `taskLocal`), so assignment, `++` and compound assignment work as on any
  variable; outside a function there is no context, which is an error (requireContext).
- **TL-12. Only the declaring module reaches its task-locals**: module globals are not part of
  module interfaces (Export.ts has no case for them), so a library never needs another module's
  block layout. The block is file-local. If globals are ever exported, an importer reaches the
  exporter's task-local through a function the exporter generates, never through its layout.
- **TL-13. The fast path is a static inline function in hzstd_runtime.h** (`hzstd_tl_block`),
  the slow path and the registry in hzstd_runtime.c. Registration takes a spin lock
  (`atomic_flag`): it happens once per module, and hzstd has no lock yet (stage 4). Blocks and the
  table are `hzstd_heap_allocate`d (GC, scanned, seen by the allocation profiler, typed by the
  module's name). A block aligned beyond `max_align_t` panics.
- **TL-14. Copying the parent's blocks at spawn (TL-6) is built with spawning (stage 3)**: until
  tasks exist nothing spawns. A second task is testable already: a task struct with an empty table
  under a copy of the context starts from the initial values (cases_tasklocal.hz).
- **TL-15. `__rx_activeWatcher` moves into the task with stage 2** (TL-7), where the rest of the
  reactive tracking state moves.
- Found and fixed on the way: `hzstd_panic_fmt` handed its `va_list` on as the first argument of
  `hzstd_panic_fmt_n`, so every message it formatted was garbage (the task-local ABI panic named
  module '' and version 389384704). Both now format through one `va_list` function.

## Stage 2: state that follows the call stack moves onto the task (C377, C598, C261, C280)

- **S2-1. `hzstd_task_t` holds hzstd's own per-task state** after the task-local fields: the
  reactive tracking state (current computed, evaluating, write depth, delivering flag, pending
  effects, active watcher), the recovery frame stack, the panic info a panic hands its recovery
  point, and the stackref slots the task holds. The main task is a static; tasks will be GC
  memory (stage 3); scanned either way, so the `GC_add_roots` workarounds for thread-locals are
  gone.
- **S2-2. The task is reached through the context** (C502): every runtime entry that touches that
  state takes `hzstd_context_t *` (reactive reads and array reads, pause and resume, the result
  slot, save and restore, the active watcher, frame push and pop, stackref enter, exit, unwind,
  make and use). Generated code passes `__hz_ctx`, reactive.hz `sys.contextPtr()`. Only the panic
  path, which has no context, asks the thread for its running task (`hzstd_current_task`); a
  thread Haze does not manage runs none and has no frames. Invariant: `ctx->task` is the thread's
  running task whenever Haze code runs (stage 3's switch keeps it so).
- **S2-3. The pending effects were a process-wide static**, shared and unsynchronized between
  threads; they are the task's now, like the rest of the tracking state.
- **S2-4. Stackrefs: one table per thread** (C261: any task on the thread may use a stackref),
  slots from a free list with generations unique per thread; the task records the slots its
  scopes hold, releasing them in reverse on scope exit and back to the frame's saved count on
  recovery, so interleaved tasks release only their own. A stackref carries its owning thread's
  id in the upper 32 bits of `slot` (ids above 2^32 - 1 panic at thread creation); every use
  checks the thread, then the generation (`HZSTD_STACKREF_VALID`), and the panic says which
  (C280). Rejected: a table per task (another task on the thread could not check a stackref it
  was handed); a depth counter (interleaved scopes would release each other's slots).
- **S2-5. `__rx_activeWatcher` is gone**: `rx.activeWatcher` and `rx.setActiveWatcher` read and
  write the task's (TL-7).
- **S2-6. The thread-locals that stay**, each justified:
  - `hzstd_current_thread` (hzstd_runtime.c): per thread by definition.
  - the signal stack (`t_previous_altstack`, `t_altstack_borrowed`, `altstack_buf`,
    hzstd_platform_linux.c): the kernel's alternate signal stack is per thread.
  - the JSON allocator (`hzstd_json_current_allocator` and its root flag, hzstd_json.c): set only
    around one hzstd_json call, which runs no Haze code and never suspends (C218: tasks switch
    only where they wait), so no other task can ever see it set.
  - the profiler's allocation suppression flag (hzstd_memory.c): set only around the profiler's
    own allocations, which never suspend.
  - the profiler's frame-pointer stack bounds (`hz_fp_stack_low/high`, hzstd_profiling.c): the
    bounds of the running stack, per thread while each thread runs one stack; stage 3's task
    switch has to update them.
  - the profiler's unwinding and symbol-resolution state (`g_hzstd_perf_current_sample`,
    `..._truncated`, `g_hzstd_perf_unwinding_active`, `g_profiling_resolve_recovery`,
    `g_profiling_resolving_active`, `g_profiling_resolve_prev_segv/_bus`): used only on the
    profiler's own threads, which run no Haze code.
- **S2-7. Cleanup registrations and held locks** have no runtime yet (locks are stage 4); their
  per-task fields come with them.
- Found: `HZSTD_STACKREF_CHECK` and `hzstd_stackref_scope_renew` have no users (ledger); both
  follow the new design all the same.

## Stage 3: tasks, the scheduler, overflow and the stall watchdog (contract sections 5 to 10)

Runtime: `stdlib/core/src/hzstd/src/hzstd_sched.c`; Haze API: `stdlib/core/src/task.hz`; tests:
`testsuite/src/cases_tasks.hz`.

- **S3-1. `yield` is no longer a reserved word.** Both lexers made it a token that no grammar
  rule used, so the contract's `sys.yield()` (a name the user decided) could not be declared or
  called. Removed from HazeLexer.g4 and the native lexer; the equivalence sweep stays green.
- **S3-2. Where the API lives.** `Future<T>` and `TaskError` are global types, like `Result` and
  `Box` (the contract writes `Future<T>()` unqualified); `task.spawn` and `task.SpawnOptions` in
  `task`; `sys.yield`, `sys.yieldAfter`, `sys.timeSinceTaskSwitch` in `sys` (contract section 2).
  `task.spawn(body, { background: true })` takes the options as a struct with defaults.
- **S3-3. A future is a C core plus the value in Haze.** The core (GC memory) holds the state
  (pending, value, killed, never ran) and the tasks waiting in `join`, in the order they began
  to wait; the Haze struct holds the value as `Box<T> | none`, so a `T` that includes `none`
  works. `complete` settles the core first (it panics if settled, C444) and stores the value
  after: the tasks it readies run only when the completing task suspends, so a recovered second
  `complete` keeps the first value. `join` returns `Result<T, TaskError>` (C419, C438, C561).
  Completing from another thread (C443) needs the value published before the state; there are
  no other threads until stage 5.
- **S3-4. A task gets its stack when it first runs**, from a per-thread pool of 16 stacks, each
  trimmed to its top 64 KiB when returned (fiber_stack_trim); tasks that never run never reserve
  one. Stacks are 8 MiB plus a 64 KiB guard (decided 2026-11-17).
- **S3-5. The GC registry** (every scheduler, every unfinished task of each) changes only under
  `GC_call_with_alloc_lock`: a task is added at spawn, gets its stack and first frame together
  at its first run (so the push hook never sees a stack without a valid saved sp), and is
  removed when it ends. Schedulers are uncollectable GC memory; tasks are GC memory reached
  through them.
- **S3-6. The signal stack.** BDWGC checks for the signal stack before it calls the sp
  corrector, so the corrector leaves an sp on the thread's signal stack alone (replacing it
  would scan across two mappings) and the push hook pushes the stacks the fault handler
  interrupted, from the sp the handler records first thing (section 8.3, the existing gap
  closed). Without that record, the running task's whole usable stack (conservative).
- **S3-7. The end of a thread.** The loop stops as soon as no task that keeps the thread alive
  is unfinished, also when background tasks are still ready: those never ran and are killed as
  `NeverRan` (C435). Killing a task gives back its stackref slots and its stack, takes it out
  of the waiters of the future it joined, and settles its own future (`Killed` or `NeverRan`).
  It is never resumed (C437); no cleanup runs yet, because none can be registered (C546 is
  open).
- **S3-8. A deadlock fails loudly.** When every task that keeps the thread alive waits and
  nothing can wake one (no timers, I/O or other threads exist yet), the scheduler panics
  ("deadlock"), exit status 255, instead of hanging.
- **S3-9. The generated `main`** sets up hzstd, the regex tables, and runs
  `hzstd_sched_run_main(main task, end task)`: the user's main is the first task, with the
  context `Context()` gives; the profiling end hook runs as the thread's last task, once no
  other task is left (before: right after main returned). A `std = "none"` build has no end
  task.
- **S3-10. `hzstd_context_for_current_thread` panics when the thread runs no task** (between
  tasks, after the last one): Haze code runs only in tasks (C216).
- **S3-11. A stack overflow is a guard hit:** the fault handler checks the fault address against
  the running task's guard and reports `Stack overflow` with type `stackoverflow`; recovery is
  the existing longjmp to the task's innermost recovery frame (C383). Linux code is compiled
  with `-fstack-clash-protection`, so no frame steps over the guard (C287).
- **S3-12. A spawned task copies its creator's context settings (C406) and task-local blocks
  (C285, TL-6)** at spawn, shallow, block by block (the sizes come from the registry).
- **S3-13. The profiler's frame walk** (allocation stacks) takes the running task's stack bounds;
  the thread's own bounds only for code outside a task.
- **S3-14. The stall watchdog** is one process-wide thread (Linux). Each scheduler has a run
  epoch on its own cache line, bumped on every switch in (odd) and out (even); switching in also
  clears `thread->running_for`. Every 5 ms while any task runs, the watchdog reads each thread's
  CPU clock (`pthread_getcpuclockid`) minus the collections that thread ran
  (`GC_set_on_collection_event`), publishes the run's length in `running_for`, and warns on
  stderr above 10 ms (C242), again at each doubling. It sleeps on a semaphore when no task
  runs anywhere; the switch wakes it (a Dekker pair on the sleeping flag and the epoch). The
  first tick of a run starts its clock, so a run is measured up to 5 ms short, never long.
  The trace (S3-23) and the GC pause report (S3-26) came later the same day; Windows since
  2026-11-23 (S3-28 to S3-35).
- **S3-15. `sys.yieldAfter` is inline C.** An `extern C noemit` declaration with
  `:: final, context` gets the caller's context, so the call compiles to hzstd_runtime.h's
  `static inline yieldAfter(ctx, seconds)`: load `ctx->thread`, load `running_for`, compare,
  branch; the yield is out of line. Measured 2026-11-20 (release build, 4e8 iterations): 0.32
  ns per iteration without the call, 0.57 with it. The C name `yieldAfter` is taken in every
  generated translation unit (Haze names are mangled, so only an `extern C` function of that
  name could collide). `sys.timeSinceTaskSwitch` returns the same measurement.
- **S3-16. The native parser server's stderr is always read** (its tail explains an exit):
  before, nobody read the pipe, so a Haze program writing to stderr (the stall warning) would
  eventually block in a full pipe.

- **S3-17. libuv v1.51.0** (commit 5152db2cbfeb5582e9c27c5ea1dba2cd9e10759b), fetched and built
  like BDWGC (ProjectCompiler.ts: clone, checkout of the commit, CMake, static, tests and
  benchmarks off), installed with `CMAKE_INSTALL_LIBDIR=lib` so the path is the same on every
  distribution, linked as `haze-libuv/lib/libuv.a` (Windows: `libuv.lib` plus the system
  libraries libuv's CMakeLists names; not built on Windows yet). `uv.h` is the first include of
  the unity build: on Windows it brings winsock2.h, which must precede windows.h.
- **S3-18. The loop: batch, then poll.** Each pass runs every task that was ready when the pass
  began once, then `uv_run(NOWAIT)` if tasks are ready and libuv has work, `uv_run(ONCE)` if no
  task is ready, and the deadlock panic if libuv has nothing either. So a task that keeps
  yielding never starves timers (C243); a yield costs a non-blocking poll while libuv has work.
- **S3-19. `time.sleep` is a libuv timer.** Whole milliseconds, rounded up; 0 or less is a 0 ms
  timer (the others and the loop run once). The timer is uncollectable GC memory from init to its
  close callback (section 8.2); the task is readied in the close callback, so nothing of it is in
  libuv when it resumes. `uv_update_time` before the start: the loop's clock is the one of its
  last turn, and a task may have run long since (a test with a task that keeps the loop turning
  shows the difference). Killing a sleeping task closes its timer. Once a thread's tasks are
  gone its loop must hold no work (every handle belongs to a task): a fatal error otherwise.
- **S3-20. `os_sleep_ns` is `hzstd_os_thread_block_ns`**, C only (the profiler's reader thread
  uses it); nothing in Haze can block the thread (contract section 2).
- **S3-21. `sys.exit(status)`**: 0 to 255, anything else panics (C576). The first status is
  final (a later uncaught panic is printed and exits with it); the calling task stops there, the
  thread stops every other task where it is suspended (killed, never resumed), the thread's last
  task (the profiling end) runs, and the process ends with the status (C521, C585 to C587).
  **`sys.abort()`**: `_exit(134)` (the status a shell reports for SIGABRT) without handlers,
  flushing or a core dump (C547, C574). Not yet tested: the status of a panic after an exit
  started (nothing can panic after it in one thread).
- **S3-23. The stall warning's stack trace.** The watchdog sends the stalled thread a real-time
  signal (SIGRTMIN + 3, SA_RESTART, on the thread's current stack); the handler walks the frame
  pointers of the interrupted code within the running stack's bounds and records the return
  addresses (no lock, no allocation, no unwinder); the watchdog names them on its own thread
  (`unw_get_proc_name_by_ip`) and prints them after the message ("It is currently at:"). Code
  without frame pointers (parts of libc) cuts the walk short. The first version handed the
  context to the panic worker, as a crash does: a stall inside glibc's loader lock (the
  profiler parses symbol tables in `dl_iterate_phdr`) deadlocked, since libunwind takes the
  same lock (found by the sanitizer run, whose timing made such a stall; test-first fix, red
  as a 30 s timeout). A run's first report is
  skipped when the same chain of function names was reported before (deduplication by stack);
  later reports of the same run, at each doubling, are one line. Not tested: the deduplication
  (where a sampled loop is caught varies, so no test can repeat a stack exactly).
- **S3-22. A finished task is reachable from its scheduler before it leaves the registry** (the
  trampoline sets `s->ended` first): its own stack is not scanned once it has left, so a
  collection another thread runs in between (the profiler's reader allocates) could have freed
  it. Found by reading the code, not reproduced (the window is a few instructions wide).

- **S3-26. A long collection is reported as a pause of its own** (section 10): above 10 ms of
  wall time from the collection's start to its end on the collecting thread, "a garbage
  collection took N ms (thread: ...)", with how long the world was stopped; written with
  `write(2)` (the collector's lock is held). The time is not the task's (S3-24), so it never
  shows as a stall.

### Fixes from the independent review of part 1 (2026-11-20, all test-first, proven red)

- **S3-24. A collection in progress counts as soon as it began.** BDWGC restarts the world
  before it reports a collection's end, and the watchdog, stopped during the mark, ticks at once
  after the restart: it counted the whole mark as the task's run (a false stall warning in 2 of
  4 runs of the reviewer's probe, and an inflated `running_for`). Each scheduler now publishes
  the CPU clock at a collection's start; while one runs, the run's time stops there. Test: the
  collector's event hook called by hand around a 60 ms busy stretch.
- **S3-25. A failure while this thread holds the world stopped is reported directly.** The panic
  worker is a registered thread, so it is suspended too: a fault in the collector (the stack
  running out inside a collection near the guard) or a panic in a GC callback (the sp
  corrector's) parked the thread and hung the process silently, forever. The window is the whole
  collection on that thread (GC_EVENT_START to END, during which it holds the collector's lock,
  and PRE_STOP_WORLD to POST_START_WORLD): the worker's report allocates GC memory, so it waits
  for that lock even after the world restarted (the sanitizer run hung there: ASan's larger
  frames moved the overflow past the restart). In that window the fault handler and
  `hzstd_panic_with_stacktrace` write a fixed message (`write(2)`) and `_exit(255)` (or the exit
  status of a graceful exit that started); no recovery, since the lock stays held. Linux only.
  The window opens first thing in the collector's event hook and closes last thing (the hook's
  own clock read overflowed before the window was open, under ASan). Tests: a recursion that
  collects whenever less than 24 KiB of stack is left; a panic between a collection's start and
  end events (called by hand); a recursion that runs the hook at every level near the guard.
- Review finding "a finished task can be collected before its stack is returned" is S3-22,
  fixed in part 2 before the report arrived (the review read part 1).
- Tests added for gaps the review named: a 30 ms run warns (the 10 ms limit, not a later one),
  a long run is reported again, the overflow is checked against the running task's guard while
  a newer task exists.
- **S3-27. The perf sampler reads only module memory live** (review finding: its live-read
  guard knew only the profiled thread's own stack, so frames past a sample's snapshot on a task
  stack were read live, after the run, from a stack that had moved on). Samples are unwound
  after the run; outside the snapshot, only loaded modules' PT_LOAD segments (CFI, code,
  libunwind's data) cannot have changed, so every other address (any stack, the heap) truncates
  the sample. Replaces the native-stack bounds (`g_hzstd_perf_stack_low/high`, removed). The
  live read is a `memcpy` now, which fixes the ledgered UBSan misaligned load on that line.
  Test (red on the old rule): the decision for a code, a global, a task-stack and a heap
  address.
- Not fixed, ledgered: `live_sp` is never cleared after a collection (harmless while no thread
  ends; stage 5).

### Windows (2026-11-23, on the Windows laptop; the user's go: "get windows on par with linux")

- **S3-28. One watchdog, platform clocks below it.** The loop, the reports, the GC event hook and
  the pause report are shared; per platform only: a thread's CPU time in ticks, the wall clock,
  the 5 ms tick, sleeping and waking, starting the thread, writing to stderr. CPU time is stored
  as ticks (`gc_cpu_ticks`, `gc_since_ticks`), never seconds: Linux nanoseconds (the thread's CPU
  clock, as before), Windows the cycles `QueryThreadCycleTime` counts. Those run at the TSC's
  rate (measured: 97 to 98 % of `rdtsc` for a thread that never blocks, the rest preemption;
  `GetThreadTimes` agrees within its 15.6 ms ticks), so the watchdog learns that rate against
  QPC from its first tick on; only it turns ticks into seconds. The tick is a high-resolution
  waitable timer. Windows ARM64: an `#error` (no TSC; never ran there).
- **S3-29. The Windows stall trace: suspend, copy, resume, then unwind the copy.** Win64 frames
  keep rbp at an offset, so the Linux frame-pointer walk stops after one frame (measured). The
  unwinder (`RtlLookupFunctionEntry`, dbghelp) can take the loader's or the heap's lock, which
  the stalled task may hold, so nothing of it runs while the task is suspended: `SuspendThread`,
  `GetThreadContext`, a copy of its stack from rsp up (from `fiber_readable_from`, R-9; at most
  256 KiB, into a buffer made before
  any task runs), `ResumeThread`. `StackWalk64` then walks the copy (its read callback serves the
  copied range, refuses the rest of that stack, reads code and unwind data as they are).
  Rejected: unwinding the live stack while suspended (deadlocks), relocating registers into the
  copy (the read callback does it without touching registers).
- **S3-30. dbghelp is one lock** for the panic worker and the watchdog (it is single threaded),
  initialized by whoever comes first, with `SYMOPT_DEFERRED_LOADS` (37 ms at every process start
  otherwise, holding the lock the first stall report needs). The panic worker and the stall
  trace share one walk-and-name function.
- **S3-31. Windows debug builds write a PDB** (`-gcodeview`, link `-g`): without one every Windows
  trace, panics included, named its frames after the nearest export. Also on main.
- **S3-32. The process waits for a stall report in progress** (both platforms): naming a trace
  can wait for a lock the stalled task held, so it often ends after the stall, and a process
  ending meanwhile lost the report (Windows, and on Linux by luck of timing). The watchdog
  announces a report before its last look at the run epoch; the end of `hzstd_sched_run_main`
  fences after the last switch out and waits (Dekker): either the report sees the run ended and
  is dropped, or the end sees the report.
- **S3-33. A task's overflow on Windows** is `EXCEPTION_STACK_OVERFLOW`, or an access violation in
  the task's guard (`fiber_stack_guard_contains`); a fault or panic while this thread collects is
  written directly (as S3-25). `_resetstkoflw` moved out of the VEH into
  `hzstd_panic_recovered`, the first step of every recovery frame (`HAZE_ATTEMPT`), on the
  unwound stack: in the VEH there is no room for a guard. Linux: nothing to re-arm.
- **S3-34. Windows ends a failing process with `TerminateProcess`, status 255** (C227): `_exit`
  takes the CRT's exit lock, which the main thread holds while it runs atexit handlers (a panic
  in one hung), and Windows keeps -1 where Linux truncates it to 255.
- **S3-35. Tests.** A hang guard thread in the child (unknown to the collector, so a stopped
  world does not stop it) replaces coreutils `timeout`; the stall-in-a-lock case uses the process
  heap's lock on Windows; the event-hook overflow case stays Linux only (it needs a hook deeper
  than a recursion level) and a deterministic case for both covers an overflow in an open
  collection window; the perf profiler case is Linux only (perf_event_open). New on both: a
  second overflow in the same task, stall traces once per stack, a panic after `sys.exit` keeps
  its status. The harness drops CR before comparing output.

## Allocation windows and GC memory in hzstd (2026-11-23; the user's go: "Do all of this now")

The user's design: a counter a program registers, counting GC allocations and their bytes (never
arena suballocations), several of them may overlap; and a second function on the same mechanism
that panics in the allocation itself once a count or a byte limit is passed, so the trace names the
offending allocation. Names (user): `sys.traceAllocations` (more features later),
`sys.limitAllocations`. Scope per task (user). "GC_malloc should have never been used, the allocator
interface exists for this; in hzstd prefer raw malloc over the GC whenever possible" (user).

- **A-1. One place calls the collector's allocation functions** (`hz_gc_malloc`, `_atomic`,
  `_realloc`, `hzstd_uncollectable_allocate` in hzstd_memory.c): every GC block counts there. The
  profiler's hook stays in the public entry points, which know the allocation's kind; the arena's
  own blocks still bypass it (it reports its create and chunk events itself) but not the count.
- **A-2. A window counts every GC block with the bytes asked for**: arena chunk headers too, which
  the profiler leaves out as bookkeeping. Realloc counts as one allocation of its new size.
- **A-3. The windows are an array per task** (`hzstd_task_t.alloc_windows`, malloc memory; a thread
  running no task has a thread-local one), a window is its index. The first version kept each
  window in the caller's frame; the compiler rejects inline C in a function with an `immediate`
  parameter (H7196), and a recovery would have read windows in unwound frames. A recovery frame
  saves the depth; `HAZE_ATTEMPT` restores it before anything else can allocate.
- **A-4. Nothing is counted while no window is open**: one relaxed load of a process-wide count of
  task windows and one thread-local load.
- **A-5. A limit that trips is spent** (set to none), so the panic report and code recovering
  inside the window do not trip it again. The innermost window past a limit is the one reported.
- **A-6. The watchdog opens a limit of 0 for its whole life**: its "no GC memory" rule is enforced
  (proven: putting back the arena print panics on the watchdog thread at that allocation).
- **A-7. libuv handles stay uncollectable** (section 8.2, rule 1), now through
  `hzstd_uncollectable_allocate`: a sleep is one allocation of its timer. Embedding the timer in
  the task was rejected: a killed sleeping task would then be kept alive only by libuv's links
  until the close callback. `sched_t` goes the same way; single_instance's mailbox is static
  memory (scanned, no allocation); regex replacement builds in malloc memory and makes one GC
  string at the end.
- **A-8. The old probes moved**: `GC_get_total_bytes` (user: "zero requirement", an old hack for
  rough process usage) is gone from every test, and `claude.totalAllocatedBytes` with it; the
  testsuite cases that counted through the profiler (minus one for the profiler object) count
  with `sys.traceAllocations`. Tests that check the profiler's own events (arena labels, list-dir
  chunk events, allocation markers) and the per-kind tally in element-memory-tests keep the
  profiler hook. Process memory introspection (how much the app uses, GC against malloc) is
  needed, later, as a feature of its own (user).
- **A-9. Found by the exact counts**: a task's first stackref scope makes its slot table (64
  bytes, once per task); the old bytebuffer count missed it because constructing the Profiler had
  opened a scope before the window.
- **A-10. The stall trace deduplication stays by stack hash** (section 10); its case looked at the
  clock every step, so most traces were caught inside `time.now()` and counted as another stack
  (3 reports instead of 2 on Linux). The loops looked at the clock every million steps. Superseded by
  R-7 (a stall's place), with the plain loop back in the test.

## Crash and stall reports, and what Haze can reach (2026-11-23)

The user's rules: memory Haze code can reach is GC memory, or built so that no reference to it can
exist (access yields values); malloc memory never reaches Haze, has an owner that frees it, and shares
no code with the managed structures; a dynamic array is GC memory by definition. f72b0247 and
aed214a9 broke them: hand-built dynamic arrays in malloc memory for the Windows stall trace and panic
worker, the panic info within reach of Haze through `recover e` (the Linux panic worker and
`sys.buildStacktrace` did the same before). The user, on delegating the stall identity: "It must all
make sense and be easy for users to understand what is going on."

- **R-1. A raw report** (hzstd_types.h `hzstd_raw_report_t`): what the panic worker and the stall
  watchdog record of a stack, plain values in fixed storage (128 frames, 64 KiB of names and files,
  a 4 KiB message), no GC memory, no malloc, no pointer into anything. Its own code
  (hzstd_runtime.c "Raw reports"): no dynamic array.
- **R-2. Where it lives.** A panic a task can recover from, and `sys.buildStacktrace`, are reported
  into the record of the thread's scheduler (malloc memory owned by the scheduler, made with it);
  a crash nothing recovers from into the worker's own static record, printed from there; a stall
  into the watchdog's static record.
- **R-3. Haze gets GC copies only, made by the task.** The recovery copies the report into
  `task->panic_info` as its last step, after the recovery frame is popped (a failure while copying,
  out of memory or an allocation limit, goes to the next frame out instead of recovering into the
  same frame again); `hzstd_build_stacktrace` copies after releasing the panic gate. The copy (about
  2N+3 GC allocations for N frames) counts against an enclosing `sys.limitAllocations` like any of
  the task's allocations (user, 2026-11-24). A sequence
  number in the record, written into the recovery frame before the longjmp, is checked at the copy:
  a defect that let another request write the record in between (a requester taking another one's
  response, which the protocol now rules out) fails loud instead of handing out the wrong report.
- **R-4. Printing without GC memory**: the printers work on plain frame lists (shared by GC and raw
  reports; no array code), naming each frame into a fixed buffer for a raw report.
- **R-5. A message is cut at the record's size and says so** (" (message cut)"); before, messages
  were cut at 1023 bytes without a word.
- **R-6. The panic message is a view** while the worker runs (the panicking thread waits inside the
  panic function, its stack intact); the worker copies it into the report.
- **R-7. Stall identity** (left to me by the user): a stall's place is the stack from the innermost
  function mangled with a module outwards (`_HNHM...`: the program and every library outside core,
  hzui and sdl included); core's (`_HN4time3nowEv`), the runtime's and the system's frames below
  do not count. A loop caught inside a library call outside core is another place than one caught
  in its own code: the stall shows wherever the program is (user, 2026-11-24). The trace is printed
  once per place; a stall at a place seen before is one line naming it. Supersedes A-10's stack hash.
- **R-8. One panic worker on Windows** however many threads call `hzstd_setup_panic_handler` (the
  profiler's threads do): a second worker and semaphore pair orphaned a panic in flight, as Linux had
  found. Windows also kept its recovery target only in the global another panic could set after the
  worker opened the gate: now a local, and the worker writes the report's sequence before opening it.
- **R-9. Another thread reads a stopped stack from `fiber_readable_from(sp, top)`** (fiber.h), never
  from sp. On Windows a thread stopped between a prologue's `sub rsp` and its first store has its sp
  in the growth guard page; a read of that page from another thread raises
  STATUS_GUARD_PAGE_VIOLATION in the reader and leaves the stack without its growth guard. Seen as
  the overflow case ending with 0x80000001 and no output: the stall watchdog's copy, 8 of 1100 runs
  (0 of 1000 after); the GC push hook read the same way. The fiber library owns the stack's layout,
  so the rule and its test live there (test `readable-from`, mutant `win-readable-guard`).
- **R-10. Stall cases spin on the watchdog's own measure when they must warn**
  (`sys.timeSinceTaskSwitch`, the CPU time a stall is judged by) and on the wall clock when they must
  not: a wall-clock spin gets less CPU time than it lasts on a loaded machine (once per place under
  ten busy loops: 38 of 60 runs failed before, 0 of 60 after).

## Stage 4: locks, flags, suspension limits (2026-11-23, lenovo-yoga; the user's go: "ok yes to all, go")

The API was agreed in chat first (contract section 2, "Locks, flags and waiting"): one Mutex type
with `lock`, `lockWhen`, `waitUntil`; `sys.Flag`; `sys.joinAll`; `sys.limitSuspensions` and
`sys.traceSuspensions` with the allocation windows' interface, counting every call that can
suspend (user: "2a", "full tracing"); no locks in computeds (user). Decided while building:

- **S4-1. One wait queue for every way to wait** (`hzstd_wait_queue_t`): a future's waiters, a
  mutex's lockers and condition waiters, a flag's waiters. A task records the queue it waits in and
  why (`waiting_in`, `wait_reason`, replacing the future-only `waiting_on`), so the kill path, the
  profiler's "why the run ended" and the waking code each have one path. The profiler gets three
  reasons: lock (6), condition (7), flag (8).
- **S4-2. A Mutex is a C core plus an opaque ref struct** holding its pointer, like `Future`; its
  methods are not `mut` (they guard data, they do not change it), and `lock<T>` and `lockWhen<T>`
  are generic over the body's value (a `() => void` body works).
- **S4-3. The lock is handed over in order.** Releasing gives the mutex straight to the oldest
  waiter (it holds it before it runs again), so a task that comes later can never overtake it.
  Rejected: waking the waiter to compete for a free lock (barging), which breaks "in the order they
  asked".
- **S4-4. Every lock call that holds a mutex is an entry of the task's held list**, a reentrant one
  too, so a recovery or a kill releases exactly the holds of the code it discards. Eight entries
  live in the task (GC memory, scanned); more go to a scanned overflow array, made on the ninth
  nested hold (one counted GC allocation). Scanned, because a recovery's longjmp drops the frames
  that referenced the mutexes, and in stage 5 another thread can start a collection at any time.
- **S4-5. lockWhen and waitUntil.** A task whose condition does not hold becomes a watcher and lets
  go of the lock. When a lock region ends, every watcher queues for the lock again (behind the tasks
  already waiting) and re-checks with it held. A watcher whose re-check fails lets go without waking
  the others: a check changes nothing, and waking them would let two false conditions wake each
  other forever. Consequence, written in the doc comment: a condition must not change data. The
  condition runs in a suspension window of limit 0 ("a lockWhen or waitUntil condition"), opened
  and closed around each check in Haze.
- **S4-6. lockWhen/waitUntil on a mutex the task holds panics**: its condition could only be
  changed by the task itself, which is waiting.
- **S4-7. Poisoning.** A mutex is poisoned when a recovery or a kill releases a hold of it. The
  message names how (a panic, or the task's kill) and where the poisoned region's lock call was. A
  reentrant lock of a poisoned mutex panics too ("every later attempt", C560); a panic in a
  condition poisons like one in the body (it is inside the region).
- **S4-8. The kill path** takes the task out of its wait queue, gives back a mutex handed to it that
  it never ran with (unpoisoned: nothing of it was touched), and releases and poisons every hold.
- **S4-9. Suspension windows are built like the allocation windows**: an array per task (malloc
  memory), a window is its index, the recovery frame saves the depth and restores it, a tripped
  limit is spent. Their own array, not shared with the allocation windows: a computed or a condition
  opening a window must never send allocations to the slow path.
- **S4-10. Where suspension points are counted**: first thing in each entry that can suspend
  (`hzstd_task_yield`, the yieldAfter slow path, `hzstd_task_sleep_ms`, `hzstd_future_wait`,
  `hzstd_mutex_lock` unless reentrant, `hzstd_mutex_lock_when`, `hzstd_flag_wait`), once per call:
  lockWhen counts once however often it re-checks. Real suspensions and their length are counted in
  `hzstd_task_suspend`, which every suspension goes through, with a clock read only while a window
  is open. `seconds` is wall time from leaving the CPU to running again.
- **S4-11. sys.yieldAfter stays one load and one compare.** It compares against a per-thread
  `yield_gate` instead of `running_for`. The gate is `running_for` while no window is open, and
  +infinity while the running task has one, so that every call reaches the slow path and counts.
  Invariant: only the task's own thread writes +infinity (a window opens, or a task with windows is
  switched in) and lifts it (its last window closes, or another task is switched in); the watchdog
  only replaces a finite gate, by compare and swap. `sys.timeSinceTaskSwitch` reads `running_for`,
  which is never forced.
- **S4-12. Computeds need no window.** The reactive core already records, per task, the computed
  being evaluated (`reactive.evaluating`), and the recovery frame already restores it; a suspension
  point panics while it is set. That covers watchers' getters (computed nodes) and code a computed
  calls; a watcher's callback runs after the evaluation and may suspend (the user's pattern: a
  watcher locks the shared resource and copies it into a cell).
- **S4-13. Global initializers and cleanup need nothing today.** Module globals are emitted as C
  static initializers (CodeGenerator.ts, `loweredGlobalVariables`): no Haze code runs in them, so
  nothing in them can suspend or spawn (C571). A kill runs no Haze code (C557); the public cleanup
  API does not exist yet.
- **S4-14. A Flag is a manual-reset flag**: `set()` wakes every task waiting at that moment, which
  then return without re-checking, so a `set()` followed at once by `clear()` still wakes them (no
  lost pulse). `set` and `clear` are `mut fn` (a write, as for reactive cells, S0-11, and
  `Future.complete`); `isSet` and `wait` are not.
- **S4-15. sys.joinAll** joins in order and panics naming the index of a future that has no value.
  It needed a compiler fix: **S4-16. A generic parameter is deduced through a generic struct
  type** (`fn f<T>(b: Box<T>)` with a `Box<int>`): `collectGenericDeductions` (Elaborate.ts)
  matched arrays, slices, callables and reactive types, never structs, so `sys.joinAll(futures)`
  with a `[]Future<int>` failed with H7169. Same struct (`originalCollectedSymbol`), each type
  argument deduced in turn. Test-first: cases_generic_struct_deduction.hz, red before.
- **S4-17. No zero-only shorthand** (the user left it open): `limitAllocations` has none either,
  and `{ count: 0 }` reads clearly. `SuspensionLimits.count` is required.
- **S4-20. Fixes from the independent review (2026-11-23, each test-first, seen red in
  cases_sync.hz "what panics"):**
  - A hold is never half taken: `hzstd_held_reserve` makes room in the held list (it may allocate,
    so it may panic: an allocation limit, no memory) before anything of the mutex changes, also
    before waiting for it; recording the hold never allocates. Before, a panic there left a depth
    or an owner that nothing released (`holdAllocationFails`).
  - yieldAfter in a computed panicked only once it had run long enough to reach the slow path: the
    yield gate is closed while a computed is evaluated too (`hzstd_yield_gate_refresh` where
    `reactive.evaluating` changes: the outermost evaluation, the recovery path), so S4-12's
    "computeds need no window" holds for every suspension point (`computedYieldAfter`).
  - A condition that poisons its own mutex (a recovered panic in a reentrant lock) and does not
    hold waited forever: `hzstd_mutex_wait_change` panics on a poisoned mutex
    (`poisonedInCondition`).
  - A runtime region's window (a lockWhen condition) is never spent: a condition recovering from
    its own suspension panic could then really suspend (`conditionRecovered`).
  - Not changed: `yieldAfter(+infinity)` and `yieldAfter(NaN)` never yield, so they are no
    suspension points and pass a limit of 0 (written in hzstd_sched.c).
  - joinAll's two messages differ ("was killed", "never ran"), so the tests tell them apart.
- **S4-19. Left for stage 5** (an independent review, 2026-11-23): the mutex and flag cores and the
  wait queues are not synchronized, a waiter of another thread would be pushed into that thread's
  ready queue directly, and `hzstd_mutex_wait_change` lets go of the lock and then queues the task
  as two steps; with threads each needs the core's own lock (and the inbox plus `uv_async_t` of
  contract section 5.1) or wake-ups get lost.
- **S4-18. Tests and demos.** testsuite/src/cases_sync.hz (exclusion, order, reentrancy,
  conditions, flags, joinAll, every counted point, nesting, recovery, spent limits, and every panic
  with its message, kill poisoning observed from an `atexit` stand-in as in cases_tasks.hz);
  examples/async (`./run`, `./run <demo>`): mutex, condition, flag, join, limits, poison.

## Stage 5: threads and the crossing rule (2026-11-24, lenovo-yoga; the user's go: "go stage 5")

Claims read before the stage: C141 to C202, C263 to C280, C449, C461 to C467, C478 to C499, C511,
C518, C572, C579 to C584, C591 to C604. Already built by earlier stages: C280 and C261 (a stackref
carries its owning thread, stage 2), one scheduler with its own libuv loop per thread (stage 3),
task-local storage (TL-1 to TL-7), `private` members (S0-17), the `tasklocal`/`global` keywords
(S0-20). Work runs on branch `async-stage5` in two lanes (runtime R, compiler C) and is merged into
`async-runtime` only when the whole stage is green.

### The crossing rule (C147, C264, C274 to C277, C462 to C467, C591 to C603)

- **S5-1. One function decides whether a type crosses threads**, with the reason when it does not
  (the chain of members down to the culprit, named in every error). A type crosses when:
  - a primitive value: the integer and real families, `bool`, `str` (immutable), enums, `none`,
    literals. `cptr` and the C string pointer types never (C273, C274); `Regex` never until it is
    shown to be immutable and thread safe (conservative);
  - an atomic primitive (`atomic int`, S5-6): crosses;
  - a value struct: every member crosses;
  - a reference to a struct (`ref`, `mut ref`, or a ref struct's default): only to an `atomic` struct
    (its members are atomic, const or unsafe by S5-7; its generic arguments must cross, S5-8) or to
    an `unsafe crossthread` struct; or when the reference is to `const` data, which is deeply const
    (C603) and crosses when its members cross as const;
  - `stackref` anything never (C264, C277);
  - a dynamic array `[]T`: only `atomic []T` (S5-9) or `const []T`; a fixed array when its element
    crosses;
  - a union: every variant crosses;
  - a closure value: only when its type is a `crossthread` closure type (C592, C594, S5-4); a plain
    function value (no environment) crosses (it reads the new thread's own globals, C604);
  - reactive, shallow-reactive and computed values never (they belong to one thread's reactive
    state);
  - everything else is decided by the rules above through its members: `TypeErasedBox` fails on its
    `cptr`, a plain `Arena`, the context, loggers and allocators fail on their members.
  Recursive types are checked coinductively (a type being checked is assumed to cross; the answer is
  the conjunction). Generic code is checked where it is instantiated.
- **S5-2. Where it is applied (C464, every path):** converting a value to a `crossthread` closure type
  (its environment, every parameter type and the return type must cross: a crossthread closure is
  called on another thread with arguments from the caller and hands its result back); a type
  declared `crossthread` (must pass, checked at the declaration); the element type of `atomic []T`
  (C193); the members of an atomic struct (S5-7); `global let` and `global const` (S5-12).
  `thread.spawn` takes `crossthread () => T`, so its lambda, every capture and the result type are
  checked at the call (C148, C276, C467); a future crosses only when its value does (C600, by
  S5-8 on `Future<T>`). Tasks of one thread need no check (C217).
- **S5-3. Queries (C278):** `T.crossesThreads`, `T.isAtomic`, `T.capturableByTask` (no stackref
  anywhere in it: what an escaping closure may hold). Resolved next to `T.isOpaque`.
- **S5-4. `crossthread` (keyword: contract section 2, user 2026-11-17; Axiom C595 still open).** On a
  struct: it must pass S5-1 (a promise checked by the compiler). On a closure type:
  `crossthread (x: int) => str`, also in aliases; only closures whose environment, parameters and
  result cross convert to it (C594). `unsafe crossthread` on a struct: the author promises the
  struct is thread safe (a wrapper of a self-synchronizing C handle: wgpu objects, hzstd's own
  mutex, flag and future cores); nothing inside is checked (C171). Not on closure types.

- **S5-5. The atomic box and the atomic arena (C487, C488, C493 to C495, C581):** `AtomicTypeErasedBox`
  holds only atomic values (its constructor requires `T.isAtomic`) and crosses; it is put into each
  thread's own user box to share it. `AtomicArena` takes a lock for every allocation and crosses; a
  plain `Arena` fails S5-1 on its members (C493). Growing allocations never live in an arena (C581;
  checked, not changed).

### Atomic types (C165, C170, C172 to C174, C189 to C193, C599)

- **S5-6. Atomic primitives:** `atomic` before an integer, real or `bool` type (C599), allowed as a
  struct field and as a global's type only (a copied atomic value shares nothing, so as a local,
  parameter or result it would only mislead). A read loads, an assignment stores, `+= -= *= &= |=`
  and `++ --` are one atomic read-modify-write; `exchange(v)` and `compareExchange(expected,
  desired): bool` are built in. C11 `_Atomic`, sequentially consistent. `x = x + 1` is two atomic
  operations: a logical race, allowed (C143).
- **S5-7. Atomic structs:** `atomic` is a struct modifier and needs a `ref struct` (copying a value
  would read unsafe members without their mutex). Every field is atomic (an atomic primitive, an
  atomic array, a reference to an atomic or `unsafe crossthread` struct), `const`, or `unsafe`.
  An `unsafe` field must be `private` (C173) and its type is not checked: its author promises it is
  accessed only under a mutex the struct's methods take (C172). `unsafe` is a field modifier only.
- **S5-8. An atomic struct crosses when its non-unsafe fields and its generic arguments cross** (the
  generic arguments are its elements, C193). So `Future<T>` (atomic, its result an unsafe field)
  crosses exactly when `T` does (C600), and a future of anything still exists for one thread's tasks.
- **S5-9. Atomic arrays (C189):** `atomic []T`, where `T` must cross (C193). Every operation (index
  read and write, push, insert, remove, pop, clear, length, iteration steps) takes the array's lock,
  a stage 4 mutex core (C151: waiting suspends the task; each operation is a suspension point).
  `arr.lock(() => ...)` holds it for a callback, inside which the same operations run (C180, C182,
  reentrant C184). Only an array literal converts to `atomic []T` (it is the only array nothing else
  references, as C146 says of struct literals); `atomic []T` never converts to `[]T`. The lock is a
  field of `hzstd_dynamic_array_t` (NULL for plain arrays), set when the literal is made atomic.

### Threads (C148, C479, C518, C572, C604; contract sections 2 and 5)

- **S5-10. `thread.spawn<T>(body: crossthread () => T, options: thread.SpawnOptions = {},
  location)`: `Future<T>`.** The only option is `stallWarning: bool = true` (the stall warning names
  it, C290 to C292); no stack size option (user, 2026-11-23, S5-R4). The new OS thread (registered
  with the GC) gets its own scheduler and loop, a blank context with the stdlib defaults (C479),
  every per-thread global at its initial value (C518, S5-11); `body` is its first task; the future
  completes when `body` returns, even while other tasks of that thread still run (C572). The thread
  ends when nothing on it is pending (C236, C434); the process ends on exit or when every thread has
  ended (C237): the main thread waits for the others before returning the exit status.
  stdlib/core/src/thread.hz holds the `thread` namespace (its old commented-out draft goes:
  superseded).
- **S5-11. Cross-thread wake-ups:** every scheduler has an inbox (a locked list of tasks to ready)
  and a `uv_async_t`; readying a task of another thread pushes it there and calls `uv_async_send`.
  A scheduler drains its inbox only between tasks, so a task readied by another thread before it
  finished suspending is never run twice. The future, mutex and flag cores and their wait queues
  each get a lock (S4-19), held for the few instructions of a state change; `hzstd_mutex_wait_change`
  queues and releases as one step. A thread with nothing ready blocks in its loop while another
  thread could still wake it; the deadlock panic stays for a process with one thread.
- **S5-12. Globals (C196 to C202):** a module-level `let` exists once per thread: per-thread blocks
  in `hzstd_thread_t`, the same scheme as TL-2 to TL-5 with their own index space, made from the
  initial image on first use (C518; initializers are constant images). A module-level `const` stays
  one C global (never written, so once per thread and once per process cannot be told apart).
  `global let` needs an atomic type (S5-6, S5-7, S5-9) and `global const` is const; both must cross
  (C199). `tasklocal` is unchanged.
- **S5-13. `sys.exit`, an uncaught panic and `sys.abort` act on the process:** exit stops every
  thread at its next switch (each scheduler is woken), and an uncaught panic on any thread prints,
  cleans up every thread and ends with 255 (contract section 2).
- **S5-14. Future completion across threads:** `complete` stores the result before it settles the
  core, and `join` reads it after the core says it is settled; the core's lock orders the two.
  Before, `complete` settled first: harmless on one thread, a race across threads (found reading
  task.hz, 2026-11-24).
- **S5-15. hzstd's own handles cross by the author's promise:** `sys.Mutex`, `sys.Flag` and the future
  core are `unsafe crossthread` wrappers of their C cores (S5-4); `Future<T>` is an atomic opaque
  ref struct with that core and an unsafe result field (S5-8).

### Runtime lane (2026-11-24, branch stage5-runtime; decided while building, for review)

- **S5-R1. Cross-thread wake-ups: a lock per core, an inbox per scheduler, readying under the
  core's lock.** Every future, mutex and flag core has a spin lock (`hzstd_core_lock`: it gives the
  CPU away after 64 spins, in case the holder was preempted), held for every change of the core and
  its wait queues, and while the tasks the change wakes are readied: a task of the calling thread
  goes into its ready queue, one of another thread into that thread's inbox (a list under a
  `uv_mutex_t`, which the pusher holds across `uv_async_send`). So a waiting task is always in its
  queue or its thread's inbox under a lock, never between them; the kill path relies on that. A
  scheduler drains its inbox only at the top of a loop turn, between tasks, and only the task's own
  thread changes its state (READY when drained). A task keeps `waiting_in` until it resumes
  (`in_queue` says whether it is still linked), so a kill that takes the queue's lock knows a push
  into its inbox is done. A thread that ends first takes every task out of its queue, then drains
  its inbox, then kills (`hzstd_sched_kill_all`), then leaves the scheduler list, and only then
  closes its wake-up handle and loop. Mutex fields only the owner touches (`depth`, `locked_at`,
  `poisoned` while it holds the mutex) need no lock; whether the caller owns it is one atomic load
  (only the owner makes itself the owner or stops being it). The profiler's "why the run ended"
  reads `wait_reason`, which the waiting task sets, not `waiting_in`, which another thread may be
  changing. Rejected: pushing into the inbox after the core lock is released (needs an in-flight
  count per scheduler for the kill path); a `uv_mutex_t` per core (Windows' CRITICAL_SECTION needs
  a destructor, cores are GC memory); a lock-free inbox (an append under an uncontended lock, and
  pushes are rare next to local readies). Found while building, test-first: the kill took a task
  that another thread had just taken out of its queue without that queue's lock, so the thread could
  end before the push into its inbox (red under ASan with the push delayed 200 us: `uv_mutex_lock`
  aborted on the ended thread's inbox); and the end closed its wake-up handle while an exit
  broadcast could still reach it.
- **S5-R2. When a thread is unwakeable.** A thread is idle when nothing on it is ready, its event
  loop holds no work (the wake-up handle is unreferenced except while idle) and its inbox is empty:
  only another thread can wake it. Whoever makes every live thread idle while no inbox holds a task
  and no exit has begun panics with a deadlock: no code runs anywhere that could ready a task. With
  one thread this is exactly the stage 3 rule and message; with several the message says "every
  task on every thread". Live threads (`g_hzstd_threads_live`): a spawned thread from its spawn
  (counted by the spawner, so the main thread never sees zero in between) until it has ended
  completely; the main thread until its loop ends, and again while its end hook runs. A thread that
  ends wakes the idle ones, which check again. Rejected: a thread blocking forever while any other
  thread exists (a deadlock across threads would hang instead of failing loudly, C419).
- **S5-R3. Per-thread globals reuse the task-local mechanism**, not a parallel one: the same
  descriptor (`hzstd_tl_desc_t`), the same registry type and block lookup (`hzstd_block_slow`) with
  a second index space (`g_tg_registry`), the block table first in `hzstd_thread_t`
  (`global_blocks`, `global_capacity`, as TL-4 has it in the task), `HZSTD_TG_FIELD` beside
  `HZSTD_TL_FIELD`; one emitter in CodeGenerator.ts (`emitStorageBlock`) for both blocks, and
  `storage: "task" | "thread"` on the lowered symbol (was `taskLocal`). HZSTD_TL_ABI_VERSION is 2.
  What is per thread: a module-level `let`. A `const` stays one C global, as does `global let`
  (atomic, lane C) and `global const`. Reading one outside a function is H7248
  (`TaskLocalOutsideFunction`, a message of its own): the same mistake as for a task-local, and
  ErrorCodes.ts is lane C's; integration may give it a code of its own (the code's comment names
  task-locals only). Across modules no module knows another's layout: each module's code finds its
  own block through its own descriptor, and another module reads a library's global through the
  library's functions. Found, not changed (outside this lane's files): a library's exported global
  cannot be named from another module at all (H7105): Collect drops `export` and `extern` on
  global variables (SymbolCollection.ts `collectGlobalDirective`, SemanticBuilder `variableSymbol`
  sets them to false), and Export.ts writes no globals into import.hz; so `extern C let` is a plain
  `let` too and is per thread now (the only one, filesystem.hz `_globalFilesystemContext`, is Haze
  state that is right per thread). Initializers stay C constant images: `let xs: mut []str = [];`
  at module level never compiled (a statement expression at file scope) and still does not.
- **S5-R4. No stack size option** (user, 2026-11-23: it was only meant for small stacks, and with
  8 MiB reserved per task and pages committed as they are touched it is not needed). The runtime
  lane had built `stackSize` (64 KiB to 1 GiB, a stack pool per thread) against that decision; the
  integration removed it again: every task of every thread gets the default stack.
- **S5-R5. The panic gate waits for another thread's report.** A panic while another thread's
  recoverable panic was being reported parked the thread forever (red: 3 of 4 threads parked in
  `hzstd_block_thread_forever` from `hzstd_panic_with_stacktrace`). Now a request waits for the
  gate; it parks only when the report in progress ends the process, or is its own thread's (a
  fault inside the panic path). Linux and Windows the same.
- **S5-R6. The profiler's record with several threads** (docs/profiler-timelines.md P-10). Only a
  thread writes its own buffer: it joins a session at its first event in it (its old record goes,
  its tasks are noted as known, a task it was running when the session began gets a run from the
  session's start with the CPU clock the session's start read for it). A thread that ends during a
  session hands its record over under the list lock. The session's end stops every writer by a
  handshake (`trace_writing` against `g_hzstd_trace_on`, both sequentially consistent), closes the
  run another thread still has open (reason "session", that thread's CPU clock), and merges every
  record. A spawn is noted before the task enters the registry, so a thread joining at its first
  task's spawn does not note it twice. Not done: the sampler still samples only the thread that
  started the session (CPU samples of other threads, P-10's remainder).
- **S5-R7. Future.complete boxes the value, claims the future, stores the value, settles it**
  (S5-14). The claim (under the core's lock) keeps C444's "the first value stays" across threads: a
  second complete panics before it overwrites anything; boxing first means an allocation that fails
  changes nothing. A kill leaves a claimed future to its completer. Red before: a joiner polling
  `isDone` on another thread read no value ("Unreachable code path was reached" in `join`, 8 of 8
  runs with a 520-byte value).
- **S5-R8. sys.exit and an uncaught panic across threads.** sys.exit sets the status (first wins),
  then under the list lock sets every scheduler's `stopping` and wakes it; a scheduler registered
  later starts stopped. Each stops at its next switch and kills its tasks; the main thread waits for
  every thread, runs its end hook (its own flag reset first) and returns the status. An uncaught
  panic on any thread ends the process as on the main thread: the worker prints the report and ends
  it with 255 (or the started exit's status), at once. "The cleanup of every thread" (C227) has
  nothing to run yet: the public cleanup API does not exist (contract section 2). Rejected:
  stopping every thread first (a thread that never switches would keep a failed process alive, and
  the other threads would go on after a failure).
- **S5-R9. A spawned thread's own structures** (`hzstd_thread_t`, the start record) are
  uncollectable GC memory, scanned, freed by the thread when it ends; the spawner assigns the
  thread's id (ids follow spawn order). The new thread sets up its own signal stack
  (`hzstd_setup_panic_handler`, per thread; on Windows its vectored handler is now registered once
  per process: every Haze thread calls the function, and each registration ran the handler once
  more per exception) and its scheduler, then spawns the body as its first task with the default
  settings (C479). Windows: written from the existing win32 code (CreateThread is GC_CreateThread
  there); built and run on Windows 2026-11-27 (W-1 to W-3 below).

### Lane C (compiler): decisions taken while building (2026-11-24)

- **S5-C1. An atomic primitive is a property of its storage, not a type.** `n: atomic int` makes
  the field (or global) atomic; its type is `int`, so a read is an ordinary `int` (S5-6) and no
  rule that compares types has to see through a wrapper. Symbol collection keeps `atomic T` as a
  type modifier; resolving a field's or a global's type (`elaborateStorageType`) takes it off an
  integer, real or bool primitive and marks the place (`VariableSymbol.atomic`, C11 `_Atomic` in
  C). Anywhere else, an alias and a generic argument included, `atomic int` is H7251; `atomic`
  on anything but those primitives and dynamic arrays is H7252; never on a `tasklocal` (only its
  own task reaches it). In an atomic struct, a field holding an atomic array or a reference is
  stored `_Atomic` too, so rebinding the field is one atomic store. Rejected: an
  `AtomicDatatype` wrapping the primitive (reads would need an implicit conversion at every use,
  and every switch over types a case for it).
- **S5-C2. Read-modify-write of an atomic place is a compare-and-swap loop around Haze's own
  arithmetic** (checked overflow stays a panic: running atomically changes no meaning, C449), for
  `+= -= *= /= %=` and `++ --` (post forms yield the old value). `exchange(v)` and
  `compareExchange(expected, desired): bool` are methods of the place (a write: they need what a
  store needs). `&=` and `|=`, listed in S5-6, are not built: the language has no such
  operators. Rejected: C11 `+=` on the `_Atomic` object (wraps instead of panicking).
- **S5-C3. Atomic arrays.** The lock (the `hzstd_dynamic_array_t.lock` mutex core) is made on
  the array's first operation and installed with one compare-and-swap, not when the literal is
  made atomic: an array literal and a constant global image need nothing at creation, and the
  core is GC memory, so a core that lost the race is garbage. Every operation is a function in
  hzstd_array.c that holds the lock; a read copies the element out. A write into an element
  (whole or part: `arr[i] = v`, `arr[i].x += 1`, `arr[i].n++`, `arr[i].n.exchange(v)`) is one
  locked region; the array, the index and the values are evaluated before the lock is taken
  (Lower.ts `lowerAtomicArrayElementWrite`). A loop takes the lock for every step, checks the
  length again and copies the element out, so it ends where the array ends at that step and the
  body runs without the lock (`hzstd_atomic_array_next`). A method that changes its receiver on
  an element would get a pointer into the storage outside the lock: H7261, as is slicing. Built
  in: `length`, `push`, `insert`, `remove`, `pop`, `clear`, indexing, loops; `arr.lock(() =>
  ...)` is `array.lock` in array.hz, the same region as `sys.Mutex.lock` on the array's core.
  Every other function of `array` takes `[]T`, which an atomic array never becomes (H7260:
  `reserve`, `sort`, `map` ...). A bounds error lets go of the lock before it panics (nothing
  changed, so nothing is poisoned); a panic inside `lock` poisons the array like a mutex.
- **S5-C4. `crossthread` is a type modifier resolved like `ref`:** on a closure type, also
  through an alias; on a function type (`->`, which has no environment and crosses already), a
  stack reference closure, or anything else H7253. Part of the callable type's identity, with
  the plain closure's C layout. A closure converts to it when it is made right there (a lambda,
  a bound method) and every capture, the receiver, every parameter and the result cross; a value
  of a plain closure type never does (C592). The same check applies to a crossthread member of a
  union. A crossthread closure converts to the plain closure type of its signature.
- **S5-C5. Declaration checks run once every type is elaborated** (`checkThreadingDeclarations`,
  after the struct method passes): a struct met while its own members are built
  (`next: atomic []Node` inside `Node`) would be judged on half its members. They run per
  concrete instantiation (generic code is checked where it is instantiated): an atomic struct's
  fields (atomic, const or `private unsafe`, H7255, and crossing threads, H7250), a `crossthread`
  struct (it must cross, H7250), atomic array elements (C193), `global let` / `global const`.
  `unsafe` exists only in an atomic struct (H7257) and must be private (H7256), which by S0-17a
  needs `opaque`; an atomic struct must be a `ref struct` (H7254). `crossthread` and `unsafe
  crossthread` together is H7258. An atomic struct's generic arguments are not checked at its
  declaration: they decide whether it crosses (S5-8), as `Future<T>` needs.
- **S5-C6. The crossing rule's details** (src/Semantic/Crossing.ts): only a struct's or an
  array's use says const data (a union's or a primitive's mutability is const by default and
  said nothing about its variants: a union of a value and a plain reference passed as const,
  caught by its test); a struct C defines that declares none of its members (Logger, Allocator,
  UserBox, so the context) shows nothing of what it holds and never crosses unless declared
  `unsafe crossthread` (a C struct that declares its members is judged by them, as
  `hzstd_color_t`); a slice never crosses (a view into storage, possibly a stack array); a plain
  function value (`->`) crosses. S5-1 says the context, loggers and allocators fail on their
  members; in Haze they have none, so this is how they fail.
- **S5-C7. `T.isAtomic`** is true for an atomic array and an atomic struct; an atomic primitive
  is no type of its own (S5-C1), so `typeof(c.n).isAtomic` is false. `global let` needs an
  atomic primitive or such a type (H7259); `global const` is checked as const data. The former H7231 is
  gone (nothing is unavailable any more); `rejectUnavailableGlobalStorage` is now
  `rejectGlobalStorageCombinations`.
- **S5-C8. A compound assignment computes its value in the target's realm** (found by the
  atomic tests: `s.small += 100` on an `i8` field failed a codegen assertion, and the atomic form
  truncated the value in C). The value converts implicitly to the target's type, so a literal in
  range and a narrower integer work and anything else is H4001.
- **S5-C9. Module interfaces write `const` on const members** (Export.ts wrote none, so every
  const member lost `const` in the consumer: an atomic struct's const field was H7255 there,
  found by the module test of cases_crossing.hz). The threading modifiers, `unsafe` and
  `atomic` fields are written too.

### Integration (2026-11-26, lenovo-yoga; the user's go: "integrate stage 5 and remove stackSize")

- **S5-I1. The future's core is an opaque `unsafe crossthread` value struct in a `private const`
  field** (`_FutureCore`, task.hz), the result a `private unsafe` field (S5-15). An atomic struct's
  field is atomic, const or unsafe (S5-7); a const field must cross, which the C core does by its
  author's promise (it locks itself, S5-R1). Opaque with a private pointer, so it always holds a
  real core: a public `raw: cptr` let any pointer cross in it (review, 2026-11-26). Its methods
  (`state`, `wait`, `claim`, `settle`, `spawnTask`, `spawnThread`) are the only way to the core,
  compiled once in stdlib/core; the `ffi.hzstd_future_*` functions are no longer exported.
  Rejected: `private unsafe core: cptr` (unsafe promises access under the struct's mutex, which is
  not what makes the core safe); a ref struct wrapper (one more allocation per future).
- **S5-I2. Nothing runs on a new thread without a crossthread check.** `thread.spawn` takes
  `crossthread () => T` and builds the closure the new thread runs (completing the future) itself,
  passing it to `_FutureCore.spawnThread(run: crossthread () => none, ...)`, the one entry point.
  A first version kept that closure plain inside a Future method: the review showed safe code
  could call that method (or the exported thunk function) with any closure and share plain data
  across threads. The closure cannot be built inside a Future method: methods are elaborated for
  every instantiation, so the check rejected every `Future<T>` whose T stays on its thread (the
  alias `Future<Plain>` alone failed). In thread.spawn it is checked per call. Cost: when what the
  thread returns does not cross, the error is this closure's (its capture `me`, the future of the
  result) inside the stdlib's import.hz, not at the caller's lambda: an error inside a generic
  function's body is reported before the call's own argument (ledger). A capture that does not
  cross is reported at the call.
- **S5-I3. The atomic arena locks with the cores' spin lock, only to bump and to install a chunk**
  (hzstd_memory.c "Atomic arena"). A chunk is made outside the lock, since making one can panic (an
  allocation limit fires inside the allocation that crosses it, memory runs out) and a panic must
  never leave the lock taken; a chunk made while another thread installed one with room is never
  linked and becomes garbage. A made chunk always has its own header; the chain's inline first
  header is filled (copied) only under the lock. Under contention a chunk sized for one state may be
  installed in another, so chunk sizes follow the policy only approximately; the usage
  (`bytes_in_use`) stays exact, and a chunk that lost the race still counts in allocation windows
  and limits (it was allocated). The struct starts with its `hzstd_arena_t`, so the allocator's ctx
  is an arena for either kind. Rejected: a mutex core like atomic arrays (every allocation would be
  a suspension point, breaking suspension-free regions); a `uv_mutex_t` (needs a destructor, the
  arena is GC memory); holding the lock across the chunk allocation.
- **S5-I4. AtomicArena and AtomicTypeErasedBox are `opaque unsafe crossthread` structs with private
  fields** (memory.hz). Opaque so the promise holds: a non-opaque AtomicArena could be built around
  any allocator (a plain arena's included) and carry it across threads. AtomicTypeErasedBox has no
  `set` (it never changes after it is made, so the promise needs no lock) and asserts at compile
  time that T is atomic and crosses (`static_assert(T.isAtomic && T.crossesThreads)`; atomic alone
  let `Future<Plain>` in, review); like TypeErasedBox it takes its type argument explicitly
  (`AtomicTypeErasedBox<Stats>(stats)`: a generic constructor's argument is not deduced).
  `Alloc.atomicArena(options)` makes one; `measure()` reads under the lock.
- **S5-I5. A per-thread `let` read outside a function is H7262** (`ThreadGlobalOutsideFunction`),
  H7248 is the task-local's again (S5-R3 left one code for both).
- **S5-I6. Shared data in the tests and demos moved to what crosses**: counters to atomic structs,
  arrays to atomic arrays, and a work queue to an atomic struct whose `private unsafe` fields are
  touched only under its mutex (C172): an atomic array's every operation is a suspension point
  (S5-9), so a `lockWhen` condition cannot read one; a mutex-guarded unsafe field it can. The
  mutex field is `private` (any thread could store another mutex over a public one, review);
  `const` is not possible, it would make the mutex itself const data (readonly fields: C554). A thread
  returns an array it built only as an atomic array (a plain one never crosses, and only a literal
  becomes atomic).
- **S5-I7. Merge of main (0dfc0cf5):** the branch's raw-report stack walk on Windows stays and calls
  dbghelp's `...W` functions, converting names into static UTF-8 buffers under the dbghelp lock
  (nothing allocated); main's walk that built arrays is superseded. Windows CPU samples are relative
  to `timelineRef` like everything else on the timeline. main's new cases follow the branch's rules
  (S0-1: writes need `mut`).
- **S5-I8. A method called on an atomic array's element gets the copy in a temporary**
  (Lower.ts `isAtomicArrayElementRead`): the element is read as a copy, an rvalue, and
  `arenas[r].measure()` or an `operator as` on it took its address, which C rejects (lane C's
  lowering, found by the first-chunk race case). Only that intrinsic is matched: a call result in
  general is no rvalue in C when it is a macro over storage (a stackref dereference), and a copy
  there would make a `mut` method change the copy.
- **S5-I9. `sys.cpuCount()` counts the CPUs the program may use, never the hardware's** (user,
  2026-11-27: "the number of CPUs available in an abstract sense of executing code, i.e.
  virtualized and limited as applicable", "how many cores you can use to get true parallelism";
  no Axiom round, user). Linux: the CPUs of the calling thread's affinity (a cpuset is part of it),
  lowered by the lowest CPU quota on its cgroup or any cgroup above it, v2 `cpu.max` and v1
  `cpu.cfs_quota_us` over `cpu.cfs_period_us` alike, found through /proc/self/cgroup and
  /proc/self/mountinfo (the first mount of a hierarchy that holds the cgroup). Windows: the
  process's affinity (every processor when its threads span groups), lowered by a hard cap of the
  job it is directly in (a job around that one is not read); written from the documentation,
  built and run on Windows 2026-11-27 (the affinity and job-cap cases pass). A quota is rounded up so that all of it gets used (1.5 CPUs count as 2: the
  easiest rule that keeps every CPU of the quota busy). At least 1. Read anew on every call,
  since affinity and quotas can change while a program runs; it costs a few file reads. A
  quota file that is not there is no quota; any other failure to read one, or content the
  kernel never writes, panics. Tests: the affinity limited to 3 CPUs, real quotas under
  `systemd-run --user --scope -p CPUQuota=...` (no privileges; with Delegate=yes the case
  makes a cgroup of its own below the scope), and made-up trees for v1, hybrid and container
  layouts through `hzstd_cgroup_cpu_limit`, which takes the file paths.

### Windows verification (2026-11-27, tailoryoung; the user's go: "go, verify stages 4 and 5 on windows")

- **W-1. Startup waits for the stall watchdog's thread** (`hzstd_watchdog_start`, both platforms).
  BDWGC registers a thread it starts on that thread, before the body runs, and the registration
  allocates on the GC heap (its record of the thread, 1392 bytes on Win64). Not waited for, it
  landed in main's first moments: the idle case of cases_runtime_own_threads.hz failed in one of
  two Windows gate runs, and 31 to 35 of 100 direct starts of that program allocated while idle;
  0 of 100 with the wait. The watchdog's thread body triggers a semaphore first thing, the start
  waits for it, as `hzstd_setup_panic_handler` does for the panic worker. The case stays one run
  (a race detector): started as children of a Haze program the race almost never shows (0 of 300).
  Linux built and run in WSL on the same tree: the gate 924 of 925 (the one failure, the cgroup quota
  case, needs a systemd user bus that WSL sessions here do not have), thread-stress.sh exact.
- **W-2. A bun test comparing a program's stdout turns CRLF into LF** (scripts/directory-order.test.ts):
  Windows' text-mode stdout ends every line with CRLF, as framework.hz already handles.
- **W-3. cases_threads.hz's library-globals case reads `counter.hit("d")` into a `let` before the
  f-string**, as its thread half already did. In one f-string the two calls are arguments of one C
  call, whose order C leaves open (right to left on Win64: the evaluation-order ledger entry,
  cases_evaluation_order is its Windows XFAIL); the case is about per-thread globals.

## Stage 6: windows, frames and the standard library (2026-12-17, lenovo-yoga; the user's go: "ok go now")

Stage 6 of `docs/async-implementation-plan.md` (rewritten 2026-12-17). Branch `async-stage6` in
`.claude/worktrees/async-stage6`, merged into `async-runtime` per finished part. Entries marked
**[design]** are decided and not built yet; the mark goes when they are built.

### Part 1: runtime work that needs no window

- **S6-1. Priorities.** A task's priority is an integer 0 to 255, higher runs first
  (`hzstd_task_t.priority`, uint8). The ready queue is one FIFO list per level plus a 256-bit
  occupancy bitmap (four uint64 words, highest set bit found with clz), so a push and a pop stay
  O(1). Within a level, first ready first (the user, 2026-12-16), so an input event readied before
  "frame ready" reaches that frame. The loop's batch is the number of tasks ready when it starts,
  popped highest level first; a task readied at a higher level during a batch runs before the lower
  ones still waiting (a lower level waits while a higher one is ready). Wait queues of futures,
  mutexes and flags keep their request order; priority only orders the ready queue. Levels:
  `task.priorityStandard` 64 (main, a thread's first task, everything by default),
  `task.priorityEvents` 128 (frames, input and window events: part 2 passes it where windows and
  their handlers are registered, so a program can choose another), `task.prioritySignals` 255
  (C441: signal handlers run at the front). `task.spawn(fn, { priority })`: `priority?: int`,
  absent means the spawner's own (a task spawned while a frame is drawn is frame work; with the
  standard level a frame's helpers would wait behind background work), outside 0 to 255 panics.
  No priority inheritance through locks (the user, 2026-12-16). Rejected: a sorted list or heap
  (O(log n) per switch for no gain at a handful of levels), fewer fixed levels (the user wants
  numbers programs can move, e.g. frames at 100 under 15 levels of their own).
  Built 2026-12-17 (lane S6-1); the three constants are `export const comptime` in `namespace
  task`, readable from every module since constants cross modules (996d089f). Also settled
  without the brief: the end hook task of `main` starts at
  the standard level, and waiters a future readies together are all ready at once and run by level
  (the wake order is the request order, the run order is the ready queue's).
- **S6-2. Event registrations (C378, C531).** What runs code on an event later (a
  watcher, a signal handler, part 2's window handlers) records at registration an
  `hzstd_event_registration_t`: the registering task's thread, a copy of its settings
  (`hzstd_context_settings_t`) and its priority, in GC memory. `hzstd_event_spawn(registration,
  entry, arg)` spawns the event's task on that thread from C with those settings and that priority,
  background unless the caller says so (an event is work; signal handlers are background, S6-7), and runs no Haze code (C384). Only the registration's own
  thread calls it; another thread asks that thread through its inbox (S6-7).
- **S6-3. A reactive write runs no code** (the user, 2026-12-16 and 2026-12-29; incident
  rx-watch-inline-scheduler). The computed node's scheduler closure and its delivery (the
  pending-effects list, `delivering_effects`, `write_depth`) are gone. A node is plain, or a
  watcher's (`node->watch`, a `hzstd_watch_t`: spawn or queue watcher). When marking turns a
  watcher clean to dirty and it is not owed a job already, paused or stopped, the marking itself
  triggers it: it links the watcher into a list through the watcher itself, a queue watcher into its
  queue, a spawn watcher into its thread's pending list (`watch_spawn`). The marking walk never
  allocates and never panics. After the walk the write spawns the pending list's tasks, since
  spawning allocates and may panic (`sys.limitAllocations`): a watcher leaves the list only once its
  task exists, so a panic there leaves the graph fully marked and the rest pending, and the next
  write on the thread, or the top of the scheduler's next turn, spawns them. No watcher is lost,
  none is spawned twice. The loop does not end while a watcher is pending. `hzstd_watch_trigger` is
  the one step of marking and resume. Owed is cleared when the job begins (the task's entry, or the
  queue's pop), before the getter runs, so a write during the job triggers the watcher again: one
  pending job per watcher (coalescing), never a lost write. A popped job that is never run leaves
  its node dirty, so its watcher is not queued again until that job ran.
  A panic restore (`hzstd_reactive_restore_state`) marks too and triggers the same way, except a
  watcher whose own getter is running: that one would recover the same panic again at once, so it
  waits in `watch_deferred` for the thread's next write (what delivery did before).
- **S6-4. `rx.watchBySpawn(getter, callback, options)`** (name: the user, 2026-12-17; for
  frameworks, not everyday user code): the job runs as its own task with the registering code's
  context settings and priority (S6-2), on the registering thread, a foreground task, started when
  the writer suspends (C384). `immediate`, `deep`, `once`, cleanups, stop/pause/resume keep their
  meaning; the getter's first evaluation and an `immediate` callback run in the registering call.
  One watcher's jobs never overlap: while one runs (the immediate callback counts), a write only
  marks it owed and its end spawns the next. `once` is used up when the callback is entered. A
  paused watcher leaves the list it waits in and calls nothing, also from a task already spawned;
  resume triggers it if its node is dirty. A stopped watcher calls nothing. A panic in the job is
  the task's uncaught panic (C227).
- **S6-5. `rx.watchByQueue(queue, tag, getter, callback, options)`** (name: the user):
  `rx.WatchQueue<Tag>` is a ref struct its owner makes and drains; nothing global. A write links
  the watcher into it (S6-3); `queue.pop(): rx.QueuedWatch<Tag> | none` takes the oldest
  (`{ job: WatchJob, tag: Tag }`, made once per watcher at registration) and clears its owed
  mark; the owner runs `job.run()` when and how it wants; `queue.isEmpty()`. `tag` is the owner's
  per-watcher data (ui_components: the component the watcher belongs to). Many watchers share one
  queue. Watchers one write reaches have no order among themselves; different writes keep theirs.
  Settled while building: the callback runs with dependency tracking paused (the immediate one of a
  watcher registered inside a computed subscribed that computed before).
- **S6-6. ui_components watches through `rx.watchByQueue`.** One `rx.WatchQueue` for pre and one
  for post jobs per UIContext (`WatchJobQueue.incoming`); `WatchJobQueue.flush` moves what it holds
  into its sorted list before the first job and after each, so jobs queued during a flush still run
  in it. `needsUpdate` asks the rx queues too. `WatchFlush.Sync` is gone (the user, 2026-12-29: a
  write never runs code, watchers run by polling a queue or in new tasks).
- **S6-7. Signals (C439 to C441, C549, C573, C577).** `sys.Signal` has `Interrupt`
  (SIGINT; Windows CTRL_C_EVENT and CTRL_BREAK_EVENT) and `Terminate` (SIGTERM; Windows
  CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT): what a program can handle on both
  systems. Linux: the generated `main` blocks both with `pthread_sigmask` before
  `hzstd_initialize`, so every later thread inherits the mask; one hidden thread (not
  GC-registered, runs no Haze code) loops in `sigwait`. Windows: `SetConsoleCtrlHandler`, whose
  routine runs on a system thread, does the same. `sys.onSignal(signal, handler):
  sys.SignalHandler` registers per thread (S6-2 at `task.prioritySignals`, background, C549); the
  handle's `stop()` ends it. On a signal: when any thread registered for it, the hidden thread sets
  a pending count for it in each such scheduler and wakes it (`uv_async_send`); that scheduler spawns
  each handler's task at the top of its next turn (a thread spawns tasks only on itself, section
  5.1). When none did, the process ends gracefully (sys.exit path) with 130 for Interrupt and 143
  for Terminate (128 plus the signal number, the shell convention; the same on Windows). The SDL
  module sets `SDL_HINT_NO_SIGNAL_HANDLERS` before `SDL_Init`. The runtime's own signals are
  untouched (GC, stall SIGRTMIN + 3, SIGSEGV, SIGFPE, SIGBUS, libuv's SIGCHLD). Windows,
  CTRL_CLOSE_EVENT: the system ends the process when the routine returns, so the routine waits for
  the graceful exit to finish (bounded by the system's own timeout).
  Mechanics: the hidden thread starts where and how the stall watchdog's thread starts (once per
  process, before the main task; a blocked signal with nobody in `sigwait` would be lost). A registration
  is uncollectable memory (schedulers are uncollectable too, so the GC scans them; the registration being uncollectable keeps it alive until freed), freed by `stop()`
  and at its thread's end. One process-wide lock guards every scheduler's registration list and
  the hidden thread's routing, so "no thread registered, exit" and "deliver to these threads" are
  decided on one consistent state; a thread that ends between the routing and its next turn takes
  its pending delivery with it. Each registration becomes one handler task per signal (two
  handlers on one thread: two tasks). Handler tasks are background (C549), unlike other events
  (S6-2 takes a `background` flag). The exit without a handler goes through the `sys.exit`
  machinery (first status wins, every thread stops at its next switch), entered from a thread Haze
  does not manage. Windows code is written, not compiled or run until the Windows verification.
  Settled while building:
  - The idle deadlock check counts a signal registration as something that can wake a thread
    (`hzstd_signals_may_arrive`); without it `onSignal(...); flag.wait()` panicked "deadlock".
  - The handlers of one thread run in registration order.
  - `hzstd_event_registration_init` takes the priority (signals 255, other events the registering
    task's).
  - `sys.onSignal` returns `mut SignalHandler` (opaque, made in its constructor), so `stop()` works
    on a `let`; stop is idempotent.
  - Registrations are released when a thread's loop ends, before its tasks are killed, main
    included; a signal after that with none left is a graceful exit (130/143).
  - Children started through posix_spawn and the file dialog's fork get the startup signal mask
    (`hzstd_signals_restore_startup_mask` for the fork), since a blocked mask survives exec.
  - The Windows routine waits with `Sleep(INFINITE)` after close/logoff/shutdown (the graceful exit
    ends the process).
  - Windows code is written, not compiled or run until the Windows verification.
  Every signal runs every handler (the user, 2026-12-29: "it should just call the handler multiple
  times"), however busy the thread was: `signal_pending` is a count per signal, not a bit, and a
  delivery spawns one task per handler and arrival. (POSIX itself merges a signal sent twice before
  the hidden thread took the first.) A registered handler never lets a signal end the process,
  except by choice: `sys.onSignal(signal, handler, { exitOnRepeat: true })` ends it at once at the
  second arrival since that registration, from the hidden thread, so also while every Haze thread
  is busy: `_exit` with 130 or 143, no cleanup. The choice survives the registration's release by
  a graceful exit already under way (a process-wide mark per signal), since a stuck exit is when
  it is needed. Without a handler a repeated signal changes nothing: the exit stays graceful.
- **S6-8. `Queue<T>` and `AtomicQueue<T>` [built]** (`stdlib/core/src/queue.hz`; the two names
  follow `Arena` and `AtomicArena`: the contract's `atomic Queue<T>()` needs atomic forms of
  structs, which the compiler has only for arrays, S5-9; told the user 2026-12-29). `Queue<T>` is a
  ref struct over a ring of slots, `Queue<T>({ capacity })` a fixed one:
  - `push(x)` (full and fixed: panics), `popFront(): T | none`, `clear()`, `length()`,
    `isEmpty()`, `capacity(): int | none`. All O(1), a growing push amortized (the ring doubles).
    A slot whose element left is zeroed, so the queue keeps nothing alive; slots outside the live
    range are never read, and the slot array never leaves the queue.
  - `AtomicQueue<T>` (`atomic opaque ref struct`, crosses exactly when T does, S5-8) holds a plain
    queue under one `sys.Mutex` and adds `popFrontOrWait(): T | none`, `pushOrWait(x)`, `close()`,
    `isClosed()`, `lock`, `lockWhen`, `waitUntil`. `length()`, `isEmpty()` and `isClosed()` read
    atomic fields written under the mutex and never suspend, so they work in the conditions of
    `lockWhen` and `waitUntil`.
  - A misuse panic (push when full, push after close) is raised after the lock region ended: inside
    it would poison the queue for every other user.
- **S6-9. Blocking calls (C379 to C381, contract 5.4) [design].** Inventory of 2026-12-17 (a
  locator): every `fs` function (hzstd_filesystem.c, about 35 entry points), `process.run`,
  `runCaptured` and `Process.join` (posix_spawnp, poll, `waitpid` without WNOHANG; Windows
  WaitForSingleObject), stdin reads, the claude and autostart modules' own file C, and seven jobs on
  `hzstd_run_on_worker_thread` whose `done` flag Haze polls (base64 encode and decode, image decode
  and PNG, clipboard image read, file dialogs, mip chains). Two mechanisms, one per kind of work:
  - **Short blocking system calls run on the libuv thread pool:** `hzstd_task_run_blocking(ctx,
    fn, arg)` queues `fn(arg)` with `uv_queue_work` on the task's own loop and suspends the task;
    the after-work callback, on the loop's thread, readies it (5.1's pattern: request on the task
    stack, zero allocations). `fn` runs no Haze code, never panics, never allocates GC or arena
    memory (the arena is the thread's, other tasks of that thread use it meanwhile) and reports
    errors as values (its errno read on the pool thread). So such a function allocates first on
    the task (a result buffer the GC keeps alive from the suspended stack; BDWGC never moves
    memory), lets the pool fill it, and builds its result on the task again. Every fs entry point
    is restructured that way. Only bounded work goes there: four threads serve the whole process.
  - **Waits of unbounded length use libuv handles and no thread** (corrected 2026-12-17: the first
    version put process waits and stdin reads on the pool, where each pending one held a pool
    thread for as long as the child or the terminal took, starving every fs call of the
    process). The process module starts children with
    `posix_spawnp` and watches each through its pidfd (`uv_poll_t`; Windows: CreateProcessW and a
    registered system wait that sends an async): join and run suspend until it reports the exit.
    `uv_spawn` was tried and dropped (2026-12-29): on Linux it forks, which copies the page tables
    (14.0 ms with 1000 MB in use, posix_spawnp 0.33 ms), and on Windows its job object ends the
    children with the program. stdout, stderr and stdin are `uv_pipe_t`s (reads by `uv_read_start`
    into buffers the record owns, writes by `uv_write`), `isAlive` answers from the recorded exit.
    stdin is a `uv_pipe_t` or `uv_tty_t` by `uv_guess_handle`; a regular file
    as stdin is read on the pool (a file read is bounded). A killed task's handles are closed
    (`uv_close`) and the child is left running: Haze ends no process it was not asked to end; the
    child sees its pipes close. So a thread's end waits only for bounded pool work.
  - **Long or CPU-heavy jobs keep their own thread** (`hzstd_run_on_worker_thread`): a dialog may
    stay open for minutes and a decode can take a second, which would starve the four pool
    threads fs needs. The job no longer sets a flag: it completes a C completion that the waiting
    task suspends on (`hzstd_completion_wait` / `hzstd_completion_signal`, a future core without a
    Haze value, signalled from any thread, including one Haze does not manage, through the
    inbox). The Haze APIs suspend instead of returning a handle polled with `done()` (the user,
    2026-12-16: nothing returns a Future; spawn a task for parallel work). Part 2's window and GPU
    replies use the same completion.
  - **Left blocking, by reason:** stdout and stderr writes (print, logs, panic and stall reports:
    their order and their arrival before a crash matter more than a full pipe); /proc and cgroup
    reads (kernel memory, no device); startup work before the first task (argument and dlopen
    loads); threads that run no Haze code (watchdog, panic worker, profiler threads, the window
    and present threads). The clipboard's synchronous reads go through SDL, which part 2 moves to
    the window thread; they are reworked there. `stdlib/single_instance` is rewritten in part 3.
    Polled non-blocking calls (`Process.isAlive`, non-blocking pipe reads, `fs.pollEvents`) are not
    blocking calls; part 3 replaces the per-frame polling where the framework drives it.
  Lifetimes: a task can be killed while its job runs (thread end kills background tasks; sys.exit
  stops everything), and a started `uv_work_t` or worker job cannot be cancelled. So the request
  or job record never lives on the task's stack: it is uncollectable memory released by whichever
  side finishes last (the waiter that gave up marks it abandoned; the completion side frees an
  abandoned record), the way a sleeping task's timer is uncollectable and closed on a kill. Data
  the job fills is part of that record or malloc memory it owns, copied into GC memory by the
  task after it resumed. API: `hzstd_task_run_blocking(ctx, fn, arg_size, arg_init)` style is the
  lane's to shape within these rules; the completion is `hzstd_completion_t *hzstd_completion_new(void)`,
  `void hzstd_completion_wait(ctx, c)` (suspends until signalled, returns at once if it already
  was; a killed task never returns from it), `hzstd_completion_signal(c)` (any
  thread, once; a second signal traps) and release by both sides.
  Rejected: libuv's own `uv_fs_*` per primitive (a composite such as `fs.replaceText`, which
  writes, fsyncs, renames and fsyncs the directory, would suspend four times and its steps could
  interleave with other tasks); registering pool threads with the GC so the bodies stay unchanged
  (the arena and the panic machinery are the task thread's; a panic on a pool thread has no
  recovery frame).
  **Built 2026-12-17, the primitives:**
  - `void *hzstd_task_run_blocking(ctx, fn, free_arg, arg_init, arg_size)` and
    `hzstd_blocking_finish(ctx, arg)` (hzstd_sched.c, "Blocking calls"). The record (uv_work_t,
    task, `done`, the arg block) is uncollectable memory; `fn(arg)` runs on the pool; the after-work
    callback readies the task. The call returns the arg block `fn` filled, the task takes what it
    keeps out of it and calls finish, which runs `free_arg` (NULL: none; it must accept a block
    the task emptied) and frees the record. A kill (`hzstd_task_kill`) frees a finished record and
    abandons a running one (`task` NULL): the after-work callback runs `free_arg` and frees it. A
    panic between the call and finish (an allocation-limit panic while building the Haze result)
    leaves the record to the recovery, which frees it (`hzstd_blocking_discard` in HAZE_ATTEMPT).
    `hzstd_blocking_new / run / finish` are the same in steps: several jobs on one record. Settled: the thread end runs the loop to the end (`UV_RUN_DEFAULT`
    after the kills), so it waits for pool work that is still running (libuv cannot cancel it; the
    loop is closed after). One pool thread is held per pending call (default 4, process-wide).
  - `hzstd_completion_new / wait / signal / release` (same file, "Completions"): malloc memory, two
    references (waiter, signaller), one wait and one signal; the second signal traps ("a completion
    was signalled twice"), a second wait panics. The wait uses a wait queue and the inbox of the
    futures (S5-11), the signal pops the waiter under the completion's lock and always readies it
    through the inbox. The waiter's reference is released by the task after the wait, or by the kill
    (`task->completion`). `g_hzstd_completion_waiters` keeps the deadlock check (S5-R2) from
    firing while a task waits for a signal that may come from outside.
  **Built 2026-12-29:**
  - **Processes and stdin** (hzstd_streams.c). A child's record is malloc memory owned by its
    `Process` or by the running call; released, it is freed once its handles are closed, and a
    child that still runs goes on. The exit code is -1 when a signal ended the child or when its
    status was collected elsewhere (foreign `waitpid`, SIGCHLD ignored). Up to 1 MiB of a
    `Process`'s output is held, past that the child waits in its write. Writing to a child that
    closed its stdin returns false: SIGPIPE is blocked on the thread around those writes (and
    around the loop while such a write waits) and a raised one is taken; the program's own SIGPIPE
    stays as it was. Linux 5.3 is the oldest kernel (`pidfd_open`).
  - **Jobs with a thread of their own** (hzstd_worker_job.h): base64, image, clipboard image
    reads, file dialogs, mip chains. The record is GC memory held by the task's and the worker's
    stack; the task allocates the results whose size is known, malloc memory a worker returns is
    freed by the task or by the record's finalizer after a kill. The worker allocates no GC
    memory. Small inputs run on the task, and every call counts as a suspension point whatever the
    size. Without a thread to be had the job runs on the task.
  - **fs** (hzstd_filesystem.c, "The calls Haze makes"). Every fs call is one suspension point,
    also when it takes several jobs (a file over 64 KiB is opened by one and read by the next,
    straight into the buffer it is returned in). The record holds copies of the paths; bytes to
    write are copied up to 4 KiB or when they are on the task's stack, else the record keeps them
    alive. A `FileReader` or `FileWriter` used while one of its calls is suspended panics; one whose
    task was killed inside a call is closed. `lockFile` waits by sleeping on the thread's loop
    between tries, so no pool thread is held; `unlock` runs in place.
  - Windows twins are written, not compiled.
  **State kept across a suspending fs call.** What was one step on the thread is now several,
  and other tasks run between them. The rules for the stdlib's own users:
  - `json.CacheFile`: the file was written inside a computed, which cannot suspend. Now a computed
    only serializes; `flush()` asks whether it is dirty (nothing else on an idle frame) and writes
    outside it. Writing and reloading are lock regions of one `sys.Mutex` per CacheFile: a watch
    event during the own write would otherwise read half a file and take it for another program's.
    `close()` always takes the lock, so it returns after a write in flight. A failure panics after
    the region, never inside: a poisoned lock would end every later save.
  - `binfile.CacheFile`: the same lock around `_write` and the reload. After every read of the file,
    `_collectChanges()` runs again before `_takeOthers()`, so an edit made while the read was
    suspended is not overwritten. The pending flags are taken when the value is copied (`toPlain`),
    not cleared after the write: an edit noticed during the write stays pending. A failed write puts
    the taken flags back.
  - `fs.pollEvents` asks `w.active` again after each suspension: no callback after `unwatch`.
  - **Component setup cannot call fs** (or anything that suspends), the root component's neither:
    every setup runs inside the root template, a computed. Part 3 moves such loads into tasks;
    until then those places panic on the branch.
- **S6-10. The OS main thread serves the window system; Haze `main` runs on a started thread
  [design].** The generated C `main` blocks the signals, brings up the collector and its own signal
  stack, and starts one thread that does everything `main` did before: the rest of
  `hzstd_initialize`, the regex tables, `hzstd_sched_run_main`. Haze's thread 1 is that thread. The
  OS main thread then waits (a condition variable, no wake-ups) for the process's one
  **main-thread job** or for thread 1's exit status, which it returns from `main`.
  `hzstd_os_main_job(run, stop, arg)`, any thread, once per process (a second one traps): `run(arg)`
  executes on the OS main thread; `stop(arg)`, called by thread 1 when all Haze threads have ended,
  makes it return. hzstd knows nothing of windows; a program without windows has one sleeping
  thread more. The OS main thread runs no Haze code and has no scheduler.
  - **The end:** all Haze threads end; the end hook runs on thread 1; thread 1 hands over the status
    and returns without `hzstd_thread_end` (its thread struct is static); the OS main thread stops the job and
    waits for it, then returns the status. The ends through `_exit` (panic) skip all of it.
- **S6-11. Events from threads that run no Haze code [design]** (completes S6-2).
  `hzstd_event_post(registration, node)`, any thread: appends a malloc'd node to the inbox of the
  registration's thread and wakes it; that thread spawns one task per node, in posting order, with the
  registration's settings and priority (C378, C531).
  - **One inbox list.** Its links are `hzstd_inbox_node_t` (next, kind); a task contains one, an
    event node starts with one. Tasks other threads readied and events keep one common order.
  - **A node has `run` and `drop`.** Exactly one of them happens: `run` as the task's entry, `drop`
    when the registration was removed or dead, when the thread ends with nodes in its inbox, or when
    the spawned task is killed before it started (the entry checks the registration once more).
  - **Kinds of registration:** background (signals) or **work** (window handlers). Work keeps its
    thread alive and keeps the deadlock check from firing.
  - **Removal from any thread:** a thread removes its own registration directly. Everyone else (the
    window thread closing a window, another Haze thread) sets it dead and posts an "ended" node; the owner
    drops the registration and its work count when it drains that. `pending` stays a field only its own
    thread changes.
  - **Memory:** the registration is uncollectable GC memory with an atomic count: Haze side, C side, each
    node. The owning thread frees it: a count that reaches zero elsewhere posts it home; a thread that
    ends marks its registrations dead under their lock and leaves those still counted on a list
    that thread 1 frees at the end. A post to a dead registration calls `drop` on the poster's thread, so
    `drop` is plain C that touches no GC memory.
- **S6-12. stdlib/sdl on the window thread [design].** The first use starts the main-thread job:
  SDL_Init, then a loop that drains the command queue and calls `SDL_WaitEvent`. Every SDL video call
  happens there. If SDL_Init fails, the job stays, keeps the error and answers every command with it.
  - **Waking and sleeping (two causes read in SDL 3.4.18's source):** `SDL_WaitEventTimeout_Device` looks
    into the queue before it publishes `wakeup_window`, so an event pushed in between wakes nobody: a
    patch of ours publishes first, then looks. And with no window at all SDL polls every millisecond:
    the job owns a hidden helper window for its whole life (`SDL_find_active_window` accepts
    any window that is not being destroyed), never shown and never reported to Haze.
  - **Trays:** SDL polls every 50 ms while a tray exists on Linux. The patch removes that interval;
    after each GTK iteration the window thread hands GLib's file descriptors and timeout
    (`g_main_context_query`) to a helper thread, which polls them and wakes the loop with an SDL event.
  - **Calls with an answer suspend** (open, displays, clipboard, tray creation,
    keepScreenAwake): a malloc'd command record plus a completion (S6-9), released by whichever side ends last.
  - **Calls without one are posted** (show, hide, close, focus, minimize, maximize, restore, title,
    cursor, titlebar regions, text input on/off, tray updates): no code can deadlock on its own frame,
    and nothing in a frame costs a round trip. `window.waitUntilClosed()` suspends for whoever needs it.
    All commands go through one queue, so one task's calls keep their order.
  - **Show, hide and close set the window's wanted state; the last call wins,** close is final. A
    command that reaches a closed window does nothing, or answers "the window is closed"; a call on a
    window the program itself closed panics, `close()` twice does nothing.
  - **State is read from a snapshot** (size, scale, focus, pointer inside, visible, minimized,
    maximized, display, refresh interval): the window thread writes it under the window's lock before it
    posts the event that announces the change. It replaces the `consume...` latches. The record is GC
    memory reached from the Haze handle and, while the window lives, from an uncollectable table.
  - **Events:** each handler registration is a work registration at `task.priorityEvents`, the option
    `priority` moves it. Data are values in the node; text is copied into the task's allocator when it
    starts. Tray clicks, menu entries and the global hotkey become handlers (`tray.onEntryClick`,
    `tray.onIconClick`, `sdl.onGlobalHotkey`) in place of the polled `take...` functions; on Windows the
    hotkey is registered on the window thread. A refused focus is a field of the focus event. The
    titlebar and touch emulation stays in C on the window thread; its long-press tick uses a timed wait
    only while a finger rests on the titlebar.
  - **Close requests:** `onCloseRequest` handlers decide and call `close()` themselves; a window without
    one closes (the rule of Ctrl+C, C573, for windows). SDL_EVENT_QUIT is a close request to every window.
  - `stdlib/clipboard` makes its SDL calls through the same command queue.
  - **GL windows** keep working: the window thread creates the context and releases it;
    `makeContextCurrent` and `swapBuffers` run on the calling Haze thread under a per-window lock that
    hide and destroy take too.
- **S6-13. stdlib/wgpu across threads [design].** GPU handles are opaque `unsafe crossthread`
  structs: wgpu locks internally. Encoders and passes do not cross.
  - **Adapters and devices suspend:** `instance.adapters()` and `adapter.openDevice(...)` run on
    a worker thread with a completion; `requestAdapterSync` and `requestDeviceSync` go.
  - **Configure lock** (the user's Q1, a workaround for the pinned wgpu, to be removed with the
    pin; the code says so in capitals): a writer-preferring lock per device in C. Read side: submit,
    present, `mapAsync` (it can submit pending writes). Write side: configure and surface release
    (it waits for the device to be idle).
  - **Frame lock.** One record per frame in GC memory: a mutex, `uses`, `gone`. The frame's Haze
    values hold it, and the window's uncollectable record holds it until its present is over. The frame exposes
    `frame.view`, a `FrameView`: its own type, taken only by color attachments (`view` and
    `resolveTarget`), without `release`, so no bind group or copy can refer to it. `beginRenderPass`
    begins a use, calls wgpu, ends the use, and notes the frame in the encoder; `finish` hands the note to the
    command buffer; `submit` begins a use on every noted frame across its wgpu call. A use of a `gone`
    frame panics with "this frame was already presented". `gone` is set on the frame task's thread when
    onFrame returns; the present thread waits for `uses` to reach zero, then presents, holding no lock.
  - **Validation errors:** every device gets an uncaptured-error callback that prints wgpu's message and
    ends the process (as today, but with the message). Errors of a lost device are dropped there.
  - **Readbacks:** `buffer.read(range)` maps, suspends, copies, unmaps. Callbacks only signal a
    completion. The device's record lists the outstanding readbacks; each is taken off the list exactly once, by
    its own callback or by the lost callback (idempotent: wgpu may call it often), which ends them
    with an error. One hidden thread per instance calls `wgpuInstanceProcessEvents` while readbacks are
    outstanding and nobody submitted for 2 ms; with none outstanding it sleeps without a timeout.
  - **Device loss [open, asked the user]:** at our pin the calls that discover a lost device
    (acquire, configure, `GetMappedRange`) abort the process inside wgpu-native
    (`handle_error_fatal`), before any flag of ours could be read. Black window and stubs need a patch
    of ours to wgpu-native that makes those three return a status. The rest is the same either way: a flag
    in the device's record parks present threads, submits and writes return at once, `device.onLost`
    tells the program, `window.useDevice(device)` puts a new one in place.
- **S6-14. The window layer: a new module `stdlib/windowing` [design]** (replaces sdl_wgpu; not
  named `window`, which would hide behind every variable of that name).

      let instance = wgpu.createInstance(wgpu.primaryBackends())?!;
      let device = instance.adapters()[0].openDevice({})?!;
      let window = windowing.openWindow({ device, title: "Hello", size: { width: 800, height: 600 } })?!;
      window.onFrame((frame) => { draw(frame.view, frame.size); });

  - `openWindow` creates the window hidden and its surface on the window thread, checks that the
    device's adapter can present to it in an 8-bit UNORM format (else an error), starts the
    present thread, and suspends until all of that is done. `device` is a required field.
  - **A window appears with its first frame,** never before, so none shows black. It is wanted
    visible from the start unless `hidden: true`. While show is pending and an onFrame handler exists: on
    Wayland the window thread shows it and its first frame maps it; elsewhere the present thread is
    allowed that one frame while hidden and the window thread shows it after the present. Without an onFrame
    handler the show stays pending.
  - **The present thread** is one loop in C over one lock and one condition. It sleeps until a frame is
    wanted, a handler exists, the size is not zero and the window is visible or its show is pending.
    Then: configure if the size changed, acquire, re-read every flag, post "frame ready", wait for the
    frame, wait for `uses` zero, present, release the view and texture (always after the present, also
    after a loss). After every acquire result, a timeout too, it re-reads the flags, so hide,
    close and the end are always seen. An acquired frame is presented in any case.
  - **"Frame ready" cannot get lost:** the node's `drop` hands the frame back. The present thread posts
    it to the handler registered now, or presents it as it is (wgpu clears an undrawn texture).
  - **A lost surface and `useDevice`** never go through configure (it would release the old swapchain
    on the wrong device): the present thread releases the surface, the window thread makes a new one.
  - **`requestFrame()`**: any thread, sets one flag; during a frame it asks for the next one.
    Show, becoming visible, a size or scale change and registering onFrame request one.
  - **Hide and close:** the present thread finishes the frame it has and answers the window thread, which
    hides or destroys. The window thread never waits for it.
  - **onFrame** is one handler per window (a second registration replaces the first). Frames of
    one window never overlap.
  - **The end of the process** (the job's stop, no Haze thread left, on the OS main thread, which may
    wait now): stop flag to every present thread; each presents a granted frame, releases texture and
    surface and ends; join them (at most one acquire timeout, 1 s); destroy the windows; SDL_Quit.
- **S6-15. Tests of part 2 [design].** `scripts/window-tests.sh` runs programs in a sealed headless
  GNOME Shell with its own bus and Wayland socket; not in the default gate. The C state machines (event posts
  with removal, drop and thread end, main-thread job, frame lock, configure lock) are also tested
  without a compositor in the gate. Every "Done" line of the plan's part 2 is one named case, and so are:
  a window closed by its X while `main` only holds an onFrame; onFrame replaced while a frame is granted;
  10,000 commands from two threads against a sleeping window thread (the lost wake-up); hide then show in
  one frame; a helper task of the frame that closes the window.

  An adversarial review of the first version (2026-12-29) found the lost wake-up, the 1 ms polling, the
  hang on a dropped frame, the show deadlock off Wayland, the frame view in bind groups and the
  aborts on device loss; the text above is the corrected version.

## Tooling

- **G-1. The parser-equivalence sweep reads what the commit and the run decide** (user,
  2026-11-18: "fix the check"). Every `.hz` file git tracks, and with `--fresh-since <marker>`
  the untracked ones written since (`scripts/parser-equivalence-files.ts`); the gate touches the
  marker at its start and runs the sweep after the suite, so this run's case sources and the
  interfaces it built are still swept. Before, it read every `.hz` file in the tree, so build
  output an older compiler left behind (2026-11-17: stale transformed hzui files) decided the
  verdict, which differed between checkouts. Rejected: skipping all gitignored files (loses the
  run's own generated files, the only sweep of Export.ts output and of the cases' sources).

## Blocked

- **C454** (const and mut on primitives and values): S0-6 and S0-7 follow the existing compiler
  behaviour; nothing here decides C454.

## What no longer compiles on this branch

**After the migration of 2026-12-17:** the S0-1 writes and the stage 1 and 2 C boundaries are
migrated in every project outside stdlib/core, R&D/ and stdlib/single_instance: `mut` where data is
changed, every C-to-Haze entry an `extern C` function with a Haze body that takes the context
pointer (sdl, ui_layout, wgpu; wgpu's request callbacks enter through C that takes
`hzstd_context_for_current_thread()`), `HZSTD_STACKREF_DEREF` with the context, and glfw's
`glfw_getProcAddress` a C function. Still not compiling: stdlib/single_instance (`Context.init`;
its server thread runs Haze code, to be rewritten on threads), and with it quick-todo,
claude-account-switcher (the app and its tests) and tests/stdlib-paths/optin; stdlib/ember and
stdlib/flex_layout (broken before the branch). haze-notes stops at a compiler defect: a for-in
loop variable narrowed to `mut X` does not convert to a plain `X`.

**After stage 5 (runtime lane):** nothing more stops compiling (no `__c__` in the tree names a
Haze symbol by its C name, so none names a module-level `let`, which is no C global any more; and
an initializer reading a `let` never compiled: it was a C error, now it is H7248). What changed in
behaviour, for every program: every module-level `let` exists once per thread, and the process ends
only once every thread has ended.

**After the stage 5 integration:** `thread.spawn` takes `crossthread () => T`, so a thread body
that captures or returns data that does not cross no longer compiles (H7250): nothing outside the
testsuite, scripts/thread-stress.sh and examples/async spawned threads. `thread.SpawnOptions` has no
`stackSize` (S5-R4). A per-thread `let` read outside a function is H7262 instead of H7248.

**After stage 5, lane C:** `atomic` and `crossthread` are reserved words (nothing in the tree
used them as names). `global let x: int` is H7259 instead of the former H7231. A compound assignment
whose value does not convert implicitly to the target's type is H4001 (before, a narrower
target crashed the compiler).

**After stage 3:** nothing more stops compiling (no code outside stdlib/core named
`os_sleep_ns` or `hzstd_reserve_panic_recovery_frames`; a C function named `yieldAfter` would
now collide). What changed in behaviour, for every program: `time.sleep` suspends only the
calling task; a task that runs more than 10 ms of CPU without switching prints a stall warning,
and a collection over 10 ms a pause report, to stderr (also the testsuite runner, the native
parser, any long computation on the main thread); C that asks for a context while no task runs
(`hzstd_context_for_current_thread()` from an `atexit` handler, from the scheduler between
tasks) panics; `main` returning no longer ends the program while other tasks keep its thread
alive.

**After stage 1:** everything that uses `Context.init` or a context by value at a C boundary:
stdlib/sdl, stdlib/ui_layout, stdlib/wgpu, stdlib/single_instance,
stdlib/language_server_protocol, tests/stdlib-paths/headless. Also stdlib/glfw (and
stdlib/glfw_wgpu, which imports it): `glfw_getProcAddress` has a Haze body, so it takes the
context and returning it as `extern C (name: ccstr) -> cptr` is H4001; glad calls it without a
context, so it has to become a C function (found by reading, not built). They wait for the user's migration
decision (plan, stage 1). Every C entry they have becomes an `extern C` function with a Haze body
called with the context pointer.

**After the stage 0 follow-ups of 2026-11-18:** code outside stdlib/core that writes a reactive
cell (`:=`, `+=`, `++`, `--`, `push`/`pop`/`reserve` on a deep array) through a field, parameter or
variable not declared `mut` (S0-11: declare it `mut rx.Reactive<T>`; cells from `rx.reactive` are
`mut`), and every `json.stringify`/`json.parse`/traverse use on a struct with private fields or an
opaque struct without hooks (S0-19). Not counted: those modules do not compile on the branch for
the reasons below anyway.

**After stage 2:** `HZSTD_STACKREF_DEREF` takes the context first (`(ctx, type, ref)`); stdlib/ui_layout
(ui_layout.hz:34) and stdlib/wgpu (utils.hz:110) still call it with two arguments (review
2026-11-18).

**After stage 0 (S0-1, writes need `mut`):** everything outside stdlib/core that changes data
through a plain reference. A static scan (2026-11-17) counts at least 672 typed array variables
that are later changed and 613 field writes in methods not declared `mut`, before cascades (callers
that then need `mut` references, functions that must return `mut`):

| Module | arrays | field writes |
|---|---|---|
| haze-notes | 91 | 204 |
| codeeditor | 140 | 33 |
| stdlib/ui_components | 78 | 95 |
| stdlib/claude | 100 | 0 |
| stdlib/binfile | 32 | 51 |
| stdlib/ui_styling | 0 | 78 |
| stdlib/renderer | 11 | 60 |
| stdlib/app | 8 | 30 |
| quick-todo | 33 | 0 |
| claude-account-switcher | 26 | 6 |
| stdlib/fuzzymatch | 30 | 0 |
| stdlib/sdl | 10 | 20 |
| stdlib/wgpu | 24 | 5 |
| stdlib/ui_layout | 12 | 7 |
| others (vim_behavior, claude_ui, textedit_behavior, language_server_protocol, ui_runtime, clipboard, pdf, tesselate, ui_widgets, flex_layout, hzui, text_document, codicons, fontstash, single_instance, test apps) | 56 | 23 |

The migration is mechanical (add `mut` where data is changed); the scripts used for stdlib/core
are described in the stage 0 commit message. The headless stdlib path test is out of the gate
(S0-16).
