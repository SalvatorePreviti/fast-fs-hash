#ifndef _FAST_FS_HASH_SOURCE_MAP_BINDING_H
#define _FAST_FS_HASH_SOURCE_MAP_BINDING_H

/**
 * JS glue for source-map-core.h.
 *
 * The decoded map stays in C++ behind an opaque External — that is the whole
 * point of doing this natively, so nothing here builds JS values eagerly.
 * A query writes four ints into a caller-owned Int32Array and returns a bool;
 * source/name strings cross the boundary one at a time, only when asked for.
 */

#include "napi-helpers.h"
#include "source-map-cache.h"
#include "SourceMapOpenWorker.h"

#include <cstdio>
#include <new>

namespace fast_fs_hash {

  /** Magic tag validating the External on every call, so a forged or already
   *  closed handle throws instead of dereferencing freed memory. */
  static constexpr uint64_t SOURCE_MAP_MAGIC = 0x4653'4873'6d61'7033ULL;  // "FSHsmap3"

  struct SourceMapHandle {
    uint64_t magic = SOURCE_MAP_MAGIC;
    int64_t reported = 0;  // bytes currently declared to V8 as external memory
    /** Shared with every other isolate that opened the same file. Immutable once parsed, so the
     *  accessors below read it with no lock. See {@link SourceMapCache}. */
    std::shared_ptr<const SourceMapData> shared;

    /** Drop this isolate's reference now; the wrapper lives until GC runs the finalizer. */
    void release(napi_env env) noexcept {
      this->magic = 0;
      this->shared.reset();
      if (this->reported != 0) {
        int64_t ignored;
        napi_adjust_external_memory(env, -this->reported, &ignored);
        this->reported = 0;
      }
    }
  };

  /** ASCII goes through latin1 — V8 stores it one byte per character with no
   *  UTF-8 validation pass, which is the common case for paths and names. */
  static FSH_FORCE_INLINE napi_value fsh_make_string(napi_env env, const char * text, size_t n) noexcept {
    napi_value out;
    bool ascii = true;
    for (size_t i = 0; i < n; ++i) {
      if (static_cast<uint8_t>(text[i]) >= 0x80) {
        ascii = false;
        break;
      }
    }
    const napi_status st =
      ascii ? napi_create_string_latin1(env, text, n, &out) : napi_create_string_utf8(env, text, n, &out);
    if (st != napi_ok) [[unlikely]] {
      napi_get_null(env, &out);
    }
    return out;
  }

  static FSH_FORCE_INLINE napi_value fsh_make_string(napi_env env, const std::string & text) noexcept {
    return fsh_make_string(env, text.data(), text.size());
  }

  static void sourceMapFinalize(napi_env env, void * data, void *) {
    auto * handle = static_cast<SourceMapHandle *>(data);
    handle->release(env);
    delete handle;
  }

  /**
   * Wrap decoded data in the External JS holds. The data may be shared with other isolates, so this
   * takes a reference rather than consuming it.
   *
   * EVERY holder charges the full size, so the process-wide total over-counts a shared map by the number
   * of sharers. That is deliberate: the charge is a pressure signal about what this isolate's handle
   * PINS, not an ownership tally. Charging only the isolate that decoded would lose the charge when that
   * worker exits — its accounting dies with it while the map stays alive under the remaining holders,
   * leaving live memory nobody is pressured to release. See {@link SourceMapCache}.
   */
  static napi_value sourceMapPublish(napi_env env, std::shared_ptr<const SourceMapData> data) noexcept {
    auto * handle = new (std::nothrow) SourceMapHandle();
    if (handle == nullptr) [[unlikely]] {
      return nullptr;
    }
    handle->shared = std::move(data);
    napi_value ext;
    if (napi_create_external(env, handle, sourceMapFinalize, nullptr, &ext) != napi_ok) [[unlikely]] {
      delete handle;
      return nullptr;
    }
    int64_t ignored;
    handle->reported = static_cast<int64_t>(handle->shared->memoryBytes());
    napi_adjust_external_memory(env, handle->reported, &ignored);
    return ext;
  }

  /** Validate the External and return the live handle, or null (with a pending throw). */
  static FSH_FORCE_INLINE SourceMapHandle * sourceMapUnwrap(napi_env env, napi_value value) noexcept {
    void * ptr = nullptr;
    if (napi_get_value_external(env, value, &ptr) != napi_ok || (ptr == nullptr)) [[unlikely]] {
      napi_throw_type_error(env, nullptr, "SourceMap: invalid handle");
      return nullptr;
    }
    auto * handle = static_cast<SourceMapHandle *>(ptr);
    if (handle->magic != SOURCE_MAP_MAGIC) [[unlikely]] {
      napi_throw_error(env, nullptr, "SourceMap: handle is disposed");
      return nullptr;
    }
    return handle;
  }

