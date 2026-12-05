# Command-line args: `sys.args()`, UTF-8, main takes none

Haze `main` never takes arguments; command-line args come from the global `sys.args(): Result<[]str, TextError>`, which is `TextError.InvalidUtf8` when an argument is not UTF-8 text.

Verified 2026-12-05 against 598eb736 plus the text-api change.

- `sys.args()` (`stdlib/core/src/system.hz`) checks `ffi.hzstd_args_are_text()` first, then builds the array from `hzstd_arg_count()` / `hzstd_arg_at(i)` (`hzstd_platform.h`). Linux: each argument's bytes are validated, never replaced. Windows: the wide command line is converted strictly (`hzstd_win_utf8_text`, an unpaired surrogate is not text). `env.get` follows the same rule (`Result<str | none, TextError>`), and an `fs.listDir` entry whose name is not text has neither a name nor a path.
- Apps: `let args = sys.args(); if !args { print a message; return 1; } let commandLine: []str = args;`. Helpers that cannot go on: `attempt { sys.args()?! } else { sys.panic("The command line is not UTF-8 text") }`. `?!` cannot be used in `main(): int`.
- Never add parameters to Haze `main`: passing argv through main is the C mindset, and the Windows ANSI argv mangles non-ASCII paths, which is exactly what file-association launches pass in.
