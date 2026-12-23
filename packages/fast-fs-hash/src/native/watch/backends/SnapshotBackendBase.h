#ifndef _FAST_FS_HASH_WATCH_SNAPSHOT_BACKEND_BASE_H
#define _FAST_FS_HASH_WATCH_SNAPSHOT_BACKEND_BASE_H

/**
 * Shared base for the snapshot-style OS backends (FSEvents / inotify / kqueue / Win32).
 *
 * Each of these keeps an abs-path → FileMeta "known" set as the baseline that
 * per-event classification meta-gates against, diffs it across a target change,
 * and recovers dropped events by re-scanning + diffing it. In files mode it holds
 * only members. kqueue fills it from its fd-per-node walk instead of `baselineKnown_`.
 */

#include "io/file-stamp.h"
#include "watch/WatchSnapshotFormat.h"
#include "watch/backends/WatchBackendBase.h"
#include "watch/watch-classify.h"
#include "watch/watch-walk.h"

#ifndef _WIN32
#  include <sys/stat.h>
#endif
#ifdef __APPLE__
#  include <fcntl.h>
#  include <sys/param.h>  // MAXPATHLEN
#  include <unistd.h>
#  include <cerrno>
#endif
#if defined(__APPLE__) || defined(__FreeBSD__)
#  include <sys/param.h>
#  include <sys/mount.h>  // getfsstat
#elif defined(__linux__)
#  include <fcntl.h>
#  include <poll.h>
#  include <unistd.h>
#endif

