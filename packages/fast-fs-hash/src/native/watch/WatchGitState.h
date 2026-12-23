#ifndef _FAST_FS_HASH_WATCH_GIT_STATE_H
#define _FAST_FS_HASH_WATCH_GIT_STATE_H

#include "core/includes.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "git/git-packed-refs-core.h"

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  inline constexpr uint8_t GIT_MOVED_HEAD = 1;  // HEAD, or the oid the ref it names holds
  inline constexpr uint8_t GIT_MOVED_INDEX = 2;  // the index's entries

  /** A work tree's git state as `gitState` reports its moves: HEAD's text, the oid the ref it names holds (loose, else
   *  packed; a reftable repository's table lists), and the index, each re-read once its stamp holds no more and
   *  moved only when what it holds changed. The start task takes the first state of the trees the start finds, the loop
   *  thread the rest. */
  struct GitWorkTreeState {
    std::string top;
    std::string gitDir;  // HEAD and the index (a linked worktree's own)
    std::string commonDir;  // the refs and packed-refs
    std::string head;  // HEAD's text
    std::string oid;  // the oid HEAD's loose or packed ref holds, or a reftable repository's table lists' text; empty
                      // detached (HEAD holds the oid) or unborn
    GitFileStamp headStamp;
    GitFileStamp refStamp;  // the loose ref's, else the reftable list's
    GitFileStamp packedStamp;  // packed-refs', read only while the loose ref is absent
    GitFileStamp tableStamp;  // a reftable repository's linked worktree: its own table list, HEAD's ref there
    GitFileStamp indexStamp;
    XXH128_hash_t index{};  // git_index_digest_'s, else the stamp's fields: an unreadable index moves when rewritten
    size_t oidSize = 0;  // SHA-1's 20, SHA-256's 32 under extensions.objectFormat; 0 until the first refresh
    std::string indexLock;  // waitForGit's: git holds the index while it exists

    bool broke = false;  // its folders or oidSize rest on a read that broke (git_broken_reads_): find() again

    explicit GitWorkTreeState(std::string workTreeTop) : top(std::move(workTreeTop)) { this->find(); }

    /** Finds its git directories; not while another thread reads indexLock. */
    void find() {
      const uint64_t broken = git_broken_reads_;
      GitReads reads;
      git_top_dirs_(this->top, reads, this->gitDir, this->commonDir);
      this->indexLock = this->gitDir + "/index.lock";
      this->indexStamp = GitFileStamp();
      this->oidSize = 0;
      this->broke = broken != git_broken_reads_;
    }

    /** Read what moved since the last call (the first call takes the state); which parts differ (GIT_MOVED_*). What a
     *  read that broke would tell is left for the next call. */
    uint8_t refresh() { return this->refreshHead() | this->refreshIndex(); }

    /** refresh() for HEAD and the ref it names alone. */
    uint8_t refreshHead() {
      const uint64_t broken = git_broken_reads_;
      const GitFileStamp headStamp = git_stamp_(this->gitDir + "/HEAD", false);
      const bool headRead = !this->headStamp.holds(headStamp);
      std::string text;
      if (headRead) {
        git_read_file_(this->gitDir + "/HEAD", text, false);
      }
      const std::string_view head = git_trim_line_(headRead ? text : this->head);
      std::string ref;
      if (head.starts_with("ref: ")) {
        ref = head.substr(5);
      }
      GitFileStamp refStamp;
      GitFileStamp packedStamp;
      GitFileStamp tableStamp;
      std::string refPath;
      if (ref == "refs/heads/.invalid") [[unlikely]] {
        refPath = this->commonDir + "/reftable/tables.list";  // reftable: HEAD's ref lives in the tables
        refStamp = git_stamp_(refPath, false);
        if (this->gitDir != this->commonDir) {
          tableStamp = git_stamp_(this->gitDir + "/reftable/tables.list", false);
        }
      } else if (!ref.empty()) {
        refPath = this->commonDir + "/" + ref;
        refStamp = git_stamp_(refPath, false);
        if (!refStamp.present) {
          packedStamp = git_stamp_(this->commonDir + "/packed-refs", false);
        }
      }
      const bool refRead = headRead || !this->refStamp.holds(refStamp) || !this->packedStamp.holds(packedStamp) ||
        !this->tableStamp.holds(tableStamp);
      std::string oid;
      if (refRead) {
        std::string held;
        if (refStamp.present) {
          if (git_read_file_(refPath, held, false)) {
            oid = git_trim_line_(held);
          }
        } else if (packedStamp.present) {
          GitPackedRefs packed(this->commonDir + "/packed-refs");
          packed.refresh(packedStamp);
          packedStamp = packed.stamp();  // of what was read
          oid = packed.find(ref);
        }
        if (tableStamp.present && git_read_file_(this->gitDir + "/reftable/tables.list", held, false)) {
          oid += '\n';
          oid += git_trim_line_(held);
        }
      }
      if (!refRead || broken != git_broken_reads_) {
        return 0;
      }
      const bool moved = oid != this->oid || (headRead && text != this->head);
      if (headRead) {
        this->headStamp = headStamp;
        this->head = std::move(text);
      }
      this->refStamp = refStamp;
      this->packedStamp = packedStamp;
      this->tableStamp = tableStamp;
      this->oid = std::move(oid);
      return moved ? GIT_MOVED_HEAD : 0;
    }

    /** refresh() for the index's entries alone. */
    uint8_t refreshIndex() {
      const uint64_t broken = git_broken_reads_;
      if (this->oidSize == 0) [[unlikely]] {
        // extensions.objectFormat, which git reads from the repository's own config alone
        GitConfig config;
        GitReads reads;
        const GitEnv none;
        GitConfigScope scope{.env = none, .gitDir = this->gitDir, .commonDir = this->commonDir};
        git_config_read_(this->commonDir + "/config", config, reads, scope, GitConfigRole::REPOSITORY);
        this->oidSize = config.sha256 ? 32 : 20;
        this->broke = this->broke || broken != git_broken_reads_;
      }
      uint8_t moved = 0;
      const GitFileStamp indexStamp = git_stamp_(this->gitDir + "/index", false);
      if (!this->indexStamp.holds(indexStamp) || this->indexStamp.ctime != indexStamp.ctime) [[unlikely]] {
        XXH128_hash_t index{};
        if (indexStamp.present && !git_index_digest_(this->gitDir + "/index", this->oidSize, index)) [[unlikely]] {
          index = {.low64 = indexStamp.mtime ^ indexStamp.ino, .high64 = indexStamp.size + 1};
        }
        if (broken != git_broken_reads_) [[unlikely]] {
          return 0;
        }
        this->indexStamp = indexStamp;
        if (!XXH128_isEqual(index, this->index)) {
          this->index = index;
          moved |= GIT_MOVED_INDEX;
        }
      }
      return moved;
    }
  };

}  // namespace fast_fs_hash

#endif
