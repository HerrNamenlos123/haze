
#include <hzstd/hzstd_types.h>
#include <hzstd/include/hzstd_array.h>
#include <hzstd/include/hzstd_string.h>

#include "ffi/nfd.h"
#include "hzstd/include/hzstd_memory.h"
#include "hzstd/include/hzstd_string.h"
#include "hzstd/include/hzstd_platform.h"
#include "hzstd/include/hzstd_text.h"
#include "hzstd/include/hzstd_worker_job.h"
#include "nfd_common.c"

#if defined(HAZE_PLATFORM_WIN32)
#include "nfd_win.c"
#elif defined(HAZE_PLATFORM_LINUX)
#include "nfd_zenity.c"
#else
#error "Unsupported platform"
#endif

typedef enum {
  hz_filedialog_result_ok = 1,
  hz_filedialog_result_cancel = 2,
  hz_filedialog_result_error = 3,
} hz_filedialog_result_t;

// path is only valid when result == hz_filedialog_result_ok.
// error is only valid when result == hz_filedialog_result_error.
typedef struct {
  hz_filedialog_result_t result;
  hzstd_str_t path;
  hzstd_str_t error;
} hz_filedialog_path_result_t;

// error is only valid when result == hz_filedialog_result_error.
typedef struct {
  hz_filedialog_result_t result;
  hzstd_str_t error;
} hz_filedialog_multiple_result_t;

// A dialog blocks its thread until the user closes it -- the zenity backend
// waits for the zenity process, the Windows one runs the dialog's own message
// loop -- so each runs on a thread of its own while the calling task is
// suspended (hzstd_worker_job.h).

typedef enum {
  hz_filedialog_kind_open = 1,
  hz_filedialog_kind_open_multiple = 2,
  hz_filedialog_kind_save = 3,
  hz_filedialog_kind_folder = 4,
} hz_filedialog_kind_t;

typedef struct {
  hzstd_worker_job_t job;
  hz_filedialog_kind_t kind;
  // NULL for none. GC memory.
  const char *filters;
  nfdchar_t *defaultPath;

  nfdresult_t result;
  // What NFD returned, in its malloc'd memory until the task has copied it
  // (hz_filedialog_job_dispose).
  nfdchar_t *outPath;
  nfdpathset_t outPaths;
  // NFD keeps its error in one global, which another dialog may overwrite:
  // copied here as soon as the call returns.
  char error[NFD_MAX_STRLEN];
} hz_filedialog_job_t;

static void hz_filedialog_job_dispose(void *job_)
{
  hz_filedialog_job_t *job = job_;
  free(job->outPath);
  job->outPath = NULL;
  if (job->outPaths.buf) {
    NFD_PathSet_Free(&job->outPaths);
    memset(&job->outPaths, 0, sizeof(job->outPaths));
  }
}

static void hz_filedialog_job_run(void *arg)
{
  hz_filedialog_job_t *job = arg;
  nfdresult_t result = NFD_ERROR;
  switch (job->kind) {
  case hz_filedialog_kind_open: result = NFD_OpenDialog(job->filters, job->defaultPath, &job->outPath); break;
  case hz_filedialog_kind_open_multiple:
    result = NFD_OpenDialogMultiple(job->filters, job->defaultPath, &job->outPaths);
    break;
  case hz_filedialog_kind_save: result = NFD_SaveDialog(job->filters, job->defaultPath, &job->outPath); break;
  case hz_filedialog_kind_folder: result = NFD_PickFolder(job->defaultPath, &job->outPath); break;
  }
  if (result == NFD_ERROR) {
    NFDi_SafeStrncpy(job->error, NFD_GetError(), NFD_MAX_STRLEN);
  }
  job->result = result;
}

// Shows the dialog and suspends the task until it is closed. A suspension
// point.
static hz_filedialog_job_t *hz_filedialog_job(
    hzstd_context_t *ctx, hz_filedialog_kind_t kind, hzstd_str_t filters, hzstd_str_t defaultPath)
{
  hzstd_suspension_point(ctx);
  hz_filedialog_job_t *job
      = hzstd_worker_job_new(sizeof(hz_filedialog_job_t), hz_filedialog_job_dispose, "file dialog");
  job->kind = kind;
  job->filters = filters.length > 0 ? hzstd_cstr_from_str(hzstd_make_heap_allocator(), filters) : NULL;
  job->defaultPath = defaultPath.length > 0 ? hzstd_cstr_from_str(hzstd_make_heap_allocator(), defaultPath) : NULL;
  hzstd_worker_job_await(ctx, job, hz_filedialog_job_run);
  return job;
}

