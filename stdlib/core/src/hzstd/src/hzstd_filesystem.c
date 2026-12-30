
#include "../include/hzstd_filesystem.h"
#include "../include/hzstd_memory.h"
#include "../include/hzstd_runtime.h"
#include "../include/hzstd_string.h"
#include "../include/hzstd_text.h"

#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#if defined(HAZE_PLATFORM_LINUX)

#define HAZE_MAX_PATH_LENGTH PATH_MAX
#include <dirent.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#define PATH_SEPARATOR '/'
#define MKDIR(path) mkdir(path, 0777)
#define STAT stat
#define FSTAT fstat
#define FSTAT_STRUCT struct stat
#define FILENO fileno
#define IS_DIR(mode) S_ISDIR(mode)

#elif defined(HAZE_PLATFORM_WIN32)

#define WIN32_LEAN_AND_MEAN
#include <io.h>
#include <sys/stat.h>
#include <windows.h>
#include <shellapi.h> // SHFileOperationW
#include <wchar.h>
#include "../include/hzstd_win_utf16.h"
#define PATH_SEPARATOR '\\'
// No path-taking C runtime call and no MAX_PATH on Windows: see the "Paths
// for the Win32 calls" section below. Only an open file's descriptor is
// asked for its type.
#define FSTAT _fstat
#define FSTAT_STRUCT struct _stat
#define FILENO _fileno

#else
#error "Unsupported platform"
#endif

static hzstd_fs_error_code_t hzstd_fs_error_from_errno(int err)
{
  switch (err) {
  case ENOENT:
    return hzstd_fs_error_code_not_found;

  case EACCES:
  case EPERM:
    return hzstd_fs_error_code_permission_denied;

  case EINVAL:
    return hzstd_fs_error_code_invalid_path;

  case ENAMETOOLONG:
    return hzstd_fs_error_code_name_too_long;

  case ENOTDIR:
    return hzstd_fs_error_code_not_a_directory;

  case EEXIST:
    return hzstd_fs_error_code_already_exists;

  default:
    return hzstd_fs_error_code_io_error;
  }
}

// The message for an errno value, as a str that is never copied: it is made on
// a pool thread, which allocates no GC memory, and strerror() may hand back a
// buffer the next call overwrites, which a str must never point into. glibc >=
// 2.32 has strerrordesc_np(), which returns the immutable entry of its own
// table (or NULL for an unknown code): a view of that is safe forever. It is
// declared here rather than through _GNU_SOURCE because hzstd is one
// translation unit whose headers are already in by now.
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 32))
#define HZSTD_FS_HAS_STRERRORDESC 1
extern const char *strerrordesc_np(int errnum);
#endif

// The texts glibc gives the errno values the filesystem calls produce, for
// every system without strerrordesc_np: Windows reports the same condition
// with the same text, and a static text is never copied.
static const char* hzstd_fs_errno_text(int err)
{
  switch (err) {
  case EPERM:
    return "Operation not permitted";
  case ENOENT:
    return "No such file or directory";
  case EIO:
    return "Input/output error";
  case EBADF:
    return "Bad file descriptor";
  case EAGAIN:
    return "Resource temporarily unavailable";
  case ENOMEM:
    return "Cannot allocate memory";
  case EACCES:
    return "Permission denied";
  case EBUSY:
    return "Device or resource busy";
  case EEXIST:
    return "File exists";
  case EXDEV:
    return "Invalid cross-device link";
  case ENOTDIR:
    return "Not a directory";
  case EISDIR:
    return "Is a directory";
  case EINVAL:
    return "Invalid argument";
  case EMFILE:
    return "Too many open files";
  case ENOSPC:
    return "No space left on device";
  case EROFS:
    return "Read-only file system";
  case ENAMETOOLONG:
    return "File name too long";
  case ENOTEMPTY:
    return "Directory not empty";
  default:
    return NULL;
  }
}

static hzstd_str_t hzstd_fs_errno_message(int err)
{
#ifdef HZSTD_FS_HAS_STRERRORDESC
  const char* desc = strerrordesc_np(err);
  if (desc) {
    return (hzstd_str_t) { .data = (char*)desc, .length = (hzstd_int_t)strlen(desc) };
  }
#endif
  const char* text = hzstd_fs_errno_text(err);
  if (text) {
    return (hzstd_str_t) { .data = (char*)text, .length = (hzstd_int_t)strlen(text) };
  }
  return HZSTD_STRING("Unknown error", 13);
}

static hzstd_fs_error_t hzstd_fs_mkdir_now(hzstd_str_t path);

#if defined(HAZE_PLATFORM_WIN32)
// The errno value for a Win32 error: from there a failure takes the same way
// as on Linux, to the same code and the same text.
static int hzstd_fs_errno_from_windows_error(DWORD err)
{
  switch (err) {
  case ERROR_FILE_NOT_FOUND:
  case ERROR_PATH_NOT_FOUND:
  case ERROR_INVALID_DRIVE:
  case ERROR_BAD_NETPATH:
  case ERROR_BAD_NET_NAME:
  case ERROR_BAD_PATHNAME:
    return ENOENT;
  case ERROR_ACCESS_DENIED:
  case ERROR_SHARING_VIOLATION:
  case ERROR_LOCK_VIOLATION:
  case ERROR_PRIVILEGE_NOT_HELD:
    return EACCES;
  case ERROR_FILE_EXISTS:
  case ERROR_ALREADY_EXISTS:
    return EEXIST;
  case ERROR_INVALID_NAME:
  case ERROR_INVALID_PARAMETER:
    return EINVAL;
  case ERROR_FILENAME_EXCED_RANGE:
  case ERROR_BUFFER_OVERFLOW:
    return ENAMETOOLONG;
  case ERROR_DIRECTORY:
    return ENOTDIR;
  case ERROR_DIR_NOT_EMPTY:
    return ENOTEMPTY;
  case ERROR_DISK_FULL:
  case ERROR_HANDLE_DISK_FULL:
    return ENOSPC;
  case ERROR_NOT_ENOUGH_MEMORY:
  case ERROR_OUTOFMEMORY:
    return ENOMEM;
  case ERROR_WRITE_PROTECT:
    return EROFS;
  case ERROR_NOT_SAME_DEVICE:
    return EXDEV;
  case ERROR_BUSY:
    return EBUSY;
  case ERROR_TOO_MANY_OPEN_FILES:
    return EMFILE;
  case ERROR_INVALID_HANDLE:
    return EBADF;
  default:
    return EIO;
  }
}

static hzstd_fs_error_t hzstd_fs_windows_failure(DWORD err)
{
  int e = hzstd_fs_errno_from_windows_error(err);
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(e), .message = hzstd_fs_errno_message(e) };
}

// ── Paths for the Win32 calls ───────────────────────────────────────────────
//
// Every Win32 call in this file is the UTF-16 (...W) variant, and on Windows
// no C runtime call here takes a path (fopen, _open, _stat and _mkdir read it
// in the ANSI code page): see hzstd_win_utf16.h. hzstd_win_path turns a path
// into what those calls take: UTF-16, made absolute against the current
// folder (GetFullPathNameW, which also turns '/' into '\' and resolves "."
// and ".."), and prefixed with \\?\ (\\?\UNC\ for \\server\share). With the
// prefix the name goes to the filesystem as it is written: a path is not cut
// at MAX_PATH (260 characters), and a name ending in a dot or a space is that
// name, as on Linux, for short and long paths alike. A device path (\\.\NUL)
// and an already prefixed one stay as they are. An empty path names nothing
// (not_found, as open("") on Linux). malloc'd, for the caller to free; NULL
// with *error set on failure.
static wchar_t* hzstd_win_path(const char* path, hzstd_fs_error_t* error)
{
  bool invalid = false;
  wchar_t* wide = hzstd_win_utf16(path, strlen(path), &invalid);
  if (!wide) {
    *error = invalid ? (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path,
                                            .message = HZSTD_STRING("path is not valid UTF-8", 23) }
                     : (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory,
                                            .message = HZSTD_STRING("out of memory", 13) };
    return NULL;
  }
  if (wide[0] == L'\0') {
    free(wide);
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_not_found, .message = hzstd_fs_errno_message(ENOENT) };
    return NULL;
  }
  DWORD size = GetFullPathNameW(wide, 0, NULL, NULL);
  wchar_t* full = size > 0 ? (wchar_t*)malloc((size_t)size * sizeof(wchar_t)) : NULL;
  DWORD length = full ? GetFullPathNameW(wide, size, full, NULL) : 0;
  DWORD fullErr = GetLastError();
  free(wide);
  if (!full || length == 0 || length >= size) {
    free(full);
    *error = size == 0 || length == 0 ? hzstd_fs_windows_failure(fullErr)
                                      : (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory,
                                                             .message = HZSTD_STRING("out of memory", 13) };
    return NULL;
  }
  if (wcsncmp(full, L"\\\\?\\", 4) == 0 || wcsncmp(full, L"\\\\.\\", 4) == 0) {
    return full;
  }
  bool unc = full[0] == L'\\' && full[1] == L'\\';
  // "\\server\share" keeps one of its two backslashes after "\\?\UNC".
  const wchar_t* prefix = unc ? L"\\\\?\\UNC" : L"\\\\?\\";
  const wchar_t* rest = unc ? full + 1 : full;
  size_t prefixLength = wcslen(prefix);
  size_t restLength = wcslen(rest);
  wchar_t* prefixed = (wchar_t*)malloc((prefixLength + restLength + 1) * sizeof(wchar_t));
  if (!prefixed) {
    free(full);
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
    return NULL;
  }
  memcpy(prefixed, prefix, prefixLength * sizeof(wchar_t));
  memcpy(prefixed + prefixLength, rest, (restLength + 1) * sizeof(wchar_t));
  free(full);
  return prefixed;
}

// A stdio stream on a file opened with CreateFileW: shared for reading,
// writing and deleting, as a rename over a file someone reads (fs.replaceText,
// or any other program replacing it whole) succeeds on Linux. fopen shares
// only read and write, and Windows refuses such a rename for as long as the
// file is open. `creation` is OPEN_EXISTING to read, CREATE_ALWAYS to write.
// A folder at the path is not_a_file. NULL with *error set on failure.
static FILE* hzstd_win_open_stream(const char* path, DWORD access, DWORD creation, const char* mode,
                                   hzstd_fs_error_t* error)
{
  wchar_t* wide = hzstd_win_path(path, error);
  if (!wide) {
    return NULL;
  }
  HANDLE handle = CreateFileW(wide, access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, creation,
                              FILE_ATTRIBUTE_NORMAL, NULL);
  if (handle == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    // Opening a folder as a file is refused as access denied.
    DWORD attributes = err == ERROR_ACCESS_DENIED ? GetFileAttributesW(wide) : INVALID_FILE_ATTRIBUTES;
    free(wide);
    if (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY)) {
      *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_not_a_file, .message = hzstd_fs_errno_message(EISDIR) };
    } else {
      *error = hzstd_fs_windows_failure(err);
    }
    return NULL;
  }
  free(wide);
  // Text mode, for a `mode` without 'b', is what fopen gives: CRLF is read as
  // LF, and the first 0x1A byte ends the file.
  int flags = (strchr(mode, 'b') ? _O_BINARY : _O_TEXT) | (access & GENERIC_WRITE ? _O_WRONLY : _O_RDONLY);
  int fd = _open_osfhandle((intptr_t)handle, flags);
  if (fd < 0) {
    CloseHandle(handle);
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_io_error, .message = HZSTD_STRING("no file descriptor for the file", 31) };
    return NULL;
  }
  FILE* f = _fdopen(fd, mode);
  if (!f) {
    int err = errno;
    _close(fd); // closes the handle with it
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
    return NULL;
  }
  return f;
}

// Deletes the file at `path`, for cleaning up after a failed write.
static void hzstd_win_delete_file(const char* path)
{
  hzstd_fs_error_t ignored;
  wchar_t* wide = hzstd_win_path(path, &ignored);
  if (wide) {
    DeleteFileW(wide);
    free(wide);
  }
}
#endif

