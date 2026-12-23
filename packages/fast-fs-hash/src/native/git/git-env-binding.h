/**
 * git-env-binding.h — the environment git finds its config by, read from the JS objects git-env.ts makes.
 */

#ifndef _FAST_FS_HASH_GIT_ENV_BINDING_H
#define _FAST_FS_HASH_GIT_ENV_BINDING_H

#include <napi.h>

#ifdef _WIN32
#  include <algorithm>
#else
#  include <cstring>
#  include <memory>
#  include <string>
#  include <utility>

extern char ** environ;
#endif

#include "core/napi-args.h"
#include "git/git-config-files.h"

namespace fast_fs_hash {

  /** What GitProgramEnv::give takes: `value` is true, this process's own environment, or the `NAME=value` of each
   *  variable. */
  inline std::string git_programs_from_js([[maybe_unused]] const Napi::Value & value) {
    std::string all;
#ifndef _WIN32
    if (value.IsArray()) {
      for (const std::string & each : arg_string_array_(value)) {
        all.append(each.c_str(), each.find('\0') == std::string::npos ? each.size() + 1 : 0);  // none holds a NUL
      }
    } else {
      for (char * const * each = environ; *each != nullptr; ++each) {
        all.append(*each, std::strlen(*each) + 1);
      }
    }
#endif
    return all;
  }

  /** GIT_LITERAL_PATHSPECS, GIT_GLOB_PATHSPECS, GIT_NOGLOB_PATHSPECS and GIT_ICASE_PATHSPECS, each "" when not set. */
  inline GitPathspecEnv git_pathspec_env_(const Napi::Array & set) {
    GitPathspecEnv pathspecs;
    bool * const flags[]{&pathspecs.literal, &pathspecs.glob, &pathspecs.noglob, &pathspecs.icase};
    for (uint32_t i = 0; i < std::size(flags); ++i) {
      const Napi::Value text = set.Get(i);
      const std::optional<bool> truth =
        git_config_truth_(text.IsString() ? text.As<Napi::String>().Utf8Value() : std::string());
      *flags[i] = truth.value_or(false);
      pathspecs.refused = pathspecs.refused || !truth;
    }
    pathspecs.refused = pathspecs.refused || (pathspecs.glob && pathspecs.noglob) ||
      (pathspecs.literal && (pathspecs.glob || pathspecs.icase));
    return pathspecs;
  }

  /** `value`'s home, xdgConfigHome, configGlobal and configSystem (absent: unset), noSystem, attrNoSystem, path,
   *  developerDir and ceilings; anything but a string is unset, as the JS spells an unset variable "", but for the
   *  places of the repository, where git fails on "". The system files are git's (git_system_files_ finds them).
   *  config: GIT_CONFIG_PARAMETERS, then the keys and values GIT_CONFIG_COUNT counts; null where git fails on these. */
  inline GitEnv git_env_from_js(const Napi::Object & value) {
    const auto place = [](const Napi::Value & item) -> std::optional<std::string> {
      if (!item.IsString()) {
        return std::nullopt;
      }
      std::string path = item.As<Napi::String>().Utf8Value();
#ifdef _WIN32
      std::ranges::replace(path, '\\', '/');
#endif
      return path;
    };
    const auto str = [](const Napi::Value & item) {
      return item.IsString() ? item.As<Napi::String>().Utf8Value() : std::string();
    };
    const auto given = [&str](const Napi::Value & item) {
      return item.IsString() ? std::optional(str(item)) : std::nullopt;
    };
    const Napi::Value global = value.Get("configGlobal");
    const Napi::Value system = value.Get("configSystem");
    const std::string noSystem = str(value.Get("noSystem"));
    GitEnv env;
    env.home = str(value.Get("home"));
    env.xdgConfigHome = str(value.Get("xdgConfigHome"));
    env.configGlobal = str(global);
    env.hasConfigGlobal = global.IsString();
    env.path = given(value.Get("path"));
    env.developerDir = str(value.Get("developerDir"));
    env.pwd = str(value.Get("pwd"));
    env.ceilings = place(value.Get("ceilings")).value_or(std::string());
    env.gitDir = place(value.Get("gitDir"));
    env.workTree = place(value.Get("workTree"));
    env.indexFile = place(value.Get("indexFile"));
    env.configSystemFile = str(system);
    env.hasConfigSystemFile = system.IsString();
    env.noSystem = git_config_truth_(noSystem).value_or(false);
    env.attrNoSystem = git_config_truth_(str(value.Get("attrNoSystem")));
    env.acrossFilesystem = git_config_truth_(str(value.Get("acrossFilesystem")));
    env.timeZone = given(value.Get("timeZone"));
    env.characters = given(value.Get("characters"));
    env.otherOwner = str(value.Get("otherOwner"));
    env.sudoUser = str(value.Get("sudoUser"));
    if (const Napi::Value set = value.Get("rare"); set.IsObject()) {
      const auto rare = set.As<Napi::Object>();
      env.commonDir = place(rare.Get("commonDir"));
      env.configFile = given(rare.Get("configFile"));
      env.refStorage = given(rare.Get("refStorage"));
      env.objects = place(rare.Get("objects"));
      env.alternates = str(rare.Get("alternates"));
      if (const std::optional<std::string> factor = given(rare.Get("sameName"))) {
        env.sameName = std::strtol(factor->c_str(), nullptr, 10);
      }
      env.dateNow = given(rare.Get("dateNow"));
      env.graftFile = place(rare.Get("graftFile"));
      env.shallowFile = place(rare.Get("shallowFile"));
      env.attrSource = given(rare.Get("attrSource"));
      if (const Napi::Value base = rare.Get("replaceBase"); base.IsNull()) {  // absent: git's own
        env.replaceBase.reset();
      } else if (base.IsString()) {
        env.replaceBase = str(base);
      }
      if (const Napi::Value flags = rare.Get("pathspecs"); flags.IsArray()) {
        env.pathspecs = git_pathspec_env_(flags.As<Napi::Array>());
      }
    }
#ifdef _WIN32
    // A leading tilde splices the home into gitdir: patterns, where wildmatch reads a backslash as an escape; git for
    // Windows matches a home spelled with either separator.
    std::ranges::replace(env.home, '\\', '/');
#endif
    const Napi::Value config = value.Get("config");
    env.config.refused = config.IsNull() || !git_config_truth_(noSystem);
    if (!config.IsArray()) {
      return env;  // as nearly every environment
    }
    const auto list = config.As<Napi::Array>();
    for (uint32_t i = 1; i + 1 < list.Length(); i += 2) {
      env.config.take(str(list.Get(i)), str(list.Get(i + 1)));
    }
    env.config.takeParameters(str(list.Get(0U)));
    for (const auto & [key, text] : env.config.entries) {
      if (key == "core.bare") {
        const std::optional<bool> truth = git_config_truth_(text);
        env.config.bare = truth.value_or(false);
        env.config.bareRefused = env.config.bareRefused || !truth;
      }
    }
    return env;
  }

}  // namespace fast_fs_hash

#endif
