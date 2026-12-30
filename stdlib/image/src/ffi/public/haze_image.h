
#ifndef HAZE_IMAGE_H
#define HAZE_IMAGE_H

#include "hzstd/hzstd_types.h"
#include "hzstd/include/hzstd_string.h"

typedef struct {
  void* pixels;         // GC-owned, or NULL on failure
  hzstd_int_t width;
  hzstd_int_t height;
  hzstd_int_t channels;       // channel count of the returned pixel buffer
  hzstd_int_t sourceChannels; // channel count stb_image found in the source file
  hzstd_str_t error;          // why there are no pixels
} haze_image_result_t;

typedef struct {
  void* data; // GC-owned PNG file bytes, or NULL on failure
  hzstd_int_t length;
  hzstd_str_t error; // why there is no data
} haze_image_png_result_t;

typedef struct {
  hzstd_bool_t ok; // false when the data is no image stb_image knows
  hzstd_int_t width;
  hzstd_int_t height;
  hzstd_int_t channels; // as in the file
} haze_image_info_t;

#endif // HAZE_IMAGE_H
