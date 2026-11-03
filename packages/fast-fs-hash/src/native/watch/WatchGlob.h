#ifndef _FAST_FS_HASH_WATCH_GLOB_H
#define _FAST_FS_HASH_WATCH_GLOB_H

#include "../includes.h"
#include <string>
#include <vector>

// Vendored BSD-licensed git/rsync-style matcher (deps/wildmatch). Correct,
// battle-tested `**`/globstar + `[...]` semantics, identical on every OS —
// far safer than a hand-rolled matcher and avoids std::regex bloat.
#include "wildmatch.h"

namespace fast_fs_hash {

  /** gitignore-style flags: `**` crosses `/`, a single `*` does not.
   *  No WM_PERIOD — a leading `*` should match dotfiles (gitignore semantics). */
  static constexpr int WATCH_GLOB_FLAGS = WM_PATHNAME | WM_WILDSTAR;

  /** Match a glob `pat` against a forward-slash path `str`. */
  FSH_FORCE_INLINE bool glob_match(const char * pat, const char * str) noexcept {
    return ::wildmatch(pat, str, WATCH_GLOB_FLAGS) == WM_MATCH;
  }

  /**
   * Ignore ruleset: absolute path prefixes (also prune the tree) + glob strings.
   * Prefixes match the absolute path; globs match the root-relative path via
   * wildmatch. RegExp rules are handled in JS on delivered events.
   */
  struct IgnoreSet : NonCopyable {
    std::vector<std::string> prefixes;  // absolute, forward-slash normalized
    std::vector<std::string> globs;

    bool matches(const char * absPath, size_t absLen, const char * relPath) const noexcept {
      for (const auto & pre : this->prefixes) {
        const size_t pl = pre.size();
        if (absLen >= pl && memcmp(absPath, pre.data(), pl) == 0 && (absLen == pl || absPath[pl] == '/')) {
          return true;
        }
      }
      for (const auto & g : this->globs) {
        if (glob_match(g.c_str(), relPath)) {
          return true;
        }
      }
      return false;
    }

    FSH_FORCE_INLINE bool empty() const noexcept { return this->prefixes.empty() && this->globs.empty(); }
  };

}  // namespace fast_fs_hash

#endif
