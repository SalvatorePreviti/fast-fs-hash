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

#include "core/includes.h"

#ifdef __APPLE__

#  include <cerrno>
#  include <cstring>
#  include <fcntl.h>
#  include <type_traits>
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
    uint64_t diskBytes;  // with `Disk` only: the space it takes, every fork of a file
    uint32_t links;  // with `Disk` only: a file's hard links; 1 for a directory
  };

  /**
   * Enumerate the open directory `fd` (left open), `onEntry(const BulkDirEntry &)` per entry but "." and "..", as lstat
   * types them; a `bool` `onEntry` returning false ends the scan, a success. False when the volume has no bulk support
   * or a scan fails midway: the caller discards what `onEntry` accumulated and reads the directory with readdir.
   * `Disk` fills `diskBytes` and `links`, and fails on a mount point: only lstat tells its own space.
   */
  template <bool Disk = false, typename Cb>
  // called once per entry: forwarding would move it on the first call
  // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
  inline bool fsh_bulk_scan_fd(int fd, Cb && onEntry) noexcept {
    struct attrlist attrs;
    memset(&attrs, 0, sizeof(attrs));
    attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
    attrs.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME | ATTR_CMN_FILEID;
    attrs.dirattr = ATTR_DIR_MOUNTSTATUS | (Disk ? ATTR_DIR_ALLOCSIZE : 0);
    constexpr attrgroup_t FILE_DISK = Disk ? ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE : 0;
    attrs.fileattr = ATTR_FILE_DATALENGTH | FILE_DISK;

    char buf[32 * 1024];  // ~200 small records per syscall
    for (;;) {
      const int n = ::getattrlistbulk(fd, &attrs, buf, sizeof(buf), 0);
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
        // the dir attrs (directories only), then the file attrs (DATALENGTH regular files only); memcpy for alignment.
        attribute_set_t returned;
        memcpy(&returned, record + sizeof(uint32_t), sizeof(returned));
        const char * fieldCursor = record + sizeof(uint32_t) + sizeof(attribute_set_t);
        // The layout below holds only for the attributes asked; a volume returning fewer gets readdir instead.
        constexpr attrgroup_t COMMON = ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME | ATTR_CMN_FILEID;
        constexpr size_t FIXED = sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(attrreference_t) +
          sizeof(fsobj_type_t) + sizeof(struct timespec) + sizeof(uint64_t);
        if ((returned.commonattr & COMMON) != COMMON || recLen < FIXED || cursor > buf + sizeof(buf)) {
          return false;
        }

        attrreference_t nameRef;
        memcpy(&nameRef, fieldCursor, sizeof(nameRef));
        if (nameRef.attr_dataoffset < 0 || fieldCursor + nameRef.attr_dataoffset + nameRef.attr_length > cursor) {
          return false;
        }
        BulkDirEntry entry;
        entry.name = fieldCursor + nameRef.attr_dataoffset;
        entry.nameLen = nameRef.attr_length > 0 ? nameRef.attr_length - 1 : 0;  // length includes the NUL
        fieldCursor += sizeof(attrreference_t);

        fsobj_type_t objType;
        memcpy(&objType, fieldCursor, sizeof(objType));
        fieldCursor += sizeof(objType);

        struct timespec mtime;
        memcpy(&mtime, fieldCursor, sizeof(mtime));
        fieldCursor += sizeof(mtime);
        entry.mtimeNs = (static_cast<uint64_t>(mtime.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(mtime.tv_nsec);

        memcpy(&entry.ino, fieldCursor, sizeof(entry.ino));
        fieldCursor += sizeof(entry.ino);

        entry.size = 0;
        entry.mountPoint = false;
        if constexpr (Disk) {
          if (objType != VDIR) {
            if (
              (returned.fileattr & FILE_DISK) != FILE_DISK ||
              fieldCursor + sizeof(entry.links) + sizeof(entry.diskBytes) > cursor
            ) [[unlikely]] {
              return false;
            }
            memcpy(&entry.links, fieldCursor, sizeof(entry.links));
            fieldCursor += sizeof(entry.links);
            memcpy(&entry.diskBytes, fieldCursor, sizeof(entry.diskBytes));
            fieldCursor += sizeof(entry.diskBytes);
          }
        }
        if (objType == VDIR) {
          entry.kind = 1;
          if (!(returned.dirattr & ATTR_DIR_MOUNTSTATUS) || fieldCursor + sizeof(uint32_t) > cursor) {
            return false;  // a scan that cannot tell mount points is no listing to trust a walk on
          }
          uint32_t mountStatus;
          memcpy(&mountStatus, fieldCursor, sizeof(mountStatus));
          entry.mountPoint = (mountStatus & DIR_MNTSTATUS_MNTPOINT) != 0;
          if constexpr (Disk) {
            fieldCursor += sizeof(mountStatus);
            if (entry.mountPoint || !(returned.dirattr & ATTR_DIR_ALLOCSIZE) || fieldCursor + sizeof(off_t) > cursor)
              [[unlikely]] {
              return false;
            }
            memcpy(&entry.diskBytes, fieldCursor, sizeof(entry.diskBytes));
            entry.links = 1;
          }
        } else if (objType == VREG) {
          entry.kind = 2;
          // ATTR_FILE_DATALENGTH is only present for regular files: for anything else it must not be read.
          if (!(returned.fileattr & ATTR_FILE_DATALENGTH) || fieldCursor + sizeof(off_t) > cursor) {
            return false;
          }
          off_t dataLength;
          memcpy(&dataLength, fieldCursor, sizeof(dataLength));
          entry.size = static_cast<uint64_t>(dataLength);
        } else {
          entry.kind = 3;
        }
        if constexpr (std::is_same_v<decltype(onEntry(entry)), bool>) {
          if (!onEntry(entry)) {
            return true;
          }
        } else {
          onEntry(entry);
        }
      }
    }
    return true;
  }

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
