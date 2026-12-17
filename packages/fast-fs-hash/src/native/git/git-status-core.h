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
#include "git/GitIgnoreCache.h"
#include "git/git-attribute-core.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <array>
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

  // git_status_blob_id_'s outcomes.
  inline constexpr uint8_t GIT_BLOB_READ = 0;
  inline constexpr uint8_t GIT_BLOB_FAILED = 1;
  inline constexpr uint8_t GIT_BLOB_CR = 2;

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
      uint64_t hash = 14695981039346656037ULL;
      for (const char byte : name) {
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        hash = (hash ^ static_cast<unsigned char>(this->fold && byte >= 'A' && byte <= 'Z' ? byte | 0x20 : byte)) *
          1099511628211ULL;
      }
      return static_cast<size_t>(hash);
    }
  };
  struct GitStatusNameEqual {
    using is_transparent = void;
    bool fold;
    bool operator()(std::string_view one, std::string_view two) const noexcept {
      return !git_status_less_(one, two, this->fold) && !git_status_less_(two, one, this->fold);
    }
  };

#ifdef _WIN32
  /** Whether `w`, with `attributes`, is a link as git for Windows' lstat reads it (a symlink; a junction is a
   *  folder, any other reparse point the file or folder its attributes say): 0 no, 1 yes, 2 its tag unreadable. */
  inline uint8_t git_win_link_(const std::wstring & w, DWORD attributes) noexcept {
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) [[likely]] {
      return 0;
    }
    const DWORD tag = fsh_win_reparse_tag(w.c_str());
    return tag == 0 ? 2 : (tag == IO_REPARSE_TAG_SYMLINK ? 1 : 0);
  }
