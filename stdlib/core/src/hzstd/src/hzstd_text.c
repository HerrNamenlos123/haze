// The C side of Haze text; the rules are at the top of hzstd_text.h.

#include "../include/hzstd_text.h"
#include "../include/hzstd_runtime.h"

#include <inttypes.h>
#include <string.h>

// utf8proc (Unicode 16.0) is vendored and compiled into this translation unit,
// never linked as a shared library. Without UTF8PROC_STATIC its header falls
// back to __declspec(dllimport) on Windows, which clang rejects on the
// definitions that follow.
#define UTF8PROC_STATIC
#include "text/utf8proc.c"

#define HZSTD_TEXT_IS_CONTINUATION(b) ((((unsigned char)(b)) & 0xC0) == 0x80)
#define HZSTD_TEXT_IS_ASCII(b) (((unsigned char)(b)) < 0x80)

// ── UTF-8 validation ─────────────────────────────────────────────────────────

hzstd_utf8_scan_t hzstd_text_scan_utf8(const char *data, hzstd_int_t length)
{
  const unsigned char *s = (const unsigned char *)data;
  hzstd_int_t i = 0;
  while (i < length) {
    // Eight ASCII bytes at a time: most text is mostly ASCII.
    while (i + 8 <= length) {
      uint64_t word;
      memcpy(&word, s + i, 8);
      if (word & 0x8080808080808080ULL) {
        break;
      }
      i += 8;
    }
    if (i >= length) {
      break;
    }
    unsigned char c = s[i];
    if (c < 0x80) {
      i++;
      continue;
    }
    // The well-formed sequences of Unicode's table 3-7: no overlong forms, no
    // surrogates, nothing above U+10FFFF.
    hzstd_int_t need;
    unsigned char low = 0x80;
    unsigned char high = 0xBF;
    if (c >= 0xC2 && c <= 0xDF) {
      need = 1;
    } else if (c == 0xE0) {
      need = 2;
      low = 0xA0;
    } else if ((c >= 0xE1 && c <= 0xEC) || c == 0xEE || c == 0xEF) {
      need = 2;
    } else if (c == 0xED) {
      need = 2;
      high = 0x9F;
    } else if (c == 0xF0) {
      need = 3;
      low = 0x90;
    } else if (c >= 0xF1 && c <= 0xF3) {
      need = 3;
    } else if (c == 0xF4) {
      need = 3;
      high = 0x8F;
    } else {
      return (hzstd_utf8_scan_t) { .valid = i, .status = hzstd_utf8_status_invalid };
    }
    for (hzstd_int_t k = 1; k <= need; k++) {
      if (i + k >= length) {
        return (hzstd_utf8_scan_t) { .valid = i, .status = hzstd_utf8_status_incomplete };
      }
      unsigned char b = s[i + k];
      unsigned char lo = k == 1 ? low : 0x80;
      unsigned char hi = k == 1 ? high : 0xBF;
      if (b < lo || b > hi) {
        return (hzstd_utf8_scan_t) { .valid = i, .status = hzstd_utf8_status_invalid };
      }
    }
    i += need + 1;
  }
  return (hzstd_utf8_scan_t) { .valid = length, .status = hzstd_utf8_status_valid };
}

hzstd_bool_t hzstd_text_is_valid_utf8(const char *data, hzstd_int_t length)
{
  return hzstd_text_scan_utf8(data, length).status == hzstd_utf8_status_valid;
}

void hzstd_text_require_valid_utf8(const char *data, hzstd_int_t length, const char *operation)
{
  hzstd_utf8_scan_t scan = hzstd_text_scan_utf8(data, length);
  if (scan.status != hzstd_utf8_status_valid) {
    hzstd_panic_fmt_n(1,
                      "%s: the bytes are not valid UTF-8 (the first invalid sequence starts at byte %" PRId64
                      " of %" PRId64 "). A str always holds valid UTF-8; decode bytes that may not be text with "
                      "decodeText(), which returns an error instead.",
                      operation,
                      scan.valid,
                      length);
  }
}

// ── Decoding valid UTF-8 ─────────────────────────────────────────────────────

// A str that is not valid UTF-8 broke the invariant somewhere else; reading
// past its end would be worse than stopping here.
_Noreturn static void hzstd_text_panic_broken_invariant(hzstd_int_t offset)
{
  hzstd_panic_fmt("internal error: a str holds invalid UTF-8 at byte %" PRId64
                  ". Every way into a str must check its bytes; this one did not.",
                  offset);
}

static inline int32_t hzstd_text_decode_at(hzstd_str_t text, hzstd_int_t at, hzstd_int_t *size)
{
  const unsigned char *s = (const unsigned char *)text.data;
  unsigned char c = s[at];
  if (c < 0x80) {
    *size = 1;
    return c;
  }
  hzstd_int_t n = c >= 0xF0 ? 4 : c >= 0xE0 ? 3 : c >= 0xC0 ? 2 : 0;
  if (n == 0 || at + n > text.length) {
    hzstd_text_panic_broken_invariant(at);
  }
  *size = n;
  if (n == 2) {
    return ((int32_t)(c & 0x1F) << 6) | (s[at + 1] & 0x3F);
  }
  if (n == 3) {
    return ((int32_t)(c & 0x0F) << 12) | ((int32_t)(s[at + 1] & 0x3F) << 6) | (s[at + 2] & 0x3F);
  }
  return ((int32_t)(c & 0x07) << 18) | ((int32_t)(s[at + 1] & 0x3F) << 12) | ((int32_t)(s[at + 2] & 0x3F) << 6) |
         (s[at + 3] & 0x3F);
}

static inline int32_t hzstd_text_codepoint_at(hzstd_str_t text, hzstd_int_t at)
{
  hzstd_int_t size;
  return hzstd_text_decode_at(text, at, &size);
}

// The start of the code point before `at` (at > 0, at a code point start).
static inline hzstd_int_t hzstd_text_previous_codepoint(hzstd_str_t text, hzstd_int_t at)
{
  do {
    at--;
  } while (at > 0 && HZSTD_TEXT_IS_CONTINUATION(text.data[at]));
  return at;
}

// ── Character boundaries ─────────────────────────────────────────────────────

