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

  /** The entries of the config file that holds `text`, following no include, up to a line git cannot parse: null there
   *  if `whole`, and for a NUL, where git ends a value. */
  inline GitConfigList git_config_list_(const std::string & text, bool whole) {
    GitConfigLister lister;
    bool failed = false;
    git_config_lines_(text, lister, [&failed] {
      failed = true;
      return true;
    });
    const bool none = (failed && whole) || text.find('\0') != std::string::npos;
    return none ? nullptr : std::make_shared<const std::vector<GitConfigEntry>>(std::move(lister.list));
  }

  /** The entries of GIT_CONFIG's file `named`, the one git config lists then, following no include: those it could
   *  read; null for `-`, git's own input. */
  inline GitConfigList git_config_named_(const std::string & root, const std::string & named) {
    std::string text;
    const std::string path = git_path_from_(root, named);
    const GitFileRead got = named == "-" ? GitFileRead::LARGE : git_read_(path, text);
    const bool none = got == GitFileRead::LARGE || (git_read_broke_(got) && !git_null_device_(got, path));
    return none ? nullptr : git_config_list_(text, false);
  }

  /** A repository's config entries in the order git reads them, those of the files `of` names: git's list or, where git
   *  fails, what could be read; null where only git can tell its list, or it is another than these entries. */
  inline GitConfigList git_config_run(GitRepository & repository, GitConfigFiles of) {
    const bool all = of == GitConfigFiles::ALL;
    const std::shared_ptr<const GitSettings> settings = repository.open(of);
    if (settings == nullptr) {
      return nullptr;
    }
    const GitConfigEntries & entries = settings->entries;
    const bool named = all && repository.env.configFile;
    // A repository of a format it does not take, git lists without: the one list told where nothing failed
    const bool passed = !entries.failed && !entries.opens(settings->config.version);
    if (!named && (entries.untold || (all && (passed || !settings->systemKnown)))) {
      return nullptr;
    }
    GitConfigList list = named ? git_config_named_(settings->place->root, *repository.env.configFile)
                               : GitConfigList(settings, &entries.list);
    const bool whole = list != nullptr && std::ranges::all_of(*list, [](const GitConfigEntry & entry) {
                         return git_is_utf8_(entry.first) && (!entry.second || git_is_utf8_(*entry.second));
                       });
    return whole ? list : nullptr;
  }

}  // namespace fast_fs_hash

#endif
