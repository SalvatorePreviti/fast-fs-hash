/**
 * git-search-core.h — what git grep -F -z names or prints, with -l or -n -I, without a git process. A file its index
 * entry still describes is searched in its blob, in packs mapped already: opening it costs several times more.
 */

#ifndef _FAST_FS_HASH_GIT_SEARCH_CORE_H
#define _FAST_FS_HASH_GIT_SEARCH_CORE_H

#include "core/WalkCrew.h"
#include "git/GitRepository.h"
#include "git/git-damage.h"
#include "git/git-diff-core.h"
#include "git/git-filter-core.h"
#include "git/git-history-core.h"
#include "git/git-limits.h"
#include "git/git-lines-core.h"
#include "git/git-message-core.h"
#include "git/git-objects-core.h"
#include "git/git-pathspec-core.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"
#include "git/git-status-core.h"
#include "git/git-tree-core.h"
#include "git/git-untracked-core.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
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
#ifdef FFSH_GIT_SYSTEM_REGEX
#  include <langinfo.h>
#endif

namespace fast_fs_hash {

  struct GitSearchOptions {
    std::vector<std::string> texts;  // each of one line
    bool allTexts = false;  // each of them in a file, whatever the lines; else any
    std::optional<std::string> revision;  // the content of the commit it names alone
    bool index = false;  // the index's content alone
    bool untracked = false;
    bool words = false;
    bool ignoreCase = false;
    bool binary = true;  // false: those git takes for binary are left out
    bool lines = false;  // the lines in place of the names, with `binary` false
    const volatile uint8_t * stop = nullptr;  // not 0: the answer is not wanted any more
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
    std::vector<std::string> pathspecs;  // in place of `folders`
  };

  /** Whose case git -i ignores past ASCII, by its locale. */
  enum class GitLetters : uint8_t {
    UNKNOWN,
    ASCII,  // none's: each byte is itself alone
    UTF8,
  };

  /** Those of the locale `name` (GitEnv::characters). */
  inline GitLetters git_letters_([[maybe_unused]] const std::optional<std::string> & name) noexcept {
    GitLetters letters = GitLetters::UNKNOWN;
#ifdef FFSH_GIT_SYSTEM_REGEX
    bool known = false;
    const locale_t locale = git_locale_(name, known);
    if (locale == nullptr) {
      return letters;
    }
    if (known) {
      const std::string_view set = ::nl_langinfo_l(CODESET, locale);
      if (set == "UTF-8") {
        letters = GitLetters::UTF8;
      } else if (set == "US-ASCII" || set == "ANSI_X3.4-1968") {  // C's, on macOS and in glibc
        letters = GitLetters::ASCII;
      }
    }
    ::freelocale(locale);
#endif
    return letters;
  }

  /** Whether `text`, UTF-8, holds past ASCII but signs and letters of Latin-1 whose two cases are a bit apart, 0x20 as
   *  ASCII's: not `å`, `ß`, `ÿ` nor `µ`, which another block has a case of. */
  inline bool git_is_latin_(std::string_view text) noexcept {
    for (size_t i = 0; i < text.size(); ++i) {
      const auto lead = static_cast<uint8_t>(text[i]);
      if (lead < 0x80) {
        continue;
      }
      if (++i == text.size()) {
        return false;
      }
      const auto next = static_cast<uint8_t>(text[i]);
      const uint8_t low = next | 0x20U;
      if (!(lead == 0xC2 && next != 0xB5) && !(lead == 0xC3 && low != 0xA5 && low != 0xBF)) {
        return false;
      }
    }
    return true;
  }

  /** One text to look for in others. */
  class GitSearchText {
   public:
    /** `latin`: with `ignoreCase`, the case of Latin-1's letters does not count either, `text` being git_is_latin_. */
    GitSearchText(std::string_view text, bool ignoreCase, bool latin, bool words) :
      text_(text), folds_(text.size(), 0), words_(words) {
      for (size_t i = 0; ignoreCase && i < this->text_.size(); ++i) {
        const auto low = static_cast<char>(this->text_[i] | 0x20);
        const bool letter = latin && i > 0 && this->text_[i - 1] == '\xC3' && low != '\xB7';  // `×` and `÷` are none
        if ((low >= 'a' && low <= 'z') || letter) {
          this->text_[i] = low;
          this->folds_[i] = 0x20;
        }
      }
    }

