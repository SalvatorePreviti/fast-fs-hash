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

  /** `value`, a core.abbrev git takes, as a count of digits; 0 for git's own scale. */
  inline size_t git_abbrev_digits_(const std::string & value, size_t most) {
    if (git_config_is_word_(value, "auto")) {
      return 0;
    }
    const std::optional<int> count = git_config_bool_word_(value) ? std::nullopt : git_config_int_(value);
    return count ? std::min(static_cast<size_t>(*count), most) : most;
  }

  /** The first digits of the id options' revision names that start no other object's of its repository into `out`;
   *  false where it names none or only git can tell. */
  inline bool git_short_id_run(GitRepository & repository, const GitShortIdOptions & options, std::string & out) {
    GitRepositoryObjects objects;
    uint8_t oid[GIT_OID_MAX];
    const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL, 0);
    if (settings == nullptr || !repository.systemKnown()) {
      return false;
    }
    // A full id is as short whatever object git reads for it: refs/replace is not asked
    const bool full = git_parse_oid_(options.revision, settings->oidSize(), oid);
    if (
      (!full && options.historyElsewhere) || !objects.open(repository, settings, !full) ||
      !settings->opens(GIT_REV_PARSE)
    ) {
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
    for (const auto & [key, value] : settings->entries.list) {
      digits = key == "core.abbrev" ? git_abbrev_digits_(*value, most) : digits;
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
