/**
 * git-index-core.h — git's index whole, its names and ids left in the file's bytes.
 */

#ifndef _FAST_FS_HASH_GIT_INDEX_CORE_H
#define _FAST_FS_HASH_GIT_INDEX_CORE_H

#include "core/NonCopyable.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "git/git-objects-core.h"
#include "io/FileMap.h"

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

#ifdef _WIN32
  /** An index file's bytes, read: git could not replace one that is mapped. None when it cannot be read. */
  class GitIndexBytes {
   public:
    GitIndexBytes() = default;
    explicit GitIndexBytes(const std::string & path) {
      if (!git_read_file_(path, this->bytes_)) {
        this->bytes_.clear();
      }
    }

    // NOLINTNEXTLINE(cppcoreguidelines-pro-type-reinterpret-cast)
    const uint8_t * data() const noexcept { return reinterpret_cast<const uint8_t *>(this->bytes_.data()); }
    size_t size() const noexcept { return this->bytes_.size(); }

   private:
    std::string bytes_;
  };
#else
  using GitIndexBytes = FileMap;
#endif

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

    /** The index at `path`, a split one's shared part in `gitDir`; false when it cannot be read whole. */
    bool read(const std::string & path, const std::string & gitDir, size_t oidSize) {
      this->oidSize_ = oidSize;
      this->map_ = GitIndexBytes(path);
      if (this->map_.size() == 0) {
        if (git_exists_(path)) {
          return false;
        }
#ifndef _WIN32
        return errno == ENOENT;  // none yet: nothing is in it; git fails where it cannot look
#else
        return true;
#endif
      }
      GitIndexLink link;
      return this->parse_(this->map_, this->entries_, &link) &&
        (link.shared.empty() ? !this->nameless_ : this->join_(gitDir + "/sharedindex." + link.shared, link));
    }

    const std::vector<Entry> & entries() const noexcept { return this->entries_; }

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

    /** The size of what it was read from. */
    size_t bytes() const noexcept { return this->map_.size() + this->sharedMap_.size(); }

    /** Whether it holds a folder as one entry. */
    bool sparse() const noexcept { return this->sparse_; }

    /** Puts in place of each folder held as one entry what its tree holds, marked skip-worktree as git marks it.
     *  `wants` says by its name, `/` at the end, whether a folder is opened, one in an opened folder too: any other is
     *  one entry. False, the entries as they were, when a tree does not read. */
    template <typename Wants>
    bool expand(GitObjectStore & objects, const Wants & wants) {
      struct Open {
        GitObject tree;
        const uint8_t * at;
        const uint8_t * end;
        size_t prefix;
      };
      std::vector<Entry> expanded;
      expanded.reserve(this->entries_.size());
      std::vector<Open> open;
      std::string name;
      const auto enter = [&](const uint8_t * oid) {
        GitObject tree;
        if (open.size() > GIT_TREE_DEPTH_MAX || !objects.read(oid, tree) || tree.type != GIT_OBJECT_TREE) {
          return false;
        }
        const uint8_t * const at = tree.bytes.get();
        const uint8_t * const end = at + tree.size;
        open.push_back({.tree = std::move(tree), .at = at, .end = end, .prefix = name.size()});
        return true;
      };
      for (const Entry & entry : this->entries_) {
        if (entry.mode != GIT_MODE_FOLDER || !wants(entry.text())) [[likely]] {
          expanded.push_back(entry);
          continue;
        }
        name = entry.text();
        if (!enter(entry.oid)) {
          return false;
        }
        while (!open.empty()) {
          Open & folder = open.back();
          if (folder.at == folder.end) {
            open.pop_back();
            continue;
          }
          GitTreeEntry file;
          if (!git_next_tree_entry_(folder.at, folder.end, this->oidSize_, file)) {
            return false;
          }
          name.resize(folder.prefix);
          name += file.name;
          name.append(file.mode == GIT_MODE_FOLDER ? 1 : 0, '/');
          if (file.mode != GIT_MODE_FOLDER || !wants(std::string_view(name))) {
            expanded.push_back(this->unchecked_(name, file));
          } else if (!enter(file.oid)) {
            return false;
          }
        }
      }
      this->entries_ = std::move(expanded);
      return true;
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

    /** The entry git reads in place of the file `name`: its own, or one side of a conflict. Null: none; one of mode
     *  GIT_MODE_FOLDER: a folder held as one entry, which may hold it. */
    const Entry * copyOf(std::string_view name) const noexcept {
      auto at = std::ranges::lower_bound(this->entries_, name, {}, &Entry::text);
      if (at == this->entries_.end() || at->text() != name) {
        const Entry * const last = at == this->entries_.begin() ? nullptr : &*(at - 1);
        return last != nullptr && last->mode == GIT_MODE_FOLDER && name.starts_with(last->text()) ? last : nullptr;
      }
      for (; at != this->entries_.end() && at->text() == name; ++at) {
        if (at->stage == 0 || at->stage == 2) {
          return at->mode >> 12 == GIT_MODE_TYPE_GITLINK ? nullptr : &*at;
        }
      }
      return nullptr;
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
    /** `link`: null for a shared index, which has neither one nor folders of its own. */
    bool parse_(const GitIndexBytes & map, std::vector<Entry> & entries, GitIndexLink * link) {
      const uint8_t * at = map.data();
      if (map.size() < 12 + this->oidSize_ || std::memcmp(at, "DIRC", 4) != 0) {
        return false;
      }
      const uint8_t * const end = at + map.size() - this->oidSize_;
      const uint32_t version = git_load32_(at + 4);
      const uint32_t count = git_load32_(at + 8);
      at += 12;
      const size_t fixed = 40 + this->oidSize_ + 2;  // stat data, the object id, the flags
      if (version < 2 || version > 4 || count > static_cast<size_t>(end - at) / fixed) {
        return false;
      }
      entries.reserve(count);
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
        const size_t known = flags & 0xFFFU;
        const uint8_t * nul = at + known;
        if (version == 4 || known == 0xFFF || known >= static_cast<size_t>(end - at) || *nul != 0) {
          nul = static_cast<const uint8_t *>(std::memchr(at, 0, static_cast<size_t>(end - at)));
          if (nul == nullptr) [[unlikely]] {
            return false;
          }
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
        if (name.empty()) [[unlikely]] {
          if (link == nullptr) {
            return false;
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
        entries.push_back(entry);
      }
      while (end - at >= 8) {
        const std::string_view id(reinterpret_cast<const char *>(at), 4);
        const uint32_t size = git_load32_(at + 4);
        at += 8;
        if (size > static_cast<size_t>(end - at)) [[unlikely]] {
          return false;
        }
        if (id == "link" && link != nullptr) {
          GitIndexReader reader(at, size);
          uint64_t left = size;
          if (!git_read_link_(reader, left, this->oidSize_, *link)) [[unlikely]] {
            return false;
          }
        } else if (id == "TREE" && link != nullptr) {
          if (!this->parseFolders_(at, at + size)) {
            this->folders_.clear();  // only the time it saves is lost
          }
        } else if (id != "sdir" && (id[0] < 'A' || id[0] > 'Z')) {
          return false;  // one git must know to read the rest
        }
        at += size;
      }
      return true;
    }

    /** `size` bytes, kept as long as this. */
    char * take_(size_t size) {
      if (this->roomLeft_ < size) {
        static constexpr size_t BLOCK = 64 * 1024;
        this->roomLeft_ = std::max(size, BLOCK);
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
      std::copy(left.begin(), left.end(), name);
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

    /** The entries of the shared index at `path` with what this one, read as its own, deletes, replaces and adds. */
    bool join_(const std::string & path, const GitIndexLink & link) {
      std::vector<Entry> shared;
      this->sharedMap_ = GitIndexBytes(path);
      if (!this->parse_(this->sharedMap_, shared, nullptr)) {
        return false;
      }
      std::vector<Entry> joined;
      joined.reserve(shared.size() + this->entries_.size());
      size_t replacing = 0;  // the entries with no name come first, one for each replaced
      for (size_t i = 0; i < shared.size(); ++i) {
        if (GitIndexLink::has(link.deleted, i)) {
          continue;
        }
        Entry & entry = joined.emplace_back(shared[i]);
        if (GitIndexLink::has(link.replaced, i)) {
          if (replacing == this->entries_.size() || this->entries_[replacing].size != 0) {
            return false;
          }
          entry = this->entries_[replacing++];
          entry.name = shared[i].name;
          entry.size = shared[i].size;
        }
      }
      const size_t added = joined.size();
      for (size_t i = replacing; i < this->entries_.size(); ++i) {
        if (this->entries_[i].size == 0) {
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
    GitIndexBytes map_;
    GitIndexBytes sharedMap_;
    bool sparse_ = false;
    bool nameless_ = false;  // an entry of a split index replaces a shared one, whose name it has
    std::vector<Entry> entries_;
    std::vector<Folder> folders_;  // each before those below it
    std::vector<uint32_t> below_;  // the folders directly below each, together
    std::vector<std::unique_ptr<char[]>> blocks_;  // the names no file holds whole
    char * room_ = nullptr;
    size_t roomLeft_ = 0;
  };

}  // namespace fast_fs_hash

#endif
