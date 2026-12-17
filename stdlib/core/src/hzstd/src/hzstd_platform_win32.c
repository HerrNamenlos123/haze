
// This file is conditionally imported in hzstd_main.c depending on platform!

// WARNING: windows.h MUST ALWAYS BE THE FIRST IMPORT!
#define WIN32_LEAN_AND_MEAN
#include <excpt.h>
#include <windows.h>

#include "../hzstd_types.h"
#include <synchapi.h>

#include <dbghelp.h>
#include <stdint.h>
#include <winnt.h>

#include "../include/hzstd_memory.h"
#include "../include/hzstd_platform.h"
#include "../include/hzstd_runtime.h"
#include "../include/hzstd_string.h"

#include <assert.h>
#include <malloc.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include <limits.h>
#include <minwinbase.h>
#include <psapi.h>
#include <shellapi.h> // CommandLineToArgvW

#include "../include/hzstd_win_utf16.h"

// ── Semaphore ────────────────────────────────────────────────────────────────
//
// hzstd_semaphore_t is opaque in hzstd_types.h -- its concrete layout (a
// win32 HANDLE) is private to this file, so callers only ever need the type
// layer plus this module's function pointer table, never knowing which
// platform is underneath.

struct hzstd_semaphore_t {
  HANDLE handle;
};

hzstd_semaphore_t* hzstd_create_semaphore(void)
{
  hzstd_semaphore_t* semaphore = malloc(sizeof(hzstd_semaphore_t));
  if (!semaphore) {
    return NULL;
  }
  semaphore->handle = CreateEventW(NULL, FALSE, FALSE, NULL);
  if (semaphore->handle == NULL) {
    free(semaphore);
    return NULL;
  }
  return semaphore;
}

void hzstd_destroy_semaphore(hzstd_semaphore_t* semaphore)
{
  if (!semaphore) {
    return;
  }
  CloseHandle(semaphore->handle);
  free(semaphore);
}

bool hzstd_trigger_semaphore(hzstd_semaphore_t* semaphore) { return SetEvent(semaphore->handle); }

void hzstd_wait_for_semaphore(hzstd_semaphore_t* semaphore) { WaitForSingleObject(semaphore->handle, INFINITE); }

bool hzstd_wait_for_semaphore_timed(hzstd_semaphore_t* semaphore, uint64_t timeout_ns)
{
  DWORD timeout_ms = (DWORD)(timeout_ns / 1000000ull);
  return WaitForSingleObject(semaphore->handle, timeout_ms) == WAIT_OBJECT_0;
}

// ── Platform init ─────────────────────────────────────────────────────────────

static hzstd_semaphore_t* infinite_block_event;
static int64_t startup_counter_qpc;
static int64_t perf_frequency_qpc;

// ── Command-line arguments ───────────────────────────────────────────────────
//
// The ANSI argv main receives is in the active code page and mangles anything
// outside it, so the wide command line is split and converted instead. An
// argument holding an unpaired surrogate is not text: it stays empty, and
// hzstd_args_are_text says so.

static hzstd_str_t *hzstd_args = NULL;
static hzstd_int_t hzstd_args_count = -1;
static bool hzstd_args_text = true;

static void hzstd_load_args(void)
{
  hzstd_args_count = 0;
  int count = 0;
  LPWSTR *wide = CommandLineToArgvW(GetCommandLineW(), &count);
  if (!wide) {
    return;
  }
  hzstd_args = hzstd_heap_allocate(sizeof(hzstd_str_t) * (size_t)(count > 0 ? count : 1), "hzstd_str_t");
  for (int i = 0; i < count; i++) {
    hzstd_args[i] = (hzstd_str_t) { .data = 0, .length = 0 };
    size_t length = 0;
    bool notText = false;
    char *utf8 = hzstd_win_utf8_text(wide[i], &length, &notText);
    if (!utf8) {
      assert(notText);
      hzstd_args_text = false;
      continue;
    }
    hzstd_args[i] = hzstd_str_dup((hzstd_str_t) { .data = utf8, .length = (hzstd_int_t)length });
    free(utf8);
  }
  LocalFree(wide);
  hzstd_args_count = count;
}

hzstd_int_t hzstd_process_id(void)
{
  return (hzstd_int_t)GetCurrentProcessId();
}

// ── CPUs the program may use (sys.cpuCount) ─────────────────────────────────
//
// How many threads of the program can truly run in parallel, never a hardware
// figure: the processors in the process's affinity, lowered by a hard CPU cap
// of the job object it runs in, rounded up so that all of it can be used (1.5
// CPUs count as 2). A cap is a share of every processor of the machine, in
// hundredths of a percent. Read anew on every call (docs/async-decisions.md
// S5-I9). Only the job the process is directly in is read: a cap on a job
// around that one is not seen. Written from the documentation, never compiled
// or run on Windows yet.
hzstd_int_t hzstd_cpu_count(void)
{
  DWORD machine = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
  if (machine == 0) {
    hzstd_panic_fmt("sys.cpuCount: GetActiveProcessorCount failed (error %lu)", GetLastError());
  }
  DWORD_PTR processMask = 0;
  DWORD_PTR systemMask = 0;
  if (!GetProcessAffinityMask(GetCurrentProcess(), &processMask, &systemMask)) {
    hzstd_panic_fmt("sys.cpuCount: GetProcessAffinityMask failed (error %lu)", GetLastError());
  }
  // Both masks are 0 when the process has threads in several processor
  // groups: then it may use every processor of the machine.
  hzstd_int_t count = 0;
  if (processMask == 0) {
    count = (hzstd_int_t)machine;
  }
  else {
    for (DWORD_PTR m = processMask; m != 0; m &= m - 1) {
      count++;
    }
  }

  BOOL inJob = FALSE;
  if (!IsProcessInJob(GetCurrentProcess(), NULL, &inJob)) {
    hzstd_panic_fmt("sys.cpuCount: IsProcessInJob failed (error %lu)", GetLastError());
  }
  JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rate;
  ZeroMemory(&rate, sizeof(rate));
  if (inJob && !QueryInformationJobObject(NULL, JobObjectCpuRateControlInformation, &rate, sizeof(rate), NULL)) {
    hzstd_panic_fmt("sys.cpuCount: QueryInformationJobObject failed (error %lu)", GetLastError());
  }
  if (inJob && (rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE)
      && !(rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED)) {
    uint64_t cap = 0;
    if (rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_MIN_MAX_RATE) {
      cap = rate.MaxRate;
    }
    else if (rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP) {
      cap = rate.CpuRate;
    }
    if (cap > 0) {
      hzstd_int_t limit = (hzstd_int_t)((cap * machine + 9999) / 10000);
      if (limit < count) {
        count = limit;
      }
    }
  }
  return count > 0 ? count : 1;
}

hzstd_int_t hzstd_arg_count(void)
{
  if (hzstd_args_count < 0) {
    hzstd_load_args();
  }
  return hzstd_args_count;
}

hzstd_bool_t hzstd_args_are_text(void)
{
  hzstd_arg_count();
  return hzstd_args_text;
}

