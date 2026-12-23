/**
 * git-reset-core.h — a work tree brought to a tree without a git process, as git read-tree --reset -u does. The one
 * writer and deleter of a user's files here, so by one rule: it unlinks a path only where the index lists it, and
 * removes a folder only once empty. Every refusal comes before the first change.
 */

#ifndef _FAST_FS_HASH_GIT_RESET_CORE_H
#define _FAST_FS_HASH_GIT_RESET_CORE_H

#include "git/GitRepository.h"
#include "git/git-write-objects-core.h"

#ifndef _WIN32

#  include "core/NonCopyable.h"
#  include "core/includes.h"
#  include "git/git-attribute-core.h"
#  include "git/git-config-files.h"
#  include "git/git-config-refusals.h"
#  include "git/git-files.h"
#  include "git/git-filter-core.h"
#  include "git/git-index-core.h"
#  include "git/git-objects-core.h"
#  include "git/git-repository-core.h"
#  include "git/git-smudge-core.h"
#  include "git/git-status-core.h"
#  include "git/git-write-index-core.h"
#  include "io/FfshFile.h"
#  include "io/path-spelling.h"

#  include <algorithm>
#  include <cerrno>
#  include <cstddef>
#  include <cstdint>
#  include <cstring>
#  include <functional>
#  include <memory>
#  include <optional>
#  include <string>
#  include <string_view>
#  include <unordered_map>
#  include <utility>
#  include <vector>

#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>

#endif

namespace fast_fs_hash {

#ifndef _WIN32

  /** The folders below a work tree's top, each opened from the one above it and never through a link: what is done by
   *  their descriptors stays in the tree, whatever others make of its paths meanwhile. */
  class GitFolderWay : NonCopyable {
   public:
    /** `enters(folder, path)`, if any, is asked of each folder opened, the top first: what it finds there, if not
     * empty, ends the way. */
    using Enters = std::function<std::string(int folder, const std::string & path)>;

    explicit GitFolderWay(const std::string & top, Enters enters = nullptr) :
      top_(::open(top.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)), enters_(std::move(enters)) {
      this->sound_ = this->top_ >= 0 && this->entered_(this->top_);
    }

    ~GitFolderWay() {
      for (const Level & level : this->levels_) {
        ::close(level.fd);
      }
      if (this->top_ >= 0) {
        ::close(this->top_);
      }
    }

    /** The descriptor of `folder`, from the top (empty: the top), its own until the next call; made where missing if
     *  `makes`. -1: errno tells why, and at() where. */
    int open(std::string_view folder, bool makes = false) {
      if (!this->sound_) {
        errno = EINVAL;
        return -1;
      }
      while (!this->levels_.empty() && !this->within_(folder)) {
        ::close(this->levels_.back().fd);
        this->levels_.pop_back();
      }
      size_t done = this->levels_.empty() ? 0 : this->levels_.back().size;
      while (done < folder.size()) {
        const size_t from = done == 0 ? 0 : done + 1;
        done = std::min(folder.find('/', from), folder.size());
        this->at_ = folder.substr(0, done);
        const char * const name = this->at_.c_str() + from;
        const int above = this->levels_.empty() ? this->top_ : this->levels_.back().fd;
        int fd = openFolder_(above, name);
        if (fd < 0 && errno == ENOENT && makes && ::mkdirat(above, name, 0777) == 0) {
          fd = openFolder_(above, name);
        }
        if (fd < 0) {
          return -1;
        }
        this->levels_.push_back({.size = done, .fd = fd});
        if (!this->entered_(fd)) {
          this->sound_ = false;
          errno = EINVAL;
          return -1;
        }
      }
      return this->levels_.empty() ? this->top_ : this->levels_.back().fd;
    }

    /** The folder open() failed at. */
    const std::string & at() const noexcept { return this->at_; }

    /** What `enters` found that ended the way; empty: nothing. */
    const std::string & fault() const noexcept { return this->fault_; }

   private:
    struct Level {
      size_t size;  // of its path, the start of at_
      int fd;
    };

    static int openFolder_(int above, const char * name) noexcept {
      return ::openat(above, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    }

    bool within_(std::string_view folder) const {
      const std::string_view last = std::string_view(this->at_).substr(0, this->levels_.back().size);
      return folder.starts_with(last) && (folder.size() == last.size() || folder[last.size()] == '/');
    }

    bool entered_(int fd) {
      if (this->enters_) {
        this->fault_ = this->enters_(fd, this->at_);
      }
      return this->fault_.empty();
    }

    const int top_;
    const Enters enters_;
    bool sound_ = false;
    std::string at_;  // the last folder asked for, as far as it was opened
    std::string fault_;
    std::vector<Level> levels_;  // those open below the top, each in the one before
  };

