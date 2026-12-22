/**
 * git-tree-core.h — a tree's entries as git ls-tree --full-tree -z prints them, read from git's objects.
 */

#ifndef _FAST_FS_HASH_GIT_TREE_CORE_H
#define _FAST_FS_HASH_GIT_TREE_CORE_H

#include "core/NonCopyable.h"
#include "git/git-objects-core.h"
#include "git/git-untracked-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  class GitTreeList : NonCopyable {
   public:
    /** `recursive`: ls-tree -r; `trees`: -t, each folder entered before what is in it; `everything`, else the `names`
     * alone, each from the top, composed as git composes them by core.precomposeUnicode (`precompose`); without
     * `recursive`, names beside `everything` have git enter the folders on their way. */
    GitTreeList(
      GitObjectStore & objects,
      bool recursive,
      bool trees,
      bool everything,
      std::vector<std::string> names,
      bool precompose
    ) :
      objects_(objects),
      names_(std::move(names)),
      recursive_(recursive),
      trees_(trees),
      everything_(everything),
      precompose_(precompose) {}

    /** The entries of `tree`, the object `oid` read, into `out`; false where only git can tell. */
    bool run(GitObject tree, const uint8_t * oid, std::string & out) {
      GitNameComposer composer(this->precompose_);
      if (
        !std::ranges::all_of(
          this->names_,
          [&](std::string & name) {
            return git_names_from_top_(name, composer);
          }
        ) ||
        this->objects_.deeper(0)
      ) {
        return false;
      }
      this->enter_(std::move(tree), oid, this->everything_);
      while (!this->folders_.empty()) {
        Folder & folder = this->folders_.back();
        if (folder.at == folder.end) {
          this->folders_.pop_back();
          continue;
        }
        GitTreeEntry entry;
        if (!git_next_tree_entry_(folder.at, folder.end, this->objects_.oidSize(), entry)) [[unlikely]] {
          this->objects_.unparsed(folder.oid);
          return false;
        }
        this->path_.resize(folder.prefix);
        this->path_ += entry.name;
        const Asked asked = folder.whole && (this->recursive_ || this->names_.empty())
          ? Asked{.itself = true}
          : this->asks_(entry.mode, folder.whole);
        if (entry.mode == GIT_MODE_FOLDER && (asked.below || (this->recursive_ && asked.itself))) {
          GitObject below;
          if (this->objects_.deeper(this->folders_.size()) || !this->objects_.readParsed(entry.oid, below))
            [[unlikely]] {
            return false;
          }
          if (this->trees_) {
            this->write_(entry, out);
          }
          this->path_ += '/';
          this->enter_(std::move(below), entry.oid, this->recursive_ ? asked.itself : folder.whole);
        } else if (asked.itself) {
          this->write_(entry, out);
        }
      }
      return true;
    }

   private:
    struct Folder {
      GitObject object;
      const uint8_t * oid;  // its id, in the bytes of the folder above or the caller's
      const uint8_t * at;
      const uint8_t * end;
      size_t prefix;  // path_'s bytes that lead into it
      bool whole;  // everything in it is asked for
    };

    struct Asked {
      bool itself = false;  // it, or a folder it is in
      bool below = false;  // what is in it, by name
    };

    /** Puts the folder path_ leads into, `object` read for `oid`, on the stack. */
    void enter_(GitObject object, const uint8_t * oid, bool whole) {
      const uint8_t * const at = object.bytes.get();
      const uint8_t * const end = at + object.size;
      this->folders_.push_back(
        {.object = std::move(object), .oid = oid, .at = at, .end = end, .prefix = this->path_.size(), .whole = whole}
      );
    }

    /** What names_ ask of the entry at path_, in a folder asked whole or not. */
    Asked asks_(uint32_t mode, bool whole) const {
      Asked asked{.itself = whole};
      const std::string_view path = this->path_;
      for (const std::string_view name : this->names_) {
        if (path.starts_with(name) && (path.size() == name.size() || name.ends_with('/') || path[name.size()] == '/')) {
          asked.itself = true;
        } else if (name.starts_with(path) && name[path.size()] == '/') {
          const bool isFolder = mode == GIT_MODE_FOLDER;
          asked.below = asked.below || isFolder;
          asked.itself = asked.itself || (name.size() == path.size() + 1 && (mode == GIT_MODE_GITLINK || isFolder));
        }
      }
      return asked;
    }

    void write_(const GitTreeEntry & entry, std::string & out) const {
      for (unsigned shift = 18; shift != 0; shift -= 3) {
        out += static_cast<char>('0' + ((entry.mode >> (shift - 3)) & 7U));
      }
      out += entry.mode == GIT_MODE_FOLDER ? " tree " : entry.mode == GIT_MODE_GITLINK ? " commit " : " blob ";
      git_append_hex_(out, entry.oid, this->objects_.oidSize());
      out += '\t';
      out += this->path_;
      out += '\0';
    }

    GitObjectStore & objects_;
    std::vector<std::string> names_;
    bool recursive_;
    bool trees_;
    bool everything_;
    bool precompose_;
    std::vector<Folder> folders_;
    std::string path_;
  };

}  // namespace fast_fs_hash

#endif
