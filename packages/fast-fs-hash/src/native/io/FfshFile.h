#ifndef _FAST_FS_HASH_FFSH_FILE_IO_H
#define _FAST_FS_HASH_FFSH_FILE_IO_H

/**
 * Platform dispatcher for FfshFile — includes the correct platform-specific
 * implementation (POSIX or Win32).
 *
 * Both platform headers define:
 *   - FfshFile: RAII file handle with read/write/lock/truncate/seek
 *   - FfshFileHandle: opaque lock token (int32_t, -1 = invalid)
 *   - Static helpers: fstat_into / stat_into_at / is_locked / open_rd / close_fd
 *   - DirFd, PathResolver: per-thread path resolution context
 */

#ifdef _WIN32
#  include "io/FfshFileWin32.h"  // IWYU pragma: export
#else
#  include "io/FfshFilePosix.h"  // IWYU pragma: export
#endif

#endif
