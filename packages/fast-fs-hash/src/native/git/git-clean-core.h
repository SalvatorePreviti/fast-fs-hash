/**
 * git-clean-core.h — the blob git's add makes of a file it converts (convert.c's convert_to_git), without a git
 * process and without holding the file, but one it decodes: Git LFS's pointer, the decoding from another encoding, CRLF
 * into LF, `$Id$`.
 */

#ifndef _FAST_FS_HASH_GIT_CLEAN_CORE_H
#define _FAST_FS_HASH_GIT_CLEAN_CORE_H

#include "core/NonCopyable.h"
#include "core/Sha.h"
#include "core/glob.h"
#include "git/git-attribute-core.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <initializer_list>
#include <memory>
#include <mutex>
#include <new>
#include <optional>
#include <string>
#include <string_view>

#ifndef _WIN32
#  include <iconv.h>
#endif

namespace fast_fs_hash {

  /** What was done to a file's bytes to make its blob: a GitConversion, once the content has had its say. */
  struct GitCleaning {
    bool filtered = false;  // a filter's program made the text (GitFilterPrograms)
    bool pointer = false;
    std::string_view encoding;  // valid as long as the GitConversion's
    bool lines = false;  // each CRLF became a LF
    bool ident = false;

    bool operator==(const GitCleaning &) const = default;
  };

  /** What git tells a text by (convert.c's gather_stats), in its 32 bits. */
  struct GitTextStats {
    uint32_t nul = 0;
    uint32_t loneCr = 0;
    uint32_t crlf = 0;
    uint32_t printable = 0;
    uint32_t nonprintable = 0;
    char last = 0;

    void add(std::string_view bytes) noexcept {
      for (const char byte : bytes) {
        const auto code = static_cast<uint8_t>(byte);
        if (code >= 32 && code != 127) [[likely]] {
          ++this->printable;
        } else if (byte == '\n') {
          this->crlf += this->last == '\r' ? 1 : 0;
          this->loneCr -= this->last == '\r' ? 1 : 0;
        } else if (byte == '\r') {
          ++this->loneCr;  // until its LF comes
        } else if (byte == '\b' || byte == '\t' || byte == '\033' || byte == '\f') {
          ++this->printable;
        } else {
          this->nul += byte == '\0' ? 1 : 0;
          ++this->nonprintable;
        }
        this->last = byte;
      }
    }

    /** Once all is added. */
    bool binary() const noexcept {
      const uint32_t odd = this->nonprintable - (this->last == '\032' ? 1 : 0);  // a DOS end of file
      return this->loneCr != 0 || this->nul != 0 || (this->printable >> 7U) < odd;
    }
  };

#ifndef _WIN32
  /** The most bytes of a file decoded, held whole with the room for its text, twice as much, doubled where
   *  an encoding makes more of a byte; git holds as much. */
  inline constexpr size_t GIT_ENCODED_MAX = size_t{128} << 20;

  /** What became of a file's bytes in an encoding. */
  enum class GitDecoded : uint8_t {
    TEXT,
    NONE,  // they do not read as it: git takes them as they are
    UNKNOWN,  // no memory
  };

  /** Whether `encoding` is UTF-`rest`, its dash there or not. */
  inline bool git_is_utf_(std::string_view encoding, std::string_view rest) noexcept {
    if (encoding.size() < 3 || !watch_equal_n(encoding.data(), "utf", 3, true)) {
      return false;
    }
    encoding.remove_prefix(encoding.size() > 3 && encoding[3] == '-' ? 4 : 3);
    return encoding.size() == rest.size() && watch_equal_n(encoding.data(), rest.data(), rest.size(), true);
  }

