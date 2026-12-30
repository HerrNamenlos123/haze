
// Child processes and standard input (S6-9): the waits whose length nobody
// bounds. They use libuv handles on the task's own loop and hold no thread:
// the task suspends, a callback of its loop readies it. Included after the
// platform file (hzstd_main.c): it uses the scheduler's internals
// (hzstd_sched.c) and, on Windows, the platform file's command line and error
// helpers.

// ── Child processes ──────────────────────────────────────────────────────────
//
// A record is malloc memory: Haze code only holds its address (the Process's
// handle). It belongs to the thread that spawned the child, whose loop its
// handles are on, and only that thread uses it. run and runCaptured own their
// record while they wait; a Process owns its record until join(). Every handle
// is closed with uv_close; a released record is freed once all of them are.
//
// Releasing a record of a running child leaves the child running: its pipes
// close, and its exit is still collected while the thread lives.
//
// Linux: the child is made with posix_spawnp, which does not copy this
// process's memory, and its exit is watched through a pidfd on the loop. No
// SIGCHLD handler is involved: each record waits for its own child only.

// How much of a Process's output is held for it. Past that the pipe is not
// read, so the child waits in its write as it does on a full pipe.
#define HZSTD_PIPE_HIGH_WATER ((size_t)1024 * 1024)

typedef struct hzstd_process_t hzstd_process_t;

typedef struct {
  uv_pipe_t handle;
  hzstd_process_t *process;
  bool open;    // the handle is initialized and not asked to close
  bool eof;     // nothing more comes (an output that is not piped has none)
  bool reading; // uv_read_start is on
  char *data;   // what was read and not yet taken, malloc memory
  size_t length;
  size_t capacity;
} hzstd_process_pipe_t;

struct hzstd_process_t {
  hzstd_sched_t *sched;  // the spawning thread's, NULL once that thread ended
  uint64_t owner;        // that thread's id
  hzstd_process_t *next; // the scheduler's list
  hzstd_process_t **link;
  // What reports the exit: on Linux a uv_poll_t on the pidfd, on Windows a
  // uv_async_t the system's wait callback sends. NULL once asked to close.
  uv_handle_t *watch;
#if FIBER__WINDOWS
  HANDLE process;
  HANDLE wait;
#else
  int pidfd; // open while `watch` is
#endif
  int pid;
  bool exited;
  int exit_code;    // -1 when a signal ended it
  bool keep_all;    // run and runCaptured: the output is read to its end
  bool released;    // nobody owns it any more: freed once `handles` is 0
  unsigned handles; // handles that are open or closing
  hzstd_task_t *waiter; // the task suspended in run, runCaptured or join
  bool waiter_wants_output;
  size_t writes; // uv_write requests on the child's stdin that are not done
  hzstd_process_pipe_t in, out, err;
};

// A write to a child's stdin that could not be taken at once. The bytes are
// copied: libuv reads them after the writing task may be gone.
struct hzstd_process_write_t {
  uv_write_t request;
  hzstd_process_t *process;
  hzstd_sched_t *sched; // the thread's, whose child_writes counts it
  hzstd_task_t *task; // NULL once its task was killed
  int status;
  bool done;
  char data[];
};

typedef enum {
  HZSTD_STDIO_INHERIT, // the parent's three streams
  HZSTD_STDIO_CAPTURE, // the parent's stdin, stdout and stderr piped
  HZSTD_STDIO_PIPED,   // all three piped
} hzstd_process_stdio_t;

static void hzstd_process_free(hzstd_process_t *p)
{
  if (p->sched != NULL) {
    *p->link = p->next;
    if (p->next != NULL) {
      p->next->link = p->link;
    }
  }
#if FIBER__WINDOWS
  if (p->process != NULL) {
    CloseHandle(p->process);
  }
#endif
  free(p->out.data);
  free(p->err.data);
  free(p);
}

static void hzstd_process_handle_gone(hzstd_process_t *p)
{
  p->handles--;
  if (p->handles == 0 && p->released) {
    hzstd_process_free(p);
  }
}

static void hzstd_process_pipe_closed(uv_handle_t *handle)
{
  hzstd_process_handle_gone(((hzstd_process_pipe_t *)handle->data)->process);
}

static void hzstd_process_pipe_close(hzstd_process_pipe_t *pipe)
{
  if (!pipe->open) {
    return;
  }
  pipe->open = false;
  pipe->reading = false;
  uv_close((uv_handle_t *)&pipe->handle, hzstd_process_pipe_closed);
}

static void hzstd_process_watch_closed(uv_handle_t *handle)
{
  hzstd_process_t *p = handle->data;
  free(handle);
  hzstd_process_handle_gone(p);
}

static void hzstd_process_watch_close(hzstd_process_t *p)
{
  if (p->watch == NULL) {
    return;
  }
#if FIBER__WINDOWS
  // Returns once a running callback is done: nothing sends the async after.
  if (p->wait != NULL) {
    UnregisterWaitEx(p->wait, INVALID_HANDLE_VALUE);
    p->wait = NULL;
  }
#endif
  uv_close(p->watch, hzstd_process_watch_closed);
  p->watch = NULL;
#if !FIBER__WINDOWS
  close(p->pidfd); // allowed once the poll handle is asked to close
#endif
}

// Readies the waiting task once what it waits for is there.
static void hzstd_process_progress(hzstd_process_t *p)
{
  hzstd_task_t *t = p->waiter;
  if (t == NULL || !p->exited || (p->waiter_wants_output && !(p->out.eof && p->err.eof))) {
    return;
  }
  p->waiter = NULL;
  t->state = HZSTD_TASK_READY;
  hzstd_ready_push(t->thread->sched, t);
}

static void hzstd_process_exited(hzstd_process_t *p, int exit_code)
{
  p->exited = true;
  p->exit_code = exit_code;
  hzstd_process_watch_close(p);
  hzstd_process_progress(p);
}

static void hzstd_process_release(hzstd_process_t *p)
{
  p->released = true;
  p->waiter = NULL;
  hzstd_process_pipe_close(&p->in);
  hzstd_process_pipe_close(&p->out);
  hzstd_process_pipe_close(&p->err);
  if (p->watch != NULL) {
    uv_unref(p->watch); // still running: its exit closes the watch
  }
  if (p->handles == 0) {
    hzstd_process_free(p);
  }
}

// ── The pipes ────────────────────────────────────────────────────────────────

