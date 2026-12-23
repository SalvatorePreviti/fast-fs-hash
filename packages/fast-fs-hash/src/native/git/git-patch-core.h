/**
 * git-patch-core.h — a changed file as git diff -p writes it: the lines that name the change, then its hunks with the
 * lines around them.
 */

#ifndef _FAST_FS_HASH_GIT_PATCH_CORE_H
#define _FAST_FS_HASH_GIT_PATCH_CORE_H

#include "core/NonCopyable.h"
#include "git/git-binary-patch-core.h"
#include "git/git-headings-core.h"
#include "git/git-lines-core.h"
#include "git/git-moved-core.h"
#include "git/git-objects-core.h"

#include <algorithm>
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <sys/mman.h>
#endif

namespace fast_fs_hash {

  /** A hunk side as git heads it: the count left out where it is 1. */
  inline void git_diff_range_(std::string & out, uint32_t start, uint32_t count) {
    out += std::to_string(start);
    if (count != 1) {
      out += ',';
      out += std::to_string(count);
    }
  }

  /** `prefix` and `name` as git writes them under core.quotePath=false: between quotes, with C's escapes, where a
   * control byte, a quote or a backslash is in either. */
  inline void git_append_quoted_(std::string & out, std::string_view prefix, std::string_view name) {
    const auto escaped = [](char c) {
      return static_cast<uint8_t>(c) < 0x20 || c == 0x7f || c == '"' || c == '\\';
    };
    if (std::ranges::none_of(prefix, escaped) && std::ranges::none_of(name, escaped)) {
      out.append(prefix).append(name);
      return;
    }
    out += '"';
    for (const std::string_view part : {prefix, name}) {
      for (const char c : part) {
        if (escaped(c)) {
          static constexpr std::string_view LETTERS = "abtnvfr";  // of 7 to 13
          const auto byte = static_cast<uint8_t>(c);
          out += '\\';
          if (byte >= 7 && byte <= 13) {
            out += LETTERS[byte - 7];
          } else if (byte < 0x20 || byte == 0x7f) {
            out += static_cast<char>('0' + (byte >> 6));
            out += static_cast<char>('0' + ((byte >> 3) & 7));
            out += static_cast<char>('0' + (byte & 7));
          } else {
            out += c;
          }
        } else {
          out += c;
        }
      }
    }
    out += '"';
  }

  /** The bytes of the UTF-8 character `text` starts with, 0 for none git takes: U+FFFE and U+FFFF are none to it. */
  inline size_t git_utf8_size_(std::string_view text) noexcept {
    const auto lead = static_cast<uint8_t>(text[0]);
    if (lead < 0x80) {
      return 1;
    }
    const size_t size = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (lead < 0xc2 || lead > 0xf4 || text.size() < size) {
      return 0;
    }
    uint32_t code = lead & (0x7fU >> size);
    for (size_t i = 1; i < size; ++i) {
      const auto byte = static_cast<uint8_t>(text[i]);
      if ((byte & 0xc0) != 0x80) {
        return 0;
      }
      code = (code << 6) | (byte & 0x3fU);
    }
    const bool whole = size == 2 ||
      (size == 3 ? code >= 0x800 && (code & 0xf800) != 0xd800 && code < 0xfffe : code >= 0x10000 && code <= 0x10ffff);
    return whole ? size : 0;
  }

  /** One side of a change. */
  struct GitPatchSide {
    std::string_view name;  // the other side's where it has no file
    uint32_t mode = 0;  // 0: no file
    std::string id;  // in hex, zeros for no file
    std::string_view text;  // empty for a binary one, but as DATA
  };

  /** What stands before the name of each side where a patch names both: git's --src-prefix and --dst-prefix. */
  struct GitPatchPrefixes {
    std::string from;
    std::string to;
  };

  /** What a patch shows of a changed content. */
  enum class GitPatchAs : uint8_t {
    LINES,
    BINARY,  // that it changed
    DATA,  // git --binary's hunks of it
  };

