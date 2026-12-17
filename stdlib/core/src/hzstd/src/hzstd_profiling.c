
#include "../include/hzstd_profiling.h"
#include "../include/hzstd_array.h"
#include "../include/hzstd_demangle.h"
#include "../include/hzstd_memory.h"
#include "../include/hzstd_platform.h"
#include "../include/hzstd_runtime.h"
#include "../include/hzstd_string.h"
#include "hzstd/hzstd_types.h"
#include <assert.h>
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef HAZE_PLATFORM_LINUX
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <linux/perf_event.h>
#include <poll.h>
#include <pthread.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

// Critically make sure the libunwind header we manually built is used and not
// the system header or LLVM header
#define UNW_LOCAL_ONLY
#include "haze-libunwind/include/libunwind.h"

// _UPT_accessors/_UPT_create/_UPT_destroy -- reused (with access_mem/access_reg
// overridden) to build a custom unw_addr_space_t for remote-unwinding a
// perf_event_open-captured register/stack snapshot. See the big comment above
// hzstd_perf_access_mem for why this needs its own address space instead of
// unw_local_addr_space. Hand-declared instead of #include
// "haze-libunwind/include/libunwind-ptrace.h": that header does its own
// unqualified `#include <libunwind.h>`, which on this toolchain resolves to
// LLVM's bundled (and completely incompatible) libunwind.h rather than the
// vendored GNU libunwind just included above, redefining everything with
// conflicting types. These three symbols (from libunwind-ptrace.a, already
// linked -- see ModuleCompiler.ts's phaseCCompile) are all that's actually
// needed from it.
extern void *_UPT_create(pid_t);
extern void _UPT_destroy(void *);
extern unw_accessors_t _UPT_accessors;

// This whole runtime is a single, unity-style C build (see hzstd_main.c,
// which #includes every hzstd/src/*.c file into one translation unit), and
// this file's `#define UNW_LOCAL_ONLY` above -- needed for the *existing*
// deferred symbol-resolution code below, which legitimately wants the fast
// local-address-space path -- poisons unw_create_addr_space/unw_init_remote/
// unw_step/unw_get_reg/unw_destroy_addr_space for the *entire* rest of this
// translation unit: those macros expand to the `_UL*`-prefixed symbols
// (UNW_PREFIX becomes _UL$(arch) under UNW_LOCAL_ONLY), and libunwind's own
// local-only build of unw_create_addr_space (Lcreate_addr_space.c, which is
// just Gcreate_addr_space.c recompiled with UNW_LOCAL_ONLY set) is
// unconditionally a `return NULL;` stub -- local-only mode has no concept of
// an alternate address space at all. The perf-sampling remote unwind below
// needs the real, generic implementation, so it calls the underlying
// `_Ux86_64_*` symbols directly (present in libunwind-x86_64.a regardless of
// how *this* file was compiled), bypassing the poisoned macros entirely.
extern unw_addr_space_t _Ux86_64_create_addr_space(unw_accessors_t *, int);
extern void _Ux86_64_destroy_addr_space(unw_addr_space_t);
extern int _Ux86_64_init_remote(unw_cursor_t *, unw_addr_space_t, void *);
extern int _Ux86_64_step(unw_cursor_t *);
extern int _Ux86_64_get_reg(unw_cursor_t *, unw_regnum_t, unw_word_t *);
// A freshly created address space defaults to UNW_CACHE_NONE (see
// Gcreate_addr_space.c: it's just a memset(0), and UNW_CACHE_NONE == 0) --
// meaning every unw_step() on every frame of every sample would otherwise
// redo full CFI/module resolution (find_proc_info, which walks
// dl_iterate_phdr) completely from scratch, with nothing carried over even
// between samples that hit the exact same hot function repeatedly, which a
// tight render loop does constantly. Enabling the global cache below is what
// makes repeated unwinding of the same code cheap.
extern int _Ux86_64_set_caching_policy(unw_addr_space_t, unw_caching_policy_t);

// Source-location (file/line) resolution for arbitrary instruction pointers.
// libunwind only knows unwind/CFI tables, not DWARF line tables, so this reads
// .debug_line directly, with hzstd's own reader (stdlib/core/src/dwarfline,
// tested against llvm-dwarfdump). The Haze codegen emits #line directives
// pointing back at the original .hz files, and the build always passes -g, so
// this resolves all the way back to original Haze source locations.
#define DWARFLINE_IMPLEMENTATION
#include "../../dwarfline/dwarfline.h"
#elif defined(HAZE_PLATFORM_WIN32)
// WARNING: windows.h MUST ALWAYS BE THE FIRST IMPORT!
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <dbghelp.h>
// On Windows there is no signal-based suspension equivalent to Linux's
// SIGUSR1+tgkill, so sampling is done by the scheduler thread directly
// suspending the profiled thread (SuspendThread/GetThreadContext/ResumeThread),
// the same primitive the panic handler's StackWalk64 path in
// hzstd_platform_win32.c uses for crash unwinding. Source-location and symbol
// resolution likewise reuse dbghelp (SymFromAddr / SymGetLineFromAddr64)
// instead of the custom libunwind+dwarfline path used on Linux.
#endif

// ── Cross-platform mutex ────────────────────────────────────────────────────
//
// Only ever used for memoryCapturesMutex below, whose critical section is a
// handful of pointer/integer writes (never the unwind itself). Linux uses
// pthreads directly; Windows uses an SRWLOCK, which -- unlike a
// CRITICAL_SECTION -- needs no paired destroy call, matching the Linux side
// where the mutex is likewise never destroyed.
#ifdef HAZE_PLATFORM_LINUX
typedef pthread_mutex_t hzstd_profiling_mutex_t;
static inline void hzstd_profiling_mutex_init(hzstd_profiling_mutex_t *m) { pthread_mutex_init(m, NULL); }
static inline void hzstd_profiling_mutex_lock(hzstd_profiling_mutex_t *m) { pthread_mutex_lock(m); }
static inline void hzstd_profiling_mutex_unlock(hzstd_profiling_mutex_t *m) { pthread_mutex_unlock(m); }
#elif defined(HAZE_PLATFORM_WIN32)
typedef SRWLOCK hzstd_profiling_mutex_t;
static inline void hzstd_profiling_mutex_init(hzstd_profiling_mutex_t *m) { InitializeSRWLock(m); }
static inline void hzstd_profiling_mutex_lock(hzstd_profiling_mutex_t *m) { AcquireSRWLockExclusive(m); }
static inline void hzstd_profiling_mutex_unlock(hzstd_profiling_mutex_t *m) { ReleaseSRWLockExclusive(m); }
#endif

// Raw, per-sample data: just addresses + timings, no symbol resolution or
// allocation. On Linux this is built by unwinding a perf_event_open-captured
// register/stack snapshot on the reader thread (see
// hzstd_profiling_unwind_perf_sample); on Windows it's still captured by the
// signal-equivalent suspend + stackwalker-thread handoff below. The dirty
// array of these is turned into the high-level, resolved
// hzstd_profiling_result_t by hzstd_profiling_end().
typedef struct {
  uint16_t depth;
  void *pcs[HZSTD_MAX_FRAMES];
  double timestamp; // seconds, same reference point as hzstd_time_now()
  double sampling_duration; // wall time this sample cost the profiled thread
                            // to capture -- always 0 on Linux, since
                            // perf_event_open never runs anything on the
                            // profiled thread's behalf; still meaningful on
                            // Windows (handler + stackwalker time).
  bool truncated; // Linux only: true if the unwind ran past the edge of the
                  // captured stack snapshot (see context->perf_stack_size,
                  // chosen per-session by hzstd_profiling_choose_stack_size)
                  // before reaching a natural end -- `pcs`/`depth` hold only
                  // the innermost frames that fit, real but incomplete.
  uint64_t cpu_ticks; // Windows only: the thread's cycle time when it was sampled (0: unknown)
  uint64_t lost_before; // Linux only: how many samples the kernel reports it
                        // lost (PERF_RECORD_LOST) immediately before this one
                        // -- 0 if none. Unlike `truncated`, this is a hard
                        // fact from the kernel, not an inference from timing.
} hzstd_profiling_raw_sample_t;

// Raw, per-allocation capture: just addresses + a timestamp, no symbol
// resolution and no allocation beyond appending to the chunked list below.
// Mirrors hzstd_profiling_raw_sample_t's "capture cheap now, resolve once in
// postprocessing" split -- see hzstd_trace_memory_impl and the big comment on
// hzstd_profiling_memory_captures_append for why this exists at all: the
// previous version of this code resolved a full stack trace (proc-name +
// source-line, ~2ms/call before either was cached) synchronously on every
// single allocation, on the allocating thread, via a full round trip through
// the panic-handler worker thread.
typedef struct {
  uint16_t depth;
  void *pcs[HZSTD_MAX_FRAMES];
  double timestamp; // seconds since profiling session start -- SAME
                    // reference point as hzstd_profiling_raw_sample_t's own
                    // timestamp (context->session_start_time), so CPU
                    // samples and memory allocations land on one consistent
                    // timeline. (The previous version used hzstd_time_now()
                    // directly here, which is seconds since *process*
                    // start -- a different epoch than CPU samples use,
                    // which is exactly what made every allocation marker
                    // appear shifted later than it really happened, by
                    // however long the process had already been running
                    // before profiling started.)
  size_t sizeBytes; // byte size of this specific allocation
  hz_profiler_instrument_allocation_type allocationType;
  // Static, compile-time-constant string (see the big comment on
  // hzstd_heap_allocate_n in hzstd_memory.h) -- safe to keep a raw pointer
  // to it indefinitely without copying: it either points at a C string
  // literal baked into .rodata (lives for the whole process) or NULL.
  // Never a dynamically-formatted string, so there's nothing to duplicate
  // or free here, unlike the pcs[] addresses this struct sits alongside.
  const char *dataType;
} hzstd_memory_instrumentation_raw_frame_t;

// Fixed capacity of the allocation-free handoff ring described below. Sized to
// comfortably absorb the gap between sampling ticks even under scheduling
// jitter; at one in-flight sample at a time (see sample_in_progress), this only
// ever needs to hold a small handful of entries.
#define HZSTD_PROFILING_RING_CAPACITY 1024

// Windows-only: upper bound on how long the profiled thread stays suspended
// waiting for one sample to be captured (see hzstd_profiling_invoke_sampling).
// Generous relative to a normal capture (which takes microseconds), but small
// enough that even hitting it repeatedly is just a minor, bounded hitch
// instead of a frozen process. Linux has no equivalent wait -- see the
// perf_event_open section below for why it doesn't need one.
#define HZSTD_PROFILING_SAMPLE_TIMEOUT_NS (50ull * 1000 * 1000)

// `samples` (the accumulated history of every captured sample for the whole
// session) is append-only and, for a long-running session at a decent sampling
// rate, can grow into the tens of thousands of entries. A doubling,
// copy-on-grow hzstd_dynamic_array_t is the wrong fit for that: every time it
// outgrows its capacity, it reallocates and copies its *entire* accumulated
// history into a new, ever-larger block -- wasted, repeated copying that gets
// worse the longer profiling runs, and exactly the pattern that trips GC's
// "Repeated allocation of very large block" warning. Since nothing ever needs
// random access into `samples` (it's only ever appended to, then walked once in
// order in hzstd_profiling_end), a singly-linked list of fixed-size,
// append-only chunks fits much better: each chunk is allocated exactly once and
// never touched again once full, so old samples are never recopied no matter
// how long the session runs.
#define HZSTD_PROFILING_SAMPLE_CHUNK_CAPACITY 128

// Global guard to prevent concurrent profiling sessions. Only one profiling
// session can be active at a time; attempting to start profiling while another
// session is active will panic immediately.
static atomic_bool g_hzstd_profiling_active = false;

typedef struct hzstd_profiling_sample_chunk_t {
  struct hzstd_profiling_sample_chunk_t *next; // the only field the GC needs to scan in this header
  size_t count; // number of valid entries in this chunk (== capacity for every
                // chunk but the tail)
  // `entries` is its own separate, unscanned allocation -- see
  // hzstd_profiling_samples_append for why this can't just be an inline array
  // in this same, GC-scanned struct.
  hzstd_profiling_raw_sample_t *entries;
} hzstd_profiling_sample_chunk_t;

// Same chunked-list shape as hzstd_profiling_sample_chunk_t above, for raw
// memory-instrumentation captures instead of CPU samples -- same rationale
// (append-only, can grow into the tens of thousands of entries on a
// long/allocation-heavy session, `pcs[]` values must never be GC-scanned as
// candidate pointers).
#define HZSTD_PROFILING_MEMORY_CAPTURE_CHUNK_CAPACITY 128

typedef struct hzstd_profiling_memory_capture_chunk_t {
  struct hzstd_profiling_memory_capture_chunk_t *next; // the only field the GC needs to scan in this header
  size_t count;
  hzstd_memory_instrumentation_raw_frame_t *entries; // separate unscanned allocation, see `entries` above
} hzstd_profiling_memory_capture_chunk_t;

// One PERF_RECORD_SWITCH of the profiled thread (Linux).
typedef struct {
  uint64_t time_ns; // CLOCK_MONOTONIC
  bool out;         // switched out (else in)
  bool preempted;   // out because the OS preempted it
} hzstd_profiling_os_switch_t;

struct hzstd_profiling_context_t {
  hzstd_int_t haze_thread; // the profiled Haze thread's id
#ifdef HAZE_PLATFORM_LINUX
  // The kernel's switch records of the profiled thread, in order (malloc
  // memory; only the reader thread appends, the end reads after joining it).
  hzstd_profiling_os_switch_t *os_switches;
  size_t os_switch_count;
  size_t os_switch_capacity;
  hzstd_process_id_t pid;
  hzstd_thread_id_t tid;
  pthread_t reader_thread;
  int perf_fd;
  void *perf_mmap_base; // metadata page + data pages, see hzstd_profiling_start
  size_t perf_mmap_len;
  size_t perf_stack_size; // bytes of user stack requested per sample (sample_stack_user)
  // CLOCK_MONOTONIC reading taken once at profiling start; every sample's
  // kernel-reported timestamp is stored relative to this, the same
  // "seconds since a fixed reference point" shape hzstd_time_now() itself
  // returns (just anchored to profiling-start instead of program-start).
  uint64_t perf_time_ref_ns;
  unw_addr_space_t perf_addr_space; // custom remote address space, see hzstd_perf_access_mem
  void *perf_upt; // struct UPT_info*, from _UPT_create -- kept as void* to match its own signature
  atomic_bool stop_reader;
  // Diagnostics for "why is the achieved rate so much lower than expected":
  // PERF_RECORD_LOST is the kernel's own count of samples it couldn't fit in
  // the ring buffer at all (distinct from ring_dropped_count below, which is
  // *our* allocation-free handoff ring overflowing *after* a sample was
  // already captured and unwound) -- a high count here means the reader
  // thread isn't draining/unwinding fast enough to keep up with what the
  // kernel is actually delivering. perf_throttle_count/perf_unthrottle_count
  // track PERF_RECORD_THROTTLE/UNTHROTTLE, which fire when
  // kernel.perf_cpu_time_max_percent's adaptive limiter is actively reducing
  // the real rate below what was requested. Only ever written by the single
  // reader thread; read back once, after it's joined, in hzstd_profiling_end.
  uint64_t perf_lost_count;
  uint64_t perf_throttle_count;
  uint64_t perf_unthrottle_count;
  // Lost samples accumulated since the last real PERF_RECORD_SAMPLE was
  // processed, not yet attached to one -- see hzstd_profiling_drain_perf_ring.
  // Reset to 0 every time a sample picks it up (hzstd_profiling_raw_sample_t
  // ::lost_before), so each surviving sample carries exactly how many samples
  // the kernel reports were lost immediately before it.
  uint64_t perf_pending_lost;
  // Direct timing diagnostics -- see hzstd_profiling_drain_perf_ring and
  // hzstd_profiling_reader_thread. These answer "where is the time actually
  // going" concretely instead of inferring it from the achieved rate: a slow
  // per-sample unwind looks different (high perf_unwind_time_total_ns
  // relative to session length) from a reader that isn't waking up promptly
  // enough (low unwind time, but perf_max_samples_per_drain is large --
  // meaning samples are piling up between drains rather than being
  // processed slowly one at a time). Only ever written by the reader thread.
  double perf_unwind_time_total_ns;
  double perf_unwind_time_max_ns;
  uint64_t perf_unwind_count;
  uint64_t perf_drain_call_count;
  uint64_t perf_max_samples_per_drain;
  // Distinguishes "poll() returned because the perf fd actually became
  // readable" (attr.wakeup_events=1 doing its job -- prompt draining) from
  // "poll() just hit its 100ms safety-net timeout with nothing marked ready"
  // (wakeup_events isn't triggering promptly for some reason, and draining
  // is really happening on a ~100ms cadence regardless of how many samples
  // piled up in between) -- see hzstd_profiling_reader_thread.
  uint64_t perf_poll_event_count;
  uint64_t perf_poll_timeout_count;
  // The ring buffer's actual final size, in case the mlock-limited backoff
  // in hzstd_profiling_start had to shrink it far below the ideal target.
  size_t perf_actual_ring_bytes;

  // The reader thread above only ever does a cheap raw copy out of the
  // kernel's ring buffer straight into this temp file (see
  // hzstd_profiling_write_raw_capture) -- no unwinding, no in-memory queue,
  // no allocation at all -- so it can keep up with the kernel regardless of
  // per-sample unwind cost or how promptly the OS schedules anything else.
  // An earlier version of this deferred unwinding to a separate background
  // thread instead, reading captures out of an in-memory queue; that queue
  // turned out to grow completely unboundedly whenever unwinding fell behind
  // the kernel's real capture rate (observed: several GB of RSS within
  // seconds under heavy load), which is exactly the unbounded-memory-growth
  // failure this file is meant to avoid. Writing straight to disk instead --
  // the same "capture fast now, do the expensive interpretation from a file
  // afterward" split perf record itself uses between perf.data and perf
  // script -- removes the possibility of that backlog entirely: unwinding
  // (see hzstd_profiling_end) only ever happens once, sequentially, after
  // sampling has fully stopped and every capture is already safely on disk.
  // Deliberately unnamed and self-deleting (removed the moment it's closed,
  // or automatically by the OS if the process dies first), so there's no
  // path to manage or clean up -- see hzstd_profiling_create_raw_samples_file
  // for *where* this actually lands, which matters more than it sounds like
  // it should (plain tmpfile() is not a reliable way to guarantee this is
  // really backed by disk).
  FILE *raw_samples_file;
  // Set by the reader thread the first time a write to raw_samples_file
  // fails (see hzstd_profiling_write_raw_capture) -- disk is far larger and
  // more elastic than RAM, but still finite, and a truly extreme capture
  // rate sustained long enough can fill it. Once set, the reader stops
  // writing further captures for the rest of the session (counting them
  // here instead) rather than risk leaving a truncated, unreadable record
  // in the middle of the file.
  bool raw_samples_write_failed;
  uint64_t raw_samples_dropped_count;
#elif defined(HAZE_PLATFORM_WIN32)
  // Real (non-pseudo) handle to the thread being profiled, so the scheduler
  // thread can SuspendThread/ResumeThread it from the outside.
  HANDLE profiled_thread_handle;
  uint64_t sample_cpu_ticks; // the profiled thread's cycle time when it was suspended for a sample
  HANDLE stackwalker_thread;
  HANDLE scheduler_thread;
  CONTEXT unwind_context;
#endif
  atomic_bool stop_stackwalker;
  atomic_bool stop_scheduler;
  int sampling_rate_hz; // the *nominal* rate driving this session -- see
                        // hzstd_profiling_end, which reports the actual
                        // achieved rate (sample_count / real elapsed time)
                        // instead of echoing this back, since the two can
                        // differ (Linux in particular deliberately requests
                        // far more than the kernel will actually deliver --
                        // see hzstd_profiling_start).
  double session_start_time; // hzstd_time_now() snapshot taken at the very
                             // start of hzstd_profiling_start, used to derive
                             // the achieved rate above.
  atomic_int sample_in_progress;
  double sample_started_at; // hzstd_time_now() snapshot taken when the sample
                            // was captured
  // Whenever this semaphore is triggered, the stackwalker wakes up. If
  // stop_profiling=false, it adds a new sample. If stop_profiling=true, it
  // exits.
  hzstd_semaphore_t *stackwalker_trigger_semaphore;
  hzstd_semaphore_t *stackwalker_done_semaphore;
  // Append-only history of every sample captured this session; see
  // hzstd_profiling_sample_chunk_t above for why this is a chunked list rather
  // than a single growing array.
  hzstd_profiling_sample_chunk_t *samples_head; // oldest chunk, or NULL if nothing captured yet
  hzstd_profiling_sample_chunk_t *samples_tail; // chunk currently being filled
  size_t sample_count; // total entries across every chunk

  // ── Allocation-free handoff (see
  // hzstd_profiling_ring_push/hzstd_profiling_drain_ring) ──────
  //
  // While a sample is in flight, the profiled thread is parked at a completely
  // arbitrary point in its own execution -- possibly mid GC_malloc/GC_realloc,
  // holding the GC allocator's lock. The stackwalker thread must therefore
  // never allocate while a sample might be in flight, so it never touches
  // `samples` (GC-backed, can reallocate) directly. It only ever writes into
  // this plain calloc'd, fixed-size, never-reallocated ring buffer; `samples`
  // is grown later, from hzstd_profiling_drain_ring, only at points where no
  // thread is parked.
  hzstd_profiling_raw_sample_t *ring_buffer; // calloc'd once in hzstd_profiling_start
  size_t ring_capacity;
  atomic_size_t ring_write_count; // advanced only by the stackwalker thread
                                  // (single producer)
  atomic_size_t ring_read_count; // advanced only by the draining thread (single consumer)
  size_t ring_dropped_count; // samples lost if the ring ever fills faster than
                             // it drains
  // Slot the most recently captured sample landed in, or SIZE_MAX if it was
  // dropped (ring full). Set by the stackwalker thread and read back by
  // whichever thread is waiting on the done semaphore, to patch in
  // `sampling_duration` -- the same "stackwalker writes, then the waiter safely
  // reaches in once woken" pattern this file already used for `samples`
  // directly.
  size_t last_ring_slot;

  // This is used to restore the previous memory instrumentation to what it was before, to
  // support registering multiple profiler instances above each other
  hzstd_memory_instrumentation_state_t prevMemoryInstrumentationState;
  bool memoryInstrumentationRecordStacktraces;
  // The session's zero, as an hzstd_time_now() reading taken in
  // hzstd_profiling_start: every timestamp of the session is seconds after
  // it. Memory captures subtract it on both platforms (see
  // hzstd_trace_memory_impl), and so do Windows CPU samples (see
  // hzstd_profiling_stackwalker_thread); Linux CPU samples are measured from
  // perf_time_ref_ns, which is taken right next to it.
  double timelineRef;

  // Append-only history of every allocation captured this session, raw (just
  // PCs + a timestamp, no symbol resolution) -- see
  // hzstd_memory_instrumentation_raw_frame_t and hzstd_trace_memory_impl.
  // Resolved into real hzstd_memory_instrumentation_frame_t entries only
  // once, during postprocessing (hzstd_profiling_end), the same
  // capture-cheap-now/resolve-later split hzstd_profiling_raw_sample_t
  // already uses for CPU samples.
  hzstd_profiling_memory_capture_chunk_t *memoryCapturesHead;
  hzstd_profiling_memory_capture_chunk_t *memoryCapturesTail;
  size_t memoryCaptureCount;
  // Guards memoryCapturesHead/Tail/Count (and each chunk's `entries` slot
  // claims) against concurrent allocations from multiple threads -- unlike
  // the CPU-sample ring buffer's single-producer design, allocations can
  // legitimately come from any number of threads at once (this runtime's GC
  // is built with GC_THREADS), so appends here need real mutual exclusion,
  // not just a lock-free single-writer pattern. A plain mutex is fine: the
  // critical section is only ever "claim the next slot" (a few pointer/
  // integer writes), never the unwind itself, which happens fully outside
  // the lock -- see hzstd_trace_memory_impl.
  hzstd_profiling_mutex_t memoryCapturesMutex;
};

