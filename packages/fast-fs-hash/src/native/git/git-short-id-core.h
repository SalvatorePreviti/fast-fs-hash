/**
 * git-short-id-core.h — the id a revision names as git rev-parse --short prints it, without a git process.
 */

#ifndef _FAST_FS_HASH_GIT_SHORT_ID_CORE_H
#define _FAST_FS_HASH_GIT_SHORT_ID_CORE_H

#include "git/git-config-core.h"
#include "git/git-objects-core.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace fast_fs_hash {

  struct GitShortIdOptions {
    std::string revision;
    uint32_t length = 0;  // the least digits asked for; 0: core.abbrev's
    bool historyElsewhere = false;  // as GitDiffOptions': only a full id answers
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
    const std::string & text = *value;
    if (git_config_is_word_(text, "auto")) {
      return true;
    }
    if (
      text.empty() || text.size() > 2 || text[0] == '0' ||  // octal
      text.find_first_not_of("0123456789") != std::string::npos
    ) {
      return false;
    }
    for (const char digit : text) {
      digits = (digits * 10) + static_cast<size_t>(digit - '0');
    }
    const bool taken = digits >= LEAST;
    digits = std::min(digits, most);
    return taken;
  }

  /** The first digits of the id options' revision names that start no other object's of its repository into `out`;
   *  false where it names none or only git can tell. */
  inline bool git_short_id_run(GitRepository & repository, const GitShortIdOptions & options, std::string & out) {
    GitRepositoryObjects objects;
    uint8_t oid[GIT_OID_MAX];
    const std::shared_ptr<const GitSettings> settings = git_config_run(repository, GitConfigFiles::ALL);
    // A full id is as short whatever object git reads for it: refs/replace is not asked
    const bool full = settings != nullptr && git_parse_oid_(options.revision, settings->oidSize(), oid);
    if ((!full && options.historyElsewhere) || !objects.open(repository, settings, !full)) {
      return false;
    }
    if (!full) {
      GitRevisions revisions(repository, objects);
      if (!revisions.open() || revisions.resolve(options.revision, oid) != GitFound::YES) {
        return false;
      }
    }
    const size_t most = objects.oidSize * 2;
    size_t digits = 0;
    // Git fails at each it refuses, whatever is asked
    if (!std::ranges::all_of(settings->entries.list, [&](const GitConfigEntry & entry) {
          return entry.first != "core.abbrev" || git_abbrev_digits_(entry.second, most, digits);
        })) {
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
