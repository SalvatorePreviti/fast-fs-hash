/**
 * git-search-core.h — the files whose text holds one of some strings, as git grep -l -z -F names them, without a git
 * process. A file its index entry still describes is searched in its blob, in packs mapped already: opening it costs
 * several times more. No answer, never a guess, where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_SEARCH_CORE_H
#define _FAST_FS_HASH_GIT_SEARCH_CORE_H

#include "core/WalkCrew.h"
#include "git/GitRepository.h"
#include "git/git-damage.h"
#include "git/git-diff-core.h"
#include "git/git-filter-core.h"
#include "git/git-history-core.h"
#include "git/git-ignored-core.h"
#include "git/git-limits.h"
#include "git/git-lines-core.h"
#include "git/git-objects-core.h"
#include "git/git-pathspec-core.h"
#include "git/git-repository-core.h"
#include "git/git-status-core.h"
#include "git/git-untracked-core.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  struct GitSearchOptions {
    std::vector<std::string> texts;  // any of them; one of several lines is as many texts, as git takes it
    bool index = false;  // the index's content alone
    bool untracked = false;
    bool words = false;
    bool ignoreCase = false;
    bool binary = true;  // false: those git takes for binary are left out
    const volatile uint8_t * stop = nullptr;  // not 0: the answer is not wanted any more
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
    std::vector<std::string> pathspecs;  // in place of `folders`
  };

  /** GitIndexTable::expand's `wants`, of every folder. */
  struct GitIndexEvery {
    constexpr bool operator()(std::string_view /*folder*/) const noexcept { return true; }
  };

  /** One text to look for in others. */
  class GitSearchText {
   public:
    GitSearchText(std::string_view text, bool ignoreCase, bool words) :
      text_(text), folds_(text.size(), 0), words_(words) {
      size_t rarest = 0;
      for (size_t i = 0; i < this->text_.size(); ++i) {
        const auto low = static_cast<char>(this->text_[i] | 0x20);
        if (ignoreCase && low >= 'a' && low <= 'z') {
          this->text_[i] = low;
          this->folds_[i] = 0x20;
        }
        // Source text's bytes, the most frequent first: one that is not among them is rare
        static constexpr std::string_view FREQUENT =
          " etaoinsrlcdu.mphfgbyvwk(){}=,;:'\"/-_TSxACEIPDFRMLNBOGqzjUVHXWKYZJQ";
        const size_t rarity = FREQUENT.find(this->text_[i]);  // npos the rarest
        if (i == 0 || rarity > rarest) {
          rarest = rarity;
          this->one_ = i;
        }
      }
      this->two_ = this->one_ == 0 && !this->text_.empty() ? this->text_.size() - 1 : 0;
    }

    size_t size() const noexcept { return this->text_.size(); }

    /** Whether `text` holds it. `begins`, `ends`: whether `text` does with the file's; else what a word there touches
     *  is not known, and it is not found. */
    bool in(std::string_view text, bool begins, bool ends) const noexcept {
      const size_t length = this->text_.size();
      if (length == 0) {
        return !this->words_ && !text.empty();  // in each line
      }
      if (text.size() < length) {
        return false;
      }
      const auto * const bytes = reinterpret_cast<const uint8_t *>(text.data());
      const size_t starts = text.size() - length + 1;
      const auto one = static_cast<uint8_t>(this->text_[this->one_]);
      const auto two = static_cast<uint8_t>(this->text_[this->two_]);
      const uint8_t foldOne = this->folds_[this->one_];
      const uint8_t foldTwo = this->folds_[this->two_];
      size_t at = 0;
      for (; at + BLOCK <= starts; at += BLOCK) {
        const uint8_t * const ones = bytes + at + this->one_;
        const uint8_t * const twos = bytes + at + this->two_;
        uint8_t any = 0;
        for (size_t i = 0; i < BLOCK; ++i) {  // vectorized
          any |= static_cast<uint8_t>(((ones[i] | foldOne) == one) & ((twos[i] | foldTwo) == two));
        }
        if (any != 0 && this->among_(text, at, at + BLOCK, begins, ends)) {
          return true;
        }
      }
      return this->among_(text, at, starts, begins, ends);
    }

   private:
    static constexpr size_t BLOCK = 64;

    /** Whether git takes `c` for one of a word's: ASCII alone. */
    static bool word_(char c) noexcept {
      const auto low = static_cast<char>(c | 0x20);
      return (low >= 'a' && low <= 'z') || (c >= '0' && c <= '9') || c == '_';
    }

    /** Whether it starts in `text` from `at` on, before `end`. */
    bool among_(std::string_view text, size_t at, size_t end, bool begins, bool ends) const noexcept {
      const size_t length = this->text_.size();
      for (; at < end; ++at) {
        size_t same = 0;
        while (same < length && static_cast<char>(text[at + same] | this->folds_[same]) == this->text_[same]) {
          ++same;
        }
        if (same != length) {
          continue;
        }
        const size_t after = at + length;
        if (
          !this->words_ ||
          ((at == 0 ? begins : !word_(text[at - 1])) && (after == text.size() ? ends : !word_(text[after])))
        ) {
          return true;
        }
      }
      return false;
    }

    std::string text_;
    std::vector<char> folds_;  // the bit a byte's case is told by, where it does not count; else 0
    bool words_;
    size_t one_ = 0;  // its rarest byte, and another: looked for before the rest
    size_t two_ = 0;
  };

  /** One call's search. */
  class GitSearch : NonCopyable {
   public:
    /** Some of files_. */
    struct Task {
      uint32_t low = 0;
      uint32_t high = 0;
    };

    GitSearch(GitRepository & repository, const GitSearchOptions & options, ThreadPool & pool) :
      repository_(repository), options_(options), pool_(pool) {}

    /** The names into `out`, each ended by NUL, in git's order; false where only git can tell, or once stopped. */
    bool run(std::string & out) {
      if (!this->texts_() || !this->open_() || !this->list_()) {
        return false;
      }
      if (!this->search_() || !this->judgeBinary_()) {
        return false;
      }
      std::vector<std::string_view> found;
      for (const File & file : this->files_) {
        if (file.found == Found::YES) {
          found.push_back(file.name);
        }
      }
      if (this->options_.untracked && !this->dropIgnored_(found)) {
        return false;
      }
      std::ranges::sort(found);
      for (const std::string_view name : found) {
        out.append(name).append(1, '\0');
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
      std::optional<Reader> & reader = this->readers_[static_cast<size_t>(thread)];
      if (!reader) {
        reader.emplace(*this);
      }
      for (uint32_t i = task.low; i < task.high && !this->failed_.load(std::memory_order_relaxed); ++i) {
        if (this->stopped_() || !this->searchFile_(*reader, this->files_[i])) {
          this->failed_.store(true, std::memory_order_relaxed);
        }
      }
    }

   private:
    using Crew = WalkCrew<GitSearch, Task, 5>;
    using Content = GitRenames::Content;

    static constexpr uint32_t FILES_AT_ONCE = 32;
    static constexpr size_t PIECE = size_t{256} << 10;  // of a file read from the disk

    enum class Found : uint8_t {
      NO,
      YES,
      BINARY,  // not looked for: its content is binary, which its attributes may deny
    };

    struct File {
      std::string_view name;
      const GitIndexTable::Entry * entry;  // null: untracked
      Found found = Found::NO;
      bool text = false;  // whatever its content, no binary one
    };

    /** One thread's. */
    struct Reader {
      explicit Reader(GitSearch & search) :
        judge(
          search.repository_,
          search.settings_(),
          search.settings_().top,
          search.objects_.index.stamp(),
          [&search](const std::string & name, std::string & text) {
            return search.copies_->copy(search.objects_.index.copyOf(name), name, text);
          },
          *search.programs_,
          *search.copies_,
          GitEntryJudge::As::INDEX
        ),
        objects(search.objects_.oidSize, search.bases_, git_size_limit_(GIT_LIMIT_THREAD_OBJECT)),
        path(watch_below_prefix(search.settings_().top)),
        base(path.size()) {}

      GitEntryJudge judge;
      GitObjectReader objects;
      std::string path;  // a file's, below the top's `base` bytes
      size_t base;
      std::string piece;
    };

    const GitSettings & settings_() const noexcept { return *this->objects_.settings; }

    bool stopped_() const noexcept { return this->options_.stop != nullptr && *this->options_.stop != 0; }

    /** The texts asked for; false for a case only git can fold, by its locale. */
    bool texts_() {
      for (const std::string & text : this->options_.texts) {
        if (this->options_.ignoreCase && !git_is_ascii_(text)) {
          return false;
        }
        for (size_t at = 0;;) {
          const size_t end = std::min(text.find('\n', at), text.size());
          const std::string_view line = std::string_view(text).substr(at, end - at);
          this->sought_.emplace_back(line, this->options_.ignoreCase, this->options_.words);
          this->longest_ = std::max(this->longest_, line.size());
          if (end == text.size()) {
            break;
          }
          at = end + 1;
        }
      }
      return true;
    }

    /** The settings, the index and what reads the objects. */
    bool open_() {
      const bool indexed = this->options_.index;
      if (indexed && this->options_.untracked) {
        return false;  // git refuses the two together
      }
      const std::shared_ptr<const GitSettings> settings = indexed
        ? this->repository_.openWhole(GitConfigFiles::ALL, GIT_DECIDES_FILES)
        : this->repository_.openTree(GitConfigFiles::ALL, GIT_DECIDES_CHANGES);
      if (
        settings == nullptr || (!indexed && !settings->hasTree()) ||
        !this->objects_.open(this->repository_, settings) || !this->objects_.readIndex(this->repository_, std::string())
      ) {
        return false;
      }
      GitIndexObjects objects(this->objects_);
      if (!(indexed ? objects.expand(this->objects_.index, GitIndexEvery{})
                    : objects.expand(this->objects_.index, GitFoldersOnDisk{settings->top}))) {
        return false;
      }
      this->copies_.emplace(this->repository_, settings);
      this->programs_.emplace(this->repository_, *settings, false);
      return true;
    }

    /** The files to search into files_. */
    bool list_() {
      const GitSettings & settings = this->settings_();
      GitTrackedFolders folders;
      GitPathspecs specs;
      const GitPathspecs * pathspecs = nullptr;
      if (
        !folders.read(this->options_.folders, settings.config.precomposeUnicode) ||
        !git_pathspecs_(this->options_.pathspecs, settings, this->repository_.env.pathspecs, specs, pathspecs)
      ) {
        return false;
      }
      std::optional<GitPathspecEntries> asked;
      if (pathspecs != nullptr) {
        asked.emplace(*pathspecs);
      }
      const std::vector<GitIndexTable::Entry> & entries = this->objects_.index.entries();
      this->files_.reserve(entries.size());
      for (const GitIndexTable::Entry & entry : entries) {
        const std::string_view name = entry.text();
        const bool gitlink = (entry.mode >> 12) == GIT_MODE_TYPE_GITLINK;
        if (
          (!gitlink && (entry.mode >> 12) != GIT_MODE_TYPE_FILE) ||
          !(asked ? asked->hold(name, gitlink) : this->options_.everything || folders.hold(name, gitlink))
        ) {
          continue;
        }
        if (gitlink) {
          if (this->recurses_() || (this->options_.untracked && this->walked_(name))) {
            return false;
          }
        } else if (entry.stage == 0) {
          this->files_.push_back({.name = name, .entry = &entry});
        } else if (!this->options_.index && (this->files_.empty() || this->files_.back().name != name)) {
          this->files_.push_back({.name = name, .entry = &entry});  // unmerged: once, from the disk
        }
      }
      if (this->options_.untracked) {
        const GitUntrackedOptions others{
          .everything = this->options_.everything,
          .folders = this->options_.folders,
          .pathspecs = this->options_.pathspecs,
        };
        if (this->stopped_() || !git_untracked_run(this->repository_, others, &this->pool_, this->untracked_)) {
          return false;
        }
        for (std::string_view left = this->untracked_; !left.empty();) {
          const std::string_view name = left.substr(0, left.find('\0'));
          if (!name.ends_with('/')) {  // a repository in this one
            this->files_.push_back({.name = name, .entry = nullptr});
          }
          left.remove_prefix(name.size() + 1);
        }
      }
      return true;
    }

    /** Whether git, walking the disk, goes on into the submodule `name`: files are there, and no repository. */
    bool walked_(std::string_view name) const {
      bool files = false;
      bool repository = false;
      const std::string folder = watch_below_prefix(this->settings_().top).append(name);
      git_list_names_(folder, [&](std::string_view entry) {
        repository = repository || entry == ".git";
        files = files || (entry != "." && entry != "..");
      });
      return files && !repository;
    }

    /** Whether git searches the submodules too: submodule.recurse, by the last one set. */
    bool recurses_() {
      if (!this->recursing_) {
        this->recursing_ = false;
        for (const auto & [key, value] : this->settings_().entries.list) {
          if (key == "submodule.recurse") {
            this->recursing_ = git_config_truth_(value).value_or(true);  // git fails on what is no truth
          }
        }
      }
      return *this->recursing_;
    }

    /** Searches files_; false where one only git can tell, or once stopped. */
    bool search_() {
      if (this->files_.empty()) {
        return true;
      }
      GitObjectStore & store = *this->objects_.store;
      const auto tracked = std::ranges::find_if(this->files_, [](const File & file) {
        return file.entry != nullptr;
      });
      if (this->bases_ == nullptr) {
        if (GitObject first; tracked != this->files_.end() && store.plain()) {
          store.readSize(tracked->entry->oid, first);  // lists the packs
          this->packs_ = store.packSet();
        }
        this->bases_ = store.bases();
        this->bases_->share();
      }
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{.low = 0, .high = static_cast<uint32_t>(this->files_.size())}});
      return !this->failed_.load(std::memory_order_relaxed);
    }

    /** `file` searched, into its `found`; false where only git can tell. One that is gone, no regular file any more or
     *  not to be read is passed over, as git does. */
    bool searchFile_(Reader & reader, File & file) {
      reader.path.replace(reader.base, std::string::npos, file.name);
      if (this->options_.index) {
        return this->searchBlob_(reader, file, nullptr);
      }
      std::optional<GitIndexEntry> entry;
      if (file.entry != nullptr && file.entry->stage == 0) {
        entry = this->objects_.index.fields(*file.entry);
        if (!this->options_.untracked) {  // else git walks the disk, whatever the index marks
          const std::string name(file.name);
          if (reader.judge.unchecked.skipped(name, *entry)) {
            return true;
          }
          if (reader.judge.unchecked.holds(name, *entry)) {
            return this->searchBlob_(reader, file, nullptr);
          }
        }
      }
      GitWorkStat st;
      const uint8_t code = reader.judge.recorded(reader.path, entry ? &*entry : nullptr, st);
      const bool same = code == GIT_STATUS_CLEAN && reader.judge.conversion(reader.path, st).linesOnly();
      if (code != GIT_STATUS_ABSENT && !(same && this->searchBlob_(reader, file, &st))) {
        this->searchDisk_(reader, file);
      }
      return true;
    }

    /** `file` searched in its entry's blob; false where that does not read, or is not as long as `st` tells the file
     * is: git converted it. */
    bool searchBlob_(Reader & reader, File & file, const GitWorkStat * st) {
      const uint8_t * const oid = file.entry->oid;
      GitSizedObject blob;
      const bool start = !this->options_.binary && !file.text && this->packs_ != nullptr;
      if (start && reader.objects.readStart(*this->packs_, oid, GitLineDiff::LOOKED_AT, blob)) {
        const std::string_view looked = blob.text().substr(0, GitLineDiff::LOOKED_AT);
        if (st != nullptr && blob.size != st->size) {
          return false;
        }
        if (GitLineDiff::isBinary(looked, {})) {
          file.found = Found::BINARY;
          return true;
        }
        if (blob.size > GitLineDiff::LOOKED_AT + GitObjectReader::START_ROOM) {
          blob = GitSizedObject();  // not whole
        }
      }
      if (!blob.bytes && (this->packs_ == nullptr || !reader.objects.read(*this->packs_, oid, blob))) {
        const std::scoped_lock lock(this->storeLock_);  // a loose one, a large one, one replaced
        if (!this->objects_.store->read(oid, blob)) {
          return false;
        }
      }
      if (blob.type != GIT_OBJECT_BLOB || (st != nullptr && blob.size != st->size)) {
        return false;
      }
      file.found = this->look_(blob.text(), true, true, file.text);
      return true;
    }

    /** `file` searched on the disk, a piece at a time. */
    void searchDisk_(Reader & reader, File & file) {
      FfshFile opened = FfshFile::open_regular(reader.path.c_str());
      if (!opened) {
        return;
      }
      const size_t tail = this->longest_ + 1;  // what the next piece starts with again: a text cut, the byte before it
      std::string & piece = reader.piece;
      piece.resize(std::max(PIECE, tail * 2));
      size_t kept = 0;
      for (uint64_t at = 0;;) {
        const size_t room = piece.size() - kept;
        const int64_t got = opened.pread_at_most(piece.data() + kept, room, static_cast<size_t>(at));
        if (got < 0) {
          return;
        }
        const bool begins = at == 0;
        const bool ends = static_cast<size_t>(got) < room;
        const std::string_view text(piece.data(), kept + static_cast<size_t>(got));
        file.found = this->look_(text, begins, ends, file.text || !begins);
        if (ends || file.found != Found::NO || this->stopped_()) {
          return;
        }
        at += static_cast<uint64_t>(got);
        kept = tail;
        std::memmove(piece.data(), text.data() + text.size() - kept, kept);
      }
    }

    /** What `text` holds; `known`: it is no binary one. */
    Found look_(std::string_view text, bool begins, bool ends, bool known) const noexcept {
      if (!this->options_.binary && !known && GitLineDiff::isBinary(text, {})) {
        return Found::BINARY;
      }
      const bool found = std::ranges::any_of(this->sought_, [&](const GitSearchText & sought) {
        return sought.in(text, begins, ends);
      });
      return found ? Found::YES : Found::NO;
    }

    /** Without the binary ones: what each file's `diff` attribute makes of it, asked where it matters. Those it calls
     *  text whatever they hold are searched after the others. */
    bool judgeBinary_() {
      if (this->options_.binary) {
        return true;
      }
      std::erase_if(this->files_, [](const File & file) {
        return file.found == Found::NO;
      });
      std::vector<std::string> names;
      names.reserve(this->files_.size());
      for (const File & file : this->files_) {
        names.emplace_back(file.name);
      }
      const GitDiffOptions options{.side = this->options_.index ? GitDiffSide::INDEX : GitDiffSide::WORK_TREE};
      const std::vector<GitDiffDriver> drivers = git_diff_drivers_(this->repository_, this->objects_, options, names);
      std::vector<File> sure;
      std::vector<File> denied;
      for (size_t i = 0; i < this->files_.size(); ++i) {
        File & file = this->files_[i];
        const Content content = drivers[i].binary;
        if (content == Content::UNKNOWN) {
          return false;
        }
        if (file.found == Found::YES && content != Content::BINARY) {
          sure.push_back(file);
        } else if (file.found == Found::BINARY && content == Content::TEXT) {
          file.text = true;
          denied.push_back(file);
        }
      }
      this->files_ = std::move(denied);
      const bool told = this->search_();
      this->files_.insert(this->files_.end(), sure.begin(), sure.end());
      return told;
    }

    /** Takes out of `found` the tracked files an ignore rule matches: with the untracked ones git walks the disk, and
     *  passes them over. False where only git can tell. */
    bool dropIgnored_(std::vector<std::string_view> & found) {
      const std::string top = watch_below_prefix(this->settings_().spelled);
      std::vector<std::string> paths;
      paths.reserve(found.size());
      for (const std::string_view name : found) {
        paths.push_back(std::string(top).append(name));
      }
      std::vector<uint8_t> codes;
      git_ignored_run(this->repository_, std::move(paths), codes);
      size_t kept = 0;
      for (size_t i = 0; i < found.size(); ++i) {
        if (codes[i] == GIT_IGNORED_UNKNOWN) {
          return false;
        }
        if (codes[i] == GIT_IGNORED_NO) {
          found[kept++] = found[i];
        }
      }
      found.resize(kept);
      return true;
    }

    GitRepository & repository_;
    const GitSearchOptions & options_;
    ThreadPool & pool_;
    GitDamage * const damage_ = git_damage_;  // the call's, from the thread that made it
    GitRepositoryObjects objects_;
    std::optional<GitIndexObjects> copies_;
    std::optional<GitFilterPrograms> programs_;
    std::vector<GitSearchText> sought_;
    size_t longest_ = 0;
    std::string untracked_;  // the names of those in files_
    std::vector<File> files_;
    std::optional<bool> recursing_;
    std::shared_ptr<const GitPackSet> packs_;  // null: each object is the store's to read
    std::shared_ptr<GitPackBases> bases_;
    std::mutex storeLock_;
    std::array<std::optional<Reader>, Crew::THREADS> readers_;
    Crew * crew_ = nullptr;
    std::atomic<bool> failed_{false};
  };

  /** options' answer into `out`; false where only git can tell, or once stopped. */
  inline bool git_search_run(
    GitRepository & repository, const GitSearchOptions & options, ThreadPool * pool, std::string & out
  ) {
    return pool != nullptr && GitSearch(repository, options, *pool).run(out);
  }

}  // namespace fast_fs_hash

#endif
