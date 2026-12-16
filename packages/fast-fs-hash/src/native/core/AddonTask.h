#ifndef _FAST_FS_HASH_ADDON_TASK_H
#define _FAST_FS_HASH_ADDON_TASK_H

#include "core/includes.h"

namespace fast_fs_hash {

  /** Base class for tasks queued on the ThreadPool.
   *  Provides an intrusive next_ pointer for the pool's spinlock-guarded FIFO lists
   *  and a virtual run() method called by the worker thread. */
  struct AddonTask {
    AddonTask * next_ = nullptr;
    uint64_t order_ = 0;  // the pool's, of arrival in its queue
    bool walk = false;  // set before it is queued: changes or walks folders, so the pool limits how many run at once

    /** Execute this task on a worker thread. Must not throw. */
    virtual void run() noexcept = 0;
    virtual ~AddonTask() = default;
  };

}  // namespace fast_fs_hash

#endif
