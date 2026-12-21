/**
 * git-owner.h — whose a repository is, and what the config that is none of its own lets git open all the same
 * (safe.directory, safe.bareRepository), as git's setup.c asks before it reads anything of a repository.
 */

#ifndef _FAST_FS_HASH_GIT_OWNER_H
#define _FAST_FS_HASH_GIT_OWNER_H

#include "git/git-config-files.h"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

#ifdef _WIN32
#  include <aclapi.h>
#  include <vector>
#else
#  include <sys/stat.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

#ifdef _WIN32
  /** The user this process runs as, and the administrator's token of one who could be raised to it. */
  struct GitWinUser {
    std::vector<uint8_t> user;  // a TOKEN_USER
    HANDLE linked = nullptr;

    GitWinUser() {
      HANDLE token = nullptr;
      if (!::OpenProcessToken(::GetCurrentProcess(), TOKEN_QUERY, &token)) {
        return;
      }
      DWORD size = 0;
      ::GetTokenInformation(token, TokenUser, nullptr, 0, &size);
      this->user.resize(size);
      if (size == 0 || !::GetTokenInformation(token, TokenUser, this->user.data(), size, &size)) {
        this->user.clear();
      }
      TOKEN_ELEVATION_TYPE type{};
      if (
        ::GetTokenInformation(token, TokenElevationType, &type, sizeof(type), &size) &&
        type == TokenElevationTypeLimited &&
        !::GetTokenInformation(token, TokenLinkedToken, &this->linked, sizeof(this->linked), &size)
      ) {
        this->linked = nullptr;
      }
      ::CloseHandle(token);
    }

    bool is(PSID owner) const {
      if (!this->user.empty() && ::EqualSid(owner, reinterpret_cast<const TOKEN_USER *>(this->user.data())->User.Sid)) {
        return true;
      }
      const auto member = [owner](HANDLE token) {
        BOOL is = FALSE;
        return ::CheckTokenMembership(token, owner, &is) && is;
      };
      return ::IsWellKnownSid(owner, WinBuiltinAdministratorsSid) &&
        (member(nullptr) || (this->linked != nullptr && member(this->linked)));
    }
  };
