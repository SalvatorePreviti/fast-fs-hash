/**
 * git-rename-core.h — which files a diff's added ones were renamed or copied from, scored as git diff -M or -C scores
 * them.
 */

#ifndef _FAST_FS_HASH_GIT_RENAME_CORE_H
#define _FAST_FS_HASH_GIT_RENAME_CORE_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-lines-core.h"
#include "git/git-objects-core.h"

#include <algorithm>
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <numeric>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  inline constexpr uint32_t GIT_SCORE_MAX = 60000;
  inline constexpr uint32_t GIT_SCORE_RENAME = GIT_SCORE_MAX / 2;  // -M's 50%

  /** What git looks for among the changed files: -C's copies are of those deleted or changed. */
  enum class GitDetect : uint8_t { NONE, RENAMES, COPIES };

  /** The value of diff.renames or status.renames; none where git fails on it. */
  inline std::optional<GitDetect> git_config_detect_(const std::optional<std::string> & value) {
    if (value && (git_config_is_word_(*value, "copies") || git_config_is_word_(*value, "copy"))) {
      return GitDetect::COPIES;
    }
    const std::optional<bool> on = git_config_truth_(value);
    return on ? std::optional(*on ? GitDetect::RENAMES : GitDetect::NONE) : std::nullopt;
  }

  /** A changed path. */
  struct GitDiffRecord {
    static constexpr uint32_t NONE = UINT32_MAX;
    static constexpr uint64_t STORED = UINT64_MAX;  // the object's size

    size_t name = 0;  // in the diff's names
    size_t nameSize = 0;
    uint32_t fromMode = 0;  // 0: no file on that side
    uint32_t toMode = 0;
    uint8_t from[GIT_OID_MAX]{};
    uint8_t to[GIT_OID_MAX]{};
    uint64_t size = 0;  // with `disk`: of the blob its file makes, once its id is known, else the file's
    uint64_t seen = STORED;  // what git has its new side's size for, read from disk: the file's, 0 for a link
    uint32_t source = NONE;  // an added file's: the record it was renamed or copied from
    uint32_t score = 0;
    uint32_t added = 0;  // the lines the new side adds, once counted
    uint32_t removed = 0;
    char status = 0;
    bool moved = false;  // not told: a deleted file that is the source of a rename, or git_diff_pass_link_'s
    bool disk = false;  // its new side is the work tree's file, which no object may hold
    bool unnamed = false;  // `to` is known here but git shows zeros, not having worked it out
    bool binary = false;  // once counted: git counts no lines of it
    bool alike = false;  // once counted: modified to the same content, which git --numstat does not list
    bool fromOwn = false;  // git reads the side's file on disk in place of its blob (reuse_worktree_file), as it is
    bool toOwn = false;
    // What git has for a file's content, where no attribute tells if it is binary: a side it read for another end it
    // goes by the bytes of, any other past core.bigFileThreshold it takes for binary unread
    bool fromKnown = false;
    bool toKnown = false;
    bool toDirty = false;  // its new side is a submodule with changes of its own: git's text of it ends in -dirty
    // Its new side's text was freed once held against others for a rename (the matrix, or a basename match), after
    // which git reads it anew
    bool likened = false;
    bool untracked = false;  // the index does not hold its new side
    bool apart = false;  // untracked, and told as git status tells it: no rename's new side
    bool unread = false;  // apart, and the user may not read it: nothing of it is counted or shown
    uint16_t cleaned = 0;  // with `disk`: how git converts the file, in GitWorkDiff's cleanings_; 0: it does not
  };

  /** Changes in the order of their paths. */
  struct GitDiffRecords {
    std::string names;
    std::vector<GitDiffRecord> list;
    // The stamp of each file a side is read from in place of its blob (own), when its stat stood against the index
    std::unordered_map<std::string, GitFileStamp> stood;
    // The folder those files are below: where git reads the work tree's files for the side (git_diff_folder_)
    std::string ownFolder;
    // The names of those git hashes first, being racy, failing there on a core.bigFileThreshold it cannot read
    std::unordered_set<std::string> unhashable;

    std::string_view nameOf(const GitDiffRecord & record) const noexcept {
      return std::string_view(this->names).substr(record.name, record.nameSize);
    }
    GitDiffRecord & add(std::string_view name) {
      GitDiffRecord & record = this->list.emplace_back();
      record.name = this->names.size();
      record.nameSize = name.size();
      this->names += name;
      return record;
    }
  };

  class GitRenames : NonCopyable {
   public:
    /** What attributes make of a file's content: text, binary, or its own bytes to tell. */
    enum class Content : uint8_t { TEXT, BINARY, AUTO, UNKNOWN };
    /** One answer for each path asked. */
    using Contents = std::function<std::vector<Content>(const std::vector<std::string> &)>;
    /** The content of a record's new side, the work tree's file; `anew`: as git reads it once it freed the text it read
     *  for its id. */
    using DiskReader = std::function<bool(const GitDiffRecord &, bool anew, GitObject &)>;
    /** The bytes of the work tree's file at a path, or (`sizeOnly`) its size, for a side git reads from there in
     *  place of its blob (own). */
    using OwnReader = std::function<bool(std::string_view, const uint8_t * oid, bool sizeOnly, GitObject &)>;

    /** `limit`: git's -l, 0 for none; `sameName`: GitEnv::sameName; `unread`: git fails at the first content; `disk`:
     *  called for the records marked so. */
    GitRenames(
      GitObjectStore & store,
      GitDiffRecords & changes,
      GitDetect detect,
      uint32_t limit,
      long sameName,
      bool unread,
      Contents contents,
      DiskReader disk,
      OwnReader own
    ) :
      store_(store),
      changes_(changes),
      records_(changes.list),
      copies_(detect == GitDetect::COPIES),
      limit_(limit),
      sameName_(sameName),
      unread_(unread),
      contents_(std::move(contents)),
      disk_(std::move(disk)),
      own_(std::move(own)) {}

    /** Whether `changes` hold an added file and one it may come from: else git reads none of them. */
    static bool pairs(const GitDiffRecords & changes, GitDetect detect) {
      const bool copies = detect == GitDetect::COPIES;
      return detect != GitDetect::NONE && std::ranges::any_of(changes.list, isAdded_) &&
        std::ranges::any_of(changes.list, [copies](const GitDiffRecord & record) {
               return isSource_(record, copies);
             });
    }

    /** Marks each rename and copy in the records, of which some pairs(); false where only git can tell. */
    bool run() {
      for (uint32_t i = 0; i < this->records_.size(); ++i) {
        GitDiffRecord & record = this->records_[i];
        const bool added = isAdded_(record);
        if (!added && !isSource_(record, this->copies_)) {
          continue;
        }
        const uint32_t mode = added ? record.toMode : record.fromMode;
        // git hashes an added file of the work tree, and has it in memory until it is held against others
        record.toKnown = record.toKnown || (added && record.seen != GitDiffRecord::STORED);
        (added ? this->added_ : this->sources_)
          .push_back(
            File{
              .record = i,
              .regular = (mode & 0170000U) == 0100000U,
              .sized = added && record.disk,
              .uses = record.status == 'D' || added ? 0U : 1U,
              .mode = mode,
              .oid = added ? record.to : record.from,
              .own = added ? record.toOwn : record.fromOwn,
              .base = baseName_(this->changes_.nameOf(record)),
              .size = record.size
            }
          );
      }
      this->matchSame_();
      this->dropMatched_();
      if (!this->copies_) {
        if (!this->matchBaseNames_()) {
          return false;
        }
        this->dropMatched_();
      }
      if (!this->matchSimilar_()) {
        return false;
      }
      this->tellCopies_();
      return true;
    }

   private:
    static bool isAdded_(const GitDiffRecord & record) {
      return record.fromMode == 0 && record.toMode != 0 && !record.apart;
    }
    static bool isSource_(const GitDiffRecord & record, bool copies) {
      return record.fromMode != 0 && (record.status == 'D' || copies);
    }

    /** How many of a file's bytes are in chunks of one hash. */
    struct Span {
      uint32_t hash;
      uint32_t bytes;
    };

    /** The bytes a source has in chunks of one hash. */
    struct Posting {
      uint32_t from;
      uint32_t bytes;
    };

    /** The first source of a size to share half with an added file, and the file's size until it is read for it. */
    struct First {
      uint32_t from = GitDiffRecord::NONE;
      uint64_t size = 0;
    };

    struct File {
      uint32_t record;
      bool regular;
      bool sized = false;
      bool read = false;
      bool dropped = false;  // an added file's text, read for its id, was freed since: git reads it anew to hold it
      uint32_t uses = 0;  // as a rename or a copy, and one for a source that is still there
      uint32_t mode;
      const uint8_t * oid;
      bool own = false;  // GitDiffRecord's, of its side
      std::string_view base;
      uint64_t size = 0;
      GitSizedObject blob;  // as far as finding its size read it, until its spans are made
      std::vector<Span> spans;
    };

    struct Score {
      uint32_t from = 0;
      uint32_t to = GitDiffRecord::NONE;
      uint32_t score = 0;
      bool sameName = false;

      /** Whether it comes before `other`, as git orders them; an empty one comes last. */
      bool operator<(const Score & other) const noexcept {
        if (this->to == GitDiffRecord::NONE || other.to == GitDiffRecord::NONE) {
          return this->to != GitDiffRecord::NONE && other.to == GitDiffRecord::NONE;
        }
        return this->score != other.score ? this->score > other.score : this->sameName && !other.sameName;
      }
    };

    static std::string_view baseName_(std::string_view path) noexcept {
      return path.substr(path.rfind('/') + 1);  // npos + 1 is 0
    }

    void match_(File & from, File & to, uint32_t score) noexcept {
      ++from.uses;
      ++to.uses;
      GitDiffRecord & record = this->records_[to.record];
      GitDiffRecord & source = this->records_[from.record];
      record.status = record.status == 'U' ? 'U' : 'R';
      record.source = from.record;
      record.score = score;
      record.fromMode = source.fromMode;
      std::memcpy(record.from, source.from, GIT_OID_MAX);
      record.fromOwn = source.fromOwn;
      source.moved = source.status == 'D';
    }

    /** Leaves the files still to pair: a source of copies always is. */
    void dropMatched_() {
      const auto matched = [](const File & file) noexcept {
        return file.uses != 0;
      };
      if (!this->copies_) {
        std::erase_if(this->sources_, matched);
      }
      std::erase_if(this->added_, matched);
    }

    /** Of the files renamed from one source, all but the last are copies, and that too where the source is still there
     *  or an unmerged path took it. */
    void tellCopies_() {
      if (!this->copies_) {
        return;
      }
      std::vector<uint32_t> uses(this->records_.size());
      for (const File & from : this->sources_) {
        uses[from.record] = from.uses;
      }
      for (GitDiffRecord & record : this->records_) {
        if (record.status == 'R' && --uses[record.source] != 0) {
          record.status = 'C';
        }
      }
    }

    /** Files of one content: each added one takes, of the next hundred, the first source both not used yet and of its
     *  base name, else the first that is either, else (a copy) the first. */
    void matchSame_() {
      const size_t size = this->store_.oidSize();
      const auto less = [&](const uint8_t * left, const uint8_t * right) noexcept {
        return std::memcmp(left, right, size) < 0;
      };
      std::vector<uint32_t> byOid(this->sources_.size());
      std::iota(byOid.begin(), byOid.end(), 0U);
      const auto oidOf = [&](uint32_t i) noexcept {
        return this->sources_[i].oid;
      };
      std::ranges::stable_sort(byOid, less, oidOf);
      for (File & to : this->added_) {
        File * best = nullptr;
        int bestScore = -1;
        int left = 100;
        for (const uint32_t i : std::ranges::equal_range(byOid, to.oid, less, oidOf)) {
          File & from = this->sources_[i];
          if ((from.uses != 0 && !this->copies_) || (from.mode != to.mode && !(from.regular && to.regular))) {
            continue;
          }
          const int score = (from.uses == 0 ? 1 : 0) + (from.base == to.base ? 1 : 0);
          if (score > bestScore) {
            best = &from;
            bestScore = score;
          }
          if (score == 2 || --left == 0) {
            break;
          }
        }
        if (best != nullptr) {
          this->match_(*best, to, GIT_SCORE_MAX);
        }
      }
    }

    /** Files alone on their side in having their base name; false too for a factor git aborts on. */
    bool matchBaseNames_() {
      const double factor = static_cast<double>(this->sameName_) / 100.0;
      if (factor < 0 || factor > 1) [[unlikely]] {
        return false;
      }
      const uint32_t least = GIT_SCORE_RENAME + static_cast<uint32_t>(factor * (GIT_SCORE_MAX - GIT_SCORE_RENAME));
      std::unordered_map<std::string_view, File *> added(this->added_.size());
      std::unordered_map<std::string_view, size_t> deleted(this->sources_.size());
      for (File & to : this->added_) {
        const auto [it, first] = added.try_emplace(to.base, &to);
        it->second = first ? &to : nullptr;
      }
      for (const File & from : this->sources_) {
        ++deleted[from.base];
      }
      for (File & from : this->sources_) {
        const auto found = added.find(from.base);
        if (found == added.end() || found->second == nullptr || deleted.find(from.base)->second != 1) {
          continue;
        }
        uint32_t score = 0;
        if (!this->score_(from, *found->second, least, score)) {
          return false;
        }
        if (score >= least) {
          this->match_(from, *found->second, score);
          this->records_[found->second->record].likened = true;  // git frees the text of a pair it matches
        }
      }
      return true;
    }

    /** Every file left against every other, the most similar pairs first; none where they are more than the limit. */
    bool matchSimilar_() {
      static constexpr size_t KEPT = 4;  // candidates an added file keeps
      const uint64_t pairs = uint64_t{this->added_.size()} * this->sources_.size();
      if (pairs == 0 || (this->limit_ != 0 && pairs > uint64_t{this->limit_} * this->limit_)) {
        return true;
      }
      std::vector<First> firsts(this->added_.size());
      if (!this->readSimilar_(firsts)) {
        return false;
      }
      std::vector<Score> scores(this->added_.size() * KEPT);
      std::vector<uint32_t> shared(this->sources_.size());
      for (uint32_t to = 0; to < this->added_.size(); ++to) {
        File & added = this->added_[to];
        const First first = firsts[to];
        if (first.from != GitDiffRecord::NONE && !this->share_(added, shared)) {
          return false;
        }
        Score * const kept = scores.data() + (to * KEPT);
        for (uint32_t from = 0; from < this->sources_.size(); ++from) {
          const File & source = this->sources_[from];
          Score score{.from = from, .to = to, .sameName = source.base == added.base};
          const uint64_t size = from <= first.from ? first.size : added.size;
          if (source.regular && fits_(source.size, size, GIT_SCORE_RENAME)) {
            score.score = static_cast<uint32_t>(uint64_t{shared[from]} * GIT_SCORE_MAX / std::max(source.size, size));
          }
          Score * worst = kept;
          for (size_t i = 1; i < KEPT; ++i) {
            worst = *worst < kept[i] ? kept + i : worst;
          }
          if (score < *worst) {
            *worst = score;
          }
        }
        added.dropped = true;  // git frees the texts of each pair it held against each other, however it ended
        this->records_[added.record].likened = true;
      }
      for (const File & to : this->added_) {
        this->known_(to) = to.read;  // git then keeps none of them in memory, but what it found of those it read
      }
      std::ranges::stable_sort(scores, std::less<>());
      for (const bool used : {false, true}) {  // the sources not used yet before any other
        for (const Score & score : scores) {
          if (score.to == GitDiffRecord::NONE || score.score < GIT_SCORE_RENAME || (used && !this->copies_)) {
            break;
          }
          File & from = this->sources_[score.from];
          File & to = this->added_[score.to];
          if ((used || from.uses == 0) && to.uses == 0) {
            this->match_(from, to, score.score);
          }
        }
      }
      return true;
    }

    /** Whether two files of these sizes may share `least` of the larger one. */
    static bool fits_(uint64_t one, uint64_t two, uint32_t least) noexcept {
      const uint64_t most = std::max(one, two);
      return most != 0 && most * (GIT_SCORE_MAX - least) >= (most - std::min(one, two)) * GIT_SCORE_MAX;
    }

    /** Finds each added file's first source of a size to share half with, and reads the sources that are one of any
     *  added file, their chunks into postings_; false where only git can tell. */
    bool readSimilar_(std::vector<First> & firsts) {
      if (std::ranges::none_of(this->sources_, &File::regular) || std::ranges::none_of(this->added_, &File::regular)) {
        return true;
      }
      if (this->unread_) {
        return false;
      }
      for (std::vector<File> * const files : {&this->sources_, &this->added_}) {
        for (File & file : *files) {
          if (file.regular && !this->readSize_(file)) {
            return false;
          }
        }
      }
      for (size_t to = 0; to < firsts.size(); ++to) {
        File & added = this->added_[to];
        if (!added.regular) {
          continue;
        }
        First & first = firsts[to];
        first.size = added.size;
        const auto fit = std::ranges::find_if(this->sources_, [&](const File & source) {
          return source.regular && fits_(source.size, added.size, GIT_SCORE_RENAME);
        });
        if (fit == this->sources_.end()) {
          continue;
        }
        first.from = static_cast<uint32_t>(fit - this->sources_.begin());
        if (this->records_[added.record].disk) {  // converted, it may be of another size for the sources after
          if (first.from != 0) {  // held against those before, whatever their size
            added.dropped = true;
            this->records_[added.record].likened = true;
          }
          if (!this->read_(added)) {
            return false;
          }
        }
      }
      for (uint32_t from = 0; from < this->sources_.size(); ++from) {
        File & source = this->sources_[from];
        for (size_t to = 0; source.regular && !source.read && to < firsts.size(); ++to) {
          const First & first = firsts[to];
          const uint64_t size = from <= first.from ? first.size : this->added_[to].size;
          if (fits_(source.size, size, GIT_SCORE_RENAME) && !this->read_(source)) {
            return false;
          }
        }
      }
      this->post_();
      return true;
    }

    /** Moves the sources' spans into postings_, by hash, bytesOf_ from here on giving a hash its place in starts_. */
    void post_() {
      std::vector<uint32_t> & ids = this->bytesOf_;
      std::vector<uint32_t> & starts = this->starts_;
      starts.assign(1, 0);  // no hash has the id 0
      for (const File & source : this->sources_) {
        for (const Span & span : source.spans) {
          uint32_t & id = ids[span.hash];
          if (id == 0) {
            id = static_cast<uint32_t>(starts.size());
            starts.push_back(0);
          }
          ++starts[id];
        }
      }
      std::partial_sum(starts.begin(), starts.end(), starts.begin());
      starts.push_back(starts.back());
      this->postings_.resize(starts.back());
      for (size_t from = this->sources_.size(); from-- > 0;) {  // each id's end steps down to its start
        for (const Span & span : std::exchange(this->sources_[from].spans, {})) {
          this->postings_[--starts[ids[span.hash]]] = {.from = static_cast<uint32_t>(from), .bytes = span.bytes};
        }
      }
      this->counted_.assign(starts.size(), 0);
    }

    /** The bytes `added` shares with each source into `shared`; false where only git can tell. */
    bool share_(File & added, std::vector<uint32_t> & shared) {
      std::ranges::fill(shared, 0U);
      const uint32_t * const ids = this->bytesOf_.data();
      uint32_t * const counted = this->counted_.data();
      std::vector<uint32_t> & met = this->hashes_;
      met.clear();
      const auto tally = [&](uint32_t hash, uint32_t bytes) {
        const uint32_t id = ids[hash];
        if (id == 0) {
          return;  // no source has it
        }
        if (counted[id] == 0) {
          met.push_back(id);
        }
        counted[id] += bytes;
      };
      if (added.read) {
        for (const Span & span : std::exchange(added.spans, {})) {
          tally(span.hash, span.bytes);
        }
      } else if (!this->readChunks_(added, tally)) {
        return false;
      }
      for (const uint32_t id : met) {
        const uint32_t bytes = std::exchange(counted[id], 0U);
        const Posting * const end = this->postings_.data() + this->starts_[id + 1];
        for (const Posting * one = this->postings_.data() + this->starts_[id]; one != end; ++one) {
          shared[one->from] += std::min(one->bytes, bytes);
        }
      }
      return true;
    }

    /** How much of the larger file the two share into `score`, 0 for two whose sizes alone keep them under `least`;
     *  false where only git can tell. */
    bool score_(File & from, File & to, uint32_t least, uint32_t & score) {
      score = 0;
      if (!from.regular || !to.regular) {
        return true;
      }
      if (this->unread_ || !this->readSize_(from) || !this->readSize_(to)) {
        return false;
      }
      if (!fits_(from.size, to.size, least)) {
        return true;
      }
      const uint64_t most = std::max(from.size, to.size);
      if (!this->read_(from) || !this->read_(to)) {
        return false;
      }
      std::ranges::sort(from.spans, {}, &Span::hash);
      std::ranges::sort(to.spans, {}, &Span::hash);
      uint64_t shared = 0;
      const Span * one = from.spans.data();
      const Span * two = to.spans.data();
      const Span * const oneEnd = one + from.spans.size();
      const Span * const twoEnd = two + to.spans.size();
      while (one != oneEnd && two != twoEnd) {
        const uint32_t oneHash = one->hash;
        const uint32_t twoHash = two->hash;
        shared += oneHash == twoHash ? std::min(one->bytes, two->bytes) : 0;
        one += oneHash <= twoHash ? 1 : 0;
        two += twoHash <= oneHash ? 1 : 0;
      }
      score = static_cast<uint32_t>(shared * GIT_SCORE_MAX / most);
      return true;
    }

    /** GitDiffRecord's, of the side `file` is. */
    bool & known_(const File & file) noexcept {
      GitDiffRecord & record = this->records_[file.record];
      return file.oid == record.to ? record.toKnown : record.fromKnown;
    }

    bool readSize_(File & file) {
      if (!file.sized) [[unlikely]] {
        file.sized = file.own
          ? this->own_(this->changes_.nameOf(this->records_[file.record]), file.oid, true, file.blob)
          : this->readStored_(file.oid, file.blob, true);
        file.size = file.blob.size;
        if (this->started_ + file.blob.start.size > git_limit_(GIT_LIMIT_DIFF_HELD)) [[unlikely]] {
          file.blob.start = GitDeltaStart();
        }
        this->started_ += file.blob.start.size;
      }
      return file.sized;
    }

    /** The blob `oid` a side names, or its size alone; a miss is damage where git finds it nowhere either. */
    bool readStored_(const uint8_t * oid, GitSizedObject & blob, bool sizeOnly) {
      if (sizeOnly ? this->store_.readSize(oid, blob) : this->store_.read(oid, blob)) [[likely]] {
        return true;
      }
      this->store_.lost(oid, false);
      return false;
    }

    /** The file's spans, in no order. */
    bool read_(File & file) {
      if (file.read) {
        return true;
      }
      if (this->bytesOf_.empty()) {
        this->bytesOf_.resize(HASHES);
      }
      uint32_t * const bytesOf = this->bytesOf_.data();
      std::vector<uint32_t> & hashes = this->hashes_;
      hashes.clear();
      const auto tally = [&](uint32_t hash, uint32_t bytes) {
        if (bytesOf[hash] == 0) {
          hashes.push_back(hash);
        }
        bytesOf[hash] += bytes;
      };
      if (!this->readChunks_(file, tally)) {
        return false;
      }
      file.spans.reserve(hashes.size());
      for (const uint32_t hash : hashes) {
        file.spans.push_back({.hash = hash, .bytes = std::exchange(bytesOf[hash], 0U)});
      }
      return true;
    }

    /** Reads the file, each of its chunks to `tally`: its hash and how many bytes it has. */
    template <typename Tally>
    bool readChunks_(File & file, const Tally & tally) {
      GitSizedObject blob = std::exchange(file.blob, GitSizedObject());
      const GitDiffRecord & record = this->records_[file.record];
      const bool disk = record.disk && file.oid == record.to;
      if (
        !blob.bytes &&
        !(disk         ? this->disk_(record, file.dropped, blob)
            : file.own ? this->own_(this->changes_.nameOf(record), file.oid, false, blob)
                       : this->readStored_(file.oid, blob, false))
      ) {
        return false;
      }
      file.read = true;
      file.size = blob.size;  // where git read a file anew, as later pairs weigh it
      this->known_(file) = true;
      bool text = false;
      if (blob.text().find("\r\n") != std::string_view::npos && !this->isText_(file, blob.text(), text)) {
        return false;
      }
      // git counts the bytes in an unsigned int
      const std::string_view content = blob.text().substr(0, static_cast<uint32_t>(blob.size));
      text ? splitText_(content, tally) : split_(content, tally);
      return true;
    }

    /** Whether git takes `file` for text, into `text`: a CRLF there counts as a LF. */
    bool isText_(const File & file, std::string_view content, bool & text) {
      if (this->contentOf_.empty()) {
        std::vector<std::string> paths;
        for (const GitDiffRecord & record : this->records_) {
          paths.emplace_back(this->changes_.nameOf(record));
        }
        this->contentOf_ = this->contents_(paths);
      }
      const Content known = this->contentOf_[file.record];
      static constexpr size_t LOOKED_AT = 8000;
      text = known == Content::TEXT ||
        (known == Content::AUTO && content.substr(0, LOOKED_AT).find('\0') == std::string_view::npos);
      return known != Content::UNKNOWN;
    }

    static constexpr uint32_t HASHES = 107927;
    static constexpr uint32_t CHUNK = 64;

    /** git's hash of a chunk, from its state after the last byte: two words, the lower half the first. */
    static uint32_t hashOf_(uint64_t state) noexcept {
      return (static_cast<uint32_t>(state) + (static_cast<uint32_t>(state >> 32U) * 0x61U)) % HASHES;
    }

    static FSH_FORCE_INLINE uint64_t step_(uint64_t state, uint8_t byte) noexcept {
      const uint64_t turned = std::rotl(state, 7);
      return (turned & 0xFFFFFFFF00000000U) | (static_cast<uint32_t>(turned) + uint32_t{byte});
    }

    /** `content` cut after each LF and at 64 bytes, each chunk to `tally`, in no order: four are hashed at once, as a
     *  byte waits for the one before it in its chunk alone. */
    template <typename Tally>
    static void split_(std::string_view content, const Tally & tally) {
      struct Lane {
        const char * at;
        uint32_t left;
        uint32_t size;
        uint64_t state;
      };
      static constexpr size_t LANES = 4;
      const char * at = content.data();
      const char * const end = at + content.size();
      const auto take = [&](Lane & lane) {
        const size_t rest = static_cast<size_t>(end - at);
        if (rest == 0) {
          return false;
        }
        uint32_t size = CHUNK;
        if (rest >= CHUNK) [[likely]] {
          const uint64_t lf = git_lf_mask(at);
          size = lf != 0 ? static_cast<uint32_t>(std::countr_zero(lf)) + 1 : CHUNK;
        } else {
          const auto * const lf = static_cast<const char *>(std::memchr(at, '\n', rest));
          size = static_cast<uint32_t>(lf != nullptr ? lf + 1 - at : end - at);
        }
        lane = {.at = at, .left = size, .size = size, .state = 0};
        at += size;
        return true;
      };
      Lane lanes[LANES];
      size_t live = 0;
      while (live < LANES && take(lanes[live])) {
        ++live;
      }
      while (live == LANES) {
        auto [a, b, c, d] = lanes;
        const uint32_t run = std::min({a.left, b.left, c.left, d.left});
        for (uint32_t i = 0; i < run; ++i) {
          a.state = step_(a.state, static_cast<uint8_t>(a.at[i]));
          b.state = step_(b.state, static_cast<uint8_t>(b.at[i]));
          c.state = step_(c.state, static_cast<uint8_t>(c.at[i]));
          d.state = step_(d.state, static_cast<uint8_t>(d.at[i]));
        }
        size_t next = 0;
        for (Lane lane : {a, b, c, d}) {
          lane.at += run;
          lane.left -= run;
          if (lane.left == 0) {
            tally(hashOf_(lane.state), lane.size);
            if (!take(lane)) {
              continue;
            }
          }
          lanes[next++] = lane;
        }
        live = next;
      }
      for (size_t i = 0; i < live; ++i) {
        Lane & lane = lanes[i];
        for (const char * const stop = lane.at + lane.left; lane.at != stop; ++lane.at) {
          lane.state = step_(lane.state, static_cast<uint8_t>(*lane.at));
        }
        tally(hashOf_(lane.state), lane.size);
      }
    }

    /** split_ of a text whose CRLFs count as LFs: a chunk's 64 bytes are those left. */
    template <typename Tally>
    static void splitText_(std::string_view content, const Tally & tally) {
      uint64_t state = 0;
      uint32_t size = 0;
      for (size_t at = 0; at < content.size(); ++at) {
        const char byte = content[at];
        if (byte == '\r' && at + 1 < content.size() && content[at + 1] == '\n') {
          continue;
        }
        state = step_(state, static_cast<uint8_t>(byte));
        if (++size == CHUNK || byte == '\n') {
          tally(hashOf_(state), size);
          state = 0;
          size = 0;
        }
      }
      if (size != 0) {
        tally(hashOf_(state), size);
      }
    }

    GitObjectStore & store_;
    const GitDiffRecords & changes_;
    std::vector<GitDiffRecord> & records_;
    const bool copies_;
    const uint32_t limit_;
    const long sameName_;
    const bool unread_;
    Contents contents_;
    DiskReader disk_;
    OwnReader own_;
    std::vector<Content> contentOf_;  // each record's, once one must tell
    std::vector<File> sources_;
    std::vector<File> added_;
    uint64_t started_ = 0;  // the bytes of the deltas the files' sizes left
    std::vector<uint32_t> bytesOf_;  // by hash, zeros between files; once post_() ran, each hash's id, 0 for none
    std::vector<uint32_t> hashes_;
    std::vector<Posting> postings_;  // by id
    std::vector<uint32_t> starts_;  // by id: where its postings start, and where the last ones end
    std::vector<uint32_t> counted_;  // by id: an added file's bytes, zeros between files
  };

}  // namespace fast_fs_hash

#endif
