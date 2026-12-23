#ifndef _FAST_FS_HASH_GLOB_H
#define _FAST_FS_HASH_GLOB_H

#include "core/includes.h"
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

// Vendored BSD-licensed fnmatch-style matcher (deps/wildmatch): with the parse rules below it gives git's
// gitignore results (probed against `git ls-files -o --exclude-standard`).
#include "wildmatch.h"

namespace fast_fs_hash {

  /** `*` and `?` never cross `/`, `**` between slashes does. No WM_PERIOD: a leading `*` matches dotfiles. */
  static constexpr int WATCH_GLOB_FLAGS = WM_PATHNAME | WM_WILDSTAR;

  /** Whether `n` bytes are equal, with `fold` ignoring ASCII case, as git's core.ignoreCase compares. */
  inline bool watch_equal_n(const char * lhs, const char * rhs, size_t n, bool fold) noexcept {
    if (!fold) {
      return memcmp(lhs, rhs, n) == 0;
    }
    for (size_t i = 0; i < n; ++i) {
      const auto lhsChar = static_cast<unsigned char>(lhs[i]);
      const auto rhsChar = static_cast<unsigned char>(rhs[i]);
      if (lhsChar != rhsChar) {
        const unsigned char lhsFold =
          lhsChar >= 'A' && lhsChar <= 'Z' ? static_cast<unsigned char>(lhsChar | 0x20) : lhsChar;
        const unsigned char rhsFold =
          rhsChar >= 'A' && rhsChar <= 'Z' ? static_cast<unsigned char>(rhsChar | 0x20) : rhsChar;
        if (lhsFold != rhsFold) {
          return false;
        }
      }
    }
    return true;
  }

  /** How a pattern is compared, decided at parse: only real globs reach wildmatch. */
  enum class IgnoreKind : uint8_t {
    Literal,  // no wildcard nor escape: equal to the subject
    Affix,  // one `*`, no other wildcard nor escape: the subject starts and ends as `glob` does, no `/` between
    PathSuffix,  // `**/` and a literal holding a `/` (`glob` without the `**/`): the whole path, or its end after a `/`
    Glob,  // wildmatch
  };

  /** The names git takes in `[:name:]`; a pattern with another matches nothing. */
  inline constexpr std::array<std::string_view, 12> IGNORE_CLASSES{
    "alnum", "alpha", "blank", "cntrl", "digit", "graph", "lower", "print", "punct", "space", "upper", "xdigit"
  };

  /** Where a bracket range is cut in two, each the last byte of its part: about the capitals, as wildmatch folds a
   *  range's two ends where git folds the character only, and below 0x80, which a signed char sorts first. */
  inline constexpr std::array<unsigned char, 3> IGNORE_RANGE_ENDS{'@', 'Z', 0x7f};

  /** One gitignore(5) pattern, parsed. */
  struct IgnorePattern {
    std::string glob;  // matched against the path relative to the rules' base folder
    uint32_t star = 0;  // Affix: the `*`'s index in `glob`
    IgnoreKind kind = IgnoreKind::Glob;
    bool negated = false;  // `!`: a path it matches is kept
    bool dirOnly = false;  // a trailing `/`: matches folders only
    bool anchored = false;  // a `/` before the end: matched against the whole relative path, else its last name

    /** A git pattern as wildmatch reads it onto `norm`, rewritten where the two read it apart: a `**` not between
     *  slashes is a plain `*`. False when it never matches: brackets no character matches. `pathname`: git matches
     *  it with WM_PATHNAME, where a bracket takes no `/`. */
    static bool normalize(std::string_view text, std::string & norm, bool pathname = true) {
      const size_t n = text.size();
      norm.reserve(n);
      for (size_t i = 0; i < n;) {
        const char cur = text[i];
        if (cur == '\\' && i + 1 < n) {
          const bool capital = text[i + 1] >= 'A' && text[i + 1] <= 'Z';  // git folds none escaped, wildmatch does
          norm.append(capital ? "[" : "").append(text, i, 2).append(capital ? "]" : "");
          i += 2;
        } else if (cur == '*') {
          size_t j = i;
          while (j < n && text[j] == '*') {
            ++j;
          }
          const bool bounded = (i == 0 || text[i - 1] == '/') && (j == n || text[j] == '/');
          norm.append(j - i >= 2 && bounded ? "**" : "*");
          i = j;
        } else if (cur == '[') {
          const size_t len = bracket_(text.substr(i), norm, pathname);
          if (len == 0) {
            return false;
          }
          i += len;
        } else {
          norm.push_back(cur);
          ++i;
        }
      }
      return true;
    }

