/**
 * git-revision-core.h — what a revision names (gitrevisions(7)): a ref or an id, full or short, then its parents, what
 * it leads to or a path in its tree. The forms that read a reflog, the index or messages are left to git.
 */

#ifndef _FAST_FS_HASH_GIT_REVISION_CORE_H
#define _FAST_FS_HASH_GIT_REVISION_CORE_H

#include "core/NonCopyable.h"
#include "git/git-history-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  class GitRevisions : NonCopyable {
   public:
    /** Which object a short id of several means. */
    enum class Means : uint8_t { ANY, COMMIT, TREE };

    GitRevisions(GitRefStore & refs, GitObjectStore & objects, GitCommitTable & commits) :
      refs_(refs), objects_(objects), commits_(commits), oidSize_(objects.oidSize()) {}

    /** The id `revision` names into `oid`, its object looked for only where the revision says more than a ref's name or
     *  a full id. */
    GitFound resolve(std::string_view revision, uint8_t * oid, Means means = Means::ANY) {
      bool named = false;
      return this->resolve_(revision, oid, means, named);
    }

    /** What a commit is asked for, as git's commands take different names for one. */
    enum class For : uint8_t {
      WALK,  // merge-base, --merged: a short id of several objects is none
      RANGE,  // a...b
      FROM,  // git log's
      NOT,  // git log's, what is left out
    };

    /** The commit `revision` is or leads to; NONE where it names nothing. A named commit's object is read, whatever the
     *  name's form: the graph's word is enough for one a tag or, but in a range, a step leads to. A log takes it for
     * the commit named, not for a tag's. */
    GitFound commit(std::string_view revision, uint32_t & commit, For what) {
      uint8_t oid[GIT_OID_MAX];
      bool named = false;
      const GitFound found = this->resolve_(revision, oid, what == For::WALK ? Means::ANY : Means::COMMIT, named);
      if (found != GitFound::YES) {
        return found == GitFound::UNTOLD ? found : GitFound::NONE;
      }
      const bool log = what == For::FROM || what == For::NOT;
      return this->commits_.peel(oid, log ? GitGraphWord::NAMED : wordFor_(named || what == For::RANGE), commit);
    }

    /** The object of type `type` that `oid` is or leads to, into `oid` and `object`; 0: the first that is no tag. */
    GitFound peel(uint8_t * oid, uint8_t type, GitObject & object) {
      for (size_t depth = 0; depth < GIT_CHAIN_MAX; ++depth) {
        if (!this->objects_.read(oid, object)) {
          return this->commits_.missing(oid, depth != 0);
        }
        if (type == 0 ? object.type != GIT_OBJECT_TAG : object.type == type) {
          return GitFound::YES;
        }
        const bool isCommit = object.type == GIT_OBJECT_COMMIT;
        if (object.type == GIT_OBJECT_BLOB || object.type == GIT_OBJECT_TREE || (isCommit && type != GIT_OBJECT_TREE)) {
          return GitFound::OTHER;
        }
        const std::string_view key = isCommit ? "tree " : "object ";
        if (
          !object.text().starts_with(key) ||
          !git_parse_oid_(object.text().substr(key.size(), this->oidSize_ * 2), this->oidSize_, oid)
        ) {
          return GitFound::UNTOLD;
        }
      }
      return GitFound::UNTOLD;
    }

   private:
    static GitGraphWord wordFor_(bool named) noexcept { return named ? GitGraphWord::LED_TO : GitGraphWord::ALL; }

    /** `named`: no step led to `oid`, whose object may be gone. */
    GitFound resolve_(std::string_view revision, uint8_t * oid, Means means, bool & named) {
      const size_t size = std::min(revision.find_first_of("^~:"), revision.size());
      const std::string_view base = revision.substr(0, size);
      if (base.find("@{") != std::string_view::npos || revision.starts_with(':')) {
        return GitFound::UNTOLD;  // a reflog, an upstream; the index, a message
      }
      const size_t brace = revision.rfind("^{");
      if (
        brace != std::string_view::npos && revision.ends_with('}') && revision.find('}', brace) + 1 < revision.size()
      ) {
        return GitFound::UNTOLD;  // rev^{}:a{b}: git 2.56 takes it for rev^{}
      }
      std::string_view steps = revision.substr(size);
      if (!steps.empty()) {
        means = steps[0] == ':' || steps.starts_with("^{tree}")                           ? Means::TREE
          : steps[0] == '~' || !steps.starts_with("^{") || steps.starts_with("^{commit}") ? Means::COMMIT
                                                                                          : Means::ANY;
      }
      GitFound found = this->start_(base, oid, means);
      named = true;
      while (found == GitFound::YES && !steps.empty()) {
        if (steps[0] == ':') {
          return this->path_(steps.substr(1), oid);
        }
        found = this->step_(steps, oid, named);
        named = false;
      }
      return found;
    }

    GitFound start_(std::string_view base, uint8_t * oid, Means means) {
      if (git_parse_oid_(base, this->oidSize_, oid)) {
        return GitFound::YES;
      }
      if (base.empty()) {
        return GitFound::NONE;
      }
      const std::string ref = this->refs_.find(std::string(base));
      if (this->refs_.failed()) {
        return GitFound::UNTOLD;
      }
      if (git_parse_oid_(std::string_view(ref).substr(0, this->oidSize_ * 2), this->oidSize_, oid)) {
        return GitFound::YES;
      }
      const auto isShort = [](std::string_view text) noexcept {
        return text.size() >= 4 && text.find_first_not_of("0123456789abcdefABCDEF") == std::string_view::npos;
      };
      if (const size_t mark = base.rfind("-g"); mark != std::string_view::npos && isShort(base.substr(mark + 2))) {
        return GitFound::UNTOLD;  // as git describe names a commit: git's versions read it apart
      }
      if (!isShort(base)) {
        return GitFound::NONE;
      }
      // Of more digits than an id has, some versions of git read the first.
      return base.size() < this->oidSize_ * 2 ? this->startShort_(base, oid, means) : GitFound::UNTOLD;
    }

    GitFound startShort_(std::string_view digits, uint8_t * oid, Means means) {
      std::vector<uint8_t> ids;
      if (!this->objects_.matches(digits, ids)) {
        return GitFound::UNTOLD;
      }
      const size_t count = ids.size() / this->oidSize_;
      size_t fit = count == 1 ? 1 : 0;
      size_t at = 0;
      for (size_t i = 0; i < count && count > 1 && means != Means::ANY; ++i) {
        uint8_t peeled[GIT_OID_MAX];
        std::memcpy(peeled, ids.data() + (i * this->oidSize_), this->oidSize_);
        GitObject object;
        const uint8_t type = means == Means::TREE ? GIT_OBJECT_TREE : GIT_OBJECT_COMMIT;
        const GitFound found = this->peel(peeled, type, object);
        if (found == GitFound::UNTOLD) {
          return found;
        }
        if (found == GitFound::YES) {
          ++fit;
          at = i;
        }
      }
      if (fit == 1) {
        std::memcpy(oid, ids.data() + (at * this->oidSize_), this->oidSize_);
        return GitFound::YES;
      }
      return count == 0 && this->objects_.complete() ? GitFound::NONE : GitFound::UNTOLD;
    }

    /** The first of `steps`, `^…` or `~…`, taken off them and followed from `oid`. */
    GitFound step_(std::string_view & steps, uint8_t * oid, bool named) {
      const bool up = steps[0] == '~';
      steps.remove_prefix(1);
      if (!up && steps.starts_with('{')) {
        if (steps.starts_with("{/")) {
          return GitFound::UNTOLD;  // a message
        }
        const size_t end = steps.find('}');
        if (end == std::string_view::npos) {
          return GitFound::NONE;
        }
        const std::string_view type = steps.substr(1, end - 1);
        steps.remove_prefix(end + 1);
        return this->toType_(type, oid);
      }
      uint64_t number = 0;
      size_t digits = 0;
      for (; digits < steps.size() && steps[digits] >= '0' && steps[digits] <= '9'; ++digits) {
        number = (number * 10) + static_cast<uint64_t>(steps[digits] - '0');
        if (number > INT32_MAX) {
          return GitFound::NONE;
        }
      }
      steps.remove_prefix(digits);
      if (!steps.empty() && steps[0] != '^' && steps[0] != '~' && steps[0] != ':') {
        return GitFound::NONE;
      }
      number = digits == 0 ? 1 : number;
      uint32_t commit = 0;
      GitFound found = this->commits_.peel(oid, wordFor_(named), commit);
      for (uint64_t left = up ? number : std::min<uint64_t>(number, 1); left != 0 && found == GitFound::YES; --left) {
        found = this->toParent_(commit, up ? 1 : number);
      }
      if (found == GitFound::YES) {
        std::memcpy(oid, this->commits_.id(commit), this->oidSize_);
      }
      return found;
    }

    /** `commit` made its parent `number`, from 1. */
    GitFound toParent_(uint32_t & commit, uint64_t number) {
      if (!this->commits_.load(commit)) {
        return this->commits_.missing(this->commits_.id(commit));
      }
      uint64_t at = 0;
      uint32_t parent = commit;
      const bool read = this->commits_.eachParent(commit, [&](uint32_t one) {
        parent = ++at == number ? one : parent;
      });
      commit = parent;
      return !read ? GitFound::UNTOLD : at < number ? GitFound::NONE : GitFound::YES;
    }

    GitFound toType_(std::string_view type, uint8_t * oid) {
      if (type == "commit") {
        uint32_t commit = 0;
        const GitFound found = this->commits_.peel(oid, GitGraphWord::NONE, commit);
        if (found == GitFound::YES) {
          std::memcpy(oid, this->commits_.id(commit), this->oidSize_);
        }
        return found;
      }
      GitObject object;
      if (type == "object") {
        return this->objects_.read(oid, object) ? GitFound::YES : this->commits_.missing(oid);
      }
      const uint8_t wanted = type == "tree" ? GIT_OBJECT_TREE
        : type == "blob"                    ? GIT_OBJECT_BLOB
        : type == "tag"                     ? GIT_OBJECT_TAG
                                            : uint8_t{0};
      if (wanted == 0 && !type.empty()) {
        return GitFound::NONE;
      }
      return this->peel(oid, wanted, object);
    }

    /** What `path` names in the tree `oid` leads to. */
    GitFound path_(std::string_view path, uint8_t * oid) {
      if (path.starts_with("./") || path.starts_with("../")) {
        return GitFound::UNTOLD;  // from the folder git runs in
      }
      GitObject tree;
      for (;;) {
        if (const GitFound found = this->peel(oid, GIT_OBJECT_TREE, tree); found != GitFound::YES || path.empty()) {
          return found;
        }
        const std::string_view name = path.substr(0, path.find('/'));
        const uint8_t * at = tree.bytes.get();
        const uint8_t * const end = at + tree.size;
        GitTreeEntry entry;
        do {
          if (at == end) {
            return GitFound::NONE;
          }
          if (!git_next_tree_entry_(at, end, this->oidSize_, entry)) {
            return GitFound::UNTOLD;
          }
        } while (entry.name != name);
        std::memcpy(oid, entry.oid, this->oidSize_);
        if (path.size() == name.size()) {
          return GitFound::YES;
        }
        if (entry.mode != GIT_MODE_FOLDER) {
          return GitFound::NONE;
        }
        path.remove_prefix(name.size() + 1);
        if (path.empty()) {
          return GitFound::YES;
        }
      }
    }

    GitRefStore & refs_;
    GitObjectStore & objects_;
    GitCommitTable & commits_;
    size_t oidSize_;
  };

}  // namespace fast_fs_hash

#endif
