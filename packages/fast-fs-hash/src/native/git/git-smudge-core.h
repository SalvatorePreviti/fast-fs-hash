/**
 * git-smudge-core.h — the text git's checkout makes of a blob (convert.c's convert_to_working_tree), without a git
 * process: `$Id$`, LF into CRLF, the encoding, one after the other.
 */

#ifndef _FAST_FS_HASH_GIT_SMUDGE_CORE_H
#define _FAST_FS_HASH_GIT_SMUDGE_CORE_H

#include "git/git-attribute-core.h"
#include "git/git-clean-core.h"
#include "git/git-encoding-core.h"

#include <algorithm>
#include <cstddef>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  /** Whether git takes `keyword`, `$Id:…$`, for another system's as it streams a file: it has a blank other than the
   *  ones git writes (is_foreign_ident). */
  inline bool git_foreign_id_(std::string_view keyword) noexcept {
    static constexpr std::string_view OPENS = "$Id: ";
    if (!keyword.starts_with(OPENS)) {
      return false;
    }
    keyword = keyword.substr(0, keyword.find('\0'));
    for (size_t at = OPENS.size(); at < keyword.size(); ++at) {
      const char c = keyword[at];
      if ((c == ' ' || c == '\t' || c == '\n' || c == '\r') && at + 1 < keyword.size() && keyword[at + 1] != '$') {
        return true;
      }
    }
    return false;
  }

  /** `text` with `id` in each `$Id$` and `$Id:…$`, as git writes a file it streams (ident_filter_fn): what a failed
   *  match ends with is passed over, a `$` too; and an `$Id` and the byte after it, right before an `$Id:…$`, are lost
   *  with what that held. */
  inline std::string git_stream_ids_(std::string_view text, std::string_view id) {
    static constexpr std::string_view HEAD("$Id\0", 4);  // git compares the NUL too
    static constexpr size_t WHOLE = 3;
    std::string out;
    size_t done = 0;  // of text, what is in out
    const auto replace = [&](size_t from, size_t to) {
      out.append(text.substr(done, from - done)).append("$Id: ").append(id).append(" $");
      done = to;
    };
    size_t held = std::string_view::npos;  // where the `$Id` right before starts
    for (size_t at = text.find('$'); at < text.size(); at = text.find('$', at)) {
      const size_t start = at;
      const size_t from = std::exchange(held, std::string_view::npos);
      const size_t first = from == std::string_view::npos ? start : from;
      while (at < text.size() && at - start < HEAD.size() && text[at] == HEAD[at - start]) {
        ++at;
      }
      if (at - start == WHOLE && at < text.size() && text[at] == '$') {
        replace(start, at + 1);
      } else if (at - start == WHOLE && at < text.size() && text[at] == ':') {
        at = text.find_first_of("$\n", at);
        if (at < text.size() && text[at] == '$' && !git_foreign_id_(text.substr(first, at + 1 - first))) {
          replace(first, at + 1);
        }
      } else if (at - start == WHOLE && at + 1 < text.size() && text[at + 1] == '$') {
        held = first;
      }
      at += at < text.size() ? 1 : 0;
    }
    return done == 0 ? out : out.append(text.substr(done));
  }

  /** git_stream_ids_, as git does it to a file it holds whole (ident_to_worktree). */
  inline std::string git_whole_ids_(std::string_view text, std::string_view id) {
    std::string out;
    size_t done = 0;
    for (size_t at = text.find("$Id"); at != std::string_view::npos; at = text.find("$Id", at)) {
      const size_t start = at;
      at += 3;
      if (at >= text.size() || (text[at] != '$' && text[at] != ':')) {
        continue;
      }
      if (text[at] == ':') {
        const size_t end = text.find('$', at + 1);
        if (end == std::string_view::npos) {
          break;
        }
        const std::string_view held = text.substr(at + 1, end - at - 1);
        // a blank past the first byte, but the last: another system's
        const size_t blank = held.find(' ', 1);
        if (held.find('\n') != std::string_view::npos || (blank != std::string_view::npos && blank + 1 < held.size())) {
          continue;
        }
        at = end;
      }
      ++at;
      out.append(text.substr(done, start - done)).append("$Id: ").append(id).append(" $");
      done = at;
    }
    return done == 0 ? out : out.append(text.substr(done));
  }

  /** `text` with a CR before each LF that has none; empty where git leaves it as it is, for `lines`. */
  inline std::string git_crlf_(std::string_view text, GitLineEnds lines) {
    GitTextStats stats;
    stats.add(text);
    const auto alone = static_cast<size_t>(std::ranges::count(text, '\n')) - stats.crlf;
    std::string out;
    if (alone == 0 || (lines != GitLineEnds::TEXT && (stats.crlf != 0 || stats.binary()))) {
      return out;
    }
    out.reserve(text.size() + alone);
    size_t done = 0;
    for (size_t at = text.find('\n'); at != std::string_view::npos; at = text.find('\n', at + 1)) {
      if (at == 0 || text[at - 1] != '\r') {
        out.append(text.substr(done, at - done)) += '\r';
        done = at;
      }
    }
    return out.append(text.substr(done));
  }

  /** The bytes git writes of the blob `text`, whose id is `id` in hex, by `how`: `text` itself, or `made`. False: no
   *  memory holds them. */
  inline bool git_smudge_(const GitConversion & how, std::string_view id, std::string_view & text, std::string & made) {
    const auto take = [&](std::string && step) {
      if (!step.empty()) {  // no step empties a text
        made = std::move(step);
        text = made;
      }
    };
    if (how.ident) {
      take(how.streamed() ? git_stream_ids_(text, id) : git_whole_ids_(text, id));
    }
    if (how.crlf) {
      take(git_crlf_(text, how.lines));
    }
    if (how.encoding.empty() || text.empty()) {
      return true;
    }
    std::unique_ptr<char[]> bytes;
    size_t size = 0;
    const GitDecoded done = GitConverter(how.encoding, "UTF-8").convert(text, bytes, size);
    if (done == GitDecoded::TEXT) {
      // the mark GitConverter leaves out
      std::string marked(
        git_is_utf_(how.encoding, "16le-bom")     ? "\xFF\xFE"
          : git_is_utf_(how.encoding, "16be-bom") ? "\xFE\xFF"
                                                  : ""
      );
      take(std::move(marked.append(bytes.get(), size)));
    }
    return done != GitDecoded::UNKNOWN;  // one that does not encode stays as it is
  }

}  // namespace fast_fs_hash

#endif
