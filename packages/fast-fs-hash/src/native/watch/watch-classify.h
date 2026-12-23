#ifndef _FAST_FS_HASH_WATCH_CLASSIFY_H
#define _FAST_FS_HASH_WATCH_CLASSIFY_H

/**
 * watch-classify.h — what a read of a path makes of the baseline: its event against the known record, racy contents
 * compared, and two target sets' baselines diffed over what both watch.
 */

#include "watch/WatchGitIgnore.h"
#include "watch/WatchTypes.h"
#include "watch/Watcher.h"
#include "watch/watch-walk.h"

#include <algorithm>
#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  /** An `update` for each file of `files` under a work tree top that came or went (`tops`) and under no top below
   *  it: its git answer moved, though the file did not; one created in the same batch stays a create. These updates
   *  and each delete there in `out` are marked topMoved. */
  inline void watch_report_moved_tops(
    const std::vector<GitWatchTrees::MovedTop> & tops,
    const std::unordered_map<std::string, FileMeta> & files,
    const std::vector<std::string> & treeRoots,
    std::vector<RawEvent> & out
  ) {
    for (const GitWatchTrees::MovedTop & moved : tops) {
      const auto under = [&](const std::string & path) {
        return path.starts_with(moved.below) && std::ranges::none_of(moved.deeper, [&](const std::string & top) {
                 return path.starts_with(top);
               });
      };
      for (RawEvent & event : out) {
        if (event.type == WatchEventType::Delete && !event.isDir && under(event.path)) {
          event.topMoved = true;
        }
      }
      for (const auto & [path, meta] : files) {
        if (meta.isDir || !under(path) || std::ranges::none_of(treeRoots, [&](const std::string & root) {
              return watch_root_covers(root, path);
            })) {
          continue;  // a folder; outside the moved top; a deeper repository's; a listed file outside the trees, whose
                     // folder's `.git` no event of theirs sees
        }
        out.push_back(
          RawEvent{
            .path = path,
            .type = WatchEventType::Update,
            .topMoved = true,
            .size = meta.size,
            .mtime_ns = meta.mtime_ns,
          }
        );
      }
    }
  }

  /** git's racy-clean answer where a write after a read cannot be told from one before it (poll sees none; FSEvents'
   *  write flag may be of an earlier write or a mode change): a racy record (FileMeta::racy) keeps its content's hash
   *  (a link's: its target path); an equal stat over it is judged by content, past readUpTo it reports. One handed
   *  to poll at a swap has none until poll's first scan reads it, or an unknown one (unknown). */
  class RacyContent final {
   public:
    /** `readUpTo`: the largest file read to compare; a larger one's equal racy stat reports, a write or not. */
    explicit RacyContent(uint64_t readUpTo = UINT64_MAX) noexcept : readUpTo_(readUpTo) {}

    /** `now`, just read for `abs` over the record `old` (null: none): an update into `out` when the stat is equal
     *  and the content moved, cannot be read to tell, or is past readUpTo; the hash kept while `now` is racy. */
    void judge(const std::string & abs, const FileMeta * old, const FileMeta & now, std::vector<RawEvent> & out) {
      const bool compare = old != nullptr && old->racy && !old->isDir && !now.isDir && !old->differs(now);
      if (!compare && !now.racy) {
        if (old != nullptr && old->racy) [[unlikely]] {
          this->hashes_.erase(abs);  // a hash outlives no racy file record
        }
        return;
      }
      bool moved = compare;
      if (now.size <= this->readUpTo_) [[likely]] {
        moved = this->moved_(abs, compare, now.racy, now.link);
      } else {
        this->forget(abs);  // too large to read per record or scan: unread, as cannot be read to tell
      }
      if (moved) [[unlikely]] {
        out.push_back(
          RawEvent{
            .path = abs,
            .type = WatchEventType::Update,
            .isDir = false,
            .size = now.size,
            .mtime_ns = now.mtime_ns,
          }
        );
      }
    }

    /** `path`'s racy record may hold a write no event of which was read (WatchBaseline::unsure): its next equal stat
     *  reports an update, as a zero hash matches no content. */
    void unknown(const std::string & path) { this->hashes_.insert_or_assign(path, Hash128{}); }

    /** Each entry of `fresh` judged against its record in `before`: a rescan's diff. */
    void judgeAll(
      const std::unordered_map<std::string, FileMeta> & before,
      const std::unordered_map<std::string, FileMeta> & fresh,
      std::vector<RawEvent> & out
    ) {
      for (const auto & [path, meta] : fresh) {
        if (!meta.racy && this->hashes_.empty()) [[likely]] {
          continue;  // a compare needs a kept hash
        }
        const auto old = before.find(path);
        this->judge(path, old == before.end() ? nullptr : &old->second, meta, out);
      }
    }

    /** A deleted path's hash. */
    void forget(const std::string & path) {
      if (!this->hashes_.empty()) [[unlikely]] {
        this->hashes_.erase(path);
      }
    }

    /** `meta`, recorded for `path` silently (a baseline, no judge): hashed when it is a readable racy file record up
     *  to readUpTo without a hash. */
    void keep(const std::string & path, const FileMeta & meta) {
      if (meta.racy && !meta.isDir && meta.size <= this->readUpTo_ && !this->hashes_.contains(path)) [[unlikely]] {
        this->moved_(path, false, true, meta.link);
      }
    }

    /** Each record of a baseline no diff judges (a backend's start) kept. */
    void keepAll(const std::unordered_map<std::string, FileMeta> & known) {
      for (const auto & [path, meta] : known) {
        this->keep(path, meta);
      }
    }

    /** A hash outlives no racy record of `known`. */
    void prune(const std::unordered_map<std::string, FileMeta> & known) {
      for (auto it = this->hashes_.begin(); it != this->hashes_.end();) {
        const auto entry = known.find(it->first);
        it = entry == known.end() || !entry->second.racy ? this->hashes_.erase(it) : std::next(it);
      }
    }

   private:
    std::unordered_map<std::string, Hash128> hashes_;  // each racy file record's content
    uint64_t readUpTo_;

    /** True when `compare` and the content moved from the kept hash, or cannot be read to tell. The new hash is kept
     *  while `racy`. A `link`'s content is its target path (POSIX: Windows keeps no link racy). */
    bool moved_(const std::string & abs, bool compare, bool racy, [[maybe_unused]] bool link) {
      static constexpr size_t BUF_SIZE = 16 * 1024;  // a racy file is rare: no buffer outlives the read
      unsigned char buf[BUF_SIZE];
      Hash128 hash;
      bool read = false;
#ifdef _WIN32
      FfshFile file(abs.c_str());
      // A writer holding it without read sharing: unread now, readable later, so its next equal stat reports.
      const bool held = !file && GetLastError() == ERROR_SHARING_VIOLATION;
#else
      constexpr bool held = false;
      FfshFile file;
      if (link) [[unlikely]] {
        const ssize_t n = ::readlink(abs.c_str(), reinterpret_cast<char *>(buf), BUF_SIZE);
        if (n > 0) {
          // Seeded: a link whose target path spells a file's content never compares equal to that file.
          hash.from_xxh128_canonical(XXH3_128bits_withSeed(buf, static_cast<size_t>(n), 1));
          read = true;
        }
      } else {
        // Never blocks: the path may have become a FIFO or a device since its stat.
        file.fd = ::open(abs.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
      }
      struct stat st;
      if (file && (::fstat(file.fd, &st) != 0 || !S_ISREG(st.st_mode))) [[unlikely]] {
        file = FfshFile();
      }
#endif
      if (file) [[likely]] {
        hash_open_file(file, hash, buf, BUF_SIZE);
        read = !hash.is_zero();
      }
      const auto kept = this->hashes_.find(abs);
      const bool moved = compare && kept != this->hashes_.end() && (!read || kept->second != hash);
      if (racy && (read || held)) {
        this->hashes_.insert_or_assign(abs, held ? Hash128{} : hash);
      } else if (kept != this->hashes_.end()) {
        this->hashes_.erase(kept);
      }
      return moved;
    }
  };

  /** Classify a file `path` against `known` from an already-fetched stat result (`exists`/`meta`), meta-gating
   *  no-op modifies (`written`: the backend saw a write, watch_emit_present): create/update/delete into `out`, `known`
   *  kept in sync. */
  inline void watch_classify_meta(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool exists,
    const FileMeta & meta,
    std::vector<RawEvent> & out,
    bool written = false
  ) {
    const auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = it->second.isDir});
        known.erase(it);
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(
        RawEvent{
          .path = path,
          .type = WatchEventType::Create,
          .isDir = false,
          .size = meta.size,
          .mtime_ns = meta.mtime_ns,
        }
      );
    } else {
      watch_emit_present(path, it->second, meta, out, written);
      it->second = meta;
    }
  }

  /** Classify a directory `path` against `known` from an already-fetched stat
   *  result — create/delete only (dirs never "update"). */
  inline void watch_classify_dir_meta(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool exists,
    const FileMeta & meta,
    std::vector<RawEvent> & out
  ) {
    const auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        known.erase(it);
        out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = true});
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(RawEvent{.path = path, .type = WatchEventType::Create, .isDir = true});
    } else {
      watch_emit_present(path, it->second, meta, out);
      it->second = meta;
    }
  }

  /** Classify a directory `path` against `known` — create/delete only (dirs never "update"). */
  inline void watch_classify_dir(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool follow,
    std::vector<RawEvent> & out
  ) {
    FileMeta meta;
    const bool exists = poll_stat_dir(path.c_str(), meta, follow);
    watch_classify_dir_meta(known, path, exists, meta, out);
  }

