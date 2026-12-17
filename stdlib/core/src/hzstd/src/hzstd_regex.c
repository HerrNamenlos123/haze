
#include "../include/hzstd_regex.h"
#include "../hzstd_types.h"
#include "../include/hzstd_array.h"
#include "../include/hzstd_memory.h"
#include "../include/hzstd_runtime.h"
#include "../include/hzstd_string.h"
#include "../include/hzstd_text.h"
#include <stdlib.h>
#include <string.h>

#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>

static pcre2_code **__hz_compiled_regexes;

/* Every str is UTF-8 text and every regex is compiled in UTF mode, without \C
   (tools/regex-compiler compiles the static ones the same way), so a match
   never splits a code point. It can split a character: PCRE2 matches code
   points (`e` matches the e of e + U+0301; `\X` matches one character).
   PCRE2 checks the text the first time a call matches it; the repeated
   matches of findAll and replace skip that check, which would read the rest
   of the text again every time. Text that fails it is a str holding bytes
   that are not UTF-8, which never happens: panic. */
#define HZSTD_REGEX_OPTIONS (PCRE2_UTF | PCRE2_NEVER_BACKSLASH_C)

static int regex_match_at(const pcre2_code *code, hzstd_str_t text,
                          size_t offset, hzstd_bool_t checked,
                          pcre2_match_data *md) {
  int rc = pcre2_match(code, (PCRE2_SPTR)text.data, text.length, offset,
                       checked ? PCRE2_NO_UTF_CHECK : 0, md, NULL);
  if (rc <= PCRE2_ERROR_UTF8_ERR1 && rc >= PCRE2_ERROR_UTF8_ERR21) {
    hzstd_panic_fmt("A regex was matched against a str that is not UTF-8 text");
  }
  return rc;
}

/* Where the search goes on after an empty match at `offset` (a match ends
   between code points): the next code point, as PCRE2 itself steps in UTF
   mode. */
static size_t regex_after_empty_match(hzstd_str_t text, size_t offset, const char *operation) {
  return (size_t)hzstd_text_next_code_point_offset(text, (hzstd_int_t)offset, operation);
}

void hzstd_regex_init_table(hzstd_regex_blob_t *table, size_t table_count) {
  /* index 0 may be unused, but we don't assume anything */
  for (size_t i = 0; i < table_count; ++i) {
    /* Skip empty entries defensively */
    if (table[i].data == NULL || table[i].size == 0) {
      table[i].code = NULL;
      continue;
    }

    /* Already initialized? (defensive, supports reload) */
    if (table[i].code != NULL) {
      continue;
    }

    int rc = pcre2_serialize_decode((pcre2_code **)&table[i].code, 1,
                                    table[i].data, NULL);

    if (rc != 1 || table[i].code == NULL) {
      /* Static regex deserialization must never fail */
      hzstd_panic_fmt("Regex decoding failed. This should never happen. This "
                      "is purely a runtime bug and definitely "
                      "not user error, so please report this incident.");
    }
  }
}

hzstd_regex_runtime_compile_result_t
hzstd_regex_runtime_compile(hzstd_str_t pattern, hzstd_str_t flags) {
  uint32_t options = HZSTD_REGEX_OPTIONS;

  /* ---- flag parsing ---- */
  for (size_t i = 0; i < flags.length; ++i) {
    switch (flags.data[i]) {
    case 'i':
      options |= PCRE2_CASELESS;
      break;
    case 'm':
      options |= PCRE2_MULTILINE;
      break;
    case 's':
      options |= PCRE2_DOTALL;
      break;
    case 'u': /* every regex is UTF; still accepted */
      break;
    case 'g': /* iteration semantics, ignored */
      break;

    default:
      return (hzstd_regex_runtime_compile_result_t){
        .blob = NULL,
        .error = HZSTD_STRING_FROM_CSTR("invalid regex flag"),
      };
    }
  }

  /* ---- compile ---- */
  int error_code = 0;
  PCRE2_SIZE error_offset = 0;

  pcre2_code *code = pcre2_compile((PCRE2_SPTR)pattern.data, pattern.length,
                                   options, &error_code, &error_offset, NULL);

  if (!code) {
    /* Translate PCRE2 error to string */
    PCRE2_UCHAR buffer[256];
    int len = pcre2_get_error_message(error_code, buffer, sizeof(buffer));

    hzstd_str_t error;
    if (len > 0) {
      error = hzstd_str_dup(HZSTD_STRING((const char *)buffer, (size_t)len));
    } else {
      error = HZSTD_STRING_FROM_CSTR("regex compilation failed");
    }
    return (hzstd_regex_runtime_compile_result_t){.blob = NULL, .error = error};
  }

  /* ---- allocate blob ---- */
  hzstd_regex_blob_t *blob = (hzstd_regex_blob_t *)hzstd_allocate(
      hzstd_make_heap_allocator(), sizeof(hzstd_regex_blob_t), "hzstd_regex_blob_t");

  if (!blob) {
    pcre2_code_free(code);
    return (hzstd_regex_runtime_compile_result_t){
      .blob = NULL,
      .error = HZSTD_STRING_FROM_CSTR("out of memory while allocating regex"),
    };
  }

  blob->data = NULL;
  blob->size = 0;
  blob->code = code;

  return (hzstd_regex_runtime_compile_result_t){.blob = blob, .error = HZSTD_STRING(NULL, 0)};
}

