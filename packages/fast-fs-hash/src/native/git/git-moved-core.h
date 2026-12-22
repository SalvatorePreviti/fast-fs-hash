/**
 * git-moved-core.h — which removed and added lines of a diff were moved, as git diff marks them with
 * --color-moved=blocks --color-moved-ws=allow-indentation-change. Told from what git prints, not from its code.
 */

#ifndef _FAST_FS_HASH_GIT_MOVED_CORE_H
#define _FAST_FS_HASH_GIT_MOVED_CORE_H

#include "git/git-config-refusals.h"
#include "git/git-lines-core.h"

#include <algorithm>
#include <bit>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <numeric>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  // A file's width of a tab, beside those git takes, 1 to 63
  inline constexpr uint8_t GIT_TAB_CONFIGURED = 0;  // core.whitespace's
  inline constexpr uint8_t GIT_TAB_REFUSED = 254;  // git fails at its whitespace attribute
  inline constexpr uint8_t GIT_TAB_UNKNOWN = 255;

  /** The width of a tab a core.whitespace or a whitespace attribute of `value` sets, git's 8 where it sets none. */
  inline uint8_t git_tab_width_(std::string_view value) {
    uint8_t width = 8;
    git_each_space_rule_(value, [&width](std::string_view word, bool /*without*/) {
      static constexpr std::string_view NAME = "tabwidth=";
      if (word.starts_with(NAME)) {
        word.remove_prefix(NAME.size());
        word.remove_prefix(std::min(word.find_first_not_of(" \t\n\r"), word.size()));
        word.remove_prefix(word.starts_with('+') ? 1 : 0);
        uint32_t number = 0;
        std::from_chars(word.data(), word.data() + word.size(), number);
        width = number >= 1 && number <= 63 ? static_cast<uint8_t>(number) : width;  // of another git warns
      }
    });
    return width;
  }

  /** The removed or the added lines of a diff, each as git compares it with the other side's to find those moved. */
  class GitMovedSide {
   public:
    /** Adds the `count` lines of `text`, side by side in a patch, the next ones not beside them; `tab`: the width of
     *  one, or GIT_TAB_UNKNOWN. */
    void add(std::string_view text, uint32_t count, uint8_t tab) {
      const size_t size = this->lines_.size() + count + 1;
      if (size > this->lines_.capacity()) {
        this->lines_.reserve(std::max(size, this->lines_.capacity() + this->lines_.capacity() / 2));
      }
      git_each_line(text.data(), 0, static_cast<uint32_t>(text.size()), [&](uint32_t begin, uint32_t end) {
        this->lines_.push_back(this->lineOf_(text.substr(begin, end - begin), tab));
      });
      this->lines_.push_back({.kind = Kind::BREAK});
    }

    size_t size() const noexcept { return this->lines_.size(); }

    /** Moves the lines of `other` after these, `all` being how many come here. */
    void take(GitMovedSide & other, size_t all) {
      this->untold_ = this->untold_ || other.untold_;
      if (other.lines_.size() == all) {
        this->lines_.swap(other.lines_);
        return;
      }
      this->lines_.reserve(all);
      this->lines_.insert(this->lines_.end(), other.lines_.begin(), other.lines_.end());
      std::vector<Line>().swap(other.lines_);
    }

    /** Marks the lines moved, of these and of `other`. A block that is marked begins with the fewest lines that hold
     *  LETTERS, so only the places where the other side has those are compared with it. False where only git can
     *  tell: a line is indented by a tab of a width not known. */
    bool match(GitMovedSide & other) {
      if (this->lines_.empty() || other.lines_.empty()) {
        return true;
      }
      if (this->untold_ || other.untold_) {
        return false;
      }
      const std::vector<uint32_t> places = this->index_();
      this->mark_(other.lines_, other.index_());
      other.mark_(this->lines_, places);
      return true;
    }

    /** Calls `each` with the first, from 0, and the count of the lines moved side by side among the `count` from `at`
     *  on, one add()'s, and gives where the next one's begin. */
    template <typename Fn>
    size_t spans(size_t at, uint32_t count, Fn each) const {
      for (uint32_t i = 0; i < count; ++i) {
        const uint32_t first = i;
        while (i < count && this->lines_[at + i].moved) {
          ++i;
        }
        if (i != first) {
          each(first, i - first);
        }
      }
      return at + count + (count != 0 ? 1 : 0);
    }

   private:
    static constexpr uint32_t LETTERS = 20;  // the ASCII letters and digits a block has at least

    enum class Kind : uint8_t {
      TEXT,
      BLANK,  // alike any other, however wide
      BREAK,  // no line: the ones before and after it are not side by side
    };

    struct Line {
      XXH128_hash_t text{};  // of what follows the indentation, its blanks at the end too
      uint64_t start = 0;  // of the fewest lines from this one on that hold LETTERS; 0: there are not as many
      uint32_t width = 0;  // the indentation's
      uint8_t letters = 0;  // those before a NUL, LETTERS for more
      Kind kind = Kind::TEXT;
      bool moved = false;
    };

    Line lineOf_(std::string_view text, uint8_t tab) noexcept {
      text.remove_suffix(text.ends_with('\n') ? 1 : 0);
      Line line;
      size_t at = 0;
      while (at < text.size() &&
             (text[at] == '\f' || text[at] == '\v' || (text[at] == '\r' && at + 1 != text.size()))) {
        ++at;
      }
      for (; at < text.size() && (text[at] == ' ' || text[at] == '\t'); ++at) {
        line.width += text[at] == ' ' ? 1 : tab - line.width % tab;
      }
      const std::string_view indentation = text.substr(0, at);
      text.remove_prefix(at);
      if (text.find_first_not_of(" \t\r") == std::string_view::npos) {
        line.kind = Kind::BLANK;
        return line;
      }
      this->untold_ = this->untold_ || (tab == GIT_TAB_UNKNOWN && indentation.find('\t') != std::string_view::npos);
      line.text = XXH3_128bits(text.data(), text.size());
      for (size_t i = 0; i < text.size() && text[i] != '\0' && line.letters < LETTERS; ++i) {  // git stops at a NUL
        const auto c = static_cast<uint8_t>(text[i]);
        line.letters += static_cast<uint8_t>((c | 0x20) - 'a') < 26 || static_cast<uint8_t>(c - '0') < 10 ? 1 : 0;
      }
      return line;
    }

    /** Sets each line's start, and gives the lines that have one, ordered by it. */
    std::vector<uint32_t> index_() {
      std::vector<Line> & lines = this->lines_;
      std::vector<uint32_t> places;
      size_t end = 0;
      uint32_t letters = 0;
      uint64_t hash = 0;  // of the texts of [i, end), each turned by how many come after it
      for (size_t i = 0; i < lines.size(); ++i) {
        if (lines[i].kind == Kind::BREAK) {
          end = i + 1;
          continue;
        }
        for (; letters < LETTERS && lines[end].kind != Kind::BREAK; ++end) {
          hash = std::rotl(hash, 1) ^ lines[end].text.low64;
          letters += lines[end].letters;
        }
        if (letters >= LETTERS) {
          lines[i].start = hash | 1;
          places.push_back(static_cast<uint32_t>(i));
        }
        letters -= lines[i].letters;
        hash ^= std::rotl(lines[i].text.low64, static_cast<int>((end - i - 1) % 64));
      }
      std::ranges::sort(places, [&](uint32_t a, uint32_t b) {
        return lines[a].start != lines[b].start ? lines[a].start < lines[b].start : a < b;
      });
      return places;
    }

    static bool alike_(const Line & a, const Line & b) noexcept {
      return a.kind == b.kind && a.text.low64 == b.text.low64 && a.text.high64 == b.text.high64;
    }

    /** How many lines from `a` and from `b` on are alike, all indented by one width more or less. */
    static size_t alikeFrom_(const Line * a, const Line * b) noexcept {
      uint32_t shift = 0;
      bool shifted = false;
      for (size_t i = 0;; ++i) {
        if (a[i].kind == Kind::BREAK || !alike_(a[i], b[i])) {
          return i;
        }
        if (a[i].kind == Kind::TEXT) {
          const uint32_t by = a[i].width - b[i].width;
          if (shifted && by != shift) {
            return i;
          }
          shift = by;
          shifted = true;
        }
      }
    }

    /** Marks these lines by `others`, whose index `places` is: from the first on, the longest block that is there too,
     *  then on after it; a block of fewer LETTERS is none, and the next line may begin one. */
    void mark_(const std::vector<Line> & others, const std::vector<uint32_t> & places) noexcept {
      std::vector<Line> & lines = this->lines_;
      const auto startOf = [&](uint32_t at) {
        return others[at].start;
      };
      for (size_t i = 0; i < lines.size();) {
        size_t longest = 0;
        if (lines[i].start != 0) {
          for (const uint32_t at : std::ranges::equal_range(places, lines[i].start, {}, startOf)) {
            // the one line that tells whether it is longer, before all of them
            if (longest == 0 || (at + longest < others.size() && alike_(lines[i + longest], others[at + longest]))) {
              longest = std::max(longest, alikeFrom_(&lines[i], &others[at]));
              if (lines[i + longest].kind == Kind::BREAK) {
                break;  // none is longer
              }
            }
          }
        }
        const auto first = lines.begin() + static_cast<std::ptrdiff_t>(i);
        const auto end = first + static_cast<std::ptrdiff_t>(longest);
        const uint64_t letters = std::accumulate(first, end, uint64_t{0}, [](uint64_t sum, const Line & line) {
          return sum + line.letters;
        });
        if (letters < LETTERS) {  // none, or two starts of one hash
          ++i;
          continue;
        }
        std::for_each(first, end, [](Line & line) {
          line.moved = true;
        });
        i += longest;
      }
    }

    std::vector<Line> lines_;  // each add()'s, then a BREAK
    bool untold_ = false;  // one is indented by a tab of GIT_TAB_UNKNOWN
  };

  /** Both sides of a change, or of all of them. */
  struct GitMovedLines {
    GitMovedSide removed;
    GitMovedSide added;
    uint8_t tab = 0;  // the width of one in the file, or GIT_TAB_UNKNOWN; 0: its lines are not asked for
  };

}  // namespace fast_fs_hash

#endif
