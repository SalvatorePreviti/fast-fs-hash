/**
 * git-worktrees-core.h — a repository's work trees as git worktree list tells them, read from the records below its
 * common directory's worktrees/.
 */

#ifndef _FAST_FS_HASH_GIT_WORKTREES_CORE_H
#define _FAST_FS_HASH_GIT_WORKTREES_CORE_H

#include "git/git-config-core.h"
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

  /** `path` (absolute) with the links of what exists followed, the missing rest taken by its names (abspath.c
   *  strbuf_realpath_forgiving); empty where git's fails. */
  inline std::string git_realpath_forgiving_(const std::string & path) {
#ifndef _WIN32
    return git_follow_links_(path, GitMissing::ANY);
#else
    std::string real(path.starts_with("//") ? "/" : "");  // a share's
    for (size_t start = 0; start < path.size();) {
      const size_t end = std::min(path.find('/', start), path.size());
      const std::string_view part = std::string_view(path).substr(start, end - start);
      if (part == "..") {
        real.resize(std::min(real.rfind('/'), real.size()));
      } else if (!part.empty() && part != ".") {
        if (start == 0) {  // the drive
          real = part;
          start = end + 1;
          continue;
        }
        real.append("/").append(part);
        const std::string followed = git_realpath_(real);
        real = followed.empty() ? real : followed;
      }
      start = end + 1;
    }
    return real;
#endif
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

  /** Whether git takes the main work tree for bare, read from a linked one by what that one sees, then the main's own
   *  config.worktree, as no more than a list of entries; none where git fails on that. */
  inline std::optional<bool> git_main_bare_(const GitSettings & settings) {
    const GitPlace & place = *settings.place;
    const bool bare = settings.entries.bare.value_or(place.treeless);
    if (bare || !place.linked) {
      return bare;
    }
    std::string text;
    const GitFileRead got = git_read_(place.commonDir + "/config.worktree", text);
    if (got == GitFileRead::LARGE) [[unlikely]] {
      return std::nullopt;
    }
    if (got != GitFileRead::READ) {
      return false;
    }
    const GitConfigList entries = git_config_list_(text);
    if (entries == nullptr) {
      return std::nullopt;
    }
    const auto last = std::ranges::find(entries->rbegin(), entries->rend(), "core.bare", &GitConfigEntry::first);
    return last == entries->rend() ? false : git_config_truth_(last->second);
  }

  /** The HEAD of `tree`, its refs in GitRefHomes `homes`. */
  inline void git_worktree_head_(GitRefStore & store, GitRefHomes homes, GitWorktree & tree) {
    store.enter(std::move(homes.own));
    GitResolvedRef head = store.resolve("HEAD");
    if (head.oid.find_first_not_of('0') != std::string::npos) {
      tree.head = std::move(head.oid);
    }
    if (head.kind == GitRefValue::Kind::BROKEN) {
      return;
    }
    tree.detached = head.target.empty();
    tree.branch = std::move(head.target);
  }

  /** The linked work tree recorded at `record` below the real `commonDir` (`plain`, `readCommonDir`: listedHomes'),
   *  `store` holding the refs of `shared`; none where git leaves it out, `told` false where only git can tell. */
  template <typename Read>
  inline std::optional<GitWorktree> git_linked_worktree_(
    const GitSettings & settings,
    GitRefStore & store,
    const std::string & shared,
    const std::string & commonDir,
    const std::string & record,
    bool plain,
    const Read & readCommonDir,
    bool & told
  ) {
    std::string text;
    const std::string folder = commonDir + record;
    const auto read = [&](const char * name) {
      const GitFileRead got = git_read_(folder + name, text);
      told = told && got != GitFileRead::LARGE;
      return got == GitFileRead::READ;
    };
    if (!read("/gitdir") || text.empty()) {
      return std::nullopt;
    }
    GitWorktree tree;
    const auto leadsTo = [&](std::string_view trimmed) {
      const std::string path(text.substr(0, text.find_last_not_of(trimmed) + 1));
      return git_absolute_(path) ? path : git_realpath_forgiving_(folder + "/" + path);
    };
    std::string dotGit = leadsTo(GIT_SPACE);
    // To prune, git drops line ends alone.
    tree.prunable = text.find_first_not_of("\r\n") == std::string::npos || !git_exists_(leadsTo("\r\n"));
    if (read("/locked")) {
      const size_t start = std::min(text.find_first_not_of(GIT_SPACE), text.size());
      tree.locked = text.substr(start, text.find_last_not_of(GIT_SPACE) + 1 - start);
    }
    tree.prunable = tree.prunable && !tree.locked;
    constexpr std::string_view suffix = "/.git";
    if (dotGit.ends_with(suffix)) {
      dotGit.resize(dotGit.size() - suffix.size());
    }
    tree.path = std::move(dotGit);
    std::optional<GitRefHomes> homes = settings.listedHomes(commonDir, record, plain, readCommonDir);
    if (!homes) {
      told = false;  // git dies on it
      return std::nullopt;
    }
    if (homes->shared != shared && homes->shared != commonDir) [[unlikely]] {  // its commondir leads elsewhere
      GitRefStore own(settings, *homes, store.headKept());
      git_worktree_head_(own, std::move(*homes), tree);
      told = told && !own.failed();
      return tree;
    }
    git_worktree_head_(store, std::move(*homes), tree);
    return tree;
  }

  /** The work trees of `repository`, the main one first, each as its path, head, branch,
   * marks (b: bare, d: detached, p: prunable, l: locked) and lock reason, all ended by NUL; none where only git can
   * tell. */
  inline std::optional<std::string> git_worktrees_run(GitRepository & repository) {
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    if (settings == nullptr || !repository.takes(*settings, GIT_WORKTREE_LIST)) {
      return std::nullopt;
    }
    const std::string commonDir = git_realpath_(settings->place->commonDir);
    const GitKeptTextsLook kept = repository.recordCommonDirs();
    auto keep = std::make_shared<GitKeptTexts>();
    const auto read = [&](const std::string & path, std::string & text) {
      return git_read_kept_(path, text, *kept.texts, *keep, repository.revalidate);
    };
    std::optional<GitRefHomes> listedMain = settings->listedHomes(commonDir, std::string(), true, read);
    if (!listedMain) {
      return std::nullopt;  // git dies on its commondir
    }
    GitRefHomes homes = std::move(*listedMain);
    const std::string shared = homes.shared;
    GitRefStore store(*settings, homes, repository.revalidate);
    std::vector<GitWorktree> trees(1);
    GitWorktree & main = trees.front();
    main.path = commonDir;
    if (main.path.ends_with("/.git")) {
      main.path.resize(main.path.size() - 5);
    }
    const std::optional<bool> bare = git_main_bare_(*settings);
    if (!bare) {
      return std::nullopt;
    }
    main.bare = *bare;
    if (!main.bare) {
      git_worktree_head_(store, std::move(homes), main);
    }
    const std::string records = "/worktrees";
    std::vector<std::pair<std::string, bool>> names;  // each with whether no link leads to its folder
    const bool linked = git_entry_kind_(commonDir + records) != GitEntryKind::FOLDER;
    if (!git_each_entry_(commonDir + records, [&](std::string name, bool isFolder, bool link) {
          if (isFolder) {
            names.emplace_back(std::move(name), !linked && !link);
          }
        })) {
      return std::nullopt;
    }
    bool told = true;
    for (const auto & [name, plain] : names) {
      if (
        std::optional<GitWorktree> tree =
          git_linked_worktree_(*settings, store, shared, commonDir, records + "/" + name, plain, read, told)
      ) {
        trees.push_back(std::move(*tree));
      }
    }
    repository.recordCommonDirs(std::move(keep), kept.look);
    if (!told) [[unlikely]] {
      return std::nullopt;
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
      const std::shared_ptr<const GitSettings> whole = repository.openWhole(GitConfigFiles::ALL, GIT_WORKTREE_LIST);
      if (whole == nullptr) {
        return std::nullopt;  // git fails on the config, or only git can tell
      }
      if (whole->config.ignoreCase != 1) {
        sort(false);
      }
    }
    std::string out;
    bool fits = true;  // each field a string: a longer path or lock reason is a null of ours
    const auto field = [&out, &fits](std::string_view text) {
      text = text.substr(0, text.find('\0'));
      fits = fits && text.size() <= git_size_limit_(GIT_LIMIT_TEXT_STRING);
      out.append(text).push_back('\0');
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
    return store.failed() || !fits || !git_is_utf8_(out) ? std::nullopt : std::optional(std::move(out));
  }

}  // namespace fast_fs_hash

#endif
