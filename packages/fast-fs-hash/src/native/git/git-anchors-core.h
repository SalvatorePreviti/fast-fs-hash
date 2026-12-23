/**
 * git-anchors-core.h — two texts cut at lines both have, as git diff's histogram algorithm chooses them (after JGit's
 * HistogramDiff, NOTICES.md) and its patience (Bram Cohen's).
 */

#ifndef _FAST_FS_HASH_GIT_ANCHORS_CORE_H
#define _FAST_FS_HASH_GIT_ANCHORS_CORE_H

#include "core/includes.h"
#include "core/NonCopyable.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace fast_fs_hash {

  /** Cuts pairs of texts, given as a number for each line, one pair at a time, and keeps its memory between them. */
  class GitAnchors : NonCopyable {
   public:
    /** The lines [x0, x1) of the old text and [y0, y1) of the new. */
    struct Part {
      int32_t x0;
      int32_t x1;
      int32_t y0;
      int32_t y1;
    };

    /**
     * Cuts the texts `x` and `y`, all numbers below `ids`. `changed(part)` is told of each part with no line in
     * common, one side of it empty or not, `left(part)` of each that git compares by its default algorithm.
     */
    template <typename Changed, typename Left>
    void run(
      const std::vector<uint32_t> & x,
      const std::vector<uint32_t> & y,
      size_t ids,
      bool patience,
      Changed changed,
      Left left
    ) {
      this->x_ = x.data();
      this->y_ = y.data();
      this->next_.resize(x.size());
      this->olds_.assign(ids, Seen{});
      this->news_.assign(patience ? ids : 0, Seen{});
      this->parts_.clear();
      this->parts_.push_back(
        {.x0 = 0, .x1 = static_cast<int32_t>(x.size()), .y0 = 0, .y1 = static_cast<int32_t>(y.size())}
      );
      while (!this->parts_.empty()) {
        const Part part = this->parts_.back();
        this->parts_.pop_back();
        if (part.x0 == part.x1 || part.y0 == part.y1) {
          changed(part);
          continue;
        }
        const Found found = patience ? this->patience_(part) : this->histogram_(part);
        if (found == Found::NOTHING) {
          changed(part);
        } else if (found == Found::COMMON) {
          left(part);
        }
      }
    }

   private:
    /** What a part has: no line in common, only ones this does not cut at, or a cut, the parts beside it pushed. */
    enum class Found : uint8_t { NOTHING, COMMON, CUT };

    /** A line within a part of one text. */
    struct Seen {
      int32_t first;
      int32_t count;
    };

    static constexpr int32_t NONE = -1;
    static constexpr int32_t MOST = 64;  // no cut at lines the old text has more often

    /** Tells `seen` the lines [from, to), and next_ the next equal one of each where `linked`. */
    template <bool LINKED>
    void tally_(std::vector<Seen> & seen, const uint32_t * ids, int32_t from, int32_t to) noexcept {
      for (int32_t i = to; i-- > from;) {
        Seen & line = seen[ids[i]];
        if constexpr (LINKED) {
          this->next_[i] = line.count != 0 ? line.first : NONE;
        }
        line.first = i;
        ++line.count;
      }
    }

    static void forget_(std::vector<Seen> & seen, const uint32_t * ids, int32_t from, int32_t to) noexcept {
      for (int32_t i = from; i < to; ++i) {
        seen[ids[i]].count = 0;
      }
    }

    void push_(const Part & part) {
      if (part.x0 != part.x1 || part.y0 != part.y1) {
        this->parts_.push_back(part);
      }
    }

    /** Cuts at the run of equal lines whose rarest line the old text has least often, the first of the longest such. */
    Found histogram_(const Part & part) {
      const uint32_t * const x = this->x_;
      const uint32_t * const y = this->y_;
      this->tally_<true>(this->olds_, x, part.x0, part.x1);
      const Seen * const olds = this->olds_.data();
      Part best{};
      int32_t rarest = MOST + 1;  // how often the old text has the rarest line of `best`
      bool common = false;
      for (int32_t at = part.y0, after = 0; at < part.y1; at = after) {
        after = at + 1;
        const Seen line = olds[y[at]];
        common |= line.count != 0;
        if (line.count == 0 || line.count > rarest) {
          continue;
        }
        for (int32_t i = line.first; i != NONE;) {
          Part run{.x0 = i, .x1 = i + 1, .y0 = at, .y1 = at + 1};
          int32_t count = line.count;
          while (run.x0 > part.x0 && run.y0 > part.y0 && x[run.x0 - 1] == y[run.y0 - 1]) {
            --run.x0;
            --run.y0;
            count = std::min(count, olds[x[run.x0]].count);
          }
          while (run.x1 < part.x1 && run.y1 < part.y1 && x[run.x1] == y[run.y1]) {
            count = std::min(count, olds[x[run.x1]].count);
            ++run.x1;
            ++run.y1;
          }
          after = std::max(after, run.y1);
          if (run.x1 - run.x0 > best.x1 - best.x0 || count < rarest) {
            best = run;
            rarest = count;
          }
          do {
            i = this->next_[i];
          } while (i != NONE && i < run.x1);
        }
      }
      forget_(this->olds_, x, part.x0, part.x1);
      if (!common) {
        return Found::NOTHING;
      }
      if (rarest > MOST) {
        return Found::COMMON;
      }
      this->push_({.x0 = best.x1, .x1 = part.x1, .y0 = best.y1, .y1 = part.y1});
      this->push_({.x0 = part.x0, .x1 = best.x0, .y0 = part.y0, .y1 = best.y0});
      return Found::CUT;
    }

    /** Cuts at the lines each side has once, at the most of them that come in one order in both. */
    Found patience_(const Part & part) {
      const uint32_t * const x = this->x_;
      const uint32_t * const y = this->y_;
      this->tally_<false>(this->olds_, x, part.x0, part.x1);
      this->tally_<false>(this->news_, y, part.y0, part.y1);
      const Seen * const olds = this->olds_.data();
      const Seen * const news = this->news_.data();
      // The last line of the best sequence of each length so far, next_ being the line before each in its own
      std::vector<int32_t> & ends = this->ends_;
      ends.clear();
      bool common = false;
      for (int32_t i = part.x0; i < part.x1; ++i) {
        const Seen line = news[x[i]];
        common |= line.count != 0;
        if (line.count != 1 || olds[x[i]].count != 1) {
          continue;
        }
        const auto place = std::ranges::lower_bound(ends, line.first, {}, [&](int32_t end) {
          return news[x[end]].first;
        });
        this->next_[i] = place == ends.begin() ? NONE : *(place - 1);
        if (place == ends.end()) {
          ends.push_back(i);
        } else {
          *place = i;
        }
      }
      // From the last line of the longest back, each gap less the equal lines at its ends
      Part gap{.x0 = part.x0, .x1 = part.x1, .y0 = part.y0, .y1 = part.y1};
      for (int32_t i = ends.empty() ? NONE : ends.back(); !ends.empty();) {
        const int32_t at = i != NONE ? news[x[i]].first : NONE;
        gap.x0 = i != NONE ? i + 1 : part.x0;
        gap.y0 = i != NONE ? at + 1 : part.y0;
        Part inner = gap;
        while (gap.x1 != part.x1 && inner.x0 < inner.x1 && inner.y0 < inner.y1 && x[inner.x1 - 1] == y[inner.y1 - 1]) {
          --inner.x1;
          --inner.y1;
        }
        while (inner.x0 < inner.x1 && inner.y0 < inner.y1 && x[inner.x0] == y[inner.y0]) {
          ++inner.x0;
          ++inner.y0;
        }
        this->push_(inner);
        if (i == NONE) {
          break;
        }
        gap.x1 = i;
        gap.y1 = at;
        i = this->next_[i];
      }
      forget_(this->olds_, x, part.x0, part.x1);
      forget_(this->news_, y, part.y0, part.y1);
      return !ends.empty() ? Found::CUT : common ? Found::COMMON : Found::NOTHING;
    }

    const uint32_t * x_ = nullptr;
    const uint32_t * y_ = nullptr;
    std::vector<Part> parts_;  // left to cut
    std::vector<Seen> olds_;  // by line number, those of the part being cut, else a count of 0
    std::vector<Seen> news_;
    std::vector<int32_t> next_;  // by old line
    std::vector<int32_t> ends_;
  };
}  // namespace fast_fs_hash

#endif
