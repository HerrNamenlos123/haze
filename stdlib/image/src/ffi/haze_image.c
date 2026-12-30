
#include "hzstd/include/hzstd_array.h"
#include "hzstd/include/hzstd_memory.h"
#include "hzstd/include/hzstd_platform.h"
#include "hzstd/include/hzstd_string.h"
#include "hzstd/include/hzstd_worker_job.h"

#include <string.h>

#define STBI_NO_STDIO
#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

// Static: only this file encodes, and nothing else in a program should see
// stb_image_write's symbols.
#define STBI_WRITE_NO_STDIO
#define STB_IMAGE_WRITE_STATIC
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "stb_image_write.h"

// stb_image_resize2 v2.18, nothings/stb at 904aa67e1e2d1dec92959df63e700b166d5c1022
// (the last version there before it moved to its own repository). Static
// like stb_image_write.
#define STB_IMAGE_RESIZE_STATIC
#define STB_IMAGE_RESIZE_IMPLEMENTATION
#include "stb_image_resize2.h"

#include "public/haze_image.h"

// Images up to this many bytes of pixels are decoded and encoded on the
// calling task: starting a thread costs more (25 us, against about 20 us to
// decode or encode 4 KiB of pixels in an unoptimized build).
#define HAZE_IMAGE_DECODE_INLINE_BYTES 4096
#define HAZE_IMAGE_PNG_INLINE_BYTES 4096

// The largest pixel buffer the task allocates from a file's header before it
// is decoded, so that the worker writes straight into it. A header promising
// more is believed only once the file decoded, and the task copies.
#define HAZE_IMAGE_PREALLOCATE_BYTES ((size_t)256 * 1024 * 1024)

// stb_image decodes into a plain malloc'd buffer (STBI_MALLOC). The pixels are
// copied into GC memory and stb's buffer freed at once, so the pixel data
// returned to Haze is ordinary GC-managed memory -- reclaimed automatically
// once unreachable, with no manual free/destroy API at all.
typedef struct {
  hzstd_worker_job_t job;
  const unsigned char* data;
  hzstd_int_t length;
  hzstd_int_t desiredChannels;
  // GC memory of the size the header promised, which the decoder copies into.
  // NULL when the task has to allocate once the size is known.
  void* pixels;
  size_t pixelsSize;
  // stb's buffer, until the pixels left it (haze_image_decode_dispose).
  unsigned char* decoded;
  int width;
  int height;
  int channels;
  int sourceChannels;
  // Read where the file was decoded: stb_image keeps it per thread. A literal.
  const char* failure;
} haze_image_decode_job_t;

static void haze_image_decode_dispose(void* job_)
{
  haze_image_decode_job_t* job = job_;
  stbi_image_free(job->decoded);
  job->decoded = NULL;
}

static void haze_image_decode_job_run(void* job_)
{
  haze_image_decode_job_t* job = job_;
  job->decoded = stbi_load_from_memory(job->data, (int)job->length, &job->width, &job->height, &job->sourceChannels,
                                       (int)job->desiredChannels);
  if (!job->decoded) {
    job->failure = stbi_failure_reason();
    return;
  }
  job->channels = job->desiredChannels != 0 ? (int)job->desiredChannels : job->sourceChannels;
  if (job->pixels && (size_t)job->width * (size_t)job->height * (size_t)job->channels == job->pixelsSize) {
    memcpy(job->pixels, job->decoded, job->pixelsSize);
    haze_image_decode_dispose(job);
  }
  else {
    // The header did not predict the size (a file it cannot be trusted for):
    // the task copies the pixels once it has resumed.
    job->pixels = NULL;
  }
}

// On the task, once the file was decoded or could not be.
static haze_image_result_t haze_image_decode_take(haze_image_decode_job_t* job)
{
  haze_image_result_t result = { 0 };
  if (job->failure) {
    result.error = HZSTD_STRING_FROM_CSTR((char*)job->failure);
    return result;
  }
  if (job->decoded) {
    size_t size = (size_t)job->width * (size_t)job->height * (size_t)job->channels;
    // Atomic: this buffer is opaque bytes with no internal pointers, so the
    // collector doesn't need to scan it for references.
    job->pixels = hzstd_heap_allocate_unscanned(size, NULL);
    memcpy(job->pixels, job->decoded, size);
    haze_image_decode_dispose(job);
  }
  result.pixels = job->pixels;
  result.width = job->width;
  result.height = job->height;
  result.channels = job->channels;
  result.sourceChannels = job->sourceChannels;
  return result;
}

