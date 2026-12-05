# Text model traps

A `str` (and `String`) always holds UTF-8 text, positions are byte offsets, and a character is a grapheme cluster; code that treats text as bytes panics where it used to work.

Verified 2026-12-05 against 598eb736 plus the text-api change.

- `slice`, `characterAt`, `nextCharacterOffset` and the edit methods panic at an offset inside a character. CR LF is one character, and so is a letter or an ASCII delimiter with a combining mark after it. A loop doing `s.slice(i, i + 1)` over every byte panics on the first non-ASCII character or CRLF (the claude module's splitLines, baseName, curlConfigQuote and vim helpers did, fixed 2026-12-05).
- Bytes: `s[i]` is a `u8` and never panics in range; compare with `b"/"` or a number. Searching: `findIndex` / `findLastIndex` / `contains` / `split` match only at character boundaries (a `"\n"` inside a CRLF is not found). Per character: `for (let i = 0; i < s.length; i = s.nextCharacterOffset(i)) { let c = s.characterAt(i); }`. Escaping byte by byte (curl, PDF, regex): build in a `ByteBuffer`, `push(u8)`, `commit()`, `string()`.
- `u8 + int` does not compile (H4006), and `int as u8` needs a proven range (H4001): write `byte + (32 as u8)`.
- Text from outside the program never becomes a str unchecked: `Bytes.decodeText(TextOptions)` (normalize CRLF and BOM, `replaceInvalid` for U+FFFD), `fs.readText`, process `readStdoutText`, `env.get` and `sys.args()` (`TextError.InvalidUtf8`), `fs.realPath` (`fs.Error.InvalidEncoding`), `BinaryReader.readStr` (a Result). C strings become a str through the gate in hzstd_string.c, which panics on invalid UTF-8; text only shown to a person goes through `hzstd_str_from_shown_cstr` (U+FFFD).
- Regex: every pattern is compiled with PCRE2_UTF and without `\C`, at runtime (hzstd_regex.c) and by the static compiler (tools/regex-compiler, install marker regex-compiler-v3); the `u` flag is accepted and changes nothing.
