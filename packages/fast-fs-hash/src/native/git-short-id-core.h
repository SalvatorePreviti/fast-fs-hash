/**
 * git-short-id-core.h — an object id as git rev-parse --short prints it, without a git process.
 */

#ifndef _FAST_FS_HASH_GIT_SHORT_ID_CORE_H
#define _FAST_FS_HASH_GIT_SHORT_ID_CORE_H

#include "git-config-core.h"
#include "git-objects-core.h"
#include "git-repository-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  struct GitShortIdOptions : GitRepositoryOptions {
    std::string id;
    uint32_t length = 0;  // the least digits asked for; 0: core.abbrev's
    std::optional<std::string> abbrev;  // core.abbrev as the environment sets it, after every file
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
    if (lower.empty() || lower.size() > 2 || lower.find_first_not_of("0123456789") != std::string::npos) {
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
  inline bool git_short_id_run(const GitShortIdOptions & options, std::string & out) {
    GitRepository repository;
    uint8_t oid[GIT_OID_MAX];
    if (!repository.open(options) || !repository.id(options.id, oid)) {
      return false;
    }
    const size_t most = repository.oidSize * 2;
    size_t digits = std::min<size_t>(options.length, most);
    if (digits == 0) {
      std::optional<GitConfigEntry> set;
      if (options.abbrev) {
        set = GitConfigEntry("core.abbrev", options.abbrev);
      } else {
        std::optional<std::vector<GitConfigEntry>> entries = git_config_run(options.root, false, options.env);
        if (!entries) {
          return false;
        }
        for (GitConfigEntry & entry : *entries) {
          if (entry.first == "core.abbrev") {
            set = std::move(entry);
          }
        }
      }
      if (set && !git_abbrev_digits_(set->second, most, digits)) {
        return false;
      }
    }
    if (digits != most) {
      digits = repository.objects->shortest(oid, digits);
    }
    if (digits == 0) {
      return false;
    }
    git_append_hex_(out, oid, repository.oidSize);
    out.resize(std::min(digits, most));
    return true;
  }

}  // namespace fast_fs_hash

#endif