// Creates (or empties) the file at `path` for writing in binary, as
// fopen(path, "wb") does. NULL on failure, with *error set.
static FILE* hzstd_fs_open_for_writing(const char* path, hzstd_fs_error_t* error)
{
#if defined(HAZE_PLATFORM_WIN32)
  return hzstd_win_open_stream(path, GENERIC_WRITE, CREATE_ALWAYS, "wb", error);
#else
  FILE* f = fopen(path, "wb");
  if (!f) {
    int err = errno;
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
  return f;
#endif
}

// Removes the file at `path`, for cleaning up after a failed write.
static void hzstd_fs_remove_partial(const char* path)
{
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_win_delete_file(path);
#else
  remove(path);
#endif
}

// Opens an existing file for reading, as fopen(path, mode) does (on Windows
// shared for delete too, see hzstd_win_open_stream). NULL on failure, with
// *error set.
static FILE* hzstd_fs_open_for_reading(const char* path, const char* mode, hzstd_fs_error_t* error)
{
#if defined(HAZE_PLATFORM_WIN32)
  return hzstd_win_open_stream(path, GENERIC_READ, OPEN_EXISTING, mode, error);
#else
  FILE* f = fopen(path, mode);
  if (!f) {
    int err = errno;
    *error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
  return f;
#endif
}

// --- Helper: get parent directory from a path ---
static hzstd_str_t hzstd_fs_parent_dir(const char* path)
{
  size_t len = strlen(path);
  if (len == 0) {
    return (hzstd_str_t) { .data = (char*)".", .length = 1 };
  }

  // Find last separator
  int last_sep = -1;
  for (int i = (int)len - 1; i >= 0; i--) {
    if (path[i] == '/' || path[i] == '\\') {
      last_sep = i;
      break;
    }
  }

  if (last_sep <= 0) {
    return (hzstd_str_t) { .data = (char*)".", .length = 1 };
  }

  return (hzstd_str_t) { .data = (char*)path, .length = (size_t)last_sep };
}

// Replaces the file at `path` with the `length` bytes at `data` so that, whatever happens -- a
// crash, a full disk, a power cut -- it holds either all of its old content or
// all of the new. The new content goes to `<path>.saving`, is flushed to the
// disk (a rename can otherwise reach the disk before the data it renames, and
// a power cut then leaves an empty file where the old one was), and is renamed
// over `path`. Every failure removes `<path>.saving` and leaves `path` as it
// was: unlike hzstd_fs_move_now, nothing here ever falls back to copying over the
// destination, which would write it in place.
//
// On Linux the renamed file is a new file, so it takes over the permission
// bits of the file it replaces (not setuid, setgid or sticky: the content is
// new); a new file gets the default ones, and with `privateFile` it is 0600
// either way. On Windows a file has its folder's permissions.
static hzstd_fs_error_t hzstd_fs_replace_now(hzstd_str_t path, const void* data, hzstd_int_t length, hzstd_bool_t privateFile)
{
  if (length < 0 || (length > 0 && !data)) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_io_error, .message = HZSTD_STRING("invalid buffer or length", 24) };
  }
  HZSTD_SCRATCH_CSTR(target, path);
  size_t targetLength = target ? strlen(target) : 0;
  char* partial = target ? malloc(targetLength + sizeof(".saving")) : NULL;
  if (!partial) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  memcpy(partial, target, targetLength);
  memcpy(partial + targetLength, ".saving", sizeof(".saving"));

  hzstd_fs_mkdir_now(hzstd_fs_parent_dir(target));
#if defined(HAZE_PLATFORM_WIN32)
  (void)privateFile;
  hzstd_fs_error_t openError;
  FILE* f = hzstd_fs_open_for_writing(partial, &openError);
  if (!f) {
    free(partial);
    return openError;
  }
#else
  int setMode = 0;
  mode_t bits = 0;
  if (privateFile) {
    setMode = 1;
    bits = 0600;
  } else {
    struct stat replaced;
    if (stat(target, &replaced) == 0) {
      setMode = 1;
      bits = replaced.st_mode & 0777;
    }
  }
  // A `<path>.saving` left by an interrupted replace would keep its own
  // permissions through a truncating open: the new one starts from nothing.
  unlink(partial);
  int fd = open(partial, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, privateFile ? 0600 : 0666);
  if (fd < 0) {
    int err = errno;
    free(partial);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
  // fchmod, unlike open's mode, is not cut by the umask.
  if (setMode && fchmod(fd, bits) != 0) {
    int err = errno;
    close(fd);
    unlink(partial);
    free(partial);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
  FILE* f = fdopen(fd, "wb");
  if (!f) {
    int err = errno;
    close(fd);
    unlink(partial);
    free(partial);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
#endif
  int failed = 0;
  int err = 0;
  if (length > 0 && fwrite(data, 1, (size_t)length, f) < (size_t)length) {
    failed = 1;
    err = errno;
  }
  if (!failed && fflush(f) != 0) {
    failed = 1;
    err = errno;
  }
#if defined(HAZE_PLATFORM_WIN32)
  if (!failed && !FlushFileBuffers((HANDLE)_get_osfhandle(_fileno(f)))) {
    failed = 1;
    err = EIO;
  }
#elif defined(HAZE_PLATFORM_LINUX)
  if (!failed && fsync(fileno(f)) != 0) {
    failed = 1;
    err = errno;
  }
#endif
  if (fclose(f) != 0 && !failed) {
    failed = 1;
    err = errno;
  }
  if (failed) {
    hzstd_fs_remove_partial(partial);
    free(partial);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_io_error, .message = hzstd_fs_errno_message(err) };
  }

#if defined(HAZE_PLATFORM_WIN32)
  // Renamed by handle with POSIX semantics: the old file is unlinked even
  // while a reader holds it open (with delete sharing), and that reader keeps
  // reading the old content -- MoveFileEx refuses exactly that case (error 5).
  // Only a filesystem without POSIX semantics (FAT, exFAT, some network
  // drives) rejects it; there MoveFileEx is all there is.
  hzstd_fs_error_t pathError;
  wchar_t* widePartial = hzstd_win_path(partial, &pathError);
  wchar_t* wideTarget = widePartial ? hzstd_win_path(target, &pathError) : NULL;
  if (!wideTarget) {
    free(widePartial);
    hzstd_fs_remove_partial(partial);
    free(partial);
    return pathError;
  }
  DWORD moveErr = 0;
  int renamed = 0;
  int posixRejected = 0;
  HANDLE handle = CreateFileW(widePartial, DELETE | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (handle == INVALID_HANDLE_VALUE) {
    moveErr = GetLastError();
  } else {
    size_t targetChars = wcslen(wideTarget);
    size_t infoSize = sizeof(FILE_RENAME_INFO) + targetChars * sizeof(wchar_t);
    FILE_RENAME_INFO* info = calloc(1, infoSize);
    if (!info) {
      moveErr = ERROR_NOT_ENOUGH_MEMORY;
    } else {
      info->Flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
      info->RootDirectory = NULL;
      info->FileNameLength = (DWORD)(targetChars * sizeof(wchar_t));
      memcpy(info->FileName, wideTarget, targetChars * sizeof(wchar_t));
      if (SetFileInformationByHandle(handle, FileRenameInfoEx, info, (DWORD)infoSize)) {
        renamed = 1;
        // The rename is metadata of this file: flushed with it.
        FlushFileBuffers(handle);
      } else {
        moveErr = GetLastError();
        posixRejected = moveErr == ERROR_INVALID_PARAMETER || moveErr == ERROR_NOT_SUPPORTED;
      }
      free(info);
    }
    CloseHandle(handle);
  }
  if (!renamed && posixRejected) {
    if (MoveFileExW(widePartial, wideTarget, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      renamed = 1;
    } else {
      moveErr = GetLastError();
    }
  }
  if (!renamed) {
    DeleteFileW(widePartial);
  }
  free(widePartial);
  free(wideTarget);
  if (!renamed) {
    free(partial);
    return hzstd_fs_windows_failure(moveErr);
  }
#else
  if (rename(partial, target) != 0) {
    int renameErr = errno;
    remove(partial);
    free(partial);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(renameErr), .message = hzstd_fs_errno_message(renameErr) };
  }
  // The rename itself is an entry in the folder: flushed with the folder.
  {
    hzstd_str_t parent = hzstd_fs_parent_dir(target);
    char* folder = malloc(parent.length + 2);
    if (folder) {
      memcpy(folder, parent.length > 0 ? parent.data : ".", parent.length > 0 ? parent.length : 1);
      folder[parent.length > 0 ? parent.length : 1] = '\0';
      int fd = open(folder, O_RDONLY);
      if (fd >= 0) {
        fsync(fd);
        close(fd);
      }
      free(folder);
    }
  }
#endif
  free(partial);
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
}

// hzstd_fs_write_now for a file that must not exist yet. The file is
// created by the same call that checks for it (O_EXCL), so nothing at `path`,
// a file or a folder, is ever replaced, and no other program can create the
// file between a check and the write. Anything there is already_exists. A
// write that fails part way removes the file it created.
static hzstd_fs_error_t hzstd_fs_create_now(hzstd_str_t path, const void* buffer, hzstd_int_t length)
{
  if (length < 0 || (length > 0 && !buffer)) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_io_error, .message = HZSTD_STRING("invalid buffer or length", 24) };
  }
  // A NUL inside the path would cut it short and name a different file.
  if (path.length > 0 && memchr(path.data, '\0', (size_t)path.length)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
  }
  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

  hzstd_str_t parent = hzstd_fs_parent_dir(nullTermPath);
  hzstd_fs_mkdir_now(parent);

#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(nullTermPath, &pathError);
  if (!wide) {
    return pathError;
  }
  HANDLE handle = CreateFileW(wide, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                              CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  if (handle == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    // A folder at the path is reported as access denied: it is there all the
    // same.
    bool taken = err == ERROR_ACCESS_DENIED && GetFileAttributesW(wide) != INVALID_FILE_ATTRIBUTES;
    free(wide);
    return taken ? (hzstd_fs_error_t) { .code = hzstd_fs_error_code_already_exists, .message = hzstd_fs_errno_message(EEXIST) }
                 : hzstd_fs_windows_failure(err);
  }
  const char* data = buffer;
  hzstd_int_t left = length;
  while (left > 0) {
    DWORD chunk = left > (hzstd_int_t)0x40000000 ? 0x40000000 : (DWORD)left;
    DWORD written = 0;
    if (!WriteFile(handle, data, chunk, &written, NULL) || written == 0) {
      DWORD err = GetLastError();
      CloseHandle(handle);
      DeleteFileW(wide);
      free(wide);
      hzstd_fs_error_t failure = hzstd_fs_windows_failure(err);
      failure.code = hzstd_fs_error_code_io_error;
      return failure;
    }
    data += written;
    left -= written;
  }
  if (!CloseHandle(handle)) {
    DWORD err = GetLastError();
    DeleteFileW(wide);
    free(wide);
    return hzstd_fs_windows_failure(err);
  }
  free(wide);
#else
  int fd = open(nullTermPath, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0666);
  if (fd < 0) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }

  const char* data = buffer;
  hzstd_int_t left = length;
  while (left > 0) {
    ssize_t written = write(fd, data, (size_t)left);
    if (written < 0 && errno == EINTR) {
      continue;
    }
    if (written <= 0) {
      int err = written < 0 ? errno : EIO;
      close(fd);
      remove(nullTermPath);
      return (hzstd_fs_error_t) {
        .code = hzstd_fs_error_code_io_error,
        .message = hzstd_fs_errno_message(err),
      };
    }
    data += written;
    left -= written;
  }

  int closed = close(fd);
  if (closed != 0) {
    int err = errno;
    remove(nullTermPath);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }
#endif

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

// Removes the file at `path`; a folder there is not_a_file and stays. A
// symbolic link is removed itself, not what it points to.
static hzstd_fs_error_t hzstd_fs_remove_file_now(hzstd_str_t path)
{
  // A NUL inside the path would cut it short and name a different file.
  if (path.length > 0 && memchr(path.data, '\0', (size_t)path.length)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
  }
  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(nullTermPath, &pathError);
  if (!wide) {
    return pathError;
  }
  DWORD attributes = GetFileAttributesW(wide);
  if (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY)) {
    free(wide);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_not_a_file,
      .message = HZSTD_STRING("path is a directory", 19),
    };
  }
  BOOL deleted = DeleteFileW(wide);
  DWORD err = GetLastError();
  free(wide);
  if (!deleted) {
    return hzstd_fs_windows_failure(err);
  }
#else
  struct stat st;
  if (lstat(nullTermPath, &st) == 0 && S_ISDIR(st.st_mode)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_not_a_file,
      .message = HZSTD_STRING("path is a directory", 19),
    };
  }
  if (unlink(nullTermPath) != 0) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }
#endif

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

// ── Trash ───────────────────────────────────────────────────────────────────
//
// hzstd_fs_trash_now moves a file or folder to the desktop's trash, from
// where the user can restore it. Nothing here ever deletes the item: when no
// trash can take it, the error is returned and the item stays where it is.
//
// On Linux that is the freedesktop.org Trash specification 1.0. A trash is a
// folder with two folders in it: files/ holds the trashed items, and info/
// holds a <name>.trashinfo for each, saying where it came from and when,
// which is what a file manager's Restore reads. The item is only ever
// renamed, never copied, so it goes to a trash on its own device: the user's
// home trash ($XDG_DATA_HOME/Trash) when it is on the same device as that,
// and otherwise a trash in the top folder of its device. On Windows it is the
// Recycle Bin, through the shell.

#if defined(HAZE_PLATFORM_WIN32)

// SHFileOperationW returns its own legacy codes next to a few ordinary
// Windows error codes. This one is the source being denied.
#define HZSTD_TRASH_DE_ACCESSDENIEDSRC 0x78