  /** The size a piece of a patch is mapped from. */
  inline constexpr size_t GIT_LARGE_PIECE = size_t{1} << 20;

  /** Memory for a piece of a patch, that of a large one given back to the system when freed, where macOS' malloc keeps
   *  it. Null where there is none. */
  inline std::shared_ptr<uint8_t> git_new_piece_(size_t size) {
#ifndef _WIN32
    if (size >= GIT_LARGE_PIECE) {
      void * const at = ::mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
      if (at == MAP_FAILED) {
        return nullptr;
      }
      return {static_cast<uint8_t *>(at), [size](uint8_t * bytes) noexcept {
                ::munmap(bytes, size);
              }};
    }
#endif
    return git_new_bytes_(size);
  }

  /** Some of a patch. */
  struct GitPatchText {
    std::shared_ptr<uint8_t> bytes;  // git_new_piece_'s
    size_t size = 0;

    /** Appends it to `out`, its memory given back as it is read: a large text is not there twice. */
    void moveTo(std::string & out) {
      size_t at = 0;
      const auto append = [&](size_t count) {
        out.append(reinterpret_cast<const char *>(this->bytes.get()) + at, count);
      };
#ifndef _WIN32
      for (; this->size - at >= GIT_LARGE_PIECE; at += GIT_LARGE_PIECE) {
        append(GIT_LARGE_PIECE);
        // mapped anew, not unmapped: another thread's memory may come where nothing is
        ::mmap(this->bytes.get() + at, GIT_LARGE_PIECE, PROT_NONE, MAP_PRIVATE | MAP_ANON | MAP_FIXED, -1, 0);
      }
#endif
      append(this->size - at);
      *this = GitPatchText();
    }
  };

  /** What a change's patch tells: its hunks as numbers, and where each is in the text, if that is written. */
  struct GitPatchFacts {
    /** Of each hunk: the text's bytes between the hunk before and this one, its own, its range, 1 for a heading known
     *  or 0, how many changes it shows, then the range of each. A side of 1023 MiB, git's most, keeps all in 32 bits.
     */
    std::vector<uint32_t> numbers;
    std::string headings;  // one a hunk, empty for one not known, each ended by a LF
    uint32_t hunks = 0;
    uint32_t after = 0;  // the text's bytes past its last hunk
    bool shown = false;  // git writes something of the change
    bool untold = false;  // a heading is not known
    GitMovedLines moved;  // its lines, where its tab is set

    void hunk(
      uint64_t size, const GitHunk & range, bool told, std::string_view heading, std::span<const GitHunk> changes
    ) {
      const auto put = [this](const GitHunk & of) {
        this->numbers.insert(this->numbers.end(), {of.oldStart, of.oldCount, of.newStart, of.newCount});
      };
      this->numbers.insert(this->numbers.end(), {0, static_cast<uint32_t>(size)});
      put(range);
      this->numbers.insert(this->numbers.end(), {told ? 1U : 0U, static_cast<uint32_t>(changes.size())});
      std::ranges::for_each(changes, put);
      this->headings.append(told ? heading : std::string_view()).append("\n");
      this->hunks += 1;
      this->untold = this->untold || !told;
    }

    /** `size` bytes stand before the hunks from numbers[at] on. */
    void head(size_t at, size_t size) {
      this->after += static_cast<uint32_t>(size);
      if (at != this->numbers.size()) {
        this->numbers[at] = std::exchange(this->after, 0);
      }
    }
  };

