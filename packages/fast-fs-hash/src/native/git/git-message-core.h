/**
 * git-message-core.h — the messages `:/text` and `^{/text}` ask for: `text` is a POSIX extended regular expression.
 */

#ifndef _FAST_FS_HASH_GIT_MESSAGE_CORE_H
#define _FAST_FS_HASH_GIT_MESSAGE_CORE_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-history-core.h"

#include <algorithm>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

// Where git is built with the C library's regex: macOS, and Linux with glibc, which alone there has the REG_STARTEND
// git asks for. With musl and on Windows it is built with the engine it brings (NO_REGEX).
#if defined(__APPLE__) || defined(__GLIBC__)
#  define FFSH_GIT_SYSTEM_REGEX
#  include <cerrno>
#  include <clocale>
#  include <cwchar>
#  include <regex.h>
#  ifdef __APPLE__
#    include <xlocale.h>
#  endif
#endif

namespace fast_fs_hash {

#ifdef FFSH_GIT_SYSTEM_REGEX
  /** The locale git's setlocale has for `name`, the caller's to free; null: no memory. With none of that name git stays
   *  in C; but on macOS one whose gettext is GNU's, as Homebrew's, takes the user's own there: not `known` here. */
  inline locale_t git_locale_(const std::optional<std::string> & name, bool & known) noexcept {
    errno = 0;
    const locale_t named = name ? ::newlocale(LC_CTYPE_MASK, name->c_str(), nullptr) : nullptr;
    known = named != nullptr;
    if (known || (name && errno == ENOMEM)) {
      return named;
    }
#  ifdef __GLIBC__
    known = true;
#  endif
    return ::newlocale(LC_CTYPE_MASK, "C", nullptr);
  }
#endif

  /** One `text`, asked of any number of commits: one with no special character is found as bytes, whatever git reads it
   *  by (object-name.c's get_oid_oneline). */
  class GitMessagePattern : NonCopyable {
   public:
    GitMessagePattern(std::string_view text, [[maybe_unused]] const GitEnv & env) {
      if (text.find('\0') != std::string_view::npos) {
        this->state_ = GitFound::NONE;  // git cannot be asked it, and none of its messages holds one
        return;
      }
      if (text.starts_with('!')) {
        text.remove_prefix(1);
        this->negative_ = text.starts_with('-');
        if (this->negative_) {
          text.remove_prefix(1);
        } else if (!text.starts_with('!')) {
          this->state_ = GitFound::NONE;  // kept for later by git
          return;
        }
      }
      // Read as bytes, an empty text fits every message, as the empty expression does in git's engine
      const bool plain = (BYTES || !text.empty()) && text.find_first_of("^$.[]|()*+?{}\\") == std::string_view::npos;
      this->plain_ = plain && (BYTES || git_is_ascii_(text));
      this->text_ = text;
#ifdef FFSH_GIT_SYSTEM_REGEX
      this->locale_ = git_locale_(env.characters, this->known_);
      this->state_ = this->plain_ ? GitFound::YES : this->compile_();
#else
      this->state_ = this->plain_ ? GitFound::YES : GitFound::UNTOLD;
#endif
    }

    ~GitMessagePattern() {
#ifdef FFSH_GIT_SYSTEM_REGEX
      if (this->compiled_) {
        ::regfree(&this->regex_);
      }
      if (this->locale_ != nullptr) {
        ::freelocale(this->locale_);
      }
#endif
    }

    /** YES: to be asked of commits; NONE: git refuses the text; UNTOLD: only git can tell. */
    GitFound state() const noexcept { return this->state_; }

    /** Whether the commit of object text `commit` is one asked for; only where state() is YES. */
    GitFound find(std::string_view commit) {
      commit = commit.substr(0, commit.find('\0'));
      const size_t end = commit.find("\n\n");
      bool fits = false;
      if (end != std::string_view::npos) {
        const std::string_view message = commit.substr(end + 2);
        if (this->plain_ && (BYTES || git_is_ascii_(message))) {
          fits = message.find(this->text_) != std::string_view::npos;
        } else {
#ifdef FFSH_GIT_SYSTEM_REGEX
          if (
            (!this->known_ && !git_is_ascii_(message)) || message.size() > std::numeric_limits<regoff_t>::max() ||
            (!this->compiled_ && this->compile_() != GitFound::YES)
          ) {
            return GitFound::UNTOLD;
          }
          const Reading reading(this->locale_);
          regmatch_t whole{.rm_so = 0, .rm_eo = static_cast<regoff_t>(message.size())};
          fits = ::regexec(&this->regex_, message.data(), 0, &whole, REG_STARTEND) == 0;
#else
          return GitFound::UNTOLD;
#endif
        }
      }
      return fits != this->negative_ ? GitFound::YES : GitFound::NONE;
    }

   private:
    /** Whether git is built here with the engine it brings, which reads each byte as a letter (NO_MBSUPPORT). */
#if defined(_WIN32) || (defined(__linux__) && !defined(__GLIBC__))
    static constexpr bool BYTES = true;
#else
    static constexpr bool BYTES = false;
#endif

#ifdef FFSH_GIT_SYSTEM_REGEX
    /** Has this thread read letters as `locale` does while it lives: regexec goes by the thread's, whatever macOS's
     *  regcomp_l was given, which glibc has not. */
    class Reading : NonCopyable {
     public:
      explicit Reading(locale_t locale) noexcept : before_(::uselocale(locale)) {}
      ~Reading() { ::uselocale(this->before_); }

     private:
      const locale_t before_;
    };

