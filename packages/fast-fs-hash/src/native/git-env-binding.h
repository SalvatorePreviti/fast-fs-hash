/**
 * git-env-binding.h — the environment git finds its config by, read from the JS object Watcher.ts's gitEnv() makes.
 */

#ifndef _FAST_FS_HASH_GIT_ENV_BINDING_H
#define _FAST_FS_HASH_GIT_ENV_BINDING_H

#include <napi.h>
#include "watch/WatchGitIgnore.h"

namespace fast_fs_hash {

  /** `value`'s home, xdgConfigHome, configGlobal (absent: unset), configSystem and noSystem; anything but a string is
   *  unset, as the JS spells an unset variable "". */
  inline GitEnv git_env_from_js(const Napi::Object & value) {
    const auto str = [](const Napi::Value & item) {
      return item.IsString() ? item.As<Napi::String>().Utf8Value() : std::string();
    };
    const Napi::Value global = value.Get("configGlobal");
    return GitEnv{
      .home = str(value.Get("home")),
      .xdgConfigHome = str(value.Get("xdgConfigHome")),
      .configGlobal = str(global),
      .hasConfigGlobal = global.IsString(),
      .configSystem =
        git_config_bool_(str(value.Get("noSystem")), false) ? std::string() : str(value.Get("configSystem")),
    };
  }

}  // namespace fast_fs_hash

#endif
