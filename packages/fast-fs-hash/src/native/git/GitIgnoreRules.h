/**
 * GitIgnoreRules.h — git's ignore rules for the entries of each folder asked about, kept between calls.
 */

#ifndef _FAST_FS_HASH_GIT_IGNORE_RULES_H
#define _FAST_FS_HASH_GIT_IGNORE_RULES_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/GitIgnoreCache.h"
#include "git/git-config-files.h"
#include "git/git-files.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // A path's answer.
  inline constexpr uint8_t GIT_IGNORED_NO = 0;
  inline constexpr uint8_t GIT_IGNORED_YES = 1;
  inline constexpr uint8_t GIT_IGNORED_UNKNOWN = 2;

  /** What a folder itself says of its entries. */
  struct GitFolderFiles {
    GitReads reads;
    bool told = true;  // false: git takes nothing in it as the work tree's, or only git can tell its rules
    bool failed = false;  // a read failed that may not fail again
    bool pruned = false;  // an ignored folder: its .gitignore is not read
    bool gone = false;  // not there, or below one that is not: nothing in it
    bool top = false;  // a work tree's
    bool fold = false;  // a top's core.ignoreCase
    bool gitignoreTold = true;  // false: its .gitignore failed to be read
    std::shared_ptr<const IgnoreRules> gitignore;
    std::shared_ptr<const IgnoreRules> exclude;  // a top's info/exclude
    std::shared_ptr<const IgnoreRules> excludesFile;  // a top's core.excludesFile
  };

  /** What decides of a folder's entries: what it says, after the folders above it. */
  struct GitFolderRules {
    uint64_t number = 0;  // its own among those of one GitIgnoreRules
    uint64_t above = 0;  // the number of the folder's above; 0: of the work tree's top
    std::shared_ptr<const GitFolderFiles> files;
    std::vector<GitFrame> frames;
    bool told = true;
    bool ignored = false;  // the folder is, so each entry is
    bool dirOnly = false;  // a line of `frames` is for folders only
  };

  /** The ignore rules of one read of a repository's config, which outlives them. Each folder's are kept and, unless
   * they are to stay as read, asked of the disk once a call. One mutex guards them, the disk asked under it: calls at
   * once read a file once. */
  class GitIgnoreRules : NonCopyable {
   public:
    /** `top`: the work tree's, as the paths asked spell it; `config`: one git check-ignore takes; `inIndex`: each
     * .gitignore git reads there when none opens, for rules of one call only. */
    GitIgnoreRules(
      const std::string & xdgGit,
      const std::string & top,
      const std::string & commonDir,
      const GitConfig & config,
      bool revalidate,
      GitInIndex inIndex = {}
    ) :
      xdgGit_(xdgGit),
      top_(top),
      commonDir_(commonDir),
      config_(config),
      revalidate_(revalidate),
      inIndex_(std::move(inIndex)) {}

    /** A new call's number, by which of() knows what was asked of the disk since. Past KEPT_MAX folders it forgets
     * them, unless they are to stay as read. */
    uint64_t begin() {
      const std::scoped_lock lock(this->mutex_);
      if (this->revalidate_ && this->folders_.size() > KEPT_MAX) [[unlikely]] {
        this->folders_.clear();
        this->texts_.clear();
      }
      return ++this->calls_;
    }

    /** GIT_IGNORED_* for `path`, below the top, a repository in the work tree a folder like any other; `folder`: judged
     *  as one whatever is on disk, then as git judges `path/`: by the rules above and its own .gitignore, last name
     *  empty, a folder-only line by the disk. */
    uint8_t of(const std::string & path, uint64_t call, bool folder) {
      const std::scoped_lock lock(this->mutex_);
      const GitFolderRules & rules = this->folder_(path.substr(0, watch_parent_folder_len(path)), call);
      if (!rules.told) {
        return GIT_IGNORED_UNKNOWN;
      }
      if (rules.ignored || (folder && this->judged_(rules, nullptr, path, true))) {
        return GIT_IGNORED_YES;
      }
      const IgnoreRules * own = nullptr;
      std::string slashed;
      if (folder) {
        const GitFolderFiles & files = *this->folder_(path, call).files;
        if (!files.gitignoreTold) {
          return GIT_IGNORED_UNKNOWN;
        }
        own = files.gitignore.get();
        slashed = path + '/';
      }
      const std::string & judged = folder ? slashed : path;
      bool ignored = this->judged_(rules, own, judged, false);
      if (
        (rules.dirOnly || (own != nullptr && own->hasDirOnly)) && this->judged_(rules, own, judged, true) != ignored
      ) {
        ignored = ignored != (git_entry_kind_(path) == GitEntryKind::FOLDER);
      }
      return ignored ? GIT_IGNORED_YES : GIT_IGNORED_NO;
    }

    /** GIT_IGNORED_* for the top itself, which git judges as an empty path. */
    uint8_t ofTop(uint64_t call) {
      const std::scoped_lock lock(this->mutex_);
      const GitFolderRules & rules = this->folder_(this->top_, call);
      if (!rules.told) {
        return GIT_IGNORED_UNKNOWN;
      }
      int8_t said = 0;
      for (const GitFrame & frame : rules.frames) {  // the lowest first
        said = frame.rules != nullptr && frame.rules->stars != 0 ? frame.rules->stars : said;
      }
      return said > 0 ? GIT_IGNORED_YES : GIT_IGNORED_NO;
    }

   private:
    static constexpr size_t KEPT_MAX = size_t{1} << 15;  // some 20 MB

    struct Held {
      std::shared_ptr<const GitFolderRules> rules;
      uint64_t asked = 0;  // the call the disk was asked for, the folders above asked for it or a later one
    };

    using Entry = std::unordered_map<std::string_view, Held>::value_type;  // stays in place while others are added

    /** Whether `rules` ignore `path`, an entry of their folder; `own`: the rules of a `path` ending in `/`, deciding
     *  first. */
    bool judged_(
      const GitFolderRules & rules, const IgnoreRules * own, const std::string & path, bool folder
    ) const noexcept {
      const int mine = own != nullptr ? own->verdict("", folder) : 0;  // `""` holds no letter to fold
      if (mine != 0) {
        return mine > 0;
      }
      const uint32_t base = rules.frames.front().base;  // the top's frame: where a name from the top starts
      return this->none_.ruled(path.c_str(), &base, 1, rules.frames.data(), rules.frames.size(), folder);
    }

    bool stands_(const Held & held, uint64_t call) const noexcept {
      return held.rules != nullptr && (!this->revalidate_ || held.asked >= call);
    }

    /** `folder`'s rules, the top's or below it, as they are or were since `call` began: up to a folder whose rules
     *  stand, then down, by a list as a path may hold more folders than a pool thread's stack has room for. */
    const GitFolderRules & folder_(const std::string & folder, uint64_t call) {
      const std::string * text = nullptr;  // the keys added: views into one copy of `folder`, not a path each
      const auto at = [&](size_t length) -> Entry * {
        if (
          const auto it = this->folders_.find(std::string_view(folder).substr(0, length)); it != this->folders_.end()
        ) {
          return &*it;
        }
        if (text == nullptr) {
          text = &this->texts_.emplace_back(folder);
        }
        return &*this->folders_.try_emplace(std::string_view(*text).substr(0, length)).first;
      };
      Entry * entry = at(folder.size());
      while (!this->stands_(entry->second, call)) {
        this->way_.push_back(entry);
        if (entry->first.size() <= this->top_.size()) {
          break;
        }
        entry = at(watch_parent_folder_len(entry->first));
      }
      const GitFolderRules * above = this->stands_(entry->second, call) ? entry->second.rules.get() : nullptr;
      for (; !this->way_.empty(); this->way_.pop_back()) {
        Entry & step = *this->way_.back();
        this->path_.assign(step.first);  // ended by a NUL, as the disk asks
        this->renew_(step.second, above, this->path_);
        step.second.asked = call;
        above = step.second.rules.get();
      }
      return *above;
    }

    /** Asks the disk for the rules of `folder`, `above` those of the folder above it as they are now. */
    void renew_(Held & held, const GitFolderRules * above, const std::string & folder) {
      const bool moved = held.rules == nullptr || held.rules->above != (above == nullptr ? 0 : above->number);
      std::shared_ptr<const GitFolderFiles> files = held.rules == nullptr ? nullptr : held.rules->files;
      const bool pruned = !moved
        ? files->pruned
        : above != nullptr && above->told && (above->ignored || this->judged_(*above, nullptr, folder, true));
      if (
        files == nullptr || files->pruned != pruned || files->failed || (moved && files->gone) || !files->reads.hold()
      ) {
        files = this->read_(folder, above, pruned);
      }
      if (moved || files != held.rules->files) {
        held.rules = this->joined_(above, files, folder);
      }
    }

    std::shared_ptr<const GitFolderRules> joined_(
      const GitFolderRules * above, const std::shared_ptr<const GitFolderFiles> & files, std::string_view folder
    ) {
      auto rules = std::make_shared<GitFolderRules>();
      rules->number = ++this->joins_;
      rules->above = above == nullptr ? 0 : above->number;
      rules->files = files;
      rules->told = files->told && (above == nullptr || above->told);
      if (!rules->told) {
        return rules;
      }
      const auto base = static_cast<uint32_t>(watch_below_len(folder));
      const auto add = [&](const std::shared_ptr<const IgnoreRules> & from, uint32_t top, bool fold) {
        rules->frames.push_back(GitFrame{.rules = from, .base = base, .top = top, .fold = fold});
      };
      if (files->top) {
        // The lowest first; info/exclude's stands for the work tree where it holds no line
        if (files->excludesFile) {
          add(files->excludesFile, static_cast<uint32_t>(folder.size()), files->fold);
        }
        add(files->exclude, static_cast<uint32_t>(folder.size()), files->fold);
      } else {
        rules->frames = above->frames;
        rules->ignored = files->pruned;
      }
      if (files->gitignore) {
        add(files->gitignore, rules->frames.back().top, rules->frames.back().fold);
      }
      rules->dirOnly = std::ranges::any_of(rules->frames, [](const GitFrame & frame) {
        return frame.rules && frame.rules->hasDirOnly;
      });
      return rules;
    }

    std::shared_ptr<const GitFolderFiles> read_(
      const std::string & folder, const GitFolderRules * above, bool pruned
    ) const {
      auto files = std::make_shared<GitFolderFiles>();
      files->pruned = pruned;
      if (above != nullptr && above->files->gone) {  // not asked: its path may be too long for the disk to tell
        files->gone = true;
        return files;
      }
      GitReads & reads = files->reads;
      if (above == nullptr) {
        this->readTop_(*files);
      } else if (
        const GitEntryKind kind = reads.kind(folder); kind != GitEntryKind::FOLDER && kind != GitEntryKind::JUNCTION
      ) {
        // Below a file git takes the names for a missing folder's; beyond a symlink nothing.
        files->told = kind != GitEntryKind::UNREADABLE && (kind != GitEntryKind::FILE || !reads.isLink(folder));
        files->gone = kind == GitEntryKind::GONE;
        return files;
      }
      if (files->top || !pruned) {
        const std::string path = watch_child_path(folder, ".gitignore");
        files->gitignore = rules_(*files, path, true, files->gitignoreTold);
        if (files->gitignore == nullptr && this->inIndex_) [[unlikely]] {
          std::string text;
          switch (git_index_copy_(path, path.substr(watch_below_len(this->top_)), this->inIndex_, text)) {
            case GitIndexCopy::READ: files->gitignore = git_parse_rules_(text); break;
            case GitIndexCopy::UNKNOWN: files->gitignoreTold = false; break;
            case GitIndexCopy::NONE: break;
          }
        }
        files->told = files->told && files->gitignoreTold;
      }
      return files;
    }

    void readTop_(GitFolderFiles & files) const {
      files.top = true;
      files.fold = this->config_.ignoreCase == 1;
      files.exclude = rules_(files, this->commonDir_ + "/info/exclude", false, files.told);
      const std::optional<std::string> file = git_core_file_(
        this->config_.hasExcludesFile ? &this->config_.excludesFile : nullptr,
        this->xdgGit_.empty() ? std::string() : this->xdgGit_ + "/ignore",
        this->top_,
        files.reads
      );
      files.told = files.told && file;
      if (file && !file->empty()) {
        files.excludesFile = rules_(files, *file, false, files.told);
      }
    }

    /** The lines of `path`: none of a file not there or that may not be read, as git, which fails on a folder named
     *  for rules, but not on a .gitignore (`noFollow`) that is one; `told` cleared where a read fails. */
    static std::shared_ptr<const IgnoreRules> rules_(
      GitFolderFiles & files, const std::string & path, bool noFollow, bool & told
    ) {
      std::string text;
      const GitFileRead got = files.reads.read(path, text, noFollow);
      if (got == GitFileRead::OTHER && git_stamp_(path, noFollow, !noFollow).present) [[unlikely]] {
        files.failed = true;
        told = false;
      }
      if (got == GitFileRead::LARGE || text.size() >= GIT_RULES_SIZE) [[unlikely]] {
        told = told && noFollow;  // one that is no .gitignore ends git
        return nullptr;
      }
      return got == GitFileRead::READ ? git_parse_rules_(text) : nullptr;
    }

    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): the repository's and its settings', which own
    // this
    const std::string & xdgGit_;
    const std::string & top_;
    const std::string & commonDir_;
    const GitConfig & config_;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    const bool revalidate_;
    const GitInIndex inIndex_;
    const IgnoreSet none_;  // no rules but git's
    std::mutex mutex_;  // those below
    uint64_t calls_ = 0;
    uint64_t joins_ = 0;
    std::vector<Entry *> way_;  // folder_'s alone, empty between its calls
    std::string path_;  // folder_'s alone: the folder it renews
    std::deque<std::string> texts_;  // the bytes of folders_'s keys, each a path asked: memory linear in what is asked
    std::unordered_map<std::string_view, Held> folders_;
  };

}  // namespace fast_fs_hash

#endif
