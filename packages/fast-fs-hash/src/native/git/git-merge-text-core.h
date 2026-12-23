/**
 * git-merge-text-core.h — the text git merge-tree makes of one both sides changed. Its rules come from runs beside git
 * 2.98 and from its documentation, not from its sources.
 */

#ifndef _FAST_FS_HASH_GIT_MERGE_TEXT_CORE_H
#define _FAST_FS_HASH_GIT_MERGE_TEXT_CORE_H

#include "core/NonCopyable.h"
#include "git/git-lines-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  /** How a conflict is written. */
  struct GitMergeMarks {
    static constexpr uint32_t SIZE = 7;

    std::string_view ours;  // the labels: the revisions as git was given them
    std::string_view theirs;
    uint32_t size = SIZE;  // a marker's characters
    bool favorTheirs = false;  // -X theirs: their lines in place of a conflict
  };

  /** Merges texts, one after the other. */
  class GitTextMerge : NonCopyable {
   public:
    uint32_t conflicts = 0;  // the last text's

    /** Appends to `out` the text of `ours` and `theirs`, both made from `base`; false past GIT_LIMIT_LINES. */
    bool run(
      std::string_view base,
      std::string_view ours,
      std::string_view theirs,
      const GitMergeMarks & marks,
      std::string & out
    ) {
      this->conflicts = 0;
      this->parts_.clear();
      this->ours_ = {.text = ours};
      this->theirs_ = {.text = theirs};
      if (
        !this->ofOurs_.run(base, ours, GitLinesFor::CONTEXT, RULES) ||
        !this->ofTheirs_.run(base, theirs, GitLinesFor::CONTEXT, RULES) || !this->part_(!marks.favorTheirs)
      ) [[unlikely]] {
        return false;
      }
      this->write_(base, marks, out);
      return true;
    }

   private:
    /** What git merges by, whatever diff.algorithm and diff.indentHeuristic say. */
    static constexpr GitLineRules RULES{.algorithm = GitLineAlgorithm::HISTOGRAM, .indents = false};
    static constexpr uint32_t JOINED = 3;  // conflicts with as many lines between them, or fewer, are one

    enum class Kind : uint8_t {
      BOTH,  // the same text on both sides
      OURS,  // changed by one side alone
      THEIRS,
      CONFLICT,
    };

    /** The parts cover both sides: each begins where the one before it ends. */
    struct Part {
      Kind kind;
      uint32_t ours;  // where it ends in each side's text
      uint32_t theirs;
      uint32_t lines = 0;  // of a BOTH
    };

    /** A side's text, up to the end of the last part. */
    struct Side {
      std::string_view text;
      size_t at = 0;

      void pass(uint32_t lines) noexcept {
        for (; lines != 0; --lines) {
          this->at = std::min(this->text.find('\n', this->at), this->text.size() - 1) + 1;
        }
      }
    };

    /** A hunk's first line in the base, from 0. */
    static uint32_t start_(const GitHunk & hunk) noexcept { return hunk.oldStart - (hunk.oldCount == 0 ? 0 : 1); }

    /** The hunks of one side, taken in order. */
    struct Taken {
      const std::vector<GitHunk> & hunks;
      size_t next = 0;
      uint32_t added = 0;  // new lines and old ones, of those taken since lines()
      uint32_t removed = 0;

      bool has() const noexcept { return this->next != this->hunks.size(); }
      uint32_t start() const noexcept { return start_(this->hunks[this->next]); }

      /** Those that begin at `end` or before it, which moves to where they end; whether there were any. */
      bool upTo(uint32_t & end) noexcept {
        const size_t before = this->next;
        for (; this->has() && this->start() <= end; ++this->next) {
          const GitHunk & hunk = this->hunks[this->next];
          end = std::max(end, start_(hunk) + hunk.oldCount);
          this->added += hunk.newCount;
          this->removed += hunk.oldCount;
        }
        return this->next != before;
      }

      /** How many lines the side has for `lines` of the base, by those taken since it was last asked. */
      uint32_t lines(uint32_t lines) noexcept {
        lines += this->added - this->removed;
        this->added = 0;
        this->removed = 0;
        return lines;
      }
    };

    /** Parts the sides where their changes meet; `splits`: a conflict by the lines both have. */
    bool part_(bool splits) {
      Taken ours{.hunks = this->ofOurs_.hunks};
      Taken theirs{.hunks = this->ofTheirs_.hunks};
      uint32_t line = 0;  // of the base, up to the end of the last part
      while (ours.has() || theirs.has()) {
        const uint32_t from = !ours.has() ? theirs.start()
          : !theirs.has()                 ? ours.start()
                                          : std::min(ours.start(), theirs.start());
        this->both_(from - line);
        uint32_t end = from;
        bool byOurs = false;
        bool byTheirs = false;
        for (bool more = true; more;) {
          const bool one = ours.upTo(end);
          const bool other = theirs.upTo(end);
          more = one || other;
          byOurs = byOurs || one;
          byTheirs = byTheirs || other;
        }
        line = end;
        const size_t oursFrom = this->ours_.at;
        const size_t theirsFrom = this->theirs_.at;
        const uint32_t lines = ours.lines(end - from);
        this->ours_.pass(lines);
        this->theirs_.pass(theirs.lines(end - from));
        if (!byOurs || !byTheirs) {
          this->push_(byOurs ? Kind::OURS : Kind::THEIRS, this->ours_.at, this->theirs_.at);
          continue;
        }
        const std::string_view one = this->ours_.text.substr(oursFrom, this->ours_.at - oursFrom);
        const std::string_view other = this->theirs_.text.substr(theirsFrom, this->theirs_.at - theirsFrom);
        if (one == other) {
          this->push_(Kind::BOTH, this->ours_.at, this->theirs_.at, lines);
        } else if (!splits || one.empty() || other.empty()) {
          this->push_(Kind::CONFLICT, this->ours_.at, this->theirs_.at);
        } else if (!this->split_(one, other, oursFrom, theirsFrom)) [[unlikely]] {
          return false;
        }
      }
      this->push_(Kind::BOTH, this->ours_.text.size(), this->theirs_.text.size(), JOINED + 1);  // no conflict follows
      return true;
    }

    /** A conflict of `ours` and `theirs`, which begin at these places: the lines both have are none. */
    bool split_(std::string_view ours, std::string_view theirs, size_t oursFrom, size_t theirsFrom) {
      if (!this->between_.run(ours, theirs, GitLinesFor::CONTEXT, RULES)) [[unlikely]] {
        return false;
      }
      uint32_t line = 0;  // of ours
      for (const GitHunk & hunk : this->between_.hunks) {
        const uint32_t start = start_(hunk);
        const uint32_t other = hunk.newStart - (hunk.newCount == 0 ? 0 : 1);
        const auto ends = [&](Kind kind, uint32_t mine, uint32_t their, uint32_t lines) {
          this->push_(
            kind,
            oursFrom + this->between_.offsetOf(false, mine),
            theirsFrom + this->between_.offsetOf(true, their),
            lines
          );
        };
        if (start != line) {
          ends(Kind::BOTH, start, other, start - line);
        }
        ends(Kind::CONFLICT, start + hunk.oldCount, other + hunk.newCount, 0);
        line = start + hunk.oldCount;
      }
      if (const uint32_t end = this->parts_.back().ours; end != this->ours_.at) {
        const auto mine = static_cast<uint32_t>(this->ours_.at);
        this->push_(Kind::BOTH, mine, this->theirs_.at, git_count_lines(this->ours_.text.data(), end, mine));
      }
      return true;
    }

    /** `lines` of the base neither side changed. */
    void both_(uint32_t lines) {
      if (lines != 0) {
        this->ours_.pass(lines);
        this->theirs_.pass(lines);
        this->push_(Kind::BOTH, this->ours_.at, this->theirs_.at, lines);
      }
    }

    /** Adds a part; a conflict close enough below another makes one with it, unless one side alone changed what lies
     *  between. */
    void push_(Kind kind, size_t ours, size_t theirs, uint32_t lines = 0) {
      const Part part{
        .kind = kind, .ours = static_cast<uint32_t>(ours), .theirs = static_cast<uint32_t>(theirs), .lines = lines
      };
      uint32_t between = 0;
      for (size_t i = kind == Kind::CONFLICT ? this->parts_.size() : 0; i-- > 0;) {
        if (this->parts_[i].kind == Kind::CONFLICT) {
          this->parts_[i] = part;
          this->parts_.resize(i + 1);
          return;
        }
        between += this->parts_[i].lines;
        if (this->parts_[i].kind != Kind::BOTH || between > JOINED) {
          break;
        }
      }
      this->parts_.push_back(part);
    }

    void write_(std::string_view base, const GitMergeMarks & marks, std::string & out) {
      size_t ours = 0;
      size_t theirs = 0;
      for (const Part & part : this->parts_) {
        const std::string_view mine = this->ours_.text.substr(ours, part.ours - ours);
        const std::string_view their = this->theirs_.text.substr(theirs, part.theirs - theirs);
        if (part.kind != Kind::CONFLICT || marks.favorTheirs) {
          out += part.kind == Kind::THEIRS || part.kind == Kind::CONFLICT ? their : mine;
        } else {
          ++this->conflicts;
          const bool crlf = crlf_(base, 0).value_or(false) && crlf_(this->ours_.text, ours).value_or(true) &&
            crlf_(this->theirs_.text, theirs).value_or(true);
          const std::string_view end = crlf ? "\r\n" : "\n";
          const auto mark = [&](char sign, std::string_view label) {
            out.append(marks.size, sign).append(label.empty() ? "" : " ").append(label).append(end);
          };
          const auto side = [&](std::string_view text) {
            out.append(text).append(text.empty() || text.ends_with('\n') ? std::string_view() : end);
          };
          mark('<', marks.ours);
          side(mine);
          mark('=', {});
          side(their);
          mark('>', marks.theirs);
        }
        ours = part.ours;
        theirs = part.theirs;
      }
    }

    /** Whether the line of `text` before `at`, or at its start the first one, ends in CRLF; none where no line ends
     *  there. A last line without an end goes by the one before it. */
    static std::optional<bool> crlf_(std::string_view text, size_t at) noexcept {
      const size_t end = at == 0 ? text.find('\n') : text.rfind('\n', at - 1);
      return end == std::string_view::npos ? std::nullopt : std::optional(end != 0 && text[end - 1] == '\r');
    }

    GitLineDiff ofOurs_;
    GitLineDiff ofTheirs_;
    GitLineDiff between_;  // of a conflict's two sides
    Side ours_;
    Side theirs_;
    std::vector<Part> parts_;
  };

}  // namespace fast_fs_hash

#endif