hzstd_bool_t hzstd_regex_match(hzstd_regex_t regex, hzstd_str_t text) {
  if (!regex.blob || !regex.blob->code) {
    return false;
  }

  pcre2_code *code = (pcre2_code *)regex.blob->code;

  pcre2_match_data *md = pcre2_match_data_create_from_pattern(code, NULL);

  int rc = regex_match_at(code, text, 0, false, md);

  pcre2_match_data_free(md);
  return rc >= 0;
}

hzstd_regex_find_one_result_t hzstd_regex_find(hzstd_allocator_t allocator,
                                               hzstd_regex_t regex,
                                               hzstd_str_t text) {
  hzstd_regex_find_one_result_t result = {
      .found = false,
      .match = {0},
  };

  if (!regex.blob || !regex.blob->code) {
    return result;
  }

  pcre2_code *code = (pcre2_code *)regex.blob->code;
  pcre2_match_data *md = pcre2_match_data_create_from_pattern(code, NULL);

  int rc = regex_match_at(code, text, 0, false, md);

  if (rc >= 0) {
    PCRE2_SIZE *ovec = pcre2_get_ovector_pointer(md);

    uint32_t group_count = 0;
    pcre2_pattern_info(code, PCRE2_INFO_CAPTURECOUNT, &group_count);

    result.found = true;
    result.match.span.start = (size_t)ovec[0];
    result.match.span.end = (size_t)ovec[1];
    result.match.text.data = text.data + ovec[0];
    result.match.text.length = ovec[1] - ovec[0];

    result.match.groups =
        HZSTD_DYNAMIC_ARRAY_CREATE(allocator, hzstd_regex_group_t, group_count, "hzstd_regex_group_t");

    for (uint32_t i = 1; i <= group_count; i++) {
      PCRE2_SIZE start = ovec[2 * i];
      PCRE2_SIZE end = ovec[2 * i + 1];

      hzstd_regex_group_t group;

      if (start == PCRE2_UNSET || end == PCRE2_UNSET) {
        size_t anchor = (size_t)ovec[1];

        group = (hzstd_regex_group_t){
            .present = false,
            .span =
                {
                    .start = anchor,
                    .end = anchor,
                },
            .text =
                {
                    .data = text.data + anchor,
                    .length = 0,
                },
        };
      } else {
        group = (hzstd_regex_group_t){
            .present = true,
            .span =
                {
                    .start = (size_t)start,
                    .end = (size_t)end,
                },
            .text =
                {
                    .data = text.data + start,
                    .length = end - start,
                },
        };
      }

      HZSTD_DYNAMIC_ARRAY_PUSH(result.match.groups, group);
    }
  }

  pcre2_match_data_free(md);
  return result;
}

// One walk over every match of a replacement: with `out` NULL it only
// measures the result, else it writes it there. The match data is pcre2's
// (malloc memory), made and freed inside the walk.
static size_t hzstd_regex_replace_walk(pcre2_code *code, hzstd_str_t text, hzstd_str_t replacement, char *out)
{
  pcre2_match_data *md = pcre2_match_data_create_from_pattern(code, NULL);
  if (md == NULL) {
    hzstd_panic("System out of memory error while matching a regex");
  }
  size_t length = 0;
  size_t offset = 0;
  size_t last_end = 0;
  hzstd_bool_t checked = false;
  for (;;) {
    int rc = regex_match_at(code, text, offset, checked, md);
    checked = true;
    if (rc < 0) {
      break;
    }
    PCRE2_SIZE *ovec = pcre2_get_ovector_pointer(md);
    size_t start = (size_t)ovec[0];
    size_t end = (size_t)ovec[1];
    // The text before the match, then the replacement.
    if (out != NULL) {
      memcpy(out + length, text.data + last_end, start - last_end);
      memcpy(out + length + (start - last_end), replacement.data, replacement.length);
    }
    length += (start - last_end) + replacement.length;
    last_end = end;
    offset = end;
    // A zero-length match moves on by one, or ends the walk at the end.
    if (start == end) {
      if (offset < text.length) {
        offset = regex_after_empty_match(text, offset, "regex.replace");
      }
      else {
        break;
      }
    }
    if (offset > text.length) {
      break;
    }
  }
  // The text after the last match.
  if (out != NULL) {
    memcpy(out + length, text.data + last_end, text.length - last_end);
  }
  length += text.length - last_end;
  pcre2_match_data_free(md);
  return length;
}

