/**
 * git-status-core.h — each named path's status against its work tree's git index, as git diff (the work tree against
 * the index) and git ls-files --others answer it, without a git process. Reads the index, git's config, the
 * attributes files and, asked for the ignored, the ignore files, each call; keeps nothing.
 */

#ifndef _FAST_FS_HASH_GIT_STATUS_CORE_H
#define _FAST_FS_HASH_GIT_STATUS_CORE_H

#include "core/NonCopyable.h"
#include "core/Sha.h"
#include "core/glob.h"
#include "git/GitIgnoreRules.h"
#include "git/GitRepository.h"
#include "git/git-attribute-core.h"
#include "git/git-clean-core.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-filter-core.h"
#include "git/git-folder-core.h"
#include "git/git-index-core.h"
#include "git/git-index-entries.h"
#include "git/git-repository-core.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <array>
#include <deque>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#ifndef _WIN32
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/attr.h>
#endif

namespace fast_fs_hash {

  // A path's status: each value's index in the JS side's GIT_STATUS_NAMES.
  inline constexpr uint8_t GIT_STATUS_CLEAN = 0;
  inline constexpr uint8_t GIT_STATUS_MODIFIED = 1;
  inline constexpr uint8_t GIT_STATUS_ADDED = 2;
  inline constexpr uint8_t GIT_STATUS_DELETED = 3;
  inline constexpr uint8_t GIT_STATUS_UNTRACKED = 4;
  inline constexpr uint8_t GIT_STATUS_UNMERGED = 5;
  inline constexpr uint8_t GIT_STATUS_UNKNOWN = 6;
  inline constexpr uint8_t GIT_STATUS_TRACKED = 7;  // no entry of its own, entries below it: git ls-files lists them
  inline constexpr uint8_t GIT_STATUS_IGNORED = 8;  // untracked, left out by git's ignore rules
  inline constexpr uint8_t GIT_STATUS_ABSENT = 9;  // neither on disk nor in the index
  inline constexpr uint8_t GIT_STATUS_RETYPED = 10;  // GitEntryJudge's: modified, from a file to a symlink or back
  inline constexpr uint8_t GIT_STATUS_NESTED =
    11;  // GitEntryJudge's: a folder with a .git is there, git_nested_head_'s to tell
  inline constexpr uint8_t GIT_STATUS_DENIED = 12;  // GitEntryJudge's: the user may not look, git names it in an error

  inline constexpr uint8_t GIT_STATUS_FOLDER = 13;  // git_status_untracked_'s: a folder, what it holds tells

  /** What a failed stat says, `kind` git_failed_kind_'s. */
  inline constexpr uint8_t git_failed_status_(GitEntryKind kind) noexcept {
    return kind == GitEntryKind::GONE ? GIT_STATUS_DELETED
      : kind == GitEntryKind::DENIED  ? GIT_STATUS_DENIED
                                      : GIT_STATUS_UNKNOWN;
  }

  // git_status_blob_id_'s outcomes.
  inline constexpr uint8_t GIT_BLOB_READ = 0;
  inline constexpr uint8_t GIT_BLOB_FAILED = 1;
  inline constexpr uint8_t GIT_BLOB_CR = 2;
  inline constexpr uint8_t GIT_BLOB_OTHER = 3;

  struct GitStatusEntry {
    std::string name;
    GitIndexEntry entry;
  };

  /** ASCII case fold, as git compares paths under core.ignoreCase. */
  inline bool git_status_less_(std::string_view left, std::string_view right, bool fold) noexcept {
    if (!fold) {
      return left < right;
    }
    const size_t common = std::min(left.size(), right.size());
    for (size_t i = 0; i < common; ++i) {
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const auto one = static_cast<unsigned char>(left[i] >= 'A' && left[i] <= 'Z' ? left[i] | 0x20 : left[i]);
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const auto two = static_cast<unsigned char>(right[i] >= 'A' && right[i] <= 'Z' ? right[i] | 0x20 : right[i]);
      if (one != two) {
        return one < two;
      }
    }
    return left.size() < right.size();
  }

  /** Hash and equality of index names, ASCII-folded under core.ignoreCase. */
  struct GitStatusNameHash {
    using is_transparent = void;
    bool fold;
    size_t operator()(std::string_view name) const noexcept {
      if (!this->fold) {
        return std::hash<std::string_view>{}(name);
      }
      uint64_t hash = 14695981039346656037ULL;
      for (const char byte : name) {
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        hash = (hash ^ static_cast<unsigned char>(byte >= 'A' && byte <= 'Z' ? byte | 0x20 : byte)) * 1099511628211ULL;
      }
      return static_cast<size_t>(hash);
    }
  };
  struct GitStatusNameEqual {
    using is_transparent = void;
    bool fold;
    bool operator()(std::string_view one, std::string_view two) const noexcept {
      return this->fold ? !git_status_less_(one, two, true) && !git_status_less_(two, one, true) : one == two;
    }
  };

  /** A path with its GitStatusPathHash, worked out once for what it shares with others: its folder's. */
  struct GitStatusPath {
    std::string_view name;
    size_t hash;
  };

  /** GitStatusNameHash of a path's folder, `/` at its end, and of its name there, together. */
  struct GitStatusPathHash {
    using is_transparent = void;
    GitStatusNameHash of;
    size_t operator()(const GitStatusPath & path) const noexcept { return path.hash; }
    size_t operator()(std::string_view path) const noexcept {
      const size_t base = path.rfind('/') + 1;
      return join(this->of(path.substr(0, base)), this->of(path.substr(base)));
    }
    static size_t join(size_t folder, size_t name) noexcept { return (folder * 31) + name; }
  };
  struct GitStatusPathEqual {
    using is_transparent = void;
    GitStatusNameEqual of;
    static std::string_view name(std::string_view path) noexcept { return path; }
    static std::string_view name(const GitStatusPath & path) noexcept { return path.name; }
    bool operator()(const auto & one, const auto & two) const noexcept { return this->of(name(one), name(two)); }
  };

  /** What the folders below a work tree's top say of the paths in them, each folder read once a query: git takes
   *  nothing behind a symlink as the work tree's. */
  class GitStatusFolders {
   public:
    explicit GitStatusFolders(const std::string & top) : topLen_(top.size()) {}

    /** GIT_STATUS_CLEAN where `folder` (the top or below it) and those above it are folders, GIT_STATUS_DELETED where
     * one is a symlink, a file or gone, GIT_STATUS_DENIED or _UNKNOWN where one cannot be read. */
    uint8_t read(const std::string & folder) {
      return folder.size() <= this->topLen_ ? GIT_STATUS_CLEAN : this->of_(folder).answer;
    }

    /** Whether git looks for untracked files in `folder`, below the top: `enters(folder)`, of one read() finds. One of
     *  its own (`holds`) git finds only where it can list it. */
    template <typename Enters>
    bool entered(const std::string & folder, const Enters & enters, bool holds) {
      Folder & known = this->of_(folder);
      if (!known.entered) {
        known.entered = known.answer == GIT_STATUS_CLEAN && enters(folder);
      }
      return *known.entered && (!holds || this->listed_(folder, known));
    }

    /** Whether git can list `top`. */
    bool listed(const std::string & top) { return this->listed_(top, this->top_); }

   private:
    struct Folder {
      uint8_t answer = GIT_STATUS_CLEAN;
      std::optional<bool> entered;
      std::optional<bool> listed;  // none: to ask
    };

    /** `folder`, below the top: up to a folder read before, then down, as a path may hold more of them than a pool
     *  thread's stack has room for. */
    Folder & of_(const std::string & folder) {
      if (const auto known = this->folders_.find(folder); known != this->folders_.end()) {
        return known->second;
      }
      const std::string_view text = this->texts_.emplace_back(folder);  // the keys added: views into it
      Folder & asked = this->folders_[text];  // stays in place while the folders above are added
      uint8_t answer = GIT_STATUS_CLEAN;
      size_t end = folder.rfind('/');
      for (; end > this->topLen_; end = folder.rfind('/', end - 1)) {
        if (const auto above = this->folders_.find(text.substr(0, end)); above != this->folders_.end()) {
          answer = above->second.answer;
          break;
        }
      }
      while ((end = folder.find('/', end + 1)) != std::string::npos) {
        const std::string above = folder.substr(0, end);
        answer = this->readBelow_(answer, above, this->folders_[text.substr(0, end)]);
      }
      this->readBelow_(answer, folder, asked);
      return asked;
    }

    /** Reads `folder` into `known`, `above` being the answer of the one above it; its answer. */
    uint8_t readBelow_(uint8_t above, const std::string & folder, Folder & known) {
      known.answer = above;
      if (above == GIT_STATUS_CLEAN) {
        this->readOne_(folder, known);
      }
      return known.answer;
    }

    bool listed_(const std::string & folder, Folder & known) {
      if (!known.listed) {
        known.listed = git_listable_(folder, this->user_) == GitEntryKind::FOLDER;
      }
      return *known.listed;
    }

