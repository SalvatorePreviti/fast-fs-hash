/**
 * bulk-dir-scan.h — macOS getattrlistbulk directory enumeration.
 *
 * One syscall returns name + type + mtime + inode + size for ~200 entries, so a
 * directory scan that needs metadata costs a handful of syscalls instead of a
 * readdir plus one lstat per entry. Measured ~5.7× on a flat 5000-file directory.
 *
 * Shared by the three scanners that need per-entry metadata: `dir_stats_run`,
 * `prune_files_run` and the watcher's `poll_scan_tree`. Deliberately NOT used by
 * `count_files_run` — a pure count has no lstat to eliminate, and decoding these
 * records is ~1.5× SLOWER than reading `d_type` off readdir.
 *
 * The cache has its own `FfshFile::bulk_stat_dir`: it decodes a different attribute
 * set (ctime, no type breakdown), skips everything that is not a regular file, and
 * takes a caller-owned buffer so the pool worker stays stack-resident. Keeping the
 * two apart avoids widening that hot path for callers that do not need it.
 */

#ifndef _FAST_FS_HASH_BULK_DIR_SCAN_H
#define _FAST_FS_HASH_BULK_DIR_SCAN_H

#include "../includes.h"

#ifdef __APPLE__

#  include <cerrno>
#  include <cstring>
#  include <fcntl.h>
#  include <sys/attr.h>
#  include <sys/vnode.h>
#  include <unistd.h>

namespace fast_fs_hash {

  /** One decoded directory entry. `name` points into the iteration buffer and is
   *  only valid for the duration of the callback. */
  struct BulkDirEntry {
    const char * name;
    size_t nameLen;
    int kind;  // 1 = directory, 2 = regular file, 3 = other (symlink, fifo, …)
    uint64_t size;  // regular files only; 0 otherwise
    uint64_t mtimeNs;
    uint64_t ino;
    bool mountPoint;  // a directory another file system is mounted on (its other fields are the covered directory's)
  };

  /**
   * Enumerate the open directory `fd` (left open), `cb(const BulkDirEntry &)` per entry but "." and "..", types
   * not followed, as lstat. False when the volume has no bulk support or a scan fails midway: the caller then
   * discards what the callback accumulated and reads the directory with readdir.
   */
  template <typename Cb>
  inline bool fsh_bulk_scan_fd(int fd, Cb && cb) noexcept {
    struct attrlist al;
    memset(&al, 0, sizeof(al));
    al.bitmapcount = ATTR_BIT_MAP_COUNT;
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME | ATTR_CMN_FILEID;
    al.dirattr = ATTR_DIR_MOUNTSTATUS;
    al.fileattr = ATTR_FILE_DATALENGTH;

    char buf[32 * 1024];  // ~200 small records per syscall
    for (;;) {
      const int n = ::getattrlistbulk(fd, &al, buf, sizeof(buf), 0);
      if (n < 0) {
        if (errno == EINTR) {
          continue;
        }
        return false;  // unsupported volume or I/O error → caller falls back
      }
      if (n == 0) {
        break;  // exhausted
      }

      const char * cursor = buf;
      for (int i = 0; i < n; ++i) {
        const char * record = cursor;
        uint32_t recLen;
        memcpy(&recLen, record, sizeof(recLen));
        cursor += recLen;

        // Packed in ATTR_CMN_* bit order, no padding: RETURNED_ATTRS, NAME, OBJTYPE, MODTIME, FILEID, then
        // the dir attrs (directories only), then the file attrs (regular files only); memcpy for alignment.
        attribute_set_t returned;
        memcpy(&returned, record + sizeof(uint32_t), sizeof(returned));
        const char * fc = record + sizeof(uint32_t) + sizeof(attribute_set_t);

        attrreference_t nameRef;
        memcpy(&nameRef, fc, sizeof(nameRef));
        BulkDirEntry e;
        e.name = fc + nameRef.attr_dataoffset;
        e.nameLen = nameRef.attr_length > 0 ? nameRef.attr_length - 1 : 0;  // length includes the NUL
        fc += sizeof(attrreference_t);

        fsobj_type_t objType;
        memcpy(&objType, fc, sizeof(objType));
        fc += sizeof(objType);

        struct timespec mtime;
        memcpy(&mtime, fc, sizeof(mtime));
        fc += sizeof(mtime);
        e.mtimeNs = static_cast<uint64_t>(mtime.tv_sec) * 1000000000ULL + static_cast<uint64_t>(mtime.tv_nsec);

        memcpy(&e.ino, fc, sizeof(e.ino));
        fc += sizeof(e.ino);

        e.size = 0;
        e.mountPoint = false;
        if (objType == VDIR) {
          e.kind = 1;
          if (returned.dirattr & ATTR_DIR_MOUNTSTATUS) {
            uint32_t mountStatus;
            memcpy(&mountStatus, fc, sizeof(mountStatus));
            e.mountPoint = (mountStatus & DIR_MNTSTATUS_MNTPOINT) != 0;
          }
        } else if (objType == VREG) {
          e.kind = 2;
          // ATTR_FILE_DATALENGTH is only present for regular files; for anything
          // else the record ends after FILEID, so it must not be read.
          off_t dataLength;
          memcpy(&dataLength, fc, sizeof(dataLength));
          e.size = static_cast<uint64_t>(dataLength);
        } else {
          e.kind = 3;
        }
        cb(e);
      }
    }
    return true;
  }

  /** {@link fsh_bulk_scan_fd} over the directory at `path`. */
  template <typename Cb>
  inline bool fsh_bulk_scan_dir(const char * path, Cb && cb) noexcept {
    const int fd = ::open(path, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (fd < 0) {
      return false;
    }
    const bool ok = fsh_bulk_scan_fd(fd, cb);
    ::close(fd);
    return ok;
  }

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