// ── Memory instrumentation: cheap capture, deferred resolution ─────────────
//
// The previous version of this function resolved a full stack trace (proc
// name + source line, each individually uncached the first time -- see the
// ~2ms/call measurement on hzstd_profiling_safe_get_proc_name_by_ip)
// synchronously, on the allocating thread, on EVERY SINGLE allocation, via
// hzstd_build_stacktrace -- which itself round-trips through a global
// spinlock (panic_in_progress) and a full wake/wait handoff to the single
// dedicated panic-handler worker thread (two semaphore round trips: trigger
// + response). At any real allocation rate this serializes every allocating
// thread in the whole process against that one worker thread and pays a
// full thread wake-up/context-switch on top of the resolution cost itself,
// which is exactly what made a memory-instrumented app "basically
// unusable". None of that machinery is actually needed here: unlike an
// actual panic, this thread hasn't crashed and its stack is perfectly
// healthy, so it can unwind itself directly and cheaply, right here, with
// no worker thread, no crash-recovery signal handler, and no locking beyond
// a short critical section to claim a slot in the raw-capture list (see
// hzstd_profiling_memory_captures_append). Symbol/source-line resolution is
// deferred to postprocessing (hzstd_profiling_end), exactly mirroring how
// CPU samples already work -- see hzstd_profiling_resolve_frame, which this
// reuses (and shares its dedup table with, so a function hit by both CPU
// sampling and allocation call sites is only ever resolved once).
// ── Frame-pointer walking ─────────────────────────────────────────────────
//
// Everything Haze compiles goes through `-fno-omit-frame-pointer` (see
// ModuleCompiler.ts's phaseCCompile), so every function this profiler ever
// sees an allocation from opens with the standard
//
//     push %rbp
//     mov  %rsp,%rbp
//
// prologue. That makes the call stack a plain singly-linked list: at any
// frame, [rbp] is the caller's rbp and [rbp+8] is the return address into
// the caller. Walking it is two dependent loads per frame.
//
// libunwind, by contrast, does not assume frame pointers exist -- that is
// its entire reason for being. Every unw_step() locates the current PC's
// entry in .eh_frame and interprets its DWARF CFI program to reconstruct
// where the caller's registers were spilled. That is a fundamentally more
// expensive operation, and it is what all of apply_reg_state /
// find_reg_state / dwarf_get / access_mem / rs_lookup in the profiles
// actually were. Measured on this machine at the depth this app really
// runs at (86 frames): 25-30us per unwind via libunwind, 0.28us via the
// frame-pointer walk -- ~90x, and 3ns/frame vs ~300ns/frame.
//
// At the observed allocation rate (~5300/s, mean depth ~70) that is the
// difference between spending ~110ms and ~1.2ms of every second unwinding
// -- i.e. between the profiler dominating the program it is measuring and
// being nearly free. No fidelity is traded for it: every allocation is
// still captured, with its full stack, no sampling and no truncation.
//
// Verified against libunwind frame-for-frame on this target: same depth,
// identical PCs (the only permissible difference being which call site
// inside the shared innermost frame each capture was invoked from).
//
// Correctness rests on three cheap invariants, checked per frame below.
// If any fails we simply stop walking, which degrades to a shorter stack
// -- never a wrong one, and never a wild read:
//
//   1. rbp must lie inside THIS thread's stack. A frame pointer pointing
//      anywhere else is not a frame pointer (it is a register that some
//      frame-pointer-less function is using as a general-purpose scratch
//      register -- see the note on foreign code below).
//   2. rbp must be 8-byte aligned. The ABI guarantees it; a misaligned
//      value means we are no longer looking at a real frame.
//   3. Each successive rbp must be strictly GREATER than the last. The
//      stack grows downward, so unwinding must move monotonically toward
//      the base. This is what makes a corrupted or cyclic chain
//      terminate instead of looping forever.
//
// The one thing frame-pointer walking cannot do is see through code built
// WITHOUT frame pointers -- system libraries, typically. In practice that
// does not matter here: 95.3% of all frames appearing in this app's
// allocation stacks are Haze-compiled code, and the only foreign frames
// are the three fixed libc entry frames (_start, __libc_start_main,
// __libc_start_call_main) that sit at the very BOTTOM of every stack, i.e.
// after everything of interest has already been recorded. A walk that
// stops when it reaches them loses nothing that was going to be read.
//
// The perf_event_open sampler keeps using libunwind: it unwinds a captured
// register/stack SNAPSHOT belonging to a different thread, where following
// live pointers is not an option (see hzstd_profiling_unwind_perf_sample).

// This thread's own stack's bounds, [low, high), for allocations made on it
// (outside any task: code of threads Haze does not run tasks on); an
// allocation in a task walks that task's stack (hzstd_current_task_stack).
// Queried lazily on first use and cached per-thread: allocations come from
// any thread, and pthread_getattr_np is far too expensive to call per
// allocation. Zero means "not resolved yet"; low==high==1 is the sentinel
// for "resolution failed", which disables frame-pointer walking for this
// thread rather than retrying forever.
static __thread uintptr_t hz_fp_stack_low = 0;
static __thread uintptr_t hz_fp_stack_high = 0;

static void hzstd_fp_resolve_stack_bounds(void)
{
#ifdef HAZE_PLATFORM_LINUX
  pthread_attr_t attr;
  if (pthread_getattr_np(pthread_self(), &attr) == 0) {
    void *addr = NULL;
    size_t size = 0;
    if (pthread_attr_getstack(&attr, &addr, &size) == 0 && addr != NULL && size > 0) {
      hz_fp_stack_low = (uintptr_t)addr;
      hz_fp_stack_high = hz_fp_stack_low + size;
      pthread_attr_destroy(&attr);
      return;
    }
    pthread_attr_destroy(&attr);
  }
#endif
  // Sentinel: an empty, impossible range. Every bounds check below fails
  // against it, so this thread quietly captures nothing rather than
  // risking a wild read.
  hz_fp_stack_low = 1;
  hz_fp_stack_high = 1;
}

// noinline is load-bearing, not a micro-optimization hint: the skip
// arithmetic below assumes this function has a real stack frame of its own
// (see "Frame numbering" inside). Were the compiler to inline it into
// hzstd_trace_memory_impl, __builtin_frame_address(0) would become THAT
// function's frame, the first pc produced would move one frame outward, and
// every recorded allocation stack would silently start one frame too late --
// at the allocating function's caller, with the allocating function itself
// gone. Pinning it makes the numbering independent of optimization level.
__attribute__((noinline)) static void
hzstd_memory_instrumentation_capture_stack(hzstd_memory_instrumentation_raw_frame_t *out, int skip_n_frames)
{
  out->depth = 0;

  // The stack this code runs on: the running task's, or the thread's own.
  uintptr_t lo;
  uintptr_t hi;
  const fiber_stack *task_stack = hzstd_current_task_stack();
  if (task_stack != NULL) {
    lo = (uintptr_t)task_stack->limit;
    hi = (uintptr_t)task_stack->top;
  }
  else {
    if (hz_fp_stack_low == 0) {
      hzstd_fp_resolve_stack_bounds();
    }
    lo = hz_fp_stack_low;
    hi = hz_fp_stack_high;
  }

  // Frame numbering, and why skip_n_frames needs adjusting.
  //
  // libunwind's cursor starts AT this function: its frame 0 is
  // capture_stack itself, frame 1 is hzstd_trace_memory_impl, and so on
  // outward. skip_n_frames is calibrated against exactly that numbering --
  // the "+ 2" at this function's call site, and every count threaded
  // through by hzstd_memory.c's allocators, were all written to skip
  // libunwind frames.
  //
  // The frame-pointer walk cannot start there. __builtin_frame_address(0)
  // is this function's own rbp, and the only thing that frame can tell us
  // is [rbp+8] -- the return address into our caller, hzstd_trace_memory_impl.
  // That is libunwind's frame 1 (a caller frame's pc IS its return address,
  // in both walkers), so frame 0 is skipped for free and exactly ONE fewer
  // frame has to be discarded here: fp[i] == uw[i + 1].
  //
  // (A previous version subtracted 2, on the strength of an empirical
  // comparison against libunwind that happened to be made on a build where
  // this function had been inlined into hzstd_trace_memory_impl -- which
  // shifts the walk's starting point outward by one, see the noinline note
  // above. Against the real, non-inlined layout the same "-2" left
  // hzstd_heap_allocate / hzstd_allocate / hzstd_dynamic_array_create as
  // the innermost frame of every single allocation stack. Getting this
  // wrong does not crash -- it silently shifts every recorded stack by a
  // frame, which is exactly the kind of error that makes a profile quietly
  // lie; testsuite/src/cases_profiling_stacks.hz pins the correct answer.)
  uintptr_t fp = (uintptr_t)__builtin_frame_address(0);

  int skip_total = skip_n_frames - 1;
  if (skip_total < 0) {
    skip_total = 0;
  }
  int skipped = 0;
  while (out->depth < HZSTD_MAX_FRAMES) {
    // Invariants 1 and 2. Note this also terminates the walk cleanly at
    // the outermost frame, whose saved rbp is 0 (or otherwise leaves the
    // stack region), so no explicit "are we at _start yet" test is needed.
    if (fp < lo || fp + sizeof(void *) * 2 > hi || (fp & (sizeof(void *) - 1)) != 0) {
      break;
    }

    void *ret = ((void **)fp)[1];
    if (ret == NULL) {
      break;
    }

    if (skipped < skip_total) {
      skipped++;
    }
    else {
      out->pcs[out->depth++] = ret;
    }

    // Invariant 3: strictly monotonic toward the stack base.
    uintptr_t next = (uintptr_t)((void **)fp)[0];
    if (next <= fp) {
      break;
    }
    fp = next;
  }
}

// Appends `raw` into context->memoryCapturesHead/Tail under
// memoryCapturesMutex, allocating a new fixed-size chunk whenever the
// current tail is full -- same shape and rationale as
// hzstd_profiling_samples_append (see hzstd_profiling_sample_chunk_t), just
// for allocation captures instead of CPU samples, and with real mutual
// exclusion since -- unlike the CPU sampler's single reader thread --
// allocations can come from any number of threads at once. The critical
// section only ever claims a slot (a handful of pointer/integer writes);
// the unwind itself (the actually expensive part) always happens before
// this is called, fully outside the lock.
static void hzstd_profiling_memory_captures_append(hzstd_profiling_context_t *context,
                                                   hzstd_memory_instrumentation_raw_frame_t raw)
{
  hzstd_profiling_mutex_lock(&context->memoryCapturesMutex);
  if (!context->memoryCapturesTail
      || context->memoryCapturesTail->count == HZSTD_PROFILING_MEMORY_CAPTURE_CHUNK_CAPACITY) {
    // Same GC-scanning hazard as hzstd_profiling_sample_chunk_t's entries --
    // pcs[] values are opaque historical addresses, never real object
    // pointers the GC should trace, so they live in their own unscanned
    // allocation.
    //
    // Instrumentation is suppressed for the duration of these two
    // allocations specifically because it must NOT be safe to assume
    // otherwise: hzstd_heap_allocate/_unscanned unconditionally check the
    // instrumentation hook (see hzstd_memory.c) and, since this thread's
    // hook is very much still installed and not suppressed at this point,
    // an unguarded allocation here would re-invoke hzstd_trace_memory_impl
    // -> this very function -> a lock acquire on a mutex this thread
    // already holds -- an immediate self-deadlock (confirmed: an earlier
    // version of this comment claimed "no re-entrancy hazard here" without
    // actually verifying it, and every single allocation hung the whole
    // process). hzstd_temporarily_disable/reenable is the right tool since
    // it's now per-thread (see hzstd_memory.c) -- suppressing it here can't
    // affect any other thread concurrently allocating for real.
    hzstd_memory_instrumentation_state_t prevState = hzstd_temporarily_disable_memory_instrumentation();
    hzstd_profiling_memory_capture_chunk_t *chunk
        = hzstd_heap_allocate(sizeof(hzstd_profiling_memory_capture_chunk_t), NULL);
    chunk->next = NULL;
    chunk->count = 0;
    chunk->entries = hzstd_heap_allocate_unscanned(
        HZSTD_PROFILING_MEMORY_CAPTURE_CHUNK_CAPACITY * sizeof(hzstd_memory_instrumentation_raw_frame_t), NULL);
    hzstd_temporarily_reenable_memory_instrumentation(prevState);
    if (context->memoryCapturesTail) {
      context->memoryCapturesTail->next = chunk;
    }
    else {
      context->memoryCapturesHead = chunk;
    }
    context->memoryCapturesTail = chunk;
  }
  context->memoryCapturesTail->entries[context->memoryCapturesTail->count++] = raw;
  context->memoryCaptureCount++;
  hzstd_profiling_mutex_unlock(&context->memoryCapturesMutex);
}

// `skip_n_frames`, as received here, already accounts for every internal
// frame between the real allocation call site and hzstd_heap_allocate_n/
// hzstd_arena_*_n (see the big comment on hzstd_heap_allocate_n in
// hzstd_memory.c and every call site that threads its own +1 through --
// heap_allocator_impl, hzstd_arena_allocate_n, etc.). It does NOT yet
// account for hzstd_memory_instrumentation_capture_stack or this function's
// own frame, both of which are unconditionally present on top of it by the
// time the unwind actually runs below -- hence the "+ 2" here. Getting
// either half of this wrong (the threading in hzstd_memory.c, or this +2)
// silently produces a stack trace that's off by exactly the frames it
// misses -- see the big comment above hzstd_memory_instrumentation_capture_stack
// for how badly wrong that can look (internal hzstd plumbing frames like
// "hzstd_allocate"/"heap_allocator_impl" leaking into the trace as if they
// were the user's own code).
static void hzstd_trace_memory_impl(hz_profiler_instrument_allocation_type type,
                                    size_t size,
                                    const char *dataType,
                                    int skip_n_frames,
                                    void *data)
{
  hzstd_profiling_context_t *context = data;

  if (!context->memoryInstrumentationRecordStacktraces) {
    hzstd_memory_instrumentation_raw_frame_t raw
        = { .depth = 0, .sizeBytes = size, .allocationType = type, .dataType = dataType };
    raw.timestamp = hzstd_time_now() - context->timelineRef;
    hzstd_profiling_memory_captures_append(context, raw);
    return;
  }

  // Disabled only around the unwind itself (which can, via GC_malloc_atomic
  // above and inside libunwind's own lazy CFI-cache population, allocate) --
  // not because unwinding a healthy thread's own stack is unsafe the way it
  // would be from inside a signal handler, just to avoid this instrumented
  // allocation recursively re-triggering itself.
  hzstd_memory_instrumentation_state_t prevMemoryState = hzstd_temporarily_disable_memory_instrumentation();

  hzstd_memory_instrumentation_raw_frame_t raw;
  hzstd_memory_instrumentation_capture_stack(&raw, 2 + skip_n_frames);
  raw.sizeBytes = size;
  raw.allocationType = type;
  raw.dataType = dataType;
  raw.timestamp = hzstd_time_now() - context->timelineRef;

  hzstd_temporarily_reenable_memory_instrumentation(prevMemoryState);

  hzstd_profiling_memory_captures_append(context, raw);
}

// Writes `sample` into the ring buffer (no allocation, ever) and records where
// it landed in context->last_ring_slot, or SIZE_MAX if the ring was full and
// the sample had to be dropped. Called only from the stackwalker thread, which
// is the sole producer.
static void hzstd_profiling_ring_push(hzstd_profiling_context_t *context, hzstd_profiling_raw_sample_t sample)
{
  size_t writeCount = atomic_load_explicit(&context->ring_write_count, memory_order_relaxed);
  size_t readCount = atomic_load_explicit(&context->ring_read_count, memory_order_relaxed);
  if (writeCount - readCount >= context->ring_capacity) {
    // The consumer has fallen behind faster than the ring (generously sized for
    // normal scheduling jitter) can absorb. Drop rather than overwrite an entry
    // not yet read.
    context->ring_dropped_count++;
    context->last_ring_slot = SIZE_MAX;
    return;
  }
  size_t slot = writeCount % context->ring_capacity;
  context->ring_buffer[slot] = sample;
  // Publish the entry before the count: a consumer that observes the
  // incremented count via the matching acquire load in
  // hzstd_profiling_drain_ring is guaranteed to see this write too.
  atomic_store_explicit(&context->ring_write_count, writeCount + 1, memory_order_release);
  context->last_ring_slot = slot;
}

// Appends to the session's sample history, allocating a new fixed-size chunk
// whenever the current tail is full. Each chunk, once full, is never touched
// again -- only the small header of the (possibly brand new) tail chunk is ever
// written here, never the contents of older chunks.
static void hzstd_profiling_samples_append(hzstd_profiling_context_t *context, hzstd_profiling_raw_sample_t sample)
{
  if (!context->samples_tail || context->samples_tail->count == HZSTD_PROFILING_SAMPLE_CHUNK_CAPACITY) {
    // Each entry carries a `pcs[HZSTD_MAX_FRAMES]` array of raw
    // instruction-pointer values -- real addresses inside the program's own
    // mapped code, but not pointers we ever want the GC to follow (they're just
    // opaque historical data, read back later in hzstd_profiling_end for symbol
    // resolution). A conservative collector can't tell the difference: if this
    // whole chunk were one ordinary GC_malloc'd block, every one of those ~128
    // values per entry would be scanned as a *candidate* pointer, and since
    // they really do point into mapped memory, the GC would black-list whatever
    // they "point to" -- here, scattered spots across the program's own code
    // segment, over and over, once per sample. That black-listing pressure is
    // what was actually tripping the "Repeated allocation of very large block"
    // warning at high sampling rates (more samples per second = more chunks =
    // more self-inflicted black-listing), not the chunk's size by itself.
    // Splitting the bulk entries off into their own GC_malloc_atomic allocation
    // (never scanned at all) avoids this entirely; only this small header --
    // which has exactly one real pointer, `next` -- needs to stay scanned, so
    // the chain itself remains reachable from context->samples_head.
    hzstd_profiling_sample_chunk_t *chunk = hzstd_heap_allocate(sizeof(hzstd_profiling_sample_chunk_t), NULL);
    chunk->next = NULL;
    chunk->count = 0;
    chunk->entries = hzstd_heap_allocate_unscanned(
        HZSTD_PROFILING_SAMPLE_CHUNK_CAPACITY * sizeof(hzstd_profiling_raw_sample_t), NULL);
    if (context->samples_tail) {
      context->samples_tail->next = chunk;
    }
    else {
      context->samples_head = chunk;
    }
    context->samples_tail = chunk;
  }
  context->samples_tail->entries[context->samples_tail->count++] = sample;
  context->sample_count++;
}

// Moves every ring entry the stackwalker has finished writing since the last
// drain into the sample history above. Only ever safe to call from a thread
// that is not itself parked waiting for a sample (the scheduler thread between
// ticks, or the caller of hzstd_profiling_end once both worker threads have
// already been joined) -- never from inside the signal handler /
// suspended-thread window that hzstd_profiling_ring_push exists to keep
// allocation-free.
static void hzstd_profiling_drain_ring(hzstd_profiling_context_t *context)
{
  size_t writeCount = atomic_load_explicit(&context->ring_write_count, memory_order_acquire);
  size_t readCount = atomic_load_explicit(&context->ring_read_count, memory_order_relaxed);
  while (readCount < writeCount) {
    hzstd_profiling_raw_sample_t sample = context->ring_buffer[readCount % context->ring_capacity];
    hzstd_profiling_samples_append(context, sample);
    readCount++;
  }
  atomic_store_explicit(&context->ring_read_count, readCount, memory_order_relaxed);
}

#ifdef HAZE_PLATFORM_LINUX
// TODO: In the future we should have proper thread management in haze, and this
// should be queried once in the runtime and later only accessed in the thread
// local datastructure.
static hzstd_thread_id_t hzstd_profiling_get_current_thread_id(void)
{
  pid_t tid = gettid();
  assert(sizeof(hzstd_thread_id_t) >= sizeof(tid));
  return (hzstd_thread_id_t)tid;
}

// TODO: In the future we should have proper process management in haze, and
// this should be queried once in the runtime and later only accessed in a
// global datastructure
static hzstd_process_id_t hzstd_profiling_get_current_process_id(void)
{
  pid_t pid = getpid();
  assert(sizeof(hzstd_process_id_t) >= sizeof(pid));
  return (hzstd_process_id_t)pid;
}
#endif

#ifdef HAZE_PLATFORM_LINUX

// ── perf_event_open-based sampling ───────────────────────────────────────────
// (see "R&D/Profiling Backend - perf_event_open Migration.md" for the full
// rationale this replaces)
//
// Every previous design here (tgkill(SIGUSR1) + signal handler + a dedicated
// stackwalker thread woken via semaphore) shares one unavoidable property: it
// runs code *on the profiled thread itself*, hijacked mid-instruction. At high
// sampling rates that reliably corrupts unrelated code we don't own -- POSIX
// only guarantees SA_RESTART restarts a syscall if *zero* bytes were
// transferred before the interrupt, so a signal landing mid multi-byte read()
// (e.g. libxkbcommon/GDK's Wayland keymap exchange) can hand the caller a
// short read with no indication anything unusual happened, and code that
// doesn't defensively loop on short reads (not our bug to fix -- it's not our
// code) breaks. Higher Hz just means more chances to land in that window.
//
// perf_event_open sidesteps this category of bug entirely: the kernel samples
// the profiled thread from interrupt/NMI context on timer overflow and writes
// straight into an mmap'd ring buffer -- no userspace signal is ever delivered
// to the profiled thread, at any rate. Nothing about its in-flight syscalls is
// ever touched. The tradeoff is that unwinding (previously done synchronously
// by the stackwalker thread, using libunwind's *local*, live-process API) has
// to walk a *captured snapshot* of registers + a chunk of stack memory instead
// of the live thread's current state -- by the time this reader thread gets to
// a sample, the profiled thread has likely moved on, and its real stack memory
// at those same addresses no longer reflects what was running at the sampled
// instant. hzstd_perf_access_mem/hzstd_perf_access_reg below exist to serve
// reads from that captured blob instead of dereferencing live memory, while
// still reusing libunwind-ptrace's _UPT_accessors for the parts that only
// ever need to read our *own* stable, non-racy ELF/CFI data (find_proc_info et
// al.) -- those keep working unmodified, since dl_iterate_phdr always
// enumerates the calling process's own modules regardless of which "target"
// UPT thinks it's attached to, and no actual ptrace() call is ever made here
// because access_mem is overridden below.

// Stable, ABI-fixed register indices for PERF_SAMPLE_REGS_USER on x86_64 (see
// arch/x86/include/uapi/asm/perf_regs.h in the kernel source). Hand-written
// rather than included from <linux/perf_regs.h>: that header isn't reliably
// present in every distro's minimal kernel-headers package, and hand-writing
// FFI-adjacent definitions instead of depending on a header that may not exist
// everywhere is this codebase's existing convention (see e.g. hzstd_profiling.h).
enum {
  HZSTD_PERF_REG_X86_64_AX = 0,
  HZSTD_PERF_REG_X86_64_BX = 1,
  HZSTD_PERF_REG_X86_64_CX = 2,
  HZSTD_PERF_REG_X86_64_DX = 3,
  HZSTD_PERF_REG_X86_64_SI = 4,
  HZSTD_PERF_REG_X86_64_DI = 5,
  HZSTD_PERF_REG_X86_64_BP = 6,
  HZSTD_PERF_REG_X86_64_SP = 7,
  HZSTD_PERF_REG_X86_64_IP = 8,
  HZSTD_PERF_REG_X86_64_R8 = 16,
  HZSTD_PERF_REG_X86_64_R9 = 17,
  HZSTD_PERF_REG_X86_64_R10 = 18,
  HZSTD_PERF_REG_X86_64_R11 = 19,
  HZSTD_PERF_REG_X86_64_R12 = 20,
  HZSTD_PERF_REG_X86_64_R13 = 21,
  HZSTD_PERF_REG_X86_64_R14 = 22,
  HZSTD_PERF_REG_X86_64_R15 = 23,
  HZSTD_PERF_REG_X86_64_COUNT_SLOTS = 24, // one past the highest index used above
};

// The general-purpose registers DWARF CFI actually needs to step a frame,
// listed in ascending bit-index order -- that's the order the kernel writes
// matching values in PERF_SAMPLE_REGS_USER's regs[] array (one value per *set*
// bit of sample_regs_user, low bit first), so HZSTD_PERF_REG_ORDER[i] says
// which register the i-th value on the wire belongs to.
static const int HZSTD_PERF_REG_ORDER[] = {
  HZSTD_PERF_REG_X86_64_AX,  HZSTD_PERF_REG_X86_64_BX,  HZSTD_PERF_REG_X86_64_CX,  HZSTD_PERF_REG_X86_64_DX,
  HZSTD_PERF_REG_X86_64_SI,  HZSTD_PERF_REG_X86_64_DI,  HZSTD_PERF_REG_X86_64_BP,  HZSTD_PERF_REG_X86_64_SP,
  HZSTD_PERF_REG_X86_64_IP,  HZSTD_PERF_REG_X86_64_R8,  HZSTD_PERF_REG_X86_64_R9,  HZSTD_PERF_REG_X86_64_R10,
  HZSTD_PERF_REG_X86_64_R11, HZSTD_PERF_REG_X86_64_R12, HZSTD_PERF_REG_X86_64_R13, HZSTD_PERF_REG_X86_64_R14,
  HZSTD_PERF_REG_X86_64_R15,
};
#define HZSTD_PERF_REG_COUNT (sizeof(HZSTD_PERF_REG_ORDER) / sizeof(HZSTD_PERF_REG_ORDER[0]))