static inline hzstd_bool_t hzstd_text_is_anchor(int32_t codepoint)
{
  if (codepoint < 0x80) {
    return true;
  }
  const utf8proc_property_t *property = utf8proc_get_property(codepoint);
  if (property->indic_conjunct_break != UTF8PROC_INDIC_CONJUNCT_BREAK_NONE) {
    return false;
  }
  switch (property->boundclass) {
  case UTF8PROC_BOUNDCLASS_EXTEND:
  case UTF8PROC_BOUNDCLASS_ZWJ:
  case UTF8PROC_BOUNDCLASS_REGIONAL_INDICATOR:
  case UTF8PROC_BOUNDCLASS_EXTENDED_PICTOGRAPHIC:
  case UTF8PROC_BOUNDCLASS_E_ZWG:
  case UTF8PROC_BOUNDCLASS_E_BASE:
  case UTF8PROC_BOUNDCLASS_E_MODIFIER:
  case UTF8PROC_BOUNDCLASS_GLUE_AFTER_ZWJ:
  case UTF8PROC_BOUNDCLASS_E_BASE_GAZ:
    return false;
  default:
    return true;
  }
}

hzstd_int_t hzstd_text_cluster_start(hzstd_str_t text, hzstd_int_t offset)
{
  if (offset <= 0) {
    return 0;
  }
  if (offset >= text.length) {
    return text.length;
  }
  const char *s = text.data;
  hzstd_int_t at = offset;
  while (at > 0 && HZSTD_TEXT_IS_CONTINUATION(s[at])) {
    at--;
  }
  if (at > 0 && HZSTD_TEXT_IS_ASCII(s[at]) && HZSTD_TEXT_IS_ASCII(s[at - 1])) {
    return s[at - 1] == '\r' && s[at] == '\n' ? at - 1 : at;
  }

  while (at > 0) {
    // Back to an anchor (or the start), where the state machine starts exact.
    hzstd_int_t anchor = at;
    while (anchor > 0 && !hzstd_text_is_anchor(hzstd_text_codepoint_at(text, anchor))) {
      anchor = hzstd_text_previous_codepoint(text, anchor);
    }

    // The last break in (anchor, at].
    hzstd_int_t last_break = -1;
    if (anchor < at) {
      utf8proc_int32_t state = 0;
      hzstd_int_t size;
      int32_t current = hzstd_text_decode_at(text, anchor, &size);
      hzstd_int_t position = anchor + size;
      while (position <= at) {
        hzstd_int_t next_size;
        int32_t next = hzstd_text_decode_at(text, position, &next_size);
        if (utf8proc_grapheme_break_stateful(current, next, &state)) {
          last_break = position;
        }
        current = next;
        position += next_size;
      }
    }
    if (last_break >= 0) {
      return last_break;
    }
    if (anchor == 0) {
      return 0;
    }

    // The break right before an anchor depends only on the pair.
    hzstd_int_t before = hzstd_text_previous_codepoint(text, anchor);
    if (utf8proc_grapheme_break(hzstd_text_codepoint_at(text, before), hzstd_text_codepoint_at(text, anchor))) {
      return anchor;
    }
    at = before;
  }
  return 0;
}

hzstd_bool_t hzstd_text_is_boundary(hzstd_str_t text, hzstd_int_t offset)
{
  if (offset < 0 || offset > text.length) {
    return false;
  }
  if (offset == 0 || offset == text.length) {
    return true;
  }
  const char *s = text.data;
  if (HZSTD_TEXT_IS_CONTINUATION(s[offset])) {
    return false;
  }
  if (HZSTD_TEXT_IS_ASCII(s[offset]) && HZSTD_TEXT_IS_ASCII(s[offset - 1])) {
    return !(s[offset - 1] == '\r' && s[offset] == '\n');
  }
  return hzstd_text_cluster_start(text, offset) == offset;
}

hzstd_int_t hzstd_text_cluster_end(hzstd_str_t text, hzstd_int_t boundary)
{
  const char *s = text.data;
  hzstd_int_t length = text.length;
  if (boundary >= length) {
    return length;
  }
  if (HZSTD_TEXT_IS_ASCII(s[boundary]) && (boundary + 1 == length || HZSTD_TEXT_IS_ASCII(s[boundary + 1]))) {
    if (s[boundary] == '\r' && boundary + 1 < length && s[boundary + 1] == '\n') {
      return boundary + 2;
    }
    return boundary + 1;
  }
  utf8proc_int32_t state = 0;
  hzstd_int_t size;
  int32_t current = hzstd_text_decode_at(text, boundary, &size);
  hzstd_int_t position = boundary + size;
  while (position < length) {
    hzstd_int_t next_size;
    int32_t next = hzstd_text_decode_at(text, position, &next_size);
    if (utf8proc_grapheme_break_stateful(current, next, &state)) {
      return position;
    }
    current = next;
    position += next_size;
  }
  return length;
}

_Noreturn static void hzstd_text_panic_inside_code_point(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_int_t start = offset;
  while (start > 0 && HZSTD_TEXT_IS_CONTINUATION(text.data[start])) {
    start--;
  }
  hzstd_int_t end = offset;
  while (end < text.length && HZSTD_TEXT_IS_CONTINUATION(text.data[end])) {
    end++;
  }
  hzstd_panic_fmt_n(2,
                    "%s: string offset %" PRId64 " is inside a code point: bytes %" PRId64 " to %" PRId64
                    " are one UTF-8 sequence. Haze addresses text by byte offset and never splits a code point. "
                    "This usually means a character count was used as a byte offset, which only works for ASCII "
                    "text. Convert counts with countCharacterOffset(n).",
                    operation,
                    offset,
                    start,
                    end);
}

void hzstd_text_require_code_point_boundary(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_assert_fmt(offset >= 0 && offset <= text.length,
                   "internal error: %s checks a code point boundary outside its string",
                   operation);
  if (offset < text.length && HZSTD_TEXT_IS_CONTINUATION(text.data[offset])) {
    hzstd_text_panic_inside_code_point(text, offset, operation);
  }
}

// ── Byte access ──────────────────────────────────────────────────────────────

hzstd_u8_t hzstd_text_byte(hzstd_str_t text, hzstd_int_t index)
{
  if (index < 0 || index >= text.length) {
    hzstd_panic_fmt_n(1,
                      "string byte access index out of range [%" PRId64 "] with length %" PRId64,
                      index,
                      text.length);
  }
  return (hzstd_u8_t)text.data[index];
}