  /** Writes changes one at a time, and keeps its memory between them. */
  class GitPatchPrinter : NonCopyable {
   public:
    /** The change of `from` to `to` into `out` (null: no text), empty where git writes nothing of it, and what it tells
     *  added to `facts` (null: none). `percent`: how alike a rename's sides are, else 0; `rule`: what finds the
     * headings, null for git's default. False past a limit, and where only git can tell a heading and there are no
     * `facts` to say so in. */
    bool print(
      const GitPatchSide & from,
      const GitPatchSide & to,
      const GitPatchPrefixes & prefixes,
      uint32_t percent,
      GitPatchAs as,
      GitLineDiff & lines,
      GitLineRules lineRules,
      uint32_t context,
      GitHeadingRule rule,
      GitPatchText * out,
      GitPatchFacts * facts
    ) {
      const size_t hunks = facts != nullptr ? facts->numbers.size() : 0;
      this->parts_.clear();
      this->ranges_.clear();
      this->bodySize_ = 0;
      const bool differs = from.id != to.id;
      const bool binary = as != GitPatchAs::LINES;
      const bool data = as == GitPatchAs::DATA && differs && out != nullptr;
      if (!binary) {
        if (
          !lines.run(from.text, to.text, context == 0 ? GitLinesFor::HUNKS : GitLinesFor::CONTEXT, lineRules) ||
          !this->collect_(from.text, to.text, lines, context, rule, facts)
        ) {
          return false;
        }
      }
      if (from.mode == to.mode && percent == 0 && this->parts_.empty() && !(binary && differs)) {
        return true;
      }
      if (facts != nullptr) {
        facts->shown = true;
      }
      if (out == nullptr) {
        return true;
      }
      this->tellHead_(from, to, prefixes, percent, differs);
      if (data) {
        this->head_ += "GIT binary patch\n";
        if (
          !this->hunks_.make(from.text, to.text, this->data_[0]) ||
          !this->hunks_.make(to.text, from.text, this->data_[1])
        ) {
          return false;
        }
        this->bodySize_ = this->data_[0].textSize() + this->data_[1].textSize();
      } else if (binary && differs) {
        this->head_.append("Binary files ").append(this->labels_[0]).append(" and ").append(this->labels_[1]);
        this->head_ += " differ\n";
      } else if (!this->parts_.empty()) {
        this->tellLabel_("--- ", this->labels_[0]);
        this->tellLabel_("+++ ", this->labels_[1]);
      }
      if (facts != nullptr) {
        facts->head(hunks, this->head_.size());
      }
      const uint64_t size = this->head_.size() + this->bodySize_;
      if (size >= SIZE_MAX) {
        return false;
      }
      out->size = static_cast<size_t>(size);
      out->bytes = git_new_piece_(out->size);
      if (!out->bytes) {
        return false;
      }
      char * const body = this->fill_(reinterpret_cast<char *>(out->bytes.get()));
      if (data) {
        this->data_[1].write(this->data_[0].write(body));
        this->data_ = {};
      }
      return true;
    }

   private:
    static constexpr std::string_view NO_LINE_END = "\n\\ No newline at end of file\n";

    /** Lines side by side in one text, each shown after `mark`; or the next `size` bytes of ranges_, with no mark. */
    struct Part {
      const char * data;
      uint32_t size;
      uint32_t lines;
      char mark;
    };

    void add_(char mark, std::string_view text, uint32_t at, uint32_t end, uint32_t lines) {
      if (at != end) {
        this->parts_.push_back({.data = text.data() + at, .size = end - at, .lines = lines, .mark = mark});
        this->bodySize_ += uint64_t{end - at} + lines + (text[end - 1] != '\n' ? NO_LINE_END.size() : 0);
      }
    }

