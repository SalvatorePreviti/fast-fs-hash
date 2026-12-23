/**
 * GitWatchTrees.h — a watcher's work trees, each with git's ignore rules of the folders asked about, read once until
 * an event or the root check tells a change.
 */

#ifndef _FAST_FS_HASH_GIT_WATCH_TREES_H
#define _FAST_FS_HASH_GIT_WATCH_TREES_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "core/includes.h"
#include "git/GitIgnoreRules.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-owner.h"
#include "git/git-shared-config.h"
#include "git/git-work-tree.h"
#include "io/path-spelling.h"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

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

  /** The work tree git started in each root finds (find_). Held per current root (hold) until moved() finds it
   * otherwise and forget() drops it, or a `.git` at or above it comes or goes (dropBelow); its owner's lock guards it.
   */
  class GitRootTrees {
   public:
    struct Found {
      std::string top;  // as the root spells it, else its real path; "" for none
      std::string
        at;  // of a root a link below the top, or into it, leads there: its folder as `top` is spelled; else ""

      bool operator==(const Found &) const = default;
    };

    explicit GitRootTrees(GitEnv env = GitEnv()) : env_(std::move(env)) {}

    const GitEnv & env() const noexcept { return this->env_; }

    /** `root`'s, found on disk when first asked. */
    const Found & of(const std::string & root) {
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
        const std::string & top = this->of(root).top;
        if (!top.empty()) {
          tops.insert(top);
        }
      }
      return {tops.begin(), tops.end()};
    }

    /** The answer held for `root` where a link leads it into a work tree, else null. */
    const Found * linked(const std::string & root) const {
      const auto it = this->tops_.find(root);
      return it != this->tops_.end() && !it->second.at.empty() && !it->second.top.empty() ? &it->second : nullptr;
    }

    /** Whether one of `roots` covers `folder`, or its answer's way up to the top meets it: judged by what it says. */
    bool needed(const std::string & folder, const std::vector<std::string> & roots) {
      return std::ranges::any_of(roots, [&](const std::string & root) {
        if (watch_root_covers(root, folder)) {
          return true;
        }
        const Found & found = this->of(root);  // found where not held: setTop_ drops those of roots still judged
        return folder.size() >= found.top.size() && watch_root_covers(folder, found.at.empty() ? root : found.at);
      });
    }

    /** The roots links lead to `folder` or below it, added to `roots`. */
    void linkedBelow(const std::string & folder, std::vector<std::string> & roots) const {
      for (const auto & [root, found] : this->tops_) {
        if (!found.at.empty() && watch_root_covers(folder, found.at)) [[unlikely]] {
          roots.push_back(root);
        }
      }
    }

    using Held = std::vector<std::pair<std::string, Found>>;  // by root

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

    /** The answers held for `roots`, the current ones, to find again (moved); the others are dropped, those of linked
     *  roots to `dropped`. */
    Held hold(const std::vector<std::string> & roots, Held * dropped = nullptr) {
      std::erase_if(this->tops_, [&](const auto & kv) {
        const bool drop = std::ranges::find(roots, kv.first) == roots.end();
        if (drop && dropped != nullptr && !kv.second.at.empty()) [[unlikely]] {
          dropped->push_back(kv);
        }
        return drop;
      });
      return {this->tops_.begin(), this->tops_.end()};
    }

    /** Of `held`, those the disk now answers otherwise, none once a read breaks (git_broken_reads_), found again whole
     * (the ceilings' links, the volumes, the owners, the config naming safe directories), the folders above shared
     * between roots. Reads no member but the environment: its owner calls it out of its lock. */
    Held moved(const Held & held) const {
      Held moved;
      Walked walked;
      const uint64_t broken = git_broken_reads_;
      for (const auto & answer : held) {
        if (this->find_(answer.first, walked) != answer.second && broken == git_broken_reads_) [[unlikely]] {
          moved.push_back(answer);
        }
      }
      return moved;
    }

    /** Drop `root`'s answer, found again when next asked, if it is still `found`; whether it was. */
    bool forget(const std::string & root, const Found & found) {
      const auto it = this->tops_.find(root);
      if (it == this->tops_.end() || it->second != found) {
        return false;
      }
      this->tops_.erase(it);
      return true;
    }

    /** Drop the answers of the roots at or below `folder`, whose `.git` came (`top`) or went. Those of them links lead
     *  there, and to another work tree now: no path of theirs lies below `folder`. */
    std::vector<std::string> dropBelow(const std::string & folder, bool top) {
      std::vector<std::string> linked;
      std::erase_if(this->tops_, [&](const auto & kv) {
        const Found & found = kv.second;
        if (
          !found.at.empty() && watch_root_covers(folder, found.at) &&
          (top ? found.top.size() < folder.size() : found.top == folder)
        ) [[unlikely]] {
          linked.push_back(kv.first);
          return true;
        }
        return watch_root_covers(folder, kv.first);
      });
      return linked;
    }

   private:
    /** Of a folder walked. */
    struct Way {
      std::string top;  // the innermost folder holding `.git` at or above it within the bound, "" for none
      bool linked = false;  // it or a folder above it, below the top, is a link, or may be
    };
    /** Two roots reaching one folder share the bound above it. */
    using Walked = std::unordered_map<std::string, Way>;

    Found find_(const std::string & root, Walked & walked) const {
      if (!this->env_.acrossFilesystem) {
        return {};  // git fails looking for a repository
      }
      const Way way = this->walk_(root, walked);
      Found found{.top = way.top};
      if (way.linked) [[unlikely]] {
        found.at = realOf_(root);  // where git started in the root stands
        if (found.at != root) {
          found.top = this->walk_(found.at, walked).top;
        }
        if (found.top == found.at) {
          found.top.clear();  // a `.git` made in the root since the first walk: found at the next check
        } else if (!found.top.empty() && !way.top.empty() && GitWorkTree::realOf(way.top) == found.top) {
          found.at.replace(0, found.top.size(), way.top);
          found.top = way.top;
        }
        if (found.at == root) {
          found.at.clear();
        }
      }
      if (!found.top.empty() && !git_takes_found_top_(this->env_, found.top, found.at.empty() ? root : found.at)) {
        found.top.clear();
      }
      return found;
    }

    /** `root`'s real path; where no folder is there, below that of the nearest one above it. */
    static std::string realOf_(const std::string & root) {
      for (size_t length = root.size(); length != 0; length = watch_parent_folder_len({root.data(), length})) {
        const std::string folder = root.substr(0, length);
        const std::string real = git_real_folder_(folder);
        if (!real.empty()) {
          return length == root.size() ? real : watch_child_path(real, root.substr(watch_below_len(folder)));
        }
      }
      return root;
    }

    /** `root`'s way as it is spelled. */
    Way walk_(const std::string & root, Walked & walked) const {
      GitDiscoveryBound bound(root, this->env_.ceilings, *this->env_.acrossFilesystem);
      Way way;
      std::vector<std::string> chain;
      for (size_t length = root.size(); length != 0; length = bound.up(length)) {
        std::string folder = root.substr(0, length);
        const auto known = walked.find(folder);
        if (known != walked.end()) {
          way = known->second;
          break;
        }
        const bool top = git_exists_(watch_child_path(folder, ".git"));
        chain.push_back(std::move(folder));
        if (top) {
          way.top = chain.back();
          break;
        }
      }
      const bool asked = way.top.empty() && !way.linked && !chain.empty() && !bound.knows(chain.back().size());
      if (asked) {
        way.linked = git_real_folder_(root) != root;  // one question, which answers for them all
      }
      for (; !chain.empty(); chain.pop_back()) {
        const size_t length = chain.back().size();
        way.linked = way.linked || (!asked && length > way.top.size() && bound.isLink(length));
        walked.emplace(chain.back(), way);
      }
      return way;
    }

    GitEnv env_;
    std::unordered_map<std::string, Found> tops_;  // per root
  };

  /** A watcher's work trees: per folder whether it is a top and what it says, kept as read until an event or
   *  checkRuleFiles tells a change; per top its config and the GitWorkTree it shares with the repositories there, told
   *  of each change. One mutex guards all: walk threads, FSEvents' two queues and the loop thread share it. */
  class GitWatchTrees : NonCopyable {
   public:
    /** A watcher's: kept while the folders move. */
    explicit GitWatchTrees(GitEnv env) : rootTops_(env), env_(std::move(env)), xdgGit_(git_xdg_dir_(this->env_)) {}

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
      if (this->applyMovedLocked_(moved, roots)) [[unlikely]] {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return this->rootTops_.tops(roots);
    }

    /** Those of `roots` a link leads into the work tree `top`, each with its folder there (GitRootTrees::Found::at). */
    std::vector<std::pair<std::string, std::string>> linkedInto(
      const std::string & top, const std::vector<std::string> & roots
    ) {
      std::vector<std::pair<std::string, std::string>> linked;
      const std::scoped_lock lk(this->mu_);
      for (const std::string & root : roots) {
        if (const GitRootTrees::Found & found = this->rootTops_.of(root); !found.at.empty() && found.top == top) {
          linked.emplace_back(root, found.at);
        }
      }
      return linked;
    }

    /** What these trees' rules say, among every watcher's the process made, never reused: new at each change, so a
     *  per-thread memo of their frames keys on it. */
    uint64_t id() const noexcept { return this->id_.load(std::memory_order_acquire); }

    /** Forget what `folder` says (its `.gitignore`), read again when next needed: it changed on disk; to `governed`,
     * the folders it judged (drop_). Frames already handed out keep the old rules. */
    void forget(const std::string & folder, std::vector<std::string> & governed) {
      const std::scoped_lock lk(this->mu_);
      this->drop_(folder, governed);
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
        this->setTop_(this->folderAt_(folder), folder, true);
        this->noteMoved_(folder);
      }
      return hasGit;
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
      ++this->call_.number;
      Folder & state = this->folderAt_(folder);
      if (!state.at.empty()) [[unlikely]] {
        this->compareLed_(state, folder);
      }
      if (state.isTop < 0 && hasGit) [[unlikely]] {
        this->noteFound_(folder);  // a walk notes no folder listed before without `.git` too
      }
      this->setTop_(state, folder, hasGit);
      if (state.isTop == 1) {
        frames.clear();
        if (root && this->rootTops_.of(folder).top != folder) {
          return true;  // git started there refuses its repository (rootTops_): no work tree holds the root
        }
        this->topFrames_(folder, state, frames);
        return true;
      }
      const size_t had = frames.size();
      if (had != 0) {
        const size_t topLen = frames.back().top;
        Tree tree{.top = this->topOf_(folder, topLen)};
        if (tree.top == nullptr) [[unlikely]] {
          if (const GitRootTrees::Found * found = this->rootTops_.linked(folder.substr(0, topLen))) {
            tree = {.top = this->topOf_(found->top, found->top.size()), .at = found->at, .root = topLen};
          }
        }
        if (tree.top != nullptr) [[likely]] {
          this->folderFrames_(tree, folder, state, hasGitignore, frames, true);
        }
      }
      return frames.size() != had;
    }