#ifndef _WIN32
  /** What a files-mode member's stat makes it: a file, or a folder when `directories` (meta filled); else none. */
  FSH_FORCE_INLINE bool poll_member_meta(const struct stat & st, bool directories, FileMeta & meta) noexcept {
    if (!S_ISREG(st.st_mode) && (!directories || !S_ISDIR(st.st_mode))) {
      return false;
    }
    meta = poll_meta_from_stat_(st);
    meta.isDir = S_ISDIR(st.st_mode);
    meta.listedOnly = true;
    return true;
  }
#endif

  /** Stat a files-mode member: a file, or a folder when `directories`, as the snapshot backends' baseline. A member
   *  the caller listed is followed when a symlink, as a root is. */
  inline bool poll_stat_member(const std::string & member, bool directories, FileMeta & meta) noexcept {
#ifndef _WIN32
    struct stat st;
    const bool found = ::stat(member.c_str(), &st) == 0 && poll_member_meta(st, directories, meta);
#else
    const bool found =
      poll_stat_file(member.c_str(), meta, true) || (directories && poll_stat_dir(member.c_str(), meta, true));
#endif
    meta.listedOnly = true;
    return found;
  }

  /** What a path names by itself, a link not followed (on Windows any reparse point fsh_win_link_tag takes for one). */
  enum class WatchEntryKind : uint8_t { Gone, Link, Other };

  inline WatchEntryKind watch_entry_kind(const std::string & path) {
#ifdef _WIN32
    const std::wstring w = fsh_win_file_path(path);
    const DWORD attr = ::GetFileAttributesW(w.c_str());
    if (attr == INVALID_FILE_ATTRIBUTES) {
      return WatchEntryKind::Gone;
    }
    return watch_win_is_link(w, attr) ? WatchEntryKind::Link : WatchEntryKind::Other;
#else
    struct stat st;
    if (::lstat(path.c_str(), &st) != 0) {
      return WatchEntryKind::Gone;
    }
    return S_ISLNK(st.st_mode) ? WatchEntryKind::Link : WatchEntryKind::Other;
#endif
  }

  /** Whether the walks of `treeRoots` (sorted) reach `path`, as its events are judged: the rules leave it and each
   *  folder from its innermost root down in, and, links not followed, none is a link by `kindOf` (a walk lists names by
   *  lstat). Asked for listed files and folders of moved rules: nothing else the walks miss enters a backend's data. */
  template <typename KindOf>
  inline bool watch_tree_reaches(
    const IgnoreSet & ign,
    bool follow,
    const std::vector<std::string> & treeRoots,
    const std::string & path,
    bool isDir,
    const KindOf & kindOf
  ) {
    IgnoreBases bases;
    watch_ignore_bases(treeRoots, path.c_str(), path.size(), bases);
    if (bases.isRoot) {
      return true;
    }
    if (bases.at.empty()) {
      return false;
    }
    std::vector<GitFrame> git;
    if (watch_path_ignored(ign, path.c_str(), path.size(), bases.at.data(), bases.at.size(), false, isDir, git)) {
      return false;
    }
    if (!follow) {
      std::string part;
      for (size_t i = bases.at.back(); i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
          part.assign(path, 0, i);
          if (kindOf(part) != WatchEntryKind::Other) {
            return false;
          }
        }
      }
    }
    return true;
  }

  /** Whether `tree` and `members` watch the entry `path`, `meta` its meta: watch_targets_cover, and for an entry a
   * listed file's stat made (`listedOnly`), under a tree root but not listed there, whether the tree reaches it. */
  inline bool watch_targets_cover_entry(
    const IgnoreSet & ign,
    bool follow,
    const std::shared_ptr<const std::vector<std::string>> & tree,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::string & path,
    const FileMeta & meta
  ) {
    if (!watch_targets_cover(tree, members, path)) {
      return false;
    }
    return !meta.listedOnly || (members && members->contains(path)) ||
      watch_tree_reaches(ign, follow, *tree, path, meta.isDir, watch_entry_kind);
  }

  /** `known` against `old`, another target set's baseline (a retarget's, a restored snapshot's), over the paths both
   *  watch: create and update where old covered the path, delete where both cover it; the rest is silent. Consumes
   *  old.known: each entry matched is erased, so what is left is what `known` lost, in one pass over each side. */
  inline void watch_diff_kept(
    WatchBaseline & old,
    const std::unordered_map<std::string, FileMeta> & known,
    const IgnoreSet & ign,
    bool follow,
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    std::vector<RawEvent> & out
  ) {
    for (const auto & kv : known) {
      const auto it = old.known.find(kv.first);
      const bool covered = watch_targets_cover_entry(ign, follow, old.treeRoots, old.members, kv.first, kv.second);
      if (it == old.known.end()) {
        if (covered) {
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
        continue;
      }
      if (covered) {
        watch_emit_present(kv.first, it->second, kv.second, out);
      }
      old.known.erase(it);
    }
    for (const auto & kv : old.known) {
      if (
        watch_targets_cover_entry(ign, follow, treeRoots, members, kv.first, kv.second) &&
        watch_targets_cover_entry(ign, follow, old.treeRoots, old.members, kv.first, kv.second)
      ) {
        out.push_back(RawEvent{.path = kv.first, .type = WatchEventType::Delete, .isDir = kv.second.isDir});
      }
    }
  }

}  // namespace fast_fs_hash

#endif
