/**
 * git-files.h — a file of a git repository or its config: its stamp, its text, the paths git makes of it.
 */

#ifndef _FAST_FS_HASH_GIT_FILES_H
#define _FAST_FS_HASH_GIT_FILES_H

#include "core/includes.h"
#include "io/path-spelling.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <utility>

#ifdef _WIN32
#  include <windows.h>
#else
#  include <cerrno>
#  include <climits>
#  include <fcntl.h>
#  include <sys/param.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/attr.h>
#  include <sys/vnode.h>
#endif

namespace fast_fs_hash {

#ifdef _WIN32
  /** `path` (UTF-8) as fsh_win_file_path makes it; false when `path` is empty. */
  inline bool git_wide_(const std::string & path, std::wstring & w) {
    w = fsh_win_file_path(path);
    return !w.empty();
  }
#endif

  /** What a rule file was when read, to tell a later change: a regular file's size, mtime and inode (0 on Windows),
   *  else absent. Of a folder, where one is asked for, its identity. */
  struct GitFileStamp {
    static constexpr uint64_t FOLDER = UINT64_MAX;  // as the size: then mtime is its volume

    uint64_t mtime = 0;
    uint64_t size = 0;
    uint64_t ino = 0;
    bool present = false;

    bool folder() const noexcept { return this->size == FOLDER; }

