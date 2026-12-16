#ifndef _FAST_FS_HASH_WATCH_GIT_IGNORE_H
#define _FAST_FS_HASH_WATCH_GIT_IGNORE_H

#include "core/includes.h"
#include "watch/WatchGlob.h"
#include "watch/WatchTypes.h"

#include <algorithm>
#include <atomic>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <cstdio>
#include <initializer_list>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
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

#ifdef _WIN32
  /** `path` (UTF-8) as fsh_win_file_path makes it; false when `path` is empty. */
  inline bool git_wide_(const std::string & path, std::wstring & w) {
    w = fsh_win_file_path(path);
    return !w.empty();
  }
#endif

  /** What a rule file was when read, to tell a later change: a regular file's size, mtime and inode (0 on Windows),
   *  else absent. */
  struct GitFileStamp {
    uint64_t mtime = 0;
    uint64_t size = 0;
    uint64_t ino = 0;
    bool present = false;

    bool operator==(const GitFileStamp & other) const noexcept {
      return this->present == other.present && this->mtime == other.mtime && this->size == other.size &&
        this->ino == other.ino;
    }
    bool operator!=(const GitFileStamp & other) const noexcept { return !(*this == other); }
  };

#ifndef _WIN32
  inline GitFileStamp git_stamp_of_(const struct stat & st) noexcept {
    GitFileStamp stamp;
    if (S_ISREG(st.st_mode)) {
      stamp.present = true;
      stamp.size = static_cast<uint64_t>(st.st_size);
#  ifdef __APPLE__
      stamp.mtime = (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) +
        static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
      stamp.mtime =
        (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
      stamp.ino = static_cast<uint64_t>(st.st_ino);
    }
    return stamp;
  }
#endif

  /** `path`'s stamp as a check takes it, the fields a read gives (so an unreadable file never reads as changed);
   *  `noFollow`: a symlink is absent, as git_read_file_ refuses it. */
  inline GitFileStamp git_stamp_(const std::string & path, bool noFollow) {
#ifdef _WIN32
    GitFileStamp s;
    std::wstring w;
    if (!noFollow) {
      // The file a link names, as the read opens it (attributes alone describe the link), its file id as the inode.
      const HANDLE h = git_wide_(path, w) ? ::CreateFileW(
                                              w.c_str(),
                                              FILE_READ_ATTRIBUTES,
                                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                              nullptr,
                                              OPEN_EXISTING,
                                              FILE_FLAG_BACKUP_SEMANTICS,
                                              nullptr
                                            )
                                          : INVALID_HANDLE_VALUE;
      if (h == INVALID_HANDLE_VALUE) {
        return s;
      }
      BY_HANDLE_FILE_INFORMATION info;
      if (::GetFileInformationByHandle(h, &info) && (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        s.present = true;
        s.size = (static_cast<uint64_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
        s.mtime =
          (static_cast<uint64_t>(info.ftLastWriteTime.dwHighDateTime) << 32) | info.ftLastWriteTime.dwLowDateTime;
        s.ino = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
      }
      ::CloseHandle(h);
      return s;
    }
    WIN32_FILE_ATTRIBUTE_DATA d;
    if (
      git_wide_(path, w) && ::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &d) &&
      (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 && !(noFollow && watch_win_is_link(w, d.dwFileAttributes))
    ) {
      s.present = true;
      s.size = (static_cast<uint64_t>(d.nFileSizeHigh) << 32) | d.nFileSizeLow;
      s.mtime = (static_cast<uint64_t>(d.ftLastWriteTime.dwHighDateTime) << 32) | d.ftLastWriteTime.dwLowDateTime;
    }
    return s;
#else
    struct stat st;
    return (noFollow ? ::lstat(path.c_str(), &st) : ::stat(path.c_str(), &st)) == 0 ? git_stamp_of_(st)
                                                                                    : GitFileStamp();
#endif
  }

  /** A regular file's bytes into `out`, its stamp into `stamp` when given (the file as opened); false when it cannot
   *  be read (absent, a folder, unreadable, or with `noFollow` a symlink: git reads a tree's `.gitignore` only when it
   *  is a regular file). */
  inline bool git_read_file_(
    const std::string & path, std::string & out, bool noFollow = false, GitFileStamp * stamp = nullptr
  ) {
    out.clear();
#ifdef _WIN32
    const GitFileStamp s = git_stamp_(path, noFollow);
    if (stamp) {
      *stamp = s;
    }
    std::wstring w;
    if (!s.present || !git_wide_(path, w)) {
      return false;
    }
    std::FILE * f = ::_wfopen(w.c_str(), L"rb");
    if (!f) {
      return false;
    }
    char buf[4096];
    size_t got;
    while ((got = std::fread(buf, 1, sizeof(buf), f)) > 0) {
      out.append(buf, got);
    }
    const bool ok = !std::ferror(f);
    std::fclose(f);
    return ok;
#else
    const int fd =
      ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | (noFollow ? O_NOFOLLOW : 0));  // a FIFO never blocks
    if (fd < 0) {
      if (stamp != nullptr) {
        *stamp = errno == ENOENT ? GitFileStamp() : git_stamp_(path, noFollow);  // present when only unreadable
      }
      return false;
    }
    struct stat st;
    const GitFileStamp fileStamp = ::fstat(fd, &st) == 0 ? git_stamp_of_(st) : GitFileStamp();
    if (stamp != nullptr) {
      *stamp = fileStamp;
    }
    bool ok = fileStamp.present;
    char buf[4096];
    for (ssize_t got; ok && (got = ::read(fd, buf, sizeof(buf))) != 0;) {
      if (got > 0) {
        out.append(buf, static_cast<size_t>(got));
        if (out.size() == fileStamp.size) {
          break;
        }
      } else if (errno != EINTR) {
        ok = false;
      }
    }
    ::close(fd);
    return ok;
#endif
  }

  /** Whether `path` exists (a folder or a file: `.git` is either). */
  inline bool git_exists_(const std::string & path) {
#ifdef _WIN32
    std::wstring w;
    return git_wide_(path, w) && ::GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0;
#endif
  }

  /** Whether a ref file's `text` starts with an object id. */
  inline bool git_is_oid_(std::string_view text) noexcept {
    return text.size() >= 40 && text.find_first_not_of("0123456789abcdefABCDEF") >= 40;
  }

  /** Whether git takes `head` for a HEAD: it names a ref or an object (setup.c validate_headref). */
  inline bool git_is_head_(const std::string & head) {
#ifndef _WIN32
    char target[6] = {};
    if (::readlink(head.c_str(), target, 5) >= 0) {
      return std::strcmp(target, "refs/") == 0;
    }
#endif
    std::string text;
    if (!git_read_file_(head, text, false, nullptr)) {
      return false;
    }
    if (text.starts_with("ref:")) {
      const size_t ref = text.find_first_not_of(" \t\n\r", 4);
      return ref != std::string::npos && text.compare(ref, 5, "refs/") == 0;
    }
    return git_is_oid_(text);
  }

  /** Whether git takes `gitDir` for a git directory (setup.c is_git_directory): a HEAD, and the common directory's
   *  objects and refs. */
  inline bool git_is_directory_(const std::string & gitDir, const std::string & commonDir) {
    if (!git_is_head_(gitDir + "/HEAD")) {
      return false;
    }
#ifndef _WIN32
    return ::access((commonDir + "/objects").c_str(), X_OK) == 0 && ::access((commonDir + "/refs").c_str(), X_OK) == 0;
#else
    return git_exists_(commonDir + "/objects") && git_exists_(commonDir + "/refs");
#endif
  }

  /** Each line of an ignore or attributes file to `each`, a UTF-8 BOM and CRLF endings as git reads them. */
  template <typename Each>
  inline void git_each_line_(std::string_view text, const Each & each) {
    size_t pos = text.starts_with("\xEF\xBB\xBF") ? 3 : 0;
    while (pos < text.size()) {
      size_t end = text.find('\n', pos);
      if (end == std::string::npos) {
        end = text.size();
      }
      size_t lineEnd = end;
      if (lineEnd > pos && text[lineEnd - 1] == '\r') {
        --lineEnd;
      }
      each(text.substr(pos, lineEnd - pos));
      pos = end + 1;
    }
  }

  /** A file's gitignore lines parsed; null when it holds none. */
  inline std::shared_ptr<const IgnoreRules> git_parse_rules_(const std::string & text) {
    const auto rules = std::make_shared<IgnoreRules>();
    git_each_line_(text, [&](std::string_view line) {
      rules->add(std::string(line));
    });
    return rules->empty() ? nullptr : rules;
  }

  /** What parts a path's names. */
#ifdef _WIN32
  inline constexpr std::string_view GIT_SEPARATORS = "/\\";
#else
  inline constexpr std::string_view GIT_SEPARATORS = "/";
#endif

  /** Whether a path names its own start (`/x`; on Windows `C:/x` and `\\server` too): else relative. */
  inline bool git_absolute_(const std::string & path) noexcept {
#ifdef _WIN32
    if (path.size() > 2 && path[1] == ':') {
      return true;
    }
#endif
    return !path.empty() && GIT_SEPARATORS.find(path[0]) != std::string_view::npos;
  }

  /** The environment git finds its config by, as the caller's thread sees it. */
  struct GitEnv {
    std::string home;
    std::string xdgConfigHome;
    std::string configGlobal;
    bool hasConfigGlobal = false;  // GIT_CONFIG_GLOBAL set (empty: no global config)
    std::string path;  // PATH: the git whose system files are read (git_system_files_)
    std::string developerDir;  // DEVELOPER_DIR
    std::string ceilings;  // GIT_CEILING_DIRECTORIES (git_ceiling_)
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
    char buf[PATH_MAX];
    static constexpr std::string_view BIN = "/bin/git";
    if (found.empty() || ::realpath(found.c_str(), buf) == nullptr) {
      return dirs;
    }
    std::string prefix = buf;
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

  /** Files read, each with its stamp as read, in reading order. */
  using GitStampedFiles = std::vector<std::pair<std::string, GitFileStamp>>;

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
    bool sparseCheckout = false;  // core.sparseCheckout
    bool sparseExpectsFiles = false;  // sparse.expectFilesOutsideOfPatterns
  };

  /** The file core.excludesFile or core.attributesFile names (`value` as written, null when unset) for the tree at
   *  `top`: a relative path is `top`'s, a tilde alone before the `/` the `home`. `unset` when it is unset, or missing
   *  behind git's `:(optional)` (its stamp goes to `files`: it may appear). Empty: none; nullopt: only git resolves it.
   */
  inline std::optional<std::string> git_core_file_(
    const std::string * value,
    const std::string & unset,
    const std::string & home,
    const std::string & top,
    GitStampedFiles & files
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
    if (optional && !file.empty() && !files.emplace_back(file, git_stamp_(file, false)).second.present) {
      return unset;
    }
    return file;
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
      if (text.size() == word.size() && watch_equal_n(text.data(), word.data(), word.size(), true)) {
        return true;
      }
    }
    return text.size() < 10 && text[0] != '0' && text.find_first_not_of("0123456789") == std::string_view::npos;
  }

  /** One entry of git's config as `git config --list` gives it: the key, its section and name in lower case, and the
   *  value, none for a key with no `=`. */
  using GitConfigEntry = std::pair<std::string, std::optional<std::string>>;

  /** The files a GitConfigEntries lists. */
  enum class GitConfigFiles : uint8_t {
    ALL,
    LOCAL,  // the repository's own file, with what it includes
    WORKTREE,  // LOCAL's, then config.worktree
  };

  /** Every entry of a config, for a query answering as git: the read ends where git would fail or only git can tell
   *  (GitConfigScope::refuse). */
  struct GitConfigEntries {
    std::string asked;  // the folder asked about, as the caller spells it
    std::string root;  // its realpath
    std::vector<GitConfigEntry> list;
    GitConfigFiles of = GitConfigFiles::ALL;
    bool failed = false;
    bool version1 = false;  // core.repositoryformatversion is 1
    bool needsVersion1 = false;  // an extension git takes under version 1 only
    bool unknown = false;  // an extension not read here
    bool reftable = false;  // extensions.refStorage is reftable
    bool formatOnly = false;  // asked for the repository's format alone: no entry kept, no include followed
    std::optional<bool> bare;  // core.bare in the files git opens the repository by

    /** Whether git opens a repository of this format (`versioned`: it names one), as the latest git known here does:
     *  false for an extension not read here. */
    bool opens(bool versioned) const noexcept {
      return !versioned || (this->version1 ? !this->unknown : !this->needsVersion1);
    }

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

#ifdef __APPLE__
  /** The realpath of the folder `path` leads to in one call, where realpath makes one a name; empty for anything else
   * (a file's may name another of its hard links). */
  inline std::string git_folder_path_(const std::string & path) {
    struct attrlist asked{};
    asked.bitmapcount = ATTR_BIT_MAP_COUNT;
    asked.commonattr = ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;
    struct __attribute__((packed)) {
      uint32_t size;
      fsobj_type_t type;
      attrreference_t name;
      char text[PATH_MAX];
    } got;
    if (
      ::getattrlist(path.c_str(), &asked, &got, sizeof(got), 0) != 0 || got.type != VDIR || got.name.attr_length <= 1
    ) {
      return std::string();
    }
    const char * const real = reinterpret_cast<const char *>(&got.name) + got.name.attr_dataoffset;
    return std::string(real, got.name.attr_length - 1);
  }
#endif

  /** `path`'s realpath, or empty when it does not resolve. */
  inline std::string git_realpath_(const std::string & path) {
#ifdef _WIN32
    // As Git for Windows resolves one: the final path of what it opens (links and junctions followed), `/` separated.
    std::wstring w;
    const HANDLE h = git_wide_(path, w) ? ::CreateFileW(
                                            w.c_str(),
                                            0,
                                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                            nullptr,
                                            OPEN_EXISTING,
                                            FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
                                            nullptr
                                          )
                                        : INVALID_HANDLE_VALUE;
    if (h == INVALID_HANDLE_VALUE) {
      return std::string();
    }
    std::wstring real(::GetFinalPathNameByHandleW(h, nullptr, 0, FILE_NAME_NORMALIZED), L'\0');
    const DWORD n = real.empty()
      ? 0
      : ::GetFinalPathNameByHandleW(h, &real[0], static_cast<DWORD>(real.size()), FILE_NAME_NORMALIZED);
    ::CloseHandle(h);
    if (n == 0 || n >= real.size()) {
      return std::string();
    }
    real.resize(n);
    if (real.compare(0, 8, L"\\\\?\\UNC\\") == 0) {
      real.replace(0, 8, L"\\\\");  // \\?\UNC\server\share → \\server\share
    } else if (real.compare(0, 4, L"\\\\?\\") == 0) {
      real.erase(0, 4);
    }
    const int len =
      ::WideCharToMultiByte(CP_UTF8, 0, real.data(), static_cast<int>(real.size()), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(len > 0 ? len : 0), '\0');
    if (
      len <= 0 ||
      ::WideCharToMultiByte(CP_UTF8, 0, real.data(), static_cast<int>(real.size()), &out[0], len, nullptr, nullptr) <= 0
    ) {
      return std::string();
    }
    std::replace(out.begin(), out.end(), '\\', '/');
    return out;
#else
#  ifdef __APPLE__
    if (std::string folder = git_folder_path_(path); !folder.empty()) [[likely]] {
      return folder;
    }
#  endif
    char * real = ::realpath(path.c_str(), nullptr);
    std::string out = real != nullptr ? real : "";
    ::free(real);  // NOLINT(cppcoreguidelines-no-malloc): realpath allocates with malloc
    return out;
#endif
  }

  /** The links git follows in one path (strbuf_realpath): one more than the platform's limit. */
#ifdef MAXSYMLINKS
  inline constexpr int GIT_MAX_LINKS = MAXSYMLINKS + 1;
#else
  inline constexpr int GIT_MAX_LINKS = 33;
#endif

  /** The absolute `path` with its links followed as git follows them, each name kept as written (realpath gives the one
   *  on disk where the file system folds); empty when it does not resolve. */
  inline std::string git_follow_links_(const std::string & path) {
#ifdef _WIN32
    return git_realpath_(path);
#else
    std::string out;
    std::string rest = path;
    char target[PATH_MAX];
    int links = 0;
    for (size_t start = 0; start < rest.size();) {
      const size_t end = std::min(rest.find('/', start), rest.size());
      const std::string name = rest.substr(start, end - start);
      start = end + 1;
      if (name.empty() || name == ".") {
        continue;
      }
      const size_t parent = out.size();
      if (name == "..") {
        out.resize(parent == 0 ? 0 : out.rfind('/'));
        continue;
      }
      out.append("/").append(name);
      const ssize_t len = ::readlink(out.c_str(), target, sizeof(target));
      if (len < 0) {
        if (errno != EINVAL) {
          return std::string();
        }
        continue;  // no link
      }
      if (++links > GIT_MAX_LINKS) {
        return std::string();
      }
      out.resize(target[0] == '/' ? 0 : parent);
      rest = std::string(target, static_cast<size_t>(len)) + (start < rest.size() ? "/" + rest.substr(start) : "");
      start = 0;
    }
    return out;
#endif
  }

  /** Whether `path` is a folder, links followed. */
  inline bool git_is_folder_(const std::string & path) {
#ifdef _WIN32
    std::wstring w;
    const DWORD kind = git_wide_(path, w) ? ::GetFileAttributesW(w.c_str()) : INVALID_FILE_ATTRIBUTES;
    return kind != INVALID_FILE_ATTRIBUTES && (kind & FILE_ATTRIBUTE_DIRECTORY) != 0;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
#endif
  }

  /** The realpath of the folder `path` leads to, or empty when there is none. */
  inline std::string git_real_folder_(const std::string & path) {
    const std::string real = git_realpath_(path);
    return git_is_folder_(real) ? real : std::string();
  }

  /** The length of the ceiling folder `variable` (GIT_CEILING_DIRECTORIES) sets above `root`, as `root` spells it: a
   *  .git at or above it is not found from there. 0: none. As git's setup: the nearest entry above the real path of the
   *  folder git starts in, compared byte for byte. */
  inline size_t git_ceiling_(const std::string & root, const std::string & variable) {
    if (variable.empty()) [[likely]] {
      return 0;
    }
#ifdef _WIN32
    static constexpr char SEPARATOR = ';';
#else
    static constexpr char SEPARATOR = ':';
#endif
    const std::string real = git_real_folder_(root);
    size_t ceiling = 0;
    bool resolved = true;  // up to the first empty entry
    for (size_t start = 0; start <= variable.size();) {
      const size_t end = std::min(variable.find(SEPARATOR, start), variable.size());
      std::string entry = variable.substr(start, end - start);
      start = end + 1;
      resolved = resolved && !entry.empty();
      if (!git_absolute_(entry)) {
        continue;
      }
      if (resolved) {
        entry = git_follow_links_(entry);
      }
      if (entry.ends_with('/')) {
        entry.pop_back();
      }
      if (
        entry.size() > ceiling && entry.size() + 1 < real.size() && real[entry.size()] == '/' && real.starts_with(entry)
      ) {
        ceiling = entry.size();
      }
    }
    if (ceiling == 0 || real == root) {
      return ceiling;
    }
    // The spelled folders lead to other lengths: the nearest one leading to the ceiling or above it.
    for (size_t len = root.rfind('/'); len != std::string::npos && len != 0; len = root.rfind('/', len - 1)) {
      const std::string above = git_realpath_(root.substr(0, len));
      if (above.size() <= ceiling && watch_root_covers(above, real)) {
        return len;
      }
    }
    return 0;
  }

  /** git-config(1)'s `gitdir:` (`fold`: `gitdir/i:`) condition, as git's include_by_gitdir: a leading tilde the home's
   *  realpath, a leading dot the config file's folder, a relative pattern any folder's, a trailing `/` everything under
   *  it, matched against the git directory's realpath, then its absolute spelling. */
  inline bool git_include_by_gitdir_(
    std::string pattern, bool fold, const std::string & configPath, const GitConfigScope & scope
  ) {
    if (pattern.starts_with("~/")) {
      if (scope.home.empty()) {
        return false;
      }
      const std::string home = git_realpath_(scope.home);
      if (home.empty() && scope.refuse()) {
        return false;
      }
      pattern.replace(0, 1, home.empty() ? scope.home : home);
    } else if ((pattern.starts_with('~') || pattern.starts_with("%(prefix)/")) && scope.refuse()) {
      return false;
    }
    size_t prefix = 0;  // matched literally: a `./` folder's own spelling holds no wildcard
    if (pattern.size() >= 2 && pattern[0] == '.' && GIT_SEPARATORS.find(pattern[1]) != std::string_view::npos) {
      const std::string real = git_realpath_(configPath);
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
    if (matches(git_realpath_(scope.gitDir))) {
      return true;
    }
    // The folder a `.git` file names (`.git/worktrees/x`, `.git/modules/x`) git spells by its realpath only.
    const bool spelled = scope.gitDir.ends_with("/.git") && matches(scope.gitDir);
    if (scope.entries == nullptr) {
      return spelled;
    }
    // Git has the top's spelling from PWD, which the process that asks need not share.
    if (spelled || (scope.gitDir == scope.entries->root + "/.git" && matches(scope.entries->asked + "/.git"))) {
      scope.refuse();
    }
    return false;
  }

  /** git-config(1)'s `onbranch:` condition, as git's include_by_branch: HEAD's branch (none detached), a trailing `/`
   *  every branch under it. HEAD, read from the git directory, goes to `files`: a checkout reads the config again. */
  inline bool git_include_by_branch_(std::string pattern, GitStampedFiles & files, const GitConfigScope & scope) {
    if (scope.gitDir.empty()) {
      return false;
    }
    constexpr std::string_view blank = " \t\n\r";
    constexpr std::string_view heads = "refs/heads/";
    const std::string head = scope.gitDir + "/HEAD";
    if (scope.entries != nullptr && !git_stamp_(head, true).present) {
      scope.refuse();  // a symlink: git reads the branch from its target's name
      return false;
    }
    std::string text;
    if (
      !git_read_file_(head, text, false, &files.emplace_back(head, GitFileStamp()).second) || !text.starts_with("ref:")
    ) {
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
      if (git_exists_(loose) && (!git_read_file_(loose, text, true) || !git_is_oid_(text))) {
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

  /** Whether an `includeIf` section's condition holds for `scope` (an unknown condition never does); a file it reads
   *  goes to `files`. */
  inline bool git_include_condition_(
    const std::string & condition, const std::string & configPath, GitStampedFiles & files, GitConfigScope & scope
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
      return git_include_by_branch_(condition.substr(9), files, scope);
    }
    if (condition.starts_with("gitdir:")) {
      return git_include_by_gitdir_(condition.substr(7), false, configPath, scope);
    }
    if (condition.starts_with("gitdir/i:")) {
      return git_include_by_gitdir_(condition.substr(9), true, configPath, scope);
    }
    scope.refuse();  // a later git may know it
    return false;
  }

  /** Whether git goes on without the config file at `path`, which no read gave: none is there, it is the null device,
   *  or it is `userFile`, one of the user's own, and not theirs to read. */
  inline bool git_config_skipped_(const std::string & path, bool userFile) {
#ifdef _WIN32
    (void)userFile;
    return !git_exists_(path);
#else
    return (::access(path.c_str(), R_OK) != 0 &&
            (errno == ENOENT || errno == ENOTDIR || (userFile && errno == EACCES))) ||
      git_realpath_(path) == "/dev/null";
#endif
  }

  /** What git opens the repository by a config file for: its format, the work tree's place, or nothing. */
  enum class GitConfigRole : uint8_t {
    OTHER,
    REPOSITORY,  // the common directory's config
    WORKTREE,  // config.worktree
  };

  /** Reads the GitConfig fields from a config file into `config` in git-config(1)'s syntax, each included file read
   * where its include stands; a file it cannot read sets nothing, a line git refuses what it can (`scope.entries`: both
   * end the read). extensions.* only from the repository's own file. Each file read goes to `files`. */
  inline void git_config_read_(
    const std::string & path,
    GitConfig & config,
    GitStampedFiles & files,
    GitConfigScope & scope,
    GitConfigRole role = GitConfigRole::OTHER,
    int depth = 0
  ) {
    std::string text;
    if (!git_read_file_(path, text, false, &files.emplace_back(path, GitFileStamp()).second)) {
      if (scope.entries != nullptr && !git_config_skipped_(path, scope.userFile && depth == 0)) {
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
    bool listed = scope.entries != nullptr && !scope.entries->formatOnly;  // the section's entries go to `entries`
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
        if (listed && scope.entries->formatOnly && section != Section::CORE) {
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
          config.checkStatMinimal = value == "minimal";
        } else if (section == Section::CORE && key == "symlinks") {
          config.symlinks = git_config_bool_(value, bare);
        } else if (section == Section::CORE && key == "autocrlf") {
          config.autocrlf = static_cast<int8_t>(value == "input" || git_config_bool_(value, bare) ? 1 : 0);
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
          git_include_condition_(condition, path, files, scope);  // git asks it, reading every URL, whatever the key
        } else if (
          (section == Section::INCLUDE || section == Section::INCLUDE_IF) && key == "path" &&
          (scope.entries != nullptr || (!value.empty() && depth < GIT_CONFIG_MAX_INCLUDE_DEPTH)) &&
          (section == Section::INCLUDE || git_include_condition_(condition, path, files, scope))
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
            git_config_read_(included, config, files, scope, GitConfigRole::OTHER, depth + 1);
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

  /** The git directory at `path` (the file a linked work tree or a submodule has there names it) and the common
   *  directory its commondir names, else itself; the files read go to `files`, `path` first. */
  inline void git_dirs_at_(
    const std::string & path, GitStampedFiles & files, std::string & gitDir, std::string & commonDir
  ) {
    gitDir = path;
    std::string text;
    GitFileStamp & stamp = files.emplace_back(gitDir, GitFileStamp()).second;
    // A folder nearly always, which a stat tells in a fraction of an open's time
    if (!git_is_folder_(gitDir) && git_read_file_(gitDir, text, false, &stamp) && text.starts_with("gitdir: ")) {
      std::string named = text.substr(8);
      while (!named.empty() && (named.back() == '\n' || named.back() == '\r' || named.back() == ' ')) {
        named.pop_back();
      }
      gitDir = git_absolute_(named) ? named : path.substr(0, path.rfind('/') + 1) + named;
    }
    commonDir = gitDir;
    const std::string common = gitDir + "/commondir";
    if (git_read_file_(common, text, false, &files.emplace_back(common, GitFileStamp()).second)) {
      while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) {
        text.pop_back();
      }
      if (!text.empty()) {
        commonDir = git_absolute_(text) ? text : gitDir + "/" + text;
      }
    }
  }

  /** git_dirs_at_ for a work tree's top. */
  inline void git_top_dirs_(
    const std::string & top, GitStampedFiles & files, std::string & gitDir, std::string & commonDir
  ) {
    git_dirs_at_(top + "/.git", files, gitDir, commonDir);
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
   *  extensions.worktreeConfig; the files read go to `files`. */
  inline void git_read_configs_once_(
    const GitEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitStampedFiles & files,
    GitConfigScope & scope,
    const std::string & gitDir,
    const std::string & commonDir
  ) {
    if (scope.entries != nullptr && scope.entries->of != GitConfigFiles::ALL) {
      GitConfigEntries & entries = *scope.entries;
      const size_t own = files.size();
      git_config_read_(commonDir + "/config", config, files, scope, GitConfigRole::REPOSITORY);
      if (!files[own].second.present) {
        entries.failed = true;
      }
      if (config.worktreeConfig && !entries.failed) {
        const size_t listedSize = entries.list.size();
        const size_t urlCount = scope.collectUrls == nullptr ? 0 : scope.collectUrls->size();
        git_config_read_(gitDir + "/config.worktree", config, files, scope, GitConfigRole::WORKTREE);
        if (entries.of != GitConfigFiles::WORKTREE) {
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
      git_config_read_(file, config, files, scope);
    }
    scope.userFile = true;
    if (env.hasConfigGlobal) {
      if (!env.configGlobal.empty()) {
        git_config_read_(env.configGlobal, config, files, scope);
      }
    } else {
      if (!xdgGit.empty()) {
        git_config_read_(xdgGit + "/config", config, files, scope);
      }
      if (!env.home.empty()) {
        git_config_read_(env.home + "/.gitconfig", config, files, scope);
      }
    }
    scope.userFile = false;
    git_config_read_(commonDir + "/config", config, files, scope, GitConfigRole::REPOSITORY);
    if (config.worktreeConfig) {
      git_config_read_(gitDir + "/config.worktree", config, files, scope, GitConfigRole::WORKTREE);
    }
  }

  /** A top's config as git reads it (git_read_configs_once_), a hasconfig:remote.*.url condition met by every remote
   *  URL of the config first; the files read go to `files`, every entry to `entries` when given. */
  inline void git_read_configs_(
    const GitEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitStampedFiles & files,
    const std::string & gitDir,
    const std::string & commonDir,
    GitConfigEntries * entries = nullptr
  ) {
    GitConfigScope scope{.home = env.home, .gitDir = gitDir, .commonDir = commonDir, .entries = entries};
    const size_t mark = files.size();
    git_read_configs_once_(env, system, xdgGit, config, files, scope, gitDir, commonDir);
    if (scope.wantsUrls) [[unlikely]] {
      // As git, every remote URL of the config first, then the config again.
      std::vector<std::string> urls;
      GitConfig unused;
      GitStampedFiles collected;  // a file holding a URL is one the second read stamps: git refuses one elsewhere
      GitConfigScope collect{.home = env.home, .gitDir = gitDir, .commonDir = commonDir, .collectUrls = &urls};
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
      files.resize(mark);
      config = GitConfig();
      scope.remoteUrls = &urls;
      git_read_configs_once_(env, system, xdgGit, config, files, scope, gitDir, commonDir);
    }
  }

  /** The work trees holding `roots`, sorted: each root's innermost folder with a `.git` (the root itself included,
   *  `/` never, nor a folder at or above the root's ceiling in `ceilings`: git_ceiling_), one per work tree. */
  inline std::vector<std::string> git_work_tree_tops(
    const std::vector<std::string> & roots, const std::string & ceilings = std::string()
  ) {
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
      if (top.size() > git_ceiling_(root, ceilings)) {
        tops.insert(top);
      }
    }
    return {tops.begin(), tops.end()};
  }

  /** The git ignore files read, each parsed when first needed and again once a change is seen (or at `clear`): per
   *  folder whether it is a top and its `.gitignore`; per top its info/exclude, core.excludesFile and core.ignoreCase.
   * One mutex guards every access (walk threads, the FSEvents queue and the loop thread share it). */
  class GitIgnoreCache : NonCopyable {
   public:
    /** `root`: the one folder git is started in, whose ceiling the queries keep to; empty: GIT_CEILING_DIRECTORIES
     *  is not followed. */
    explicit GitIgnoreCache(GitEnv env, std::string root = std::string()) :
      env_(std::move(env)),
      root_(std::move(root)),
      xdgGit_(git_xdg_dir_(this->env_)),
      defaultExcludes_(this->xdgGit_.empty() ? std::string() : this->xdgGit_ + "/ignore") {}

    /** This cache's contents among every cache's the process made, never reused: new at each `forget`, so a
     *  per-thread memo of its frames keys on it. */
    uint64_t id() const noexcept { return this->id_.load(std::memory_order_acquire); }

    /** Forget `folder`'s `.gitignore`, read again when next needed: it changed on disk. Frames already handed out
     *  keep the old rules. */
    void forget(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        it->second.gitignoreRead = false;
        it->second.gitignore = nullptr;
      }
      this->id_.store(nextId_(), std::memory_order_release);
    }

    /** `folder` was seen holding `.git` or not (an event's stat, a listing): whether that starts or ends a work tree
     *  there, as this cache knew it; `flipped`, whether the cache held the other state. */
    bool topSeen(const std::string & folder, bool hasGit, bool * flipped = nullptr) {
      const std::scoped_lock lk(this->mu_);
      if (flipped != nullptr) {
        *flipped = false;
      }
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        const int8_t was = it->second.isTop;
        const bool moved = this->setTop_(it->second, folder, hasGit);  // a flip it notes
        if (flipped != nullptr) {
          *flipped = was >= 0 && it->second.isTop != was;
        }
        return moved;
      }
      if (hasGit) {
        // Unknown: no frames were read through it, and any walk listing it saw no `.git`.
        this->setTop_(this->folders_[folder], folder, true);
        if (folder != "/") {
          this->noteMoved_(folder);
        }
      }
      return hasGit;
    }

    /** Whether a work tree's top came or went, or a backend first saw one, since takeMovedTops: one load on every batch
     * a backend hands. */
    bool topsMoved() const noexcept { return this->topsMoved_.load(std::memory_order_acquire); }

    /** A folder whose `.git` came or went (setTop_), with the tops below it now: the files between moved work tree. */
    struct MovedTop {
      std::string below;  // the folder's path with a trailing `/`
      std::vector<std::string> deeper;  // the tops under it, each with a trailing `/`
    };

    /** A backend's baseline runs, `before` the tree roots it watched until then (empty at its start), or has returned
     *  (null): a top coming or going meanwhile moves only the files of those roots (noteMoved_), none newly watched. */
    void baselining(std::shared_ptr<const std::vector<std::string>> before) {
      const std::scoped_lock lk(this->mu_);
      this->baselineBefore_ = std::move(before);
    }

    /** The folders whose `.git` came or went since the last call, and those first seen holding one since the baseline
     *  (noteFound_), each walked before without it or new: an update folds into a new file's create. */
    std::vector<MovedTop> takeMovedTops() {
      std::vector<MovedTop> moved;
      const std::scoped_lock lk(this->mu_);
      this->topsMoved_.store(false, std::memory_order_relaxed);
      for (std::string & folder : this->foundTops_) {
        if (std::ranges::find(this->movedTops_, folder) == this->movedTops_.end()) {
          this->movedTops_.push_back(std::move(folder));
        }
      }
      this->foundTops_.clear();
      for (const std::string & folder : this->movedTops_) {
        MovedTop & top = moved.emplace_back();
        top.below = watch_below_prefix(folder);
        for (auto it = this->tops_.upper_bound(top.below); it != this->tops_.end() && it->starts_with(top.below);
             ++it) {
          top.deeper.push_back(watch_below_prefix(*it));
        }
      }
      this->movedTops_.clear();
      return moved;
    }

    /** Each known top at or below `start` checked on disk, before a walk from there: a `.git` removed shows in no
     *  listing that consults this cache. */
    void checkTopsFrom(const std::string & start) {
      std::vector<std::string> tops;
      std::string below = start;
      if (below.empty() || below.back() != '/') {
        below.push_back('/');
      }
      {
        const std::scoped_lock lk(this->mu_);
        if (below.size() != start.size() && this->tops_.contains(start)) {
          tops.push_back(start);
        }
        // In byte order `a/b-c` lies between `a/b` and `a/b/x`: the folders below follow `a/b/` itself.
        for (auto it = this->tops_.lower_bound(below); it != this->tops_.end() && it->starts_with(below); ++it) {
          tops.push_back(*it);
        }
      }
      for (const std::string & top : tops) {
        if (!git_exists_(top + "/.git")) [[unlikely]] {
          this->topSeen(top, false);
        }
      }
    }

    /** A walk listed `folder` and saw whether it holds `.git` and `.gitignore` by name (no syscall more; the read
     *  decides whether that `.gitignore` counts): `frames`, its parent's, become those judging its entries (a top's
     *  start anew). False when they stay as they were. */
    bool listed(const std::string & folder, bool hasGit, bool hasGitignore, std::vector<GitFrame> & frames) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[folder];
      if (state.isTop < 0 && hasGit && folder != "/") [[unlikely]] {
        this->noteFound_(folder);  // a walk notes no folder outside git's reach: one listed before without `.git` too
      }
      this->setTop_(state, folder, hasGit);
      if (!state.gitignoreRead) {
        state.gitignoreRead = true;
        state.gitignore = hasGitignore ? readRules_(folder + "/.gitignore", true, state.gitignoreStamp) : nullptr;
        if (!hasGitignore) {
          state.gitignoreStamp = GitFileStamp();  // as the listing showed it
        }
      }
      const bool top = state.isTop == 1;
      if (top) {
        frames.clear();
        this->pushTop_(folder, state, frames);
      }
      if (state.gitignore && !frames.empty()) {
        frames.push_back(
          GitFrame{
            .rules = state.gitignore,
            .base = static_cast<uint32_t>(folder.size() + 1),
            .top = frames.back().top,
            .fold = frames.back().fold,
          }
        );
        return true;
      }
      return top;
    }

    /** Takes work tree `top`'s config as its caller read it, before any query under it, so that it is read once; false
     *  where only git resolves its core.excludesFile (no rule is then read from it). */
    bool takeTop(const std::string & top, const std::string & commonDir, const GitConfig & config) {
      const std::scoped_lock lk(this->mu_);
      Folder & state = this->folders_[top];
      this->setTop_(state, top, true, true);
      state.topRead = true;
      readExclude_(commonDir, state);
      const bool told = this->takeConfig_(top, config, state.config, state.topFiles);
      this->readExcludesFile_(state);
      return told;
    }

    /** The frames judging the entries of `folder`, its own `.gitignore` included: its innermost work tree's only,
     *  as a walk reaching it from its root needs them. */
    void folderFrames(const std::string & folder, std::vector<GitFrame> & out) {
      out.clear();
      const std::scoped_lock lk(this->mu_);
      this->chainLocked_(folder.c_str(), folder.size(), folder.size(), out);
    }

    /** IgnoreSet::prunedBelow with the git frames read as it descends from `path[0, fromLen)` (`out` gets them, each
     *  tagged with its own work tree): a folder's `.git` and `.gitignore` are read only once every folder above it is
     *  kept, so nothing under an ignored folder is read or cached. */
    bool prunedBelow(
      const IgnoreSet & ign,
      const char * path,
      size_t len,
      size_t fromLen,
      const uint32_t * bases,
      size_t n,
      bool isDir,
      std::vector<GitFrame> & out
    ) {
      out.clear();
      std::string folder;
      const std::scoped_lock lk(this->mu_);
      if (fromLen > 1) {
        this->chainLocked_(path, fromLen, fromLen, out);  // the frames judging the start's entries
      }
      for (size_t i = fromLen + 1; i <= len; ++i) {
        if (i != len && path[i] != '/') {
          continue;
        }
        if (ign.ruledAt(path, i, len, bases, n, out.data(), out.size(), isDir, folder)) {
          return true;
        }
        if (i == len) {
          break;
        }
        // Kept: the frames it adds for what is below it, as chainLocked_ pushes them.
        folder.assign(path, i);
        Folder & state = this->folderLocked_(folder);
        if (state.isTop == 1) {
          this->pushTop_(folder, state, out);
        } else if (out.empty()) {
          continue;  // above every work tree on this path
        }
        if (state.gitignore) {
          out.push_back(
            GitFrame{
              .rules = state.gitignore,
              .base = static_cast<uint32_t>(i + 1),
              .top = out.back().top,
              .fold = out.back().fold,
            }
          );
        }
      }
      return false;
    }

    /** A walk judged `folder`'s `.gitignore` ignored: no event reports it, so checkRuleFiles checks it. */
    void noteGitignoreUnwatched(const std::string & folder) {
      const std::scoped_lock lk(this->mu_);
      this->unwatchedGitignores_.insert(folder);
    }

    /** The rule files no tree event reaches, checked on disk: each root's parents up to its top, ignored
     *  `.gitignore` files, each top's git-dir and config files, the excludes files. A changed one's rules are
     *  read again when next needed; the folders it judged go to `governed`. Whether any changed. */
    bool checkRuleFiles(const std::vector<std::string> & treeRoots, std::vector<std::string> & governed) {
      enum class Kind : uint8_t { GITIGNORE, GIT, TOP, EXCLUDES };
      struct Check {
        std::string path;
        std::string folder;  // Kind::GITIGNORE and Kind::GIT: the parent folder; Kind::TOP: the top
        GitFileStamp was;  // Kind::GIT: present when a top
        Kind kind;
      };
      std::vector<Check> checks;
      {
        const std::scoped_lock lk(this->mu_);
        // Every root's, a nested one's too: its parents in an outer tree may be ignored there, unwatched.
        std::unordered_set<std::string> seen;
        for (const std::string & root : treeRoots) {
          for (size_t up = root.rfind('/'); up != std::string::npos && up != 0; up = root.rfind('/', up - 1)) {
            const std::string folder(root, 0, up);
            const auto it = this->folders_.find(folder);
            if (it == this->folders_.end()) {
              continue;
            }
            if (!seen.insert(folder).second) {
              break;  // another root's parents from here up
            }
            const Folder & state = it->second;
            if (state.gitignoreRead) {
              checks.push_back(
                Check{
                  .path = folder + "/.gitignore",
                  .folder = folder,
                  .was = state.gitignoreStamp,
                  .kind = Kind::GITIGNORE,
                }
              );
            }
            if (state.isTop >= 0) {
              GitFileStamp top;
              top.present = state.isTop == 1;
              checks.push_back(Check{.path = folder + "/.git", .folder = folder, .was = top, .kind = Kind::GIT});
            }
            if (state.isTop == 1) {
              break;  // the innermost top: no folder above it judges the root
            }
          }
        }
        for (const std::string & folder : this->unwatchedGitignores_) {
          const Folder & state = this->folders_[folder];
          if (state.gitignoreRead) {
            checks.push_back(
              Check{
                .path = folder + "/.gitignore",
                .folder = folder,
                .was = state.gitignoreStamp,
                .kind = Kind::GITIGNORE,
              }
            );
          }
        }
        for (const std::string & top : this->tops_) {
          const Folder & state = this->folders_[top];
          for (const auto & file : state.topFiles) {
            checks.push_back(Check{.path = file.first, .folder = top, .was = file.second, .kind = Kind::TOP});
          }
        }
        for (const auto & kv : this->excludesFiles_) {
          checks.push_back(
            Check{.path = kv.first, .folder = std::string(), .was = kv.second.stamp, .kind = Kind::EXCLUDES}
          );
        }
      }
      std::vector<const Check *> changed;
      for (const Check & check : checks) {
        GitFileStamp now;
        if (check.kind == Kind::GIT) {
          now.present = git_exists_(check.path);
        } else {
          now = git_stamp_(check.path, check.kind == Kind::GITIGNORE);
        }
        if (now != check.was) [[unlikely]] {
          changed.push_back(&check);
        }
      }
      if (changed.empty()) [[likely]] {
        return false;
      }
      const std::scoped_lock lk(this->mu_);
      // Each change is applied only if what it compared is still what the cache holds: a read meanwhile is newer.
      bool any = false;
      for (const Check * check : changed) {
        if (check->kind == Kind::EXCLUDES) {
          const auto it = this->excludesFiles_.find(check->path);
          if (it != this->excludesFiles_.end() && it->second.stamp == check->was) {
            this->excludesFiles_.erase(it);
            for (const std::string & top : this->tops_) {
              Folder & state = this->folders_[top];
              if (state.topRead && state.config.excludesPath == check->path) {
                resetTop_(state);
                governed.push_back(top);
                any = true;
              }
            }
          }
          continue;
        }
        const auto it = this->folders_.find(check->folder);
        if (it == this->folders_.end()) {
          continue;
        }
        Folder & state = it->second;
        if (check->kind == Kind::GITIGNORE) {
          if (!state.gitignoreRead || state.gitignoreStamp != check->was) {
            continue;
          }
          state.gitignoreRead = false;
          state.gitignore = nullptr;
        } else if (check->kind == Kind::GIT) {
          if ((state.isTop == 1) != check->was.present) {
            continue;
          }
          this->setTop_(state, check->folder, !check->was.present);
        } else {
          if (std::ranges::none_of(state.topFiles, [check](const auto & file) {
                return file.first == check->path && file.second == check->was;
              })) {
            continue;
          }
          // Git writes its config for much (a branch's upstream, a remote): what the watcher reads may be the same.
          GitStampedFiles fresh;
          std::string gitDir;
          std::string commonDir;
          git_top_dirs_(check->folder, fresh, gitDir, commonDir);
          if (
            this->topConfig_(check->folder, gitDir, commonDir, fresh) == state.config &&
            restamp_(state.topFiles, fresh, check->path)
          ) {
            continue;
          }
          resetTop_(state);
        }
        governed.push_back(check->folder);
        any = true;
      }
      if (any) {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return any;
    }

    /** Forget every file read, each read again when next needed. Only on a cache no
     *  watcher shares: the frames a watcher's walks memoize stay keyed to its id. */
    void clear() {
      const std::scoped_lock lk(this->mu_);
      this->folders_.clear();
      this->tops_.clear();
      this->unwatchedGitignores_.clear();
      this->excludesFiles_.clear();
      this->ceiling_.reset();
    }

   private:
    /** What a top's config gives the watcher: equal ones judge alike. */
    struct TopConfig {
      bool ignoreCase = false;  // core.ignoreCase
      bool worktreeConfig = false;  // config.worktree read
      std::string excludesPath;  // core.excludesFile resolved (excludesFiles_); empty: none

      bool operator==(const TopConfig & other) const {
        return this->ignoreCase == other.ignoreCase && this->worktreeConfig == other.worktreeConfig &&
          this->excludesPath == other.excludesPath;
      }
    };

    struct Folder {
      int8_t isTop = -1;  // -1 not known yet
      bool topUnseen = false;  // a top only a lookup's stat found: the backends' walks judged it no top
      bool gitignoreRead = false;
      bool topRead = false;
      GitFileStamp gitignoreStamp;  // the `.gitignore` as read
      std::shared_ptr<const IgnoreRules> gitignore;  // null: none
      std::shared_ptr<const IgnoreRules> exclude;  // a top's info/exclude; null: none
      std::shared_ptr<const IgnoreRules> excludesFile;  // a top's core.excludesFile; null: none
      TopConfig config;  // a top's
      GitStampedFiles topFiles;  // the files a top's git directory gave: `.git`, commondir, info/exclude, config...
    };

    struct ExcludesFile {
      std::shared_ptr<const IgnoreRules> rules;
      GitFileStamp stamp;
    };

    /** The one writer of `isTop`: a change resets what the top's git directory gave and renews `id()`. Whether the
     *  backends' view changed: a known state, or a top a lookup (`lazy`) found before any backend saw it. */
    bool setTop_(Folder & state, const std::string & folder, bool top, bool lazy = false) {
      top = top && folder != "/";  // `/` is never a work tree's top, as for git_work_tree_tops
      const int8_t was = state.isTop;
      const bool unseen = state.topUnseen;
      state.topUnseen = lazy && top;
      if (was == (top ? 1 : 0)) [[likely]] {
        if (unseen && !lazy) [[unlikely]] {
          this->noteFound_(folder);  // the backends' first sighting of a top a lookup found: new to them
        }
        return unseen;
      }
      state.isTop = top ? 1 : 0;
      if (top) {
        this->tops_.insert(folder);
      } else if (was == 1) {
        this->tops_.erase(folder);
      }
      if (was < 0) {
        return false;  // a first sighting: listed tells a walk's (noteFound_); a lookup's cannot tell its age
      }
      resetTop_(state);
      this->id_.store(nextId_(), std::memory_order_release);
      this->noteMoved_(folder);
      return true;
    }

    /** `folder` was first seen holding `.git` by a backend: a move, unless new to a baseline (baselineHides_); a new
     *  folder's update folds into its files' creates. */
    void noteFound_(const std::string & folder) {
      if (this->baselineHides_(folder)) {
        return;
      }
      if (std::ranges::find(this->foundTops_, folder) == this->foundTops_.end()) {
        this->foundTops_.push_back(folder);
      }
      this->topsMoved_.store(true, std::memory_order_release);
    }

    /** `folder`'s `.git` came or went: the files under it moved work tree (takeMovedTops), whichever thread saw it.
     *  During a baseline only those under a root watched before (baselineHides_): of a top above such roots, theirs. */
    void noteMoved_(const std::string & folder) {
      if (!this->baselineHides_(folder)) [[likely]] {
        this->pushMoved_(folder);
        return;
      }
      std::string at;
      for (const std::string & watched : *this->baselineBefore_) {
        if (watched.size() <= folder.size() || !watch_root_covers(folder, watched)) {
          continue;
        }
        // Its files are `folder`'s unless a top at or below the folder below `folder` holds them (the root itself
        // included).
        bool own = false;
        for (at = watched; !own && at.size() > folder.size(); at.resize(watch_parent_folder_len(at))) {
          own = this->tops_.contains(at);
        }
        if (!own) {
          this->pushMoved_(watched);
        }
      }
    }

    void pushMoved_(const std::string & folder) {
      if (std::ranges::find(this->movedTops_, folder) == this->movedTops_.end()) {
        this->movedTops_.push_back(folder);
      }
      this->topsMoved_.store(true, std::memory_order_release);
    }

    /** A baseline runs and no root it watched before reaches `folder` (baselining). */
    bool baselineHides_(const std::string & folder) const {
      return this->baselineBefore_ && std::ranges::none_of(*this->baselineBefore_, [&](const std::string & root) {
               return watch_root_covers(root, folder);
             });
    }

    /** What a top's git directory gave, read again when next needed. */
    static void resetTop_(Folder & state) {
      state.topRead = false;
      state.config = TopConfig();
      state.exclude = nullptr;
      state.excludesFile = nullptr;
      state.topFiles.clear();
    }

    static std::shared_ptr<const IgnoreRules> readRules_(
      const std::string & file, bool noFollow, GitFileStamp & stamp
    ) {
      std::string text;
      return git_read_file_(file, text, noFollow, &stamp) ? git_parse_rules_(text) : nullptr;
    }

    /** A top's frames, lowest first: core.excludesFile, then info/exclude (pushed even when empty: it marks the
     *  folders below as in a work tree). */
    void pushTop_(const std::string & top, Folder & state, std::vector<GitFrame> & out) {
      if (!state.topRead) {
        this->readTop_(top, state);
      }
      const auto len = static_cast<uint32_t>(top.size());
      if (state.excludesFile) {
        out.push_back(
          GitFrame{.rules = state.excludesFile, .base = len + 1, .top = len, .fold = state.config.ignoreCase}
        );
      }
      out.push_back(GitFrame{.rules = state.exclude, .base = len + 1, .top = len, .fold = state.config.ignoreCase});
    }

    /** What a top's config gives (readConfigs_); the files read go to `files`. */
    TopConfig topConfig_(
      const std::string & top, const std::string & gitDir, const std::string & commonDir, GitStampedFiles & files
    ) {
      GitConfig config;
      if (!this->system_) [[unlikely]] {
        this->system_ = git_system_files_(this->env_);  // at the first top read: not the JS thread making the watcher
      }
      git_read_configs_(this->env_, *this->system_, this->xdgGit_, config, files, gitDir, commonDir);
      TopConfig topConfig;
      this->takeConfig_(top, config, topConfig, files);
      return topConfig;
    }

    /** `config`, read for `top`, as the rules need it; false where only git resolves core.excludesFile. */
    bool takeConfig_(
      const std::string & top, const GitConfig & config, TopConfig & out, GitStampedFiles & files
    ) const {
      out.ignoreCase = config.ignoreCase == 1;
      out.worktreeConfig = config.worktreeConfig;
      const std::string * excludes = config.hasExcludesFile ? &config.excludesFile : nullptr;
      const std::optional<std::string> file =
        git_core_file_(excludes, this->defaultExcludes_, this->env_.home, top, files);
      out.excludesPath = file.value_or(std::string());
      return file.has_value();
    }

    static void readExclude_(const std::string & commonDir, Folder & state) {
      const std::string exclude = commonDir + "/info/exclude";
      state.exclude = readRules_(exclude, false, state.topFiles.emplace_back(exclude, GitFileStamp()).second);
    }

    /** The excludes file a top's config names, read once for every top naming it. */
    void readExcludesFile_(Folder & state) {
      if (state.config.excludesPath.empty()) {
        return;
      }
      auto it = this->excludesFiles_.find(state.config.excludesPath);
      if (it == this->excludesFiles_.end()) {
        ExcludesFile read;
        read.rules = readRules_(state.config.excludesPath, false, read.stamp);
        it = this->excludesFiles_.emplace(state.config.excludesPath, std::move(read)).first;
      }
      state.excludesFile = it->second.rules;
    }

    /** A top's git directory read: info/exclude, its config, the excludes file it names. */
    void readTop_(const std::string & top, Folder & state) {
      state.topRead = true;
      state.topFiles.clear();
      std::string gitDir;
      std::string commonDir;
      git_top_dirs_(top, state.topFiles, gitDir, commonDir);
      readExclude_(commonDir, state);
      state.config = this->topConfig_(top, gitDir, commonDir, state.topFiles);
      this->readExcludesFile_(state);
    }

    /** `files` takes `fresh`'s stamps when it holds every file `fresh` read and `changed` is one of them (a re-read
     *  that gives what the cache holds). */
    static bool restamp_(GitStampedFiles & files, const GitStampedFiles & fresh, const std::string & changed) {
      if (std::ranges::none_of(fresh, [&changed](const auto & file) {
            return file.first == changed;
          })) {
        return false;
      }
      std::vector<GitFileStamp *> into;
      for (const auto & file : fresh) {
        const auto it = std::ranges::find_if(files, [&file](const auto & held) {
          return held.first == file.first;
        });
        if (it == files.end()) {
          return false;
        }
        into.push_back(&it->second);
      }
      for (size_t i = 0; i < fresh.size(); ++i) {
        *into[i] = fresh[i].second;
      }
      return true;
    }

    Folder & folderLocked_(const std::string & folder) {
      Folder & state = this->folders_[folder];
      if (state.isTop < 0) {
        this->setTop_(state, folder, git_exists_(folder + "/.git"), true);
      }
      if (!state.gitignoreRead) {
        state.gitignoreRead = true;
        state.gitignore = readRules_(folder + "/.gitignore", true, state.gitignoreStamp);
      }
      return state;
    }

    /** The frames of the folders down to `path[0, len)` from the innermost top at or above `path[0, stopLen)`
     *  (a nested top below it starts its own frames, tagged with its own top). */
    void chainLocked_(const char * path, size_t len, size_t stopLen, std::vector<GitFrame> & out) {
      std::vector<size_t> ends;  // the folders from `path` up to that top
      std::string folder;
      if (!this->ceiling_) [[unlikely]] {
        this->ceiling_ = this->root_.empty() ? 0 : git_ceiling_(this->root_, this->env_.ceilings);
      }
      for (size_t end = len;;) {
        folder.assign(path, end);
        ends.push_back(end);
        if (this->folderLocked_(folder).isTop == 1 && end <= stopLen) {
          break;
        }
        const size_t slash = folder.rfind('/');
        if (slash == std::string::npos || slash <= *this->ceiling_) {
          // No work tree holds the root: only the repositories nested below it have frames.
          while (!ends.empty() && this->folders_[std::string(path, ends.back())].isTop != 1) {
            ends.pop_back();
          }
          if (ends.empty()) {
            return;
          }
          break;
        }
        end = slash;
      }
      bool inTree = false;  // below a top on this path
      for (size_t k = ends.size(); k-- > 0;) {
        folder.assign(path, ends[k]);
        Folder & state = this->folders_[folder];
        if (state.isTop == 1) {
          this->pushTop_(folder, state, out);
          inTree = true;
        } else if (!inTree) {
          continue;  // above every work tree on this path
        }
        if (state.gitignore) {
          out.push_back(
            GitFrame{
              .rules = state.gitignore,
              .base = static_cast<uint32_t>(ends[k] + 1),
              .top = out.back().top,
              .fold = out.back().fold,
            }
          );
        }
      }
    }

    static uint64_t nextId_() noexcept {
      static std::atomic<uint64_t> next{1};
      return next.fetch_add(1, std::memory_order_relaxed);
    }

    std::atomic<uint64_t> id_{nextId_()};
    const GitEnv env_;
    const std::string root_;
    std::optional<size_t> ceiling_;  // under mu_: root_'s, read at the first chain
    std::optional<GitSystemFiles> system_;  // under mu_: env_'s, found at the first top read
    std::mutex mu_;
    std::unordered_map<std::string, Folder> folders_;
    std::set<std::string> tops_;  // the folders whose isTop is 1, in order: a walk's start finds those below it
    std::vector<std::string> movedTops_;  // the folders whose isTop flipped since takeMovedTops, once each
    std::vector<std::string> foundTops_;  // the tops a backend first saw since takeMovedTops, once each
    std::shared_ptr<const std::vector<std::string>> baselineBefore_;  // a baseline runs: the roots watched before
    std::atomic<bool> topsMoved_{false};  // movedTops_ or foundTops_ is not empty
    std::set<std::string> unwatchedGitignores_;  // folders whose `.gitignore` a walk judged ignored
    std::unordered_map<std::string, ExcludesFile> excludesFiles_;  // by resolved path
    const std::string xdgGit_;  // XDG git/ (else HOME's .config/git), from env_
    const std::string defaultExcludes_;  // core.excludesFile unset: XDG git/ignore
  };

  /** IgnoreSet::pathIgnored with the git frames (`frames`) read as the judging descends: none under an ignored
   *  folder. */
  inline bool watch_path_ignored(
    const IgnoreSet & ign,
    const char * path,
    size_t len,
    const uint32_t * bases,
    size_t n,
    bool isRoot,
    bool isDir,
    std::vector<GitFrame> & frames
  ) {
    frames.clear();
    if (ign.prefixMatches(path, len)) {
      return true;
    }
    if (n == 0 || isRoot || !ign.hasRules()) {
      return false;
    }
    return ign.git ? ign.git->prunedBelow(ign, path, len, bases[n - 1] - 1, bases, n, isDir, frames)
                   : ign.prunedBelow(path, len, bases[n - 1] - 1, bases, n, nullptr, 0, isDir);
  }

  /** watch_path_ignored before the path's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only
   *  pattern decides (`frames` then holds every frame judging the path). */
  inline int watch_path_ignored_any_kind(
    const IgnoreSet & ign,
    const char * path,
    size_t len,
    const uint32_t * bases,
    size_t n,
    bool isRoot,
    std::vector<GitFrame> & frames
  ) {
    const bool asFile = watch_path_ignored(ign, path, len, bases, n, isRoot, false, frames);
    if (!ign.hasDirOnly(frames.data(), frames.size())) {
      return static_cast<int>(asFile);
    }
    // A folder above it ignored is ignored for both kinds: only the path's own verdict can differ, its frames all read.
    return asFile == ign.pathIgnored(path, len, bases, n, frames.data(), frames.size(), isRoot, true)
      ? static_cast<int>(asFile)
      : -1;
  }

  /** Each `.gitignore` the events from `from` on report changed (a file's event in a tree whose root is not that
   *  file) forgotten by `git`; its folder, whose entries the old rules judged, appended to `dirs` when given. Whether
   *  any. */
  inline bool git_forget_changed(
    GitIgnoreCache & git,
    const std::vector<RawEvent> & events,
    size_t from,
    const std::vector<std::string> & treeRoots,
    std::vector<std::string> * dirs
  ) {
    static constexpr size_t NAME = sizeof("/.gitignore") - 1;
    bool any = false;
    for (size_t i = from; i < events.size(); ++i) {
      const RawEvent & event = events[i];
      const std::string & path = event.path;
      if (event.isDir || path.size() < NAME || path.compare(path.size() - NAME, NAME, "/.gitignore") != 0) [[likely]] {
        continue;
      }
      if (std::ranges::any_of(treeRoots, [&path](const std::string & root) {
            return root.size() < path.size() && watch_root_covers(root, path);
          })) {
        std::string folder(path, 0, watch_parent_folder_len(path));  // `/` keeps its slash, as the walks spell it
        git.forget(folder);
        any = true;
        if (dirs != nullptr) {
          dirs->push_back(std::move(folder));
        }
      }
    }
    return any;
  }

}  // namespace fast_fs_hash

#endif
