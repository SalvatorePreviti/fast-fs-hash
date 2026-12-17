/** win-list-dir.h — a folder's entries on Windows, read through one handle with their attributes and stat. */

#ifndef _FAST_FS_HASH_WIN_LIST_DIR_H
#define _FAST_FS_HASH_WIN_LIST_DIR_H

#include "core/includes.h"

#ifdef _WIN32
#  include <cstdint>
#  include <cwchar>
#  include <string>
#  include <utility>
#  include <vector>
#endif

namespace fast_fs_hash {

#ifdef _WIN32

  /** UTF-16 → UTF-8. */
  inline std::string poll_narrow_(const wchar_t * w, int wlen) noexcept {
    if (wlen <= 0) {
      return std::string();
    }
    const int n = ::WideCharToMultiByte(CP_UTF8, 0, w, wlen, nullptr, 0, nullptr, nullptr);
    if (n <= 0) {
      return std::string();
    }
    std::string s(static_cast<size_t>(n), '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, w, wlen, &s[0], n, nullptr, nullptr);
    return s;
  }

  /** One entry a folder's listing gave: its name, attributes, size, mtime and file index (0 when the volume gives
   *  none; a reparse point's is the link's own). */
  struct PollDirEntry {
    std::string name;
    uint32_t attrs;  // FILE_ATTRIBUTE_*, the reparse bit only on a link (fsh_win_link_tag)
    uint64_t size;
    uint64_t mtime_ns;
    uint64_t fileId;
  };

  /** The entries of `dirAbs` ("." and ".." left out) read through a handle on it into `out`, `buf` the records'
   *  scratch; `.git` and `.gitignore` noted. False when the folder cannot be opened. Unless `follow`, a link at
   *  `dirAbs` is not followed: it lists nothing. `whole`: whether no read failed midway. */
  inline bool poll_list_dir_(
    const std::string & dirAbs,
    bool follow,
    std::vector<uint64_t> & buf,
    std::vector<PollDirEntry> & out,
    bool & hasGit,
    bool & hasGitignore,
    bool * whole = nullptr
  ) {
    out.clear();
    hasGit = false;
    hasGitignore = false;
    const std::wstring w = fsh_win_file_path(dirAbs);
    if (w.empty()) {
      return false;
    }
    const HANDLE h = ::CreateFileW(
      w.c_str(),
      FILE_LIST_DIRECTORY,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT),
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    if (buf.empty()) {
      buf.resize(8192);  // 64 KB, 8-byte aligned as the records are
    }
    const auto take = [&](const auto * e, uint64_t fileId) {
      const wchar_t * wname = e->FileName;
      const int wlen = static_cast<int>(e->FileNameLength / sizeof(wchar_t));
      if (wname[0] == L'.' && (wlen == 1 || (wlen == 2 && wname[1] == L'.'))) {
        return;
      }
      hasGit = hasGit || (wlen == 4 && std::wmemcmp(wname, L".git", 4) == 0);
      hasGitignore = hasGitignore || (wlen == 10 && std::wmemcmp(wname, L".gitignore", 10) == 0);
      std::string name = poll_narrow_(wname, wlen);
      if (name.empty()) [[unlikely]] {
        return;
      }
      // A reparse point's tag is in EaSize (MS-FSCC): only a link's keeps the reparse bit.
      uint32_t attrs = static_cast<uint32_t>(e->FileAttributes);
      if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && !fsh_win_link_tag(e->EaSize)) [[unlikely]] {
        attrs &= ~static_cast<uint32_t>(FILE_ATTRIBUTE_REPARSE_POINT);
      }
      out.push_back(
        PollDirEntry{
          std::move(name),
          attrs,
          static_cast<uint64_t>(e->EndOfFile.QuadPart),
          static_cast<uint64_t>(e->LastWriteTime.QuadPart) * 100ULL,
          fileId
        }
      );
    };
    // The class with file ids, or, on a volume refusing it, the one without (ids unknown).
    bool ids = true;
    bool first = true;
    for (;;) {
      const FILE_INFO_BY_HANDLE_CLASS cls = ids ? (first ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo)
                                                : (first ? FileFullDirectoryRestartInfo : FileFullDirectoryInfo);
      if (!::GetFileInformationByHandleEx(h, cls, buf.data(), static_cast<DWORD>(buf.size() * sizeof(uint64_t)))) {
        if (first && ids && ::GetLastError() != ERROR_NO_MORE_FILES) [[unlikely]] {
          ids = false;
          continue;
        }
        if (whole != nullptr) {
          *whole = ::GetLastError() == ERROR_NO_MORE_FILES;
        }
        break;  // ERROR_NO_MORE_FILES, or a read failing midway, as FindNextFileW ends
      }
      first = false;
      const unsigned char * p = reinterpret_cast<const unsigned char *>(buf.data());
      for (;;) {
        DWORD next;
        if (ids) {
          const auto * e = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO *>(p);
          take(e, static_cast<uint64_t>(e->FileId.QuadPart));
          next = e->NextEntryOffset;
        } else {
          const auto * e = reinterpret_cast<const FILE_FULL_DIR_INFO *>(p);
          take(e, 0);
          next = e->NextEntryOffset;
        }
        if (next == 0) {
          break;
        }
        p += next;
      }
    }
    ::CloseHandle(h);
    return true;
  }

#endif  // _WIN32

}  // namespace fast_fs_hash

#endif
