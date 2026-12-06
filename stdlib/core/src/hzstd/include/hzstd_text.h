#ifndef HZSTD_TEXT_H
#define HZSTD_TEXT_H

// Text in Haze: the C side of every `str` and `String` operation.
//
// The rules this file enforces (the str and String methods built on them are
// declared in src/Semantic/Elaborate.ts and stdlib/core/src/string.hz):
//
// - A str holds valid UTF-8 and nothing else. Every function here assumes it
//   and panics when it finds otherwise; the ways bytes become text
//   (hzstd_text_decode, hzstd_text_require_valid_utf8) check it.
// - Positions are byte offsets. A character is an extended grapheme cluster
//   (UAX #29): a flag, an emoji sequence, a letter with its accents. Its code
//   points are the smallest unit: nothing ever splits a code point. Code
//   that really works on code points has its own functions (Code points,
//   below); everything else works on characters.
// - The functions that work on text as the user sees it work on whole
//   characters: a search counts a match only when both its ends are character
//   boundaries, split and trim cut between characters, the walks count them.
// - The functions that take an offset (cutting, editing, the character
//   functions) panic only at an offset inside a code point. At an offset
//   between the code points of one character they cut there, and the
//   character functions answer as if the text were cut there. Offsets from
//   the character functions are always character boundaries, so used that
//   way, every result is whole characters. A text stream cuts between code
//   points too: a character's code points can arrive in different reads.
//   Reading a byte never cares.
// - Cost: byte arithmetic and the code point check are free; a character
//   boundary check is local (one comparison next to ASCII, otherwise a scan
//   over the surrounding run of joined code points); counting characters or
//   columns walks the string and only happens in the count functions.
//
// Boundary checks without walking from the string's start rest on two facts
// about the UAX #29 state machine (utf8proc_grapheme_break_stateful):
// started fresh at any character boundary it is exact, and started fresh at an
// "anchor" it is exact too. An anchor is a code point no long-range rule
// passes through: not Extend, ZWJ, Regional_Indicator or
// Extended_Pictographic, and Indic_Conjunct_Break None. Every ASCII code
// point is one. The break right before an anchor depends only on the pair.

#include "../hzstd_types.h"
#include "hzstd_array.h"
#include "hzstd_memory.h"

// ── UTF-8 validation ─────────────────────────────────────────────────────────

typedef enum hzstd_utf8_status_t {
  hzstd_utf8_status_valid = 0,
  // A sequence that can never be valid UTF-8 starts at `valid`.
  hzstd_utf8_status_invalid = 1,
  // The bytes from `valid` to the end are the start of a sequence that is cut
  // off: valid so far, complete only with more bytes (a stream's last read).
  hzstd_utf8_status_incomplete = 2,
} hzstd_utf8_status_t;

typedef struct hzstd_utf8_scan_t {
  // Bytes from the start that are complete, valid UTF-8.
  hzstd_int_t valid;
  hzstd_utf8_status_t status;
} hzstd_utf8_scan_t;

hzstd_utf8_scan_t hzstd_text_scan_utf8(const char *data, hzstd_int_t length);
hzstd_bool_t hzstd_text_is_valid_utf8(const char *data, hzstd_int_t length);
// Panics naming `operation` and the first invalid byte offset (never the
// bytes) when the data is not valid UTF-8.
void hzstd_text_require_valid_utf8(const char *data, hzstd_int_t length, const char *operation);

// ── Turning bytes into text ──────────────────────────────────────────────────

typedef struct hzstd_text_decode_result_t {
  hzstd_str_t text;
  // -1 when the bytes were text; else the offset of the first invalid byte
  // (only without replace_invalid).
  hzstd_int_t invalid_offset;
} hzstd_text_decode_result_t;

// Bytes to text. `line_endings`: CRLF and a lone CR become LF. `drop_bom`: a
// byte order mark at the start is dropped. `replace_invalid`: every invalid
// sequence becomes U+FFFD instead of failing. The result is a view of `data`
// when nothing had to change (so `data` must never change afterwards), else a
// new unscanned allocation from `allocator`.
hzstd_text_decode_result_t hzstd_text_decode(hzstd_allocator_t allocator,
                                             const char *data,
                                             hzstd_int_t length,
                                             hzstd_bool_t line_endings,
                                             hzstd_bool_t drop_bom,
                                             hzstd_bool_t replace_invalid);

// ── Other encodings (TextEncoding in text.hz) ────────────────────────────────

// The values of TextEncoding.
#define HZSTD_TEXT_ENCODING_UTF8 0
#define HZSTD_TEXT_ENCODING_UTF16LE 1
#define HZSTD_TEXT_ENCODING_UTF16BE 2
#define HZSTD_TEXT_ENCODING_LATIN1 3