// Measured first, then written into the one GC string: nothing of pcre2's is
// held while that allocation happens (it can panic: a limit, out of memory).
hzstd_str_t hzstd_regex_replace(hzstd_regex_t regex, hzstd_str_t text, hzstd_str_t replacement)
{
  if (!regex.blob || !regex.blob->code) {
    return text;
  }
  pcre2_code *code = (pcre2_code *)regex.blob->code;
  size_t length = hzstd_regex_replace_walk(code, text, replacement, NULL);
  char *data = hzstd_heap_allocate_unscanned(length + 1, "Regex replacement");
  size_t written = hzstd_regex_replace_walk(code, text, replacement, data);
  hzstd_assert(written == length);
  data[length] = '\0';
  return (hzstd_str_t) { .data = data, .length = length };
}

HZSTD_DARRAY(hzstd_regex_find_match_t)
hzstd_regex_find_all(hzstd_allocator_t allocator, hzstd_regex_t regex,
                     hzstd_str_t text) {
  HZSTD_DARRAY(hzstd_regex_find_match_t)
  result = HZSTD_DYNAMIC_ARRAY_CREATE(allocator, hzstd_regex_find_match_t,
                                      HZSTD_DEFAULT_DYNAMIC_ARRAY_CAPACITY, "hzstd_regex_find_match_t");

  if (!regex.blob || !regex.blob->code) {
    return result;
  }

  pcre2_code *code = (pcre2_code *)regex.blob->code;
  pcre2_match_data *md = pcre2_match_data_create_from_pattern(code, NULL);

  uint32_t group_count = 0;
  pcre2_pattern_info(code, PCRE2_INFO_CAPTURECOUNT, &group_count);

  size_t offset = 0;
  hzstd_bool_t checked = false;

  while (offset <= text.length) {
    int rc = regex_match_at(code, text, offset, checked, md);
    checked = true;

    if (rc < 0) {
      break;
    }

    PCRE2_SIZE *ovec = pcre2_get_ovector_pointer(md);

    hzstd_regex_find_match_t match = {
        .span =
            {
                .start = (size_t)ovec[0],
                .end = (size_t)ovec[1],
            },
        .text =
            {
                .data = text.data + ovec[0],
                .length = ovec[1] - ovec[0],
            },
        .groups = HZSTD_DYNAMIC_ARRAY_CREATE(
            allocator, hzstd_regex_group_t,
            // the minimum size is internally maxed anyways
            group_count, "hzstd_regex_group_t")};

    /* ---- capture groups ---- */
    for (uint32_t i = 1; i <= group_count; i++) {
      PCRE2_SIZE start = ovec[2 * i];
      PCRE2_SIZE end = ovec[2 * i + 1];

      hzstd_regex_group_t span;
      if (start == PCRE2_UNSET || end == PCRE2_UNSET) {
        size_t anchor = (size_t)ovec[1];
        span = (hzstd_regex_group_t){
            .present = false,
            .span =
                {
                    .start = ovec[1],
                    .end = ovec[1],
                },
            .text =
                {
                    .data = text.data + anchor,
                    .length = 0,
                },
        };
      } else {
        span = (hzstd_regex_group_t){
            .present = true,
            .span =
                {
                    .start = start,
                    .end = end,
                },
            .text =
                {
                    .data = text.data + start,
                    .length = end - start,
                },
        };
      }

      HZSTD_DYNAMIC_ARRAY_PUSH(match.groups, span);
    }

    HZSTD_DYNAMIC_ARRAY_PUSH(result, match);

    /* ---- advance offset ---- */
    if (match.span.start == match.span.end) {
      if (offset < text.length) {
        offset = regex_after_empty_match(text, offset, "regex.findAll");
      } else {
        break;
      }
    } else {
      offset = match.span.end;
    }
  }

  pcre2_match_data_free(md);
  return result;
}