  /** One call's plan and its work. */
  class GitWorkTreeReset : NonCopyable {
   public:
    GitWorkTreeReset(GitRepository & repository, GitRepositoryObjects & opened, GitWriteAnswer & answer) :
      repository_(repository),
      opened_(opened),
      settings_(*opened.settings),
      answer_(answer),
      wanted_(repository, opened, answer, METHOD),
      filters_(repository, *opened.settings, false) {}

    /** Brings the work tree and the index `path` to the tree `id` is or leads to; false, with nothing changed, where
     *  that is for git to do. */
    bool run(const std::string & id, const std::string & path) {
      if (!this->opened_.store->plain()) {
        return git_why_("object replaced");
      }
      if (!this->takesConfig_() || !this->apart_(path)) {
        return false;
      }
      const GitIndexWriter::Taken taken = this->wanted_.takeTree(id);
      if (taken == GitIndexWriter::Taken::NO_TREE) {
        return true;  // a refusal told
      }
      if (taken != GitIndexWriter::Taken::ALL || !this->wanted_.ordered(false)) {
        const std::string failure = std::exchange(this->answer_, {}).failure;
        return git_why_("tree ", std::string_view(failure).substr(std::min(failure.size(), METHOD.size() + 2)));
      }
      if (!this->takesNames_()) {
        return false;
      }
      GitIndexLock lock(path, git_shared_perm_(this->settings_.entries).value_or(0), this->answer_);
      if (!lock.take()) {
        return true;
      }
      if (!this->plan_()) {
        return false;
      }
      this->remove_();
      if (this->write_()) {
        // In the version it has, but one file where it was split: git splits it again where it is to be
        const uint32_t version = this->index_().version();
        GitIndexText text(
          version != 0 ? version : git_new_index_version_(this->settings_.entries),
          this->entries_(),
          this->opened_.oidSize
        );
        for (size_t i = 0; i < this->entries_().size(); ++i) {
          text.add(this->entries_()[i], this->stats_[i]);
        }
        git_append_untracked_(text.bytes, this->index_().untracked(), this->opened_.oidSize);
        git_append_sum_(text.bytes, this->opened_.oidSize);
        lock.commit(text.bytes, 0);  // every file is older: git trusts its stat as after its own write
      }
      return true;
    }

   private:
    /** What a file or a submodule of the tree asks. */
    enum class Act : uint8_t {
      KEEP,  // it is there as the index recorded it
      WRITE,  // nothing is there, once what goes is gone
      REPLACE,  // a file or a link the index lists is there
      FOLDER,  // of a submodule: it is there, and may go with the files it held
    };

    /** What is at a path. */
    enum class There : uint8_t {
      NOTHING,  // or behind a file or a link
      FILE,  // or a link
      FOLDER,
      OTHER,  // what only git is to decide on
    };

    struct Gone {
      std::string name;
      bool module;  // a submodule: its folder, where that is empty
    };

    struct CloseNames {
      void operator()(DIR * names) const noexcept { ::closedir(names); }
    };

    static constexpr std::string_view METHOD = "resetWorkTree";
    static constexpr size_t NAME_BYTES_MAX = 255;  // of one name, on every file system git writes to
    static constexpr ptrdiff_t FOLDERS_MAX = 100;  // on one way, a descriptor each
    static constexpr uint32_t ASSUMED = 0x8000;  // assume-unchanged, of GitIndexTable::Entry's flags
    static constexpr uint16_t SKIPPED = 0x4000;  // skip-worktree, of GitIndexTable::Entry's marks

    const std::vector<GitNewEntry> & entries_() const noexcept { return this->wanted_.entries(); }