static uint64_t hzstd_perf_regs_mask(void)
{
  uint64_t mask = 0;
  for (size_t i = 0; i < HZSTD_PERF_REG_COUNT; i++) {
    mask |= (1ull << HZSTD_PERF_REG_ORDER[i]);
  }
  return mask;
}

// Bytes of the profiled thread's user stack (starting at its RSP at the
// sampled instant) copied into every sample. Deep call stacks beyond this many
// bytes simply can't be unwound past that point -- reported honestly via
// hzstd_profiling_sample_t::truncated (see hzstd_perf_access_mem) rather than
// silently producing a shallower-looking call tree than reality.
//
// This is a ceiling, not a fixed request -- see
// hzstd_profiling_choose_stack_size, which picks the actual per-session value
// (context->perf_stack_size) up to this bound. 65528 rather than perf's own
// smaller 8192 default: a real UI app's call tree routinely stacks several
// architectural layers at once by the time a sample lands deep in it --
// application-level tree recursion, a renderer layer, wgpu-native's (Rust)
// surface/texture acquisition path, the GC allocator, libc -- and a debug
// build with preserved frame pointers and no aggressive inlining spends
// noticeably more stack per frame than an optimized one, so 8192 bytes turned
// out to only fit ~10-20 frames in practice. 65528 is the practical ceiling
// real tools converge on for this same kernel facility (e.g.
// `perf record --call-graph dwarf,65528`). Comfortably larger, but not
// unbounded -- pathologically deep recursion can still exceed it, which is
// exactly what the truncated flag is for.
#define HZSTD_PROFILING_PERF_STACK_SIZE_MAX 65528

// Floor for the adaptive choice below: the exact size that earlier
// measurements (see HZSTD_PROFILING_PERF_STACK_SIZE_MAX's comment) already
// showed still captures *something* real, just shallow (~10-20 frames)
// instead of a full tree. Never go below this even under the tightest
// mlock budget -- a shallow-but-present sample is still far more useful than
// no sample at all (PERF_RECORD_LOST), but going shallower than this was
// never actually measured to still be worthwhile.
#define HZSTD_PROFILING_PERF_STACK_SIZE_MIN 8192

// One parsed PERF_RECORD_SAMPLE's registers/stack, passed to
// hzstd_perf_access_mem/access_reg during one unwind (see
// g_hzstd_perf_current_sample below). `stack` points at a short-lived
// scratch buffer -- the reader thread's while capturing (valid only until
// the next ring read), or postprocessing's own while unwinding (valid only
// until the next capture is read back from raw_samples_file) -- never at a
// persistent allocation; nothing needs one now that captures go straight to
// disk instead of an in-memory queue (see the big comment on
// hzstd_profiling_context_t::raw_samples_file).
typedef struct {
  uint64_t regs[HZSTD_PERF_REG_X86_64_COUNT_SLOTS];
  bool regs_valid; // false if the kernel reported PERF_SAMPLE_REGS_ABI_NONE
  const uint8_t *stack;
  uint64_t stack_base; // address the first byte of `stack` corresponds to (RSP at sample time)
  uint64_t stack_size; // valid bytes in `stack` (dyn_size; may be less than requested)
} hzstd_perf_sample_regs_t;

// Only ever read/written by the single reader thread, strictly one sample at a
// time (never concurrently, never reentrantly) -- see
// hzstd_profiling_unwind_perf_sample.
static __thread hzstd_perf_sample_regs_t *g_hzstd_perf_current_sample = NULL;

// The memory a sample's unwind may read live: the loaded modules' segments
// (sorted [lo, hi) ranges, collected on first use). An address outside this
// sample's captured snapshot is either module memory (CFI tables, code,
// libunwind's own data: stable, safe and correct to read live) or anything
// else: the sampled stack past what was captured (deep native call chains,
// e.g. through the GC or a libc syscall wrapper, easily exceed
// context->perf_stack_size), any task stack, the heap. Samples are unwound
// after the run (see the raw capture file), so all of the latter has moved on
// since the sample; reading it would give frames that never ran together.
// Before tasks, only the profiled thread's own stack was refused, and task
// stacks were read live (review 2026-11-20).
typedef struct {
  uint64_t lo;
  uint64_t hi;
} hzstd_perf_range_t;
static hzstd_perf_range_t *g_hzstd_perf_module_ranges = NULL;
static size_t g_hzstd_perf_module_range_count = 0;
static bool g_hzstd_perf_module_ranges_loaded = false;

// Set by hzstd_perf_access_mem whenever it refuses a read specifically
// because the address was more of the profiled thread's stack than this
// sample captured (see above) -- as opposed to reaching a natural end of
// unwinding (no more CFI info -- e.g. _start) or a crash-recovered address.
// Reset before, and read right after, each single-threaded call to
// hzstd_profiling_unwind_perf_sample; never touched concurrently.
static __thread bool g_hzstd_perf_current_sample_truncated = false;

// Maps a libunwind UNW_X86_64_* register number to where that register lives
// in hzstd_perf_sample_regs_t::regs, or -1 if we don't capture it (there's no
// legitimate reason CFI would need anything outside the general-purpose set
// captured above, on this target).
static int hzstd_perf_unw_reg_to_slot(unw_regnum_t regnum)
{
  switch (regnum) {
  case UNW_X86_64_RAX:
    return HZSTD_PERF_REG_X86_64_AX;
  case UNW_X86_64_RBX:
    return HZSTD_PERF_REG_X86_64_BX;
  case UNW_X86_64_RCX:
    return HZSTD_PERF_REG_X86_64_CX;
  case UNW_X86_64_RDX:
    return HZSTD_PERF_REG_X86_64_DX;
  case UNW_X86_64_RSI:
    return HZSTD_PERF_REG_X86_64_SI;
  case UNW_X86_64_RDI:
    return HZSTD_PERF_REG_X86_64_DI;
  case UNW_X86_64_RBP:
    return HZSTD_PERF_REG_X86_64_BP;
  case UNW_X86_64_RSP:
    return HZSTD_PERF_REG_X86_64_SP;
  case UNW_X86_64_RIP:
    return HZSTD_PERF_REG_X86_64_IP;
  case UNW_X86_64_R8:
    return HZSTD_PERF_REG_X86_64_R8;
  case UNW_X86_64_R9:
    return HZSTD_PERF_REG_X86_64_R9;
  case UNW_X86_64_R10:
    return HZSTD_PERF_REG_X86_64_R10;
  case UNW_X86_64_R11:
    return HZSTD_PERF_REG_X86_64_R11;
  case UNW_X86_64_R12:
    return HZSTD_PERF_REG_X86_64_R12;
  case UNW_X86_64_R13:
    return HZSTD_PERF_REG_X86_64_R13;
  case UNW_X86_64_R14:
    return HZSTD_PERF_REG_X86_64_R14;
  case UNW_X86_64_R15:
    return HZSTD_PERF_REG_X86_64_R15;
  default:
    return -1;
  }
}

// Serves memory reads for the remote unwind cursor. Two cases:
//   - Inside the captured stack snapshot: the profiled thread's real stack at
//     this address may have already changed by the time we get here (it kept
//     running after the sample), so this must come from the snapshot, not
//     live memory.
//   - Inside a loaded module (CFI tables, code, the GOT, ...): stable, and
//     reading it live is both safe and correct -- and is
//     exactly what lets the delegated find_proc_info (see
//     hzstd_profiling_start) work unmodified, since it reads
//     .eh_frame/.eh_frame_hdr bytes through this same callback.
static int hzstd_perf_collect_module_ranges(struct dl_phdr_info *info, size_t size, void *data)
{
  (void)size;
  size_t *capacity = data;
  for (int i = 0; i < info->dlpi_phnum; i++) {
    const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
    if (ph->p_type != PT_LOAD || ph->p_memsz == 0) {
      continue;
    }
    if (g_hzstd_perf_module_range_count == *capacity) {
      size_t grown = *capacity == 0 ? 64 : *capacity * 2;
      hzstd_perf_range_t *ranges = realloc(g_hzstd_perf_module_ranges, grown * sizeof(*ranges));
      if (ranges == NULL) {
        hzstd_panic("Out of memory collecting the loaded modules for profiling");
      }
      g_hzstd_perf_module_ranges = ranges;
      *capacity = grown;
    }
    uint64_t lo = (uint64_t)(info->dlpi_addr + ph->p_vaddr);
    g_hzstd_perf_module_ranges[g_hzstd_perf_module_range_count++] = (hzstd_perf_range_t) { .lo = lo, .hi = lo + (uint64_t)ph->p_memsz };
  }
  return 0;
}

static int hzstd_perf_compare_ranges(const void *a, const void *b)
{
  uint64_t x = ((const hzstd_perf_range_t *)a)->lo;
  uint64_t y = ((const hzstd_perf_range_t *)b)->lo;
  return x < y ? -1 : x > y ? 1 : 0;
}

// Whether the unwinder may read the word at `addr` live: only inside a loaded
// module (see g_hzstd_perf_module_ranges). Called on one thread at a time
// (the unwind after the run, or a test).
bool hzstd_perf_live_read_allowed(uint64_t addr)
{
  if (!g_hzstd_perf_module_ranges_loaded) {
    size_t capacity = 0;
    dl_iterate_phdr(hzstd_perf_collect_module_ranges, &capacity);
    qsort(g_hzstd_perf_module_ranges, g_hzstd_perf_module_range_count, sizeof(hzstd_perf_range_t), hzstd_perf_compare_ranges);
    g_hzstd_perf_module_ranges_loaded = true;
  }
  size_t lo = 0;
  size_t hi = g_hzstd_perf_module_range_count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_hzstd_perf_module_ranges[mid].lo <= addr) {
      lo = mid + 1;
    }
    else {
      hi = mid;
    }
  }
  // lo: the first range starting above addr; the one before may hold it.
  return lo > 0 && addr + sizeof(unw_word_t) <= g_hzstd_perf_module_ranges[lo - 1].hi;
}

static int hzstd_perf_access_mem(unw_addr_space_t as, unw_word_t addr, unw_word_t *valp, int write, void *arg)
{
  (void)as;
  (void)arg;
  if (write) {
    return -UNW_EINVAL; // never used to write back during profiling
  }
  hzstd_perf_sample_regs_t *sample = g_hzstd_perf_current_sample;
  if (sample && addr >= sample->stack_base && addr + sizeof(*valp) <= sample->stack_base + sample->stack_size) {
    memcpy(valp, sample->stack + (addr - sample->stack_base), sizeof(*valp));
    return 0;
  }
  if (addr == 0) {
    return -UNW_EINVAL;
  }
  if (!hzstd_perf_live_read_allowed(addr)) {
    // Not module memory: stack past what this sample captured, or memory
    // that has changed since (see g_hzstd_perf_module_ranges). Reporting it
    // as unavailable truncates this sample's walk at this frame, the same
    // graceful truncation as running past the edge of a fully-captured
    // stack -- but unlike that natural-end case, this one specifically
    // means "there were real frames above this that we don't have," so flag
    // it as such.
    g_hzstd_perf_current_sample_truncated = true;
    return -UNW_EINVAL;
  }
  // memcpy: the unwinder computes the address, which need not be aligned.
  memcpy(valp, (const void *)(uintptr_t)addr, sizeof(*valp));
  return 0;
}

static int hzstd_perf_access_reg(unw_addr_space_t as, unw_regnum_t regnum, unw_word_t *valp, int write, void *arg)
{
  (void)as;
  (void)arg;
  if (write) {
    return -UNW_EINVAL;
  }
  hzstd_perf_sample_regs_t *sample = g_hzstd_perf_current_sample;
  int slot = hzstd_perf_unw_reg_to_slot(regnum);
  if (!sample || !sample->regs_valid || slot < 0) {
    return -UNW_EBADREG;
  }
  *valp = sample->regs[slot];
  return 0;
}

// hzstd_perf_access_mem's module check (see g_hzstd_perf_module_ranges)
// refuses every address outside the snapshot that is not module memory, so a
// bogus address the unwinder computes from incomplete or wrong CFI data
// (hand-written asm, PLT stubs, an unusual module) is no longer read. Reads
// that fault anyway (a module unmapped since the run) still must not take
// down the thread doing the unwind. Exactly like hzstd_profiling_safe_get_proc_name_by_ip
// below (same justification, different call), a single bad address here must
// not be allowed to take down the whole reader thread -- this treats a crash
// during one sample's unwind the same as reaching the natural end of the
// stack, and just keeps whatever frames were already collected.
static sigjmp_buf g_hzstd_perf_unwind_recovery;

// Only true while hzstd_profiling_unwind_perf_sample is actually inside its
// unw_step loop for *this* thread -- lets the process-wide handler installed
// once below (see hzstd_profiling_start) tell "a crash happened during our
// own unwind" apart from "a real, unrelated crash happened somewhere else in
// the program while profiling happens to be running". Thread-local because
// only the reader thread ever sets it, but a signal can in principle land on
// any thread.
static __thread bool g_hzstd_perf_unwinding_active = false;

// The action that was installed before ours -- queried once, in
// hzstd_profiling_start, before installing our own. Signal disposition is
// process-wide (there's no such thing as a per-thread handler), and by the
// time that query runs, every thread in this runtime has already called
// hzstd_setup_panic_handler(), so this is normally hzstd_panic_handler
// itself: chaining to it here is what keeps a genuine, unrelated crash on
// any thread reported exactly as it would be without profiling running at
// all, instead of being swallowed by this handler.
static struct sigaction g_hzstd_perf_prev_segv_action;
static struct sigaction g_hzstd_perf_prev_bus_action;

static void hzstd_perf_unwind_crash_handler(int sig, siginfo_t *info, void *ucontext)
{
  if (g_hzstd_perf_unwinding_active) {
    siglongjmp(g_hzstd_perf_unwind_recovery, 1);
  }

  // Not our crash -- chain to whatever was previously installed, the
  // standard technique for a signal handler that doesn't own every possible
  // cause of the signal it's registered for.
  struct sigaction *prev = (sig == SIGBUS) ? &g_hzstd_perf_prev_bus_action : &g_hzstd_perf_prev_segv_action;
  if (prev->sa_flags & SA_SIGINFO) {
    if (prev->sa_sigaction) {
      prev->sa_sigaction(sig, info, ucontext);
    }
  }
  else if (prev->sa_handler == SIG_DFL) {
    // No custom handler was installed before ours (shouldn't normally happen
    // here, since hzstd_setup_panic_handler always runs first, but this is
    // the correct fallback if it somehow wasn't): restore default disposition
    // and re-raise so the OS's own default action (core dump + terminate)
    // still happens, rather than silently dropping the signal.
    signal(sig, SIG_DFL);
    raise(sig);
  }
  else if (prev->sa_handler != SIG_IGN && prev->sa_handler != NULL) {
    prev->sa_handler(sig);
  }
}

// Walks one captured sample into `out` (innermost frame first), the same
// shape the old signal-based stackwalker thread used to produce. Assumes
// context->perf_addr_space/perf_upt are already set up (see
// hzstd_profiling_start).
static void hzstd_profiling_unwind_perf_sample(hzstd_profiling_context_t *context,
                                               hzstd_perf_sample_regs_t *sample,
                                               hzstd_profiling_raw_sample_t *out)
{
  *out = (hzstd_profiling_raw_sample_t) { 0 };
  if (!sample->regs_valid) {
    return;
  }

  // SIGSEGV/SIGBUS are installed once for the whole session (see
  // hzstd_profiling_start) rather than around every single sample --
  // sigaction() is a real syscall, and doing it 4 times per sample (install
  // x2, restore x2) at tens of thousands of samples/sec was measurable,
  // avoidable overhead. g_hzstd_perf_unwinding_active is what lets the
  // shared, always-installed handler know whether *this* particular crash
  // happened during our own unwind (siglongjmp) or is a real, unrelated
  // crash elsewhere in the program (chain to whatever was installed before).
  g_hzstd_perf_current_sample_truncated = false;
  bool crashed = false;

  if (sigsetjmp(g_hzstd_perf_unwind_recovery, 1) == 0) {
    g_hzstd_perf_current_sample = sample;
    g_hzstd_perf_unwinding_active = true;

    unw_cursor_t cursor;
    if (_Ux86_64_init_remote(&cursor, context->perf_addr_space, context->perf_upt) == 0) {
      do {
        unw_word_t pc;
        if (_Ux86_64_get_reg(&cursor, UNW_REG_IP, &pc) < 0) {
          break;
        }
        if (out->depth < HZSTD_MAX_FRAMES) {
          out->pcs[out->depth++] = (void *)pc;
        }
        // unw_step reads CFI bytes and stack memory through
        // hzstd_perf_access_mem above -- stack reads only ever reach as far
        // as this sample's captured snapshot; once a step needs a stack
        // address outside it (deeper than what was actually captured this
        // sample -- see context->perf_stack_size), access_mem returns an error, sets
        // g_hzstd_perf_current_sample_truncated, and unw_step stops -- same
        // as hitting the end of the stack, except we know there was real,
        // uncaptured stack above this point (see hzstd_perf_access_mem).
      } while (_Ux86_64_step(&cursor) > 0);
    }
  }
  else {
    // Landed here via siglongjmp -- some address the unwinder computed
    // (almost always outside the stack: bad/missing CFI data for some
    // module) was entirely unmapped. Whatever depth we'd reached is real and
    // kept, but definitely doesn't reach a natural end, so this counts as
    // truncated too.
    crashed = true;
  }
  // Note the deliberate order here: g_hzstd_perf_current_sample_truncated is
  // read *after* the sigsetjmp block above, not before -- it may have been
  // set from inside that block.
  out->truncated = crashed || g_hzstd_perf_current_sample_truncated;

  g_hzstd_perf_current_sample = NULL;
  g_hzstd_perf_unwinding_active = false;
}

// Copies `len` bytes out of the ring buffer's data area starting at `*cursor`
// (a monotonically increasing logical offset, not yet reduced mod data_size),
// handling the wraparound a record can straddle. Advances `*cursor` by `len`.
static void
hzstd_profiling_perf_ring_read(const uint8_t *data, size_t data_size, uint64_t *cursor, void *dst, size_t len)
{
  size_t offset = (size_t)(*cursor % data_size);
  size_t first = data_size - offset;
  if (first >= len) {
    memcpy(dst, data + offset, len);
  }
  else {
    memcpy(dst, data + offset, first);
    memcpy((uint8_t *)dst + first, data, len - first);
  }
  *cursor += len;
}

// Writes one captured-but-not-yet-unwound sample straight to
// context->raw_samples_file: timeNs(u64), lost_before(u64), regs_valid(u8),
// regs[HZSTD_PERF_REG_X86_64_COUNT_SLOTS](u64 each), stack_base(u64),
// stack_size(u64), then stack_size raw stack bytes. This -- not an in-memory
// queue -- is what decouples the reader thread from unwinding cost: a
// previous version of this code queued captures in RAM for a separate
// "unwind worker" thread to drain, on the theory that a short-lived backlog
// is harmless as long as it doesn't grow without bound. In practice, under a
// heavy enough sampling load, per-sample unwind cost (confirmed: can run
// well over 100us, occasionally into the hundreds of milliseconds for a
// single sample -- see the timing this file already tracks) can fall behind
// the kernel's actual capture rate indefinitely, and that queue then grows
// completely unbounded (observed: multiple GB of RSS within seconds under a
// heavy synthetic load) -- the exact same failure this whole raw_samples_file
// mechanism already exists to prevent for post-unwind data. Writing the raw
// capture straight to disk immediately, with zero unwinding on this thread,
// removes the possibility of that backlog entirely: this is a cheap, fixed-
// cost-per-sample copy no matter how expensive unwinding turns out to be,
// exactly matching perf record's own reader (raw bytes to perf.data; all
// DWARF/symbol work happens later, via perf script) -- see
// hzstd_profiling_end, which now does the actual unwinding once sampling has
// fully stopped.
// Returns false if any part of the write failed (almost always ENOSPC --
// disk full -- since every other error mode here would mean something far
// more seriously wrong). The caller (hzstd_profiling_drain_perf_ring) stops
// capturing further samples for the rest of the session once this happens:
// disk is a far larger, more elastic resource than RAM, but it's still
// finite, and silently ignoring a failed write here would leave a
// truncated, unrecoverably corrupt record in the middle of the file --
// confirmed by reproducing exactly that under an extreme synthetic load
// (a panic reading it back in hzstd_profiling_end, well after the session
// that actually caused it had already ended).
static bool
hzstd_profiling_write_raw_capture(FILE *f, uint64_t timeNs, uint64_t lost_before, const hzstd_perf_sample_regs_t *regs)
{
  fwrite(&timeNs, sizeof(timeNs), 1, f);
  fwrite(&lost_before, sizeof(lost_before), 1, f);
  uint8_t regsValidByte = regs->regs_valid ? 1 : 0;
  fwrite(&regsValidByte, sizeof(regsValidByte), 1, f);
  fwrite(regs->regs, sizeof(regs->regs), 1, f);
  fwrite(&regs->stack_base, sizeof(regs->stack_base), 1, f);
  fwrite(&regs->stack_size, sizeof(regs->stack_size), 1, f);
  if (regs->stack_size > 0) {
    fwrite(regs->stack, 1, (size_t)regs->stack_size, f);
  }
  return ferror(f) == 0;
}

// Reads one record written by hzstd_profiling_write_raw_capture back out.
// `stackBuf` is a caller-owned scratch buffer of at least
// context->perf_stack_size bytes (itself bounded by
// HZSTD_PROFILING_PERF_STACK_SIZE_MAX) -- `out->stack` is pointed at it
// rather than a fresh allocation, the same "short-lived scratch, valid only
// until the next read" contract hzstd_profiling_drain_perf_ring's own
// stack_scratch already has, since postprocessing (the only caller) is
// single-threaded and processes exactly one capture at a time. Returns false
// at a clean EOF; panics on a short read partway through a record (this
// process is the only writer, and the writer thread is long joined by the
// time this is ever called -- see hzstd_profiling_end).
static bool hzstd_profiling_read_raw_capture(FILE *f,
                                             uint64_t *timeNs,
                                             uint64_t *lost_before,
                                             hzstd_perf_sample_regs_t *out,
                                             uint8_t *stackBuf)
{
  *out = (hzstd_perf_sample_regs_t) { 0 };
  if (fread(timeNs, sizeof(*timeNs), 1, f) != 1) {
    return false;
  }
  uint8_t regsValidByte = 0;
  if (fread(lost_before, sizeof(*lost_before), 1, f) != 1 || fread(&regsValidByte, sizeof(regsValidByte), 1, f) != 1
      || fread(out->regs, sizeof(out->regs), 1, f) != 1 || fread(&out->stack_base, sizeof(out->stack_base), 1, f) != 1
      || fread(&out->stack_size, sizeof(out->stack_size), 1, f) != 1) {
    hzstd_panic("Corrupt profiling raw-capture file (truncated header)");
  }
  out->regs_valid = regsValidByte != 0;
  if (out->stack_size > 0) {
    if (fread(stackBuf, 1, (size_t)out->stack_size, f) != (size_t)out->stack_size) {
      hzstd_panic("Corrupt profiling raw-capture file (truncated stack)");
    }
    out->stack = stackBuf;
  }
  return true;
}

