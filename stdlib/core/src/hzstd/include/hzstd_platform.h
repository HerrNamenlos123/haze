
#ifndef HZSTD_PLATFORM_H
#define HZSTD_PLATFORM_H

#include "../hzstd_types.h"
#include "hzstd_array.h"
#include "hzstd_runtime.h"
#include "hzstd_source_location.h"
#include "hzstd_string.h"

static inline hzstd_platform_runtime_t hzstd_platform_runtime(void)
{
#if defined(HAZE_PLATFORM_WIN32)
  return hzstd_platform_runtime_win32;
#elif defined(HAZE_PLATFORM_LINUX)
  return hzstd_platform_runtime_linux;
#else
#error Unsupported platform
#endif
}

// hzstd_stackframe_t, hzstd_panic_type_t, hzstd_stacktrace_t are defined in
// hzstd_runtime.h which is included above.

// ── Platform-internal panic entry point ─────────────────────────────────────
//
// Called by hzstd_panic* family.  Captures the CPU context with minimal stack
// use (stores directly into a global), signals the panic worker thread, then
// either longjmps to the nearest recovery frame or blocks until the worker
// kills the process.  _Noreturn: never returns to its caller.
_Noreturn void hzstd_panic_with_stacktrace(hzstd_str_t msg, hzstd_int_t skip_n_frames);

bool hzstd_get_cwd(char *buf, size_t buf_size);

// Allocates and constructs a new semaphore, initial count 0. Returns NULL on failure.
hzstd_semaphore_t *hzstd_create_semaphore(void);
// Releases OS resources and frees the handle. Must not be used again afterward.
void hzstd_destroy_semaphore(hzstd_semaphore_t *semaphore);
bool hzstd_trigger_semaphore(hzstd_semaphore_t *semaphore);
void hzstd_wait_for_semaphore(hzstd_semaphore_t *semaphore);
// Returns true if signaled before the timeout, false if it timed out. A `timeout_ns` of 0 is a
// non-blocking poll, useful for draining an already-signaled semaphore.
bool hzstd_wait_for_semaphore_timed(hzstd_semaphore_t *semaphore, uint64_t timeout_ns);

// Runs fn(arg) on a thread of its own, which ends when fn returns: for C work
// too slow for the thread that would otherwise wait for it (decoding an image,
// filtering pixels). fn must not run Haze code. It may allocate from the GC
// heap -- the thread is registered with the collector -- and whatever `arg`
// points at stays alive while it runs. Returns false, without running fn,
// if no thread could be started.
bool hzstd_run_on_worker_thread(void (*fn)(void *arg), void *arg);

// ── Command-line arguments ──────────────────────────────────────────────────
//
// What the process was started with, program name first -- read from the OS
// rather than threaded through main, so a Haze main never takes parameters.
// Windows reads the wide command line and converts it. hzstd_args_are_text
// is false when an argument is not text (bytes that are not UTF-8, or on
// Windows an unpaired surrogate); hzstd_arg_at panics on such an argument.
hzstd_int_t hzstd_arg_count(void);
hzstd_bool_t hzstd_args_are_text(void);
hzstd_str_t hzstd_arg_at(hzstd_int_t index);

// The operating system's id of this process (getpid / GetCurrentProcessId).
hzstd_int_t hzstd_process_id(void);

// How many threads of the program can truly run in parallel (sys.cpuCount):
// the CPUs it may use now, after its affinity and any CPU quota of its
// container (a cgroup on Linux, a job object on Windows), a quota rounded up.
// Never a hardware figure; at least 1.
hzstd_int_t hzstd_cpu_count(void);

#if defined(HAZE_PLATFORM_LINUX)
// The lowest CPU quota, in CPUs rounded up, on the cgroups `cgroupFile` (as
// /proc/self/cgroup) names, found through `mountinfoFile` (as
// /proc/self/mountinfo) with every mount point read below `root` ("" for the
// real ones). False when none has a quota. Separate so that tests can hand it
// a made-up tree.
bool hzstd_cgroup_cpu_limit(const char *cgroupFile, const char *mountinfoFile, const char *root, hzstd_int_t *limit);
#endif

// ── The application ─────────────────────────────────────────────────────────
//
// The [app] appId from the program's haze.toml: the name the desktop knows the
// application by (its desktop entry, its icon). Empty when the program has no
// [app] table. The compiler defines hzstd_app_id in every executable's
// generated main.
hzstd_str_t hzstd_app_id_get(void);

void hzstd_initialize_platform(void);
_Noreturn void hzstd_block_thread_forever(void);
void hzstd_setup_panic_handler(void);

int hzstd_spawn_process(hzstd_str_t exe,
                        hzstd_dynamic_array_t *argv, /* hzstd_str_t elements */
                        hzstd_dynamic_array_t *envp, /* hzstd_str_t elements, empty → inherit */
                        hzstd_str_t cwd, /* empty → use current working directory */
                        bool inherit_stdio,
                        hzstd_process_result_t *out);

// ── Background process handle ────────────────────────────────────────────────
//
// Opaque handle (defined privately per-platform) for a process spawned in the
// background. stdin/stdout/stderr are always piped so the caller can interact
// with the child; use hzstd_process_release once the process is no longer needed.

hzstd_process_spawn_result_t
hzstd_process_spawn(hzstd_str_t exe,
                    hzstd_dynamic_array_t *argv, /* hzstd_str_t elements */
                    hzstd_dynamic_array_t *envp, /* hzstd_str_t elements, empty → inherit */
                    hzstd_str_t cwd); /* empty → use current working directory */

/* Whatever output is buffered now, as bytes (none when nothing is there yet),
   and whether the stream has ended. */
hzstd_process_output_t hzstd_process_read_stdout(void *proc);
hzstd_process_output_t hzstd_process_read_stderr(void *proc);

/* Writes the bytes to the child's stdin; returns false if the pipe is closed or the write failed. */
bool hzstd_process_write_stdin(void *proc, const void *data, hzstd_int_t length);
void hzstd_process_close_stdin(void *proc);

/* Non-blocking: reaps the child if it has already exited. */
bool hzstd_process_is_alive(void *proc);
void hzstd_process_kill(void *proc);

/* Blocks until the child exits and returns its exit code. */
int hzstd_process_join(void *proc);

/* Releases the handle and any remaining OS resources. Call after hzstd_process_join. */
void hzstd_process_release(void *proc);

/* Blocks the whole OS thread for `nanoseconds`: C only, for hzstd's own
   helper threads (the profiler's reader). Never Haze's sleep, which
   suspends only the calling task (time.sleep, hzstd_task_sleep_ms). */
void hzstd_os_thread_block_ns(uint64_t nanoseconds);
double hzstd_time_now(void);
/* Milliseconds since 1970-01-01 00:00 UTC, from the system clock (it can jump). */
hzstd_int_t hzstd_time_wall_ms(void);

typedef struct {
  hzstd_int_t resident;
  hzstd_int_t peak_resident;
  hzstd_int_t committed;
} hzstd_process_memory_info_t;

bool hzstd_process_get_memory_info(void *proc_, hzstd_process_memory_info_t *out);

#endif // HZSTD_PLATFORM_H