  /** Whether a file has a byte order mark where git requires one, and none where `encoding` names the order. */
  inline bool git_marked_(std::string_view encoding, std::string_view bytes) noexcept {
    using namespace std::string_view_literals;
    const bool mark16 = bytes.starts_with("\xFE\xFF"sv) || bytes.starts_with("\xFF\xFE"sv);
    const bool mark32 = bytes.starts_with("\0\0\xFE\xFF"sv) || bytes.starts_with("\xFF\xFE\0\0"sv);
    const auto is = [encoding](std::string_view rest) {
      return git_is_utf_(encoding, rest);
    };
    return !(
      (is("16") && !mark16) || (is("32") && !mark32) || ((is("16be") || is("16le")) && mark16) ||
      ((is("32be") || is("32le")) && mark32)
    );
  }

  /**
   * The `size` bytes of `text`: `bytes` made UTF-8 by the system's iconv as git does. One call takes them all, and
   * starts over where the text outgrows its room: a call that ends elsewhere may lose the state it had reached (macOS).
   */
  inline GitDecoded git_decode_(
    std::string_view encoding, std::string_view bytes, std::unique_ptr<char[]> & text, size_t & size
  ) {
    const bool latin1 = encoding.size() == 7 && watch_equal_n(encoding.data(), "latin-1", 7, true);
    // UTF-16LE-BOM is git's own name, read as UTF-16
    const std::string name(git_is_utf_(encoding, "16le-bom") ? "UTF-16" : encoding);
    if (!git_marked_(encoding, bytes)) {
      return GitDecoded::NONE;
    }
    // NOLINTNEXTLINE(performance-no-int-to-ptr,cppcoreguidelines-pro-type-cstyle-cast): iconv_open's failure
    const auto failed = (iconv_t)-1;
    iconv_t converter = ::iconv_open("UTF-8", name.c_str());
    if (converter == failed && latin1) {
      converter = ::iconv_open("UTF-8", "ISO-8859-1");
    }
    if (converter == failed) {
      return GitDecoded::NONE;
    }
    GitDecoded told = GitDecoded::UNKNOWN;
    // Most make two bytes of one at most; a Thai letter of one byte is three
    for (size_t room = (bytes.size() * 2) + 32;; room *= 2) {
      text.reset();
      text.reset(new (std::nothrow) char[room]);
      if (!text) {
        break;
      }
      // iconv takes what it only reads as char *
      // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
      char * in = const_cast<char *>(bytes.data());
      size_t left = bytes.size();
      char * out = text.get();
      size_t free = room;
      ::iconv(converter, nullptr, nullptr, nullptr, nullptr);
      if (::iconv(converter, &in, &left, &out, &free) != static_cast<size_t>(-1)) {
        size = room - free;
        told = GitDecoded::TEXT;
        break;
      }
      if (errno != E2BIG) {
        told = GitDecoded::NONE;
        break;
      }
    }
    ::iconv_close(converter);
    return told;
  }
#endif

  /** One file's blob: its id first, in two reads (an id starts with the size), or its bytes once the way is known. */
  class GitCleaner : NonCopyable {
   public:
    GitCleaning how;

    explicit GitCleaner(const std::string & path, const GitCleaning & cleaning = {}) :
      how(cleaning), file_(FfshFile::open_regular(path.c_str())), buf_(new char[CHUNK]) {}

    /** Of a file a filter made `text` of, which outlives this. */
    explicit GitCleaner(std::string_view text, const GitCleaning & cleaning = {.filtered = true}) :
      how(cleaning), total_(text.size()), held_(text) {}

