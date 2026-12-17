/**
 * git-config-env.h — the config entries the environment hands git: those GIT_CONFIG_COUNT counts, then those of
 * GIT_CONFIG_PARAMETERS, where `git -c` puts its own for the commands it runs.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_ENV_H
#define _FAST_FS_HASH_GIT_CONFIG_ENV_H

#include <algorithm>
#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** One entry of git's config as `git config --list` gives it: the key, its section and name in lower case, and the
   *  value, none for a key with no `=`. */
  using GitConfigEntry = std::pair<std::string, std::optional<std::string>>;

  /** The environment's entries in git's order, read once for all calls. */
  struct GitConfigEnv {
    std::vector<GitConfigEntry> entries;
    bool refused = false;  // git fails on them whatever it is asked, or their bytes are not known
    bool includes = false;  // one names a file to include
    std::optional<bool> bare;  // core.bare, which here has its say after the repository's own

    void take(std::string key, std::optional<std::string> value) {
      constexpr std::string_view replaced = "\xef\xbf\xbd";  // what Node reads a byte that is not UTF-8 as
      this->refused = this->refused || !lowered_(key) || key.find(replaced) != std::string::npos ||
        (value && value->find(replaced) != std::string::npos);
      this->includes = this->includes || key.starts_with("include.") || key.starts_with("includeif.");
      this->entries.emplace_back(std::move(key), std::move(value));
    }

    /** Takes the entries of GIT_CONFIG_PARAMETERS: each `'key'='value'`, `'key'=` or `'key=value'`, blanks between;
     *  within the quotes `'\''` is a quote and `'\!'` a `!`. */
    void takeParameters(std::string_view text) {
      constexpr std::string_view blank = " \t\n\r";
      size_t at = 0;
      const auto ends = [&] {
        return at == text.size() || blank.find(text[at]) != std::string_view::npos;
      };
      while (at < text.size() && !this->refused) {
        std::string key;
        std::optional<std::string> value;
        bool read = unquoted_(text, at, key);
        if (read && at < text.size() && text[at] == '=') {
          ++at;
          read = ends() || unquoted_(text, at, value.emplace());
        } else if (const size_t equals = key.find('='); equals != std::string::npos) {
          value = key.substr(equals + 1);
          key.resize(equals);
        }
        if (!read || !ends()) {
          this->refused = true;
          return;
        }
        this->take(std::move(key), std::move(value));
        at = std::min(text.find_first_not_of(blank, at), text.size());
      }
    }

   private:
    /** The quoted string at `at`, then past it, into `out`; false when none is there or it does not end. */
    static bool unquoted_(std::string_view text, size_t & at, std::string & out) {
      if (at == text.size() || text[at] != '\'') {
        return false;
      }
      for (;;) {
        const size_t end = text.find('\'', at + 1);
        if (end == std::string_view::npos) {
          return false;
        }
        out.append(text.substr(at + 1, end - at - 1));
        at = end + 1;
        if (at == text.size() || text[at] != '\\') {
          return true;
        }
        if (at + 2 >= text.size() || (text[at + 1] != '\'' && text[at + 1] != '!') || text[at + 2] != '\'') {
          return false;
        }
        out.push_back(text[at + 1]);
        at += 2;
      }
    }

    /** `key` with its section and name in lower case; false where git takes it for no key. */
    static bool lowered_(std::string & key) noexcept {
      const size_t last = key.rfind('.');
      if (last == std::string::npos || last == 0 || last + 1 == key.size()) {
        return false;
      }
      const size_t section = key.find('.');
      for (size_t i = 0; i < key.size(); ++i) {
        char & letter = key[i];
        if (i >= section && i <= last) {  // the subsection is as written
          if (letter == '\n') {
            return false;
          }
          continue;
        }
        letter = static_cast<char>(letter >= 'A' && letter <= 'Z' ? letter + ('a' - 'A') : letter);
        const bool alpha = letter >= 'a' && letter <= 'z';
        if (!alpha && (i == last + 1 || ((letter < '0' || letter > '9') && letter != '-'))) {
          return false;
        }
      }
      return true;
    }
  };

}  // namespace fast_fs_hash

#endif