#include <algorithm>
#include <climits>  // IWYU pragma: keep (PATH_MAX)
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iterator>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** `path`'s realpath into `out` (empty, and false, when it does not resolve), one spelling per object: on macOS a
   *  firmlink's long spelling (under /System/Volumes/Data), which realpath keeps, becomes the one FSEvents reports;
   *  on Windows the final path of what it opens (links and junctions followed), with `/` separators. */
  inline bool watch_realpath(const char * path, std::string & out) {
#ifdef _WIN32
    out.clear();
    const HANDLE h = ::CreateFileW(
      fsh_win_file_path(path).c_str(),
      0,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    std::wstring w(::GetFinalPathNameByHandleW(h, nullptr, 0, FILE_NAME_NORMALIZED), L'\0');
    const DWORD n =
      w.empty() ? 0 : ::GetFinalPathNameByHandleW(h, &w[0], static_cast<DWORD>(w.size()), FILE_NAME_NORMALIZED);
    ::CloseHandle(h);
    if (n == 0 || n >= w.size()) {
      return false;
    }
    w.resize(n);
    if (w.compare(0, 8, L"\\\\?\\UNC\\") == 0) {
      w.replace(0, 8, L"\\\\");  // \\?\UNC\server\share → \\server\share
    } else if (w.compare(0, 4, L"\\\\?\\") == 0) {
      w.erase(0, 4);
    }
    out = poll_narrow_(w.data(), static_cast<int>(w.size()));
    std::replace(out.begin(), out.end(), '\\', '/');
    watch_native_path(out);  // a drive root's final path keeps its separator
    return !out.empty();
#else
    char resolved[PATH_MAX];
    if (::realpath(path, resolved) == nullptr) {
      out.clear();
      return false;
    }
    out.assign(resolved);
#  ifdef __APPLE__
    static constexpr char kDataVolume[] = "/System/Volumes/Data/";
    if (out.compare(0, sizeof(kDataVolume) - 1, kDataVolume) == 0) {
      // A folder's own path; a file's folder's, plus its name: a file's inode may have several names (hard links).
      size_t name = std::string::npos;
      int fd = ::open(out.c_str(), O_EVTONLY | O_DIRECTORY | O_CLOEXEC);
      if (fd < 0 && errno == ENOTDIR) {
        name = out.rfind('/');
        fd = ::open(out.substr(0, name).c_str(), O_EVTONLY | O_DIRECTORY | O_CLOEXEC);
      }
      if (fd >= 0) {
        char vnode[MAXPATHLEN];
        if (::fcntl(fd, F_GETPATH, vnode) == 0) {
          out.replace(0, name == std::string::npos ? out.size() : name, vnode);
        }
        ::close(fd);
      }
    }
#  endif
    return true;
#endif
  }

  /** Whether `path` is `prefix` or under it (a prefix ending in `/`, POSIX `/`, covers every path), as
   *  watch_root_covers judges it. */
  inline bool watch_path_under(const char * cpath, const std::string & prefix) noexcept {
    const size_t n = prefix.size();
    return ::strncmp(cpath, prefix.c_str(), n) == 0 &&
      (cpath[n] == '/' || cpath[n] == '\0' || (n != 0 && prefix.back() == '/'));
  }

  /** Whether `path` resolves to something, a link followed (as stat succeeding). */
  inline bool watch_resolves(const char * path) {
#ifdef _WIN32
    FileMeta m;
    return poll_stat_(path, true, m);
#else
    struct stat st;
    return ::stat(path, &st) == 0;
#endif
  }

  /** What is at a path by its own lstat, to tell later whether it left meanwhile. */
  struct WatchPlace {
    uint64_t ino = 0;  // 0: nothing there
    uint64_t changed = 0;  // its ctime
    bool link = false;
    bool entriesLast = false;  // a folder's last change was of its entries

    explicit WatchPlace(const std::string & path) {
#ifdef _WIN32
      FileMeta m;
      if (poll_stat_(path.c_str(), false, m)) {
        // No stat here tells a folder's rename: a folder is only there or not.
        this->ino = m.link ? m.ino : 1;
        this->changed = m.link ? m.mtime_ns : 0;
        this->link = m.link;
      }
#else
      struct stat st;
      if (::lstat(path.c_str(), &st) != 0) {
        return;
      }
#  ifdef __APPLE__
      const struct timespec ctime = st.st_ctimespec;
      const struct timespec mtime = st.st_mtimespec;
#  else
      const struct timespec ctime = st.st_ctim;
      const struct timespec mtime = st.st_mtim;
#  endif
      this->ino = static_cast<uint64_t>(st.st_ino);
      this->changed = (static_cast<uint64_t>(ctime.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(ctime.tv_nsec);
      this->link = S_ISLNK(st.st_mode);
      this->entriesLast = !this->link && mtime.tv_sec == ctime.tv_sec && mtime.tv_nsec == ctime.tv_nsec;
#endif
    }

    /** Whether this is another than `was`, or was renamed since: a rename moves only the ctime, while a change of a
     *  folder's entries sets its mtime too, to the same time, and hides a rename before it. Its mode, owner, flags,
     *  attributes or times set read as a rename too: one more walk. */
    bool renamedSince(const WatchPlace & was) const {
      return this->ino != was.ino || (this->changed != was.changed && !this->entriesLast);
    }
  };

  struct SnapshotBackendBase : WatchBackendBase {
    explicit SnapshotBackendBase(Watcher * watcher) noexcept : WatchBackendBase(watcher) {}

#ifdef __linux__
    ~SnapshotBackendBase() override {
      if (this->mountsFd_ >= 0) {
        ::close(this->mountsFd_);
      }
    }
#endif

    /** Every walk ends before its next folder, so a close() waits out one folder's listing, not a whole rescan on the
     *  backend's thread or queue. Never undone. */
    void cancelWalks() noexcept override { this->walksStopped_.store(true, std::memory_order_relaxed); }

    /** watch_walk_scope, ending at cancelWalks, a folder not found at its open asking its root (openAgain_). */
    WatchWalkScope walkScope_(const std::vector<std::string> & roots, const std::string & path) const {
      WatchWalkScope scope = watch_walk_scope(roots, path);
      scope.stop = &this->walksStopped_;
      scope.walked = this->walkedIds_;
      scope.openAgain = &this->openAgain_;
      return scope;
    }

    /** A folder a walk listed, then not found at its open: whether to open it again, its root back since (askRoot_).
     *  Skipped unasked, what it holds would be told deleted, or stay unknown, with nothing to walk it again. */
    const std::function<bool(const std::string &)> openAgain_ = [this](const std::string & folder) {
      return this->askRoot_(folder, true) == RootAnswer::Back;
    };

    std::atomic<bool> walksStopped_{false};
    WatchWalkedIds * walkedIds_ = nullptr;  // each root's identity as last walked (FSEvents)

    /** Roots are unchanged, so the OS subscription still stands — only the
     *  baseline needs to describe the new member set. The diff goes through the inbox,
     *  the route a backend-thread backend's own events take. */
    void onMembersChanged() override {
      std::vector<RawEvent> out;
      this->rebaselineMembers_(out);
      this->pushEvents_(out);
    }

    /** Re-baseline for the new member set; what changed under paths both sets watch goes to `out`. */
    void rebaselineMembers_(std::vector<RawEvent> & out) {
      WatchBaseline old = this->takeBaseline();
      this->refreshConfig_();
      this->baselineKnown_();
      this->diffKept_(old, out);
    }

    /** Whether a walk from `path` is a tree's: a tree root covers it and, with files listed, the tree reaches it (a
     *  member's folder inside an ignored one, or behind a link the tree does not follow, is listed, never walked). */
    bool treeWalks_(const std::string & path) {
      if (!watch_targets_cover(this->treeRoots_, nullptr, path)) {
        return false;
      }
      return !this->members_ ||
        watch_tree_reaches(
          this->ignoreOrEmpty(), this->follow_, *this->treeRoots_, path, true, [this](const std::string & entry) {
            return this->entryKind_(entry);
          }
        );
    }

    /** What the entry `path` is by itself. Not found by its path, its root is asked (askRoot_): read again when back,
     * so an entry Gone left its folder, or is below a root the next check walks again. */
    virtual WatchEntryKind entryKind_(const std::string & path) {
      const WatchEntryKind kind = watch_entry_kind(path);
      return kind == WatchEntryKind::Gone && this->askRoot_(path, false) == RootAnswer::Back ? watch_entry_kind(path)
                                                                                             : kind;
    }

    bool isLink_(const std::string & path) { return this->entryKind_(path) == WatchEntryKind::Link; }

    /** Whether a stat of `path` follows a link there as the walks do: when following, at a listed file, at a root
     *  but a listed file's folder that a tree lists as its file. */
    bool statFollows_(const std::string & path, bool listed) {
      if (this->follow_ || listed) {
        return true;
      }
      return this->isRoot_(path) && (std::ranges::binary_search(*this->treeRoots_, path) || !this->treeLists_(path));
    }

    /** Whether a tree walks `path`'s folder (a nested tree root too). */
    bool treeFile_(const std::string & path) {
      const size_t parentLen = watch_parent_folder_len(path);
      return parentLen != 0 && this->treeWalks_(path.substr(0, parentLen));
    }

    /** Whether a tree's walk lists the entry `path`: a tree root, or in a folder treeWalks_ holds for (the entry's own
     *  rules are the caller's). What every event filter asks of an unlisted path on a watcher holding both kinds. */
    bool treeLists_(const std::string & path) {
      const std::vector<std::string> & tree = *this->treeRoots_;
      return std::ranges::binary_search(tree, path) || this->treeFile_(path);
    }

    /** Whether a target change from `old` mixes the kinds: trees and listed files on either side, or files listed on
     * one side only. Its walk units and its members' entries then meet at shared paths, so every target is walked again
     *  and diffed by coverage (diffKept_), never per unit (rediffUnits_) or per member (rediffMembers_). */
    bool mixedChange_(const WatchBaseline & old) const {
      const bool oldBoth = old.members && old.treeRoots && !old.treeRoots->empty();
      const bool nowBoth = this->members_ && !this->treeRoots_->empty();
      return oldBoth || nowBoth || static_cast<bool>(old.members) != static_cast<bool>(this->members_);
    }

    /** On the thread meeting a barrier: the one writing known_ (the loop, FSEvents' work_, Win32's watcher thread). */
    void writeBaseline(const std::string & key, std::string & out) override {
      watch_snapshot_serialize(key, this->treeRoots_, this->members_, this->known_, out);
    }

    WatchBaseline takeBaseline() {
      return {
        .known = std::move(this->known_),
        .roots = this->roots_,
        .members = this->members_,
        .treeRoots = this->treeRoots_,
      };
    }

    WatchBaseline handOver() override {
      this->beginStop();
      std::vector<std::string> unsure = this->unsure_(0);
      WatchBaseline baseline = this->takeBaseline();
      baseline.unsure = std::move(unsure);
      return baseline;
    }

   protected:
    /** Each racy file record no event reaches (hearsWrites_) or whose tick is open past `heardTo`, the clock before the
     *  backend last read its events (0: none read): a write in it may be unread. */
    std::vector<std::string> unsure_(uint64_t heardTo) const {
      std::vector<std::string> unsure;
      for (const auto & [path, meta] : this->known_) {
        if (
          meta.racy && !meta.isDir &&
          (meta.mtime_ns + fsh_racy_tick(meta.mtime_ns) > heardTo || !this->hearsWrites_(path))
        ) [[unlikely]] {
          unsure.push_back(path);
        }
      }
      return unsure;
    }

    /** Whether a write to `file` from now on is an event the backend reads: none known by default. */
    virtual bool hearsWrites_(const std::string & /*file*/) const { return false; }

   public:
    /** Diff the new baseline against `old` over the paths both watch: a change whose
     *  event was unread at the rebuild is delivered, not absorbed; the rest is silent. */
    void diffKept_(WatchBaseline & old, std::vector<RawEvent> & out) {
      if (this->racy_) [[unlikely]] {
        this->racy_->judgeAll(old.known, this->known_, out);
      }
      watch_diff_kept(old, this->known_, this->ignoreOrEmpty(), this->follow_, this->treeRoots_, this->members_, out);
      if (this->racy_) [[unlikely]] {
        this->racy_->prune(this->known_);  // a path the rebuild dropped keeps no hash
      }
    }

    /** Each root's realpath into rootReal_, for the roots in place (empty when missing). */
    void resolveRootReal_() {
      this->rootReal_.clear();
      if (this->roots_) {
        this->rootReal_.reserve(this->roots_->size());
        for (const auto & root : *this->roots_) {
          watch_realpath(root.c_str(), this->rootReal_.emplace_back());
        }
      }
    }

    /** Whether `top`'s walk reaches its nested root `root`: no link between them, the realpaths agreeing, and no
     *  folder down to it ignored as that walk judges it. */
    static bool unit_reaches_(
      const IgnoreSet & ign,
      const std::vector<std::string> & roots,
      const std::string & top,
      const std::string & topReal,
      const std::string & root,
      const std::string & rootReal
    ) {
      if (
        topReal.empty() || rootReal.size() != topReal.size() + (root.size() - top.size()) ||
        !rootReal.starts_with(topReal) ||
        rootReal.compare(topReal.size(), std::string::npos, root, top.size(), std::string::npos) != 0
      ) {
        return false;
      }
      if (!ign.hasRules()) {
        return true;
      }
      IgnoreBases bases;
      watch_ignore_bases(roots, root.c_str(), root.size(), bases);
      std::vector<GitFrame> git;
      return ign.git
        ? !ign.git->prunedBelow(ign, root.c_str(), root.size(), top.size(), bases.at.data(), bases.at.size(), true, git)
        : !ign.prunedBelow(root.c_str(), root.size(), top.size(), bases.at.data(), bases.at.size(), nullptr, 0, true);
    }

    /** Path order: bytes compared with '/' lowest, so the paths under a folder follow it with nothing between. */
    static bool unit_path_less_(const std::string & lhs, const std::string & rhs) noexcept {
      const size_t n = lhs.size() < rhs.size() ? lhs.size() : rhs.size();
      size_t i = 0;
      while (i + 8 <= n && std::memcmp(lhs.data() + i, rhs.data() + i, 8) == 0) {
        i += 8;  // paths share long prefixes: skip them a word at a time
      }
      while (i < n && lhs[i] == rhs[i]) {
        ++i;
      }
      if (i == n) {
        return lhs.size() < rhs.size();
      }
      const unsigned char lhsChar = lhs[i] == '/' ? 0 : static_cast<unsigned char>(lhs[i]);
      const unsigned char rhsChar = rhs[i] == '/' ? 0 : static_cast<unsigned char>(rhs[i]);
      return lhsChar < rhsChar;
    }

    /** The prefix covering `path` among `prefixes`, none covering another, in path order; null when none. */
    static const std::string * unit_covering_(const std::vector<std::string> & prefixes, const std::string & path) {
      const auto it = std::ranges::upper_bound(prefixes, path, unit_path_less_);
      return it != prefixes.begin() && watch_root_covers(*(it - 1), path) ? &*(it - 1) : nullptr;
    }

    /** Which roots are walk units: a top (no root above it), or a nested root its top's walk does not reach.
     *  `keys` gets each unit as its root, realpath and top: a unit changes when any of the three does. With anchored
     *  rules or a depth every root is keyed: one added or dropped moves the verdicts under it. */
    static void walk_units_(
      const IgnoreSet & ign,
      const std::vector<std::string> & roots,
      const std::vector<std::string> & real,
      std::vector<char> & unit,
      std::unordered_set<std::string> & keys
    ) {
      const bool keyAll = ign.rootsMoveVerdicts();
      unit.assign(roots.size(), 0);
      std::vector<size_t> order(roots.size());
      for (size_t i = 0; i < order.size(); ++i) {
        order[i] = i;
      }
      std::ranges::sort(order, [&roots](size_t lhs, size_t rhs) {
        return unit_path_less_(roots[lhs], roots[rhs]);
      });
      size_t outer = 0;
      for (size_t k = 0; k < order.size(); ++k) {
        const size_t i = order[k];
        if (k == 0 || !watch_root_covers(roots[outer], roots[i])) {
          outer = i;  // in path order, a root's outermost covering root is the last top before it
        }
        if (outer == i || !unit_reaches_(ign, roots, roots[outer], real[outer], roots[i], real[i])) {
          unit[i] = 1;
        }
        if ((unit[i] != 0) || keyAll) {
          std::string key = roots[i];
          key += '\0';
          key += real[i];
          key += '\0';
          key += roots[outer];
          keys.insert(std::move(key));
        }
      }
    }

   protected:
    /** Stop watching everything under the prefixes `outer` (path order, none covering another), before
     *  rediffUnits_ or removeSubtree_ watches what is there now. A backend whose one subscription covers every
     *  root (FSEvents) holds nothing per path. */
    virtual void unwatchUnder_(const std::vector<std::string> & /*outer*/) {}

    /** Watch `path` (a root, or a folder its root's walk reaches) and scan it into `fresh`: whether it was watched. */
    virtual bool watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      return watch_scan_root(
        path, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, this->walkScope_(*this->roots_, path)
      );
    }

    /** `dir` is gone: a delete for each known_ entry at or under it, and its watches dropped. A watcher root below it
     *  is its own walk, which dir's may not reach (a link root): it is watched and walked again instead, reporting only
     *  what changed; so is `dir` itself when `rewatch`. What keepGone_ keeps stays known. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out, bool rewatch = false) {
      const std::string prefix = watch_below_prefix(dir);
      std::vector<std::string> below = this->rootsUnder_(prefix);
      if (rewatch) {
        below.insert(below.begin(), dir);  // walked last, after the roots below it
      }
      std::unordered_map<std::string, FileMeta> before;
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & knownPath = it->first;
        if (knownPath != dir && !knownPath.starts_with(prefix)) {
          ++it;
        } else if (std::ranges::any_of(below, [&knownPath](const std::string & root) {
                     return watch_root_covers(root, knownPath);
                   })) {
          before.insert(this->known_.extract(it++));
        } else {
          out.push_back(RawEvent{.path = knownPath, .type = WatchEventType::Delete, .isDir = it->second.isDir});
          it = this->known_.erase(it);
        }
      }
      this->unwatchUnder_({dir});
      if (below.empty()) {
        return;
      }
      std::unordered_map<std::string, FileMeta> fresh;
      RootsSeen seen;
      for (auto root = below.rbegin(); root != below.rend(); ++root) {  // each root before its ancestors
        if (!this->watchScan_(*root, fresh)) {
          this->w_->rootLost(*root);  // gone now: back before the next presence check, it is still watched again
          this->rootMissing_(*root, seen);
        }
      }
      this->adoptKeeping_(before, fresh, out, seen);
    }

    /** Watch `path`, a link a root's walk lists as a file (not following), and record its own lstat into `fresh`. A
     *  backend whose folder watch reports its entries holds nothing for it. */
    virtual void watchScanLink_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      FileMeta meta;
      if (poll_stat_file(path.c_str(), meta, false)) {
        fresh[path] = meta;
      }
    }

   public:
    /** Under each outermost changed walk unit (added, removed, its realpath or top moved, a root of `moved`), returned
     *  in path order, known_ takes the new roots' view, diffed as diffKept_ does (create/update where the old roots
     *  covered a path, delete where the new ones do); kept units untouched. `links`: the links met (FSEvents). */
    std::vector<std::string> rediffUnits_(
      const std::shared_ptr<const std::vector<std::string>> & oldRoots,
      const std::vector<std::string> & oldReal,
      std::vector<RawEvent> & out,
      const std::vector<std::string> * moved = nullptr,
      WalkLinks * links = nullptr
    ) {
      std::vector<char> newUnit;
      std::unordered_set<std::string> oldKeys;
      std::unordered_set<std::string> newKeys;
      const IgnoreSet & ign = this->ignoreOrEmpty();
      walk_units_(ign, *oldRoots, oldReal, newUnit, oldKeys);  // only the old keys are read: the next call refills it
      this->retargetGit_();
      walk_units_(ign, *this->roots_, this->rootReal_, newUnit, newKeys);
      std::vector<std::string> changed;
      for (const auto & k : oldKeys) {
        if (!newKeys.contains(k)) {
          changed.emplace_back(k.c_str());  // the root: the key up to its first NUL
        }
      }
      for (const auto & k : newKeys) {
        if (!oldKeys.contains(k)) {
          changed.emplace_back(k.c_str());
        }
      }
      if (moved != nullptr) {
        changed.insert(changed.end(), moved->begin(), moved->end());
      }
      if (links != nullptr) {
        // Following, a walk reaches the roots under it through links no realpath shows: a changed root is walked again
        // from the outermost root over it, old or new.
        for (auto & change : changed) {
          for (const auto * set : {oldRoots.get(), this->roots_.get()}) {
            for (const auto & root : *set) {
              if (root.size() < change.size() && watch_root_covers(root, change)) {
                change = root;
              }
            }
          }
        }
      }
      if (changed.empty()) {
        return {};
      }
      // In path order a changed root under another follows it: the last outermost one kept covers it, if any.
      std::ranges::sort(changed, unit_path_less_);
      std::vector<std::string> outer;
      bool anyOld = false;  // else no old root put an entry under any of them
      for (auto & change : changed) {
        if (!outer.empty() && watch_root_covers(outer.back(), change)) {
          continue;
        }
        for (size_t j = 0; j < oldRoots->size() && !anyOld; ++j) {
          anyOld = watch_root_covers((*oldRoots)[j], change) || watch_root_covers(change, (*oldRoots)[j]);
        }
        outer.push_back(std::move(change));
      }
      std::unordered_map<std::string, FileMeta> before;
      if (anyOld) {
        for (auto it = this->known_.begin(); it != this->known_.end();) {
          if (unit_covering_(outer, it->first) != nullptr) {
            before.insert(this->known_.extract(it++));
          } else {
            ++it;
          }
        }
        this->unwatchUnder_(outer);
      }
      const auto & roots = *this->roots_;
      std::unordered_map<std::string, FileMeta> fresh;
      const auto scan = [&](const std::string & path) {
        const auto read = [&] {
          return links == nullptr
            ? this->watchScan_(path, fresh)
            : watch_scan_root(
                path, ign, this->follow_, fresh, this->directories_, this->walkScope_(roots, path), false, links
              );
        };
        // What a root gone held is deleted below, as the caller knows it moved; back by the next check, it is walked.
        if (!read() && this->askRoot_(path, true) == RootAnswer::Back) {
          read();
        }
      };
      const auto realOf = [this](const std::string & path, std::string & real) {
        if (!watch_realpath(path.c_str(), real) && this->askRoot_(path, false) == RootAnswer::Back) {
          watch_realpath(path.c_str(), real);  // else its root is away, walked again at the next check
        }
      };
      for (const auto & prefix : outer) {
        std::string pReal;
        bool resolvedOnce = false;
        bool reached = false;
        for (size_t j = 0; j < roots.size() && !reached; ++j) {
          if (roots[j].size() >= prefix.size() || !watch_root_covers(roots[j], prefix)) {
            continue;
          }
          if (!resolvedOnce) {
            resolvedOnce = true;
            realOf(prefix, pReal);
          }
          reached = unit_reaches_(ign, roots, roots[j], this->rootReal_[j], prefix, pReal);
        }
        if (reached) {
          scan(prefix);
        } else if (
          resolvedOnce && links == nullptr && !this->follow_ && !std::ranges::binary_search(roots, prefix) &&
          this->isLink_(prefix) && !this->ignored_(prefix, false)
        ) {
          // A link no longer a root: a file of the walk reaching its folder, which does not follow it.
          const std::string parent(prefix, 0, watch_parent_folder_len(prefix));
          std::string parentReal;
          realOf(parent, parentReal);
          for (size_t j = 0; j < roots.size(); ++j) {
            if (
              watch_root_covers(roots[j], parent) &&
              unit_reaches_(ign, roots, roots[j], this->rootReal_[j], parent, parentReal)
            ) {
              this->watchScanLink_(prefix, fresh);
              break;
            }
          }
        }
      }
      for (size_t j = 0; j < roots.size(); ++j) {
        if ((newUnit[j] != 0) && (unit_covering_(outer, roots[j]) != nullptr)) {
          scan(roots[j]);
        }
      }
      if (this->racy_) [[unlikely]] {
        this->racy_->judgeAll(before, fresh, out);
      }
      for (const auto & kv : fresh) {
        const auto it = before.find(kv.first);
        if (it == before.end()) {
          if (watch_targets_cover(oldRoots, nullptr, kv.first)) {
            out.push_back(
              RawEvent{
                .path = kv.first,
                .type = WatchEventType::Create,
                .isDir = kv.second.isDir,
                .size = kv.second.size,
                .mtime_ns = kv.second.mtime_ns,
              }
            );
          }
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
      }
      for (const auto & kv : before) {
        if (fresh.contains(kv.first)) [[likely]] {
          continue;
        }
        if (watch_targets_cover(this->roots_, nullptr, kv.first)) {
          out.push_back(RawEvent{.path = kv.first, .type = WatchEventType::Delete, .isDir = kv.second.isDir});
        }
        if (this->racy_) [[unlikely]] {
          this->racy_->forget(kv.first);  // out of known_, reported or not
        }
      }
      this->known_.merge(fresh);
      return outer;
    }

    /** Whether an event at `path` is classified: where no tree lists it only a member is, as a non-member's entry
     *  would read as a create once setFiles() adds it. */
    bool classifiable_(const std::string & path) {
      return !this->members_ || this->members_->contains(path) || this->treeLists_(path);
    }

    /** Re-stat file `path` and classify it (classifyRead_); true when it is gone and not kept. */
    bool classifyFile_(const std::string & path, std::vector<RawEvent> & out, bool written = false) {
      return this->classifiable_(path) && this->classifyStat_(path, out, written);
    }

    /** classifyFile_ for a path known to be classifiable_. */
    bool classifyStat_(const std::string & path, std::vector<RawEvent> & out, bool written = false) {
      FileMeta meta;
      const auto read = [&] {
        return this->statWatchedFile_(path, meta);
      };
      return read() ? this->classifyRead_(path, meta, out, written)
                    : this->classifyGone_(path, meta, read, out, written);
    }

    /** classifyFile_ for a path that may be a folder: one reported only with `directories`. */
    bool classifyPath_(const std::string & path, std::vector<RawEvent> & out) {
      if (!this->directories_) {
        return this->classifyFile_(path, out);
      }
      if (!this->classifiable_(path)) {
        return false;
      }
      FileMeta meta;
      const auto read = [&] {
        return this->statWatchedPath_(path, meta);
      };
      return read() ? this->classifyRead_(path, meta, out) : this->classifyGone_(path, meta, read, out);
    }

    /** The per-path rule for `path` gone at `read`: its delete against `known_`, unless its root does not resolve (kept
     *  for the root check) or may be back only since: `read`, the caller's own, is then made again into `meta`, and
     * what it finds classified. True when gone and not kept. */
    template <typename Read>
    bool classifyGone_(
      const std::string & path,
      const FileMeta & meta,
      const Read & read,
      std::vector<RawEvent> & out,
      bool written = false
    ) {
      const auto known = this->known_.find(path);
      const bool isKnown = known != this->known_.end();
      const RootAnswer root = this->askEventRoot_(path, isKnown && known->second.isDir);
#ifdef __APPLE__
      this->hold_(path);
#endif
      if (root == RootAnswer::Gone) {
        return !isKnown;
      }
      if (root == RootAnswer::Back && read()) [[unlikely]] {
        return this->classifyRead_(path, meta, out, written);
      }
      if (!isKnown) {
        return true;
      }
      out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = known->second.isDir});
      this->known_.erase(known);
      if (this->racy_) [[unlikely]] {
        this->racy_->forget(path);
      }
      return true;
    }

    /** The one per-path rule: create/update of `path` against `known_` from a read that found it (`meta`, its
     * listedOnly set), gated by meta and `written` (watch_emit_present), a folder's only with `directories`. False: not
     * gone (classifyGone_). */
    bool classifyRead_(
      const std::string & path, const FileMeta & meta, std::vector<RawEvent> & out, bool written = false
    ) {
      if (this->racy_) [[unlikely]] {
        const auto known = this->known_.find(path);
        this->racy_->judge(path, known == this->known_.end() ? nullptr : &known->second, meta, out);
      }
      if (!meta.isDir) {
        watch_classify_meta(this->known_, path, true, meta, out, written);
      } else if (this->directories_) {
        watch_classify_dir_meta(this->known_, path, true, meta, out);
      } else {
        watch_classify_meta(this->known_, path, false, meta, out);  // a file became a folder: only its delete
      }
      return false;
    }

    /** Stat a file the backend watches, following a link where statFollows_ says. A listed file's meta is
     *  `listedOnly`, as its member stat's: no walk read it. */
    virtual bool statWatchedFile_(const std::string & path, FileMeta & meta) {
      const bool listed = this->isListedMember_(path);
      const bool found = poll_stat_file(path.c_str(), meta, this->statFollows_(path, listed));
      meta.listedOnly = listed;
      return found;
    }

    /** statWatchedFile_ for a path that may be a folder. */
    bool statWatchedPath_(const std::string & path, FileMeta & meta) {
      const bool listed = this->isListedMember_(path);
      const bool follow = this->statFollows_(path, listed);
      const bool found = poll_stat_dir(path.c_str(), meta, follow) || poll_stat_file(path.c_str(), meta, follow);
      meta.listedOnly = listed;
      return found;
    }

    /** Stat the watched set directly into `out` — the files-mode baseline.
     *  Enumerating the roots instead would be O(entries in the members' dirs),
     *  which is unbounded when a member happens to live in a directory holding
     *  thousands of files. `known_` holds only members in files mode: every classify
     *  and rescan skips non-members, so nothing else reaches delivery. */
    void scanMembers_(std::unordered_map<std::string, FileMeta> & out) const {
      for (const auto & member : *this->members_) {
        this->statMemberUnwalked_(member, out);
      }
    }

    /** A member into `out` as poll_stat_member reads it, unless a walk mapped it: that one keeps the walk's meta, but
     *  for a link the walk did not follow, which a listed member's stat follows. */
    void statMemberUnwalked_(const std::string & member, std::unordered_map<std::string, FileMeta> & out) const {
      const auto walked = out.find(member);
      if (walked != out.end() && !walked->second.link) [[likely]] {
        return;
      }
      FileMeta meta;
      if (poll_stat_member(member, this->directories_, meta)) {
        out[member] = meta;
      } else if (walked != out.end()) {
        out.erase(walked);  // a dangling member link, followed: nothing to report until it resolves
      }
    }

    /** Files mode, the members changed: added members baselined silently (the old members never covered them),
     *  removed ones forgotten. */
    void rediffMembers_(const std::unordered_set<std::string> & oldMembers) {
      for (const auto & member : *this->members_) {
        FileMeta meta;
        if (!oldMembers.contains(member) && poll_stat_member(member, this->directories_, meta)) {
          this->known_[member] = meta;
          if (this->racy_) [[unlikely]] {
            this->racy_->keep(member, meta);
          }
        }
      }
      for (const auto & member : oldMembers) {
        if (!this->members_->contains(member)) {
          this->known_.erase(member);
          if (this->racy_) [[unlikely]] {
            this->racy_->forget(member);
          }
        }
      }
    }

    /** GitWatchTrees::retarget, ahead of each walk for new roots. */
    void retargetGit_() {
      if (this->treeRoots_ && this->ignore_ && this->ignore_->git) {
        this->ignore_->git->retarget(*this->treeRoots_);
      }
    }

    /** Rebuild the baseline `known_` set (emits nothing); `links`: the links the walk followed or found dangling. */
    void baselineKnown_(WalkLinks * links = nullptr) {
      this->retargetGit_();
      this->known_.clear();
      std::vector<std::string> missing;
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        watch_scan_roots(
          *this->treeRoots_,
          this->ignoreOrEmpty(),
          this->follow_,
          this->known_,
          this->directories_,
          false,
          links,
          &this->walksStopped_,
          &missing,
          this->walkedIds_,
          &this->openAgain_
        );
      }
      for (const std::string & root : missing) {
        this->w_->rootAway(root);
      }
      if (this->members_) {
        this->scanMembers_(this->known_);
      }
    }

    /** A pass's answers by root (an index in roots_): whether it did not resolve. */
    using RootsSeen = std::vector<std::pair<size_t, bool>>;

    /** The index in roots_ of the innermost root holding the entry at `path`: one under it, or a folder root's own
     *  (`isDir`); a file root's own entry is its own event's. SIZE_MAX when none. */
    size_t holdingRoot_(const std::string & path, bool isDir) const {
      if (!this->roots_) {
        return SIZE_MAX;
      }
      const std::vector<std::string> & roots = *this->roots_;
      for (size_t end = path.size(); end != 0;) {  // path[0, end) and each folder above it, `/` included
        if (end != path.size() || isDir) {
          const auto it =
            std::ranges::lower_bound(roots, path, [end](const std::string & root, const std::string & key) {
              return root.compare(0, std::string::npos, key, 0, end) < 0;
            });
          if (it != roots.end() && it->compare(0, std::string::npos, path, 0, end) == 0) {
            return static_cast<size_t>(it - roots.begin());
          }
        }
        const size_t slash = end > 1 ? path.rfind('/', end - 1) : std::string::npos;
        if (slash == std::string::npos) {
          break;
        }
        end = slash == 0 ? 1 : slash;
      }
      return SIZE_MAX;
    }

    /** What a read finding nothing below a root learns of that root. Gone: it does not resolve. Back: it does at a stat
     *  made now, maybe only since that read, which its maker then makes again. Held: nothing new, as it was asked
     * earlier in the batch or pass, or no root holds the path. */
    enum class RootAnswer : uint8_t { Held, Back, Gone };

    /** Asks the root holding `path`'s entry (holdingRoot_): an entry an event's stat or walk finds gone below one Gone
     *  stays known, for the root check (each root twice a second and at each flush()) to report if the root is still
     *  gone or moved. `seen`: the pass's answers, each root stat'ed once, a walk's start among them. */
    RootAnswer askRoot_(const std::string & path, bool isDir, RootsSeen * seen = nullptr) {
      const size_t root = this->holdingRoot_(path, isDir);
      if (root == SIZE_MAX) {
        return RootAnswer::Held;
      }
      const auto known =
        seen != nullptr ? std::ranges::find(*seen, root, &std::pair<size_t, bool>::first) : RootsSeen::iterator();
      const bool asked = seen != nullptr && known != seen->end();
      const bool gone = asked ? known->second : !this->rootResolves_(root);
      if (seen != nullptr && !asked) {
        seen->emplace_back(root, gone);
      }
      if (gone) {
        this->keepRoot_((*this->roots_)[root]);
        return RootAnswer::Gone;
      }
      return asked ? RootAnswer::Held : RootAnswer::Back;
    }

    /** A pass's read found the known entry at `path` gone, `meta` its record: whether it stays known, its root Gone.
     *  A listed file is read again (readMember_) below a root that resolves, as all the pass's reads came before that
     *  answer: its change into `out`, its new record into `meta`. */
    bool keepGone_(const std::string & path, FileMeta & meta, std::vector<RawEvent> & out, RootsSeen & seen) {
      if (this->askRoot_(path, meta.isDir, &seen) == RootAnswer::Gone) {
        return true;
      }
      if (!this->isListedMember_(path)) {
        return false;
      }
      std::unordered_map<std::string, FileMeta> found;
      this->readMember_(path, found);
      const auto now = found.find(path);
      if (now == found.end()) {
        return false;
      }
      if (this->racy_) [[unlikely]] {
        this->racy_->judge(path, &meta, now->second, out);
      }
      watch_emit_present(path, meta, now->second, out);
      meta = now->second;
      return true;
    }

    /** Listed file `member` into `out` as a walk reads it, with the watch the backend's walk makes for one: none by
     *  default. */
    virtual void readMember_(const std::string & member, std::unordered_map<std::string, FileMeta> & out) {
      this->statMemberUnwalked_(member, out);
    }

    /** The roots a read found not resolving, or may have (keepMoved_), walked again and diffed where they resolve at
     * this check: one back unchanged moved nothing the presence check sees. One still gone is the presence check's
     * (rootAway). On the backend's thread, at its resolutions. */
    void rewalkKeptRoots_(std::vector<RawEvent> & out) {
      if (!this->askedRoots_.empty()) [[unlikely]] {
        this->keepMoved_();
      }
      if (this->keptRoots_.empty()) [[likely]] {
        return;
      }
      std::vector<std::string> back;
      back.swap(this->keptRoots_);  // the walk below may record a root gone again
      std::erase_if(back, [this](const std::string & root) {
        this->rootPaths_.erase(root);  // read again at its next answer
        if (!this->isRoot_(root)) {
          return true;  // a retarget's
        }
        const bool gone = !watch_resolves(root.c_str());
        if (gone) {
          this->w_->rootAway(root);
          if (this->walkedIds_ != nullptr) {
            this->walkedIds_->note(root, 0, 0);  // back at the same identity it is walked all the same
          }
        }
        return gone;
      });
      if (!back.empty()) {
        this->refilter_(outermost_(back), out);
      }
    }

    /** A rebuild's `read` of root `root`, whether it found it; back only since, it is read again, once. Still not
     *  resolving, the next check moves it (rootAway): one that resolves and cannot be read would move at every check.
     */
    template <typename Read>
    void readRoot_(const std::string & root, const Read & read) {
      if (read()) [[likely]] {
        return;
      }
      if (watch_resolves(root.c_str()) && (read() || watch_resolves(root.c_str()))) {
        return;
      }
      this->w_->rootAway(root);
    }

    /** `root` did not resolve at a read: rewalkKeptRoots_ walks it at the next check if it is back by then. */
    void keepRoot_(const std::string & root) {
      if (std::ranges::find(this->keptRoots_, root) == this->keptRoots_.end()) {
        this->keptRoots_.push_back(root);
      }
    }

    /** `dirs` reduced to those no other covers, in byte order (refilter_'s input). */
    static std::vector<std::string> outermost_(std::vector<std::string> & dirs) {
      std::ranges::sort(dirs, unit_path_less_);  // in path order a folder's subtree follows it
      std::vector<std::string> outer;
      for (std::string & dir : dirs) {
        if (outer.empty() || !watch_root_covers(outer.back(), dir)) {
          outer.push_back(std::move(dir));
        }
      }
      std::ranges::sort(outer);  // byte order, as the rescans' lookups take it
      return outer;
    }

    /** The entries of a linked root's path, as first read after a miss below it: the folders above it, then the root if
     *  a link (a folder's own move has its event). None for a root no link leads to. */
    struct RootPath {
      std::vector<std::pair<std::string, WatchPlace>> places;
      uint64_t askedAt = 0;  // the clock at the first answer since the last check, 0 with none
    };

    /** Whether the root at `index` resolves now, for the rest of the batch or pass. One a link leads to may leave after
     *  it and be back before the next check, no backend watching a link's folder nor those above it: that check
     * compares its path (keepMoved_). Where rootReal_ is not held, a root no link leads to has its path read once too.
     */
    bool rootResolves_(size_t index) {
      const std::string & root = (*this->roots_)[index];
      if (!watch_resolves(root.c_str())) {
        return false;
      }
      if (this->rootReal_.size() != this->roots_->size() || this->rootReal_[index] != root) {
        const auto [it, made] = this->rootPaths_.try_emplace(root);
        RootPath & on = it->second;
        if (made) {
          const bool share = root.starts_with("//");
          bool there = !share;  // a share's server and name may have no stat: not recorded until an entry is found
          bool linked = false;
          for (size_t end = share ? 1 : 0; end != std::string::npos;) {
            end = root.find('/', end + 1);
            std::string path(root, 0, end);
            const WatchPlace place(path);
            there = there || place.ino != 0;
            if (!there) {
              continue;
            }
            linked = linked || place.link || place.ino == 0;  // gone since the stat above: another once back
            if (end != std::string::npos || place.link || place.ino == 0) {
              on.places.emplace_back(std::move(path), place);
            }
          }
          if (!linked) {
            on.places.clear();
          }
        }
        if (!on.places.empty() && on.askedAt == 0) {
          on.askedAt = fsh_clock_ns();
          this->askedRoots_.push_back(root);
        }
      }
      return true;
    }

    /** Whether an entry of `on` left since its root's answer, its places read again. A rename its folder's entries hide
     *  changed the folder above too: both changed since the answer count as one, at worst a walk for nothing. Not told
     *  so: the path's first folder and the first below a link, the folder above those not being recorded. */
    static bool pathMoved_(RootPath & on) {
      bool moved = false;
      bool aboveChanged = false;
      for (auto & [path, was] : on.places) {
        const WatchPlace now(path);
        const bool changed = now.changed + fsh_racy_tick(now.changed) > on.askedAt;
        moved = moved || now.renamedSince(was) || (changed && aboveChanged);
        aboveChanged = changed;
        was = now;
      }
      return moved;
    }

    /** Each root rootResolves_ answered for since the last check whose path moved since is kept (keepRoot_), as a read
     *  may have met it away. */
    void keepMoved_() {
      for (const std::string & root : std::exchange(this->askedRoots_, {})) {
        RootPath & on = this->rootPaths_[root];
        if (pathMoved_(on)) [[unlikely]] {
          this->keepRoot_(root);
        }
        on.askedAt = 0;
      }
    }

    /** The core's configuration again, at every target or presence change: the paths kept for the next check stay, but
     * a dropped root's; the others are read again at their next answer. */
    void refreshConfig_() {
      WatchBackendBase::refreshConfig_();
      std::erase_if(this->rootPaths_, [this](const auto & on) {
        return on.second.askedAt == 0 || !this->isRoot_(on.first);
      });
      std::erase_if(this->askedRoots_, [this](const std::string & root) {
        return !this->isRoot_(root);
      });
    }

