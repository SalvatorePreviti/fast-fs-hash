/**
 * git-refs-core.h — a repository of any kind found as git finds it (GitRepository), and its refs read as git reads
 * them (GitRefStore): loose and packed, or a reftable's; nothing is kept between calls.
 */

#ifndef _FAST_FS_HASH_GIT_REFS_CORE_H
#define _FAST_FS_HASH_GIT_REFS_CORE_H

#include "core/NonCopyable.h"
#include "git-config-core.h"
#include "git-packed-refs-core.h"
#include "git-reftable-core.h"
#include "git-untracked-core.h"
#include "watch/WatchGitIgnore.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  inline constexpr std::string_view GIT_SPACE = " \t\n\r";  // what git's isspace takes

  /** The repository the environment names and how far one is looked for, each none when its variable is not set. */
  struct GitRepositoryEnv {
    std::optional<std::string> gitDir;  // GIT_DIR
    std::optional<std::string> commonDir;  // GIT_COMMON_DIR
    std::optional<std::string> ceilings;  // GIT_CEILING_DIRECTORIES
    bool acrossFilesystem = false;  // GIT_DISCOVERY_ACROSS_FILESYSTEM
  };

  /** The length of the deepest folder above `root` that `ceilings` names, which git looks for no repository in or
   *  above: -1 for none. */
  inline int64_t git_ceiling_(const std::string & ceilings, const std::string & root) {
#ifdef _WIN32
    constexpr char separator = ';';
#else
    constexpr char separator = ':';
#endif
    int64_t deepest = -1;
    bool links = true;  // each entry's links are followed, up to an empty one
    for (size_t start = 0; start <= ceilings.size();) {
      const size_t end = std::min(ceilings.find(separator, start), ceilings.size());
      std::string folder = ceilings.substr(start, end - start);
      start = end + 1;
      if (folder.empty()) {
        links = false;
        continue;
      }
      if (!git_absolute_(folder)) {
        continue;
      }
      if (links) {
        folder = git_realpath_(folder);
        if (folder.empty()) {
          continue;
        }
      }
      while (folder.ends_with('/')) {
        folder.pop_back();
      }
      if (root.size() > folder.size() && root[folder.size()] == '/' && root.starts_with(folder)) {
        deepest = std::max(deepest, static_cast<int64_t>(folder.size()));
      }
    }
    return deepest;
  }

  /** A repository git opens: a main or linked work tree's, a submodule's, a bare one, or the one GIT_DIR names. */
  struct GitRepository {
    std::string gitDir;  // the work tree's own: its HEAD
    std::string commonDir;  // the shared refs; gitDir but in a linked work tree
    GitConfig config;  // the repository's own files alone
    std::optional<bool> bare;  // core.bare
    GitStampedFiles files;  // each file the fields above come from, stamped as it was read
    bool treeless = false;  // found from inside its own git directory, not by a work tree's .git
    bool reftable = false;

    size_t oidSize() const noexcept { return this->config.sha256 ? 32 : 20; }
    bool linked() const noexcept { return this->gitDir != this->commonDir; }

    /** The one git, started in the folder `asked` leads to (absolute, `/`-separated), opens: false where it opens none
     *  or of a format only a later git may know. */
    bool open(const std::string & asked, const GitRepositoryEnv & env) {
      const std::string root = git_real_folder_(asked);
      if (root.empty()) {
        return false;
      }
      if (env.gitDir) {
        if (env.gitDir->empty() || !this->at_(inRoot_(root, *env.gitDir), root, env)) {
          return false;
        }
      } else if (!this->discover_(root, env)) {
        return false;
      }
      const std::string noHome;
      GitConfigEntries entries{.formatOnly = true};
      GitConfigScope scope{.home = noHome, .gitDir = this->gitDir, .commonDir = this->commonDir, .entries = &entries};
      git_config_read_(this->commonDir + "/config", this->config, this->files, scope, GitConfigRole::REPOSITORY);
      if (entries.failed || !entries.opensRefs(this->config.versioned)) {
        return false;
      }
      if (this->config.worktreeConfig) {
        git_config_read_(this->gitDir + "/config.worktree", this->config, this->files, scope, GitConfigRole::WORKTREE);
      }
      this->bare = entries.bare;
      this->reftable = this->config.versioned && entries.reftable;
      return !entries.failed;
    }

   private:
    static std::string inRoot_(const std::string & root, const std::string & path) {
      return git_absolute_(path) ? path : root + "/" + path;
    }

    /** Whether `path` is a git directory, or a file naming one. */
    bool at_(
      const std::string & path, const std::string & root, const GitRepositoryEnv & env, bool * isFile = nullptr
    ) {
      this->files.clear();
      git_dirs_at_(path, this->files, this->gitDir, this->commonDir);
      if (isFile != nullptr) {
        *isFile = this->files.front().second.present;
      }
      if (env.commonDir) {
        this->commonDir = inRoot_(root, *env.commonDir);
      }
      return git_is_directory_(this->gitDir, this->commonDir);
    }

    /** The innermost repository at or above `root`, as git looks for one (git(1), GIT_CEILING_DIRECTORIES). */
    bool discover_(const std::string & root, const GitRepositoryEnv & env) {
      const int64_t ceiling = env.ceilings ? git_ceiling_(*env.ceilings, root) : -1;
#ifndef _WIN32
      struct stat start;
      if (!env.acrossFilesystem && ::stat(root.c_str(), &start) != 0) {
        return false;
      }
#endif
      for (size_t length = root.size();;) {
        const std::string folder = root.substr(0, length);
        const std::string dotGit = folder + "/.git";
        bool isFile = false;
        if (git_exists_(dotGit) && (this->at_(dotGit, root, env, &isFile) || isFile)) {
          return !isFile || git_is_directory_(this->gitDir, this->commonDir);
        }
        if (git_exists_(folder + "/HEAD") && this->at_(folder, root, env)) {
          return this->treeless = true;
        }
        const size_t slash = length == 0 ? std::string::npos : root.rfind('/', length - 1);
        if (slash == std::string::npos || static_cast<int64_t>(slash) <= ceiling) {
          return false;
        }
        length = slash;
#ifndef _WIN32
        struct stat st;
        if (
          !env.acrossFilesystem &&
          (::stat(length == 0 ? "/" : root.substr(0, length).c_str(), &st) != 0 || st.st_dev != start.st_dev)
        ) {
          return false;
        }
#endif
      }
    }
  };

  /** Whether git takes `name` for a ref's name, one of a single part too (git-check-ref-format(1)). */
  inline bool git_ref_name_valid_(std::string_view name) noexcept {
    static constexpr std::array<bool, 256> refused = [] {
      std::array<bool, 256> table{};
      for (size_t byte = 0; byte <= ' '; ++byte) {
        table[byte] = true;
      }
      for (const char byte : {'\x7f', '~', '^', ':', '?', '*', '[', '\\'}) {
        table[static_cast<uint8_t>(byte)] = true;
      }
      return table;
    }();
    char last = '/';
    for (size_t i = 0; i < name.size(); ++i) {
      const char byte = name[i];
      if (
        refused[static_cast<uint8_t>(byte)] || (byte == '.' && (last == '.' || last == '/')) ||
        (byte == '{' && last == '@') || (byte == '/' && (last == '/' || name.substr(0, i).ends_with(".lock")))
      ) {
        return false;
      }
      last = byte;
    }
    return last != '/' && last != '.' && name != "@" && !name.ends_with(".lock");
  }

  /** Whether each work tree holds the ref `name`, below refs/, of its own (gitglossary(7), per-worktree ref). */
  inline bool git_ref_per_worktree_(std::string_view name) noexcept {
    return name.starts_with("refs/worktree/") || name.starts_with("refs/bisect/") ||
      name.starts_with("refs/rewritten/");
  }

  /** Whether `name` names a ref of the work tree asked: HEAD, another of capitals beside it, or a per-worktree one. */
  inline bool git_ref_own_(std::string_view name) noexcept {
    return git_ref_per_worktree_(name) || std::ranges::all_of(name, [](char byte) {
             return (byte >= 'A' && byte <= 'Z') || byte == '-' || byte == '_';
           });
  }

  /** The object id `text` starts with, in lower case, into `out`: false for none. */
  inline bool git_take_oid_(std::string_view text, size_t hexSize, std::string & out) {
    if (text.size() < hexSize) {
      return false;
    }
    out.assign(text.substr(0, hexSize));
    bool hex = true;
    for (char & byte : out) {
      const char lower = byte >= 'A' && byte <= 'F' ? static_cast<char>(byte + ('a' - 'A')) : byte;
      hex &= (lower >= '0' && lower <= '9') || (lower >= 'a' && lower <= 'f');
      byte = lower;
    }
    return hex;
  }

  /** What a loose ref's file holds, or of a longer one the start (`whole` false). */
  inline GitRefValue git_loose_value_(std::string_view text, bool whole, size_t hexSize) {
    GitRefValue value;
    text = text.substr(0, text.find_last_not_of(GIT_SPACE) + 1);
    if (text.starts_with("ref:")) {
      const size_t start = text.find_first_not_of(GIT_SPACE, 4);
      value.kind = whole ? GitRefValue::Kind::SYMBOLIC : GitRefValue::Kind::BROKEN;
      value.text = start == std::string_view::npos ? std::string_view() : text.substr(start);
    } else {
      const bool taken = git_take_oid_(text, hexSize, value.text) &&
        (text.size() == hexSize || GIT_SPACE.find(text[hexSize]) != std::string_view::npos);
      value.kind = taken ? GitRefValue::Kind::OID : GitRefValue::Kind::BROKEN;
    }
    return value;
  }

  /** Each entry of `folder` but those a dot leads as `each(name, isFolder)`, a link being what it leads to; false when
   * the folder is there and cannot be read. */
  template <typename Each>
  bool git_each_entry_(const std::string & folder, const Each & each) {
#ifndef _WIN32
    DIR * const dir = ::opendir(folder.c_str());
    if (dir == nullptr) {
      return errno == ENOENT || errno == ENOTDIR;
    }
    for (;;) {
      errno = 0;
      const struct dirent * const entry = ::readdir(dir);
      if (entry == nullptr) {
        break;
      }
      if (entry->d_name[0] == '.') {
        continue;
      }
      bool isFolder = entry->d_type == DT_DIR;
      if (entry->d_type != DT_DIR && entry->d_type != DT_REG) {
        struct stat st;
        if (::stat((folder + "/" + entry->d_name).c_str(), &st) != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
          continue;
        }
        isFolder = S_ISDIR(st.st_mode);
      }
      each(std::string(entry->d_name), isFolder);
    }
    const bool whole = errno == 0;
    ::closedir(dir);
    return whole;
#else
    std::vector<uint64_t> buffer;
    std::vector<PollDirEntry> entries;
    bool git = false;
    bool gitignore = false;
    bool whole = true;
    if (!poll_list_dir_(folder, true, buffer, entries, git, gitignore, &whole)) {
      return !git_exists_(folder);
    }
    for (PollDirEntry & entry : entries) {
      if (!entry.name.starts_with('.')) {
        each(std::move(entry.name), (entry.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0);
      }
    }
    return whole;
#endif
  }

  /** A ref, the symbolic ones it leads through followed. */
  struct GitResolvedRef {
    GitRefValue::Kind kind = GitRefValue::Kind::ABSENT;  // SYMBOLIC: the last it leads to does not exist
    std::string oid;
    std::string target;  // the ref a symbolic one ends at
  };

  /** The refs the work tree of `repository` sees, each read from its files as asked. Once failed(), no answer is git's.
   */
  class GitRefStore : NonCopyable {
   public:
    explicit GitRefStore(const GitRepository & repository) :
      gitDir_(repository.gitDir),
      commonDir_(repository.commonDir),
      packed_(repository.commonDir + "/packed-refs"),
      composer_(repository.config.precomposeUnicode),
      hexSize_(repository.oidSize() * 2),
      reftable_(repository.reftable),
      foldsCase_(repository.config.ignoreCase != 0) {}

    /** Whether a file could not be read, or holds what git refuses or only a later one may know. */
    bool failed() const noexcept { return this->failed_; }

    /** The refs each work tree holds apart are those of the one whose git directory is `gitDir` from here on;
     *  gives the one before. */
    std::string enter(std::string gitDir) { return std::exchange(this->gitDir_, std::move(gitDir)); }

    /** What the ref `name` (a full one: HEAD, refs/heads/main) itself holds. */
    GitRefValue read(std::string_view name) {
      GitRefValue value;
      std::string directory = git_ref_own_(name) ? this->gitDir_ : this->commonDir_;
      std::string_view bare = name;
      constexpr std::string_view other = "worktrees/";
      constexpr std::string_view main = "main-worktree/";
      if (name.starts_with(other)) {
        const size_t slash = name.find('/', other.size());
        if (slash != std::string_view::npos && git_ref_own_(name.substr(slash + 1))) {
          directory.append("/").append(name.substr(0, slash));
          bare = name.substr(slash + 1);
        }
      } else if (name.starts_with(main) && git_ref_own_(name.substr(main.size()))) {
        bare = name.substr(main.size());
      }
      if (this->reftable_ && name != "FETCH_HEAD" && name != "MERGE_HEAD") {
        GitRefStack * const stack = this->stack_(directory);
        this->failed_ = this->failed_ || stack == nullptr || !stack->read(bare, value);
        return value;
      }
      value = this->loose_(directory.append("/").append(bare));
      // packed-refs after the ref's own file: git puts a new one in place before it removes the files it packed.
      if (value.kind == GitRefValue::Kind::ABSENT && name.starts_with("refs/") && !this->reftable_) {
        const std::string_view packed = this->packed_.refresh() ? this->packed_.find(name) : std::string_view();
        if (!packed.empty()) {
          value.kind = GitRefValue::Kind::OID;
        }
        this->failed_ = this->failed_ || !this->packed_.valid() ||
          (!packed.empty() && (packed.size() != this->hexSize_ || !git_take_oid_(packed, this->hexSize_, value.text)));
      }
      return value;
    }

    /** What the ref `name` leads to. */
    GitResolvedRef resolve(std::string_view name) { return this->follow_(std::string(name), this->read(name)); }

    /** The ref `name` means to git rev-parse, a full one only itself, as a line of list() without its end; empty: none.
     *  One whose symbolic refs end nowhere stands only where no other answers, with no object id. */
    std::string find(std::string name) {
      if (name == "@") {
        name = "HEAD";
      }
      if (!git_ref_name_valid_(name)) {
        return {};
      }
      std::string oid;
      if (name.size() == this->hexSize_ && git_take_oid_(name, this->hexSize_, oid)) {
        return {};  // an object id
      }
      static constexpr std::array<std::string_view, 6> rules{
        "", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/", "refs/remotes/"
      };
      const size_t tried = name == "HEAD" || name.starts_with("refs/") ? 1 : rules.size();
      std::string dangling;
      for (size_t rule = 0; rule < tried; ++rule) {
        std::string full(rules[rule]);
        full += name;
        if (rule == rules.size() - 1) {
          full += "/HEAD";
        }
        const GitResolvedRef found = this->resolve(full);
        if (found.kind == GitRefValue::Kind::OID) {
          return line_(found.oid, full, found.target);
        }
        if (found.kind == GitRefValue::Kind::SYMBOLIC && dangling.empty()) {
          dangling = line_("", full, found.target);
        }
      }
      return dangling;
    }

    /** Each ref git for-each-ref lists for `prefix`, a literal one, in the order of their names: an `<oid> <ref>` line,
     *  a symbolic one's with the ref it ends at after another space. */
    void list(std::string_view prefix, std::string & out) {
      std::string at(prefix);
      const bool below = at.ends_with('/');
      if (below) {
        at.pop_back();
      }
      if (
        !git_ref_name_valid_(at) || !(at == "refs" || at.starts_with("refs/")) || !this->composer_.compose(at) ||
        !this->asSpelled_(at)
      ) {
        return;
      }
      if (!below && at != "refs") {
        this->append_(at, this->resolve(at), out);
      }
      at += '/';
      std::vector<Own> own;
      std::unique_ptr<GitRefStack> stack;
      if (this->reftable_) {
        // Its own stack: one that walks cannot follow a symbolic ref meanwhile.
        stack = std::make_unique<GitRefStack>();
        if (!stack->open(this->commonDir_ + "/reftable", this->hexSize_ / 2)) {
          this->failed_ = true;
          return;
        }
        GitRefStack * const ownStack = this->linked_() ? this->stack_(this->gitDir_) : nullptr;
        if (ownStack != nullptr) {
          this->failed_ = this->failed_ || !ownStack->each(at, [&](std::string_view name, const GitRefValue & value) {
            if (git_ref_per_worktree_(name)) {
              own.emplace_back(std::string(name), value);
            }
          });
        }
      } else {
        this->walk_(at, own);
        std::ranges::sort(own, {}, &Own::first);
      }
      std::vector<std::pair<std::string_view, GitResolvedRef>> resolved;
      resolved.reserve(own.size());
      for (auto & [name, value] : own) {
        resolved.emplace_back(name, this->follow_(name, std::move(value)));
      }
      auto next = resolved.begin();
      const auto before = [&](std::string_view name) {  // whether name is one of them
        while (next != resolved.end() && next->first < name) {
          this->append_(next->first, next->second, out);
          ++next;
        }
        return next != resolved.end() && next->first == name;
      };
      if (this->reftable_) {
        this->failed_ = !stack->each(
                          at,
                          [&](std::string_view name, GitRefValue & value) {
                            if (!(this->linked_() && git_ref_per_worktree_(name))) {
                              before(name);
                              this->append_(name, this->follow_(std::string(name), std::move(value)), out);
                            }
                          }
                        ) ||
          this->failed_;
      } else {
        // After the loose ones, as in read(): a ref git packs meanwhile is in one of the two.
        this->failed_ = !this->packed_.refresh() || this->failed_;
        GitResolvedRef packed{.kind = GitRefValue::Kind::OID};
        this->packed_.each(at, [&](std::string_view name, std::string_view oid) {
          if (oid.size() != this->hexSize_ || !git_take_oid_(oid, this->hexSize_, packed.oid)) {
            this->failed_ = true;
          } else if (!before(name)) {
            this->append_(name, packed, out);
          }
        });
        this->failed_ = !this->packed_.valid() || this->failed_;
      }
      for (; next != resolved.end(); ++next) {
        this->append_(next->first, next->second, out);
      }
    }

    /** How many names are to be asked, for the packed refs to be read accordingly. */
    void expect(size_t names) noexcept { this->packed_.expect(names); }

   private:
    using Own = std::pair<std::string, GitRefValue>;
    static constexpr int MAX_SYMBOLIC = 5;  // refs git reads along a chain of symbolic ones

    bool linked_() const noexcept { return this->gitDir_ != this->commonDir_; }

    static std::string line_(std::string_view oid, std::string_view name, std::string_view target) {
      std::string line;
      line.reserve(oid.size() + name.size() + target.size() + 2);
      line.append(oid).append(" ").append(name);
      if (!target.empty()) {
        line.append(" ").append(target);
      }
      return line;
    }

    /** A listed ref's line, none for one git warns about and leaves out. */
    void append_(std::string_view name, const GitResolvedRef & ref, std::string & out) const {
      if (
        ref.kind != GitRefValue::Kind::OID || ref.oid.find_first_not_of('0') == std::string::npos ||
        !git_ref_name_valid_(name)
      ) {
        return;
      }
      out.append(ref.oid).append(" ").append(name);
      if (!ref.target.empty()) {
        out.append(" ").append(ref.target);
      }
      out += '\n';
    }

    GitResolvedRef follow_(std::string name, GitRefValue value) {
      GitResolvedRef ref;
      for (int read = 1;; ++read) {
        ref.kind = value.kind;
        if (value.kind == GitRefValue::Kind::OID) {
          ref.oid = std::move(value.text);
        }
        if (value.kind != GitRefValue::Kind::SYMBOLIC) {
          break;
        }
        if (read == MAX_SYMBOLIC || !git_ref_name_valid_(value.text)) {
          ref.kind = GitRefValue::Kind::BROKEN;
          return ref;
        }
        name = std::move(value.text);
        value = this->read(name);
        ref.target = name;
      }
      if (ref.kind == GitRefValue::Kind::ABSENT && !ref.target.empty()) {
        ref.kind = GitRefValue::Kind::SYMBOLIC;
      }
      return ref;
    }

    GitRefStack * stack_(const std::string & directory) {
      for (const auto & [known, stack] : this->stacks_) {
        if (known == directory) {
          return stack.get();
        }
      }
      auto stack = std::make_unique<GitRefStack>();
      if (!stack->open(directory + "/reftable", this->hexSize_ / 2)) {
        this->failed_ = true;
        return nullptr;
      }
      return this->stacks_.emplace_back(directory, std::move(stack)).second.get();
    }

    /** A loose ref's file: ABSENT for none or a folder. */
    GitRefValue loose_(const std::string & path) {
#ifndef _WIN32
      int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);  // a FIFO never blocks
      if (fd < 0 && (errno == ELOOP || errno == EMLINK)) {
        char to[PATH_MAX];
        const ssize_t size = ::readlink(path.c_str(), to, sizeof(to));
        const std::string_view target(to, size < 0 ? 0 : static_cast<size_t>(size));
        if (target.starts_with("refs/") && git_ref_name_valid_(target)) {
          return {.kind = GitRefValue::Kind::SYMBOLIC, .text = std::string(target)};
        }
        fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
      }
      if (fd < 0) {
        this->failed_ =
          this->failed_ || (errno != ENOENT && errno != ENOTDIR && errno != ELOOP && errno != ENAMETOOLONG);
        return {};
      }
      char text[4096];
      ssize_t size = 0;
      do {
        size = ::read(fd, text, sizeof(text));
      } while (size < 0 && errno == EINTR);
      const int error = errno;
      ::close(fd);
      if (size < 0) {
        this->failed_ = this->failed_ || error != EISDIR;
        return {};
      }
      const auto length = static_cast<size_t>(size);
      return git_loose_value_({text, length}, length < sizeof(text), this->hexSize_);
#else
      std::string text;
      GitFileStamp stamp;
      if (git_read_file_(path, text, true, &stamp)) {
        return git_loose_value_(text, true, this->hexSize_);
      }
      const GitEntryKind kind = stamp.present ? GitEntryKind::UNREADABLE : git_entry_kind_(path);
      this->failed_ = this->failed_ || (kind != GitEntryKind::GONE && kind != GitEntryKind::FOLDER);
      return {};
#endif
    }

    /** Every loose ref below `directory` (`refs/heads/`) into `out`; one gone since its folder was listed is left to
     *  packed-refs. */
    void walk_(const std::string & directory, std::vector<Own> & out) {
      std::string path = git_ref_per_worktree_(directory) ? this->gitDir_ : this->commonDir_;
      path.append("/").append(directory);
      path.pop_back();
      const bool top = this->linked_() && directory == "refs/";
      std::vector<std::string> folders;
      const bool listed = git_each_entry_(path, [&](const std::string & entry, bool isFolder) {
        if (entry.ends_with(".lock")) {
          return;
        }
        std::string name = entry;
        if (!this->composer_.compose(name)) {
          this->failed_ = true;
        }
        name.insert(0, directory);
        if (isFolder) {
          name += '/';
          if (!(top && git_ref_per_worktree_(name))) {
            folders.push_back(std::move(name));
          }
          return;
        }
        GitRefValue value = this->loose_(path + "/" + entry);
        if (value.kind != GitRefValue::Kind::ABSENT) {
          out.emplace_back(std::move(name), std::move(value));
        }
      });
      if (top) {
        folders.insert(folders.end(), {"refs/worktree/", "refs/bisect/", "refs/rewritten/"});
      }
      this->failed_ = this->failed_ || !listed;
      for (const std::string & folder : folders) {
        this->walk_(folder, out);
      }
    }

    /** Whether no part of `name` is on disk in other letters alone: the disk may match it, git's listing never does. */
    bool asSpelled_(const std::string & name) {
      if (this->reftable_ || !this->foldsCase_) {
        return true;
      }
      for (const std::string_view usual : {"refs", "refs/heads", "refs/tags", "refs/remotes"}) {
        if (name == usual) {
          return true;
        }
      }
      const std::string path = (git_ref_per_worktree_(name + "/") ? this->gitDir_ : this->commonDir_) + "/";
      for (size_t slash = name.find('/'); slash != std::string::npos;) {
        const size_t end = std::min(name.find('/', slash + 1), name.size());
        if (!git_exists_(path + name.substr(0, end))) {
          return true;
        }
        bool found = false;
        git_each_entry_(path + name.substr(0, slash), [&](std::string entry, bool) {
          this->composer_.compose(entry);
          found = found || name.compare(slash + 1, end - slash - 1, entry) == 0;
        });
        if (!found) {
          return false;
        }
        slash = end == name.size() ? std::string::npos : end;
      }
      return true;
    }

    std::string gitDir_;
    std::string commonDir_;
    GitPackedRefs packed_;
    std::vector<std::pair<std::string, std::unique_ptr<GitRefStack>>> stacks_;  // by git directory
    GitNameComposer composer_;
    size_t hexSize_;
    bool reftable_;
    bool foldsCase_;  // core.ignoreCase is not false
    bool failed_ = false;
  };

  /** GitRefStore::find of each of `names`, a line each, for the repository `root` (absolute, `/`-separated) is in; none
   *  where only git can tell. */
  inline std::optional<std::string> git_refs_run(
    const std::string & root, const GitRepositoryEnv & env, const std::vector<std::string> & names
  ) {
    GitRepository repository;
    if (!repository.open(root, env)) {
      return std::nullopt;
    }
    GitRefStore store(repository);
    store.expect(names.size());
    std::string out;
    for (const std::string & name : names) {
      out += store.find(name);
      out += '\n';
    }
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

  /** GitRefStore::list for the repository `root` is in, as git_refs_run. */
  inline std::optional<std::string> git_ref_list_run(
    const std::string & root, const GitRepositoryEnv & env, const std::string & prefix
  ) {
    GitRepository repository;
    if (!repository.open(root, env)) {
      return std::nullopt;
    }
    GitRefStore store(repository);
    std::string out;
    store.list(prefix, out);
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

}  // namespace fast_fs_hash

#endif
