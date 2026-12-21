#ifndef _FAST_FS_HASH_READ_FILE_H
#define _FAST_FS_HASH_READ_FILE_H

#include "core/OwnedBuf.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>

namespace fast_fs_hash {

  /** The bytes of the file at `path`, of any size; none when it is empty, cannot be read whole or is more than memory
   *  gives. Of one that does not start with `magic`, its first bytes alone, nothing allocated for the rest. Read, not
   *  mapped: for a file another program replaces, or cuts short. */
  inline OwnedBuf<> read_file_bytes(FfshFile & file, std::string_view magic = {}) {
    const int64_t size = file ? file.fsize() : -1;
    if (size <= 0) {
      return {};
    }
    if (const size_t head = std::min(magic.size(), static_cast<size_t>(size)); head != 0) {
      OwnedBuf<> start = OwnedBuf<>::alloc(head);  // as long as the magic, not the file
      if (!start || file.pread_at_most(start.ptr, head, 0) != static_cast<int64_t>(head)) {
        return {};
      }
      if (std::memcmp(start.ptr, magic.data(), head) != 0) {
        return start;
      }
    }
    OwnedBuf<> bytes = OwnedBuf<>::alloc(static_cast<size_t>(size));
    if (bytes && file.pread_at_most(bytes.ptr, bytes.len, 0) != static_cast<int64_t>(bytes.len)) {
      bytes.reset();
    }
    return bytes;
  }

  /** read_file_bytes of the file at `path`. */
  inline OwnedBuf<> read_file_bytes(const std::string & path, std::string_view magic = {}) {
    FfshFile file(path.c_str());
    return read_file_bytes(file, magic);
  }

}  // namespace fast_fs_hash

#endif
