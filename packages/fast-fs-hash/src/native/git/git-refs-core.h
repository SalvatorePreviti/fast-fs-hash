/**
 * git-refs-core.h — a repository's refs read as git reads them (GitRefStore): loose and packed, or a reftable's;
 * nothing is kept between calls.
 */

#ifndef _FAST_FS_HASH_GIT_REFS_CORE_H
#define _FAST_FS_HASH_GIT_REFS_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-core.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "git/git-packed-refs-core.h"
#include "git/git-reflog-core.h"
#include "git/git-reftable-core.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  inline constexpr std::string_view GIT_SPACE = " \t\n\r";  // what git's isspace takes

  /** Whether git leaves `name`, none it takes, out of a list; else it fails (refname_is_safe). */
  inline bool git_ref_name_safe_(std::string_view name) noexcept {
    if (!name.starts_with("refs/")) {
      return !name.empty() && std::ranges::all_of(name, [](char byte) {
        return (byte >= 'A' && byte <= 'Z') || byte == '_';
      });
    }
    for (size_t start = name.find('/') + 1; start <= name.size();) {
      const size_t end = std::min(name.find('/', start), name.size());
      const std::string_view part = name.substr(start, end - start);
      if (part.empty() || part == "." || part == "..") {
        return false;
      }
      start = end + 1;
    }
    return name.find('\0') == std::string_view::npos;
  }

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

  /** Each entry of `folder` as `each(name, isFolder)`, a link being what it leads to; false when the folder is there
   * and cannot be read. */
  template <typename Each>
  bool git_each_entry_(const std::string & folder, const Each & each) {
#ifndef _WIN32
    DIR * const dir = ::opendir(folder.c_str());
    if (dir == nullptr) {
      return errno == ENOENT || errno == ENOTDIR || errno == ELOOP || errno == ENAMETOOLONG;
    }
    for (;;) {
      errno = 0;
      const struct dirent * const entry = ::readdir(dir);
      if (entry == nullptr) {
        break;
      }
      if (std::strcmp(entry->d_name, ".") == 0 || std::strcmp(entry->d_name, "..") == 0) {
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
      each(std::move(entry.name), (entry.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0);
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

  /** The refs the work tree of `settings`' repository sees, each read from its files as asked. Once failed(), no answer
   * until renew() is git's.
   */
  class GitRefStore : NonCopyable {
   public:
    explicit GitRefStore(const GitSettings & settings) :
      place_(settings.place),
      gitDir_(settings.place->gitDir),
      commonDir_(settings.place->commonDir),
      packed_(settings.place->commonDir + "/packed-refs", settings.oidSize() * 2),
      composer_(settings.config.precomposeUnicode),
      hexSize_(settings.oidSize() * 2),
      reftable_(settings.config.version != -1 && settings.entries.reftable),
      foldsCase_(settings.config.ignoreCase != 0) {}

    /** Whether a file could not be read since renew(), or holds what git refuses or only a later one may know. */
    bool failed() const noexcept { return this->failed_; }

    /** What is asked from here on answers for itself. */
    void renew() noexcept { this->failed_ = false; }

    /** The refs each work tree holds apart are those of the one whose git directory is `gitDir` from here on;
     *  gives the one before. */
    std::string enter(std::string gitDir) { return std::exchange(this->gitDir_, std::move(gitDir)); }

    /** What the ref `name` (a full one: HEAD, refs/heads/main) itself holds. */
    GitRefValue read(std::string_view name) {
      GitRefValue value;
      std::string_view bare = name;
      std::string directory = this->homeOf_(bare);
      if (this->reftable_ && name != "FETCH_HEAD" && name != "MERGE_HEAD") {
        GitRefStack * const stack = this->stack_(directory);
        this->failed_ = this->failed_ || stack == nullptr || !stack->read(bare, value);
        return value;
      }
      bool elsewhere = false;
      const bool known = bare == "HEAD" && !this->place_->head.empty() && directory == this->place_->gitDir;
      value = known ? git_loose_value_(this->place_->head, true, this->hexSize_)
                    : this->loose_(directory.append("/").append(bare), elsewhere);
      // packed-refs after the ref's own file: git puts a new one in place before it removes the files it packed.
      const bool packed = elsewhere && name.starts_with("refs/") && !this->reftable_;
      return packed ? this->readPacked_(name) : value;
    }

    /** What the ref `name` leads to. */
    GitResolvedRef resolve(std::string_view name) { return this->follow_(std::string(name), this->read(name)); }

    /** The ref `name` means to git rev-parse, as a line of list() without its end; empty: none. One whose symbolic refs
     * end nowhere stands only where no other answers, with no object id. */
    std::string find(const std::string & name) {
      std::string oid;
      if (name.size() == this->hexSize_ && git_take_oid_(name, this->hexSize_, oid)) {
        return {};  // an object id
      }
      std::string line;
      this->eachMeaning_(name, [&](const std::string & full, const GitResolvedRef & found) {
        const bool named = found.kind == GitRefValue::Kind::OID;
        if (named || (found.kind == GitRefValue::Kind::SYMBOLIC && line.empty())) {
          line = line_(found.oid, full, found.target);
        }
        return !named;
      });
      return line;
    }

    /** The ref `name` means, as find(), that git takes where no other may be meant: what a symbolic one ends at. Empty:
     *  none, or several, of which `first` takes the first. */
    std::string findSole(const std::string & name, bool first) {
      std::string sole;
      size_t count = 0;
      this->eachMeaning_(name, [&](const std::string & full, const GitResolvedRef & found) {
        if (found.kind == GitRefValue::Kind::OID && ++count == 1) {
          sole = found.target.empty() ? full : found.target;
        }
        return count == 0 || (count == 1 && !first);
      });
      return count == 1 ? sole : std::string();
    }

    /** The ref whose log git reads for `name`, as find(), into `logged`: the first one meant that has a log, its own
     *  or that of the ref it leads to; its id into `oid`. Empty: none. False where only git can tell. */
    bool findLogged(const std::string & name, std::string & logged, std::string & oid) {
      bool told = true;
      this->eachMeaning_(name, [&](const std::string & full, const GitResolvedRef & found) {
        if (found.kind == GitRefValue::Kind::OID) {
          oid = found.oid;
          for (const std::string * const one : {&full, &found.target}) {
            if (told && logged.empty() && !one->empty()) {
              told = this->hasLog_(*one, logged);
            }
          }
        }
        return told && logged.empty();
      });
      return told;
    }

    /** Each entry of the log of the ref `name`, the last first, until `each(entry)` is false; none without a log. */
    template <typename Each>
    GitLogRead eachLogged(std::string_view name, const Each & each) {
      std::string_view bare = name;
      const std::string directory = this->homeOf_(bare);
      const size_t oidSize = this->hexSize_ / 2;
      if (!this->reftable_) {
        const std::string path = std::string(directory).append("/logs/").append(bare);
        return git_each_logged_(path, oidSize, each);
      }
      GitRefStack * const stack = this->stack_(directory);
      const auto change = [&](const GitLogEntry & entry) {
        static constexpr uint8_t NONE[GIT_OID_MAX]{};
        const bool mark = std::memcmp(entry.from, NONE, oidSize) == 0 && std::memcmp(entry.to, NONE, oidSize) == 0;
        return mark || each(entry);
      };
      return stack != nullptr && stack->eachLogged(bare, change) ? GitLogRead::READ : GitLogRead::UNTOLD;
    }

    /** The ref git finds by the name it shortens the full one `name` to, as find(): itself where it is there, else
     * maybe another of that short name. */
    std::string findShortened(const std::string & name) {
      if (!git_ref_name_valid_(name)) {
        return {};
      }
      if (const GitResolvedRef own = this->resolve(name); own.kind == GitRefValue::Kind::OID) {
        return line_(own.oid, name, own.target);
      }
      return this->find(this->shortened(name));
    }

    /** The short name git gives the ref `name`: one no other ref that is there goes by before it. */
    std::string shortened(const std::string & name) {
      for (size_t i = this->rules_.size() - 1; i != 0; --i) {
        const Rule & rule = this->rules_[i];
        std::string_view rest = name;
        if (!rest.starts_with(rule.before)) {
          continue;
        }
        rest.remove_prefix(rule.before.size());
        if (!rest.ends_with(rule.after)) {
          continue;
        }
        rest.remove_suffix(rule.after.size());
        const auto taken = [&](const Rule & other) {
          return this->resolve(std::string(other.before).append(rest)).kind == GitRefValue::Kind::OID;
        };
        if (!rest.empty() && std::none_of(this->rules_.begin(), this->rules_.begin() + i, taken)) {
          return std::string(rest);
        }
      }
      return name;
    }

    /** Each ref git for-each-ref lists for `prefix`, a literal one, in the order of their names: an `<oid> <ref>` line,
     *  a symbolic one's with the ref it ends at after another space. */
    void list(std::string_view prefix, std::string & out) {
      std::string at(prefix);
      const bool below = at.ends_with('/');
      if (below) {
        at.pop_back();
      }
      if (!git_ref_name_valid_(at) || !(at == "refs" || at.starts_with("refs/")) || !this->composer_.compose(at)) {
        return;
      }
      const bool loose = this->asSpelled_(at);
      if (!below && at != "refs") {
        // git lists by what its folders hold: a link is the file it leads to, whatever read() takes its text for.
        const std::string & directory = git_ref_own_(at) ? this->gitDir_ : this->commonDir_;
        const bool held = this->reftable_ || (loose && git_stamp_(directory + "/" + at, false).present);
        this->append_(at, this->follow_(at, held ? this->read(at) : this->readPacked_(at)), out);
      }
      at += '/';
      const std::string_view all = std::string_view(at).substr(0, at.size() - (below ? 0 : 1));
      const auto take = [&](std::string_view name, const GitResolvedRef & ref, bool valid) {
        if (valid) {
          this->append_(name, ref, out);
        }
      };
      this->each_(at, all, loose, take, nullptr);
    }

    /** What the refs below `at` (GIT_REPLACE_REF_BASE; empty: every ref) have git read in other objects' place into
     *  `out`; false where git fails on them, as on a base not ending in `/`. `none`: each_'s, for that `at`. */
    bool replacements(std::string at, GitReplacements & out, GitFileStamp & none) {
      at = at.empty() ? "refs/" : std::move(at);
      if (!at.ends_with('/')) {
        return false;
      }
      at.pop_back();
      if (!git_ref_name_valid_(at) || !(at == "refs" || at.starts_with("refs/")) || !this->composer_.compose(at)) {
        return true;
      }
      const size_t oidSize = this->hexSize_ / 2;
      const bool loose = this->asSpelled_(at);
      at += '/';
      const auto take = [&](std::string_view name, const GitResolvedRef & ref, bool valid) {
        uint8_t of[GIT_OID_MAX];
        uint8_t by[GIT_OID_MAX];
        const std::string_view last = name.substr(name.rfind('/') + 1, this->hexSize_);  // git reads no further
        if (ref.kind != GitRefValue::Kind::ABSENT && git_parse_oid_(last, oidSize, of)) {
          const bool named = valid && ref.kind == GitRefValue::Kind::OID;
          out.add(of, named && git_parse_oid_(ref.oid, oidSize, by) ? by : nullptr, oidSize);
        }
      };
      this->each_(at, at, loose, take, &none);
      return !this->failed_;
    }

    /** How many names are to be asked, for the packed refs to be read accordingly. */
    void expect(size_t names) noexcept { this->packed_.expect(names); }

   private:
    using Own = std::pair<std::string, GitRefValue>;

    /** Calls `take` with each ref below the folder `at`, in the order of their names, and whether git lists its name.
     *  `all`: what git searches packed-refs for, `at` or that without its slash. `loose`: asSpelled_(at). `none`: the
     *  stamp of a packed-refs known to hold none of them, which is not read then; set to that of one so found. */
    template <typename Take>
    void each_(const std::string & at, std::string_view all, bool loose, const Take & take, GitFileStamp * none) {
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
      } else if (loose) {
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
          take(next->first, next->second, git_ref_name_valid_(next->first));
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
                              const bool valid = git_ref_name_valid_(name);
                              take(name, this->follow_(std::string(name), std::move(value)), valid);
                            }
                          }
                        ) ||
          this->failed_;
      } else if (
        // After the loose ones, as in read(): a ref git packs meanwhile is in one of the two.
        const GitFileStamp stamp = git_stamp_(this->commonDir_ + "/packed-refs", false);
        none == nullptr || stamp != *none || stamp.ctime != none->ctime  // one written in place may keep the rest
      ) {
        bool some = false;
        this->failed_ = !this->packed_.refresh(stamp) || this->failed_;
        GitResolvedRef packed{.kind = GitRefValue::Kind::OID};
        const bool read = this->packed_.each(all, [&](std::string_view name, std::string_view oid) {
          const bool valid = git_ref_name_valid_(name);
          if (!valid && !git_ref_name_safe_(name)) {
            return false;
          }
          if (name.starts_with(at)) {
            some = true;
            if (!before(name)) {
              this->failed_ = !git_take_oid_(oid, this->hexSize_, packed.oid) || this->failed_;
              take(name, packed, valid);
            }
          }
          return true;
        });
        this->failed_ = !read || this->failed_;
        if (none != nullptr && !some && !this->failed_) {
          *none = stamp;
        }
      }
      for (; next != resolved.end(); ++next) {
        take(next->first, next->second, git_ref_name_valid_(next->first));
      }
    }

    /** What git puts before and after a name to find its ref. */
    struct Rule {
      std::string_view before;
      std::string_view after;
      bool nests = false;  // there may be refs below `before` + FULL, so one for a full name: nest_()'s answer
    };
    static constexpr std::string_view FULL = "refs/";
    static constexpr int MAX_SYMBOLIC = 5;  // refs git reads along a chain of symbolic ones

    bool linked_() const noexcept { return this->gitDir_ != this->commonDir_; }

    /** The git directory that holds the ref `name` and its log, `name` made the one it has there. */
    FSH_FORCE_INLINE std::string homeOf_(std::string_view & name) const {
      constexpr std::string_view other = "worktrees/";
      constexpr std::string_view main = "main-worktree/";
      std::string directory = git_ref_own_(name) ? this->gitDir_ : this->commonDir_;
      if (name.starts_with(other)) {
        const size_t slash = name.find('/', other.size());
        if (slash != std::string_view::npos && git_ref_own_(name.substr(slash + 1))) {
          directory.append("/").append(name.substr(0, slash));
          name.remove_prefix(slash + 1);
        }
      } else if (name.starts_with(main) && git_ref_own_(name.substr(main.size()))) {
        name.remove_prefix(main.size());
      }
      return directory;
    }

    /** Each ref `asked`, `@` for HEAD, may mean as `each(full, resolved)`, until it is false, those sure to be absent
     * left out. */
    template <typename Each>
    void eachMeaning_(const std::string & asked, const Each & each) {
      const std::string name = asked == "@" ? "HEAD" : asked;
      if (!git_ref_name_valid_(name) || !each(name, this->resolve(name))) {
        return;
      }
      const bool nested = name.starts_with(FULL);
      if (nested && !this->nested_) {
        this->nest_();
      }
      for (size_t i = 1; i < this->rules_.size(); ++i) {
        const Rule & rule = this->rules_[i];
        if (nested && !rule.nests) {
          continue;
        }
        const std::string full = std::string(rule.before).append(name).append(rule.after);
        if (!each(full, this->resolve(full))) {
          return;
        }
      }
    }

    /** Asks, once for all the call's names, which rules nest: few repositories have a ref named `refs/heads/refs/...`.
     *  The first one made there by another process later on is none to this call. None is a work tree's own, so all are
     *  in the common directory. */
    void nest_() {
      this->nested_ = true;
      const auto ask = [this](const auto & holds) {
        for (size_t i = 1; i < this->rules_.size(); ++i) {
          Rule & rule = this->rules_[i];
          const Rule & last = this->rules_[i - 1];
          rule.nests =
            rule.before == last.before ? last.nests : rule.nests || holds(std::string(rule.before).append(FULL));
        }
      };
      if (this->reftable_) {
        GitRefStack * const stack = this->stack_(this->commonDir_);
        ask([&](const std::string & prefix) {
          return stack == nullptr || stack->mayHold(prefix);
        });
        return;
      }
      ask([&](const std::string & prefix) {
        return git_entry_kind_(std::string(this->commonDir_).append("/").append(prefix, 0, prefix.size() - 1)) !=
          GitEntryKind::GONE;
      });
      const bool read = this->packed_.refresh();  // after the folders, as in read()
      ask([&](const std::string & prefix) {
        return !read || this->packed_.mayHold(prefix);
      });
    }

    /** `name` into `logged` where that ref has a log, with no entry too: a file of its own, no link to one. False where
     *  only git can tell. */
    bool hasLog_(const std::string & name, std::string & logged) {
      std::string_view bare = name;
      const std::string directory = this->homeOf_(bare);
      if (!this->reftable_) {
        if (git_stamp_(std::string(directory).append("/logs/").append(bare), true).present) {
          logged = name;
        }
        return true;
      }
      GitRefStack * const stack = this->stack_(directory);
      return stack != nullptr && stack->eachLogged(bare, [&](const GitLogEntry &) {
        logged = name;
        return false;
      });
    }

    static std::string line_(std::string_view oid, std::string_view name, std::string_view target) {
      std::string line;
      line.reserve(oid.size() + name.size() + target.size() + 2);
      line.append(oid).append(" ").append(name);
      if (!target.empty()) {
        line.append(" ").append(target);
      }
      return line;
    }

    /** A listed ref's line. */
    void append_(std::string_view name, const GitResolvedRef & ref, std::string & out) const {
      if (ref.kind != GitRefValue::Kind::OID || ref.oid.find_first_not_of('0') == std::string::npos) {
        return;
      }
      out.append(ref.oid).append(" ").append(name);
      if (!ref.target.empty()) {
        out.append(" ").append(ref.target);
      }
      out += '\n';
    }

    GitRefValue readPacked_(std::string_view name) {
      GitRefValue value;
      const std::string_view oid = this->packed_.refresh() ? this->packed_.find(name) : std::string_view();
      const bool taken = !oid.empty() && git_take_oid_(oid, this->hexSize_, value.text);
      value.kind = taken ? GitRefValue::Kind::OID : GitRefValue::Kind::ABSENT;
      this->failed_ = this->failed_ || !this->packed_.valid() || taken == oid.empty();
      return value;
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

    /** A loose ref's file: ABSENT for none or a folder; `elsewhere`: git looks for it in packed-refs, as it does not
     *  where a file stands for one of its folders, or a link leads nowhere. */
    GitRefValue loose_(const std::string & path, bool & elsewhere) {
#ifndef _WIN32
      int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);  // a FIFO never blocks
      const bool link = fd < 0 && (errno == ELOOP || errno == EMLINK);
      if (link) {
        char to[PATH_MAX];
        const ssize_t size = ::readlink(path.c_str(), to, sizeof(to));
        const std::string_view target(to, size < 0 ? 0 : static_cast<size_t>(size));
        if (target.starts_with("refs/") && git_ref_name_valid_(target)) {
          return {.kind = GitRefValue::Kind::SYMBOLIC, .text = std::string(target)};
        }
        fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
      }
      if (fd < 0) {
        elsewhere = !link && errno == ENOENT;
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
        elsewhere = !link && error == EISDIR;
        this->failed_ = this->failed_ || error != EISDIR;
        return {};
      }
      const auto length = static_cast<size_t>(size);
      return git_loose_value_({text, length}, length < sizeof(text), this->hexSize_);
#else
      std::string text;
      if (git_read_file_(path, text, true)) {
        return git_loose_value_(text, true, this->hexSize_);
      }
      const GitEntryKind kind = git_entry_kind_(path);  // now: git may have packed it since it was listed
      this->failed_ = this->failed_ || (kind != GitEntryKind::GONE && kind != GitEntryKind::FOLDER);
      GitEntryKind above = kind;
      for (std::string at = path; above == GitEntryKind::GONE && at.find('/') != std::string::npos;) {
        at.resize(at.rfind('/'));
        above = git_entry_kind_(at);
      }
      elsewhere = above != GitEntryKind::FILE;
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
        if (entry.starts_with('.') || entry.ends_with(".lock")) {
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
        bool elsewhere = false;
        GitRefValue value = this->loose_(path + "/" + entry, elsewhere);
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

    /** Whether a loose ref found at or below `name` bears it: false where the disk matches a part of it in other
     *  letters, which git's listing never does. */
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
        const bool listed = git_each_entry_(path + name.substr(0, slash), [&](std::string entry, bool) {
          this->composer_.compose(entry);
          found = found || name.compare(slash + 1, end - slash - 1, entry) == 0;
        });
        this->failed_ = this->failed_ || !listed;
        if (!found) {
          return false;
        }
        slash = end == name.size() ? std::string::npos : end;
      }
      return true;
    }

    std::shared_ptr<const GitPlace> place_;
    std::string gitDir_;
    std::string commonDir_;
    GitPackedRefs packed_;
    std::vector<std::pair<std::string, std::unique_ptr<GitRefStack>>> stacks_;  // by git directory
    GitNameComposer composer_;
    size_t hexSize_;
    bool reftable_;
    bool foldsCase_;  // core.ignoreCase is not false
    bool failed_ = false;
    bool nested_ = false;  // nest_() has answered
    std::array<Rule, 6> rules_{
      // in the order git tries them
      {{""}, {"refs/"}, {"refs/tags/"}, {"refs/heads/"}, {"refs/remotes/"}, {"refs/remotes/", "/HEAD"}}
    };
  };

  /** GitRefStore::find of each of `names`, a line each; none where only git can tell. */
  inline std::optional<std::string> git_refs_run(GitRepository & repository, const std::vector<std::string> & names) {
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    if (settings == nullptr || !repository.takes(*settings, GIT_REV_PARSE)) {
      return std::nullopt;
    }
    GitRefStore store(*settings);
    store.expect(names.size());
    std::string out;
    for (const std::string & name : names) {
      out += store.find(name);
      out += '\n';
    }
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

  /** GitRefStore::list, as git_refs_run. */
  inline std::optional<std::string> git_ref_list_run(GitRepository & repository, const std::string & prefix) {
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    if (settings == nullptr || !repository.takes(*settings, GIT_FOR_EACH_REF)) {
      return std::nullopt;
    }
    GitRefStore store(*settings);
    std::string out;
    store.list(prefix, out);
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

}  // namespace fast_fs_hash

#endif
