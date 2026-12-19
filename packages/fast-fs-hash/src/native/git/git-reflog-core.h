/**
 * git-reflog-core.h — a ref's reflog kept in a file (git-reflog(1)), read from its end, and what a place in a log
 * (gitrevisions(7), <refname>@{<n>}) says the ref was.
 */

#ifndef _FAST_FS_HASH_GIT_REFLOG_CORE_H
#define _FAST_FS_HASH_GIT_REFLOG_CORE_H

#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "git/git-packed-refs-core.h"
#include "git/git-reftable-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <string_view>

namespace fast_fs_hash {

  /** A number as C's strtol finds one at the start of a text: after white space and a sign. */
  struct GitSignedNumber {
    uint64_t size = 0;  // without its sign; one too large is the largest there is
    bool negative = false;
    size_t length = 0;  // what it takes of the text; 0: there is no number
  };

  inline GitSignedNumber git_signed_number_(std::string_view text) noexcept {
    GitSignedNumber number;
    size_t at = std::min(text.find_first_not_of(" \t\n\v\f\r"), text.size());
    if (at != text.size() && (text[at] == '-' || text[at] == '+')) {
      number.negative = text[at++] == '-';
    }
    for (; at != text.size() && text[at] >= '0' && text[at] <= '9'; number.length = ++at) {
      const auto digit = static_cast<uint64_t>(text[at] - '0');
      number.size = number.size > (UINT64_MAX - digit) / 10 ? UINT64_MAX : (number.size * 10) + digit;
    }
    return number;
  }

  /** The entry the line `text` of a log holds, its end cut, its ids into `ids`; false for one git passes over. */
  inline bool git_log_entry_(std::string_view text, size_t oidSize, uint8_t * ids, GitLogEntry & entry) noexcept {
    text = text.substr(0, text.find('\0'));
    const size_t hexSize = oidSize * 2;
    const size_t start = (hexSize + 1) * 2;
    if (
      text.size() < start || text[hexSize] != ' ' || text[start - 1] != ' ' ||
      !git_parse_oid_(text.substr(0, hexSize), oidSize, ids) ||
      !git_parse_oid_(text.substr(hexSize + 1, hexSize), oidSize, ids + oidSize)
    ) {
      return false;
    }
    const size_t mail = text.find('>', start);
    if (mail == std::string_view::npos || !text.substr(mail + 1).starts_with(' ')) {
      return false;
    }
    text.remove_prefix(mail + 2);
    const GitSignedNumber time = git_signed_number_(text);
    text.remove_prefix(time.length);
    const auto digit = [](char byte) noexcept {
      return byte >= '0' && byte <= '9';
    };
    if (
      time.size == 0 || text.size() < 6 || text[0] != ' ' || (text[1] != '+' && text[1] != '-') ||
      !std::ranges::all_of(text.substr(2, 4), digit)
    ) {
      return false;
    }
    const GitSignedNumber zone = git_signed_number_(text.substr(1));
    text.remove_prefix(text.size() > 6 && text[6] == '\t' ? 7 : 6);
    entry = {
      .from = ids,
      .to = ids + oidSize,
      .time = time.negative && time.size != UINT64_MAX ? 0 - time.size : time.size,
      .zone = static_cast<int>(std::min<uint64_t>(zone.size, INT32_MAX)) * (zone.negative ? -1 : 1),
      .message = text,
    };
    return true;
  }

  /** Whether git can print when `entry` was made: it ends itself over a time no time_t holds, or before 1970 there. */
  inline bool git_log_time_shows_(const GitLogEntry & entry) noexcept {
    const int64_t minutes = (int64_t{std::abs(entry.zone)} / 100 * 60) + (std::abs(entry.zone) % 100);
    const auto ahead = static_cast<uint64_t>(minutes * 60);
    return entry.zone < 0 ? entry.time >= ahead && entry.time - ahead <= INT64_MAX : entry.time <= INT64_MAX - ahead;
  }

  enum class GitLogRead : uint8_t {
    READ,
    FATAL,  // git ends itself over it
    UNTOLD,  // git would wait for it, or it was cut meanwhile
  };

