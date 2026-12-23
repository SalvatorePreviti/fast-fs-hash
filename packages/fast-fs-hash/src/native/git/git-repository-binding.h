/**
 * git-repository-binding.h — the native side of the JS class GitRepository: gitRepositoryCreate(root, env, revalidate,
 * programs) gives the handle each call takes first. A call is one type, which its Sync function runs here and its other
 * one on the pool; paths are absolute and `/`-separated, null answers where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_BINDING_H
#define _FAST_FS_HASH_GIT_REPOSITORY_BINDING_H

#include "core/AddonData.h"
#include "core/napi-args.h"
#include "git/GitRepository.h"
#include "git/GitRepositoryWorker.h"
#include "git/git-attribute-core.h"
#include "git/git-blob-ids-core.h"
#include "git/git-submodule-core.h"
#include "git/git-changes-core.h"
#include "git/git-config-core.h"
#include "git/git-diff-core.h"
#include "git/git-env-binding.h"
#include "git/git-ignored-core.h"
#include "git/git-search-core.h"
#include "git/git-short-id-core.h"
#include "git/git-status-core.h"
#include "git/git-tracked-core.h"
#include "git/git-untracked-core.h"
#include "git/git-work-diff-core.h"
#include "git/git-worktrees-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** What a call on a disposed GitRepository throws: a plain Error, the kind a closed Watcher throws. */
  inline constexpr const char * GIT_DISPOSED = "GitRepository is disposed";

  static constexpr const char * GIT_REVISION_REFUSAL = "git: a revision must be a string";

  static std::string git_text_(const Napi::Value & value) {
    return value.IsString() ? value.As<Napi::String>().Utf8Value() : std::string();
  }

  /** 0 for what is no number. */
  static uint32_t git_number_(const Napi::Value & value) {
    return value.IsNumber() ? value.As<Napi::Number>().Uint32Value() : 0;
  }

  static std::vector<std::string> git_texts_(const Napi::Value & value) {
    std::vector<std::string> out;
    if (!value.IsArray()) {
      return out;
    }
    const auto list = value.As<Napi::Array>();
    const uint32_t n = list.Length();
    out.reserve(arg_room_(n));
    for (uint32_t i = 0; i < n; ++i) {
      const Napi::Value item = list.Get(i);
      if (item.IsEmpty()) [[unlikely]] {
        break;  // its getter threw: the binding stops on that
      }
      out.push_back(git_text_(item));
    }
    return out;
  }

  /** The names `value` lists, placed and checked by GitFolderNames::place; `keep`: those beside everything stay. */
  static GitFolderNames git_folder_names_(const Napi::Value & value, bool keep) {
    return {.given = git_texts_(value), .listed = value.IsArray(), .keep = keep};
  }

  /** A code per character: a string crosses for a fraction of a typed array's cost. */
  static Napi::Value git_codes_to_js_(Napi::Env env, const std::vector<uint8_t> & codes) {
    return Napi::String::New(env, std::string(codes.begin(), codes.end()));
  }

  /** What every call has: each adds `run` and `result`, and is made from its function's arguments. */
  struct GitCall {
    /** Whether `call` may wait for the disk long: then it waits for the pool's walk limit. */
    static bool walks(const GitCall & /*call*/) noexcept { return false; }

    /** What is wrong with the arguments after the handle; null: nothing. */
    static const char * refusal(const Napi::CallbackInfo & /*info*/) { return nullptr; }
  };

  /** (handle) → { top, gitDir, commonDir, bare, sha256 } | null */
  struct GitInfoCall : GitCall {
    explicit GitInfoCall(const Napi::CallbackInfo & /*info*/) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) { this->told = git_info_run(repository, this->info); }

    Napi::Value result(Napi::Env env) const {
      if (!this->told) {
        return env.Null();
      }
      auto out = Napi::Object::New(env);
      out.Set("top", this->info.top.empty() ? env.Null() : Napi::String::New(env, this->info.top));
      out.Set("gitDir", this->info.gitDir);
      out.Set("commonDir", this->info.commonDir);
      out.Set("bare", this->info.bare);
      out.Set("sha256", this->info.sha256);
      return out;
    }

    GitInfo info;
    bool told = false;
  };

  /** (handle, paths[], ignored) → string, an index into the JS side's GIT_STATUS_NAMES per character */
  struct GitStatusCall : GitCall {
    static constexpr bool RETRIES = true;  // git_retries_
    static bool walks(const GitStatusCall & /*call*/) noexcept { return true; }

    explicit GitStatusCall(const Napi::CallbackInfo & info) : paths(git_texts_(info[1])), ignored(arg_true_(info[2])) {}

    void run(GitRepository & repository, ThreadPool * pool) {
      const auto elsewhere =
        [&](const std::string & path, const GitIndexEntry & entry, auto & folders, size_t oidSize) {
          return git_status_elsewhere_(repository, pool, path, entry, folders, oidSize);
        };
      git_status_run(repository, std::move(this->paths), this->ignored, elsewhere, this->codes);
    }

    Napi::Value result(Napi::Env env) const { return git_codes_to_js_(env, this->codes); }

    std::vector<std::string> paths;
    std::vector<uint8_t> codes;
    bool ignored;
  };

  /** (handle, paths[]) → string, a GIT_IGNORED_* per character */
  struct GitIgnoredCall : GitCall {
    static bool walks(const GitIgnoredCall & /*call*/) noexcept { return true; }

    explicit GitIgnoredCall(const Napi::CallbackInfo & info) : paths(git_texts_(info[1])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      git_ignored_run(repository, std::move(this->paths), this->codes);
    }

    Napi::Value result(Napi::Env env) const { return git_codes_to_js_(env, this->codes); }

    std::vector<std::string> paths;
    std::vector<uint8_t> codes;
  };

  /** (handle, paths[], name) → (string | null)[] */
  struct GitAttributeCall : GitCall {
    static bool walks(const GitAttributeCall & /*call*/) noexcept { return true; }

    static const char * refusal(const Napi::CallbackInfo & info) {
      return info[2].IsString() && git_attribute_name_valid(info[2].As<Napi::String>().Utf8Value())
        ? nullptr
        : "attribute: name must be an attribute name: letters, digits, '-', '.' and '_', not starting with '-'";
    }

    explicit GitAttributeCall(const Napi::CallbackInfo & info) : paths(git_texts_(info[1])), name(git_text_(info[2])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      if (this->name == GIT_ATTRIBUTE_OBJECTMODE) {
        git_object_modes_run(repository, std::move(this->paths), this->states);
      } else {
        git_attribute_run(repository, std::move(this->paths), this->name, this->states);
      }
    }

    Napi::Value result(Napi::Env env) const {
      auto out = Napi::Array::New(env, this->states.size());
      Napi::Value last = env.Null();
      for (size_t i = 0; i < this->states.size(); ++i) {
        const std::optional<std::string> & state = this->states[i];
        if (i == 0 || state != this->states[i - 1]) {  // neighbours mostly agree: one JS string for them all
          last = state ? Napi::String::New(env, *state) : env.Null();
        }
        out.Set(static_cast<uint32_t>(i), last);
      }
      return out;
    }

    std::vector<std::string> paths;
    std::string name;
    std::vector<std::optional<std::string>> states;
  };

  /** (handle, of) → [key, value | null][] | null */
  struct GitConfigCall : GitCall {
    static const char * refusal(const Napi::CallbackInfo & info) {
      return info[1].IsNumber() ? nullptr : "config: of must be a number";
    }

    explicit GitConfigCall(const Napi::CallbackInfo & info) :
      of(static_cast<GitConfigFiles>(info[1].As<Napi::Number>().Uint32Value())) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      this->entries = git_config_run(repository, this->of);
    }

    Napi::Value result(Napi::Env env) const {
      if (this->entries == nullptr) {
        return env.Null();
      }
      auto out = Napi::Array::New(env, this->entries->size());
      for (size_t i = 0; i < this->entries->size(); ++i) {
        const auto & [key, value] = (*this->entries)[i];
        auto pair = Napi::Array::New(env, 2);
        pair.Set(0U, Napi::String::New(env, key));
        pair.Set(1U, value ? Napi::String::New(env, *value) : env.Null());
        out.Set(static_cast<uint32_t>(i), pair);
      }
      return out;
    }

    GitConfigList entries;
    GitConfigFiles of;
  };

  /** `bytes` as a Buffer, moved into it past GIT_LIMIT_COPY. */
  inline Napi::Value git_bytes_to_js_(Napi::Env env, std::string & bytes) {
    if (bytes.size() <= git_size_limit_(GIT_LIMIT_COPY)) {
      return Napi::Buffer<char>::Copy(env, bytes.data(), bytes.size());
    }
    auto * const held = new std::string(std::move(bytes));
    const auto drop = [](Napi::Env, char *, std::string * own) {
      delete own;
    };
    return Napi::Buffer<char>::New(env, held->data(), held->size(), drop, held);
  }

  /** (handle, paths[]) → Buffer, a line per path: its blob's id, or nothing */
  struct GitBlobIdsCall : GitCall {
    static constexpr bool RETRIES = true;  // git_retries_
    static bool walks(const GitBlobIdsCall & /*call*/) noexcept { return true; }

    explicit GitBlobIdsCall(const Napi::CallbackInfo & info) : paths(git_texts_(info[1])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      git_blob_ids_run(repository, std::move(this->paths), this->ids);
    }

    Napi::Value result(Napi::Env env) { return git_bytes_to_js_(env, this->ids); }

    std::vector<std::string> paths;
    std::string ids;
  };

  /** A call whose answer is text → string | null; Buffer where no string holds it, as of a large repository's refs */
  struct GitTextCall : GitCall {
    Napi::Value result(Napi::Env env) {
      if (!this->text) {
        return env.Null();
      }
      if (this->text->size() > git_size_limit_(GIT_LIMIT_TEXT_STRING)) [[unlikely]] {
        return git_bytes_to_js_(env, *this->text);
      }
      return Napi::String::New(env, *this->text);
    }

    std::optional<std::string> text;
  };

  /** (handle, names[]): a line per name */
  struct GitRefsCall : GitTextCall {
    static const char * refusal(const Napi::CallbackInfo & info) {
      return info[1].IsArray() ? nullptr : "refs: names must be an array";
    }

    explicit GitRefsCall(const Napi::CallbackInfo & info) : names(git_texts_(info[1])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) { this->text = git_refs_run(repository, this->names); }

    std::vector<std::string> names;
  };

  /** (handle, prefix): a line per ref */
  struct GitRefListCall : GitTextCall {
    explicit GitRefListCall(const Napi::CallbackInfo & info) : prefix(git_text_(info[1])) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) {
      this->text = git_ref_list_run(repository, this->prefix);
    }

    std::string prefix;
  };

  /** (handle): five fields per work tree */
  struct GitWorktreesCall : GitTextCall {
    explicit GitWorktreesCall(const Napi::CallbackInfo & /*info*/) {}

    void run(GitRepository & repository, ThreadPool * /*pool*/) { this->text = git_worktrees_run(repository); }
  };

  /** (handle, indexFile, folders, stage, unchecked, pathspecs) */
  static void git_options_from_js_(
    const Napi::CallbackInfo & info, GitTrackedOptions & options, GitFolderNames & names
  ) {
    options.indexFile = git_text_(info[1]);
    names = git_folder_names_(info[2], false);
    options.stage = arg_true_(info[3]);
    options.unchecked = arg_true_(info[4]);
    options.pathspecs = git_texts_(info[5]);
  }

  /** (handle, indexFile, excludeStandard, ignored, directory, folders, pathspecs) */
  static void git_options_from_js_(
    const Napi::CallbackInfo & info, GitUntrackedOptions & options, GitFolderNames & names
  ) {
    options.indexFile = git_text_(info[1]);
    options.excludeStandard = arg_true_(info[2]);
    options.ignored = arg_true_(info[3]);
    options.directory = arg_true_(info[4]);
    names = git_folder_names_(info[5], true);
    options.pathspecs = git_texts_(info[6]);
  }

  /** (handle, texts, index, untracked, words, ignoreCase, binary, folders, pathspecs, stop, lines, allTexts, revision)
   */
  static void git_options_from_js_(
    const Napi::CallbackInfo & info, GitSearchOptions & options, GitFolderNames & names
  ) {
    options.texts = git_texts_(info[1]);
    options.index = arg_true_(info[2]);
    options.untracked = arg_true_(info[3]);
    options.words = arg_true_(info[4]);
    options.ignoreCase = arg_true_(info[5]);
    options.binary = arg_true_(info[6]);
    names = git_folder_names_(info[7], false);
    options.pathspecs = git_texts_(info[8]);
    options.lines = arg_true_(info[10]);
    options.allTexts = arg_true_(info[11]);
    if (info[12].IsString()) {
      options.revision = git_text_(info[12]);
    }
  }

  /** (handle, untracked, folders, renames, pathspecs, ignored, ignoreSubmodules) */
  static void git_options_from_js_(
    const Napi::CallbackInfo & info, GitChangesOptions & options, GitFolderNames & names
  ) {
    options.untracked = static_cast<uint8_t>(git_number_(info[1]));
    names = git_folder_names_(info[2], true);
    options.renames = arg_true_(info[3]);
    options.pathspecs = git_texts_(info[4]);
    options.ignored = arg_true_(info[5]);
    options.submodules = git_submodule_ignore_(git_text_(info[6]));
  }

  /** (handle, from, side, to, mergeBase, untracked, format, filter, renames, folders, pathspecs, context, moved,
   *  binary, srcPrefix, dstPrefix, untrackedApart, ignoreSubmodules,
   *  algorithm) */
  static void git_options_from_js_(const Napi::CallbackInfo & info, GitDiffOptions & options, GitFolderNames & names) {
    options.from = git_text_(info[1]);
    options.fromEmpty = info[1].IsString() && options.from.empty();
    const uint32_t side = git_number_(info[2]);
    options.fromIndex = side == 3;
    options.side = options.fromIndex ? GitDiffSide::WORK_TREE : static_cast<GitDiffSide>(side);
    options.to = git_text_(info[3]);
    options.mergeBase = arg_true_(info[4]);
    options.added = git_folder_names_(info[5], true);
    options.untracked = options.added.listed ? !options.added.given.empty() : arg_true_(info[5]);
    options.format = static_cast<uint8_t>(git_number_(info[6]));
    options.filter = git_text_(info[7]);
    options.detect = arg_true_(info[8]) ? GitDetect::RENAMES : GitDetect::NONE;
    names = git_folder_names_(info[9], false);
    options.pathspecs = git_texts_(info[10]);
    options.context = git_number_(info[11]);
    options.moved = arg_true_(info[12]);
    options.binary = arg_true_(info[13]);
    options.prefixes = {.from = git_text_(info[14]), .to = git_text_(info[15])};
    options.apart = arg_true_(info[16]);
    options.submodules = git_submodule_ignore_(git_text_(info[17])).value_or(options.submodules);
    options.algorithm = git_line_algorithm_(git_text_(info[18]));
  }

  /** (handle, revisions[] or the one alone, length) */
  static void git_options_from_js_(const Napi::CallbackInfo & info, GitShortIdOptions & options) {
    options.alone = info[1].IsString();
    options.revisions = options.alone ? std::vector{git_text_(info[1])} : git_texts_(info[1]);
    options.length = git_number_(info[2]);
  }

  /** A call whose answer is the bytes `Run` writes → Buffer | null; of another `Answer`, its own `result` */
  template <typename Options, auto Run, bool walk, typename Answer = std::string>
  struct GitBytesCall : GitCall {
    static bool walks(const GitBytesCall & /*call*/) noexcept { return walk; }

    explicit GitBytesCall(const Napi::CallbackInfo & info) {
      if constexpr (requires { this->options.folders; }) {
        git_options_from_js_(info, this->options, this->names);
      } else {
        git_options_from_js_(info, this->options);
      }
    }

    void run(GitRepository & repository, ThreadPool * pool) {
      if constexpr (requires { this->options.folders; }) {
        if (!this->names.place(repository, this->options.folders, this->options.everything)) {
          return;
        }
      }
      if constexpr (std::is_invocable_v<decltype(Run), GitRepository &, const Options &, ThreadPool *, Answer &>) {
        this->told = Run(repository, this->options, pool, this->answer);
      } else {
        this->told = Run(repository, this->options, this->answer);
      }
    }

    Napi::Value result(Napi::Env env) { return this->told ? git_bytes_to_js_(env, this->answer) : env.Null(); }

    Options options;
    GitFolderNames names;  // what places options.folders, for a call that has them
    Answer answer;
    bool told = false;
  };

  using GitTrackedCall = GitBytesCall<GitTrackedOptions, git_tracked_run, true>;
  using GitUntrackedCall = GitBytesCall<GitUntrackedOptions, git_untracked_run, true>;
  struct GitSearchCall : GitBytesCall<GitSearchOptions, git_search_run, true> {
    explicit GitSearchCall(const Napi::CallbackInfo & info) : GitBytesCall(info) {
      if (info[9].IsTypedArray()) {
        const auto stop = info[9].As<Napi::Uint8Array>();
        this->options.stop = stop.Data();
        this->stop_ = Napi::ObjectReference::New(stop, 1);
      }
    }

   private:
    Napi::ObjectReference stop_;  // keeps options.stop's byte
  };
  struct GitChangesCall : GitBytesCall<GitChangesOptions, git_changes_run, true> {
    using GitBytesCall::GitBytesCall;
    static constexpr bool RETRIES = true;  // git_retries_
  };
  using GitShortIdsCall = GitBytesCall<GitShortIdOptions, git_short_ids_run, false>;
  struct GitDiffCall : GitBytesCall<GitDiffOptions, git_diff_run, false, GitDiffAnswer> {
    using GitBytesCall::GitBytesCall;
    static constexpr bool RETRIES = true;  // git_retries_

    /** No answer for an empty `from`, before anything is read. */
    void run(GitRepository & repository, ThreadPool * pool) {
      if (!this->options.fromEmpty) {
        GitBytesCall::run(repository, pool);
      }
    }

    Napi::Value result(Napi::Env env) { return this->told ? git_bytes_to_js_(env, this->answer.bytes) : env.Null(); }

    /** Against the work tree it walks as changes() does; two trees or a tree and the index read no folder. */
    static bool walks(const GitDiffCall & call) noexcept { return call.options.side == GitDiffSide::WORK_TREE; }
  };

  /** GitDiffCall of a records' format → [numbers, names, headings, text | null, moved | null, nested | null] | null, as
   *  GitDiffAnswer has them */
  struct GitDiffRecordsCall : GitDiffCall {
    using GitDiffCall::GitDiffCall;

    Napi::Value result(Napi::Env env) {
      if (!this->told) {
        return env.Null();
      }
      const auto numbersOf = [env](const std::vector<uint32_t> & told) {
        auto numbers = Napi::Uint32Array::New(env, told.size());
        if (!told.empty()) {
          std::memcpy(numbers.Data(), told.data(), told.size() * sizeof(uint32_t));
        }
        return numbers;
      };
      auto out = Napi::Array::New(env, 6);
      out.Set(0U, numbersOf(this->answer.numbers));
      out.Set(1U, git_bytes_to_js_(env, this->answer.names));
      out.Set(2U, git_bytes_to_js_(env, this->answer.headings));
      out.Set(3U, this->answer.text ? git_bytes_to_js_(env, this->answer.bytes) : env.Null());
      out.Set(4U, this->options.moved ? Napi::Value(numbersOf(this->answer.moved)) : env.Null());
      out.Set(5U, this->options.apart ? git_bytes_to_js_(env, this->answer.nested) : env.Null());
      return out;
    }
  };

  /** gitRepositoryCreate(root, env, revalidate, programs, tells) → the handle, which a worker shares; reads no file.
   *  `programs`: whether a filter's program may be started (never on Windows), once bindGitRepositoryPrograms gave it
   *  its environment. `tells`: whether a call gives a symbol of the reason in place of null (git_told_). */
  static Napi::Value bindGitRepositoryCreate(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString() || !info[1].IsObject()) {
      Napi::TypeError::New(env, "GitRepository: root must be a string and env an object").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    std::shared_ptr<GitProgramEnv> programs;
#ifndef _WIN32
    if (arg_true_(info[3])) {
      programs = std::make_shared<GitProgramEnv>();
    }
#endif
    std::string root = git_text_(info[0]);
    GitEnv variables = git_env_from_js(info[1].As<Napi::Object>());
#ifndef _WIN32
    if (variables.path && git_path_relative_(*variables.path)) {
      variables.pathFrom = root;
    }
#endif
    return git_handle_of_(
      env,
      std::make_shared<GitRepository>(
        std::move(root), std::move(variables), arg_true_(info[2]), std::move(programs), arg_true_(info[4])
      )
    );
  }

  /** gitRepositoryDispose(handle, forget) → whether it held a reference, let go: every call after refused; what it
   * keeps given back to JS with its last reference, a call under way's at its end. `forget` (clear()): its state, its
   * objects store and work tree forget first what they keep, in place, for every repository holding them. */
  static Napi::Value bindGitRepositoryDispose(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    GitRepositoryHandle * const handle =
      info[0].IsExternal() ? info[0].As<Napi::External<GitRepositoryHandle>>().Data() : nullptr;
    const bool held = handle != nullptr && *handle != nullptr;
    if (held) {
      if (arg_true_(info[1])) {
        (*handle)->clear();
      }
      git_release_(env, *handle);
    }
    return Napi::Boolean::New(env, held);
  }

  /** gitRepositoryDamagedError(type): the class a call's GitDamage is thrown as, constructed (path, object | null). */
  static Napi::Value bindGitRepositoryDamagedError(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    AddonData * const addon = AddonData::get(env);
    if (addon != nullptr && info[0].IsFunction()) {
      if (addon->gitDamagedError != nullptr) {
        napi_delete_reference(env, addon->gitDamagedError);
      }
      napi_create_reference(env, info[0], 1, &addon->gitDamagedError);
    }
    return env.Undefined();
  }

  /** gitRepositoryPrograms(handle, read): gives the environment of a filter's program, which `read` gives
   *  (git_programs_from_js), unless given already. Holds its own reference across `read`, which may let the handle go.
   */
  static Napi::Value bindGitRepositoryPrograms(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsExternal() || !info[1].IsFunction()) {
      Napi::TypeError::New(env, "GitRepository: not a repository's handle").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    GitRepositoryHandle held = *info[0].As<Napi::External<GitRepositoryHandle>>().Data();  // null once disposed
    if (held != nullptr && held->programs != nullptr && held->programs->lacked()) {
      const Napi::Value read = info[1].As<Napi::Function>().Call({});
      if (!env.IsExceptionPending()) {  // else nothing is kept: the next call reads it again
        held->programs->give(git_programs_from_js(read));
      }
    }
    git_release_(env, held);
    return env.Undefined();
  }

  template <typename Call>
  static const char * git_refusal_(const Napi::CallbackInfo & info) {
    return info[0].IsExternal() ? Call::refusal(info) : "GitRepository: not a repository's handle";
  }

  /** The repository info[0] holds; null once disposed. */
  static const GitRepositoryHandle & git_handle_(const Napi::CallbackInfo & info) {
    return *info[0].As<Napi::External<GitRepositoryHandle>>().Data();
  }

  template <typename Call>
  static Napi::Value bindGitSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (const char * const refusal = git_refusal_<Call>(info); refusal != nullptr) {
      Napi::TypeError::New(env, refusal).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    if (git_handle_(info) == nullptr) {
      Napi::Error::New(env, GIT_DISPOSED).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    GitRepositoryHandle held = git_handle_(info);  // the call's own, as reading an argument may let the handle go
    AddonData * const addon = AddonData::get(env);
    Call call(info);
    if (env.IsExceptionPending()) [[unlikely]] {
      git_release_(env, held);
      return env.Undefined();  // reading an argument threw
    }
    GitDamage damage(held->tells);
    {
      const GitDamageScope scope(&damage);
      call.run(*held, addon == nullptr ? nullptr : &addon->pool);
    }
    Napi::Value answer;
    if (damage.found()) [[unlikely]] {
      answer = git_damage_error_(env, damage);
    } else if (git_retries_<Call> && damage.lacked()) {
      answer = git_handle_of_(env, held);
    } else {
      answer = git_told_(env, call.result(env), damage);
    }
    git_release_(env, held);
    if (damage.found()) [[unlikely]] {
      Napi::Error(env, answer).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return answer;
  }

  template <typename Call>
  static Napi::Value bindGit(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (const char * const refusal = git_refusal_<Call>(info); refusal != nullptr) {
      deferred.Reject(Napi::TypeError::New(env, refusal).Value());
      return deferred.Promise();
    }
    if (git_handle_(info) == nullptr) {
      deferred.Reject(Napi::Error::New(env, GIT_DISPOSED).Value());
      return deferred.Promise();
    }
    GitRepositoryHandle held = git_handle_(info);  // the call's own, as reading an argument may let the handle go
    Call call(info);
    if (env.IsExceptionPending()) [[unlikely]] {
      git_release_(env, held);
      return env.Undefined();  // reading an argument threw: no worker, as bindGitSync
    }
    auto * worker = new GitRepositoryWorker<Call>(env, deferred, std::move(held), std::move(call));
    worker->Queue();
    return deferred.Promise();
  }

  /** Sets `name` and `name`Sync. */
  template <typename Call>
  static void git_export_(Napi::Object & exports, const std::string & name) {
    const Napi::Env env = exports.Env();
    exports.Set(name, Napi::Function::New(env, bindGit<Call>));
    exports.Set(name + "Sync", Napi::Function::New(env, bindGitSync<Call>));
  }

  /** (limits?: (number | undefined)[]) → number[]: sets each limit given, by GitLimit, to a positive integer; the
   *  limits in force. A test's alone, in a process of its own, to reach the way past each at a few KiB. */
  static Napi::Value bindGitLimitsForTests(const Napi::CallbackInfo & info) {
    const Napi::Env env = info.Env();
    if (info.Length() > 0 && info[0].IsArray()) {
      const auto given = info[0].As<Napi::Array>();
      for (uint32_t i = 0; i < GIT_LIMIT_COUNT && i < given.Length(); ++i) {
        const Napi::Value value = given.Get(i);
        const double size = value.IsNumber() ? value.As<Napi::Number>().DoubleValue() : 0;
        if (size >= 1 && size <= 9007199254740991.0 && size == static_cast<double>(static_cast<uint64_t>(size))) {
          git_limits_[i].store(static_cast<uint64_t>(size), std::memory_order_relaxed);
        }
      }
    }
    auto out = Napi::Array::New(env, GIT_LIMIT_COUNT);
    for (uint32_t i = 0; i < GIT_LIMIT_COUNT; ++i) {
      out.Set(i, Napi::Number::New(env, static_cast<double>(git_limit_(static_cast<GitLimit>(i)))));
    }
    return out;
  }

  /** () → the bytes V8 was told of beside its heap (napi_adjust_external_memory), which process.memoryUsage() does not
   *  show on Node 26: tests read what a repository tells by it. */
  static Napi::Value bindExternalMemoryForTests(const Napi::CallbackInfo & info) {
    int64_t total = 0;
    napi_adjust_external_memory(info.Env(), 0, &total);
    return Napi::Number::New(info.Env(), static_cast<double>(total));
  }

  /** () → the small files read whole (git_read_) in this process so far, by every thread: what a kept answer reads. */
  static Napi::Value bindGitReadsForTests(const Napi::CallbackInfo & info) {
    uint64_t reads = 0;
    for (const GitReadCount & count : git_read_counts_) {
      reads += count.reads.load(std::memory_order_relaxed);
    }
    return Napi::Number::New(info.Env(), static_cast<double>(reads));
  }

  static void git_repository_exports(Napi::Object & exports) {
    exports.Set("gitLimitsForTests", Napi::Function::New(exports.Env(), bindGitLimitsForTests));
    exports.Set("gitReadsForTests", Napi::Function::New(exports.Env(), bindGitReadsForTests));
    exports.Set("externalMemoryForTests", Napi::Function::New(exports.Env(), bindExternalMemoryForTests));
    exports.Set("gitRepositoryCreate", Napi::Function::New(exports.Env(), bindGitRepositoryCreate));
    exports.Set("gitRepositoryPrograms", Napi::Function::New(exports.Env(), bindGitRepositoryPrograms));
    exports.Set("gitRepositoryDispose", Napi::Function::New(exports.Env(), bindGitRepositoryDispose));
    exports.Set("gitRepositoryDamagedError", Napi::Function::New(exports.Env(), bindGitRepositoryDamagedError));
    git_export_<GitInfoCall>(exports, "gitInfo");
    git_export_<GitStatusCall>(exports, "gitStatus");
    git_export_<GitIgnoredCall>(exports, "gitIgnored");
    git_export_<GitAttributeCall>(exports, "gitAttribute");
    git_export_<GitBlobIdsCall>(exports, "gitBlobIds");
    git_export_<GitTrackedCall>(exports, "gitTracked");
    git_export_<GitSearchCall>(exports, "gitSearch");
    git_export_<GitUntrackedCall>(exports, "gitUntracked");
    git_export_<GitChangesCall>(exports, "gitChanges");
    git_export_<GitDiffCall>(exports, "gitDiff");
    git_export_<GitDiffRecordsCall>(exports, "gitDiffRecords");
    git_export_<GitShortIdsCall>(exports, "gitShortIds");
    git_export_<GitConfigCall>(exports, "gitConfig");
    git_export_<GitRefsCall>(exports, "gitRefs");
    git_export_<GitRefListCall>(exports, "gitRefList");
    git_export_<GitWorktreesCall>(exports, "gitWorktrees");
  }

}  // namespace fast_fs_hash

#endif