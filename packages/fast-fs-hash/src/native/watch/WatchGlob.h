#ifndef _FAST_FS_HASH_WATCH_GLOB_H
#define _FAST_FS_HASH_WATCH_GLOB_H

#include "../includes.h"
#include <algorithm>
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
  inline bool watch_equal_fold(const char * lhs, const char * rhs) noexcept {
    for (;; ++lhs, ++rhs) {
      const auto lhsChar = static_cast<unsigned char>(*lhs);
      const auto rhsChar = static_cast<unsigned char>(*rhs);
      if (lhsChar != rhsChar) {
        const unsigned char lhsFold =
          lhsChar >= 'A' && lhsChar <= 'Z' ? static_cast<unsigned char>(lhsChar | 0x20) : lhsChar;
        const unsigned char rhsFold =
          rhsChar >= 'A' && rhsChar <= 'Z' ? static_cast<unsigned char>(rhsChar | 0x20) : rhsChar;
        if (lhsFold != rhsFold) {
          return false;
        }
      } else if (lhsChar == 0) {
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
      size_t pos = 0;
      if (end == 0 || line[0] == '#') {
        return;
      }
      IgnorePattern pattern;
      if (line[0] == '!') {
        pattern.negated = true;
        pos = 1;
      }
      if (end > pos && line[end - 1] == '/') {
        pattern.dirOnly = true;
        --end;
      }
      if (end <= pos) {
        return;
      }
      const char * text = line.data() + pos;
      const size_t n = end - pos;
      std::string norm;
      norm.reserve(n);
      bool literal = true;
      for (size_t i = 0; i < n;) {
        const char cur = text[i];
        if (cur == '\\' && i + 1 < n) {
          norm.append(text + i, 2);
          i += 2;
          literal = false;
        } else if (cur == '*') {
          size_t j = i;
          while (j < n && text[j] == '*') {
            ++j;
          }
          const bool bounded = (i == 0 || text[i - 1] == '/') && (j == n || text[j] == '/');
          norm.append(j - i >= 2 && bounded ? "**" : "*");
          i = j;
          literal = false;
        } else {
          literal = literal && cur != '?' && cur != '[';
          norm.push_back(cur);
          ++i;
        }
      }
      pattern.literal = literal;
      if (norm[0] == '/') {
        pattern.glob = norm.substr(1);
        pattern.anchored = true;
      } else {
        pattern.anchored = norm.find('/') != std::string::npos;
        pattern.glob = std::move(norm);
      }
      this->hasDirOnly = this->hasDirOnly || pattern.dirOnly;
      this->hasAnchored = this->hasAnchored || pattern.anchored;
      this->patterns.push_back(std::move(pattern));
    }

    /** The last pattern matching this one path decides it: +1 ignored, -1 kept by a negation, 0 none matched.
     *  `rel`: the path relative to the rules' base folder; `fold`: ignoring ASCII case. */
    int verdict(const char * rel, bool isDir, bool fold = false) const noexcept {
      const char * name = nullptr;
      for (size_t i = this->patterns.size(); i-- > 0;) {
        const IgnorePattern & pattern = this->patterns[i];
        if (pattern.dirOnly && !isDir) {
          continue;
        }
        const char * subject = rel;
        if (!pattern.anchored) {
          if (name == nullptr) {
            const char * slash = strrchr(rel, '/');
            name = (slash != nullptr) ? slash + 1 : rel;
          }
          subject = name;
        }
        bool hit = false;
        if (!pattern.literal) {
          // wildmatch's flags are int macros
          // NOLINTNEXTLINE(bugprone-signed-bitwise)
          const int flags = fold ? WATCH_GLOB_FLAGS | WM_CASEFOLD : WATCH_GLOB_FLAGS;
          hit = ::wildmatch(pattern.glob.c_str(), subject, flags) == WM_MATCH;
        } else if (fold) {
          hit = watch_equal_fold(pattern.glob.c_str(), subject);
        } else {
          hit = strcmp(pattern.glob.c_str(), subject) == 0;
        }
        if (hit) {
          return pattern.negated ? -1 : 1;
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
    FSH_FORCE_INLINE bool hasDirOnly(const GitFrame * git, size_t gitCount) const noexcept {
      if (this->finalRules.hasDirOnly || this->userRules.hasDirOnly || this->defaultRules.hasDirOnly) {
        return true;
      }
      for (size_t k = 0; k < gitCount; ++k) {
        if (git[k].rules && git[k].rules->hasDirOnly) {
          return true;
        }
      }
      return false;
    }

    /** Whether a rule's match depends on which root a path is relative to: else the innermost base alone decides. */
    FSH_FORCE_INLINE bool hasAnchored() const noexcept {
      return this->finalRules.hasAnchored || this->userRules.hasAnchored || this->defaultRules.hasAnchored;
    }

    /** Whether a root below another moves verdicts under it: anchored rules, or a depth counted from the innermost. */
    FSH_FORCE_INLINE bool rootsMoveVerdicts() const noexcept {
      return this->hasAnchored() || this->depth != WATCH_NO_DEPTH;
    }

    bool prefixMatches(const char * absPath, size_t absLen) const noexcept {
      return std::ranges::any_of(this->prefixes, [absPath, absLen](const std::string & pre) {
        const size_t prefixLen = pre.size();
        return absLen >= prefixLen && memcmp(absPath, pre.data(), prefixLen) == 0 &&
          (absLen == prefixLen || absPath[prefixLen] == '/');
      });
    }

    /** The rules' verdict on one path, its folders above taken as kept; `n` ≥ 1; `git`: the frames of its own work
     *  tree that judge it (none: outside every work tree). */
    bool ruled(
      const char * path, const uint32_t * bases, size_t n, const GitFrame * git, size_t gitCount, bool isDir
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
      const bool fold =
        gitCount != 0 && git[gitCount - 1].fold;  // a work tree's core.ignoreCase folds git's lines and -x's
      for (size_t i = n; i-- > 0;) {
        const int result = this->userRules.verdict(path + bases[i], isDir, fold);
        if (result != 0) {
          return result > 0;
        }
      }
      for (size_t k = gitCount; k-- > 0;) {
        const int result = git[k].rules ? git[k].rules->verdict(path + git[k].base, isDir, fold) : 0;
        if (result != 0) {
          return result > 0;
        }
      }
      return gitCount == 0 && this->defaultRules.verdict(path + bases[n - 1], isDir) > 0;
    }

    /** A walk's entry, its folders above already kept (a walk never enters an ignored one); `n` 0: under no root;
     *  `git`: its folder's frames. */
    bool entryIgnored(
      const char * absPath,
      size_t absLen,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gitCount,
      bool isDir
    ) const noexcept {
      return this->prefixMatches(absPath, absLen) || (n != 0 && this->ruled(absPath, bases, n, git, gitCount, isDir));
    }

    /** entryIgnored before the entry's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only pattern
     *  decides (ask entryIgnored again with the kind). */
    int entryIgnoredAnyKind(
      const char * absPath, size_t absLen, const uint32_t * bases, size_t n, const GitFrame * git, size_t gitCount
    ) const noexcept {
      const bool asFile = this->entryIgnored(absPath, absLen, bases, n, git, gitCount, false);
      if (!this->hasDirOnly(git, gitCount)) {
        return static_cast<int>(asFile);
      }
      return asFile == this->entryIgnored(absPath, absLen, bases, n, git, gitCount, true) ? static_cast<int>(asFile)
                                                                                          : -1;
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
      size_t gitCount,
      bool isDir
    ) const {
      std::string folder;
      for (size_t i = fromLen + 1; i <= len; ++i) {
        if (i != len && path[i] != '/') {
          continue;
        }
        size_t basesAbove = n;
        while (basesAbove != 0 && bases[basesAbove - 1] > i) {
          --basesAbove;  // a root as long as the folder or longer is not above it
        }
        // Its work tree's frames: the innermost top above it, each of that tree's files above it.
        size_t framesEnd = gitCount;
        while (framesEnd != 0 && (git[framesEnd - 1].base > i || git[framesEnd - 1].top >= i)) {
          --framesEnd;
        }
        size_t framesBegin = framesEnd;
        while (framesBegin != 0 && git[framesBegin - 1].top == git[framesEnd - 1].top) {
          --framesBegin;
        }
        if (basesAbove == 0) {
          continue;
        }
        if (i == len) {
          return this->ruled(path, bases, basesAbove, git + framesBegin, framesEnd - framesBegin, isDir);
        }
        folder.assign(path, i);
        if (this->ruled(folder.c_str(), bases, basesAbove, git + framesBegin, framesEnd - framesBegin, true)) {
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
      size_t gitCount,
      bool isRoot,
      bool isDir
    ) const {
      if (this->prefixMatches(absPath, absLen)) {
        return true;
      }
      return n != 0 && !isRoot && this->hasRules() &&
        this->prunedBelow(absPath, absLen, bases[n - 1] - 1, bases, n, git, gitCount, isDir);
    }

    /** pathIgnored before the path's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only pattern
     *  decides (ask pathIgnored again with the kind). */
    int pathIgnoredAnyKind(
      const char * absPath,
      size_t absLen,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gitCount,
      bool isRoot
    ) const {
      const bool asFile = this->pathIgnored(absPath, absLen, bases, n, git, gitCount, isRoot, false);
      if (!this->hasDirOnly(git, gitCount)) {
        return static_cast<int>(asFile);
      }
      return asFile == this->pathIgnored(absPath, absLen, bases, n, git, gitCount, isRoot, true)
        ? static_cast<int>(asFile)
        : -1;
    }

    FSH_FORCE_INLINE bool empty() const noexcept { return this->prefixes.empty() && !this->hasRules(); }
  };

  /** The roots strictly above a path as ignore bases, outermost first, and whether the path is itself a root. */
  struct IgnoreBases {
    std::vector<uint32_t> at;
    bool isRoot = false;
  };

  /** The root `root`, when it is `path` or above it, added to `out`. */
  inline void watch_ignore_base(const std::string & root, const char * path, size_t len, IgnoreBases & out) {
    const size_t rootLen = root.size();
    if (len < rootLen || memcmp(path, root.data(), rootLen) != 0) {
      return;
    }
    if (len == rootLen) {
      out.isRoot = true;
    } else if (root.back() == '/') {
      out.at.push_back(static_cast<uint32_t>(rootLen));
    } else if (path[rootLen] == '/') {
      out.at.push_back(static_cast<uint32_t>(rootLen + 1));
    }
  }

  /** `path`'s bases among `roots` (sorted, so outermost first) into `out`. */
  inline void watch_ignore_bases(
    const std::vector<std::string> & roots, const char * path, size_t len, IgnoreBases & out
  ) {
    out.at.clear();
    out.isRoot = false;
    for (const auto & root : roots) {
      watch_ignore_base(root, path, len, out);
    }
  }

}  // namespace fast_fs_hash

#endif
