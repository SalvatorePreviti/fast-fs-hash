/** path-resolve.h — a path made absolute and canonical in a caller's buffer, its parent, its root and its kind. */

#ifndef _FAST_FS_HASH_PATH_RESOLVE_H
#define _FAST_FS_HASH_PATH_RESOLVE_H

#include "core/includes.h"

#include <string>
#include <utility>

#ifdef __APPLE__
#  include <sys/attr.h>
#  include <sys/vnode.h>
#endif

namespace fast_fs_hash {

  namespace path_resolve {

    // Forward declarations (used by resolve_tolerant before their definitions).
    inline size_t trim_to_parent(char * buf, size_t len) noexcept;
    inline int stat_kind(const char * path) noexcept;

#ifdef _WIN32
    /** UTF-8 `utf8` as UTF-16 in `w` (FSH_MAX_PATH units): the paths are UTF-8, which the ANSI calls misread. */
    inline bool win_wide(const char * utf8, wchar_t * w) noexcept {
      return ::MultiByteToWideChar(CP_UTF8, 0, utf8, -1, w, static_cast<int>(FSH_MAX_PATH)) > 0;
    }

    /** win_wide for a file call: from FSH_WIN_LONG_FROM units on, fsh_win_long_path's form, in place. */
    inline bool win_file_wide(const char * utf8, wchar_t * w) noexcept {
      const int n = ::MultiByteToWideChar(CP_UTF8, 0, utf8, -1, w, static_cast<int>(FSH_MAX_PATH));
      if (n <= 0) {
        return false;
      }
      if (static_cast<DWORD>(n - 1) >= FSH_WIN_LONG_FROM) [[unlikely]] {
        wchar_t full[FSH_MAX_PATH];
        const DWORD len = fsh_win_long_path(w, full, static_cast<DWORD>(FSH_MAX_PATH), FSH_WIN_LONG_FROM);
        if (len != 0) {
          wmemcpy(w, full, len + 1);
        }
      }
      return true;
    }