    /** Reads text_ for regexec; NONE where git refuses it. */
    GitFound compile_() {
      if (this->locale_ == nullptr || (!this->known_ && !git_is_ascii_(this->text_))) {
        return GitFound::UNTOLD;
      }
      const Reading reading(this->locale_);
      if (isHeavy_(this->text_)) {
        return GitFound::UNTOLD;
      }
      this->compiled_ = ::regcomp(&this->regex_, this->text_.c_str(), REG_EXTENDED) == 0;
      return this->compiled_ ? GitFound::YES : GitFound::NONE;
    }

    /** The size of what the library builds of a text or a part of it. */
    struct Weight {
      uint32_t places = 0;  // what stands for a byte of a message, or for a group
      uint32_t signs = 0;  // what repeats, joins or groups them: up to each pair of these is written out

      void add(const Weight & other) noexcept {
        this->places = std::min(this->places + other.places, MOST);
        this->signs = std::min(this->signs + other.signs, MOST);
      }
      void repeat(uint32_t times) noexcept {
        this->places = std::min(this->places * times, MOST);
        this->signs = std::min((this->signs * times) + std::max(times, 2U), MOST);
      }

     private:
      static constexpr uint32_t MOST = 1U << 20;  // times TIMES_MAX, still 32 bits
    };
    static constexpr uint32_t TIMES_MAX = 1U << 10;

    /** Whether the library may take much memory, time or stack to read `text`: macOS's takes up to 12 MiB and 5 ms
     * within these limits, and calls itself once for each place, on a thread whose stack is 256 KiB. `text` is read by
     * the letters of the thread's locale. */
    static bool isHeavy_(std::string_view text) {
      static constexpr uint32_t PLACES_MAX = 1024;
      static constexpr uint32_t SIGNS_MAX = 300;
      if (text.size() > PLACES_MAX) {
        return true;
      }
      std::vector<Weight> open;  // what stands before each group not closed yet
      Weight all;
      Weight last;  // what a repeat now met repeats
      const auto next = [&](const Weight & weight) {
        all.add(last);
        last = weight;
      };
      const auto close = [&] {
        next(Weight{});
        last = {.places = all.places + 1, .signs = all.signs + 1};
        all = open.back();
        open.pop_back();
      };
      for (size_t i = 0; i < text.size(); ++i) {
        const char sign = text[i];
        if (sign == '(') {
          next(Weight{});
          open.push_back(std::exchange(all, Weight{}));
        } else if (sign == ')' && !open.empty()) {
          close();
        } else if (sign == '|') {
          next({.places = 0, .signs = 1});
          next(Weight{});
        } else if (sign == '?') {
          last.repeat(1);
        } else if (sign == '*' || sign == '+') {
          last.repeat(2);  // one that is there and one that may repeat, each repeated by another about it
        } else if (sign == '{') {
          last.repeat(timesOf_(text.substr(i + 1)));
        } else {
          const size_t end = std::min(i + atomSize_(text.substr(i)), text.size());
          next({.places = static_cast<uint32_t>(end - i), .signs = 0});
          i = end - 1;
        }
      }
      while (!open.empty()) {
        close();
      }
      next(Weight{});
      return all.places > PLACES_MAX || all.signs > SIGNS_MAX;
    }

    /** How often what follows a `{` has the part before it written out: `n}`, `n,}`, `n,m}` or `,m}`. */
    static uint32_t timesOf_(std::string_view text) noexcept {
      uint32_t most = 1;
      uint32_t number = 0;
      bool open = false;  // the last number is none
      for (const char byte : text) {
        if (byte == ',') {
          open = true;
          number = 0;
        } else if (byte >= '0' && byte <= '9') {
          open = false;
          number = std::min((number * 10) + static_cast<uint32_t>(byte - '0'), TIMES_MAX - 1);
          most = std::max(most, number);
        } else {
          break;
        }
      }
      return most + (open ? 1 : 0);
    }

    /** The bytes of the letter `text` starts with, by the thread's locale: in one of two bytes as Shift JIS, the second
     *  may be one that stands for something else alone. 1 for none the locale reads. */
    static size_t letterSize_(std::string_view text) noexcept {
      std::mbstate_t state{};
      const size_t size = std::mbrlen(text.data(), text.size(), &state);
      return size == 0 || size > text.size() ? 1 : size;
    }

    /** The bytes of the character `text` starts with: an escaped one, a class in brackets, or any other. */
    static size_t atomSize_(std::string_view text) noexcept {
      if (text[0] != '[') {
        return text[0] == '\\' ? 1 + letterSize_(text.substr(1)) : letterSize_(text);
      }
      size_t at = text.substr(1).starts_with('^') ? 2 : 1;
      at += text.substr(at).starts_with(']') ? 1 : 0;  // there it stands for itself
      for (; at < text.size() && text[at] != ']'; at += letterSize_(text.substr(at))) {
        const std::string_view inner = text.substr(at);
        if (inner.starts_with("[:") || inner.starts_with("[.") || inner.starts_with("[=")) {
          const char end[] = {inner[1], ']', '\0'};
          const size_t closed = inner.find(end, 2);
          at += closed == std::string_view::npos ? 0 : closed + 1;
        }
      }
      return at + 1;
    }

    regex_t regex_{};
    locale_t locale_ = nullptr;
    bool known_ = false;
    bool compiled_ = false;
#endif
    std::string text_;
    GitFound state_ = GitFound::UNTOLD;
    bool plain_ = false;
    bool negative_ = false;
  };

}  // namespace fast_fs_hash

#endif
