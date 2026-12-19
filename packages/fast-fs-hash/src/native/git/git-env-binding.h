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

#include "git/git-config-files.h"

namespace fast_fs_hash {

  /** What GitProgramEnv::give takes: `value` is true, this process's own environment, or the `NAME=value` of each
   *  variable. */
  inline std::string git_programs_from_js([[maybe_unused]] const Napi::Value & value) {
    std::string all;
#ifndef _WIN32
    if (value.IsArray()) {
      const auto list = value.As<Napi::Array>();
      for (uint32_t i = 0; i < list.Length(); ++i) {
        const std::string each = list.Get(i).ToString().Utf8Value();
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

  /** `value`'s home, xdgConfigHome, configGlobal and configSystem (absent: unset), noSystem, attrNoSystem, path,
   *  developerDir and ceilings; anything but a string is unset, as the JS spells an unset variable "", but for the
   *  places of the repository, where git fails on "". The system files are git's (git_system_files_ finds them).
   *  config: GIT_CONFIG_PARAMETERS, then the keys and values GIT_CONFIG_COUNT counts; null where git fails on these. */
  inline GitEnv git_env_from_js(const Napi::Object & value) {
    const auto place = [&value](const char * name) -> std::optional<std::string> {
      const Napi::Value item = value.Get(name);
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
    GitPathspecEnv pathspecs;
    if (const Napi::Value set = value.Get("pathspecs"); set.IsArray()) {
      const auto list = set.As<Napi::Array>();
      bool * const flags[]{&pathspecs.literal, &pathspecs.glob, &pathspecs.noglob, &pathspecs.icase};
      for (uint32_t i = 0; i < std::size(flags); ++i) {
        const std::optional<bool> truth = git_config_truth_(str(list.Get(i)));
        *flags[i] = truth.value_or(false);
        pathspecs.refused = pathspecs.refused || !truth;
      }
      pathspecs.refused = pathspecs.refused || (pathspecs.glob && pathspecs.noglob) ||
        (pathspecs.literal && (pathspecs.glob || pathspecs.icase));
    }
    GitEnv env{
      .home = str(value.Get("home")),
      .xdgConfigHome = str(value.Get("xdgConfigHome")),
      .configGlobal = str(global),
      .hasConfigGlobal = global.IsString(),
      .path = str(value.Get("path")),
      .developerDir = str(value.Get("developerDir")),
      .ceilings = place("ceilings").value_or(std::string()),
      .gitDir = place("gitDir"),
      .commonDir = place("commonDir"),
      .workTree = place("workTree"),
      .indexFile = place("indexFile"),
      .objects = place("objects"),
      .alternates = str(value.Get("alternates")),
      .graftFile = place("graftFile"),
      .shallowFile = place("shallowFile"),
      .configSystemFile = str(system),
      .hasConfigSystemFile = system.IsString(),
      .noSystem = git_config_truth_(noSystem).value_or(false),
      .attrNoSystem = git_config_truth_(str(value.Get("attrNoSystem"))),
      .pathspecs = pathspecs,
      .acrossFilesystem = git_config_truth_(str(value.Get("acrossFilesystem"))),
      .otherOwner = str(value.Get("otherOwner")),
      .sudoUser = str(value.Get("sudoUser")),
      .timeZone = given(value.Get("timeZone")),
      .dateNow = given(value.Get("dateNow")),
    };
    if (const Napi::Value base = value.Get("replaceBase"); base.IsNull()) {  // absent: git's own
      env.replaceBase.reset();
    } else if (base.IsString()) {
      env.replaceBase = str(base);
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
