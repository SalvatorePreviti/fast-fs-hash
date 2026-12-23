/**
 * git-limits.h — the sizes past which the git reader takes another way to the same answer, or none.
 */

#ifndef _FAST_FS_HASH_GIT_LIMITS_H
#define _FAST_FS_HASH_GIT_LIMITS_H

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>

namespace fast_fs_hash {

  /** Each size limit, an index of git_limits_. */
  enum GitLimit : uint8_t {
    /** The most of an answer copied into a Buffer: past it the bytes are handed to one that frees them, as node gives
     *  memory of ours back in a later tick alone, and a copy would hold them twice. */
    GIT_LIMIT_COPY,
    /** The most of a filter's texts kept: past it a file is asked again at each read. */
    GIT_LIMIT_FILTER_KEPT,
    /** The most read at once of a small file of git's own, which names no limit but for rules and a `.git` file. No
     *  real one comes near, and its size must size no allocation: past it only git can tell. Past it too packed-refs
     *  is not read whole up front: a sorted one is looked up in pieces. */
    GIT_LIMIT_READ,
    /** The longest text in UTF-8 that a V8 string holds on every platform: v8::String::kMaxLength on 32 bits, in
     *  UTF-16 units, which a UTF-8 text has no more of than bytes. Past it a text answer is a Buffer. */
    GIT_LIMIT_TEXT_STRING,
    /** The sizes of the bytes a diff keeps from weighing its objects, before any is counted: past it, read again
     *  when counted. */
    GIT_LIMIT_DIFF_HELD,
    /** The largest text whose lines are compared: git fails at a larger one (MAX_XDIFF_SIZE). */
    GIT_LIMIT_LINES,
    /** The size past which a blob's start (at most 129 KiB) is read alone where it may tell the answer: that a file is
     *  not the blob, that a side is binary. Where the starts are alike it is the cost: run on and off, within noise
     *  (±2%) for 16 MiB files. */
    GIT_LIMIT_START,
    /** The largest object or delta that each thread counting lines reads by itself, beside the others: past it they are
     *  read one at a time, as each thread holds what it makes one of. */
    GIT_LIMIT_THREAD_OBJECT,
    /** The bytes, both sides', of the changes whose lines threads count at once, but for small ones, up to a 16th of
     * it: past it a change waits, a larger one to be alone. Eight of 37 MB: 128 MiB takes 30 MB more than 64, which
     * made the call 1.3 to 1.4 times longer, and is as fast as 256. */
    GIT_LIMIT_DIFF_ROOM,
    /** The bytes past which a pack being written is ended and another begun, as it is held whole until then. */
    GIT_LIMIT_PACK,
    GIT_LIMIT_COUNT,
  };

  /** The limits as shipped, by GitLimit. */
  inline constexpr std::array<uint64_t, GIT_LIMIT_COUNT> GIT_LIMITS_SHIPPED = {
    uint64_t{64} << 20,
    uint64_t{64} << 20,
    uint64_t{512} << 20,
    (uint64_t{1} << 28) - 16,
    uint64_t{32} << 20,
    uint64_t{1023} << 20,
    uint64_t{16} << 20,
    uint64_t{4} << 20,
    uint64_t{128} << 20,
    uint64_t{64} << 20,
  };

  /** The limits in force: the shipped ones but in a test, which sets them small (gitLimitsForTests, in a process of
   *  its own) to reach each way at a few KiB. Relaxed loads: one memory read per call where a constant was. */
  inline std::array<std::atomic<uint64_t>, GIT_LIMIT_COUNT> git_limits_ = {
    GIT_LIMITS_SHIPPED[0],
    GIT_LIMITS_SHIPPED[1],
    GIT_LIMITS_SHIPPED[2],
    GIT_LIMITS_SHIPPED[3],
    GIT_LIMITS_SHIPPED[4],
    GIT_LIMITS_SHIPPED[5],
    GIT_LIMITS_SHIPPED[6],
    GIT_LIMITS_SHIPPED[7],
    GIT_LIMITS_SHIPPED[8],
    GIT_LIMITS_SHIPPED[9],
  };
  static_assert(GIT_LIMIT_COUNT == 10, "git_limits_ starts each at its shipped value");

  /** The limit `which` in force. */
  inline uint64_t git_limit_(GitLimit which) noexcept { return git_limits_[which].load(std::memory_order_relaxed); }

  /** The limit `which` in force, as a size of memory: every limit is below SIZE_MAX on 32 bits too. */
  inline size_t git_size_limit_(GitLimit which) noexcept { return static_cast<size_t>(git_limit_(which)); }

}  // namespace fast_fs_hash

#endif
