#ifndef _FAST_FS_HASH_WATCH_GIT_IGNORE_H
#define _FAST_FS_HASH_WATCH_GIT_IGNORE_H

#include "../includes.h"
#include "WatchGlob.h"
#include "WatchTypes.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#if defined(_WIN32)
#  include <windows.h>
#else
#  include <cerrno>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

#if defined(_WIN32)
  /** `path` (UTF-8) as a wide string; false when it is not valid UTF-8. */
  inline bool git_wide_(const std::string & path, std::wstring & w) {
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), nullptr, 0);
    w.assign(static_cast<size_t>(n > 0 ? n : 0), L'\0');
    return n > 0 && ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), &w[0], n) > 0;
  }
#endif

  /** What a rule file was when read, to tell a later change: a regular file's size, mtime and inode (0 on Windows),
   *  else absent. */
  struct GitFileStamp {
    uint64_t mtime = 0;
    uint64_t size = 0;
    uint64_t ino = 0;
    bool present = false;

    bool operator==(const GitFileStamp & o) const noexcept {
      return this->present == o.present && this->mtime == o.mtime && this->size == o.size && this->ino == o.ino;
    }
    bool operator!=(const GitFileStamp & o) const noexcept { return !(*this == o); }
  };

#if !defined(_WIN32)
  inline GitFileStamp git_stamp_of_(const struct stat & st) noexcept {
    GitFileStamp s;
    if (S_ISREG(st.st_mode)) {
      s.present = true;
      s.size = static_cast<uint64_t>(st.st_size);
#  if defined(__APPLE__)
      s.mtime =
        static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
      s.mtime = static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
      s.ino = static_cast<uint64_t>(st.st_ino);
    }
    return s;
  }