static hzstd_fs_error_t hzstd_fs_trash_now(hzstd_str_t path)
{
  if (path.length <= 0) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_not_found,
      .message = HZSTD_STRING("no such file or folder", 22),
    };
  }
  // A NUL inside the path would cut it short and name a different item.
  if (path.length > INT_MAX || memchr(path.data, '\0', (size_t)path.length)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
  }

  bool invalid = false;
  wchar_t* wide = hzstd_win_utf16(path.data, (size_t)path.length, &invalid);
  if (!wide) {
    return invalid ? (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path,
                                          .message = HZSTD_STRING("path is not valid UTF-8", 23) }
                   : (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory,
                                          .message = HZSTD_STRING("out of memory", 13) };
  }

  // The shell expands a wildcard and would trash every item it matches. No
  // Windows file name can contain one, so such a path names no item.
  if (wcspbrk(wide, L"*?")) {
    free(wide);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("path contains a wildcard", 24),
    };
  }

  // SHFileOperationW wants a full path: it resolves a relative one against
  // whatever the current folder is at that moment. Its list of paths ends in
  // two NULs, hence the room for one more. It takes no \\?\ prefix, so this
  // is the one path here that does not go through hzstd_win_path.
  DWORD fullSize = GetFullPathNameW(wide, 0, NULL, NULL);
  wchar_t* full = fullSize > 0 ? (wchar_t*)malloc(((size_t)fullSize + 1) * sizeof(wchar_t)) : NULL;
  DWORD fullLength = full ? GetFullPathNameW(wide, fullSize, full, NULL) : 0;
  free(wide);
  if (!full || fullLength == 0 || fullLength >= fullSize) {
    free(full);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("could not make the path absolute", 32),
    };
  }
  // A trailing separator names the same folder; the shell wants it without.
  while (fullLength > 3 && (full[fullLength - 1] == L'\\' || full[fullLength - 1] == L'/')) {
    fullLength--;
  }
  full[fullLength] = L'\0';
  full[fullLength + 1] = L'\0';

  if (GetFileAttributesW(full) == INVALID_FILE_ATTRIBUTES) {
    DWORD err = GetLastError();
    free(full);
    hzstd_fs_error_t failure = hzstd_fs_windows_failure(err);
    if (failure.code == hzstd_fs_error_code_not_found) {
      failure.message = HZSTD_STRING("no such file or folder", 22);
    }
    return failure;
  }

  // FOF_ALLOWUNDO is what sends it to the Recycle Bin. When the bin cannot
  // take an item (a network drive, a file larger than the bin), the shell
  // deletes it for good instead, and FOF_NOCONFIRMATION alone would let it do
  // that without a word; FOF_WANTNUKEWARNING makes it ask the user first, and
  // a "no" there leaves the item where it is and reports the move aborted.
  SHFILEOPSTRUCTW operation;
  memset(&operation, 0, sizeof(operation));
  operation.hwnd = NULL;
  operation.wFunc = FO_DELETE;
  operation.pFrom = full;
  operation.pTo = NULL;
  operation.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR
                     | FOF_WANTNUKEWARNING;
  int result = SHFileOperationW(&operation);
  BOOL aborted = operation.fAnyOperationsAborted;
  free(full);

  if (result != 0) {
    return (hzstd_fs_error_t) {
      .code = result == HZSTD_TRASH_DE_ACCESSDENIEDSRC ? hzstd_fs_error_code_permission_denied
                                                       : hzstd_fs_windows_failure((DWORD)result).code,
      .message = HZSTD_STRING("could not move the item to the Recycle Bin", 42),
    };
  }
  if (aborted) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_io_error,
      .message = HZSTD_STRING("the move to the Recycle Bin was cancelled", 41),
    };
  }

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

#else

// Every path one move works with, in one block on the heap rather than tens
// of kilobytes on the stack.
typedef struct {
  char name[PATH_MAX];   // the item's own name
  char parent[PATH_MAX]; // the folder it is in, resolved
  char item[PATH_MAX];   // its absolute path: `parent` + "/" + `name`
  char top[PATH_MAX];    // the top folder of its device
  char trash[PATH_MAX];  // the trash it goes to
  char files[PATH_MAX];  // its path in that trash
  char info[PATH_MAX];   // its .trashinfo
  char scratch[PATH_MAX];
  char trashinfo[3 * PATH_MAX + 64]; // the .trashinfo's text
} hzstd_trash_paths_t;

// `dir` + "/" + `name` into `out` (PATH_MAX bytes, never `dir` itself). 0, or
// ENAMETOOLONG when it does not fit.
static int hzstd_trash_join(char* out, const char* dir, const char* name)
{
  int n = strcmp(dir, "/") == 0 ? snprintf(out, PATH_MAX, "/%s", name)
                                : snprintf(out, PATH_MAX, "%s/%s", dir, name);
  return n < 0 || n >= PATH_MAX ? ENAMETOOLONG : 0;
}

// Makes the folder `path`, private to the user (0700), unless it is there. 0
// when a folder is there afterwards, else an errno value. `strict` is for a
// trash in a top folder that other users can write to: there it must not be
// a symbolic link and must belong to the user, or someone else could have
// made it to read what is trashed into it.
static int hzstd_trash_ensure_dir(const char* path, int strict)
{
  if (mkdir(path, 0700) != 0 && errno != EEXIST) {
    return errno;
  }
  struct stat st;
  if ((strict ? lstat(path, &st) : stat(path, &st)) != 0) {
    return errno;
  }
  if (!S_ISDIR(st.st_mode)) {
    return ENOTDIR;
  }
  if (strict && st.st_uid != getuid()) {
    return EACCES;
  }
  return 0;
}

// Makes the trash at `p->trash` and its files/ and info/ folders, as
// hzstd_trash_ensure_dir does.
static int hzstd_trash_ensure_layout(hzstd_trash_paths_t* p, int strict)
{
  int err = hzstd_trash_ensure_dir(p->trash, strict);
  if (!err) {
    err = hzstd_trash_join(p->scratch, p->trash, "files");
  }
  if (!err) {
    err = hzstd_trash_ensure_dir(p->scratch, strict);
  }
  if (!err) {
    err = hzstd_trash_join(p->scratch, p->trash, "info");
  }
  if (!err) {
    err = hzstd_trash_ensure_dir(p->scratch, strict);
  }
  return err;
}

// Makes the absolute folder `path` and every missing folder above it, each
// private to the user (0700, as the XDG base directory specification asks of
// the folders it makes). 0 or an errno value.
static int hzstd_trash_make_dirs(char* path)
{
  for (char* c = path + 1; *c; c++) {
    if (*c != '/') {
      continue;
    }
    *c = '\0';
    int err = mkdir(path, 0700) != 0 && errno != EEXIST ? errno : 0;
    *c = '/';
    if (err) {
      return err;
    }
  }
  return hzstd_trash_ensure_dir(path, 0);
}

// The home trash's path into `p->trash`: $XDG_DATA_HOME/Trash, or
// $HOME/.local/share/Trash when XDG_DATA_HOME is unset, empty or relative (a
// relative path there is to be ignored, says the XDG base directory
// specification). 0, or an errno value when there is none.
static int hzstd_trash_home(hzstd_trash_paths_t* p)
{
  const char* data = getenv("XDG_DATA_HOME");
  if (data && data[0] == '/') {
    return hzstd_trash_join(p->trash, data, "Trash");
  }
  const char* home = getenv("HOME");
  if (home && home[0] == '/') {
    return hzstd_trash_join(p->trash, home, ".local/share/Trash");
  }
  return ENOENT;
}

// The device of the absolute path `p->trash` into `device`, or the device it
// would be on once made: that of the nearest thing above it that exists. 0 or
// an errno value.
static int hzstd_trash_home_device(hzstd_trash_paths_t* p, dev_t* device)
{
  strcpy(p->scratch, p->trash);
  struct stat st;
  while (stat(p->scratch, &st) != 0) {
    if (strcmp(p->scratch, "/") == 0) {
      return errno;
    }
    char* last = strrchr(p->scratch, '/');
    if (last == p->scratch) {
      last++;
    }
    *last = '\0';
  }
  *device = st.st_dev;
  return 0;
}

// The trash in the top folder of the item's device (the highest folder above
// it still on `device`) into `p->trash`, made if needed: $topdir/.Trash/$uid
// when an administrator has set up $topdir/.Trash as a sticky folder for
// every user, otherwise $topdir/.Trash-$uid. 0 or an errno value.
static int hzstd_trash_top(hzstd_trash_paths_t* p, dev_t device)
{
  strcpy(p->top, p->parent);
  while (strcmp(p->top, "/") != 0) {
    char* cut = strrchr(p->top, '/');
    if (cut == p->top) {
      cut++; // the parent of "/tmp" is "/"
    }
    char kept = *cut;
    *cut = '\0';
    struct stat st;
    if (stat(p->top, &st) != 0 || st.st_dev != device) {
      *cut = kept;
      break;
    }
  }

  char uid[32];
  snprintf(uid, sizeof(uid), "%lu", (unsigned long)getuid());

  // The shared $topdir/.Trash counts only as a real folder (not a symbolic
  // link) with the sticky bit, so that no user can take another's folder in
  // it. When it fails that, or the user's folder in it cannot be made, the
  // specification falls back to $topdir/.Trash-$uid.
  struct stat st;
  int err = hzstd_trash_join(p->scratch, p->top, ".Trash");
  if (!err && lstat(p->scratch, &st) == 0 && S_ISDIR(st.st_mode) && (st.st_mode & S_ISVTX)) {
    err = hzstd_trash_join(p->trash, p->scratch, uid);
    if (!err && hzstd_trash_ensure_layout(p, 1) == 0) {
      return 0;
    }
  }

  char own[48];
  snprintf(own, sizeof(own), ".Trash-%s", uid);
  err = hzstd_trash_join(p->trash, p->top, own);
  if (!err) {
    err = hzstd_trash_ensure_layout(p, 1);
  }
  return err;
}

// The .trashinfo text for the item into `p->trashinfo`, and its length, or
// -1 when the time cannot be had. Path is the absolute path with every byte
// but the unreserved ones (A-Z a-z 0-9 - _ . ~) and "/" percent-encoded, and
// DeletionDate the local time.
static int hzstd_trash_info_text(hzstd_trash_paths_t* p)
{
  static const char hex[] = "0123456789ABCDEF";
  char* out = p->trashinfo;
  const char* header = "[Trash Info]\nPath=";
  memcpy(out, header, strlen(header));
  out += strlen(header);
  for (const unsigned char* c = (const unsigned char*)p->item; *c; c++) {
    if ((*c >= 'A' && *c <= 'Z') || (*c >= 'a' && *c <= 'z') || (*c >= '0' && *c <= '9') || *c == '-'
        || *c == '_' || *c == '.' || *c == '~' || *c == '/') {
      *out++ = (char)*c;
    }
    else {
      *out++ = '%';
      *out++ = hex[*c >> 4];
      *out++ = hex[*c & 15];
    }
  }

  time_t now = time(NULL);
  struct tm local;
  char date[32];
  if (!localtime_r(&now, &local) || strftime(date, sizeof(date), "%Y-%m-%dT%H:%M:%S", &local) == 0) {
    return -1;
  }
  out += sprintf(out, "\nDeletionDate=%s\n", date);
  return (int)(out - p->trashinfo);
}

// Writes all `length` bytes of `data` to `fd`. 0 or an errno value.
static int hzstd_trash_write_all(int fd, const char* data, int length)
{
  while (length > 0) {
    ssize_t written = write(fd, data, (size_t)length);
    if (written < 0 && errno == EINTR) {
      continue;
    }
    if (written <= 0) {
      return written < 0 ? errno : EIO;
    }
    data += written;
    length -= (int)written;
  }
  return 0;
}

// Puts the item into the trash at `p->trash` under the first free name: its
// own, then with .2, .3, ... appended. A name is taken while either half of
// an earlier item has it. The .trashinfo is made first, with O_EXCL, which
// reserves the name against every other program trashing at the same time;
// then the item is renamed into files/. When the rename fails, the .trashinfo
// goes again and the item is where it was.
static int hzstd_trash_put(hzstd_trash_paths_t* p)
{
  int length = hzstd_trash_info_text(p);
  if (length < 0) {
    return EIO;
  }

  for (unsigned long n = 1;; n++) {
    char suffix[32] = "";
    if (n > 1) {
      snprintf(suffix, sizeof(suffix), ".%lu", n);
    }
    int filesLength = snprintf(p->files, PATH_MAX, "%s/files/%s%s", p->trash, p->name, suffix);
    int infoLength = snprintf(p->info, PATH_MAX, "%s/info/%s%s.trashinfo", p->trash, p->name, suffix);
    if (filesLength < 0 || filesLength >= PATH_MAX || infoLength < 0 || infoLength >= PATH_MAX) {
      return ENAMETOOLONG;
    }

    struct stat st;
    if (lstat(p->files, &st) == 0) {
      continue;
    }
    if (errno != ENOENT) {
      return errno;
    }
    int fd = open(p->info, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) {
      if (errno == EEXIST) {
        continue;
      }
      return errno;
    }

    int err = hzstd_trash_write_all(fd, p->trashinfo, length);
    if (close(fd) != 0 && !err) {
      err = errno;
    }
    if (!err && rename(p->item, p->files) != 0) {
      err = errno;
    }
    if (err) {
      unlink(p->info);
    }
    return err;
  }
}

// The whole move, 0 or an errno value.
static int hzstd_trash_move(const char* path, hzstd_trash_paths_t* p)
{
  // The item's own name and the folder it is in, as written. Trailing
  // slashes name the same item.
  size_t length = strlen(path);
  if (length == 0) {
    return ENOENT;
  }
  while (length > 1 && path[length - 1] == '/') {
    length--;
  }
  size_t nameStart = length;
  while (nameStart > 0 && path[nameStart - 1] != '/') {
    nameStart--;
  }
  size_t nameLength = length - nameStart;
  if (nameLength == 0 || (nameLength == 1 && path[nameStart] == '.')
      || (nameLength == 2 && path[nameStart] == '.' && path[nameStart + 1] == '.')) {
    return EINVAL; // "/", "." and ".." name no item that can be moved
  }
  if (nameLength >= PATH_MAX || nameStart > PATH_MAX) {
    return ENAMETOOLONG;
  }
  memcpy(p->name, path + nameStart, nameLength);
  p->name[nameLength] = '\0';
  if (nameStart == 0) {
    strcpy(p->scratch, ".");
  }
  else if (nameStart == 1) {
    strcpy(p->scratch, "/");
  }
  else {
    memcpy(p->scratch, path, nameStart - 1);
    p->scratch[nameStart - 1] = '\0';
  }

  // The absolute path: the folder resolved, the name kept as it is, so that
  // a symbolic link is trashed as the link and not as what it points to.
  if (!realpath(p->scratch, p->parent)) {
    return errno;
  }
  int err = hzstd_trash_join(p->item, p->parent, p->name);
  if (err) {
    return err;
  }
  struct stat st;
  if (lstat(p->item, &st) != 0) {
    return errno;
  }

  // The item's device is that of its folder, which is what rename() moves it
  // out of.
  if (stat(p->parent, &st) != 0) {
    return errno;
  }
  dev_t device = st.st_dev;

  // The home trash takes the items on its own device. When it cannot be
  // made, that is the error: the top folder trash of the home device is not
  // where an item of the user's belongs.
  int inHome = 0;
  dev_t homeDevice;
  if (hzstd_trash_home(p) == 0 && hzstd_trash_home_device(p, &homeDevice) == 0 && homeDevice == device) {
    err = hzstd_trash_make_dirs(p->trash);
    if (!err) {
      err = hzstd_trash_ensure_layout(p, 0);
    }
    if (err) {
      return err;
    }
    inHome = stat(p->trash, &st) == 0 && st.st_dev == device;
  }
  if (!inHome) {
    err = hzstd_trash_top(p, device);
    if (err) {
      return err;
    }
  }
  return hzstd_trash_put(p);
}