    /** The hunks: changes at most twice `context` lines apart are in one. */
    bool collect_(
      std::string_view from,
      std::string_view to,
      GitLineDiff & lines,
      uint32_t context,
      GitHeadingRule rule,
      GitPatchFacts * facts
    ) {
      const std::vector<GitHunk> & changes = lines.hunks;
      std::string_view heading;  // the last one found, which stays until one is nearer
      bool told = true;  // it is known
      uint32_t searched = 0;  // where the hunk before begins
      for (size_t i = 0; i < changes.size();) {
        const size_t first = i;
        const uint64_t before = this->bodySize_;
        const uint32_t firstOld = before_(changes[i].oldStart, changes[i].oldCount);
        const uint32_t firstNew = before_(changes[i].newStart, changes[i].newCount);
        const uint32_t lead = std::min(context, firstOld);
        const uint32_t begin = lead == firstOld ? 0 : linesUp_(from, lines.offsetOf(false, firstOld), lead);
        if (rule != nullptr) {
          ruled_(rule, from, searched, begin, heading, told);
          if (!told && facts == nullptr) {
            return false;
          }
        } else if (const std::string_view found = heading_(from, searched, begin); !found.empty()) {
          heading = found;
        }
        searched = begin;
        const size_t head = this->parts_.size();
        this->parts_.push_back({});
        uint32_t at = begin;  // what is shown of the old text ends there
        uint32_t between = lead;
        uint32_t pastOld = 0;
        uint32_t pastNew = 0;
        do {
          const GitHunk & change = changes[i++];
          const uint32_t old = before_(change.oldStart, change.oldCount);
          const uint32_t now = before_(change.newStart, change.newCount);
          pastOld = old + change.oldCount;
          pastNew = now + change.newCount;
          const uint32_t oldAt = lines.offsetOf(false, old);
          this->add_(' ', from, at, oldAt, between);
          at = change.oldCount != 0 ? lines.offsetOf(false, pastOld) : oldAt;
          this->add_('-', from, oldAt, at, change.oldCount);
          const bool compared = facts != nullptr && facts->moved.tab != 0;
          if (compared && change.oldCount != 0) {
            facts->moved.removed.add(from.substr(oldAt, at - oldAt), change.oldCount, facts->moved.tab);
          }
          if (change.newCount != 0) {
            const uint32_t nowAt = lines.offsetOf(true, now);
            const uint32_t nowEnd = lines.offsetOf(true, pastNew);
            this->add_('+', to, nowAt, nowEnd, change.newCount);
            if (compared) {
              facts->moved.added.add(to.substr(nowAt, nowEnd - nowAt), change.newCount, facts->moved.tab);
            }
          }
          between = i < changes.size() ? before_(changes[i].oldStart, changes[i].oldCount) - pastOld : 0;
        } while (i < changes.size() && between <= uint64_t{context} * 2);
        uint32_t trail = 0;
        const uint32_t end = linesDown_(from, at, context, trail);
        this->add_(' ', from, at, end, trail);

        const size_t rangesSize = this->ranges_.size();
        const uint32_t oldCount = pastOld + trail - (firstOld - lead);
        const uint32_t newCount = pastNew + trail - (firstNew - lead);
        const GitHunk range{
          .oldStart = firstOld - lead + (oldCount != 0 ? 1 : 0),
          .oldCount = oldCount,
          .newStart = firstNew - lead + (newCount != 0 ? 1 : 0),
          .newCount = newCount,
        };
        this->ranges_ += "@@ -";
        git_diff_range_(this->ranges_, range.oldStart, oldCount);
        this->ranges_ += " +";
        git_diff_range_(this->ranges_, range.newStart, newCount);
        this->ranges_ += " @@";
        if (!heading.empty()) {
          this->ranges_.append(" ").append(heading);
        }
        this->ranges_ += '\n';
        this->parts_[head].size = static_cast<uint32_t>(this->ranges_.size() - rangesSize);
        this->bodySize_ += this->parts_[head].size;
        if (facts != nullptr) {
          facts->hunk(this->bodySize_ - before, range, told, heading, std::span(changes).subspan(first, i - first));
        }
      }
      return true;
    }

    /** The lines before a side of a hunk. */
    static uint32_t before_(uint32_t start, uint32_t count) noexcept { return start - (count != 0 ? 1 : 0); }

    /** Where the line `lines` above the one that begins at `at` begins. */
    static uint32_t linesUp_(std::string_view text, uint32_t at, uint32_t lines) noexcept {
      for (; lines != 0; --lines) {
        for (--at; at != 0 && text[at - 1] != '\n';) {
          --at;
        }
      }
      return at;
    }