hzstd_u8_t hzstd_text_at(hzstd_str_t text, hzstd_int_t index, const char *operation)
{
  hzstd_int_t at = index < 0 ? index + text.length : index;
  if (at < 0 || at >= text.length) {
    hzstd_panic_fmt_n(2,
                      "%s: index out of range [%" PRId64 "] with length %" PRId64,
                      operation,
                      index,
                      text.length);
  }
  return (hzstd_u8_t)text.data[at];
}

// ── Searching ────────────────────────────────────────────────────────────────

// The first byte match of `search` (non-empty) starting at or after `from`.
static hzstd_int_t hzstd_text_raw_find(hzstd_str_t text, hzstd_str_t search, hzstd_int_t from)
{
  hzstd_int_t last = text.length - search.length;
  hzstd_int_t at = from;
  char first = search.data[0];
  while (at <= last) {
    const char *hit = memchr(text.data + at, first, (size_t)(last - at + 1));
    if (!hit) {
      return -1;
    }
    at = hit - text.data;
    if (memcmp(text.data + at + 1, search.data + 1, (size_t)(search.length - 1)) == 0) {
      return at;
    }
    at++;
  }
  return -1;
}

// The last byte match of `search` (non-empty) starting at or before `until`.
static hzstd_int_t hzstd_text_raw_find_last(hzstd_str_t text, hzstd_str_t search, hzstd_int_t until)
{
  hzstd_int_t at = text.length - search.length;
  if (until < at) {
    at = until;
  }
  char first = search.data[0];
  for (; at >= 0; at--) {
    if (text.data[at] == first && memcmp(text.data + at, search.data, (size_t)search.length) == 0) {
      return at;
    }
  }
  return -1;
}

static inline hzstd_bool_t hzstd_text_aligned_at(hzstd_str_t text, hzstd_int_t at, hzstd_int_t length)
{
  return hzstd_text_is_boundary(text, at) && hzstd_text_is_boundary(text, at + length);
}

// The first aligned match at or after `from` (in [0, length]); -1 for none.
static hzstd_int_t hzstd_text_find_from(hzstd_str_t text, hzstd_str_t search, hzstd_int_t from)
{
  if (search.length == 0) {
    if (hzstd_text_is_boundary(text, from)) {
      return from;
    }
    return hzstd_text_cluster_end(text, hzstd_text_cluster_start(text, from));
  }
  hzstd_int_t at = from;
  while (at <= text.length - search.length) {
    at = hzstd_text_raw_find(text, search, at);
    if (at < 0) {
      return -1;
    }
    if (hzstd_text_aligned_at(text, at, search.length)) {
      return at;
    }
    at++;
  }
  return -1;
}

// The last aligned match starting at or before `until` (in [0, length]).
static hzstd_int_t hzstd_text_find_last_until(hzstd_str_t text, hzstd_str_t search, hzstd_int_t until)
{
  if (search.length == 0) {
    return hzstd_text_cluster_start(text, until);
  }
  hzstd_int_t at = until;
  while (at >= 0) {
    at = hzstd_text_raw_find_last(text, search, at);
    if (at < 0) {
      return -1;
    }
    if (hzstd_text_aligned_at(text, at, search.length)) {
      return at;
    }
    at--;
  }
  return -1;
}

// Positions live on a band: a negative one wraps once, then the string is a
// stretch of an infinite line. A forward search from the left of it searches
// all of it, from the right of it finds nothing.
hzstd_int_t hzstd_text_find_index(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position)
{
  hzstd_int_t from = has_position ? position : 0;
  if (from < 0) {
    from += text.length;
  }
  if (from < 0) {
    from = 0;
  }
  if (from > text.length) {
    return -1;
  }
  return hzstd_text_find_from(text, search, from);
}

// `position` is the last offset a match may start at (default: the end).
// Backward, the band mirrors: from the right of the string it searches all of
// it, from the left of it it finds nothing.
hzstd_int_t hzstd_text_find_last_index(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position)
{
  hzstd_int_t until = has_position ? position : text.length;
  if (until < 0) {
    until += text.length;
  }
  if (until < 0) {
    return -1;
  }
  if (until > text.length) {
    until = text.length;
  }
  return hzstd_text_find_last_until(text, search, until);
}

hzstd_bool_t hzstd_text_contains(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position)
{
  return hzstd_text_find_index(text, search, position, has_position) >= 0;
}

static inline hzstd_bool_t hzstd_text_matches_at(hzstd_str_t text, hzstd_str_t search, hzstd_int_t at)
{
  if (at < 0 || at + search.length > text.length) {
    return false;
  }
  if (search.length > 0 && memcmp(text.data + at, search.data, (size_t)search.length) != 0) {
    return false;
  }
  return hzstd_text_aligned_at(text, at, search.length);
}

// Outside the string nothing starts or ends but the empty string.
hzstd_bool_t hzstd_text_starts_with(hzstd_str_t text, hzstd_str_t search, hzstd_int_t position, hzstd_bool_t has_position)
{
  hzstd_int_t at = has_position ? position : 0;
  if (at < 0) {
    at += text.length;
  }
  if (at < 0 || at > text.length) {
    return search.length == 0;
  }
  return hzstd_text_matches_at(text, search, at);
}

hzstd_bool_t hzstd_text_ends_with(hzstd_str_t text, hzstd_str_t search, hzstd_int_t end_position, hzstd_bool_t has_end_position)
{
  hzstd_int_t end = has_end_position ? end_position : text.length;
  if (end < 0) {
    end += text.length;
  }
  if (end < 0 || end > text.length) {
    return search.length == 0;
  }
  return hzstd_text_matches_at(text, search, end - search.length);
}

// ── Cutting ──────────────────────────────────────────────────────────────────

hzstd_str_t hzstd_text_slice(hzstd_str_t text,
                             hzstd_int_t start,
                             hzstd_bool_t has_start,
                             hzstd_int_t end,
                             hzstd_bool_t has_end,
                             const char *operation)
{
  hzstd_int_t from = has_start ? start : 0;
  hzstd_int_t to = has_end ? end : text.length;
  if (from < 0) {
    from += text.length;
  }
  if (to < 0) {
    to += text.length;
  }
  from = from < 0 ? 0 : from > text.length ? text.length : from;
  to = to < 0 ? 0 : to > text.length ? text.length : to;
  if (to < from) {
    to = from;
  }
  hzstd_text_require_code_point_boundary(text, from, operation);
  hzstd_text_require_code_point_boundary(text, to, operation);
  return HZSTD_STRING(text.data + from, to - from);
}

