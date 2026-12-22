/**
 * git-tracked-core.h — the files of a work tree's index, byte for byte as git ls-files -z (with `stage`, -s too) lists
 * them, without a git process: one pass over the index. No answer, never a guess, where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_TRACKED_CORE_H
#define _FAST_FS_HASH_GIT_TRACKED_CORE_H

#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-core.h"
#include "git/git-index-entries.h"
#include "git/git-pathspec-core.h"
#include "git/git-repository-core.h"
#include "git/git-untracked-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  struct GitTrackedOptions {
    std::string indexFile;  // empty: the work tree's own
    bool stage = false;
    bool unchecked = false;  // only those git status compares with nothing on disk
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top
    std::vector<std::string> pathspecs;  // in place of `folders`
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
    bool hold(std::string_view name, bool gitlink) {
      const size_t end = name.rfind('/') + 1;  // 0 at the top
      const std::string_view folder = name.substr(0, end);
      if (folder != this->folder_) {
        this->folder_ = folder;
        this->held_ = false;
        for (size_t at = folder.find('/'); !this->held_ && at != std::string_view::npos;
             at = folder.find('/', at + 1)) {
          this->held_ = this->names_.contains(folder.substr(0, at + 1));
        }
      }
      return this->held_ || this->names_.contains(name) || (gitlink && this->names_.contains(std::string(name) + '/'));
    }

    /** Whether an entry below `folder`, `/` at its end, may be one asked for. */
    bool reach(std::string_view folder) {
      return this->hold(folder, false) || std::ranges::any_of(this->names_, [folder](const std::string & name) {
               return name.starts_with(folder);
             });
    }

   private:
    GitNameSet names_{
      0, GitStatusNameHash{false}, GitStatusNameEqual{false}
    };  // each with its `/`, and without where a file may have it
    std::string folder_;  // the last entry's, its `/` kept
    bool held_ = false;
  };

  /** `entry`'s mode, object id and stage as git ls-files -s prints them before its name. */
  inline void git_stage_fields_(const GitIndexTable::Entry & entry, size_t oidSize, std::string & out) {
    constexpr std::string_view HEX = "0123456789abcdef";
    char text[6 + 1 + (2 * GIT_OID_MAX) + 3];
    char * to = text;
    const uint32_t mode = entry.mode;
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
  inline bool git_tracked_run(GitRepository & repository, const GitTrackedOptions & options, std::string & out) {
    const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL, GIT_DECIDES_FILES);
    GitTrackedFolders folders;
    GitPathspecs specs;
    const GitPathspecs * pathspecs = nullptr;
    if (
      settings == nullptr || (options.unchecked && !settings->seesTree()) ||
      !folders.read(options.folders, settings->config.precomposeUnicode) ||
      !git_pathspecs_(options.pathspecs, *settings, repository.env.pathspecs, specs, pathspecs, true) ||
      // A bare repository's attributes git reads from none of its folders; one apart from its work tree is not covered
      (!specs.attributes().empty() && !(settings->hasTree() || settings->bare()))
    ) {
      return false;
    }
    const std::string path = repository.indexFile(*settings, options.indexFile, false);
    const size_t oidSize = settings->oidSize();
    GitIndexTable index;
    if (path.empty() || !index.read(repository.index(*settings, path), settings->place->gitDir, oidSize)) {
      return false;
    }
    GitIndexObjects objects(repository, settings);
    if (!objects.expand(
          index,
          [&](std::string_view folder) {
            return pathspecs != nullptr ? pathspecs->below(std::string(folder)) != GitPathspecs::Share::NONE
                                        : options.everything || folders.reach(folder);
          },
          {},
          true
        )) {
      return false;
    }
    GitUncheckedEntries unchecked(settings->top, settings->config);
    const bool tree = settings->hasTree();
    const std::string top = tree ? settings->spelled : std::string();
    std::optional<GitAttributeValues> values;  // of the work tree, then the index, as git ls-files reads them
    if (!specs.attributes().empty()) {
      values.emplace(
        repository,
        *settings,
        top,
        [&](const std::string & file, std::string & text) {
          return tree ? objects.copy(index.copyOf(file), file, text) : GitIndexCopy::NONE;
        },
        std::vector<std::string_view>(specs.attributes().begin(), specs.attributes().end()),
        tree
      );
      specs.judge(*values, top);
    }
    std::optional<GitPathspecEntries> asked;
    if (pathspecs != nullptr) {
      asked.emplace(*pathspecs);
    }
    std::string file;
    out.reserve(index.bytes());  // more than is listed of the entries the index has itself: it never grows for them
    for (const GitIndexTable::Entry & entry : index.entries()) {
      const std::string_view name = entry.text();
      const uint32_t type = entry.mode >> 12;
      if (type == GIT_MODE_TYPE_FOLDER) [[unlikely]] {
        continue;  // nothing in it is asked for
      }
      if ((entry.extended & ~0x6000U) != 0) [[unlikely]] {
        return false;  // flags no git so far writes
      }
      const bool gitlink = type == GIT_MODE_TYPE_GITLINK;
      if (asked ? !asked->hold(name, gitlink) : !options.everything && !folders.hold(name, gitlink)) {
        continue;
      }
      if (options.unchecked && !unchecked.holds(file.assign(name), index.fields(entry))) {
        continue;
      }
      if (options.stage) {
        git_stage_fields_(entry, oidSize, out);
      }
      out.append(name).append(1, '\0');
    }
    return specs.told();
  }

}  // namespace fast_fs_hash

#endif
