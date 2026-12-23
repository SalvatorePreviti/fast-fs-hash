/**
 * git-history-binding.h — revisions, objects, trees and history asked of a GitRepository. Each call takes the handle,
 * then its own arguments, and gives bytes, or null where git fails or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_HISTORY_BINDING_H
#define _FAST_FS_HASH_GIT_HISTORY_BINDING_H

#include "core/NonCopyable.h"
#include "core/napi-args.h"
#include "git/GitRepository.h"
#include "git/git-config-core.h"
#include "git/git-diff-core.h"
#include "git/git-history-core.h"
#include "git/git-merge-core.h"
#include "git/git-merge-text-core.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"
#include "git/git-repository-binding.h"
#include "git/git-repository-core.h"
#include "git/git-reset-core.h"
#include "git/git-revision-core.h"
#include "git/git-tree-core.h"
#include "git/git-write-index-core.h"
#include "git/git-write-objects-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A repository open for questions about its history. */
  class GitHistoryRepository : NonCopyable {
   public:
    /** False where git opens none for `command` (GIT_LOG and the like). */
    bool open(GitRepository & repository, uint16_t command) {
      if (
        !this->opened_.open(repository, repository.open(GitConfigFiles::FORMAT)) ||
        !repository.takes(*this->opened_.settings, command)
      ) {
        return false;
      }
      this->revisions_ = std::make_unique<GitRevisions>(repository, this->opened_);
      this->repository_ = &repository;
      this->command_ = command;
      return true;
    }

    /** The whole config, null where git fails on it for the command opened. */
    std::shared_ptr<const GitSettings> whole() const {
      return this->repository_->openWhole(GitConfigFiles::ALL, this->command_);
    }

    GitRepository & repository() const noexcept { return *this->repository_; }
    GitRepositoryObjects & opened() noexcept { return this->opened_; }

    /** The encoding git log shows messages in into `out`, none where the system's config, not known here, may name it,
     * and `text`, an argument of it, made what git takes it for; false where git fails on the config or only git can
     * tell. */
    bool logEncoding(std::optional<std::string> & out, std::string & text) const {
      const std::shared_ptr<const GitSettings> settings = this->repository_->openWhole(GitConfigFiles::ALL, GIT_LOG);
      if (settings == nullptr) {
        return false;
      }
      std::optional<std::string> shown;
      std::string made = "UTF-8";
      for (const auto & [key, value] : settings->entries.list) {
        if (key == "i18n.logoutputencoding") {
          shown = value;
        } else if (key == "i18n.commitencoding") {
          made = value.value_or(std::string());
        }
      }
      out = shown || !settings->systemKnown ? std::move(shown) : std::move(made);
      return GitNameComposer(settings->config.precomposeUnicode).compose(text);
    }

    GitObjectStore & objects() const noexcept { return *this->opened_.store; }
    GitRefStore & refs() const noexcept { return this->revisions_->refs(); }
    GitCommitTable & commits() const noexcept { return this->revisions_->commits(); }
    GitRevisions & revisions() const noexcept { return *this->revisions_; }

    /** The commit each of `names` means into `out`; false where git fails on one. A log passes over those that lead
     *  to another object, and in NOT a tag of a commit git fails to parse. */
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
    GitRepository * repository_ = nullptr;  // open()'s
    GitRepositoryObjects opened_;
    std::unique_ptr<GitRevisions> revisions_;
    uint16_t command_ = 0;
  };

  /** A query on an open repository, its arguments its own: its answer into the string, false where only git can tell.
   */
  using GitHistoryQuery = std::function<bool(const GitHistoryRepository &, std::string &)>;

  /** Each one's id, a line each, those from `boundary` on after a `-`. */
  inline void git_append_commits_(
    const GitHistoryRepository & repository,
    const std::vector<uint32_t> & commits,
    std::string & out,
    size_t boundary = SIZE_MAX
  ) {
    out.reserve(out.size() + (commits.size() * ((repository.objects().oidSize() * 2) + 1)));
    for (size_t i = 0; i < commits.size(); ++i) {
      if (i >= boundary) [[unlikely]] {
        out += '-';
      }
      git_append_hex_(out, repository.commits().id(commits[i]), repository.objects().oidSize());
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
        git.commits().forget();  // each is asked of git apart
        const GitFound found = git.revisions().resolve(name, oid);
        if (found == GitFound::YES) {
          git_append_hex_(out, oid, git.objects().oidSize());
        }
        out += found == GitFound::UNTOLD ? "?\n" : "\n";
      }
      return true;
    };
  }

  /** (…, revision, recursive, folders[] or undefined, trees): git ls-tree's records. */
  static GitHistoryQuery git_tree_call_(const Napi::CallbackInfo & info) {
    const bool recursive = arg_true_(info[GIT_HISTORY_ASKED + 1]);
    // Beside the top, not recursive, the other names have git enter the folders on their way
    return [name = git_text_(info[GIT_HISTORY_ASKED]),
            recursive,
            trees = arg_true_(info[GIT_HISTORY_ASKED + 3]),
            names = git_folder_names_(info[GIT_HISTORY_ASKED + 2], !recursive)](
             const GitHistoryRepository & git, std::string & out
           ) {
      std::vector<std::string> folders;
      bool everything = false;
      uint8_t oid[GIT_OID_MAX];
      GitObject tree;
      if (
        !names.place(git.repository(), folders, everything) ||
        git.revisions().resolve(name, oid, GitRevisions::Means::TREE) != GitFound::YES ||
        git.revisions().peel(oid, GIT_OBJECT_TREE, tree, false, false) != GitFound::YES
      ) {
        return false;
      }
      bool precompose = false;
#ifdef __APPLE__
      // git for macOS composes the names by the whole config (precompose_argv_prefix)
      if (!folders.empty()) {
        const std::shared_ptr<const GitSettings> settings = git.whole();
        if (settings == nullptr) {
          return false;
        }
        precompose = settings->config.precomposeUnicode;
      }
#endif
      return GitTreeList(git.objects(), recursive, trees, everything, std::move(folders), precompose)
        .run(std::move(tree), oid, out);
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

  /** (…, prefix, revision): gitRefList's lines of the refs whose commit `Ask` picks by the revision's. */
  template <auto Ask>
  static GitHistoryQuery git_refs_by_call_(const Napi::CallbackInfo & info) {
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
        const GitFound found = git.commits().peel(oid, one);
        if (found == GitFound::UNTOLD) {
          return false;
        }
        if (found == GitFound::YES) {
          lines.push_back(line);
          asked.push_back(one);
        }
        start = end;
      }
      std::vector<bool> picked;
      if (git.refs().failed() || !Ask(git.commits(), commit, asked, picked)) {
        return false;
      }
      for (size_t i = 0; i < lines.size(); ++i) {
        if (picked[i]) {
          out.append(lines[i]);
        }
      }
      return git_is_utf8_(out);
    };
  }

  /** Refuses a call unless its arguments from GIT_HISTORY_ASKED + `first`, `count` of them, are each a revision: one
   *  of another type would stand for none, the whole answer null. */
  template <size_t first, size_t count>
  static const char * git_revisions_refusal_(const Napi::CallbackInfo & info) {
    for (size_t i = GIT_HISTORY_ASKED + first; i < GIT_HISTORY_ASKED + first + count; ++i) {
      if (!info[i].IsString()) {
        return GIT_REVISION_REFUSAL;
      }
    }
    return nullptr;
  }

  /** (handle, …): the bytes `take`'s query writes → Buffer | null; `refuse`: what refuses its arguments. */
  template <
    GitHistoryQuery (*take)(const Napi::CallbackInfo &),
    uint16_t command = GIT_REV_LIST,
    const char * (*refuse)(const Napi::CallbackInfo &) = GitCall::refusal>
  struct GitHistoryCall : GitCall {
    static const char * refusal(const Napi::CallbackInfo & info) { return refuse(info); }

    explicit GitHistoryCall(const Napi::CallbackInfo & info) : query(take(info)) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      GitHistoryRepository history;
      this->told = history.open(repository, command) && this->query(history, this->bytes);
    }

    Napi::Value result(Napi::Env env) { return this->told ? git_bytes_to_js_(env, this->bytes) : env.Null(); }

    GitHistoryQuery query;
    std::string bytes;
    bool told = false;
  };

  /** Fields of a log's commits beside their ids, each a bit of what JS asks. */
  static constexpr uint32_t GIT_LOG_PARENTS = 1;
  static constexpr uint32_t GIT_LOG_TREE = 2;
  static constexpr uint32_t GIT_LOG_TIME = 4;

  /** The fields asked of a log's commits, one commit after the other. */
  struct GitLogColumns {
    std::vector<double> numbers;  // how many parents it has, then the seconds git orders it by
    std::string ids;  // its own, its tree's, each parent's: a line each
  };

  /** Puts `fields` of each of `commits` into `out`; false where one cannot be read. */
  static bool git_log_columns_(
    const GitHistoryRepository & git, const std::vector<uint32_t> & commits, uint32_t fields, GitLogColumns & out
  ) {
    GitCommitTable & table = git.commits();
    const size_t oidSize = git.objects().oidSize();
    const auto put = [&](const uint8_t * oid) {
      git_append_hex_(out.ids, oid, oidSize);
      out.ids += '\n';
    };
    for (const uint32_t commit : commits) {
      put(table.id(commit));
      if ((fields & GIT_LOG_TREE) != 0) {
        put(table.tree(commit));
      }
      if ((fields & GIT_LOG_PARENTS) != 0) {
        uint32_t parents = 0;
        if (!table.eachParent(commit, [&](uint32_t parent) {
              ++parents;
              put(table.id(parent));
            })) [[unlikely]] {
          return false;
        }
        out.numbers.push_back(parents);
      }
      if ((fields & GIT_LOG_TIME) != 0) {
        out.numbers.push_back(static_cast<double>(table.time(commit)));
      }
    }
    return true;
  }

  /** NativeGitLog's arguments → Buffer | null: with no field an id a line, a boundary commit's after a `-`, or with
   *  names git_log_names_' bytes; with fields NativeGitLogColumns | null. */
  struct GitLogCall : GitCall {
    explicit GitLogCall(const Napi::CallbackInfo & info) :
      from(git_texts_(info[GIT_HISTORY_ASKED])),
      without(git_texts_(info[GIT_HISTORY_ASKED + 1])),
      searched(info[GIT_HISTORY_ASKED + 4].IsString()),
      message(git_text_(info[GIT_HISTORY_ASKED + 4])),
      ancestryPath(arg_true_(info[GIT_HISTORY_ASKED + 8])),
      boundary(arg_true_(info[GIT_HISTORY_ASKED + 9])),
      names(git_number_(info[GIT_HISTORY_ASKED + 10])),
      fields(git_number_(info[GIT_HISTORY_ASKED + 11])) {
      const Napi::Value limit = info[GIT_HISTORY_ASKED + 3];
      const Napi::Value maxParents = info[GIT_HISTORY_ASKED + 5];
      const Napi::Value before = info[GIT_HISTORY_ASKED + 6];
      this->options.firstParent = arg_true_(info[GIT_HISTORY_ASKED + 2]);
      this->options.limit = limit.IsNumber() ? limit.As<Napi::Number>().Uint32Value() : UINT32_MAX;
      this->options.maxParents = maxParents.IsNumber() ? maxParents.As<Napi::Number>().Uint32Value() : UINT32_MAX;
      this->options.before = before.IsNumber() ? arg_max_(before) : UINT64_MAX;
      this->options.since = arg_max_(info[GIT_HISTORY_ASKED + 7]);
    }

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      GitHistoryRepository git;
      this->told = git.open(repository, GIT_LOG) && this->ask_(git);
    }

    Napi::Value result(Napi::Env env) {
      if (!this->told) {
        return env.Null();
      }
      if (this->fields == 0) {
        return git_bytes_to_js_(env, this->bytes);
      }
      const std::vector<double> & told = this->columns.numbers;
      auto numbers = Napi::Float64Array::New(env, told.size());
      if (!told.empty()) {
        std::memcpy(numbers.Data(), told.data(), told.size() * sizeof(double));
      }
      auto out = Napi::Array::New(env, 4);
      out.Set(0U, Napi::Number::New(env, static_cast<double>(this->inside)));
      out.Set(1U, numbers);
      out.Set(2U, git_bytes_to_js_(env, this->columns.ids));
      out.Set(3U, this->names != 0 ? git_bytes_to_js_(env, this->bytes) : env.Null());
      return out;
    }

    std::vector<std::string> from;
    std::vector<std::string> without;
    bool searched;
    std::string message;
    bool ancestryPath;
    bool boundary;
    uint32_t names;
    uint32_t fields;
    GitLogOptions options;  // but the commits and the message, ask_()'s
    std::string bytes;
    GitLogColumns columns;
    size_t inside = 0;
    bool told = false;

   private:
    bool ask_(const GitHistoryRepository & git) {
      std::optional<std::string> encoding;
      std::string text = this->message;
      if ((this->searched && !git.logEncoding(encoding, text)) || (this->names != 0 && git.whole() == nullptr)) {
        return false;
      }
      GitMessageFilter filter(text, std::move(encoding));
      GitLogOptions asked = this->options;
      asked.message = this->searched ? &filter : nullptr;
      if ((this->fields & GIT_LOG_TREE) != 0) {
        git.commits().keepTrees();
      }
      std::vector<uint32_t> commits;
      if (
        !git.commitsOf(this->from, asked.from, GitRevisions::For::FROM) ||
        !git.commitsOf(this->without, asked.without, GitRevisions::For::NOT) ||
        !(this->ancestryPath ? git_log_ancestry_ : git_log_)(git.commits(), asked, commits)
      ) {
        return false;
      }
      this->inside = commits.size();
      if (this->boundary && !git_log_boundary_(git.commits(), commits)) {
        return false;
      }
      if (this->names != 0) {
        const GitDetect detect = this->names == 2 ? GitDetect::RENAMES : GitDetect::NONE;
        if (!git_log_names_(
              git.repository(), git.commits(), commits, this->inside, asked.firstParent, detect, this->bytes
            )) {
          return false;
        }
      } else if (this->fields == 0) {
        git_append_commits_(git, commits, this->bytes, this->inside);
      }
      return this->fields == 0 || git_log_columns_(git, commits, this->fields, this->columns);
    }
  };

  /** (handle, revisions[]): an `<id> <type> <size>` line each, the bytes and a line end after it; or as gitResolve's.
   *  → Buffer[] | null: what they fill, a line and its bytes in one, the next where one ends; and after the one being
   *  filled, as it is, each object past GitObjectStore::KEPT_MAX, whose line ends in ` +`. */
  struct GitReadCall : GitCall {
    explicit GitReadCall(const Napi::CallbackInfo & info) : names(git_texts_(info[GIT_HISTORY_ASKED])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      static constexpr const char * TYPES[] = {"", " commit ", " tree ", " blob ", " tag "};
      GitHistoryRepository git;
      this->told = git.open(repository, GIT_CAT_FILE);
      if (!this->told) {
        return;
      }
      git.refs().expect(this->names.size());
      std::string line;
      for (const std::string & name : this->names) {
        uint8_t oid[GIT_OID_MAX];
        GitObject object;
        git.commits().forget();  // each is asked of git apart
        GitFound found = git.revisions().resolve(name, oid);
        if (found == GitFound::YES && !git.objects().readStreamed(oid, object)) {
          found = git.commits().missing(oid);
        }
        if (found == GitFound::YES) {
          const bool apart = object.size > GitObjectStore::KEPT_MAX;
          line.clear();
          git_append_hex_(line, oid, git.objects().oidSize());
          line.append(TYPES[object.type]).append(std::to_string(object.size)).append(apart ? " +\n" : "\n");
          if (this->put_(line, apart ? std::string_view() : object.text(), apart ? "" : "\n")) {
            if (apart) {
              this->parts.push_back({.bytes = std::move(object.bytes), .size = object.size});
            }
            continue;
          }
          found = GitFound::UNTOLD;  // no memory for it
        }
        if (!this->put_(found == GitFound::UNTOLD ? "?\n" : "\n", {}, {})) [[unlikely]] {
          this->told = false;
          return;
        }
      }
    }

    Napi::Value result(Napi::Env env) const {
      if (!this->told) {
        return env.Null();
      }
      auto all = Napi::Array::New(env, this->parts.size());
      for (uint32_t i = 0; i < this->parts.size(); ++i) {
        const Part & part = this->parts[i];
        // No one else has the bytes, which the store did not keep
        // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
        auto * const own = const_cast<uint8_t *>(part.bytes.get());
        if (part.size <= git_size_limit_(GIT_LIMIT_COPY)) {
          all.Set(i, Napi::Buffer<uint8_t>::Copy(env, own, part.size));
          continue;
        }
        const auto drop = [](Napi::Env, uint8_t *, Part * held) {
          delete held;
        };
        all.Set(i, Napi::Buffer<uint8_t>::New(env, own, part.size, drop, new Part(part)));
      }
      return all;
    }

   private:
    struct Part {
      std::shared_ptr<const uint8_t> bytes;
      size_t size = 0;
    };

    /** The memory of the parts filled: each has twice that of the one before, up to GIT_LIMIT_COPY, so that no list
     *  of names asks for more at once. */
    static constexpr size_t ROOM_MIN = size_t{64} << 10;

    /** Puts `line`, `bytes` and `end` after what the part being filled has, or in a new one; false without memory. */
    bool put_(std::string_view line, std::string_view bytes, std::string_view end) {
      const size_t size = line.size() + bytes.size() + end.size();
      if (this->parts.empty() || size > this->room_ - this->parts[this->filled_].size) {
        const size_t most = std::max(ROOM_MIN, git_size_limit_(GIT_LIMIT_COPY));
        size_t room = std::max(size, std::clamp(this->room_ * 2, ROOM_MIN, most));
        std::shared_ptr<uint8_t> made = git_new_bytes_(room);
        if (!made) [[unlikely]] {
          room = size;
          made = git_new_bytes_(room);
          if (!made) {
            return false;
          }
        }
        this->to_ = made.get();
        this->room_ = room;
        this->filled_ = this->parts.size();
        this->parts.push_back({.bytes = std::move(made)});
      }
      for (const std::string_view one : {line, bytes, end}) {
        this->to_ = std::ranges::copy(one, this->to_).out;
      }
      this->parts[this->filled_].size += size;
      return true;
    }

    const std::vector<std::string> names;
    std::vector<Part> parts;
    uint8_t * to_ = nullptr;  // past what parts[filled_] has, of room_
    size_t filled_ = 0;
    size_t room_ = 0;
    bool told = false;
  };

  /** A write: string, the ids of what was written one after the other | [code, message] | null. */
  struct GitWriteCall : GitCall {
    Napi::Value result(Napi::Env env) const {
      if (!this->told) {
        return env.Null();
      }
      if (this->answer.failure.empty()) [[likely]] {
        return Napi::String::New(env, this->answer.ids);
      }
      auto failure = Napi::Array::New(env, 2);
      failure.Set(0U, Napi::String::New(env, this->answer.code));
      failure.Set(1U, Napi::String::New(env, this->answer.failure));
      return failure;
    }

    GitWriteAnswer answer;
    bool told = false;
  };

  /** (handle, types[], bodies[], fresh); types: GIT_OBJECT_* */
  struct GitWriteObjectsCall : GitWriteCall {
    explicit GitWriteObjectsCall(const Napi::CallbackInfo & info) : fresh(arg_true_(info[3])) {
      const auto types = info[1].As<Napi::Array>();
      const auto bodies = info[2].As<Napi::Array>();
      this->objects.resize(types.Length());
      for (uint32_t i = 0; i < types.Length(); ++i) {
        uint8_t * bytes = nullptr;
        size_t size = 0;
        if (!fsh_get_bytes(info.Env(), bodies.Get(i), "writeObjects: data must be a Uint8Array", bytes, size))
          [[unlikely]] {
          return;
        }
        GitNewObject & object = this->objects[i];
        object.type = static_cast<uint8_t>(git_number_(types.Get(i)));
        object.text.append(GIT_TYPE_NAMES[object.type]).append(" ").append(std::to_string(size)).append(1, '\0');
        object.head = object.text.size();
        object.text.append(reinterpret_cast<const char *>(bytes), size);  // a copy: the caller may change its own
      }
    }

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      this->told = git_write_objects_run(repository, this->objects, this->fresh, this->answer);
    }

    std::vector<GitNewObject> objects;
    bool fresh;
  };

  /** (handle, ours, theirs, base or undefined, favorTheirs, write) → GitWriteCall's, its string the tree's id, then
   *  each path in conflict after a NUL */
  struct GitMergeTreeCall : GitWriteCall {
    static const char * refusal(const Napi::CallbackInfo & info) { return git_revisions_refusal_<0, 2>(info); }

    explicit GitMergeTreeCall(const Napi::CallbackInfo & info) :
      ours(git_text_(info[1])),
      theirs(git_text_(info[2])),
      base(git_text_(info[3])),
      based(info[3].IsString()),
      favorTheirs(arg_true_(info[4])),
      writes(arg_true_(info[5])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) { this->told = this->merge_(repository); }

    std::string ours;
    std::string theirs;
    const std::string base;
    const bool based;
    const bool favorTheirs;
    const bool writes;

   private:
    using Oid = GitTreeMerge::Oid;

    bool merge_(GitRepository & repository) {
      GitHistoryRepository git;
      if (!git.open(repository, GIT_MERGE_TREE)) {
        return false;
      }
      const std::shared_ptr<const GitSettings> settings = git.whole();
      if (settings == nullptr) {
        return false;
      }
      const std::optional<GitWriteForm> form = this->writes ? git_form_to_write_(*settings) : GIT_FRESH_FORM;
      if (!form) {
        return false;
      }
      GitNameComposer composer(settings->config.precomposeUnicode);
      Oid trees[3];  // the base's, ours and theirs
      if (
        !composer.compose(this->ours) || !composer.compose(this->theirs) ||
        !(this->based ? this->namedTrees_(git, trees) : this->commitTrees_(git, trees))
      ) {
        return false;
      }
      const GitMergeMarks marks{.ours = this->ours, .theirs = this->theirs, .favorTheirs = this->favorTheirs};
      GitTreeMerge merge(repository, git.opened(), settings, marks, this->writes);
      Oid tree{};
      if (!merge.run(trees[0], trees[1], trees[2], tree)) {
        return false;
      }
      git_append_hex_(this->answer.ids, tree.data(), git.objects().oidSize());
      for (const std::string & path : merge.conflicts) {
        this->answer.ids.append(1, '\0').append(path);
      }
      if (this->writes) {
        git_write_each_(git.objects(), merge.made, *form, false, this->answer);
      }
      return true;
    }

    static bool treeOf_(const GitHistoryRepository & git, Oid & oid) {
      GitObject tree;
      return git.revisions().peel(oid.data(), GIT_OBJECT_TREE, tree, false, false) == GitFound::YES;
    }

    bool namedTrees_(const GitHistoryRepository & git, Oid (&trees)[3]) const {
      const std::string * const names[] = {&this->base, &this->ours, &this->theirs};
      for (size_t i = 0; i < 3; ++i) {
        if (
          git.revisions().resolve(*names[i], trees[i].data(), GitRevisions::Means::TREE) != GitFound::YES ||
          !treeOf_(git, trees[i])
        ) {
          return false;
        }
      }
      return true;
    }

    /** False too where the commits have no merge base, on which git fails, or several, which git merges first. */
    bool commitTrees_(const GitHistoryRepository & git, Oid (&trees)[3]) const {
      std::vector<uint32_t> sides;
      std::vector<uint32_t> commits;
      if (
        !git.commitsOf({this->ours, this->theirs}, sides, GitRevisions::For::WALK) ||
        !git_merge_bases_(git.commits(), sides[0], sides[1], commits) || commits.size() != 1
      ) {
        return false;
      }
      commits.insert(commits.end(), sides.begin(), sides.end());
      for (size_t i = 0; i < 3; ++i) {
        std::memcpy(trees[i].data(), git.commits().id(commits[i]), git.objects().oidSize());
        if (!treeOf_(git, trees[i])) {
          return false;
        }
      }
      return true;
    }
  };

  /** (handle, tree, listed), one of the two null. */
  struct GitWriteIndexCall : GitWriteCall {
    explicit GitWriteIndexCall(const Napi::CallbackInfo & info) :
      isTree(info[1].IsString()), from(info[this->isTree ? 1 : 2].As<Napi::String>().Utf8Value()) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      this->told = git_write_index_run(repository, this->isTree, this->from, this->answer);
    }

    bool isTree;
    std::string from;
  };

  /** (handle, tree) */
  struct GitResetCall : GitWriteCall {
    static constexpr bool RETRIES = true;  // git_retries_

    explicit GitResetCall(const Napi::CallbackInfo & info) : id(info[1].As<Napi::String>().Utf8Value()) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      this->told = git_reset_run(repository, this->id, this->answer);
    }

    std::string id;
  };

  static Napi::Value bindGitSyncsForTests(const Napi::CallbackInfo & info) {
    const auto syncs = Napi::Array::New(info.Env(), std::size(git_syncs_));
    for (uint32_t i = 0; i < std::size(git_syncs_); ++i) {
      syncs.Set(i, git_syncs_[i].load(std::memory_order_relaxed));
    }
    return syncs;
  }

  static void git_history_exports(Napi::Object & exports) {
    using For = GitRevisions::For;
    exports.Set("gitSyncsForTests", Napi::Function::New(exports.Env(), bindGitSyncsForTests));
    git_export_<GitHistoryCall<git_resolve_call_, GIT_REV_PARSE>>(exports, "gitResolve");
    git_export_<GitReadCall>(exports, "gitRead");
    git_export_<GitWriteObjectsCall>(exports, "gitWriteObjects");
    git_export_<GitMergeTreeCall>(exports, "gitMergeTree");
    git_export_<GitWriteIndexCall>(exports, "gitWriteIndex");
    git_export_<GitResetCall>(exports, "gitReset");
    git_export_<GitHistoryCall<git_tree_call_, GIT_REV_LIST, git_revisions_refusal_<0, 1>>>(exports, "gitTree");
    constexpr auto pair = git_revisions_refusal_<0, 2>;
    git_export_<GitHistoryCall<git_pair_call_<git_merge_bases_ask_>, GIT_REV_LIST, pair>>(exports, "gitMergeBases");
    git_export_<GitHistoryCall<git_pair_call_<git_is_ancestor_ask_>, GIT_REV_LIST, pair>>(exports, "gitIsAncestor");
    git_export_<GitHistoryCall<git_pair_call_<git_ahead_behind_ask_, For::RANGE>, GIT_REV_LIST, pair>>(
      exports, "gitAheadBehind"
    );
    git_export_<GitLogCall>(exports, "gitLog");
    constexpr auto second = git_revisions_refusal_<1, 1>;
    git_export_<GitHistoryCall<git_refs_by_call_<git_merged_>, GIT_REV_LIST, second>>(exports, "gitMergedInto");
    git_export_<GitHistoryCall<git_refs_by_call_<git_containing_>, GIT_REV_LIST, second>>(exports, "gitRefsContaining");
  }

}  // namespace fast_fs_hash

#endif