hzstd_str_t hzstd_arg_at(hzstd_int_t index)
{
  if (index < 0 || index >= hzstd_arg_count()) {
    return (hzstd_str_t) { .data = 0, .length = 0 };
  }
  return hzstd_args[index];
}

void hzstd_initialize_platform(void)
{
  infinite_block_event = hzstd_create_semaphore();
  assert(infinite_block_event);
  hzstd_time_now(); // force lazy init; t=0 is application startup
}

_Noreturn void hzstd_block_thread_forever(void)
{
  hzstd_wait_for_semaphore(infinite_block_event);
  abort();
}

// ── Worker threads ───────────────────────────────────────────────────────────

typedef struct {
  void (*fn)(void* arg);
  void* arg;
  hzstd_semaphore_t* started;
} hzstd_worker_start_t;

static DWORD WINAPI hzstd_worker_thread(LPVOID start_)
{
  hzstd_worker_start_t* start = start_;
  void (*fn)(void* arg) = start->fn;
  void* arg = start->arg;
  // `arg` is on this thread's stack now, which the collector scans: the
  // caller no longer has to hold it.
  hzstd_trigger_semaphore(start->started);
  fn(arg);
  return 0;
}

bool hzstd_run_on_worker_thread(void (*fn)(void* arg), void* arg)
{
  hzstd_worker_start_t start = { .fn = fn, .arg = arg, .started = hzstd_create_semaphore() };
  if (!start.started) {
    return false;
  }
  // CreateThread is GC_CreateThread in this translation unit (hzstd_memory.c
  // includes gc.h with GC_THREADS first), so the thread is registered with
  // the collector before fn runs.
  HANDLE thread = CreateThread(NULL, 0, hzstd_worker_thread, &start, 0, NULL);
  bool ok = thread != NULL;
  if (ok) {
    CloseHandle(thread);
    // Until the thread has `arg` on its own stack, this one is the only
    // place the collector can see it.
    hzstd_wait_for_semaphore(start.started);
  }
  hzstd_destroy_semaphore(start.started);
  return ok;
}

// ── Panic global state ────────────────────────────────────────────────────────
//
// DESIGN: VectoredHandler and hzstd_panic_with_stacktrace do as little as
// possible: they copy the CPU context into a global and signal the worker.
// The worker does all stack-walking (unknown stack cost) on its own stack.
//
// For STACK OVERFLOW recovery on Windows:
//   After a stack overflow, Windows reserves SetThreadStackGuarantee() bytes of
//   extra stack for the VEH handler (a task's stack inherits the guarantee,
//   fiber.h).  We use that budget ONLY to copy globals and wait for the
//   worker, then longjmp.  The recovery frame calls hzstd_panic_recovered,
//   which re-arms the guard with _resetstkoflw(): only once the stack is
//   unwound is there room for it.
//
// The longjmp MUST happen on the panicking thread (not the worker) so that the
// unwind reaches the correct setjmp point.

// The message, as the panicking thread holds it: valid while the worker runs
// (the panicking thread waits inside the panic function meanwhile), which
// copies it into the report.
static hzstd_str_t panic_reason;
static CONTEXT panic_context;
static hzstd_int_t panic_skip_n_frames = 0;
static hzstd_panic_type_t panic_type = hzstd_panic_type_unknown;
static hzstd_panic_recovery_frame_t* panic_recovery_target = NULL;
static atomic_int panic_in_progress = 0;
// Who holds the gate (its thread id), and whether its report ends the process.
static _Atomic DWORD panic_gate_owner = 0;
static atomic_bool panic_terminal = false;

// Claims the gate for a request of this thread (docs/async-decisions.md
// S5-R5). While another thread's report is in progress, this one waits for
// it: a panic recovered on one thread never parks another. A report that ends
// the process, or one of this very thread (a fault inside the panic path),
// parks this thread for good.
static void hzstd_panic_gate_claim(void)
{
  DWORD self = GetCurrentThreadId();
  for (;;) {
    int expected = 0;
    if (atomic_compare_exchange_strong(&panic_in_progress, &expected, 1)) {
      atomic_store(&panic_gate_owner, self);
      return;
    }
    if (atomic_load(&panic_terminal) || atomic_load(&panic_gate_owner) == self) {
      hzstd_block_thread_forever();
    }
    SwitchToThread();
  }
}

static void hzstd_panic_gate_release(void)
{
  atomic_store(&panic_gate_owner, 0);
  atomic_store(&panic_in_progress, 0);
}

typedef enum {
  PANIC_MODE_CRASH = 0,
  PANIC_MODE_BUILD_ONLY = 1,
} panic_mode_t;
static panic_mode_t panic_mode = PANIC_MODE_CRASH;

// panic_trigger  : panicking thread → worker
// panic_response : worker → panicking thread (recovery or build_only)
static hzstd_semaphore_t* panic_trigger;
static hzstd_semaphore_t* panic_response;

// Where the worker writes the report of the request it serves (hzstd_types.h,
// raw reports): the requesting thread's own record when a task there takes
// the report (a recovered panic, sys.buildStacktrace), else this one, which
// the worker prints before the process ends.
static hzstd_raw_report_t g_panic_terminal_report;
static hzstd_raw_report_t *panic_report = NULL;

// The record a panic on this thread is reported into: the thread's own when a
// recovery frame will take it (one exists only in a task, on a thread with a
// scheduler), else the worker's.
static hzstd_raw_report_t *hzstd_panic_report_for(const hzstd_panic_recovery_frame_t *recovery)
{
  if (recovery == NULL) {
    return &g_panic_terminal_report;
  }
  hzstd_raw_report_t *own = hzstd_thread_panic_report();
  if (own == NULL) {
    hzstd_trap_ccstr("Internal Runtime Error: a recovery frame on a thread without a scheduler");
  }
  return own;
}

// Guaranteed extra stack available inside the VEH handler.
static int GUARANTEED_VEH_STACK_SIZE = 16384;

static void store_panic_reason(hzstd_str_t msg)
{
  panic_reason = msg;
}

// ── Worker thread ─────────────────────────────────────────────────────────────
//
// Loops forever waiting for panic_trigger. Walks the captured CONTEXT with
// StackWalk64 into the requester's raw report (hzstd_types.h; nothing is
// allocated: the panicking thread may hold the collector's or the heap's
// lock), then either signals panic_response (recovery, build_only) or prints
// and exits. The report never reaches Haze: a task that takes it copies it
// into GC memory (hzstd_panic_adopt_report, hzstd_build_stacktrace).

// Ends the process now, from any thread, without exit handlers: _exit takes
// the CRT's exit lock, which the main thread holds while it runs atexit
// handlers (a panic in one hung there), and ExitProcess runs DLL detach.
_Noreturn static void hzstd_terminate_process(int status)
{
  TerminateProcess(GetCurrentProcess(), (UINT)status);
  for (;;) {
    hzstd_block_thread_forever();
  }
}

#define SYM_BUF_SIZE (sizeof(SYMBOL_INFOW) + MAX_SYM_NAME * sizeof(wchar_t))