    /** Whether nothing in the config makes git write other modes or indexes than those of the plain case. */
    bool takesConfig_() const {
      const GitConfig & config = this->settings_.config;
      const char * const fault = !this->settings_.systemKnown ? "config of the system"
        : !config.fileMode                                    ? "config core.filemode"
        : !config.symlinks                                    ? "config core.symlinks"
        : config.sparseCheckout                               ? "config core.sparsecheckout"
        : config.attrTree                                     ? "config attr.tree"
        : this->repository_.env.attrSource                    ? "env GIT_ATTR_SOURCE"
                                                              : nullptr;
      if (fault != nullptr) {
        return git_why_(fault);
      }
      std::optional<std::string> hooks;
      for (const auto & [key, value] : this->settings_.entries.list) {
        if (
          key == "index.maxpathlen" || (key == "core.ignorestat" && git_config_truth_(value).value_or(true)) ||
          key.starts_with("hook.") || git_filter_refused_(key, value)
        ) {
          return git_why_("config ", key);
        }
        if (key == "core.hookspath") {
          const size_t start = value && value->starts_with(GIT_OPTIONAL_PATH) ? GIT_OPTIONAL_PATH.size() : 0;
          std::string path = value ? value->substr(start) : std::string();
          if (path.empty() || git_expand_path_(path, this->repository_.env) != GitExpanded::DONE) {
            return git_why_("config ", key);
          }
          hooks = value->substr(0, start) + path;
        }
      }
      // git runs one as it writes an index
      GitReads reads;
      const std::optional<std::string> folder = git_core_file_(
        hooks ? &*hooks : nullptr, this->settings_.place->commonDir + "/hooks", this->settings_.top, reads
      );
      if (!folder) {
        return git_why_("config core.hookspath");
      }
      return git_entry_kind_(*folder + "/post-index-change") == GitEntryKind::GONE ||
        git_why_("hook post-index-change");
    }

    /** Whether the folder asked is the top, or out of the tree GIT_WORK_TREE names, as git keeps the one it starts in;
     *  and git's own files are out of the tree's: in .git, or elsewhere. */
    bool apart_(const std::string & index) const {
      const GitPlace & place = *this->settings_.place;
      const std::string & top = this->settings_.top;
      if (place.root != top && (!place.named || watch_root_covers(top, place.root))) {
        return git_why_("root not the top of the work tree");
      }
      if (git_is_link_(index)) {
        return git_why_("index a link");
      }
      const std::string own = watch_child_path(top, ".git");
      const std::string indexFolder = index.substr(0, index.rfind('/'));
      const bool apart = std::ranges::none_of(
        std::initializer_list<const std::string *>{&place.gitDir, &place.commonDir, &place.objects, &indexFolder},
        [&](const std::string * path) {
          const std::string real = git_realpath_(*path);  // empty: not there, and nothing in it to overwrite
          return watch_root_covers(top, real) && !watch_root_covers(own, real);
        }
      );
      return apart || git_why_("repository of files in the work tree");
    }

    /** Whether each name wanted, of a file, a link or a submodule, is one a file system can hold, and no two of them,
     * nor one and one the index lists, may be one file there: git writes one over the other. */
    bool takesNames_() {
      std::string_view last;
      return std::ranges::all_of(this->entries_(), [&](const GitNewEntry & entry) {
        if (!this->takesName_(entry.name, last)) {
          return git_why_("name ", entry.name);
        }
        last = entry.name;
        // git reads no attributes from a link, and from other spellings where letters fold
        return !git_lower_(entry.name).ends_with(".gitattributes") ||
          (entry.mode != GIT_MODE_LINK && entry.name.ends_with(".gitattributes")) ||
          git_why_("attribute file ", entry.name);
      });
    }

    /** takesNames_() of `name`, `last` being the one before it. */
    bool takesName_(std::string_view name, std::string_view last) {
      if (this->settings_.top.size() + 1 + name.size() >= FSH_MAX_PATH || std::ranges::count(name, '/') > FOLDERS_MAX) {
        return false;
      }
      const auto same = static_cast<size_t>(std::ranges::mismatch(name, last).in1 - name.begin());
      for (size_t from = name.substr(0, same).rfind('/') + 1; from <= name.size();) {  // the folders of `last` are done
        const size_t end = std::min(name.find('/', from), name.size());
        if (end - from > NAME_BYTES_MAX || (this->folds_ && !this->alone_(name.substr(0, end)))) {
          return false;
        }
        from = end + 1;
      }
      return true;
    }

    /** Whether no other path seen is `path` to a file system that folds letters: none is sure for a name that is not
     *  ASCII, as each folds and composes those by tables of its own. */
    bool alone_(std::string_view path) {
      if (std::ranges::any_of(path, [](char c) {
            return static_cast<uint8_t>(c) >= 0x80;
          })) {
        return false;
      }
      return this->spelled_.try_emplace(git_lower_(path), path).first->second == path;
    }

