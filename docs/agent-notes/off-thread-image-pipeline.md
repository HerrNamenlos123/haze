# Off-thread base64 / image decode and texture upload

Worker-thread jobs for base64 decode, image decode and mip building, so large images never block a frame.

Verified 2026-11-04 against d35a505e. (API names checked in stdlib/base64, stdlib/core hzstd; updated 2026-12-29 with async stage 6, timings are the original ones)

- Why: every module's generated C is compiled `-O0 -g` (no release mode, no per-package cflags), so stb_image decode (~60 ms for 1154x1732), premultiply (12-38 ms) and mip chain + upload (~18 ms) are too slow for a frame and cannot be split into steps.
- `hzstd_run_on_worker_thread(fn, arg)` (hzstd_platform.h; Linux and win32 implementations). hzstd is ONE translation unit (hzstd_main.c) and hzstd_memory.c includes gc.h with GC_THREADS first, so pthread_create/CreateThread are the GC_ versions there: the worker is GC-registered, so what `arg` points at stays alive. A semaphore handshake keeps `arg` visible to the GC until it is on the worker's stack. `fn` must never run Haze code and does not allocate GC memory.
- `hzstd_worker_job.h` is the one way to wait for such a job: the record (GC memory, `hzstd_worker_job_t` first) is made on the task, which allocates result buffers of known size before the start; `hzstd_worker_job_await` suspends the task. malloc memory the worker returns is freed by `dispose`, called by the task or, when the task was killed, by the record's finalizer.
- `base64.encode/decode`, `image.decode/encodePng/convertToPng` and `gfx.createRGBATexture(pixels, w, h, premultiply)` are built on it and suspend; small inputs skip the thread. Each is a suspension point whatever the size, so it panics inside a computed or a template, canvas draw functions included: spawn a task there. The texture's upload (~2.5 ms for 2 MP) runs on the calling task.
- Haze emits its own prototypes for `extern C fn` (`cptr` becomes `hzstd_cptr_t`), so C definitions must use exactly those types.
- haze-notes chains decode and upload in `ImageLoad`, each a background task that stores its result in a field: the draw code cannot `join()` a Future, which is a suspension point even when it is done; `ImageTextureCache.request/advance/get` never wait; a tile drawn while an image loads sets `Tile.waitingForImages` and is redrawn when images arrive.
