/**
 * git-index-core.h — git's index whole, its names and ids left in the file's bytes.
 */

#ifndef _FAST_FS_HASH_GIT_INDEX_CORE_H
#define _FAST_FS_HASH_GIT_INDEX_CORE_H

#include "core/NonCopyable.h"
#include "git/git-damage.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "git/git-objects-core.h"
#include "io/FileMap.h"
#include "io/read-file.h"  // IWYU pragma: keep

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

namespace fast_fs_hash {

#ifdef _WIN32
  /** An index file's bytes, read: git could not replace one that is mapped. None when it cannot be read. */
  class GitIndexBytes {
   public:
    GitIndexBytes() = default;
    /** `stamp`: of the handle read, as git_stamp_ gives one; absent where none opened. */
    GitIndexBytes(const std::string & path, GitFileStamp & stamp) {
      FfshFile file(path.c_str());
      BY_HANDLE_FILE_INFORMATION info;
      if (file && ::GetFileInformationByHandle(reinterpret_cast<HANDLE>(::_get_osfhandle(file.fd)), &info) != 0) {
        stamp = git_stamp_of_(info);
      }
      this->bytes_ = read_file_bytes(file);
    }

    const uint8_t * data() const noexcept { return this->bytes_.ptr; }
    size_t size() const noexcept { return this->bytes_.len; }

   private:
    OwnedBuf<> bytes_;
  };
#else
  using GitIndexBytes = FileMap;
#endif

  class GitIndexTable;

  /** An index file as a call reads it: GitRepository::index keeps one for the calls after. */
  struct GitIndexFile : NonCopyable {
    std::string path;
    GitIndexBytes bytes;
    GitFileStamp stamp;  // of the descriptor its bytes were read from
    bool none = false;  // no bytes, as git takes a missing index: one with nothing in it
    bool empty = false;  // a file of no bytes, which git never writes
    mutable std::once_flag parsing;  // of parsed
    mutable std::shared_ptr<const GitIndexTable> parsed;  // GitIndexTable::read's of the whole, once kept

    /** Has the calls after it read keep one parse of its bytes: GitRepository::index keeps the file. `held`: the
     *  repository's count of the bytes it reports, the parse's in it while this lives. */
    void keep(std::shared_ptr<std::atomic<int64_t>> held) const noexcept {
      this->held_ = std::move(held);
      this->kept_.store(true, std::memory_order_release);
    }
    bool kept() const noexcept { return this->kept_.load(std::memory_order_acquire); }

    explicit GitIndexFile(std::string named) : path(std::move(named)) {
#ifdef _WIN32
      this->bytes = GitIndexBytes(this->path, this->stamp);
      this->none = this->bytes.size() == 0 && !git_exists_(this->path);
      this->empty = this->stamp.present && this->stamp.size == 0;
#else
      struct stat st{};
      this->bytes = GitIndexBytes(this->path, &st);
      this->stamp = git_stamp_of_(st);
      // none yet: nothing is in it; git fails where it cannot look
      this->none = this->bytes.size() == 0 && !git_exists_(this->path) && errno == ENOENT;
      this->empty = S_ISREG(st.st_mode) && st.st_size == 0;
#endif
    }

    ~GitIndexFile();

   private:
    friend class GitIndexTable;
    mutable std::atomic<bool> kept_ = false;
    mutable std::shared_ptr<std::atomic<int64_t>> held_;  // keep()'s, read once kept_ is
  };

