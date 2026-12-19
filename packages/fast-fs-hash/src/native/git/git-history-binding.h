/**
 * git-history-binding.h — revisions, objects, trees and history asked of a GitRepository. Each call takes the handle,
 * whether refs/replace is read, then its own arguments, and gives bytes, or null where git fails or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_HISTORY_BINDING_H
#define _FAST_FS_HASH_GIT_HISTORY_BINDING_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-core.h"
#include "git/git-history-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"
#include "git/git-repository-binding.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"
#include "git/git-tree-core.h"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A repository open for questions about its history. */
  class GitHistoryRepository : NonCopyable {
   public:
    /** False where git opens none for `command` (GIT_LOG and the like), or reads other objects than the ids name. */
    bool open(GitRepository & repository, uint16_t command) {
      if (
        !this->opened_.open(repository, repository.open(GitConfigFiles::FORMAT)) ||
        !this->opened_.settings->opens(command)
      ) {
        return false;
      }
      const GitSettings & settings = *this->opened_.settings;
      this->refs_ = std::make_unique<GitRefStore>(settings);
      this->commits_ = std::make_unique<GitCommitTable>(*this->opened_.store);
      this->revisions_ = std::make_unique<GitRevisions>(*this->refs_, *this->opened_.store, *this->commits_);
      return this->commits_->open(settings.place->commonDir, settings.config.commitGraph);
    }

    GitObjectStore & objects() const noexcept { return *this->opened_.store; }
    GitRefStore & refs() const noexcept { return *this->refs_; }
    GitCommitTable & commits() const noexcept { return *this->commits_; }
    GitRevisions & revisions() const noexcept { return *this->revisions_; }

    /** GitRevisions::resolve. A name that leads through a commit has git read core.hooksPath. */
    GitFound resolve(const std::string & name, uint8_t * oid) const {
      const bool walks = name.find_first_of("~^") != std::string::npos || name.starts_with(":/");
      return walks && !this->opened_.settings->opens(GIT_READS_PATHS) ? GitFound::UNTOLD
                                                                      : this->revisions_->resolve(name, oid);
    }

    /** The commit each of `names` means into `out`; false where git fails on one. A log passes over those that lead
     *  to another object, and in NOT a tag of an object that is gone. */
    bool commitsOf(const std::vector<std::string> & names, std::vector<uint32_t> & out, GitRevisions::For what) const {
      const bool log = what == GitRevisions::For::FROM || what == GitRevisions::For::NOT;
      for (const std::string & name : names) {
        uint32_t commit = 0;
        const GitFound found = this->revisions_->commit(name, commit, what);
        if (found == GitFound::YES) {
          out.push_back(commit);
        } else if (!(found == GitFound::OTHER && log) && !(found == GitFound::LOST && what == GitRevisions::For::NOT)) {
          return false;
        }
      }
      return true;
    }

   private:
    GitRepositoryObjects opened_;
    std::unique_ptr<GitRefStore> refs_;
    std::unique_ptr<GitCommitTable> commits_;
    std::unique_ptr<GitRevisions> revisions_;
  };

  /** A query on an open repository, its arguments its own: its answer into the string, false where only git can tell.
   */
  using GitHistoryQuery = std::function<bool(const GitHistoryRepository &, std::string &)>;

  inline void git_append_commits_(
    const GitHistoryRepository & repository, const std::vector<uint32_t> & commits, std::string & out
  ) {
    out.reserve(out.size() + (commits.size() * ((repository.objects().oidSize() * 2) + 1)));
    for (const uint32_t commit : commits) {
      git_append_hex_(out, repository.commits().id(commit), repository.objects().oidSize());
      out += '\n';
    }
  }

  static constexpr size_t GIT_HISTORY_ASKED = 1;  // the arguments from here on are each query's own

  /** (…, revisions[]): a line each, its id, empty for none, `?` where only git can tell. */
  static GitHistoryQuery git_resolve_call_(const Napi::CallbackInfo & info) {
    return [names = git_texts_(info[GIT_HISTORY_ASKED])](const GitHistoryRepository & git, std::string & out) {
      git.refs().expect(names.size());
      for (const std::string & name : names) {
        uint8_t oid[GIT_OID_MAX];
        const GitFound found = git.resolve(name, oid);
        if (found == GitFound::YES) {
          git_append_hex_(out, oid, git.objects().oidSize());
        }
        out += found == GitFound::UNTOLD ? "?\n" : "\n";
      }
      return true;
    };
  }

  /** (…, revisions[]): an `<id> <type> <size>` line each, the bytes and a line end after it; or as gitResolve's. */
  static GitHistoryQuery git_read_call_(const Napi::CallbackInfo & info) {
    return [names = git_texts_(info[GIT_HISTORY_ASKED])](const GitHistoryRepository & git, std::string & out) {
      static constexpr const char * TYPES[] = {"", " commit ", " tree ", " blob ", " tag "};
      git.refs().expect(names.size());
      for (const std::string & name : names) {
        uint8_t oid[GIT_OID_MAX];
        GitObject object;
        GitFound found = git.resolve(name, oid);
        if (found == GitFound::YES && (out.size() > GIT_OBJECT_MAX || !git.objects().read(oid, object))) {
          found = git.commits().missing(oid);
        }
        if (found != GitFound::YES) {
          out += found == GitFound::UNTOLD ? "?\n" : "\n";
          continue;
        }
        git_append_hex_(out, oid, git.objects().oidSize());
        out.append(TYPES[object.type]).append(std::to_string(object.size)).append("\n");
        out.append(object.text()).append("\n");
      }
      return true;
    };
  }

  /** (…, revision, recursive, folders[] or undefined): git ls-tree's records. */
  static GitHistoryQuery git_tree_call_(const Napi::CallbackInfo & info) {
    return [name = git_text_(info[GIT_HISTORY_ASKED]),
            recursive = info[GIT_HISTORY_ASKED + 1].ToBoolean().Value(),
            everything = !info[GIT_HISTORY_ASKED + 2].IsArray(),
            folders = git_texts_(info[GIT_HISTORY_ASKED + 2])](const GitHistoryRepository & git, std::string & out) {
      uint8_t oid[GIT_OID_MAX];
      GitObject tree;
      return git.revisions().resolve(name, oid, GitRevisions::Means::TREE) == GitFound::YES &&
        git.revisions().peel(oid, GIT_OBJECT_TREE, tree) == GitFound::YES &&
        GitTreeList(git.objects(), recursive, everything, folders).run(std::move(tree), out);
    };
  }

  /** A query about two commits, (…, left, right). */
  template <auto Ask, GitRevisions::For WHAT = GitRevisions::For::WALK>
  static GitHistoryQuery git_pair_call_(const Napi::CallbackInfo & info) {
    return
      [names = std::vector<std::string>{git_text_(info[GIT_HISTORY_ASKED]), git_text_(info[GIT_HISTORY_ASKED + 1])}](
        const GitHistoryRepository & git, std::string & out
      ) {
        std::vector<uint32_t> two;
        return git.commitsOf(names, two, WHAT) && Ask(git, two[0], two[1], out);
      };
  }

  /** Each one's id, a line each. */
  inline bool git_merge_bases_ask_(const GitHistoryRepository & git, uint32_t left, uint32_t right, std::string & out) {
    std::vector<uint32_t> bases;
    if (!git_merge_bases_(git.commits(), left, right, bases)) {
      return false;
    }
    git_append_commits_(git, bases, out);
    return true;
  }

  /** `1` or `0`. */
  inline bool git_is_ancestor_ask_(const GitHistoryRepository & git, uint32_t left, uint32_t right, std::string & out) {
    bool is = false;
    const bool told = git_is_ancestor_(git.commits(), left, right, is);
    out = is ? "1" : "0";
    return told;
  }

  /** `<ahead> <behind>`. */
  inline bool git_ahead_behind_ask_(
    const GitHistoryRepository & git, uint32_t left, uint32_t right, std::string & out
  ) {
    uint32_t ahead = 0;
    uint32_t behind = 0;
    const bool told = git_ahead_behind_(git.commits(), left, right, ahead, behind);
    out = std::to_string(ahead).append(" ").append(std::to_string(behind));
    return told;
  }

  /** (…, from[], not[], firstParent, limit or undefined, message or undefined): an id a line. */
  static GitHistoryQuery git_log_call_(const Napi::CallbackInfo & info) {
    const Napi::Value limit = info[GIT_HISTORY_ASKED + 3];
    const Napi::Value message = info[GIT_HISTORY_ASKED + 4];
    return [from = git_texts_(info[GIT_HISTORY_ASKED]),
            without = git_texts_(info[GIT_HISTORY_ASKED + 1]),
            firstParent = info[GIT_HISTORY_ASKED + 2].ToBoolean().Value(),
            limit = limit.IsNumber() ? limit.As<Napi::Number>().Uint32Value() : UINT32_MAX,
            filtered = message.IsString(),
            message = git_text_(message)](const GitHistoryRepository & git, std::string & out) {
      GitMessageFilter filter(message);
      GitLogOptions options{.firstParent = firstParent, .limit = limit, .message = filtered ? &filter : nullptr};
      std::vector<uint32_t> commits;
      if (
        !git.commitsOf(from, options.from, GitRevisions::For::FROM) ||
        !git.commitsOf(without, options.without, GitRevisions::For::NOT) || !git_log_(git.commits(), options, commits)
      ) {
        return false;
      }
      git_append_commits_(git, commits, out);
      return true;
    };
  }

  /** (…, prefix, revision): gitRefList's lines of the refs whose commit the revision's is or descends from. */
  static GitHistoryQuery git_merged_into_call_(const Napi::CallbackInfo & info) {
    return [prefix = git_text_(info[GIT_HISTORY_ASKED]),
            name = git_text_(info[GIT_HISTORY_ASKED + 1])](const GitHistoryRepository & git, std::string & out) {
      uint32_t commit = 0;
      std::string refs;
      if (git.revisions().commit(name, commit, GitRevisions::For::WALK) != GitFound::YES) {
        return false;
      }
      git.refs().list(prefix, refs);
      std::vector<std::string_view> lines;
      std::vector<uint32_t> asked;
      for (size_t start = 0; start < refs.size();) {
        const size_t end = refs.find('\n', start) + 1;
        const std::string_view line = std::string_view(refs).substr(start, end - start);
        uint8_t oid[GIT_OID_MAX];
        uint32_t one = 0;
        if (!git_parse_oid_(line.substr(0, git.objects().oidSize() * 2), git.objects().oidSize(), oid)) {
          return false;
        }
        const GitFound found = git.commits().peel(oid, GitGraphWord::LED_TO, one);
        if (found == GitFound::UNTOLD) {
          return false;
        }
        if (found == GitFound::YES) {
          lines.push_back(line);
          asked.push_back(one);
        }
        start = end;
      }
      std::vector<bool> merged;
      if (git.refs().failed() || !git_merged_(git.commits(), commit, asked, merged)) {
        return false;
      }
      for (size_t i = 0; i < lines.size(); ++i) {
        if (merged[i]) {
          out.append(lines[i]);
        }
      }
      return git_is_utf8_(out);
    };
  }

  /** (handle, …): the bytes `take`'s query writes → Buffer | null */
  template <GitHistoryQuery (*take)(const Napi::CallbackInfo &), uint16_t command = GIT_REV_LIST>
  struct GitHistoryCall : GitCall {
    explicit GitHistoryCall(const Napi::CallbackInfo & info) : query(take(info)) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      GitHistoryRepository history;
      this->told = history.open(repository, command) && this->query(history, this->bytes);
    }

    Napi::Value result(Napi::Env env) const {
      return this->told ? Napi::Buffer<char>::Copy(env, this->bytes.data(), this->bytes.size()) : env.Null();
    }

    GitHistoryQuery query;
    std::string bytes;
    bool told = false;
  };

  static void git_history_exports(Napi::Object & exports) {
    using For = GitRevisions::For;
    git_export_<GitHistoryCall<git_resolve_call_, GIT_REV_PARSE>>(exports, "gitResolve");
    git_export_<GitHistoryCall<git_read_call_, GIT_CAT_FILE>>(exports, "gitRead");
    git_export_<GitHistoryCall<git_tree_call_>>(exports, "gitTree");
    git_export_<GitHistoryCall<git_pair_call_<git_merge_bases_ask_>>>(exports, "gitMergeBases");
    git_export_<GitHistoryCall<git_pair_call_<git_is_ancestor_ask_>>>(exports, "gitIsAncestor");
    git_export_<GitHistoryCall<git_pair_call_<git_ahead_behind_ask_, For::RANGE>>>(exports, "gitAheadBehind");
    git_export_<GitHistoryCall<git_log_call_, GIT_LOG>>(exports, "gitLog");
    git_export_<GitHistoryCall<git_merged_into_call_>>(exports, "gitMergedInto");
  }

}  // namespace fast_fs_hash

#endif