  /** sourceMapOpen(path) → Promise<External | null> */
  static Napi::Value bindSourceMapOpen(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "SourceMap.open: path must be a string")) {
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new SourceMapOpenWorker(env, deferred, info[0].As<Napi::String>().Utf8Value(), &sourceMapPublish);
    worker->Queue();
    return deferred.Promise();
  }

  /** Build the handle from an already-read buffer, throwing on a malformed map. */
  static napi_value sourceMapFromBuffer(napi_env env, OwnedBuf<char> && raw, const char * what) noexcept {
    SourceMapData data;
    const char * err = nullptr;
    if (!source_map_parse(std::move(raw), data, err)) {
      char msg[256];
      (void)snprintf(msg, sizeof(msg), "%s: %s", what, (err != nullptr) ? err : "invalid source map");
      napi_throw_error(env, nullptr, msg);
      return nullptr;
    }
    napi_value handle = sourceMapPublish(env, std::make_shared<const SourceMapData>(std::move(data)));
    if (handle == nullptr) [[unlikely]] {
      napi_throw_error(env, nullptr, "SourceMap: out of memory");
    }
    return handle;
  }

  /**
   * sourceMapOpenSync(path) → External | undefined | null
   *
   * `undefined` means there is no map to read — missing, unreadable, or not a regular file. That is a
   * normal answer, not a failure: callers ask speculatively and fall back to unmapped positions.
   * `null` means the map decoded but the wrapper could not be allocated. Only a file that exists and is
   * malformed throws, since that is a caller naming a specific file that turned out not to be one.
   */
  static Napi::Value bindSourceMapOpenSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "SourceMap.openSync: path must be a string")) {
      return {env, nullptr};
    }
    const char * err = nullptr;
    auto decoded = SourceMapCache::open(info[0].As<Napi::String>().Utf8Value().c_str(), err);
    if (!decoded) {
      if (err != nullptr) {
        char msg[256];
        (void)snprintf(msg, sizeof(msg), "SourceMap.openSync: %s", err);
        napi_throw_error(env, nullptr, msg);
        return {env, nullptr};
      }
      return env.Undefined();  // no map to read
    }
    // Null, not a throw, if the wrapper cannot be allocated: the caller's fallback is an unmapped stack
    // trace, where an exception raised while formatting one would bury the error being reported.
    napi_value handle = sourceMapPublish(env, std::move(decoded));
    return (handle != nullptr) ? Napi::Value(env, handle) : env.Null();
  }

  /** sourceMapParse(json: string | Uint8Array) → External */
  static Napi::Value bindSourceMapParse(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    OwnedBuf<char> raw;

    // The read paths cap the input; this one has to as well, or `parse` becomes
    // the way around it (a Uint8Array can exceed 4GiB on 64-bit Node).
    const auto tooBig = [&](size_t n) {
      if (n > SOURCE_MAP_MAX_BYTES) [[unlikely]] {
        napi_throw_error(env, nullptr, "SourceMap.parse: source map is too large");
        return true;
      }
      return false;
    };

    napi_valuetype type;
    if (napi_typeof(env, info[0], &type) == napi_ok && type == napi_string) {
      size_t len = 0;
      napi_get_value_string_utf8(env, info[0], nullptr, 0, &len);
      if (tooBig(len)) {
        return {env, nullptr};
      }
      raw = OwnedBuf<char>::alloc(len + SOURCE_MAP_PAD);
      if (!raw) [[unlikely]] {
        napi_throw_error(env, nullptr, "SourceMap.parse: out of memory");
        return {env, nullptr};
      }
      size_t written = 0;
      napi_get_value_string_utf8(env, info[0], raw.ptr, len + 1, &written);
      memset(raw.ptr + written, 0, SOURCE_MAP_PAD);
      raw.truncate(written);
    } else {
      bool isTypedArray = false;
      if (napi_is_typedarray(env, info[0], &isTypedArray) != napi_ok || !isTypedArray) [[unlikely]] {
        napi_throw_type_error(env, nullptr, "SourceMap.parse: expected a string or Uint8Array");
        return {env, nullptr};
      }
      // Copied rather than viewed: the handle may retain these bytes for
      // `sourcesContent`, and JS is free to mutate or detach its buffer.
      auto arr = info[0].As<Napi::Uint8Array>();
      if (tooBig(arr.ByteLength())) {
        return {env, nullptr};
      }
      raw = OwnedBuf<char>::alloc(arr.ByteLength() + SOURCE_MAP_PAD);
      if (!raw) [[unlikely]] {
        napi_throw_error(env, nullptr, "SourceMap.parse: out of memory");
        return {env, nullptr};
      }
      memcpy(raw.ptr, arr.Data(), arr.ByteLength());
      memset(raw.ptr + arr.ByteLength(), 0, SOURCE_MAP_PAD);
      raw.truncate(arr.ByteLength());
    }

    return {env, sourceMapFromBuffer(env, std::move(raw), "SourceMap.parse")};
  }

  /**
   * sourceMapMeta(handle) → `[file, sourceRoot, sourceCount, nameCount, lineCount,
   * segmentCount, hasSourcesContent, memoryBytes]`
   *
   * Positional, not an object: `Set("name", …)` builds a fresh JS string for each
   * key, which measured 660ns for the eight of them — more than a small map's
   * entire parse. Indexed writes need no key at all (~180ns). The TS wrapper
   * unpacks it once per SourceMap and this shape never reaches a caller.
   */
  static Napi::Value bindSourceMapMeta(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }
    const SourceMapData & data = *handle->shared;
    napi_value arr;
    if (napi_create_array_with_length(env, 8, &arr) != napi_ok) [[unlikely]] {
      return {env, nullptr};
    }
    napi_value result;
    napi_set_element(env, arr, 0, fsh_make_string(env, data.file));
    napi_set_element(env, arr, 1, fsh_make_string(env, data.sourceRoot));
    napi_create_double(env, static_cast<double>(data.sources.count()), &result);
    napi_set_element(env, arr, 2, result);
    napi_create_double(env, static_cast<double>(data.names.count()), &result);
    napi_set_element(env, arr, 3, result);
    napi_create_double(env, static_cast<double>(data.lineCount()), &result);
    napi_set_element(env, arr, 4, result);
    napi_create_double(env, static_cast<double>(data.generatedColumns.count), &result);
    napi_set_element(env, arr, 5, result);
    napi_get_boolean(env, !data.contentOffsets.empty(), &result);
    napi_set_element(env, arr, 6, result);
    napi_create_double(env, static_cast<double>(handle->reported), &result);
    napi_set_element(env, arr, 7, result);
    return {env, arr};
  }

  /**
   * sourceMapQuery(handle, line, column, out) → boolean
   *
   * `line` is 1-based and `column` 0-based (the source-map spec's generated
   * coordinates, and what V8 call sites report minus one column). On a hit,
   * `out[offset .. offset+3]` receives [sourceIndex, sourceLine, sourceColumn,
   * nameIndex] — indices rather than strings, so a frame that resolves to an
   * already-seen source costs no string marshalling at all.
   *
   * The line, the column and the output array are all passed per call, which
   * costs about 30ns of N-API marshalling against a ~10ns lookup. Handing JS a
   * native-backed Int32Array once and reading the arguments out of it was
   * measured at 62 → 35ns per query, but a JS caller can `transfer()` such a
   * buffer and leave the cached pointer dangling — so the arguments stay
   * arguments. `sourceMapQueryMany` is the answer for a whole stack.
   */
  static Napi::Value bindSourceMapQuery(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }

    napi_typedarray_type type;
    size_t length = 0;
    void * outData = nullptr;
    int32_t offset = 0;
    napi_get_value_int32(env, info[4], &offset);
    if (
      napi_get_typedarray_info(env, info[3], &type, &length, &outData, nullptr, nullptr) != napi_ok ||
      type != napi_int32_array || offset < 0 || static_cast<size_t>(offset) + 4 > length
    ) [[unlikely]] {
      napi_throw_type_error(env, nullptr, "SourceMap: out must be an Int32Array with room for 4 elements at offset");
      return {env, nullptr};
    }

    int32_t line = 0;
    int32_t column = 0;
    napi_get_value_int32(env, info[1], &line);
    napi_get_value_int32(env, info[2], &column);
    if (line < 1) [[unlikely]] {
      return Napi::Boolean::New(env, false);
    }

    const SourceMapOrigin * origin = source_map_query((*handle->shared), static_cast<uint32_t>(line - 1), column);
    if ((origin == nullptr) || origin->sourceIndex < 0) {
      return Napi::Boolean::New(env, false);
    }
    int32_t * out = static_cast<int32_t *>(outData) + offset;
    out[0] = origin->sourceIndex;
    out[1] = origin->sourceLine;
    out[2] = origin->sourceColumn;
    out[3] = origin->nameIndex;
    return Napi::Boolean::New(env, true);
  }

  /**
   * sourceMapQueryMany(handle, positions, out, count) → number of hits
   *
   * `positions` holds `count` [line, column] pairs; `out` receives 4 ints per
   * pair, with `sourceIndex` = -1 marking a miss. One crossing for a whole stack
   * trace: at ~20ns of N-API floor plus ~20ns of argument marshalling per call,
   * a per-frame API spends more on the boundary than on the lookup.
   */
  static Napi::Value bindSourceMapQueryMany(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }

    napi_typedarray_type inType;
    napi_typedarray_type outType;
    size_t inLength = 0;
    size_t outLength = 0;
    void * inData = nullptr;
    void * outData = nullptr;
    int32_t count = 0;
    napi_get_value_int32(env, info[3], &count);
    if (
      napi_get_typedarray_info(env, info[1], &inType, &inLength, &inData, nullptr, nullptr) != napi_ok ||
      napi_get_typedarray_info(env, info[2], &outType, &outLength, &outData, nullptr, nullptr) != napi_ok ||
      inType != napi_int32_array || outType != napi_int32_array || count < 0 ||
      static_cast<size_t>(count) * 2 > inLength || static_cast<size_t>(count) * 4 > outLength
    ) [[unlikely]] {
      napi_throw_type_error(env, nullptr, "SourceMap: positions/out must be Int32Arrays large enough for count");
      return {env, nullptr};
    }

    const SourceMapData & data = *handle->shared;
    const auto * positions = static_cast<const int32_t *>(inData);
    auto * out = static_cast<int32_t *>(outData);
    int32_t hits = 0;
    for (int32_t i = 0; i < count; ++i) {
      const int32_t line = positions[i * 2];
      const SourceMapOrigin * origin =
        line < 1 ? nullptr : source_map_query(data, static_cast<uint32_t>(line - 1), positions[(i * 2) + 1]);
      int32_t * slot = out + (i * 4);
      if ((origin == nullptr) || origin->sourceIndex < 0) {
        slot[0] = -1;
        continue;
      }
      slot[0] = origin->sourceIndex;
      slot[1] = origin->sourceLine;
      slot[2] = origin->sourceColumn;
      slot[3] = origin->nameIndex;
      ++hits;
    }
    return Napi::Number::New(env, hits);
  }

  /** sourceMapStringAt(handle, kind, index) → string | null. kind: 0 = source, 1 = name. */
  static Napi::Value bindSourceMapStringAt(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }
    int32_t kind = 0;
    int32_t index = 0;
    napi_get_value_int32(env, info[1], &kind);
    napi_get_value_int32(env, info[2], &index);
    const StringPool & from = kind == 0 ? (*handle->shared).sources : (*handle->shared).names;
    if (index < 0 || static_cast<size_t>(index) >= from.count()) {
      return env.Null();
    }
    size_t length;
    const char * text = from.at(static_cast<size_t>(index), length);
    return {env, fsh_make_string(env, text, length)};
  }

  /** sourceMapStrings(handle, kind) → string[]. kind: 0 = source, 1 = name. */
  static Napi::Value bindSourceMapStrings(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }
    int32_t kind = 0;
    napi_get_value_int32(env, info[1], &kind);
    const StringPool & from = kind == 0 ? (*handle->shared).sources : (*handle->shared).names;
    const size_t count = from.count();
    auto arr = Napi::Array::New(env, count);
    for (size_t i = 0; i < count; ++i) {
      size_t length;
      const char * text = from.at(i, length);
      arr.Set(static_cast<uint32_t>(i), Napi::Value(env, fsh_make_string(env, text, length)));
    }
    return arr;
  }

  /** sourceMapContentAt(handle, index) → string | null (JSON-unescaped on demand). */
  static Napi::Value bindSourceMapContentAt(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const SourceMapHandle * handle = sourceMapUnwrap(env, info[0]);
    if (handle == nullptr) {
      return {env, nullptr};
    }
    int32_t index = 0;
    napi_get_value_int32(env, info[1], &index);
    const SourceMapData & data = *handle->shared;
    if (index < 0 || static_cast<size_t>(index) >= data.contentOffsets.size()) {
      return env.Null();
    }
    const uint32_t offset = data.contentOffsets[static_cast<size_t>(index)];
    if (offset == UINT32_MAX || !data.raw) {
      return env.Null();
    }
    const char * text = data.raw.ptr + offset;
    const size_t n = data.contentLengths[static_cast<size_t>(index)];
    if (memchr(text, '\\', n) == nullptr) {
      return {env, fsh_make_string(env, text, n)};
    }
    std::string decoded;
    if (!source_map_detail::unescape(text, n, decoded)) {
      return env.Null();
    }
    return {env, fsh_make_string(env, decoded)};
  }

  /** sourceMapClose(handle) → void. Idempotent; the finalizer handles the rest. */
  static Napi::Value bindSourceMapClose(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    void * ptr = nullptr;
    if (napi_get_value_external(env, info[0], &ptr) == napi_ok && (ptr != nullptr)) {
      auto * handle = static_cast<SourceMapHandle *>(ptr);
      if (handle->magic == SOURCE_MAP_MAGIC) {
        handle->release(env);
      }
    }
    return env.Undefined();
  }

}  // namespace fast_fs_hash

#endif