    static constexpr size_t NONE = std::string_view::npos;

    /** Where `text` holds it first from `at` on, an `at` within it; or NONE. `begins`, `ends`: whether `text` does with
     *  the file's; else what a word there touches is not known, and it is not found. */
    size_t find(std::string_view text, size_t at, bool begins, bool ends) const noexcept {
      const size_t length = this->text_.size();
      if (length == 0) {
        return !this->words_ && at < text.size() ? at : NONE;  // in each line
      }
      if (text.size() - at < length) {
        return NONE;
      }
      const auto * const bytes = reinterpret_cast<const uint8_t *>(text.data());
      const size_t starts = text.size() - length + 1;
      const auto first = static_cast<uint8_t>(this->text_.front());
      const auto last = static_cast<uint8_t>(this->text_.back());
      const auto foldFirst = static_cast<uint8_t>(this->folds_.front());
      const auto foldLast = static_cast<uint8_t>(this->folds_.back());
      for (; at + BLOCK <= starts; at += BLOCK) {
        const uint8_t * const starting = bytes + at;
        const uint8_t * const ending = starting + length - 1;
        uint8_t any = 0;
        for (size_t i = 0; i < BLOCK; ++i) {  // vectorized
          any |= static_cast<uint8_t>(((starting[i] | foldFirst) == first) & ((ending[i] | foldLast) == last));
        }
        if (any != 0) {
          const size_t found = this->among_(text, at, at + BLOCK, begins, ends);
          if (found != NONE) {
            return found;
          }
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

    /** Where it starts first in `text` from `at` on, before `end`; or NONE. */
    size_t among_(std::string_view text, size_t at, size_t end, bool begins, bool ends) const noexcept {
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
          return at;
        }
      }
      return NONE;
    }

    std::string text_;
    std::vector<char> folds_;  // the bit a byte's case is told by, where it does not count; else 0
    bool words_;
  };

  /** One call's search. */
  class GitSearch : NonCopyable {
   public:
    /** Some of files_; none: all are to be shared out. */
    struct Task {
      uint32_t low = 0;
      uint32_t high = 0;
    };

    GitSearch(GitRepository & repository, const GitSearchOptions & options, ThreadPool & pool) :
      repository_(repository), options_(options), pool_(pool) {}

