/**
 * GitIgnoreCache.h — git's ignore rules of every folder asked about, each file read once until it changes.
 */

#ifndef _FAST_FS_HASH_GIT_IGNORE_CACHE_H
#define _FAST_FS_HASH_GIT_IGNORE_CACHE_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "core/includes.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-owner.h"
#include "io/path-spelling.h"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A file's gitignore lines parsed; null when it holds none. */
  inline std::shared_ptr<const IgnoreRules> git_parse_rules_(const std::string & text) {
    const auto rules = std::make_shared<IgnoreRules>();
    git_each_line_(text, [&](std::string_view line) {
      rules->add(std::string(line));
    });
    return rules->empty() ? nullptr : rules;
  }

  /** What git makes of a rules file it names (dir.c add_patterns), by git_read_'s answer: `got`, `text` and `stamp`. */
  struct GitRulesFile {
    std::shared_ptr<const IgnoreRules> rules;  // none of one git does not read
    bool failed = false;  // a regular file there this process failed to read (out of descriptors): only git can tell
    bool refused = false;  // git dies on it (add_patterns_from_file_1)
  };

  /** Whether git, opening the folder `path` as a rules file, reads it as empty (add_patterns: size 0, as a folder on
   *  btrfs) rather than failing on it. Git for Windows' open fails on every folder. */
  inline bool git_rules_folder_empty_([[maybe_unused]] const std::string & path) {
#ifdef _WIN32
    return false;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode) && st.st_size == 0;