  /** Each entry of the log `path`, the last first, until `each(entry)` is false. One that git cannot read holds none,
   * as with no file. */
  template <typename Each>
  GitLogRead git_each_logged_(const std::string & path, size_t oidSize, const Each & each) {
    static constexpr size_t BLOCK = 8 * 1024;
    if (!git_stamp_(path, false).present) {
      return git_entry_kind_(path) == GitEntryKind::OTHER ? GitLogRead::UNTOLD : GitLogRead::READ;
    }
    GitFileView view;
    if (!view.open(path)) {
      return GitLogRead::READ;
    }
    view.ahead(0);
    uint8_t ids[size_t{GIT_OID_MAX} * 2];
    GitLogEntry entry;
    const auto line = [&](std::string_view text) {
      return !git_log_entry_(text, oidSize, ids, entry) || each(entry);
    };
    std::string rest;  // of the line whose start is in a block before
    bool ended = false;  // it has a line end: git passes over a last line without one
    for (uint64_t left = view.size(); left != 0;) {
      const auto size = static_cast<size_t>(std::min<uint64_t>(left, BLOCK));
      left -= size;
      const char * const bytes = view.at(left, size);
      if (bytes == nullptr) {
        return GitLogRead::UNTOLD;
      }
      std::string_view text(bytes, size);
      for (size_t end = text.rfind('\n'); end != std::string_view::npos; end = text.rfind('\n')) {
        const std::string_view start = text.substr(end + 1);
        if (ended && !line(rest.empty() ? start : std::string_view(rest.insert(0, start)))) {
          return GitLogRead::READ;
        }
        rest.clear();
        ended = true;
        text = text.substr(0, end);
      }
      if (rest.size() > GIT_LINE_MAX) [[unlikely]] {
        return GitLogRead::UNTOLD;
      }
      rest.insert(0, text);
    }
    // Its first line empty, with more after it, fails an assertion of git's that reads so far.
    const bool fatal = ended && rest.empty() && view.size() > 1;
    if (ended) {
      line(rest);
    }
    return fatal ? GitLogRead::FATAL : GitLogRead::READ;
  }

  /** A place in a log: the entry `back` before the last, or what the ref was at `time`. */
  struct GitLogPlace {
    int32_t back = -1;  // below 0: by the time
    uint64_t time = 0;
  };

  /** What a ref was at a place of its log, the log's entries given one by one, the last first. */
  class GitLogSearch {
   public:
    /** `oid`: what the ref is, then what it was. */
    GitLogSearch(const GitLogPlace & place, size_t oidSize, uint8_t * oid) noexcept :
      place_(place), oidSize_(oidSize), oid_(oid) {}

    /** The next entry: false once the place is found. */
    bool take(const GitLogEntry & entry) noexcept {
      const bool named = this->place_.back >= 0;
      if (named ? this->count_ == this->place_.back : entry.time <= this->place_.time) {
        // Where the entry after it starts from no id, git holds on to what the ref is.
        const bool follows = this->count_ != 0 && !this->fromNone_;
        const bool exact = !named && entry.time == this->place_.time;
        const bool fits = follows ? this->same_(this->from_, entry.to) : exact || this->same_(this->oid_, entry.to);
        this->found_ = fits || git_log_time_shows_(entry);  // git warns where it does not fit, with the time
        this->ended_ = true;
        if (follows || exact) {
          std::memcpy(this->oid_, entry.to, this->oidSize_);
        }
        return false;
      }
      ++this->count_;
      this->fromNone_ = std::all_of(entry.from, entry.from + this->oidSize_, [](uint8_t byte) {
        return byte == 0;
      });
      std::memcpy(this->from_, entry.from, this->oidSize_);
      std::memcpy(this->to_, entry.to, this->oidSize_);
      return true;
    }

    /** After the last: whether git has an answer, where it ends with an error for a log too short. */
    bool end() noexcept {
      if (this->found_ || this->ended_) {
        return this->found_;
      }
      if (this->count_ == 0) {
        return this->place_.back == 0;
      }
      const bool named = this->place_.back >= 0;
      if (named ? this->count_ != this->place_.back || this->fromNone_ : this->place_.time == 0) {
        return false;
      }
      std::memcpy(this->oid_, this->fromNone_ ? this->to_ : this->from_, this->oidSize_);
      return true;
    }

   private:
    bool same_(const uint8_t * left, const uint8_t * right) const noexcept {
      return std::memcmp(left, right, this->oidSize_) == 0;
    }

    GitLogPlace place_;
    size_t oidSize_;
    uint8_t * oid_;
    uint8_t from_[GIT_OID_MAX]{};  // of the entry taken last, with to_ and fromNone_
    uint8_t to_[GIT_OID_MAX]{};
    int64_t count_ = 0;
    bool fromNone_ = true;
    bool ended_ = false;
    bool found_ = false;
  };

}  // namespace fast_fs_hash

#endif
