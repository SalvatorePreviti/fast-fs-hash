/**
 * git-config-core.h — every entry of git's config for a repository, as `git config --list` gives them, or none where
 * git would fail or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_CORE_H
#define _FAST_FS_HASH_GIT_CONFIG_CORE_H

#include "git/GitRepository.h"
#include "git/git-config-files.h"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string_view>

namespace fast_fs_hash {

  /** Whether `text` is UTF-8 as a JS string keeps it: no overlong form, no surrogate, nothing past U+10FFFF. */
  inline bool git_is_utf8_(std::string_view text) noexcept {
    for (size_t i = 0; i < text.size();) {
      const auto lead = static_cast<uint8_t>(text[i++]);
      if (lead < 0x80) {
        continue;
      }
      if (lead < 0xC2 || lead > 0xF4) {
        return false;
      }
      const size_t more = lead < 0xE0 ? 1 : (lead < 0xF0 ? 2 : 3);
      // What the second byte is held to where the lead alone does not settle it
      const uint8_t low = lead == 0xE0 ? 0xA0 : (lead == 0xF0 ? 0x90 : 0x80);
      const uint8_t high = lead == 0xED ? 0x9F : (lead == 0xF4 ? 0x8F : 0xBF);
      for (size_t k = 0; k < more; ++k, ++i) {
        const auto byte = i < text.size() ? static_cast<uint8_t>(text[i]) : uint8_t{0};
        if (byte < (k == 0 ? low : 0x80) || byte > (k == 0 ? high : 0xBF)) {
          return false;
        }
      }
    }
    return true;
  }

  /** A repository's config entries in the order git reads them, those of the files `of` names, in its settings; null
   *  where git fails to read them or only git can tell which files it reads. */
  inline std::shared_ptr<const GitSettings> git_config_open_(GitRepository & repository, GitConfigFiles of) {
    const GitEnv & env = repository.env;
    std::shared_ptr<const GitSettings> settings = repository.openWhole(of);
    if (of == GitConfigFiles::ALL && !env.hasConfigSystemFile && !env.noSystem && repository.systemUnknown()) {
      return nullptr;
    }
    return settings;
  }

  /** git_config_open_'s settings, as `git config` lists them: null also where a key or value is not UTF-8. */
  inline std::shared_ptr<const GitSettings> git_config_run(GitRepository & repository, GitConfigFiles of) {
    std::shared_ptr<const GitSettings> settings = git_config_open_(repository, of);
    if (settings == nullptr) {
      return nullptr;
    }
    for (const auto & [key, value] : settings->entries.list) {
      if (!git_is_utf8_(key) || (value && !git_is_utf8_(*value))) {
        return nullptr;
      }
    }
    return settings;
  }

}  // namespace fast_fs_hash

#endif
