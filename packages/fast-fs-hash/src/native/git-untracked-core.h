/**
 * git-untracked-core.h — a work tree's untracked (or ignored) entries, byte for byte as git ls-files -z --others lists
 * them, without a git process: git's walk (dir.c) over the index, the ignore rules and the folders, each listed ahead
 * by pool threads. No answer, never a guess, where only git can tell. Keeps nothing between calls.
 */

#ifndef _FAST_FS_HASH_GIT_UNTRACKED_CORE_H
#define _FAST_FS_HASH_GIT_UNTRACKED_CORE_H

#include "core/ListAhead.h"
#include "core/NonCopyable.h"
#include "core/ThreadPool.h"
#include "git-status-core.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchGitState.h"
#include "watch/WatchGlob.h"

#include <algorithm>
#include <cerrno>
#include <climits>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#ifdef _WIN32
#  include "watch/backends/PollBackend.h"
#else
#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <iconv.h>
#endif

namespace fast_fs_hash {

  struct GitUntrackedOptions {
    std::string root;
    GitEnv env;
    std::string indexFile;  // empty: the work tree's own
    bool excludeStandard = true;
    bool ignored = false;
    bool directory = false;
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
  };

  /** What a path is to git's walk: a symlink is a file, a FIFO or a socket nothing. */
  enum class GitEntryKind : uint8_t {
    FILE,
    FOLDER,
    JUNCTION,  // Windows: a folder git enters though it leads elsewhere, perhaps back
    OTHER,
    GONE,
    UNREADABLE,
  };

#ifndef _WIN32
  inline GitEntryKind git_entry_kind_(int dirFd, const char * path) noexcept {
    struct stat st{};
    if (::fstatat(dirFd, path, &st, AT_SYMLINK_NOFOLLOW) != 0) {
      return errno == ENOENT ? GitEntryKind::GONE : GitEntryKind::UNREADABLE;
    }
    return S_ISDIR(st.st_mode)                     ? GitEntryKind::FOLDER
      : S_ISREG(st.st_mode) || S_ISLNK(st.st_mode) ? GitEntryKind::FILE
                                                   : GitEntryKind::OTHER;
  }
#else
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
      const DWORD error = ::GetLastError();
      return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? GitEntryKind::GONE
                                                                            : GitEntryKind::UNREADABLE;
    }
    return git_entry_kind_(wide, attributes);