  /** The index file of one path kept for the calls after: taken again while its stamp holds for the file asked (ino in
   * it: the same file, whatever path a reader names it by); kept once seen unchanged from one read to the next, as
   *  commitGraph() keeps one. Windows reads one per call (GitIndexBytes). */
  class GitKeptIndex : NonCopyable {
   public:
    /** The index at `path`; `held`: the count a kept one's parse adds to. */
    std::shared_ptr<const GitIndexFile> get(
      const std::string & path, const std::shared_ptr<std::atomic<int64_t>> & held
    ) {
#ifdef _WIN32
      return std::make_shared<const GitIndexFile>(path);
#else
      std::shared_ptr<const GitIndexFile> kept;
      {
        const std::scoped_lock lock(this->mutex_);
        kept = this->index_;
      }
      // By its ctime too, which no writer sets: one written with the time of the one before (writeIndex) is another
      const GitFileStamp now = kept != nullptr ? git_stamp_(path, false) : GitFileStamp();
      if (kept != nullptr && kept->stamp.holds(now) && kept->stamp.ctime == now.ctime) {
        if (kept->path != path) [[unlikely]] {
          // Read by a caller naming it otherwise: a damage report names it as this one does
          git_spelled_(std::make_shared<const GitSpelling>(GitSpelling{.asked = {path}, .real = {kept->path}}));
        }
        return kept;
      }
      auto file = std::make_shared<const GitIndexFile>(path);
      std::shared_ptr<const GitIndexFile> dropped;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      const uint64_t seen = std::exchange(this->seen_, git_stamp_key_(file->stamp.ctime, file->stamp));
      dropped = std::exchange(this->index_, seen == this->seen_ && file->bytes.size() != 0 ? file : nullptr);
      if (this->index_ == file) {
        file->keep(held);
      }
      return file;
#endif
    }

    /** Forgets the one kept. */
    void clear() {
      std::shared_ptr<const GitIndexFile> dropped;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      dropped = std::exchange(this->index_, nullptr);
      this->seen_ = 0;
    }

   private:
    std::mutex mutex_;  // the two below
    std::shared_ptr<const GitIndexFile> index_;
    uint64_t seen_ = 0;  // git_stamp_key_ of the last bytes read
  };

  /** GitIndexTable's `keep` taking every entry. */
  struct GitIndexAll {
    constexpr bool operator()(std::string_view /*name*/, uint32_t /*mode*/) const noexcept { return true; }
  };

  /** git's index (gitformat-index(5), versions 2 to 4, split or sparse) as a tree is compared with it: its entries in
   *  order, and the id of each folder it knows to be unchanged since that tree was written. */
  class GitIndexTable : NonCopyable {
   public:
    struct Entry {
      const char * name;
      uint32_t size;
      uint32_t mode;
      const uint8_t * oid;  // after the entry's stat fields
      uint16_t flags;  // GitIndexEntry's
      uint16_t extended;
      uint8_t stage;

      std::string_view text() const noexcept { return {this->name, this->size}; }
      bool intended() const noexcept { return (this->extended & 0x2000U) != 0; }  // git add --intent-to-add
    };

    /** A folder of the cache-tree extension. */
    struct Folder {
      std::string_view name;
      const uint8_t * oid;  // null when entries below it changed
      uint32_t entries;
      uint32_t folders;  // directly below it
      uint32_t first;  // the first of them in below_
      uint32_t above;
    };

    static constexpr uint32_t NONE = UINT32_MAX;

    /** The index `file` (GitRepository::index), a split one's shared part in `gitDir`, holding the entries
     *  `keep(name, mode)` takes: a call asking of a few names holds those alone. False when it cannot be read whole. */
    template <typename Keep = GitIndexAll>
    bool read(
      std::shared_ptr<const GitIndexFile> file, const std::string & gitDir, size_t oidSize, const Keep & keep = {}
    ) {
      this->oidSize_ = oidSize;
      this->file_ = std::move(file);
      if (this->file_->bytes.size() == 0) {
        if (this->file_->empty) [[unlikely]] {
          git_damaged_(this->file_->path);
        }
        return this->file_->none;
      }
      constexpr bool whole = std::is_same_v<Keep, GitIndexAll>;
      if (const GitIndexTable * const kept = this->file_->kept() ? this->parsed_(gitDir) : nullptr; kept != nullptr) {
        this->copy_<whole>(*kept, keep);
        return true;
      }
      GitIndexLink link;
      // A split index's entries with no name replace shared ones by their order: each is kept until joined.
      const bool parsed =
        this->parse_<whole>(this->file_->bytes, gitDir, this->entries_, &link, [&](const Entry & entry) {
          this->held_ += entry.size != 0 ? 1 : 0;
          return entry.size == 0 || keep(entry.text(), entry.mode);
        });
      if (!parsed || (link.shared.empty() && this->nameless_)) [[unlikely]] {
        if (!this->refused_) {
          git_damaged_(this->file_->path);
        }
        return false;
      }
      return link.shared.empty() || this->join_<whole>(gitDir, link, keep);
    }