// Writes one unwound sample to context->raw_samples_file as a compact,
// variable-length record -- only `depth` PCs, not the fixed
// HZSTD_MAX_FRAMES-sized array `hzstd_profiling_raw_sample_t` holds in
// memory -- so this is both smaller on disk and, more importantly, doesn't
// need to stay resident in RAM once written. Layout: depth(u16),
// pcs[depth](u64 each), timestamp(f64), sampling_duration(f64),
// truncated(u8), lost_before(u64). Only ever called from the single unwind
// worker thread, so the file's current position is never contended.
static void hzstd_profiling_write_raw_sample(FILE *f, const hzstd_profiling_raw_sample_t *sample)
{
  fwrite(&sample->depth, sizeof(sample->depth), 1, f);
  for (uint16_t i = 0; i < sample->depth; i++) {
    uint64_t pc = (uint64_t)(uintptr_t)sample->pcs[i];
    fwrite(&pc, sizeof(pc), 1, f);
  }
  fwrite(&sample->timestamp, sizeof(sample->timestamp), 1, f);
  fwrite(&sample->sampling_duration, sizeof(sample->sampling_duration), 1, f);
  uint8_t truncatedByte = sample->truncated ? 1 : 0;
  fwrite(&truncatedByte, sizeof(truncatedByte), 1, f);
  fwrite(&sample->lost_before, sizeof(sample->lost_before), 1, f);
}

// Reads one record written by hzstd_profiling_write_raw_sample back out,
// advancing the file's read position. Returns false at a clean EOF (no more
// samples); panics on a short read partway through a record, since that only
// happens if the file itself is corrupt (this process is the only writer,
// and by the time this is ever called for reading, the unwind worker thread
// that did the writing has already been joined -- see hzstd_profiling_end).
static bool hzstd_profiling_read_raw_sample(FILE *f, hzstd_profiling_raw_sample_t *out)
{
  *out = (hzstd_profiling_raw_sample_t) { 0 };
  if (fread(&out->depth, sizeof(out->depth), 1, f) != 1) {
    return false;
  }
  for (uint16_t i = 0; i < out->depth; i++) {
    uint64_t pc = 0;
    if (fread(&pc, sizeof(pc), 1, f) != 1) {
      hzstd_panic("Corrupt profiling raw-sample file (truncated pc)");
    }
    if (i < HZSTD_MAX_FRAMES) {
      out->pcs[i] = (void *)(uintptr_t)pc;
    }
  }
  if (fread(&out->timestamp, sizeof(out->timestamp), 1, f) != 1
      || fread(&out->sampling_duration, sizeof(out->sampling_duration), 1, f) != 1) {
    hzstd_panic("Corrupt profiling raw-sample file (truncated timing)");
  }
  uint8_t truncatedByte = 0;
  if (fread(&truncatedByte, sizeof(truncatedByte), 1, f) != 1
      || fread(&out->lost_before, sizeof(out->lost_before), 1, f) != 1) {
    hzstd_panic("Corrupt profiling raw-sample file (truncated flags)");
  }
  out->truncated = truncatedByte != 0;
  return true;
}

// Drains every PERF_RECORD_SAMPLE (and skips any other record type, e.g.
// PERF_RECORD_LOST) the kernel has written since the last drain. Deliberately
// does *no* unwinding here -- see the big comment on
// hzstd_profiling_context_t::raw_samples_file -- just a cheap copy of the raw
// registers/stack straight to disk.
static void hzstd_profiling_drain_perf_ring(hzstd_profiling_context_t *context, uint8_t *stack_scratch)
{
  struct perf_event_mmap_page *meta = context->perf_mmap_base;
  size_t page_size = (size_t)sysconf(_SC_PAGESIZE);
  uint8_t *data = (uint8_t *)context->perf_mmap_base + (meta->data_offset ? meta->data_offset : page_size);
  size_t data_size = meta->data_size ? (size_t)meta->data_size : (context->perf_mmap_len - page_size);

  // The kernel documents that data_head must be read with an acquire-style
  // barrier before touching any of the data it describes; the matching
  // release store to data_tail below is how we tell it how much of the ring
  // we've finished consuming.
  uint64_t head = atomic_load_explicit((_Atomic uint64_t *)&meta->data_head, memory_order_acquire);
  uint64_t tail = meta->data_tail;

  context->perf_drain_call_count++;
  uint64_t samplesThisDrain = 0;

  while (tail < head) {
    struct perf_event_header header;
    uint64_t recordStart = tail;
    hzstd_profiling_perf_ring_read(data, data_size, &tail, &header, sizeof(header));

    if (header.type == PERF_RECORD_SAMPLE) {
      uint64_t timeNs = 0;
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &timeNs, sizeof(timeNs));

      hzstd_perf_sample_regs_t sample = { 0 };
      uint64_t abi = 0;
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &abi, sizeof(abi));
      uint64_t rawRegs[HZSTD_PERF_REG_COUNT];
      hzstd_profiling_perf_ring_read(data, data_size, &tail, rawRegs, sizeof(rawRegs));
      if (abi != PERF_SAMPLE_REGS_ABI_NONE) {
        for (size_t i = 0; i < HZSTD_PERF_REG_COUNT; i++) {
          sample.regs[HZSTD_PERF_REG_ORDER[i]] = rawRegs[i];
        }
        sample.regs_valid = true;
      }

      uint64_t stackSize = 0;
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &stackSize, sizeof(stackSize));
      if (stackSize > 0) {
        hzstd_profiling_perf_ring_read(data, data_size, &tail, stack_scratch, (size_t)stackSize);
        uint64_t dynSize = 0;
        hzstd_profiling_perf_ring_read(data, data_size, &tail, &dynSize, sizeof(dynSize));
        sample.stack = stack_scratch;
        // The stack snapshot always starts at RSP as of the sampled instant,
        // regardless of how much of it the kernel actually managed to copy.
        sample.stack_base = sample.regs_valid ? sample.regs[HZSTD_PERF_REG_X86_64_SP] : 0;
        sample.stack_size = dynSize;
      }

      // No unwinding here, and no allocation either -- see the big comment on
      // hzstd_profiling_context_t::raw_samples_file. `sample.stack` still
      // points at stack_scratch, which is only valid until the next ring
      // read, but that's fine: hzstd_profiling_write_raw_capture copies it
      // straight into the file's write buffer synchronously, before this
      // function ever touches stack_scratch again.
      //
      // This sample survived, so it's the one that gets to report whatever
      // loss happened right before it -- see hzstd_profiling_raw_sample_t
      // ::lost_before and profiling.hz's buildCpuProfile, which uses this to
      // show an honest "(samples lost)" gap instead of attributing that time
      // to whichever real function happens to be sampled next.
      uint64_t lostBefore = context->perf_pending_lost;
      context->perf_pending_lost = 0;
      // Once a write has failed (almost certainly the disk filling up --
      // see hzstd_profiling_write_raw_capture), stop attempting further
      // ones for the rest of the session: retrying every sample against a
      // full disk is pure wasted work, and the file is still perfectly
      // readable up to this point, so there's no reason to risk corrupting
      // it further.
      if (!context->raw_samples_write_failed) {
        bool ok = hzstd_profiling_write_raw_capture(context->raw_samples_file, timeNs, lostBefore, &sample);
        if (ok) {
          // Bumped here, at capture time, not once this sample is
          // eventually unwound -- every capture written here is guaranteed
          // to survive to postprocessing now (it's already durably on
          // disk), so this accurately reflects real kernel-delivered
          // throughput instead of lagging behind however fast unwinding
          // happens to keep up.
          context->sample_count++;
        }
        else {
          context->raw_samples_write_failed = true;
          context->raw_samples_dropped_count++;
        }
      }
      else {
        context->raw_samples_dropped_count++;
      }
      samplesThisDrain++;
    }
    else if (header.type == PERF_RECORD_LOST) {
      uint64_t id = 0, lost = 0;
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &id, sizeof(id));
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &lost, sizeof(lost));
      context->perf_lost_count += lost;
      context->perf_pending_lost += lost;
    }
    else if (header.type == PERF_RECORD_THROTTLE) {
      context->perf_throttle_count++;
    }
    else if (header.type == PERF_RECORD_SWITCH) {
      // The body is only the sample_id: PERF_SAMPLE_TIME.
      uint64_t timeNs = 0;
      hzstd_profiling_perf_ring_read(data, data_size, &tail, &timeNs, sizeof(timeNs));
      if (context->os_switch_count == context->os_switch_capacity) {
        size_t capacity = context->os_switch_capacity ? context->os_switch_capacity * 2 : 1024;
        hzstd_profiling_os_switch_t *grown
            = realloc(context->os_switches, capacity * sizeof(hzstd_profiling_os_switch_t));
        if (grown == NULL) {
          hzstd_trap_ccstr("Out of memory recording the profiled thread's context switches");
        }
        context->os_switches = grown;
        context->os_switch_capacity = capacity;
      }
      context->os_switches[context->os_switch_count++] = (hzstd_profiling_os_switch_t) {
        .time_ns = timeNs,
        .out = (header.misc & PERF_RECORD_MISC_SWITCH_OUT) != 0,
        .preempted = (header.misc & PERF_RECORD_MISC_SWITCH_OUT_PREEMPT) != 0,
      };
    }
    else if (header.type == PERF_RECORD_UNTHROTTLE) {
      context->perf_unthrottle_count++;
    }

    // Any other record type has already been consumed via the header read
    // above; just skip its body by resuming from where this record ends.
    tail = recordStart + header.size;
  }

  if (samplesThisDrain > context->perf_max_samples_per_drain) {
    context->perf_max_samples_per_drain = samplesThisDrain;
  }

  atomic_store_explicit((_Atomic uint64_t *)&meta->data_tail, tail, memory_order_release);
}

void *hzstd_profiling_reader_thread(void *_context)
{
  hzstd_profiling_context_t *context = _context;
  hzstd_setup_panic_handler();

  uint8_t *stackScratch = malloc(context->perf_stack_size);
  if (!stackScratch) {
    hzstd_panic("Failed to allocate profiling stack-snapshot scratch buffer");
  }

  struct pollfd pfd = { .fd = context->perf_fd, .events = POLLIN };
  while (!atomic_load(&context->stop_reader)) {
    // The timeout here is only meant as a safety net (in case a wakeup is
    // ever missed for some reason) -- wakeup_events=1 on the perf event
    // should mean poll() ordinarily returns promptly after every single
    // sample. perf_poll_event_count/perf_poll_timeout_count (reported at the
    // end of the session) confirm whether that's actually happening: if
    // most returns are timeouts rather than events, wakeup_events isn't
    // triggering promptly on this system, and draining is really only
    // happening on this timeout's cadence regardless of how many samples
    // piled up in between.
    int pollResult = poll(&pfd, 1, 100);
    if (pollResult > 0) {
      context->perf_poll_event_count++;
    }
    else if (pollResult == 0) {
      context->perf_poll_timeout_count++;
    }
    hzstd_profiling_drain_perf_ring(context, stackScratch);
  }
  // Pick up whatever was recorded right up to (and possibly slightly after)
  // PERF_EVENT_IOC_DISABLE in hzstd_profiling_end.
  hzstd_profiling_drain_perf_ring(context, stackScratch);

  free(stackScratch);
  return NULL;
}

#elif defined(HAZE_PLATFORM_WIN32)

// On Windows there is no per-thread signal to hijack like SIGUSR1, so the
// stackwalker thread does not get its own context: the scheduler thread
// captures it directly (see hzstd_profiling_invoke_sampling below) and the
// stackwalker just walks whatever CONTEXT is currently sitting in
// context->unwind_context once woken up.
static DWORD WINAPI hzstd_profiling_stackwalker_thread(LPVOID _context)
{
  hzstd_profiling_context_t *context = _context;
  hzstd_setup_panic_handler();
  // This thread exists only for the profiler: nothing it allocates is the
  // program's, so none of it is recorded (the allocation hook is
  // process-wide, the suppression is per thread).
  (void)hzstd_temporarily_disable_memory_instrumentation();

  HANDLE hProcess = GetCurrentProcess();

  while (!atomic_load(&context->stop_stackwalker)) {
    hzstd_wait_for_semaphore(context->stackwalker_trigger_semaphore);
    if (atomic_load(&context->stop_stackwalker)) {
      hzstd_trigger_semaphore(context->stackwalker_done_semaphore);
      break;
    }

    CONTEXT ctx;
    memcpy(&ctx, &context->unwind_context, sizeof(CONTEXT));

    STACKFRAME64 sf;
    memset(&sf, 0, sizeof(sf));
#ifdef _M_X64
    sf.AddrPC.Offset = ctx.Rip;
    sf.AddrPC.Mode = AddrModeFlat;
    sf.AddrFrame.Offset = ctx.Rbp;
    sf.AddrFrame.Mode = AddrModeFlat;
    sf.AddrStack.Offset = ctx.Rsp;
    sf.AddrStack.Mode = AddrModeFlat;
    DWORD machineType = IMAGE_FILE_MACHINE_AMD64;
#elif defined(_M_IX86)
#error Only 64-bit is supported
#endif

    hzstd_profiling_raw_sample_t sample = { 0 };
    sample.timestamp = context->sample_started_at - context->timelineRef;
    sample.cpu_ticks = context->sample_cpu_ticks;

    while (StackWalk64(machineType,
                       hProcess,
                       context->profiled_thread_handle,
                       &sf,
                       &ctx,
                       NULL,
                       SymFunctionTableAccess64,
                       SymGetModuleBase64,
                       NULL)) {
      if (sf.AddrPC.Offset == 0) {
        break;
      }
      if (sample.depth < HZSTD_MAX_FRAMES) {
        sample.pcs[sample.depth++] = (void *)sf.AddrPC.Offset;
      }
      else {
        break;
      }
      // StackWalk64/dbghelp can lazily load module symbol info on a
      // not-yet-seen module, which takes process-wide locks of its own. If the
      // profiled thread happens to be suspended while holding one of those,
      // this call blocks until it's released. invoke_sampling's bounded wait
      // (HZSTD_PROFILING_SAMPLE_TIMEOUT_NS) is what keeps that from wedging the
      // process: it resumes the profiled thread instead of waiting here
      // forever.
    }

    // Hand the finished sample to the ring buffer (no allocation) before
    // signaling done, so by the time the scheduler thread wakes up from the
    // done semaphore it can safely read context->last_ring_slot to patch the
    // sampling duration onto the sample we just added.
    hzstd_profiling_ring_push(context, sample);

    hzstd_trigger_semaphore(context->stackwalker_done_semaphore);
    // This thread is the only one that ever knows for certain a round is truly
    // finished -- the waiter in invoke_sampling may have already given up on it
    // via the timeout there. Clearing this here (and only here, always *after*
    // the done-trigger above) is what lets profiling self-recover once whatever
    // this round was stuck on resolves, instead of permanently wedging after
    // the first slow sample. See invoke_sampling for the matching half of this.
    atomic_store(&context->sample_in_progress, 0);
  }

  return 0;
}

// Suspends the profiled thread, captures its CONTEXT, hands it off to the
// stackwalker thread, then resumes once the stackwalker is done. Windows
// threads can't be interrupted with an arbitrary user signal the way Linux's
// old SIGUSR1-based trigger did (see the perf_event_open section in this
// file for why Linux moved off that approach entirely), so this suspends the
// thread from the outside instead.
static void hzstd_profiling_invoke_sampling(hzstd_profiling_context_t *context)
{
  int expected = 0;
  if (!atomic_compare_exchange_strong(&context->sample_in_progress, &expected, 1)) {
    // A sample is already ongoing -- either a normal overlap, or the previous
    // round's wait below timed out and the stackwalker is still working through
    // it. Either way, ignore this tick; the stackwalker thread clears
    // sample_in_progress once the in-flight round actually finishes.
    return;
  }

  // Discard any leftover "done" signal from a previous round whose wait below
  // timed out, before arming this round's wait. Without this, a stale signal
  // from that abandoned round could be mistaken for this round's completion the
  // moment we trigger the stackwalker below.
  while (hzstd_wait_for_semaphore_timed(context->stackwalker_done_semaphore, 0)) { }

  if (SuspendThread(context->profiled_thread_handle) == (DWORD)-1) {
    // No round actually started (the stackwalker was never triggered), so it's
    // safe -- and necessary -- to release the gate ourselves here, unlike the
    // timeout path below.
    atomic_store(&context->sample_in_progress, 0);
    return;
  }

  // Taken as close to the suspension point as possible.
  double startedAt = hzstd_time_now();
  context->sample_started_at = startedAt;
  ULONG64 cycles = 0;
  context->sample_cpu_ticks = QueryThreadCycleTime(context->profiled_thread_handle, &cycles) ? cycles : 0;

  context->unwind_context.ContextFlags = CONTEXT_FULL;
  if (!GetThreadContext(context->profiled_thread_handle, &context->unwind_context)) {
    ResumeThread(context->profiled_thread_handle);
    atomic_store(&context->sample_in_progress, 0);
    return;
  }

  // Hand off to stackwalker.
  hzstd_trigger_semaphore(context->stackwalker_trigger_semaphore);

  // Wait for the worker to finish building the stacktrace -- but only up to a
  // bound. The stackwalker can rarely block for a while on a process-wide lock
  // it doesn't control (see the comment in hzstd_profiling_stackwalker_thread).
  // Since the profiled thread is fully suspended (not just running a signal
  // handler, as on Linux) until we call ResumeThread below, waiting unboundedly
  // here would deadlock the whole process if it's the one holding that lock.
  // Bounding the wait breaks that cycle: on timeout we resume it anyway, which
  // lets it release whatever lock it might be holding and in turn unblocks the
  // stackwalker. sample_in_progress is deliberately left set in that case; see
  // hzstd_profiling_stackwalker_thread for why it alone clears it.
  bool finished
      = hzstd_wait_for_semaphore_timed(context->stackwalker_done_semaphore, HZSTD_PROFILING_SAMPLE_TIMEOUT_NS);

  ResumeThread(context->profiled_thread_handle);

  if (finished) {
    double samplingDuration = hzstd_time_now() - startedAt;
    if (context->last_ring_slot != SIZE_MAX) {
      context->ring_buffer[context->last_ring_slot].sampling_duration = samplingDuration;
    }
  }
}

static DWORD WINAPI hzstd_profiling_scheduler_thread(LPVOID _context)
{
  hzstd_profiling_context_t *context = _context;
  hzstd_setup_panic_handler();
  // As in the stackwalker: the sample chunks this thread allocates while
  // draining the ring are the profiler's own, never one of the program's
  // allocations.
  (void)hzstd_temporarily_disable_memory_instrumentation();
  // One high-resolution timer for the whole session: a plain waitable timer
  // waits in the clock's 15.6 ms steps, which caps the rate near 64 Hz.
  HANDLE timer = CreateWaitableTimerExW(NULL, NULL, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
  if (timer == NULL) {
    hzstd_panic("Could not create the sampling profiler's timer");
  }
  while (!atomic_load(&context->stop_scheduler)) {
    uint64_t interval_ns = 1000000000ull / context->sampling_rate_hz;
    LARGE_INTEGER due;
    due.QuadPart = -(int64_t)(interval_ns / 100);
    SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE);
    WaitForSingleObject(timer, INFINITE);
    hzstd_profiling_invoke_sampling(context);
    // This thread is never suspended for sampling, so growing `samples` here is
    // always safe.
    hzstd_profiling_drain_ring(context);
  }
  CloseHandle(timer);
  hzstd_profiling_drain_ring(context);
  return 0;
}

#endif

static hzstd_profiling_context_t *g_profiling_context = NULL;

#ifdef HAZE_PLATFORM_LINUX
// There's no meaningful "requested rate" to expose to callers on Linux: the
// kernel's own kernel.perf_cpu_time_max_percent throttle (see
// hzstd_profiling_end's achieved-rate comment) already decides the real rate
// dynamically based on actual per-sample cost, continuously, far better than
// any fixed number we could pick or ask the caller to guess. So instead of a
// user-facing knob, this asks the kernel what ITS OWN ceiling is
// (perf_event_max_sample_rate) and requests exactly that -- never more than
// the system itself considers sane, while still leaning entirely on the
// separate CPU-time throttle to do the actual, adaptive limiting.
#define HZSTD_PROFILING_FALLBACK_RATE_HZ 100000

static int hzstd_profiling_query_max_sample_rate(void)
{
  FILE *f = fopen("/proc/sys/kernel/perf_event_max_sample_rate", "r");
  if (!f) {
    return HZSTD_PROFILING_FALLBACK_RATE_HZ;
  }
  int rate = 0;
  int scanned = fscanf(f, "%d", &rate);
  fclose(f);
  return (scanned == 1 && rate > 0) ? rate : HZSTD_PROFILING_FALLBACK_RATE_HZ;
}

// The mmap sizing loop further down (see its own big comment) wants roughly a
// quarter-second cushion of *samples* in the ring before the reader thread
// has to drain it, so ordinary scheduling jitter doesn't turn into
// PERF_RECORD_LOST. But that loop can only ever get as much locked ring
// memory as this process's own RLIMIT_MEMLOCK allows, and unlike
// kernel.perf_event_mlock_kb (a system-wide sysctl), raising RLIMIT_MEMLOCK's
// *hard* limit needs CAP_SYS_RESOURCE (same privilege tier as root) -- not
// something a profiler should ever ask for or assume it has. So rather than
// always requesting HZSTD_PROFILING_PERF_STACK_SIZE_MAX bytes of stack per
// sample and hoping the ring still ends up with a usable cushion after
// whatever mlock-driven backoff that forces, this picks the per-sample stack
// size *first*, sized to fit the actual quarter-second cushion inside
// whatever budget this process genuinely has -- trading captured call-stack
// depth for headroom against total sample loss, which is the trade real
// profiling data benefits from (a shallower-than-ideal sample beats no
// sample at all). On a box with a generous RLIMIT_MEMLOCK this still
// converges on the full MAX; on a tightly constrained one (a container, a
// dev sandbox, ...) it automatically asks for less depth instead of quietly
// ending up with a ring too thin to survive ordinary scheduling jitter.
static size_t hzstd_profiling_choose_stack_size(int effectiveRateHz)
{
  struct rlimit memlockLimit;
  if (getrlimit(RLIMIT_MEMLOCK, &memlockLimit) != 0) {
    return HZSTD_PROFILING_PERF_STACK_SIZE_MAX;
  }

  // Raising the *soft* limit up to the already-granted hard limit needs no
  // special privilege -- any process may always do this for itself (only
  // raising the hard limit itself is privileged). Some environments default
  // the soft limit conservatively low while leaving real headroom in the
  // hard limit; this claims it if it's there. Best-effort: on failure, sizing
  // below just proceeds with whatever the original soft limit already was.
  if (memlockLimit.rlim_cur != RLIM_INFINITY
      && (memlockLimit.rlim_max == RLIM_INFINITY || memlockLimit.rlim_max > memlockLimit.rlim_cur)) {
    struct rlimit raised = { .rlim_cur = memlockLimit.rlim_max, .rlim_max = memlockLimit.rlim_max };
    if (setrlimit(RLIMIT_MEMLOCK, &raised) == 0) {
      memlockLimit = raised;
    }
  }

  if (memlockLimit.rlim_cur == RLIM_INFINITY) {
    return HZSTD_PROFILING_PERF_STACK_SIZE_MAX;
  }

  size_t pageSize = (size_t)sysconf(_SC_PAGESIZE);
  // One page always goes to the mmap's metadata header, never sample data --
  // matches the "(1 + dataPages) * pageSize" shape of the mmap length below.
  size_t budgetBytes = (size_t)memlockLimit.rlim_cur > pageSize ? (size_t)memlockLimit.rlim_cur - pageSize : 0;

  // Every sample reserves this many bytes in the ring besides its stack dump,
  // no matter how deep that dump actually is -- must stay in sync with
  // `bytesPerSample` in hzstd_profiling_start.
  size_t fixedOverhead = sizeof(struct perf_event_header)
      + sizeof(uint64_t) /* time */ + sizeof(uint64_t) /* regs abi */ + HZSTD_PERF_REG_COUNT * sizeof(uint64_t)
      + sizeof(uint64_t) /* stack size */ + sizeof(uint64_t) /* dyn_size */;

  // Same quarter-second target as the ring-page sizing loop -- this is
  // choosing the other half of that same budget equation (bytes per sample)
  // before that loop picks a page count, so the two stay consistent.
  size_t cushionSamples = (size_t)effectiveRateHz / 4;
  if (cushionSamples == 0) {
    cushionSamples = 1;
  }

  if (budgetBytes / cushionSamples <= fixedOverhead) {
    return HZSTD_PROFILING_PERF_STACK_SIZE_MIN;
  }
  size_t affordableStack = budgetBytes / cushionSamples - fixedOverhead;

  if (affordableStack < HZSTD_PROFILING_PERF_STACK_SIZE_MIN) {
    return HZSTD_PROFILING_PERF_STACK_SIZE_MIN;
  }
  if (affordableStack > HZSTD_PROFILING_PERF_STACK_SIZE_MAX) {
    return HZSTD_PROFILING_PERF_STACK_SIZE_MAX;
  }
  // The kernel requires sample_stack_user to be a multiple of 8 (it's what
  // HZSTD_PROFILING_PERF_STACK_SIZE_MAX == 65528 == 8192*8 - 8 already
  // respects); round down rather than up so this never exceeds the budget
  // just computed.
  return affordableStack & ~(size_t)7;
}
#elif defined(HAZE_PLATFORM_WIN32)
// Unlike Linux, nothing here auto-throttles based on real overhead -- the
// SuspendThread-based trigger's cost scales directly with how often we ask
// for a sample, with no equivalent safety net. So this stays a fixed,
// deliberately conservative constant rather than "as high as possible".
#define HZSTD_PROFILING_WINDOWS_DEFAULT_RATE_HZ 100
#endif

