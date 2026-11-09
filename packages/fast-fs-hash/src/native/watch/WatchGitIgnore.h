#ifndef _FAST_FS_HASH_WATCH_GIT_IGNORE_H
#define _FAST_FS_HASH_WATCH_GIT_IGNORE_H

#include "../includes.h"
#include "WatchGlob.h"

#include <atomic>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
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

  /** A regular file's bytes into `out`; false when it cannot be read (absent, a folder, unreadable, or with `noFollow`
   *  a symlink: git reads a tree's `.gitignore` only when it is a regular file). */
  inline bool git_read_file_(const std::string & path, std::string & out, bool noFollow = false) {
    out.clear();
#if defined(_WIN32)
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), nullptr, 0);
    std::wstring w(static_cast<size_t>(n > 0 ? n : 0), L'\0');
    if (n <= 0 || ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), &w[0], n) <= 0) {
      return false;
    }
    const DWORD attrs = ::GetFileAttributesW(w.c_str());
    const DWORD refused = FILE_ATTRIBUTE_DIRECTORY | (noFollow ? FILE_ATTRIBUTE_REPARSE_POINT : 0);
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & refused) != 0) {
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
      return false;
    }
    struct stat st;
    bool ok = ::fstat(fd, &st) == 0 && S_ISREG(st.st_mode);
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
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), nullptr, 0);
    std::wstring w(static_cast<size_t>(n > 0 ? n : 0), L'\0');
    return n > 0 && ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), &w[0], n) > 0 &&
      ::GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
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
   *  include directives are not followed. An absent or unreadable file sets nothing. */
  inline void git_config_read_(const std::string & path, GitConfig & c) {
    std::string text;
    if (!git_read_file_(path, text)) {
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
        for (++i; i < n && (std::isalnum(static_cast<unsigned char>(text[i])) || text[i] == '-' || text[i] == '.'); ++i) {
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

  /** The git ignore files a watcher reads, each parsed once and kept for its life: per folder whether it is a top and
   *  its `.gitignore`; per top its info/exclude, core.excludesFile and core.ignoreCase. Every access is under one
   *  mutex (walk threads, the FSEvents queue and the loop thread share it); an entry never changes once made. */
  class GitIgnoreCache : NonCopyable {
   public:
    explicit GitIgnoreCache(GitEnv env) : env_(std::move(env)) {}

    /** This cache among every one the process made, never reused: a per-thread memo of its frames keys on it. */
    uint64_t id() const noexcept { return this->id_; }

    /** A walk listed `folder` and saw whether it holds `.git` and `.gitignore` by name (no syscall more; the read
     *  decides whether that `.gitignore` counts): `frames`, its parent's, become those judging its entries (a top's
     *  start anew). False when they stay as they were. */
    bool listed(const std::string & folder, bool hasGit, bool hasGitignore, std::vector<GitFrame> & frames) {
      std::lock_guard<std::mutex> lk(this->mu_);
      Folder & f = this->folders_[folder];
      if (f.isTop < 0) {
        f.isTop = hasGit ? 1 : 0;
      }
      if (!f.gitignoreRead) {
        f.gitignoreRead = true;
        f.gitignore = hasGitignore ? this->readRules_(folder + "/.gitignore", true) : nullptr;
      }
      const bool top = f.isTop == 1;
      if (top) {
        frames.clear();
        this->pushTop_(folder, f, frames);
      }
      if (f.gitignore && !frames.empty()) {
        frames.push_back(
          GitFrame{f.gitignore.get(), static_cast<uint32_t>(folder.size() + 1), frames.back().top, frames.back().fold}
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

   private:
    struct Folder {
      int8_t isTop = -1;  // -1 not known yet
      bool gitignoreRead = false;
      bool topRead = false;
      bool ignoreCase = false;  // a top's core.ignoreCase
      std::shared_ptr<const IgnoreRules> gitignore;  // null: none
      std::shared_ptr<const IgnoreRules> exclude;  // a top's info/exclude; null: none
      std::shared_ptr<const IgnoreRules> excludesFile;  // a top's core.excludesFile; null: none
    };

    std::shared_ptr<const IgnoreRules> readRules_(const std::string & file, bool noFollow) {
      std::string text;
      return git_read_file_(file, text, noFollow) ? git_parse_rules_(text) : nullptr;
    }

    /** A top's frames, lowest first: core.excludesFile, then info/exclude (pushed even when empty: it marks the
     *  folders below as in a work tree). */
    void pushTop_(const std::string & top, Folder & f, std::vector<GitFrame> & out) {
      if (!f.topRead) {
        this->readTop_(top, f);
      }
      const uint32_t len = static_cast<uint32_t>(top.size());
      if (f.excludesFile) {
        out.push_back(GitFrame{f.excludesFile.get(), len + 1, len, f.ignoreCase});
      }
      out.push_back(GitFrame{f.exclude.get(), len + 1, len, f.ignoreCase});
    }

    /** A top's git directory (a worktree's `.git` file names it) and its common directory: info/exclude and the
     *  config there, config.worktree in the git directory, over the global config. */
    void readTop_(const std::string & top, Folder & f) {
      f.topRead = true;
      std::string gitDir = top + "/.git";
      std::string commonDir = gitDir;
      std::string text;
      if (git_read_file_(gitDir, text) && text.compare(0, 8, "gitdir: ") == 0) {
        std::string named = text.substr(8);
        while (!named.empty() && (named.back() == '\n' || named.back() == '\r' || named.back() == ' ')) {
          named.pop_back();
        }
        gitDir = git_absolute_(named) ? named : top + "/" + named;
        commonDir = gitDir;
        if (git_read_file_(gitDir + "/commondir", text)) {
          while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) {
            text.pop_back();
          }
          if (!text.empty()) {
            commonDir = git_absolute_(text) ? text : gitDir + "/" + text;
          }
        }
      }
      f.exclude = this->readRules_(commonDir + "/info/exclude", false);
      if (!this->globalRead_) {
        this->readGlobal_();
      }
      GitConfig config = this->global_;
      config.worktreeConfig = false;  // honoured only in the repository's own config
      git_config_read_(commonDir + "/config", config);
      if (config.worktreeConfig) {
        git_config_read_(gitDir + "/config.worktree", config);
      }
      f.ignoreCase = config.ignoreCase == 1;
      std::string excludes;
      if (!config.hasExcludesFile) {
        excludes = this->defaultExcludes_;
      } else if (config.excludesFile.compare(0, 2, "~/") == 0) {
        excludes = this->env_.home.empty() ? std::string() : this->env_.home + config.excludesFile.substr(1);
      } else if (!config.excludesFile.empty()) {
        excludes = git_absolute_(config.excludesFile) ? config.excludesFile : top + "/" + config.excludesFile;
      }
      if (!excludes.empty()) {
        auto it = this->excludesFiles_.find(excludes);
        if (it == this->excludesFiles_.end()) {
          it = this->excludesFiles_.emplace(excludes, this->readRules_(excludes, false)).first;
        }
        f.excludesFile = it->second;
      }
    }

    /** The global config (GIT_CONFIG_GLOBAL, else XDG git/config then HOME's .gitconfig) and the default excludes
     *  file (XDG git/ignore), read once as the first top needs them. */
    void readGlobal_() {
      this->globalRead_ = true;
      const std::string & home = this->env_.home;
      const std::string & xdg = this->env_.xdgConfigHome;
      const std::string xdgGit = !xdg.empty() ? xdg + "/git" : !home.empty() ? home + "/.config/git" : "";
      if (!xdgGit.empty()) {
        this->defaultExcludes_ = xdgGit + "/ignore";
      }
      if (this->env_.hasConfigGlobal) {
        if (!this->env_.configGlobal.empty()) {
          git_config_read_(this->env_.configGlobal, this->global_);
        }
        return;
      }
      if (!xdgGit.empty()) {
        git_config_read_(xdgGit + "/config", this->global_);
      }
      if (!home.empty()) {
        git_config_read_(home + "/.gitconfig", this->global_);
      }
    }

    Folder & folderLocked_(const std::string & folder) {
      Folder & f = this->folders_[folder];
      if (f.isTop < 0) {
        f.isTop = git_exists_(folder + "/.git") ? 1 : 0;
      }
      if (!f.gitignoreRead) {
        f.gitignoreRead = true;
        f.gitignore = this->readRules_(folder + "/.gitignore", true);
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
          out.push_back(GitFrame{f.gitignore.get(), static_cast<uint32_t>(ends[k] + 1), out.back().top, out.back().fold});
        }
      }
    }

    static uint64_t nextId_() noexcept {
      static std::atomic<uint64_t> next{1};
      return next.fetch_add(1, std::memory_order_relaxed);
    }

    const uint64_t id_ = nextId_();
    const GitEnv env_;
    std::mutex mu_;
    std::unordered_map<std::string, Folder> folders_;
    std::unordered_map<std::string, std::shared_ptr<const IgnoreRules>> excludesFiles_;  // by resolved path
    bool globalRead_ = false;
    GitConfig global_;
    std::string defaultExcludes_;
  };

}  // namespace fast_fs_hash

#endif
