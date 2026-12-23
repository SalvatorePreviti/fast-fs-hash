/**
 * git-attribute-core.h — a work tree's attributes files read in git's order (attr.c), at each query, keeping nothing:
 * the reader GitEntryJudge (what git converts) and git_attribute_run (an attribute's value) share.
 */

#ifndef _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H
#define _FAST_FS_HASH_GIT_ATTRIBUTE_CORE_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-damage.h"
#include "git/git-files.h"
#include "git/git-filter-core.h"
#include "git/git-index-core.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // An attribute's state as git check-attr prints it. A line's state is one of these very views, or a view of its
  // text: the address tells `x` from `x=set`, as only the first expands a macro.
  inline constexpr std::string_view GIT_ATTRIBUTE_SET = "set";
  inline constexpr std::string_view GIT_ATTRIBUTE_UNSET = "unset";
  inline constexpr std::string_view GIT_ATTRIBUTE_UNSPECIFIED = "unspecified";

  inline constexpr std::string_view GIT_ATTRIBUTE_BLANK = " \t\r\n";
  inline constexpr std::string_view GIT_ATTRIBUTE_MACRO = "[attr]";
  inline constexpr std::string_view GIT_ATTRIBUTE_RESERVED = "builtin_";  // computed by git, set by no line
  inline constexpr std::string_view GIT_ATTRIBUTE_OBJECTMODE = "builtin_objectmode";  // git_object_modes_run's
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
    bool stars = false;  // the pattern is of `*` alone, or the empty `""`: what matches an empty path
  };

  /** An attributes file read: its text (empty when it has none), and its lines that may set an attribute asked. */
  struct GitAttributeFile {
    std::string text;
    bool onlyGit = false;  // git reads the index's copy, which this cannot
    std::vector<GitAttributeRule> rules;
  };

  /** The tree GIT_ATTR_SOURCE, else attr.tree, names, which the folders' attribute files are read from in place of the
   *  work tree's (attr.c compute_default_attr_source). */
  class GitAttributeTree : NonCopyable {
   public:
    /** Opens the tree named, if any: attr.tree naming nothing is as none, GIT_ATTR_SOURCE's is git's death, before any
     *  attribute, built-ins too; false where git fails on the name or only git can tell. */
    bool open(GitRepository & repository, const GitSettings & settings) {
      const std::optional<std::string> & source = repository.env.attrSource;
      const std::optional<std::string> & named = source ? source : settings.config.attrTree;
      if (!named) {
        return true;
      }
      this->objects_ = std::make_unique<GitRepositoryObjects>();
      // Not owned: the settings outlive this object's reads
      if (!this->objects_->open(repository, std::shared_ptr<const GitSettings>(std::shared_ptr<void>(), &settings))) {
        return false;
      }
      this->revisions_ = std::make_unique<GitRevisions>(repository, *this->objects_);
      const GitFound found = this->revisions_->resolve(*named, this->oid_.data());
      if (found != GitFound::YES) {
        this->revisions_.reset();
      }
      return found == GitFound::YES || (!source && found != GitFound::UNTOLD && found != GitFound::ENDED);
    }

    /** Whether open() found a tree-ish to read from. */
    bool named() const noexcept { return this->revisions_ != nullptr; }

    /** The text of the file `name`, from the top, in that tree into `text`, as git reads a blob's (attr.c
     *  read_attr_from_blob): none where that has none; false where only git can tell. */
    bool read(std::string_view name, std::string & text) {
      std::array<uint8_t, GIT_OID_MAX> oid = this->oid_;
      uint32_t mode = 0;
      const GitFound found = this->revisions_->entry(name, oid.data(), &mode);
      if (found != GitFound::YES) {
        return found == GitFound::NONE || found == GitFound::OTHER;  // a blob named: git reads no tree from it
      }
      GitObject object;
      const bool read = this->objects_->store->read(oid.data(), object);
      if (!read || object.type != GIT_OBJECT_BLOB) {
        const uint8_t said = mode == GIT_MODE_FOLDER ? GIT_OBJECT_TREE : GIT_OBJECT_BLOB;
        if (mode != GIT_MODE_GITLINK && (!read || object.type != said)) {
          this->objects_->store->lost(oid.data(), read);  // a submodule's commit is none of this store's
        }
        return false;
      }
      if (object.size < GIT_RULES_SIZE) {
        text.assign(object.text().substr(0, object.text().find('\0')));
        text.insert(0, 1, '\n');  // to git a byte order mark is of the first line, as of the index's copy
      }
      return true;
    }

   private:
    std::unique_ptr<GitRepositoryObjects> objects_;  // with revisions_
    std::unique_ptr<GitRevisions> revisions_;  // null but where the name resolves
    std::array<uint8_t, GIT_OID_MAX> oid_{};  // what it resolves to
  };

  /** Some attributes' states for each path asked (attr.c's collect_some_attrs): `info/attributes` decides first, then
   * each folder's file from the path's folder up to the top, then `outer_` from its last to its first. */
  class GitAttributeValues : NonCopyable {
   public:
    /** `top`: the work tree's as the paths asked spell it; `tree`: false where no folder's file is read, but
     *  `inIndex`'s copy: where there is no work tree (`top` empty), or as git checks files out. */
    GitAttributeValues(
      GitRepository & repository,
      const GitSettings & settings,
      const std::string & top,
      GitInIndex inIndex,
      std::vector<std::string_view> names,
      bool tree = true
    ) :
      top_(top),
      tree_(tree),
      config_(settings.config),
      inIndex_(std::move(inIndex)),
      asked_(names.size()),
      onlyGit_(!repository.env.attrNoSystem) {
      this->onlyGit_ = this->onlyGit_ || !this->source_.open(repository, settings);
      this->system_ = settings.system != nullptr ? settings.system : repository.system();
      for (const std::string & file : this->system_->attributes) {
        this->addOuter_(file);
      }
      GitReads reads;  // of this call alone
      const std::optional<std::string> file = git_core_file_(
        this->config_.hasAttributesFile ? &this->config_.attributesFile : nullptr,
        settings.xdgGit.empty() ? std::string() : settings.xdgGit + "/attributes",
        top,
        reads
      );
      const std::string below = watch_below_prefix(top);
      GitAttributeFile & first = this->folder_(below, below.size()).first;
      this->onlyGit_ = this->onlyGit_ || !file || first.onlyGit;  // the top's may define a macro any line sets
      if (this->onlyGit_) {
        return;
      }
      if (!file->empty()) {
        this->addOuter_(*file);
      }
      read_(settings.place->commonDir + "/info/attributes", this->info_.text);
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
      define(first.text);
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
      this->parse_(first);
      this->parse_(this->info_);
      for (GitAttributeFile & file : this->outer_) {
        this->parse_(file);
      }
    }

    /** Finds the states of `path`, below the top or the top with a `/`, for a folder's when `folder`; false when only
     * git can tell them. */
    bool resolve(const std::string & path, bool folder = false) {
      this->folderAsked_ = folder;
      if (this->onlyGit_) {
        return false;
      }
      for (Slot & slot : this->slots_) {
        slot.state = {};
      }
      this->undecided_ = this->asked_;
      const size_t top = watch_below_len(this->top_);
      const size_t name = path.rfind('/') + 1;
      if (name != this->chainOf_.size() || !path.starts_with(this->chainOf_)) {
        this->chainOf_.assign(path, 0, name);
        this->chain_.clear();
      }
      if (this->decide_(this->info_, path, top, name)) {
        return true;
      }
      size_t base = name;
      for (size_t i = 0;; base = path.rfind('/', base - 2) + 1, ++i) {
        if (i == this->chain_.size()) {
          const auto [found, added] = this->folder_(path, base);
          if (added && !found.onlyGit) {
            this->parse_(found);
          }
          this->chain_.push_back(&found);
        }
        const GitAttributeFile & file = *this->chain_[i];
        if (file.onlyGit) {
          return false;
        }
        if (this->decide_(file, path, base, name)) {
          return true;
        }
        if (base == top) {
          break;
        }
      }
      for (size_t i = this->outer_.size(); i-- > 0;) {
        if (this->decide_(this->outer_[i], path, top, name)) {
          return true;
        }
      }
      return true;
    }

    /** The state of the `i`th name asked for the path last resolved, valid while this lives; a null view where no line
     *  sets it. */
    std::string_view state(size_t i) const noexcept { return this->slots_[i].state; }

    /** Whether a system attributes file git reads may not be among those read: GitSystemFiles::attributesUnknown. */
    bool attributesUnknown() const noexcept { return this->system_->attributesUnknown; }

   private:
    /** An attribute asked (the first ones), or a macro that may set one. */
    struct Slot {
      std::vector<GitAttributeSet> expansion;
      std::string_view state;  // the path's, null while no line set it
    };

    /** A file of no folder's; git leaves out one too large. */
    static void read_(const std::string & path, std::string & text) {
      if (git_read_file_(path, text) && text.size() >= GIT_RULES_SIZE) {
        text.clear();
      }
    }

    void addOuter_(const std::string & path) { read_(path, this->outer_.emplace_back().text); }

    /** The file of the folder whose names start at `path[base]`, `path[0, base)` with its `/`; second: read by this
     * call. */
    std::pair<GitAttributeFile &, bool> folder_(const std::string & path, size_t base) {
      this->key_.assign(path, 0, base).append(".gitattributes");
      const auto [it, added] = this->folders_.try_emplace(this->key_);
      std::string & text = it->second.text;
      if (added && this->source_.named()) [[unlikely]] {
        it->second.onlyGit =
          !this->source_.read(std::string_view(this->key_).substr(watch_below_len(this->top_)), text);
        return {it->second, added};
      }
      // Without a work tree no folder's file is read, but the index's copy
      const GitFileRead got = !added ? GitFileRead::READ
        : this->tree_                ? git_read_(this->key_, text, true)
                                     : GitFileRead::ABSENT;
      const bool large = got == GitFileRead::LARGE || text.size() >= GIT_RULES_SIZE;
      if (added && (got != GitFileRead::READ || large)) {
        const std::string name = this->key_.substr(watch_below_len(this->top_));
        if (large) {
          text.clear();  // to git as one that does not open
        }
        const GitIndexCopy copy =
          large || !this->tree_ ? this->inIndex_(name, text) : git_index_copy_(this->key_, name, this->inIndex_, text);
        it->second.onlyGit = copy == GitIndexCopy::UNKNOWN;
        if (copy == GitIndexCopy::READ) {
          // To git this one ends at its first NUL, and a byte order mark is of its first line: one before it keeps it
          text.resize(text.size() >= GIT_RULES_SIZE ? 0 : std::min(text.find('\0'), text.size()));
          text.insert(0, 1, '\n');
        }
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
     *  constructor defines the others). */
    void parse_(GitAttributeFile & file) {
      git_each_line_(file.text, [&](std::string_view each) {
        if (!git_attribute_line_(each, this->line_) || this->line_.macro) {
          return;
        }
        GitAttributeRule rule{.sets = this->sets_(this->line_)};
        std::string & pattern = this->line_.name;
        rule.pattern.dirOnly = git_cut_slash_(pattern);
        rule.stars = pattern.find_first_not_of('*') == std::string::npos;
        if (!rule.sets.empty() && !pattern.starts_with('!') && (pattern.empty() || rule.pattern.parse(pattern))) {
          file.rules.push_back(std::move(rule));
        }
      });
    }

    /** Applies `file`'s rules to `path`, its names from the file's folder starting at `base`, its last one at `name`;
     *  whether every attribute asked is decided. */
    bool decide_(const GitAttributeFile & file, const std::string & path, size_t base, size_t name) {
      const bool fold = this->config_.ignoreCase == 1;
      for (size_t i = file.rules.size(); i-- > 0;) {
        const GitAttributeRule & rule = file.rules[i];
        const size_t from = rule.pattern.anchored ? base : name;
        if (rule.pattern.dirOnly && !this->folderAsked_) {
          continue;
        }
        if (path.size() == name ? rule.stars : rule.pattern.matches(path.c_str() + from, path.size() - from, fold)) {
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

    std::shared_ptr<const GitSystemFiles> system_;  // taken once: a clear() under way leaves this call's as it was
    std::string top_;  // its own, so no caller's string has to outlive these values
    bool tree_;  // folders' files are read
    const GitConfig & config_;
    GitInIndex inIndex_;
    size_t asked_;  // the first slots
    size_t undecided_ = 0;  // of them, for the path being resolved
    bool folderAsked_ = false;  // that path is a folder's
    bool onlyGit_;  // git reads a file this cannot find, for every path
    std::vector<GitAttributeFile> outer_;  // the system files, then core.attributesFile
    GitAttributeFile info_;
    std::unordered_map<std::string, GitAttributeFile> folders_;  // by path
    GitAttributeTree source_;  // the tree the folders' files are read from, if one is named
    std::string key_;
    std::string chainOf_;  // the folder last asked in, its `/` kept
    std::vector<const GitAttributeFile *> chain_;  // its file and those above it, as far as a path in it went
    std::unordered_map<std::string, size_t> slotOf_;  // by name
    std::vector<Slot> slots_;
    std::vector<GitAttributeSet> pending_;  // apply_'s
    GitAttributeLine line_;
  };

  /** Whether git's add makes a LF of each CRLF. */
  enum class GitLineEnds : uint8_t {
    KEPT,
    TEXT,
    AUTO,  // but in a file that is binary by its content, or whose copy in the index is a text with a CRLF
    MAYBE,  // AUTO or KEPT, by a config only git finds
  };

  /** What git's add does to a path's bytes, a member after the other; and its checkout, in the other order. */
  struct GitConversion {
    bool told = true;  // false: only git can tell, or it fails
    bool pointer = false;  // Git LFS's filter: a pointer stands for the content
    /** What filters it, valid while the GitConversions lives; null: nothing. Beside `pointer`, for a file only Git LFS
     *  tells. One of no command fails it: git asks for a filter, or fails at a `filter.*` value. */
    const GitFilter * filter = nullptr;
    bool whole = false;  // a command is set of its filter, an empty one too: git's checkout holds it whole
    bool driven = false;  // its filter has a config: git takes it for converted, a command or not
    std::string_view encoding;  // the one it is decoded from, valid while the GitConversions lives; empty: none
    GitLineEnds lines = GitLineEnds::KEPT;
    bool ident = false;  // `$Id: …$` becomes `$Id$`
    bool crlf = false;  // a checkout makes a CRLF of each LF, of AUTO's in a text with neither a CRLF nor a lone CR
    bool lf = false;  // LF is asked for a checkout, not only what is there by default

    /** Whether git's checkout converts it piece by piece, never held whole (classify_conv_attrs). */
    bool streamed() const noexcept {
      return !this->whole && this->encoding.empty() && (this->lines != GitLineEnds::AUTO || (this->lf && !this->crlf));
    }

    /** Whether git's checkout may write other bytes than the blob's, of a GitConversions of one. */
    bool smudges() const noexcept {
      return this->filter != nullptr || this->ident || this->crlf || !this->encoding.empty();
    }

    /** Whether git may change the bytes, as its would_convert_to_git: by what is set, whatever they are. */
    bool converts() const noexcept { return this->driven || !this->linesOnly() || this->lines != GitLineEnds::KEPT; }

    /** Whether at most its line ends change. */
    bool linesOnly() const noexcept {
      return this->told && !this->pointer && this->filter == nullptr && this->encoding.empty() && !this->ident;
    }
  };

  /** Whether git refuses the config's `key` with `value`, one of `filter.*`: it reads them all before it looks at how
   *  its first file is converted, and fails there. */
  inline bool git_filter_refused_(std::string_view key, const std::optional<std::string> & value) {
    if (!key.starts_with("filter.")) {
      return false;
    }
    const size_t last = key.rfind('.');
    if (last < sizeof("filter.") - 1) {
      return false;
    }
    const std::string_view name = key.substr(last + 1);
    return name == "required" ? !git_config_truth_(value)
                              : !value && (name == "clean" || name == "smudge" || name == "process");
  }

  /** Whether the config names a program a file may be told or made by: of any filter. */
  inline bool git_names_program_(const GitConfigEntries & entries) {
    return std::ranges::any_of(entries.list, [](const auto & entry) {
      const auto & [key, value] = entry;
      return key.starts_with("filter.") &&
        (key.ends_with(".clean") || key.ends_with(".smudge") || key.ends_with(".process")) && value && !value->empty();
    });
  }

  /** What git's add, or its checkout, does to a path's bytes, by its attributes and config (convert.c's
   *  convert_attrs). */
  class GitConversions {
   public:
    /** Whether git fails before it converts any file (git_filter_refused_). */
    bool refuses() {
      if (!this->refused_) {
        this->refused_ = std::ranges::any_of(this->entries_.list, [](const auto & entry) {
          return git_filter_refused_(entry.first, entry.second);
        });
      }
      return *this->refused_;
    }

    /** `top`, `inIndex`: GitAttributeValues'. `checkout`: a filter is the one git's checkout runs, and no folder's
     *  file is read from disk. */
    GitConversions(
      GitRepository & repository,
      const GitSettings & settings,
      const std::string & top,
      GitInIndex inIndex,
      bool checkout = false
    ) :
      values_(
        repository,
        settings,
        top,
        std::move(inIndex),
        {"filter", "ident", "working-tree-encoding", "text", "crlf", "eol"},
        !checkout
      ),
      top_(top),
      checkout_(checkout),
      repository_(repository),
      systemKnown_(settings.systemKnown),
      entries_(settings.entries),
      config_(settings.config),
      unsaid_(settings.config.autocrlf == 1 ? GitLineEnds::AUTO : GitLineEnds::KEPT) {
#ifdef _WIN32
      if (settings.config.autocrlf < 0 && !settings.systemKnown) {
        this->unsaid_ = GitLineEnds::MAYBE;  // Git for Windows' system config sets it
      }
#endif
    }

    /** What becomes of `path`, below the top. */
    GitConversion of(const std::string & path) {
      GitConversion how;
      if (this->refuses()) [[unlikely]] {
        how.filter = &REFUSED;
        return how;
      }
      const auto state = [this](size_t i) {
        return this->values_.state(i);
      };
      if (!this->values_.resolve(path) || (isValue_(state(0)) && !this->filter_(state(0), how))) {
        how.told = false;
        return how;
      }
      how.ident = is_(state(1), GIT_ATTRIBUTE_SET);
      if (encodes_(state(2))) {
#ifdef _WIN32
        how.told = false;  // no iconv
#else
        how.told = isValue_(state(2));  // on one set with no name git stops
        how.encoding = state(2);
#endif
      }
      const std::optional<GitLineEnds> text = lines_(state(3));
      const std::optional<GitLineEnds> said = text ? text : lines_(state(4));
      const std::string_view eol = state(5);
      how.lines = said ? *said : eol == "lf" || eol == "crlf" ? GitLineEnds::TEXT : this->unsaid_;
      if (how.lines != GitLineEnds::KEPT) {
        const bool input = said ? state(text ? 3 : 4) == "input" : this->config_.autocrlfInput;
        const bool converts = this->config_.autocrlf == 1 ? !this->config_.autocrlfInput : this->config_.eolCrlf;
        how.lf = eol == "lf" || (eol != "crlf" && input);
        how.crlf = eol == "crlf" || (!how.lf && converts);
      }
      return how;
    }

   private:
    /** The config of one filter, as convert.c's read_convert_config keeps it. */
    struct Driver {
      bool named = false;  // by any key
      std::optional<std::string> single;  // `clean`, or a checkout's `smudge`
      std::optional<std::string> process;
      bool required = false;
    };

    static inline const GitFilter REFUSED{.command = {}, .process = false, .required = true};

    /** What the filter `name` does to a file. */
    struct Filter {
      bool told = false;
      bool pointer = false;
      bool driven = false;
      bool whole = false;
      std::optional<GitFilter> program;
    };

    /** Whether what the filter `name` does to a file is told, into `how`. */
    bool filter_(std::string_view name, GitConversion & how) {
      const auto [at, added] = this->filters_.try_emplace(std::string(name));
      if (added) {
        at->second = this->readFilter_(name);
      }
      const Filter & filter = at->second;
      how.pointer = filter.pointer;
      how.driven = filter.driven;
      how.whole = filter.whole;
      how.filter = filter.program ? &*filter.program : nullptr;
      return filter.told;
    }

    Filter readFilter_(std::string_view name) {
      if (!this->systemKnown_) {
        return {};
      }
      const std::string section = "filter." + std::string(name) + ".";
      Driver driver;
      bool extended = false;  // Git LFS adds lines to its pointers
      bool whole = false;
      for (const auto & [key, value] : this->entries_.list) {
        extended = extended || key.starts_with("lfs.extension.");
        if (!key.starts_with(section)) {
          continue;
        }
        const std::string_view last = std::string_view(key).substr(section.size());
        driver.named = true;
        whole = whole || last == "clean" || last == "smudge" || last == "process";
        if (last == "required") {
          driver.required = git_config_truth_(value).value_or(false);
        } else if (last == "process") {
          driver.process = value;
        } else if (last == (this->checkout_ ? "smudge" : "clean")) {
          driver.single = value;
        }
      }
      // git takes the process where one is set, an empty one too
      const std::string command = driver.process.value_or(driver.single.value_or(std::string()));
      Filter filter{.driven = driver.named, .whole = whole};
      if (command.empty()) {
        filter.told = true;
        if (driver.required) {
          filter.program = REFUSED;
        }
        return filter;
      }
      filter.pointer = !extended && !this->checkout_ &&
        (driver.process ? command == "git-lfs filter-process" || command == "git-lfs filter-process --skip"
                        : command == "git-lfs clean -- %f" || command == "git-lfs clean %f") &&
        this->installed_();
      if (const auto & programs = this->repository_.programs; programs != nullptr) {
        if (programs->get() != nullptr) {
          filter.program = {.command = command, .process = driver.process.has_value(), .required = driver.required};
        } else {
          git_lacked_program_env_();
        }
      }
      filter.told = filter.pointer || filter.program;
      return filter;
    }

    /** Whether git finds git-lfs: without it, it fails or takes the file as it is. */
    bool installed_() const {
#ifdef _WIN32
      return true;  // it comes with Git for Windows, in a folder git adds to PATH
#else
      return !git_on_path_(this->repository_.env.path, "git-lfs", this->top_).empty();
#endif
    }

    /** Whether `state` is that one of git's three, and no value spelled alike. */
    static bool is_(std::string_view state, std::string_view which) noexcept { return state.data() == which.data(); }

    static bool isValue_(std::string_view state) noexcept {
      return state.data() != nullptr && !is_(state, GIT_ATTRIBUTE_SET) && !is_(state, GIT_ATTRIBUTE_UNSET) &&
        !is_(state, GIT_ATTRIBUTE_UNSPECIFIED);
    }

    /** What `text`, or its old name `crlf`, says; nullopt: nothing. */
    static std::optional<GitLineEnds> lines_(std::string_view state) noexcept {
      if (is_(state, GIT_ATTRIBUTE_UNSET)) {
        return GitLineEnds::KEPT;
      }
      if (is_(state, GIT_ATTRIBUTE_SET) || state == "input") {
        return GitLineEnds::TEXT;
      }
      return state == "auto" ? std::optional(GitLineEnds::AUTO) : std::nullopt;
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
    const std::string top_;  // where git runs a filter
    const bool checkout_;
    GitRepository & repository_;
    const bool systemKnown_;  // GitSettings::systemKnown
    const GitConfigEntries & entries_;
    const GitConfig & config_;
    GitLineEnds unsaid_;  // what core.autocrlf makes of a path no attribute says it of
    std::unordered_map<std::string, Filter> filters_;  // by name
    std::optional<bool> refused_;  // refuses()'s
  };

  /** The state of the attribute `name` for each of `paths` (absolute, `/`-separated; one ending in `/` is a folder)
   *  into `out`, in order, in the work tree of `repository`; none when only git can tell. */
  inline void git_attribute_run(
    GitRepository & repository,
    std::vector<std::string> paths,
    const std::string & name,
    std::vector<std::optional<std::string>> & out
  ) {
    out.assign(paths.size(), std::nullopt);
    if (paths.empty() || name.starts_with(GIT_ATTRIBUTE_RESERVED)) {
      return;
    }
    const std::shared_ptr<const GitSettings> settings = repository.openTree(GitConfigFiles::ALL, GIT_DECIDES_ATTRIBUTE);
    // A bare repository's paths are git's as given in its git directory, whose folders' files it reads from no index
    const bool bare = settings != nullptr && !settings->hasTree() && settings->bare();
    if (settings == nullptr || !(settings->hasTree() || bare)) {
      return;
    }
    const std::string path = repository.indexFile(*settings);
    GitIndexTable index;
    // All copyOf finds: the attributes files, and the folders held as one entry.
    const auto keep = [](std::string_view file, uint32_t mode) {
      return mode == GIT_MODE_FOLDER || file.ends_with(".gitattributes");
    };
    if (
      path.empty() || !index.read(repository.index(*settings, path), settings->place->gitDir, settings->oidSize(), keep)
    ) {
      return;  // an index it cannot read
    }
    std::string composed = bare ? git_realpath_(settings->place->gitDir) : settings->composed;
    std::string top = settings->spelled;
    if (bare) {
      const std::string real = composed;
      GitNameComposer(settings->config.precomposeUnicode).compose(composed);
      top = repository.spelled(real, composed, *settings);
    }
    GitIndexObjects objects(repository, settings);
    GitAttributeValues values(
      repository,
      *settings,
      top,
      [&](const std::string & file, std::string & text) {
        return bare ? GitIndexCopy::NONE : objects.copy(index.copyOf(file), file, text);
      },
      {name},
      !bare
    );
    GitAskedPaths asked(composed, top, settings->config.ignoreCase == 1, settings->config.precomposeUnicode);
    for (size_t i = 0; i < paths.size(); ++i) {
      bool folder = git_cut_slash_(paths[i]);
      if (!asked.take(paths[i])) {
        continue;
      }
      if (paths[i].size() == top.size()) {
        paths[i].resize(watch_below_len(top), '/');  // git judges the top as an empty path, no folder's
        folder = false;
      }
      if (!values.resolve(paths[i], folder)) {
        continue;
      }
      if (const std::string_view state = values.state(0); state.data() != nullptr) {
        out[i] = state;
      } else if (!values.attributesUnknown()) {
        out[i] = GIT_ATTRIBUTE_UNSPECIFIED;
      }
    }
  }

}  // namespace fast_fs_hash

#endif