#ifdef HAZE_PLATFORM_LINUX
// Plain tmpfile() honors $TMPDIR, or falls back to P_tmpdir (/tmp on
// glibc) -- and on a great many modern Linux systems (this one included;
// systemd's tmp.mount unit makes it the default), /tmp is itself tmpfs:
// RAM-backed, not disk. A raw_samples_file created there would silently
// defeat the entire reason it exists (see the big comment on
// hzstd_profiling_context_t::raw_samples_file) -- confirmed by reproducing
// exactly that: a heavy synthetic session streaming to a tmpfs-backed
// "disk" file grew large enough to get the whole process OOM-killed, the
// same unbounded-memory failure one layer further down. /var/tmp is the
// traditional, still-honored location for temp files actually meant to
// survive on real storage (unlike /tmp, historically meant to be cleared
// and, increasingly, tmpfs), so it's tried first; falls back to ordinary
// tmpfile() if /var/tmp isn't writable for some reason (e.g. a sandboxed
// environment without it) -- better than refusing to profile at all.
static FILE *hzstd_profiling_create_raw_samples_file(void)
{
  const char *dir = "/var/tmp";
  if (access(dir, W_OK) == 0) {
    char path[] = "/var/tmp/haze-profiling-XXXXXX";
    int fd = mkstemp(path);
    if (fd >= 0) {
      unlink(path); // self-deleting, same contract as tmpfile()
      FILE *f = fdopen(fd, "w+b");
      if (f) {
        return f;
      }
      close(fd);
    }
  }
  return tmpfile();
}
#endif

// A freshly initialized unw_local_addr_space defaults to UNW_CACHE_NONE
// (see the identical justification on _Ux86_64_set_caching_policy's own
// declaration above, for the *remote* address space CPU sampling uses) --
// without this, every single hzstd_memory_instrumentation_capture_stack
// call would redo full CFI/module resolution (find_proc_info, which walks
// dl_iterate_phdr) completely from scratch for every frame, with nothing
// carried over even between allocation call sites that hit the exact same
// hot functions repeatedly, which any allocation-heavy loop does
// constantly. Global libunwind state (not per-session), so this only ever
// needs to run once no matter how many Profiler instances get created
// across the process's lifetime.
static atomic_int g_hzstd_local_addr_space_cache_enabled = 0;

static void hzstd_profiling_enable_local_addr_space_caching(void)
{
  int expected = 0;
  if (!atomic_compare_exchange_strong(&g_hzstd_local_addr_space_cache_enabled, &expected, 1)) {
    return;
  }
#ifdef HAZE_PLATFORM_LINUX
  _Ux86_64_set_caching_policy(unw_local_addr_space, UNW_CACHE_GLOBAL);
#endif
  // No equivalent on Windows: symbol/CFI resolution goes through dbghelp,
  // which maintains its own module and symbol caches internally, so there is
  // no libunwind address space to configure here.
}

hzstd_profiling_context_t *
hzstd_profiling_start(int sampling_rate_hz, bool memoryInstrumentation, bool memoryInstrumentationStacktrace)
{
  hzstd_profiling_enable_local_addr_space_caching();

  // Enforce single-session constraint: only one profiling session can be active at a time.
  bool was_inactive = atomic_compare_exchange_strong(&g_hzstd_profiling_active, &(bool) { false }, true);
  if (!was_inactive) {
    hzstd_panic("Profiling session already in progress: only one profiling session can be active at a time. "
                "Call stop() on the existing Profiler before starting a new one.");
  }

  // samples_head/samples_tail start NULL: the first chunk is allocated lazily,
  // on the first sample drained, by hzstd_profiling_samples_append.
  hzstd_profiling_context_t newContext = { 0 };
  newContext.session_start_time = hzstd_time_now();
  hzstd_task_t *startingTask = hzstd_current_task();
  if (startingTask == NULL) {
    hzstd_panic("A profiling session can only start in a task");
  }
  newContext.haze_thread = (hzstd_int_t)startingTask->thread->id;
#ifdef HAZE_PLATFORM_LINUX
  newContext.tid = hzstd_profiling_get_current_thread_id();
  newContext.pid = hzstd_profiling_get_current_process_id();
#endif

  hzstd_profiling_context_t *context = HZSTD_ALLOC_STRUCT(
      hzstd_make_heap_allocator(), hzstd_profiling_context_t, newContext, "hzstd_profiling_context_t");
  atomic_store(&context->sample_in_progress, 0);
#ifdef HAZE_PLATFORM_LINUX
  int effectiveRateHz;
  if (sampling_rate_hz == 0) {
    effectiveRateHz = hzstd_profiling_query_max_sample_rate();
  }
  else if (sampling_rate_hz > 0) {
    effectiveRateHz = sampling_rate_hz;
  }
  else {
    hzstd_panic("Invalid sampling frequency: must be 0 (unlimited) or positive");
  }
#elif defined(HAZE_PLATFORM_WIN32)
  context->stackwalker_trigger_semaphore = hzstd_create_semaphore();
  context->stackwalker_done_semaphore = hzstd_create_semaphore();
  int effectiveRateHz;
  if (sampling_rate_hz == 0) {
    effectiveRateHz = HZSTD_PROFILING_WINDOWS_DEFAULT_RATE_HZ;
  }
  else if (sampling_rate_hz > 0) {
    effectiveRateHz = sampling_rate_hz;
  }
  else {
    hzstd_panic("Invalid sampling frequency: must be 0 (unlimited) or positive");
  }
#endif
  context->sampling_rate_hz = effectiveRateHz;

  // memoryCapturesHead/Tail/Count start NULL/NULL/0: the first chunk is
  // allocated lazily, on the first allocation captured, by
  // hzstd_profiling_memory_captures_append -- same lazy-init shape as
  // samples_head/samples_tail above.
  hzstd_profiling_mutex_init(&context->memoryCapturesMutex);
  context->memoryInstrumentationRecordStacktraces = memoryInstrumentationStacktrace;
  // NOTE: timelineRef is set, and instrumentation actually
  // enabled (hzstd_push_memory_instrumentation), further down -- see the
  // comment there for why this can't happen here despite looking like the
  // obvious place for it.

  // Plain calloc, deliberately outside the GC heap: this is the buffer the
  // stackwalker thread writes into while a sample is in flight, and it must
  // never need to grow (see the big comment on hzstd_profiling_context_t for
  // why).
  context->ring_capacity = HZSTD_PROFILING_RING_CAPACITY;
  context->ring_buffer = calloc(context->ring_capacity, sizeof(hzstd_profiling_raw_sample_t));
  if (!context->ring_buffer) {
    hzstd_panic("Failed to allocate profiling ring buffer");
  }
  atomic_store(&context->ring_write_count, 0);
  atomic_store(&context->ring_read_count, 0);
  context->ring_dropped_count = 0;
  context->last_ring_slot = SIZE_MAX;

#ifdef HAZE_PLATFORM_LINUX

  // _UPT_create/_UPT_accessors give us the "find which loaded module/CFI
  // table a given address belongs to" logic for free (it works correctly for
  // same-process introspection regardless of what pid it thinks it's
  // attached to, since dl_iterate_phdr always enumerates the calling
  // process's own modules) -- only access_mem/access_reg are overridden, to
  // serve reads from a captured per-sample snapshot instead of via ptrace.
  // See the big comment above hzstd_perf_access_mem.
  context->perf_upt = _UPT_create((pid_t)context->pid);
  if (!context->perf_upt) {
    hzstd_panic("Failed to create profiling unwind target");
  }
  unw_accessors_t accessors = _UPT_accessors;
  accessors.access_mem = hzstd_perf_access_mem;
  accessors.access_reg = hzstd_perf_access_reg;
  context->perf_addr_space = _Ux86_64_create_addr_space(&accessors, 0);
  if (!context->perf_addr_space) {
    hzstd_panic("Failed to create profiling remote unwind address space");
  }
  // See the comment above _Ux86_64_set_caching_policy's declaration -- this
  // is the single most important thing keeping per-sample unwind cost down.
  _Ux86_64_set_caching_policy(context->perf_addr_space, UNW_CACHE_GLOBAL);

  // Installed once for the whole session -- see the comment on
  // hzstd_perf_unwind_crash_handler for why this replaced installing/
  // restoring it around every single sample. hzstd_main.c calls
  // hzstd_setup_panic_handler() on the main thread before any user code runs
  // (signal disposition is process-wide, not per-thread), so what gets saved
  // here as "previous" is always hzstd_panic_handler itself by the time any
  // profiling session can start.
  struct sigaction crashGuardAction;
  memset(&crashGuardAction, 0, sizeof(crashGuardAction));
  crashGuardAction.sa_sigaction = hzstd_perf_unwind_crash_handler;
  // SA_ONSTACK: this handler chains to hzstd_panic_handler for any crash
  // that isn't our own unwind, and that handler *requires* the altstack (see
  // hzstd_setup_panic_handler, and the longer writeup on the identical flag
  // in hzstd_profiling_safe_get_proc_name_by_ip). Since this disposition
  // stays installed for the entire profiling session, omitting the flag left
  // the altstack guarantee revoked for that whole duration -- every genuine
  // crash occurring at any point while profiling ran would have run the
  // panic handler on the ordinary stack and corrupted the recovery-frame
  // pointer it longjmps with.
  //
  // NOTE, since this flag has been added and removed here more than once:
  // the old "Deliberately *not* SA_ONSTACK" rationale does NOT apply to this
  // handler and must not be used to remove it again. That comment belonged
  // to the old SIGUSR1 *sampling tick* handler (deleted when profiling moved
  // to kernel perf events), which fired constantly and returned normally --
  // so a BDWGC stop-the-world routinely caught the thread with an
  // altstack-resident stack pointer and computed a nonsense scan range. Two
  // things make that irrelevant here: this is a rare crash handler that
  // never returns normally (it siglongjmps or chains into a handler that
  // parks forever), and the GC mismatch itself was since fixed at its root
  // by the GC_register_altstack call in hzstd_setup_panic_handler. The
  // deciding question for this flag is always "does the handler return
  // normally?", not "is it in the profiler?".
  crashGuardAction.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&crashGuardAction.sa_mask);
  sigaction(SIGSEGV, &crashGuardAction, &g_hzstd_perf_prev_segv_action);
  sigaction(SIGBUS, &crashGuardAction, &g_hzstd_perf_prev_bus_action);

  context->perf_stack_size = hzstd_profiling_choose_stack_size(effectiveRateHz);

  struct perf_event_attr attr = { 0 };
  attr.type = PERF_TYPE_SOFTWARE;
  attr.config = PERF_COUNT_SW_CPU_CLOCK;
  attr.size = sizeof(attr);
  // A CPU-clock software event's period is in nanoseconds of wall time, the
  // closest match to the old handler's SIGUSR1-every-1/rate-seconds cadence.
  attr.sample_period = 1000000000ull / (uint64_t)effectiveRateHz;
  attr.sample_type = PERF_SAMPLE_TIME | PERF_SAMPLE_REGS_USER | PERF_SAMPLE_STACK_USER;
  attr.sample_regs_user = hzstd_perf_regs_mask();
  attr.sample_stack_user = (uint32_t)context->perf_stack_size;
  attr.disabled = 1;
  attr.exclude_kernel = 1;
  attr.exclude_hv = 1;
  attr.exclude_idle = 1;
  // Matches hzstd_time_now()'s own clock, so this session's sample
  // timestamps (see hzstd_profiling_drain_perf_ring) sit on the same
  // monotonic timeline, just anchored to profiling-start instead of
  // program-start.
  attr.use_clockid = 1;
  attr.clockid = CLOCK_MONOTONIC;
  // Every single sample makes the fd immediately pollable -- see
  // hzstd_profiling_reader_thread.
  attr.wakeup_events = 1;
  // The thread's context switches (docs/profiler-timelines.md): a
  // PERF_RECORD_SWITCH per switch in and out, with the time (sample_id_all
  // appends the sample_type's PERF_SAMPLE_TIME to every record that is not a
  // sample) and PERF_RECORD_MISC_SWITCH_OUT_PREEMPT for a forced one.
  // Unprivileged for the process's own threads.
  attr.context_switch = 1;
  attr.sample_id_all = 1;

  long fd = syscall(SYS_perf_event_open, &attr, (pid_t)context->tid, -1, -1, PERF_FLAG_FD_CLOEXEC);
  if (fd < 0) {
    hzstd_panic_fmt("perf_event_open failed (errno=%d): the sampling profiler needs "
                    "perf_event access for its own threads. If this is a container or "
                    "sandbox, check that it grants CAP_PERFMON (or CAP_SYS_ADMIN) and "
                    "that /proc/sys/kernel/perf_event_paranoid allows self-profiling.",
                    errno);
  }
  context->perf_fd = (int)fd;

  // Ring buffer must be (1 + 2^n) pages; size it so it can ideally absorb
  // roughly a quarter-second of samples at the configured rate/stack size
  // before the reader thread has to drain it, tolerating normal scheduling
  // jitter without the kernel dropping samples (PERF_RECORD_LOST).
  // context->perf_stack_size was already chosen by
  // hzstd_profiling_choose_stack_size to make that same quarter-second
  // target actually fit inside this process's real RLIMIT_MEMLOCK budget, so
  // this loop should normally succeed on (close to) its first try. It can
  // still fall short in principle -- RLIMIT_MEMLOCK can change between that
  // call and this one, or other perf events/mlocked allocations in this
  // process can be sharing the same budget -- so this keeps the halving
  // fallback as a last resort: mmap fails with EPERM past the budget, not a
  // graceful "give me less" response, so this starts from the target size and
  // halves until mmap actually succeeds. A smaller ring at that point only
  // means samples can be dropped under heavier scheduling jitter, which is a
  // fine degradation compared to refusing to profile at all.
  size_t pageSize = (size_t)sysconf(_SC_PAGESIZE);
  size_t bytesPerSample = sizeof(struct perf_event_header)
      + sizeof(uint64_t) /* time */ + sizeof(uint64_t) /* regs abi */ + HZSTD_PERF_REG_COUNT * sizeof(uint64_t)
      + sizeof(uint64_t) /* stack size */ + context->perf_stack_size + sizeof(uint64_t) /* dyn_size */;
  size_t targetBytes = (bytesPerSample * (size_t)effectiveRateHz) / 4;
  size_t dataPages = 8;
  while (dataPages * pageSize < targetBytes && dataPages < (1u << 20)) {
    dataPages <<= 1;
  }
  context->perf_mmap_base = MAP_FAILED;
  while (true) {
    context->perf_mmap_len = (1 + dataPages) * pageSize;
    context->perf_mmap_base
        = mmap(NULL, context->perf_mmap_len, PROT_READ | PROT_WRITE, MAP_SHARED, context->perf_fd, 0);
    if (context->perf_mmap_base != MAP_FAILED || dataPages <= 1) {
      break;
    }
    dataPages >>= 1;
  }
  if (context->perf_mmap_base == MAP_FAILED) {
    hzstd_panic_fmt("Failed to mmap profiling ring buffer even at the minimum size "
                    "(errno=%d): check this process's RLIMIT_MEMLOCK and "
                    "kernel.perf_event_mlock_kb",
                    errno);
  }
  context->perf_actual_ring_bytes = context->perf_mmap_len;

  struct timespec ref;
  clock_gettime(CLOCK_MONOTONIC, &ref);
  context->perf_time_ref_ns = (uint64_t)ref.tv_sec * 1000000000ull + (uint64_t)ref.tv_nsec;

  // Deliberately NOT done back at the top of this function, next to
  // session_start_time, despite looking like the obvious place for it: on
  // Linux, everything between the top of this function and this exact
  // point (_UPT_create, address-space setup, sigaction installs,
  // hzstd_profiling_choose_stack_size, the perf_event_open syscall itself,
  // the ring-buffer mmap loop -- all real, and on a cold run/first session
  // measurably slow, tens of ms or more) happens BEFORE perf_time_ref_ns is
  // captured. CPU sample timestamps are computed relative to
  // perf_time_ref_ns (see hzstd_profiling_end), not session_start_time --
  // those are two different moments. Anchoring memory-instrumentation
  // timestamps to session_start_time (an earlier version of this fix) put
  // every allocation's timestamp on session_start_time's timeline while CPU
  // samples stay on perf_time_ref_ns's timeline: exactly the same class of
  // bug as before (two different epochs), just a smaller, setup-cost-sized
  // offset instead of a whole-process-lifetime one.
  //
  // hzstd_time_now() itself is called here, right next to the
  // clock_gettime() that produced perf_time_ref_ns above, rather than
  // simply reusing/converting perf_time_ref_ns directly -- the two use
  // DIFFERENT reference frames for the same CLOCK_MONOTONIC reading:
  // perf_time_ref_ns is the raw absolute value (nanoseconds since whatever
  // arbitrary point CLOCK_MONOTONIC itself starts counting from, normally
  // system boot), while hzstd_time_now() (and therefore every allocation's
  // eventual `hzstd_time_now() - timelineRef` in
  // hzstd_trace_memory_impl) is relative to this process's own startup_ts.
  // Calling hzstd_time_now() again here -- a handful of nanoseconds after
  // the clock_gettime() above, close enough to not matter -- captures
  // "right now" in that SAME startup_ts-relative frame allocations will
  // later be measured in, so the subtraction in hzstd_trace_memory_impl
  // actually yields a small, correct, comparable-to-CPU-samples delta
  // instead of silently mixing two different zero points.
  context->timelineRef = hzstd_time_now();
  if (memoryInstrumentation) {
    context->prevMemoryInstrumentationState = hzstd_push_memory_instrumentation(hzstd_trace_memory_impl, context);
  }

  ioctl(context->perf_fd, PERF_EVENT_IOC_RESET, 0);
  ioctl(context->perf_fd, PERF_EVENT_IOC_ENABLE, 0);

  // No elevated scheduling priority needed here (an earlier version of this
  // code tried requesting SCHED_RR to avoid the reader being starved by a
  // similarly-elevated render thread) -- the reader thread's hot path is now
  // just a cheap raw-bytes copy (see hzstd_profiling_drain_perf_ring), the
  // same design perf record's own reader uses, and that's what actually
  // keeps up with the kernel regardless of scheduling latency, not thread
  // priority. Every other profiler manages this at ordinary priority; so
  // does this one now.

  // Unnamed and self-deleting -- see the big comment on raw_samples_file for
  // why every capture is written straight here instead of into RAM.
  context->raw_samples_file = hzstd_profiling_create_raw_samples_file();
  if (!context->raw_samples_file) {
    hzstd_panic("Failed to create temp file for profiling raw samples");
  }
  // glibc's default stdio buffer (a few KB) is smaller than most stack
  // captures, so without this almost every hzstd_profiling_write_raw_capture
  // call forces a real write() syscall -- on the same reader thread that must
  // keep re-entering poll()/drain to stay ahead of the kernel ring before it
  // wraps (see hzstd_profiling_choose_stack_size for just how little slack
  // that ring actually has). A large stdio buffer lets many samples' worth of
  // writes coalesce into far fewer, larger syscalls instead, so an
  // occasional slow write() has far less chance of stalling that thread long
  // enough to lose samples. Passing NULL for the buffer itself lets glibc
  // allocate and own it, freed automatically at fclose. Best-effort: on
  // failure this just keeps the (smaller, syscall-heavier) default.
  setvbuf(context->raw_samples_file, NULL, _IOFBF, 4 * 1024 * 1024);

  int result = pthread_create(&context->reader_thread, NULL, hzstd_profiling_reader_thread, context);
  if (result != 0) {
    hzstd_panic("Failed to create profiling reader thread");
  }

  g_profiling_context = context;
#elif defined(HAZE_PLATFORM_WIN32)
  // The session's zero, then the allocation hook, as on Linux; here before the
  // helper threads start, since the CPU samples they take are measured from
  // it too.
  context->timelineRef = hzstd_time_now();
  if (memoryInstrumentation) {
    context->prevMemoryInstrumentationState = hzstd_push_memory_instrumentation(hzstd_trace_memory_impl, context);
  }

  // GetCurrentThread() only returns a pseudo-handle valid within the calling
  // thread; duplicate it into a real handle so the scheduler thread can
  // SuspendThread/GetThreadContext/ResumeThread it from the outside.
  if (!DuplicateHandle(GetCurrentProcess(),
                       GetCurrentThread(),
                       GetCurrentProcess(),
                       &context->profiled_thread_handle,
                       0,
                       FALSE,
                       DUPLICATE_SAME_ACCESS)) {
    hzstd_panic("Failed to duplicate the profiled thread handle");
  }

  context->stackwalker_thread = CreateThread(NULL, 0, hzstd_profiling_stackwalker_thread, context, 0, NULL);
  if (context->stackwalker_thread == NULL) {
    hzstd_panic("Failed to create profiling stackwalker thread");
  }

  context->scheduler_thread = CreateThread(NULL, 0, hzstd_profiling_scheduler_thread, context, 0, NULL);
  if (context->scheduler_thread == NULL) {
    hzstd_panic("Failed to create profiling scheduler thread");
  }
  // The sampler must take the CPU from the code it samples, or a busy program
  // (the very thing to profile) starves it: with more busy threads than CPUs
  // it got 1 to 23 of 300 samples in 0.3 s. Time critical is the highest
  // priority of the normal class, no rights needed.
  SetThreadPriority(context->scheduler_thread, THREAD_PRIORITY_TIME_CRITICAL);
  SetThreadPriority(context->stackwalker_thread, THREAD_PRIORITY_TIME_CRITICAL);

  g_profiling_context = context;
#endif

  hzstd_sched_trace_begin();
  return context;
}

#ifdef HAZE_PLATFORM_LINUX
// ── DWARF source-location resolution ─────────────────────────────────────────
//
// Built once (lazily) by reading our own executable's .debug_line section: a
// single flat, address-sorted table covering every CU. Resolving an address is
// then a binary search for the nearest line at or below it, which is the
// standard "addr2line" algorithm. Since the Haze codegen emits "#line"
// directives back to the original .hz files and the build always passes -g,
// this resolves all the way back to original Haze source locations.

typedef struct {
  uint64_t address; // link-time address (i.e. relative to this module's load bias)
  uint64_t sequence_end; // end of the contiguous code range this row belongs
                           // to (exclusive)
  hzstd_str_t filename;
  hzstd_int_t line;
} hzstd_profiling_dwarf_line_t;

static bool g_dwarf_init_done = false;
static uintptr_t g_dwarf_module_base = 0;
static uintptr_t g_dwarf_module_extent = 0; // size of the main module's mapped image
static hzstd_profiling_dwarf_line_t *g_dwarf_lines = NULL;
static size_t g_dwarf_line_count = 0;

// Addresses in shared libraries (libc, SDL, ...) are not covered by our own
// executable's .debug_line, so a naive "nearest address below" search would
// otherwise silently produce a bogus match for them. Restricting lookups to
// [base, base + extent) of the main executable's mapped image avoids that.
static int hzstd_profiling_find_main_module(struct dl_phdr_info *info, size_t size, void *data)
{
  (void)size;
  (void)data;
  // dl_iterate_phdr reports the main executable with an empty name; everything
  // else (shared libraries) has a real path. We only resolve against our own
  // executable for now.
  if (info->dlpi_name == NULL || info->dlpi_name[0] == '\0') {
    g_dwarf_module_base = (uintptr_t)info->dlpi_addr;
    for (int i = 0; i < info->dlpi_phnum; i++) {
      if (info->dlpi_phdr[i].p_type != PT_LOAD) {
        continue;
      }
      uintptr_t segmentEnd = (uintptr_t)(info->dlpi_phdr[i].p_vaddr + info->dlpi_phdr[i].p_memsz);
      if (segmentEnd > g_dwarf_module_extent) {
        g_dwarf_module_extent = segmentEnd;
      }
    }
    return 1; // stop iterating
  }
  return 0;
}

