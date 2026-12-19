/**
 * git-packed-refs-core.h — a repository's packed-refs, read only where a name leads: a binary search over the file's
 * own bytes, for the watcher (GitWorkTreeState) and GitRefStore alike.
 */

#ifndef _FAST_FS_HASH_GIT_PACKED_REFS_CORE_H
#define _FAST_FS_HASH_GIT_PACKED_REFS_CORE_H

#include "core/NonCopyable.h"
#include "git/git-files.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A file's bytes by offset: the window last asked is held, so a small file is read once. Read, not mapped: a file
   * cut short under a mapping ends the process. */
  class GitFileView : NonCopyable {
   public:
    /** False when `path` cannot be opened. */
    bool open(const std::string & path) {
      this->file_ = FfshFile(path.c_str());
      const int64_t size = this->file_ ? this->file_.fsize() : -1;
      this->size_ = size < 0 ? 0 : static_cast<uint64_t>(size);
      this->held_ = 0;
      return size >= 0;
    }

    uint64_t size() const noexcept { return this->size_; }

    /** At least how much each read takes from here on. */
    void ahead(size_t bytes) noexcept { this->ahead_ = bytes; }

    /** The `length` bytes at `offset`, null when the file does not give them; valid until the next call. */
    const char * at(uint64_t offset, uint64_t length) {
      if (offset >= this->start_ && offset + length <= this->start_ + this->held_) [[likely]] {
        return this->bytes_.get() + (offset - this->start_);
      }
      if (offset + length > this->size_) [[unlikely]] {
        return nullptr;
      }
      const auto want =
        static_cast<size_t>(std::min<uint64_t>(std::max<uint64_t>(length, this->ahead_), this->size_ - offset));
      if (want > this->capacity_) {
        this->bytes_.reset(new char[want]);
        this->capacity_ = want;
      }
      this->start_ = offset;
      this->held_ = 0;
      if (this->file_.pread_at_most(this->bytes_.get(), want, offset) != static_cast<int64_t>(want)) [[unlikely]] {
        return nullptr;
      }
      this->held_ = want;
      return this->bytes_.get();
    }

    /** Holds `text` in place of the file's bytes. */
    void hold(std::string_view text) {
      this->bytes_.reset(new char[text.size()]);
      std::memcpy(this->bytes_.get(), text.data(), text.size());
      this->start_ = 0;
      this->size_ = this->held_ = this->capacity_ = text.size();
    }

   private:
    FfshFile file_;
    std::unique_ptr<char[]> bytes_;
    size_t capacity_ = 0;
    size_t ahead_ = 16 * 1024;
    uint64_t size_ = 0;
    uint64_t start_ = 0;
    uint64_t held_ = 0;
  };

  /** A packed-refs file (git-pack-refs(1)): a header naming its traits, then a `<oid> <ref>` line per ref, a tag's
   *  followed by `^<peeled oid>`. */
  class GitPackedRefs : NonCopyable {
   public:
    explicit GitPackedRefs(std::string path) : path_(std::move(path)) {}

    /** The next questions are of the file as it is now: false when git cannot read it (with none, it holds no ref). */
    bool refresh() { return this->refresh(git_stamp_(this->path_, false)); }

    /** refresh() by the file's stamp, just taken. */
    bool refresh(const GitFileStamp & stamp) {
      if (stamp != this->stamp_) {
        this->stamp_ = stamp;
        this->loaded_ = this->load_();
      }
      return this->valid_ = this->loaded_;
    }

    /** Whether each line read since refresh() was one git reads. */
    bool valid() const noexcept { return this->valid_; }

    /** How many names are to be asked: for enough of them the file is read whole, at once. */
    void expect(size_t names) noexcept { this->names_ = names; }

    /** What stands before `name` on its line, its object id; empty: the file does not list it. */
    std::string_view find(std::string_view name) {
      const Line line = this->from_(name);
      return this->valid_ && line.name == name ? line.oid : std::string_view();
    }

    /** Whether it lists a ref whose name starts with `prefix`; true too where a line on the way is not valid. */
    bool mayHold(std::string_view prefix) {
      const Line line = this->from_(prefix);
      return !this->valid_ || line.name.starts_with(prefix);
    }

    /** Each ref whose name starts with `prefix` as `each(name, oid)`, in their order. */
    template <typename Each>
    void each(std::string_view prefix, const Each & each) {
      this->view_.ahead(LIST_AHEAD);
      for (uint64_t at = this->lowerBound_(prefix); at < this->end_;) {
        const Line line = this->line_(at);
        if (!this->valid_ || !(line.peeled || line.name.starts_with(prefix))) {
          return;
        }
        at += line.size;
        if (!line.peeled) {
          each(line.name, line.oid);
        }
      }
    }

   private:
    static constexpr size_t LIST_AHEAD = 256 * 1024;
    static constexpr uint64_t LOOKUP_BYTES = 128 * 1024;  // about what a search of a large file reads
    static constexpr uint64_t SCANNED = 1024;  // a range this short is read line by line

    struct Line {
      std::string_view oid;
      std::string_view name;
      uint64_t size = 0;  // its line end included
      bool peeled = false;
    };

    /** What is left of the line at `at`, its line end included; empty, and the file not valid, when it has none. */
    std::string_view rest_(uint64_t at) {
      for (uint64_t length = 256;; length *= 4) {
        length = std::min(length, this->end_ - at);
        const char * const text = this->view_.at(at, length);
        const void * const end = text == nullptr ? nullptr : std::memchr(text, '\n', length);
        if (end != nullptr) [[likely]] {
          return {text, static_cast<size_t>(static_cast<const char *>(end) - text) + 1};
        }
        if (text == nullptr || at + length == this->end_) {
          this->valid_ = false;
          return {};
        }
      }
    }

    Line line_(uint64_t at) {
      const std::string_view text = this->rest_(at);
      if (text.starts_with('^')) {
        return {.size = text.size(), .peeled = true};
      }
      const size_t space = text.find(' ');
      if (space == std::string_view::npos) [[unlikely]] {
        this->valid_ = false;
        return {};
      }
      return {
        .oid = text.substr(0, space), .name = text.substr(space + 1, text.size() - space - 2), .size = text.size()
      };
    }

    /** The first ref whose name is not below `name`. */
    Line from_(std::string_view name) {
      const uint64_t at = this->lowerBound_(name);
      return at < this->end_ ? this->line_(at) : Line();
    }

    /** Where the first ref whose name is not below `name` starts. */
    uint64_t lowerBound_(std::string_view name) {
      uint64_t low = this->start_;
      uint64_t high = this->end_;
      while (this->valid_ && high - low > SCANNED) {
        uint64_t at = low + ((high - low) / 2);
        at += this->rest_(at).size();
        Line line;
        for (; this->valid_ && at < high; at += line.size) {
          line = this->line_(at);
          if (!line.peeled) {
            break;
          }
        }
        if (at >= high) {
          break;  // one line takes that half
        }
        (line.name < name ? low : high) = at;
      }
      while (this->valid_ && low < high) {
        const Line line = this->line_(low);
        if (!line.peeled && line.name >= name) {
          break;
        }
        low += line.size;
      }
      return low;
    }

    bool load_() {
      this->start_ = this->end_ = 0;
      this->valid_ = true;
      if (!this->stamp_.present) {
        return true;
      }
      if (!this->view_.open(this->path_)) {
        return false;
      }
      this->end_ = this->view_.size();
      if (this->end_ == 0) {
        return true;
      }
      if (this->end_ / LOOKUP_BYTES < this->names_) {
        this->view_.at(0, this->end_);
      }
      constexpr std::string_view header = "# pack-refs with:";
      const std::string first(this->rest_(0));
      bool sorted = false;
      if (first.starts_with('#')) {
        if (!first.starts_with(header) || first[header.size()] != ' ') {
          return false;
        }
        sorted = first.find(" sorted ") != std::string::npos || first.ends_with(" sorted\n");
        this->start_ = first.size();
      }
      const char * const last = this->valid_ ? this->view_.at(this->end_ - 1, 1) : nullptr;
      return last != nullptr && *last == '\n' && (sorted || this->sort_());
    }

    /** The refs of a writer that did not sort them, sorted. */
    bool sort_() {
      const uint64_t size = this->end_ - this->start_;
      const char * const text = size == 0 ? nullptr : this->view_.at(this->start_, size);
      if (text == nullptr) {
        return size == 0;
      }
      std::vector<std::pair<std::string_view, std::string_view>> refs;  // the name, and the lines about it
      for (uint64_t at = this->start_; at < this->end_;) {
        const Line line = this->line_(at);
        if (!this->valid_ || (line.peeled && refs.empty())) {
          return false;
        }
        const char * const start = text + (at - this->start_);
        if (line.peeled) {
          std::string_view & lines = refs.back().second;
          lines = {lines.data(), lines.size() + line.size};
        } else {
          refs.emplace_back(line.name, std::string_view(start, line.size));
        }
        at += line.size;
      }
      std::ranges::stable_sort(refs, {}, &std::pair<std::string_view, std::string_view>::first);
      std::string sorted;
      sorted.reserve(size);
      for (const auto & [name, lines] : refs) {
        sorted += lines;
      }
      this->view_.hold(sorted);
      this->start_ = 0;
      this->end_ = size;
      return true;
    }

    std::string path_;
    GitFileView view_;
    GitFileStamp stamp_;  // the file's the view reads
    uint64_t start_ = 0;
    uint64_t end_ = 0;
    size_t names_ = 1;
    bool loaded_ = true;
    bool valid_ = true;
  };

}  // namespace fast_fs_hash

#endif
