/**
 * GitIgnoreRules.h — git's ignore rules for the entries of each folder asked about, kept between calls.
 */

#ifndef _FAST_FS_HASH_GIT_IGNORE_RULES_H
#define _FAST_FS_HASH_GIT_IGNORE_RULES_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "core/includes.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-shared-registry.h"
#include "io/path-spelling.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A file's gitignore lines parsed; null when it holds none. */
  inline std::shared_ptr<const IgnoreRules> git_parse_rules_(const std::string & text) {
    const auto rules = std::make_shared<IgnoreRules>();
    git_each_line_(text, [&](std::string_view line) {
      rules->add(std::string(line));
    });
    return rules->empty() ? nullptr : rules;
  }

  /** What git makes of a rules file it names (dir.c add_patterns), by git_read_'s answer: `got`, `text` and `stamp`. */
  struct GitRulesFile {
    std::shared_ptr<const IgnoreRules> rules;  // none of one git does not read
    bool failed = false;  // a regular file there this process failed to read (out of descriptors): only git can tell
    bool refused = false;  // git dies on it (add_patterns_from_file_1)
  };

  /** Whether git, opening the folder `path` as a rules file, reads it as empty (add_patterns: size 0, as a folder on
   *  btrfs) rather than failing on it. Git for Windows' open fails on every folder. */
  inline bool git_rules_folder_empty_([[maybe_unused]] const std::string & path) {
#ifdef _WIN32
    return false;
#else
    struct stat st;
    return ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode) && st.st_size == 0;