    void readOne_(const std::string & folder, Folder & known) {
      bool lists = false;
      const GitEntryKind kind = git_folder_kind_(folder, this->euid_(), lists);
      known.answer = kind == GitEntryKind::FOLDER || kind == GitEntryKind::JUNCTION ? GIT_STATUS_CLEAN
        : kind == GitEntryKind::FILE || kind == GitEntryKind::OTHER                 ? GIT_STATUS_DELETED
                                                                                    : git_failed_status_(kind);
      if (lists) {
        known.listed = true;
      }
    }

    /** git_user_(), asked once a query, where a folder is read. */
    uint32_t euid_() {
      if (!this->user_) {
        this->user_ = git_user_();
      }
      return *this->user_;
    }

    size_t topLen_;
    std::optional<uint32_t> user_;
    Folder top_;
    std::deque<std::string> texts_;  // the bytes of folders_'s keys, each a path asked: memory linear in what is asked
    std::unordered_map<std::string_view, Folder> folders_;
  };

  /** Untracked for a file or symlink git ls-files --others lists at `path`, GIT_STATUS_FOLDER for a folder git reaches,
   *  absent where nothing is there, else unknown; `holding()` (index entries lie below it): tracked, for a file as
   *  itself. `enters(folder)`: false of a nested repository. */
  template <typename Enters, typename Holding>
  inline uint8_t git_status_untracked_(
    const std::string & top,
    const std::string & path,
    bool fold,
    GitStatusFolders & folders,
    const Enters & enters,
    const Holding & holding
  ) {
    uint8_t code = GIT_STATUS_UNTRACKED;
#ifdef _WIN32
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return GIT_STATUS_UNKNOWN;
    }
    const DWORD attributes = ::GetFileAttributesW(wide.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
      const DWORD error = ::GetLastError();
      // ERROR_DIRECTORY: a file on the way where a folder is named
      return holding() ? GIT_STATUS_TRACKED
        : error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND || error == ERROR_DIRECTORY
        ? GIT_STATUS_ABSENT
        : GIT_STATUS_UNKNOWN;
    }
    if ((attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 && holding()) {
      return GIT_STATUS_TRACKED;
    }
    const GitEntryKind kind = git_entry_kind_(wide, attributes);
    if (kind == GitEntryKind::FOLDER) {
      code = GIT_STATUS_FOLDER;
    } else if (kind != GitEntryKind::FILE) {
      return GIT_STATUS_UNKNOWN;  // a junction, which git reads as a folder (a link to one is a link: git lists it)
    }
#else
    struct stat st{};
    if (::lstat(path.c_str(), &st) != 0) {
      const bool gone = errno == ENOENT || errno == ENOTDIR;
      return holding() ? GIT_STATUS_TRACKED : gone ? GIT_STATUS_ABSENT : GIT_STATUS_UNKNOWN;
    }
    if (!S_ISREG(st.st_mode) && holding()) {
      return GIT_STATUS_TRACKED;  // a file answers as itself; any other kind may stand where entries lie
    }
    if (S_ISDIR(st.st_mode)) {
      code = GIT_STATUS_FOLDER;
    } else if (!S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode)) {
      return GIT_STATUS_UNKNOWN;  // a FIFO or a socket: git lists neither as untracked
    }
#endif
    for (size_t start = watch_below_len(top);;) {
      const size_t slash = path.find('/', start);
      const size_t end = slash == std::string::npos ? path.size() : slash;
      if (GitStatusNameEqual{fold}(std::string_view(path).substr(start, end - start), ".git")) {
        return GIT_STATUS_UNKNOWN;  // git's own files, a worktree's gitfile too: git lists none
      }
      if (slash == std::string::npos) {
        break;
      }
      if (!folders.entered(path.substr(0, slash), enters, path.find('/', slash + 1) == std::string::npos)) {
        return GIT_STATUS_UNKNOWN;  // git lists the link, or a nested repository's folder
      }
      start = slash + 1;
    }
    return path.rfind('/') + 1 != watch_below_len(top) || folders.listed(top) ? code : GIT_STATUS_UNKNOWN;
  }

  /** A tracked file's answer where a folder is now: its files are untracked, but git compares a repository's commit. */
  inline uint8_t git_status_folder_(const std::string & path, GitStatusFolders & folders) {
    if (!git_exists_(path + "/.git")) {
      return GIT_STATUS_DELETED;
    }
    const uint8_t above = folders.read(path.substr(0, watch_parent_folder_len(path)));
    return above == GIT_STATUS_CLEAN ? GIT_STATUS_NESTED : above;
  }

#ifdef FSOPT_NOFOLLOW_ANY
  /** lstat at its cost, with two things more: into `found`, `path`'s last name as the disk has it, which the volume may
   *  fold to the one asked, and into `names`, of a folder, how many names it holds (UINT32_MAX: the volume keeps none).
   *  -1 as lstat; also, with ELOOP, where a folder on the way is a symlink, and with EINVAL where any of it is not
   * told. */
  inline int git_lstat_apple_(const char * path, struct stat & st, std::string & found, uint32_t & names) {
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME |
      ATTR_CMN_OWNERID | ATTR_CMN_GRPID | ATTR_CMN_ACCESSMASK | ATTR_CMN_FILEID;
    asked.dirattr = ATTR_DIR_ENTRYCOUNT;
    asked.fileattr = ATTR_FILE_DATALENGTH;
    struct __attribute__((aligned(4), packed)) {
      uint32_t length;
      attribute_set_t returned;
      attrreference_t name;
      dev_t dev;
      struct timespec mtime;
      struct timespec ctime;
      uint32_t uid;
      uint32_t gid;
      uint32_t mode;
      uint64_t ino;
      union __attribute__((packed)) {
        uint32_t names;  // a folder's
        off_t size;
      };
      char text[1024];
    } told;
    found.clear();
    names = UINT32_MAX;
    if (::getattrlist(path, &asked, &told, sizeof(told), FSOPT_NOFOLLOW_ANY) != 0) {
      return -1;
    }
    const bool folder = S_ISDIR(told.mode);
    if (told.returned.commonattr != asked.commonattr || (!folder && told.returned.fileattr != asked.fileattr)) {
      errno = EINVAL;
      return -1;
    }
    st.st_mode = static_cast<mode_t>(told.mode);
    st.st_dev = told.dev;
    st.st_mtimespec = told.mtime;
    st.st_ctimespec = told.ctime;
    st.st_uid = told.uid;
    st.st_gid = told.gid;
    st.st_ino = told.ino;
    if (!folder) {
      st.st_size = told.size;
    } else if (told.returned.dirattr == asked.dirattr) {
      names = told.names;
    }
    found.assign(reinterpret_cast<const char *>(&told.name) + told.name.attr_dataoffset, told.name.attr_length - 1);
    return 0;
  }
#endif
#ifndef _WIN32
  /** What git compares of the stat `s` into `st`; a folder's, which only GitEntryJudge::hashed asks, is `other`. */
  inline void git_work_stat_(const struct stat & s, GitWorkStat & st) noexcept {
    st.link = S_ISLNK(s.st_mode);
    st.other = !st.link && !S_ISREG(s.st_mode);
#  ifdef __APPLE__
    const struct timespec & mtime = s.st_mtimespec;
    const struct timespec & ctime = s.st_ctimespec;
#  else
    const struct timespec & mtime = s.st_mtim;
    const struct timespec & ctime = s.st_ctim;
#  endif
    st.size = static_cast<uint64_t>(s.st_size);
    st.mtimeSec = static_cast<uint32_t>(mtime.tv_sec);
    st.mtimeNsec = static_cast<uint32_t>(mtime.tv_nsec);
    st.ctimeSec = static_cast<uint32_t>(ctime.tv_sec);
    st.ctimeNsec = static_cast<uint32_t>(ctime.tv_nsec);
    st.dev = static_cast<uint32_t>(s.st_dev);
    st.ino = static_cast<uint32_t>(s.st_ino);
    st.uid = static_cast<uint32_t>(s.st_uid);
    st.gid = static_cast<uint32_t>(s.st_gid);
    st.exec = (s.st_mode & S_IXUSR) != 0;
  }