#endif
  }

  /** GitRulesFile of `path`; `noFollow`: a .gitignore, which git leaves out where it dies on another rules file: a
   *  folder the open reached (a link to one followed), or one as large as GIT_RULES_SIZE. A FIFO or another device
   *  gives no rules: git's open waits for a writer there, and a read of ours never blocks. */
  inline GitRulesFile git_rules_file_(
    GitFileRead got, const std::string & text, const GitFileStamp & stamp, const std::string & path, bool noFollow
  ) {
    GitRulesFile file;
    const bool large = got == GitFileRead::LARGE || text.size() >= GIT_RULES_SIZE;
    file.failed = got == GitFileRead::OTHER && stamp.present;
    file.refused = !noFollow && (large || (got == GitFileRead::FOLDER && !git_rules_folder_empty_(path)));
    if (got == GitFileRead::READ && !large) {
      file.rules = git_parse_rules_(text);
    }
    return file;
  }

  /** Whether the folder `path` lies on another volume than its parent, by st_dev as git compares them (setup.c
   *  setup_git_directory_gently_1); false where either is not there, and on Windows, where git compares none. */
  inline bool git_crosses_volume_([[maybe_unused]] const std::string & path) {
#ifdef _WIN32
    return false;
#else
    struct stat st;
    struct stat parent;
    const size_t up = watch_parent_folder_len(path);
    return up != 0 && ::stat(path.c_str(), &st) == 0 && ::stat(path.substr(0, up).c_str(), &parent) == 0 &&
      st.st_dev != parent.st_dev;
#endif
  }

  /** Whether git, started in `root`, goes into the work tree `top` it found there or above (git_safe_repository_). */
  inline bool git_takes_found_top_(const GitEnv & env, const std::string & top, const std::string & root) {
    const std::string dotGit = watch_child_path(top, ".git");
    const GitFileStamp entry = git_entry_stamp_(dotGit);  // GitReads::entry's: a link's own owner
    GitReads reads;
    std::string gitDir;
    std::string commonDir;
    if (!entry.folder()) {
      git_top_dirs_(top, reads, gitDir, commonDir);  // the git directory a `.git` file names
    }
    return git_safe_repository_(env, top, GitFileStamp(), dotGit, entry, gitDir, false, root, [&] {
      return GitSafeConfig(env, git_system_files_(env), git_xdg_dir_(env), GitConfigStart{.folder = root}, reads);
    });
  }

  /** The work tree git started in each root finds (GitDiscoveryBound, then git_takes_found_top_ with that root): its
   *  top, "" for none. Held per current root (hold) until moved() finds it otherwise and forget() drops it, or a
   *  `.git` at or above it comes or goes (dropBelow); its owner's lock guards it. */
  class GitRootTrees {
   public:
    explicit GitRootTrees(GitEnv env = GitEnv()) : env_(std::move(env)) {}

    const GitEnv & env() const noexcept { return this->env_; }

    /** `root`'s, found on disk when first asked. */
    const std::string & topOf(const std::string & root) {
      const auto it = this->tops_.find(root);
      if (it != this->tops_.end()) [[likely]] {
        return it->second;
      }
      Walked walked;
      return this->tops_.emplace(root, this->find_(root, walked)).first->second;
    }

    /** Each of `roots`' answers, sorted, once each. */
    std::vector<std::string> tops(const std::vector<std::string> & roots) {
      std::set<std::string> tops;
      for (const std::string & root : roots) {
        const std::string & top = this->topOf(root);
        if (!top.empty()) {
          tops.insert(top);
        }
      }
      return {tops.begin(), tops.end()};
    }

    using Held = std::vector<std::pair<std::string, std::string>>;  // (root, top)

    /** `roots`' answers held, to find again (moved). */
    Held held(const std::vector<std::string> & roots) const {
      Held held;
      for (const std::string & root : roots) {
        const auto it = this->tops_.find(root);
        if (it != this->tops_.end()) {
          held.push_back(*it);
        }
      }
      return held;
    }

    /** The answers held for `roots`, the current ones, to find again (moved); the others are dropped. */
    Held hold(const std::vector<std::string> & roots) {
      std::erase_if(this->tops_, [&](const auto & kv) {
        return std::ranges::find(roots, kv.first) == roots.end();
      });
      return {this->tops_.begin(), this->tops_.end()};
    }

    /** Of `held`, those the disk now answers otherwise, found again whole (the ceilings' links, the volumes, the
     *  owners, the config naming safe directories), the folders above shared between roots. Reads no member but the
     *  environment: its owner calls it out of its lock. */
    Held moved(const Held & held) const {
      Held moved;
      Walked walked;
      for (const auto & answer : held) {
        if (this->find_(answer.first, walked) != answer.second) [[unlikely]] {
          moved.push_back(answer);
        }
      }
      return moved;
    }

    /** Drop `root`'s answer, found again when next asked, if it is still `top`; whether it was. */
    bool forget(const std::string & root, const std::string & top) {
      const auto it = this->tops_.find(root);
      if (it == this->tops_.end() || it->second != top) {
        return false;
      }
      this->tops_.erase(it);
      return true;
    }

    /** Drop the answers of the roots at or below `folder`, whose `.git` came or went. */
    void dropBelow(const std::string & folder) {
      std::erase_if(this->tops_, [&](const auto & kv) {
        return watch_root_covers(folder, kv.first);
      });
    }

   private:
    /** A folder walked: the innermost folder holding `.git` at or above it within the bound, "" for none. Two roots
     *  reaching one folder share the bound above it. */
    using Walked = std::unordered_map<std::string, std::string>;

    std::string find_(const std::string & root, Walked & walked) const {
      if (!this->env_.acrossFilesystem) {
        return {};  // git fails looking for a repository
      }
      GitDiscoveryBound bound(root, this->env_.ceilings, *this->env_.acrossFilesystem);
      std::string found;
      std::vector<std::string> chain;
      for (size_t length = root.size(); length != 0; length = bound.up(length)) {
        std::string folder = root.substr(0, length);
        const auto known = walked.find(folder);
        if (known != walked.end()) {
          found = known->second;
          break;
        }
        const bool top = git_exists_(watch_child_path(folder, ".git"));
        chain.push_back(std::move(folder));
        if (top) {
          found = chain.back();
          break;
        }
      }
      for (std::string & folder : chain) {
        walked.emplace(std::move(folder), found);
      }
      return !found.empty() && git_takes_found_top_(this->env_, found, root) ? found : std::string();
    }

    GitEnv env_;
    std::unordered_map<std::string, std::string> tops_;  // per root: its work tree's top, "" for none
  };

  /** The git ignore files read, each parsed when first needed and again once a change is seen (or at `clear`): per
   *  folder whether it is a top and its `.gitignore`; per top its info/exclude, core.excludesFile and core.ignoreCase.
   * One mutex guards every access (walk threads, the FSEvents queue and the loop thread share it). */
  class GitIgnoreCache : NonCopyable {
   public:
    /** A watcher's: kept while the folders move. */
    explicit GitIgnoreCache(GitEnv env) : GitIgnoreCache(env, git_xdg_dir_(env), true) {}

    /** `xdgGit`: git_xdg_dir_, absolute; `kept`: it outlives the call it is made for. */
    GitIgnoreCache(GitEnv env, std::string xdgGit, bool kept) :
      kept_(kept),
#ifdef _WIN32
      volumes_(false),
#else
      volumes_(kept && env.acrossFilesystem == false),
#endif
      rootTops_(env),
      env_(std::move(env)),
      xdgGit_(std::move(xdgGit)),
      defaultExcludes_(this->xdgGit_.empty() ? std::string() : this->xdgGit_ + "/ignore") {
    }

    /** The work trees git finds holding `roots`, sorted, one per work tree (GitRootTrees). */
    std::vector<std::string> workTreeTops(const std::vector<std::string> & roots) {
      GitRootTrees::Held held;
      {
        const std::scoped_lock lk(this->mu_);
        held = this->rootTops_.held(roots);
      }
      // Found again as read, as checkRuleFiles does at each root check: a reader (gitState) may come before the
      // backends' events tell a `.git` gone, and a watcher reading none needs the root check's.
      const GitRootTrees::Held moved = this->rootTops_.moved(held);
      const std::scoped_lock lk(this->mu_);
      if (this->applyMovedLocked_(moved)) [[unlikely]] {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return this->rootTops_.tops(roots);
    }

    /** This cache's contents among every cache's the process made, never reused: new at each `forget`, so a
     *  per-thread memo of its frames keys on it. */
    uint64_t id() const noexcept { return this->id_.load(std::memory_order_acquire); }

    /** Forget `folder`'s `.gitignore`, read again when next needed: it changed on disk. Frames already handed out
     *  keep the old rules. */
    void forget(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        it->second.gitignoreRead = false;
        it->second.gitignore = nullptr;
      }
      this->id_.store(nextId_(), std::memory_order_release);
    }

    /** `folder` was seen holding `.git` or not (an event's stat, a listing): whether that starts or ends a work tree
     *  there, as this cache knew it; `flipped`, whether the cache held the other state. */
    bool topSeen(const std::string & folder, bool hasGit, bool * flipped = nullptr) {
      const std::scoped_lock lk(this->mu_);
      if (flipped != nullptr) {
        *flipped = false;
      }
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        const int8_t was = it->second.isTop;
        const bool moved = this->setTop_(it->second, folder, hasGit);  // a flip it notes
        if (flipped != nullptr) {
          *flipped = was >= 0 && it->second.isTop != was;
        }
        return moved;
      }
      if (hasGit) {
        // Unknown: no frames were read through it, and any walk listing it saw no `.git`.
        this->setTop_(this->folders_[folder], folder, true);
        this->noteMoved_(folder);
      }
      return hasGit;
    }

    /** Whether git started in a folder below a root stops where the folder's parent lies on another volume
     *  (stopsAtLocked_): a kept cache whose git does not cross filesystems; never on Windows, as git there. */
    bool stopsAtVolumes() const noexcept { return this->volumes_; }

    /** A walk listed `folder`, below a root, on another volume than its parent: no work tree above it holds it. Known
     *  otherwise before (a lookup before a mount over it), the files below it moved work tree. */
    void noteCrossing(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[folder];
      const int8_t was = state.crosses;
      state.crosses = 1;
      state.volume.reset();  // the covered folder's, where a lookup read it before the mount: read again
      this->crossings_.insert(folder);
      if (was == 0) [[unlikely]] {
        this->id_.store(nextId_(), std::memory_order_release);
        this->noteMoved_(folder);
      }
    }

    /** Whether a work tree's top came or went, or a backend first saw one, since takeMovedTops: one load on every batch
     * a backend hands. */
    bool topsMoved() const noexcept { return this->topsMoved_.load(std::memory_order_acquire); }

    /** A folder whose `.git` came or went (setTop_), with the tops below it now: the files between moved work tree. */
    struct MovedTop {
      std::string below;  // the folder's path with a trailing `/`
      std::vector<std::string> deeper;  // the tops under it, each with a trailing `/`
    };

    /** A backend's baseline runs, `before` the tree roots it watched until then (empty at its start), or has returned
     *  (null): a top coming or going meanwhile moves only the files of those roots (noteMoved_), none newly watched. */
    void baselining(std::shared_ptr<const std::vector<std::string>> before) {
      const std::scoped_lock lk(this->mu_);
      this->baselineBefore_ = std::move(before);
    }

    /** The folders whose `.git` came or went since the last call, and those first seen holding one since the baseline
     *  (noteFound_), each walked before without it or new: an update folds into a new file's create. */
    std::vector<MovedTop> takeMovedTops() {
      std::vector<MovedTop> moved;
      const std::scoped_lock lk(this->mu_);
      this->topsMoved_.store(false, std::memory_order_relaxed);
      for (std::string & folder : this->foundTops_) {
        if (std::ranges::find(this->movedTops_, folder) == this->movedTops_.end()) {
          this->movedTops_.push_back(std::move(folder));
        }
      }
      this->foundTops_.clear();
      for (const std::string & folder : this->movedTops_) {
        MovedTop & top = moved.emplace_back();
        top.below = watch_below_prefix(folder);
        for (auto it = this->tops_.upper_bound(top.below); it != this->tops_.end() && it->starts_with(top.below);
             ++it) {
          top.deeper.push_back(watch_below_prefix(*it));
        }
      }
      this->movedTops_.clear();
      return moved;
    }

    /** Each known top at or below `start` checked on disk, before a walk from there: a `.git` removed shows in no
     *  listing that consults this cache. */
    void checkTopsFrom(const std::string & start) {
      std::vector<std::string> tops;
      const std::string below = watch_below_prefix(start);
      {
        const std::scoped_lock lk(this->mu_);
        if (this->tops_.contains(start)) {
          tops.push_back(start);
        }
        // In byte order `a/b-c` lies between `a/b` and `a/b/x`: the folders below follow `a/b/` itself (`/`: itself).
        for (auto it = this->tops_.lower_bound(below); it != this->tops_.end() && it->starts_with(below); ++it) {
          if (*it != start) [[likely]] {
            tops.push_back(*it);
          }
        }
      }
      for (const std::string & top : tops) {
        if (!git_exists_(watch_child_path(top, ".git"))) [[unlikely]] {
          this->topSeen(top, false);
        }
      }
    }

    /** A walk listed `folder`, seeing `.git` and `.gitignore` by name (no syscall more): `frames`, its parent's,
     *  become those judging its entries (a top's anew; none at a `root` whose repository git refuses, rootTops_).
     *  False when they stay as they were. */
    bool listed(
      const std::string & folder, bool hasGit, bool hasGitignore, std::vector<GitFrame> & frames, bool root = false
    ) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[folder];
      if (state.isTop < 0 && hasGit) [[unlikely]] {
        this->noteFound_(folder);  // a walk notes no folder listed before without `.git` too
      }
      this->setTop_(state, folder, hasGit);
      if (!state.gitignoreRead) {
        state.gitignoreStamp = GitFileStamp();  // as the listing showed it
        state.gitignore =
          hasGitignore ? readRules_(watch_child_path(folder, ".gitignore"), true, state.gitignoreStamp) : nullptr;
        // One whose folder is gone may be away with a folder above: read again when next needed.
        state.gitignoreRead = !hasGitignore || state.gitignoreStamp.present || git_exists_(folder);
      }
      const bool top = state.isTop == 1;
      if (top) {
        frames.clear();
        if (root && this->kept_ && this->rootTopLocked_(folder) != folder) {
          return true;  // git started there refuses its repository (rootTops_): no work tree holds the root
        }
        this->pushTop_(folder, state, frames);
      }
      if (state.gitignore && !frames.empty()) {
        frames.push_back(
          GitFrame{
            .rules = state.gitignore,
            .base = static_cast<uint32_t>(watch_below_len(folder)),
            .top = frames.back().top,
            .fold = frames.back().fold,
          }
        );
        return true;
      }
      return top;
    }

