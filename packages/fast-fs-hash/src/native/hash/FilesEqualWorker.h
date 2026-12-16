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

  class FilesEqualWorker final : public AddonWorker {
   public:
    FilesEqualWorker(Napi::Env env, Napi::Promise::Deferred deferred, std::string pathA, std::string pathB) :
      AddonWorker(env, deferred), pathA_(std::move(pathA)), pathB_(std::move(pathB)) {}

    static_assert(
      READ_BUFFER_SIZE <= ThreadPool::THREAD_STACK_SIZE - (64 * 1024), "read buffer exceeds pool thread usable stack"
    );

   protected:
    void Execute() override {
      // Open both files
      FfshFile fileA(this->pathA_.c_str());
      if (!fileA) [[unlikely]] {
        this->signal();
        return;
      }
      FfshFile fileB(this->pathB_.c_str());
      if (!fileB) [[unlikely]] {
        this->signal();
        return;
      }

      // Compare sizes via fstat
      const int64_t sizeA = fileA.fsize();
      const int64_t sizeB = fileB.fsize();
      if (sizeA < 0 || sizeB < 0 || sizeA != sizeB) [[unlikely]] {
        this->signal();
        return;
      }

      // Both empty → equal
      if (sizeA == 0) [[unlikely]] {
        this->result_ = true;
        this->signal();
        return;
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
          this->signal();
          return;
        }

        const int64_t readB = fileB.read_at_most(bufB, static_cast<size_t>(readA));
        if (readB != readA) [[unlikely]] {
          this->signal();
          return;
        }

        if (memcmp(bufA, bufB, static_cast<size_t>(readA)) != 0) {
          this->signal();
          return;
        }

        remaining -= readA;
      }

      this->result_ = true;
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(Napi::Boolean::New(Napi::Env(this->env), this->result_)); }

   private:
    std::string pathA_;
    std::string pathB_;
    bool result_ = false;
  };

}  // namespace fast_fs_hash

#endif
