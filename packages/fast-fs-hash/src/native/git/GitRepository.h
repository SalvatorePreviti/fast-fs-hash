/**
 * GitRepository.h — the repository git, started in a folder, opens: where it is, its format and its config. Each is
 * read at the first call that needs it and again once a file it came from moved.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_H
#define _FAST_FS_HASH_GIT_REPOSITORY_H

#include "core/NonCopyable.h"
#include "git/GitIgnoreRules.h"
#include "git/git-asked-paths.h"
#include "git/git-config-files.h"
#include "git/git-owner.h"
#include "git/git-files.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>

namespace fast_fs_hash {

  /** What git takes for a git directory. */
  struct GitDirs {
    std::string gitDir;  // the work tree's own: its HEAD, its index
    std::string commonDir;  // the shared one; gitDir but in a linked work tree
    std::string objects;  // the object store
    std::string head;  // what gitDir's HEAD holds; empty: each call reads it itself, as of a symlink

    bool linked() const noexcept { return this->gitDir != this->commonDir; }

    bool operator==(const GitDirs & other) const = default;
  };

  /** Where git finds a repository. */
  struct GitPlace : GitDirs {
    std::string root;  // the folder asked, its links followed
    std::string top;  // the work tree's, its links followed, before the config has its say; empty: none
    bool treeless = false;  // found from inside its own git directory, not by a work tree's .git
    bool named = false;  // GIT_WORK_TREE names the top: the config has no say
    GitReads reads;

    /** Whether the config read for `other` is this place's. */
    bool same(const GitPlace & other) const {
      return static_cast<const GitDirs &>(*this) == other && this->root == other.root && this->top == other.top &&
        this->treeless == other.treeless && this->named == other.named;
    }
  };

  /** A repository as one read of its config gives it. */
  struct GitSettings {
    std::shared_ptr<const GitPlace> place;
    GitConfig config;
    GitConfigEntries entries;
    std::string top;  // where git puts the work tree, its links followed; empty: none
    std::string composed;  // place->top as git compares it to a path asked; this and the next of every entry's read
    std::string spelled;  // place->top as the folder asked spells it, or itself
    bool misplaced = false;  // core.worktree leads to no folder: git fails
    std::shared_ptr<GitIgnoreRules> rules;  // of every entry's read with a work tree
    GitReads reads;

    /** Whether git opens the repository, and `command` (GIT_STATUS and the like) takes its config, as far as this read
     *  tells. */
    bool opens(uint16_t command = 0) const noexcept {
      return !this->entries.failed && !this->misplaced && this->entries.opens(this->config.version) &&
        !this->entries.refusals.any(command);
    }

    /** Whether the work tree is the folder the repository was found by: one put elsewhere is not looked into. `/` never
     *  is one, as for git_work_tree_tops. */
    bool hasTree() const noexcept { return this->top.size() > 1 && this->top == this->place->top; }

    /** For the paths of one call, to be spelled as `spelled`; with hasTree(). */
    GitAskedPaths askedPaths() const {
      return {this->composed, this->spelled, this->config.ignoreCase == 1, this->config.precomposeUnicode};
    }

    size_t oidSize() const noexcept { return this->config.sha256 ? 32 : 20; }
  };

  /** One for any number of calls, at once too: each works on the settings it was given, which never change. */
  class GitRepository : NonCopyable {
   public:
    const std::string asked;  // absolute, `/`-separated
    const GitEnv env;
    const std::string xdgGit;  // git_xdg_dir_
    const bool revalidate;  // false: what is kept is taken as read

    GitRepository(std::string folder, GitEnv environment, bool checks) :
      asked(std::move(folder)), env(std::move(environment)), xdgGit(git_xdg_dir_(this->env)), revalidate(checks) {}

    /** The settings as they are now, read for `files`; null where git finds no repository. A read that failed
     *  (GitConfigEntries::failed) is given too, and never kept. */
    std::shared_ptr<const GitSettings> open(GitConfigFiles files) {
      const std::shared_ptr<const GitPlace> place = this->current_(
        this->place_,
        [](const GitPlace &) {
          return true;
        },
        [this] {
          return this->find_();
        }
      );
      if (place == nullptr) {
        return nullptr;
      }
      return this->current_(
        this->settings_[static_cast<size_t>(files)],
        [&place](const GitSettings & held) {
          return held.place == place || held.place->same(*place);
        },
        [&] {
          return this->read_(place, files);
        }
      );
    }

    /** open() for an answer git gives by the whole config or not at all: null too where git fails on it or only git can
     *  tell. */
    std::shared_ptr<const GitSettings> openWhole(GitConfigFiles files, uint16_t command = 0) {
      if (!this->filesKnown_()) {
        return nullptr;
      }
      std::shared_ptr<const GitSettings> settings = this->open(files);
      return settings != nullptr && settings->opens(command) ? settings : nullptr;
    }

    /** Whether git opens the repository and `command` takes its config, by `settings`, open()'s: where they leave a
     *  value unsure, by the whole config. */
    bool takes(const GitSettings & settings, uint16_t command) {
      return settings.opens(command) &&
        (!settings.entries.refusals.unsure(command) || this->openWhole(GitConfigFiles::ALL, command) != nullptr);
    }

    /** git's system files: those of the git on PATH at the first call. */
    const GitSystemFiles & system() {
      std::call_once(this->systemOnce_, [this] {
        this->system_ = git_system_files_(this->env);
      });
      return this->system_;
    }

    /** Whether the system config git reads is known: named by the environment, turned off, or told by git on PATH. */
    bool systemKnown() { return this->env.hasConfigSystemFile || this->env.noSystem || !this->systemUnknown(); }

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

    /** The stamp of the packed-refs last found to replace no object: one to open for each question costs more than the
     *  rest of most. */
    GitFileStamp unreplacing() {
      const std::scoped_lock lock(this->unreplacingMutex_);
      return this->unreplacing_;
    }
    void unreplacing(const GitFileStamp & stamp) {
      const std::scoped_lock lock(this->unreplacingMutex_);
      this->unreplacing_ = stamp;
    }

   private:
    /** Whether the user's config files are, not named from the folder git runs in. */
    bool filesKnown_() const {
      const auto known = [](const std::string & path) {
        return path.empty() || git_absolute_(path);
      };
      return known(this->env.home) && known(this->env.xdgConfigHome) && known(this->env.configGlobal) &&
        known(this->env.configSystemFile);
    }

    /** Something read, kept for the calls after. */
    template <typename Part>
    struct Slot {
      std::shared_ptr<const Part> part;
      bool read = false;
    };

    /** What `slot` holds while that is this call's, as `fits` says, and the disk answers as when it was read; else what
     *  `read` gives, kept there unless it failed. The disk is asked outside the lock and read under it: calls at once
     *  read it once. Not to be revalidated, the first read is kept, a failed one too. */
    template <typename Part, typename Fits, typename Read>
    std::shared_ptr<const Part> current_(Slot<Part> & slot, const Fits & fits, const Read & read) {
      Slot<Part> seen;
      {
        const std::scoped_lock lock(this->mutex_);
        seen = slot;
      }
      if (this->revalidate ? seen.part != nullptr && fits(*seen.part) && seen.part->reads.hold() : seen.read) {
        return seen.part;
      }
      const std::scoped_lock lock(this->mutex_);
      if (this->revalidate ? slot.part != nullptr && slot.part != seen.part && fits(*slot.part) : slot.read) {
        return slot.part;  // read since this call began
      }
      std::shared_ptr<const Part> part = read();
      slot.part = !this->revalidate || kept_(part) ? part : nullptr;
      slot.read = true;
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
      static const GitSystemFiles none;
      std::string named;
      std::string spelled;
      if (this->env.gitDir) {
        this->nameGitDir_(place, *this->env.gitDir, settings->reads, named, spelled);
      } else if (place.treeless && place.root == place.gitDir) {
        this->nameGitDir_(place, ".", settings->reads, named, spelled);  // as git names the one it starts in
      } else if (place.root == place.top && this->asked != place.top && place.gitDir == place.top + "/.git") {
        spelled = this->asked + "/.git";
      }
      const std::function<std::string(GitReads &)> workTree = [&](GitReads & reads) {
        return this->formatTop_(place, reads);
      };
      git_read_configs_(
        this->env,
        files == GitConfigFiles::ALL ? this->system() : none,
        this->xdgGit,
        config,
        settings->reads,
        place.gitDir,
        place.commonDir,
        &settings->entries,
        spelled,
        named,
        &workTree
      );
      if (place.named || (!config.bare && !config.worktree)) {
        settings->top = place.top;
      } else if (!config.bare) {
        settings->top = worktreeOf_(place, *config.worktree, settings->reads);
        settings->misplaced = settings->top.empty();
      }
      if (files == GitConfigFiles::ALL) {
        settings->composed = place.top;
        GitNameComposer(config.precomposeUnicode).compose(settings->composed);
        settings->spelled = this->spell_(*settings);
        settings->rules =
          std::make_shared<GitIgnoreRules>(this->xdgGit, settings->spelled, place.commonDir, config, this->revalidate);
      }
      return settings;
    }

    /** The folder core.worktree (`named`) puts the work tree in, its links followed; empty: none there. */
    static std::string worktreeOf_(const GitPlace & place, const std::string & named, GitReads & reads) {
      return named.empty() ? std::string() : reads.folder(git_absolute_(named) ? named : place.gitDir + "/" + named);
    }

    /** The work tree git takes before it reads the whole config: GIT_WORK_TREE's, there or not, else by the
     *  repository's format, its links followed; empty: none. */
    std::string formatTop_(const GitPlace & place, GitReads & reads) const {
      if (place.named) {
        return place.top.empty() ? reads.followed(inRoot_(place, *this->env.workTree)) : place.top;
      }
      static const GitSystemFiles none;
      GitConfig format;
      GitConfigEntries entries;
      entries.of = GitConfigFiles::FORMAT;
      git_read_configs_(this->env, none, this->xdgGit, format, reads, place.gitDir, place.commonDir, &entries);
      return format.bare ? std::string() : format.worktree ? worktreeOf_(place, *format.worktree, reads) : place.top;
    }

    /** GitConfigScope's `named` and `spelled` of the git directory `gitDir` (GIT_DIR, or the `.` git starts in) leads
     *  to, as setup_explicit_git_dir: `gitDir` as it is, but the realpath where it is a .git file or the work tree
     *  (GIT_WORK_TREE, else core.worktree) lies above the folder git runs in. */
    void nameGitDir_(
      const GitPlace & place, const std::string & gitDir, GitReads & reads, std::string & named, std::string & spelled
    ) const {
      named = reads.real(place.gitDir);
      spelled = named;
      std::string asNamed = inRoot_(place, gitDir);
      if (this->env.gitDir && place.gitDir != asNamed) {
        return;  // a .git file, whose target git names by its realpath
      }
      std::string asSpelled = from_(this->asked, gitDir);
      if (asNamed == named && asSpelled == named) {
        return;
      }
      const std::string top = this->formatTop_(place, reads);
      if (top.empty() || top == place.root || !watch_root_covers(top, place.root)) {
        named = std::move(asNamed);  // else git runs below the work tree, and takes the realpath
        spelled = std::move(asSpelled);
      }
    }

    /** `path` of the environment, from `folder` when relative. */
    static std::string from_(const std::string & folder, const std::string & path) {
      return git_absolute_(path) ? path : folder + (folder.ends_with('/') ? "" : "/") + path;
    }

    /** `path` of the environment, from the folder git runs in when relative. */
    static std::string inRoot_(const GitPlace & place, const std::string & path) { return from_(place.root, path); }

    std::shared_ptr<const GitPlace> find_() {
      for (const std::optional<std::string> * path :
           {&this->env.gitDir, &this->env.commonDir, &this->env.workTree, &this->env.objects}) {
        if (*path && (*path)->empty()) {
          return nullptr;  // set to nothing: git fails
        }
      }
      auto found = std::make_shared<GitPlace>();
      GitPlace & place = *found;
      GitFileStamp root;
      place.root = place.reads.folder(this->asked, &root);
      if (place.root.empty()) {
        return nullptr;
      }
      if (this->env.gitDir) {
        const std::string path = inRoot_(place, *this->env.gitDir);
        const GitFileStamp entry = place.reads.entry(path);
        std::optional<GitDirs> dirs = entry.present ? this->at_(named_(path, entry, place), place) : std::nullopt;
        if (!dirs) {
          return nullptr;
        }
        static_cast<GitDirs &>(place) = std::move(*dirs);
        place.top = place.root;
      } else if (!this->discover_(place, root)) {
        return nullptr;
      }
      if (this->env.commonDir && !this->sameCommon_(place)) {
        return nullptr;
      }
      if (this->env.workTree) {
        const std::string path = inRoot_(place, *this->env.workTree);
        place.top = place.reads.folder(path);
        place.named = true;
        if (place.top.empty() && place.reads.followed(path).empty()) {
          return nullptr;
        }
      }
      if (!this->revalidate) {
        place.head.clear();  // a ref: read at each call
      }
      return found;
    }

    /** Whether GIT_COMMON_DIR names the common directory `place` has without it. Of another git takes the config and
     * the objects but not the refs, and a relative one it reads from two folders. */
    bool sameCommon_(GitPlace & place) const {
      const std::string & named = *this->env.commonDir;
      const std::string & from = place.treeless ? place.gitDir : place.top;
      return (git_absolute_(named) || place.root == from) &&
        place.reads.real(inRoot_(place, named)) == place.reads.real(place.commonDir);
    }

    /** `path`, whose entry is `entry`, or the folder it names when a file. */
    static std::string named_(const std::string & path, const GitFileStamp & entry, GitPlace & place) {
      return entry.folder() ? path : git_named_dir_(path, place.reads);
    }

    /** `gitDir` with its parts where git takes it for a git directory. What makes it one is asked of `place.reads`, of
     *  one turned down too: it may become one. */
    std::optional<GitDirs> at_(std::string gitDir, GitPlace & place) const {
      GitReads & reads = place.reads;
      GitDirs dirs;
      dirs.gitDir = std::move(gitDir);
      if (!git_is_head_(dirs.gitDir + "/HEAD", reads, dirs.head)) {
        return std::nullopt;
      }
      dirs.commonDir = git_common_dir_(dirs.gitDir, reads);
      dirs.objects = this->env.objects ? inRoot_(place, *this->env.objects) : dirs.commonDir + "/objects";
      return git_has_stores_(dirs.objects, dirs.commonDir + "/refs", reads) ? std::optional(std::move(dirs))
                                                                            : std::nullopt;
    }

    /** The innermost repository at or above the root, as git looks for one (git(1), GIT_CEILING_DIRECTORIES). The
     *  volumes it compares are not asked of `place.reads`: a stat a folder at each call, for a mount made in between.
     */
    bool discover_(GitPlace & place, const GitFileStamp & rootStamp) {
      if (!this->env.acrossFilesystem) {
        return false;
      }
      const std::string & root = place.root;
      const size_t ceiling = this->env.ceilings.empty() ? 0 : git_ceiling_(root, this->env.ceilings);
#ifndef _WIN32
      const auto volume = [](const std::string & folder) {
        return git_stamp_(folder, false, true).mtime;  // a folder's
      };
      uint64_t from = 0;
#endif
      for (size_t length = root.size();;) {
        const std::string folder = root.substr(0, length);
        const std::string dotGit = folder + "/.git";
        const GitFileStamp entry = place.reads.entry(dotGit);
        std::optional<GitDirs> dirs = entry.present ? this->at_(named_(dotGit, entry, place), place) : std::nullopt;
        const bool treeless = !dirs;
        if (treeless) {
          if (entry.present && !entry.folder()) {
            return false;
          }
          dirs = this->at_(folder.empty() ? "/" : folder, place);
        }
        if (dirs) {
          static_cast<GitDirs &>(place) = std::move(*dirs);
          place.treeless = treeless;
          place.top = treeless ? std::string() : folder.empty() ? "/" : folder;
          const GitFileStamp known = length == root.size() ? rootStamp : GitFileStamp();
          return this->safe_(place, folder.empty() ? "/" : folder, known, dotGit, entry);
        }
        const size_t slash = length == 0 ? std::string::npos : root.rfind('/', length - 1);
        if (slash == std::string::npos || (ceiling != 0 && slash <= ceiling)) {
          return false;
        }
#ifndef _WIN32
        if (!*this->env.acrossFilesystem) {
          from = length == root.size() ? volume(root) : from;
          if (volume(slash == 0 ? "/" : root.substr(0, slash)) != from) {
            return false;
          }
        }
#endif
        length = slash;
      }
    }

    /** Whether git goes into the repository found at `folder`, itself the git directory or with `dotGit`: it is the
     *  user's, or the config lets it (setup.c ensure_valid_ownership). `known`, `entry`: their stamps, the first where
     *  taken. A kept one sees a new owner of a folder `place.reads` asks of, so of the top only where it is the root.
     */
    bool safe_(
      GitPlace & place,
      const std::string & folder,
      const GitFileStamp & known,
      const std::string & dotGit,
      const GitFileStamp & entry
    ) {
      const std::optional<bool> other = git_config_truth_(this->env.otherOwner);
      if (!other) {
        return false;
      }
      const bool own = !*other && git_is_own_(folder, this->env, known) &&
        (place.treeless ||
         (git_is_own_(dotGit, this->env, entry) &&
          (entry.folder() || git_is_own_(git_realpath_(place.gitDir), this->env))));
      if (own && !place.treeless) [[likely]] {
        return true;
      }
      if (!this->filesKnown_()) {
        return false;
      }
      GitSafeConfig config(this->env, this->system(), this->xdgGit, place.reads);
      return (!place.treeless || config.takesBare(folder)) && (own || config.names(folder, place.root));
    }

    /** The top as the folder asked spells it, whose paths a caller gives, where git finds it on that one's way; else
     * its own name. */
    std::string spell_(GitSettings & settings) const {
      const std::string & top = settings.place->top;
      if (top.empty() || watch_root_covers(top, this->asked)) {
        return top;
      }
      std::string folder = this->asked;
      folder.resize(settings.askedPaths().topOn(folder));
      return !folder.empty() && settings.reads.folder(folder) == top ? folder : top;
    }

    std::once_flag systemOnce_;
    GitSystemFiles system_;
    std::once_flag unknownOnce_;
    bool systemUnknown_ = false;
    std::mutex mutex_;  // what the two below point at, and their reads
    Slot<GitPlace> place_;
    std::array<Slot<GitSettings>, 4> settings_;  // by GitConfigFiles
    std::mutex unreplacingMutex_;
    GitFileStamp unreplacing_;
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
    if (settings == nullptr || !repository.takes(*settings, GIT_FOR_EACH_REF)) {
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