#ifndef _WIN32
    /** `folder`'s `.git` and `.gitignore` in its open descriptor `fd` (a top's other files by path): those no lookup
     * read yet, and whether a known top holds its `.git` still. While a folder above is renamed, its path would tell
     * each missing: for good, or against the listing at every walk. */
    void readFolderAt(const std::string & folder, int fd) {
      const std::scoped_lock lk(this->mu_);
      ++this->call_.number;
      Folder & state = this->folderAt_(folder);
      if (state.isTop != 0) {
        struct stat st;
        const bool hasGit = ::fstatat(fd, ".git", &st, 0) == 0;
        if (state.isTop < 0 || !hasGit) {
          this->setTop_(state, folder, hasGit, state.isTop < 0);
        }
      }
      if (state.isTop != 1) {
        GitIgnoreRules::readAt(state.held, folder, fd, this->call_, this->held_);
      } else if (WatchTop * top = this->topOf_(folder, state)) {
        top->rules.readTopAt(state.held, fd, this->call_);
      }
      state.dropped = state.dropped || (state.held.files != nullptr && state.held.files->failed);  // filled_
    }
#endif

    /** The frames judging the entries of `path[0, len)`, its own `.gitignore` included: its innermost work tree's
     *  only, where git started in the root `path[0, rootLen)` finds it, as a walk reaching the folder from there. */
    void folderFrames(const std::string & path, size_t len, size_t rootLen, std::vector<GitFrame> & out) {
      out.clear();
      const std::scoped_lock lk(this->mu_);
      ++this->call_.number;
      this->chainLocked_(path.c_str(), len, rootLen, out);
    }

    /** IgnoreSet::prunedBelow with the git frames read as it descends from `path[0, fromLen)` (`out` gets them, each
     *  tagged with its own work tree): a folder's `.git` and `.gitignore` are read only once every folder above it is
     *  kept, so nothing under an ignored folder is read or kept. */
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
      ++this->call_.number;
      const size_t start = fromLen != 0 ? fromLen : 1;  // POSIX `/`'s names start at 1 (watch_below_len)
      Tree tree = this->chainLocked_(path, start, start, out);  // the frames judging the start's entries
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
        if (Folder & state = this->folderLocked_(folder); state.isTop == 1) {
          tree = {.top = this->topFrames_(folder, state, out)};
        } else if (tree.top != nullptr) {
          this->folderFrames_(tree, folder, state, true, out);
        }
      }
      return false;
    }

    /** A walk judged `folder`'s `.gitignore` ignored: no event reports it, so checkRuleFiles checks it. */
    void noteGitignoreUnwatched(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      this->unwatchedGitignores_.insert(folder);
    }

    /** The watched roots are `treeRoots` from here on: told by a backend after its last question by the roots before,
     *  ahead of its walk, which reads anew what lay below a link watched no more and tells what changed there. Left to
     *  a later lookup, a change it reads first would be told by none. */
    void retarget(const std::vector<std::string> & treeRoots) {
      const std::scoped_lock lk(this->mu_);
      this->hold_(treeRoots);
    }

    /** What no tree event reaches, checked on disk: each root's parents up to its top (where a link leads it too),
     *  ignored `.gitignore` files, each top's files, config files and real path, the shared excludes files, each root's
     *  work tree. What changed is read again when needed, the folders it judged to `governed`. Whether any did. */
    bool checkRuleFiles(const std::vector<std::string> & treeRoots, std::vector<std::string> & governed) {
      enum class Kind : uint8_t { GIT, FILES, CONFIG, EXCLUDES, REAL };
      struct Check {
        std::string path;  // Kind::EXCLUDES: the file; Kind::REAL: the top's real path
        std::string folder;  // Kind::GIT: the folder holding `.git`; Kind::FILES: itself; Kind::CONFIG, REAL: the top
        GitFileStamp was;  // Kind::GIT: present when a top; Kind::EXCLUDES: as read
        std::shared_ptr<const GitFolderFiles> files;  // Kind::FILES: as kept
        std::string skip;  // Kind::FILES: a watched top's .gitignore, which its tree's events report
        std::shared_ptr<const GitReads> place;  // Kind::CONFIG: the top's, as this and its
        std::shared_ptr<const GitConfigRecord> record;
        Kind kind;
      };
      std::vector<Check> checks;
      GitRootTrees::Held held;
      {
        const std::scoped_lock lk(this->mu_);
        held = this->hold_(treeRoots);
        const auto filesOf = [&](const std::string & folder, const Folder & state, std::string skip = {}) {
          if (state.held.files != nullptr && state.held.files->reads.size() != 0) {
            checks.push_back(
              Check{.folder = folder, .files = state.held.files, .skip = std::move(skip), .kind = Kind::FILES}
            );
          }
        };
        // Every root's, a nested one's too: its parents in an outer tree may be ignored there, unwatched.
        std::unordered_set<std::string> seen;
        const auto parentsOf = [&](const std::string & root) {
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
            if (state.isTop >= 0) {
              GitFileStamp top;
              top.present = state.isTop == 1;
              checks.push_back(
                Check{.path = watch_child_path(folder, ".git"), .folder = folder, .was = top, .kind = Kind::GIT}
              );
            }
            filesOf(folder, state);  // a top's own .gitignore too: its folder may lie where no walk goes
            if (state.isTop == 1) {
              break;  // the innermost top: no folder above it judges the root
            }
          }
        };
        for (const std::string & root : treeRoots) {
          parentsOf(root);
        }
        for (const auto & [root, found] : held) {
          if (!found.at.empty()) [[unlikely]] {
            parentsOf(found.at);
          }
        }
        for (const std::string & folder : this->unwatchedGitignores_) {
          const Folder & state = this->folderAt_(folder);
          if (state.isTop != 1) {
            filesOf(folder, state);
          }
        }
        for (const std::string & path : this->tops_) {
          const Folder & state = this->folderAt_(path);
          if (state.top == nullptr) {
            continue;
          }
          checks.push_back(Check{.path = state.top->work->top(), .folder = path, .kind = Kind::REAL});
          checks.push_back(
            Check{.folder = path, .place = state.top->place, .record = state.top->record, .kind = Kind::CONFIG}
          );
          if (seen.contains(path)) {
            continue;  // a root's parent, its files checked above
          }
          // A walk listed it and a root covers it now, no root's parent: an event reports its .gitignore, unless a walk
          // judged that ignored
          const bool watched = !state.topUnseen && !this->unwatchedGitignores_.contains(path) &&
            std::ranges::any_of(treeRoots, [&path](const std::string & root) {
              return watch_root_covers(root, path);
            });
          filesOf(path, state, watched ? watch_child_path(path, ".gitignore") : std::string());
        }
        for (auto it = this->shared_.begin(); it != this->shared_.end();) {
          // Its readers still: tops whose files read it (the same rules; none read alike when it gave none)
          std::erase_if(it->second.tops, [&](const std::string & top) {
            const auto found = this->folders_.find(top);
            return found == this->folders_.end() || found->second.isTop != 1 || found->second.held.files == nullptr ||
              found->second.held.files->excludesFile != it->second.read.rules;
          });
          if (it->second.tops.empty()) {
            it = this->shared_.erase(it);
            continue;
          }
          checks.push_back(Check{.path = it->first, .was = it->second.stamp, .kind = Kind::EXCLUDES});
          ++it;
        }
      }
      const GitRootTrees::Held moved = this->rootTops_.moved(held);
      std::vector<const Check *> changed;
      for (const Check & check : checks) {
        bool same = true;
        if (check.kind == Kind::GIT) {
          same = git_exists_(check.path) == check.was.present;
        } else if (check.kind == Kind::FILES) {
          same = check.files->reads.same(check.skip);
        } else if (check.kind == Kind::EXCLUDES) {
          same = check.was.holds(git_stamp_(check.path, false));
        } else if (check.kind == Kind::REAL) {
          same = GitWorkTree::realOf(check.folder) == check.path;
        } else {
          // A file that did not open, for want of descriptors perhaps, is asked for again until it does
          same = !check.record->entries.unread && check.place != nullptr && check.place->same() &&
            check.record->reads.sameFiles();
        }
        if (!same) [[unlikely]] {
          changed.push_back(&check);
        }
      }
      if (changed.empty() && moved.empty()) [[likely]] {
        return false;
      }
      const std::scoped_lock lk(this->mu_);
      bool any = this->applyMovedLocked_(moved, treeRoots);
      for (const Check * check : changed) {
        if (check->kind == Kind::EXCLUDES) {
          if (const auto it = this->shared_.find(check->path); it != this->shared_.end()) {
            for (const std::string & top : it->second.tops) {  // each read again with the file
              this->drop_(top, governed);
            }
            this->shared_.erase(it);
            any = true;
          }
          continue;
        }
        const auto it = this->folders_.find(check->folder);
        if (check->kind == Kind::GIT) {
          if ((it->second.isTop == 1) != check->was.present) {
            continue;  // seen since
          }
          this->setTop_(it->second, check->folder, !check->was.present);
          this->governs_(check->folder, governed);
        } else if (check->kind == Kind::CONFIG) {
          if (it->second.top == nullptr) {
            continue;  // read again since, or no top any more
          }
          // Git writes its config for much (a branch's upstream, a remote): what the rules read may be the same.
          auto now = std::make_unique<WatchTop>(check->folder, *this, check->record.get());
          const bool same = now->ruledAs(*it->second.top);
          it->second.top = std::move(now);
          if (same) {
            continue;
          }
          this->drop_(check->folder, governed);
        } else {
          this->drop_(check->folder, governed);
        }
        any = true;
      }
      if (any) {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return any;
    }

    /** The counts of the bytes kept here and by each top's work tree and config, which JS is told of; none while
     * another thread has the lock, which it may hold over a disk read. */
    std::vector<std::shared_ptr<std::atomic<int64_t>>> keptBytes() {
      std::vector<std::shared_ptr<std::atomic<int64_t>>> kept;
      const std::unique_lock lk(this->mu_, std::try_to_lock);
      if (lk.owns_lock()) [[likely]] {
        kept.reserve((2 * this->tops_.size()) + 1);
        kept.push_back(this->held_);
        for (const std::string & path : this->tops_) {
          if (const auto it = this->folders_.find(path); it != this->folders_.end() && it->second.top != nullptr) {
            kept.push_back(it->second.top->work->held);
            kept.push_back(it->second.top->shared->held);
          }
        }
      }
      return kept;
    }

   private:
    /** A top's config and work tree, which it shares with the repositories on it, and the rules read by both. */
    struct WatchTop : NonCopyable {
      std::string top;
      std::string commonDir;
      std::shared_ptr<const GitReads> place;  // what tells its git directories: `.git`, commondir; null: ask again
      std::shared_ptr<GitSharedConfig> shared;
      std::shared_ptr<const GitConfigRecord> record;  // shared's, or read alike for this top alone
      std::shared_ptr<GitWorkTree> work;
      GitIgnoreRules rules;

      /** `moved`: the record of the read before, no longer the disk's. */
      WatchTop(std::string at, GitWatchTrees & trees, const GitConfigRecord * moved = nullptr) :
        top(std::move(at)),
        work(trees.readTop_(*this, moved)),
        rules(
          trees.xdgGit_,
          this->top,
          this->commonDir,
          this->record->values,
          trees.held_,
          {},
          this->work->folders(this->work),
          &trees.shared_
        ) {}

      /** Whether the rules are `other`'s, as far as the git directory and the config decide them. */
      bool ruledAs(const WatchTop & other) const {
        const GitConfig & mine = this->record->values;
        const GitConfig & theirs = other.record->values;
        return this->work == other.work && this->commonDir == other.commonDir && mine.ignoreCase == theirs.ignoreCase &&
          mine.hasExcludesFile == theirs.hasExcludesFile && mine.excludesFile == theirs.excludesFile;
      }
    };

    /** folders_' hash, a path's view asked too. */
    struct PathHash {
      using is_transparent = void;
      size_t operator()(std::string_view path) const noexcept { return std::hash<std::string_view>{}(path); }
    };

    struct Folder {
      int8_t isTop = -1;  // -1 not known yet
      bool topUnseen = false;  // a top only a lookup's stat found: the backends' walks judged it no top
      std::unique_ptr<WatchTop> top;  // a top's, made when first needed
      GitHeldFiles held;  // what the folder says (a top's files for a top), read by its top's rules
      bool dropped = false;  // held was let go of, and is not read again yet (forget_, filled_)
      std::string at;  // of a root: where a link led it as what it and the folders below say was read (compareLed_)
    };

    /** `folder`'s, made when first asked. */
    Folder & folderAt_(const std::string & folder) {
      const auto [it, added] = this->folders_.try_emplace(folder);
      if (added) {
        this->held_->fetch_add(
          static_cast<int64_t>(sizeof(*it) + (3 * sizeof(void *)) + it->first.capacity()), std::memory_order_relaxed
        );
      }
      return it->second;
    }

    /** The one that lets go of what a folder says, and renews `id()` for it: the next read tells of itself (filled_),
     * as what changed till then is compared with nothing. */
    void forget_(Folder & state) {
      if (state.held.files != nullptr) {
        state.dropped = true;
        this->id_.store(nextId_(), std::memory_order_release);
      }
      state.held = {};
    }

    /** `folder`, whose rules moved, to `governed`, and the roots links lead there: their paths do not tell. */
    void governs_(const std::string & folder, std::vector<std::string> & governed) const {
      governed.push_back(folder);
      this->rootTops_.linkedBelow(folder, governed);
    }

    /** Forgets what `folder` says, an ignore file of its changed, and all its work tree says where the top leads
     *  elsewhere now; tells the repositories there. The folders to judge again, to `governed`. */
    void drop_(const std::string & folder, std::vector<std::string> & governed) {
      this->governs_(folder, governed);
      if (const auto it = this->folders_.find(folder); it != this->folders_.end()) {
        forget_(it->second);
      }
      std::string way = folder;
      bool linked = false;
      for (size_t length = way.size(); length != 0; length = watch_parent_folder_len({way.data(), length})) {
        const auto it = this->folders_.find(std::string_view(way).substr(0, length));
        if (it == this->folders_.end() || it->second.isTop != 1) {
          const GitRootTrees::Found * found = linked ? nullptr : this->rootTops_.linked(way.substr(0, length));
          if (found != nullptr) [[unlikely]] {
            way.replace(0, length, found->at);  // on from where the link leads
            length = found->at.size();
            linked = true;
          }
          continue;
        }
        WatchTop * top = this->topOf_(it->first, it->second);
        if (GitWorkTree::realOf(top->top) != top->work->top()) [[unlikely]] {
          this->dropTree_(it->first);
          this->governs_(it->first, governed);
          top = this->topOf_(it->first, it->second);
        }
        top->work->folders(top->work)->changed(std::string_view(way).substr(length));
        return;
      }
    }

    /** `state`, in `top`'s work tree, was read: where it had been dropped or had failed to be read, tells the
     *  repositories there again, which may have asked before a change this read saw. */
    static void filled_(Folder & state, const WatchTop & top) {
      if (std::exchange(state.dropped, state.held.files->failed)) [[unlikely]] {
        top.work->folders(top.work)->recheck();
      }
    }

    /** The work tree judging a folder; of a root a link leads into it, the root's folder there and its own length. */
    struct Tree {
      WatchTop * top = nullptr;
      std::string at = {};
      size_t root = 0;
    };

    /** Adds the frames of `folder` (`state`), in `tree` below its top: GitIgnoreRules::folderFramesIn. */
    void folderFrames_(
      const Tree & tree,
      const std::string & folder,
      Folder & state,
      bool listed,
      std::vector<GitFrame> & out,
      bool walked = false
    ) {
      if (tree.at.empty()) [[likely]] {
        tree.top->rules.folderFramesIn(state.held, folder, folder, this->call_, listed, out, walked);
      } else {
        const std::string key = tree.at + folder.substr(tree.root);
        tree.top->rules.folderFramesIn(state.held, key, folder, this->call_, listed, out, walked);
      }
      filled_(state, *tree.top);
    }

    /** Forgets what `path` and the folders below it say, tops too: it leads elsewhere now, or its `.git` came or went.
     */
    void dropTree_(const std::string & path) {
      for (auto & [folder, below] : this->folders_) {
        if (watch_root_covers(path, folder)) {
          below.top = nullptr;
          forget_(below);
        }
      }
    }

    /** The one writer of `isTop` but for a folder let go of (letGo_): a change drops what the top's git directory gave
     *  and renews `id()`. Whether the backends' view changed: a known state, or a top a lookup (`lazy`) found before
     * any backend saw it. */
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
      if (was < 0) {
        state.top = nullptr;  // what a top's git directory gave: read again when next needed
        forget_(state);
      } else {
        this->dropTree_(folder);  // the folders below too: what they say was read for the work tree before
      }
      if (top) {
        this->tops_.insert(folder);
      } else if (was == 1) {
        this->tops_.erase(folder);
      }
      if (was >= 0 || top) {  // at a first sighting, an answer found before any backend saw this `.git`
        for (const std::string & root : this->rootTops_.dropBelow(folder, top)) {
          this->noteMoved_(root);
        }
      }
      if (was < 0) {
        return false;  // a first sighting: listed tells a walk's (noteFound_); a lookup's cannot tell its age
      }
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

    /** The top `path[0, topLen)`'s, made when first asked; null where it is no top now. */
    WatchTop * topOf_(std::string_view path, size_t topLen) {
      if (topLen == 0) {
        return nullptr;
      }
      const auto it = this->folders_.find(path.substr(0, topLen));
      return it != this->folders_.end() ? this->topOf_(it->first, it->second) : nullptr;
    }

    /** The top `folder`'s (`state`), made when first asked; null where it is no top now. */
    WatchTop * topOf_(const std::string & folder, Folder & state) {
      if (state.isTop != 1) {
        return nullptr;
      }
      if (!state.top) {
        state.top = std::make_unique<WatchTop>(folder, *this);
      }
      return state.top.get();
    }

    /** Adds the top `top`'s frames, lowest first: core.excludesFile, info/exclude (pushed even when empty: it marks the
     *  folders below as in a work tree), its `.gitignore`. Its record; null where it is no top now. */
    WatchTop * topFrames_(const std::string & top, Folder & state, std::vector<GitFrame> & out) {
      WatchTop * held = this->topOf_(top, state);
      if (held != nullptr) {
        held->rules.topFramesIn(state.held, this->call_, out);
        filled_(state, *held);
      }
      return held;
    }

    /** Finds `top`'s config, read as a repository's: its values stand where git fails on it too, as a watcher has no
     *  other answer. Its work tree. */
    std::shared_ptr<GitWorkTree> readTop_(WatchTop & top, const GitConfigRecord * moved) {
      const uint64_t broken = git_broken_reads_;
      if (this->system_ == nullptr) [[unlikely]] {
        // At the first top read: not the JS thread making the watcher
        this->system_ = std::make_shared<const GitSystemFiles>(git_system_files_(this->env_));
      }
      auto place = std::make_shared<GitReads>();
      std::string gitDir;
      git_top_dirs_(top.top, *place, gitDir, top.commonDir);
      // Which folders the names lead to, a link on their way turned: a commondir's own stamp tells it of gitDir's
      if (top.commonDir == gitDir && gitDir != watch_child_path(top.top, ".git")) {
        place->entry(gitDir);
      } else if (!git_common_above_(top.commonDir, gitDir)) {
        place->entry(top.commonDir);
      }
      top.place = std::move(place);
      const GitConfigStart start{.workTree = [&top](GitReads & asked) {
        return asked.real(top.top);
      }};
      top.shared = GitSharedConfig::of(GitSharedConfig::dirsOf(gitDir, top.commonDir, false), this->env_);
      top.record = top.shared->current(start, this->system_, gitDir, top.commonDir, GitReadOrder::NONE, moved);
      if (broken != git_broken_reads_) [[unlikely]] {
        top.place = nullptr;
        this->system_ = nullptr;
      }
      return GitWorkTree::of(top.shared->dirs.gitDir, top.top);
    }

    /** `folder`'s state, whether it holds `.git` asked of the disk when not known yet. */
    Folder & folderLocked_(const std::string & folder) {
      Folder & state = this->folderAt_(folder);
      if (!state.at.empty()) [[unlikely]] {
        this->compareLed_(state, folder);
      }
      if (state.isTop >= 0) [[likely]] {
        return state;
      }
      const bool hasGit = git_exists_(watch_child_path(folder, ".git"));
      // A folder above renamed hides it: asked for again when next needed.
      if (hasGit || git_exists_(folder)) {
        this->setTop_(state, folder, hasGit, true);
      }
      return state;
    }

    /** Forget each of `moved` still held as it was, noted as a `.git` flip: its files changed work tree, judged again
     *  (takeMovedTops), and what only its link had read above it (letGo_). Whether any was. */
    bool applyMovedLocked_(const GitRootTrees::Held & moved, const std::vector<std::string> & roots) {
      bool any = false;
      for (const auto & [root, found] : moved) {
        if (this->rootTops_.forget(root, found)) {
          this->noteMoved_(root);
          any = true;
        }
      }
      this->letGo_(moved, roots);
      return any;
    }

    /** GitRootTrees::hold, with what was read where a link led a root watched no more forgotten: above it (letGo_) and
     *  below (compareLed_). */
    GitRootTrees::Held hold_(const std::vector<std::string> & roots) {
      GitRootTrees::Held dropped;
      GitRootTrees::Held held = this->rootTops_.hold(roots, &dropped);
      this->letGo_(dropped, roots);
      for (const auto & [root, found] : dropped) {
        const auto it = this->folders_.find(root);
        if (it != this->folders_.end()) {
          this->compareLed_(it->second, root);
        }
      }
      return held;
    }

    /** Forgets what only the links of `dropped`, answers held no more, had read above where each led, up to its top,
     * but the folders `roots`, the watched ones, still need. No check reads them: asked anew when next needed. */
    void letGo_(const GitRootTrees::Held & dropped, const std::vector<std::string> & roots) {
      for (const auto & [root, found] : dropped) {
        for (size_t end = watch_parent_folder_len(found.at); !found.top.empty() && end >= found.top.size();
             end = watch_parent_folder_len({found.at.data(), end})) {
          const std::string folder(found.at, 0, end);
          if (!this->rootTops_.needed(folder, roots)) {
            Folder & state = this->folderAt_(folder);
            state.isTop = -1;
            state.top = nullptr;
            forget_(state);
            this->tops_.erase(folder);
          }
        }
      }
    }

    /** Forgets what `folder` and those below say where it was read led elsewhere than the answer held for it, a root,
     *  leads now; no such root, no link. */
    void compareLed_(Folder & state, const std::string & folder) {
      const GitRootTrees::Found * found = this->rootTops_.linked(folder);
      const std::string_view at = found != nullptr ? std::string_view(found->at) : std::string_view();
      if (state.at != at) [[unlikely]] {
        this->dropTree_(folder);
        state.at = at;
      }
    }

    /** The frames of the folders down to `path[0, len)` from the innermost top git started in the root
     *  `path[0, stopLen)` finds, at or above it (a nested top below it starts its own frames, tagged with its own top);
     *  the root may lie below `len`, a walk's start's. The innermost top's work tree; its `top` null: no frames. */
    Tree chainLocked_(const char * path, size_t len, size_t stopLen, std::vector<GitFrame> & out) {
      std::vector<std::pair<size_t, Folder *>>
        ends;  // the folders from `path` up to its work tree's top, kept in place
      std::string folder;
      size_t topLen = std::string::npos;  // at or above the root: its work tree's top's (rootTops_), 0 none
      for (size_t end = len;;) {
        folder.assign(path, end);
        if (end <= stopLen && topLen == std::string::npos) {
          const GitRootTrees::Found & found = this->rootTops_.of(end == stopLen ? folder : std::string(path, stopLen));
          if (!found.at.empty()) [[unlikely]] {
            const std::string root(path, stopLen);
            this->compareLed_(this->folderAt_(root), root);
            Tree tree = this->linkedFrames_(GitRootTrees::Found(found), stopLen, out);
            if (tree.top != nullptr && len >= stopLen) {
              ends.emplace_back(stopLen, &this->folderLocked_(folder));
              this->framesDown_(tree, path, ends, ends.size(), out);
            }
            return tree;
          }
          topLen = found.top.size();
        }
        if (topLen != std::string::npos && (topLen == 0 || end < topLen)) {
          return {};  // no work tree holds the root (or the walk's start is its top): only those nested below it
        }
        Folder & state = this->folderLocked_(folder);
        ends.emplace_back(end, &state);
        if (topLen != std::string::npos ? end == topLen : state.isTop == 1) {
          if (state.isTop != 1) {
            this->setTop_(state, folder, true, true);  // rootTops_ found its `.git` on disk before any event told it
          }
          break;
        }
        const size_t parent = watch_parent_folder_len(folder);
        if (parent == 0) {
          return {};  // no work tree holds the path
        }
        end = parent;
      }
      // ends.back() is the top the loop stopped at: rootTops_' answer at or above the root, else the innermost
      // isTop == 1, a stale one between not git's
      folder.assign(path, ends.back().first);
      Tree tree{.top = this->topFrames_(folder, *ends.back().second, out)};
      if (tree.top != nullptr) [[likely]] {
        this->framesDown_(tree, path, ends, ends.size() - 1, out);
      }
      return tree;
    }

    /** Adds the frames of the first `count` of `ends`, folders of `path` from the deepest up, in `tree`. */
    void framesDown_(
      const Tree & tree,
      const char * path,
      const std::vector<std::pair<size_t, Folder *>> & ends,
      size_t count,
      std::vector<GitFrame> & out
    ) {
      std::string folder;
      for (size_t k = count; k-- > 0;) {
        folder.assign(path, ends[k].first);
        this->folderFrames_(tree, folder, *ends[k].second, true, out);
      }
    }

    /** Adds the frames of the folders from the top down to the one above `found.at`, where a link leads the root
     *  `rootLen` long: a line holding a `/` judges a path below the root by its way from there. */
    Tree linkedFrames_(const GitRootTrees::Found & found, size_t rootLen, std::vector<GitFrame> & out) {
      if (found.top.empty()) {
        return {};
      }
      Folder & state = this->folderAt_(found.top);
      if (state.isTop != 1) {
        this->setTop_(state, found.top, true, true);  // rootTops_ found its `.git` on disk
      }
      Tree tree{.top = this->topFrames_(found.top, state, out)};
      for (size_t end = found.at.find('/', watch_below_len(found.top)); end != std::string::npos && tree.top != nullptr;
           end = found.at.find('/', end + 1)) {
        const std::string folder(found.at, 0, end);
        this->folderFrames_(tree, folder, this->folderAt_(folder), true, out);
      }
      for (GitFrame & frame : out) {
        if (frame.rules && frame.rules->hasAnchored) {
          frame.rules = std::make_shared<LedIgnoreRules>(frame.rules, found.at.substr(frame.base) + '/');
          frame.led = true;
        }
        frame.base = static_cast<uint32_t>(rootLen + 1);
        frame.top = static_cast<uint32_t>(rootLen);
      }
      tree.at = found.at;
      tree.root = rootLen;
      return tree;
    }

    static uint64_t nextId_() noexcept {
      static std::atomic<uint64_t> next{1};
      return next.fetch_add(1, std::memory_order_relaxed);
    }

    std::atomic<uint64_t> id_{nextId_()};
    GitRootTrees rootTops_;  // the work tree git finds for each root, under mu_
    const GitEnv env_;
    const std::string xdgGit_;  // XDG git/ (else HOME's .config/git), from env_: the stores refer to it
    std::shared_ptr<const GitSystemFiles> system_;  // under mu_: env_'s, found at the first top read
    // About the heap bytes of folders_, of the records in it that no work tree counts and of shared_'s rules
    const std::shared_ptr<std::atomic<int64_t>> held_ = std::make_shared<std::atomic<int64_t>>(0);
    std::mutex mu_;
    GitIgnoreCall call_;  // under mu_: the stores' call, one per lookup, by which they read again what failed
    GitSharedRules shared_;  // under mu_: the excludes files several tops name, read once; the stores refer to it
    std::unordered_map<std::string, Folder, PathHash, std::equal_to<>> folders_;
    std::set<std::string, std::less<>>
      tops_;  // the folders whose isTop is 1, in order: a walk's start finds those below it
    std::vector<std::string> movedTops_;  // the folders whose isTop flipped since takeMovedTops, once each
    std::vector<std::string> foundTops_;  // the tops a backend first saw since takeMovedTops, once each
    std::shared_ptr<const std::vector<std::string>> baselineBefore_;  // a baseline runs: the roots watched before
    std::atomic<bool> topsMoved_{false};  // movedTops_ or foundTops_ is not empty
    std::set<std::string> unwatchedGitignores_;  // folders whose `.gitignore` a walk judged ignored
  };

}  // namespace fast_fs_hash

#endif
