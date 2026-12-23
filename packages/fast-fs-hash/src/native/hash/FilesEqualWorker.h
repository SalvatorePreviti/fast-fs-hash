/**
 * FilesEqualWorker: async worker that compares two files for byte-equality.
 *
 * Opens both files on the pool thread, compares sizes via fstat, then reads
 * both files in lockstep chunks and memcmps. Returns false if either file
 * cannot be opened/read or if sizes differ.
 *
 * Uses two half-buffers (64 KiB each) from the stack-allocated read buffer
 * to avoid any heap allocation on the hot path.
 */

#ifndef _FAST_FS_HASH_FILES_EQUAL_WORKER_H
#define _FAST_FS_HASH_FILES_EQUAL_WORKER_H

#include <utility>

#include "core/includes.h"
#include "io/FfshFile.h"
#include "core/AddonWorker.h"

namespace fast_fs_hash {

  /** Tells `done` whether two files hold the same bytes: false when one cannot be opened or read. It is told before the
   *  files close, which would keep an answer of 60 µs waiting 5 more. */
  template <typename Done>
  inline void files_equal_run(const std::string & pathA, const std::string & pathB, const Done & done) noexcept {
    // Open both files
    FfshFile fileA(pathA.c_str());
    if (!fileA) [[unlikely]] {
      return done(false);
    }
    FfshFile fileB(pathB.c_str());
    if (!fileB) [[unlikely]] {
      return done(false);
    }

    // Compare sizes via fstat
    const int64_t sizeA = fileA.fsize();
    const int64_t sizeB = fileB.fsize();
    if (sizeA < 0 || sizeB < 0 || sizeA != sizeB) [[unlikely]] {
      return done(false);
    }

    // Both empty → equal
    if (sizeA == 0) [[unlikely]] {
      return done(true);
    }

    ThreadPool::long_bytes(static_cast<uint64_t>(sizeA));

    // Split the stack buffer into two halves for interleaved reading
    alignas(64) uint8_t buf[READ_BUFFER_SIZE];
    static constexpr size_t HALF = READ_BUFFER_SIZE / 2;
    uint8_t * bufA = buf;
    uint8_t * bufB = buf + HALF;

    int64_t remaining = sizeA;
    while (remaining > 0) {
      const size_t toRead = std::cmp_less(remaining, HALF) ? static_cast<size_t>(remaining) : HALF;

      const int64_t readA = fileA.read_at_most(bufA, toRead);
      if (readA <= 0) [[unlikely]] {
        return done(false);
      }

      const int64_t readB = fileB.read_at_most(bufB, static_cast<size_t>(readA));
      if (readB != readA) [[unlikely]] {
        return done(false);
      }

      if (memcmp(bufA, bufB, static_cast<size_t>(readA)) != 0) {
        return done(false);
      }

      remaining -= readA;
    }

    done(true);
  }

  class FilesEqualWorker final : public AddonWorker {
   public:
    FilesEqualWorker(Napi::Env env, Napi::Promise::Deferred deferred, std::string pathA, std::string pathB) :
      AddonWorker(env, deferred), pathA_(std::move(pathA)), pathB_(std::move(pathB)) {}

    static_assert(
      READ_BUFFER_SIZE <= ThreadPool::THREAD_STACK_SIZE - (64 * 1024), "read buffer exceeds pool thread usable stack"
    );

   protected:
    void Execute() override {
      files_equal_run(this->pathA_, this->pathB_, [this](bool equal) noexcept {
        this->result_ = equal;
        this->signal();
      });
    }

    void OnOK() override { this->deferred.Resolve(Napi::Boolean::New(Napi::Env(this->env), this->result_)); }

   private:
    std::string pathA_;
    std::string pathB_;
    bool result_ = false;
  };

}  // namespace fast_fs_hash

#endif
