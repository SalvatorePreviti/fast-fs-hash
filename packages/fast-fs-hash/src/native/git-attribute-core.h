/**
 * git-attribute-core.h — a work tree's attributes files read in git's order (attr.c), at each query, keeping nothing:
 * the reader git_status_run (what a conversion may change) and git_attribute_run (an attribute's value) share.
 */

#ifndef _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H
#define _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H

#include "core/NonCopyable.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchGitState.h"
#include "watch/WatchGlob.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The work tree a query asks about: its git directories, and git's system files and config for it. */
  struct GitQueryTree {
    std::string top;
    std::string gitDir;
    std::string commonDir;
    std::string xdgGit;
    GitSystemFiles system;
    GitConfig config;

    /** Reads them for the innermost work tree holding `root`; false when there is none. Walks PATH: called on the
     *  thread running the query. */
    bool read(const std::string & root, const GitEnv & env) {
      const std::vector<std::string> tops = git_work_tree_tops({root});
      if (tops.empty()) {
        return false;
      }
      this->top = tops.front();
      GitStampedFiles files;
      git_top_dirs_(this->top, files, this->gitDir, this->commonDir);
      this->xdgGit = git_xdg_dir_(env);
      this->system = git_system_files_(env);
      git_read_configs_(env, this->system, this->xdgGit, this->config, files, this->gitDir, this->commonDir);
      return true;
    }

    /** Whether `path` lies below the top. */
    bool holds(const std::string & path) const noexcept {
      const size_t len = this->top.size();
      return path.size() > len + 1 && path[len] == '/' && path.compare(0, len, this->top) == 0;
    }

    size_t oidSize() const noexcept { return this->config.sha256 ? 32 : 20; }
  };

  // An attribute's state as git check-attr prints it. A line's state is one of these very views, or a view of its
  // text: the address tells `x` from `x=set`, as only the first expands a macro.
  inline constexpr std::string_view GIT_ATTRIBUTE_SET = "set";
  inline constexpr std::string_view GIT_ATTRIBUTE_UNSET = "unset";
  inline constexpr std::string_view GIT_ATTRIBUTE_UNSPECIFIED = "unspecified";

  inline constexpr std::string_view GIT_ATTRIBUTE_BLANK = " \t\r\n";
  inline constexpr std::string_view GIT_ATTRIBUTE_MACRO = "[attr]";
  inline constexpr std::string_view GIT_ATTRIBUTE_RESERVED = "builtin_";  // computed by git, set by no line
  inline constexpr std::string_view GIT_ATTRIBUTE_BUILTIN = "[attr]binary -diff -merge -text";
  inline constexpr size_t GIT_ATTRIBUTE_MAX_LINE = 2048;  // git ignores a line this long

  /** Whether `name` is one git check-attr accepts. */
  inline bool git_attribute_name_valid(std::string_view name) noexcept {
    return !name.empty() && name[0] != '-' && std::ranges::all_of(name, [](char byte) {
      return (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') || (byte >= '0' && byte <= '9') ||
        byte == '-' || byte == '.' || byte == '_';
    });
  }

  /** One line of an attributes file. */
  struct GitAttributeLine {
    std::string name;  // the pattern, or the macro it defines
    bool macro = false;
    std::vector<std::pair<std::string_view, std::string_view>> states;  // each attribute named, with its state
  };

  /** A C-quoted string at the start of `text` into `out`: the length read, its quotes included, 0 when malformed. */
  inline size_t git_unquote_(std::string_view text, std::string & out) {
    constexpr std::string_view letters = "abfnrtv\\\"";
    constexpr std::string_view bytes = "\a\b\f\n\r\t\v\\\"";
    const auto octal = [&](size_t i, char last) {
      return i < text.size() && text[i] >= '0' && text[i] <= last;
    };
    out.clear();
    for (size_t i = 1; i < text.size(); ++i) {
      if (text[i] == '"') {
        return i + 1;
      }
      if (text[i] != '\\') {
        out.push_back(text[i]);
      } else if (++i == text.size()) {
        return 0;
      } else if (const size_t letter = letters.find(text[i]); letter != std::string_view::npos) {
        out.push_back(bytes[letter]);
      } else if (octal(i, '3') && octal(i + 1, '7') && octal(i + 2, '7')) {
        out.push_back(static_cast<char>(((text[i] - '0') * 64) + ((text[i + 1] - '0') * 8) + (text[i + 2] - '0')));
        i += 2;
      } else {
        return 0;
      }
    }
    return 0;
  }

  /** Parses `line` into `out`, its states viewing `line`; false for one git ignores whole: blank, a comment, too long,
   * an attribute name it refuses. */
  inline bool git_attribute_line_(std::string_view line, GitAttributeLine & out) {
    line = line.substr(0, line.find('\0'));
    const size_t start = line.find_first_not_of(GIT_ATTRIBUTE_BLANK);
    if (start == std::string_view::npos || line[start] == '#' || line.size() >= GIT_ATTRIBUTE_MAX_LINE) {
      return false;
    }
    line.remove_prefix(start);
    size_t end = line[0] == '"' ? git_unquote_(line, out.name) : 0;
    if (end == 0) {
      end = std::min(line.find_first_of(GIT_ATTRIBUTE_BLANK), line.size());
      out.name = line.substr(0, end);
    }
    const auto valid = [](std::string_view name) {
      return git_attribute_name_valid(name) && !name.starts_with(GIT_ATTRIBUTE_RESERVED);
    };
    out.macro = out.name.size() > GIT_ATTRIBUTE_MACRO.size() && out.name.starts_with(GIT_ATTRIBUTE_MACRO);
    if (out.macro) {
      out.name.erase(0, GIT_ATTRIBUTE_MACRO.size());
      if (!valid(out.name)) {
        return false;
      }
    }
    out.states.clear();
    for (;;) {
      const size_t from = line.find_first_not_of(GIT_ATTRIBUTE_BLANK, end);
      if (from == std::string_view::npos) {
        return true;
      }
      end = std::min(line.find_first_of(GIT_ATTRIBUTE_BLANK, from), line.size());
      const std::string_view state = line.substr(from, end - from);
      const size_t equals = state.find('=');
      const bool prefixed = state[0] == '-' || state[0] == '!';
      const std::string_view name = state.substr(0, equals).substr(prefixed ? 1 : 0);
      if (!valid(name)) {
        return false;
      }
      std::string_view value = GIT_ATTRIBUTE_SET;
      if (prefixed) {
        value = state[0] == '-' ? GIT_ATTRIBUTE_UNSET : GIT_ATTRIBUTE_UNSPECIFIED;
      } else if (equals != std::string_view::npos) {
        value = state.substr(equals + 1);
      }
      out.states.emplace_back(name, value);
    }
  }

  // What git's add may do to a file's bytes: nothing, only CRLF into LF, or more (a filter, an encoding, ident).
  inline constexpr uint8_t GIT_CONVERTS_NONE = 0;
  inline constexpr uint8_t GIT_CONVERTS_EOL = 1;
  inline constexpr uint8_t GIT_CONVERTS_MORE = 2;

  /** A state an attribute takes: its slot in GitAttributeValues, the state. */
  using GitAttributeSet = std::pair<size_t, std::string_view>;

  struct GitAttributeRule {
    IgnorePattern pattern;
    std::vector<GitAttributeSet> sets;
  };

  /** An attributes file read: its text (empty when it has none), and what the query asking derives from it once. */
  struct GitAttributeFile {
    std::string text;
    bool onlyGit = false;  // git reads another copy, from the index
    uint8_t converts = GIT_CONVERTS_NONE;  // GitConversions
    std::vector<GitAttributeRule> rules;  // GitAttributeValues
  };

  /** Where git reads a work tree's attributes: `info_` decides first, then each folder's file from the path's folder up
   *  to the top, then `outer_` from its last to its first. */
  class GitAttributeFiles : NonCopyable {
   public:
    /** Whether the index holds a file (a symlink's blob, its target, sets no attribute) of this name from the top. */
    using InIndex = std::function<bool(const std::string & name)>;

   protected:
    GitAttributeFiles(const GitQueryTree & tree, const GitEnv & env, InIndex inIndex) :
      tree_(tree), inIndex_(std::move(inIndex)), onlyGit_(tree.config.attrTree) {
      for (const std::string & file : tree.system.attributes) {
        this->addOuter_(file);
      }
      const std::string & named = tree.config.attributesFile;
      if (!tree.config.hasAttributesFile) {
        if (!tree.xdgGit.empty()) {
          this->addOuter_(tree.xdgGit + "/attributes");
        }
      } else if (named.starts_with("~/")) {
        if (!env.home.empty()) {
          this->addOuter_(env.home + named.substr(1));
        }
      } else if (named.starts_with('~') || named.starts_with("%(prefix)/")) {
        this->onlyGit_ = true;  // another user's home, or where git is installed
      } else {
        this->addOuter_(git_absolute_(named) ? named : tree.top + "/" + named);
      }
      git_read_file_(tree.commonDir + "/info/attributes", this->info_.text);
    }

    /** The file of the folder named by `path`'s first `len` bytes; second: read by this call. */
    std::pair<GitAttributeFile &, bool> folder_(const std::string & path, size_t len) {
      this->key_.assign(path, 0, len).append("/.gitattributes");
      const auto [it, added] = this->folders_.try_emplace(this->key_);
      if (added && !git_read_file_(this->key_, it->second.text, true)) {
        it->second.text.clear();
        it->second.onlyGit = this->inIndex_(this->key_.substr(this->tree_.top.size() + 1));
      }
      return {it->second, added};
    }

    // NOLINTBEGIN(cppcoreguidelines-non-private-member-variables-in-classes)
    // NOLINTNEXTLINE(cppcoreguidelines-avoid-const-or-ref-data-members): lives on its query's stack only
    const GitQueryTree & tree_;
    InIndex inIndex_;
    std::vector<GitAttributeFile> outer_;  // the system files, then core.attributesFile
    GitAttributeFile info_;
    bool onlyGit_;  // git reads a file this cannot find, for every path
    // NOLINTEND(cppcoreguidelines-non-private-member-variables-in-classes)

   private:
    void addOuter_(const std::string & path) { git_read_file_(path, this->outer_.emplace_back().text); }

    std::unordered_map<std::string, GitAttributeFile> folders_;  // by path
    std::string key_;
  };

  /** What git's add may do to a path's bytes (convert_to_git), told from the attribute names its files hold and never
   *  from their patterns: it errs on the side of a conversion, at no cost per line and path. */
  class GitConversions : GitAttributeFiles {
   public:
    GitConversions(const GitQueryTree & tree, const GitEnv & env, InIndex inIndex) :
      GitAttributeFiles(tree, env, std::move(inIndex)) {
      int8_t autocrlf = tree.config.autocrlf;
#ifdef _WIN32
      autocrlf = autocrlf == -1 ? 1 : autocrlf;  // Git for Windows' system config sets core.autocrlf
#endif
      this->base_ = autocrlf == 1 ? GIT_CONVERTS_EOL : GIT_CONVERTS_NONE;
      for (const GitAttributeFile & file : this->outer_) {
        this->base_ = std::max(this->base_, level_(file));
      }
      this->base_ = this->onlyGit_ ? GIT_CONVERTS_MORE : std::max(this->base_, level_(this->info_));
    }

    /** GIT_CONVERTS_* for `path`, below the top. */
    uint8_t of(const std::string & path) {
      uint8_t level = this->base_;
      for (size_t slash = this->tree_.top.size(); level != GIT_CONVERTS_MORE && slash != std::string::npos;
           slash = path.find('/', slash + 1)) {
        const auto [file, added] = this->folder_(path, slash);
        if (added) {
          file.converts = level_(file);
        }
        level = std::max(level, file.converts);
      }
      return level;
    }

   private:
    static uint8_t level_(const GitAttributeFile & file) {
      const auto names = [&](std::string_view word) {
        return file.text.find(word) != std::string::npos;
      };
      if (file.onlyGit || names("filter") || names("ident") || names("working-tree-encoding") || names("[attr]")) {
        return GIT_CONVERTS_MORE;
      }
      // A line-ending rule converts CRLF; a file naming none (diff=, merge=, export-ignore, binary) converts nothing.
      // -text: no conversion, erring safe.
      return names("text") || names("eol") || names("crlf") ? GIT_CONVERTS_EOL : GIT_CONVERTS_NONE;
    }

    uint8_t base_;
  };

  /** One attribute's state for each path asked (attr.c's collect_some_attrs). */
  class GitAttributeValues : GitAttributeFiles {
   public:
    GitAttributeValues(const GitQueryTree & tree, const GitEnv & env, InIndex inIndex, const std::string & name) :
      GitAttributeFiles(tree, env, std::move(inIndex)), slots_{Slot{.name = name}} {
      GitAttributeFile & top = this->folder_(tree.top, tree.top.size()).first;
      this->onlyGit_ = this->onlyGit_ || top.onlyGit;  // it may define a macro any line sets
      if (this->onlyGit_) {
        return;
      }
      // A macro's definition is the first in git's order, in one file the last.
      std::vector<GitAttributeLine> macros;
      GitAttributeLine line;
      const auto define = [&](std::string_view text) {
        const auto stronger = static_cast<std::ptrdiff_t>(macros.size());
        git_each_line_(text, [&](std::string_view each) {
          if (!git_attribute_line_(each, line) || !line.macro) {
            return;
          }
          const auto at = std::ranges::find(macros, line.name, &GitAttributeLine::name);
          if (at == macros.end()) {
            macros.push_back(line);
          } else if (at - macros.begin() >= stronger) {
            *at = line;
          }
        });
      };
      define(this->info_.text);
      define(top.text);
      for (size_t i = this->outer_.size(); i-- > 0;) {
        define(this->outer_[i].text);
      }
      define(GIT_ATTRIBUTE_BUILTIN);
      // A slot for each macro whose expansion reaches the attribute: no other name's state can change the answer.
      for (size_t known = 0; known != this->slots_.size();) {
        known = this->slots_.size();
        for (const GitAttributeLine & macro : macros) {
          if (this->slot_(macro.name) == this->slots_.size() && !this->sets_(macro).empty()) {
            this->slots_.push_back(Slot{.name = macro.name});
          }
        }
      }
      for (const GitAttributeLine & macro : macros) {
        if (const size_t slot = this->slot_(macro.name); slot != this->slots_.size()) {
          this->slots_[slot].expansion = this->sets_(macro);
        }
      }
      this->parse_(top);
      this->parse_(this->info_);
      for (GitAttributeFile & file : this->outer_) {
        this->parse_(file);
      }
    }

    /** `path`'s state (below the top), valid while this lives; a null view when only git can tell. */
    std::string_view of(const std::string & path) {
      if (this->onlyGit_) {
        return {};
      }
      for (Slot & slot : this->slots_) {
        slot.state = {};
      }
      const size_t top = this->tree_.top.size();
      const size_t name = path.rfind('/') + 1;
      if (this->decide_(this->info_, path, top + 1, name)) {
        return this->slots_[0].state;
      }
      for (size_t slash = name - 1;; slash = path.rfind('/', slash - 1)) {
        const auto [file, added] = this->folder_(path, slash);
        if (file.onlyGit) {
          return {};
        }
        if (added) {
          this->parse_(file);
        }
        if (this->decide_(file, path, slash + 1, name)) {
          return this->slots_[0].state;
        }
        if (slash == top) {
          break;
        }
      }
      for (size_t i = this->outer_.size(); i-- > 0;) {
        if (this->decide_(this->outer_[i], path, top + 1, name)) {
          return this->slots_[0].state;
        }
      }
      return GIT_ATTRIBUTE_UNSPECIFIED;
    }

   private:
    /** The attribute asked (the first), or a macro that may set it. */
    struct Slot {
      std::string name;
      std::vector<GitAttributeSet> expansion{};
      std::string_view state{};  // the path's, null while no line set it
    };

    /** `name`'s slot, else their count. */
    size_t slot_(std::string_view name) const noexcept {
      return static_cast<size_t>(std::ranges::find(this->slots_, name, &Slot::name) - this->slots_.begin());
    }

    std::vector<GitAttributeSet> sets_(const GitAttributeLine & line) const {
      std::vector<GitAttributeSet> sets;
      for (const auto & [name, state] : line.states) {
        if (const size_t slot = this->slot_(name); slot != this->slots_.size()) {
          sets.emplace_back(slot, state);
        }
      }
      return sets;
    }

    /** `file`'s lines that set a slot: git ignores a negative pattern, and a macro in a file below the top (the
     *  constructor defines the others); a pattern ending in `/` matches none of the paths, which never do. */
    void parse_(GitAttributeFile & file) {
      git_each_line_(file.text, [&](std::string_view each) {
        if (!git_attribute_line_(each, this->line_) || this->line_.macro) {
          return;
        }
        GitAttributeRule rule{.sets = this->sets_(this->line_)};
        const std::string & pattern = this->line_.name;
        if (!rule.sets.empty() && !pattern.starts_with('!') && rule.pattern.parse(pattern)) {
          file.rules.push_back(std::move(rule));
        }
      });
    }

    /** Applies `file`'s rules to `path`, its names from the file's folder starting at `base`, its last one at `name`;
     *  whether the attribute is decided. */
    bool decide_(const GitAttributeFile & file, const std::string & path, size_t base, size_t name) {
      const bool fold = this->tree_.config.ignoreCase == 1;
      for (size_t i = file.rules.size(); i-- > 0;) {
        const GitAttributeRule & rule = file.rules[i];
        const size_t from = rule.pattern.anchored ? base : name;
        if (rule.pattern.matches(path.c_str() + from, path.size() - from, fold)) {
          this->apply_(rule.sets);
          if (this->slots_[0].state.data() != nullptr) {
            return true;
          }
        }
      }
      return false;
    }

    // NOLINTNEXTLINE(misc-no-recursion): each slot is set once, so it ends
    void apply_(const std::vector<GitAttributeSet> & sets) {
      for (size_t i = sets.size(); i-- > 0;) {
        Slot & slot = this->slots_[sets[i].first];
        if (slot.state.data() == nullptr) {
          slot.state = sets[i].second;
          if (slot.state.data() == GIT_ATTRIBUTE_SET.data()) {
            this->apply_(slot.expansion);
          }
        }
      }
    }

    std::vector<Slot> slots_;
    GitAttributeLine line_;
  };

  /** The state of the attribute `name` for each of `paths` (absolute, `/`-separated) into `out`, in order, in the work
   *  tree holding `root`; none when only git can tell. */
  inline void git_attribute_run(
    const std::string & root,
    const std::vector<std::string> & paths,
    const std::string & name,
    const GitEnv & env,
    std::vector<std::optional<std::string>> & out
  ) {
    out.assign(paths.size(), std::nullopt);
    GitQueryTree tree;
    if (paths.empty() || name.starts_with(GIT_ATTRIBUTE_RESERVED) || !tree.read(root, env)) {
      return;
    }
    std::unordered_set<std::string> indexed;
    if (
      !git_index_each_(
        tree.gitDir,
        tree.oidSize(),
        [&](const std::string & entryName, const GitIndexEntry & entry) {
          if (entryName.ends_with(".gitattributes") && (entry.mode() >> 12) == GIT_MODE_TYPE_FILE) {
            indexed.insert(entryName);
          }
        }
      ) &&
      (git_exists_(tree.gitDir + "/index") || !git_exists_(tree.gitDir))
    ) {
      return;  // an index it cannot read, or no git directory (a worktree's pruned)
    }
    GitAttributeValues values(
      tree,
      env,
      [&](const std::string & file) {
        return indexed.contains(file);
      },
      name
    );
    for (size_t i = 0; i < paths.size(); ++i) {
      if (!tree.holds(paths[i])) {
        continue;
      }
      if (const std::string_view state = values.of(paths[i]); state.data() != nullptr) {
        out[i] = state;
      }
    }
  }

}  // namespace fast_fs_hash

#endif