    /** The names into `out`, each ended by NUL, or their lines, in git's order; false where only git can tell, or once
     *  stopped. */
    bool run(std::string & out) {
      if (!this->texts_() || !this->open_() || !this->list_() || !this->search_() || !this->judgeBinary_()) {
        return false;
      }
      std::vector<const File *> found;
      for (const File & file : this->files_) {
        if (file.found == Found::YES) {
          found.push_back(&file);
        }
      }
      std::ranges::sort(found, {}, &File::name);
      const auto twice =
        std::ranges::unique(found, {}, &File::name);  // git add between the index's read and the untracked files' list
      found.erase(twice.begin(), twice.end());
      if (this->options_.lines) {
        size_t size = 0;
        for (const File * const file : found) {
          size += this->rowsOf_(*file).size();
        }
        out.reserve(size);  // memory only where it is written, as each file's lines go
      }
      for (const File * const file : found) {
        if (this->options_.lines) {
          out += std::exchange(this->rowsOf_(*file), std::string());
        } else {
          out.append(file->name).append(1, '\0');
        }
      }
      return true;
    }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
      const GitDamageScope scope(this->damage_);  // a helper thread's reads report to the call
      if (task.high == 0) {
        std::vector<Task> tasks;
        const auto count = static_cast<uint32_t>(this->files_.size());
        for (uint32_t low = 0; low < count; low += FILES_AT_ONCE) {
          tasks.push_back({.low = low, .high = std::min(low + FILES_AT_ONCE, count)});
        }
        this->crew_->push(tasks);
        return;
      }
      Reader & reader = this->reader_(thread);
      for (uint32_t i = task.low; i < task.high && !this->failed_.load(std::memory_order_relaxed); ++i) {
        if (this->stopped_() || !this->searchFile_(reader, this->files_[i])) {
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
      std::vector<size_t> next;  // where a text is held next, for each of sought_
      std::vector<bool> held;  // with `allTexts`, those of sought_ the file holds up to here
    };

    Reader & reader_(int thread) {
      std::optional<Reader> & reader = this->readers_[static_cast<size_t>(thread)];
      return reader ? *reader : reader.emplace(*this);
    }

    const GitSettings & settings_() const noexcept { return *this->objects_.settings; }

    /** The lines of `file`, one of files_, each as it is given. */
    std::string & rowsOf_(const File & file) noexcept {
      return this->rows_[static_cast<size_t>(&file - this->files_.data())];
    }

    bool stopped_() const noexcept { return this->options_.stop != nullptr && *this->options_.stop != 0; }

    /** The texts asked for; false for a case only git can fold, by its locale. */
    bool texts_() {
      auto letters = GitLetters::UNKNOWN;
      for (const std::string & text : this->options_.texts) {
        if (this->options_.ignoreCase && !git_is_ascii_(text)) {
          if (letters == GitLetters::UNKNOWN) {
            letters = git_letters_(this->repository_.env.characters);
          }
          if (letters == GitLetters::UNKNOWN || (letters == GitLetters::UTF8 && !git_is_latin_(text))) {
            return false;
          }
        }
        const bool latin = letters == GitLetters::UTF8;
        this->sought_.emplace_back(text, this->options_.ignoreCase, latin, this->options_.words);
        this->longest_ = std::max(this->longest_, text.size());
      }
      return true;
    }

    /** The settings, the index and what reads the objects. */
    bool open_() {
      const bool indexed = this->options_.index;
      if (int{indexed} + int{this->options_.untracked} + int{this->options_.revision.has_value()} > 1) {
        return false;  // git refuses any two together
      }
      const std::shared_ptr<const GitSettings> settings =
        this->repository_.openTree(GitConfigFiles::ALL, GIT_DECIDES_FILES | GitDecides::LINES | GitDecides::STATS);
      if (!this->objects_.open(this->repository_, settings)) {
        return false;
      }
      if (!this->options_.revision) {  // git grep of a commit reads no index
        if (!this->objects_.readIndex(this->repository_, std::string())) {
          return false;  // with no work tree too
        }
        GitIndexObjects objects(this->objects_);
        const auto every = [](std::string_view /*folder*/) {
          return true;
        };
        if (!(indexed ? objects.expand(this->objects_.index, every)
                      : objects.expand(this->objects_.index, GitFoldersOnDisk{settings->top}))) {
          return false;
        }
      }
      this->copies_.emplace(this->repository_, settings);
      this->programs_.emplace(this->repository_, *settings, false);
      return true;
    }

    /** The entries of the commit asked for into committed_; false where its name leads to none. */
    bool readCommit_() {
      GitObjectStore & store = *this->objects_.store;
      GitRevisions revisions(this->repository_, this->objects_);
      uint8_t oid[GIT_OID_MAX];
      GitObject object;
      if (
        revisions.resolve(*this->options_.revision, oid) != GitFound::YES ||
        revisions.peel(oid, 0, object, false, false) != GitFound::YES || object.type != GIT_OBJECT_COMMIT ||
        !store.readTree(oid, object, oid, false, false) ||
        !GitTreeList(store, true, false, true, {}, false).run(std::move(object), oid, this->tree_)
      ) {
        return false;
      }
      const size_t digits = this->objects_.oidSize * 2;
      for (size_t at = 0; at < this->tree_.size();) {  // mode, type and id, a tab, the name, NUL
        const size_t tab = this->tree_.find('\t', at);
        const size_t end = this->tree_.find('\0', tab);
        uint32_t mode = 0;
        std::from_chars(this->tree_.data() + at, this->tree_.data() + at + 6, mode, 8);
        char * const id = this->tree_.data() + tab - digits;
        auto * const entryOid = reinterpret_cast<uint8_t *>(id);
        git_parse_oid_({id, digits}, this->objects_.oidSize, entryOid);  // over its own digits, each read before
        this->committed_.push_back({
          .name = this->tree_.data() + tab + 1,
          .size = static_cast<uint32_t>(end - tab - 1),
          .mode = mode,
          .oid = entryOid,
          .flags = 0,
          .extended = 0,
          .stage = 0,
        });
        at = end + 1;
      }
      return true;
    }

    /** The files to search into files_. */
    bool list_() {
      const bool commit = this->options_.revision.has_value();
      if (commit && !this->readCommit_()) {
        return false;
      }
      const GitSettings & settings = this->settings_();
      GitTrackedFolders folders;
      GitPathspecs specs;
      const GitPathspecs * pathspecs = nullptr;
      if (
        !folders.read(this->options_.folders, settings.config.precomposeUnicode) ||
        !git_pathspecs_(this->options_.pathspecs, settings, this->repository_.env.pathspecs, specs, pathspecs, true) ||
        // With the untracked files git asks each folder's own attributes, a tracked one's too, and never the index's;
        // for a commit it reads none of a work tree it is not started in
        (!specs.attributes().empty() &&
         (this->options_.untracked || (commit && !settings.top.empty() && settings.startedIn() != settings.top)))
      ) {
        return false;
      }
      std::optional<GitAttributeValues> values;  // of the disk, then the index but for a commit, as git grep reads them
      if (!specs.attributes().empty()) {
        const std::string top = settings.hasTree() ? settings.spelled : std::string();
        values.emplace(
          this->repository_,
          settings,
          top,
          [&](const std::string & file, std::string & text) {
            return this->copies_->copy(this->objects_.index.copyOf(file), file, text);  // none for a commit: no index
          },
          std::vector<std::string_view>(specs.attributes().begin(), specs.attributes().end()),
          settings.hasTree()
        );
        specs.judge(*values, top);
      }
      std::optional<GitPathspecEntries> asked;
      if (pathspecs != nullptr) {
        asked.emplace(*pathspecs, commit);
      }
      const std::vector<GitIndexTable::Entry> & entries = commit ? this->committed_ : this->objects_.index.entries();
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
          if (this->recurses_()) {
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
          this->files_.push_back({.name = name, .entry = nullptr});  // a repository in this one is no file
          left.remove_prefix(name.size() + 1);
        }
      }
      return specs.told();
    }

