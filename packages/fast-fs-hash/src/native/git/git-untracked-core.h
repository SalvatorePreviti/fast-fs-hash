/**
 * git-untracked-core.h — a work tree's untracked (or ignored) entries, byte for byte as git ls-files -z --others lists
 * them, without a git process: git's walk (dir.c) over the index, the ignore rules and the folders, each listed ahead
 * by pool threads. No answer, never a guess, where only git can tell. Keeps only the repository's ignore files.
 */

#ifndef _FAST_FS_HASH_GIT_UNTRACKED_CORE_H
#define _FAST_FS_HASH_GIT_UNTRACKED_CORE_H

#include "core/ListAhead.h"
#include "core/NonCopyable.h"
#include "core/ThreadPool.h"
#include "core/WalkCrew.h"
#include "core/glob.h"
#include "git/GitIgnoreRules.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-core.h"
#include "git/git-listing.h"
#include "git/git-pathspec-core.h"
#include "git/git-repository-core.h"
#include "git/git-status-core.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <climits>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  struct GitUntrackedOptions {
    std::string indexFile;  // empty: the work tree's own
    bool excludeStandard = true;
    bool ignored = false;
    bool directory = false;
    bool empty = true;  // with directory: an untracked folder that holds no untracked file is listed too
    bool everything = true;  // false: only what `folders` names
    std::vector<std::string> folders;  // names from the top; with everything, those asked for beside it
    std::vector<std::string> pathspecs;  // in place of the two above, read by GitUntrackedWalk::run
    bool matching =
      false;  // told beside the others: what a rule matches, a folder as one (git status --ignored=matching)
    bool added = false;  // these match as git diff matches what git add --intent-to-add made of the files
    bool indexed = false;  // with added: `folders` too, else as git add matches them
  };

  class GitUntrackedIndex;

  /** The letters git add gives the folder `last` of `above` (`/` at its end; empty: the top): those `index` has it in;
   *  empty where it has none, and for a null one. */
  inline std::string_view git_held_letters_(
    const GitUntrackedIndex * index, std::string_view above, std::string_view last
  );

  /** `name`, a file's or with a `/` at its end a folder's, composed as git reads it; false when it is no name from the
   *  top. */
  inline bool git_names_from_top_(std::string & name, GitNameComposer & composer) {
    const std::string framed = "/" + name + (name.ends_with('/') ? "" : "/");
    return !name.empty() && name.find('\0') == std::string::npos && framed.find("//") == std::string::npos &&
      framed.find("/./") == std::string::npos && framed.find("/../") == std::string::npos && composer.compose(name);
  }

  /** A folder asked for, its trailing `/` dropped, as git would match it; false when it is no name from the top. */
  inline bool git_folder_name_(std::string & folder, GitNameComposer & composer) {
    while (folder.ends_with('/') && folder.size() > 1) {
      folder.pop_back();
    }
    const std::string framed = "/" + folder + "/";
    return folder.find('\0') == std::string::npos && framed.find("//") == std::string::npos &&
      framed.find("/./") == std::string::npos && framed.find("/../") == std::string::npos && composer.compose(folder);
  }

  /** One folder's entries, as ListAhead's threads read them. */
  struct GitUntrackedListing : ListAheadSlot {
#ifdef __linux__
    static constexpr std::chrono::microseconds AWAKE{50};  // 1.4-2.5x faster than none, with 0.7x its CPU
#else
    // 50 us: 1.1-1.4x the CPU in the same time on macOS, 1.1-1.7x in 1.1x the time on Windows. There listing ahead is
    // 1.4-1.9x faster than alone.
    static constexpr std::chrono::microseconds AWAKE{0};
#endif
    enum class Outcome : uint8_t { READ, GONE, UNREADABLE };  // GONE: nothing to list, as in one it may not open
    struct Entry {
      size_t name;  // in `names`
      size_t size;
      GitEntryKind kind;
    };

    std::string abs;  // the folder
    bool precompose = false;
    std::optional<uint32_t> user;  // git_listable_'s, kept for the walk

    Outcome outcome = Outcome::READ;
    bool hasGit = false;  // in any case, as a volume may fold it: opening it decides
    bool hasGitignore = false;
    std::string names;
    std::vector<Entry> entries;  // but `.git` and what git lists never (a FIFO, a socket)

    void clear() {
      this->outcome = Outcome::READ;
      this->hasGit = false;
      this->hasGitignore = false;
      this->names.clear();
      this->entries.clear();
    }

    void list() {
      this->clear();
      this->read_();
    }

    /** Whether git could list the folder; this is the answer where it cannot. */
    bool opens() {
      const GitEntryKind kind = git_listable_(this->abs, this->user);
      if (kind != GitEntryKind::FOLDER) {
        this->failed_(kind);
      }
      return kind == GitEntryKind::FOLDER;
    }

    void add(std::string_view name, GitEntryKind kind) {
      this->entries.push_back(Entry{.name = this->names.size(), .size = name.size(), .kind = kind});
      this->names += name;
    }

   private:
    GitListBuffers buffers_;

    bool add_(std::string & name, GitEntryKind kind, GitNameComposer & composer) {
      if (name[0] == '.') {
        this->hasGitignore =
          this->hasGitignore || (name.size() == 10 && watch_equal_n(name.data(), ".gitignore", 10, true));
        this->hasGit = this->hasGit || (name.size() == 4 && watch_equal_n(name.data(), ".git", 4, true));
        if (name == ".git") {
          return true;
        }
      }
      if (kind == GitEntryKind::OTHER || kind == GitEntryKind::GONE || kind == GitEntryKind::DENIED) {
        return true;
      }
      if (kind == GitEntryKind::UNREADABLE || !composer.compose(name)) {
        return false;
      }
      this->add(name, kind);
      return true;
    }

    /** The folder does not open. Of one that may not be, git warns and lists nothing, but a repository it can tell
     *  there by its .git. */
    void failed_(GitEntryKind kind) noexcept {
      this->outcome = kind == GitEntryKind::UNREADABLE ? Outcome::UNREADABLE : Outcome::GONE;
      this->hasGit = kind == GitEntryKind::DENIED;
    }

    void read_() {
      GitNameComposer composer(this->precompose);
      bool whole = true;
      const GitEntryKind kind = git_list_(this->abs, this->buffers_, [&](std::string & name, GitEntryKind entry) {
        whole = this->add_(name, entry, composer);
        return whole;
      });
      if (kind != GitEntryKind::FOLDER) {
        this->failed_(kind);
      } else if (!whole) [[unlikely]] {
        this->outcome = Outcome::UNREADABLE;
      }
    }
  };

  /** In place of a listing of `out.abs`, the folder `folder` (`/` at its end; empty: the top) on the way to `within`:
   *  the next one on that way. git asks this one of the disk as it is spelled here, `folder` never opened. */
  inline void git_list_way_(const std::string & within, size_t folder, GitUntrackedListing & out) {
    const std::string last = within.substr(folder, within.find('/', folder) - folder);
    if (last.empty() || last == "." || last == "..") {  // of a pathspec git leaves as it is
      // git status fails of a name it finds past an empty part, but opens nothing of a path from `/` longer than that
      const bool fails = last.empty() && (folder != 0 || within.find_first_not_of('/') == std::string::npos);
      out.outcome = fails ? GitUntrackedListing::Outcome::UNREADABLE : out.outcome;
      return;
    }
    const GitEntryKind kind = git_entry_kind_(out.abs + (out.abs.ends_with('/') ? "" : "/") + last);
    if (kind == GitEntryKind::UNREADABLE) {
      out.outcome = GitUntrackedListing::Outcome::UNREADABLE;
    } else if ((kind == GitEntryKind::FOLDER || kind == GitEntryKind::JUNCTION) && last != ".git") {
      out.add(last, kind);
    }
  }

  /** Whether a symlink below `top` is on the way to `within`, a folder from there with its `/`: git ls-files lists
   *  nothing then. */
  inline bool git_linked_way_(const std::string & top, const std::string & within) {
    for (size_t end = within.find('/'); end != std::string::npos; end = within.find('/', end + 1)) {
      if (git_is_link_(watch_child_path(top, std::string_view(within).substr(0, end)))) {
        return true;
      }
    }
    return false;
  }

  /** The names asked of a walk, and how git gets to them (dir.c: common_prefix_len, then read_directory down): every
   *  one counts, on disk or not. */
  class GitAskedNames : NonCopyable {
   public:
    /** False when one is no name from the top. `top`: it is asked for too; `ignored`: what the rules leave out is
     *  listed. */
    bool read(const std::vector<std::string> & names, bool top, bool ignored, bool precompose) {
      GitNameComposer composer(precompose);
      for (std::string name : names) {
        const bool slashed = name.ends_with('/');
        if (!git_folder_name_(name, composer)) {
          return false;
        }
        this->names_.push_back(slashed ? name + '/' : std::move(name));
      }
      std::ranges::sort(this->names_, before_);
      this->precompose_ = precompose;
      this->nests_ = this->names_.size() > (top ? 0 : 1);
      this->ignored_ = ignored;
      if (!top && !this->names_.empty()) {
        const std::string & first = this->names_.front();  // what it shares with the last, all share
        const auto end = std::ranges::mismatch(first, this->names_.back()).in1;
        this->within_ = first.substr(0, static_cast<size_t>(end - first.begin()));
        this->within_.resize(this->within_.rfind('/') + 1);
      }
      return true;
    }

    /** The folder they all lie in, with its `/`, empty for the top: git opens none above it. */
    const std::string & within() const noexcept { return this->within_; }

    /** Whether all that `folder` holds is asked for by its own name. */
    bool holds(std::string_view folder) const {
      const auto it = this->from_(folder);
      return it != this->names_.end() && it->starts_with(folder) &&
        (it->size() == folder.size() || (it->size() == folder.size() + 1 && it->back() == '/'));
    }

    /** Whether one may lie below another, or below the top asked too. */
    bool nests() const noexcept { return this->nests_; }

    /** Whether one lies below `folder`, itself not asked by `folder/`, which git lists as one entry. */
    bool leads(std::string_view folder) const {
      const std::string below = std::string(folder) + "/";
      const auto it = this->from_(below);
      return it != this->names_.end() && it->starts_with(below) && *it != below;
    }

    /** In place of a listing of `out.abs`, the folder `folder` above names asked (empty: the top): the entries git
     *  goes by there, those leading to one and, with `ignored`, the folders starting as one does. `index`: the names
     *  asked, and `folder`, are as git add into it would have them; null: as the disk has them. */
    void list(std::string_view folder, GitUntrackedListing & out, const GitUntrackedIndex * index) const {
      out.clear();
      out.hasGit = out.hasGitignore = true;  // each is asked by its name
      std::string name(folder);
      name += folder.empty() ? "" : "/";
      const size_t base = name.size();
      const std::string in = out.abs + (out.abs.ends_with('/') ? "" : "/");
      const bool onWay = base < this->within_.size();
      if (onWay && index == nullptr) {
        git_list_way_(this->within_, base, out);
        return;
      }
      const auto listed = [&] {
        out.list();
        std::erase_if(out.entries, [&](const GitUntrackedListing::Entry & entry) {
          name.resize(base);
          name.append(out.names, entry.name, entry.size);
          if (entry.kind != GitEntryKind::FILE) {
            const std::string_view all = name;
            const std::string_view held = git_held_letters_(index, all.substr(0, base), all.substr(base));
            name.replace(base, held.size(), held);
          }
          return !this->takes_(name, entry.kind) &&
            !(this->ignored_ && entry.kind != GitEntryKind::FILE && this->starts_(name));
        });
      };
      if (this->ignored_) {
        listed();
        return;
      }
      if (!onWay && !out.opens()) {
        return;
      }
      GitNameComposer composer(this->precompose_);
      for (auto it = this->from_(name);
           it != this->names_.end() && it->starts_with(std::string_view(name).substr(0, base));) {
        name.assign(*it, 0, it->find('/', base));
        const std::string_view last = std::string_view(name).substr(base);
        const GitEntryKind kind = this->spelled_(in + std::string(last), name, base, index, composer);
        if (kind == GitEntryKind::UNREADABLE) {
          listed();
          return;
        }
        if (this->takes_(name, kind) && last != ".git") {
          out.add(last, kind);
        }
        while (it != this->names_.end() && it->starts_with(name) &&
               (it->size() == name.size() || (*it)[name.size()] == '/')) {
          ++it;
        }
      }
    }

   private:
    /** Byte order, but `/` before all others: what a folder holds comes right after it. */
    static bool before_(std::string_view left, std::string_view right) noexcept {
      const auto rank = [](char c) {
        return c == '/' ? 0 : static_cast<unsigned char>(c);
      };
      return std::ranges::lexicographical_compare(left, right, {}, rank, rank);
    }

    std::vector<std::string>::const_iterator from_(std::string_view name) const {
      return std::ranges::lower_bound(this->names_, name, before_);
    }

    /** Whether an entry of this kind is a name asked or, a folder, leads to one. */
    bool takes_(std::string_view name, GitEntryKind kind) const {
      if (kind == GitEntryKind::GONE || kind == GitEntryKind::OTHER) {
        return false;
      }
      const auto it = this->from_(name);
      return it != this->names_.end() && it->starts_with(name) &&
        (it->size() == name.size() || (kind != GitEntryKind::FILE && (*it)[name.size()] == '/'));
    }

    /** Whether `name` starts as one of them does, or one as it, which is all git asks of a folder left out by the rules
     *  (simplify_away). */
    bool starts_(std::string_view name) const {
      return std::ranges::any_of(this->names_, [name](std::string_view asked) {
        const size_t common = std::min(asked.size(), name.size());
        return asked.substr(0, common) == name.substr(0, common);
      });
    }

    /** git_entry_kind_'s of `path`, `name` from the top and its last from `base` on; GONE where that is spelled
     *  otherwise, by `index` where it has the folder, else by the disk; UNREADABLE where only the listing of its folder
     *  tells. */
    static GitEntryKind spelled_(
      const std::string & path,
      std::string_view name,
      size_t base,
      const GitUntrackedIndex * index,
      GitNameComposer & composer
    ) {
      const std::string_view above = name.substr(0, base);
      const std::string_view last = name.substr(base);
#ifdef FSOPT_NOFOLLOW_ANY
      struct stat st{};
      std::string found;
      uint32_t names = 0;
      if (git_lstat_apple_(path.c_str(), st, found, names) == 0) {
        if (!composer.compose(found)) {
          return GitEntryKind::UNREADABLE;
        }
        const GitEntryKind kind = git_mode_kind_(st.st_mode);
        const std::string_view held =
          kind == GitEntryKind::FOLDER ? git_held_letters_(index, above, found) : std::string_view();
        return (held.empty() ? std::string_view(found) : held) == last ? kind : GitEntryKind::GONE;
      }
      return git_failed_kind_(errno) == GitEntryKind::GONE ? GitEntryKind::GONE : GitEntryKind::UNREADABLE;
#else
      const GitEntryKind kind = git_entry_kind_(path);
      if (kind == GitEntryKind::FOLDER || kind == GitEntryKind::JUNCTION) {
        const std::string_view held = git_held_letters_(index, above, last);
        if (!held.empty()) {
          return held == last ? kind : GitEntryKind::GONE;
        }
      }
      return kind == GitEntryKind::GONE || (kind != GitEntryKind::DENIED && git_realpath_(path) == path)
        ? kind
        : GitEntryKind::UNREADABLE;
#endif
    }

    std::vector<std::string> names_;  // composed, a trailing `/` kept, in before_'s order
    std::string within_;
    bool nests_ = false;
    bool ignored_ = false;
    bool precompose_ = false;
  };

  /** Names that are one where the repository folds case. */
  using GitNameSet = std::unordered_set<std::string, GitStatusNameHash, GitStatusNameEqual>;

  /** An index as the walk asks it: each entry's name, and each folder above one. Its names are the index's. */
  class GitUntrackedIndex : NonCopyable {
   public:
    static constexpr uint8_t ENTRY = 1;
    static constexpr uint8_t GITLINK = 2;
    static constexpr uint8_t FOLDER = 4;  // entries lie below
    static constexpr uint32_t NONE = UINT32_MAX;

    /** What the index has at a name. */
    struct Held {
      uint8_t flags = 0;
      uint32_t folder = NONE;  // in folders(), of a FOLDER
    };

    struct Folder {
      std::string_view name;  // from the top; the top's is empty
      uint32_t above = 0;
      uint32_t names = 0;  // the entries and folders directly in it
      bool hasGitignore = false;
      bool marked = false;  // skip-worktree, its .gitignore in one spelling of it
      bool twice = false;  // the index spells it otherwise too: two on a volume that does not fold case
    };

    explicit GitUntrackedIndex(bool fold) : names_(0, GitStatusNameHash{fold}, GitStatusNameEqual{fold}) {}

    /** `within`: a folder with its `/`, as GitAskedNames'; empty: every entry. Of others this tells only those git
     *  ls-files keeps, which start with it but for its `/` (get_common_prefix_len). */
    void read(const GitIndexTable & index, std::string_view within) {
      const std::string_view kept = within.substr(0, within.size() - (within.empty() ? 0 : 1));
      const auto entries =
        std::ranges::equal_range(index.entries(), kept, {}, [kept](const GitIndexTable::Entry & entry) {
          return entry.text().substr(0, kept.size());
        });
      this->names_.reserve(entries.size() + (entries.size() / 8));
      this->above_.reserve(entries.size());
      this->first_ = static_cast<uint32_t>(entries.begin() - index.entries().begin());
      this->folders_.emplace_back();
      std::string_view folder;  // the last entry's, its `/` kept
      uint32_t current = 0;
      for (const GitIndexTable::Entry & entry : entries) {
        std::string_view name = entry.text();
        const uint32_t type = entry.mode >> 12;
        const bool collapsed =
          type == GIT_MODE_TYPE_FOLDER;  // not on disk (GitFoldersOnDisk): the walk never asks of it
        name.remove_suffix(collapsed ? 1 : 0);
        const size_t slash = name.rfind('/');
        const size_t base = slash == std::string_view::npos ? 0 : slash + 1;
        bool added = false;
        if (!collapsed) [[likely]] {
          const uint8_t flags = type == GIT_MODE_TYPE_GITLINK ? ENTRY | GITLINK : ENTRY;
          const auto [it, isNew] = this->names_.try_emplace(name, Held{.flags = flags});
          added = isNew;
          if (!added) {
            uint8_t & held = it->second.flags;
            if (it->first != name) [[unlikely]] {
              this->others_.insert(name);
            }
            // One name of both kinds: git takes any for a submodule or, where it folds case, the last, none above
            // entries
            held = static_cast<uint8_t>(
              !this->names_.key_eq().fold ? held | flags
                : (held & FOLDER) != 0    ? ENTRY | FOLDER
                                          : flags
            );
          }
        }
        if (base != folder.size() || !name.starts_with(folder)) {
          folder = name.substr(0, base);
          current = base == 0 ? 0 : this->folder_(name.substr(0, slash));
        }
        this->above_.push_back(current);
        Folder & in = this->folders_[current];
        in.names += added ? 1 : 0;
        if (!collapsed && GitStatusNameEqual{true}(name.substr(base), ".gitignore")) [[unlikely]] {
          in.hasGitignore = true;
          if ((entry.extended & 0x4000) != 0 && entry.stage == 0 && name.substr(base) == ".gitignore") {
            in.marked = true;
          }
        }
      }
    }

    bool empty() const noexcept { return this->names_.empty(); }

    /** The top first. */
    const std::vector<Folder> & folders() const noexcept { return this->folders_; }

    /** The first of the index's entries read, and the one after the last. */
    uint32_t first() const noexcept { return this->first_; }
    uint32_t end() const noexcept { return this->first_ + static_cast<uint32_t>(this->above_.size()); }

    /** The folder holding the `entry`th of the index's entries, one of those read. */
    uint32_t above(size_t entry) const noexcept { return this->above_[entry - this->first_]; }

    /** Gives the folders `name` lies in, itself too with a `/` at its end, the letters they have here. */
    void spell(std::string & name) const {
      for (size_t end = name.rfind('/'); end != std::string::npos && end != 0; end = name.rfind('/', end - 1)) {
        const auto it = this->names_.find(std::string_view(name).substr(0, end));
        if (it != this->names_.end() && (it->second.flags & FOLDER) != 0) {
          name.replace(0, end, this->folders_[it->second.folder].name);
          return;
        }
      }
    }

    /** What the index holds at `name`; `exact`, whether an entry is spelled so. */
    Held at(std::string_view name, bool & exact) const {
      const auto it = this->names_.find(name);
      if (it == this->names_.end()) {
        exact = false;
        return {};
      }
      exact = (it->second.flags & ENTRY) != 0 &&
        (it->first == name || (!this->others_.empty() && this->others_.contains(name)));
      return it->second;
    }

   private:
    /** The folder `at`, known, is `name` here: it and those above it spelled otherwise are noted. */
    void spelled_(uint32_t at, std::string_view name) {
      while (this->folders_[at].name != name) {
        this->folders_[at].twice = true;
        const size_t slash = name.rfind('/');
        if (slash == std::string_view::npos) {
          return;
        }
        name = name.substr(0, slash);
        at = this->folders_[at].above;
      }
    }

    /** The folder `name`, made known with those above it when it is not. */
    uint32_t folder_(std::string_view name) {
      uint32_t found = NONE;
      for (uint32_t below = NONE;;) {
        Held & held = this->names_[name];
        const bool known = (held.flags & FOLDER) != 0;
        if (!known) {
          held.flags = static_cast<uint8_t>((this->names_.key_eq().fold ? held.flags & ~GITLINK : held.flags) | FOLDER);
          held.folder = static_cast<uint32_t>(this->folders_.size());
          this->folders_.push_back({.name = name});
        }
        const uint32_t at = held.folder;
        found = found == NONE ? at : found;
        if (below != NONE) {
          this->folders_[below].above = at;
          ++this->folders_[at].names;
        }
        if (known) {
          this->spelled_(at, name);
          return found;
        }
        const size_t slash = name.rfind('/');
        if (slash == std::string_view::npos || slash == 0) {
          ++this->folders_[0].names;
          return found;
        }
        below = at;
        name = name.substr(0, slash);
      }
    }

    std::unordered_map<std::string_view, Held, GitStatusNameHash, GitStatusNameEqual> names_;
    std::unordered_set<std::string_view> others_;  // the entries folding to one of names_ spelled otherwise
    std::vector<Folder> folders_;
    std::vector<uint32_t> above_;  // the folder of each entry read
    uint32_t first_ = 0;
  };

  inline std::string_view git_held_letters_(
    const GitUntrackedIndex * index, std::string_view above, std::string_view last
  ) {
    if (index == nullptr) [[likely]] {
      return {};
    }
    bool exact = false;
    const GitUntrackedIndex::Held held = index->at(std::string(above).append(last), exact);
    return held.folder == GitUntrackedIndex::NONE ? std::string_view()
                                                  : index->folders()[held.folder].name.substr(above.size());
  }

  /** Which folders hold on disk the names the index has in them and no other, so nothing untracked: the walk need not
   *  open those. Told by a folder's number of names where the volume keeps it, and by every entry found in its place
   *  under that very name, not one the volume folds to it. */
  class GitFullFolders : NonCopyable {
   public:
    struct Task {
      enum Kind : uint8_t { START, FOLDERS, FILES } kind = START;
      uint32_t low = 0;  // in asked_, or files_
      uint32_t high = 0;
    };

    explicit GitFullFolders(const GitUntrackedIndex & index) :
      index_(index), taken_(index.folders().size()), more_(new std::atomic<bool>[index.folders().size()]()) {}

    /** Whether the number tells: one name a file, as the index's names are told apart the way the volume does. */
    static bool told([[maybe_unused]] const std::string & top, [[maybe_unused]] bool fold) noexcept {
#ifdef FSOPT_NOFOLLOW_ANY
      return fold || ::pathconf(top.c_str(), _PC_CASE_SENSITIVE) == 1;
#else
      return false;
#endif
    }

    /** All a walk asks of the disk by itself, where nothing else asks it for the files: each folder of `table`, the
     *  index's, that `asks` holds of, by its name from the top, and its entries while it may be full. */
    template <typename Asks>
    void tell(const std::string & top, const GitIndexTable & table, ThreadPool & pool, const Asks & asks) {
      uint32_t last = GitUntrackedIndex::NONE;
      bool asked = false;
      for (uint32_t i = this->index_.first(); i < this->index_.end(); ++i) {
        const GitIndexTable::Entry & entry = table.entries()[i];
        if ((entry.mode >> 12) == GIT_MODE_TYPE_FOLDER) [[unlikely]] {
          continue;  // not on disk
        }
        const uint32_t at = this->index_.above(i);
        if (at != last) {
          last = at;
          asked = asks(this->index_.folders()[at].name);
          if (asked) {
            this->take(i);
          }
        }
        if (!asked || this->index_.folders()[at].names > FILES_MOST) {
          this->open(at);
        } else {
          this->files_.push_back(i);
        }
      }
      this->top_ = &top;
      this->table_ = &table;
      this->crew_ = new Crew(pool, *this);  // gone with its last thread
      this->crew_->run({Task{}});
      this->settle();
    }

    /** The crew's. */
    void visit(const Task & task, int /*thread*/) noexcept {
      switch (task.kind) {
        case Task::START: this->start_(); break;
        case Task::FOLDERS: this->ask(*this->top_, task.low, task.high); break;
        case Task::FILES: this->askFiles_(task.low, task.high); break;
      }
    }

    /** The folders above the index's `entry`th are to be asked of the disk: the walk opens any other it comes to. */
    void take(uint32_t entry) {
      for (uint32_t at = this->index_.above(entry); !this->taken_[at]; at = this->index_.folders()[at].above) {
        this->taken_[at] = true;
        this->asked_.push_back(at);
      }
    }

    /** How many take() gave. */
    size_t size() const noexcept { return this->asked_.size(); }

    /** `folder` is to be opened; from any thread, as ask(). */
    void open(uint32_t folder) noexcept { this->more_[folder].store(true, std::memory_order_relaxed); }

    /** Whether `found`, a name on disk, is the last of `path`. */
    static bool named(std::string_view found, std::string_view path) noexcept {
      return found == path.substr(path.rfind('/') + 1);
    }

    /** Opens those from `low` to `high` of size() that hold another number of names than the index has in them, and the
     *  one above each that is no folder or has another name on disk. */
    void ask([[maybe_unused]] const std::string & top, uint32_t low, uint32_t high) {
#ifdef FSOPT_NOFOLLOW_ANY
      std::string path = top;
      std::string found;
#endif
      for (uint32_t i = low; i < high; ++i) {
#ifdef FSOPT_NOFOLLOW_ANY
        const GitUntrackedIndex::Folder & folder = this->index_.folders()[this->asked_[i]];
        path.resize(top.size());
        if (!folder.name.empty()) {
          path.resize(watch_below_len(top), '/');
          path.append(folder.name);
        }
        struct stat st;
        uint32_t names = 0;
        const bool known = git_lstat_apple_(path.c_str(), st, found, names) == 0 && S_ISDIR(st.st_mode);
        if (!known || names != folder.names || folder.twice) {
          this->open(this->asked_[i]);
        }
        if (!known || folder.twice || (!folder.name.empty() && !named(found, folder.name))) {
          this->open(folder.above);
        }
#else
        this->open(this->asked_[i]);
#endif
      }
    }

    /** Every folder asked: what leads to those to open is known from here on. One holding a folder not taken is to be
     *  opened, as that name of it was not looked for. */
    void settle() {
      const std::vector<GitUntrackedIndex::Folder> & folders = this->index_.folders();
      for (uint32_t at = 1; at < folders.size(); ++at) {
        if (!this->taken_[at]) {
          this->open(folders[at].above);
        }
      }
      std::vector<bool> led(folders.size());
      for (const uint32_t folder : this->asked_) {
        for (uint32_t at = folder; this->more_[folder].load(std::memory_order_relaxed) && at != 0 && !led[at];
             at = folders[at].above) {
          led[at] = true;
          this->leads_.emplace_back(folders[at].above, at);
        }
      }
      std::ranges::sort(this->leads_);
    }

    /** Whether `folder` is full: `out` is then, in place of what it holds, the folders in it to go on to. */
    bool list(uint32_t folder, GitUntrackedListing & out) const {
      if (!this->full(folder)) {
        return false;
      }
      out.clear();
      for (auto it = std::ranges::lower_bound(this->leads_, std::pair<uint32_t, uint32_t>(folder, 0));
           it != this->leads_.end() && it->first == folder;
           ++it) {
        const std::string_view name = this->index_.folders()[it->second].name;
        out.add(name.substr(name.rfind('/') + 1), GitEntryKind::FOLDER);
      }
      out.hasGitignore = !out.entries.empty() && this->index_.folders()[folder].hasGitignore;
      return true;
    }

    bool full(uint32_t folder) const noexcept {
      return folder != GitUntrackedIndex::NONE && this->taken_[folder] &&
        !this->more_[folder].load(std::memory_order_relaxed);
    }

   private:
    using Crew = WalkCrew<GitFullFolders, Task, 5>;
    static constexpr uint32_t FILES_AT_ONCE = 256;
    static constexpr uint32_t FOLDERS_AT_ONCE = 512;
    // To open a folder costs less than to ask for more files: about the same at 64 a folder, 0.6x at 128 (APFS)
    static constexpr uint32_t FILES_MOST = 64;

    /** Queues all there is to ask. The newest is done first: of a folder with another number of names no file is asked.
     */
    void start_() {
      std::vector<Task> tasks;
      const auto ranges = [&tasks](Task::Kind kind, size_t count, uint32_t most) {
        for (uint32_t low = 0; low < count; low += most) {
          tasks.push_back({.kind = kind, .low = low, .high = std::min(low + most, static_cast<uint32_t>(count))});
        }
      };
      ranges(Task::FILES, this->files_.size(), FILES_AT_ONCE);
      ranges(Task::FOLDERS, this->asked_.size(), FOLDERS_AT_ONCE);
      this->crew_->push(tasks);
    }

    /** Opens the folder of each of files_ from `low` to `high` that the disk has not under its very name, or has as a
     *  folder of files. */
    void askFiles_([[maybe_unused]] uint32_t low, [[maybe_unused]] uint32_t high) {
#ifdef FSOPT_NOFOLLOW_ANY
      std::string path = watch_below_prefix(*this->top_);
      const size_t base = path.size();
      std::string found;
      for (uint32_t i = low; i < high; ++i) {
        const uint32_t above = this->index_.above(this->files_[i]);
        if (!this->full(above)) {
          continue;
        }
        const GitIndexTable::Entry & entry = this->table_->entries()[this->files_[i]];
        path.replace(base, std::string::npos, entry.text());
        struct stat st;
        uint32_t names = 0;
        if (
          git_lstat_apple_(path.c_str(), st, found, names) != 0 || !named(found, path) ||
          (S_ISDIR(st.st_mode) && (entry.mode >> 12) != GIT_MODE_TYPE_GITLINK)
        ) {
          this->open(above);
        }
      }
#endif
    }

    const GitUntrackedIndex & index_;
    const std::string * top_ = nullptr;  // tell()'s
    const GitIndexTable * table_ = nullptr;  // tell()'s
    Crew * crew_ = nullptr;  // tell()'s, while it runs
    std::vector<uint32_t> files_;  // tell()'s, of the index's entries
    std::vector<bool> taken_;
    std::vector<uint32_t> asked_;  // those taken
    std::unique_ptr<std::atomic<bool>[]> more_;  // to open
    std::vector<std::pair<uint32_t, uint32_t>> leads_;  // a folder, and one in it to open or that leads to one; sorted
  };

  /** One call's walk: folders in the order found, each listed ahead and judged once, its answer put in git's order at
   *  the end. */
  class GitUntrackedWalk : NonCopyable {
   public:
    /** `pool`: whose threads list ahead; null: the caller's alone. */
    GitUntrackedWalk(GitRepository & repository, const GitUntrackedOptions & options, ThreadPool * pool) :
      repository_(repository), options_(options), pool_(ThreadPool::hardware_concurrency() < 2 ? nullptr : pool) {}

    /** The answer into `out`; false where only git can tell. */
    bool run(std::string & out) {
      std::shared_ptr<const GitSettings> settings = this->repository_.openWhole(
        GitConfigFiles::ALL,
        this->options_.excludeStandard ? GIT_DECIDES_FILES | GitDecides::IGNORES : GIT_DECIDES_FILES
      );
      const GitPathspecs * pathspecs = nullptr;
      if (
        settings == nullptr ||
        !git_pathspecs_(
          this->options_.pathspecs, *settings, this->repository_.env.pathspecs, this->specs_, pathspecs, true
        ) ||
        (!this->specs_.attributes().empty() && !settings->hasTree())
      ) {
        return false;
      }
      const std::string path = this->repository_.indexFile(*settings, this->options_.indexFile, false);
      this->lsFiles_ = true;
      GitIndexTable index;  // its names are read until the walk ends
      GitIndexObjects objects(this->repository_, settings);
      if (
        path.empty() ||
        !index.read(this->repository_.index(*settings, path), settings->place->gitDir, settings->oidSize()) ||
        !objects.expand(index, GitFoldersOnDisk{settings->top})
      ) {
        return false;
      }
      std::optional<GitAttributeValues> values;  // of the work tree, then the index, as git ls-files reads them
      if (!this->specs_.attributes().empty()) {
        const std::vector<std::string> & names = this->specs_.attributes();
        values.emplace(
          this->repository_,
          *settings,
          settings->top,
          [&](const std::string & file, std::string & text) {
            return objects.copy(index.copyOf(file), file, text);
          },
          std::vector<std::string_view>(names.begin(), names.end())
        );
        this->specs_.judge(*values, settings->top);
      }
      if (!this->take(std::move(settings), index, objects, pathspecs)) {
        return false;
      }
      const std::string & top = this->settings_->top;
      std::optional<GitFullFolders> full;
      // Of names it opens few folders, which costs less than to ask every folder of the index
      if (
        this->pool_ != nullptr && (pathspecs != nullptr || this->options_.everything) &&
        GitFullFolders::told(top, this->fold_)
      ) {
        full.emplace(*this->index_);
        full->tell(top, index, *this->pool_, [pathspecs](std::string_view folder) {
          return pathspecs == nullptr || folder.empty() ||
            pathspecs->below(std::string(folder) + "/") != GitPathspecs::Share::NONE;
        });
      }
      return this->list(full ? &*full : nullptr, out) && this->specs_.told();
    }

    /** `index` and its `objects`, kept by the caller while this lists, as the walk asks them; `pathspecs` in place of
     *  `folders`, null for everything; false where only git can tell. */
    bool take(
      std::shared_ptr<const GitSettings> settings,
      const GitIndexTable & index,
      GitIndexObjects & objects,
      const GitPathspecs * pathspecs
    ) {
      this->settings_ = std::move(settings);
      this->pathspecs_ = pathspecs;
      this->table_ = &index;
      this->objects_ = &objects;
      this->unchecked_.emplace(this->settings_->top, this->settings_->config);
      if (
        (this->options_.ignored && !this->options_.excludeStandard) ||  // git refuses it
        !(this->lsFiles_ ? this->settings_->seesTree() : this->settings_->hasTree())
      ) {
        return false;
      }
      const GitConfig & config = this->settings_->config;
      this->fold_ = config.ignoreCase == 1;
      this->precompose_ = config.precomposeUnicode;
      if (!this->asked_.read(
            this->options_.folders,
            this->options_.everything,
            this->options_.ignored || this->options_.matching,
            this->precompose_
          )) {
        return false;
      }
      this->index_ = std::make_unique<GitUntrackedIndex>(this->fold_);
      const bool limited = pathspecs != nullptr || !this->options_.everything;
      this->letters_ = this->options_.indexed && this->fold_ && limited ? this->index_.get() : nullptr;
      // git add takes the letters of a folder above those asked from any entry
      const bool part = this->lsFiles_ && this->letters_ == nullptr;
      this->index_->read(index, part ? std::string_view(this->within_()) : std::string_view());
      if (this->options_.excludeStandard) {
        this->ignore_ = this->settings_->rules.get();
        this->call_ = this->ignore_->begin(this->repository_.since);  // before any folder is asked of the disk
      }
      return true;
    }

    const GitUntrackedIndex & index() const noexcept { return *this->index_; }

    /** The index taken against the disk, the answer into `out`, what options' `matching` asks for into `matched`;
     * `full`: the folders not to open, or null. */
    bool list(const GitFullFolders * full, std::string & out, std::string * matched = nullptr) {
      const std::string & top = this->settings_->top;
      this->full_ = full;
      std::vector<GitFrame> & frames = this->frames_.emplace_back();
      if (this->options_.excludeStandard) {
        const std::string & started = this->settings_->startedIn();
        const std::string * from = this->lsFiles_ && &started != &top ? &started : nullptr;  // below the top
        if (!this->ignore_->topFrames(top, this->call_, from, frames) || !this->indexRules_(top, 0, frames)) {
          return false;
        }
      }
      Folder & start = this->folders_.emplace_back();
      start.at.tracked = !this->index_->empty();
      start.held = 0;
      start.nests = false;
      start.abs = top;
      start.above = this->pathspecs_ != nullptr ? !this->way_().empty() : !this->options_.everything;
      if (!this->walk_()) {
        return false;
      }
      this->settle_();
      return this->write_(out, matched);
    }

   private:
    // What an entry is to the folder above it, as git ranks it (dir.c's path_treatment): the highest holds.
    static constexpr uint8_t NOTHING = 0;
    static constexpr uint8_t EXCLUDED = 1;
    static constexpr uint8_t UNTRACKED = 2;

    static constexpr uint32_t NONE = UINT32_MAX;

    /** What judges a folder's entries. */
    struct Judge {
      uint32_t frames = 0;  // in frames_
      bool tracked = false;  // index entries lie below it
      bool excluded = false;  // left out by the rules, so all below it is
    };

    struct Folder {
      std::string abs;  // until listed
      std::string added;  // where letters_ has it otherwise than the disk: its name from the top so, `/` at its end
      Judge at;
      uint32_t parent = 0;
      uint32_t item = NONE;  // its own in items_
      uint32_t held = GitUntrackedIndex::NONE;  // in the index's folders
      uint32_t probe = NONE;  // in folders_, the untracked folder listed once a file is found below it
      uint32_t itemsBegin = 0;
      uint32_t itemsEnd = 0;
      GitUntrackedListing * listing = nullptr;
      uint8_t state = NOTHING;
      bool nests = true;  // a repository there is listed as one entry, not entered
      bool above = false;  // of names asked: no more of it is listed than leads to them
      bool leads = false;  // a name asked lies below it
      bool passed = false;  // ignored, and not asked for whole: a repository there is not listed
      bool whole = false;  // ignored and directory: listed itself when all it holds is left out
    };

    /** An entry to list, or a folder entered. */
    struct Item {
      size_t name;  // in names_
      uint32_t size;
      uint32_t folder;  // in folders_, NONE for one not entered
      bool isFolder;
      bool listed;
      bool listable;  // a folder: no index entry has its very name (git's index_name_is_other)
      bool matched;  // of options' `matching`
    };

    GitUntrackedIndex::Held heldAt_(const char * name, const Judge & at, bool & exact) const {
      return at.tracked ? this->index_->at(name, exact) : GitUntrackedIndex::Held{};
    }

    /** An untracked file is below the folder `probe`. */
    void found_(uint32_t probe) {
      this->folders_[probe].state = UNTRACKED;
      Item & item = this->items_[this->folders_[probe].item];
      item.listed = item.listable;
    }

    /** Whether nothing more of `folder` is asked. */
    bool settled_(const Folder & folder) const {
      return folder.probe != NONE && this->folders_[folder.probe].state == UNTRACKED && !this->options_.matching;
    }

    /** Whether git takes `folder`, which may hold a .git, for another repository. */
    GitNested nested_(const std::string & folder) const { return git_nested_(folder, this->settings_->place->gitDir); }

    /** Where a name from the top starts in an absolute path. */
    size_t relative_() const noexcept { return watch_below_len(this->settings_->top); }

    bool ruledOut_(const std::string & path, const Judge & at, bool isFolder) const {
      const std::vector<GitFrame> & frames = this->frames_[at.frames];
      const auto base = static_cast<uint32_t>(this->relative_());
      return !frames.empty() && this->rules_.ruled(path.c_str(), &base, 1, frames.data(), frames.size(), isFolder);
    }

    /** `folder`'s own .gitignore, `held` the folder in the index's, added to what judges its entries; false where only
     *  git can read it. */
    bool readRules_(const std::string & folder, bool hasGitignore, uint32_t held, Judge & at) {
      const bool marked = held != NONE && this->index_->folders()[held].marked;
      if (at.excluded || this->ignore_ == nullptr) {
        return true;
      }
      const bool asks = hasGitignore || !this->call_.revalidate;  // the listing is current, or not what is kept
      if (!asks && !marked) {
        return true;
      }
      std::vector<GitFrame> frames = this->frames_[at.frames];
      const size_t above = frames.size();
      if (asks && !this->ignore_->folderFrames(folder, this->relative_(), this->call_, hasGitignore, frames)) {
        return false;
      }
      if (marked && !this->indexRules_(folder, held, frames)) {
        return false;
      }
      if (frames.size() != above) {
        this->frames_.push_back(std::move(frames));
        at.frames = static_cast<uint32_t>(this->frames_.size() - 1);
      }
      return true;
    }

    /** Adds to `frames` the rules of a .gitignore marked skip-worktree that `folder` holds in the index alone; false
     *  where only git can read them. */
    bool indexRules_(const std::string & folder, uint32_t held, std::vector<GitFrame> & frames) {
      if (!this->index_->folders()[held].marked) [[likely]] {
        return true;
      }
      const std::string path = folder + (folder.ends_with('/') ? "" : "/") + ".gitignore";
      const std::string name = path.substr(this->relative_());  // git looks for the folder as the disk spells it
      const GitIndexTable::Entry * const entry = this->table_->at(name, 0);
      if (entry == nullptr || !this->unchecked_->skipped(name, this->table_->fields(*entry))) {
        return true;
      }
      std::string text;
      const GitIndexCopy copy = git_index_copy_(
        path,
        name,
        [&](const std::string & file, std::string & into) {
          return this->objects_->copy(entry, file, into);
        },
        text
      );
      if (copy == GitIndexCopy::READ) {
        frames.push_back(
          GitFrame{
            .rules = git_parse_rules_(text),
            .base = static_cast<uint32_t>(path.rfind('/') + 1),
            .top = frames.back().top,
            .fold = frames.back().fold,
          }
        );
      }
      return copy != GitIndexCopy::UNKNOWN;
    }

    void add_(std::string_view name, uint32_t folder, bool isFolder, bool listed, bool listable, bool matched = false) {
      this->items_.push_back(
        Item{
          .name = this->names_.size(),
          .size = static_cast<uint32_t>(name.size()),
          .folder = folder,
          .isFolder = isFolder,
          .listed = listed && listable,
          .listable = listable,
          .matched = matched,
        }
      );
      this->names_ += name;
    }

    /** The folder all that is asked lies in, `/` at its end: empty for the top. */
    const std::string & within_() const noexcept {
      return this->pathspecs_ != nullptr ? this->pathspecs_->within() : this->asked_.within();
    }

    /** The folder the pathspecs have git open by its name, `/` at its end: empty for the top. */
    const std::string & way_() const noexcept {
      static const std::string TOP;
      return this->options_.added ? TOP : this->pathspecs_->within();
    }

    /** The name git diff matches for the entry `name` of `in`, `last` its last: git add's, kept in added_ where it is
     *  another. `folder`: the one it is, in the index's folders, NONE for another. */
    const char * addedAs_(const Folder & in, const char * name, std::string_view last, uint32_t folder) {
      const std::string_view above(name, std::strlen(name) - last.size());
      const std::string_view held =
        folder == NONE ? std::string_view() : this->index_->folders()[folder].name.substr(above.size());
      if (in.added.empty() && (held.empty() || held == last)) {
        return name;
      }
      this->added_ = in.added.empty() ? above : std::string_view(in.added);
      this->added_ += held.empty() ? last : held;
      return this->added_.c_str();
    }

    /** How much of `name`, not a file the index has, the pathspecs ask for. */
    GitPathspecs::Share share_(const char * name, bool isFolder, bool tracked) {
      using Share = GitPathspecs::Share;
      const GitPathspecs & pathspecs = *this->pathspecs_;
      std::string & asked = this->name_;
      asked = name;
      if (!isFolder) {
        return pathspecs.matches(asked, false) ? Share::ALL : Share::NONE;
      }
      if (this->options_.added && !tracked && pathspecs.matches(asked, true)) {
        return Share::ALL;  // if a repository of its own, its entry
      }
      asked += '/';
      return !tracked && !this->options_.added ? pathspecs.untracked(asked)
                                               : std::min(pathspecs.below(asked), Share::SOME);
    }

    /** An entry of folder `parent`, judged by `at` as git's treat_path does; `path` absolute, its item's name from
     *  `base` on. False where only git can tell. */
    bool entry_(uint32_t parent, const Judge & at, const std::string & path, size_t base, GitEntryKind kind) {
      const bool isFolder = kind != GitEntryKind::FILE;
      const char * name = path.c_str() + this->relative_();
      bool exact = false;
      const GitUntrackedIndex::Held held = this->heldAt_(name, at, exact);
      if (!isFolder && (held.flags & GitUntrackedIndex::ENTRY) != 0) {
        return true;
      }
      const bool tracked = (held.flags & GitUntrackedIndex::FOLDER) != 0;
      const char * const asked = this->letters_ == nullptr
        ? name
        : this->addedAs_(
            this->folders_[parent], name, std::string_view(path).substr(base), isFolder ? held.folder : NONE
          );
      const GitPathspecs * const pathspecs = this->pathspecs_;
      GitPathspecs::Share share =
        pathspecs == nullptr ? GitPathspecs::Share::ALL : this->share_(asked, isFolder, tracked);
      const bool ignored = this->options_.ignored;
      const bool matching = this->options_.matching;
      // git enters a folder the index has whatever is asked, and lists what the rules leave out unmatched (dir.c's
      // treat_directory): an ignored folder in it is asked no more than simplify_away asks
      const bool near = share == GitPathspecs::Share::NONE && (ignored || matching) && isFolder &&
        pathspecs->nears(this->name_.assign(name));
      if (share == GitPathspecs::Share::NONE && !near) {
        return true;
      }
      const bool excluded = at.excluded || this->ruledOut_(path, at, isFolder);
      if (near && !excluded && !tracked) {
        if (!pathspecs->opens(this->name_ += '/')) {
          return true;
        }
        share = GitPathspecs::Share::SOME;  // entered for nothing but those
      }
      if (excluded && !ignored && !matching) {
        return true;
      }
      if (isFolder && (held.flags & GitUntrackedIndex::GITLINK) != 0) {
        return true;
      }
      const uint32_t probe = this->folders_[parent].probe;
      if (!isFolder && probe != NONE && !excluded) {
        this->found_(probe);
        return true;
      }
      const bool above = isFolder && this->folders_[parent].above &&
        (pathspecs == nullptr ? !this->asked_.holds(asked) : std::strlen(name) + 1 < this->way_().size());
      const bool part = isFolder &&
        (pathspecs == nullptr ? (above || this->asked_.nests()) && this->asked_.leads(asked)
                              : share != GitPathspecs::Share::ALL);
      const bool leads = part && !excluded;
      // an ignored repository of its own what is asked does not take whole: not listed, from git 2.98 on
      const bool passed = excluded && (part || above);
      if (above && !excluded && !tracked && !leads) {
        return true;  // starts as a name asked does
      }
      if (excluded && matching && !(isFolder && tracked)) {
        const GitNested nested = passed ? this->nested_(path) : GitNested::NO;
        if (nested == GitNested::NO) {
          this->add_(std::string_view(path).substr(base), NONE, isFolder, true, !exact, true);
        }
        return nested != GitNested::FAILS;
      }
      const bool whole = this->options_.directory && !tracked && !leads;
      const std::string_view own = std::string_view(path).substr(base);
      if (whole && passed && this->options_.empty) {
        const GitNested nested = this->nested_(path);
        if (nested != GitNested::NO) {
          return nested == GitNested::YES;
        }
      }
      if (!isFolder || (whole && excluded == ignored && this->options_.empty)) {
        uint8_t & state = this->folders_[parent].state;
        state = std::max(state, excluded ? EXCLUDED : UNTRACKED);
        if (excluded == ignored) {
          this->add_(own, NONE, isFolder, true, !exact);
        }
        return true;
      }
      if (kind == GitEntryKind::JUNCTION) {
        return false;
      }
      const auto index = static_cast<uint32_t>(this->folders_.size());
      uint32_t item = NONE;
      if (probe == NONE || matching) {
        item = static_cast<uint32_t>(this->items_.size());
        this->add_(own, index, true, false, !exact);
      }
      Folder & folder = this->folders_.emplace_back();
      folder.abs = path;
      if (asked != name) [[unlikely]] {
        folder.added = asked;
        folder.added += '/';
      }
      folder.at = Judge{.frames = at.frames, .tracked = tracked, .excluded = excluded};
      folder.parent = parent;
      folder.item = item;
      folder.held = held.folder;
      folder.probe = probe != NONE || !whole || this->options_.empty ? probe : index;
      folder.nests = !tracked;
      folder.above = above;
      folder.leads = leads;
      folder.passed = passed;
      folder.whole = whole;
      return true;
    }

    /** The first folder, and those found on the way, listed and judged; false where only git can tell. */
    bool walk_() {
      using Ahead = ListAhead<GitUntrackedListing>;
      std::unique_ptr<Ahead, typename Ahead::Close> ahead;
      GitUntrackedListing own;
      own.precompose = this->precompose_;
      for (size_t next = 0, offered = 0; next < this->folders_.size(); ++next) {
        const bool settled = this->settled_(this->folders_[next]);
        GitUntrackedListing * listing = this->folders_[next].listing;
        if (listing != nullptr) {
          ahead->take(*listing);
        } else {
          listing = &own;
          const bool above = this->folders_[next].above;
          const bool full = !settled && !above && this->isFull_(next, own);
          own.abs = this->folders_[next].abs;
          if (full) {
            // One passed through to those in it git lists all the same
            if (!own.entries.empty() && !own.opens()) {
              own.entries.clear();
            }
          } else if (!settled) {
            const std::string_view name =
              next == 0 ? std::string_view() : std::string_view(own.abs).substr(this->relative_());
            if (above && this->pathspecs_ != nullptr) {
              own.clear();
              own.hasGit = own.hasGitignore = true;  // each is asked by its name
              git_list_way_(this->way_(), name.size() + (name.empty() ? 0 : 1), own);
            } else if (above) {
              const std::string_view added = this->folders_[next].added;
              this->asked_.list(added.empty() ? name : added.substr(0, added.size() - 1), own, this->letters_);
            } else {
              own.list();
            }
          }
        }
        if (
          !settled && (listing->outcome == GitUntrackedListing::Outcome::UNREADABLE || !this->judge_(next, *listing))
        ) {
          return false;
        }
        if (listing != &own) {
          ahead->done(*listing);
        }
        if (this->pool_ == nullptr || this->folders_.size() < next + 3) {
          continue;
        }
        offered = std::max(offered, next + 1);
        for (; offered < this->folders_.size() && offered <= next + Ahead::WINDOW; ++offered) {
          const Folder & folder = this->folders_[offered];
          if (folder.above || (this->full_ != nullptr && this->full_->full(folder.held)) || this->settled_(folder)) {
            continue;
          }
          if (ahead == nullptr) {
            ahead.reset(Ahead::create(*this->pool_));
          }
          GitUntrackedListing & slot = ahead->slot();
          slot.abs = this->folders_[offered].abs;
          slot.precompose = this->precompose_;
          this->folders_[offered].listing = &slot;
          ahead->offer(slot);
        }
        if (ahead != nullptr) {
          ahead->kick();
        }
      }
      return true;
    }

    bool isFull_(size_t folder, GitUntrackedListing & out) const {
      return this->full_ != nullptr && this->full_->list(this->folders_[folder].held, out);
    }

    bool judge_(size_t index, const GitUntrackedListing & listing) {
      Folder & folder = this->folders_[index];
      std::string path = std::move(folder.abs);
      folder.listing = nullptr;
      const GitNested nested = folder.nests && listing.hasGit ? this->nested_(path) : GitNested::NO;
      if (nested == GitNested::FAILS) {
        return false;
      }
      if (nested == GitNested::YES) {
        if (folder.leads || folder.passed) {
          folder.whole = false;
          return true;  // git lists none a name asked lies in, nor an ignored one not asked for whole
        }
        if (folder.probe != NONE) {
          this->found_(folder.probe);
        } else {
          Item & item = this->items_[folder.item];
          item.listed = item.listable && folder.at.excluded == this->options_.ignored;
          folder.state = folder.at.excluded ? EXCLUDED : UNTRACKED;
          folder.whole = false;
        }
        return true;
      }
      // The top's come with its frames
      if (index != 0 && !this->readRules_(path, listing.hasGitignore, folder.held, folder.at)) {
        return false;
      }
      const Judge at = folder.at;  // `folder` moves as entries are found
      folder.itemsBegin = static_cast<uint32_t>(this->items_.size());
      path += path.ends_with('/') ? "" : "/";
      const size_t base = path.size();
      for (const GitUntrackedListing::Entry & entry : listing.entries) {
        const std::string_view name = std::string_view(listing.names).substr(entry.name, entry.size);
        if (this->fold_ && GitStatusNameEqual{true}(name, ".git")) [[unlikely]] {
          continue;
        }
        path.resize(base);
        path += name;
        if (!this->entry_(static_cast<uint32_t>(index), at, path, base, entry.kind)) {
          return false;
        }
      }
      this->folders_[index].itemsEnd = static_cast<uint32_t>(this->items_.size());
      return true;
    }

    /** With ignored and directory, each folder whose entries are all left out listed beside them (dir.c
     *  treat_directory): one found later never holds one found before it, so from the last up. */
    void settle_() {
      if (!this->options_.ignored || !this->options_.directory) {
        return;
      }
      for (size_t i = this->folders_.size(); i-- > 1;) {
        Folder & folder = this->folders_[i];
        if (folder.whole && folder.state == NOTHING) {
          folder.state = UNTRACKED;  // an empty folder
        }
        if (folder.whole && folder.state == EXCLUDED) {
          this->items_[folder.item].listed = this->items_[folder.item].listable;
        }
        uint8_t & above = this->folders_[folder.parent].state;
        above = std::max(above, folder.state);
      }
    }

    /** The items listed into `out`, or `matched`, in byte order, each ended by a NUL: a folder's sorted as its names
     * end in `/`. False where git ls-files stops: one is a folder above all that is asked. */
    bool write_(std::string & out, std::string * matched) {
      const size_t least = this->lsFiles_ ? this->within_().size() : 0;
      const char * names = this->names_.data();
      const auto less = [names](const Item & left, const Item & right) {
        const size_t common = std::min(left.size, right.size);
        const int order = std::memcmp(names + left.name, names + right.name, common);
        if (order != 0) {
          return order < 0;
        }
        const auto next = [names, common](const Item & item) -> int {
          return item.size > common ? static_cast<unsigned char>(names[item.name + common]) : (item.isFolder ? '/' : 0);
        };
        return next(left) < next(right);
      };
      struct Open {
        uint32_t at;
        uint32_t end;
        size_t prefix;  // of the folder above
      };
      std::vector<Open> stack;
      std::string prefix;
      const auto enter = [&](const Folder & folder, size_t above) {
        std::sort(this->items_.begin() + folder.itemsBegin, this->items_.begin() + folder.itemsEnd, less);
        stack.push_back(Open{.at = folder.itemsBegin, .end = folder.itemsEnd, .prefix = above});
      };
      enter(this->folders_[0], 0);
      while (!stack.empty()) {
        Open & open = stack.back();
        if (open.at == open.end) {
          prefix.resize(open.prefix);
          stack.pop_back();
          continue;
        }
        const Item & item = this->items_[open.at++];
        const std::string_view name(names + item.name, item.size);
        if (item.listed) {
          if (prefix.size() + name.size() + 2 < least) {
            out.clear();
            return git_linked_way_(this->settings_->top, this->within_());
          }
          std::string & into = item.matched ? *matched : out;
          into += prefix;
          into += name;
          if (item.isFolder) {
            into += '/';
          }
          into += '\0';
        }
        if (item.folder != NONE) {
          const Folder & folder = this->folders_[item.folder];
          if (folder.itemsBegin != folder.itemsEnd) {
            const size_t above = prefix.size();
            // git add gives a folder the letters the index has it in (adjust_dirname_case)
            const bool spells = this->options_.added && folder.held != GitUntrackedIndex::NONE;
            prefix += spells ? this->index_->folders()[folder.held].name.substr(above) : name;
            prefix += '/';
            enter(folder, above);
          }
        }
      }
      return true;
    }

    GitRepository & repository_;
    const GitUntrackedOptions & options_;
    ThreadPool * const pool_;
    std::shared_ptr<const GitSettings> settings_;
    bool fold_ = false;  // core.ignoreCase
    bool lsFiles_ = false;  // git ls-files' answer, not git status'
    bool precompose_ = false;
    GitAskedNames asked_;  // options_.folders
    GitPathspecs specs_;  // options_.pathspecs, as run() reads them
    const GitPathspecs * pathspecs_ = nullptr;  // null: everything, or options_.folders
    const GitIndexTable * table_ = nullptr;  // the caller's
    GitIndexObjects * objects_ = nullptr;  // the caller's
    std::optional<GitUncheckedEntries> unchecked_;
    std::unique_ptr<GitUntrackedIndex> index_;
    const GitUntrackedIndex * letters_ =
      nullptr;  // index_ where what is asked goes by its letters (options' `indexed`)
    std::string added_;  // addedAs_'s
    const GitFullFolders * full_ = nullptr;
    GitIgnoreRules * ignore_ = nullptr;  // the repository's, settings_' own; null: no rules
    GitIgnoreCall call_;  // this call's, of ignore_
    IgnoreSet rules_;  // empty: git's frames alone judge
    std::vector<std::vector<GitFrame>> frames_;
    std::vector<Folder> folders_;  // each after the one holding it
    std::vector<Item> items_;  // each folder's side by side
    std::string names_;
    std::string name_;  // share_'s
  };

  /** options' answer into `out`; false where only git can tell. */
  inline bool git_untracked_run(
    GitRepository & repository, const GitUntrackedOptions & options, ThreadPool * pool, std::string & out
  ) {
    return GitUntrackedWalk(repository, options, pool).run(out);
  }

}  // namespace fast_fs_hash

#endif
