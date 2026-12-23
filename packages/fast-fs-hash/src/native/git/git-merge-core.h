/**
 * git-merge-core.h — the tree a merge gives, as git merge-tree --write-tree does, by one walk of the three trees. Told
 * where the answer needs no renames followed, no driver run and no several bases merged; else only git can tell. Its
 * rules come from runs beside git 2.98 and from its documentation, not from its sources.
 */

#ifndef _FAST_FS_HASH_GIT_MERGE_CORE_H
#define _FAST_FS_HASH_GIT_MERGE_CORE_H

#include "core/NonCopyable.h"
#include "core/Sha.h"
#include "git/GitRepository.h"
#include "git/git-attribute-core.h"
#include "git/git-config-files.h"
#include "git/git-diff-core.h"
#include "git/git-files.h"
#include "git/git-limits.h"
#include "git/git-lines-core.h"
#include "git/git-merge-text-core.h"
#include "git/git-objects-core.h"
#include "git/git-rename-core.h"
#include "git/git-repository-core.h"
#include "git/git-write-objects-core.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <deque>
#include <memory>
#include <string>
#include <string_view>
#include <system_error>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A merge of three trees. */
  class GitTreeMerge : NonCopyable {
   public:
    using Oid = std::array<uint8_t, GIT_OID_MAX>;

    std::vector<std::string> conflicts;  // the paths, in git's order
    std::vector<GitNewObject> made;  // where kept: the merged texts and trees, each after what it names

    /** `settings`: of the whole config; `keeps`: fills `made`. */
    GitTreeMerge(
      GitRepository & repository,
      GitRepositoryObjects & objects,
      const std::shared_ptr<const GitSettings> & settings,
      const GitMergeMarks & marks,
      bool keeps
    ) :
      repository_(repository),
      objects_(objects),
      store_(*objects.store),
      settings_(*settings),
      marks_(marks),
      keeps_(keeps) {}

    /** The tree of `ours` and `theirs`, trees both made from `base`, into `out`; false where only git can tell. */
    bool run(const Oid & base, const Oid & ours, const Oid & theirs, Oid & out) {
      const auto root = [](const Oid & oid) {
        return Item{.mode = GIT_MODE_FOLDER, .oid = oid.data()};
      };
      // Walked though two be equal: git writes the root anew, whatever modes it had
      this->folders_.push_back({.sides = {root(base), root(ours), root(theirs)}});
      const bool alike = this->sameOid_(ours.data(), theirs.data());  // so whatever one renamed, the other did
      for (size_t i = 0; i < this->folders_.size(); ++i) {  // each adds those below it the sides changed apart
        if (!this->walk_(this->folders_[i])) {
          return false;
        }
      }
      if (
        !this->belowAsWritten_(OURS) || !this->belowAsWritten_(THEIRS) ||
        !(alike || (this->unrenamed_(base, OURS, ours) && this->unrenamed_(base, THEIRS, theirs))) ||
        !this->mergeTexts_() || !std::ranges::all_of(this->conflicts, git_is_utf8_)
      ) {
        return false;
      }
      std::ranges::sort(this->conflicts);
      for (size_t i = this->folders_.size(); i-- > 0;) {
        this->build_(this->folders_[i]);
      }
      out = this->folders_.front().oid;
      return true;
    }

   private:
    enum Which : uint8_t { BASE, OURS, THEIRS };

    /** What one tree has under a name; of mode 0: nothing. */
    struct Item {
      uint32_t mode = 0;
      const uint8_t * oid = nullptr;

      bool isFolder() const noexcept { return this->mode == GIT_MODE_FOLDER; }
      bool isFile() const noexcept { return this->mode != 0 && !this->isFolder(); }
      bool isRegular() const noexcept { return (this->mode & 0170000U) == 0100000U; }
    };

    struct Folder;

    struct Entry {
      std::string_view name;
      Item item;
      const Folder * below = nullptr;  // a folder merged: gone where nothing is left in it
    };

    /** A folder the sides changed apart. */
    struct Folder {
      std::string path;  // from the top, a `/` at its end; empty: the top
      size_t depth = 0;
      Item sides[3];
      GitObject trees[3];  // what the names and ids of its entries lie in
      std::vector<Entry> entries;  // the merged ones
      Oid oid{};  // once built
    };

    /** A file whose text both sides changed; `base` null: both added it. */
    struct Text {
      std::string path;
      const uint8_t * base;
      const uint8_t * ours;
      const uint8_t * theirs;
      uint32_t marker = GitMergeMarks::SIZE;
      Oid oid{};  // once merged
    };

    /** A folder taken by its id, and the base's of its name. */
    struct Taken {
      Oid oid{};
      Oid base{};
      bool based = false;
    };

    using Names = std::unordered_set<std::string>;

    bool sameOid_(const uint8_t * left, const uint8_t * right) const noexcept {
      return std::memcmp(left, right, this->store_.oidSize()) == 0;
    }

    bool same_(const Item & left, const Item & right) const noexcept {
      return left.mode == right.mode && (left.mode == 0 || this->sameOid_(left.oid, right.oid));
    }

    /** Adds the entries of `tree` to `out`; false where git may fail on it: no tree (then `oid`, where given, is told
     *  as damaged), out of git's order, or an entry of the null id. `asWritten`: whether git would write these bytes
     * for these entries: false for the modes old git wrote, or an empty folder. */
    bool entries_(const GitObject & tree, const uint8_t * oid, std::vector<Entry> & out, bool & asWritten) {
      static constexpr uint8_t NO_OID[GIT_OID_MAX] = {};
      const uint8_t * at = tree.bytes.get();
      const uint8_t * const end = at + tree.size;
      asWritten = true;
      while (at != end) {
        const auto * const start = reinterpret_cast<const char *>(at);
        GitTreeEntry entry;
        if (!git_next_tree_entry_(at, end, this->store_.oidSize(), entry)) [[unlikely]] {
          if (oid != nullptr) {
            this->store_.unparsed(oid);
          }
          return false;
        }
        const Entry next{.name = entry.name, .item = {.mode = entry.mode, .oid = entry.oid}};
        if (this->sameOid_(entry.oid, NO_OID) || (!out.empty() && !before_(out.back(), next))) {
          return false;
        }
        char mode[8];
        const size_t digits = mode_(entry.mode, mode);
        const std::string_view written(start, static_cast<size_t>(entry.name.data() - 1 - start));
        asWritten = asWritten && written == std::string_view(mode, digits) &&
          !(next.item.isFolder() && this->store_.isEmptyTree(entry.oid));
        out.push_back(next);
      }
      return true;
    }

    /** A mode's digits into `out`, as git writes them; how many. */
    static size_t mode_(uint32_t mode, char (&out)[8]) noexcept {
      return static_cast<size_t>(std::to_chars(out, out + sizeof(out), mode, 8).ptr - out);
    }

    /** Sorts entries by their names alone; false where two have one: a file and a folder need not be neighbours. */
    static bool byName_(std::vector<Entry> & entries) {
      if (!std::ranges::is_sorted(entries, {}, &Entry::name)) {
        std::ranges::sort(entries, {}, &Entry::name);
      }
      return std::ranges::adjacent_find(entries, {}, &Entry::name) == entries.end();
    }

    /** The entries of the folder `oid`, whose names and ids lie in `tree`, into `out`; false where git may write it
     *  otherwise than it is. */
    bool asWritten_(const uint8_t * oid, GitObject & tree, std::vector<Entry> & out) {
      bool asWritten = false;
      return this->store_.read(oid, tree) && tree.type == GIT_OBJECT_TREE && tree.size != 0 &&
        this->entries_(tree, nullptr, out, asWritten) && asWritten && byName_(out);
    }

    /** Whether git writes the folders a side changed below those taken from it as they are. It goes into them where the
     *  side lacks a file or folder of the base, which may be under another name there. */
    bool belowAsWritten_(Which which) {
      if (!this->lacks_[which]) {
        return true;
      }
      std::vector<Taken> & left = this->taken_[which];
      while (!left.empty()) {
        const Taken folder = left.back();
        left.pop_back();
        GitObject trees[2];
        std::vector<Entry> was;
        std::vector<Entry> is;
        bool any = false;
        if (
          !this->asWritten_(folder.oid.data(), trees[0], is) ||
          (folder.based &&
           (!this->store_.read(folder.base.data(), trees[1]) || trees[1].type != GIT_OBJECT_TREE ||
            !this->entries_(trees[1], nullptr, was, any) || !byName_(was)))
        ) {
          return false;
        }
        for (const Entry & entry : is) {
          if (entry.item.isFolder()) {
            const auto at = std::ranges::lower_bound(was, entry.name, {}, &Entry::name);
            const Item base = at != was.end() && at->name == entry.name ? at->item : Item();
            if (!this->same_(entry.item, base)) {
              left.push_back(this->takenOf_(entry.item, base));
            }
          }
        }
      }
      return true;
    }

    /** The entries of a side's folder, by their names alone; false where it does not read. */
    bool read_(Folder & folder, Which which, std::vector<Entry> & out) {
      const Item & side = folder.sides[which];
      if (side.mode == 0) {
        return true;
      }
      GitObject & tree = folder.trees[which];
      Oid oid;
      if (!this->store_.readTree(side.oid, tree, oid.data(), false, !folder.path.empty())) {
        return false;
      }
      bool asWritten = false;  // no matter: build_ writes it anew
      return this->entries_(tree, oid.data(), out, asWritten) && byName_(out);
    }

    bool walk_(Folder & folder) {
      static constexpr Which ALL[] = {BASE, OURS, THEIRS};
      if (this->store_.deeper(folder.depth)) [[unlikely]] {
        return false;
      }
      std::vector<Entry> sides[3];
      size_t next[3] = {};
      for (const Which which : ALL) {
        if (!this->read_(folder, which, sides[which])) {
          return false;
        }
      }
      for (;;) {
        const std::string_view * first = nullptr;
        for (const Which which : ALL) {
          if (next[which] != sides[which].size()) {
            const std::string_view & name = sides[which][next[which]].name;
            first = first == nullptr || name < *first ? &name : first;
          }
        }
        if (first == nullptr) {
          return true;
        }
        Item items[3];
        for (const Which which : ALL) {
          if (next[which] != sides[which].size() && sides[which][next[which]].name == *first) {
            items[which] = sides[which][next[which]++].item;
          }
        }
        if (!this->settle_(folder, *first, items[BASE], items[OURS], items[THEIRS])) {
          return false;
        }
      }
    }

    static bool take_(Folder & folder, std::string_view name, const Item & item) {
      if (item.mode != 0) {
        folder.entries.push_back({.name = name, .item = item});
      }
      return true;
    }

    Taken takenOf_(const Item & folder, const Item & base) const {
      Taken taken{.based = base.isFolder()};
      std::memcpy(taken.oid.data(), folder.oid, this->store_.oidSize());
      if (taken.based) {
        std::memcpy(taken.base.data(), base.oid, this->store_.oidSize());
      }
      return taken;
    }

    /** take_() of what the side `which` changed, or both alike; false for a folder git may write anew. */
    bool takeChanged_(Folder & folder, std::string_view name, const Item & item, const Item & base, Which which) {
      if (item.isFolder()) {
        GitObject tree;
        std::vector<Entry> entries;
        if (!this->asWritten_(item.oid, tree, entries)) {
          return false;
        }
        this->taken_[which].push_back(this->takenOf_(item, base));
      }
      return take_(folder, name, item);
    }

    /** What the merge has under a name; false where only git can tell. */
    bool settle_(Folder & folder, std::string_view name, const Item & base, const Item & ours, const Item & theirs) {
      this->lacks_[OURS] =
        this->lacks_[OURS] || (base.mode != 0 && (ours.mode == 0 || ours.isFolder() != base.isFolder()));
      this->lacks_[THEIRS] =
        this->lacks_[THEIRS] || (base.mode != 0 && (theirs.mode == 0 || theirs.isFolder() != base.isFolder()));
      if (this->same_(ours, theirs)) {
        // A file neither has any longer may be under another name on one side
        if (base.isFolder() && !this->same_(ours, base)) {
          this->alikeBelow_.push_back(folder.path + std::string(name) + "/");
        } else if (base.isFile() && !ours.isFile()) {
          this->bothLack_.insert(folder.path + std::string(name));
        }
        return this->same_(ours, base) ? take_(folder, name, ours) : this->takeChanged_(folder, name, ours, base, OURS);
      }
      if (const bool byTheirs = this->same_(ours, base); byTheirs || this->same_(theirs, base)) {
        // Added in a folder the other side has no longer: git takes it for moved, or tells a conflict
        const Which other = byTheirs ? OURS : THEIRS;
        const bool gone = folder.sides[BASE].mode != 0 && folder.sides[other].mode == 0;
        return (base.mode != 0 || !gone) &&
          this->takeChanged_(folder, name, byTheirs ? theirs : ours, base, byTheirs ? THEIRS : OURS);
      }
      if (!base.isFile() && !ours.isFile() && !theirs.isFile()) {
        Folder & below = this->folders_.emplace_back();
        below.path = folder.path + std::string(name) + "/";
        below.depth = folder.depth + 1;
        below.sides[BASE] = base;
        below.sides[OURS] = ours;
        below.sides[THEIRS] = theirs;
        const Item item{.mode = GIT_MODE_FOLDER, .oid = below.oid.data()};
        folder.entries.push_back({.name = name, .item = item, .below = &below});
        return true;
      }
      if (base.isFolder() || ours.isFolder() || theirs.isFolder()) {
        return false;  // git gives one of the two another name
      }
      return ours.mode == 0 || theirs.mode == 0 ? this->settleDeleted_(folder, name, base, ours, theirs)
                                                : this->settleChanged_(folder, name, base, ours, theirs);
    }

    /** settle_() of a file one side deleted and the other changed: a conflict, whatever -X says. */
    bool settleDeleted_(
      Folder & folder, std::string_view name, const Item & base, const Item & ours, const Item & theirs
    ) {
      const Item & kept = ours.mode == 0 ? theirs : ours;
      if (base.mode == GIT_MODE_GITLINK || kept.mode == GIT_MODE_GITLINK) {
        return false;
      }
      this->conflicts.push_back(folder.path + std::string(name));
      this->deleted_[ours.mode == 0 ? OURS : THEIRS].insert(this->conflicts.back());
      return take_(folder, name, kept);
    }

    /** settle_() of a file both sides changed or added. */
    bool settleChanged_(
      Folder & folder, std::string_view name, const Item & base, const Item & ours, const Item & theirs
    ) {
      const bool added = base.mode == 0;
      if (!ours.isRegular() || !theirs.isRegular() || (added ? ours.mode != theirs.mode : !base.isRegular())) {
        return false;
      }
      const uint32_t mode = ours.mode != base.mode ? ours.mode : theirs.mode;
      if (!added && (this->sameOid_(ours.oid, theirs.oid) || this->sameOid_(theirs.oid, base.oid))) {
        return take_(folder, name, {.mode = mode, .oid = ours.oid});
      }
      if (!added && this->sameOid_(ours.oid, base.oid)) {
        return take_(folder, name, {.mode = mode, .oid = theirs.oid});
      }
      std::string path = folder.path + std::string(name);
      if (added) {
        this->added_.insert(path);
      }
      this->texts_.push_back({.path = std::move(path), .base = base.oid, .ours = ours.oid, .theirs = theirs.oid});
      return take_(folder, name, {.mode = mode, .oid = this->texts_.back().oid.data()});
    }

    /** Whether no rename on the side `which`, whose tree is `side`, decides anything: none of a file it deleted that
     *  the other side did not leave as it was, none onto a file both sides added. False too where only git can tell. */
    bool unrenamed_(const Oid & base, Which which, const Oid & side) {
      const Names & deleted = this->deleted_[which];
      const bool sources = !deleted.empty() || !this->bothLack_.empty() || !this->alikeBelow_.empty();
      if (!sources && this->added_.empty()) {
        return true;
      }
      GitDiffOptions options{.side = GitDiffSide::REVISION, .detect = GitDetect::RENAMES};
      git_append_hex_(options.from, base.data(), this->store_.oidSize());
      git_append_hex_(options.to, side.data(), this->store_.oidSize());
      GitDiffRecords changes;
      if (!GitTreeDiff(this->repository_, this->objects_, options).collect(changes)) {
        return false;
      }
      const auto isSource = [&](const std::string & name) {
        return deleted.contains(name) || this->bothLack_.contains(name) ||
          std::ranges::any_of(this->alikeBelow_, [&name](const std::string & folder) {
                 return name.starts_with(folder);
               });
      };
      return this->unpaired_(
               options,
               changes,
               [&](char status, const std::string & name) {
                 return status == 'A' || (status == 'D' && isSource(name));
               }
             ) &&
        this->unpaired_(options, changes, [&](char status, const std::string & name) {
          return status == 'D' || (status == 'A' && this->added_.contains(name));
        });
    }

    /** Whether git finds no rename among those of `changes` that `asks` picks. */
    template <typename Asks>
    bool unpaired_(const GitDiffOptions & options, GitDiffRecords changes, const Asks & asks) {
      std::erase_if(changes.list, [&](const GitDiffRecord & record) {
        return !asks(record.status, std::string(changes.nameOf(record)));
      });
      if (!GitRenames::pairs(changes, options.detect)) {
        return true;
      }
      const auto contents = [&](const std::vector<std::string> & names) {
        std::vector<GitRenames::Content> out;
        const auto settings = git_diff_settings_(this->repository_, options.side, options.status);
        for (const GitDiffDriver & driver :
             git_diff_drivers_(this->repository_, settings, this->objects_, options, names)) {
          out.push_back(driver.byConfig ? GitRenames::Content::UNKNOWN : driver.binary);  // git asks no config here
        }
        return out;
      };
      const long sameName = this->repository_.env.sameName;
      return GitRenames(this->store_, changes, options.detect, 0, sameName, false, contents, {}, {}).run() &&
        std::ranges::none_of(changes.list, [](const GitDiffRecord & record) {
               return record.source != GitDiffRecord::NONE;
             });
    }

    /** Reads what the config and the attributes say of the texts to merge; false where only git can tell. */
    bool readRules_() {
      const GitSettings & settings = this->settings_;
      bool converts = false;
      bool ownText = false;  // a driver named as git's own is asked first
      for (const auto & [key, value] : settings.entries.list) {
        if (key == "merge.default") {
          return false;  // a driver for every file
        }
        ownText = ownText || key.starts_with("merge.text.");
        if (key == "merge.renormalize") {
          converts = git_config_truth_(value).value_or(false);
        } else if (key == "merge.conflictstyle") {
          this->marksBase_ = value != "merge";
        }
      }
      if (converts || !settings.systemKnown) {
        return false;
      }
      // git reads no attributes of the trees merged, nor of the index
      const bool tree = settings.seesTree();
      const std::string top = tree ? git_diff_folder_(settings, GitDiffSide::REVISION, false) : std::string();
      const auto noIndex = [](const std::string &, std::string &) {
        return GitIndexCopy::NONE;
      };
      GitAttributeValues values(this->repository_, settings, top, noIndex, {"merge", "conflict-marker-size"}, tree);
      return std::ranges::all_of(this->texts_, [&](Text & text) {
        if (!values.resolve(watch_child_path(top, text.path))) {
          return false;
        }
        const std::string_view merge = values.state(0);
        const std::string_view size = values.state(1);
        const auto * const is = merge.data();  // the address: `merge=set` names a driver
        const bool plain = is == nullptr || is == GIT_ATTRIBUTE_UNSPECIFIED.data() || is == GIT_ATTRIBUTE_SET.data() ||
          (merge == "text" && !ownText);
        const bool told = (is != nullptr && size.data() != nullptr) || !values.attributesUnknown();
        return plain && told && readSize_(size, text.marker);
      });
    }

    /** A marker's size as conflict-marker-size has it, git's own where it is no number above 0; false for one too large
     *  to follow. */
    static bool readSize_(std::string_view state, uint32_t & out) noexcept {
      static constexpr int64_t MOST = 9999;
      state.remove_prefix(state.starts_with('+') ? 1 : 0);
      const char * const end = state.data() + state.size();
      int64_t size = 0;
      const auto read = std::from_chars(state.data(), end, size);
      if (read.ec == std::errc::result_out_of_range || size > MOST) {
        return false;
      }
      out = read.ec == std::errc() && read.ptr == end && size > 0 ? static_cast<uint32_t>(size) : GitMergeMarks::SIZE;
      return true;
    }

    bool mergeTexts_() {
      if (this->texts_.empty()) {
        return true;
      }
      if (!this->readRules_()) {
        return false;
      }
      GitTextMerge merge;
      std::string body;
      for (Text & text : this->texts_) {
        GitObject base;
        GitObject ours;
        GitObject theirs;
        if (
          (text.base != nullptr && !this->readBlob_(text.base, base)) || !this->readBlob_(text.ours, ours) ||
          !this->readBlob_(text.theirs, theirs) || GitLineDiff::isBinary(base.text(), ours.text()) ||
          GitLineDiff::isBinary(theirs.text(), {})
        ) {
          return false;
        }
        GitMergeMarks marks = this->marks_;
        marks.size = text.marker;
        body.clear();
        if (
          !merge.run(base.text(), ours.text(), theirs.text(), marks, body) ||
          (merge.conflicts != 0 && this->marksBase_) || (this->keeps_ && body.size() > git_size_limit_(GIT_LIMIT_LINES))
        ) {
          return false;
        }
        if (merge.conflicts != 0) {
          this->conflicts.push_back(text.path);
        }
        this->make_(GIT_OBJECT_BLOB, body, text.oid);
      }
      return true;
    }

    bool readBlob_(const uint8_t * oid, GitObject & out) {
      const bool read = this->store_.read(oid, out);
      if (read && out.type == GIT_OBJECT_BLOB) [[likely]] {
        return true;
      }
      this->store_.lost(oid, read);
      return false;
    }

    /** git's order of a tree's entries: a folder's name as if it ended in `/`. */
    static bool before_(const Entry & left, const Entry & right) noexcept {
      const size_t common = std::min(left.name.size(), right.name.size());
      const int order = left.name.substr(0, common).compare(right.name.substr(0, common));
      const auto after = [common](const Entry & entry) noexcept {
        return entry.name.size() > common ? static_cast<uint8_t>(entry.name[common])
                                          : static_cast<uint8_t>(entry.item.isFolder() ? '/' : '\0');
      };
      return order != 0 ? order < 0 : after(left) < after(right);
    }

    /** The tree of a folder's merged entries, those below it built. */
    void build_(Folder & folder) {
      std::erase_if(folder.entries, [](const Entry & entry) {
        return entry.below != nullptr && entry.below->entries.empty();
      });
      if (folder.entries.empty() && !folder.path.empty()) {
        return;  // no folder
      }
      std::ranges::sort(folder.entries, before_);
      std::string body;
      for (const Entry & entry : folder.entries) {
        char mode[8];
        const size_t digits = mode_(entry.item.mode, mode);
        body.append(mode, digits).append(1, ' ').append(entry.name).append(1, '\0');
        body.append(reinterpret_cast<const char *>(entry.item.oid), this->store_.oidSize());
      }
      this->make_(GIT_OBJECT_TREE, body, folder.oid);
    }

    /** The id of a new object into `oid`; `body` moved into `made` where that is kept, so that no text is held twice.
     */
    void make_(uint8_t type, std::string & body, Oid & oid) {
      std::string head(GIT_TYPE_NAMES[type]);
      head.append(" ").append(std::to_string(body.size())).append(1, '\0');
      Sha sha(this->store_.oidSize() == GIT_OID_MAX);
      sha.update(head.data(), head.size());
      sha.update(body.data(), body.size());
      sha.final(oid.data());
      if (this->keeps_) {
        body.insert(0, head);
        this->made.push_back({.type = type, .head = head.size(), .text = std::move(body), .oid = oid});
      }
    }

    GitRepository & repository_;
    GitRepositoryObjects & objects_;
    GitObjectStore & store_;
    const GitSettings & settings_;
    const GitMergeMarks & marks_;
    const bool keeps_;
    bool marksBase_ = false;  // merge.conflictStyle has a conflict show the base's text too
    std::deque<Folder> folders_;  // each after the one it is in; entries point into them
    std::deque<Text> texts_;
    std::vector<Taken> taken_[3];  // by OURS and THEIRS, one both have by OURS
    bool lacks_[3] = {};  // by OURS and THEIRS: whether something of the base is gone there
    Names deleted_[3];  // by OURS and THEIRS: the files deleted there and changed on the other side
    Names bothLack_;  // the files both sides deleted
    std::vector<std::string> alikeBelow_;  // the folders both changed or deleted alike, a `/` at their end
    Names added_;  // the files both added
  };

}  // namespace fast_fs_hash

#endif