#endif
  }

  /** Names as git reads them from disk under core.precomposeUnicode: through the same system converter. */
  class GitNameComposer : NonCopyable {
   public:
#ifndef __APPLE__
    explicit GitNameComposer(bool /*enabled*/) noexcept {}

    /** Only git for macOS composes. */
    bool compose(std::string & /*name*/) const noexcept { return true; }
#else
    explicit GitNameComposer(bool enabled) noexcept : enabled_(enabled) {}
    ~GitNameComposer() {
      if (this->open_) {
        ::iconv_close(this->converter_);
      }
    }

    /** `name` composed in place, kept when it cannot be; false when the system has no converter (git stops there). */
    bool compose(std::string & name) {
      if (!this->enabled_ || std::ranges::all_of(name, [](char byte) {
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
      std::string composed(std::max<size_t>(name.size(), NAME_MAX) + 1, '\0');
      char * in = name.data();
      size_t inLeft = name.size() + 1;  // its NUL too: it ends the last composition
      char * out = composed.data();
      size_t outLeft = composed.size();
      if (::iconv(this->converter_, &in, &inLeft, &out, &outLeft) != static_cast<size_t>(-1) && inLeft == 0) {
        composed.resize(std::strlen(composed.c_str()));
        name = std::move(composed);
      }
      return true;
    }

   private:
    iconv_t converter_{};
    bool open_ = false;
    bool enabled_;
#endif
  };

  /** One folder's entries, as ListAhead's threads read them. */
  struct GitUntrackedListing : ListAheadSlot {
    enum class Outcome : uint8_t { READ, GONE, UNREADABLE };
    struct Entry {
      size_t name;  // in `names`
      size_t size;
      GitEntryKind kind;
    };

    std::string abs;  // the folder
    bool precompose = false;

    Outcome outcome = Outcome::READ;
    bool hasGit = false;  // in any case, as a volume may fold it: opening it decides
    bool hasGitignore = false;
    std::string names;
    std::vector<Entry> entries;  // but `.git` and what git lists never (a FIFO, a socket)

    void list() {
      this->outcome = Outcome::READ;
      this->hasGit = false;
      this->hasGitignore = false;
      this->names.clear();
      this->entries.clear();
      this->read_();
    }

   private:
#ifdef _WIN32
    std::vector<uint64_t> buf_;
    std::vector<PollDirEntry> listed_;
#endif
    std::string name_;

    bool add_(GitEntryKind kind, GitNameComposer & composer) {
      std::string & name = this->name_;
      if (name[0] == '.') {
        this->hasGitignore =
          this->hasGitignore || (name.size() == 10 && watch_equal_n(name.data(), ".gitignore", 10, true));
        this->hasGit = this->hasGit || (name.size() == 4 && watch_equal_n(name.data(), ".git", 4, true));
        if (name == ".git") {
          return true;
        }
      }
      if (kind == GitEntryKind::OTHER || kind == GitEntryKind::GONE) {
        return true;
      }
      if (kind == GitEntryKind::UNREADABLE || !composer.compose(name)) {
        return false;
      }
      this->entries.push_back(Entry{.name = this->names.size(), .size = name.size(), .kind = kind});
      this->names += name;
      return true;
    }

    void read_() {
      GitNameComposer composer(this->precompose);
#ifndef _WIN32
      const int fd = ::open(this->abs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
      if (fd < 0) {
        this->outcome = errno == ENOENT || errno == ENOTDIR ? Outcome::GONE : Outcome::UNREADABLE;
        return;
      }
      DIR * dir = ::fdopendir(fd);
      if (dir == nullptr) [[unlikely]] {
        ::close(fd);
        this->outcome = Outcome::UNREADABLE;
        return;
      }
      bool whole = true;
      for (errno = 0; whole;) {
        const struct dirent * entry = ::readdir(dir);
        if (entry == nullptr) {
          whole = errno == 0;
          break;
        }
        const char * name = entry->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
          continue;
        }
        GitEntryKind kind = GitEntryKind::OTHER;
        switch (entry->d_type) {
          case DT_REG:
          case DT_LNK: kind = GitEntryKind::FILE; break;
          case DT_DIR: kind = GitEntryKind::FOLDER; break;
          case DT_UNKNOWN: kind = git_entry_kind_(fd, name); break;
          default: break;
        }
        this->name_ = name;
        whole = this->add_(kind, composer);
        errno = 0;
      }
      ::closedir(dir);
#else
      bool git = false;
      bool gitignore = false;
      bool whole = true;
      if (!poll_list_dir_(this->abs, false, this->buf_, this->listed_, git, gitignore, &whole)) {
        const DWORD error = ::GetLastError();
        this->outcome =
          error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? Outcome::GONE : Outcome::UNREADABLE;
        return;
      }
      std::wstring wide;
      for (PollDirEntry & entry : this->listed_) {
        GitEntryKind kind = (entry.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 ? GitEntryKind::FOLDER : GitEntryKind::FILE;
        if ((entry.attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
          kind = git_wide_(this->abs + "/" + entry.name, wide) ? git_entry_kind_(wide, entry.attrs)
                                                               : GitEntryKind::UNREADABLE;
        }
        this->name_ = std::move(entry.name);
        whole = whole && this->add_(kind, composer);
      }
#endif
      if (!whole) [[unlikely]] {
        this->outcome = Outcome::UNREADABLE;
      }
    }
  };

  /** Whether git takes `head` for a HEAD: it names a ref or an object (setup.c validate_headref). */
  inline bool git_is_head_(const std::string & head) {
#ifndef _WIN32
    char target[6] = {};
    if (::readlink(head.c_str(), target, 5) >= 0) {
      return std::strcmp(target, "refs/") == 0;
    }
#endif
    std::string text;
    if (!git_read_file_(head, text, false, nullptr)) {
      return false;
    }
    if (text.starts_with("ref:")) {
      const size_t ref = text.find_first_not_of(" \t\n\r", 4);
      return ref != std::string::npos && text.compare(ref, 5, "refs/") == 0;
    }
    return text.size() >= 40 && text.find_first_not_of("0123456789abcdefABCDEF") >= 40;
  }

  /** Whether git takes `gitDir` for a git directory (setup.c is_git_directory): a HEAD, and the common directory's
   *  objects and refs. */
  inline bool git_is_directory_(const std::string & gitDir, const std::string & commonDir) {
    if (!git_is_head_(gitDir + "/HEAD")) {
      return false;
    }
#ifndef _WIN32
    return ::access((commonDir + "/objects").c_str(), X_OK) == 0 && ::access((commonDir + "/refs").c_str(), X_OK) == 0;
#else
    return git_exists_(commonDir + "/objects") && git_exists_(commonDir + "/refs");
#endif
  }

  /** Names that are one where the repository folds case. */
  using GitNameSet = std::unordered_set<std::string, GitStatusNameHash, GitStatusNameEqual>;

  /** The index as the walk asks it: each entry's name, and each folder above one. */
  class GitUntrackedIndex : NonCopyable {
   public:
    static constexpr uint8_t ENTRY = 1;
    static constexpr uint8_t GITLINK = 2;
    static constexpr uint8_t FOLDER = 4;  // entries lie below

    explicit GitUntrackedIndex(bool fold) : names_(0, GitStatusNameHash{fold}, GitStatusNameEqual{fold}), fold_(fold) {}

    /** The index at `path` read; false where git's answer needs more than its entries' names: an index split, sparse
     *  or unreadable, names only a fold makes one (an entry's, or a folder of `spelled`), or
     *  (`rules`) a .gitignore git reads from the index. An absent index holds nothing, as git reads it. */
    bool read(const std::string & path, size_t oidSize, bool rules, const GitNameSet & spelled) {
      if (!git_stamp_(path, false).present) {
        return git_entry_kind_(path) == GitEntryKind::GONE;
      }
      GitIndexEntries entries(path, oidSize);
      const int64_t size = entries.reader().size();
      this->names_.reserve(size > 0 ? static_cast<size_t>(size) / 100 : 0);
      std::string folder;  // the last entry's, its `/` kept
      while (entries.next()) {
        const std::string & name = entries.name();
        const uint32_t type = entries.entry().mode() >> 12;
        if (name.empty() || type == GIT_MODE_TYPE_FOLDER) {
          return false;
        }
        const size_t slash = name.rfind('/');
        const size_t base = slash == std::string::npos ? 0 : slash + 1;
        if (
          rules && (entries.entry().extended & 0x4000) != 0 && name.compare(base, std::string::npos, ".gitignore") == 0
        ) {
          return false;
        }
        const uint8_t flags = type == GIT_MODE_TYPE_GITLINK ? ENTRY | GITLINK : ENTRY;
        const auto [it, added] = this->names_.try_emplace(name, flags);
        if (!added) {
          if (it->first != name || ((it->second & ENTRY) != 0 && it->second != ((it->second & FOLDER) | flags))) {
            return false;
          }
          it->second |= flags;
        }
        if (base != folder.size() || !name.starts_with(folder)) {
          folder.assign(name, 0, base);
          // Each folder's spelling, where the loop below stops at a folder known in any.
          for (size_t end = spelled.empty() ? 0 : slash; end != std::string::npos && end != 0;
               end = name.rfind('/', end - 1)) {
            const std::string_view above = std::string_view(name).substr(0, end);
            const auto asked = spelled.find(above);
            if (asked != spelled.end() && *asked != above) {
              return false;
            }
          }
          for (size_t end = slash; end != std::string::npos && end != 0; end = name.rfind('/', end - 1)) {
            uint8_t & above = this->names_.try_emplace(name.substr(0, end), 0).first->second;
            if ((above & FOLDER) != 0) {
              break;
            }
            above |= FOLDER;
          }
        }
      }
      GitIndexLink link;
      return entries.valid() && git_index_link_(entries, oidSize, link) && link.shared.empty();
    }

    bool empty() const noexcept { return this->names_.empty(); }

    /** What the index holds at `name`; `exact`, whether an entry is spelled so. */
    uint8_t at(std::string_view name, bool & exact) const {
      const auto it = this->names_.find(name);
      if (it == this->names_.end()) {
        exact = false;
        return 0;
      }
      exact = (it->second & ENTRY) != 0 && it->first == name;
      return it->second;
    }

    bool holdsBelow(std::string_view name) const {
      bool exact = false;
      return (this->at(name, exact) & FOLDER) != 0;
    }

   private:
    std::unordered_map<std::string, uint8_t, GitStatusNameHash, GitStatusNameEqual> names_;
    bool fold_;
  };

  /** One call's walk: folders in the order found, each listed ahead and judged once, its answer put in git's order at
   *  the end. */
  class GitUntrackedWalk : NonCopyable {
   public:
    /** `pool`: whose threads list ahead; null: the caller's alone. */
    GitUntrackedWalk(const GitUntrackedOptions & options, ThreadPool * pool) :
      options_(options), pool_(ThreadPool::hardware_concurrency() < 2 ? nullptr : pool) {}

    /** The answer into `out`; false where only git can tell. */
    bool run(std::string & out) {
      if (this->options_.ignored && !this->options_.excludeStandard) {
        return false;  // git refuses it
      }
      const std::string root = git_realpath_(this->options_.root);  // git climbs from the folder a symlink leads to
      const std::vector<std::string> tops = root.empty() ? std::vector<std::string>() : git_work_tree_tops({root});
      if (tops.empty()) {
        return false;
      }
      this->top_ = tops.front();
      if (!this->readConfig_()) {
        return false;
      }
      GitNameSet spelled(0, GitStatusNameHash{this->fold_}, GitStatusNameEqual{this->fold_});
      if (!this->options_.everything && !this->readFolders_(spelled)) {
        return false;
      }
      this->index_ = std::make_unique<GitUntrackedIndex>(this->fold_);
      const std::string & index = this->options_.indexFile;
      if (!this->index_->read(
            index.empty() ? this->gitDir_ + "/index" : index, this->oidSize_, this->options_.excludeStandard, spelled
          )) {
        return false;
      }
      std::vector<GitFrame> & frames = this->frames_.emplace_back();
      if (this->options_.excludeStandard) {
        this->ignore_ = std::make_unique<GitIgnoreCache>(this->options_.env);
        this->ignore_->folderFrames(this->top_, frames);
      }
      Folder & start = this->folders_.emplace_back();
      start.at.tracked = !this->index_->empty();
      start.nests = false;
      if (this->options_.everything) {
        start.abs = this->top_;
        if (!this->walk_(0)) {
          return false;
        }
      } else if (!this->startFolders_() || !this->walk_(1)) {
        return false;
      }
      this->settle_();
      this->write_(out);
      return true;
    }

   private:
    // What an entry is to the folder above it, as git ranks it (dir.c's path_treatment): the highest holds.
    static constexpr uint8_t NOTHING = 0;
    static constexpr uint8_t EXCLUDED = 1;
    static constexpr uint8_t UNTRACKED = 2;

    static constexpr uint32_t NONE = UINT32_MAX;

    /** What judges a folder's entries. */
    struct Judge {
      uint32_t frames = 0;  // in frames_
      bool tracked = false;  // index entries lie below it
      bool excluded = false;  // left out by the rules, so all below it is
    };

    struct Folder {
      std::string abs;  // until listed
      Judge at;
      uint32_t parent = 0;
      uint32_t item = NONE;  // its own in items_
      uint32_t itemsBegin = 0;
      uint32_t itemsEnd = 0;
      GitUntrackedListing * listing = nullptr;
      uint8_t state = NOTHING;
      bool nests = true;  // a repository there is listed as one entry, not entered
      bool leads = false;  // one of the folders asked lies below it
      bool whole = false;  // ignored and directory: listed itself when all it holds is left out
    };

    /** An entry to list, or a folder entered. */
    struct Item {
      size_t name;  // in names_
      uint32_t size;
      uint32_t folder;  // in folders_, NONE for one not entered
      bool isFolder;
      bool listed;
      bool listable;  // a folder: no index entry has its very name (git's index_name_is_other)
    };

    bool readConfig_() {
      GitStampedFiles files;
      std::string commonDir;
      git_top_dirs_(this->top_, files, this->gitDir_, commonDir);
      if (!git_is_directory_(this->gitDir_, commonDir)) {
        return false;  // git looks further up, or stops
      }
      GitConfig config;
      const GitEnv & env = this->options_.env;
      git_read_configs_(env, git_system_files_(env), git_xdg_dir_(env), config, files, this->gitDir_, commonDir);
      if (commonDir == this->gitDir_ || config.worktreeConfig) {  // else a linked worktree's, which neither decides
        if (config.bare) {
          return false;
        }
        const std::string & worktree = config.worktree;
        if (
          !worktree.empty() &&
          git_realpath_(git_absolute_(worktree) ? worktree : this->gitDir_ + "/" + worktree) != this->top_
        ) {
          return false;
        }
      }
      this->fold_ = config.ignoreCase == 1;
      this->precompose_ = config.precomposeUnicode;
      this->oidSize_ = config.sha256 ? 32 : 20;
      return true;
    }

    /** options_.folders into asked_, as git would match them; `spelled`: the folder holding each. False when one is no
     *  name from the top. */
    bool readFolders_(GitNameSet & spelled) {
      GitNameComposer composer(this->precompose_);
      for (std::string folder : this->options_.folders) {
        const bool slashed = folder.ends_with('/');
        while (folder.ends_with('/') && folder.size() > 1) {
          folder.pop_back();
        }
        const std::string framed = "/" + folder + "/";
        if (
          folder.find('\0') != std::string::npos || framed.find("//") != std::string::npos ||
          framed.find("/./") != std::string::npos || framed.find("/../") != std::string::npos ||
          !composer.compose(folder)
        ) {
          return false;
        }
        if (slashed) {
          const GitEntryKind kind = git_entry_kind_(this->top_ + "/" + folder);
          if (kind == GitEntryKind::FILE || kind == GitEntryKind::OTHER || kind == GitEntryKind::GONE) {
            continue;  // a name ending in `/` is a folder's alone
          }
        }
        const size_t slash = folder.rfind('/');
        if (slash != std::string::npos) {
          const std::string above = folder.substr(0, slash);
          if (*spelled.insert(above).first != above) {
            return false;
          }
        }
        if (slashed) {
          folder += '/';
        }
        this->asked_.push_back(std::move(folder));
      }
      std::ranges::sort(this->asked_);
      return true;
    }

    /** Whether one of the folders asked lies below the folder `name`, itself not asked by `name/`, which git lists as
     * one entry. */
    bool leads_(const char * name) const {
      if (this->asked_.size() < 2) [[likely]] {
        return false;
      }
      const std::string below = std::string(name) + "/";
      const auto it = std::ranges::lower_bound(this->asked_, below);
      return it != this->asked_.end() && it->starts_with(below) && *it != below;
    }

    /** Each folder asked and under no other one judged as its parent's entry, an item of the first folder. */
    bool startFolders_() {
      std::unordered_set<std::string_view> asked;
      for (const std::string_view folder : this->asked_) {
        asked.insert(folder.substr(0, folder.size() - (folder.ends_with('/') ? 1 : 0)));
      }
      for (const std::string_view folder : asked) {
        bool under = false;
        for (size_t slash = folder.find('/'); !under && slash != std::string::npos;
             slash = folder.find('/', slash + 1)) {
          under = asked.contains(folder.substr(0, slash));
        }
        if (!under && !this->startFolder_(std::string(folder))) {
          return false;
        }
      }
      this->folders_[0].itemsEnd = static_cast<uint32_t>(this->items_.size());
      return true;
    }

    bool startFolder_(const std::string & folder) {
      const size_t base = this->relative_();
      const std::string path = this->top_ + (base == this->top_.size() ? "" : "/") + folder;
      GitEntryKind kind = GitEntryKind::FOLDER;
      for (size_t start = base; start <= path.size();) {
        if (kind != GitEntryKind::FOLDER) {
          return true;  // below a file or a symlink
        }
        const size_t end = std::min(path.find('/', start), path.size());
        if (GitStatusNameEqual{this->fold_}(std::string_view(path).substr(start, end - start), ".git")) {
          return true;
        }
        kind = git_entry_kind_(path.substr(0, end));
        if (kind == GitEntryKind::GONE || kind == GitEntryKind::OTHER) {
          return true;
        }
        if (kind == GitEntryKind::UNREADABLE || kind == GitEntryKind::JUNCTION) {
          return false;
        }
        start = end + 1;
      }
      // Where a volume folds case, git lists a name spelled otherwise than on disk as asked, or not at all.
      std::string spelled = git_realpath_(path);
      GitNameComposer composer(this->precompose_);
      if (spelled.size() <= base || !composer.compose(spelled.erase(0, base)) || spelled != folder) {
        return false;  // a symlink too: its own spelling is not read
      }
      const size_t last = folder.rfind('/');
      // Asked for one folder, git reads the index below the one holding it only.
      const bool deep = last != std::string::npos && this->index_->holdsBelow(std::string_view(folder).substr(0, last));
      Judge at = this->folders_[0].at;
      for (size_t end = path.find('/', base); end != std::string::npos; end = path.find('/', end + 1)) {
        bool entered = false;
        if (!this->above_(path.substr(0, end), deep, at, entered)) {
          return false;
        }
        if (!entered) {
          return true;
        }
      }
      return this->entry_(0, at, path, base, kind);
    }

    /** `path`, a folder above one asked, judged: `at` becomes its entries' judge when git enters it (`entered`). False
     *  where git's answer is more than the folder asked. */
    bool above_(const std::string & path, bool deep, Judge & at, bool & entered) {
      bool exact = false;
      const uint8_t held = at.tracked ? this->index_->at(path.c_str() + this->relative_(), exact) : 0;
      if ((held & GitUntrackedIndex::GITLINK) != 0) {
        return false;
      }
      at.tracked = (held & GitUntrackedIndex::FOLDER) != 0;
      at.excluded = at.excluded || this->ruledOut_(path, at, true);
      if (at.excluded && !this->options_.ignored) {
        return true;
      }
      if (!deep) {
        if (this->nested_(path)) {
          return !at.tracked && !at.excluded;
        }
        if (at.excluded && this->options_.directory) {
          return false;  // git lists `path` itself
        }
      }
      this->readRules_(path, true, at);
      entered = true;
      return true;
    }

    /** Whether git takes `folder`, which may hold a .git, for another repository (setup.c is_nonbare_repository_dir).
     */
    bool nested_(const std::string & folder) const {
      const std::string git = folder + "/.git";
      if (!git_exists_(git)) {
        return false;
      }
      GitStampedFiles files;
      std::string gitDir;
      std::string commonDir;
      git_top_dirs_(folder, files, gitDir, commonDir);
      std::string text;
      if (git_stamp_(git, false).present && !git_read_file_(git, text, false, nullptr)) {
        return true;  // a file git cannot read: it errs on this side
      }
      return git_is_directory_(gitDir, commonDir) && git_realpath_(git) != git_realpath_(this->gitDir_);
    }

    /** Where a name from the top starts in an absolute path. */
    size_t relative_() const noexcept { return this->top_.size() + (this->top_.ends_with('/') ? 0 : 1); }

    bool ruledOut_(const std::string & path, const Judge & at, bool isFolder) const {
      const std::vector<GitFrame> & frames = this->frames_[at.frames];
      const auto base = static_cast<uint32_t>(this->relative_());
      return !frames.empty() && this->rules_.ruled(path.c_str(), &base, 1, frames.data(), frames.size(), isFolder);
    }

    /** `folder`'s own .gitignore added to what judges its entries. */
    void readRules_(const std::string & folder, bool hasGitignore, Judge & at) {
      if (!hasGitignore || at.excluded || !this->ignore_) {
        return;
      }
      std::vector<GitFrame> frames = this->frames_[at.frames];
      if (this->ignore_->listed(folder, false, true, frames)) {
        this->frames_.push_back(std::move(frames));
        at.frames = static_cast<uint32_t>(this->frames_.size() - 1);
      }
    }

    void add_(std::string_view name, uint32_t folder, bool isFolder, bool listed, bool listable) {
      this->items_.push_back(
        Item{
          .name = this->names_.size(),
          .size = static_cast<uint32_t>(name.size()),
          .folder = folder,
          .isFolder = isFolder,
          .listed = listed && listable,
          .listable = listable,
        }
      );
      this->names_ += name;
    }

    /** An entry of folder `parent`, judged by `at` as git's treat_path does; `path` absolute, its item's name from
     *  `base` on. False where only git can tell. */
    bool entry_(uint32_t parent, const Judge & at, const std::string & path, size_t base, GitEntryKind kind) {
      const bool isFolder = kind != GitEntryKind::FILE;
      const char * name = path.c_str() + this->relative_();
      bool exact = false;
      const uint8_t held = at.tracked ? this->index_->at(name, exact) : 0;
      if (!isFolder && (held & GitUntrackedIndex::ENTRY) != 0) {
        return true;
      }
      const bool excluded = at.excluded || this->ruledOut_(path, at, isFolder);
      const bool ignored = this->options_.ignored;
      if (excluded && !ignored) {
        return true;
      }
      const bool tracked = (held & GitUntrackedIndex::FOLDER) != 0;
      if (isFolder && (held & GitUntrackedIndex::GITLINK) != 0) {
        return true;
      }
      const bool leads = isFolder && !excluded && this->leads_(name);
      const bool whole = this->options_.directory && !tracked && !leads;
      const std::string_view own = std::string_view(path).substr(base);
      if (!isFolder || (whole && excluded == ignored)) {
        uint8_t & state = this->folders_[parent].state;
        state = std::max(state, excluded ? EXCLUDED : UNTRACKED);
        if (excluded == ignored) {
          this->add_(own, NONE, isFolder, true, !exact);
        }
        return true;
      }
      if (kind == GitEntryKind::JUNCTION) {
        return false;
      }
      const auto index = static_cast<uint32_t>(this->folders_.size());
      const auto item = static_cast<uint32_t>(this->items_.size());
      this->add_(own, index, true, false, !exact);
      Folder & folder = this->folders_.emplace_back();
      folder.abs = path;
      folder.at = Judge{.frames = at.frames, .tracked = tracked, .excluded = excluded};
      folder.parent = parent;
      folder.item = item;
      folder.nests = !tracked;
      folder.leads = leads;
      folder.whole = whole;
      return true;
    }

    /** Every folder from `next` on, and those found on the way, listed and judged; false where only git can tell. */
    bool walk_(size_t next) {
      using Ahead = ListAhead<GitUntrackedListing>;
      std::unique_ptr<Ahead, typename Ahead::Close> ahead;
      GitUntrackedListing own;
      own.precompose = this->precompose_;
      for (size_t offered = next; next < this->folders_.size(); ++next) {
        GitUntrackedListing * listing = this->folders_[next].listing;
        if (listing != nullptr) {
          ahead->take(*listing);
        } else {
          listing = &own;
          own.abs = this->folders_[next].abs;
          own.list();
        }
        if (listing->outcome == GitUntrackedListing::Outcome::UNREADABLE || !this->judge_(next, *listing)) {
          return false;
        }
        if (listing != &own) {
          ahead->done(*listing);
        }
        if (this->pool_ == nullptr || this->folders_.size() < next + 3) {
          continue;
        }
        if (ahead == nullptr) {
          ahead.reset(Ahead::create(*this->pool_));
        }
        offered = std::max(offered, next + 1);
        for (; offered < this->folders_.size() && offered <= next + Ahead::WINDOW; ++offered) {
          GitUntrackedListing & slot = ahead->slot();
          slot.abs = this->folders_[offered].abs;
          slot.precompose = this->precompose_;
          this->folders_[offered].listing = &slot;
          ahead->offer(slot);
        }
        ahead->kick();
      }
      return true;
    }

    bool judge_(size_t index, const GitUntrackedListing & listing) {
      Folder & folder = this->folders_[index];
      std::string path = std::move(folder.abs);
      folder.listing = nullptr;
      if (folder.nests && listing.hasGit && this->nested_(path)) {
        if (!folder.leads) {
          Item & item = this->items_[folder.item];
          item.listed = item.listable && folder.at.excluded == this->options_.ignored;
          folder.state = folder.at.excluded ? EXCLUDED : UNTRACKED;
          folder.whole = false;
        }
        return true;
      }
      if (index != 0) {
        this->readRules_(path, listing.hasGitignore, folder.at);  // the top's come with its frames
      }
      const Judge at = folder.at;  // `folder` moves as entries are found
      folder.itemsBegin = static_cast<uint32_t>(this->items_.size());
      path += '/';
      const size_t base = path.size();
      for (const GitUntrackedListing::Entry & entry : listing.entries) {
        const std::string_view name = std::string_view(listing.names).substr(entry.name, entry.size);
        if (this->fold_ && GitStatusNameEqual{true}(name, ".git")) [[unlikely]] {
          continue;
        }
        path.resize(base);
        path += name;
        if (!this->entry_(static_cast<uint32_t>(index), at, path, base, entry.kind)) {
          return false;
        }
      }
      this->folders_[index].itemsEnd = static_cast<uint32_t>(this->items_.size());
      return true;
    }

    /** With ignored and directory, each folder whose entries are all left out listed beside them (dir.c
     *  treat_directory): one found later never holds one found before it, so from the last up. */
    void settle_() {
      if (!this->options_.ignored || !this->options_.directory) {
        return;
      }
      for (size_t i = this->folders_.size(); i-- > 1;) {
        Folder & folder = this->folders_[i];
        if (folder.whole && folder.state == NOTHING) {
          folder.state = UNTRACKED;  // an empty folder
        }
        if (folder.whole && folder.state == EXCLUDED) {
          this->items_[folder.item].listed = this->items_[folder.item].listable;
        }
        uint8_t & above = this->folders_[folder.parent].state;
        above = std::max(above, folder.state);
      }
    }

    /** The items listed into `out` in byte order, each ended by a NUL: a folder's sorted as its names end in `/`. */
    void write_(std::string & out) {
      const char * names = this->names_.data();
      const auto less = [names](const Item & left, const Item & right) {
        const size_t common = std::min(left.size, right.size);
        const int order = std::memcmp(names + left.name, names + right.name, common);
        if (order != 0) {
          return order < 0;
        }
        const auto next = [names, common](const Item & item) -> int {
          return item.size > common ? static_cast<unsigned char>(names[item.name + common]) : (item.isFolder ? '/' : 0);
        };
        return next(left) < next(right);
      };
      struct Open {
        uint32_t at;
        uint32_t end;
        size_t prefix;  // of the folder above
      };
      std::vector<Open> stack;
      std::string prefix;
      const auto enter = [&](const Folder & folder, size_t above) {
        std::sort(this->items_.begin() + folder.itemsBegin, this->items_.begin() + folder.itemsEnd, less);
        stack.push_back(Open{.at = folder.itemsBegin, .end = folder.itemsEnd, .prefix = above});
      };
      enter(this->folders_[0], 0);
      while (!stack.empty()) {
        Open & open = stack.back();
        if (open.at == open.end) {
          prefix.resize(open.prefix);
          stack.pop_back();
          continue;
        }
        const Item & item = this->items_[open.at++];
        const std::string_view name(names + item.name, item.size);
        if (item.listed) {
          out += prefix;
          out += name;
          if (item.isFolder) {
            out += '/';
          }
          out += '\0';
        }
        if (item.folder != NONE) {
          const Folder & folder = this->folders_[item.folder];
          if (folder.itemsBegin != folder.itemsEnd) {
            const size_t above = prefix.size();
            prefix += name;
            prefix += '/';
            enter(folder, above);
          }
        }
      }
    }

    const GitUntrackedOptions & options_;
    ThreadPool * const pool_;
    std::string top_;  // its real path
    std::string gitDir_;
    size_t oidSize_ = 20;
    bool fold_ = false;  // core.ignoreCase
    bool precompose_ = false;
    std::vector<std::string> asked_;  // options_.folders, composed and sorted, a trailing `/` kept
    std::unique_ptr<GitUntrackedIndex> index_;
    std::unique_ptr<GitIgnoreCache> ignore_;  // null: no rules
    IgnoreSet rules_;  // empty: git's frames alone judge
    std::vector<std::vector<GitFrame>> frames_;
    std::vector<Folder> folders_;  // each after the one holding it
    std::vector<Item> items_;  // each folder's side by side
    std::string names_;
  };

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_untracked_run(const GitUntrackedOptions & options, ThreadPool * pool, std::string & out) {
    return GitUntrackedWalk(options, pool).run(out);
  }

}  // namespace fast_fs_hash

#endif