    /** The id and the size of the blob `by` makes of the file of `bytes` bytes; false where it reads as another length
     *  or only git can tell. `entry`: the id the index has, or null; with one, `oid` is only told to be that one or
     *  not. `inIndex`: GitInIndex of the file. */
    template <typename InIndex>
    bool id(
      const GitConversion & by,
      uint64_t bytes,
      bool sha256,
      const uint8_t * entry,
      const InIndex & inIndex,
      uint8_t * oid,
      uint64_t & size
    ) {
      this->how = {.filtered = this->how.filtered, .pointer = by.pointer, .encoding = by.encoding, .ident = by.ident};
      GitTextStats stats;
      Count count;
      if (!this->count_(by.lines, stats, count) || this->total_ != bytes) {
        return false;
      }
      const auto hash = [&](bool lines) {
        this->how.lines = lines;
        size = count.size - (lines ? stats.crlf : 0);
        Hash out(sha256, size);
        if (!this->pass_(out) || out.size != size) {
          return false;
        }
        out.sha.final(oid);
        return true;
      };
      if (stats.crlf == 0 || by.lines == GitLineEnds::KEPT) {
        return hash(false);
      }
      if (by.lines == GitLineEnds::TEXT) {
        return hash(true);
      }
      if (stats.binary()) {
        return hash(false);
      }
      if (by.lines == GitLineEnds::MAYBE) {
        return false;
      }
      if (entry != nullptr && !count.replaced) {
        // The index's copy has a CRLF if it is the file as it is, and none if it is the file converted: it tells for
        // itself. Any other is not this file's, however git converts it.
        return hash(true) && (std::memcmp(oid, entry, sha256 ? 32 : 20) == 0 || hash(false));
      }
      std::string copy;
      if (inIndex(copy) == GitIndexCopy::UNKNOWN) {
        return false;
      }
      GitTextStats indexed;
      indexed.add(copy);
      return hash(indexed.crlf == 0 || indexed.binary());
    }

    /** The `size` bytes of the blob `how` makes of the file into `bytes`; false where it makes another size. */
    bool read(uint8_t * bytes, uint64_t size) {
      Bytes out{.at = bytes, .room = size};
      return this->hold_() && this->pass_(out) && out.size == size;
    }

   private:
    static constexpr size_t CHUNK = 65536;
    static constexpr uint64_t UNREAD = UINT64_MAX;
    static constexpr int64_t LARGE = 1 << 20;

    // Where a pass's bytes go. A `$Id:` whose `$` comes takes back all that came after the mark.
    struct Count {
      uint64_t size = 0;
      uint64_t marked = 0;
      bool replaced = false;

      void add(std::string_view bytes) noexcept { this->size += bytes.size(); }
      void mark() noexcept { this->marked = this->size; }
      void back() noexcept {
        this->size = this->marked;
        this->replaced = true;
      }
    };

    struct Hash {
      Sha sha;
      Sha marked;
      uint64_t size = 0;
      uint64_t markedSize = 0;

      Hash(bool sha256, uint64_t bytes) : sha(sha256), marked(sha256) {
        const std::string header = "blob " + std::to_string(bytes);
        this->sha.update(header.data(), header.size() + 1);  // its NUL ends it
      }
      void add(std::string_view bytes) noexcept {
        this->sha.update(bytes.data(), bytes.size());
        this->size += bytes.size();
      }
      void mark() noexcept {
        this->marked = this->sha;
        this->markedSize = this->size;
      }
      void back() noexcept {
        this->sha = this->marked;
        this->size = this->markedSize;
      }
    };

    struct Bytes {
      uint8_t * at;
      uint64_t room;
      uint64_t size = 0;  // past `room` while more may be taken back
      uint64_t marked = 0;

      void add(std::string_view bytes) noexcept {
        if (this->size < this->room) {
          const uint64_t some = std::min<uint64_t>(bytes.size(), this->room - this->size);
          std::memcpy(this->at + this->size, bytes.data(), static_cast<size_t>(some));
        }
        this->size += bytes.size();
      }
      void mark() noexcept { this->marked = this->size; }
      void back() noexcept { this->size = this->marked; }
    };

    /** Where a pass stands between two pieces of the text. */
    struct State {
      bool cr = false;  // the last byte, a CR not passed on yet
      uint8_t ident = 0;  // how much of `$Id:` the last bytes are; all 4: in one, its `$` to come
    };

    /** The first pass: the blob's size with its CRLFs kept into `count`, and, where they may go, the text's `stats`. */
    bool count_(GitLineEnds lines, GitTextStats & stats, Count & count) {
      State state;
      return this->hold_() && this->text_([&](std::string_view text) {
        if (lines != GitLineEnds::KEPT) {
          stats.add(text);
        }
        this->ident_(text, state, count);
      });
    }

