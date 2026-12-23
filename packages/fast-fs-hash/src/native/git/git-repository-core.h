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

  /** What git reads other objects for in `repository`, of `settings`, into `out`; false where it fails to tell. */
  inline bool git_replacements_(GitRepository & repository, const GitSettings & settings, GitReplacements & out) {
    if (!repository.env.replaceBase) {
      return true;
    }
    GitFileStamp none = repository.unreplacing();
    const bool read = GitRefStore(settings, repository.revalidate).replacements(*repository.env.replaceBase, out, none);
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
      const int maxTreeDepth = opened == nullptr ? 0 : opened->config.maxTreeDepth;
      return this->open(repository, std::move(opened), maxTreeDepth);
    }

    /** open, trees walked as deep as `maxTreeDepth` allows: core.maxTreeDepth of the whole config, where the call
     *  reads one beside `opened`. */
    bool open(GitRepository & repository, std::shared_ptr<const GitSettings> opened, int maxTreeDepth) {
      const GitEnv & env = repository.env;
      this->settings = std::move(opened);
      if (this->settings == nullptr || !this->settings->opens() || this->settings->refsFolder().empty()) {
        return false;
      }
      const GitPlace & place = *this->settings->place;
      this->oidSize = this->settings->oidSize();
      this->grafts = env.graftFile ? this->settings->fromStart(*env.graftFile) : place.commonDir + "/info/grafts";
      this->shallow = env.shallowFile ? this->settings->fromStart(*env.shallowFile) : place.commonDir + "/shallow";
      this->store = std::make_unique<GitObjectStore>(
        // Found from the folder asked (GitPlace), read from the one git goes to
        env.objects ? this->settings->fromStart(*env.objects) : place.objects,
        env.alternates,
        this->settings->startedIn(),
        this->oidSize,
        [&repository, settings = this->settings](GitReplacements & out) {
          return git_replacements_(repository, *settings, out);
        },
        [&repository](const std::vector<std::string> & folders, size_t oidSize, bool relist) {
          return repository.packs(folders, oidSize, relist);
        },
        maxTreeDepth,
        [&repository] {  // every config file's, as promisor-remote.c reads them, whatever the call read
          const std::shared_ptr<const GitSettings> whole =
            repository.openWhole(GitConfigFiles::ALL, GIT_READS_DEFAULT | GIT_READS_SETTINGS | GIT_READS_PROMISORS);
          return whole == nullptr || whole->config.promisor;
        }
      );
      return true;
    }

    /** Reads the index (GitRepository::indexFile), once; false when it cannot be read whole, or without a work tree for
     *  a command that `enters` it. */
    bool readIndex(GitRepository & repository, const std::string & named, bool enters = true) {
      if (!this->indexRead_) {
        const std::string path = repository.indexFile(*this->settings, named, enters);
        this->indexRead_ = !path.empty() && (!enters || !this->settings->top.empty()) &&
          this->index.read(repository.index(*this->settings, path), this->settings->place->gitDir, this->oidSize);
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
      return git_entry_kind_(watch_child_path(this->top, folder)) != GitEntryKind::GONE;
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
    bool expand(GitIndexTable & index, const Wants & wants, const Keep & keep = {}, bool asLsFiles = false) {
      return !index.sparse() ||
        index.expand(
          [this] {
            return this->opened_();
          },
          wants,
          keep,
          asLsFiles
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
        return GitIndexCopy::READ;  // its id gives its content, its file gone or not
      }
      GitObject blob;
      const bool read = store->read(oid, blob);
      if (!read || blob.type != GIT_OBJECT_BLOB) [[unlikely]] {
        store->lost(oid, read);
        return read ? GitIndexCopy::NONE : GitIndexCopy::UNKNOWN;  // NONE: as git has it of one replaced by another
      }
      text.assign(reinterpret_cast<const char *>(blob.bytes.get()), blob.size);
      return GitIndexCopy::READ;
    }

    /** GitObjectStore::readStart of the blob `oid`, in a store no object replaces (where the id and the bytes read
     *  for it are of one object); false where it does not read so. */
    bool start(const uint8_t * oid, size_t want, GitObject & out) {
      const std::scoped_lock lock(this->mutex_);
      GitObjectStore * const store = this->opened_();
      return store != nullptr && store->plain() && store->readStart(oid, want, out);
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
        if (const bool read = store.read(oid, tree); !read || tree.type != GIT_OBJECT_TREE) [[unlikely]] {
          store.lost(oid, read);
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
          if (!git_next_tree_entry_(at, end, store.oidSize(), entry)) [[unlikely]] {
            store.unparsed(oid);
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
