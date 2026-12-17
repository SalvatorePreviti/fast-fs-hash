/**
 * git-short-id-core.h — an object id as git rev-parse --short prints it, without a git process.
 */

#ifndef _FAST_FS_HASH_GIT_SHORT_ID_CORE_H
#define _FAST_FS_HASH_GIT_SHORT_ID_CORE_H

#include "git/git-config-core.h"
#include "git/git-objects-core.h"
#include "git/git-repository-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace fast_fs_hash {

  struct GitShortIdOptions {
    std::string id;
    uint32_t length = 0;  // the least digits asked for; 0: core.abbrev's
    std::vector<std::string> abbrevs;  // each core.abbrev the environment sets, after every file's
  };

  /** core.abbrev as a count of digits into `digits`, 0 for git's own scale; false where git refuses it. */
  inline bool git_abbrev_digits_(const std::optional<std::string> & value, size_t most, size_t & digits) {
    static constexpr size_t LEAST = 4;
    if (!value) {
      return false;
    }
    if (git_config_is_bool_(value) && !git_config_bool_(*value, false) && *value != "0") {
      digits = most;
      return true;
    }
    digits = 0;
    std::string lower = *value;
    std::ranges::transform(lower, lower.begin(), [](char c) {
      return c >= 'A' && c <= 'Z' ? static_cast<char>(c + ('a' - 'A')) : c;
    });
    if (lower == "auto") {
      return true;
    }
    if (
      lower.empty() || lower.size() > 2 || lower[0] == '0' ||  // octal
      lower.find_first_not_of("0123456789") != std::string::npos
    ) {
      return false;
    }
    for (const char digit : lower) {
      digits = (digits * 10) + static_cast<size_t>(digit - '0');
    }
    const bool taken = digits >= LEAST;
    digits = std::min(digits, most);
    return taken;
  }

  /** The first digits of options' id that name no other object of its repository into `out`; false where only git can
   *  tell. */
  inline bool git_short_id_run(GitRepository & repository, const GitShortIdOptions & options, std::string & out) {
    GitRepositoryObjects objects;
    uint8_t oid[GIT_OID_MAX];
    const std::shared_ptr<const GitSettings> settings = git_config_run(repository, GitConfigFiles::ALL);
    // An id is as short whatever object git reads for it: refs/replace is not asked
    if (!objects.open(repository, settings, false) || !objects.id(options.id, oid)) {
      return false;
    }
    const size_t most = objects.oidSize * 2;
    size_t digits = 0;
    // Git fails at each it refuses, whatever is asked
    const auto takes = [&](const std::optional<std::string> & value) {
      return git_abbrev_digits_(value, most, digits);
    };
    if (
      !std::ranges::all_of(
        settings->entries.list,
        [&](const GitConfigEntry & entry) {
          return entry.first != "core.abbrev" || takes(entry.second);
        }
      ) ||
      !std::ranges::all_of(options.abbrevs, takes)
    ) {
      return false;
    }
    if (options.length != 0) {
      digits = std::min<size_t>(options.length, most);
    }
    if (digits != most) {
      digits = objects.store->shortest(oid, digits);
    }
    if (digits == 0) {
      return false;
    }
    git_append_hex_(out, oid, objects.oidSize);
    out.resize(std::min(digits, most));
    return true;
  }

}  // namespace fast_fs_hash

#endif
