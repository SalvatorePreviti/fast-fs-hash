/**
 * git-lines-core.h — the lines two texts differ in, as git diff finds them: the counts of --numstat, the hunks of
 * -U0 and the changes in those of -U1 and up.
 *
 * The default algorithm is Myers, "An O(ND) Difference Algorithm and Its Variations" (1986), in linear space, with what
 * git's figures show beyond it: lines left out of the search, a cost limit, the indent heuristic where a hunk slides.
 */

#ifndef _FAST_FS_HASH_GIT_LINES_CORE_H
#define _FAST_FS_HASH_GIT_LINES_CORE_H

#include "core/includes.h"
#include "core/NonCopyable.h"
#include "git/git-anchors-core.h"
#include "git/git-limits.h"

#include <algorithm>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string_view>
#include <vector>

#if defined(__SSE2__) || defined(_M_X64)
#  include <emmintrin.h>
#elif defined(__aarch64__) || defined(_M_ARM64)
#  include <arm_neon.h>
#endif

namespace fast_fs_hash {

  /** The numbers of a @@ line: a side with a count of 0 names the line before the change, 0 the text's start. */
  struct GitHunk {
    uint32_t oldStart;
    uint32_t oldCount;
    uint32_t newStart;
    uint32_t newCount;
  };

  /** What a comparison is for, as git compares other parts of the texts' equal ends for each. */
  enum class GitLinesFor : uint8_t {
    COUNTS,  // --numstat's
    HUNKS,  // -U0's hunks, and the counts of these
    CONTEXT,  // the changes -U1 and up shows with lines around them: found as COUNTS finds them
  };

  /** How git finds the changed lines: diff.algorithm's words, "default" being MYERS. */
  enum class GitLineAlgorithm : uint8_t { MYERS, MINIMAL, PATIENCE, HISTOGRAM };

  /** What git's config says of how the changed lines are found. */
  struct GitLineRules {
    GitLineAlgorithm algorithm = GitLineAlgorithm::MYERS;
    bool indents = true;  // diff.indentHeuristic: where a hunk can slide its ends' indentation decides, else the lowest
  };

  /** Which of the 64 bytes at `at` are LFs, the first one's bit the lowest. */
  static FSH_FORCE_INLINE uint64_t git_lf_mask(const char * at) noexcept {
#if defined(__SSE2__) || defined(_M_X64)
    const __m128i lf = _mm_set1_epi8('\n');
    uint64_t mask = 0;
    for (unsigned i = 0; i < 4; ++i) {
      const __m128i bytes = _mm_loadu_si128(reinterpret_cast<const __m128i *>(at + (i * 16)));
      mask |= static_cast<uint64_t>(static_cast<uint32_t>(_mm_movemask_epi8(_mm_cmpeq_epi8(bytes, lf)))) << (i * 16);
    }
    return mask;
#elif defined(__aarch64__) || defined(_M_ARM64)
    static constexpr uint8_t BITS[16] = {1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128};
    const auto * const bytes = reinterpret_cast<const uint8_t *>(at);
    const uint8x16_t bits = vld1q_u8(BITS);
    const uint8x16_t lf = vdupq_n_u8('\n');
    const uint8x16_t a = vandq_u8(vceqq_u8(vld1q_u8(bytes), lf), bits);
    const uint8x16_t b = vandq_u8(vceqq_u8(vld1q_u8(bytes + 16), lf), bits);
    const uint8x16_t c = vandq_u8(vceqq_u8(vld1q_u8(bytes + 32), lf), bits);
    const uint8x16_t d = vandq_u8(vceqq_u8(vld1q_u8(bytes + 48), lf), bits);
    const uint8x16_t all = vpaddq_u8(vpaddq_u8(a, b), vpaddq_u8(c, d));
    return vgetq_lane_u64(vreinterpretq_u64_u8(vpaddq_u8(all, all)), 0);
#else
    uint64_t mask = 0;
    for (unsigned i = 0; i < 64; ++i) {
      mask |= static_cast<uint64_t>(at[i] == '\n') << i;
    }
    return mask;
#endif
  }

  /** Calls `fn(begin, end)` for each line of data[at, end), its LF in it; the last one may have none. */
  template <typename Fn>
  static FSH_FORCE_INLINE void git_each_line(const char * data, uint32_t at, uint32_t end, Fn fn) {
    uint32_t begin = at;
    for (; end - at >= 64; at += 64) {
      for (uint64_t mask = git_lf_mask(data + at); mask != 0; mask &= mask - 1) {
        const uint32_t next = at + static_cast<uint32_t>(std::countr_zero(mask)) + 1;
        fn(begin, next);
        begin = next;
      }
    }
    while (begin < end) {
      const auto * const lf = static_cast<const char *>(std::memchr(data + at, '\n', end - at));
      at = lf != nullptr ? static_cast<uint32_t>(lf - data) + 1 : end;
      fn(begin, at);
      begin = at;
      if (at == end) {
        break;
      }
    }
  }

  static inline uint32_t git_count_lines(const char * data, uint32_t at, uint32_t end) noexcept {
    uint32_t lines = at < end && data[end - 1] != '\n' ? 1 : 0;
    for (; end - at >= 64; at += 64) {
      lines += static_cast<uint32_t>(std::popcount(git_lf_mask(data + at)));
    }
    for (; at < end; ++at) {
      lines += data[at] == '\n' ? 1U : 0U;
    }
    return lines;
  }

  /** How many of the first `size` bytes at `a` and `b` are the same. */
  static inline uint32_t git_same_head(const char * a, const char * b, uint32_t size) noexcept {
    uint32_t n = 0;
    for (uint64_t x[4], y[4]; size - n >= 32; n += 32) {
      std::memcpy(x, a + n, 32);
      std::memcpy(y, b + n, 32);
      if (((x[0] ^ y[0]) | (x[1] ^ y[1]) | (x[2] ^ y[2]) | (x[3] ^ y[3])) != 0) [[unlikely]] {
        break;
      }
    }
    while (n < size && a[n] == b[n]) {
      ++n;
    }
    return n;
  }

