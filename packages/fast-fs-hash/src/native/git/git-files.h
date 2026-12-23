/**
 * git-files.h — a file of a git repository or its config: its stamp, its text, the paths git makes of it.
 */

#ifndef _FAST_FS_HASH_GIT_FILES_H
#define _FAST_FS_HASH_GIT_FILES_H

#include "core/NonCopyable.h"
#include "core/includes.h"
#include "io/FfshFile.h"
#include "io/file-stamp.h"
#include "io/path-spelling.h"
#include "git/git-limits.h"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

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
#  include <iconv.h>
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

  /** Names as git reads them from disk under core.precomposeUnicode: through the same system converter. */
  class GitNameComposer : NonCopyable {
   public:
#ifndef __APPLE__
    explicit GitNameComposer(bool /*enabled*/) noexcept {}

    /** Only git for macOS composes. */
    bool compose(std::string & /*name*/, size_t /*from*/ = 0) const noexcept { return true; }
#else
    explicit GitNameComposer(bool enabled) noexcept : enabled_(enabled) {}
    ~GitNameComposer() {
      if (this->open_) {
        ::iconv_close(this->converter_);
      }
    }

    /** `name` from `from` on composed in place, kept when it cannot be; false when the system has no converter (git
     *  stops there). */
    bool compose(std::string & name, size_t from = 0) {
      if (!this->enabled_ || std::ranges::all_of(std::string_view(name).substr(from), [](char byte) {
            return (byte & 0x80) == 0;
          })) [[likely]] {
        return true;
      }
      if (!this->open_) {
        this->converter_ = ::iconv_open("UTF-8", "UTF-8-MAC");
        // iconv_open's failure is a cast -1
        // NOLINTNEXTLINE(performance-no-int-to-ptr,cppcoreguidelines-pro-type-cstyle-cast)
        this->open_ = this->converter_ != (iconv_t)-1;
        if (!this->open_) {
          return false;
        }
      }
      std::string composed(std::max<size_t>(name.size() - from, NAME_MAX) + 1, '\0');
      char * in = name.data() + from;
      size_t inLeft = name.size() - from + 1;  // its NUL too: it ends the last composition
      char * out = composed.data();
      size_t outLeft = composed.size();
      if (::iconv(this->converter_, &in, &inLeft, &out, &outLeft) != static_cast<size_t>(-1) && inLeft == 0) {
        composed.resize(std::strlen(composed.c_str()));
        name.replace(from, std::string::npos, composed);
      }
      return true;
    }

   private:
    iconv_t converter_{};
    bool open_ = false;
    bool enabled_;
#endif
  };

  /** What a rule file was when read, to tell a later change: a regular file's size, mtime and inode (0 on Windows),
   *  else absent. Of a folder, where one is asked for, its identity, and its owner in place of the ctime. */
  struct GitFileStamp {
    static constexpr uint64_t FOLDER = UINT64_MAX;  // as the size: then mtime is its volume
    static constexpr uint64_t STAT = UINT64_MAX - 1;  // as the size, `present` false: then ino is git_stat_'s answer

    uint64_t mtime = 0;
    uint64_t ctime = 0;  // 0 on Windows; GitReads compares it, == does not: a mode alone changes no rule
    uint64_t size = 0;
    uint64_t ino = 0;
    bool present = false;
    bool racy = false;  // taken within a tick of the last change (fsh_racy): a later write may leave the same stamp

    bool folder() const noexcept { return this->size == FOLDER; }

    bool operator==(const GitFileStamp & other) const noexcept {
      return this->present == other.present && this->mtime == other.mtime && this->size == other.size &&
        this->ino == other.ino;
    }
    bool operator!=(const GitFileStamp & other) const noexcept { return !(*this == other); }

    /** Whether what was read under this stamp, taken before the read, is still the file's, whose stamp is `now`. For
     *  what is kept, where == tells whether a file moved during one read: a racy stamp never holds, so the next
     *  question reads again. */
    bool holds(const GitFileStamp & now) const noexcept { return !this->racy && *this == now; }

    /** Sets racy for a file's stamp just taken: by its ctime, on Windows by its mtime (100 ns each). */
    void judge() noexcept {
#ifdef _WIN32
      this->racy = fsh_racy(this->mtime * 100ULL);
#else
      this->racy = fsh_racy(this->ctime);
#endif
    }
  };

  /** `key` mixed with `stamp`'s fields that GitFileStamp's == compares: a digest no copy of a stamp list needs. */
  inline uint64_t git_stamp_key_(uint64_t key, const GitFileStamp & stamp) noexcept {
    for (const uint64_t field : {stamp.mtime, stamp.size, stamp.ino, uint64_t{stamp.present}}) {
      key = (key ^ field) * 0x100000001b3ULL;
      key ^= key >> 29;
    }
    return key;
  }