// hzstd_text_decode() for bytes in `encoding`. UTF-16 is invalid at a
// surrogate without its pair or an odd byte at the end (invalid_offset is the
// byte offset of that unit); Latin-1 never is. A byte order mark is U+FEFF in
// every encoding, dropped with `drop_bom`.
hzstd_text_decode_result_t hzstd_text_decode_as(hzstd_allocator_t allocator,
                                                const char *data,
                                                hzstd_int_t length,
                                                hzstd_int_t encoding,
                                                hzstd_bool_t line_endings,
                                                hzstd_bool_t drop_bom,
                                                hzstd_bool_t replace_invalid);

typedef struct hzstd_text_encode_result_t {
  // A new unscanned allocation from the allocator; NULL when empty.
  void *data;
  hzstd_int_t length;
  // -1, else the offset in the text of the first code point the encoding
  // cannot hold (only without replace_unencodable).
  hzstd_int_t unencodable_offset;
} hzstd_text_encode_result_t;

// Text to bytes in `encoding`, code point by code point, without a byte
// order mark. `crlf_line_endings`: an LF not after a CR gets one.
// `replace_unencodable`: a code point Latin-1 cannot hold (above U+00FF)
// becomes '?' instead of failing.
hzstd_text_encode_result_t hzstd_text_encode(hzstd_allocator_t allocator,
                                             hzstd_str_t text,
                                             hzstd_int_t encoding,
                                             hzstd_bool_t crlf_line_endings,
                                             hzstd_bool_t replace_unencodable);

// The likely encoding of text of unknown origin: the byte order mark's;
// UTF-16LE when the second and fourth bytes are NUL (an even length of 4 or
// more, a non-NUL first byte); UTF-8 when valid; else Latin-1.
hzstd_int_t hzstd_text_guess_encoding(const char *data, hzstd_int_t length);

// One step of a text stream (TextStream in text.hz): the text that can go out
// now from `data`, the bytes not handed out yet. Every complete code point
// goes out; only a code point cut off at the end waits, unless `at_end`.
// `consumed` input bytes are covered by `text`; the rest stays pending.
// `normalize` turns CRLF and a lone CR into LF, and drops a byte order mark
// when `at_start` (nothing went out yet). A CR goes out as LF at once, so
// `after_cr` (the last byte that went out was a CR) drops an LF at the start
// of `data`; the step's `after_cr` is the state for the next step. Without
// `replace_invalid`, invalid UTF-8 gives `invalid_offset` (else -1) and
// consumes nothing.
typedef struct hzstd_text_stream_step_t {
  hzstd_str_t text;
  hzstd_int_t consumed;
  hzstd_int_t invalid_offset;
  hzstd_bool_t after_cr;
} hzstd_text_stream_step_t;

hzstd_text_stream_step_t hzstd_text_stream_decode(hzstd_allocator_t allocator,
                                                  const char *data,
                                                  hzstd_int_t length,
                                                  hzstd_bool_t at_start,
                                                  hzstd_bool_t at_end,
                                                  hzstd_bool_t normalize,
                                                  hzstd_bool_t replace_invalid,
                                                  hzstd_bool_t after_cr);

// How many leading bytes of a stream's pending text can be handed out now:
// complete code points only, so the next read can never continue one. At
// the stream's end everything goes. -1 when the bytes are not UTF-8 (or end
// inside a sequence at the stream's end).
hzstd_int_t hzstd_text_stream_release_length(const char *data, hzstd_int_t length, hzstd_bool_t at_end);

// ── Character boundaries ─────────────────────────────────────────────────────

// Whether `offset` is a character boundary; false outside [0, length].
hzstd_bool_t hzstd_text_is_boundary(hzstd_str_t text, hzstd_int_t offset);
// The start of the character containing `offset` (offset clamped to
// [0, length]; length itself is returned as is).
hzstd_int_t hzstd_text_cluster_start(hzstd_str_t text, hzstd_int_t offset);
// The boundary after the character starting at `boundary` (in [0, length),
// a code point boundary). Started at an offset inside a character, it gives
// the character of the text as if cut there.
hzstd_int_t hzstd_text_cluster_end(hzstd_str_t text, hzstd_int_t boundary);
// Panics with the inside-a-code-point message when `offset` (in [0, length])
// is inside a code point. Constant time.
void hzstd_text_require_code_point_boundary(hzstd_str_t text, hzstd_int_t offset, const char *operation);
// Panics naming `operation` unless low <= offset <= high.
void hzstd_text_require_in_range(hzstd_str_t text, hzstd_int_t offset, hzstd_int_t low, hzstd_int_t high, const char *operation);
// Panics naming `operation` unless the byte is ASCII: one byte above 0x7F is
// never a whole code point.
void hzstd_text_require_ascii(hzstd_u8_t byte, const char *operation);

// ── str methods ──────────────────────────────────────────────────────────────
// Optional positions arrive as (value, has) pairs; "not found" is -1, which
// the Haze side turns into none. Functions that panic over a position take
// the `operation` their message names ("str.slice", "String.cloneSlice"):
// String's read methods run on a view of its buffer through these same
// functions.

