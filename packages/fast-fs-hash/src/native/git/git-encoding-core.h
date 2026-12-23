/**
 * git-encoding-core.h — text of one encoding made another's as git does it (utf8.c's reencode_string_len).
 */

#ifndef _FAST_FS_HASH_GIT_ENCODING_CORE_H
#define _FAST_FS_HASH_GIT_ENCODING_CORE_H

#include "core/NonCopyable.h"
#include "core/glob.h"

#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <string_view>

#ifndef _WIN32
#  include <iconv.h>
#endif

namespace fast_fs_hash {

  /** What became of bytes in an encoding. */
  enum class GitDecoded : uint8_t {
    TEXT,
    NONE,  // they do not read as it: git takes them as they are
    UNKNOWN,  // no memory, or on Windows no iconv
  };

  inline bool git_same_name_(std::string_view left, std::string_view right) noexcept {
    return left.size() == right.size() && watch_equal_n(left.data(), right.data(), left.size(), true);
  }

  /** What `encoding` has after "utf" and a dash there or not; none where it is no such name. */
  inline std::optional<std::string_view> git_after_utf_(std::string_view encoding) noexcept {
    if (encoding.size() < 3 || !watch_equal_n(encoding.data(), "utf", 3, true)) {
      return std::nullopt;
    }
    return encoding.substr(encoding.size() > 3 && encoding[3] == '-' ? 4 : 3);
  }

  /** Whether `encoding` is UTF-`rest`, its dash there or not. */
  inline bool git_is_utf_(std::string_view encoding, std::string_view rest) noexcept {
    const auto after = git_after_utf_(encoding);
    return after && git_same_name_(*after, rest);
  }

  inline bool git_is_utf8_name_(std::string_view encoding) noexcept { return git_is_utf_(encoding, "8"); }

  /** Whether git takes two encodings for one, and so converts nothing (utf8.c's same_encoding). */
  inline bool git_same_encoding_(std::string_view left, std::string_view right) noexcept {
    const auto after = git_after_utf_(left);
    return (after && git_is_utf_(right, *after)) || git_same_name_(left, right);
  }

  /** Makes texts of the encoding `from` ones of `to`, any number of them, as git does: by the system's iconv, but for
   *  ISO-8859-1 to UTF-8, which needs none and is the one that is frequent. */
  class GitConverter : NonCopyable {
   public:
    GitConverter(std::string_view to, std::string_view from) : simple_(git_is_utf8_name_(to) && isLatin1_(from)) {
#ifndef _WIN32
      if (this->simple_) {
        return;
      }
      // git's own names, and those whose mark the system's iconv leaves out (musl's), for which git built there has its
      // own (ICONV_OMITS_BOM)
      if (git_is_utf_(to, "16le-bom")) {
        to = "UTF-16LE";
        this->mark_ = {"\xFF\xFE", 2};
      } else if (git_is_utf_(to, "16be-bom") || (git_is_utf_(to, "16") && unmarked_())) {
        to = "UTF-16BE";
        this->mark_ = {"\xFE\xFF", 2};
      } else if (git_is_utf_(to, "32") && unmarked_()) {
        to = "UTF-32BE";
        this->mark_ = {"\0\0\xFE\xFF", 4};
      }
      if (git_is_utf_(from, "16le-bom")) {
        from = "UTF-16";
      }
      this->converter_ = ::iconv_open(std::string(to).c_str(), std::string(from).c_str());
      if (this->converter_ == failed_()) {
        this->converter_ = ::iconv_open(official_(to).c_str(), official_(from).c_str());
      }
#endif
    }

    ~GitConverter() {
#ifndef _WIN32
      if (this->converter_ != failed_()) {
        ::iconv_close(this->converter_);
      }
#endif
    }

    /** The mark git starts a text of the encoding with, which convert() leaves out; empty where there is none, or the
     *  system's iconv writes it. */
    std::string_view mark() const noexcept { return this->mark_; }