    /**
     * `w`'s attributes as POSIX stat reads them, through a link to its target: GetFileAttributesExW reads a reparse
     * point itself, so only one is opened (following it) and read by handle. False with GetLastError set when `w`
     * or its target is missing (a dangling link: ERROR_FILE_NOT_FOUND or ERROR_PATH_NOT_FOUND).
     */
    inline bool win_stat_followed(const wchar_t * w, WIN32_FILE_ATTRIBUTE_DATA & d) noexcept {
      if (!::GetFileAttributesExW(w, GetFileExInfoStandard, &d)) {
        return false;
      }
      if ((d.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) [[likely]] {
        return true;
      }
      const HANDLE h = ::CreateFileW(
        w,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
        nullptr
      );
      if (h == INVALID_HANDLE_VALUE) {
        return false;
      }
      BY_HANDLE_FILE_INFORMATION info;
      const bool ok = ::GetFileInformationByHandle(h, &info) != 0;
      const DWORD err = ok ? 0 : ::GetLastError();
      ::CloseHandle(h);
      if (!ok) {
        ::SetLastError(err);
        return false;
      }
      d.dwFileAttributes = info.dwFileAttributes;
      d.ftCreationTime = info.ftCreationTime;
      d.ftLastAccessTime = info.ftLastAccessTime;
      d.ftLastWriteTime = info.ftLastWriteTime;
      d.nFileSizeHigh = info.nFileSizeHigh;
      d.nFileSizeLow = info.nFileSizeLow;
      return true;
    }

    /** `w[0, wlen)` as UTF-8 in `out` (FSH_MAX_PATH bytes), NUL-ended: its length, 0 when it does not fit. */
    inline size_t win_narrow(const wchar_t * w, DWORD wlen, char * out) noexcept {
      const int n = ::WideCharToMultiByte(
        CP_UTF8, 0, w, static_cast<int>(wlen), out, static_cast<int>(FSH_MAX_PATH - 1), nullptr, nullptr
      );
      if (n <= 0) {
        return 0;
      }
      out[n] = '\0';
      return static_cast<size_t>(n);
    }
#endif

    /** True when `input` names one folder whatever the working directory: `/…`; on Win32 `X:\`, `X:/` or `\\…`. */
    inline bool is_absolute_input(const char * input) noexcept {
#ifdef _WIN32
      const char c0 = input[0];
      if ((c0 == '\\' || c0 == '/') && (input[1] == '\\' || input[1] == '/')) {
        return true;
      }
      return ((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z')) && input[1] == ':' &&
        (input[2] == '\\' || input[2] == '/');
#else
      return input[0] == '/';
#endif
    }

    /** Make a path absolute without requiring existence. Writes into `out`
     *  (≥ FSH_MAX_PATH bytes) and returns its length, or 0 on failure. */
    inline size_t make_absolute(const char * input, char * out) noexcept {
#ifdef _WIN32
      wchar_t w[FSH_MAX_PATH];
      wchar_t full[FSH_MAX_PATH];
      if (!win_wide(input, w)) {
        return 0;
      }
      const DWORD n = ::GetFullPathNameW(w, static_cast<DWORD>(FSH_MAX_PATH), full, nullptr);
      return (n == 0 || n >= FSH_MAX_PATH) ? 0 : win_narrow(full, n, out);
#else
      if (input[0] == '/') {
        const size_t n = strnlen(input, FSH_MAX_PATH - 1);
        if (n == 0 || n >= FSH_MAX_PATH - 1) {
          return 0;
        }
        memcpy(out, input, n);
        out[n] = '\0';
        return n;
      }
      // Relative — prepend CWD.
      if (getcwd(out, FSH_MAX_PATH) == nullptr) {
        return 0;
      }
      size_t cwd_len = strlen(out);
      if (cwd_len == 0 || cwd_len >= FSH_MAX_PATH - 2) {
        return 0;
      }
      const size_t in_len = strnlen(input, FSH_MAX_PATH - 1);
      if (cwd_len + 1 + in_len >= FSH_MAX_PATH) {
        return 0;
      }
      if (out[cwd_len - 1] != '/') {
        out[cwd_len++] = '/';
      }
      memcpy(out + cwd_len, input, in_len);
      out[cwd_len + in_len] = '\0';
      return cwd_len + in_len;
#endif
    }

    /** A relative `path` made absolute against the working directory now, for a walk that runs later on another
     *  thread; an absolute or empty one as given. */
    inline std::string absolute_arg(std::string path) {
      if (path.empty() || is_absolute_input(path.c_str())) {
        return path;
      }
      char buf[FSH_MAX_PATH];
      const size_t n = make_absolute(path.c_str(), buf);
      return n == 0 ? path : std::string(buf, n);
    }

#ifdef __APPLE__
    /** macOS canonicalizer: one `getattrlist` instead of `realpath`, which
     *  lstat()s every path component (~19µs at depth 12 vs ~3µs here) and then
     *  needs a separate stat for the type. Returns 0 when the path is missing
     *  or the volume does not report `ATTR_CMN_FULLPATH`; callers fall back. */
    inline size_t canonicalize_getattrlist(const char * input, char * out, bool & is_dir) noexcept {
      struct attrlist attrs;
      memset(&attrs, 0, sizeof(attrs));
      attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
      attrs.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;

      // Field order matches the attribute bit order; RETURNED_ATTRS is always first.
      struct __attribute__((aligned(4), packed)) AttrBuf {
        uint32_t length;
        attribute_set_t returned;
        fsobj_type_t objtype;
        attrreference_t path_ref;
        char path[FSH_MAX_PATH];
      } attrBuf;

      if (
        ::getattrlist(input, &attrs, &attrBuf, sizeof(attrBuf), FSOPT_REPORT_FULLSIZE) != 0 ||
        attrBuf.length > sizeof(attrBuf)
      ) {
        return 0;
      }
      constexpr attrgroup_t WANTED = ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;
      if ((attrBuf.returned.commonattr & WANTED) != WANTED || attrBuf.path_ref.attr_length < 2) {
        return 0;
      }
      const size_t n = attrBuf.path_ref.attr_length - 1;  // attr_length counts the NUL
      if (n >= FSH_MAX_PATH) {
        return 0;
      }
      memcpy(out, reinterpret_cast<const char *>(&attrBuf.path_ref) + attrBuf.path_ref.attr_dataoffset, n);
      out[n] = '\0';
      is_dir = attrBuf.objtype == VDIR;
      return n;
    }
#endif

#if defined(__linux__) && defined(O_PATH)
    /** Separator count from which {@link canonicalize_proc_self_fd} replaces
     *  realpath. glibc realpath lstat()s every component, so its cost grows with
     *  depth (1.9µs at 5 separators, 6.1µs at 15); the /proc route is flat
     *  (~1.4-2.0µs). Measured crossover on aarch64/glibc 2.36 is 4 separators —
     *  at 3 realpath still wins (0.91× tmpfs, 0.93× ext4), at 5 the /proc route
     *  leads 1.30×/1.36× and reaches 3.1×/3.7× by 15. Set one past the crossover
     *  so only clear wins take it. A relative path counts as shallow and
     *  conservatively keeps realpath. */
    static constexpr size_t PROC_CANONICALIZE_MIN_DEPTH = 5;

    /** Linux canonicalizer for deep paths: the kernel resolves the path once
     *  (O_PATH looks up without opening, so a FIFO or device cannot block or
     *  have side effects), then /proc reports its canonical form. Returns 0 when
     *  /proc is unavailable, the kernel predates fstat-on-O_PATH, or the answer
     *  is unusable — callers fall back to realpath. */
    inline size_t canonicalize_proc_self_fd(const char * input, char * out, bool & is_dir) noexcept {
      const int fd = ::open(input, O_PATH | O_CLOEXEC);
      if (fd < 0) {
        return 0;
      }
      char link[sizeof("/proc/self/fd/") + 20];
      memcpy(link, "/proc/self/fd/", 14);
      char digits[20];
      size_t digitCount = 0;
      for (int rest = fd; digitCount == 0 || (rest != 0); rest /= 10) {
        digits[digitCount++] = static_cast<char>('0' + (rest % 10));
      }
      for (size_t i = 0; i < digitCount; ++i) {
        link[14 + i] = digits[digitCount - 1 - i];
      }
      link[14 + digitCount] = '\0';

      const ssize_t n = ::readlink(link, out, FSH_MAX_PATH - 1);
      struct stat st;
      const bool typed = ::fstat(fd, &st) == 0;
      ::close(fd);

      // readlink silently truncates, and only an absolute answer is canonical.
      if (n <= 0 || static_cast<size_t>(n) >= FSH_MAX_PATH - 1 || !typed || out[0] != '/') {
        return 0;
      }
      // Unlinked mid-call: /proc appends a suffix that is not a path.
      constexpr size_t DELETED_LEN = sizeof(" (deleted)") - 1;
      if (std::cmp_greater_equal(n, DELETED_LEN) && memcmp(out + n - DELETED_LEN, " (deleted)", DELETED_LEN) == 0) {
        return 0;
      }
      out[n] = '\0';
      is_dir = S_ISDIR(st.st_mode);
      return static_cast<size_t>(n);
    }
#endif

    /** Canonicalize a path that must already exist. Returns 0 when it doesn't
     *  (or its canonical form cannot be read), leaving `out` unspecified —
     *  the strict half of resolve_tolerant, split out so the boundary cache can
     *  refuse to memoize a resolution that only held because a path was missing. */
    inline size_t canonicalize_existing(const char * input, char * out, bool & is_dir) noexcept {
#ifdef _WIN32
      // The final path of what the path opens, links and junctions followed, as libuv's realpath (Node's
      // fs.realpathSync.native): on-disk case, short names expanded.
      wchar_t w[FSH_MAX_PATH];
      if (!win_file_wide(input, w)) {
        return 0;
      }
      const HANDLE h = ::CreateFileW(
        w,
        0,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
        nullptr
      );
      if (h == INVALID_HANDLE_VALUE) {
        return 0;
      }
      BY_HANDLE_FILE_INFORMATION info;
      const bool typed = ::GetFileInformationByHandle(h, &info) != 0;
      DWORD n = ::GetFinalPathNameByHandleW(h, w, static_cast<DWORD>(FSH_MAX_PATH), FILE_NAME_NORMALIZED);
      ::CloseHandle(h);
      if (!typed || n == 0 || n >= FSH_MAX_PATH) {
        return 0;
      }
      const wchar_t * p = w;
      if (n >= 8 && wcsncmp(w, L"\\\\?\\UNC\\", 8) == 0) {
        w[6] = L'\\';  // \\?\UNC\server\share → \\server\share
        p = w + 6;
        n -= 6;
      } else if (n >= 4 && wcsncmp(w, L"\\\\?\\", 4) == 0) {
        p = w + 4;
        n -= 4;
      }
      size_t len = win_narrow(p, n, out);
      if (len == 0) {
        return 0;
      }
      if (len > 3 && out[len - 1] == '\\') {
        out[--len] = '\0';  // a share's root ends in `\`: `\\server\share` is the root is_fs_root stops at
      }
      is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
      return len;
#else
#  ifdef __APPLE__
      if (const size_t n = canonicalize_getattrlist(input, out, is_dir)) {
        return n;
      }
#  endif
#  if defined(__linux__) && defined(O_PATH)
      size_t depth = 0;
      for (const char * cursor = input; *cursor != '\0'; ++cursor) {
        depth += static_cast<size_t>(*cursor == '/');
      }
      if (depth >= PROC_CANONICALIZE_MIN_DEPTH) {
        if (const size_t n = canonicalize_proc_self_fd(input, out, is_dir)) {
          return n;
        }
      }
#  endif
      char tmp[FSH_MAX_PATH];
      if (realpath(input, tmp) == nullptr) {
        return 0;
      }
      const size_t n = strnlen(tmp, FSH_MAX_PATH - 1);
      memcpy(out, tmp, n);
      out[n] = '\0';
      struct stat st;
      if (::stat(out, &st) == 0) {
        is_dir = S_ISDIR(st.st_mode);
      }
      return n;
#endif
    }

    /** Resolve a path to an absolute, canonical form. Tolerant: if the path
     *  does not exist, falls back to its longest existing ancestor, canonicalized
     *  too. Returns 0 only if no absolute form can be
     *  produced at all (e.g. input is empty or CWD is unreachable).
     *
     *  Sets `is_dir` true if the final resolved path is a directory, false
     *  if it's a regular file, and leaves it as true (default) when the path
     *  doesn't exist. Caller walks from the parent only when `is_dir == false`. */
    inline size_t resolve_tolerant(const char * input, char * out, bool & is_dir) noexcept {
      is_dir = true;  // default: treat unknown as directory (walk from it)

      // Try the clean fast path first.
      if (const size_t n = canonicalize_existing(input, out, is_dir)) {
        return n;
      }
      is_dir = true;  // a failed canonicalize may have clobbered it

      size_t len = make_absolute(input, out);
      if (len == 0) {
        return 0;
      }

      // Classify what we have.
      const int k = stat_kind(out);
      if (k == 2) {
        is_dir = true;
        return len;
      }
      if (k == 1) {
        is_dir = false;
        return len;
      }

      // Missing — trim to the longest existing ancestor, canonicalized (the kernel resolves `..` and symlinks through
      // it as for the whole path), and walk from it as a directory.
      while (len > 0) {
        const size_t parent = trim_to_parent(out, len);
        if (parent == 0 || parent == len) {
          break;
        }
        len = parent;
        char canonical[FSH_MAX_PATH];
        bool dir = false;
        // each argument is the count its parameter names
        // NOLINTNEXTLINE(readability-suspicious-call-argument)
        const size_t n = canonicalize_existing(out, canonical, dir);
        if (n != 0 && dir) {
          memcpy(out, canonical, n + 1);
          is_dir = true;
          return n;
        }
      }
      // Couldn't even find an existing ancestor — return the absolute form we had.
      // The walk loop's probes will all fail gracefully (stat_kind == 0).
      return make_absolute(input, out);
    }

    /** True when the current platform's filesystem is case-insensitive by
     *  default. Windows (NTFS), macOS (APFS/HFS+) → insensitive. Linux, BSDs →
     *  sensitive. Note: individual filesystems can override the default (case-
     *  sensitive APFS volumes, ciopfs on Linux, etc.) — this is a best-effort
     *  rule that matches what Git and other tools assume. */
#if defined(_WIN32) || defined(__APPLE__)
    static constexpr bool FS_CASE_INSENSITIVE = true;
#else
    static constexpr bool FS_CASE_INSENSITIVE = false;
#endif

    /** Case-insensitive on Win32 and macOS, case-sensitive on Linux/BSD. On
     *  Win32 also normalizes `\` and `/` so they compare equal. */
    inline bool path_equal(const char * lhs, size_t lhsLen, const char * rhs, size_t rhsLen) noexcept {
      if (lhsLen != rhsLen) {
        return false;
      }
      if constexpr (FS_CASE_INSENSITIVE) {
        for (size_t i = 0; i < lhsLen; ++i) {
          char lhsChar = lhs[i];
          char rhsChar = rhs[i];
          if (lhsChar >= 'A' && lhsChar <= 'Z') {
            lhsChar = static_cast<char>(lhsChar + 32);
          }
          if (rhsChar >= 'A' && rhsChar <= 'Z') {
            rhsChar = static_cast<char>(rhsChar + 32);
          }
#ifdef _WIN32
          // Normalize backslash vs forward-slash — both count as separators.
          if (lhsChar == '\\') {
            lhsChar = '/';
          }
          if (rhsChar == '\\') {
            rhsChar = '/';
          }
#endif
          if (lhsChar != rhsChar) {
            return false;
          }
        }
        return true;
      } else {
        return memcmp(lhs, rhs, lhsLen) == 0;
      }
    }

    /** True when `dir` equals `boundary` OR is a strict ancestor of it.
     *  An ancestor means: `boundary` starts with (dir + separator), so walking
     *  up into `dir` would be walking above the boundary. Used for both the
     *  home-directory boundary and the user-provided stopPath. An empty
     *  boundary is treated as "no boundary" (always returns false). */
    inline bool is_at_or_above_boundary(
      const char * dir, size_t dir_len, const char * boundary, size_t boundary_len
    ) noexcept {
      if (boundary_len == 0) {
        return false;
      }
      if (path_equal(dir, dir_len, boundary, boundary_len)) {
        return true;
      }
      // dir may be an ancestor of boundary: boundary[0..dir_len] == dir and boundary[dir_len] is a separator.
      return dir_len < boundary_len && path_equal(dir, dir_len, boundary, dir_len) &&
        (boundary[dir_len] == '/' || boundary[dir_len] == '\\');
    }

    /** True when `dir` is the filesystem root. POSIX: "/". Win32: "X:\" or "X:/". */
    inline bool is_fs_root(const char * dir, size_t dir_len) noexcept {
#ifdef _WIN32
      // Drive-absolute root is 3 chars: "C:\" or "C:/".
      if (dir_len == 3 && dir[1] == ':' && (dir[2] == '\\' || dir[2] == '/')) {
        return true;
      }
      // UNC root "\\server\share" — treat as root-ish; no further parent.
      if (dir_len >= 2 && (dir[0] == '\\' || dir[0] == '/') && (dir[1] == '\\' || dir[1] == '/')) {
        // Find the third separator; if there is none after the share name, it's the root.
        int seps = 0;
        for (size_t i = 2; i < dir_len; ++i) {
          if (dir[i] == '\\' || dir[i] == '/') {
            ++seps;
            if (seps == 2) {
              return false;
            }
          }
        }
        return true;
      }
      return false;
#else
      return dir_len == 1 && dir[0] == '/';
#endif
    }

    /** Trim `buf` in place to its parent directory. Returns the new length.
     *  Returns 0 if there is no parent (already at root). */
    inline size_t trim_to_parent(char * buf, size_t len) noexcept {
      if (len == 0) {
        return 0;
      }
#ifdef _WIN32
      // Drive-root or UNC-root cannot be trimmed further.
      if (is_fs_root(buf, len)) {
        return len;  // caller checks is_fs_root separately; leave as-is.
      }
      // Strip trailing separator (except at root, handled above).
      while (len > 0 && (buf[len - 1] == '\\' || buf[len - 1] == '/')) {
        buf[--len] = '\0';
      }
      // Find last separator.
      size_t i = len;
      while (i > 0 && buf[i - 1] != '\\' && buf[i - 1] != '/') {
        --i;
      }
      if (i <= 3 && buf[1] == ':') {
        // "C:\foo" → parent is "C:\" (length 3).
        buf[2] = '\\';
        buf[3] = '\0';
        return 3;
      }
      if (i == 0) {
        // No separator found — already at a leaf relative path, shouldn't happen
        // after canonicalization. Defensive.
        buf[0] = '\0';
        return 0;
      }
      // Trim the trailing "/name" leaving the separator's predecessor.
      buf[i - 1] = '\0';
      return i - 1;
#else
      if (len == 1 && buf[0] == '/') {
        return 1;  // "/" has no parent.
      }
      // Strip trailing slash (shouldn't happen after realpath, defensive).
      while (len > 1 && buf[len - 1] == '/') {
        buf[--len] = '\0';
      }
      // Find last '/'.
      size_t i = len;
      while (i > 0 && buf[i - 1] != '/') {
        --i;
      }
      if (i == 0) {
        buf[0] = '\0';
        return 0;
      }
      if (i == 1) {
        // Parent is "/".
        buf[1] = '\0';
        return 1;
      }
      buf[i - 1] = '\0';
      return i - 1;
#endif
    }

    /** stat helper returning 0 on missing, 1 on regular file, 2 on directory, -1 on error. */
    inline int stat_kind(const char * path) noexcept {
#ifdef _WIN32
      wchar_t w[FSH_MAX_PATH];
      if (!win_file_wide(path, w)) {
        return -1;
      }
      WIN32_FILE_ATTRIBUTE_DATA d;
      if (!win_stat_followed(w, d)) {
        const DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          return 0;
        }
        return -1;
      }
      return (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? 2 : 1;
#else
      struct stat st;
      if (::stat(path, &st) != 0) {
        return (errno == ENOENT || errno == ENOTDIR) ? 0 : -1;
      }
      if (S_ISDIR(st.st_mode)) {
        return 2;
      }
      if (S_ISREG(st.st_mode)) {
        return 1;
      }
      return 0;  // symlink to nothing, socket, etc. — ignore
#endif
    }

  }  // namespace path_resolve

}  // namespace fast_fs_hash

#endif