static void hzstd_text_push_part(hzstd_dynamic_array_t *parts, hzstd_str_t text, hzstd_int_t from, hzstd_int_t to)
{
  HZSTD_ARRAY_PUSH(parts, hzstd_str_t, HZSTD_STRING(text.data + from, to - from));
}

// JavaScript's split, on aligned matches: "" splits into characters.
hzstd_dynamic_array_t *hzstd_text_split(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_str_t separator, hzstd_int_t limit, hzstd_bool_t has_limit)
{
  if (has_limit && limit < 0) {
    hzstd_panic_fmt_n(1, "str.split: the limit %" PRId64 " is negative", limit);
  }
  hzstd_int_t max_parts = has_limit ? limit : INT64_MAX;
  hzstd_dynamic_array_t *parts = HZSTD_DYNAMIC_ARRAY_CREATE(allocator, hzstd_str_t, 4, "str");
  if (max_parts == 0) {
    return parts;
  }
  if (separator.length == 0) {
    hzstd_int_t at = 0;
    while (at < text.length && (hzstd_int_t)hzstd_dynamic_array_size(parts) < max_parts) {
      hzstd_int_t end = hzstd_text_cluster_end(text, at);
      hzstd_text_push_part(parts, text, at, end);
      at = end;
    }
    return parts;
  }
  hzstd_int_t part_start = 0;
  hzstd_int_t search_from = 0;
  while (true) {
    hzstd_int_t at = hzstd_text_find_from(text, separator, search_from);
    if (at < 0) {
      break;
    }
    hzstd_text_push_part(parts, text, part_start, at);
    if ((hzstd_int_t)hzstd_dynamic_array_size(parts) >= max_parts) {
      return parts;
    }
    part_start = at + separator.length;
    search_from = part_start;
  }
  hzstd_text_push_part(parts, text, part_start, text.length);
  return parts;
}

// ── Building ─────────────────────────────────────────────────────────────────

static char *hzstd_text_allocate(hzstd_allocator_t allocator, hzstd_int_t length)
{
  char *buffer = hzstd_allocate_unscanned(allocator, (size_t)length, "str");
  if (!buffer) {
    hzstd_panic_fmt("out of memory");
  }
  return buffer;
}

static hzstd_int_t hzstd_text_checked_add(hzstd_int_t a, hzstd_int_t b, const char *operation)
{
  if (b > INT64_MAX - a) {
    hzstd_panic_fmt_n(2, "%s: the result would be too large", operation);
  }
  return a + b;
}

static hzstd_int_t hzstd_text_checked_multiply(hzstd_int_t a, hzstd_int_t b, const char *operation)
{
  if (a != 0 && b > INT64_MAX / a) {
    hzstd_panic_fmt_n(2, "%s: the result would be too large", operation);
  }
  return a * b;
}

// The aligned matches to replace, in order. Empty search: every boundary.
hzstd_str_t hzstd_text_replace(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_str_t search, hzstd_str_t replacement, hzstd_text_replace_mode_t mode)
{
  const char *operation = mode == hzstd_text_replace_all ? "str.replace" : mode == hzstd_text_replace_first ? "str.replaceFirst" : "str.replaceLast";
  if (mode != hzstd_text_replace_all) {
    hzstd_int_t at = mode == hzstd_text_replace_first ? hzstd_text_find_from(text, search, 0)
                                                      : hzstd_text_find_last_until(text, search, text.length);
    if (at < 0) {
      return text;
    }
    hzstd_int_t length = hzstd_text_checked_add(text.length - search.length, replacement.length, operation);
    char *buffer = hzstd_text_allocate(allocator, length);
    memcpy(buffer, text.data, (size_t)at);
    memcpy(buffer + at, replacement.data, (size_t)replacement.length);
    memcpy(buffer + at + replacement.length, text.data + at + search.length, (size_t)(text.length - at - search.length));
    return HZSTD_STRING(buffer, length);
  }

  // Count first, so the result is allocated once.
  hzstd_int_t count = 0;
  hzstd_int_t from = 0;
  while (from <= text.length) {
    hzstd_int_t at = hzstd_text_find_from(text, search, from);
    if (at < 0) {
      break;
    }
    count++;
    if (search.length == 0) {
      if (at == text.length) {
        break;
      }
      from = hzstd_text_cluster_end(text, at);
    } else {
      from = at + search.length;
    }
  }
  if (count == 0) {
    return text;
  }
  hzstd_int_t grow = hzstd_text_checked_multiply(count, replacement.length, operation);
  hzstd_int_t length = hzstd_text_checked_add(text.length - count * search.length, grow, operation);
  char *buffer = hzstd_text_allocate(allocator, length);
  hzstd_int_t written = 0;
  hzstd_int_t copied = 0;
  from = 0;
  for (hzstd_int_t i = 0; i < count; i++) {
    hzstd_int_t at = hzstd_text_find_from(text, search, from);
    memcpy(buffer + written, text.data + copied, (size_t)(at - copied));
    written += at - copied;
    memcpy(buffer + written, replacement.data, (size_t)replacement.length);
    written += replacement.length;
    copied = at + search.length;
    if (search.length == 0) {
      from = at == text.length ? at : hzstd_text_cluster_end(text, at);
    } else {
      from = copied;
    }
  }
  memcpy(buffer + written, text.data + copied, (size_t)(text.length - copied));
  return HZSTD_STRING(buffer, length);
}

hzstd_str_t hzstd_text_repeat(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_int_t count)
{
  if (count < 0) {
    hzstd_panic_fmt_n(1, "str.repeat: the count %" PRId64 " is negative", count);
  }
  if (count == 0 || text.length == 0) {
    return HZSTD_STRING("", 0);
  }
  if (count == 1) {
    return text;
  }
  hzstd_int_t length = hzstd_text_checked_multiply(text.length, count, "str.repeat");
  char *buffer = hzstd_text_allocate(allocator, length);
  for (hzstd_int_t i = 0; i < count; i++) {
    memcpy(buffer + i * text.length, text.data, (size_t)text.length);
  }
  return HZSTD_STRING(buffer, length);
}