    const std::vector<Entry> & entries() const noexcept { return this->entries_; }

    /** The stamp of the file read, of its descriptor: the index's time to git's racy check. */
    GitFileStamp stamp() const noexcept { return this->file_ != nullptr ? this->file_->stamp : GitFileStamp(); }

    /** How many entries the index holds, those `keep` left out too. */
    size_t held() const noexcept { return this->held_; }

    /** About what this holds on the heap: the file's bytes are mapped, not counted. */
    int64_t heapBytes() const noexcept {
      return static_cast<int64_t>(
        sizeof(*this) + (this->entries_.capacity() * sizeof(Entry)) + (this->folders_.capacity() * sizeof(Folder)) +
        (this->below_.capacity() * sizeof(uint32_t)) + this->blockBytes_
      );
    }

    /** All `entry` holds but its name. */
    GitIndexEntry fields(const Entry & entry) const noexcept {
      GitIndexEntry out;
      std::memcpy(out.stat, entry.oid - sizeof(out.stat), sizeof(out.stat));
      std::memcpy(out.oid, entry.oid, this->oidSize_);
      out.flags = entry.flags;
      out.extended = entry.extended;
      out.stage = entry.stage;
      return out;
    }

    /** The size of what it was read from, with the names no file holds whole (version 4's). */
    size_t bytes() const noexcept {
      return (this->file_ != nullptr ? this->file_->bytes.size() : 0) + this->sharedMap_.size() + this->blockBytes_ +
        this->keptBytes_;
    }

    /** Whether it holds a folder as one entry. */
    bool sparse() const noexcept { return this->sparse_; }

    /** Whether it is one file of version 2, with no extension but those git makes anew and the untracked cache: nothing
     *  is lost to one that writes its entries and git_append_untracked_ of untracked(). */
    bool plain() const noexcept { return this->beyond_.empty(); }

    /** What keeps it from being plain(), the first: "version 4", "split", "sparse" or "extension XYZW". */
    const std::string & beyond() const noexcept { return this->beyond_; }

    /** The untracked cache (gitformat-index(5)) of a file not split; empty: none. */
    std::string_view untracked() const noexcept { return this->untracked_; }