// Decodes the image file of `length` bytes at `data`. A suspension point.
haze_image_result_t haze_image_load_memory(
    hzstd_context_t* ctx, hzstd_cptr_t data, hzstd_int_t length, hzstd_int_t desiredChannels)
{
  hzstd_suspension_point(ctx);

  // The header alone tells how large the result will be.
  int w = 0, h = 0, fileChannels = 0;
  bool known = stbi_info_from_memory((const unsigned char*)data, (int)length, &w, &h, &fileChannels);
  size_t size = known ? (size_t)w * (size_t)h * (size_t)(desiredChannels != 0 ? desiredChannels : fileChannels) : 0;
  bool small = known ? size <= HAZE_IMAGE_DECODE_INLINE_BYTES : length <= HAZE_IMAGE_DECODE_INLINE_BYTES;

  haze_image_decode_job_t here = { 0 };
  haze_image_decode_job_t* job = &here;
  if (!small) {
    job = hzstd_worker_job_new(sizeof(haze_image_decode_job_t), haze_image_decode_dispose, "image decode job");
  }
  job->data = (const unsigned char*)data;
  job->length = length;
  job->desiredChannels = desiredChannels;
  if (size > 0 && size <= HAZE_IMAGE_PREALLOCATE_BYTES) {
    job->pixels = hzstd_heap_allocate_unscanned(size, NULL);
    job->pixelsSize = size;
  }
  if (small) {
    haze_image_decode_job_run(job);
  }
  else {
    hzstd_worker_job_await(ctx, job, haze_image_decode_job_run);
  }
  return haze_image_decode_take(job);
}

hzstd_str_t haze_image_failure_reason(void) { return HZSTD_STRING_FROM_CSTR((char*)stbi_failure_reason()); }

// A PNG being made, from an image file (which is decoded first) or from
// pixels.
typedef struct {
  hzstd_worker_job_t job;
  // Whether the source is an image file (`data`, `length`) rather than pixels.
  // Not told by a NULL pointer: an empty file has one.
  bool fromFile;
  const unsigned char* data;
  hzstd_int_t length;
  const unsigned char* pixels;
  hzstd_int_t width;
  hzstd_int_t height;
  hzstd_int_t channels;
  // The PNG in stb's malloc'd buffer, until the task has copied it
  // (haze_image_png_dispose).
  unsigned char* png;
  int pngLength;
  // Why the file did not decode. Read where it was decoded: stb_image keeps it
  // per thread. A literal.
  const char* failure;
} haze_image_png_job_t;

static void haze_image_png_dispose(void* job_)
{
  haze_image_png_job_t* job = job_;
  STBIW_FREE(job->png);
  job->png = NULL;
}

static void haze_image_png_job_run(void* job_)
{
  haze_image_png_job_t* job = job_;
  if (job->fromFile) {
    // Straight from stb's buffer: the pixels are only needed until the PNG
    // is written, so they never become GC memory.
    int w, h, channels;
    unsigned char* decoded = stbi_load_from_memory(job->data, (int)job->length, &w, &h, &channels, 0);
    if (!decoded) {
      job->failure = stbi_failure_reason();
      return;
    }
    job->png = stbi_write_png_to_mem(decoded, w * channels, w, h, channels, &job->pngLength);
    stbi_image_free(decoded);
  }
  else {
    job->png = stbi_write_png_to_mem(job->pixels, (int)(job->width * job->channels), (int)job->width,
                                     (int)job->height, (int)job->channels, &job->pngLength);
  }
}

// On the task: the PNG as GC memory, or why there is none.
static haze_image_png_result_t haze_image_png_take(haze_image_png_job_t* job)
{
  haze_image_png_result_t result = { 0 };
  if (!job->png) {
    result.error = job->failure ? HZSTD_STRING_FROM_CSTR((char*)job->failure)
                                : HZSTD_STRING_FROM_CSTR("PNG encoding failed");
    return result;
  }
  result.data = hzstd_heap_allocate_unscanned((size_t)job->pngLength, NULL);
  memcpy(result.data, job->png, (size_t)job->pngLength);
  result.length = job->pngLength;
  haze_image_png_dispose(job);
  return result;
}

