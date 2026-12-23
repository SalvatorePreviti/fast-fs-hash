/**
 * git-pathspec-core.h — git's pathspecs, what comes after `--` in git diff and git status, as these read and match them
 * from the work tree's top.
 */

#ifndef _FAST_FS_HASH_GIT_PATHSPEC_CORE_H
#define _FAST_FS_HASH_GIT_PATHSPEC_CORE_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/GitRepository.h"
#include "git/git-asked-paths.h"
#include "git/git-attribute-core.h"
#include "git/git-files.h"
#include "wildmatch.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** `name` as git has it from the top: what normalizes it, or takes an absolute one by the top it leads to. */
  inline bool git_place_name_(std::string & name, const GitSettings & settings) {
#ifdef _WIN32
    std::ranges::replace(name, '\\', '/');  // git for Windows leaves no escape in one it normalizes
#endif
    if (!git_absolute_(name)) {
      return git_normal_name_(name);
    }
    size_t root = name.find('/') + 1;  // `/` or `X:/`
#ifdef _WIN32
    if (name.starts_with("//")) {
      const size_t share = name.find('/', name.find('/', 2) + 1);  // `//server/share/`, whole where it ends before
      root = share < 3 || share == std::string::npos ? name.size() : share + 1;
    }
#endif
    std::string rest = name.substr(root);
    std::string top = settings.top;
    if (!git_normal_name_(rest) || top.empty()) {
      return false;
    }
    const bool folder = rest.ends_with('/');
    rest.resize(rest.size() - (folder ? 1 : 0));
    name.replace(root, std::string::npos, rest);
    GitNameComposer(settings.config.precomposeUnicode).compose(top);
    if (!GitAskedPaths(top, top, settings.config.ignoreCase == 1, settings.config.precomposeUnicode).take(name)) {
      return false;
    }
    name.erase(0, watch_below_len(top));
    name += folder && !name.empty() ? "/" : "";
    return true;
  }

  /** The names a call is given in `folders`, as git takes them from the top: `.`, `..` and empty parts taken off, an
   *  absolute one placed by the top it leads into. Each is placed and checked before any is dropped, so one git refuses
   *  fails the call whatever comes beside it. */
  struct GitFolderNames {
    std::vector<std::string> given;
    bool listed = false;  // else everything is asked for
    bool keep = false;  // the names beside everything stay: they have git enter the folders on their way

    /** The names from the top into `folders`, `everything` set where one is the top or none are listed, the others
     *  then dropped unless `keep`; false where git refuses one: empty, out of the top by `..`, or absolute and
     *  leading elsewhere, or to no work tree. */
    bool place(GitRepository & repository, std::vector<std::string> & folders, bool & everything) const {
      folders = this->given;
      std::shared_ptr<const GitSettings> settings;
      for (std::string & folder : folders) {
        if (!git_absolute_(folder)) {
          if (folder.empty() || !git_normal_name_(folder)) {
            return false;
          }
          continue;
        }
        if (settings == nullptr && (settings = repository.open(GitConfigFiles::WORKTREE)) == nullptr) {
          return false;
        }
        if (!git_place_name_(folder, *settings)) {
          return false;
        }
      }
      everything = std::erase(folders, "") != 0 || !this->listed;
      if (everything && !this->keep) {
        folders.clear();
      }
      return true;
    }
  };

  /** The pathspecs of one call. Once read, any thread may ask. */
  class GitPathspecs : NonCopyable {
   public:
    /** How much of what a folder holds is asked for. */
    enum class Share : uint8_t { NONE, SOME, ALL };  // SOME: maybe none

    /** False where git fails, and for what is not covered: `prefix:` past a wildcard or with `icase`, and `attr:`
     *  unless `attributes` (judge() then given before a match). `specs`: one at least. */
    bool read(
      const std::vector<std::string> & specs,
      const GitSettings & settings,
      const GitPathspecEnv & env,
      bool attributes = false
    ) {
      if (env.refused) {
        return false;
      }
      GitNameComposer composer(settings.config.precomposeUnicode);
      this->items_.reserve(specs.size() + 1);
      bool takes = false;
      for (std::string spec : specs) {
        if (spec.empty() || spec.find('\0') != std::string::npos || !composer.compose(spec)) {
          return false;
        }
        Item item;
        if (!parse_(spec, settings, env, item) || (!attributes && !item.wanted.empty())) {
          return false;
        }
        for (Wanted & wanted : item.wanted) {
          const auto named = std::ranges::find(this->attributes_, wanted.name);
          wanted.slot = static_cast<size_t>(named - this->attributes_.begin());
          if (named == this->attributes_.end()) {
            this->attributes_.push_back(wanted.name);
          }
        }
        takes = takes || !item.excludes;
        this->items_.push_back(std::move(item));
      }
      if (!takes) {
        this->items_.emplace_back();  // all but those left out
      }
      this->findWithin_();
      return true;
    }

    /** Whether they are the one that asks for everything, or more than one of it. */
    bool everything() const noexcept {
      return std::ranges::all_of(this->items_, [](const Item & item) {
        return item.text.empty() && !item.excludes && item.wanted.empty();
      });
    }

    /** The attributes their `attr:` words ask about, each once. */
    const std::vector<std::string> & attributes() const noexcept { return this->attributes_; }

    /** Has `attr:` words match a path by the attributes() `values` resolve, of the work tree at `top`; told()
     *  false once one only git can tell was asked (one no line sets, the system's unread: attributesUnknown()). */
    void judge(GitAttributeValues & values, const std::string & top) {
      this->values_ = &values;
      this->top_ = top;
    }

    bool told() const noexcept { return this->told_; }

    /** Whether an entry of an index is asked for; `gitlink`: a submodule's. */
    bool matches(const std::string & name, bool gitlink) const {
      return this->any_([&](const Item & item) {
        return (item.holds(name) || (gitlink && item.names(name)) || item.globs(name)) && this->wants_(item, name);
      });
    }

    /** Whether an entry is as git compares two trees: in a folder whose name is the very text of a pathspec up to
     * there, wildcards too (`app/[id]/` of `app/[id]/ *.ts`), only what comes after it is matched. */
    bool matchesInTree(const std::string & name, bool gitlink) const {
      const size_t folder = name.rfind('/') + 1;
      const auto takes = [&](const Item & item) {
        if (item.holds(name) || (gitlink && item.names(name))) {
          return true;
        }
        if (folder <= item.plain || !item.continues(name, folder)) {
          return item.globs(name);
        }
        Item rest;
        // Of one whose only wildcard is one `*` git passes over the next byte for it, the `*` in the folder's name or
        // not
        const bool skips = item.wild == Wild::END && item.text[item.plain + 1] != '*';
        rest.text = (skips ? "*" : "") + item.text.substr(folder + (skips ? 1 : 0));
        rest.fold = item.fold;
        rest.glob = item.glob;
        setWild_(rest);
        return rest.globs(name.substr(folder));
      };
      // git's tree_entry_interesting asks the attributes of each file however it is reached
      return this->any_([&](const Item & item) {
        return takes(item) && this->wants_(item, name);
      });
    }

    /** How many of the entries below `folder`, `/` at its end or empty for the top, are asked for. */
    Share below(const std::string & folder) const {
      Share taken = Share::NONE;
      bool excludes = false;
      for (const Item & item : this->items_) {
        // what its attributes take is told file by file
        const Share share = item.wanted.empty() ? item.below(folder) : std::min(item.below(folder), Share::SOME);
        if (!item.excludes) {
          taken = std::max(taken, share);
        } else if (share == Share::ALL) {
          return Share::NONE;
        } else {
          excludes = excludes || share == Share::SOME;
        }
      }
      return excludes ? std::min(taken, Share::SOME) : taken;
    }

    /** Whether `name` starts as an item does up to its first wildcard, or that start as `name`: git's simplify_away,
     *  all it asks of an ignored folder found as it walks (of a repository until 2.98), an excluding item too. */
    bool nears(const std::string & name) const {
      return std::ranges::any_of(this->items_, [&](const Item & item) {
        return item.starts(name, std::min(item.plain, name.size()));
      });
    }

    /** What git status makes of the untracked `folder`, `/` at its end: ALL, one entry where a file in it is asked for;
     *  SOME, entered for what may be. It matches the name with that `/`, and the best of its matches holds. */
    Share untracked(const std::string & folder) const {
      const Rank best = this->rank_(folder);
      if (best == LEADS) {
        return std::min(this->below(folder), Share::SOME);  // git opens it, for nothing where that is NONE
      }
      return best == NO ? Share::NONE : Share::ALL;
    }

    /** Whether git status opens the untracked `folder`, `/` at its end: where untracked() is not NONE, and where a
     *  wildcard may match below it, as git guesses, though nothing can. */
    bool opens(const std::string & folder) const { return this->rank_(folder) != NO; }

    /** The folder all that is asked for lies in, `/` at its end, empty for the top: git status opens it by this name,
     *  whatever the disk has it spelled as. */
    const std::string & within() const noexcept { return this->within_; }

   private:
    enum Rank : uint8_t { NO, BELOW_ONE, LEADS, GLOB, SAME };

    /** untracked()'s best match of `folder`, NO where an excluding one matches. */
    Rank rank_(const std::string & folder) const {
      Rank best = NO;
      for (const Item & item : this->items_) {
        const Rank rank = item.holds(folder)     ? (item.text.size() == folder.size() ? SAME : BELOW_ONE)
          : item.globs(folder)                   ? GLOB
          : !item.excludes && item.leads(folder) ? LEADS
                                                 : NO;
        if (rank != NO && !this->wants_(item, folder)) {
          continue;  // git's treat_directory asks the folder's own attributes, its name with its `/`
        }
        if (item.excludes && rank != NO) {
          return NO;
        }
        best = std::max(best, rank);
      }
      return best;
    }

    /** Whether `takes` holds of one of the items, and of none that excludes. */
    template <typename Takes>
    bool any_(const Takes & takes) const {
      bool taken = false;
      for (const Item & item : this->items_) {
        if ((item.excludes || !taken) && takes(item)) {
          if (item.excludes) {
            return false;
          }
          taken = true;
        }
      }
      return taken;
    }

    enum class Wild : uint8_t {
      NONE,
      NEVER,  // brackets no name matches
      ALL,  // any name
      END,  // one that ends in `rest`
      NAME,  // `pattern` against the last name
      PATH,  // `pattern` against all
      TEXT,  // wildmatch of `rest`, where a `*` crosses `/`
    };

    /** What an `attr:` word asks of one attribute (match_pathspec_attrs). */
    struct Wanted {
      enum class Mode : uint8_t { SET, UNSET, UNSPECIFIED, VALUE };
      std::string name;
      size_t slot = 0;  // in attributes_
      Mode mode = Mode::SET;
      std::string value;  // VALUE's
    };

    /** One pathspec. */
    struct Item {
      std::string text;
      std::vector<Wanted> wanted;  // its `attr:` word's, each to hold of what it matches
      size_t plain = 0;  // its bytes before the first wildcard, equal in what it matches: the others are `wild`
      Wild wild = Wild::NONE;
      bool excludes = false;
      bool fold = false;
      bool glob = false;  // a `*` crosses no `/`
      bool open = true;  // what it matches may lie at any depth below `steps`
      std::vector<std::string> steps;  // the names of folders the wildcards lead through
      IgnorePattern pattern;
      std::string rest;

      /** Whether the first `size` bytes of `name` and the text are the same. */
      bool starts(const std::string & name, size_t size) const noexcept {
        return watch_equal_n(this->text.data(), name.data(), size, this->fold);
      }

      /** Whether the text, taken as it is, is `name` or a folder above it. */
      bool holds(const std::string & name) const noexcept {
        const size_t size = this->text.size();
        return size == 0 ||
          (size <= name.size() && this->starts(name, size) &&
           (size == name.size() || this->text.back() == '/' || name[size] == '/'));
      }

      /** Whether the text is `name` and a `/`. */
      bool names(const std::string & name) const noexcept {
        return this->text.size() == name.size() + 1 && this->text.back() == '/' && this->starts(name, name.size());
      }

      /** Whether the wildcards match `name`. */
      bool globs(const std::string & name) const noexcept {
        if (this->wild <= Wild::NEVER || name.size() < this->plain || !this->starts(name, this->plain)) {
          return false;
        }
        const char * left = name.c_str() + this->plain;
        const size_t size = name.size() - this->plain;
        switch (this->wild) {
          case Wild::NONE:
          case Wild::NEVER: return false;
          case Wild::ALL: return true;
          case Wild::END:
            return size >= this->rest.size() &&
              watch_equal_n(left + size - this->rest.size(), this->rest.data(), this->rest.size(), this->fold);
          case Wild::NAME: {
            const size_t slash = std::string_view(left, size).rfind('/');
            const size_t last = slash == std::string_view::npos ? 0 : slash + 1;
            return this->pattern.matches(left + last, size - last, this->fold);
          }
          case Wild::PATH: return this->pattern.matches(left, size, this->fold);
          case Wild::TEXT: break;
        }
        return ::wildmatch(this->rest.c_str(), left, this->fold ? WM_CASEFOLD : 0) == WM_MATCH;
      }

      /** Whether the text goes on from the folder in the first `size` bytes of `name`. */
      bool continues(const std::string & name, size_t size) const noexcept {
        return size <= this->text.size() && this->starts(name, size);
      }

      /** Whether git takes `folder`, not held, for one that may lead to a match: any the wildcards start in. */
      bool leads(const std::string & folder) const noexcept {
        return this->continues(folder, folder.size()) ||
          (this->wild != Wild::NONE && folder.size() > this->plain && this->starts(folder, this->plain));
      }

      Share below(const std::string & folder) const {
        if (this->holds(folder) || (this->wild == Wild::ALL && this->globs(folder))) {
          return Share::ALL;
        }
        return this->continues(folder, folder.size()) ||
            (this->wild > Wild::NEVER && this->leads(folder) && this->steps_(folder))
          ? Share::SOME
          : Share::NONE;
      }

      /** Whether the wildcards lead to what `folder` holds, longer than the plain bytes it starts with. */
      bool steps_(const std::string & folder) const {
        size_t at = this->plain;
        for (const std::string & step : this->steps) {
          const size_t end = folder.find('/', at);
          if (end == std::string::npos) {
            return true;
          }
          // wildmatch's flags are int macros
          // NOLINTNEXTLINE(bugprone-signed-bitwise)
          const int flags = WM_PATHNAME | (this->fold ? WM_CASEFOLD : 0);
          if (step != "*" && ::wildmatch(step.c_str(), folder.substr(at, end - at).c_str(), flags) != WM_MATCH) {
            return false;
          }
          at = end + 1;
        }
        return this->open || at == folder.size();
      }
    };

    /** The words before a name. */
    struct Magic {
      bool top = false;
      bool literal = false;
      bool glob = false;
      bool fold = false;
      bool excludes = false;
      int prefix = -1;  // below 0: none
      int attrs = 0;  // `attr:` words
      std::string_view attr;  // the last one's text after `attr:`
    };

    /** `:(word,word)` taken off `spec`. */
    static bool words_(std::string_view & spec, Magic & magic) {
      for (size_t at = 2;;) {
        size_t end = at;  // as strcspn_escaped: past an escaped byte
        while (end < spec.size() && spec[end] != ',' && spec[end] != ')') {
          end += spec[end] == '\\' && end + 1 < spec.size() ? 2 : 1;
        }
        if (end >= spec.size()) {
          return false;
        }
        const std::string_view word = spec.substr(at, end - at);
        if (word.starts_with("attr:")) {
          magic.attr = word.substr(5);
          ++magic.attrs;
        } else if (word.starts_with("prefix:")) {
          const std::string number(word.substr(7));
          char * past = nullptr;
          magic.prefix = static_cast<int>(std::strtol(number.c_str(), &past, 10));
          if (*past != '\0') {
            return false;
          }
        } else if (word == "top") {
          magic.top = true;
        } else if (word == "literal") {
          magic.literal = true;
        } else if (word == "glob") {
          magic.glob = true;
        } else if (word == "icase") {
          magic.fold = true;
        } else if (word == "exclude") {
          magic.excludes = true;
        } else if (!word.empty() && word != "attr") {
          return false;
        }
        at = end + 1;
        if (spec[end] == ')') {
          spec.remove_prefix(at);
          return true;
        }
      }
    }

    /** `:` and its marks taken off `spec`. */
    static bool marks_(std::string_view & spec, Magic & magic) {
      size_t at = 1;
      for (; at < spec.size() && spec[at] != ':'; ++at) {
        if (spec[at] == '/') {
          magic.top = true;
        } else if (spec[at] == '!' || spec[at] == '^') {
          magic.excludes = true;
        } else if (std::string_view("\"#%&',-;<=>@_`~").find(spec[at]) != std::string_view::npos) {
          return false;  // kept by git for others
        } else {
          break;
        }
      }
      spec.remove_prefix(at + (at < spec.size() && spec[at] == ':' ? 1 : 0));
      return true;
    }

    static bool parse_(std::string_view spec, const GitSettings & settings, const GitPathspecEnv & env, Item & item) {
      Magic magic;
      if (spec[0] == ':' && !env.literal && !(spec.starts_with(":(") ? words_(spec, magic) : marks_(spec, magic))) {
        return false;
      }
      const bool glob = magic.glob || (env.glob && !magic.literal);
      const bool literal = magic.literal || env.literal || (env.noglob && !magic.glob);
      item.text = spec;
      if ((literal && glob) || (!magic.top && magic.prefix < 0 && !git_place_name_(item.text, settings))) {
        return false;
      }
      if (magic.attrs > 1 || (magic.attrs == 1 && !wanted_(magic.attr, item.wanted))) {
        return false;  // git dies
      }
      item.excludes = magic.excludes;
      item.fold = magic.fold || env.icase;
      item.glob = glob;
      item.plain = item.text.size();
      if (!literal) {
        setWild_(item);
      }
      return magic.prefix <= 0 || (!item.fold && static_cast<size_t>(magic.prefix) <= item.plain);
    }

    /** The attributes an `attr:` word's `text` asks about into `out`, none of one of spaces alone, as
     *  parse_pathspec_attr_match reads it; false where git dies, and for a built-in one, whose state git makes. */
    static bool wanted_(std::string_view text, std::vector<Wanted> & out) {
      if (text.empty()) {
        return false;
      }
      for (size_t at = 0; at < text.size();) {
        const size_t end = std::min(text.find(' ', at), text.size());
        std::string_view part = text.substr(at, end - at);
        at = end + 1;
        if (part.empty()) {
          continue;
        }
        Wanted & wanted = out.emplace_back();
        if (part[0] == '!' || part[0] == '-') {
          wanted.mode = part[0] == '!' ? Wanted::Mode::UNSPECIFIED : Wanted::Mode::UNSET;
          part.remove_prefix(1);
        } else if (const size_t equals = part.find('='); equals != std::string_view::npos) {
          wanted.mode = Wanted::Mode::VALUE;
          for (size_t i = equals + 1; i < part.size(); ++i) {
            if (part[i] == '\\' && ++i == part.size()) {
              return false;
            }
            const char byte = part[i];
            const bool alnum =
              (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') || (byte >= '0' && byte <= '9');
            if (!alnum && byte != ',' && byte != '-' && byte != '_') {
              return false;
            }
            wanted.value += byte;
          }
          part = part.substr(0, equals);
        }
        wanted.name = part;
        if (!git_attribute_name_valid(part) || part.starts_with(GIT_ATTRIBUTE_RESERVED)) {
          return false;
        }
      }
      return true;
    }

    /** Whether the attributes of `name`, a folder's where it ends in `/`, are as `item`'s `attr:` word asks
     *  (match_pathspec_attrs); from any thread. */
    bool wants_(const Item & item, const std::string & name) const {
      if (item.wanted.empty()) {
        return true;
      }
      const std::scoped_lock lock(this->lock_);  // the HEAD and untracked tasks of git status ask at once
      if (name != this->resolved_) {
        this->resolved_ = name;
        const bool folder = name.ends_with('/');
        this->resolves_ = this->values_ != nullptr &&
          this->values_->resolve(
            watch_child_path(this->top_, std::string_view(name).substr(0, name.size() - (folder ? 1 : 0))), folder
          );
        this->told_ = this->told_ && this->resolves_;
      }
      return this->resolves_ && std::ranges::all_of(item.wanted, [this](const Wanted & wanted) {
               // git tells set, unset and unspecified from a value by the pointer, as GitAttributeValues keeps them
               const std::string_view state = this->values_->state(wanted.slot);
               const char * const at = state.data();
               const bool unspecified = at == nullptr || at == GIT_ATTRIBUTE_UNSPECIFIED.data();
               if (unspecified && this->values_->attributesUnknown()) {
                 this->told_ = false;
               }
               switch (wanted.mode) {
                 case Wanted::Mode::SET: return at == GIT_ATTRIBUTE_SET.data();
                 case Wanted::Mode::UNSET: return at == GIT_ATTRIBUTE_UNSET.data();
                 case Wanted::Mode::UNSPECIFIED: return unspecified;
                 case Wanted::Mode::VALUE:
                   return !unspecified && at != GIT_ATTRIBUTE_SET.data() && at != GIT_ATTRIBUTE_UNSET.data() &&
                     state == wanted.value;
               }
               return false;
             });
    }

    /** The wildcards of `item`, its text and glob set. */
    static void setWild_(Item & item) {
      item.plain = std::min(item.text.find_first_of("*?[\\"), item.text.size());
      const std::string_view wild = std::string_view(item.text).substr(item.plain);
      if (wild.empty()) {
        return;
      }
      item.wild = Wild::NEVER;
      const size_t stars = std::min(wild.find_first_not_of('*'), wild.size());
      if (stars == wild.size() ? !item.glob || stars > 1 : item.glob && (wild == "**/*" || wild == "**/**")) {
        item.wild = Wild::ALL;
        return;
      }
      if (!item.glob) {
        if (stars != 0 && wild.find_first_of("*?[\\", stars) == std::string_view::npos) {
          item.wild = Wild::END;
          item.rest = wild.substr(stars);
        } else if (IgnorePattern::normalize(wild, item.rest, false)) {
          item.wild = Wild::TEXT;
        }
        return;
      }
      if (!item.pattern.parse(wild)) {
        return;
      }
      item.wild = !item.pattern.anchored && wild.find('/') != std::string_view::npos ? Wild::NAME : Wild::PATH;
      if (wild.find_first_of("[\\") != std::string_view::npos) {
        return;  // a `/` may be in brackets
      }
      for (size_t at = 0;;) {
        const size_t end = wild.find('/', at);
        const std::string_view step = wild.substr(at, end - at);
        item.open = step.find("**") != std::string_view::npos;
        if (item.open || end == std::string_view::npos) {
          return;
        }
        item.steps.emplace_back(step);
        at = end + 1;
      }
    }

    void findWithin_() {
      const Item * first = nullptr;
      size_t size = 0;
      for (const Item & item : this->items_) {
        if (item.excludes) {
          continue;
        }
        const size_t plain = item.fold ? 0 : item.plain;
        if (first == nullptr) {
          first = &item;
          size = plain;
          continue;
        }
        size = std::min(size, plain);
        const auto begin = first->text.begin();
        size = static_cast<size_t>(
          std::mismatch(begin, begin + static_cast<ptrdiff_t>(size), item.text.begin()).first - begin
        );
      }
      this->within_.assign(first->text, 0, size);
      this->within_.resize(this->within_.rfind('/') + 1);
    }

    std::vector<Item> items_;
    std::string within_;
    std::vector<std::string> attributes_;
    GitAttributeValues * values_ = nullptr;  // judge()'s, which these alone resolve
    std::string top_;
    mutable bool told_ = true;
    mutable std::mutex lock_;  // of values_ and the three below
    mutable std::string resolved_;  // the last name values_ resolved
    mutable bool resolves_ = false;  // whether it did
  };

  /** `specs` read into `out`, `asked` set to it unless they ask for everything; false as GitPathspecs::read. */
  inline bool git_pathspecs_(
    const std::vector<std::string> & specs,
    const GitSettings & settings,
    const GitPathspecEnv & env,
    GitPathspecs & out,
    const GitPathspecs *& asked,
    bool attributes = false
  ) {
    if (specs.empty()) {
      return true;
    }
    if (!out.read(specs, settings, env, attributes)) {
      return false;
    }
    asked = out.everything() ? nullptr : &out;
    return true;
  }

  /** Pathspecs asked about the entries of an index, or with `inTree` a tree's, in their order: each folder once. */
  class GitPathspecEntries : NonCopyable {
   public:
    explicit GitPathspecEntries(const GitPathspecs & specs, bool inTree = false) :
      specs_(specs), share_(specs.below(std::string())), inTree_(inTree) {}

    /** GitPathspecs::matches, or matchesInTree. */
    bool hold(std::string_view name, bool gitlink) {
      const std::string_view folder = name.substr(0, name.rfind('/') + 1);
      if (folder != this->folder_) {
        this->folder_ = folder;
        this->share_ = this->specs_.below(this->folder_);
      }
      if (this->share_ != GitPathspecs::Share::SOME) {
        return this->share_ == GitPathspecs::Share::ALL;
      }
      this->name_.assign(name);
      return this->inTree_ ? this->specs_.matchesInTree(this->name_, gitlink)
                           : this->specs_.matches(this->name_, gitlink);
    }

   private:
    const GitPathspecs & specs_;
    GitPathspecs::Share share_;  // of the last entry's folder
    bool inTree_;
    std::string folder_;
    std::string name_;
  };

}  // namespace fast_fs_hash

#endif
