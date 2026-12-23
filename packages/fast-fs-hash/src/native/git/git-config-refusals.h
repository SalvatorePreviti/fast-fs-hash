/**
 * git-config-refusals.h — the config values git refuses, by what reads them: a command that does fails whole, whatever
 * it is asked. From the sources of git 2.56, those of merge.* from runs of 2.98; a key or a value it does not refuse is
 * in no row.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_REFUSALS_H
#define _FAST_FS_HASH_GIT_CONFIG_REFUSALS_H

#include <algorithm>
#include <array>
#include <climits>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  struct GitConfigFilesEnv;

  // git-config-files.h's
  inline bool git_config_is_word_(std::string_view value, std::string_view word);
  inline std::optional<int> git_config_int_(const std::string & value);
  inline std::optional<unsigned long> git_config_ulong_(const std::string & value);
  inline std::optional<bool> git_config_bool_word_(std::string_view value);
  inline std::optional<bool> git_config_truth_(const std::optional<std::string> & value);
  inline bool git_config_refuses_path_(const std::string & value, const GitConfigFilesEnv & env);

  // What of git reads a row's key, as bits: a command is the sum of those it runs. Those git status and the index read
  // alone are left out: no answer hangs on them.
  inline constexpr uint16_t GIT_READS_NONE = 0;  // no command asked here, but an answer hangs on it (GIT_DECIDING_KEYS)
  inline constexpr uint16_t GIT_READS_DEFAULT = 1 << 0;  // git_default_config: every command but git config
  inline constexpr uint16_t GIT_READS_SETTINGS = 1 << 1;  // repo-settings.c, and what opens the objects
  inline constexpr uint16_t GIT_READS_REVISION = 1 << 2;  // a name given as a revision
  inline constexpr uint16_t GIT_READS_PATHS = 1 << 3;  // the path of a file of the git directory
  inline constexpr uint16_t GIT_READS_DRIVERS = 1 << 4;  // userdiff.c
  inline constexpr uint16_t GIT_READS_DIFF = 1 << 5;  // git_diff_ui_config
  inline constexpr uint16_t GIT_READS_RENAMES = 1 << 6;  // those of it git status reads by itself
  inline constexpr uint16_t GIT_READS_LOG = 1 << 7;  // git_log_config
  inline constexpr uint16_t GIT_READS_WORKTREES = 1 << 8;  // git_worktree_config
  inline constexpr uint16_t GIT_READS_PROMISORS = 1 << 9;  // promisor-remote.c, before any list of changes
  inline constexpr uint16_t GIT_READS_MERGE = 1 << 10;  // git merge-tree, beside those of the renames
  /** Those whose last value alone is read: git refuses no other. */
  inline constexpr uint16_t GIT_READS_LAST = GIT_READS_SETTINGS | GIT_READS_REVISION | GIT_READS_PATHS;

  // The commands.
  inline constexpr uint16_t GIT_FOR_EACH_REF = GIT_READS_DEFAULT | GIT_READS_SETTINGS;
  inline constexpr uint16_t GIT_WORKTREE_LIST = GIT_FOR_EACH_REF | GIT_READS_WORKTREES;
  inline constexpr uint16_t GIT_REV_PARSE = GIT_FOR_EACH_REF | GIT_READS_REVISION;
  inline constexpr uint16_t GIT_CAT_FILE = GIT_REV_PARSE | GIT_READS_DRIVERS;
  inline constexpr uint16_t GIT_REV_LIST = GIT_REV_PARSE | GIT_READS_PATHS;  // git merge-base and git ls-tree too
  inline constexpr uint16_t GIT_LOG =
    GIT_REV_LIST | GIT_READS_DRIVERS | GIT_READS_DIFF | GIT_READS_RENAMES | GIT_READS_LOG;
  inline constexpr uint16_t GIT_MERGE_TREE = GIT_REV_LIST | GIT_READS_RENAMES | GIT_READS_PROMISORS | GIT_READS_MERGE;

  /** What of our answers a key's value decides, as bits: an answer is right whatever git refuses in the other keys. */
  enum class GitDecides : uint16_t {
    NONE = 0,
    IGNORES = 1 << 0,  // which files are ignored
    NAMES = 1 << 1,  // which names are the same
    SPARSE = 1 << 2,  // which files a sparse checkout leaves out
    OBJECTS = 1 << 3,  // which objects are read, and how deep
    ATTRIBUTES = 1 << 4,  // the attributes of a file
    LINES = 1 << 5,  // the line ends of a file with none
    STATS = 1 << 6,  // what the stat of a file tells
    ORDER = 1 << 7,  // the order of the changes, and a file git fails to read
    CHANGES = 1 << 8,  // what git status lists: renames, untracked files, submodules
    LINKS = 1 << 9,  // what git diff alone says of a submodule and of a file of another stat
    TABS = 1 << 10,  // how wide a tab is, for the lines moved
  };
  constexpr GitDecides operator|(GitDecides one, GitDecides other) noexcept {
    return static_cast<GitDecides>(static_cast<uint16_t>(one) | static_cast<uint16_t>(other));
  }
  constexpr bool git_decides_any_(GitDecides one, GitDecides other) noexcept {
    return (static_cast<uint16_t>(one) & static_cast<uint16_t>(other)) != 0;
  }

  /** What git takes for a key's value; a bare key is refused but where it is a boolean. */
  enum class GitValueKind : uint8_t {
    BOOL,  // or one of the words
    BOOL_ANY,  // or one of the words, in any letters
    WORD,  // one of the words
    WORD_ANY,  // in any letters
    INT,
    COUNT,  // an int not below 0
    LEVEL,  // a compression's
    ABBREV,
    ULONG,
    LENGTH,  // an unsigned long an int holds
    TEXT,
    LINE,  // some text with no line end
    PATH,
    COLOR,
    SPACE,  // core.whitespace
    MOVED_SPACE,  // diff.colorMovedWS
    ERROR_SPACE,  // diff.wsErrorHighlight
    DATE,  // log.date: its last value alone
    PRETTY,  // format.pretty: its last value alone, by the pretty.* of the whole config
  };

  /** Keys of one section (`prefix`: its name, its subsection, each with its dot) read and refused alike. */
  struct GitConfigRefusal {
    std::string_view prefix;
    std::string_view keys;  // each after a blank but the first
    uint16_t readers;
    GitValueKind kind;
    std::string_view words = {};  // as `keys`
  };

  inline constexpr std::string_view GIT_DRIVER_PREFIX = "diff.*.";  // of any subsection
  inline constexpr std::string_view GIT_MERGE_DRIVER_PREFIX = "merge.*.";
  inline constexpr std::string_view GIT_DIFF_COLORS = "diff.color.";  // the colours, and the driver of that name
  inline constexpr std::string_view GIT_DRIVER_FLAGS = "cachetextconv trustexitcode";
  inline constexpr std::string_view GIT_DRIVER_TEXTS = "command funcname xfuncname textconv wordregex algorithm";
  inline constexpr std::string_view GIT_GREP_COLORS = "color.grep.";
  inline constexpr std::string_view GIT_GREP_BELOW =
    "color.grep..";  // any section below it, where git takes no key: its "*" is none
  inline constexpr std::string_view GIT_DIFF_SLOTS =
    "plain context meta frag old new commit whitespace func oldmoved oldmovedalternative oldmoveddimmed "
    "oldmovedalternativedimmed newmoved newmovedalternative newmoveddimmed newmovedalternativedimmed contextdimmed "
    "olddimmed newdimmed contextbold oldbold newbold";
  inline constexpr std::string_view GIT_RENAME_WORDS = "copies copy";
  inline constexpr std::string_view GIT_COLOR_WORDS = "never always auto";

  inline constexpr GitConfigRefusal GIT_CONFIG_REFUSALS[] = {
    {"core.",
     "filemode trustctime quotepath symlinks bare ignorestat fsyncobjectfiles lockfilepid sparsecheckout "
     "sparsecheckoutcone precomposeunicode protecthfs protectntfs usenanosec",
     GIT_READS_DEFAULT,
     GitValueKind::BOOL},
    {"core.", "ignorecase", GIT_READS_DEFAULT, GitValueKind::BOOL},
    {"core.", "autocrlf", GIT_READS_DEFAULT, GitValueKind::BOOL_ANY, "input"},
    {"core.", "safecrlf", GIT_READS_DEFAULT, GitValueKind::BOOL_ANY, "warn"},
    {"core.", "checkstat", GIT_READS_DEFAULT, GitValueKind::WORD_ANY, "default minimal"},
    {"core.", "disambiguate", GIT_READS_DEFAULT, GitValueKind::WORD_ANY, "none commit committish tree treeish blob"},
    {"core.", "createobject", GIT_READS_DEFAULT, GitValueKind::WORD, "rename link"},
    {"core.", "askpass checkroundtripencoding editor fsync fsyncmethod", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"core.", "whitespace", GIT_READS_DEFAULT, GitValueKind::SPACE},
    {"core.", "commentchar commentstring", GIT_READS_DEFAULT, GitValueKind::LINE},
    {"core.", "attributesfile", GIT_READS_DEFAULT, GitValueKind::PATH},
    {"core.", "excludesfile", GIT_READS_DEFAULT, GitValueKind::PATH},
    {"core.", "abbrev", GIT_READS_DEFAULT, GitValueKind::ABBREV},
    {"core.", "compression loosecompression", GIT_READS_DEFAULT, GitValueKind::LEVEL},
    {"core.", "commitgraph multipackindex usereplacerefs", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"core.", "untrackedcache", GIT_READS_SETTINGS, GitValueKind::TEXT},
    {"core.", "maxtreedepth", GIT_READS_SETTINGS, GitValueKind::INT},
    {"core.", "deltabasecachelimit packedgitwindowsize packedgitlimit", GIT_READS_SETTINGS, GitValueKind::ULONG},
    {"core.", "warnambiguousrefs", GIT_READS_REVISION, GitValueKind::BOOL},
    {"core.", "hookspath", GIT_READS_PATHS, GitValueKind::PATH},
    {"advice.",
     "addembeddedrepo addemptypathspec addignoredfile ambiguousfetchrefspec amworkdir "
     "checkoutambiguousremotebranchname commitbeforemerge defaultbranchname detachedhead diverging "
     "fetchremoteheadwarn fetchshowforcedupdates forcedeletebranch graftfiledeprecated historyupdaterefs ignoredhook "
     "implicitidentity "
     "mergeconflict nestedtag objectnamewarning pushalreadyexists pushfetchfirst pushneedsforce pushnonffcurrent "
     "pushnonffmatching pushnonfastforward pushrefneedsupdate pushrepolookslikeref pushunqualifiedrefname "
     "pushupdaterejected rebasetodoerror refsyntax resetnorefresh resolveconflict rmhints sequencerinuse "
     "setupstreamfailure skippedcherrypicks sparseindexexpanded statusaheadbehindwarning statushints statusuoption "
     "submodulealternateerrorstrategydie submodulemergeconflict submodulesnotupdated suggestdetachinghead "
     "updatesparsepath waitingforeditor worktreeaddorphan",
     GIT_READS_DEFAULT,
     GitValueKind::BOOL},
    {"attr.", "tree", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"author.", "name email", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"branch.", "autosetupmerge", GIT_READS_DEFAULT, GitValueKind::BOOL, "always inherit simple"},
    {"branch.", "autosetuprebase", GIT_READS_DEFAULT, GitValueKind::WORD, "never local remote always"},
    {"color.", "advice", GIT_READS_DEFAULT, GitValueKind::BOOL_ANY, GIT_COLOR_WORDS},
    {"color.", "pager", GIT_READS_DEFAULT, GitValueKind::BOOL},
    {"color.", "diff ui", GIT_READS_DIFF, GitValueKind::BOOL_ANY, GIT_COLOR_WORDS},
    {"color.", "grep", GIT_READS_LOG, GitValueKind::BOOL_ANY, GIT_COLOR_WORDS},
    {"color.advice.", "hint reset", GIT_READS_DEFAULT, GitValueKind::COLOR},
    {"color.decorate.", "branch remotebranch tag stash head grafted", GIT_READS_LOG, GitValueKind::COLOR},
    {"color.diff.", GIT_DIFF_SLOTS, GIT_READS_DIFF, GitValueKind::COLOR},
    {GIT_GREP_BELOW, "*", GIT_READS_LOG, GitValueKind::TEXT},
    {GIT_GREP_COLORS,
     "match context filename function linenumber column matchcontext matchselected selected separator",
     GIT_READS_LOG,
     GitValueKind::COLOR},
    {"commitgraph.", "readchangedpaths", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"commitgraph.", "generationversion changedpathsversion", GIT_READS_SETTINGS, GitValueKind::INT},
    {"committer.", "name email", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"diff.",
     "autorefreshindex indentheuristic mnemonicprefix noprefix relative suppressblankempty suppress-blank-empty "
     "trustexitcode",
     GIT_READS_DIFF,
     GitValueKind::BOOL},
    {"diff.", "color", GIT_READS_DIFF, GitValueKind::BOOL_ANY, GIT_COLOR_WORDS},
    {"diff.", "colormoved", GIT_READS_DIFF, GitValueKind::BOOL, "plain blocks zebra default dimmed-zebra dimmed_zebra"},
    {"diff.", "colormovedws", GIT_READS_DIFF, GitValueKind::MOVED_SPACE},
    {"diff.", "context interhunkcontext", GIT_READS_DIFF, GitValueKind::COUNT},
    {"diff.", "statgraphwidth statnamewidth", GIT_READS_DIFF, GitValueKind::INT},
    {"diff.", "algorithm", GIT_READS_DIFF, GitValueKind::WORD_ANY, "myers default minimal patience histogram"},
    {"diff.", "ignoresubmodules", GIT_READS_DIFF, GitValueKind::WORD, "none untracked dirty all"},
    {"diff.", "wserrorhighlight", GIT_READS_DIFF, GitValueKind::ERROR_SPACE},
    {"diff.", "orderfile", GIT_READS_DIFF, GitValueKind::PATH},
    {"diff.", "dirstat dstprefix srcprefix external submodule wordregex", GIT_READS_DIFF, GitValueKind::TEXT},
    {"diff.", "renames", GIT_READS_RENAMES, GitValueKind::BOOL_ANY, GIT_RENAME_WORDS},
    {"diff.", "renamelimit", GIT_READS_RENAMES, GitValueKind::INT},
    {GIT_DIFF_COLORS, GIT_DIFF_SLOTS, GIT_READS_DIFF, GitValueKind::COLOR},
    {GIT_DIFF_COLORS, "binary", GIT_READS_DRIVERS, GitValueKind::BOOL_ANY, "auto"},
    {GIT_DIFF_COLORS, GIT_DRIVER_FLAGS, GIT_READS_DRIVERS, GitValueKind::BOOL},
    {GIT_DIFF_COLORS, GIT_DRIVER_TEXTS, GIT_READS_DRIVERS, GitValueKind::TEXT},
    {GIT_DRIVER_PREFIX, "binary", GIT_READS_DRIVERS, GitValueKind::BOOL_ANY, "auto"},
    {GIT_DRIVER_PREFIX, GIT_DRIVER_FLAGS, GIT_READS_DRIVERS, GitValueKind::BOOL},
    {GIT_DRIVER_PREFIX, GIT_DRIVER_TEXTS, GIT_READS_DRIVERS, GitValueKind::TEXT},
    {"feature.", "manyfiles experimental", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"fetch.", "writecommitgraph", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"fetch.", "negotiationalgorithm", GIT_READS_SETTINGS, GitValueKind::WORD_ANY, "default skipping noop consecutive"},
    {"format.", "encodeemailheaders", GIT_READS_LOG, GitValueKind::BOOL},
    {"format.", "filenamemaxlength", GIT_READS_LOG, GitValueKind::INT},
    {"format.", "subjectprefix", GIT_READS_LOG, GitValueKind::TEXT},
    {"format.", "pretty", GIT_READS_LOG, GitValueKind::PRETTY},
    {"gc.", "writecommitgraph", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"grep.", "column extendedregexp fullname linenumber", GIT_READS_LOG, GitValueKind::BOOL},
    {"grep.", "patterntype", GIT_READS_LOG, GitValueKind::WORD, "default basic extended fixed perl"},
    {"i18n.", "commitencoding logoutputencoding", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"index.", "sparse skiphash", GIT_READS_SETTINGS, GitValueKind::BOOL},
    {"index.", "version", GIT_READS_SETTINGS, GitValueKind::INT},
    {"index.", "maxpathlen", GIT_READS_DEFAULT, GitValueKind::LENGTH},
    {"log.", "abbrevcommit mailmap showroot showsignature", GIT_READS_LOG, GitValueKind::BOOL},
    {"log.", "follow", GIT_READS_LOG, GitValueKind::BOOL, "merges"},
    {"log.", "date", GIT_READS_LOG, GitValueKind::DATE},
    {"log.",
     "diffmerges",
     GIT_READS_LOG,
     GitValueKind::WORD,
     "off none 1 first-parent separate c combined cc dense-combined r remerge m on"},
    {"mailmap.", "blob", GIT_READS_LOG, GitValueKind::TEXT},
    {"mailmap.", "file", GIT_READS_LOG, GitValueKind::PATH},
    {"merge.", "renames", GIT_READS_MERGE, GitValueKind::BOOL_ANY, GIT_RENAME_WORDS},
    {"merge.", "renormalize", GIT_READS_MERGE, GitValueKind::BOOL},
    {"merge.", "renamelimit", GIT_READS_MERGE, GitValueKind::INT},
    {"merge.", "verbosity", GIT_READS_MERGE, GitValueKind::WORD, "0 1 2 3 4 5"},  // another ends git merge-tree
    {"merge.", "conflictstyle", GIT_READS_MERGE, GitValueKind::WORD, "merge diff3 zdiff3"},
    {"merge.", "default", GIT_READS_MERGE, GitValueKind::TEXT},
    {GIT_MERGE_DRIVER_PREFIX, "name driver recursive", GIT_READS_MERGE, GitValueKind::TEXT},
    {"pack.",
     "usesparse usepathwalk readreverseindex usebitmapboundarytraversal",
     GIT_READS_SETTINGS,
     GitValueKind::BOOL},
    {"pager.", "color", GIT_READS_DEFAULT, GitValueKind::BOOL},
    {"pretty.", "*", GIT_READS_LOG, GitValueKind::PRETTY},  // any name: the formats format.pretty may name
    {"pack.", "compression", GIT_READS_DEFAULT, GitValueKind::LEVEL},
    {"pack.", "packsizelimit", GIT_READS_DEFAULT, GitValueKind::ULONG},
    {"push.", "default", GIT_READS_DEFAULT, GitValueKind::WORD, "nothing matching simple upstream tracking current"},
    {"remote.", "promisor", GIT_READS_PROMISORS, GitValueKind::BOOL},  // of any remote, as the next
    {"remote.", "partialclonefilter", GIT_READS_PROMISORS, GitValueKind::TEXT},
    {"sparse.", "expectfilesoutsideofpatterns", GIT_READS_DEFAULT, GitValueKind::BOOL},
    {"status.", "renames", GIT_READS_NONE, GitValueKind::BOOL_ANY, GIT_RENAME_WORDS},
    {"status.", "renamelimit", GIT_READS_NONE, GitValueKind::INT},
    {"status.", "showuntrackedfiles", GIT_READS_NONE, GitValueKind::BOOL, "normal all"},
    {"user.", "name email", GIT_READS_DEFAULT, GitValueKind::TEXT},
    {"user.", "useconfigonly", GIT_READS_DEFAULT, GitValueKind::BOOL},
    {"worktree.", "guessremote userelativepaths", GIT_READS_WORKTREES, GitValueKind::BOOL},
  };

  /** The refused keys that decide an answer: `keys` of the section `prefix`, as a row has them. */
  struct GitDecidingKeys {
    std::string_view prefix;
    std::string_view keys;
    GitDecides decides;
  };

  inline constexpr GitDecidingKeys GIT_DECIDING_KEYS[] = {
    {"core.", "excludesfile", GitDecides::IGNORES},
    {"core.", "ignorecase precomposeunicode", GitDecides::NAMES},
    {"core.", "sparsecheckout sparsecheckoutcone", GitDecides::SPARSE},
    {"sparse.", "expectfilesoutsideofpatterns", GitDecides::SPARSE},
    {"core.", "commitgraph usereplacerefs maxtreedepth", GitDecides::OBJECTS},
    {"core.", "attributesfile", GitDecides::ATTRIBUTES},
    {"core.", "autocrlf", GitDecides::LINES},
    {"core.", "whitespace", GitDecides::TABS},
    {"attr.", "tree", GitDecides::ATTRIBUTES},
    {"core.", "filemode symlinks trustctime checkstat usenanosec", GitDecides::STATS},
    {"diff.", "orderfile", GitDecides::ORDER},
    {"diff.", "ignoresubmodules renames renamelimit", GitDecides::CHANGES},
    {"diff.", "submodule autorefreshindex", GitDecides::LINKS},
    {"status.", "renames renamelimit showuntrackedfiles", GitDecides::CHANGES},
  };

  /** What an attribute of a file rests on. */
  inline constexpr GitDecides GIT_DECIDES_ATTRIBUTE = GitDecides::NAMES | GitDecides::OBJECTS | GitDecides::ATTRIBUTES;
  /** What a list of the index's files, or of those beside them, rests on. */
  inline constexpr GitDecides GIT_DECIDES_FILES = GIT_DECIDES_ATTRIBUTE | GitDecides::SPARSE;
  /** What the status of a file rests on, its content judged. */
  inline constexpr GitDecides GIT_DECIDES_STATUS =
    GIT_DECIDES_FILES | GitDecides::LINES | GitDecides::STATS | GitDecides::ORDER;
  /** What git diff rests on, its algorithm and drivers aside: they decide the lines alone (git_diff_config_). */
  inline constexpr GitDecides GIT_DECIDES_DIFF = GIT_DECIDES_STATUS | GitDecides::IGNORES | GitDecides::LINKS;
  /** What git status rests on. */
  inline constexpr GitDecides GIT_DECIDES_CHANGES = GIT_DECIDES_STATUS | GitDecides::IGNORES | GitDecides::CHANGES;

  /** Cuts the first word off `words`, up to one of `ends`. */
  constexpr std::string_view git_cut_word_(std::string_view & words, std::string_view ends = " ") noexcept {
    const size_t end = std::min(words.find_first_of(ends), words.size());
    const std::string_view word = words.substr(0, end);
    words.remove_prefix(std::min(end + 1, words.size()));
    return word;
  }

  /** One key of a row. */
  struct GitRefusedKey {
    std::string_view prefix;
    std::string_view key;
    const GitConfigRefusal * row = nullptr;
    GitDecides decides = GitDecides::NONE;
    size_t left = 0;  // of the section's, from here on
  };

  constexpr GitDecides git_decided_by_(std::string_view prefix, std::string_view key) noexcept {
    for (const GitDecidingKeys & row : GIT_DECIDING_KEYS) {
      for (std::string_view rest = row.prefix == prefix ? row.keys : std::string_view(); !rest.empty();) {
        if (git_cut_word_(rest) == key) {
          return row.decides;
        }
      }
    }
    return GitDecides::NONE;
  }

  inline constexpr size_t GIT_REFUSED_COUNT = [] {
    size_t count = 0;
    for (const GitConfigRefusal & row : GIT_CONFIG_REFUSALS) {
      count += static_cast<size_t>(std::ranges::count(row.keys, ' ')) + 1;
    }
    return count;
  }();

  /** Every key, those of a section together, each in byte order. */
  inline constexpr auto GIT_REFUSED_KEYS = [] {
    std::array<GitRefusedKey, GIT_REFUSED_COUNT> keys{};
    size_t count = 0;
    for (const GitConfigRefusal & row : GIT_CONFIG_REFUSALS) {
      for (std::string_view rest = row.keys; !rest.empty();) {
        const std::string_view key = git_cut_word_(rest);
        keys[count++] = {.prefix = row.prefix, .key = key, .row = &row, .decides = git_decided_by_(row.prefix, key)};
      }
    }
    std::ranges::sort(keys, [](const GitRefusedKey & a, const GitRefusedKey & b) {
      return a.prefix == b.prefix ? a.key < b.key : a.prefix < b.prefix;
    });
    for (size_t i = keys.size(); i-- > 0;) {
      const bool last = i + 1 == keys.size() || keys[i + 1].prefix != keys[i].prefix;
      keys[i].left = last ? 1 : keys[i + 1].left + 1;
    }
    return keys;
  }();

  /** The keys of the section `prefix` names. */
  inline std::span<const GitRefusedKey> git_refused_section_(std::string_view prefix) noexcept {
    if (prefix.starts_with("diff.") && prefix.size() > 5 && prefix != GIT_DIFF_COLORS) {
      prefix = GIT_DRIVER_PREFIX;
    } else if (prefix.starts_with("merge.") && prefix.size() > 6) {
      prefix = GIT_MERGE_DRIVER_PREFIX;
    } else if (prefix.starts_with("remote.")) {
      prefix = "remote.";
    } else if (prefix.starts_with(GIT_GREP_COLORS) && prefix != GIT_GREP_COLORS) {
      prefix = GIT_GREP_BELOW;
    }
    const auto * const found = std::ranges::lower_bound(GIT_REFUSED_KEYS, prefix, {}, &GitRefusedKey::prefix);
    const bool known = found != GIT_REFUSED_KEYS.end() && found->prefix == prefix;
    return known ? std::span(found, found->left) : std::span<const GitRefusedKey>();
  }

  /** Whether one of `words` is `value`. */
  inline bool git_is_one_of_(std::string_view words, std::string_view value, bool anyLetters) noexcept {
    while (!words.empty()) {
      const std::string_view word = git_cut_word_(words);
      if (value == word || (anyLetters && git_config_is_word_(value, word))) {
        return true;
      }
    }
    return false;
  }

  /** Whether git reads `word` as a colour (color.c parse_color). */
  inline bool git_is_color_word_(std::string_view word) {
    if (word.starts_with('#') && (word.size() == 7 || word.size() == 4)) {
      return word.find_first_not_of("0123456789abcdefABCDEF", 1) == std::string_view::npos;
    }
    const bool bright = git_config_is_word_(word.substr(0, 6), "bright");
    if (
      git_is_one_of_("normal default", word, true) ||
      git_is_one_of_("black red green yellow blue magenta cyan white", word.substr(bright ? 6 : 0), true)
    ) {
      return true;
    }
    // One of 256 by its number, in base 10 alone: no number as a config has them
    const std::string number(word);
    char * end = nullptr;
    const long value = std::strtol(number.c_str(), &end, 10);
    return end != number.c_str() && *end == '\0' && value >= -1 && value < 256;
  }

  /** Whether `value` is a colour git can parse: at most two, and any attributes. */
  inline bool git_is_color_(std::string_view value) {
    int colors = 0;
    while (!value.empty()) {
      std::string_view word = git_cut_word_(value, " \t\n\r");
      if (word.empty() || git_config_is_word_(word, "reset") || (git_is_color_word_(word) && ++colors <= 2)) {
        continue;
      }
      if (word.starts_with("no")) {
        word.remove_prefix(word.starts_with("no-") ? 3 : 2);
      }
      if (!git_is_one_of_("bold dim italic ul blink reverse strike", word, false)) {
        return false;
      }
    }
    return true;
  }

  /** Calls `each` with each rule of `value`, a core.whitespace or a whitespace attribute, and whether a `-` was before
   *  it, up to an empty one, where git reads no further. */
  template <typename Fn>
  inline void git_each_space_rule_(std::string_view value, Fn each) {
    for (;;) {
      value.remove_prefix(std::min(value.find_first_not_of(", \t\n\r"), value.size()));
      std::string_view word = git_cut_word_(value, ",");
      const bool without = word.starts_with('-');
      word.remove_prefix(without ? 1 : 0);
      if (word.empty()) {
        return;
      }
      each(word, without);
    }
  }

  /** Whether `value` is a core.whitespace: each rule by any start of its name, two of them ruling each other out. */
  inline bool git_is_space_(std::string_view value) {
    static constexpr std::string_view RULES[] = {
      "trailing-space",
      "space-before-tab",
      "indent-with-non-tab",
      "cr-at-eol",
      "blank-at-eol",
      "blank-at-eof",
      "tab-in-indent",
      "incomplete-line"
    };
    bool on[std::size(RULES)] = {};
    git_each_space_rule_(value, [&on](std::string_view word, bool without) {
      const auto * const rule = std::ranges::find_if(RULES, [word](std::string_view name) {
        return name.starts_with(word);
      });
      if (rule != std::end(RULES)) {
        on[rule - RULES] = !without;
      }
    });
    return !on[2] || !on[6];
  }

  /** Whether `value` is a diff.colorMovedWS: allow-indentation-change rules the others out, and `no` all before it. */
  inline bool git_is_moved_space_(std::string_view value) {
    static constexpr std::string_view BLANKS = " \t\n\r";
    bool spaces = false;
    bool indentation = false;
    bool unknown = false;
    for (bool more = true; more;) {
      more = value.find(',') != std::string_view::npos;  // an empty word after the last one is none git knows
      std::string_view word = git_cut_word_(value, ",");
      word.remove_prefix(std::min(word.find_first_not_of(BLANKS), word.size()));
      word = word.substr(0, word.find_last_not_of(BLANKS) + 1);
      if (word == "no") {
        spaces = indentation = unknown = false;
      } else if (word == "allow-indentation-change") {
        indentation = true;
      } else if (git_is_one_of_("ignore-space-change ignore-space-at-eol ignore-all-space", word, false)) {
        spaces = true;
      } else {
        unknown = true;
      }
    }
    return !unknown && (!spaces || !indentation);
  }

  /** Whether `value` is a diff.wsErrorHighlight. */
  inline bool git_is_error_space_(std::string_view value) {
    while (!value.empty()) {
      if (!git_is_one_of_("none default all new old context", git_cut_word_(value, ","), false)) {
        return false;
      }
    }
    return true;
  }

  /** Whether git reads `value` as a date format (date.c parse_date_format), git log run with no terminal. */
  inline bool git_is_date_mode_(std::string_view value) {
    if (value.starts_with("auto:")) {
      return true;  // "default" where no terminal is
    }
    if (value == "local") {
      return true;  // "default-local"
    }
    static constexpr std::string_view TYPES[] = {
      "relative",
      "iso8601-strict",
      "iso-strict",
      "iso8601",
      "iso",
      "rfc2822",
      "rfc",
      "short",
      "default",
      "human",
      "raw",
      "unix",
      "format"
    };
    const auto * const type = std::ranges::find_if(TYPES, [value](std::string_view name) {
      return value.starts_with(name);
    });
    if (type == std::end(TYPES)) {
      return false;
    }
    value.remove_prefix(type->size());
    if (value.starts_with("-local")) {
      value.remove_prefix(6);
    }
    return *type == "format" ? value.starts_with(':') : value.empty();
  }

  /** Whether `value` is a commit format of its own, no name of one (pretty.c get_commit_format,
   * git_pretty_formats_config): empty, `format:`, `tformat:` or one holding a `%`. */
  inline bool git_is_own_pretty_(std::string_view value) {
    return value.empty() || value.starts_with("format:") || value.starts_with("tformat:") ||
      value.find('%') != value.npos;
  }

  /** A pretty.<name> of the config, as git takes it (pretty.c git_pretty_formats_config): `alias` holds the name of
   *  another format where the value is no format of its own. */
  struct GitPrettyFormat {
    std::string name;
    std::optional<std::string> alias;  // none: a format; the bare key is `bare`
    bool bare = false;
  };

  /** Whether git takes `value` for a commit format (pretty.c get_commit_format) beside the user's `formats`, in their
   *  order: the shortest of the names it starts in any letters wins, an alias followed, at most as deep as there are
   *  names. */
  inline bool git_is_pretty_(std::string_view value, const std::vector<GitPrettyFormat> & formats) {
    if (git_is_own_pretty_(value)) {
      return true;
    }
    if (std::ranges::any_of(formats, &GitPrettyFormat::bare)) {
      return false;  // reading them, git fails on that
    }
    static constexpr std::string_view BUILTIN[] = {
      "raw", "medium", "short", "email", "mboxrd", "fuller", "full", "oneline", "reference"
    };
    const size_t names = std::size(BUILTIN) + formats.size();
    std::string sought(value);
    for (size_t depth = 0; depth < names; ++depth) {
      const auto starts = [&sought](std::string_view name) {
        const auto lower = [](char c) {
          return c >= 'A' && c <= 'Z' ? static_cast<char>(c + ('a' - 'A')) : c;
        };
        return name.size() >= sought.size() &&
          std::equal(sought.begin(), sought.end(), name.begin(), [&](char a, char b) {
                 return lower(a) == lower(b);
               });
      };
      size_t found = SIZE_MAX;  // an index of BUILTIN, then of formats past it
      size_t length = SIZE_MAX;
      for (size_t i = 0; i < names; ++i) {
        const std::string_view name = i < std::size(BUILTIN) ? BUILTIN[i] : formats[i - std::size(BUILTIN)].name;
        if (starts(name) && name.size() < length) {
          found = i;
          length = name.size();
        }
      }
      if (found == SIZE_MAX) {
        return false;
      }
      if (found < std::size(BUILTIN) || !formats[found - std::size(BUILTIN)].alias) {
        return true;
      }
      sought = *formats[found - std::size(BUILTIN)].alias;
    }
    return false;  // an alias that leads back to itself
  }

  /** Whether git fails on `value`, none being a bare key's, for a key of `row`. */
  inline bool git_config_refuses_(
    const GitConfigRefusal & row, const std::optional<std::string> & value, const GitConfigFilesEnv & env
  ) {
    const bool any = row.kind == GitValueKind::BOOL_ANY || row.kind == GitValueKind::WORD_ANY;
    if (row.kind == GitValueKind::BOOL || row.kind == GitValueKind::BOOL_ANY) {
      return !git_config_truth_(value) && !git_is_one_of_(row.words, *value, any);
    }
    if (!value) {
      return true;
    }
    const auto isInt = [&value](int least, int most) {
      const std::optional<int> number = git_config_int_(*value);
      return number && *number >= least && *number <= most;
    };
    switch (row.kind) {
      case GitValueKind::WORD:
      case GitValueKind::WORD_ANY: return !git_is_one_of_(row.words, *value, any);
      case GitValueKind::INT: return !isInt(INT_MIN, INT_MAX);
      case GitValueKind::COUNT: return !isInt(0, INT_MAX);
      case GitValueKind::LEVEL: return !isInt(-1, 9);
      case GitValueKind::ABBREV:
        return !git_config_is_word_(*value, "auto") && git_config_bool_word_(*value) != false && !isInt(4, INT_MAX);
      case GitValueKind::ULONG: return !git_config_ulong_(*value);
      case GitValueKind::LENGTH: return git_config_ulong_(*value).value_or(ULONG_MAX) > INT_MAX;
      case GitValueKind::LINE: return value->empty() || value->find('\n') != std::string::npos;
      case GitValueKind::PATH: return git_config_refuses_path_(*value, env);
      case GitValueKind::COLOR: return !git_is_color_(*value);
      case GitValueKind::SPACE: return !git_is_space_(*value);
      case GitValueKind::MOVED_SPACE: return !git_is_moved_space_(*value);
      case GitValueKind::ERROR_SPACE: return !git_is_error_space_(*value);
      case GitValueKind::DATE: return !git_is_date_mode_(*value);
      default: return false;
    }
  }

  /** What the entries read so far have git refuse. */
  class GitConfigRefusals {
   public:
    /** Takes an entry of `section`'s (git_refused_section_), whose value is `given()`. */
    template <typename Given>
    void take(
      std::span<const GitRefusedKey> section, std::string_view key, const Given & given, const GitConfigFilesEnv & env
    ) {
      if (!section.empty() && section.front().row->kind == GitValueKind::PRETTY && section.front().key == "*") {
        this->takePretty_(key, given());
        return;
      }
      const auto found = std::ranges::lower_bound(section, key, {}, &GitRefusedKey::key);
      if (found == section.end() || found->key != key) {
        if (!section.empty() && section.front().prefix.starts_with(GIT_GREP_COLORS)) {
          this->every_ |= GIT_READS_LOG;  // git takes no other slot
        }
        return;
      }
      const std::optional<std::string> value = given();
      for (const GitRefusedKey & known : std::ranges::subrange(found, section.end())) {
        if (known.key != key) {
          break;
        }
        const uint16_t readers = known.row->readers;
        if (value && (known.row->kind == GitValueKind::DATE || known.row->kind == GitValueKind::PRETTY)) {
          // git keeps the last value as text, and reads it once all is read; a bare one ends it at once
          (known.row->kind == GitValueKind::DATE ? this->date_ : this->pretty_) = *value;
          continue;
        }
        const bool refused = git_config_refuses_(*known.row, value, env);
        const bool limit = key == "renamelimit";
        const bool shared = readers == GIT_READS_RENAMES;  // git status reads it until that or its own has told it
        bool & told = limit ? this->limitTold_ : this->renamesTold_;
        if (known.decides != GitDecides::NONE && !(shared && told)) {
          std::erase(this->untold_, &known);
          if (refused) {
            this->untold_.push_back(&known);
          }
        }
        if ((readers & GIT_READS_LAST) != 0) {
          std::erase(this->last_, &known);
          if (refused) {
            this->last_.push_back(&known);
          }
          continue;
        }
        if (refused) {
          this->every_ |= readers;
        } else if (limit || key == "renames") {
          told = (shared && told) || !limit || git_config_int_(*value) != -1;
        }
      }
    }

    /** Git refuses a line of a file that holds `text`: a key it names, or any where it includes files, is untold until
     * a later file sets it. */
    void breakOff(std::string text) {
      std::ranges::transform(text, text.begin(), [](char letter) {
        return static_cast<char>(letter >= 'A' && letter <= 'Z' ? letter + ('a' - 'A') : letter);
      });
      const bool includes = text.find("include") != std::string::npos;
      for (const GitRefusedKey & known : GIT_REFUSED_KEYS) {
        if (known.decides != GitDecides::NONE && (includes || text.find(known.key) != std::string::npos)) {
          this->untold_.push_back(&known);
        }
      }
    }

    /** From here on a file not read may set any key again. */
    void forgetLast() {
      for (const GitRefusedKey * bad : this->last_) {
        this->unsure_ |= bad->row->readers;
      }
      this->last_.clear();
      if (this->logRefuses_(false)) {
        this->unsure_ |= GIT_READS_LOG;
        this->date_.reset();
        this->pretty_.reset();
      }
    }

    /** Whether the whole config alone tells if git fails where `readers` read it; `alone`: of a read that leaves the
     *  user's, the system's and included files out. */
    bool unsure(uint16_t readers, bool alone) const {
      return (this->unsure_ & readers) != 0 || (alone && (readers & GIT_READS_LOG) != 0 && this->prettyNamed_());
    }

    /** Whether the last value of a key that decides any of `needs` is one git refuses: no answer rests on it. */
    bool untold(GitDecides needs) const {
      return std::ranges::any_of(this->untold_, [needs](const GitRefusedKey * bad) {
        return git_decides_any_(bad->decides, needs);
      });
    }

    /** Whether git fails where `readers` read the config; `alone` as for unsure(). */
    bool any(uint16_t readers, bool alone) const {
      return (this->every_ & readers) != 0 ||
        std::ranges::any_of(
               this->last_,
               [readers](const GitRefusedKey * bad) {
                 return (bad->row->readers & readers) != 0;
               }
        ) ||
        ((readers & GIT_READS_LOG) != 0 && this->logRefuses_(alone));
    }

   private:
    /** Takes pretty.<name>, `name` in lower case: one of git's own names is no user's. */
    void takePretty_(std::string_view name, const std::optional<std::string> & value) {
      static constexpr std::string_view BUILTIN = "raw medium short email mboxrd fuller full oneline reference";
      if (git_is_one_of_(BUILTIN, name, false)) {
        return;
      }
      auto held = std::ranges::find(this->formats_, name, &GitPrettyFormat::name);
      if (held == this->formats_.end()) {
        held = this->formats_.insert(held, GitPrettyFormat{.name = std::string(name)});
      }
      held->bare = !value;
      held->alias = !value || git_is_own_pretty_(*value) ? std::nullopt : value;
    }

    /** Whether git log fails on the last log.date or format.pretty; `alone`: of a read that leaves files out, where a
     *  name format.pretty gives may be any pretty.* of theirs. */
    bool logRefuses_(bool alone) const {
      return (this->date_ && !git_is_date_mode_(*this->date_)) ||
        (this->pretty_ && !alone && !git_is_pretty_(*this->pretty_, this->formats_));
    }

    /** Whether format.pretty names a format, which pretty.* of any file may tell. */
    bool prettyNamed_() const { return this->pretty_ && !git_is_own_pretty_(*this->pretty_); }

    std::optional<std::string> date_;  // the last log.date
    std::optional<std::string> pretty_;  // the last format.pretty
    std::vector<GitPrettyFormat> formats_;  // pretty.*, in their order
    uint16_t every_ = 0;  // the readers an entry ended
    uint16_t unsure_ = 0;  // those of the keys forgetLast found refused
    bool renamesTold_ = false;
    bool limitTold_ = false;  // -1 tells nothing
    std::vector<const GitRefusedKey *> last_;  // those of GIT_READS_LAST whose last value is refused
    std::vector<const GitRefusedKey *> untold_;  // those that decide an answer, alike
  };

}  // namespace fast_fs_hash

#include "git/git-config-files.h"

#endif