static haze_image_png_result_t haze_image_png_make(hzstd_context_t* ctx, haze_image_png_job_t request, bool small)
{
  if (small) {
    haze_image_png_job_run(&request);
    return haze_image_png_take(&request);
  }
  haze_image_png_job_t* job
      = hzstd_worker_job_new(sizeof(haze_image_png_job_t), haze_image_png_dispose, "image png job");
  job->fromFile = request.fromFile;
  job->data = request.data;
  job->length = request.length;
  job->pixels = request.pixels;
  job->width = request.width;
  job->height = request.height;
  job->channels = request.channels;
  hzstd_worker_job_await(ctx, job, haze_image_png_job_run);
  return haze_image_png_take(job);
}

// A PNG of the width * height * channels bytes at `pixels`, any channel count
// from 1 (grey) to 4 (RGBA). The caller validates the size. A suspension
// point.
haze_image_png_result_t haze_image_encode_png(
    hzstd_context_t* ctx, hzstd_cptr_t pixels, hzstd_int_t width, hzstd_int_t height, hzstd_int_t channels)
{
  hzstd_suspension_point(ctx);
  haze_image_png_job_t request = {
    .pixels = (const unsigned char*)pixels,
    .width = width,
    .height = height,
    .channels = channels,
  };
  return haze_image_png_make(ctx, request, width * height * channels <= HAZE_IMAGE_PNG_INLINE_BYTES);
}

// A PNG of the image file of `length` bytes at `data`, with the file's channel
// count. A suspension point.
haze_image_png_result_t haze_image_convert_png(hzstd_context_t* ctx, hzstd_cptr_t data, hzstd_int_t length)
{
  hzstd_suspension_point(ctx);
  int w = 0, h = 0, channels = 0;
  bool known = stbi_info_from_memory((const unsigned char*)data, (int)length, &w, &h, &channels);
  bool small = known ? (size_t)w * (size_t)h * (size_t)channels <= HAZE_IMAGE_PNG_INLINE_BYTES
                     : length <= HAZE_IMAGE_PNG_INLINE_BYTES;
  haze_image_png_job_t request = { .fromFile = true, .data = (const unsigned char*)data, .length = length };
  return haze_image_png_make(ctx, request, small);
}

// Resamples 8-bit pixels, gamma-correct (sRGB) and with alpha weighting for 2
// and 4 channels, into a new GC-owned buffer of width * height * channels
// bytes. NULL when stb_image_resize2 fails, which with valid shapes only an
// allocation can. The caller validates the shapes.
void* haze_image_resize(hzstd_cptr_t pixels, hzstd_int_t width, hzstd_int_t height, hzstd_int_t channels,
                        hzstd_int_t newWidth, hzstd_int_t newHeight)
{
  stbir_pixel_layout layout;
  switch (channels) {
  case 1: layout = STBIR_1CHANNEL; break;
  case 2: layout = STBIR_RA; break;
  case 3: layout = STBIR_RGB; break;
  case 4: layout = STBIR_RGBA; break;
  default: return NULL;
  }
  size_t size = (size_t)newWidth * (size_t)newHeight * (size_t)channels;
  void* gcPixels = hzstd_heap_allocate_unscanned(size, NULL);
  if (!gcPixels) {
    // Never NULL to stbir: it would allocate a buffer of its own instead.
    return NULL;
  }
  unsigned char* done = stbir_resize_uint8_srgb((const unsigned char*)pixels, (int)width, (int)height,
                                                (int)(width * channels), (unsigned char*)gcPixels, (int)newWidth,
                                                (int)newHeight, (int)(newWidth * channels), layout);
  return done ? gcPixels : NULL;
}

// What the file's header says, without decoding the pixels.
haze_image_info_t haze_image_info(hzstd_cptr_t data, hzstd_int_t length)
{
  haze_image_info_t info = { 0 };
  int w, h, channels;
  if (stbi_info_from_memory((const unsigned char*)data, (int)length, &w, &h, &channels)) {
    info.ok = true;
    info.width = w;
    info.height = h;
    info.channels = channels;
  }
  return info;
}