    /** Reads the index and the work tree, and decides all there is to do; false where that is for git. Changes
     *  nothing. */
    bool plan_() {
      if (!this->opened_.readIndex(this->repository_, std::string())) {
        return git_why_("index not read");
      }
      if (this->index_().sparse() || this->index_().cone()) {
        return git_why_("index sparse");
      }
      GitIndexObjects & objects = this->objects_.emplace(this->opened_);
      GitEntryJudge judge(
        this->repository_,
        this->settings_,
        this->settings_.spelled,
        this->index_().stamp(),
        [&](const std::string & name, std::string & text) {
          return objects.copy(this->index_().copyOf(name), name, text);
        },
        this->filters_,
        objects,
        GitEntryJudge::As::INDEX
      );
      // As git checks a file out: by the attributes of the tree it writes, those on disk only where it has none
      this->conversions_.emplace(
        this->repository_,
        this->settings_,
        this->settings_.spelled,
        [this](const std::string & name, std::string & text) {
          const GitNewEntry * const found = this->wanted_.at(name);
          GitIndexTable::Entry entry{};
          if (found != nullptr) {
            entry.mode = found->mode;
            entry.oid = found->oid.data();
          }
          return this->objects_->copy(found == nullptr ? nullptr : &entry, name, text);
        },
        true
      );
      GitFolderWay way(this->settings_.top, [this](int folder, const std::string & path) {
        return this->enters_(folder, path);
      });
      this->stats_.resize(this->entries_().size());
      this->acts_.reserve(this->entries_().size());
      const std::vector<GitIndexTable::Entry> & listed = this->index_().entries();
      // Unchanged by all but the content a filter's program is to tell: written unless it does, which it is asked only
      // once nothing is left to git, as no program starts for an answer of null
      std::vector<std::pair<size_t, GitIndexEntry>> asked;
      auto was = listed.begin();
      std::string_view last;
      // git looks at the file of a marked entry it replaces or deletes, as the mark may hide a change, and stops at one
      const auto unhides = [&](const GitIndexTable::Entry & of) {
        if (of.stage != 0 || ((of.flags & ASSUMED) == 0 && (of.extended & SKIPPED) == 0)) {
          return true;
        }
        const std::string name(of.text());
        bool behind = false;
        const There there = this->there_(way, name, behind);
        if (!behind && (there == There::NOTHING || of.mode == GIT_MODE_GITLINK)) {
          return true;
        }
        const uint8_t is = judge.of(watch_child_path(this->settings_.spelled, name), this->index_().fields(of));
        return (is == GIT_STATUS_CLEAN && !judge.touched) || git_why_("index mark ", name);
      };
      const auto passed = [&](std::string_view until) {  // those listed before it are not wanted
        for (; was != listed.end() && (until.empty() || was->text() < until); ++was) {
          if (was->text() == last) {
            continue;  // another side of a conflict
          }
          if (!this->takesListed_(*was, last) || !unhides(*was) || !this->planGone_(way, *was)) {
            return false;
          }
          last = was->text();
        }
        return true;
      };
      for (const GitNewEntry & entry : this->entries_()) {
        if (!passed(entry.name)) {
          return false;
        }
        const bool known = was != listed.end() && was->text() == entry.name;
        // One in conflict is none of the tree's, whatever its sides are
        const bool same = known && was->stage == 0 && was->mode == entry.mode &&
          std::memcmp(was->oid, entry.oid.data(), this->opened_.oidSize) == 0;
        if (known && !same && !unhides(*was)) {
          return false;
        }
        const GitIndexEntry fields = known ? this->index_().fields(*was) : GitIndexEntry();
        const bool intended = known && was->intended();
        const bool skipped = known && (was->extended & SKIPPED) != 0;
        // git keeps the marks of one it takes as it is, and of another only that it is skipped
        this->wanted_.mark(
          this->acts_.size(),
          same && (was->flags & ASSUMED) != 0,
          same        ? was->extended
            : skipped ? SKIPPED
                      : 0
        );
        bool module = false;
        for (; was != listed.end() && was->text() == entry.name; ++was) {
          module = module || was->mode == GIT_MODE_GITLINK;
        }
        Act act = Act::KEEP;
        const bool link = entry.mode == GIT_MODE_GITLINK;
        if (link && !this->takesModules_()) {
          return false;
        }
        if (same && skipped) {  // git does not act on what is there
          GitWorkStat & st = this->stats_[this->acts_.size()] = statOf_(fields);
          if (
            !link && judge.racy(fields) &&
            judge.of(watch_child_path(this->settings_.spelled, entry.name), fields) != GIT_STATUS_CLEAN
          ) {
            st.size = 0;  // as git: it is to be read once the mark goes, though the new index is younger than the file
          }
          this->acts_.push_back(act);
          continue;
        }
        if (link) {
          bool behind = false;
          if (this->there_(way, entry.name, behind) == There::FOLDER) {
            act = Act::FOLDER;  // git leaves it, whatever it holds
            this->stats_[this->acts_.size()] = same ? statOf_(fields) : GitWorkStat{};
          } else if (!this->planWrite_(way, entry, act)) {
            return false;
          }
          this->acts_.push_back(act);
          continue;
        }
        if (module) {
          return git_why_("submodule ", entry.name);  // git deletes all it holds
        }
        if (same && !intended) {
          const uint8_t is = judge.of(watch_child_path(this->settings_.spelled, entry.name), fields);
          if (is == GIT_STATUS_CLEAN && !judge.touched) {
            this->stats_[this->acts_.size()] = statOf_(fields);
            this->acts_.push_back(act);
            continue;
          }
          if (judge.deferred) {
            asked.emplace_back(this->acts_.size(), fields);
          } else if (
            is != GIT_STATUS_CLEAN && is != GIT_STATUS_MODIFIED && is != GIT_STATUS_RETYPED && is != GIT_STATUS_DELETED
          ) {
            // a filter's program alone may tell it: then that is why
            const bool filtered = entry.mode != GIT_MODE_LINK && this->conversion_(entry).driven;
            return git_why_(filtered ? "attribute filter " : "file ", entry.name);
          }
        }
        if (!this->planWrite_(way, entry, act) || !this->readable_(entry) || !this->converts_(entry)) {
          return false;
        }
        this->acts_.push_back(act);
      }
      if (!passed({})) {
        return false;
      }
      judge.asks = true;
      for (const auto & [i, fields] : asked) {
        const uint8_t is = judge.of(watch_child_path(this->settings_.spelled, this->entries_()[i].name), fields);
        if (is == GIT_STATUS_CLEAN && !judge.touched) {
          this->acts_[i] = Act::KEEP;
          this->stats_[i] = statOf_(fields);
        }
      }
      return true;
    }

