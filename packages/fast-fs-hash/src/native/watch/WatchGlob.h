#ifndef _FAST_FS_HASH_WATCH_GLOB_H
#define _FAST_FS_HASH_WATCH_GLOB_H

#include "../includes.h"
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <utility>
#include <vector>

// Vendored BSD-licensed fnmatch-style matcher (deps/wildmatch): with the parse rules below it gives git's
// gitignore results (probed against `git ls-files -o --exclude-standard`).
#include "wildmatch.h"

namespace fast_fs_hash {

  /** `*` and `?` never cross `/`, `**` between slashes does. No WM_PERIOD: a leading `*` matches dotfiles. */
  static constexpr int WATCH_GLOB_FLAGS = WM_PATHNAME | WM_WILDSTAR;

  /** Whether two strings are equal ignoring ASCII case, as git's core.ignoreCase compares. */
  inline bool watch_equal_fold(const char * a, const char * b) noexcept {
    for (;; ++a, ++b) {
      const unsigned char x = static_cast<unsigned char>(*a);
      const unsigned char y = static_cast<unsigned char>(*b);
      if (x != y) {
        const unsigned char lx = x >= 'A' && x <= 'Z' ? static_cast<unsigned char>(x | 0x20) : x;
        const unsigned char ly = y >= 'A' && y <= 'Z' ? static_cast<unsigned char>(y | 0x20) : y;
        if (lx != ly) {
          return false;
        }
      } else if (x == 0) {
        return true;
      }
    }
  }

  /** One gitignore(5) pattern, parsed. */
  struct IgnorePattern {
    std::string glob;  // matched against the path relative to the rules' base folder
    bool negated = false;  // `!`: a path it matches is kept
    bool dirOnly = false;  // a trailing `/`: matches folders only
    bool anchored = false;  // a `/` before the end: matched against the whole relative path, else its last name
    bool literal = false;  // no wildcard nor escape: compared, not matched
  };

  /** One source's gitignore(5) lines, the last match deciding, each path matched relative to the rules' base folder. */
  struct IgnoreRules {
    std::vector<IgnorePattern> patterns;
    bool hasDirOnly = false;
    bool hasAnchored = false;

    /** Parse one gitignore line as git does: blank and `#` lines, a lone `!` and a line ending in an unescaped `\\`
     *  (it never matches) add nothing; trailing spaces are dropped unless escaped; a `**` not between slashes is a
     *  plain `*`. */
    void add(const std::string & line) {
      size_t end = 0;  // past the last character that is not an unescaped trailing space
      for (size_t i = 0; i < line.size(); ++i) {
        if (line[i] == '\\') {
          if (++i == line.size()) {
            return;
          }
          end = i + 1;
        } else if (line[i] != ' ') {
          end = i + 1;
        }
      }
      size_t at = 0;
      if (end == 0 || line[0] == '#') {
        return;
      }
      IgnorePattern p;
      if (line[0] == '!') {
        p.negated = true;
        at = 1;
      }
      if (end > at && line[end - 1] == '/') {
        p.dirOnly = true;
        --end;
      }
      if (end <= at) {
        return;
      }
      const char * s = line.data() + at;
      const size_t n = end - at;
      std::string norm;
      norm.reserve(n);
      bool literal = true;
      for (size_t i = 0; i < n;) {
        const char c = s[i];
        if (c == '\\' && i + 1 < n) {
          norm.append(s + i, 2);
          i += 2;
          literal = false;
        } else if (c == '*') {
          size_t j = i;
          while (j < n && s[j] == '*') {
            ++j;
          }
          const bool bounded = (i == 0 || s[i - 1] == '/') && (j == n || s[j] == '/');
          norm.append(j - i >= 2 && bounded ? "**" : "*");
          i = j;
          literal = false;
        } else {
          literal = literal && c != '?' && c != '[';
          norm.push_back(c);
          ++i;
        }
      }
      p.literal = literal;
      if (norm[0] == '/') {
        p.glob = norm.substr(1);
        p.anchored = true;
      } else {
        p.anchored = norm.find('/') != std::string::npos;
        p.glob = std::move(norm);
      }
      this->hasDirOnly = this->hasDirOnly || p.dirOnly;
      this->hasAnchored = this->hasAnchored || p.anchored;
      this->patterns.push_back(std::move(p));
    }

