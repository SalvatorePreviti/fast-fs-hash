/**
 * git-objects-core.h — git's object database read from its files: loose objects, packs (through their .idx, or the
 * multi-pack-index) and alternates, deltas resolved; an object peeled to its tree; a tree's entries.
 */

#ifndef _FAST_FS_HASH_GIT_OBJECTS_CORE_H
#define _FAST_FS_HASH_GIT_OBJECTS_CORE_H

#include "core/NonCopyable.h"
#include "git/git-damage.h"
#include "git/git-files.h"
#include "io/FileMap.h"
#include "libdeflate.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <new>
#include <set>
#include <span>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <dirent.h>
#endif

namespace fast_fs_hash {

  inline constexpr size_t GIT_OID_MAX = 32;
  inline constexpr size_t GIT_CHAIN_MAX = 10000;  // a delta or tag chain past this is a cycle: pack.depth ends at 4095
  inline constexpr size_t GIT_ALTERNATES_DEPTH = 6;  // the stores in a row git follows from the first one named

  inline uint32_t git_load32_(const uint8_t * bytes) noexcept {
    return (static_cast<uint32_t>(bytes[0]) << 24) | (static_cast<uint32_t>(bytes[1]) << 16) |
      (static_cast<uint32_t>(bytes[2]) << 8) | bytes[3];
  }

  inline uint64_t git_load64_(const uint8_t * bytes) noexcept {
    return (static_cast<uint64_t>(git_load32_(bytes)) << 32) | git_load32_(bytes + 4);
  }

  /** A number as git writes an offset (gitformat-pack(5)), `at` moved past it; false past `end` or out of range. */
  inline bool git_next_offset_(const uint8_t *& at, const uint8_t * end, uint64_t & value) noexcept {
    value = 0;
    for (;;) {
      if (at == end || (value >> 56U) != 0) [[unlikely]] {
        return false;
      }
      const uint8_t byte = *at++;
      value = (value << 7U) | (byte & 0x7FU);
      if ((byte & 0x80U) == 0) {
        return true;
      }
      ++value;
    }
  }

  /** The object id `text` spells in full as `size` bytes into `oid`; false when it is not one. */
  inline bool git_parse_oid_(std::string_view text, size_t size, uint8_t * oid) noexcept {
    if (text.size() != size * 2) {
      return false;
    }
    for (size_t i = 0; i < text.size(); ++i) {
      const char c = text[i];
      const char lower = c >= 'A' && c <= 'F' ? static_cast<char>(c + ('a' - 'A')) : c;
      const bool letter = lower >= 'a' && lower <= 'f';
      if (!letter && (c < '0' || c > '9')) {
        return false;
      }
      const auto nibble = static_cast<uint8_t>(letter ? lower - 'a' + 10 : c - '0');
      oid[i / 2] = static_cast<uint8_t>(i % 2 == 0 ? nibble << 4U : oid[i / 2] | nibble);
    }
    return true;
  }

  inline void git_append_hex_(std::string & out, const uint8_t * oid, size_t size) {
    static constexpr char DIGITS[] = "0123456789abcdef";
    const size_t at = out.size();
    out.resize(at + (size * 2));
    char * to = out.data() + at;
    for (size_t i = 0; i < size; ++i) {
      *to++ = DIGITS[oid[i] >> 4U];
      *to++ = DIGITS[oid[i] & 15U];
    }
  }

  /** Each entry of `dir` whose name is ASCII to `each(name)`, as all of git's own are; false when `dir` is there and
   *  cannot be listed. `stamp` (POSIX), where given: the folder's, git_stamp_of_'s listing one, of the descriptor
   * listed; absent where none opened. */
  template <typename Each>
  bool git_list_names_(const std::string & dir, const Each & each, GitFileStamp * stamp = nullptr) {
#ifdef _WIN32
    static_cast<void>(stamp);
    WIN32_FIND_DATAW found;
    const HANDLE listing = ::FindFirstFileW(fsh_win_file_path(dir + "/*").c_str(), &found);
    if (listing == INVALID_HANDLE_VALUE) {
      const DWORD error = ::GetLastError();
      return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
    }
    std::string name;
    do {
      name.clear();
      const wchar_t * wide = found.cFileName;
      for (; *wide != 0 && *wide < 0x80; ++wide) {
        name += static_cast<char>(*wide);
      }
      if (*wide == 0) {
        each(std::string_view(name));
      }
    } while (::FindNextFileW(listing, &found) != 0);
    const bool whole = ::GetLastError() == ERROR_NO_MORE_FILES;
    ::FindClose(listing);
    return whole;
#else
    DIR * listing = nullptr;
    if (stamp == nullptr) {
      listing = ::opendir(dir.c_str());
    } else if (const int fd = ::open(dir.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC); fd >= 0) {
      struct stat st;
      if (::fstat(fd, &st) == 0) {
        *stamp = git_stamp_of_(st, true);  // before the entries are read: one added after moves it
      }
      listing = ::fdopendir(fd);
      if (listing == nullptr) {
        const int error = errno;
        ::close(fd);
        errno = error;
      }
    }
    if (listing == nullptr) {
      return errno == ENOENT;
    }
    errno = 0;
    while (const dirent * const entry = ::readdir(listing)) {
      each(std::string_view(entry->d_name));
      errno = 0;
    }
    const bool whole = errno == 0;
    ::closedir(listing);
    return whole;
#endif
  }

  // An object's type, as a pack numbers it.
  inline constexpr uint8_t GIT_OBJECT_COMMIT = 1;
  inline constexpr uint8_t GIT_OBJECT_TREE = 2;
  inline constexpr uint8_t GIT_OBJECT_BLOB = 3;
  inline constexpr uint8_t GIT_OBJECT_TAG = 4;
  inline constexpr uint8_t GIT_PACKED_OFS_DELTA = 6;
  inline constexpr uint8_t GIT_PACKED_REF_DELTA = 7;

  /** An object's content: its copies share the bytes. */
  struct GitObject {
    std::shared_ptr<const uint8_t> bytes;
    size_t size = 0;
    uint8_t type = 0;
    bool mistaken = false;  // git gives these bytes, but parses them to nothing: the empty tree, where it is replaced
    bool packed = false;  // read from the store's packs, those of GitObjectStore::packSet()

    std::string_view text() const noexcept { return {reinterpret_cast<const char *>(this->bytes.get()), this->size}; }
  };

  /** `size` bytes not set and one more, null when there is no memory for them (SIZE_MAX: never). */
  inline std::shared_ptr<uint8_t> git_new_bytes_(size_t size) {
    if (size == SIZE_MAX) [[unlikely]] {
      return nullptr;
    }
    return {static_cast<uint8_t *>(std::malloc(size + 1)), [](uint8_t * bytes) noexcept {
              std::free(bytes);
            }};
  }