    bool operator==(const GitFileStamp & other) const noexcept {
      return this->present == other.present && this->mtime == other.mtime && this->size == other.size &&
        this->ino == other.ino;
    }
    bool operator!=(const GitFileStamp & other) const noexcept { return !(*this == other); }
  };

#ifndef _WIN32
  inline GitFileStamp git_stamp_of_(const struct stat & st) noexcept {
    GitFileStamp stamp;
    if (S_ISREG(st.st_mode)) {
      stamp.present = true;
      stamp.size = static_cast<uint64_t>(st.st_size);
#  ifdef __APPLE__
      stamp.mtime = (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) +
        static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
      stamp.mtime =
        (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
      stamp.ino = static_cast<uint64_t>(st.st_ino);
    }
    return stamp;
  }
#endif

  /** `path`'s stamp as a check takes it, the fields a read gives (so an unreadable file never reads as changed);
   *  `noFollow`: a symlink is absent, as git_read_file_ refuses it; `folders` (links followed): a folder has one too.
   */
  inline GitFileStamp git_stamp_(const std::string & path, bool noFollow, bool folders = false) {
#ifdef _WIN32
    GitFileStamp s;
    std::wstring w;
    if (!noFollow) {
      // The file a link names, as the read opens it (attributes alone describe the link), its file id as the inode.
      const HANDLE h = git_wide_(path, w) ? ::CreateFileW(
                                              w.c_str(),
                                              FILE_READ_ATTRIBUTES,
                                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                              nullptr,
                                              OPEN_EXISTING,
                                              FILE_FLAG_BACKUP_SEMANTICS,
                                              nullptr
                                            )
                                          : INVALID_HANDLE_VALUE;
      if (h == INVALID_HANDLE_VALUE) {
        return s;
      }
      BY_HANDLE_FILE_INFORMATION info;
      const bool read = ::GetFileInformationByHandle(h, &info) != 0;
      const bool folder = read && (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
      if (read && (folders || !folder)) {
        s.present = true;
        s.size = folder ? GitFileStamp::FOLDER : (static_cast<uint64_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
        s.mtime = folder
          ? info.dwVolumeSerialNumber
          : (static_cast<uint64_t>(info.ftLastWriteTime.dwHighDateTime) << 32) | info.ftLastWriteTime.dwLowDateTime;
        s.ino = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
      }
      ::CloseHandle(h);
      return s;
    }
    WIN32_FILE_ATTRIBUTE_DATA d;
    if (
      git_wide_(path, w) && ::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &d) &&
      (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 && !(noFollow && watch_win_is_link(w, d.dwFileAttributes))
    ) {
      s.present = true;
      s.size = (static_cast<uint64_t>(d.nFileSizeHigh) << 32) | d.nFileSizeLow;
      s.mtime = (static_cast<uint64_t>(d.ftLastWriteTime.dwHighDateTime) << 32) | d.ftLastWriteTime.dwLowDateTime;
    }
    return s;
#else
    struct stat st;
    if ((noFollow ? ::lstat(path.c_str(), &st) : ::stat(path.c_str(), &st)) != 0) {
      return GitFileStamp();
    }
    if (folders && S_ISDIR(st.st_mode)) {
      GitFileStamp folder;
      folder.present = true;
      folder.size = GitFileStamp::FOLDER;
      folder.mtime = static_cast<uint64_t>(st.st_dev);
      folder.ino = static_cast<uint64_t>(st.st_ino);
      return folder;
    }
    return git_stamp_of_(st);
#endif
  }

  /** Now, as GitFileStamp::mtime counts. */
  inline uint64_t git_now_() noexcept {
#ifdef _WIN32
    FILETIME now;
    ::GetSystemTimeAsFileTime(&now);
    return (static_cast<uint64_t>(now.dwHighDateTime) << 32) | now.dwLowDateTime;
#else
    struct timespec now{};
    ::clock_gettime(CLOCK_REALTIME, &now);
    return (static_cast<uint64_t>(now.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(now.tv_nsec);
#endif
  }

  /** A regular file's bytes into `out`, its stamp into `stamp` when given (the file as opened); false when it cannot
   *  be read (absent, a folder, unreadable, or with `noFollow` a symlink: git reads a tree's `.gitignore` only when it
   *  is a regular file). */
  inline bool git_read_file_(
    const std::string & path, std::string & out, bool noFollow = false, GitFileStamp * stamp = nullptr
  ) {
    out.clear();
#ifdef _WIN32
    const GitFileStamp s = git_stamp_(path, noFollow);
    if (stamp) {
      *stamp = s;
    }
    std::wstring w;
    if (!s.present || !git_wide_(path, w)) {
      return false;
    }
    std::FILE * f = ::_wfopen(w.c_str(), L"rb");
    if (!f) {
      return false;
    }
    char buf[4096];
    size_t got;
    while ((got = std::fread(buf, 1, sizeof(buf), f)) > 0) {
      out.append(buf, got);
    }
    const bool ok = !std::ferror(f);
    std::fclose(f);
    return ok;
#else
    const int fd =
      ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | (noFollow ? O_NOFOLLOW : 0));  // a FIFO never blocks
    if (fd < 0) {
      if (stamp != nullptr) {
        *stamp = errno == ENOENT ? GitFileStamp() : git_stamp_(path, noFollow);  // present when only unreadable
      }
      return false;
    }
    struct stat st;
    const GitFileStamp fileStamp = ::fstat(fd, &st) == 0 ? git_stamp_of_(st) : GitFileStamp();
    if (stamp != nullptr) {
      *stamp = fileStamp;
    }
    bool ok = fileStamp.present;
    char buf[4096];
    for (ssize_t got; ok && (got = ::read(fd, buf, sizeof(buf))) != 0;) {
      if (got > 0) {
        out.append(buf, static_cast<size_t>(got));
        if (out.size() == fileStamp.size) {
          break;
        }
      } else if (errno != EINTR) {
        ok = false;
      }
    }
    ::close(fd);
    return ok;
#endif
  }

  /** Whether `path` exists (a folder or a file: `.git` is either). */
  inline bool git_exists_(const std::string & path) {
#ifdef _WIN32
    std::wstring w;
    return git_wide_(path, w) && ::GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0;
#endif
  }

  /** Whether a ref file's `text` starts with an object id. */
  inline bool git_is_oid_(std::string_view text) noexcept {
    return text.size() >= 40 && text.find_first_not_of("0123456789abcdefABCDEF") >= 40;
  }

  /** Whether git takes `head` for a HEAD: it names a ref or an object (setup.c validate_headref); its stamp into
   *  `stamp` when given, what it holds into `kept`, empty of a symlink. */
  inline bool git_is_head_(const std::string & head, GitFileStamp * stamp = nullptr, std::string * kept = nullptr) {
    std::string text;
#ifndef _WIN32
    if (!git_read_file_(head, text, true, stamp)) {
      char target[6] = {};
      const bool link = ::readlink(head.c_str(), target, 5) >= 0;
      if (link && stamp != nullptr) {
        *stamp = git_stamp_(head, false);
      }
      return link && std::strcmp(target, "refs/") == 0;
    }
#else
    if (!git_read_file_(head, text, false, stamp)) {
      return false;
    }
#endif
    bool valid = false;
    if (text.starts_with("ref:")) {
      const size_t ref = text.find_first_not_of(" \t\n\r", 4);
      valid = ref != std::string::npos && text.compare(ref, 5, "refs/") == 0;
    } else {
      valid = git_is_oid_(text);
    }
    if (kept != nullptr) {
      *kept = std::move(text);
    }
    return valid;
  }

  /** Whether git can search the folders `objects` and `refs`, without which it takes nothing for a repository. */
  inline bool git_has_stores_(const std::string & objects, const std::string & refs) {
#ifndef _WIN32
    return ::access(objects.c_str(), X_OK) == 0 && ::access(refs.c_str(), X_OK) == 0;
#else
    return git_exists_(objects) && git_exists_(refs);
#endif
  }

  /** Whether git takes `gitDir` for a git directory (setup.c is_git_directory): a HEAD, and the common directory's
   *  objects and refs. */
  inline bool git_is_directory_(const std::string & gitDir, const std::string & commonDir) {
    return git_is_head_(gitDir + "/HEAD") && git_has_stores_(commonDir + "/objects", commonDir + "/refs");
  }

  /** Each line of an ignore or attributes file to `each`, a UTF-8 BOM and CRLF endings as git reads them. */
  template <typename Each>
  inline void git_each_line_(std::string_view text, const Each & each) {
    size_t pos = text.starts_with("\xEF\xBB\xBF") ? 3 : 0;
    while (pos < text.size()) {
      size_t end = text.find('\n', pos);
      if (end == std::string::npos) {
        end = text.size();
      }
      size_t lineEnd = end;
      if (lineEnd > pos && text[lineEnd - 1] == '\r') {
        --lineEnd;
      }
      each(text.substr(pos, lineEnd - pos));
      pos = end + 1;
    }
  }

  /** What parts a path's names. */
#ifdef _WIN32
  inline constexpr std::string_view GIT_SEPARATORS = "/\\";
#else
  inline constexpr std::string_view GIT_SEPARATORS = "/";
#endif

  /** Whether a path names its own start (`/x`; on Windows `C:/x` and `\\server` too): else relative. */
  inline bool git_absolute_(const std::string & path) noexcept {
#ifdef _WIN32
    if (path.size() > 2 && path[1] == ':') {
      return true;
    }
#endif
    return !path.empty() && GIT_SEPARATORS.find(path[0]) != std::string_view::npos;
  }

#ifdef __APPLE__
  /** The realpath of the folder `path` leads to in one call, where realpath makes one a name; empty for anything else
   * (a file's may name another of its hard links). */
  inline std::string git_folder_path_(const std::string & path) {
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;
    struct __attribute__((packed)) {
      uint32_t size;
      fsobj_type_t type;
      attrreference_t name;
      char text[PATH_MAX];
    } got;
    if (
      ::getattrlist(path.c_str(), &asked, &got, sizeof(got), 0) != 0 || got.type != VDIR || got.name.attr_length <= 1
    ) {
      return std::string();
    }
    const char * const real = reinterpret_cast<const char *>(&got.name) + got.name.attr_dataoffset;
    return std::string(real, got.name.attr_length - 1);
  }
#endif

  /** `path`'s realpath, or empty when it does not resolve. */
  inline std::string git_realpath_(const std::string & path) {
#ifdef _WIN32
    // As Git for Windows resolves one: the final path of what it opens (links and junctions followed), `/` separated.
    std::wstring w;
    const HANDLE h = git_wide_(path, w) ? ::CreateFileW(
                                            w.c_str(),
                                            0,
                                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                            nullptr,
                                            OPEN_EXISTING,
                                            FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
                                            nullptr
                                          )
                                        : INVALID_HANDLE_VALUE;
    if (h == INVALID_HANDLE_VALUE) {
      return std::string();
    }
    std::wstring real(::GetFinalPathNameByHandleW(h, nullptr, 0, FILE_NAME_NORMALIZED), L'\0');
    const DWORD n = real.empty()
      ? 0
      : ::GetFinalPathNameByHandleW(h, &real[0], static_cast<DWORD>(real.size()), FILE_NAME_NORMALIZED);
    ::CloseHandle(h);
    if (n == 0 || n >= real.size()) {
      return std::string();
    }
    real.resize(n);
    if (real.compare(0, 8, L"\\\\?\\UNC\\") == 0) {
      real.replace(0, 8, L"\\\\");  // \\?\UNC\server\share → \\server\share
    } else if (real.compare(0, 4, L"\\\\?\\") == 0) {
      real.erase(0, 4);
    }
    const int len =
      ::WideCharToMultiByte(CP_UTF8, 0, real.data(), static_cast<int>(real.size()), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(len > 0 ? len : 0), '\0');
    if (
      len <= 0 ||
      ::WideCharToMultiByte(CP_UTF8, 0, real.data(), static_cast<int>(real.size()), &out[0], len, nullptr, nullptr) <= 0
    ) {
      return std::string();
    }
    std::replace(out.begin(), out.end(), '\\', '/');
    return out;
#else
#  ifdef __APPLE__
    if (std::string folder = git_folder_path_(path); !folder.empty()) [[likely]] {
      return folder;
    }
#  endif
    char * real = ::realpath(path.c_str(), nullptr);
    std::string out = real != nullptr ? real : "";
    ::free(real);  // NOLINT(cppcoreguidelines-no-malloc): realpath allocates with malloc
    return out;
#endif
  }

  /** The links git follows in one path (strbuf_realpath): one more than the platform's limit. */
#ifdef MAXSYMLINKS
  inline constexpr int GIT_MAX_LINKS = MAXSYMLINKS + 1;
#else
  inline constexpr int GIT_MAX_LINKS = 33;
#endif

  /** The absolute `path` with its links followed as git follows them, each name kept as written (realpath gives the one
   *  on disk where the file system folds); empty when it does not resolve. */
  inline std::string git_follow_links_(const std::string & path) {
#ifdef _WIN32
    return git_realpath_(path);
#else
    std::string out;
    std::string rest = path;
    char target[PATH_MAX];
    int links = 0;
    for (size_t start = 0; start < rest.size();) {
      const size_t end = std::min(rest.find('/', start), rest.size());
      const std::string name = rest.substr(start, end - start);
      start = end + 1;
      if (name.empty() || name == ".") {
        continue;
      }
      const size_t parent = out.size();
      if (name == "..") {
        out.resize(parent == 0 ? 0 : out.rfind('/'));
        continue;
      }
      out.append("/").append(name);
      const ssize_t len = ::readlink(out.c_str(), target, sizeof(target));
      if (len < 0) {
        if (errno != EINVAL) {
          return std::string();
        }
        continue;  // no link
      }
      if (++links > GIT_MAX_LINKS) {
        return std::string();
      }
      out.resize(target[0] == '/' ? 0 : parent);
      rest = std::string(target, static_cast<size_t>(len)) + (start < rest.size() ? "/" + rest.substr(start) : "");
      start = 0;
    }
    return out;
#endif
  }

  /** Whether `path` is a folder, links followed. */
  inline bool git_is_folder_(const std::string & path) {
#ifdef _WIN32
    std::wstring w;
    const DWORD kind = git_wide_(path, w) ? ::GetFileAttributesW(w.c_str()) : INVALID_FILE_ATTRIBUTES;
    return kind != INVALID_FILE_ATTRIBUTES && (kind & FILE_ATTRIBUTE_DIRECTORY) != 0;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
#endif
  }

  /** The realpath of the folder `path` leads to, or empty when there is none. */
  inline std::string git_real_folder_(const std::string & path) {
    const std::string real = git_realpath_(path);
    return git_is_folder_(real) ? real : std::string();
  }

  /** The length of the ceiling folder `variable` (GIT_CEILING_DIRECTORIES) sets above `root`, as `root` spells it: a
   *  .git at or above it is not found from there. 0: none. As git's setup: the nearest entry above the real path of the
   *  folder git starts in, compared byte for byte. */
  inline size_t git_ceiling_(const std::string & root, const std::string & variable) {
    if (variable.empty()) [[likely]] {
      return 0;
    }
#ifdef _WIN32
    static constexpr char SEPARATOR = ';';
#else
    static constexpr char SEPARATOR = ':';
#endif
    const std::string real = git_real_folder_(root);
    size_t ceiling = 0;
    bool resolved = true;  // up to the first empty entry
    for (size_t start = 0; start <= variable.size();) {
      const size_t end = std::min(variable.find(SEPARATOR, start), variable.size());
      std::string entry = variable.substr(start, end - start);
      start = end + 1;
      resolved = resolved && !entry.empty();
      if (!git_absolute_(entry)) {
        continue;
      }
      if (resolved) {
        entry = git_follow_links_(entry);
      }
      if (entry.ends_with('/')) {
        entry.pop_back();
      }
      if (
        entry.size() > ceiling && entry.size() + 1 < real.size() && real[entry.size()] == '/' && real.starts_with(entry)
      ) {
        ceiling = entry.size();
      }
    }
    if (ceiling == 0 || real == root) {
      return ceiling;
    }
    // The spelled folders lead to other lengths: the nearest one leading to the ceiling or above it.
    for (size_t len = root.rfind('/'); len != std::string::npos && len != 0; len = root.rfind('/', len - 1)) {
      const std::string above = git_realpath_(root.substr(0, len));
      if (above.size() <= ceiling && watch_root_covers(above, real)) {
        return len;
      }
    }
    return 0;
  }

  /** What a ref file or HEAD holds, its line end dropped. */
  inline std::string_view git_trim_line_(std::string_view text) noexcept {
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) {
      text.remove_suffix(1);
    }
    return text;
  }

  inline uint32_t git_be32_(const uint8_t * bytes) noexcept {
    return (static_cast<uint32_t>(bytes[0]) << 24) | (static_cast<uint32_t>(bytes[1]) << 16) |
      (static_cast<uint32_t>(bytes[2]) << 8) | bytes[3];
  }

  inline uint64_t git_be64_(const uint8_t * bytes) noexcept {
    return (static_cast<uint64_t>(git_be32_(bytes)) << 32) | git_be32_(bytes + 4);
  }

}  // namespace fast_fs_hash

#endif