    /** Reads the glob of a gitignore or gitattributes pattern, its `!` and trailing `/` taken off. False when it never
     *  matches. */
    bool parse(std::string_view text) {
      std::string norm;
      if (text.empty() || !normalize(text, norm)) {
        return false;
      }
      this->anchored = text.find('/') != std::string_view::npos;  // git counts one in brackets too
      if (norm[0] == '/') {
        norm.erase(0, 1);
      }
      // `**/x`, x holding no `/`, is x matched against the last name: a `*`, `?` or `[` never matches a `/`.
      if (norm.starts_with("**/") && norm.find('/', 3) == std::string::npos) {
        norm.erase(0, 3);
        this->anchored = false;
      }
      size_t stars = 0;
      size_t lastStar = 0;
      bool plain = true;  // no `?`, `[` nor escape
      for (size_t i = 0; i < norm.size(); ++i) {
        if (norm[i] == '*') {
          ++stars;
          lastStar = i;
        } else if (norm[i] == '?' || norm[i] == '[' || norm[i] == '\\') {
          plain = false;
        }
      }
      if (plain && stars == 0) {
        this->kind = IgnoreKind::Literal;
      } else if (plain && stars == 1) {
        this->kind = IgnoreKind::Affix;
        this->star = static_cast<uint32_t>(lastStar);
      } else if (plain && stars == 2 && norm.starts_with("**/")) {
        this->kind = IgnoreKind::PathSuffix;  // the rest holds a `/`, else it lost its `**/` above
        norm.erase(0, 3);
      }
      this->glob = std::move(norm);
      return true;
    }

    /** Whether `subject` (`len` bytes, NUL-terminated) matches; `fold`: ignoring ASCII case. */
    bool matches(const char * subject, size_t len, bool fold) const noexcept {
      const char * text = this->glob.data();
      const size_t textLen = this->glob.size();
      switch (this->kind) {
        case IgnoreKind::Literal: return len == textLen && watch_equal_n(text, subject, len, fold);
        case IgnoreKind::Affix: {
          const size_t star = this->star;
          const size_t suffixLen = textLen - star - 1;
          return len >= textLen - 1 && watch_equal_n(text, subject, star, fold) &&
            watch_equal_n(text + star + 1, subject + len - suffixLen, suffixLen, fold) &&
            memchr(subject + star, '/', len - star - suffixLen) == nullptr;
        }
        case IgnoreKind::PathSuffix:
          return (len == textLen || (len > textLen && subject[len - textLen - 1] == '/')) &&
            watch_equal_n(text, subject + len - textLen, textLen, fold);
        case IgnoreKind::Glob: break;
      }
      // wildmatch's flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const int flags = fold ? WATCH_GLOB_FLAGS | WM_CASEFOLD : WATCH_GLOB_FLAGS;
      return ::wildmatch(text, subject, flags) == WM_MATCH;
    }

