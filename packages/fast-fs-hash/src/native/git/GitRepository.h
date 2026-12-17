/**
 * GitRepository.h — the repository git, started in a folder, opens: where it is, its format and its config. Each is
 * read at the first call that needs it and again once a file it came from moved.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_H
#define _FAST_FS_HASH_GIT_REPOSITORY_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-files.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>

namespace fast_fs_hash {

  /** The files something was read from, each as it was read. */
  struct GitReadFiles {
    GitStampedFiles list;
    uint64_t begun = git_now_();  // before the first was read

    /** Whether a read now gives the same. Never for one as young as its read, which a write may follow within the file
     *  system's tick: its stamp would not tell. */
    bool hold() const {
      return std::ranges::all_of(this->list, [this](const std::pair<std::string, GitFileStamp> & read) {
        const GitFileStamp & stamp = read.second;
        return (!stamp.present || stamp.folder() || stamp.mtime + tick_(stamp) < this->begun) &&
          git_stamp_(read.first, false, true) == stamp;
      });
    }

   private:
    /** How far apart two writes of the file are told, at the coarsest. */
    static uint64_t tick_(const GitFileStamp & stamp) noexcept {
#ifdef _WIN32
      constexpr uint64_t second = 10000000;
#else
      constexpr uint64_t second = 1000000000;
#endif
      return stamp.mtime % second == 0 ? 2 * second : second / 50;  // whole seconds: FAT's and HFS+'s are no finer
    }
  };

  /** Where git finds a repository. */
  struct GitPlace {
    std::string root;  // the folder asked, its links followed
    std::string gitDir;  // the work tree's own: its HEAD, its index
    std::string commonDir;  // the shared one; gitDir but in a linked work tree
    std::string objects;  // the object store
    std::string head;  // what gitDir's HEAD holds; empty: it is a symlink
    std::string top;  // the work tree's, its links followed, before the config has its say; empty: none
    std::string spelled;  // that folder as the one asked is spelled; empty: no spelling leads there
    bool treeless = false;  // found from inside its own git directory, not by a work tree's .git
    bool named = false;  // GIT_WORK_TREE names the top: the config has no say
    GitReadFiles read;

    bool linked() const noexcept { return this->gitDir != this->commonDir; }

    bool hold() const { return git_has_stores_(this->objects, this->commonDir + "/refs") && this->read.hold(); }

    /** Whether the config read for `other` is this place's. */
    bool same(const GitPlace & other) const noexcept {
      return this->gitDir == other.gitDir && this->commonDir == other.commonDir && this->objects == other.objects &&
        this->head == other.head && this->top == other.top && this->spelled == other.spelled &&
        this->root == other.root && this->treeless == other.treeless && this->named == other.named;
    }
  };

  /** A repository as one read of its config gives it. */
  struct GitSettings {
    std::shared_ptr<const GitPlace> place;
    GitConfig config;
    GitConfigEntries entries;
    std::string top;  // where git puts the work tree, its links followed; empty: none
    bool misplaced = false;  // core.worktree leads to no folder
    GitReadFiles read;

    /** Whether git opens the repository, as far as this read tells. */
    bool opens() const noexcept { return !this->entries.failed && this->entries.opens(this->config.versioned); }

    /** Whether the work tree is the folder the repository was found by: one put elsewhere is not looked into. `/` never
     *  is one, as for git_work_tree_tops. */
    bool hasTree() const noexcept { return this->top.size() > 1 && this->top == this->place->top; }

    /** Whether `path`, spelled as the folder asked, lies below the work tree's top. */
    bool holds(const std::string & path) const noexcept {
      const std::string & spelled = this->place->spelled;
      const size_t len = spelled.size();
      return len != 0 && path.size() > len + 1 && path[len] == '/' && path.compare(0, len, spelled) == 0;
    }

    size_t oidSize() const noexcept { return this->config.sha256 ? 32 : 20; }
  };

  /** One for any number of calls, at once too: each works on the settings it was given, which never change. */
  class GitRepository : NonCopyable {
   public:
    const std::string asked;  // absolute, `/`-separated
    const GitEnv env;
    const std::string xdgGit;  // git_xdg_dir_

    GitRepository(std::string folder, GitEnv environment) :
      asked(std::move(folder)), env(std::move(environment)), xdgGit(git_xdg_dir_(this->env)) {}

    /** The settings as they are now, read for `files`; null where git finds no repository. A read that failed
     *  (GitConfigEntries::failed) is given too, and never kept. */
    std::shared_ptr<const GitSettings> open(GitConfigFiles files) {
      const std::shared_ptr<const GitPlace> place = this->current_(
        this->place_,
        [](const GitPlace & held) {
          return held.hold();
        },
        [this] {
          return this->find_();
        }
      );
      if (place == nullptr) {
        return nullptr;
      }
      const auto holds = [&place](const GitSettings & held) {
        return (held.place == place || held.place->same(*place)) && held.read.hold();
      };
      if (files == GitConfigFiles::VALUES) {
        // Every entry's read gives the values too
        std::shared_ptr<const GitSettings> all = this->held_(this->settings_[static_cast<size_t>(GitConfigFiles::ALL)]);
        if (all != nullptr && holds(*all)) {
          return all;
        }
      }
      return this->current_(this->settings_[static_cast<size_t>(files)], holds, [&] {
        return this->read_(place, files);
      });
    }

    /** open() for an answer git gives by the whole config or not at all: null too where git fails on it or only git can
     *  tell. */
    std::shared_ptr<const GitSettings> openWhole(GitConfigFiles files) {
      for (const std::string * path :
           {&this->env.home, &this->env.xdgConfigHome, &this->env.configGlobal, &this->env.configSystemFile}) {
        if (!path->empty() && !git_absolute_(*path)) {
          return nullptr;  // relative to the folder git runs in
        }
      }
      std::shared_ptr<const GitSettings> settings = this->open(files);
      return settings != nullptr && settings->opens() ? settings : nullptr;
    }

    /** git's system files: those of the git on PATH at the first call. */
    const GitSystemFiles & system() {
      std::call_once(this->systemOnce_, [this] {
        this->system_ = git_system_files_(this->env);
      });
      return this->system_;
    }

    /** Whether another file than system() names may be the system's config: git_system_unknown_. */
    bool systemUnknown() {
      std::call_once(this->unknownOnce_, [this] {
        this->systemUnknown_ = git_system_unknown_(this->system().git);
      });
      return this->systemUnknown_;
    }

    /** The index of the settings' repository: `named` by the caller, else by GIT_INDEX_FILE, from the top when
     * relative; empty where only git can tell. */
    std::string indexFile(const GitSettings & settings, const std::string & named = std::string()) const {
      if (named.empty() && !this->env.indexFile) {
        return settings.place->gitDir + "/index";
      }
      const std::string & file = named.empty() ? *this->env.indexFile : named;
      return file.empty() || git_absolute_(file) ? file : settings.top + "/" + file;
    }

   private:
    /** `slot` as it is now. */
    template <typename Part>
    std::shared_ptr<const Part> held_(const std::shared_ptr<const Part> & slot) {
      const std::scoped_lock lock(this->mutex_);
      return slot;
    }

    /** What `slot` holds while `holds` says so, else what `read` gives, kept there unless it failed. Files are looked
     *  at outside the lock and read under it: calls at once read them once. */
    template <typename Part, typename Holds, typename Read>
    std::shared_ptr<const Part> current_(std::shared_ptr<const Part> & slot, const Holds & holds, const Read & read) {
      const std::shared_ptr<const Part> seen = this->held_(slot);
      if (seen != nullptr && holds(*seen)) {
        return seen;
      }
      const std::scoped_lock lock(this->mutex_);
      if (slot != nullptr && slot != seen) {
        return slot;  // read since this call began
      }
      std::shared_ptr<const Part> part = read();
      slot = kept_(part) ? part : nullptr;
      return part;
    }

    static bool kept_(const std::shared_ptr<const GitPlace> & place) noexcept { return place != nullptr; }
    static bool kept_(const std::shared_ptr<const GitSettings> & settings) noexcept {
      return !settings->entries.failed;
    }

    std::shared_ptr<const GitSettings> read_(const std::shared_ptr<const GitPlace> & at, GitConfigFiles files) {
      auto settings = std::make_shared<GitSettings>();
      const GitPlace & place = *at;
      GitConfig & config = settings->config;
      settings->place = at;
      settings->entries.of = files;
      const bool values = files == GitConfigFiles::VALUES;
      static const GitSystemFiles none;
      const bool dotGit = place.root == place.top && place.spelled != place.top && place.gitDir == place.top + "/.git";
      git_read_configs_(
        this->env,
        values || files == GitConfigFiles::ALL ? this->system() : none,
        this->xdgGit,
        config,
        settings->read.list,
        place.gitDir,
        place.commonDir,
        values ? nullptr : &settings->entries,
        dotGit ? place.spelled + "/.git" : std::string()
      );
      if (place.named || (!config.bare && !config.worktree)) {
        settings->top = place.top;
      } else if (!config.bare) {
        const std::string & named = *config.worktree;
        const std::string folder = named.empty() || git_absolute_(named) ? named : place.gitDir + "/" + named;
        settings->read.list.emplace_back(folder, git_stamp_(folder, false, true));
        settings->top = named.empty() ? std::string() : git_real_folder_(folder);
        settings->misplaced = settings->top.empty();
      }
      return settings;
    }

    /** `path` of the environment, from the folder git runs in when relative. */
    static std::string inRoot_(const GitPlace & place, const std::string & path) {
      return git_absolute_(path) ? path : place.root + "/" + path;
    }

    std::shared_ptr<const GitPlace> find_() const {
      for (const std::optional<std::string> * path :
           {&this->env.gitDir, &this->env.commonDir, &this->env.workTree, &this->env.objects}) {
        if (*path && (*path)->empty()) {
          return nullptr;  // set to nothing: git fails
        }
      }
      auto found = std::make_shared<GitPlace>();
      GitPlace & place = *found;
      const GitFileStamp start = git_stamp_(this->asked, false, true);
      place.read.list.emplace_back(this->asked, start);
      place.root = start.folder() ? git_realpath_(this->asked) : std::string();
      if (place.root.empty()) {
        return nullptr;
      }
      if (this->env.gitDir) {
        const std::string path = inRoot_(place, *this->env.gitDir);
        const GitFileStamp stamp = git_stamp_(path, false, true);
        if (!stamp.present || !this->at_(path, stamp, place)) {
          return nullptr;
        }
        place.top = place.root;
      } else if (!this->discover_(place, start)) {
        return nullptr;
      }
      if (this->env.commonDir && !this->sameCommon_(place)) {
        return nullptr;
      }
      if (this->env.workTree) {
        const std::string path = inRoot_(place, *this->env.workTree);
        place.read.list.emplace_back(path, git_stamp_(path, false, true));
        place.top = git_real_folder_(path);
        place.named = true;
        const size_t slash = path.find_last_of('/', path.size() - 2);  // but a trailing one
        if (place.top.empty() && git_real_folder_(path.substr(0, slash + 1)).empty()) {
          return nullptr;  // git resolves one that is missing, but not below a missing folder
        }
      }
      place.spelled = this->spell_(place);
      return found;
    }

    /** Whether GIT_COMMON_DIR names the common directory `place` has without it. Of another git takes the config and
     * the objects but not the refs, and a relative one it reads from two folders. */
    bool sameCommon_(const GitPlace & place) const {
      const std::string & named = *this->env.commonDir;
      const std::string & from = place.treeless ? place.gitDir : place.top;
      return (git_absolute_(named) || place.root == from) &&
        git_realpath_(inRoot_(place, named)) == git_realpath_(place.commonDir);
    }

    /** Whether git takes `path`, a folder or by its `stamp` a file naming one, for a git directory: `place`'s then. */
    bool at_(const std::string & path, const GitFileStamp & stamp, GitPlace & place) const {
      GitStampedFiles & files = place.read.list;
      if (stamp.folder()) {
        files.emplace_back(path, stamp);
        place.gitDir = path;
      } else {
        place.gitDir = git_named_dir_(path, files);
      }
      place.commonDir = git_common_dir_(place.gitDir, files);
      place.objects = this->env.objects ? inRoot_(place, *this->env.objects) : place.commonDir + "/objects";
      const std::string head = place.gitDir + "/HEAD";
      return git_is_head_(head, &files.emplace_back(head, GitFileStamp()).second, &place.head) &&
        git_has_stores_(place.objects, place.commonDir + "/refs");
    }

    /** The innermost repository at or above the root, whose stamp `start` is, as git looks for one (git(1),
     *  GIT_CEILING_DIRECTORIES). */
    bool discover_(GitPlace & place, [[maybe_unused]] const GitFileStamp & start) const {
      const std::string & root = place.root;
      const size_t ceiling = this->env.ceilings.empty() ? 0 : git_ceiling_(root, this->env.ceilings);
      for (size_t length = root.size();;) {
        const std::string folder = root.substr(0, length);
        const std::string dotGit = folder + "/.git";
        const GitFileStamp stamp = git_stamp_(dotGit, false, true);
        if (stamp.present) {
          if (this->at_(dotGit, stamp, place)) {
            place.top = folder.empty() ? "/" : folder;
            return true;
          }
          if (!stamp.folder()) {
            return false;
          }
        } else {
          place.read.list.emplace_back(dotGit, stamp);
        }
        const std::string head = folder + "/HEAD";
        const GitFileStamp headStamp = git_stamp_(head, false);
        if (headStamp.present) {
          if (this->at_(folder, git_stamp_(folder, false, true), place)) {
            return place.treeless = true;
          }
        } else {
          place.read.list.emplace_back(head, headStamp);
        }
        const size_t slash = length == 0 ? std::string::npos : root.rfind('/', length - 1);
        if (slash == std::string::npos || (ceiling != 0 && slash <= ceiling)) {
          return false;
        }
        length = slash;
#ifndef _WIN32
        // a folder's mtime is its volume
        if (
          !this->env.acrossFilesystem &&
          git_stamp_(length == 0 ? "/" : root.substr(0, length), false, true).mtime != start.mtime
        ) {
          return false;
        }
#endif
      }
    }

    /** `place`'s top as the folder asked is spelled, whose paths a caller gives: that folder or the first above it that
     *  leads there. GIT_WORK_TREE's own spelling where none does. */
    std::string spell_(const GitPlace & place) const {
      if (this->asked == place.root && place.root.starts_with(place.top)) {
        return place.top;
      }
      for (std::string folder = this->asked; !place.top.empty() && !folder.empty();) {
        if (git_realpath_(folder) == place.top) {
          return folder;
        }
        const size_t slash = folder.rfind('/');
        folder.resize(slash == std::string::npos ? 0 : slash);
      }
      std::string spelled;
      if (place.named) {
        spelled = git_absolute_(*this->env.workTree) ? *this->env.workTree : place.top;
        while (spelled.size() > 1 && spelled.ends_with('/')) {
          spelled.pop_back();
        }
      }
      return spelled;
    }

    std::once_flag systemOnce_;
    GitSystemFiles system_;
    std::once_flag unknownOnce_;
    bool systemUnknown_ = false;
    std::mutex mutex_;  // what the two below point at, and their reads
    std::shared_ptr<const GitPlace> place_;
    std::array<std::shared_ptr<const GitSettings>, 5> settings_;  // by GitConfigFiles
  };

  /** A repository as git rev-parse tells it, each folder with its links followed. */
  struct GitInfo {
    std::string top;  // empty: no work tree
    std::string gitDir;
    std::string commonDir;
    bool bare = false;
    bool sha256 = false;
  };

  /** `repository`'s into `out`; false where git fails or only git can tell. */
  inline bool git_info_run(GitRepository & repository, GitInfo & out) {
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    if (settings == nullptr || !settings->opens() || settings->misplaced) {
      return false;
    }
    const GitPlace & place = *settings->place;
    out.top = settings->top;
    out.gitDir = git_realpath_(place.gitDir);
    out.commonDir = place.linked() ? git_realpath_(place.commonDir) : out.gitDir;
    out.bare = out.top.empty() && !place.named && settings->entries.bare.value_or(place.treeless);
    out.sha256 = settings->config.sha256;
    return true;
  }

}  // namespace fast_fs_hash

#endif