    /** Whether git searches the submodules too: submodule.recurse, by the last one set. */
    bool recurses_() const {
      bool recurses = false;
      for (const auto & [key, value] : this->settings_().entries.list) {
        if (key == "submodule.recurse") {
          recurses = git_config_truth_(value).value_or(true);  // git fails on what is no truth
        }
      }
      return recurses;
    }

    /** Searches files_; false where one only git can tell, or once stopped. */
    bool search_() {
      if (this->files_.empty()) {
        return true;
      }
      if (this->options_.lines) {
        this->rows_.resize(this->files_.size());
      }
      GitObjectStore & store = *this->objects_.store;
      if (store.plain()) {
        this->packs_ = store.listedPacks();
      }
      this->bases_ = store.bases();
      this->bases_->share();
      this->crew_ = new Crew(this->pool_, *this);  // gone with its last thread
      this->crew_->run({Task{}});
      return !this->failed_.load(std::memory_order_relaxed);
    }

    /** `file` searched, into its `found`; false where only git can tell. One that is gone, no regular file any more or
     *  not to be read is passed over, as git does. */
    bool searchFile_(Reader & reader, File & file) {
      reader.path.replace(reader.base, std::string::npos, file.name);
      reader.held.assign(this->options_.allTexts ? this->sought_.size() : 0, false);
      if (this->options_.index || this->options_.revision) {
        return this->searchBlob_(reader, file, nullptr);
      }
      std::optional<GitIndexEntry> entry;
      if (file.entry != nullptr && file.entry->stage == 0) {
        entry = this->objects_.index.fields(*file.entry);
        const std::string name(file.name);
        if (reader.judge.unchecked.skipped(name, *entry)) {
          return true;
        }
        if (reader.judge.unchecked.holds(name, *entry)) {
          return this->searchBlob_(reader, file, nullptr);
        }
      }
      GitWorkStat st;
      const uint8_t code = reader.judge.recorded(reader.path, entry ? &*entry : nullptr, st);
      const bool same = code == GIT_STATUS_CLEAN && reader.judge.conversion(reader.path, st).linesOnly();
      const bool there = code != GIT_STATUS_ABSENT || this->behindLink_(reader);
      if (there && !(same && this->searchBlob_(reader, file, &st))) {
        this->searchDisk_(reader, file);
      }
      return true;
    }