static hzstd_fs_error_t hzstd_fs_trash_now(hzstd_str_t path)
{
  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  hzstd_trash_paths_t* paths = nullTermPath ? (hzstd_trash_paths_t*)malloc(sizeof(hzstd_trash_paths_t)) : NULL;
  if (!paths) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

  // A NUL inside the path would cut it short and name a different item.
  int err = path.length > 0 && memchr(path.data, '\0', (size_t)path.length) ? EINVAL
                                                                            : hzstd_trash_move(nullTermPath, paths);
  free(paths);
  if (err) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

#endif

// ── Streaming writes ────────────────────────────────────────────────────────
//
// See the block comment on these in hzstd_filesystem.h for why they exist.
// Same fopen/mkdir-parent/errno-mapping behavior as hzstd_fs_write_now, just
// split across calls so the caller never has to hold the whole file.

static hzstd_fs_error_t hzstd_fs_open_write_now(hzstd_str_t path, FILE** out)
{
  *out = NULL;

  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

  // Create parent directory, not the file path itself -- same as
  // hzstd_fs_write_now, so a streamed write can target a fresh directory.
  hzstd_str_t parent = hzstd_fs_parent_dir(nullTermPath);
  hzstd_fs_mkdir_now(parent);

  hzstd_fs_error_t openError;
  FILE* f = hzstd_fs_open_for_writing(nullTermPath, &openError);
  if (!f) {
    return openError;
  }

  // A big stdio buffer is what keeps this from becoming a syscall per append:
  // the caller emits many small chunks (one JSON event at a time), and the
  // default BUFSIZ (typically 4-8 KB) would turn that into millions of tiny
  // write()s. 1 MB is small enough to be irrelevant next to what streaming
  // saves, and large enough that the syscall count stops mattering.
  setvbuf(f, NULL, _IOFBF, 1024 * 1024);

  *out = f;
  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

// Appends `length` bytes to `f`.
static hzstd_fs_error_t hzstd_fs_append_now(FILE* f, const void* data, hzstd_int_t length)
{
  if (length < 0 || (length > 0 && !data)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_io_error,
      .message = HZSTD_STRING("invalid buffer or length", 24),
    };
  }
  if (length > 0 && fwrite(data, 1, (size_t)length, f) < (size_t)length) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_io_error,
      .message = hzstd_fs_errno_message(err),
    };
  }
  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

static hzstd_fs_error_t hzstd_fs_open_read_now(hzstd_str_t path, FILE** out, hzstd_int_t* out_size)
{
  *out = NULL;
  *out_size = 0;

  // A NUL inside the path would cut it short and name a different file.
  if (path.length > 0 && memchr(path.data, '\0', (size_t)path.length)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
  }
  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

  // Only a regular file is opened: the reader is made for one of a known
  // size, and a named pipe with no writer would block a plain open for ever.
  // So the open does not wait, and anything else is not_a_file.
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t openError;
  FILE* f = hzstd_fs_open_for_reading(nullTermPath, "rb", &openError);
  if (!f) {
    return openError;
  }
#else
  int fd = open(nullTermPath, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }
  FILE* f = fdopen(fd, "rb");
  if (!f) {
    int err = errno;
    close(fd);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }
#endif

  FSTAT_STRUCT st;
  if (FSTAT(FILENO(f), &st) != 0) {
    int err = errno;
    fclose(f);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }
#if defined(HAZE_PLATFORM_WIN32)
  if (!(st.st_mode & _S_IFREG)) {
#else
  if (!S_ISREG(st.st_mode)) {
#endif
    fclose(f);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_not_a_file,
      .message = HZSTD_STRING("not a regular file", 18),
    };
  }
#if !defined(HAZE_PLATFORM_WIN32)
  // Reads of a regular file wait as reads always have.
  int flags = fcntl(fd, F_GETFL);
  if (flags != -1) {
    fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
  }
#endif

  *out = f;
  *out_size = (hzstd_int_t)st.st_size;
  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

static hzstd_fs_error_t hzstd_fs_close_now(FILE* f)
{
  // fclose flushes first, so a write error that only surfaces at flush time
  // (a full disk being the usual one) is reported here rather than silently
  // truncating the file.
  if (fclose(f) != 0) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

static hzstd_fs_error_t hzstd_fs_write_now(hzstd_str_t path, const void* buffer, hzstd_int_t length)
{
  // An empty file is written as one: no buffer is needed for no bytes.
  if (length < 0 || (length > 0 && !buffer)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_io_error,
      .message = HZSTD_STRING("invalid buffer or length", 24),
    };
  }

  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_out_of_memory,
      .message = HZSTD_STRING("out of memory", 13),
    };
  }

  // Create parent directory, not the file path itself
  hzstd_str_t parent = hzstd_fs_parent_dir(nullTermPath);
  hzstd_fs_mkdir_now(parent);

  hzstd_fs_error_t openError;
  FILE* f = hzstd_fs_open_for_writing(nullTermPath, &openError);
  if (!f) {
    return openError;
  }

  size_t written = fwrite(buffer, 1, (size_t)length, f);
  if (written < (size_t)length) {
    int err = errno;
    fclose(f);
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_io_error,
      .message = hzstd_fs_errno_message(err),
    };
  }

  if (fclose(f) != 0) {
    int err = errno;
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_from_errno(err),
      .message = hzstd_fs_errno_message(err),
    };
  }

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}

// Makes the folder `path` and every missing folder above it. The folders
// above get the default permissions; with `privateLeaf`, `path` itself, when
// it is made here, is 0700 on Linux (on Windows it has its parent's). A
// folder already there keeps its permissions.
#if defined(HAZE_PLATFORM_WIN32)
static hzstd_fs_error_t hzstd_mkdir_recursive_leaf(hzstd_str_t path, int privateLeaf)
{
  (void)privateLeaf;
  if (path.data == NULL || path.length == 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path, .message = HZSTD_STRING("invalid path", 12) };
  }
  HZSTD_SCRATCH_CSTR(cpath, path);
  if (!cpath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  hzstd_fs_error_t error;
  wchar_t* full = hzstd_win_path(cpath, &error);
  if (!full) {
    return error;
  }
  size_t length = wcslen(full);
  while (length > 0 && full[length - 1] == L'\\') {
    full[--length] = L'\0';
  }
  // The first folder that can be made comes after the root: "\\?\C:\",
  // "\\?\UNC\server\share\", or a device's first component.
  size_t start = 4;
  size_t components = 1;
  if (wcsncmp(full, L"\\\\?\\UNC\\", 8) == 0) {
    start = 8;
    components = 2;
  }
  else if (length >= 6 && full[5] == L':') {
    start = 7;
    components = 0;
  }
  for (; components > 0 && start < length; start++) {
    if (full[start] == L'\\') {
      components--;
    }
  }

  for (size_t i = start; i <= length; i++) {
    if (i < length && full[i] != L'\\') {
      continue;
    }
    wchar_t saved = full[i];
    full[i] = L'\0';
    DWORD attributes = GetFileAttributesW(full);
    if (attributes == INVALID_FILE_ATTRIBUTES) {
      DWORD err = GetLastError();
      if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
        err = CreateDirectoryW(full, NULL) ? 0 : GetLastError();
        // Another program made it in the meantime: it is there.
        if (err == ERROR_ALREADY_EXISTS) {
          err = 0;
        }
      }
      if (err != 0) {
        free(full);
        return hzstd_fs_windows_failure(err);
      }
    }
    else if (!(attributes & FILE_ATTRIBUTE_DIRECTORY)) {
      free(full);
      return (hzstd_fs_error_t) {
        .code = hzstd_fs_error_code_not_a_file,
        .message = i < length ? HZSTD_STRING("path component is not a directory", 35)
                              : HZSTD_STRING("path exists but is not a directory", 36),
      };
    }
    full[i] = saved;
  }
  free(full);
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
}
#else
static hzstd_fs_error_t hzstd_mkdir_recursive_leaf(hzstd_str_t path, int privateLeaf)
{
  if (path.data == NULL || path.length == 0) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
  }

  if (path.length >= HAZE_MAX_PATH_LENGTH) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_name_too_long,
      .message = HZSTD_STRING("path too long", 13),
    };
  }

  // Copy path into mutable buffer
  char tmp[HAZE_MAX_PATH_LENGTH];
  memcpy(tmp, path.data, path.length);
  tmp[path.length] = '\0';

  // Strip trailing slashes (except "/")
  size_t len = path.length;
  while (len > 1 && tmp[len - 1] == '/') {
    tmp[len - 1] = '\0';
    len--;
  }

  // Iterate through path components
  for (char* p = tmp + 1; *p; ++p) {
    if (*p == '/') {
      *p = '\0';

      struct stat st;
      if (stat(tmp, &st) != 0) {
        if (errno != ENOENT) {
          int err = errno;
          return (hzstd_fs_error_t) {
            .code = hzstd_fs_error_from_errno(err),
            .message = hzstd_fs_errno_message(err),
          };
        }

        if (MKDIR(tmp) != 0 && errno != EEXIST) {
          int err = errno;
          return (hzstd_fs_error_t) {
            .code = hzstd_fs_error_from_errno(err),
            .message = hzstd_fs_errno_message(err),
          };
        }
      }
      else if (!IS_DIR(st.st_mode)) {
        return (hzstd_fs_error_t) {
          .code = hzstd_fs_error_code_not_a_file,
          .message = HZSTD_STRING("path component is not a directory", 35),
        };
      }

      *p = '/';
    }
  }

  // Final directory
  struct stat st;
  if (stat(tmp, &st) != 0) {
    if (errno != ENOENT) {
      int err = errno;
      return (hzstd_fs_error_t) {
        .code = hzstd_fs_error_from_errno(err),
        .message = hzstd_fs_errno_message(err),
      };
    }

    int made = privateLeaf ? mkdir(tmp, 0700) : MKDIR(tmp);
    if (made != 0 && errno != EEXIST) {
      int err = errno;
      return (hzstd_fs_error_t) {
        .code = hzstd_fs_error_from_errno(err),
        .message = hzstd_fs_errno_message(err),
      };
    }
  }
  else if (!IS_DIR(st.st_mode)) {
    return (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_not_a_file,
      .message = HZSTD_STRING("path exists but is not a directory", 36),
    };
  }

  return (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };
}
#endif

static hzstd_fs_error_t hzstd_fs_mkdir_now(hzstd_str_t path)
{
  return hzstd_mkdir_recursive_leaf(path, 0);
}

static hzstd_fs_error_t hzstd_fs_mkdir_private_now(hzstd_str_t path)
{
  return hzstd_mkdir_recursive_leaf(path, 1);
}

static hzstd_fs_exists_result_t hzstd_fs_exists_now(hzstd_str_t path)
{
  hzstd_fs_exists_result_t result;
  result.exists = false;
  result.error = (hzstd_fs_error_t) {
    .code = hzstd_fs_error_code_none,
    .message = HZSTD_STRING(NULL, 0),
  };

  if (path.data == NULL || path.length == 0) {
    result.error = (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_invalid_path,
      .message = HZSTD_STRING("invalid path", 12),
    };
    return result;
  }

#if defined(HAZE_PLATFORM_WIN32)
  HZSTD_SCRATCH_CSTR(cpath, path);
  if (!cpath) {
    result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
    return result;
  }
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(cpath, &pathError);
  if (!wide) {
    result.error = pathError;
    return result;
  }
  DWORD attributes = GetFileAttributesW(wide);
  DWORD err = GetLastError();
  free(wide);
  if (attributes != INVALID_FILE_ATTRIBUTES) {
    result.exists = true;
  }
  else if (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) {
    result.error = hzstd_fs_windows_failure(err);
  }
  return result;
#else
  if (path.length >= HAZE_MAX_PATH_LENGTH) {
    result.error = (hzstd_fs_error_t) {
      .code = hzstd_fs_error_code_name_too_long,
      .message = HZSTD_STRING("path too long", 13),
    };
    return result;
  }

  char tmp[HAZE_MAX_PATH_LENGTH];
  memcpy(tmp, path.data, path.length);
  tmp[path.length] = '\0';

  struct stat st;
  if (stat(tmp, &st) == 0) {
    result.exists = true;
    return result;
  }

  // Normal "does not exist" case
  if (errno == ENOENT) {
    result.exists = false;
    return result;
  }

  // Actual error
  int err = errno;
  result.error = (hzstd_fs_error_t) {
    .code = hzstd_fs_error_from_errno(err),
    .message = hzstd_fs_errno_message(err),
  };

  return result;
#endif
}

// A copy of `text` (`length` bytes) in the caller's allocator, as the result.
static hzstd_fs_path_result_t hzstd_fs_path_result(hzstd_allocator_t allocator, const char* text, size_t length)
{
  if (!hzstd_text_is_valid_utf8(text, (hzstd_int_t)length)) {
    return (hzstd_fs_path_result_t) {
      .path = HZSTD_STRING(NULL, 0),
      .error = { .code = hzstd_fs_error_code_invalid_encoding, .message = HZSTD_STRING("the path is not UTF-8 text", 26) },
    };
  }
  char* copy = hzstd_allocate_unscanned(allocator, length > 0 ? length : 1, NULL);
  if (!copy) {
    return (hzstd_fs_path_result_t) {
      .path = HZSTD_STRING(NULL, 0),
      .error = { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) },
    };
  }
  memcpy(copy, text, length);
  return (hzstd_fs_path_result_t) {
    .path = HZSTD_STRING(copy, length),
    .error = { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) },
  };
}

