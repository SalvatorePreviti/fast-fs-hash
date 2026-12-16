/**
 * git-repository-core.h — the repository a folder is in and its objects, as git run there opens them.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_CORE_H
#define _FAST_FS_HASH_GIT_REPOSITORY_CORE_H

#include "core/NonCopyable.h"
#include "git-config-core.h"
#include "git-index-core.h"
#include "git-objects-core.h"
#include "io/FileMap.h"
#include "watch/WatchGitIgnore.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  /** Whether refs/replace holds a ref, loose or packed: git then reads other objects than the ids name. */
  inline bool git_has_replaced_(const std::string & commonDir, GitStampedFiles & files) {
    static constexpr std::string_view PREFIX = "refs/replace/";
    bool held = false;
    const bool listed = git_list_names_(commonDir + "/refs/replace", [&](std::string_view name) {
      held = held || (name != "." && name != "..");
    });
    if (held || !listed) {
      return true;
    }
    const std::string packed = commonDir + "/packed-refs";
    files.emplace_back(packed, git_stamp_(packed, false));
    const FileMap map(packed);
    const std::string_view text(reinterpret_cast<const char *>(map.data()), map.size());
    const auto past = [text](size_t start) noexcept {
      const size_t end = text.find('\n', start);
      return end == std::string_view::npos ? text.size() : end + 1;
    };
    size_t low = past(0);
    if (!text.starts_with('#') || text.substr(0, low).find(" sorted") == std::string_view::npos) {
      return text.find(" refs/replace/") != std::string_view::npos;
    }
    const auto lineOf = [&](size_t at) noexcept {
      const size_t before = at == low ? std::string_view::npos : text.rfind('\n', at - 1);
      return before == std::string_view::npos ? low : std::max(low, before + 1);
    };
    for (size_t high = text.size(); low < high;) {
      size_t start = lineOf(low + ((high - low) / 2));
      while (start != low && text[start] == '^') {  // a peeled id: the line above names its ref
        start = lineOf(start - 1);
      }
      const std::string_view line = text.substr(start, past(start) - start);
      const size_t space = line.find(' ');
      if (space == std::string_view::npos || line.substr(space + 1) < PREFIX) {
        low = start + line.size();
      } else {
        high = start;
      }
    }
    return text.substr(low, past(low) - low).find(" refs/replace/") != std::string_view::npos;
  }

  /** Where a repository and its objects are looked for. */
  struct GitRepositoryOptions {
    std::string root;  // absolute
    GitEnv env;
    std::string objects;  // GIT_OBJECT_DIRECTORY
    std::string alternates;  // GIT_ALTERNATE_OBJECT_DIRECTORIES
    bool replaced = true;  // git reads refs/replace
  };

  /** A repository as git opens it, with what was read of it: to ask more than once, keep one. */
  class GitRepository : NonCopyable {
   public:
    std::string top;  // the work tree's; empty when git was asked in a git directory
    std::string gitDir;
    std::string commonDir;
    size_t oidSize = 20;
    bool bare = false;
    GitConfigEntries config;  // its own files'
    std::unique_ptr<GitObjectStore> objects;  // packs are named by what they hold, and listed again at a miss
    GitIndexTable index;  // empty until readIndex
    GitStampedFiles files;  // each file behind the fields above, but packs, as it was read

    /** Opens the one holding options' root; false where git finds none, where only git can read it, or where it reads
     *  other objects than the ids name. */
    bool open(const GitRepositoryOptions & options) {
      const GitEnv & env = options.env;
      const std::string root = git_real_folder_(options.root);
      if (root.empty() || (!options.objects.empty() && !git_absolute_(options.objects))) {
        return false;
      }
      const std::vector<std::string> tops = git_work_tree_tops({root});
      if (!tops.empty() && git_climbs_to_(root, tops.front(), env.acrossFilesystem)) {
        this->top = tops.front();
        git_top_dirs_(this->top, this->files, this->gitDir, this->commonDir);
      } else {
        this->gitDir = root;
        while (!git_is_directory_(this->gitDir, this->gitDir)) {
          const size_t slash = this->gitDir.rfind('/');
          if (slash == std::string::npos || slash == 0 || (!tops.empty() && slash <= tops.front().size())) {
            return false;
          }
          this->gitDir.resize(slash);
        }
        if (!git_climbs_to_(root, this->gitDir, env.acrossFilesystem)) {
          return false;
        }
        this->commonDir = this->gitDir;
      }
      if (
        !git_is_directory_(this->gitDir, this->commonDir) || !this->readFormat_(options.root, root, env) ||
        (options.replaced && (this->reftable_ || git_has_replaced_(this->commonDir, this->files)))
      ) {
        return false;
      }
      this->objects = std::make_unique<GitObjectStore>(
        options.objects.empty() ? this->commonDir + "/objects" : options.objects,
        options.alternates,
        this->oidSize,
        this->files
      );
      return true;
    }

    /** Reads the index, `named` by the environment or its own; false when it has none or it cannot be read whole. */
    bool readIndex(const std::string & named) {
      return !this->top.empty() && !this->bare && (named.empty() || git_absolute_(named)) &&
        this->index.read(named.empty() ? this->gitDir + "/index" : named, this->gitDir, this->oidSize, this->files);
    }

    /** The id `name` gives. A full one alone: where a ref's name is to be resolved. */
    bool id(const std::string & name, uint8_t * oid) const noexcept { return git_parse_oid_(name, this->oidSize, oid); }

   private:
    bool readFormat_(const std::string & asked, const std::string & root, const GitEnv & env) {
      GitConfig format;
      GitConfigEntries & entries = this->config;
      entries = GitConfigEntries{.asked = asked, .root = root, .local = true};
      git_read_configs_(
        env, GitSystemFiles(), std::string(), format, this->files, this->gitDir, this->commonDir, &entries
      );
      if (entries.failed || (format.versioned && entries.needsVersion1 && !entries.version1)) {
        return false;
      }
      this->oidSize = format.sha256 ? 32 : 20;
      this->bare = format.bare && this->gitDir == this->commonDir;
      if (!format.versioned) {
        return true;
      }
      for (const auto & [key, value] : entries.list) {
        // Those that change nothing read here: any other may change how objects or the index are stored.
        static constexpr std::array<std::string_view, 7> KNOWN = {
          "objectformat", "refstorage", "worktreeconfig", "relativeworktrees", "preciousobjects", "partialclone", "noop"
        };
        static constexpr std::string_view SECTION = "extensions.";
        if (
          key.starts_with(SECTION) &&
          std::ranges::find(KNOWN, std::string_view(key).substr(SECTION.size())) == KNOWN.end()
        ) {
          return false;
        }
        if (key == "extensions.refstorage") {
          this->reftable_ = value != "files";
        }
      }
      return true;
    }

    bool reftable_ = false;
  };

}  // namespace fast_fs_hash

#endif
