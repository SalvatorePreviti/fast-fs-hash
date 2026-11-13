#ifndef _FAST_FS_HASH_SOURCE_MAP_CORE_H
#define _FAST_FS_HASH_SOURCE_MAP_CORE_H

/**
 * source-map-core.h — Source Map v3 reader (no napi).
 *
 * Exists because remapping one stack trace through a big bundle's `.map` costs
 * ~49ms and ~170MB of JS heap with the usual JS readers: `JSON.parse` materializes
 * the multi-MB `mappings` string and `sourcesContent`, then the VLQ decoder
 * allocates one JS array per segment (~570k of them for a 4.6MB map).
 *
 * Here the JSON is scanned rather than parsed — only the six keys that matter are
 * read, `sourcesContent` is left as byte ranges in the file buffer, and the
 * mappings decode into one flat segment array off the JS heap. Nothing crosses
 * into V8 until a query asks for it.
 */

#include "core/OwnedBuf.h"

#include <algorithm>
#include <string>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** Refuse to slurp something that is not a source map. */
  static constexpr uint64_t SOURCE_MAP_MAX_BYTES = 512ULL * 1024 * 1024;

  /**
   * Ceiling on decoded segments. A segment costs 20 bytes across the two arrays,
   * and `mappings` of `",A,A,A…"` produces one every two input bytes — so without
   * this a 512MB map would pin ~8GB of native heap for the life of the handle.
   * 64M segments (~1.3GB) is ~75x the largest map seen in practice.
   */
  static constexpr size_t SOURCE_MAP_MAX_SEGMENTS = 64ULL * 1024 * 1024;

  /** Zero-filled slack every source-map buffer carries past its length, so the
   *  VLQ decoder can read a whole field's worth of bytes without a bounds check
   *  on every digit. NUL is not a base64 digit, so the padding ends any field. */
  static constexpr size_t SOURCE_MAP_PAD = 16;

  /** Where a segment points. `sourceIndex`/`nameIndex` are -1 when the segment
   *  carries no origin / no name, which collapses the v3 encoding's 1-, 4- and
   *  5-field segment arities into one fixed record. */
  struct SourceMapOrigin {
    int32_t sourceIndex;
    int32_t sourceLine;
    int32_t sourceColumn;
    int32_t nameIndex;
  };

  /**
   * Append-only array of trivially copyable elements.
   *
   * Not `std::vector`: the decode loop fills these through a raw cursor, which a
   * vector cannot expose (its size can only advance by constructing elements),
   * and going through `push_back` costs a reload and a store of the vector's end
   * pointer per segment — measured at ~4% of the whole parse.
   */
  template <typename T>
  struct PodBuf : NonCopyable {
    T * items = nullptr;
    size_t count = 0;
    size_t cap = 0;

    ~PodBuf() noexcept { ::free(this->items); }

    PodBuf() noexcept = default;

    PodBuf(PodBuf && other) noexcept : items(other.items), count(other.count), cap(other.cap) {
      other.items = nullptr;
      other.count = 0;
      other.cap = 0;
    }

    PodBuf & operator=(PodBuf && other) noexcept {
      if (this != &other) [[likely]] {
        ::free(this->items);
        this->items = other.items;
        this->count = other.count;
        this->cap = other.cap;
        other.items = nullptr;
        other.count = 0;
        other.cap = 0;
      }
      return *this;
    }

    const T * data() const noexcept { return this->items; }
    T * data() noexcept { return this->items; }
    size_t size() const noexcept { return this->count; }
    size_t capacity() const noexcept { return this->cap; }

    /** Grow the allocation to at least `want` elements. False on OOM. */
    bool reserve(size_t want) noexcept {
      if (want <= this->cap) {
        return true;
      }
      if (want > SIZE_MAX / sizeof(T)) [[unlikely]] {
        return false;
      }
      T * grown = static_cast<T *>(::realloc(this->items, want * sizeof(T)));
      if (grown == nullptr) [[unlikely]] {
        return false;
      }
      this->items = grown;
      this->cap = want;
      return true;
    }
  };

  /**
   * Flat string table: every entry's bytes concatenated in one buffer, with an
   * offset per entry (plus a tail sentinel, so a length is the next offset minus
   * this one).
   *
   * A `vector<std::string>` here would be one heap allocation per source and per
   * name — ~2200 of them on a real bundle's map, each with a 32-byte header — to
   * hold strings that are only ever read back as spans.
   */
  struct StringPool {
    std::vector<char> data;
    std::vector<uint32_t> offsets;

    size_t count() const noexcept { return this->offsets.empty() ? 0 : this->offsets.size() - 1; }

    const char * at(size_t index, size_t & length) const noexcept {
      length = this->offsets[index + 1] - this->offsets[index];
      return this->data.data() + this->offsets[index];
    }

    void push(const char * src, size_t n) {
      if (this->offsets.empty()) {
        this->offsets.push_back(0);
      }
      this->data.insert(this->data.end(), src, src + n);
      this->offsets.push_back(static_cast<uint32_t>(this->data.size()));
    }

    size_t memoryBytes() const noexcept {
      return this->data.capacity() + (this->offsets.capacity() * sizeof(uint32_t));
    }
  };

  struct SourceMapData {
    std::string file;
    std::string sourceRoot;
    StringPool sources;
    StringPool names;

    /**
     * Segments, generated-line-major: `lineStarts[l] .. lineStarts[l+1]` is line
     * `l`. Split in two because the lookup binary-searches the columns alone —
     * a bundler's generated line can hold thousands of segments, and keeping the
     * search key contiguous means it walks 4 bytes per segment instead of 20.
     * `origins` is touched once, for the segment that wins.
     */
    PodBuf<int32_t> generatedColumns;
    PodBuf<SourceMapOrigin> origins;
    std::vector<uint32_t> lineStarts;

    /** `sourcesContent` left undecoded: byte ranges into `raw`, `UINT32_MAX` = null
     *  entry. The JSON text is only unescaped if someone asks for that source. */
    OwnedBuf<char> raw;
    std::vector<uint32_t> contentOffsets;
    std::vector<uint32_t> contentLengths;

    int32_t version = 0;

    uint32_t lineCount() const noexcept {
      return this->lineStarts.empty() ? 0 : static_cast<uint32_t>(this->lineStarts.size() - 1);
    }

    /** Heap held by this map. Declared to V8 via `napi_adjust_external_memory`,
     *  so its GC heuristics account for the MBs hiding behind a pointer-sized
     *  handle. (V8 reports `memoryUsage().external` from ArrayBuffer backing
     *  stores only, so this is not visible there.) */
    size_t memoryBytes() const noexcept {
      return (this->generatedColumns.capacity() * sizeof(int32_t)) +
        (this->origins.capacity() * sizeof(SourceMapOrigin)) + (this->lineStarts.capacity() * sizeof(uint32_t)) +
        this->raw.len + ((this->contentOffsets.capacity() + this->contentLengths.capacity()) * sizeof(uint32_t)) +
        this->sources.memoryBytes() + this->names.memoryBytes();
    }
  };

  namespace source_map_detail {

    /**
     * base64 char → 6-bit value; everything else → 0x80.
     *
     * 0x80 is chosen so a non-digit ends a field for free: its continuation bit
     * (bit 5) is clear and its value bits are zero, so the speculative decode
     * below stops there and contributes nothing. Bit 7 flags it for the one
     * validity check.
     */
    struct B64Table {
      uint8_t v[256]{};

      constexpr B64Table() {
        for (int i = 0; i < 256; ++i) {
          this->v[i] = 0x80;
        }
        const char * chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for (int i = 0; i < 64; ++i) {
          this->v[static_cast<uint8_t>(chars[i])] = static_cast<uint8_t>(i);
        }
      }
    };

    static constexpr B64Table B64;

    /**
     * Decode one base64-VLQ integer and add it to `acc` (all v3 fields are deltas).
     *
     * Sequential, with a straight-line path for single-digit fields — the large
     * majority, since deltas are small. No bounds check per digit: the buffer
     * carries {@link SOURCE_MAP_PAD} zero bytes past its length and NUL is not a
     * base64 digit, so a truncated field ends on the padding and reports failure.
     *
     * Two branchless variants were measured and both lost badly: reading all 7
     * bytes a field could occupy and masking the surplus (~5x slower, ~31 table
     * lookups per segment), and the modest version that reads just 2 bytes and
     * selects (2.8x slower). The reason is the same for both — making the pointer
     * advance depend on the decoded data turns each field into a ~10-cycle chain
     * of dependent L1 loads, where the branchy form lets the predictor run the
     * next field's loads early. A fixture with every field forced to one digit
     * (no mispredicts at all) parses only 8% faster, so the mispredicts these
     * variants remove are not what this loop is spending its time on.
     */
    /**
     * Add a zig-zag delta to a running field, rejecting anything that leaves the
     * `[0, INT32_MAX]` a v3 field must stay inside.
     *
     * Every accumulator (column, source index, line, name index) is non-negative
     * by the spec, and each delta is at most 2^31-1 in magnitude, so a sum that
     * escapes the range always lands with bit 31 set, so one test catches both the
     * overflow and the underflow. The add is unsigned, so the overflow is defined
     * rather than UB. Costs ~3.5% of the parse; collecting the bad bits into an
     * accumulator tested once per segment instead was measured slower still (the
     * extra live register outweighs the branches it removes).
     */
    static FSH_FORCE_INLINE bool zigzag_add(int32_t & acc, uint32_t value) noexcept {
      const auto magnitude = static_cast<int32_t>(value >> 1);
      const int32_t sign = -static_cast<int32_t>(value & 1);
      // the VLQ sign trick: sign is 0 or -1, magnitude non-negative
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const uint32_t sum = static_cast<uint32_t>(acc) + static_cast<uint32_t>((magnitude ^ sign) - sign);
      acc = static_cast<int32_t>(sum);
      return (sum & 0x8000'0000U) == 0;
    }

    static FSH_FORCE_INLINE bool vlq_at(const char *& cursor, int32_t & acc, uint32_t digit) noexcept {
      if (digit < 32) [[likely]] {  // a digit, and no continuation bit
        ++cursor;
        return zigzag_add(acc, digit);
      }
      if ((digit & 0x80) != 0U) [[unlikely]] {  // not a base64 digit
        return false;
      }
      uint32_t value = digit & 31;
      uint32_t shift = 5;
      ++cursor;
      for (;;) {
        digit = B64.v[static_cast<uint8_t>(*cursor++)];
        if (((digit & 0x80) != 0U) || shift > 30) [[unlikely]] {
          return false;
        }
        value |= (digit & 31) << shift;
        shift += 5;
        if ((digit & 32) == 0U) {
          break;
        }
      }
      return zigzag_add(acc, value);
    }

    static FSH_FORCE_INLINE bool vlq(const char *& cursor, int32_t & acc) noexcept {
      return vlq_at(cursor, acc, B64.v[static_cast<uint8_t>(*cursor)]);
    }

    /** Append a code point as UTF-8. */
    inline void append_utf8(std::string & out, uint32_t codePoint) {
      if (codePoint < 0x80) {
        out.push_back(static_cast<char>(codePoint));
      } else if (codePoint < 0x800) {
        out.push_back(static_cast<char>(0xC0 | (codePoint >> 6)));
        out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
      } else if (codePoint < 0x10000) {
        out.push_back(static_cast<char>(0xE0 | (codePoint >> 12)));
        out.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
      } else {
        out.push_back(static_cast<char>(0xF0 | (codePoint >> 18)));
        out.push_back(static_cast<char>(0x80 | ((codePoint >> 12) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
      }
    }

    inline bool hex4(const char * digits, uint32_t & out) noexcept {
      out = 0;
      for (int i = 0; i < 4; ++i) {
        const char hexChar = digits[i];
        uint32_t nibble;
        if (hexChar >= '0' && hexChar <= '9') {
          nibble = static_cast<uint32_t>(hexChar - '0');
        } else if (hexChar >= 'a' && hexChar <= 'f') {
          nibble = static_cast<uint32_t>(hexChar - 'a' + 10);
        } else if (hexChar >= 'A' && hexChar <= 'F') {
          nibble = static_cast<uint32_t>(hexChar - 'A' + 10);
        } else {
          return false;
        }
        out = (out << 4) | nibble;
      }
      return true;
    }

    /** Decode the escapes in a JSON string body (the span between the quotes). */
    inline bool unescape(const char * escaped, size_t n, std::string & out) {
      out.clear();
      out.reserve(n);
      const char * cursor = escaped;
      const char * end = escaped + n;
      while (cursor < end) {
        const char cur = *cursor++;
        if (cur != '\\') {
          out.push_back(cur);
          continue;
        }
        if (cursor >= end) {
          return false;
        }
        const char esc = *cursor++;
        switch (esc) {
          case '"': out.push_back('"'); break;
          case '\\': out.push_back('\\'); break;
          case '/': out.push_back('/'); break;
          case 'b': out.push_back('\b'); break;
          case 'f': out.push_back('\f'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          case 'u': {
            uint32_t codePoint;
            if (end - cursor < 4 || !hex4(cursor, codePoint)) {
              return false;
            }
            cursor += 4;
            // Combine a surrogate pair when the low half follows, else emit the
            // lone surrogate as-is (WTF-8) rather than rejecting the whole map.
            if (
              codePoint >= 0xD800 && codePoint <= 0xDBFF && end - cursor >= 6 && cursor[0] == '\\' && cursor[1] == 'u'
            ) {
              uint32_t low;
              if (hex4(cursor + 2, low) && low >= 0xDC00 && low <= 0xDFFF) {
                codePoint = 0x10000 + ((codePoint - 0xD800) << 10) + (low - 0xDC00);
                cursor += 6;
              }
            }
            append_utf8(out, codePoint);
            break;
          }
          default: return false;
        }
      }
      return true;
    }

    /** Minimal forward JSON scanner: reads the keys the map needs and steps over
     *  everything else without building values. */
    struct JsonReader {
      const char * p;
      const char * end;

      FSH_FORCE_INLINE void ws() noexcept {
        while (this->p < this->end) {
          const char next = *this->p;
          if (next == ' ' || next == '\n' || next == '\t' || next == '\r') {
            ++this->p;
          } else {
            break;
          }
        }
      }

      FSH_FORCE_INLINE bool eat(char want) noexcept {
        this->ws();
        if (this->p < this->end && *this->p == want) {
          ++this->p;
          return true;
        }
        return false;
      }

      /**
       * Consume a string, yielding the raw span between the quotes.
       *
       * Two `memchr` passes rather than one byte-at-a-time walk: the strings here
       * are the whole `mappings` field and each `sourcesContent` entry, megabytes
       * apiece. Scanning 6.9MB of mappings a byte at a time measured 2.4ms; the
       * vectorized `memchr` in libc does the same in 0.2ms.
       */
      bool stringSpan(const char *& spanStart, size_t & n) noexcept {
        this->ws();
        if (this->p >= this->end || *this->p != '"') {
          return false;
        }
        ++this->p;
        const char * const start = this->p;
        const char * scan = start;
        for (;;) {
          const void * hit = memchr(scan, '"', static_cast<size_t>(this->end - scan));
          if (hit == nullptr) [[unlikely]] {
            return false;
          }
          scan = static_cast<const char *>(hit);
          // A quote closes the string unless an odd run of backslashes escapes it.
          const char * segStart = scan;
          while (segStart > start && segStart[-1] == '\\') {
            --segStart;
          }
          // parity of a non-negative count
          // NOLINTNEXTLINE(bugprone-signed-bitwise)
          if (((scan - segStart) & 1) == 0) {
            break;
          }
          ++scan;
        }
        n = static_cast<size_t>(scan - start);
        spanStart = start;
        this->p = scan + 1;
        return true;
      }

      /** As {@link stringSpan}, plus whether the span holds any escape. Only for
       *  the short strings that are decoded eagerly — `mappings` and
       *  `sourcesContent` skip this second pass over megabytes. */
      bool stringSpan(const char *& spanStart, size_t & n, bool & escaped) noexcept {
        if (!this->stringSpan(spanStart, n)) {
          return false;
        }
        escaped = memchr(spanStart, '\\', n) != nullptr;
        return true;
      }

      bool string(std::string & out) {
        const char * span;
        size_t n;
        bool escaped;
        if (!this->stringSpan(span, n, escaped)) {
          return false;
        }
        if (escaped) {
          return unescape(span, n, out);
        }
        out.assign(span, n);
        return true;
      }

      /** Step over any value. Depth-capped so a hostile map can't blow the stack. */
      bool skipValue(int depth = 0) noexcept {
        if (depth > 64) {
          return false;
        }
        this->ws();
        if (this->p >= this->end) {
          return false;
        }
        const char next = *this->p;
        if (next == '"') {
          const char * span;
          size_t n;
          return this->stringSpan(span, n);
        }
        if (next == '{' || next == '[') {
          const bool isObject = next == '{';
          const char close = isObject ? '}' : ']';
          ++this->p;
          this->ws();
          if (this->p < this->end && *this->p == close) {
            ++this->p;
            return true;
          }
          for (;;) {
            if (isObject) {
              const char * span;
              size_t n;
              if (!this->stringSpan(span, n) || !this->eat(':')) {
                return false;
              }
            }
            if (!this->skipValue(depth + 1)) {
              return false;
            }
            this->ws();
            if (this->p >= this->end) {
              return false;
            }
            if (*this->p == ',') {
              ++this->p;
              continue;
            }
            if (*this->p == close) {
              ++this->p;
              return true;
            }
            return false;
          }
        }
        // number / true / false / null — run to the next structural character.
        while (this->p < this->end) {
          const char delim = *this->p;
          if (
            delim == ',' || delim == '}' || delim == ']' || delim == ' ' || delim == '\n' || delim == '\t' ||
            delim == '\r'
          ) {
            break;
          }
          ++this->p;
        }
        return true;
      }

      /** Array of strings; a `null` element reads as `""` (some tools emit them).
       *  Unescaped entries — nearly all of them — are copied straight from the
       *  JSON buffer into the pool, with no intermediate string. */
      bool stringArray(StringPool & out) {
        if (!this->eat('[')) {
          return false;
        }
        this->ws();
        if (this->p < this->end && *this->p == ']') {
          ++this->p;
          return true;
        }
        std::string scratch;
        for (;;) {
          this->ws();
          if (this->p < this->end && *this->p != '"') {
            if (!this->skipValue()) {
              return false;
            }
            out.push("", 0);
          } else {
            const char * span;
            size_t n;
            bool escaped;
            if (!this->stringSpan(span, n, escaped)) {
              return false;
            }
            if (escaped) [[unlikely]] {
              if (!unescape(span, n, scratch)) {
                return false;
              }
              out.push(scratch.data(), scratch.size());
            } else {
              out.push(span, n);
            }
          }
          this->ws();
          if (this->p >= this->end) {
            return false;
          }
          if (*this->p == ',') {
            ++this->p;
            continue;
          }
          if (*this->p == ']') {
            ++this->p;
            return true;
          }
          return false;
        }
      }
    };

    FSH_FORCE_INLINE bool key_is(const char * key, size_t n, const char * lit, size_t litLen) noexcept {
      return n == litLen && memcmp(key, lit, litLen) == 0;
    }

    /**
     * First element `>= column`, or `base + n` if there is none.
     *
     * Branchless, and prefetches both candidate probes. A generated line in a
     * bundle holds thousands of segments, so this runs ~12 iterations whose loads
     * are each dependent on the previous compare; a branchy search stalls on the
     * mispredict (the outcome is random by construction) and can't start the next
     * load early. Same iteration count, no misprediction, both successors in
     * flight.
     *
     * Stateless on purpose. `@jridgewell/trace-mapping` memoizes the last
     * (line, column, index) and narrows the next search with it; ported here it
     * was 2.0-3.4x SLOWER on every workload measured — stack traces, ascending
     * scans of one line, whole-file remaps and random probes alike — whether the
     * memo lived in the map or in a batch-local register. Consecutive queries are
     * independent today and the core overlaps three or four of them; a memo makes
     * each search's base depend on the previous result, and the serialization
     * costs more than the ~1 iteration it saves (their memo only moves the low
     * bound, so an ascending scan still searches to the end of the line).
     */
    FSH_FORCE_INLINE const int32_t * lower_bound_branchless(const int32_t * base, size_t n, int32_t column) noexcept {
      while (n > 1) {
        const size_t half = n >> 1;
        if (half >= 8) {
          FSH_PREFETCH(base + (half >> 1) - 1);
          FSH_PREFETCH(base + half + (half >> 1) - 1);
        }
        base += base[half - 1] < column ? half : 0;
        n -= half;
      }
      return base + (*base < column ? 1 : 0);
    }

    /** Segments are only *conventionally* column-ordered; a producer may emit them
     *  out of order, and the query binary-searches. Sorting is per line and only
     *  when the decode saw a step backwards, so the allocations here never happen
     *  on a well-formed map. */
    // sorts data's columns and origins in place, through its pointers
    // NOLINTNEXTLINE(misc-const-correctness)
    inline void sort_line(SourceMapData & data, size_t lineStart, size_t total) {
      const size_t n = total - lineStart;
      std::vector<uint32_t> order(n);
      for (size_t i = 0; i < n; ++i) {
        order[i] = static_cast<uint32_t>(i);
      }
      const int32_t * cols = data.generatedColumns.items + lineStart;
      std::ranges::stable_sort(order, [cols](uint32_t lhs, uint32_t rhs) {
        return cols[lhs] < cols[rhs];
      });

      std::vector<int32_t> sortedCols(n);
      std::vector<SourceMapOrigin> sortedOrigins(n);
      SourceMapOrigin * origins = data.origins.items + lineStart;
      for (size_t i = 0; i < n; ++i) {
        sortedCols[i] = cols[order[i]];
        sortedOrigins[i] = origins[order[i]];
      }
      memcpy(data.generatedColumns.items + lineStart, sortedCols.data(), n * sizeof(int32_t));
      memcpy(origins, sortedOrigins.data(), n * sizeof(SourceMapOrigin));
    }

    /**
     * Decode the `mappings` field into `data.generatedColumns` / `data.origins` / `data.lineStarts`.
     *
     * The separators are found by the VLQ decoder stopping on them rather than by
     * scanning ahead for the next `;` — one pass over the bytes, and no per-line
     * `memchr` call (a big map has tens of thousands of lines).
     */
    inline bool decode_mappings(const char * cursor, size_t len, SourceMapData & data) {
      const char * end = cursor + len;
      int32_t sourceIndex = 0;
      int32_t sourceLine = 0;
      int32_t sourceColumn = 0;
      int32_t nameIndex = 0;
      int32_t generatedColumn = 0;
      int32_t lastColumn = 0;
      size_t lineStart = 0;
      bool sorted = true;

      // A segment is ~5.3 bytes on real generator output, so len/5 covers it
      // without a regrow (which would copy tens of MB). Counting the separators
      // first to size this exactly was measured 0.7ms SLOWER than the ~10% of
      // address space it saves — an extra pass over the mappings is not free.
      if (!data.generatedColumns.reserve((len / 5) + 16) || !data.origins.reserve((len / 5) + 16)) [[unlikely]] {
        return false;
      }
      data.lineStarts.clear();
      data.lineStarts.push_back(0);

      // Segments land through cursors rather than an append call: the two arrays
      // advance in lockstep, so one bound check covers both, and the ends stay in
      // registers instead of being reloaded from the containers every segment.
      // written through: *ptr++ = ... below
      // NOLINTNEXTLINE(misc-const-correctness)
      int32_t * col = data.generatedColumns.items;
      // written through: *ptr++ = ... below
      // NOLINTNEXTLINE(misc-const-correctness)
      SourceMapOrigin * org = data.origins.items;
      const int32_t * colLimit = col + data.generatedColumns.cap;

      while (cursor < end) {
        // The loop body runs once per segment, not once per separator: the `,`
        // that ends a segment is consumed below, so the only characters reaching
        // here that are not a field are `;` and malformed input.
        uint32_t digit = B64.v[static_cast<uint8_t>(*cursor)];
        if ((digit & 0x80) != 0U) [[unlikely]] {
          const char next = *cursor;
          if (next == ';') {
            ++cursor;
            const auto total = static_cast<size_t>(col - data.generatedColumns.items);
            if (!sorted) [[unlikely]] {
              data.generatedColumns.count = total;
              data.origins.count = total;
              sort_line(data, lineStart, total);
            }
            if (total > SOURCE_MAP_MAX_SEGMENTS) [[unlikely]] {
              return false;
            }
            lineStart = total;
            data.lineStarts.push_back(static_cast<uint32_t>(lineStart));
            generatedColumn = 0;
            lastColumn = 0;
            sorted = true;
            continue;
          }
          if (next == ',') {  // empty segment — not legal v3, but harmless to skip
            ++cursor;
            continue;
          }
          return false;
        }

        if (!vlq_at(cursor, generatedColumn, digit)) {
          return false;
        }
        SourceMapOrigin origin{.sourceIndex = -1, .sourceLine = 0, .sourceColumn = 0, .nameIndex = -1};
        digit = B64.v[static_cast<uint8_t>(*cursor)];
        if ((digit & 0x80) == 0U) {
          if (!vlq_at(cursor, sourceIndex, digit) || !vlq(cursor, sourceLine) || !vlq(cursor, sourceColumn)) {
            return false;
          }
          origin.sourceIndex = sourceIndex;
          origin.sourceLine = sourceLine;
          origin.sourceColumn = sourceColumn;
          digit = B64.v[static_cast<uint8_t>(*cursor)];
          if ((digit & 0x80) == 0U) {
            if (!vlq_at(cursor, nameIndex, digit)) {
              return false;
            }
            origin.nameIndex = nameIndex;
          }
        }
        sorted &= generatedColumn >= lastColumn;
        lastColumn = generatedColumn;
        if (col == colLimit) [[unlikely]] {  // len/5 was short — a pathological map
          const auto n = static_cast<size_t>(col - data.generatedColumns.items);
          if (!data.generatedColumns.reserve((n * 2) + 16) || !data.origins.reserve((n * 2) + 16)) [[unlikely]] {
            return false;
          }
          col = data.generatedColumns.items + n;
          org = data.origins.items + n;
          colLimit = data.generatedColumns.items + data.generatedColumns.cap;
        }
        *col++ = generatedColumn;
        *org++ = origin;
        cursor += static_cast<int>(*cursor == ',');  // branchless: a `;` or the end is left for the loop top
      }

      const auto total = static_cast<size_t>(col - data.generatedColumns.items);
      if (total > SOURCE_MAP_MAX_SEGMENTS) [[unlikely]] {
        return false;
      }
      data.generatedColumns.count = total;
      data.origins.count = total;
      if (!sorted) [[unlikely]] {
        sort_line(data, lineStart, total);
      }
      data.lineStarts.push_back(static_cast<uint32_t>(total));
      return true;
    }

  }  // namespace source_map_detail

  /**
   * Scan a source map v3 document. `err` is set (and false returned) for anything
   * that is not a usable map. `raw` is moved into `out` only when the map carries
   * `sourcesContent`, whose text stays undecoded until asked for.
   */
  inline bool source_map_parse(OwnedBuf<char> && raw, SourceMapData & out, const char *& err) {
    using namespace source_map_detail;

    const char * data = raw.ptr;
    JsonReader reader{.p = data, .end = data + raw.len};
    if (
      raw.len >= 3 && static_cast<uint8_t>(data[0]) == 0xEF && static_cast<uint8_t>(data[1]) == 0xBB &&
      static_cast<uint8_t>(data[2]) == 0xBF
    ) {
      reader.p += 3;  // UTF-8 BOM
    }

    if (!reader.eat('{')) {
      err = "not a JSON object";
      return false;
    }

    const char * mappings = nullptr;
    size_t mappingsLen = 0;
    bool hasContent = false;

    reader.ws();
    if (reader.p < reader.end && *reader.p == '}') {
      ++reader.p;
    } else {
      for (;;) {
        const char * key;
        size_t keyLen;
        if (!reader.stringSpan(key, keyLen) || !reader.eat(':')) {
          err = "malformed JSON";
          return false;
        }

        bool ok;
        if (key_is(key, keyLen, "mappings", 8)) {
          ok = reader.stringSpan(mappings, mappingsLen);
        } else if (key_is(key, keyLen, "sources", 7)) {
          ok = reader.stringArray(out.sources);
        } else if (key_is(key, keyLen, "names", 5)) {
          ok = reader.stringArray(out.names);
        } else if (key_is(key, keyLen, "file", 4)) {
          ok = reader.string(out.file);
        } else if (key_is(key, keyLen, "sourceRoot", 10)) {
          ok = reader.string(out.sourceRoot);
        } else if (key_is(key, keyLen, "version", 7)) {
          reader.ws();
          const char * numStart = reader.p;
          ok = reader.skipValue();
          // Capped: an unbounded accumulator overflows int32 and lets a version
          // like 4294967299 wrap onto 3, slipping past the check below.
          for (const char * digit = numStart; digit < reader.p && *digit >= '0' && *digit <= '9' && out.version <= 1000;
               ++digit) {
            out.version = (out.version * 10) + (*digit - '0');
          }
        } else if (key_is(key, keyLen, "sections", 8)) {
          err = "sectioned (index) source maps are not supported";
          return false;
        } else if (key_is(key, keyLen, "sourcesContent", 14)) {
          // Recorded as byte ranges, never decoded here — on a map that ships its
          // sources this is the bulk of the file and is usually never read.
          ok = reader.eat('[');
          if (ok) {
            reader.ws();
            if (reader.p < reader.end && *reader.p == ']') {
              ++reader.p;
            } else {
              for (;;) {
                reader.ws();
                if (reader.p < reader.end && *reader.p == '"') {
                  const char * span;
                  size_t n;
                  if (!reader.stringSpan(span, n)) {
                    ok = false;
                    break;
                  }
                  out.contentOffsets.push_back(static_cast<uint32_t>(span - data));
                  out.contentLengths.push_back(static_cast<uint32_t>(n));
                  hasContent = true;
                } else {
                  if (!reader.skipValue()) {
                    ok = false;
                    break;
                  }
                  out.contentOffsets.push_back(UINT32_MAX);
                  out.contentLengths.push_back(0);
                }
                reader.ws();
                if (reader.p < reader.end && *reader.p == ',') {
                  ++reader.p;
                  continue;
                }
                if (reader.p < reader.end && *reader.p == ']') {
                  ++reader.p;
                  break;
                }
                ok = false;
                break;
              }
            }
          }
        } else {
          ok = reader.skipValue();
        }

        if (!ok) {
          err = "malformed JSON";
          return false;
        }

        reader.ws();
        if (reader.p < reader.end && *reader.p == ',') {
          ++reader.p;
          continue;
        }
        if (reader.p < reader.end && *reader.p == '}') {
          ++reader.p;
          break;
        }
        err = "malformed JSON";
        return false;
      }
    }

    if (out.version != 0 && out.version != 3) {
      err = "unsupported source map version";
      return false;
    }

    // JSON escapes cannot appear in valid base64 VLQ, so the common path decodes
    // the raw span and only pays for unescaping if that fails.
    std::string unescaped;
    if (!decode_mappings((mappings != nullptr) ? mappings : "", (mappings != nullptr) ? mappingsLen : 0, out)) {
      if (
        (mappings == nullptr) || memchr(mappings, '\\', mappingsLen) == nullptr ||
        !unescape(mappings, mappingsLen, unescaped)
      ) [[unlikely]] {
        err = "malformed mappings";
        return false;
      }
      out.generatedColumns.count = 0;
      out.origins.count = 0;
      if (!decode_mappings(unescaped.data(), unescaped.size(), out)) [[unlikely]] {
        err = "malformed mappings";
        return false;
      }
    }

    if (hasContent) {
      out.raw = std::move(raw);
    } else {
      // clear() would keep the capacity: an all-null `sourcesContent` array pins
      // 8 bytes per element for the life of the handle otherwise.
      std::vector<uint32_t>().swap(out.contentOffsets);
      std::vector<uint32_t>().swap(out.contentLengths);
    }
    return true;
  }

  /**
   * Segment covering generated position (`line0`, `column`), or null when the
   * position is past the end / before the line's first segment.
   *
   * Greatest-lower-bound with the ties resolved toward the *first* segment of an
   * equal-column run — the same choice `@jridgewell/trace-mapping` makes, so
   * output matches the JS readers frame for frame.
   */
  inline const SourceMapOrigin * source_map_query(const SourceMapData & data, uint32_t line0, int32_t column) noexcept {
    if (static_cast<size_t>(line0) + 1 >= data.lineStarts.size() || column < 0) {
      return nullptr;
    }
    const int32_t * cols = data.generatedColumns.data();
    const int32_t * begin = cols + data.lineStarts[line0];
    const size_t n = data.lineStarts[line0 + 1] - data.lineStarts[line0];
    if (n == 0) {
      return nullptr;
    }
    const int32_t * found = source_map_detail::lower_bound_branchless(begin, n, column);
    if (found == begin + n || *found != column) {
      if (found == begin) {
        return nullptr;
      }
      --found;
    }
    return data.origins.data() + (found - cols);
  }

  /** Read a whole file into an OwnedBuf. Returns false when it cannot be read. */
  inline bool source_map_read_file(const char * path, OwnedBuf<char> & out) noexcept {
#ifdef _WIN32
    HANDLE h = ::CreateFileA(
      path,
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL,
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    LARGE_INTEGER sz;
    if (!::GetFileSizeEx(h, &sz) || static_cast<uint64_t>(sz.QuadPart) > SOURCE_MAP_MAX_BYTES) {
      ::CloseHandle(h);
      return false;
    }
    out = OwnedBuf<char>::alloc(static_cast<size_t>(sz.QuadPart) + SOURCE_MAP_PAD);
    if (!out && sz.QuadPart != 0) {
      ::CloseHandle(h);
      return false;
    }
    size_t off = 0;
    const size_t want = static_cast<size_t>(sz.QuadPart);
    bool ok = true;
    while (off < want) {
      DWORD got = 0;
      const DWORD chunk = static_cast<DWORD>((want - off) > 0x10000000u ? 0x10000000u : (want - off));
      if (!::ReadFile(h, out.ptr + off, chunk, &got, nullptr) || got == 0) {
        ok = false;
        break;
      }
      off += got;
    }
    ::CloseHandle(h);
    memset(out.ptr + off, 0, SOURCE_MAP_PAD);
    out.truncate(off);
    return ok;
#else
    const int fd = ::open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
      return false;
    }
    struct stat st;
    if (::fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || std::cmp_greater(st.st_size, SOURCE_MAP_MAX_BYTES)) {
      ::close(fd);
      return false;
    }
    const auto want = static_cast<size_t>(st.st_size);
    out = OwnedBuf<char>::alloc(want + SOURCE_MAP_PAD);
    if (!out) {
      ::close(fd);
      return false;
    }
    size_t off = 0;
    bool ok = true;
    while (off < want) {
      const ssize_t n = ::read(fd, out.ptr + off, want - off);
      if (n < 0) {
        ok = false;
        break;
      }
      if (n == 0) {
        break;  // raced a truncate; keep what we got
      }
      off += static_cast<size_t>(n);
    }
    ::close(fd);
    memset(out.ptr + off, 0, SOURCE_MAP_PAD);
    out.truncate(off);
    return ok;
#endif
  }

}  // namespace fast_fs_hash

#endif