#endif

  /** `path`'s stat into `st`: GIT_STATUS_CLEAN for all but a folder, else its answer: deleted when absent or behind a
   *  symlinked folder (another folder's file), git_status_folder_'s for a folder, denied or unknown when not read.
   *  `found`: its last name on disk, empty where that costs more. */
  inline uint8_t git_status_lstat_(
    const std::string & path, GitStatusFolders & folders, GitWorkStat & st, [[maybe_unused]] std::string * found
  ) {
#ifdef _WIN32
    std::wstring w;
    WIN32_FILE_ATTRIBUTE_DATA d;
    if (!git_wide_(path, w) || !::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &d)) {
      return git_failed_status_(git_failed_kind_(::GetLastError()));
    }
    const uint8_t link = git_win_link_(w, d.dwFileAttributes);
    if (link == 2) {
      return GIT_STATUS_UNKNOWN;
    }
    st.link = link == 1;
    if (!st.link && (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      return git_status_folder_(path, folders);  // a junction too: git reads it as a folder
    }
    if (const uint8_t above = folders.read(path.substr(0, watch_parent_folder_len(path))); above != GIT_STATUS_CLEAN) {
      return above;
    }
    st.size = (static_cast<uint64_t>(d.nFileSizeHigh) << 32) | d.nFileSizeLow;
    // 100 ns ticks since 1601; git records the creation time as ctime, and no inode, owner, group or exec bit.
    // Signed, as git's filetime_to_timespec: a time before 1970 truncates toward zero.
    const auto unix = [](const FILETIME & ft, uint32_t & sec, uint32_t & nsec) {
      const int64_t ticks = static_cast<int64_t>((static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime) -
        116444736000000000LL;
      sec = static_cast<uint32_t>(ticks / 10000000LL);
      nsec = static_cast<uint32_t>((ticks % 10000000LL) * 100LL);
    };
    unix(d.ftLastWriteTime, st.mtimeSec, st.mtimeNsec);
    unix(d.ftCreationTime, st.ctimeSec, st.ctimeNsec);
#else
    struct stat s{};
#  ifdef AT_SYMLINK_NOFOLLOW_ANY
    // macOS: no folder on the way is a symlink, at lstat's cost. ELOOP: one is, perhaps above the top; EINVAL: too old.
    uint32_t names = 0;
    int failed = found == nullptr ? ::fstatat(AT_FDCWD, path.c_str(), &s, AT_SYMLINK_NOFOLLOW_ANY)
                                  : git_lstat_apple_(path.c_str(), s, *found, names);
    const bool ask = failed != 0 && (errno == ELOOP || errno == EINVAL);
    if (ask) {
      failed = ::lstat(path.c_str(), &s);
    }
#  else
    const int failed = ::lstat(path.c_str(), &s);
    constexpr bool ask = true;
#  endif
    if (failed != 0) {
      return git_failed_status_(git_failed_kind_(errno));
    }
    if (S_ISDIR(s.st_mode)) {
      return git_status_folder_(path, folders);
    }
    if (ask) {
      if (
        const uint8_t above = folders.read(path.substr(0, watch_parent_folder_len(path))); above != GIT_STATUS_CLEAN
      ) {
        return above;
      }
    }
    git_work_stat_(s, st);
#endif
    return GIT_STATUS_CLEAN;
  }

  /** The blob id git gives `path`'s content of `size` bytes (a symlink: its target) into `out`: GIT_BLOB_READ, else
   *  GIT_BLOB_FAILED when it cannot be read as that many bytes (gone, or changed meanwhile), GIT_BLOB_CR when
   *  `stopAtCR` and a byte is a CR, or GIT_BLOB_OTHER, no id made, when a file does not start with `start`. */
  inline uint8_t git_status_blob_id_(
    const std::string & path,
    bool link,
    uint64_t size,
    bool sha256,
    bool stopAtCR,
    uint8_t * out,
    std::string_view start = {}
  ) {
    Sha sha(sha256);
    const std::string header = "blob " + std::to_string(size);
    sha.update(header.data(), header.size() + 1);  // its NUL ends it
    if (link) {
#ifdef _WIN32
      return GIT_BLOB_FAILED;  // never asked: a link's answer is unknown there
#else
      std::string target(static_cast<size_t>(size) + 1, '\0');
      const ssize_t got = ::readlink(path.c_str(), target.data(), target.size());
      if (got < 0 || static_cast<uint64_t>(got) != size) {
        return GIT_BLOB_FAILED;
      }
      sha.update(target.data(), static_cast<size_t>(got));
#endif
    } else {
      FfshFile file = FfshFile::open_regular(path.c_str());
      if (!file) {
        return GIT_BLOB_FAILED;
      }
      uint8_t buf[65536];
      uint64_t left = size;
      for (;;) {
        const int64_t got = file.read_at_most(buf, sizeof(buf));
        if (got < 0 || static_cast<uint64_t>(got) > left) {
          return GIT_BLOB_FAILED;
        }
        if (got == 0) {
          break;
        }
        if (stopAtCR && std::memchr(buf, '\r', static_cast<size_t>(got)) != nullptr) {
          return GIT_BLOB_CR;
        }
        const uint64_t at = size - left;
        if (at < start.size()) {
          const size_t compared = std::min(start.size() - static_cast<size_t>(at), static_cast<size_t>(got));
          if (std::memcmp(buf, start.data() + at, compared) != 0) {
            return GIT_BLOB_OTHER;
          }
        }
        sha.update(buf, static_cast<size_t>(got));
        left -= static_cast<uint64_t>(got);
      }
      if (left != 0) {
        return GIT_BLOB_FAILED;
      }
    }
    sha.final(out);
    return GIT_BLOB_READ;
  }

  /** The entries of the work tree at `top` git compares with nothing on disk: those marked assume-unchanged, and those
   *  marked skip-worktree but, in a sparse checkout, for what is on disk all the same: there git drops the mark. */
  class GitUncheckedEntries : NonCopyable {
   public:
    GitUncheckedEntries(const std::string & top, const GitConfig & config) :
      top_(top), drops_(config.sparseCheckout && !config.sparseExpectsFiles) {}

    /** Fastest asked in the index's order: a folder not on disk is looked for once. */
    bool holds(const std::string & name, const GitIndexEntry & entry) {
      return (entry.flags & 0x8000) != 0 || this->skipped(name, entry);
    }

    /** Whether it is marked skip-worktree, a mark git drops for a file on disk in a sparse checkout. */
    bool skipped(const std::string & name, const GitIndexEntry & entry) {
      return (entry.extended & 0x4000) != 0 && !(this->drops_ && this->onDisk_(name));
    }

   private:
    bool onDisk_(const std::string & name) {
      if (!this->gone_.empty() && name.starts_with(this->gone_)) {
        return false;
      }
      if (this->there_(name, name.size())) {
        return true;
      }
      for (size_t end = name.rfind('/'); end != std::string::npos && end != 0; end = name.rfind('/', end - 1)) {
        if (name.compare(0, end + 1, this->found_) == 0) {
          break;
        }
        if (this->there_(name, end)) {
          this->found_.assign(name, 0, end + 1);
          break;
        }
        this->gone_.assign(name, 0, end + 1);
      }
      return false;
    }

    bool there_(const std::string & name, size_t length) {
      this->path_.assign(this->top_).resize(watch_below_len(this->top_), '/');
      this->path_.append(name, 0, length);
#ifdef _WIN32
      std::wstring w;
      return git_wide_(this->path_, w) && ::GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
      struct stat st;
      return ::lstat(this->path_.c_str(), &st) == 0;
#endif
    }

    const std::string & top_;
    const bool drops_;
    std::string path_;
    std::string gone_;  // the last folder found missing, with its `/`
    std::string found_;  // the last one found there
  };

  /** The files a sparse checkout takes, as git's path_in_sparse_checkout reads info/sparse-checkout: under
   *  core.sparseCheckoutCone by the folders its patterns name (add_pattern_to_hashsets) while each is a cone pattern,
   *  else as gitignore patterns, the last one matching deciding and a path none decides taking its folder's answer. */
  class GitSparseCheckout : NonCopyable {
   public:
    /** Reads the patterns of the work tree whose git directory is `gitDir`. */
    GitSparseCheckout(const std::string & gitDir, const GitConfig & config) :
      fold_(config.ignoreCase == 1), cone_(config.sparseCheckoutCone) {
      const std::string path = gitDir + "/info/sparse-checkout";
      std::string text;
      const GitFileRead got = git_read_(path, text);
      if (got == GitFileRead::FOLDER || (got == GitFileRead::OTHER && git_entry_kind_(path) != GitEntryKind::GONE)) {
        this->told_ = false;  // a folder or a device: what git reads of it is its size's to tell
      } else if (got != GitFileRead::READ || text.size() >= GIT_RULES_SIZE) {
        this->all_ = true;  // add_patterns fails, or ignores a file so large: git takes every path
      } else {
        this->parse_(text);
      }
    }

    /** Whether git takes the file `name`, from the top; none where only git can tell. */
    std::optional<bool> holds(std::string_view name) const {
      if (this->all_ || !this->told_) {
        return this->all_ ? std::optional(true) : std::nullopt;
      }
      std::string path(name);
      if (this->cone_) {
        path.insert(0, 1, '/');
        size_t slash = path.rfind('/');  // 0: a file at the top, always in
        if (
          this->full_ || slash == 0 || this->has_(this->recursive_, path) ||
          this->has_(this->parents_, path.substr(0, slash))
        ) {
          return true;
        }
        for (; slash != 0; slash = path.rfind('/', slash - 1)) {
          if (this->has_(this->recursive_, path.substr(0, slash))) {
            return true;
          }
        }
        return false;
      }
      bool folder = false;
      for (size_t end = path.size(); end != 0; folder = true) {
        path.resize(end);
        if (const int verdict = this->rules_.verdict(path.c_str(), folder, this->fold_); verdict != 0) {
          return verdict > 0;
        }
        end = path.find_last_of('/') == std::string::npos ? 0 : path.find_last_of('/');
      }
      return false;
    }

   private:
    /** As add_patterns_from_buffer: each line but an empty one or a comment, cut at its CR or a NUL, its trailing
     *  spaces as trim_trailing_spaces cuts them (none after an escape, nor in a line ending in one). */
    void parse_(std::string_view text) {
      text.remove_prefix(text.starts_with("\xEF\xBB\xBF") ? 3 : 0);
      for (size_t start = 0; start < text.size();) {
        const size_t end = std::min(text.find('\n', start), text.size());
        std::string_view line = text.substr(start, end - start);
        start = end + 1;
        if (line.empty() || line[0] == '#') {
          continue;
        }
        line.remove_suffix(line.back() == '\r' ? 1 : 0);
        line = line.substr(0, line.find('\0'));
        size_t cut = std::string_view::npos;
        for (size_t i = 0; i < line.size(); ++i) {
          if (line[i] == ' ') {
            cut = std::min(cut, i);
            continue;
          }
          if (line[i] == '\\' && ++i == line.size()) {
            cut = std::string_view::npos;
            break;
          }
          cut = std::string_view::npos;
        }
        const std::string pattern(line.substr(0, cut));
        this->rules_.add(pattern);
        if (this->cone_ && !this->addCone_(pattern)) {
          this->cone_ = false;  // "disabling cone pattern matching"
          this->recursive_.clear();
          this->parents_.clear();
        }
      }
    }

    /** add_pattern_to_hashsets: false where `line` is no cone pattern. */
    bool addCone_(std::string_view line) {
      const bool negative = line.starts_with('!');
      line.remove_prefix(negative ? 1 : 0);
      const bool folder = line.ends_with('/');
      line.remove_suffix(folder ? 1 : 0);
      if (line == "/*" && negative == folder) {
        this->full_ = !negative;
        return true;
      }
      if (line.size() < 2 || line[0] != '/' || line.find("**") != std::string_view::npos || (!folder && line != "/*")) {
        return false;
      }
      const auto glob = [](char c) noexcept {
        return c == '*' || c == '?' || c == '[' || c == '\\';
      };
      for (size_t i = 1; i < line.size(); ++i) {
        const char next = i + 1 < line.size() ? line[i + 1] : '\0';
        if (
          glob(line[i]) && line[i - 1] != '\\' && !(line[i] == '\\' && glob(next)) &&
          !(line[i - 1] == '/' && line[i] == '*' && next == '\0')
        ) {
          return false;
        }
      }
      // As dup_and_filter_pattern: each escape dropped, then a `/*` at the end
      std::string name;
      for (size_t i = 0; i < line.size(); ++i) {
        i += line[i] == '\\' ? 1 : 0;
        if (i < line.size()) {
          name += this->fold_ ? lower_(line[i]) : line[i];
        }
      }
      if (name.size() > 2 && name.ends_with("/*")) {
        name.resize(name.size() - 2);
      }
      if (line.size() > 2 && line.ends_with("/*")) {
        // `!/a/*/`: of the folder `/a/` named before, its own files alone
        const auto named = this->recursive_.find(name);
        if (!negative || named == this->recursive_.end()) {
          return false;
        }
        this->recursive_.erase(named);
        this->parents_.insert(std::move(name));
        return true;
      }
      const bool repeated = this->parents_.contains(name);
      this->recursive_.insert(std::move(name));
      return !negative && !repeated;
    }

    static char lower_(char c) noexcept { return c >= 'A' && c <= 'Z' ? static_cast<char>(c | 0x20) : c; }

    template <typename Set>
    bool has_(const Set & set, std::string key) const {
      if (this->fold_) {
        std::ranges::transform(key, key.begin(), lower_);
      }
      return set.contains(key);
    }

    bool fold_;  // core.ignoreCase: names compared as fspathcmp does
    bool cone_;  // still in cone mode
    bool all_ = false;  // no patterns read: every path is in
    bool told_ = true;
    bool full_ = false;  // a `/*` last, no `!/*/` after it
    std::unordered_multiset<std::string> recursive_;  // the folders all below which is in, `/` first, none at the end
    std::unordered_set<std::string> parents_;  // the folders whose own files alone are in
    IgnoreRules rules_;  // every pattern, for when no cone holds
  };

  /** What became of the files of index entries in the work tree at `top`, each asked by its path as `top` is spelled.
   * For one thread: it keeps what it reads of folders and attributes. */
  class GitEntryJudge : NonCopyable {
   public:
    GitStatusFolders folders;
    GitUncheckedEntries unchecked;
    /** Of a file of() has last called clean: its content is the entry's and its stat is not. Or called modified: git
     * status alone lists it, as git diff finds nothing in the FIFO or the empty file there (whatever a filter makes of
     * that), nor in the entry. */
    bool touched = false;
    /** The file was another once read than its stat said: an answer of that read would be of two states. */
    bool moved = false;
    /** Of a file of() called modified, under a filter: as INDEX it was not asked of it where its stat tells it may have
     *  changed, and git diff then compares what it makes of it, once. */
    bool compares = false;
    bool asks = false;  // it may start a filter's program: one judge at a time, the files in the index's order
    /** A program must tell the file, and it may not ask. */
    bool deferred = false;
    /** Of a file whose content was to tell: its stat is not the entry's, as git compares them (Seen::moves). Where it
     *  is, the file may have changed since, as new as the index. */
    bool restatted = false;
    /** Of a file of() called unknown: git hashes it (racy, or where it refreshes its stat moved, but one of another
     *  size it does not convert) and fails there on a core.bigFileThreshold it cannot read, having opened it. */
    bool unhashable = false;
    /** Of a file whose blob was not told: git cannot open it, which it does before it converts it. */
    bool unopened = false;
    const std::string * named = nullptr;  // the index's name of the file, where the path may spell it otherwise
    static constexpr int READS_MAX = 3;  // of a file that moves at each
    static constexpr uint64_t READ_AT_ONCE = 65536;  // git_status_blob_id_'s buffer: a longer content is several reads

    /** A file's blob as git would store it. */
    struct Blob {
      uint8_t oid[GIT_OID_MAX];
      uint64_t size = 0;
      GitCleaning how;  // its encoding valid while the judge lives
      bool other = false;  // not the content of the id it was held against, told by its start: oid not made
    };

    /** Which git is answered for, where a file's stat does not tell. */
    enum class As : uint8_t {
      STATUS,  // git status: one it does not convert, of another size than the index recorded, is modified (git 2.98;
               // before, a converted one too), else its blob's id tells
      INDEX,  // the blob's id tells, whatever git diff then finds (`compares`)
      // status(): its content tells, against what git reads for the index's blob, once git status' refresh hashed
      // a file whose stat moved, but one of another size it does not convert (failing on a threshold it cannot read)
      DIFF,
      UNREFRESHED,  // INDEX, for git diff without diff.autoRefreshIndex: one its stat alone changed is modified, unread
      HASHED,  // git hash-object, by hashed() alone: a link stands for the file it leads to
    };

    /** `index`: the stamp of the index read (GitIndexTable::stamp); `objects`: those `inIndex` reads; `programs`: the
     *  call's. */
    GitEntryJudge(
      GitRepository & repository,
      const GitSettings & settings,
      const std::string & top,
      const GitFileStamp & index,
      GitInIndex inIndex,
      GitFilterPrograms & programs,
      GitIndexObjects & objects,
      As as
    ) :
      folders(top),
      unchecked(top, settings.config),
      repository_(repository),
      settings_(settings),
      top_(top),
      inIndex_(std::move(inIndex)),
      programs_(programs),
      objects_(objects),
      as_(as),
#ifdef _WIN32
      indexSec_((index.mtime / 10000000ULL) - 11644473600ULL),
      indexNsec_((index.mtime % 10000000ULL) * 100) {
    }  // git_stamp_'s FILETIME ticks
#else
      indexSec_(index.mtime / 1000000000ULL),
      indexNsec_(index.mtime % 1000000000ULL) {
    }
#endif

    /** Whether the file of `entry` may have changed with its stat kept, as it changed no sooner than the index did. */
    bool racy(const GitIndexEntry & entry) const noexcept {
      const uint32_t sec = entry.field(2);
      return this->settings_.config.useNanosec
        ? this->indexSec_ < sec || (this->indexSec_ == sec && this->indexNsec_ <= entry.field(3))
        : this->indexSec_ <= sec;
    }

    /** `entry`, no submodule's, against the file `path`: GIT_STATUS_CLEAN, _MODIFIED, _RETYPED, _ADDED
     *  (git add --intent-to-add), _DELETED, _NESTED, _DENIED, or _UNKNOWN where only git can tell, or it moves at each
     *  of READS_MAX reads. `found`: git_status_lstat_'s. */
    uint8_t of(const std::string & path, const GitIndexEntry & entry, std::string * found = nullptr) {
      for (int reads = 1;; ++reads) {
        const uint8_t code = this->of_(path, entry, found);
        if (!this->moved || reads == READS_MAX) [[likely]] {
          return code;
        }
      }
    }

    /** What the stat of `path`, into `st`, tells alone: GIT_STATUS_CLEAN, the file `entry` recorded; _MODIFIED, one
     *  whose content is to tell, or `entry` null; _ABSENT, no regular file git can look at. */
    uint8_t recorded(const std::string & path, const GitIndexEntry * entry, GitWorkStat & st) {
      if (git_status_lstat_(path, this->folders, st, nullptr) != GIT_STATUS_CLEAN || st.link || st.other) {
        return GIT_STATUS_ABSENT;
      }
      if (entry == nullptr) {
        return GIT_STATUS_MODIFIED;
      }
      const Seen seen = this->seen_(*entry, st);
      return seen.moves || seen.racy ? GIT_STATUS_MODIFIED : GIT_STATUS_CLEAN;
    }

    /** How git converts the file `path` of stat `st`: what blob(), hashFails() and converts() take as `by`. */
    GitConversion conversion(const std::string & path, const GitWorkStat & st) {
      return st.link ? GitConversion() : this->conversionsOf_().of(path);
    }

    /** The blob git makes of the file `path`, of stat `st`; false where only git can tell, or where `moved`. */
    bool blob(const std::string & path, const GitWorkStat & st, const GitConversion & by, Blob & out) {
      return this->blob_(path, st, by, nullptr, out);
    }

    /** blob(), of the file `path` as git reads it once its filter's program gave up: as it is, but for the rest of
     *  its conversion; false where the filter is required, at which git fails. */
    bool blobAsIs(const std::string & path, Blob & out) {
      GitWorkStat st;
      if (git_status_lstat_(path, this->folders, st, nullptr) != GIT_STATUS_CLEAN) {
        return false;
      }
      GitConversion by = this->conversion(path, st);
      if (by.filter != nullptr && by.filter->required) {
        return false;
      }
      by.pointer = false;
      by.filter = nullptr;
      return this->blob_(path, st, by, nullptr, out);
    }

    /** The blob git hash-object makes of the file `path`, as HASHED; false where git fails or only it can tell, or
     * where the file moves at each of READS_MAX reads. */
    bool hashed(const std::string & path, Blob & out) {
      for (int reads = 1;; ++reads) {
        GitWorkStat st;
        if (this->stat_(path, st) != GIT_STATUS_CLEAN || st.link) {
          return false;
        }
        const GitConversion by = this->conversion(path, st);
        if (this->hashFails(st, by)) {
          return false;
        }
        const bool told = this->blob_(path, st, by, nullptr, out);
        if (told || !this->moved || reads == READS_MAX) [[likely]] {
          return told;
        }
      }
    }

    /** Whether git fails where it hashes the file of stat `st`, `by` its conversion: on a core.bigFileThreshold it
     *  cannot read, which index_fd asks of a file no required filter reads (object-file.c:952-957). */
    bool hashFails(const GitWorkStat & st, const GitConversion & by) const noexcept {
      return !st.link && (by.filter == nullptr || !by.filter->required) && !this->settings_.config.bigFileThreshold;
    }

    /** Whether git's refresh_index fails at the file `path` of `entry` (stage 0, no submodule's, checked): it hashes
     *  a regular file whose stat moved, or is racy (ie_modified, ce_compare_data), but one of another size it does not
     *  convert, on a core.bigFileThreshold it cannot read. */
    bool refreshFails(const std::string & path, const GitIndexEntry & entry) {
      const GitConfig & config = this->settings_.config;
      const uint32_t type = entry.mode() >> 12;
      GitWorkStat st;
      if (
        git_status_lstat_(path, this->folders, st, nullptr) != GIT_STATUS_CLEAN || st.other || st.link ||
        (entry.extended & 0x2000) != 0 ||
        (type != GIT_MODE_TYPE_FILE && !(type == GIT_MODE_TYPE_LINK && !config.symlinks)) ||
        (type == GIT_MODE_TYPE_FILE && config.fileMode && ((entry.mode() & 0100) != 0) != st.exec)
      ) {
        return false;  // gone, of another type or mode, or added with --intent-to-add: git hashes nothing
      }
      const Seen seen = this->seen_(entry, st);
      if (!seen.moves && !seen.racy) {
        return false;
      }
      const GitConversion by = this->conversion(path, st);
      return !(seen.otherSize() && !by.converts()) && this->hashFails(st, by);
    }

    /** Whether git may change what it reads of a regular file (would_convert_to_git); none where only git can tell. */
    static std::optional<bool> converts(const GitConversion & by) {
      return by.told ? std::optional(by.converts()) : std::nullopt;
    }

    /** Whether git fails where it looks at how a file is converted. */
    bool refuses() { return this->conversionsOf_().refuses(); }

    /** Whether git reads the file `name` for the blob of its `entry`: checked out, its stat the index's (`refreshed`:
     * or made so before), and nothing to convert; none where only git can tell. With `unhashable` (true or none):
     * git hashes it first where it reads it so. */
    std::optional<bool> stands(const std::string & name, const GitIndexEntry & entry, bool refreshed) {
      const GitConfig & config = this->settings_.config;
      const std::string path = watch_child_path(this->top_, name);
      GitWorkStat st;
      this->unhashable = false;
      if (this->unchecked.holds(name, entry)) {
        return false;
      }
      if (const GitConversion by = this->conversion(path, st); by.driven || by.filter != nullptr) {
        return by.driven ? std::optional(false) : std::nullopt;  // before its stat is looked at: no program is asked
      }
      const uint8_t code = this->of(path, entry);
      // one git hashes as racy, and fails at (unhashable), unless it converts it and so reads its blob
      if (code == GIT_STATUS_UNKNOWN && !this->unhashable) {
        return std::nullopt;
      }
      if (
        (code != GIT_STATUS_CLEAN && !this->unhashable) || (this->touched && !refreshed) ||
        git_status_lstat_(path, this->folders, st, nullptr) != GIT_STATUS_CLEAN
      ) {
        return false;
      }
      const std::optional<bool> converts = GitEntryJudge::converts(this->conversion(path, st));
      if (!converts || *converts) {
        return converts ? std::optional(false) : std::nullopt;
      }
      if (!config.sparseCheckout) {
        return true;
      }
      if (!this->sparse_) {
        this->sparse_.emplace(this->settings_.place->gitDir, config);
      }
      return this->sparse_->holds(name);  // path_in_sparse_checkout: else git reads the blob
    }

   private:
    uint8_t of_(const std::string & path, const GitIndexEntry & entry, std::string * found) {
      const GitConfig & config = this->settings_.config;
      const size_t oidSize = this->settings_.oidSize();
      const uint32_t type = entry.mode() >> 12;
      GitWorkStat st;
      this->touched = false;
      this->moved = false;
      this->deferred = false;
      this->compares = false;
      this->restatted = false;
      this->unhashable = false;
      this->unopened = false;
      if (const uint8_t read = git_status_lstat_(path, this->folders, st, found); read != GIT_STATUS_CLEAN) {
        return read;
      }
      if ((entry.extended & 0x2000) != 0) {
        return GIT_STATUS_ADDED;
      }
      if (st.other) [[unlikely]] {
        this->touched = git_is_empty_blob_(entry.oid, oidSize) && ((entry.mode() & 0100) != 0) == st.exec;
        return type == GIT_MODE_TYPE_FILE ? GIT_STATUS_MODIFIED : GIT_STATUS_RETYPED;
      }
      // A symlink git keeps as a plain file under core.symlinks false: its content is the link's target.
      const bool linkAsFile = type == GIT_MODE_TYPE_LINK && !config.symlinks && !st.link;
      if (!linkAsFile && (st.link ? type != GIT_MODE_TYPE_LINK : type != GIT_MODE_TYPE_FILE)) {
        return GIT_STATUS_RETYPED;
      }
      if (type == GIT_MODE_TYPE_FILE && config.fileMode && ((entry.mode() & 0100) != 0) != st.exec) {
        return GIT_STATUS_MODIFIED;
      }
#ifdef _WIN32
      if (st.link) {
        return GIT_STATUS_UNKNOWN;  // the size git records is the target's length, read by git's readlink
      }
#endif
      // Nanoseconds too: where git, without core.useNanosec, trusts a same-second rewrite, the content decides.
      bool changed = entry.field(2) != st.mtimeSec || entry.field(3) != st.mtimeNsec;
      if (!config.checkStatMinimal) {
        changed = changed || (config.trustCtime && (entry.field(0) != st.ctimeSec || entry.field(1) != st.ctimeNsec)) ||
          entry.field(5) != st.ino || entry.field(7) != st.uid || entry.field(8) != st.gid;
      }
      const Seen seen = this->seen_(entry, st);
      if (!changed && !seen.moves && !seen.racy) {
        return GIT_STATUS_CLEAN;  // the stat git trusts: the index was written after the file's last change
      }
      // The size git recorded is the work tree file's: a conversion makes another blob size, so its bytes decide.
      const GitConversion by = this->conversion(path, st);
      const bool otherSize = seen.otherSize() && !by.converts();  // what git's refresh takes for a change unread
      if (otherSize && this->as_ == As::STATUS) {
        return GIT_STATUS_MODIFIED;
      }
      this->compares = by.filter != nullptr;
      const bool moves = seen.moves;
      const bool racy = seen.racy;
      this->restatted = moves;
      if (this->compares && !by.pointer && !moves && !racy) {
        return GIT_STATUS_CLEAN;  // no program is started where git starts none, for a rewrite in the same second too
      }
      // git status refreshes the index first: it hashes a file whose stat moved, but one of another size it does not
      // convert (ie_modified, ce_compare_data), and fails there on a core.bigFileThreshold it cannot read, once it
      // opened it
      if (this->as_ == As::DIFF && moves && !otherSize && this->hashFails(st, by) && !this->unopens_(path, st)) {
        this->unhashable = true;
        return GIT_STATUS_UNKNOWN;
      }
      const auto modified = [&](const uint8_t * old) {  // empty to git diff, whatever the filter makes of it
        this->touched = st.size == 0 && !st.link && git_is_empty_blob_(old, oidSize);
        return GIT_STATUS_MODIFIED;
      };
      if (moves && this->as_ == As::UNREFRESHED) {
        return modified(entry.oid);  // git reads a file only where its stat is racy (ie_match_stat)
      }
      if (this->compares && moves && this->as_ == As::INDEX) {
        return GIT_STATUS_MODIFIED;
      }
      if (this->compares && st.size == 0 && moves && this->as_ == As::DIFF) {
        uint8_t real[GIT_OID_MAX];
        std::memcpy(real, entry.oid, oidSize);
        if (!this->objects_.real(real)) {
          return GIT_STATUS_UNKNOWN;
        }
        return modified(real);
      }
      // Where git reads the file, what it reads for the entry's blob tells of a link, and to git diff of a file not
      // racy
      const bool compared = st.link ? moves || racy : moves && this->as_ == As::DIFF;
      for (bool reads = compared, again = false;; reads = again = true) {
        uint8_t real[GIT_OID_MAX];
        std::memcpy(real, entry.oid, oidSize);
        if ((reads || by.lines == GitLineEnds::AUTO) && !this->objects_.real(real)) {
          return GIT_STATUS_UNKNOWN;
        }
        const bool replaced = std::memcmp(real, entry.oid, oidSize) != 0;
        if (!replaced && (again || otherSize)) {
          return modified(real);
        }
        if (again && this->compares && st.size == 0) {
          return modified(real);
        }
        const uint8_t * const old = reads ? real : entry.oid;
        Blob blob;
        // git hashes a file it reads nothing for (ce_compare_data): a racy one; for status, one moved
        const bool hashed = !reads && (racy || (moves && this->as_ == As::STATUS));
        this->unhashable = hashed && this->hashFails(st, by);
        if (this->unhashable) {
          this->unopened = this->unopens_(path, st);  // git opens it before it asks the threshold
        }
        if (this->unhashable || !this->blob_(path, st, by, reads || !replaced ? old : nullptr, blob)) {
          // git reads a file whose stat moved, or a racy one, to tell whether it changed (ce_compare_data,
          // diff_filespec_check_stat_unmatch), and calls it changed where it cannot open it
          if (this->unopened && (moves || racy)) {
            this->unhashable = false;
            // git diff reads nothing of an empty file (diff_populate_filespec) and drops its pair with the empty blob;
            // DIFF's caller reads modified() so already (touched)
            if (st.size == 0 && git_is_empty_blob_(old, oidSize) && this->as_ == As::INDEX) {
              this->touched = true;
              return GIT_STATUS_CLEAN;
            }
            return modified(old);
          }
          return GIT_STATUS_UNKNOWN;  // gone or changed while read, or converted as only git can
        }
        if (!blob.other && std::memcmp(blob.oid, old, oidSize) == 0) {
          break;
        }
        if (reads || this->as_ != As::DIFF) {
          return modified(old);
        }
      }
      if (
        seen.otherSize() && this->as_ == As::STATUS && by.lines == GitLineEnds::MAYBE && !by.driven && by.linesOnly()
      ) {
        return GIT_STATUS_UNKNOWN;  // modified where git keeps its line ends, by a config only git finds
      }
      this->touched = moves;
      return GIT_STATUS_CLEAN;
    }

    /** A stat against an entry's, as git's ie_match_stat compares them: in whole seconds without core.useNanosec. */
    struct Seen {
      bool resized;  // of another size than the entry recorded, or the entry recorded 0
      uint32_t indexedSize;
      bool untrusted;  // size 0 of a blob not empty: git saw the file as new as its index, and compares its content
      bool moves;  // the stat as git compares it
      bool racy;  // it does not move, but is as new as the index
      bool otherSize() const noexcept { return this->resized && this->indexedSize != 0; }  // 0: a smudged racy entry
    };

    Seen seen_(const GitIndexEntry & entry, const GitWorkStat & st) const noexcept {
      const GitConfig & config = this->settings_.config;
      Seen seen{};
      seen.indexedSize = entry.field(9);
      const auto low = static_cast<uint32_t>(st.size);
      seen.resized = seen.indexedSize != (low == 0 && st.size != 0 ? 0x80000000U : low);  // git's: 0 says racy
      seen.untrusted = seen.indexedSize == 0 && !git_is_empty_blob_(entry.oid, this->settings_.oidSize());
      seen.moves = seen.resized || seen.untrusted || entry.field(2) != st.mtimeSec ||
        (!config.checkStatMinimal &&
         ((config.trustCtime && entry.field(0) != st.ctimeSec) || entry.field(5) != st.ino ||
          entry.field(7) != st.uid || entry.field(8) != st.gid));
      if (config.useNanosec) [[unlikely]] {
        seen.moves = seen.moves ||
          (!config.checkStatMinimal &&
           (entry.field(3) != st.mtimeNsec || (config.trustCtime && entry.field(1) != st.ctimeNsec)));
      }
      seen.racy = !seen.moves && this->racy(entry);
      return seen;
    }

    /** The stat of the file `path` this answers for, into `st`: git_status_lstat_'s, but as HASHED a link's file's (on
     *  Windows a link's own, which gets no answer). */
    uint8_t stat_(const std::string & path, GitWorkStat & st) {
#ifndef _WIN32
      if (this->as_ == As::HASHED) {
        struct stat s{};
        if (::stat(path.c_str(), &s) != 0) {
          return git_failed_status_(git_failed_kind_(errno));
        }
        git_work_stat_(s, st);
        return GIT_STATUS_CLEAN;
      }
#endif
      return git_status_lstat_(path, this->folders, st, nullptr);
    }

    /** blob(), `by` the file's conversion; with `entry`, only whether its id is that one is told. */
    bool blob_(
      const std::string & path, const GitWorkStat & st, const GitConversion & by, const uint8_t * entry, Blob & out
    ) {
      const bool told = this->blobRead_(path, st, by, entry, out);
      this->unopened = !told && !this->moved && this->unopens_(path, st);
      this->deferred = this->deferred && !this->unopened;  // git asks no program of a file it cannot open
      return told;
    }

    /** Whether git cannot open the file `path` of stat `st` to read it: a link's target it reads by readlink. */
    static bool unopens_(const std::string & path, const GitWorkStat & st) {
      return !st.link && !FfshFile::open_regular(path.c_str());
    }

    bool blobRead_(
      const std::string & path, const GitWorkStat & st, const GitConversion & by, const uint8_t * entry, Blob & out
    ) {
      this->moved = false;
      this->deferred = false;
      if (!by.told) {
        return false;
      }
      const bool told = this->read_(path, st, by, entry, out);
      if (this->deferred) {
        return false;
      }
      if (told && entry != nullptr && !out.other && std::memcmp(out.oid, entry, this->settings_.oidSize()) == 0) {
        return true;  // the entry's content: no mix of two
      }
      if (!told || st.size > READ_AT_ONCE || by.filter != nullptr)
        [[unlikely]] {  // several reads may be of two contents
        GitWorkStat now;
        const uint8_t code = this->stat_(path, now);
        this->moved = code != GIT_STATUS_UNKNOWN && (code != GIT_STATUS_CLEAN || !(now == st));
      }
      return told && !this->moved;
    }

    bool read_(
      const std::string & path, const GitWorkStat & st, const GitConversion & by, const uint8_t * entry, Blob & out
    ) {
      const bool sha256 = this->settings_.config.sha256;
      if (by.linesOnly()) {
        const bool converts = by.lines != GitLineEnds::KEPT;
        // Held against a blob, a big file is told apart by its start where that differs, as git stops comparing
        // them at the first byte that does (diff_filespec_is_identical); the id is made only where they start alike
        GitObject start;
        if (entry != nullptr && !converts && !st.link && st.size > git_limit_(GIT_LIMIT_START)) {
          this->objects_.start(entry, READ_AT_ONCE, start);  // none read: the hash tells
        }
        const uint8_t read = git_status_blob_id_(
          path,
          st.link,
          st.size,
          sha256,
          converts,
          out.oid,
          {reinterpret_cast<const char *>(start.bytes.get()), std::min<size_t>(start.size, READ_AT_ONCE)}
        );
        if (read != GIT_BLOB_CR) {
          out.size = st.size;
          out.other = read == GIT_BLOB_OTHER;
          return read == GIT_BLOB_READ || out.other;
        }
      }
      const auto cleans = [&](GitCleaner && cleaner, const GitConversion & how, uint64_t bytes) {
        const auto inIndex = [&](std::string & text) {
          return this->inIndex_(path.substr(watch_below_len(this->top_)), text);
        };
        const bool told = cleaner.id(how, bytes, sha256, entry, inIndex, out.oid, out.size);
        out.how = cleaner.how;
        return told;
      };
      if (by.filter == nullptr) {
        return cleans(GitCleaner(path), by, st.size);
      }
      if (by.pointer && cleans(GitCleaner(path), by, st.size)) {
        return true;
      }
      const std::string name = this->named != nullptr ? *this->named : path.substr(watch_below_len(this->top_));
      if (!this->asks && !this->programs_.knows(*by.filter, name, st)) {
        this->deferred = true;
        return false;
      }
      GitConversion rest = by;  // what git does to the filter's text, or to the file where that gave none
      rest.pointer = false;
      rest.filter = nullptr;
      GitFiltered filtered = GitFiltered::UNKNOWN;
      {
        // One large file is converted whole at a time, as decoded: let go before read_, which may decode one
        const std::unique_lock<std::mutex> alone = GitCleaner::alone(st.size);
        GitFilterPrograms::Text text;
        filtered = this->programs_.ask(*by.filter, name, path, st, text);
        if (filtered == GitFiltered::TEXT) {
          return cleans(GitCleaner(text->view()), rest, text->view().size());
        }
      }
      return filtered == GitFiltered::FAILED && !by.filter->required && this->read_(path, st, rest, entry, out);
    }

    GitConversions & conversionsOf_() {
      if (!this->conversions_) {
        this->conversions_.emplace(this->repository_, this->settings_, this->top_, this->inIndex_);
      }
      return *this->conversions_;
    }

    GitRepository & repository_;
    const GitSettings & settings_;
    const std::string & top_;
    GitInIndex inIndex_;
    GitFilterPrograms & programs_;
    GitIndexObjects & objects_;
    const As as_;
    const uint64_t indexSec_;
    const uint64_t indexNsec_;
    std::optional<GitConversions> conversions_;  // once a file's content must tell
    std::optional<GitSparseCheckout> sparse_;  // once stands() asks in a sparse checkout
  };

  /** diff.orderFile as git diff and git status take it (diff.c git_diff_ui_config), which read its file once they list
   *  a change (diffcore_order). */
  struct GitOrderFile {
    std::optional<std::string> path;  // the file to read; '' too, which git fails to read
    bool fails = false;  // git fails at an entry: a bare one, one whose stat fails, or one only git expands

    GitOrderFile() = default;

    /** By the entries of `settings`, a relative path taken from `folder`. */
    GitOrderFile(const GitSettings & settings, const std::string & folder) {
      for (const auto & [key, value] : settings.entries.list) {
        if (key == "diff.orderfile") {
          this->take(value, folder);
        }
      }
    }

    /** Takes an entry of `value`; past one git fails at, none. */
    void take(const std::optional<std::string> & value, const std::string & folder) {
      if (this->fails) {
        return;
      }
      GitReads reads;
      std::optional<std::string> named = value ? git_core_file_(&*value, std::string(), folder, reads) : std::nullopt;
      this->fails = !named;
      this->path = named && (value->empty() || !named->empty()) ? std::move(named) : std::nullopt;  // else unset
    }

    /** Whether git fails reading the file, where it reads one. */
    bool unread() const {
      if (!this->path) {
        return false;
      }
      std::string text;
      const GitFileRead got = git_read_(*this->path, text);
      return got != GitFileRead::READ && !git_null_device_(got, *this->path);
    }
  };

  /** The status of the index's `entry`, whose `path` another repository has a say in: a submodule's, or one of a file
   *  (GIT_STATUS_NESTED). `folders`: what the folders above say. */
  using GitStatusElsewhere = std::function<
    uint8_t(const std::string & path, const GitIndexEntry & entry, GitStatusFolders & folders, size_t oidSize)>;

  /** Each of `paths` (absolute, `/`-separated; one ending in `/` is a folder, so no file's) into `out`, in order: its
   *  status against the index of `repository`'s work tree; `ignored`: an untracked file the ignore rules leave out is
   *  GIT_STATUS_IGNORED. */
  inline void git_status_run(
    GitRepository & repository,
    std::vector<std::string> paths,
    bool ignored,
    const GitStatusElsewhere & elsewhere,
    std::vector<uint8_t> & out
  ) {
    out.assign(paths.size(), GIT_STATUS_UNKNOWN);
    if (paths.empty()) {
      return;
    }
    const std::shared_ptr<const GitSettings> settings =
      repository.openTree(GitConfigFiles::ALL, ignored ? GIT_DECIDES_STATUS | GitDecides::IGNORES : GIT_DECIDES_STATUS);
    if (settings == nullptr || !settings->hasTree() || settings->refsFolder().empty()) {
      return;
    }
    const std::string & top = settings->spelled;
    const std::string & gitDir = settings->place->gitDir;
    const GitOrderFile order(*settings, settings->top);
    const GitConfig & config = settings->config;
    const size_t oidSize = settings->oidSize();
    const bool fold = config.ignoreCase == 1;

    // Each path's name under top (empty: outside, or the top), and what its answer reads in the index: itself, each
    // folder above (a submodule's, or one a sparse index holds as one entry) and their .gitattributes.
    std::vector<std::string> rels(paths.size());
    std::vector<bool> folders(paths.size());  // those asked as one
    GitAskedPaths taken = settings->askedPaths();
    const GitStatusPathHash hash{GitStatusNameHash{fold}};
    std::unordered_set<std::string, GitStatusPathHash, GitStatusPathEqual> wanted(
      paths.size() * 4, hash, GitStatusPathEqual{GitStatusNameEqual{fold}}
    );
    // The folders whose names are in `wanted`, viewed in `rels`, which no longer grows.
    std::unordered_set<std::string_view, GitStatusNameHash, GitStatusNameEqual> expanded(
      paths.size() * 2, GitStatusNameHash{fold}, GitStatusNameEqual{fold}
    );
    wanted.emplace(".gitattributes");
    if (ignored) {
      wanted.emplace(".gitignore");
    }
    for (size_t i = 0; i < paths.size(); ++i) {
      std::string & path = paths[i];
      folders[i] = git_cut_slash_(path);
      if (!taken.take(path) || path.size() == top.size()) {
        continue;
      }
      std::string & rel = rels[i];
      rel.assign(path, watch_below_len(top));
      wanted.emplace(rel);
      // From the deepest folder up: a folder already expanded has every folder above it expanded too.
      for (size_t slash = rel.rfind('/'); slash != std::string::npos && slash != 0; slash = rel.rfind('/', slash - 1)) {
        const std::string_view folder(rel.data(), slash);
        if (!expanded.emplace(folder).second) {
          break;
        }
        wanted.emplace(folder);
        wanted.emplace(rel.substr(0, slash + 1) + ".gitattributes");
        if (ignored) {
          wanted.emplace(rel.substr(0, slash + 1) + ".gitignore");
        }
      }
    }

    const std::string indexPath = repository.indexFile(*settings);
    const auto opens = [&expanded](std::string_view folder) {
      return expanded.contains(folder.substr(0, folder.size() - 1));
    };
    // Names asked for with entries below them, each viewed in `wanted`. The entries of a folder come together: what its
    // name tells is looked up once for all of them.
    std::unordered_set<std::string_view, GitStatusNameHash, GitStatusNameEqual> holding(
      0, GitStatusNameHash{fold}, GitStatusNameEqual{fold}
    );
    std::string last;  // the last entry's folder, `/` at its end
    size_t lastHash = hash.of(last);
    size_t unwanted = std::string::npos;  // the `/` after the first folder above `last` (or itself) `wanted` lacks
    bool inside = true;  // a name asked for may be in it
    const auto asked = [&](std::string_view name, uint32_t mode) {
      if (unwanted != std::string::npos && name.starts_with(std::string_view(last).substr(0, unwanted + 1))) {
        return false;  // below a folder `wanted` lacks: nothing in it is asked for
      }
      if (!name.starts_with(last) || name.find('/', last.size()) != std::string_view::npos) {
        const size_t base = name.rfind('/') + 1;
        const std::string_view folder = name.substr(0, base);
        const auto same = static_cast<size_t>(std::ranges::mismatch(folder, last).in1 - folder.begin());
        // `wanted` holds the folders above each of its names: below one it lacks, it holds none, nor `expanded`
        if (unwanted == std::string::npos || unwanted >= same) {
          unwanted = std::string::npos;
          for (size_t slash = folder.find('/', same); slash != std::string_view::npos;
               slash = folder.find('/', slash + 1)) {
            const auto it = wanted.find(folder.substr(0, slash));
            if (it == wanted.end()) {
              unwanted = slash;
              break;
            }
            holding.insert(*it);
          }
        }
        inside = base == 0 || (unwanted == std::string::npos && expanded.contains(folder.substr(0, base - 1)));
        last = folder;
        if (inside) {
          lastHash = hash.of(last);
        }
      }
      if (!inside || mode == GIT_MODE_FOLDER) {
        return inside;
      }
      const size_t file = hash.of(name.substr(last.size()));
      return wanted.contains(GitStatusPath{name, GitStatusPathHash::join(lastHash, file)});
    };
    GitIndexTable index;
    if (indexPath.empty() || !index.read(repository.index(*settings, indexPath), gitDir, oidSize, asked)) {
      return;  // an index it cannot read: unknown
    }
    const bool indexAbsent = index.held() == 0;
    // Where a tree does not read, the folder stays one entry and the paths below it unknown.
    GitIndexObjects objects(repository, settings);
    objects.expand(index, opens, asked);
    std::vector<GitStatusEntry> entries;
    entries.reserve(index.entries().size());
    for (const GitIndexTable::Entry & entry : index.entries()) {
      entries.push_back(GitStatusEntry{.name = std::string(entry.text()), .entry = index.fields(entry)});
    }
    if (fold) {  // else the index's own order
      std::ranges::stable_sort(entries, [](const GitStatusEntry & left, const GitStatusEntry & right) {
        return git_status_less_(left.name, right.name, true);
      });
    }
    const auto range = [&](const std::string & name) {
      return std::ranges::equal_range(
        entries,
        name,
        [fold](const std::string & left, const std::string & right) {
          return git_status_less_(left, right, fold);
        },
        &GitStatusEntry::name
      );
    };

    const auto inIndex = [&](const std::string & name, std::string & text) {
      const GitIndexCopy copy = objects.copy(index.copyOf(name), name, text);
      // git looks for the name as it spells the path: one the index spells otherwise is git's to tell.
      return copy == GitIndexCopy::NONE &&
          std::ranges::any_of(
               range(name),
               [&name](const GitStatusEntry & named) {
                 return named.name != name;
               }
          )
        ? GitIndexCopy::UNKNOWN
        : copy;
    };
    GitFilterPrograms programs(repository, *settings, true);
    GitEntryJudge judge(repository, *settings, top, index.stamp(), inIndex, programs, objects, GitEntryJudge::As::DIFF);
    judge.asks = true;
    std::optional<GitIgnoreRules> indexed;  // not to keep: they hold what this index does
    if (ignored && std::ranges::any_of(entries, [](const GitStatusEntry & named) {
          return (named.entry.extended & 0x4000) != 0 && named.name.ends_with(".gitignore");
        })) {
      indexed.emplace(
        settings->xdgGit,
        settings->spelled,
        settings->place->commonDir,
        config,
        nullptr,
        [&](const std::string & name, std::string & text) {
          const auto found = range(name);
          const auto at = std::ranges::find(found, name, &GitStatusEntry::name);
          if (at == found.end()) {
            return found.empty() ? GitIndexCopy::NONE : GitIndexCopy::UNKNOWN;
          }
          return judge.unchecked.skipped(name, at->entry) ? objects.copy(index.fileOf(name), name, text)
                                                          : GitIndexCopy::NONE;
        }
      );
    }
    GitIgnoreRules & rules = indexed ? *indexed : *settings->rules;
    const GitIgnoreCall call = rules.begin(repository.since);
    // A path with no entry of its own: untracked, a folder's, absent, tracked (entries below it) or unknown, by the
    // index and disk
    const auto unlisted = [&](const std::string & path, const std::string & rel) {
      for (size_t slash = rel.find('/'); slash != std::string::npos; slash = rel.find('/', slash + 1)) {
        const auto above = range(rel.substr(0, slash));
        if (
          !above.empty() && ((fold ? above.back() : above.front()).entry.mode() >> 12) == GIT_MODE_TYPE_GITLINK &&
          !(fold && holding.contains(std::string_view(rel).substr(0, slash)))  // entries lie there in another case
        ) {
          return GIT_STATUS_UNKNOWN;  // a submodule's file: its own index's
        }
        const auto folder = range(rel.substr(0, slash + 1));
        if (!folder.empty() && (folder.front().entry.mode() >> 12) == GIT_MODE_TYPE_FOLDER) {
          return GIT_STATUS_UNKNOWN;  // under a sparse index's folder: only its tree object names its files
        }
      }
      // git enters a nested repository whose folder the index has files of, by the rules of this one alone
      const auto enters = [&](const std::string & folder) {
        return git_nested_(folder, gitDir) == GitNested::NO ||
          holding.contains(std::string_view(folder).substr(watch_below_len(top)));
      };
      // `rel` is composed as git composes what it is asked and what it reads from disk: an entry, or a rule, of
      // another normalization names another file to git as well
      return git_status_untracked_(top, path, fold, judge.folders, enters, [&] {
        return holding.contains(rel);
      });
    };
    // The state of a folder git reaches and has no entry below, the top too: that of the files in it
    const auto holds = [&](const std::string & path) {
      switch (git_folder_holds_(path, path == top, gitDir, config, ignored ? &rules : nullptr, call)) {
        case GitFolderHolds::NOTHING: return GIT_STATUS_ABSENT;
        case GitFolderHolds::IGNORED: return GIT_STATUS_IGNORED;
        case GitFolderHolds::UNTRACKED: return GIT_STATUS_UNTRACKED;
        case GitFolderHolds::UNKNOWN: break;
      }
      return GIT_STATUS_UNKNOWN;
    };

    for (size_t i = 0; i < paths.size(); ++i) {
      const std::string & path = paths[i];
      const std::string & rel = rels[i];
      if (rel.empty()) {
        out[i] = path == top                     ? (indexAbsent ? holds(path) : GIT_STATUS_TRACKED)
          : path.find('\0') != std::string::npos ? GIT_STATUS_ABSENT
                                                 : GIT_STATUS_UNKNOWN;  // outside the work tree
        continue;
      }
      auto found = range(rel);
      if (found.size() > 1) {  // where case folds, git takes the entry spelled so
        const auto exact = std::ranges::equal_range(found, rel, {}, &GitStatusEntry::name);
        found = exact.empty() ? found : exact;
      }
      if (folders[i] && std::ranges::none_of(found, [](const GitStatusEntry & named) {
            return (named.entry.mode() >> 12) == GIT_MODE_TYPE_GITLINK;
          })) {
        // `x/` names no file: a folder's state, or none
        const uint8_t code = holding.contains(rel) ? GIT_STATUS_TRACKED : unlisted(path, rel);
        out[i] = code == GIT_STATUS_FOLDER                          ? holds(path)
          : code == GIT_STATUS_TRACKED || code == GIT_STATUS_ABSENT ? code
                                                                    : GIT_STATUS_UNKNOWN;
        continue;
      }
      if (found.empty()) {
        const uint8_t code = unlisted(path, rel);
        if (code == GIT_STATUS_FOLDER) {
          out[i] = holds(path);
        } else if (ignored && code == GIT_STATUS_UNTRACKED) {
          const uint8_t answer = rules.of(path, call, false);
          out[i] = answer == GIT_IGNORED_YES ? GIT_STATUS_IGNORED
            : answer == GIT_IGNORED_NO       ? GIT_STATUS_UNTRACKED
                                             : GIT_STATUS_UNKNOWN;
        } else {
          out[i] = code;
        }
        continue;
      }
      if (std::ranges::any_of(found, [](const GitStatusEntry & named) {
            return named.entry.stage != 0;
          })) {
        // git compares our side's submodule too, and fails where that fails
        const auto ours = std::ranges::find_if(found, [](const GitStatusEntry & named) {
          return named.entry.stage == 2 && (named.entry.mode() >> 12) == GIT_MODE_TYPE_GITLINK;
        });
        const bool fails =
          ours != found.end() && elsewhere(path, ours->entry, judge.folders, oidSize) == GIT_STATUS_UNKNOWN;
        out[i] = fails ? GIT_STATUS_UNKNOWN : GIT_STATUS_UNMERGED;
        continue;
      }
      const GitIndexEntry & entry = found.front().entry;
      if (judge.unchecked.holds(found.front().name, entry)) {
        out[i] = GIT_STATUS_CLEAN;
        continue;
      }
      judge.named = &found.front().name;
      const uint8_t code = (entry.mode() >> 12) == GIT_MODE_TYPE_GITLINK ? GIT_STATUS_NESTED : judge.of(path, entry);
      out[i] = code == GIT_STATUS_NESTED               ? elsewhere(path, entry, judge.folders, oidSize)
        : code == GIT_STATUS_RETYPED                   ? GIT_STATUS_MODIFIED
        : code == GIT_STATUS_DENIED                    ? GIT_STATUS_UNKNOWN
        : code == GIT_STATUS_MODIFIED && judge.touched ? GIT_STATUS_CLEAN
                                                       : code;
    }
    // git diff of a path fails at a diff.orderFile entry, and on its file where the path has a change
    std::optional<bool> unread;  // read once, where a change asks
    for (uint8_t & code : out) {
      const bool changed = code == GIT_STATUS_MODIFIED || code == GIT_STATUS_ADDED || code == GIT_STATUS_DELETED ||
        code == GIT_STATUS_UNMERGED;
      if (order.fails ? changed || code == GIT_STATUS_CLEAN : changed && order.path) {
        unread = order.fails || unread.value_or(order.unread());
        code = *unread ? GIT_STATUS_UNKNOWN : code;
      }
    }
  }

}  // namespace fast_fs_hash

#endif
