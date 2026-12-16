/**
 * FindNearestFileWorker: async worker that runs walkNearestFile() on the compute
 * pool. Stat-bound like its project-files sibling, but it may also read the
 * matched file — which is the reason to prefer the async variant on a cold or
 * network filesystem.
 */

#ifndef _FAST_FS_HASH_FIND_NEAREST_FILE_WORKER_H
#define _FAST_FS_HASH_FIND_NEAREST_FILE_WORKER_H

#include "project/find-nearest-file-core.h"
#include "core/AddonWorker.h"

namespace fast_fs_hash {

  /** Build `{ path, content }` from a NearestFileResult. `path` is null when
   *  nothing matched; `content` is null unless a read was asked for AND succeeded,
   *  so a found-but-unreadable file is distinguishable from a miss. */
  inline napi_value buildNearestFileObject(napi_env env, const NearestFileResult & result, bool wantRead) noexcept {
    napi_value obj;
    if (napi_create_object(env, &obj) != napi_ok) {
      return nullptr;
    }

    napi_value pathValue;
    if (!result.found || napi_create_string_utf8(env, result.path.data(), result.path.size(), &pathValue) != napi_ok) {
      napi_get_null(env, &pathValue);
    }
    napi_set_named_property(env, obj, "path", pathValue);

    napi_value contentValue;
    if (!wantRead || !result.found || result.readFailed) {
      napi_get_null(env, &contentValue);
    } else {
      void * data = nullptr;
      if (napi_create_buffer_copy(env, result.content.size(), result.content.data(), &data, &contentValue) != napi_ok) {
        napi_get_null(env, &contentValue);
      }
    }
    napi_set_named_property(env, obj, "content", contentValue);

    return obj;
  }

  class FindNearestFileWorker final : public AddonWorker {
   public:
    FindNearestFileWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::string startPath,
      std::vector<std::string> names,
      std::string homePath,
      std::string stopPath,
      bool wantRead
    ) :
      AddonWorker(env, deferred),
      startPath_(std::move(startPath)),
      names_(std::move(names)),
      homePath_(std::move(homePath)),
      stopPath_(std::move(stopPath)),
      wantRead_(wantRead) {}

   protected:
    void Execute() override {
      walkNearestFile(
        this->startPath_.c_str(),
        this->names_,
        this->homePath_.c_str(),
        this->stopPath_.c_str(),
        this->wantRead_,
        this->result_
      );
      if (this->result_.error != nullptr) {
        this->signal(this->result_.error);
        return;
      }
      this->signal();
    }

    void OnOK() override {
      napi_value obj = buildNearestFileObject(this->env, this->result_, this->wantRead_);
      if (obj == nullptr) {
        this->deferred.Reject(
          Napi::Error::New(Napi::Env(this->env), "findNearestFile: failed to build result object").Value()
        );
        return;
      }
      this->deferred.Resolve(Napi::Value(this->env, obj));
    }

   private:
    std::string startPath_;
    std::vector<std::string> names_;
    std::string homePath_;
    std::string stopPath_;
    bool wantRead_;
    NearestFileResult result_;
  };

}  // namespace fast_fs_hash

#endif
