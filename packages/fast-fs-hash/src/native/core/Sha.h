/**
 * Sha.h — SHA-1 and SHA-256 (FIPS 180-4), streaming, for git's object names: a git blob's id is one of them over
 * `blob <size>\0` and its bytes.
 */

#ifndef _FAST_FS_HASH_SHA_H
#define _FAST_FS_HASH_SHA_H

#include <cstddef>
#include <cstdint>
#include <cstring>

namespace fast_fs_hash {

  inline uint32_t sha_rotl_(uint32_t value, int bits) noexcept { return (value << bits) | (value >> (32 - bits)); }
  inline uint32_t sha_rotr_(uint32_t value, int bits) noexcept { return (value >> bits) | (value << (32 - bits)); }

  inline uint32_t sha_load_be_(const uint8_t * bytes) noexcept {
    return (static_cast<uint32_t>(bytes[0]) << 24) | (static_cast<uint32_t>(bytes[1]) << 16) |
      (static_cast<uint32_t>(bytes[2]) << 8) | bytes[3];
  }

  inline void sha_store_be_(uint8_t * bytes, uint32_t value) noexcept {
    bytes[0] = static_cast<uint8_t>(value >> 24);
    bytes[1] = static_cast<uint8_t>(value >> 16);
    bytes[2] = static_cast<uint8_t>(value >> 8);
    bytes[3] = static_cast<uint8_t>(value);
  }

  /** One of SHA-1 (20-byte digest) or SHA-256 (32-byte), chosen at construction. */
  class Sha {
   public:
    explicit Sha(bool sha256) noexcept : sha256_(sha256) {
      static constexpr uint32_t SHA1_INIT[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
      static constexpr uint32_t SHA256_INIT[8] = {
        0x6a09e667,
        0xbb67ae85,
        0x3c6ef372,
        0xa54ff53a,
        0x510e527f,
        0x9b05688c,
        0x1f83d9ab,
        0x5be0cd19,
      };
      if (sha256) {
        std::memcpy(this->state_, SHA256_INIT, sizeof(SHA256_INIT));
      } else {
        std::memcpy(this->state_, SHA1_INIT, sizeof(SHA1_INIT));
      }
    }

    size_t size() const noexcept { return this->sha256_ ? 32 : 20; }

    void update(const void * data, size_t length) noexcept {
      const auto * bytes = static_cast<const uint8_t *>(data);
      this->total_ += length;
      if (this->filled_ != 0) {
        const size_t take = length < 64 - this->filled_ ? length : 64 - this->filled_;
        std::memcpy(this->block_ + this->filled_, bytes, take);
        this->filled_ += take;
        bytes += take;
        length -= take;
        if (this->filled_ < 64) {
          return;
        }
        this->compress_(this->block_);
        this->filled_ = 0;
      }
      for (; length >= 64; bytes += 64, length -= 64) {
        this->compress_(bytes);
      }
      std::memcpy(this->block_, bytes, length);
      this->filled_ = length;
    }

    /** The digest into `out` (size() bytes); the object is spent. */
    void final(uint8_t * out) noexcept {
      const uint64_t bits = this->total_ * 8;
      static constexpr uint8_t PAD[64] = {0x80};
      this->update(PAD, this->filled_ < 56 ? 56 - this->filled_ : 120 - this->filled_);
      uint8_t length[8];
      sha_store_be_(length, static_cast<uint32_t>(bits >> 32));
      sha_store_be_(length + 4, static_cast<uint32_t>(bits));
      this->update(length, 8);
      for (size_t i = 0; i < this->size() / 4; ++i) {
        sha_store_be_(out + (i * 4), this->state_[i]);
      }
    }

   private:
    // NOLINTBEGIN(readability-identifier-length): FIPS 180-4's names for the words and working variables
    void compress_(const uint8_t * block) noexcept {
      if (this->sha256_) {
        this->compress256_(block);
      } else {
        this->compress1_(block);
      }
    }

    void compress1_(const uint8_t * block) noexcept {
      uint32_t w[80];
      for (int i = 0; i < 16; ++i) {
        w[i] = sha_load_be_(block + (i * 4));
      }
      for (int i = 16; i < 80; ++i) {
        w[i] = sha_rotl_(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      }
      uint32_t a = this->state_[0];
      uint32_t b = this->state_[1];
      uint32_t c = this->state_[2];
      uint32_t d = this->state_[3];
      uint32_t e = this->state_[4];
      for (int i = 0; i < 80; ++i) {
        uint32_t f;
        uint32_t k;
        if (i < 20) {
          f = (b & c) | (~b & d);
          k = 0x5A827999;
        } else if (i < 40) {
          f = b ^ c ^ d;
          k = 0x6ED9EBA1;
        } else if (i < 60) {
          f = (b & c) | (b & d) | (c & d);
          k = 0x8F1BBCDC;
        } else {
          f = b ^ c ^ d;
          k = 0xCA62C1D6;
        }
        const uint32_t t = sha_rotl_(a, 5) + f + e + k + w[i];
        e = d;
        d = c;
        c = sha_rotl_(b, 30);
        b = a;
        a = t;
      }
      this->state_[0] += a;
      this->state_[1] += b;
      this->state_[2] += c;
      this->state_[3] += d;
      this->state_[4] += e;
    }

    void compress256_(const uint8_t * block) noexcept {
      static constexpr uint32_t K[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
      };
      uint32_t w[64];
      for (int i = 0; i < 16; ++i) {
        w[i] = sha_load_be_(block + (i * 4));
      }
      for (int i = 16; i < 64; ++i) {
        const uint32_t s0 = sha_rotr_(w[i - 15], 7) ^ sha_rotr_(w[i - 15], 18) ^ (w[i - 15] >> 3);
        const uint32_t s1 = sha_rotr_(w[i - 2], 17) ^ sha_rotr_(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
      }
      uint32_t v[8];
      std::memcpy(v, this->state_, sizeof(v));
      for (int i = 0; i < 64; ++i) {
        const uint32_t s1 = sha_rotr_(v[4], 6) ^ sha_rotr_(v[4], 11) ^ sha_rotr_(v[4], 25);
        const uint32_t ch = (v[4] & v[5]) ^ (~v[4] & v[6]);
        const uint32_t t1 = v[7] + s1 + ch + K[i] + w[i];
        const uint32_t s0 = sha_rotr_(v[0], 2) ^ sha_rotr_(v[0], 13) ^ sha_rotr_(v[0], 22);
        const uint32_t maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
        v[7] = v[6];
        v[6] = v[5];
        v[5] = v[4];
        v[4] = v[3] + t1;
        v[3] = v[2];
        v[2] = v[1];
        v[1] = v[0];
        v[0] = t1 + s0 + maj;
      }
      for (int i = 0; i < 8; ++i) {
        this->state_[i] += v[i];
      }
    }

    // NOLINTEND(readability-identifier-length)

    bool sha256_;
    uint32_t state_[8]{};
    uint8_t block_[64]{};
    size_t filled_ = 0;
    uint64_t total_ = 0;
  };

}  // namespace fast_fs_hash

#endif