   private:
    /** The bracket expression starting `text` onto `out` as normalize does: with `pathname` no `/` among its members
     *  (git never matches one), a reversed range its first character, the others cut at IGNORE_RANGE_ENDS. Its length
     *  in `text`; 0 when nothing matches it: unclosed, an unknown class, or left with no member. */
    static size_t bracket_(std::string_view text, std::string & out, bool pathname) {
      const size_t n = text.size();
      const bool negated = n > 1 && (text[1] == '!' || text[1] == '^');
      const size_t start = out.size();
      out.append(negated ? "[!" : "[");
      const size_t members = out.size();
      const size_t first = negated ? 2 : 1;  // a `]` here is a member
      size_t i = first;
      const auto take = [&](char & member) {
        i += i < n && text[i] == '\\' ? 1 : 0;
        member = i < n ? text[i] : '\0';
        return i++ < n;
      };
      const auto range = [&](unsigned char from, unsigned char to) {
        out.append({'\\', static_cast<char>(from), '-', '\\', static_cast<char>(to)});
      };
      while (i >= n || text[i] != ']' || i == first) {
        if (text.substr(std::min(i, n)).starts_with("[:")) {
          const size_t close = text.find(']', i + 2);
          if (close != std::string_view::npos && close > i + 2 && text[close - 1] == ':') {
            if (std::ranges::find(IGNORE_CLASSES, text.substr(i + 2, close - i - 3)) == IGNORE_CLASSES.end()) {
              return 0;
            }
            out.append(text, i, close + 1 - i);  // a class, as [:alpha:]
            i = close + 1;
            continue;
          }
        }
        char from;
        char last;
        if (!take(from)) {
          return 0;
        }
        bool single = true;  // git folds a range, `A-A` too, and no lone member
        last = from;
        if (i + 1 < n && text[i] == '-' && text[i + 1] != ']') {
          ++i;
          if (!take(last)) {
            return 0;
          }
          single = static_cast<unsigned char>(last) < static_cast<unsigned char>(from);
        }
        auto low = static_cast<unsigned char>(from);
        const auto high = static_cast<unsigned char>(last);
        if (single) {
          if (low != '/' || !pathname) {
            out.append({'\\', from});
          }
          continue;
        }
        if (low == '/' && pathname) {
          if (high == '/') {
            continue;
          }
          ++low;
        }
        for (const unsigned char end : IGNORE_RANGE_ENDS) {
          if (low <= end && end < high) {
            range(low, end);
            low = end + 1;
          }
        }
        range(low, high);
      }
      if (out.size() == members) {
        if (!negated) {
          return 0;
        }
        out.replace(start, std::string::npos, "?");  // all but `/`
      } else {
        out.push_back(']');
      }
      return i + 1;
    }
  };

  /** Whether git's wildmatch of `pattern` takes the whole of `text`, a `*` crossing no `/`; `fold`: ignoring ASCII
   *  case. */
  inline bool watch_git_match(std::string_view pattern, const char * text, bool fold = false) {
    std::string norm;
    // wildmatch's flags are int macros
    // NOLINTNEXTLINE(bugprone-signed-bitwise)
    const int flags = fold ? WATCH_GLOB_FLAGS | WM_CASEFOLD : WATCH_GLOB_FLAGS;
    return IgnorePattern::normalize(pattern, norm) && ::wildmatch(norm.c_str(), text, flags) == WM_MATCH;
  }

  /** One source's gitignore(5) lines, the last match deciding, each path matched relative to the rules' base folder. */
  struct IgnoreRules {
    std::vector<IgnorePattern> patterns;
    bool hasDirOnly = false;
    bool hasAnchored = false;
    int8_t stars = 0;  // what the last line of stars alone says, the one kind matching an empty path: 1 `*`, -1 `!*`

    /** Parse one gitignore line as git does: blank and `#` lines, a lone `!` and a line ending in an unescaped `\\`
     *  (it never matches) add nothing; trailing spaces are dropped unless escaped; a `**` not between slashes is a
     *  plain `*`; a `/` alone is a folder with an empty name. */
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
      const std::string_view text = std::string_view(line).substr(pos, end - pos);
      if (text.empty() && pattern.dirOnly) {
        pattern.kind = IgnoreKind::Literal;
      } else if (!pattern.parse(text)) {
        return;
      }
      if (!pattern.dirOnly && text.find_first_not_of('*') == std::string_view::npos) {
        this->stars = pattern.negated ? -1 : 1;
      }
      this->hasDirOnly = this->hasDirOnly || pattern.dirOnly;
      this->hasAnchored = this->hasAnchored || pattern.anchored;
      this->patterns.push_back(std::move(pattern));
    }

