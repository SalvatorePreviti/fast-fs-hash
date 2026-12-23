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
#include <cerrno>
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

  /** What a loose ref whose whole file is `text` holds, as git (refs/files-backend.c files_read_raw_ref,
   *  parse_loose_ref_contents): the end trimmed, which no NUL lets it pass, the text taken to its first NUL; BROKEN
   * with the id it starts with. */
  inline GitRefValue git_loose_value_(std::string_view text, size_t hexSize) {
    GitRefValue value;
    const size_t end = text.find('\0');
    text = end != std::string_view::npos ? text.substr(0, end) : text.substr(0, text.find_last_not_of(GIT_SPACE) + 1);
    if (text.starts_with("ref:")) {
      const size_t start = text.find_first_not_of(GIT_SPACE, 4);
      value.kind = GitRefValue::Kind::SYMBOLIC;
      value.text = start == std::string_view::npos ? std::string_view() : text.substr(start);
    } else {
      if (!git_take_oid_(text, hexSize, value.text)) {
        value.text.clear();
      }
      const bool ends = text.size() <= hexSize || GIT_SPACE.find(text[hexSize]) != std::string_view::npos;
      value.kind = ends && !value.text.empty() ? GitRefValue::Kind::OID : GitRefValue::Kind::BROKEN;
    }
    return value;
  }

  /** The start of a loose ref's file that decides what it holds, but for a `ref:` with no NUL in it. */
  inline constexpr size_t GIT_LOOSE_READ = 4096;

  /** git_loose_value_ of a loose ref's whole file: a `ref:` filling GIT_LOOSE_READ with no NUL read on to a NUL or the
   * end, whitespace runs kept as one byte; a name longer than GIT_LOOSE_READ BROKEN, as git's lookup of it fails.
   * `read` as pread(2), its errno into `error` (0: none; the answer then empty). */
  template <typename Read>
  GitRefValue git_loose_read_(Read && read, size_t hexSize, int & error) {
    error = 0;
    char start[GIT_LOOSE_READ];
    const int64_t got = read(start, sizeof(start), 0);  // short: the end
    if (got < 0) [[unlikely]] {
      error = errno != 0 ? errno : EIO;
      return {};
    }
    const auto length = static_cast<size_t>(got);
    const std::string_view text(start, length);
    if (length < sizeof(start) || !text.starts_with("ref:") || text.find('\0') != std::string_view::npos) [[likely]] {
      return git_loose_value_(text, hexSize);
    }
    std::string whole(text);
    size_t name = whole.find_first_not_of(GIT_SPACE, 4);  // where the name starts; npos: further on
    char rest[GIT_LOOSE_READ];
    uint64_t at = length;
    for (int64_t more; whole.back() != '\0' && (more = read(rest, sizeof(rest), at)) != 0;) {
      if (more < 0) [[unlikely]] {
        error = errno != 0 ? errno : EIO;
        return {};
      }
      at += static_cast<uint64_t>(more);
      for (const char byte : std::string_view(rest, static_cast<size_t>(more))) {
        if (
          byte == '\0' || GIT_SPACE.find(byte) == std::string_view::npos ||
          GIT_SPACE.find(whole.back()) == std::string_view::npos
        ) {
          whole += byte;
          if (byte == '\0') {
            break;
          }
        }
      }
      name = name != std::string::npos ? name : whole.find_first_not_of(GIT_SPACE, 4);
      if (name != std::string::npos && whole.size() - name > GIT_LOOSE_READ) {
        return {.kind = GitRefValue::Kind::BROKEN};
      }
    }
    return git_loose_value_(whole, hexSize);
  }

  /** A loose ref's file as git's refs_resolve_ref_unsafe takes it: its value, ABSENT where git finds the ref missing
   * (no file, a file in place of a folder above it, a folder); `elsewhere`: git then looks in packed-refs, as it does
   * not past a file above it or a link; `failed`: an error git fails on. */
  struct GitLooseFile {
    GitRefValue value;
    bool elsewhere = false;
    bool failed = false;
  };

  /** The loose ref in the file `path`, opened and read: a link to a ref's name (`follow` false) is SYMBOLIC to it, as
   *  git's files backend reads one, else the file it leads to. */
  inline GitLooseFile git_loose_open_(const std::string & path, size_t hexSize, bool follow) {
    GitLooseFile out;
    int error = 0;
#ifndef _WIN32
    const int noFollow = follow ? 0 : O_NOFOLLOW;
    int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | noFollow);  // a FIFO never blocks
    const bool link = fd < 0 && !follow && (errno == ELOOP || errno == EMLINK);
    if (link) {
      char to[PATH_MAX];
      const ssize_t size = ::readlink(path.c_str(), to, sizeof(to));
      const std::string_view target(to, size < 0 ? 0 : static_cast<size_t>(size));
      if (git_ref_link_(target)) {
        out.value = {.kind = GitRefValue::Kind::SYMBOLIC, .text = std::string(target)};
        return out;
      }
      fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    }
    if (fd < 0) {
      error = errno;
      git_note_broken_(error);
      out.elsewhere = !link && error == ENOENT;
      out.failed = error != ENOENT && error != ENOTDIR && error != ELOOP && error != ENAMETOOLONG;
      // A name too long to look up fails git's lookup, which takes no target for it then, as for a loop of links
      out.value.kind = error == ELOOP || error == ENAMETOOLONG ? GitRefValue::Kind::BROKEN : GitRefValue::Kind::ABSENT;
      return out;
    }
    out.value = git_loose_read_(
      [fd](char * to, size_t size, uint64_t offset) {  // pread(2): ESPIPE where a FIFO would leave git waiting
        ssize_t got = 0;
        do {
          got = ::pread(fd, to, size, static_cast<off_t>(offset));
        } while (got < 0 && errno == EINTR);
        return static_cast<int64_t>(got);
      },
      hexSize,
      error
    );
    ::close(fd);
    git_note_broken_(error);
    if (error == EISDIR) {  // a folder: pread(2) tells
      out.elsewhere = !link;
      return out;
    }
#else
    FfshFile file = FfshFile::open_regular(path.c_str());
    if (!file) {
      const GitEntryKind kind = git_entry_kind_(path);  // a folder, or none: what stands above tells
      GitEntryKind above = kind;
      for (std::string at = path; above == GitEntryKind::GONE && at.find('/') != std::string::npos;) {
        at.resize(at.rfind('/'));
        above = git_entry_kind_(at);
      }
      out.elsewhere = above != GitEntryKind::FILE;
      out.failed = kind != GitEntryKind::GONE && kind != GitEntryKind::FOLDER;
      out.value.kind = out.failed ? GitRefValue::Kind::BROKEN : GitRefValue::Kind::ABSENT;
      return out;
    }
    out.value = git_loose_read_(
      [&](char * to, size_t size, uint64_t offset) {
        return file.pread_at_most(to, size, static_cast<size_t>(offset));
      },
      hexSize,
      error
    );
#endif
    out.failed = error != 0;
    return out;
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
