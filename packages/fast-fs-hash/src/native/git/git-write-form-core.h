/**
 * git-write-form-core.h — how git's config has objects written: loose or in a pack, synced to the disk, for whom. Its
 * rules come from runs beside git 2.98 and from its documentation, not from its sources.
 */

#ifndef _FAST_FS_HASH_GIT_WRITE_FORM_CORE_H
#define _FAST_FS_HASH_GIT_WRITE_FORM_CORE_H

#include "git/git-config-files.h"
#include "git/git-damage.h"

#include <algorithm>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace fast_fs_hash {

  /** How a new file is waited for: not; until the system handed it to the disk; until the disk has it. BATCH: the last
   *  of a call's files as FULL, the others as WRITEOUT. */
  enum class GitSync : uint8_t { NONE, WRITEOUT, FULL, BATCH };

  /** How objects are written. */
  struct GitWriteForm {
    size_t packFrom = 100;  // from this many new objects on, a pack; 0: never
    GitSync loose = GitSync::NONE;
    GitSync pack = GitSync::NONE;  // never BATCH
    GitSync packIndex = GitSync::NONE;  // the same
    int shared = 0;  // git_shared_perm_'s
  };

  inline constexpr uint8_t GIT_FSYNC_LOOSE = 1;
  inline constexpr uint8_t GIT_FSYNC_PACK = 2;
  inline constexpr uint8_t GIT_FSYNC_PACK_INDEX = 4;

  /** The words of core.fsync but for `none`, and what each has synced of GIT_FSYNC_*. */
  struct GitFsyncWord {
    std::string_view name;
    uint8_t parts;
  };
  inline constexpr GitFsyncWord GIT_FSYNC_WORDS[] = {
    {"loose-object", GIT_FSYNC_LOOSE},
    {"pack", GIT_FSYNC_PACK},
    {"pack-metadata", GIT_FSYNC_PACK_INDEX},
    {"derived-metadata", GIT_FSYNC_PACK_INDEX},
    {"objects", GIT_FSYNC_LOOSE | GIT_FSYNC_PACK},
    {"committed", GIT_FSYNC_LOOSE | GIT_FSYNC_PACK},
    {"added", GIT_FSYNC_LOOSE | GIT_FSYNC_PACK},
    {"all", GIT_FSYNC_LOOSE | GIT_FSYNC_PACK | GIT_FSYNC_PACK_INDEX},
  };

  /** What `value` of core.fsync has synced, of GIT_FSYNC_*: a word stands for each it is the start of, one of none is
   *  passed over, a `-` alone ends the list, and `none` counts as the last one alone. */
  inline uint8_t git_fsync_parts_(std::string_view value) noexcept {
    uint8_t parts = GIT_FSYNC_PACK | GIT_FSYNC_PACK_INDEX;
    uint8_t added = 0;
    uint8_t dropped = 0;
    while (!value.empty()) {
      const size_t comma = value.find(',');
      std::string_view word = value.substr(0, comma);
      word.remove_prefix(std::min(word.find_first_not_of(" \t\n\r"), word.size()));
      if (word == "none" && comma == std::string_view::npos) {
        parts = 0;
      }
      const bool minus = word.starts_with('-');
      word.remove_prefix(minus ? 1 : 0);
      if (minus && word.empty()) {
        break;
      }
      for (const GitFsyncWord & each : GIT_FSYNC_WORDS) {
        if (!word.empty() && each.name.starts_with(word)) {
          (minus ? dropped : added) |= each.parts;
        }
      }
      value.remove_prefix(comma == std::string_view::npos ? value.size() : comma + 1);
    }
    return static_cast<uint8_t>((parts & ~dropped) | added);
  }

  /** What `value` of core.sharedRepository asks of the mode of a file in .git: bits to add, or negated, all it has; 0:
   *  nothing. None where git refuses it, or only git can tell. */
  inline std::optional<int> git_shared_perm_(const std::optional<std::string> & value) {
    static constexpr int GROUP = 0660;
    static constexpr int ALL = 0664;
    if (!value || *value == "group") {
      return GROUP;
    }
    if (*value == "umask") {
      return 0;
    }
    if (*value == "all" || *value == "world" || *value == "everybody") {
      return ALL;
    }
    // An octal number as strtol reads it: blanks and a sign before it
    std::string_view digits = *value;
    digits.remove_prefix(std::min(digits.find_first_not_of(" \t\n\v\f\r"), digits.size()));
    const bool minus = digits.starts_with('-');
    digits.remove_prefix(minus || digits.starts_with('+') ? 1 : 0);
    uint32_t mode = 0;
    const char * const end = digits.data() + digits.size();
    const auto read = std::from_chars(digits.data(), end, mode, 8);
    if (read.ec != std::errc() || read.ptr != end) {
      const std::optional<bool> truth = git_config_truth_(value);
      return truth ? std::optional(*truth ? GROUP : 0) : std::nullopt;
    }
    if (mode <= 2) {
      return mode == 0 ? std::optional(0) : minus ? std::nullopt : std::optional(mode == 1 ? GROUP : ALL);
    }
    return !minus && (mode & 0600U) == 0600U ? std::optional(-static_cast<int>(mode & 0666U)) : std::nullopt;
  }

  /** git_shared_perm_ of the last value in `entries`, a whole config, which alone counts. */
  inline std::optional<int> git_shared_perm_(const GitConfigEntries & entries) {
    std::optional<int> perm = 0;
    for (const auto & [key, value] : entries.list) {
      if (key == "core.sharedrepository") {
        perm = git_shared_perm_(value);
      }
    }
    return perm;
  }

  /** `mode` as `shared`, git_shared_perm_'s, has it. */
  inline constexpr uint32_t git_shared_mode_(uint32_t mode, int shared) noexcept {
    return shared < 0 ? static_cast<uint32_t>(-shared) : mode | static_cast<uint32_t>(shared);
  }

  /** None, told that git refuses the value of `key`. */
  inline std::optional<GitWriteForm> git_form_refused_(std::string_view key) {
    git_why_("config ", key);
    return std::nullopt;
  }

  /** The form `entries`, a whole config, asks for; none where git refuses a value of it. */
  inline std::optional<GitWriteForm> git_write_form_(const GitConfigEntries & entries) {
#ifdef __APPLE__
    GitSync method = GitSync::WRITEOUT;
#else
    GitSync method = GitSync::FULL;
#endif
    GitWriteForm form;
    uint8_t parts = GIT_FSYNC_PACK | GIT_FSYNC_PACK_INDEX;
    bool looseToo = false;
    int fetch = -1;
    int transfer = -1;
    for (const auto & [key, value] : entries.list) {
      const bool ofFetch = key == "fetch.unpacklimit";
      if (ofFetch || key == "transfer.unpacklimit") {
        const std::optional<int> limit = value ? git_config_int_(*value) : std::nullopt;
        if (!limit) {
          return git_form_refused_(key);
        }
        (ofFetch ? fetch : transfer) = *limit;
      } else if (key == "core.fsyncobjectfiles") {
        looseToo = git_config_truth_(value).value_or(false);  // no truth: refused as the config was opened
      } else if (key == "core.fsync" || key == "core.fsyncmethod") {
        if (!value) {
          return git_form_refused_(key);
        }
        if (key == "core.fsync") {
          parts = git_fsync_parts_(*value);
        } else if (*value == "fsync") {
          method = GitSync::FULL;
        } else if (*value == "writeout-only") {
          method = GitSync::WRITEOUT;
        } else if (*value == "batch") {
          method = GitSync::BATCH;
        }
      }
    }
    const std::optional<int> shared = git_shared_perm_(entries);
    if (!shared) {
      return git_form_refused_("core.sharedrepository");
    }
    form.shared = *shared;
    if (fetch >= 0 || transfer >= 0) {
      form.packFrom = static_cast<size_t>(fetch >= 0 ? fetch : transfer);
    }
    form.loose = looseToo || (parts & GIT_FSYNC_LOOSE) != 0 ? method : GitSync::NONE;
    const GitSync packs = method == GitSync::BATCH ? GitSync::FULL : method;
    form.pack = (parts & GIT_FSYNC_PACK) != 0 ? packs : GitSync::NONE;
    form.packIndex = (parts & GIT_FSYNC_PACK_INDEX) != 0 ? packs : GitSync::NONE;
    return form;
  }

}  // namespace fast_fs_hash

#endif