// dbghelp is single threaded: the panic worker and the stall watchdog take
// this lock around every call into it. Whoever comes first initializes it
// (the panic worker, as soon as it starts).
static SRWLOCK g_dbghelp_lock = SRWLOCK_INIT;
static bool g_dbghelp_initialized = false;

static void hzstd_dbghelp_lock(void)
{
  AcquireSRWLockExclusive(&g_dbghelp_lock);
  if (!g_dbghelp_initialized) {
    g_dbghelp_initialized = true;
    // Each module's symbols load at their first lookup: initializing took
    // 37 ms otherwise, at the start of every process, holding this lock while
    // the first stall report waited for it (measured 2026-11-23).
    SymSetOptions(SymGetOptions() | SYMOPT_DEFERRED_LOADS);
    if (!SymInitializeW(GetCurrentProcess(), NULL, TRUE)) {
      fprintf(stderr, "Warning: SymInitialize failed, so stack traces show raw addresses only.\n");
    }
  }
}

static void hzstd_dbghelp_unlock(void)
{
  ReleaseSRWLockExclusive(&g_dbghelp_lock);
}

// dbghelp's names are UTF-16; the walk turns them into UTF-8 here, under the
// dbghelp lock, so nothing is allocated. A symbol name is at most MAX_SYM_NAME
// UTF-16 units and a Windows path at most 32767, and one unit is at most three
// bytes of UTF-8 (a surrogate pair is four bytes for two units).
static char g_dbghelp_name_utf8[MAX_SYM_NAME * 3 + 1];
static char g_dbghelp_file_utf8[32767 * 3 + 1];

// Walks the stack `context` describes into `report` and names every frame,
// under the dbghelp lock, until the stack or the report ends; repeated
// addresses share their frame's id (the printer folds them). `read` serves
// the walk's memory reads (NULL: the process's own). Nothing is allocated.
static void hzstd_walk_into_report(const CONTEXT *context, PREAD_PROCESS_MEMORY_ROUTINE64 read, hzstd_raw_report_t *report)
{
  CONTEXT ctx;
  STACKFRAME64 sf;
  memcpy(&ctx, context, sizeof(CONTEXT));
  memset(&sf, 0, sizeof(sf));
  ctx.ContextFlags = CONTEXT_INTEGER | CONTEXT_CONTROL;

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

  HANDLE hProcess = GetCurrentProcess();
  HANDLE hThread = GetCurrentProcess(); /* StackWalk64 accepts process handle here */

  hzstd_dbghelp_lock();
  while (StackWalk64(machineType, hProcess, hThread, &sf, &ctx, read, SymFunctionTableAccess64, SymGetModuleBase64, NULL)) {
    if (sf.AddrPC.Offset == 0) {
      break;
    }
    const char *name = NULL;
    size_t nameLength = 0;
    DWORD64 displacement = 0;
    _Alignas(SYMBOL_INFOW) char symbolBuffer[SYM_BUF_SIZE];
    PSYMBOL_INFOW pSym = (PSYMBOL_INFOW)symbolBuffer;
    pSym->SizeOfStruct = sizeof(SYMBOL_INFOW);
    pSym->MaxNameLen = MAX_SYM_NAME;
    if (SymFromAddrW(hProcess, sf.AddrPC.Offset, &displacement, pSym)) {
      int bytes = hzstd_win_utf8_into(pSym->Name, g_dbghelp_name_utf8, sizeof(g_dbghelp_name_utf8));
      if (bytes >= 0) {
        name = g_dbghelp_name_utf8;
        nameLength = (size_t)bytes;
      }
    }
    const char *file = NULL;
    size_t fileLength = 0;
    hzstd_int_t line = 0;
    IMAGEHLP_LINEW64 lineInfo;
    lineInfo.SizeOfStruct = sizeof(IMAGEHLP_LINEW64);
    DWORD lineDisp = 0;
    if (SymGetLineFromAddrW64(hProcess, sf.AddrPC.Offset, &lineDisp, &lineInfo)) {
      int bytes = hzstd_win_utf8_into(lineInfo.FileName, g_dbghelp_file_utf8, sizeof(g_dbghelp_file_utf8));
      if (bytes >= 0) {
        file = g_dbghelp_file_utf8;
        fileLength = (size_t)bytes;
      }
      line = (hzstd_int_t)lineInfo.LineNumber;
    }
    if (!hzstd_raw_report_add_frame(report, (void *)sf.AddrPC.Offset, name, nameLength, file, fileLength, line)) {
      break;
    }
  }
  hzstd_dbghelp_unlock();
}

static DWORD WINAPI hzstd_panic_handler_thread(LPVOID running)
{
  // Registered with the collector by now (CreateThread is GC_CreateThread in
  // this translation unit): hzstd_setup_panic_handler waits for this signal,
  // so that registration is over before any user code runs.
  hzstd_trigger_semaphore((hzstd_semaphore_t*)running);

  // dbghelp loads the symbols now, not at the first panic.
  hzstd_dbghelp_lock();
  hzstd_dbghelp_unlock();

  for (;;) {
    hzstd_wait_for_semaphore(panic_trigger);

    hzstd_raw_report_t *report = panic_report;
    hzstd_raw_report_clear(report);
    // From a copy of the context: the panicking thread may still poll it.
    hzstd_walk_into_report(&panic_context, NULL, report);
    report->skip_n_frames = panic_skip_n_frames;

    bool has_recovery = (panic_recovery_target != NULL);
    bool build_only = (panic_mode == PANIC_MODE_BUILD_ONLY);

    if (build_only) {
      // Caller just wants frames: no message or type needed. The gate stays
      // closed: the requester opens it once it has read its result (with the
      // gate open here, a second requester could take this response).
      hzstd_trigger_semaphore(panic_response);
    }
    else {
      hzstd_raw_report_set_message(report, panic_reason);
      report->type = panic_type;

      if (has_recovery) {
        // The recovery checks it takes this report. The gate stays closed:
        // the panicking thread opens it before its longjmp.
        panic_recovery_target->report_sequence = report->sequence;
        hzstd_trigger_semaphore(panic_response);
      }
      else {
        hzstd_raw_report_print_panic(report);
        fflush(stdout);
        fflush(stderr);
        // After a graceful exit started, its status is final (contract
        // section 2): the panic is printed and changes nothing. An
        // uncaught failure ends with 255 (C227).
        hzstd_terminate_process(hzstd_exit_status() >= 0 ? hzstd_exit_status() : 255);
      }
    }
  }
}

// ── Vectored Exception Handler ────────────────────────────────────────────────
//
// Handles EXCEPTION_ACCESS_VIOLATION and EXCEPTION_STACK_OVERFLOW.
//
// Stack overflow notes:
//   SetThreadStackGuarantee() ensures GUARANTEED_VEH_STACK_SIZE bytes remain
//   for this handler.  We use those bytes only to copy globals + wait.
//   _resetstkoflw() restores the guard page BEFORE longjmping out so that
//   code in the recovery block can use the stack normally.

_Noreturn static void hzstd_fail_while_world_stopped(const char *what);


