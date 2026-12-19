/**
 * git-reftable-core.h — the refs a reftable directory holds (git's Documentation/technical/reftable): each table read
 * where a name needs it, by its index and its blocks' restarts.
 */

#ifndef _FAST_FS_HASH_GIT_REFTABLE_CORE_H
#define _FAST_FS_HASH_GIT_REFTABLE_CORE_H

#include "core/NonCopyable.h"
#include "git/git-files.h"
#include "git/git-packed-refs-core.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  /** What one ref holds, the refs it leads to not followed. */
  struct GitRefValue {
    enum class Kind : uint8_t {
      ABSENT,
      OID,  // text: the object id, hex in lower case
      SYMBOLIC,  // text: the ref it names
      BROKEN,  // what git makes nothing of
    };
    Kind kind = Kind::ABSENT;
    std::string text;
  };

  /** zlib's CRC-32. */
  inline uint32_t git_crc32_(const uint8_t * bytes, size_t size) noexcept {
    uint32_t crc = ~0U;
    for (size_t i = 0; i < size; ++i) {
      crc ^= bytes[i];
      for (int bit = 0; bit < 8; ++bit) {
        crc = (crc >> 1) ^ ((crc & 1) != 0 ? 0xEDB88320U : 0U);
      }
    }
    return ~crc;
  }

  /** One table's refs in the order of their names, deletions too, from where seek() puts it. */
  class GitReftable : NonCopyable {
   public:
    /** False when `path` holds no table of this repository's object ids this reader knows. */
    bool open(const std::string & path, size_t oidSize) {
      // A stamp first, as opening a FIFO waits.
      if (!git_stamp_(path, false).present || !this->view_.open(path)) {
        return false;
      }
      const uint64_t size = this->view_.size();
      const uint8_t * bytes = this->at_(0, 28);
      if (bytes == nullptr || std::memcmp(bytes, "REFT", 4) != 0 || bytes[4] < 1 || bytes[4] > 2) {
        return false;
      }
      const bool first = bytes[4] == 1;
      if (first ? oidSize != 20 : std::memcmp(bytes + 24, oidSize == 20 ? "sha1" : "s256", 4) != 0) {
        return false;
      }
      this->oidSize_ = oidSize;
      this->headerSize_ = first ? 24 : 28;
      this->blockSize_ = be24_(bytes + 5);
      std::array<uint8_t, 28> header{};
      std::memcpy(header.data(), bytes, this->headerSize_);
      const size_t footerSize = this->headerSize_ + 44;
      bytes = size < this->headerSize_ + footerSize ? nullptr : this->at_(size - footerSize, footerSize);
      if (
        bytes == nullptr || std::memcmp(bytes, header.data(), this->headerSize_) != 0 ||
        git_crc32_(bytes, footerSize - 4) != git_be32_(bytes + footerSize - 4)
      ) {
        return false;
      }
      this->index_ = git_be64_(bytes + this->headerSize_);
      this->end_ = size - footerSize;
      return true;
    }

    /** Whether all read so far was a table's. */
    bool valid() const noexcept { return this->valid_; }

    /** To the first ref whose name is not below `name`: false past the last one. */
    bool seek(std::string_view name) {
      uint64_t position = 0;
      if (this->index_ != 0) {
        position = this->index_;
        while (!this->load_(position, 'r')) {
          if (!this->valid_ || !this->load_(position, 'i')) {
            return this->valid_ = false;
          }
          // Each record names the last ref of the block it leads to; the highest level may take several blocks.
          while (!this->seekInBlock_(name)) {
            if (!this->valid_ || !this->load_(this->next_, 'i')) {
              return false;
            }
          }
          // Written before what indexes it: no chain of blocks leads back to one.
          if (this->child_ >= position) {
            return this->valid_ = false;
          }
          position = this->child_;
        }
      }
      for (; this->load_(position, 'r'); position = this->next_) {
        if (this->seekInBlock_(name)) {
          return true;
        }
      }
      return false;
    }

    bool next() {
      if (this->record_()) {
        return true;
      }
      if (!this->valid_ || !this->load_(this->next_, 'r')) {
        return false;
      }
      this->key_.clear();
      return this->record_();
    }

    const std::string & name() const noexcept { return this->key_; }

    /** The ref's value, ABSENT for a deletion: asked before the next seek() or next(). */
    void value(GitRefValue & out) const {
      out.text.clear();
      switch (this->type_) {
        case 0: out.kind = GitRefValue::Kind::ABSENT; break;
        case 3:
          out.kind = GitRefValue::Kind::SYMBOLIC;
          out.text.assign(reinterpret_cast<const char *>(this->value_), this->valueSize_);
          break;
        default:
          out.kind = GitRefValue::Kind::OID;
          for (size_t i = 0; i < this->oidSize_; ++i) {
            out.text += "0123456789abcdef"[this->value_[i] >> 4U];
            out.text += "0123456789abcdef"[this->value_[i] & 15U];
          }
      }
    }

   private:
    static uint32_t be24_(const uint8_t * bytes) noexcept {
      return (static_cast<uint32_t>(bytes[0]) << 16U) | (static_cast<uint32_t>(bytes[1]) << 8U) | bytes[2];
    }

    const uint8_t * at_(uint64_t offset, uint64_t length) {
      return reinterpret_cast<const uint8_t *>(this->view_.at(offset, length));
    }

    /** The block at `position` made the one read; false when there is none of that `type` there. */
    bool load_(uint64_t position, uint8_t type) {
      const size_t head = position == 0 ? this->headerSize_ : 0;  // the first block starts with the file's header
      if (position >= this->end_ || head + 4 > this->end_ - position) {
        return false;
      }
      const uint64_t left = this->end_ - position;
      const uint8_t * block = this->at_(position, head + 4);
      if (block == nullptr) {
        return this->valid_ = false;
      }
      if (block[head] != type) {
        return false;
      }
      const uint32_t size = be24_(block + head + 1);
      // With the byte after it: a zero there pads the block to the table's block size.
      block = size > left ? nullptr : this->at_(position, size < left ? size + 1 : size);
      const size_t restarts = block == nullptr || size < head + 6 ? 0 : (block[size - 2] << 8U) | block[size - 1];
      if (restarts == 0 || (restarts * 3) + head + 6 > size) {
        return this->valid_ = false;
      }
      this->block_ = block;
      this->indexes_ = type == 'i';
      this->first_ = this->recordAt_ = head + 4;
      this->restarts_ = restarts;
      this->recordsEnd_ = size - 2 - (restarts * 3);
      this->next_ = position + (size < this->blockSize_ && size < left && block[size] == 0 ? this->blockSize_ : size);
      return true;
    }

    static bool varint_(const uint8_t *& at, const uint8_t * end, uint64_t & value) noexcept {
      value = 0;
      for (int length = 0; at < end && length < 9; ++length) {
        const uint8_t byte = *at++;
        value = (value << 7U) | (byte & 0x7FU);
        if ((byte & 0x80U) == 0) {
          return true;
        }
        ++value;
      }
      return false;
    }

    /** The next record of the block: false after its last. */
    bool record_() {
      const uint8_t * at = this->block_ + this->recordAt_;
      const uint8_t * const end = this->block_ + this->recordsEnd_;
      if (at >= end) {
        return false;
      }
      uint64_t kept = 0;
      uint64_t added = 0;
      uint64_t number = 0;
      if (!varint_(at, end, kept) || !varint_(at, end, added) || kept > this->key_.size()) {
        return this->valid_ = false;
      }
      this->type_ = added & 7U;
      added >>= 3U;
      if (added > static_cast<uint64_t>(end - at)) {
        return this->valid_ = false;
      }
      this->key_.resize(kept);
      this->key_.append(reinterpret_cast<const char *>(at), added);
      at += added;
      if (!varint_(at, end, number)) {  // of an index, the block's position; of a ref, its update
        return this->valid_ = false;
      }
      if (this->indexes_) {
        this->child_ = number;
      } else {
        uint64_t size = this->type_ * this->oidSize_;
        if (
          this->type_ > 3 || (this->type_ == 3 && !varint_(at, end, size)) || size > static_cast<uint64_t>(end - at)
        ) {
          return this->valid_ = false;
        }
        this->value_ = at;
        this->valueSize_ = size;
        at += size;
      }
      this->recordAt_ = static_cast<size_t>(at - this->block_);
      return true;
    }

    /** To the block's first record whose key is not below `name`: false past its last. */
    bool seekInBlock_(std::string_view name) {
      size_t low = 0;  // restarts whose key is below the name
      size_t high = this->restarts_;
      while (low < high) {
        const size_t middle = (low + high) / 2;
        if (!this->restart_(middle) || !this->record_()) {
          return this->valid_ = false;
        }
        if (this->key_ < name) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      this->recordAt_ = this->first_;
      this->key_.clear();
      if (low > 0) {
        this->restart_(low - 1);
      }
      while (this->record_()) {
        if (this->key_ >= name) {
          return true;
        }
      }
      return false;
    }

    /** To a record that shares nothing with the one before it. */
    bool restart_(size_t index) {
      this->recordAt_ = be24_(this->block_ + this->recordsEnd_ + (index * 3));
      this->key_.clear();
      return this->recordAt_ >= this->first_ && this->recordAt_ < this->recordsEnd_;
    }

    GitFileView view_;
    std::string key_;
    const uint8_t * block_ = nullptr;
    const uint8_t * value_ = nullptr;
    uint64_t valueSize_ = 0;
    uint64_t index_ = 0;
    uint64_t end_ = 0;  // where the footer starts
    uint64_t next_ = 0;
    uint64_t child_ = 0;
    size_t oidSize_ = 0;
    size_t headerSize_ = 0;
    size_t first_ = 0;
    size_t recordAt_ = 0;
    size_t recordsEnd_ = 0;
    size_t restarts_ = 0;
    uint32_t blockSize_ = 0;
    uint8_t type_ = 0;
    bool indexes_ = false;
    bool valid_ = true;
  };

  /** The refs of one reftable directory as they were at open(): each table stays open, so a compaction changes none. */
  class GitRefStack : NonCopyable {
   public:
    /** False when `directory` cannot be read as a stack; with no list, it holds no ref. */
    bool open(const std::string & directory, size_t oidSize) {
      std::string list;
      for (std::string before;; before.swap(list)) {
        if (!git_read_file_(directory + "/tables.list", list, false, &this->stamp_)) {
          return !this->stamp_.present;
        }
        if (this->openTables_(directory, list, oidSize)) {
          return true;
        }
        // git compacting them names the new table, then removes the old: a table gone is one a later list leaves out.
        if (list == before) {
          return false;
        }
      }
    }

    /** What `name` holds; false when a table cannot be read. */
    bool read(std::string_view name, GitRefValue & out) {
      for (const auto & table : this->tables_) {
        if (table->seek(name) && table->name() == name) {
          table->value(out);
          return true;
        }
        if (!table->valid()) {
          return false;
        }
      }
      return true;
    }

    /** Each ref whose name starts with `prefix` as `each(name, value)`, in their order; false as read(). */
    template <typename Each>
    bool each(std::string_view prefix, const Each & each) {
      std::vector<GitReftable *> live;
      for (const auto & table : this->tables_) {
        if (table->seek(prefix)) {
          live.push_back(table.get());
        } else if (!table->valid()) {
          return false;
        }
      }
      std::string name;
      GitRefValue value;
      while (!live.empty()) {
        const GitReftable * newest = live.front();
        for (const GitReftable * const table : live) {
          if (table->name() < newest->name()) {
            newest = table;
          }
        }
        if (!newest->name().starts_with(prefix)) {
          break;
        }
        name = newest->name();
        newest->value(value);
        if (value.kind != GitRefValue::Kind::ABSENT) {
          each(std::string_view(name), value);
        }
        for (size_t i = 0; i < live.size();) {
          if (live[i]->name() != name || live[i]->next()) {
            ++i;
          } else if (live[i]->valid()) {
            live.erase(live.begin() + static_cast<std::ptrdiff_t>(i));
          } else {
            return false;
          }
        }
      }
      return true;
    }

   private:
    bool openTables_(const std::string & directory, std::string_view list, size_t oidSize) {
      this->tables_.clear();
      if (!list.empty() && !list.ends_with('\n')) {
        return false;
      }
      for (size_t start = 0; start < list.size();) {
        const size_t end = std::min(list.find('\n', start), list.size());
        if (end > start) {
          auto table = std::make_unique<GitReftable>();
          if (!table->open(directory + "/" + std::string(list.substr(start, end - start)), oidSize)) {
            return false;
          }
          this->tables_.insert(this->tables_.begin(), std::move(table));
        }
        start = end + 1;
      }
      return true;
    }

    std::vector<std::unique_ptr<GitReftable>> tables_;  // the newest first
    GitFileStamp stamp_;  // of the list that names them
  };

}  // namespace fast_fs_hash

#endif