    /** The `size` bytes of `text`: `bytes` in the other encoding. */
    GitDecoded convert(std::string_view bytes, std::unique_ptr<char[]> & text, size_t & size) {
      if (this->simple_) {
        return widen_(bytes, text, size);
      }
#ifdef _WIN32
      return GitDecoded::UNKNOWN;
#else
      if (this->converter_ == failed_()) {
        return GitDecoded::NONE;
      }
      if (bytes.size() > (SIZE_MAX - 32) / 2) {
        return GitDecoded::UNKNOWN;  // no memory holds its room
      }
      // One call takes them all, and starts over where the text outgrows its room: a call that ends elsewhere may lose
      // the state it had reached (macOS). Most make two bytes of one at most; a Thai letter of one byte is three
      for (size_t room = (bytes.size() * 2) + 32;; room *= 2) {
        text.reset();
        text.reset(new (std::nothrow) char[room]);
        if (!text) {
          return GitDecoded::UNKNOWN;
        }
        // iconv takes what it only reads as char *
        // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
        char * in = const_cast<char *>(bytes.data());
        size_t left = bytes.size();
        char * out = text.get();
        size_t free = room;
        ::iconv(this->converter_, nullptr, nullptr, nullptr, nullptr);
        if (::iconv(this->converter_, &in, &left, &out, &free) != static_cast<size_t>(-1)) {
          size = room - free;
          return GitDecoded::TEXT;
        }
        if (errno != E2BIG) {
          return GitDecoded::NONE;
        }
        if (room > SIZE_MAX / 2) {
          return GitDecoded::UNKNOWN;
        }
      }
#endif
    }

   private:
    static bool isLatin1_(std::string_view encoding) noexcept {
      return git_same_encoding_(encoding, "iso-8859-1") || git_same_encoding_(encoding, "iso8859-1") ||
        git_same_encoding_(encoding, "latin1") || git_same_encoding_(encoding, "latin-1");
    }

    static GitDecoded widen_(std::string_view bytes, std::unique_ptr<char[]> & text, size_t & size) {
      if (bytes.size() > SIZE_MAX / 2) {
        return GitDecoded::UNKNOWN;
      }
      text.reset(new (std::nothrow) char[bytes.size() * 2]);
      if (!text) {
        return GitDecoded::UNKNOWN;
      }
      size = 0;
      for (const char c : bytes) {
        const auto byte = static_cast<uint8_t>(c);
        if (byte >= 0x80) {
          text[size++] = static_cast<char>(0xC0U | (byte >> 6U));
        }
        text[size++] = byte < 0x80 ? c : static_cast<char>(0x80U | (byte & 0x3FU));
      }
      return GitDecoded::TEXT;
    }

#ifndef _WIN32
    static iconv_t failed_() noexcept {
      // NOLINTNEXTLINE(performance-no-int-to-ptr,cppcoreguidelines-pro-type-cstyle-cast): iconv_open's failure
      return (iconv_t)-1;
    }

    /** Whether the system's iconv writes no mark in UTF-16; nor in UTF-32 then. */
    static bool unmarked_() {
      static const bool unmarked = [] {
        std::unique_ptr<char[]> text;
        size_t size = 0;
        GitConverter plain;
        plain.converter_ = ::iconv_open("UTF-16", "UTF-8");
        return plain.convert("a", text, size) == GitDecoded::TEXT && size == 2;
      }();
      return unmarked;
    }

    GitConverter() : simple_(false) {}

    /** The spelling git asks for where a system has not the one given. */
    static std::string official_(std::string_view encoding) {
      return std::string(
        git_is_utf8_name_(encoding)                 ? "UTF-8"
          : git_same_encoding_(encoding, "latin-1") ? "ISO-8859-1"
                                                    : encoding
      );
    }

    iconv_t converter_ = failed_();
#endif
    std::string_view mark_;
    const bool simple_;
  };

}  // namespace fast_fs_hash

#endif
