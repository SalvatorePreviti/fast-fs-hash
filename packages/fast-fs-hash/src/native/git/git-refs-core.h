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
#include "git/git-ref-rules-core.h"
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

#ifdef __APPLE__
#  include <fcntl.h>
#  include <sys/attr.h>
#  include <sys/stat.h>
#  include <sys/vnode.h>
#  include <unistd.h>
#  include <cerrno>
#endif

namespace fast_fs_hash {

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

  /** Each entry of `folder` as `each(name, isFolder, link)`, a link being what it leads to (`link`: it may be one);
   * false when the folder is there and cannot be read. */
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
      bool link = entry->d_type == DT_LNK;
      if (entry->d_type != DT_DIR && entry->d_type != DT_REG) {
        const std::string path = folder + "/" + entry->d_name;
        struct stat st;
        bool found = true;
        if (entry->d_type == DT_UNKNOWN) {  // a file system that does not tell: what a link alone needs stat for
          found = ::lstat(path.c_str(), &st) == 0;
          link = found && S_ISLNK(st.st_mode);
        }
        if (found && (entry->d_type != DT_UNKNOWN || link)) {
          found = ::stat(path.c_str(), &st) == 0;
        }
        if (!found || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
          continue;
        }
        isFolder = S_ISDIR(st.st_mode);
      }
      each(std::string(entry->d_name), isFolder, link);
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
      each(
        std::move(entry.name),
        (entry.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0,
        (entry.attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
      );
    }
    return whole;
#endif
  }