  /** How many of the `size` bytes before `aEnd` and `bEnd` are the same, from the last one back. */
  static inline uint32_t git_same_tail(const char * aEnd, const char * bEnd, uint32_t size) noexcept {
    uint32_t n = 0;
    for (uint64_t x[4], y[4]; size - n >= 32; n += 32) {
      std::memcpy(x, aEnd - n - 32, 32);
      std::memcpy(y, bEnd - n - 32, 32);
      if (((x[0] ^ y[0]) | (x[1] ^ y[1]) | (x[2] ^ y[2]) | (x[3] ^ y[3])) != 0) [[unlikely]] {
        break;
      }
    }
    while (n < size && *(aEnd - n - 1) == *(bEnd - n - 1)) {
      ++n;
    }
    return n;
  }

  /**
   * Compares two texts by lines. One object compares any number of pairs, one at a time, and keeps its memory between
   * them: up to about 110 bytes for each line from the first one that differs to the last; by patience and histogram
   * for every line of both texts, and up to twice that where these leave most of them to Myers.
   */
  class GitLineDiff : NonCopyable {
   public:
    uint32_t removed = 0;
    uint32_t added = 0;
    /** In order, after a run asked for them. */
    std::vector<GitHunk> hunks;
    /** How many times the last run moved a group of changed lines in its lists: for the tests, linear in the groups. */
    uint64_t groupMoves = 0;

    static constexpr size_t LOOKED_AT = 8000;  // the bytes of a text isBinary looks at (buffer_is_binary)

    /** Whether git takes the pair for binary, where no attribute says what it is. */
    static bool isBinary(std::string_view from, std::string_view to) noexcept {
      const auto nul = [](std::string_view text) {
        return !text.empty() && std::memchr(text.data(), 0, std::min(text.size(), LOOKED_AT)) != nullptr;
      };
      return nul(from) || nul(to);
    }

    /**
     * Counts the lines of `from` that `to` lacks into `removed`, those it adds into `added`: git diff --numstat's.
     * For HUNKS, the hunks too and the counts are those of git diff -U0, which compares less of the texts' equal ends
     * and so differs from the first now and then; for CONTEXT, a hunk for each change. False past GIT_LIMIT_LINES.
     */
    bool run(std::string_view from, std::string_view to, GitLinesFor what, GitLineRules rules) {
      this->hunks.clear();
      this->groupMoves = 0;
      if (const size_t most = git_size_limit_(GIT_LIMIT_LINES); from.size() > most || to.size() > most) [[unlikely]] {
        return false;
      }
      this->indents_ = rules.indents;
      const bool rematches =
        rules.algorithm == GitLineAlgorithm::HISTOGRAM;  // then where a group slides decides the counts
      this->wanted_ = what != GitLinesFor::COUNTS || rematches;
      this->trims_ = what == GitLinesFor::HUNKS;
      if (this->find_(from, to, rules.algorithm) && this->wanted_) {
        this->settle_(0, rematches);
        this->settle_(1, rematches);
        if (what != GitLinesFor::COUNTS) {
          this->tell_();
        }
      }
      return true;
    }

    /** Where a line of a text (`to`: the new one) begins, by its number from 0, that past the last one at the text's
     *  end: after a run that found hunks, its texts still there. */
    uint32_t offsetOf(bool to, uint32_t number) {
      const Side & side = this->sides_[to ? 1 : 0];
      const auto i = static_cast<int32_t>(number - this->head_);
      if (i >= 0 && static_cast<uint32_t>(i) <= side.lines) [[likely]] {
        return side.starts[i];
      }
      // Both texts have what the last side settled has around the compared lines, and as many bytes before them
      const std::string_view line = this->line_(side, i);
      return line.empty() ? side.size : static_cast<uint32_t>(line.data() - side.data);
    }

   private:
    /** Changed lines side by side in one text, after `at` unchanged ones counted from the first compared line. */
    struct Group {
      int32_t at;
      int32_t size;
    };

    /** A text's groups while they are settled: the settled ones first, then free places, then from `next` on those to
     *  come, each `lower` lines further down than it says. So a group replaced by several moves no other. */
    struct Settling {
      std::vector<Group> & groups;
      size_t settled = 0;
      size_t next = 0;
      int32_t lower = 0;
      int32_t changed = 0;  // the lines of the settled ones
      uint64_t moves = 0;

      bool more() const noexcept { return this->next < this->groups.size(); }
      int32_t nextAt() const noexcept { return this->groups[this->next].at + this->lower; }
      const Group & last() const noexcept { return this->groups[this->settled - 1]; }

      Group take() noexcept {
        const Group & group = this->groups[this->next++];
        return {.at = group.at + this->lower, .size = group.size};
      }

      void put(Group group) {
        if (this->settled == this->next) [[unlikely]] {
          // As many places as groups to come, so that moving these is paid by those that fill them
          const size_t coming = this->groups.size() - this->next;
          const size_t places = std::max<size_t>(coming, 16);
          this->groups.insert(this->groups.begin() + static_cast<ptrdiff_t>(this->next), places, Group{});
          this->next += places;
          this->moves += coming;
        }
        this->groups[this->settled++] = group;
        this->changed += group.size;
        ++this->moves;
      }

      Group drop() noexcept {
        const Group group = this->groups[--this->settled];
        this->changed -= group.size;
        return group;
      }

      /** Has the last settled one come again. */
      void back() noexcept {
        const Group group = this->drop();
        this->groups[--this->next] = {.at = group.at - this->lower, .size = group.size};
        ++this->moves;
      }

      void close() {
        if (this->settled != this->next || this->lower != 0) {
          while (this->more()) {
            this->put(this->take());
          }
          this->groups.resize(this->settled);
        }
      }
    };

    /** A text: the lines of data[begin, end) are compared, all before and after being the other's too. */
    struct Side {
      const char * data = nullptr;
      uint32_t size = 0;
      uint32_t begin = 0;
      uint32_t end = 0;
      uint32_t lines = 0;  // compared
      std::vector<uint32_t> starts;  // of each compared line, and the end
      std::vector<uint32_t> ids;  // of each compared line
      std::vector<uint32_t> kept;  // the ids searched
      std::vector<uint32_t> keptAt;  // the line of each
      std::vector<uint8_t> changed;  // by compared line
      std::vector<Group> groups;
    };

