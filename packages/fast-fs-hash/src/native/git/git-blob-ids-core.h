/**
 * git-blob-ids-core.h — the blob id of each file asked, as git hash-object gives it, without a git process. Reads git's
 * config and the attributes files, never the index: git hash-object asks it neither for a .gitattributes gone from disk
 * nor for the line ends it holds, by which git add may keep a CRLF this converts.
 */

#ifndef _FAST_FS_HASH_GIT_BLOB_IDS_CORE_H
#define _FAST_FS_HASH_GIT_BLOB_IDS_CORE_H

#include "git/GitRepository.h"
#include "git/git-attribute-core.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-filter-core.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-status-core.h"

#include <cstddef>
#include <memory>
#include <string>
#include <vector>

namespace fast_fs_hash {

  /** A line for each of `paths` (absolute, `/`-separated; one ending in `/` is a folder) into `out`, in order: the id
   *  of the blob git makes of the file there, or nothing where git fails, it is out of the work tree or only git can
   *  tell. */
  inline void git_blob_ids_run(GitRepository & repository, std::vector<std::string> paths, std::string & out) {
    const std::shared_ptr<const GitSettings> settings =
      paths.empty() ? nullptr : repository.openTree(GitConfigFiles::ALL, GIT_DECIDES_ATTRIBUTE | GitDecides::LINES);
    if (settings == nullptr || !settings->hasTree() || settings->refsFolder().empty()) {
      out.assign(paths.size(), '\n');
      return;
    }
    if (
      const auto & programs = repository.programs;
      programs != nullptr && programs->lacked() && git_names_program_(settings->entries)
    ) {
      git_lacked_program_env_();  // before a file is read: the call is asked again whole, and each would be read twice
      return;
    }
    const std::string & top = settings->spelled;
    const size_t oidSize = settings->oidSize();
    GitAskedPaths asked = settings->askedPaths();
    GitIndexObjects objects(repository, settings);
    GitFilterPrograms programs(repository, *settings, true);
    const auto inIndex = [](const std::string & /*name*/, std::string & /*text*/) {
      return GitIndexCopy::NONE;
    };
    GitEntryJudge judge(repository, *settings, top, {}, inIndex, programs, objects, GitEntryJudge::As::HASHED);
    judge.asks = true;
    out.reserve(paths.size() * ((oidSize * 2) + 1));
    for (std::string & path : paths) {
      GitEntryJudge::Blob blob;
      if (!git_cut_slash_(path) && asked.take(path) && path.size() != top.size() && judge.hashed(path, blob)) {
        git_append_hex_(out, blob.oid, oidSize);
      }
      out += '\n';
    }
  }

}  // namespace fast_fs_hash

#endif