    const GitIndexTable & index_() const noexcept { return this->opened_.index; }

    /** Whether git leaves what is in a submodule as it is. */
    bool takesModules_() const {
      bool recurses = false;
      for (const auto & [key, value] : this->settings_.entries.list) {
        recurses = key == "submodule.recurse" ? git_config_truth_(value).value_or(true) : recurses;
      }
      return !recurses || git_why_("config submodule.recurse");
    }

    /** Whether `entry`, which is not wanted, may be unlinked by its name, `last` being the one before it: an index
     *  written by another may name a path out of the tree, or in .git. */
    bool takesListed_(const GitIndexTable::Entry & entry, std::string_view last) {
      const std::string_view name = entry.text();
      if (entry.mode == GIT_MODE_GITLINK && !this->takesModules_()) {
        return false;
      }
      if (!this->takesName_(name, last)) {
        return git_why_("name ", name);
      }
      for (size_t from = 0; from <= name.size();) {
        const std::string_view part = name.substr(from, name.find('/', from) - from);
        if (part.empty() || git_name_fault_(part, false, true) != nullptr) {
          return git_why_("name ", name);
        }
        from += part.size() + 1;
      }
      return true;
    }

    /** What ends a way at a folder: a repository of its own, not this one's to write in, or an untracked
     * .gitattributes, which has a say in what git writes. */
    std::string enters_(int folder, const std::string & path) const {
      const std::string attributes = path.empty() ? ".gitattributes" : path + "/.gitattributes";
      if (!path.empty() && git_entry_kind_(folder, ".git") != GitEntryKind::GONE) {
        return "in the way " + path + "/.git";
      }
      const bool taken =
        this->index_().lists(attributes) || git_entry_kind_(folder, ".gitattributes") == GitEntryKind::GONE;
      return taken ? std::string() : "attribute file " + attributes;
    }

    /** Tells why `way` did not open; false. */
    bool shut_(const GitFolderWay & way) const {
      return !way.fault().empty() ? git_why_(way.fault())
                                  : git_why_("folder ", way.at().empty() ? this->settings_.top : way.at());
    }

    static std::string_view folderOf_(std::string_view name) noexcept {
      const size_t slash = name.rfind('/');
      return slash == std::string_view::npos ? std::string_view() : name.substr(0, slash);
    }

    /** The last part of `name`, which ends where the string does. */
    static const char * leafOf_(const std::string & name) noexcept { return name.c_str() + name.rfind('/') + 1; }