// Whole pads until the text is at least `length` bytes long: the result can
// be longer than asked, never a pad cut in half.
hzstd_str_t hzstd_text_pad(hzstd_allocator_t allocator, hzstd_str_t text, hzstd_int_t length, hzstd_str_t pad, hzstd_bool_t at_start)
{
  if (text.length >= length || pad.length == 0) {
    return text;
  }
  hzstd_int_t missing = length - text.length;
  hzstd_int_t pads = missing / pad.length + (missing % pad.length != 0 ? 1 : 0);
  hzstd_int_t pad_bytes = pads * pad.length;
  hzstd_int_t total = text.length + pad_bytes;
  char *buffer = hzstd_text_allocate(allocator, total);
  hzstd_int_t pad_at = at_start ? 0 : text.length;
  for (hzstd_int_t i = 0; i < pads; i++) {
    memcpy(buffer + pad_at + i * pad.length, pad.data, (size_t)pad.length);
  }
  memcpy(buffer + (at_start ? pad_bytes : 0), text.data, (size_t)text.length);
  return HZSTD_STRING(buffer, total);
}

// Unicode's White_Space property (PropList.txt, unchanged since 6.3).
static inline hzstd_bool_t hzstd_text_is_white_space(int32_t c)
{
  return (c >= 0x09 && c <= 0x0D) || c == 0x20 || c == 0x85 || c == 0xA0 || c == 0x1680 || (c >= 0x2000 && c <= 0x200A) ||
         c == 0x2028 || c == 0x2029 || c == 0x202F || c == 0x205F || c == 0x3000;
}

// A character is whitespace when every code point in it is.
static hzstd_bool_t hzstd_text_is_white_space_cluster(hzstd_str_t text, hzstd_int_t start, hzstd_int_t end)
{
  hzstd_int_t at = start;
  while (at < end) {
    hzstd_int_t size;
    int32_t c = hzstd_text_decode_at(text, at, &size);
    if (!hzstd_text_is_white_space(c)) {
      return false;
    }
    at += size;
  }
  return true;
}

hzstd_str_t hzstd_text_trim(hzstd_str_t text, hzstd_bool_t start, hzstd_bool_t end)
{
  hzstd_int_t from = 0;
  hzstd_int_t to = text.length;
  if (start) {
    while (from < to) {
      hzstd_int_t next = hzstd_text_cluster_end(text, from);
      if (!hzstd_text_is_white_space_cluster(text, from, next)) {
        break;
      }
      from = next;
    }
  }
  if (end) {
    while (to > from) {
      hzstd_int_t previous = hzstd_text_cluster_start(text, to - 1);
      if (previous < from || !hzstd_text_is_white_space_cluster(text, previous, to)) {
        break;
      }
      to = previous;
    }
  }
  return HZSTD_STRING(text.data + from, to - from);
}

void hzstd_text_require_ascii(hzstd_u8_t byte, const char *operation)
{
  if (byte >= 0x80) {
    hzstd_panic_fmt_n(2,
                      "%s: the byte 0x%02X is not ASCII. A single byte above 0x7F is never a whole "
                      "UTF-8 character; build such text from str values instead.",
                      operation,
                      (unsigned)byte);
  }
}

hzstd_str_t hzstd_text_from_byte(hzstd_allocator_t allocator, hzstd_u8_t byte)
{
  hzstd_text_require_ascii(byte, "str.fromByte");
  char *buffer = hzstd_text_allocate(allocator, 1);
  buffer[0] = (char)byte;
  return HZSTD_STRING(buffer, 1);
}

// ── Characters ───────────────────────────────────────────────────────────────

void hzstd_text_require_in_range(hzstd_str_t text, hzstd_int_t offset, hzstd_int_t low, hzstd_int_t high, const char *operation)
{
  if (offset < low || offset > high) {
    hzstd_panic_fmt_n(2,
                      "%s: offset %" PRId64 " is out of range for a string of %" PRId64 " bytes",
                      operation,
                      offset,
                      text.length);
  }
}

hzstd_str_t hzstd_text_character_at(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 0, text.length - 1, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  hzstd_int_t end = hzstd_text_cluster_end(text, offset);
  return HZSTD_STRING(text.data + offset, end - offset);
}

hzstd_int_t hzstd_text_next_character_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 0, text.length - 1, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  return hzstd_text_cluster_end(text, offset);
}

hzstd_int_t hzstd_text_previous_character_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 1, text.length, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  return hzstd_text_cluster_start(text, offset - 1);
}

// ── Walks ────────────────────────────────────────────────────────────────────

hzstd_int_t hzstd_text_count_characters(hzstd_str_t text)
{
  hzstd_int_t count = 0;
  hzstd_int_t at = 0;
  while (at < text.length) {
    at = hzstd_text_cluster_end(text, at);
    count++;
  }
  return count;
}

// The byte offset after `count` characters; a negative count counts from the
// end. Past either end it stops there, like slice clamps.
hzstd_int_t hzstd_text_count_character_offset(hzstd_str_t text, hzstd_int_t count)
{
  if (count >= 0) {
    hzstd_int_t at = 0;
    for (hzstd_int_t i = 0; i < count && at < text.length; i++) {
      at = hzstd_text_cluster_end(text, at);
    }
    return at;
  }
  hzstd_int_t at = text.length;
  for (hzstd_int_t i = 0; i < -count && at > 0; i++) {
    at = hzstd_text_cluster_start(text, at - 1);
  }
  return at;
}

// ── Code points ──────────────────────────────────────────────────────────────

hzstd_int_t hzstd_text_code_point_at(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 0, text.length - 1, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  return hzstd_text_codepoint_at(text, offset);
}

hzstd_int_t hzstd_text_next_code_point_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 0, text.length - 1, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  hzstd_int_t size;
  hzstd_text_decode_at(text, offset, &size);
  return offset + size;
}

hzstd_int_t hzstd_text_previous_code_point_offset(hzstd_str_t text, hzstd_int_t offset, const char *operation)
{
  hzstd_text_require_in_range(text, offset, 1, text.length, operation);
  hzstd_text_require_code_point_boundary(text, offset, operation);
  return hzstd_text_previous_codepoint(text, offset);
}