    /** Puts in place of each folder held as one entry that `wants(name)`, `/` at its end, what `keep` takes of its
     *  tree, skip-worktree as git marks it; `storeOf()`: the objects or null. False where a tree does not read (damage
     *  failed the call, or only git can tell): its folder stays one entry, but `asLsFiles` ends it past git's depth or
     *  where a replacement leads to no tree, as ensure_full_index's read_tree_at fails unheeded. */
    template <typename StoreOf, typename Wants, typename Keep = GitIndexAll>
    bool expand(const StoreOf & storeOf, const Wants & wants, const Keep & keep = {}, bool asLsFiles = false) {
      struct Open {
        GitObject tree;
        const uint8_t * at;
        const uint8_t * end;
        const uint8_t * oid;
        size_t prefix;
      };
      std::vector<Entry> expanded;
      expanded.reserve(this->entries_.size());
      std::vector<Open> open;
      std::string name;
      enum class Entered : uint8_t { YES, NO, ENDS, DEEP };  // ENDS: one asLsFiles ends
      GitObjectStore * objects = nullptr;
      const auto enter = [&](const uint8_t * oid) {
        objects = storeOf();
        GitObject tree;
        if (objects == nullptr) {
          return Entered::NO;
        }
        if (objects->deeper(open.size())) [[unlikely]] {
          return Entered::DEEP;
        }
        if (!objects->readParsed(oid, tree)) {
          // what replaces it is no tree, or none: ensure_full_index's read_tree_at fails unheeded
          const uint8_t * const real = objects->real(oid);
          return asLsFiles && real != oid && real != nullptr ? Entered::ENDS : Entered::NO;
        }
        const uint8_t * const at = tree.bytes.get();
        const uint8_t * const end = at + tree.size;
        open.push_back({.tree = std::move(tree), .at = at, .end = end, .oid = oid, .prefix = name.size()});
        return Entered::YES;
      };
      bool told = true;
      for (const Entry & entry : this->entries_) {
        if (entry.mode != GIT_MODE_FOLDER || !wants(entry.text())) [[likely]] {
          expanded.push_back(entry);
          continue;
        }
        name = entry.text();
        if (const Entered entered = enter(entry.oid); entered != Entered::YES) {
          if (entered == Entered::DEEP && !asLsFiles) [[unlikely]] {
            return false;
          }
          if (entered == Entered::NO) {
            expanded.push_back(entry);
            told = false;
          }
          continue;
        }
        while (!open.empty()) {
          Open & folder = open.back();
          name.resize(folder.prefix);
          if (folder.at == folder.end) {
            open.pop_back();
            continue;
          }
          GitTreeEntry file;
          if (!git_next_tree_entry_(folder.at, folder.end, this->oidSize_, file)) [[unlikely]] {
            objects->unparsed(folder.oid);
            return false;
          }
          name += file.name;
          name.append(file.mode == GIT_MODE_FOLDER ? 1 : 0, '/');
          const bool opens = file.mode == GIT_MODE_FOLDER && wants(std::string_view(name));
          const Entered entered = opens ? enter(file.oid) : Entered::NO;
          if (entered == Entered::YES) {
            continue;
          }
          if (entered == Entered::DEEP && !asLsFiles) [[unlikely]] {
            return false;  // all at once: each folder on the way may hold itself more than once
          }
          if (entered != Entered::NO) [[unlikely]] {
            open.clear();
            continue;
          }
          told = told && !opens;
          if (keep(std::string_view(name), file.mode) || opens) {
            expanded.push_back(this->unchecked_(name, file));
          }
        }
      }
      this->entries_ = std::move(expanded);
      return told;
    }

    /** The whole index's folder, NONE when it has none. */
    uint32_t root() const noexcept { return this->folders_.empty() ? NONE : 0; }
    const Folder & folder(uint32_t at) const noexcept { return this->folders_[at]; }

    /** The folder `name` directly below `above`, NONE when not known. */
    uint32_t below(uint32_t above, std::string_view name) const noexcept {
      if (above == NONE) {
        return NONE;
      }
      const uint32_t * const first = this->below_.data() + this->folders_[above].first;
      const uint32_t * const end = first + this->folders_[above].folders;
      const auto before = [this](uint32_t folder, std::string_view other) noexcept {
        const std::string_view own = this->folders_[folder].name;
        return own.size() != other.size() ? own.size() < other.size() : own < other;  // the order git writes them in
      };
      const uint32_t * const found = std::lower_bound(first, end, name, before);
      return found != end && this->folders_[*found].name == name ? *found : NONE;
    }

    /** The entry git reads in place of the attributes file `name`: its own, or our side of a conflict. Null: none; one
     *  of mode GIT_MODE_FOLDER: a folder held as one entry, which may hold it. */
    const Entry * copyOf(std::string_view name) const noexcept {
      const Entry * at = this->first_(name);
      if (at != nullptr && at->stage == 1 && at != &this->entries_.back() && at[1].text() == name) {
        ++at;
      }
      return at != nullptr && (at->stage == 0 || at->stage == 2) ? at : nullptr;
    }

    /** The entry of the file `name` at `stage`; null for none, or where it is in a folder held as one entry. */
    const Entry * at(std::string_view name, uint8_t stage) const noexcept {
      auto entry = std::ranges::lower_bound(this->entries_, name, {}, &Entry::text);
      while (entry != this->entries_.end() && entry->text() == name && entry->stage != stage) {
        ++entry;
      }
      return entry != this->entries_.end() && entry->text() == name && entry->mode != GIT_MODE_FOLDER ? &*entry
                                                                                                      : nullptr;
    }

    /** Whether `name` lies in a folder held as one entry. */
    bool collapses(std::string_view name) const noexcept {
      const Entry * const at = this->first_(name);
      return at != nullptr && at->mode == GIT_MODE_FOLDER;
    }