#endif

  /** `path`'s stamp as a check takes it, the fields a read gives (so an unreadable file never reads as changed);
   *  `noFollow`: a symlink is absent, as git_read_file_ refuses it. */
  inline GitFileStamp git_stamp_(const std::string & path, bool noFollow) {
#if defined(_WIN32)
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
    const DWORD refused = FILE_ATTRIBUTE_DIRECTORY | (noFollow ? FILE_ATTRIBUTE_REPARSE_POINT : 0);
    if (
      git_wide_(path, w) && ::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &d) &&
      (d.dwFileAttributes & refused) == 0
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
#if defined(_WIN32)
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
      if (stamp) {
        *stamp = git_stamp_(path, noFollow);  // present when only unreadable
      }
      return false;
    }
    struct stat st;
    const GitFileStamp s = ::fstat(fd, &st) == 0 ? git_stamp_of_(st) : GitFileStamp();
    if (stamp) {
      *stamp = s;
    }
    bool ok = s.present;
    char buf[4096];
    for (ssize_t got; ok && (got = ::read(fd, buf, sizeof(buf))) != 0;) {
      if (got > 0) {
        out.append(buf, static_cast<size_t>(got));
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
#if defined(_WIN32)
    std::wstring w;
    return git_wide_(path, w) && ::GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0;
#endif
  }

  /** A file's gitignore lines parsed (a UTF-8 BOM and CRLF endings as git reads them); null when it holds none. */
  inline std::shared_ptr<const IgnoreRules> git_parse_rules_(const std::string & text) {
    auto rules = std::make_shared<IgnoreRules>();
    size_t at = text.compare(0, 3, "\xEF\xBB\xBF") == 0 ? 3 : 0;
    while (at < text.size()) {
      size_t end = text.find('\n', at);
      if (end == std::string::npos) {
        end = text.size();
      }
      size_t lineEnd = end;
      if (lineEnd > at && text[lineEnd - 1] == '\r') {
        --lineEnd;
      }
      rules->add(text.substr(at, lineEnd - at));
      at = end + 1;
    }
    return rules->empty() ? nullptr : rules;
  }

  /** Whether a path names its own start (`/x`, `C:/x`, `\\server`): else relative. */
  inline bool git_absolute_(const std::string & p) noexcept {
    return !p.empty() && (p[0] == '/' || p[0] == '\\' || (p.size() > 2 && p[1] == ':'));
  }

  /** The environment git finds its config by, as the caller's thread sees it. */
  struct GitEnv {
    std::string home;
    std::string xdgConfigHome;
    std::string configGlobal;
    bool hasConfigGlobal = false;  // GIT_CONFIG_GLOBAL set (empty: no global config)
  };

  /** The git config values a watcher reads; a file read later overrides what an earlier one set. */
  struct GitConfig {
    int8_t ignoreCase = -1;  // core.ignoreCase; -1 unset
    bool worktreeConfig = false;  // extensions.worktreeConfig: config.worktree is read too
    bool hasExcludesFile = false;
    std::string excludesFile;  // core.excludesFile as written
  };

  /** A git config boolean (git-config(1)): a bare key and true/yes/on/a non-zero number are true. */
  inline bool git_config_bool_(std::string v, bool bare) {
    if (bare) {
      return true;
    }
    for (char & c : v) {
      c = static_cast<char>(c >= 'A' && c <= 'Z' ? c | 0x20 : c);
    }
    if (v == "true" || v == "yes" || v == "on") {
      return true;
    }
    return !v.empty() && v != "false" && v != "no" && v != "off" && std::strtol(v.c_str(), nullptr, 0) != 0;
  }

  /** Reads core.excludesFile, core.ignoreCase and extensions.worktreeConfig from one config file into `c`, in
   *  git-config(1)'s syntax (sections and keys any case, quotes, escapes, `\` continuations, `#`/`;` comments);
   *  include directives are not followed. An absent or unreadable file sets nothing. Its stamp into `stamp`. */
  inline void git_config_read_(const std::string & path, GitConfig & c, GitFileStamp & stamp) {
    std::string text;
    if (!git_read_file_(path, text, false, &stamp)) {
      return;
    }
    enum { OTHER, CORE, EXTENSIONS } section = OTHER;
    const size_t n = text.size();
    const auto lower = [](char ch) {
      return static_cast<char>(ch >= 'A' && ch <= 'Z' ? ch | 0x20 : ch);
    };
    const auto skipLine = [&](size_t i) {
      while (i < n && text[i] != '\n') {
        ++i;
      }
      return i;
    };
    for (size_t i = text.compare(0, 3, "\xEF\xBB\xBF") == 0 ? 3 : 0; i < n;) {
      const char ch = text[i];
      if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
        ++i;
      } else if (ch == '#' || ch == ';') {
        i = skipLine(i);
      } else if (ch == '[') {
        std::string name;
        for (++i; i < n && (std::isalnum(static_cast<unsigned char>(text[i])) || text[i] == '-' || text[i] == '.');
             ++i) {
          name.push_back(lower(text[i]));
        }
        bool sub = false;  // `[core "x"]` is another section
        for (; i < n && text[i] != ']' && text[i] != '\n'; ++i) {
          sub = sub || text[i] == '"';
        }
        i += i < n && text[i] == ']' ? 1 : 0;
        section = sub ? OTHER : name == "core" ? CORE : name == "extensions" ? EXTENSIONS : OTHER;
      } else {
        std::string key;
        for (; i < n && (std::isalnum(static_cast<unsigned char>(text[i])) || text[i] == '-'); ++i) {
          key.push_back(lower(text[i]));
        }
        while (i < n && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) {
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
            const char v = text[i];
            if (!quoted && (v == '#' || v == ';')) {
              i = skipLine(i);
            } else if (v == '\\' && i + 1 < n) {
              const char e = text[i + 1];
              if (e == '\n' || (e == '\r' && i + 2 < n && text[i + 2] == '\n')) {
                i += e == '\n' ? 2 : 3;  // a continuation
                continue;
              }
              value.push_back(e == 'n' ? '\n' : e == 't' ? '\t' : e == 'b' ? '\b' : e);
              keep = value.size();
              i += 2;
            } else if (v == '"') {
              quoted = !quoted;
              keep = value.size();
              ++i;
            } else {
              if (quoted || (v != ' ' && v != '\t' && v != '\r')) {
                value.push_back(v);
                keep = value.size();
              } else if (!value.empty()) {
                value.push_back(v);
              }
              ++i;
            }
          }
          value.resize(keep);
        } else if (i < n && text[i] != '\n' && text[i] != '#' && text[i] != ';') {
          i = skipLine(i);
          continue;
        }
        if (section == CORE && key == "excludesfile" && !bare) {
          c.hasExcludesFile = true;
          c.excludesFile = std::move(value);
        } else if (section == CORE && key == "ignorecase") {
          c.ignoreCase = git_config_bool_(value, bare) ? 1 : 0;
        } else if (section == EXTENSIONS && key == "worktreeconfig") {
          c.worktreeConfig = git_config_bool_(value, bare);
        }
      }
    }
  }

  /** The git ignore files read, each parsed when first needed and again once a change is seen (or at `clear`): per
   *  folder whether it is a top and its `.gitignore`; per top its info/exclude, core.excludesFile and core.ignoreCase.
   * One mutex guards every access (walk threads, the FSEvents queue and the loop thread share it). */
  class GitIgnoreCache : NonCopyable {
   public:
    explicit GitIgnoreCache(GitEnv env) :
      env_(std::move(env)),
      xdgGit_(
        !this->env_.xdgConfigHome.empty() ? this->env_.xdgConfigHome + "/git"
          : !this->env_.home.empty()      ? this->env_.home + "/.config/git"
                                          : std::string()
      ),
      defaultExcludes_(this->xdgGit_.empty() ? std::string() : this->xdgGit_ + "/ignore") {}

    /** The `index.lock` paths of the work trees holding `roots`: each root's innermost folder with a `.git` (the
     *  root itself included, `/` never), the lock in its git directory (a linked worktree's own), one per work tree. */
    static std::vector<std::string> indexLocks(const std::vector<std::string> & roots) {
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
          const size_t up = folder.rfind('/');
          if (up == std::string::npos) {
            break;  // a drive (`C:`)
          }
          folder.resize(up);
        }
        for (const std::string & walked : chain) {
          topOf.emplace(walked, top);
        }
        if (!top.empty()) {
          tops.insert(top);
        }
      }
      std::vector<std::string> locks;
      locks.reserve(tops.size());
      StampedFiles read;
      std::string gitDir;
      std::string commonDir;
      for (const std::string & top : tops) {
        topDirs_(top, read, gitDir, commonDir);
        locks.push_back(gitDir + "/index.lock");
      }
      return locks;
    }

    /** This cache's contents among every cache's the process made, never reused: new at each `forget`, so a
     *  per-thread memo of its frames keys on it. */
    uint64_t id() const noexcept { return this->id_.load(std::memory_order_acquire); }

    /** Forget `folder`'s `.gitignore`, read again when next needed: it changed on disk. Frames already handed out
     *  keep the old rules. */
    void forget(const std::string & folder) {
      std::lock_guard<std::mutex> lk(this->mu_);
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        it->second.gitignoreRead = false;
        it->second.gitignore = nullptr;
      }
      this->id_.store(nextId_(), std::memory_order_release);
    }

    /** `folder` was seen holding `.git` or not (an event's stat, a listing): whether that starts or ends a work tree
     *  there, as this cache knew it. */
    bool topSeen(const std::string & folder, bool hasGit) {
      std::lock_guard<std::mutex> lk(this->mu_);
      const auto it = this->folders_.find(folder);
      if (it != this->folders_.end()) {
        return this->setTop_(it->second, folder, hasGit);
      }
      if (hasGit) {
        // Unknown: no frames were read through it, and any walk listing it saw no `.git`.
        this->setTop_(this->folders_[folder], folder, true);
      }
      return hasGit;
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
        std::lock_guard<std::mutex> lk(this->mu_);
        if (below.size() != start.size() && this->tops_.count(start)) {
          tops.push_back(start);
        }
        // In byte order `a/b-c` lies between `a/b` and `a/b/x`: the folders below follow `a/b/` itself.
        for (auto it = this->tops_.lower_bound(below);
             it != this->tops_.end() && it->compare(0, below.size(), below) == 0;
             ++it) {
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
      std::lock_guard<std::mutex> lk(this->mu_);
      Folder & f = this->folders_[folder];
      this->setTop_(f, folder, hasGit);
      if (!f.gitignoreRead) {
        f.gitignoreRead = true;
        f.gitignore = hasGitignore ? readRules_(folder + "/.gitignore", true, f.gitignoreStamp) : nullptr;
        if (!hasGitignore) {
          f.gitignoreStamp = GitFileStamp();  // as the listing showed it
        }
      }
      const bool top = f.isTop == 1;
      if (top) {
        frames.clear();
        this->pushTop_(folder, f, frames);
      }
      if (f.gitignore && !frames.empty()) {
        frames.push_back(
          GitFrame{f.gitignore, static_cast<uint32_t>(folder.size() + 1), frames.back().top, frames.back().fold}
        );
        return true;
      }
      return top;
    }

    /** The frames judging the entries of `folder`, its own `.gitignore` included: its innermost work tree's only,
     *  as a walk reaching it from its root needs them. */
    void folderFrames(const std::string & folder, std::vector<GitFrame> & out) {
      out.clear();
      std::lock_guard<std::mutex> lk(this->mu_);
      this->chainLocked_(folder.c_str(), folder.size(), folder.size(), out);
    }

    /** The frames judging `path` and each folder above it down from its innermost root (`rootLen` long), each tagged
     *  with its own work tree: that of the root, and those of the repositories nested below it. */
    void pathFrames(const char * path, size_t len, size_t rootLen, std::vector<GitFrame> & out) {
      out.clear();
      size_t slash = len;
      while (slash > 0 && path[slash - 1] != '/') {
        --slash;
      }
      if (slash <= 1) {
        return;
      }
      std::lock_guard<std::mutex> lk(this->mu_);
      this->chainLocked_(path, slash - 1, rootLen, out);
    }

    /** A walk judged `folder`'s `.gitignore` ignored: no event reports it, so checkRuleFiles checks it. */
    void noteGitignoreUnwatched(const std::string & folder) {
      std::lock_guard<std::mutex> lk(this->mu_);
      this->unwatchedGitignores_.insert(folder);
    }

    /** The rule files no tree event reaches, checked on disk: each root's parents up to its top, ignored
     *  `.gitignore` files, each top's git-dir files, the excludes files, the global config. A changed one's rules are
     *  read again when next needed; the folders it judged go to `governed`. Whether any changed. */
    bool checkRuleFiles(const std::vector<std::string> & treeRoots, std::vector<std::string> & governed) {
      enum Kind : uint8_t { GITIGNORE, GIT, TOP, EXCLUDES, GLOBAL };
      struct Check {
        std::string path;
        std::string folder;  // GITIGNORE and GIT: the parent folder; TOP: the top
        GitFileStamp was;  // GIT: present when a top
        Kind kind;
      };
      std::vector<Check> checks;
      {
        std::lock_guard<std::mutex> lk(this->mu_);
        // Every root's, a nested one's too: its parents in an outer tree may be ignored there, unwatched.
        std::unordered_set<std::string> seen;
        for (const std::string & root : treeRoots) {
          for (size_t up = root.rfind('/'); up != std::string::npos && up != 0; up = root.rfind('/', up - 1)) {
            std::string folder(root, 0, up);
            const auto it = this->folders_.find(folder);
            if (it == this->folders_.end()) {
              continue;
            }
            if (!seen.insert(folder).second) {
              break;  // another root's parents from here up
            }
            const Folder & f = it->second;
            if (f.gitignoreRead) {
              checks.push_back(Check{folder + "/.gitignore", folder, f.gitignoreStamp, GITIGNORE});
            }
            if (f.isTop >= 0) {
              GitFileStamp top;
              top.present = f.isTop == 1;
              checks.push_back(Check{folder + "/.git", folder, top, GIT});
            }
            if (f.isTop == 1) {
              break;  // the innermost top: no folder above it judges the root
            }
          }
        }
        for (const std::string & folder : this->unwatchedGitignores_) {
          const Folder & f = this->folders_[folder];
          if (f.gitignoreRead) {
            checks.push_back(Check{folder + "/.gitignore", folder, f.gitignoreStamp, GITIGNORE});
          }
        }
        for (const std::string & top : this->tops_) {
          const Folder & f = this->folders_[top];
          for (const auto & file : f.topFiles) {
            checks.push_back(Check{file.first, top, file.second, TOP});
          }
        }
        for (const auto & kv : this->excludesFiles_) {
          checks.push_back(Check{kv.first, std::string(), kv.second.stamp, EXCLUDES});
        }
        for (const auto & file : this->globalFiles_) {
          checks.push_back(Check{file.first, std::string(), file.second, GLOBAL});
        }
      }
      std::vector<const Check *> changed;
      for (const Check & c : checks) {
        GitFileStamp now;
        if (c.kind == GIT) {
          now.present = git_exists_(c.path);
        } else {
          now = git_stamp_(c.path, c.kind == GITIGNORE);
        }
        if (now != c.was) [[unlikely]] {
          changed.push_back(&c);
        }
      }
      if (changed.empty()) [[likely]] {
        return false;
      }
      std::lock_guard<std::mutex> lk(this->mu_);
      // Each change is applied only if what it compared is still what the cache holds: a read meanwhile is newer.
      bool any = false;
      bool global = false;
      for (const Check * c : changed) {
        if (c->kind == GLOBAL) {
          global = global || std::any_of(this->globalFiles_.begin(), this->globalFiles_.end(), [c](const auto & file) {
                     return file.first == c->path && file.second == c->was;
                   });
          continue;  // every top is read again below
        }
        if (c->kind == EXCLUDES) {
          const auto it = this->excludesFiles_.find(c->path);
          if (it != this->excludesFiles_.end() && it->second.stamp == c->was) {
            this->excludesFiles_.erase(it);
            for (const std::string & top : this->tops_) {
              Folder & f = this->folders_[top];
              if (f.topRead && f.config.excludesPath == c->path) {
                this->resetTop_(f);
                governed.push_back(top);
                any = true;
              }
            }
          }
          continue;
        }
        const auto it = this->folders_.find(c->folder);
        if (it == this->folders_.end()) {
          continue;
        }
        Folder & f = it->second;
        if (c->kind == GITIGNORE) {
          if (!f.gitignoreRead || f.gitignoreStamp != c->was) {
            continue;
          }
          f.gitignoreRead = false;
          f.gitignore = nullptr;
        } else if (c->kind == GIT) {
          if ((f.isTop == 1) != c->was.present) {
            continue;
          }
          this->setTop_(f, c->folder, !c->was.present);
        } else {
          if (std::none_of(f.topFiles.begin(), f.topFiles.end(), [c](const auto & file) {
                return file.first == c->path && file.second == c->was;
              })) {
            continue;
          }
          // Git writes its config for much (a branch's upstream, a remote): what the watcher reads may be the same.
          StampedFiles fresh;
          std::string gitDir;
          std::string commonDir;
          topDirs_(c->folder, fresh, gitDir, commonDir);
          if (
            this->topConfig_(c->folder, gitDir, commonDir, fresh) == f.config && restamp_(f.topFiles, fresh, c->path)
          ) {
            continue;
          }
          this->resetTop_(f);
        }
        governed.push_back(c->folder);
        any = true;
      }
      if (global) {
        StampedFiles fresh;
        const GitConfig now = this->readGlobal_(fresh);
        if (
          now.ignoreCase == this->global_.ignoreCase && now.hasExcludesFile == this->global_.hasExcludesFile &&
          now.excludesFile == this->global_.excludesFile
        ) {
          this->globalFiles_ = std::move(fresh);  // what every top read from it is the same
          global = false;
        }
      }
      if (global) {
        this->globalRead_ = false;
        this->global_ = GitConfig();
        this->globalFiles_.clear();
        this->excludesFiles_.clear();
        for (const std::string & top : this->tops_) {
          Folder & f = this->folders_[top];
          if (f.topRead) {
            this->resetTop_(f);
            governed.push_back(top);
            any = true;
          }
        }
      }
      if (any) {
        this->id_.store(nextId_(), std::memory_order_release);
      }
      return any;
    }

    /** Forget every file read, the global config included, each read again when next needed. Only on a cache no
     *  watcher shares: the frames a watcher's walks memoize stay keyed to its id. */
    void clear() {
      std::lock_guard<std::mutex> lk(this->mu_);
      this->folders_.clear();
      this->tops_.clear();
      this->unwatchedGitignores_.clear();
      this->excludesFiles_.clear();
      this->globalRead_ = false;
      this->global_ = GitConfig();
      this->globalFiles_.clear();
    }

   private:
    using StampedFiles = std::vector<std::pair<std::string, GitFileStamp>>;

    /** What a top's config gives the watcher: equal ones judge alike. */
    struct TopConfig {
      bool ignoreCase = false;  // core.ignoreCase
      bool worktreeConfig = false;  // config.worktree read
      std::string excludesPath;  // core.excludesFile resolved (excludesFiles_); empty: none

      bool operator==(const TopConfig & o) const {
        return this->ignoreCase == o.ignoreCase && this->worktreeConfig == o.worktreeConfig &&
          this->excludesPath == o.excludesPath;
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
      StampedFiles topFiles;  // the files a top's git directory gave: `.git`, commondir, info/exclude, config...
    };

    struct ExcludesFile {
      std::shared_ptr<const IgnoreRules> rules;
      GitFileStamp stamp;
    };

    /** The one writer of `isTop`: a change resets what the top's git directory gave and renews `id()`. Whether the
     *  backends' view changed: a known state, or a top a lookup (`lazy`) found before any backend saw it. */
    bool setTop_(Folder & f, const std::string & folder, bool top, bool lazy = false) {
      const int8_t was = f.isTop;
      const bool unseen = f.topUnseen;
      f.topUnseen = lazy && top;
      if (was == (top ? 1 : 0)) [[likely]] {
        return unseen;
      }
      f.isTop = top ? 1 : 0;
      if (top) {
        this->tops_.insert(folder);
      } else if (was == 1) {
        this->tops_.erase(folder);
      }
      if (was < 0) {
        return false;
      }
      this->resetTop_(f);
      this->id_.store(nextId_(), std::memory_order_release);
      return true;
    }

    /** What a top's git directory gave, read again when next needed. */
    static void resetTop_(Folder & f) {
      f.topRead = false;
      f.config = TopConfig();
      f.exclude = nullptr;
      f.excludesFile = nullptr;
      f.topFiles.clear();
    }

    static std::shared_ptr<const IgnoreRules> readRules_(
      const std::string & file, bool noFollow, GitFileStamp & stamp
    ) {
      std::string text;
      return git_read_file_(file, text, noFollow, &stamp) ? git_parse_rules_(text) : nullptr;
    }

    /** A top's frames, lowest first: core.excludesFile, then info/exclude (pushed even when empty: it marks the
     *  folders below as in a work tree). */
    void pushTop_(const std::string & top, Folder & f, std::vector<GitFrame> & out) {
      if (!f.topRead) {
        this->readTop_(top, f);
      }
      const uint32_t len = static_cast<uint32_t>(top.size());
      if (f.excludesFile) {
        out.push_back(GitFrame{f.excludesFile, len + 1, len, f.config.ignoreCase});
      }
      out.push_back(GitFrame{f.exclude, len + 1, len, f.config.ignoreCase});
    }

    /** A top's git directory (a worktree's `.git` file names it) and its common directory; the files read go to
     *  `files`. */
    static void topDirs_(const std::string & top, StampedFiles & files, std::string & gitDir, std::string & commonDir) {
      gitDir = top + "/.git";
      commonDir = gitDir;
      std::string text;
      if (
        git_read_file_(gitDir, text, false, &files.emplace_back(gitDir, GitFileStamp()).second) &&
        text.compare(0, 8, "gitdir: ") == 0
      ) {
        std::string named = text.substr(8);
        while (!named.empty() && (named.back() == '\n' || named.back() == '\r' || named.back() == ' ')) {
          named.pop_back();
        }
        gitDir = git_absolute_(named) ? named : top + "/" + named;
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
    }

    /** What a top's config gives: the common directory's config, then config.worktree under its
     *  extensions.worktreeConfig, over the global config; the files read go to `files`. */
    TopConfig topConfig_(
      const std::string & top, const std::string & gitDir, const std::string & commonDir, StampedFiles & files
    ) {
      if (!this->globalRead_) {
        this->globalRead_ = true;
        this->global_ = this->readGlobal_(this->globalFiles_);
      }
      GitConfig config = this->global_;
      config.worktreeConfig = false;  // honoured only in the repository's own config
      git_config_read_(commonDir + "/config", config, files.emplace_back(commonDir + "/config", GitFileStamp()).second);
      if (config.worktreeConfig) {
        const std::string worktree = gitDir + "/config.worktree";
        git_config_read_(worktree, config, files.emplace_back(worktree, GitFileStamp()).second);
      }
      TopConfig c;
      c.ignoreCase = config.ignoreCase == 1;
      c.worktreeConfig = config.worktreeConfig;
      if (!config.hasExcludesFile) {
        c.excludesPath = this->defaultExcludes_;
      } else if (config.excludesFile.compare(0, 2, "~/") == 0) {
        c.excludesPath = this->env_.home.empty() ? std::string() : this->env_.home + config.excludesFile.substr(1);
      } else if (!config.excludesFile.empty()) {
        c.excludesPath = git_absolute_(config.excludesFile) ? config.excludesFile : top + "/" + config.excludesFile;
      }
      return c;
    }

    /** A top's git directory read: info/exclude, its config, the excludes file it names. */
    void readTop_(const std::string & top, Folder & f) {
      f.topRead = true;
      f.topFiles.clear();
      std::string gitDir;
      std::string commonDir;
      topDirs_(top, f.topFiles, gitDir, commonDir);
      const std::string exclude = commonDir + "/info/exclude";
      f.exclude = readRules_(exclude, false, f.topFiles.emplace_back(exclude, GitFileStamp()).second);
      f.config = this->topConfig_(top, gitDir, commonDir, f.topFiles);
      if (!f.config.excludesPath.empty()) {
        auto it = this->excludesFiles_.find(f.config.excludesPath);
        if (it == this->excludesFiles_.end()) {
          ExcludesFile read;
          read.rules = readRules_(f.config.excludesPath, false, read.stamp);
          it = this->excludesFiles_.emplace(f.config.excludesPath, std::move(read)).first;
        }
        f.excludesFile = it->second.rules;
      }
    }

    /** The global config: GIT_CONFIG_GLOBAL, else XDG git/config then HOME's .gitconfig; the files read go to
     *  `files`. */
    GitConfig readGlobal_(StampedFiles & files) const {
      GitConfig global;
      const auto read = [&global, &files](const std::string & path) {
        git_config_read_(path, global, files.emplace_back(path, GitFileStamp()).second);
      };
      if (this->env_.hasConfigGlobal) {
        if (!this->env_.configGlobal.empty()) {
          read(this->env_.configGlobal);
        }
        return global;
      }
      if (!this->xdgGit_.empty()) {
        read(this->xdgGit_ + "/config");
      }
      if (!this->env_.home.empty()) {
        read(this->env_.home + "/.gitconfig");
      }
      return global;
    }

    /** `files` takes `fresh`'s stamps when it holds every file `fresh` read and `changed` is one of them (a re-read
     *  that gives what the cache holds). */
    static bool restamp_(StampedFiles & files, const StampedFiles & fresh, const std::string & changed) {
      if (std::none_of(fresh.begin(), fresh.end(), [&changed](const auto & file) {
            return file.first == changed;
          })) {
        return false;
      }
      std::vector<GitFileStamp *> into;
      for (const auto & file : fresh) {
        const auto it = std::find_if(files.begin(), files.end(), [&file](const auto & held) {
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
      Folder & f = this->folders_[folder];
      if (f.isTop < 0) {
        this->setTop_(f, folder, git_exists_(folder + "/.git"), true);
      }
      if (!f.gitignoreRead) {
        f.gitignoreRead = true;
        f.gitignore = readRules_(folder + "/.gitignore", true, f.gitignoreStamp);
      }
      return f;
    }

    /** The frames of the folders down to `path[0, len)` from the innermost top at or above `path[0, stopLen)`
     *  (a nested top below it starts its own frames, tagged with its own top). */
    void chainLocked_(const char * path, size_t len, size_t stopLen, std::vector<GitFrame> & out) {
      std::vector<size_t> ends;  // the folders from `path` up to that top
      std::string folder;
      for (size_t end = len;;) {
        folder.assign(path, end);
        ends.push_back(end);
        if (this->folderLocked_(folder).isTop == 1 && end <= stopLen) {
          break;
        }
        const size_t up = folder.rfind('/');
        if (up == std::string::npos || up == 0) {
          // No work tree holds the root: only the repositories nested below it have frames.
          while (!ends.empty() && this->folders_[std::string(path, ends.back())].isTop != 1) {
            ends.pop_back();
          }
          if (ends.empty()) {
            return;
          }
          break;
        }
        end = up;
      }
      bool inTree = false;  // below a top on this path
      for (size_t k = ends.size(); k-- > 0;) {
        folder.assign(path, ends[k]);
        Folder & f = this->folders_[folder];
        if (f.isTop == 1) {
          this->pushTop_(folder, f, out);
          inTree = true;
        } else if (!inTree) {
          continue;  // above every work tree on this path
        }
        if (f.gitignore) {
          out.push_back(GitFrame{f.gitignore, static_cast<uint32_t>(ends[k] + 1), out.back().top, out.back().fold});
        }
      }
    }

    static uint64_t nextId_() noexcept {
      static std::atomic<uint64_t> next{1};
      return next.fetch_add(1, std::memory_order_relaxed);
    }

    std::atomic<uint64_t> id_{nextId_()};
    const GitEnv env_;
    std::mutex mu_;
    std::unordered_map<std::string, Folder> folders_;
    std::set<std::string> tops_;  // the folders whose isTop is 1, in order: a walk's start finds those below it
    std::set<std::string> unwatchedGitignores_;  // folders whose `.gitignore` a walk judged ignored
    std::unordered_map<std::string, ExcludesFile> excludesFiles_;  // by resolved path
    bool globalRead_ = false;
    GitConfig global_;
    StampedFiles globalFiles_;  // the global config files read
    const std::string xdgGit_;  // XDG git/ (else HOME's .config/git), from env_
    const std::string defaultExcludes_;  // core.excludesFile unset: XDG git/ignore
  };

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
      const RawEvent & e = events[i];
      const std::string & p = e.path;
      if (e.isDir || p.size() < NAME || p.compare(p.size() - NAME, NAME, "/.gitignore") != 0) [[likely]] {
        continue;
      }
      if (std::any_of(treeRoots.begin(), treeRoots.end(), [&p](const std::string & r) {
            return r.size() < p.size() && watch_root_covers(r, p);
          })) {
        std::string folder(p, 0, watch_parent_folder_len(p));  // `/` keeps its slash, as the walks spell it
        git.forget(folder);
        any = true;
        if (dirs) {
          dirs->push_back(std::move(folder));
        }
      }
    }
    return any;
  }

}  // namespace fast_fs_hash

#endif