#endif
  }

  /** GitRulesFile of `path`; `noFollow`: a .gitignore, which git leaves out where it dies on another rules file: a
   *  folder the open reached (a link to one followed), or one as large as GIT_RULES_SIZE. A FIFO or another device
   *  gives no rules: git's open waits for a writer there, and a read of ours never blocks. */
  inline GitRulesFile git_rules_file_(
    GitFileRead got, const std::string & text, const GitFileStamp & stamp, const std::string & path, bool noFollow
  ) {
    GitRulesFile file;
    const bool large = got == GitFileRead::LARGE || text.size() >= GIT_RULES_SIZE;
    file.failed = got == GitFileRead::OTHER && stamp.present;
    file.refused = !noFollow && (large || (got == GitFileRead::FOLDER && !git_rules_folder_empty_(path)));
    if (got == GitFileRead::READ && !large) {
      file.rules = git_parse_rules_(text);
    }
    return file;
  }

  /** Bytes counted in a count while their owner lives. */
  struct GitCountedBytes {
    std::shared_ptr<std::atomic<int64_t>> held;  // null: none counted
    int64_t bytes = 0;

    GitCountedBytes() = default;
    GitCountedBytes(const GitCountedBytes &) = delete;
    GitCountedBytes & operator=(const GitCountedBytes &) = delete;
    ~GitCountedBytes() {
      if (this->held != nullptr) {
        this->held->fetch_sub(this->bytes, std::memory_order_relaxed);
      }
    }

    /** Counts `size` in `in` (null: nowhere), once. */
    void count(const std::shared_ptr<std::atomic<int64_t>> & in, int64_t size) {
      if (in != nullptr) [[likely]] {
        in->fetch_add(size, std::memory_order_relaxed);
        this->bytes = size;
        this->held = in;
      }
    }
  };

  /** About the heap bytes of `rules`, by the number of its patterns, their text mostly held in each. */
  inline int64_t git_rules_bytes_(const IgnoreRules * rules) noexcept {
    return rules == nullptr
      ? 0
      : static_cast<int64_t>(sizeof(IgnoreRules) + (rules->patterns.capacity() * sizeof(IgnorePattern)));
  }

  /** A rules file several work trees name (a global core.excludesFile), read once for them all. */
  struct GitSharedRulesFile {
    GitRulesFile read;
    GitFileStamp stamp;  // as read: its owner checks it, the readers' own reads leave it out
    std::vector<std::string> tops;  // the work trees that read it, forgotten with it
    GitCountedBytes counted;  // its rules', which no reader's record counts
  };

  /** The shared rules files by path, their owner's, which forgets one that changed. */
  using GitSharedRules = std::unordered_map<std::string, GitSharedRulesFile>;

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
    bool entered = false;  // its .gitignore was asked for
    bool listed = false;  // taken for a folder from a walk's listing, maybe through a link, `reads` not telling
    std::shared_ptr<const IgnoreRules> gitignore;
    std::shared_ptr<const IgnoreRules> exclude;  // a top's info/exclude
    std::shared_ptr<const IgnoreRules> excludesFile;  // a top's core.excludesFile
    bool excludesShared = false;  // it is a GitSharedRulesFile's, counted there
    GitCountedBytes counted;  // its own, while a reader holds it
  };

  /** What a folder with nothing to say says: one copy shared. */
  inline const std::shared_ptr<const GitFolderFiles> & git_folder_none_() {
    static const std::shared_ptr<const GitFolderFiles> none = std::make_shared<const GitFolderFiles>();
    return none;
  }

  /** About the heap bytes of `files` and the rules it alone holds. */
  inline int64_t git_folder_files_bytes_(const GitFolderFiles & files) noexcept {
    return static_cast<int64_t>(sizeof(GitFolderFiles)) + git_rules_bytes_(files.gitignore.get()) +
      git_rules_bytes_(files.exclude.get()) + (files.excludesShared ? 0 : git_rules_bytes_(files.excludesFile.get()));
  }

  /** `files`, read now, counted in `held` (null: nowhere) until the last reader holding it lets it go. */
  inline std::shared_ptr<const GitFolderFiles> git_counted_files_(
    std::shared_ptr<GitFolderFiles> files, const std::shared_ptr<std::atomic<int64_t>> & held
  ) {
    files->counted.count(held, git_folder_files_bytes_(*files));
    return files;
  }

  /** What the folders below one work tree's top say, read by its real path, by the path from the top and whether the
   *  folder is pruned: one copy for every GitIgnoreRules on the tree, a watcher's too, in every thread, each reader
   *  checking a record's reads as it checks its own. The top's own say is each reader's, as its config decides it. */
  class GitSharedFolders : NonCopyable {
   public:
    const std::string top;  // the real path

    // Its work tree's count, of which bytes_ are the keys', each record counting itself
    const std::shared_ptr<std::atomic<int64_t>> held;

    GitSharedFolders(std::string realTop, std::shared_ptr<std::atomic<int64_t>> count) :
      top(std::move(realTop)), held(std::move(count)) {}

    ~GitSharedFolders() { this->held->fetch_sub(this->bytes_, std::memory_order_relaxed); }

    /** The record last published of the folder `below` the top, null where none is. */
    std::shared_ptr<const GitFolderFiles> get(std::string_view below, bool pruned) {
      const std::scoped_lock lock(this->mutex_);
      const auto it = this->records_.find(below);
      if (it == this->records_.end()) {
        return nullptr;
      }
      const Slot & slot = it->second[pruned ? 1 : 0];
      return slot.files != nullptr ? slot.files : slot.told.lock();
    }

    /** Publishes `files` of the folder `below` the top in place of `seen`, what get() gave before their read, begun at
     *  `since`, and gives them back; else the one another reader published meanwhile, which stays: the caller's to
     * check. Told of a change since, they are known only while a reader keeps them; after a clear() they are not
     * published. Past KEPT_MAX folders it forgets them all first. */
    std::shared_ptr<const GitFolderFiles> put(
      std::string_view below,
      bool pruned,
      const std::shared_ptr<const GitFolderFiles> & files,
      const GitFolderFiles * seen,
      uint64_t since
    ) {
      std::shared_ptr<const GitFolderFiles> dropped;  // released past the lock
      std::unordered_map<std::string, Pair, Hash, std::equal_to<>> forgotten;
      const std::scoped_lock lock(this->mutex_);
      if (this->cleared() > since) [[unlikely]] {
        return files;
      }
      auto it = this->records_.find(below);
      if (it == this->records_.end()) {
        if (this->records_.size() >= KEPT_MAX) [[unlikely]] {
          forgotten.swap(this->records_);
          this->count_(-this->bytes_);
        }
        it = this->records_.try_emplace(std::string(below)).first;
        this->count_(keyBytes_(it->first));
      }
      Slot & slot = it->second[pruned ? 1 : 0];
      std::shared_ptr<const GitFolderFiles> there = slot.files != nullptr ? slot.files : slot.told.lock();
      if (there != nullptr && there.get() != seen) [[unlikely]] {
        return there;
      }
      if (this->changes() == since) [[likely]] {
        dropped = std::exchange(slot.files, files);
      } else {
        dropped = std::exchange(slot.files, nullptr);
        slot.told = files;
      }
      return files;
    }

    /** Moves at each changed() and clear(): what a reader took before may not hold. */
    uint64_t changes() const noexcept { return this->changes_.load(std::memory_order_acquire); }

    /** changes() as the last clear() left it: a reader forgets what it took before. */
    uint64_t cleared() const noexcept { return this->cleared_.load(std::memory_order_relaxed); }

    /** An ignore file on the tree changed, a watcher tells: every reader asks the disk again for what it keeps. The
     *  record of `below` (under the top, empty: the top) is known from here on only while a reader keeps it: a folder
     *  moved away and back is told as new, its record as good as before. */
    void changed(std::string_view below) {
      std::array<std::shared_ptr<const GitFolderFiles>, 2> dropped;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      if (const auto it = this->records_.find(below); it != this->records_.end()) {
        bool kept = false;
        for (size_t i = 0; i < dropped.size(); ++i) {
          Slot & slot = it->second[i];
          if (slot.files != nullptr) {
            slot.told = slot.files;
            dropped[i] = std::move(slot.files);
          }
          kept = kept || slot.told.use_count() > (dropped[i] != nullptr ? 1 : 0);
        }
        if (!kept) {
          this->count_(-keyBytes_(it->first));
          this->records_.erase(it);
        }
      }
      this->changes_.store(this->changes() + 1, std::memory_order_release);
    }

    /** As changed(), what is published kept: a watcher just read it. */
    void recheck() {
      const std::scoped_lock lock(this->mutex_);
      this->changes_.store(this->changes() + 1, std::memory_order_release);
    }

    /** Forgets every record, for every reader. */
    void clear() {
      std::unordered_map<std::string, Pair, Hash, std::equal_to<>> forgotten;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      forgotten.swap(this->records_);
      this->count_(-this->bytes_);
      this->cleared_.store(this->changes() + 1, std::memory_order_relaxed);
      this->changes_.store(this->cleared(), std::memory_order_release);
    }

   private:
    static constexpr size_t KEPT_MAX = size_t{1} << 15;  // as GitIgnoreRules'
    struct Slot {
      std::shared_ptr<const GitFolderFiles> files;  // null: none published since changed()
      std::weak_ptr<const GitFolderFiles> told;  // the one changed() let go of
    };
    using Pair = std::array<Slot, 2>;  // by pruned
    /** About a key's bytes, with its node and bucket. */
    static int64_t keyBytes_(const std::string & key) noexcept {
      return static_cast<int64_t>(sizeof(std::pair<const std::string, Pair>) + (3 * sizeof(void *)) + key.capacity());
    }

    struct Hash {
      using is_transparent = void;
      size_t operator()(std::string_view text) const noexcept { return std::hash<std::string_view>()(text); }
    };

    void count_(int64_t change) noexcept {
      this->bytes_ += change;
      this->held->fetch_add(change, std::memory_order_relaxed);
    }

    std::mutex mutex_;  // those below
    std::unordered_map<std::string, Pair, Hash, std::equal_to<>> records_;
    int64_t bytes_ = 0;  // the keys'
    std::atomic<uint64_t> changes_ = 0;  // written under mutex_
    std::atomic<uint64_t> cleared_ = 0;  // before the changes_ that tells of it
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

  /** A call on GitIgnoreRules: begin()'s number, and the first call whose asking of the disk still serves it: itself
   *  where it revalidates, else the later of its object's making and the one that met the last change told. */
  struct GitIgnoreCall {
    uint64_t number = 0;
    uint64_t since = 0;
    bool revalidate = false;
  };

  /** What is kept of a folder's own say. */
  struct GitHeldFiles {
    std::shared_ptr<const GitFolderFiles> files;  // the one copy kept
    uint64_t filesAsked = 0;  // the call files were last read for, or found to hold for
  };

  /** The ignore rules of one read of a repository's config, which outlives them. Each folder's are kept and, unless
   *  they are to stay as read, asked of the disk once a call, under the one mutex: calls at once read a file once. The
   *  *In calls, on records their owner keeps (a watcher's, which its events renew) and serializes, take no lock. */
  class GitIgnoreRules : NonCopyable {
   public:
    /** What is kept of a folder. */
    struct Held : GitHeldFiles {
      std::shared_ptr<const GitFolderRules> rules;  // made of files and those above: rules->files is files
      uint64_t asked = 0;  // the call the disk was asked for, the folders above for it or a later one
      const Held * above = nullptr;  // the folder's above, which stays in place; null: the top's, or no rules yet
    };

    /** `top`: as the paths asked spell it; `config`: git check-ignore's; `held`: the owner's byte count (null: none);
     * `inIndex`: each .gitignore git reads there when none opens, for one call; `tree`: its work tree's folder
     * records, shared with the tree's every reader (null: its own alone); `shared`: its owner's. */
    GitIgnoreRules(
      const std::string & xdgGit,
      const std::string & top,
      const std::string & commonDir,
      const GitConfig & config,
      std::shared_ptr<std::atomic<int64_t>> held,
      GitInIndex inIndex = {},
      std::shared_ptr<GitSharedFolders> tree = nullptr,
      GitSharedRules * shared = nullptr,
      bool untold = false
    ) :
      xdgGit_(xdgGit),
      top_(top),
      commonDir_(commonDir),
      config_(config),
      shared_(shared),
      untold_(untold),
      inIndex_(std::move(inIndex)),
      tree_(std::move(tree)),
      held_(std::move(held)) {
      this->changes_ = this->tree_ != nullptr ? this->tree_->changes() : 0;
    }

    ~GitIgnoreRules() { this->count_(-this->bytes_); }

    /** A new call, `since` the least look it takes unchecked (GitReadOrder): its number, by which of() knows what was
     * asked of the disk since. Past KEPT_MAX folders a revalidating one forgets them, which the others keep as read. */
    GitIgnoreCall begin(uint64_t since) {
      const std::scoped_lock lock(this->mutex_);
      const uint64_t number = GitReadOrder::look();
      const bool revalidate = since == GitReadOrder::NONE;
      if (const uint64_t changes = this->tree_ != nullptr ? this->tree_->changes() : 0; changes != this->changes_)
        [[unlikely]] {
        if (this->tree_->cleared() > this->changes_) {
          this->forget_();
        }
        this->changes_ = changes;
        this->since_ = number;
      }
      if (revalidate && this->folders_.size() > KEPT_MAX) [[unlikely]] {
        this->forget_();
      }
      return {.number = number, .since = revalidate ? number : std::max(since, this->since_), .revalidate = revalidate};
    }

    /** GIT_IGNORED_* for `path`, below the top, a repository in the work tree a folder like any other; `folder`: judged
     *  as one whatever is on disk, then as git judges `path/`: by the rules above and its own .gitignore, last name
     *  empty, a folder-only line by the disk. */
    uint8_t of(const std::string & path, GitIgnoreCall call, bool folder) {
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

    /** Adds to `frames` the work tree's own: core.excludesFile, info/exclude, the top's .gitignore, lowest first, as
     *  `top` spells the top; `from`: where git started, below the top, reads a relative core.excludesFile from
     *  (null: the top), the files then read for this call alone. False where only git can tell them. */
    bool topFrames(
      const std::string & top, GitIgnoreCall call, const std::string * from, std::vector<GitFrame> & frames
    ) {
      std::shared_ptr<const GitFolderFiles> files;
      if (from != nullptr) [[unlikely]] {
        files = this->read_(this->top_, true, false, false, *from);  // not kept: of this start alone
      } else {
        const std::scoped_lock lock(this->mutex_);
        Held & held = this->entry_(this->top_)->second;
        files = this->changing_(held, [&] {
          return this->files_(held, this->top_, true, false, false, false, call);
        });
      }
      framesOf_(*files, top, frames);  // where only git can tell, what was read: a watcher has no other answer
      return files->told;
    }

    /** Adds to `frames` (the folder above's) the own .gitignore rules of `folder`, below the top (names from `below`
     *  on, kept under the top's spelling), not ignored; `listed`: a listing shows one, else asked only where kept ones
     *  stand (a call that does not revalidate). False where only git can tell. */
    bool folderFrames(
      const std::string & folder, size_t below, GitIgnoreCall call, bool listed, std::vector<GitFrame> & frames
    ) {
      const std::string key = watch_child_path(this->top_, std::string_view(folder).substr(below));
      const std::scoped_lock lock(this->mutex_);
      Held & held = this->entry_(key)->second;
      return this->changing_(held, [&] {
        return this->ownFrames_(held, key, folder, call, listed, frames);
      });
    }

    /** As folderFrames of `folder`, `key` as the top is spelled, its record `held` kept by the caller with its own;
     *  `walked`: the caller just listed the folder. */
    bool folderFramesIn(
      GitHeldFiles & held,
      const std::string & key,
      const std::string & folder,
      GitIgnoreCall call,
      bool listed,
      std::vector<GitFrame> & frames,
      bool walked = false
    ) {
      return this->ownFrames_(held, key, folder, call, listed, frames, walked);
    }

    /** As topFrames from the top, its record `held` kept by the caller with its own. */
    bool topFramesIn(GitHeldFiles & held, GitIgnoreCall call, std::vector<GitFrame> & frames) {
      const GitFolderFiles & files = *this->files_(held, this->top_, true, false, false, false, call);
      framesOf_(files, this->top_, frames);
      return files.told;
    }

#ifndef _WIN32
    /** Reads into `held` what `folder` says, below the top, its .gitignore from the folder's open descriptor `fd`,
     *  where nothing is kept for it, counted in `count`: while a folder above is renamed, its path names another or
     *  none, so its work tree's records get none of it. */
    static void readAt(
      GitHeldFiles & held,
      const std::string & folder,
      int fd,
      GitIgnoreCall call,
      const std::shared_ptr<std::atomic<int64_t>> & count
    ) {
      const GitFolderFiles * kept = held.files.get();
      if (kept != nullptr && !kept->top && !kept->failed && !kept->gone) [[likely]] {
        return;
      }
      auto files = std::make_shared<GitFolderFiles>();
      GitFileRead got = GitFileRead::ABSENT;
      files->gitignore = rulesAt_(*files, watch_child_path(folder, ".gitignore"), fd, files->gitignoreTold, &got);
      files->told = files->gitignoreTold;
      // No entry: nothing to keep
      held.files = got != GitFileRead::ABSENT ? git_counted_files_(std::move(files), count) : git_folder_none_();
      held.filesAsked = call.number;
    }

    /** readAt of the top: its own files besides, read as topFrames reads them. */
    void readTopAt(GitHeldFiles & held, int fd, GitIgnoreCall call) const {
      const GitFolderFiles * kept = held.files.get();
      if (kept != nullptr && kept->top && !kept->failed) [[likely]] {
        return;
      }
      held.files = git_counted_files_(this->read_(this->top_, true, false, false, this->top_, fd), this->held_);
      held.filesAsked = call.number;
    }
#endif

    /** GIT_IGNORED_* for the top itself, which git judges as an empty path. */
    uint8_t ofTop(GitIgnoreCall call) {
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
    // A key's text in texts_, and an entry of folders_ with its node and bucket, but what they point at
    static constexpr int64_t TEXT_BYTES = sizeof(std::string);

    using Entry = std::unordered_map<std::string_view, Held>::value_type;  // stays in place while others are added
    static constexpr int64_t ENTRY_BYTES = sizeof(Entry) + (3 * sizeof(void *));

    /** Forgets every folder kept. */
    void forget_() {
      this->folders_.clear();
      this->texts_.clear();
      this->count_(-this->bytes_);
    }

    /** folderFrames' with `held`, the record of `key`, the folder as the top is spelled. */
    bool ownFrames_(
      GitHeldFiles & held,
      const std::string & key,
      std::string_view folder,
      GitIgnoreCall call,
      bool listed,
      std::vector<GitFrame> & frames,
      bool walked = false
    ) {
      if (!listed && (held.files == nullptr || held.files == git_folder_none_())) {
        held.files = git_folder_none_();  // none, as the listing showed
        held.filesAsked = call.number;
        return true;
      }
      const GitFolderFiles & files = *this->files_(held, key, false, false, false, true, call, walked);
      framesOf_(files, folder, frames);
      return files.told;
    }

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

    /** Whether `held`'s rules and those of each folder above are made of the files kept and of the present rules above
     *  (another caller may have read either again), none failed to read before `call`. */
    static bool stands_(const Held & held, GitIgnoreCall call) noexcept {
      for (const Held * at = &held;; at = at->above) {
        if (
          at->rules == nullptr || at->rules->files != at->files || at->asked < call.since ||
          (at->files->failed && at->filesAsked < call.number)
        ) {
          return false;
        }
        if (at->above == nullptr) {
          return true;
        }
        if (at->above->rules == nullptr || at->rules->above != at->above->rules->number) {
          return false;
        }
      }
    }

    /** `folder`'s rules, the top's or below it, as they are or were since `call` began: up to a folder whose rules
     *  stand, then down, by a list as a path may hold more folders than a pool thread's stack has room for. */
    const GitFolderRules & folder_(const std::string & folder, GitIgnoreCall call) {
      const std::string * text = nullptr;  // the keys added: views into one copy of `folder`, not a path each
      const auto at = [&](size_t length) -> Entry * {
        if (
          const auto it = this->folders_.find(std::string_view(folder).substr(0, length)); it != this->folders_.end()
        ) {
          return &*it;
        }
        if (text == nullptr) {
          text = &this->texts_.emplace_back(folder);
          this->count_(TEXT_BYTES + static_cast<int64_t>(text->capacity()));
        }
        this->count_(ENTRY_BYTES);
        return &*this->folders_.try_emplace(std::string_view(*text).substr(0, length)).first;
      };
      Entry * entry = at(folder.size());
      while (!stands_(entry->second, call)) {
        this->way_.push_back(entry);
        if (entry->first.size() <= this->top_.size()) {
          break;
        }
        entry = at(watch_parent_folder_len(entry->first));
      }
      const Held * above = stands_(entry->second, call) ? &entry->second : nullptr;
      for (; !this->way_.empty(); this->way_.pop_back()) {
        Entry & step = *this->way_.back();
        this->path_.assign(step.first);  // ended by a NUL, as the disk asks
        this->changing_(step.second, [&] {
          this->renew_(step.second, above == nullptr ? nullptr : above->rules.get(), this->path_, call);
        });
        step.second.asked = std::max(step.second.asked, call.since);
        step.second.above = above;
        above = &step.second;
      }
      return *above->rules;
    }

    /** `folder`'s entry, added empty when new. */
    Entry * entry_(const std::string & folder) {
      if (const auto it = this->folders_.find(std::string_view(folder)); it != this->folders_.end()) {
        return &*it;
      }
      const std::string & text = this->texts_.emplace_back(folder);
      this->count_(TEXT_BYTES + ENTRY_BYTES + static_cast<int64_t>(text.capacity()));
      return &*this->folders_.try_emplace(std::string_view(text)).first;
    }

    /** What `change` returns, the bytes of `held`'s rules counted before and after it. */
    template <typename Change>
    auto changing_(const Held & held, const Change & change) -> decltype(change()) {
      const int64_t before = bytesOf_(held);
      if constexpr (std::is_void_v<decltype(change())>) {
        change();
        this->count_(bytesOf_(held) - before);
      } else {
        decltype(auto) changed = change();
        this->count_(bytesOf_(held) - before);
        return changed;
      }
    }

    /** About what `held` keeps on the heap but its key and its files, which count themselves. */
    static int64_t bytesOf_(const Held & held) noexcept {
      return held.rules == nullptr
        ? 0
        : static_cast<int64_t>(sizeof(GitFolderRules) + (held.rules->frames.capacity() * sizeof(GitFrame)));
    }

    void count_(int64_t change) noexcept {
      this->bytes_ += change;
      if (change != 0 && this->held_ != nullptr) {
        this->held_->fetch_add(change, std::memory_order_relaxed);
      }
    }

    /** `held`'s files, `folder`'s, as they are or were since `call` began, read again where they may not hold:
     *  `top`, the top's; else a folder below, `pruned` or not, `gone` where the folder above is not there, `moved`
     *  where the folders above changed since they were read or are not known. */
    const std::shared_ptr<const GitFolderFiles> & files_(
      GitHeldFiles & held,
      const std::string & folder,
      bool top,
      bool pruned,
      bool gone,
      bool moved,
      GitIgnoreCall call,
      bool walked = false
    ) {
      const GitFolderFiles * kept = held.files.get();
      if (
        kept == nullptr || kept->top != top || kept->pruned != pruned || (moved && kept->gone) ||
        (kept->failed && held.filesAsked < call.number) || (held.filesAsked < call.since && !holds_(*kept, folder))
      ) {
        held.files = this->tree_ != nullptr && !top && !gone && !this->inIndex_ && folder.starts_with(this->top_)
          ? this->readShared_(folder, pruned, walked, kept)
          : git_counted_files_(this->read_(folder, top, gone, pruned, this->top_, -1, walked), this->held_);
        held.filesAsked = call.number;
      } else {
        held.filesAsked = std::max(held.filesAsked, call.since);
      }
      return held.files;
    }

    /** Whether `files`, `folder`'s, are what the disk says now, `folder` itself asked where a listing told of it;
     *  never what a listing alone gave. */
    static bool holds_(const GitFolderFiles & files, const std::string & folder) {
      return &files != git_folder_none_().get() && files.reads.hold() &&
        (!files.listed || enters_(git_entry_kind_(folder)));
    }

    static bool enters_(GitEntryKind kind) noexcept {
      return kind == GitEntryKind::FOLDER || kind == GitEntryKind::JUNCTION;
    }

    /** files_' read of `asked` from its work tree's records: the one published where it holds and is not `kept` (which
     *  did not), else read by the real path and published, unless the read failed; where another reader published
     *  meanwhile, that one if it holds, else ours in its place. `walked` goes through a link git does not: only one
     * whose .gitignore was asked for serves it. */
    std::shared_ptr<const GitFolderFiles> readShared_(
      const std::string & asked, bool pruned, bool walked, const GitFolderFiles * kept
    ) {
      const std::string_view below = std::string_view(asked).substr(this->top_.size());
      const auto serves = [&](const GitFolderFiles & files) {
        return &files != kept && (walked ? files.entered && files.reads.hold() : holds_(files, asked));
      };
      const uint64_t since = this->tree_->changes();
      std::shared_ptr<const GitFolderFiles> published = this->tree_->get(below, pruned);
      if (published != nullptr && serves(*published)) {
        return published;
      }
      std::string folder = this->tree_->top;
      folder += below;
      std::shared_ptr<const GitFolderFiles> files =
        git_counted_files_(this->read_(folder, false, false, pruned, this->top_, -1, walked), this->tree_->held);
      while (!files->failed) {
        std::shared_ptr<const GitFolderFiles> there = this->tree_->put(below, pruned, files, published.get(), since);
        if (there == files || serves(*there)) [[likely]] {
          return there;
        }
        published = std::move(there);
      }
      return files;
    }

    /** Asks the disk for the rules of `folder`, `above` those of the folder above it as they are now. */
    void renew_(Held & held, const GitFolderRules * above, const std::string & folder, GitIgnoreCall call) {
      const bool moved = held.rules == nullptr || held.rules->above != (above == nullptr ? 0 : above->number);
      const bool pruned = !moved
        ? held.rules->files->pruned
        : above != nullptr && above->told && (above->ignored || this->judged_(*above, nullptr, folder, true));
      const bool gone = above != nullptr && above->files->gone;
      const std::shared_ptr<const GitFolderFiles> & files =
        this->files_(held, folder, above == nullptr, pruned, gone, moved, call);
      if (moved || files != held.rules->files) {
        held.rules = this->joined_(above, files, folder);
      }
    }

    /** Adds `files`' frames, `folder`'s, to `frames`, those of the folders above it (none for the top). */
    static void framesOf_(const GitFolderFiles & files, std::string_view folder, std::vector<GitFrame> & frames) {
      const auto base = static_cast<uint32_t>(watch_below_len(folder));
      if (files.top) {
        // The lowest first; info/exclude's stands for the work tree where it holds no line
        const auto top = static_cast<uint32_t>(folder.size());
        if (files.excludesFile) {
          frames.push_back(GitFrame{.rules = files.excludesFile, .base = base, .top = top, .fold = files.fold});
        }
        frames.push_back(GitFrame{.rules = files.exclude, .base = base, .top = top, .fold = files.fold});
      }
      if (files.gitignore && !frames.empty()) {
        frames.push_back(
          GitFrame{.rules = files.gitignore, .base = base, .top = frames.back().top, .fold = frames.back().fold}
        );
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
      if (!files->top) {
        rules->frames = above->frames;
        rules->ignored = files->pruned;
      }
      framesOf_(*files, folder, rules->frames);
      rules->dirOnly = std::ranges::any_of(rules->frames, [](const GitFrame & frame) {
        return frame.rules && frame.rules->hasDirOnly;
      });
      return rules;
    }

    /** `folder`'s files read; `from`: where git started, a relative core.excludesFile read from there; `fd`: the
     *  folder open, its .gitignore read from there; `walked`: a listing of it just read, so a folder. */
    std::shared_ptr<GitFolderFiles> read_(
      const std::string & folder,
      bool top,
      bool gone,
      bool pruned,
      const std::string & from,
      int fd = -1,
      bool walked = false
    ) const {
      auto files = std::make_shared<GitFolderFiles>();
      files->pruned = pruned;
      const uint64_t broken = git_broken_reads_;
      if (gone) {  // not asked: its path may be too long for the disk to tell
        files->gone = true;
        return files;
      }
      GitReads & reads = files->reads;
      if (top) {
        this->readTop_(*files, from);
      } else if (walked) {
        files->listed = true;
      } else if (fd < 0) {  // a folder open is one
        const GitEntryKind kind = reads.kind(folder);
        if (!enters_(kind)) {
          // Below a file git takes the names for a missing folder's; beyond a symlink nothing.
          files->told = kind != GitEntryKind::UNREADABLE && (kind != GitEntryKind::FILE || !reads.isLink(folder));
          files->gone = kind == GitEntryKind::GONE;
          files->failed = broken != git_broken_reads_;
          return files;
        }
      }
      if (files->top || !pruned) {
        files->entered = true;
        const std::string path = watch_child_path(folder, ".gitignore");
#ifndef _WIN32
        files->gitignore =
          fd >= 0 ? rulesAt_(*files, path, fd, files->gitignoreTold) : rules_(*files, path, true, files->gitignoreTold);
#else
        files->gitignore = rules_(*files, path, true, files->gitignoreTold);
#endif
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
      files->failed = files->failed || broken != git_broken_reads_;
      return files;
    }

    void readTop_(GitFolderFiles & files, const std::string & from) const {
      files.top = true;
      files.fold = this->config_.ignoreCase == 1;
      files.exclude = rules_(files, this->commonDir_ + "/info/exclude", false, files.told);
      if (this->untold_) [[unlikely]] {
        return;
      }
      const std::optional<std::string> file = git_core_file_(
        this->config_.hasExcludesFile ? &this->config_.excludesFile : nullptr,
        this->xdgGit_.empty() ? std::string() : this->xdgGit_ + "/ignore",
        from,
        files.reads
      );
      files.told = files.told && file;
      if (file && !file->empty()) {
        files.excludesFile = this->shared_ != nullptr ? this->sharedRules_(files, *file, files.told)
                                                      : rules_(files, *file, false, files.told);
      }
    }

#ifndef _WIN32
    /** rules_ of the .gitignore `path`, read from its folder's open descriptor `fd`. */
    static std::shared_ptr<const IgnoreRules> rulesAt_(
      GitFolderFiles & files, const std::string & path, int fd, bool & told, GitFileRead * read = nullptr
    ) {
      std::string text;
      GitFileStamp stamp;
      const uint64_t broken = git_broken_reads_;
      const GitFileRead got = git_read_(".gitignore", text, true, &stamp, fd);
      files.reads.took(path, true, stamp);
      if (read != nullptr) {
        *read = got;
      }
      GitRulesFile rules = git_rules_file_(got, text, stamp, path, true);
      files.failed = files.failed || rules.failed || broken != git_broken_reads_;
      told = told && !rules.failed && !rules.refused;
      return std::move(rules.rules);
    }
#endif

    /** rules_ of `path` as shared_ holds it, read there once, its stamp checked by shared_'s owner, not in `files`'
     *  reads; one failed is read again next time. */
    std::shared_ptr<const IgnoreRules> sharedRules_(
      GitFolderFiles & files, const std::string & path, bool & told
    ) const {
      auto it = this->shared_->find(path);
      if (it == this->shared_->end()) {
        std::string text;
        GitFileStamp stamp;
        const GitFileRead got = git_read_(path, text, false, &stamp);
        it = this->shared_->try_emplace(path).first;
        it->second.read = git_rules_file_(got, text, stamp, path, false);
        it->second.stamp = stamp;
        it->second.counted.count(this->held_, git_rules_bytes_(it->second.read.rules.get()));
      }
      files.excludesShared = true;
      const GitRulesFile read = it->second.read;
      if (std::ranges::find(it->second.tops, this->top_) == it->second.tops.end()) {
        it->second.tops.push_back(this->top_);
      }
      if (read.failed) {
        this->shared_->erase(it);
      }
      files.failed = files.failed || read.failed;
      told = told && !read.failed && !read.refused;
      return read.rules;
    }

    /** The rules of `path` (git_rules_file_), `told` cleared where git dies on it or only git can tell. */
    static std::shared_ptr<const IgnoreRules> rules_(
      GitFolderFiles & files, const std::string & path, bool noFollow, bool & told
    ) {
      std::string text;
      GitFileStamp stamp;
      const GitFileRead got = files.reads.read(path, text, noFollow, &stamp);
      GitRulesFile read = git_rules_file_(got, text, stamp, path, noFollow);
      files.failed = files.failed || read.failed;
      told = told && !read.failed && !read.refused;
      return std::move(read.rules);
    }

    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): the repository's and its settings', which own
    // this
    const std::string & xdgGit_;
    const std::string & top_;
    const std::string & commonDir_;
    const GitConfig & config_;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    GitSharedRules * const shared_;  // null: each read here
    const bool untold_;  // which core.excludesFile is not known: none is read
    const GitInIndex inIndex_;
    const std::shared_ptr<GitSharedFolders> tree_;
    const IgnoreSet none_;  // no rules but git's
    std::mutex mutex_;  // those below
    uint64_t since_ = 0;  // the first call after the last change tree_ told
    uint64_t joins_ = 0;
    uint64_t changes_ = 0;  // tree_'s changes() as last seen
    std::vector<Entry *> way_;  // folder_'s alone, empty between its calls
    std::string path_;  // folder_'s alone: the folder it renews
    std::deque<std::string> texts_;  // the bytes of folders_'s keys, each a path asked: memory linear in what is asked
    std::unordered_map<std::string_view, Held> folders_;
    std::shared_ptr<std::atomic<int64_t>> held_;  // the owner's count, of which bytes_ are this one's
    int64_t bytes_ = 0;
  };

}  // namespace fast_fs_hash

#endif