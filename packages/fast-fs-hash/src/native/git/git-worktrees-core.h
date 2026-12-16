/**
 * git-worktrees-core.h — a repository's work trees as git worktree list tells them, read from the records below its
 * common directory's worktrees/.
 */

#ifndef _FAST_FS_HASH_GIT_WORKTREES_CORE_H
#define _FAST_FS_HASH_GIT_WORKTREES_CORE_H

#include "git/git-refs-core.h"

#include <algorithm>
#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  struct GitWorktree {
    std::string path;
    std::string head;  // empty: no commit
    std::string branch;  // empty: detached, bare or not readable
    std::optional<std::string> locked;  // the reason
    bool bare = false;
    bool detached = false;
    bool prunable = false;
  };

  /** `path` (absolute) with the links of what exists followed, the missing rest taken by its names. */
  inline std::string git_realpath_forgiving_(const std::string & path) {
    std::string real(path.starts_with("//") ? "/" : "");  // Windows: a share's
    for (size_t start = 0; start < path.size();) {
      const size_t end = std::min(path.find('/', start), path.size());
      const std::string_view part = std::string_view(path).substr(start, end - start);
      if (part == "..") {
        real.resize(std::min(real.rfind('/'), real.size()));
      } else if (!part.empty() && part != ".") {
#ifdef _WIN32
        if (start == 0) {  // the drive
          real = part;
          start = end + 1;
          continue;
        }
#endif
        real.append("/").append(part);
        const std::string followed = git_realpath_(real);
        real = followed.empty() ? real : followed;
      }
      start = end + 1;
    }
    return real;
  }

  inline int git_path_compare_(std::string_view a, std::string_view b, bool foldCase) noexcept {
    const auto lower = [foldCase](char byte) {
      return static_cast<unsigned char>(foldCase && byte >= 'A' && byte <= 'Z' ? byte + ('a' - 'A') : byte);
    };
    for (size_t i = 0; i < a.size() && i < b.size(); ++i) {
      if (lower(a[i]) != lower(b[i])) {
        return lower(a[i]) < lower(b[i]) ? -1 : 1;
      }
    }
    return a.size() == b.size() ? 0 : a.size() < b.size() ? -1 : 1;
  }

  /** Whether git takes the main work tree for bare, read from a linked one by what that one sees, then the main's own.
   */
  inline bool git_main_bare_(const GitRepository & repository) {
    const bool bare = repository.bare.value_or(repository.treeless);
    if (bare || !repository.linked()) {
      return bare;
    }
    const std::string noHome;
    GitStampedFiles files;
    GitConfig config;
    GitConfigEntries entries{.formatOnly = true};
    GitConfigScope scope{
      .home = noHome, .gitDir = repository.commonDir, .commonDir = repository.commonDir, .entries = &entries
    };
    git_config_read_(repository.commonDir + "/config.worktree", config, files, scope, GitConfigRole::WORKTREE);
    return entries.bare.value_or(false);
  }

  /** The HEAD of the work tree whose git directory is `gitDir`. */
  inline void git_worktree_head_(GitRefStore & store, const std::string & gitDir, GitWorktree & tree) {
    std::string before = store.enter(gitDir);
    GitResolvedRef head = store.resolve("HEAD");
    store.enter(std::move(before));
    if (head.kind == GitRefValue::Kind::BROKEN) {
      return;
    }
    tree.detached = head.target.empty();
    tree.branch = std::move(head.target);
    if (head.oid.find_first_not_of('0') != std::string::npos) {
      tree.head = std::move(head.oid);
    }
  }

  /** The linked work tree recorded in `record`; none where git leaves it out. */
  inline std::optional<GitWorktree> git_linked_worktree_(GitRefStore & store, const std::string & record) {
    std::string text;
    if (!git_read_file_(record + "/gitdir", text, false, nullptr) || text.empty()) {
      return std::nullopt;
    }
    GitWorktree tree;
    const auto leadsTo = [&](std::string_view trimmed) {
      const std::string path(text.substr(0, text.find_last_not_of(trimmed) + 1));
      return git_absolute_(path) ? path : git_realpath_forgiving_(record + "/" + path);
    };
    std::string dotGit = leadsTo(GIT_SPACE);
    // To prune, git drops line ends alone.
    tree.prunable = text.find_first_not_of("\r\n") == std::string::npos || !git_exists_(leadsTo("\r\n"));
    if (git_read_file_(record + "/locked", text, false, nullptr)) {
      const size_t start = std::min(text.find_first_not_of(GIT_SPACE), text.size());
      tree.locked = text.substr(start, text.find_last_not_of(GIT_SPACE) + 1 - start);
    }
    tree.prunable = tree.prunable && !tree.locked;
    constexpr std::string_view suffix = "/.git";
    if (dotGit.ends_with(suffix)) {
      dotGit.resize(dotGit.size() - suffix.size());
    }
    tree.path = std::move(dotGit);
    git_worktree_head_(store, record, tree);
    return tree;
  }

  /** The work trees of `repository`, whose refs `store` reads, the main one first, each as its path, head, branch,
   * marks (b: bare, d: detached, p: prunable, l: locked) and lock reason, all ended by NUL; none where only git can
   * tell. `envDecides`: the environment itself sets config, which is not read. */
  inline std::optional<std::string> git_worktrees_of_(
    const GitRepository & repository, GitRefStore & store, const GitEnv & gitEnv, bool envDecides
  ) {
    std::vector<GitWorktree> trees(1);
    GitWorktree & main = trees.front();
    main.path = git_realpath_(repository.commonDir);
    if (main.path.ends_with("/.git")) {
      main.path.resize(main.path.size() - 5);
    }
    main.bare = git_main_bare_(repository);
    if (!main.bare) {
      git_worktree_head_(store, repository.commonDir, main);
    }
    const std::string records = repository.commonDir + "/worktrees";
    std::vector<std::string> names;
    if (!git_each_entry_(records, [&](std::string name, bool isFolder) {
          if (isFolder) {
            names.push_back(std::move(name));
          }
        })) {
      return std::nullopt;
    }
    for (const std::string & name : names) {
      if (std::optional<GitWorktree> tree = git_linked_worktree_(store, records + "/" + name)) {
        trees.push_back(std::move(*tree));
      }
    }
    const auto sort = [&trees](bool foldCase) {
      std::sort(trees.begin() + 1, trees.end(), [foldCase](const GitWorktree & a, const GitWorktree & b) {
        return git_path_compare_(a.path, b.path, foldCase) < 0;
      });
    };
    sort(true);
    const auto byBytes = [](const GitWorktree & a, const GitWorktree & b) {
      return a.path < b.path;
    };
    if (!std::is_sorted(trees.begin() + 1, trees.end(), byBytes)) {  // the two orders differ: core.ignoreCase decides
      if (envDecides) {
        return std::nullopt;
      }
      GitConfig config;
      GitStampedFiles files;
      git_read_configs_(
        gitEnv, git_system_files_(gitEnv), git_xdg_dir_(gitEnv), config, files, repository.gitDir, repository.commonDir
      );
      if (config.ignoreCase != 1) {
        sort(false);
      }
    }
    std::string out;
    const auto field = [&out](std::string_view text) {
      out.append(text.substr(0, text.find('\0'))).push_back('\0');
    };
    for (const GitWorktree & tree : trees) {
      field(tree.path);
      field(tree.head);
      field(tree.branch);
      std::string marks;
      marks.append(tree.bare ? "b" : "").append(tree.detached ? "d" : "");
      marks.append(tree.prunable ? "p" : "").append(tree.locked ? "l" : "");
      field(marks);
      field(tree.locked.value_or(std::string()));
    }
    return store.failed() || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

  /** git_worktrees_of_ the repository `root` (absolute, `/`-separated) is in. */
  inline std::optional<std::string> git_worktrees_run(
    const std::string & root, const GitRepositoryEnv & env, const GitEnv & gitEnv, bool envDecides
  ) {
    GitRepository repository;
    if (!repository.open(root, env)) {
      return std::nullopt;
    }
    GitRefStore store(repository);
    return git_worktrees_of_(repository, store, gitEnv, envDecides);
  }

}  // namespace fast_fs_hash

#endif
