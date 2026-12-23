/**
 * git-diff-core.h — what changed between two trees, or a tree and the index, as git diff lists it, without a git
 * process: folders of one id are never read. How any list of changes is written, the work tree's too.
 */

#ifndef _FAST_FS_HASH_GIT_DIFF_CORE_H
#define _FAST_FS_HASH_GIT_DIFF_CORE_H

#include "core/NonCopyable.h"
#include "core/ThreadPool.h"
#include "core/WalkCrew.h"
#include "git/GitRepository.h"
#include "git/git-attribute-core.h"
#include "git/git-config-core.h"
#include "git/git-files.h"
#include "git/git-headings-core.h"
#include "git/git-history-core.h"
#include "git/git-lines-core.h"
#include "git/git-objects-core.h"
#include "git/git-patch-core.h"
#include "git/git-pathspec-core.h"
#include "git/git-refs-core.h"
#include "git/git-rename-core.h"
#include "git/git-repository-core.h"
#include "git/git-revision-core.h"
#include "git/git-status-core.h"
#include "git/git-untracked-core.h"
#include "core/glob.h"
#include "wildmatch.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // GitDiffOptions::format: each value's index in the JS side's GIT_DIFF_FORMATS.
  inline constexpr uint8_t GIT_DIFF_RAW = 0;
  inline constexpr uint8_t GIT_DIFF_NAME_STATUS = 2;
  inline constexpr uint8_t GIT_DIFF_NUMSTAT = 3;
  inline constexpr uint8_t GIT_DIFF_RAW_NUMSTAT = 4;  // the raw lines, then the numstat ones
  inline constexpr uint8_t GIT_DIFF_HUNKS = 5;  // each name-status record, then the -U0 headers of its hunks
  inline constexpr uint8_t GIT_DIFF_PATCH = 6;  // git diff -p's text
  // What that text tells, as GitDiffAnswer's numbers: diffRecords' alone, no name of diff()'s
  inline constexpr uint8_t GIT_DIFF_RECORDS = 7;
  inline constexpr uint8_t GIT_DIFF_RECORDS_PATCH = 8;  // with the text too

  /** Whether `format` counts lines. */
  inline constexpr bool git_diff_counts_(uint8_t format) noexcept { return format >= GIT_DIFF_NUMSTAT; }

  /** Whether `format` shows which lines, by the rules of git diff -p. */
  inline constexpr bool git_diff_shows_(uint8_t format) noexcept { return format >= GIT_DIFF_HUNKS; }

  /** Whether `format` is the text of git diff -p, or what that tells. */
  inline constexpr bool git_diff_patches_(uint8_t format) noexcept { return format >= GIT_DIFF_PATCH; }

  /** How git -p shows a submodule (diff.submodule): its hunk, its commits, or the diff inside it. */
  enum class GitDiffSubmodule : uint8_t { SHORT, LOG, DIFF };

  /** The diff.* config git diff reads that this library follows. */
  struct GitDiffConfig {
    std::vector<std::string> order;  // diff.orderFile's patterns as wildmatch reads them, empty: none
    bool orderUnread = false;  // diff.orderFile names a file git fails to read, once a change is listed
    std::optional<GitLineAlgorithm> algorithm;  // diff.algorithm's; none: the system file, or its value, is not known
    std::optional<bool> indentHeuristic = true;  // none: a value git refuses
    std::optional<uint64_t> bigFile;  // GitConfig's bigFileThreshold
    int maxTreeDepth = 0;  // GitConfig's
    GitDiffSubmodule submodule = GitDiffSubmodule::SHORT;
    bool unread = false;  // git fails at the first content it reads, of a file or of a blob: at a `filter.*` value
    uint8_t tab = 8;  // core.whitespace's width of a tab
    bool refreshes = true;  // diff.autoRefreshIndex: against the work tree, a file of another stat alone is no change
  };

  /** What git passes over of a submodule's changes (--ignore-submodules), each value also what those before it do. */
  enum class GitSubmoduleIgnore : uint8_t {
    NONE,
    UNTRACKED,  // files untracked in it
    DIRTY,  // all but another commit checked out
    ALL,
  };

  /** The value as git's config spells it; none where git takes it for no such value. */
  inline std::optional<GitSubmoduleIgnore> git_submodule_ignore_(std::string_view value) {
    return value == "none"   ? std::optional(GitSubmoduleIgnore::NONE)
      : value == "untracked" ? std::optional(GitSubmoduleIgnore::UNTRACKED)
      : value == "dirty"     ? std::optional(GitSubmoduleIgnore::DIRTY)
      : value == "all"       ? std::optional(GitSubmoduleIgnore::ALL)
                             : std::nullopt;
  }

  /** Whether git drops the change with --ignore-submodules=all, before it looks for renames: a submodule on each side
   *  it has one, but for an unmerged one. One not settled yet, of status 0, is a file's. */
  inline bool git_diff_of_links_(const GitDiffRecord & record) noexcept {
    const auto link = [](uint32_t mode) {
      return mode == GIT_MODE_GITLINK || mode == 0;
    };
    return record.status != 0 && record.status != 'U' && link(record.fromMode) && link(record.toMode);
  }

  /** What git diff compares a tree with: each value is the JS side's number for it. */
  enum class GitDiffSide : uint8_t { WORK_TREE, INDEX, REVISION };

  struct GitDiffOptions {
    std::string from;  // empty: HEAD, or nothing where git diff --cached compares with that, before the first commit
    bool fromEmpty = false;  // `from` given as an empty name, which git refuses: no answer (GitDiffCall)
    bool fromIndex = false;  // the index in place of `from`, against the WORK_TREE alone
    std::string to;  // of a REVISION
    bool fromNothing = false;  // in place of `from`: a HEAD with no commit yet
    GitDiffSide side = GitDiffSide::WORK_TREE;
    bool mergeBase = false;  // of `from` and `to`, or HEAD, in place of `from`
    bool untracked = false;  // in the WORK_TREE: the files git neither tracks nor ignores are added ones
    GitFolderNames added;  // with untracked: where names are listed, those these hold alone
    // With untracked, of the records' formats: as git status lists them, each beside what became of its name, no
    // rename's new side, a repository not a file but one of GitDiffAnswer's nested
    bool apart = false;
    uint8_t format = GIT_DIFF_RAW;
    uint32_t context = 0;  // a patch's lines around a change
    bool binary = false;  // a patch has the data of a binary file
    GitPatchPrefixes prefixes;  // a patch's
    bool moved = false;  // of the records' formats: which lines were moved too
    std::string filter;  // the statuses listed, empty for all; a '*': everything where one is among them, else nothing
    GitSubmoduleIgnore submodules = GitSubmoduleIgnore::UNTRACKED;  // whatever is configured
    std::optional<GitLineAlgorithm> algorithm;  // in place of the config's and of every driver's
    GitDetect detect = GitDetect::NONE;
    uint32_t renameLimit = 0;  // git's -l, 0 for none
    bool everything = true;
    std::vector<std::string> folders;  // unless everything
    std::vector<std::string> pathspecs;  // none: all that the two above ask for, which then is everything
    const GitPathspecs * asked = nullptr;  // these once read, unless they ask for everything
    bool status = false;  // git status' question, whose pathspecs match a tree's entries as they match the index's
    std::string indexFile;  // empty: the one git reads
    bool refreshed = false;  // git status': it first notes the stat of each file of the index's content
  };

  /** The settings of the whole config git diff of `side` reads, or with `status` git status, for GitChanges: git
   *  status goes to the work tree's top before it reads anything; git diff with the work tree as a side, from outside
   *  it, reads the config where it starts and the files from the top. */
  inline std::shared_ptr<const GitSettings> git_diff_settings_(
    GitRepository & repository, GitDiffSide side, bool status
  ) {
    return status                      ? repository.openTree(GitConfigFiles::ALL, GIT_DECIDES_CHANGES)
      : side == GitDiffSide::WORK_TREE ? repository.openDiffTree(GIT_DECIDES_DIFF)
                                       : repository.openWhole(GitConfigFiles::ALL, GIT_DECIDES_DIFF);
  }

  /** The folder git reads the work tree's files from, its attributes too, for `side` (`status`: as
   *  git_diff_settings_), by `settings`, those it gives: the top, but where a diff that goes to no top is started
   *  outside it. */
  inline const std::string & git_diff_folder_(const GitSettings & settings, GitDiffSide side, bool status) {
    return status || side == GitDiffSide::WORK_TREE ? settings.top : settings.startedIn();
  }

  /** HEAD's commit in hex into `oid`, empty before the first one, for a call that `revalidate`s or not; false where
   *  only git can tell. */
  inline bool git_head_(const GitSettings & settings, bool revalidate, std::string & oid) {
    GitRefStore refs(settings, revalidate);
    GitResolvedRef head = refs.resolve("HEAD");
    if (refs.failed() || (head.kind == GitRefValue::Kind::ABSENT && !settings.refs && !settings.reftable)) {
      return false;
    }
    oid = head.kind == GitRefValue::Kind::OID ? std::move(head.oid) : std::string();
    return true;
  }

  /** Puts full ids in place of the names in `options`, the merge base's where it is asked for; false where git diff
   *  fails on them or only git can tell. */
  inline bool git_diff_resolve_(GitRepository & repository, GitRepositoryObjects & objects, GitDiffOptions & options) {
    uint8_t oid[GIT_OID_MAX];
    const bool named = !options.from.empty();
    const bool two = options.side == GitDiffSide::REVISION;
    if (!named) {
      if (!git_head_(*objects.settings, repository.revalidate, options.from)) {
        return false;
      }
      options.fromNothing = options.side == GitDiffSide::INDEX && !options.mergeBase;  // git fails on a merge base
      // git diff --cached of no revision takes the empty tree where it finds no object for HEAD (add_head_to_pending)
      if (!options.from.empty() && options.fromNothing && objects.id(options.from, oid)) {
        GitObject head;
        if (!objects.store->readSize(oid, head) && objects.store->absent(oid)) {
          options.from.clear();
        }
      }
      if (options.from.empty()) {
        return options.fromNothing && objects.store->readsEmptyTree();  // git reads it, through what replaces objects
      }
      options.fromNothing = false;
    }
    const GitSettings & settings = *objects.settings;
    // git's get_reference parses each object named: a commit with its tree and parents, which fails where git's object
    // table holds one of them as of another type. The graph only for a merge base: git reads the same parents there
    GitRevisions revisions(repository, objects, options.mergeBase);
    GitCommitTable & commits = revisions.commits();
    const auto resolve = [&](std::string & revision) {
      uint32_t commit = 0;
      const bool named = objects.id(revision, oid) || revisions.resolve(revision, oid) == GitFound::YES;
      const GitFound found = named ? commits.peel(oid, commit) : GitFound::NONE;
      if (found != GitFound::YES && found != GitFound::OTHER) {
        return false;
      }
      revision.clear();
      git_append_hex_(revision, oid, objects.oidSize);
      return true;
    };
    if (!resolve(options.from) || (two && !resolve(options.to))) {
      return false;
    }
    if (!options.mergeBase) {
      return true;
    }
    std::string other = options.to;
    if (!two && !git_head_(settings, repository.revalidate, other)) {
      return false;
    }
    uint32_t left = 0;
    uint32_t right = 0;
    const auto commitOf = [&](const std::string & id, uint32_t & commit) {
      return objects.id(id, oid) && commits.peel(oid, commit) == GitFound::YES;
    };
    std::vector<uint32_t> bases;
    if (
      !commitOf(options.from, left) || !commitOf(other, right) || !git_merge_bases_(commits, left, right, bases) ||
      bases.size() != 1  // git fails for none and for several
    ) {
      return false;
    }
    options.from.clear();
    git_append_hex_(options.from, commits.id(bases.front()), objects.oidSize);
    return true;
  }

  inline char git_diff_status_(uint32_t fromMode, uint32_t toMode) noexcept {
    return fromMode == 0 ? 'A' : toMode == 0 ? 'D' : ((fromMode ^ toMode) & 0170000U) != 0 ? 'T' : 'M';
  }

  /** What git_diff_read_own_ came to. */
  enum class GitOwnRead : uint8_t {
    READ,
    MOVED,  // the file's stamp is not the one git_diff_own_ saw stand: git reads the blob (reuse_worktree_file)
    FAILED,
    HASHES,  // git hashes the file first, being racy, and fails there (GitDiffRecords::unhashable)
  };

  /** The work tree's file `name` below `changes.ownFolder` into `out`, its bytes as they are, where git reads it in
   *  place of a blob, or (`sizeOnly`) its size alone, while its stamp is the one `changes` holds of it. */
  inline GitOwnRead git_diff_read_own_(
    const GitDiffRecords & changes, std::string_view name, bool sizeOnly, GitObject & out
  ) {
    if (!changes.unhashable.empty() && changes.unhashable.contains(std::string(name))) {
      return GitOwnRead::HASHES;
    }
    const auto stood = changes.stood.find(std::string(name));
    if (stood == changes.stood.end()) {
      return GitOwnRead::MOVED;
    }
    const std::string path = watch_child_path(changes.ownFolder, name);
    const GitFileStamp stamp = git_stamp_(path, false);
    if (stamp != stood->second) {
      return GitOwnRead::MOVED;
    }
    if (sizeOnly) {  // read when counted
      out.size = stamp.size;
      return GitOwnRead::READ;
    }
    if (stamp.size >= SIZE_MAX) {
      return GitOwnRead::FAILED;
    }
    const auto size = static_cast<size_t>(stamp.size);
    const std::shared_ptr<uint8_t> bytes = git_new_bytes_(size);  // one byte more: a longer file is told
    FfshFile file = FfshFile::open_regular(path.c_str());
    if (!bytes || !file || file.read_at_most(bytes.get(), size + 1) != static_cast<int64_t>(size)) {
      return GitOwnRead::FAILED;
    }
    out = {.bytes = bytes, .size = size, .type = GIT_OBJECT_BLOB};
    return GitOwnRead::READ;
  }

  /** Changes as git diff prints them, one after the other. */
  class GitDiffWriter : NonCopyable {
   public:
    GitDiffWriter(const GitDiffOptions & options, size_t oidSize, std::string & out) :
      options_(options), oidSize_(oidSize), out_(out) {}

    /** Whether `filter` lists a change of `status`: a `*` then writes every change. */
    static bool lists(const std::string & filter, char status) noexcept {
      return filter.empty() || filter.find(status) != std::string::npos;
    }

    /** Whether a change of `status` may be written: `filter` lists it, or has a `*`. */
    static bool writes(const std::string & filter, char status) noexcept {
      return lists(filter, status) || filter.find('*') != std::string::npos;
    }

    /** Whether git writes any of `changes`: under a `*`, none where the filter lists none. */
    static bool writesAny(const std::string & filter, const GitDiffRecords & changes) noexcept {
      return filter.find('*') == std::string::npos ||
        std::ranges::any_of(changes.list, [&](const GitDiffRecord & record) {
               return !record.moved && lists(filter, record.status);
             });
    }

    /** `source`: what a renamed or copied one was renamed from; `format`: the options', or one of raw-numstat's two;
     * `hunks`: the record's, of the hunks format. */
    void write(
      const GitDiffRecord & record,
      std::string_view name,
      std::string_view source,
      uint8_t format,
      std::span<const GitHunk> hunks = {}
    ) {
      const std::string & filter = this->options_.filter;
      this->listed_ = this->listed_ || lists(filter, record.status);
      if (!writes(filter, record.status)) {
        return;
      }
      std::string & out = this->out_;
      if (format == GIT_DIFF_NUMSTAT) {
        if (record.alike) {
          return;
        }
        if (record.binary) {
          out += "-\t-\t";
        } else {
          out += std::to_string(record.added);
          out += '\t';
          out += std::to_string(record.removed);
          out += '\t';
        }
        if (record.source != GitDiffRecord::NONE) {
          out += '\0';
          out += source;
          out += '\0';
        }
        out += name;
        out += '\0';
        return;
      }
      if (format == GIT_DIFF_RAW) {
        char modes[32];
        out.append(
          modes, static_cast<size_t>(std::snprintf(modes, sizeof(modes), ":%06o %06o ", record.fromMode, record.toMode))
        );
        git_append_hex_(out, record.from, this->oidSize_);
        out += ' ';
        static constexpr uint8_t ZEROS[GIT_OID_MAX]{};
        git_append_hex_(out, record.unnamed ? ZEROS : record.to, this->oidSize_);
        out += ' ';
      }
      if (format == GIT_DIFF_RAW || format == GIT_DIFF_NAME_STATUS || format == GIT_DIFF_HUNKS) {
        out += record.status;
        if (record.source != GitDiffRecord::NONE) {
          const uint32_t percent = record.score * 100 / GIT_SCORE_MAX;
          out += static_cast<char>('0' + (percent / 100));
          out += static_cast<char>('0' + (percent / 10 % 10));
          out += static_cast<char>('0' + (percent % 10));
          out += '\0';
          out += source;
        }
        out += '\0';
      }
      out += name;
      out += '\0';
      for (const GitHunk & hunk : hunks) {  // as git diff -U0 heads them, up to the function name it adds
        out += "@@ -";
        git_diff_range_(out, hunk.oldStart, hunk.oldCount);
        out += " +";
        git_diff_range_(out, hunk.newStart, hunk.newCount);
        out += " @@\n";
      }
    }

    /** To call after the last one. Two trees stream their changes here, so only now is it known whether a `*` filter
     *  listed one (writesAny tells it ahead for collected ones). */
    void close() {
      if (!this->listed_ && this->options_.filter.find('*') != std::string::npos) {
        this->out_.clear();
      }
    }

   private:
    const GitDiffOptions & options_;
    const size_t oidSize_;
    std::string & out_;
    bool listed_ = false;  // the filter listed one
  };

  /** The algorithm a config's word names, in any case; none where it names none. */
  inline std::optional<GitLineAlgorithm> git_line_algorithm_(std::string_view word) {
    using enum GitLineAlgorithm;
    return git_config_is_word_(word, "myers") || git_config_is_word_(word, "default") ? std::optional(MYERS)
      : git_config_is_word_(word, "minimal")                                          ? std::optional(MINIMAL)
      : git_config_is_word_(word, "patience")                                         ? std::optional(PATIENCE)
      : git_config_is_word_(word, "histogram")                                        ? std::optional(HISTOGRAM)
                                                                                      : std::nullopt;
  }

  /** What git's diff driver says of a file, and where moved lines are asked for its whitespace attribute; as made, that
   *  it cannot be told. */
  struct GitDiffDriver {
    GitRenames::Content binary = GitRenames::Content::UNKNOWN;  // AUTO: the content tells
    bool byConfig = false;  // binary is what the config says of a driver the attributes name
    bool algorithmTold = false;
    std::optional<GitLineAlgorithm> algorithm;  // once told; none: git keeps the one it has
    GitHeadingRule rule = git_heading_untold_;  // what finds the headings of its hunks, null for git's default
    uint8_t tab = GIT_TAB_UNKNOWN;
  };

  /** The driver of each name, of a regular file: no other kind has one. `settings`: the command's own, as each refuses
   *  other keys; null: none can be told. */
  inline std::vector<GitDiffDriver> git_diff_drivers_(
    GitRepository & repository,
    const std::shared_ptr<const GitSettings> & settings,
    GitRepositoryObjects & objects,
    const GitDiffOptions & options,
    const std::vector<std::string> & names
  ) {
    using Content = GitRenames::Content;
    std::vector<GitDiffDriver> out(names.size());
    if (settings == nullptr) {
      return out;
    }
    // git reads the index's copy of a .gitattributes where it reads the index; between two revisions it reads none.
    const bool indexed = options.side != GitDiffSide::REVISION;
    const bool tree = settings->seesTree();  // else git reads attributes of no folder (a bare repository)
    if (indexed && (!tree || !objects.readIndex(repository, options.indexFile))) {
      return out;
    }
    // The drivers git has and those any diff.<name>.<key> describes, by the last one set of each key
    struct Driver : GitDiffDriver {
      Driver() : GitDiffDriver{Content::AUTO, false, true, std::nullopt, nullptr} {}

      bool told = false;  // binary is set: a system config read before cannot change it
    };
    std::unordered_map<std::string_view, Driver> drivers;
    for (const GitDiffLanguage & language : GIT_DIFF_LANGUAGES) {
      drivers[language.name].rule = language.rule;
    }
    for (const auto & [key, value] : settings->entries.list) {
      static constexpr std::string_view SECTION = "diff.";
      const std::string_view rest = std::string_view(key).substr(std::min(key.size(), SECTION.size()));
      const size_t dot = rest.rfind('.');
      if (!key.starts_with(SECTION) || dot == std::string_view::npos) {
        continue;
      }
      const std::string_view name = rest.substr(dot + 1);
      if (rest.substr(0, dot) == "default" && (name == "binary" || name == "funcname" || name == "xfuncname")) {
        return out;  // git's driver of whatever no other describes, links and submodules too: nothing here can be told
      }
      const std::string text = value.value_or(std::string());
      Driver & driver = drivers[rest.substr(0, dot)];
      if (name == "binary") {
        const std::optional<bool> truth = git_config_truth_(value);
        driver.binary = truth                 ? *truth ? Content::BINARY : Content::TEXT
          : git_config_is_word_(text, "auto") ? Content::AUTO
                                              : Content::UNKNOWN;  // git refuses it
        driver.told = true;
      } else if (name == "algorithm") {
        driver.algorithmTold = value.has_value();  // git refuses a bare key
        driver.algorithm = git_line_algorithm_(text);
      } else if (name == "funcname" || name == "xfuncname") {
        driver.rule = git_heading_untold_;
      }
    }
    const std::string top = tree ? git_diff_folder_(*settings, options.side, options.status) : std::string();
    GitIndexObjects copies(objects);
    const auto inIndex = [&](const std::string & name, std::string & text) {
      return indexed ? copies.copy(objects.index.copyOf(name), name, text) : GitIndexCopy::NONE;
    };
    std::vector<std::string_view> asked{"diff"};
    if (options.moved) {
      asked.push_back("whitespace");
    }
    GitAttributeValues values(repository, *settings, top, inIndex, std::move(asked), tree);
    for (size_t i = 0; i < names.size(); ++i) {
      if (values.resolve(watch_child_path(top, names[i]))) {
        const std::string_view state = values.state(0);
        const auto * const is = state.data();  // the address: `diff=set` names a driver git's config describes
        const bool unspecified =
          is == GIT_ATTRIBUTE_UNSPECIFIED.data() || (is == nullptr && !values.attributesUnknown());
        const bool set = is == GIT_ATTRIBUTE_SET.data();
        const bool unset = is == GIT_ATTRIBUTE_UNSET.data();
        // set, unset and unspecified name no driver, whatever one of their text says
        const auto named = is == nullptr || set || unset || unspecified ? drivers.end() : drivers.find(state);
        const Driver driver = named == drivers.end() ? Driver() : named->second;
        const Content binary = set                 ? Content::TEXT
          : unset                                  ? Content::BINARY
          : unspecified                            ? Content::AUTO
          : driver.told                            ? driver.binary
          : is != nullptr && settings->systemKnown ? Content::AUTO
                                                   : Content::UNKNOWN;
        if (binary != Content::UNKNOWN) {
          out[i] = {binary, driver.told, driver.algorithmTold, driver.algorithm, driver.rule};
        }
        if (options.moved) {
          const std::string_view space = values.state(1);
          const auto * const rule = space.data();
          const bool words = rule != nullptr && rule != GIT_ATTRIBUTE_SET.data() &&
            rule != GIT_ATTRIBUTE_UNSET.data() && rule != GIT_ATTRIBUTE_UNSPECIFIED.data();
          if (words) {
            out[i].tab = git_is_space_(space) ? git_tab_width_(space) : GIT_TAB_REFUSED;
          } else if (rule != nullptr || !values.attributesUnknown()) {
            out[i].tab = GIT_TAB_CONFIGURED;
          }
        }
      }
    }
    return out;
  }

  /** What a format that shows lines has of each record. */
  struct GitDiffShown {
    std::vector<std::vector<GitHunk>> hunks;  // of the hunks format
    std::vector<std::vector<GitPatchText>> patch;  // of a format with the patch, one after the other
    std::vector<GitPatchFacts> facts;  // of the records' formats
  };

  /** The lines each change written adds and removes, into its record, as git diff --numstat counts them; or, for a
   *  format that shows them, its hunks, the records' counts then -U0's, or its patch or what that tells, as git diff -p
   *  has them. */
  class GitDiffCounts : NonCopyable {
   public:
    /** A change to count, or (NONE) the first task: all of them. */
    struct Task {
      uint32_t item = GitDiffRecord::NONE;
    };

    /** `disk`: GitRenames'; `shown`: room for each record in what the format has. */
    GitDiffCounts(
      GitRepository & repository,
      GitRepositoryObjects & objects,
      const GitDiffOptions & options,
      const GitDiffConfig & config,
      GitDiffRecords & changes,
      const GitRenames::DiskReader & disk,
      GitDiffShown & shown
    ) :
      repository_(repository),
      objects_(objects),
      options_(options),
      config_(config),
      changes_(changes),
      disk_(disk),
      shown_(shown),
      shows_(git_diff_shows_(options.format)),
      patch_(git_diff_patches_(options.format)),
      data_(patch_ && options.binary) {}

    /** `listed`: the records written, in git's order. False where only git can tell: then some of them may be counted,
     *  others not. */
    bool run(const std::vector<uint32_t> & listed, ThreadPool * pool) {
      const std::vector<GitDiffRecord> & records = this->changes_.list;
      for (const uint32_t i : listed) {
        if (!uncounted_(records[i])) {
          this->items_.push_back({.record = i});
        }
      }
      if (this->items_.empty()) {
        return true;
      }
      const GitDiffConfig & config = this->config_;
      const auto converted = [](uint32_t mode) {
        return mode != 0 && mode != GIT_MODE_GITLINK;
      };
      if (config.unread && std::ranges::any_of(this->items_, [&](const Item & item) {
            return converted(records[item.record].fromMode) || converted(records[item.record].toMode);
          })) {
        return false;
      }
      if (!config.algorithm || !config.indentHeuristic) {
        return false;
      }
      if (this->shows_ && !this->patch_ && config.submodule == GitDiffSubmodule::DIFF) {
        for (const Item & item : this->items_) {
          if (gitlink_(records[item.record], false) || gitlink_(records[item.record], true)) {
            return false;  // git -p shows the diff inside it
          }
        }
      }
      std::vector<std::string> names;
      names.reserve(records.size());
      for (const GitDiffRecord & record : records) {
        names.emplace_back(this->changes_.nameOf(record));
      }
      const std::shared_ptr<const GitSettings> settings =
        git_diff_settings_(this->repository_, this->options_.side, this->options_.status);
      this->drivers_ = git_diff_drivers_(this->repository_, settings, this->objects_, this->options_, names);
      // git takes the algorithm of the old path's driver, then keeps it for every file after
      GitLineRules rules{.algorithm = *config.algorithm, .indents = *config.indentHeuristic};
      auto item = this->items_.begin();
      for (const uint32_t i : listed) {
        const bool uncounted = uncounted_(records[i]);
        if (!uncounted || !this->shows_) {  // git -p asks no driver of an unmerged one
          const uint32_t source = records[i].source;
          const GitDiffDriver & driver = this->drivers_[source == GitDiffRecord::NONE ? i : source];
          if (!driver.algorithmTold) {
            return false;
          }
          rules.algorithm = this->options_.algorithm.value_or(driver.algorithm.value_or(rules.algorithm));
        }
        if (!uncounted) {
          (item++)->rules = rules;
        }
      }
      for (Item & item : this->items_) {
        if (!this->weigh_(item)) {
          return false;
        }
      }
      GitObjectStore * const store = this->objects_.store.get();
      if (this->patch_) {
        store->plain();  // for real() of any thread
      }
      if (pool != nullptr && this->items_.size() > 1 && store->packSet() != nullptr && store->plain()) {
        this->packs_ = store->packSet();
        this->bases_ = store->bases();
        this->bases_->share();
      }
      std::ranges::sort(this->items_, {}, &Item::weight);  // the largest last, which a crew takes first
      uint64_t weight = 0;
      for (const Item & item : this->items_) {
        weight += item.weight;
      }
      this->tight_ = pool != nullptr && weight > this->room_;
      this->last_ = static_cast<uint32_t>(this->items_.size());
      if (pool == nullptr) {
        for (uint32_t i = static_cast<uint32_t>(this->items_.size()); i-- > 0;) {
          this->visit({.item = i}, 0);
        }
      } else {
        ThreadPool::long_task();
        this->crew_ = new Crew(*pool, *this);  // gone with its last thread
        this->crew_->run({Task{}});
      }
      return !this->failed_.load(std::memory_order_relaxed);
    }

    /** The crew's. */
    void visit(const Task & task, int thread) noexcept {
      const GitDamageScope scope(this->damage_);  // a helper thread's reads report to the call
      if (task.item == GitDiffRecord::NONE) {
        std::vector<Task> tasks(this->items_.size());
        for (uint32_t i = 0; i < tasks.size(); ++i) {
          tasks[i].item = i;
        }
        this->crew_->push(tasks);
      } else {
        Item & item = this->items_[this->tight_ ? this->take_() : task.item];
        // asked after the wait: nothing is counted once one failed
        if (!this->failed_.load(std::memory_order_relaxed) && !this->count_(item, thread)) {
          this->failed_.store(true, std::memory_order_relaxed);
        }
        if (this->tight_ && !this->small_(item)) {
          this->leave_(item, thread);
        }
      }
    }

   private:
    using Content = GitRenames::Content;
    using Crew = WalkCrew<GitDiffCounts, Task, 5>;

    /** git counts nothing of an unmerged one: 0 and 0. */
    static bool uncounted_(const GitDiffRecord & record) noexcept { return record.status == 'U' || record.unread; }
    static constexpr std::string_view SUBMODULE = "Subproject commit ";  // git's text of one, before the id

    struct Item {
      uint32_t record;
      GitLineRules rules;
      uint64_t weight = 0;  // both sides' bytes
      GitSizedObject from;  // as far as finding its size read it, while within GIT_LIMIT_DIFF_HELD
      GitSizedObject to;
    };

    bool small_(const Item & item) const noexcept { return item.weight <= this->room_ / 16; }

    /** Where not all have room at once, the change a thread counts next: the largest left, if it is small, has room or
     *  no other that is not small is counted; else the smallest, if it is small. Waits where there is neither. */
    uint32_t take_() {
      std::unique_lock lock(this->places_);
      for (;;) {
        const Item & largest = this->items_[this->last_ - 1];
        const bool small = this->small_(largest);
        if (small || this->taken_ == 0 || this->taken_ + largest.weight <= this->room_) {
          this->taken_ += small ? 0 : largest.weight;
          return --this->last_;
        }
        if (this->small_(this->items_[this->first_])) {
          return this->first_++;
        }
        this->left_.wait(lock);
      }
    }

    /** Gives back `item`'s room, and first the memory `thread` counted its lines in, which takes more than it. */
    void leave_(const Item & item, int thread) {
      std::destroy_at(&this->lines_[thread]);
      std::construct_at(&this->lines_[thread]);
      std::destroy_at(&this->printers_[thread]);
      std::construct_at(&this->printers_[thread]);
      {
        const std::scoped_lock lock(this->places_);
        this->taken_ -= item.weight;
      }
      this->left_.notify_all();
    }

    /** Whether the side's bytes come from an object. */
    static bool stored_(const GitDiffRecord & record, bool to) noexcept {
      const uint32_t mode = to ? record.toMode : record.fromMode;
      return mode != 0 && (mode >> 12) != GIT_MODE_TYPE_GITLINK && !(to && record.disk);
    }

    /** Whether the side is a submodule's commit. */
    static bool gitlink_(const GitDiffRecord & record, bool to) noexcept {
      return ((to ? record.toMode : record.fromMode) >> 12) == GIT_MODE_TYPE_GITLINK;
    }

    /** The side's bytes where git reads them from the work tree in place of its blob (own), or (`sizeOnly`) as far as
     *  finding the object's size reads them; false where they do not read. */
    bool readStored_(
      const GitDiffRecord & record, bool to, GitSizedObject & object, bool sizeOnly, GitObjectReader * reader = nullptr
    ) {
      if (to ? record.toOwn : record.fromOwn) {
        const uint32_t source = record.source;
        const GitDiffRecord & named = to || source == GitDiffRecord::NONE ? record : this->changes_.list[source];
        const GitOwnRead got = git_diff_read_own_(this->changes_, this->changes_.nameOf(named), sizeOnly, object);
        if (got == GitOwnRead::HASHES && sizeOnly) {  // weighing is ours: as its blob, its bytes left to fail at
          const bool sized = this->readObject_(record, to, object, true);
          object.drop();
          return sized;
        }
        if (got != GitOwnRead::MOVED) {
          return got == GitOwnRead::READ;
        }
      }
      return this->readObject_(record, to, object, sizeOnly, reader);
    }

    /** readStored_ of the side's object, by `reader` where given and it can: what it cannot read (one that is loose, in
     *  a pack listed since, large, damaged) the store does, and tells of. */
    bool readObject_(
      const GitDiffRecord & record, bool to, GitSizedObject & object, bool sizeOnly, GitObjectReader * reader = nullptr
    ) {
      GitObjectStore & store = *this->objects_.store;
      const uint8_t * const oid = to ? record.to : record.from;
      if (reader != nullptr && reader->read(*this->packs_, oid, object)) {
        return true;
      }
      const std::scoped_lock lock(this->store_);
      if (sizeOnly ? store.readSize(oid, object) : store.read(oid, object)) [[likely]] {
        return true;
      }
      store.lost(oid, false);
      return false;
    }

    /** Whether git hashes the side's file first where it reads it in place of the blob, failing there. */
    bool unhashable_(const GitDiffRecord & record, bool to) const {
      if (!(to ? record.toOwn : record.fromOwn) || this->changes_.unhashable.empty()) {
        return false;
      }
      const GitDiffRecord & named =
        to || record.source == GitDiffRecord::NONE ? record : this->changes_.list[record.source];
      return this->changes_.unhashable.contains(std::string(this->changes_.nameOf(named)));
    }

    /** `item`'s weight, finding the size of each side an object holds. */
    bool weigh_(Item & item) {
      const GitDiffRecord & record = this->changes_.list[item.record];
      for (const bool to : {false, true}) {
        GitSizedObject & object = to ? item.to : item.from;
        if (stored_(record, to)) {
          if (!this->readStored_(record, to, object, true)) {
            return false;
          }
          item.weight += object.size;
          // Read whole as small, or its delta: kept while all sizes stay within the limit (each held in at most
          // twice its size where the store's exact copy could be made)
          if (this->held_ + object.held() > git_limit_(GIT_LIMIT_DIFF_HELD)) {
            object.drop();
          } else {
            this->held_ += object.held();
          }
        }
      }
      item.weight += record.disk ? record.size : 0;
      return true;
    }

    /** A side's text into `text`, held by `object` or by `line` (a submodule's); false where only git can tell. */
    bool read_(
      const GitDiffRecord & record,
      bool to,
      GitSizedObject & object,
      std::string & line,
      std::string_view & text,
      GitObjectReader * reader
    ) {
      const uint32_t mode = to ? record.toMode : record.fromMode;
      if (mode == 0) {
        return true;
      }
      if (gitlink_(record, to) && !(to && record.disk)) {
        line = SUBMODULE;
        git_append_hex_(line, to ? record.to : record.from, this->objects_.oidSize);
        line += '\n';
        text = line;
        return true;
      }
      if (!object.bytes) {
        if (to && record.disk) {
          if (!this->disk_(record, true, object)) {
            return false;
          }
        } else if (!this->readStored_(record, to, object, false, reader)) {
          return false;
        }
      }
      text = object.text();
      return true;  // whatever its type, as git reads it
    }

    /** Whether the side, an object past GIT_LIMIT_START not held, is binary to git by the bytes it looks at first
     *  (buffer_is_binary): then those alone are read, never the whole. */
    bool binaryByStart_(const GitDiffRecord & record, bool to, Content content, const GitObject & object) {
      if (
        content != Content::AUTO || object.bytes || object.size <= git_limit_(GIT_LIMIT_START) ||
        !stored_(record, to) || (to ? record.toOwn : record.fromOwn)
      ) {
        return false;
      }
      GitObject start;
      {
        const std::scoped_lock lock(this->store_);
        if (!this->objects_.store->readStart(to ? record.to : record.from, GitLineDiff::LOOKED_AT, start)) {
          return false;
        }
      }
      const size_t looked = std::min(start.size, GitLineDiff::LOOKED_AT);
      return GitLineDiff::isBinary({reinterpret_cast<const char *>(start.bytes.get()), looked}, {});
    }

    /** What git tells a side by: its bytes, or what it knows before it reads them. */
    enum class Judged : uint8_t { READ, BINARY, FAILS };

    /** How git tells whether a side of `record` is binary: by what its path's `diff` attribute makes of it, else, where
     *  it has not read it yet (`known`), by its size, `size` for one of an object. */
    Judged judge_(const GitDiffRecord & record, bool to, Content content, bool known, uint64_t size) const noexcept {
      if (content != Content::AUTO) {
        return content == Content::BINARY ? Judged::BINARY : Judged::READ;
      }
      const uint64_t seen = to && record.seen != GitDiffRecord::STORED ? record.seen : size;
      if ((to ? record.toMode : record.fromMode) == 0 || known || gitlink_(record, to) || (to && record.seen == 0)) {
        return Judged::READ;
      }
      return !this->config_.bigFile ? Judged::FAILS : seen > *this->config_.bigFile ? Judged::BINARY : Judged::READ;
    }

    /** The thread's own reader, within GIT_LIMIT_THREAD_OBJECT; null where the store reads all. */
    GitObjectReader * readerOf_(int thread) {
      if (this->packs_ == nullptr) {
        return nullptr;
      }
      std::optional<GitObjectReader> & reader = this->readers_[thread];
      if (!reader) {
        reader.emplace(this->objects_.oidSize, this->bases_, git_size_limit_(GIT_LIMIT_THREAD_OBJECT));
      }
      return &*reader;
    }

    bool count_(Item & item, int thread) {
      GitDiffRecord & record = this->changes_.list[item.record];
      const uint32_t old = record.source == GitDiffRecord::NONE ? item.record : record.source;
      // git loads a diff driver only for a regular file: a link or a submodule is binary by its content alone
      const auto content = [this](uint32_t of, uint32_t mode) {
        return (mode & 0170000U) == 0100000U ? this->drivers_[of].binary : Content::AUTO;
      };
      const Content fromContent = content(old, record.fromMode);
      const Content toContent = content(item.record, record.toMode);
      if (fromContent == Content::UNKNOWN || toContent == Content::UNKNOWN) {
        return false;
      }
      // git --binary reads both sides of a pair of two ids before it judges them (fill_metainfo), as is each half of a
      // T: a side and no file
      const bool whole =
        this->data_ && (record.status == 'T' || std::memcmp(record.from, record.to, this->objects_.oidSize) != 0);
      // a source's content is known to all renamed from it
      const bool fromKnown = whole || this->changes_.list[old].fromKnown;
      const Judged fromJudged = this->judge_(record, false, fromContent, fromKnown, item.from.size);
      const Judged toJudged = this->judge_(record, true, toContent, whole || record.toKnown, item.to.size);
      GitObjectReader * const reader = this->readerOf_(thread);
      std::string fromLine;
      std::string toLine;
      std::string_view from;
      std::string_view to;
      const bool fromStart =
        !whole && fromJudged == Judged::READ && this->binaryByStart_(record, false, fromContent, item.from);
      if (
        fromJudged == Judged::FAILS ||
        (fromJudged == Judged::READ && !fromStart && !this->read_(record, false, item.from, fromLine, from, reader))
      ) {
        return false;
      }
      // git -p shows a file that became another kind deleted, and the new one added, each alone; else it judges the
      // new side only where the old one is not binary
      const bool apart = this->shows_ && record.status == 'T';
      const auto binary = [](Judged judged, Content content, std::string_view text) {
        return judged == Judged::BINARY || (content == Content::AUTO && GitLineDiff::isBinary(text, {}));
      };
      const bool fromBinary = fromStart || binary(fromJudged, fromContent, from);
      const bool toJudgedToo = apart || !fromBinary;
      const bool toStart =
        !whole && toJudgedToo && toJudged == Judged::READ && this->binaryByStart_(record, true, toContent, item.to);
      if (
        toJudgedToo &&
        (toJudged == Judged::FAILS ||
         (toJudged == Judged::READ && !toStart && !this->read_(record, true, item.to, toLine, to, reader)))
      ) {
        return false;
      }
      const bool inside = gitlink_(record, true) && gitlink_(record, false) && from == to;  // a submodule's changes
      if (inside && record.disk && !this->shows_) {
        record.alike = true;  // checked out at the old commit: git --numstat leaves it out, dirty or not
        return true;
      }
      if (record.toDirty && toJudgedToo && gitlink_(record, true)) {  // git's text of it ends in -dirty
        std::string dirty(to.substr(0, to.size() - 1));
        toLine = std::move(dirty.append("-dirty\n"));
        to = toLine;
      }
      const bool toBinary = toJudgedToo && (toStart || binary(toJudged, toContent, to));
      record.binary = fromBinary || toBinary;
      // the sides git -p heads no hunk of: binary, or a submodule whose commits it lists
      const bool commits = this->shows_ && this->config_.submodule == GitDiffSubmodule::LOG;
      const bool fromHeadless = fromBinary || (commits && gitlink_(record, false));
      const bool toHeadless = toBinary || (commits && gitlink_(record, true));
      // git --numstat takes one id for one content, replaced or not, but reads a file on disk
      const bool same = !this->shows_ && !record.unnamed && !record.disk && record.fromMode != 0 &&
        record.toMode != 0 && std::memcmp(record.from, record.to, this->objects_.oidSize) == 0;
      // git reads a binary pair's sides: --numstat their sizes where it has two ids, -p their bytes where one is no
      // regular file (one judged by its bytes failed before, at the threshold); one it hashes first fails there
      const auto regular = [](uint32_t mode) {
        return (mode & 0170000U) == 0100000U;
      };
      const bool sized = !this->shows_ ? !same : !regular(record.fromMode) || !regular(record.toMode);
      if (record.binary && sized && (this->unhashable_(record, false) || this->unhashable_(record, true))) {
        return false;
      }
      if (
        whole && record.binary &&
        ((from.empty() && !this->read_(record, false, item.from, fromLine, from, reader)) ||
         (to.empty() && !this->read_(record, true, item.to, toLine, to, reader)))
      ) {
        return false;
      }
      if (this->patch_) {
        const bool told = this->print_(item, thread, from, to, fromBinary, toBinary);
        item.from = GitSizedObject();
        item.to = GitSizedObject();
        return told;
      }
      GitLineDiff & lines = this->lines_[thread];
      if (apart) {
        std::vector<GitHunk> & hunks = this->shown_.hunks[item.record];
        for (const bool added : {false, true}) {
          if (!(added ? toHeadless : fromHeadless)) {
            const std::string_view gone = added ? std::string_view() : from;
            if (!lines.run(gone, added ? to : std::string_view(), GitLinesFor::HUNKS, item.rules)) {
              return false;
            }
            hunks.insert(hunks.end(), lines.hunks.begin(), lines.hunks.end());
          }
        }
      } else {
        const GitLinesFor what = this->shows_ ? GitLinesFor::HUNKS : GitLinesFor::COUNTS;
        if (!record.binary && !same && !lines.run(from, to, what, item.rules)) {
          return false;
        }
        if (this->shows_ && !fromHeadless && !toHeadless) {
          this->shown_.hunks[item.record] = lines.hunks;
        }
      }
      record.alike = !record.binary && !same && record.status == 'M' && record.fromMode == record.toMode &&
        lines.added + lines.removed == 0;
      record.added = record.binary || same ? 0 : lines.added;
      record.removed = record.binary || same ? 0 : lines.removed;
      item.from = GitSizedObject();
      item.to = GitSizedObject();
      return true;
    }

    /** The patch of `item`, or what it tells, of the texts `from` and `to`, each submodule's commit in it
     * whatever diff.submodule says. */
    bool print_(
      const Item & item, int thread, std::string_view from, std::string_view to, bool fromBinary, bool toBinary
    ) {
      const uint32_t at = item.record;
      const GitDiffRecord & record = this->changes_.list[at];
      const size_t oidSize = this->objects_.oidSize;
      const uint32_t source = record.source == GitDiffRecord::NONE ? at : record.source;
      GitPatchSide old{
        .name = this->changes_.nameOf(this->changes_.list[source]), .mode = record.fromMode, .text = from
      };
      GitPatchSide now{.name = this->changes_.nameOf(record), .mode = record.toMode, .text = to};
      git_append_hex_(old.id, record.from, oidSize);
      if (gitlink_(record, true) && record.disk) {
        now.id = to.substr(SUBMODULE.size(), oidSize * 2);  // the commit checked out: record.to is what --raw shows
      } else {
        git_append_hex_(now.id, record.to, oidSize);
      }
      const auto ruleOf = [&](uint32_t of, uint32_t mode) -> GitHeadingRule {
        return (mode & 0170000U) == 0100000U ? this->drivers_[of].rule : nullptr;
      };
      GitHeadingRule rule = ruleOf(source, record.fromMode);  // git asks the new name where the old one has none
      rule = rule != nullptr ? rule : ruleOf(at, record.toMode);
      if (this->options_.moved) {
        const uint8_t tab = this->drivers_[at].tab;  // the new name's, for the old side too
        if (tab == GIT_TAB_REFUSED) {
          return false;
        }
        this->shown_.facts[at].moved.tab = tab == GIT_TAB_CONFIGURED ? this->config_.tab : tab;
      }
      const auto print = [&](const GitPatchSide & a, const GitPatchSide & b, bool binary) {
        return this->printers_[thread].print(
          a,
          b,
          this->options_.prefixes,
          record.score * 100 / GIT_SCORE_MAX,
          !binary         ? GitPatchAs::LINES
            : this->data_ ? GitPatchAs::DATA
                          : GitPatchAs::BINARY,
          this->lines_[thread],
          item.rules,
          this->options_.context,
          rule,
          this->shown_.patch.empty() ? nullptr : &this->shown_.patch[at].emplace_back(),
          this->shown_.facts.empty() ? nullptr : &this->shown_.facts[at]
        );
      };
      // An empty file is alike no file, though an attribute calls it binary
      const bool apart = record.status == 'T';
      const bool oldBinary = fromBinary && !((apart || now.mode == 0) && git_is_empty_blob_(record.from, oidSize));
      const bool nowBinary = toBinary && !((apart || old.mode == 0) && git_is_empty_blob_(record.to, oidSize));
      const GitObjectStore & store = *this->objects_.store;
      if ((oldBinary || nowBinary) && (store.real(record.from) != record.from || store.real(record.to) != record.to)) {
        return false;  // what replaces a side may equal the other: git then shows nothing
      }
      if (!apart) {
        return print(old, now, oldBinary || nowBinary);
      }
      const GitPatchSide none{.name = now.name, .id = std::string(oidSize * 2, '0')};
      return print(old, none, oldBinary) && print(none, now, nowBinary);
    }

    uint64_t held_ = 0;  // the sizes of the bytes items keep, weigh_'s
    GitRepository & repository_;
    GitRepositoryObjects & objects_;
    const GitDiffOptions & options_;
    const GitDiffConfig & config_;
    GitDiffRecords & changes_;
    const GitRenames::DiskReader & disk_;
    GitDiffShown & shown_;
    const bool shows_;  // git_diff_shows_ the format
    const bool patch_;  // git_diff_patches_ the format
    const bool data_;  // and has the data of a binary file
    std::vector<Item> items_;
    std::vector<GitDiffDriver> drivers_;  // of each record's name
    std::mutex store_;  // the object store's reads, one at a time
    std::shared_ptr<const GitPackSet> packs_;  // what each thread reads by itself; null: the store reads all
    std::shared_ptr<GitPackBases> bases_;  // of packs_
    std::array<std::optional<GitObjectReader>, Crew::THREADS> readers_;  // a thread's
    std::array<GitLineDiff, Crew::THREADS> lines_;  // a thread's
    std::array<GitPatchPrinter, Crew::THREADS> printers_;  // a thread's
    Crew * crew_ = nullptr;
    const uint64_t room_ = git_limit_(GIT_LIMIT_DIFF_ROOM);
    bool tight_ = false;  // the changes weigh more than room_, and take_ says which is next
    std::mutex places_;  // all below to left_
    uint32_t first_ = 0;  // items_[first_, last_) are not taken
    uint32_t last_ = 0;
    uint64_t taken_ = 0;  // the weights counted now, of those not small
    std::condition_variable left_;
    GitDamage * const damage_ = git_damage_;  // the call's, from the thread that made it
    std::atomic<bool> failed_{false};
  };

  /** Reads the patterns of the order file at `path` into `config`, or marks it unread where git fails to read it. */
  inline void git_diff_order_(const std::string & path, GitDiffConfig & config) {
    std::string text;
    const GitFileRead got = git_read_(path, text);
    config.orderUnread = got != GitFileRead::READ && !git_null_device_(got, path);
    std::vector<std::string> & order = config.order;
    // a line each, but an empty one and one starting with '#'
    for (size_t at = 0; at < text.size();) {
      const size_t end = std::min(text.find('\n', at), text.size());
      if (end > at && text[at] != '#') {
        std::string & pattern = order.emplace_back();
        if (!IgnorePattern::normalize(std::string_view(text).substr(at, end - at), pattern, false)) {
          pattern.clear();  // matches nothing, as in git
        }
      }
      at = end + 1;
    }
  }

  /** The config git diff of `side` reads; nullopt where git fails at an entry (a value it refuses, an `:(optional)`
   *  path whose stat fails) or only git can tell (`~`, `%(prefix)/`). */
  inline std::optional<GitDiffConfig> git_diff_config_(GitRepository & repository, const GitDiffOptions & options) {
    const GitDiffSide side = options.side;
    const std::shared_ptr<const GitSettings> settings = git_diff_settings_(repository, side, false);
    if (settings == nullptr || (options.moved && settings->entries.refusals.untold(GitDecides::TABS))) {
      return std::nullopt;
    }
    GitDiffConfig config{.bigFile = settings->config.bigFileThreshold, .maxTreeDepth = settings->config.maxTreeDepth};
    std::optional<GitLineAlgorithm> algorithm = GitLineAlgorithm::MYERS;
    const std::string & folder = git_diff_folder_(*settings, side, false);
    GitOrderFile order;
    for (const auto & [key, value] : settings->entries.list) {
      if (key == "diff.algorithm") {
        algorithm = value ? git_line_algorithm_(*value) : std::nullopt;
      } else if (key == "core.whitespace") {
        config.tab = git_tab_width_(value.value_or(std::string()));
      } else if (key == "diff.autorefreshindex") {
        config.refreshes = git_config_truth_(value).value_or(false);
      } else if (key == "diff.indentheuristic") {
        config.indentHeuristic = git_config_truth_(value);
      } else if (key == "diff.orderfile") {
        order.take(value, folder);
        if (order.fails) {
          return std::nullopt;
        }
      } else if (key == "diff.submodule" && value) {
        if (*value == "short") {
          config.submodule = GitDiffSubmodule::SHORT;
        } else if (*value == "log") {
          config.submodule = GitDiffSubmodule::LOG;
        } else if (*value == "diff") {
          config.submodule = GitDiffSubmodule::DIFF;
        }  // another: git warns and keeps the last
      }
      // between revisions it converts none
      config.unread = config.unread || (side != GitDiffSide::REVISION && git_filter_refused_(key, value));
    }
    // None has nothing counted: git dies on a value it does not know, whatever is asked for, and the system's file may
    // set more than the algorithm
    config.algorithm = settings->systemKnown && algorithm && options.algorithm ? options.algorithm
      : settings->systemKnown                                                  ? algorithm
                                                                               : std::nullopt;
    if (order.path) {
      git_diff_order_(*order.path, config);
    }
    return config;
  }

  /** Where git's diff.orderFile puts `name`: the first pattern it or a folder above it matches, a `*` crossing `/`;
   *  after them all where none does. */
  inline size_t git_diff_rank_(const std::vector<std::string> & order, std::string_view name) {
    std::string path;
    for (size_t i = 0; i < order.size(); ++i) {
      path.assign(name);
      for (;;) {
        if (::wildmatch(order[i].c_str(), path.c_str(), 0) == WM_MATCH) {
          return i;
        }
        const size_t slash = path.rfind('/');
        if (slash == std::string::npos) {
          break;
        }
        path.resize(slash);
      }
    }
    return order.size();
  }

  /** Marks the sides of `changes` git reads from the work tree's file in place of their blob (reuse_worktree_file):
   *  of the index entry's id, its stat standing and no conversion to make, the file named from the folder git is in
   *  (git diff --cached started outside the top lstat()s it there); false where only git can tell. */
  inline bool git_diff_own_(
    GitRepository & repository, GitRepositoryObjects & objects, const GitDiffOptions & options, GitDiffRecords & changes
  ) {
    if (options.side == GitDiffSide::REVISION) {
      return true;  // git reads no index
    }
    std::shared_ptr<const GitSettings> whole;
    std::optional<GitIndexObjects> copies;
    std::optional<GitFilterPrograms> programs;
    std::optional<GitEntryJudge> judge;
    for (GitDiffRecord & record : changes.list) {
      const std::string_view name = changes.nameOf(record);
      const GitIndexTable::Entry * entry = nullptr;
      const auto mark = [&](uint32_t mode, const uint8_t * oid, bool & own) {
        if ((mode & 0170000U) != 0100000U) {
          return true;
        }
        if (entry == nullptr) {
          entry = objects.index.fileOf(std::string(name));
        }
        if (
          entry == nullptr || (entry->mode & 0170000U) != 0100000U || std::memcmp(entry->oid, oid, objects.oidSize) != 0
        ) {
          return true;
        }
        if (!judge) {  // made for the first side that may stand
          whole = git_diff_settings_(repository, options.side, options.status);
          if (whole == nullptr) {
            return false;
          }
          const GitSettings & settings = *whole;
          changes.ownFolder = git_diff_folder_(settings, options.side, options.status);
          copies.emplace(objects);
          const auto inIndex = [&objects, &copies](const std::string & path, std::string & text) {
            return copies->copy(objects.index.copyOf(path), path, text);
          };
          programs.emplace(repository, settings, true);
          judge.emplace(
            repository,
            settings,
            changes.ownFolder,
            objects.index.stamp(),
            inIndex,
            *programs,
            *copies,
            GitEntryJudge::As::INDEX
          );
        }
        const std::optional<bool> stands =
          judge->stands(std::string(name), objects.index.fields(*entry), options.refreshed);
        if (stands) {
          own = *stands;
          if (own && judge->unhashable) {
            changes.unhashable.emplace(name);
          } else if (own) {
            changes.stood.try_emplace(std::string(name), git_stamp_(watch_child_path(changes.ownFolder, name), false));
          }
          return true;
        }
        // Only git tells whether it reads the file: alike where the file's bytes are what the blob reads, no
        // replacement in between, but where git would hash it first and fail there
        if (judge->unhashable || objects.store->real(oid) != oid) {
          return false;
        }
        const std::string path = watch_child_path(changes.ownFolder, name);
        const GitFileStamp stamp = git_stamp_(path, false);
        uint8_t id[GIT_OID_MAX];
        return stamp.present &&
          git_status_blob_id_(path, false, stamp.size, objects.oidSize == 32, false, id) == GIT_BLOB_READ &&
          std::memcmp(id, oid, objects.oidSize) == 0;
      };
      if (!mark(record.fromMode, record.from, record.fromOwn)) {
        return false;
      }
      if (!record.disk && !mark(record.toMode, record.to, record.toOwn)) {
        return false;
      }
    }
    return true;
  }

  /** Marks the renames among `changes`, all there are, where the options ask; false where only git can tell. `disk`:
   *  GitRenames', as `unread`. */
  inline bool git_diff_renames_(
    GitRepository & repository,
    GitRepositoryObjects & objects,
    const GitDiffOptions & options,
    bool unread,
    GitDiffRecords & changes,
    const GitRenames::DiskReader & disk
  ) {
    const auto contents = [&](const std::vector<std::string> & names) {
      std::vector<GitRenames::Content> out;
      out.reserve(names.size());
      const std::shared_ptr<const GitSettings> settings = git_diff_settings_(repository, options.side, options.status);
      for (const GitDiffDriver & driver : git_diff_drivers_(repository, settings, objects, options, names)) {
        out.push_back(driver.binary);
      }
      return out;
    };
    GitObjectStore & store = *objects.store;
    const auto own = [&changes, &store](std::string_view name, const uint8_t * oid, bool sizeOnly, GitObject & blob) {
      const GitOwnRead got = git_diff_read_own_(changes, name, sizeOnly, blob);
      if (got != GitOwnRead::MOVED) {
        return got == GitOwnRead::READ;
      }
      if (sizeOnly ? store.readSize(oid, blob) : store.read(oid, blob)) [[likely]] {
        return true;
      }
      store.lost(oid, false);
      return false;
    };
    return !GitRenames::pairs(changes, options.detect) ||
      (git_diff_own_(repository, objects, options, changes) &&
       GitRenames(
         *objects.store,
         changes,
         options.detect,
         options.renameLimit,
         repository.env.sameName,
         unread,
         contents,
         disk,
         own
       )
         .run());
  }

  /** git diff -p's line of an unmerged file, before its name, which is never quoted, and a LF. */
  inline constexpr std::string_view GIT_UNMERGED = "* Unmerged path ";

  /** The `patch` of the changes `listed` into `out`, in that order, each piece freed as it is read: room reserved
   *  takes memory only where it is written, so they are not held twice. False where there is no memory. */
  inline bool git_diff_join_(
    const GitDiffRecords & changes,
    std::span<const uint32_t> listed,
    std::vector<std::vector<GitPatchText>> & patch,
    std::string & out
  ) {
    uint64_t size = 0;
    for (const uint32_t i : listed) {
      size += changes.list[i].status == 'U' ? GIT_UNMERGED.size() + changes.list[i].nameSize + 1 : 0;
      for (const GitPatchText & text : patch[i]) {
        size += text.size;
      }
    }
    // Asked of malloc first, which tells that there is no room where a string ends the process
    if (size >= out.max_size() || !git_new_bytes_(static_cast<size_t>(size))) {
      return false;
    }
    out.reserve(static_cast<size_t>(size));
    for (const uint32_t i : listed) {
      if (changes.list[i].status == 'U') {
        out.append(GIT_UNMERGED).append(changes.nameOf(changes.list[i])).append("\n");
      }
      for (GitPatchText & text : patch[i]) {
        if (text.size != 0) {
          text.moveTo(out);
        }
      }
    }
    return true;
  }

  /** git diff's answer. */
  struct GitDiffAnswer {
    std::string bytes;  // what the format prints; of the records' formats the patch
    // Of the records' formats, for each file: its status, both modes, what is marked of it (1 binary, 2 untracked, 4
    // unread, added up), the patch's bytes past its last hunk, how many hunks it has, then their numbers
    // (GitPatchFacts)
    std::vector<uint32_t> numbers;
    std::string names;  // two a file, the old one's empty where it has the same, each ended by a NUL
    std::string headings;  // GitPatchFacts', of every hunk
    // Of each hunk, where moved lines are asked for: how many spans of them the old side and the new one have, then
    // each one's first line and how many it holds
    std::vector<uint32_t> moved;
    std::string nested;  // with GitDiffOptions' apart: the untracked repositories, each name ended by `/` and a NUL
    bool text = false;  // of the formats with the patch: bytes is one
  };

  /** What the `facts` of the changes `listed` tell into `out`, in that order, a file git writes nothing of left out. */
  inline void git_diff_tell_(
    const GitDiffRecords & changes,
    std::span<const uint32_t> listed,
    const std::vector<GitPatchFacts> & facts,
    GitDiffAnswer & out
  ) {
    for (const uint32_t i : listed) {
      const GitDiffRecord & record = changes.list[i];
      const GitPatchFacts & of = facts[i];
      const bool unmerged = record.status == 'U';
      if (!of.shown && !unmerged && !record.unread) {
        continue;
      }
      const size_t after = unmerged ? GIT_UNMERGED.size() + record.nameSize + 1 : of.after;
      out.numbers.insert(
        out.numbers.end(),
        {static_cast<uint8_t>(record.status),
         record.fromMode,
         record.toMode,
         (record.binary ? 1U : 0U) | (record.untracked ? 2U : 0U) | (record.unread ? 4U : 0U),
         static_cast<uint32_t>(after),
         of.hunks}
      );
      out.numbers.insert(out.numbers.end(), of.numbers.begin(), of.numbers.end());
      out.names.append(changes.nameOf(record)) += '\0';
      if (record.source != GitDiffRecord::NONE) {
        out.names.append(changes.nameOf(changes.list[record.source]));
      }
      out.names += '\0';
      out.headings += of.headings;
      out.text = out.text && !of.untold;
    }
  }

  /** Which lines of the changes `listed` were moved, among them all, into `out`; false where only git can tell. */
  inline bool git_diff_moved_(
    std::span<const uint32_t> listed, std::vector<GitPatchFacts> & facts, std::vector<uint32_t> & out
  ) {
    const auto all = [&](GitMovedSide GitMovedLines::* of) {
      size_t size = 0;
      for (const uint32_t i : listed) {
        size += (facts[i].moved.*of).size();
      }
      GitMovedSide side;
      for (const uint32_t i : listed) {
        side.take(facts[i].moved.*of, size);
      }
      return side;
    };
    GitMovedSide removed = all(&GitMovedLines::removed);
    GitMovedSide added = all(&GitMovedLines::added);
    if (!removed.match(added)) {
      return false;
    }
    size_t removedAt = 0;
    size_t addedAt = 0;
    for (const uint32_t i : listed) {
      const std::vector<uint32_t> & numbers = facts[i].numbers;
      for (size_t at = 0; at < numbers.size();) {
        const uint32_t changes = numbers[at + 7];
        const size_t counts = out.size();
        out.insert(out.end(), {0, 0});
        const auto tell = [&](const GitMovedSide & side, size_t from, size_t range, size_t count) {
          return side.spans(from, numbers[range + 1], [&](uint32_t first, uint32_t lines) {
            out.insert(out.end(), {numbers[range] + first, lines});
            ++out[count];
          });
        };
        for (uint32_t change = 0; change < changes; ++change) {
          removedAt = tell(removed, removedAt, at + 8 + size_t{change} * 4, counts);
        }
        for (uint32_t change = 0; change < changes; ++change) {
          addedAt = tell(added, addedAt, at + 10 + size_t{change} * 4, counts + 1);
        }
        at += 8 + size_t{changes} * 4;
      }
    }
    return true;
  }

  /** Reads the files of changes, in git's order of writing them, before their lines are counted; false where only git
   *  can tell. */
  using GitDiffCounted = std::function<bool(std::span<const uint32_t>)>;

  /** Writes `changes`, all there are, into `out`, those that are renames as such where the options ask, the lines
   *  counted where the format has them (on `pool`, null: on this thread); false where only git can tell. `disk`:
   *  GitRenames'; `counted`, null: nothing to read. */
  inline bool git_diff_write_(
    GitRepository & repository,
    GitRepositoryObjects & objects,
    const GitDiffOptions & options,
    const GitDiffConfig & config,
    GitDiffRecords & changes,
    const GitRenames::DiskReader & disk,
    const GitDiffCounted & counted,
    ThreadPool * pool,
    GitDiffAnswer & out
  ) {
    out.text = options.format == GIT_DIFF_PATCH || options.format == GIT_DIFF_RECORDS_PATCH;
    const bool paired = GitRenames::pairs(changes, options.detect);
    if (!git_diff_renames_(repository, objects, options, config.unread, changes, disk)) {
      return false;
    }
    if (paired && std::ranges::any_of(changes.list, [](const GitDiffRecord & r) {
          return r.status == 'U' && r.source != GitDiffRecord::NONE;
        })) {
      return false;  // git tells an unmerged file that pairs with a deleted one by the other's name
    }
    if (config.orderUnread && std::ranges::any_of(changes.list, [](const GitDiffRecord & r) {
          return !r.moved;
        })) {
      return false;  // git fails reading the order file, before it filters
    }
    if (!GitDiffWriter::writesAny(options.filter, changes)) {
      return true;  // nothing written, nothing counted
    }
    std::vector<uint32_t> listed;  // in git's order: diff.orderFile's, then the names'
    for (uint32_t i = 0; i < changes.list.size(); ++i) {
      if (!changes.list[i].moved && GitDiffWriter::writes(options.filter, changes.list[i].status)) {
        listed.push_back(i);
      }
    }
    if (!config.order.empty()) {
      std::vector<size_t> ranks(changes.list.size());
      for (const uint32_t i : listed) {
        ranks[i] = git_diff_rank_(config.order, changes.nameOf(changes.list[i]));
      }
      std::ranges::stable_sort(listed, {}, [&](uint32_t i) {
        return ranks[i];
      });
    }
    GitDiffShown shown;
    shown.hunks.resize(options.format == GIT_DIFF_HUNKS ? changes.list.size() : 0);
    shown.patch.resize(out.text ? changes.list.size() : 0);
    shown.facts.resize(options.format >= GIT_DIFF_RECORDS ? changes.list.size() : 0);
    if (
      git_diff_counts_(options.format) &&
      ((!paired && !git_diff_own_(repository, objects, options, changes)) || (counted && !counted(listed)) ||
       !GitDiffCounts(repository, objects, options, config, changes, disk, shown).run(listed, pool))
    ) {
      return false;
    }
    if (git_diff_patches_(options.format)) {
      if (!shown.facts.empty()) {
        if (options.moved && !git_diff_moved_(listed, shown.facts, out.moved)) {
          return false;
        }
        git_diff_tell_(changes, listed, shown.facts, out);
      }
      return !out.text || git_diff_join_(changes, listed, shown.patch, out.bytes);
    }
    GitDiffWriter writer(options, objects.oidSize, out.bytes);
    const auto pass = [&](uint8_t format) {
      for (const uint32_t i : listed) {
        const GitDiffRecord & record = changes.list[i];
        const bool renamed = record.source != GitDiffRecord::NONE;
        const std::string_view source = renamed ? changes.nameOf(changes.list[record.source]) : std::string_view();
        writer.write(
          record,
          changes.nameOf(record),
          source,
          format,
          shown.hunks.empty() ? std::span<const GitHunk>() : shown.hunks[i]
        );
      }
    };
    if (options.format == GIT_DIFF_RAW_NUMSTAT) {
      pass(GIT_DIFF_RAW);
      pass(GIT_DIFF_NUMSTAT);
    } else {
      pass(options.format);
    }
    writer.close();
    return true;
  }

  class GitTreeDiff : NonCopyable {
   public:
    GitTreeDiff(GitRepository & repository, GitRepositoryObjects & objects, const GitDiffOptions & options) :
      options_(options),
      repository_(repository),
      objects_(objects),
      store_(objects.store.get()),
      index_(objects.index) {}

    /** The answer into `out`, its lines counted on `pool` (null: on this thread); false where only git can tell. */
    bool run(GitDiffAnswer & out, ThreadPool * pool, const GitDiffConfig & config) {
      if (
        this->options_.detect != GitDetect::NONE || git_diff_counts_(this->options_.format) || !config.order.empty() ||
        config.orderUnread || this->options_.submodules == GitSubmoduleIgnore::ALL
      ) {
        GitDiffRecords changes;
        if (!this->collect(changes)) {
          return false;
        }
        if (this->options_.submodules == GitSubmoduleIgnore::ALL) {
          std::erase_if(changes.list, git_diff_of_links_);
        }
        return git_diff_write_(
          this->repository_, this->objects_, this->options_, config, changes, nullptr, nullptr, pool, out
        );
      }
      GitDiffWriter writer(this->options_, this->store_->oidSize(), out.bytes);
      this->writer_ = &writer;
      if (!this->compare_()) {
        return false;
      }
      writer.close();
      return true;
    }

    /** Every change into `changes`, whatever the filter; false where only git can tell. */
    bool collect(GitDiffRecords & changes) {
      this->changes_ = &changes;
      return this->compare_();
    }

   private:
    /** A file or folder of one side. */
    struct Item {
      std::string_view name;
      uint32_t mode = 0;
      const uint8_t * oid = nullptr;  // null: a folder of the index whose id is not known
      uint32_t low = 0;  // a folder of the index: its entries
      uint32_t high = 0;
      uint32_t folder = GitIndexTable::NONE;
      bool indexed = false;  // read from low to high, not by its id
      bool unmerged = false;
      bool whole = true;  // all below it is listed

      bool isFolder() const noexcept { return this->mode == GIT_MODE_FOLDER; }
    };

    /** What a folder holds on one side: a tree's entries, the index's, or nothing. */
    struct Side {
      enum class Kind : uint8_t { NOTHING, TREE, INDEX };
      Kind kind = Kind::NOTHING;
      bool has = false;  // item is one
      GitObject object;
      std::array<uint8_t, GIT_OID_MAX> oid;  // of a TREE's object
      const uint8_t * at = nullptr;
      const uint8_t * end = nullptr;
      uint32_t low = 0;
      uint32_t high = 0;
      uint32_t folder = GitIndexTable::NONE;
      Item item;
    };

    struct Frame {
      Side from;
      Side to;
      size_t prefix = 0;  // its path's size in path_, the trailing `/` in it
      bool whole = false;  // no more names to match below it
    };

    struct Asked {
      std::string name;
      bool folder;  // ended in `/`: matches no file
    };

    bool compare_() {
      const GitDiffOptions & options = this->options_;
      uint8_t from[GIT_OID_MAX];
      uint8_t to[GIT_OID_MAX];
      bool commits = false;
      const auto readTree = [this, &commits](const std::string & name, GitObject & object, uint8_t * tree) {
        uint8_t oid[GIT_OID_MAX];
        const bool read = this->objects_.id(name, oid) &&
          this->store_->readTree(oid, object, tree, this->options_.side != GitDiffSide::REVISION, false);
        commits = commits || (read && !this->sameOid_(oid, tree));
        return read;
      };
      Frame first{.whole = options.everything && options.asked == nullptr};
      if (!this->readFolders_() || (!options.fromNothing && !readTree(options.from, first.from.object, from))) {
        return false;
      }
      if (!options.fromNothing) {
        std::memcpy(first.from.oid.data(), from, this->store_->oidSize());
        setTree_(first.from);
      }
      bool same = false;
      if (options.side == GitDiffSide::INDEX) {
        if (!this->objects_.readIndex(this->repository_, options.indexFile, false)) {
          return false;
        }
        first.to.kind = Side::Kind::INDEX;
        first.to.high = static_cast<uint32_t>(this->index_.entries().size());
        first.to.folder = this->index_.root();
        if (first.to.folder != GitIndexTable::NONE) {
          const GitIndexTable::Folder & all = this->index_.folder(first.to.folder);
          // git compares the top folder's names even of one id, which tells where its tree is replaced
          same = !options.fromNothing && all.oid != nullptr && all.entries == first.to.high &&
            this->sameOid_(all.oid, from) && this->store_->real(from) == from;
        }
      } else {
        if (!readTree(options.to, first.to.object, to)) {
          return false;
        }
        std::memcpy(first.to.oid.data(), to, this->store_->oidSize());
        setTree_(first.to);
        same = !options.fromNothing && this->sameOid_(from, to);
      }
      bool shallow = false;
      if (commits && !git_read_shallow_(this->objects_.shallow, this->store_->oidSize(), shallow, [](const uint8_t *) {
          })) {
        return false;
      }
      // git reads the top tree, of one id or not, as one below none
      return !this->store_->deeper(0) && (same || this->walk_(std::move(first)));
    }

    static void setTree_(Side & side) noexcept {
      side.kind = Side::Kind::TREE;
      side.at = side.object.bytes.get();
      side.end = side.at + side.object.size;
    }

    bool sameOid_(const uint8_t * left, const uint8_t * right) const noexcept {
      return std::memcmp(left, right, this->store_->oidSize()) == 0;
    }

    /** options_.folders as names from the top; false when one is not, or git would read it as another. */
    bool readFolders_() {
      GitNameComposer composer(this->objects_.settings->config.precomposeUnicode);
      for (std::string folder : this->options_.folders) {
        const bool slashed = folder.ends_with('/');
        if (!git_folder_name_(folder, composer)) {
          return false;
        }
        this->asked_.push_back({.name = std::move(folder), .folder = slashed});
      }
      return true;
    }

    /** Whether the side's item, at path_'s first `prefix` bytes, is asked for or leads to what is; its `whole` is set
     * to which. */
    bool asks_(size_t prefix, Side & side) {
      Item & item = side.item;
      this->path_.resize(prefix);
      this->path_ += item.name;
      item.whole = false;
      if (this->options_.asked != nullptr) {
        return this->shares_(side);
      }
      const std::string_view path = this->path_;
      bool leads = false;
      for (const Asked & asked : this->asked_) {
        const std::string_view name = asked.name;
        if (path.starts_with(name) && (path.size() == name.size() || path[name.size()] == '/')) {
          if (path.size() != name.size() || !asked.folder || item.isFolder() || item.mode == GIT_MODE_GITLINK) {
            item.whole = true;
            return true;
          }
        } else if (item.isFolder() && name.size() > path.size() && name[path.size()] == '/' && name.starts_with(path)) {
          leads = true;
        }
      }
      return leads;
    }

    /** asks_ by the pathspecs, of path_. Of the index every file is taken, and asked for once it differs: git asks of
     * the two sides' one name by the index's kind. A tree's entry its own compare leaves out has the index's be added.
     */
    bool shares_(Side & side) {
      Item & item = side.item;
      if (!item.isFolder()) {
        return side.kind != Side::Kind::TREE || this->options_.status ||
          this->options_.asked->matchesInTree(this->path_, item.mode == GIT_MODE_GITLINK);
      }
      this->path_ += '/';
      const GitPathspecs::Share share = this->options_.asked->below(this->path_);
      item.whole = share == GitPathspecs::Share::ALL;
      return share != GitPathspecs::Share::NONE;
    }

    /** The side's next item, of those asked for; false when it cannot be read. */
    bool next_(Side & side, const Frame & frame) {
      do {
        side.item = Item();
        if (side.kind == Side::Kind::TREE) {
          side.has = side.at != side.end;
          GitTreeEntry entry;
          if (side.has) {
            if (!git_next_tree_entry_(side.at, side.end, this->store_->oidSize(), entry)) [[unlikely]] {
              this->store_->unparsed(side.oid.data());
              return false;
            }
            side.item.name = entry.name;
            side.item.mode = entry.mode;
            side.item.oid = entry.oid;
          }
        } else {
          if (side.kind == Side::Kind::INDEX && !this->nextIndexed_(side, frame.prefix)) [[unlikely]] {
            return false;
          }
        }
      } while (side.has && !frame.whole && !this->asks_(frame.prefix, side));
      return true;
    }

    bool nextIndexed_(Side & side, size_t prefix) {
      const std::vector<GitIndexTable::Entry> & entries = this->index_.entries();
      for (;;) {
        side.has = side.low != side.high;
        if (!side.has) {
          return true;
        }
        const GitIndexTable::Entry & entry = entries[side.low];
        if (entry.size <= prefix) [[unlikely]] {
          return false;
        }
        const std::string_view rest = entry.text().substr(prefix);
        const size_t slash = rest.find('/');
        Item & item = side.item;
        item.name = rest.substr(0, slash);
        if (slash == std::string_view::npos) {
          uint32_t past = side.low + 1;
          while (past != side.high && entries[past].text() == entry.text()) {
            ++past;  // its other stages
          }
          side.low = past;
          if (entry.mode == GIT_MODE_FOLDER) [[unlikely]] {
            return false;
          }
          if (entry.intended() && entry.stage == 0) {
            continue;
          }
          item.mode = entry.mode;
          item.oid = entry.oid;
          item.unmerged = entry.stage != 0;
          return true;
        }
        if (slash == 0) [[unlikely]] {
          return false;
        }
        item.mode = GIT_MODE_FOLDER;
        if (entry.mode == GIT_MODE_FOLDER && slash + 1 == rest.size()) {  // a sparse index's
          item.oid = entry.oid;
          ++side.low;
          return true;
        }
        const std::string_view folder = entry.text().substr(0, prefix + slash + 1);
        const auto holds = [&](const GitIndexTable::Entry & other) noexcept {
          return other.text().starts_with(folder);
        };
        item.indexed = true;
        item.low = side.low;
        item.folder = this->index_.below(side.folder, item.name);
        if (item.folder != GitIndexTable::NONE) {
          const GitIndexTable::Folder & known = this->index_.folder(item.folder);
          const uint64_t past = uint64_t{side.low} + known.entries;
          if (
            known.oid != nullptr && known.entries != 0 && past <= side.high && holds(entries[past - 1]) &&
            (past == side.high || !holds(entries[past]))
          ) [[likely]] {
            item.oid = known.oid;
            item.high = static_cast<uint32_t>(past);
          }
        }
        if (item.oid == nullptr) {
          const auto first = entries.begin() + side.low;
          item.high = side.low + 1 +
            static_cast<uint32_t>(std::partition_point(first + 1, entries.begin() + side.high, holds) - (first + 1));
        }
        side.low = item.high;
        return true;
      }
    }

    /** Below 0 when `left` comes first in a tree, a folder's name ordered as if it ended in `/`; 0 for one name of one
     *  kind. */
    static int order_(const Item & left, const Item & right) noexcept {
      const size_t common = std::min(left.name.size(), right.name.size());
      if (const int order = std::memcmp(left.name.data(), right.name.data(), common); order != 0) {
        return order;
      }
      const auto after = [common](const Item & item) noexcept {
        return item.name.size() > common ? static_cast<uint8_t>(item.name[common])
                                         : static_cast<uint8_t>(item.isFolder() ? '/' : '\0');
      };
      return after(left) - after(right);
    }

    bool enter_(Side & side, const Item & item) {
      if (item.indexed) {
        side.kind = Side::Kind::INDEX;
        side.low = item.low;
        side.high = item.high;
        side.folder = item.folder;
        return true;
      }
      if (!this->store_->readTree(item.oid, side.object, side.oid.data(), false, true)) {
        return false;
      }
      setTree_(side);
      return true;
    }

    bool walk_(Frame first) {
      std::vector<Frame> frames;
      frames.push_back(std::move(first));
      if (!this->next_(frames.back().from, frames.back()) || !this->next_(frames.back().to, frames.back())) {
        return false;
      }
      while (!frames.empty()) {
        Frame & frame = frames.back();
        if (!frame.from.has && !frame.to.has) {
          frames.pop_back();
          continue;
        }
        const int order = !frame.from.has ? 1 : (!frame.to.has ? -1 : order_(frame.from.item, frame.to.item));
        const Item from = order <= 0 ? frame.from.item : Item();
        const Item to = order >= 0 ? frame.to.item : Item();
        if ((order <= 0 && !this->next_(frame.from, frame)) || (order >= 0 && !this->next_(frame.to, frame))) {
          return false;
        }
        const Item & named = order <= 0 ? from : to;
        if (
          order == 0 && from.mode == to.mode && !to.unmerged && to.oid != nullptr && this->sameOid_(from.oid, to.oid)
        ) {
          continue;
        }
        this->path_.resize(frame.prefix);
        this->path_ += named.name;
        if (!named.isFolder()) {
          if (
            this->options_.asked != nullptr && this->options_.side == GitDiffSide::INDEX &&
            !this->options_.asked->matches(this->path_, (order < 0 ? from : to).mode == GIT_MODE_GITLINK)
          ) {
            continue;
          }
          this->take_(from, to);
          continue;
        }
        const bool reads = (order <= 0 && !from.indexed) || (order >= 0 && !to.indexed);  // a tree, git's depth
        if (reads && this->store_->deeper(frames.size())) [[unlikely]] {
          return false;
        }
        this->path_ += '/';
        Frame below{.prefix = this->path_.size(), .whole = named.whole};
        if ((order <= 0 && !this->enter_(below.from, from)) || (order >= 0 && !this->enter_(below.to, to))) {
          return false;
        }
        frames.push_back(std::move(below));
        if (!this->next_(frames.back().from, frames.back()) || !this->next_(frames.back().to, frames.back())) {
          return false;
        }
      }
      return true;
    }

    /** A file changed, its path in path_. */
    void take_(const Item & from, const Item & to) {
      GitDiffRecord alone;
      GitDiffRecord & record = this->changes_ == nullptr ? alone : this->changes_->add(this->path_);
      record.fromMode = from.mode;
      record.toMode = to.unmerged ? 0 : to.mode;
      if (from.mode != 0) {
        std::memcpy(record.from, from.oid, this->store_->oidSize());
      }
      if (record.toMode != 0) {
        std::memcpy(record.to, to.oid, this->store_->oidSize());
      }
      record.status = to.unmerged ? 'U' : git_diff_status_(from.mode, to.mode);
      if (this->changes_ == nullptr) {
        this->writer_->write(record, this->path_, {}, this->options_.format);
      }
    }

    const GitDiffOptions & options_;
    GitRepository & repository_;
    GitRepositoryObjects & objects_;
    GitObjectStore * store_;
    const GitIndexTable & index_;
    std::vector<Asked> asked_;
    std::string path_;
    GitDiffWriter * writer_ = nullptr;  // where the changes go, or
    GitDiffRecords * changes_ = nullptr;
  };

  /** What each of `shown` changed, as git log --name-status tells it, into `out`: its id, after a `-` from `boundary`
   *  on, the name-status fields of its changes and an empty field, each ended by a NUL. A merge has no changes, but
   *  with `firstParent` those from its first parent. False where only git can tell. */
  inline bool git_log_names_(
    GitRepository & repository,
    GitCommitTable & commits,
    const std::vector<uint32_t> & shown,
    size_t boundary,
    bool firstParent,
    GitDetect detect,
    std::string & out
  ) {
    GitDiffOptions options{.side = GitDiffSide::REVISION, .format = GIT_DIFF_NAME_STATUS, .detect = detect};
    const std::optional<GitDiffConfig> config = git_diff_config_(repository, options);
    GitRepositoryObjects objects;
    if (!config || !objects.open(repository, repository.open(GitConfigFiles::WORKTREE), config->maxTreeDepth)) {
      return false;
    }
    objects.shallow.clear();  // read once by `commits`, not again for each diff
    GitDiffAnswer answer;  // of them all: a diff's bytes follow those there
    for (size_t i = 0; i < shown.size(); ++i) {
      const uint32_t commit = shown[i];
      uint32_t parents = 0;
      uint32_t first = commit;
      options.from.clear();
      if (!commits.eachParent(commit, [&](uint32_t parent) {
            if (parents++ == 0) {
              first = parent;
              git_append_hex_(options.from, commits.id(parent), objects.oidSize);
            }
          })) [[unlikely]] {
        return false;
      }
      options.fromNothing = parents == 0;
      options.to.clear();
      git_append_hex_(options.to, commits.id(commit), objects.oidSize);
      answer.bytes.append(i >= boundary ? "-" : "").append(options.to) += '\0';
      if ((parents < 2 || firstParent) && !GitTreeDiff(repository, objects, options).run(answer, nullptr, *config)) {
        commits.load(first);  // a parent the walk stopped before: told as damage where the walk would
        return false;
      }
      answer.bytes += '\0';
    }
    out = std::move(answer.bytes);
    return true;
  }

}  // namespace fast_fs_hash

#endif
