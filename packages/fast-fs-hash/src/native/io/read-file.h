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
   *  gives. Of one that does not start with `magic`, no more than as many. Read, not mapped: for a file another program
   *  replaces, or cuts short. */
  inline OwnedBuf<> read_file_bytes(const std::string & path, std::string_view magic = {}) {
    FfshFile file(path.c_str());
    const int64_t size = file ? file.fsize() : -1;
    OwnedBuf<> bytes = OwnedBuf<>::alloc(size > 0 ? static_cast<size_t>(size) : 0);
    const size_t head = std::min(magic.size(), bytes.len);
    if (head != 0 && file.pread_at_most(bytes.ptr, head, 0) == static_cast<int64_t>(head)) {
      bytes.len = std::memcmp(bytes.ptr, magic.data(), head) == 0 ? bytes.len : head;
    }
    if (bytes && file.pread_at_most(bytes.ptr, bytes.len, 0) != static_cast<int64_t>(bytes.len)) {
      bytes.reset();
    }
    return bytes;
  }

}  // namespace fast_fs_hash

#endif
