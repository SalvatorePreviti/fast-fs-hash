/**
 * git-history-binding.h — revisions, objects, trees and history asked of a repository. Each function takes gitRefs'
 * first arguments, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, whether refs/replace is read, then its own,
 * and gives bytes, or null where git fails or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_HISTORY_BINDING_H
#define _FAST_FS_HASH_GIT_HISTORY_BINDING_H

#include "core/NonCopyable.h"
#include "git/git-diff-binding.h"
#include "git/git-history-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-binding.h"
#include "git/git-refs-core.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"
#include "git/git-tree-core.h"
#include "git/GitObjectsWorker.h"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  struct GitHistoryPlace {
    std::string root;  // absolute
    GitRepositoryEnv env;
    std::string objects;  // GIT_OBJECT_DIRECTORY
    std::string alternates;  // GIT_ALTERNATE_OBJECT_DIRECTORIES
    bool replaced = true;  // git reads refs/replace
  };

  /** A repository open for questions about its history. */
  class GitHistoryRepository : NonCopyable {
   public:
    /** False where git opens none, or reads other objects than the ids name. */
    bool open(const GitHistoryPlace & place) {
      GitRepository & repository = this->repository_;
      if (
        (!place.objects.empty() && !git_absolute_(place.objects)) || !repository.open(place.root, place.env) ||
        (place.replaced && git_has_replaced_(repository.commonDir, repository.reftable, repository.oidSize()))
      ) {
        return false;
      }
      this->objects_ = std::make_unique<GitObjectStore>(
        place.objects.empty() ? repository.commonDir + "/objects" : place.objects,
        place.alternates,
        repository.oidSize()
      );
      this->refs_ = std::make_unique<GitRefStore>(repository);
      this->commits_ = std::make_unique<GitCommitTable>(*this->objects_);
      this->revisions_ = std::make_unique<GitRevisions>(*this->refs_, *this->objects_, *this->commits_);
      return this->commits_->open(repository.commonDir, repository.config.commitGraph);
    }

    GitObjectStore & objects() const noexcept { return *this->objects_; }
    GitRefStore & refs() const noexcept { return *this->refs_; }
    GitCommitTable & commits() const noexcept { return *this->commits_; }
    GitRevisions & revisions() const noexcept { return *this->revisions_; }

    /** The commit each of `names` means into `out`; false where one means none. `others`: one that means another
     *  object is left out, as git log does. */
    bool commitsOf(
      const std::vector<std::string> & names,
      std::vector<uint32_t> & out,
      GitRevisions::Means means,
      bool others = false
    ) const {
      for (const std::string & name : names) {
        uint32_t commit = 0;
        uint8_t oid[GIT_OID_MAX];
        const GitFound found = this->revisions_->commit(name, commit, means);
        if (found == GitFound::YES) {
          out.push_back(commit);
        } else if (
          found == GitFound::UNTOLD || !others || this->revisions_->resolve(name, oid) != GitFound::YES ||
          !this->objects_->has(oid)
        ) {
          return false;
        }
      }
      return true;
    }

   private:
    GitRepository repository_;
    std::unique_ptr<GitObjectStore> objects_;
    std::unique_ptr<GitRefStore> refs_;
    std::unique_ptr<GitCommitTable> commits_;
    std::unique_ptr<GitRevisions> revisions_;
  };

  /** A query on an open repository, its arguments its own: its answer into the string, false where only git can tell.
   */
  using GitHistoryQuery = std::function<bool(const GitHistoryRepository &, std::string &)>;

  struct GitHistoryCall {
    GitHistoryPlace place;
    GitHistoryQuery query;
  };

  inline bool git_history_run(const GitHistoryCall & call, std::string & out) {
    GitHistoryRepository repository;
    return repository.open(call.place) && call.query(repository, out);
  }

  inline void git_append_commits_(
    const GitHistoryRepository & repository, const std::vector<uint32_t> & commits, std::string & out
  ) {
    out.reserve(out.size() + (commits.size() * ((repository.objects().oidSize() * 2) + 1)));
    for (const uint32_t commit : commits) {
      git_append_hex_(out, repository.commits().id(commit), repository.objects().oidSize());
      out += '\n';
    }
  }

  static constexpr size_t GIT_HISTORY_ENV_END = GIT_REFS_ENV_END + 3;  // the arguments after these are each query's own

  /** (…, revisions[]): a line each, its id, empty for none, `?` where only git can tell. */
  static GitHistoryQuery git_resolve_call_(const Napi::CallbackInfo & info) {
    return [names = git_status_paths_(info[GIT_HISTORY_ENV_END])](const GitHistoryRepository & git, std::string & out) {
      git.refs().expect(names.size());
      for (const std::string & name : names) {
        uint8_t oid[GIT_OID_MAX];
        const GitFound found = git.revisions().resolve(name, oid);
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
    return [names = git_status_paths_(info[GIT_HISTORY_ENV_END])](const GitHistoryRepository & git, std::string & out) {
      static constexpr const char * TYPES[] = {"", " commit ", " tree ", " blob ", " tag "};
      git.refs().expect(names.size());
      for (const std::string & name : names) {
        uint8_t oid[GIT_OID_MAX];
        GitObject object;
        GitFound found = git.revisions().resolve(name, oid);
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
    return [name = git_text_(info[GIT_HISTORY_ENV_END]),
            recursive = info[GIT_HISTORY_ENV_END + 1].ToBoolean().Value(),
            everything = !info[GIT_HISTORY_ENV_END + 2].IsArray(),
            folders =
              git_status_paths_(info[GIT_HISTORY_ENV_END + 2])](const GitHistoryRepository & git, std::string & out) {
      uint8_t oid[GIT_OID_MAX];
      GitObject tree;
      return git.revisions().resolve(name, oid, GitRevisions::Means::TREE) == GitFound::YES &&
        git.revisions().peel(oid, GIT_OBJECT_TREE, tree) == GitFound::YES &&
        GitTreeList(git.objects(), recursive, everything, folders).run(std::move(tree), out);
    };
  }

  /** A query about two commits, (…, left, right). `MEANS`: of a short id; merge-base and --merged take one of several
   *  objects for none, where a range takes the one commit. */
  template <auto Ask, GitRevisions::Means MEANS = GitRevisions::Means::ANY>
  static GitHistoryQuery git_pair_call_(const Napi::CallbackInfo & info) {
    return [names = std::vector<std::string>{
              git_text_(info[GIT_HISTORY_ENV_END]), git_text_(info[GIT_HISTORY_ENV_END + 1])
            }](const GitHistoryRepository & git, std::string & out) {
      std::vector<uint32_t> two;
      return git.commitsOf(names, two, MEANS) && Ask(git, two[0], two[1], out);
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
    const Napi::Value limit = info[GIT_HISTORY_ENV_END + 3];
    const Napi::Value message = info[GIT_HISTORY_ENV_END + 4];
    return [from = git_status_paths_(info[GIT_HISTORY_ENV_END]),
            without = git_status_paths_(info[GIT_HISTORY_ENV_END + 1]),
            firstParent = info[GIT_HISTORY_ENV_END + 2].ToBoolean().Value(),
            limit = limit.IsNumber() ? limit.As<Napi::Number>().Uint32Value() : UINT32_MAX,
            filtered = message.IsString(),
            message = git_text_(message)](const GitHistoryRepository & git, std::string & out) {
      GitMessageFilter filter(message);
      GitLogOptions options{.firstParent = firstParent, .limit = limit, .message = filtered ? &filter : nullptr};
      std::vector<uint32_t> commits;
      if (
        !git.commitsOf(from, options.from, GitRevisions::Means::COMMIT, true) ||
        !git.commitsOf(without, options.without, GitRevisions::Means::COMMIT, true) ||
        !git_log_(git.commits(), options, commits)
      ) {
        return false;
      }
      git_append_commits_(git, commits, out);
      return true;
    };
  }

  /** (…, prefix, revision): gitRefList's lines of the refs whose commit the revision's is or descends from. */
  static GitHistoryQuery git_refs_merged_call_(const Napi::CallbackInfo & info) {
    return [prefix = git_text_(info[GIT_HISTORY_ENV_END]),
            name = git_text_(info[GIT_HISTORY_ENV_END + 1])](const GitHistoryRepository & git, std::string & out) {
      uint32_t commit = 0;
      std::string refs;
      if (git.revisions().commit(name, commit, GitRevisions::Means::ANY) != GitFound::YES) {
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
        const GitFound found = git.commits().peel(oid, false, one);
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

  using GitHistoryTake = GitHistoryQuery (*)(const Napi::CallbackInfo &);

  template <GitHistoryTake take>
  static GitHistoryCall git_history_call_(const Napi::CallbackInfo & info) {
    return {
      .place =
        {.root = git_text_(info[0]),
         .env = git_repository_env_(info),
         .objects = git_text_(info[GIT_REFS_ENV_END]),
         .alternates = git_text_(info[GIT_REFS_ENV_END + 1]),
         .replaced = info[GIT_REFS_ENV_END + 2].ToBoolean()},
      .query = take(info)
    };
  }

  template <GitHistoryTake take>
  static Napi::Value bindGitHistorySync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    std::string out;
    return git_history_run(git_history_call_<take>(info), out) ? Napi::Buffer<char>::Copy(env, out.data(), out.size())
                                                               : env.Null();
  }

  template <GitHistoryTake take>
  static Napi::Value bindGitHistory(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new GitObjectsWorker<GitHistoryCall, git_history_run>(env, deferred, git_history_call_<take>(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