    /** All lines of one text. */
    struct Line {
      uint64_t hash;
      uint32_t first;  // of sides_[side]
      uint32_t size;
      uint32_t side;
      uint32_t count[2];  // compared ones in each text
      uint32_t common;  // in the parts both texts share, where that tells something
    };

    struct Slot {
      uint32_t tag;
      uint32_t line;  // in lines_ + 1; 0: free
    };

    /** A part of both kept lists, to compare. */
    struct Box {
      int32_t x0;
      int32_t x1;
      int32_t y0;
      int32_t y1;
      bool whole;  // searched whatever it costs: it is known to cost little
    };

    /** Where a box is cut in two, from its corner, and which half is searched whole. */
    struct Cut {
      int32_t x;
      int32_t y;
      bool headWhole;
      bool tailWhole;
    };

    static constexpr int32_t LONG_RUN = 20;  // equal lines in a row
    static constexpr int32_t WELL_REACHED = 4;  // a point is worth a cut at so many lines per unit of cost
    static constexpr int32_t MIN_COST = 256;  // no search stops before it
    static constexpr uint32_t MANY_MAX = 1024;
    static constexpr int32_t AROUND = 100;  // lines looked at on each side of a frequent one
    static constexpr uint32_t FREQUENT_SHARE =
      3;  // a frequent line is left out when so many times fewer than the lacked
    static constexpr uint32_t DROP_LACKED =
      (2 * FREQUENT_SHARE) + 1;  // the least lacked lines for that, itself counted twice

    /** Counts the changed lines and, where wanted, groups them, none slid yet; false when the texts are the same. */
    bool find_(std::string_view from, std::string_view to, GitLineAlgorithm algorithm) {
      this->removed = 0;
      this->added = 0;
      Side & a = this->sides_[0];
      Side & b = this->sides_[1];
      a.data = from.data();
      b.data = to.data();
      a.size = static_cast<uint32_t>(from.size());
      b.size = static_cast<uint32_t>(to.size());
      const bool minimal = algorithm == GitLineAlgorithm::MINIMAL;
      const bool anchored = algorithm == GitLineAlgorithm::PATIENCE || algorithm == GitLineAlgorithm::HISTOGRAM;
      if (!this->cut_(anchored)) {
        a.groups.clear();
        b.groups.clear();
        return false;
      }
      if (a.begin == a.end || b.begin == b.end) {
        a.lines = git_count_lines(a.data, a.begin, a.end);
        b.lines = git_count_lines(b.data, b.begin, b.end);
        if (this->wanted_) {
          this->starts_(a);
          this->starts_(b);
        }
        this->changeAll_();
        return true;
      }
      this->number_();
      if (anchored) {
        this->anchor_(algorithm == GitLineAlgorithm::PATIENCE);
      } else if (this->select_(minimal)) {
        this->search_(minimal);
      } else {
        this->changeAll_();
        return true;
      }
      if (this->wanted_) {
        group_(a);
        group_(b);
      }
      return true;
    }

    /** The power of two git takes for a square root. */
    static uint32_t root_(uint32_t n) noexcept { return 1U << ((std::bit_width(n) + 1) / 2); }

    /** Leaves the lines both texts start and end with out of both, unless `whole`; false when nothing else is there. */
    bool cut_(bool whole) {
      Side & a = this->sides_[0];
      Side & b = this->sides_[1];
      const uint32_t least = std::min(a.size, b.size);
      uint32_t head = git_same_head(a.data, b.data, least);
      if (head == a.size && head == b.size) {
        return false;
      }
      while (head != 0 && a.data[head - 1] != '\n') {
        --head;  // first: the bytes past whole lines may be the equal tail's
      }
      uint32_t tail = git_same_tail(a.data + a.size, b.data + b.size, this->trims_ ? least : least - head);
      if (this->trims_) {
        // git diff -U0 drops the whole KiBs of the equal end, but for their first line.
        const uint32_t dropped = tail / 1024 * 1024;
        const char * const from = a.data + a.size - dropped;
        const auto * const lf = dropped != 0 ? static_cast<const char *>(std::memchr(from, '\n', dropped)) : nullptr;
        if (lf != nullptr) {
          const uint32_t cut = dropped - static_cast<uint32_t>(lf + 1 - from);
          a.size -= cut;
          b.size -= cut;
          tail -= cut;
          head = std::min({head, a.size, b.size});  // which end a line
        }
      }
      if (whole) {
        a.begin = 0;
        b.begin = 0;
        a.end = a.size;
        b.end = b.size;
        return true;
      }
      tail = std::min(tail, std::min(a.size, b.size) - head);
      const uint32_t aTail = a.size - tail;
      const uint32_t bTail = b.size - tail;
      if (tail != 0 && ((aTail != head && a.data[aTail - 1] != '\n') || (bTail != head && b.data[bTail - 1] != '\n'))) {
        const auto * const lf = static_cast<const char *>(std::memchr(a.data + aTail, '\n', tail));
        tail = lf != nullptr ? tail - static_cast<uint32_t>(lf + 1 - (a.data + aTail)) : 0;
      }
      a.begin = head;
      b.begin = head;
      a.end = a.size - tail;
      b.end = b.size - tail;
      return true;
    }

    /** Each compared line changed. */
    void changeAll_() {
      for (Side & side : this->sides_) {
        side.groups.clear();
        if (side.lines != 0) {
          side.groups.push_back({.at = 0, .size = static_cast<int32_t>(side.lines)});
        }
      }
      this->removed = this->sides_[0].lines;
      this->added = this->sides_[1].lines;
    }

    static void starts_(Side & side) {
      side.starts.resize(size_t{side.lines} + 1);
      uint32_t * out = side.starts.data();
      git_each_line(side.data, side.begin, side.end, [&](uint32_t begin, uint32_t /*end*/) {
        *out++ = begin;
      });
      *out = side.end;
    }