  /** As git_each_entry_, but for folders the volume says hold nothing, which none need open. */
  template <typename Each>
  bool git_each_filled_(const std::string & folder, const Each & each) {
#ifdef __APPLE__
    const int fd = ::open(folder.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (fd < 0) {
      return errno == ENOENT || errno == ENOTDIR || errno == ELOOP || errno == ENAMETOOLONG;
    }
    static constexpr attrgroup_t COUNTED = ATTR_DIR_ENTRYCOUNT | ATTR_DIR_MOUNTSTATUS;
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE;
    asked.dirattr = COUNTED;  // of a folder alone: nothing is asked of a file but its name and kind
    struct __attribute__((packed)) Told {
      uint32_t length;
      attribute_set_t returned;
      attrreference_t name;
      fsobj_type_t type;
      uint32_t entries;  // a folder's, with `mount`, where the volume tells both
      uint32_t mount;
    };
    alignas(8) char buffer[16384];
    int count = ::getattrlistbulk(fd, &asked, buffer, sizeof(buffer), 0);
    if (count >= 0) {
      for (; count > 0; count = ::getattrlistbulk(fd, &asked, buffer, sizeof(buffer), 0)) {
        const char * at = buffer;
        for (int i = 0; i < count; ++i) {
          Told told{};
          std::memcpy(&told.length, at, sizeof(told.length));
          std::memcpy(&told, at, std::min<size_t>(told.length, sizeof(told)));
          const std::string name(at + offsetof(Told, name) + told.name.attr_dataoffset);
          at += told.length;
          bool isFolder = told.type == VDIR;
          if (!isFolder && told.type != VREG) {
            struct stat st;
            if (::stat((folder + "/" + name).c_str(), &st) != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
              continue;
            }
            isFolder = S_ISDIR(st.st_mode);
          } else if (
            // One mounted on is another volume's, whose names the count is not of
            isFolder && (told.returned.dirattr & COUNTED) == COUNTED && told.entries == 0 && told.mount == 0
          ) {
            continue;
          }
          each(name, isFolder, told.type == VLNK);
        }
      }
      ::close(fd);
      return count == 0;
    }
    ::close(fd);  // a volume that lists no attributes
#endif
    return git_each_entry_(folder, each);
  }

  /** The refs the work tree of `settings`' repository sees, each read from its files as asked. Once failed(), no answer
   * until renew() is git's.
   */
  class GitRefStore : NonCopyable {
   public:
    /** `revalidate`: the call's; HEAD as its place read it holds then (a revalidating call checked it). */
    GitRefStore(const GitSettings & settings, bool revalidate) :
      GitRefStore(settings, settings.refHomes(), revalidate) {}

    GitRefStore(const GitSettings & settings, GitRefHomes homes, bool revalidate) :
      place_(settings.place),
      headKept_(revalidate && !settings.place->head.empty()),
      homes_(std::move(homes)),
      packed_(this->homes_.shared + "/packed-refs", settings.oidSize() * 2),
      composer_(settings.config.precomposeUnicode),
      hexSize_(settings.oidSize() * 2),
      reftable_(settings.reftable),
      foldsCase_(settings.refsFold),
      failed_(this->homes_.shared.empty()) {}

    /** Whether a file could not be read since renew(), or holds what git refuses or only a later one may know. */
    bool failed() const noexcept { return this->failed_; }

    /** Whether HEAD as the place read it holds for this call. */
    bool headKept() const noexcept { return this->headKept_; }

    /** What is asked from here on answers for itself. */
    void renew() noexcept { this->failed_ = false; }

    /** The refs each work tree holds apart are from here on those in `own`, GitRefHomes::own. */
    void enter(std::string own) {
      this->failed_ = this->failed_ || own.empty();
      this->homes_.own = std::move(own);
    }

    /** What the ref `name` (a full one: HEAD, refs/heads/main) itself holds. `deferred`, where given: set, and ABSENT,
     *  for a name outside refs/ with no file of its own while packed-refs is unread, its caller asking rootPacked_()
     *  once its next rule has read it. */
    GitRefValue read(std::string_view name, bool * deferred = nullptr) {
      GitRefValue value;
      std::string_view bare = name;
      std::string directory = this->homes_.of(bare);
      if (this->reftable_ && name != "FETCH_HEAD" && name != "MERGE_HEAD") {
        GitRefStack * const stack = this->stack_(directory);
        this->failed_ = this->failed_ || stack == nullptr || !stack->read(bare, value);
        return value;
      }
      bool elsewhere = false;
      const bool known = bare == "HEAD" && this->headKept_ && directory == this->place_->gitDir;
      value = known ? git_loose_value_(this->place_->head, this->hexSize_)
                    : this->loose_(directory.append("/").append(bare), elsewhere);
      // packed-refs after the ref's own file: git puts a new one in place before it removes the files it packed.
      if (!elsewhere || name == "FETCH_HEAD" || name == "MERGE_HEAD") {
        return value;  // those two git reads as files alone
      }
      if (name.starts_with(FULL)) {
        return this->readPacked_(name);
      }
      if (deferred != nullptr && !this->packed_.refreshed()) {
        *deferred = true;
        return value;
      }
      return this->rootPacked_(name);
    }

    /** What the ref `name` leads to. */
    GitResolvedRef resolve(std::string_view name) { return this->follow_(this->read(name)); }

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
      const std::string directory = this->homes_.of(bare);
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
        bool deferred = false;  // rule 0's packed-refs search, once another rule has read packed-refs
        const auto taken = [&](const Rule & other) {
          const std::string full = std::string(other.before).append(rest);
          const bool root = &other == &this->rules_[0];
          return this->follow_(this->read(full, root ? &deferred : nullptr)).kind == GitRefValue::Kind::OID;
        };
        if (
          !rest.empty() && std::none_of(this->rules_.begin(), this->rules_.begin() + i, taken) &&
          !(deferred && this->rootPacked_(rest).kind == GitRefValue::Kind::OID)
        ) {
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
        const std::string & directory = git_ref_own_(at) ? this->homes_.own : this->homes_.shared;
        const bool held = this->reftable_ || (loose && git_stamp_(directory + "/" + at, false).present);
        this->append_(at, this->follow_(held ? this->read(at) : this->readPacked_(at)), out);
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
        if (!stack->open(this->homes_.shared + "/reftable", this->hexSize_ / 2)) {
          this->failed_ = true;
          return;
        }
        GitRefStack * const ownStack = this->linked_() ? this->stack_(this->homes_.own) : nullptr;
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
        resolved.emplace_back(name, this->follow_(std::move(value)));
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
                              take(name, this->follow_(std::move(value)), git_ref_name_valid_(name));
                            }
                          }
                        ) ||
          this->failed_;
      } else if (
        // After the loose ones, as in read(): a ref git packs meanwhile is in one of the two.
        const GitFileStamp stamp = git_stat_stamp_(this->homes_.shared + "/packed-refs", true);
        none == nullptr || !none->holds(stamp) || stamp.ctime != none->ctime  // one written in place may keep the rest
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
          *none = this->packed_.stamp();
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
      bool nests = false;  // a folder or the reftable may hold refs below `before` + FULL: nest_()'s answer
      bool packs = false;  // with no folder, packed-refs may: nest_()'s answer
    };
    static constexpr std::string_view FULL = "refs/";

    bool linked_() const noexcept { return this->homes_.own != this->homes_.shared; }

    /** Each ref `asked`, `@` for HEAD, may mean as `each(full, resolved)`, until it is false, those sure to be absent
     * left out. */
    template <typename Each>
    void eachMeaning_(const std::string & asked, const Each & each) {
      const std::string name = asked == "@" ? "HEAD" : asked;
      bool deferred = false;  // its packed-refs search, before the next rule's answer once that rule has read the file
      if (!git_ref_name_valid_(name)) {
        return;
      }
      if (const GitResolvedRef own = this->follow_(this->read(name, &deferred)); !deferred && !each(name, own)) {
        return;
      }
      const bool nested = name.starts_with(FULL);
      if (nested && !this->nested_) {
        this->nest_();
      }
      for (size_t i = 1; i < this->rules_.size(); ++i) {
        const Rule & rule = this->rules_[i];
        if (nested && !rule.nests && !rule.packs) {
          continue;  // no file of its own, nor a packed one
        }
        const std::string full = std::string(rule.before).append(name).append(rule.after);
        // No folder holds its file: packed-refs alone, as read for the call, searched for that name as git searches it
        const GitResolvedRef found =
          nested && !rule.nests ? this->follow_(this->findPacked_(full)) : this->resolve(full);
        if (deferred) {
          deferred = false;
          const GitRefValue packed = this->rootPacked_(name);
          if (packed.kind == GitRefValue::Kind::OID && !each(name, this->follow_(packed))) {
            return;
          }
        }
        if (!each(full, found)) {
          return;
        }
      }
    }

    /** Asks, once for all the call's names, which rules nest: few repositories have a ref named `refs/heads/refs/...`.
     *  The first one made there by another process later on is none to this call. None is a work tree's own, so all are
     *  in the common directory. */
    void nest_() {
      this->nested_ = true;
      GitRefStack * const stack = this->reftable_ ? this->stack_(this->homes_.shared) : nullptr;
      for (size_t i = 1; i < this->rules_.size(); ++i) {
        Rule & rule = this->rules_[i];
        const Rule & last = this->rules_[i - 1];
        const std::string prefix = std::string(rule.before).append(FULL);
        rule.nests = rule.before == last.before ? last.nests
          : this->reftable_
          ? stack == nullptr || stack->mayHold(prefix)
          : git_entry_kind_(this->homes_.shared + "/" + prefix.substr(0, prefix.size() - 1)) != GitEntryKind::GONE;
      }
      if (this->reftable_) {
        return;
      }
      this->packed_.refresh();  // after the folders, as in read()
      for (size_t i = 1; i < this->rules_.size(); ++i) {
        Rule & rule = this->rules_[i];
        const Rule & last = this->rules_[i - 1];
        // git reads packed-refs only where the loose file is not there: not where a file stands above it (ENOTDIR),
        // which is asked only where reading it would fail
        rule.packs = rule.nests                       ? false
          : rule.before == last.before && !last.nests ? last.packs
                                                      : this->packed_.mayHold(std::string(rule.before).append(FULL)) &&
            (this->packed_.valid() || !this->beneathFile_(rule.before));
      }
    }

    /** Whether a file stands where git looks for the folders of `before` (`refs/heads/`) in the common directory, so
     *  that each loose ref below them is not there to git, with no look in packed-refs (files_read_raw_ref). */
    bool beneathFile_(std::string_view before) const {
      std::string path = this->homes_.shared;
      for (size_t start = 0;;) {
        GitFileStamp file;  // present for a regular file, links followed as git's lookup follows them
        if (git_stat_(path, file) != GitStat::THERE || file.present) {
          return file.present;
        }
        const size_t end = before.find('/', start);
        if (end == std::string_view::npos) {
          return false;
        }
        path.append("/").append(before.substr(start, end - start));
        start = end + 1;
      }
    }

    /** `name` into `logged` where that ref has a log, with no entry too: a file of its own, no link to one. False where
     *  only git can tell. */
    bool hasLog_(const std::string & name, std::string & logged) {
      std::string_view bare = name;
      const std::string directory = this->homes_.of(bare);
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
      this->packed_.refresh();
      return this->findPacked_(name);
    }

    /** `name`'s ref in packed-refs, a name outside refs/: searched only where the file may hold one, as read for the
     *  call, read first if not yet. */
    GitRefValue rootPacked_(std::string_view name) {
      if (!this->packed_.refreshed()) {
        this->packed_.refresh();
      }
      return this->packed_.mayHoldOutside() ? this->findPacked_(name) : GitRefValue();
    }

    /** `name`'s ref in packed-refs as last refreshed. */
    GitRefValue findPacked_(std::string_view name) {
      GitRefValue value;
      const std::string_view oid = this->packed_.find(name);
      const bool taken = !oid.empty() && git_take_oid_(oid, this->hexSize_, value.text);
      value.kind = taken ? GitRefValue::Kind::OID : GitRefValue::Kind::ABSENT;
      this->failed_ = this->failed_ || !this->packed_.valid() || taken == oid.empty();
      return value;
    }

    GitResolvedRef follow_(GitRefValue value) {
      return git_follow_ref_(std::move(value), [this](std::string_view name) {
        return this->read(name);
      });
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
      GitLooseFile got = git_loose_open_(path, this->hexSize_, false);
      elsewhere = got.elsewhere;
      this->failed_ = this->failed_ || got.failed;
      return std::move(got.value);
    }

    /** Every loose ref below `directory` (`refs/heads/`) into `out`, in no order; one gone since its folder was listed
     *  is left to packed-refs. */
    void walk_(const std::string & directory, std::vector<Own> & out) {
      for (std::vector<std::string> folders{directory}; !folders.empty();) {
        const std::string folder = std::move(folders.back());
        folders.pop_back();
        std::string path = git_ref_per_worktree_(folder) ? this->homes_.own : this->homes_.shared;
        path.append("/").append(folder);
        path.pop_back();
        const bool top = this->linked_() && folder == "refs/";
        const bool listed = git_each_filled_(path, [&](const std::string & entry, bool isFolder, bool) {
          if (entry.starts_with('.') || entry.ends_with(".lock")) {
            return;
          }
          std::string name = entry;
          if (!this->composer_.compose(name)) {
            this->failed_ = true;
          }
          name.insert(0, folder);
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
      const std::string path = (git_ref_per_worktree_(name + "/") ? this->homes_.own : this->homes_.shared) + "/";
      for (size_t slash = name.find('/'); slash != std::string::npos;) {
        const size_t end = std::min(name.find('/', slash + 1), name.size());
        if (!git_exists_(path + name.substr(0, end))) {
          return true;
        }
        bool found = false;
        const bool listed = git_each_entry_(path + name.substr(0, slash), [&](std::string entry, bool, bool) {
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
    bool headKept_;  // place_->head holds for this call
    GitRefHomes homes_;
    GitPackedRefs packed_;
    std::vector<std::pair<std::string, std::unique_ptr<GitRefStack>>> stacks_;  // by git directory
    GitNameComposer composer_;
    size_t hexSize_;
    bool reftable_;
    bool foldsCase_;  // GitSettings::refsFold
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
    GitRefStore store(*settings, repository.revalidate);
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
    GitRefStore store(*settings, repository.revalidate);
    std::string out;
    store.list(prefix, out);
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

}  // namespace fast_fs_hash

#endif
