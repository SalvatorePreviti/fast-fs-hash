/**
 * git-config-files.h — git's config as git reads it: the files in its order, includes and conditions, the work tree's
 * git directories.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_FILES_H
#define _FAST_FS_HASH_GIT_CONFIG_FILES_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "core/includes.h"
#include "git/git-config-env.h"
#include "git/git-config-refusals.h"
#include "git/git-files.h"
#include "git/git-ref-rules-core.h"
#include "git/git-reftable-core.h"
#include "io/path-spelling.h"

#include <compare>
#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <initializer_list>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <paths.h>
#endif

#ifdef _WIN32
#  include <windows.h>
#else
#  include <climits>
#  include <fcntl.h>
#  include <pwd.h>
#  include <sys/param.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/attr.h>
#  include <sys/vnode.h>
#endif

namespace fast_fs_hash {

  /** The environment of the programs git starts, given only once a call met a file one of them must tell, or as
   *  git_blob_ids_run or git_reset_run finds one named in the config: few do, and it is the whole environment. */
  class GitProgramEnv : NonCopyable {
   public:
    /** Each `NAME=value` and a NUL; null where not given yet: the call that met a file a program must tell reports it
     *  (git_lacked_program_env_). */
    std::shared_ptr<const std::string> get() {
      const std::scoped_lock lock(this->lock_);
      return this->all_;
    }

    /** Whether none was given yet. */
    bool lacked() {
      const std::scoped_lock lock(this->lock_);
      return this->all_ == nullptr;
    }

    void give(std::string && all) {
      const std::scoped_lock lock(this->lock_);
      this->all_ = std::make_shared<const std::string>(std::move(all));
    }

   private:
    std::mutex lock_;
    std::shared_ptr<const std::string> all_;
  };

  /** What the environment makes of every pathspec: GIT_LITERAL_PATHSPECS, GIT_GLOB_PATHSPECS, GIT_NOGLOB_PATHSPECS and
   *  GIT_ICASE_PATHSPECS. */
  struct GitPathspecEnv {
    bool literal = false;
    bool glob = false;
    bool noglob = false;
    bool icase = false;
    bool refused = false;  // git fails where it reads one

    auto operator<=>(const GitPathspecEnv &) const = default;
  };

  /** What of the environment a read of the config rests on, each a part of GitSharedConfig's key: what reads the config
   *  takes this alone, so that none it reads is left out there. */
  struct GitConfigFilesEnv {
    std::string home;
    std::string xdgConfigHome;
    std::string configGlobal;
    bool hasConfigGlobal = false;  // GIT_CONFIG_GLOBAL set (empty: no global config)
    std::optional<std::string> path;  // PATH: the git whose system files are read (git_system_files_)
    std::string pathFrom;  // the folder git is started in, where PATH has a relative or an empty one; a watcher's: none
    std::string developerDir;  // DEVELOPER_DIR
    std::string configSystemFile;  // GIT_CONFIG_SYSTEM, when hasConfigSystemFile
    bool hasConfigSystemFile = false;
    bool noSystem = false;  // GIT_CONFIG_NOSYSTEM
    std::optional<bool> attrNoSystem = false;  // GIT_ATTR_NOSYSTEM; nullopt: git fails where it reads attributes
    GitConfigEnv config;  // the entries set beside the files

    auto operator<=>(const GitConfigFilesEnv &) const = default;
  };

  /** The environment git runs by, as the caller's thread sees it. */
  struct GitEnv : GitConfigFilesEnv {
    std::string pwd;  // PWD
    std::optional<std::string> configFile;  // GIT_CONFIG, which git config alone reads
    std::optional<std::string> refStorage;  // GIT_REF_STORAGE_FORMAT, else GIT_REFERENCE_BACKEND
    std::string ceilings;  // GIT_CEILING_DIRECTORIES (git_ceiling_)
    // The repository the environment names (GitRepository), each none where its variable is not set.
    std::optional<std::string> gitDir;  // GIT_DIR
    std::optional<std::string> commonDir;  // GIT_COMMON_DIR
    std::optional<std::string> workTree;  // GIT_WORK_TREE
    std::optional<std::string> indexFile;  // GIT_INDEX_FILE
    std::optional<std::string> objects;  // GIT_OBJECT_DIRECTORY
    std::string alternates;  // GIT_ALTERNATE_OBJECT_DIRECTORIES
    long sameName = 50;  // GIT_BASENAME_FACTOR: how much more alike, in percent, files paired by their name must be
    std::optional<std::string> replaceBase = "refs/replace/";  // GIT_REPLACE_REF_BASE; none: nothing is replaced
    std::optional<std::string> graftFile;  // GIT_GRAFT_FILE
    std::optional<std::string> shallowFile;  // GIT_SHALLOW_FILE
    std::optional<std::string> attrSource;  // GIT_ATTR_SOURCE: the tree the folders' attributes are read from
    GitPathspecEnv pathspecs;
    std::optional<bool> acrossFilesystem =
      false;  // GIT_DISCOVERY_ACROSS_FILESYSTEM; nullopt: where it looks for a .git
    std::string otherOwner;  // GIT_TEST_ASSUME_DIFFERENT_OWNER: every repository is another user's to git
    std::string sudoUser;  // SUDO_UID
    std::optional<std::string> timeZone;  // TZ
    std::optional<std::string> characters;  // the locale LC_ALL, LC_CTYPE or LANG names; none: they are unset or empty
    std::optional<std::string> dateNow;  // GIT_TEST_DATE_NOW: the time a date counts from
    bool submodule = false;  // of a git started in a submodule

    auto operator<=>(const GitEnv &) const = default;  // a key of GitRepositoryState
  };

  /** git's system files for a GitConfigFilesEnv (git_system_files_), each in git's order. */
  struct GitSystemFiles {
    std::vector<std::string> config;
    std::vector<std::string> attributes;
    bool unknown = false;  // GitSystemDirs::unknown
    bool attributesUnknown = false;  // git reads one this cannot find

    bool operator==(const GitSystemFiles & other) const = default;
  };

  /** Where the first `git` on PATH reads its system files: `etc`, its sysconfdir (git's Makefile: `/etc` for
   *  the `/usr` prefix, else the prefix's; Homebrew's for its Cellar); on macOS `share`, read first, Apple's developer
   *  folder's `usr/share/git-core` (`/usr/bin/git` runs DEVELOPER_DIR's, else xcode-select's). None on Windows. */
  struct GitSystemDirs {
    std::string etc;
    std::string share;
    std::string prefix;  // where that one is installed, what `%(prefix)` stands for
    bool unknown = false;  // its system files may lie elsewhere: it is a script, or another git may run in its place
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

#ifndef _WIN32
  /** Whether a folder of a PATH is relative or empty, which a program started in a folder is looked for from. */
  inline bool git_path_relative_(std::string_view path) {
    for (size_t at = 0; at < path.size() && path[at] == '/'; ++at) {
      at = path.find(':', at);
      if (at == std::string_view::npos) {
        return false;
      }
    }
    return true;
  }

  /** The first program `name` on `pathVar` as exec finds it once in the folder `from`; empty: none. With no `from` the
   *  relative and the empty folders are passed over, `relative` then set. */
  inline std::string git_on_path_(
    const std::optional<std::string> & pathVar,
    std::string_view name,
    const std::string & from,
    bool * relative = nullptr
  ) {
    const std::string path = pathVar.value_or(_PATH_DEFPATH);  // where exec looks
    for (size_t start = 0; start <= path.size();) {
      const size_t colon = std::min(path.find(':', start), path.size());
      std::string candidate = path.substr(start, colon - start);
      start = colon + 1;
      candidate.append(candidate.empty() ? "" : "/").append(name);
      if (candidate[0] != '/') {
        if (from.empty()) {
          if (relative != nullptr) {
            *relative = true;
          }
          continue;
        }
        candidate = git_path_from_(from, candidate);
      }
      struct stat st{};
      if (::stat(candidate.c_str(), &st) == 0 && S_ISREG(st.st_mode) && ::access(candidate.c_str(), X_OK) == 0) {
        return candidate;
      }
    }
    return {};
  }
#endif

#ifndef _WIN32
  /** What the program `file` runs in its place, where it is a shell script of nothing but `exec PROGRAM "$@"`; empty:
   *  it is no script; none: only a run tells. */
  inline std::optional<std::string> git_script_runs_(const std::string & file) {
    const int fd = ::open(file.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);  // a FIFO never blocks
    if (fd < 0) {
      git_note_broken_(errno);
      return std::nullopt;
    }
    char text[1024];
    struct stat st{};
    ssize_t size = ::fstat(fd, &st) == 0 && S_ISREG(st.st_mode) ? ::read(fd, text, 2) : -1;
    const bool script = size == 2 && text[0] == '#' && text[1] == '!';
    size = script ? ::read(fd, text, sizeof(text)) : size;
    git_note_broken_(size < 0 ? errno : 0);
    ::close(fd);
    if (!script || size < 0 || static_cast<size_t>(size) == sizeof(text)) {
      return script || size != 2 ? std::nullopt : std::optional(std::string());
    }
    constexpr std::string_view blank = " \t\n";  // a carriage return is the shell's last argument's
    constexpr std::string_view before = "exec ";
    constexpr std::string_view after = " \"$@\"";
    std::string_view rest(text, static_cast<size_t>(size));
    const std::string_view shell = rest.substr(0, rest.find('\n'));
    std::string runs;
    while (rest.find('\n') != std::string_view::npos) {
      rest.remove_prefix(rest.find('\n') + 1);
      std::string_view line = rest.substr(0, rest.find('\n'));
      line.remove_prefix(std::min(line.find_first_not_of(blank), line.size()));
      line = line.substr(0, line.find_last_not_of(blank) + 1);
      if (line.empty() || line[0] == '#') {
        continue;
      }
      if (!runs.empty() || !line.starts_with(before) || !line.ends_with(after)) {
        return std::nullopt;
      }
      line =
        line.substr(before.size(), line.size() - before.size() - std::min(after.size(), line.size() - before.size()));
      if (line.size() > 2 && line.front() == line.back() && (line.front() == '"' || line.front() == '\'')) {
        line = line.substr(1, line.size() - 2);
      }
      const bool plain = line.starts_with('/') && std::ranges::all_of(line, [](char byte) {
                           return (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') ||
                             (byte >= '0' && byte <= '9') ||
                             std::string_view("/._-+@").find(byte) != std::string_view::npos;
                         });
      if (!plain) {
        return std::nullopt;
      }
      runs = line;
    }
    return runs.empty() || shell.find("sh") == std::string_view::npos ? std::nullopt : std::optional(std::move(runs));
  }
#endif

  inline GitSystemDirs git_system_dirs_(const GitConfigFilesEnv & env) {
    GitSystemDirs dirs;
#ifndef _WIN32
    bool relative = false;  // a git there, which only the folder it is started from tells, would run before this one
    std::string found = git_on_path_(env.path, "git", env.pathFrom, &relative);
    if (found.empty()) {
      dirs.etc = "/etc";  // a distribution's, were there one
      dirs.unknown = relative;
      return dirs;
    }
    static constexpr std::string_view BIN = "/bin/git";
    constexpr int SCRIPTS_MAX = 5;
    std::string prefix;
    dirs.unknown = true;
    for (int scripts = 0; dirs.unknown && scripts <= SCRIPTS_MAX; ++scripts) {
      prefix = git_real_file_(found);
      std::optional<std::string> runs = git_script_runs_(prefix);
      if (!runs) {
        break;
      }
      dirs.unknown = !runs->empty();
      found = std::move(*runs);
    }
    if (!prefix.ends_with(BIN)) {
      dirs.unknown = true;
      return dirs;
    }
    dirs.unknown = dirs.unknown || relative;
    prefix.resize(prefix.size() - BIN.size());
#  ifdef __APPLE__
    std::string dev;
    if (prefix == "/usr") {
      dev = env.developerDir;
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
      dirs.prefix = dev + "/usr";
    }
#  endif
    const size_t cellar = prefix.find("/Cellar/git/");
    if (dirs.prefix.empty()) {
      dirs.prefix = cellar == std::string::npos ? prefix : prefix.substr(0, cellar) + "/opt/git";
    }
    if (cellar != std::string::npos) {
      prefix.resize(cellar);
    }
#  ifndef __APPLE__
    prefix = prefix.starts_with("/nix/store/") ? "/usr" : prefix;  // nixpkgs builds it with sysconfdir=/etc
#  endif
    dirs.etc = prefix == "/usr" ? std::string("/etc") : prefix + "/etc";
#else
    dirs.unknown = true;  // none is looked for
    (void)env;
#endif
    return dirs;
  }

  /** `env`'s system files, as git reads them (a PATH walk: called off the JS thread): Apple's developer folder's
   *  first, then GIT_CONFIG_SYSTEM in place of the sysconfdir's; none under the NOSYSTEM variables. */
  inline GitSystemFiles git_system_files_(const GitConfigFilesEnv & env) {
    GitSystemFiles files;
    const GitSystemDirs dirs =
      env.noSystem && env.attrNoSystem.value_or(true) ? GitSystemDirs() : git_system_dirs_(env);
    if (!env.noSystem) {
      files.unknown = dirs.unknown;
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
    if (!env.attrNoSystem.value_or(true)) {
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
    int version = -1;  // core.repositoryformatversion; on -1, as with none, git takes no extensions.*, bare, worktree
    bool worktreeConfig = false;  // extensions.worktreeConfig: config.worktree is read too
    bool hasExcludesFile = false;
    std::string excludesFile;  // core.excludesFile, expanded (git_expand_path_)
    bool fileMode = true;  // core.fileMode: the executable bit is compared
    bool trustCtime = true;  // core.trustctime
    bool checkStatMinimal = false;  // core.checkStat minimal: mtime seconds, size and mode only
    bool useNanosec = false;  // core.useNanosec (git 2.98): the nanoseconds of the times count too
    bool symlinks = true;  // core.symlinks
    int8_t autocrlf = -1;  // core.autocrlf: -1 unset, 0 false, 1 true or input
    bool autocrlfInput = false;  // it is input: a checkout leaves LF
    bool eolCrlf = false;  // core.eol crlf, which core.autocrlf true or input overrides
    bool precomposeUnicode = false;  // core.precomposeUnicode
    std::optional<uint64_t> bigFileThreshold = uint64_t{512}
      << 20;  // core.bigFileThreshold; none: git fails once it asks
    bool bare = false;  // core.bare in the repository's own files
    std::optional<std::string> worktree;  // core.worktree as written there
    bool sha256 = false;  // extensions.objectFormat sha256
    bool hasAttributesFile = false;
    std::string attributesFile;  // core.attributesFile, as excludesFile
    std::optional<std::string> attrTree;  // attr.tree's last value: the tree git reads the folders' attributes from
    bool commitGraph = true;  // core.commitGraph
    bool replaceRefs = true;  // core.useReplaceRefs
    bool promisor = false;  // a partial clone: an entry promises_() takes
    bool sparseCheckout = false;  // core.sparseCheckout
    bool sparseCheckoutCone = false;  // core.sparseCheckoutCone
    int maxTreeDepth = 2048;  // core.maxTreeDepth: git fails on a tree more trees below the one it starts from
    bool sparseExpectsFiles = false;  // sparse.expectFilesOutsideOfPatterns
  };

  /** What a path of the config starts with where git takes a missing file for none. */
  inline constexpr std::string_view GIT_OPTIONAL_PATH = ":(optional)";

  /** What came of git_expand_path_: UNTOLD: only git knows where it is installed; REFUSED: git fails. */
  enum class GitExpanded : uint8_t { DONE, UNTOLD, REFUSED };

  /** The home folder of the user `name`; empty: there is no such user. None on Windows, as git finds none there. */
  inline std::string git_user_home_([[maybe_unused]] const std::string & name) {
#ifndef _WIN32
    std::vector<char> buffer(1024);
    struct passwd entry{};
    struct passwd * found = nullptr;
    int error = 0;
    while ((error = ::getpwnam_r(name.c_str(), &entry, buffer.data(), buffer.size(), &found)) == ERANGE) {
      buffer.resize(buffer.size() * 2);
    }
    git_note_broken_(error);
    if (found != nullptr && found->pw_dir != nullptr) {
      return found->pw_dir;
    }
#endif
    return std::string();
  }

  /** Where the git on PATH is installed; empty where only that one can tell. */
  inline std::string git_prefix_(const GitConfigFilesEnv & env) {
    const GitSystemDirs dirs = git_system_dirs_(env);
    return dirs.unknown ? std::string() : dirs.prefix;
  }

  /** Puts a path in place of the start of a config's path that stands for one: `~` the home, `~user` that user's,
   *  `%(prefix)/` git's own. `path` is as it was unless DONE. */
  inline GitExpanded git_expand_path_(std::string & path, const GitConfigFilesEnv & env) {
    constexpr std::string_view prefix = "%(prefix)/";
    if (path.starts_with(prefix)) {
      const std::string installed = git_prefix_(env);
      if (installed.empty()) {
        return GitExpanded::UNTOLD;
      }
      path.replace(0, prefix.size() - 1, installed);
    } else if (path.starts_with('~')) {
      const size_t end = std::min(path.find('/'), path.size());
      const std::string home = end == 1 ? env.home : git_user_home_(path.substr(1, end - 1));
      if (home.empty()) {
        return GitExpanded::REFUSED;
      }
      path.replace(0, end, home);
    }
    return GitExpanded::DONE;
  }

  /** The file a pathname config (core.excludesFile, diff.orderFile; `value` as GitConfig holds it, null when unset)
   *  names for the tree at `top`: `unset` when unset or missing behind `:(optional)`, else named, a device too. Empty:
   *  none; nullopt: git fails (a stat failing), or only git resolves it (`~`, `%(prefix)/`, relative with no `top`). */
  inline std::optional<std::string> git_core_file_(
    const std::string * value, const std::string & unset, const std::string & top, GitReads & reads
  ) {
    if (value == nullptr) {
      return unset;
    }
    const bool optional = value->starts_with(GIT_OPTIONAL_PATH);
    const std::string named = value->substr(optional ? GIT_OPTIONAL_PATH.size() : 0);
    if (named.starts_with('~') || named.starts_with("%(prefix)/")) {
      return std::nullopt;  // not expanded
    }
    const bool relative = !named.empty() && !git_absolute_(named);
    if (relative && top.empty()) {
      return std::nullopt;  // from the folder git runs in
    }
    const std::string file = relative ? git_path_from_(top, named) : named;
    if (optional) {
      const GitStat stat = file.empty() ? GitStat::MISSING : reads.stat(file);
      if (stat != GitStat::THERE) {
        return stat == GitStat::MISSING ? std::optional(unset)
                                        : std::nullopt;  // git fails, as on a path through a file
      }
    }
    return file;
  }

  /** Whether a config value is `word` (lower case), which git reads in any letters. */
  inline bool git_config_is_word_(std::string_view value, std::string_view word) {
    return value.size() == word.size() && watch_equal_n(value.data(), word.data(), word.size(), true);
  }

  /** What the unit after a config's number shifts it by; -1: none git knows. */
  inline int git_config_unit_(std::string_view unit) noexcept {
    return unit.empty()                ? 0
      : git_config_is_word_(unit, "k") ? 10
      : git_config_is_word_(unit, "m") ? 20
      : git_config_is_word_(unit, "g") ? 30
                                       : -1;
  }

  /** The int a config value is, as git_parse_int reads it: in base 16 or 8 where it starts so, with a unit k, m or g or
   *  none; nullopt where git fails. */
  inline std::optional<int> git_config_int_(const std::string & value) {
    char * end = nullptr;
    errno = 0;
    const long long number = std::strtoll(value.c_str(), &end, 0);
    const int shift = git_config_unit_(end);
    if (errno == ERANGE || end == value.c_str() || shift < 0) {
      return std::nullopt;
    }
    const long long factor = 1LL << static_cast<unsigned>(shift);
    const bool fits =
      number <= std::numeric_limits<int>::max() / factor && number >= std::numeric_limits<int>::min() / factor;
    return fits ? std::optional(static_cast<int>(number * factor)) : std::nullopt;
  }

  /** The unsigned long a config value is, as git_parse_ulong reads it: git_config_int_'s forms, with no minus. */
  inline std::optional<unsigned long> git_config_ulong_(const std::string & value) {
    char * end = nullptr;
    errno = 0;
    const unsigned long long number = std::strtoull(value.c_str(), &end, 0);
    const int shift = git_config_unit_(end);
    if (errno == ERANGE || end == value.c_str() || shift < 0 || value.find('-') != std::string::npos) {
      return std::nullopt;
    }
    const bool fits = number <= std::numeric_limits<unsigned long>::max() >> static_cast<unsigned>(shift);
    return fits ? std::optional(static_cast<unsigned long>(number << static_cast<unsigned>(shift))) : std::nullopt;
  }

  /** The boolean a config value is a word for (git_parse_maybe_bool_text), an empty one for false; nullopt: none. */
  inline std::optional<bool> git_config_bool_word_(std::string_view value) {
    for (const std::string_view word : {"true", "yes", "on"}) {
      if (git_config_is_word_(value, word)) {
        return true;
      }
    }
    for (const std::string_view word : {"", "false", "no", "off"}) {
      if (git_config_is_word_(value, word)) {
        return false;
      }
    }
    return std::nullopt;
  }

  /** The boolean a config value is, by a word or a number (git_parse_maybe_bool), a bare key being true; nullopt where
   *  git fails. */
  inline std::optional<bool> git_config_truth_(const std::optional<std::string> & value) {
    if (!value) {
      return true;
    }
    const std::optional<bool> word = git_config_bool_word_(*value);
    const std::optional<int> number = word ? std::nullopt : git_config_int_(*value);
    return number ? std::optional(*number != 0) : word;
  }

  /** Whether git fails to expand `value`, a path or an `:(optional)` one. */
  inline bool git_config_refuses_path_(const std::string & value, const GitConfigFilesEnv & env) {
    std::string path = value.substr(value.starts_with(GIT_OPTIONAL_PATH) ? GIT_OPTIONAL_PATH.size() : 0);
    return git_expand_path_(path, env) == GitExpanded::REFUSED;
  }

  /** What a read of the config gives: the entries of some files, or no entry. */
  enum class GitConfigFiles : uint8_t {
    ALL,
    LOCAL,  // the repository's own file, with what it includes
    WORKTREE,  // LOCAL's, then config.worktree
    FORMAT,  // the repository's format alone, by its own two files: no entry kept, no include followed
    PROTECTED,  // ALL's but for the repository's own: what git reads before it opens one (git_protected_config)
  };

  /** Where a repository has its refs, as extensions.refStorage or GIT_REFERENCE_BACKEND says: `FORMAT[://FOLDER]`. */
  struct GitRefStorage {
    bool reftable = false;
    std::optional<std::string> folder;  // relative to the common directory; none or empty: that one

    /** Takes `text`; false where git knows no such format. */
    bool take(std::string_view text) {
      constexpr std::string_view mark = "://";
      const size_t at = text.find(mark);
      const std::string_view format = text.substr(0, at);
      this->reftable = format == "reftable";
      this->folder =
        at == std::string_view::npos ? std::nullopt : std::optional(std::string(text.substr(at + mark.size())));
      return this->reftable || format == "files";
    }
  };

  /** The path a condition matches by, as git makes it ready (config.c prepare_include_condition_pattern): a leading
   *  tilde the home's realpath, a leading dot the config file's folder, a relative one any folder's, a trailing `/`
   *  everything under it. */
  struct GitIncludePattern {
    enum class State : uint8_t { READY, NEVER, ROOTLESS };  // ROOTLESS: from the environment, which has no folder

    State state = State::NEVER;
    std::string pattern;
    size_t prefix = 0;  // matched literally: a `./` folder's own spelling holds no wildcard
    bool fold = false;

    /** Whether `text` starts with the literal part. */
    bool leads(const std::string & text) const {
      return text.size() >= this->prefix && watch_equal_n(this->pattern.data(), text.data(), this->prefix, this->fold);
    }

    bool matches(const std::string & text) const {
      return this->leads(text) &&
        watch_git_match(std::string_view(this->pattern).substr(this->prefix), text.c_str() + this->prefix, this->fold);
    }
  };

  /** Every entry of a config, for a query answering as git: `failed` where git would, or only git can tell
   *  (GitConfigScope::refuse); the read goes on past it, as far as it can. */
  struct GitConfigEntries {
    std::vector<GitConfigEntry> list;
    GitConfigFiles of = GitConfigFiles::ALL;
    bool failed = false;
    bool unread = false;  // failed for a file that did not open, which may the next time as it stands
    bool untold = false;  // failed where git may go on, with entries only it can tell
    bool foreign = false;  // failed for lines of files not the repository's own alone: `refusals` has what they may set
    bool needsVersion1 = false;  // an extension git takes under version 1 only
    bool unknown = false;  // an extension not read here
    GitRefStorage refStorage;  // extensions.refStorage
    std::optional<bool> bare;  // core.bare in the files git opens the repository by
    GitConfigRefusals refusals;  // of every entry read, `list` holding it or not
    bool entersApart = false;  // a command on the work tree reads other entries than these
    bool asksBranch = false;  // an include hangs on the branch checked out
    bool branchInTables = false;  // that was looked for in reftables
    bool own = false;  // an include hangs on what this reader alone has: its spelling of a folder, its work tree
    bool partial = false;  // the environment's entries set no value, as git refuses one of them (bareRefused)
    std::vector<GitIncludePattern> missed;  // `gitdir:` ones no spelling of this reader's meets: another's may

    /** Whether git opens a repository of this `version`, as the latest git known here does: false for an extension not
     *  read here. Below 0 it looks at no extension. */
    bool opens(int version) const noexcept {
      return version < 0 || (version == 0 && !this->needsVersion1) || (version == 1 && !this->unknown);
    }

    bool formatOnly() const noexcept { return this->of == GitConfigFiles::FORMAT; }

    /** Whether an entry sets `key`, of a `list` of every file: then the system's file, unknown or not, does not. */
    bool sets(std::string_view key) const {
      return std::ranges::find(this->list, key, &GitConfigEntry::first) != this->list.end();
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
        const std::optional<bool> truth = git_config_truth_(value);
        this->bare = truth.value_or(false);
        return truth.has_value();
      }
      if (worktreeFile) {
        return true;
      }
      if (key == "core.repositoryformatversion") {
        return value && git_config_int_(*value);
      }
      if (key == "extensions.worktreeconfig" || key == "extensions.preciousobjects") {
        return git_config_truth_(value).has_value();
      }
      const bool objects = key == "extensions.objectformat";
      if (objects || key == "extensions.refstorage") {
        this->needsVersion1 = true;
        return objects ? isOneOf({"sha1", "sha256"}) : value && this->refStorage.take(*value);
      }
      const bool noop = key == "extensions.noop-v1";
      if (noop || key == "extensions.relativeworktrees" || key == "extensions.submodulepathconfig") {
        this->needsVersion1 = true;
        return noop || git_config_truth_(value).has_value();
      }
      if (key == "extensions.objectstorage") {
        this->needsVersion1 = true;
        return isOneOf({"files", "files://"});  // git 2.98; one that names a folder is left to git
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

  /** The folders of a repository's own config files, their links followed: what every spelling of them leads to. */
  struct GitConfigDirs {
    std::string gitDir;
    std::string commonDir;
    bool linked = false;  // GitDirs::linked

    auto operator<=>(const GitConfigDirs &) const = default;
  };

  /** Where git is as it reads a repository's config. */
  struct GitConfigStart {
    bool linked = false;  // GitDirs::linked: core.bare and core.worktree of the shared config are the main work tree's
    std::string folder;  // a relative path of GitConfigFilesEnv's starts there; empty: none is one
    std::string gitDir;  // the git directory as git is given it, maybe relative; empty: by its realpath alone
    const std::string * root = nullptr;  // the folder git is started in, its links followed; null: a watcher's read
    const std::string * spelled = nullptr;  // with root: that folder as the one who starts git may spell it
    /** What git takes for the work tree by the repository's format alone, its links followed; empty: none. Asked of by
     *  a `worktree:` condition only; none: the files read follow no include. */
    std::function<std::string(GitReads &)> workTree;

    /** The spellings git makes gitDir absolute by: a command's, and one's that goes on to a work tree elsewhere. */
    struct Names {
      std::string plain;  // empty: the realpath alone
      std::string entering;  // plain, but where the command moves
      bool unsure = false;  // the two are one command's, which only git can tell
    };
    std::function<Names(GitReads &)> names;  // asks for the work tree: only where one may match

    /** Where the refs are, and how, by the repository's format. */
    struct Refs : GitRefHomes {
      bool reftable = false;
      bool sha256 = false;
    };
    std::function<Refs()> refs;  // none: in GitConfigScope's two folders
    const GitConfigDirs * dirs = nullptr;  // where the repository's own files are read; null: GitConfigScope's two

    /** The repository's format, where git took it from another folder than the common directory whose config it reads
     *  (a relative GIT_COMMON_DIR): it stands for that file's. */
    const GitConfig * format = nullptr;
    const GitConfigEntries * formatEntries = nullptr;

    /** Whether `match` takes a spelling of the git directory `given` that a `gitdir:` condition may hold by beside its
     *  realpath `real`. */
    template <typename Match>
    static bool spells(
      const GitConfigStart * start, const std::string & given, const std::string & real, const Match & match
    ) {
      const auto may = [&](const std::string & text) {
        return text != real && match(text);
      };
      if (start == nullptr || start->root == nullptr) {
        // The folder a `.git` file names (`.git/worktrees/x`, `.git/modules/x`) git spells by its realpath only.
        return given.ends_with("/.git") && may(given);
      }
      if (start->gitDir.empty()) {
        return false;
      }
      const std::string & spelled = *start->spelled;
      return may(given) || may(git_path_from_(*start->root, start->gitDir)) ||
        (!spelled.empty() && spelled != *start->root && may(git_path_from_(spelled, start->gitDir)));
    }

    /** Puts format's in place of what the common directory's own config told. */
    void takeFormat(GitConfig & config, GitConfigEntries * entries) const {
      config.version = this->format->version;
      config.worktreeConfig = this->format->worktreeConfig;
      config.sha256 = this->format->sha256;
      config.bare = this->format->bare;
      config.worktree = this->format->worktree;
      if (entries != nullptr) {
        entries->failed = entries->failed || this->formatEntries->failed;
        entries->foreign = entries->foreign && !this->formatEntries->failed;
        entries->needsVersion1 = this->formatEntries->needsVersion1;
        entries->unknown = this->formatEntries->unknown;
        entries->refStorage = this->formatEntries->refStorage;
        entries->bare = this->formatEntries->bare;
      }
    }
  };

  /** What a config is read for: the environment its paths expand by, and the git directory a gitdir condition matches.
   */
  struct GitConfigScope {
    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): a scope lives on the reader's stack only
    const GitConfigFilesEnv & env;
    const std::string & gitDir;  // absolute
    const std::string & commonDir;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    const GitConfigStart * start = nullptr;
    /** `hasconfig:remote.*.url:` matches against these, every remote URL of the config (null: not read yet). */
    const std::vector<std::string> * remoteUrls = nullptr;
    /** While the URLs are read: each one goes here, every `hasconfig:` condition taken as true, as git reads them. */
    std::vector<std::string> * collectUrls = nullptr;
    bool wantsUrls = false;  // a `hasconfig:` condition met before `remoteUrls` was read
    GitConfigEntries * entries = nullptr;  // takes every entry; null: only the GitConfig fields are asked
    bool userFile = false;  // the file is the user's own: git goes on without one it may not read
    bool inIncludeIf = false;  // where git refuses a remote's URL while it reads them all
    bool tooDeep = false;  // the includes went past git's depth: it dies, and no other is followed

    /** `path`, GitConfigFilesEnv's, as git opens it. */
    std::string at(const std::string & path) const {
      return this->start == nullptr || this->start->folder.empty() ? path : git_path_from_(this->start->folder, path);
    }

    /** The read meets what git refuses, or (`untold`) only git can tell: noted for an answer that is git's, and passed
     *  over. */
    void refuse(bool untold = false) const noexcept {
      if (this->entries != nullptr) {
        this->entries->failed = true;
        this->entries->untold = this->entries->untold || untold;
        this->entries->foreign = false;
      }
    }

    /** refuse() of a line of a file not the repository's own. */
    void refuseForeign() const noexcept {
      if (this->entries != nullptr) {
        this->entries->foreign = this->entries->foreign || !this->entries->failed;
        this->entries->failed = true;
      }
    }

    /** refuse() of a file that did not open. */
    void refuseUnread(bool untold = false) const noexcept {
      if (this->entries != nullptr) {
        this->refuse(untold);
        this->entries->unread = true;
      }
    }
  };

  inline GitIncludePattern git_include_pattern_(
    std::string pattern, bool fold, const std::string & configPath, GitReads & reads, const GitConfigScope & scope
  ) {
    if (scope.gitDir.empty()) {
      return {};  // git has opened none yet
    }
    if (pattern == "~" || pattern.starts_with("~/")) {
      if (scope.env.home.empty()) {
        return {};
      }
      const std::string home = reads.real(scope.at(scope.env.home));
      if (home.empty()) {
        scope.refuse();
      }
      pattern.replace(0, 1, home.empty() ? scope.env.home : home);
    } else if (const GitExpanded expanded = git_expand_path_(pattern, scope.env); expanded != GitExpanded::DONE) {
      if (expanded == GitExpanded::UNTOLD) {
        scope.refuse(true);
      }
      return {};
    }
    size_t prefix = 0;
    if (pattern.size() >= 2 && pattern[0] == '.' && GIT_SEPARATORS.find(pattern[1]) != std::string_view::npos) {
      if (configPath.empty()) {
        return {.state = GitIncludePattern::State::ROOTLESS};
      }
      const std::string real = reads.real(configPath);
      const size_t slash = real.find_last_of(GIT_SEPARATORS);
      if (slash == std::string::npos) {
        return {};
      }
      pattern.replace(0, 1, real, 0, slash);
      prefix = slash + 1;
    } else if (!git_absolute_(pattern)) {
      pattern.insert(0, "**/");
    }
    if (pattern.ends_with('/')) {
      pattern += "**";
    }
    return {.state = GitIncludePattern::State::READY, .pattern = std::move(pattern), .prefix = prefix, .fold = fold};
  }

  /** git-config(1)'s `gitdir:` condition, as git's include_by_gitdir: `path` matched against the git directory's
   *  realpath, then its absolute spelling (GitConfigStart::Names). */
  inline bool git_include_by_gitdir_(const GitIncludePattern & path, GitReads & reads, const GitConfigScope & scope) {
    if (path.state != GitIncludePattern::State::READY) {
      return path.state == GitIncludePattern::State::ROOTLESS;  // git says so, and goes on as if it held
    }
    const GitConfigStart * const start = scope.start;
    const std::string real =
      start != nullptr && start->dirs != nullptr ? start->dirs->gitDir : reads.real(scope.gitDir);
    if (path.matches(real)) {
      return true;
    }
    if (!path.leads(real)) {
      return false;  // the literal part is the realpath's to match, whatever the other spelling
    }
    const bool spelled = GitConfigStart::spells(start, scope.gitDir, real, [&path](const std::string & text) {
      return path.matches(text);
    });
    if (scope.entries != nullptr) {
      if (spelled) {
        scope.entries->own = true;
      } else {
        scope.entries->missed.push_back(path);
      }
    }
    if (!spelled || start == nullptr || start->root == nullptr) [[likely]] {
      return spelled;
    }
    const GitConfigStart::Names names = start->names(reads);
    const bool held = !names.plain.empty() && path.matches(names.plain);
    if (held != (!names.entering.empty() && path.matches(names.entering))) {
      if (names.unsure) {
        scope.refuse(true);
      } else if (scope.entries != nullptr) {
        scope.entries->entersApart = true;
      }
    }
    return held;
  }

  /** git-config(1)'s `worktree:` condition, which git knows since 2.56 (include_by_worktree): `path` matched against
   * the work tree's realpath alone, never without one. */
  inline bool git_include_by_worktree_(const GitIncludePattern & path, GitReads & reads, const GitConfigScope & scope) {
    const bool rootless = path.state == GitIncludePattern::State::ROOTLESS;  // as if it held, as for `gitdir:`
    if (
      (!rootless && path.state != GitIncludePattern::State::READY) || scope.start == nullptr || !scope.start->workTree
    ) {
      return false;
    }
    if (scope.entries != nullptr) {
      scope.entries->own = true;
    }
    const std::string top = scope.start->workTree(reads);
    return !top.empty() && (rootless || path.matches(top));
  }

  /** What git opens the repository by a config file for: its format, the work tree's place, or nothing. */
  enum class GitConfigRole : uint8_t {
    OTHER,
    REPOSITORY,  // the common directory's config
    WORKTREE,  // config.worktree
  };

  inline void git_config_read_(
    const std::string & path,
    GitConfig & config,
    GitReads & reads,
    GitConfigScope & scope,
    GitConfigRole role = GitConfigRole::OTHER,
    int depth = 0
  );

  /** Whether the ids of `scope`'s repository are SHA-256's, by its own config, whose read stamps the file. */
  inline bool git_sha256_(const GitConfigScope & scope) {
    if (scope.start != nullptr && scope.start->format != nullptr) [[unlikely]] {
      return scope.start->format->sha256;
    }
    GitConfig format;
    GitConfigEntries entries{.of = GitConfigFiles::FORMAT};
    GitConfigScope own{.env = scope.env, .gitDir = scope.gitDir, .commonDir = scope.commonDir, .entries = &entries};
    GitReads unused;
    git_config_read_(scope.commonDir + "/config", format, unused, own, GitConfigRole::REPOSITORY);
    return format.sha256;
  }

  /** What the loose ref in the file `path` holds; `follow`: a link is the file it leads to, for a watcher's stamps. */
  inline GitRefValue git_read_loose_(GitReads & reads, const std::string & path, size_t hexSize, bool follow) {
    // The stamps hold() checks again, as the reader below asks: the file, of a link the name it holds and the file it
    // leads to, and what stands in place of no file
    bool present = reads.file(path, !follow).present;
#ifndef _WIN32
    if (const std::string target = present || follow ? std::string() : reads.link(path); !target.empty()) {
      present = git_ref_link_(target) || reads.file(path, false).present;
    }
#endif
    if (!present) {
      reads.stat(path);
      reads.kind(path);
    }
    GitLooseFile got = git_loose_open_(path, hexSize, follow);
    return got.failed ? GitRefValue{.kind = GitRefValue::Kind::BROKEN} : std::move(got.value);
  }

  /** The branch HEAD leads to, born or not; empty: detached, another ref or a broken one. By loose refs a watcher goes
   *  no further than HEAD, the one file it reads. Where the format is not told, HEAD's file tells reftables and the ids
   *  are taken for SHA-1's: the one that then reads otherwise asks again (GitRepositoryState::read_). */
  inline std::string git_head_branch_(GitReads & reads, const GitConfigScope & scope) {
    const uint64_t broken = git_broken_reads_;
    const bool known = scope.start != nullptr && scope.start->refs;
    GitConfigStart::Refs refs =
      known ? scope.start->refs() : GitConfigStart::Refs{{scope.gitDir, scope.commonDir, scope.commonDir}};
    bool told = !refs.shared.empty();
    const auto read = [&](std::string_view name) {
      GitRefValue value;
      const bool head = name == "HEAD";
      std::string folder = refs.of(name);
      if (!refs.reftable) {
        const bool watcher = scope.start == nullptr || scope.start->root == nullptr;
        if (head || !watcher) {
          value = git_read_loose_(reads, folder + "/" + std::string(name), refs.sha256 ? 64 : 40, watcher);
        }
        if (!head || known || value.text != "refs/heads/.invalid") {
          return value;
        }
        refs.reftable = true;  // such a repository's placeholder
        refs.sha256 = git_sha256_(scope);
      }
      folder += "/reftable";
      std::string list;
      reads.read(folder + "/tables.list", list);
      GitRefStack stack;
      told = told && stack.open(folder, refs.sha256 ? 32 : 20) && stack.read(name, value);
      return value;
    };
    const GitResolvedRef ref = told ? git_follow_ref_(read("HEAD"), read) : GitResolvedRef();
    told = told && broken == git_broken_reads_;
    if (!told) {
      scope.refuseUnread(!refs.shared.empty());  // git goes on past tables it cannot read, not past a folder
    }
    if (scope.entries != nullptr) {
      scope.entries->branchInTables = refs.reftable;
    }
    constexpr std::string_view heads = "refs/heads/";
    return told && ref.kind != GitRefValue::Kind::BROKEN && ref.target.starts_with(heads)
      ? ref.target.substr(heads.size())
      : std::string();
  }

  /** git-config(1)'s `onbranch:` condition, as git's include_by_branch: HEAD's branch (none detached), a trailing `/`
   *  every branch under it. What leads to it goes to `reads`: a checkout reads the config again. */
  inline bool git_include_by_branch_(std::string pattern, GitReads & reads, const GitConfigScope & scope) {
    if (scope.entries != nullptr) {
      scope.entries->asksBranch = true;
      scope.entries->own = true;  // a watcher reads less of a branch than a repository
    }
    const std::string branch = scope.gitDir.empty() ? std::string() : git_head_branch_(reads, scope);
    if (branch.empty()) {
      return false;
    }
    if (pattern.ends_with('/')) {
      pattern += "**";
    }
    return watch_git_match(pattern, branch.c_str());
  }

  /** git-config(1)'s `hostname:` condition (git 2.98), as git's include_by_hostname: this machine's name, as the system
   *  gives it, matched whole. */
  inline bool git_include_by_hostname_(std::string_view pattern) {
#ifdef _WIN32
    char host[MAX_COMPUTERNAME_LENGTH + 257];
    DWORD size = sizeof(host);
    if (!GetComputerNameExA(ComputerNameDnsHostname, host, &size)) {
      return false;
    }
#else
#  ifdef HOST_NAME_MAX
    char host[HOST_NAME_MAX + 1];
#  else
    char host[257];
#  endif
    if (gethostname(host, sizeof(host)) != 0) {
      return false;
    }
    host[sizeof(host) - 1] = '\0';
#endif
    std::string norm;
    return IgnorePattern::normalize(pattern, norm, false) && ::wildmatch(norm.c_str(), host, 0) == WM_MATCH;
  }

  /** Whether an `includeIf` section's condition holds for `scope`, one git does not know never; what it asks of the
   *  disk goes to `reads`. */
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
    if (condition.starts_with("hostname:")) {
      return git_include_by_hostname_(std::string_view(condition).substr(9));
    }
    if (condition.starts_with("onbranch:")) {
      return git_include_by_branch_(condition.substr(9), reads, scope);
    }
    const auto path = [&](std::string_view keyword, bool fold) {
      return git_include_pattern_(condition.substr(keyword.size()), fold, configPath, reads, scope);
    };
    for (const std::string_view keyword : {"gitdir:", "gitdir/i:"}) {
      if (condition.starts_with(keyword)) {
        return git_include_by_gitdir_(path(keyword, keyword.ends_with("/i:")), reads, scope);
      }
    }
    for (const std::string_view keyword : {"worktree:", "worktree/i:"}) {
      if (condition.starts_with(keyword)) {
        return git_include_by_worktree_(path(keyword, keyword.ends_with("/i:")), reads, scope);
      }
    }
    return false;
  }

  /** Whether git goes on without the config file at `path`, whose read came to `got`: none is there, it is the null
   *  device, or it is `userFile`, one of the user's own, and not theirs to read. */
  inline bool git_config_skipped_(GitFileRead got, const std::string & path, bool userFile) {
    return git_is_absent_(got, path) || (userFile && got == GitFileRead::DENIED) || git_null_device_(got, path);
  }

  /** Takes the entries of one source of the config into a GitConfig and the scope's entries: a file's, or (`path`
   *  empty) the environment's. extensions.* only from the repository's own file. */
  class GitConfigReader : NonCopyable {
   public:
    GitConfigReader(
      const std::string & path,
      GitConfig & config,
      GitReads & reads,
      GitConfigScope & scope,
      GitConfigRole role = GitConfigRole::OTHER,
      int depth = 0
    ) :
      path_(path),
      config_(config),
      reads_(reads),
      scope_(scope),
      role_(role),
      depth_(depth),
      listed_(scope.entries != nullptr && !scope.entries->formatOnly()) {}

    /** The entries from here on are of the section `name`, in lower case, and with `sub` its `subsection`. */
    void section(const std::string & name, bool sub, std::string subsection) {
      if (this->scope_.entries != nullptr) {
        this->prefix_ = name + (sub ? "." + subsection : "") + ".";
      }
      this->section_ = Section::OTHER;
      if (sub && name == "includeif") {
        this->section_ = Section::INCLUDE_IF;
        this->condition_ = std::move(subsection);
      } else if (name.starts_with("remote.") || (sub && name == "remote")) {
        this->section_ = Section::REMOTE;
      }
      if (!sub && name == "core") {
        this->section_ = Section::CORE;
      } else if (!sub && name == "attr") {
        this->section_ = Section::ATTR;
      } else if (!sub && name == "sparse") {
        this->section_ = Section::SPARSE;
      } else if (!sub && name == "extensions" && this->role_ == GitConfigRole::REPOSITORY) {
        this->section_ = Section::EXTENSIONS;
      } else if (!sub && name == "include") {
        this->section_ = Section::INCLUDE;
      }
      this->listed_ = this->scope_.entries != nullptr;
      if (this->listed_) {
        this->refused_ = git_refused_section_(this->prefix_);
      }
      if (this->listed_ && this->scope_.entries->formatOnly() && this->section_ != Section::CORE) {
        if (this->section_ == Section::INCLUDE || this->section_ == Section::INCLUDE_IF) {
          this->scope_.entries->refusals.forgetLast();
        }
        // An extension's section may have a subsection, as any: none git knows does.
        this->listed_ = this->prefix_.starts_with("extensions.");
        // A remote's URL still counts for an environment's hasconfig: include, as git reads them all (take())
        const bool kept = this->section_ == Section::EXTENSIONS || this->section_ == Section::REMOTE;
        this->section_ = kept ? this->section_ : Section::OTHER;
      }
    }

    /** Takes an entry of the section, `key` in lower case, `bare`: with no value. An included file is read where its
     *  include stands. */
    void take(const std::string & key, std::string value, bool bare) {
      const auto given = [&] {
        return bare ? std::nullopt : std::optional(value);
      };
      // One git refuses is false: `refusals` has it, for who answers as git
      const auto truth = [&] {
        return git_config_truth_(given()).value_or(false);
      };
      if (!this->refused_.empty()) {
        this->scope_.entries->refusals.take(this->refused_, key, given, this->scope_.env);
      }
      if (this->listed_) {
        const GitConfigEntry & entry = this->scope_.entries->list.emplace_back(this->prefix_ + key, given());
        if (
          this->role_ != GitConfigRole::OTHER &&
          !this->scope_.entries->takeFormat(entry, this->role_ == GitConfigRole::WORKTREE)
        ) {
          this->scope_.refuse();
        }
      }
      if (this->section_ == Section::CORE && key == "excludesfile") {
        this->takeCoreFile_(value, bare, this->config_.hasExcludesFile, this->config_.excludesFile);
      } else if (this->section_ == Section::CORE && key == "ignorecase") {
        this->config_.ignoreCase = truth() ? 1 : 0;
      } else if (this->section_ == Section::CORE && key == "filemode") {
        this->config_.fileMode = truth();
      } else if (this->section_ == Section::CORE && key == "trustctime") {
        this->config_.trustCtime = truth();
      } else if (this->section_ == Section::CORE && key == "usenanosec") {
        this->config_.useNanosec = truth();
      } else if (this->section_ == Section::CORE && key == "checkstat" && !bare) {
        this->config_.checkStatMinimal = git_config_is_word_(value, "minimal");
      } else if (this->section_ == Section::CORE && key == "symlinks") {
        this->config_.symlinks = truth();
      } else if (this->section_ == Section::CORE && key == "autocrlf") {
        this->config_.autocrlfInput = git_config_is_word_(value, "input");
        this->config_.autocrlf = static_cast<int8_t>(this->config_.autocrlfInput || truth() ? 1 : 0);
      } else if (this->section_ == Section::CORE && key == "eol") {
        this->config_.eolCrlf = git_config_is_word_(value, "crlf");
      } else if (this->section_ == Section::CORE && key == "precomposeunicode") {
        this->config_.precomposeUnicode = truth();
      } else if (this->section_ == Section::CORE && key == "bigfilethreshold") {
        this->config_.bigFileThreshold = bare ? std::nullopt : std::optional<uint64_t>(git_config_ulong_(value));
      } else if (this->section_ == Section::CORE && key == "bare" && this->role_ != GitConfigRole::OTHER) {
        this->config_.bare = truth();
      } else if (this->section_ == Section::CORE && key == "worktree" && this->role_ != GitConfigRole::OTHER) {
        this->config_.worktree = std::move(value);
      } else if (this->section_ == Section::CORE && key == "attributesfile") {
        this->takeCoreFile_(value, bare, this->config_.hasAttributesFile, this->config_.attributesFile);
      } else if (this->section_ == Section::ATTR && key == "tree") {
        this->config_.attrTree = value;
      } else if (this->section_ == Section::CORE && key == "commitgraph") {
        this->config_.commitGraph = truth();
      } else if (this->section_ == Section::CORE && key == "usereplacerefs") {
        this->config_.replaceRefs = truth();
      } else if (this->promises_(key, value, bare, truth)) {
        this->config_.promisor = true;  // a false one takes no remote back
      } else if (this->section_ == Section::CORE && key == "sparsecheckout") {
        this->config_.sparseCheckout = truth();
      } else if (this->section_ == Section::CORE && key == "maxtreedepth") {
        this->config_.maxTreeDepth = git_config_int_(value).value_or(this->config_.maxTreeDepth);  // refusals: none
      } else if (this->section_ == Section::CORE && key == "sparsecheckoutcone") {
        this->config_.sparseCheckoutCone = truth();
      } else if (this->section_ == Section::SPARSE && key == "expectfilesoutsideofpatterns") {
        this->config_.sparseExpectsFiles = truth();
      } else if (
        this->section_ == Section::CORE && key == "repositoryformatversion" && this->role_ == GitConfigRole::REPOSITORY
      ) {
        this->config_.version = git_config_int_(value).value_or(-1);  // takeFormat fails on one that is none
      } else if (this->section_ == Section::EXTENSIONS && key == "objectformat" && !bare) {
        this->config_.sha256 = value == "sha256";
      } else if (this->section_ == Section::EXTENSIONS && key == "worktreeconfig") {
        this->config_.worktreeConfig = truth();
      } else if (this->section_ == Section::REMOTE && key == "url" && this->scope_.collectUrls != nullptr) {
        if (this->scope_.inIncludeIf) {
          this->scope_.refuse();  // git fails on one
        }
        if (!bare) {
          this->scope_.collectUrls->push_back(std::move(value));
        }
      } else if (
        this->scope_.entries != nullptr && this->section_ == Section::INCLUDE_IF && key != "path" &&
        this->condition_.starts_with("hasconfig:")
      ) {
        git_include_condition_(
          this->condition_, this->path_, this->reads_, this->scope_
        );  // git asks it, reading every URL, whatever the key
      } else if (
        (this->section_ == Section::INCLUDE || this->section_ == Section::INCLUDE_IF) && key == "path" &&
        !this->scope_.tooDeep &&
        (this->section_ == Section::INCLUDE ||
         git_include_condition_(this->condition_, this->path_, this->reads_, this->scope_))
      ) {
        this->include_(std::move(value));
      }
    }

   private:
    enum class Section : uint8_t { OTHER, ATTR, SPARSE, CORE, EXTENSIONS, INCLUDE, INCLUDE_IF, REMOTE };

    /** Reads the file an include names. */
    void include_(std::string value) {
      if (const GitExpanded expanded = git_expand_path_(value, this->scope_.env); expanded != GitExpanded::DONE) {
        this->scope_.refuse(expanded == GitExpanded::UNTOLD);
        return;
      }
      if (!git_absolute_(value)) {
        if (this->path_.empty()) {
          this->scope_.refuse();  // the environment's has no file to start from
          return;
        }
        value.insert(0, this->path_, 0, this->path_.find_last_of(GIT_SEPARATORS) + 1);
      }
      const bool outer = this->scope_.inIncludeIf;
      this->scope_.inIncludeIf = outer || this->section_ == Section::INCLUDE_IF;
      git_config_read_(value, this->config_, this->reads_, this->scope_, GitConfigRole::OTHER, this->depth_ + 1);
      this->scope_.inIncludeIf = outer;
    }

    /** core.excludesFile or core.attributesFile, as GitConfig holds it. */
    void takeCoreFile_(std::string & value, bool bare, bool & has, std::string & file) {
      if (this->scope_.entries != nullptr && this->scope_.entries->formatOnly()) {
        return;
      }
      const size_t start = value.starts_with(GIT_OPTIONAL_PATH) ? GIT_OPTIONAL_PATH.size() : 0;
      std::string named = value.substr(start);
      git_expand_path_(named, this->scope_.env);
      if (!bare) {
        has = true;
        file = value.substr(0, start) + named;
      }
    }

    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): a reader lives on its caller's stack only
    const std::string & path_;
    GitConfig & config_;
    GitReads & reads_;
    GitConfigScope & scope_;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    const GitConfigRole role_;
    const int depth_;
    Section section_ = Section::OTHER;
    std::string condition_;  // Section::INCLUDE_IF's subsection
    /** Whether the entry `key` = `value` makes a remote a promisor (promisor-remote.c promisor_remote_config, and
     *  extensions.partialClone after it): `remote.<name>.promisor` true or any `remote.<name>.partialCloneFilter`,
     *  `<name>` empty too; git takes none whose name starts with `/`. */
    template <typename Truth>
    bool promises_(std::string_view key, std::string_view value, bool bare, const Truth & truth) const {
      if (this->section_ == Section::EXTENSIONS) {
        return key == "partialclone" && !bare && !value.starts_with('/');
      }
      constexpr std::string_view REMOTE = "remote.";
      if (!this->prefix_.starts_with(REMOTE) || (key != "promisor" && key != "partialclonefilter")) {
        return false;
      }
      const std::string_view name = std::string_view(this->prefix_).substr(REMOTE.size());
      return !name.starts_with('/') && (key == "partialclonefilter" || truth());
    }

    std::string prefix_;  // the section's part of an entry's key
    bool listed_;  // the section's entries go to the scope's
    std::span<const GitRefusedKey> refused_;  // the section's keys git refuses a value of
  };

  /** Gives `reader` each section and each entry of `text`, in git-config(1)'s syntax, in their order: section() and
   *  take() as GitConfigReader's. A line git refuses gives what it can, unless `refuse()`, called
   * at it, is true: the read ends. */
  template <typename Reader, typename Refuse>
  inline void git_config_lines_(const std::string & text, Reader & reader, const Refuse & refuse) {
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
        if (!wellFormed && refuse()) {
          return;
        }
        i += i < n && text[i] == ']' ? 1 : 0;
        reader.section(name, sub, std::move(subsection));
      } else {
        std::string key;
        for (; i < n && isName(text[i]); ++i) {
          key.push_back(lower(text[i]));
        }
        if ((key.empty() || key[0] < 'a') && refuse()) {
          return;  // a digit, a hyphen or no name
        }
        while (i < n && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) {
          if (text[i] == '\r' && (i + 1 >= n || text[i + 1] != '\n') && refuse()) {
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
              } else if (escaped != '\\' && escaped != '"' && refuse()) {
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
          if (quoted && refuse()) {
            return;
          }
        } else if (i < n && text[i] != '\n') {
          if (refuse()) {
            return;
          }
          if (text[i] != '#' && text[i] != ';') {
            i = skipLine(i);
            continue;
          }
        }
        reader.take(key, std::move(value), bare);
      }
    }
  }

  /** Reads a config file into `config` in git-config(1)'s syntax; a file it cannot read sets nothing, a line git
   *  refuses what it can (GitConfigScope::refuse). Each file read goes to `reads`. */
  inline void git_config_read_(
    const std::string & path,
    GitConfig & config,
    GitReads & reads,
    GitConfigScope & scope,
    GitConfigRole role,
    int depth
  ) {
    std::string text;
    if (const GitFileRead got = reads.read(path, text); got != GitFileRead::READ) {
      // Asked for the repository's own entries, git fails without its file
      const bool needed = role == GitConfigRole::REPOSITORY && scope.entries != nullptr &&
        scope.entries->of != GitConfigFiles::ALL && !scope.entries->formatOnly();
      if (needed || (scope.entries != nullptr && !git_config_skipped_(got, path, scope.userFile && depth == 0))) {
        scope.refuseUnread(git_read_broke_(got));
      }
      return;
    }
    if (depth > GIT_CONFIG_MAX_INCLUDE_DEPTH) {
      scope.refuse(true);  // git fails, but a file that includes itself is listed at each depth
      scope.tooDeep = true;
      return;
    }
    if (text.find('\0') != std::string::npos) {
      scope.refuse(true);  // git ends a value there, and goes on
    }
    std::optional<size_t> sound;  // the entries listed before the first line git refuses
    GitConfigReader reader(path, config, reads, scope, role, depth);
    git_config_lines_(text, reader, [&] {
      role == GitConfigRole::OTHER ? scope.refuseForeign() : scope.refuse();
      if (!sound && scope.entries != nullptr) {
        sound = scope.entries->list.size();
      }
      return false;
    });
    if (sound) [[unlikely]] {
      scope.entries->list.resize(*sound);
      scope.entries->refusals.breakOff(std::move(text));
    }
    if (role == GitConfigRole::REPOSITORY && config.version == -1) {  // known only now: the version may come last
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
    if (text.size() > GIT_DOT_GIT_MAX) [[unlikely]] {
      reads.setLarge();
      return path;
    }
    std::string named = text.substr(8);
    git_trim_line_ends_(named);
    return git_absolute_(named) ? named : path.substr(0, path.rfind('/') + 1) + named;
  }

  enum class GitCommonDir : uint8_t { NONE, NAMED, DIES };

  /** What the commondir of `gitDir`, read as `got` into `text`, tells (setup.c get_common_dir_noenv): `text` made the
   *  common directory it names, else `gitDir`; DIES where git does, on one there that is empty or cannot be read.
   *  `present()`: whether one is there, asked only where the read told neither. */
  template <typename Present>
  inline GitCommonDir git_common_dir_from_(
    const std::string & gitDir, GitFileRead got, std::string & text, const Present & present
  ) {
    if (got != GitFileRead::READ && (got == GitFileRead::ABSENT || !present())) {
      text = gitDir;
      return GitCommonDir::NONE;
    }
    const bool empty = text.empty();
    git_trim_line_ends_(text);
    text = text.empty() ? gitDir : git_absolute_(text) ? text : gitDir + "/" + text;
    return empty ? GitCommonDir::DIES : GitCommonDir::NAMED;
  }

  /** The common directory `gitDir`'s commondir names, else `gitDir` (setup.c get_common_dir_noenv); `named`: whether
   *  a commondir is there. One there that is empty or cannot be read git dies on: `reads` is made large(). */
  inline std::string git_common_dir_(const std::string & gitDir, GitReads & reads, bool * named = nullptr) {
    std::string text;
    const std::string file = gitDir + "/commondir";
    const GitFileRead got = reads.read(file, text);
    const GitCommonDir common = git_common_dir_from_(gitDir, got, text, [&] {
      return reads.entry(file).present;
    });
    if (named != nullptr) {
      *named = common != GitCommonDir::NONE;
    }
    if (common == GitCommonDir::DIES) {
      reads.setLarge();
    }
    return text;
  }

  /** Whether git, which takes the realpath of the common directory `commonDir` (git_common_dir_'s), dies on it: a name
   *  before the last leads nowhere. Asked where its objects or refs are not found, as one that holds them resolves. */
  inline bool git_common_dir_dies_(const std::string & commonDir, GitReads & reads) {
    return reads.followed(commonDir).empty();
  }

  /** Whether `commonDir` is `gitDir` and any `..` alone, as git worktree writes it: the one's folder tells the other's.
   */
  inline bool git_common_above_(std::string_view commonDir, std::string_view gitDir) noexcept {
    if (!commonDir.starts_with(gitDir)) {
      return false;
    }
    commonDir.remove_prefix(gitDir.size());
    while (commonDir.starts_with("/..")) {
      commonDir.remove_prefix(3);
    }
    return commonDir.empty();
  }

  /** The git directory and common directory of the work tree `top`; `.git` is the first asked of `reads`.
   *  `oversized`: set where the .git file is too large for git, before the commondir is read. */
  inline void git_top_dirs_(
    const std::string & top, GitReads & reads, std::string & gitDir, std::string & commonDir, bool * oversized = nullptr
  ) {
    gitDir = watch_child_path(top, ".git");
    // A folder nearly always, which a stat tells in a fraction of an open's time
    if (!reads.entry(gitDir).folder()) {
      gitDir = git_named_dir_(gitDir, reads);
    }
    if (oversized != nullptr) {
      *oversized = reads.large();
    }
    commonDir = git_common_dir_(gitDir, reads);
  }

  enum class GitNested : uint8_t { NO, YES, FAILS };  // FAILS: git dies looking

  /** Whether git takes `folder` for another repository than the one of the git directory `own`, if given (setup.c
   *  is_nonbare_repository_dir): what its .git leads to is a git directory, or that is a file git cannot read. */
  inline GitNested git_nested_(const std::string & folder, const std::string & own = {}) {
    const std::string git = folder + "/.git";
    if (!git_exists_(git)) {
      return GitNested::NO;
    }
    GitReads reads;
    std::string gitDir;
    std::string commonDir;
    bool oversized = false;
    git_top_dirs_(folder, reads, gitDir, commonDir, &oversized);
    std::string text;
    if (git_stamp_(git, false).present && !oversized && !git_read_file_(git, text, false, nullptr)) {
      return GitNested::YES;  // git errs on this side, but not of one too large
    }
    std::string head;
    if (!git_is_head_(gitDir + "/HEAD", reads, head)) {
      return GitNested::NO;
    }
    if (reads.large() && !oversized) {
      return GitNested::FAILS;  // its commondir git cannot read
    }
    if (!git_has_stores_(commonDir + "/objects", commonDir + "/refs", reads)) {
      return commonDir != gitDir && git_common_dir_dies_(commonDir, reads) ? GitNested::FAILS : GitNested::NO;
    }
    if (own.empty()) {
      return GitNested::YES;
    }
    const std::string real = git_follow_links_(git, GitMissing::LAST);
    if (real.empty()) {
      return GitNested::FAILS;  // git dies on a path it cannot resolve (dir.c treat_directory)
    }
    return real != git_follow_links_(own, GitMissing::LAST) ? GitNested::YES : GitNested::NO;
  }

  /** git's XDG config folder: `$XDG_CONFIG_HOME/git`, else `.config/git` in the home folder, else none. */
  inline std::string git_xdg_dir_(const GitConfigFilesEnv & env) {
    if (!env.xdgConfigHome.empty()) {
      return env.xdgConfigHome + "/git";
    }
    return env.home.empty() ? std::string() : env.home + "/.config/git";
  }

  /** Reads the environment's entries, the last of git's order, with what they include. core.bare and core.worktree are
   *  the repository's own files' to set: GitConfigEnv::bare. */
  inline void git_read_env_(
    const GitConfigFilesEnv & env, GitConfig & config, GitReads & reads, GitConfigScope & scope
  ) {
    const std::string none;
    GitConfigReader reader(none, config, reads, scope);
    for (const auto & [key, value] : env.config.entries) {
      const size_t dot = key.find('.');
      const size_t last = key.rfind('.');
      const bool sub = dot != last;
      reader.section(key.substr(0, dot), sub, sub ? key.substr(dot + 1, last - dot - 1) : std::string());
      reader.take(key.substr(last + 1), value.value_or(std::string()), !value);
    }
  }

  /** A top's config files in git's order into `config`: the system config, the global one (GIT_CONFIG_GLOBAL, else
   *  XDG git/config then HOME's .gitconfig), the common directory's config, config.worktree under its
   *  extensions.worktreeConfig, then the environment's entries unless they are refused. */
  inline void git_read_configs_once_(
    const GitConfigFilesEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitReads & reads,
    GitConfigScope & scope,
    const std::string & gitDir,
    const std::string & commonDir
  ) {
    const GitConfigDirs * const dirs = scope.start != nullptr ? scope.start->dirs : nullptr;
    const auto own = [&] {
      git_config_read_(
        (dirs != nullptr ? dirs->commonDir : commonDir) + "/config", config, reads, scope, GitConfigRole::REPOSITORY
      );
      if (scope.start != nullptr && scope.start->format != nullptr) [[unlikely]] {
        scope.start->takeFormat(config, scope.entries);
      }
      const bool linked = gitDir != commonDir || (scope.start != nullptr && scope.start->linked);
      if (linked && !config.worktreeConfig) {  // the main work tree's alone, unless it has its own file
        config.bare = false;
        config.worktree.reset();
      }
    };
    const bool shielded = scope.entries != nullptr && scope.entries->of == GitConfigFiles::PROTECTED;
    if (scope.entries != nullptr && scope.entries->of != GitConfigFiles::ALL && !shielded) {
      GitConfigEntries & entries = *scope.entries;
      own();
      if (config.worktreeConfig) {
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
      if (!env.config.refused && !env.config.entries.empty()) {  // not listed, but git fails where one does
        GitConfigEntries unlisted;
        GitConfigScope apart{
          .env = env,
          .gitDir = gitDir,
          .commonDir = commonDir,
          .start = scope.start,
          .remoteUrls = scope.remoteUrls,
          .collectUrls = scope.collectUrls,
        };
        apart.entries = &unlisted;
        unlisted.refusals = std::move(entries.refusals);
        git_read_env_(env, config, reads, apart);  // its values are git's over the files' (core.maxTreeDepth)
        entries.refusals = std::move(unlisted.refusals);
        // git_read_configs_ reads every URL, the files' and these, then all again
        scope.wantsUrls = scope.wantsUrls || apart.wantsUrls;
        entries.failed = entries.failed || unlisted.failed;
        entries.entersApart = entries.entersApart || unlisted.entersApart;
        entries.asksBranch = entries.asksBranch || unlisted.asksBranch;
        entries.branchInTables = entries.branchInTables || unlisted.branchInTables;
      }
      return;
    }
    for (const std::string & file : system.config) {
      git_config_read_(scope.at(file), config, reads, scope);
    }
    scope.userFile = true;
    if (env.hasConfigGlobal) {
      if (!env.configGlobal.empty()) {
        git_config_read_(scope.at(env.configGlobal), config, reads, scope);
      }
    } else {
      if (!xdgGit.empty()) {
        git_config_read_(scope.at(xdgGit + "/config"), config, reads, scope);
      }
      if (!env.home.empty()) {
        git_config_read_(scope.at(env.home + "/.gitconfig"), config, reads, scope);
      }
    }
    scope.userFile = false;
    if (!shielded) {
      own();
    }
    if (config.worktreeConfig) {
      git_config_read_(
        (dirs != nullptr ? dirs->gitDir : gitDir) + "/config.worktree", config, reads, scope, GitConfigRole::WORKTREE
      );
    }
    if (!env.config.refused && !env.config.entries.empty()) {
      // With one git refuses their values are left out, for who answers all the same; GitConfigRefusals tells the
      // others
      GitConfig unused;
      git_read_env_(env, env.config.bareRefused ? unused : config, reads, scope);
      if (scope.entries != nullptr) {
        scope.entries->partial = env.config.bareRefused;
      }
    }
  }

  /** A top's config as git reads it (git_read_configs_once_), a hasconfig:remote.*.url condition met by every remote
   *  URL of the config first; every entry goes to `entries` when given. `start`: GitConfigScope's. */
  inline void git_read_configs_(
    const GitConfigFilesEnv & env,
    const GitSystemFiles & system,
    const std::string & xdgGit,
    GitConfig & config,
    GitReads & reads,
    const std::string & gitDir,
    const std::string & commonDir,
    GitConfigEntries * entries = nullptr,
    const GitConfigStart * start = nullptr
  ) {
    if (env.config.refused && entries != nullptr) {
      entries->failed = true;
    }
    GitConfigScope scope{.env = env, .gitDir = gitDir, .commonDir = commonDir, .start = start, .entries = entries};
    const size_t mark = reads.size();
    git_read_configs_once_(env, system, xdgGit, config, reads, scope, gitDir, commonDir);
    if (scope.wantsUrls) [[unlikely]] {
      // As git, every remote URL of the config first, then the config again.
      std::vector<std::string> urls;
      GitConfig unused;
      GitReads collected;  // a file holding a URL is one the second read stamps: git refuses one elsewhere
      GitConfigScope collect{
        .env = env,
        .gitDir = gitDir,
        .commonDir = commonDir,
        .start = start,
        .collectUrls = &urls,
      };
      GitConfigEntries unlisted;
      if (entries != nullptr) {
        unlisted.of = entries->of;
        collect.entries = &unlisted;
      }
      git_read_configs_once_(env, system, xdgGit, unused, collected, collect, gitDir, commonDir);
      if (entries != nullptr) {
        entries->list.clear();
        entries->refusals = {};
        entries->failed = entries->failed || unlisted.failed;
        entries->foreign = false;  // a URL not read may meet a condition
        entries->unread = entries->unread || unlisted.unread;
        // A URL read by a condition: which, each reader's to ask
        entries->own = entries->own || unlisted.own || !unlisted.missed.empty();
      }
      reads.cut(mark);
      config = GitConfig();
      scope.remoteUrls = &urls;
      scope.tooDeep = false;
      git_read_configs_once_(env, system, xdgGit, config, reads, scope, gitDir, commonDir);
    }
    if (entries != nullptr && env.config.bare) {
      entries->bare = env.config.bare;
    }
  }

  /** One read of a config: its values, as far as it can be read, and beside them what its text tells of git's verdict.
   */
  struct GitConfigRecord {
    GitConfig values;
    GitConfigEntries entries;
    std::shared_ptr<const GitSystemFiles> system;  // of every entry's read: those it was read with
    GitReads reads;  // its files, and what its conditions asked

    /** About what its entries hold on the heap. */
    int64_t bytes() const noexcept {
      size_t bytes = this->entries.list.capacity() * sizeof(GitConfigEntry);
      for (const auto & [key, value] : this->entries.list) {
        bytes += key.size() + (value ? value->size() : 0);
      }
      return static_cast<int64_t>(bytes);
    }
  };

}  // namespace fast_fs_hash

#endif