// The resolved path of `path`, malloc'd into *resolved (NULL on an error).
static hzstd_fs_error_t hzstd_fs_real_path_now(hzstd_str_t path, char** resolved_out)
{
  *resolved_out = NULL;
  if (path.data == NULL || path.length == 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path, .message = HZSTD_STRING("invalid path", 12) };
  }
#if defined(HAZE_PLATFORM_WIN32)
  HZSTD_SCRATCH_CSTR(cpath, path);
  if (!cpath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(cpath, &pathError);
  if (!wide) {
    return pathError;
  }
  // BACKUP_SEMANTICS opens a folder too; no access is asked for, only the
  // name.
  HANDLE handle = CreateFileW(wide, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(wide);
  if (handle == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    return hzstd_fs_windows_failure(err);
  }
  DWORD finalLength = GetFinalPathNameByHandleW(handle, NULL, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  wchar_t* final = finalLength > 0 ? (wchar_t*)malloc(((size_t)finalLength + 1) * sizeof(wchar_t)) : NULL;
  DWORD written = final ? GetFinalPathNameByHandleW(handle, final, finalLength + 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS) : 0;
  DWORD finalErr = GetLastError();
  CloseHandle(handle);
  if (!final || written == 0 || written > finalLength) {
    free(final);
    return hzstd_fs_windows_failure(finalErr);
  }
  // The name comes back as "\\?\C:\..." (or "\\?\UNC\server\..."): the
  // spelling every other call takes is without that prefix.
  const wchar_t* name = final;
  if (wcsncmp(name, L"\\\\?\\UNC\\", 8) == 0) {
    // "\\server\share\...": the prefix's last two characters become "\\".
    name = final + 6;
    final[6] = L'\\';
  }
  else if (wcsncmp(name, L"\\\\?\\", 4) == 0) {
    name = final + 4;
  }
  size_t utf8Length = 0;
  bool notText = false;
  char* utf8 = hzstd_win_utf8_text(name, &utf8Length, &notText);
  free(final);
  if (notText) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_encoding,
                                .message = HZSTD_STRING("the path is not UTF-8 text", 26) };
  }
  if (!utf8) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  *resolved_out = utf8;
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
#else
  HZSTD_SCRATCH_CSTR(nullTermPath, path);
  if (!nullTermPath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  char* resolved = realpath(nullTermPath, NULL);
  if (!resolved) {
    int err = errno;
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
  *resolved_out = resolved;
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
#endif
}


#if defined(HAZE_PLATFORM_WIN32)
// `dir` + "/" + `name` (`length` bytes), malloc'd. NULL when memory runs out.
static char* hzstd_fs_join(const char* dir, const char* name, size_t length)
{
  size_t dirLength = strlen(dir);
  char* joined = (char*)malloc(dirLength + 1 + length + 1);
  if (joined) {
    memcpy(joined, dir, dirLength);
    joined[dirLength] = '/';
    memcpy(joined + dirLength + 1, name, length);
    joined[dirLength + 1 + length] = '\0';
  }
  return joined;
}

// The attributes of what is at `path`; INVALID_FILE_ATTRIBUTES with *error
// set when nothing is or it cannot be reached.
static DWORD hzstd_win_attributes(const char* path, hzstd_fs_error_t* error)
{
  wchar_t* wide = hzstd_win_path(path, error);
  if (!wide) {
    return INVALID_FILE_ATTRIBUTES;
  }
  DWORD attributes = GetFileAttributesW(wide);
  DWORD err = GetLastError();
  free(wide);
  if (attributes == INVALID_FILE_ATTRIBUTES) {
    *error = hzstd_fs_windows_failure(err);
  }
  return attributes;
}
#endif

// --- Copy single file ---
static hzstd_fs_error_t
hzstd_fs_copy_file_internal(const char* src, const char* dst, const hzstd_fs_copy_options_t* opts)
{
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t error;
  if (hzstd_win_attributes(src, &error) == INVALID_FILE_ATTRIBUTES) {
    return error;
  }
  // Create parent directory, not the file path itself
  hzstd_fs_mkdir_now(hzstd_fs_parent_dir(dst));
  wchar_t* wideSrc = hzstd_win_path(src, &error);
  wchar_t* wideDst = wideSrc ? hzstd_win_path(dst, &error) : NULL;
  if (!wideDst) {
    free(wideSrc);
    return error;
  }
  BOOL copied = CopyFileW(wideSrc, wideDst, !opts->overwrite);
  DWORD err = GetLastError();
  free(wideSrc);
  free(wideDst);
  if (!copied) {
    if (err == ERROR_FILE_EXISTS) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_already_exists,
                                  .message = HZSTD_STRING("destination exists", 18) };
    }
    return hzstd_fs_windows_failure(err);
  }
#else
  struct STAT st;
  if (STAT(src, &st) != 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }

  // Create parent directory, not the file path itself
  hzstd_str_t parent = hzstd_fs_parent_dir(dst);
  hzstd_fs_mkdir_now(parent);

  if (!opts->overwrite) {
    struct STAT dst_st;
    if (STAT(dst, &dst_st) == 0) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_already_exists,
                                  .message = HZSTD_STRING("destination exists", 18) };
    }
  }

  int fd_src = open(src, O_RDONLY);
  if (fd_src < 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }

  int fd_dst = open(dst, O_WRONLY | O_CREAT | O_TRUNC, st.st_mode & 0777);
  if (fd_dst < 0) {
    close(fd_src);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }

  char buf[8192];
  ssize_t r;
  while ((r = read(fd_src, buf, sizeof(buf))) > 0) {
    ssize_t w = write(fd_dst, buf, r);
    if (w != r) {
      close(fd_src);
      close(fd_dst);
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                  .message = hzstd_fs_errno_message(errno) };
    }
  }

  close(fd_src);
  close(fd_dst);
  if (r < 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }
#endif

  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none };
}

// --- Recursive directory copy ---
static hzstd_fs_error_t
hzstd_fs_copy_dir_internal(const char* src, const char* dst, const hzstd_fs_copy_options_t* opts)
{
  hzstd_fs_mkdir_now((hzstd_str_t) { .data = dst, .length = strlen(dst) });

#if defined(HAZE_PLATFORM_LINUX)
  DIR* dir = opendir(src);
  if (!dir) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }

  struct dirent* entry;
  while ((entry = readdir(dir))) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) {
      continue;
    }

    char src_path[HAZE_MAX_PATH_LENGTH];
    char dst_path[HAZE_MAX_PATH_LENGTH];
    snprintf(src_path, sizeof(src_path), "%s/%s", src, entry->d_name);
    snprintf(dst_path, sizeof(dst_path), "%s/%s", dst, entry->d_name);

    struct STAT st;
    if (STAT(src_path, &st) != 0) {
      if (opts->skip_errors) {
        continue;
      }
      closedir(dir);
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                  .message = hzstd_fs_errno_message(errno) };
    }

    hzstd_fs_error_t err;
    if (IS_DIR(st.st_mode)) {
      err = hzstd_fs_copy_dir_internal(src_path, dst_path, opts);
    }
    else {
      err = hzstd_fs_copy_file_internal(src_path, dst_path, opts);
    }

    if (err.code != hzstd_fs_error_code_none && !opts->skip_errors) {
      closedir(dir);
      return err;
    }
  }
  closedir(dir);

#elif defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wideSrc = hzstd_win_path(src, &pathError);
  if (!wideSrc) {
    return pathError;
  }
  size_t srcChars = wcslen(wideSrc);
  wchar_t* pattern = (wchar_t*)malloc((srcChars + 3) * sizeof(wchar_t));
  if (!pattern) {
    free(wideSrc);
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  memcpy(pattern, wideSrc, srcChars * sizeof(wchar_t));
  memcpy(pattern + srcChars, L"\\*", 3 * sizeof(wchar_t));
  free(wideSrc);
  WIN32_FIND_DATAW ffd;
  HANDLE hFind = FindFirstFileW(pattern, &ffd);
  DWORD findErr = GetLastError();
  free(pattern);
  if (hFind == INVALID_HANDLE_VALUE) {
    return hzstd_fs_windows_failure(findErr);
  }

  do {
    if (wcscmp(ffd.cFileName, L".") == 0 || wcscmp(ffd.cFileName, L"..") == 0) {
      continue;
    }

    size_t nameLength = 0;
    char* name = hzstd_win_utf8(ffd.cFileName, &nameLength);
    char* src_path = name ? hzstd_fs_join(src, name, nameLength) : NULL;
    char* dst_path = name ? hzstd_fs_join(dst, name, nameLength) : NULL;
    free(name);
    if (!src_path || !dst_path) {
      free(src_path);
      free(dst_path);
      FindClose(hFind);
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
    }

    hzstd_fs_error_t err;
    if (ffd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      err = hzstd_fs_copy_dir_internal(src_path, dst_path, opts);
    }
    else {
      err = hzstd_fs_copy_file_internal(src_path, dst_path, opts);
    }
    free(src_path);
    free(dst_path);

    if (err.code != hzstd_fs_error_code_none && !opts->skip_errors) {
      FindClose(hFind);
      return err;
    }
  } while (FindNextFileW(hFind, &ffd) != 0);
  FindClose(hFind);
#endif

  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none };
}

// --- Public API ---
// The internals take C strings. A str is pointer + length and not
// NUL-terminated (a slice ends inside other bytes), so every path is copied by
// its length first; handing over the raw pointer read past the end of the path.
// The copies only live for the call, so they are scratch copies (HZSTD_SCRATCH_CSTR):
// on the stack, not the GC heap. The options are three bools and come by value
// for the same reason: as a pointer, Haze had to put them on the heap first.
static hzstd_fs_error_t hzstd_fs_copy_file_now(hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  const hzstd_fs_copy_options_t* opts = &options;
  HZSTD_SCRATCH_CSTR(srcPath, src);
  HZSTD_SCRATCH_CSTR(dstPath, dst);
  if (!srcPath || !dstPath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  return hzstd_fs_copy_file_internal(srcPath, dstPath, opts);
}

static hzstd_fs_error_t hzstd_fs_copy_dir_now(hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  const hzstd_fs_copy_options_t* opts = &options;
  HZSTD_SCRATCH_CSTR(srcPath, src);
  HZSTD_SCRATCH_CSTR(dstPath, dst);
  if (!srcPath || !dstPath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
  return hzstd_fs_copy_dir_internal(srcPath, dstPath, opts);
}

static hzstd_fs_error_t hzstd_fs_copy_now(hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  const hzstd_fs_copy_options_t* opts = &options;
  HZSTD_SCRATCH_CSTR(srcPath, src);
  HZSTD_SCRATCH_CSTR(dstPath, dst);
  if (!srcPath || !dstPath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t error;
  DWORD attributes = hzstd_win_attributes(srcPath, &error);
  if (attributes == INVALID_FILE_ATTRIBUTES) {
    return error;
  }
  bool isDir = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
#else
  struct STAT st;
  if (STAT(srcPath, &st) != 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }
  bool isDir = IS_DIR(st.st_mode);
#endif

  if (isDir) {
    return hzstd_fs_copy_dir_internal(srcPath, dstPath, opts);
  }
  else {
    return hzstd_fs_copy_file_internal(srcPath, dstPath, opts);
  }
}

static hzstd_fs_error_t hzstd_fs_move_now(hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  const hzstd_fs_copy_options_t* opts = &options;
  // Within one filesystem a move is a rename: instant whatever the size, and
  // atomic -- dst is the old file or the whole new one, never a partial copy,
  // which is what makes "write a temporary file, then move it over the real
  // one" a save that a crash cannot corrupt. Only a move to another
  // filesystem (or a directory onto an existing one, which is merged) falls
  // back to copying and deleting.
  HZSTD_SCRATCH_CSTR(srcPath, src);
  HZSTD_SCRATCH_CSTR(dstPath, dst);
  if (!srcPath || !dstPath) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
  }
#if defined(HAZE_PLATFORM_LINUX)
  {
    struct STAT dst_st;
    if (!opts->overwrite && STAT(dstPath, &dst_st) == 0) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_already_exists,
                                  .message = HZSTD_STRING("destination exists", 18) };
    }
    hzstd_fs_mkdir_now(hzstd_fs_parent_dir(dstPath));
    if (rename(srcPath, dstPath) == 0) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none };
    }
    if (errno != EXDEV && errno != ENOTEMPTY && errno != EEXIST && errno != EISDIR) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                  .message = hzstd_fs_errno_message(errno) };
    }
  }
#elif defined(HAZE_PLATFORM_WIN32)
  {
    hzstd_fs_mkdir_now(hzstd_fs_parent_dir(dstPath));
    hzstd_fs_error_t pathError;
    wchar_t* wideSrc = hzstd_win_path(srcPath, &pathError);
    wchar_t* wideDst = wideSrc ? hzstd_win_path(dstPath, &pathError) : NULL;
    if (!wideDst) {
      free(wideSrc);
      return pathError;
    }
    BOOL moved = MoveFileExW(wideSrc, wideDst, opts->overwrite ? MOVEFILE_REPLACE_EXISTING : 0);
    DWORD moveErr = moved ? 0 : GetLastError();
    DWORD srcAttributes = moved ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(wideSrc);
    DWORD dstAttributes = moved ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(wideDst);
    free(wideSrc);
    free(wideDst);
    if (moved) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none };
    }
    if (!opts->overwrite && (moveErr == ERROR_ALREADY_EXISTS || moveErr == ERROR_FILE_EXISTS)) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_already_exists,
                                  .message = HZSTD_STRING("destination exists", 18) };
    }
    // Copied instead only to another drive, or for a folder onto a folder
    // that is there (merged), as on Linux. A file the rename cannot replace
    // (another program holds it open) is never written over in place: that
    // would leave a half-written file where the rename promised the old one
    // or the new one.
    bool merge = opts->overwrite && (moveErr == ERROR_ACCESS_DENIED || moveErr == ERROR_ALREADY_EXISTS)
                 && srcAttributes != INVALID_FILE_ATTRIBUTES && (srcAttributes & FILE_ATTRIBUTE_DIRECTORY)
                 && dstAttributes != INVALID_FILE_ATTRIBUTES && (dstAttributes & FILE_ATTRIBUTE_DIRECTORY);
    if (moveErr != ERROR_NOT_SAME_DEVICE && !merge) {
      return hzstd_fs_windows_failure(moveErr);
    }
  }
