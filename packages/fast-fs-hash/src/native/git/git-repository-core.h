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
#include "git/git-refs-core.h"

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

  /** The path of `file`, named by a variable of the environment, from where git runs: the top of the work tree, or
   *  outside it the folder it was started in. */
  inline std::string git_from_where_it_runs_(const GitSettings & settings, const std::string & file) {
    const std::string & root = settings.place->root;
    const bool inside = !settings.top.empty() && watch_root_covers(settings.top, root);
    return file.empty() || git_absolute_(file) ? file : (inside ? settings.top : root) + "/" + file;
  }

  /** What git reads other objects for in `repository`, of `settings`, into `out`; false where it fails to tell. */
  inline bool git_replacements_(GitRepository & repository, const GitSettings & settings, GitReplacements & out) {
    if (!repository.env.replaceBase) {
      return true;
    }
    GitFileStamp none = repository.unreplacing();
    const bool read = GitRefStore(settings).replacements(*repository.env.replaceBase, out, none);
    repository.unreplacing(none);
    if (read && out.empty()) {
      return true;
    }
    // Any file of the config may turn them off, and only here is it worth reading whole
    const std::shared_ptr<const GitSettings> whole =
      repository.openWhole(GitConfigFiles::ALL, GIT_READS_DEFAULT | GIT_READS_SETTINGS);
    if (whole == nullptr) {
      return false;
    }
    if (!whole->config.replaceRefs) {
      out = {};
      return true;
    }
    return read;
  }

  /** One call's reads of a repository's objects and of its index. */
  class GitRepositoryObjects : NonCopyable {
   public:
    std::shared_ptr<const GitSettings> settings;
    size_t oidSize = 20;
    std::unique_ptr<GitObjectStore> store;  // packs are named by what they hold, and listed again at the first miss
    GitIndexTable index;  // empty until readIndex
    std::string grafts;  // the path of git's graft file, empty for none
    std::string shallow;  // the shallow one's

    /** Opens the objects of `repository` by `opened`, its settings or null; false where only git can read it. */
    bool open(GitRepository & repository, std::shared_ptr<const GitSettings> opened) {
      const GitEnv & env = repository.env;
      this->settings = std::move(opened);
      if (
        this->settings == nullptr || !this->settings->opens() ||
        (env.objects && !git_absolute_(*env.objects))  // git reads a relative one from two folders
      ) {
        return false;
      }
      const GitPlace & place = *this->settings->place;
      this->oidSize = this->settings->oidSize();
      this->grafts =
        env.graftFile ? git_from_where_it_runs_(*this->settings, *env.graftFile) : place.commonDir + "/info/grafts";
      this->shallow =
        env.shallowFile ? git_from_where_it_runs_(*this->settings, *env.shallowFile) : place.commonDir + "/shallow";
      this->store = std::make_unique<GitObjectStore>(
        place.objects, env.alternates, this->oidSize, [&repository, settings = this->settings](GitReplacements & out) {
          return git_replacements_(repository, *settings, out);
        }
      );
      return true;
    }

    /** Reads the index (GitRepository::indexFile), once; false when it cannot be read whole, or without a work tree
     *  unless `treeless`: a revision names an entry of it there too. */
    bool readIndex(const GitRepository & repository, const std::string & named, bool treeless = false) {
      if (!this->indexRead_) {
        const std::string path = repository.indexFile(*this->settings, named);
        this->indexRead_ = !path.empty() && (treeless || !this->settings->top.empty()) &&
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

  /** The objects an index leads to for what it does not hold itself. Copies are for any thread, but none while the
   * index expands. */
  class GitIndexObjects : NonCopyable {
   public:
    /** Opens its own at the first one read. */
    GitIndexObjects(GitRepository & repository, std::shared_ptr<const GitSettings> settings) :
      repository_(&repository), settings_(std::move(settings)) {}

    /** Reads those of `opened`, whose thread then asks alone. */
    explicit GitIndexObjects(const GitRepositoryObjects & opened) : store_(opened.store.get()) {}

    /** GitIndexTable::expand; false too where only git can read the objects. */
    template <typename Wants, typename Keep = GitIndexAll>
    bool expand(GitIndexTable & index, const Wants & wants, const Keep & keep = {}) {
      return !index.sparse() ||
        index.expand(
          [this] {
            return this->opened_();
          },
          wants,
          keep
        );
    }

    /** GitInIndex, by the `entry` GitIndexTable gives for `name`. */
    GitIndexCopy copy(const GitIndexTable::Entry * entry, const std::string & name, std::string & text) {
      if (entry == nullptr || entry->mode >> 12 == GIT_MODE_TYPE_GITLINK) [[likely]] {
        return GitIndexCopy::NONE;
      }
      text.clear();
      const std::scoped_lock lock(this->mutex_);
      GitObjectStore * const store = this->opened_();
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
      if (git_is_empty_blob_(oid, store->oidSize()) && (store->plain() || store->real(oid) == oid)) {
        return GitIndexCopy::READ;  // git holds it without a file
      }
      GitObject blob;
      if (!store->read(oid, blob)) {
        return GitIndexCopy::UNKNOWN;
      }
      if (blob.type != GIT_OBJECT_BLOB) {
        return GitIndexCopy::NONE;  // as git has it of a blob replaced by another object
      }
      text.assign(reinterpret_cast<const char *>(blob.bytes.get()), blob.size);
      return GitIndexCopy::READ;
    }

    /** Makes `oid` the id of what git reads for it; false where git fails to, or only git can tell. */
    bool real(uint8_t * oid) {
      const std::scoped_lock lock(this->mutex_);
      if (!this->plain_) {  // the refs tell, also of objects only git can open
        GitReplacements some;
        this->plain_ = this->store_ != nullptr
          ? this->store_->plain()
          : git_replacements_(*this->repository_, *this->settings_, some) && some.empty();
      }
      if (*this->plain_) {
        return true;
      }
      GitObjectStore * const store = this->opened_();
      const uint8_t * const read = store != nullptr && !store->plain() ? store->real(oid) : nullptr;
      GitObject object;
      if (read == nullptr || (read != oid && !store->readSize(oid, object))) {
        return false;
      }
      std::memmove(oid, read, store->oidSize());
      return true;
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

    GitObjectStore * opened_() {
      if (this->repository_ != nullptr && !this->asked_) {
        this->asked_ = true;
        if (this->objects_.open(*this->repository_, this->settings_)) {
          this->store_ = this->objects_.store.get();
        }
      }
      return this->store_;
    }

    GitRepository * repository_ = nullptr;  // null: store_ was given
    std::shared_ptr<const GitSettings> settings_;
    std::mutex mutex_;  // the rest
    bool asked_ = false;  // objects_ to open
    std::optional<bool> plain_;  // whether nothing is replaced, once asked
    GitRepositoryObjects objects_;
    GitObjectStore * store_ = nullptr;
  };

}  // namespace fast_fs_hash

#endif
