/**
 * git-history-core.h — a repository's commits by number (GitCommitTable), from its commit-graph where git uses one and
 * from their objects elsewhere, and the questions answered by walking them: merge bases, ancestors, ahead and behind,
 * a log. No answer hangs on the commits' clocks but the order git itself takes from them.
 */

#ifndef _FAST_FS_HASH_GIT_HISTORY_CORE_H
#define _FAST_FS_HASH_GIT_HISTORY_CORE_H

#include "core/NonCopyable.h"
#include "git/git-commit-graph-core.h"
#include "git/git-encoding-core.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "git/git-refs-core.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <iterator>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** What a question about one name or object comes to. */
  enum class GitFound : uint8_t {
    YES,
    NONE,  // there is no such thing
    OTHER,  // it leads to an object of another type
    LOST,  // it leads to a commit git fails to parse, its table holding an id of it as of another type
    MISTAKEN,  // an object replaces it of another type than what leads there says
    ENDED,  // git ends itself over the name, which it then reads no other way
    UNTOLD,  // only git can tell, as where an object does not read
  };

  /** The time in what follows a commit's parents, as git reads it to order by: 0 for none, one before 1970 wrapped. */
  inline uint64_t git_commit_time_(std::string_view text) noexcept {
    const size_t author = text.find('\n');
    if (!text.starts_with("author ") || author == std::string_view::npos) {
      return 0;
    }
    text.remove_prefix(author + 1);
    const size_t end = text.find('\n');
    if (!text.starts_with("committer ") || end == std::string_view::npos) {
      return 0;
    }
    text = text.substr(0, end);
    text.remove_prefix(text.rfind('>') + 1);  // 0 without one
    text.remove_prefix(std::min(text.find_first_not_of(" \t\r\v\f"), text.size()));
    const bool negative = text.starts_with('-');
    text.remove_prefix(negative ? 1 : 0);
    uint64_t time = 0;
    for (const char digit : text) {
      if (digit < '0' || digit > '9') {
        break;
      }
      const auto value = static_cast<uint64_t>(digit - '0');
      if (time > (UINT64_MAX - value) / 10) {
        return UINT64_MAX;
      }
      time = (time * 10) + value;
    }
    return negative ? 0 - time : time;
  }

  inline bool git_is_ascii_(std::string_view text) noexcept {
    return std::ranges::none_of(text, [](char byte) {
      return static_cast<unsigned char>(byte) >= 0x80;
    });
  }

  /** What a commit's message must hold, as git log -F --grep reads it: any line of the text asked, within a line. */
  class GitMessageFilter : NonCopyable {
   public:
    /** `encoding`: the one git log shows messages in, and so searches them in; empty: each in its own; none: it is not
     *  known, but one that has ASCII as it is. */
    GitMessageFilter(std::string_view asked, std::optional<std::string> encoding) :
      known_(encoding.has_value()),
      ascii_(git_is_ascii_(asked)),
      encoding_(std::move(encoding).value_or("UTF-8")),
      utf8_(git_is_utf8_name_(this->encoding_)) {
      for (size_t start = 0; start <= asked.size();) {
        const size_t end = std::min(asked.find('\n', start), asked.size());
        this->lines_.emplace_back(asked.substr(start, end - start));
        start = end + 1;
      }
    }

    /** Whether the commit of object text `commit` holds one; UNTOLD where only git can make its text another's. */
    GitFound find(std::string_view commit) {
      commit = commit.substr(0, commit.find('\0'));
      size_t end = commit.find("\n\n");
      constexpr std::string_view KEY = "\nencoding ";
      const size_t key = commit.substr(0, end).find(KEY);
      if (!this->known_ && (key != std::string_view::npos || !this->ascii_ || !git_is_ascii_(commit))) {
        return GitFound::UNTOLD;
      }
      if (key != std::string_view::npos || !this->utf8_) [[unlikely]] {
        std::string_view from = "UTF-8";
        if (key != std::string_view::npos) {
          from = commit.substr(key + KEY.size());
          from = from.substr(0, from.find('\n'));
        }
        if (from.empty() && !this->utf8_ && !this->encoding_.empty()) {
          return GitFound::UNTOLD;  // that of git's locale
        }
        if (!from.empty() && !this->encoding_.empty() && !git_same_encoding_(from, this->encoding_)) {
          if (!this->converter_ || this->from_ != from) {
            this->from_ = from;
            this->converter_.emplace(this->encoding_, this->from_);
          }
          size_t size = 0;
          const GitDecoded told = this->converter_->convert(commit, this->text_, size);
          if (told == GitDecoded::UNKNOWN) {
            return GitFound::UNTOLD;
          }
          if (told == GitDecoded::TEXT) {
            commit = std::string_view(this->text_.get(), size);
            commit = commit.substr(0, commit.find('\0'));
            end = commit.find("\n\n");
          }
        }
      }
      if (end == std::string_view::npos) {
        return GitFound::NONE;  // all of it is headers
      }
      const std::string_view message = commit.substr(end + 2);
      const bool held = std::ranges::any_of(this->lines_, [message](const std::string & line) {
        return message.find(line) != std::string_view::npos;
      });
      return held ? GitFound::YES : GitFound::NONE;
    }

   private:
    const bool known_;
    const bool ascii_;  // what is asked
    const std::string encoding_;
    const bool utf8_;
    std::vector<std::string> lines_;
    std::optional<GitConverter> converter_;  // from from_, the last commit's
    std::string from_;
    std::unique_ptr<char[]> text_;
  };

  /** Calls `take` with each id of the shallow file `path`, empty for none, and sets `there` where git reads one; false
   * at a line git fails on, and for a file past GIT_LIMIT_READ. */
  template <typename Take>
  bool git_read_shallow_(const std::string & path, size_t oidSize, bool & there, const Take & take) {
    static constexpr size_t LINE_MAX_SIZE = 1023;  // git reads no more at once
    std::string text;
    const GitFileRead got = path.empty() ? GitFileRead::ABSENT : git_read_(path, text);
    there = got == GitFileRead::READ;
    if (got == GitFileRead::LARGE) [[unlikely]] {
      return false;
    }
    for (size_t start = 0; start < text.size();) {
      uint8_t oid[GIT_OID_MAX];
      if (!git_parse_oid_(std::string_view(text).substr(start, oidSize * 2), oidSize, oid)) {
        return false;
      }
      take(oid);
      const size_t end = text.find('\n', start);
      start = std::min(end == std::string::npos ? text.size() : end + 1, start + LINE_MAX_SIZE);
    }
    return true;
  }

  /** Commits by number: in the commit-graph their positions there, and after those, each other one as it is met. */
  class GitCommitTable : NonCopyable {
   public:
    static constexpr uint64_t OUTSIDE = UINT64_MAX;  // the generation of a commit not in the graph

    /** Where git learns of commits beside their objects. */
    struct Sources {
      std::string grafts;  // the files' paths, empty for none
      std::string shallow;
      bool graph;  // core.commitGraph
      bool mapped = true;  // false: each commit from its object, for a few lookups, as opening the graph costs more
      /** The commit-graph of the objects folders given, for an id of the size given. */
      std::function<std::shared_ptr<const GitCommitGraph>(const std::vector<std::string> &, size_t)> openGraph;
    };

    GitCommitTable(GitObjectStore & objects, Sources sources) :
      objects_(objects), oidSize_(objects.oidSize()), sources_(std::move(sources)) {}

    /** Publishes the records the call made to the packs it read them from (GitKeptParses::merge). */
    ~GitCommitTable() {
      if (this->keptSet_ != nullptr) {
        this->keptSet_->kept()->merge(this->batch_);
      }
    }

    /** Reads the sources, once, before any commit is given; false where git fails at each commit it reads. */
    bool open() {
      if (!this->opened_) {
        this->opened_ = true;
        this->readable_ = this->openSources_();
      }
      return this->readable_;
    }

    /** Where objects are replaced, forgets the commits met and the types git's object table holds, as another run of
     * git has. */
    void forget() {
      if (this->opened_ && !this->objects_.plain()) {
        this->opened_ = false;
        this->nodes_.clear();
        this->ids_.clear();
        this->parents_.clear();
        this->slots_.clear();
      }
    }

    /** One past the highest number given. */
    uint32_t count() const noexcept { return this->graph_->count() + static_cast<uint32_t>(this->nodes_.size()); }

    /** The number of the commit `oid`, not looked at. */
    uint32_t number(const uint8_t * oid) {
      uint32_t at = 0;
      if (this->graph_->find(oid, at)) {
        return at;
      }
      if (this->nodes_.size() * 2 >= this->slots_.size()) {
        this->grow_();
      }
      uint32_t & slot = this->slotOf_(oid);
      if (slot == EMPTY) {
        slot = static_cast<uint32_t>(this->nodes_.size());
        this->nodes_.emplace_back();
        this->ids_.insert(this->ids_.end(), oid, oid + this->oidSize_);
      }
      return this->graph_->count() + slot;
    }

    const uint8_t * id(uint32_t commit) const noexcept {
      return this->inGraph(commit) ? this->graph_->id(commit)
                                   : this->ids_.data() + ((commit - this->graph_->count()) * this->oidSize_);
    }

    bool inGraph(uint32_t commit) const noexcept { return commit < this->graph_->count(); }

    /** Whether load() has made `commit` answer. */
    bool loaded(uint32_t commit) const noexcept {
      return this->inGraph(commit) || this->nodes_[commit - this->graph_->count()].loaded;
    }

    /** Whether git walks by generations, as it does wherever it reads a commit-graph. */
    bool graphed() const noexcept { return this->graph_->count() != 0; }

    /** Above that of each ancestor but for commits OUTSIDE, which no commit of the graph leads to. */
    uint64_t generation(uint32_t commit) const noexcept {
      return this->inGraph(commit) ? this->graph_->generation(commit) : OUTSIDE;
    }

    /** Makes time() and eachParent() of `commit`, a parent of one loaded, answer; false when its object is missing,
     *  no commit or does not parse, which fails the call as damaged but for one a graft names, or where only git can
     *  tell. */
    bool load(uint32_t commit) {
      if (this->inGraph(commit) || this->node_(commit).loaded) {
        return true;
      }
      const uint8_t * const id = this->id(commit);
      const GitKeptParses::Table * const table = this->records_();
      // a record kept with the packs tells what reading the object again would: they hold it while kept
      const std::string_view record = table == nullptr ? std::string_view() : table->find(id);
      bool loaded = false;
      if (!record.empty()) {
        RecordSource source(record, this->oidSize_);
        loaded = this->apply_(commit, source);
      } else {
        const bool read = this->objects_.read(id, this->object_);
        if (!read || this->object_.type != GIT_OBJECT_COMMIT) {
          if (!this->node_(commit).grafted) {
            this->objects_.lost(id, read);
          }
          return false;
        }
        if (!this->object_.packed || this->records_() == nullptr) {
          loaded = this->take_(commit, this->object_.text());
        } else {
          RecordingSource source(this->object_.text(), this->oidSize_, this->batch_.open(id, this->oidSize_));
          loaded = this->apply_(commit, source);
          source.finish();
          this->batch_.close();
        }
      }
      if (!loaded && !this->node_(commit).spoiled) {
        this->objects_.unparsed(id);
      }
      return loaded;
    }

    /** Has git's object table hold `oid` as of `type`, the type of the object read for it, where it holds none yet;
     *  false where it holds another. */
    bool hold(const uint8_t * oid, uint8_t type) {
      this->open();
      return this->typed_(this->number(oid), type);
    }

    uint64_t time(uint32_t commit) const noexcept {
      return this->inGraph(commit) ? this->graph_->time(commit) : this->nodes_[commit - this->graph_->count()].time;
    }

    /** The id of the tree of `commit`, loaded, into `oid`: read again from its object only where neither the graph nor
     *  a record kept with the packs tells it. False, the call failed as damaged, where that no longer reads. */
    bool tree(uint32_t commit, uint8_t * oid) {
      if (this->inGraph(commit)) {
        std::memcpy(oid, this->graph_->tree(commit), this->oidSize_);
        return true;
      }
      const uint8_t * const id = this->id(commit);
      const GitKeptParses::Table * const table = this->records_();
      const std::string_view record = table == nullptr ? std::string_view() : table->find(id);
      if (!record.empty()) {
        return RecordSource(record, this->oidSize_).tree(oid);
      }
      const bool read = this->objects_.read(id, this->object_);
      if (!read || this->object_.type != GIT_OBJECT_COMMIT) [[unlikely]] {
        this->objects_.lost(id, read);
        return false;
      }
      if (!TextSource(this->object_.text(), this->oidSize_).tree(oid)) [[unlikely]] {
        this->objects_.unparsed(id);
        return false;
      }
      return true;
    }

    /** Calls `each` with every parent's number, in order; false when the graph is damaged. */
    template <typename Each>
    bool eachParent(uint32_t commit, const Each & each) const {
      if (this->inGraph(commit)) {
        return this->graph_->eachParent(commit, each);
      }
      const Node & node = this->nodes_[commit - this->graph_->count()];
      for (uint32_t at = node.parents, end = at + (node.spoiled ? node.kept : node.parentCount); at < end; ++at) {
        each(this->parents_[at]);
      }
      return true;
    }

    /** The commit `oid` is, or leads to as a tag, into `commit`, loaded: one of the commit-graph by its word. */
    GitFound peel(const uint8_t * oid, uint32_t & commit) {
      const bool readable = this->open();
      uint8_t at[GIT_OID_MAX];
      std::memcpy(at, oid, this->oidSize_);
      GitObject object;
      GitChain chain = this->objects_.chain(at, false);
      uint8_t told = 0;
      for (size_t depth = 0; depth < GIT_CHAIN_MAX; ++depth) {
        // The graph knows a commit, not what the tag before says
        if ((told == 0 || told == GIT_OBJECT_COMMIT) && this->known_(at, commit)) {
          return GitFound::YES;
        }
        const bool read = this->objects_.read(at, object);
        this->objects_.hop(chain, at);
        if (!read) {
          this->objects_.misled(chain, at, depth, GitChainFault::GONE);
          return depth == 0 ? this->missing(at) : GitFound::UNTOLD;
        }
        if (told != 0 && told != object.type) [[unlikely]] {
          this->objects_.misled(chain, at, depth, GitChainFault::MISTYPED);
          return GitFound::MISTAKEN;
        }
        if (!this->typed_(this->number(at), object.type)) {
          return GitFound::MISTAKEN;
        }
        if (object.type == GIT_OBJECT_COMMIT) {
          if (!readable) {
            return GitFound::UNTOLD;
          }
          commit = this->number(at);
          if (this->inGraph(commit) || this->take_(commit, object.text())) {
            return GitFound::YES;
          }
          if (!this->node_(commit).spoiled) {
            this->objects_.unparsed(at);
            return GitFound::UNTOLD;
          }
          // git's parse_object gives none for a commit it fails to parse
          return depth != 0 ? GitFound::LOST : GitFound::MISTAKEN;
        }
        if (object.type != GIT_OBJECT_TAG) {
          return GitFound::OTHER;
        }
        if (!git_led_to_(object, this->oidSize_, at, told)) {
          this->objects_.unparsed(at);
          return GitFound::UNTOLD;
        }
      }
      return GitFound::UNTOLD;
    }

    /** Of one load() failed at: whether git finds no commit there, and goes on, as where a graft names one that is
     *  not there or what replaces it is no commit (one damage failed the call for answers alike). It ends where a
     *  replacement is missing, but for one a broken ref names. */
    bool isNone(uint32_t commit) {
      if (!this->inGraph(commit) && this->node_(commit).spoiled) {
        return true;
      }
      const uint8_t * const oid = this->id(commit);
      if (this->objects_.read(oid, this->object_)) {
        return this->object_.type != GIT_OBJECT_COMMIT;
      }
      const uint8_t * const real = this->objects_.real(oid);
      const bool ends = real == nullptr || (real != oid && std::any_of(real, real + this->oidSize_, [](uint8_t byte) {
                                              return byte != 0;
                                            }));
      return !ends && this->objects_.absent(oid);
    }

    /** Whether git failed to parse `commit`, keeping the parents eachParent() gives. */
    bool kept(uint32_t commit) const noexcept {
      return !this->inGraph(commit) && this->nodes_[commit - this->graph_->count()].spoiled;
    }

    /** What an object named that did not read comes to. */
    GitFound missing(const uint8_t * oid) const {
      return this->objects_.absent(oid) ? GitFound::NONE : GitFound::UNTOLD;
    }

    GitObjectStore & objects() const noexcept { return this->objects_; }

   private:
    static constexpr uint32_t EMPTY = UINT32_MAX;
    static constexpr uint8_t RECORD_TREE = 1;  // parse_()'s: its tree line read
    static constexpr uint8_t RECORD_WHOLE = 2;  // and each parent line

    struct Node {
      uint64_t time = 0;
      uint32_t parents = 0;  // where they start in parents_
      uint32_t parentCount = 0;
      uint32_t kept = 0;  // of those, where spoiled: the ones before the bad one
      bool loaded = false;
      bool told = false;  // its parents come from a graft or the shallow file, whatever its object says
      bool grafted = false;  // a graft names it a parent
      bool spoiled = false;  // git fails to parse it, and goes on as from no commit
      uint8_t type =
        0;  // the one git's object table holds for the id, from the first read or lookup this table makes; 0: none
    };

    bool openSources_() {
      const bool plain = this->objects_.plain();
      const bool grafted = this->readGrafts_();
      bool shallow = false;
      // git's register_shallow looks each id up as a commit: before the first object named, from
      // commit_graph_compatible, but where objects are replaced or core.commitGraph is off, at the first parse
      const bool now = plain && this->sources_.graph;
      this->shallowIds_.clear();
      const bool good =
        grafted && git_read_shallow_(this->sources_.shallow, this->oidSize_, shallow, [&](const uint8_t * oid) {
          const uint32_t commit = this->number(oid);
          Node & node = this->node_(commit);
          node.parentCount = 0;  // a graft's too
          node.told = true;
          if (now) {
            this->typed_(commit, GIT_OBJECT_COMMIT);
          } else {
            this->shallowIds_.push_back(commit);
          }
        });
      // git uses no commit-graph beside any of these
      if (good && plain && !shallow && this->nodes_.empty() && this->sources_.graph && this->sources_.mapped) {
        this->graph_ = this->sources_.openGraph(this->objects_.folders(), this->oidSize_);
      }
      return good;
    }

    /** Each line a commit's id and its parents', one space character between; git passes over any other line. False for
     * a file past GIT_LIMIT_READ. */
    bool readGrafts_() {
      std::string text;
      const GitFileRead got =
        this->sources_.grafts.empty() ? GitFileRead::ABSENT : git_read_(this->sources_.grafts, text);
      if (got != GitFileRead::READ) {
        return got != GitFileRead::LARGE;
      }
      const size_t hexSize = this->oidSize_ * 2;
      std::vector<std::array<uint8_t, GIT_OID_MAX>> oids;
      for (size_t start = 0, end = 0; start < text.size(); start = end + 1) {
        end = std::min(text.find('\n', start), text.size());
        std::string_view line = std::string_view(text).substr(start, end - start);
        line = line.substr(0, line.find_last_not_of(GIT_SPACE) + 1);
        line = line.substr(0, line.find('\0'));
        oids.clear();
        bool good = true;
        do {
          line.remove_prefix(oids.empty() ? 0 : 1);
          good = git_parse_oid_(line.substr(0, hexSize), this->oidSize_, oids.emplace_back().data());
          line.remove_prefix(std::min(line.size(), hexSize));
        } while (good && !line.empty() && GIT_SPACE.find(line.front()) != std::string_view::npos);
        if (!good || !line.empty()) {
          continue;
        }
        const uint32_t commit = this->number(oids.front().data());
        if (this->node_(commit).told) {
          continue;  // the first line of a commit counts
        }
        const auto parents = static_cast<uint32_t>(this->parents_.size());
        for (size_t i = 1; i < oids.size(); ++i) {
          const uint32_t parent = this->number(oids[i].data());
          this->node_(parent).grafted = true;
          this->parents_.push_back(parent);
        }
        Node & node = this->node_(commit);
        node.parents = parents;
        node.parentCount = static_cast<uint32_t>(oids.size() - 1);
        node.told = true;
      }
      return true;
    }

    /** The number of `oid` into `commit` where it is in the graph or loaded; else false. */
    bool known_(const uint8_t * oid, uint32_t & commit) noexcept {
      if (this->graph_->find(oid, commit)) {
        return true;
      }
      const uint32_t slot = this->slots_.empty() ? EMPTY : this->slotOf_(oid);
      if (slot == EMPTY || !this->nodes_[slot].loaded) {
        return false;
      }
      commit = this->graph_->count() + slot;
      return true;
    }

    Node & node_(uint32_t commit) noexcept { return this->nodes_[commit - this->graph_->count()]; }

    /** The number of `oid` where it has one, else EMPTY. */
    uint32_t find_(const uint8_t * oid) noexcept {
      uint32_t at = 0;
      if (this->graph_->find(oid, at)) {
        return at;
      }
      const uint32_t slot = this->slots_.empty() ? EMPTY : this->slotOf_(oid);
      return slot == EMPTY ? EMPTY : this->graph_->count() + slot;
    }

    /** Has git's object table hold `id` as of `type` where it holds none yet, as its lookups do; false where it holds
     *  another. */
    bool typed_(uint32_t id, uint8_t type) noexcept {
      if (this->inGraph(id)) {
        return type == GIT_OBJECT_COMMIT;
      }
      uint8_t & held = this->node_(id).type;
      held = held == 0 ? type : held;
      return held == type;
    }

    /** Fails the parse of `commit` as git's does, the first `kept` of its parents from `start` kept. */
    bool spoil_(uint32_t commit, uint32_t start, uint32_t kept) noexcept {
      Node & node = this->node_(commit);
      if (!node.told) {
        node.parents = start;
        node.parentCount = kept;
      }
      node.kept = kept;
      node.spoiled = true;
      return false;
    }

    /** A commit's text as take_ reads it: its tree, each parent, the time. */
    class TextSource {
     public:
      TextSource(std::string_view text, size_t oidSize) noexcept : text_(text), oidSize_(oidSize) {}

      /** The tree's id into `oid`; false where its line does not read. */
      bool tree(uint8_t * oid) noexcept {
        const size_t treeSize = 5 + (this->oidSize_ * 2) + 1;
        if (
          !this->text_.starts_with("tree ") || this->text_.size() < treeSize || this->text_[treeSize - 1] != '\n' ||
          !git_parse_oid_(this->text_.substr(5, this->oidSize_ * 2), this->oidSize_, oid)
        ) [[unlikely]] {
          return false;
        }
        this->text_.remove_prefix(treeSize);
        return true;
      }

      /** The next parent's id into `oid`: 1, 0 past the last, -1 at a line that does not read. */
      int parent(uint8_t * oid) noexcept {
        constexpr std::string_view KEY = "parent ";
        const size_t parentSize = KEY.size() + (this->oidSize_ * 2) + 1;
        if (this->text_.size() <= parentSize || !this->text_.starts_with(KEY)) {
          return 0;
        }
        if (
          this->text_[parentSize - 1] != '\n' ||
          !git_parse_oid_(this->text_.substr(KEY.size(), this->oidSize_ * 2), this->oidSize_, oid)
        ) [[unlikely]] {
          return -1;
        }
        this->text_.remove_prefix(parentSize);
        return 1;
      }

      uint64_t time() const noexcept { return git_commit_time_(this->text_); }

     private:
      std::string_view text_;
      size_t oidSize_;
    };

    /** A TextSource that appends what it reads to `out` as a record RecordSource reads: a byte of RECORD_ flags, the
     * time (8 bytes), then the tree's id and each parent's, up to a parent line that does not read. finish() reads what
     * its reader left. */
    class RecordingSource {
     public:
      RecordingSource(std::string_view text, size_t oidSize, std::string & out) :
        text_(text, oidSize), oidSize_(oidSize), out_(out), start_(out.size()) {
        out.append(1 + sizeof(uint64_t), '\0');
      }

      bool tree(uint8_t * oid) {
        if (!this->text_.tree(oid)) [[unlikely]] {
          this->done_ = true;
          return false;
        }
        this->out_[this->start_] = static_cast<char>(RECORD_TREE);
        this->out_.append(reinterpret_cast<const char *>(oid), this->oidSize_);
        return true;
      }

      int parent(uint8_t * oid) {
        const int got = this->text_.parent(oid);
        if (got > 0) {
          this->out_.append(reinterpret_cast<const char *>(oid), this->oidSize_);
        } else {
          this->done_ = true;
          if (got == 0) {
            this->time_ = this->text_.time();
            std::memcpy(this->out_.data() + this->start_ + 1, &this->time_, sizeof(this->time_));
            this->out_[this->start_] = static_cast<char>(RECORD_TREE | RECORD_WHOLE);
          }
        }
        return got;
      }

      uint64_t time() const noexcept { return this->time_; }  // read past the last parent

      /** Reads the parents its reader stopped before, as one failing at a parent does. */
      void finish() {
        uint8_t oid[GIT_OID_MAX];
        while (!this->done_) {
          this->parent(oid);
        }
      }

     private:
      TextSource text_;
      size_t oidSize_;
      std::string & out_;
      size_t start_;
      uint64_t time_ = 0;
      bool done_ = false;
    };

    /** The record RecordingSource made of a commit's text, read as TextSource reads the text. */
    class RecordSource {
     public:
      RecordSource(std::string_view record, size_t oidSize) noexcept : record_(record), oidSize_(oidSize) {}

      bool tree(uint8_t * oid) noexcept {
        if ((this->flags_() & RECORD_TREE) == 0) [[unlikely]] {
          return false;
        }
        std::memcpy(oid, this->record_.data() + this->at_, this->oidSize_);
        this->at_ += this->oidSize_;
        return true;
      }

      int parent(uint8_t * oid) noexcept {
        if (this->at_ == this->record_.size()) {
          return (this->flags_() & RECORD_WHOLE) != 0 ? 0 : -1;
        }
        std::memcpy(oid, this->record_.data() + this->at_, this->oidSize_);
        this->at_ += this->oidSize_;
        return 1;
      }

      uint64_t time() const noexcept {
        uint64_t time = 0;
        std::memcpy(&time, this->record_.data() + 1, sizeof(time));
        return time;
      }

     private:
      uint8_t flags_() const noexcept { return static_cast<uint8_t>(this->record_[0]); }

      std::string_view record_;
      size_t oidSize_;
      size_t at_ = 1 + sizeof(uint64_t);
    };

    /** The records kept with the packs the store reads, where it reads objects as stored and keeps them; null else. A
     *  call takes those of the first kept set it reads alone, and adds to them. */
    const GitKeptParses::Table * records_() {
      const GitPackSet * const set = this->objects_.plain() ? this->objects_.packSet().get() : nullptr;
      if (set != this->boundSet_) {
        this->boundSet_ = set;
        if (set != nullptr && this->keptSet_ == nullptr && set->kept() != nullptr) {
          this->keptSet_ = this->objects_.packSet();
          this->table_ = set->kept()->table();
        }
      }
      return set != nullptr && set == this->keptSet_.get() ? this->table_.get() : nullptr;
    }

    /** Fills the node from its object's text, typing its tree and parents in git's object table as parse_commit_buffer
     *  does: it fails at the first of them held as another type. */
    bool take_(uint32_t commit, std::string_view text) {
      TextSource source(text, this->oidSize_);
      return this->apply_(commit, source);
    }

    /** take_() of what `source` reads. */
    template <typename Source>
    bool apply_(uint32_t commit, Source & source) {
      uint8_t oid[GIT_OID_MAX];
      if (!source.tree(oid)) [[unlikely]] {
        return false;
      }
      const auto start = static_cast<uint32_t>(this->parents_.size());
      // an id with no node yet, or of the graph, is not entered as a tree, as that would cost every walk a lookup: one
      // named a parent after this is not known to git's table as a tree, nor a graph commit git looked up before it
      const uint32_t tree = this->find_(oid);
      if (tree != EMPTY && !this->inGraph(tree) && !this->typed_(tree, GIT_OBJECT_TREE)) [[unlikely]] {
        return this->spoil_(commit, start, 0);  // "bad tree pointer"
      }
      if (!this->shallowIds_.empty()) [[unlikely]] {
        for (const uint32_t id : this->shallowIds_) {
          this->typed_(id, GIT_OBJECT_COMMIT);  // lookup_commit_graft's
        }
        this->shallowIds_.clear();
      }
      const bool told = this->node_(commit).told;
      for (int got = 0; (got = source.parent(oid)) != 0;) {
        if (got < 0) [[unlikely]] {
          return false;
        }
        if (!told) {
          const uint32_t parent = this->number(oid);
          if (!this->typed_(parent, GIT_OBJECT_COMMIT)) [[unlikely]] {
            return this->spoil_(commit, start, static_cast<uint32_t>(this->parents_.size()) - start);  // "bad parent"
          }
          this->parents_.push_back(parent);
        }
      }
      Node & node = this->node_(commit);
      if (!told) {
        node.parents = start;
        node.parentCount = static_cast<uint32_t>(this->parents_.size()) - start;
      } else {
        for (uint32_t at = 0; at < node.parentCount; ++at) {
          if (!this->typed_(this->parents_[node.parents + at], GIT_OBJECT_COMMIT)) [[unlikely]] {
            return this->spoil_(commit, start, at);  // "bad graft parent"
          }
        }
      }
      node.time = source.time();
      node.loaded = true;
      return true;
    }

    uint32_t & slotOf_(const uint8_t * oid) noexcept {
      const size_t mask = this->slots_.size() - 1;
      for (size_t at = git_load32_(oid) & mask;; at = (at + 1) & mask) {
        uint32_t & slot = this->slots_[at];
        if (
          slot == EMPTY || std::memcmp(this->ids_.data() + (size_t{slot} * this->oidSize_), oid, this->oidSize_) == 0
        ) {
          return slot;
        }
      }
    }

    void grow_() {
      this->slots_.assign(std::max<size_t>(this->slots_.size() * 2, 256), EMPTY);
      for (uint32_t i = 0; i < this->nodes_.size(); ++i) {
        this->slotOf_(this->ids_.data() + (size_t{i} * this->oidSize_)) = i;
      }
    }

    GitObjectStore & objects_;
    size_t oidSize_;
    Sources sources_;
    bool opened_ = false;
    bool readable_ = false;
    std::shared_ptr<const GitCommitGraph> graph_ = noGraph_();  // until one is read

    /** An empty commit-graph, owned by none. */
    static std::shared_ptr<const GitCommitGraph> noGraph_() {
      static const GitCommitGraph none;
      return {std::shared_ptr<void>(), &none};
    }
    std::vector<uint32_t> shallowIds_;  // of the shallow file, until the first parse looks them up
    std::vector<Node> nodes_;  // of the commits after the graph's
    std::vector<uint8_t> ids_;  // theirs
    std::vector<uint32_t> parents_;
    std::vector<uint32_t> slots_;  // of nodes_, by id
    GitObject object_;
    const GitPackSet * boundSet_ = nullptr;  // the pack set records_() last looked at
    std::shared_ptr<const GitPackSet> keptSet_;  // it, where kept: the records below are of its objects
    std::shared_ptr<const GitKeptParses::Table> table_;  // as the call found them
    GitKeptParses::Batch batch_;  // the records it adds, published at its end
  };

  /** Commits to come, the one first that git would take first. */
  class GitCommitQueue {
   public:
    struct Item {
      uint64_t generation;  // a higher one first
      uint64_t time;  // then the newer
      uint32_t order;  // then the one put in earlier
      uint32_t commit;
    };

    bool empty() const noexcept { return this->items_.empty(); }
    const Item & top() const noexcept { return this->items_.front(); }

    void push(uint64_t generation, uint64_t time, uint32_t commit) {
      this->items_.push_back({.generation = generation, .time = time, .order = this->order_++, .commit = commit});
      std::ranges::push_heap(this->items_, after_);
    }

    uint32_t pop() {
      std::ranges::pop_heap(this->items_, after_);
      const uint32_t commit = this->items_.back().commit;
      this->items_.pop_back();
      return commit;
    }

   private:
    static bool after_(const Item & left, const Item & right) noexcept {
      return left.generation != right.generation ? left.generation < right.generation
        : left.time != right.time                ? left.time < right.time
                                                 : left.order > right.order;
    }

    std::vector<Item> items_;
    uint32_t order_ = 0;
  };

  /**
   * Two marks carried from the commits given them to every ancestor. A commit of the graph is reached after all those
   * it descends to, so its marks are final once it is; one OUTSIDE is reached again when it gets another mark, so
   * theirs are once none of them waits.
   */
  class GitCommitMarks : NonCopyable {
   public:
    static constexpr uint8_t LEFT = 1;
    static constexpr uint8_t RIGHT = 2;
    static constexpr uint8_t BOTH = LEFT | RIGHT;

    /** `firstParent`: LEFT goes to the first parent alone; `lenient`: the marks given to what is no commit, as git's
     * walk of what is uninteresting passes over it; `keptRead`: the parents a failed parse kept are read and marked, as
     *  git's walk of mergedInto does. */
    explicit GitCommitMarks(
      GitCommitTable & commits, bool firstParent = false, uint8_t lenient = 0, bool keptRead = false
    ) :
      commits_(commits),
      passed_(firstParent ? RIGHT : BOTH),
      lenient_(lenient),
      keptRead_(keptRead),
      marks_(commits.count()) {}

    /** Adds `marks` to `commit`. */
    void mark(uint32_t commit, uint8_t marks) {
      this->give_(commit, marks, true);
      this->spread_();
    }

    /** Takes the next commit and marks its parents; false at the end, or once failed(). */
    bool step() {
      if (this->queue_.empty() || this->failed_) {
        return false;
      }
      const uint32_t commit = this->queue_.pop();
      this->fresh_ -= isFresh_(this->marks_[commit]);
      this->marks_[commit] = (this->marks_[commit] & ~WAITS) | TAKEN;
      --this->waiting_[this->marks_[commit] & BOTH];
      if ((this->marks_[commit] & (BOTH | BELOW)) == BOTH) {
        this->common_.push_back(commit);
      }
      this->failed_ = !this->giveParents_(commit, true) || this->failed_;
      this->spread_();
      return !this->failed_;
    }

    bool failed() const noexcept { return this->failed_; }

    /** The marks from here on that a parent may be given to pass over where it is no commit. */
    void lenient(uint8_t marks) noexcept { this->lenient_ = marks; }

    /** Takes the commits git's limit_list takes, the lenient marks its uninteresting ones, then on while a commit with
     *  other marks may still get them; past git's end, a commit that does not load under lenient marks is passed over,
     *  as git never reads it. One of before the second `since` gets them as it is taken (--since). */
    void limit(uint64_t since = 0) {
      constexpr uint32_t SLOP = 5;
      uint32_t slop = SLOP;
      uint64_t date = UINT64_MAX;  // of the last interesting commit taken
      while (!this->queue_.empty() && (!this->past_ || !this->settled_())) {
        // a commit of the graph leads to none outside it, and git reads those without failing
        this->past_ = this->past_ || this->next() != GitCommitTable::OUTSIDE;
        const uint32_t commit = this->queue_.top().commit;
        if (this->queue_.top().time < since) {
          this->mark(commit, this->lenient_);
        }
        if (!this->step()) {
          return;
        }
        if (this->past_) {
          continue;
        }
        if ((this->marks_[commit] & this->lenient_) != this->lenient_) {
          date = this->commits_.time(commit);
          continue;
        }
        // still_interesting
        slop = this->queue_.empty()                                                              ? 0
          : date <= this->queue_.top().time || interesting_(this->waiting_, this->lenient_) != 0 ? SLOP
                                                                                                 : slop - 1;
        this->past_ = slop == 0;
      }
    }

    uint8_t side(uint32_t commit) const noexcept {
      return commit < this->marks_.size() ? this->marks_[commit] & BOTH : uint8_t{0};
    }
    /** Whether a commit both marks met at leads to it. */
    bool below(uint32_t commit) const noexcept { return (this->marks_[commit] & BELOW) != 0; }
    /** The commits taken with both marks, in the order git takes them, none a commit taken with both led to by then. */
    const std::vector<uint32_t> & common() const noexcept { return this->common_; }

    /** The commits with exactly the marks `side`, and those of them still to be taken. */
    uint32_t held(uint8_t side) const noexcept { return this->held_[side]; }
    uint32_t waiting(uint8_t side) const noexcept { return this->waiting_[side]; }

    /** Whether git's paint walk (paint_down_to_common) takes the next commit: while one waits with both marks and no
     *  commit with both leads to it, or one with one mark, but for when the other mark waits on none and the next is of
     *  the graph, as no commit after it can then get both. */
    bool painting() const noexcept {
      const uint32_t left = this->waiting_[LEFT];
      const uint32_t right = this->waiting_[RIGHT];
      return this->fresh_ != 0 ||
        (left + right != 0 && ((left != 0 && right != 0) || this->next() == GitCommitTable::OUTSIDE));
    }

    /** The next commit; there is one. */
    uint32_t top() const noexcept { return this->queue_.top().commit; }

    /** The generation of the next commit; 0: there is none. */
    uint64_t next() const noexcept { return this->queue_.empty() ? 0 : this->queue_.top().generation; }

    /** Counts `commit` in wanted() until a mark reaches it. */
    void want(uint32_t commit) {
      this->marks_.resize(std::max<size_t>(this->marks_.size(), this->commits_.count()));
      uint8_t & marks = this->marks_[commit];
      this->wanted_ += (marks & (WANTED | BOTH)) == 0 ? 1 : 0;
      marks |= WANTED;
    }
    uint32_t wanted() const noexcept { return this->wanted_; }

   private:
    static constexpr uint8_t BELOW = 4;
    static constexpr uint8_t WAITS = 8;
    static constexpr uint8_t WANTED = 16;
    static constexpr uint8_t UNREAD = 32;  // marked but never taken in: the next marks given load it and have it wait
    static constexpr uint8_t TAKEN = 64;

    /** Adds `marks` to `commit`; `reads`: loads it and has it wait to be taken, else it only holds them, as git's
     *  mark_parents_uninteresting flags a commit without reading it. Lenient marks on a commit loaded go on to its
     *  parents at once, as git passes them through every commit it has read. */
    void give_(uint32_t commit, uint8_t marks, bool reads) {
      if (commit >= this->marks_.size()) {
        this->marks_.resize(std::max<size_t>(this->commits_.count(), commit + size_t{1}));
      }
      const uint8_t before = this->marks_[commit];
      const uint8_t after = before | marks;
      // git takes a commit once: lenient marks reach the parents of one taken through spread_()
      const bool passes = (before & TAKEN) != 0 && this->lenient_ != 0 && (after & this->lenient_) == this->lenient_ &&
        !this->commits_.inGraph(commit);
      const bool loads =
        reads && !passes && (before & (WAITS | UNREAD)) != WAITS && (after != before || (before & UNREAD) != 0);
      if (after == before && !loads) {
        return;
      }
      this->fresh_ -= isFresh_(before);
      const uint8_t side = after & BOTH;
      const uint8_t was = before & BOTH;
      --this->held_[was];
      ++this->held_[side];
      // a commit of the graph is taken after every commit it descends from, whose marks it then has, and its parents
      // load
      const bool lenient = this->lenient_ != 0 && (after & this->lenient_) == this->lenient_ &&
        ((before & this->lenient_) != this->lenient_ || loads) && !this->commits_.inGraph(commit);
      bool spreads = lenient;  // where it is loaded
      if ((before & WAITS) != 0) {
        this->marks_[commit] = after;
        --this->waiting_[was];
        ++this->waiting_[side];
      } else if (!loads) {
        const bool loaded = this->commits_.loaded(commit);
        spreads = lenient && loaded;
        this->marks_[commit] = loaded && was != 0 ? after : after | UNREAD;
      } else if (this->commits_.load(commit)) [[likely]] {
        this->marks_[commit] = (after & ~UNREAD) | WAITS;
        ++this->waiting_[side];
        this->queue_.push(this->commits_.generation(commit), this->commits_.time(commit), commit);
      } else {
        this->marks_[commit] = after | UNREAD;
        this->unread_(commit, marks);
        // mergedInto's walk goes on to the parents a failed parse kept; elsewhere git marked the commit before that
        // parse (process_parents), and mark_parents_uninteresting stops at a commit marked
        spreads = false;
        if (lenient && this->keptRead_ && !this->failed_ && this->commits_.kept(commit)) {
          this->marks_[commit] = (after & ~UNREAD) | WAITS;
          ++this->waiting_[side];
          this->queue_.push(GitCommitTable::OUTSIDE, 0, commit);
        }
      }
      if (was == 0 && (before & WANTED) != 0) {
        --this->wanted_;
      }
      this->fresh_ += isFresh_(this->marks_[commit]);
      if (spreads) {
        this->spreading_.push_back(commit);
      }
    }

    /** Gives `commit`'s parents the marks it passes; false when the graph is damaged. */
    bool giveParents_(uint32_t commit, bool reads) {
      const uint8_t side = this->marks_[commit] & BOTH;
      const uint8_t gives = side == BOTH ? BOTH | BELOW : side;
      uint8_t passed = BOTH | BELOW;
      return this->commits_.eachParent(commit, [&](uint32_t parent) {
        if ((gives & passed) != 0) {
          this->give_(parent, gives & passed, reads);
        }
        passed = this->passed_ | BELOW;
      });
    }

    /** Passes lenient marks from the commits that got them down through every ancestor loaded. */
    void spread_() {
      while (!this->spreading_.empty()) {
        const uint32_t commit = this->spreading_.back();
        this->spreading_.pop_back();
        this->failed_ = !this->giveParents_(commit, false) || this->failed_;
      }
    }

    /** For `commit`, given `marks`, that does not load: passed over where `marks` are lenient and git finds no commit
     *  there, as git's walk passes over a parent of an uninteresting commit it cannot read; else the walk failed. */
    void unread_(uint32_t commit, uint8_t marks) {
      if (this->lenient_ != 0 && (marks & this->lenient_) == this->lenient_) {
        this->failed_ = this->failed_ || (!this->past_ && !this->commits_.isNone(commit));
      } else {
        this->failed_ = true;
      }
    }

    /** Whether every commit with marks not lenient has its final ones: none waits, and none is held but where the next
     * is of the graph, taken after all it descends from. */
    bool settled_() const noexcept {
      return interesting_(this->waiting_, this->lenient_) == 0 &&
        (interesting_(this->held_, this->lenient_) == 0 || this->next() != GitCommitTable::OUTSIDE);
    }

    /** Of `counts` by side, those of the sides not lenient. */
    static uint32_t interesting_(const uint32_t (&counts)[4], uint8_t lenient) noexcept {
      return ((LEFT & lenient) != lenient ? counts[LEFT] : 0) + ((RIGHT & lenient) != lenient ? counts[RIGHT] : 0);
    }

    /** 1 for the marks of a commit painting() waits for that has both. */
    static uint32_t isFresh_(uint8_t marks) noexcept {
      return (marks & (BOTH | BELOW | WAITS)) == (BOTH | WAITS) ? 1 : 0;
    }

    GitCommitTable & commits_;
    uint8_t passed_;  // the marks that go to every parent
    uint8_t lenient_;
    bool keptRead_;
    std::vector<uint8_t> marks_;
    std::vector<uint32_t> common_;
    std::vector<uint32_t> spreading_;  // commits spread_() passes lenient marks on from
    GitCommitQueue queue_;
    uint32_t held_[4] = {};
    uint32_t waiting_[4] = {};
    uint32_t wanted_ = 0;
    uint32_t fresh_ = 0;  // commits isFresh_() is 1 for
    bool failed_ = false;
    bool past_ = false;  // limit() has passed where git's walk ends
  };

  /** git_merge_bases_() of two commits apart, `marks` given each one's. */
  inline void git_paint_bases_(GitCommitTable & commits, GitCommitMarks & marks, std::vector<uint32_t> & out) {
    const auto best = [&] {
      out.clear();
      std::ranges::copy_if(marks.common(), std::back_inserter(out), [&](uint32_t commit) {
        return !marks.below(commit);
      });
    };
    while (marks.painting() && marks.step()) {
    }
    best();
    if (out.size() > 1) {  // one alone is it: each best one is met before this
      uint64_t lowest = GitCommitTable::OUTSIDE;
      for (const uint32_t commit : out) {
        lowest = std::min(lowest, commits.generation(commit));
      }
      while ((marks.next() > lowest || marks.next() == GitCommitTable::OUTSIDE) && marks.step()) {
      }
      best();
      std::ranges::stable_sort(out, std::ranges::greater(), [&](uint32_t commit) {
        return commits.time(commit);
      });
    }
  }

  /** The best common ancestors of two commits into `out`, the newest first; false where a commit cannot be read. */
  inline bool git_merge_bases_(GitCommitTable & commits, uint32_t left, uint32_t right, std::vector<uint32_t> & out) {
    if (left == right) {
      out.assign(1, left);  // git reads no parent (merge_bases_many)
      return true;
    }
    GitCommitMarks marks(commits);
    marks.mark(left, GitCommitMarks::LEFT);
    marks.mark(right, GitCommitMarks::RIGHT);
    git_paint_bases_(commits, marks, out);
    return !marks.failed();
  }

  /** Whether `below` is `commit` or an ancestor of it, into `out`; false where a commit cannot be read. */
  inline bool git_is_ancestor_(GitCommitTable & commits, uint32_t below, uint32_t commit, bool & out) {
    out = below == commit;
    if (!commits.graphed()) {  // git paints down from both as for their merge bases (repo_in_merge_bases_many)
      GitCommitMarks marks(commits);
      marks.mark(below, GitCommitMarks::LEFT);
      marks.mark(commit, GitCommitMarks::RIGHT);
      while (marks.painting() && marks.step()) {
      }
      out = marks.side(below) == GitCommitMarks::BOTH;
      return !marks.failed();
    }
    const uint64_t generation = commits.generation(below);
    if (out || (commits.inGraph(commit) && commits.generation(commit) <= generation)) {
      return true;
    }
    GitCommitMarks marks(commits);
    marks.mark(below, GitCommitMarks::LEFT);
    marks.mark(commit, GitCommitMarks::RIGHT);
    while (marks.side(below) != GitCommitMarks::BOTH && marks.waiting(GitCommitMarks::RIGHT) != 0 &&
           marks.next() >= generation && marks.step()) {
    }
    out = marks.side(below) == GitCommitMarks::BOTH;
    return !marks.failed();
  }

  /** How many commits `left` leads to that `right` does not, and the other way; false where one cannot be read. */
  inline bool git_ahead_behind_(
    GitCommitTable & commits, uint32_t left, uint32_t right, uint32_t & ahead, uint32_t & behind
  ) {
    // git first finds their merge bases (handle_dotdot_1), failing where that does
    GitCommitMarks paint(commits);
    paint.mark(left, GitCommitMarks::LEFT);
    paint.mark(right, GitCommitMarks::RIGHT);
    std::vector<uint32_t> bases(1, left);
    if (left != right) {
      git_paint_bases_(commits, paint, bases);
      if (paint.failed()) {
        return false;
      }
    }
    // then walks afresh from them and both; past the paint, a walk of the graph reads only its commits, which never
    // fail, so the paint's marks go on
    std::optional<GitCommitMarks> fresh;
    if (!commits.graphed()) {
      fresh.emplace(commits, false, GitCommitMarks::BOTH);
      for (const uint32_t base : bases) {
        fresh->mark(base, GitCommitMarks::BOTH);
      }
      fresh->mark(left, GitCommitMarks::LEFT);
      fresh->mark(right, GitCommitMarks::RIGHT);
    }
    GitCommitMarks & marks = fresh ? *fresh : paint;
    marks.lenient(GitCommitMarks::BOTH);  // what both lead to is uninteresting
    marks.limit();
    ahead = marks.held(GitCommitMarks::LEFT);
    behind = marks.held(GitCommitMarks::RIGHT);
    return !marks.failed();
  }

  /** For each of `asked` whether `commit` is or descends from it, into `out`; false where one cannot be read. */
  inline bool git_merged_(
    GitCommitTable & commits, uint32_t commit, const std::vector<uint32_t> & asked, std::vector<bool> & out
  ) {
    GitCommitMarks marks(commits, false, GitCommitMarks::LEFT, true);
    uint64_t lowest = GitCommitTable::OUTSIDE;
    for (const uint32_t one : asked) {
      marks.want(one);
      lowest = std::min(lowest, commits.generation(one));
    }
    marks.mark(commit, GitCommitMarks::LEFT);
    while (marks.wanted() != 0 && marks.next() >= lowest && marks.step()) {
    }
    out.clear();
    for (const uint32_t one : asked) {
      out.push_back(marks.side(one) != 0);
    }
    return !marks.failed();
  }

  struct GitLogOptions {
    std::vector<uint32_t> from;
    std::vector<uint32_t> without;  // what these lead to is left out
    bool firstParent = false;
    uint32_t limit = UINT32_MAX;
    uint32_t maxParents = UINT32_MAX;  // only commits with no more, UINT32_MAX: any
    uint64_t before = UINT64_MAX;  // only those of this second or an older one, UINT64_MAX: any
    uint64_t since = 0;  // an older one than this second is not shown, nor what it alone leads to, 0: any
    GitMessageFilter * message = nullptr;

    bool filtered() const noexcept {
      return this->maxParents != UINT32_MAX || this->before != UINT64_MAX || this->message != nullptr;
    }
  };

  /** Whether git log shows `commit`, by the filters of `options`; its object is read, into `object`, for the message
   *  alone, asked last. */
  inline GitFound git_log_keeps_(
    GitCommitTable & commits, const GitLogOptions & options, uint32_t commit, GitObject & object
  ) {
    if (commits.time(commit) > options.before) {
      return GitFound::NONE;
    }
    if (options.maxParents != UINT32_MAX) {
      uint32_t parents = 0;
      if (!commits.eachParent(commit, [&](uint32_t /*parent*/) {
            ++parents;
          })) [[unlikely]] {
        return GitFound::UNTOLD;
      }
      if (parents > options.maxParents) {
        return GitFound::NONE;
      }
    }
    if (options.message == nullptr) {
      return GitFound::YES;
    }
    if (!commits.objects().read(commits.id(commit), object)) [[unlikely]] {
      commits.objects().lost(commits.id(commit), false);  // one the commit-graph told of
      return GitFound::UNTOLD;
    }
    return options.message->find(object.text());
  }

  /** The commits git log shows, in its default order, into `out`; false where only git can tell. */
  inline bool git_log_(GitCommitTable & commits, const GitLogOptions & options, std::vector<uint32_t> & out) {
    GitCommitMarks marks(commits, options.firstParent, GitCommitMarks::RIGHT);
    if (!options.without.empty()) {
      for (const uint32_t commit : options.from) {
        marks.mark(commit, GitCommitMarks::LEFT);
      }
      for (const uint32_t commit : options.without) {
        marks.mark(commit, GitCommitMarks::RIGHT);
      }
      marks.limit(options.since);
      if (marks.failed()) {
        return false;
      }
    }
    const uint8_t shown = options.without.empty() ? 0 : GitCommitMarks::LEFT;
    std::vector<bool> seen(commits.count());
    GitCommitQueue queue;
    bool read = true;
    const auto push = [&](uint32_t commit) {
      if (commit >= seen.size()) {
        seen.resize(std::max<size_t>(commits.count(), commit + size_t{1}));
      }
      if (!seen[commit] && marks.side(commit) == shown) {
        seen[commit] = true;
        read = read && commits.load(commit);
        const uint64_t time = read ? commits.time(commit) : 0;
        if (time >= options.since) {
          queue.push(0, time, commit);
        }
      }
    };
    for (const uint32_t commit : options.from) {
      push(commit);
    }
    const bool filtered = options.filtered();
    GitObject object;
    while (read && !queue.empty() && out.size() < options.limit) {
      const uint32_t commit = queue.pop();
      const GitFound held = filtered ? git_log_keeps_(commits, options, commit, object) : GitFound::YES;
      if (held == GitFound::UNTOLD) {
        return false;
      }
      if (held == GitFound::YES) {
        out.push_back(commit);
        if (out.size() == options.limit) {
          break;
        }
      }
      bool first = true;
      const bool known = commits.eachParent(commit, [&](uint32_t parent) {
        if (first || !options.firstParent) {
          push(parent);
        }
        first = false;
      });
      read = read && known;
    }
    return read;
  }

  /** Adds to `descends` the commits of `walked`, the newest first, that lead to one there by commits of `walked`; false
   *  where one cannot be read. */
  inline bool git_descend_(
    GitCommitTable & commits, const std::vector<uint32_t> & walked, std::vector<bool> & descends
  ) {
    std::vector<bool> open(commits.count());  // those not told yet
    for (const uint32_t commit : walked) {
      open[commit] = true;
    }
    // Of a parent told after its child, as a clock or one second for both orders them: the children
    std::unordered_multimap<uint32_t, uint32_t> waiting;
    std::vector<uint32_t> found;
    for (size_t at = walked.size(); at-- > 0;) {
      const uint32_t commit = walked[at];
      bool leads = false;
      bool waits = false;
      if (!commits.eachParent(commit, [&](uint32_t parent) {
            leads = leads || descends[parent];
            if (open[parent]) [[unlikely]] {
              waiting.emplace(parent, commit);
              waits = true;
            }
          })) [[unlikely]] {
        return false;
      }
      open[commit] = waits;
      if (leads) {
        found.push_back(commit);
      }
      while (!found.empty()) {
        const uint32_t one = found.back();
        found.pop_back();
        descends[one] = true;
        open[one] = false;
        for (auto [child, end] = waiting.equal_range(one); child != end; ++child) {
          if (!descends[child->second]) {
            found.push_back(child->second);
          }
        }
      }
    }
    return true;
  }

  /** For each of `asked` whether it is or descends from `commit`, into `out`; false where one cannot be read. */
  inline bool git_containing_(
    GitCommitTable & commits, uint32_t commit, const std::vector<uint32_t> & asked, std::vector<bool> & out
  ) {
    // What descends from `commit` never gets its mark, so all of it is taken with LEFT alone
    GitCommitMarks marks(commits, false, GitCommitMarks::RIGHT);
    for (const uint32_t one : asked) {
      marks.mark(one, GitCommitMarks::LEFT);
    }
    marks.mark(commit, GitCommitMarks::RIGHT);
    const uint64_t lowest = commits.generation(commit);
    std::vector<uint32_t> walked;
    while (marks.waiting(GitCommitMarks::LEFT) != 0 && marks.next() >= lowest) {
      const uint32_t next = marks.top();
      if (marks.side(next) == GitCommitMarks::LEFT) {
        walked.push_back(next);
      }
      if (!marks.step()) {
        break;
      }
    }
    std::vector<bool> descends(commits.count());
    descends[commit] = true;
    if (marks.failed() || !git_descend_(commits, walked, descends)) {
      return false;
    }
    for (const uint32_t one : asked) {
      out.push_back(descends[one]);
    }
    return true;
  }

  /** Adds to `shown`, what git_log_ gave, the commits --boundary shows after them: each parent of theirs that is not
   *  shown, no child after its parent, else the last met first. False where one cannot be read. */
  inline bool git_log_boundary_(GitCommitTable & commits, std::vector<uint32_t> & shown) {
    std::vector<bool> met(commits.count());  // the parents of a commit loaded are numbered
    for (const uint32_t commit : shown) {
      met[commit] = true;
    }
    std::vector<uint32_t> ready;  // the next is the last
    for (const uint32_t commit : shown) {
      if (!commits.eachParent(commit, [&](uint32_t parent) {
            if (!met[parent]) {
              met[parent] = true;
              ready.push_back(parent);
            }
          })) [[unlikely]] {
        return false;
      }
    }
    std::unordered_map<uint32_t, uint32_t> children;  // of each, those not shown yet
    for (const uint32_t commit : ready) {
      children.emplace(commit, 0);
    }
    const auto eachParent = [&](uint32_t commit, const auto & visit) {
      return commits.eachParent(commit, [&](uint32_t parent) {
        if (const auto found = children.find(parent); found != children.end()) {
          visit(parent, found->second);
        }
      });
    };
    for (const uint32_t commit : ready) {
      if (!commits.load(commit) || !eachParent(commit, [](uint32_t /*parent*/, uint32_t & left) {
            ++left;
          })) [[unlikely]] {
        return false;
      }
    }
    std::erase_if(ready, [&](uint32_t commit) {
      return children[commit] != 0;
    });
    while (!ready.empty()) {
      const uint32_t commit = ready.back();
      ready.pop_back();
      shown.push_back(commit);
      eachParent(commit, [&](uint32_t parent, uint32_t & left) {
        if (--left == 0) {
          ready.push_back(parent);
        }
      });
    }
    return true;
  }

  /** git_log_ of --ancestry-path: those alone that descend from one of `without` by commits git_log_ gives for the
   *  walk's options, `before` among them; the other filters and the limit choose of these. False too with no
   *  `without`, which git refuses. */
  inline bool git_log_ancestry_(GitCommitTable & commits, const GitLogOptions & options, std::vector<uint32_t> & out) {
    const GitLogOptions walk{
      .from = options.from,
      .without = options.without,
      .firstParent = options.firstParent,
      .before = options.before,
      .since = options.since,
    };
    std::vector<uint32_t> walked;
    if (options.without.empty() || !git_log_(commits, walk, walked)) {
      return false;
    }
    std::vector<bool> descends(commits.count());
    for (const uint32_t commit : options.without) {
      descends[commit] = true;
    }
    // by every parent, with firstParent too, as git's limit_to_ancestry
    if (!git_descend_(commits, walked, descends)) [[unlikely]] {
      return false;
    }
    GitObject object;
    for (size_t at = 0; at < walked.size() && out.size() < options.limit; ++at) {
      if (!descends[walked[at]]) {
        continue;
      }
      const GitFound held = git_log_keeps_(commits, options, walked[at], object);
      if (held == GitFound::UNTOLD) {
        return false;
      }
      if (held == GitFound::YES) {
        out.push_back(walked[at]);
      }
    }
    return true;
  }

}  // namespace fast_fs_hash

#endif
