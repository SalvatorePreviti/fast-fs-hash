#ifndef _FAST_FS_HASH_WATCH_GIT_STATE_H
#define _FAST_FS_HASH_WATCH_GIT_STATE_H

#include "../io/FfshFile.h"
#include "WatchGitIgnore.h"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>

namespace fast_fs_hash {

  /** What a ref file or HEAD holds, its line end dropped. */
  inline std::string_view git_trim_line_(std::string_view text) noexcept {
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) {
      text.remove_suffix(1);
    }
    return text;
  }

  /** The oid `packed-refs` gives `ref`, empty when it lists none: lines `<oid> <ref>`, a peeled `^<oid>` line and
   *  the `#` header skipped. */
  inline std::string git_packed_oid_(const std::string & packed, std::string_view ref) {
    size_t start = 0;
    while (start < packed.size()) {
      size_t end = packed.find('\n', start);
      if (end == std::string::npos) {
        end = packed.size();
      }
      const std::string_view line = git_trim_line_(std::string_view(packed).substr(start, end - start));
      const size_t space = line.find(' ');
      if (space != std::string_view::npos && line.substr(space + 1) == ref) {
        return std::string(line.substr(0, space));
      }
      start = end + 1;
    }
    return {};
  }

  /** Reads a file through one fixed buffer: `need(n)` makes the next `n` bytes contiguous at `at()`. */
  class GitIndexReader : NonCopyable {
   public:
    static constexpr size_t CAPACITY = 64 * 1024;

    explicit GitIndexReader(const std::string & path) :
      file_(path.c_str()), buf_(new uint8_t[CAPACITY]), size_(this->file_ ? this->file_.fsize() : -1) {}

    /** The file's size, -1 when it cannot be opened. */
    int64_t size() const noexcept { return this->size_; }

    /** The bytes consumed so far. */
    uint64_t offset() const noexcept { return this->offset_; }

    bool need(size_t n) {
      if (this->len_ - this->pos_ >= n) [[likely]] {
        return true;
      }
      if (n > CAPACITY) [[unlikely]] {
        return false;
      }
      std::memmove(this->buf_.get(), this->buf_.get() + this->pos_, this->len_ - this->pos_);
      this->len_ -= this->pos_;
      this->pos_ = 0;
      while (this->len_ < n) {
        const int64_t got = this->file_.read_at_most(this->buf_.get() + this->len_, CAPACITY - this->len_);
        if (got <= 0) [[unlikely]] {
          return false;
        }
        this->len_ += static_cast<size_t>(got);
      }
      return true;
    }

    const uint8_t * at() const noexcept { return this->buf_.get() + this->pos_; }

    /** The bytes buffered from `at()` on. */
    size_t available() const noexcept { return this->len_ - this->pos_; }

    void advance(size_t n) noexcept {
      this->pos_ += n;
      this->offset_ += n;
    }

   private:
    FfshFile file_;
    std::unique_ptr<uint8_t[]> buf_;
    int64_t size_;
    size_t len_ = 0;
    size_t pos_ = 0;
    uint64_t offset_ = 0;
  };

  inline uint32_t git_be32_(const uint8_t * bytes) noexcept {
    return (static_cast<uint32_t>(bytes[0]) << 24) | (static_cast<uint32_t>(bytes[1]) << 16) |
      (static_cast<uint32_t>(bytes[2]) << 8) | bytes[3];
  }

  /** git's index (gitformat-index(5), versions 2 to 4) hashed as `git ls-files -s` lists it, each entry's mode,
   *  object name, stage and path, stat data left out, with a split index's link to its shared index: equal across a
   *  refresh that rewrote only stat data. False when it cannot be read as one. */
  inline bool git_index_digest_(const std::string & path, size_t oidSize, XXH128_hash_t & out) {
    GitIndexReader reader(path);
    if (reader.size() < 12 || !reader.need(12) || std::memcmp(reader.at(), "DIRC", 4) != 0) [[unlikely]] {
      return false;
    }
    const uint32_t version = git_be32_(reader.at() + 4);
    const uint32_t count = git_be32_(reader.at() + 8);
    if (version < 2 || version > 4) [[unlikely]] {
      return false;
    }
    reader.advance(12);
    XXH3_state_t state;
    XXH3_128bits_reset(&state);
    const size_t fixed = 40 + oidSize + 2;  // stat data, the object name, the flags
    std::string name;  // version 4: the previous entry's path, which the next one's prefix strips
    for (uint32_t i = 0; i < count; ++i) {
      if (!reader.need(fixed + 2)) [[unlikely]] {
        return false;
      }
      const uint8_t * entry = reader.at();
      const uint32_t flags = (static_cast<uint32_t>(entry[fixed - 2]) << 8) | entry[fixed - 1];
      const auto stage = static_cast<uint8_t>((flags >> 12) & 3);
      XXH3_128bits_update(&state, entry + 24, 4);  // the mode
      XXH3_128bits_update(&state, entry + 40, oidSize);
      XXH3_128bits_update(&state, &stage, 1);
      const size_t head = fixed + ((version >= 3 && (flags & 0x4000) != 0) ? 2 : 0);
      reader.advance(head);
      if (version == 4) {
        uint64_t strip = 0;  // gitformat-index's offset varint
        for (bool first = true;; first = false) {
          if (!reader.need(1)) [[unlikely]] {
            return false;
          }
          const uint8_t byte = *reader.at();
          reader.advance(1);
          strip = first ? (byte & 127U) : ((strip + 1) << 7) | (byte & 127U);
          if ((byte & 128U) == 0) {
            break;
          }
        }
        if (strip > name.size()) [[unlikely]] {
          return false;
        }
        name.resize(name.size() - static_cast<size_t>(strip));
      } else {
        name.clear();
      }
      const size_t suffixStart = name.size();
      for (;;) {
        if (!reader.need(1)) [[unlikely]] {
          return false;
        }
        const auto * nul = static_cast<const uint8_t *>(std::memchr(reader.at(), 0, reader.available()));
        const size_t take = nul != nullptr ? static_cast<size_t>(nul - reader.at()) : reader.available();
        name.append(reinterpret_cast<const char *>(reader.at()), take);
        reader.advance(take);
        if (nul != nullptr) {
          reader.advance(1);
          break;
        }
      }
      XXH3_128bits_update(&state, name.data(), name.size() + 1);  // its NUL ends it
      if (version != 4) {
        // NUL padding to a multiple of 8 bytes, the terminating NUL counted in it.
        const size_t length = head + (name.size() - suffixStart) + 1;
        const size_t pad = ((length + 7) & ~static_cast<size_t>(7)) - length;
        if (!reader.need(pad)) [[unlikely]] {
          return false;
        }
        reader.advance(pad);
      }
    }
    const auto end = static_cast<uint64_t>(reader.size()) - oidSize;  // the trailing checksum
    while (reader.offset() + 8 <= end) {
      if (!reader.need(8)) [[unlikely]] {
        return false;
      }
      const bool link = std::memcmp(reader.at(), "link", 4) == 0;
      uint64_t left = git_be32_(reader.at() + 4);
      reader.advance(8);
      while (left != 0) {
        if (!reader.need(1)) [[unlikely]] {
          return false;
        }
        const size_t take = static_cast<size_t>(std::min<uint64_t>(left, reader.available()));
        if (link) [[unlikely]] {
          XXH3_128bits_update(&state, reader.at(), take);
        }
        reader.advance(take);
        left -= take;
      }
    }
    out = XXH3_128bits_digest(&state);
    return true;
  }

  /** A work tree's git state as `gitState` reports its moves: HEAD's text, the oid the ref it names holds (loose, else
   *  packed; a reftable repository's table lists), and the index, each re-read once its stamp moved and moved only when
   *  what it holds changed. The start task takes the first state of the trees the start finds, the loop thread the
   * rest. */
  struct GitWorkTreeState {
    std::string top;
    std::string gitDir;  // HEAD and the index (a linked worktree's own)
    std::string commonDir;  // the refs and packed-refs
    std::string head;  // HEAD's text
    std::string oid;  // the oid HEAD's loose or packed ref holds, or a reftable repository's table lists' text; empty
                      // detached (HEAD holds the oid) or unborn
    GitFileStamp headStamp;
    GitFileStamp refStamp;  // the loose ref's, else the reftable list's
    GitFileStamp packedStamp;  // packed-refs', read only while the loose ref is absent
    GitFileStamp tableStamp;  // a reftable repository's linked worktree: its own table list, HEAD's ref there
    GitFileStamp indexStamp;
    XXH128_hash_t index{};  // git_index_digest_'s, else the stamp's fields: an unreadable index moves when rewritten
    size_t oidSize = 0;  // SHA-1's 20, SHA-256's 32 under extensions.objectFormat; 0 until the first refresh
    std::string indexLock;  // waitForGit's: git holds the index while it exists

    explicit GitWorkTreeState(std::string workTreeTop) : top(std::move(workTreeTop)) {
      GitStampedFiles read;
      git_top_dirs_(this->top, read, this->gitDir, this->commonDir);
      this->indexLock = this->gitDir + "/index.lock";
    }

    /** Read what moved since the last call (the first call takes the state); whether the state differs. */
    bool refresh() {
      if (this->oidSize == 0) [[unlikely]] {
        this->oidSize = 20;
        std::string config;
        if (git_read_file_(this->commonDir + "/config", config, false)) {
          for (char & letter : config) {
            letter = static_cast<char>(std::tolower(static_cast<unsigned char>(letter)));
          }
          const size_t key = config.find("objectformat");
          const size_t value = key == std::string::npos ? key : config.find_first_not_of(" \t=", key + 12);
          if (value != std::string::npos && config.compare(value, 6, "sha256") == 0) {
            this->oidSize = 32;
          }
        }
      }
      bool moved = false;
      const GitFileStamp headStamp = git_stamp_(this->gitDir + "/HEAD", false);
      const bool headRead = headStamp != this->headStamp;
      if (headRead) {
        this->headStamp = headStamp;
        std::string text;
        git_read_file_(this->gitDir + "/HEAD", text, false);
        if (text != this->head) {
          this->head = std::move(text);
          moved = true;
        }
      }
      const std::string_view head = git_trim_line_(this->head);
      std::string ref;
      if (head.starts_with("ref: ")) {
        ref = head.substr(5);
      }
      GitFileStamp refStamp;
      GitFileStamp packedStamp;
      GitFileStamp tableStamp;
      std::string refPath;
      if (ref == "refs/heads/.invalid") [[unlikely]] {
        refPath = this->commonDir + "/reftable/tables.list";  // reftable: HEAD's ref lives in the tables
        refStamp = git_stamp_(refPath, false);
        if (this->gitDir != this->commonDir) {
          tableStamp = git_stamp_(this->gitDir + "/reftable/tables.list", false);
        }
      } else if (!ref.empty()) {
        refPath = this->commonDir + "/" + ref;
        refStamp = git_stamp_(refPath, false);
        if (!refStamp.present) {
          packedStamp = git_stamp_(this->commonDir + "/packed-refs", false);
        }
      }
      if (
        headRead || refStamp != this->refStamp || packedStamp != this->packedStamp || tableStamp != this->tableStamp
      ) {
        this->refStamp = refStamp;
        this->packedStamp = packedStamp;
        this->tableStamp = tableStamp;
        std::string oid;
        std::string text;
        if (refStamp.present) {
          if (git_read_file_(refPath, text, false)) {
            oid = git_trim_line_(text);
          }
        } else if (packedStamp.present && git_read_file_(this->commonDir + "/packed-refs", text, false)) {
          oid = git_packed_oid_(text, ref);
        }
        if (tableStamp.present && git_read_file_(this->gitDir + "/reftable/tables.list", text, false)) {
          oid += '\n';
          oid += git_trim_line_(text);
        }
        if (oid != this->oid) {
          this->oid = std::move(oid);
          moved = true;
        }
      }
      const GitFileStamp indexStamp = git_stamp_(this->gitDir + "/index", false);
      if (indexStamp != this->indexStamp) [[unlikely]] {
        this->indexStamp = indexStamp;
        XXH128_hash_t index{};
        if (indexStamp.present && !git_index_digest_(this->gitDir + "/index", this->oidSize, index)) [[unlikely]] {
          index = {.low64 = indexStamp.mtime ^ indexStamp.ino, .high64 = indexStamp.size + 1};
        }
        if (!XXH128_isEqual(index, this->index)) {
          this->index = index;
          moved = true;
        }
      }
      return moved;
    }
  };

}  // namespace fast_fs_hash

#endif