hzstd_bool_t hzstd_text_is_code_point_boundary(hzstd_str_t text, hzstd_int_t offset)
{
  if (offset < 0 || offset > text.length) {
    return false;
  }
  return offset == text.length || !HZSTD_TEXT_IS_CONTINUATION(text.data[offset]);
}

hzstd_int_t hzstd_text_count_code_points(hzstd_str_t text)
{
  hzstd_int_t count = 0;
  for (hzstd_int_t at = 0; at < text.length; at++) {
    if (!HZSTD_TEXT_IS_CONTINUATION(text.data[at])) {
      count++;
    }
  }
  return count;
}

hzstd_bool_t hzstd_text_is_scalar_value(hzstd_int_t value)
{
  return value >= 0 && value <= 0x10FFFF && !(value >= 0xD800 && value <= 0xDFFF);
}

hzstd_int_t hzstd_text_code_point_length(hzstd_int_t value, const char *operation)
{
  if (value < 0) {
    hzstd_panic_fmt("%s: %" PRId64 " is not a Unicode scalar value (0 to 0x10FFFF, without "
                    "the surrogates 0xD800 to 0xDFFF)",
                    operation,
                    value);
  }
  if (!hzstd_text_is_scalar_value(value)) {
    hzstd_panic_fmt("%s: 0x%" PRIX64 " is not a Unicode scalar value (0 to 0x10FFFF, without "
                    "the surrogates 0xD800 to 0xDFFF)",
                    operation,
                    (uint64_t)value);
  }
  if (value < 0x80) {
    return 1;
  }
  if (value < 0x800) {
    return 2;
  }
  if (value < 0x10000) {
    return 3;
  }
  return 4;
}

void hzstd_text_encode_code_point(hzstd_int_t value, char *out)
{
  if (value < 0x80) {
    out[0] = (char)value;
  } else if (value < 0x800) {
    out[0] = (char)(0xC0 | (value >> 6));
    out[1] = (char)(0x80 | (value & 0x3F));
  } else if (value < 0x10000) {
    out[0] = (char)(0xE0 | (value >> 12));
    out[1] = (char)(0x80 | ((value >> 6) & 0x3F));
    out[2] = (char)(0x80 | (value & 0x3F));
  } else {
    out[0] = (char)(0xF0 | (value >> 18));
    out[1] = (char)(0x80 | ((value >> 12) & 0x3F));
    out[2] = (char)(0x80 | ((value >> 6) & 0x3F));
    out[3] = (char)(0x80 | (value & 0x3F));
  }
}

hzstd_str_t hzstd_text_from_code_point(hzstd_allocator_t allocator, hzstd_int_t value)
{
  hzstd_int_t length = hzstd_text_code_point_length(value, "str.fromCodePoint");
  char *text = hzstd_text_allocate(allocator, length);
  hzstd_text_encode_code_point(value, text);
  return HZSTD_STRING(text, length);
}

// Monospace columns of one character: its widest code point (so an emoji
// sequence is as wide as one emoji), 2 for a flag or an emoji asked for with
// U+FE0F, at least 1.
static hzstd_int_t hzstd_text_cluster_columns(hzstd_str_t text, hzstd_int_t start, hzstd_int_t end)
{
  hzstd_int_t width = 0;
  hzstd_int_t regional_indicators = 0;
  hzstd_int_t at = start;
  while (at < end) {
    hzstd_int_t size;
    int32_t c = hzstd_text_decode_at(text, at, &size);
    int w = utf8proc_charwidth(c);
    if (w > width) {
      width = w;
    }
    if (c == 0xFE0F) {
      width = 2;
    }
    if (c >= 0x1F1E6 && c <= 0x1F1FF) {
      regional_indicators++;
    }
    at += size;
  }
  if (regional_indicators == 2) {
    width = 2;
  }
  return width < 1 ? 1 : width;
}

hzstd_int_t hzstd_text_count_columns(hzstd_str_t text)
{
  hzstd_int_t columns = 0;
  hzstd_int_t at = 0;
  while (at < text.length) {
    hzstd_int_t end = hzstd_text_cluster_end(text, at);
    columns += end - at == 1 ? 1 : hzstd_text_cluster_columns(text, at, end);
    at = end;
  }
  return columns;
}

// ── Turning bytes into text ──────────────────────────────────────────────────

// The bytes of the broken sequence that starts `s` (n > 0, not UTF-8 there):
// its lead byte and the continuation bytes that still fitted it, which
// become one U+FFFD (Unicode's "maximal subpart" practice).
static hzstd_int_t hzstd_text_invalid_subpart_length(const char *s, hzstd_int_t n)
{
  hzstd_int_t skip = 1;
  while (skip < n && skip < 4 && HZSTD_TEXT_IS_CONTINUATION(s[skip]) &&
         hzstd_text_scan_utf8(s, skip + 1).status == hzstd_utf8_status_incomplete) {
    skip++;
  }
  return skip;
}

hzstd_text_decode_result_t hzstd_text_decode(hzstd_allocator_t allocator,
                                             const char *data,
                                             hzstd_int_t length,
                                             hzstd_bool_t line_endings,
                                             hzstd_bool_t drop_bom,
                                             hzstd_bool_t replace_invalid)
{
  hzstd_int_t start = 0;
  if (drop_bom && length >= 3 && (unsigned char)data[0] == 0xEF && (unsigned char)data[1] == 0xBB &&
      (unsigned char)data[2] == 0xBF) {
    start = 3;
  }
  const char *s = data + start;
  hzstd_int_t n = length - start;
  hzstd_utf8_scan_t scan = hzstd_text_scan_utf8(s, n);
  hzstd_bool_t has_cr = line_endings && n > 0 && memchr(s, '\r', (size_t)n) != NULL;

  if (scan.status == hzstd_utf8_status_valid && !has_cr) {
    return (hzstd_text_decode_result_t) { .text = HZSTD_STRING(s, n), .invalid_offset = -1 };
  }
  if (scan.status != hzstd_utf8_status_valid && !replace_invalid) {
    return (hzstd_text_decode_result_t) { .text = HZSTD_STRING("", 0), .invalid_offset = start + scan.valid };
  }

  // Rebuild: each invalid sequence (as far as it got) becomes U+FFFD, the
  // replacement character; CRLF and CR become LF. Never longer than 3 bytes
  // out per byte in.
  char *buffer = hzstd_text_allocate(allocator, n * 3 > 0 ? n * 3 : 1);
  hzstd_int_t written = 0;
  hzstd_int_t at = 0;
  while (at < n) {
    hzstd_utf8_scan_t rest = hzstd_text_scan_utf8(s + at, n - at);
    hzstd_int_t good = rest.valid;
    for (hzstd_int_t i = 0; i < good; i++) {
      char c = s[at + i];
      if (line_endings && c == '\r') {
        buffer[written++] = '\n';
        if (i + 1 < good && s[at + i + 1] == '\n') {
          i++;
        }
        continue;
      }
      buffer[written++] = c;
    }
    at += good;
    if (rest.status == hzstd_utf8_status_valid) {
      break;
    }
    buffer[written++] = (char)0xEF;
    buffer[written++] = (char)0xBF;
    buffer[written++] = (char)0xBD;
    at += hzstd_text_invalid_subpart_length(s + at, n - at);
  }
  return (hzstd_text_decode_result_t) { .text = HZSTD_STRING(buffer, written), .invalid_offset = -1 };
}

