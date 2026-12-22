/**
 * git-submodule-core.h — what git knows of a submodule without starting a git in it: the environment it would have, the
 * commit checked out there, and how much of its changes git status counts, by the config and .gitmodules.
 */

#ifndef _FAST_FS_HASH_GIT_SUBMODULE_CORE_H
#define _FAST_FS_HASH_GIT_SUBMODULE_CORE_H

#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-diff-core.h"
#include "git/git-repository-core.h"

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <sys/stat.h>
#endif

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
    const GitNested nested = git_nested_(path);
    if (nested != GitNested::YES) {
      return nested == GitNested::NO;  // FAILS: git dies on its common directory
    }
    GitEnv own = git_submodule_env_(env);
    own.refStorage.reset();
    GitRepository repository(path, std::move(own), true);
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    return settings != nullptr && settings->opens() && git_head_(*settings, repository.revalidate, head);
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

    void take(const std::string & key, std::string value, bool bare) {
      if (this->failed_ || this->refused_) {
        return;  // git reads no further
      }
      // To git a name or a value ends at a NUL: a subsection that holds one is of no key it knows
      if (!this->section_.starts_with(SECTION) || this->section_.find('\0') != std::string::npos) {
        return;
      }
      const std::string name = this->section_.substr(SECTION.size());
      if (suspicious_(name)) {
        return;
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

  /** The mode git check-attr gives `path` (its `/` at its end kept) for builtin_objectmode, as attr.c reads it by
   *  lstat (canon_mode): a FIFO, a socket or a device a gitlink, as git has it; 0 where git dies, as for none there. */
  inline uint32_t git_disk_mode_(const std::string & path) {
#ifndef _WIN32
    struct stat st{};
    if (::lstat(path.c_str(), &st) != 0) {
      return 0;
    }
    return S_ISREG(st.st_mode) ? ((st.st_mode & S_IXUSR) != 0 ? 0100755 : GIT_MODE_FILE)
      : S_ISLNK(st.st_mode)    ? GIT_MODE_LINK
      : S_ISDIR(st.st_mode)    ? GIT_MODE_FOLDER
                               : GIT_MODE_GITLINK;
#else
    std::wstring wide;
    if (!git_wide_(path, wide)) {
      return 0;
    }
    const DWORD attributes = ::GetFileAttributesW(wide.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
      return 0;
    }
    const uint8_t link = git_win_link_(wide, attributes);  // a junction is a folder
    return link == 2                                 ? 0
      : link == 1                                    ? GIT_MODE_LINK
      : (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ? GIT_MODE_FOLDER
                                                     : GIT_MODE_FILE;  // git for Windows sets no executable bit
#endif
  }

  /** builtin_objectmode of `paths` into `out` as attr.c has it: the mode on disk; a folder by the index's entry at its
   *  name (a sparse index expanded on the way), else a gitlink where a repository with a commit is, which alone decides
   *  one asked with its `/`; none where git dies (a path not there, the top). */
  inline void git_object_modes_run(
    GitRepository & repository, std::vector<std::string> paths, std::vector<std::optional<std::string>> & out
  ) {
    out.assign(paths.size(), std::nullopt);
    const std::shared_ptr<const GitSettings> settings = repository.openTree(GitConfigFiles::ALL, GIT_DECIDES_ATTRIBUTE);
    if (paths.empty() || settings == nullptr || !settings->hasTree()) {
      return;
    }
    if (GitAttributeTree source; !source.open(repository, *settings)) {
      return;  // git fails on the attributes' tree before it gives any attribute
    }
    const std::string & top = settings->spelled;
    GitAskedPaths asked = settings->askedPaths();
    std::vector<uint32_t> modes(paths.size(), 0);
    std::vector<bool> named(paths.size(), false);  // a folder asked by its name, which the index may have
    std::unordered_set<std::string> folders;  // their names from the top
    std::unordered_set<std::string> ways;  // the folders above them, each with its `/`
    for (size_t i = 0; i < paths.size(); ++i) {
      const bool folder = git_cut_slash_(paths[i]);
      if (!asked.take(paths[i]) || paths[i].size() == top.size()) {
        continue;  // the top: git cannot stat its empty name
      }
      modes[i] = git_disk_mode_(folder ? paths[i] + '/' : paths[i]);
      named[i] = modes[i] == GIT_MODE_FOLDER && !folder;
      if (named[i]) {
        const std::string & name = *folders.emplace(paths[i], watch_below_len(top)).first;
        for (size_t end = name.find('/'); end != std::string::npos; end = name.find('/', end + 1)) {
          ways.emplace(name, 0, end + 1);
        }
      }
    }
    // git reads the index whatever is asked, and fails where it cannot; it expands a sparse one
    GitIndexTable index;
    const auto keep = [&folders](std::string_view file, uint32_t mode) {
      return mode == GIT_MODE_FOLDER || (!folders.empty() && folders.contains(std::string(file)));
    };
    const std::string indexPath = repository.indexFile(*settings);
    if (
      indexPath.empty() ||
      !index.read(repository.index(*settings, indexPath), settings->place->gitDir, settings->oidSize(), keep)
    ) {
      return;
    }
    GitIndexObjects objects(repository, settings);
    // a tree that does not read leaves its folder one entry, which no name matches: git drops that folder
    objects.expand(
      index,
      [&ways](std::string_view folder) {
        return ways.contains(std::string(folder));
      },
      [&folders](std::string_view file, uint32_t) {
        return folders.contains(std::string(file));
      }
    );
    std::unordered_map<std::string_view, uint32_t> held;  // the stage-0 entry at each name
    for (const GitIndexTable::Entry & entry : index.entries()) {
      if (entry.stage == 0) {
        held.emplace(entry.text(), entry.mode);
      }
    }
    std::string head;
    for (size_t i = 0; i < paths.size(); ++i) {
      if (named[i]) {
        if (const auto at = held.find(std::string_view(paths[i]).substr(watch_below_len(top))); at != held.end()) {
          modes[i] = (at->second >> 12) == GIT_MODE_TYPE_GITLINK ? GIT_MODE_GITLINK : GIT_MODE_FOLDER;
        } else if (!git_nested_head_(repository.env, paths[i], head)) {
          continue;
        } else if (!head.empty()) {
          modes[i] = GIT_MODE_GITLINK;
        }
      } else if (modes[i] == GIT_MODE_FOLDER && !git_nested_head_(repository.env, paths[i], head)) {
        continue;  // asked with its `/`: git looks for a repository there alone
      } else if (modes[i] == GIT_MODE_FOLDER && !head.empty()) {
        modes[i] = GIT_MODE_GITLINK;
      }
      if (modes[i] != 0) {
        char text[8];
        std::snprintf(text, sizeof(text), "%06o", modes[i]);
        out[i] = text;
      }
    }
  }

}  // namespace fast_fs_hash

#endif
