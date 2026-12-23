/**
 * git-short-id-core.h — the ids revisions name as git rev-parse --short prints each, without a git process.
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
    std::vector<std::string> revisions;
    bool alone = false;  // the one revision without an answer leaves the call without one
    uint32_t length = 0;  // the least digits asked for; 0: core.abbrev's
  };

  /** `value`, a core.abbrev git takes, as a count of digits; 0 for git's own scale. */
  inline size_t git_abbrev_digits_(const std::string & value, size_t most) {
    if (git_config_is_word_(value, "auto")) {
      return 0;
    }
    const std::optional<int> count = git_config_bool_word_(value) ? std::nullopt : git_config_int_(value);
    return count ? std::min(static_cast<size_t>(*count), most) : most;
  }

  /** Of each of options' revisions a line into `out`: the first digits of the id it names that start no other object's
   * of the repository, empty for none, `?` where only git can tell; false where only git can tell for all, or the one
   * `alone` has no answer. */
  inline bool git_short_ids_run(GitRepository & repository, const GitShortIdOptions & options, std::string & out) {
    GitRepositoryObjects objects;
    const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL, 0);
    if (
      settings == nullptr || !(settings->systemKnown || options.length != 0 || settings->entries.sets("core.abbrev"))
    ) {
      return false;
    }
    if (!objects.open(repository, settings) || !settings->opens(GIT_REV_PARSE)) {
      return false;
    }
    const size_t most = objects.oidSize * 2;
    size_t least = 0;
    for (const auto & [key, value] : settings->entries.list) {
      least = key == "core.abbrev" ? git_abbrev_digits_(*value, most) : least;
    }
    if (options.length != 0) {
      least = std::min<size_t>(options.length, most);
    }
    std::optional<GitRevisions> names;  // for one that is no full id
    for (const std::string & revision : options.revisions) {
      uint8_t oid[GIT_OID_MAX];
      GitFound found = GitFound::YES;
      if (!git_parse_oid_(revision, objects.oidSize, oid)) {
        if (!names) {
          names.emplace(repository, objects).refs().expect(options.revisions.size());
        }
        names->commits().forget();  // each is asked of git apart
        found = names->resolve(revision, oid);
      }
      if (found == GitFound::YES) {
        const size_t digits = least == most ? most : objects.store->shortest(oid, least);
        const size_t start = out.size();
        git_append_hex_(out, oid, objects.oidSize);
        out.resize(start + std::min(digits, most));
        found = digits == 0 ? GitFound::UNTOLD : found;
      }
      if (options.alone && found != GitFound::YES) {
        return false;
      }
      out += found == GitFound::UNTOLD ? "?\n" : "\n";
    }
    return true;
  }

}  // namespace fast_fs_hash

#endif