LONG WINAPI VectoredHandler(PEXCEPTION_POINTERS ExceptionInfo)
{
  DWORD code = ExceptionInfo->ExceptionRecord->ExceptionCode;
  if (code != EXCEPTION_ACCESS_VIOLATION && code != EXCEPTION_STACK_OVERFLOW) {
    return EXCEPTION_CONTINUE_SEARCH;
  }

  PEXCEPTION_RECORD rec = ExceptionInfo->ExceptionRecord;
  // A task's stack grows like a thread's (fiber.h): the kernel reports its
  // end as EXCEPTION_STACK_OVERFLOW, and a fault inside the guard below it is
  // an overflow too (C383).
  const fiber_stack *task_stack = hzstd_current_task_stack();
  bool overflow = code == EXCEPTION_STACK_OVERFLOW ||
                  (code == EXCEPTION_ACCESS_VIOLATION && task_stack != NULL &&
                   fiber_stack_guard_contains(task_stack, (const void *)rec->ExceptionInformation[1]));
  if (hzstd_this_thread_is_collecting()) {
    // In the middle of a collection this thread runs: the panic worker is
    // suspended (the world is stopped) or its report waits for the
    // collector's lock this thread holds, and nothing could go on after a
    // recovery (the lock stays held). Reported directly; the process ends.
    hzstd_fail_while_world_stopped(overflow ? "Stack overflow" : "Segmentation Fault");
  }

  hzstd_panic_gate_claim();

  memcpy(&panic_context, ExceptionInfo->ContextRecord, sizeof(CONTEXT));

  if (overflow) {
    store_panic_reason(task_stack != NULL
                           ? HZSTD_STRING_FROM_CSTR("Stack overflow: the task used up its stack (endless recursion?)")
                           : HZSTD_STRING_FROM_CSTR("Stack Overflow (likely due to deep recursion)"));
    panic_type = hzstd_panic_type_stackoverflow;
    code = EXCEPTION_STACK_OVERFLOW;
  }
  switch (code) {
  case EXCEPTION_STACK_OVERFLOW:
    break;

  case EXCEPTION_ACCESS_VIOLATION: {
    ULONG_PTR type = rec->ExceptionInformation[0];
    if (type == 0) {
      store_panic_reason(HZSTD_STRING_FROM_CSTR("Segmentation Fault: Read Access Violation"));
    }
    else if (type == 1) {
      store_panic_reason(HZSTD_STRING_FROM_CSTR("Segmentation Fault: Write Access Violation"));
    }
    else if (type == 8) {
      store_panic_reason(HZSTD_STRING_FROM_CSTR("Segmentation Fault: Execute Access Violation"));
    }
    else {
      store_panic_reason(HZSTD_STRING_FROM_CSTR("Segmentation Fault: Access Violation"));
    }
    panic_type = hzstd_panic_type_segfault;
    break;
  }
  default:
    store_panic_reason(HZSTD_STRING_FROM_CSTR("Unknown System Fault"));
    panic_type = hzstd_panic_type_unknown;
    break;
  }

  panic_skip_n_frames = 0;
  panic_recovery_target = (hzstd_panic_recovery_frame_count() > 0) ? hzstd_get_current_panic_recovery_frame() : NULL;
  panic_mode = PANIC_MODE_CRASH;
  // Read back after the worker opened the gate: kept here, not re-read from
  // the global another panic may set by then.
  hzstd_panic_recovery_frame_t *localRecoveryTarget = panic_recovery_target;
  panic_report = hzstd_panic_report_for(localRecoveryTarget);

  if (localRecoveryTarget == NULL) {
    atomic_store(&panic_terminal, true);
  }
  hzstd_trigger_semaphore(panic_trigger);

  if (localRecoveryTarget == NULL) {
    // Worker will print & _exit; park this thread.
    hzstd_block_thread_forever();
  }

  // Wait for the worker to finish building the stacktrace.
  WaitForSingleObject(panic_response->handle, INFINITE);

  // The guard is re-armed once the stack is unwound to the recovery frame
  // (hzstd_panic_recovered): here, at the bottom of the stack, there is no
  // room for it. The longjmp runs in the stack guarantee.

  // The report is in this thread's record; the recovery takes it from there
  // (hzstd_panic_adopt_report). Only now, with nothing more to read, the gate
  // opens.
  hzstd_panic_gate_release();
  HZSTD_LONGJMP(localRecoveryTarget->recovery_point, 1);
  // Unreachable.
  return EXCEPTION_CONTINUE_EXECUTION;
}

// A failure while this thread runs a collection: written directly, and the
// process ends.
_Noreturn static void hzstd_fail_while_world_stopped(const char *what)
{
  static const char head[] = "\n[FATAL] ";
  static const char tail[] = " while this thread was running a garbage collection: every other thread is stopped, so no stack trace can be built; the program ends.\n";
  HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
  DWORD written = 0;
  WriteFile(err, head, sizeof(head) - 1, &written, NULL);
  WriteFile(err, what, (DWORD)strlen(what), &written, NULL);
  WriteFile(err, tail, sizeof(tail) - 1, &written, NULL);
  hzstd_terminate_process(hzstd_exit_status() >= 0 ? hzstd_exit_status() : 255);
}

// The recovery frame's first step, on the stack it unwound to: after a stack
// overflow the task's stack has no growth guard left (the kernel used it), so
// the next overflow would find no room for its handler. _resetstkoflw puts the
// guard back below the stack pointer, from the TEB's bounds of the running
// stack (fiber.h swaps them per task).
void hzstd_panic_recovered(hzstd_context_t *ctx)
{
  (void)ctx;
  // The panic is still in the thread's record (the task takes it last,
  // hzstd_panic_adopt_report): its type says whether the guard was used up.
  const hzstd_raw_report_t *report = hzstd_thread_panic_report();
  if (report != NULL && report->type == hzstd_panic_type_stackoverflow && _resetstkoflw() == 0) {
    hzstd_trap_ccstr("Internal Runtime Error: the stack guard could not be re-armed after a stack overflow");
  }
}

// ── The stall warning's stack trace (docs/async-runtime.md section 10) ───────
//
// The watchdog suspends the stalled thread, copies its registers and the live
// part of the stack it runs on (from the stack pointer up, at most
// HZSTD_STALL_COPY_MAX bytes), and lets it run again at once: nothing that
// takes a lock happens while it is suspended, because the stall can be
// anywhere, also inside the loader's or the heap's lock that unwinding and
// naming need. StackWalk64 then unwinds the copy: its reads of the copied
// range come from the copy, reads of the rest of that stack fail (it has
// changed since), other memory (code, unwind data) is read as it is. Win64
// code keeps rbp at an offset inside its frame, so walking frame pointers as
// on Linux stops after one frame (measured 2026-11-23).

#define HZSTD_STALL_COPY_MAX ((size_t)256 << 10)

static char *g_stall_copy;          // the watchdog's own buffer, made before any task runs
static uintptr_t g_stall_copy_lo;   // the copied range, in the stalled thread's stack
static uintptr_t g_stall_copy_hi;
static uintptr_t g_stall_stack_lo;  // the whole stack it was on
static uintptr_t g_stall_stack_hi;