    template <typename Sink>
    bool pass_(Sink & sink) {
      State state;
      const bool read = this->text_([&](std::string_view text) {
        if (this->how.lines) {
          this->lines_(text, state, sink);
        } else {
          this->ident_(text, state, sink);
        }
      });
      if (state.cr) {
        this->ident_("\r", state, sink);
      }
      return read;
    }

    /** Passes `text` on without the CR of each CRLF. */
    template <typename Sink>
    void lines_(std::string_view text, State & state, Sink & sink) {
      if (state.cr && !text.empty()) {
        state.cr = false;
        if (text[0] != '\n') {
          this->ident_("\r", state, sink);
        }
      }
      while (!text.empty()) {
        const size_t end = text.find('\r');
        if (end == std::string_view::npos) {
          this->ident_(text, state, sink);
          return;
        }
        state.cr = end + 1 == text.size();
        const bool dropped = state.cr || text[end + 1] == '\n';
        this->ident_(text.substr(0, end + (dropped ? 0 : 1)), state, sink);
        text.remove_prefix(end + 1);
      }
    }

    /** Passes `text` on with each `$Id: …$` of one line as `$Id$`, where the file asks for it. */
    template <typename Sink>
    void ident_(std::string_view text, State & state, Sink & sink) {
      static constexpr std::string_view OPENS = "$Id:";
      if (!this->how.ident) {
        sink.add(text);
        return;
      }
      while (!text.empty()) {
        if (state.ident == OPENS.size()) {
          const size_t end = text.find_first_of("$\n");
          sink.add(text.substr(0, end));
          if (end == std::string_view::npos) {
            return;
          }
          if (text[end] == '$') {
            sink.back();
          }
          sink.add(text.substr(end, 1));
          text.remove_prefix(end + 1);
          state.ident = 0;
        } else if (state.ident == 0) {
          const size_t end = std::min(text.find('$'), text.size() - 1) + 1;
          sink.add(text.substr(0, end));
          state.ident = text[end - 1] == '$' ? 1 : 0;
          text.remove_prefix(end);
        } else if (text[0] == OPENS[state.ident]) {
          if (++state.ident == OPENS.size()) {
            sink.mark();
          }
          sink.add(text.substr(0, 1));
          text.remove_prefix(1);
        } else {
          state.ident = 0;  // this byte may open one
        }
      }
    }

    /** The text git converts the line ends of, a piece at a time: the one held, or the file's bytes. */
    template <typename Take>
    bool text_(const Take & take) {
      if (this->held_) {
        take(*this->held_);
        return true;
      }
      return this->bytes_(take);
    }

    /** Makes held_ the text of a file that needs it whole, Git LFS's pointer to it or the file decoded; false where
     * only git can tell. */
    bool hold_() {
      if (this->how.pointer) {
        if (!this->point_()) {
          return false;
        }
        this->held_ = this->pointer_;
      }
#ifndef _WIN32
      if (!this->how.encoding.empty()) {
        return this->decode_();
      }
#endif
      return true;
    }

#ifndef _WIN32
    bool decode_() {
      std::unique_ptr<char[]> read;
      std::string_view bytes;
      if (this->held_) {
        bytes = *this->held_;
      } else {
        const int64_t size = this->file_ ? this->file_.fsize() : -1;
        if (size < 0 || static_cast<uint64_t>(size) > GIT_ENCODED_MAX) {
          return false;
        }
        if (size > LARGE) {
          this->alone_ = std::unique_lock(large_);
        }
        read.reset(new (std::nothrow) char[static_cast<size_t>(size) + 1]);
        if (!read || this->file_.pread_at_most(read.get(), static_cast<size_t>(size) + 1, 0) != size) {
          return false;
        }
        bytes = std::string_view(read.get(), static_cast<size_t>(size));
      }
      size_t size = 0;
      const GitDecoded told =
        bytes.empty() ? GitDecoded::NONE : git_decode_(this->how.encoding, bytes, this->decoded_, size);
      if (told == GitDecoded::TEXT) {
        this->total_ = this->held_ ? this->total_ : bytes.size();
        this->held_ = std::string_view(this->decoded_.get(), size);
      } else {
        this->how.encoding = {};
      }
      return told != GitDecoded::UNKNOWN;
    }
#endif

