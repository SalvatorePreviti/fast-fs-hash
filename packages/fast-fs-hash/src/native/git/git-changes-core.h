/**
 * git-changes-core.h — what git status --porcelain -z prints but for renames in the work tree (git-work-diff-core.h):
 * HEAD's tree against the index and that against the disk, at once over pool threads, and the untracked files, after
 * those where they tell which folders hold none. No answer, never a guess, where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_CHANGES_CORE_H
#define _FAST_FS_HASH_GIT_CHANGES_CORE_H

#include "core/NonCopyable.h"
#include "core/ThreadPool.h"
#include "core/WalkCrew.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-diff-core.h"
#include "git/git-files.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"
#include "git/git-repository-core.h"
#include "git/git-status-core.h"
#include "git/git-submodule-core.h"
#include "git/git-tracked-core.h"
#include "git/git-untracked-core.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // GitChangesOptions::untracked: each value's index in the JS side's GIT_UNTRACKED_MODES.
  inline constexpr uint8_t GIT_UNTRACKED_NO = 0;
  inline constexpr uint8_t GIT_UNTRACKED_NORMAL = 1;
  inline constexpr uint8_t GIT_UNTRACKED_ALL = 2;

  struct GitChangesOptions {
    uint8_t untracked = GIT_UNTRACKED_NORMAL;
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
    std::vector<std::string> pathspecs;  // as GitDiffOptions'
    bool named = false;  // for git diff: the untracked files are those of `names`, not of what is asked for above
    bool allNamed = false;  // the top is one of the names, the others kept beside it
    std::vector<std::string> names;  // from the top
    bool renames = false;  // those git status finds by the config, else none
    bool ignored = false;  // what an ignore rule matches is told too
    std::optional<GitSubmoduleIgnore> submodules;  // what of every submodule is passed over, whatever is configured
    /** A submodule's look where git looks inside only at the index's commit, in hex: at another, its HEAD alone is
     *  read. */
    std::string onlyAt;
  };

  /** What git status takes from the config. */
  struct GitStatusConfig {
    bool untracked = true;  // whether it lists the untracked files, when not asked
    GitSubmoduleIgnore ignore = GitSubmoduleIgnore::NONE;  // of any submodule
    std::optional<GitDetect> renames;  // none: as git by itself, renames
    int32_t renameLimit = -1;  // below 0: git's own
    bool unread = false;  // GitDiffConfig's
    GitOrderFile order;

    GitStatusConfig() = default;

    /** `settings`: ones opened for GIT_DECIDES_CHANGES. */
    explicit GitStatusConfig(const GitSettings & settings) {
      for (const auto & [key, value] : settings.entries.list) {
        if (key == "diff.orderfile") {
          this->order.take(value, settings.top);
        } else if (key == "status.showuntrackedfiles") {
          // A boolean since git 2.45: an older one takes "no" alone. Else `normal` or `all`
          this->untracked = git_config_truth_(value).value_or(true);
        } else if (key == "diff.ignoresubmodules") {
          this->ignore = git_submodule_ignore_(value.value_or(std::string())).value_or(GitSubmoduleIgnore::NONE);
        } else if (key == "status.renames" || (key == "diff.renames" && !this->renames)) {  // else not looked at
          this->renames = git_config_detect_(value);
        } else if (key == "status.renamelimit" || (key == "diff.renamelimit" && this->renameLimit == -1)) {
          this->renameLimit = value ? git_config_int_(*value).value_or(-1) : -1;
        }
        this->unread = this->unread || git_filter_refused_(key, value);
      }
    }
  };

  /** How git compares a submodule with its index entry. */
  struct GitSubmoduleAsk {
    GitSubmoduleIgnore ignore = GitSubmoduleIgnore::NONE;
    bool always = true;  // it looks inside one at another commit too, and fails where that fails
    bool gone = false;  // one whose folder is gone is deleted, whatever is ignored
  };

  class GitSubmoduleLook;

  /** What is checked out in a submodule: its HEAD's commit in hex, and whether it has changes of its own. */
  struct GitLinkSeen {
    std::string head;
    bool dirty = false;
  };

  /** Reads git diff --name-status -z, its first change at once. */
  struct GitStagedReader {
    explicit GitStagedReader(std::string_view text) : left_(text) { this->next(); }

    void next() {
      this->letter = this->left_.empty() ? '\0' : this->left_.front();
      if (this->letter != 0) {
        const bool renamed = this->letter == 'R' || this->letter == 'C';
        this->field_();  // the letter, then a rename's score
        this->source = renamed ? this->field_() : std::string_view();
        this->name = this->field_();
      }
    }

    char letter = 0;  // 0 past the last
    std::string_view name;
    std::string_view source;  // of a rename or a copy

   private:
    std::string_view field_() {
      const std::string_view field = this->left_.substr(0, this->left_.find('\0'));
      this->left_.remove_prefix(field.size() + 1);
      return field;
    }

    std::string_view left_;
  };

  /** One call's answer. Or what one of git diff against the work tree is made from (GitWorkDiff): then a tree stands in
   *  HEAD's place, what the index changes of it is kept as records, and the letters are those below too. */
  class GitChanges : NonCopyable {
   public:
    static constexpr char TOUCHED = 't';  // the index's content under another stat
    static constexpr char COMPARED = 'c';  // a file modified as far as GitEntryJudge::compares goes
    static constexpr char INSIDE = 'm';  // a submodule at the index's commit, with changes of its own
    static constexpr char NESTED = 'r';  // a repository with a commit in a file's place
    static constexpr char UNMOVED = 'u';  // an unmerged file's of its first entry's stat (git checkout --ours)
    static constexpr char DENIED = 'x';  // the user may not look: GitSubmoduleLook's, and of denied_()

    /** What one thread does at a time. */
    struct Task {
      enum Kind : uint8_t { START, HEAD, UNTRACKED, FOLDERS, FILES };

      Kind kind = START;
      uint32_t low = 0;
      uint32_t high = 0;
    };

    /** `tree`: git diff's options, for one against the work tree. */
    GitChanges(
      GitRepository & repository, const GitChangesOptions & options, ThreadPool & pool,
      const GitDiffOptions * tree = nullptr
    ) :
      repository_(repository),
      options_(options),
      pool_(pool),
      forDiff_(tree != nullptr),
      ofIndex_(tree != nullptr && tree->fromIndex),
      diff_(
        tree != nullptr ? *tree
                        : GitDiffOptions{
                            .side = GitDiffSide::INDEX,
                            .format = GIT_DIFF_NAME_STATUS,
                            .everything = options.everything,
                            .folders = options.folders,
                            .status = true,
                          }
      ),
      others_{
        .directory = options.untracked == GIT_UNTRACKED_NORMAL,
        .empty = false,
        .everything = options.named ? options.allNamed : options.everything,
        .folders = options.named ? options.names : options.folders,
        .matching = options.ignored,
        .added = tree != nullptr,
        .indexed = tree != nullptr && !options.named,
      },
      walk_(repository, others_, &pool) {}

    /** The answer into `out`, with no renames between the index and the work tree; false where only git can tell. */
    bool run(std::string & out) {
      if (!this->gather()) {
        return false;
      }
      this->write(out);
      return true;
    }

    /** All the answer is made from; false where only git can tell. Submodules lie in submodules to any depth, each
     * looked into by a list, as a pool thread's stack has no room for a call a level. */
    bool gather();
    bool refreshes = true;  // for git diff, before gather(): diff.autoRefreshIndex

    /** HEAD's commit in hex, once run; empty before its first one. */
    const std::string & head() const noexcept { return this->diff_.from; }
    // Once gathered.
    GitRepositoryObjects & objects() noexcept { return this->objects_; }
    /** The index's entries asked for, and the letter of each. */
    const std::vector<uint32_t> & asked() const noexcept { return this->asked_; }
    const std::vector<char> & letters() const noexcept { return this->letters_; }
    const GitDiffRecords & staged() const noexcept { return this->records_; }
    std::string_view untracked() const noexcept { return this->untracked_; }
    /** The names the untracked files are of (GitChangesOptions::named); null: of all asked for. */
    const std::vector<std::string> * names() const noexcept {
      return this->options_.named ? &this->options_.names : nullptr;
    }
    /** The index as the walk for the untracked files asked it. */
    const GitUntrackedIndex & walked() const noexcept { return this->walk_.index(); }
    /** For git diff, of the `i`th of asked(), a submodule: what is checked out there, where a look into it saw; else
     *  null. */
    const GitLinkSeen * seen(uint32_t i) const noexcept {
      const auto at = std::ranges::lower_bound(this->links_, i);
      const auto link = static_cast<size_t>(at - this->links_.begin());
      return at != this->links_.end() && *at == i && !this->seen_[link].head.empty() ? &this->seen_[link] : nullptr;
    }

    /** How its two trees are compared: HEAD's with the index. */
    const GitDiffOptions & diff() const noexcept { return this->diff_; }

    /** The `to`th of asked() is told as renamed or copied (`letter`) from the `from`th, after those before it. */
    void pair(uint32_t to, uint32_t from, char letter) {
      this->letters_[to] = letter;
      this->sources_.push_back(from);
    }
    /** The `i`th of asked() is told as no change of the work tree: it is the source of one. */
    void pass(uint32_t i) { this->letters_[i] = ' '; }

    /** git status' lines, once gathered: both lists in the order of their names, then the untracked files. */
    void write(std::string & out) const {
      const std::vector<GitIndexTable::Entry> & entries = this->objects_.index.entries();
      GitStagedReader staged(this->staged_.bytes);
      auto from = this->sources_.begin();
      for (size_t i = 0; i < this->asked_.size();) {
        const GitIndexTable::Entry & entry = entries[this->asked_[i]];
        const std::string_view name = entry.text();
        for (; staged.letter != 0 && staged.name < name; staged.next()) {
          append_(out, staged.letter, ' ', staged.name, staged.source);
        }
        const bool both = staged.letter != 0 && staged.name == name;
        char first = both ? staged.letter : ' ';
        char second = this->letters_[i++];
        if (entry.stage != 0) {
          uint32_t stages = 1U << (entry.stage - 1U);
          for (; i < this->asked_.size() && entries[this->asked_[i]].text() == name; ++i) {
            stages |= 1U << (entries[this->asked_[i]].stage - 1U);
          }
          first = UNMERGED[stages][0];
          second = UNMERGED[stages][1];
        }
        if (first != ' ' || second != ' ') {
          const bool renamed = second == 'R' || second == 'C';
          append_(
            out,
            first,
            second,
            name,
            renamed  ? entries[this->asked_[*from++]].text()
              : both ? staged.source
                     : ""
          );
        }
        if (both) {
          staged.next();
        }
      }
      for (; staged.letter != 0; staged.next()) {
        append_(out, staged.letter, ' ', staged.name, staged.source);
      }
      const auto others = [&out](std::string_view left, char letter) {
        while (!left.empty()) {
          const std::string_view name = left.substr(0, left.find('\0'));
          append_(out, letter, letter, name, {});
          left.remove_prefix(name.size() + 1);
        }
      };
      others(this->untracked_, '?');
      others(this->ignored_, '!');
    }
    GitFilterPrograms & programs() noexcept { return *this->programs_; }
    /** For one thread of a crew, and one crew at a time. */
    GitEntryJudge & judge(int thread) { return this->judge_(thread); }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
      const GitDamageScope scope(this->damage_);  // a helper thread's reads report to the call
      if (this->failed_.load(std::memory_order_relaxed)) {
        return;
      }
      bool told = true;
      switch (task.kind) {
        case Task::START: this->start_(); break;
        case Task::HEAD: told = this->head_(); break;
        case Task::UNTRACKED: told = this->walk_.list(nullptr, this->untracked_, &this->ignored_); break;
        case Task::FOLDERS: this->full_->ask(this->settings_().top, task.low, task.high); break;
        case Task::FILES: told = this->files_(this->judge_(thread), task.low, task.high); break;
      }
      if (!told) {
        this->failed_.store(true, std::memory_order_relaxed);
      }
    }

   private:
    // An unmerged entry's letters by the stages it has, the first in the lowest bit.
    static constexpr std::array<std::string_view, 8> UNMERGED{"  ", "DD", "AU", "UD", "UA", "DU", "AA", "UU"};
    static constexpr uint32_t FILES_AT_ONCE = 256;
    static constexpr uint32_t FOLDERS_AT_ONCE = 512;

    using Crew = WalkCrew<GitChanges, Task, 5>;

    /** All but the submodules, and the untracked files that wait for those. */
    bool ownEntries_() {
      if (!this->read_()) {
        return false;
      }
      if (this->elsewhere_) {
        return true;
      }
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{}});
      return !this->failed_.load(std::memory_order_relaxed) && this->filtered_();
    }

    const GitSettings & settings_() const noexcept { return *this->objects_.settings; }

    /** Whether git status, its changes gathered, takes diff.orderFile: it fails at an entry, and on the file where its
     *  two lists hold a change. */
    bool ordered_() const {
      const GitOrderFile & order = this->config_.order;
      return !order.fails && (!order.path || !this->changed_() || !order.unread());
    }

    /** Whether, once gathered, HEAD's tree against the index (git takes none before the first commit) or the index
     *  against the work tree holds a change. */
    bool changed_() const {
      const std::vector<GitIndexTable::Entry> & entries = this->objects_.index.entries();
      return (!this->staged_.bytes.empty() && !this->diff_.fromNothing) ||
        std::ranges::any_of(
               this->letters_,
               [](char letter) {
                 return letter != ' ';
               }
        ) ||
        std::ranges::any_of(this->asked_, [&entries](uint32_t i) {
               return entries[i].stage != 0;
             });
    }

    bool head_() {
      GitTreeDiff tree(this->repository_, this->objects_, this->diff_);
      return this->forDiff_ ? tree.collect(this->records_)
                            : tree.run(this->staged_, nullptr, {.unread = this->config_.unread});
    }

    GitEntryJudge & judge_(int thread) {
      std::optional<GitEntryJudge> & judge = this->judges_[static_cast<size_t>(thread)];
      if (!judge) {
        judge.emplace(
          this->repository_,
          this->settings_(),
          this->settings_().top,
          this->stamp_,
          [this](const std::string & name, std::string & text) {
            return this->copies_->copy(this->objects_.index.copyOf(name), name, text);
          },
          *this->programs_,
          *this->copies_,
          !this->forDiff_     ? GitEntryJudge::As::STATUS
            : this->refreshes ? GitEntryJudge::As::INDEX
                              : GitEntryJudge::As::UNREFRESHED
        );
      }
      return *judge;
    }

    /** All that comes before the work tree: the settings, the index, HEAD's commit. */
    bool read_() {
      if (this->options_.ignored && this->options_.untracked == GIT_UNTRACKED_NO) {
        return false;  // git refuses the two together
      }
      // git status goes to the top before it reads the config; git diff after
      const std::shared_ptr<const GitSettings> settings = this->forDiff_
        ? this->repository_.openDiffTree(GIT_DECIDES_DIFF)
        : this->repository_.openTree(GitConfigFiles::ALL, GIT_DECIDES_CHANGES);
      if (settings == nullptr || !settings->hasTree()) {
        return false;
      }
      const bool headRead =
        !this->options_.onlyAt.empty() && git_head_(*settings, this->repository_.revalidate, this->diff_.from);
      if (headRead && !this->diff_.from.empty() && this->diff_.from != this->options_.onlyAt) {
        this->elsewhere_ = true;
        return true;
      }
      if (!this->forDiff_) {  // git diff reads no status.*
        this->config_ = GitStatusConfig(*settings);
      }
      if (this->options_.renames) {
        static constexpr uint32_t LIMIT = 1000;  // git's own
        this->diff_.detect = this->config_.renames.value_or(GitDetect::RENAMES);
        this->diff_.renameLimit =
          this->config_.renameLimit < 0 ? LIMIT : static_cast<uint32_t>(this->config_.renameLimit);
      }
      const GitIndexTable & index = this->objects_.index;
      if (
        !this->objects_.open(this->repository_, settings) ||
        !this->objects_.readIndex(this->repository_, std::string()) ||
        !GitIndexObjects(this->objects_).expand(this->objects_.index, GitFoldersOnDisk{settings->top})
      ) {
        return false;
      }
      this->stamp_ = index.stamp();
      if (!git_pathspecs_(
            this->options_.pathspecs,
            *settings,
            this->repository_.env.pathspecs,
            this->pathspecs_,
            this->diff_.asked,
            true
          )) {
        return false;
      }
      this->copies_.emplace(this->repository_, settings);
      if (!this->pathspecs_.attributes().empty()) {  // of the work tree, then the index, as git status reads them
        const std::vector<std::string> & names = this->pathspecs_.attributes();
        this->values_.emplace(
          this->repository_,
          *settings,
          settings->top,
          [this](const std::string & file, std::string & text) {
            return this->copies_->copy(this->objects_.index.copyOf(file), file, text);
          },
          std::vector<std::string_view>(names.begin(), names.end())
        );
        this->pathspecs_.judge(*this->values_, settings->top);
      }
      if (
        !this->ofIndex_ &&
        !(this->forDiff_ ? git_diff_resolve_(this->repository_, this->objects_, this->diff_)
                         : headRead || git_head_(*settings, this->repository_.revalidate, this->diff_.from))
      ) {
        return false;
      }
      this->programs_.emplace(this->repository_, *settings, false);
      this->diff_.fromNothing = this->diff_.from.empty();
      this->diff_.side = GitDiffSide::INDEX;
      this->diff_.refreshed = !this->forDiff_;
      if (this->options_.untracked != GIT_UNTRACKED_NO) {
        const bool named = this->options_.named;
        if (!this->walk_.take(settings, index, *this->copies_, named ? nullptr : this->diff_.asked)) {
          return false;
        }
        // Of names it opens few folders, which costs less than to ask every folder of the index
        if (
          (!named || this->options_.allNamed) && GitFullFolders::told(settings->top, settings->config.ignoreCase == 1)
        ) {
          this->full_.emplace(this->walk_.index());
        }
      }
      return this->ask_(index.entries());
    }

    /** The entries asked for into asked_, false at one of a kind only git can tell. */
    bool ask_(const std::vector<GitIndexTable::Entry> & entries) {
      GitTrackedFolders folders;
      if (
        !this->options_.everything && !folders.read(this->options_.folders, this->settings_().config.precomposeUnicode)
      ) {
        return false;
      }
      std::optional<GitPathspecEntries> pathspecs;
      if (this->diff_.asked != nullptr) {
        pathspecs.emplace(*this->diff_.asked);
      }
      const bool everything = this->options_.everything && !pathspecs;
      const auto holds = [&](const GitIndexTable::Entry & entry, bool gitlink) {
        return pathspecs ? pathspecs->hold(entry.text(), gitlink) : folders.hold(std::string(entry.text()), gitlink);
      };
      this->asked_.reserve(entries.size());
      for (uint32_t i = 0; i < entries.size(); ++i) {
        const GitIndexTable::Entry & entry = entries[i];
        const uint32_t type = entry.mode >> 12;
        if (type == GIT_MODE_TYPE_FOLDER) [[unlikely]] {
          continue;  // not on disk
        }
        if ((entry.extended & ~0x6000U) != 0) {
          return false;  // flags no git so far writes
        }
        if (!everything && !holds(entry, type == GIT_MODE_TYPE_GITLINK)) {
          this->open_(i);
          continue;
        }
        if (this->full_) {
          this->full_->take(i);
        }
        // An unmerged one git diff compares with a tree by its first stage; the index, as git status, by ours
        const bool compared = entry.stage == 0 ||
          (this->forDiff_ && !this->ofIndex_
             ? this->asked_.empty() || entries[this->asked_.back()].text() != entry.text()
             : entry.stage == 2);
        if (type == GIT_MODE_TYPE_GITLINK && compared) {
          this->links_.push_back(static_cast<uint32_t>(this->asked_.size()));
        }
        this->asked_.push_back(i);
      }
      this->letters_.assign(this->asked_.size(), ' ');
      this->seen_.resize(this->forDiff_ ? this->links_.size() : 0);
      return true;
    }

    /** Queues all there is to do: the newest is done first, so the longest last. */
    void start_() {
      std::vector<Task> tasks;
      const auto ranges = [&tasks](Task::Kind kind, size_t count, uint32_t most) {
        for (uint32_t low = 0; low < count; low += most) {
          tasks.push_back({.kind = kind, .low = low, .high = std::min(low + most, static_cast<uint32_t>(count))});
        }
      };
      ranges(Task::FILES, this->asked_.size(), FILES_AT_ONCE);
      if (this->full_) {
        ranges(Task::FOLDERS, this->full_->size(), FOLDERS_AT_ONCE);
      }
      if (!this->ofIndex_) {
        tasks.push_back({.kind = Task::HEAD});
      }
      if (this->options_.untracked != GIT_UNTRACKED_NO && !this->full_) {
        tasks.push_back({.kind = Task::UNTRACKED});
      }
      this->crew_->push(tasks);
    }

    /** The folder holding the `entry`th of the index's is to be opened: the disk may not have that entry's name. */
    void open_(uint32_t entry) {
      if (this->full_) {
        this->full_->open(this->walk_.index().above(entry));
      }
    }

    /** asked_'s from `low` to `high` against the work tree, but for submodules. */
    bool files_(GitEntryJudge & judge, uint32_t low, uint32_t high) {
      const GitIndexTable & index = this->objects_.index;
      std::string path = watch_below_prefix(this->settings_().top);
      const size_t base = path.size();
      std::string name;
      std::string found;  // on disk
      for (uint32_t i = low; i < high; ++i) {
        const GitIndexTable::Entry & entry = index.entries()[this->asked_[i]];
        if (entry.stage != 0 && !(this->ofIndex_ && entry.stage == 2)) {
          this->open_(this->asked_[i]);
          if (this->forDiff_ && !this->unmerged_(judge, path, base, i)) {
            return false;
          }
          continue;
        }
        if ((entry.mode >> 12) == GIT_MODE_TYPE_GITLINK) {
          continue;
        }
        name = entry.text();
        const GitIndexEntry fields = index.fields(entry);
        if (judge.unchecked.holds(name, fields)) {
          this->open_(this->asked_[i]);
          continue;
        }
        path.replace(base, std::string::npos, name);
        const uint8_t code = judge.of(path, fields, this->full_ ? &found : nullptr);
        if (judge.deferred) [[unlikely]] {
          const std::scoped_lock lock(this->laterLock_);
          this->later_.push_back(i);
          continue;
        }
        if (code == GIT_STATUS_UNKNOWN || (code == GIT_STATUS_NESTED && !this->nested_(path, i))) {
          return false;
        }
        if (code != GIT_STATUS_CLEAN && code != GIT_STATUS_NESTED) {
          this->letters_[i] = code == GIT_STATUS_DELETED ? 'D'
            : code == GIT_STATUS_DENIED                  ? this->denied_(entry)
            : code == GIT_STATUS_ADDED                   ? 'A'
            : code == GIT_STATUS_RETYPED                 ? 'T'
            : this->forDiff_ && judge.compares           ? COMPARED
                                                         : 'M';
        } else if (this->forDiff_ && judge.touched) {
          this->letters_[i] = TOUCHED;
        }
        if (this->letters_[i] == 'D' || code == GIT_STATUS_DENIED || !GitFullFolders::named(found, name)) {
          this->open_(this->asked_[i]);
        }
      }
      return true;
    }

    /** later_, in the order git asks, as a program may give up at one for all after it. */
    bool filtered_() {
      if (this->later_.empty()) {
        return true;
      }
      std::ranges::sort(this->later_);
      if (this->forDiff_) {  // git goes through the tree beside the index, then through what the tree has not
        const GitDiffRecords & staged = this->records_;
        std::ranges::stable_partition(this->later_, [&](uint32_t i) {
          const std::string_view name = this->objects_.index.entries()[this->asked_[i]].text();
          const auto at = std::ranges::lower_bound(staged.list, name, {}, [&](const GitDiffRecord & record) {
            return staged.nameOf(record);
          });
          return at == staged.list.end() || staged.nameOf(*at) != name || at->fromMode != 0;
        });
      }
      GitEntryJudge & judge = this->judge_(0);
      judge.asks = true;
      bool told = std::ranges::all_of(this->later_, [&](uint32_t i) {
        return this->files_(judge, i, i + 1);
      });
      if (!this->forDiff_ && this->programs_->gaveUp()) {
        // git status, its index refreshed, compares those of the entry's stat once more.
        for (const uint32_t i : this->later_) {
          if (told && this->letters_[i] == 'M') {
            this->letters_[i] = ' ';
            told = this->files_(judge, i, i + 1);
            this->letters_[i] = judge.restatted ? 'M' : this->letters_[i];
          }
        }
      }
      judge.asks = false;
      return told;
    }

    /** The letter of `entry`, which the user may not look at: git diff against a tree finds it gone, all else passes
     *  over it, told as such where an unmerged path would be listed. */
    char denied_(const GitIndexTable::Entry & entry) const noexcept {
      return this->ofIndex_ && entry.stage != 0 ? DENIED : this->forDiff_ && !this->ofIndex_ ? 'D' : ' ';
    }

    /** The letter of asked_'s `i`th, a file's, where the folder `path` may be a repository: false where only git can
     *  tell. */
    bool nested_(const std::string & path, uint32_t i) {
      std::string head;
      if (!git_nested_head_(this->repository_.env, path, head)) {
        return false;
      }
      const GitIndexTable::Entry & entry = this->objects_.index.entries()[this->asked_[i]];
      this->letters_[i] = head.empty() ? 'D' : this->forDiff_ ? NESTED : entry.intended() ? 'A' : 'T';
      return true;
    }

    /** The letter of the unmerged path whose entry is asked_'s `i`th, at its first one: A for a file there, UNMOVED for
     *  one git takes for that entry's against a tree, D for none. `path`: the top's in its first `base` bytes. A
     *  submodule's of the index alone, NESTED for any folder there. */
    bool unmerged_(GitEntryJudge & judge, std::string & path, size_t base, uint32_t i) {
      const GitIndexTable & index = this->objects_.index;
      const std::vector<GitIndexTable::Entry> & entries = index.entries();
      const GitIndexTable::Entry & entry = entries[this->asked_[i]];
      const bool link = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
      if ((link && !this->ofIndex_) || (i != 0 && entries[this->asked_[i - 1]].text() == entry.text())) {
        return true;
      }
      path.replace(base, std::string::npos, entry.text());
      GitWorkStat st;
      const uint8_t code = git_status_lstat_(path, judge.folders, st, nullptr);
      const bool folder = link &&
        (code == GIT_STATUS_NESTED ||
         (code == GIT_STATUS_DELETED &&
          judge.folders.read(path.substr(0, watch_parent_folder_len(path))) != GIT_STATUS_DELETED &&
          git_entry_kind_(path) == GitEntryKind::FOLDER));
      const GitIndexEntry fields = index.fields(entry);
      // A merge records no stat
      const bool unmoved = !this->ofIndex_ && !link && code == GIT_STATUS_CLEAN && fields.field(2) != 0 &&
        judge.of(path, fields) == GIT_STATUS_CLEAN && !judge.touched;
      this->letters_[i] = folder     ? NESTED
        : unmoved                    ? UNMOVED
        : code == GIT_STATUS_DELETED ? 'D'
        : code == GIT_STATUS_DENIED  ? this->denied_(entry)
                                     : 'A';
      return code == GIT_STATUS_NESTED && !folder ? this->nested_(path, i) : code != GIT_STATUS_UNKNOWN;
    }

    /** Goes on with the submodules, up to one to look into, left in `look`: linkTold_ is to take what that tells. */
    bool submodules_(std::unique_ptr<GitSubmoduleLook> & look);

    /** The letter of the submodule submodules_() is at, `look`'s, which may have seen what is checked out there. */
    void linkTold_(GitSubmoduleLook & look);

    /** .gitmodules where git reads it (submodule-config.c config_from_gitmodules): what is there, else the index's,
     * else HEAD's; in conflict, none. False where git fails on it or only git can tell. */
    bool readModules_(GitModules & modules) {
      const std::string name = ".gitmodules";
      const GitIndexTable & index = this->objects_.index;
      const auto at = std::ranges::lower_bound(index.entries(), name, {}, &GitIndexTable::Entry::text);
      if (at != index.entries().end() && at->text() == name && at->stage != 0) {
        return true;
      }
      const std::string path = watch_child_path(this->settings_().top, name);
      std::string text;
      if (git_entry_kind_(path) != GitEntryKind::GONE) {
        const GitFileRead read = git_read_(path, text);
        return read == GitFileRead::READ ? modules.read(text, false)
                                         : read != GitFileRead::LARGE;  // of a folder or a lost link git warns alone
      }
      const GitIndexTable::Entry * const entry = index.copyOf(name);
      GitIndexCopy copy = this->copies_->copy(entry, name, text);
      if (entry == nullptr && !this->diff_.from.empty()) {  // one git cannot load hides HEAD's too
        uint8_t oid[GIT_OID_MAX];
        GitObject tree;
        if (!this->objects_.id(this->diff_.from, oid) || !this->objects_.store->readTree(oid, tree, oid, true, false)) {
          return false;
        }
        GitIndexTable::Entry top{};  // as a sparse index holds a folder
        top.mode = GIT_MODE_FOLDER;
        top.oid = oid;
        copy = this->copies_->copy(&top, name, text);
      }
      return copy == GitIndexCopy::NONE || (copy == GitIndexCopy::READ && modules.read(text, true));
    }

    /** `source`: a renamed one's, else empty. */
    static void append_(std::string & out, char staged, char work, std::string_view name, std::string_view source) {
      out += staged;
      out += work;
      out += ' ';
      out += name;
      out += '\0';
      if (!source.empty()) {
        out += source;
        out += '\0';
      }
    }

    GitRepository & repository_;
    const GitChangesOptions & options_;
    ThreadPool & pool_;
    const bool forDiff_;
    const bool ofIndex_;  // for one of the index, which stands in the tree's place: nothing is staged
    GitPathspecs pathspecs_;
    GitDiffOptions diff_;
    GitStatusConfig config_;  // git status'
    GitUntrackedOptions others_;
    GitRepositoryObjects objects_;
    GitFileStamp stamp_;  // the index's read (GitIndexTable::stamp)
    std::optional<GitIndexObjects> copies_;  // for any thread, as objects_.store is the HEAD task's alone
    std::optional<GitAttributeValues> values_;  // what pathspecs_' `attr:` words ask, of copies_ too
    GitUntrackedWalk walk_;
    std::optional<GitFullFolders> full_;  // where the volume tells which folders the walk may pass over
    bool elsewhere_ = false;  // HEAD is another commit than GitChangesOptions::onlyAt: nothing else read
    std::vector<uint32_t> asked_;  // of the index's entries
    std::vector<char> letters_;  // each of asked_'s, against the work tree
    std::vector<uint32_t> links_;  // the submodules, in asked_
    std::vector<GitLinkSeen> seen_;  // of links_, for git diff: what a look into each saw checked out
    size_t link_ = 0;  // of links_, the one compared
    std::optional<GitModules> modules_;  // once one is compared
    std::vector<uint32_t> sources_;  // in asked_, of each letter R and C in turn
    Crew * crew_ = nullptr;
    GitDamage * const damage_ = git_damage_;  // the call's, from the thread that made it
    std::optional<GitFilterPrograms> programs_;
    std::optional<GitEntryJudge> judges_[Crew::THREADS];
    std::mutex laterLock_;  // while the crew runs
    std::vector<uint32_t> later_;  // of asked_, the files a filter's program is to tell
    std::atomic<bool> failed_{false};
    GitDiffAnswer staged_;  // HEAD's tree against the index, as git diff --name-status -z prints it, or
    GitDiffRecords records_;
    std::string untracked_;
    std::string ignored_;  // what GitChangesOptions::ignored asks for
  };

  /** A submodule compared with its index entry: by its folder and, where that does not tell, by what git status started
   *  in it prints. */
  class GitSubmoduleLook : NonCopyable {
   public:
    enum class Told : uint8_t {
      LETTER,
      INSIDE,  // to look into: open(), then close()
      NOTHING,  // git fails on it, or only git can tell
    };

    /** `holder`: the repository it is in, which outlives it; `path`: its folder; `commit`: the index's, in hex;
     *  `intended`: by git add --intent-to-add. */
    GitSubmoduleLook(
      const GitRepository & holder, std::string path, std::string commit, bool intended, const GitSubmoduleAsk & ask
    ) :
      env_(holder.env),
      programs_(holder.programs),
      path_(std::move(path)),
      commit_(std::move(commit)),
      intended_(intended),
      ask_(ask) {}

    /** `above`: what GitStatusFolders says of the folder that holds it. */
    Told start(uint8_t above) {
      const GitEntryKind kind = above == GIT_STATUS_UNKNOWN ? GitEntryKind::UNREADABLE
        : above == GIT_STATUS_DENIED                        ? GitEntryKind::DENIED
        : above == GIT_STATUS_DELETED                       ? GitEntryKind::GONE
                                                            : git_entry_kind_(this->path_);
      const bool all = this->ask_.ignore == GitSubmoduleIgnore::ALL;
      switch (kind) {
        case GitEntryKind::FOLDER: break;
        case GitEntryKind::GONE: this->letter = all && !this->ask_.gone ? ' ' : 'D'; return Told::LETTER;
        case GitEntryKind::DENIED: this->letter = GitChanges::DENIED; return Told::LETTER;
        case GitEntryKind::FILE:
          if (this->ask_.always && this->ask_.ignore < GitSubmoduleIgnore::DIRTY && git_is_link_(this->path_)) {
            return Told::NOTHING;  // "expected submodule path not to be a symbolic link"
          }
          [[fallthrough]];
        case GitEntryKind::OTHER: this->letter = all && !this->intended_ ? ' ' : 'T'; return Told::LETTER;
        default: return Told::NOTHING;
      }
      // A .git that is neither a file nor a folder is none to git
      if (all || this->intended_ || !git_stamp_(this->path_ + "/.git", false, true).present) {
        this->letter = this->intended_ && !all ? 'A' : ' ';
        return Told::LETTER;
      }
      if (this->dirty_()) {
        return Told::INSIDE;
      }
      return this->close(false) ? Told::LETTER : Told::NOTHING;
    }

    /** git status in it, but for what the ask passes over, to gather(): null where that cannot be told. */
    GitChanges * open(ThreadPool & pool) {
      const std::string real = git_realpath_(this->path_);
      if (real.empty()) {
        return nullptr;
      }
      GitRepository & repository =
        this->repository_.emplace(real, git_submodule_env_(this->env_), true, this->programs_);
      this->options_.untracked = GIT_UNTRACKED_NO;
      // git diff looks inside only at the index's commit (match_stat_with_submodule), and resolve_gitlink_ref reads
      // HEAD without GIT_REFERENCE_BACKEND, which the status it starts there takes
      if (!this->ask_.always && !this->env_.refStorage) {
        this->options_.onlyAt = this->commit_;
      }
      if (this->ask_.ignore == GitSubmoduleIgnore::NONE) {
        const std::shared_ptr<const GitSettings> settings =
          repository.openWhole(GitConfigFiles::ALL, GIT_DECIDES_CHANGES);
        if (settings == nullptr) {
          return nullptr;
        }
        this->options_.untracked = GitStatusConfig(*settings).untracked ? GIT_UNTRACKED_NORMAL : GIT_UNTRACKED_NO;
      }
      this->changes_ = std::make_unique<GitChanges>(repository, this->options_, pool);
      return this->changes_.get();
    }

    const std::string & path() const noexcept { return this->path_; }

    /** open()'s. */
    GitChanges & changes() noexcept { return *this->changes_; }

    /** Its letter, open()'s changes gathered if `told`: false where git fails on it or only git can tell. */
    bool close(bool told) {
      if (!told && this->dirty_() && this->ask_.always) {
        return false;
      }
      std::string head;
      std::string inside;
      if (told) {
        this->changes_->write(inside);
        head = this->changes_->head();
      }
      // The git status git starts there takes GIT_REFERENCE_BACKEND, its own look at what is checked out does not
      if ((!told || this->env_.refStorage) && !git_nested_head_(this->env_, this->path_, head)) {
        return false;
      }
      if (told) {  // else whether it has changes of its own is not known
        this->seen = {.head = head, .dirty = !inside.empty()};
      }
      if (!head.empty() && head != this->commit_) {
        this->letter = 'M';
        return true;
      }
      this->letter = inside.empty() ? ' ' : GitChanges::INSIDE;
      return told || !this->dirty_();
    }

    /** Once told: a space, D, A, M, GitChanges::INSIDE or DENIED, or T for anything but a folder there. */
    char letter = ' ';
    /** What close() saw checked out, its head empty where it saw nothing. */
    GitLinkSeen seen;

   private:
    /** Whether changes inside it count. */
    bool dirty_() const noexcept { return this->ask_.ignore != GitSubmoduleIgnore::DIRTY; }

    const GitEnv & env_;  // NOLINT(cppcoreguidelines-avoid-const-or-ref-data-members): of the repository that holds it
    const std::shared_ptr<GitProgramEnv> programs_;  // the submodule's, its holder's
    std::string path_;
    std::string commit_;
    bool intended_;
    GitSubmoduleAsk ask_;
    std::optional<GitRepository> repository_;
    GitChangesOptions options_;
    std::unique_ptr<GitChanges> changes_;
  };

  inline bool GitChanges::gather() {
    std::vector<std::unique_ptr<GitSubmoduleLook>> looks;  // each into a submodule of the one before it
    GitChanges * at = this;
    bool told = this->ownEntries_();
    for (;;) {
      std::unique_ptr<GitSubmoduleLook> look;
      told = told && at->submodules_(look);
      if (look != nullptr) {
        // One whose work tree is that of a repository it lies in: git starts itself in it for ever
        const bool again = std::ranges::any_of(looks, [&](const auto & outer) {
          return outer->path() == look->path();
        });
        at = again ? nullptr : look->open(this->pool_);
        looks.push_back(std::move(look));
        told = at != nullptr && at->ownEntries_();
        continue;
      }
      if (told && at->full_) {  // the untracked files that waited
        at->full_->settle();
        told = at->walk_.list(&*at->full_, at->untracked_, &at->ignored_);
      }
      told = told && at->ordered_();  // its own level gathered whole, the letters of its submodules told
      if (looks.empty()) {
        return told && this->pathspecs_.told();
      }
      look = std::move(looks.back());
      looks.pop_back();
      at = looks.empty() ? this : &looks.back()->changes();
      told = look->close(told);
      if (told) {
        at->linkTold_(*look);
      }
    }
  }

  inline void GitChanges::linkTold_(GitSubmoduleLook & look) {
    const size_t link = this->link_++;
    const uint32_t i = this->links_[link];
    char letter = look.letter;
    const GitIndexTable::Entry & entry = this->objects_.index.entries()[this->asked_[i]];
    if (letter == DENIED) {
      letter = this->denied_(entry);
    } else if (!this->forDiff_) {
      letter = letter == INSIDE ? 'M' : letter == 'T' && entry.intended() ? 'A' : letter;
    } else {
      this->seen_[link] = std::move(look.seen);
    }
    this->letters_[i] = letter;
  }

  inline bool GitChanges::submodules_(std::unique_ptr<GitSubmoduleLook> & look) {
    while (this->link_ < this->links_.size()) {
      const uint32_t i = this->links_[this->link_];
      const GitIndexTable::Entry & entry = this->objects_.index.entries()[this->asked_[i]];
      const std::string name(entry.text());
      this->open_(this->asked_[i]);
      if (this->judge_(0).unchecked.holds(name, this->objects_.index.fields(entry))) {
        ++this->link_;
        continue;
      }
      // git diff's is asked for by name, then no config has a say
      GitSubmoduleAsk ask{
        .ignore = this->diff_.submodules, .always = git_diff_shows_(this->diff_.format), .gone = true
      };
      if (!this->forDiff_) {
        ask = {.ignore = this->options_.submodules.value_or(this->config_.ignore), .always = !entry.intended()};
        if (this->options_.untracked == GIT_UNTRACKED_NO && !this->options_.submodules) {
          ask.ignore = std::max(ask.ignore, GitSubmoduleIgnore::UNTRACKED);
        }
        if (
          !this->options_.submodules &&
          ((!this->modules_ && !this->readModules_(this->modules_.emplace())) ||
           !this->modules_->ignored(name, this->settings_().entries.list, ask.ignore))
        ) {
          return false;
        }
      }
      std::string path = watch_child_path(this->settings_().top, name);
      const uint8_t above = this->judge_(0).folders.read(path.substr(0, watch_parent_folder_len(path)));
      std::string commit;
      git_append_hex_(commit, entry.oid, this->objects_.oidSize);
      look = std::make_unique<GitSubmoduleLook>(
        this->repository_, std::move(path), std::move(commit), entry.intended(), ask
      );
      const GitSubmoduleLook::Told told = look->start(above);
      if (told == GitSubmoduleLook::Told::INSIDE) {
        return true;
      }
      if (told == GitSubmoduleLook::Told::LETTER) {
        this->linkTold_(*look);
      }
      look.reset();
      if (told == GitSubmoduleLook::Told::NOTHING) {
        return false;
      }
    }
    return true;
  }

  /** GitStatusElsewhere, as git diff --ignore-submodules=none answers it. */
  inline uint8_t git_status_elsewhere_(
    const GitRepository & repository,
    ThreadPool * pool,
    const std::string & path,
    const GitIndexEntry & entry,
    GitStatusFolders & folders,
    size_t oidSize
  ) {
    const bool intended = (entry.extended & 0x2000) != 0;
    if ((entry.mode() >> 12) != GIT_MODE_TYPE_GITLINK) {
      std::string head;
      return !git_nested_head_(repository.env, path, head) ? GIT_STATUS_UNKNOWN
        : head.empty()                                     ? GIT_STATUS_DELETED
        : intended                                         ? GIT_STATUS_ADDED
                                                           : GIT_STATUS_MODIFIED;
    }
    std::string commit;
    git_append_hex_(commit, entry.oid, oidSize);
    if (pool == nullptr) {
      return GIT_STATUS_UNKNOWN;
    }
    GitSubmoduleLook look(
      repository,
      path,
      std::move(commit),
      intended,
      GitSubmoduleAsk{.ignore = GitSubmoduleIgnore::NONE, .always = false}
    );
    GitSubmoduleLook::Told told = look.start(folders.read(path.substr(0, watch_parent_folder_len(path))));
    if (told == GitSubmoduleLook::Told::INSIDE) {
      GitChanges * const changes = look.open(*pool);
      told = look.close(changes != nullptr && changes->gather()) ? GitSubmoduleLook::Told::LETTER
                                                                 : GitSubmoduleLook::Told::NOTHING;
    }
    const char letter = look.letter;
    if (told == GitSubmoduleLook::Told::NOTHING || letter == GitChanges::DENIED) {
      return GIT_STATUS_UNKNOWN;
    }
    return letter == ' '                             ? GIT_STATUS_CLEAN
      : letter == 'D'                                ? GIT_STATUS_DELETED
      : intended && (letter == 'A' || letter == 'T') ? GIT_STATUS_ADDED
                                                     : GIT_STATUS_MODIFIED;
  }

}  // namespace fast_fs_hash

#endif
