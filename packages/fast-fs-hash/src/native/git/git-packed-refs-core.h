/**
 * git-packed-refs-core.h — a repository's packed-refs, read only where a name leads: a binary search over the file's
 * own bytes, for the watcher (GitWorkTreeState) and GitRefStore alike.
 */

#ifndef _FAST_FS_HASH_GIT_PACKED_REFS_CORE_H
#define _FAST_FS_HASH_GIT_PACKED_REFS_CORE_H

#include "core/NonCopyable.h"
#include "core/OwnedBuf.h"
#include "git/git-files.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** Whether git takes `name` for a ref's name, one of a single part too (git-check-ref-format(1)). */
  inline bool git_ref_name_valid_(std::string_view name) noexcept {
    static constexpr std::array<bool, 256> refused = [] {
      std::array<bool, 256> table{};
      for (size_t byte = 0; byte <= ' '; ++byte) {
        table[byte] = true;
      }
      for (const char byte : {'\x7f', '~', '^', ':', '?', '*', '[', '\\'}) {
        table[static_cast<uint8_t>(byte)] = true;
      }
      return table;
    }();
    char last = '/';
    for (size_t i = 0; i < name.size(); ++i) {
      const char byte = name[i];
      if (
        refused[static_cast<uint8_t>(byte)] || (byte == '.' && (last == '.' || last == '/')) ||
        (byte == '{' && last == '@') || (byte == '/' && (last == '/' || name.substr(0, i).ends_with(".lock")))
      ) {
        return false;
      }
      last = byte;
    }
    return last != '/' && last != '.' && name != "@" && !name.ends_with(".lock");
  }

  /** Whether each work tree holds the ref `name`, below refs/, of its own (gitglossary(7), per-worktree ref). */
  inline bool git_ref_per_worktree_(std::string_view name) noexcept {
    return name.starts_with("refs/worktree/") || name.starts_with("refs/bisect/") ||
      name.starts_with("refs/rewritten/");
  }

  /** Whether a symlink to `target` is a symbolic ref, as git once wrote them; else it is read through. */
  inline bool git_ref_link_(std::string_view target) noexcept {
    return target.starts_with("refs/") && git_ref_name_valid_(target);
  }

  /** A file's bytes by offset: the window last asked is held, so a small file is read once. Read, not mapped: a file
   * cut short under a mapping ends the process. */
  class GitFileView : NonCopyable {
   public:
    /** False when `path` cannot be opened. */
    bool open(const std::string & path) {
      bool gone = false;
      return this->open(path, gone);
    }

    /** open(); `gone`, where it fails: the open found nothing there (ENOENT). */
    bool open(const std::string & path, bool & gone) {
      FfshFile opened(path.c_str());
#ifdef _WIN32
      const DWORD error = opened ? ERROR_SUCCESS : ::GetLastError();
      gone = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;  // mingw_open's ENOENT
#else
      gone = !opened && errno == ENOENT;
#endif
      this->file_ = std::move(opened);
      this->size_ = this->held_ = 0;
      this->stamp_ = GitFileStamp();
      if (!this->file_) {
        return false;
      }
#ifdef _WIN32
      // git_stamp_'s fields, of the handle the bytes are read from
      BY_HANDLE_FILE_INFORMATION info;
      if (!::GetFileInformationByHandle(reinterpret_cast<HANDLE>(::_get_osfhandle(this->file_.fd)), &info)) {
        return false;
      }
      this->size_ = (static_cast<uint64_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
      if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        this->stamp_.present = true;
        this->stamp_.size = this->size_;
        this->stamp_.mtime =
          (static_cast<uint64_t>(info.ftLastWriteTime.dwHighDateTime) << 32) | info.ftLastWriteTime.dwLowDateTime;
        this->stamp_.ino = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
      }
#else
      struct stat st{};
      while (::fstat(this->file_.fd, &st) != 0) {
        if (errno != EINTR) {
          return false;
        }
      }
      this->size_ = static_cast<uint64_t>(st.st_size);
      this->stamp_ = git_stamp_of_(st);
#endif
      return true;
    }

    uint64_t size() const noexcept { return this->size_; }

    /** The stamp of the file open(), the one its bytes are read from: absent for no regular file. */
    const GitFileStamp & stamp() const noexcept { return this->stamp_; }

    /** At least how much each read takes from here on. */
    void ahead(size_t bytes) noexcept { this->ahead_ = bytes; }

    /** The `length` bytes at `offset`, null when the file or memory does not give them; valid until the next
     *  call. */
    const char * at(uint64_t offset, uint64_t length) {
      if (offset >= this->start_ && offset + length <= this->start_ + this->held_) [[likely]] {
        return this->bytes_.ptr + (offset - this->start_);
      }
      if (offset + length > this->size_) [[unlikely]] {
        return nullptr;
      }
      const auto want =
        static_cast<size_t>(std::min<uint64_t>(std::max<uint64_t>(length, this->ahead_), this->size_ - offset));
      this->start_ = offset;
      this->held_ = 0;
      if (want > this->bytes_.len) {
        this->bytes_ = OwnedBuf<char>::alloc(want);
        if (!this->bytes_) [[unlikely]] {
          return nullptr;
        }
      }
      if (this->file_.pread_at_most(this->bytes_.ptr, want, offset) != static_cast<int64_t>(want)) [[unlikely]] {
        return nullptr;
      }
      this->held_ = want;
      return this->bytes_.ptr;
    }

    /** Holds `text` in place of the file's bytes. */
    void hold(OwnedBuf<char> && text) {
      this->bytes_ = std::move(text);
      this->start_ = 0;
      this->size_ = this->held_ = this->bytes_.len;
    }

   private:
    FfshFile file_;
    GitFileStamp stamp_;
    OwnedBuf<char> bytes_;
    size_t ahead_ = 16 * 1024;
    uint64_t size_ = 0;
    uint64_t start_ = 0;
    uint64_t held_ = 0;
  };

  /** Whether each byte of `text` is a hexadecimal digit. */
  inline bool git_is_hex_(std::string_view text) noexcept {
    bool hex = true;
    for (const char byte : text) {
      const auto letter = static_cast<uint8_t>((static_cast<uint8_t>(byte) | 0x20) - 'a');
      hex &= static_cast<uint8_t>(byte - '0') < 10 || letter < 6;
    }
    return hex;
  }

  /** A packed-refs file (git-pack-refs(1)): a header naming its traits, then a `<oid> <ref>` line per ref, a tag's
   *  followed by `^<peeled oid>`: the two are a record. Read as git does, which takes what stands after an id's length
   *  for the name, and judges only the records it meets: a damaged file answers where git's does. Names outside refs/
   *  are judged by the first and last records, where sorting puts them: not elsewhere in a file wrongly called sorted.
   */
  class GitPackedRefs : NonCopyable {
   public:
    /** `hexSize`: an object id's; 0: as the first one is, for who does not know the repository's format. */
    explicit GitPackedRefs(std::string path, size_t hexSize = 0) : path_(std::move(path)), hexSize_(hexSize) {}

    /** The next questions are of the file as it is now: false when git cannot read it (with none, it holds no ref). */
    bool refresh() { return this->refresh(git_stat_stamp_(this->path_, true)); }

    /** refresh() by the file's stamp, just taken: git_stat_stamp_'s as git opens the file, or a regular file's. A file
     *  read again is then of the stamp of what was opened, which may have replaced the one stamped. */
    bool refresh(const GitFileStamp & stamp) {
      this->refreshed_ = true;
      if (!this->stamp_.holds(stamp)) {
        this->stamp_ = stamp;
        this->loaded_ = this->load_();
      }
      return this->valid_ = this->loaded_;
    }

    /** False when the file could not be read. */
    bool valid() const noexcept { return this->valid_; }

    /** The stamp of the bytes the answers are of. */
    const GitFileStamp & stamp() const noexcept { return this->stamp_; }

    /** Whether refresh() has run. */
    bool refreshed() const noexcept { return this->refreshed_; }

    /** Whether a ref whose name lies outside refs/ may be found: git pack-refs writes none, so only a file made by hand
     *  holds one. True where the file could not be read, for find() to fail as git does. */
    bool mayHoldOutside() const noexcept { return !this->valid_ || this->outside_; }

    /** How many names are to be asked: for enough of them the file is read whole, at once. */
    void expect(size_t names) noexcept { this->names_ = names; }

    /** What stands for the object id of `name`; empty: the file does not list it. */
    std::string_view find(std::string_view name) {
      bool listed = false;
      const uint64_t at = this->search_(name, listed);
      const char * const text = listed ? this->view_.at(at, this->hexSize_) : nullptr;
      return text == nullptr ? std::string_view() : std::string_view(text, this->hexSize_);
    }

    /** Whether git's search for any name starting with `prefix` may find it: one of the records it compares starts with
     *  it, as the search for `prefix` compares the same ones in the same order where none does, out of order too. */
    bool mayHold(std::string_view prefix) {
      bool listed = false;  // listed: prefixed too
      bool prefixed = false;
      this->search_(prefix, listed, &prefixed);
      return !this->valid_ || prefixed;
    }

    /** Each ref whose name starts with `prefix` as `each(name, oid)`, in their order, and the one after them, which git
     *  reads to know it is; false where git fails, as where `each` is false. */
    template <typename Each>
    bool each(std::string_view prefix, const Each & each) {
      this->view_.ahead(LIST_AHEAD);
      bool listed = false;
      Record record;
      for (uint64_t at = this->search_(prefix, listed); this->valid_ && at < this->end_; at += record.size) {
        if (!this->record_(at, record) || record.name < prefix || !each(record.name, record.oid)) {
          return false;
        }
        if (!record.name.starts_with(prefix)) {
          break;
        }
      }
      return this->valid_;
    }

   private:
    static constexpr size_t LIST_AHEAD = 256 * 1024;
    static constexpr uint64_t LOOKUP_BYTES = 128 * 1024;  // about what a search of a large file reads
    static constexpr uint64_t HELD = 16 * 1024;  // a range this short is read once

    struct Record {
      std::string_view oid;
      std::string_view name;
      uint64_t size = 0;
    };

    /** The file's bytes from `from` to `to`; empty, and the file not valid, where they are no longer there or are more
     *  than `most`. */
    std::string_view text_(uint64_t from, uint64_t to, uint64_t most = GIT_LINE_MAX) {
      const char * const text = to - from > most ? nullptr : this->view_.at(from, to - from);
      this->valid_ = this->valid_ && text != nullptr;
      return text == nullptr ? std::string_view() : std::string_view(text, static_cast<size_t>(to - from));
    }

    /** The record at `at`; false where git fails on it. */
    bool record_(uint64_t at, Record & record) {
      for (uint64_t length = 256;; length *= 4) {
        const bool last = length >= this->end_ - at;
        const std::string_view text = this->text_(at, last ? this->end_ : at + length);
        const size_t end = text.find('\n', this->hexSize_ + 1);
        const size_t next = end + 1;
        const size_t peeled = next + this->hexSize_ + 1;  // where its line ends
        if (end == std::string_view::npos || (peeled >= text.size() && !last)) {
          if (last || !this->valid_) {
            return false;
          }
          continue;
        }
        record = {
          .oid = text.substr(0, this->hexSize_),
          .name = text.substr(this->hexSize_ + 1, end - this->hexSize_ - 1),
          .size = next,
        };
        if (next < text.size() && text[next] == '^') {
          if (peeled >= text.size() || text[peeled] != '\n' || !git_is_hex_(text.substr(next + 1, this->hexSize_))) {
            return false;
          }
          record.size = peeled + 1;
        }
        const char space = text[this->hexSize_];
        return git_is_hex_(record.oid) && (space == ' ' || space == '\t' || space == '\n' || space == '\r');
      }
    }

    /** Whether a record starts at `at` of `text`, past its start. */
    static bool starts_(std::string_view text, size_t at) noexcept { return text[at - 1] == '\n' && text[at] != '^'; }

    /** Where `name`'s record starts, by git's own search, which a file out of order leads as it leads git's; `listed`
     *  false: where the first after it does. `prefixed`, where given: set where a record compared starts with `name`.
     */
    uint64_t search_(std::string_view name, bool & listed, bool * prefixed = nullptr) {
      uint64_t low = this->start_;
      uint64_t high = this->end_;
      listed = false;
      while (this->valid_ && low < high) {
        if (high - low <= HELD) {
          this->text_(low, std::min(high + HELD, this->end_));
        }
        const uint64_t middle = low + ((high - low) / 2);
        for (uint64_t reach = 256; this->valid_; reach *= 4) {
          const uint64_t from = middle - std::min(reach, middle - low);
          const uint64_t to = std::min(middle + reach, this->end_);
          const std::string_view text = this->text_(from, to, 2 * GIT_LINE_MAX);  // a line before it and one after
          if (text.empty()) {
            break;
          }
          size_t start = static_cast<size_t>(middle - from);
          while (start > 0 && !starts_(text, start)) {
            --start;
          }
          size_t next = static_cast<size_t>(middle - from) + 1;
          while (next < text.size() && !starts_(text, next)) {
            ++next;
          }
          const size_t end = text.find('\n', start + this->hexSize_ + 1);
          if (
            (start == 0 && from > low) || ((next == text.size() || end == std::string_view::npos) && to < this->end_)
          ) {
            continue;
          }
          const std::string_view found = text.substr(std::min(start + this->hexSize_ + 1, text.size()));
          const std::string_view line = found.substr(0, found.find('\n'));
          if (prefixed != nullptr && line.starts_with(name)) {
            *prefixed = true;
          }
          const int order = line.compare(name);
          if (order == 0) {
            listed = true;
            return from + start;
          }
          (order < 0 ? low : high) = order < 0 ? std::min(from + next, high) : from + start;
          break;
        }
      }
      return low;
    }

    bool load_() {
      this->start_ = this->end_ = 0;
      this->valid_ = true;
      this->outside_ = false;
      bool gone = false;
      if (this->stamp_.present && !this->view_.open(this->path_, gone)) {
        // As git's open finds it (load_contents): gone since its stat, no ref; one that fails otherwise is opened again
        // by the next refresh
        this->stamp_ = GitFileStamp();
        if (gone) {
          this->stamp_.size = GitFileStamp::STAT;
          this->stamp_.ino = static_cast<uint64_t>(GitStat::MISSING);
        }
      }
      if (!this->stamp_.present) {
        // Only one that is not there holds no ref: git dies on any other it cannot open and read (load_contents)
        return this->stamp_.size == GitFileStamp::STAT && this->stamp_.ino == static_cast<uint64_t>(GitStat::MISSING);
      }
      this->stamp_ = this->view_.stamp();
      this->end_ = this->view_.size();
      if (this->end_ == 0) {
        return true;
      }
      if (this->end_ <= git_limit_(GIT_LIMIT_READ) && this->end_ / LOOKUP_BYTES < this->names_) {
        this->text_(0, this->end_, this->end_);
      }
      bool sorted = false;
      if (this->text_(0, 1) == "#") {
        constexpr std::string_view header = "# pack-refs with: ";
        std::string first;
        for (uint64_t length = 256; !first.ends_with('\n'); length *= 4) {
          const std::string_view text = this->text_(0, std::min(length, this->end_));
          if (text.find('\n') == std::string_view::npos && (length >= this->end_ || !this->valid_)) {
            return false;
          }
          first = text.substr(0, text.find('\n') + 1);
        }
        this->start_ = first.size();
        first.resize(std::min(first.find('\0'), first.size() - 1));
        if (!first.starts_with(header)) {
          return false;
        }
        sorted = first.append(" ").find(" sorted ") != std::string::npos;
      }
      if (this->hexSize_ == 0) {
        const std::string_view text = this->text_(this->start_, std::min(this->start_ + 256, this->end_));
        this->hexSize_ = static_cast<size_t>(
          std::ranges::find_if(
            text,
            [](char byte) {
              return !git_is_hex_({&byte, 1});
            }
          ) -
          text.begin()
        );
      }
      bool first = this->outsideAt_(this->start_);  // while the window holds the file's start
      bool last = false;
      if (!this->valid_ || !this->ends_(last) || (!sorted && !(this->sort_() && this->ends_(last)))) {
        return false;
      }
      first = sorted ? first : this->outsideAt_(this->start_);
      this->outside_ = first || last;
      return true;
    }

    /** Whether the record at `at` is named outside refs/, or is one git fails on; none there: false. */
    bool outsideAt_(uint64_t at) {
      Record record;
      return at < this->end_ && (!this->record_(at, record) || !record.name.starts_with("refs/"));
    }

    /** Whether the last record is one git can search; `outside`: whether it is named outside refs/. */
    bool ends_(bool & outside) {
      for (uint64_t reach = 256;; reach *= 4) {
        const std::string_view text = this->text_(this->end_ - std::min(reach, this->end_ - this->start_), this->end_);
        if (text.empty()) {
          return this->valid_;  // no ref at all
        }
        size_t start = text.size() - 1;
        while (start > 0 && !starts_(text, start)) {
          --start;
        }
        if (start > 0 || text.size() == this->end_ - this->start_) {
          outside = !text.substr(std::min(start + this->hexSize_ + 1, text.size())).starts_with("refs/");
          return text.ends_with('\n') && text.size() - start >= this->hexSize_ + 2;
        }
      }
    }

    /** The refs of a writer that did not sort them, sorted. */
    bool sort_() {
      const std::string_view text = this->text_(this->start_, this->end_, this->end_);
      if (!text.ends_with('\n')) [[unlikely]] {
        return this->valid_ && text.empty();  // none, or written since ends_ read it
      }
      std::vector<std::pair<std::string_view, std::string_view>> refs;  // the name, and its record
      for (size_t at = 0; at < text.size();) {
        const size_t end = text.find('\n', at);
        if (end - at < this->hexSize_ + 2) {
          return false;
        }
        const size_t next = end + 1 < text.size() && text[end + 1] == '^' ? text.find('\n', end + 1) + 1 : end + 1;
        const size_t name = at + this->hexSize_ + 1;
        refs.emplace_back(text.substr(name, end - name), text.substr(at, next - at));
        at = next;
      }
      if (!this->valid_) {
        return false;
      }
      std::ranges::stable_sort(refs, {}, &std::pair<std::string_view, std::string_view>::first);
      OwnedBuf<char> sorted = OwnedBuf<char>::alloc(text.size());
      if (!sorted) [[unlikely]] {
        return false;
      }
      char * at = sorted.ptr;
      for (const auto & [name, record] : refs) {
        at = std::ranges::copy(record, at).out;
      }
      this->view_.hold(std::move(sorted));
      this->start_ = 0;
      this->end_ = this->view_.size();
      return true;
    }

    std::string path_;
    GitFileView view_;
    GitFileStamp stamp_;  // the file's the view reads
    uint64_t start_ = 0;
    uint64_t end_ = 0;
    size_t hexSize_;
    size_t names_ = 1;
    bool loaded_ = true;
    bool valid_ = true;
    bool refreshed_ = false;
    bool outside_ = false;  // a record is named outside refs/
  };

}  // namespace fast_fs_hash

#endif