static BOOL CALLBACK hzstd_stall_read_memory(HANDLE process, DWORD64 base, PVOID buffer, DWORD size, LPDWORD read)
{
  uintptr_t lo = (uintptr_t)base;
  uintptr_t hi = lo + size;
  *read = 0;
  if (lo >= g_stall_copy_lo && hi <= g_stall_copy_hi) {
    memcpy(buffer, g_stall_copy + (lo - g_stall_copy_lo), size);
    *read = size;
    return TRUE;
  }
  if (lo < g_stall_stack_hi && hi > g_stall_stack_lo) {
    return FALSE; // the stack outside the copy has changed since
  }
  SIZE_T got = 0;
  BOOL ok = ReadProcessMemory(process, (LPCVOID)base, buffer, size, &got);
  *read = (DWORD)got;
  return ok;
}

void hzstd_stall_trace_initialize(void)
{
  g_stall_copy = malloc(HZSTD_STALL_COPY_MAX);
  if (g_stall_copy == NULL) {
    hzstd_panic("Out of memory for the stall watchdog's stack copy");
  }
}

bool hzstd_capture_stall_trace(hzstd_sched_t *s, hzstd_raw_report_t *out)
{
  static CONTEXT context __attribute__((aligned(16)));
  memset(&context, 0, sizeof(context));
  context.ContextFlags = CONTEXT_INTEGER | CONTEXT_CONTROL;
  if (SuspendThread(s->handle) == (DWORD)-1) {
    return false;
  }
  // From here until ResumeThread: no lock, no allocation, no call into a
  // library that might take one.
  bool ok = GetThreadContext(s->handle, &context) != 0;
  bool shapeless = false;
  if (ok) {
    char *sp = (char *)(uintptr_t)context.Rsp;
    hzstd_task_t *task = s->thread->current_task; // stable: the thread is stopped
    char *lo = NULL;
    char *hi = NULL;
    if (task != NULL && task->stack.top != NULL && hzstd_in_range(sp, task->stack.limit, task->stack.top)) {
      lo = task->stack.limit;
      hi = task->stack.top;
    }
    else if (hzstd_in_range(sp, s->native_lo, s->native_hi)) {
      lo = s->native_lo;
      hi = s->native_hi;
    }
    ok = lo != NULL;
    // Copied from where another thread may read: the sp can lie in the
    // stack's growth guard page, which only the stopped thread may touch
    // (fiber.h). Reads below the copy fail, as for the rest of the stack.
    char *from = ok ? fiber_readable_from(sp, hi) : NULL;
    shapeless = ok && from == NULL;
    if (from != NULL) {
      size_t length = (size_t)(hi - from) < HZSTD_STALL_COPY_MAX ? (size_t)(hi - from) : HZSTD_STALL_COPY_MAX;
      memcpy(g_stall_copy, from, length);
      g_stall_copy_lo = (uintptr_t)from;
      g_stall_copy_hi = (uintptr_t)from + length;
      g_stall_stack_lo = (uintptr_t)lo;
      g_stall_stack_hi = (uintptr_t)hi;
    }
    ok = from != NULL;
  }
  ResumeThread(s->handle);
  if (shapeless) {
    hzstd_panic("the stall watchdog found a stopped thread's stack in no stack's shape");
  }
  if (!ok) {
    return false;
  }
  hzstd_raw_report_clear(out);
  hzstd_walk_into_report(&context, hzstd_stall_read_memory, out);
  return true;
}

// ── hzstd_panic_with_stacktrace ───────────────────────────────────────────────

_Noreturn void hzstd_panic_with_stacktrace(hzstd_str_t msg, hzstd_int_t skip_n_frames)
{
  if (hzstd_this_thread_is_collecting()) {
    // See VectoredHandler: no worker can run now.
    char text[512];
    size_t length = msg.length < sizeof(text) - 1 ? (size_t)msg.length : sizeof(text) - 1;
    memcpy(text, msg.data, length);
    text[length] = '\0';
    hzstd_fail_while_world_stopped(text);
  }
  hzstd_panic_gate_claim();

  RtlCaptureContext(&panic_context);
  store_panic_reason(msg);
  panic_skip_n_frames = skip_n_frames;
  panic_type = hzstd_panic_type_user;
  panic_recovery_target = (hzstd_panic_recovery_frame_count() > 0) ? hzstd_get_current_panic_recovery_frame() : NULL;
  panic_mode = PANIC_MODE_CRASH;
  hzstd_panic_recovery_frame_t *localRecoveryTarget = panic_recovery_target;
  panic_report = hzstd_panic_report_for(localRecoveryTarget);

  if (localRecoveryTarget == NULL) {
    atomic_store(&panic_terminal, true);
  }
  hzstd_trigger_semaphore(panic_trigger);

  if (localRecoveryTarget == NULL) {
    hzstd_block_thread_forever();
  }

  WaitForSingleObject(panic_response->handle, INFINITE);

  hzstd_panic_gate_release();
  HZSTD_LONGJMP(localRecoveryTarget->recovery_point, 1);
  __assume(0); /* MSVC/clang _Noreturn hint */
}

// ── hzstd_build_stacktrace ────────────────────────────────────────────────────

hzstd_stacktrace_t hzstd_build_stacktrace(int skip_n_frames)
{
  // Written into this thread's own record, which the gate does not have to
  // protect once the worker is done with it.
  hzstd_raw_report_t *own = hzstd_thread_panic_report();
  if (own == NULL) {
    hzstd_panic("A stack trace can only be built on a thread Haze runs tasks on");
  }
  hzstd_panic_gate_claim();

  RtlCaptureContext(&panic_context);
  store_panic_reason(HZSTD_STRING_FROM_CSTR(""));
  panic_skip_n_frames = skip_n_frames + 1;
  panic_type = hzstd_panic_type_unknown;
  panic_recovery_target = NULL;
  panic_mode = PANIC_MODE_BUILD_ONLY;
  panic_report = own;

  hzstd_trigger_semaphore(panic_trigger);
  WaitForSingleObject(panic_response->handle, INFINITE);
  hzstd_panic_gate_release();

  // Into GC memory for Haze, after the gate: an allocation here may fail like
  // any other.
  return hzstd_raw_report_to_stacktrace(own);
}

// ── hzstd_setup_panic_handler ─────────────────────────────────────────────────

// Called by every thread that can panic (the main thread before main, every
// thread thread.spawn starts, the profiler's helper threads). The semaphore pair, the worker that services it
// and the vectored handler are process-wide: exactly one of each, made by the
// first call. A second pair and worker would orphan the first (a panic in
// flight against the old pair waits for ever), and every call used to make
// one. The stack guarantee is per thread and is set on every call.
static atomic_int g_panic_handler_worker_started = 0;

