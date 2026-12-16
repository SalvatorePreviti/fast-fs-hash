#ifndef _FAST_FS_HASH_OWNED_BUF_H
#define _FAST_FS_HASH_OWNED_BUF_H

#include <algorithm>

#include "core/includes.h"

namespace fast_fs_hash {

  /**
   * RAII wrapper for a malloc'd buffer with tracked length.
   * Move-only. Automatically frees on destruction.
   * Supports release (transfer ownership out).
   *
   * Template parameter T is the element type (default: uint8_t).
   * Length is in elements, not bytes.
   */
  template <typename T = uint8_t>
  struct OwnedBuf : NonCopyable {
    T * ptr = nullptr;
    size_t len = 0;

    OwnedBuf() noexcept = default;

    /** Allocate zeroed buffer of `count` elements (calloc). */
    static OwnedBuf calloc(size_t count) noexcept {
      OwnedBuf buf;
      if (count > 0) {
        buf.ptr = static_cast<T *>(::calloc(count, sizeof(T)));
        if (buf.ptr) {
          buf.len = count;
        }
      }
      return buf;
    }

    /** Allocate uninitialized buffer of `count` elements (malloc). */
    static OwnedBuf alloc(size_t count) noexcept {
      OwnedBuf buf;
      if (count > 0) {
        if constexpr (sizeof(T) > 1) {
          if (count > SIZE_MAX / sizeof(T)) [[unlikely]] {
            return buf;
          }
        }
        buf.ptr = static_cast<T *>(::malloc(count * sizeof(T)));
        if (buf.ptr) {
          buf.len = count;
        }
      }
      return buf;
    }

    /** Take ownership of an existing malloc'd pointer. */
    static OwnedBuf take(T * owned, size_t count) noexcept {
      OwnedBuf buf;
      buf.ptr = owned;
      buf.len = owned ? count : 0;
      return buf;
    }

    ~OwnedBuf() noexcept { ::free(this->ptr); }

    FSH_FORCE_INLINE OwnedBuf(OwnedBuf && other) noexcept : ptr(other.ptr), len(other.len) {
      other.ptr = nullptr;
      other.len = 0;
    }

    FSH_FORCE_INLINE OwnedBuf & operator=(OwnedBuf && other) noexcept {
      if (this != &other) [[likely]] {
        ::free(this->ptr);
        this->ptr = other.ptr;
        this->len = other.len;
        other.ptr = nullptr;
        other.len = 0;
      }
      return *this;
    }

    FSH_FORCE_INLINE explicit operator bool() const noexcept { return this->ptr != nullptr; }

    /** Release ownership — caller must free(). */
    T * release() noexcept {
      T * old = this->ptr;
      this->ptr = nullptr;
      this->len = 0;
      return old;
    }

    /** Reset to empty, freeing the current buffer. */
    void reset() noexcept {
      ::free(this->ptr);
      this->ptr = nullptr;
      this->len = 0;
    }

    /** Shrink the reported length without reallocating. The underlying alloc
     *  is unchanged — callers that need extra working space (e.g. LZ4
     *  in-place decompress margin) allocate larger and truncate after. */
    FSH_FORCE_INLINE void truncate(size_t newLen) noexcept { this->len = std::min(newLen, this->len); }
  };

}  // namespace fast_fs_hash

#endif