    /** The file's bytes, a piece at a time; false where it has not the length of the first read to its end. */
    template <typename Take>
    bool bytes_(const Take & take) {
      uint64_t at = 0;
      if (this->total_ <= CHUNK) {  // still in the buffer
        take(std::string_view(this->buf_.get(), static_cast<size_t>(this->total_)));
        return true;
      }
      for (;;) {
        const int64_t got =
          this->file_ ? this->file_.pread_at_most(this->buf_.get(), CHUNK, static_cast<size_t>(at)) : -1;
        if (got < 0) {
          return false;
        }
        if (got != 0) {
          take(std::string_view(this->buf_.get(), static_cast<size_t>(got)));
        }
        at += static_cast<uint64_t>(got);
        if (static_cast<size_t>(got) < CHUNK) {
          const bool same = this->total_ == UNREAD || this->total_ == at;
          this->total_ = at;
          return same;
        }
      }
    }

    /** Git LFS's pointer to the content into pointer_ (git lfs clean): an empty file, or one that is a pointer, stands
     *  for itself. False too for one that may be, where only Git LFS can tell. */
    bool point_() {
      static constexpr size_t POINTER_MAX = 1024;
      Sha sha(true);
      std::string start;
      const bool read = this->bytes_([&](std::string_view bytes) {
        sha.update(bytes.data(), bytes.size());
        start.append(bytes.substr(0, POINTER_MAX - std::min(start.size(), POINTER_MAX)));
      });
      if (!read) {
        return false;
      }
      if (start.size() < POINTER_MAX) {
        const bool named = std::ranges::any_of(
          std::initializer_list<std::string_view>{"git-media", "hawser", "git-lfs"}, [&start](std::string_view name) {
            return start.find(name) != std::string::npos;
          }
        );
        if (named || start.empty()) {
          this->pointer_ = start;
          return start.empty() || isPointer_(start);
        }
      }
      uint8_t oid[GIT_OID_MAX];
      sha.final(oid);
      this->pointer_ = std::string(VERSION) + "https://git-lfs.github.com/spec/v1\n" + std::string(OID);
      git_append_hex_(this->pointer_, oid, sizeof(oid));
      this->pointer_ += std::string(SIZE) + std::to_string(this->total_) + "\n";
      return true;
    }

    /** Whether `text` is a pointer as Git LFS writes one. */
    static bool isPointer_(std::string_view text) noexcept {
      const auto cut = [&text](std::string_view start) {
        const bool found = text.starts_with(start);
        text.remove_prefix(found ? start.size() : 0);
        return found;
      };
      const auto digits = [&text](std::string_view among) {
        const size_t size = std::min(text.find_first_not_of(among), text.size());
        text.remove_prefix(size);
        return size;
      };
      return cut(VERSION) &&
        (cut("https://git-lfs.github.com/spec/v1") || cut("https://hawser.github.com/spec/v1") ||
         cut("http://git-media.io/v/2")) &&
        cut("\n") && cut(OID) && digits("0123456789abcdef") == size_t{2} * GIT_OID_MAX && cut(SIZE) &&
        digits("0123456789") - 1 < 18 && text == "\n";
    }

    static constexpr std::string_view VERSION = "version ";
    static constexpr std::string_view OID = "oid sha256:";
    static constexpr std::string_view SIZE = "\nsize ";

    FfshFile file_;
    std::unique_ptr<char[]> buf_;
    uint64_t total_ = UNREAD;  // the file's bytes, once read to their end
    std::string pointer_;
#ifndef _WIN32
    static inline std::mutex large_;
    std::unique_lock<std::mutex> alone_;  // one file over LARGE is held decoded at a time: let go after decoded_
#endif
    std::unique_ptr<char[]> decoded_;
    std::optional<std::string_view> held_;  // the filter's text, pointer_ or decoded_, once the text is one of them
  };

}  // namespace fast_fs_hash

#endif
