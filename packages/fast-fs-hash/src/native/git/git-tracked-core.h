/**
 * git-tracked-core.h — the files of a work tree's index, byte for byte as git ls-files -z (with `stage`, -s too) lists
 * them, without a git process: one pass over the index. No answer, never a guess, where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_TRACKED_CORE_H
#define _FAST_FS_HASH_GIT_TRACKED_CORE_H

#include "git/git-config-core.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "git/git-untracked-core.h"

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  struct GitTrackedOptions {
    std::string root;
    GitEnv env;
    std::string indexFile;  // empty: the work tree's own
    bool stage = false;
    bool unchecked = false;  // only those git status compares with nothing on disk
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
  };

  /** The folders asked for, as git's literal pathspecs match index entries. */
  class GitTrackedFolders : NonCopyable {
   public:
    /** False when one is no name from the top. */
    bool read(const std::vector<std::string> & folders, bool precompose) {
      GitNameComposer composer(precompose);
      for (std::string folder : folders) {
        const bool slashed = folder.ends_with('/');
        if (!git_folder_name_(folder, composer)) {
          return false;
        }
        if (!slashed) {
          this->names_.insert(folder);
        }
        this->names_.insert(folder += '/');
      }
      return true;
    }

    /** Whether an entry is one asked for, or lies below one; a submodule's is a folder's too. */
    bool hold(const std::string & name, bool gitlink) {
      const size_t end = name.rfind('/') + 1;  // 0 at the top
      const std::string_view folder = std::string_view(name).substr(0, end);
      if (folder != this->folder_) {
        this->folder_ = folder;
        this->held_ = false;
        for (size_t at = folder.find('/'); !this->held_ && at != std::string_view::npos;
             at = folder.find('/', at + 1)) {
          this->held_ = this->names_.contains(std::string(folder.substr(0, at + 1)));
        }
      }
      return this->held_ || this->names_.contains(name) || (gitlink && this->names_.contains(name + '/'));
    }

   private:
    std::unordered_set<std::string> names_;  // each with its `/`, and without where a file may have it
    std::string folder_;  // the last entry's, its `/` kept
    bool held_ = false;
  };

  /** `entry`'s mode, object id and stage as git ls-files -s prints them before its name. */
  inline void git_stage_fields_(const GitIndexEntry & entry, size_t oidSize, std::string & out) {
    constexpr std::string_view HEX = "0123456789abcdef";
    char text[6 + 1 + (2 * sizeof(entry.oid)) + 3];
    char * to = text;
    const uint32_t mode = entry.mode();
    for (int shift = 15; shift >= 0; shift -= 3) {
      *to++ = static_cast<char>('0' + ((mode >> shift) & 7U));
    }
    *to++ = ' ';
    for (size_t i = 0; i < oidSize; ++i) {
      *to++ = HEX[entry.oid[i] >> 4U];
      *to++ = HEX[entry.oid[i] & 15U];
    }
    *to++ = ' ';
    *to++ = static_cast<char>('0' + entry.stage);
    *to++ = '\t';
    out.append(text, static_cast<size_t>(to - text));
  }

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_list_run(const GitTrackedOptions & options, ThreadPool * /*pool*/, std::string & out) {
    GitQueryTree tree;
    GitConfigEntries config;
    GitTrackedFolders folders;
    if (
      !git_open_tree_(options.root, options.env, tree, config) ||
      !git_is_work_tree_(tree.top, tree.gitDir, tree.commonDir, tree.config) ||
      !git_takes_rules_config_(config.list, options.env.home) ||
      !folders.read(options.folders, tree.config.precomposeUnicode)
    ) {
      return false;
    }
    const std::string index = options.indexFile.empty() ? tree.gitDir + "/index" : options.indexFile;
    if (!git_stamp_(index, false).present) {
      return git_entry_kind_(index) == GitEntryKind::GONE;  // holds nothing, as git reads it
    }
    const size_t oidSize = tree.oidSize();
    GitIndexEntries entries(index, oidSize);
    GitUncheckedEntries unchecked(tree.top, tree.config);
    if (entries.valid()) {
      out.reserve(static_cast<size_t>(entries.reader().size()));  // more than versions 2 and 3 list
    }
    while (entries.next()) {
      const std::string & name = entries.name();
      const GitIndexEntry & entry = entries.entry();
      const uint32_t type = entry.mode() >> 12;
      // A split index's, a sparse one's folder, or flags no git so far writes
      if (name.empty() || type == GIT_MODE_TYPE_FOLDER || (entry.extended & ~0x6000U) != 0) {
        return false;
      }
      if (!options.everything && !folders.hold(name, type == GIT_MODE_TYPE_GITLINK)) {
        continue;
      }
      if (options.unchecked && !unchecked.holds(name, entry)) {
        continue;
      }
      if (options.stage) {
        git_stage_fields_(entry, oidSize, out);
      }
      out.append(name.c_str(), name.size() + 1);  // its NUL too
    }
    GitIndexLink link;
    return entries.valid() && git_index_link_(entries, oidSize, link) && link.shared.empty();
  }

}  // namespace fast_fs_hash

#endif