    /** Whether what the reader's path names, absent as status() has it, is there and no link: behind a folder that is
     *  one. git opens it by its path, but with the untracked files, which it lists from the disk. */
    bool behindLink_(const Reader & reader) const {
      if (this->options_.untracked) {
        return false;
      }
      GitStatusFolders own(reader.path.substr(0, watch_parent_folder_len(reader.path)));  // looks at none above
      GitWorkStat st;
      return git_status_lstat_(reader.path, own, st, nullptr) == GIT_STATUS_CLEAN && !st.link;
    }

    /** `file` searched in its entry's blob; false where that does not read; with `st` too where no pack has it, or
     *  it is not as long as the file: git converted it. */
    bool searchBlob_(Reader & reader, File & file, const GitWorkStat * st) {
      const uint8_t * const oid = file.entry->oid;
      GitSizedObject blob;
      const bool start = !this->options_.binary && !file.text;
      bool cut = false;
      bool read = this->packs_ != nullptr &&
        (start ? reader.objects.readOrStart(*this->packs_, oid, GitLineDiff::LOOKED_AT, blob, cut)
               : reader.objects.read(*this->packs_, oid, blob));
      if (cut) {
        if (st != nullptr && blob.size != st->size) {
          return false;
        }
        if (GitLineDiff::isBinary(blob.text().substr(0, GitLineDiff::LOOKED_AT), {})) {
          file.found = Found::BINARY;
          return true;
        }
        blob = GitSizedObject();
        read = reader.objects.read(*this->packs_, oid, blob);
      }
      if (!read) {
        if (st != nullptr) {
          return false;  // the file costs no more to open than a loose object, nor waits for the store
        }
        const std::scoped_lock lock(this->storeLock_);  // a loose one, a large one, one replaced
        GitObjectStore & store = *this->objects_.store;
        if (!store.read(oid, blob)) {
          if (git_is_empty_blob_(oid, store.oidSize()) && store.real(oid) == oid) {
            return true;  // gone, but the id gives its content
          }
          store.lost(oid, false);
          return false;
        }
      }
      if (st != nullptr && blob.size != st->size) {
        return false;
      }
      if (blob.type != GIT_OBJECT_BLOB) {
        if (st == nullptr) {
          const std::scoped_lock lock(this->storeLock_);
          this->objects_.store->lost(oid, true);
        }
        return false;
      }
      if (this->isBinary_(file, blob.text())) {
        file.found = Found::BINARY;
      } else {
        this->look_(reader, file, blob.text(), 0, true, true);
      }
      return true;
    }

    /** `file` searched on the disk, a piece at a time. */
    void searchDisk_(Reader & reader, File & file) {
      FfshFile opened = FfshFile::open_regular(reader.path.c_str());
      if (!opened) {
        return;
      }
      const bool lines = this->options_.lines;
      const size_t tail = this->longest_ + 1;  // what the next piece starts with again: a text cut, the byte before it
      std::string & piece = reader.piece;
      piece.resize(std::max(PIECE, tail * 2));
      size_t kept = 0;
      uint64_t line = 0;
      for (uint64_t at = 0;;) {
        const size_t room = piece.size() - kept;
        const int64_t got = opened.pread_at_most(piece.data() + kept, room, static_cast<size_t>(at));
        if (got < 0) {
          file.found = Found::NO;  // its lines before go too: git reads a file whole, or passes over it
          return;
        }
        const bool begins = at == 0;
        const bool ends = static_cast<size_t>(got) < room;
        const std::string_view text(piece.data(), kept + static_cast<size_t>(got));
        if (begins && this->isBinary_(file, text)) {
          file.found = Found::BINARY;
          return;
        }
        const std::string_view whole = lines && !ends ? text.substr(0, text.rfind('\n') + 1) : text;
        this->look_(reader, file, whole, line, begins || lines, ends);
        if (ends || (file.found == Found::YES && !lines) || this->stopped_()) {
          return;
        }
        at += static_cast<uint64_t>(got);
        if (lines) {
          line += static_cast<uint64_t>(std::ranges::count(whole, '\n'));
        }
        kept = lines ? text.size() - whole.size() : tail;
        std::memmove(piece.data(), text.data() + text.size() - kept, kept);
        if (kept > piece.size() / 2) {
          piece.resize(piece.size() * 2);  // a line longer than half a piece
        }
      }
    }

