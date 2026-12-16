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

  /** Reads a file through one fixed buffer, or bytes in memory: `need(n)` makes the next `n` contiguous at `at()`. */
  class GitIndexReader : NonCopyable {
   public:
    static constexpr size_t CAPACITY = 64 * 1024;

    explicit GitIndexReader(const std::string & path) :
      file_(path.c_str()),
      buf_(new uint8_t[CAPACITY]),
      from_(this->buf_.get()),
      size_(this->file_ ? this->file_.fsize() : -1) {}

    GitIndexReader(const uint8_t * bytes, size_t size) : from_(bytes), size_(static_cast<int64_t>(size)), len_(size) {}

    /** The file's size, -1 when it cannot be opened. */
    int64_t size() const noexcept { return this->size_; }

    /** The bytes consumed so far. */
    uint64_t offset() const noexcept { return this->offset_; }

    bool need(size_t n) {
      if (this->len_ - this->pos_ >= n) [[likely]] {
        return true;
      }
      if (n > CAPACITY || !this->buf_) [[unlikely]] {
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

    const uint8_t * at() const noexcept { return this->from_ + this->pos_; }

    /** The bytes buffered from `at()` on. */
    size_t available() const noexcept { return this->len_ - this->pos_; }

    void advance(size_t n) noexcept {
      this->pos_ += n;
      this->offset_ += n;
    }

   private:
    FfshFile file_;
    std::unique_ptr<uint8_t[]> buf_;
    const uint8_t * from_;
    int64_t size_;
    size_t len_ = 0;
    size_t pos_ = 0;
    uint64_t offset_ = 0;
  };

  inline uint32_t git_be32_(const uint8_t * bytes) noexcept {
    return (static_cast<uint32_t>(bytes[0]) << 24) | (static_cast<uint32_t>(bytes[1]) << 16) |
      (static_cast<uint32_t>(bytes[2]) << 8) | bytes[3];
  }

  /** One index entry's fields but its path (gitformat-index(5)). */
  struct GitIndexEntry {
    /** ctime and mtime (seconds, nanoseconds), dev, ino, mode, uid, gid, size: each big-endian, 32 bits. */
    uint8_t stat[40]{};
    uint8_t oid[32]{};
    uint16_t flags = 0;  // assume-valid 0x8000, extended 0x4000, the stage, the name length
    uint16_t extended = 0;  // version 3+: skip-worktree 0x4000, intent-to-add 0x2000
    uint8_t stage = 0;

    uint32_t field(size_t index) const noexcept { return git_be32_(this->stat + (index * 4)); }
    uint32_t mode() const noexcept { return this->field(6); }
  };

  // GitIndexEntry::mode() >> 12.
  inline constexpr uint32_t GIT_MODE_TYPE_FILE = 0x8;
  inline constexpr uint32_t GIT_MODE_TYPE_LINK = 0xA;
  inline constexpr uint32_t GIT_MODE_TYPE_GITLINK = 0xE;
  inline constexpr uint32_t GIT_MODE_TYPE_FOLDER = 0x4;  // a sparse index's folder entry

  /** git's index entries (gitformat-index(5), versions 2 to 4) in its order, read through one fixed buffer. */
  class GitIndexEntries : NonCopyable {
   public:
    GitIndexEntries(const std::string & path, size_t oidSize) : reader_(path), oidSize_(oidSize) {
      if (this->reader_.size() < 12 || !this->reader_.need(12) || std::memcmp(this->reader_.at(), "DIRC", 4) != 0)
        [[unlikely]] {
        return;
      }
      this->version_ = git_be32_(this->reader_.at() + 4);
      this->left_ = git_be32_(this->reader_.at() + 8);
      if (this->version_ < 2 || this->version_ > 4) [[unlikely]] {
        return;
      }
      this->reader_.advance(12);
      this->valid_ = true;
    }

    /** Whether every entry so far read as one: false for a file that is no index, or once one is malformed. */
    bool valid() const noexcept { return this->valid_; }

    /** The next entry into mode(), oid(), stage() and name(): false after the last or a malformed one. */
    bool next() {
      if (!this->valid_ || this->left_ == 0) {
        return false;
      }
      --this->left_;
      GitIndexReader & reader = this->reader_;
      const size_t fixed = 40 + this->oidSize_ + 2;  // stat data, the object name, the flags
      if (!reader.need(fixed + 2)) [[unlikely]] {
        return this->valid_ = false;
      }
      const uint8_t * bytes = reader.at();
      GitIndexEntry & entry = this->entry_;
      const auto flags = static_cast<uint16_t>((static_cast<uint32_t>(bytes[fixed - 2]) << 8) | bytes[fixed - 1]);
      const bool extended = this->version_ >= 3 && (flags & 0x4000) != 0;
      entry.flags = flags;
      entry.stage = static_cast<uint8_t>((flags >> 12) & 3);
      std::memcpy(entry.stat, bytes, 40);
      std::memcpy(entry.oid, bytes + 40, this->oidSize_);
      entry.extended =
        extended ? static_cast<uint16_t>((static_cast<uint32_t>(bytes[fixed]) << 8) | bytes[fixed + 1]) : 0;
      const size_t head = fixed + (extended ? 2 : 0);
      reader.advance(head);
      std::string & name = this->name_;
      if (this->version_ == 4) {
        uint64_t strip = 0;  // gitformat-index's offset varint: the previous path's bytes this one drops
        for (bool first = true;; first = false) {
          if (!reader.need(1)) [[unlikely]] {
            return this->valid_ = false;
          }
          const uint8_t byte = *reader.at();
          reader.advance(1);
          strip = first ? (byte & 127U) : ((strip + 1) << 7) | (byte & 127U);
          if ((byte & 128U) == 0) {
            break;
          }
        }
        if (strip > name.size()) [[unlikely]] {
          return this->valid_ = false;
        }
        name.resize(name.size() - static_cast<size_t>(strip));
      } else {
        name.clear();
      }
      const size_t suffixStart = name.size();
      for (;;) {
        if (!reader.need(1)) [[unlikely]] {
          return this->valid_ = false;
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
      if (this->version_ != 4) {
        // NUL padding to a multiple of 8 bytes, the terminating NUL counted in it.
        const size_t length = head + (name.size() - suffixStart) + 1;
        const size_t pad = ((length + 7) & ~static_cast<size_t>(7)) - length;
        if (!reader.need(pad)) [[unlikely]] {
          return this->valid_ = false;
        }
        reader.advance(pad);
      }
      return true;
    }

    const uint8_t * mode() const noexcept { return this->entry_.stat + 24; }
    const uint8_t * oid() const noexcept { return this->entry_.oid; }
    uint8_t stage() const noexcept { return this->entry_.stage; }
    /** The entry's fields but its path. */
    const GitIndexEntry & entry() const noexcept { return this->entry_; }
    /** The entry's path from its work tree's top, `/`-separated. */
    const std::string & name() const noexcept { return this->name_; }

    /** Past the last entry: the extensions, then the trailing checksum. */
    GitIndexReader & reader() noexcept { return this->reader_; }

   private:
    GitIndexReader reader_;
    size_t oidSize_;
    uint32_t version_ = 0;
    uint32_t left_ = 0;
    bool valid_ = false;
    GitIndexEntry entry_;
    std::string name_;  // version 4: the previous entry's path, which the next one's prefix strips
  };

  /** git's index hashed as `git ls-files -s` lists it, each entry's mode, object name, stage and path, stat data left
   *  out, with a split index's link to its shared index: equal across a refresh that rewrote only stat data. False
   *  when it cannot be read as one. */
  inline bool git_index_digest_(const std::string & path, size_t oidSize, XXH128_hash_t & out) {
    GitIndexEntries entries(path, oidSize);
    XXH3_state_t state;
    XXH3_128bits_reset(&state);
    while (entries.next()) {
      const uint8_t stage = entries.stage();
      XXH3_128bits_update(&state, entries.mode(), 4);
      XXH3_128bits_update(&state, entries.oid(), oidSize);
      XXH3_128bits_update(&state, &stage, 1);
      XXH3_128bits_update(&state, entries.name().data(), entries.name().size() + 1);  // its NUL ends it
    }
    if (!entries.valid()) [[unlikely]] {
      return false;
    }
    GitIndexReader & reader = entries.reader();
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

  /** A split index's `link` extension (gitformat-index(5)): its shared index's name and the bitmaps of the shared
   *  entries it deletes and replaces, each a bit per shared entry in its order. */
  struct GitIndexLink {
    std::string shared;  // the shared index's object name, as hex: sharedindex.<it> beside the index
    std::vector<uint64_t> deleted;
    std::vector<uint64_t> replaced;

    static bool has(const std::vector<uint64_t> & bits, size_t entry) noexcept {
      return entry / 64 < bits.size() && ((bits[entry / 64] >> (entry % 64)) & 1U) != 0;
    }
  };

  inline uint64_t git_be64_(const uint8_t * bytes) noexcept {
    return (static_cast<uint64_t>(git_be32_(bytes)) << 32) | git_be32_(bytes + 4);
  }

  /** One EWAH bitmap as git serializes it (ewah/ewah_io.c): its bits, its words, each run-length word followed by
   *  its literal words, then the last run-length word's position. False when malformed. */
  inline bool git_read_ewah_(GitIndexReader & reader, uint64_t & left, std::vector<uint64_t> & bits) {
    if (left < 8 || !reader.need(8)) [[unlikely]] {
      return false;
    }
    const uint64_t cap = (static_cast<uint64_t>(git_be32_(reader.at())) + 63) / 64;  // the words its bits take
    const uint32_t words = git_be32_(reader.at() + 4);
    reader.advance(8);
    left -= 8;
    if (left < (static_cast<uint64_t>(words) * 8) + 4) [[unlikely]] {
      return false;
    }
    bits.clear();
    for (uint32_t word = 0; word < words;) {
      if (!reader.need(8)) [[unlikely]] {
        return false;
      }
      const uint64_t marker = git_be64_(reader.at());
      reader.advance(8);
      ++word;
      const uint64_t run = (marker >> 1) & 0xFFFFFFFFU;
      const uint64_t literals = marker >> 33;
      if (literals > words - word || run + literals > cap - bits.size()) [[unlikely]] {
        return false;  // past its own words or its bits: a corrupt bitmap must not size an allocation
      }
      bits.insert(bits.end(), run, (marker & 1U) != 0 ? ~uint64_t{0} : 0);
      for (uint64_t k = 0; k < literals; ++k, ++word) {
        if (!reader.need(8)) [[unlikely]] {
          return false;
        }
        bits.push_back(git_be64_(reader.at()));
        reader.advance(8);
      }
    }
    if (!reader.need(4)) [[unlikely]] {
      return false;
    }
    reader.advance(4);
    left -= (static_cast<uint64_t>(words) * 8) + 4;
    return true;
  }

  /** The `link` extension whose `left` bytes `reader` is at into `link`, `left` then those not read; false when
   *  malformed. */
  inline bool git_read_link_(GitIndexReader & reader, uint64_t & left, size_t oidSize, GitIndexLink & link) {
    if (left < oidSize || !reader.need(oidSize)) [[unlikely]] {
      return false;
    }
    unsigned named = 0;
    for (size_t i = 0; i < oidSize; ++i) {
      const unsigned byte = reader.at()[i];
      named |= byte;
      for (const unsigned nibble : {byte >> 4U, byte & 15U}) {
        link.shared += static_cast<char>(nibble < 10 ? '0' + nibble : 'a' + (nibble - 10));
      }
    }
    if (named == 0) [[unlikely]] {
      link.shared.clear();  // all zeros: the index needs no shared index
    }
    reader.advance(oidSize);
    left -= oidSize;
    return left == 0 || (git_read_ewah_(reader, left, link.deleted) && git_read_ewah_(reader, left, link.replaced));
  }

  /** The extensions after the last entry of `entries` read for a `link` one into `link`: false when malformed;
   *  `link.shared` empty when the index is not split. */
  inline bool git_index_link_(GitIndexEntries & entries, size_t oidSize, GitIndexLink & link) {
    link.shared.clear();
    GitIndexReader & reader = entries.reader();
    const auto end = static_cast<uint64_t>(reader.size()) - oidSize;  // the trailing checksum
    while (reader.offset() + 8 <= end) {
      if (!reader.need(8)) [[unlikely]] {
        return false;
      }
      const bool isLink = std::memcmp(reader.at(), "link", 4) == 0;
      uint64_t left = git_be32_(reader.at() + 4);
      reader.advance(8);
      if (isLink && !git_read_link_(reader, left, oidSize, link)) [[unlikely]] {
        return false;
      }
      while (left != 0) {
        if (!reader.need(1)) [[unlikely]] {
          return false;
        }
        const size_t take = static_cast<size_t>(std::min<uint64_t>(left, reader.available()));
        reader.advance(take);
        left -= take;
      }
    }
    return true;
  }
  /** Each entry of the index at `gitDir` as `each(name, entry)`: a split index's named entries, then its shared
   *  index's not deleted, a replaced one with the split index's entry for it (in order: they have no name). False,
   *  after calling `each` for what read, when the index or its shared index cannot be read whole. */
  template <typename Each>
  bool git_index_each_(const std::string & gitDir, size_t oidSize, Each && each) {
    GitIndexEntries entries(gitDir + "/index", oidSize);
    std::vector<GitIndexEntry> replacing;  // a split index's entries replacing shared ones: no name of their own
    while (entries.next()) {
      if (entries.name().empty()) [[unlikely]] {
        replacing.push_back(entries.entry());
      } else {
        each(entries.name(), entries.entry());
      }
    }
    GitIndexLink link;
    if (!entries.valid() || !git_index_link_(entries, oidSize, link)) [[unlikely]] {
      return false;
    }
    if (link.shared.empty()) [[likely]] {
      return true;
    }
    GitIndexEntries shared(gitDir + "/sharedindex." + link.shared, oidSize);
    size_t replaced = 0;
    for (size_t index = 0; shared.next(); ++index) {
      if (GitIndexLink::has(link.deleted, index)) {
        continue;
      }
      const bool swapped = GitIndexLink::has(link.replaced, index) && replaced < replacing.size();
      each(shared.name(), swapped ? replacing[replaced++] : shared.entry());
    }
    return shared.valid();
  }

  inline constexpr uint8_t GIT_MOVED_HEAD = 1;  // HEAD, or the oid the ref it names holds
  inline constexpr uint8_t GIT_MOVED_INDEX = 2;  // the index's entries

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

    /** Read what moved since the last call (the first call takes the state); which parts differ (GIT_MOVED_*). */
    uint8_t refresh() { return this->refreshHead() | this->refreshIndex(); }

    /** refresh() for HEAD and the ref it names alone. */
    uint8_t refreshHead() {
      uint8_t moved = 0;
      const GitFileStamp headStamp = git_stamp_(this->gitDir + "/HEAD", false);
      const bool headRead = headStamp != this->headStamp;
      if (headRead) {
        this->headStamp = headStamp;
        std::string text;
        git_read_file_(this->gitDir + "/HEAD", text, false);
        if (text != this->head) {
          this->head = std::move(text);
          moved |= GIT_MOVED_HEAD;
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
          moved |= GIT_MOVED_HEAD;
        }
      }
      return moved;
    }

    /** refresh() for the index's entries alone. */
    uint8_t refreshIndex() {
      if (this->oidSize == 0) [[unlikely]] {
        // extensions.objectFormat, which git reads from the repository's own config alone
        GitConfig config;
        GitStampedFiles files;
        const std::string noHome;
        GitConfigScope scope{.home = noHome, .gitDir = this->gitDir, .commonDir = this->commonDir};
        git_config_read_(this->commonDir + "/config", config, files, scope, GitConfigRole::REPOSITORY);
        this->oidSize = config.sha256 ? 32 : 20;
      }
      uint8_t moved = 0;
      const GitFileStamp indexStamp = git_stamp_(this->gitDir + "/index", false);
      if (indexStamp != this->indexStamp) [[unlikely]] {
        this->indexStamp = indexStamp;
        XXH128_hash_t index{};
        if (indexStamp.present && !git_index_digest_(this->gitDir + "/index", this->oidSize, index)) [[unlikely]] {
          index = {.low64 = indexStamp.mtime ^ indexStamp.ino, .high64 = indexStamp.size + 1};
        }
        if (!XXH128_isEqual(index, this->index)) {
          this->index = index;
          moved |= GIT_MOVED_INDEX;
        }
      }
      return moved;
    }
  };

}  // namespace fast_fs_hash

#endif