    /** What is at `name`; `behind`: a file or a link is where one of its folders was. */
    There there_(GitFolderWay & way, const std::string & name, bool & behind) const {
      behind = false;
      const int folder = way.open(folderOf_(name));
      if (folder < 0) {
        behind = errno == ENOTDIR;  // a link too, asked for as a folder
        if (behind || errno == ENOENT) {
          return There::NOTHING;
        }
        this->shut_(way);
        return There::OTHER;
      }
      switch (git_entry_kind_(folder, leafOf_(name))) {
        case GitEntryKind::GONE: return There::NOTHING;
        case GitEntryKind::FILE: return There::FILE;
        case GitEntryKind::FOLDER: return There::FOLDER;
        default: return There::OTHER;
      }
    }

    /** Whether the file or link at `name` goes: the index lists one there, or has it in conflict. Of a submodule, one
     *  side of a conflict too, only the folder goes, so what else is in its place stays. */
    bool goes_(std::string_view name) const {
      if (const GitIndexTable::Entry * const only = this->index_().at(name, 0); only != nullptr) {
        return only->mode != GIT_MODE_GITLINK;
      }
      bool goes = false;
      for (const uint8_t side : {1, 2, 3}) {
        if (const GitIndexTable::Entry * const each = this->index_().at(name, side); each != nullptr) {
          if (each->mode == GIT_MODE_GITLINK) {
            return false;
          }
          goes = true;
        }
      }
      return goes;
    }

    /** Whether `name` can be written with nothing lost but what the index lists, by `act`. */
    bool planWrite_(GitFolderWay & way, const GitNewEntry & entry, Act & act) const {
      bool behind = false;
      const There there = this->there_(way, entry.name, behind);
      act = there == There::FILE ? Act::REPLACE : Act::WRITE;
      const bool taken = there == There::NOTHING ? !behind || this->goes_(way.at())
        : there == There::FILE                   ? this->goes_(entry.name)
                                                 : this->listedAll_(way, entry.name);
      return taken || git_why_("in the way ", behind ? way.at() : entry.name);
    }

    /** Whether every file below `folder` is one the index lists, and every folder leads to one it lists: then it goes
     *  with them. */
    bool listedAll_(GitFolderWay & way, const std::string & folder) const {
      std::vector<std::string> open{folder};
      while (!open.empty()) {
        const std::string path = std::move(open.back());
        open.pop_back();
        const std::string below = path + '/';
        const std::vector<GitIndexTable::Entry> & listed = this->index_().entries();
        const auto first = std::ranges::lower_bound(listed, std::string_view(below), {}, &GitIndexTable::Entry::text);
        if (first == listed.end() || !first->text().starts_with(below)) {
          return git_why_("in the way ", path);
        }
        const int fd = way.open(path);
        const int own = fd < 0 ? -1 : ::openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        const std::unique_ptr<DIR, CloseNames> names(own < 0 ? nullptr : ::fdopendir(own));
        if (names == nullptr) {
          if (own >= 0) {
            ::close(own);
          }
          return fd < 0 ? this->shut_(way) : git_why_("folder ", path);
        }
        errno = 0;
        while (const dirent * const each = ::readdir(names.get())) {
          const std::string_view name = each->d_name;
          if (name == "." || name == "..") {
            continue;
          }
          const GitEntryKind kind = git_entry_kind_(fd, each->d_name);
          std::string at = below + each->d_name;
          if (kind == GitEntryKind::FOLDER) {
            open.push_back(std::move(at));
          } else if (!this->goes_(at)) {  // what is no file there, planGone_() refuses
            return git_why_("in the way ", at);
          }
          errno = 0;
        }
        if (errno != 0) {
          return git_why_("folder ", path);
        }
      }
      return true;
    }

    /** Takes `entry`, which the tree does not have, for one to unlink where it is there: behind a link it is another
     *  folder's, and a folder in a file's place is none of the index's. A submodule's folder goes only where empty; a
     *  file or a link in its place is in no object, so that is for git. */
    bool planGone_(GitFolderWay & way, const GitIndexTable::Entry & entry) {
      const std::string_view name = entry.text();
      std::string path(name);
      bool behind = false;
      const There there = this->there_(way, path, behind);
      const bool module = entry.mode == GIT_MODE_GITLINK || (entry.stage != 0 && !this->goes_(name));
      if (there == There::OTHER || (module && there == There::FILE)) {
        return git_why_("in the way ", name);
      }
      // One gone before leaves its folder to be removed all the same
      if (there == There::NOTHING || (there == There::FOLDER) == module) {
        this->gone_.push_back({.name = std::move(path), .module = module});
      }
      return true;
    }