hzstd_u8_t hzstd_text_at(hzstd_str_t text, hzstd_int_t index, const char *operation);
hzstd_u8_t hzstd_text_byte(hzstd_str_t text, hzstd_int_t index);
hzstd_str_t hzstd_text_slice(hzstd_str_t text, hzstd_int_t start, hzstd_bool_t has_start, hzstd_int_t end, hzstd_bool_t has_end, const char *operation);
hzstd_int_t hzstd_text_find_index(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position);
hzstd_int_t hzstd_text_find_last_index(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position);
hzstd_bool_t hzstd_text_contains(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position);
hzstd_bool_t hzstd_text_starts_with(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position);
hzstd_bool_t hzstd_text_ends_with(hzstd_str_t text, hzstd_str_t search, hzstd_int_t end_position, hzstd_bool_t has_end_position);
hzstd_dynamic_array_t *hzstd_text_split(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_str_t separator, hzstd_int_t limit, hzstd_bool_t has_limit);

typedef enum hzstd_text_replace_mode_t {
  hzstd_text_replace_all = 0,
  hzstd_text_replace_first = 1,
  hzstd_text_replace_last = 2,
} hzstd_text_replace_mode_t;

hzstd_str_t hzstd_text_replace(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_str_t search, hzstd_str_t replacement, hzstd_text_replace_mode_t mode);
hzstd_str_t hzstd_text_repeat(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_int_t count);
hzstd_str_t hzstd_text_pad(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_int_t length, hzstd_str_t pad, hzstd_bool_t at_start);
hzstd_str_t hzstd_text_trim(hzstd_str_t text, hzstd_bool_t start, hzstd_bool_t end);
hzstd_str_t hzstd_text_from_byte(hzstd_allocator_t allocator, hzstd_u8_t byte);

hzstd_str_t hzstd_text_character_at(hzstd_str_t text, hzstd_int_t offset, const char *operation);
hzstd_int_t hzstd_text_next_character_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation);
hzstd_int_t hzstd_text_previous_character_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation);

hzstd_int_t hzstd_text_count_characters(hzstd_str_t text);
hzstd_int_t hzstd_text_count_character_offset(hzstd_str_t text, hzstd_int_t count);
hzstd_int_t hzstd_text_count_columns(hzstd_str_t text);

// ── Code points: the level below characters ──────────────────────────────────
// For code that really works on code points (a decoder, a protocol counting
// them, a stream's pieces); text as the user sees it is characters, and the
// character functions above are what code should use. Same offset rules as
// the character functions: the offset functions panic out of range and
// inside a code point, the boundary check never panics.

hzstd_int_t hzstd_text_code_point_at(hzstd_str_t text, hzstd_int_t offset, const char *operation);
hzstd_int_t hzstd_text_next_code_point_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation);
hzstd_int_t hzstd_text_previous_code_point_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation);
// Whether `offset` is a code point boundary; false outside [0, length].
hzstd_bool_t hzstd_text_is_code_point_boundary(hzstd_str_t text, hzstd_int_t offset);
hzstd_int_t hzstd_text_count_code_points(hzstd_str_t text);
// Whether `value` is a Unicode scalar value: 0 to 0x10FFFF without the
// surrogates 0xD800 to 0xDFFF, the values a code point function takes.
hzstd_bool_t hzstd_text_is_scalar_value(hzstd_int_t value);
// The number of UTF-8 bytes of `value` (1 to 4); panics, naming `operation`,
// unless it is a Unicode scalar value (0 to 0x10FFFF without the surrogates
// 0xD800 to 0xDFFF).
hzstd_int_t hzstd_text_code_point_length(hzstd_int_t value, const char *operation);
// Writes the UTF-8 bytes of `value` to `out`, as many as
// hzstd_text_code_point_length gave, which must have checked `value` first.
void hzstd_text_encode_code_point(hzstd_int_t value, char *out);
// The code point's UTF-8 text; panics as hzstd_text_code_point_length does.
hzstd_str_t hzstd_text_from_code_point(hzstd_allocator_t allocator, hzstd_int_t value);

// ── Alphabetical order (text/haze_collation.c) ───────────────────────────────

// A sort key: arbitrary bytes, never a str (alphabet.sortKey wraps them as
// Bytes), and their count in *length.
const hzstd_u8_t* hzstd_text_collation_key(hzstd_str_t text, hzstd_bool_t numeric, hzstd_int_t* length);
hzstd_int_t hzstd_text_collate(hzstd_str_t a, hzstd_str_t b, hzstd_bool_t numeric);
hzstd_int_t hzstd_text_compare_alphabetically(hzstd_str_t a, hzstd_str_t b, hzstd_bool_t numeric);
hzstd_str_t hzstd_text_collation_version(void);

#endif // HZSTD_TEXT_H