void hzstd_setup_panic_handler(void)
{
  int expected = 0;
  if (atomic_compare_exchange_strong(&g_panic_handler_worker_started, &expected, 1)) {
    panic_trigger = hzstd_create_semaphore();
    panic_response = hzstd_create_semaphore();
    hzstd_semaphore_t* running = hzstd_create_semaphore();
    if (!panic_trigger || !panic_response || !running) {
      hzstd_trap_ccstr("Internal Runtime Error: Failed to create the panic handler's semaphores");
    }

    HANDLE worker = CreateThread(NULL, 0, hzstd_panic_handler_thread, running, 0, NULL);
    if (worker == NULL) {
      hzstd_trap_ccstr("Internal Runtime Error: Failed to start the panic handler thread");
    }
    CloseHandle(worker);
    // Until the worker runs, the collector is registering it, which allocates
    // on the GC heap; waiting here keeps that out of the program's own time.
    hzstd_wait_for_semaphore(running);
    hzstd_destroy_semaphore(running);

    PVOID handle = AddVectoredExceptionHandler(1, VectoredHandler);
    if (handle == NULL) {
      hzstd_trap_ccstr("Internal Runtime Error: Failed to register Vectored Exception Handler");
    }
  }

  // Per thread: reserve extra stack so the VEH handler has room to run after
  // overflow.
  ULONG bytes = (ULONG)GUARANTEED_VEH_STACK_SIZE;
  if (!SetThreadStackGuarantee(&bytes)) {
    hzstd_trap_ccstr("Internal Runtime Error: Failed to set guaranteed VEH stack size");
  }
}

// ── Time ──────────────────────────────────────────────────────────────────────

double hzstd_time_now(void)
{
  LARGE_INTEGER counter;
  QueryPerformanceCounter(&counter);

  if (!perf_frequency_qpc) {
    LARGE_INTEGER freq;
    QueryPerformanceFrequency(&freq);
    perf_frequency_qpc = freq.QuadPart;
    startup_counter_qpc = counter.QuadPart;
  }

  return (double)(counter.QuadPart - startup_counter_qpc) / (double)perf_frequency_qpc;
}

hzstd_int_t hzstd_time_wall_ms(void)
{
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER ticks;
  ticks.LowPart = ft.dwLowDateTime;
  ticks.HighPart = ft.dwHighDateTime;
  // 100 ns ticks since 1601-01-01 UTC; the Unix epoch is 11644473600 s later.
  return (hzstd_int_t)(ticks.QuadPart / 10000ULL) - (hzstd_int_t)11644473600000LL;
}

void hzstd_os_thread_block_ns(uint64_t ns)
{
  HANDLE timer = CreateWaitableTimerW(NULL, TRUE, NULL);
  LARGE_INTEGER li;
  li.QuadPart = -(int64_t)(ns / 100);
  SetWaitableTimer(timer, &li, 0, NULL, NULL, FALSE);
  WaitForSingleObject(timer, INFINITE);
  CloseHandle(timer);
}

// ── Working directory ─────────────────────────────────────────────────────────

// The current folder as UTF-8 in `buf`.
bool hzstd_get_cwd(char* buf, size_t buf_size)
{
  DWORD size = GetCurrentDirectoryW(0, NULL);
  wchar_t* wide = size > 0 ? (wchar_t*)malloc((size_t)size * sizeof(wchar_t)) : NULL;
  DWORD length = wide ? GetCurrentDirectoryW(size, wide) : 0;
  int bytes = length > 0 && length < size ? hzstd_win_utf8_into(wide, buf, buf_size) : -1;
  free(wide);
  return bytes >= 0;
}

// ── Process spawn ─────────────────────────────────────────────────────────────

#include "hzstd_win_cmdline.h"

static inline char* read_all_handle(HANDLE h, hzstd_int_t* length)
{
  // One GC block the collector does not scan (it holds no pointers), grown
  // with GC_realloc, which frees the old block on the way. Any bytes: the
  // length says where they end.
  DWORD chunk = 4096;
  size_t cap = chunk, len = 0;
  char* buf = hzstd_heap_allocate_unscanned(cap + 1, "process output");
  for (;;) {
    if (len + chunk > cap) {
      cap *= 2;
      buf = hzstd_heap_realloc(buf, cap + 1, "process output");
    }
    DWORD read_bytes = 0;
    if (!ReadFile(h, buf + len, (DWORD)(cap - len), &read_bytes, NULL)) {
      break;
    }
    if (read_bytes == 0) {
      break;
    }
    len += read_bytes;
  }
  *length = (hzstd_int_t)len;
  return buf;
}

// The stderr side of hzstd_spawn_process, read on a thread of its own while
// the caller reads stdout: a pipe holds 4 KiB, and a child with more to say
// on the stream read second blocked in its write forever while the parent
// waited for its exit (2026-11-23). CreateThread is GC_CreateThread here, so
// the thread may allocate the output's GC block.
typedef struct {
  HANDLE handle;
  char* data;
  hzstd_int_t length;
} hzstd_pipe_reader_t;

static DWORD WINAPI hzstd_pipe_reader_thread(LPVOID arg)
{
  hzstd_pipe_reader_t* reader = arg;
  reader->data = read_all_handle(reader->handle, &reader->length);
  return 0;
}

// The text for a spawn that failed: the same static text the filesystem calls
// give for the error (hzstd_filesystem.c, earlier in this translation unit),
// which is also what Linux reports for the same condition. Never copied.
static inline char* process_error_message(DWORD err)
{
  return (char*)hzstd_fs_windows_failure(err).message.data;
}

static inline void process_set_error_message(hzstd_process_result_t* out, DWORD err)
{
  out->stderr_data = process_error_message(err);
  out->stderr_length = (hzstd_int_t)strlen(out->stderr_data);
}

// The UTF-16 command line and working directory CreateProcessW takes, both
// malloc'd for the caller to free (*cwdOut stays NULL: the parent's). 0, or
// the Win32 error that stops the spawn.
static DWORD
process_spawn_inputs(hzstd_str_t exe, hzstd_dynamic_array_t* argv, hzstd_str_t cwd, wchar_t** cmdOut, wchar_t** cwdOut)
{
  *cmdOut = NULL;
  *cwdOut = NULL;
  // The command line in one malloc'd block (hzstd_win_cmdline.h): it only
  // lives for the call, so it never goes near the GC.
  char* line = hzstd_win_command_line(
      exe, (const hzstd_str_t*)hzstd_dynamic_array_raw_buffer(argv), hzstd_dynamic_array_size(argv));
  if (!line) {
    return ERROR_NOT_ENOUGH_MEMORY;
  }
  bool invalid = false;
  wchar_t* wideLine = hzstd_win_utf16(line, strlen(line), &invalid);
  free(line);
  if (!wideLine) {
    return invalid ? ERROR_INVALID_PARAMETER : ERROR_NOT_ENOUGH_MEMORY;
  }
  if (cwd.length > 0) {
    // Cut at a NUL, as a C string would be.
    const char* nul = (const char*)memchr(cwd.data, '\0', (size_t)cwd.length);
    size_t cwdLength = nul ? (size_t)(nul - cwd.data) : (size_t)cwd.length;
    wchar_t* wideCwd = hzstd_win_utf16(cwd.data, cwdLength, &invalid);
    DWORD size = wideCwd ? GetFullPathNameW(wideCwd, 0, NULL, NULL) : 0;
    wchar_t* full = size > 0 ? (wchar_t*)malloc((size_t)size * sizeof(wchar_t)) : NULL;
    DWORD length = full ? GetFullPathNameW(wideCwd, size, full, NULL) : 0;
    DWORD fullErr = GetLastError();
    free(wideCwd);
    if (!full || length == 0 || length >= size) {
      free(full);
      free(wideLine);
      return invalid ? ERROR_INVALID_PARAMETER : size == 0 || length == 0 ? fullErr : ERROR_NOT_ENOUGH_MEMORY;
    }
    // Windows starts no process in a folder whose path, with a trailing
    // backslash and the NUL, is longer than MAX_PATH, with any API and with or
    // without the \\?\ prefix (measured 2026-11-23: CreateProcessW 267,
    // SetCurrentDirectoryW 206). Such a working directory is reported as too
    // long, never quietly replaced by another one.
    if ((size_t)length + 2 > MAX_PATH) {
      free(full);
      free(wideLine);
      return ERROR_FILENAME_EXCED_RANGE;
    }
    *cwdOut = full;
  }
  *cmdOut = wideLine;
  return 0;
}