// ── Other encodings ──────────────────────────────────────────────────────────

static inline uint32_t hzstd_text_utf16_unit(const unsigned char *p, hzstd_bool_t big_endian)
{
  return big_endian ? ((uint32_t)p[0] << 8) | p[1] : ((uint32_t)p[1] << 8) | p[0];
}

static hzstd_int_t hzstd_text_put_utf8(char *out, uint32_t codepoint)
{
  hzstd_int_t n = codepoint < 0x80 ? 1 : codepoint < 0x800 ? 2 : codepoint < 0x10000 ? 3 : 4;
  hzstd_text_encode_code_point((hzstd_int_t)codepoint, out);
  return n;
}

// UTF-16 to UTF-8, nothing else changed. Invalid units (a surrogate without
// its pair, an odd byte at the end) become U+FFFD with `replace_invalid`,
// else the result is the byte offset of the first one (-1 when none).
static hzstd_int_t hzstd_text_utf16_to_utf8(const unsigned char *s,
                                            hzstd_int_t length,
                                            hzstd_bool_t big_endian,
                                            hzstd_bool_t replace_invalid,
                                            char *out,
                                            hzstd_int_t *written)
{
  hzstd_int_t w = 0;
  hzstd_int_t at = 0;
  while (at < length) {
    uint32_t codepoint = 0xFFFD;
    hzstd_int_t size = at + 1 < length ? 2 : 1;
    hzstd_bool_t valid = false;
    if (size == 2) {
      uint32_t unit = hzstd_text_utf16_unit(s + at, big_endian);
      if (unit < 0xD800 || unit > 0xDFFF) {
        codepoint = unit;
        valid = true;
      }
      else if (unit <= 0xDBFF && at + 3 < length) {
        uint32_t low = hzstd_text_utf16_unit(s + at + 2, big_endian);
        if (low >= 0xDC00 && low <= 0xDFFF) {
          codepoint = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
          size = 4;
          valid = true;
        }
      }
    }
    if (!valid && !replace_invalid) {
      return at;
    }
    w += hzstd_text_put_utf8(out + w, codepoint);
    at += size;
  }
  *written = w;
  return -1;
}

hzstd_text_decode_result_t hzstd_text_decode_as(hzstd_allocator_t allocator,
                                                const char *data,
                                                hzstd_int_t length,
                                                hzstd_int_t encoding,
                                                hzstd_bool_t line_endings,
                                                hzstd_bool_t drop_bom,
                                                hzstd_bool_t replace_invalid)
{
  const unsigned char *s = (const unsigned char *)data;
  char *utf8;
  hzstd_int_t written = 0;
  switch (encoding) {
  case HZSTD_TEXT_ENCODING_UTF8:
    return hzstd_text_decode(allocator, data, length, line_endings, drop_bom, replace_invalid);
  case HZSTD_TEXT_ENCODING_UTF16LE:
  case HZSTD_TEXT_ENCODING_UTF16BE: {
    // A unit is at most 3 bytes of UTF-8 (a pair of two is 4); an odd byte
    // at the end becomes 3.
    utf8 = hzstd_text_allocate(allocator, hzstd_text_checked_add(hzstd_text_checked_multiply(length / 2, 3, "Bytes.decodeText"), 3, "Bytes.decodeText"));
    hzstd_int_t invalid = hzstd_text_utf16_to_utf8(s, length, encoding == HZSTD_TEXT_ENCODING_UTF16BE, replace_invalid, utf8, &written);
    if (invalid >= 0) {
      return (hzstd_text_decode_result_t) { .text = HZSTD_STRING("", 0), .invalid_offset = invalid };
    }
    break;
  }
  case HZSTD_TEXT_ENCODING_LATIN1:
    utf8 = hzstd_text_allocate(allocator, length > 0 ? hzstd_text_checked_multiply(length, 2, "Bytes.decodeText") : 1);
    for (hzstd_int_t i = 0; i < length; i++) {
      written += hzstd_text_put_utf8(utf8 + written, s[i]);
    }
    break;
  default:
    hzstd_panic_fmt("Bytes.decodeText: %" PRId64 " is not a TextEncoding", (int64_t)encoding);
  }
  // Valid UTF-8 now: the rest is decodeText()'s normalizing, which hands out
  // a view of `utf8` when it changes nothing.
  return hzstd_text_decode(allocator, utf8, written, line_endings, drop_bom, false);
}