#ifndef _WIN32
  inline GitFileStamp git_folder_stamp_(uint64_t volume, uint64_t ino, uint64_t owner) noexcept {
    GitFileStamp stamp;
    stamp.present = true;
    stamp.size = GitFileStamp::FOLDER;
    stamp.mtime = volume;
    stamp.ctime = owner;
    stamp.ino = ino;
    return stamp;
  }

  /** `listing`: a folder has one too, its size and mtime those its entries move (GitPackSet's). */
  inline GitFileStamp git_stamp_of_(const struct stat & st, bool listing = false) noexcept {
    GitFileStamp stamp;
    if (S_ISREG(st.st_mode) || (listing && S_ISDIR(st.st_mode))) {
      stamp.present = true;
      stamp.size = static_cast<uint64_t>(st.st_size);
      const auto nanoseconds = [](const struct timespec & time) {
        return (static_cast<uint64_t>(time.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(time.tv_nsec);
      };
#  ifdef __APPLE__
      stamp.mtime = nanoseconds(st.st_mtimespec);
      stamp.ctime = nanoseconds(st.st_ctimespec);
#  else
      stamp.mtime = nanoseconds(st.st_mtim);
      stamp.ctime = nanoseconds(st.st_ctim);
#  endif
      stamp.ino = static_cast<uint64_t>(st.st_ino);
      stamp.judge();
    }
    return stamp;
  }
#else
  /** The stamp of the file an open handle told `info` of, its file id as the inode; a folder's where `folders`. */
  inline GitFileStamp git_stamp_of_(const BY_HANDLE_FILE_INFORMATION & info, bool folders = false) noexcept {
    GitFileStamp stamp;
    const bool folder = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (folder && !folders) {
      return stamp;
    }
    stamp.present = true;
    stamp.ino = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
    if (folder) {
      stamp.size = GitFileStamp::FOLDER;
      stamp.mtime = info.dwVolumeSerialNumber;
      return stamp;
    }
    stamp.size = (static_cast<uint64_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
    stamp.mtime =
      (static_cast<uint64_t>(info.ftLastWriteTime.dwHighDateTime) << 32) | info.ftLastWriteTime.dwLowDateTime;
    stamp.judge();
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
      // The file a link names, as the read opens it: attributes alone describe the link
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
      if (::GetFileInformationByHandle(h, &info) != 0) {
        s = git_stamp_of_(info, folders);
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
      s.judge();
    }
    return s;
#else
    struct stat st;
    if ((noFollow ? ::lstat(path.c_str(), &st) : ::stat(path.c_str(), &st)) != 0) {
      return GitFileStamp();
    }
    if (folders && S_ISDIR(st.st_mode)) {
      return git_folder_stamp_(
        static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino), static_cast<uint64_t>(st.st_uid)
      );
    }
    return git_stamp_of_(st);
#endif
  }

  /** git_stamp_ of what `path` leads to, a folder too; its owner is a link's own, the one git asks for. `plain`: set to
   *  whether it is known to be no link. */
  inline GitFileStamp git_entry_stamp_(const std::string & path, bool * plain = nullptr) {
#ifndef _WIN32
    struct stat st;
    if (::lstat(path.c_str(), &st) != 0) {
      return GitFileStamp();
    }
    if (plain != nullptr) {
      *plain = !S_ISLNK(st.st_mode);
    }
    if (!S_ISDIR(st.st_mode)) {
      GitFileStamp stamp = S_ISLNK(st.st_mode) ? git_stamp_(path, false, true) : git_stamp_of_(st);
      stamp.ctime = stamp.folder() ? static_cast<uint64_t>(st.st_uid) : stamp.ctime;
      return stamp;
    }
    return git_folder_stamp_(
      static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino), static_cast<uint64_t>(st.st_uid)
    );
#else
    return git_stamp_(path, false, true);
#endif
  }

  /** What a read of a file came to. */
  enum class GitFileRead : uint8_t {
    READ,
    ABSENT,  // told apart on POSIX alone, as DENIED
    DENIED,
    FOLDER,  // a folder the open reached, a link followed unless `noFollow`
    OTHER,  // a device, with `noFollow` a symlink, or a failure
    BROKE,  // a failure of the moment (git_broke_), which tells nothing of the file; on Windows it is OTHER
    LARGE,  // past GIT_LIMIT_READ: left unread
  };

#ifndef _WIN32
  /** Whether `error`, errno's, is the moment's, not the file's: what it failed is asked again, never kept. */
  inline bool git_broke_(int error) noexcept {
    return error == EMFILE || error == ENFILE || error == ENOMEM || error == EINTR || error == EIO;
  }
#endif

  /** The most read of one line of packed-refs or a reflog, files of any size read in pieces. Git holds a line as long
   * as memory does, but writes none near it: a ref's name is a path's length, a reflog's message a command's argument.
   */
  inline constexpr uint64_t GIT_LINE_MAX = uint64_t{16} << 20;
  /** Git fails on a `.git` file larger than this (setup.c read_gitfile_raw). */
  inline constexpr size_t GIT_DOT_GIT_MAX = size_t{1} << 20;

  /** What an index holds in place of a file that does not open. */
  enum class GitIndexCopy : uint8_t {
    NONE,
    READ,
    UNKNOWN,  // one only git can read
  };

  /** The index's copy of the file `name`, from the top, into `text` when READ. */
  using GitInIndex = std::function<GitIndexCopy(const std::string & name, std::string & text)>;

  /** How often git_read_ was called, by thread, 64 at most apart, for gitReadsForTests. */
  struct alignas(128) GitReadCount {
    std::atomic<uint64_t> reads{0};
  };
  inline GitReadCount git_read_counts_[64];
  inline void git_count_read_() noexcept {
    static std::atomic<size_t> threads{0};
    thread_local GitReadCount & own = git_read_counts_[threads.fetch_add(1, std::memory_order_relaxed) % 64];
    own.reads.fetch_add(1, std::memory_order_relaxed);
  }

  /** A regular file's bytes into `out`, its stamp into `stamp` when given (the file as opened). `noFollow`: git reads a
   *  tree's `.gitignore` only when it is a regular file. POSIX, given `folderFd`: `path` is relative to that folder. */
  inline GitFileRead git_read_(
    const std::string & path,
    std::string & out,
    bool noFollow = false,
    GitFileStamp * stamp = nullptr,
    [[maybe_unused]] int folderFd = -1
  ) {
    git_count_read_();
    out.clear();
#ifdef _WIN32
    const GitFileStamp s = git_stamp_(path, noFollow, !noFollow);
    if (stamp) {
      *stamp = s.folder() ? GitFileStamp() : s;  // a regular file's alone, as git_stamp_ gives one
    }
    if (s.folder()) {
      return GitFileRead::FOLDER;
    }
    std::wstring w;
    if (!s.present || !git_wide_(path, w)) {
      return GitFileRead::OTHER;
    }
    if (s.size > git_limit_(GIT_LIMIT_READ)) [[unlikely]] {
      return GitFileRead::LARGE;
    }
    std::FILE * f = ::_wfopen(w.c_str(), L"rb");
    if (!f) {
      return GitFileRead::OTHER;
    }
    char buf[4096];
    size_t got;
    while ((got = std::fread(buf, 1, sizeof(buf), f)) > 0) {
      out.append(buf, got);
    }
    const bool ok = !std::ferror(f);
    std::fclose(f);
    return ok ? GitFileRead::READ : GitFileRead::OTHER;
#else
    const int at = folderFd < 0 ? AT_FDCWD : folderFd;
    const int fd = ::openat(
      at, path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | (noFollow ? O_NOFOLLOW : 0)
    );  // a FIFO never blocks
    struct stat st;
    if (fd < 0) {
      const int error = errno;
      // With no descriptor left an open fails before it looks for the name: the stat tells one not there
      const bool found = error != ENOENT && error != ENOTDIR &&
        ::fstatat(at, path.c_str(), &st, noFollow ? AT_SYMLINK_NOFOLLOW : 0) == 0;
      if (stamp != nullptr) {  // there but unreadable
        *stamp = found ? git_stamp_of_(st) : GitFileStamp();
      }
      return !found && (errno == ENOENT || errno == ENOTDIR) ? GitFileRead::ABSENT
        : error == EACCES                                    ? GitFileRead::DENIED
        : git_broke_(error)                                  ? GitFileRead::BROKE
                                                             : GitFileRead::OTHER;
    }
    const bool fstated = ::fstat(fd, &st) == 0;
    const GitFileStamp fileStamp = fstated ? git_stamp_of_(st) : GitFileStamp();
    if (stamp != nullptr) {
      *stamp = fileStamp;
    }
    if (fstated && S_ISDIR(st.st_mode)) {
      ::close(fd);
      return GitFileRead::FOLDER;
    }
    if (fileStamp.present && fileStamp.size > git_limit_(GIT_LIMIT_READ)) [[unlikely]] {
      ::close(fd);
      return GitFileRead::LARGE;
    }
    GitFileRead read = fileStamp.present ? GitFileRead::READ : GitFileRead::OTHER;
    char buf[4096];
    for (ssize_t got; read == GitFileRead::READ && (got = ::read(fd, buf, sizeof(buf))) != 0;) {
      if (got > 0) {
        out.append(buf, static_cast<size_t>(got));
        if (out.size() == fileStamp.size) {
          break;
        }
      } else if (errno != EINTR) {
        read = git_broke_(errno) ? GitFileRead::BROKE : GitFileRead::OTHER;
      }
    }
    ::close(fd);
    return read;
#endif
  }

  /** git_read_ for a file that gives nothing when it cannot be read, whatever the reason. */
  inline bool git_read_file_(
    const std::string & path,
    std::string & out,
    bool noFollow = false,
    GitFileStamp * stamp = nullptr,
    int folderFd = -1
  ) {
    return git_read_(path, out, noFollow, stamp, folderFd) == GitFileRead::READ;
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

  /** Whether a read of `path` that came to `got` found nothing there. */
  inline bool git_is_absent_(GitFileRead got, [[maybe_unused]] const std::string & path) {
#ifdef _WIN32
    return got != GitFileRead::READ && !git_exists_(path);
#else
    return got == GitFileRead::ABSENT;
#endif
  }

  /** What git's stat of a path gives, a link followed: is_missing_file takes ENOENT alone for missing. */
  enum class GitStat : uint8_t {
    THERE,
    MISSING,
    FAILED,  // another error: git fails on it
  };

  /** `stamp`: git_stamp_'s, of a regular file there. `opened`: as git's open() finds it, which on Windows takes a path
   *  below a file for none (mingw_open's ENOENT), where its stat fails (ENOTDIR). */
  inline GitStat git_stat_(const std::string & path, GitFileStamp & stamp, [[maybe_unused]] bool opened = false) {
#ifdef _WIN32
    ::SetLastError(ERROR_SUCCESS);
    stamp = git_stamp_(path, false);
    if (stamp.present) {
      return GitStat::THERE;
    }
    // CreateFileW's answer, when it failed: a file not there needs no other call
    const DWORD failed = ::GetLastError();
    if (failed == ERROR_FILE_NOT_FOUND || (opened && failed == ERROR_PATH_NOT_FOUND)) {
      return GitStat::MISSING;
    }
    // git for Windows' stat: a link followed; ENOTDIR where the nearest folder above is a file
    // (has_valid_directory_prefix)
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return GitStat::FAILED;
    }
    const DWORD attributes = ::GetFileAttributesW(wide.c_str());
    if (attributes != INVALID_FILE_ATTRIBUTES) {
      if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
        return GitStat::THERE;
      }
      const DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
      HANDLE handle =
        ::CreateFileW(wide.c_str(), 0, share, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
      if (handle != INVALID_HANDLE_VALUE) {
        ::CloseHandle(handle);
        return GitStat::THERE;
      }
      const DWORD error = ::GetLastError();
      return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? GitStat::MISSING : GitStat::FAILED;
    }
    const DWORD error = ::GetLastError();
    if (error != ERROR_PATH_NOT_FOUND) {
      return error == ERROR_FILE_NOT_FOUND ? GitStat::MISSING : GitStat::FAILED;
    }
    const size_t slash = wide.find_last_of(L"/\\");
    if (slash == std::wstring::npos || slash == 0) {
      return GitStat::MISSING;
    }
    const DWORD above = ::GetFileAttributesW(wide.substr(0, slash).c_str());
    return above == INVALID_FILE_ATTRIBUTES || (above & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0
      ? GitStat::MISSING
      : GitStat::FAILED;
#else
    struct stat st{};
    if (::stat(path.c_str(), &st) == 0) {
      stamp = git_stamp_of_(st);
      return GitStat::THERE;
    }
    return errno == ENOENT ? GitStat::MISSING : GitStat::FAILED;
#endif
  }

  /** git_stat_'s answer as a stamp, to tell a later change of it: a regular file's own, else one of size STAT. */
  inline GitFileStamp git_stat_stamp_(const std::string & path, bool opened = false) {
    GitFileStamp stamp;
    const GitStat stat = git_stat_(path, stamp, opened);
    if (!stamp.present) {
      stamp.size = GitFileStamp::STAT;
      stamp.ino = static_cast<uint64_t>(stat);
    }
    return stamp;
  }

  /** Whether a ref file's `text` starts with an object id. */
  inline bool git_is_oid_(std::string_view text) noexcept {
    return text.size() >= 40 && text.find_first_not_of("0123456789abcdefABCDEF") >= 40;
  }

  /** Git reads no ignore or attributes file as large as this. */
  inline constexpr size_t GIT_RULES_SIZE = size_t{100} * 1024 * 1024;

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
      const std::string_view line = text.substr(pos, lineEnd - pos);
      each(line.substr(0, line.find('\0')));  // to git a line ends there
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

  /** `path` from `folder` when relative. */
  inline std::string git_path_from_(const std::string & folder, const std::string & path) {
    return git_absolute_(path) ? path : watch_child_path(folder, path);
  }

  /** A C-quoted string at the start of `text` into `out`: the length read, its quotes included, 0 when malformed. */
  inline size_t git_unquote_(std::string_view text, std::string & out) {
    constexpr std::string_view letters = "abfnrtv\\\"";
    constexpr std::string_view bytes = "\a\b\f\n\r\t\v\\\"";
    const auto octal = [&](size_t i, char last) {
      return i < text.size() && text[i] >= '0' && text[i] <= last;
    };
    out.clear();
    for (size_t i = 1; i < text.size(); ++i) {
      if (text[i] == '"') {
        return i + 1;
      }
      if (text[i] != '\\') {
        out.push_back(text[i]);
      } else if (++i == text.size()) {
        return 0;
      } else if (const size_t letter = letters.find(text[i]); letter != std::string_view::npos) {
        out.push_back(bytes[letter]);
      } else if (octal(i, '3') && octal(i + 1, '7') && octal(i + 2, '7')) {
        out.push_back(static_cast<char>(((text[i] - '0') * 64) + ((text[i + 1] - '0') * 8) + (text[i + 2] - '0')));
        i += 2;
      } else {
        return 0;
      }
    }
    return 0;
  }

  /** Takes the `.`, `..` and empty parts off a `name` from the top, as git does, `/` after a folder it can tell is one
   *  by its end: empty for the top itself; false where it leads out of that. */
  inline bool git_normal_name_(std::string & name) {
    size_t size = 0;  // of what is kept, each part with its `/` where one follows
    for (size_t at = 0; at < name.size();) {
      const size_t end = std::min(name.find('/', at), name.size());
      const std::string_view part = std::string_view(name).substr(at, end - at);
      if (part == "..") {
        if (size == 0) {
          return false;
        }
        size = size < 2 ? 0 : name.rfind('/', size - 2) + 1;
      } else if (!part.empty() && part != ".") {
        const size_t kept = std::min(end + 1, name.size()) - at;
        if (size != at) {
          std::copy_n(name.begin() + static_cast<ptrdiff_t>(at), kept, name.begin() + static_cast<ptrdiff_t>(size));
        }
        size += kept;
      }
      at = end + 1;
    }
    name.resize(size);
    return true;
  }

#ifdef __APPLE__
  /** The realpath of the folder `path` leads to in one call, where realpath makes one a name, its stamp into `stamp`
   * when given; empty for anything else (a file's may name another of its hard links). */
  inline std::string git_folder_path_(const std::string & path, GitFileStamp * stamp = nullptr) {
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_OWNERID | ATTR_CMN_FILEID | ATTR_CMN_FULLPATH;
    struct __attribute__((packed)) {
      uint32_t size;
      dev_t device;
      fsobj_type_t type;
      uid_t owner;
      uint64_t ino;
      attrreference_t name;
      char text[PATH_MAX];
    } got;
    if (
      ::getattrlist(path.c_str(), &asked, &got, sizeof(got), 0) != 0 || got.type != VDIR || got.name.attr_length <= 1
    ) {
      return std::string();
    }
    if (stamp != nullptr) {
      *stamp = git_folder_stamp_(static_cast<uint64_t>(got.device), got.ino, static_cast<uint64_t>(got.owner));
    }
    const char * const real = reinterpret_cast<const char *>(&got.name) + got.name.attr_dataoffset;
    return std::string(real, got.name.attr_length - 1);
  }
#endif

  /** Whether a read came to a device, a link not followed or a failure, of the moment or not. */
  inline bool git_unread_(GitFileRead got) noexcept { return got == GitFileRead::OTHER || got == GitFileRead::BROKE; }

  /** Whether a read that came to `got` says nothing of what git would meet: no descriptor was left, the disk failed. On
   *  Windows it may be a file denied, which git fails on. */
  inline bool git_read_broke_(GitFileRead got) {
#ifdef _WIN32
    (void)got;
    return false;
#else
    return git_unread_(got);
#endif
  }

  inline std::string git_realpath_(const std::string & path);

  /** Whether a read of `path` that came to `got` met the null device, which git reads as an empty file. */
  inline bool git_null_device_(GitFileRead got, const std::string & path) {
    return git_unread_(got) && git_realpath_(path) == "/dev/null";
  }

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

  /** The links git follows in one path (strbuf_realpath): one more than abspath.c's MAXSYMLINKS, 32 where no header
   *  git includes defines it, as on Linux (sys/param.h's 20 is never included there), and 32 where one does. */
  inline constexpr int GIT_MAX_LINKS = 33;

  /** Which names of a path git_follow_ lets be of nothing, as abspath.c's strbuf_realpath and its forgiving form. */
  enum class GitMissing : uint8_t { NONE, LAST, ANY };

  /** Goes on from `out`, a folder whose links are followed (empty: `/`), by the names of `rest`, following links as git
   *  does, each other name kept as written (realpath gives the one on disk where the file system folds); false when it
   *  does not resolve. `links`: those followed so far. */
  inline bool git_follow_(
    std::string & out, std::string rest, [[maybe_unused]] int & links, GitMissing missing = GitMissing::NONE
  ) {
#ifdef _WIN32
    // Git for Windows opens the whole path, then the last name's folder where that name alone is missing (a symlink
    // that leads nowhere keeps its own name so), and only then goes by the names
    const std::string path = out.empty() ? rest : out + "/" + rest;
    out = git_realpath_(path);
    if (!out.empty() || missing == GitMissing::NONE) {
      return !out.empty();
    }
    if (::GetLastError() == ERROR_FILE_NOT_FOUND) {
      const size_t slash = path.rfind('/');
      out = git_realpath_(path.substr(0, slash + 1));
      if (!out.empty()) {
        out.append(out.back() == '/' ? "" : "/").append(path, slash + 1);
        return true;
      }
    }
    const size_t share = path.starts_with("//") ? path.find('/', 2) + 1 : 0;
    out = path.substr(0, path.find('/', share));  // a drive or a share
    rest = path.substr(out.size());
    const size_t root = out.size();
#else
    constexpr size_t root = 0;
    char target[PATH_MAX];
#endif
    for (size_t start = 0; start < rest.size();) {
      const size_t end = std::min(rest.find('/', start), rest.size());
      const std::string name = rest.substr(start, end - start);
      start = end + 1;
      if (name.empty() || name == ".") {
        continue;
      }
      if (name == "..") {
        out.resize(out.size() <= root ? out.size() : out.rfind('/'));
        continue;
      }
      out.append("/").append(name);
#ifdef _WIN32
      std::wstring wide;
      if (!git_wide_(out, wide)) {
        return false;
      }
      const DWORD attributes = ::GetFileAttributesW(wide.c_str());
      if (attributes == INVALID_FILE_ATTRIBUTES) {
        return ::GetLastError() == ERROR_FILE_NOT_FOUND && end == rest.size();
      }
      if (
        (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_reparse_tag(wide.c_str()) == IO_REPARSE_TAG_SYMLINK
      ) {
        out = git_realpath_(out);  // all its links at once, the names as on disk
        if (out.empty()) {
          return false;
        }
        out.resize(out.size() - (out.back() == '/' ? 1 : 0));
      }
#else
      const ssize_t len = ::readlink(out.c_str(), target, sizeof(target));
      if (len < 0) {
        if (errno == EINVAL) {
          continue;  // no link
        }
        if (errno != ENOENT || missing == GitMissing::NONE || (missing == GitMissing::LAST && end < rest.size())) {
          return false;
        }
        continue;  // of nothing: the names after it are kept as written
      }
      if (++links > GIT_MAX_LINKS) {
        return false;
      }
      out.resize(target[0] == '/' ? 0 : out.size() - name.size() - 1);
      rest = std::string(target, static_cast<size_t>(len)) + (end < rest.size() ? "/" + rest.substr(start) : "");
      start = 0;
#endif
    }
    return true;
  }

  /** The absolute `path` by git_follow_; empty when it does not resolve. */
  inline std::string git_follow_links_(const std::string & path, GitMissing missing = GitMissing::NONE) {
    std::string out;
    int links = 0;
    if (!git_follow_(out, path, links, missing)) {
      return std::string();
    }
    return out.empty() ? "/" : out;
  }

  /** Whether git takes the lock of `file` (lockfile.c, links followed as resolve_symlink does): no `.lock` beside the
   *  file the links lead to, in a folder it may write. */
  inline bool git_lockable_(const std::string & file) {
    std::string target = git_follow_links_(file, GitMissing::LAST);
    if (target.empty()) {
      target = file;
    }
    if (git_exists_(target + ".lock")) {
      return false;
    }
#ifdef _WIN32
    return true;  // a folder's read-only attribute keeps no file from being made in it
#else
    const std::string folder = target.substr(0, std::max<size_t>(target.rfind('/'), 1));  // absolute; "/" at the root
    return ::faccessat(AT_FDCWD, folder.c_str(), W_OK | X_OK, AT_EACCESS) == 0;
#endif
  }

  /** The realpath of the folder `path` leads to, or empty when there is none; its stamp into `stamp` when given. */
  inline std::string git_real_folder_(const std::string & path, GitFileStamp * stamp = nullptr) {
#ifdef __APPLE__
    if (std::string folder = git_folder_path_(path, stamp); !folder.empty()) [[likely]] {
      return folder;
    }
#endif
    const GitFileStamp found = git_stamp_(path, false, true);
    if (stamp != nullptr) {
      *stamp = found;
    }
    return found.folder() ? git_realpath_(path) : std::string();
  }

  /** Cuts the `/` a path was given with to name a folder; whether there was one. */
  inline bool git_cut_slash_(std::string & path) {
    const bool cut = path.size() > 1 && path.back() == '/';
    if (cut) {
      path.pop_back();
    }
    return cut;
  }

  /** What the symlink `path` holds; empty: it is none. */
  inline std::string git_link_(const std::string & path) {
#ifdef _WIN32
    (void)path;  // git for Windows makes none of what is asked for here
    return std::string();
#else
    char target[1024];
    const ssize_t size = ::readlink(path.c_str(), target, sizeof(target));
    return size < 0 ? std::string() : std::string(target, static_cast<size_t>(size));
#endif
  }

  /** Whether git can search the folder `path`. */
  inline bool git_searchable_(const std::string & path) {
#ifdef _WIN32
    return git_exists_(path);
#else
    return ::access(path.c_str(), X_OK) == 0;
#endif
  }

  /** What a path is to git's walk: a symlink is a file, a FIFO or a socket nothing. */
  enum class GitEntryKind : uint8_t {
    FILE,
    FOLDER,
    JUNCTION,  // Windows: a folder git enters though it leads elsewhere, perhaps back
    OTHER,
    GONE,
    DENIED,  // the user may not look there: git goes on past it
    UNREADABLE,
  };

  /** What `error`, errno's (on Windows GetLastError's), says of the entry asked: GONE, DENIED or UNREADABLE. */
#ifndef _WIN32
  inline GitEntryKind git_failed_kind_(int error) noexcept {
    return error == ENOENT || error == ENOTDIR ? GitEntryKind::GONE
      : error == EACCES || error == EPERM      ? GitEntryKind::DENIED
                                               : GitEntryKind::UNREADABLE;
  }
#else
  inline GitEntryKind git_failed_kind_(DWORD error) noexcept {
    return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? GitEntryKind::GONE
      : error == ERROR_ACCESS_DENIED                                      ? GitEntryKind::DENIED
                                                                          : GitEntryKind::UNREADABLE;
  }
#endif

#ifndef _WIN32
  inline GitEntryKind git_mode_kind_(mode_t mode) noexcept {
    return S_ISDIR(mode)               ? GitEntryKind::FOLDER
      : S_ISREG(mode) || S_ISLNK(mode) ? GitEntryKind::FILE
                                       : GitEntryKind::OTHER;
  }

  inline GitEntryKind git_entry_kind_(int dirFd, const char * path) noexcept {
    struct stat st{};
    return ::fstatat(dirFd, path, &st, AT_SYMLINK_NOFOLLOW) != 0 ? git_failed_kind_(errno) : git_mode_kind_(st.st_mode);
  }
#else
  /** Whether `w`, with `attributes`, is a link as git for Windows' lstat reads it (a symlink; a junction is a
   *  folder, any other reparse point the file or folder its attributes say): 0 no, 1 yes, 2 its tag unreadable. */
  inline uint8_t git_win_link_(const std::wstring & w, DWORD attributes) noexcept {
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) [[likely]] {
      return 0;
    }
    const DWORD tag = fsh_win_reparse_tag(w.c_str());
    return tag == 0 ? 2 : (tag == IO_REPARSE_TAG_SYMLINK ? 1 : 0);
  }

  inline GitEntryKind git_entry_kind_(const std::wstring & path, DWORD attributes) noexcept {
    const uint8_t link = git_win_link_(path, attributes);
    if (link != 0) {
      return link == 1 ? GitEntryKind::FILE : GitEntryKind::UNREADABLE;
    }
    if ((attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      return GitEntryKind::FILE;
    }
    return fsh_win_reparse_tag(path.c_str()) == IO_REPARSE_TAG_MOUNT_POINT ? GitEntryKind::JUNCTION
                                                                           : GitEntryKind::FOLDER;
  }
#endif

  inline GitEntryKind git_entry_kind_(const std::string & path) {
#ifndef _WIN32
    return git_entry_kind_(AT_FDCWD, path.c_str());
#else
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return GitEntryKind::UNREADABLE;
    }
    const DWORD attributes = ::GetFileAttributesW(wide.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
      return git_failed_kind_(::GetLastError());
    }
    return git_entry_kind_(wide, attributes);
#endif
  }

  /** A work tree entry's stat in the fields git's index records, as git reads them (git for Windows' lstat there). */
  struct GitWorkStat {
    uint64_t size = 0;
    uint32_t mtimeSec = 0;
    uint32_t mtimeNsec = 0;
    uint32_t ctimeSec = 0;
    uint32_t ctimeNsec = 0;
    uint32_t dev = 0;  // recorded: git compares an entry's with none
    uint32_t ino = 0;
    uint32_t uid = 0;
    uint32_t gid = 0;
    bool link = false;
    bool exec = false;
    bool other = false;  // a FIFO, a socket or a device, which git compares by its mode and reads never

    bool operator==(const GitWorkStat & other) const = default;
  };

  /** The user git reads as; a system call, so asked once for many folders. */
  inline uint32_t git_user_() noexcept {
#ifndef _WIN32
    return ::geteuid();
#else
    return 0;
#endif
  }

  /** What `path` is, a symlink not followed, at lstat's cost. `lists`: a folder that git can list, as its owner and
   *  mode tell where no ACL may say otherwise; access() is to tell where not. `user`: git_user_()'s. */
  inline GitEntryKind git_folder_kind_(const std::string & path, [[maybe_unused]] uint32_t user, bool & lists) {
    lists = false;
#ifdef __APPLE__
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_OWNERID | ATTR_CMN_ACCESSMASK | ATTR_CMN_EXTENDED_SECURITY;
    asked.dirattr = ATTR_DIR_ENTRYCOUNT;
    struct __attribute__((aligned(4), packed)) {
      uint32_t length;
      attribute_set_t returned;
      uint32_t uid;
      uint32_t mode;
      uint32_t more[8];  // an ACL is cut off: that there is one is enough
    } told;
    if (::getattrlist(path.c_str(), &asked, &told, sizeof(told), FSOPT_NOFOLLOW) != 0) {
      return errno == EINVAL || errno == ENOTSUP ? git_entry_kind_(path) : git_failed_kind_(errno);
    }
    constexpr attrgroup_t OWNED = ATTR_CMN_OWNERID | ATTR_CMN_ACCESSMASK;
    if ((told.returned.commonattr & OWNED) != OWNED) {
      return git_entry_kind_(path);
    }
    // A volume that keeps no count of names is another system's, or far away: its modes may be made up
    lists = (told.returned.commonattr & ATTR_CMN_EXTENDED_SECURITY) == 0 &&
      (told.returned.dirattr & ATTR_DIR_ENTRYCOUNT) != 0 && (told.mode & S_IRUSR) != 0 && told.uid == user;
    return git_mode_kind_(static_cast<mode_t>(told.mode));
#elif defined(__linux__)
    struct stat st{};
    if (::lstat(path.c_str(), &st) != 0) {
      return git_failed_kind_(errno);
    }
    lists = S_ISDIR(st.st_mode) && (st.st_mode & S_IRUSR) != 0 && st.st_uid == user;  // no ACL limits an owner
    return git_mode_kind_(st.st_mode);
#else
    return git_entry_kind_(path);
#endif
  }

  /** FOLDER where git can list the folder `path`, else why not. `user`: git_user_()'s, asked into it where needed. */
  inline GitEntryKind git_listable_(const std::string & path, [[maybe_unused]] std::optional<uint32_t> & user) {
#ifndef _WIN32
    bool lists = false;
#  ifdef __APPLE__
    if (!user) {
      user = git_user_();
    }
    git_folder_kind_(path, *user, lists);  // at less than access() costs
#  endif
    return lists || ::faccessat(AT_FDCWD, path.c_str(), R_OK, AT_EACCESS) == 0 ? GitEntryKind::FOLDER
                                                                               : git_failed_kind_(errno);
#else
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return GitEntryKind::UNREADABLE;
    }
    const HANDLE h = ::CreateFileW(
      wide.c_str(),
      FILE_LIST_DIRECTORY,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,  // a folder
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return git_failed_kind_(::GetLastError());
    }
    ::CloseHandle(h);
    return GitEntryKind::FOLDER;
#endif
  }

  /** Whether `path` is a symlink. */
  inline bool git_is_link_(const std::string & path) {
    return git_entry_kind_(path) == GitEntryKind::FILE && !git_stamp_(path, true).present;
  }

  /** What the disk was asked, each question with its answer. What is kept between calls asks through one of these all
   * it rests on: hold() then leaves none out. */
  class GitReads {
   public:
    /** git_read_'s; one too large makes large(). */
    GitFileRead read(
      const std::string & path, std::string & out, bool noFollow = false, GitFileStamp * stamp = nullptr
    ) {
      const GitFileRead got = this->tryRead(path, out, noFollow, stamp);
      this->large_ = this->large_ || got == GitFileRead::LARGE;
      return got;
    }

    /** As read(), but one too large leaves large() as it was: a HEAD, which its first bytes judge (git_is_head_).
     *  `stamp`, where given: git_read_'s. */
    GitFileRead tryRead(const std::string & path, std::string & out, bool noFollow, GitFileStamp * stamp = nullptr) {
      GitFileStamp & asked = this->ask_(noFollow ? Question::OWN_FILE : Question::FILE, path).stamp;
      const GitFileRead got = git_read_(path, out, noFollow, &asked);
      this->broke_ = this->broke_ || got == GitFileRead::BROKE;
      if (stamp != nullptr) {
        *stamp = asked;
      }
      return got;
    }

    /** Whether a file read was too large, so that only git can tell what rests on these. */
    bool large() const noexcept { return this->large_; }

    /** As for a file read() found too large: one past a limit of git's own, on which it fails. */
    void setLarge() noexcept { this->large_ = true; }

    /** Whether a question failed for a reason of the moment: what rests on these is the call's alone, never kept. */
    bool broke() const noexcept { return this->broke_; }

    /** As for a question that failed so, asked elsewhere. */
    void setBroke() noexcept { this->broke_ = true; }

    /** The stamp of the regular file `path`, as read() takes it, without reading it: for one read in pieces. */
    GitFileStamp file(const std::string & path, bool noFollow) {
      return this->answer_(noFollow ? Question::OWN_FILE : Question::FILE, path).stamp;
    }

    /** The stamp of what `path` leads to, a folder's too. `plain`: as git_entry_stamp_'s. */
    GitFileStamp entry(const std::string & path, bool * plain = nullptr) {
      const Asked & asked = this->answer_(Question::ENTRY, path);
      if (plain != nullptr) {
        *plain = !asked.text.empty();
      }
      return asked.stamp;
    }

    /** git_stat_'s. */
    GitStat stat(const std::string & path) {
      const GitFileStamp & stamp = this->answer_(Question::STAT, path).stamp;
      return stamp.present ? GitStat::THERE : static_cast<GitStat>(stamp.ino);
    }

    /** git_real_folder_'s, with which folder that is. */
    std::string folder(const std::string & path, GitFileStamp * stamp = nullptr) {
      const auto & answer = this->answer_(Question::FOLDER, path);
      if (stamp != nullptr) {
        *stamp = answer.stamp;
      }
      return answer.text;
    }

    /** git_realpath_'s; of a path asked already, the answer it has. */
    std::string real(const std::string & path) {
      const auto asked = std::ranges::find_if(this->asked_, [&path](const Asked & one) {
        return one.question == Question::REAL && one.path == path;
      });
      return asked != this->asked_.end() ? asked->text : this->answer_(Question::REAL, path).text;
    }

    /** git_follow_links_'s, the last name there or not. */
    std::string followed(const std::string & path) { return this->answer_(Question::FOLLOWED, path).text; }

    /** git_entry_kind_'s. */
    GitEntryKind kind(const std::string & path) {
      return static_cast<GitEntryKind>(this->answer_(Question::KIND, path).stamp.ino);
    }

    /** What the symlink `path` holds; empty: it is none. */
    std::string link(const std::string & path) { return this->answer_(Question::LINK, path).text; }

    /** git_is_link_'s, `path` being no folder. */
    bool isLink(const std::string & path) { return !this->answer_(Question::OWN_FILE, path).stamp.present; }

    /** Whether git can search the folder `path`. */
    bool searchable(const std::string & path) { return this->answer_(Question::SEARCHABLE, path).stamp.present; }

    size_t size() const noexcept { return this->asked_.size(); }

    /** Forgets what was asked after the first `size`. */
    void cut(size_t size) { this->asked_.resize(size); }

    /** Takes `other`'s questions too, as asked when the first of the two began. */
    void add(const GitReads & other) {
      this->asked_.insert(this->asked_.end(), other.asked_.begin(), other.asked_.end());
      this->begun_ = std::min(this->begun_, other.begun_);
      this->large_ = this->large_ || other.large_;
      this->broke_ = this->broke_ || other.broke_;
    }

    /** Whether every question has the same answer now. Never after a file as young as its read, which a write may
     *  follow within the file system's tick: its stamp would not tell. */
    bool hold() const {
      return std::ranges::all_of(
               this->asked_,
               [this](const Asked & asked) {
                 return this->aged_(asked.stamp);
               }
             ) &&
        this->same_(true, {});
    }

    /** Whether every question has the same answer now, a stamp by its holds(): never for a file read within a tick of
     *  its change; a ctime alone (a mode changes no rule) is not told, as hold() tells it. `ownSkipped`: a tree's own
     * file (took(path, true)) taken as the same, its events reporting it. */
    bool same(std::string_view ownSkipped = {}) const { return this->same_(false, ownSkipped); }

    /** Notes the file `path` read elsewhere (from a folder's descriptor) as read() would, with its `stamp`. */
    void took(const std::string & path, bool noFollow, const GitFileStamp & stamp) {
      this->ask_(noFollow ? Question::OWN_FILE : Question::FILE, path).stamp = stamp;
    }

    /** same() of the files read alone, those found absent too. */
    bool sameFiles() const {
      return std::ranges::all_of(this->asked_, [](const Asked & asked) {
        if (asked.question != Question::FILE && asked.question != Question::STAT) {
          return true;
        }
        GitFileStamp stamp;
        std::string text;
        answerNow_(asked.question, asked.path, stamp, text);
        return asked.stamp.holds(stamp);
      });
    }

   private:
    enum class Question : uint8_t { FILE, OWN_FILE, ENTRY, STAT, FOLDER, REAL, FOLLOWED, KIND, LINK, SEARCHABLE };

    struct Asked {
      Question question;
      std::string path;
      GitFileStamp stamp;
      std::string text;
    };

    bool same_(bool ctime, std::string_view ownSkipped) const {
      GitFileStamp stamp;
      std::string text;
      return std::ranges::all_of(this->asked_, [&](const Asked & asked) {
        if (asked.question == Question::OWN_FILE && !ownSkipped.empty() && asked.path == ownSkipped) {
          return true;
        }
        answerNow_(asked.question, asked.path, stamp, text);
        return asked.stamp.holds(stamp) && (!ctime || stamp.ctime == asked.stamp.ctime) && text == asked.text;
      });
    }

    /** The place of a new question's answer: one after the entry() of the same path, or a stat() that found a regular
     *  file there, takes that one's. */
    Asked & ask_(Question question, const std::string & path) {
      if (!this->asked_.empty()) {
        Asked & last = this->asked_.back();
        if (
          (last.question == Question::ENTRY || (last.question == Question::STAT && last.stamp.present)) &&
          (question == Question::FILE || question == Question::ENTRY) && last.path == path
        ) {
          last.question = question;
          last.text.clear();  // an entry()'s, which no other question's answer has
          return last;
        }
      }
      return this->asked_.emplace_back(Asked{.question = question, .path = path, .stamp = {}, .text = {}});
    }

    const Asked & answer_(Question question, const std::string & path) {
      Asked & asked = this->ask_(question, path);
#ifndef _WIN32
      errno = 0;
#endif
      answerNow_(question, path, asked.stamp, asked.text);
#ifndef _WIN32
      this->broke_ = this->broke_ || git_broke_(errno);
#endif
      return asked;
    }

    static void answerNow_(Question question, const std::string & path, GitFileStamp & stamp, std::string & text) {
      stamp = GitFileStamp();
      text.clear();
      switch (question) {
        case Question::FILE: stamp = git_stamp_(path, false); break;
        case Question::OWN_FILE: stamp = git_stamp_(path, true); break;
        case Question::ENTRY: {
          bool plain = false;
          stamp = git_entry_stamp_(path, &plain);
          text = plain ? "plain" : "";
          break;
        }
        case Question::STAT: stamp = git_stat_stamp_(path); break;
        case Question::FOLDER: text = git_real_folder_(path, &stamp); break;
        case Question::REAL: text = git_realpath_(path); break;
        case Question::FOLLOWED: text = git_follow_links_(path, GitMissing::LAST); break;
        case Question::KIND: stamp.ino = static_cast<uint64_t>(git_entry_kind_(path)); break;
        case Question::LINK: text = git_link_(path); break;
        case Question::SEARCHABLE: stamp.present = git_searchable_(path); break;
      }
    }

    /** Whether a write since the first question would have moved `stamp`. */
    bool aged_(const GitFileStamp & stamp) const noexcept {
      return !stamp.present || stamp.folder() ||
        (stamp.mtime + tick_(stamp.mtime) < this->begun_ && stamp.ctime + tick_(stamp.ctime) < this->begun_);
    }

    /** How far apart two writes are told, at the coarsest, where one gave `time`. */
    static uint64_t tick_(uint64_t time) noexcept {
#ifdef _WIN32
      constexpr uint64_t second = 10000000;
#else
      constexpr uint64_t second = 1000000000;
#endif
      return time % second == 0 ? 2 * second : second / 50;  // whole seconds: FAT's and HFS+'s are no finer
    }

    std::vector<Asked> asked_;
#ifdef _WIN32
    uint64_t begun_ = fsh_clock_ns() / 100;  // as GitFileStamp::mtime counts
#else
    uint64_t begun_ = fsh_clock_ns();
#endif
    bool large_ = false;
    bool broke_ = false;
  };

  /** The most of a HEAD git reads to tell whether it is one (setup.c validate_headref). */
  inline constexpr size_t GIT_HEAD_TOLD = 255;

  /** The first bytes of the regular file `path` into `out`, at most `size`: how many; -1 when it cannot be read. For a
   *  file git judges by its start alone, too large to read whole. */
  inline int64_t git_read_start_(const std::string & path, char * out, size_t size) {
    FfshFile file = FfshFile::open_regular(path.c_str());
    return file ? file.pread_at_most(out, size, 0) : -1;
  }

  /** Whether git takes a HEAD that starts with `start` for one: "ref:", spaces, then "refs/", or an object id. */
  inline bool git_is_head_start_(std::string_view start) noexcept {
    start = start.substr(0, GIT_HEAD_TOLD);
    if (!start.starts_with("ref:")) {
      return git_is_oid_(start);
    }
    const size_t ref = start.find_first_not_of(" \t\n\r", 4);
    return ref != std::string_view::npos && start.substr(ref).starts_with("refs/");
  }

  /** Whether git takes `head` for a HEAD, by its first bytes as git (setup.c validate_headref); what it holds into
   *  `kept`, empty of a symlink and of one too large to read whole, which each call that asks reads itself. */
  inline bool git_is_head_(const std::string & head, GitReads & reads, std::string & kept) {
#ifndef _WIN32
    static constexpr bool NO_FOLLOW = true;
#else
    static constexpr bool NO_FOLLOW = false;
#endif
    const GitFileRead got = reads.tryRead(head, kept, NO_FOLLOW);
    if (got == GitFileRead::READ) {
      return git_is_head_start_(kept);
    }
    kept.clear();
    if (got == GitFileRead::LARGE) [[unlikely]] {
      char start[GIT_HEAD_TOLD];
      const int64_t read = git_read_start_(head, start, sizeof(start));
      if (read < 0) [[unlikely]] {
        reads.setBroke();  // it opened a moment ago
      }
      return read > 0 && git_is_head_start_({start, static_cast<size_t>(read)});
    }
    return NO_FOLLOW && git_unread_(got) && reads.link(head).starts_with("refs/");
  }

  /** Whether git can search the folders `objects` and `refs`, without which it takes nothing for a repository. */
  inline bool git_has_stores_(const std::string & objects, const std::string & refs, GitReads & reads) {
    return reads.searchable(objects) && reads.searchable(refs);
  }

  /** Whether git takes `gitDir` for a git directory (setup.c is_git_directory): a HEAD, and the common directory's
   *  objects and refs. */
  inline bool git_is_directory_(const std::string & gitDir, const std::string & commonDir, GitReads & reads) {
    std::string head;
    return git_is_head_(gitDir + "/HEAD", reads, head) &&
      git_has_stores_(commonDir + "/objects", commonDir + "/refs", reads);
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

  /** How far up git looks for a repository from `root` (setup.c setup_git_directory_gently_1): no higher than a
   *  volume's root, nor to a ceiling GIT_CEILING_DIRECTORIES sets (git_ceiling_), nor, without
   *  GIT_DISCOVERY_ACROSS_FILESYSTEM, onto another volume than `root`'s (none while it is missing). */
  class GitDiscoveryBound {
   public:
    GitDiscoveryBound(const std::string & root, const std::string & ceilings, bool acrossFilesystem) :
      root_(root), ceiling_(git_ceiling_(root, ceilings)), acrossFilesystem_(acrossFilesystem) {}

    /** The length of the folder git asks after `root[0, length)`; 0 where it asks none. */
    size_t up(size_t length) {
      const size_t parent = watch_parent_folder_len(std::string_view(this->root_).substr(0, length));
      if (parent == 0 || (this->ceiling_ != 0 && parent <= this->ceiling_)) {
        return 0;
      }
#ifndef _WIN32
      if (!this->acrossFilesystem_) {
        if (!this->volume_) {
          const GitFileStamp root = this->stampOf_(this->root_.size());
          this->volume_ = root.present ? root.mtime : NO_VOLUME;  // a folder's mtime holds its volume
        }
        if (*this->volume_ != NO_VOLUME && this->stampOf_(parent).mtime != *this->volume_) {
          return 0;
        }
      }
#endif
      return parent;
    }

    /** Whether `root[0, length)` is a link, or maybe one where it is not there: asked of the disk only where up() did
     *  not ask it. */
    bool isLink(size_t length) const {
      return length >= this->asked_ ? std::ranges::find(this->links_, length) != this->links_.end()
                                    : git_is_link_(this->root_.substr(0, length));
    }

   private:
    GitFileStamp stampOf_(size_t length) {
      bool plain = false;
      const GitFileStamp stamp = git_entry_stamp_(this->root_.substr(0, length), &plain);
      this->asked_ = length;
      if (!plain) [[unlikely]] {
        this->links_.push_back(length);
      }
      return stamp;
    }

    static constexpr uint64_t NO_VOLUME = ~uint64_t{0};  // a root not there yet: no volume compared, as git would not

    // NOLINTNEXTLINE(cppcoreguidelines-avoid-const-or-ref-data-members): lives on its caller's stack only
    const std::string & root_;
    size_t ceiling_;
    bool acrossFilesystem_;
    std::optional<uint64_t> volume_;  // root_'s, once asked
    size_t asked_ = SIZE_MAX;  // stampOf_ was given this length and the longer ones
    std::vector<size_t> links_;  // of those, the ones not known to be plain
  };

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

  /** The copy git reads in place of `path`, a rules or attributes file, `name` from the top: `inIndex`'s where `path`
   *  does not open, a symlink too, but none where a folder has its name. */
  inline GitIndexCopy git_index_copy_(
    const std::string & path, const std::string & name, const GitInIndex & inIndex, std::string & text
  ) {
    text.clear();
    const GitIndexCopy copy = inIndex(name, text);
    if (copy == GitIndexCopy::NONE) [[likely]] {
      return copy;
    }
    std::string own;
    if (git_entry_kind_(path) == GitEntryKind::FOLDER || git_read_file_(path, own, true)) {
      text.clear();
      return GitIndexCopy::NONE;
    }
    return copy;
  }

}  // namespace fast_fs_hash

#endif