  /** The position of `oid` in `names`, `count` ids of `size` bytes, each `step` past the last, in order under a pack
   *  index's `fanout`, or the one it would take; true when it is there. */
  inline bool git_find_oid_(
    const uint8_t * fanout,
    const uint8_t * names,
    uint32_t count,
    size_t size,
    size_t step,
    const uint8_t * oid,
    uint32_t & at
  ) noexcept {
    uint32_t low = oid[0] == 0 ? 0 : git_load32_(fanout + ((oid[0] - 1) * 4));
    uint32_t high = git_load32_(fanout + (oid[0] * 4));
    if (low > high || high > count) [[unlikely]] {
      at = 0;
      return false;
    }
    while (low < high) {
      const uint32_t middle = low + ((high - low) / 2);
      const int order = std::memcmp(names + (static_cast<size_t>(middle) * step), oid, size);
      if (order == 0) {
        at = middle;
        return true;
      }
      if (order < 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    at = low;
    return false;
  }

#ifndef _WIN32
  /** Whether `map`, of a file whose open gave `st` and `error`, failed for a reason other than the file's absence or
   *  emptiness (a limit, a permission): one a later call may map. */
  inline bool git_map_failed_(const FileMap & map, const struct stat & st, int error) noexcept {
    return map.size() == 0 && (st.st_mode != 0 ? S_ISREG(st.st_mode) && st.st_size > 0 : error != ENOENT);
  }
#endif

  /** What readers made of objects, by id, as bytes of their own, kept with the packs that hold the objects: a table no
   *  call changes, read without a lock, replaced whole once a call has made records of its own (merge()). */
  class GitKeptParses : NonCopyable {
   public:
    /** The most records one keeps: about 23 MiB of them (20-byte ids, one parent each). Past it, objects are read again
     *  at each call, as where nothing is kept: git's answer for a history walked often is the commit-graph gc writes.
     */
    static constexpr size_t COUNT_MAX = size_t{1} << 18;

    /** Records as merge() publishes them: never changed after. */
    class Table : NonCopyable {
     public:
      /** The record of `oid`; empty where there is none (a record is never empty). */
      std::string_view find(const uint8_t * oid) const noexcept {
        if (this->slots_.empty()) {
          return {};
        }
        const uint32_t slot = this->slots_[this->slotAt_(oid)];
        return slot == EMPTY
          ? std::string_view()
          : std::string_view(this->bytes_).substr(this->starts_[slot], this->starts_[slot + 1] - this->starts_[slot]);
      }

      size_t count() const noexcept { return this->starts_.size() - 1; }

      /** The memory it holds. */
      size_t held() const noexcept {
        return sizeof(*this) + this->slots_.capacity() * sizeof(uint32_t) + this->ids_.capacity() +
          this->starts_.capacity() * sizeof(size_t) + this->bytes_.capacity();
      }

     private:
      friend class GitKeptParses;
      static constexpr uint32_t EMPTY = UINT32_MAX;

      explicit Table(size_t oidSize) : oidSize_(oidSize) {}

      /** Where `oid` is in slots_, or the empty slot it would take. */
      size_t slotAt_(const uint8_t * oid) const noexcept {
        const size_t mask = this->slots_.size() - 1;
        for (size_t at = git_load32_(oid) & mask;; at = (at + 1) & mask) {
          const uint32_t slot = this->slots_[at];
          if (
            slot == EMPTY || std::memcmp(this->ids_.data() + (size_t{slot} * this->oidSize_), oid, this->oidSize_) == 0
          ) {
            return at;
          }
        }
      }

      /** Adds a record of an id it does not hold, while there is room (slots_ sized for COUNT_MAX or less). */
      void add_(const uint8_t * oid, std::string_view record) {
        uint32_t & slot = this->slots_[this->slotAt_(oid)];
        if (slot == EMPTY) {
          slot = static_cast<uint32_t>(this->count());
          this->ids_.insert(this->ids_.end(), oid, oid + this->oidSize_);
          this->bytes_.append(record);
          this->starts_.push_back(this->bytes_.size());
        }
      }

      size_t oidSize_;
      std::vector<uint32_t> slots_;  // of the records, by id: a power of two, at most half taken
      std::vector<uint8_t> ids_;
      std::vector<size_t> starts_ = {0};  // of each record in bytes_, then its end
      std::string bytes_;
    };

    /** One call's records, its own until merge(), in a Table's layout without its slots: of ids each loaded once. */
    class Batch {
     public:
      /** Opens the record of `oid`: what is appended to the text it gives until close() is that record. */
      std::string & open(const uint8_t * oid, size_t oidSize) {
        this->ids_.insert(this->ids_.end(), oid, oid + oidSize);
        return this->bytes_;
      }

      void close() { this->starts_.push_back(this->bytes_.size()); }

      size_t count() const noexcept { return this->starts_.size() - 1; }

     private:
      friend class GitKeptParses;
      std::vector<uint8_t> ids_;
      std::vector<size_t> starts_ = {0};
      std::string bytes_;
    };

    GitKeptParses(size_t oidSize) : oidSize_(oidSize), table_(std::shared_ptr<const Table>(new Table(oidSize))) {}

    ~GitKeptParses() {
      if (this->held_ != nullptr) {
        this->held_->fetch_sub(static_cast<int64_t>(this->table_->held()), std::memory_order_relaxed);
      }
    }

    /** Counts what it holds into `held` from here on: the bytes its owner reports to JS. */
    void count(std::shared_ptr<std::atomic<int64_t>> held) {
      const std::scoped_lock lock(this->mutex_);
      if (this->held_ == nullptr) {
        this->held_ = std::move(held);
        this->held_->fetch_add(static_cast<int64_t>(this->table_->held()), std::memory_order_relaxed);
      }
    }

    /** The records as now: a call takes them once and reads them without a lock. */
    std::shared_ptr<const Table> table() const {
      const std::scoped_lock lock(this->mutex_);
      return this->table_;
    }

    /** Publishes the records of `batch` it does not hold, up to COUNT_MAX, in a table of their own: one that holds none
     *  takes the batch's memory, as the call that makes the records is the one that pays for them. Empties it. */
    void merge(Batch & batch) {
      if (batch.count() == 0) {
        return;
      }
      const std::scoped_lock lock(this->mutex_);
      const Table & old = *this->table_;
      const size_t count = std::min(COUNT_MAX, old.count() + batch.count());
      if (count == old.count()) {
        return;
      }
      auto table = std::shared_ptr<Table>(new Table(this->oidSize_));
      size_t slots = 256;
      while (slots < count * 2) {
        slots *= 2;
      }
      table->slots_.assign(slots, Table::EMPTY);
      if (old.count() == 0) {
        batch.ids_.resize(count * this->oidSize_);
        batch.starts_.resize(count + 1);
        batch.bytes_.resize(batch.starts_.back());
        table->ids_ = std::move(batch.ids_);
        table->starts_ = std::move(batch.starts_);
        table->bytes_ = std::move(batch.bytes_);
        for (uint32_t i = 0; i < count; ++i) {
          table->slots_[table->slotAt_(table->ids_.data() + (size_t{i} * this->oidSize_))] = i;
        }
      } else {
        table->ids_.reserve(count * this->oidSize_);
        table->starts_.reserve(count + 1);
        table->bytes_.reserve(old.bytes_.size() + batch.bytes_.size());
        for (const Table * from : {&old, static_cast<const Table *>(nullptr)}) {
          const auto & ids = from != nullptr ? from->ids_ : batch.ids_;
          const auto & starts = from != nullptr ? from->starts_ : batch.starts_;
          const std::string_view bytes = from != nullptr ? from->bytes_ : batch.bytes_;
          for (size_t i = 0; i + 1 < starts.size() && table->count() < count; ++i) {
            table->add_(ids.data() + (i * this->oidSize_), bytes.substr(starts[i], starts[i + 1] - starts[i]));
          }
        }
      }
      if (this->held_ != nullptr) {
        this->held_->fetch_add(
          static_cast<int64_t>(table->held()) - static_cast<int64_t>(old.held()), std::memory_order_relaxed
        );
      }
      this->table_ = std::move(table);
      batch = Batch();
    }

   private:
    size_t oidSize_;
    mutable std::mutex mutex_;  // the two below
    std::shared_ptr<const Table> table_;
    std::shared_ptr<std::atomic<int64_t>> held_;  // the owner's count of what it reports, once count() gave it
  };

  /** A pack and its .idx, each mapped once asked for, by whichever thread asks first: a GitPackSet's are shared. */
  class GitPack : NonCopyable {
   public:
    static constexpr uint64_t NOT_HERE = 0;  // no object starts there: the header does

    /** `stem`: the pack's path but for its `.pack`. */
    GitPack(std::string stem, size_t oidSize) : stem_(std::move(stem)), oidSize_(oidSize) {}

    /** The pack's bytes, its trailing checksum left out; empty when it cannot be read as a pack: damaged() tells
     *  whether git wrote it otherwise. */
    std::string_view data() {
      std::call_once(this->dataOnce_, [this] {
        bool there = false;
        FileMap map = this->map_(this->stem_ + ".pack", there);
        const uint8_t * const bytes = map.data();
        const bool whole = map.size() >= 12 + this->oidSize_ && std::memcmp(bytes, "PACK", 4) == 0;
        if (whole && git_load32_(bytes + 4) != 2 && git_load32_(bytes + 4) != 3) {
          return;  // of a version git does not write: only git can tell what it holds
        }
        if (!whole || (this->indexed_.load(std::memory_order_acquire) && !this->isIndexed_(map))) [[unlikely]] {
          this->damaged_.store(there && !this->failed(), std::memory_order_release);  // cut short, or another's
          return;
        }
        this->data_ = std::move(map);
      });
      const size_t size = this->data_.size();
      return {reinterpret_cast<const char *>(this->data_.data()), size == 0 ? 0 : size - this->oidSize_};
    }

    /** Whether the pack's file, as it is now and not as data() may have it from before, starts as a pack and ends as
     *  its .idx says. */
    bool stands() {
      const bool indexed = this->hasIndex();
      const FileMap map(this->stem_ + ".pack");
      return map.size() >= 12 + this->oidSize_ && std::memcmp(map.data(), "PACK", 4) == 0 &&
        (!indexed || this->isIndexed_(map));
    }

    /** Whether the .idx reads as one (gitformat-pack(5), version 2, or 1: each id after its offset); where not,
     *  damaged() tells whether git wrote it otherwise. */
    bool hasIndex() {
      std::call_once(this->indexOnce_, [this] {
        bool there = false;
        FileMap map = this->map_(this->stem_ + ".idx", there);
        static constexpr uint8_t START[8] = {0xFF, 't', 'O', 'c', 0, 0, 0, 2};
        const size_t ends = 2 * this->oidSize_;
        if (map.size() >= 8 && std::memcmp(map.data(), START, 4) == 0 && git_load32_(map.data() + 4) != 2) {
          return;  // of a version git does not write: only git can tell what it holds
        }
        if (map.size() < FANOUT + ends) [[unlikely]] {
          this->indexDamaged_.store(there && !this->failed(), std::memory_order_release);
          return;
        }
        const bool first = std::memcmp(map.data(), START, 4) != 0;
        const size_t names = FANOUT + (first ? 0 : sizeof(START));
        const uint32_t count = git_load32_(map.data() + names - 4);
        const uint64_t fixed = names + (static_cast<uint64_t>(count) * (this->oidSize_ + (first ? 4 : 8))) + ends;
        if (first ? map.size() == fixed : map.size() >= fixed && std::memcmp(map.data(), START, sizeof(START)) == 0) {
          this->index_ = std::move(map);
          this->count_ = count;
          this->step_ = this->oidSize_ + (first ? 4 : 0);
          this->names_ = this->index_.data() + names + (first ? 4 : 0);
          this->fanout_ = this->index_.data() + names - FANOUT;
          this->offsets_ = first ? nullptr : this->name(count) + (static_cast<size_t>(count) * 4);
          this->large_ = (this->index_.size() - fixed) / 8;
          this->indexed_.store(true, std::memory_order_release);
        } else [[unlikely]] {
          this->indexDamaged_.store(true, std::memory_order_release);
        }
      });
      return this->index_.size() != 0;
    }

    /** After data() came out empty: whether the pack is there, opened, and not as git writes one. */
    bool damaged() const noexcept { return this->damaged_.load(std::memory_order_acquire); }

    /** After hasIndex() was false: whether the .idx is there, opened, and not as git writes one. */
    bool indexDamaged() const noexcept { return this->indexDamaged_.load(std::memory_order_acquire); }

    /** hasIndex()'s answer needed: the objects it lists. */
    uint32_t count() const noexcept { return this->count_; }
    const uint8_t * name(uint32_t at) const noexcept { return this->names_ + (static_cast<size_t>(at) * this->step_); }
    bool find(const uint8_t * oid, uint32_t & at) const noexcept {
      return git_find_oid_(this->fanout_, this->names_, this->count_, this->oidSize_, this->step_, oid, at);
    }

    /** Where `oid` starts in data(), else NOT_HERE. */
    uint64_t offsetOf(const uint8_t * oid) {
      uint32_t at = 0;
      if (!this->hasIndex() || !this->find(oid, at)) {
        return NOT_HERE;
      }
      const uint8_t * const offsets = this->offsets_;
      if (offsets == nullptr) [[unlikely]] {
        return git_load32_(this->name(at) - 4);
      }
      const uint32_t offset = git_load32_(offsets + (static_cast<size_t>(at) * 4));
      if ((offset & 0x80000000U) == 0) [[likely]] {
        return offset;
      }
      const uint32_t large = offset & 0x7FFFFFFFU;
      return large < this->large_
        ? git_load64_(offsets + (static_cast<size_t>(this->count_) * 4) + (static_cast<size_t>(large) * 8))
        : NOT_HERE;
    }

    /** Whether a map of it failed for a reason a later call may not meet (git_map_failed_). */
    bool failed() const noexcept { return this->failed_.load(std::memory_order_acquire); }

    std::string path() const { return this->stem_ + ".pack"; }

    std::string indexPath() const { return this->stem_ + ".idx"; }

   private:
    /** Whether `map`, of the pack, ends in the checksum the .idx, read, names: it is the pack that was made for. */
    bool isIndexed_(const FileMap & map) const noexcept {
      const uint8_t * const named = this->index_.data() + this->index_.size() - (2 * this->oidSize_);
      return std::memcmp(map.data() + map.size() - this->oidSize_, named, this->oidSize_) == 0;
    }

    static constexpr size_t FANOUT = size_t{256} * 4;

    /** `there`: whether the file is there, one that does not map now included. */
    FileMap map_(const std::string & path, bool & there) {
#ifdef _WIN32
      int opened = 0;
      FileMap map(path, &opened);
      there = opened != 0;
      const bool failed = opened < 0;
#else
      struct stat st{};
      FileMap map(path, &st);
      there = st.st_mode != 0 || errno != ENOENT;
      const bool failed = git_map_failed_(map, st, errno);
#endif
      if (failed) [[unlikely]] {
        this->failed_.store(true, std::memory_order_release);
      }
      return map;
    }

    std::string stem_;
    size_t oidSize_;
    FileMap data_;
    FileMap index_;  // the next three are in it
    const uint8_t * fanout_ = nullptr;
    const uint8_t * names_ = nullptr;
    const uint8_t * offsets_ = nullptr;  // null: each is before its name
    size_t step_ = 0;  // from one name to the next
    uint32_t count_ = 0;
    uint64_t large_ = 0;  // the 64-bit offsets it has room for
    std::once_flag dataOnce_;
    std::once_flag indexOnce_;
    std::atomic<bool> indexed_{false};  // index_ holds the .idx: data() checks the pack against it
    std::atomic<bool> failed_{false};
    std::atomic<bool> damaged_{false};
    std::atomic<bool> indexDamaged_{false};
  };

  /** An objects folder's multi-pack-index (gitformat-pack(5), version 1, of one layer): the packs' own .idx files say
   *  the same where it is absent or of another form. */
  class GitMultiPackIndex {
   public:
    GitMultiPackIndex() noexcept = default;

    /** Its packs' names as it orders them, `pack-….idx`, into `packs`; false when there is none to use. `stamp`
     *  (POSIX): the file's, of the descriptor mapped; absent where none opened. */
    bool open(const std::string & packFolder, size_t oidSize, std::vector<std::string> & packs, GitFileStamp & stamp) {
#ifdef _WIN32
      static_cast<void>(stamp);
      FileMap map(packFolder + "/multi-pack-index");
#else
      struct stat st;
      FileMap map(packFolder + "/multi-pack-index", &st);
      this->failed_ = git_map_failed_(map, st, errno);
      stamp = git_stamp_of_(st);
#endif
      const uint8_t * const bytes = map.data();
      const size_t size = map.size();
      if (
        size < 12 || std::memcmp(bytes, "MIDX", 4) != 0 || bytes[4] != 1 || bytes[5] != (oidSize == 20 ? 1 : 2) ||
        bytes[7] != 0
      ) {
        return false;
      }
      const size_t chunks = bytes[6];
      const uint32_t packCount = git_load32_(bytes + 8);
      if (size < 12 + ((chunks + 1) * 12)) {
        return false;
      }
      const auto chunk = [&](const char * id, size_t & length) -> const uint8_t * {
        for (size_t i = 0; i < chunks; ++i) {
          const uint8_t * const row = bytes + 12 + (i * 12);
          if (std::memcmp(row, id, 4) == 0) {
            const uint64_t from = git_load64_(row + 4);
            const uint64_t to = git_load64_(row + 16);
            if (from > to || to > size) {
              return nullptr;
            }
            length = static_cast<size_t>(to - from);
            return bytes + from;
          }
        }
        return nullptr;
      };
      size_t namesSize = 0;
      size_t fanoutSize = 0;
      size_t oidsSize = 0;
      size_t offsetsSize = 0;
      size_t largeSize = 0;
      const uint8_t * const names = chunk("PNAM", namesSize);
      this->fanout_ = chunk("OIDF", fanoutSize);
      this->names_ = chunk("OIDL", oidsSize);
      this->offsets_ = chunk("OOFF", offsetsSize);
      this->largeOffsets_ = chunk("LOFF", largeSize);
      if (names == nullptr || this->fanout_ == nullptr || fanoutSize != 1024 || this->names_ == nullptr) {
        return false;
      }
      this->count_ = git_load32_(this->fanout_ + 1020);
      this->large_ = largeSize / 8;
      if (this->offsets_ == nullptr || oidsSize / oidSize < this->count_ || offsetsSize / 8 < this->count_) {
        return false;
      }
      const std::string_view list(reinterpret_cast<const char *>(names), namesSize);
      for (size_t start = 0; packs.size() < packCount;) {
        const size_t end = list.find('\0', start);
        if (end == std::string_view::npos || !list.substr(start, end - start).ends_with(".idx")) {
          packs.clear();
          return false;
        }
        packs.emplace_back(list.substr(start, end - start));
        start = end + 1;
      }
      this->map_ = std::move(map);
      this->oidSize_ = oidSize;
      return true;
    }

    uint32_t count() const noexcept { return this->count_; }
    const uint8_t * name(uint32_t at) const noexcept {
      return this->names_ + (static_cast<size_t>(at) * this->oidSize_);
    }

    /** Whether open() failed to map it for a reason a later call may not meet (git_map_failed_). */
    bool failed() const noexcept { return this->failed_; }
    bool find(const uint8_t * oid, uint32_t & at) const noexcept {
      return git_find_oid_(this->fanout_, this->names_, this->count_, this->oidSize_, this->oidSize_, oid, at);
    }

    /** Where `oid` is: the pack's place in open()'s list and its offset there, else GitPack::NOT_HERE. */
    std::pair<uint32_t, uint64_t> offsetOf(const uint8_t * oid) const noexcept {
      uint32_t at = 0;
      if (this->count_ == 0 || !this->find(oid, at)) {
        return {0, GitPack::NOT_HERE};
      }
      const uint8_t * const row = this->offsets_ + (static_cast<size_t>(at) * 8);
      const uint32_t offset = git_load32_(row + 4);
      if ((offset & 0x80000000U) == 0 || this->largeOffsets_ == nullptr) [[likely]] {
        return {git_load32_(row), offset};
      }
      const uint32_t large = offset & 0x7FFFFFFFU;
      return {
        git_load32_(row),
        large < this->large_ ? git_load64_(this->largeOffsets_ + (static_cast<size_t>(large) * 8)) : GitPack::NOT_HERE
      };
    }

   private:
    FileMap map_;
    size_t oidSize_ = 0;
    const uint8_t * fanout_ = nullptr;
    const uint8_t * names_ = nullptr;
    const uint8_t * offsets_ = nullptr;
    const uint8_t * largeOffsets_ = nullptr;
    uint64_t large_ = 0;
    uint32_t count_ = 0;
    bool failed_ = false;
  };

  /** The packs of a store's objects folders as one listing finds them (git's prepare_packed_git): each folder's
   *  multi-pack-index and packs, each mapped once asked for. Read-only once listed, so calls share one:
   *  GitRepository::packs keeps it while each pack folder and multi-pack-index has the stamp it was read with. */
  class GitPackSet : NonCopyable {
   public:
    struct Folder {
      std::vector<std::unique_ptr<GitPack>> packs;  // the multi-pack-index's in its order, then the others
      size_t covered = 0;  // how many are the multi-pack-index's
      GitMultiPackIndex index;
      bool multi = false;
      GitFileStamp listed;  // the pack folder's, of the descriptor listed (POSIX)
      GitFileStamp midx;  // the multi-pack-index's, of the descriptor mapped (POSIX)
    };

    /** Lists the pack folder of each objects folder of `folders`. */
    GitPackSet(std::vector<std::string> folders, size_t oidSize) :
      paths_(std::move(folders)), oidSize_(oidSize), parses_(oidSize) {
      const auto started =
        std::chrono::duration_cast<std::chrono::seconds>(std::chrono::system_clock::now().time_since_epoch());
      this->folders_.resize(this->paths_.size());
      for (size_t f = 0; f < this->paths_.size(); ++f) {
        Folder & folder = this->folders_[f];
        const std::string in = this->paths_[f] + "/pack";
        std::vector<std::string> covered;
        folder.multi = folder.index.open(in, oidSize, covered, folder.midx);
        folder.covered = covered.size();
        const auto add = [&](std::string_view name) {
          name.remove_suffix(4);
          folder.packs.push_back(std::make_unique<GitPack>((in + "/").append(name), oidSize));
        };
        for (const std::string & name : covered) {
          add(name);
        }
        std::ranges::sort(covered);
        std::vector<std::string> indexes;
        std::vector<std::string> packs;
        const bool listed = git_list_names_(
          in,
          [&](std::string_view name) {
            if (name.ends_with(".pack")) {
              packs.emplace_back(name);
            } else if (name.ends_with(".idx") && !std::ranges::binary_search(covered, name)) {
              indexes.emplace_back(name);
            } else if (name.ends_with(".promisor")) {
              this->promised_ = true;
            }
          },
          &folder.listed
        );
        std::ranges::sort(packs);
        for (const std::string & name : indexes) {
          if (std::ranges::binary_search(packs, name.substr(0, name.size() - 4) + ".pack")) {
            add(name);  // git takes no index without its pack
          }
        }
        this->whole_ = this->whole_ && listed;
        // A folder changed within the second it was listed in may change again under the same mtime (git's racy
        // rule); a second more, as a file's clock may lag the system's by a tick, and FAT counts 2 s
        const auto changed =
          std::chrono::duration_cast<std::chrono::seconds>(std::chrono::nanoseconds(folder.listed.mtime));
        this->settled_ = this->settled_ && !folder.index.failed() && changed + std::chrono::seconds(1) < started;
      }
      this->settled_ = this->settled_ && this->whole_;  // a listing that failed may not fail at the next call
    }

    const std::vector<Folder> & folders() const noexcept { return this->folders_; }

    /** Whether `reads`(pack, offset) is true of a copy of `oid` in the packs, tried in their order. */
    template <typename Reads>
    bool find(const uint8_t * oid, const Reads & reads) const {
      for (const Folder & folder : this->folders_) {
        if (folder.multi) {
          const auto [at, offset] = folder.index.offsetOf(oid);
          if (offset != GitPack::NOT_HERE && at < folder.covered && reads(*folder.packs[at], offset)) {
            return true;
          }
        }
        for (size_t i = folder.covered; i < folder.packs.size(); ++i) {
          const uint64_t offset = folder.packs[i]->offsetOf(oid);
          if (offset != GitPack::NOT_HERE && reads(*folder.packs[i], offset)) {
            return true;
          }
        }
      }
      return false;
    }

    /** Whether every pack folder could be listed. */
    bool whole() const noexcept { return this->whole_; }

    /** Whether a pack folder holds a .promisor: a partial clone, where git fetches an object it misses. */
    bool promised() const noexcept { return this->promised_; }

    /** Whether to keep it for the calls after: each pack folder was listed whole, last changed over a second before
     *  its listing started, and nothing in it failed to map but for its absence or content (git_map_failed_). */
    bool keepable() const noexcept {
      return this->settled_ && std::ranges::none_of(this->folders_, [](const Folder & folder) {
               return std::ranges::any_of(folder.packs, [](const std::unique_ptr<GitPack> & pack) {
                 return pack->failed();
               });
             });
    }

    /** Has kept() give its records from here on, their memory counted into `held`: GitRepository::packs keeps the set,
     *  which its objects outlive. */
    void keep(std::shared_ptr<std::atomic<int64_t>> held) const {
      this->parses_.count(std::move(held));
      this->kept_.store(true, std::memory_order_release);
    }

    /** What readers made of objects read from these packs, which stay as long as the set does; null until keep(), as a
     *  set of one call alone holds none. */
    GitKeptParses * kept() const noexcept {
      return this->kept_.load(std::memory_order_acquire) ? &this->parses_ : nullptr;
    }

#ifndef _WIN32
    /** A digest of what current() compares. */
    uint64_t key() const noexcept {
      uint64_t key = this->folders_.size();
      for (const Folder & folder : this->folders_) {
        key = git_stamp_key_(git_stamp_key_(key, folder.listed), folder.midx);
      }
      return key;
    }

    /** Whether it is what listing its folders would give now: each pack folder and multi-pack-index as it was, and
     *  still keepable(). */
    bool current() const {
      if (!this->keepable()) {
        return false;
      }
      for (size_t f = 0; f < this->paths_.size(); ++f) {
        const std::string in = this->paths_[f] + "/pack";
        struct stat st{};
        const GitFileStamp listed = ::stat(in.c_str(), &st) == 0 ? git_stamp_of_(st, true) : GitFileStamp();
        if (
          listed != this->folders_[f].listed || git_stamp_(in + "/multi-pack-index", false) != this->folders_[f].midx
        ) {
          return false;
        }
      }
      return true;
    }
#endif

   private:
    std::vector<std::string> paths_;
    size_t oidSize_;
    std::vector<Folder> folders_;
    bool whole_ = true;
    bool promised_ = false;
    bool settled_ = true;
    mutable std::atomic<bool> kept_ = false;
    mutable GitKeptParses parses_;
  };

  /** The id the commit or tag `object` leads to into `oid`, and the type git has it be, whatever is read for it, into
   *  `type`; false where it does not tell. */
  inline bool git_led_to_(const GitObject & object, size_t oidSize, uint8_t * oid, uint8_t & type) {
    const bool isCommit = object.type == GIT_OBJECT_COMMIT;
    const std::string_view key = isCommit ? "tree " : "object ";
    const std::string_view text = object.text();
    if (!text.starts_with(key) || !git_parse_oid_(text.substr(key.size(), oidSize * 2), oidSize, oid)) {
      return false;
    }
    const std::string_view after = text.substr(key.size() + (oidSize * 2));
    type = isCommit                          ? GIT_OBJECT_TREE
      : after.starts_with("\ntype commit\n") ? GIT_OBJECT_COMMIT
      : after.starts_with("\ntype tree\n")   ? GIT_OBJECT_TREE
      : after.starts_with("\ntype blob\n")   ? GIT_OBJECT_BLOB
      : after.starts_with("\ntype tag\n")    ? GIT_OBJECT_TAG
                                             : uint8_t{0};
    return type != 0;
  }

  /** The objects git reads in place of others (git-replace(1)). */
  class GitReplacements {
   public:
    /** `by` is read for `of`; null: nothing is. */
    void add(const uint8_t * of, const uint8_t * by, size_t oidSize) {
      Row & row = this->rows_.emplace_back();
      std::memcpy(row.of.data(), of, oidSize);
      if (by != nullptr) {
        std::memcpy(row.by.data(), by, oidSize);
      }
    }

    /** After the last add(); false where one object is replaced twice, which git fails on. */
    bool sort() {
      std::ranges::sort(this->rows_, {}, &Row::of);
      return std::ranges::adjacent_find(this->rows_, {}, &Row::of) == this->rows_.end();
    }

    bool empty() const noexcept { return this->rows_.empty(); }

    /** The id of what git reads for `oid`: `oid` itself where nothing replaces it, the null one for nothing; null
     *  where more replacements follow each other than git follows. */
    const uint8_t * of(const uint8_t * oid, size_t oidSize) const noexcept {
      for (size_t depth = 0; depth < DEPTH_MAX; ++depth) {
        const auto row = std::ranges::partition_point(this->rows_, [&](const Row & one) {
          return std::memcmp(one.of.data(), oid, oidSize) < 0;
        });
        if (row == this->rows_.end() || std::memcmp(row->of.data(), oid, oidSize) != 0) {
          return oid;
        }
        oid = row->by.data();
      }
      return nullptr;
    }

   private:
    static constexpr size_t DEPTH_MAX = 5;  // the ids git looks up, the last of which must not be replaced

    struct Row {
      std::array<uint8_t, GIT_OID_MAX> of{};
      std::array<uint8_t, GIT_OID_MAX> by{};
    };

    std::vector<Row> rows_;
  };

  /** A chain of objects git follows to the one a reader wants (a tag to its object, a commit to its tree), judged as
   *  one by GitObjectStore::misled. */
  struct GitChain {
    std::array<uint8_t, GIT_OID_MAX> entry{};  // the tree's or the index's entry it starts from, where `entered`
    bool entered = false;  // it starts from an entry, not from a name the caller gave
    bool replaced = false;  // a replacement led on: what comes after is git's to judge
  };

  /** What a chain came to where it fails a reader. */
  enum class GitChainFault : uint8_t {
    GONE,  // an object of it is not there
    MISTYPED,  // an object of another type than the one before it says
    ENDS,  // an end the reader takes nothing from, as a blob where it wants a tree
  };

  /** A packed object's delta, inflated whole to find the object's size. */
  struct GitDeltaStart {
    std::shared_ptr<const GitPackSet> packs;  // which `pack` is of
    const GitPack * pack = nullptr;
    uint64_t offset = 0;
    std::unique_ptr<uint8_t[]> bytes;  // null: none
    size_t size = 0;
  };

  /** An object sized to be read later. */
  struct GitSizedObject : GitObject {
    GitDeltaStart start;

    /** The bytes it holds. */
    size_t held() const noexcept {
      return (this->bytes != nullptr ? this->size : 0) + (this->start.bytes != nullptr ? this->start.size : 0);
    }

    /** Forgets them, the size alone known. */
    void drop() noexcept {
      this->bytes = nullptr;
      this->start = GitDeltaStart();
    }
  };

  /** Objects read from the packs of one set, kept for others that are deltas of them. One thread's until share(). */
  class GitPackBases : NonCopyable {
   public:
    /** The largest object it keeps: a larger one's bytes are its reader's alone. */
    static constexpr size_t KEPT_MAX = size_t{4} << 20;

    /** Lets any thread call it, once those that will are started after: a lock at each delta costs one thread alone. */
    void share() noexcept { this->shared_ = true; }

    /** The object at `offset` of `pack` into `out`; false where it is not kept. */
    bool find(const GitPack & pack, uint64_t offset, GitObject & out) {
      const std::unique_lock lock = this->lock_();
      if (this->known_.empty()) {
        return false;
      }
      const Known & known = this->slot_(pack, offset);
      if (known.pack != &pack || known.offset != offset) {
        return false;
      }
      out = known.object;
      return true;
    }

    void keep(const GitPack & pack, uint64_t offset, const GitObject & object) {
      if (object.size > KEPT_MAX) [[unlikely]] {
        return;
      }
      const std::unique_lock lock = this->lock_();
      if (this->known_.empty()) {
        this->known_.resize(SLOTS);
      }
      Known & slot = this->slot_(pack, offset);
      this->bytes_ += object.size - slot.object.size;
      slot = Known{.pack = &pack, .offset = offset, .object = object};
      while (this->bytes_ > BYTES) {
        this->next_ = (this->next_ + 1) % SLOTS;
        this->bytes_ -= this->known_[this->next_].object.size;
        this->known_[this->next_] = Known();
      }
    }

   private:
    struct Known {
      const GitPack * pack = nullptr;
      uint64_t offset = 0;
      GitObject object;
    };

    static constexpr size_t SLOTS = 1024;
    static constexpr size_t BYTES = 8 * KEPT_MAX;

    Known & slot_(const GitPack & pack, uint64_t offset) {
      const uint64_t key = (offset ^ reinterpret_cast<uintptr_t>(&pack)) * 0x9E3779B97F4A7C15ULL;
      return this->known_[key >> 54U];
    }

    std::unique_lock<std::mutex> lock_() {
      return this->shared_ ? std::unique_lock(this->mutex_) : std::unique_lock(this->mutex_, std::defer_lock);
    }

    bool shared_ = false;
    std::mutex mutex_;  // all below, once shared
    std::vector<Known> known_;
    size_t bytes_ = 0;
    size_t next_ = 0;
  };

  /** Reads objects out of packs: what one read changes, so a thread that reads beside others has its own. */
  class GitObjectReader : NonCopyable {
   public:
    // Room in which the first bytes of any deflate stream fit, even those of a block stored as it was.
    static constexpr size_t START_ROOM = size_t{65} << 10;

    /** `bases`: of the packs it reads; `most`: the largest object or delta it makes room for, reading none that
     *  needs more. */
    GitObjectReader(size_t oidSize, std::shared_ptr<GitPackBases> bases, size_t most = SIZE_MAX) :
      oidSize_(oidSize), most_(most), bases_(std::move(bases)), inflater_(::libdeflate_alloc_decompressor()) {}

    ~GitObjectReader() { ::libdeflate_free_decompressor(this->inflater_); }

    /** Null for want of memory: then nothing is read. */
    libdeflate_decompressor * inflater() const noexcept { return this->inflater_; }

    /** Whether the last readAt failed for want of memory. */
    bool starved() const noexcept { return this->starved_; }

    const std::shared_ptr<GitPackBases> & bases() const noexcept { return this->bases_; }

    /** Reads other packs from here on, `bases` theirs. */
    void rebase(std::shared_ptr<GitPackBases> bases) noexcept { this->bases_ = std::move(bases); }

    /** The object `oid`, sized in `out`, out of `packs`, taking up the delta its size left there; false where they
     *  hold none, or the first copy found does not read: then GitObjectStore's to read, and to tell. */
    bool read(const GitPackSet & packs, const uint8_t * oid, GitSizedObject & out) {
      if (out.size > this->most_) [[unlikely]] {
        return false;
      }
      bool read = false;
      packs.find(oid, [&](GitPack & pack, uint64_t offset) {
        read = this->inflater_ != nullptr && this->readAt(pack, offset, out, false, &out.start);
        return true;
      });
      if (read) [[likely]] {
        out.packed = true;
        out.start = GitDeltaStart();
      }
      return read;
    }

    /** The object at `offset` of `pack`: its chain of deltas followed down to a whole object, then applied back up.
     *  `start`: readSize's or read's, or null. */
    bool readAt(GitPack & pack, uint64_t offset, GitObject & out, bool sizeOnly, GitDeltaStart * start) {
      const std::string_view view = pack.data();
      const auto * const data = reinterpret_cast<const uint8_t *>(view.data());
      const uint8_t * const end = data + view.size();
      this->starved_ = false;
      this->deltas_.clear();
      if (sizeOnly && start != nullptr) {
        *start = GitDeltaStart();  // another copy's, which did not read
      }
      GitObject object;
      for (;;) {
        if (this->bases_->find(pack, offset, object)) {
          break;
        }
        if (offset < 12 || offset >= view.size()) [[unlikely]] {
          return false;
        }
        const uint8_t * at = data + offset;
        uint8_t type = 0;
        uint64_t size = 0;
        if (!packedHead(at, end, type, size)) [[unlikely]] {
          return false;
        }
        const bool whole = type >= GIT_OBJECT_COMMIT && type <= GIT_OBJECT_TAG;
        if (sizeOnly && whole) {
          out = GitObject{.size = static_cast<size_t>(size), .type = type};
          return true;
        }
        const uint64_t base = whole ? GitPack::NOT_HERE : this->deltaBase_(pack, offset, type, at, end);
        if (!whole && base == GitPack::NOT_HERE) [[unlikely]] {
          return false;
        }
        if (sizeOnly) {
          if (!this->readDeltaSize_(at, end, size, out, start)) [[unlikely]] {
            return false;
          }
          if (start != nullptr && start->bytes != nullptr) {
            start->pack = &pack;
            start->offset = offset;
          }
          return true;
        }
        if (size > this->most_) [[unlikely]] {
          return false;
        }
        // Deflate gives at most 1032 bytes for one: a size past that is no reason to take memory.
        if (size / 1032 > static_cast<uint64_t>(end - at)) [[unlikely]] {
          return false;
        }
        if (whole) {
          const std::shared_ptr<uint8_t> bytes = git_new_bytes_(static_cast<size_t>(size));
          if (!bytes) [[unlikely]] {
            this->starved_ = true;
            return false;
          }
          if (!this->inflate(at, end, bytes.get(), static_cast<size_t>(size))) [[unlikely]] {
            return false;
          }
          object = GitObject{.bytes = bytes, .size = static_cast<size_t>(size), .type = type};
          this->bases_->keep(pack, offset, object);
          break;
        }
        if (this->deltas_.size() == GIT_CHAIN_MAX) [[unlikely]] {
          return false;
        }
        this->deltas_.push_back({.offset = offset, .data = at, .size = static_cast<size_t>(size)});
        offset = base;
      }
      for (; !this->deltas_.empty(); this->deltas_.pop_back()) {
        const Delta & delta = this->deltas_.back();
        const bool started =
          start != nullptr && start->bytes != nullptr && start->pack == &pack && start->offset == delta.offset;
        if (
          !started &&
          (!this->makeDeltaRoom_(delta.size) || !this->inflate(delta.data, end, this->delta_.get(), delta.size))
        ) [[unlikely]] {
          return false;
        }
        const std::span<const uint8_t> bytes =
          started ? std::span(start->bytes.get(), start->size) : std::span(this->delta_.get(), delta.size);
        if (!this->applyDelta_(object, bytes)) [[unlikely]] {
          return false;
        }
        this->bases_->keep(pack, delta.offset, object);
      }
      out = std::move(object);
      return true;
    }

    /** read(), but a blob that lies whole there by startAt, kept as no base; `cut`: whether `out` is its start alone.
     */
    bool readOrStart(const GitPackSet & packs, const uint8_t * oid, size_t want, GitSizedObject & out, bool & cut) {
      bool read = false;
      packs.find(oid, [&](GitPack & pack, uint64_t offset) {
        if (this->inflater_ != nullptr) {
          const bool started = this->startAt(pack, offset, want, out);
          cut = started && out.size > want + START_ROOM;
          read = started || this->readAt(pack, offset, out, false, &out.start);
        }
        return true;
      });
      out.packed = read;
      return read;
    }

    /** GitObjectStore::readStart of the object at `offset` of `pack`: a whole blob, never a delta. */
    bool startAt(GitPack & pack, uint64_t offset, size_t want, GitObject & out) {
      const std::string_view view = pack.data();
      if (offset < 12 || offset >= view.size()) [[unlikely]] {
        return false;
      }
      const uint8_t * at = reinterpret_cast<const uint8_t *>(view.data()) + offset;
      const uint8_t * const end = reinterpret_cast<const uint8_t *>(view.data()) + view.size();
      uint8_t type = 0;
      uint64_t size = 0;
      if (!packedHead(at, end, type, size) || type != GIT_OBJECT_BLOB) {
        return false;
      }
      // Of what it inflates, all but a last block that did not fit is right
      const auto room = static_cast<size_t>(std::min<uint64_t>(size, uint64_t{want} + START_ROOM));
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(room);
      if (!bytes || !this->inflate(at, end, bytes.get(), room, room < size)) [[unlikely]] {
        return false;
      }
      out = GitObject{.bytes = bytes, .size = static_cast<size_t>(size), .type = GIT_OBJECT_BLOB, .packed = true};
      return true;
    }

    /** The type of the object at `offset` of `pack`, a delta's that of the whole object its chain ends at; 0 where a
     *  head of the chain does not read. */
    uint8_t typeAt(GitPack & pack, uint64_t offset) const {
      const std::string_view view = pack.data();
      const auto * const data = reinterpret_cast<const uint8_t *>(view.data());
      const uint8_t * const end = data + view.size();
      for (size_t deltas = 0; deltas <= GIT_CHAIN_MAX; ++deltas) {
        if (offset < 12 || offset >= view.size()) [[unlikely]] {
          return 0;  // NOT_HERE too
        }
        const uint8_t * at = data + offset;
        uint8_t type = 0;
        uint64_t size = 0;
        if (!packedHead(at, end, type, size)) [[unlikely]] {
          return 0;
        }
        if (type >= GIT_OBJECT_COMMIT && type <= GIT_OBJECT_TAG) {
          return type;
        }
        offset = this->deltaBase_(pack, offset, type, at, end);
      }
      return 0;
    }

    /** The head of the packed object at `at`: its type and size, `at` moved past it. */
    static bool packedHead(const uint8_t *& at, const uint8_t * end, uint8_t & type, uint64_t & size) noexcept {
      uint8_t byte = *at++;
      type = static_cast<uint8_t>((byte >> 4U) & 7U);
      size = byte & 15U;
      for (unsigned shift = 4; (byte & 0x80U) != 0; shift += 7) {
        if (at == end || shift > 32) [[unlikely]] {
          return false;
        }
        byte = *at++;
        size |= static_cast<uint64_t>(byte & 0x7FU) << shift;
      }
      return true;
    }

    /** Exactly `size` bytes from the deflate stream starting at `from`; `more`: those it starts with. */
    bool inflate(const uint8_t * from, const uint8_t * end, uint8_t * to, size_t size, bool more = false) noexcept {
      size_t read = 0;
      const auto result = ::libdeflate_zlib_decompress_ex(
        this->inflater_, from, static_cast<size_t>(end - from), to, size, &read, nullptr
      );
      return result == LIBDEFLATE_SUCCESS || (more && result == LIBDEFLATE_INSUFFICIENT_SPACE);
    }

   private:
    struct Delta {
      uint64_t offset;  // its entry's
      const uint8_t * data;  // its deflated bytes
      size_t size;
    };

    static constexpr size_t DELTA_MIN = 4;  // git refuses a smaller one

    /** Where in `pack` the base of the delta at `offset` is, `at` moved from past its head to its deflated bytes;
     *  NOT_HERE where it names none there, or `type` is no delta's. */
    uint64_t deltaBase_(GitPack & pack, uint64_t offset, uint8_t type, const uint8_t *& at, const uint8_t * end) const {
      if (type == GIT_PACKED_OFS_DELTA) {
        uint64_t back = 0;
        return git_next_offset_(at, end, back) && back != 0 && back < offset ? offset - back : GitPack::NOT_HERE;
      }
      if (type != GIT_PACKED_REF_DELTA || static_cast<size_t>(end - at) < this->oidSize_) [[unlikely]] {
        return GitPack::NOT_HERE;
      }
      const uint64_t base = pack.offsetOf(at);
      at += this->oidSize_;
      return base;
    }

    bool makeDeltaRoom_(size_t size) {
      if (this->deltaRoom_ < size) {
        this->deltaRoom_ = 0;
        this->delta_.reset(new (std::nothrow) uint8_t[size * 2]);
        if (!this->delta_) [[unlikely]] {
          this->starved_ = true;
          return false;
        }
        this->deltaRoom_ = size * 2;
      }
      return true;
    }

    /** The size of what the delta of `size` bytes deflated at `from` makes, the second number of its start; the delta
     *  into `start`, where given and it is inflated whole. */
    bool readDeltaSize_(
      const uint8_t * from, const uint8_t * end, uint64_t size, GitObject & out, GitDeltaStart * start
    ) {
      const size_t room = static_cast<size_t>(std::min<uint64_t>(size, START_ROOM));
      std::unique_ptr<uint8_t[]> own(start != nullptr && room == size ? new (std::nothrow) uint8_t[room] : nullptr);
      uint8_t * bytes = own.get();
      if (bytes == nullptr) {
        if (!this->makeDeltaRoom_(room)) [[unlikely]] {
          return false;
        }
        bytes = this->delta_.get();
      }
      if (!this->inflate(from, end, bytes, room, room < size)) [[unlikely]] {
        return false;
      }
      const uint8_t * at = bytes;
      const uint8_t * const stop = at + room;
      uint64_t base = 0;
      uint64_t made = 0;
      if (!nextDeltaSize_(at, stop, base) || !nextDeltaSize_(at, stop, made)) [[unlikely]] {
        return false;
      }
      out = GitObject{.size = static_cast<size_t>(made)};
      if (own != nullptr) {
        start->bytes = std::move(own);
        start->size = room;
      }
      return true;
    }

    static bool nextDeltaSize_(const uint8_t *& at, const uint8_t * end, uint64_t & out) noexcept {
      out = 0;
      for (unsigned shift = 0; at != end && shift < 63; shift += 7) {
        const uint8_t byte = *at++;
        out |= static_cast<uint64_t>(byte & 0x7FU) << shift;
        if ((byte & 0x80U) == 0) {
          return true;
        }
      }
      return false;
    }

    /** `object` made what `delta` makes of it (gitformat-pack(5)); false where that is more than `most_`
     *  bytes, the delta does not read, or memory is short. */
    bool applyDelta_(GitObject & object, std::span<const uint8_t> delta) {
      const uint8_t * at = delta.data();
      const uint8_t * const end = at + delta.size();
      uint64_t from = 0;
      uint64_t to = 0;
      if (
        delta.size() < DELTA_MIN || !nextDeltaSize_(at, end, from) || !nextDeltaSize_(at, end, to) ||
        from != object.size
      ) [[unlikely]] {
        return false;
      }
      // Each byte of it makes the whole base at most, and under 8 MiB: a size past that is no reason to take memory
      if (to > this->most_ || to / std::clamp<uint64_t>(from, 1, size_t{8} << 20) > static_cast<uint64_t>(end - at))
        [[unlikely]] {
        return false;
      }
      const std::shared_ptr<uint8_t> bytes = git_new_bytes_(static_cast<size_t>(to));
      if (!bytes) [[unlikely]] {
        this->starved_ = true;
        return false;
      }
      const uint8_t * const base = object.bytes.get();
      uint8_t * out = bytes.get();
      auto left = static_cast<size_t>(to);
      while (at != end) {
        const uint8_t op = *at++;
        size_t length = op;
        const uint8_t * source = at;
        if ((op & 0x80U) != 0) {
          size_t offset = 0;
          length = 0;
          for (unsigned i = 0; i < 7; ++i) {
            if ((op & (1U << i)) == 0) {
              continue;
            }
            if (at == end) [[unlikely]] {
              return false;
            }
            const size_t byte = *at++;
            (i < 4 ? offset : length) |= byte << (i < 4 ? i * 8 : (i - 4) * 8);
          }
          length = length == 0 ? 0x10000 : length;
          if (offset > object.size || length > object.size - offset) [[unlikely]] {
            return false;
          }
          source = base + offset;
        } else if (length == 0 || length > static_cast<size_t>(end - at)) [[unlikely]] {
          return false;
        } else {
          at += length;
        }
        if (length > left) [[unlikely]] {
          return false;
        }
        std::memcpy(out, source, length);
        out += length;
        left -= length;
      }
      if (left != 0) [[unlikely]] {
        return false;
      }
      object.bytes = bytes;
      object.size = static_cast<size_t>(to);
      return true;
    }

    const size_t oidSize_;
    const size_t most_;
    std::shared_ptr<GitPackBases> bases_;
    libdeflate_decompressor * const inflater_;
    bool starved_ = false;
    std::vector<Delta> deltas_;
    std::unique_ptr<uint8_t[]> delta_;
    size_t deltaRoom_ = 0;
  };

  /** A repository's objects by id, each what git reads for it. One thread's. */
  class GitObjectStore : NonCopyable {
   public:
    /** Gives what is replaced; false where git fails on that. */
    using ReadReplacements = std::function<bool(GitReplacements &)>;

    /** Whether the config names a promisor remote, so git may fetch an object it misses; true too where it cannot
     *  tell. */
    using ReadPromisor = std::function<bool()>;

    /** Gives the packs of the objects folders, listed anew where `relist` (GitRepository::packs). */
    using OpenPacks =
      std::function<std::shared_ptr<const GitPackSet>(const std::vector<std::string> &, size_t oidSize, bool relist)>;

    static constexpr size_t KEPT_MAX = GitPackBases::KEPT_MAX;

    /** `objects`: the repository's objects folder; `alternates`: GIT_ALTERNATE_OBJECT_DIRECTORIES, a relative one from
     *  `start`; `replacements` is asked at the first object read; `packs` at the first not loose; `treeDepthMax`:
     *  core.maxTreeDepth; `promisor` at the first miss of a store that has every folder. */
    GitObjectStore(
      const std::string & objects,
      const std::string & alternates,
      const std::string & start,
      size_t oidSize,
      ReadReplacements replacements,
      OpenPacks packs,
      int treeDepthMax,
      ReadPromisor promisor
    ) :
      oidSize_(oidSize),
      treeDepthMax_(treeDepthMax),
      readReplacements_(std::move(replacements)),
      readPromisor_(std::move(promisor)),
      openPacks_(std::move(packs)),
      reader_(oidSize, std::make_shared<GitPackBases>()) {
      this->folders_.emplace_back().path = objects;
#ifdef _WIN32
      static constexpr char SEPARATOR = ';';
#else
      static constexpr char SEPARATOR = ':';
#endif
      // As git: the environment's first, which decides how deep a store named twice is
      this->addAlternates_(alternates, SEPARATOR, start, 1);
      this->addAlternatesOf_(objects, 1);
    }

    size_t oidSize() const noexcept { return this->oidSize_; }

    /** Whether git fails on a tree `depth` trees below the one it starts from, as core.maxTreeDepth has it. */
    bool deeper(size_t depth) const noexcept {
      return this->treeDepthMax_ < 0 || depth > static_cast<size_t>(this->treeDepthMax_);
    }

    /** The object `oid` into `out`; false when it is missing or no copy of it reads. */
    bool read(const uint8_t * oid, GitObject & out) { return this->find_(oid, out, false); }

    /** As read, of a tree an object read or the index names, where git parses it (parse_tree): false for one that is no
     *  tree (lost()). A tree is kept for the store's life, as git keeps its bytes on the object, so one named again is
     *  not read again. */
    bool readParsed(const uint8_t * oid, GitObject & out) {
      uint64_t head;
      std::memcpy(&head, oid, sizeof(head));  // an id's bytes are spread evenly
      const size_t mask = this->parsedSlots_.size() - 1;
      size_t at = head & mask;
      if (!this->parsedSlots_.empty()) {
        for (; this->parsedSlots_[at].kept != 0; at = (at + 1) & mask) {
          const ParsedSlot & slot = this->parsedSlots_[at];
          if (slot.head == head) {
            const Parsed & kept = this->parsed_[slot.kept - 1];
            if (std::memcmp(kept.oid.data(), oid, this->oidSize_) == 0) {
              out = kept.object;
              return true;
            }
          }
        }
      }
      const bool read = this->find_(oid, out, false);
      if (!read || out.type != GIT_OBJECT_TREE) [[unlikely]] {
        this->lost(oid, read);  // parse_tree reads no tag or commit on to a tree
        return false;
      }
      if ((this->parsed_.size() + 1) * 2 > this->parsedSlots_.size()) {
        this->growParsed_();
        at = this->parsedAt_(head);
      }
      Parsed & kept = this->parsed_.emplace_back();
      std::memcpy(kept.oid.data(), oid, this->oidSize_);
      kept.object = out;
      this->parsedSlots_[at] = ParsedSlot{.head = head, .kept = this->parsed_.size()};
      return true;
    }

    /** As read, but as git streams a blob out (cat-file): a loose one with bytes after its stream reads. */
    bool readStreamed(const uint8_t * oid, GitObject & out) { return this->find_(oid, out, false, true); }

    /** The size of the object `oid`, whatever it is, into `out`; its bytes too where finding it read them all. Its type
     *  may be 0 for a packed delta: typeOf tells it. */
    bool readSize(const uint8_t * oid, GitObject & out) { return this->find_(oid, out, true); }

    /** The type of the object `oid`, from the heads of its pack once those are listed; 0 where it does not read. */
    uint8_t typeOf(const uint8_t * oid) {
      const uint8_t * const real = this->plain() ? oid : this->real(oid);
      uint8_t type = 0;
      if (real != nullptr && this->packs_ != nullptr) {
        this->packs_->find(real, [&](GitPack & pack, uint64_t offset) {
          type = this->reader_.typeAt(pack, offset);
          return type != 0;
        });
      }
      if (type != 0) [[likely]] {
        return type;
      }
      GitObject object;  // loose, or damaged: read tries each copy, and tells
      return this->read(oid, object) ? object.type : 0;
    }

    /** As readSize, a delta it inflates kept in `out`. */
    bool readSize(const uint8_t * oid, GitSizedObject & out) { return this->find_(oid, out, true, false, &out.start); }

    /** As read, of what readSize sized: its delta is not inflated again. */
    bool read(const uint8_t * oid, GitSizedObject & out) {
      const bool read = this->find_(oid, out, false, false, &out.start);
      out.start = GitDeltaStart();
      return read;
    }

    /** The blob `oid`'s size and its first bytes into `out`, its bytes right for min(`want`, its size), the rest not
     *  inflated; false where it does not read so (a delta, no blob, not there), which read() then tells. */
    bool readStart(const uint8_t * oid, size_t want, GitObject & out) {
      const uint8_t * const real = this->plain() ? oid : this->real(oid);
      if (real == nullptr || this->reader_.inflater() == nullptr) [[unlikely]] {
        return false;
      }
      if (this->packs_ == nullptr) {
        if (this->startLoose_(real, want, out)) {
          return true;
        }
        this->listPacks_(false);
      }
      const auto starts = [&](GitPack & pack, uint64_t offset) {
        return this->reader_.startAt(pack, offset, want, out);
      };
      return this->packs_->find(real, starts) || this->startLoose_(real, want, out);
    }

    /** The tree `oid` is, or leads to as a commit or a tag, into `out`, its id into `tree`. `parsed`: where git parses
     *  the tree, so takes none replaced by another kind of object; else it follows that too. `entry`: `oid` is a
     *  tree's entry (misled()). */
    bool readTree(const uint8_t * oid, GitObject & out, uint8_t * tree, bool parsed, bool entry) {
      GitChain chain = this->chain(oid, entry);
      std::memmove(tree, oid, this->oidSize_);
      uint8_t type = entry ? GIT_OBJECT_TREE : 0;  // a folder entry's mode says tree, as an object before would
      for (size_t depth = 0; depth < GIT_CHAIN_MAX; ++depth) {
        const bool read = this->read(tree, out);
        this->hop(chain, tree);
        if (!read) {
          this->misled(chain, tree, depth, GitChainFault::GONE);
          return false;
        }
        if (type != 0 && out.type != type) {
          this->misled(chain, tree, depth, GitChainFault::MISTYPED);
          // Past a replacement git reads on what it is told is a tree (read_object_with_reference), but parsing it
          if (parsed || type != GIT_OBJECT_TREE || !chain.replaced) {
            return false;
          }
        }
        if (out.type == GIT_OBJECT_TREE) {
          return !out.mistaken || (!parsed && depth != 0);
        }
        if (out.type == GIT_OBJECT_BLOB) {
          const bool mistyped = type != 0 && type != GIT_OBJECT_BLOB;  // a commit's tree, a tag that says tree
          this->misled(chain, tree, depth, mistyped ? GitChainFault::MISTYPED : GitChainFault::ENDS);
          return false;
        }
        if (!git_led_to_(out, this->oidSize_, tree, type)) {
          this->unparsed(tree);
          return false;
        }
      }
      return false;
    }

    /** A chain from `oid`: a tree's or the index's entry where `entry`, else a name the caller gave. */
    GitChain chain(const uint8_t * oid, bool entry) const noexcept {
      GitChain chain{.entered = entry};
      std::memcpy(chain.entry.data(), oid, this->oidSize_);
      return chain;
    }

    /** `chain` came to `at`, read or not: notes whether a replacement led there. */
    void hop(GitChain & chain, const uint8_t * at) const noexcept {
      chain.replaced = chain.replaced || this->real(at) != at;
    }

    /** README's rule of damage, of `chain` failing a reader at `at`, `depth` objects on: none past a replacement; else
     *  where `at` is gone (git finds it nowhere) but as the caller's own name, of another type than the object before
     *  says, or an end the reader takes nothing from after an entry. It names the one gone, else the entry, else `at`.
     */
    void misled(const GitChain & chain, const uint8_t * at, size_t depth, GitChainFault fault) {
      if (chain.replaced) {
        return;
      }
      const uint8_t * const blamed = chain.entered ? chain.entry.data() : at;
      switch (fault) {
        case GitChainFault::GONE:
          if ((depth != 0 || chain.entered) && this->gone_(at)) [[unlikely]] {
            git_damaged_(this->folders_[0].path, at, this->oidSize_);
          }
          return;
        case GitChainFault::MISTYPED: git_damaged_(this->homeOf_(blamed), blamed, this->oidSize_); return;
        case GitChainFault::ENDS:
          if (chain.entered) {
            git_damaged_(this->homeOf_(blamed), blamed, this->oidSize_);
          }
          return;
      }
    }

    /** `oid`, an entry of a tree read or of the index, did not read (`read` false), or read as no object of the type
     *  the entry says: misled() of a chain of it alone. */
    void lost(const uint8_t * oid, bool read) {
      GitChain chain = this->chain(oid, true);
      this->hop(chain, oid);
      this->misled(chain, oid, 0, read ? GitChainFault::MISTYPED : GitChainFault::GONE);
    }

    /** `oid` read, but its bytes are not as git writes them (a tree's entries, a commit's or a tag's head): the call
     *  fails as damaged, naming the object read for it. */
    void unparsed(const uint8_t * oid) {
      const uint8_t * const real = this->real(oid);
      const uint8_t * const blamed = real != nullptr ? real : oid;
      git_damaged_(this->homeOf_(blamed), blamed, this->oidSize_);
    }

    /** Whether git reads the empty tree as one: false where it fails on what replaces objects, or one replaces it. */
    bool readsEmptyTree() {
      GitObject tree;
      return this->find_(this->emptyTree_(), tree, true) && !tree.mistaken;
    }

    /** Whether git reads each object for itself; false too where it fails on what replaces them. */
    bool plain() {
      if (!this->plain_ && this->readReplacements_) [[unlikely]] {
        const ReadReplacements read = std::exchange(this->readReplacements_, nullptr);
        this->unreadable_ = !read(this->replacements_) || !this->replacements_.sort();
        this->plain_ = !this->unreadable_ && this->replacements_.empty();
      }
      return this->plain_;
    }

    /** The id of what git reads for `oid`, as GitReplacements::of; null too where git fails on every object. For any
     *  thread once an object was read. */
    const uint8_t * real(const uint8_t * oid) const noexcept {
      return this->plain_ ? oid : this->unreadable_ ? nullptr : this->replacements_.of(oid, this->oidSize_);
    }

    /** The packs an object read() gives as packed came from, null until listed: where kept, what it was made into may
     * be kept with them (GitPackSet::kept()). */
    const std::shared_ptr<const GitPackSet> & packSet() const noexcept { return this->packs_; }

    /** packSet(), listed where it was not. */
    const std::shared_ptr<const GitPackSet> & listedPacks() {
      this->needPacks_();
      return this->packs_;
    }

    /** Of packSet()'s packs. */
    const std::shared_ptr<GitPackBases> & bases() const noexcept { return this->reader_.bases(); }

    /** Asked after a miss: whether every object git would find is found here too, as each folder it reads is read and
     * no other repository has promised any. */
    bool complete() {
      if (this->packs_ == nullptr || !this->whole_ || this->promised_) {
        return false;
      }
      if (this->readPromisor_) [[unlikely]] {
        this->promised_ = std::exchange(this->readPromisor_, nullptr)();
      }
      return !this->promised_;
    }

    /** Asked of `oid` after it did not read: whether git finds it nowhere either. A copy that is there but does not
     *  read failed the call (git_damaged_); one that missed memory, or a file that did not open, may be there. */
    bool absent(const uint8_t * oid) {
      const uint8_t * const real = this->real(oid);
      return !this->starved_ && real != nullptr && !this->unopened_.contains(this->key_(real)) && this->complete();
    }

    bool isEmptyTree(const uint8_t * oid) const noexcept {
      return std::memcmp(oid, this->emptyTree_(), this->oidSize_) == 0;
    }

    /** Whether `takes`(path, pack) is true of a file with a copy of `oid`, itself and not what replaces it: the loose
     * one of each folder, its pack null, which may not be there, then each pack that lists it. */
    template <typename Takes>
    bool heldBy(const uint8_t * oid, const Takes & takes) {
      const bool loose = std::ranges::any_of(this->folders_, [&](const Folder & folder) {
        return takes(this->loosePath_(folder, oid), nullptr);
      });
      if (loose) {
        return true;
      }
      this->needPacks_();
      return this->packs_->find(oid, [&](GitPack & pack, uint64_t /*offset*/) {
        return takes(pack.path(), &pack);
      });
    }

    /** The objects folders, the repository's own first. */
    std::vector<std::string> folders() const {
      std::vector<std::string> paths;
      for (const Folder & folder : this->folders_) {
        paths.push_back(folder.path);
      }
      return paths;
    }

    /** The ids that start with the hex digits `start`, 2 or more, each once and in order, one after the other into
     *  `out`; false where not every object can be listed. */
    bool matches(std::string_view start, std::vector<uint8_t> & out) {
      const size_t size = this->oidSize_;
      uint8_t least[GIT_OID_MAX] = {};
      // More digits than an id has: git 2.56 finds a packed one by the first, a loose one where the others are zeros
      const bool loose = start.size() <= size * 2 || start.find_first_not_of('0', size * 2) == std::string_view::npos;
      start = start.substr(0, size * 2);
      std::string full(start);
      full.resize(size * 2, '0');
      if (start.size() < 2 || !git_parse_oid_(full, size, least)) {
        return false;
      }
      const auto starts = [&](const uint8_t * oid) noexcept {
        return std::memcmp(oid, least, start.size() / 2) == 0 &&
          (start.size() % 2 == 0 || (oid[start.size() / 2] ^ least[start.size() / 2]) < 16);
      };
      std::vector<std::string> found;
      const auto take = [&](const uint8_t * oid) {
        found.emplace_back(reinterpret_cast<const char *>(oid), size);
      };
      const auto packed = [&](const auto & index) {
        uint32_t at = 0;
        index.find(least, at);
        for (; at < index.count() && starts(index.name(at)); ++at) {
          take(index.name(at));
        }
      };
      std::string shard;
      git_append_hex_(shard, least, 1);
      this->needPacks_();
      do {
        for (size_t f = 0; f < this->folders_.size(); ++f) {
          const GitPackSet::Folder & folder = this->packs_->folders()[f];
          if (folder.multi) {
            packed(folder.index);
          }
          for (size_t i = folder.covered; i < folder.packs.size(); ++i) {
            if (!this->indexed_(*folder.packs[i])) {
              return false;
            }
            packed(*folder.packs[i]);
          }
          const bool listed = git_list_names_(this->folders_[f].path + "/" + shard, [&](std::string_view name) {
            uint8_t oid[GIT_OID_MAX];
            if (loose && git_parse_oid_(std::string(shard).append(name), size, oid) && starts(oid)) {
              take(oid);
            }
          });
          if (!listed) {
            return false;
          }
        }
      } while (found.empty() && this->relistPacks_());
      std::ranges::sort(found);
      const auto again = std::ranges::unique(found);
      found.erase(again.begin(), again.end());
      out.clear();
      for (const std::string & oid : found) {
        out.insert(out.end(), oid.begin(), oid.end());
      }
      return this->whole_;
    }

    /** How many digits of `oid` git prints to tell it from every other object: `least`, or (0) as many as git takes for
     *  this many in its packs, and more while another shares them. 0 where only git can tell. */
    size_t shortest(const uint8_t * oid, size_t least) {
      this->needPacks_();
      uint64_t packed = 0;
      size_t digits = least;
      const auto differ = [&](const uint8_t * other) noexcept {
        size_t same = 0;
        while (same < this->oidSize_ && other[same] == oid[same]) {
          ++same;
        }
        if (same < this->oidSize_) {
          digits = std::max(digits, (same * 2) + ((other[same] ^ oid[same]) < 16 ? 2 : 1));
        }
      };
      const auto neighbours = [&](const auto & index) {
        packed += index.count();
        uint32_t at = 0;
        const bool found = index.find(oid, at);
        if (at > 0) {
          differ(index.name(at - 1));
        }
        if (const uint64_t next = uint64_t{at} + (found ? 1 : 0); next < index.count()) {
          differ(index.name(static_cast<uint32_t>(next)));
        }
      };
      for (size_t f = 0; f < this->folders_.size(); ++f) {
        const GitPackSet::Folder & folder = this->packs_->folders()[f];
        if (folder.multi) {
          neighbours(folder.index);
        }
        for (size_t i = folder.covered; i < folder.packs.size(); ++i) {
          if (!this->indexed_(*folder.packs[i])) {
            return 0;
          }
          neighbours(*folder.packs[i]);
        }
      }
      const LooseIds & loose = this->looseIds_(oid[0]);
      if (!loose.told || !this->whole_) {
        return 0;
      }
      for (size_t at = 0; at < loose.ids.size(); at += this->oidSize_) {
        differ(&loose.ids[at]);
      }
      if (least == 0) {
        const auto scale = [](uint64_t count) noexcept {
          size_t bits = 1;
          while ((count >>= 1U) != 0) {
            ++bits;
          }
          return std::max<size_t>((bits + 1) / 2, 7);
        };
        digits = std::max(digits, scale(packed));
      }
      return digits;
    }

   private:
    /** The ids of the loose objects that start with one byte, `told` where each objects folder's could be listed. */
    struct LooseIds {
      std::vector<uint8_t> ids;
      bool told = true;
    };

    /** Those that start with `first`, listed at the first question. */
    const LooseIds & looseIds_(uint8_t first) {
      const auto [at, isNew] = this->loose_.try_emplace(first);
      LooseIds & loose = at->second;
      if (isNew) {
        std::string shard;
        git_append_hex_(shard, &first, 1);
        for (size_t f = 0; f < this->folders_.size() && loose.told; ++f) {
          loose.told = git_list_names_(this->folders_[f].path + "/" + shard, [&](std::string_view name) {
            uint8_t oid[GIT_OID_MAX];
            if (git_parse_oid_(std::string(shard).append(name), this->oidSize_, oid)) {
              loose.ids.insert(loose.ids.end(), oid, oid + this->oidSize_);
            }
          });
        }
      }
      return loose;
    }

    /** A tree readParsed keeps, by the id asked. */
    struct Parsed {
      std::array<uint8_t, GIT_OID_MAX> oid;
      GitObject object;
    };

    /** Where one of parsed_ is found: `head`, its id's first bytes; `kept`, its position past the first, 0 for none. */
    struct ParsedSlot {
      uint64_t head = 0;
      size_t kept = 0;
    };

    /** The free slot of parsedSlots_ that `head` reaches first. */
    size_t parsedAt_(uint64_t head) const noexcept {
      const size_t mask = this->parsedSlots_.size() - 1;
      size_t at = head & mask;
      while (this->parsedSlots_[at].kept != 0) {
        at = (at + 1) & mask;
      }
      return at;
    }

    /** Four times the slots, each of parsed_ placed again. */
    void growParsed_() {
      this->parsedSlots_.assign(std::max<size_t>(this->parsedSlots_.size() * 4, 64), ParsedSlot());
      for (size_t i = 0; i < this->parsed_.size(); ++i) {
        uint64_t head;
        std::memcpy(&head, this->parsed_[i].oid.data(), sizeof(head));
        this->parsedSlots_[this->parsedAt_(head)] = ParsedSlot{.head = head, .kept = i + 1};
      }
    }

    struct Folder {
      std::string path;
    };

    static constexpr size_t START_ROOM = GitObjectReader::START_ROOM;
    static constexpr size_t LOOSE_HEAD_MAX = 32;  // "blob " and 18 digits, a NUL

    /** The empty tree's id: git knows it without storing it. */
    const uint8_t * emptyTree_() const noexcept {
      static constexpr uint8_t EMPTY_TREE[] = {0x4b, 0x82, 0x5d, 0xc6, 0x42, 0xcb, 0x6e, 0xb9, 0xa0, 0x60,
                                               0xe5, 0x4b, 0xf8, 0xd6, 0x92, 0x88, 0xfb, 0xee, 0x49, 0x04};
      static constexpr uint8_t EMPTY_TREE_SHA256[] = {0x6e, 0xf1, 0x9b, 0x41, 0x22, 0x5c, 0x53, 0x69, 0xf1, 0xc1, 0x04,
                                                      0xd4, 0x5d, 0x8d, 0x85, 0xef, 0xa9, 0xb0, 0x57, 0xb5, 0x3b, 0x14,
                                                      0xb4, 0xb9, 0xb9, 0x39, 0xdd, 0x74, 0xde, 0xcc, 0x53, 0x21};
      return this->oidSize_ == 20 ? EMPTY_TREE : EMPTY_TREE_SHA256;
    }

    std::string key_(const uint8_t * oid) const { return {reinterpret_cast<const char *>(oid), this->oidSize_}; }

    /** `sizeOnly`: as readSize; `streamed`: as readStreamed. */
    bool find_(
      const uint8_t * oid, GitObject & out, bool sizeOnly, bool streamed = false, GitDeltaStart * start = nullptr
    ) {
      const uint8_t * const real = this->plain() ? oid : this->real(oid);
      if (real == nullptr) [[unlikely]] {
        return false;
      }
      if (this->isEmptyTree(oid)) {
        out = GitObject{.type = GIT_OBJECT_TREE, .mistaken = real != oid};
        return true;
      }
      oid = real;
      out.packed = false;
      this->opens_ = true;
      this->starved_ = this->reader_.inflater() == nullptr;  // of this read alone
      if (this->starved_) [[unlikely]] {
        return false;
      }
      std::string unread;  // a copy found that does not read
      if (this->packs_ == nullptr) {
        if (this->readLoose_(oid, out, sizeOnly, streamed, unread)) {
          return true;  // one open, where listing the packs opens each
        }
        this->listPacks_(false);
      }
      if (this->readPacked_(oid, out, sizeOnly, start, unread)) {
        out.packed = true;
        return true;
      }
      if (this->readLoose_(oid, out, sizeOnly, streamed, unread)) {
        return true;
      }
      if (this->relistPacks_() && this->readPacked_(oid, out, sizeOnly, start, unread)) {
        out.packed = true;
        return true;
      }
      if (unread.empty()) {
        unread = this->unindexed_();
      }
      if (!this->opens_) [[unlikely]] {
        this->unopened_.insert(this->key_(oid));
      }
      if (!unread.empty() && !this->starved_) [[unlikely]] {
        git_damaged_(unread, oid, this->oidSize_);
      }
      return false;
    }

    /** GitPack::hasIndex, where every object listed is needed: a damaged .idx fails the call. */
    static bool indexed_(GitPack & pack) {
      if (pack.hasIndex()) [[likely]] {
        return true;
      }
      if (pack.indexDamaged()) {
        git_damaged_(pack.indexPath());
      }
      return false;
    }

    /** After a miss, of the .idx files looked in: the first that is there but not as git writes one, else empty; one
     *  that does not read for another reason (of another version, not mapped now) leaves only git to tell. */
    std::string unindexed_() {
      for (const GitPackSet::Folder & folder : this->packs_->folders()) {
        for (size_t i = folder.covered; i < folder.packs.size(); ++i) {
          GitPack & pack = *folder.packs[i];
          if (!pack.hasIndex()) [[unlikely]] {
            if (pack.indexDamaged()) {
              return pack.indexPath();
            }
            this->opens_ = false;
          }
        }
      }
      return {};
    }

    void addFolder_(const std::string & path, size_t depth) {
      if (std::ranges::any_of(this->folders_, [&](const Folder & folder) {
            return folder.path == path;
          })) {
        return;
      }
      this->folders_.emplace_back().path = path;
      this->addAlternatesOf_(path, depth + 1);
    }

    void addAlternatesOf_(const std::string & folder, size_t depth) {
      std::string lines;
      const GitFileRead got = git_read_(folder + "/info/alternates", lines);
      this->whole_ = this->whole_ && got != GitFileRead::LARGE;
      if (got == GitFileRead::READ) {
        lines.resize(std::min(lines.find('\0'), lines.size()));  // git reads them as a C string
        this->addAlternates_(lines, '\n', folder, depth);
      }
    }

    /** `from`: the folder a relative name starts at. */
    void addAlternates_(const std::string & list, char separator, const std::string & from, size_t depth) {
      if (this->folders_.size() == 1 && !list.empty()) {
        // Real paths, as each folder's objects are counted once, however it is named.
        if (std::string real = git_real_folder_(this->folders_[0].path); !real.empty()) {
          this->folders_[0].path = std::move(real);
        }
      }
      std::string name;
      for (size_t start = 0; start < list.size() && depth <= GIT_ALTERNATES_DEPTH;) {
        // Past a quote git skips one byte, a separator or not; a malformed quote is a plain name
        size_t length = list[start] == '"' ? git_unquote_(std::string_view(list).substr(start), name) : 0;
        if (length == 0) {
          length = std::min(list.find(separator, start), list.size()) - start;
          name = list[start] == '#' ? std::string() : list.substr(start, length);
        }
        start += length + 1;
        const std::string path = name.empty() ? name : git_real_folder_(git_path_from_(from, name));
        if (!path.empty()) {
          this->addFolder_(path, depth);
        }
      }
    }

    /** Of `oid`, gone (absent(): the packs listed): whether it is there once the packs are listed again, where their
     *  folders changed since the last listing (a repack racing the call), as git lists them again at each miss. */
    bool repacked_(const uint8_t * oid) {
#ifdef _WIN32
      // GitRepository::packs lists them at each call there: once for the store
      if (std::exchange(this->relistedAtMiss_, true)) {
        return false;
      }
#else
      if (this->packs_->current()) {
        return false;
      }
#endif
      this->listPacks_(true);
      GitObject found;
      return this->find_(oid, found, true);
    }

    /** Of `oid`, which did not read: whether git finds it nowhere either, the packs listed again where a repack may
     *  have moved it since; not once the call failed as damaged, which then reads no further. */
    bool gone_(const uint8_t * oid) {
      return this->absent(oid) && (git_damage_ == nullptr || !git_damage_->found()) && !this->repacked_(oid) &&
        this->absent(oid);
    }

    /** The objects folder a copy of `oid` is in, the repository's where none is: what a damage report names. */
    const std::string & homeOf_(const uint8_t * oid) {
      for (const Folder & folder : this->folders_) {
        const std::string path = this->loosePath_(folder, oid);
#ifdef _WIN32
        int opened = 0;
        const FileMap map(path, &opened);
        const bool there = opened != 0;
#else
        struct stat st{};
        const FileMap map(path, &st);
        const bool there = st.st_mode != 0;
#endif
        if (there) {
          return folder.path;
        }
      }
      if (this->packs_ != nullptr) {
        const std::vector<GitPackSet::Folder> & packed = this->packs_->folders();
        for (size_t f = 0; f < packed.size() && f < this->folders_.size(); ++f) {
          const GitPackSet::Folder & folder = packed[f];
          const bool inMulti = folder.multi && folder.index.offsetOf(oid).second != GitPack::NOT_HERE;
          if (inMulti || std::ranges::any_of(folder.packs, [oid](const std::unique_ptr<GitPack> & pack) {
                return pack->hasIndex() && pack->offsetOf(oid) != GitPack::NOT_HERE;
              })) {
            return this->folders_[f].path;
          }
        }
      }
      return this->folders_[0].path;
    }

    void needPacks_() {
      if (this->packs_ == nullptr) {
        this->listPacks_(false);
      }
    }

    /** At the first miss lists the packs again, as a repack may have moved the object since; false at later ones, as a
     *  listing maps each pack's index. */
    bool relistPacks_() {
      if (this->packsRelisted_) {
        return false;
      }
      this->packsRelisted_ = true;
      this->listPacks_(true);
      return true;
    }

    void listPacks_(bool relist) {
      this->reader_.rebase(std::make_shared<GitPackBases>());  // a pack listed before may be gone
      this->packs_ = this->openPacks_(this->folders(), this->oidSize_, relist);
      this->whole_ = this->whole_ && this->packs_->whole();
      this->promised_ = this->promised_ || this->packs_->promised();
    }

    std::string loosePath_(const Folder & folder, const uint8_t * oid) const {
      std::string path = folder.path + "/";
      git_append_hex_(path, oid, 1);
      path += '/';
      git_append_hex_(path, oid + 1, this->oidSize_ - 1);
      return path;
    }

    /** `unread`: the pack of a copy found that does not read, where it is still empty. */
    bool readPacked_(const uint8_t * oid, GitObject & out, bool sizeOnly, GitDeltaStart * start, std::string & unread) {
      const auto reads = [&](GitPack & pack, uint64_t offset) {
        return this->readFrom_(pack, offset, out, sizeOnly, start, unread);
      };
      return this->packs_->find(oid, reads);
    }

    /** readStart of a loose copy of `oid`. */
    bool startLoose_(const uint8_t * oid, size_t want, GitObject & out) {
      for (const Folder & folder : this->folders_) {
        const FileMap map(this->loosePath_(folder, oid));
        if (map.size() == 0) {
          continue;
        }
        const size_t room = LOOSE_HEAD_MAX + want + START_ROOM;
        const std::shared_ptr<uint8_t> bytes = git_new_bytes_(room);
        if (!bytes) [[unlikely]] {
          return false;
        }
        std::memset(bytes.get(), 0, LOOSE_HEAD_MAX);
        size_t read = 0;
        size_t got = 0;
        const auto result = ::libdeflate_zlib_decompress_ex(
          this->reader_.inflater(), map.data(), map.size(), bytes.get(), room, &read, &got
        );
        const bool whole = result == LIBDEFLATE_SUCCESS;
        uint8_t type = 0;
        size_t size = 0;
        size_t at = 0;
        if (
          (!whole && result != LIBDEFLATE_INSUFFICIENT_SPACE) ||
          !looseHead_(
            {reinterpret_cast<const char *>(bytes.get()), whole ? std::min(got, LOOSE_HEAD_MAX) : LOOSE_HEAD_MAX},
            type,
            size,
            at
          ) ||
          type != GIT_OBJECT_BLOB || (whole ? got != at + size || read != map.size() : at + size <= room)
        ) {
          return false;  // read() tells what that is
        }
        out = GitObject{.bytes = {bytes, bytes.get() + at}, .size = size, .type = GIT_OBJECT_BLOB};
        return true;
      }
      return false;
    }

    /** readAt_; a copy that does not read, in a pack that reads as one, named in `unread` where it is still empty. */
    bool readFrom_(
      GitPack & pack, uint64_t offset, GitObject & out, bool sizeOnly, GitDeltaStart * start, std::string & unread
    ) {
      if (this->reader_.readAt(pack, offset, out, sizeOnly, start)) {
        if (sizeOnly && start != nullptr) {
          start->packs = this->packs_;
        }
        return true;
      }
      this->starved_ = this->starved_ || this->reader_.starved();
      if (pack.data().empty() && !pack.damaged()) [[unlikely]] {
        this->opens_ = false;  // another git's pack, or one that does not map now: only git can tell what it holds
      } else if (unread.empty()) [[unlikely]] {
        unread = pack.path();
      }
      return false;
    }

    /** `unread`: the file of a copy found that does not read, where it is still empty. */
    bool readLoose_(const uint8_t * oid, GitObject & out, bool sizeOnly, bool streamed, std::string & unread) {
      for (const Folder & folder : this->folders_) {
        std::string path = this->loosePath_(folder, oid);
#ifdef _WIN32
        int opened = 0;
        const FileMap map(path, &opened);
        const bool there = opened != 0;
        const bool unmapped = opened < 0;
#else
        struct stat st{};
        const FileMap map(path, &st);
        const bool there = st.st_mode != 0;
        const bool unmapped = git_map_failed_(map, st, errno);
#endif
        if (map.size() != 0 && this->inflateLoose_(map, out, sizeOnly, streamed)) {
          return true;
        }
        if (unmapped) [[unlikely]] {
          this->opens_ = false;  // one that does not open now: only git can tell what it holds
        } else if (there && unread.empty()) [[unlikely]] {
          unread = std::move(path);  // empty, or not deflated as git writes one
        }
      }
      return false;
    }

    /** A loose object's file: its type and size, a NUL, then its bytes, deflated as one. */
    bool inflateLoose_(const FileMap & map, GitObject & out, bool sizeOnly, bool streamed) {
      // A guess, as most then inflate once; past what is cheap to have for nothing, its start, whose size tells the
      // room
      size_t room = std::max<size_t>(map.size() * 4, 1024);
      if (room > (sizeOnly ? START_ROOM : KEPT_MAX)) {
        room = START_ROOM;
      }
      for (;;) {
        const std::shared_ptr<uint8_t> bytes = git_new_bytes_(room);
        if (!bytes) [[unlikely]] {
          this->starved_ = true;
          return false;
        }
        std::memset(bytes.get(), 0, LOOSE_HEAD_MAX);
        size_t read = 0;
        size_t got = 0;
        const auto result = ::libdeflate_zlib_decompress_ex(
          this->reader_.inflater(), map.data(), map.size(), bytes.get(), room, &read, &got
        );
        const bool whole = result == LIBDEFLATE_SUCCESS;
        if (!whole && result != LIBDEFLATE_INSUFFICIENT_SPACE) [[unlikely]] {
          return false;
        }
        // Where it did not fit, what fitted starts with the size.
        uint8_t type = 0;
        size_t size = 0;
        size_t at = 0;
        if (!looseHead_(
              {reinterpret_cast<const char *>(bytes.get()), whole ? std::min(got, LOOSE_HEAD_MAX) : LOOSE_HEAD_MAX},
              type,
              size,
              at
            )) [[unlikely]] {
          return false;
        }
        if (whole) {
          if (got != at + size) [[unlikely]] {
            return false;
          }
          // Bytes after it: git streams a blob out past them and reads its size from the head, any other read fails
          if (read != map.size() && (type != GIT_OBJECT_BLOB || !(sizeOnly || streamed))) [[unlikely]] {
            return false;
          }
          if (read != map.size() && !streamed) [[unlikely]] {
            out = GitObject{.size = size, .type = GIT_OBJECT_BLOB};
            return true;
          }
          std::shared_ptr<const uint8_t> kept(bytes, bytes.get() + at);
          if (sizeOnly && room / 2 > size) {  // its callers keep it: in its size alone where that can be allocated
            const std::shared_ptr<uint8_t> exact = git_new_bytes_(size);
            if (exact) [[likely]] {  // else the room, as a copy is for memory alone
              std::memcpy(exact.get(), bytes.get() + at, size);
              kept = exact;
            }
          }
          out = GitObject{.bytes = std::move(kept), .size = size, .type = type};
          return true;
        }
        if (at + size <= room) [[unlikely]] {
          return false;
        }
        if (sizeOnly && size > START_ROOM) {
          out = GitObject{.size = size, .type = type};
          return true;
        }
        if (size / 1032 > map.size()) [[unlikely]] {
          return false;  // more than deflate gives for so few bytes
        }
        room = at + size;
      }
    }

    /** A loose object's `head`, the start of its inflated bytes: its type, its size and where its bytes start. */
    static bool looseHead_(std::string_view head, uint8_t & type, size_t & size, size_t & at) noexcept {
      static constexpr std::string_view TYPES[] = {"commit ", "tree ", "blob ", "tag "};
      size_t named = 0;
      while (named < 4 && !head.starts_with(TYPES[named])) {
        ++named;
      }
      if (named == 4) [[unlikely]] {
        return false;
      }
      at = TYPES[named].size();
      uint64_t held = 0;
      const size_t digits = at;
      for (; at < head.size() && head[at] >= '0' && head[at] <= '9' && at - digits < 18; ++at) {
        held = (held * 10) + static_cast<uint64_t>(head[at] - '0');
      }
      if (at == digits || at == head.size() || head[at] != '\0' || (head[digits] == '0' && at != digits + 1))
        [[unlikely]] {
        return false;
      }
      ++at;
      type = static_cast<uint8_t>(GIT_OBJECT_COMMIT + named);
      size = static_cast<size_t>(held);
      return true;
    }

    size_t oidSize_;
    int treeDepthMax_;
    bool plain_ = false;  // nothing is replaced, known once readReplacements_ was asked
    bool unreadable_ = false;  // git fails on what is
    bool starved_ = false;  // the last read failed for want of memory: no damage told of it, nor absence
    bool opens_ = true;  // the last read met no file that did not open
    std::set<std::string> unopened_;  // key_ of each object that did not read for such a file
    GitReplacements replacements_;
    ReadReplacements readReplacements_;
    std::vector<Folder> folders_;
    bool whole_ = true;  // every objects folder git reads is in folders_ and was listed
    bool promised_ = false;  // a partial clone: git fetches an object it misses
    ReadPromisor readPromisor_;  // asked once, at the first miss promised_ does not settle
    OpenPacks openPacks_;
    std::shared_ptr<const GitPackSet> packs_;  // null until listed
    bool packsRelisted_ = false;
#ifdef _WIN32
    bool relistedAtMiss_ = false;  // repacked_() listed the packs again
#endif
    GitObjectReader reader_;
    std::unordered_map<uint8_t, LooseIds> loose_;  // looseIds_'s
    std::vector<Parsed> parsed_;  // readParsed's trees, in the order read
    std::vector<ParsedSlot> parsedSlots_;  // open addressing over parsed_: a power of two, at most half taken
  };

  // A tree entry's mode, as git reads one, whatever else its writer set.
  inline constexpr uint32_t GIT_MODE_FOLDER = 0040000;
  inline constexpr uint32_t GIT_MODE_FILE = 0100644;
  inline constexpr uint32_t GIT_MODE_LINK = 0120000;
  inline constexpr uint32_t GIT_MODE_GITLINK = 0160000;

  struct GitTreeEntry {
    std::string_view name;
    const uint8_t * oid = nullptr;
    uint32_t mode = 0;  // of GIT_MODE_*, a file's 0100755 when executable
  };

  /** The entry at `at` into `entry`, `at` moved past it; false when `end` or a bound is crossed: no tree. */
  inline bool git_next_tree_entry_(const uint8_t *& at, const uint8_t * end, size_t oidSize, GitTreeEntry & entry) {
    uint32_t mode = 0;
    const uint8_t * byte = at;
    for (; byte != end && *byte >= '0' && *byte <= '7' && byte - at < 8; ++byte) {
      mode = (mode << 3U) | static_cast<uint32_t>(*byte - '0');
    }
    if (byte == at || byte == end || *byte != ' ') [[unlikely]] {
      return false;
    }
    ++byte;
    const auto * const nul = static_cast<const uint8_t *>(std::memchr(byte, 0, static_cast<size_t>(end - byte)));
    if (nul == nullptr || nul == byte || static_cast<size_t>(end - nul - 1) < oidSize) [[unlikely]] {
      return false;
    }
    entry.name = {reinterpret_cast<const char *>(byte), static_cast<size_t>(nul - byte)};
    entry.oid = nul + 1;
    const uint32_t type = mode & 0170000U;
    entry.mode = type == 0100000U                        ? GIT_MODE_FILE | ((mode & 0100U) != 0 ? 0111U : 0U)
      : type == GIT_MODE_LINK || type == GIT_MODE_FOLDER ? type
                                                         : GIT_MODE_GITLINK;
    at = nul + 1 + oidSize;
    return entry.name.find('/') == std::string_view::npos;
  }

  /** Whether `oid` is the empty blob's. */
  inline bool git_is_empty_blob_(const uint8_t * oid, size_t oidSize) {
    static constexpr std::array<uint8_t, 20> SHA1{0xe6, 0x9d, 0xe2, 0x9b, 0xb2, 0xd1, 0xd6, 0x43, 0x4b, 0x8b,
                                                  0x29, 0xae, 0x77, 0x5a, 0xd8, 0xc2, 0xe4, 0x8c, 0x53, 0x91};
    static constexpr std::array<uint8_t, 32> SHA256{0x47, 0x3a, 0x0f, 0x4c, 0x3b, 0xe8, 0xa9, 0x36, 0x81, 0xa2, 0x67,
                                                    0xe3, 0xb1, 0xe9, 0xa7, 0xdc, 0xda, 0x11, 0x85, 0x43, 0x6f, 0xe1,
                                                    0x41, 0xf7, 0x74, 0x91, 0x20, 0xa3, 0x03, 0x72, 0x18, 0x13};
    return std::memcmp(oid, oidSize == SHA1.size() ? SHA1.data() : SHA256.data(), oidSize) == 0;
  }

}  // namespace fast_fs_hash

#endif
