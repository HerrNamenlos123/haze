#include "hzstd/include/hzstd_memory.h"
#include "hzstd/include/hzstd_worker_job.h"

#include <stdbool.h>
#include <stdint.h>

// The RGBA8 mip chain of a texture, built on the CPU: level 0 is the image
// itself (premultiplied, if asked), and every next level is box-filtered from
// the one before -- a proper pyramid, not repeated nearest-neighbour
// shrinking -- at half its size in each dimension, rounded down and never
// below 1: the sizes WebGPU expects of the levels. Everything is GC memory.
//
// Plain C over raw pointers: as checked Bytes accesses, one call per byte,
// the pixel loops took ~230 ms for a 1 MP image. Even so, unoptimized builds
// need tens of ms for one, which is why a large image's chain is built on a
// thread of its own (hzstd_worker_job.h). The task allocates every level
// before the work starts, so the worker only fills them.

// Images up to this many bytes get their chain built on the calling task:
// starting a thread costs about as much (25 us, against 32 us for 64 x 64
// pixels in an unoptimized build).
#define HAZE_MIP_INLINE_BYTES ((size_t)16 * 1024)

typedef struct {
  uint8_t *pixels;
  hzstd_int_t width;
  hzstd_int_t height;
} haze_mip_level_t;

typedef struct {
  hzstd_worker_job_t job;
  // The image, which has to stay unchanged until the chain is built.
  const uint8_t *source;
  hzstd_int_t width;
  hzstd_int_t height;
  bool premultiply;
  // Level 0 is the image itself, or its premultiplied copy.
  haze_mip_level_t *levels;
  hzstd_int_t count;
} haze_mip_chain_t;

// Each destination texel averages the 2x2 block it covers; an odd size's
// last row/column is read twice (clamped) instead of past the end.
static void haze_mip_downsample_half(haze_mip_level_t src, haze_mip_level_t dst)
{
  hzstd_int_t width = src.width;
  hzstd_int_t height = src.height;
  const uint8_t *s = src.pixels;
  uint8_t *d = dst.pixels;
  for (hzstd_int_t y = 0; y < dst.height; y++) {
    hzstd_int_t y0 = y * 2;
    hzstd_int_t y1 = y0 + 1 < height ? y0 + 1 : y0;
    for (hzstd_int_t x = 0; x < dst.width; x++) {
      hzstd_int_t x0 = x * 2;
      hzstd_int_t x1 = x0 + 1 < width ? x0 + 1 : x0;
      const uint8_t *p00 = s + (y0 * width + x0) * 4;
      const uint8_t *p10 = s + (y0 * width + x1) * 4;
      const uint8_t *p01 = s + (y1 * width + x0) * 4;
      const uint8_t *p11 = s + (y1 * width + x1) * 4;
      uint8_t *o = d + (y * dst.width + x) * 4;
      for (int c = 0; c < 4; c++) {
        o[c] = (uint8_t)(((int)p00[c] + p10[c] + p01[c] + p11[c] + 2) / 4);
      }
    }
  }
}

static void haze_mip_chain_build(void *chain_)
{
  haze_mip_chain_t *chain = chain_;

  if (chain->premultiply) {
    const uint8_t *base = chain->source;
    uint8_t *d = chain->levels[0].pixels;
    size_t texels = (size_t)chain->width * (size_t)chain->height;
    for (size_t i = 0; i < texels; i++) {
      unsigned a = base[i * 4 + 3];
      d[i * 4 + 0] = (uint8_t)((base[i * 4 + 0] * a) / 255);
      d[i * 4 + 1] = (uint8_t)((base[i * 4 + 1] * a) / 255);
      d[i * 4 + 2] = (uint8_t)((base[i * 4 + 2] * a) / 255);
      d[i * 4 + 3] = (uint8_t)a;
    }
  }

  for (hzstd_int_t i = 1; i < chain->count; i++) {
    haze_mip_downsample_half(chain->levels[i - 1], chain->levels[i]);
  }
}

// The mip chain of the width x height RGBA8 image at `source`. A suspension
// point.
static haze_mip_chain_t *haze_mip_chain_make(
    hzstd_context_t *ctx, const uint8_t *source, hzstd_int_t width, hzstd_int_t height, bool premultiply)
{
  hzstd_suspension_point(ctx);

  haze_mip_chain_t *chain = hzstd_worker_job_new(sizeof(haze_mip_chain_t), NULL, "mip chain");
  chain->source = source;
  chain->width = width;
  chain->height = height;
  chain->premultiply = premultiply;
  chain->count = 1;
  for (hzstd_int_t w = width, h = height; w > 1 || h > 1; chain->count++) {
    w = w / 2 < 1 ? 1 : w / 2;
    h = h / 2 < 1 ? 1 : h / 2;
  }

  // Scanned: it points at the levels.
  chain->levels = hzstd_heap_allocate(sizeof(haze_mip_level_t) * (size_t)chain->count, "mip levels");
  chain->levels[0] = (haze_mip_level_t){ .pixels = (uint8_t *)source, .width = width, .height = height };
  if (premultiply) {
    chain->levels[0].pixels
        = hzstd_heap_allocate_unscanned((size_t)width * (size_t)height * 4, "premultiplied pixels");
  }
  for (hzstd_int_t i = 1; i < chain->count; i++) {
    haze_mip_level_t above = chain->levels[i - 1];
    hzstd_int_t w = above.width / 2 < 1 ? 1 : above.width / 2;
    hzstd_int_t h = above.height / 2 < 1 ? 1 : above.height / 2;
    chain->levels[i] = (haze_mip_level_t){
      .pixels = hzstd_heap_allocate_unscanned((size_t)w * (size_t)h * 4, "mip level"), .width = w, .height = h
    };
  }

  if ((size_t)width * (size_t)height * 4 <= HAZE_MIP_INLINE_BYTES) {
    haze_mip_chain_build(chain);
  }
  else {
    hzstd_worker_job_await(ctx, chain, haze_mip_chain_build);
  }
  return chain;
}