// The path the dialog returned, or an error when it is not UTF-8 text (a
// Linux name can be any bytes): no Haze path can name that file.
static hz_filedialog_path_result_t hz_filedialog_chosen(const char *c_path) {
  size_t length = strlen(c_path);
  if (!hzstd_text_is_valid_utf8(c_path, (hzstd_int_t)length)) {
    return (hz_filedialog_path_result_t){.result = hz_filedialog_result_error,
                                         .error = HZSTD_STRING("the chosen path is not UTF-8 text", 33)};
  }
  return (hz_filedialog_path_result_t){.result = hz_filedialog_result_ok,
                                       .path = hzstd_str_from_cstr_dup(hzstd_make_heap_allocator(), (char *)c_path)};
}

// What a dialog that returns one path ended with.
static hz_filedialog_path_result_t hz_filedialog_path_of(hz_filedialog_job_t *job)
{
  hz_filedialog_path_result_t result = { 0 };
  if (job->result == NFD_OKAY) {
    result = hz_filedialog_chosen(job->outPath);
  }
  else if (job->result == NFD_CANCEL) {
    result.result = hz_filedialog_result_cancel;
  }
  else {
    result.result = hz_filedialog_result_error;
    result.error = hzstd_str_from_shown_cstr(hzstd_make_heap_allocator(), job->error);
  }
  hz_filedialog_job_dispose(job);
  return result;
}

hz_filedialog_path_result_t
hz_filedialog_open_dialog(hzstd_context_t *ctx, hzstd_str_t filters, hzstd_str_t defaultPath) {
  return hz_filedialog_path_of(hz_filedialog_job(ctx, hz_filedialog_kind_open, filters, defaultPath));
}

hz_filedialog_multiple_result_t
hz_filedialog_open_dialog_multiple(hzstd_context_t *ctx, hzstd_str_t filters, hzstd_str_t defaultPath,
                                   hzstd_dynamic_array_t *outPaths) {
  hz_filedialog_job_t *job = hz_filedialog_job(ctx, hz_filedialog_kind_open_multiple, filters, defaultPath);
  hz_filedialog_multiple_result_t result = { .result = hz_filedialog_result_ok };
  if (job->result == NFD_OKAY) {
    for (size_t i = 0; i < NFD_PathSet_GetCount(&job->outPaths); ++i) {
      nfdchar_t *c_path = NFD_PathSet_GetPath(&job->outPaths, i);
      if (!hzstd_text_is_valid_utf8(c_path, (hzstd_int_t)strlen(c_path))) {
        hz_filedialog_job_dispose(job);
        return (hz_filedialog_multiple_result_t){.result = hz_filedialog_result_error,
                                                 .error = HZSTD_STRING("a chosen path is not UTF-8 text", 31)};
      }
    }
    hzstd_allocator_t arena = hzstd_make_arena_allocator(HZSTD_ARENA_OPTIONS("File dialog paths"));
    for (size_t i = 0; i < NFD_PathSet_GetCount(&job->outPaths); ++i) {
      nfdchar_t *c_path = NFD_PathSet_GetPath(&job->outPaths, i);
      hzstd_str_t path = hzstd_str_from_cstr_dup(arena, c_path);
      HZSTD_DYNAMIC_ARRAY_PUSH(outPaths, path);
    }
  }
  else if (job->result == NFD_CANCEL) {
    result.result = hz_filedialog_result_cancel;
  }
  else {
    result.result = hz_filedialog_result_error;
    result.error = hzstd_str_from_shown_cstr(hzstd_make_heap_allocator(), job->error);
  }
  hz_filedialog_job_dispose(job);
  return result;
}

hz_filedialog_path_result_t
hz_filedialog_save_dialog(hzstd_context_t *ctx, hzstd_str_t filters, hzstd_str_t defaultPath) {
  return hz_filedialog_path_of(hz_filedialog_job(ctx, hz_filedialog_kind_save, filters, defaultPath));
}

hz_filedialog_path_result_t
hz_filedialog_open_folder_dialog(hzstd_context_t *ctx, hzstd_str_t defaultPath) {
  return hz_filedialog_path_of(
      hz_filedialog_job(ctx, hz_filedialog_kind_folder, HZSTD_STRING(NULL, 0), defaultPath));
}