    /** The entry git reads in place of the rules file `name`, as copyOf but for a conflict, which has none. */
    const Entry * fileOf(std::string_view name) const noexcept {
      const Entry * const at = this->first_(name);
      return at != nullptr && at->stage == 0 ? at : nullptr;
    }

    /** Whether the file `name` is in it, or may be in a folder a sparse index collapses. */
    bool mayHold(std::string_view name) const noexcept {
      const auto at = std::ranges::upper_bound(this->entries_, name, {}, &Entry::text);
      if (at == this->entries_.begin()) {
        return false;
      }
      const Entry & last = *(at - 1);  // a collapsed folder, `/` at its end, comes last before what it holds
      return last.text() == name ? (last.mode & 0170000U) == 0100000U
                                 : last.text().ends_with('/') && name.starts_with(last.text());
    }

   private:
    /** The first entry named `name`, or the folder held as one entry which may hold it; null: none. */
    const Entry * first_(std::string_view name) const noexcept {
      const auto at = std::ranges::lower_bound(this->entries_, name, {}, &Entry::text);
      if (at != this->entries_.end() && at->text() == name) {
        return &*at;
      }
      const Entry * const last = at == this->entries_.begin() ? nullptr : &*(at - 1);
      return last != nullptr && last->mode == GIT_MODE_FOLDER && name.starts_with(last->text()) ? last : nullptr;
    }

    /** Appends to `entries` each entry of `map` that `take` returns true for. `link`: null for a shared index, which
     *  has neither one nor folders of its own. */
    template <bool Whole, typename Take>
    bool parse_(
      const GitIndexBytes & map,
      const std::string & gitDir,
      std::vector<Entry> & entries,
      GitIndexLink * link,
      const Take & take
    ) {
      const uint8_t * at = map.data();
      if (map.size() < 12 + this->oidSize_ || std::memcmp(at, "DIRC", 4) != 0) {
        return false;
      }
      const uint8_t * const end = at + map.size() - this->oidSize_;
      const uint32_t version = git_load32_(at + 4);
      const uint32_t count = git_load32_(at + 8);
      if (version != 2 && this->plain()) {
        this->beyond_ = "version " + std::to_string(version);
      }
      at += 12;
      const size_t fixed = 40 + this->oidSize_ + 2;  // stat data, the object id, the flags
      if (version < 2 || version > 4) {
        this->refused_ = true;  // another git's, which only git can tell of
        return false;
      }
      if (count > static_cast<size_t>(end - at) / fixed) {
        return false;
      }
      if constexpr (Whole) {
        entries.reserve(count + this->entries_.size());  // a split index's own join the shared ones
      }
      std::string_view above;  // version 4: the name before
      for (uint32_t i = 0; i < count; ++i) {
        if (static_cast<size_t>(end - at) < fixed + 2) [[unlikely]] {
          return false;
        }
        const uint32_t flags = (static_cast<uint32_t>(at[fixed - 2]) << 8U) | at[fixed - 1];
        const bool extended = version >= 3 && (flags & 0x4000U) != 0;
        Entry entry{
          .name = nullptr,
          .size = 0,
          .mode = git_load32_(at + 24),
          .oid = at + 40,
          .flags = static_cast<uint16_t>(flags),
          .extended = static_cast<uint16_t>(extended ? (static_cast<uint32_t>(at[fixed]) << 8U) | at[fixed + 1] : 0),
          .stage = static_cast<uint8_t>((flags >> 12U) & 3U)
        };
        const uint8_t * const start = at;
        at += fixed + (extended ? 2 : 0);
        uint64_t cut = 0;
        if (version == 4 && (!git_next_offset_(at, end, cut) || cut > above.size())) [[unlikely]] {
          return false;
        }
        const auto * const nul = static_cast<const uint8_t *>(std::memchr(at, 0, static_cast<size_t>(end - at)));
        if (nul == nullptr) [[unlikely]] {
          return false;
        }
        std::string_view name(reinterpret_cast<const char *>(at), static_cast<size_t>(nul - at));
        if (version == 4) {
          name = this->join_(above.substr(0, above.size() - static_cast<size_t>(cut)), name);
          above = name;
          at = nul + 1;
        } else {
          const size_t taken =
            ((static_cast<size_t>(nul - start) + 8) / 8) * 8;  // NULs to a multiple of 8, one at least
          if (static_cast<size_t>(end - start) < taken) [[unlikely]] {
            return false;
          }
          at = start + taken;
        }
        if (const size_t size = flags & 0xFFFU; name.size() != size && size != 0xFFF) [[unlikely]] {
          return false;  // it holds a NUL: git takes it whole here and its start there, and crashes on some
        }
        if (name.empty()) [[unlikely]] {
          if (link == nullptr || this->held_ != 0) {
            return false;  // those that replace come first
          }
          this->nameless_ = true;
        }
        if (entry.mode == GIT_MODE_FOLDER) [[unlikely]] {
          if (!name.ends_with('/')) {
            return false;
          }
          this->sparse_ = true;
        }
        entry.name = name.data();
        entry.size = static_cast<uint32_t>(name.size());
        if (take(entry)) {
          entries.push_back(entry);
        } else if (version == 4) {  // its bytes stay readable as `above` until the next name takes their place
          this->room_ -= name.size();
          this->roomLeft_ += name.size();
        }
      }
      while (end - at >= 8) {
        const std::string_view id(reinterpret_cast<const char *>(at), 4);
        const uint32_t size = git_load32_(at + 4);
        at += 8;
        if (size > static_cast<size_t>(end - at)) [[unlikely]] {
          return false;
        }
        if (
          id != "TREE" && id != "REUC" && id != "EOIE" && id != "IEOT" && id != "FSMN" && id != "UNTR" && this->plain()
        ) {
          this->beyond_ = id == "link" ? "split" : id == "sdir" ? "sparse" : "extension " + std::string(id);
        }
        if (id == "link" && link != nullptr) {
          GitIndexReader reader(at, size);
          uint64_t left = size;
          if (!git_read_link_(reader, left, gitDir, this->oidSize_, *link)) [[unlikely]] {
            return false;
          }
        } else if (id == "TREE" && link != nullptr) {
          if (Whole && !this->parseFolders_(at, at + size)) {  // only a whole index is compared with a tree
            this->folders_.clear();  // only the time it saves is lost
          }
        } else if (id == "UNTR") {
          this->untracked_ = {reinterpret_cast<const char *>(at), size};
        } else if (id != "sdir" && (id[0] < 'A' || id[0] > 'Z')) {
          this->refused_ = true;
          return false;  // one git must know to read the rest
        }
        at += size;
      }
      return true;
    }