    /** Gives equal lines one id in both texts, and counts each in both. */
    void number_() {
      uint32_t total = 0;
      for (Side & side : this->sides_) {
        side.lines = git_count_lines(side.data, side.begin, side.end);
        total += side.lines;
      }
      const size_t slots = std::bit_ceil((size_t{total} * 3 / 2) + 1);
      this->slots_.assign(slots, Slot{});
      this->lines_.clear();
      for (uint32_t s = 0; s < 2; ++s) {
        Side & side = this->sides_[s];
        starts_(side);
        side.ids.resize(side.lines);
        const uint32_t * const starts = side.starts.data();
        uint32_t * const ids = side.ids.data();
        const Side & from = this->sides_[0];
        uint32_t after =
          UINT32_MAX;  // the line of `from` after the last one's equal, the likeliest to be the next one's
        for (uint32_t i = 0; i < side.lines; ++i) {
          const char * const at = side.data + starts[i];
          const uint32_t size = starts[i + 1] - starts[i];
          if (after < from.lines && sameText_(from, after, at, size)) [[likely]] {
            ids[i] = from.ids[after++];
            ++this->lines_[ids[i]].count[s];
            continue;
          }
          const uint64_t hash = XXH3_64bits(at, size);
          Slot & slot = this->slot_(hash, at, size);
          if (slot.line == 0) {
            this->lines_.push_back(Line{.hash = hash, .first = i, .size = size, .side = s, .count = {}, .common = 0});
            slot = Slot{.tag = static_cast<uint32_t>(hash >> 32), .line = static_cast<uint32_t>(this->lines_.size())};
          }
          ids[i] = slot.line - 1;
          Line & line = this->lines_[slot.line - 1];
          ++line.count[s];
          after = s != 0 && line.side == 0 ? line.first + 1 : UINT32_MAX;
        }
      }
    }

    static FSH_FORCE_INLINE bool sameText_(const Side & side, uint32_t i, const char * at, uint32_t size) noexcept {
      const uint32_t begin = side.starts[i];
      return side.starts[i + 1] - begin == size && std::memcmp(side.data + begin, at, size) == 0;
    }

    /** The slot of a line, or the free one it would take. */
    Slot & slot_(uint64_t hash, const char * at, uint32_t size) noexcept {
      Slot * const slots = this->slots_.data();
      const size_t mask = this->slots_.size() - 1;
      const auto tag = static_cast<uint32_t>(hash >> 32);
      for (size_t i = static_cast<size_t>(hash) & mask;; i = (i + 1) & mask) {
        Slot & slot = slots[i];
        if (slot.line == 0) {
          return slot;
        }
        if (slot.tag == tag) [[likely]] {
          const Line & line = this->lines_[slot.line - 1];
          if (line.hash == hash && sameText_(this->sides_[line.side], line.first, at, size)) [[likely]] {
            return slot;
          }
        }
      }
    }

    /** Takes the lines to search into `kept`, the others being changed; false when the texts share none. */
    bool select_(bool minimal) {
      bool shared = false;
      uint32_t alone[2] = {0, 0};  // the compared lines of each text the other's compared ones lack
      for (const Line & line : this->lines_) {
        shared |= line.count[0] != 0 && line.count[1] != 0;
        alone[0] += line.count[1] == 0 ? line.count[0] : 0;
        alone[1] += line.count[0] == 0 ? line.count[1] : 0;
      }
      if (!shared) {
        return false;
      }
      const bool drops = !minimal && std::max(alone[0], alone[1]) >= DROP_LACKED;
      const uint32_t common = alone[0] + alone[1] != 0 ? this->countCommon_(drops) : 0;
      for (uint32_t s = 0; s < 2; ++s) {
        this->keep_(s, drops ? std::min(root_(this->sides_[s].lines + common), MANY_MAX) : UINT32_MAX);
      }
      return true;
    }

    /** A cheap hash of a line's size and last 8 bytes, its high bits the good ones. */
    static FSH_FORCE_INLINE uint64_t key_(const char * data, uint32_t begin, uint32_t end) noexcept {
      const uint32_t size = end - begin;
      uint64_t last = 0;
      if (end >= 8) [[likely]] {
        std::memcpy(&last, data + end - 8, 8);
        last = size < 8 ? last >> (64 - (size * 8)) : last;
      } else {
        std::memcpy(&last, data + begin, size);
      }
      return (last ^ (size * 0x9E3779B97F4A7C15ULL)) * 0xD6E8FEB86659FD93ULL;
    }

    /**
     * Counts the known lines in the texts' equal ends, those of one text alone only unless `all`, and gives how many
     * lines these ends have.
     */
    uint32_t countCommon_(bool all) {
      const size_t bits = std::bit_ceil(std::max<size_t>(this->lines_.size(), 64) * 8);
      const int shift = 64 - std::countr_zero(bits);
      this->filter_.assign(bits / 64, 0);
      uint64_t * const filter = this->filter_.data();
      for (const Line & line : this->lines_) {
        if (all || line.count[0] == 0 || line.count[1] == 0) {
          const Side & side = this->sides_[line.side];
          const uint64_t bit = key_(side.data, side.starts[line.first], side.starts[line.first + 1]) >> shift;
          filter[bit / 64] |= uint64_t{1} << (bit % 64);
        }
      }
      const char * const data = this->sides_[0].data;
      uint32_t common = 0;
      const auto count = [&](uint32_t begin, uint32_t end) {
        ++common;
        const uint64_t bit = key_(data, begin, end) >> shift;
        if ((filter[bit / 64] >> (bit % 64) & 1) != 0) [[unlikely]] {
          const Slot & slot = this->slot_(XXH3_64bits(data + begin, end - begin), data + begin, end - begin);
          if (slot.line != 0) {
            ++this->lines_[slot.line - 1].common;
          }
        }
      };
      git_each_line(data, 0, this->sides_[0].begin, count);
      git_each_line(data, this->sides_[0].end, this->sides_[0].size, count);
      return common;
    }