    /** Where the at most `most` lines from `at` on end, how many there are into `lines`. */
    static uint32_t linesDown_(std::string_view text, uint32_t at, uint32_t most, uint32_t & lines) noexcept {
      const auto size = static_cast<uint32_t>(text.size());
      if (most >= size - at) {
        lines = git_count_lines(text.data(), at, size);
        return size;
      }
      for (; lines != most && at != size; ++lines) {
        const auto * const lf = static_cast<const char *>(std::memchr(text.data() + at, '\n', size - at));
        at = lf != nullptr ? static_cast<uint32_t>(lf - text.data()) + 1 : size;
      }
      return at;
    }

    /** The size of the UTF-8 `text` starts with. */
    static size_t utf8_(std::string_view text) noexcept {
      size_t kept = 0;
      for (size_t size = 1; size != 0 && kept < text.size(); kept += size) {
        size = git_utf8_size_(text.substr(kept));
      }
      return kept;
    }

    /** What git shows of a line that heads a hunk: of its first 80 bytes, without the blanks at their end, those before
     *  one that is no UTF-8. */
    static std::string_view shown_(std::string_view line) noexcept {
      line = line.substr(0, 80);
      line = line.substr(0, line.find_last_not_of(" \t\r") + 1);
      return line.substr(0, utf8_(line));
    }

    /** Sets `heading` to what the last line of text[from, to), whole lines, that `rule` takes is headed with; and
     *  `told`, false where git's answer for that line depends on its locale and its platform's expressions, or a NUL is
     *  in a line reached: git may end the line there. */
    static void ruled_(
      GitHeadingRule rule, std::string_view text, uint32_t from, uint32_t to, std::string_view & heading, bool & told
    ) noexcept {
      if (rule == git_heading_untold_) {
        told = told && from == to;
        return;
      }
      while (to != from) {
        const uint32_t end = to - 1;  // its line end
        to = linesUp_(text, to, 1);
        const std::string_view line = text.substr(to, end - to - (end != to && text[end - 1] == '\r' ? 1 : 0));
        if (line.find('\0') != std::string_view::npos) {
          told = false;
          return;
        }
        GitHeadingLine read{.text = line, .wide = 0};
        const bool found = rule(read);
        bool any = found;
        bool same = true;  // however it is read
        if (!line.starts_with("\xef\xbb\xbf") && std::ranges::any_of(line, [](char c) {
              return static_cast<uint8_t>(c) >= 0x80;
            })) {
          for (const uint32_t wide : {GitHeadingLine::LOCAL, GitHeadingLine::SPACE}) {
            GitHeadingLine other{.text = line, .wide = wide};
            const bool also = rule(other);
            same = same && also == found && (!found || (other.begin == read.begin && other.end == read.end));
            any = any || also;
          }
          same = same && (!any || utf8_(line) == line.size());
        }
        if (any) {
          told = same;
          heading = shown_(line.substr(read.begin, read.end - read.begin));
          return;
        }
      }
    }

    /** What git heads a hunk with: the last line of text[from, to), whole lines, that starts with a letter, _ or $, or
     *  nothing. */
    static std::string_view heading_(std::string_view text, uint32_t from, uint32_t to) noexcept {
      const auto heads = [text](uint32_t at) {
        const auto c = static_cast<uint8_t>(text[at]);
        return static_cast<uint8_t>((c | 0x20) - 'a') < 26 || c == '_' || c == '$';
      };
      if (from == to) {
        return {};
      }
      uint32_t at = to - 1;  // past the line ends not looked at yet; the last line's own begins no line here
      for (bool found = false; !found;) {
        if (at - from >= 64) {
          at -= 64;
          for (uint64_t mask = git_lf_mask(text.data() + at); mask != 0 && !found;) {
            const auto bit = static_cast<uint32_t>(63 - std::countl_zero(mask));
            mask ^= uint64_t{1} << bit;
            found = heads(at + bit + 1);
            at += found ? bit + 1 : 0;
          }
        } else {
          while (at != from && !(text[at - 1] == '\n' && heads(at))) {
            --at;
          }
          if (at == from && !heads(at)) {
            return {};
          }
          found = true;
        }
      }
      const std::string_view line = text.substr(at, std::min<size_t>(80, to - at));
      return shown_(line.substr(0, line.find('\n')));
    }