static int hzstd_profiling_dwarf_line_compare(const void *a, const void *b)
{
  const hzstd_profiling_dwarf_line_t *la = a;
  const hzstd_profiling_dwarf_line_t *lb = b;
  if (la->address < lb->address) {
    return -1;
  }
  if (la->address > lb->address) {
    return 1;
  }
  return 0;
}

// The table being built: the callback of dwarfline_run adds one unit's rows.
typedef struct {
  hzstd_allocator_t allocator;
  hzstd_profiling_dwarf_line_t *lines;
  size_t count;
  size_t capacity;
  // DWARF line tables are a series of contiguous code ranges ("sequences"),
  // each terminated by an end_sequence row. Addresses are only meaningfully
  // comparable within the same sequence: a function with no debug info at all
  // (crt startup code, a vendored dependency without -g, ...) leaves a gap that
  // a naive "nearest address below" search would otherwise bridge, attributing
  // it to whatever unrelated function happens to sort right before it. Where
  // the current sequence's rows begin, backfilled with its end address once
  // the end_sequence row is seen.
  size_t sequence_start;
  // The current sequence's first address, of any row (also one left out for
  // its path), and whether it has one yet.
  uint64_t sequence_low;
  bool sequence_has_row;
  // The current unit's file paths by file index, resolved once per unit (an
  // empty one could not be resolved: its rows are left out).
  hzstd_str_t *paths;
  size_t path_count;
} hzstd_profiling_line_builder_t;

static int hzstd_profiling_dwarf_add_row(void *user, const dwarfline_row *row)
{
  hzstd_profiling_line_builder_t *b = user;
  if (row->flags & DWARFLINE_END_SEQUENCE) {
    // A sequence that does not start below its end states no code: the line
    // program of a function the linker dropped, pointed at the tombstone -1
    // (stdlib/core/haze.toml), so that its addresses wrap around below its
    // start. LLVM's readers drop such a sequence too (Sequence::isValid).
    if (!b->sequence_has_row || b->sequence_low >= row->address) {
      b->count = b->sequence_start;
    }
    for (size_t k = b->sequence_start; k < b->count; k++) {
      b->lines[k].sequence_end = row->address;
    }
    b->sequence_start = b->count;
    b->sequence_has_row = false;
    return 0;
  }
  if (!b->sequence_has_row) {
    b->sequence_low = row->address;
    b->sequence_has_row = true;
  }
  if (row->file >= b->path_count || b->paths[row->file].length == 0) {
    return 0;
  }
  if (b->count >= b->capacity) {
    b->capacity *= 2;
    hzstd_profiling_dwarf_line_t *grown
        = hzstd_allocate(b->allocator, b->capacity * sizeof(hzstd_profiling_dwarf_line_t), NULL);
    memcpy(grown, b->lines, b->count * sizeof(hzstd_profiling_dwarf_line_t));
    b->lines = grown;
  }
  b->lines[b->count].address = row->address;
  b->lines[b->count].sequence_end = 0; // backfilled once this sequence's end_sequence row is seen
  b->lines[b->count].filename = b->paths[row->file];
  b->lines[b->count].line = (hzstd_int_t)row->line;
  b->count++;
  return 0;
}

static void hzstd_profiling_dwarf_build_line_table(void)
{
  g_dwarf_init_done = true; // only ever try once, even if this fails

  dl_iterate_phdr(hzstd_profiling_find_main_module, NULL);

  int fd = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    return;
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || st.st_size <= 0) {
    close(fd);
    return;
  }
  size_t imageSize = (size_t)st.st_size;
  void *image = mmap(NULL, imageSize, PROT_READ, MAP_PRIVATE, fd, 0);
  close(fd);
  if (image == MAP_FAILED) {
    return;
  }

  hzstd_profiling_line_builder_t b = { 0 };
  b.allocator = hzstd_make_heap_allocator();
  b.capacity = 1024;
  b.lines = hzstd_allocate(b.allocator, b.capacity * sizeof(hzstd_profiling_dwarf_line_t), NULL);

  dwarfline_sections sections;
  if (dwarfline_elf_sections(image, imageSize, &sections) == DWARFLINE_OK) {
    uint64_t offset = 0;
    dwarfline_unit unit;
    // A unit that cannot be read ends the walk (where the next one starts is
    // unknown then); a program that fails part way keeps the rows it made.
    while (dwarfline_unit_at(&sections, offset, &unit) == DWARFLINE_OK) {
      b.path_count = (size_t)(unit.first_file_index + unit.file_count);
      b.paths = hzstd_allocate(b.allocator, (b.path_count ? b.path_count : 1) * sizeof(hzstd_str_t), NULL);
      for (size_t i = (size_t)unit.first_file_index; i < b.path_count; i++) {
        char path[4096];
        size_t length;
        b.paths[i] = dwarfline_file_path(&sections, &unit, i, path, sizeof(path), &length) == DWARFLINE_OK
                         ? hzstd_str_from_shown_cstr(b.allocator, path)
                         : HZSTD_STRING(NULL, 0);
      }
      b.sequence_start = b.count;
      b.sequence_has_row = false;
      dwarfline_run(&sections, &unit, hzstd_profiling_dwarf_add_row, &b);
      offset = unit.next_offset;
    }
  }
  munmap(image, imageSize);

  qsort(b.lines, b.count, sizeof(hzstd_profiling_dwarf_line_t), hzstd_profiling_dwarf_line_compare);

  g_dwarf_lines = b.lines;
  g_dwarf_line_count = b.count;
}

// Binary search for the nearest line at or below `address` (the standard
// addr2line algorithm).
static hzstd_source_location_t hzstd_profiling_resolve_sourceloc(void *address)
{
  hzstd_source_location_t absent = { ._filename = HZSTD_STRING(NULL, 0), ._line = 0, ._column = 0 };

  if (!g_dwarf_init_done) {
    hzstd_profiling_dwarf_build_line_table();
  }
  if (g_dwarf_line_count == 0) {
    return absent;
  }

  // Reject addresses outside our own module entirely (shared libraries, JIT
  // code, ...): they are not covered by this DWARF table at all, and a
  // nearest-below search would otherwise pick a bogus match from a completely
  // unrelated function.
  if ((uintptr_t)address < g_dwarf_module_base || (uintptr_t)address >= g_dwarf_module_base + g_dwarf_module_extent) {
    return absent;
  }

  uint64_t target = (uint64_t)((uintptr_t)address - g_dwarf_module_base);

  size_t lo = 0, hi = g_dwarf_line_count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_dwarf_lines[mid].address <= target) {
      lo = mid + 1;
    }
    else {
      hi = mid;
    }
  }

  if (lo == 0) {
    return absent;
  }

  hzstd_profiling_dwarf_line_t *match = &g_dwarf_lines[lo - 1];

  // The match is only valid if `target` actually falls within the same
  // contiguous code range (sequence) that line belongs to. Otherwise it's a gap
  // (e.g. code with no debug info at all) and a match here would just be the
  // nearest unrelated function that happened to sort before it.
  if (target >= match->sequence_end) {
    return absent;
  }

  return (hzstd_source_location_t) {
    ._filename = match->filename,
    ._line = match->line,
    ._column = 0,
  };
}

// unw_get_proc_name_by_ip resolves a bare PC completely from scratch (no live
// unwind cursor to reuse, unlike the panic handler's crash backtraces): it
// re-reads /proc/self/maps, mmaps whatever file backs that address's mapping,
// and walks that image's ELF symbol tables by hand. That's not robust against
// every address a real sample can contain -- in particular, addresses inside
// anonymously-mapped, JIT-generated code (e.g. a GPU driver's runtime shader
// compiler output, which is common in any frame that happens to be sampled
// during shader compilation) have no backing ELF file at all, and libunwind
// ends up walking memory that isn't actually a valid ELF image, which can run
// off the end of a mapping and segfault. A single bad address must not be
// allowed to take down an entire profiling session just to report a name for
// it, so this temporarily installs a recovery handler around the call and
// treats a crash the same as "no symbol info found" for that one address --
// exactly like a real symbolizer/profiler has to.
// _Thread_local, and paired with g_profiling_resolving_active below, for the
// same reason g_hzstd_perf_unwind_recovery/g_hzstd_perf_unwinding_active are:
// signal *disposition* is process-wide, but a sigjmp_buf is inherently
// per-thread -- it records one specific thread's stack pointer. This used to
// be a plain global written by whichever thread happened to be resolving,
// while the sigaction() below simultaneously redirected SIGSEGV for *every*
// thread in the process. A genuine, unrelated crash on any other thread
// during that window was therefore delivered to this handler, which
// siglongjmp'd it into a jmp_buf belonging to the resolving thread's stack --
// restoring a stack pointer that is meaningless (and long since overwritten)
// on the thread actually doing the jump.
static _Thread_local sigjmp_buf g_profiling_resolve_recovery;

// Only true while *this* thread is actually inside unw_get_proc_name_by_ip
// below. Lets the handler tell "the resolve call we guarded crashed" apart
// from "an unrelated crash landed on some other thread (or on this thread
// outside the guarded call) while our disposition happened to be installed"
// -- the latter must be chained onward, never swallowed by a siglongjmp into
// a foreign stack.
static _Thread_local bool g_profiling_resolving_active = false;

// Whatever SIGSEGV/SIGBUS disposition was in place before this function
// swapped in its own -- normally hzstd_perf_unwind_crash_handler (installed
// for the whole session by hzstd_profiling_start) or, if profiling isn't
// running, hzstd_panic_handler itself.
//
// _Thread_local for the same reason as the recovery buffer above: signal
// disposition is process-wide, so two threads resolving concurrently would
// otherwise save into (and restore from) the same pair of slots. The second
// saver overwrites the first's record of the *original* handler with "the
// resolve handler" -- and when they restore in the other order, the resolve
// handler is left permanently installed with no thread inside a guarded
// call. Every later crash then reaches a handler whose
// g_profiling_resolving_active is false, which chains to what it believes was
// previous... itself. Keeping the saved pair per-thread makes each
// save/restore self-consistent regardless of interleaving.
static _Thread_local struct sigaction g_profiling_resolve_prev_segv;
static _Thread_local struct sigaction g_profiling_resolve_prev_bus;

static void hzstd_profiling_resolve_crash_handler(int sig, siginfo_t *info, void *ucontext)
{
  if (g_profiling_resolving_active) {
    g_profiling_resolving_active = false;
    siglongjmp(g_profiling_resolve_recovery, 1);
  }

  // Not the crash we're guarding against -- chain to whatever was installed
  // before us, exactly as hzstd_perf_unwind_crash_handler does. Without
  // this, an unrelated crash arriving during the resolve window was
  // siglongjmp'd into another thread's jmp_buf instead of being reported.
  struct sigaction *prev = (sig == SIGBUS) ? &g_profiling_resolve_prev_bus : &g_profiling_resolve_prev_segv;
  if (prev->sa_flags & SA_SIGINFO) {
    if (prev->sa_sigaction) {
      prev->sa_sigaction(sig, info, ucontext);
    }
  }
  else if (prev->sa_handler == SIG_DFL) {
    signal(sig, SIG_DFL);
    raise(sig);
  }
  else if (prev->sa_handler != SIG_IGN && prev->sa_handler != NULL) {
    prev->sa_handler(sig);
  }
}

static int hzstd_profiling_safe_get_proc_name_by_ip(unw_word_t ip, char *buf, size_t buf_len, unw_word_t *offp)
{
  struct sigaction newAction;
  memset(&newAction, 0, sizeof(newAction));
  newAction.sa_sigaction = hzstd_profiling_resolve_crash_handler;
  // SA_ONSTACK, because the handler this one displaces is (directly or by
  // chaining) hzstd_panic_handler, which is deliberately installed with
  // SA_ONSTACK so it runs on the 64 KiB altstack -- see
  // hzstd_setup_panic_handler. Installing a replacement without the flag
  // silently revokes that guarantee for the whole window, leaving the panic
  // handler to run on the ordinary thread stack. See the longer note on the
  // matching flag in hzstd_profiling_start for why the old
  // "deliberately *not* SA_ONSTACK" rationale does not apply to crash
  // handlers like this one.
  newAction.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&newAction.sa_mask);

  sigaction(SIGSEGV, &newAction, &g_profiling_resolve_prev_segv);
  sigaction(SIGBUS, &newAction, &g_profiling_resolve_prev_bus);

  int result;
  if (sigsetjmp(g_profiling_resolve_recovery, 1) == 0) {
    g_profiling_resolving_active = true;
    result = unw_get_proc_name_by_ip(unw_local_addr_space, ip, buf, buf_len, offp, NULL);
  }
  else {
    result = -1; // crashed partway through -- treat like libunwind's own "not found"
  }
  g_profiling_resolving_active = false;

  sigaction(SIGSEGV, &g_profiling_resolve_prev_segv, NULL);
  sigaction(SIGBUS, &g_profiling_resolve_prev_bus, NULL);
  return result;
}

// ── Fast function-name resolution (own ELF .symtab, parsed once) ───────────
//
// unw_get_proc_name_by_ip above resolves a bare PC completely "from scratch"
// on every single call: it re-reads /proc/self/maps, mmaps whatever file
// backs that address's mapping, and walks that image's ELF symbol tables
// linearly -- no caching at all. Measured on a real session: ~2ms/call,
// which at several thousand unique frames became the single largest cost in
// all of postprocessing (76% of total time on one session -- far more than
// unwinding itself). This mirrors the exact fix already applied to source
// locations below (hzstd_profiling_dwarf_build_line_table): parse our own
// executable's symbol table once into a flat array sorted by address, then
// binary search it afterward -- O(symtab size) once instead of O(symtab
// size) on every single unique frame. Only covers the main executable's own
// module (same restriction hzstd_profiling_resolve_sourceloc already
// applies, and for the same reason: a naive nearest-symbol-below search
// would otherwise silently misattribute shared-library addresses to
// whatever unrelated main-executable symbol happens to sort before them) --
// hzstd_profiling_safe_get_proc_name_by_ip above remains as the fallback for
// those.
typedef struct {
  Elf64_Addr address; // absolute runtime address (module load bias already added)
  Elf64_Xword size; // symbol size in bytes; 0 if the ELF entry didn't record one
  // Raw mangled name, demangled later same as the slow path -- deliberately a
  // plain NUL-terminated `char*` (not hzstd_str_t, whose
  // hzstd_str_from_cstr_dup does *not* NUL-terminate its buffer) since
  // hzstd_demangle requires a real C string.
  const char *name;
} hzstd_profiling_elf_symbol_t;

static bool g_elf_symtab_init_done = false;
static hzstd_profiling_elf_symbol_t *g_elf_symtab = NULL;
static size_t g_elf_symtab_count = 0;

// Diagnostic: how often the fast path (below) actually had an answer versus
// falling through to the ~2ms/call libunwind path. Printed in the
// postprocessing summary -- see hzstd_profiling_end.
static uint64_t g_elf_symtab_fast_hits = 0;
static uint64_t g_elf_symtab_fast_misses = 0;

// Finer-grained diagnostic than g_postprocess_resolve_frame_time_total_ns:
// splits that total into name resolution (fast ELF-symtab path or slow
// libunwind fallback) vs. DWARF source-location resolution, so a flat
// "still slow" report can actually be narrowed down to which half is at
// fault instead of guessed at again.
static double g_postprocess_name_resolve_time_total_ns = 0;
static double g_postprocess_sourceloc_time_total_ns = 0;

static int hzstd_profiling_elf_symbol_compare(const void *a, const void *b)
{
  const hzstd_profiling_elf_symbol_t *sa = a;
  const hzstd_profiling_elf_symbol_t *sb = b;
  if (sa->address < sb->address) {
    return -1;
  }
  if (sa->address > sb->address) {
    return 1;
  }
  return 0;
}

// Growable scratch buffer the table is assembled into across every loaded
// module before the final sort -- plain malloc/realloc (not GC_malloc/the
// hzstd allocators): this table lives for the rest of the process and is
// never freed, holds no back-pointers a collector would ever need to trace,
// and building it is already the hot path we're trying to make faster, so
// there's no reason to pay for GC bookkeeping on it at all.
typedef struct {
  hzstd_profiling_elf_symbol_t *table;
  size_t count;
  size_t capacity;
} hzstd_profiling_elf_symtab_builder_t;

static void hzstd_profiling_elf_symtab_builder_reserve(hzstd_profiling_elf_symtab_builder_t *b, size_t extra)
{
  if (b->count + extra <= b->capacity) {
    return;
  }
  size_t newCap = b->capacity ? b->capacity * 2 : 256;
  while (newCap < b->count + extra) {
    newCap *= 2;
  }
  b->table = realloc(b->table, newCap * sizeof(hzstd_profiling_elf_symbol_t));
  b->capacity = newCap;
}

// Parses one ELF image's STT_FUNC symbols (from .symtab if present --
// stripped shared libraries fall back to .dynsym, which only covers
// exported symbols but is still far better than nothing) and appends them,
// as absolute runtime addresses, into `builder`.
static void hzstd_profiling_parse_elf_module_symbols(const char *path,
                                                     uintptr_t base,
                                                     hzstd_profiling_elf_symtab_builder_t *builder)
{
  FILE *f = fopen(path, "rb");
  if (!f) {
    return;
  }

  Elf64_Ehdr ehdr;
  if (fread(&ehdr, sizeof(ehdr), 1, f) != 1 || memcmp(ehdr.e_ident, ELFMAG, SELFMAG) != 0
      || ehdr.e_ident[EI_CLASS] != ELFCLASS64) {
    fclose(f);
    return;
  }

  Elf64_Shdr *shdrs = malloc((size_t)ehdr.e_shnum * sizeof(Elf64_Shdr));
  if (!shdrs) {
    fclose(f);
    return;
  }
  if (fseek(f, (long)ehdr.e_shoff, SEEK_SET) != 0
      || fread(shdrs, sizeof(Elf64_Shdr), ehdr.e_shnum, f) != (size_t)ehdr.e_shnum) {
    free(shdrs);
    fclose(f);
    return;
  }

  // Prefer .symtab (full symbol table, includes local/static functions);
  // fall back to .dynsym (exported symbols only) for stripped shared
  // libraries, which normally keep .dynsym since it's required at runtime
  // for dynamic linking to work at all.
  Elf64_Shdr *symtabShdr = NULL;
  for (int i = 0; i < ehdr.e_shnum; i++) {
    if (shdrs[i].sh_type == SHT_SYMTAB) {
      symtabShdr = &shdrs[i];
      break;
    }
  }
  if (!symtabShdr) {
    for (int i = 0; i < ehdr.e_shnum; i++) {
      if (shdrs[i].sh_type == SHT_DYNSYM) {
        symtabShdr = &shdrs[i];
        break;
      }
    }
  }
  if (!symtabShdr || symtabShdr->sh_link >= (Elf64_Word)ehdr.e_shnum) {
    free(shdrs);
    fclose(f);
    return;
  }
  Elf64_Shdr *strtabShdr = &shdrs[symtabShdr->sh_link];
  // Kept by value: `shdrs` is freed before the symbols are walked, so the
  // walk must not read the section header through it.
  const Elf64_Xword strtabSize = strtabShdr->sh_size;

  size_t symCount = symtabShdr->sh_size / sizeof(Elf64_Sym);
  Elf64_Sym *syms = malloc(symCount * sizeof(Elf64_Sym));
  char *strtab = malloc(strtabShdr->sh_size);
  if (!syms || !strtab) {
    free(shdrs);
    free(syms);
    free(strtab);
    fclose(f);
    return;
  }
  bool ok = fseek(f, (long)symtabShdr->sh_offset, SEEK_SET) == 0
      && fread(syms, sizeof(Elf64_Sym), symCount, f) == symCount && fseek(f, (long)strtabShdr->sh_offset, SEEK_SET) == 0
      && fread(strtab, 1, strtabShdr->sh_size, f) == strtabShdr->sh_size;
  fclose(f);
  free(shdrs);
  if (!ok) {
    free(syms);
    free(strtab);
    return;
  }

  hzstd_profiling_elf_symtab_builder_reserve(builder, symCount);
  for (size_t i = 0; i < symCount; i++) {
    // STT_FUNC only -- data symbols, section symbols, etc. aren't call sites
    // and would only pollute the nearest-address-below search below.
    if (ELF64_ST_TYPE(syms[i].st_info) != STT_FUNC) {
      continue;
    }
    if (syms[i].st_value == 0) {
      continue;
    }
    if (syms[i].st_name == 0 || syms[i].st_name >= strtabSize) {
      continue;
    }
    // Each ELF string table entry is itself NUL-terminated (that's the
    // format), so this copies exactly the bytes needed -- including the NUL
    // -- into a buffer that outlives `strtab` (freed right after this loop).
    const char *rawName = strtab + syms[i].st_name;
    size_t nameLen = strlen(rawName);
    char *nameBuf = malloc(nameLen + 1);
    memcpy(nameBuf, rawName, nameLen + 1);

    hzstd_profiling_elf_symbol_t *entry = &builder->table[builder->count++];
    entry->address = base + syms[i].st_value;
    entry->size = syms[i].st_size;
    entry->name = nameBuf;
  }
  free(syms);
  free(strtab);
}

static int hzstd_profiling_collect_module_symbols(struct dl_phdr_info *info, size_t size, void *data)
{
  (void)size;
  hzstd_profiling_elf_symtab_builder_t *builder = data;

  if (info->dlpi_name == NULL || info->dlpi_name[0] == '\0') {
    // Main executable: dl_iterate_phdr reports it with an empty name --
    // /proc/self/exe is the reliable way to get an openable path for it.
    char exePath[4096];
    ssize_t pathLen = readlink("/proc/self/exe", exePath, sizeof(exePath) - 1);
    if (pathLen <= 0) {
      return 0;
    }
    exePath[pathLen] = '\0';
    hzstd_profiling_parse_elf_module_symbols(exePath, (uintptr_t)info->dlpi_addr, builder);
  }
  else {
    hzstd_profiling_parse_elf_module_symbols(info->dlpi_name, (uintptr_t)info->dlpi_addr, builder);
  }
  return 0; // keep going -- every loaded module, not just the main one
}

static void hzstd_profiling_build_elf_symtab(void)
{
  g_elf_symtab_init_done = true; // only ever try once, even on failure

  // Also populates g_dwarf_module_base/extent if the DWARF line table hasn't
  // been built yet -- harmless and idempotent to call twice (see
  // hzstd_profiling_find_main_module), and hzstd_profiling_resolve_sourceloc
  // needs that base address regardless of init order. Unlike the symbol
  // table below, source-location lookups stay restricted to the main
  // executable -- shared libraries essentially never ship DWARF .debug_line
  // for a naive nearest-address search to use.
  dl_iterate_phdr(hzstd_profiling_find_main_module, NULL);

  // Most samples in a graphics-heavy app land in shared libraries (the
  // windowing/GPU stack, libc, ...), not the main executable -- restricting
  // the fast path to the main module (as a first version of this did) meant
  // it missed for the large majority of unique frames, silently falling back
  // to the ~2ms/call libunwind path for almost everything and barely moving
  // the needle on total postprocessing time. Iterating every loaded module
  // and merging their symbols (as absolute addresses) into one table fixes
  // that: the fast path can now answer for any address in any loaded image
  // that still has a symbol table, which is the common case even for
  // libraries that ship stripped down to .dynsym only.
  hzstd_profiling_elf_symtab_builder_t builder = { 0 };
  dl_iterate_phdr(hzstd_profiling_collect_module_symbols, &builder);

  qsort(builder.table, builder.count, sizeof(hzstd_profiling_elf_symbol_t), hzstd_profiling_elf_symbol_compare);

  g_elf_symtab = builder.table;
  g_elf_symtab_count = builder.count;
}

// Binary search for the nearest function symbol at-or-below `address`
// (`address` is compared directly against the table's absolute runtime
// addresses -- see hzstd_profiling_build_elf_symtab). Returns NULL if none
// matches -- either no loaded module's symbol table covers this address at
// all, or `address` falls past the end of the nearest real symbol below it
// (a genuine gap, e.g. padding).
static const char *hzstd_profiling_lookup_elf_symbol(void *address)
{
  if (!g_elf_symtab_init_done) {
    hzstd_profiling_build_elf_symtab();
  }
  if (g_elf_symtab_count == 0) {
    g_elf_symtab_fast_misses++;
    return NULL;
  }

  Elf64_Addr target = (Elf64_Addr)(uintptr_t)address;
  size_t lo = 0, hi = g_elf_symtab_count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_elf_symtab[mid].address <= target) {
      lo = mid + 1;
    }
    else {
      hi = mid;
    }
  }
  if (lo == 0) {
    g_elf_symtab_fast_misses++;
    return NULL;
  }

  hzstd_profiling_elf_symbol_t *match = &g_elf_symtab[lo - 1];
  if (match->size > 0 && target >= match->address + match->size) {
    g_elf_symtab_fast_misses++;
    return NULL;
  }
  g_elf_symtab_fast_hits++;
  return match->name;
}