    /**
     * Keeps the lines of one text the other holds, but for those it holds `many` times or more with mostly lines it
     * lacks around them.
     */
    void keep_(uint32_t s, uint32_t many) {
      Side & side = this->sides_[s];
      const Line * const lines = this->lines_.data();
      const uint32_t * const ids = side.ids.data();
      const auto n = static_cast<int32_t>(side.lines);
      side.changed.assign(this->wanted_ ? side.lines : 0, 0);
      side.kept.resize(side.lines);
      side.keptAt.resize(this->wanted_ ? side.lines : 0);
      const auto held = [&](int32_t i) {
        const Line & line = lines[ids[i]];
        return line.count[1 - s] + line.common;
      };
      uint32_t kept = 0;
      uint32_t dropped = 0;
      int32_t runEnd = 0;  // of the run of lines lacked or frequent, the last one met
      std::vector<uint32_t> & lacked = this->lacked_;  // before each line of that run
      int32_t runBegin = 0;
      for (int32_t i = 0; i < n; ++i) {
        const uint32_t count = held(i);
        bool drops = count == 0;
        if (count >= many) [[unlikely]] {
          if (i >= runEnd) {
            runBegin = i;
            while (runBegin > 0 && i - runBegin < AROUND && this->rare_(held(runBegin - 1), many)) {
              --runBegin;
            }
            lacked.clear();
            uint32_t sum = 0;
            for (runEnd = runBegin; runEnd < n; ++runEnd) {
              const uint32_t of = held(runEnd);
              if (!this->rare_(of, many)) {
                break;
              }
              lacked.push_back(sum);
              sum += of == 0 ? 1U : 0U;
            }
            lacked.push_back(sum);
          }
          const int32_t from = std::max(runBegin, i - AROUND);
          const int32_t to = std::min(runEnd, i + AROUND + 1);
          const uint32_t before = lacked[i - runBegin] - lacked[from - runBegin];
          const uint32_t after = lacked[to - runBegin] - lacked[i - runBegin];
          const uint32_t frequent = static_cast<uint32_t>(to - from) - before - after + 1;
          drops = before != 0 && after != 0 && frequent * FREQUENT_SHARE < before + after;
        }
        if (drops) {
          ++dropped;
          if (this->wanted_) {
            side.changed[i] = 1;
          }
        } else {
          side.kept[kept] = ids[i];
          if (this->wanted_) {
            side.keptAt[kept] = static_cast<uint32_t>(i);
          }
          ++kept;
        }
      }
      side.kept.resize(kept);
      (s == 0 ? this->removed : this->added) += dropped;
    }

    /** Whether a line held `count` times by the other text may be left out of the search. */
    static bool rare_(uint32_t count, uint32_t many) noexcept { return count == 0 || count >= many; }

    /** Marks the kept lines [from, to) of a text as changed. */
    void change_(uint32_t s, int32_t from, int32_t to) {
      (s == 0 ? this->removed : this->added) += static_cast<uint32_t>(to - from);
      if (this->wanted_) {
        Side & side = this->sides_[s];
        for (int32_t i = from; i < to; ++i) {
          side.changed[side.keptAt[i]] = 1;
        }
      }
    }

    /** `minimal`: whatever it costs. */
    void search_(bool minimal) {
      this->x_ = this->sides_[0].kept.data();
      this->y_ = this->sides_[1].kept.data();
      const auto n = static_cast<int32_t>(this->sides_[0].kept.size());
      const auto m = static_cast<int32_t>(this->sides_[1].kept.size());
      this->limit_ =
        minimal ? INT32_MAX : std::max(static_cast<int32_t>(root_(static_cast<uint32_t>(n + m + 3))), MIN_COST);
      // A box searched whole is one a search of at most that cost has crossed, so none reaches further.
      this->middle_ = std::min(this->limit_, std::max(n, m)) + 2;
      for (auto & reached : this->reached_) {
        reached.resize((static_cast<size_t>(this->middle_) * 2) + 1);
      }
      this->boxes_.clear();
      this->boxes_.push_back({.x0 = 0, .x1 = n, .y0 = 0, .y1 = m, .whole = minimal});
      while (!this->boxes_.empty()) {
        Box box = this->boxes_.back();
        this->boxes_.pop_back();
        while (box.x0 < box.x1 && box.y0 < box.y1 && this->x_[box.x0] == this->y_[box.y0]) {
          ++box.x0;
          ++box.y0;
        }
        while (box.x0 < box.x1 && box.y0 < box.y1 && this->x_[box.x1 - 1] == this->y_[box.y1 - 1]) {
          --box.x1;
          --box.y1;
        }
        if (box.x0 == box.x1 || box.y0 == box.y1) {
          this->change_(0, box.x0, box.x1);
          this->change_(1, box.y0, box.y1);
          continue;
        }
        const Cut cut = this->divide_(box);
        const int32_t x = box.x0 + cut.x;
        const int32_t y = box.y0 + cut.y;
        this->boxes_.push_back({.x0 = x, .x1 = box.x1, .y0 = y, .y1 = box.y1, .whole = cut.tailWhole});
        this->boxes_.push_back({.x0 = box.x0, .x1 = x, .y0 = box.y0, .y1 = y, .whole = cut.headWhole});
      }
    }

    /** The diagonals x - y a search of cost `cost` can be on, in a box `n` by `m`: every second one from low to high.
     */
    static int32_t low_(int32_t cost, int32_t m) noexcept { return cost <= m ? -cost : ((cost - m) & 1) - m; }
    static int32_t high_(int32_t cost, int32_t n) noexcept { return cost <= n ? cost : n - ((cost - n) & 1); }

    /** Searches a box from both its corners at once until the two meet, or git would have stopped. */
    Cut divide_(const Box & box) {
      this->reached_[0][this->middle_] = 0;
      this->reached_[1][this->middle_] = 0;
      for (int32_t cost = 1;; ++cost) {
        Cut cut{.x = 0, .y = 0, .headWhole = true, .tailWhole = true};
        bool ran = false;
        if (this->advance_<false>(box, cost, ran, cut) || this->advance_<true>(box, cost, ran, cut)) {
          return cut;
        }
        if (box.whole) {
          continue;
        }
        if (
          ran && cost > MIN_COST && (this->landmark_<false>(box, cost, cut) || this->landmark_<true>(box, cost, cut))
        ) {
          return cut;
        }
        if (cost >= this->limit_) [[unlikely]] {
          return this->furthest_(box, cost);
        }
      }
    }