    /** Whether `file`, which starts with `text`, is left out for a binary one. */
    bool isBinary_(const File & file, std::string_view text) const noexcept {
      return !this->options_.binary && !file.text && GitLineDiff::isBinary(text, {});
    }

    /** Looks for the texts in `text`, some of `file` after `line` of its lines: into its `found`, and its lines.
     *  `begins`: with the file's start, or one of its lines'; `ends`: with its end. */
    void look_(Reader & reader, File & file, std::string_view text, uint64_t line, bool begins, bool ends) {
      if (this->options_.allTexts) {
        bool all = true;
        for (size_t i = 0; i < this->sought_.size(); ++i) {
          if (!reader.held[i]) {
            reader.held[i] = this->sought_[i].find(text, 0, begins, ends) != GitSearchText::NONE;
          }
          all = all && reader.held[i];
          if (ends && !all) {
            file.found = Found::NO;  // the lines it has so far are not asked for
            return;
          }
        }
        if (!this->options_.lines) {
          file.found = all ? Found::YES : Found::NO;
          return;
        }
      }
      if (this->options_.lines) {
        this->takeLines_(reader, file, text, line);
      } else if (std::ranges::any_of(this->sought_, [&](const GitSearchText & sought) {
                   return sought.find(text, 0, begins, ends) != GitSearchText::NONE;
                 })) {
        file.found = Found::YES;
      }
    }

    /** The lines of `text`, whole ones, that hold a text, into those of `file`: name, NUL, number, NUL, line, LF. */
    void takeLines_(Reader & reader, File & file, std::string_view text, uint64_t line) {
      std::vector<size_t> & next = reader.next;
      next.assign(this->sought_.size(), 0);
      size_t counted = 0;
      for (size_t from = 0; from < text.size();) {
        size_t at = GitSearchText::NONE;
        for (size_t i = 0; i < next.size(); ++i) {
          if (next[i] <= from) {  // before this line, or not looked for yet
            next[i] = this->sought_[i].find(text, from, true, true);
          }
          at = std::min(at, next[i]);
        }
        if (at == GitSearchText::NONE) {
          return;
        }
        const size_t start = at == 0 ? 0 : text.rfind('\n', at - 1) + 1;
        const size_t end = std::min(text.find('\n', at), text.size());
        line += static_cast<uint64_t>(std::ranges::count(text.substr(counted, start - counted), '\n'));
        this->rowsOf_(file)
          .append(file.name)
          .append(1, '\0')
          .append(std::to_string(line + 1))
          .append(1, '\0')
          .append(text.substr(start, end - start))
          .append(1, '\n');
        file.found = Found::YES;
        counted = start;
        from = end + 1;
      }
    }

    /** Without the binary ones: what each file's `diff` attribute makes of it, asked where it matters. The few it calls
     *  text whatever they hold are searched here. */
    bool judgeBinary_() {
      if (this->options_.binary) {
        return true;
      }
      std::vector<File *> asked;
      std::vector<std::string> names;
      for (File & file : this->files_) {
        if (file.found != Found::NO) {
          asked.push_back(&file);
          names.emplace_back(file.name);
        }
      }
      const GitDiffOptions options{
        .side = this->options_.revision ? GitDiffSide::REVISION
          : this->options_.index        ? GitDiffSide::INDEX
                                        : GitDiffSide::WORK_TREE,
      };
      const std::vector<GitDiffDriver> drivers =
        git_diff_drivers_(this->repository_, this->objects_.settings, this->objects_, options, names);
      for (size_t i = 0; i < asked.size(); ++i) {
        File & file = *asked[i];
        const Content content = drivers[i].binary;
        if (content == Content::UNKNOWN || this->stopped_()) {
          return false;
        }
        if (content == Content::BINARY || (file.found == Found::BINARY && content != Content::TEXT)) {
          file.found = Found::NO;
        } else if (file.found == Found::BINARY) {
          file.text = true;
          if (!this->searchFile_(this->reader_(0), file)) {
            return false;
          }
        }
      }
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
    std::string tree_;  // git ls-tree's records of the commit asked for, which hold the names and ids of committed_
    std::vector<GitIndexTable::Entry> committed_;
    std::vector<File> files_;
    std::vector<std::string> rows_;  // with `lines`, those of each of files_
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
