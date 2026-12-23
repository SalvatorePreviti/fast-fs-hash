/**
 * git-lines-binding.h — gitLines(from, to, hunks, context, algorithm, indents) and gitMergeText(base, ours, theirs,
 * labels, size, favorTheirs): the line comparison and the merge of texts on buffers, for their tests.
 */

#ifndef _FAST_FS_HASH_GIT_LINES_BINDING_H
#define _FAST_FS_HASH_GIT_LINES_BINDING_H

#include "core/napi-args.h"
#include "core/napi-helpers.h"
#include "git/git-lines-core.h"
#include "git/git-merge-text-core.h"

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>

namespace fast_fs_hash {

  /** (from, to, hunks, context, algorithm: GitLineAlgorithm's number, 0 when left out, indents: true then) → { binary,
   *  removed, added, groupMoves, hunks: four numbers each } | null where only git can tell */
  static Napi::Value bindGitLines(const Napi::CallbackInfo & info) {
    const Napi::Env env = info.Env();
    uint8_t * from = nullptr;
    uint8_t * to = nullptr;
    size_t fromSize = 0;
    size_t toSize = 0;
    if (
      !fsh_get_bytes(env, info[0], "gitLines: from must be a Uint8Array", from, fromSize) ||
      !fsh_get_bytes(env, info[1], "gitLines: to must be a Uint8Array", to, toSize)
    ) [[unlikely]] {
      return env.Undefined();
    }
    const std::string_view a(reinterpret_cast<char *>(from), fromSize);
    const std::string_view b(reinterpret_cast<char *>(to), toSize);
    GitLineDiff diff;
    const GitLinesFor what = !arg_bool_(info, 2) ? GitLinesFor::COUNTS
      : arg_bool_(info, 3)                       ? GitLinesFor::CONTEXT
                                                 : GitLinesFor::HUNKS;
    const GitLineRules rules{
      .algorithm = static_cast<GitLineAlgorithm>(info[4].IsNumber() ? info[4].As<Napi::Number>().Uint32Value() : 0),
      .indents = info[5].IsUndefined() || arg_bool_(info, 5),
    };
    if (!diff.run(a, b, what, rules)) [[unlikely]] {
      return env.Null();
    }
    auto hunks = Napi::Uint32Array::New(env, diff.hunks.size() * 4);
    if (!diff.hunks.empty()) {
      std::memcpy(hunks.Data(), diff.hunks.data(), diff.hunks.size() * sizeof(GitHunk));
    }
    auto out = Napi::Object::New(env);
    out.Set("binary", GitLineDiff::isBinary(a, b));
    out.Set("removed", diff.removed);
    out.Set("added", diff.added);
    out.Set("groupMoves", static_cast<double>(diff.groupMoves));
    out.Set("hunks", hunks);
    return out;
  }

  /** (base, ours, theirs, our label, their label, a marker's size, favorTheirs) → { text, conflicts } | null where only
   *  git can tell */
  static Napi::Value bindGitMergeText(const Napi::CallbackInfo & info) {
    const Napi::Env env = info.Env();
    std::string_view texts[3];
    for (size_t i = 0; i < 3; ++i) {
      uint8_t * bytes = nullptr;
      size_t size = 0;
      if (!fsh_get_bytes(env, info[i], "gitMergeText: a text must be a Uint8Array", bytes, size)) [[unlikely]] {
        return env.Undefined();
      }
      texts[i] = {reinterpret_cast<char *>(bytes), size};
    }
    const std::string ours = info[3].As<Napi::String>().Utf8Value();
    const std::string theirs = info[4].As<Napi::String>().Utf8Value();
    const GitMergeMarks marks{
      .ours = ours,
      .theirs = theirs,
      .size = info[5].As<Napi::Number>().Uint32Value(),
      .favorTheirs = arg_bool_(info, 6),
    };
    GitTextMerge merge;
    std::string text;
    if (!merge.run(texts[0], texts[1], texts[2], marks, text)) [[unlikely]] {
      return env.Null();
    }
    auto out = Napi::Object::New(env);
    out.Set("text", Napi::Buffer<char>::Copy(env, text.data(), text.size()));
    out.Set("conflicts", merge.conflicts);
    return out;
  }
}  // namespace fast_fs_hash

#endif