    /**
     * Moves one search on by a cost of 1, each diagonal as far as equal lines go. TAIL's is that of the box turned
     * round, from its last corner. True when it meets the other: `cut` is where. `ran`: it crossed a long equal run.
     */
    template <bool TAIL>
    bool advance_(const Box & box, int32_t cost, bool & ran, Cut & cut) noexcept {
      const int32_t n = box.x1 - box.x0;
      const int32_t m = box.y1 - box.y0;
      const int32_t low = low_(cost, m);
      const int32_t high = high_(cost, n);
      int32_t * const reached = this->reached_[TAIL ? 1 : 0].data() + this->middle_;
      const int32_t * const other = this->reached_[TAIL ? 0 : 1].data() + this->middle_;
      const uint32_t * const xs = TAIL ? this->x_ + box.x1 - 1 : this->x_ + box.x0;
      const uint32_t * const ys = TAIL ? this->y_ + box.y1 - 1 : this->y_ + box.y0;
      static constexpr ptrdiff_t STEP = TAIL ? -1 : 1;
      if (cost <= m) {
        reached[low - 1] = -1;
      }
      if (cost <= n) {
        reached[high + 1] = -1;
      }
      // The two can meet here when the other's last cost and this one add up to the parity of n - m.
      const int32_t turned = n - m;
      const bool meets = ((turned & 1) != 0) != TAIL;
      const int32_t otherCost = TAIL ? cost : cost - 1;
      const int32_t otherLow = low_(otherCost, m);
      const int32_t otherHigh = high_(otherCost, n);
      // Both go from the box's highest diagonal down: of two meetings at one cost the first counts.
      for (int32_t i = low; i <= high; i += 2) {
        const int32_t k = TAIL ? i : low + high - i;
        const int32_t start = reached[k - 1] >= reached[k + 1] ? reached[k - 1] + 1 : reached[k + 1];
        int32_t x = start;
        int32_t y = x - k;
        while (x < n && y < m && xs[x * STEP] == ys[y * STEP]) {
          ++x;
          ++y;
        }
        ran |= x - start > LONG_RUN;
        reached[k] = x;
        if (meets && turned - k >= otherLow && turned - k <= otherHigh && x + other[turned - k] >= n) {
          cut.x = TAIL ? n - x : x;
          cut.y = TAIL ? m - y : y;
          return true;
        }
      }
      return false;
    }

    /** Where one search went furthest for its cost right after a long equal run; false when nowhere far enough. */
    template <bool TAIL>
    bool landmark_(const Box & box, int32_t cost, Cut & cut) const noexcept {
      const int32_t n = box.x1 - box.x0;
      const int32_t m = box.y1 - box.y0;
      const int32_t low = low_(cost, m);
      const int32_t high = high_(cost, n);
      const int32_t * const reached = this->reached_[TAIL ? 1 : 0].data() + this->middle_;
      const uint32_t * const xs = TAIL ? this->x_ + box.x1 - 1 : this->x_ + box.x0;
      const uint32_t * const ys = TAIL ? this->y_ + box.y1 - 1 : this->y_ + box.y0;
      static constexpr ptrdiff_t STEP = TAIL ? -1 : 1;
      int32_t best = WELL_REACHED * cost;
      bool found = false;
      for (int32_t i = low; i <= high; i += 2) {
        const int32_t k = TAIL ? i : low + high - i;
        const int32_t x = reached[k];
        const int32_t y = x - k;
        const int32_t worth = x + y - std::abs(k);
        if (worth <= best || x < LONG_RUN || x >= n || y < LONG_RUN || y >= m) {
          continue;
        }
        int32_t run = 0;
        while (run < LONG_RUN && xs[(x - 1 - run) * STEP] == ys[(y - 1 - run) * STEP]) {
          ++run;
        }
        if (run == LONG_RUN) {
          best = worth;
          cut = {.x = TAIL ? n - x : x, .y = TAIL ? m - y : y, .headWhole = !TAIL, .tailWhole = TAIL};
          found = true;
        }
      }
      return found;
    }

    /** The furthest point of both searches. */
    Cut furthest_(const Box & box, int32_t cost) const noexcept {
      const int32_t n = box.x1 - box.x0;
      const int32_t m = box.y1 - box.y0;
      const int32_t low = low_(cost, m);
      const int32_t high = high_(cost, n);
      int32_t far[2] = {-1, -1};
      int32_t at[2] = {0, 0};
      for (unsigned s = 0; s < 2; ++s) {
        const int32_t * const reached = this->reached_[s].data() + this->middle_;
        for (int32_t i = low; i <= high; i += 2) {
          const int32_t k = s != 0 ? i : low + high - i;
          const int32_t x = std::min({reached[k], n, m + k});
          if (x + x - k > far[s]) {
            far[s] = x + x - k;
            at[s] = x;
          }
        }
      }
      const bool tail = far[0] <= far[1];
      const int32_t x = at[tail ? 1 : 0];
      const int32_t y = far[tail ? 1 : 0] - x;
      return {.x = tail ? n - x : x, .y = tail ? m - y : y, .headWhole = !tail, .tailWhole = tail};
    }

    /** The search of patience or of histogram: Myers' only in the parts these leave, each as two texts of its own. */
    void anchor_(bool patience) {
      for (Side & side : this->sides_) {
        side.changed.assign(this->wanted_ ? side.lines : 0, 0);
      }
      const auto change = [this](uint32_t s, uint32_t from, uint32_t count) {
        (s == 0 ? this->removed : this->added) += count;
        if (this->wanted_) {
          std::fill_n(this->sides_[s].changed.begin() + from, count, uint8_t{1});
        }
      };
      this->anchors_.run(
        this->sides_[0].ids,
        this->sides_[1].ids,
        this->lines_.size(),
        patience,
        [&](const GitAnchors::Part & part) {
          change(0, static_cast<uint32_t>(part.x0), static_cast<uint32_t>(part.x1 - part.x0));
          change(1, static_cast<uint32_t>(part.y0), static_cast<uint32_t>(part.y1 - part.y0));
        },
        [&](const GitAnchors::Part & part) {
          GitLineDiff & inner =
            this->compareInner_(textOf_(this->sides_[0], part.x0, part.x1), textOf_(this->sides_[1], part.y0, part.y1));
          if (!this->wanted_) {
            this->removed += inner.removed;
            this->added += inner.added;
            return;
          }
          for (uint32_t s = 0; s < 2; ++s) {
            auto at = static_cast<uint32_t>(s == 0 ? part.x0 : part.y0);
            for (const Group & group : inner.sides_[s].groups) {
              change(s, at + static_cast<uint32_t>(group.at), static_cast<uint32_t>(group.size));
              at += static_cast<uint32_t>(group.size);
            }
          }
        }
      );
    }