    /** The parse of the whole of file_, made by the first call to ask, given to every call after; null where it does
     *  not read, or is split (its shared part is read per call). */
    const GitIndexTable * parsed_(const std::string & gitDir) const {
      const GitIndexFile & file = *this->file_;
      std::call_once(file.parsing, [&] {
        auto table = std::make_shared<GitIndexTable>();
        table->oidSize_ = this->oidSize_;
        GitIndexLink link;
        const bool parsed = table->parse_<true>(file.bytes, gitDir, table->entries_, &link, [&](const Entry & entry) {
          table->held_ += entry.size != 0 ? 1 : 0;
          return true;
        });
        if (parsed && link.shared.empty() && !table->nameless_) {
          file.held_->fetch_add(table->heapBytes(), std::memory_order_relaxed);
          file.parsed = std::move(table);  // its names lie in file's bytes or its own blocks
        }
      });
      return file.parsed != nullptr && file.parsed->oidSize_ == this->oidSize_ ? file.parsed.get() : nullptr;
    }

    /** What read() takes of `kept`, parsed_()'s: the entries `keep` takes, and where `Whole` its folders too. */
    template <bool Whole, typename Keep>
    void copy_(const GitIndexTable & kept, const Keep & keep) {
      this->sparse_ = kept.sparse_;
      this->beyond_ = kept.beyond_;
      this->untracked_ = kept.untracked_;
      this->held_ = kept.held_;
      this->keptBytes_ = kept.blockBytes_;
      if constexpr (Whole) {
        this->entries_ = kept.entries_;
        this->folders_ = kept.folders_;
        this->below_ = kept.below_;
      } else {
        for (const Entry & entry : kept.entries_) {
          if (keep(entry.text(), entry.mode)) {
            this->entries_.push_back(entry);
          }
        }
      }
    }

