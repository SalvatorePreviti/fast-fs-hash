/**
 * git-revision-core.h — what a revision names (gitrevisions(7)), read from the right as git 2.56 reads one: a ref, an
 * id, full or short, a branch's upstream, then its parents, what it leads to or a path in its tree; or a file of the
 * index. The forms that read a reflog or messages are left to git.
 */

#ifndef _FAST_FS_HASH_GIT_REVISION_CORE_H
#define _FAST_FS_HASH_GIT_REVISION_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-history-core.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"
#include "git/git-remotes-core.h"
#include "git/git-repository-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The revisions of one call, of a repository whose objects are open. */
  class GitRevisions : NonCopyable {
   public:
    /** Which object a short id of several means: one that is or leads to a commit or a tree, or is of the type itself.
     */
    enum class Means : uint8_t { ANY, COMMIT, TREE, COMMIT_ITSELF, TREE_ITSELF, BLOB_ITSELF };

    GitRevisions(GitRepository & repository, GitRepositoryObjects & opened) :
      repository_(repository),
      opened_(opened),
      objects_(*opened.store),
      refs_(*opened.settings),
      commits_(*opened.store),
      oidSize_(opened.oidSize) {}

    /** Asked first; false where only git can read the history. */
    bool open() {
      const GitSettings & settings = *this->opened_.settings;
      return this->commits_.open(settings.place->commonDir, settings.config.commitGraph);
    }

    GitRefStore & refs() noexcept { return this->refs_; }
    GitCommitTable & commits() noexcept { return this->commits_; }

    /** The id `revision` names into `oid`, its object looked for only where the revision says more than a ref's name or
     *  a full id. */
    GitFound resolve(std::string_view revision, uint8_t * oid, Means means = Means::ANY) {
      const bool walks = revision.find_first_of("~^") != std::string_view::npos || revision.starts_with(":/");
      if (walks && !this->repository_.takes(*this->opened_.settings, GIT_READS_PATHS)) {
        return GitFound::UNTOLD;  // git looks for .git/shallow before it reads a commit
      }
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

    /** A step that follows a name: to a commit's parent, or to what an object leads to. */
    struct Step {
      enum class Kind : uint8_t { PARENT, ANCESTOR, TYPE, MESSAGE };
      Kind kind;
      uint32_t number = 0;
      std::string_view type;
      std::string_view whole;  // the text it ends
    };

    /** The `<rev>` and the path of `<rev>:<path>` part at the first `:` in no braces; npos for none. */
    static size_t colonOf_(std::string_view revision) noexcept {
      size_t depth = 0;
      for (size_t i = 0; i < revision.size(); ++i) {
        const char byte = revision[i];
        if ((byte == '@' || byte == '^') && i + 1 < revision.size() && revision[i + 1] == '{') {
          ++i;
          ++depth;
        } else if (depth != 0 && byte == '}') {
          --depth;
        } else if (depth == 0 && byte == ':') {
          return i;
        }
      }
      return std::string_view::npos;
    }

    /** `named`: no step led to `oid`, whose object may be gone. */
    GitFound resolve_(std::string_view revision, uint8_t * oid, Means means, bool & named) {
      const size_t colon = colonOf_(revision);
      if (colon != 0) {
        const GitFound found = this->object_(revision, oid, means, named);
        if (colon == std::string_view::npos || found == GitFound::YES || found == GitFound::UNTOLD) [[likely]] {
          return found;
        }
        const GitFound tree = this->object_(revision.substr(0, colon), oid, Means::TREE, named);
        if (tree != GitFound::YES) {
          return tree;
        }
      }
      named = true;
      revision.remove_prefix(colon + 1);
      return colon == 0 ? this->indexed_(revision, oid) : this->path_(revision, oid);
    }

    /** What `name` and the steps after it lead to, no path among them. */
    GitFound object_(std::string_view name, uint8_t * oid, Means means, bool & named) {
      std::vector<Step> steps;  // the last first
      for (Step step{}; takeStep_(name, step);) {
        steps.push_back(step);
      }
      if (!steps.empty()) {
        const Step & first = steps.back();
        means = first.kind != Step::Kind::TYPE || first.type == "commit" ? Means::COMMIT
          : first.type == "tree"                                         ? Means::TREE
                                                                         : Means::ANY;
      }
      GitFound found = this->start_(name, oid, means);
      named = true;
      for (size_t i = steps.size(); i != 0 && found != GitFound::UNTOLD; --i) {
        const Step & step = steps[i - 1];
        found = found == GitFound::YES ? this->step_(step, oid, named) : found;
        named = false;
        const bool failed = found != GitFound::YES && found != GitFound::UNTOLD;
        if (failed && step.whole.ends_with('}') && step.whole.find("@{") != std::string_view::npos) {
          std::string ref;  // git then reads the braces as the end of a reflog's
          found = this->logged_(step.whole, ref) == GitFound::UNTOLD ? GitFound::UNTOLD : found;
        }
      }
      return found;
    }

    /** Takes the last step off `name`, a number git has no commit for as one past INT32_MAX; false for none. */
    static bool takeStep_(std::string_view & name, Step & step) {
      const size_t mark = name.find_last_not_of("0123456789");
      if (mark != std::string_view::npos && (name[mark] == '~' || name[mark] == '^')) {
        uint64_t number = mark + 1 == name.size() ? 1 : 0;
        for (const char digit : name.substr(mark + 1)) {
          number = std::min<uint64_t>((number * 10) + static_cast<uint64_t>(digit - '0'), UINT32_MAX);
        }
        step = {
          .kind = name[mark] == '~' ? Step::Kind::ANCESTOR : Step::Kind::PARENT,
          .number = static_cast<uint32_t>(number),
          .whole = name,
        };
        name = name.substr(0, mark);
        return true;
      }
      const size_t brace = name.ends_with('}') ? name.rfind("^{") : std::string_view::npos;
      if (brace == std::string_view::npos) [[likely]] {
        return false;
      }
      const std::string_view rest = name.substr(brace + 2);  // what is after the type's own brace, git leaves unread
      const std::string_view type = rest.substr(0, rest.find('}'));
      const bool message = type.starts_with('/');
      if (!message && !type.empty() && type != "object" && type != "tag" && typeOf_(type) == 0) {
        return false;
      }
      step = {.kind = message && type.size() > 1 ? Step::Kind::MESSAGE : Step::Kind::TYPE};
      step.type = message ? "commit" : type;
      step.whole = name;
      name = name.substr(0, brace);
      return true;
    }

    static uint8_t typeOf_(std::string_view type) noexcept {
      return type == "commit" ? GIT_OBJECT_COMMIT
        : type == "tree"      ? GIT_OBJECT_TREE
        : type == "blob"      ? GIT_OBJECT_BLOB
        : type == "tag"       ? GIT_OBJECT_TAG
                              : uint8_t{0};
    }

    GitFound start_(std::string_view name, uint8_t * oid, Means means) {
      if (git_parse_oid_(name, this->oidSize_, oid)) {
        return GitFound::YES;
      }
      if (name.empty()) {
        return GitFound::NONE;
      }
      std::string ref;
      const GitFound found = this->logged_(name, ref);
      if (found != GitFound::NONE) {
        return found == GitFound::YES && !git_parse_oid_(ref, this->oidSize_, oid) ? GitFound::NONE : found;
      }
      const size_t digits = name.find_last_not_of("0123456789abcdefABCDEF") + 1;
      if (digits == 0) {
        return this->startShort_(name, oid, means);
      }
      // <ref>-<count>-g<id>, as git describe names a commit: git takes hexadecimal for a count, and any ref's name
      const std::string_view before = name.substr(0, digits);
      if (!before.ends_with("-g")) {
        return GitFound::NONE;
      }
      const std::string_view counted = before.substr(0, digits - 2);
      const size_t dash = counted.find_last_not_of("0123456789abcdefABCDEF");
      const bool described = dash != std::string_view::npos && dash + 1 != counted.size() && counted[dash] == '-' &&
        git_ref_name_valid_(counted.substr(0, dash));
      return described ? this->startShort_(name.substr(digits), oid, Means::COMMIT_ITSELF) : GitFound::NONE;
    }

    /** The id a line of GitRefStore::find starts with into `ref`. */
    GitFound take_(std::string line, std::string & ref) const {
      ref = std::move(line);
      ref.resize(std::min(ref.size(), this->oidSize_ * 2));
      return this->refs_.failed() ? GitFound::UNTOLD : ref.empty() || ref[0] == ' ' ? GitFound::NONE : GitFound::YES;
    }

    /** The `@{upstream}`, `@{u}` or `@{push}` `text` starts with, in any letters, as written here; empty: none. */
    static std::string_view markOf_(std::string_view text) {
      for (const std::string_view mark : {"@{upstream}", "@{u}", "@{push}"}) {
        if (git_config_is_word_(text.substr(0, mark.size()), mark)) {
          return mark;
        }
      }
      return {};
    }

    /** named_ for a `name` that may end in a place of the ref's reflog. */
    GitFound logged_(std::string_view name, std::string & ref) {
      if (name.starts_with("@{-")) {
        return GitFound::UNTOLD;  // a branch checked out before
      }
      if (name.ends_with('}')) {
        const size_t last = name.substr(0, name.size() - 2).rfind("@{");  // git passes over an empty @{}
        if (last != std::string_view::npos && markOf_(name.substr(last)).empty()) {
          if (last != 0 && name[last + 2] == '-') {
            return GitFound::NONE;
          }
          const GitFound found = last == 0 ? GitFound::YES : this->named_(name.substr(0, last), ref);
          return found == GitFound::YES ? GitFound::UNTOLD : found;  // in its reflog
        }
      }
      return this->named_(name, ref);
    }

    /** The id of the ref `name` means, or of what tracks the branch before a mark, into `ref`. */
    GitFound named_(std::string_view name, std::string & ref) {
      size_t at = name.find("@{");
      if (at == std::string_view::npos) [[likely]] {
        return this->take_(this->refs_.find(std::string(name)), ref);
      }
      std::string_view mark = markOf_(name.substr(at));
      while (mark.empty()) {
        at = name.find("@{", at + 1);
        if (at == std::string_view::npos) {
          return GitFound::NONE;
        }
        mark = markOf_(name.substr(at));
      }
      const std::string_view branch = name.substr(0, at);
      if (at + mark.size() != name.size() || branch.find(':') != std::string_view::npos) {
        return GitFound::NONE;
      }
      return this->tracked_(std::string(branch), mark == "@{push}", ref);
    }

    /** The id of the ref that tracks `branch`'s upstream, or what it is pushed to, into `ref`. */
    GitFound tracked_(std::string branch, bool pushed, std::string & ref) {
      if (!this->readConfig_()) {
        return GitFound::UNTOLD;
      }
      if (!this->remotes_) {
        const GitPlace & place = *this->opened_.settings->place;
        this->remotes_.emplace(this->config_->entries.list, place.commonDir, this->oidSize_ * 2);
      }
      if (!this->remotes_->valid()) {
        return GitFound::NONE;
      }
      if (branch.empty() || branch == "HEAD" || branch == "@") {
        static constexpr std::string_view HEADS = "refs/heads/";
        const GitResolvedRef head = this->refs_.resolve("HEAD");
        if (this->refs_.failed()) {
          return GitFound::UNTOLD;
        }
        if (head.kind == GitRefValue::Kind::BROKEN || !head.target.starts_with(HEADS)) {
          return GitFound::NONE;
        }
        branch = head.target.substr(HEADS.size());
      }
      std::string tracking;
      const GitFound found = pushed ? this->remotes_->pushed(branch, this->refs_, tracking)
                                    : this->remotes_->upstream(branch, this->refs_, tracking);
      return found == GitFound::YES ? this->take_(this->refs_.findShortened(tracking), ref) : found;
    }

    /** The whole config into config_, once; false where git fails on it or only git can tell. */
    bool readConfig_() {
      if (this->config_ == nullptr && this->repository_.systemKnown()) {
        this->config_ = this->repository_.openWhole(GitConfigFiles::ALL, GIT_REV_PARSE);
      }
      return this->config_ != nullptr;
    }

    /** `means` as core.disambiguate has it where nothing else says which object a short id is. */
    GitFound hint_(Means & means) {
      if (!this->readConfig_()) {
        return GitFound::UNTOLD;
      }
      static constexpr std::pair<std::string_view, Means> HINTS[] = {
        {"none", Means::ANY},
        {"commit", Means::COMMIT_ITSELF},
        {"committish", Means::COMMIT},
        {"tree", Means::TREE_ITSELF},
        {"treeish", Means::TREE},
        {"blob", Means::BLOB_ITSELF},
      };
      for (const auto & [key, value] : this->config_->entries.list) {
        if (key == "core.disambiguate") {
          const auto * const hint = std::ranges::find_if(HINTS, [&text = value](const auto & one) {
            return text && git_config_is_word_(*text, one.first);
          });
          if (hint == std::end(HINTS)) {
            return GitFound::NONE;
          }
          means = hint->second;
        }
      }
      return GitFound::YES;
    }

    GitFound startShort_(std::string_view digits, uint8_t * oid, Means means) {
      if (digits.size() < 4 || digits.size() > size_t{GIT_OID_MAX} * 2) {
        return GitFound::NONE;
      }
      std::vector<uint8_t> ids;
      if (!this->objects_.matches(digits, ids)) {
        return GitFound::UNTOLD;
      }
      const size_t count = ids.size() / this->oidSize_;
      if (count == 0) {
        return this->objects_.complete() ? GitFound::NONE : GitFound::UNTOLD;
      }
      size_t fit = count == 1 ? 1 : 0;
      size_t at = 0;
      if (count > 1 && means == Means::ANY) {
        if (const GitFound told = this->hint_(means); told != GitFound::YES) {
          return told;
        }
      }
      for (size_t i = 0; i < count && count > 1 && means != Means::ANY; ++i) {
        const GitFound found = this->fits_(ids.data() + (i * this->oidSize_), means);
        if (found == GitFound::UNTOLD) {
          return found;
        }
        if (found == GitFound::YES) {
          ++fit;
          at = i;
        }
      }
      if (fit != 1) {
        return GitFound::NONE;
      }
      std::memcpy(oid, ids.data() + (at * this->oidSize_), this->oidSize_);
      return GitFound::YES;
    }

    GitFound fits_(const uint8_t * oid, Means means) {
      GitObject object;
      if (means == Means::COMMIT || means == Means::TREE) {
        uint8_t peeled[GIT_OID_MAX];
        std::memcpy(peeled, oid, this->oidSize_);
        return this->peel(peeled, means == Means::TREE ? GIT_OBJECT_TREE : GIT_OBJECT_COMMIT, object);
      }
      if (!this->objects_.read(oid, object)) {
        return this->commits_.missing(oid);
      }
      const uint8_t type = means == Means::COMMIT_ITSELF ? GIT_OBJECT_COMMIT
        : means == Means::TREE_ITSELF                    ? GIT_OBJECT_TREE
                                                         : GIT_OBJECT_BLOB;
      return object.type == type ? GitFound::YES : GitFound::OTHER;
    }

    GitFound step_(const Step & step, uint8_t * oid, bool named) {
      if (step.kind == Step::Kind::TYPE || step.kind == Step::Kind::MESSAGE) {
        const GitFound found = this->toType_(step.type, oid);
        return found == GitFound::YES && step.kind == Step::Kind::MESSAGE ? GitFound::UNTOLD : found;
      }
      if (step.number > INT32_MAX) {
        return GitFound::NONE;
      }
      const bool up = step.kind == Step::Kind::ANCESTOR;
      uint32_t commit = 0;
      GitFound found = this->commits_.peel(oid, wordFor_(named), commit);
      for (uint32_t left = up ? step.number : std::min(step.number, 1U); left != 0 && found == GitFound::YES; --left) {
        found = this->toParent_(commit, up ? 1 : step.number);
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
      return this->peel(oid, typeOf_(type), object);
    }

    /** `path` from the top into `out`: as it stands, or where it starts at `./` or `../`, from the folder git runs in;
     *  false where git fails: without a work tree, or outside it. */
    bool fromTop_(std::string_view path, std::string & out) const {
      if (!path.starts_with("./") && !path.starts_with("../")) {
        out = path;
        return true;
      }
      const GitSettings & settings = *this->opened_.settings;
      const std::string & top = settings.top;
      const std::string & root = settings.place->root;
      if (top.empty() || !watch_root_covers(top, root)) {
        return false;
      }
      out = root.substr(std::min(root.size(), top.size() + (top.ends_with('/') ? 0 : 1)));
      if (!GitNameComposer(settings.config.precomposeUnicode).compose(out)) {
        return false;
      }
      out += out.empty() ? "" : "/";
      while (!path.empty()) {
#ifndef _WIN32
        const size_t end = std::min(path.find('/'), path.size());
#else
        const size_t end = std::min(path.find_first_of("/\\"), path.size());
#endif
        const std::string_view part = path.substr(0, end);
        if (part == "..") {
          if (out.empty()) {
            return false;
          }
          out.pop_back();
          out.resize(out.rfind('/') + 1);  // none: npos, so 0
        } else if (!part.empty() && part != ".") {
          out.append(part).append(end == path.size() ? "" : "/");
        }
        path.remove_prefix(std::min(end + 1, path.size()));
      }
      return true;
    }

    /** The file `asked`, `<stage>:<path>` or a path, of the index. */
    GitFound indexed_(std::string_view asked, uint8_t * oid) {
      uint8_t stage = 0;
      if (asked.size() > 1 && asked[0] == '/') {
        return GitFound::UNTOLD;  // a message
      }
      if (asked.size() > 1 && asked[1] == ':' && asked[0] >= '0' && asked[0] <= '3') {
        stage = static_cast<uint8_t>(asked[0] - '0');
        asked.remove_prefix(2);
      }
      std::string path;
      if (!this->fromTop_(asked, path)) {
        return GitFound::NONE;
      }
      const std::optional<std::string> & file = this->repository_.env.indexFile;
      if (
        (this->opened_.settings->top.empty() && file && !git_absolute_(*file)) ||
        !this->opened_.readIndex(this->repository_, std::string(), true)
      ) {
        return GitFound::UNTOLD;
      }
      GitIndexTable & index = this->opened_.index;
      const GitIndexTable::Entry * entry = index.at(path, stage);
      if (entry == nullptr && stage == 0 && index.collapses(path)) [[unlikely]] {
        const auto holds = [&path](std::string_view folder) {
          return path.starts_with(folder);
        };
        if (!GitIndexObjects(this->opened_).expand(index, holds)) {
          return GitFound::UNTOLD;
        }
        entry = index.at(path, stage);
      }
      if (entry != nullptr) {
        std::memcpy(oid, entry->oid, this->oidSize_);
      }
      return entry == nullptr ? GitFound::NONE : GitFound::YES;
    }

    /** What `asked` names in the tree `oid` leads to. */
    GitFound path_(std::string_view asked, uint8_t * oid) {
      std::string full;
      if (!this->fromTop_(asked, full)) {
        return GitFound::NONE;
      }
      std::string_view path = full;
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

    GitRepository & repository_;
    GitRepositoryObjects & opened_;
    GitObjectStore & objects_;
    GitRefStore refs_;
    GitCommitTable commits_;
    size_t oidSize_;
    std::shared_ptr<const GitSettings> config_;  // the whole one, once a revision asks for it
    std::optional<GitRemotes> remotes_;  // config_'s
  };

}  // namespace fast_fs_hash

#endif