    /** The compared lines [from, to) of a text. */
    static std::string_view textOf_(const Side & side, int32_t from, int32_t to) noexcept {
      return {side.data + side.starts[from], side.starts[to] - side.starts[from]};
    }

    /** Compares parts of both texts by Myers as two texts of their own, their groups, where wanted, in sides_[0] for
     *  `from` and counted from the parts' first lines. */
    GitLineDiff & compareInner_(std::string_view from, std::string_view to) {
      if (!this->inner_) {
        this->inner_ = std::make_unique<GitLineDiff>();
      }
      GitLineDiff & inner = *this->inner_;
      inner.wanted_ = this->wanted_;
      if (inner.find_(from, to, GitLineAlgorithm::MYERS) && this->wanted_) {
        const auto head = static_cast<int32_t>(git_count_lines(from.data(), 0, inner.sides_[0].begin));
        for (Side & side : inner.sides_) {
          for (Group & group : side.groups) {
            group.at += head;
          }
        }
      }
      return inner;
    }

    static void group_(Side & side) {
      side.groups.clear();
      const uint8_t * const changed = side.changed.data();
      int32_t at = 0;
      for (uint32_t i = 0; i < side.lines; ++i) {
        if (changed[i] == 0) {
          ++at;
        } else if (!side.groups.empty() && side.groups.back().at == at) {
          ++side.groups.back().size;
        } else {
          side.groups.push_back({.at = at, .size = 1});
        }
      }
    }

    /** A line by its number from the first compared one, negative in the equal head; empty past the text's ends. */
    std::string_view line_(const Side & side, int32_t i) {
      if (i >= 0 && static_cast<uint32_t>(i) < side.lines) [[likely]] {
        return {side.data + side.starts[i], side.starts[i + 1] - side.starts[i]};
      }
      if (i < 0) {
        std::vector<uint32_t> & before = this->before_;
        const auto wanted = static_cast<size_t>(-static_cast<int64_t>(i));
        while (before.size() <= wanted) {
          uint32_t begin = before.back();
          if (begin == 0) {
            return {};
          }
          for (--begin; begin != 0 && side.data[begin - 1] != '\n';) {
            --begin;
          }
          before.push_back(begin);
        }
        return {side.data + before[wanted], before[wanted - 1] - before[wanted]};
      }
      std::vector<uint32_t> & after = this->after_;
      const size_t wanted = static_cast<uint32_t>(i) - side.lines;
      const char * const data = side.data + side.end;
      const uint32_t size = side.size - side.end;
      while (after.size() <= wanted + 1) {
        const uint32_t begin = after.back();
        if (begin == size) {
          return {};
        }
        const auto * const lf = static_cast<const char *>(std::memchr(data + begin, '\n', size - begin));
        after.push_back(lf != nullptr ? static_cast<uint32_t>(lf - data) + 1 : size);
      }
      return {data + after[wanted], after[wanted + 1] - after[wanted]};
    }

    bool sameLine_(const Side & side, int32_t i, int32_t j) {
      const std::string_view line = this->line_(side, i);
      return !line.empty() && line == this->line_(side, j);
    }

    /**
     * Slides each group to where git shows it: joined with those it can reach, then beside a change of the other text,
     * else where its ends fit the indentation best, the lowest of equal places. `rematches`: one that slid beside a
     * group it was not beside may hold lines equal to that one's: the two are compared again (git 2.54 and later).
     */
    void settle_(uint32_t s, bool rematches) {
      Side & side = this->sides_[s];
      this->before_.assign(1, side.begin);
      this->after_.assign(1, 0);
      Settling own{.groups = side.groups};
      Settling other{.groups = this->sides_[1 - s].groups};  // settled: those not after this one's lowest place
      while (own.more()) {
        Group group = own.take();
        const int32_t found = group.at;
        int32_t top = 0;
        int32_t size = 0;
        do {
          size = group.size;
          while (this->sameLine_(side, own.changed + group.at - 1, own.changed + group.at + group.size - 1)) {
            --group.at;
            if (own.settled != 0 && own.last().at == group.at) {
              group.size += own.drop().size;
            }
          }
          top = group.at;
          while (this->sameLine_(side, own.changed + group.at + group.size, own.changed + group.at)) {
            ++group.at;
            if (own.more() && own.nextAt() == group.at) {
              group.size += own.take().size;
            }
          }
        } while (size != group.size);
        if (top != group.at || (rematches && group.at != found)) {
          while (other.more() && other.nextAt() <= group.at) {
            other.put(other.take());
          }
          // Two groups joined may not reach as low as the first one alone did.
          while (other.settled != 0 && other.last().at > group.at) [[unlikely]] {
            other.back();
          }
          if (other.settled != 0 && other.last().at >= top) {
            group.at = other.last().at;
            if (rematches && group.at != found) {
              this->rematch_(s, group, own, other);
              continue;
            }
          } else if (top != group.at && this->indents_) {
            group.at = this->bestPlace_(side, group, own.changed, top);
          }
        }
        own.put(group);
      }
      own.close();
      other.close();
      this->groupMoves += own.moves + other.moves;
    }

    /**
     * Compares `group` of the text `s` with the one beside it in the other text, the last settled there: puts what is
     * left of both, and has all groups after them follow. git takes the text whose groups slide for the old one, which
     * decides between equal answers.
     */
    void rematch_(uint32_t s, const Group & group, Settling & own, Settling & other) {
      const Group with = other.drop();
      const int32_t begin = own.changed + group.at;
      const int32_t withBegin = other.changed + with.at;
      GitLineDiff & inner = this->compareInner_(
        textOf_(this->sides_[s], begin, begin + group.size),
        textOf_(this->sides_[1 - s], withBegin, withBegin + with.size)
      );
      const int32_t equal = group.size - static_cast<int32_t>(inner.removed);
      this->removed -= static_cast<uint32_t>(equal);
      this->added -= static_cast<uint32_t>(equal);
      for (uint32_t i = 0; i < 2; ++i) {
        Settling & left = i == 0 ? own : other;
        for (const Group & part : inner.sides_[i].groups) {
          left.put({.at = part.at + group.at, .size = part.size});
        }
        left.lower += equal;
      }
    }