    /** Whether the repository holds `entry`'s blob, as its head tells; the call fails where it should and does not. */
    bool readable_(const GitNewEntry & entry) const {
      const uint8_t * const oid = entry.oid.data();
      GitObject sized;
      GitObjectStore & store = *this->opened_.store;
      const uint8_t type = !store.readSize(oid, sized) ? 0 : sized.type != 0 ? sized.type : store.typeOf(oid);
      if (type != GIT_OBJECT_BLOB) [[unlikely]] {
        store.lost(oid, type != 0);
        return git_why_("object of ", entry.name);
      }
      return true;
    }

    /** Takes how git makes the file of `entry`, the next of acts_, of its blob; false where only git can. */
    bool converts_(const GitNewEntry & entry) {
      if (entry.mode == GIT_MODE_LINK) {
        return true;
      }
      const GitConversion how = this->conversion_(entry);
      // No program is to be run, or a filter that git does not go on without has none
      if (how.filter != nullptr ? how.filter->command.empty() : how.driven && !how.told) {
        return git_why_("attribute filter ", entry.name);
      }
      if (!how.told) {
        return git_why_("attribute of ", entry.name);
      }
      if (how.smudges()) {
        this->converted_.emplace(this->acts_.size(), how);
      }
      return true;
    }

    /** How git makes the file of `entry` of its blob. */
    GitConversion conversion_(const GitNewEntry & entry) {
      return this->conversions_->of(watch_child_path(this->settings_.spelled, entry.name));
    }

    static GitWorkStat statOf_(const GitIndexEntry & entry) noexcept {
      GitWorkStat st;
      st.ctimeSec = entry.field(0);
      st.ctimeNsec = entry.field(1);
      st.mtimeSec = entry.field(2);
      st.mtimeNsec = entry.field(3);
      st.dev = entry.field(4);
      st.ino = entry.field(5);
      st.uid = entry.field(7);
      st.gid = entry.field(8);
      st.size = entry.field(9);
      return st;
    }

    bool failed_(std::string_view what, std::string_view name) {
      return git_write_failed_(this->answer_, what, watch_child_path(this->settings_.top, name));
    }

    /** Unlinks what goes, then each folder that leaves empty, the deepest first; what the system refuses stays, as
     *  git's, no longer in the index. */
    void remove_() {
      GitFolderWay way(this->settings_.top);
      std::vector<std::string> folders;
      for (const auto & [name, module] : this->gone_) {
        const int folder = way.open(folderOf_(name));
        if (::unlinkat(folder, leafOf_(name), module ? AT_REMOVEDIR : 0) != 0 && errno != ENOENT) [[unlikely]] {
          continue;  // where its folder is gone or behind a link too
        }
        for (std::string_view above = folderOf_(name); !above.empty(); above = folderOf_(above)) {
          folders.emplace_back(above);
        }
      }
      std::ranges::sort(folders, std::greater());
      const auto twice = std::ranges::unique(folders);
      folders.erase(twice.begin(), twice.end());
      for (const std::string & name : folders) {
        if (const int above = way.open(folderOf_(name)); above >= 0) {
          ::unlinkat(above, leafOf_(name), AT_REMOVEDIR);  // refused of one that holds something
        }
      }
    }

    /** Writes what is not kept, in the index's order, and takes the stat of each. */
    bool write_() {
      GitFolderWay way(this->settings_.top);
      for (size_t i = 0; i < this->acts_.size(); ++i) {
        if (this->acts_[i] != Act::KEEP && !this->writeOne_(way, i)) {
          return false;
        }
      }
      return true;
    }