#ifndef _WIN32
    /** `folder`'s `.git` and `.gitignore` in its open descriptor `fd`: those no lookup read yet, and whether a known
     * top holds its `.git` still. While a folder above is renamed, its path would tell each missing: for good, or
     * against the listing at every walk. */
    void readFolderAt(const std::string & folder, int fd) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[folder];
      if (state.isTop != 0) {
        struct stat st;
        const bool hasGit = ::fstatat(fd, ".git", &st, 0) == 0;
        if (state.isTop < 0 || !hasGit) {
          this->setTop_(state, folder, hasGit, state.isTop < 0);
        }
      }
      if (!state.gitignoreRead) {
        state.gitignoreRead = true;
        state.gitignore = readRules_(".gitignore", true, state.gitignoreStamp, fd);
      }
    }
#endif

    /** Takes work tree `top`'s config as its caller read it, before any query under it, so that it is read once; false
     *  where only git resolves its core.excludesFile (no rule is then read from it), or git fails: that file or
     *  info/exclude is a folder or too large. `from`: where git reads a relative core.excludesFile from. */
    bool takeTop(
      const std::string & top, const std::string & commonDir, const GitConfig & config, const std::string & from
    ) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[top];
      this->setTop_(state, top, true, true);
      state.topRead = true;
      readExclude_(commonDir, state);
      GitReads reads;
      const bool told = this->takeConfig_(from, config, state.config, reads);
      reads.addFiles(state.topFiles);
      this->readExcludesFile_(state);
      const auto excludes = this->excludesFiles_.find(state.config.excludesPath);
      return told && !state.excludeRefused && (excludes == this->excludesFiles_.end() || !excludes->second.refused);
    }

    /** The frames judging the entries of `path[0, len)`, its own `.gitignore` included: its innermost work tree's
     *  only, where git started in the root `path[0, rootLen)` finds it, as a walk reaching the folder from there. */
    void folderFrames(const std::string & path, size_t len, size_t rootLen, std::vector<GitFrame> & out) {
      out.clear();
      const std::scoped_lock lk(this->mu_);
      this->chainLocked_(path.c_str(), len, rootLen, out);
    }

    /** IgnoreSet::prunedBelow with the git frames read as it descends from `path[0, fromLen)` (`out` gets them, each
     *  tagged with its own work tree): a folder's `.git` and `.gitignore` are read only once every folder above it is
     *  kept, so nothing under an ignored folder is read or cached. */
    bool prunedBelow(
      const IgnoreSet & ign,
      const char * path,
      size_t len,
      size_t fromLen,
      const uint32_t * bases,
      size_t n,
      bool isDir,
      std::vector<GitFrame> & out
    ) {
      out.clear();
      std::string folder;
      const std::scoped_lock lk(this->mu_);
      const size_t start = fromLen != 0 ? fromLen : 1;  // POSIX `/`'s names start at 1 (watch_below_len)
      this->chainLocked_(path, start, start, out);  // the frames judging the start's entries
      Folder * above = nullptr;  // the folder above the one descended into: null at the start, not read yet
      size_t aboveLen = start;
      for (size_t i = fromLen + 1; i <= len; ++i) {
        if (i != len && path[i] != '/') {
          continue;
        }
        if (ign.ruledAt(path, i, len, bases, n, out.data(), out.size(), isDir, folder)) {
          return true;
        }
        if (i == len) {
          break;
        }
        // Kept: the frames it adds for what is below it, as chainLocked_ pushes them.
        folder.assign(path, i);
        Folder & state = this->folderLocked_(folder);
        if (this->volumes_ && state.crosses != 0 && this->stopsAtLocked_(path, i, state, aboveLen, above))
          [[unlikely]] {
          out.clear();  // git started there stops at its volume's edge: only a top in it frames what is below
        }
        above = &state;
        aboveLen = i;
        if (state.isTop == 1) {
          this->pushTop_(folder, state, out);
        } else if (out.empty()) {
          continue;  // above every work tree on this path
        }
        if (state.gitignore) {
          out.push_back(
            GitFrame{
              .rules = state.gitignore,
              .base = static_cast<uint32_t>(watch_below_len(folder)),
              .top = out.back().top,
              .fold = out.back().fold,
            }
          );
        }
      }
      return false;
    }

    /** A walk judged `folder`'s `.gitignore` ignored: no event reports it, so checkRuleFiles checks it. */
    void noteGitignoreUnwatched(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      this->unwatchedGitignores_.insert(folder);
    }

    /** What no tree event reaches, checked on disk: each root's parents up to its top, ignored `.gitignore` files,
     *  each top's git-dir and config files, the excludes files, each root's work tree (GitRootTrees::moved). What
     *  changed is read again when next needed, the folders it judged to `governed`. Whether any changed. */
    bool checkRuleFiles(const std::vector<std::string> & treeRoots, std::vector<std::string> & governed) {
      enum class Kind : uint8_t { GITIGNORE, GIT, TOP, EXCLUDES, VOLUME };
      struct Check {
        std::string path;
        std::string folder;  // Kind::GITIGNORE and Kind::GIT: the parent folder; Kind::TOP: the top; Kind::VOLUME: it
        GitFileStamp was;  // Kind::GIT: present when a top
        Kind kind;
      };
      std::vector<Check> checks;
      GitRootTrees::Held held;
      {
        const std::scoped_lock lk(this->mu_);
        held = this->rootTops_.hold(treeRoots);
        // Every root's, a nested one's too: its parents in an outer tree may be ignored there, unwatched.
        std::unordered_set<std::string> seen;
        for (const std::string & root : treeRoots) {
          for (size_t up = watch_parent_folder_len(root); up != 0; up = watch_parent_folder_len({root.data(), up})) {
            const std::string folder(root, 0, up);
            const auto it = this->folders_.find(folder);
            if (it == this->folders_.end()) {
              continue;
            }
            if (!seen.insert(folder).second) {
              break;  // another root's parents from here up
            }
            const Folder & state = it->second;
            if (state.gitignoreRead) {
              checks.push_back(
                Check{
                  .path = watch_child_path(folder, ".gitignore"),
                  .folder = folder,
                  .was = state.gitignoreStamp,
                  .kind = Kind::GITIGNORE,
                }
              );
            }
            if (state.isTop >= 0) {
              GitFileStamp top;
              top.present = state.isTop == 1;
              checks.push_back(
                Check{.path = watch_child_path(folder, ".git"), .folder = folder, .was = top, .kind = Kind::GIT}
              );
            }
            if (state.isTop == 1) {
              break;  // the innermost top: no folder above it judges the root
            }
          }
        }
        for (const std::string & folder : this->unwatchedGitignores_) {
          const Folder & state = this->folders_[folder];
          if (state.gitignoreRead) {
            checks.push_back(
              Check{
                .path = watch_child_path(folder, ".gitignore"),
                .folder = folder,
                .was = state.gitignoreStamp,
                .kind = Kind::GITIGNORE,
              }
            );
          }
        }
        for (const std::string & top : this->tops_) {
          const Folder & state = this->folders_[top];
          for (const auto & file : state.topFiles) {
            checks.push_back(Check{.path = file.first, .folder = top, .was = file.second, .kind = Kind::TOP});
          }
        }
        for (const auto & kv : this->excludesFiles_) {
          checks.push_back(
            Check{.path = kv.first, .folder = std::string(), .was = kv.second.stamp, .kind = Kind::EXCLUDES}
          );
        }
        // A mount or an unmount sends no event: a volume left is seen here, one mounted by the next walk listing it.
        for (const std::string & folder : this->crossings_) {
          checks.push_back(Check{.path = folder, .folder = folder, .was = GitFileStamp(), .kind = Kind::VOLUME});
        }
      }
      const GitRootTrees::Held moved = this->rootTops_.moved(held);
      std::vector<const Check *> changed;
      for (const Check & check : checks) {
        if (check.kind == Kind::VOLUME) {
          if (!git_crosses_volume_(check.path)) [[unlikely]] {
            changed.push_back(&check);
          }
          continue;
        }
        GitFileStamp now;
        if (check.kind == Kind::GIT) {
          now.present = git_exists_(check.path);
        } else {
          now = check.was.size == GitFileStamp::STAT ? git_stat_stamp_(check.path)
                                                     : git_stamp_(check.path, check.kind == Kind::GITIGNORE);
        }
        if (now != check.was) [[unlikely]] {
          changed.push_back(&check);
        }
      }
      if (changed.empty() && moved.empty()) [[likely]] {
        return false;
      }
      const std::scoped_lock lk(this->mu_);
      // Each change is applied only if what it compared is still what the cache holds: a read meanwhile is newer.
      bool any = this->applyMovedLocked_(moved);
      for (const Check * check : changed) {
        if (check->kind == Kind::VOLUME) {
          const auto it = this->folders_.find(check->folder);
          if (it != this->folders_.end() && it->second.crosses == 1) {
            it->second.crosses = -1;  // asked again when next needed
            it->second.volume.reset();
            this->crossings_.erase(check->folder);
            this->noteMoved_(check->folder);
            any = true;
          }
          continue;
        }
        if (check->kind == Kind::EXCLUDES) {
          const auto it = this->excludesFiles_.find(check->path);
          if (it != this->excludesFiles_.end() && it->second.stamp == check->was) {
            this->excludesFiles_.erase(it);
            for (const std::string & top : this->tops_) {
              Folder & state = this->folders_[top];
              if (state.topRead && state.config.excludesPath == check->path) {
                resetTop_(state);
                governed.push_back(top);
                any = true;
              }
            }
          }
          continue;
        }
        const auto it = this->folders_.find(check->folder);
        if (it == this->folders_.end()) {
          continue;
        }
        Folder & state = it->second;
        if (check->kind == Kind::GITIGNORE) {
          if (!state.gitignoreRead || state.gitignoreStamp != check->was) {
            continue;
          }
          state.gitignoreRead = false;
          state.gitignore = nullptr;
        } else if (check->kind == Kind::GIT) {
          if ((state.isTop == 1) != check->was.present) {
            continue;
          }
          this->setTop_(state, check->folder, !check->was.present);
        } else {
          if (std::ranges::none_of(state.topFiles, [check](const auto & file) {
                return file.first == check->path && file.second == check->was;
              })) {
            continue;
          }
          // Git writes its config for much (a branch's upstream, a remote): what the watcher reads may be the same.
          GitReads reads;
          std::string gitDir;
          std::string commonDir;
          git_top_dirs_(check->folder, reads, gitDir, commonDir);
          if (this->topConfig_(check->folder, gitDir, commonDir, reads) == state.config) {
            GitStampedFiles fresh;
            reads.addFiles(fresh);
            if (restamp_(state.topFiles, fresh, check->path)) {
              continue;
            }
          }
          resetTop_(state);
        }
        governed.push_back(check->folder);
        any = true;
      }
      if (any) {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return any;
    }

   private:
    /** What a top's config gives the watcher: equal ones judge alike. */
    struct TopConfig {
      bool ignoreCase = false;  // core.ignoreCase
      bool worktreeConfig = false;  // config.worktree read
      std::string excludesPath;  // core.excludesFile resolved (excludesFiles_); empty: none

      bool operator==(const TopConfig & other) const {
        return this->ignoreCase == other.ignoreCase && this->worktreeConfig == other.worktreeConfig &&
          this->excludesPath == other.excludesPath;
      }
    };

    struct Folder {
      int8_t isTop = -1;  // -1 not known yet
      bool topUnseen = false;  // a top only a lookup's stat found: the backends' walks judged it no top
      bool gitignoreRead = false;
      bool topRead = false;
      GitFileStamp gitignoreStamp;  // the `.gitignore` as read
      std::shared_ptr<const IgnoreRules> gitignore;  // null: none
      std::shared_ptr<const IgnoreRules> exclude;  // a top's info/exclude; null: none
      bool excludeRefused = false;  // readRules_'s of info/exclude
      std::shared_ptr<const IgnoreRules> excludesFile;  // a top's core.excludesFile; null: none
      TopConfig config;  // a top's
      GitStampedFiles topFiles;  // the files a top's git directory gave: `.git`, commondir, info/exclude, config...
      int8_t crosses = -1;  // below a root: its parent lies on another volume (stopsAtLocked_); -1 not known yet
      std::optional<uint64_t> volume;  // its st_dev, as a lookup's stat read it (POSIX)
    };

    struct ExcludesFile {
      std::shared_ptr<const IgnoreRules> rules;
      GitFileStamp stamp;
      bool refused = false;  // readRules_'s
    };

    /** The one writer of `isTop`: a change resets what the top's git directory gave and renews `id()`. Whether the
     *  backends' view changed: a known state, or a top a lookup (`lazy`) found before any backend saw it. */
    bool setTop_(Folder & state, const std::string & folder, bool top, bool lazy = false) {
      const int8_t was = state.isTop;
      const bool unseen = state.topUnseen;
      state.topUnseen = lazy && top;
      if (was == (top ? 1 : 0)) [[likely]] {
        if (unseen && !lazy) [[unlikely]] {
          this->noteFound_(folder);  // the backends' first sighting of a top a lookup found: new to them
        }
        return unseen;
      }
      state.isTop = top ? 1 : 0;
      if (top) {
        this->tops_.insert(folder);
      } else if (was == 1) {
        this->tops_.erase(folder);
      }
      if (was < 0) {
        if (top) {
          this->rootTops_.dropBelow(folder);  // an answer found before any backend saw this `.git`
        }
        return false;  // a first sighting: listed tells a walk's (noteFound_); a lookup's cannot tell its age
      }
      resetTop_(state);
      this->rootTops_.dropBelow(folder);
      this->id_.store(nextId_(), std::memory_order_release);
      this->noteMoved_(folder);
      return true;
    }

    /** `folder` was first seen holding `.git` by a backend: a move, unless new to a baseline (baselineHides_); a new
     *  folder's update folds into its files' creates. */
    void noteFound_(const std::string & folder) {
      if (this->baselineHides_(folder)) {
        return;
      }
      if (std::ranges::find(this->foundTops_, folder) == this->foundTops_.end()) {
        this->foundTops_.push_back(folder);
      }
      this->topsMoved_.store(true, std::memory_order_release);
    }

    /** `folder`'s `.git` came or went: the files under it moved work tree (takeMovedTops), whichever thread saw it.
     *  During a baseline only those under a root watched before (baselineHides_): of a top above such roots, theirs. */
    void noteMoved_(const std::string & folder) {
      if (!this->baselineHides_(folder)) [[likely]] {
        this->pushMoved_(folder);
        return;
      }
      std::string at;
      for (const std::string & watched : *this->baselineBefore_) {
        if (watched.size() <= folder.size() || !watch_root_covers(folder, watched)) {
          continue;
        }
        // Its files are `folder`'s unless a top at or below the folder below `folder` holds them (the root itself
        // included).
        bool own = false;
        for (at = watched; !own && at.size() > folder.size(); at.resize(watch_parent_folder_len(at))) {
          own = this->tops_.contains(at);
        }
        if (!own) {
          this->pushMoved_(watched);
        }
      }
    }

    void pushMoved_(const std::string & folder) {
      if (std::ranges::find(this->movedTops_, folder) == this->movedTops_.end()) {
        this->movedTops_.push_back(folder);
      }
      this->topsMoved_.store(true, std::memory_order_release);
    }

    /** A baseline runs and no root it watched before reaches `folder` (baselining). */
    bool baselineHides_(const std::string & folder) const {
      return this->baselineBefore_ && std::ranges::none_of(*this->baselineBefore_, [&](const std::string & root) {
               return watch_root_covers(root, folder);
             });
    }

    /** What a top's git directory gave, read again when next needed. */
    static void resetTop_(Folder & state) {
      state.topRead = false;
      state.config = TopConfig();
      state.exclude = nullptr;
      state.excludeRefused = false;
      state.excludesFile = nullptr;
      state.topFiles.clear();
    }

    /** `file`'s rules (git_rules_file_); `refused`, where given: git dies on it, or only git can tell (no rule is
     *  then taken from it). */
    static std::shared_ptr<const IgnoreRules> readRules_(
      const std::string & file, bool noFollow, GitFileStamp & stamp, int folderFd = -1, bool * refused = nullptr
    ) {
      std::string text;
      const GitFileRead got = git_read_(file, text, noFollow, &stamp, folderFd);
      GitRulesFile read = git_rules_file_(got, text, stamp, file, noFollow);
      if (refused != nullptr) {
        // failed: no POSIX row makes it (EACCES reads DENIED, not OTHER; out of descriptors, untracked's own listing
        // fails first); a share-locked file on Windows does
        *refused = read.refused || read.failed;
      }
      return std::move(read.rules);
    }

    /** A top's frames, lowest first: core.excludesFile, then info/exclude (pushed even when empty: it marks the
     *  folders below as in a work tree). */
    void pushTop_(const std::string & top, Folder & state, std::vector<GitFrame> & out) {
      if (!state.topRead) {
        this->readTop_(top, state);
      }
      const auto len = static_cast<uint32_t>(top.size());
      const auto base = static_cast<uint32_t>(watch_below_len(top));
      if (state.excludesFile) {
        out.push_back(GitFrame{.rules = state.excludesFile, .base = base, .top = len, .fold = state.config.ignoreCase});
      }
      out.push_back(GitFrame{.rules = state.exclude, .base = base, .top = len, .fold = state.config.ignoreCase});
    }

    /** What a top's config gives. */
    TopConfig topConfig_(
      const std::string & top, const std::string & gitDir, const std::string & commonDir, GitReads & reads
    ) {
      GitConfig config;
      if (!this->system_) [[unlikely]] {
        this->system_ = git_system_files_(this->env_);  // at the first top read: not the JS thread making the watcher
      }
      const GitConfigStart start{.workTree = [&top](GitReads & asked) {
        return asked.real(top);
      }};
      git_read_configs_(this->env_, *this->system_, this->xdgGit_, config, reads, gitDir, commonDir, nullptr, &start);
      TopConfig topConfig;
      this->takeConfig_(top, config, topConfig, reads);
      return topConfig;
    }

    /** `config` as the rules need it, a relative path from `from`; false where only git resolves core.excludesFile. */
    bool takeConfig_(const std::string & from, const GitConfig & config, TopConfig & out, GitReads & reads) const {
      out.ignoreCase = config.ignoreCase == 1;
      out.worktreeConfig = config.worktreeConfig;
      const std::string * excludes = config.hasExcludesFile ? &config.excludesFile : nullptr;
      const std::optional<std::string> file = git_core_file_(excludes, this->defaultExcludes_, from, reads);
      out.excludesPath = file.value_or(std::string());
      return file.has_value();
    }

    static void readExclude_(const std::string & commonDir, Folder & state) {
      const std::string exclude = commonDir + "/info/exclude";
      GitFileStamp & stamp = state.topFiles.emplace_back(exclude, GitFileStamp()).second;
      state.exclude = readRules_(exclude, false, stamp, -1, &state.excludeRefused);
    }

    /** The excludes file a top's config names, read once for every top naming it. */
    void readExcludesFile_(Folder & state) {
      if (state.config.excludesPath.empty()) {
        return;
      }
      auto it = this->excludesFiles_.find(state.config.excludesPath);
      if (it == this->excludesFiles_.end()) {
        ExcludesFile read;
        read.rules = readRules_(state.config.excludesPath, false, read.stamp, -1, &read.refused);
        it = this->excludesFiles_.emplace(state.config.excludesPath, std::move(read)).first;
      }
      state.excludesFile = it->second.rules;
    }

    /** A top's git directory read: info/exclude, its config, the excludes file it names. */
    void readTop_(const std::string & top, Folder & state) {
      state.topRead = true;
      state.topFiles.clear();
      std::string gitDir;
      std::string commonDir;
      GitReads reads;
      git_top_dirs_(top, reads, gitDir, commonDir);
      state.config = this->topConfig_(top, gitDir, commonDir, reads);
      reads.addFiles(state.topFiles);
      readExclude_(commonDir, state);
      this->readExcludesFile_(state);
    }

    /** `files` takes `fresh`'s stamps when it holds every file `fresh` read and `changed` is one of them (a re-read
     *  that gives what the cache holds). */
    static bool restamp_(GitStampedFiles & files, const GitStampedFiles & fresh, const std::string & changed) {
      if (std::ranges::none_of(fresh, [&changed](const auto & file) {
            return file.first == changed;
          })) {
        return false;
      }
      std::vector<GitFileStamp *> into;
      for (const auto & file : fresh) {
        const auto it = std::ranges::find_if(files, [&file](const auto & held) {
          return held.first == file.first;
        });
        if (it == files.end()) {
          return false;
        }
        into.push_back(&it->second);
      }
      for (size_t i = 0; i < fresh.size(); ++i) {
        *into[i] = fresh[i].second;
      }
      return true;
    }

    Folder & folderLocked_(const std::string & folder) {
      Folder & state = this->folders_[folder];
      if (state.isTop >= 0 && state.gitignoreRead) [[likely]] {
        return state;
      }
      const bool hasGit = state.isTop < 0 && git_exists_(watch_child_path(folder, ".git"));
      GitFileStamp stamp;
      std::shared_ptr<const IgnoreRules> rules;
      if (!state.gitignoreRead) {
        rules = readRules_(watch_child_path(folder, ".gitignore"), true, stamp);
      }
      // A folder above renamed hides both: a kept cache asks for them again when next needed.
      if (this->kept_ && !hasGit && !stamp.present && !there_(folder, state)) {
        return state;
      }
      if (state.isTop < 0) {
        this->setTop_(state, folder, hasGit, true);
      }
      if (!state.gitignoreRead) {
        state.gitignoreRead = true;
        state.gitignore = std::move(rules);
        state.gitignoreStamp = stamp;
      }
      return state;
    }

    /** Whether `folder` is there, as git_exists_ tells, its volume kept on POSIX (stopsAtLocked_). */
    static bool there_(const std::string & folder, Folder & state) {
#ifdef _WIN32
      static_cast<void>(state);
      return git_exists_(folder);
#else
      struct stat st;
      if (::stat(folder.c_str(), &st) != 0) {
        return false;
      }
      state.volume = static_cast<uint64_t>(st.st_dev);
      return true;
#endif
    }

    /** Whether git started in `path[0, len)`, a folder below a root, stops there (setup.c GIT_DIR_HIT_MOUNT_POINT):
     *  its parent `path[0, parentLen)` (`above` its state, null where not looked up) lies on another volume. Known
     *  once both volumes are read; a folder not there is asked again. Only where volumes_. */
    bool stopsAtLocked_(const char * path, size_t len, Folder & state, size_t parentLen, Folder * above) {
      if (state.crosses < 0) [[unlikely]] {
        Folder & up = above != nullptr ? *above : this->folders_[std::string(path, parentLen)];
        if (
          (!state.volume && !there_(std::string(path, len), state)) ||
          (!up.volume && !there_(std::string(path, parentLen), up))
        ) {
          return false;
        }
        state.crosses = *state.volume != *up.volume ? 1 : 0;
        if (state.crosses == 1) [[unlikely]] {
          this->crossings_.emplace(path, len);
        }
      }
      return state.crosses == 1;
    }

    /** The top of the work tree git started in `root` finds, "" for none. */
    const std::string & rootTopLocked_(const std::string & root) { return this->rootTops_.topOf(root); }

    /** Forget each of `moved` still held as it was, noted as a `.git` flip: its files changed work tree, judged again
     *  (takeMovedTops). Whether any was. */
    bool applyMovedLocked_(const GitRootTrees::Held & moved) {
      bool any = false;
      for (const auto & [root, top] : moved) {
        if (this->rootTops_.forget(root, top)) {
          this->noteMoved_(root);
          any = true;
        }
      }
      return any;
    }

    /** The frames of the folders down to `path[0, len)` from the innermost top git started in the root
     *  `path[0, stopLen)` finds, at or above it (a nested top below it starts its own frames, tagged with its own top);
     *  the root may lie below `len`, a walk's start's. */
    void chainLocked_(const char * path, size_t len, size_t stopLen, std::vector<GitFrame> & out) {
      std::vector<size_t> ends;  // the folders from `path` up to its work tree's top
      std::string folder;
      Folder * below = nullptr;  // the folder before, below the root: git started there may stop at its parent
      size_t topLen =
        std::string::npos;  // a kept cache, at or above the root: its work tree's top's (rootTops_), 0 none
      for (size_t end = len;;) {
        folder.assign(path, end);
        if (this->kept_ && end <= stopLen && topLen == std::string::npos) {
          topLen = this->rootTopLocked_(end == stopLen ? folder : std::string(path, stopLen)).size();
        }
        if (topLen != std::string::npos && (topLen == 0 || end < topLen)) {
          return;  // no work tree holds the root (or the walk's start is its top): only those nested below it frame
        }
        ends.push_back(end);
        Folder & state = this->folderLocked_(folder);
        if (
          below != nullptr && below->crosses != 0 &&
          this->stopsAtLocked_(path, ends[ends.size() - 2], *below, end, &state)
        ) [[unlikely]] {
          return;  // git started in the folder below stops at its volume's edge: no work tree above holds the path
        }
        if (topLen != std::string::npos ? end == topLen : state.isTop == 1) {
          if (state.isTop != 1) {
            this->setTop_(state, folder, true, true);  // rootTops_ found its `.git` on disk before any event told it
          }
          break;
        }
        const size_t parent = watch_parent_folder_len(folder);
        if (parent == 0) {
          return;  // no work tree holds the path
        }
        below = this->volumes_ && end > stopLen ? &state : nullptr;
        end = parent;
      }
      bool inTree = false;  // below a top on this path
      for (size_t k = ends.size(); k-- > 0;) {
        folder.assign(path, ends[k]);
        Folder & state = this->folders_[folder];
        // At or above the root, rootTops_' answer alone is a top: a stale one between is not git's.
        if (topLen != std::string::npos && ends[k] <= stopLen ? ends[k] == topLen : state.isTop == 1) {
          this->pushTop_(folder, state, out);
          inTree = true;
        } else if (!inTree) {
          continue;  // above every work tree on this path
        }
        if (state.gitignore) {
          out.push_back(
            GitFrame{
              .rules = state.gitignore,
              .base = static_cast<uint32_t>(watch_below_len(folder)),
              .top = out.back().top,
              .fold = out.back().fold,
            }
          );
        }
      }
    }

    static uint64_t nextId_() noexcept {
      static std::atomic<uint64_t> next{1};
      return next.fetch_add(1, std::memory_order_relaxed);
    }

    std::atomic<uint64_t> id_{nextId_()};
    const bool kept_;
    const bool volumes_;  // stopsAtVolumes()
    GitRootTrees rootTops_;  // the work tree git finds for each root, under mu_
    const GitEnv env_;
    std::optional<GitSystemFiles> system_;  // under mu_: env_'s, found at the first top read
    std::mutex mu_;
    std::unordered_map<std::string, Folder> folders_;
    std::set<std::string> tops_;  // the folders whose isTop is 1, in order: a walk's start finds those below it
    std::vector<std::string> movedTops_;  // the folders whose isTop flipped since takeMovedTops, once each
    std::vector<std::string> foundTops_;  // the tops a backend first saw since takeMovedTops, once each
    std::shared_ptr<const std::vector<std::string>> baselineBefore_;  // a baseline runs: the roots watched before
    std::atomic<bool> topsMoved_{false};  // movedTops_ or foundTops_ is not empty
    std::set<std::string> unwatchedGitignores_;  // folders whose `.gitignore` a walk judged ignored
    std::set<std::string> crossings_;  // the folders whose crosses is 1: checkRuleFiles asks whether they still are
    std::unordered_map<std::string, ExcludesFile> excludesFiles_;  // by resolved path
    const std::string xdgGit_;  // XDG git/ (else HOME's .config/git), from env_
    const std::string defaultExcludes_;  // core.excludesFile unset: XDG git/ignore
  };

}  // namespace fast_fs_hash

#endif
