# The `_` placeholder

Language rules for `_`. Status 2026-12-04: implemented as written here, enforced by
`testsuite/src/cases_placeholder.hz`. Not yet in the Axiom graph.

Every rule is marked: **[user]** stated by the user on 2026-12-04, **[proposal]** chosen by the
implementer and waiting for the user's confirmation.

- **[user]** `_` may stand in place of a name wherever a variable is declared, and then declares
  nothing: `let _ = f();`, `let (a, _) = t;`, `for _ in items`, `for x, _ in items`,
  `for _, i in items`, and every other variable declaration.
- **[proposal]** "Every other" is: `const` and `let comptime`, the `let` of a `for (...; ...; ...)`
  header, `for comptime`, `if let` and `while let`, function, method and lambda parameters
  (also a parameter pack), the variable of `recover` and of an `attempt` `else`, and a global
  `let`/`const` that is not exported.
- **[user]** `_` is not a variable: it can never be read, assigned or otherwise used, so
  `let _ = 1; return _;` is a compile error. There is no way to name a variable `_` and use it
  (unlike JavaScript).
- **[user]** Any number of `_` may be declared in one scope; they never collide.
- **[proposal]** The value bound to `_` is still evaluated, exactly once, and the declaration
  still checks it as a declaration with that name would (a declared type, `void`, `nocopy`).
- **[proposal]** Nothing else may be named `_`: a function, method, struct, field, enum member,
  namespace, type alias, import, generic parameter or exported global named `_` is a compile
  error.
- **[proposal]** A `_` parameter is still a parameter: callers pass an argument for it, and it
  only cannot be named in the body.
