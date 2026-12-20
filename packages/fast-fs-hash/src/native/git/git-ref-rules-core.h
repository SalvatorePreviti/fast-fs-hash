/**
 * git-ref-rules-core.h — git's rules for a ref whatever it is stored in: which git directory holds it, what its own
 * file holds, what the symbolic ones lead to. For the refs a call is asked for (GitRefStore) and the branch an include
 * hangs on (git_head_branch_) alike.
 */

#ifndef _FAST_FS_HASH_GIT_REF_RULES_CORE_H
#define _FAST_FS_HASH_GIT_REF_RULES_CORE_H

#include "git/git-packed-refs-core.h"
#include "git/git-reftable-core.h"

#include <algorithm>
#include <cstddef>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  inline constexpr std::string_view GIT_SPACE = " \t\n\r";  // what git's isspace takes

  /** How many refs git reads to the end of a symbolic one, the first included. */
  inline constexpr int GIT_REF_LINKS_MAX = 5;

  /** Whether `name` names a ref of the work tree asked: HEAD, another of capitals beside it, or a per-worktree one. */
  inline bool git_ref_own_(std::string_view name) noexcept {
    return git_ref_per_worktree_(name) || std::ranges::all_of(name, [](char byte) {
             return (byte >= 'A' && byte <= 'Z') || byte == '-' || byte == '_';
           });
  }

  /** The object id `text` starts with, in lower case, into `out`: false for none. */
  inline bool git_take_oid_(std::string_view text, size_t hexSize, std::string & out) {
    if (text.size() < hexSize) {
      return false;
    }
    out.assign(text.substr(0, hexSize));
    bool hex = true;
    for (char & byte : out) {
      const char lower = byte >= 'A' && byte <= 'F' ? static_cast<char>(byte + ('a' - 'A')) : byte;
      hex &= (lower >= '0' && lower <= '9') || (lower >= 'a' && lower <= 'f');
      byte = lower;
    }
    return hex;
  }

  /** What a loose ref's file holds, to its first NUL, or of a longer one the start (`whole` false); BROKEN with the id
   *  it starts with. */
  inline GitRefValue git_loose_value_(std::string_view text, bool whole, size_t hexSize) {
    GitRefValue value;
    // git trims the end of the whole file, which no NUL lets it pass, then takes the text to its first NUL
    if (const size_t end = text.find('\0'); end != std::string_view::npos) {
      whole = true;
      text = text.substr(0, end);
    } else {
      text = text.substr(0, text.find_last_not_of(GIT_SPACE) + 1);
    }
    if (text.starts_with("ref:")) {
      const size_t start = text.find_first_not_of(GIT_SPACE, 4);
      value.kind = whole ? GitRefValue::Kind::SYMBOLIC : GitRefValue::Kind::BROKEN;
      value.text = !whole || start == std::string_view::npos ? std::string_view() : text.substr(start);
    } else {
      if (!git_take_oid_(text, hexSize, value.text)) {
        value.text.clear();
      }
      const bool ends = text.size() <= hexSize || GIT_SPACE.find(text[hexSize]) != std::string_view::npos;
      value.kind = ends && !value.text.empty() ? GitRefValue::Kind::OID : GitRefValue::Kind::BROKEN;
    }
    return value;
  }

  /** How much of a loose ref's file is read: its start tells what it holds, else it is broken. */
  inline constexpr size_t GIT_LOOSE_READ = 4096;

  /** git_loose_value_ of the start of `path`, a loose ref too large to read whole; BROKEN where it cannot be read. */
  inline GitRefValue git_loose_start_(const std::string & path, size_t hexSize) {
    char start[GIT_LOOSE_READ];
    const int64_t read = git_read_start_(path, start, sizeof(start));
    if (read < 0) [[unlikely]] {
      return {.kind = GitRefValue::Kind::BROKEN};
    }
    const auto length = static_cast<size_t>(read);
    return git_loose_value_({start, length}, length < sizeof(start), hexSize);
  }

  /** The git directories that hold the refs a work tree sees. */
  struct GitRefHomes {
    std::string own;  // those it has apart: HEAD, refs/bisect/...
    std::string shared;  // those all work trees share; empty: git fails
    std::string trees;  // whose worktrees/ has the own ones of each linked work tree

    /** The one that holds the ref `name` and its log, `name` made the one it has there. */
    FSH_FORCE_INLINE std::string of(std::string_view & name) const {
      constexpr std::string_view other = "worktrees/";
      constexpr std::string_view main = "main-worktree/";
      if (git_ref_own_(name)) {
        return this->own;
      }
      if (name.starts_with(other)) {
        const size_t slash = name.find('/', other.size());
        if (slash != std::string_view::npos && git_ref_own_(name.substr(slash + 1))) {
          std::string directory = this->trees;
          directory.append("/").append(name.substr(0, slash));
          name.remove_prefix(slash + 1);
          return directory;
        }
      } else if (name.starts_with(main) && git_ref_own_(name.substr(main.size()))) {
        name.remove_prefix(main.size());
      }
      return this->shared;
    }
  };

  /** A ref, the symbolic ones it leads through followed. */
  struct GitResolvedRef {
    GitRefValue::Kind kind = GitRefValue::Kind::ABSENT;  // SYMBOLIC: the last it leads to does not exist
    std::string oid;  // of a BROKEN one's file too, which git worktree list gives
    std::string target;  // the ref a symbolic one ends at
  };

  /** What a ref that holds `value` leads to, `read(name)` giving what another holds. */
  template <typename Read>
  GitResolvedRef git_follow_ref_(GitRefValue value, const Read & read) {
    GitResolvedRef ref;
    for (int links = 1;; ++links) {
      ref.kind = value.kind;
      if (value.kind == GitRefValue::Kind::OID || value.kind == GitRefValue::Kind::BROKEN) {
        ref.oid = std::move(value.text);
      }
      if (value.kind != GitRefValue::Kind::SYMBOLIC) {
        break;
      }
      if (links == GIT_REF_LINKS_MAX || !git_ref_name_valid_(value.text)) {
        ref.kind = GitRefValue::Kind::BROKEN;
        return ref;
      }
      ref.target = std::move(value.text);
      value = read(ref.target);
    }
    if (ref.kind == GitRefValue::Kind::ABSENT && !ref.target.empty()) {
      ref.kind = GitRefValue::Kind::SYMBOLIC;
    }
    return ref;
  }

}  // namespace fast_fs_hash

#endif
