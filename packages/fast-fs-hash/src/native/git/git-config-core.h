/**
 * git-config-core.h — every entry of git's config for a repository, as `git config --list` gives them, or none where
 * git would fail or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_CORE_H
#define _FAST_FS_HASH_GIT_CONFIG_CORE_H

#include "git/GitRepository.h"
#include "git/git-config-files.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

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

  /** Takes each entry of a config file as it stands, for git_config_lines_. */
  struct GitConfigLister {
    std::vector<GitConfigEntry> list;
    std::string prefix;

    void section(const std::string & name, bool sub, const std::string & subsection) {
      this->prefix = name + (sub ? "." + subsection : "") + ".";
    }

    void take(const std::string & key, std::string value, bool bare) {
      this->list.emplace_back(this->prefix + key, bare ? std::nullopt : std::optional(std::move(value)));
    }
  };

  using GitConfigList = std::shared_ptr<const std::vector<GitConfigEntry>>;

  /** The entries of the config file that holds `text`, following no include; null where git cannot parse it. */
  inline GitConfigList git_config_list_(const std::string & text) {
    GitConfigLister lister;
    bool failed = text.find('\0') != std::string::npos;
    git_config_lines_(text, lister, [&failed] {
      failed = true;
      return true;
    });
    return failed ? nullptr : std::make_shared<const std::vector<GitConfigEntry>>(std::move(lister.list));
  }

  /** The entries of GIT_CONFIG's file `named`, the one git config lists then, following no include; null where git
   *  cannot read or parse it. */
  inline GitConfigList git_config_named_(const std::string & root, const std::string & named) {
    if (named.empty() || named == "-") {
      return nullptr;  // git's own input, for `-`
    }
    const std::string path = git_path_from_(root, named);
    std::string text;
    const GitFileRead got = git_read_(path, text);
    return got == GitFileRead::READ || git_null_device_(got, path) ? git_config_list_(text) : nullptr;
  }

  /** A repository's config entries in the order git reads them, those of the files `of` names; null where git fails or
   *  only git can tell. */
  inline GitConfigList git_config_run(GitRepository & repository, GitConfigFiles of) {
    const bool all = of == GitConfigFiles::ALL;
    const std::optional<std::string> & named = repository.env.configFile;
    const std::shared_ptr<const GitSettings> settings = named && !all ? nullptr : repository.open(of);
    if (settings == nullptr || (all && !named && !settings->systemKnown)) {
      return nullptr;
    }
    if ((named || !settings->entries.torn) && !settings->opens(all ? 0 : GIT_READS_PATHS)) {
      return nullptr;
    }
    GitConfigList list =
      named ? git_config_named_(settings->place->root, *named) : GitConfigList(settings, &settings->entries.list);
    const bool whole = list != nullptr && std::ranges::all_of(*list, [](const GitConfigEntry & entry) {
                         return git_is_utf8_(entry.first) && (!entry.second || git_is_utf8_(*entry.second));
                       });
    return whole ? list : nullptr;
  }

}  // namespace fast_fs_hash

#endif
