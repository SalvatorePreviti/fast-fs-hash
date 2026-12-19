#ifndef _FAST_FS_HASH_READ_FILE_H
#define _FAST_FS_HASH_READ_FILE_H

#include "core/OwnedBuf.h"
#include "io/FfshFile.h"

#include <cstddef>
#include <cstdint>
#include <string>

namespace fast_fs_hash {

  /** The bytes of the file at `path`, of any size; none when it is empty, cannot be read whole or is more than memory
   *  gives. Read, not mapped: for a file another program replaces, or cuts short. */
  inline OwnedBuf<> read_file_bytes(const std::string & path) {
    FfshFile file(path.c_str());
    const int64_t size = file ? file.fsize() : -1;
    OwnedBuf<> bytes = OwnedBuf<>::alloc(size > 0 ? static_cast<size_t>(size) : 0);
    if (bytes && file.pread_at_most(bytes.ptr, bytes.len, 0) != size) {
      bytes.reset();
    }
    return bytes;
  }

}  // namespace fast_fs_hash

#endif
