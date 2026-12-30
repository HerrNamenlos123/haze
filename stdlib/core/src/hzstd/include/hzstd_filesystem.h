
#ifndef HZSTD_FILESYSTEM_H
#define HZSTD_FILESYSTEM_H

#include "../hzstd_types.h"
#include "hzstd_string.h"

// hzstd_fs_error_code_t, hzstd_fs_error_t, hzstd_fs_copy_options_t,
// hzstd_fs_exists_result_t, hzstd_file_stat_t, hzstd_open_dir_result_t,
// hzstd_dir_entry_t are defined in hzstd_types.h.

// The calls of fs (filesystem.hz). Each runs its system calls on libuv's
// thread pool while the calling task is suspended (see "The calls Haze makes"
// in hzstd_filesystem.c): a suspension point, so it panics in a computed, in a
// lockWhen or waitUntil condition and over a sys.limitSuspensions limit. Those
// taking a handle of a FileReader or FileWriter, and hzstd_file_lock, count no
// suspension point themselves: their Haze callers have.

// Every writer takes the `length` bytes at `data` and writes them as they
// are: a file's content is bytes, text or not. Haze's text functions hand over
// a str's bytes. A negative length, or a NULL buffer with a positive one, is
// an error.
hzstd_fs_error_t hzstd_write_file(hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length);
// hzstd_write_file for a file that must not exist yet: already_exists when
// anything is at `path`, which is never replaced.
hzstd_fs_error_t hzstd_create_file(hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length);
// Removes a file (never a folder: not_a_file).
hzstd_fs_error_t hzstd_remove_file(hzstd_context_t* ctx, hzstd_str_t path);
// Replaces the file at `path` with the `length` bytes at `data` in one step
// that survives a crash or a power cut: old content or new, never neither. See
// hzstd_fs_replace_now.
hzstd_fs_error_t hzstd_replace_file(
    hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length, hzstd_bool_t privateFile);
// Moves a file or folder to the desktop's trash (the freedesktop.org trash on
// Linux, the Recycle Bin on Windows). Never deletes it: when no trash can take
// it, an error, and it stays where it is.
hzstd_fs_error_t hzstd_move_to_trash(hzstd_context_t* ctx, hzstd_str_t path);
// The whole file, or its first `limit` bytes (-1: all).
hzstd_fs_bytes_t hzstd_fs_read_file(hzstd_context_t* ctx, hzstd_str_t path, hzstd_int_t limit);

// ── File locks ──────────────────────────────────────────────────────────────
//
// An exclusive lock on the file at `path` (created empty when missing, with
// the folders it is in), held until hzstd_file_unlock, or until the process
// ends in any way: the lock belongs to an open file the system closes when
// the process dies, crash and kill included. Children the process starts do
// not inherit it. Only other locks on the same file are kept out; reading and
// writing the file are not. A lock held elsewhere is
// hzstd_fs_error_code_busy at once. Two locks taken in the same process
// exclude each other too.
hzstd_file_lock_result_t hzstd_file_lock(hzstd_context_t* ctx, hzstd_str_t path);
void hzstd_file_unlock(int64_t handle);

// ── Streaming ───────────────────────────────────────────────────────────────
//
// hzstd_write_file above takes the ENTIRE file contents as one already-
// built buffer, which means the caller must materialize the whole thing in
// memory first. That is fine for a config file and ruinous for anything
// generated: the profiler's trace writer had to hold a ~1 GB JSON string
// (plus the intermediate representations it was built from) live at once,
// which is what made writing a trace need many gigabytes of RAM.
//
// These let a caller emit a file incrementally instead, so peak memory is one
// small buffer rather than the whole output, and read one a piece at a time.
// The handle is GC memory holding the open file; a job on it marks it busy.
// Every successful open is closed with hzstd_file_close; after that, only
// hzstd_file_check takes the handle.
hzstd_fs_open_result_t hzstd_file_open_write(hzstd_context_t* ctx, hzstd_str_t path);
hzstd_fs_open_result_t hzstd_file_open_read(hzstd_context_t* ctx, hzstd_str_t path);
// Panics while a call of the handle's FileReader or FileWriter is suspended;
// else whether the file is open (it is closed for one whose task was killed
// inside a call).
bool hzstd_file_check(void* handle, hzstd_bool_t writer);
hzstd_fs_error_t hzstd_file_append(hzstd_context_t* ctx, void* handle, void* data, hzstd_int_t length);
hzstd_fs_error_t hzstd_file_close(hzstd_context_t* ctx, void* handle, void* data, hzstd_int_t length);
// Reads into the `want` bytes at `dest` (GC memory): one read, or with `toEnd`
// reads until they are full or a read finds the end.
hzstd_fs_read_step_t
hzstd_file_read(hzstd_context_t* ctx, void* handle, void* dest, hzstd_int_t want, hzstd_bool_t toEnd);

