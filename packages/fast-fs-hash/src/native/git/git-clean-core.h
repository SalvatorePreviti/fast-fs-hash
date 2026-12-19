/**
 * git-clean-core.h — the blob git's add makes of a file it converts (convert.c's convert_to_git), without a git
 * process and without holding the file: Git LFS's pointer, the decoding from another encoding, CRLF into LF, `$Id$`.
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
#include <string>
#include <string_view>

#ifndef _WIN32
#  include <iconv.h>
#endif

namespace fast_fs_hash {

  /** What was done to a file's bytes to make its blob: a GitConversion, once the content has had its say. */
  struct GitCleaning {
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
  /** A file's bytes made UTF-8 a piece at a time, by the system's iconv as git does. */
  class GitDecoder : NonCopyable {
   public:
    explicit GitDecoder(std::string_view encoding) : name_(encoding) {
      // UTF-16LE-BOM is git's own name, read as UTF-16
      const std::string name = this->is_("16le-bom") ? std::string("UTF-16") : this->name_;
      this->converter_ = ::iconv_open("UTF-8", name.c_str());
      if (!this->opened_() && watch_equal_n(name.c_str(), "latin-1", 8, true)) {
        this->converter_ = ::iconv_open("UTF-8", "ISO-8859-1");
      }
    }
    ~GitDecoder() {
      if (this->opened_()) {
        ::iconv_close(this->converter_);
      }
    }

    /** Gives `take` the text of `bytes`, the next ones; false where git cannot decode the file. */
    template <typename Take>
    bool add(std::string_view bytes, const Take & take) {
      if (!this->opened_() || (!this->started_ && !this->marked_(bytes))) {
        return false;
      }
      this->started_ = true;
      this->held_.append(bytes);
      char * in = this->held_.data();
      size_t left = this->held_.size();
      for (bool more = true; more;) {
        char text[ROOM];
        char * out = text;
        size_t room = ROOM;
        // No more than the room surely holds: iconv may lose a shift state where it runs out of it
        const size_t whole = std::min(left, ROOM / GROWTH);
        size_t some = whole;
        const bool read = ::iconv(this->converter_, &in, &some, &out, &room) != static_cast<size_t>(-1);
        const int error = read ? 0 : errno;
        left -= whole - some;
        take(std::string_view(text, static_cast<size_t>(out - text)));
        if (error != 0 && error != EINVAL && error != E2BIG) {
          return false;
        }
        more = left != 0 && some != whole;  // else a character the next bytes end
      }
      this->held_.erase(0, this->held_.size() - left);
      return true;
    }

    /** Whether the bytes added end where a character does. */
    bool ended() const noexcept { return this->held_.empty(); }

   private:
    static constexpr size_t ROOM = 8192;
    static constexpr size_t GROWTH = 8;  // the most bytes of UTF-8 one byte becomes

    // iconv_open's failure is a cast -1
    // NOLINTNEXTLINE(performance-no-int-to-ptr,cppcoreguidelines-pro-type-cstyle-cast)
    bool opened_() const noexcept { return this->converter_ != (iconv_t)-1; }

    /** Whether the encoding is UTF-`rest`, its dash there or not. */
    bool is_(std::string_view rest) const noexcept {
      std::string_view name = this->name_;
      if (name.size() < 3 || !watch_equal_n(name.data(), "utf", 3, true)) {
        return false;
      }
      name.remove_prefix(name.size() > 3 && name[3] == '-' ? 4 : 3);
      return name.size() == rest.size() && watch_equal_n(name.data(), rest.data(), rest.size(), true);
    }

    /** Whether the file, `start` its first bytes, has a byte order mark where git requires one, and none where the
     *  encoding names the order. */
    bool marked_(std::string_view start) const noexcept {
      using namespace std::string_view_literals;
      const bool mark16 = start.starts_with("\xFE\xFF"sv) || start.starts_with("\xFF\xFE"sv);
      const bool mark32 = start.starts_with("\0\0\xFE\xFF"sv) || start.starts_with("\xFF\xFE\0\0"sv);
      return !(
        (this->is_("16") && !mark16) || (this->is_("32") && !mark32) ||
        ((this->is_("16be") || this->is_("16le")) && mark16) || ((this->is_("32be") || this->is_("32le")) && mark32)
      );
    }

    std::string name_;
    iconv_t converter_{};
    bool started_ = false;
    std::string held_;  // the bytes added not decoded yet
  };
#endif

  /** One file's blob: its id first, in two reads (an id starts with the size), or its bytes once the way is known. */
  class GitCleaner : NonCopyable {
   public:
    GitCleaning how;

    explicit GitCleaner(const std::string & path, const GitCleaning & cleaning = {}) :
      how(cleaning), file_(FfshFile::open_regular(path.c_str())), buf_(new char[CHUNK]) {}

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
      this->how = {.pointer = by.pointer, .encoding = by.encoding, .ident = by.ident};
      GitTextStats stats;
      Count count;
      if (!this->count_(stats, count) || this->total_ != bytes) {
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
      return (!this->how.pointer || this->point_()) && this->pass_(out) && out.size == size;
    }

   private:
    static constexpr size_t CHUNK = 65536;
    static constexpr uint64_t UNREAD = UINT64_MAX;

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

    /** The first pass: the text's `stats`, and the blob's size with its CRLFs kept into `count`. */
    bool count_(GitTextStats & stats, Count & count) {
      if (this->how.pointer && !this->point_()) {
        return false;
      }
      const auto pass = [&] {
        stats = {};
        count = {};
        State state;
        return this->text_([&](std::string_view text) {
          stats.add(text);
          this->ident_(text, state, count);
        });
      };
      if (pass()) {
        return true;
      }
      if (!this->undecoded_) {
        return false;
      }
      this->how.encoding = {};  // git takes a file it cannot decode as it is
      return pass();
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

    /** The text git converts the line ends of, a piece at a time: the file's bytes or its pointer, decoded. */
    template <typename Take>
    bool text_(const Take & take) {
      const auto bytes = [this](const auto & to) {
        if (!this->how.pointer) {
          return this->bytes_(to);
        }
        return to(std::string_view(this->pointer_));
      };
#ifndef _WIN32
      if (!this->how.encoding.empty()) {
        GitDecoder decoder(this->how.encoding);
        this->undecoded_ = false;
        const bool read = bytes([&](std::string_view some) {
          this->undecoded_ = !some.empty() && !decoder.add(some, take);  // git decodes no empty file
          return !this->undecoded_;
        });
        this->undecoded_ = this->undecoded_ || (read && !decoder.ended());
        return read && !this->undecoded_;
      }
#endif
      return bytes([&](std::string_view some) {
        take(some);
        return true;
      });
    }

    /** The file's bytes, a piece at a time until `take` is false; false too where it has not the length of the first
     *  read to its end. */
    template <typename Take>
    bool bytes_(const Take & take) {
      uint64_t at = 0;
      if (this->total_ <= CHUNK) {  // still in the buffer
        return take(std::string_view(this->buf_.get(), static_cast<size_t>(this->total_)));
      }
      for (;;) {
        const int64_t got =
          this->file_ ? this->file_.pread_at_most(this->buf_.get(), CHUNK, static_cast<size_t>(at)) : -1;
        if (got < 0 || (got != 0 && !take(std::string_view(this->buf_.get(), static_cast<size_t>(got))))) {
          return false;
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
        return true;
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
    bool undecoded_ = false;  // the last pass ended where the encoding does not read
    std::string pointer_;
  };

}  // namespace fast_fs_hash

#endif
