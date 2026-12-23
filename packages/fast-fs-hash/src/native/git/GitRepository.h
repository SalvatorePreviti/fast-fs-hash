/**
 * GitRepository.h — the repository git, started in a folder, opens: where it is, its format and its config. Each is
 * read at the first call that needs it and again once a file it came from moved.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_H
#define _FAST_FS_HASH_GIT_REPOSITORY_H

#include "core/NonCopyable.h"
#include "git/GitIgnoreRules.h"
#include "git/git-asked-paths.h"
#include "git/git-commit-graph-core.h"
#include "git/git-index-core.h"
#include "git/git-kept-objects.h"
#include "git/git-config-files.h"
#include "git/git-damage.h"
#include "git/git-owner.h"
#include "git/git-shared-config.h"
#include "git/git-shared-registry.h"
#include "git/git-work-tree.h"
#include "git/git-files.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <atomic>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** What git takes for a git directory. */
  struct GitDirs {
    std::string gitDir;  // the work tree's own: its HEAD, its index
    std::string commonDir;  // the shared one; gitDir but in a linked work tree, or where GIT_COMMON_DIR names another
    std::string refs;  // the shared one by gitDir alone: git looks for the refs there, whatever GIT_COMMON_DIR names
    std::string objects;  // the object store
    std::string format;  // where git reads the format, of a relative GIT_COMMON_DIR elsewhere; empty: commonDir
    std::string head;  // what gitDir's HEAD holds; empty: each call reads it itself, as of a symlink

    bool linked = false;  // commonDir is named, by a file or GIT_COMMON_DIR, gitDir itself even
    bool pointed = false;  // refs is, by the file alone

    bool operator==(const GitDirs & other) const = default;

    const std::string & formatDir() const noexcept { return this->format.empty() ? this->commonDir : this->format; }
  };

  /** Where git finds a repository. */
  struct GitPlace : GitDirs {
    std::string root;  // the folder asked, its links followed
    std::string top;  // the work tree's, its links followed, before the config has its say; empty: none
    bool gone = false;  // top is no folder, which GIT_WORK_TREE may name
    bool dotGit = false;  // gitDir is the .git folder found at or above root, not one a file or GIT_DIR names
    bool treeless = false;  // found from inside its own git directory, not by a work tree's .git
    bool named = false;  // GIT_WORK_TREE names the top: the config has no say
    std::string real;  // gitDir with its links followed, where finding it told so; else empty
    GitFileStamp found;  // of the .git at top or of GIT_DIR: a link turned leads to another git directory
    // Which folders the names in a file or GIT_COMMON_DIR led to: the same names through a link turned lead to others
    GitFileStamp ledGitDir;
    GitFileStamp ledCommonDir;
    GitReads reads;

    /** Whether the config read for `other` is this place's. */
    bool same(const GitPlace & other) const {
      return static_cast<const GitDirs &>(*this) == other && this->root == other.root && this->top == other.top &&
        this->gone == other.gone && this->dotGit == other.dotGit && this->treeless == other.treeless &&
        this->named == other.named && this->found == other.found && this->ledGitDir == other.ledGitDir &&
        this->ledCommonDir == other.ledCommonDir;
    }
  };

  /** What git check-ignore asks of the config (GitSettings::opens). */
  struct GitAsksRules {};

  /** A repository as one read of its config gives it. */
  struct GitSettings {
    std::shared_ptr<const GitConfigRecord> record;
    // NOLINTBEGIN(cppcoreguidelines-avoid-const-or-ref-data-members): record's, held with it
    const GitConfig & config;
    const GitConfigEntries & entries;
    // NOLINTEND(cppcoreguidelines-avoid-const-or-ref-data-members)
    std::shared_ptr<const GitPlace> place;
    bool storageUnknown = false;  // git knows no such ref storage: it fails
    std::string top;  // where git puts the work tree, its links followed; empty: none
    bool gone = false;  // top is no folder: git fails where a command goes there
    std::string composed;  // top as git compares it to a path asked; this and the next of every entry's read
    std::string spelled;  // top as the folder asked spells it, or itself
    bool misplaced = false;  // core.worktree leads nowhere: git fails
    bool apart = false;  // a command that goes to top, from outside it, reads other settings than these
    std::shared_ptr<const GitSettings> entered;  // with apart, of the whole config alone: those
    /** With entered: git diff's of the work tree, which reads the config where it starts, then the files from the top
     *  (entered's place and xdgGit). */
    std::shared_ptr<const GitSettings> diffed;
    bool reftable = false;  // the refs are in reftables
    bool refsFold = false;  // the refs folder's file system finds a name in other letters (or a REFS is there too)
    std::optional<std::string> refs;  // a ref storage's folder with the work tree's refs, HEAD too; empty: git fails
    std::optional<std::string> listed;  // the folder that names, as git worktree takes it for every tree; empty too
    bool nameless = false;  // the asked linked git directory is named without a path
    std::string tree;  // with refs: what git calls a linked work tree's git directory there
    std::string xdgGit;  // GitRepository's, as git opens it
    std::shared_ptr<GitIgnoreRules> rules;  // of every entry's read with a work tree
    std::shared_ptr<GitWorkTree> work;  // with a work tree: what every repository on it keeps of it
    std::shared_ptr<const GitSystemFiles> system;  // of every entry's read: those it was read with
    bool systemKnown = false;  // with system: the system config git reads is known, by the environment or by those
    GitReads reads;  // record's too

    explicit GitSettings(std::shared_ptr<const GitConfigRecord> read) :
      record(std::move(read)), config(this->record->values), entries(this->record->entries) {}

    /** Whether the config was read and leads to refs git knows. One whose refs alone are unknown is kept all the same
     *  (GitRepositoryState::kept_): its files tell when to read it again. */
    bool parsed() const noexcept { return !this->entries.failed && !this->storageUnknown; }

    /** Whether git opens the repository, and `command` (GIT_LOG and the like) takes its config, as far as this read
     *  tells. */
    bool opens(uint16_t command = 0) const noexcept {
      return this->placed_() && !this->entries.refusals.any(command, this->entries.formatOnly());
    }

    /** Whether an answer that rests on the keys that decide `needs` is told, of the whole config's read: git opens the
     *  repository and takes their values, whatever it refuses in others. */
    bool opens(GitDecides needs) const noexcept {
      return this->placed_() && !this->entries.partial && !this->entries.refusals.untold(needs);
    }

    /** opens() for the ignore rules, by `rules`: beside a broken file of the user's too, core.excludesFile untold or
     * not. */
    bool opens(GitAsksRules /*asked*/) const noexcept {
      return this->placed_(this->entries.foreign) && !this->entries.partial &&
        !this->entries.refusals.untold(GitDecides::NAMES);
    }

    /** The folder of the refs all work trees share. */
    const std::string & refsFolder() const noexcept { return this->refs ? *this->refs : this->place->refs; }

    GitRefHomes refHomes() const {
      const std::string & shared = this->refsFolder();
      return {
        .own = !this->refs     ? this->place->gitDir
          : this->tree.empty() ? shared
                               : shared + "/worktrees/" + this->tree,
        .shared = shared,
        .trees = this->reftable ? this->place->commonDir : shared
      };
    }

    /** refHomes() of the work tree recorded at `record` (empty: the main one) below the real `commonDir`, as git
     *  worktree opens it, by the commondir `read` (git_read_'s) finds there, `plain`: its folder is no link; blind to
     *  a git directory asked with no path (`nameless`); none where git dies on it. */
    template <typename Read>
    std::optional<GitRefHomes> listedHomes(
      const std::string & commonDir, const std::string & record, bool plain, const Read & read
    ) const {
      const std::string gitDir = commonDir + record;
      if (!this->nameless && gitDir == this->place->gitDir) {
        return this->refHomes();
      }
      if (!this->listed && record.empty()) {
        return GitRefHomes{.own = gitDir, .shared = commonDir, .trees = commonDir};  // the repository's own
      }
      std::string text;
      const std::string file = gitDir + "/commondir";
      const GitFileRead got = read(file, text);
      const GitCommonDir common = git_common_dir_from_(gitDir, got, text, [&file] {
        return git_exists_(file);
      });
      if (common == GitCommonDir::DIES) {  // one too large for us too, as it is read empty
        return std::nullopt;
      }
      GitReads reads;
      if (!this->listed) {
        // Its shared refs where that common directory leads, git's realpath dying where a name before the last leads
        // nowhere; what git writes there, "../..", leads from a folder that is no link to the repository's own
        const bool own = plain && (common == GitCommonDir::NONE || text == gitDir + "/../..");
        std::string shared = !own ? reads.followed(text) : common == GitCommonDir::NONE ? gitDir : commonDir;
        if (shared.empty()) {
          return std::nullopt;
        }
        return GitRefHomes{.own = gitDir, .shared = shared, .trees = shared};
      }
      // Below a named storage, git takes a git directory that holds a commondir for a linked tree's, its own refs below
      // the storage's worktrees/
      if (common == GitCommonDir::NAMED && git_common_dir_dies_(text, reads)) {
        return std::nullopt;
      }
      const std::string & shared = *this->listed;
      return GitRefHomes{
        .own = common == GitCommonDir::NAMED ? shared + "/worktrees/" + gitDir.substr(gitDir.rfind('/') + 1) : shared,
        .shared = shared,
        .trees = this->reftable ? commonDir : shared
      };
    }

    /** Whether there is a work tree to look into, by this config. */
    bool hasTree() const noexcept { return this->seesTree() && !this->apart; }

    /** Whether there is a work tree, for git ls-files, which reads the config and the excludes before it goes there. */
    bool seesTree() const noexcept { return !this->top.empty() && !this->gone; }

    /** Whether git takes the repository for a bare one (is_bare_repository), by this config: it then reads no work
     *  tree, and takes a path given as it is, from its git directory. */
    bool bare() const noexcept {
      return this->top.empty() && !this->place->named && this->entries.bare.value_or(this->place->treeless);
    }

    /** The folder git is in once started: the work tree's top when that holds the one it is started in, else this one,
     *  which only a command on the work tree leaves. */
    const std::string & startedIn() const {
      return this->hasTree() && watch_root_covers(this->top, this->place->root) ? this->top : this->place->root;
    }

    /** `file`, a path the environment gives, as git opens it once started; empty for none. */
    std::string fromStart(const std::string & file) const {
      return file.empty() ? file : git_path_from_(this->startedIn(), file);
    }

    /** For the paths of one call, to be spelled as `spelled`; with hasTree(). */
    GitAskedPaths askedPaths() const {
      return {this->composed, this->spelled, this->config.ignoreCase == 1, this->config.precomposeUnicode};
    }

    size_t oidSize() const noexcept { return this->config.sha256 ? 32 : 20; }

   private:
    /** Whether git opens the repository, as far as its format and its place tell. */
    bool placed_(bool broken = false) const noexcept {
      return (broken || !this->entries.failed) && !this->storageUnknown && !this->misplaced &&
        this->entries.opens(this->config.version);
    }
  };

  /** The counts of the bytes kept by each shared state a repository reads (GitRepositoryState::sharedHeld). */
  using GitSharedHeld = std::array<std::shared_ptr<std::atomic<int64_t>>, 4>;

  /** One for any number of calls, at once too: each works on the settings it was given, which never change. */
  /** A file's text as read, with the read, which tells whether it still holds (GitReads::hold). */
  struct GitKeptText {
    GitReads reads;
    GitFileRead got;
    std::string text;
  };
  using GitKeptTexts = std::unordered_map<std::string, GitKeptText>;  // by path

  /** Kept texts with the ticket of the look that took them (GitReadOrder). */
  struct GitKeptTextsLook {
    std::shared_ptr<const GitKeptTexts> texts;
    uint64_t look = 0;
    bool checks = false;  // the texts are older than the call takes unchecked
  };

  /** git_read_ of `path`, taken from `kept` where its read holds now (`revalidate` false: as held); a text read or
   *  found absent is put in `keep`, for the next call: a failure is asked again. */
  inline GitFileRead git_read_kept_(
    const std::string & path, std::string & text, const GitKeptTexts & kept, GitKeptTexts & keep, bool revalidate
  ) {
    const auto held = kept.find(path);
    if (held != kept.end() && (!revalidate || held->second.reads.hold())) {
      text = held->second.text;
      keep.emplace(path, held->second);
      return held->second.got;
    }
    GitKeptText read;
    const GitFileRead got = read.reads.read(path, text);
    if (got == GitFileRead::READ || got == GitFileRead::ABSENT) {
      read.got = got;
      read.text = text;
      keep.emplace(path, std::move(read));
    }
    return got;
  }

  /** What git reads of the repository it opens started in one folder with one environment: one in the process for each,
   *  shared by every GitRepository asked the same while one holds it (GitRepositoryState::of), across threads. What is
   *  kept is taken by each call as its own GitRepository's policy says (`revalidate`). */
  class GitRepositoryState : NonCopyable {
   public:
    const std::string asked;  // absolute, `/`-separated
    const GitEnv env;
    const std::string xdgGit;  // git_xdg_dir_; relative, it starts where a config is read: GitSettings::xdgGit

    /** The state of `folder` and `environment` while anything holds it, else a new one. */
    static std::shared_ptr<GitRepositoryState> of(std::string folder, GitEnv environment) {
      static auto * const registry = new GitSharedRegistry<GitRepositoryState, std::pair<std::string, GitEnv>>();
      std::pair<std::string, GitEnv> key{std::move(folder), std::move(environment)};
      return registry->of(key, [&] {
        return new GitRepositoryState(key.first, key.second);
      });
    }

    /** The settings as they are now, read for `files`; null where git finds no repository, and where a
     *  file that tells is too large (GitReads::large). A read that failed
     *  (GitConfigEntries::failed) is given too; `since`: the least look the call takes unchecked (GitReadOrder). */
    std::shared_ptr<const GitSettings> open(GitConfigFiles files, uint64_t since) {
      const std::shared_ptr<const GitPlace> place = this->current_(
        this->place_,
        since,
        [](const GitPlace &) {
          return true;
        },
        [this](const GitPlace *, bool & broke) {
          return this->find_(broke);
        }
      );
      if (place == nullptr || place->reads.large()) {
        return nullptr;
      }
      std::shared_ptr<const GitSettings> settings = this->current_(
        this->settings_[static_cast<size_t>(files)],
        since,
        [&place](const GitSettings & held) {
          return held.place == place || held.place->same(*place);
        },
        [&](const GitSettings * moved, bool & broke) {
          std::shared_ptr<const GitSettings> read =
            this->read_(place, files, since, moved == nullptr ? nullptr : moved->record.get());
          broke = read->reads.broke();
          return read;
        },
        place.get()
      );
      return settings == nullptr || settings->reads.large() ? nullptr : settings;
    }

    /** open() for an answer git gives by the whole config or not at all: null too where git fails on it or only git can
     *  tell. */
    template <typename Asked>
    std::shared_ptr<const GitSettings> openWhole(GitConfigFiles files, Asked asked, uint64_t since) {
      std::shared_ptr<const GitSettings> settings = this->open(files, since);
      return settings != nullptr && settings->opens(asked) ? settings : nullptr;
    }

    /** openWhole() for a command that goes to the work tree's top first, from outside it: the settings git reads there
     *  (GitSettings::entered), where they are others; it may answer where the others fail. */
    template <typename Asked>
    std::shared_ptr<const GitSettings> openTree(GitConfigFiles files, Asked asked, uint64_t since) {
      return this->openAs_(files, asked, &GitSettings::entered, since);
    }

    /** openWhole() for git diff with the work tree as a side: from outside it, the config read where git starts and the
     *  files read from the top (GitSettings::diffed). */
    template <typename Asked>
    std::shared_ptr<const GitSettings> openDiffTree(Asked asked, uint64_t since) {
      return this->openAs_(GitConfigFiles::ALL, asked, &GitSettings::diffed, since);
    }

    /** Whether git opens the repository and `command` takes its config, by `settings`, open()'s: where they leave a
     *  value unsure, or a ref storage that an include may ask for the branch has a folder, by the whole config. */
    bool takes(const GitSettings & settings, uint16_t command, uint64_t since) {
      return settings.opens(command) &&
        ((!settings.entries.refusals.unsure(command, settings.entries.formatOnly()) && !settings.refs) ||
         this->openWhole(GitConfigFiles::ALL, command, since) != nullptr);
    }

    /** git's system files, of the git on PATH: those first published since clear(), for every call begun since; for
     *  this call alone where git's program failed to be read. */
    std::shared_ptr<const GitSystemFiles> system() {
      uint64_t look = 0;
      {
        const std::scoped_lock lock(this->mutex_);
        if (this->system_.part != nullptr) {
          return this->system_.part;
        }
        look = GitReadOrder::look();
      }
      auto files = std::make_shared<const GitSystemFiles>(git_system_files_(this->env));
      const std::scoped_lock lock(this->mutex_);
      if (files->broke || look < this->system_.ticket) {
        return files;  // to be looked for again, or begun before a clear()
      }
      if (this->system_.part == nullptr) {
        this->system_.part = std::move(files);
      }
      return this->system_.part;
    }

    /** The index of the settings' repository: `named` by the caller, else by GIT_INDEX_FILE; empty where git fails.
     *  `enters`: for a command that goes to the top. */
    std::string indexFile(
      const GitSettings & settings, const std::string & named = std::string(), bool enters = true
    ) const {
      if (named.empty() && !this->env.indexFile) {
        return settings.place->gitDir + "/index";
      }
      const std::string & file = named.empty() ? *this->env.indexFile : named;
      return enters && !file.empty() ? git_path_from_(settings.top, file) : settings.fromStart(file);
    }

    /** The stamp of the packed-refs last found to replace no object: one to open for each question costs more than the
     *  rest of most. */
    GitFileStamp unreplacing() {
      const std::scoped_lock lock(this->keptMutex_);
      return this->unreplacing_;
    }
    void unreplacing(const GitFileStamp & stamp) {
      const std::scoped_lock lock(this->keptMutex_);
      this->unreplacing_ = stamp;
    }

    /** The commit-graph of the objects `folders`: their store's (GitKeptObjects::commitGraph). */
    std::shared_ptr<const GitCommitGraph> commitGraph(const std::vector<std::string> & folders, size_t oidSize) {
      return this->objectsOf_(folders, oidSize)->commitGraph();
    }

    /** The packs of the objects `folders`: their store's (GitKeptObjects::packs). */
    std::shared_ptr<const GitPackSet> packs(const std::vector<std::string> & folders, size_t oidSize, bool relist) {
      return this->objectsOf_(folders, oidSize)->packs(relist);
    }

    /** The counts of the bytes kept by this state, the objects store, the work tree and the config it reads, which JS
     * is told of once per environment; null for those no call read yet. */
    GitSharedHeld sharedHeld() {
      const std::scoped_lock lock(this->objectsMutex_);
      return {
        this->held_,
        this->objects_ != nullptr ? this->objects_->held : nullptr,
        this->work_ != nullptr ? this->work_->held : nullptr,
        this->config_ != nullptr ? this->config_->held : nullptr,
      };
    }

    /** Forgets all it keeps, and has the objects store, the work tree and the config it reads forget theirs, for every
     *  repository reading them; calls under way end on what they hold. */
    void clear() {
      std::array<Slot<GitSettings>, 4> settings;  // released past the locks
      Slot<GitPlace> place;
      Slot<GitSystemFiles> system;
      std::shared_ptr<const GitKeptTexts> texts;
      {
        const std::scoped_lock lock(this->mutex_);
        place = std::exchange(this->place_, {.ticket = GitReadOrder::look()});
        system = std::exchange(this->system_, {.ticket = GitReadOrder::look()});
        for (size_t i = 0; i < settings.size(); ++i) {
          settings[i] = std::exchange(this->settings_[i], {.ticket = GitReadOrder::look()});
        }
      }
      int64_t bytes = place.bytes;
      for (const Slot<GitSettings> & slot : settings) {
        bytes += slot.bytes;
      }
      this->held_->fetch_sub(bytes, std::memory_order_relaxed);
      {
        const std::scoped_lock lock(this->keptMutex_);
        this->unreplacing_ = GitFileStamp();
        texts =
          std::exchange(
            this->recordCommonDirs_, {.part = std::make_shared<const GitKeptTexts>(), .ticket = GitReadOrder::look()}
          )
            .part;
      }
      this->index_.clear();
      std::shared_ptr<GitKeptObjects> objects;
      std::shared_ptr<GitWorkTree> work;
      std::shared_ptr<GitSharedConfig> config;
      {
        const std::scoped_lock lock(this->objectsMutex_);
        objects = this->objects_;
        work = this->work_;
        config = this->config_;
      }
      if (objects != nullptr) {
        objects->clear();
      }
      if (work != nullptr) {
        work->clear();
      }
      if (config != nullptr) {
        config->clear();
      }
    }

    /** The index at `path`, indexFile()'s for `settings`, read at each call (`revalidate` or not), kept by
     * GitKeptIndex's rule: the work tree's, shared, where `path` is its git directory's own, else this repository's. */
    std::shared_ptr<const GitIndexFile> index(const GitSettings & settings, const std::string & path) {
      const std::string & gitDir = settings.place->gitDir;
      if (
        settings.work == nullptr || path.size() != gitDir.size() + 6 || !path.starts_with(gitDir) ||
        !path.ends_with("/index")
      ) {
        return this->index_.get(path, this->held_);
      }
      return settings.work->index(path);
    }

    /** The commondir texts of the linked work trees' records, as the last worktrees() read them, with the ticket of
     *  this look; `since`: open()'s. */
    GitKeptTextsLook recordCommonDirs(uint64_t since) {
      const std::scoped_lock lock(this->keptMutex_);
      const Slot<GitKeptTexts> & slot = this->recordCommonDirs_;
      return {.texts = slot.part, .look = GitReadOrder::look(), .checks = slot.ticket < since};
    }
    /** Publishes `texts`, read since `source` was taken: checked on disk, unless a newer checked read
     * was; taken unchecked, only while `source` is still the one published, and never as a newer read. */
    void recordCommonDirs(std::shared_ptr<const GitKeptTexts> texts, const GitKeptTextsLook & source) {
      std::shared_ptr<const GitKeptTexts> dropped;  // released past the lock
      const std::scoped_lock lock(this->keptMutex_);
      if (
        source.checks ? GitReadOrder::publishes(this->recordCommonDirs_.ticket, source.look)
                      : source.texts == this->recordCommonDirs_.part
      ) {
        dropped = std::exchange(this->recordCommonDirs_.part, std::move(texts));
      }
    }

    /** spell_ of `top` for one call, its reads its own. */
    std::string spelled(const std::string & top, const std::string & composed, const GitSettings & settings) const {
      GitReads reads;
      return this->spell_(top, composed, settings, reads);
    }

   private:
    GitRepositoryState(std::string folder, GitEnv environment) :
      asked(std::move(folder)), env(std::move(environment)), xdgGit(git_xdg_dir_(this->env)) {}

    /** openWhole() of the settings `other` gives where it gives some. */
    template <typename Asked>
    std::shared_ptr<const GitSettings> openAs_(
      GitConfigFiles files, Asked asked, std::shared_ptr<const GitSettings> GitSettings::* other, uint64_t since
    ) {
      std::shared_ptr<const GitSettings> settings = this->open(files, since);
      if (settings != nullptr && settings.get()->*other != nullptr) {
        settings = settings.get()->*other;
      }
      return settings != nullptr && settings->opens(asked) ? settings : nullptr;
    }

    /** Whether one of the user's files is named from the folder git is in as it reads the config. */
    bool filesMove_() const {
      const auto moves = [](const std::string & path) {
        return !path.empty() && !git_absolute_(path);
      };
      return moves(this->env.home) || moves(this->env.xdgConfigHome) || moves(this->env.configGlobal) ||
        moves(this->env.configSystemFile);
    }

    /** The last read published, for the calls after. */
    template <typename Part>
    struct Slot {
      std::shared_ptr<const Part> part;
      bool read = false;
      bool kept = false;  // kept_(part): a revalidating call takes it while the disk answers as when it was read
      int64_t bytes = 0;  // bytesOf_ part, counted in held_
      uint64_t ticket = 0;  // of the last look at the part, or of the clear() that emptied it: GitReadOrder
    };

    /** What `slot` holds: as it is where its last look is `since` or newer, else while it `fits` and its reads hold.
     *  Else what `read` (given the part that fits but moved) gives off the lock, from `source` if any, published by
     *  GitReadOrder's rule, or the newer read found then; one that `broke` (GitReads::broke) is this call's alone. */
    template <typename Part, typename Fits, typename Read>
    std::shared_ptr<const Part> current_(
      Slot<Part> & slot, uint64_t since, const Fits & fits, const Read & read, const GitPlace * source = nullptr
    ) {
      Slot<Part> seen;
      uint64_t look = 0;
      {
        const std::scoped_lock lock(this->mutex_);
        seen = slot;
        look = GitReadOrder::look();
      }
      if (seen.read && seen.ticket >= since) {
        return seen.part;
      }
      const bool fitting = seen.kept && fits(*seen.part);
      if (fitting && seen.part->reads.hold()) {
        if (since != GitReadOrder::NONE) {
          const std::scoped_lock lock(this->mutex_);
          if (slot.part == seen.part) {
            GitReadOrder::publishes(slot.ticket, look);
          }
        }
        return seen.part;
      }
      bool broke = false;
      std::shared_ptr<const Part> part = read(fitting ? seen.part.get() : nullptr, broke);
      if (broke) [[unlikely]] {
        return part;
      }
      const bool kept = part != nullptr && kept_(part);
      std::shared_ptr<const Part> dropped;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      if (
        const GitPlace * const now = this->place_.part.get();
        source != nullptr && source != now && (now == nullptr || !source->same(*now))
      ) {
        return part;  // read from a place no longer the one published
      }
      if (!GitReadOrder::publishes(slot.ticket, look)) {  // a newer read, or a clear(), since this call looked
        return slot.read && (since != GitReadOrder::NONE || (slot.kept && fits(*slot.part))) ? slot.part : part;
      }
      dropped = std::exchange(slot.part, part);
      slot.read = true;
      slot.kept = kept;
      const int64_t bytes = part == nullptr ? 0 : bytesOf_(*part);
      this->held_->fetch_add(bytes - std::exchange(slot.bytes, bytes), std::memory_order_relaxed);
      return part;
    }

    /** Holds `now`, the work tree or the config a settings read found, in `held`: the one JS is told of from then. */
    template <typename Shared>
    void hold_(std::shared_ptr<Shared> & held, std::shared_ptr<Shared> now) {
      const std::scoped_lock lock(this->objectsMutex_);
      held.swap(now);  // the one before is released past the lock
    }

    /** The store of the objects `folders`, as `oidSize` reads them: the one held while each folder asked, and its real
     *  path, are the folder they were (a stat each, as a listing of packs pays), else the process's for their real
     * paths now. The call is told the spelling, for its damage report. */
    std::shared_ptr<GitKeptObjects> objectsOf_(const std::vector<std::string> & folders, size_t oidSize) {
      std::vector<GitFileStamp> stamps;  // what each names now: a link turned names another folder
      stamps.reserve(folders.size());
      for (const std::string & folder : folders) {
        stamps.push_back(git_stamp_(folder, false, true));
      }
      std::shared_ptr<GitKeptObjects> objects;
      std::shared_ptr<const GitSpelling> spelling;
      {
        const std::scoped_lock lock(this->objectsMutex_);
        if (
          this->objects_ != nullptr && this->objects_->oidSize == oidSize && this->objectsSpelled_->asked == folders &&
          this->objectsNamed_ == stamps
        ) {
          objects = this->objects_;
          spelling = this->objectsSpelled_;
        }
      }
      if (objects != nullptr && stillReal_(*spelling, stamps)) {
        git_spelled_(spelling);
        return objects;
      }
      auto made = std::make_shared<GitSpelling>();
      made->asked = folders;
      made->real.reserve(folders.size());
      for (const std::string & folder : folders) {
        std::string path = git_real_folder_(folder);
        made->real.push_back(path.empty() ? folder : std::move(path));
      }
      objects = GitKeptObjects::of(made->real, oidSize);
      spelling = std::move(made);
      git_spelled_(spelling);
      std::shared_ptr<GitKeptObjects> dropped;  // released past the lock
      const std::scoped_lock lock(this->objectsMutex_);
      this->objectsSpelled_ = spelling;
      this->objectsNamed_ = std::move(stamps);
      dropped = std::exchange(this->objects_, objects);
      return objects;
    }

    /** Whether each real path of `spelling` is still the folder its asked one names (`stamps`): a folder moved, and
     *  the link asked turned to its new place, names the same folder by another path. */
    static bool stillReal_(const GitSpelling & spelling, const std::vector<GitFileStamp> & stamps) {
      for (size_t i = 0; i < spelling.asked.size(); ++i) {
        if (spelling.asked[i] != spelling.real[i] && !(git_stamp_(spelling.real[i], false, true) == stamps[i])) {
          return false;
        }
      }
      return true;
    }

    static bool kept_(const std::shared_ptr<const GitPlace> & place) noexcept { return place != nullptr; }

    /** About what a kept part holds on the heap: a place's few paths by its size; settings by their config's entries,
     *  with the settings they lead to. Their ignore records count themselves (GitIgnoreRules), and so does every
     * entry's read (GitSharedConfig). */
    static int64_t bytesOf_(const GitPlace & /*place*/) noexcept { return sizeof(GitPlace); }
    static int64_t bytesOf_(const GitSettings & settings) noexcept {
      const bool counted = settings.entries.of == GitConfigFiles::ALL;
      int64_t led = counted ? 0 : settings.record->bytes();
      for (const GitSettings * const other : {settings.entered.get(), settings.diffed.get()}) {
        led += other != nullptr ? bytesOf_(*other) : 0;
      }
      return static_cast<int64_t>(sizeof(GitSettings)) + led;
    }
    static bool kept_(const std::shared_ptr<const GitSettings> & settings) noexcept {
      return !settings->entries.failed && (settings->entered == nullptr || !settings->entered->entries.failed);
    }

    /** `since`, `moved`: GitSharedConfig::current's. `known`: a read before this one found an include to hang on the
     *  branch, and the refs not where, or not as, they are without a word of the format's. */
    std::shared_ptr<const GitSettings> read_(
      const std::shared_ptr<const GitPlace> & at,
      GitConfigFiles files,
      uint64_t since,
      const GitConfigRecord * moved = nullptr,
      bool known = false,
      bool inTop = false
    ) {
      const GitPlace & place = *at;
      GitReads reads;
      static const GitSystemFiles none;
      GitConfigStart start{
        .linked = place.linked,
        .gitDir = this->givenGitDir_(place),
        .root = &place.root,
#ifdef _WIN32
        .spelled = &this->asked,
#else
        .spelled = &this->env.pwd,
#endif
      };
      GitConfig format;  // where git reads it in another folder (GitDirs::format)
      GitConfigEntries formatEntries{.of = GitConfigFiles::FORMAT};
      if (!place.format.empty()) [[unlikely]] {
        static const GitEnv bare;
        const GitConfigStart told{.linked = place.linked};
        git_read_configs_(bare, none, "", format, reads, place.gitDir, place.format, &formatEntries, &told);
        start.format = &format;
        start.formatEntries = &formatEntries;
      }
      std::optional<Stand> early;  // the one settled below, for what asks before the config is read
      const auto stand = [&]() -> const Stand & {
        return early ? *early : early.emplace(this->standEarly_(place, reads));
      };
      start.names = [&](GitReads & asked) {
        GitConfigStart::Names names = this->nameGitDir_(place, start.gitDir, stand(), asked);
        if (inTop && !names.entering.empty()) {
          names.plain = names.entering;
        }
        return names;
      };
      start.workTree = [&](GitReads &) {
        return stand().top;
      };
      if (known || this->env.refStorage || this->env.commonDir) [[unlikely]] {
        start.refs = [this, &at, &reads, since, inTop] {
          const std::shared_ptr<const GitSettings> format =
            this->read_(at, GitConfigFiles::FORMAT, since, nullptr, false, inTop);
          if (format->reads.broke()) [[unlikely]] {
            reads.setBroke();
          }
          return !format->parsed() || format->refsFolder().empty()
            ? GitConfigStart::Refs()
            : GitConfigStart::Refs{format->refHomes(), format->reftable, format->config.sha256};
        };
      }
      if (files != GitConfigFiles::FORMAT && this->filesMove_()) [[unlikely]] {
        start.folder = inTop || stand().holds ? stand().top : place.root;
      }
      std::shared_ptr<const GitConfigRecord> record;
      std::shared_ptr<const GitSystemFiles> system;
      std::shared_ptr<GitSharedConfig> shared;
      if (files == GitConfigFiles::ALL) {
        system = this->system();
        if (system->broke) [[unlikely]] {
          reads.setBroke();
        }
        shared = GitSharedConfig::of(
          GitSharedConfig::dirsOf(place.gitDir, place.commonDir, place.linked, place.real), this->env
        );
        if (!inTop) {
          this->hold_(this->config_, shared);
        }
        const bool apart = inTop || start.refs || start.format != nullptr || !start.folder.empty();
        record = shared->current(start, system, place.gitDir, place.commonDir, since, moved, apart);
      } else {
        auto own = std::make_shared<GitConfigRecord>();
        own->entries.of = files;
        git_read_configs_(
          this->env, none, this->xdgGit, own->values, own->reads, place.gitDir, place.commonDir, &own->entries, &start
        );
        record = std::move(own);
      }
      auto settings = std::make_shared<GitSettings>(std::move(record));
      const GitConfig & config = settings->config;
      settings->place = at;
      settings->xdgGit =
        start.folder.empty() || this->xdgGit.empty() ? this->xdgGit : git_path_from_(start.folder, this->xdgGit);
      if (system != nullptr) {
        settings->systemKnown = this->env.hasConfigSystemFile || this->env.noSystem || !system->unknown;
        settings->system = std::move(system);
      }
      reads.add(settings->record->reads);
      settings->reads = std::move(reads);
      Stand last = standBy_(place, config, settings->reads);
      settings->storageUnknown = !this->placeRefs_(*settings, last, inTop);
      // git's refs backend asks the file system, never core.ignoreCase: one stat, kept with these settings
      settings->refsFold =
        !settings->reftable && !settings->refsFolder().empty() && git_exists_(settings->refsFolder() + "/REFS");
      const bool unforeseen = settings->refs || settings->reftable != settings->entries.branchInTables ||
        (config.sha256 && !settings->reftable);
      if (settings->entries.asksBranch && unforeseen && !start.refs) [[unlikely]] {
        return this->read_(at, files, since, nullptr, true, inTop);
      }
      settings->misplaced = config.worktree && !config.bare && last.top.empty();
      settings->top = std::move(last.top);
      settings->gone = last.gone;
      if (
        !inTop && !last.holds && settings->seesTree() &&
        (settings->entries.entersApart || settings->nameless || this->movesIn_(place, settings->top, settings->reads))
      ) [[unlikely]] {
        // A command that goes there reads all again, each relative path from there
        settings->apart = true;
        if (files == GitConfigFiles::ALL) {  // the one openTree asks for
          settings->entered =
            this->read_(this->enter_(place, settings->top, settings->reads), files, since, nullptr, known, true);
          settings->reads.add(settings->entered->reads);
        }
      }
      if (files == GitConfigFiles::ALL) {
        settings->composed = settings->top;
        GitNameComposer(config.precomposeUnicode).compose(settings->composed);
        settings->spelled = this->spell_(settings->top, settings->composed, *settings, settings->reads);
        if (!settings->top.empty()) {
          settings->work = GitWorkTree::of(shared->dirs.gitDir, settings->top);
          this->hold_(this->work_, settings->work);
        }
        settings->rules = std::make_shared<GitIgnoreRules>(
          settings->xdgGit,
          settings->spelled,
          place.commonDir,
          config,
          this->held_,
          GitInIndex{},
          settings->work != nullptr ? settings->work->folders(settings->work) : nullptr,
          nullptr,
          settings->entries.refusals.untold(GitDecides::IGNORES)
        );
        if (settings->entered != nullptr) [[unlikely]] {
          settings->diffed = this->diffed_(*settings);
        }
      }
      return settings;
    }

    /** `settings`, with entered, as git diff of the work tree reads them: their config, read where git starts, and
     *  entered's files, read once it went to the top. */
    std::shared_ptr<const GitSettings> diffed_(const GitSettings & settings) const {
      auto diffed = std::make_shared<GitSettings>(settings);
      diffed->place = settings.entered->place;
      diffed->xdgGit = settings.entered->xdgGit;
      diffed->apart = false;
      diffed->entered = nullptr;
      diffed->rules = std::make_shared<GitIgnoreRules>(
        diffed->xdgGit,
        diffed->spelled,
        diffed->place->commonDir,
        diffed->config,
        this->held_,
        GitInIndex{},
        diffed->work != nullptr ? diffed->work->folders(diffed->work) : nullptr
      );
      return diffed;
    }

    /** Where core.worktree (`named`) puts the work tree, its links followed; empty where git fails: it goes there from
     *  the git directory, but takes an absolute one's last name for granted. */
    static std::string worktreeOf_(const GitPlace & place, const std::string & named, GitReads & reads, bool & gone) {
      if (named.empty()) {
        return named;
      }
      return git_absolute_(named) ? topAt_(named, reads, gone) : reads.folder(place.gitDir + "/" + named);
    }

    /** The absolute `path` of a work tree, its links followed, `gone` where no folder is; empty where git fails: more
     *  than its last name is missing. */
    static std::string topAt_(const std::string & path, GitReads & reads, bool & gone) {
      std::string top = reads.folder(path);
      gone = top.empty();
      return gone ? reads.followed(path) : top;
    }

    /** Where git stands as it starts: by the environment, the folder of the .git and the repository's format. */
    struct Stand {
      std::string top;  // the work tree it takes; empty: none, or core.worktree leads nowhere
      bool set = false;  // by GIT_WORK_TREE or core.worktree
      bool gone = false;  // top is no folder
      bool holds = false;  // top holds the folder git is started in, so git goes there
    };

    /** `format`: the repository's own config. */
    static Stand standBy_(const GitPlace & place, const GitConfig & format, GitReads & reads) {
      Stand stand{.top = place.top, .set = place.named || format.worktree, .gone = place.gone};
      if (!place.named && format.bare) {
        stand.top.clear();
      } else if (!place.named && format.worktree) {
        stand.top = worktreeOf_(place, *format.worktree, reads, stand.gone);
      }
      stand.holds = !stand.top.empty() && !stand.gone && watch_root_covers(stand.top, place.root);
      return stand;
    }

    /** standBy_ while the config is still to read. */
    static Stand standEarly_(const GitPlace & place, GitReads & reads) {
      static const GitEnv env;
      static const GitSystemFiles none;
      const GitConfigStart start{.linked = place.linked};
      GitConfig format;
      if (!place.named) {
        GitConfigEntries entries{.of = GitConfigFiles::FORMAT};
        git_read_configs_(env, none, std::string(), format, reads, place.gitDir, place.formatDir(), &entries, &start);
      }
      return standBy_(place, format, reads);
    }

    /** Whether a command that goes to `top` from outside reads a relative path of the environment as another file: the
     *  user's config files and GIT_COMMON_DIR, which git reads again from there, where the objects stay as found. */
    bool movesIn_(const GitPlace & place, const std::string & top, GitReads & reads) const {
      const auto moves = [&](const std::string & path) {
        return !path.empty() && !git_absolute_(path) &&
          reads.real(git_path_from_(place.root, path)) != reads.real(git_path_from_(top, path));
      };
      return moves(this->env.home) || moves(this->env.xdgConfigHome) || moves(this->env.configGlobal) ||
        moves(this->env.configSystemFile) ||
        (this->env.commonDir && !git_absolute_(*this->env.commonDir) &&
         reads.real(git_path_from_(top, *this->env.commonDir)) != reads.real(place.commonDir));
    }

    /** `place` as a command that goes to `top` from outside finds it: a relative GIT_COMMON_DIR read from there. */
    std::shared_ptr<const GitPlace> enter_(const GitPlace & place, const std::string & top, GitReads & reads) const {
      auto moved = std::make_shared<GitPlace>(place);
      moved->reads = GitReads();  // the place's own hold for both
      if (this->env.commonDir && !git_absolute_(*this->env.commonDir)) {
        moved->commonDir = this->commonFrom_(place, top, reads);
        moved->format = sameFolder_(place.formatDir(), moved->commonDir, reads) ? std::string() : place.formatDir();
      }
      return moved;
    }

    /** A relative GIT_COMMON_DIR from `folder`; `place`'s refs where that is the folder. */
    std::string commonFrom_(const GitPlace & place, const std::string & folder, GitReads & reads) const {
      std::string dir = git_path_from_(folder, *this->env.commonDir);
      return reads.real(dir) == reads.real(place.refs) ? place.refs : dir;
    }

    static bool sameFolder_(const std::string & one, const std::string & other, GitReads & reads) {
      const std::string real = reads.real(one);
      return !real.empty() && real == reads.real(other);
    }

    /** Finds the refs of `settings`, whose config is read: false where git knows no such storage. */
    bool placeRefs_(GitSettings & settings, const Stand & stand, bool inTop) const {
      const GitPlace & place = *settings.place;
      GitRefStorage storage;
      if (this->env.refStorage) {
        if (!storage.take(*this->env.refStorage)) {
          return false;
        }
      } else if (settings.config.version != -1) {
        storage = settings.entries.refStorage;
      }
      settings.reftable = storage.reftable;
      if (!storage.folder) {
        return true;
      }
      const std::string & folder = *storage.folder;
      // A folder that is a file is kept: git reads no ref in it, HEAD as none, and fails on its packed-refs
      const auto opened = [&settings](const std::string & named) {
        return settings.reads.followed(named);
      };
      if (!folder.empty()) {
        settings.listed = opened(git_path_from_(place.commonDir, folder));
      }
      if (place.pointed) {
        const std::string given = this->givenGitDir_(place);
        const bool renamed = given.empty() || namedFrom_(place, given, stand) == nullptr;
        if (!inTop && !renamed && given.find('/') == std::string::npos) {
          settings.refs = std::string();  // git crashes on a git directory that has no path, but where it goes
          settings.nameless = true;
          return true;
        }
        settings.tree = renamed ? settings.reads.real(place.gitDir) : given;
        settings.tree.erase(0, settings.tree.rfind('/') + 1);
      }
      if (settings.listed && (git_absolute_(folder) || place.commonDir == place.refs)) {
        settings.refs = settings.listed;
      } else if (settings.listed || place.pointed) {
        settings.refs = opened(folder.empty() ? place.refs : git_path_from_(place.refs, folder));
      }
      return true;
    }

    /** GitConfigStart::gitDir. */
    std::string givenGitDir_(const GitPlace & place) const {
      if (this->env.gitDir) {
        return place.gitDir == inRoot_(place, *this->env.gitDir) ? *this->env.gitDir : std::string();
      }
      return place.dotGit ? ".git" : place.treeless && place.root == place.gitDir ? "." : "";
    }

    /** The folder from which `given`, givenGitDir_'s, stays git's name of the git directory; null: git goes by its
     *  realpath, as of one found or named from below the work tree, but for a .git found with nothing else set, where
     * it goes to the top first (setup.c). */
    static const std::string * namedFrom_(const GitPlace & place, const std::string & given, const Stand & stand) {
      if (place.dotGit && !stand.set && !stand.top.empty()) {
        return &stand.top;
      }
      const bool below = place.dotGit && place.gitDir != git_path_from_(place.root, given);
      return below || (stand.holds && stand.top != place.root) ? nullptr : &place.root;
    }

    /** How git spells `given`, givenGitDir_'s, once absolute. */
    GitConfigStart::Names nameGitDir_(
      const GitPlace & place, const std::string & given, const Stand & stand, GitReads & reads
    ) const {
      const std::string * const folder = namedFrom_(place, given, stand);
      if (folder == nullptr) {
        return {};
      }
      if (git_absolute_(given)) {
        return {.plain = given, .entering = given};
      }
#ifdef _WIN32
      // Git has the folder as it was started in it, which the one that starts it need not spell so
      return {
        .plain = git_path_from_(*folder, given),
        .entering = git_path_from_(*folder == place.root ? this->asked : *folder, given),
        .unsure = true
      };
#else
      std::string plain = git_path_from_(this->spelledFolder_(*folder, reads), given);
      std::string entering = stand.holds || stand.top.empty() ? plain : git_path_from_(*folder, given);
      return {.plain = std::move(plain), .entering = std::move(entering)};
#endif
    }

#ifndef _WIN32
    /** `folder`, its links followed, as git spells it while in it: by PWD where that names it. */
    std::string spelledFolder_(const std::string & folder, GitReads & reads) const {
      const std::string & pwd = this->env.pwd;
      if (pwd.empty() || pwd == folder) {
        return folder;
      }
      GitFileStamp named;
      GitFileStamp own;
      reads.folder(git_path_from_(folder, pwd), &named);
      reads.folder(folder, &own);
      return named.present && named == own ? pwd : folder;
    }
#endif

    /** `path` of the environment, from the folder git runs in when relative. */
    static std::string inRoot_(const GitPlace & place, const std::string & path) {
      return git_path_from_(place.root, path);
    }

    /** Where git finds a repository; null: nowhere, or, `broke` set, where a read that failed for the moment tells. */
    std::shared_ptr<const GitPlace> find_(bool & broke) {
      auto held = std::make_shared<GitPlace>();
      const bool found = this->findIn_(*held);
      broke = held->reads.broke();
      return found ? held : nullptr;
    }

    /** find_()'s into `place`; false where git finds none. */
    bool findIn_(GitPlace & place) {
      for (const std::optional<std::string> * path :
           {&this->env.gitDir, &this->env.commonDir, &this->env.workTree, &this->env.objects}) {
        if (*path && (*path)->empty()) {
          return false;  // set to nothing: git fails
        }
      }
      GitFileStamp root;
      place.root = place.reads.folder(this->asked, &root);
      if (place.root.empty()) {
        return false;
      }
      if (this->env.gitDir) {
        const std::string path = inRoot_(place, *this->env.gitDir);
        const GitFileStamp entry = place.reads.entry(path);
        place.found = entry;
        std::optional<GitDirs> dirs = entry.present ? this->at_(named_(path, entry, place), place) : std::nullopt;
        if (!dirs) {
          return false;
        }
        static_cast<GitDirs &>(place) = std::move(*dirs);
        place.top = place.root;
        if (*this->env.gitDir == ".") {  // what git gives the hooks of a bare repository
          place.real = place.root;
        }
      } else if (!this->discover_(place, root)) {
        return false;
      }
      // Where git reads a relative GIT_COMMON_DIR's format: the folder asked under GIT_DIR, else the folder it goes to
      // once found (setup.c), the git directory found as a bare one or the folder of the .git
      const bool commonMoves = this->env.commonDir && !git_absolute_(*this->env.commonDir);
      std::string formatAt;
      if (commonMoves) [[unlikely]] {
        formatAt = this->env.gitDir ? place.root : place.treeless ? place.gitDir : place.top;
      }
      if (this->env.workTree) {
        place.top = topAt_(inRoot_(place, *this->env.workTree), place.reads, place.gone);
        place.named = true;
        if (place.top.empty()) {
          return false;
        }
      }
      if (commonMoves) [[unlikely]] {
        this->settle_(place, formatAt);
      }
      const bool named = !place.treeless && !place.found.folder();
      if (named) {  // no question: another folder's HEAD is another file, which at_ asked for
        place.ledGitDir = git_entry_stamp_(place.gitDir);
      }
      // Where another folder's name leads is asked by its real path alone, and that only for GIT_COMMON_DIR's: one a
      // file names is made a question here
      if (!git_common_above_(place.commonDir, place.gitDir)) {
        place.ledCommonDir =
          this->env.commonDir ? git_entry_stamp_(place.commonDir) : place.reads.entry(place.commonDir);
      }
      return true;
    }

    /** A relative GIT_COMMON_DIR as git reads it at each step: whether it names a repository from the folder asked
     *  (at_), the format from `format`, the folder git goes to once it found one, and the rest from the folder it is in
     *  once started: the top that holds the folder asked, else that one, inside a git directory too. */
    void settle_(GitPlace & place, const std::string & format) const {
      GitReads & reads = place.reads;
      place.format = this->commonFrom_(place, format, reads);
      const Stand stand = standEarly_(place, reads);
      place.commonDir = this->commonFrom_(place, stand.holds ? stand.top : place.root, reads);
      if (sameFolder_(place.format, place.commonDir, reads)) {
        place.format.clear();
      }
      if (!this->env.objects) {
        place.objects = place.commonDir + "/objects";
      }
    }

    /** `path`, whose entry is `entry`, or the folder it names when a file. */
    static std::string named_(const std::string & path, const GitFileStamp & entry, GitPlace & place) {
      return entry.folder() ? path : git_named_dir_(path, place.reads);
    }

    /** `gitDir` with its parts where git takes it for a git directory. What makes it one is asked of `place.reads`, of
     *  one turned down too: it may become one. */
    std::optional<GitDirs> at_(std::string gitDir, GitPlace & place) const {
      GitReads & reads = place.reads;
      GitDirs dirs;
      dirs.gitDir = std::move(gitDir);
      if (!git_is_head_(dirs.gitDir + "/HEAD", reads, dirs.head)) {
        return std::nullopt;
      }
      dirs.refs = git_common_dir_(dirs.gitDir, reads, &dirs.pointed);
      dirs.commonDir = this->env.commonDir ? inRoot_(place, *this->env.commonDir) : dirs.refs;
      dirs.linked = dirs.pointed || this->env.commonDir;
      if (this->env.commonDir && reads.real(dirs.commonDir) == reads.real(dirs.refs)) {
        dirs.commonDir = dirs.refs;
      }
      dirs.objects = this->env.objects ? inRoot_(place, *this->env.objects) : dirs.commonDir + "/objects";
      if (git_has_stores_(dirs.objects, dirs.commonDir + "/refs", reads)) [[likely]] {
        return dirs;
      }
      if (dirs.pointed && git_common_dir_dies_(dirs.refs, reads)) {
        reads.setLarge();
      }
      return std::nullopt;
    }

    /** The innermost repository at or above the root, as git looks for one (git(1), GitDiscoveryBound). The volumes
     *  it compares are not asked of `place.reads`: a stat a folder at each call, for a mount made in between. */
    bool discover_(GitPlace & place, const GitFileStamp & rootStamp) {
      if (!this->env.acrossFilesystem) {
        return false;
      }
      const std::string & root = place.root;
      GitDiscoveryBound bound(root, this->env.ceilings, *this->env.acrossFilesystem);
      for (size_t length = root.size(); length != 0; length = bound.up(length)) {
        const std::string folder = root.substr(0, length);
        const std::string dotGit = watch_child_path(folder, ".git");
        bool plain = false;
        const GitFileStamp entry = place.reads.entry(dotGit, &plain);
        std::optional<GitDirs> dirs = entry.present ? this->at_(named_(dotGit, entry, place), place) : std::nullopt;
        const bool treeless = !dirs;
        if (treeless) {
          if (entry.present && !entry.folder()) {
            return false;
          }
          dirs = this->at_(folder, place);
        }
        if (dirs) {
          static_cast<GitDirs &>(place) = std::move(*dirs);
          place.treeless = treeless;
          place.dotGit = !treeless && entry.folder();
          place.real = treeless || (place.dotGit && plain) ? place.gitDir : std::string();  // root has no link in it
          place.found = entry;
          place.top = treeless ? std::string() : folder;
          const GitFileStamp known = length == root.size() ? rootStamp : GitFileStamp();
          return this->safe_(place, folder, known, dotGit, entry);
        }
      }
      return false;
    }

    /** Whether git goes into the repository found at `folder`, itself the git directory or with `dotGit`: it is the
     *  user's, or the config lets it (setup.c ensure_valid_ownership). `known`, `entry`: their stamps, the first where
     *  taken. A kept one sees a new owner of a folder `place.reads` asks of, so of the top only where it is the root.
     */
    bool safe_(
      GitPlace & place,
      const std::string & folder,
      const GitFileStamp & known,
      const std::string & dotGit,
      const GitFileStamp & entry
    ) {
      const GitConfigStart start{.folder = this->filesMove_() ? place.root : std::string()};
      return git_safe_repository_(
        this->env, folder, known, dotGit, entry, place.gitDir, place.treeless, place.root, [&] {
          const std::shared_ptr<const GitSystemFiles> system = this->system();
          if (system->broke) [[unlikely]] {
            place.reads.setBroke();
          }
          return GitSafeConfig(this->env, *system, this->xdgGit, start, place.reads);
        }
      );
    }

    /** `top` (its links followed; `composed` as git compares paths to it) as the folder asked spells it, whose paths a
     *  caller gives, where git finds it on that one's way; else its own name. */
    std::string spell_(
      const std::string & top, const std::string & composed, const GitSettings & settings, GitReads & reads
    ) const {
      if (top.empty() || watch_root_covers(top, this->asked)) {
        return top;
      }
      std::string folder = this->asked;
      const GitConfig & config = settings.config;
      folder.resize(GitAskedPaths(composed, top, config.ignoreCase == 1, config.precomposeUnicode).topOn(folder));
      return !folder.empty() && reads.folder(folder) == top ? folder : top;
    }

    std::mutex mutex_;  // the three below, what they point at, and their reads
    Slot<GitSystemFiles> system_;  // part, the first read since clear(), and clear()'s ticket alone
    Slot<GitPlace> place_;
    std::array<Slot<GitSettings>, 4> settings_;  // by GitConfigFiles
    std::mutex keptMutex_;  // the two below
    GitFileStamp unreplacing_;
    Slot<GitKeptTexts> recordCommonDirs_{.part = std::make_shared<const GitKeptTexts>()};  // part and ticket only
    GitKeptIndex index_;  // of an index file not its work tree's own (GIT_INDEX_FILE)
    std::mutex objectsMutex_;  // the five below
    std::shared_ptr<GitSharedConfig> config_;  // the whole config's last read asked it
    std::shared_ptr<GitWorkTree> work_;  // the work tree of the last settings read with one: the one JS is told of
    std::shared_ptr<GitKeptObjects> objects_;  // the store of the folders the last call asked
    std::shared_ptr<const GitSpelling> objectsSpelled_;  // those folders, and objects_->folders, their real paths then
    std::vector<GitFileStamp> objectsNamed_;  // the folder each asked named then
    // About the heap bytes of every part kept but its objects store's: the slots', the index parse's, the ignore
    // records'
    std::shared_ptr<std::atomic<int64_t>> held_ = std::make_shared<std::atomic<int64_t>>(0);
  };

  /** A JS object's or a call's repository: its folder's and environment's shared state, and its own policy:
   * `revalidate` (false: what was looked at since its making is taken as read, what was before is checked) and
   * `programs`, the environment of the programs a filter names (null: none is started). */
  class GitRepository : NonCopyable {
    std::shared_ptr<GitRepositoryState> state_;

   public:
    const std::string & asked;  // NOLINT(cppcoreguidelines-avoid-const-or-ref-data-members): state_'s, held with it
    const GitEnv & env;  // NOLINT(cppcoreguidelines-avoid-const-or-ref-data-members)
    const std::string & xdgGit;  // NOLINT(cppcoreguidelines-avoid-const-or-ref-data-members)
    const bool revalidate;
    const uint64_t since;  // the least look a call takes unchecked: its making's, as clear() makes another
    const std::shared_ptr<GitProgramEnv> programs;
    // JS's thread alone: the sharedHeld() it was last told of as a holder (git_report_held_)
    GitSharedHeld toldShared;

    GitRepository(
      std::string folder, GitEnv environment, bool checks, std::shared_ptr<GitProgramEnv> programEnv = nullptr
    ) :
      state_(GitRepositoryState::of(std::move(folder), std::move(environment))),
      asked(this->state_->asked),
      env(this->state_->env),
      xdgGit(this->state_->xdgGit),
      revalidate(checks),
      since(checks ? GitReadOrder::NONE : GitReadOrder::look()),
      programs(std::move(programEnv)) {}

    std::shared_ptr<const GitSettings> open(GitConfigFiles files) { return this->state_->open(files, this->since); }
    /** `asked`, here and below: the command, or what the answer rests on (GitDecides). */
    template <typename Asked = uint16_t>
    std::shared_ptr<const GitSettings> openWhole(GitConfigFiles files, Asked asked = {}) {
      return this->state_->openWhole(files, asked, this->since);
    }
    template <typename Asked>
    std::shared_ptr<const GitSettings> openTree(GitConfigFiles files, Asked asked) {
      return this->state_->openTree(files, asked, this->since);
    }
    template <typename Asked>
    std::shared_ptr<const GitSettings> openDiffTree(Asked asked) {
      return this->state_->openDiffTree(asked, this->since);
    }
    bool takes(const GitSettings & settings, uint16_t command) {
      return this->state_->takes(settings, command, this->since);
    }
    std::shared_ptr<const GitSystemFiles> system() { return this->state_->system(); }
    std::string indexFile(
      const GitSettings & settings, const std::string & named = std::string(), bool enters = true
    ) const {
      return this->state_->indexFile(settings, named, enters);
    }
    GitFileStamp unreplacing() { return this->state_->unreplacing(); }
    void unreplacing(const GitFileStamp & stamp) { this->state_->unreplacing(stamp); }
    std::shared_ptr<const GitCommitGraph> commitGraph(const std::vector<std::string> & folders, size_t oidSize) {
      return this->state_->commitGraph(folders, oidSize);
    }
    std::shared_ptr<const GitPackSet> packs(const std::vector<std::string> & folders, size_t oidSize, bool relist) {
      return this->state_->packs(folders, oidSize, relist);
    }
    std::shared_ptr<const GitIndexFile> index(const GitSettings & settings, const std::string & path) {
      return this->state_->index(settings, path);
    }
    GitKeptTextsLook recordCommonDirs() { return this->state_->recordCommonDirs(this->since); }
    void recordCommonDirs(std::shared_ptr<const GitKeptTexts> texts, const GitKeptTextsLook & source) {
      this->state_->recordCommonDirs(std::move(texts), source);
    }
    std::string spelled(const std::string & top, const std::string & composed, const GitSettings & settings) const {
      return this->state_->spelled(top, composed, settings);
    }
    GitSharedHeld sharedHeld() { return this->state_->sharedHeld(); }

    /** Has its state forget all it keeps in place, for every repository holding it (GitRepositoryState::clear). */
    void clear() { this->state_->clear(); }
  };

  /** A repository as git rev-parse tells it, each folder with its links followed. */
  struct GitInfo {
    std::string top;  // empty: no work tree
    std::string gitDir;
    std::string commonDir;
    bool bare = false;
    bool sha256 = false;
  };

  /** `repository`'s into `out`; false where git fails or only git can tell. */
  inline bool git_info_run(GitRepository & repository, GitInfo & out) {
    const std::shared_ptr<const GitSettings> settings = repository.open(GitConfigFiles::FORMAT);
    if (settings == nullptr || !repository.takes(*settings, GIT_FOR_EACH_REF)) {
      return false;
    }
    const GitPlace & place = *settings->place;
    out.top = settings->top;
    out.gitDir = git_realpath_(place.gitDir);
    out.commonDir = place.linked ? git_realpath_(place.commonDir) : out.gitDir;
    out.bare = settings->bare();
    out.sha256 = settings->config.sha256;
    return true;
  }

}  // namespace fast_fs_hash

#endif
