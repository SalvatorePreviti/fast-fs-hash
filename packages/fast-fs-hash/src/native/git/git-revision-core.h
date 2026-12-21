/**
 * git-revision-core.h — what a revision names (gitrevisions(7)), read from the right as git 2.56 reads one: a ref, an
 * id, full or short, a branch's upstream, what a ref was by its reflog, then its parents, what it leads to or a path in
 * its tree; or a file of the index, or the youngest commit of a message.
 */

#ifndef _FAST_FS_HASH_GIT_REVISION_CORE_H
#define _FAST_FS_HASH_GIT_REVISION_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-date-core.h"
#include "git/git-files.h"
#include "git/git-history-core.h"
#include "git/git-index-core.h"
#include "git/git-message-core.h"
#include "git/git-objects-core.h"
#include "git/git-reflog-core.h"
#include "git/git-refs-core.h"
#include "git/git-remotes-core.h"
#include "git/git-repository-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The revisions of one call, of a repository whose objects are open. */
  class GitRevisions : NonCopyable {
   public:
    /** Which object a short id of several means: one that is or leads to a commit or a tree, or is of the type itself.
     */
    enum class Means : uint8_t { ANY, COMMIT, TREE, COMMIT_ITSELF, TREE_ITSELF, BLOB_ITSELF };

    /** `mapped`: GitCommitTable::Sources's. */
    GitRevisions(GitRepository & repository, GitRepositoryObjects & opened, bool mapped = true) :
      repository_(repository),
      opened_(opened),
      objects_(*opened.store),
      refs_(*opened.settings),
      commits_(
        *opened.store,
        {.grafts = opened.grafts,
         .shallow = opened.shallow,
         .graph = opened.settings->config.commitGraph,
         .mapped = mapped,
         .openGraph =
           [&repository](const std::vector<std::string> & folders, size_t oidSize) {
             return repository.commitGraph(folders, oidSize);
           }}
      ),
      oidSize_(opened.oidSize) {}

    GitRefStore & refs() noexcept { return this->refs_; }
    GitCommitTable & commits() noexcept { return this->commits_; }

    /** The id `revision` names into `oid`, its object looked for only where the revision says more than a ref's name or
     *  a full id. */
    GitFound resolve(std::string_view revision, uint8_t * oid, Means means = Means::ANY) {
      const bool walks = revision.find_first_of("~^") != std::string_view::npos || revision.starts_with(":/");
      if (walks && !this->repository_.takes(*this->opened_.settings, GIT_READS_PATHS)) {
        return GitFound::UNTOLD;  // git looks for .git/shallow before it reads a commit
      }
      return this->resolve_(revision, oid, means);
    }

    /** What a commit is asked for, as git's commands take different names for one. */
    enum class For : uint8_t {
      WALK,  // merge-base, --merged: a short id of several objects is none
      RANGE,  // a...b
      FROM,  // git log's
      NOT,  // git log's, what is left out
    };

    /** The commit `revision` is or leads to; NONE where it names nothing. */
    GitFound commit(std::string_view revision, uint32_t & commit, For what) {
      uint8_t oid[GIT_OID_MAX];
      const GitFound found = this->resolve_(revision, oid, what == For::WALK ? Means::ANY : Means::COMMIT);
      if (found != GitFound::YES) {
        return found == GitFound::UNTOLD ? found : GitFound::NONE;
      }
      return this->commits_.peel(oid, commit);
    }

    /** The object of type `type` that `oid` is or leads to, into `oid` and `object`; 0: the first that is no tag. Git
     *  parses each commit on the way, but `inPath`. `entry`: `oid` is a tree's entry (GitObjectStore::misled). */
    GitFound peel(uint8_t * oid, uint8_t type, GitObject & object, bool inPath, bool entry) {
      GitChain chain = this->objects_.chain(oid, entry);
      uint8_t told = entry ? GIT_OBJECT_TREE : 0;  // a folder entry's mode says tree (GitObjectStore::readTree)
      for (size_t depth = 0; depth < GIT_CHAIN_MAX; ++depth) {
        const bool read = this->objects_.read(oid, object);
        this->objects_.hop(chain, oid);
        if (!read) {
          this->objects_.misled(chain, oid, depth, GitChainFault::GONE);
          return depth == 0 ? this->commits_.missing(oid) : GitFound::UNTOLD;
        }
        if (told != 0 && told != object.type) [[unlikely]] {
          this->objects_.misled(chain, oid, depth, GitChainFault::MISTYPED);
        }
        const bool isCommit = object.type == GIT_OBJECT_COMMIT;
        if (!inPath && ((told != 0 && told != object.type) || !this->commits_.hold(oid, object.type))) {
          return GitFound::MISTAKEN;
        }
        if (!inPath && object.mistaken) {
          return GitFound::MISTAKEN;
        }
        if (isCommit && !inPath && !this->commits_.open()) {
          return GitFound::UNTOLD;
        }
        if (type == 0 ? object.type != GIT_OBJECT_TAG : object.type == type) {
          return GitFound::YES;
        }
        if (object.type == GIT_OBJECT_BLOB || object.type == GIT_OBJECT_TREE) {
          this->objects_.misled(chain, oid, depth, GitChainFault::ENDS);
          return GitFound::OTHER;
        }
        if (!git_led_to_(object, this->oidSize_, oid, told)) {
          this->objects_.unparsed(oid);
          return GitFound::UNTOLD;
        }
      }
      return GitFound::UNTOLD;
    }

    /** What `path`, from the top, names in the tree `oid` leads to, into `oid` and its entry's mode into `mode`, where
     *  given (tree-walk.c get_tree_entry). */
    GitFound entry(std::string_view path, uint8_t * oid, uint32_t * mode = nullptr) {
      GitObject tree;
      for (bool entered = false;; entered = true) {
        const GitFound found = this->peel(oid, GIT_OBJECT_TREE, tree, true, entered);
        if (found != GitFound::YES || path.empty()) {
          return found;
        }
        const std::string_view name = path.substr(0, path.find('/'));
        const uint8_t * at = tree.bytes.get();
        const uint8_t * const end = at + tree.size;
        GitTreeEntry item;
        do {
          if (at == end) {
            return GitFound::NONE;
          }
          if (!git_next_tree_entry_(at, end, this->oidSize_, item)) [[unlikely]] {
            this->objects_.unparsed(oid);
            return GitFound::UNTOLD;
          }
        } while (item.name != name);
        std::memcpy(oid, item.oid, this->oidSize_);
        if (mode != nullptr) {
          *mode = item.mode;
        }
        if (path.size() == name.size()) {
          return GitFound::YES;
        }
        if (item.mode != GIT_MODE_FOLDER) {
          return GitFound::NONE;
        }
        path.remove_prefix(name.size() + 1);
        if (path.empty()) {
          return GitFound::YES;
        }
      }
    }

   private:
    /** A step that follows a name: to a commit's parent, or to what an object leads to. */
    struct Step {
      enum class Kind : uint8_t { PARENT, ANCESTOR, TYPE, MESSAGE };
      Kind kind;
      uint32_t number = 0;
      std::string_view type;
      std::string_view whole;  // the text it ends
      std::string_view text;  // of a MESSAGE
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

    /** Whether a name that came to `found` is read no other way. */
    static bool isLast_(GitFound found) noexcept { return found == GitFound::ENDED || found == GitFound::UNTOLD; }

    GitFound resolve_(std::string_view revision, uint8_t * oid, Means means) {
      this->refs_.renew();
      const size_t colon = colonOf_(revision);
      if (colon != 0) {
        const GitFound found = this->object_(revision, oid, means);
        if (colon == std::string_view::npos || found == GitFound::YES || isLast_(found)) [[likely]] {
          return found;
        }
        const GitFound tree = this->object_(revision.substr(0, colon), oid, Means::TREE);
        if (tree != GitFound::YES) {
          return tree;
        }
      }
      revision.remove_prefix(colon + 1);
      return colon == 0 ? this->indexed_(revision, oid) : this->path_(revision, oid);
    }

    /** What `name` and the steps after it lead to, no path among them. */
    GitFound object_(std::string_view name, uint8_t * oid, Means means) {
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
      for (size_t i = steps.size(); i != 0 && !isLast_(found); --i) {
        const Step & step = steps[i - 1];
        found = found == GitFound::YES ? this->step_(step, oid) : found;
        const bool failed = found != GitFound::YES && !isLast_(found);
        if (failed && step.whole.ends_with('}') && step.whole.find("@{") != std::string_view::npos) {
          found = this->ref_(step.whole, oid);  // git then reads the braces as the end of a reflog's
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
      step.text = message ? rest.substr(1, rest.size() - 2) : std::string_view();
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
      if (const GitFound found = this->ref_(name, oid); found != GitFound::NONE) {
        return found;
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

    /** The id a line of GitRefStore::find starts with into `oid`. */
    GitFound take_(std::string_view line, uint8_t * oid) const {
      if (this->refs_.failed()) {
        return GitFound::UNTOLD;
      }
      return git_parse_oid_(line.substr(0, this->oidSize_ * 2), this->oidSize_, oid) ? GitFound::YES : GitFound::NONE;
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

    /** The id of the ref `name` means into `oid`, or what that ref was at the place of its reflog `name` ends in. */
    GitFound ref_(std::string_view name, uint8_t * oid) {
      if (name.ends_with('}')) {
        const size_t last = name.substr(0, name.size() - 2).rfind("@{");  // git passes over an empty @{}
        if (last != std::string_view::npos && markOf_(name.substr(last)).empty()) {
          if (name[last + 2] != '-') {
            return this->logged_(name.substr(0, last), name.substr(last + 2, name.size() - last - 3), oid);
          }
          return last == 0 ? this->checkedOut_(name, oid) : GitFound::NONE;
        }
      }
      if (name.find("@{") == std::string_view::npos) [[likely]] {
        return this->take_(this->refs_.find(std::string(name)), oid);
      }
      std::string ref;
      bool full = false;
      const GitFound found = this->expand_(name, ref, full);
      return found != GitFound::YES ? found
                                    : this->take_(full ? this->refs_.findShortened(ref) : this->refs_.find(ref), oid);
    }

    /** What `name`, `@{-<n>}` and maybe more that ends in a brace, names: a commit checked out whatever follows. */
    GitFound checkedOut_(std::string_view name, uint8_t * oid) {
      std::string branch;
      size_t length = 0;
      const GitFound found = this->before_(name, branch, length);
      if (found != GitFound::YES) {
        return found;
      }
      if (git_parse_oid_(branch, this->oidSize_, oid)) {
        return hasEmptyPart_(name) ? GitFound::NONE : GitFound::YES;
      }
      return length == name.size() ? this->take_(this->refs_.find(branchOf_(std::move(branch))), oid) : GitFound::NONE;
    }

    /** The name to find a branch checked out before by: `@` is then no other name of HEAD. */
    static std::string branchOf_(std::string before) { return before == "@" ? "refs/heads/@" : before; }

    /** Whether a part of the path `name` is empty, or dots alone: git takes it for no ref. */
    static bool hasEmptyPart_(std::string_view name) noexcept {
      bool empty = true;
      for (const char byte : name) {
        if (byte == '/' && empty) {
          return true;
        }
        empty = byte == '/' || (empty && byte == '.');
      }
      return empty;
    }

    /** What HEAD was on before the checkout that `name` counts back to by the `@{-<n>}` it starts with, of `length`,
     *  into `branch`: a branch, or the id of a commit. */
    GitFound before_(std::string_view name, std::string & branch, size_t & length) {
      const GitSignedNumber number = git_signed_number_(name.substr(3));
      length = 3 + number.length + 1;
      if (number.size == 0 || number.negative || length > name.size() || name[length - 1] != '}') {
        return GitFound::NONE;
      }
      // a long, which git cuts to an int
      auto left = static_cast<int32_t>(std::min<uint64_t>(number.size, std::numeric_limits<long>::max()));
      bool found = false;
      const GitLogRead read = this->refs_.eachLogged("HEAD", [&](const GitLogEntry & entry) {
        static constexpr std::string_view MOVING = "checkout: moving from ";
        const size_t end =
          entry.message.starts_with(MOVING) ? entry.message.find(" to ", MOVING.size()) : std::string::npos;
        if (end != std::string_view::npos && left > 0 && --left == 0) {
          branch = entry.message.substr(MOVING.size(), end - MOVING.size());
          found = true;
        }
        return !found;
      });
      return read == GitLogRead::UNTOLD ? GitFound::UNTOLD : found ? GitFound::YES : GitFound::NONE;
    }

    /** What the ref `name` was at `place` of its reflog, into `oid`; with no name, the branch HEAD is on. */
    GitFound logged_(std::string_view name, std::string_view place, uint8_t * oid) {
      std::string log;
      if (name.empty()) {
        const std::string head = this->refs_.find("HEAD");
        if (const GitFound found = this->take_(head, oid); found != GitFound::YES) {
          return found;
        }
        log = head.substr(head.rfind(' ') + 1);
      } else {
        std::string ref(name);
        if (name.find("@{") != std::string_view::npos) {
          bool full = false;
          if (const GitFound found = this->expand_(name, ref, full); found != GitFound::YES) {
            return found;
          }
          ref = full ? this->refs_.shortened(ref) : ref;
        }
        std::string id;
        if (!this->refs_.findLogged(std::move(ref), log, id)) {
          return GitFound::UNTOLD;
        }
        if (const GitFound found = this->take_(id, oid); found != GitFound::YES || log.empty()) {
          return found == GitFound::UNTOLD ? found : GitFound::NONE;
        }
      }
      GitLogPlace at;
      if (!countOf_(place, at)) {
        if (const GitFound found = GitDateReader(place, this->repository_.env).read(at.time); found != GitFound::YES) {
          return found;
        }
      }
      GitLogSearch search(at, this->oidSize_, oid);
      const GitLogRead read = this->refs_.eachLogged(log, [&](const GitLogEntry & entry) {
        return search.take(entry);
      });
      if (read == GitLogRead::UNTOLD) {
        return GitFound::UNTOLD;
      }
      return read == GitLogRead::READ && search.end() ? GitFound::YES : GitFound::ENDED;
    }

    /** A place of digits alone: an entry's number, or from 100000000 on seconds. git holds it in an int that overflows
     *  (object-name.c): clang's git stops at the first digit that takes it below 0 and reads the text as a date; gcc's,
     *  git for Linux, takes all digits in 32 bits, and a count below 0 names no entry. */
    static bool countOf_(std::string_view text, GitLogPlace & place) noexcept {
      uint32_t number = 0;
      for (const char byte : text) {
        if (byte < '0' || byte > '9') {
          return false;
        }
        number = (number * 10) + static_cast<uint32_t>(byte - '0');
#ifndef __linux__
        if (number > INT32_MAX) {
          return false;
        }
#endif
      }
#ifdef __linux__
      if (number > INT32_MAX) {
        place = {.back = -1, .time = 0};  // by no time: GitLogSearch finds none
        return true;
      }
#endif
      const bool seconds = number >= 100000000;
      place = {.back = seconds ? -1 : static_cast<int32_t>(number), .time = seconds ? number : 0};
      return true;
    }

    /** What `name` with a mark stands for, into `ref`: the ref that tracks the branch before the mark, its `full` name;
     *  or by `@{-<n>}` a branch, which a mark may follow. */
    GitFound expand_(std::string_view name, std::string & ref, bool & full) {
      std::string before;
      if (name.starts_with("@{-")) {
        size_t length = 0;
        const GitFound found = this->before_(name, before, length);
        if (found != GitFound::YES || length == name.size()) {
          ref = branchOf_(std::move(before));
          return found;
        }
        if (before.starts_with("@{-")) {
          return GitFound::UNTOLD;  // git reads it in itself without end
        }
        before += name.substr(length);
        name = before;
      }
      std::string_view mark;
      size_t at = name.find("@{");
      for (; at != std::string_view::npos; at = name.find("@{", at + 1)) {
        mark = markOf_(name.substr(at));
        if (!mark.empty()) {
          break;
        }
      }
      const std::string_view branch = name.substr(0, at);
      if (mark.empty() || at + mark.size() != name.size() || branch.find(':') != std::string_view::npos) {
        return GitFound::NONE;
      }
      full = true;
      return this->tracked_(std::string(branch), mark == "@{push}", ref);
    }

    /** The full name of the ref that tracks `branch`'s upstream, or what it is pushed to, into `ref`. */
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
      return pushed ? this->remotes_->pushed(branch, this->refs_, ref)
                    : this->remotes_->upstream(branch, this->refs_, ref);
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
        return this->peel(peeled, means == Means::TREE ? GIT_OBJECT_TREE : GIT_OBJECT_COMMIT, object, false, false);
      }
      if (!this->objects_.read(oid, object)) {
        return this->commits_.missing(oid);
      }
      const uint8_t type = means == Means::COMMIT_ITSELF ? GIT_OBJECT_COMMIT
        : means == Means::TREE_ITSELF                    ? GIT_OBJECT_TREE
                                                         : GIT_OBJECT_BLOB;
      return object.type == type ? GitFound::YES : GitFound::OTHER;
    }

    GitFound step_(const Step & step, uint8_t * oid) {
      if (step.kind == Step::Kind::TYPE || step.kind == Step::Kind::MESSAGE) {
        const GitFound found = this->toType_(step.type, oid);
        if (found != GitFound::YES || step.kind == Step::Kind::TYPE) {
          return found;
        }
        uint32_t commit = 0;
        const GitFound loaded = this->commits_.peel(oid, commit);
        return loaded == GitFound::YES ? this->spoken_(step.text, {commit}, oid) : loaded;
      }
      if (step.number > INT32_MAX) {
        return GitFound::NONE;
      }
      const bool up = step.kind == Step::Kind::ANCESTOR;
      uint32_t commit = 0;
      GitFound found = this->commits_.peel(oid, commit);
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
        const GitFound found = this->commits_.peel(oid, commit);
        if (found == GitFound::YES) {
          std::memcpy(oid, this->commits_.id(commit), this->oidSize_);
        }
        return found;
      }
      GitObject object;
      if (type == "object") {
        if (!this->objects_.read(oid, object)) {
          return this->commits_.missing(oid);
        }
        return this->commits_.hold(oid, object.type) ? GitFound::YES : GitFound::MISTAKEN;
      }
      return this->peel(oid, typeOf_(type), object, false, false);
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
      out = root.substr(std::min(root.size(), watch_below_len(top)));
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
        return this->spokenAnywhere_(asked.substr(1), oid);
      }
      if (asked.size() > 1 && asked[1] == ':' && asked[0] >= '0' && asked[0] <= '3') {
        stage = static_cast<uint8_t>(asked[0] - '0');
        asked.remove_prefix(2);
      }
      std::string path;
      if (!this->fromTop_(asked, path)) {
        return GitFound::NONE;
      }
      if (!this->opened_.readIndex(this->repository_, std::string(), false)) {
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

    /** The youngest commit that HEAD or a ref leads to and whose message `text` asks for. */
    GitFound spokenAnywhere_(std::string_view text, uint8_t * oid) {
      std::string lines;
      this->refs_.list("refs/", lines);
      lines.append(this->refs_.find("HEAD")).append("\n");
      if (this->refs_.failed()) {
        return GitFound::UNTOLD;
      }
      std::vector<uint32_t> starts;
      for (size_t at = 0; at < lines.size(); at = lines.find('\n', at) + 1) {
        uint8_t start[GIT_OID_MAX];
        const std::string_view line = std::string_view(lines).substr(at);
        if (!git_parse_oid_(line.substr(0, line.find_first_of(" \n")), this->oidSize_, start)) {
          continue;  // an unborn HEAD
        }
        uint32_t commit = 0;
        const GitFound found = this->commits_.peel(start, commit);
        if (found == GitFound::YES) {
          starts.push_back(commit);
        } else if (found == GitFound::UNTOLD) {
          return found;  // git says what else is wrong with a ref, and goes on
        }
      }
      std::ranges::reverse(starts);  // as git has them: of one time, HEAD first and then the last ref
      return this->spoken_(text, starts, oid);
    }

    /** The youngest commit that `starts` lead to and whose message `text` asks for: by their times alone, each once a
     *  child of it was passed, so a parent younger than its child comes late, as in git. */
    GitFound spoken_(std::string_view text, const std::vector<uint32_t> & starts, uint8_t * oid) {
      GitMessagePattern pattern(text, this->repository_.env);
      if (pattern.state() != GitFound::YES) {
        return pattern.state();
      }
      struct Next {
        uint64_t time;
        size_t met;
        uint32_t commit;
      };
      const auto later = [](const Next & left, const Next & right) noexcept {
        return left.time != right.time ? left.time < right.time : left.met > right.met;
      };
      std::vector<Next> heap;
      std::unordered_set<uint32_t> met;
      bool told = true;
      const auto meet = [&](uint32_t commit) {
        if (met.contains(commit)) {
          return;
        }
        if (!this->commits_.load(commit)) {
          told = told && this->commits_.isNone(commit);  // git says so and goes on
          return;
        }
        met.insert(commit);
        heap.push_back({.time = this->commits_.time(commit), .met = met.size(), .commit = commit});
        std::ranges::push_heap(heap, later);
      };
      std::ranges::for_each(starts, meet);
      GitObject object;
      while (!heap.empty()) {
        std::ranges::pop_heap(heap, later);
        const uint32_t commit = heap.back().commit;
        heap.pop_back();
        if (!this->commits_.eachParent(commit, meet) || !told) {
          return GitFound::UNTOLD;
        }
        if (!this->objects_.read(this->commits_.id(commit), object)) {
          // one the commit-graph told of: git ends where it reads its message (repo_get_commit_buffer)
          this->objects_.lost(this->commits_.id(commit), false);
          return this->commits_.isNone(commit) ? GitFound::ENDED : GitFound::UNTOLD;
        }
        if (const GitFound found = pattern.find(object.text()); found != GitFound::NONE) {
          std::memcpy(oid, this->commits_.id(commit), this->oidSize_);
          return found;
        }
      }
      return GitFound::NONE;
    }

    /** What `asked` names in the tree `oid` leads to. */
    GitFound path_(std::string_view asked, uint8_t * oid) {
      std::string full;
      return this->fromTop_(asked, full) ? this->entry(full, oid) : GitFound::NONE;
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