hzstd_text_encode_result_t hzstd_text_encode(hzstd_allocator_t allocator,
                                             hzstd_str_t text,
                                             hzstd_int_t encoding,
                                             hzstd_bool_t crlf_line_endings,
                                             hzstd_bool_t replace_unencodable)
{
  if (encoding < HZSTD_TEXT_ENCODING_UTF8 || encoding > HZSTD_TEXT_ENCODING_LATIN1) {
    hzstd_panic_fmt("Bytes.encodeText: %" PRId64 " is not a TextEncoding", (int64_t)encoding);
  }
  hzstd_int_t breaks = 0;
  if (crlf_line_endings) {
    for (hzstd_int_t i = 0; i < text.length; i++) {
      breaks += text.data[i] == '\n' && (i == 0 || text.data[i - 1] != '\r');
    }
  }
  // Per byte of UTF-8 at most one unit of UTF-16 (a 4-byte code point is two
  // units), one byte of Latin-1; plus the CRs that come in.
  hzstd_int_t unit = encoding == HZSTD_TEXT_ENCODING_UTF16LE || encoding == HZSTD_TEXT_ENCODING_UTF16BE ? 2 : 1;
  hzstd_int_t capacity = hzstd_text_checked_multiply(hzstd_text_checked_add(text.length, breaks, "Bytes.encodeText"), unit, "Bytes.encodeText");
  unsigned char *out = (unsigned char *)hzstd_text_allocate(allocator, capacity > 0 ? capacity : 1);
  hzstd_int_t w = 0;
  hzstd_int_t at = 0;
  while (at < text.length) {
    hzstd_int_t size = 0;
    uint32_t codepoint = (uint32_t)hzstd_text_decode_at(text, at, &size);
    if (crlf_line_endings && codepoint == '\n' && (at == 0 || text.data[at - 1] != '\r')) {
      if (unit == 2) {
        out[w++] = encoding == HZSTD_TEXT_ENCODING_UTF16BE ? 0 : '\r';
        out[w++] = encoding == HZSTD_TEXT_ENCODING_UTF16BE ? '\r' : 0;
      }
      else {
        out[w++] = '\r';
      }
    }
    switch (encoding) {
    case HZSTD_TEXT_ENCODING_UTF8:
      memcpy(out + w, text.data + at, (size_t)size);
      w += size;
      break;
    case HZSTD_TEXT_ENCODING_UTF16LE:
    case HZSTD_TEXT_ENCODING_UTF16BE: {
      uint32_t units[2] = { codepoint, 0 };
      int count = 1;
      if (codepoint >= 0x10000) {
        units[0] = 0xD800 + ((codepoint - 0x10000) >> 10);
        units[1] = 0xDC00 + ((codepoint - 0x10000) & 0x3FF);
        count = 2;
      }
      for (int k = 0; k < count; k++) {
        unsigned char high = (unsigned char)(units[k] >> 8);
        unsigned char low = (unsigned char)(units[k] & 0xFF);
        out[w++] = encoding == HZSTD_TEXT_ENCODING_UTF16BE ? high : low;
        out[w++] = encoding == HZSTD_TEXT_ENCODING_UTF16BE ? low : high;
      }
      break;
    }
    default:
      if (codepoint > 0xFF) {
        if (!replace_unencodable) {
          return (hzstd_text_encode_result_t) { .data = NULL, .length = 0, .unencodable_offset = at };
        }
        codepoint = '?';
      }
      out[w++] = (unsigned char)codepoint;
      break;
    }
    at += size;
  }
  return (hzstd_text_encode_result_t) { .data = w > 0 ? out : NULL, .length = w, .unencodable_offset = -1 };
}

hzstd_int_t hzstd_text_guess_encoding(const char *data, hzstd_int_t length)
{
  const unsigned char *s = (const unsigned char *)data;
  if (length >= 3 && s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF) {
    return HZSTD_TEXT_ENCODING_UTF8;
  }
  if (length >= 2 && s[0] == 0xFF && s[1] == 0xFE) {
    return HZSTD_TEXT_ENCODING_UTF16LE;
  }
  if (length >= 2 && s[0] == 0xFE && s[1] == 0xFF) {
    return HZSTD_TEXT_ENCODING_UTF16BE;
  }
  // UTF-8 and Latin-1 text never has a NUL as its second byte; UTF-16LE
  // starting with two ASCII characters has one there and as the fourth.
  if (length >= 4 && length % 2 == 0 && s[0] != 0 && s[1] == 0 && s[3] == 0) {
    return HZSTD_TEXT_ENCODING_UTF16LE;
  }
  return hzstd_text_is_valid_utf8(data, length) ? HZSTD_TEXT_ENCODING_UTF8 : HZSTD_TEXT_ENCODING_LATIN1;
}

// The bytes at the end that start a sequence the next bytes can still
// complete (valid so far, cut off); 0 when there is none.
static hzstd_int_t hzstd_text_incomplete_tail_length(const char *data, hzstd_int_t length)
{
  for (hzstd_int_t k = 1; k <= 3 && k <= length; k++) {
    if (!HZSTD_TEXT_IS_CONTINUATION(data[length - k])) {
      hzstd_utf8_scan_t tail = hzstd_text_scan_utf8(data + length - k, k);
      return tail.status == hzstd_utf8_status_incomplete ? k : 0;
    }
  }
  return 0;
}

hzstd_text_stream_step_t hzstd_text_stream_decode(hzstd_allocator_t allocator,
                                                  const char *data,
                                                  hzstd_int_t length,
                                                  hzstd_bool_t at_start,
                                                  hzstd_bool_t at_end,
                                                  hzstd_bool_t normalize,
                                                  hzstd_bool_t replace_invalid,
                                                  hzstd_bool_t after_cr)
{
  hzstd_text_stream_step_t step = {
    .text = HZSTD_STRING("", 0), .consumed = 0, .invalid_offset = -1, .after_cr = after_cr
  };
  // Every complete code point goes out; only one cut off at the end waits,
  // because the next bytes may still complete it. A character's code points
  // may go out in different reads: joined, they are the character again.
  hzstd_int_t decided = at_end ? length : length - hzstd_text_incomplete_tail_length(data, length);
  if (decided == 0) {
    return step;
  }
  hzstd_utf8_scan_t scan = hzstd_text_scan_utf8(data, decided);
  if (scan.status != hzstd_utf8_status_valid && !replace_invalid) {
    step.invalid_offset = scan.valid;
    return step;
  }
  // A CR went out as LF at once; the LF of its CR LF is the same line break.
  hzstd_int_t skip = normalize && after_cr && data[0] == '\n' ? 1 : 0;
  hzstd_text_decode_result_t decoded =
      hzstd_text_decode(allocator, data + skip, decided - skip, normalize, normalize && at_start, replace_invalid);
  step.text = decoded.text;
  step.consumed = decided;
  step.after_cr = normalize && data[decided - 1] == '\r';
  return step;
}

hzstd_int_t hzstd_text_stream_release_length(const char *data, hzstd_int_t length, hzstd_bool_t at_end)
{
  hzstd_int_t decided = at_end ? length : length - hzstd_text_incomplete_tail_length(data, length);
  return hzstd_text_is_valid_utf8(data, decided) ? decided : -1;
}
