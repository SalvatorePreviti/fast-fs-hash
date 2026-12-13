/**
 * git-env-binding.h — the environment git finds its config by, read from the JS object Watcher.ts's gitEnv() makes.
 */

#ifndef _FAST_FS_HASH_GIT_ENV_BINDING_H
#define _FAST_FS_HASH_GIT_ENV_BINDING_H

#include <napi.h>
#include "watch/WatchGitIgnore.h"

namespace fast_fs_hash {

  /** `value`'s home, xdgConfigHome, configGlobal and configSystem (absent: unset), noSystem, attrNoSystem, path and
   *  developerDir; anything but a string is unset, as the JS spells an unset variable "". The system files are git's
   *  (git_system_dirs_): GIT_CONFIG_SYSTEM replaces the sysconfdir's config, Apple's developer folder's still read. */
  inline GitEnv git_env_from_js(const Napi::Object & value) {
    const auto str = [](const Napi::Value & item) {
      return item.IsString() ? item.As<Napi::String>().Utf8Value() : std::string();
    };
    const Napi::Value global = value.Get("configGlobal");
    const Napi::Value system = value.Get("configSystem");
    GitEnv env{
      .home = str(value.Get("home")),
      .xdgConfigHome = str(value.Get("xdgConfigHome")),
      .configGlobal = str(global),
      .hasConfigGlobal = global.IsString(),
    };
    const bool noSystem = git_config_bool_(str(value.Get("noSystem")), false);
    const bool attrNoSystem = git_config_bool_(str(value.Get("attrNoSystem")), false);
    const GitSystemDirs dirs = noSystem && attrNoSystem
      ? GitSystemDirs()
      : git_system_dirs_(str(value.Get("path")), str(value.Get("developerDir")));
    if (!noSystem) {
      if (!dirs.share.empty()) {
        env.configSystem.push_back(dirs.share + "/gitconfig");
      }
      if (system.IsString()) {
        if (!str(system).empty()) {
          env.configSystem.push_back(str(system));
        }
      } else if (!dirs.etc.empty()) {
        env.configSystem.push_back(dirs.etc + "/gitconfig");
      }
    }
    if (!attrNoSystem) {
      for (const std::string * dir : {&dirs.share, &dirs.etc}) {
        if (!dir->empty()) {
          env.attributesSystem.push_back(*dir + "/gitattributes");
        }
      }
    }
    return env;
  }

}  // namespace fast_fs_hash

#endif