    /** `size` bytes, kept as long as this. */
    char * take_(size_t size) {
      if (this->roomLeft_ < size) {
        static constexpr size_t BLOCK = 64 * 1024;
        this->roomLeft_ = std::max(size, BLOCK);
        this->blockBytes_ += this->roomLeft_;
        this->room_ = this->blocks_.emplace_back(new char[this->roomLeft_]).get();
      }
      char * const at = this->room_;
      this->room_ += size;
      this->roomLeft_ -= size;
      return at;
    }

    /** `left` and `right` as one name, kept as long as this. */
    std::string_view join_(std::string_view left, std::string_view right) {
      const size_t size = left.size() + right.size();
      char * const name = this->take_(size);
      std::char_traits<char>::move(name, left.data(), left.size());  // `left` may be there already
      std::copy(right.begin(), right.end(), name + left.size());
      return {name, size};
    }

    /** `file` of a tree as the entry `name`, its stat all 0 but the mode, as fields() reads one. */
    Entry unchecked_(std::string_view name, const GitTreeEntry & file) {
      constexpr size_t STAT = sizeof(GitIndexEntry::stat);
      char * const at = this->take_(STAT + this->oidSize_ + name.size());
      std::memset(at, 0, STAT);
      for (size_t i = 0; i < 4; ++i) {
        at[24 + i] = static_cast<char>((file.mode >> (24 - (8 * i))) & 0xFFU);
      }
      char * const oid = at + STAT;
      std::memcpy(oid, file.oid, this->oidSize_);
      char * const text = oid + this->oidSize_;
      std::copy(name.begin(), name.end(), text);
      return {
        .name = text,
        .size = static_cast<uint32_t>(name.size()),
        .mode = file.mode,
        .oid = reinterpret_cast<const uint8_t *>(oid),
        .flags = 0x4000,
        .extended = 0x4000,
        .stage = 0,
      };
    }

    bool parseFolders_(const uint8_t * at, const uint8_t * end) {
      this->folders_.clear();  // an extension named twice
      std::vector<std::pair<uint32_t, uint32_t>> open;  // each folder being read, and how many below it are left
      const auto number = [&](uint8_t stop, int64_t & value) {
        const bool negative = at != end && *at == '-';
        at += negative ? 1 : 0;
        value = 0;
        const uint8_t * const start = at;
        for (; at != end && *at >= '0' && *at <= '9' && value < UINT32_MAX; ++at) {
          value = (value * 10) + (*at - '0');
        }
        const bool read = at != start && at != end && *at == stop && value < UINT32_MAX;
        at += read ? 1 : 0;
        value = negative ? -value : value;
        return read;
      };
      do {
        const auto * const nul = static_cast<const uint8_t *>(std::memchr(at, 0, static_cast<size_t>(end - at)));
        if (nul == nullptr) {
          return false;
        }
        const std::string_view name(reinterpret_cast<const char *>(at), static_cast<size_t>(nul - at));
        at = nul + 1;
        int64_t entries = 0;
        int64_t folders = 0;
        if (!number(' ', entries) || !number('\n', folders) || folders < 0) {
          return false;
        }
        const bool valid = entries >= 0;
        if (valid && static_cast<size_t>(end - at) < this->oidSize_) {
          return false;
        }
        uint32_t above = 0;
        if (!open.empty()) {
          above = open.back().first;
          --open.back().second;
        }
        open.emplace_back(static_cast<uint32_t>(this->folders_.size()), static_cast<uint32_t>(folders));
        this->folders_.push_back(
          {.name = name,
           .oid = valid ? at : nullptr,
           .entries = valid ? static_cast<uint32_t>(entries) : 0,
           .folders = static_cast<uint32_t>(folders),
           .first = 0,
           .above = above}
        );
        at += valid ? this->oidSize_ : 0;
        while (!open.empty() && open.back().second == 0) {
          open.pop_back();
        }
      } while (!open.empty());
      uint32_t past = 0;
      for (Folder & folder : this->folders_) {
        past += folder.folders;
        folder.first = past;
      }
      this->below_.resize(past);
      for (auto i = static_cast<uint32_t>(this->folders_.size()); i-- > 1;) {
        this->below_[--this->folders_[this->folders_[i].above].first] = i;
      }
      return true;
    }

