/**
 * git-work-diff-core.h — git diff against the work tree, of a tree or the index: what the index and the disk change,
 * put together by name, only those files read; and git status' renames there. No answer, never a guess, where only git
 * can tell.
 */

#ifndef _FAST_FS_HASH_GIT_WORK_DIFF_CORE_H
#define _FAST_FS_HASH_GIT_WORK_DIFF_CORE_H

#include "core/NonCopyable.h"
#include "core/Sha.h"
#include "core/ThreadPool.h"
#include "core/WalkCrew.h"
#include "git/GitRepository.h"
#include "git/git-changes-core.h"
#include "git/git-clean-core.h"
#include "git/git-config-files.h"
#include "git/git-diff-core.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-rename-core.h"
#include "git/git-repository-core.h"
#include "git/git-status-core.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

  /** The mode git gives the file of stat `st`; `indexed`: its index entry's, 0 for none. */
  inline uint32_t git_work_mode_(const GitWorkStat & st, uint32_t indexed, const GitConfig & config) noexcept {
    const uint32_t type = indexed >> 12;
    if (st.other) {
      return st.exec ? 0100755 : 0100644;  // whatever core.fileMode says
    }
    if (st.link) {
      return GIT_MODE_LINK;
    }
    if (type == GIT_MODE_TYPE_LINK && !config.symlinks) {
      return indexed;
    }
    if (!config.fileMode) {
      return type == GIT_MODE_TYPE_FILE ? indexed : 0100644;
    }
    return st.exec ? 0100755 : 0100644;
  }

  /** Either git diff's whole answer (run), or the renames git status finds in the work tree (pair). */
  class GitWorkDiff : NonCopyable {
   public:
    /** Some of turns_. */
    struct Task {
      uint32_t low = 0;
      uint32_t high = 0;
    };

    /** `work`: made for `options`, not yet gathered, or one of git status that gathered, of options work.diff(). */
    GitWorkDiff(GitRepository & repository, const GitDiffOptions & options, ThreadPool & pool, GitChanges & work) :
      repository_(repository), options_(options), pool_(pool), work_(work) {}

    /** The answer into `out`, `config` git diff's; false where only git can tell. */
    bool run(GitDiffAnswer & out, const GitDiffConfig & config) {
      this->config_ = git_diff_counts_(this->options_.format) ? &config : nullptr;
      this->refreshes_ = config.refreshes;
      this->work_.refreshes = config.refreshes;
      if (!this->work_.gather()) {
        return false;
      }
      if (!this->findRetaken_()) {
        return false;
      }
      this->list_();
      if (this->options_.submodules == GitSubmoduleIgnore::ALL) {
        this->dropLinks_();
      }
      if (!this->readFiles_(Step::COMPARE, this->filesOf_(false)) || !this->name_()) {
        return false;
      }
      this->settle_();
      const bool told = git_diff_write_(
        this->repository_,
        this->work_.objects(),
        this->options_,
        config,
        this->changes_,
        this->reader_(),
        [this](std::span<const uint32_t> written) {
          return this->count_(written);
        },
        &this->pool_,
        out
      );
      out.nested = std::move(this->nested_);
      return told && this->openUnread_() && !(this->dropped_.load(std::memory_order_relaxed) && this->refreshFails_());
    }

    /** Whether run() failed at a file that was another than when it was first asked: a new run may tell. */
    bool moved() const noexcept { return this->moved_.load(std::memory_order_relaxed); }

    /** Tells work_, of git status, which files the disk has in another's place; false where only git can tell. */
    bool pair() {
      if (this->options_.detect == GitDetect::NONE) {
        return true;
      }
      if (!this->listPairable_()) {
        return false;
      }
      if (!this->pairs_()) {
        return true;
      }
      if (!this->readFiles_(Step::COMPARE, this->filesOf_(false)) || !this->name_()) {
        return false;
      }
      const std::vector<GitIndexTable::Entry> & entries = this->work_.objects().index.entries();
      for (size_t i = 0; i < this->changes_.list.size(); ++i) {
        GitDiffRecord & record = this->changes_.list[i];
        if (record.status == 'A' && entries[this->work_.asked()[this->places_[i]]].stage != 0) {
          record.status = 'U';  // it takes a deleted file as an added one does, and is told as unmerged
        }
      }
      const bool unread = this->work_.judge(0).refuses();
      if (!git_diff_renames_(
            this->repository_, this->work_.objects(), this->options_, unread, this->changes_, this->reader_()
          )) {
        return false;
      }
      for (size_t i = 0; i < this->changes_.list.size(); ++i) {
        const GitDiffRecord & record = this->changes_.list[i];
        if (record.moved) {
          this->work_.pass(this->places_[i]);
        } else if (record.status == 'R' || record.status == 'C') {
          this->work_.pair(this->places_[i], this->places_[record.source], record.status);
        }
      }
      return true;
    }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
      const GitDamageScope scope(this->damage_);  // a helper thread's reads report to the call
      if (task.high - task.low > FILES_AT_ONCE) {
        std::vector<Task> tasks;
        for (uint32_t low = task.low; low < task.high; low += FILES_AT_ONCE) {
          tasks.push_back({.low = low, .high = std::min(low + FILES_AT_ONCE, task.high)});
        }
        this->crew_->push(tasks);
        return;
      }
      GitEntryJudge & judge = this->work_.judge(thread);
      for (uint32_t i = task.low; i < task.high && !this->failed_.load(std::memory_order_relaxed); ++i) {
        if (this->readSettled_(judge, this->files_[this->turns_[i]])) {
          continue;
        }
        if (judge.deferred) {
          const std::scoped_lock lock(this->readLock_);
          this->later_.push_back(i);
        } else {
          this->failed_.store(true, std::memory_order_relaxed);
        }
      }
    }

   private:
    static constexpr uint32_t FILES_AT_ONCE = 16;

    using Crew = WalkCrew<GitWorkDiff, Task, 5>;

    /** What git reads the files for, one after the other, each in an order of its own: a filter's program is asked in
     *  that order, as it may give up at one for all after it. */
    enum class Step : uint8_t {
      COMPARE,  // each file's mode; of one mode with the old side, what it holds
      NAME,  // the added files' ids, to find renames
      COUNT,  // the lines of those written
      OPEN,  // of those, the ones unread_ still has once all are counted
    };

    /** A change whose new side is a file on disk. */
    struct File {
      uint32_t record;
      uint32_t mode;  // its index entry's, 0 for none
      bool compared;  // the old side's content may be its own: then it is no change
      bool lost;  // git fails to read that side
      bool counted = false;  // its content is read: its count asks nothing more of it
      bool stored = false;  // its entry's blob is its content: only what git knows of it is asked
    };

    const GitSettings & settings_() { return *this->work_.objects().settings; }

    /** Whether git reads another object for `oid`, or fails to. */
    bool replaced_(const uint8_t * oid) {
      GitObjectStore & store = *this->work_.objects().store;
      return !store.plain() && store.real(oid) != oid;
    }

    GitRenames::DiskReader reader_() {
      return [this](const GitDiffRecord & record, bool anew, GitObject & blob) {
        return this->readBlob_(record, anew, blob);
      };
    }

    /** The changes of git status' second letter that pair, as git diff has them: files added, unmerged paths on disk
     *  too, and deleted ones (for copies the changed ones), an unmerged path as our side of it. */
    bool listPairable_() {
      const std::vector<GitIndexTable::Entry> & entries = this->work_.objects().index.entries();
      const std::vector<uint32_t> & asked = this->work_.asked();
      const std::vector<char> & letters = this->work_.letters();
      const bool copies = this->options_.detect == GitDetect::COPIES;
      char there = ' ';  // an unmerged path's letter
      for (uint32_t i = 0; i < asked.size(); ++i) {
        const GitIndexTable::Entry & entry = entries[asked[i]];
        char letter = letters[i];
        if (entry.stage != 0) {
          if (i == 0 || entries[asked[i - 1]].text() != entry.text()) {
            if (!this->addPairable_(entry, i, there)) {
              return false;
            }
          }
          const bool link = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
          letter = entry.stage != 2 ? ' ' : link ? letter : there;
        } else if (letter == 'A') {
          if (!this->addPairable_(entry, i, there)) {
            return false;
          }
          continue;
        }
        if (letter == 'D' || (copies && letter != ' ')) {
          GitDiffRecord & record = this->add_(entry.text(), nullptr, &entry);
          record.status = letter;
          record.toMode = letter == 'D' ? 0 : entry.mode;
          this->deletes_ = true;
          this->places_.push_back(i);
        }
      }
      return true;
    }

    /** The file of `entry`, the `i`th asked for, where it is on disk; `there`: M where it is, D where it is gone, a
     *  blank where the user may not look, which git passes over. */
    bool addPairable_(const GitIndexTable::Entry & entry, uint32_t i, char & there) {
      const std::string path = watch_child_path(this->settings_().top, entry.text());
      GitWorkStat st;
      const uint8_t code = git_status_lstat_(path, this->work_.judge(0).folders, st, nullptr);
      std::string head;
      if (
        code == GIT_STATUS_UNKNOWN ||
        (code == GIT_STATUS_NESTED && !git_nested_head_(this->repository_.env, path, head))
      ) {
        return false;
      }
      there = code == GIT_STATUS_DENIED ? ' ' : code == GIT_STATUS_CLEAN || !head.empty() ? 'M' : 'D';
      if (there != 'M') {
        return true;
      }
      if (code != GIT_STATUS_CLEAN) {
        this->addMoved_(entry.text(), nullptr, nullptr);  // of no id a submodule has
      } else if (st.other) {
        GitDiffRecord & record = this->add_(entry.text(), nullptr, nullptr);  // of size 0, so empty to git
        record.toMode = git_work_mode_(st, entry.mode, this->settings_().config);
        record.status = 'A';
        record.disk = true;
        this->nameBlob_({}, record.to);
      } else {
        this->addFile_(entry.text(), nullptr, nullptr, entry.mode);
      }
      this->places_.push_back(i);
      return true;
    }

    std::string pathOf_(const GitDiffRecord & record) {
      return watch_child_path(this->settings_().top, this->changes_.nameOf(record));
    }

    /** A change of `name`, its old side that of `staged`, or (null) of `entry`, or (null) nothing. */
    GitDiffRecord & add_(std::string_view name, const GitDiffRecord * staged, const GitIndexTable::Entry * entry) {
      GitDiffRecord & record = this->changes_.add(name);
      if (staged != nullptr) {
        record.fromMode = staged->fromMode;
        std::memcpy(record.from, staged->from, GIT_OID_MAX);
      } else if (entry != nullptr) {
        record.fromMode = entry->mode;
        std::memcpy(record.from, entry->oid, this->work_.objects().oidSize);
      }
      this->adds_ = this->adds_ || record.fromMode == 0;
      return record;
    }

    void addFile_(
      std::string_view name, const GitDiffRecord * staged, const GitIndexTable::Entry * entry, uint32_t mode
    ) {
      const uint8_t * const from = this->add_(name, staged, entry).from;
      const bool replaced = this->replaced_(from);
      GitObject object;
      this->files_.push_back(
        {.record = static_cast<uint32_t>(this->changes_.list.size() - 1),
         .mode = mode,
         .compared = staged != nullptr || replaced,
         .lost = replaced && !this->work_.objects().store->readSize(from, object)}
      );
    }

    /** The untracked file `name`, told apart. One git status lists too though the user may not read it is unread. */
    void addApart_(std::string_view name) {
      const bool adds = this->adds_;
      this->addFile_(name, nullptr, nullptr, 0);
      this->adds_ = adds;  // it pairs with none, so its id is not asked for
      GitDiffRecord & record = this->changes_.list.back();
      record.apart = true;
#ifndef _WIN32  // no question there tells but opening it
      const std::string path = this->pathOf_(record);
      if (::faccessat(AT_FDCWD, path.c_str(), R_OK, AT_EACCESS) == 0 || errno != EACCES) [[likely]] {
        return;
      }
      GitWorkStat st;  // a link's own, whose target may be what is not to be read
      const uint8_t code = git_status_lstat_(path, this->work_.judge(0).folders, st, nullptr);
      const bool hidden = code == GIT_STATUS_DENIED;  // in a folder not to be entered: what it is cannot be known
      if (hidden || (code == GIT_STATUS_CLEAN && !st.link && !st.other)) {
        this->files_.pop_back();
        record.toMode = hidden ? 0100644 : git_work_mode_(st, 0, this->settings_().config);
        record.status = 'A';
        record.unread = true;
      }
#endif
    }

    void addGone_(std::string_view name, const GitDiffRecord * staged, const GitIndexTable::Entry * entry) {
      if (staged == nullptr ? entry != nullptr : staged->fromMode != 0) {
        this->add_(name, staged, entry).status = 'D';
        this->deletes_ = true;
      }
    }

    /** One whose new side git shows with no id, but for an added one once it looks for renames: then `oid`. */
    void addUnnamed_(
      std::string_view name,
      const GitDiffRecord * staged,
      const GitIndexTable::Entry * entry,
      uint32_t mode,
      const uint8_t * oid
    ) {
      GitDiffRecord & record = this->add_(name, staged, entry);
      record.toMode = mode;
      record.status = git_diff_status_(record.fromMode, mode);
      std::memcpy(record.to, oid, this->work_.objects().oidSize);
      this->unnamed_.push_back(static_cast<uint32_t>(this->changes_.list.size() - 1));
    }

    /** The id of the blob of `text` into `oid`. */
    void nameBlob_(const std::string & text, uint8_t * oid) {
      const std::string header = "blob " + std::to_string(text.size());
      Sha sha(this->work_.objects().oidSize == GIT_OID_MAX);
      sha.update(header.data(), header.size() + 1);
      sha.update(text.data(), text.size());
      sha.final(oid);
    }

    /** A submodule at another commit than the index's: git hashes the text it would print of it, of no commit; its
     *  lines are those of the commit checked out, `seen` where a look into it saw that. */
    void addMoved_(
      std::string_view name,
      const GitDiffRecord * staged,
      const GitIndexTable::Entry * entry,
      const GitLinkSeen * seen = nullptr
    ) {
      uint8_t oid[GIT_OID_MAX];
      this->nameBlob_("Subproject commit " + std::string(this->work_.objects().oidSize * 2, '0') + "\n", oid);
      this->addUnnamed_(name, staged, entry, GIT_MODE_GITLINK, oid);
      GitDiffRecord & record = this->changes_.list.back();
      record.disk = true;
      if (seen != nullptr) {
        record.toDirty = seen->dirty;
        this->heads_.emplace(name, seen->head);
      }
    }

    /** What the index has and the disk changes, or the index changes itself (`staged`). */
    void addTracked_(const GitIndexTable::Entry & entry, uint32_t at, char letter, const GitDiffRecord * staged) {
      const std::string_view name = entry.text();
      const bool link = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
      // One git add --intent-to-add made, or unmerged, stands for the file on disk alone. Of the index itself our side
      // is the old one, and so is an intent to add whose file is gone
      const bool ofIndex = this->options_.fromIndex;
      const bool alone = entry.intended() ? !(ofIndex && letter == 'D') : entry.stage != 0 && !ofIndex;
      const GitIndexTable::Entry * const old = alone ? nullptr : &entry;
      if (letter == ' ' && entry.intended()) {
        // assume-unchanged or skip-worktree: git takes the entry as it is, of the id an intent to add gave it
        GitDiffRecord & record = this->add_(name, staged, nullptr);
        record.toMode = entry.mode;
        record.status = git_diff_status_(record.fromMode, record.toMode);
        std::memcpy(record.to, entry.oid, this->work_.objects().oidSize);
      } else if (letter == 'D') {
        this->addGone_(name, staged, old);
      } else if (letter == GitChanges::NESTED) {
        this->addMoved_(name, staged, old);
      } else if ((link && letter != 'T') || letter == GitChanges::UNMOVED) {
        const GitLinkSeen * const seen = this->work_.seen(at);
        const auto same = [&] {  // unmerged, the tree's there
          return staged->fromMode == entry.mode &&
            std::memcmp(staged->from, entry.oid, this->work_.objects().oidSize) == 0;
        };
        if (letter == 'M' || entry.intended()) {
          this->addMoved_(name, staged, old, seen);
        } else if (letter == GitChanges::INSIDE || (staged == nullptr ? entry.stage != 0 : !same())) {
          GitDiffRecord & record = this->add_(name, staged, old);
          record.toMode = entry.mode;
          record.toDirty = letter == GitChanges::INSIDE;
          record.status = git_diff_status_(record.fromMode, record.toMode);
          std::memcpy(record.to, entry.oid, this->work_.objects().oidSize);
        }
      } else if (
        letter == GitChanges::TOUCHED && !this->replaced_(entry.oid) &&
        (staged == nullptr || !this->replaced_(staged->from))
      ) {
        if (staged == nullptr && this->refreshes_) {
          this->dropped_.store(true, std::memory_order_relaxed);  // git drops the pair: its stat alone changed
        }
        if (staged != nullptr || !this->refreshes_) {
          this->addUnnamed_(name, staged, old, entry.mode, entry.oid);
          if (this->config_ != nullptr) {
            const auto record = static_cast<uint32_t>(this->changes_.list.size() - 1);
            this->files_.push_back({.record = record, .mode = entry.mode, .compared = false, .lost = false});
            this->files_.back().counted = this->files_.back().stored = true;
          }
        }
      } else if (letter != ' ') {
        this->addFile_(name, staged, old, entry.mode);
        this->files_.back().compared = this->files_.back().compared || letter == GitChanges::COMPARED;
      } else if (staged != nullptr) {
        this->addStaged_(*staged);
      }
    }

    /** Of the index against the disk, the unmerged path of asked()'s from `low` to `high`: that it is, then our side of
     *  it, where it has one, as git has it for --ours. Nothing of one the user may not look at. */
    void addConflict_(uint32_t low, uint32_t high) {
      const std::vector<GitIndexTable::Entry> & entries = this->work_.objects().index.entries();
      const std::vector<uint32_t> & asked = this->work_.asked();
      uint32_t ours = low;
      while (ours < high && entries[asked[ours]].stage != 2) {
        ++ours;
      }
      // Its first stage says what git takes for there: a submodule is, with any folder
      const GitIndexTable::Entry & entry = entries[asked[low]];
      const char letter = this->work_.letters()[low];
      if (letter == GitChanges::DENIED) {
        return;
      }
      const bool link = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
      this->conflicts_.push_back(static_cast<uint32_t>(this->changes_.list.size()));
      if (letter == 'D') {
        this->add_(entry.text(), nullptr, nullptr);
      } else if (letter == GitChanges::NESTED || (link && letter != 'T' && letter != 'A')) {
        this->addMoved_(entry.text(), nullptr, nullptr);
      } else {
        this->addFile_(entry.text(), nullptr, nullptr, entry.mode);
      }
      if (ours < high && this->work_.letters()[ours] != ' ') {
        this->addTracked_(entries[asked[ours]], ours, this->work_.letters()[ours], nullptr);
      }
    }

    void addStaged_(const GitDiffRecord & staged) {
      GitDiffRecord & record = this->add_(this->work_.staged().nameOf(staged), &staged, nullptr);
      record.toMode = staged.toMode;
      record.status = staged.status;
      std::memcpy(record.to, staged.to, GIT_OID_MAX);
      this->deletes_ = this->deletes_ || staged.toMode == 0;
    }

    /** The names of `list`, a NUL after each. */
    static std::vector<std::string_view> namesOf_(std::string_view list) {
      std::vector<std::string_view> names;
      while (!list.empty()) {
        names.push_back(list.substr(0, list.find('\0')));
        list.remove_prefix(names.back().size() + 1);
      }
      return names;
    }

    /** `name`, listed as untracked, as the index would have it: a repository is listed as a folder, with a `/`. */
    static std::string_view entryOf_(std::string_view name) {
      return name.substr(0, name.size() - (name.ends_with('/') ? 1 : 0));
    }

    /** Whether each of `names` is or holds one of `untracked`, sorted, or of the index. git add refuses nearly all
     *  others (gone, ignored, beyond a link, in a submodule), and of the index's some, which change nothing here. */
    bool namesTold_(const std::vector<std::string> & names, const std::vector<std::string_view> & untracked) {
      const std::vector<GitIndexTable::Entry> & entries = this->work_.objects().index.entries();
      GitNameComposer composer(this->settings_().config.precomposeUnicode);
      return std::ranges::all_of(names, [&](std::string name) {
        if (!composer.compose(name)) {
          return false;
        }
        const bool folder = name.ends_with('/');
        name += folder ? "" : "/";
        this->work_.walked().spell(name);
        const auto below = [&](const auto & list, const auto & text) {
          const auto at = std::ranges::lower_bound(list, std::string_view(name), {}, text);
          return at != list.end() && std::invoke(text, *at).starts_with(name);
        };
        if (below(untracked, std::identity{}) || below(entries, &GitIndexTable::Entry::text)) {
          return true;
        }
        const std::string_view own = std::string_view(name).substr(0, name.size() - 1);
        const auto entry = std::ranges::lower_bound(entries, own, {}, &GitIndexTable::Entry::text);
        return (!folder && std::ranges::binary_search(untracked, own)) ||
          (entry != entries.end() && entry->text() == own && (!folder || (entry->mode >> 12) == GIT_MODE_TYPE_GITLINK));
      });
    }

    /** Into retaken_, each new file given by name but not asked for; else the names the index lost whose place such a
     *  file took, or a repository a file's (what a `/` after a name asked tells apart): git has the two as one change,
     *  asked for by what is there now. False where only git can tell. */
    bool findRetaken_() {
      const std::vector<std::string> * const names = this->work_.names();
      std::vector<std::string_view> named;
      if (names != nullptr) {
        named = namesOf_(this->work_.untracked());
        std::ranges::sort(named);  // the walk's order is that of the disk's letters
        if (!this->namesTold_(*names, named)) {
          return false;
        }
      }
      const GitDiffRecords & staged = this->work_.staged();
      const GitPathspecs * const pathspecs = this->work_.diff().asked;  // null too where they ask for everything
      if (!this->options_.untracked || (this->options_.everything && pathspecs == nullptr)) {
        return true;
      }
      GitTrackedFolders folders;
      if (
        pathspecs == nullptr &&
        !folders.read(this->options_.folders, this->work_.objects().settings->config.precomposeUnicode)
      ) {
        return false;
      }
      const auto asked = [&](const std::string & name, bool folder) {
        return pathspecs != nullptr ? pathspecs->matches(name, folder) : folders.hold(name, folder);
      };
      if (names != nullptr) {
        for (const std::string_view name : named) {
          std::string entry(entryOf_(name));
          if (!asked(entry, name.ends_with('/'))) {
            this->retaken_.insert(std::move(entry));
          }
        }
        return pathspecs == nullptr || pathspecs->told();
      }
      if (this->options_.apart) {
        return true;  // what is there now is a change of its own: list_ asks none of those
      }
      GitUntrackedOptions lost{.everything = false, .added = true, .indexed = true};
      for (const GitDiffRecord & record : staged.list) {
        std::string name(staged.nameOf(record));
        const bool other = record.fromMode != GIT_MODE_GITLINK;
        if (record.toMode == 0 && record.fromMode != 0 && !asked(name, other)) {
          lost.folders.push_back(std::move(name));
        }
      }
      std::string found;
      if (!lost.folders.empty() && !git_untracked_run(this->repository_, lost, &this->pool_, found)) {
        return false;
      }
      for (const std::string_view name : namesOf_(found)) {
        this->retaken_.emplace(entryOf_(name));
      }
      return true;
    }

    /** The changes in order, of which files_ are still to be read. */
    void list_() {
      const std::vector<GitIndexTable::Entry> & entries = this->work_.objects().index.entries();
      const std::vector<uint32_t> & asked = this->work_.asked();
      const std::vector<char> & letters = this->work_.letters();
      const GitDiffRecords & staged = this->work_.staged();
      auto nextStaged = staged.list.begin();
      const auto isStaged = [&](std::string_view name) {
        return nextStaged != staged.list.end() && staged.nameOf(*nextStaged) == name;
      };

      std::vector<std::string_view> untracked = namesOf_(this->work_.untracked());
      if (this->work_.names() != nullptr && !this->retaken_.empty()) {  // else the walk gave those asked for alone
        std::erase_if(untracked, [this](std::string_view name) {
          return this->retaken_.contains(std::string(entryOf_(name)));
        });
      }
      std::ranges::sort(untracked, {}, entryOf_);
      auto nextUntracked = untracked.begin();
      const bool apart = this->options_.apart;

      // Those the index does not have, up to `name`, or (null) all.
      const auto others = [&](const std::string_view * name) {
        for (;;) {
          const bool anyStaged = nextStaged != staged.list.end();
          const bool anyUntracked = nextUntracked != untracked.end();
          if (!anyStaged && !anyUntracked) {
            return;
          }
          const std::string_view first = anyStaged ? staged.nameOf(*nextStaged) : std::string_view();
          const std::string_view second = anyUntracked ? entryOf_(*nextUntracked) : std::string_view();
          const bool takesStaged = anyStaged && (!anyUntracked || first <= second);
          const std::string_view next = takesStaged ? first : second;
          if (name != nullptr && next >= *name) {
            return;
          }
          const GitDiffRecord * const old = takesStaged ? &*nextStaged++ : nullptr;
          if (!anyUntracked || second != next || (apart && takesStaged)) {
            if (apart || !this->retaken_.contains(std::string(next))) {
              this->addStaged_(*old);
            }
            continue;
          }
          const bool nested = nextUntracked->ends_with('/');
          if (apart && nested) {
            this->nested_.append(*nextUntracked++) += '\0';
            continue;
          }
          ++nextUntracked;
          if (nested) {
            this->addMoved_(next, old, nullptr);
          } else if (apart) {
            this->addApart_(next);
          } else {
            this->addFile_(next, old, nullptr, 0);
          }
          this->changes_.list.back().untracked = true;
        }
      };
      const bool ofIndex = this->options_.fromIndex;
      for (size_t i = 0; i < asked.size();) {
        const GitIndexTable::Entry & entry = entries[asked[i]];
        const char letter = letters[i];
        const std::string_view name = entry.text();
        others(&name);
        const bool both = isStaged(name);
        if (ofIndex && entry.stage != 0) {
          const auto low = static_cast<uint32_t>(i);
          do {
            ++i;
          } while (i < asked.size() && entries[asked[i]].text() == name);
          this->addConflict_(low, static_cast<uint32_t>(i));
          continue;
        }
        if (both || letter != ' ' || (entry.intended() && entry.stage == 0 && !ofIndex)) {
          this->addTracked_(entry, static_cast<uint32_t>(i), letter, both ? &*nextStaged : nullptr);
        }
        nextStaged += both ? 1 : 0;
        for (++i; entry.stage != 0 && i < asked.size() && entries[asked[i]].text() == name;) {
          ++i;
        }
      }
      others(nullptr);
    }

    /** Drops what list_ has of submodules, git_diff_of_links_', and has the rest alone say whether renames are looked
     *  for. */
    void dropLinks_() {
      this->adds_ = this->deletes_ = false;
      auto conflict = this->conflicts_.begin();  // not marked as unmerged yet
      for (uint32_t i = 0; i < this->changes_.list.size(); ++i) {
        GitDiffRecord & record = this->changes_.list[i];
        if (conflict != this->conflicts_.end() && *conflict == i) {
          ++conflict;
        } else if (git_diff_of_links_(record)) {
          record.status = 0;  // for settle_ to take off
          continue;
        }
        this->adds_ = this->adds_ || (record.fromMode == 0 && !record.apart);
        this->deletes_ = this->deletes_ || record.status == 'D';
      }
    }

    /** GitFilterPrograms::outlived, of `record`'s file. */
    bool outlived_(const GitDiffRecord & record) const {
      return record.cleaned != 0 && this->cleanings_[record.cleaned - 1].filtered &&
        this->work_.programs().outlived(std::string(this->changes_.nameOf(record)));
    }

    /** Whether git hashes the new side to find renames. */
    static bool isNamed_(const GitDiffRecord & record) noexcept { return record.fromMode == 0 && !record.apart; }

    /** Of files_, all, or (`added`) those isNamed_ holds of. */
    std::vector<uint32_t> filesOf_(bool added) const {
      std::vector<uint32_t> files;
      for (uint32_t i = 0; i < this->files_.size(); ++i) {
        if (!added || (!this->files_[i].stored && isNamed_(this->changes_.list[this->files_[i].record]))) {
          files.push_back(i);
        }
      }
      return files;
    }

    /** The ids of the added files, where git hashes them to find renames. */
    bool name_() { return !this->pairs_() || this->readFiles_(Step::NAME, this->filesOf_(true)); }

    /** Whether the lines of `written`, changes in the order git writes them, can be counted, the files there read. */
    bool count_(std::span<const uint32_t> written) {
      std::vector<uint32_t> files;
      this->asIs_.assign(this->changes_.list.size(), false);
      this->unread_.assign(this->changes_.list.size(), 0);
      // git hashes each file it counts (diff_fill_oid_info), read before or not: there it fails on a refused threshold
      const bool hashed = this->config_ != nullptr && !this->config_->bigFile;
      for (const uint32_t record : written) {
        const auto at = std::ranges::lower_bound(this->files_, record, {}, &File::record);
        const bool unmerged = this->changes_.list[record].status == 'U';  // git counts nothing of it
        if (
          !unmerged && at != this->files_.end() && at->record == record && (!at->counted || (hashed && !at->stored))
        ) {
          files.push_back(static_cast<uint32_t>(at - this->files_.begin()));
        }
        const GitDiffRecord & held = this->changes_.list[record];
        if (held.likened && held.disk && held.cleaned != 0) {
          this->heldAnew_.push_back({.record = record, .before = static_cast<uint32_t>(files.size())});
        }
      }
      this->readAnew_(0);
      const bool told = this->readFiles_(Step::COUNT, std::move(files));
      this->readAnew_(UINT32_MAX);
      // Once a program gave up git shows the ids of files as they are, some beside the text it had made before
      return told && !(this->patch_() && std::ranges::any_of(written, [this](uint32_t record) {
                         return this->outlived_(this->changes_.list[record]);
                       }));
    }

    /** Whether git can open the files the count asked no bytes of: it hashes those too, and fails at one it cannot. */
    bool openUnread_() {
      std::vector<uint32_t> files;
      for (uint32_t i = 0; i < this->files_.size() && !this->unread_.empty(); ++i) {
        if (this->unread_[this->files_[i].record] != 0) {
          files.push_back(i);
        }
      }
      return this->readFiles_(Step::OPEN, std::move(files));
    }

    /** Whether the user may not read a file COUNT left to the count, at which git fails: told before a program starts.
     */
    bool deniesUnread_() {
#ifdef _WIN32
      return false;  // no question there tells but opening it
#else
      return this->step_ == Step::COUNT && std::ranges::any_of(this->turns_, [this](uint32_t i) {
               const uint32_t record = this->files_[i].record;
               return this->unread_[record] != 0 &&
                 ::faccessat(AT_FDCWD, this->pathOf_(this->changes_.list[record]).c_str(), R_OK, AT_EACCESS) != 0 &&
                 errno == EACCES;
             });
#endif
    }

    /** Decides of heldAnew_ those git counts before the file of turn `turn` of the count's reads: read as they are,
     *  where the program that filtered them gave up by then. */
    void readAnew_(uint32_t turn) {
      std::erase_if(this->heldAnew_, [this, turn](const HeldAnew & held) {
        if (held.before > turn) {
          return false;
        }
        this->asIs_[held.record] = this->outlived_(this->changes_.list[held.record]);
        return true;
      });
    }

    /** `files`, of files_, read for `step` over the crew, but those a program must tell, by one thread in the order
     *  given. */
    bool readFiles_(Step step, std::vector<uint32_t> files) {
      if (files.empty()) {
        return true;
      }
      this->step_ = step;
      this->turns_ = std::move(files);
      this->later_.clear();
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{.low = 0, .high = static_cast<uint32_t>(this->turns_.size())}});
      if (this->failed_.load(std::memory_order_relaxed)) {
        return false;
      }
      std::ranges::sort(this->later_);
      if (!this->later_.empty() && this->deniesUnread_()) {
        return false;
      }
      GitEntryJudge & judge = this->work_.judge(0);
      judge.asks = true;
      const bool told = std::ranges::all_of(this->later_, [&](uint32_t i) {
        if (this->step_ == Step::COUNT) {
          this->readAnew_(i);  // git counts each file in turn, those before this one by what it had then
        }
        return this->readSettled_(judge, this->files_[this->turns_[i]]);
      });
      judge.asks = false;
      return told;
    }

    /** readFile_, again while the file moves; false with `judge.deferred` where a program is to tell it. */
    bool readSettled_(GitEntryJudge & judge, File & file) {
      for (int reads = 1;; ++reads) {
        if (this->readFile_(judge, file)) {
          return true;
        }
        if (!judge.moved || reads == GitEntryJudge::READS_MAX) {
          this->moved_.store(this->moved() || judge.moved, std::memory_order_relaxed);
          return false;
        }
      }
    }

    bool patch_() const noexcept { return git_diff_patches_(this->options_.format); }

    /** Whether git, to find renames, hashes every file added. */
    bool pairs_() const noexcept { return this->options_.detect != GitDetect::NONE && this->adds_ && this->deletes_; }

    /** What step_ asks of `file`: the new side of its record, whose status is left 0 where it is the old one. */
    bool readFile_(GitEntryJudge & judge, File & file) {
      GitDiffRecord & record = this->changes_.list[file.record];
      const std::string path = this->pathOf_(record);
      GitWorkStat st;
      const uint8_t code = git_status_lstat_(path, judge.folders, st, nullptr);
      const uint32_t mode = git_work_mode_(st, file.mode, this->settings_().config);
      // Gone, or another kind, since it was listed; what cannot be told will not be at another look
      judge.moved = code != GIT_STATUS_CLEAN ? code != GIT_STATUS_DENIED && code != GIT_STATUS_UNKNOWN
                                             : this->step_ != Step::COMPARE && mode != record.toMode;
      judge.deferred = false;
      if (code != GIT_STATUS_CLEAN || judge.moved) {
        return false;
      }
      const size_t oidSize = this->work_.objects().oidSize;
      bool converts = false;
      std::optional<GitConversion> by;  // set by the first question asked of it: a lookup takes longer than a stat
      if (this->step_ == Step::COMPARE) {
        record.seen = st.other || st.link ? 0 : st.size;
        const bool one = record.fromMode == (file.stored ? record.toMode : mode);
        if (one && this->refreshes_ && this->config_ != nullptr && !st.other && !st.link) {
          by = judge.conversion(path, st);
          const std::optional<bool> told = GitEntryJudge::converts(*by);
          if (!told) {
            return false;
          }
          converts = *told;
        }
        if (file.stored) {
          return !one || this->meet_(record, converts, st.size);
        }
        record.toMode = mode;
        record.size = st.size;
        record.disk = true;
        record.unnamed = true;
        if (st.other && one && git_is_empty_blob_(record.from, oidSize)) [[unlikely]] {
          return this->alike_(
            file, record
          );  // of no size, it is empty to git, which fails at what else it would read there
        }
        // Without the refresh git holds no pair against itself to drop a change of the stat alone: it reads none
        if (st.other || !one || !this->refreshes_ || (!file.compared && !converts)) {
          record.status = git_diff_status_(record.fromMode, mode);
          return st.other || !one || !this->refreshes_ || this->meet_(record, false, st.size);
        }
        if (file.lost) {
          return false;
        }
      } else if (st.other) [[unlikely]] {
        return false;
      }
      if (this->step_ == Step::OPEN && FfshFile::open_regular(path.c_str())) {
        return true;
      }
      if (!by && (this->step_ == Step::COUNT || st.size != 0)) {
        by = judge.conversion(path, st);
      }
      if (this->step_ == Step::COUNT && judge.hashFails(st, *by)) {
        return false;  // git hashes the file to count it (diff_fill_oid_info)
      }
      if (this->step_ == Step::COUNT && file.counted) {
        return true;  // read before: only git's hash of it was asked
      }
      // Its id shows nowhere but in a patch (one NAME gave an id to does, empty then): a file to count as it is gets
      // none, and readBlob_ alone opens it
      if (
        this->step_ == Step::COUNT && !this->patch_() && record.unnamed && !st.link && st.size != 0 &&
        GitEntryJudge::converts(*by) == false
      ) {
        record.size = st.size;
        this->unread_[file.record] = 1;
        return true;
      }
      GitEntryJudge::Blob blob;
      if (st.size == 0) {
        this->nameBlob_({}, blob.oid);  // whatever a filter makes of it
        GitEntryJudge::Blob asked;  // its count asks that all the same, and fails where it does
        if (this->step_ == Step::COUNT ? !judge.blob(path, st, *by, asked) : judge.refuses()) {
          return false;
        }
        if (this->patch_() && this->step_ == Step::COUNT && std::memcmp(asked.oid, blob.oid, oidSize) != 0) {
          return false;  // git shows the id of what the filter made, of a file it shows empty
        }
      } else if (!judge.blob(path, st, *by, blob)) {
        // git keeps a pair whose file it cannot open as changed (diff_filespec_check_stat_unmatch), to fail at a count
        if (this->step_ == Step::COMPARE && judge.unopened) {
          record.status = git_diff_status_(record.fromMode, mode);
          return true;
        }
        return false;
      }
      // git compares the contents, the old one as it reads it
      if (
        this->step_ == Step::COMPARE &&
        std::memcmp(blob.oid, this->work_.objects().store->real(record.from), oidSize) == 0
      ) {
        return this->alike_(file, record);
      }
      std::memcpy(record.to, blob.oid, oidSize);
      record.unnamed = record.unnamed && this->step_ != Step::NAME;
      record.size = blob.size;
      if (this->step_ == Step::COMPARE) {
        record.status = git_diff_status_(record.fromMode, mode);
      }
      file.counted = st.size != 0;
      return (this->step_ != Step::COMPARE || this->meet_(record, converts, blob.size)) &&
        (blob.how == GitCleaning() || this->keepCleaning_(blob.how, record));
    }

    /** What git has of `record`, its sides of one mode, once it held them against each other to drop a change of the
     *  stat alone: the new side, of `size` bytes, where it `converts`, and both where they are of one size. False where
     *  only git can tell. */
    bool meet_(GitDiffRecord & record, bool converts, uint64_t size) {
      const uint64_t big = this->config_ == nullptr ? UINT64_MAX : this->config_->bigFile.value_or(0);
      record.toKnown = converts;
      if (size <= big && (record.disk || !converts)) {
        return true;  // of that size, the old side is told by its bytes
      }
      GitObjectStore & store = *this->work_.objects().store;
      const std::scoped_lock lock(this->readLock_);
      GitObject from;
      GitObject to;
      if (!store.readSize(record.from, from)) [[unlikely]] {
        store.lost(record.from, false);
        return false;
      }
      if (!record.disk && !store.readSize(record.to, to)) [[unlikely]] {
        store.lost(record.to, false);
        return false;
      }
      record.fromKnown = from.size == (record.disk ? size : to.size);
      record.toKnown = converts || record.fromKnown;
      return true;
    }

    /** Whether git, its list written after it dropped a pair, dies refreshing the index (builtin/diff.c's
     *  refresh_index_quietly, where it takes the lock): refresh_index hashes every stat-dirty entry of the whole index,
     *  on a core.bigFileThreshold it cannot read. */
    bool refreshFails_() {
      const GitSettings & settings = this->settings_();
      if (settings.config.bigFileThreshold || !git_lockable_(this->repository_.indexFile(settings))) {
        return false;
      }
      GitEntryJudge & judge = this->work_.judge(0);
      const GitIndexTable & index = this->work_.objects().index;
      std::string path = watch_below_prefix(settings.top);
      const size_t base = path.size();
      std::string name;
      for (const GitIndexTable::Entry & entry : index.entries()) {
        if (entry.stage != 0 || (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK) {
          continue;  // refresh_index passes over these
        }
        name = entry.text();
        const GitIndexEntry fields = index.fields(entry);
        if (judge.unchecked.holds(name, fields)) {
          continue;
        }
        path.replace(base, std::string::npos, name);
        if (judge.refreshFails(path, fields)) {
          return true;
        }
      }
      return false;
    }

    /** readFile_'s answer for a file whose content is the old side's: no change, but where git keeps a pair its stat
     *  alone changed (diff.autoRefreshIndex false), one of the old side's content that git shows no id of. */
    bool alike_(File & file, GitDiffRecord & record) {
      if (this->refreshes_) {
        this->dropped_.store(true, std::memory_order_relaxed);
        return true;
      }
      record.status = git_diff_status_(record.fromMode, record.toMode);
      std::memcpy(record.to, record.from, GIT_OID_MAX);
      record.disk = false;
      file.counted = true;
      return true;
    }

    /** How `record`'s file is converted, for readBlob_; false where only git can tell. */
    bool keepCleaning_(const GitCleaning & how, GitDiffRecord & record) {
      const std::scoped_lock lock(this->readLock_);
      size_t at = 0;
      while (at < this->cleanings_.size() && this->cleanings_[at] != how) {
        ++at;
      }
      if (at == this->cleanings_.size()) {
        this->cleanings_.push_back(how);
      }
      record.cleaned = static_cast<uint16_t>(at + 1);
      return at < UINT16_MAX;
    }

    void settle_() {
      for (const uint32_t i : this->conflicts_) {
        this->changes_.list[i].status = 'U';  // read as an added one
      }
      for (const uint32_t i : this->unnamed_) {
        GitDiffRecord & record = this->changes_.list[i];
        record.unnamed = record.fromMode != 0 || !this->pairs_();
      }
      const auto none = [](const GitDiffRecord & record) noexcept {
        return record.status == 0;
      };
      std::erase_if(this->files_, [&](const File & file) {
        return none(this->changes_.list[file.record]);
      });
      uint32_t gone = 0;  // of the records before the next file's
      uint32_t at = 0;
      for (File & file : this->files_) {
        for (; at < file.record; ++at) {
          gone += none(this->changes_.list[at]) ? 1 : 0;
        }
        file.record -= gone;
      }
      std::erase_if(this->changes_.list, none);
    }

    /** The file of `record`, a link's target, still of the id it was given (of the size alone where unread_ has it); of
     *  a submodule, the text git compares, of the commit checked out there. */
    bool readBlob_(const GitDiffRecord & record, bool anew, GitObject & blob) {
      const std::string path = this->pathOf_(record);
      if ((record.toMode >> 12) == GIT_MODE_TYPE_GITLINK) {
        return this->readSubmodule_(record, path, blob);
      }
      // Read anew once git freed the text it read for its id, holding the file against others: as it is, where the
      // program that filtered it gave up since
      if (
        anew &&
        (!this->asIs_.empty() ? this->asIs_[&record - this->changes_.list.data()]
                              : record.likened && this->outlived_(record))
      ) {
        return this->readAsIs_(path, blob);
      }
      if (record.size >= SIZE_MAX) {
        return false;  // no memory holds it on 32 bits
      }
      const auto size = static_cast<size_t>(record.size);
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(size);  // one byte more: a longer content is told
      if (!bytes) {
        return false;
      }
      blob = {.bytes = bytes, .size = size, .type = GIT_OBJECT_BLOB};
      uint8_t * const unread = this->unread_.empty() ? nullptr : &this->unread_[&record - this->changes_.list.data()];
      if (unread != nullptr && *unread != 0) {
        *unread = 0;
        return this->readOnce_(path, bytes.get(), size);
      }
      if (
        record.cleaned == 0 ? !readBytes_(path, bytes.get(), size)
                            : !this->readCleaned_(record, path, bytes.get(), size)
      ) {
        // It was read once, for its id; a text not kept is gone with its program, however often it is read
        this->moved_.store(this->moved() || !this->outlived_(record), std::memory_order_relaxed);
        return false;
      }
      const size_t oidSize = this->work_.objects().oidSize;
      const std::string header = "blob " + std::to_string(size);
      Sha sha(oidSize == GIT_OID_MAX);
      sha.update(header.data(), header.size() + 1);
      sha.update(bytes.get(), size);
      uint8_t oid[GIT_OID_MAX];
      sha.final(oid);
      const bool same = std::memcmp(oid, record.to, oidSize) == 0;
      if (!same) [[unlikely]] {
        this->moved_.store(true, std::memory_order_relaxed);
      }
      return same;
    }

    /** The file `path` as git reads it anew once the program that filtered it gave up: as it is, under the id it had
     *  (a text kept from before is not read again). */
    bool readAsIs_(const std::string & path, GitObject & blob) {
      const std::scoped_lock lock(this->asIsLock_);  // the crew's judges are idle: no file is compared now
      GitEntryJudge::Blob made;
      if (!this->work_.judge(0).blobAsIs(path, made)) {
        this->moved_.store(true, std::memory_order_relaxed);  // gone or changed while read: a new run may tell
        return false;
      }
      if (made.size >= SIZE_MAX) {
        return false;  // no memory holds it on 32 bits
      }
      const auto size = static_cast<size_t>(made.size);
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(size);
      if (!bytes) {
        return false;
      }
      if (!GitCleaner(path, made.how).read(bytes.get(), size)) {
        this->moved_.store(true, std::memory_order_relaxed);  // changed since it was hashed
        return false;
      }
      blob = {.bytes = bytes, .size = size, .type = GIT_OBJECT_BLOB};
      return true;
    }

    /** The `size` bytes git makes of the file `path` of `record` into `bytes`. */
    bool readCleaned_(const GitDiffRecord & record, const std::string & path, uint8_t * bytes, size_t size) {
      const GitCleaning & how = this->cleanings_[record.cleaned - 1];
      if (!how.filtered) {
        return GitCleaner(path, how).read(bytes, size);
      }
      const std::unique_lock<std::mutex> alone = GitCleaner::alone(size);  // as GitEntryJudge holds a text
      const GitFilterPrograms::Text text =
        this->work_.programs().again(std::string(this->changes_.nameOf(record)), path);
      return text != nullptr && GitCleaner(text->view(), how).read(bytes, size);
    }

    /** The `size` bytes of the regular file `path` into `bytes`, which has one more: a longer content is told, and so
     *  is one that changed between two reads. One that cannot be read has moved only where its stat says so. */
    bool readOnce_(const std::string & path, uint8_t * bytes, size_t size) {
      const GitFileStamp before = git_stamp_(path, true);
      FfshFile file = FfshFile::open_regular(path.c_str());
      const bool whole = file && file.read_at_most(bytes, size + 1) == static_cast<int64_t>(size);
      if (whole && before.present && size <= GitEntryJudge::READ_AT_ONCE) {
        return true;
      }
      const GitFileStamp after = git_stamp_(path, true);
      if (after.size != size || after != before || after.ctime != before.ctime) {
        this->moved_.store(true, std::memory_order_relaxed);
        return false;
      }
      return whole;
    }

    /** The `size` bytes of the file `path`, a link's target for a link, into `bytes`, which has one more: a longer
     *  content is told. */
    static bool readBytes_(const std::string & path, uint8_t * bytes, size_t size) {
#ifndef _WIN32  // there GitEntryJudge::blob gives a link no id, which no read then matches
      struct stat st{};
      if (::lstat(path.c_str(), &st) != 0) {
        return false;
      }
      if (S_ISLNK(st.st_mode)) {
        return ::readlink(path.c_str(), reinterpret_cast<char *>(bytes), size + 1) == static_cast<ssize_t>(size);
      }
#endif
      FfshFile file = FfshFile::open_regular(path.c_str());
      return file && file.read_at_most(bytes, size + 1) == static_cast<int64_t>(size);
    }

    /** "Subproject commit <id>\n" of `record`'s repository at `path`, by its HEAD, as git hashes it for a line count;
     *  false where it has no commit, which git fails on. */
    bool readSubmodule_(const GitDiffRecord & record, const std::string & path, GitObject & blob) {
      const auto seen = this->heads_.find(std::string(this->changes_.nameOf(record)));
      std::string head = seen != this->heads_.end() ? seen->second : std::string();
      if (head.empty() && (!git_nested_head_(this->repository_.env, path, head) || head.empty())) {
        return false;
      }
      const std::string text = "Subproject commit " + head + "\n";
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(text.size());
      if (!bytes) {
        return false;
      }
      std::memcpy(bytes.get(), text.data(), text.size());
      blob = {.bytes = bytes, .size = text.size(), .type = GIT_OBJECT_BLOB};
      return true;
    }

    GitRepository & repository_;
    const GitDiffOptions & options_;
    ThreadPool & pool_;
    GitChanges & work_;
    GitDiffRecords changes_;
    const GitDiffConfig * config_ = nullptr;  // run()'s, where lines are counted
    bool refreshes_ = true;  // run()'s GitDiffConfig::refreshes
    std::string nested_;  // GitDiffAnswer's nested
    std::unordered_set<std::string> retaken_;  // findRetaken_'s: new files not asked for
    std::unordered_map<std::string, std::string>
      heads_;  // a moved submodule's name: what a look into it saw checked out
    std::vector<uint32_t> places_;  // each change's in work_.asked(), for pair()
    std::vector<File> files_;
    Crew * crew_ = nullptr;
    GitDamage * const damage_ = git_damage_;  // the call's, from the thread that made it
    std::vector<uint32_t> unnamed_;  // of the changes, addUnnamed_'s
    std::vector<uint32_t> conflicts_;  // of the changes, those that tell a path is unmerged
    std::mutex readLock_;  // of later_ and cleanings_, while the crew runs
    std::mutex asIsLock_;  // of judge(0), for readAsIs_ from the threads that count
    /** A file held for renames, git counting it after `before` of the count's reads. */
    struct HeldAnew {
      uint32_t record;
      uint32_t before;
    };
    std::vector<HeldAnew> heldAnew_;  // of count_, not decided yet
    std::vector<bool> asIs_;  // of count_, by record: git counts it as it is; empty before count_
    std::vector<uint8_t> unread_;  // of count_, by record: 1 where its file, of no id, is still to be read
    Step step_ = Step::COMPARE;
    std::vector<uint32_t> turns_;  // of files_, those read for step_, in git's order
    std::vector<uint32_t> later_;  // of turns_, those a filter's program is to tell
    std::vector<GitCleaning> cleanings_;  // the ways files were converted, each once: few
    bool adds_ = false;
    bool deletes_ = false;  // or has what copies are made of
    std::atomic<bool> failed_{false};
    std::atomic<bool> moved_{false};
    std::atomic<bool> dropped_{false};  // git drops a pair, its stat alone changed: it refreshes the index after
  };

  /** `run(moved)`'s answer, asked again while it fails with `moved` set, by a file that was another at each look: of
   *  READS_MAX runs at most, as one that never stays the same has no answer. */
  template <typename Run>
  bool git_while_moved_(const Run & run) {
    for (int runs = 1;; ++runs) {
      bool moved = false;
      if (run(moved)) {
        return true;
      }
      if (!moved || runs == GitEntryJudge::READS_MAX) {
        return false;
      }
    }
  }

  /** git status' answer into `out`; false where only git can tell. */
  inline bool git_changes_run(
    GitRepository & repository, const GitChangesOptions & options, ThreadPool * pool, std::string & out
  ) {
    if (pool == nullptr) {
      return false;
    }
    if (!options.renames) {
      return GitChanges(repository, options, *pool).run(out);
    }
    return git_while_moved_([&](bool & moved) {
      GitChanges work(repository, options, *pool);
      if (!work.gather()) {
        return false;
      }
      GitWorkDiff diff(repository, work.diff(), *pool, work);
      if (!diff.pair()) {
        moved = diff.moved();
        return false;
      }
      work.write(out);
      return true;
    });
  }

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_diff_run(
    GitRepository & repository, const GitDiffOptions & options, ThreadPool * pool, GitDiffAnswer & out
  ) {
    const std::optional<GitDiffConfig> config = git_diff_config_(repository, options);
    if (!config) {
      return false;
    }
    if (options.side == GitDiffSide::WORK_TREE) {
      if (pool == nullptr) {
        return false;
      }
      GitChangesOptions asked{
        .untracked = options.untracked ? GIT_UNTRACKED_ALL : GIT_UNTRACKED_NO,
        .everything = options.everything,
        .folders = options.folders,
        .pathspecs = options.pathspecs,
        .named = options.untracked && options.added.listed,
      };
      if (asked.named && !options.added.place(repository, asked.names, asked.allNamed)) {
        return false;
      }
      return git_while_moved_([&](bool & moved) {
        out = GitDiffAnswer();
        GitChanges work(repository, asked, *pool, &options);
        GitWorkDiff diff(repository, options, *pool, work);
        const bool told = diff.run(out, *config);
        moved = diff.moved();
        return told;
      });
    }
    GitRepositoryObjects objects;
    GitDiffOptions named = options;
    GitPathspecs pathspecs;
    if (
      !objects.open(repository, repository.open(GitConfigFiles::WORKTREE), config->maxTreeDepth) ||
      !git_pathspecs_(options.pathspecs, *objects.settings, repository.env.pathspecs, pathspecs, named.asked, true) ||
      !git_diff_resolve_(repository, objects, named)
    ) {
      return false;
    }
    // Outlive values, whose index reader takes the first two by reference
    const GitSettings & settings = *objects.settings;
    const bool indexed = options.side != GitDiffSide::REVISION;
    const bool tree = settings.hasTree();
    const std::string top = tree ? settings.top : std::string();
    std::optional<GitIndexObjects> copies;
    std::optional<GitAttributeValues> values;  // as tracked reads them; between two revisions git reads no index
    if (!pathspecs.attributes().empty()) {
      // A git directory apart from its work tree git reads the index's .gitattributes for: not covered. A bare one it
      // reads none of the index's for, so that is read only where a work tree is.
      if (!(tree || settings.bare()) || (indexed && tree && !objects.readIndex(repository, options.indexFile))) {
        return false;
      }
      copies.emplace(objects);
      const std::vector<std::string> & names = pathspecs.attributes();
      values.emplace(
        repository,
        settings,
        top,
        [&](const std::string & file, std::string & text) {
          return indexed && tree ? copies->copy(objects.index.copyOf(file), file, text) : GitIndexCopy::NONE;
        },
        std::vector<std::string_view>(names.begin(), names.end()),
        tree
      );
      pathspecs.judge(*values, top);
    }
    return GitTreeDiff(repository, objects, named).run(out, pool, *config) && pathspecs.told();
  }

}  // namespace fast_fs_hash

#endif