#endif

  /** Whether `path` itself, no link followed, is the user's: git's is_path_owned_by_current_user. `known`: its stamp
   *  where one was taken, which tells a folder's owner but on Windows. */
  inline bool git_is_own_(
    const std::string & path, const GitEnv & env, [[maybe_unused]] const GitFileStamp & known = GitFileStamp()
  ) {
#ifdef _WIN32
    std::wstring wide;
    std::wstring home;
    if (!git_wide_(path, wide)) {
      return false;
    }
    if (!env.home.empty() && git_wide_(env.home, home) && ::_wcsicmp(wide.c_str(), home.c_str()) == 0) {
      return true;  // an administrator's, as Windows makes it
    }
    static const GitWinUser user;
    PSID owner = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const bool read =
      ::GetNamedSecurityInfoW(
        wide.c_str(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &owner, nullptr, nullptr, nullptr, &descriptor
      ) == ERROR_SUCCESS;
    const bool own = read && owner != nullptr && ::IsValidSid(owner) && user.is(owner);
    ::LocalFree(descriptor);
    return own;
#else
    struct stat st{};
    if (!known.folder() && ::lstat(path.c_str(), &st) != 0) {
      return false;
    }
    const uid_t owner = known.folder() ? static_cast<uid_t>(known.ctime) : st.st_uid;
    uid_t user = ::geteuid();
    if (user == 0 && owner != 0 && !env.sudoUser.empty()) {  // root by sudo: the one who called it
      char * end = nullptr;
      errno = 0;
      const unsigned long caller = std::strtoul(env.sudoUser.c_str(), &end, 10);
      user = *end == '\0' && errno == 0 ? static_cast<uid_t>(caller) : user;
    }
    return owner == user;
#endif
  }

  /** What the config read before git opens a repository, none of the repository's own, says of which it may. */
  class GitSafeConfig : NonCopyable {
   public:
    /** `reads`: takes what it rests on. */
    GitSafeConfig(
      const GitEnv & env,
      const GitSystemFiles & system,
      const std::string & xdgGit,
      const GitConfigStart & start,
      GitReads & reads
    ) :
      env_(env), reads_(reads) {
      GitConfig unused;
      this->entries_.of = GitConfigFiles::PROTECTED;
      git_read_configs_(env, system, xdgGit, unused, reads, std::string(), std::string(), &this->entries_, &start);
    }

    /** safe.bareRepository: whether git takes a repository it finds by its own folder, `folder`; false too where git
     *  fails on the config. */
    bool takesBare(const std::string & folder) const {
      bool all = true;
      for (const auto & [key, value] : this->entries_.list) {
        if (key == "safe.barerepository") {
          all = value == "all";
          if (!all && value != "explicit") {
            return false;
          }
        }
      }
      return !this->entries_.failed &&
        (all || folder.ends_with("/.git") || folder.find("/.git/worktrees/") != std::string::npos ||
         folder.find("/.git/modules/") != std::string::npos);
    }

    /** safe.directory: whether it names `folder`, its links followed, to git started in `cwd`; false too where git
     *  fails on the config or only git expands a path of it. */
    bool names(const std::string & folder, const std::string & cwd) {
      static constexpr std::string_view KEY = "safe.directory";
      bool safe = false;
      for (const auto & [key, value] : this->entries_.list) {
        if (key != KEY) {
          continue;
        }
        if (!value || value->empty()) {
          safe = false;
          continue;
        }
        if (*value == "*") {
          safe = true;
          continue;
        }
        const bool optional = value->starts_with(GIT_OPTIONAL_PATH);
        std::string named = value->substr(optional ? GIT_OPTIONAL_PATH.size() : 0);
        if (git_expand_path_(named, this->env_) != GitExpanded::DONE) {
          return false;
        }
        if (named == ".") {
          named = cwd;
        } else if (!git_absolute_(named)) {
          continue;
        } else {
          const GitStat stat = optional ? this->reads_.stat(named) : GitStat::THERE;
          if (stat == GitStat::FAILED) {
            return false;
          }
          named = stat == GitStat::MISSING ? std::string() : this->reads_.followed(named);
        }
        safe = safe || named == folder ||
          (named.ends_with("/*") && folder.starts_with(std::string_view(named).substr(0, named.size() - 1)));
      }
      return safe && !this->entries_.failed;
    }

   private:
    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): lives on its caller's stack only
    const GitEnv & env_;
    GitReads & reads_;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    GitConfigEntries entries_;
  };

  /** Whether git, started in `root`, goes into the repository found at `folder` (setup.c ensure_valid_ownership): it,
   *  its `.git` and the `gitDir` a `.git` file names are the user's, or safe.directory names it; `treeless` (the
   *  folder is the git directory) needs safe.bareRepository too. `config` is called only where the owners fall short.
   */
  template <typename MakeConfig>
  inline bool git_safe_repository_(
    const GitEnv & env,
    const std::string & folder,
    const GitFileStamp & known,
    const std::string & dotGit,
    const GitFileStamp & entry,
    const std::string & gitDir,
    bool treeless,
    const std::string & root,
    MakeConfig && config
  ) {
    const std::optional<bool> other = git_config_truth_(env.otherOwner);
    if (!other) {
      return false;
    }
    const bool own = !*other && git_is_own_(folder, env, known) &&
      (treeless ||
       (git_is_own_(dotGit, env, entry) &&
        (entry.folder() || git_is_own_(git_follow_links_(gitDir, GitMissing::LAST), env))));
    if (own && !treeless) [[likely]] {
      return true;
    }
    GitSafeConfig safe = config();
    return (!treeless || safe.takesBare(folder)) && (own || safe.names(folder, root));
  }

}  // namespace fast_fs_hash

#endif
