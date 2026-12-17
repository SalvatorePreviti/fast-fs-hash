/**
 * git-attribute-core.h — a work tree's attributes files read in git's order (attr.c), at each query, keeping nothing:
 * the reader git_status_run (what a conversion may change) and git_attribute_run (an attribute's value) share.
 */

#ifndef _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H
#define _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"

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

    /** Reads them for the innermost work tree holding `root`, every config entry to `entries` when given; false when
     *  there is none. Walks PATH, unless `entries` are of the repository's own files: called on the thread running the
     *  query. */
    bool read(const std::string & root, const GitEnv & env, GitConfigEntries * entries = nullptr) {
      const std::vector<std::string> tops = git_work_tree_tops({root}, env.ceilings);
      if (tops.empty()) {
        return false;
      }
      this->top = tops.front();
      GitStampedFiles files;
      git_top_dirs_(this->top, files, this->gitDir, this->commonDir);
      if (entries == nullptr || entries->of == GitConfigFiles::ALL) {
        this->xdgGit = git_xdg_dir_(env);
        this->system = git_system_files_(env);
      }
      git_read_configs_(env, this->system, this->xdgGit, this->config, files, this->gitDir, this->commonDir, entries);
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

  /** A state an attribute takes: its slot in GitAttributeValues, the state. */
  using GitAttributeSet = std::pair<size_t, std::string_view>;

  struct GitAttributeRule {
    IgnorePattern pattern;
    std::vector<GitAttributeSet> sets;
  };

  /** An attributes file read: its text (empty when it has none), and its lines that may set an attribute asked. */
  struct GitAttributeFile {
    std::string text;
    bool onlyGit = false;  // git reads another copy, from the index
    std::vector<GitAttributeRule> rules;
  };

  /** Some attributes' states for each path asked (attr.c's collect_some_attrs): `info/attributes` decides first, then
   * each folder's file from the path's folder up to the top, then `outer_` from its last to its first. */
  class GitAttributeValues : NonCopyable {
   public:
    /** Whether the index holds, or may hold, a file (a symlink's blob, its target, sets no attribute) of this name
     *  from the top. */
    using InIndex = std::function<bool(const std::string & name)>;

    GitAttributeValues(
      const GitQueryTree & tree, const GitEnv & env, InIndex inIndex, std::vector<std::string_view> names
    ) :
      tree_(tree), inIndex_(std::move(inIndex)), asked_(names.size()), onlyGit_(tree.config.attrTree) {
      for (const std::string & file : tree.system.attributes) {
        this->addOuter_(file);
      }
      GitStampedFiles stamps;
      const std::optional<std::string> file = git_core_file_(
        tree.config.hasAttributesFile ? &tree.config.attributesFile : nullptr,
        tree.xdgGit.empty() ? std::string() : tree.xdgGit + "/attributes",
        env.home,
        tree.top,
        stamps
      );
      GitAttributeFile & top = this->folder_(tree.top, tree.top.size()).first;
      this->onlyGit_ = this->onlyGit_ || !file || top.onlyGit;  // the top's may define a macro any line sets
      if (this->onlyGit_) {
        return;
      }
      if (!file->empty()) {
        this->addOuter_(*file);
      }
      git_read_file_(tree.commonDir + "/info/attributes", this->info_.text);
      // A macro's definition is the first in git's order, in one file the last.
      std::vector<GitAttributeLine> macros;
      std::unordered_map<std::string, size_t> defined;  // a macro's name: its index in `macros`
      GitAttributeLine line;
      const auto define = [&](std::string_view text) {
        const size_t stronger = macros.size();
        git_each_line_(text, [&](std::string_view each) {
          if (!git_attribute_line_(each, line) || !line.macro) {
            return;
          }
          const auto [at, added] = defined.try_emplace(line.name, macros.size());
          if (added) {
            macros.push_back(line);
          } else if (at->second >= stronger) {
            macros[at->second] = line;
          }
        });
      };
      define(this->info_.text);
      define(top.text);
      for (size_t i = this->outer_.size(); i-- > 0;) {
        define(this->outer_[i].text);
      }
      define(GIT_ATTRIBUTE_BUILTIN);
      // A slot for each attribute asked, then each macro whose expansion reaches one: no other name's state can change
      // an answer.
      std::unordered_map<std::string_view, std::vector<size_t>> setters;  // a name: the macros that set it
      for (size_t i = 0; i < macros.size(); ++i) {
        for (const auto & state : macros[i].states) {
          setters[state.first].push_back(i);
        }
      }
      for (size_t slot = 0; slot < names.size(); ++slot) {
        this->slotOf_.emplace(names[slot], slot);
      }
      for (size_t slot = 0; slot < names.size(); ++slot) {
        if (const auto found = setters.find(names[slot]); found != setters.end()) {
          for (const size_t macro : found->second) {
            if (this->slotOf_.try_emplace(macros[macro].name, names.size()).second) {
              names.push_back(macros[macro].name);
            }
          }
        }
      }
      this->slots_.resize(names.size());
      for (size_t slot = 0; slot < names.size(); ++slot) {
        if (const auto at = defined.find(std::string(names[slot])); at != defined.end()) {
          this->slots_[slot].expansion = this->sets_(macros[at->second]);
        }
      }
      this->parse_(top);
      this->parse_(this->info_);
      for (GitAttributeFile & file : this->outer_) {
        this->parse_(file);
      }
    }

    /** Finds the states of `path`, below the top; false when only git can tell them. */
    bool resolve(const std::string & path) {
      if (this->onlyGit_) {
        return false;
      }
      for (Slot & slot : this->slots_) {
        slot.state = {};
      }
      this->undecided_ = this->asked_;
      const size_t top = this->tree_.top.size();
      const size_t name = path.rfind('/') + 1;
      if (this->decide_(this->info_, path, top + 1, name)) {
        return true;
      }
      for (size_t slash = name - 1;; slash = path.rfind('/', slash - 1)) {
        const auto [file, added] = this->folder_(path, slash);
        if (file.onlyGit) {
          return false;
        }
        if (added) {
          this->parse_(file);
        }
        if (this->decide_(file, path, slash + 1, name)) {
          return true;
        }
        if (slash == top) {
          break;
        }
      }
      for (size_t i = this->outer_.size(); i-- > 0;) {
        if (this->decide_(this->outer_[i], path, top + 1, name)) {
          return true;
        }
      }
      return true;
    }

    /** The state of the `i`th name asked for the path last resolved, valid while this lives; a null view where no line
     *  sets it. */
    std::string_view state(size_t i) const noexcept { return this->slots_[i].state; }

   private:
    /** An attribute asked (the first ones), or a macro that may set one. */
    struct Slot {
      std::vector<GitAttributeSet> expansion;
      std::string_view state;  // the path's, null while no line set it
    };

    void addOuter_(const std::string & path) { git_read_file_(path, this->outer_.emplace_back().text); }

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

    std::vector<GitAttributeSet> sets_(const GitAttributeLine & line) const {
      std::vector<GitAttributeSet> sets;
      for (const auto & [name, state] : line.states) {
        if (const auto slot = this->slotOf_.find(std::string(name)); slot != this->slotOf_.end()) {
          sets.emplace_back(slot->second, state);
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
     *  whether every attribute asked is decided. */
    bool decide_(const GitAttributeFile & file, const std::string & path, size_t base, size_t name) {
      const bool fold = this->tree_.config.ignoreCase == 1;
      for (size_t i = file.rules.size(); i-- > 0;) {
        const GitAttributeRule & rule = file.rules[i];
        const size_t from = rule.pattern.anchored ? base : name;
        if (rule.pattern.matches(path.c_str() + from, path.size() - from, fold)) {
          this->apply_(rule.sets);
          if (this->undecided_ == 0) {
            return true;
          }
        }
      }
      return false;
    }

    /** Sets each slot of `sets` not set yet, the last first, a macro's expansion right after it: by a list, as a chain
     *  of macros may be longer than the stack. */
    void apply_(const std::vector<GitAttributeSet> & sets) {
      this->pending_.assign(sets.begin(), sets.end());
      while (!this->pending_.empty()) {
        const auto [index, state] = this->pending_.back();
        this->pending_.pop_back();
        Slot & slot = this->slots_[index];
        if (slot.state.data() == nullptr) {
          slot.state = state;
          this->undecided_ -= index < this->asked_ ? 1 : 0;
          if (state.data() == GIT_ATTRIBUTE_SET.data()) {
            this->pending_.insert(this->pending_.end(), slot.expansion.begin(), slot.expansion.end());
          }
        }
      }
    }

    // NOLINTNEXTLINE(cppcoreguidelines-avoid-const-or-ref-data-members): lives on its query's stack only
    const GitQueryTree & tree_;
    InIndex inIndex_;
    size_t asked_;  // the first slots
    size_t undecided_ = 0;  // of them, for the path being resolved
    bool onlyGit_;  // git reads a file this cannot find, for every path
    std::vector<GitAttributeFile> outer_;  // the system files, then core.attributesFile
    GitAttributeFile info_;
    std::unordered_map<std::string, GitAttributeFile> folders_;  // by path
    std::string key_;
    std::unordered_map<std::string, size_t> slotOf_;  // by name
    std::vector<Slot> slots_;
    std::vector<GitAttributeSet> pending_;  // apply_'s
    GitAttributeLine line_;
  };

  // What git's add may do to a file's bytes: nothing, only CRLF into LF, or more (a filter, an encoding, ident).
  inline constexpr uint8_t GIT_CONVERTS_NONE = 0;
  inline constexpr uint8_t GIT_CONVERTS_EOL = 1;
  inline constexpr uint8_t GIT_CONVERTS_MORE = 2;

  /** What git's add may do to a path's bytes, by its attributes and core.autocrlf (convert.c's convert_attrs). */
  class GitConversions {
   public:
    GitConversions(const GitQueryTree & tree, const GitEnv & env, GitAttributeValues::InIndex inIndex) :
      values_(tree, env, std::move(inIndex), {"filter", "ident", "working-tree-encoding", "text", "crlf", "eol"}),
#ifdef _WIN32
      autocrlf_(tree.config.autocrlf != 0) {  // Git for Windows' system config sets it
#else
      autocrlf_(tree.config.autocrlf == 1) {
#endif
    }

    /** GIT_CONVERTS_* for `path`, below the top. */
    uint8_t of(const std::string & path) {
      if (!this->values_.resolve(path)) {
        return GIT_CONVERTS_MORE;
      }
      if (
        isValue_(this->values_.state(0)) || is_(this->values_.state(1), GIT_ATTRIBUTE_SET) ||
        encodes_(this->values_.state(2))
      ) {
        return GIT_CONVERTS_MORE;
      }
      int8_t text = text_(this->values_.state(3));
      text = text < 0 ? text_(this->values_.state(4)) : text;
      const std::string_view eol = this->values_.state(5);
      if (text < 0 && (eol == "lf" || eol == "crlf")) {
        text = 1;
      }
      return text > 0 || (text < 0 && this->autocrlf_) ? GIT_CONVERTS_EOL : GIT_CONVERTS_NONE;
    }

   private:
    /** Whether `state` is that one of git's three, and no value spelled alike. */
    static bool is_(std::string_view state, std::string_view which) noexcept { return state.data() == which.data(); }

    static bool isValue_(std::string_view state) noexcept {
      return state.data() != nullptr && !is_(state, GIT_ATTRIBUTE_SET) && !is_(state, GIT_ATTRIBUTE_UNSET) &&
        !is_(state, GIT_ATTRIBUTE_UNSPECIFIED);
    }

    /** `text` or its old name `crlf`: 1 a text file, or one git tells by its content, 0 none, -1 not said. */
    static int8_t text_(std::string_view state) noexcept {
      if (is_(state, GIT_ATTRIBUTE_UNSET)) {
        return 0;
      }
      return is_(state, GIT_ATTRIBUTE_SET) || state == "auto" || state == "input" ? 1 : -1;
    }

    /** Whether git decodes a file of this `working-tree-encoding` (git_path_check_encoding): one named, but UTF-8; on
     *  one set with no name it stops. */
    static bool encodes_(std::string_view state) noexcept {
      if (!isValue_(state)) {
        return is_(state, GIT_ATTRIBUTE_SET);
      }
      return !state.empty() && !(state.size() == 5 && watch_equal_n(state.data(), "utf-8", 5, true)) &&
        !(state.size() == 4 && watch_equal_n(state.data(), "utf8", 4, true));
    }

    GitAttributeValues values_;
    bool autocrlf_;  // core.autocrlf true or input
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
    std::unordered_set<std::string> sparse;  // a sparse index's folders, `/` at the end: what they hold it does not say
    if (
      !git_index_each_(
        tree.gitDir,
        tree.oidSize(),
        [&](const std::string & entryName, const GitIndexEntry & entry) {
          if (entryName.ends_with(".gitattributes") && (entry.mode() >> 12) == GIT_MODE_TYPE_FILE) {
            indexed.insert(entryName);
          } else if ((entry.mode() >> 12) == GIT_MODE_TYPE_FOLDER) {
            sparse.insert(entryName);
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
        bool found = indexed.contains(file);
        for (size_t slash = file.find('/'); !found && !sparse.empty() && slash != std::string::npos;
             slash = file.find('/', slash + 1)) {
          found = sparse.contains(file.substr(0, slash + 1));
        }
        return found;
      },
      {name}
    );
    for (size_t i = 0; i < paths.size(); ++i) {
      if (!tree.holds(paths[i]) || !values.resolve(paths[i])) {
        continue;
      }
      if (const std::string_view state = values.state(0); state.data() != nullptr) {
        out[i] = state;
      } else if (!tree.system.attributesUnknown) {
        out[i] = GIT_ATTRIBUTE_UNSPECIFIED;
      }
    }
  }

}  // namespace fast_fs_hash

#endif
