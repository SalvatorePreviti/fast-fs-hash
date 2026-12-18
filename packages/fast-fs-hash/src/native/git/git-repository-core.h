/**
 * git-repository-core.h — a repository's objects and index, as a call comparing trees or ids reads them.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_CORE_H
#define _FAST_FS_HASH_GIT_REPOSITORY_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-reftable-core.h"
#include "io/FileMap.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  /** Whether refs/replace holds a ref, loose, packed or in a `reftable`, or cannot be read: git then reads other
   * objects than the ids name. */
  inline bool git_has_replaced_(const std::string & commonDir, bool reftable, size_t oidSize) {
    static constexpr std::string_view PREFIX = "refs/replace/";
    bool held = false;
    if (reftable) {
      GitRefStack stack;
      const auto hold = [&](std::string_view, const GitRefValue &) {
        held = true;
      };
      return !stack.open(commonDir + "/reftable", oidSize) || !stack.each(PREFIX, hold) || held;
    }
    const bool listed = git_list_names_(commonDir + "/refs/replace", [&](std::string_view name) {
      held = held || (name != "." && name != "..");
    });
    if (held || !listed) {
      return true;
    }
    const FileMap map(commonDir + "/packed-refs");
    const std::string_view text(reinterpret_cast<const char *>(map.data()), map.size());
    const auto past = [text](size_t start) noexcept {
      const size_t end = text.find('\n', start);
      return end == std::string_view::npos ? text.size() : end + 1;
    };
    size_t low = past(0);
    if (!text.starts_with('#') || text.substr(0, low).find(" sorted") == std::string_view::npos) {
      return text.find(" refs/replace/") != std::string_view::npos;
    }
    const auto lineOf = [&](size_t at) noexcept {
      const size_t before = at == low ? std::string_view::npos : text.rfind('\n', at - 1);
      return before == std::string_view::npos ? low : std::max(low, before + 1);
    };
    for (size_t high = text.size(); low < high;) {
      size_t start = lineOf(low + ((high - low) / 2));
      while (start != low && text[start] == '^') {  // a peeled id: the line above names its ref
        start = lineOf(start - 1);
      }
      const std::string_view line = text.substr(start, past(start) - start);
      const size_t space = line.find(' ');
      if (space == std::string_view::npos || line.substr(space + 1) < PREFIX) {
        low = start + line.size();
      } else {
        high = start;
      }
    }
    return text.substr(low, past(low) - low).find(" refs/replace/") != std::string_view::npos;
  }

  /** One call's reads of a repository's objects and of its index. */
  class GitRepositoryObjects : NonCopyable {
   public:
    std::shared_ptr<const GitSettings> settings;
    size_t oidSize = 20;
    std::unique_ptr<GitObjectStore> store;  // packs are named by what they hold, and listed again at the first miss
    GitIndexTable index;  // empty until readIndex

    /** Opens the objects of `repository` by `opened`, its settings or null; false where only git can read it, or where
     *  it reads other objects than the ids name (`replaced`: it reads refs/replace). */
    bool open(const GitRepository & repository, std::shared_ptr<const GitSettings> opened, bool replaced) {
      const GitEnv & env = repository.env;
      this->settings = std::move(opened);
      if (this->settings == nullptr || !this->settings->opens() || (env.objects && !git_absolute_(*env.objects))) {
        return false;  // a relative one git reads from two folders
      }
      const GitPlace & place = *this->settings->place;
      this->oidSize = this->settings->oidSize();
      if (replaced && git_has_replaced_(place.commonDir, this->settings->entries.reftable, this->oidSize)) {
        return false;
      }
      this->store = std::make_unique<GitObjectStore>(place.objects, env.alternates, this->oidSize);
      return true;
    }

    /** Reads the index (GitRepository::indexFile), once; false without a work tree, or when it cannot be read whole. */
    bool readIndex(const GitRepository & repository, const std::string & named) {
      if (!this->indexRead_) {
        const std::string path = repository.indexFile(*this->settings, named);
        this->indexRead_ = !path.empty() && !this->settings->top.empty() &&
          this->index.read(path, this->settings->place->gitDir, this->oidSize);
      }
      return this->indexRead_;
    }

    /** The id `name` gives. A full one alone: where a ref's name is to be resolved. */
    bool id(const std::string & name, uint8_t * oid) const noexcept { return git_parse_oid_(name, this->oidSize, oid); }

   private:
    bool indexRead_ = false;
  };

  /** GitIndexTable::expand's `wants` for what is asked of the work tree at `top`: a folder not there holds nothing git
   *  would compare or list, and git itself opens the others alone. */
  struct GitFoldersOnDisk {
    const std::string & top;

    bool operator()(std::string_view folder) const {
      folder.remove_suffix(1);  // a file or a symlink in its place counts too
      return git_entry_kind_(std::string(this->top).append(1, '/').append(folder)) != GitEntryKind::GONE;
    }
  };

  /** The objects an index leads to for what it does not hold itself, opened when the first is needed. For any thread,
   * but that none asks while the index expands. */
  class GitIndexObjects : NonCopyable {
   public:
    GitIndexObjects(const GitRepository & repository, std::shared_ptr<const GitSettings> settings) :
      repository_(repository), settings_(std::move(settings)) {}

    /** GitIndexTable::expand; false too where only git can read the objects. */
    template <typename Wants>
    bool expand(GitIndexTable & index, const Wants & wants) {
      if (!index.sparse()) [[likely]] {
        return true;
      }
      GitObjectStore * const store = this->store_();
      return store != nullptr && index.expand(*store, wants);
    }

    /** GitInIndex, from `index`. */
    GitIndexCopy copy(const GitIndexTable & index, const std::string & name, std::string & text) {
      const GitIndexTable::Entry * const entry = index.copyOf(name);
      if (entry == nullptr) [[likely]] {
        return GitIndexCopy::NONE;
      }
      text.clear();
      const std::scoped_lock lock(this->mutex_);
      GitObjectStore * const store = this->store_();
      if (store == nullptr) {
        return GitIndexCopy::UNKNOWN;
      }
      uint8_t oid[GIT_OID_MAX];
      std::memcpy(oid, entry->oid, store->oidSize());
      if (entry->mode == GIT_MODE_FOLDER) {
        // A folder a sparse index holds as one: git reads the file from its tree.
        const GitIndexCopy found = this->find_(*store, std::string_view(name).substr(entry->size), oid);
        if (found != GitIndexCopy::READ) {
          return found;
        }
      }
      if (git_is_empty_blob_(oid, store->oidSize())) {
        return GitIndexCopy::READ;  // git holds it without a file
      }
      GitObject blob;
      if (!store->read(oid, blob) || blob.type != GIT_OBJECT_BLOB) {
        return GitIndexCopy::UNKNOWN;
      }
      text.assign(reinterpret_cast<const char *>(blob.bytes.get()), blob.size);
      return GitIndexCopy::READ;
    }

   private:
    /** The blob at `path` below the tree `oid`, into `oid`: READ, NONE where no file is there. */
    static GitIndexCopy find_(GitObjectStore & store, std::string_view path, uint8_t * oid) {
      GitObject tree;
      for (;;) {
        if (!store.read(oid, tree) || tree.type != GIT_OBJECT_TREE) {
          return GitIndexCopy::UNKNOWN;
        }
        const std::string_view part = path.substr(0, path.find('/'));
        const uint8_t * at = tree.bytes.get();
        const uint8_t * const end = at + tree.size;
        GitTreeEntry entry;
        do {
          if (at == end) {
            return GitIndexCopy::NONE;
          }
          if (!git_next_tree_entry_(at, end, store.oidSize(), entry)) {
            return GitIndexCopy::UNKNOWN;
          }
        } while (entry.name != part);
        std::memcpy(oid, entry.oid, store.oidSize());
        if (part.size() == path.size()) {
          const uint32_t type = entry.mode >> 12;
          return type == GIT_MODE_TYPE_FOLDER || type == GIT_MODE_TYPE_GITLINK ? GitIndexCopy::NONE
                                                                               : GitIndexCopy::READ;
        }
        if (entry.mode != GIT_MODE_FOLDER) {
          return GitIndexCopy::NONE;
        }
        path.remove_prefix(part.size() + 1);
      }
    }

    GitObjectStore * store_() {
      if (!this->asked_) {
        this->asked_ = true;
        const std::optional<bool> & replaced = this->repository_.env.replaced;
        this->opened_ = replaced && this->objects_.open(this->repository_, std::move(this->settings_), *replaced);
      }
      return this->opened_ ? this->objects_.store.get() : nullptr;
    }

    const GitRepository & repository_;
    std::shared_ptr<const GitSettings> settings_;
    std::mutex mutex_;  // the rest
    GitRepositoryObjects objects_;
    bool asked_ = false;
    bool opened_ = false;
  };

}  // namespace fast_fs_hash

#endif
