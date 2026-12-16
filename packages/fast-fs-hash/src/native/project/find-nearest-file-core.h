/**
 * find-nearest-file-core.h — pure C++ "walk up until you find one of these
 * names" walker (no napi).
 *
 * The generic form of find-nearest-project-files-core.h: instead of a fixed
 * three-marker probe set, the caller supplies the names. Callers that want one
 * marker stop paying for the other two — `findNearestProjectFiles` probes
 * `package.json` + `tsconfig.json` + `node_modules` at every level, which is
 * ~3x the stat calls when only `package.json` is wanted.
 *
 * Names are probed in order at each level, so the FIRST name wins within a
 * directory (`["tsconfig.build.json", "tsconfig.json"]` prefers the former);
 * a nearer directory always beats a farther one regardless of name order.
 *
 * Only regular files match — a directory of the same name is skipped, so a
 * `package.json/` directory can't shadow a real config file further up.
 *
 * Optionally reads the match in the same walk (`wantRead`), which saves the
 * caller a second open of a path the walker just had in hand.
 *
 * Stop boundaries are identical to the project-root walkers: filesystem root,
 * home directory (or any ancestor), caller `stopPath` (or any ancestor), and a
 * depth cap of 128.
 */

#ifndef _FAST_FS_HASH_FIND_NEAREST_FILE_CORE_H
#define _FAST_FS_HASH_FIND_NEAREST_FILE_CORE_H

#include "project/find-project-root-core.h"

#include <string>
#include <vector>

