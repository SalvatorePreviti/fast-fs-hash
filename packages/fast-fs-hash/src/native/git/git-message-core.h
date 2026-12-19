/**
 * git-message-core.h — the messages `:/text` and `^{/text}` ask for (object-name.c's get_oid_oneline): `text` is a
 * POSIX extended regular expression, which git has the C library read. On macOS that library is one for all; elsewhere
 * a git may have been built with a regcomp of its own, so only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_MESSAGE_CORE_H
#define _FAST_FS_HASH_GIT_MESSAGE_CORE_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-history-core.h"

#include <algorithm>
#include <string>
#include <string_view>

#ifdef __APPLE__
#  include <regex.h>
#  include <xlocale.h>
#endif

namespace fast_fs_hash {

  /** One `text`, asked of any number of commits. */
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
#ifdef __APPLE__
      this->locale_ = env.characters ? ::newlocale(LC_CTYPE_MASK, env.characters->c_str(), nullptr) : nullptr;
      if (this->isTold_(text)) {
        const Reading reading(this->locale_);
        const int refused = ::regcomp(&this->regex_, std::string(text).c_str(), REG_EXTENDED);
        this->state_ = refused == 0 ? GitFound::YES : GitFound::NONE;
      }
#endif
    }

    ~GitMessagePattern() {
#ifdef __APPLE__
      if (this->state_ == GitFound::YES) {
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
    GitFound find([[maybe_unused]] std::string_view commit) const {
#ifdef __APPLE__
      commit = commit.substr(0, commit.find('\0'));
      const size_t end = commit.find("\n\n");
      bool fits = false;
      if (end != std::string_view::npos) {
        const std::string_view message = commit.substr(end + 2);
        if (!this->isTold_(message)) {
          return GitFound::UNTOLD;
        }
        const Reading reading(this->locale_);
        regmatch_t whole{.rm_so = 0, .rm_eo = static_cast<regoff_t>(message.size())};
        fits = ::regexec(&this->regex_, message.data(), 0, &whole, REG_STARTEND) == 0;
      }
      return fits != this->negative_ ? GitFound::YES : GitFound::NONE;
#else
      return GitFound::UNTOLD;
#endif
    }

   private:
#ifdef __APPLE__
    /** Has this thread read letters as `locale` does, null for C, while it lives: regexec goes by the thread's,
     * whatever regcomp_l was given. */
    class Reading : NonCopyable {
     public:
      explicit Reading(locale_t locale) noexcept : before_(::uselocale(locale == nullptr ? LC_C_LOCALE : locale)) {}
      ~Reading() { ::uselocale(this->before_); }

     private:
      const locale_t before_;
    };

    /** Whether it is known how git reads the letters of `text`: with no locale named it may take the user's own. */
    bool isTold_(std::string_view text) const noexcept {
      return this->locale_ != nullptr || std::ranges::none_of(text, [](char byte) {
               return static_cast<unsigned char>(byte) >= 0x80;
             });
    }

    regex_t regex_{};
    locale_t locale_ = nullptr;
#endif
    GitFound state_ = GitFound::UNTOLD;
    bool negative_ = false;
  };

}  // namespace fast_fs_hash

#endif
