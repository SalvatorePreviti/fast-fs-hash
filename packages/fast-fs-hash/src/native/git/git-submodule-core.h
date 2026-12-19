/**
 * git-submodule-core.h — what git knows of a submodule without starting a git in it: the environment it would have, the
 * commit checked out there, and how much of its changes git status counts, by the config and .gitmodules.
 */

#ifndef _FAST_FS_HASH_GIT_SUBMODULE_CORE_H
#define _FAST_FS_HASH_GIT_SUBMODULE_CORE_H

#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-diff-core.h"

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The environment git gives what it runs in the submodule checked out under `env`'s work tree: the repository of
   *  the `.git` there, nothing of the superproject's own. */
  inline GitEnv git_submodule_env_(GitEnv env) {
    env.gitDir = ".git";
    env.commonDir.reset();
    env.workTree.reset();
    env.indexFile.reset();
    env.objects.reset();
    env.alternates.clear();
    env.replaceBase = GitEnv().replaceBase;
    env.graftFile.reset();
    env.shallowFile.reset();
    env.submodule = true;
    return env;
  }

  /** The commit the repository in the folder `path` has checked out into `head`, in hex, as git compares it with a
   *  submodule's (read-cache.c ce_compare_gitlink), by the refs that repository names for itself; empty where there is
   * no repository, or one with no commit yet. False where git fails on it or only git can tell. */
  inline bool git_nested_head_(const GitEnv & env, const std::string & path, std::string & head) {
    head.clear();
    if (!git_nested_(path)) {
      return true;
    }
    GitEnv own = git_submodule_env_(env);
    own.refStorage.reset();
    GitRepository repository(path, std::move(own), true);
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    return settings != nullptr && settings->opens() && git_head_(*settings, head);
  }

  /** What git passes over of a submodule's changes (--ignore-submodules), each value also what those before it do. */
  enum class GitSubmoduleIgnore : uint8_t {
    NONE,
    UNTRACKED,  // files untracked in it
    DIRTY,  // all but another commit checked out
    ALL,
  };

  /** The value as git's config spells it; none where git takes it for no such value. */
  inline std::optional<GitSubmoduleIgnore> git_submodule_ignore_(std::string_view value) {
    return value == "none"   ? std::optional(GitSubmoduleIgnore::NONE)
      : value == "untracked" ? std::optional(GitSubmoduleIgnore::UNTRACKED)
      : value == "dirty"     ? std::optional(GitSubmoduleIgnore::DIRTY)
      : value == "all"       ? std::optional(GitSubmoduleIgnore::ALL)
                             : std::nullopt;
  }

  /** What .gitmodules says of the submodules, as git status takes it (submodule-config.c parse_config). */
  class GitModules {
   public:
    /** Takes the file's entries, a later one over an earlier; `blob`: it is the index's or a commit's, of which git
     *  takes those before a line it refuses. False where git fails on it. */
    bool read(const std::string & text, bool blob) {
      git_config_lines_(text, *this, [this] {
        this->refused_ = true;
        return true;
      });
      return !this->failed_ && (blob || !this->refused_);
    }

    /** What is passed over of the submodule at `path`, as `config` (git's, whole) or this says, into `ignore`, which
     *  else stays; false where git fails on the value. */
    bool ignored(
      const std::string & path, const std::vector<GitConfigEntry> & config, GitSubmoduleIgnore & ignore
    ) const {
      const auto name = this->names_.find(path);
      if (name == this->names_.end()) {
        return true;
      }
      const std::string key = std::string(SECTION) + name->second + ".ignore";
      for (auto entry = config.rbegin(); entry != config.rend(); ++entry) {
        if (entry->first == key) {
          const std::optional<GitSubmoduleIgnore> value =
            entry->second ? git_submodule_ignore_(*entry->second) : std::nullopt;
          ignore = value.value_or(ignore);
          return value.has_value();
        }
      }
      ignore = this->modules_.at(name->second).ignore.value_or(ignore);
      return true;
    }

    // git_config_lines_'s.
    void section(const std::string & name, bool sub, const std::string & subsection) {
      this->section_ = sub ? name + "." + subsection : name;
    }

    bool take(const std::string & key, std::string value, bool bare) {
      // To git a name or a value ends at a NUL: a subsection that holds one is of no key it knows
      if (!this->section_.starts_with(SECTION) || this->section_.find('\0') != std::string::npos) {
        return true;
      }
      const std::string name = this->section_.substr(SECTION.size());
      if (suspicious_(name)) {
        return true;
      }
      value.resize(std::min(value.find('\0'), value.size()));
      Module & module = this->modules_[name];
      if (key == "shallow") {
        this->failed_ = !bare && !git_config_truth_(value);
      } else if (key == "fetchrecursesubmodules") {
        this->failed_ = !bare && value != "on-demand" && !git_config_truth_(value);
      } else if (bare) {
        this->refused_ = key == "path" || key == "ignore" || key == "url" || key == "update" || key == "branch";
      } else if (key == "update") {
        this->failed_ = value != "checkout" && value != "rebase" && value != "merge" && value != "none";
      } else if (key == "ignore") {
        const std::optional<GitSubmoduleIgnore> ignore = git_submodule_ignore_(value);
        module.ignore = ignore ? ignore : module.ignore;  // git warns of another
      } else if (key == "path" && !value.starts_with('-')) {  // nor takes what a command reads as an option
        if (module.path) {
          this->names_.erase(*module.path);  // another submodule's too, put there since
        }
        this->names_[value] = name;
        module.path = std::move(value);
      }
      return !this->failed_ && !this->refused_;
    }

   private:
    struct Module {
      std::optional<std::string> path;
      std::optional<GitSubmoduleIgnore> ignore;
    };

    static constexpr std::string_view SECTION = "submodule.";

    /** Whether git passes over the submodule `name`: empty, or with a `..` between separators, Windows' too. */
    static bool suspicious_(std::string_view name) {
      if (name.empty()) {
        return true;
      }
      for (;;) {
        const size_t end = std::min(name.find_first_of("/\\"), name.size());
        if (name.substr(0, end) == "..") {
          return true;
        }
        if (end == name.size()) {
          return false;
        }
        name.remove_prefix(end + 1);
      }
    }

    std::unordered_map<std::string, Module> modules_;  // by name
    std::unordered_map<std::string, std::string> names_;  // by path
    std::string section_;
    bool refused_ = false;  // a line: bad to git wherever it is read
    bool failed_ = false;  // a value git gives up at
  };

}  // namespace fast_fs_hash

#endif