static void hzstd_process_alloc(uv_handle_t *handle, size_t suggested, uv_buf_t *buf)
{
  (void)suggested;
  hzstd_process_pipe_t *pipe = handle->data;
  if (pipe->capacity - pipe->length < 4096) {
    size_t capacity = pipe->capacity == 0 ? 8192 : pipe->capacity * 2;
    char *grown = realloc(pipe->data, capacity);
    if (grown == NULL) {
      hzstd_trap_ccstr("System Out Of Memory while reading a child process's output");
    }
    pipe->data = grown;
    pipe->capacity = capacity;
  }
  size_t room = pipe->capacity - pipe->length;
  *buf = uv_buf_init(pipe->data + pipe->length, (unsigned)(room < (1u << 30) ? room : (1u << 30)));
}

static void hzstd_process_read(uv_stream_t *stream, ssize_t count, const uv_buf_t *buf)
{
  (void)buf;
  hzstd_process_pipe_t *pipe = stream->data;
  hzstd_process_t *p = pipe->process;
  if (count > 0) {
    pipe->length += (size_t)count;
    if (!p->keep_all && pipe->length >= HZSTD_PIPE_HIGH_WATER) {
      uv_read_stop(stream);
      pipe->reading = false;
    }
  }
  else if (count < 0) {
    // The end, or a failed read: nothing more comes either way.
    pipe->eof = true;
    hzstd_process_pipe_close(pipe);
    hzstd_process_progress(p);
  }
}

static void hzstd_process_pipe_read(hzstd_process_pipe_t *pipe)
{
  int rc = uv_read_start((uv_stream_t *)&pipe->handle, hzstd_process_alloc, hzstd_process_read);
  if (rc != 0) {
    hzstd_panic_fmt("A child process's output could not be read: %s", uv_strerror(rc));
  }
  pipe->reading = true;
}

static void hzstd_process_close_file(uv_file fd)
{
#if FIBER__WINDOWS
  _close(fd);
#else
  close(fd);
#endif
}

#if !FIBER__WINDOWS
// A file descriptor above the standard three: in a program started with one of
// those closed a new descriptor takes its number, where libuv never closes it
// and the dup2 of a child's own stream would hit it. The descriptor, or
// libuv's error with `fd` closed.
static int hzstd_process_fd_above_std(int fd)
{
  if (fd > STDERR_FILENO) {
    return fd;
  }
  int moved = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
  int error = moved < 0 ? -errno : moved;
  close(fd);
  return error;
}
#endif

// A pipe between the record and a child: `child` is the child's end, which the
// caller closes after the spawn. 0, or libuv's error.
static int hzstd_process_pipe_make(hzstd_process_t *p, hzstd_process_pipe_t *pipe, bool child_reads, uv_file *child)
{
  uv_file fds[2]; // the read end, the write end
  int rc = uv_pipe(fds, child_reads ? 0 : UV_NONBLOCK_PIPE, child_reads ? UV_NONBLOCK_PIPE : 0);
  if (rc != 0) {
    return rc;
  }
#if !FIBER__WINDOWS
  for (int i = 0; i < 2; i++) {
    fds[i] = hzstd_process_fd_above_std(fds[i]);
  }
  if (fds[0] < 0 || fds[1] < 0) {
    int error = fds[0] < 0 ? fds[0] : fds[1];
    for (int i = 0; i < 2; i++) {
      if (fds[i] >= 0) {
        close(fds[i]);
      }
    }
    return error;
  }
#endif
  uv_file ours = child_reads ? fds[1] : fds[0];
  *child = child_reads ? fds[0] : fds[1];
  rc = uv_pipe_init(&p->sched->loop, &pipe->handle, 0);
  if (rc != 0) {
    hzstd_process_close_file(ours);
    return rc;
  }
  pipe->handle.data = pipe;
  pipe->open = true;
  pipe->eof = false;
  p->handles++;
  rc = uv_pipe_open(&pipe->handle, ours);
  if (rc != 0) {
    hzstd_process_close_file(ours);
    return rc;
  }
  // Keeps no loop alive by itself: a task waiting for the child refs it.
  uv_unref((uv_handle_t *)&pipe->handle);
  return 0;
}

static hzstd_process_t *hzstd_process_new(hzstd_context_t *ctx, bool keep_all)
{
  hzstd_process_t *p = calloc(1, sizeof(hzstd_process_t));
  if (p == NULL) {
    hzstd_panic("System Out Of Memory while spawning a process");
  }
  p->sched = ctx->thread->sched;
  p->owner = ctx->thread->id;
  p->keep_all = keep_all;
  p->exit_code = -1;
  p->in.process = p;
  p->out.process = p;
  p->err.process = p;
  p->out.eof = true;
  p->err.eof = true;
  p->next = p->sched->processes;
  p->link = &p->sched->processes;
  if (p->next != NULL) {
    p->next->link = &p->next;
  }
  p->sched->processes = p;
  return p;
}

// ── SIGPIPE ──────────────────────────────────────────────────────────────────
//
// A write to a child that closed its stdin must fail, not end the program, and
// the program's own SIGPIPE stays as it was (`program | head` ends it). So
// around what writes to a child the calling thread blocks the signal and takes
// the one the write raised before it unblocks it. A thread that already had it
// blocked keeps what is pending. Windows has no such signal.

typedef struct {
#if !FIBER__WINDOWS
  sigset_t before;
#else
  char none;
#endif
} hzstd_sigpipe_t;

static void hzstd_sigpipe_hold(hzstd_sigpipe_t *held)
{
#if !FIBER__WINDOWS
  sigset_t pipe;
  sigemptyset(&pipe);
  sigaddset(&pipe, SIGPIPE);
  if (pthread_sigmask(SIG_BLOCK, &pipe, &held->before) != 0) {
    hzstd_trap_ccstr("Internal Runtime Error: SIGPIPE could not be blocked");
  }
#else
  (void)held;
#endif
}

static void hzstd_sigpipe_release(hzstd_sigpipe_t *held)
{
#if !FIBER__WINDOWS
  if (sigismember(&held->before, SIGPIPE)) {
    return;
  }
  sigset_t pipe;
  sigemptyset(&pipe);
  sigaddset(&pipe, SIGPIPE);
  struct timespec at_once = { 0 };
  while (sigtimedwait(&pipe, NULL, &at_once) < 0 && errno == EINTR) {
  }
  pthread_sigmask(SIG_SETMASK, &held->before, NULL);
#else
  (void)held;
#endif
}

// uv_run of a thread's loop, which also carries on the writes that wait.
static void hzstd_streams_run_loop(hzstd_sched_t *s, uv_run_mode mode)
{
  if (s->child_writes == 0) {
    uv_run(&s->loop, mode);
    return;
  }
  hzstd_sigpipe_t held;
  hzstd_sigpipe_hold(&held);
  uv_run(&s->loop, mode);
  hzstd_sigpipe_release(&held);
}