    /** The last pattern matching this one path decides it: +1 ignored, -1 kept by a negation, 0 none matched.
     *  `rel`: the path relative to the rules' base folder; `fold`: ignoring ASCII case. */
    int verdict(const char * rel, bool isDir, bool fold = false) const noexcept {
      const char * name = nullptr;
      for (size_t i = this->patterns.size(); i-- > 0;) {
        const IgnorePattern & p = this->patterns[i];
        if (p.dirOnly && !isDir) {
          continue;
        }
        const char * subject = rel;
        if (!p.anchored) {
          if (!name) {
            const char * slash = strrchr(rel, '/');
            name = slash ? slash + 1 : rel;
          }
          subject = name;
        }
        if (
          p.literal
            ? (fold ? watch_equal_fold(p.glob.c_str(), subject) : strcmp(p.glob.c_str(), subject) == 0)
            : ::wildmatch(p.glob.c_str(), subject, fold ? WATCH_GLOB_FLAGS | WM_CASEFOLD : WATCH_GLOB_FLAGS) == WM_MATCH
        ) {
          return p.negated ? -1 : 1;
        }
      }
      return 0;
    }

    FSH_FORCE_INLINE bool empty() const noexcept { return this->patterns.empty(); }
  };

  /** One git ignore file in a path's chain: its rules (null: none, still marking a work tree; held, so a file the
   *  cache forgets meanwhile stays readable) match a path from `base` (its folder's length + 1); `top`: the length of
   *  its work tree's top folder; `fold`: that tree's core.ignoreCase. */
  struct GitFrame {
    std::shared_ptr<const IgnoreRules> rules;
    uint32_t base;
    uint32_t top;
    bool fold;
  };

  class GitIgnoreCache;

  /** IgnoreSet::depth when no limit is set. */
  static constexpr uint32_t WATCH_NO_DEPTH = UINT32_MAX;

  /** Whether `rel`, a path below a root, lies more than `depth` folders down. */
  FSH_FORCE_INLINE bool watch_deeper_than_(const char * rel, uint32_t depth) noexcept {
    uint32_t slashes = 0;
    for (; *rel != '\0'; ++rel) {
      if (*rel == '/' && ++slashes > depth) {
        return true;
      }
    }
    return false;
  }

  /** What a watcher ignores: absolute `prefixes`, then four rule levels, the highest matching deciding: final and user
   *  rules as a .gitignore at each covering root (`bases`, outermost first), its work tree's git files, the defaults.
   *  An ignored folder hides all under it; no folder above a root hides the root (a listed path wins). */
  struct IgnoreSet : NonCopyable {
    std::vector<std::string> prefixes;  // absolute, forward-slash normalized
    std::pair<uint64_t, uint64_t> folder{0, 0};  // a folder a walk following links never enters, by (dev, ino)
    IgnoreRules finalRules;  // relative `ignore` entries, `.git`: any root's match ignores, nothing re-includes
    uint32_t depth = WATCH_NO_DEPTH;  // folders below the innermost root kept, final as finalRules
    IgnoreRules userRules;  // ignoreRules: the innermost root's match first
    IgnoreRules defaultRules;  // node_modules: only where no rule above matched, outside every work tree
    std::shared_ptr<GitIgnoreCache> git;  // git's files, between userRules and defaultRules; null: not read

    void copyRulesFrom(const IgnoreSet & other) {
      this->finalRules = other.finalRules;
      this->depth = other.depth;
      this->userRules = other.userRules;
      this->defaultRules = other.defaultRules;
      this->git = other.git;
    }

