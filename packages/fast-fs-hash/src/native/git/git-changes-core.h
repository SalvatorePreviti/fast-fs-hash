/**
 * git-changes-core.h — what git status --porcelain -z --no-renames prints, without a git process: HEAD's tree against
 * the index and the index against the work tree, at once over pool threads, and the untracked files, after those where
 * they tell which folders hold none. No answer, never a guess, where only git can tell. Keeps nothing between calls.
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
  };

  /** The environment git gives what it runs in the submodule checked out under `env`'s work tree: the repository of
   *  the `.git` there, nothing of the superproject's own. */
  inline GitEnv git_submodule_env_(GitEnv env) {
    env.gitDir = ".git";
    env.commonDir.reset();
    env.workTree.reset();
    env.indexFile.reset();
    env.objects.reset();
    env.alternates.clear();
    env.replaced = true;
    return env;
  }

  /** One call's answer. Or what one of git diff against the work tree is made from (GitWorkDiff): then a tree stands in
   *  HEAD's place, what the index changes of it is kept as records, and the letters are those below too. */
  class GitChanges : NonCopyable {
   public:
    static constexpr char TOUCHED = 't';  // the index's content under another stat
    static constexpr char INSIDE = 'm';  // a submodule at the index's commit, with changes of its own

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
      diff_(
        tree != nullptr ? *tree
                        : GitDiffOptions{
                            .side = GitDiffSide::INDEX,
                            .format = GIT_DIFF_NAME_STATUS,
                            .everything = options.everything,
                            .folders = options.folders,
                          }
      ),
      others_{
        .directory = options.untracked == GIT_UNTRACKED_NORMAL,
        .empty = false,
        .everything = options.everything,
        .folders = options.folders,
      },
      walk_(repository, others_, &pool) {}

    /** The answer into `out`; false where only git can tell. */
    bool run(std::string & out) {
      if (!this->gather()) {
        return false;
      }
      this->write_(out);
      return true;
    }

    /** All the answer is made from; false where only git can tell. */
    bool gather() {
      if (!this->read_()) {
        return false;
      }
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{}});
      if (this->failed_.load(std::memory_order_relaxed) || !this->submodules_()) {
        return false;
      }
      if (this->full_) {
        this->full_->settle();
        if (!this->walk_.list(&*this->full_, this->untracked_)) {
          return false;
        }
      }
      return true;
    }

    /** HEAD's commit in hex, once run; empty before its first one. */
    const std::string & head() const noexcept { return this->diff_.from; }

    // Once gathered.
    GitRepositoryObjects & objects() noexcept { return this->objects_; }
    /** The index's entries asked for, and the letter of each. */
    const std::vector<uint32_t> & asked() const noexcept { return this->asked_; }
    const std::vector<char> & letters() const noexcept { return this->letters_; }
    const GitDiffRecords & staged() const noexcept { return this->records_; }
    std::string_view untracked() const noexcept { return this->untracked_; }
    /** For one thread of a crew, and one crew at a time. */
    GitEntryJudge & judge(int thread) { return this->judge_(thread); }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
      if (this->failed_.load(std::memory_order_relaxed)) {
        return;
      }
      bool told = true;
      switch (task.kind) {
        case Task::START: this->start_(); break;
        case Task::HEAD: told = this->head_(); break;
        case Task::UNTRACKED: told = this->walk_.list(nullptr, this->untracked_); break;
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

    const GitSettings & settings_() const noexcept { return *this->objects_.settings; }

    bool head_() {
      GitTreeDiff tree(this->repository_, this->objects_, this->diff_);
      return this->forDiff_ ? tree.collect(this->records_) : tree.run(this->staged_, nullptr, GitDiffConfig());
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
          }
        );
      }
      return *judge;
    }

    /** All that comes before the work tree: the settings, the index, HEAD's commit. */
    bool read_() {
      const std::shared_ptr<const GitSettings> settings = this->repository_.openWhole(GitConfigFiles::ALL);
      uint8_t unasked = GIT_UNTRACKED_NORMAL;
      if (
        settings == nullptr || !settings->hasTree() || settings->rulesConfig != GitRulesConfig::TAKEN ||
        (!this->forDiff_ && !untrackedIn_(*settings, unasked))  // git diff reads no status.*
      ) {
        return false;
      }
      this->stamp_ = git_stamp_(this->repository_.indexFile(*settings), false);
      const GitIndexTable & index = this->objects_.index;
      if (
        !this->objects_.open(this->repository_, settings) ||
        !this->objects_.readIndex(this->repository_, std::string()) ||
        !GitIndexObjects(this->objects_).expand(this->objects_.index, GitFoldersOnDisk{settings->top})
      ) {
        return false;
      }
      this->copies_.emplace(this->repository_, settings);
      if (!(this->forDiff_ ? git_diff_resolve_(this->repository_, this->objects_, this->diff_)
                           : git_head_(*settings, this->diff_.from))) {
        return false;
      }
      this->diff_.fromNothing = this->diff_.from.empty();
      this->diff_.side = GitDiffSide::INDEX;
      if (this->options_.untracked != GIT_UNTRACKED_NO) {
        if (!this->walk_.take(settings, index, *this->copies_)) {
          return false;
        }
        if (GitFullFolders::told(settings->top, settings->config.ignoreCase == 1)) {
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
        if (!this->options_.everything && !folders.hold(std::string(entry.text()), type == GIT_MODE_TYPE_GITLINK)) {
          this->open_(i);
          continue;
        }
        if (this->full_) {
          this->full_->take(i);
        }
        if (type == GIT_MODE_TYPE_GITLINK && entry.stage == 0) {
          this->links_.push_back(static_cast<uint32_t>(this->asked_.size()));
        }
        this->asked_.push_back(i);
      }
      this->letters_.assign(this->asked_.size(), ' ');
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
      tasks.push_back({.kind = Task::HEAD});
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
      std::string path = this->settings_().top + "/";
      const size_t base = path.size();
      std::string name;
      std::string found;  // on disk
      for (uint32_t i = low; i < high; ++i) {
        const GitIndexTable::Entry & entry = index.entries()[this->asked_[i]];
        if (entry.stage != 0) {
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
        if (code == GIT_STATUS_UNKNOWN) {
          return false;
        }
        if (code != GIT_STATUS_CLEAN) {
          this->letters_[i] = code == GIT_STATUS_DELETED ? 'D'
            : code == GIT_STATUS_ADDED                   ? 'A'
            : code == GIT_STATUS_RETYPED                 ? 'T'
                                                         : 'M';
        } else if (this->forDiff_ && judge.touched) {
          this->letters_[i] = TOUCHED;
        }
        if (code == GIT_STATUS_DELETED || !GitFullFolders::named(found, name)) {
          this->open_(this->asked_[i]);
        }
      }
      return true;
    }

    /** The letter of the unmerged path whose entry is asked_'s `i`th, at its first one: A for a file there, D for none.
     *  `path`: the top's in its first `base` bytes. */
    bool unmerged_(GitEntryJudge & judge, std::string & path, size_t base, uint32_t i) {
      const std::vector<GitIndexTable::Entry> & entries = this->objects_.index.entries();
      const GitIndexTable::Entry & entry = entries[this->asked_[i]];
      if ((entry.mode >> 12) == GIT_MODE_TYPE_GITLINK) {
        return false;
      }
      if (i != 0 && entries[this->asked_[i - 1]].text() == entry.text()) {
        return true;
      }
      path.replace(base, std::string::npos, entry.text());
      GitWorkStat st;
      const uint8_t code = git_status_lstat_(path, judge.folders, st, nullptr);
      this->letters_[i] = code == GIT_STATUS_DELETED ? 'D' : 'A';
      return code != GIT_STATUS_UNKNOWN;
    }

    bool submodules_() {
      for (const uint32_t i : this->links_) {
        const GitIndexTable::Entry & entry = this->objects_.index.entries()[this->asked_[i]];
        const std::string name(entry.text());
        this->open_(this->asked_[i]);
        if (
          !this->judge_(0).unchecked.holds(name, this->objects_.index.fields(entry)) &&
          !this->submodule_(this->settings_().top + "/" + name, entry, this->letters_[i])
        ) {
          return false;
        }
      }
      return true;
    }

    /** The submodule at `path`, `entry` in the index: its letter, as git status started in it makes it. */
    bool submodule_(const std::string & path, const GitIndexTable::Entry & entry, char & letter) {
      const std::string above = path.substr(0, path.rfind('/'));
      const uint8_t held = this->judge_(0).folders.read(above);
      if (held == GIT_STATUS_UNKNOWN) {
        return false;
      }
      const GitEntryKind kind = held == GIT_STATUS_DELETED ? GitEntryKind::GONE : git_entry_kind_(path);
      if (kind != GitEntryKind::GONE && kind != GitEntryKind::FILE && kind != GitEntryKind::FOLDER) {
        return false;
      }
      if (kind == GitEntryKind::FOLDER && !entry.intended() && !git_exists_(path + "/.git")) {
        return true;  // not checked out
      }
      // git diff's default, --ignore-submodules=untracked, asked for by name: then no config has a say
      if (!this->forDiff_ && !this->compared_()) {
        return false;
      }
      if (kind != GitEntryKind::FOLDER || entry.intended()) {
        letter = kind == GitEntryKind::GONE ? 'D' : entry.intended() ? 'A' : 'T';
        return true;
      }
      if (git_realpath_(above) != above) {
        return false;
      }
      GitRepository repository(path, git_submodule_env_(this->repository_.env), true);
      GitChangesOptions options{.untracked = GIT_UNTRACKED_NO};
      if (!this->forDiff_ && this->options_.untracked != GIT_UNTRACKED_NO) {
        const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL);
        if (settings == nullptr || !untrackedIn_(*settings, options.untracked)) {
          return false;
        }
      }
      const auto changes = std::make_unique<GitChanges>(repository, options, this->pool_);
      std::string inside;
      if (!changes->run(inside) || changes->head().empty()) {
        return false;
      }
      std::string commit;
      git_append_hex_(commit, entry.oid, this->objects_.oidSize);
      if (commit != changes->head()) {
        letter = 'M';
      } else if (!inside.empty()) {
        letter = this->forDiff_ ? INSIDE : 'M';
      }
      return true;
    }

    /** Whether no config has git status pass over a submodule's changes, as far as this reads it. */
    bool compared_() const {
      using namespace std::string_view_literals;
      for (const GitConfigEntry & entry : this->settings_().entries.list) {
        const std::string & key = entry.first;
        if (key == "diff.ignoresubmodules" || (key.starts_with("submodule.") && key.ends_with(".ignore"))) {
          return false;
        }
      }
      std::string text;
      if (!git_read_file_(this->settings_().top + "/.gitmodules", text)) {  // git reads the index's, else HEAD's
        return this->options_.everything && !this->objects_.index.mayHold(".gitmodules") &&
          this->staged_.find("D\0.gitmodules\0"sv) == std::string::npos;
      }
      return std::ranges::search(
               text, "ignore"sv, {}, [](char byte) {
                 return static_cast<char>(byte | 0x20);
               }
      ).empty();
    }

    /** What git status lists of a repository's untracked files when not asked; false where it may fail at the config,
     *  asked or not. */
    static bool untrackedIn_(const GitSettings & settings, uint8_t & untracked) {
      untracked = GIT_UNTRACKED_NORMAL;
      for (const auto & [key, value] : settings.entries.list) {
        if (key != "status.showuntrackedfiles") {
          continue;
        }
        if (value == "no") {
          untracked = GIT_UNTRACKED_NO;
        } else if (value == "normal") {
          untracked = GIT_UNTRACKED_NORMAL;
        } else if (value == "all") {
          untracked = GIT_UNTRACKED_ALL;
        } else {
          return false;  // a boolean too, which an older git refuses
        }
      }
      return true;
    }

    static void append_(std::string & out, char staged, char work, std::string_view name) {
      out += staged;
      out += work;
      out += ' ';
      out += name;
      out += '\0';
    }

    /** Both lists in the order of their names, then the untracked files. */
    void write_(std::string & out) const {
      const std::vector<GitIndexTable::Entry> & entries = this->objects_.index.entries();
      std::string_view staged = this->staged_;  // a letter, a NUL, a name, a NUL
      std::string_view next;  // the first's name
      const auto look = [&] {
        next = staged.empty() ? std::string_view() : staged.substr(2, staged.find('\0', 2) - 2);
      };
      const auto pass = [&] {
        staged.remove_prefix(next.size() + 3);
        look();
      };
      look();
      for (size_t i = 0; i < this->asked_.size();) {
        const GitIndexTable::Entry & entry = entries[this->asked_[i]];
        const std::string_view name = entry.text();
        for (; !staged.empty() && next < name; pass()) {
          append_(out, staged.front(), ' ', next);
        }
        const bool both = !staged.empty() && next == name;
        char first = both ? staged.front() : ' ';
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
          append_(out, first, second, name);
        }
        if (both) {
          pass();
        }
      }
      for (; !staged.empty(); pass()) {
        append_(out, staged.front(), ' ', next);
      }
      for (std::string_view left = this->untracked_; !left.empty();) {
        const std::string_view name = left.substr(0, left.find('\0'));
        append_(out, '?', '?', name);
        left.remove_prefix(name.size() + 1);
      }
    }

    GitRepository & repository_;
    const GitChangesOptions & options_;
    ThreadPool & pool_;
    const bool forDiff_;
    GitDiffOptions diff_;
    const GitUntrackedOptions others_;
    GitRepositoryObjects objects_;
    GitFileStamp stamp_;  // the index's, before it is read
    std::optional<GitIndexObjects> copies_;  // for any thread, as objects_.store is the HEAD task's alone
    GitUntrackedWalk walk_;
    std::optional<GitFullFolders> full_;  // where the volume tells which folders the walk may pass over
    std::vector<uint32_t> asked_;  // of the index's entries
    std::vector<char> letters_;  // each of asked_'s, against the work tree
    std::vector<uint32_t> links_;  // the submodules, in asked_
    Crew * crew_ = nullptr;
    std::optional<GitEntryJudge> judges_[Crew::THREADS];
    std::atomic<bool> failed_{false};
    std::string staged_;  // HEAD's tree against the index, as git diff --name-status -z prints it, or
    GitDiffRecords records_;
    std::string untracked_;
  };

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_changes_run(
    GitRepository & repository, const GitChangesOptions & options, ThreadPool * pool, std::string & out
  ) {
    return pool != nullptr && GitChanges(repository, options, *pool).run(out);
  }

}  // namespace fast_fs_hash

#endif