#endif

  /** What the folders below a work tree's top say of the paths in them, each folder read once a query: git takes
   *  nothing behind a symlink as the work tree's. */
  class GitStatusFolders {
   public:
    explicit GitStatusFolders(const std::string & top) : topLen_(top.size()) {}

    /** GIT_STATUS_CLEAN where `folder` (the top or below it) and those above it are folders, GIT_STATUS_DELETED where
     * one is a symlink or gone, GIT_STATUS_UNKNOWN where one cannot be read. */
    uint8_t read(const std::string & folder) {
      if (folder.size() <= this->topLen_) {
        return GIT_STATUS_CLEAN;
      }
      const auto [it, added] = this->folders_.try_emplace(folder, GIT_STATUS_CLEAN);
      uint8_t & answer = it->second;  // stays in place while the folders above are added
      if (added) {
        answer = this->read(folder.substr(0, folder.rfind('/')));
        if (answer == GIT_STATUS_CLEAN) {
          answer = readOne_(folder);
        }
      }
      return answer;
    }

   private:
    static uint8_t readOne_(const std::string & folder) {
#ifdef _WIN32
      std::wstring wide;
      if (!git_wide_(folder, wide)) {
        return GIT_STATUS_UNKNOWN;
      }
      const DWORD attributes = ::GetFileAttributesW(wide.c_str());
      if (attributes == INVALID_FILE_ATTRIBUTES) {
        const DWORD error = ::GetLastError();
        return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? GIT_STATUS_DELETED : GIT_STATUS_UNKNOWN;
      }
      const uint8_t link = git_win_link_(wide, attributes);  // 0: a junction too, a folder to git
      return link == 0 ? GIT_STATUS_CLEAN : link == 1 ? GIT_STATUS_DELETED : GIT_STATUS_UNKNOWN;
#else
      struct stat st{};
      if (::lstat(folder.c_str(), &st) != 0) {
        return errno == ENOENT || errno == ENOTDIR ? GIT_STATUS_DELETED : GIT_STATUS_UNKNOWN;
      }
      return S_ISLNK(st.st_mode) ? GIT_STATUS_DELETED : GIT_STATUS_CLEAN;
#endif
    }

    size_t topLen_;
    std::unordered_map<std::string, uint8_t> folders_;
  };

  /** An untracked candidate's answer: untracked for a file or symlink git ls-files --others would list, else unknown
   *  (absent, a folder, a FIFO or socket, in a `.git` folder, behind a symlinked folder, or under a nested repository
   *  below `top`). `holder`: anything but a regular file, so index entries may lie below it (GIT_STATUS_TRACKED). */
  inline uint8_t git_status_untracked_(
    const std::string & top, const std::string & path, bool fold, GitStatusFolders & folders, bool & holder
  ) {
#ifdef _WIN32
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return GIT_STATUS_UNKNOWN;
    }
    const DWORD attributes = ::GetFileAttributesW(wide.c_str());
    holder = attributes == INVALID_FILE_ATTRIBUTES ||
      (attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0;
    const uint8_t link = attributes == INVALID_FILE_ATTRIBUTES ? 2 : git_win_link_(wide, attributes);
    if (link == 2 || (link == 0 && (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0)) {
      return GIT_STATUS_UNKNOWN;  // a folder, a junction too (a link to one is a link: git lists it), or unreadable
    }
#else
    struct stat st{};
    const bool absent = ::lstat(path.c_str(), &st) != 0;
    holder = absent || !S_ISREG(st.st_mode);  // a file answers as itself; any other kind may stand where entries lie
    if (absent || (!S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode))) {
      return GIT_STATUS_UNKNOWN;  // a folder, or a FIFO or socket: git lists neither as untracked
    }
#endif
    for (size_t start = top.size() + 1;;) {
      const size_t slash = path.find('/', start);
      const size_t end = slash == std::string::npos ? path.size() : slash;
      if (GitStatusNameEqual{fold}(std::string_view(path).substr(start, end - start), ".git")) {
        return GIT_STATUS_UNKNOWN;  // git's own files, a worktree's gitfile too: git lists none
      }
      if (slash == std::string::npos) {
        break;
      }
      const std::string folder = path.substr(0, slash);
      if (folders.read(folder) != GIT_STATUS_CLEAN) {
        return GIT_STATUS_UNKNOWN;  // git lists the link
      }
      if (git_exists_(folder + "/.git")) {
        return GIT_STATUS_UNKNOWN;  // a nested repository's file: git lists only its folder
      }
      start = slash + 1;
    }
    return GIT_STATUS_UNTRACKED;
  }

  /** A work tree entry's stat in the fields git's index records, as git reads them (git for Windows' lstat there). */
  struct GitWorkStat {
    uint64_t size = 0;
    uint32_t mtimeSec = 0;
    uint32_t mtimeNsec = 0;
    uint32_t ctimeSec = 0;
    uint32_t ctimeNsec = 0;
    uint32_t ino = 0;
    uint32_t uid = 0;
    uint32_t gid = 0;
    bool link = false;
    bool exec = false;
  };

  /** A tracked file's answer where a folder is now: its files are untracked, but git compares a repository's commit. */
  inline uint8_t git_status_folder_(const std::string & path) {
    return git_exists_(path + "/.git") ? GIT_STATUS_UNKNOWN : GIT_STATUS_DELETED;
  }

  /** Whether `oid` is the empty blob's. */
  inline bool git_is_empty_blob_(const uint8_t * oid, size_t oidSize) {
    static constexpr std::array<uint8_t, 20> SHA1{0xe6, 0x9d, 0xe2, 0x9b, 0xb2, 0xd1, 0xd6, 0x43, 0x4b, 0x8b,
                                                  0x29, 0xae, 0x77, 0x5a, 0xd8, 0xc2, 0xe4, 0x8c, 0x53, 0x91};
    static constexpr std::array<uint8_t, 32> SHA256{0x47, 0x3a, 0x0f, 0x4c, 0x3b, 0xe8, 0xa9, 0x36, 0x81, 0xa2, 0x67,
                                                    0xe3, 0xb1, 0xe9, 0xa7, 0xdc, 0xda, 0x11, 0x85, 0x43, 0x6f, 0xe1,
                                                    0x41, 0xf7, 0x74, 0x91, 0x20, 0xa3, 0x03, 0x72, 0x18, 0x13};
    return std::memcmp(oid, oidSize == SHA1.size() ? SHA1.data() : SHA256.data(), oidSize) == 0;
  }

  /** `path`'s stat into `st`: GIT_STATUS_CLEAN for a file or a symlink, else its answer: deleted when absent or behind
   *  a symlinked folder (another folder's file), git_status_folder_'s for a folder, unknown when it cannot be read or
   *  is another kind (a FIFO, a socket). */
  inline uint8_t git_status_lstat_(const std::string & path, GitStatusFolders & folders, GitWorkStat & st) {
#ifdef _WIN32
    std::wstring w;
    WIN32_FILE_ATTRIBUTE_DATA d;
    if (!git_wide_(path, w) || !::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &d)) {
      const DWORD error = ::GetLastError();
      return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? GIT_STATUS_DELETED : GIT_STATUS_UNKNOWN;
    }
    const uint8_t link = git_win_link_(w, d.dwFileAttributes);
    if (link == 2) {
      return GIT_STATUS_UNKNOWN;
    }
    st.link = link == 1;
    if (!st.link && (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      return git_status_folder_(path);  // a junction too: git reads it as a folder
    }
    if (const uint8_t above = folders.read(path.substr(0, path.rfind('/'))); above != GIT_STATUS_CLEAN) {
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
    int failed = ::fstatat(AT_FDCWD, path.c_str(), &s, AT_SYMLINK_NOFOLLOW_ANY);
    const bool ask = failed != 0 && (errno == ELOOP || errno == EINVAL);
    if (ask) {
      failed = ::lstat(path.c_str(), &s);
    }
#  else
    const int failed = ::lstat(path.c_str(), &s);
    constexpr bool ask = true;
#  endif
    if (failed != 0) {
      return errno == ENOENT || errno == ENOTDIR ? GIT_STATUS_DELETED : GIT_STATUS_UNKNOWN;
    }
    if (S_ISDIR(s.st_mode)) {
      return git_status_folder_(path);
    }
    if (ask) {
      if (const uint8_t above = folders.read(path.substr(0, path.rfind('/'))); above != GIT_STATUS_CLEAN) {
        return above;
      }
    }
    st.link = S_ISLNK(s.st_mode);
    if (!st.link && !S_ISREG(s.st_mode)) {
      return GIT_STATUS_UNKNOWN;
    }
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
    st.ino = static_cast<uint32_t>(s.st_ino);
    st.uid = static_cast<uint32_t>(s.st_uid);
    st.gid = static_cast<uint32_t>(s.st_gid);
    st.exec = (s.st_mode & S_IXUSR) != 0;
#endif
    return GIT_STATUS_CLEAN;
  }

  /** The blob id git gives `path`'s content of `size` bytes (a symlink: its target) into `out`: GIT_BLOB_READ, else
   *  GIT_BLOB_FAILED when it cannot be read as that many bytes (gone, or changed meanwhile) or GIT_BLOB_CR when
   *  `stopAtCR` and a byte is a CR. */
  inline uint8_t git_status_blob_id_(
    const std::string & path, bool link, uint64_t size, bool sha256, bool stopAtCR, uint8_t * out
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
      FfshFile file(path.c_str());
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

  /** Whether git opens the repository of `top`'s .git with `top` as its work tree: the .git is a git directory, not
   *  bare, and core.worktree puts the tree nowhere else. */
  inline bool git_is_work_tree_(
    const std::string & top, const std::string & gitDir, const std::string & commonDir, const GitConfig & config
  ) {
    if (!git_is_directory_(gitDir, commonDir)) {
      return false;  // git looks further up, or stops
    }
    if (commonDir != gitDir && !config.worktreeConfig) {
      return true;  // a linked worktree's, which neither decides
    }
    const std::optional<std::string> & worktree = config.worktree;  // an empty one, where git stops, is no top either
    return !config.bare &&
      (!worktree ||
       git_realpath_(git_absolute_(*worktree) ? *worktree : gitDir + "/" + *worktree) == git_realpath_(top));
  }

  /** Whether git takes every core.ignoreCase and core.excludesFile of `list`: it stops at one it refuses, even one set
   *  again later. False too where only git can tell, as for another user's home. */
  inline bool git_takes_rules_config_(const std::vector<GitConfigEntry> & list, const std::string & home) {
    return std::ranges::all_of(list, [&home](const GitConfigEntry & entry) {
      const auto & [key, value] = entry;
      if (key == "core.ignorecase") {
        return git_config_is_bool_(value);
      }
      if (key != "core.excludesfile") {
        return true;
      }
      if (!value) {
        return false;
      }
      constexpr std::string_view optional = ":(optional)";
      const std::string_view file = std::string_view(*value).substr(value->starts_with(optional) ? optional.size() : 0);
      return !file.starts_with('~') || (file.starts_with("~/") && !home.empty());
    });
  }

  /** The entries of the work tree at `top` git compares with nothing on disk: those marked assume-unchanged, and those
   *  marked skip-worktree but, in a sparse checkout, for what is on disk all the same: there git drops the mark. */
  class GitUncheckedEntries : NonCopyable {
   public:
    GitUncheckedEntries(const std::string & top, const GitConfig & config) :
      top_(top), drops_(config.sparseCheckout && !config.sparseExpectsFiles) {}

    /** Fastest asked in the index's order: a folder not on disk is looked for once. */
    bool holds(const std::string & name, const GitIndexEntry & entry) {
      return (entry.flags & 0x8000) != 0 || ((entry.extended & 0x4000) != 0 && !(this->drops_ && this->onDisk_(name)));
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
      this->path_.assign(this->top_).append(1, '/').append(name, 0, length);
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

  /** What git's ignore rules say of a query's untracked files, each rule file read once, as a file first needs it. */
  class GitStatusRules : NonCopyable {
   public:
    /** `read`: what reading `tree` gave of its config. */
    GitStatusRules(const GitQueryTree & tree, const GitConfigEntries & read, const GitEnv & env) :
      cache_(env), base_(static_cast<uint32_t>(tree.top.size() + 1)) {
      this->told_ = !read.failed && read.opens(tree.config.versioned) && git_takes_rules_config_(read.list, env.home) &&
        git_is_work_tree_(tree.top, tree.gitDir, tree.commonDir, tree.config) &&
        this->cache_.takeTop(tree.top, tree.commonDir, tree.config);
    }

    /** GIT_STATUS_IGNORED or GIT_STATUS_UNTRACKED for the untracked file at `path`, below the top and in no nested
     *  repository; GIT_STATUS_UNKNOWN where only git can tell which rules it reads. */
    uint8_t of(const std::string & path) {
      if (!this->told_) [[unlikely]] {
        return GIT_STATUS_UNKNOWN;
      }
      return this->cache_.prunedBelow(
               this->none_, path.c_str(), path.size(), this->base_ - 1, &this->base_, 1, false, this->frames_
             )
        ? GIT_STATUS_IGNORED
        : GIT_STATUS_UNTRACKED;
    }

   private:
    GitIgnoreCache cache_;
    IgnoreSet none_;  // no rules but git's
    const uint32_t base_;
    std::vector<GitFrame> frames_;
    bool told_;
  };

  /** Each of `paths` (absolute, `/`-separated) into `out`, in order: its status against the index of the work tree
   *  holding `root`; `ignored`: an untracked file the ignore rules leave out is GIT_STATUS_IGNORED. */
  inline void git_status_run(
    const std::string & root,
    const std::vector<std::string> & paths,
    const GitEnv & env,
    bool ignored,
    std::vector<uint8_t> & out
  ) {
    out.assign(paths.size(), GIT_STATUS_UNKNOWN);
    GitQueryTree tree;
    GitConfigEntries configRead;
    if (paths.empty() || !tree.read(root, env, ignored ? &configRead : nullptr)) {
      return;
    }
    if (configRead.failed) [[unlikely]] {
      // That read ended early: a tracked file's state is judged by the config read as without `ignored`.
      tree.config = GitConfig();
      GitStampedFiles files;
      git_read_configs_(env, tree.system, tree.xdgGit, tree.config, files, tree.gitDir, tree.commonDir);
    }
    const std::string & top = tree.top;
    const std::string & gitDir = tree.gitDir;
    const GitConfig & config = tree.config;
    const size_t oidSize = tree.oidSize();
    const bool fold = config.ignoreCase == 1;

    // Each path's name under top (empty: outside), and every index name its answer reads: itself, each folder above
    // (a submodule's, a sparse folder's) and each folder's .gitattributes, so the entries kept are the query's.
    std::vector<std::string> rels(paths.size());
    std::unordered_set<std::string, GitStatusNameHash, GitStatusNameEqual> wanted(
      paths.size() * 4, GitStatusNameHash{fold}, GitStatusNameEqual{fold}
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
      const std::string & path = paths[i];
      if (!tree.holds(path)) {
        continue;
      }
      std::string & rel = rels[i];
      rel.assign(path, top.size() + 1);
      wanted.emplace(rel);
      // From the deepest folder up: a folder already expanded has every folder above it expanded too.
      for (size_t slash = rel.rfind('/'); slash != std::string::npos && slash != 0; slash = rel.rfind('/', slash - 1)) {
        const std::string_view folder(rel.data(), slash);
        if (!expanded.emplace(folder).second) {
          break;
        }
        wanted.emplace(folder);
        wanted.emplace(rel, 0, slash + 1);
        wanted.emplace(rel.substr(0, slash + 1) + ".gitattributes");
        if (ignored) {
          wanted.emplace(rel.substr(0, slash + 1) + ".gitignore");
        }
      }
    }

    const std::string indexPath = gitDir + "/index";
    const GitFileStamp indexStamp = git_stamp_(indexPath, false);
    std::vector<GitStatusEntry> entries;
    bool indexAbsent = false;
    if (!indexStamp.present) {
      if (git_exists_(indexPath) || !git_exists_(gitDir)) {
        return;  // an index it cannot read, or no git directory (a worktree's pruned): unknown
      }
      indexAbsent = true;
    } else if (!git_index_each_(gitDir, oidSize, [&](const std::string & name, const GitIndexEntry & entry) {
                 if (wanted.contains(name)) {
                   entries.push_back(GitStatusEntry{.name = name, .entry = entry});
                 }
               })) {
      return;
    }
    std::ranges::stable_sort(entries, [fold](const GitStatusEntry & left, const GitStatusEntry & right) {
      return git_status_less_(left.name, right.name, fold);
    });
#ifdef _WIN32
    const uint64_t indexSec = indexStamp.mtime / 10000000ULL - 11644473600ULL;  // git_stamp_'s FILETIME ticks
#else
    const uint64_t indexSec = indexStamp.mtime / 1000000000ULL;
#endif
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

    GitUncheckedEntries unchecked(top, config);
    std::optional<GitConversions> conversions;  // once a file's content must tell
    std::optional<GitStatusRules> rules;  // once an untracked file must be judged
    // A skip-worktree .gitignore's rules are in the index's blob: git reads them there when no file holds them.
    const bool anyInIndex = ignored && std::ranges::any_of(entries, [](const GitStatusEntry & named) {
                              return (named.entry.extended & 0x4000) != 0 && named.name.ends_with(".gitignore");
                            });
    const auto rulesInIndex = [&range](const std::string & rel) {
      for (size_t end = 0;; ++end) {
        const auto found = range(rel.substr(0, end) + ".gitignore");
        if (!found.empty() && (found.front().entry.extended & 0x4000) != 0) {
          return true;
        }
        end = rel.find('/', end);
        if (end == std::string::npos) {
          return false;
        }
      }
    };

    GitStatusFolders folders(top);
    std::vector<size_t> holders;  // untracked candidates that are anything but a regular file, or absent
    for (size_t i = 0; i < paths.size(); ++i) {
      const std::string & path = paths[i];
      const std::string & rel = rels[i];
      if (rel.empty()) {
        continue;  // outside the work tree: unknown
      }
      const auto found = range(rel);
      if (found.empty()) {
        uint8_t code = GIT_STATUS_UNTRACKED;
        for (size_t slash = rel.find('/'); slash != std::string::npos; slash = rel.find('/', slash + 1)) {
          const auto above = range(rel.substr(0, slash));
          if (!above.empty() && (above.front().entry.mode() >> 12) == GIT_MODE_TYPE_GITLINK) {
            code = GIT_STATUS_UNKNOWN;  // a submodule's file: its own index's
            break;
          }
          const auto folder = range(rel.substr(0, slash + 1));
          if (!folder.empty() && (folder.front().entry.mode() >> 12) == GIT_MODE_TYPE_FOLDER) {
            code = GIT_STATUS_UNKNOWN;  // under a sparse index's folder: only its tree object names its files
            break;
          }
        }
        if (code == GIT_STATUS_UNTRACKED) {
          if ((!indexAbsent || ignored) && config.precomposeUnicode && std::ranges::any_of(rel, [](char byte) {
                return (byte & 0x80) != 0;
              })) {
            code = GIT_STATUS_UNKNOWN;  // perhaps another normalization of the name an entry, or a rule, has
          } else {
            bool holder = false;
            code = git_status_untracked_(top, path, fold, folders, holder);
            if (holder && !indexAbsent) [[unlikely]] {
              holders.push_back(i);
            }
            if (ignored && code == GIT_STATUS_UNTRACKED) {
              if (!rules) {
                rules.emplace(tree, configRead, env);
              }
              code = anyInIndex && rulesInIndex(rel) ? GIT_STATUS_UNKNOWN : rules->of(path);
            }
          }
        }
        out[i] = code;
        continue;
      }
      if (std::ranges::any_of(found, [](const GitStatusEntry & named) {
            return named.entry.stage != 0;
          })) {
        out[i] = GIT_STATUS_UNMERGED;
        continue;
      }
      const GitIndexEntry & entry = found.front().entry;
      const uint32_t type = entry.mode() >> 12;
      if (type == GIT_MODE_TYPE_GITLINK) {
        continue;  // a submodule: its commit, git's to compare
      }
      if (unchecked.holds(found.front().name, entry)) {
        out[i] = GIT_STATUS_CLEAN;
        continue;
      }
      GitWorkStat st;
      if (const uint8_t read = git_status_lstat_(path, folders, st); read != GIT_STATUS_CLEAN) {
        out[i] = read;
        continue;
      }
      if ((entry.extended & 0x2000) != 0) {
        out[i] = GIT_STATUS_ADDED;  // intent-to-add
        continue;
      }
      // A symlink git keeps as a plain file under core.symlinks false: its content is the link's target.
      const bool linkAsFile = type == GIT_MODE_TYPE_LINK && !config.symlinks && !st.link;
      if (!linkAsFile && (st.link ? type != GIT_MODE_TYPE_LINK : type != GIT_MODE_TYPE_FILE)) {
        out[i] = GIT_STATUS_MODIFIED;  // a type change
        continue;
      }
      if (type == GIT_MODE_TYPE_FILE && config.fileMode && ((entry.mode() & 0100) != 0) != st.exec) {
        out[i] = GIT_STATUS_MODIFIED;
        continue;
      }
#ifdef _WIN32
      if (st.link) {
        continue;  // the size git records is the target's length, read by git's readlink: unknown
      }
#endif
      // Nanoseconds too: where a git built without USE_NSEC trusts a same-second rewrite, the content decides.
      bool changed = entry.field(2) != st.mtimeSec || entry.field(3) != st.mtimeNsec;
      if (!config.checkStatMinimal) {
        changed = changed || (config.trustCtime && (entry.field(0) != st.ctimeSec || entry.field(1) != st.ctimeNsec)) ||
          entry.field(5) != st.ino || entry.field(7) != st.uid || entry.field(8) != st.gid;
      }
      const uint32_t indexedSize = entry.field(9);
      const auto low = static_cast<uint32_t>(st.size);
      const bool resized = indexedSize != (low == 0 && st.size != 0 ? 0x80000000U : low);  // git's: 0 says racy
      // Size 0 of a blob not empty: git saw the file as new as its index, and has its content compared.
      const bool untrusted = indexedSize == 0 && !git_is_empty_blob_(entry.oid, oidSize);
      if (!changed && !resized && !untrusted && indexSec > entry.field(2)) {
        out[i] = GIT_STATUS_CLEAN;  // the stat git trusts: the index was written after the file's last change
        continue;
      }
      if (!st.link && !conversions) {
        conversions.emplace(tree, env, [&](const std::string & name) {
          return std::ranges::any_of(range(name), [](const GitStatusEntry & named) {
            return (named.entry.mode() >> 12) == GIT_MODE_TYPE_FILE;
          });
        });
      }
      // The size git recorded is the work tree file's: a conversion makes another blob size, so its bytes decide.
      const uint8_t level = st.link ? GIT_CONVERTS_NONE : conversions->of(path);
      if (level == GIT_CONVERTS_MORE) {
        continue;  // the content git compares is what a filter or an encoding makes of it: unknown
      }
      if (resized && indexedSize != 0 && level == GIT_CONVERTS_NONE) {  // 0: git smudged a racily clean entry
        out[i] = GIT_STATUS_MODIFIED;
        continue;
      }
      uint8_t oid[32];
      const uint8_t read = git_status_blob_id_(path, st.link, st.size, config.sha256, level == GIT_CONVERTS_EOL, oid);
      if (read == GIT_BLOB_READ) {
        out[i] = std::memcmp(oid, entry.oid, oidSize) == 0 ? GIT_STATUS_CLEAN : GIT_STATUS_MODIFIED;
      }  // else unknown: gone or changed while read, or a CR a line-ending conversion would change
    }

    if (!holders.empty()) [[unlikely]] {
      // Index entries below anything but a regular file, or an absent path, answer it tracked, as git ls-files lists
      // them (names fold under core.ignoreCase, as the file answers do): one more pass, which only such a query pays.
      std::unordered_map<std::string_view, bool, GitStatusNameHash, GitStatusNameEqual> below(
        holders.size() * 2, GitStatusNameHash{fold}, GitStatusNameEqual{fold}
      );
      for (const size_t i : holders) {
        below.emplace(rels[i], false);
      }
      if (git_index_each_(gitDir, oidSize, [&](const std::string & name, const GitIndexEntry & /*entry*/) {
            for (size_t slash = name.find('/'); slash != std::string::npos; slash = name.find('/', slash + 1)) {
              if (const auto it = below.find(std::string_view(name.data(), slash)); it != below.end()) {
                it->second = true;
              }
            }
          })) {
        for (const size_t i : holders) {
          if (below.find(rels[i])->second) {
            out[i] = GIT_STATUS_TRACKED;
          }
        }
      }
    }
  }

}  // namespace fast_fs_hash

#endif