hzstd_fs_error_t hzstd_mkdir_recursive(hzstd_context_t* ctx, hzstd_str_t path);
hzstd_fs_error_t hzstd_create_private_directory(hzstd_context_t* ctx, hzstd_str_t path);

hzstd_fs_exists_result_t hzstd_fs_exists(hzstd_context_t* ctx, hzstd_str_t path);

// The absolute path of what `path` names (relative to the working directory),
// with every symbolic link, "." and ".." resolved: the one spelling of an
// existing file or folder. Fails for a path that does not exist.
hzstd_fs_path_result_t hzstd_fs_real_path(hzstd_context_t* ctx, hzstd_allocator_t allocator, hzstd_str_t path);

// Copy a file or directory (recursive if needed) to a destination.
// Automatically creates parent directories. Overwrite, symlink, and error
// behavior controlled via options.
hzstd_fs_error_t
hzstd_fs_copy(hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options);

// Copy a single file to a destination. Parent directories are created
// automatically. Fails if src is not a file.
hzstd_fs_error_t
hzstd_fs_copy_file(hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options);

// Copy a directory recursively to a destination. Parent directories are created
// automatically. All files and subdirectories are copied according to options.
hzstd_fs_error_t
hzstd_fs_copy_dir(hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options);

// Optional: move a file or directory (copy + delete original). Behaves like
// hzstd_fs_copy.
hzstd_fs_error_t
hzstd_fs_move(hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options);

hzstd_file_stat_t hzstd_file_stat(hzstd_context_t* ctx, hzstd_str_t path);

// The entries of the directory at `path`, all read by one job; then
// hzstd_read_next_dir_entry until one is not valid, and hzstd_close_dir, with
// no other Haze code than that loop in between.
hzstd_open_dir_result_t hzstd_open_dir(hzstd_context_t* ctx, hzstd_str_t path);
// Up to `count` bytes of stdin into dest, raw on every system; fewer only at
// the end of the input. Returns how many.
hzstd_int_t hzstd_stdin_read(hzstd_context_t* ctx, void* dest, hzstd_int_t count);
hzstd_int_t hzstd_stdin_position(void);
// Up to `room` bytes of the current stdin line into dest, the '\n' included
// when it comes (see hzstd_stdin_line_part_t).
hzstd_stdin_line_part_t hzstd_stdin_read_line_part(hzstd_context_t* ctx, void* dest, hzstd_int_t room);

// The entry name is copied into `allocator` (unscanned).
hzstd_dir_entry_t hzstd_read_next_dir_entry(void* handle, hzstd_allocator_t allocator);
void hzstd_close_dir(hzstd_context_t* ctx, void* handle);

// One directory, never its parents; already_exists when anything is at the path
// (one atomic step, so of concurrent creators exactly one succeeds).
hzstd_fs_error_t hzstd_create_directory_exclusive(hzstd_context_t* ctx, hzstd_str_t path);
// Removes an empty directory; not_empty when it holds anything.
hzstd_fs_error_t hzstd_remove_empty_directory(hzstd_context_t* ctx, hzstd_str_t path);

#endif // HZSTD_FILESYSTEM_H