int hzstd_spawn_process(hzstd_str_t exe,
                        hzstd_dynamic_array_t* argv,
                        hzstd_dynamic_array_t* envp,
                        hzstd_str_t cwd,
                        bool inherit_stdio,
                        hzstd_process_result_t* out)
{
  out->exit_code = -1;
  // Empty: a spawn that fails leaves stdout untouched.
  out->stdout_data = NULL;
  out->stdout_length = 0;
  out->stderr_data = NULL;
  out->stderr_length = 0;

  wchar_t* cmdline = NULL;
  wchar_t* workingDir = NULL;
  DWORD inputErr = process_spawn_inputs(exe, argv, cwd, &cmdline, &workingDir);
  if (inputErr != 0) {
    process_set_error_message(out, inputErr);
    return (int)inputErr;
  }

  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE stdout_read = NULL, stdout_write = NULL;
  HANDLE stderr_read = NULL, stderr_write = NULL;

  if (!inherit_stdio) {
    if (!CreatePipe(&stdout_read, &stdout_write, &sa, 0) || !CreatePipe(&stderr_read, &stderr_write, &sa, 0)) {
      DWORD err = GetLastError();
      free(cmdline);
      free(workingDir);
      process_set_error_message(out, err);
      return err;
    }
    SetHandleInformation(stdout_read, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(stderr_read, HANDLE_FLAG_INHERIT, 0);
  }
  // Started before the child: if it cannot start, no child is left running.
  // Until the write ends close below, it waits in its first read.
  hzstd_pipe_reader_t stderr_reader = { .handle = stderr_read, .data = NULL };
  HANDLE reader_thread = NULL;
  if (!inherit_stdio) {
    reader_thread = CreateThread(NULL, 0, hzstd_pipe_reader_thread, &stderr_reader, 0, NULL);
    if (reader_thread == NULL) {
      DWORD err = GetLastError();
      free(cmdline);
      free(workingDir);
      CloseHandle(stdout_read);
      CloseHandle(stdout_write);
      CloseHandle(stderr_read);
      CloseHandle(stderr_write);
      process_set_error_message(out, err);
      return err;
    }
  }

  STARTUPINFOW si = { 0 };
  si.cb = sizeof(si);
  if (!inherit_stdio) {
    si.hStdOutput = stdout_write;
    si.hStdError = stderr_write;
    si.dwFlags |= STARTF_USESTDHANDLES;
  }

  PROCESS_INFORMATION pi = { 0 };
  // A child whose output goes to pipes needs no console. Without
  // CREATE_NO_WINDOW, a console program started by a parent that has none
  // (an [app] started from Explorer or at login: its console is detached)
  // gets a console window of its own, which flashes up for as long as it
  // runs (measured 2026-11-04). With inherit_stdio the child is meant to
  // share the parent's console, so that path keeps the old flags.
  DWORD flags = inherit_stdio ? 0 : CREATE_NO_WINDOW;
  BOOL created = CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, flags, NULL, workingDir, &si, &pi);
  DWORD createErr = created ? 0 : GetLastError();
  free(cmdline);
  free(workingDir);
  if (!inherit_stdio) {
    // The child holds its own copies: the reads end when it does.
    CloseHandle(stdout_write);
    CloseHandle(stderr_write);
  }
  if (!created) {
    if (!inherit_stdio) {
      WaitForSingleObject(reader_thread, INFINITE);
      CloseHandle(reader_thread);
      CloseHandle(stdout_read);
      CloseHandle(stderr_read);
    }
    process_set_error_message(out, createErr);
    return createErr;
  }

  if (!inherit_stdio) {
    out->stdout_data = read_all_handle(stdout_read, &out->stdout_length);
    WaitForSingleObject(reader_thread, INFINITE);
    CloseHandle(reader_thread);
    out->stderr_data = stderr_reader.data;
    out->stderr_length = stderr_reader.length;
    CloseHandle(stdout_read);
    CloseHandle(stderr_read);
  }

  WaitForSingleObject(pi.hProcess, INFINITE);

  DWORD exit_code = 0;
  GetExitCodeProcess(pi.hProcess, &exit_code);
  out->exit_code = (int)exit_code;

  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  return 0;
}

// ── Background process handle ────────────────────────────────────────────────

typedef struct hzstd_process_t {
  HANDLE process_handle;
  HANDLE thread_handle;
  HANDLE stdin_write; // NULL once closed
  HANDLE stdout_read;
  HANDLE stderr_read;
  bool exited;
  int exit_code;
} hzstd_process_t;

/* Reads whatever is currently available on the pipe. Returns an empty string
 * if nothing is buffered or the pipe has no writer left.
 *
 * Returns a length-carrying hzstd_str_t rather than a NUL-terminated char*:
 * a child's stdout/stderr is arbitrary bytes, so a NUL in the stream would
 * silently truncate everything after it under strlen-based length recovery.
 * Same contract the Linux implementation returns. */
static inline hzstd_process_output_t process_read_available_gc(HANDLE h)
{
  hzstd_process_output_t output = { NULL, 0, false };
  DWORD available = 0;
  if (!h) {
    output.ended = true;
    return output;
  }
  if (!PeekNamedPipe(h, NULL, 0, NULL, &available, NULL)) {
    // ERROR_BROKEN_PIPE: the child closed its end and everything was read.
    output.ended = true;
    return output;
  }
  if (available == 0) {
    return output;
  }
  hzstd_allocator_t allocator = hzstd_make_heap_allocator();
  char* buf = hzstd_allocate_unscanned(allocator, available, NULL);
  DWORD read_bytes = 0;
  if (!ReadFile(h, buf, available, &read_bytes, NULL)) {
    read_bytes = 0;
  }
  if (read_bytes > 0) {
    output.data = buf;
    output.length = (hzstd_int_t)read_bytes;
  }
  return output;
}