#ifdef __APPLE__
    /** Tests only (FAST_FS_HASH_TEST_HOLD, a path's start): `path` read as gone and its root asked, a file named that
     *  start and `path`'s last name is renamed to `<file>.held`, and this waits until that is removed. */
    void hold_(const std::string & path) const {
      if (this->holdFile_.empty()) [[likely]] {
        return;
      }
      const std::string file = this->holdFile_ + path.substr(path.rfind('/') + 1);
      const std::string held = file + ".held";
      if (::rename(file.c_str(), held.c_str()) == 0) {
        while (::access(held.c_str(), F_OK) == 0 && !this->walksStopped_.load(std::memory_order_relaxed)) {
          ::usleep(1000);
        }
      }
    }
#endif

    /** askRoot_ for an event's own stat: a root found resolving is not stat'ed again until the batch's hand-off
     *  (rootResolves_). */
    RootAnswer askEventRoot_(const std::string & path, bool isDir) {
      const size_t root = this->holdingRoot_(path, isDir);
      if (root == SIZE_MAX || std::ranges::find(this->presentRoots_, root) != this->presentRoots_.end()) {
        return RootAnswer::Held;
      }
      if (!this->rootResolves_(root)) {
        this->keepRoot_((*this->roots_)[root]);
        return RootAnswer::Gone;
      }
      this->presentRoots_.push_back(root);
      return RootAnswer::Back;
    }

    /** A walk found root `root` missing at its start: missing for the rest of the pass, though back before its diff. */
    void rootMissing_(const std::string & root, RootsSeen & seen) const {
      const auto it = std::ranges::lower_bound(*this->roots_, root);
      if (it != this->roots_->end() && *it == root) {
        seen.emplace_back(static_cast<size_t>(it - this->roots_->begin()), true);
      }
    }

    /** Re-scan, diff against `known_` into `out`, then adopt the fresh set —
     *  recovers events dropped by an OS overflow or a structural dir change. What it finds gone under a root that does
     *  not resolve stays known (askRoot_). */
    void rescanAllAndDiff_(std::vector<RawEvent> & out, WalkLinks * links = nullptr) {
      std::unordered_map<std::string, FileMeta> fresh;
      RootsSeen seen;
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        std::vector<std::string> missing;
        watch_scan_roots(
          *this->treeRoots_,
          this->ignoreOrEmpty(),
          this->follow_,
          fresh,
          this->directories_,
          false,
          links,
          &this->walksStopped_,
          &missing,
          this->walkedIds_,
          &this->openAgain_
        );
        for (const std::string & root : missing) {
          this->rootMissing_(root, seen);
          this->keepRoot_(root);  // one holding nothing known too: what came there since is in no event
        }
      }
      if (this->members_) {
        this->scanMembers_(fresh);
      }
      this->adoptKeeping_(std::exchange(this->known_, {}), fresh, out, seen);
    }

    /** `before` (taken out of known_) diffed to `fresh` into `out`, then `fresh` into known_ with what keepGone_ keeps:
     *  what a root not resolving held, a listed file found again (`seen`: the pass's answers). */
    void adoptKeeping_(
      const std::unordered_map<std::string, FileMeta> & before,
      std::unordered_map<std::string, FileMeta> & fresh,
      std::vector<RawEvent> & out,
      RootsSeen & seen
    ) {
      if (this->racy_) [[unlikely]] {
        this->racy_->judgeAll(before, fresh, out);
      }
      std::vector<std::pair<std::string, FileMeta>> kept;
      watch_diff_keeping(before, fresh, out, [&](const std::string & path, const FileMeta & meta) {
        FileMeta record = meta;
        if (!this->keepGone_(path, record, out, seen)) {
          return false;
        }
        kept.emplace_back(path, record);
        return true;
      });
      for (auto & entry : kept) {
        fresh.insert(std::move(entry));
      }
      if (this->known_.empty()) {
        this->known_ = std::move(fresh);
      } else {
        this->known_.merge(fresh);
      }
      if (this->racy_) [[unlikely]] {
        this->racy_->prune(this->known_);  // the paths the pass deleted keep no hash
      }
    }

    /** The watcher roots under `prefix` (a folder and its trailing '/'): sorted, they follow one another. */
    std::vector<std::string> rootsUnder_(const std::string & prefix) const {
      std::vector<std::string> under;
      if (this->roots_) {
        for (auto it = std::lower_bound(this->roots_->begin(), this->roots_->end(), prefix);
             it != this->roots_->end() && it->starts_with(prefix);
             ++it) {
          under.push_back(*it);
        }
      }
      return under;
    }

    /** Whether `path` is one of `dirs` (sorted) or under one: a compare per dir for a few, else a lookup per '/' in
     *  it, whatever the nesting of `dirs`. */
    static bool under_any_(const std::vector<std::string> & dirs, const std::string & path) {
      if (dirs.size() <= 4) {  // a batch's usual few: one compare each, as a prefix test
        return std::ranges::any_of(dirs, [&path](const std::string & dir) {
          return watch_root_covers(dir, path);
        });
      }
      for (size_t end = path.size(); end != 0;) {  // path[0, end) and each folder above it, `/` included
        const auto it = std::ranges::lower_bound(dirs, path, [end](const std::string & dir, const std::string & key) {
          return dir.compare(0, std::string::npos, key, 0, end) < 0;
        });
        if (it != dirs.end() && it->compare(0, std::string::npos, path, 0, end) == 0) {
          return true;
        }
        const size_t slash = end > 1 ? path.rfind('/', end - 1) : std::string::npos;
        if (slash == std::string::npos) {
          break;
        }
        end = slash == 0 ? 1 : slash;
      }
      return false;
    }

    /** Walk each of `dirs` under a tree root, and every tree root below one unless `ownTreeOnly`, into `fresh`; `links`
     *  as rescanSubtreesAndDiff_'s; each root walked whose start did not resolve into `seen` (rootMissing_). A
     *  member's folder outside the trees is no tree: its members are stat'ed instead. */
    void walkSubtrees_(
      const std::vector<std::string> & dirs,
      std::unordered_map<std::string, FileMeta> & fresh,
      WalkLinks * links,
      bool ownTreeOnly,
      RootsSeen & seen
    ) {
      const std::vector<std::string> & tree = *this->treeRoots_;
      std::vector<char> reached;  // the roots below a dir its walk entered
      for (const std::string & dir : dirs) {
        FileMeta here;
        const bool treeRoot = std::ranges::binary_search(tree, dir);
        const std::string prefix = ownTreeOnly ? std::string() : watch_below_prefix(dir);
        const auto below = ownTreeOnly ? tree.end() : std::ranges::lower_bound(tree, prefix);
        const bool rootsBelow = below != tree.end() && below->starts_with(prefix);
        WatchWalkScope scope = this->walkScope_(tree, dir);
        if (rootsBelow) [[unlikely]] {
          reached.assign(tree.size(), 0);
          scope.reached = &reached;
        }
        // A folder that became a link is what the walk meets: entered only under followSymlinks or as a root, else a
        // file the walk lists, a listed file's folder at it too.
        const auto read = [&] {
          if (
            this->treeWalks_(dir) &&
            (this->follow_ || treeRoot || this->isListedMember_(dir) || poll_stat_dir(dir.c_str(), here, false) ||
             (poll_stat_file(dir.c_str(), here, false) && !here.link))
          ) {
            return watch_scan_root(
              dir, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, scope, false, links, !treeRoot
            );
          }
          if (
            !this->follow_ && !treeRoot && poll_stat_file(dir.c_str(), here, false) && here.link &&
            this->treeLists_(dir)
          ) [[unlikely]] {
            fresh[dir] = here;
            return true;
          }
          return false;
        };
        if (!read()) {
          if (treeRoot) {
            this->rootMissing_(dir, seen);
            this->keepRoot_(dir);  // holding nothing known too: a Win32 overflow's rescan has no event for what came
          } else {
            const RootAnswer root = this->askRoot_(dir, true, &seen);
#ifdef __APPLE__
            this->hold_(dir);
#endif
            if (root == RootAnswer::Back) {
              read();
            }
          }
        }
        if (!rootsBelow) [[likely]] {
          continue;
        }
        // A root below `dir` that dir's walk did not enter (a link root, one inside an ignored folder) is its own walk.
        for (auto it = below; it != tree.end() && it->starts_with(prefix); ++it) {
          if (reached[static_cast<size_t>(it - tree.begin())] != 0) {
            continue;
          }
          if (!watch_scan_root(
                *it,
                this->ignoreOrEmpty(),
                this->follow_,
                fresh,
                this->directories_,
                this->walkScope_(tree, *it),
                false,
                links
              )) {
            this->rootMissing_(*it, seen);
          }
        }
      }
    }

    /** The tree roots strictly under `dirs` (sorted), sorted. */
    std::vector<std::string> treeRootsBelow_(const std::vector<std::string> & dirs) const {
      std::vector<std::string> below;
      const std::vector<std::string> & tree = *this->treeRoots_;
      for (const std::string & dir : dirs) {
        const std::string prefix = watch_below_prefix(dir);
        for (auto it = std::ranges::lower_bound(tree, prefix); it != tree.end() && it->starts_with(prefix); ++it) {
          below.push_back(*it);
        }
      }
      std::ranges::sort(below);  // a root under two nested dirs found twice
      below.erase(std::ranges::unique(below).begin(), below.end());
      return below;
    }

    /** Scoped {@link rescanAllAndDiff_}: the subtrees of `dirs` (sorted; trees and members) walked and their `known_`
     *  entries diffed in one pass, what a missing root held kept. `links`: the links the walks met, followed or
     *  dangling; `ownTreeOnly`: tree roots below them left to their own subscription and the root checks. */
    void rescanSubtreesAndDiff_(
      const std::vector<std::string> & dirs,
      std::vector<RawEvent> & out,
      WalkLinks * links = nullptr,
      bool ownTreeOnly = false
    ) {
      std::unordered_map<std::string, FileMeta> fresh;
      std::vector<std::string> below;  // ownTreeOnly: the tree roots under `dirs`, sorted
      RootsSeen seen;
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        this->walkSubtrees_(dirs, fresh, links, ownTreeOnly, seen);
        if (ownTreeOnly) {
          below = this->treeRootsBelow_(dirs);
        }
      }
      if (this->members_) {  // each member under them read as scanMembers_ reads it (a link followed)
        for (const std::string & member : *this->members_) {
          if (under_any_(dirs, member)) {
            this->statMemberUnwalked_(member, fresh);
          }
        }
      }
      if (this->racy_) [[unlikely]] {
        this->racy_->judgeAll(this->known_, fresh, out);
      }
      for (const auto & kv : fresh) {
        const auto it = this->known_.find(kv.first);
        if (it == this->known_.end()) {
          out.push_back(
            RawEvent{
              .path = kv.first,
              .type = WatchEventType::Create,
              .isDir = kv.second.isDir,
              .size = kv.second.size,
              .mtime_ns = kv.second.mtime_ns,
            }
          );
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
        this->known_[kv.first] = kv.second;
      }
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & knownPath = it->first;
        if (
          under_any_(dirs, knownPath) && !fresh.contains(knownPath) &&
          (below.empty() || !under_any_(below, knownPath)) && !this->keepGone_(knownPath, it->second, out, seen)
        ) {
          out.push_back(RawEvent{.path = knownPath, .type = WatchEventType::Delete, .isDir = it->second.isDir});
          if (this->racy_) [[unlikely]] {
            this->racy_->forget(knownPath);
          }
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
    }

    /** Each folder whose `.gitignore` the events in `out` report changed, or whose rules changed otherwise
     *  (ruleDirs_), is judged again as ruledFolder_ says, by refilter_, whose own events go round again. Every batch a
     *  backend hands the core passes here, on the thread that owns known_. */
    void refilterRuleChanges_(std::vector<RawEvent> & out) {
      GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if ((git == nullptr) || !this->treeRoots_) [[likely]] {
        return;
      }
      std::vector<std::string> dirs;  // allocates only when some folder's rules changed
      std::vector<std::string> changed;  // the folders whose `.gitignore` an event reports changed
      std::vector<GitWatchTrees::MovedTop> moved;  // the work trees started or ended, whichever thread saw it
      for (size_t from = 0, cut = 0;; from = cut) {
        cut = out.size();
        git_forget_changed(*git, out, from, *this->treeRoots_, changed);
        for (const std::string & folder : changed) {
          this->ruledFolder_(folder, dirs);  // one the new rules ignore is walked no more: its files' deletes stand
        }
        changed.clear();
        if (git->topsMoved()) [[unlikely]] {
          for (GitWatchTrees::MovedTop & top : git->takeMovedTops()) {
            this->ruledFolder_(top.below.size() > 1 ? top.below.substr(0, top.below.size() - 1) : top.below, dirs);
            moved.push_back(std::move(top));
          }
        }
        for (std::string & dir : this->ruleDirs_) {
          dirs.push_back(std::move(dir));
        }
        this->ruleDirs_.clear();
        if (dirs.empty()) [[likely]] {
          break;
        }
        std::vector<std::string> outer = outermost_(dirs);
        dirs.clear();
        this->refilter_(outer, out);
      }
      watch_report_moved_tops(moved, this->known_, *this->treeRoots_, out);
    }

    /** An event at `path` named `.git` (the rules hide it from every backend): its folder, when no rule ignores it,
     *  starts or ends a work tree if the disk now says otherwise, judged again at the batch's hand-off. */
    void gitEntryEvent_(const std::string & path) {
      static constexpr size_t NAME = sizeof("/.git") - 1;
      if (path.size() < NAME || path.compare(path.size() - NAME, NAME, "/.git") != 0) [[likely]] {
        return;
      }
      GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (git != nullptr) {
        const std::string folder(path, 0, watch_parent_folder_len(path));  // `/` keeps its slash, as walks spell it
        this->gitFolderSeen_(*git, folder, git_exists_(path));
      }
    }

    /** kqueue's walk judged `child` ignored: a `.gitignore` git still reads, which no event reports (the other
     *  backends' walks note it as they list its folder, PollWalkBases::listed). */
    void noteIgnoredEntry_(const std::string & child) {
      static constexpr size_t NAME = sizeof("/.gitignore") - 1;
      GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if ((git != nullptr) && child.size() >= NAME && child.compare(child.size() - NAME, NAME, "/.gitignore") == 0)
        [[unlikely]] {
        git->noteGitignoreUnwatched(child.substr(0, watch_parent_folder_len(child)));  // `/` keeps its slash
      }
    }

    /** A listing of `folder`, a watched tree folder, showed `.git` or not (kqueue's rescan). */
    void gitFolderListed_(const std::string & folder, bool hasGit) {
      GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (git != nullptr) {
        this->gitFolderSeen_(*git, folder, hasGit);
      }
    }

    void gitFolderSeen_(GitWatchTrees & git, const std::string & folder, bool hasGit) {
      // A listed file's folder outside the trees rescans its listed files only: no rule acts there.
      if (!this->treeRoots_ || this->ignored_(folder, true)) {
        return;
      }
      git.topSeen(folder, hasGit);  // a flip queues the folder (takeMovedTops), judged again at the hand-off
    }

    /** At the root check, before its hand-off: the rule files no tree event reaches (GitWatchTrees::checkRuleFiles);
     *  each folder a changed one judged is judged again there: itself in a tree, else the roots below it. */
    void checkRuleFiles_() {
      GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if ((git == nullptr) || !this->treeRoots_) [[likely]] {
        return;  // with no tree too: the work trees of the listed files' folders (waitForGit, gitState)
      }
      std::vector<std::string> governed;
      if (!git->checkRuleFiles(*this->treeRoots_, governed)) [[likely]] {
        return;
      }
      for (const std::string & ruled : governed) {
        this->ruledFolder_(ruled, this->ruleDirs_);
      }
    }

    /** A folder whose rules moved, to `dirs` to judge again: itself where a tree's walk reaches it (not
     *  through a link not followed), else the roots below it. */
    void ruledFolder_(const std::string & ruled, std::vector<std::string> & dirs) {
      for (const std::string & root : *this->treeRoots_) {
        // a tree root under the governed folder
        // NOLINTNEXTLINE(readability-suspicious-call-argument)
        if (!watch_root_covers(root, ruled) && watch_root_covers(ruled, root)) {
          dirs.push_back(root);
        }
      }
      const auto kindOf = [this](const std::string & entry) {
        return this->isLink_(entry) ? WatchEntryKind::Link
                                    : WatchEntryKind::Other;  // one gone is still judged: its deletes
      };
      if (watch_tree_reaches(this->ignoreOrEmpty(), this->follow_, *this->treeRoots_, ruled, true, kindOf)) {
        dirs.push_back(ruled);
      }
    }

    /** The mount table's mount points into mounts_, in its order; whether they differ from the last read, whose list is
     *  then left in `before` (when given). Reading asks no file system: getfsstat with MNT_NOWAIT, or on Linux
     *  /proc/self/mountinfo, the mount namespace's table. */
    bool readMounts_(std::vector<std::string> * before) {
#ifdef __linux__
      std::vector<std::string> now;  // read only at a change of the table
#else
      std::vector<std::string> & now = this->mountsRead_;
#endif
      size_t n = 0;
      const auto take = [&](std::string_view point) {
        if (n == now.size()) {
          now.emplace_back();
        }
        now[n++].assign(point);
      };
#if defined(__APPLE__) || defined(__FreeBSD__)
      std::unique_ptr<struct statfs[]> table;
      int count = 0;
      for (int room = ::getfsstat(nullptr, 0, MNT_NOWAIT) + 4; room > 4; room *= 2) {
        table.reset(new struct statfs[static_cast<size_t>(room)]);
        count = ::getfsstat(table.get(), room * static_cast<int>(sizeof(struct statfs)), MNT_NOWAIT);
        if (count < room) {
          break;  // else mounts came between the two calls: read again with more room
        }
      }
      for (int i = 0; i < count; ++i) {
        take(table[i].f_mntonname);
      }
#elif defined(__linux__)
      std::string point;
      const bool read = this->readMountInfo_([&](std::string_view line) {
        if (mountPoint_(line, point)) {
          take(point);
        }
      });
      if (!read) {
        return false;
      }
#endif
      now.resize(n);
      if (n == 0 || now == this->mounts_) [[likely]] {
        return false;
      }
      if (before != nullptr) {
        before->swap(this->mounts_);
      }
      this->mounts_.swap(now);
      return true;
    }

#ifdef __linux__
    /** Each line of /proc/self/mountinfo to `line`, by the fd kept open for mountsMoved_, through a fixed block;
     *  false where it does not read. */
    template <typename Line>
    bool readMountInfo_(Line && line) {
      if (this->mountsFd_ < 0) {
        this->mountsFd_ = ::open("/proc/self/mountinfo", O_RDONLY | O_CLOEXEC);
      }
      if (this->mountsFd_ < 0 || ::lseek(this->mountsFd_, 0, SEEK_SET) != 0) {
        return false;
      }
      char block[4096];
      std::string partial;  // a line the block ended in
      for (;;) {
        const ssize_t got = ::read(this->mountsFd_, block, sizeof(block));
        if (got <= 0) {
          if (got == 0 && !partial.empty()) {
            line(std::string_view(partial));
          }
          return got == 0;
        }
        std::string_view text(block, static_cast<size_t>(got));
        for (size_t end = text.find('\n'); end != std::string_view::npos; end = text.find('\n')) {
          if (partial.empty()) {
            line(text.substr(0, end));
          } else {
            partial.append(text.substr(0, end));
            line(std::string_view(partial));
            partial.clear();
          }
          text.remove_prefix(end + 1);
        }
        partial.append(text);
      }
    }

    /** A mountinfo line's mount point, its fifth field, into `point`, \ooo read for a space, tab, newline or backslash;
     *  false for a line with fewer fields. */
    static bool mountPoint_(std::string_view line, std::string & point) {
      size_t field = 0;
      for (int skip = 0; skip < 4 && field != std::string_view::npos; ++skip) {
        field = line.find(' ', field);
        field = field == std::string_view::npos ? field : field + 1;
      }
      if (field == std::string_view::npos) {
        return false;
      }
      const std::string_view escaped = line.substr(field, line.find(' ', field) - field);
      point.clear();
      for (size_t i = 0; i < escaped.size(); ++i) {
        const bool octal = escaped[i] == '\\' && i + 3 < escaped.size() && escaped[i + 1] >= '0' &&
          escaped[i + 1] <= '3' && escaped[i + 2] >= '0' && escaped[i + 2] <= '7' && escaped[i + 3] >= '0' &&
          escaped[i + 3] <= '7';
        if (octal) {
          point +=
            static_cast<char>(((escaped[i + 1] - '0') << 6) | ((escaped[i + 2] - '0') << 3) | (escaped[i + 3] - '0'));
          i += 3;
        } else {
          point += escaped[i];
        }
      }
      return true;
    }
#endif

    /** Whether the mount table may have changed since this was last asked: on Linux the kept mountinfo fd's POLLPRI,
     *  which the kernel raises before a mount or an unmount returns, so a barrier pays one poll, not a read. */
    bool mountsMoved_() {
#ifdef __linux__
      struct pollfd changed{.fd = this->mountsFd_, .events = POLLPRI, .revents = 0};
      return this->mountsFd_ < 0 || (::poll(&changed, 1, 0) > 0 && (changed.revents & (POLLPRI | POLLERR)) != 0);
#else
      return true;
#endif
    }

    /** At a barrier: each folder under a root a volume was mounted on or unmounted from since the last read, rescanned
     *  (a root below one: the root), as FSEvents tells a mount only after the barrier, and inotify never. */
    void rescanCrossings_(std::vector<RawEvent> & out) {
      std::vector<std::string> before;
      if (!this->roots_ || !this->treeRoots_ || !this->mountsMoved_() || !this->readMounts_(&before)) [[likely]] {
        return;
      }
      std::vector<std::string> now = this->mounts_;
      std::ranges::sort(before);
      std::ranges::sort(now);
      std::vector<std::string> crossed;
      std::ranges::set_symmetric_difference(before, now, std::back_inserter(crossed));
      std::vector<std::string> dirs;
      std::string real;
      for (std::string & mount : crossed) {
        if (watch_realpath(mount.c_str(), real)) {
          mount = real;  // a firmlink's long spelling, as rootReal_ spells it
        }
        for (size_t i = 0; i < this->roots_->size() && i < this->rootReal_.size(); ++i) {
          const std::string & root = (*this->roots_)[i];
          const std::string & rootReal = this->rootReal_[i];
          if (rootReal.empty()) {
            continue;
          }
          if (watch_root_covers(rootReal, mount)) {
            this->ruledFolder_(root + mount.substr(rootReal.size()), dirs);
          } else if (watch_root_covers(mount, rootReal)) {
            this->ruledFolder_(root, dirs);
          }
        }
      }
      if (!dirs.empty()) {
        this->refilter_(outermost_(dirs), out);
      }
    }

    /** The core's routes for a batch (Watcher.h), each after refilterRuleChanges_, which may fill an empty one: a
     *  backend hands every batch here, and one still empty goes no further. */
    void pushEvents_(std::vector<RawEvent> & out) {
      this->presentRoots_.clear();
      this->refilterRuleChanges_(out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
    }

    void ingestSoon_(std::vector<RawEvent> & out) {
      this->presentRoots_.clear();
      this->refilterRuleChanges_(out);
      this->w_->ingestSoon(out);
    }

    void ingest_(std::vector<RawEvent> & out) {
      this->presentRoots_.clear();
      this->refilterRuleChanges_(out);
      if (!out.empty()) {
        this->w_->ingest(out);
      }
    }

   protected:
    /** Walk `dirs` (sorted, none under another) again into known_, diffed into `out`: what new rules hide is deleted,
     *  what they let in is created and watched. */
    virtual void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) {
      this->rescanSubtreesAndDiff_(dirs, out);
    }

   public:
    /** followSymlinks on a watcher not of listed files only: the targets of the links the tree walks follow are
     *  streamed too (with no tree root, none: their old links dropped). */
    bool followsLinks_() const { return this->follow_ && !(this->members_ && this->treeRoots_->empty()); }

    /** Rescan `dirs` (sorted; rescanSubtreesAndDiff_, `ownTreeOnly` as there) and replace the followed links under
     *  them: whether they changed. */
    bool rescanFollowing_(
      const std::vector<std::string> & dirs,
      std::vector<RawEvent> & out,
      std::vector<std::string> & added,
      bool ownTreeOnly = false
    ) {
      WalkLinks links;
      this->rescanSubtreesAndDiff_(dirs, out, &links, ownTreeOnly);
      if (!ownTreeOnly || !this->treeRoots_) {
        return this->refollow_(&dirs, links, added);
      }
      const std::vector<std::string> below = this->treeRootsBelow_(dirs);
      return this->refollow_(&dirs, links, added, below.empty() ? nullptr : &below);
    }

    /** Replace the followed and dangling links under `dirs` (sorted; every one when null) by `links`, the links the
     *  walks there met, each followed one with its target's realpath: whether the followed set changed; a link new
     *  or re-pointed goes to `added`. One under `unwalked` (tree roots the walks left alone) is kept unless met. */
    bool refollow_(
      const std::vector<std::string> * dirs,
      const WalkLinks & links,
      std::vector<std::string> & added,
      const std::vector<std::string> * unwalked = nullptr
    ) {
      // A member's link is takeMemberLinks_', kept unless the walks met it (theirs, read now).
      std::unordered_set<std::string> met;
      if (this->members_ || (unwalked != nullptr)) {  // none to keep otherwise: no set built
        for (const WalkLink & link : links) {
          met.insert(link.path);
        }
      }
      const auto keep = [&](const std::string & link) {
        if (this->isListedMember_(link)) {
          return !met.contains(link);
        }
        return dirs && (!under_any_(*dirs, link) || (unwalked && under_any_(*unwalked, link) && !met.contains(link)));
      };
      std::vector<std::pair<std::string, std::string>> next;
      for (const auto & followed : this->followed_) {
        if (keep(followed.first)) {
          next.push_back(followed);
        }
      }
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        it = keep(*it) ? std::next(it) : this->dangling_.erase(it);
      }
      // One realpath per target folder: the links a walk met reach few targets by many paths. A file is resolved
      // per link: its inode may have several names (hard links).
      std::map<std::pair<uint64_t, uint64_t>, std::string> realOf;
      for (const WalkLink & link : links) {
        std::string real;
        if (link.ino != 0 && link.isDir) {
          auto known = realOf.find({link.dev, link.ino});
          if (known == realOf.end() && watch_realpath(link.path.c_str(), real)) {
            known = realOf.emplace(std::make_pair(link.dev, link.ino), real).first;
          }
          if (known != realOf.end()) {
            real = known->second;
          }
        } else if (link.ino != 0) {
          watch_realpath(link.path.c_str(), real);
        }
        if (real.empty()) {
          this->dangling_.insert(link.path);  // checkResolutions walks it once it resolves
          continue;
        }
        std::pair<std::string, std::string> followed{link.path, std::move(real)};
        if (!std::ranges::binary_search(this->followed_, followed)) {
          added.push_back(link.path);
        }
        next.push_back(std::move(followed));
      }
      std::ranges::sort(next);
      next.erase(std::ranges::unique(next).begin(), next.end());
      if (next == this->followed_) {
        return false;
      }
      this->setFollowed_(std::move(next));
      return true;
    }

    /** The followed set changed: the watch on the targets beyond the roots is replaced (watchExtra_), and each link in
     *  `added` whose target only the new watch covers is rescanned after (a write before it started), until the set
     *  holds. Whether the watch was replaced. */
    bool followTargets_(std::vector<std::string> & added, std::vector<RawEvent> & out) {
      bool rewatched = false;
      while (this->watchedExtra_ != this->wantedExtra_()) {
        std::vector<std::string> oldExtra = std::move(this->watchedExtra_);
        if (!this->watchExtra_()) {
          this->watchedExtra_ = std::move(oldExtra);
          break;
        }
        rewatched = true;
        std::ranges::sort(added);
        std::vector<std::string> rescan;  // sorted, outermost: a link's walk covers the links under it
        for (const auto & link : added) {
          if ((rescan.empty() || !watch_root_covers(rescan.back(), link)) && this->newlyWatched_(link, oldExtra)) {
            rescan.push_back(link);
          }
        }
        if (this->members_) {
          std::vector<std::string> treeLinks;
          for (const std::string & link : rescan) {
            if (this->members_->contains(link)) {
              this->classifyFile_(link, out);  // a member link: its target only the new watch covers
            } else {
              treeLinks.push_back(link);
            }
          }
          rescan = std::move(treeLinks);
        }
        std::vector<std::string> again;
        if (rescan.empty() || !this->rescanFollowing_(rescan, out, again)) {
          break;
        }
        added = std::move(again);
      }
      return rewatched;
    }

    /** The member links with their targets' realpaths as the followed set (followed, as a root is), one
     *  with no target in dangling_; only the members `reads` names are read, the others keep their entries. Whether
     *  the set changed; a member link new or re-pointed goes to `added`. */
    template <typename Reads>
    bool takeMemberLinks_(std::vector<std::string> & added, const Reads & reads) {
      // A tree walk's link (not a member: followSymlinks only) is refollow_'s, kept; a member's is read or kept.
      const bool walks = this->followsLinks_();
      const auto keep = [&](const std::string & link) {
        return this->members_->contains(link) ? !reads(link) : walks;
      };
      std::vector<std::pair<std::string, std::string>> next;
      for (const auto & followed : this->followed_) {
        if (keep(followed.first)) {
          next.push_back(followed);
        }
      }
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        it = keep(*it) ? std::next(it) : this->dangling_.erase(it);
      }
      std::string real;
      for (const std::string & member : *this->members_) {
        if (reads(member) && this->isLink_(member)) {
          if (watch_realpath(member.c_str(), real)) {
            next.emplace_back(member, std::move(real));
          } else {
            this->dangling_.insert(member);  // checkResolutions follows it once it resolves
          }
        }
      }
      std::ranges::sort(next);
      if (next == this->followed_) {
        return false;
      }
      for (const auto & followed : next) {
        if (!std::ranges::binary_search(this->followed_, followed)) {
          added.push_back(followed.first);
        }
      }
      this->setFollowed_(std::move(next));
      return true;
    }

    /** The member links under `paths` (sorted), the members rescanSubtreesAndDiff_ read there, read again; a changed
     *  set is watched anew (followTargets_): whether the watch was replaced. */
    bool refreshMemberLinks_(const std::vector<std::string> & paths, std::vector<RawEvent> & out) {
      std::vector<std::string> added;
      const auto reads = [&paths](const std::string & member) {
        return under_any_(paths, member);
      };
      return this->takeMemberLinks_(added, reads) && this->followTargets_(added, out);
    }

    /** Whether followed link `link`'s target lies outside what the roots' watch and `oldExtra`'s covered. */
    bool newlyWatched_(const std::string & link, const std::vector<std::string> & oldExtra) const {
      const auto found = std::ranges::lower_bound(this->followed_, std::pair<std::string, std::string>{link, {}});
      if (found == this->followed_.end() || found->first != link) {
        return false;  // dangling or gone: nothing streamed for it
      }
      for (size_t i = 0; i < this->rootReal_.size(); ++i) {
        if (this->rootWatchCovers_(i, found->first, found->second)) {
          return false;
        }
      }
      return std::ranges::find_if(oldExtra, [&](const std::string & extra) {
               return watch_root_covers(extra, found->second);
             }) == oldExtra.end();
    }

    /** Whether root `i`'s watch reaches `real`, the target of the followed `link`: anything under its realpath (a
     *  recursive watch). */
    virtual bool rootWatchCovers_(size_t i, const std::string & /* link */, const std::string & real) const {
      return !this->rootReal_[i].empty() && watch_root_covers(this->rootReal_[i], real);
    }

    /** The followed targets no root's watch covers, sorted: what the backend watches beyond the roots. */
    std::vector<std::string> wantedExtra_() const {
      std::vector<std::string> extra;
      for (const auto & followed : this->followed_) {
        bool covered = false;
        for (size_t i = 0; i < this->rootReal_.size() && !covered; ++i) {
          covered = this->rootWatchCovers_(i, followed.first, followed.second);
        }
        if (!covered) {
          extra.push_back(followed.second);
        }
      }
      std::ranges::sort(extra);
      extra.erase(std::ranges::unique(extra).begin(), extra.end());
      return extra;
    }

    /** Whether a walk entering followed link `followed` reached `cpath`, under its target, through it: not when the way
     * down passes a folder on the link's own path, a cycle the walk skipped (followCuts_). */
    bool spelledThrough_(const std::pair<std::string, std::string> & followed, const char * cpath) const {
      for (auto it =
             std::ranges::lower_bound(this->followCuts_, std::pair<std::string, std::string>{followed.first, {}});
           it != this->followCuts_.end() && it->first == followed.first;
           ++it) {
        if (watch_path_under(cpath, it->second)) {
          return false;
        }
      }
      return true;
    }

    /** Replace the followed links, and their target index and cuts with them. */
    void setFollowed_(std::vector<std::pair<std::string, std::string>> followed) {
      this->followed_ = std::move(followed);
      this->byTarget_.resize(this->followed_.size());
      for (uint32_t i = 0; i < this->byTarget_.size(); ++i) {
        this->byTarget_[i] = i;
      }
      std::ranges::stable_sort(this->byTarget_, [this](uint32_t lhs, uint32_t rhs) {
        return this->followed_[lhs].second < this->followed_[rhs].second;
      });
      this->deriveCuts_();
    }

    /** Orders byTarget_'s entries against the first `n` bytes of an event path, for equal_range. */
    struct FollowedTargetLess {
      const std::vector<std::pair<std::string, std::string>> * followed;
      const char * cpath;
      bool operator()(uint32_t i, size_t n) const {
        return (*this->followed)[i].second.compare(0, std::string::npos, this->cpath, n) < 0;
      }
      bool operator()(size_t n, uint32_t i) const {
        return (*this->followed)[i].second.compare(0, std::string::npos, this->cpath, n) > 0;
      }
    };

    /** Each followed link's cuts, from followed_, roots_ and rootReal_ (every writer of those calls it): the realpath
     * of each folder on the link's own path, from its outermost root down, that lies inside its target. A folder's
     * realpath is its root's, each step down appending a name, or a followed link's target where the step is one: no
     * syscall. */
    void deriveCuts_() {
      this->followCuts_.clear();
      if (!this->roots_ || this->rootReal_.size() != this->roots_->size()) {
        return;  // the roots not resolved yet: derived again once they are
      }
      for (const auto & followed : this->followed_) {
        size_t root = SIZE_MAX;  // the outermost root covering the link: every walk's path starts there
        for (size_t i = 0; i < this->roots_->size(); ++i) {
          const std::string & rootPath = (*this->roots_)[i];
          if (
            watch_root_covers(rootPath, followed.first) &&
            (root == SIZE_MAX || rootPath.size() < (*this->roots_)[root].size())
          ) {
            root = i;
          }
        }
        if (
          root == SIZE_MAX || this->rootReal_[root].empty() || followed.first.size() == (*this->roots_)[root].size()
        ) {
          continue;
        }
        const size_t last = followed.first.rfind('/');  // followed.first[0, last) is the link's folder
        std::string real = this->rootReal_[root];
        for (size_t end = (*this->roots_)[root].size();;) {  // real is followed.first[0, end)'s realpath
          if (watch_root_covers(followed.second, real)) {
            this->followCuts_.emplace_back(followed.first, real);
          }
          if (end >= last) {
            break;
          }
          const size_t next = followed.first.find('/', end + 1);
          // a one-way comparator over two types: the ranges form needs it both ways
          // NOLINTNEXTLINE(modernize-use-ranges)
          const auto found = std::lower_bound(
            this->followed_.begin(),
            this->followed_.end(),
            next,
            [&followed](const std::pair<std::string, std::string> & entry, size_t n) {
              return entry.first.compare(0, std::string::npos, followed.first, 0, n) < 0;
            }
          );
          if (
            found != this->followed_.end() && found->first.compare(0, std::string::npos, followed.first, 0, next) == 0
          ) {
            real = found->second;
          } else {
            real.append(followed.first, end, next - end);
          }
          end = next;
        }
      }
      std::ranges::sort(this->followCuts_);
    }

    /** Each spelling of the real path `cpath` under a followed link whose target is it or a folder above it (a walk
     *  reached it through that link), built in `scratch` for `visit(spelling, whole)`, `whole` when the target is
     *  `cpath` itself (the spelling is the link): whether any. A lookup per '/' in cpath. */
    template <typename Fn>
    // called once per entry: forwarding would move it on the first call
    // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
    bool forEachFollowedSpelling_(const char * cpath, std::string & scratch, Fn && visit) const {
      if (this->followed_.empty()) {
        return false;
      }
      bool any = false;
      const size_t len = ::strlen(cpath);
      for (size_t end = 1; end <= len; ++end) {
        if (end != len && cpath[end] != '/') {
          continue;
        }
        // a one-way comparator over two types: the ranges form needs it both ways
        // NOLINTNEXTLINE(modernize-use-ranges)
        const auto range = std::equal_range(
          this->byTarget_.begin(),
          this->byTarget_.end(),
          end,
          FollowedTargetLess{.followed = &this->followed_, .cpath = cpath}
        );
        for (auto it = range.first; it != range.second; ++it) {
          const auto & followed = this->followed_[*it];
          if (this->spelledThrough_(followed, cpath)) {
            any = true;
            scratch.assign(followed.first);
            scratch.append(cpath + end);
            visit(scratch, end == len);
          }
        }
      }
      return any;
    }

   protected:
    /** Watch the followed targets beyond the roots (wantedExtra_) into watchedExtra_: false, watchedExtra_ left as it
     *  is, when no subscription runs to watch them. */
    virtual bool watchExtra_() { return false; }

   public:
    /** `dirs` rescanned and diffed, the links in them followed where the backend follows links (`ownTreeOnly` as
     *  rescanSubtreesAndDiff_'s): whether the watch on the targets was replaced. */
    bool rescanDirsFollowing_(
      const std::vector<std::string> & dirs, std::vector<RawEvent> & out, bool ownTreeOnly = false
    ) {
      if (!this->followsLinks_()) {
        this->rescanSubtreesAndDiff_(dirs, out, nullptr, ownTreeOnly);
        return false;
      }
      std::vector<std::string> added;
      return this->rescanFollowing_(dirs, out, added, ownTreeOnly) && this->followTargets_(added, out);
    }

    /** Every target rescanned into `out` (rescanAllAndDiff_), the followed links with it: whether the watch on the
     *  targets was replaced. */
    bool rescanAllFollowing_(std::vector<RawEvent> & out) {
      if (!this->followsLinks_()) {
        this->rescanAllAndDiff_(out);
        return false;
      }
      WalkLinks links;
      this->rescanAllAndDiff_(out, &links);
      std::vector<std::string> added;
      return this->refollow_(nullptr, links, added) && this->followTargets_(added, out);
    }

    /** Each dangling link that resolves now is followed (a tree's links rescanned, a member's read again) into `out`:
     *  whether the watch on the targets was replaced. */
    bool resolveDangling_(std::vector<RawEvent> & out) {
      if (this->dangling_.empty() || (!this->followsLinks_() && !this->members_)) {
        return false;
      }
      std::vector<std::string> resolved;  // a tree's links, sorted, as dangling_ is
      std::vector<std::string> resolvedMembers;  // the member links
      for (const std::string & link : this->dangling_) {
        if (watch_resolves(link.c_str())) {
          (this->isListedMember_(link) ? resolvedMembers : resolved).push_back(link);
        }
      }
      bool rewatched = false;
      if (!resolvedMembers.empty()) {
        rewatched = this->refreshMemberLinks_(resolvedMembers, out);
        for (const std::string & member : resolvedMembers) {
          this->classifyFile_(member, out);  // its target may lie where a watch already covered
        }
      }
      if (!resolved.empty() && this->followsLinks_()) {
        rewatched = this->rescanDirsFollowing_(resolved, out) || rewatched;
      }
      return rewatched;
    }

    /** `path` and what is known under it, reported deleted and forgotten; whether any was. A root below `path` keeps
     *  the caller's spelling, which still reaches it: what it holds stays known. */
    bool forgetSpelling_(const std::string & path, std::vector<RawEvent> & out) {
      std::vector<const std::string *> rootsBelow;
      if (this->roots_) {
        for (const std::string & root : *this->roots_) {
          if (watch_root_covers(path, root)) {
            rootsBelow.push_back(&root);
          }
        }
      }
      const auto heldBelow = [&rootsBelow](const std::string & knownPath) {
        return std::ranges::any_of(rootsBelow, [&knownPath](const std::string * root) {
          return watch_root_covers(*root, knownPath);
        });
      };
      const size_t before = out.size();
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & knownPath = it->first;
        // a known path under the spelling forgotten
        // NOLINTNEXTLINE(readability-suspicious-call-argument)
        if (watch_root_covers(path, knownPath) && !heldBelow(knownPath)) {
          out.push_back(RawEvent{.path = knownPath, .type = WatchEventType::Delete, .isDir = it->second.isDir});
          if (this->racy_) [[unlikely]] {
            this->racy_->forget(knownPath);
          }
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
      return out.size() != before;
    }

    /** A followed entry whose stat failed: a dangling link is kept for checkResolutions. */
    void noteDangling_(const std::string & path) {
      if (this->isLink_(path)) {
        this->dangling_.insert(path);
      }
    }

    /** A watched node whose target went away is a followed link to watch anew, not a removal, when its path is
     *  still a link (no event reaches the link's folder); a root's link is presence's. */
    bool followedLink_(const std::string & path) {
      return (this->follow_ || this->isListedMember_(path)) && !this->isRoot_(path) && this->isLink_(path);
    }

    std::unordered_map<std::string, FileMeta> known_;
    // A backend whose write flag may name a write before its read (FSEvents, Windows) judges a racy record by content.
    std::optional<RacyContent> racy_;
    std::vector<std::string> keptRoots_;  // keepRoot_'s, for rewalkKeptRoots_
    std::unordered_map<std::string, RootPath> rootPaths_;  // rootResolves_'s, by root
    std::vector<std::string> askedRoots_;  // the roots of rootPaths_ asked since the last check
#ifdef __APPLE__
    std::string holdFile_;  // hold_'s, empty outside its tests
#endif
    std::vector<size_t> presentRoots_;  // askEventRoot_'s roots found resolving, by index in roots_, until a hand-off
    std::vector<std::string> rootReal_;  // each root's realpath as `roots_` lists them, empty when missing
    std::vector<std::string> mounts_;  // the mount table's mount points at the last read (readMounts_)
#ifdef __linux__
    int mountsFd_ = -1;  // /proc/self/mountinfo, whose POLLPRI tells a change of the table (mountsMoved_)
#else
    std::vector<std::string> mountsRead_;  // readMounts_'s, kept for its strings' room: FSEvents reads at each barrier
#endif
    std::set<std::string> dangling_;  // followSymlinks: links a walk met with no target, until one resolves
    // Folders judged again at the next hand-off: a work tree started or ended (gitFolderSeen_), a rule file changed.
    std::vector<std::string> ruleDirs_;
    std::vector<std::pair<std::string, std::string>> followed_;  // followed link → target realpath, sorted
    std::vector<uint32_t> byTarget_;  // followed_'s indices sorted by target (setFollowed_)
    std::vector<std::pair<std::string, std::string>> followCuts_;  // link → a cycle's realpath under it (deriveCuts_)
    std::vector<std::string> watchedExtra_;  // the followed targets the backend watches beyond the roots (watchExtra_)
  };

}  // namespace fast_fs_hash

#endif
