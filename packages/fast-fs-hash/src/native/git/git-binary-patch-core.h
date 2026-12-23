/**
 * git-binary-patch-core.h — a binary file's change as git diff --binary writes it and git apply reads it: two hunks, of
 * the new bytes and of the old ones, each whole (literal) or as a pack's delta from the other, deflated, in base 85.
 */

#ifndef _FAST_FS_HASH_GIT_BINARY_PATCH_CORE_H
#define _FAST_FS_HASH_GIT_BINARY_PATCH_CORE_H

#include "git/git-objects-core.h"
#include "libdeflate.h"

#include <algorithm>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  /** A pack's delta, written into `most` bytes at `out`. */
  class GitDeltaWriter {
   public:
    GitDeltaWriter(uint8_t * out, size_t most) noexcept : out_(out), most_(most) {}

    /** What makes `to` of `from`; its size, 0 where it does not fit. */
    size_t run(std::string_view from, std::string_view to) {
      if (from.empty() || uint64_t{from.size()} > UINT32_MAX) {  // an offset has 32 bits
        return 0;
      }
      this->number_(from.size());
      this->number_(to.size());
      // Where each block of `from` is, by its hash: the first of those of one. A large text has them further apart,
      // which keeps the table within 16 MiB
      const size_t step = std::max(BLOCK, (from.size() / BLOCKS_MAX) + 1);
      const size_t blocks = from.size() < BLOCK ? 0 : ((from.size() - BLOCK) / step) + 1;
      const int bits = std::bit_width(std::max(blocks, size_t{1}) - 1) + 1;  // two places a block at least
      std::vector<uint32_t> table(size_t{1} << bits);  // a block's number and 1
      for (size_t i = blocks; i-- > 0;) {
        table[hash_(from.data() + (i * step), bits)] = static_cast<uint32_t>(i + 1);
      }
      size_t written = 0;  // of `to`
      for (size_t at = 0; at + BLOCK <= to.size() && this->fits_(at - written);) {
        const uint32_t block = table[hash_(to.data() + at, bits)];
        size_t source = (size_t{block} - 1) * step;
        if (block == 0 || std::memcmp(from.data() + source, to.data() + at, BLOCK) != 0) {
          ++at;
          continue;
        }
        size_t begin = at;
        for (size_t end = source + BLOCK; true; ++end) {
          at = begin + (end - source);
          if (end == from.size() || at == to.size() || from[end] != to[at]) {
            break;
          }
        }
        while (begin != written && source != 0 && from[source - 1] == to[begin - 1]) {
          --begin;
          --source;
        }
        this->insert_(to.substr(written, begin - written));
        this->copy_(source, at - begin);
        written = at;
      }
      this->insert_(to.substr(written));
      return this->full_ ? 0 : this->size_;
    }

   private:
    static constexpr size_t BLOCK = 16;
    static constexpr size_t BLOCKS_MAX = size_t{1} << 21;

    static uint32_t hash_(const char * at, int bits) noexcept {
      uint64_t words[2];
      std::memcpy(words, at, sizeof(words));
      const uint64_t mixed = (words[0] ^ std::rotl(words[1] * 0x9e3779b97f4a7c15U, 29)) * 0xff51afd7ed558ccdU;
      return static_cast<uint32_t>(mixed >> (64 - bits));
    }

    /** Whether `count` more bytes have room; once some have not, nothing is written. */
    bool fits_(size_t count) noexcept {
      this->full_ = this->full_ || count > this->most_ - this->size_;
      return !this->full_;
    }

    void put_(size_t byte) noexcept { this->out_[this->size_++] = static_cast<uint8_t>(byte); }

    void number_(size_t value) noexcept {
      if (this->fits_(10)) {
        for (; value > 0x7f; value >>= 7) {
          this->put_((value & 0x7f) | 0x80);
        }
        this->put_(value);
      }
    }

    void insert_(std::string_view text) noexcept {
      while (!text.empty()) {
        const std::string_view some = text.substr(0, 0x7f);
        if (!this->fits_(some.size() + 1)) {
          return;
        }
        this->put_(some.size());
        std::memcpy(this->out_ + this->size_, some.data(), some.size());
        this->size_ += some.size();
        text.remove_prefix(some.size());
      }
    }

    /** Copies `count` bytes at `source`, 64 KiB at most each time, as git does: no size is written for that. */
    void copy_(size_t source, size_t count) noexcept {
      while (count != 0 && this->fits_(7)) {
        const size_t some = std::min(count, size_t{0x10000});
        const size_t head = this->size_;
        size_t told = 0x80;
        this->put_(0);
        for (int i = 0; i < 4; ++i) {
          if (const size_t byte = (source >> (8 * i)) & 0xff; byte != 0) {
            told |= size_t{1} << i;
            this->put_(byte);
          }
        }
        for (int i = 0; i < 2; ++i) {
          if (const size_t byte = (some >> (8 * i)) & 0xff; byte != 0) {
            told |= size_t{0x10} << i;
            this->put_(byte);
          }
        }
        this->out_[head] = static_cast<uint8_t>(told);
        source += some;
        count -= some;
      }
    }

    uint8_t * const out_;
    const size_t most_;
    size_t size_ = 0;
    bool full_ = false;
  };

  /** One of the two hunks. */
  struct GitBinaryHunk {
    std::string head;  // its first line
    std::shared_ptr<uint8_t> bytes;  // deflated
    size_t size = 0;

    /** The bytes write() writes. */
    uint64_t textSize() const noexcept {
      const size_t rest = this->size % LINE;
      const uint64_t lines = uint64_t{this->size / LINE} * (textOf_(LINE) + 2);
      return this->head.size() + lines + (rest != 0 ? textOf_(rest) + 2 : 0) + 1;
    }

    /** Writes it at `out`, an empty line after it, and gives its end. */
    char * write(char * out) const noexcept {
      static constexpr char DIGITS[] =
        "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
      std::memcpy(out, this->head.data(), this->head.size());
      out += this->head.size();
      for (size_t at = 0; at < this->size;) {
        const size_t count = std::min(LINE, this->size - at);
        *out++ = static_cast<char>(count <= 26 ? 'A' + count - 1 : 'a' + count - 27);
        const size_t end = at + count;
        for (; at < end; at += 4) {
          uint32_t word = 0;  // the bytes past the end are 0
          for (size_t i = 0; i < 4; ++i) {
            word = (word << 8) | (at + i < end ? this->bytes.get()[at + i] : 0U);
          }
          for (int i = 4; i >= 0; --i) {
            out[i] = DIGITS[word % 85];
            word /= 85;
          }
          out += 5;
        }
        at = end;
        *out++ = '\n';
      }
      *out++ = '\n';
      return out;
    }

   private:
    static constexpr size_t LINE = 52;  // bytes a line of text holds

    static constexpr size_t textOf_(size_t count) noexcept { return (count + 3) / 4 * 5; }
  };

  /** Makes the hunks of binary files, and keeps its deflater between them. */
  class GitBinaryHunks {
   public:
    /** The hunk that makes `to` of `from` into `out`: as git, the delta where it deflates to less than `to`. False
     *  where there is no memory. */
    bool make(std::string_view from, std::string_view to, GitBinaryHunk & out) {
      if (!this->deflater_) {
        this->deflater_.reset(::libdeflate_alloc_compressor(1));  // the level git takes by default
      }
      if (!this->deflater_ || !this->deflate_(to, out)) {
        return false;
      }
      out.head = "literal " + std::to_string(to.size()) + "\n";
      if (from.empty() || to.empty()) {
        return true;
      }
      const std::shared_ptr<uint8_t> delta = git_new_bytes_(out.size);
      if (!delta) {
        return false;
      }
      const size_t size = GitDeltaWriter(delta.get(), out.size).run(from, to);
      if (size == 0) {
        return true;
      }
      GitBinaryHunk other;
      if (!this->deflate_({reinterpret_cast<const char *>(delta.get()), size}, other)) {
        return false;
      }
      if (other.size < out.size) {
        out = std::move(other);
        out.head = "delta " + std::to_string(size) + "\n";
      }
      return true;
    }

   private:
    struct FreeDeflater_ {
      void operator()(libdeflate_compressor * one) const noexcept { ::libdeflate_free_compressor(one); }
    };

    bool deflate_(std::string_view text, GitBinaryHunk & out) const {
      const size_t room = ::libdeflate_zlib_compress_bound(this->deflater_.get(), text.size());
      out.bytes = git_new_bytes_(room);
      out.size = !out.bytes
        ? 0
        : ::libdeflate_zlib_compress(this->deflater_.get(), text.data(), text.size(), out.bytes.get(), room);
      return out.size != 0;
    }

    std::unique_ptr<libdeflate_compressor, FreeDeflater_> deflater_;  // from the first on
  };

}  // namespace fast_fs_hash

#endif