    FSH_FORCE_INLINE bool hasRules() const noexcept {
      return this->git || !this->finalRules.empty() || !this->userRules.empty() || !this->defaultRules.empty() ||
        this->depth != WATCH_NO_DEPTH;
    }

    /** Whether a folder-only pattern may decide a path judged with these git frames. */
    FSH_FORCE_INLINE bool hasDirOnly(const GitFrame * git, size_t gn) const noexcept {
      if (this->finalRules.hasDirOnly || this->userRules.hasDirOnly || this->defaultRules.hasDirOnly) {
        return true;
      }
      for (size_t k = 0; k < gn; ++k) {
        if (git[k].rules && git[k].rules->hasDirOnly) {
          return true;
        }
      }
      return false;
    }

    /** Whether a path's verdict depends on which root it is relative to: else the innermost base alone decides. */
    FSH_FORCE_INLINE bool hasAnchored() const noexcept {
      return this->finalRules.hasAnchored || this->userRules.hasAnchored || this->defaultRules.hasAnchored;
    }

    bool prefixMatches(const char * absPath, size_t absLen) const noexcept {
      for (const auto & pre : this->prefixes) {
        const size_t pl = pre.size();
        if (absLen >= pl && memcmp(absPath, pre.data(), pl) == 0 && (absLen == pl || absPath[pl] == '/')) {
          return true;
        }
      }
      return false;
    }

    /** The rules' verdict on one path, its folders above taken as kept; `n` ≥ 1; `git`: the frames of its own work
     *  tree that judge it (none: outside every work tree). */
    bool ruled(
      const char * path, const uint32_t * bases, size_t n, const GitFrame * git, size_t gn, bool isDir
    ) const noexcept {
      // Judged from the innermost root only: a nested root keeps its own levels.
      if (this->depth != WATCH_NO_DEPTH && watch_deeper_than_(path + bases[n - 1], this->depth)) [[unlikely]] {
        return true;
      }
      if (!this->hasAnchored()) {
        bases += n - 1;  // a name matches alike under every root
        n = 1;
      }
      for (size_t i = 0; i < n; ++i) {
        if (this->finalRules.verdict(path + bases[i], isDir) > 0) {
          return true;
        }
      }
      const bool fold = gn != 0 && git[gn - 1].fold;  // a work tree's core.ignoreCase folds git's lines and -x's
      for (size_t i = n; i-- > 0;) {
        const int v = this->userRules.verdict(path + bases[i], isDir, fold);
        if (v != 0) {
          return v > 0;
        }
      }
      for (size_t k = gn; k-- > 0;) {
        const int v = git[k].rules ? git[k].rules->verdict(path + git[k].base, isDir, fold) : 0;
        if (v != 0) {
          return v > 0;
        }
      }
      return gn == 0 && this->defaultRules.verdict(path + bases[n - 1], isDir) > 0;
    }

    /** A walk's entry, its folders above already kept (a walk never enters an ignored one); `n` 0: under no root;
     *  `git`: its folder's frames. */
    bool entryIgnored(
      const char * absPath, size_t absLen, const uint32_t * bases, size_t n, const GitFrame * git, size_t gn, bool isDir
    ) const noexcept {
      return this->prefixMatches(absPath, absLen) || (n != 0 && this->ruled(absPath, bases, n, git, gn, isDir));
    }

    /** entryIgnored before the entry's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only pattern
     *  decides (ask entryIgnored again with the kind). */
    int entryIgnoredAnyKind(
      const char * absPath, size_t absLen, const uint32_t * bases, size_t n, const GitFrame * git, size_t gn
    ) const noexcept {
      const bool asFile = this->entryIgnored(absPath, absLen, bases, n, git, gn, false);
      if (!this->hasDirOnly(git, gn)) {
        return asFile;
      }
      return asFile == this->entryIgnored(absPath, absLen, bases, n, git, gn, true) ? asFile : -1;
    }

