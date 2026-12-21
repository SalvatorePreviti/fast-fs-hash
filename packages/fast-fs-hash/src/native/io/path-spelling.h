/**
 * path-spelling.h — absolute paths as native code spells them: one below another, a folder's entry, a volume's root.
 */

#ifndef _FAST_FS_HASH_PATH_SPELLING_H
#define _FAST_FS_HASH_PATH_SPELLING_H

#include "core/includes.h"

#include <cstddef>
#include <cstring>
#include <string>
#include <string_view>

namespace fast_fs_hash {

#ifdef _WIN32
  /** Whether `path` (wide), whose attributes are `attrs`, is a link: only a reparse point pays a read of its tag. One
   *  whose tag cannot be read stays a link. */
  inline bool watch_win_is_link(const std::wstring & path, DWORD attrs) noexcept {
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0) [[likely]] {
      return false;
    }
    const DWORD tag = fsh_win_reparse_tag(path.c_str());
    return tag == 0 || fsh_win_link_tag(tag);
  }
#endif

  /** Whether `path[0, len)` is a Windows volume root spelled without its trailing `/`: a drive (`X:`) or a share
   *  (`//srv/share`, not a `//?/` or `//./` device path). Never on POSIX. */
  FSH_FORCE_INLINE bool watch_is_bare_volume_root(const char * path, size_t len) noexcept {
#ifdef _WIN32
    if (len == 2) [[unlikely]] {
      return path[1] == ':';
    }
    if (len > 4 && path[0] == '/' && path[1] == '/') [[unlikely]] {
      const char * share = static_cast<const char *>(std::memchr(path + 2, '/', len - 2));
      return share && share - path > 2 && share + 1 < path + len &&
        !std::memchr(share + 1, '/', static_cast<size_t>(path + len - share - 1)) &&
        !(share - path == 3 && (path[2] == '?' || path[2] == '.'));
    }
#else
    (void)path;
    (void)len;
#endif
    return false;
  }

  /** A path from JS as native code spells it: a Windows volume root without its trailing `/`, so a Windows folder's
   *  children are always `folder + '/' + name` (POSIX `/` keeps its `/`: it has no shorter spelling). */
  inline void watch_native_path(std::string & path) noexcept {
    if (path.size() > 1 && path.back() == '/' && watch_is_bare_volume_root(path.data(), path.size() - 1)) [[unlikely]] {
      path.pop_back();
    }
  }

  /** A native path as JS spells it: a volume root with its trailing `/` back (the inverse of watch_native_path). */
  FSH_FORCE_INLINE Napi::String watch_js_path(Napi::Env env, const std::string & path) {
    if (watch_is_bare_volume_root(path.data(), path.size())) [[unlikely]] {
      return Napi::String::New(env, path + '/');
    }
    return Napi::String::New(env, path);
  }

  /** How much of a path below `folder` comes before its first name: `folder` and its `/`, POSIX `/` alone. */
  FSH_FORCE_INLINE size_t watch_below_len(std::string_view folder) noexcept {
    return folder.size() + (!folder.empty() && folder.back() == '/' ? 0 : 1);
  }

  /** What every path below `folder` starts with: `folder + '/'`, or POSIX `/` itself (its children are `/name`). */
  inline std::string watch_below_prefix(const std::string & folder) {
    return !folder.empty() && folder.back() == '/' ? folder : folder + '/';
  }

  /** `folder`'s entry `name`: `folder + '/' + name`, POSIX `/` keeping its one slash. */
  inline std::string watch_child_path(const std::string & folder, std::string_view name) {
    std::string out;
    out.reserve(folder.size() + 1 + name.size());
    out.append(folder);
    if (out.empty() || out.back() != '/') [[likely]] {
      out.push_back('/');
    }
    out.append(name);
    return out;
  }

  /** The length of the folder holding `path` (absolute, `/`-separated; `/` keeps its slash); 0 for a volume's root:
   *  `/`, `X:` or a share `//srv/share` (watch_is_bare_volume_root), so no walk up goes above one. */
  inline size_t watch_parent_folder_len(std::string_view path) noexcept {
    const size_t slash = path.rfind('/');
    if (slash == std::string::npos || slash + 1 == path.size() || watch_is_bare_volume_root(path.data(), path.size()))
      [[unlikely]] {
      return 0;
    }
    return slash == 0 ? 1 : slash;
  }

  /** Whether `path` is the root `root` or under it (a root ending in `/`, POSIX `/`, covers every path). */
  inline bool watch_root_covers(const std::string & root, const std::string & path) noexcept {
    return path.size() >= root.size() && path.starts_with(root) &&
      (path.size() == root.size() || path[root.size()] == '/' || root.back() == '/');
  }

}  // namespace fast_fs_hash

#endif