    /** The last pattern matching this one path decides it: +1 ignored, -1 kept by a negation, 0 none matched.
     *  `rel`: the path relative to the rules' base folder; `fold`: ignoring ASCII case. */
    int verdict(const char * rel, bool isDir, bool fold = false) const noexcept {
      const IgnorePattern * patterns = this->patterns.data();
      size_t i = this->patterns.size();
      if (i == 0) {
        return 0;
      }
      const size_t relLen = strlen(rel);
      const char * name = nullptr;
      size_t nameLen = 0;
      while (i-- > 0) {
        const IgnorePattern & pattern = patterns[i];
        if (pattern.dirOnly && !isDir) {
          continue;
        }
        const char * subject = rel;
        size_t subjectLen = relLen;
        if (!pattern.anchored) {
          if (name == nullptr) {
            const char * slash = strrchr(rel, '/');
            name = (slash != nullptr) ? slash + 1 : rel;
            nameLen = relLen - static_cast<size_t>(name - rel);
          }
          subject = name;
          subjectLen = nameLen;
        }
        if (pattern.matches(subject, subjectLen, fold)) {
          return pattern.negated ? -1 : 1;
        }
      }
      return 0;
    }

    FSH_FORCE_INLINE bool empty() const noexcept { return this->patterns.empty(); }
  };

  /** The lines `of` a folder above the one a link leads a root to: `lead`, the way from there to the root's folder,
   *  stands in front of each path judged. */
  struct LedIgnoreRules : IgnoreRules {
    std::shared_ptr<const IgnoreRules> of;
    std::string lead;

    LedIgnoreRules(std::shared_ptr<const IgnoreRules> rules, std::string way) :
      of(std::move(rules)), lead(std::move(way)) {
      this->hasDirOnly = this->of->hasDirOnly;
      this->hasAnchored = true;
    }

    int verdict(const char * rel, bool isDir, bool fold) const {
      thread_local std::string path;
      path = this->lead;
      path += rel;
      return this->of->verdict(path.c_str(), isDir, fold);
    }
  };

  /** One git ignore file in a path's chain. */
  struct GitFrame {
    std::shared_ptr<const IgnoreRules>
      rules;  // null: none, still marking a work tree; held past the cache's forgetting
    uint32_t base;  // where a name below its folder starts: watch_below_len
    uint32_t top;  // the length of its work tree's top folder, or of the root a link leads into the tree
    bool fold;  // that tree's core.ignoreCase
    bool led = false;  // the rules are LedIgnoreRules

    int verdict(const char * path, bool isDir, bool fold) const noexcept {
      const IgnoreRules * rules = this->rules.get();
      if (rules == nullptr) {
        return 0;
      }
      return this->led ? static_cast<const LedIgnoreRules *>(rules)->verdict(path + this->base, isDir, fold)
                       : rules->verdict(path + this->base, isDir, fold);
    }
  };

  class GitWatchTrees;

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
    std::shared_ptr<GitWatchTrees> git;  // git's files, between userRules and defaultRules; null: not read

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
        const int result = git[k].verdict(path, isDir, fold);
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
        if ((i == len || path[i] == '/') && this->ruledAt(path, i, len, bases, n, git, gitCount, isDir, folder)) {
          return true;
        }
      }
      return false;
    }

    /** Whether `path[0, i)` (`i` at one of its '/', or `len`: the path itself) is ruled ignored, by the root bases and
     *  the git frames of its own work tree above it (prunedBelow's step); `folder` is scratch. */
    bool ruledAt(
      const char * path,
      size_t i,
      size_t len,
      const uint32_t * bases,
      size_t n,
      const GitFrame * git,
      size_t gitCount,
      bool isDir,
      std::string & folder
    ) const {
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
        return false;
      }
      if (i == len) {
        return this->ruled(path, bases, basesAbove, git + framesBegin, framesEnd - framesBegin, isDir);
      }
      folder.assign(path, i);
      return this->ruled(folder.c_str(), bases, basesAbove, git + framesBegin, framesEnd - framesBegin, true);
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
