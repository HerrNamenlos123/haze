#ifndef HZSTD_WORKER_JOB_H
#define HZSTD_WORKER_JOB_H

#include "hzstd_memory.h"
#include "hzstd_platform.h"
#include "hzstd_runtime.h"

#include <gc/gc.h>

// A long or CPU-heavy job that runs on a thread of its own while the calling
// task is suspended (docs/async-decisions.md S6-9).
//
// The job record is the caller's struct with a hzstd_worker_job_t as its first
// member, made with hzstd_worker_job_new: GC memory, held by the task's stack
// and by the worker's. It and everything it points at (the inputs the worker
// reads, the buffers it fills) live as long as either side needs them, so a
// task killed while the worker runs has nothing to release.
//
// The worker never allocates from the collector: the task allocates the
// result buffers before the job starts where their size is known. What the
// worker can only hand back in malloc memory stays in the record until
// `dispose` frees it: the task calls it once it has taken the result, and the
// record's finalizer calls it for a task that never did. `dispose` leaves
// behind nothing a second call would free again.
//
// The caller has counted its suspension point (hzstd_suspension_point) before
// it calls hzstd_worker_job_await, so that a call that must not suspend panics
// before any work starts and counts once, whether or not it takes a thread.

typedef struct {
  void (*run)(void *record);
  void (*dispose)(void *record); // NULL: the record owns no malloc memory
  hzstd_completion_t *completion;
} hzstd_worker_job_t;

static inline void hzstd_worker_job_finalize(void *record, void *unused)
{
  (void)unused;
  ((hzstd_worker_job_t *)record)->dispose(record);
}

// A zeroed record of `size` bytes.
static inline void *hzstd_worker_job_new(size_t size, void (*dispose)(void *record), const char *dataType)
{
  hzstd_worker_job_t *job = hzstd_heap_allocate(size, dataType);
  job->dispose = dispose;
  if (dispose) {
    GC_register_finalizer_no_order(job, hzstd_worker_job_finalize, NULL, NULL, NULL);
  }
  return job;
}

static inline void hzstd_worker_job_thread(void *record)
{
  hzstd_worker_job_t *job = record;
  job->run(record);
  hzstd_completion_signal(job->completion);
  hzstd_completion_release(job->completion);
  // The record stays on this stack, where the collector sees it, to the end.
  __asm__ __volatile__("" : : "r"(record) : "memory");
}

// Runs run(record) on a worker thread and suspends the calling task until it
// returned. When no thread can be started it runs on the calling task, with
// the same result.
static inline void hzstd_worker_job_await(hzstd_context_t *ctx, void *record, void (*run)(void *record))
{
  hzstd_worker_job_t *job = record;
  job->run = run;
  job->completion = hzstd_completion_new();
  if (!hzstd_run_on_worker_thread(hzstd_worker_job_thread, job)) {
    hzstd_completion_release(job->completion);
    hzstd_completion_release(job->completion);
    run(record);
    return;
  }
  hzstd_completion_wait_counted(ctx, job->completion);
  hzstd_completion_release(job->completion);
}

#endif // HZSTD_WORKER_JOB_H