    /** The entries of the shared index in `gitDir` with what this one, read as its own, deletes, replaces and adds,
     * those `keep` takes. */
    template <bool Whole, typename Keep>
    bool join_(const std::string & gitDir, const GitIndexLink & link, const Keep & keep) {
      std::vector<Entry> joined;
      size_t index = 0;
      size_t replacing = 0;  // the entries with no name come first, one for each replaced
      bool told = true;
      const std::string shared = link.path(gitDir);
#ifdef _WIN32
      GitFileStamp stamp;
      this->sharedMap_ = GitIndexBytes(shared, stamp);
      const bool unmapped = this->sharedMap_.size() == 0 && (stamp.present ? stamp.size != 0 : git_exists_(shared));
#else
      struct stat st{};
      this->sharedMap_ = GitIndexBytes(shared, &st);
      const bool unmapped = git_map_failed_(this->sharedMap_, st, errno);
#endif
      if (unmapped) [[unlikely]] {
        return false;  // one that does not open now, as the index itself: only git can tell
      }
      const bool parsed = this->parse_<Whole>(this->sharedMap_, gitDir, joined, nullptr, [&](Entry & entry) {
        const size_t at = index++;
        if (GitIndexLink::has(link.deleted, at)) {
          return false;
        }
        if (GitIndexLink::has(link.replaced, at)) {
          if (replacing == this->entries_.size() || this->entries_[replacing].size != 0) {
            told = false;
            return false;
          }
          const std::string_view name = entry.text();
          entry = this->entries_[replacing++];
          entry.name = name.data();
          entry.size = static_cast<uint32_t>(name.size());
        }
        ++this->held_;
        return keep(entry.text(), entry.mode);
      });
      if (!parsed || !told) [[unlikely]] {
        if (!this->refused_) {
          git_damaged_(shared);
        }
        return false;
      }
      const size_t added = joined.size();
      for (size_t i = replacing; i < this->entries_.size(); ++i) {
        if (this->entries_[i].size == 0) [[unlikely]] {
          git_damaged_(this->file_->path);
          return false;
        }
        joined.push_back(this->entries_[i]);
      }
      std::ranges::inplace_merge(
        joined, joined.begin() + static_cast<ptrdiff_t>(added), [](const Entry & left, const Entry & right) {
          const int order = left.text().compare(right.text());
          return order != 0 ? order < 0 : left.stage < right.stage;
        }
      );
      this->entries_ = std::move(joined);
      return true;
    }

    size_t oidSize_ = 0;
    std::shared_ptr<const GitIndexFile> file_;
    GitIndexBytes sharedMap_;
    bool sparse_ = false;
    std::string beyond_;
    std::string_view untracked_;  // in file_'s bytes
    bool refused_ = false;  // of a version or an extension git must know: not damage
    size_t held_ = 0;
    bool nameless_ = false;  // an entry of a split index replaces a shared one, whose name it has
    std::vector<Entry> entries_;
    std::vector<Folder> folders_;  // each before those below it
    std::vector<uint32_t> below_;  // the folders directly below each, together
    std::vector<std::unique_ptr<char[]>> blocks_;  // the names no file holds whole
    size_t blockBytes_ = 0;  // of blocks_
    size_t keptBytes_ = 0;  // of those of the table it was copied from
    char * room_ = nullptr;
    size_t roomLeft_ = 0;
  };

  inline GitIndexFile::~GitIndexFile() {
    if (this->parsed != nullptr) {
      this->held_->fetch_sub(this->parsed->heapBytes(), std::memory_order_relaxed);
    }
  }

}  // namespace fast_fs_hash

#endif