    /** Writes the file of the entry `i`, or the folder of its submodule, its bytes whole before the file it replaces
     * goes. */
    bool writeOne_(GitFolderWay & way, size_t i) {
      const GitNewEntry & entry = this->entries_()[i];
      const bool module = entry.mode == GIT_MODE_GITLINK;
      GitObject blob;
      if (!module && !this->opened_.store->read(entry.oid.data(), blob)) [[unlikely]] {
        errno = EIO;
        return this->failed_("read the blob of", entry.name);
      }
      std::string_view text = blob.text();
      std::string made;
      GitFilterPrograms::Text filtered;
      if (const auto how = this->converted_.find(i); how != this->converted_.end()) {
        std::string id;
        git_append_hex_(id, entry.oid.data(), this->opened_.oidSize);
        if (!git_smudge_(how->second, id, text, made)) [[unlikely]] {
          errno = ENOMEM;
          return this->failed_("convert", entry.name);
        }
        if (const GitFilter * const filter = how->second.filter; filter != nullptr) {
          const GitFiltered done = this->filters_.smudge(*filter, entry.name, id, text, filtered);
          if (done == GitFiltered::TEXT) {
            text = filtered->view();
          } else if (done != GitFiltered::FAILED || filter->required) {  // else git writes it as it is
            errno = EIO;
            return this->failed_("filter", entry.name);
          }
        }
      }
      const char * const leaf = leafOf_(entry.name);
      const int folder = way.open(folderOf_(entry.name), true);
      if (folder < 0 || (this->acts_[i] == Act::REPLACE && ::unlinkat(folder, leaf, 0) != 0)) [[unlikely]] {
        return this->failed_("replace", entry.name);
      }
      struct stat s{};
      if (module) {
        const bool made = ::mkdirat(folder, leaf, 0777) == 0;
        if (!made && errno == EEXIST && this->acts_[i] == Act::FOLDER) {
          return true;
        }
        if (!made || ::fstatat(folder, leaf, &s, AT_SYMLINK_NOFOLLOW) != 0) [[unlikely]] {
          return this->failed_("create", entry.name);
        }
      } else if (entry.mode == GIT_MODE_LINK) {
        const std::string target(blob.text());
        if (::symlinkat(target.c_str(), folder, leaf) != 0 || ::fstatat(folder, leaf, &s, AT_SYMLINK_NOFOLLOW) != 0)
          [[unlikely]] {
          return this->failed_("create", entry.name);
        }
      } else {
        FfshFile file = FfshFile::create_new_at(folder, leaf, entry.mode == GIT_MODE_FILE ? 0666 : 0777);
        if (!file) [[unlikely]] {
          return this->failed_("create", entry.name);
        }
        if (
          !file.write_all(reinterpret_cast<const uint8_t *>(text.data()), text.size()) || ::fstat(file.fd, &s) != 0 ||
          !file.close()
        ) [[unlikely]] {
          return this->failed_("write", entry.name);
        }
      }
      git_work_stat_(s, this->stats_[i]);
      return true;
    }

    GitRepository & repository_;
    GitRepositoryObjects & opened_;
    const GitSettings & settings_;
    GitWriteAnswer & answer_;
    GitIndexWriter wanted_;  // the tree's entries, in the index's order
#  ifdef __APPLE__
    const bool folds_ = true;  // whatever core.ignoreCase says: its volumes do but by choice
#  else
    const bool folds_ = this->settings_.config.ignoreCase == 1;
#  endif
    std::unordered_map<std::string, std::string> spelled_;  // where folds_: each path seen, by its lower case
    std::vector<Act> acts_;  // of each entry
    std::vector<GitWorkStat> stats_;  // of each entry's file
    std::vector<Gone> gone_;  // what to unlink
    std::optional<GitIndexObjects> objects_;  // conversions_ reads them
    std::optional<GitConversions> conversions_;  // of the tree wanted; converted_'s hold its strings
    GitFilterPrograms filters_;  // those that tell and make files, as in one run of git
    std::unordered_map<size_t, GitConversion> converted_;  // by entry, each git writes other bytes for than its blob's
  };

#endif

  /** Brings the work tree to the tree `id` is, or leads to as a commit or a tag; false, with nothing changed, where git
   *  finds no work tree or is to do it itself: on Windows always, as it was never run there. */
  inline bool git_reset_run(
    [[maybe_unused]] GitRepository & repository,
    [[maybe_unused]] const std::string & id,
    [[maybe_unused]] GitWriteAnswer & answer
  ) {
#ifdef _WIN32
    return git_why_("platform Windows");
#else
    GitRepositoryObjects opened;
    std::string path;
    if (!git_open_index_(repository, opened, path)) {
      return false;
    }
    if (!opened.settings->opens(GIT_FOR_EACH_REF)) {
      return git_why_("config of a value git refuses");
    }
    if (
      const auto & programs = repository.programs;
      programs != nullptr && programs->lacked() && git_names_program_(opened.settings->entries)
    ) {
      git_lacked_program_env_();  // before anything is changed: the call is asked again whole
      return false;
    }
    return GitWorkTreeReset(repository, opened, answer).run(id, path);
#endif
  }

}  // namespace fast_fs_hash

#endif