// ── Spawning, per platform ───────────────────────────────────────────────────
//
// hzstd_process_start: 0 and the record in *out, or the error number (errno on
// Linux, the Win32 error code on Windows) that hzstd_process_error_text names.

#if !FIBER__WINDOWS

#include <spawn.h>
#include <sys/syscall.h>
#include <sys/wait.h>

extern char **environ;

// A NULL-terminated array of C strings, in ONE malloc'd block: the pointer
// array, then every string copied by its length and NUL-terminated. (A str is
// pointer + length and is not NUL-terminated.) `first`, when given, becomes
// element 0 (the program, for argv).
static char *hzstd_process_copy_cstr(char **cursor, hzstd_str_t s)
{
  char *dst = *cursor;
  if (s.length > 0) {
    memcpy(dst, s.data, (size_t)s.length);
  }
  dst[s.length] = '\0';
  *cursor = dst + s.length + 1;
  return dst;
}

static char **hzstd_process_cstr_block(const hzstd_str_t *first, hzstd_dynamic_array_t *arr)
{
  size_t count = hzstd_dynamic_array_size(arr);
  hzstd_str_t *elems = (hzstd_str_t *)hzstd_dynamic_array_raw_buffer(arr);
  size_t total = count + (first ? 1 : 0);
  size_t bytes = sizeof(char *) * (total + 1);
  if (first) {
    bytes += (size_t)first->length + 1;
  }
  for (size_t i = 0; i < count; ++i) {
    bytes += (size_t)elems[i].length + 1;
  }
  char **out = malloc(bytes);
  if (!out) {
    return NULL;
  }
  char *cursor = (char *)(out + total + 1);
  size_t k = 0;
  if (first) {
    out[k++] = hzstd_process_copy_cstr(&cursor, *first);
  }
  for (size_t i = 0; i < count; ++i) {
    out[k++] = hzstd_process_copy_cstr(&cursor, elems[i]);
  }
  out[k] = NULL;
  return out;
}

static char *hzstd_process_error_text(int err)
{
  char buf[256];
  const char *msg = strerror_r(err, buf, sizeof(buf)); // GNU's: returns the text
  size_t len = strlen(msg);
  char *gc = hzstd_heap_allocate_unscanned(len + 1, "process error message");
  memcpy(gc, msg, len + 1);
  return gc;
}

// Takes the child's exit status if it has one. The exit code is -1 when a
// signal ended the child, and also when its status is gone: collected by
// foreign C code (waitpid on any child) or by the system (SIGCHLD ignored).
static void hzstd_process_reap(hzstd_process_t *p)
{
  int status = 0;
  pid_t got;
  do {
    got = waitpid(p->pid, &status, WNOHANG);
  } while (got < 0 && errno == EINTR);
  if (got == 0) {
    return; // it still runs
  }
  if (got < 0 && errno != ECHILD) {
    hzstd_trap_ccstr("Internal Runtime Error: a child process could not be waited for");
  }
  hzstd_process_exited(p, got == p->pid && WIFEXITED(status) ? WEXITSTATUS(status) : -1);
}

// The pidfd is readable: the child ended.
static void hzstd_process_on_exit(uv_poll_t *handle, int status, int events)
{
  (void)events;
  if (status < 0) {
    hzstd_trap_ccstr("Internal Runtime Error: a child process's exit could not be watched");
  }
  hzstd_process_reap(handle->data);
}

// Watches the child just spawned. Until its status is taken its pid is its
// own, so the pidfd is of this child.
static void hzstd_process_watch(hzstd_process_t *p)
{
  int fd = (int)syscall(SYS_pidfd_open, p->pid, 0);
  if (fd < 0) {
    // No such process: the status was taken already (see hzstd_process_reap).
    if (errno == ESRCH) {
      p->exited = true;
      return;
    }
    int error = errno;
    hzstd_process_release(p);
    hzstd_panic_fmt("A child process cannot be watched: pidfd_open failed: %s (Linux 5.3 or newer is needed)", strerror(error));
  }
  fd = hzstd_process_fd_above_std(fd);
  uv_poll_t *watch = malloc(sizeof(uv_poll_t));
  if (fd < 0 || watch == NULL || uv_poll_init(&p->sched->loop, watch, fd) != 0 ||
      uv_poll_start(watch, UV_READABLE, hzstd_process_on_exit) != 0) {
    hzstd_panic("The wait for a child process could not be made");
  }
  watch->data = p;
  p->pidfd = fd;
  p->watch = (uv_handle_t *)watch;
  p->handles++;
  uv_unref(p->watch);
}

// The child is made as posix_spawnp makes it: `exe` without a slash is found
// in this process's PATH, signals this program ignores stay ignored, and the
// signal mask is the one this program started with, not the one Haze set
// (hzstd_signals_block): a blocked SIGINT or SIGTERM is inherited across exec
// and the child could no longer be interrupted.
static int hzstd_process_start(hzstd_context_t *ctx,
                               hzstd_str_t exe,
                               hzstd_dynamic_array_t *argv,
                               hzstd_dynamic_array_t *envp,
                               hzstd_str_t cwd,
                               hzstd_process_stdio_t stdio,
                               hzstd_process_t **out)
{
  // One malloc'd block each for argv and the environment; the working
  // directory is a scratch copy.
  char **argv_c = hzstd_process_cstr_block(&exe, argv);
  char **envp_c = hzstd_dynamic_array_size(envp) > 0 ? hzstd_process_cstr_block(NULL, envp) : NULL;
  HZSTD_SCRATCH_CSTR(cwd_c, cwd);
  if (!argv_c || (hzstd_dynamic_array_size(envp) > 0 && !envp_c) || !cwd_c) {
    free(argv_c);
    free(envp_c);
    return ENOMEM;
  }

  posix_spawn_file_actions_t actions;
  posix_spawnattr_t attrs;
  int error = posix_spawn_file_actions_init(&actions);
  if (error != 0) {
    free(argv_c);
    free(envp_c);
    return error;
  }
  error = posix_spawnattr_init(&attrs);
  if (error != 0) {
    posix_spawn_file_actions_destroy(&actions);
    free(argv_c);
    free(envp_c);
    return error;
  }
  error = posix_spawnattr_setsigmask(&attrs, &g_hzstd_startup_sigmask);
  if (error == 0) {
    error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETSIGMASK);
  }

  hzstd_process_t *p = hzstd_process_new(ctx, stdio != HZSTD_STDIO_PIPED);
  uv_file child[3] = { -1, -1, -1 }; // the pipe ends to close here
  hzstd_process_pipe_t *pipes[3] = { &p->in, &p->out, &p->err };
  for (int i = 0; i < 3 && error == 0; i++) {
    bool piped = stdio == HZSTD_STDIO_PIPED || (stdio == HZSTD_STDIO_CAPTURE && i > 0);
    if (piped) {
      error = -hzstd_process_pipe_make(p, pipes[i], i == 0, &child[i]);
      if (error == 0) {
        error = posix_spawn_file_actions_adddup2(&actions, child[i], i);
      }
    }
  }
  if (error == 0 && cwd.length > 0) {
    error = posix_spawn_file_actions_addchdir_np(&actions, cwd_c);
  }
  pid_t pid = 0;
  if (error == 0) {
    error = posix_spawnp(&pid, argv_c[0], &actions, &attrs, argv_c, envp_c ? envp_c : environ);
  }

  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attrs);
  for (int i = 0; i < 3; i++) {
    if (child[i] >= 0) {
      close(child[i]);
    }
  }
  free(argv_c);
  free(envp_c);
  if (error != 0) {
    hzstd_process_release(p);
    return error;
  }
  p->pid = pid;
  hzstd_process_watch(p);
  if (p->out.open) {
    hzstd_process_pipe_read(&p->out);
    hzstd_process_pipe_read(&p->err);
  }
  *out = p;
  return 0;
}

