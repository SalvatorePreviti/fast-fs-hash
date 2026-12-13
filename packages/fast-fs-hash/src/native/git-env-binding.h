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
    return GitEnv{
      .home = str(value.Get("home")),
      .xdgConfigHome = str(value.Get("xdgConfigHome")),
      .configGlobal = str(global),
      .hasConfigGlobal = global.IsString(),
      .path = str(value.Get("path")),
      .developerDir = str(value.Get("developerDir")),
      .configSystemFile = str(system),
      .hasConfigSystemFile = system.IsString(),
      .noSystem = git_config_bool_(str(value.Get("noSystem")), false),
      .attrNoSystem = git_config_bool_(str(value.Get("attrNoSystem")), false),
    };
  }

}  // namespace fast_fs_hash

#endif