#endif

  hzstd_fs_error_t err = hzstd_fs_copy_now(src, dst, options);
  if (err.code != hzstd_fs_error_code_none) {
    return err;
  }

#if defined(HAZE_PLATFORM_LINUX)
  struct STAT st;
  if (STAT(srcPath, &st) != 0) {
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                .message = hzstd_fs_errno_message(errno) };
  }

  if (IS_DIR(st.st_mode)) {
    if (rmdir(srcPath) != 0) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                  .message = hzstd_fs_errno_message(errno) };
    }
  }
  else {
    if (unlink(srcPath) != 0) {
      return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(errno),
                                  .message = hzstd_fs_errno_message(errno) };
    }
  }
#elif defined(HAZE_PLATFORM_WIN32)
  {
    // As on Linux, a folder is removed only when it is empty.
    hzstd_fs_error_t pathError;
    wchar_t* wideSrc = hzstd_win_path(srcPath, &pathError);
    if (!wideSrc) {
      return pathError;
    }
    DWORD attributes = GetFileAttributesW(wideSrc);
    BOOL removed = attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY)
                       ? RemoveDirectoryW(wideSrc)
                       : DeleteFileW(wideSrc);
    DWORD removeErr = GetLastError();
    free(wideSrc);
    if (!removed) {
      return hzstd_fs_windows_failure(removeErr);
    }
  }
#endif

  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none };
}

#if defined(HAZE_PLATFORM_WIN32)
static int64_t hzstd_filetime_to_unix_ns(const FILETIME* ft)
{
  // Windows FILETIME is 100ns ticks since 1601-01-01
  const int64_t WINDOWS_TO_UNIX_EPOCH = 11644473600LL; // seconds
  uint64_t ticks = ((uint64_t)ft->dwHighDateTime << 32) | (uint64_t)ft->dwLowDateTime;

  int64_t seconds = (int64_t)(ticks / 10000000ULL);
  int64_t nanos = (int64_t)(ticks % 10000000ULL) * 100;

  return (seconds - WINDOWS_TO_UNIX_EPOCH) * 1000000000LL + nanos;
}
#endif

static hzstd_file_stat_t hzstd_fs_stat_now(hzstd_str_t path)
{
  hzstd_file_stat_t result = { 0, 0, 0 };

  const char* cpath = hzstd_raw_malloc_null_terminated_str(path);

#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(cpath, &pathError);
  WIN32_FILE_ATTRIBUTE_DATA data;
  BOOL found = wide && GetFileAttributesExW(wide, GetFileExInfoStandard, &data);
  free(wide);
  if (!found) {
    free((void*)cpath);
    return result;
  }

  result.exists = 1;

  uint64_t size = ((uint64_t)data.nFileSizeHigh << 32) | (uint64_t)data.nFileSizeLow;

  result.size = (int64_t)size;
  result.mtime_ns = hzstd_filetime_to_unix_ns(&data.ftLastWriteTime);
#elif defined(HAZE_PLATFORM_LINUX)
  struct stat st;
  if (stat(cpath, &st) != 0) {
    free((void*)cpath);
    return result;
  }

  result.exists = 1;
  result.size = (int64_t)st.st_size;

#if defined(__APPLE__)
  result.mtime_ns = (int64_t)st.st_mtimespec.tv_sec * 1000000000LL + (int64_t)st.st_mtimespec.tv_nsec;
#elif defined(st_mtim) || defined(__linux__)
  result.mtime_ns = (int64_t)st.st_mtim.tv_sec * 1000000000LL + (int64_t)st.st_mtim.tv_nsec;
#else
  result.mtime_ns = (int64_t)st.st_mtime * 1000000000LL;
#endif

#else
#error unknown platform
#endif

  free((void*)cpath);

  return result;
}

// --- Directory iteration ---

// The entries of one directory, in malloc memory: per entry a flag byte, the
// name's length (4 bytes) and the name (empty when it is not text).
typedef struct {
  unsigned char* data;
  size_t length;
  size_t capacity;
  size_t cursor; // where hzstd_read_next_dir_entry reads next
} hzstd_fs_listing_t;

#define HZSTD_FS_ENTRY_DIRECTORY 1
#define HZSTD_FS_ENTRY_TEXT 2

static bool hzstd_fs_listing_add(hzstd_fs_listing_t* listing, const char* name, size_t length, bool isDir, bool isText)
{
  size_t needed = listing->length + 1 + sizeof(uint32_t) + length;
  if (needed > listing->capacity) {
    size_t capacity = listing->capacity * 2 > needed ? listing->capacity * 2 : needed + 1024;
    unsigned char* data = realloc(listing->data, capacity);
    if (!data) {
      return false;
    }
    listing->data = data;
    listing->capacity = capacity;
  }
  unsigned char* at = listing->data + listing->length;
  *at++ = (unsigned char)((isDir ? HZSTD_FS_ENTRY_DIRECTORY : 0) | (isText ? HZSTD_FS_ENTRY_TEXT : 0));
  uint32_t stored = (uint32_t)length;
  memcpy(at, &stored, sizeof(stored));
  if (length > 0) {
    memcpy(at + sizeof(stored), name, length);
  }
  listing->length = needed;
  return true;
}

#if defined(HAZE_PLATFORM_LINUX)
typedef struct {
  DIR* dir;
  char base_path[HAZE_MAX_PATH_LENGTH];
  size_t base_path_len;
} hzstd_dir_handle_linux_t;

static hzstd_open_dir_result_t hzstd_fs_open_dir_now(hzstd_str_t path)
{
  if (path.data == NULL || path.length == 0) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_invalid_path };
  }
  if (path.length >= HAZE_MAX_PATH_LENGTH) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_name_too_long };
  }

  char tmp[HAZE_MAX_PATH_LENGTH];
  memcpy(tmp, path.data, path.length);
  tmp[path.length] = '\0';

  DIR* dir = opendir(tmp);
  if (!dir) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_from_errno(errno) };
  }

  hzstd_dir_handle_linux_t* h = malloc(sizeof(hzstd_dir_handle_linux_t));
  if (!h) {
    closedir(dir);
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_out_of_memory };
  }

  h->dir = dir;
  memcpy(h->base_path, path.data, path.length);
  h->base_path[path.length] = '\0';
  h->base_path_len = path.length;

  return (hzstd_open_dir_result_t) { .handle = h, .error = hzstd_fs_error_code_none };
}

// Adds every entry to `listing`; false when memory ran out.
static bool hzstd_fs_dir_collect(void* handle, hzstd_fs_listing_t* listing)
{
  hzstd_dir_handle_linux_t* h = (hzstd_dir_handle_linux_t*)handle;
  struct dirent* entry;

  while ((entry = readdir(h->dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) {
      continue;
    }

    bool is_dir;
    if (entry->d_type == DT_DIR) {
      is_dir = true;
    } else if (entry->d_type == DT_UNKNOWN || entry->d_type == DT_LNK) {
      // stat fallback for filesystems that don't populate d_type
      char full[HAZE_MAX_PATH_LENGTH];
      snprintf(full, sizeof(full), "%s/%s", h->base_path, entry->d_name);
      struct stat st;
      is_dir = (stat(full, &st) == 0) && S_ISDIR(st.st_mode);
    } else {
      is_dir = false;
    }

    size_t nameLength = strlen(entry->d_name);
    bool isText = hzstd_text_is_valid_utf8(entry->d_name, (hzstd_int_t)nameLength);
    if (!hzstd_fs_listing_add(listing, entry->d_name, isText ? nameLength : 0, is_dir, isText)) {
      return false;
    }
  }
  return true;
}

static void hzstd_fs_close_dir_now(void* handle)
{
  if (!handle) return;
  hzstd_dir_handle_linux_t* h = (hzstd_dir_handle_linux_t*)handle;
  closedir(h->dir);
  free(h);
}

#elif defined(HAZE_PLATFORM_WIN32)

typedef struct {
  HANDLE hFind;
  WIN32_FIND_DATAW ffd;
  bool exhausted;
  bool has_pending; // ffd holds the next unconsumed entry
} hzstd_dir_handle_win32_t;

static hzstd_open_dir_result_t hzstd_fs_open_dir_now(hzstd_str_t path)
{
  if (path.data == NULL || path.length == 0) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_invalid_path };
  }
  HZSTD_SCRATCH_CSTR(cpath, path);
  if (!cpath) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_out_of_memory };
  }
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(cpath, &pathError);
  if (!wide) {
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = pathError.code };
  }
  size_t chars = wcslen(wide);
  wchar_t* pattern = (wchar_t*)malloc((chars + 3) * sizeof(wchar_t));
  hzstd_dir_handle_win32_t* h = pattern ? malloc(sizeof(hzstd_dir_handle_win32_t)) : NULL;
  if (!h) {
    free(pattern);
    free(wide);
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_error_code_out_of_memory };
  }
  memcpy(pattern, wide, chars * sizeof(wchar_t));
  memcpy(pattern + chars, L"\\*", 3 * sizeof(wchar_t));
  free(wide);

  h->hFind = FindFirstFileW(pattern, &h->ffd);
  DWORD findErr = GetLastError();
  free(pattern);
  if (h->hFind == INVALID_HANDLE_VALUE) {
    free(h);
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = hzstd_fs_windows_failure(findErr).code };
  }

  h->exhausted = false;
  h->has_pending = true;

  return (hzstd_open_dir_result_t) { .handle = h, .error = hzstd_fs_error_code_none };
}

static bool hzstd_fs_dir_collect(void* handle, hzstd_fs_listing_t* listing)
{
  hzstd_dir_handle_win32_t* h = (hzstd_dir_handle_win32_t*)handle;

  while (!h->exhausted) {
    if (h->has_pending) {
      h->has_pending = false;
    } else {
      if (!FindNextFileW(h->hFind, &h->ffd)) {
        h->exhausted = true;
        break;
      }
    }

    if (wcscmp(h->ffd.cFileName, L".") == 0 || wcscmp(h->ffd.cFileName, L"..") == 0) {
      continue;
    }

    // A name is at most MAX_PATH UTF-16 units, each at most 3 UTF-8 bytes.
    char name[MAX_PATH * 3 + 1];
    bool notText = false;
    int nameLength = hzstd_win_utf8_text_into(h->ffd.cFileName, name, sizeof(name), &notText);
    bool is_dir = (h->ffd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (!notText) {
      assert(nameLength >= 0);
    }
    if (!hzstd_fs_listing_add(listing, name, notText ? 0 : (size_t)nameLength, is_dir, !notText)) {
      return false;
    }
  }
  return true;
}

static void hzstd_fs_close_dir_now(void* handle)
{
  if (!handle) return;
  hzstd_dir_handle_win32_t* h = (hzstd_dir_handle_win32_t*)handle;
  if (h->hFind != INVALID_HANDLE_VALUE) {
    FindClose(h->hFind);
  }
  free(h);
}

#endif

// The path as a C string for the two directory calls below, or the error that
// stops them: a NUL inside the path would cut it short and name a different
// directory.
#define HZSTD_FS_DIRECTORY_PATH(name, path)                                                                    \
  if ((path).length > 0 && memchr((path).data, '\0', (size_t)(path).length)) {                                 \
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path, .message = HZSTD_STRING("invalid path", 12) }; \
  }                                                                                                            \
  HZSTD_SCRATCH_CSTR(name, path);                                                                              \
  if (!name) {                                                                                                 \
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) }; \
  }

// Creates the one directory `path` names; its parent must exist. Anything at
// the path already is already_exists. One system call, so of several programs
// creating it at once exactly one succeeds (a lock directory).
static hzstd_fs_error_t hzstd_fs_mkdir_exclusive_now(hzstd_str_t path)
{
  HZSTD_FS_DIRECTORY_PATH(nullTermPath, path);
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(nullTermPath, &pathError);
  if (!wide) {
    return pathError;
  }
  BOOL made = CreateDirectoryW(wide, NULL);
  DWORD err = GetLastError();
  free(wide);
  if (!made) {
    return hzstd_fs_windows_failure(err);
  }
#else
  if (mkdir(nullTermPath, 0777) != 0) {
    int err = errno;
    return (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
  }
#endif
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
}

// Removes the directory at `path` if it is empty: not_empty when it holds
// anything, not_a_directory when a file is there.
static hzstd_fs_error_t hzstd_fs_rmdir_now(hzstd_str_t path)
{
  HZSTD_FS_DIRECTORY_PATH(nullTermPath, path);
#if defined(HAZE_PLATFORM_WIN32)
  hzstd_fs_error_t pathError;
  wchar_t* wide = hzstd_win_path(nullTermPath, &pathError);
  if (!wide) {
    return pathError;
  }
  BOOL removed = RemoveDirectoryW(wide);
  DWORD err = GetLastError();
  free(wide);
  if (!removed) {
    hzstd_fs_error_t failure = hzstd_fs_windows_failure(err);
    if (err == ERROR_DIR_NOT_EMPTY) {
      failure.code = hzstd_fs_error_code_not_empty;
    }
    return failure;
  }
#else
  if (rmdir(nullTermPath) != 0) {
    int err = errno;
    hzstd_fs_error_code_t code = hzstd_fs_error_from_errno(err);
    // POSIX allows either for a directory that is not empty.
    if (err == ENOTEMPTY || err == EEXIST) {
      code = hzstd_fs_error_code_not_empty;
    }
    return (hzstd_fs_error_t) { .code = code, .message = hzstd_fs_errno_message(err) };
  }
#endif
  return (hzstd_fs_error_t) { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) };
}