// The child's status is not taken yet (the callers see to that), so the pid is
// its own. A failure (it ran as another user) leaves it to join.
static void hzstd_process_terminate(hzstd_process_t *p)
{
  kill(p->pid, SIGTERM);
}

#else // FIBER__WINDOWS

// Not uv_spawn: libuv ends the children it spawned when this process ends
// (a job object), and Haze ends no process it was not asked to end. The child
// is made with CreateProcessW; the system's wait thread reports its exit
// through an async handle of the loop. Written but not compiled or run before
// the Windows verification.

static char *hzstd_process_error_text(int err)
{
  return process_error_message((DWORD)err);
}

// On a thread of the system's wait pool: only the async is touched.
static VOID CALLBACK hzstd_process_wait_done(PVOID arg, BOOLEAN timed_out)
{
  (void)timed_out;
  uv_async_send((uv_async_t *)arg);
}

static void hzstd_process_on_exit(uv_async_t *handle)
{
  hzstd_process_t *p = handle->data;
  DWORD code = 0;
  if (!GetExitCodeProcess(p->process, &code)) {
    code = (DWORD)-1;
  }
  hzstd_process_exited(p, (int)code);
}

static int hzstd_process_start(hzstd_context_t *ctx,
                               hzstd_str_t exe,
                               hzstd_dynamic_array_t *argv,
                               hzstd_dynamic_array_t *envp,
                               hzstd_str_t cwd,
                               hzstd_process_stdio_t stdio,
                               hzstd_process_t **out)
{
  (void)envp; // not applied on Windows (the child inherits this process's)
  wchar_t *cmdline = NULL;
  wchar_t *workingDir = NULL;
  DWORD inputErr = process_spawn_inputs(exe, argv, cwd, &cmdline, &workingDir);
  if (inputErr != 0) {
    return (int)inputErr;
  }

  hzstd_process_t *p = hzstd_process_new(ctx, stdio != HZSTD_STDIO_PIPED);
  uv_file child[3] = { -1, -1, -1 };
  hzstd_process_pipe_t *pipes[3] = { &p->in, &p->out, &p->err };
  STARTUPINFOW si = { 0 };
  si.cb = sizeof(si);
  HANDLE *targets[3] = { &si.hStdInput, &si.hStdOutput, &si.hStdError };
  DWORD error = 0;
  for (int i = 0; i < 3 && error == 0; i++) {
    bool piped = stdio == HZSTD_STDIO_PIPED || (stdio == HZSTD_STDIO_CAPTURE && i > 0);
    if (!piped) {
      continue;
    }
    if (hzstd_process_pipe_make(p, pipes[i], i == 0, &child[i]) != 0) {
      error = ERROR_NO_SYSTEM_RESOURCES;
      break;
    }
    *targets[i] = (HANDLE)uv_get_osfhandle(child[i]);
    if (!SetHandleInformation(*targets[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
      error = GetLastError();
    }
    si.dwFlags |= STARTF_USESTDHANDLES;
  }

  PROCESS_INFORMATION pi = { 0 };
  if (error == 0) {
    // A child whose output goes to pipes needs no console. Without
    // CREATE_NO_WINDOW, a console program started by a parent that has none
    // (an [app] started from Explorer or at login: its console is detached)
    // gets a console window of its own, which flashes up for as long as it
    // runs (measured 2026-11-04). With inherited streams the child is meant
    // to share the parent's console.
    DWORD flags = stdio == HZSTD_STDIO_INHERIT ? 0 : CREATE_NO_WINDOW;
    if (!CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, flags, NULL, workingDir, &si, &pi)) {
      error = GetLastError();
    }
  }
  free(cmdline);
  free(workingDir);
  // The child holds its own copies: the reads end when it does.
  for (int i = 0; i < 3; i++) {
    if (child[i] >= 0) {
      _close(child[i]);
    }
  }
  if (error != 0) {
    hzstd_process_release(p);
    return (int)error;
  }
  CloseHandle(pi.hThread);
  p->process = pi.hProcess;
  p->pid = (int)pi.dwProcessId;

  uv_async_t *watch = malloc(sizeof(uv_async_t));
  if (watch == NULL || uv_async_init(&p->sched->loop, watch, hzstd_process_on_exit) != 0) {
    hzstd_panic("The wait for a child process could not be made");
  }
  watch->data = p;
  uv_unref((uv_handle_t *)watch);
  p->watch = (uv_handle_t *)watch;
  p->handles++;
  if (!RegisterWaitForSingleObject(&p->wait, p->process, hzstd_process_wait_done, watch, INFINITE, WT_EXECUTEINWAITTHREAD | WT_EXECUTEONLYONCE)) {
    hzstd_panic("The wait for a child process could not be registered");
  }

  if (p->out.open) {
    hzstd_process_pipe_read(&p->out);
    hzstd_process_pipe_read(&p->err);
  }
  *out = p;
  return 0;
}

static void hzstd_process_terminate(hzstd_process_t *p)
{
  TerminateProcess(p->process, 1);
}

#endif // FIBER__WINDOWS

// ── run and runCaptured ──────────────────────────────────────────────────────

// Suspends the calling task until the child exited, and with `output` until
// both of its outputs ended too. The task owns or holds the record meanwhile
// (task->process): killed, it releases it.
static void hzstd_process_await(hzstd_context_t *ctx, hzstd_process_t *p, bool output)
{
  hzstd_task_t *t = ctx->task;
  t->process = p;
  if (p->exited && (!output || (p->out.eof && p->err.eof))) {
    return;
  }
  p->waiter = t;
  p->waiter_wants_output = output;
  // What it waits for is work of the loop, so no deadlock is seen meanwhile.
  if (p->watch != NULL) {
    uv_ref(p->watch);
  }
  if (output && p->out.open) {
    uv_ref((uv_handle_t *)&p->out.handle);
  }
  if (output && p->err.open) {
    uv_ref((uv_handle_t *)&p->err.handle);
  }
  t->state = HZSTD_TASK_SUSPENDED;
  hzstd_task_suspend(ctx);
  if (p->waiter != NULL || !p->exited) {
    hzstd_panic("Internal Runtime Error: a task resumed before the child process it waits for ended");
  }
}

// An output as the Haze result wants it: an unscanned GC block, NUL-terminated.
static char *hzstd_process_output_to_gc(const hzstd_process_pipe_t *pipe)
{
  char *gc = hzstd_heap_allocate_unscanned(pipe->length + 1, "process output");
  if (pipe->length > 0) {
    memcpy(gc, pipe->data, pipe->length);
  }
  gc[pipe->length] = '\0';
  return gc;
}

int hzstd_spawn_process(hzstd_context_t *ctx,
                        hzstd_str_t exe,
                        hzstd_dynamic_array_t *argv,
                        hzstd_dynamic_array_t *envp,
                        hzstd_str_t cwd,
                        bool inherit_stdio,
                        hzstd_process_result_t *out)
{
  out->exit_code = -1;
  // Empty: a spawn that fails leaves stdout untouched.
  out->stdout_data = NULL;
  out->stdout_length = 0;
  out->stderr_data = NULL;
  out->stderr_length = 0;
  hzstd_suspension_point(ctx); // before the child exists

  hzstd_process_t *p = NULL;
  int error = hzstd_process_start(ctx, exe, argv, envp, cwd, inherit_stdio ? HZSTD_STDIO_INHERIT : HZSTD_STDIO_CAPTURE, &p);
  if (error != 0) {
    out->stderr_data = hzstd_process_error_text(error);
    out->stderr_length = (hzstd_int_t)strlen(out->stderr_data);
    return error;
  }
  hzstd_process_await(ctx, p, true);
  if (!inherit_stdio) {
    out->stdout_data = hzstd_process_output_to_gc(&p->out);
    out->stdout_length = (hzstd_int_t)p->out.length;
    out->stderr_data = hzstd_process_output_to_gc(&p->err);
    out->stderr_length = (hzstd_int_t)p->err.length;
  }
  out->exit_code = p->exit_code;
  ctx->task->process = NULL;
  hzstd_process_release(p);
  return 0;
}

// ── A background process (process.spawn) ─────────────────────────────────────

hzstd_process_spawn_result_t
hzstd_process_spawn(hzstd_context_t *ctx, hzstd_str_t exe, hzstd_dynamic_array_t *argv, hzstd_dynamic_array_t *envp, hzstd_str_t cwd)
{
  hzstd_process_spawn_result_t result = { .handle = NULL, .error_code = 0, .error_message = NULL };
  hzstd_process_t *p = NULL;
  int error = hzstd_process_start(ctx, exe, argv, envp, cwd, HZSTD_STDIO_PIPED, &p);
  if (error != 0) {
    result.error_code = error;
    result.error_message = hzstd_process_error_text(error);
    return result;
  }
  result.handle = p;
  return result;
}

static hzstd_process_t *hzstd_process_owned(void *handle)
{
  hzstd_process_t *p = handle;
  if (p->owner != hzstd_current_thread->id || p->sched == NULL) {
    hzstd_panic("A process.Process can only be used on the thread that spawned it");
  }
  return p;
}

static void hzstd_process_ref(hzstd_process_t *p, bool ref)
{
  uv_handle_t *handles[3] = {
    p->watch,
    p->out.open ? (uv_handle_t *)&p->out.handle : NULL,
    p->err.open ? (uv_handle_t *)&p->err.handle : NULL,
  };
  for (int i = 0; i < 3; i++) {
    if (handles[i] != NULL) {
      ref ? uv_ref(handles[i]) : uv_unref(handles[i]);
    }
  }
}

// The calls that do not wait look at what the loop brought, so they first give
// it a turn, until it brings nothing more: a task that polls without ever
// suspending would never see the child write or exit otherwise. Only from a
// task, which never runs inside uv_run.
static void hzstd_process_pump(hzstd_process_t *p)
{
  for (;;) {
    size_t length = p->out.length + p->err.length;
    int ended = p->exited + p->out.eof + p->err.eof;
    // uv_run only polls while something referenced is active.
    hzstd_process_ref(p, true);
    hzstd_streams_run_loop(p->sched, UV_RUN_NOWAIT);
    hzstd_process_ref(p, false);
    if (length == p->out.length + p->err.length && ended == p->exited + p->out.eof + p->err.eof) {
      return;
    }
  }
}

static hzstd_process_output_t hzstd_process_take(void *handle, bool from_stderr)
{
  hzstd_process_t *p = hzstd_process_owned(handle);
  hzstd_process_pump(p);
  hzstd_process_pipe_t *pipe = from_stderr ? &p->err : &p->out;
  hzstd_process_output_t output = { .data = NULL, .length = 0, .ended = pipe->eof };
  if (pipe->length > 0) {
    // Allocated first: an allocation limit panic leaves the bytes where they are.
    output.data = hzstd_heap_allocate_unscanned(pipe->length, "process output");
    memcpy(output.data, pipe->data, pipe->length);
    output.length = (hzstd_int_t)pipe->length;
    pipe->length = 0;
  }
  if (pipe->open && !pipe->reading) {
    hzstd_process_pipe_read(pipe); // it was full
  }
  return output;
}

hzstd_process_output_t hzstd_process_read_stdout(void *proc)
{
  return hzstd_process_take(proc, false);
}

hzstd_process_output_t hzstd_process_read_stderr(void *proc)
{
  return hzstd_process_take(proc, true);
}

static void hzstd_process_written(uv_write_t *request, int status)
{
  struct hzstd_process_write_t *w = request->data;
  hzstd_process_t *p = w->process;
  w->done = true;
  w->status = status;
  p->writes--;
  w->sched->child_writes--;
  if (p->writes == 0 && p->in.open) {
    uv_unref((uv_handle_t *)&p->in.handle);
  }
  if (w->task == NULL) {
    free(w);
    return;
  }
  w->task->state = HZSTD_TASK_READY;
  hzstd_ready_push(w->task->thread->sched, w->task);
}

bool hzstd_process_write_stdin(hzstd_context_t *ctx, void *proc, const void *data, hzstd_int_t length)
{
  hzstd_process_t *p = hzstd_process_owned(proc);
  if (!p->in.open) {
    return false;
  }
  uv_stream_t *stream = (uv_stream_t *)&p->in.handle;
  size_t written = 0;
  bool broken = false;
  hzstd_sigpipe_t held;
  hzstd_sigpipe_hold(&held);
  // What the pipe takes now goes at once (never while an earlier write waits:
  // libuv answers UV_EAGAIN then, so the order stays).
  while (written < (size_t)length) {
    size_t left = (size_t)length - written;
    uv_buf_t buf = uv_buf_init((char *)data + written, (unsigned)(left < (1u << 30) ? left : (1u << 30)));
    int rc = uv_try_write(stream, &buf, 1);
    if (rc == UV_EAGAIN) {
      break;
    }
    if (rc < 0) {
      broken = true;
      break;
    }
    written += (size_t)rc;
  }
  hzstd_sigpipe_release(&held);
  if (broken) {
    return false;
  }
  if (written == (size_t)length) {
    return true;
  }
  // The rest waits for the child to read: the task is suspended meanwhile.
  hzstd_suspension_point(ctx);
  size_t left = (size_t)length - written;
  if (left > (1u << 30)) {
    hzstd_panic("A single write of more than 1 GiB to a child process's stdin");
  }
  struct hzstd_process_write_t *w = malloc(sizeof(struct hzstd_process_write_t) + left);
  if (w == NULL) {
    hzstd_panic("System Out Of Memory while writing to a child process");
  }
  memcpy(w->data, (const char *)data + written, left);
  w->request.data = w;
  w->process = p;
  w->sched = p->sched;
  w->task = ctx->task;
  w->status = 0;
  w->done = false;
  uv_buf_t buf = uv_buf_init(w->data, (unsigned)left);
  hzstd_sigpipe_hold(&held);
  int rc = uv_write(&w->request, stream, &buf, 1, hzstd_process_written);
  hzstd_sigpipe_release(&held);
  if (rc != 0) {
    free(w);
    return false;
  }
  p->writes++;
  w->sched->child_writes++;
  uv_ref((uv_handle_t *)stream);
  ctx->task->process_write = w;
  ctx->task->state = HZSTD_TASK_SUSPENDED;
  hzstd_task_suspend(ctx);
  if (!w->done) {
    hzstd_panic("Internal Runtime Error: a task resumed before its write to a child process was done");
  }
  ctx->task->process_write = NULL;
  bool ok = w->status == 0;
  free(w);
  return ok;
}

void hzstd_process_close_stdin(void *proc)
{
  hzstd_process_pipe_close(&hzstd_process_owned(proc)->in);
}

bool hzstd_process_is_alive(void *proc)
{
  hzstd_process_t *p = hzstd_process_owned(proc);
  if (!p->exited) {
    hzstd_process_pump(p);
  }
  return !p->exited;
}

// Asks the child to stop and returns at once. A child that already exited is
// left alone, so a recycled pid is never signalled.
void hzstd_process_kill(void *proc)
{
  if (hzstd_process_is_alive(proc)) {
    hzstd_process_terminate(proc);
  }
}

int hzstd_process_join(hzstd_context_t *ctx, void *proc)
{
  hzstd_process_t *p = hzstd_process_owned(proc);
  if (!p->exited) {
    hzstd_suspension_point(ctx);
    hzstd_process_await(ctx, p, false);
    ctx->task->process = NULL;
  }
  int code = p->exit_code;
  hzstd_process_release(p);
  return code;
}

#if !FIBER__WINDOWS

bool hzstd_process_get_memory_info(void *proc_, hzstd_process_memory_info_t *out)
{
  hzstd_process_t *p = hzstd_process_owned(proc_);
  if (!out || p->exited) {
    return false; // its pid may be another process's by now
  }

  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/status", p->pid);

  FILE *f = fopen(path, "r");
  if (!f) {
    return false;
  }

  out->resident = INT64_MAX;
  out->peak_resident = INT64_MAX;
  out->committed = INT64_MAX;

  int64_t resident = -1;
  int64_t swap = -1;
  bool got_peak = false;

  char line[256];

  while (fgets(line, sizeof(line), f)) {

    if (resident < 0 && strncmp(line, "VmRSS:", 6) == 0) {
      resident = strtoll(line + 6, NULL, 10) * 1024LL;
      out->resident = resident;
    }
    else if (swap < 0 && strncmp(line, "VmSwap:", 7) == 0) {
      swap = strtoll(line + 7, NULL, 10) * 1024LL;
    }
    else if (!got_peak && strncmp(line, "VmHWM:", 6) == 0) {
      out->peak_resident = strtoll(line + 6, NULL, 10) * 1024LL;
      got_peak = true;
    }

    if (resident >= 0 && swap >= 0 && got_peak) {
      break;
    }
  }

  fclose(f);

  if (resident >= 0 && swap >= 0) {
    out->committed = resident + swap;
  }

  return true;
}

#else // FIBER__WINDOWS

bool hzstd_process_get_memory_info(void *proc_, hzstd_process_memory_info_t *out)
{
  // Queried through the handle CreateProcess gave: it keeps the pid reserved,
  // so it still reports the child's final counters after it exited.
  hzstd_process_t *p = hzstd_process_owned(proc_);
  if (!out) {
    return false;
  }
  PROCESS_MEMORY_COUNTERS_EX counters = { 0 };
  counters.cb = sizeof(counters);
  if (!GetProcessMemoryInfo(p->process, (PROCESS_MEMORY_COUNTERS *)&counters, sizeof(counters))) {
    return false;
  }
  out->resident = (hzstd_int_t)counters.WorkingSetSize;
  out->peak_resident = (hzstd_int_t)counters.PeakWorkingSetSize;
  out->committed = (hzstd_int_t)counters.PrivateUsage;
  return true;
}

#endif // FIBER__WINDOWS

// ── Standard input ───────────────────────────────────────────────────────────
//
// Raw bytes on every system. A pipe, a socket or a terminal can stay silent
// for as long as it likes: it is read through a stream handle of the reading
// task's loop. A file (and any other device) is read on the thread pool: such
// a read is bounded.
//
// One task of the process reads at a time, the others wait their turn in the
// order they asked. What a stream read brought beyond what was asked for stays
// in g_hzstd_stdin for the next read.
//
// The stream is shared with whoever else holds it (the shell, children that
// inherit it): it is non-blocking only for the read call itself (libuv asks
// for a buffer, reads, reports), so it is never left that way, however this
// process ends. libuv gives a terminal a description of its own.

static struct {
  uv_once_t once;
  hzstd_core_lock_t lock; // guards `held` and `waiters`
  hzstd_wait_queue_t waiters;
  bool held;
  // The holder's: what was read and not yet handed out.
  char data[64 * 1024];
  size_t at;
  size_t length;
  bool ended;
#if !FIBER__WINDOWS
  int flags; // the stream's own, while a read call runs
#endif
} g_hzstd_stdin = { .once = UV_ONCE_INIT };

// How many bytes the two readers below took from stdin so far: a text read
// drops a byte order mark only at 0, the start of the input. Readers on any
// thread add to it: a stream read while it holds the turn, a file read with
// none.
static _Atomic hzstd_int_t hzstd_stdin_taken = 0;

static void hzstd_stdin_count(hzstd_int_t got)
{
  atomic_fetch_add_explicit(&hzstd_stdin_taken, got, memory_order_relaxed);
}

hzstd_int_t hzstd_stdin_position(void)
{
  return atomic_load_explicit(&hzstd_stdin_taken, memory_order_relaxed);
}

// Windows opens stdin in text mode, which turns CRLF into LF, so a caller that
// was told "N bytes follow" would wait for bytes that were already sent.
// Setting the mode is idempotent and cheap, so it happens on every file read.
static void hzstd_stdin_raw(void)
{
#if defined(HAZE_PLATFORM_WIN32)
  _setmode(_fileno(stdin), _O_BINARY);
#endif
}

// A file read on the thread pool (S6-9): the pool fills a buffer the record
// owns, the task copies it into its own. An abandoned record (its task killed
// while the read ran) frees the buffer.
typedef struct {
  char *buf;
  hzstd_int_t want;
  hzstd_int_t got;
  int status; // line part: 0 more, 1 line ended, 2 input ended
  bool line;
} hzstd_stdin_job_t;

static void hzstd_stdin_job_run(void *arg)
{
  hzstd_stdin_job_t *job = arg;
  hzstd_stdin_raw();
  if (!job->line) {
    job->got = (hzstd_int_t)fread(job->buf, 1, (size_t)job->want, stdin);
    return;
  }
  while (job->got < job->want) {
    int ch = getc(stdin);
    if (ch == EOF) {
      job->status = 2;
      break;
    }
    job->buf[job->got++] = (char)ch;
    if (ch == '\n') {
      job->status = 1;
      break;
    }
  }
}

static void hzstd_stdin_job_free(void *arg)
{
  free(((hzstd_stdin_job_t *)arg)->buf);
}

static hzstd_stdin_job_t hzstd_stdin_file_read(hzstd_context_t *ctx, void *dest, hzstd_int_t want, bool line)
{
  hzstd_stdin_job_t request = { .buf = malloc(want > 0 ? (size_t)want : 1), .want = want, .line = line };
  if (request.buf == NULL) {
    hzstd_panic("System Out Of Memory while reading stdin");
  }
  hzstd_stdin_job_t *done = hzstd_task_run_blocking(ctx, hzstd_stdin_job_run, hzstd_stdin_job_free, &request, sizeof(request));
  hzstd_stdin_job_t result = *done;
  if (result.got > 0) {
    memcpy(dest, result.buf, (size_t)result.got);
  }
  hzstd_stdin_count(result.got);
  hzstd_blocking_finish(ctx, done);
  return result;
}

static void hzstd_stdin_init(void)
{
  hzstd_queue_init(&g_hzstd_stdin.waiters, &g_hzstd_stdin.lock);
}

static void hzstd_stdin_acquire(hzstd_context_t *ctx)
{
  uv_once(&g_hzstd_stdin.once, hzstd_stdin_init);
  hzstd_core_lock(&g_hzstd_stdin.lock);
  if (!g_hzstd_stdin.held) {
    g_hzstd_stdin.held = true;
    hzstd_core_unlock(&g_hzstd_stdin.lock);
    ctx->task->stdin_held = true;
    return;
  }
  hzstd_wait_in(ctx, &g_hzstd_stdin.waiters, HZSTD_SCHED_RUN_SUSPEND); // the releaser sets stdin_held
}

// Hands the turn to the task that asked next. `self` is the calling thread.
static void hzstd_stdin_release(hzstd_thread_t *self, hzstd_task_t *t)
{
  t->stdin_held = false;
  hzstd_core_lock(&g_hzstd_stdin.lock);
  hzstd_task_t *next = hzstd_wait_pop(&g_hzstd_stdin.waiters);
  if (next != NULL) {
    next->stdin_held = true;
    hzstd_task_make_ready(self, next);
  }
  else {
    g_hzstd_stdin.held = false;
  }
  hzstd_core_unlock(&g_hzstd_stdin.lock);
}

static void hzstd_stdin_alloc(uv_handle_t *handle, size_t suggested, uv_buf_t *buf)
{
  (void)suggested;
#if !FIBER__WINDOWS
  uv_os_fd_t fd;
  if (uv_fileno(handle, &fd) != 0) {
    hzstd_panic("Internal Runtime Error: the stdin handle has no file");
  }
  g_hzstd_stdin.flags = fcntl(fd, F_GETFL);
  fcntl(fd, F_SETFL, g_hzstd_stdin.flags | O_NONBLOCK);
#else
  (void)handle;
#endif
  *buf = uv_buf_init(g_hzstd_stdin.data, sizeof(g_hzstd_stdin.data));
}

static void hzstd_stdin_arrived(uv_stream_t *stream, ssize_t count, const uv_buf_t *buf)
{
  (void)buf;
#if !FIBER__WINDOWS
  uv_os_fd_t fd;
  if (uv_fileno((uv_handle_t *)stream, &fd) == 0) {
    fcntl(fd, F_SETFL, g_hzstd_stdin.flags);
  }
#endif
  if (count == 0) {
    return; // nothing was there after all: keep reading
  }
  if (count > 0) {
    g_hzstd_stdin.at = 0;
    g_hzstd_stdin.length = (size_t)count;
  }
  else {
    g_hzstd_stdin.ended = true; // the end, or a failed read
  }
  uv_read_stop(stream);
  uv_unref((uv_handle_t *)stream);
  hzstd_task_t *t = stream->data;
  t->state = HZSTD_TASK_READY;
  hzstd_ready_push(t->thread->sched, t);
}

// This thread's stream handle of stdin, made on its first read and closed when
// the thread ends.
static uv_stream_t *hzstd_stdin_open(hzstd_sched_t *s, bool terminal)
{
  uv_stream_t *stream = malloc(terminal ? sizeof(uv_tty_t) : sizeof(uv_pipe_t));
  if (stream == NULL) {
    hzstd_panic("System Out Of Memory while reading stdin");
  }
#if !FIBER__WINDOWS
  // A file number of the handle's own, which closing it closes. Opening makes
  // the stream non-blocking; its own flags are put back.
  int flags = fcntl(0, F_GETFL);
  uv_file fd = fcntl(0, F_DUPFD_CLOEXEC, 3);
  if (fd < 0) {
    hzstd_panic("stdin could not be opened for reading");
  }
#else
  uv_file fd = 0;
#endif
  int rc = terminal ? uv_tty_init(&s->loop, (uv_tty_t *)stream, fd, 1) : uv_pipe_init(&s->loop, (uv_pipe_t *)stream, 0);
  if (rc == 0 && !terminal) {
    rc = uv_pipe_open((uv_pipe_t *)stream, fd);
  }
  if (rc != 0) {
    hzstd_panic_fmt("stdin could not be opened for reading: %s", uv_strerror(rc));
  }
#if !FIBER__WINDOWS
  fcntl(0, F_SETFL, flags);
  // A terminal libuv reopened reads from a file number of its own.
  uv_os_fd_t used;
  if (uv_fileno((uv_handle_t *)stream, &used) == 0 && used != fd) {
    close(fd);
  }
#endif
  uv_unref((uv_handle_t *)stream);
  return stream;
}

// Waits for more of the stream; the caller holds the turn and took all that
// was there.
static void hzstd_stdin_fill(hzstd_context_t *ctx, bool terminal)
{
  hzstd_sched_t *s = ctx->thread->sched;
  if (s->stdin_stream == NULL) {
    s->stdin_stream = hzstd_stdin_open(s, terminal);
  }
  hzstd_task_t *t = ctx->task;
  s->stdin_stream->data = t;
  int rc = uv_read_start(s->stdin_stream, hzstd_stdin_alloc, hzstd_stdin_arrived);
  if (rc != 0) {
    hzstd_panic_fmt("stdin could not be read: %s", uv_strerror(rc));
  }
  uv_ref((uv_handle_t *)s->stdin_stream);
  t->stdin_reading = true;
  t->state = HZSTD_TASK_SUSPENDED;
  hzstd_task_suspend(ctx);
  t->stdin_reading = false;
}

static hzstd_stdin_job_t hzstd_stdin_stream_read(hzstd_context_t *ctx, void *dest, hzstd_int_t want, bool line, bool terminal)
{
  hzstd_task_yield(ctx); // a read lets the other tasks run, also when the bytes are here
  hzstd_stdin_acquire(ctx);
  hzstd_stdin_job_t result = { .got = 0, .status = 0 };
  while (result.got < want) {
    size_t available = g_hzstd_stdin.length - g_hzstd_stdin.at;
    if (available == 0) {
      if (g_hzstd_stdin.ended) {
        result.status = 2;
        break;
      }
      hzstd_stdin_fill(ctx, terminal);
      continue;
    }
    size_t take = (size_t)(want - result.got) < available ? (size_t)(want - result.got) : available;
    const char *from = g_hzstd_stdin.data + g_hzstd_stdin.at;
    const char *newline = line ? memchr(from, '\n', take) : NULL;
    if (newline != NULL) {
      take = (size_t)(newline - from) + 1;
    }
    memcpy((char *)dest + result.got, from, take);
    g_hzstd_stdin.at += take;
    hzstd_stdin_count((hzstd_int_t)take);
    result.got += (hzstd_int_t)take;
    if (newline != NULL) {
      result.status = 1;
      break;
    }
  }
  hzstd_stdin_release(ctx->thread, ctx->task);
  return result;
}

static hzstd_stdin_job_t hzstd_stdin_read_some(hzstd_context_t *ctx, void *dest, hzstd_int_t want, bool line)
{
  uv_handle_type type = uv_guess_handle(0);
  return type == UV_TTY || type == UV_NAMED_PIPE || type == UV_TCP
             ? hzstd_stdin_stream_read(ctx, dest, want, line, type == UV_TTY)
             : hzstd_stdin_file_read(ctx, dest, want, line);
}

hzstd_int_t hzstd_stdin_read(hzstd_context_t *ctx, void *dest, hzstd_int_t count)
{
  return hzstd_stdin_read_some(ctx, dest, count, false).got;
}

hzstd_stdin_line_part_t hzstd_stdin_read_line_part(hzstd_context_t *ctx, void *dest, hzstd_int_t room)
{
  hzstd_stdin_job_t job = hzstd_stdin_read_some(ctx, dest, room, true);
  return (hzstd_stdin_line_part_t) { .got = job.got, .status = job.status };
}

// ── What the scheduler asks (hzstd_sched.c) ──────────────────────────────────

// The kill of a task: what it waited for or held here is given back.
static void hzstd_streams_task_kill(hzstd_sched_t *s, hzstd_task_t *t)
{
  if (t->process != NULL) {
    hzstd_process_t *p = t->process;
    t->process = NULL;
    hzstd_process_release(p); // the child runs on
  }
  if (t->process_write != NULL) {
    struct hzstd_process_write_t *w = t->process_write;
    t->process_write = NULL;
    if (w->done) {
      free(w);
    }
    else {
      w->task = NULL;
    }
  }
  if (t->stdin_reading) {
    t->stdin_reading = false;
    uv_read_stop(s->stdin_stream);
    uv_unref((uv_handle_t *)s->stdin_stream);
  }
  if (t->stdin_held) {
    hzstd_stdin_release(s->thread, t);
  }
}

static void hzstd_stdin_closed(uv_handle_t *handle)
{
  free(handle);
}

// A thread's loop ended and its tasks are gone: every handle it still has here
// closes. Children run on; a Process that was never joined keeps its record,
// which nothing can use any more.
static void hzstd_streams_thread_end(hzstd_sched_t *s)
{
  while (s->processes != NULL) {
    hzstd_process_t *p = s->processes;
    s->processes = p->next;
    if (p->next != NULL) {
      p->next->link = &s->processes;
    }
    p->sched = NULL;
    if (!p->released) {
      free(p->out.data);
      free(p->err.data);
      p->out.data = NULL;
      p->err.data = NULL;
    }
    hzstd_process_pipe_close(&p->in);
    hzstd_process_pipe_close(&p->out);
    hzstd_process_pipe_close(&p->err);
    hzstd_process_watch_close(p);
  }
  if (s->stdin_stream != NULL) {
    uv_close((uv_handle_t *)s->stdin_stream, hzstd_stdin_closed);
    s->stdin_stream = NULL;
  }
}
