/**
 * git-config-files.h — git's config as git reads it: the files in its order, includes and conditions, the work tree's
 * git directories.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_FILES_H
#define _FAST_FS_HASH_GIT_CONFIG_FILES_H

#include "core/glob.h"
#include "core/includes.h"
#include "git/git-files.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#ifdef _WIN32
#  include <windows.h>
#else
#  include <cerrno>
#  include <climits>
#  include <fcntl.h>
#  include <sys/param.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/attr.h>
#  include <sys/vnode.h>
#endif

namespace fast_fs_hash {

  /** The environment git finds its config by, as the caller's thread sees it. */
  struct GitEnv {
    std::string home;
    std::string xdgConfigHome;
    std::string configGlobal;
    bool hasConfigGlobal = false;  // GIT_CONFIG_GLOBAL set (empty: no global config)
    std::string path;  // PATH: the git whose system files are read (git_system_files_)
    std::string developerDir;  // DEVELOPER_DIR
    std::string ceilings;  // GIT_CEILING_DIRECTORIES (git_ceiling_)
    // The repository the environment names (GitRepository), each none where its variable is not set.
    std::optional<std::string> gitDir;  // GIT_DIR
    std::optional<std::string> commonDir;  // GIT_COMMON_DIR
    std::optional<std::string> workTree;  // GIT_WORK_TREE
    std::optional<std::string> indexFile;  // GIT_INDEX_FILE
    std::optional<std::string> objects;  // GIT_OBJECT_DIRECTORY
    std::string alternates;  // GIT_ALTERNATE_OBJECT_DIRECTORIES
    std::string configSystemFile;  // GIT_CONFIG_SYSTEM, when hasConfigSystemFile
    bool hasConfigSystemFile = false;
    bool noSystem = false;  // GIT_CONFIG_NOSYSTEM
    bool attrNoSystem = false;  // GIT_ATTR_NOSYSTEM
    bool acrossFilesystem = false;  // GIT_DISCOVERY_ACROSS_FILESYSTEM
  };

  /** git's system files for a GitEnv (git_system_files_), each in git's order. */
  struct GitSystemFiles {
    std::vector<std::string> config;
    std::vector<std::string> attributes;
    std::string git;  // the git they are told from; empty: none
    bool attributesUnknown = false;  // git reads one this cannot find
  };

  /** Where the first `git` on `pathVar` reads its system files: `etc`, its sysconfdir (git's Makefile: `/etc` for
   *  the `/usr` prefix, else the prefix's; Homebrew's for its Cellar); on macOS `share`, read first, Apple's developer
   *  folder's `usr/share/git-core` (`/usr/bin/git` runs DEVELOPER_DIR's, else xcode-select's). None on Windows. */
  struct GitSystemDirs {
    std::string etc;
    std::string share;
    std::string git;  // that `git`, its links followed; empty: none
  };

#ifndef _WIN32
  /** The realpath of the file `path` leads to; empty when it does not resolve. */
  inline std::string git_real_file_(const std::string & path) {
#  ifdef __APPLE__
    // The links of its own name, then its folder in one call: realpath makes one a name
    std::string file = path;
    char to[1024];
    for (int links = 0; links < MAXSYMLINKS; ++links) {
      const std::string folder = file.substr(0, file.rfind('/') + 1);
      const ssize_t size = ::readlink(file.c_str(), to, sizeof(to));
      if (size < 0) {
        const std::string real = errno == EINVAL ? git_folder_path_(folder) : std::string();
        if (real.size() > 1) {
          return real + file.substr(folder.size() - 1);
        }
        break;
      }
      if (static_cast<size_t>(size) == sizeof(to)) {
        break;
      }
      const std::string target(to, static_cast<size_t>(size));
      file = git_absolute_(target) ? target : folder + target;
    }
#  endif
    return git_realpath_(path);
  }