#ifndef _WIN32
#  include <fcntl.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

  /** Refuse to slurp something that is not a config file. Callers get `path` set
   *  and `content` empty with `readFailed`, so an oversize hit is distinguishable
   *  from a missing one. */
  static constexpr uint64_t FIND_NEAREST_FILE_MAX_READ = 64ULL * 1024 * 1024;

  struct NearestFileResult {
    std::string path;  // absolute path of the match; empty when nothing was found
    std::string content;  // file bytes when wantRead and the read succeeded
    bool found = false;
    bool readFailed = false;  // matched, but could not be read (permission / too large / vanished)

    /** Non-null error message if the walk could not start (empty input / no names). */
    const char * error = nullptr;
  };

  namespace find_nearest_file_detail {

    /** Outcome of probing one candidate name at one level. */
    enum class ProbeResult : uint8_t {
      MISS = 0,  // missing, or not a regular file
      READ = 1,  // regular file, contents in `out` (or no read requested)
      UNREADABLE = 2,  // regular file we could not open/read
    };

#ifdef _WIN32

    /** Read the whole regular file at `path` into `out`. False on any failure. */
    inline bool read_whole_file(const char * path, std::string & out) noexcept {
      wchar_t w[FSH_MAX_PATH];
      if (!find_project_root_detail::win_file_wide(path, w)) {
        return false;
      }
      HANDLE h = ::CreateFileW(
        w,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr
      );
      if (h == INVALID_HANDLE_VALUE) {
        return false;
      }
      LARGE_INTEGER sz;
      if (!::GetFileSizeEx(h, &sz) || static_cast<uint64_t>(sz.QuadPart) > FIND_NEAREST_FILE_MAX_READ) {
        ::CloseHandle(h);
        return false;
      }
      out.resize(static_cast<size_t>(sz.QuadPart));
      size_t off = 0;
      bool ok = true;
      while (off < out.size()) {
        DWORD got = 0;
        const DWORD want = static_cast<DWORD>((out.size() - off) > 0x10000000u ? 0x10000000u : (out.size() - off));
        if (!::ReadFile(h, out.data() + off, want, &got, nullptr) || got == 0) {
          ok = false;
          break;
        }
        off += got;
      }
      ::CloseHandle(h);
      if (!ok) {
        out.clear();
      }
      return ok;
    }

    /** Probe one candidate name. Win32 keeps stat-then-open: `CreateFileW`
     *  cannot open a directory without FILE_FLAG_BACKUP_SEMANTICS, so the
     *  attribute query is what distinguishes a shadowing directory from a hit. */
    inline ProbeResult probe_candidate(const char * path, bool wantRead, std::string & out) noexcept {
      if (find_project_root_detail::stat_kind(path) != 1) {
        return ProbeResult::MISS;
      }
      if (!wantRead) {
        return ProbeResult::READ;
      }
      return read_whole_file(path, out) ? ProbeResult::READ : ProbeResult::UNREADABLE;
    }

#else

    /** Read `size` bytes from an already-open regular file into `out`. */
    inline bool read_fd(int fd, size_t size, std::string & out) noexcept {
      out.resize(size);
      size_t off = 0;
      while (off < size) {
        const ssize_t n = ::read(fd, out.data() + off, size - off);
        if (n < 0) {
          out.clear();
          return false;
        }
        if (n == 0) {
          break;  // short file (raced a truncate): keep what we got
        }
        off += static_cast<size_t>(n);
      }
      out.resize(off);
      return true;
    }

    /** Probe one candidate name. When reading, the `open` IS the probe — an
     *  fstat on the descriptor answers "regular file?" without walking the path
     *  a second time. O_NONBLOCK so a FIFO of the requested name cannot hang. */
    inline ProbeResult probe_candidate(const char * path, bool wantRead, std::string & out) noexcept {
      if (!wantRead) {
        return find_project_root_detail::stat_kind(path) == 1 ? ProbeResult::READ : ProbeResult::MISS;
      }
      const int fd = ::open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
      if (fd < 0) {
        if (errno != EACCES && errno != EPERM) {
          return ProbeResult::MISS;
        }
        // A file we may not open is still a hit, reported without content.
        return find_project_root_detail::stat_kind(path) == 1 ? ProbeResult::UNREADABLE : ProbeResult::MISS;
      }
      struct stat st;
      if (::fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        ::close(fd);
        return ProbeResult::MISS;
      }
      const auto size = static_cast<uint64_t>(st.st_size);
      const bool ok = size <= FIND_NEAREST_FILE_MAX_READ && read_fd(fd, static_cast<size_t>(size), out);
      ::close(fd);
      return ok ? ProbeResult::READ : ProbeResult::UNREADABLE;
    }

#endif

  }  // namespace find_nearest_file_detail

  /** Core walk. Pure C++, no napi. Thread-safe (local buffers only).
   *
   *  Tolerant: a missing start path is not an error — the walk begins at its
   *  longest existing ancestor. `homePath` / `stopPath` follow walkProjectRoot's
   *  semantics (empty string disables the boundary). */
  inline void walkNearestFile(
    const char * input,
    const std::vector<std::string> & names,
    const char * homePath,
    const char * stopPath,
    bool wantRead,
    NearestFileResult & out
  ) noexcept {
    using namespace find_project_root_detail;

    if ((input == nullptr) || ((*input) == 0)) {
      out.error = "findNearestFile: start path is empty";
      return;
    }
    if (names.empty()) {
      out.error = "findNearestFile: at least one file name is required";
      return;
    }

    char buf[FSH_MAX_PATH];
    bool input_is_dir = true;
    size_t buf_len = resolve_tolerant(input, buf, input_is_dir);
    if (buf_len == 0) {
      return;
    }
    if (!input_is_dir) {
      const size_t parent = trim_to_parent(buf, buf_len);
      if (parent == 0 || parent == buf_len) {
        return;
      }
      buf_len = parent;
    }

    // Canonicalize boundaries so a symlinked /var → /private/var still compares.
    char home[FSH_MAX_PATH];
    const size_t home_len = resolve_boundary(homePath, home);
    char stop[FSH_MAX_PATH];
    const size_t stop_len = resolve_boundary(stopPath, stop);

    // Names are written straight into the walk buffer, so nothing here
    // allocates — this pass only rejects an all-empty name list up front.
    bool any_name = false;
    for (const auto & n : names) {
      any_name |= !n.empty();
    }
    if (!any_name) {
      out.error = "findNearestFile: at least one file name is required";
      return;
    }

#ifdef _WIN32
    constexpr char SEP = '\\';
#else
    constexpr char SEP = '/';
#endif

    for (int depth = 0; depth < MAX_DEPTH; ++depth) {
      if (
        is_at_or_above_boundary(buf, buf_len, home, home_len) || is_at_or_above_boundary(buf, buf_len, stop, stop_len)
      ) {
        break;
      }

      buf[buf_len] = SEP;
      for (const auto & name : names) {
        const size_t name_len = name.size();
        if (name_len == 0 || buf_len + name_len + 2 > FSH_MAX_PATH) {
          continue;  // empty, or would overflow FSH_MAX_PATH; treat as "not here"
        }
        const size_t tip = buf_len + 1 + name_len;
        memcpy(buf + buf_len + 1, name.data(), name_len);
        buf[tip] = '\0';

        const find_nearest_file_detail::ProbeResult probe =
          find_nearest_file_detail::probe_candidate(buf, wantRead, out.content);
        if (probe != find_nearest_file_detail::ProbeResult::MISS) {
          out.path.assign(buf, tip);
          out.found = true;
          out.readFailed = probe == find_nearest_file_detail::ProbeResult::UNREADABLE;
          buf[buf_len] = '\0';
          return;
        }
      }
      buf[buf_len] = '\0';

      if (is_fs_root(buf, buf_len)) {
        break;
      }
      const size_t new_len = trim_to_parent(buf, buf_len);
      if (new_len == 0 || new_len == buf_len) {
        break;
      }
      buf_len = new_len;
    }
  }

}  // namespace fast_fs_hash

#endif
