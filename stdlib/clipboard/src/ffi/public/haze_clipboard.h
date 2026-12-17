#ifndef HAZE_CLIPBOARD_H
#define HAZE_CLIPBOARD_H

#include "hzstd/hzstd_types.h"

// Every result carries status (an hzcb_status_t, mirrored by
// clipboard.ErrorKind) and, when it is not 0, a message: bytes that are text
// to be decoded by the Haze side (it can quote a file name or what the
// system said).
//
// Text comes as bytes plus its encoding (an HZCB_ENC_* value): this side
// never converts text; clipboard.hz decodes it with the standard library.

typedef struct {
  hzstd_i32_t status;
  hzstd_cptr_t message; // GC-owned
  hzstd_int_t messageLength;
} haze_clipboard_status_t;

typedef struct {
  hzstd_i32_t status;
  hzstd_cptr_t message;
  hzstd_int_t messageLength;
  hzstd_cptr_t data; // GC-owned
  hzstd_int_t length;
  hzstd_i32_t encoding; // HZCB_ENC_*
  hzstd_bool_t paths;   // data is a file list for a text/uri-list (hzcb_read)
} haze_clipboard_bytes_t;

typedef struct {
  hzstd_i32_t status;
  hzstd_cptr_t message;
  hzstd_int_t messageLength;
  hzstd_cptr_t markup;
  hzstd_int_t markupLength;
  hzstd_i32_t encoding;
  hzstd_int_t fragmentStart; // byte offsets into markup; -1 when not known yet
  hzstd_int_t fragmentEnd;
  hzstd_cptr_t sourceUrl;
  hzstd_int_t sourceUrlLength;
} haze_clipboard_html_t;

typedef struct {
  hzstd_i32_t status;
  hzstd_cptr_t message;
  hzstd_int_t messageLength;
  hzstd_cptr_t data; // the paths, each with its NUL terminator
  hzstd_int_t length;
  hzstd_i32_t encoding;
  hzstd_bool_t cut;
} haze_clipboard_files_t;

typedef struct {
  hzstd_i32_t status;
  hzstd_cptr_t message;
  hzstd_int_t messageLength;
  hzstd_i32_t kind; // HZCB_IMAGE_*: data is a PNG, another image file, or raw pixels
  hzstd_cptr_t data; // GC-owned
  hzstd_int_t length;
  hzstd_int_t width; // for raw pixels
  hzstd_int_t height;
  hzstd_int_t channels;
} haze_clipboard_image_t;

typedef struct {
  hzstd_int_t start;
  hzstd_int_t end;
} haze_clipboard_range_t;

#endif // HAZE_CLIPBOARD_H
