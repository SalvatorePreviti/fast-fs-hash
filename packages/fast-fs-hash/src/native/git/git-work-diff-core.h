/**
 * git-work-diff-core.h — what changed between a tree and the work tree, as git diff lists it, without a git process:
 * what the index changes of the tree and what the disk changes of the index, put together by name, and only the files
 * of that list read. No answer, never a guess, where only git can tell.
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
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

#ifndef _WIN32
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

  class GitWorkDiff : NonCopyable {
   public:
    /** Some of files_. */
    struct Task {
      uint32_t low = 0;
      uint32_t high = 0;
    };

    GitWorkDiff(GitRepository & repository, const GitDiffOptions & options, ThreadPool & pool) :
      repository_(repository),
      options_(options),
      pool_(pool),
      asked_{
        .untracked = options.untracked ? GIT_UNTRACKED_ALL : GIT_UNTRACKED_NO,
        .everything = options.everything,
        .folders = options.folders,
      },
      work_(repository, asked_, pool, &options) {}

    /** The answer into `out`, `config` git diff's; false where only git can tell. */
    bool run(std::string & out, const GitDiffConfig & config) {
      if (!this->work_.gather()) {
        return false;
      }
      this->list_();
      if (!this->readFiles_()) {
        return false;
      }
      this->settle_();
      const auto disk = [this](const GitDiffRecord & record, GitObject & blob) {
        return this->readBlob_(record, blob);
      };
      return git_diff_write_(
        this->repository_, this->work_.objects(), this->options_, config, this->changes_, disk, &this->pool_, out
      );
    }

    /** Whether run() failed at a file that was another than when it was first asked: a new run may tell. */
    bool moved() const noexcept { return this->moved_.load(std::memory_order_relaxed); }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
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
        bool read = this->readFile_(judge, this->files_[i]);
        for (int reads = 1; !read && judge.moved && reads < GitEntryJudge::READS_MAX; ++reads) [[unlikely]] {
          read = this->readFile_(judge, this->files_[i]);
        }
        if (!read) {
          this->moved_.store(this->moved() || judge.moved, std::memory_order_relaxed);
          this->failed_.store(true, std::memory_order_relaxed);
        }
      }
    }

   private:
    static constexpr uint32_t FILES_AT_ONCE = 16;

    using Crew = WalkCrew<GitWorkDiff, Task, 5>;

    /** A change whose new side is a file on disk. */
    struct File {
      uint32_t record;
      uint32_t mode;  // its index entry's, 0 for none
      bool compared;  // the tree's content may be its own: then it is no change
    };

    const GitSettings & settings_() { return *this->work_.objects().settings; }

    std::string pathOf_(const GitDiffRecord & record) {
      return this->settings_().top + "/" + std::string(this->changes_.nameOf(record));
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
      this->add_(name, staged, entry);
      this->files_.push_back(
        {.record = static_cast<uint32_t>(this->changes_.list.size() - 1), .mode = mode, .compared = staged != nullptr}
      );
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

    /** A submodule at another commit than the index's: git hashes the text it would print of it, of no commit; its
     *  lines are those of the commit checked out. */
    void addMoved_(std::string_view name, const GitDiffRecord * staged, const GitIndexTable::Entry * entry) {
      const size_t oidSize = this->work_.objects().oidSize;
      const std::string text = "Subproject commit " + std::string(oidSize * 2, '0') + "\n";
      const std::string header = "blob " + std::to_string(text.size());
      Sha sha(oidSize == GIT_OID_MAX);
      sha.update(header.data(), header.size() + 1);
      sha.update(text.data(), text.size());
      uint8_t oid[GIT_OID_MAX];
      sha.final(oid);
      this->addUnnamed_(name, staged, entry, GIT_MODE_GITLINK, oid);
      this->changes_.list.back().disk = true;
    }

    /** What the index has and the disk changes, or the index changes itself (`staged`). */
    void addTracked_(const GitIndexTable::Entry & entry, char letter, const GitDiffRecord * staged) {
      const std::string_view name = entry.text();
      const bool link = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
      // One git add --intent-to-add made, or unmerged, stands for the file on disk alone
      const bool alone = entry.intended() || entry.stage != 0;
      const GitIndexTable::Entry * const old = alone ? nullptr : &entry;
      if (letter == 'D') {
        this->addGone_(name, staged, old);
      } else if (letter == GitChanges::NESTED) {
        this->addMoved_(name, staged, old);
      } else if (link && letter != 'T') {
        const auto same = [&] {  // unmerged, the tree's commit there
          return staged->fromMode == entry.mode &&
            std::memcmp(staged->from, entry.oid, this->work_.objects().oidSize) == 0;
        };
        if (letter == 'M' || entry.intended()) {
          this->addMoved_(name, staged, old);
        } else if (letter == GitChanges::INSIDE || (staged == nullptr ? entry.stage != 0 : !same())) {
          GitDiffRecord & record = this->add_(name, staged, old);
          record.toMode = entry.mode;
          record.status = git_diff_status_(record.fromMode, record.toMode);
          std::memcpy(record.to, entry.oid, this->work_.objects().oidSize);
        }
      } else if (letter == GitChanges::TOUCHED) {
        if (staged != nullptr) {
          this->addUnnamed_(name, staged, old, entry.mode, entry.oid);
        }
      } else if (letter != ' ') {
        this->addFile_(name, staged, old, entry.mode);
      } else if (staged != nullptr) {
        this->addStaged_(*staged);
      }
    }

    void addStaged_(const GitDiffRecord & staged) {
      GitDiffRecord & record = this->add_(this->work_.staged().nameOf(staged), &staged, nullptr);
      record.toMode = staged.toMode;
      record.status = staged.status;
      std::memcpy(record.to, staged.to, GIT_OID_MAX);
      this->deletes_ = this->deletes_ || staged.toMode == 0;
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

      std::vector<std::string_view> untracked;
      for (std::string_view left = this->work_.untracked(); !left.empty();) {
        untracked.push_back(left.substr(0, left.find('\0')));
        left.remove_prefix(untracked.back().size() + 1);
      }
      // Listed as a folder is, its name ending in `/`; a submodule's has none
      const auto nameOf = [](std::string_view name) {
        return name.substr(0, name.size() - (name.ends_with('/') ? 1 : 0));
      };
      std::ranges::sort(untracked, {}, nameOf);
      auto nextUntracked = untracked.begin();

      // Those the index does not have, up to `name`, or (null) all.
      const auto others = [&](const std::string_view * name) {
        for (;;) {
          const bool anyStaged = nextStaged != staged.list.end();
          const bool anyUntracked = nextUntracked != untracked.end();
          if (!anyStaged && !anyUntracked) {
            return;
          }
          const std::string_view first = anyStaged ? staged.nameOf(*nextStaged) : std::string_view();
          const std::string_view second = anyUntracked ? nameOf(*nextUntracked) : std::string_view();
          const bool takesStaged = anyStaged && (!anyUntracked || first <= second);
          const std::string_view next = takesStaged ? first : second;
          if (name != nullptr && next >= *name) {
            return;
          }
          const GitDiffRecord * const old = takesStaged ? &*nextStaged++ : nullptr;
          if (!anyUntracked || second != next) {
            this->addStaged_(*old);
          } else if ((nextUntracked++)->ends_with('/')) {
            this->addMoved_(next, old, nullptr);
          } else {
            this->addFile_(next, old, nullptr, 0);
          }
        }
      };
      for (size_t i = 0; i < asked.size();) {
        const GitIndexTable::Entry & entry = entries[asked[i]];
        const char letter = letters[i];
        const std::string_view name = entry.text();
        others(&name);
        const bool both = isStaged(name);
        if (both || letter != ' ') {
          this->addTracked_(entry, letter, both ? &*nextStaged : nullptr);
        }
        nextStaged += both ? 1 : 0;
        for (++i; entry.stage != 0 && i < asked.size() && entries[asked[i]].text() == name;) {
          ++i;
        }
      }
      others(nullptr);
    }

    /** files_ from the disk, over the crew. */
    bool readFiles_() {
      if (this->files_.empty()) {
        return true;
      }
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{.low = 0, .high = static_cast<uint32_t>(this->files_.size())}});
      return !this->failed_.load(std::memory_order_relaxed);
    }

    /** Whether git, to find renames, hashes every file added. */
    bool pairs_() const noexcept { return this->options_.renames && this->adds_ && this->deletes_; }

    /** The new side of `file`'s record, its id where git or the counts need it; its status is left 0 where it is the
     *  old one. */
    bool readFile_(GitEntryJudge & judge, const File & file) {
      GitDiffRecord & record = this->changes_.list[file.record];
      const std::string path = this->pathOf_(record);
      GitWorkStat st;
      judge.moved = git_status_lstat_(path, judge.folders, st, nullptr) != GIT_STATUS_CLEAN;
      if (judge.moved) {
        return false;  // gone, or another kind, since it was listed
      }
      record.toMode = git_work_mode_(st, file.mode, this->settings_().config);
      record.size = st.size;
      record.disk = true;
      const bool compared = file.compared && record.fromMode == record.toMode;
      const bool named = record.fromMode == 0 && this->pairs_();
      if (st.other) [[unlikely]] {
        if (record.fromMode == record.toMode && git_is_empty_blob_(record.from, this->work_.objects().oidSize)) {
          return true;  // of no size, it is empty to git, which fails at what else it would read there
        }
        record.status = git_diff_status_(record.fromMode, record.toMode);
        return !named && !git_diff_counts_(this->options_.format);
      }
      if (compared || named || git_diff_counts_(this->options_.format)) {
        GitEntryJudge::Blob blob;
        const size_t oidSize = this->work_.objects().oidSize;
        if (!judge.blob(path, st, blob)) {
          return false;
        }
        if (compared && std::memcmp(blob.oid, record.from, oidSize) == 0) {
          return true;
        }
        std::memcpy(record.to, blob.oid, oidSize);
        record.unnamed = !named;
        record.size = blob.size;
        if (blob.how != GitCleaning() && !this->keepCleaning_(blob.how, st.size, record)) {
          return false;
        }
      }
      record.status = git_diff_status_(record.fromMode, record.toMode);
      return true;
    }

    /** How `record`'s file of `bytes` bytes is converted, for readBlob_; false where only git can tell. */
    bool keepCleaning_(const GitCleaning & how, uint64_t bytes, GitDiffRecord & record) {
      const std::scoped_lock lock(this->cleaningsLock_);
      size_t at = 0;
      while (at < this->cleanings_.size() && this->cleanings_[at] != how) {
        ++at;
      }
      if (at == this->cleanings_.size()) {
        this->cleanings_.push_back(how);
      }
      record.cleaned = static_cast<uint16_t>(at + 1);
      // git takes a file this long for binary, whatever it becomes
      return at < UINT16_MAX && (bytes <= GIT_OBJECT_MAX || !git_diff_counts_(this->options_.format));
    }

    void settle_() {
      for (const uint32_t i : this->unnamed_) {
        GitDiffRecord & record = this->changes_.list[i];
        record.unnamed = record.fromMode != 0 || !this->pairs_();
      }
      std::erase_if(this->changes_.list, [](const GitDiffRecord & record) noexcept {
        return record.status == 0;
      });
    }

    /** The file of `record`, a link's target, still of the id it was given; of a submodule, the text git compares, of
     *  the commit checked out there. */
    bool readBlob_(const GitDiffRecord & record, GitObject & blob) {
      const std::string path = this->pathOf_(record);
      if ((record.toMode >> 12) == GIT_MODE_TYPE_GITLINK) {
        return this->readSubmodule_(path, blob);
      }
      if (record.size > GIT_OBJECT_MAX) {
        return false;
      }
      const auto size = static_cast<size_t>(record.size);
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(size);  // one byte more: a longer content is told
      if (!bytes) {
        return false;
      }
      if (
        record.cleaned == 0 ? !readBytes_(path, bytes.get(), size)
                            : !GitCleaner(path, this->cleanings_[record.cleaned - 1]).read(bytes.get(), size)
      ) {
        this->moved_.store(true, std::memory_order_relaxed);  // it was read once, for its id
        return false;
      }
      const size_t oidSize = this->work_.objects().oidSize;
      const std::string header = "blob " + std::to_string(size);
      Sha sha(oidSize == GIT_OID_MAX);
      sha.update(header.data(), header.size() + 1);
      sha.update(bytes.get(), size);
      uint8_t oid[GIT_OID_MAX];
      sha.final(oid);
      blob = {.bytes = bytes, .size = size, .type = GIT_OBJECT_BLOB};
      const bool same = std::memcmp(oid, record.to, oidSize) == 0;
      if (!same) [[unlikely]] {
        this->moved_.store(true, std::memory_order_relaxed);
      }
      return same;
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

    /** "Subproject commit <id>\n" of the repository at `path`, by its HEAD, as git hashes it for a line count; false
     *  where it has no commit, which git fails on. */
    bool readSubmodule_(const std::string & path, GitObject & blob) {
      std::string head;
      if (!git_nested_head_(this->repository_.env, path, head) || head.empty()) {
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
    const GitChangesOptions asked_;
    GitChanges work_;
    GitDiffRecords changes_;
    std::vector<File> files_;
    Crew * crew_ = nullptr;
    std::vector<uint32_t> unnamed_;  // of the changes, addUnnamed_'s
    std::mutex cleaningsLock_;  // while the crew runs
    std::vector<GitCleaning> cleanings_;  // the ways files were converted, each once: few
    bool adds_ = false;
    bool deletes_ = false;
    std::atomic<bool> failed_{false};
    std::atomic<bool> moved_{false};
  };

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_diff_run(
    GitRepository & repository, const GitDiffOptions & options, ThreadPool * pool, std::string & out
  ) {
    const std::optional<GitDiffConfig> config = git_diff_config_(repository);
    if (!config) {
      return false;
    }
    if (options.side == GitDiffSide::WORK_TREE) {
      if (pool == nullptr) {
        return false;
      }
      for (int runs = 1;; ++runs) {
        out.clear();
        GitWorkDiff diff(repository, options, *pool);
        if (diff.run(out, *config)) {
          return true;
        }
        if (!diff.moved() || runs == GitEntryJudge::READS_MAX) {
          return false;
        }
      }
    }
    GitRepositoryObjects objects;
    GitDiffOptions named = options;
    return objects.open(repository, repository.open(GitConfigFiles::WORKTREE)) && git_diff_resolve_(objects, named) &&
      GitTreeDiff(repository, objects, named).run(out, pool, *config);
  }

}  // namespace fast_fs_hash

#endif