    /** Whether `path`, or a folder above it longer than `fromLen`, is ruled ignored, each by the root bases and the git
     *  frames of its own work tree above it (a walk from the root `fromLen` long prunes there). */
    bool prunedBelow(
      const char * path,
      size_t len,
      size_t fromLen,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gn,
      bool isDir
    ) const {
      std::string folder;
      for (size_t i = fromLen + 1; i <= len; ++i) {
        if (i != len && path[i] != '/') {
          continue;
        }
        size_t m = n;
        while (m != 0 && bases[m - 1] > i) {
          --m;  // a root as long as the folder or longer is not above it
        }
        // Its work tree's frames: the innermost top above it, each of that tree's files above it.
        size_t hi = gn;
        while (hi != 0 && (git[hi - 1].base > i || git[hi - 1].top >= i)) {
          --hi;
        }
        size_t lo = hi;
        while (lo != 0 && git[lo - 1].top == git[hi - 1].top) {
          --lo;
        }
        if (m == 0) {
          continue;
        }
        if (i == len) {
          return this->ruled(path, bases, m, git + lo, hi - lo, isDir);
        }
        folder.assign(path, i);
        if (this->ruled(folder.c_str(), bases, m, git + lo, hi - lo, true)) {
          return true;
        }
      }
      return false;
    }

    /** Any path: ignored when a prefix holds it, or it or a folder between its innermost root and it is ruled
     *  ignored; `isRoot`: it is itself a root (the rules never drop one). */
    bool pathIgnored(
      const char * absPath,
      size_t absLen,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gn,
      bool isRoot,
      bool isDir
    ) const {
      if (this->prefixMatches(absPath, absLen)) {
        return true;
      }
      return n != 0 && !isRoot && this->hasRules() &&
        this->prunedBelow(absPath, absLen, bases[n - 1] - 1, bases, n, git, gn, isDir);
    }

    /** pathIgnored before the path's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only pattern
     *  decides (ask pathIgnored again with the kind). */
    int pathIgnoredAnyKind(
      const char * absPath,
      size_t absLen,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gn,
      bool isRoot
    ) const {
      const bool asFile = this->pathIgnored(absPath, absLen, bases, n, git, gn, isRoot, false);
      if (!this->hasDirOnly(git, gn)) {
        return asFile;
      }
      return asFile == this->pathIgnored(absPath, absLen, bases, n, git, gn, isRoot, true) ? asFile : -1;
    }

    FSH_FORCE_INLINE bool empty() const noexcept { return this->prefixes.empty() && !this->hasRules(); }
  };

  /** The roots strictly above a path as ignore bases, outermost first, and whether the path is itself a root. */
  struct IgnoreBases {
    std::vector<uint32_t> at;
    bool isRoot = false;
  };

  /** The root `r`, when it is `path` or above it, added to `out`. */
  inline void watch_ignore_base(const std::string & r, const char * path, size_t len, IgnoreBases & out) {
    const size_t rl = r.size();
    if (len < rl || memcmp(path, r.data(), rl) != 0) {
      return;
    }
    if (len == rl) {
      out.isRoot = true;
    } else if (r.back() == '/') {
      out.at.push_back(static_cast<uint32_t>(rl));
    } else if (path[rl] == '/') {
      out.at.push_back(static_cast<uint32_t>(rl + 1));
    }
  }

  /** `path`'s bases among `roots` (sorted, so outermost first) into `out`. */
  inline void watch_ignore_bases(
    const std::vector<std::string> & roots, const char * path, size_t len, IgnoreBases & out
  ) {
    out.at.clear();
    out.isRoot = false;
    for (const auto & r : roots) {
      watch_ignore_base(r, path, len, out);
    }
  }

}  // namespace fast_fs_hash

#endif
