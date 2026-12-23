/**
 * git-listing.h — a folder's entries as git reads them (dir.c), one after the other.
 */

#ifndef _FAST_FS_HASH_GIT_LISTING_H
#define _FAST_FS_HASH_GIT_LISTING_H

#include "git/git-files.h"

#include <cerrno>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#  include "io/win-list-dir.h"
#else
#  include <dirent.h>
#  include <fcntl.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

  /** What a listing reads into, kept by a caller of several. */
  struct GitListBuffers {
    std::string name;
#ifdef _WIN32
    std::vector<uint64_t> records;
    std::vector<PollDirEntry> entries;
#endif
  };

  /** Gives `take(name, kind)` each entry of `folder`, no link, until it answers false; the name, which it may change,
   * is the disk's. FOLDER once each was given or `take` ended it, else why not: DENIED, GONE, or UNREADABLE, some
   *  perhaps given. On Windows the folder is read whole first. */
  template <typename Take>
  GitEntryKind git_list_(const std::string & folder, GitListBuffers & buffers, const Take & take) {
#ifndef _WIN32
    const int fd = ::open(folder.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
    if (fd < 0) {
      return git_failed_kind_(errno);
    }
    DIR * dir = ::fdopendir(fd);
    if (dir == nullptr) [[unlikely]] {
      ::close(fd);
      return GitEntryKind::UNREADABLE;
    }
    bool whole = true;
    for (;;) {
      errno = 0;
      const struct dirent * entry = ::readdir(dir);
      if (entry == nullptr) {
        whole = errno == 0;
        break;
      }
      const char * name = entry->d_name;
      if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
        continue;
      }
      GitEntryKind kind = GitEntryKind::OTHER;
      switch (entry->d_type) {
        case DT_REG:
        case DT_LNK: kind = GitEntryKind::FILE; break;
        case DT_DIR: kind = GitEntryKind::FOLDER; break;
        case DT_UNKNOWN: kind = git_entry_kind_(fd, name); break;
        default: break;
      }
      buffers.name = name;
      if (!take(buffers.name, kind)) {
        break;
      }
    }
    ::closedir(dir);
#else
    bool git = false;
    bool gitignore = false;
    bool whole = true;
    if (!poll_list_dir_(folder, false, buffers.records, buffers.entries, git, gitignore, &whole)) {
      return git_failed_kind_(::GetLastError());
    }
    std::wstring wide;
    for (PollDirEntry & entry : buffers.entries) {
      GitEntryKind kind = (entry.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 ? GitEntryKind::FOLDER : GitEntryKind::FILE;
      if ((entry.attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        kind =
          git_wide_(folder + "/" + entry.name, wide) ? git_entry_kind_(wide, entry.attrs) : GitEntryKind::UNREADABLE;
      }
      buffers.name = std::move(entry.name);
      if (!take(buffers.name, kind)) {
        return GitEntryKind::FOLDER;
      }
    }
#endif
    return whole ? GitEntryKind::FOLDER : GitEntryKind::UNREADABLE;
  }

}  // namespace fast_fs_hash

#endif
