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

// Where git is built with the C library's regex: macOS, and Linux with glibc, which alone there has the REG_STARTEND
// git asks for. With musl and on Windows it is built with the engine it brings (NO_REGEX).
#if defined(__APPLE__) || defined(__GLIBC__)
#  define FFSH_GIT_SYSTEM_REGEX
#  include <cerrno>
#  include <clocale>
#  include <regex.h>
#  ifdef __APPLE__
#    include <xlocale.h>
#  endif
#endif

namespace fast_fs_hash {

  /** One `text`, asked of any number of commits: one with no special character is found as bytes, whatever git reads it
   *  by (object-name.c's get_oid_oneline). */
  class GitMessagePattern : NonCopyable {
   public:
    GitMessagePattern(std::string_view text, [[maybe_unused]] const GitEnv & env) {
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
      const bool plain = !text.empty() && text.find_first_of("^$.[]|()*+?{}\\") == std::string_view::npos;
      this->plain_ = plain && (BYTES || isAscii_(text));
      this->text_ = text;
#ifdef FFSH_GIT_SYSTEM_REGEX
      this->setLocale_(env.characters);
      if (this->locale_ == nullptr || (!this->known_ && !isAscii_(text)) || isHeavy_(text)) {
        return;
      }
      const Reading reading(this->locale_);
      this->compiled_ = ::regcomp(&this->regex_, this->text_.c_str(), REG_EXTENDED) == 0;
      this->state_ = this->compiled_ ? GitFound::YES : GitFound::NONE;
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
    GitFound find(std::string_view commit) const {
      commit = commit.substr(0, commit.find('\0'));
      const size_t end = commit.find("\n\n");
      bool fits = false;
      if (end != std::string_view::npos) {
        const std::string_view message = commit.substr(end + 2);
        if (this->plain_ && (BYTES || isAscii_(message))) {
          fits = message.find(this->text_) != std::string_view::npos;
        } else {
#ifdef FFSH_GIT_SYSTEM_REGEX
          if ((!this->known_ && !isAscii_(message)) || message.size() > std::numeric_limits<regoff_t>::max()) {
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

    static bool isAscii_(std::string_view text) noexcept {
      return std::ranges::none_of(text, [](char byte) {
        return static_cast<unsigned char>(byte) >= 0x80;
      });
    }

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

    /** The locale git's setlocale has for `name`. With none of that name git stays in C; but on macOS one whose gettext
     * is GNU's, as Homebrew's, takes the user's own there, which is not known here. */
    void setLocale_(const std::optional<std::string> & name) noexcept {
      errno = 0;
      this->locale_ = name ? ::newlocale(LC_CTYPE_MASK, name->c_str(), nullptr) : nullptr;
      this->known_ = this->locale_ != nullptr;
      if (!name || (!this->known_ && errno != ENOMEM)) {
        this->locale_ = ::newlocale(LC_CTYPE_MASK, "C", nullptr);
#  ifdef __GLIBC__
        this->known_ = true;
#  endif
      }
    }

    /** Whether the library may take all memory, or all of the stack, to read `text`: a repeat of a repeat is written
     * out, and glibc goes into each group by a call. */
    static bool isHeavy_(std::string_view text) noexcept {
      return std::ranges::count(text, '{') > 1 || std::ranges::count(text, '(') > 100;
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
