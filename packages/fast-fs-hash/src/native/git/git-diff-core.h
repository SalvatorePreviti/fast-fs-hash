/**
 * git-diff-core.h — what changed between two trees, or a tree and the index, as git diff lists it, without a git
 * process: folders of one id are never read.
 */

#ifndef _FAST_FS_HASH_GIT_DIFF_CORE_H
#define _FAST_FS_HASH_GIT_DIFF_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-attribute-core.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "git/git-rename-core.h"
#include "git/git-repository-core.h"
#include "git/git-untracked-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // GitDiffOptions::format: each value's index in the JS side's GIT_DIFF_FORMATS.
  inline constexpr uint8_t GIT_DIFF_RAW = 0;
  inline constexpr uint8_t GIT_DIFF_NAME_STATUS = 2;

  struct GitDiffOptions {
    std::string from;
    std::string to;
    bool toIndex = false;
    uint8_t format = GIT_DIFF_RAW;
    std::string filter;  // the statuses listed, empty for all; a '*': everything where one is among them, else nothing
    bool renames = false;
    bool everything = true;
    std::vector<std::string> folders;  // unless everything
    std::string indexFile;  // empty: the one git reads
    bool replaced = true;  // git reads refs/replace
    bool attributes = true;  // no variable sets config a file's attributes follow
  };

  class GitTreeDiff : NonCopyable {
   public:
    GitTreeDiff(GitRepository & repository, GitRepositoryObjects & objects, const GitDiffOptions & options) :
      options_(options),
      repository_(repository),
      objects_(objects),
      store_(objects.store.get()),
      index_(objects.index) {}

    /** The answer into `out`; false where only git can tell. */
    bool run(std::string & out) {
      const GitDiffOptions & options = this->options_;
      uint8_t from[GIT_OID_MAX];
      uint8_t to[GIT_OID_MAX];
      Frame first{.whole = options.everything};
      if (
        !this->readFolders_() || !this->objects_.id(options.from, from) ||
        !this->store_->readTree(from, first.from.object, from)
      ) {
        return false;
      }
      setTree_(first.from);
      bool same = false;
      if (options.toIndex) {
        if (!this->objects_.readIndex(this->repository_, options.indexFile)) {
          return false;
        }
        first.to.kind = Side::Kind::INDEX;
        first.to.high = static_cast<uint32_t>(this->index_.entries().size());
        first.to.folder = this->index_.root();
        if (first.to.folder != GitIndexTable::NONE) {
          const GitIndexTable::Folder & all = this->index_.folder(first.to.folder);
          same = all.oid != nullptr && all.entries == first.to.high && this->sameOid_(all.oid, from);
        }
      } else {
        if (!this->objects_.id(options.to, to) || !this->store_->readTree(to, first.to.object, to)) {
          return false;
        }
        setTree_(first.to);
        same = this->sameOid_(from, to);
      }
      this->out_ = &out;
      if (same) {
        return true;
      }
      if (!this->walk_(std::move(first))) {
        return false;
      }
      if (options.renames && !this->writeRenamed_()) {
        return false;
      }
      if (!this->listed_ && options.filter.find('*') != std::string::npos) {
        out.clear();
      }
      return out.size() <= GIT_OBJECT_MAX;
    }

   private:
    /** A file or folder of one side. */
    struct Item {
      std::string_view name;
      uint32_t mode = 0;
      const uint8_t * oid = nullptr;  // null: a folder of the index whose id is not known
      uint32_t low = 0;  // a folder of the index: its entries
      uint32_t high = 0;
      uint32_t folder = GitIndexTable::NONE;
      bool indexed = false;  // read from low to high, not by its id
      bool unmerged = false;
      bool whole = true;  // all below it is listed

      bool isFolder() const noexcept { return this->mode == GIT_MODE_FOLDER; }
    };

    /** What a folder holds on one side: a tree's entries, the index's, or nothing. */
    struct Side {
      enum class Kind : uint8_t { NOTHING, TREE, INDEX };
      Kind kind = Kind::NOTHING;
      bool has = false;  // item is one
      GitObject object;
      const uint8_t * at = nullptr;
      const uint8_t * end = nullptr;
      uint32_t low = 0;
      uint32_t high = 0;
      uint32_t folder = GitIndexTable::NONE;
      Item item;
    };

    struct Frame {
      Side from;
      Side to;
      size_t prefix = 0;  // its path's size in path_, the trailing `/` in it
      bool whole = false;  // no more names to match below it
    };

    struct Asked {
      std::string name;
      bool folder;  // ended in `/`: matches no file
    };

    static constexpr size_t DEPTH_MAX = 2048;  // git's own core.maxTreeDepth

    static void setTree_(Side & side) noexcept {
      side.kind = Side::Kind::TREE;
      side.at = side.object.bytes.get();
      side.end = side.at + side.object.size;
    }

    bool sameOid_(const uint8_t * left, const uint8_t * right) const noexcept {
      return std::memcmp(left, right, this->store_->oidSize()) == 0;
    }

    /** options_.folders as names from the top; false when one is not, or git would read it as another. */
    bool readFolders_() {
      GitNameComposer composer(true);
      for (const std::string & folder : this->options_.folders) {
        const std::string framed = "/" + folder + (folder.ends_with('/') ? "" : "/");
        std::string composed = folder;
        if (
          folder.empty() || folder.find('\0') != std::string::npos || framed.find("//") != std::string::npos ||
          framed.find("/./") != std::string::npos || framed.find("/../") != std::string::npos ||
          !composer.compose(composed) || composed != folder
        ) {
          return false;
        }
        const bool slashed = folder.ends_with('/');
        this->asked_.push_back({.name = folder.substr(0, folder.size() - (slashed ? 1 : 0)), .folder = slashed});
      }
      return true;
    }

    /** Whether `item`, at path_'s first `prefix` bytes, is asked for or leads to what is; `whole` is set to which. */
    bool asks_(size_t prefix, Item & item) {
      this->path_.resize(prefix);
      this->path_ += item.name;
      const std::string_view path = this->path_;
      item.whole = false;
      bool leads = false;
      for (const Asked & asked : this->asked_) {
        const std::string_view name = asked.name;
        if (path.starts_with(name) && (path.size() == name.size() || path[name.size()] == '/')) {
          if (path.size() != name.size() || !asked.folder || item.isFolder() || item.mode == GIT_MODE_GITLINK) {
            item.whole = true;
            return true;
          }
        } else if (item.isFolder() && name.size() > path.size() && name[path.size()] == '/' && name.starts_with(path)) {
          leads = true;
        }
      }
      return leads;
    }

    /** The side's next item, of those asked for; false when it cannot be read. */
    bool next_(Side & side, const Frame & frame) {
      do {
        side.item = Item();
        if (side.kind == Side::Kind::TREE) {
          side.has = side.at != side.end;
          GitTreeEntry entry;
          if (side.has) {
            if (!git_next_tree_entry_(side.at, side.end, this->store_->oidSize(), entry)) [[unlikely]] {
              return false;
            }
            side.item.name = entry.name;
            side.item.mode = entry.mode;
            side.item.oid = entry.oid;
          }
        } else {
          if (side.kind == Side::Kind::INDEX && !this->nextIndexed_(side, frame.prefix)) [[unlikely]] {
            return false;
          }
        }
      } while (side.has && !frame.whole && !this->asks_(frame.prefix, side.item));
      return true;
    }

    bool nextIndexed_(Side & side, size_t prefix) {
      const std::vector<GitIndexTable::Entry> & entries = this->index_.entries();
      for (;;) {
        side.has = side.low != side.high;
        if (!side.has) {
          return true;
        }
        const GitIndexTable::Entry & entry = entries[side.low];
        if (entry.size <= prefix) [[unlikely]] {
          return false;
        }
        const std::string_view rest = entry.text().substr(prefix);
        const size_t slash = rest.find('/');
        Item & item = side.item;
        item.name = rest.substr(0, slash);
        if (slash == std::string_view::npos) {
          uint32_t past = side.low + 1;
          while (past != side.high && entries[past].text() == entry.text()) {
            ++past;  // its other stages
          }
          side.low = past;
          if (entry.mode == GIT_MODE_FOLDER) [[unlikely]] {
            return false;
          }
          item.mode = entry.mode;
          item.oid = entry.oid;
          item.unmerged = entry.stage != 0;
          if (entry.intended && !item.unmerged) {
            continue;
          }
          return true;
        }
        if (slash == 0) [[unlikely]] {
          return false;
        }
        item.mode = GIT_MODE_FOLDER;
        if (entry.mode == GIT_MODE_FOLDER) {  // a sparse index's
          item.oid = entry.oid;
          ++side.low;
          return slash + 1 == rest.size();
        }
        const std::string_view folder = entry.text().substr(0, prefix + slash + 1);
        const auto holds = [&](const GitIndexTable::Entry & other) noexcept {
          return other.text().starts_with(folder);
        };
        item.indexed = true;
        item.low = side.low;
        item.folder = this->index_.below(side.folder, item.name);
        if (item.folder != GitIndexTable::NONE) {
          const GitIndexTable::Folder & known = this->index_.folder(item.folder);
          const uint64_t past = uint64_t{side.low} + known.entries;
          if (
            known.oid != nullptr && known.entries != 0 && past <= side.high && holds(entries[past - 1]) &&
            (past == side.high || !holds(entries[past]))
          ) [[likely]] {
            item.oid = known.oid;
            item.high = static_cast<uint32_t>(past);
          }
        }
        if (item.oid == nullptr) {
          const auto first = entries.begin() + side.low;
          item.high = side.low + 1 +
            static_cast<uint32_t>(std::partition_point(first + 1, entries.begin() + side.high, holds) - (first + 1));
        }
        side.low = item.high;
        return true;
      }
    }

    /** Below 0 when `left` comes first in a tree, a folder's name ordered as if it ended in `/`; 0 for one name of one
     *  kind. */
    static int order_(const Item & left, const Item & right) noexcept {
      const size_t common = std::min(left.name.size(), right.name.size());
      if (const int order = std::memcmp(left.name.data(), right.name.data(), common); order != 0) {
        return order;
      }
      const auto after = [common](const Item & item) noexcept {
        return item.name.size() > common ? static_cast<uint8_t>(item.name[common])
                                         : static_cast<uint8_t>(item.isFolder() ? '/' : '\0');
      };
      return after(left) - after(right);
    }

    bool enter_(Side & side, const Item & item) {
      if (item.indexed) {
        side.kind = Side::Kind::INDEX;
        side.low = item.low;
        side.high = item.high;
        side.folder = item.folder;
        return true;
      }
      if (!this->store_->read(item.oid, side.object) || side.object.type != GIT_OBJECT_TREE) {
        return false;
      }
      setTree_(side);
      return true;
    }

    bool walk_(Frame first) {
      std::vector<Frame> frames;
      frames.push_back(std::move(first));
      if (!this->next_(frames.back().from, frames.back()) || !this->next_(frames.back().to, frames.back())) {
        return false;
      }
      while (!frames.empty()) {
        Frame & frame = frames.back();
        if (!frame.from.has && !frame.to.has) {
          frames.pop_back();
          continue;
        }
        const int order = !frame.from.has ? 1 : (!frame.to.has ? -1 : order_(frame.from.item, frame.to.item));
        const Item from = order <= 0 ? frame.from.item : Item();
        const Item to = order >= 0 ? frame.to.item : Item();
        if ((order <= 0 && !this->next_(frame.from, frame)) || (order >= 0 && !this->next_(frame.to, frame))) {
          return false;
        }
        const Item & named = order <= 0 ? from : to;
        if (
          order == 0 && from.mode == to.mode && !to.unmerged && to.oid != nullptr && this->sameOid_(from.oid, to.oid)
        ) {
          continue;
        }
        this->path_.resize(frame.prefix);
        this->path_ += named.name;
        if (!named.isFolder()) {
          if (!this->take_(from, to)) {
            return false;
          }
          continue;
        }
        if (frames.size() == DEPTH_MAX) [[unlikely]] {
          return false;
        }
        this->path_ += '/';
        Frame below{.prefix = this->path_.size(), .whole = named.whole};
        if ((order <= 0 && !this->enter_(below.from, from)) || (order >= 0 && !this->enter_(below.to, to))) {
          return false;
        }
        frames.push_back(std::move(below));
        if (!this->next_(frames.back().from, frames.back()) || !this->next_(frames.back().to, frames.back())) {
          return false;
        }
      }
      return true;
    }

    /** A file changed, its path in path_. */
    bool take_(const Item & from, const Item & to) {
      GitDiffRecord record;
      record.name = this->names_.size();
      record.nameSize = this->path_.size();
      record.fromMode = from.mode;
      record.toMode = to.unmerged ? 0 : to.mode;
      if (from.mode != 0) {
        std::memcpy(record.from, from.oid, this->store_->oidSize());
      }
      if (record.toMode != 0) {
        std::memcpy(record.to, to.oid, this->store_->oidSize());
      }
      record.status = to.unmerged                 ? 'U'
        : from.mode == 0                          ? 'A'
        : to.mode == 0                            ? 'D'
        : ((from.mode ^ to.mode) & 0170000U) != 0 ? 'T'
                                                  : 'M';
      if (this->options_.renames) {
        this->names_ += this->path_;
        this->records_.push_back(record);
      } else {
        this->write_(record, this->path_, {});
      }
      return this->names_.size() + this->out_->size() <= GIT_OBJECT_MAX;
    }

    void write_(const GitDiffRecord & record, std::string_view name, std::string_view source) {
      const std::string & filter = this->options_.filter;
      const bool listed = filter.empty() || filter.find(record.status) != std::string::npos;
      this->listed_ = this->listed_ || listed;
      if (!listed && filter.find('*') == std::string::npos) {
        return;
      }
      std::string & out = *this->out_;
      if (this->options_.format == GIT_DIFF_RAW) {
        char modes[32];
        out.append(
          modes, static_cast<size_t>(std::snprintf(modes, sizeof(modes), ":%06o %06o ", record.fromMode, record.toMode))
        );
        git_append_hex_(out, record.from, this->store_->oidSize());
        out += ' ';
        git_append_hex_(out, record.to, this->store_->oidSize());
        out += ' ';
      }
      if (this->options_.format == GIT_DIFF_RAW || this->options_.format == GIT_DIFF_NAME_STATUS) {
        out += record.status;
        if (record.status == 'R') {
          const uint32_t percent = record.score * 100 / GIT_SCORE_MAX;
          out += static_cast<char>('0' + (percent / 100));
          out += static_cast<char>('0' + (percent / 10 % 10));
          out += static_cast<char>('0' + (percent % 10));
          out += '\0';
          out += source;
        }
        out += '\0';
      }
      out += name;
      out += '\0';
    }

    bool writeRenamed_() {
      const auto contents = [this](const std::vector<std::string> & names) {
        return this->contentsOf_(names);
      };
      if (!GitRenames(*this->store_, this->records_, this->names_, contents).run()) {
        return false;
      }
      const auto nameOf = [this](const GitDiffRecord & record) {
        return std::string_view(this->names_).substr(record.name, record.nameSize);
      };
      for (const GitDiffRecord & record : this->records_) {
        if (!record.moved) {
          this->write_(
            record,
            nameOf(record),
            record.source == GitDiffRecord::NONE ? std::string_view() : nameOf(this->records_[record.source])
          );
        }
      }
      return true;
    }

    /** What the attribute `diff` makes of each file's content. */
    std::vector<GitRenames::Content> contentsOf_(const std::vector<std::string> & names) {
      using Content = GitRenames::Content;
      std::vector<Content> out(names.size(), Content::UNKNOWN);
      GitRepository & repository = this->repository_;
      if (
        !this->options_.attributes || !this->objects_.settings->hasTree() ||
        (!this->options_.toIndex && !this->objects_.readIndex(repository, this->options_.indexFile))
      ) {
        return out;
      }
      const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL);
      if (settings == nullptr) {
        return out;
      }
      const std::string & top = settings->place->top;
      const auto inIndex = [this](const std::string & name) {
        return this->index_.mayHold(name);
      };
      GitAttributeValues values(repository, *settings, top, inIndex, {"diff"});
      for (size_t i = 0; i < names.size(); ++i) {
        if (values.resolve(top + "/" + names[i])) {
          const std::string_view state = values.state(0);
          const auto * const is = state.data();  // the address: `diff=set` names a driver git's config describes
          const bool unspecified =
            is == GIT_ATTRIBUTE_UNSPECIFIED.data() || (is == nullptr && !repository.system().attributesUnknown);
          out[i] = is == GIT_ATTRIBUTE_SET.data() ? Content::TEXT
            : is == GIT_ATTRIBUTE_UNSET.data()    ? Content::BINARY
            : unspecified                         ? Content::AUTO
                                                  : Content::UNKNOWN;
        }
      }
      return out;
    }

    const GitDiffOptions & options_;
    GitRepository & repository_;
    GitRepositoryObjects & objects_;
    GitObjectStore * store_;
    const GitIndexTable & index_;
    std::vector<Asked> asked_;
    std::string path_;
    std::string names_;  // the records'
    std::vector<GitDiffRecord> records_;  // with renames: the changes in order, written once their sources are known
    std::string * out_ = nullptr;
    bool listed_ = false;  // the filter let one through
  };

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_diff_run(GitRepository & repository, const GitDiffOptions & options, std::string & out) {
    GitRepositoryObjects objects;
    return objects.open(repository, repository.open(GitConfigFiles::WORKTREE), options.replaced) &&
      GitTreeDiff(repository, objects, options).run(out);
  }

}  // namespace fast_fs_hash

#endif