    /** All git writes of a change before its lines' labels. */
    void tellHead_(
      const GitPatchSide & from,
      const GitPatchSide & to,
      const GitPatchPrefixes & prefixes,
      uint32_t percent,
      bool differs
    ) {
      std::string & out = this->head_;
      std::string & old = this->labels_[0];
      std::string & now = this->labels_[1];
      old.clear();
      now.clear();
      git_append_quoted_(old, prefixes.from, from.name);
      git_append_quoted_(now, prefixes.to, to.name);
      out.assign("diff --git ").append(old).append(" ").append(now).append("\n");
      if (from.mode == 0) {
        old = "/dev/null";
      }
      if (to.mode == 0) {
        now = "/dev/null";
      }
      // git takes any label that starts so for no file's, that of a prefix starting with a slash too
      if (old.starts_with('/')) {
        this->tellMode_("new file mode ", to.mode);
      } else if (now.starts_with('/')) {
        this->tellMode_("deleted file mode ", from.mode);
      } else if (from.mode != to.mode) {
        this->tellMode_("old mode ", from.mode);
        this->tellMode_("new mode ", to.mode);
      }
      if (percent != 0) {
        out.append("similarity index ").append(std::to_string(percent)).append("%\nrename from ");
        git_append_quoted_(out, {}, from.name);
        out += "\nrename to ";
        git_append_quoted_(out, {}, to.name);
        out += '\n';
      }
      if (differs) {
        out.append("index ").append(from.id).append("..").append(to.id);
        if (from.mode == to.mode) {
          this->tellMode_(" ", from.mode);
        } else {
          out += '\n';
        }
      }
    }

    void tellMode_(const char * before, uint32_t mode) {
      char digits[16];
      this->head_ += before;
      this->head_.append(digits, static_cast<size_t>(std::snprintf(digits, sizeof(digits), "%06o\n", mode)));
    }

    /** Which text a sign stands for: a label with a space ends in a tab. */
    void tellLabel_(const char * sign, const std::string & label) {
      this->head_.append(sign).append(label);
      this->head_ += label.find(' ') != std::string::npos ? "\t\n" : "\n";
    }

    /** Writes the head and the parts at `out`, and gives their end. */
    char * fill_(char * out) const noexcept {
      const auto put = [&out](const char * data, size_t size) {
        std::memcpy(out, data, size);
        out += size;
      };
      put(this->head_.data(), this->head_.size());
      const char * range = this->ranges_.data();
      for (const Part & part : this->parts_) {
        if (part.mark == 0) {
          put(range, part.size);
          range += part.size;
          continue;
        }
        git_each_line(part.data, 0, part.size, [&](uint32_t begin, uint32_t end) {
          *out++ = part.mark;
          put(part.data + begin, end - begin);
        });
        if (part.data[part.size - 1] != '\n') {
          put(NO_LINE_END.data(), NO_LINE_END.size());
        }
      }
      return out;
    }

    std::string head_;  // all before the first hunk
    std::string labels_[2];  // each side as the lines that name both have it
    std::string ranges_;  // the hunks' own lines, one after the other
    std::vector<Part> parts_;
    uint64_t bodySize_ = 0;  // what parts_ take, or data_
    GitBinaryHunks hunks_;
    std::array<GitBinaryHunk, 2> data_;  // of the new side, then of the old one
  };

}  // namespace fast_fs_hash

#endif