    /** How well a text reads when cut before a line: the lower the better. */
    struct Fit {
      int32_t indent = 0;
      int32_t penalty = 0;
    };

    int32_t bestPlace_(const Side & side, const Group & group, int32_t above, int32_t top) {
      static constexpr int32_t MAX_SLIDE = 100;
      static constexpr int32_t INDENT_WEIGHT = 60;
      int32_t best = 0;
      Fit bestFit;
      const int32_t first = std::max({top, group.at - group.size - 1, group.at - MAX_SLIDE});
      for (int32_t at = first; at <= group.at; ++at) {
        Fit fit;
        this->addFit_(side, above + at + group.size, fit);
        this->addFit_(side, above + at, fit);
        const int32_t deeper = fit.indent > bestFit.indent ? 1 : (fit.indent < bestFit.indent ? -1 : 0);
        if (at == first || (INDENT_WEIGHT * deeper) + fit.penalty <= bestFit.penalty) {
          best = at;
          bestFit = fit;
        }
      }
      return best;
    }

    /** The blank lines from line `i` on, `step` by `step`, and the indentation of the first one after them. */
    struct Blanks {
      int32_t count = 0;
      int32_t indent = -1;  // -1: the text ends
    };

    Blanks blanks_(const Side & side, int32_t i, int32_t step) {
      static constexpr int32_t MAX_BLANKS = 20;
      Blanks out;
      for (std::string_view line; !(line = this->line_(side, i)).empty(); i += step) {
        out.indent = indentOf_(line);
        if (out.indent >= 0) {
          break;
        }
        if (++out.count == MAX_BLANKS) {
          out.indent = 0;
          break;
        }
      }
      return out;
    }

    /** The columns a line is indented by; -1 for a blank one. */
    static int32_t indentOf_(std::string_view line) noexcept {
      static constexpr int32_t MAX_INDENT = 200;
      int32_t columns = 0;
      for (const char c : line) {
        if (c == ' ') {
          ++columns;
        } else if (c == '\t') {
          columns += 8 - (columns % 8);
        } else if (c != '\n' && c != '\r') {
          return columns;
        }
        if (columns >= MAX_INDENT) {
          return MAX_INDENT;
        }
      }
      return -1;
    }

    /** Adds how a cut before line `i` reads; the weights are git's, tuned on people's choices. */
    void addFit_(const Side & side, int32_t i, Fit & fit) {
      const std::string_view line = this->line_(side, i);
      const int32_t own = line.empty() ? -1 : indentOf_(line);
      const Blanks before = this->blanks_(side, i - 1, -1);
      const Blanks after = line.empty() ? Blanks{} : this->blanks_(side, i + 1, 1);
      const int32_t blanksAfter = own < 0 ? after.count + 1 : 0;
      const int32_t blanks = before.count + blanksAfter;
      const int32_t indent = own < 0 ? after.indent : own;
      fit.indent += indent;
      fit.penalty += (blanksAfter * 6) - (blanks * 30);
      if (line.empty()) {
        fit.penalty += 21;
      }
      if (before.indent < 0) {
        fit.penalty += before.count == 0 ? 1 : 0;
      } else if (indent > before.indent) {
        fit.penalty += blanks != 0 ? 10 : -4;
      } else if (indent >= 0 && indent < before.indent) {
        const bool block = after.indent > indent;  // the line after is deeper: it opens one
        fit.penalty += blanks != 0 ? 17 : (block ? 24 : 23);
      }
    }

    /** Pairs both texts' groups into hunks. */
    void tell_() {
      const std::vector<Group> & olds = this->sides_[0].groups;
      const std::vector<Group> & news = this->sides_[1].groups;
      const uint32_t head = git_count_lines(this->sides_[0].data, 0, this->sides_[0].begin);
      this->head_ = head;
      uint32_t oldSum = 0;
      uint32_t newSum = 0;
      for (size_t i = 0, j = 0; i < olds.size() || j < news.size();) {
        const bool isOld = i < olds.size() && (j == news.size() || olds[i].at <= news[j].at);
        const bool isNew = j < news.size() && (i == olds.size() || news[j].at <= olds[i].at);
        const uint32_t at = head + static_cast<uint32_t>(isOld ? olds[i].at : news[j].at);
        const uint32_t oldCount = isOld ? static_cast<uint32_t>(olds[i++].size) : 0;
        const uint32_t newCount = isNew ? static_cast<uint32_t>(news[j++].size) : 0;
        this->hunks.push_back({
          .oldStart = at + oldSum + (oldCount != 0 ? 1U : 0U),
          .oldCount = oldCount,
          .newStart = at + newSum + (newCount != 0 ? 1U : 0U),
          .newCount = newCount,
        });
        oldSum += oldCount;
        newSum += newCount;
      }
    }

    Side sides_[2];
    bool wanted_ = false;  // the groups are: for hunks, and for histogram's counts
    bool indents_ = true;  // GitLineRules'
    bool trims_ = false;  // as git -U0, of the equal end
    uint32_t head_ = 0;  // the lines before the first compared one, once the hunks are told
    std::vector<Line> lines_;  // by id
    std::vector<Slot> slots_;
    std::vector<uint64_t> filter_;  // a bit per key_ of a known line
    std::vector<uint32_t> lacked_;
    const uint32_t * x_ = nullptr;  // both texts' kept ids
    const uint32_t * y_ = nullptr;
    int32_t limit_ = 0;  // the cost git stops a search at
    int32_t middle_ = 0;  // of reached_: the diagonal 0
    std::vector<int32_t> reached_[2];  // how far each search is on each diagonal
    std::vector<Box> boxes_;
    GitAnchors anchors_;
    std::unique_ptr<GitLineDiff> inner_;  // of the parts anchors_ leaves
    std::vector<uint32_t> before_;  // where the last lines of the equal head begin, from its end back
    std::vector<uint32_t> after_;  // where the first lines of the equal tail begin, from its start
  };
}  // namespace fast_fs_hash

#endif