#undef HZSTD_FS_DIRECTORY_PATH

// ── File locks ──────────────────────────────────────────────────────────────
//
// The lock is tied to an open file, never to a file on disk: flock() on Linux
// belongs to the open file description, LockFileEx on Windows to the handle,
// and the system closes both when the process ends, however it ends. That is
// why a crashed holder never leaves the lock behind, and why the lock file is
// never deleted: a holder that unlinked it would let the next one lock a new
// file of the same name while a third still waits on the old one.
//
// O_CLOEXEC (Linux) and a non-inheritable handle (Windows) keep the lock out
// of child processes: a child that inherited it would hold it on for as long
// as it runs.
#if defined(HAZE_PLATFORM_LINUX)
#include <sys/file.h>
#endif

// Takes the lock if it is free (error busy otherwise). Never waits.
static hzstd_file_lock_result_t hzstd_fs_lock_now(hzstd_str_t path)
{
  hzstd_file_lock_result_t result = { .handle = -1, .error = { .code = hzstd_fs_error_code_none, .message = HZSTD_STRING(NULL, 0) } };
  if (path.length == 0 || memchr(path.data, '\0', (size_t)path.length)) {
    result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_invalid_path, .message = HZSTD_STRING("invalid path", 12) };
    return result;
  }
  HZSTD_SCRATCH_CSTR(cpath, path);
  if (!cpath) {
    result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory, .message = HZSTD_STRING("out of memory", 13) };
    return result;
  }
  hzstd_fs_mkdir_now(hzstd_fs_parent_dir(cpath));

#if defined(HAZE_PLATFORM_LINUX)
  int fd = open(cpath, O_RDWR | O_CREAT | O_CLOEXEC, 0666);
  if (fd < 0) {
    int err = errno;
    result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
    return result;
  }
  int locked;
  do {
    locked = flock(fd, LOCK_EX | LOCK_NB);
  } while (locked != 0 && errno == EINTR);
  if (locked != 0) {
    int err = errno;
    close(fd);
    if (err == EWOULDBLOCK) {
      result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_busy, .message = HZSTD_STRING("locked elsewhere", 16) };
    } else {
      result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_io_error, .message = hzstd_fs_errno_message(err) };
    }
    return result;
  }
  result.handle = fd;
  return result;
#elif defined(HAZE_PLATFORM_WIN32)
  wchar_t* wide = hzstd_win_path(cpath, &result.error);
  if (!wide) {
    return result;
  }
  // NULL security attributes: the handle is not inherited.
  HANDLE handle = CreateFileW(wide, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD openErr = GetLastError();
  free(wide);
  if (handle == INVALID_HANDLE_VALUE) {
    result.error = hzstd_fs_windows_failure(openErr);
    return result;
  }
  OVERLAPPED overlapped = { 0 };
  DWORD flags = LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY;
  if (!LockFileEx(handle, flags, 0, 1, 0, &overlapped)) {
    DWORD err = GetLastError();
    CloseHandle(handle);
    if (err == ERROR_LOCK_VIOLATION || err == ERROR_IO_PENDING) {
      result.error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_busy, .message = HZSTD_STRING("locked elsewhere", 16) };
    } else {
      result.error = hzstd_fs_windows_failure(err);
    }
    return result;
  }
  result.handle = (int64_t)(intptr_t)handle;
  return result;
#endif
}

// Runs where it is called, not on the pool: closing a descriptor of a lock file
// waits for no disk, and unlocking is what cleanup paths do.
void hzstd_file_unlock(int64_t handle)
{
  if (handle < 0) {
    return;
  }
#if defined(HAZE_PLATFORM_LINUX)
  // Closing the descriptor drops the lock.
  close((int)handle);
#elif defined(HAZE_PLATFORM_WIN32)
  HANDLE h = (HANDLE)(intptr_t)handle;
  OVERLAPPED overlapped = { 0 };
  UnlockFileEx(h, 0, 1, 0, &overlapped);
  CloseHandle(h);
#endif
}

// ── The calls Haze makes ────────────────────────────────────────────────────
//
// Every call below runs its system calls as a job on libuv's thread pool while
// the calling task is suspended (hzstd_sched.c, "Blocking calls"), so the other
// tasks of the thread run meanwhile. One Haze call is one suspension point and,
// where its steps belong together, one job. The functions above are what runs
// on the pool: no Haze code, no GC or arena memory, no panic, errno read on the
// pool thread, errors returned as values.
//
// The functions of whole operations count their suspension point. Those of a
// FileReader, a FileWriter and a lock do not: their Haze callers have, once,
// however many jobs the call takes.

// The open file of a FileReader or FileWriter: GC memory, held by the Haze
// object and, while one of its jobs runs, by the job's record.
typedef struct {
  FILE* file; // NULL once closed
  bool busy;  // a job uses the file: nothing else may
} hzstd_fs_file_t;

// A job's arguments, its results, and what its record owns until the task takes
// it. A task killed while the job runs, or a panic between the job and the
// finish, leaves all of it to hzstd_fs_job_free.
typedef struct {
  hzstd_str_t path;   // in `tail`
  hzstd_str_t second; // copy and move: the destination, in `tail`
  const void* data;   // writes: the bytes, in `tail` or referenced
  hzstd_int_t length; // writes: the bytes' length; reads: the bytes read so far
  hzstd_fs_copy_options_t options;
  bool private_file;

  // Reads: at most `limit` bytes in all (-1: no limit), `capacity` of them fit
  // `dest`, the file held `size` when it was opened.
  hzstd_int_t limit;
  hzstd_int_t capacity;
  hzstd_int_t size;
  char* dest; // GC memory the task allocated
  bool to_end;
  bool ended;

  hzstd_fs_error_t error;
  bool exists;
  hzstd_file_stat_t stat;

  // Owned. The task clears what it takes.
  hzstd_fs_file_t* handle; // the FileReader or FileWriter whose file the job uses
  FILE* file;              // opened, not yet in a handle
  int64_t lock;            // a lock taken, not yet handed out; -1: none
  char* owned;             // malloc'd: a read's first bytes, a resolved path
  hzstd_fs_listing_t listing;

  char tail[];
} hzstd_fs_job_t;

// Writes of at most this many bytes are copied into the job.
#define HZSTD_FS_COPIED_DATA 4096
// A file of at most this size is read by the job that opens it.
#define HZSTD_FS_FIRST_READ 65536

// Its closes run on the task's thread, not on the pool: only for a killed task
// or a recovered panic.
static void hzstd_fs_job_free(void* arg)
{
  hzstd_fs_job_t* job = arg;
  if (job->handle != NULL) {
    // The task never got the result of the job on its file: the file is in a
    // state nothing knows, and is closed. The reader or writer then answers as
    // a closed one does.
    if (job->handle->file != NULL) {
      fclose(job->handle->file);
      job->handle->file = NULL;
    }
    job->handle->busy = false;
  }
  if (job->file != NULL) {
    fclose(job->file);
  }
  if (job->lock >= 0) {
    hzstd_file_unlock(job->lock);
  }
  free(job->owned);
  free(job->listing.data);
}

// A new record holding copies of the paths, with `extra` bytes behind them.
static hzstd_fs_job_t* hzstd_fs_job_new(hzstd_context_t* ctx, hzstd_str_t path, hzstd_str_t second, size_t extra)
{
  size_t first = (size_t)path.length;
  size_t other = (size_t)second.length;
  hzstd_fs_job_t* job = hzstd_blocking_new(ctx, sizeof(hzstd_fs_job_t) + first + other + extra, hzstd_fs_job_free);
  job->lock = -1;
  job->limit = -1;
  if (first > 0) {
    memcpy(job->tail, path.data, first);
  }
  if (other > 0) {
    memcpy(job->tail + first, second.data, other);
  }
  job->path = (hzstd_str_t) { .data = job->tail, .length = path.length };
  job->second = (hzstd_str_t) { .data = job->tail + first, .length = second.length };
  return job;
}

static hzstd_fs_job_t* hzstd_fs_path_job(hzstd_context_t* ctx, hzstd_str_t path)
{
  return hzstd_fs_job_new(ctx, path, HZSTD_STRING(NULL, 0), 0);
}

// Whether a job that writes `data` needs a copy of it: a small one is cheaper
// copied, and one on the task's stack has to be, since a killed task's stack is
// reused while the job may still read. Everything else is GC or static memory,
// which stays while the record points at it.
static bool hzstd_fs_copies(hzstd_context_t* ctx, const void* data, hzstd_int_t length)
{
  return data != NULL && length > 0 && (length <= HZSTD_FS_COPIED_DATA || hzstd_task_stack_holds(ctx, data));
}

// The record of a job that writes `length` bytes at `data` to `path`.
static hzstd_fs_job_t* hzstd_fs_write_job(hzstd_context_t* ctx, hzstd_str_t path, const void* data, hzstd_int_t length)
{
  bool copied = hzstd_fs_copies(ctx, data, length);
  hzstd_fs_job_t* job = hzstd_fs_job_new(ctx, path, HZSTD_STRING(NULL, 0), copied ? (size_t)length : 0);
  job->data = data;
  job->length = length;
  if (copied) {
    char* copy = job->tail + path.length;
    memcpy(copy, data, (size_t)length);
    job->data = copy;
  }
  return job;
}

// Runs a job whose only result is its error, and gives the record back.
static hzstd_fs_error_t hzstd_fs_job_error(hzstd_context_t* ctx, hzstd_fs_job_t* job, hzstd_blocking_fn_t fn)
{
  hzstd_blocking_run(ctx, job, fn);
  hzstd_fs_error_t error = job->error;
  hzstd_blocking_finish(ctx, job);
  return error;
}

// ── Whole files and paths ──

static void hzstd_fs_write_file_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_write_now(job->path, job->data, job->length);
}

hzstd_fs_error_t hzstd_write_file(hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_write_job(ctx, path, data, length), hzstd_fs_write_file_job);
}

static void hzstd_fs_create_file_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_create_now(job->path, job->data, job->length);
}

hzstd_fs_error_t hzstd_create_file(hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_write_job(ctx, path, data, length), hzstd_fs_create_file_job);
}

static void hzstd_fs_replace_file_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_replace_now(job->path, job->data, job->length, job->private_file);
}

hzstd_fs_error_t hzstd_replace_file(
    hzstd_context_t* ctx, hzstd_str_t path, void* data, hzstd_int_t length, hzstd_bool_t privateFile)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_write_job(ctx, path, data, length);
  job->private_file = privateFile;
  return hzstd_fs_job_error(ctx, job, hzstd_fs_replace_file_job);
}

static void hzstd_fs_remove_file_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_remove_file_now(job->path);
}

hzstd_fs_error_t hzstd_remove_file(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_remove_file_job);
}

static void hzstd_fs_trash_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_trash_now(job->path);
}

hzstd_fs_error_t hzstd_move_to_trash(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_trash_job);
}

static void hzstd_fs_mkdir_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_mkdir_now(job->path);
}

hzstd_fs_error_t hzstd_mkdir_recursive(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_mkdir_job);
}

static void hzstd_fs_mkdir_private_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_mkdir_private_now(job->path);
}

hzstd_fs_error_t hzstd_create_private_directory(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_mkdir_private_job);
}

static void hzstd_fs_mkdir_exclusive_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_mkdir_exclusive_now(job->path);
}

hzstd_fs_error_t hzstd_create_directory_exclusive(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_mkdir_exclusive_job);
}

static void hzstd_fs_rmdir_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_rmdir_now(job->path);
}

hzstd_fs_error_t hzstd_remove_empty_directory(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  return hzstd_fs_job_error(ctx, hzstd_fs_path_job(ctx, path), hzstd_fs_rmdir_job);
}

static hzstd_fs_job_t* hzstd_fs_copy_job(
    hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_job_new(ctx, src, dst, 0);
  job->options = options;
  return job;
}

static void hzstd_fs_copy_any_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_copy_now(job->path, job->second, job->options);
}

hzstd_fs_error_t hzstd_fs_copy(
    hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  return hzstd_fs_job_error(ctx, hzstd_fs_copy_job(ctx, src, dst, options), hzstd_fs_copy_any_job);
}

static void hzstd_fs_copy_one_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_copy_file_now(job->path, job->second, job->options);
}

hzstd_fs_error_t hzstd_fs_copy_file(
    hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  return hzstd_fs_job_error(ctx, hzstd_fs_copy_job(ctx, src, dst, options), hzstd_fs_copy_one_job);
}

static void hzstd_fs_copy_folder_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_copy_dir_now(job->path, job->second, job->options);
}

hzstd_fs_error_t hzstd_fs_copy_dir(
    hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  return hzstd_fs_job_error(ctx, hzstd_fs_copy_job(ctx, src, dst, options), hzstd_fs_copy_folder_job);
}

static void hzstd_fs_move_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_move_now(job->path, job->second, job->options);
}

hzstd_fs_error_t hzstd_fs_move(
    hzstd_context_t* ctx, hzstd_str_t src, hzstd_str_t dst, hzstd_fs_copy_options_t options)
{
  return hzstd_fs_job_error(ctx, hzstd_fs_copy_job(ctx, src, dst, options), hzstd_fs_move_job);
}

