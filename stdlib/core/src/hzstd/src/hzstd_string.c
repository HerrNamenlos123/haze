
#include "../include/hzstd_string.h"
#include "../include/hzstd_memory.h"
#include "../include/hzstd_text.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

hzstd_cstr_t hzstd_cstr_from_str(hzstd_allocator_t allocator, hzstd_str_t data)
{
  if (data.length > 0) {
    hzstd_cstr_t buffer = hzstd_allocate_unscanned(allocator, data.length + 1, NULL);
    memcpy(buffer, data.data, data.length);
    buffer[data.length] = '\0';
    return buffer;
  }
  else {
    hzstd_cstr_t buffer = hzstd_allocate_unscanned(allocator, 1, NULL);
    buffer[0] = '\0';
    return buffer;
  }
}

// What every C string becoming a str is checked with: a str holds UTF-8 text
// and nothing else (hzstd_text.h).
#define HZSTD_FROM_C_STRING "a C string becoming a str"

hzstd_str_t hzstd_str_from_cstr_ref(hzstd_cstr_t data)
{
  hzstd_int_t length = (hzstd_int_t)strlen(data);
  hzstd_text_require_valid_utf8(data, length, HZSTD_FROM_C_STRING);
  return (hzstd_str_t) {
    .data = data,
    .length = length,
  };
}

hzstd_str_t hzstd_str_from_ccstr_ref(hzstd_ccstr_t data)
{
  hzstd_int_t length = (hzstd_int_t)strlen(data);
  hzstd_text_require_valid_utf8(data, length, HZSTD_FROM_C_STRING);
  return (hzstd_str_t) {
    .data = data,
    .length = length,
  };
}

hzstd_str_t hzstd_str_dup(hzstd_str_t data)
{
  char *buffer = hzstd_heap_allocate_unscanned(data.length, NULL);
  memcpy(buffer, data.data, data.length);
  return HZSTD_STRING(buffer, data.length);
}

hzstd_str_t hzstd_cstr_dup(hzstd_cstr_t data)
{
  return hzstd_str_from_cstr_dup(hzstd_make_heap_allocator(), data);
}

hzstd_str_t hzstd_str_from_cstr_dup(hzstd_allocator_t allocator, hzstd_cstr_t data)
{
  size_t length = strlen(data);
  hzstd_text_require_valid_utf8(data, (hzstd_int_t)length, HZSTD_FROM_C_STRING);

  if (length == 0) {
    return (hzstd_str_t) { .length = 0, .data = 0 };
  }
  else {
    char *buffer = hzstd_allocate_unscanned(allocator, length, NULL);
    memcpy(buffer, data, length);
    return (hzstd_str_t) {
      .data = buffer,
      .length = length,
    };
  }
}

hzstd_str_t hzstd_str_from_shown_cstr(hzstd_allocator_t allocator, hzstd_ccstr_t data)
{
  size_t length = strlen(data);
  if (hzstd_text_is_valid_utf8(data, (hzstd_int_t)length)) {
    return hzstd_str_from_cstr_dup(allocator, (hzstd_cstr_t)data);
  }
  // Something had to be replaced, so this is a new allocation, never a view.
  return hzstd_text_decode(allocator, data, (hzstd_int_t)length, false, false, true).text;
}

int hzstd_snprintf(char *buf, size_t bufferSize, const char *fmt, ...)
{
  va_list args;
  va_start(args, fmt);
  int n = vsnprintf(buf, bufferSize, fmt, args);
  va_end(args);
  return n;
}

void hzstd_print_str_stdout(hzstd_str_t str, bool noflush)
{
  // Explicit flush: stdout is only line-buffered when it's a real TTY --
  // redirected to a file or pipe (a build tool wrapping the process, `... |
  // less`, output redirection, etc.) makes libc fully-buffer it instead, so
  // without this, prints can sit invisible in the buffer for an arbitrarily
  // long time (observed: profiling's "postprocessing" messages not
  // appearing until the whole process was already done). print/println are
  // not hot-loop primitives, so the extra syscall per call is not a
  // meaningful cost here.
  fwrite(str.data, 1, str.length, stdout);
  if (!noflush) {
    fflush(stdout);
  }
}

hzstd_bool_t hzstd_strings_equal(hzstd_str_t a, hzstd_str_t b)
{
  if (a.length != b.length) {
    return false;
  }
  return memcmp(a.data, b.data, a.length) == 0;
}

const char *hzstd_raw_malloc_null_terminated_str(hzstd_str_t str)
{
  char *buffer = malloc(str.length + 1);
  memcpy(buffer, str.data, str.length);
  buffer[str.length] = '\0';
  return buffer;
}