#endif

  inline GitSystemDirs git_system_dirs_(const std::string & pathVar, const std::string & developerDir) {
    GitSystemDirs dirs;
#ifndef _WIN32
    std::string found;
    for (size_t start = 0; found.empty() && start <= pathVar.size();) {
      const size_t colon = std::min(pathVar.find(':', start), pathVar.size());
      const std::string dir = pathVar.substr(start, colon - start);
      start = colon + 1;
      if (dir.empty() || dir[0] != '/') {
        continue;  // the current folder: a watcher's or a service's is no shell's
      }
      const std::string candidate = dir + "/git";
      struct stat st{};
      if (::stat(candidate.c_str(), &st) == 0 && S_ISREG(st.st_mode) && ::access(candidate.c_str(), X_OK) == 0) {
        found = candidate;
      }
    }
    static constexpr std::string_view BIN = "/bin/git";
    std::string prefix = found.empty() ? std::string() : git_real_file_(found);
    if (!prefix.ends_with(BIN)) {
      return dirs;
    }
    dirs.git = prefix;
    prefix.resize(prefix.size() - BIN.size());
#  ifdef __APPLE__
    std::string dev;
    if (prefix == "/usr") {
      dev = developerDir;
      if (dev.empty()) {
        char buf[PATH_MAX];
        const ssize_t n = ::readlink("/var/db/xcode_select_link", buf, sizeof(buf) - 1);
        dev = n > 0 ? std::string(buf, static_cast<size_t>(n)) : std::string("/Library/Developer/CommandLineTools");
      }
    } else if (
      prefix.ends_with("/usr") &&
      (prefix.starts_with("/Library/Developer/CommandLineTools/") || prefix.ends_with("/Contents/Developer/usr"))
    ) {
      dev = prefix.substr(0, prefix.size() - 4);
      prefix = "/usr";  // Apple builds its git for /usr
    }
    while (dev.size() > 1 && dev.ends_with('/')) {
      dev.pop_back();
    }
    if (dev.ends_with(".app")) {
      dev += "/Contents/Developer";  // xcrun takes the bundle for its developer folder
    }
    if (!dev.empty()) {
      dirs.share = dev + "/usr/share/git-core";
    }
#  else
    (void)developerDir;
#  endif
    const size_t cellar = prefix.find("/Cellar/git/");
    if (cellar != std::string::npos) {
      prefix.resize(cellar);
    }
    dirs.etc = prefix == "/usr" ? std::string("/etc") : prefix + "/etc";
#else
    (void)pathVar;
    (void)developerDir;
#endif
    return dirs;
  }

  /** Whether the system's files of `git` may lie elsewhere than its place tells: there is none, or it is a script or a
   *  Nix package, which name another. */
  inline bool git_system_unknown_(const std::string & git) {
#ifdef _WIN32
    (void)git;  // none is looked for
    return true;
#else
    const int fd = git.empty() || git.starts_with("/nix/store/") ? -1 : ::open(git.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
      return true;
    }
    char start[2] = {};
    const bool read = ::read(fd, start, sizeof(start)) == static_cast<ssize_t>(sizeof(start));
    ::close(fd);
    return !read || (start[0] == '#' && start[1] == '!');
#endif
  }

  /** `env`'s system files, as git reads them (a PATH walk: called off the JS thread): Apple's developer folder's
   *  first, then GIT_CONFIG_SYSTEM in place of the sysconfdir's; none under the NOSYSTEM variables. */
  inline GitSystemFiles git_system_files_(const GitEnv & env) {
    GitSystemFiles files;
    const GitSystemDirs dirs =
      env.noSystem && env.attrNoSystem ? GitSystemDirs() : git_system_dirs_(env.path, env.developerDir);
    if (!env.noSystem) {
      files.git = dirs.git;
      if (!dirs.share.empty()) {
        files.config.push_back(dirs.share + "/gitconfig");
      }
      if (env.hasConfigSystemFile) {
        if (!env.configSystemFile.empty()) {
          files.config.push_back(env.configSystemFile);
        }
      } else if (!dirs.etc.empty()) {
        files.config.push_back(dirs.etc + "/gitconfig");
      }
    }
    if (!env.attrNoSystem) {
      for (const std::string * dir : {&dirs.share, &dirs.etc}) {
        if (!dir->empty()) {
          files.attributes.push_back(*dir + "/gitattributes");
        }
      }
#ifdef _WIN32
      files.attributesUnknown = true;
#endif
    }
    return files;
  }

  /** git's include depth limit (git stops with an error past it; the watcher follows no deeper include). */
  inline constexpr int GIT_CONFIG_MAX_INCLUDE_DEPTH = 10;

  /** The git config values a watcher or a status query reads; a file read later overrides what an earlier one set.
   */
  struct GitConfig {
    int8_t ignoreCase = -1;  // core.ignoreCase; -1 unset
    bool versioned = false;  // core.repositoryformatversion is set: git takes extensions.*, bare, worktree only then
    bool worktreeConfig = false;  // extensions.worktreeConfig: config.worktree is read too
    bool hasExcludesFile = false;
    std::string excludesFile;  // core.excludesFile as written
    bool fileMode = true;  // core.fileMode: the executable bit is compared
    bool trustCtime = true;  // core.trustctime
    bool checkStatMinimal = false;  // core.checkStat minimal: mtime seconds, size and mode only
    bool symlinks = true;  // core.symlinks
    int8_t autocrlf = -1;  // core.autocrlf: -1 unset, 0 false, 1 true or input
    bool precomposeUnicode = false;  // core.precomposeUnicode
    bool bare = false;  // core.bare in the repository's own files
    std::optional<std::string> worktree;  // core.worktree as written there
    bool sha256 = false;  // extensions.objectFormat sha256
    bool hasAttributesFile = false;
    std::string attributesFile;  // core.attributesFile as written
    bool attrTree = false;  // attr.tree: git reads the tree's attributes from a commit, not from disk
    bool commitGraph = true;  // core.commitGraph
    bool sparseCheckout = false;  // core.sparseCheckout
    bool sparseExpectsFiles = false;  // sparse.expectFilesOutsideOfPatterns
  };

  /** The file core.excludesFile or core.attributesFile names (`value` as written, null when unset) for the tree at
   *  `top`: a relative path is `top`'s, a tilde alone before the `/` the `home`. `unset` when it is unset, or missing
   *  behind git's `:(optional)` (asked of `reads`: it may appear). Empty: none; nullopt: only git resolves it. */
  inline std::optional<std::string> git_core_file_(
    const std::string * value,
    const std::string & unset,
    const std::string & home,
    const std::string & top,
    GitReads & reads
  ) {
    if (value == nullptr) {
      return unset;
    }
    constexpr std::string_view marker = ":(optional)";
    const bool optional = value->starts_with(marker);
    const std::string named = value->substr(optional ? marker.size() : 0);
    std::string file;
    if (named.starts_with("~/")) {
      file = home.empty() ? std::string() : home + named.substr(1);
    } else if (named.starts_with('~') || named.starts_with("%(prefix)/")) {
      return std::nullopt;  // another user's home, or where git is installed
    } else if (!named.empty()) {
      file = git_absolute_(named) ? named : top + "/" + named;
    }
    if (optional && !file.empty() && !reads.hasFile(file)) {
      return unset;
    }
    return file;
  }

  /** Whether a config value is `word` (lower case), which git reads in any letters. */
  inline bool git_config_is_word_(std::string_view value, std::string_view word) {
    return value.size() == word.size() && watch_equal_n(value.data(), word.data(), word.size(), true);
  }

  /** A git config boolean (git-config(1)): a bare key and true/yes/on/a non-zero number are true. */
  inline bool git_config_bool_(std::string value, bool bare) {
    if (bare) {
      return true;
    }
    for (char & letter : value) {
      // ASCII case fold of a letter A-Z
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      letter = static_cast<char>(letter >= 'A' && letter <= 'Z' ? letter | 0x20 : letter);
    }
    if (value == "true" || value == "yes" || value == "on") {
      return true;
    }
    return !value.empty() && value != "false" && value != "no" && value != "off" &&
      std::strtol(value.c_str(), nullptr, 0) != 0;
  }

  /** Whether git takes an entry's value for a boolean (git_parse_maybe_bool); false too for a number with a unit or in
   *  another base, which no config writes. */
  inline bool git_config_is_bool_(const std::optional<std::string> & value) {
    if (!value || value->empty() || *value == "0") {
      return true;
    }
    const std::string_view text = *value;
    for (const std::string_view word : {"true", "yes", "on", "false", "no", "off"}) {
      if (git_config_is_word_(text, word)) {
        return true;
      }
    }
    return text.size() < 10 && text[0] != '0' && text.find_first_not_of("0123456789") == std::string_view::npos;
  }

  /** One entry of git's config as `git config --list` gives it: the key, its section and name in lower case, and the
   *  value, none for a key with no `=`. */
  using GitConfigEntry = std::pair<std::string, std::optional<std::string>>;

  /** What git makes of the core.ignoreCase and core.excludesFile of a config. */
  enum class GitRulesConfig : uint8_t {
    TAKEN,
    UNTOLD,  // only git can tell, as for another user's home
    REFUSED,  // git fails, even where a later entry sets the key again
  };

  inline GitRulesConfig git_rules_config_(const std::vector<GitConfigEntry> & list, const std::string & home) {
    GitRulesConfig rules = GitRulesConfig::TAKEN;
    for (const auto & [key, value] : list) {
      if (key == "core.ignorecase" ? !git_config_is_bool_(value) : key == "core.excludesfile" && !value) {
        return GitRulesConfig::REFUSED;
      }
      if (key != "core.excludesfile") {
        continue;
      }
      constexpr std::string_view optional = ":(optional)";
      const bool may = value->starts_with(optional);
      const std::string_view file = std::string_view(*value).substr(may ? optional.size() : 0);
      if (!file.starts_with('~') || (file.starts_with("~/") && !home.empty())) {
        continue;
      }
      if (file.starts_with("~/") && !may) {
        return GitRulesConfig::REFUSED;
      }
      rules = GitRulesConfig::UNTOLD;
    }
    return rules;
  }

  /** What a read of the config gives: the entries of some files, or no entry. */
  enum class GitConfigFiles : uint8_t {
    ALL,
    LOCAL,  // the repository's own file, with what it includes
    WORKTREE,  // LOCAL's, then config.worktree
    FORMAT,  // the repository's format alone, by its own two files: no entry kept, no include followed
  };

  /** Every entry of a config, for a query answering as git: the read ends where git would fail or only git can tell
   *  (GitConfigScope::refuse). */
  struct GitConfigEntries {
    std::vector<GitConfigEntry> list;
    GitConfigFiles of = GitConfigFiles::ALL;
    bool failed = false;
    bool version1 = false;  // core.repositoryformatversion is 1
    bool needsVersion1 = false;  // an extension git takes under version 1 only
    bool unknown = false;  // an extension not read here
    bool reftable = false;  // extensions.refStorage is reftable
    std::optional<bool> bare;  // core.bare in the files git opens the repository by

    /** Whether git opens a repository of this format (`versioned`: it names one), as the latest git known here does:
     *  false for an extension not read here. */
    bool opens(bool versioned) const noexcept {
      return !versioned || (this->version1 ? !this->unknown : !this->needsVersion1);
    }

    bool formatOnly() const noexcept { return this->of == GitConfigFiles::FORMAT; }

    /** Takes an entry git opens the repository by, from its own config file or (`worktreeFile`) config.worktree: false
     *  where git fails on it. */
    bool takeFormat(const GitConfigEntry & entry, bool worktreeFile) {
      const auto & [key, value] = entry;
      const auto isOneOf = [&text = value](std::initializer_list<std::string_view> words) {
        return text && std::ranges::find(words, std::string_view(*text)) != words.end();
      };
      if (key == "core.worktree") {
        return value.has_value();
      }
      if (key == "core.bare") {
        this->bare = git_config_bool_(value.value_or(std::string()), !value);
        return git_config_is_bool_(value);
      }
      if (worktreeFile) {
        return true;
      }
      if (key == "core.repositoryformatversion") {
        this->version1 = isOneOf({"1"});
        return this->version1 || isOneOf({"0"});
      }
      if (key == "extensions.worktreeconfig" || key == "extensions.preciousobjects") {
        return git_config_is_bool_(value);
      }
      const bool objects = key == "extensions.objectformat";
      if (objects || key == "extensions.refstorage") {
        this->needsVersion1 = true;
        this->reftable = objects ? this->reftable : isOneOf({"reftable"});
        return objects ? isOneOf({"sha1", "sha256"}) : isOneOf({"files", "reftable"});
      }
      const bool noop = key == "extensions.noop-v1";
      if (noop || key == "extensions.relativeworktrees" || key == "extensions.submodulepathconfig") {
        this->needsVersion1 = true;
        return noop || git_config_is_bool_(value);
      }
      if (key == "extensions.objectstorage") {
        this->needsVersion1 = true;
        return isOneOf({"files"});  // git's development branch: today's layout, its only one
      }
      if (key == "extensions.compatobjectformat") {
        this->needsVersion1 = true;
        this->unknown = true;  // some gits read it under version 1, others fail
        return true;
      }
      if (key == "extensions.partialclone") {
        return value.has_value();
      }
      this->unknown = this->unknown || (key.starts_with("extensions.") && key != "extensions.noop");
      return true;
    }
  };

  /** What a config file is read for: the home a leading tilde names, and the git directory a gitdir condition matches.
   */
  struct GitConfigScope {
    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): a scope lives on the reader's stack only
    const std::string & home;
    const std::string & gitDir;  // absolute
    const std::string & commonDir;
    std::string spelled;  // gitDir as the caller spells the top holding it; empty: no other way
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    /** `hasconfig:remote.*.url:` matches against these, every remote URL of the config (null: not read yet). */
    const std::vector<std::string> * remoteUrls = nullptr;
    /** While the URLs are read: each one goes here, every `hasconfig:` condition taken as true, as git reads them. */
    std::vector<std::string> * collectUrls = nullptr;
    bool wantsUrls = false;  // a `hasconfig:` condition met before `remoteUrls` was read
    GitConfigEntries * entries = nullptr;  // takes every entry; null: only the GitConfig fields are asked
    bool userFile = false;  // the file is the user's own: git goes on without one it may not read
    bool inIncludeIf = false;  // where git refuses a remote's URL while it reads them all

    /** The read meets what git refuses, or only git can tell: true when it must end, for an answer that is git's. */
    bool refuse() const noexcept {
      if (this->entries == nullptr) [[likely]] {
        return false;
      }
      this->entries->failed = true;
      return true;
    }
  };

  /** git-config(1)'s `gitdir:` (`fold`: `gitdir/i:`) condition, as git's include_by_gitdir: a leading tilde the home's
   *  realpath, a leading dot the config file's folder, a relative pattern any folder's, a trailing `/` everything under
   *  it, matched against the git directory's realpath, then its absolute spelling. */
  inline bool git_include_by_gitdir_(
    std::string pattern, bool fold, const std::string & configPath, GitReads & reads, const GitConfigScope & scope
  ) {
    if (pattern.starts_with("~/")) {
      if (scope.home.empty()) {
        return false;
      }
      const std::string home = reads.real(scope.home);
      if (home.empty() && scope.refuse()) {
        return false;
      }
      pattern.replace(0, 1, home.empty() ? scope.home : home);
    } else if ((pattern.starts_with('~') || pattern.starts_with("%(prefix)/")) && scope.refuse()) {
      return false;
    }
    size_t prefix = 0;  // matched literally: a `./` folder's own spelling holds no wildcard
    if (pattern.size() >= 2 && pattern[0] == '.' && GIT_SEPARATORS.find(pattern[1]) != std::string_view::npos) {
      const std::string real = reads.real(configPath);
      const size_t slash = real.find_last_of(GIT_SEPARATORS);
      if (slash == std::string::npos) {
        return false;
      }
      pattern.replace(0, 1, real, 0, slash);
      prefix = slash + 1;
    } else if (!git_absolute_(pattern)) {
      pattern.insert(0, "**/");
    }
    if (pattern.ends_with('/')) {
      pattern += "**";
    }
    const auto matches = [&](const std::string & text) {
      return text.size() >= prefix && watch_equal_n(pattern.data(), text.data(), prefix, fold) &&
        watch_git_match(std::string_view(pattern).substr(prefix), text.c_str() + prefix, fold);
    };
    if (matches(reads.real(scope.gitDir))) {
      return true;
    }
    // The folder a `.git` file names (`.git/worktrees/x`, `.git/modules/x`) git spells by its realpath only.
    // Git has the top's spelling from PWD, which the process that asks need not share.
    const bool spelled =
      (scope.gitDir.ends_with("/.git") && matches(scope.gitDir)) || (!scope.spelled.empty() && matches(scope.spelled));
    return spelled && !scope.refuse();
  }

  /** git-config(1)'s `onbranch:` condition, as git's include_by_branch: HEAD's branch (none detached), a trailing `/`
   *  every branch under it. HEAD, read from the git directory, goes to `reads`: a checkout reads the config again. */
  inline bool git_include_by_branch_(std::string pattern, GitReads & reads, const GitConfigScope & scope) {
    if (scope.gitDir.empty()) {
      return false;
    }
    constexpr std::string_view blank = " \t\n\r";
    constexpr std::string_view heads = "refs/heads/";
    const std::string head = scope.gitDir + "/HEAD";
    std::string text;
    const bool read = reads.read(head, text, scope.entries != nullptr) == GitFileRead::READ;
    if (!read && scope.refuse()) {
      return false;  // a symlink: git reads the branch from its target's name
    }
    if (!read || !text.starts_with("ref:")) {
      return false;
    }
    const size_t ref = text.find_first_not_of(blank, 4);
    if (ref == std::string::npos || text.compare(ref, heads.size(), heads) != 0) {
      return false;
    }
    text.resize(text.find_last_not_of(blank) + 1);
    const std::string branch = text.substr(ref + heads.size());
    if (scope.entries != nullptr) {
      const std::string loose = scope.commonDir + "/refs/heads/" + branch;
      const GitFileRead got = reads.read(loose, text, true);
      if (got == GitFileRead::READ ? !git_is_oid_(text) : !git_is_absent_(got, loose)) {
        scope.refuse();  // another ref's name, or a broken one
        return false;
      }
    }
    if (branch == ".invalid") {
      scope.refuse();
      return false;  // a reftable repository's placeholder: its HEAD is not in this file
    }
    if (pattern.ends_with('/')) {
      pattern += "**";
    }
    return watch_git_match(pattern, branch.c_str());
  }

  /** Whether an `includeIf` section's condition holds for `scope` (an unknown condition never does); what it asks of
   *  the disk goes to `reads`. */
  inline bool git_include_condition_(
    const std::string & condition, const std::string & configPath, GitReads & reads, GitConfigScope & scope
  ) {
    if (condition.starts_with("hasconfig:remote.*.url:")) {
      if (scope.collectUrls != nullptr) {
        return true;
      }
      if (scope.remoteUrls == nullptr) {
        scope.wantsUrls = true;
        return false;
      }
      const std::string_view pattern = std::string_view(condition).substr(23);
      return std::ranges::any_of(*scope.remoteUrls, [pattern](const std::string & url) {
        return watch_git_match(pattern, url.c_str());
      });
    }
    if (condition.starts_with("onbranch:")) {
      return git_include_by_branch_(condition.substr(9), reads, scope);
    }
    if (condition.starts_with("gitdir:")) {
      return git_include_by_gitdir_(condition.substr(7), false, configPath, reads, scope);
    }
    if (condition.starts_with("gitdir/i:")) {
      return git_include_by_gitdir_(condition.substr(9), true, configPath, reads, scope);
    }
    scope.refuse();  // a later git may know it
    return false;
  }

  /** Whether git goes on without the config file at `path`, whose read came to `got`: none is there, it is the null
   *  device, or it is `userFile`, one of the user's own, and not theirs to read. */
  inline bool git_config_skipped_(GitFileRead got, const std::string & path, bool userFile) {
    return git_is_absent_(got, path) || (userFile && got == GitFileRead::DENIED) ||
      (got == GitFileRead::OTHER && git_realpath_(path) == "/dev/null");
  }

  /** What git opens the repository by a config file for: its format, the work tree's place, or nothing. */
  enum class GitConfigRole : uint8_t {
    OTHER,
    REPOSITORY,  // the common directory's config
    WORKTREE,  // config.worktree
  };

  /** Reads the GitConfig fields from a config file into `config` in git-config(1)'s syntax, each included file read
   * where its include stands; a file it cannot read sets nothing, a line git refuses what it can (`scope.entries`: both
   * end the read). extensions.* only from the repository's own file. Each file read goes to `reads`. */
  inline void git_config_read_(
    const std::string & path,
    GitConfig & config,
    GitReads & reads,
    GitConfigScope & scope,
    GitConfigRole role = GitConfigRole::OTHER,
    int depth = 0
  ) {
    std::string text;
    if (const GitFileRead got = reads.read(path, text); got != GitFileRead::READ) {
      // Asked for the repository's own entries, git fails without its file
      const bool needed = role == GitConfigRole::REPOSITORY && scope.entries != nullptr &&
        scope.entries->of != GitConfigFiles::ALL && !scope.entries->formatOnly();
      if (needed || (scope.entries != nullptr && !git_config_skipped_(got, path, scope.userFile && depth == 0))) {
        scope.refuse();
      }
      return;
    }
    if (scope.entries != nullptr && (depth > GIT_CONFIG_MAX_INCLUDE_DEPTH || text.find('\0') != std::string::npos)) {
      scope.refuse();
      return;
    }
    enum class Section : uint8_t { OTHER, ATTR, SPARSE, CORE, EXTENSIONS, INCLUDE, INCLUDE_IF, REMOTE };
    Section section = Section::OTHER;
    std::string condition;  // Section::INCLUDE_IF's subsection
    std::string prefix;  // the section's part of an entry's key
    bool listed = scope.entries != nullptr && !scope.entries->formatOnly();  // the section's entries go to `entries`
    const size_t n = text.size();
    const auto lower = [](char letter) {
      // ASCII case fold of a letter A-Z
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      return static_cast<char>(letter >= 'A' && letter <= 'Z' ? letter | 0x20 : letter);
    };
    const auto isName = [&](char letter) {
      return (lower(letter) >= 'a' && lower(letter) <= 'z') || (letter >= '0' && letter <= '9') || letter == '-';
    };
    const auto skipLine = [&](size_t i) {
      while (i < n && text[i] != '\n') {
        ++i;
      }
      return i;
    };
    for (size_t i = text.starts_with("\xEF\xBB\xBF") ? 3 : 0; i < n;) {
      const char cur = text[i];
      if (cur == ' ' || cur == '\t' || cur == '\r' || cur == '\n') {
        ++i;
      } else if (cur == '#' || cur == ';') {
        i = skipLine(i);
      } else if (cur == '[') {
        std::string name;
        for (++i; i < n && (isName(text[i]) || text[i] == '.'); ++i) {
          name.push_back(lower(text[i]));
        }
        const size_t nameEnd = i;
        bool wellFormed = true;
        bool sub = false;  // `[core "x"]` is another section
        std::string subsection;  // as written: `\"` and `\\` escaped, any other `\` dropped
        for (; i < n && text[i] != ']' && text[i] != '\n'; ++i) {
          wellFormed =
            wellFormed && !sub && (text[i] == '"' ? i > nameEnd : text[i] == ' ' || text[i] == '\t' || text[i] == '\r');
          if (text[i] == '"' && !sub) {
            sub = true;
            for (++i; i < n && text[i] != '"' && text[i] != '\n'; ++i) {
              i += text[i] == '\\' && i + 1 < n && text[i + 1] != '\n' ? 1 : 0;
              subsection.push_back(text[i]);
            }
            wellFormed = wellFormed && i < n && text[i] == '"';
          }
        }
        wellFormed = wellFormed && i < n && text[i] == ']' && (sub || (i == nameEnd && !name.empty()));
        if (!wellFormed && scope.refuse()) {
          return;
        }
        if (scope.entries != nullptr) {
          prefix = name + (sub ? "." + subsection : "") + ".";
        }
        i += i < n && text[i] == ']' ? 1 : 0;
        section = Section::OTHER;
        if (sub && name == "includeif") {
          section = Section::INCLUDE_IF;
          condition = std::move(subsection);
        } else if (name.starts_with("remote.") || (sub && name == "remote")) {
          section = Section::REMOTE;
        }
        if (!sub && name == "core") {
          section = Section::CORE;
        } else if (!sub && name == "attr") {
          section = Section::ATTR;
        } else if (!sub && name == "sparse") {
          section = Section::SPARSE;
        } else if (!sub && name == "extensions" && role == GitConfigRole::REPOSITORY) {
          section = Section::EXTENSIONS;
        } else if (!sub && name == "include") {
          section = Section::INCLUDE;
        }
        listed = scope.entries != nullptr;
        if (listed && scope.entries->formatOnly() && section != Section::CORE) {
          // An extension's section may have a subsection, as any: none git knows does.
          listed = prefix.starts_with("extensions.");
          section = section == Section::EXTENSIONS ? section : Section::OTHER;
        }
      } else {
        std::string key;
        for (; i < n && isName(text[i]); ++i) {
          key.push_back(lower(text[i]));
        }
        if ((key.empty() || key[0] < 'a') && scope.refuse()) {
          return;  // a digit, a hyphen or no name
        }
        while (i < n && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) {
          if (text[i] == '\r' && (i + 1 >= n || text[i + 1] != '\n') && scope.refuse()) {
            return;
          }
          ++i;
        }
        const bool bare = i >= n || text[i] != '=';
        std::string value;
        if (key.empty()) {
          i = skipLine(i);
          continue;
        }
        if (!bare) {
          size_t keep = 0;  // the value's length without trailing unquoted whitespace
          bool quoted = false;
          for (++i; i < n && text[i] != '\n';) {
            const char valueChar = text[i];
            if (!quoted && (valueChar == '#' || valueChar == ';')) {
              i = skipLine(i);
            } else if (valueChar == '\\') {
              const char escaped = i + 1 < n ? text[i + 1] : '\n';  // git ends the last line when it does not
              if (escaped == '\n' || (escaped == '\r' && i + 2 < n && text[i + 2] == '\n')) {
                keep = value.size();  // only whitespace at the value's end is dropped
                i += escaped == '\n' ? 2 : 3;  // a continuation
                continue;
              }
              char decoded = escaped;
              if (escaped == 'n') {
                decoded = '\n';
              } else if (escaped == 't') {
                decoded = '\t';
              } else if (escaped == 'b') {
                decoded = '\b';
              } else if (escaped != '\\' && escaped != '"' && scope.refuse()) {
                return;
              }
              value.push_back(decoded);
              keep = value.size();
              i += 2;
            } else if (valueChar == '"') {
              quoted = !quoted;
              keep = value.size();
              ++i;
            } else {
              if (quoted || (valueChar != ' ' && valueChar != '\t' && valueChar != '\r')) {
                value.push_back(valueChar);
                keep = value.size();
              } else if (!value.empty()) {
                value.push_back(valueChar);
              }
              ++i;
            }
          }
          value.resize(keep);
          if (quoted && scope.refuse()) {
            return;
          }
        } else if (i < n && text[i] != '\n') {
          if (scope.refuse()) {
            return;
          }
          if (text[i] != '#' && text[i] != ';') {
            i = skipLine(i);
            continue;
          }
        }
        if (listed) {
          const GitConfigEntry & entry =
            scope.entries->list.emplace_back(prefix + key, bare ? std::nullopt : std::optional(value));
          if (role != GitConfigRole::OTHER && !scope.entries->takeFormat(entry, role == GitConfigRole::WORKTREE)) {
            scope.refuse();
            return;
          }
        }
        if (section == Section::CORE && key == "excludesfile" && !bare) {
          config.hasExcludesFile = true;
          config.excludesFile = std::move(value);
        } else if (section == Section::CORE && key == "ignorecase") {
          config.ignoreCase = git_config_bool_(value, bare) ? 1 : 0;
        } else if (section == Section::CORE && key == "filemode") {
          config.fileMode = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "trustctime") {
          config.trustCtime = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "checkstat" && !bare) {
          config.checkStatMinimal = git_config_is_word_(value, "minimal");
        } else if (section == Section::CORE && key == "symlinks") {
          config.symlinks = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "autocrlf") {
          config.autocrlf =
            static_cast<int8_t>(git_config_is_word_(value, "input") || git_config_bool_(value, bare) ? 1 : 0);
        } else if (section == Section::CORE && key == "precomposeunicode") {
          config.precomposeUnicode = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "bare" && role != GitConfigRole::OTHER) {
          config.bare = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "worktree" && role != GitConfigRole::OTHER) {
          config.worktree = std::move(value);
        } else if (section == Section::CORE && key == "attributesfile" && !bare) {
          config.hasAttributesFile = true;
          config.attributesFile = std::move(value);
        } else if (section == Section::ATTR && key == "tree") {
          config.attrTree = true;
        } else if (section == Section::CORE && key == "commitgraph") {
          config.commitGraph = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "sparsecheckout") {
          config.sparseCheckout = git_config_bool_(value, bare);
        } else if (section == Section::SPARSE && key == "expectfilesoutsideofpatterns") {
          config.sparseExpectsFiles = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "repositoryformatversion" && role == GitConfigRole::REPOSITORY) {
          config.versioned = true;
        } else if (section == Section::EXTENSIONS && key == "objectformat" && !bare) {
          config.sha256 = value == "sha256";
        } else if (section == Section::EXTENSIONS && key == "worktreeconfig") {
          config.worktreeConfig = git_config_bool_(value, bare);
        } else if (section == Section::REMOTE && key == "url" && scope.collectUrls != nullptr) {
          if ((bare || scope.inIncludeIf) && scope.refuse()) {
            return;  // git fails on either
          }
          if (!bare) {
            scope.collectUrls->push_back(std::move(value));
          }
        } else if (
          scope.entries != nullptr && section == Section::INCLUDE_IF && key != "path" &&
          condition.starts_with("hasconfig:")
        ) {
          git_include_condition_(condition, path, reads, scope);  // git asks it, reading every URL, whatever the key
        } else if (
          (section == Section::INCLUDE || section == Section::INCLUDE_IF) && key == "path" &&
          (scope.entries != nullptr || (!value.empty() && depth < GIT_CONFIG_MAX_INCLUDE_DEPTH)) &&
          (section == Section::INCLUDE || git_include_condition_(condition, path, reads, scope))
        ) {
          const bool unresolved = value.starts_with("%(prefix)/") ||
            (value.starts_with('~') && (scope.home.empty() || !value.starts_with("~/")));
          if (unresolved && scope.refuse()) {
            return;
          }
          std::string included;
          if (value.starts_with("~/")) {
            included = scope.home.empty() ? std::string() : scope.home + value.substr(1);
          } else if (git_absolute_(value)) {
            included = std::move(value);
          } else {
            included = path.substr(0, path.find_last_of(GIT_SEPARATORS) + 1) + value;
          }
          if (!included.empty()) {
            const bool outer = scope.inIncludeIf;
            scope.inIncludeIf = outer || section == Section::INCLUDE_IF;
            git_config_read_(included, config, reads, scope, GitConfigRole::OTHER, depth + 1);
            scope.inIncludeIf = outer;
          }
          if (scope.entries != nullptr && scope.entries->failed) {
            return;
          }
        }
      }
    }
    if (role == GitConfigRole::REPOSITORY && !config.versioned) {  // known only now: the version may come last
      config.worktreeConfig = false;
      config.sha256 = false;
      config.bare = false;
      config.worktree.reset();
    }
  }

  /** `text`, a path git wrote as a file's one line, without its line ends: a blank before them is the path's. */
  inline void git_trim_line_ends_(std::string & text) { text.erase(text.find_last_not_of("\r\n") + 1); }

  /** The git directory the file at `path` names, as a linked work tree or a submodule has one; `path` when it names
   *  none. */
  inline std::string git_named_dir_(const std::string & path, GitReads & reads) {
    std::string text;
    if (reads.read(path, text) != GitFileRead::READ || !text.starts_with("gitdir: ")) {
      return path;
    }
    std::string named = text.substr(8);
    git_trim_line_ends_(named);
    return git_absolute_(named) ? named : path.substr(0, path.rfind('/') + 1) + named;
  }

  /** The common directory `gitDir`'s commondir names, else `gitDir`. */
  inline std::string git_common_dir_(const std::string & gitDir, GitReads & reads) {
    std::string text;
    const std::string common = gitDir + "/commondir";
    if (reads.read(common, text) == GitFileRead::READ) {
      git_trim_line_ends_(text);
    }
    return text.empty() ? gitDir : git_absolute_(text) ? text : gitDir + "/" + text;
  }

  /** The git directory and common directory of the work tree `top`; `.git` is the first asked of `reads`. */
  inline void git_top_dirs_(const std::string & top, GitReads & reads, std::string & gitDir, std::string & commonDir) {
    gitDir = top + "/.git";
    // A folder nearly always, which a stat tells in a fraction of an open's time
    if (!reads.entry(gitDir).folder()) {
      gitDir = git_named_dir_(gitDir, reads);
    }
    commonDir = git_common_dir_(gitDir, reads);
  }

  /** git's XDG config folder: `$XDG_CONFIG_HOME/git`, else `.config/git` in the home folder, else none. */
  inline std::string git_xdg_dir_(const GitEnv & env) {
    if (!env.xdgConfigHome.empty()) {
      return env.xdgConfigHome + "/git";
    }
    return env.home.empty() ? std::string() : env.home + "/.config/git";
  }

  /** A top's config files in git's order into `config`: the system config, the global one (GIT_CONFIG_GLOBAL, else
   *  XDG git/config then HOME's .gitconfig), the common directory's config, then config.worktree under its
   *  extensions.worktreeConfig. */
  inline void git_read_configs_once_(
    const GitEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitReads & reads,
    GitConfigScope & scope,
    const std::string & gitDir,
    const std::string & commonDir
  ) {
    const auto own = [&] {
      git_config_read_(commonDir + "/config", config, reads, scope, GitConfigRole::REPOSITORY);
      if (gitDir != commonDir && !config.worktreeConfig) {  // the main work tree's alone, unless it has its own file
        config.bare = false;
        config.worktree.reset();
      }
    };
    if (scope.entries != nullptr && scope.entries->of != GitConfigFiles::ALL) {
      GitConfigEntries & entries = *scope.entries;
      own();
      if (config.worktreeConfig && !entries.failed) {
        const size_t listedSize = entries.list.size();
        const size_t urlCount = scope.collectUrls == nullptr ? 0 : scope.collectUrls->size();
        git_config_read_(gitDir + "/config.worktree", config, reads, scope, GitConfigRole::WORKTREE);
        if (entries.of == GitConfigFiles::LOCAL) {
          // Read all the same: git opens the repository by it, and fails where it does
          entries.list.resize(listedSize);
          if (scope.collectUrls != nullptr) {
            scope.collectUrls->resize(urlCount);
          }
        }
      }
      return;
    }
    for (const std::string & file : system.config) {
      git_config_read_(file, config, reads, scope);
    }
    scope.userFile = true;
    if (env.hasConfigGlobal) {
      if (!env.configGlobal.empty()) {
        git_config_read_(env.configGlobal, config, reads, scope);
      }
    } else {
      if (!xdgGit.empty()) {
        git_config_read_(xdgGit + "/config", config, reads, scope);
      }
      if (!env.home.empty()) {
        git_config_read_(env.home + "/.gitconfig", config, reads, scope);
      }
    }
    scope.userFile = false;
    own();
    if (config.worktreeConfig) {
      git_config_read_(gitDir + "/config.worktree", config, reads, scope, GitConfigRole::WORKTREE);
    }
  }

  /** A top's config as git reads it (git_read_configs_once_), a hasconfig:remote.*.url condition met by every remote
   *  URL of the config first; every entry goes to `entries` when given. `spelled`:
   *  GitConfigScope's. */
  inline void git_read_configs_(
    const GitEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitReads & reads,
    const std::string & gitDir,
    const std::string & commonDir,
    GitConfigEntries * entries = nullptr,
    const std::string & spelled = std::string()
  ) {
    GitConfigScope scope{
      .home = env.home, .gitDir = gitDir, .commonDir = commonDir, .spelled = spelled, .entries = entries
    };
    const size_t mark = reads.size();
    git_read_configs_once_(env, system, xdgGit, config, reads, scope, gitDir, commonDir);
    if (scope.wantsUrls) [[unlikely]] {
      // As git, every remote URL of the config first, then the config again.
      std::vector<std::string> urls;
      GitConfig unused;
      GitReads collected;  // a file holding a URL is one the second read stamps: git refuses one elsewhere
      GitConfigScope collect{
        .home = env.home, .gitDir = gitDir, .commonDir = commonDir, .spelled = spelled, .collectUrls = &urls
      };
      GitConfigEntries unlisted;
      if (entries != nullptr) {
        unlisted.of = entries->of;
        collect.entries = &unlisted;
      }
      git_read_configs_once_(env, system, xdgGit, unused, collected, collect, gitDir, commonDir);
      if (entries != nullptr) {
        entries->list.clear();
        entries->failed = entries->failed || unlisted.failed;
      }
      reads.cut(mark);
      config = GitConfig();
      scope.remoteUrls = &urls;
      git_read_configs_once_(env, system, xdgGit, config, reads, scope, gitDir, commonDir);
    }
  }

  /** The work trees holding `roots`, sorted: each root's innermost folder with a `.git` (the root itself included,
   *  `/` never), one per work tree. */
  inline std::vector<std::string> git_work_tree_tops(const std::vector<std::string> & roots) {
    std::unordered_map<std::string, std::string> topOf;  // a folder walked: its work tree's top, "" for none
    std::set<std::string> tops;
    std::vector<std::string> chain;
    for (const std::string & root : roots) {
      std::string folder = root;
      std::string top;
      chain.clear();
      while (folder.size() > 1) {  // `/` is never a work tree's top, as for the ignore rules
        const auto known = topOf.find(folder);
        if (known != topOf.end()) {
          top = known->second;
          break;
        }
        chain.push_back(folder);
        if (git_exists_(folder + "/.git")) {
          top = folder;
          break;
        }
        const size_t slash = folder.rfind('/');
        if (slash == std::string::npos) {
          break;  // a drive (`C:`)
        }
        folder.resize(slash);
      }
      for (const std::string & walked : chain) {
        topOf.emplace(walked, top);
      }
      if (!top.empty()) {
        tops.insert(top);
      }
    }
    return {tops.begin(), tops.end()};
  }

}  // namespace fast_fs_hash

#endif