static void hzstd_fs_exists_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  hzstd_fs_exists_result_t result = hzstd_fs_exists_now(job->path);
  job->exists = result.exists;
  job->error = result.error;
}

hzstd_fs_exists_result_t hzstd_fs_exists(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_exists_job);
  hzstd_fs_exists_result_t result = { .exists = job->exists, .error = job->error };
  hzstd_blocking_finish(ctx, job);
  return result;
}

static void hzstd_fs_real_path_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_real_path_now(job->path, &job->owned);
}

hzstd_fs_path_result_t hzstd_fs_real_path(hzstd_context_t* ctx, hzstd_allocator_t allocator, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_real_path_job);
  hzstd_fs_path_result_t result = { .path = HZSTD_STRING(NULL, 0), .error = job->error };
  if (result.error.code == hzstd_fs_error_code_none) {
    result = hzstd_fs_path_result(allocator, job->owned, strlen(job->owned));
  }
  hzstd_blocking_finish(ctx, job);
  return result;
}

static void hzstd_fs_stat_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->stat = hzstd_fs_stat_now(job->path);
}

hzstd_file_stat_t hzstd_file_stat(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_stat_job);
  hzstd_file_stat_t result = job->stat;
  hzstd_blocking_finish(ctx, job);
  return result;
}

// Reads into `dest` until `capacity` bytes are there or a read finds nothing
// more. Closes the file once nothing more is to be read from it.
static void hzstd_fs_read_fill(hzstd_fs_job_t* job, char* dest, hzstd_int_t capacity)
{
  while (job->length < capacity) {
    size_t room = (size_t)(capacity - job->length);
    size_t got = fread(dest + job->length, 1, room, job->file);
    int err = errno;
    job->length += (hzstd_int_t)got;
    if (got < room && ferror(job->file)) {
      job->error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
      break;
    }
    if (got == 0) {
      job->ended = true;
      break;
    }
  }
  if (job->ended || job->error.code != hzstd_fs_error_code_none || (job->limit >= 0 && job->length >= job->limit)) {
    fclose(job->file);
    job->file = NULL;
  }
}

static void hzstd_fs_read_open_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_open_read_now(job->path, &job->file, &job->size);
  if (job->error.code != hzstd_fs_error_code_none) {
    return;
  }
  if (job->limit >= 0 && job->limit < job->size) {
    job->size = job->limit;
  }
  if (job->size > HZSTD_FS_FIRST_READ) {
    return; // the next job reads it into the buffer the task makes for it
  }
  hzstd_int_t capacity
      = job->limit >= 0 && job->limit < HZSTD_FS_FIRST_READ ? job->limit : HZSTD_FS_FIRST_READ;
  job->owned = malloc(capacity > 0 ? (size_t)capacity : 1);
  if (job->owned == NULL) {
    job->error = (hzstd_fs_error_t) { .code = hzstd_fs_error_code_out_of_memory,
                                      .message = HZSTD_STRING("out of memory", 13) };
    return;
  }
  hzstd_fs_read_fill(job, job->owned, capacity);
}

static void hzstd_fs_read_more_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  hzstd_fs_read_fill(job, job->dest, job->capacity);
}

// The file's bytes, read until a read finds nothing more (a file that grows or
// shrinks meanwhile is read as it ends up), at most `limit` of them (-1: all),
// in unscanned GC memory. A small file takes one job; a bigger one is read by a
// second straight into the buffer it is returned in.
hzstd_fs_bytes_t hzstd_fs_read_file(hzstd_context_t* ctx, hzstd_str_t path, hzstd_int_t limit)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  job->limit = limit;
  hzstd_blocking_run(ctx, job, hzstd_fs_read_open_job);

  if (job->error.code == hzstd_fs_error_code_none && job->file != NULL) {
    // One byte more than the file had, so that the read that finds the end
    // needs no room of its own.
    hzstd_int_t capacity = job->length == 0 ? job->size + 1 : job->length * 2;
    while (job->file != NULL) {
      if (limit >= 0 && capacity > limit) {
        capacity = limit;
      }
      char* dest = hzstd_allocate_unscanned(hzstd_make_heap_allocator(), (size_t)capacity, "ByteBuffer");
      if (job->length > 0) {
        memcpy(dest, job->dest != NULL ? job->dest : job->owned, (size_t)job->length);
      }
      free(job->owned);
      job->owned = NULL;
      job->dest = dest;
      job->capacity = capacity;
      hzstd_blocking_run(ctx, job, hzstd_fs_read_more_job);
      capacity *= 2;
    }
  }

  hzstd_fs_bytes_t result = { .data = NULL, .length = 0, .error = job->error };
  if (result.error.code == hzstd_fs_error_code_none && job->length > 0) {
    result.length = job->length;
    result.data = job->dest;
    if (result.data == NULL) {
      result.data
          = hzstd_allocate_unscanned(hzstd_make_heap_allocator(), (size_t)job->length, "ByteBuffer");
      memcpy(result.data, job->owned, (size_t)job->length);
    }
  }
  hzstd_blocking_finish(ctx, job);
  return result;
}

// ── FileReader and FileWriter ──

// Panics when a call of the file's reader or writer is suspended: its job uses
// the file, and the reader's or writer's buffer. Else whether the file is open:
// one that is not while its reader or writer thinks so was closed because the
// task of one of its calls was killed.
bool hzstd_file_check(void* handle, hzstd_bool_t writer)
{
  hzstd_fs_file_t* file = handle;
  if (file->busy) {
    hzstd_panic_fmt_n(1, "A fs.%s was used while one of its calls is suspended: one task at a time may use it",
                      writer ? "FileWriter" : "FileReader");
  }
  return file->file != NULL;
}

// The job's file, opened, into a new handle. Gives the record back.
static hzstd_fs_open_result_t hzstd_fs_open_finish(hzstd_context_t* ctx, hzstd_fs_job_t* job)
{
  hzstd_fs_open_result_t result = { .handle = NULL, .size = job->size, .error = job->error };
  if (result.error.code == hzstd_fs_error_code_none) {
    hzstd_fs_file_t* handle = hzstd_heap_allocate(sizeof(hzstd_fs_file_t), "hzstd_fs_file_t");
    handle->file = job->file;
    job->file = NULL;
    result.handle = handle;
  }
  hzstd_blocking_finish(ctx, job);
  return result;
}

static void hzstd_fs_open_read_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_open_read_now(job->path, &job->file, &job->size);
}

hzstd_fs_open_result_t hzstd_file_open_read(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_open_read_job);
  return hzstd_fs_open_finish(ctx, job);
}

static void hzstd_fs_open_write_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_open_write_now(job->path, &job->file);
}

hzstd_fs_open_result_t hzstd_file_open_write(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_open_write_job);
  return hzstd_fs_open_finish(ctx, job);
}

// Marks the handle busy and hands it to the job.
static void hzstd_fs_job_take_file(hzstd_fs_job_t* job, hzstd_fs_file_t* handle)
{
  handle->busy = true;
  job->handle = handle;
}

// The task has the job's result: the handle is free again.
static void hzstd_fs_job_release_file(hzstd_fs_job_t* job)
{
  job->handle->busy = false;
  job->handle = NULL;
}

static void hzstd_fs_read_step_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  FILE* f = job->handle->file;
  while (job->length < job->capacity) {
    size_t room = (size_t)(job->capacity - job->length);
    size_t got = fread(job->dest + job->length, 1, room, f);
    int err = errno;
    job->length += (hzstd_int_t)got;
    if (got < room && ferror(f)) {
      job->error = (hzstd_fs_error_t) { .code = hzstd_fs_error_from_errno(err), .message = hzstd_fs_errno_message(err) };
      return;
    }
    job->ended = got == 0;
    if (got == 0 || !job->to_end) {
      return;
    }
  }
}

// Reads into the `want` bytes at `dest`: one read, or with `toEnd` reads until
// they are full or a read finds the end.
hzstd_fs_read_step_t
hzstd_file_read(hzstd_context_t* ctx, void* handle, void* dest, hzstd_int_t want, hzstd_bool_t toEnd)
{
  hzstd_fs_file_t* file = handle;
  hzstd_assert(file->file != NULL);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, HZSTD_STRING(NULL, 0));
  hzstd_fs_job_take_file(job, file);
  job->dest = dest; // the reader's buffer: GC memory, which the record keeps
  job->capacity = want;
  job->to_end = toEnd;
  hzstd_blocking_run(ctx, job, hzstd_fs_read_step_job);
  hzstd_fs_read_step_t result = { .got = job->length, .ended = job->ended, .error = job->error };
  hzstd_fs_job_release_file(job);
  hzstd_blocking_finish(ctx, job);
  return result;
}

static void hzstd_fs_append_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_append_now(job->handle->file, job->data, job->length);
}

hzstd_fs_error_t hzstd_file_append(hzstd_context_t* ctx, void* handle, void* data, hzstd_int_t length)
{
  hzstd_fs_file_t* file = handle;
  hzstd_assert(file->file != NULL);
  hzstd_fs_job_t* job = hzstd_fs_write_job(ctx, HZSTD_STRING(NULL, 0), data, length);
  hzstd_fs_job_take_file(job, file);
  hzstd_blocking_run(ctx, job, hzstd_fs_append_job);
  hzstd_fs_error_t error = job->error;
  hzstd_fs_job_release_file(job);
  hzstd_blocking_finish(ctx, job);
  return error;
}

// Appends what is left and closes; the first failure of the two is reported.
static void hzstd_fs_close_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  job->error = hzstd_fs_append_now(job->file, job->data, job->length);
  hzstd_fs_error_t closed = hzstd_fs_close_now(job->file);
  job->file = NULL;
  if (job->error.code == hzstd_fs_error_code_none) {
    job->error = closed;
  }
}

// Writes the `length` bytes at `data` (what a writer still buffered; none for a
// reader) and closes the file. The handle is closed from the call on.
hzstd_fs_error_t hzstd_file_close(hzstd_context_t* ctx, void* handle, void* data, hzstd_int_t length)
{
  hzstd_fs_file_t* file = handle;
  hzstd_assert(file->file != NULL);
  hzstd_fs_job_t* job = hzstd_fs_write_job(ctx, HZSTD_STRING(NULL, 0), data, length);
  hzstd_fs_job_take_file(job, file);
  job->file = file->file; // the job's from now on
  file->file = NULL;
  hzstd_blocking_run(ctx, job, hzstd_fs_close_job);
  hzstd_fs_error_t error = job->error;
  hzstd_fs_job_release_file(job);
  hzstd_blocking_finish(ctx, job);
  return error;
}

// ── Listing a directory ──

static void hzstd_fs_list_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  hzstd_open_dir_result_t opened = hzstd_fs_open_dir_now(job->path);
  job->error.code = opened.error;
  if (opened.error != hzstd_fs_error_code_none) {
    return;
  }
  if (!hzstd_fs_dir_collect(opened.handle, &job->listing)) {
    job->error.code = hzstd_fs_error_code_out_of_memory;
  }
  hzstd_fs_close_dir_now(opened.handle);
}

// Reads the whole directory in one job. The handle is the job's record, read
// with hzstd_read_next_dir_entry and given back with hzstd_close_dir, with no
// Haze code but the caller's loop in between.
hzstd_open_dir_result_t hzstd_open_dir(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_suspension_point(ctx);
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_list_job);
  if (job->error.code != hzstd_fs_error_code_none) {
    hzstd_fs_error_code_t error = job->error.code;
    hzstd_blocking_finish(ctx, job);
    return (hzstd_open_dir_result_t) { .handle = NULL, .error = error };
  }
  return (hzstd_open_dir_result_t) { .handle = job, .error = hzstd_fs_error_code_none };
}

// The next entry of the listing, its name copied into `allocator`; not valid
// after the last.
hzstd_dir_entry_t hzstd_read_next_dir_entry(void* handle, hzstd_allocator_t allocator)
{
  hzstd_fs_listing_t* listing = &((hzstd_fs_job_t*)handle)->listing;
  if (listing->cursor >= listing->length) {
    return (hzstd_dir_entry_t) { .valid = false };
  }
  const unsigned char* at = listing->data + listing->cursor;
  unsigned char flags = *at++;
  uint32_t length;
  memcpy(&length, at, sizeof(length));
  at += sizeof(length);
  listing->cursor += 1 + sizeof(length) + length;

  hzstd_dir_entry_t entry = {
    .valid = true,
    .is_dir = (flags & HZSTD_FS_ENTRY_DIRECTORY) != 0,
    .name_is_text = (flags & HZSTD_FS_ENTRY_TEXT) != 0,
    .name = HZSTD_STRING(NULL, 0),
  };
  if (entry.name_is_text) {
    char* name = hzstd_allocate_unscanned(allocator, length, NULL);
    memcpy(name, at, length);
    entry.name = HZSTD_STRING(name, length);
  }
  return entry;
}

void hzstd_close_dir(hzstd_context_t* ctx, void* handle)
{
  hzstd_blocking_finish(ctx, handle);
}

// ── Locks ──

static void hzstd_fs_lock_job(void* arg)
{
  hzstd_fs_job_t* job = arg;
  hzstd_file_lock_result_t result = hzstd_fs_lock_now(job->path);
  job->lock = result.handle;
  job->error = result.error;
}

// Takes the lock on the file at `path` if it is free (busy otherwise); never
// waits, on the pool or elsewhere.
hzstd_file_lock_result_t hzstd_file_lock(hzstd_context_t* ctx, hzstd_str_t path)
{
  hzstd_fs_job_t* job = hzstd_fs_path_job(ctx, path);
  hzstd_blocking_run(ctx, job, hzstd_fs_lock_job);
  hzstd_file_lock_result_t result = { .handle = job->lock, .error = job->error };
  job->lock = -1;
  hzstd_blocking_finish(ctx, job);
  return result;
}