// Resolve the function name belonging to `address` via libunwind's
// address-space API (works on a raw saved PC, no live unwind cursor needed) and
// demangle it into a clean display name.
//
// `isLeaf` distinguishes the innermost frame (whose pc is the actual suspended
// instruction) from every caller frame above it (whose pc is a *return address*
// — the instruction right after the `call`, which may belong to the next
// line/sequence entirely, or even sit exactly on a sequence boundary). The
// standard fix every unwinder/symbolizer applies is to look up `pc - 1` for
// those, so the lookup lands on the call instruction itself rather than
// whatever follows it.
static hzstd_profiling_frame_t hzstd_profiling_resolve_frame(void *address, bool isLeaf)
{
  void *lookupAddress = isLeaf ? address : (void *)((uintptr_t)address - 1);

  hzstd_allocator_t allocator = hzstd_make_heap_allocator();
  hzstd_str_t name = HZSTD_STRING(NULL, 0);

  double nameStartedAt = hzstd_time_now();

  // Fast path: our own pre-sorted ELF .symtab table -- see the big comment
  // above hzstd_profiling_lookup_elf_symbol for why this exists (measured:
  // the slow path below was 76% of total postprocessing time on a real
  // session). Falls through to that slow, libunwind-based path only when
  // this misses (address outside the main module, or genuinely not in
  // .symtab), so resolution quality for those cases is unchanged from
  // before -- this only removes the ~2ms/call cost for the common case.
  const char *fastRawName = hzstd_profiling_lookup_elf_symbol(lookupAddress);
  if (fastRawName != NULL) {
    hzstd_demangle_result_t demangled = hzstd_demangle(allocator, fastRawName);
    name = demangled.success ? hzstd_demangle_display(allocator, &demangled)
                             : hzstd_str_from_shown_cstr(allocator, fastRawName);
  }
  else {
    char rawName[4096];
    unw_word_t offset;
    if (hzstd_profiling_safe_get_proc_name_by_ip((unw_word_t)lookupAddress, rawName, sizeof(rawName), &offset) == 0) {
      hzstd_demangle_result_t demangled = hzstd_demangle(allocator, rawName);
      name = demangled.success ? hzstd_demangle_display(allocator, &demangled)
                               : hzstd_str_from_shown_cstr(allocator, rawName);
    }
  }

  g_postprocess_name_resolve_time_total_ns += (hzstd_time_now() - nameStartedAt) * 1e9;

  double sourcelocStartedAt = hzstd_time_now();
  hzstd_source_location_t sourceloc = hzstd_profiling_resolve_sourceloc(lookupAddress);
  g_postprocess_sourceloc_time_total_ns += (hzstd_time_now() - sourcelocStartedAt) * 1e9;

  return (hzstd_profiling_frame_t) {
    .address = address,
    .name = name,
    .sourceloc = sourceloc,
  };
}

#elif defined(HAZE_PLATFORM_WIN32)

// ── dbghelp source-location + symbol resolution ─────────────────────────────
//
// Unlike Linux, Windows debug info (PDB) is already indexed by dbghelp, so
// there is no need for a hand-rolled .debug_line reader here: SymFromAddrW and
// SymGetLineFromAddrW64 do the equivalent of the libunwind+dwarfline path above.
// This mirrors what the panic handler in hzstd_platform_win32.c already does
// for crash stacktraces.

#define HZSTD_PROFILING_SYM_BUF_SIZE (sizeof(SYMBOL_INFOW) + MAX_SYM_NAME * sizeof(wchar_t))

static bool g_profiling_sym_initialized = false;

// See hzstd_profiling_resolve_frame's Linux counterpart above for why `isLeaf`
// matters: caller frames hold a return address, so the lookup is offset by one
// byte to land back on the call instruction itself.
static hzstd_profiling_frame_t hzstd_profiling_resolve_frame(void *address, bool isLeaf)
{
  void *lookupAddress = isLeaf ? address : (void *)((uintptr_t)address - 1);

  if (!g_profiling_sym_initialized) {
    if (!SymInitializeW(GetCurrentProcess(), NULL, TRUE)) {
      fprintf(stderr, "Warning: SymInitialize failed, profiling symbol names and source locations will be unavailable.\n");
    }
    g_profiling_sym_initialized = true;
  }

  hzstd_allocator_t allocator = hzstd_make_heap_allocator();
  hzstd_str_t name = HZSTD_STRING(NULL, 0);
  HANDLE hProcess = GetCurrentProcess();

  _Alignas(SYMBOL_INFOW) char symbolBuffer[HZSTD_PROFILING_SYM_BUF_SIZE];
  PSYMBOL_INFOW pSym = (PSYMBOL_INFOW)symbolBuffer;
  pSym->SizeOfStruct = sizeof(SYMBOL_INFOW);
  pSym->MaxNameLen = MAX_SYM_NAME;
  DWORD64 displacement = 0;
  if (SymFromAddrW(hProcess, (DWORD64)(uintptr_t)lookupAddress, &displacement, pSym)) {
    size_t mangledLength = 0;
    char* mangled = hzstd_win_utf8(pSym->Name, &mangledLength);
    if (mangled) {
      hzstd_demangle_result_t demangled = hzstd_demangle(allocator, mangled);
      name = demangled.success ? hzstd_demangle_display(allocator, &demangled)
                               : hzstd_str_from_cstr_dup(allocator, mangled);
      free(mangled);
    }
  }

  hzstd_source_location_t sourceloc = { ._filename = HZSTD_STRING(NULL, 0), ._line = 0, ._column = 0 };
  IMAGEHLP_LINEW64 lineInfo;
  lineInfo.SizeOfStruct = sizeof(IMAGEHLP_LINEW64);
  DWORD lineDisp = 0;
  if (SymGetLineFromAddrW64(hProcess, (DWORD64)(uintptr_t)lookupAddress, &lineDisp, &lineInfo)) {
    size_t fileLength = 0;
    char* file = hzstd_win_utf8(lineInfo.FileName, &fileLength);
    if (file) {
      sourceloc._filename = hzstd_str_from_cstr_dup(allocator, file);
      free(file);
    }
    sourceloc._line = (hzstd_int_t)lineInfo.LineNumber;
  }

  return (hzstd_profiling_frame_t) {
    .address = address,
    .name = name,
    .sourceloc = sourceloc,
  };
}

#endif

// `frames` (the deduplicated table of every unique call site seen this
// session) is built incrementally while interning, one newly-seen address at
// a time, the exact same shape of problem `samples` already had: a real
// session can intern many thousands of distinct addresses, and a doubling,
// copy-on-grow hzstd_dynamic_array_t would recopy its entire accumulated
// table on every regrowth -- exactly the "Repeated allocation of very large
// block" GC warning that pattern trips (confirmed: this array, starting at
// capacity 64 and doubling from there, was the actual source of that warning
// in real sessions). Same fix as hzstd_profiling_sample_chunk_t: a
// fixed-size, append-only chunk list, converted into one exactly-sized
// contiguous array only once, at the very end, when the final count is
// finally known (see the end of hzstd_profiling_end). Unlike
// hzstd_profiling_sample_chunk_t::entries, `entries` here is a plain inline
// array in a normally-scanned allocation, not a separate unscanned one -- each
// hzstd_profiling_frame_t holds real, followable GC pointers (name,
// sourceloc's filename) that the collector must be able to see.
#define HZSTD_PROFILING_FRAME_CHUNK_CAPACITY 256

typedef struct hzstd_profiling_frame_chunk_t {
  struct hzstd_profiling_frame_chunk_t *next;
  size_t count;
  hzstd_profiling_frame_t entries[HZSTD_PROFILING_FRAME_CHUNK_CAPACITY];
} hzstd_profiling_frame_chunk_t;

typedef struct {
  hzstd_profiling_frame_chunk_t *head;
  hzstd_profiling_frame_chunk_t *tail;
  size_t count; // total entries across every chunk
} hzstd_profiling_frame_table_t;

// Accelerates hzstd_profiling_intern_frame's address -> index lookup. Without
// this, interning is a linear scan over every already-interned frame, and
// since every single (sample, stack-position) pair in the whole session does
// one such lookup -- up to HZSTD_MAX_FRAMES times per sample, hundreds of
// thousands of samples per session -- against a table that itself grows into
// the tens of thousands of unique frames, that scan dominates postprocessing
// time completely (confirmed: the O(n) scan, not unwinding itself, was the
// actual bottleneck behind multi-minute postprocessing on a real session).
// A plain open-addressing hash table (linear probing) turns that into O(1)
// amortized. Deliberately malloc'd, not GC-heap: keys are raw code addresses
// and values are plain indices, so the collector never needs to trace
// anything in here, and it's discarded the moment postprocessing finishes.
typedef struct {
  void **keys; // NULL = empty slot; a real captured PC is never address 0
  size_t *values; // index into the parallel hzstd_profiling_frame_table_t
  size_t capacity; // always a power of two
  size_t count;
} hzstd_profiling_frame_index_t;

// Bit-mixing finalizer (the MurmurHash3 64-bit finalizer) -- cheap and gives
// good avalanche behavior for pointer-shaped keys, which tend to share long
// common prefixes/alignment-driven low bits that a naive `addr & mask` hash
// would collide on constantly.
static uint64_t hzstd_profiling_hash_ptr(void *p)
{
  uint64_t h = (uint64_t)(uintptr_t)p;
  h ^= h >> 33;
  h *= 0xff51afd7ed558ccdULL;
  h ^= h >> 33;
  h *= 0xc4ceb9fe1a85ec53ULL;
  h ^= h >> 33;
  return h;
}

static void hzstd_profiling_frame_index_init(hzstd_profiling_frame_index_t *index, size_t minCapacity)
{
  index->capacity = 64;
  while (index->capacity < minCapacity) {
    index->capacity <<= 1;
  }
  index->keys = calloc(index->capacity, sizeof(void *));
  index->values = malloc(index->capacity * sizeof(size_t));
  index->count = 0;
  if (!index->keys || !index->values) {
    hzstd_panic("Failed to allocate profiling frame index");
  }
}

static void hzstd_profiling_frame_index_free(hzstd_profiling_frame_index_t *index)
{
  free(index->keys);
  free(index->values);
  index->keys = NULL;
  index->values = NULL;
}

// Inserts a key known not to already be present, without checking the load
// factor -- used both for real inserts (which check the load factor first,
// see hzstd_profiling_frame_index_insert) and for rehashing into a freshly
// grown table (where every key is by definition not yet present in the new
// table).
static void hzstd_profiling_frame_index_insert_unchecked(hzstd_profiling_frame_index_t *index, void *key, size_t value)
{
  size_t mask = index->capacity - 1;
  size_t slot = (size_t)(hzstd_profiling_hash_ptr(key) & mask);
  while (index->keys[slot] != NULL) {
    slot = (slot + 1) & mask;
  }
  index->keys[slot] = key;
  index->values[slot] = value;
  index->count++;
}

static void hzstd_profiling_frame_index_grow(hzstd_profiling_frame_index_t *index)
{
  hzstd_profiling_frame_index_t grown;
  hzstd_profiling_frame_index_init(&grown, index->capacity * 2);
  for (size_t i = 0; i < index->capacity; i++) {
    if (index->keys[i] != NULL) {
      hzstd_profiling_frame_index_insert_unchecked(&grown, index->keys[i], index->values[i]);
    }
  }
  hzstd_profiling_frame_index_free(index);
  *index = grown;
}