hzstd_process_spawn_result_t
hzstd_process_spawn(hzstd_str_t exe, hzstd_dynamic_array_t* argv, hzstd_dynamic_array_t* envp, hzstd_str_t cwd)
{
  hzstd_process_spawn_result_t result = { NULL, 0, NULL };

  // As in hzstd_spawn_process: malloc'd inputs, nothing on the GC.
  wchar_t* cmdline = NULL;
  wchar_t* workingDir = NULL;
  DWORD inputErr = process_spawn_inputs(exe, argv, cwd, &cmdline, &workingDir);
  if (inputErr != 0) {
    result.error_code = (int)inputErr;
    result.error_message = process_error_message(inputErr);
    return result;
  }

  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE stdin_read = NULL, stdin_write = NULL;
  HANDLE stdout_read = NULL, stdout_write = NULL;
  HANDLE stderr_read = NULL, stderr_write = NULL;

  if (!CreatePipe(&stdin_read, &stdin_write, &sa, 0) || !CreatePipe(&stdout_read, &stdout_write, &sa, 0)
      || !CreatePipe(&stderr_read, &stderr_write, &sa, 0)) {
    DWORD err = GetLastError();
    free(cmdline);
    free(workingDir);
    result.error_code = (int)err;
    result.error_message = process_error_message(err);
    if (stdin_read) {
      CloseHandle(stdin_read);
    }
    if (stdin_write) {
      CloseHandle(stdin_write);
    }
    if (stdout_read) {
      CloseHandle(stdout_read);
    }
    if (stdout_write) {
      CloseHandle(stdout_write);
    }
    if (stderr_read) {
      CloseHandle(stderr_read);
    }
    if (stderr_write) {
      CloseHandle(stderr_write);
    }
    return result;
  }

  // The parent-side ends must not be inherited by the child.
  SetHandleInformation(stdin_write, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(stdout_read, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(stderr_read, HANDLE_FLAG_INHERIT, 0);

  STARTUPINFOW si = { 0 };
  si.cb = sizeof(si);
  si.hStdInput = stdin_read;
  si.hStdOutput = stdout_write;
  si.hStdError = stderr_write;
  si.dwFlags |= STARTF_USESTDHANDLES;

  PROCESS_INFORMATION pi = { 0 };
  // All three streams are pipes: no console for the child, or one started
  // by a parent without a console (a detached [app]) opens a console window
  // of its own (see hzstd_spawn_process).
  BOOL ok = CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, workingDir, &si, &pi);
  DWORD createErr = ok ? 0 : GetLastError();
  free(cmdline);
  free(workingDir);

  // The child-side ends are only needed by the child process.
  CloseHandle(stdin_read);
  CloseHandle(stdout_write);
  CloseHandle(stderr_write);

  if (!ok) {
    DWORD err = createErr;
    result.error_code = (int)err;
    result.error_message = process_error_message(err);
    CloseHandle(stdin_write);
    CloseHandle(stdout_read);
    CloseHandle(stderr_read);
    return result;
  }

  hzstd_process_t* proc = malloc(sizeof(hzstd_process_t));
  proc->process_handle = pi.hProcess;
  proc->thread_handle = pi.hThread;
  proc->stdin_write = stdin_write;
  proc->stdout_read = stdout_read;
  proc->stderr_read = stderr_read;
  proc->exited = false;
  proc->exit_code = -1;

  result.handle = proc;
  return result;
}

hzstd_process_output_t hzstd_process_read_stdout(void* proc)
{
  return process_read_available_gc(proc ? ((hzstd_process_t*)proc)->stdout_read : NULL);
}

hzstd_process_output_t hzstd_process_read_stderr(void* proc)
{
  return process_read_available_gc(proc ? ((hzstd_process_t*)proc)->stderr_read : NULL);
}

bool hzstd_process_write_stdin(void* proc_, const void* data, hzstd_int_t length)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc || !proc->stdin_write) {
    return false;
  }
  size_t written = 0;
  while (written < (size_t)length) {
    size_t remaining = (size_t)length - written;
    DWORD to_write = remaining > 0xFFFFFFFFu ? 0xFFFFFFFFu : (DWORD)remaining;
    DWORD chunk = 0;
    if (!WriteFile(proc->stdin_write, (const char*)data + written, to_write, &chunk, NULL)) {
      return false;
    }
    written += chunk;
  }
  return true;
}

void hzstd_process_close_stdin(void* proc_)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc || !proc->stdin_write) {
    return;
  }
  CloseHandle(proc->stdin_write);
  proc->stdin_write = NULL;
}

bool hzstd_process_is_alive(void* proc_)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc) {
    return false;
  }
  if (proc->exited) {
    return false;
  }
  DWORD code = 0;
  if (!GetExitCodeProcess(proc->process_handle, &code)) {
    proc->exited = true;
    return false;
  }
  if (code == STILL_ACTIVE) {
    return true;
  }
  proc->exited = true;
  proc->exit_code = (int)code;
  return false;
}

// Same contract as the POSIX one: returns at once, reap with is_alive()/join().
void hzstd_process_kill(void* proc_)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc || proc->exited || !hzstd_process_is_alive(proc_)) {
    return;
  }
  TerminateProcess(proc->process_handle, 1);
}

int hzstd_process_join(void* proc_)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc) {
    return -1;
  }
  if (!proc->exited) {
    WaitForSingleObject(proc->process_handle, INFINITE);
    DWORD code = 0;
    GetExitCodeProcess(proc->process_handle, &code);
    proc->exited = true;
    proc->exit_code = (int)code;
  }
  return proc->exit_code;
}

void hzstd_process_release(void* proc_)
{
  hzstd_process_t* proc = (hzstd_process_t*)proc_;
  if (!proc) {
    return;
  }
  if (proc->stdin_write) {
    CloseHandle(proc->stdin_write);
  }
  if (proc->stdout_read) {
    CloseHandle(proc->stdout_read);
  }
  if (proc->stderr_read) {
    CloseHandle(proc->stderr_read);
  }
  CloseHandle(proc->process_handle);
  CloseHandle(proc->thread_handle);
  free(proc);
}

bool hzstd_process_get_memory_info(void* proc_, hzstd_process_memory_info_t* out)
{
  if (!proc_ || !out) {
    return false;
  }

  hzstd_process_t* proc = proc_;

  // Query through the handle CreateProcess already handed us rather than
  // reopening by pid (the Linux struct's field, which this one never had):
  // that handle keeps the pid reserved, so it still reports the child's final
  // counters after it exits, where an OpenProcess by pid would fail outright
  // or -- worse -- succeed against an unrelated process that reused the pid.
  if (!proc->process_handle) {
    return false;
  }

  PROCESS_MEMORY_COUNTERS_EX pmc;

  if (!GetProcessMemoryInfo(proc->process_handle, (PROCESS_MEMORY_COUNTERS*)&pmc, sizeof(pmc))) {
    return false;
  }

  out->resident = (int64_t)pmc.WorkingSetSize;
  out->peak_resident = (int64_t)pmc.PeakWorkingSetSize;
  out->committed = (int64_t)pmc.PrivateUsage;

  return true;
}