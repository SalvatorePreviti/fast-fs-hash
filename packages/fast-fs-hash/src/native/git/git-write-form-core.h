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
    uint32_t shared = 0;  // core.sharedRepository's bits of a file; 0: the umask's alone
    bool sharedAlone = false;  // those in place of the umask's, not beside them
  };

  inline constexpr uint8_t GIT_FSYNC_LOOSE = 1;
  inline constexpr uint8_t GIT_FSYNC_PACK = 2;

  /** Which objects `value` of core.fsync has synced, of GIT_FSYNC_*: a word git does not know is passed over, and
   *  `none` counts as the last one alone. */
  inline uint8_t git_fsync_parts_(std::string_view value) noexcept {
    uint8_t parts = GIT_FSYNC_PACK;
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
      uint8_t & to = minus ? dropped : added;
      if (word == "loose-object") {
        to |= GIT_FSYNC_LOOSE;
      } else if (word == "pack") {
        to |= GIT_FSYNC_PACK;
      } else if (word == "objects" || word == "committed" || word == "added" || word == "all") {
        to |= GIT_FSYNC_LOOSE | GIT_FSYNC_PACK;
      }
      value.remove_prefix(comma == std::string_view::npos ? value.size() : comma + 1);
    }
    return static_cast<uint8_t>((parts & ~dropped) | added);
  }

  /** Reads `value` of core.sharedRepository into `form`; false where git refuses it, or only git can tell. */
  inline bool git_shared_form_(const std::optional<std::string> & value, GitWriteForm & form) {
    static constexpr uint32_t GROUP = 0660;
    static constexpr uint32_t ALL = 0664;
    form.shared = 0;
    form.sharedAlone = false;
    if (!value || *value == "group") {
      form.shared = GROUP;
      return true;
    }
    if (*value == "all" || *value == "world" || *value == "everybody") {
      form.shared = ALL;
      return true;
    }
    // An octal number as strtol reads it: blanks and a sign before it
    std::string_view digits = *value;
    digits.remove_prefix(std::min(digits.find_first_not_of(" \t\n\v\f\r"), digits.size()));
    const bool minus = digits.starts_with('-');
    digits.remove_prefix(minus || digits.starts_with('+') ? 1 : 0);
    uint32_t mode = 0;
    const char * const end = digits.data() + digits.size();
    const auto read = std::from_chars(digits.data(), end, mode, 8);
    if (read.ec == std::errc() && read.ptr == end) {
      if (minus && mode != 0) {
        return false;  // only git can tell
      }
      if (mode <= 2) {
        form.shared = mode == 0 ? 0 : mode == 1 ? GROUP : ALL;
        return true;
      }
      form.shared = mode & 0666U;
      form.sharedAlone = true;
      return (mode & 0600U) == 0600U;
    }
    const std::optional<bool> truth = *value == "umask" ? false : git_config_truth_(value);
    form.shared = truth.value_or(false) ? GROUP : 0;
    return truth.has_value();
  }

  /** None, told that git refuses the value of `key`. */
  inline std::optional<GitWriteForm> git_form_refused_(std::string_view key) {
    git_why_("config ", key);
    return std::nullopt;
  }

  /** The form `entries`, a whole config, asks for; none where git refuses a value of it. */
  inline std::optional<GitWriteForm> git_write_form_(const std::vector<GitConfigEntry> & entries) {
#ifdef __APPLE__
    GitSync method = GitSync::WRITEOUT;
#else
    GitSync method = GitSync::FULL;
#endif
    GitWriteForm form;
    uint8_t parts = GIT_FSYNC_PACK;
    bool looseToo = false;
    int fetch = -1;
    int transfer = -1;
    for (const auto & [key, value] : entries) {
      const bool ofFetch = key == "fetch.unpacklimit";
      if (ofFetch || key == "transfer.unpacklimit") {
        const std::optional<int> limit = value ? git_config_int_(*value) : std::nullopt;
        if (!limit) {
          return git_form_refused_(key);
        }
        (ofFetch ? fetch : transfer) = *limit;
      } else if (key == "core.sharedrepository") {
        if (!git_shared_form_(value, form)) {
          return git_form_refused_(key);
        }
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
    if (fetch >= 0 || transfer >= 0) {
      form.packFrom = static_cast<size_t>(fetch >= 0 ? fetch : transfer);
    }
    form.loose = looseToo || (parts & GIT_FSYNC_LOOSE) != 0 ? method : GitSync::NONE;
    if ((parts & GIT_FSYNC_PACK) != 0) {
      form.pack = method == GitSync::BATCH ? GitSync::FULL : method;
    }
    return form;
  }

}  // namespace fast_fs_hash

#endif