// Returns true and writes *outValue if `key` is already present.
static bool hzstd_profiling_frame_index_find(hzstd_profiling_frame_index_t *index, void *key, size_t *outValue)
{
  size_t mask = index->capacity - 1;
  size_t slot = (size_t)(hzstd_profiling_hash_ptr(key) & mask);
  while (index->keys[slot] != NULL) {
    if (index->keys[slot] == key) {
      *outValue = index->values[slot];
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

static void hzstd_profiling_frame_index_insert(hzstd_profiling_frame_index_t *index, void *key, size_t value)
{
  // Keep the load factor under 70% for short probe sequences.
  if ((index->count + 1) * 10 >= index->capacity * 7) {
    hzstd_profiling_frame_index_grow(index);
  }
  hzstd_profiling_frame_index_insert_unchecked(index, key, value);
}

// Diagnostics for hzstd_profiling_end's postprocessing loop -- answers
// "where did postprocessing time actually go" the same way the existing
// perf_* fields on hzstd_profiling_context_t answer that for the *capture*
// phase. File-scope rather than threaded through every function signature
// down here since postprocessing is always single-threaded and sequential;
// reset at the start of each hzstd_profiling_end call, read back and
// printed at the end.
static double g_postprocess_read_time_total_ns = 0;
static double g_postprocess_resolve_frame_time_total_ns = 0;
static uint64_t g_postprocess_resolve_frame_count = 0;

// Intern `address` into `frames`, deduplicating by instruction pointer (the
// same function hit by many samples must only be resolved/stored once), and
// return its index. See hzstd_profiling_resolve_frame for what `isLeaf` is
// for.
//
// BUG THIS FIXES: the dedup key used to be the raw, unadjusted `address`,
// with `isLeaf` only consulted the FIRST time that address was seen (the
// cache-hit path above returned the existing index without looking at
// isLeaf again at all). hzstd_profiling_resolve_frame resolves a caller
// frame (isLeaf=false) at `address - 1`, not `address` -- so the exact same
// raw return address, seen once as a leaf (some sample's currently-
// executing instruction happens to be numerically identical to another
// call site's return address -- not rare in a large binary) and once as a
// caller, would resolve correctly on whichever occurrence got interned
// first and then silently reuse THAT resolution -- name and source
// location both -- for every later occurrence of the same raw address,
// regardless of whether it actually needed the -1 adjustment. Confirmed:
// this is exactly what produced a frame whose resolved name belonged to
// one function while its resolved source line belonged to another,
// unrelated one. Fixed by keying the dedup cache on the ALREADY-ADJUSTED
// lookup address (what actually gets resolved) instead of the raw one --
// two occurrences of the same raw PC that need different isLeaf treatment
// now correctly land in two different cache entries, each resolved
// against the correct address; two occurrences that agree on isLeaf-ness
// (the overwhelmingly common case) still collapse into one cache entry,
// unchanged.
static size_t hzstd_profiling_intern_frame(hzstd_profiling_frame_table_t *frames,
                                           hzstd_profiling_frame_index_t *frameIndex,
                                           void *address,
                                           bool isLeaf)
{
  void *lookupAddress = isLeaf ? address : (void *)((uintptr_t)address - 1);

  size_t existingIndex;
  if (hzstd_profiling_frame_index_find(frameIndex, lookupAddress, &existingIndex)) {
    return existingIndex;
  }

  if (!frames->tail || frames->tail->count == HZSTD_PROFILING_FRAME_CHUNK_CAPACITY) {
    hzstd_profiling_frame_chunk_t *chunk = hzstd_heap_allocate(sizeof(hzstd_profiling_frame_chunk_t), NULL);
    chunk->next = NULL;
    chunk->count = 0;
    if (frames->tail) {
      frames->tail->next = chunk;
    }
    else {
      frames->head = chunk;
    }
    frames->tail = chunk;
  }

  size_t newIndex = frames->count;
  double resolveStartedAt = hzstd_time_now();
  hzstd_profiling_frame_t frame = hzstd_profiling_resolve_frame(address, isLeaf);
  g_postprocess_resolve_frame_time_total_ns += (hzstd_time_now() - resolveStartedAt) * 1e9;
  g_postprocess_resolve_frame_count++;
  frames->tail->entries[frames->tail->count++] = frame;
  frames->count++;
  hzstd_profiling_frame_index_insert(frameIndex, lookupAddress, newIndex);
  return newIndex;
}

// Turn one raw sample (bare addresses) into a postprocessed sample (interned
// frame indices into `resultFrames`, innermost first, same order libunwind
// walked them in).
static hzstd_profiling_sample_t hzstd_profiling_build_sample(hzstd_profiling_frame_table_t *resultFrames,
                                                             hzstd_profiling_frame_index_t *frameIndex,
                                                             hzstd_profiling_raw_sample_t raw,
                                                             hzstd_int_t thread)
{
  hzstd_dynamic_array_t *frameIndices
      = HZSTD_DYNAMIC_ARRAY_CREATE(hzstd_make_heap_allocator(), hzstd_int_t, raw.depth, NULL);

  for (uint16_t i = 0; i < raw.depth; i++) {
    hzstd_int_t index = (hzstd_int_t)hzstd_profiling_intern_frame(resultFrames, frameIndex, raw.pcs[i], i == 0);
    HZSTD_DYNAMIC_ARRAY_PUSH(frameIndices, index);
  }

  return (hzstd_profiling_sample_t) {
    .timestamp = raw.timestamp,
    .sampling_duration = raw.sampling_duration,
    .frames = frameIndices,
    .truncated = raw.truncated,
    .lost_before = (hzstd_int_t)raw.lost_before,
    .thread = thread,
    .cpu = raw.cpu_ticks != 0 ? (double)raw.cpu_ticks * hzstd_cpu_seconds_per_tick() : -1.0,
  };
}

// By thread, then time; equal times keep their order (the merge sort is
// stable): a run that ends and the next that begins at the same instant stay
// in the order they happened.
static void hzstd_profiling_sort_sched_events(hzstd_dynamic_array_t *events)
{
  size_t n = hzstd_dynamic_array_size(events);
  if (n < 2) {
    return;
  }
  hzstd_profiling_sched_event_t *a = (hzstd_profiling_sched_event_t *)events->buffer;
  hzstd_profiling_sched_event_t *tmp = malloc(n * sizeof(hzstd_profiling_sched_event_t));
  if (tmp == NULL) {
    hzstd_trap_ccstr("Out of memory sorting the scheduler's record");
  }
  for (size_t width = 1; width < n; width *= 2) {
    for (size_t lo = 0; lo < n; lo += 2 * width) {
      size_t mid = lo + width < n ? lo + width : n;
      size_t hi = lo + 2 * width < n ? lo + 2 * width : n;
      size_t i = lo, j = mid, k = lo;
      while (i < mid && j < hi) {
        bool takeRight = a[j].thread < a[i].thread || (a[j].thread == a[i].thread && a[j].time < a[i].time);
        tmp[k++] = takeRight ? a[j++] : a[i++];
      }
      while (i < mid) {
        tmp[k++] = a[i++];
      }
      while (j < hi) {
        tmp[k++] = a[j++];
      }
    }
    memcpy(a, tmp, n * sizeof(hzstd_profiling_sched_event_t));
  }
  free(tmp);
}

hzstd_profiling_result_t hzstd_profiling_end(hzstd_profiling_context_t *context)
{
#ifdef HAZE_PLATFORM_LINUX
  if (atomic_load(&context->stop_reader)) {
    hzstd_panic_fmt("Profiling was already stopped");
  }

  // Stop the kernel from recording any more samples, then stop and join the
  // reader thread -- it does one final drain of whatever's left in the ring
  // (see hzstd_profiling_reader_thread) before exiting. No more captures can
  // be written to raw_samples_file once this returns; perf_addr_space/
  // perf_upt/the crash guard are still needed further down though, since
  // unwinding every capture now happens as part of postprocessing below, not
  // on a background thread -- see the big comment on
  // hzstd_profiling_context_t::raw_samples_file.
  ioctl(context->perf_fd, PERF_EVENT_IOC_DISABLE, 0);
  atomic_store(&context->stop_reader, true);
  pthread_join(context->reader_thread, NULL);

  munmap(context->perf_mmap_base, context->perf_mmap_len);
  close(context->perf_fd);
#elif defined(HAZE_PLATFORM_WIN32)
  if (atomic_load(&context->stop_scheduler) || atomic_load(&context->stop_stackwalker)) {
    hzstd_panic_fmt("Profiling was already stopped");
  }

  // First stop the scheduler and wait for it.
  atomic_store(&context->stop_scheduler, true);
  WaitForSingleObject(context->scheduler_thread, INFINITE);
  CloseHandle(context->scheduler_thread);

  // Now that no more samples are scheduled, stop and join the stackwalker
  atomic_store(&context->stop_stackwalker, true);
  hzstd_trigger_semaphore(context->stackwalker_trigger_semaphore);
  WaitForSingleObject(context->stackwalker_thread, INFINITE);
  CloseHandle(context->stackwalker_thread);
  CloseHandle(context->profiled_thread_handle);
#endif

  hzstd_pop_memory_instrumentation(context->prevMemoryInstrumentationState);

  // The scheduler's record, on the samples' timeline, with the kernel's
  // switch records of the profiled thread (Linux), each thread's events in
  // time order.
  hzstd_profiling_result_t timeline = { 0 };
  hzstd_sched_trace_end(&timeline, context->timelineRef);
#ifdef HAZE_PLATFORM_LINUX
  for (size_t i = 0; i < context->os_switch_count; i++) {
    const hzstd_profiling_os_switch_t *sw = &context->os_switches[i];
    hzstd_profiling_sched_event_t event = {
      .thread = context->haze_thread,
      .time = (double)((int64_t)sw->time_ns - (int64_t)context->perf_time_ref_ns) / 1e9,
      .kind = sw->out ? HZSTD_SCHED_EVENT_OS_OUT : HZSTD_SCHED_EVENT_OS_IN,
      .task = 0,
      .reason = sw->out && sw->preempted ? 1 : 0,
      .cpu = -1.0,
    };
    HZSTD_DYNAMIC_ARRAY_PUSH(timeline.schedEvents, event);
  }
  free(context->os_switches);
  context->os_switches = NULL;
  context->os_switch_count = context->os_switch_capacity = 0;
#endif
  hzstd_profiling_sort_sched_events(timeline.schedEvents);

  // Taken right here, not after the postprocessing below -- sampling has
  // truly stopped by this point (the reader thread, and on Windows the
  // scheduler/stackwalker threads, are joined), but unwinding and symbol/
  // line resolution over every captured sample can itself take a
  // non-trivial amount of wall time on a large session -- on Linux in
  // particular, *all* of that work now happens below, not on a background
  // thread during the session (see the big comment on
  // hzstd_profiling_context_t::raw_samples_file). Measuring the session's
  // duration after that work instead of before it would fold postprocessing
  // time into "session duration", silently deflating the achieved-rate
  // calculation below.
  double stopTime = hzstd_time_now();

  // No producer is left, so this final drain is not racing anything: pick up
  // whatever the stackwalker wrote but never got a chance to hand to
  // `samples` before the loop exited. On Linux this ring (ring_buffer/
  // ring_push) is unused -- captures go straight to raw_samples_file instead
  // -- so this is a harmless no-op there; still load-bearing for Windows,
  // which captures samples differently (see hzstd_profiling_drain_ring).
  hzstd_profiling_drain_ring(context);
  if (context->ring_dropped_count > 0) {
    fprintf(stderr,
            "Warning: profiling dropped %zu sample(s) because the internal "
            "buffer filled up "
            "faster than it could be drained\n",
            context->ring_dropped_count);
  }
#ifdef HAZE_PLATFORM_LINUX
  // See the big comment on perf_lost_count: a nonzero count here means the
  // *kernel's* own ring buffer overflowed because the reader thread wasn't
  // draining/unwinding fast enough to keep up with what was actually being
  // captured -- a real bottleneck in our own processing, not the profiled
  // program running slowly, and not the same thing as ring_dropped_count
  // above (that ring only ever holds already-unwound samples). A nonzero
  // throttle count means the kernel's own CPU-time safety net
  // (kernel.perf_cpu_time_max_percent) was actively cutting the rate down
  // below whatever was requested.
  if (context->perf_lost_count > 0 || context->perf_throttle_count > 0) {
    fprintf(stderr,
            "Warning: profiling lost %llu sample(s) to kernel ring buffer "
            "overflow (reader thread couldn't keep up) and was throttled %llu "
            "time(s) by kernel.perf_cpu_time_max_percent (%llu unthrottle "
            "event(s)) -- the achieved rate below may be far lower than what "
            "the kernel actually tried to deliver.\n",
            (unsigned long long)context->perf_lost_count,
            (unsigned long long)context->perf_throttle_count,
            (unsigned long long)context->perf_unthrottle_count);
  }
  if (context->raw_samples_write_failed) {
    fprintf(stderr,
            "Warning: profiling dropped %llu sample(s) because writing to "
            "its temp file on disk failed (most likely the disk filling up "
            "-- see hzstd_profiling_create_raw_samples_file) -- results "
            "below only cover the portion captured before that point.\n",
            (unsigned long long)context->raw_samples_dropped_count);
  }
  // Diagnostics for the reader thread's own promptness -- purely about
  // keeping up with the kernel's ring buffer (a cheap raw-bytes copy per
  // sample, see hzstd_profiling_drain_perf_ring), not unwinding: that now
  // happens entirely during postprocessing below, and is reported there
  // instead once it's actually known.
  if (context->perf_drain_call_count > 0) {
    fprintf(stderr,
            "Profiling reader wakeups: %llu real event(s), %llu 100ms "
            "timeout(s) (a high timeout count means wakeup_events isn't "
            "triggering promptly on this system -- draining is really only "
            "happening on that ~100ms cadence). %llu drain call(s), largest "
            "single drain processed %llu sample(s). Ring buffer: %zu "
            "bytes.\n",
            (unsigned long long)context->perf_poll_event_count,
            (unsigned long long)context->perf_poll_timeout_count,
            (unsigned long long)context->perf_drain_call_count,
            (unsigned long long)context->perf_max_samples_per_drain,
            context->perf_actual_ring_bytes);
  }
#endif
  free(context->ring_buffer);
  context->ring_buffer = NULL;

  // Report what actually happened, not what was nominally requested: on
  // Linux in particular, context->sampling_rate_hz is deliberately far higher
  // than what ever gets delivered (see hzstd_profiling_start) -- the kernel's
  // own CPU-time throttle decides the real rate continuously based on actual
  // per-sample cost. profiling.hz's off-cpu-gap detection (buildCpuProfile)
  // depends on this being the *achieved* rate to correctly tell "normal gap
  // between real samples" apart from "the thread wasn't running"; reporting
  // the nominal request instead would badly miscalibrate that threshold
  // whenever the two diverge.
  double sessionDurationSeconds = stopTime - context->session_start_time;
  int achievedRateHz = context->sampling_rate_hz;
  if (context->sample_count > 0 && sessionDurationSeconds > 0.0) {
    achievedRateHz = (int)(((double)context->sample_count / sessionDurationSeconds) + 0.5);
  }

  // Heavy lifting happens here, now that sampling is fully stopped: intern
  // every unique instruction pointer into a resolved frame table, and turn
  // each raw sample into a list of indices into that table. Symbol/line
  // resolution only happens once per *unique* address, but on a large,
  // complex session that can still take real, visible time -- and until now,
  // nothing about this ever reached the terminal before the whole call
  // returned (Haze's fmt.print/println, like the plain fwrite(stdout) they
  // compile down to, never flushed -- see hzstd_print_str_stdout -- so a
  // fully-buffered stdout, e.g. anything other than a raw TTY, would just
  // silently sit on "Profiling stopped ... postprocessing..." until this
  // function finally returned). Printed with explicit fflush calls below so
  // progress is visible as it happens instead of arriving all at once.
#ifdef HAZE_PLATFORM_LINUX
  fprintf(stdout,
          "Postprocessing %zu sample(s) (%llu lost, %llu throttle event(s), "
          "~%d Hz achieved)...\n",
          context->sample_count,
          (unsigned long long)context->perf_lost_count,
          (unsigned long long)context->perf_throttle_count,
          achievedRateHz);
#else
  // There is no perf ring buffer on this platform -- samples are captured
  // directly by the stackwalker thread -- so there is no lost/throttle
  // count to report here.
  fprintf(stdout, "Postprocessing %zu sample(s) (~%d Hz achieved)...\n", context->sample_count, achievedRateHz);
#endif
  fflush(stdout);

  g_postprocess_read_time_total_ns = 0;
  g_postprocess_resolve_frame_time_total_ns = 0;
  g_postprocess_resolve_frame_count = 0;
#ifdef HAZE_PLATFORM_LINUX
  g_elf_symtab_fast_hits = 0;
  g_elf_symtab_fast_misses = 0;
  g_postprocess_name_resolve_time_total_ns = 0;
  g_postprocess_sourceloc_time_total_ns = 0;
#endif

  hzstd_allocator_t allocator = hzstd_make_heap_allocator();

  hzstd_profiling_frame_table_t frameTable = { 0 };
  hzstd_profiling_frame_index_t frameIndex;
  hzstd_profiling_frame_index_init(&frameIndex, 64);
  hzstd_dynamic_array_t *samples = HZSTD_DYNAMIC_ARRAY_CREATE(
      allocator, hzstd_profiling_sample_t, context->sample_count, "hzstd_profiling_sample_t");

  size_t processedCount = 0;
  double lastProgressPrintTime = 0.0;

  // Re-renders the "N / total" counter, but throttled to a fixed cadence
  // rather than every single sample -- otherwise the progress reporting
  // itself would add a fflush-per-sample cost on a session with tens of
  // thousands of samples, exactly the kind of self-inflicted slowdown this
  // whole rewrite is trying to get away from. force=true always prints
  // (used for the final, 100% line), regardless of cadence.
#define HZSTD_PROFILING_REPORT_PROGRESS(force)                                                                         \
  do {                                                                                                                 \
    double __hz_now = hzstd_time_now();                                                                                \
    if ((force) || __hz_now - lastProgressPrintTime >= 0.05) {                                                         \
      fprintf(stdout,                                                                                                  \
              "\r  unwinding sample %zu / %zu (%zu unique frame(s))",                                                  \
              processedCount,                                                                                          \
              context->sample_count,                                                                                   \
              frameTable.count);                                                                                       \
      fflush(stdout);                                                                                                  \
      lastProgressPrintTime = __hz_now;                                                                                \
    }                                                                                                                  \
  } while (0)

#ifdef HAZE_PLATFORM_LINUX
  // Sequentially read back every capture this session wrote to disk (see the
  // big comment on raw_samples_file) and unwind + resolve it right here --
  // this is the same "capture fast now, interpret from a file afterward"
  // split perf record/perf script use, just with the interpretation step
  // done inline instead of via a separate `perf script` invocation.
  // stackScratch mirrors the reader thread's own scratch buffer: reused
  // across every capture, valid only for the duration of one unwind.
  uint8_t *stackScratch = malloc(context->perf_stack_size);
  if (!stackScratch) {
    hzstd_panic("Failed to allocate profiling stack-snapshot scratch buffer");
  }
  fseek(context->raw_samples_file, 0, SEEK_SET);
  uint64_t timeNs = 0, lostBefore = 0;
  hzstd_perf_sample_regs_t regs;
  for (;;) {
    double readStartedAt = hzstd_time_now();
    bool gotCapture
        = hzstd_profiling_read_raw_capture(context->raw_samples_file, &timeNs, &lostBefore, &regs, stackScratch);
    g_postprocess_read_time_total_ns += (hzstd_time_now() - readStartedAt) * 1e9;
    if (!gotCapture) {
      break;
    }
    hzstd_profiling_raw_sample_t raw;
    double unwindStartedAt = hzstd_time_now();
    hzstd_profiling_unwind_perf_sample(context, &regs, &raw);
    double unwindNs = (hzstd_time_now() - unwindStartedAt) * 1e9;
    context->perf_unwind_time_total_ns += unwindNs;
    if (unwindNs > context->perf_unwind_time_max_ns) {
      context->perf_unwind_time_max_ns = unwindNs;
    }
    context->perf_unwind_count++;

    raw.timestamp = (double)((int64_t)timeNs - (int64_t)context->perf_time_ref_ns) / 1e9;
    raw.lost_before = lostBefore;

    hzstd_profiling_sample_t sample = hzstd_profiling_build_sample(&frameTable, &frameIndex, raw, context->haze_thread);
    HZSTD_DYNAMIC_ARRAY_PUSH(samples, sample);
    processedCount++;
    HZSTD_PROFILING_REPORT_PROGRESS(processedCount == context->sample_count);
  }
  free(stackScratch);
  fclose(context->raw_samples_file);
  context->raw_samples_file = NULL;

  // Every capture is unwound now -- safe to tear down the remote-unwind
  // machinery and hand SIGSEGV/SIGBUS back to whatever was installed before
  // this session (see hzstd_profiling_start), normally hzstd_panic_handler.
  _Ux86_64_destroy_addr_space(context->perf_addr_space);
  _UPT_destroy(context->perf_upt);
  sigaction(SIGSEGV, &g_hzstd_perf_prev_segv_action, NULL);
  sigaction(SIGBUS, &g_hzstd_perf_prev_bus_action, NULL);
#elif defined(HAZE_PLATFORM_WIN32)
  for (hzstd_profiling_sample_chunk_t *chunk = context->samples_head; chunk != NULL; chunk = chunk->next) {
    for (size_t i = 0; i < chunk->count; i++) {
      hzstd_profiling_sample_t sample
          = hzstd_profiling_build_sample(&frameTable, &frameIndex, chunk->entries[i], context->haze_thread);
      HZSTD_DYNAMIC_ARRAY_PUSH(samples, sample);
      processedCount++;
      HZSTD_PROFILING_REPORT_PROGRESS(processedCount == context->sample_count);
    }
  }
  // Same reasoning as the memoryCapturesHead drop below: every raw sample
  // has now been read into `samples` above, so the chunk list itself (each
  // chunk embedding HZSTD_PROFILING_SAMPLE_CHUNK_CAPACITY raw, HZSTD_MAX_FRAMES-
  // deep-regardless-of-actual-depth samples) has no further use and would
  // otherwise sit alongside the resolved result for the rest of this
  // session's lifetime (see g_profiling_context at the end of this function).
  context->samples_head = NULL;
  context->samples_tail = NULL;
#endif
#undef HZSTD_PROFILING_REPORT_PROGRESS

  // Intern every captured allocation's raw PCs into the SAME frameTable/
  // frameIndex CPU samples just built above -- a function hit by both the
  // CPU sampler and an allocation call site is only ever symbol-resolved
  // once. Only collects frame-table indices here (mirroring
  // hzstd_profiling_build_sample's split for CPU samples); the actual
  // hzstd_stackframe_t entries are built in a second pass below, once
  // `frames` (the finished, contiguous, exactly-sized frame array) exists,
  // so there's no need for a separate random-access lookup into the
  // chunked frameTable. Must happen before frameIndex is freed just below.
  // See hzstd_trace_memory_impl for why this resolution used to happen
  // synchronously, on the allocating thread, on every single allocation,
  // instead of once here.
  //
  // internedMemoryCaptures (and every frameIndices buffer within it) is
  // PURELY transient scratch: fully consumed by the second pass just below,
  // which copies everything it needs out by value into `memoryInstrumentationFrames`
  // (the actual, long-lived, returned-to-Haze result) -- nothing here survives past
  // this function. On a session with hundreds of thousands of captures, allocating
  // each one as its own individually GC-tracked object (a hzstd_dynamic_array_t
  // control struct + its own separately-grown backing buffer, per capture) was
  // exactly the "huge number of small live objects" shape that makes conservative
  // Boehm mark-and-sweep slowest -- so this is allocated from a scratch arena
  // instead: one bump allocator over a handful of large chunks, freed as a whole
  // (well, made collectible as a whole -- see hzstd_arena_t's own doc comment) the
  // moment this function returns, rather than tracked as one GC object per capture.
  // Every hzstd_int_t[] here is a plain arena-allocated buffer, not a
  // hzstd_dynamic_array_t: the dynamic-array abstraction's backing buffer is always
  // heap/GC-allocated regardless of which allocator created the array (see
  // hzstd_dynamic_array_realloc_buffer in hzstd_array.c), so it can't actually route
  // through an arena here -- and there's no need for growable-array machinery at all
  // when raw.depth is already known upfront.
  typedef struct {
    hzstd_int_t *frameIndices; // hzstd_int_t[frameIndexCount], one per raw.pcs entry
    uint16_t frameIndexCount;
    double timestamp;
    size_t sizeBytes;
    hz_profiler_instrument_allocation_type allocationType;
    const char *dataType;
  } hzstd_profiling_memory_capture_interned_t;
  hzstd_arena_t *scratchArena
      = context->memoryCaptureCount > 0 ? hzstd_arena_create(HZSTD_ARENA_OPTIONS("Profiling postprocess scratch arena")) : NULL;
  hzstd_profiling_memory_capture_interned_t *internedMemoryCaptures = context->memoryCaptureCount > 0
      ? hzstd_arena_allocate(scratchArena,
                             context->memoryCaptureCount * sizeof(hzstd_profiling_memory_capture_interned_t))
      : NULL;
  size_t memoryFramesProcessed = 0;
  // Running total of every capture's depth, i.e. exactly how many
  // hzstd_stackframe_t the second pass below will produce in total -- knowing
  // it up front is what lets that pass carve all of them out of one block
  // instead of allocating per capture.
  size_t totalStackframeCount = 0;
  for (hzstd_profiling_memory_capture_chunk_t *chunk = context->memoryCapturesHead; chunk != NULL;
       chunk = chunk->next) {
    for (size_t i = 0; i < chunk->count; i++) {
      hzstd_memory_instrumentation_raw_frame_t raw = chunk->entries[i];
      hzstd_int_t *frameIndices
          = raw.depth > 0 ? hzstd_arena_allocate(scratchArena, raw.depth * sizeof(hzstd_int_t)) : NULL;
      for (uint16_t d = 0; d < raw.depth; d++) {
        // isLeaf is FALSE for every frame of an allocation capture, including
        // the innermost -- unlike a CPU sample, where pcs[0] really is the
        // interrupted instruction (see the sample loop above, which passes
        // i == 0).
        //
        // An allocation stack has no leaf pc at all. It comes from the
        // frame-pointer walk in hzstd_memory_instrumentation_capture_stack,
        // whose only source of addresses is `((void **)fp)[1]` -- the RETURN
        // address saved in each frame. So pcs[0] is already "the instruction
        // after the call", exactly like pcs[1..], and needs the same -1
        // adjustment before it is looked up.
        //
        // Passing d == 0 here resolved that first pc unadjusted, which put it
        // one instruction past the call it came from. Usually that only shifted
        // the reported LINE by one; where the call was the last instruction of
        // its line range -- or of the whole function -- it resolved into
        // whatever the line table describes next, naming a different function
        // entirely and producing an allocation stack that looked completely
        // plausible while pointing at code that allocates nothing.
        frameIndices[d] = (hzstd_int_t)hzstd_profiling_intern_frame(&frameTable, &frameIndex, raw.pcs[d], false);
      }
      internedMemoryCaptures[memoryFramesProcessed].frameIndices = frameIndices;
      internedMemoryCaptures[memoryFramesProcessed].frameIndexCount = raw.depth;
      internedMemoryCaptures[memoryFramesProcessed].timestamp = raw.timestamp;
      internedMemoryCaptures[memoryFramesProcessed].sizeBytes = raw.sizeBytes;
      internedMemoryCaptures[memoryFramesProcessed].allocationType = raw.allocationType;
      internedMemoryCaptures[memoryFramesProcessed].dataType = raw.dataType;
      memoryFramesProcessed++;
      totalStackframeCount += raw.depth;
    }
  }

  // Every raw capture has now been read and interned above; the chunk list
  // itself (potentially hundreds of MB -- each chunk embeds
  // HZSTD_PROFILING_MEMORY_CAPTURE_CHUNK_CAPACITY raw frames, each of which
  // carries a full HZSTD_MAX_FRAMES-deep `pcs` array regardless of that
  // capture's actual depth) has no further use. Drop every reference to it
  // so the GC can reclaim it now, in the middle of postprocessing, instead
  // of it sitting alongside the resolved result for the rest of this
  // function (frames/memoryInstrumentationFrames below) and, since nothing
  // ever cleared g_profiling_context either (see hzstd_profiling_start),
  // for the rest of the process's life after that.
  context->memoryCapturesHead = NULL;
  context->memoryCapturesTail = NULL;

  hzstd_profiling_frame_index_free(&frameIndex);
  if (context->sample_count > 0) {
    fprintf(stdout, "\n");
  }

  // Convert the frame chunk-list into one exactly-sized contiguous array --
  // see the big comment on hzstd_profiling_frame_chunk_t for why this avoids
  // the doubling-growth GC warning a plain dynamic array would trip here.
  hzstd_dynamic_array_t *frames
      = HZSTD_DYNAMIC_ARRAY_CREATE(allocator, hzstd_profiling_frame_t, frameTable.count, "hzstd_profiling_frame_t");
  for (hzstd_profiling_frame_chunk_t *chunk = frameTable.head; chunk != NULL; chunk = chunk->next) {
    for (size_t i = 0; i < chunk->count; i++) {
      HZSTD_DYNAMIC_ARRAY_PUSH(frames, chunk->entries[i]);
    }
  }

  // Second pass: turn each interned allocation capture into a real
  // hzstd_memory_instrumentation_frame_t, reading resolved frames straight
  // out of the now-finished `frames` array.
  //
  // Every capture needs its own hzstd_stacktrace_t, and a hzstd_stacktrace_t
  // holds a hzstd_dynamic_array_t of frames -- which, built the normal way,
  // is two GC allocations per capture (the control struct, plus a backing
  // buffer rounded up to HZSTD_DEFAULT_DYNAMIC_ARRAY_CAPACITY even for a
  // one-frame trace). At hundreds of thousands of captures that's a very
  // large number of small, long-lived objects: not just slow to allocate, but
  // slow *forever after*, because every subsequent collection has to mark all
  // of them individually.
  //
  // So all of it is carved out of two blocks instead -- one for every
  // stacktrace's control struct, one for every stackframe of every trace,
  // both sized exactly (totalStackframeCount was summed in the first pass
  // above) -- and each trace gets a borrowed view over its own slice via
  // hzstd_dynamic_array_init_borrowed. Two GC allocations for the whole
  // result rather than two per capture, less total memory than before (no
  // per-array minimum-capacity rounding), and the arrays still behave like
  // ordinary arrays to everything downstream, Haze included: should anything
  // ever push to one, it quietly copies itself out into an owned buffer
  // first (see hzstd_dynamic_array_realloc_buffer).
  //
  // Both blocks stay reachable for exactly as long as they must: every
  // element of the control-struct block is referenced by a
  // hzstd_stacktrace_t inside memoryInstrumentationFrames, and every slice of
  // the stackframe block is referenced by one of those control structs, so
  // the two die precisely when the returned result does. They must be
  // GC-scanned (plain hzstd_allocate, NOT the unscanned variant): stackframes
  // carry hzstd_str_t name/sourceloc pointers, and the control structs carry
  // buffer pointers.
  hzstd_stackframe_t *sharedStackframes = totalStackframeCount > 0
      ? hzstd_allocate(allocator, totalStackframeCount * sizeof(hzstd_stackframe_t), "hzstd_stackframe_t")
      : NULL;
  hzstd_dynamic_array_t *sharedStacktraceArrays = memoryFramesProcessed > 0
      ? hzstd_allocate(allocator, memoryFramesProcessed * sizeof(hzstd_dynamic_array_t), "hzstd_dynamic_array_t")
      : NULL;
  size_t stackframeCursor = 0;

  hzstd_dynamic_array_t *memoryInstrumentationFrames = HZSTD_DYNAMIC_ARRAY_CREATE(
      allocator, hzstd_memory_instrumentation_frame_t, memoryFramesProcessed, "hzstd_memory_instrumentation_frame_t");
  for (size_t i = 0; i < memoryFramesProcessed; i++) {
    hzstd_profiling_memory_capture_interned_t interned = internedMemoryCaptures[i];
    size_t depth = (size_t)interned.frameIndexCount;
    // NULL only when stack-trace recording was turned off for this session
    // (HAZE_PROFILE_MEMORY_STACKTRACES=0 -- see hzstd_trace_memory_impl),
    // which makes every capture depth 0 and the shared block unnecessary.
    // Spelled out rather than left to `sharedStackframes + 0` so it never
    // does arithmetic on a null pointer.
    hzstd_stackframe_t *traceStackframes = sharedStackframes ? sharedStackframes + stackframeCursor : NULL;
    for (size_t d = 0; d < depth; d++) {
      hzstd_int_t frameTableIndex = interned.frameIndices[d];
      hzstd_profiling_frame_t resolved
          = HZSTD_DYNAMIC_ARRAY_GET(frames, hzstd_profiling_frame_t, (size_t)frameTableIndex);
      traceStackframes[d] = (hzstd_stackframe_t) {
        .id = (size_t)frameTableIndex,
        .instructionPointer = resolved.address,
        .name = resolved.name,
        .sourceloc = resolved.sourceloc,
      };
    }
    stackframeCursor += depth;

    hzstd_dynamic_array_t *stackframes = &sharedStacktraceArrays[i];
    hzstd_dynamic_array_init_borrowed(
        stackframes, sizeof(hzstd_stackframe_t), traceStackframes, depth, "hzstd_stackframe_t");

    hzstd_memory_instrumentation_frame_t memFrame = {
      .stacktrace = (hzstd_stacktrace_t) { .frames = stackframes, .skip_n_frames = 0 },
      .timestamp = interned.timestamp,
      .sizeBytes = (hzstd_int_t)interned.sizeBytes,
      .allocationType = (hzstd_int_t)interned.allocationType,
      .dataType
      = interned.dataType ? HZSTD_STRING_FROM_CSTR(interned.dataType) : (hzstd_str_t) { .data = "", .length = 0 },
    };
    HZSTD_DYNAMIC_ARRAY_PUSH(memoryInstrumentationFrames, memFrame);
  }
  hzstd_assert(stackframeCursor == totalStackframeCount);
  if (context->memoryCaptureCount > 0) {
    fprintf(stdout,
            "Resolved %zu memory allocation stack trace(s) (%zu unique frame(s) total across CPU samples and "
            "allocations).\n",
            memoryFramesProcessed,
            frameTable.count);
    fflush(stdout);
  }

#ifdef HAZE_PLATFORM_LINUX
  if (context->perf_unwind_count > 0) {
    fprintf(stdout,
            "Postprocessing done: %zu sample(s), %zu unique frame(s) in "
            "%.2f ms total (avg %.1f us/sample unwind, max %.1f "
            "us/sample).\n"
            "  Breakdown: %.2f ms disk read, %.2f ms unwind, %.2f ms symbol "
            "resolution (%llu unique frame(s) actually resolved, avg %.1f "
            "us/frame; fast ELF-symtab path hit %llu/%llu).\n"
            "  Symbol resolution split: %.2f ms name resolution, %.2f ms "
            "source-location resolution.\n",
            context->sample_count,
            frameTable.count,
            (hzstd_time_now() - stopTime) * 1000.0,
            (context->perf_unwind_time_total_ns / 1e3) / (double)context->perf_unwind_count,
            context->perf_unwind_time_max_ns / 1e3,
            g_postprocess_read_time_total_ns / 1e6,
            context->perf_unwind_time_total_ns / 1e6,
            g_postprocess_resolve_frame_time_total_ns / 1e6,
            (unsigned long long)g_postprocess_resolve_frame_count,
            g_postprocess_resolve_frame_count > 0
                ? (g_postprocess_resolve_frame_time_total_ns / 1e3) / (double)g_postprocess_resolve_frame_count
                : 0.0,
            (unsigned long long)g_elf_symtab_fast_hits,
            (unsigned long long)(g_elf_symtab_fast_hits + g_elf_symtab_fast_misses),
            g_postprocess_name_resolve_time_total_ns / 1e6,
            g_postprocess_sourceloc_time_total_ns / 1e6);
  }
  else
#endif
  {
    fprintf(stdout,
            "Postprocessing done: %zu sample(s), %zu unique frame(s) in "
            "%.2f ms.\n",
            context->sample_count,
            frameTable.count,
            (hzstd_time_now() - stopTime) * 1000.0);
  }
  fflush(stdout);

  // Release the profiling session lock so a new session can be started.
  atomic_store(&g_hzstd_profiling_active, false);

  // g_profiling_context is otherwise never read after hzstd_profiling_start
  // sets it (it has no purpose beyond that assignment -- grep the file: it
  // is write-only), but leaving it set kept this entire context -- and
  // everything still reachable from it, including any raw chunk-list heads
  // this function didn't already null out above -- permanently GC-reachable
  // for the rest of the process's life, no matter how many more profiling
  // sessions start and stop after this one. Clearing it here is what
  // actually lets the GC reclaim a finished session's memory at all.
  if (g_profiling_context == context) {
    g_profiling_context = NULL;
  }

  return (hzstd_profiling_result_t) {
    .frames = frames,
    .samples = samples,
    .sampling_rate_hz = achievedRateHz,
    .memoryInstrumentationFrames = memoryInstrumentationFrames,
    .threads = timeline.threads,
    .tasks = timeline.tasks,
    .schedEvents = timeline.schedEvents,
  };
}