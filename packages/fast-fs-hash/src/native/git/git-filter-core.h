/**
 * git-filter-core.h — the programs a filter of git's config names (gitattributes(5), "filter"), run as git runs them:
 * filter.X.clean on a file as its add does, filter.X.smudge on a blob as its checkout does, filter.X.process for both.
 * No other program is started by this library.
 */

#ifndef _FAST_FS_HASH_GIT_FILTER_CORE_H
#define _FAST_FS_HASH_GIT_FILTER_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>

#ifndef _WIN32
#  include "core/ChildProcess.h"
#  include "core/ThreadPool.h"
#  include "io/FfshFile.h"

#  include <array>
#  include <cerrno>
#  include <csignal>
#  include <mutex>
#  include <new>
#  include <optional>
#  include <paths.h>
#  include <sys/stat.h>
#  include <unordered_map>
#  include <utility>
#  include <vector>
#endif

namespace fast_fs_hash {

  /** A filter of the config, one way: to the repository, or out of it. */
  struct GitFilter {
    std::string command;  // empty: none, and it fails at every file
    bool process = false;  // filter.X.process: one run serves many files
    bool required = false;  // git ends where it fails
  };

  /** What came of a filter's program. */
  enum class GitFiltered : uint8_t {
    TEXT,
    FAILED,  // git takes the file as it is, but of a required filter
    FATAL,  // git ends, of any filter
    UNKNOWN,  // only git can tell: the file was another, or no room for the text
  };

  /** The text a program made of a file, as long as memory holds: git holds it whole too. */
  class GitFilterText : NonCopyable {
   public:
    ~GitFilterText() { std::free(this->bytes_); }

    std::string_view view() const noexcept { return {this->bytes_, this->size_}; }

    /** Room for `bytes` before any is added, the size of the file a program converts: most texts are that long, so
     *  they grow by no copy. Where memory refuses it, the text grows as it comes. */
    void reserve(uint64_t bytes) noexcept {
      if (bytes > this->room_ && bytes < SIZE_MAX) {
        auto * const grown = static_cast<char *>(std::realloc(this->bytes_, static_cast<size_t>(bytes)));
        if (grown != nullptr) {
          this->bytes_ = grown;
          this->room_ = static_cast<size_t>(bytes);
        }
      }
    }

    /** False where it has no room, now and after. */
    bool add(std::string_view bytes) noexcept {
      if (this->full_ || bytes.size() > SIZE_MAX - this->size_) {
        this->full_ = true;
        return false;
      }
      if (this->size_ + bytes.size() > this->room_) {
        const size_t need = this->size_ + bytes.size();
        const size_t room = std::max(need, this->room_ > SIZE_MAX / 2 ? need : this->room_ * 2);
        auto * const grown = static_cast<char *>(std::realloc(this->bytes_, room));
        if (grown == nullptr) {
          this->full_ = true;
          return false;
        }
        this->bytes_ = grown;
        this->room_ = room;
      }
      if (!bytes.empty()) {
        std::memcpy(this->bytes_ + this->size_, bytes.data(), bytes.size());
        this->size_ += bytes.size();
      }
      return true;
    }

    bool full() const noexcept { return this->full_; }

   private:
    char * bytes_ = nullptr;
    size_t size_ = 0;
    size_t room_ = 0;
    bool full_ = false;
  };

#ifdef _WIN32
  /** None is started on Windows: GitRepository::programs is never set there, so a GitFilter has no command. */
  class GitFilterPrograms : NonCopyable {
   public:
    using Text = std::shared_ptr<const GitFilterText>;

    GitFilterPrograms(const GitRepository & /*repository*/, const GitSettings & /*settings*/, bool /*alone*/) {}

    static bool knows(const GitFilter & /*filter*/, const std::string & /*name*/, const GitWorkStat & /*st*/) {
      return true;
    }
    static GitFiltered ask(
      const GitFilter & /*filter*/,
      const std::string & /*name*/,
      const std::string & /*path*/,
      const GitWorkStat & /*st*/,
      Text & /*text*/
    ) {
      return GitFiltered::FAILED;
    }
    static Text again(const std::string & /*name*/, const std::string & /*path*/) { return nullptr; }
    static bool gaveUp() { return false; }
    static bool outlived(const std::string & /*name*/) { return false; }
  };
#else
  /** The variables that name one repository (git rev-parse --local-env-vars), which git takes away as it goes into a
   *  submodule; not the two of the config's entries, which it keeps. */
  inline constexpr std::array<std::string_view, 13> GIT_LOCAL_VARIABLES{
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
  };

  /** The environment git gives the programs it runs in `settings`' work tree: its own, with where it was started
   *  (GIT_PREFIX), its repository where not found by a folder `.git`, and its own programs first on PATH. `path`: that
   *  PATH. */
  inline std::vector<std::string> git_program_env_(
    const GitRepository & repository, const GitSettings & settings, std::string & path
  ) {
    const GitEnv & env = repository.env;
    const GitPlace & place = *settings.place;
    const std::shared_ptr<const std::string> given =
      repository.programs->get();  // there is one, as the file has a GitFilter
    std::vector<std::string> out;
    std::string commands;  // git's own
    path = _PATH_DEFPATH;  // where there is none
    for (std::string_view left = *given; !left.empty();) {
      const std::string_view each = left.substr(0, left.find('\0'));
      left.remove_prefix(std::min(each.size() + 1, left.size()));
      const std::string_view name = each.substr(0, each.find('='));
      if (name.size() == each.size()) {
        continue;
      }
      const std::string_view value = each.substr(name.size() + 1);
      if (name == "PATH") {
        path = value;
      } else if (name == "GIT_EXEC_PATH") {
        commands = value;
      } else if (
        name != "GIT_PREFIX" && name != "GIT_DIR" && name != "GIT_WORK_TREE" &&
        !(env.submodule && std::ranges::find(GIT_LOCAL_VARIABLES, name) != GIT_LOCAL_VARIABLES.end())
      ) {
        out.emplace_back(each);
      }
    }
    if (commands.empty()) {
      const std::string prefix = git_prefix_(env);
      for (const char * const folder : {"/libexec/git-core", "/lib/git-core"}) {
        if (commands.empty() && !prefix.empty() && git_entry_kind_(prefix + folder) == GitEntryKind::FOLDER) {
          commands = prefix + folder;
        }
      }
    }
    if (!commands.empty()) {
      out.push_back("GIT_EXEC_PATH=" + commands);
      path.insert(0, commands + ":");
    }
    out.push_back("PATH=" + path);
    const std::string & top = settings.top;
    const bool below = place.root.size() > top.size() && watch_root_covers(top, place.root);
    out.push_back("GIT_PREFIX=" + (below ? place.root.substr(watch_below_len(top)) + "/" : std::string()));
    if (env.workTree) {
      out.emplace_back("GIT_WORK_TREE=.");
    }
    if (env.gitDir || env.workTree || settings.config.worktree || place.gitDir != watch_child_path(top, ".git")) {
      const std::string dir = env.gitDir.value_or(".git");  // as git was told of it, or looks for it
      const bool there =
        place.root == top && place.gitDir == (git_absolute_(dir) ? dir : watch_child_path(place.root, dir));
      out.push_back("GIT_DIR=" + (there ? dir : git_realpath_(place.gitDir)));
    }
    return out;
  }

  /** The bytes of a file or a text for a program, a piece at a time, each after `head` bytes left free. */
  class GitFilterSource : NonCopyable {
   public:
    static constexpr size_t MOST = 65516;  // of a packet

    GitFilterSource(const std::string & path, size_t head) :
      file_(FfshFile::open_regular(path.c_str())), head_(head), buffer_(new (std::nothrow) char[head + MOST]) {
      this->failed_ = !this->file_ || !this->buffer_;
    }

    /** Of `text`, which outlives this. */
    GitFilterSource(std::string_view text, size_t head) :
      text_(text), head_(head), buffer_(new (std::nothrow) char[head + MOST]) {
      this->failed_ = !this->buffer_;
    }

    bool failed() const noexcept { return this->failed_; }

    /** The next piece, the bytes left free before it in front; empty at the end, or where it cannot be read. */
    std::string_view next() {
      const int64_t got = this->failed_ || this->ended_ ? 0 : this->read_(this->buffer_.get() + this->head_);
      this->failed_ = this->failed_ || got < 0;
      this->ended_ = this->ended_ || got <= 0;
      if (got <= 0) {
        return {};
      }
      this->at_ += static_cast<uint64_t>(got);
      return {this->buffer_.get(), this->head_ + static_cast<size_t>(got)};
    }

    char * head() noexcept { return this->buffer_.get(); }

    /** Whether it has `bytes` bytes: as read to its end or, where the program wanted no more, as it is now. */
    bool is(uint64_t bytes) const {
      return !this->failed_ &&
        (this->ended_    ? this->at_ == bytes
           : this->text_ ? this->text_->size() == bytes
                         : this->file_.fsize() == static_cast<int64_t>(bytes));
    }

   private:
    /** The bytes from at_ on into `to`, at most MOST: how many, or an error below 0. */
    int64_t read_(char * to) {
      if (!this->text_) {
        return this->file_.pread_at_most(to, MOST, static_cast<size_t>(this->at_));
      }
      return static_cast<int64_t>(this->text_->copy(to, MOST, static_cast<size_t>(this->at_)));
    }

    FfshFile file_;
    const std::optional<std::string_view> text_;  // in place of file_
    const size_t head_;
    std::unique_ptr<char[]> buffer_;
    uint64_t at_ = 0;
    bool failed_ = false;
    bool ended_ = false;
  };

  /** The packets of git's protocol (gitprotocol-common(5), pkt-line) a program prints, as git reads them. */
  class GitPackets {
   public:
    enum class Kind : uint8_t {
      MORE,  // none whole yet
      BYTES,
      END,  // of a list, or of the content
      BAD,  // git ends
    };

    void add(std::string_view bytes) {
      this->held_.erase(0, this->at_);
      this->at_ = 0;
      this->held_ += bytes;
    }

    /** The next one into `bytes`, valid until the next add(); `line`: less its line end, an empty one ending a list. */
    Kind next(std::string_view & bytes, bool line) {
      static constexpr size_t HEAD = 4;
      const std::string_view left = std::string_view(this->held_).substr(this->at_);
      if (left.size() < HEAD) {
        return Kind::MORE;
      }
      size_t size = 0;
      for (const char digit : left.substr(0, HEAD)) {
        const size_t value = std::string_view("0123456789abcdef0123456789ABCDEF").find(digit);
        if (value == std::string_view::npos) {
          return Kind::BAD;
        }
        size = (size * 16) + (value % 16);
      }
      if (size == 3 || size >= HEAD + (line ? LINE_ROOM : GitFilterSource::MOST + 1)) {
        return Kind::BAD;
      }
      if (size < HEAD) {
        this->at_ += HEAD;
        return Kind::END;
      }
      if (left.size() < size) {
        return Kind::MORE;
      }
      this->at_ += size;
      bytes = left.substr(HEAD, size - HEAD);
      if (line) {
        bytes.remove_suffix(bytes.ends_with('\n') ? 1 : 0);
      }
      const bool ends = bytes.empty();
      bytes = line ? bytes.substr(0, bytes.find('\0')) : bytes;
      return ends ? Kind::END : Kind::BYTES;
    }

    /** `bytes` as one packet at the end of `out`. */
    static void put(std::string & out, std::string_view bytes) {
      char head[4];
      size_(head, bytes.size());
      out.append(head, sizeof(head));
      out += bytes;
    }

    /** The head of a packet of `size` bytes into `head`. */
    static void size_(char * head, size_t size) noexcept {
      for (int i = 3; i >= 0; --i) {
        head[i] = "0123456789abcdef"[(size + 4) >> (4U * static_cast<unsigned>(3 - i)) & 15U];
      }
    }

   private:
    static constexpr size_t LINE_ROOM = 65520;

    std::string held_;
    size_t at_ = 0;  // what is read of it
  };

  /** The filter programs of one call. One run by filter.X.process serves all its files, whichever filter names it, and
   *  ends with the call, waited for. Each file is asked once, where git asks again at each read of it. For any
   *  thread, one at a time, which waits for a program as long as git does: for ever. */
  class GitFilterPrograms : NonCopyable {
   public:
    /** `alone`: each file is answered as if it was the only one, so a program that gives up at one is started again for
     *  the next. Else none is, as in one run of git. */
    GitFilterPrograms(const GitRepository & repository, const GitSettings & settings, bool alone) :
      repository_(repository), settings_(settings), alone_(alone) {}

    using Text = std::shared_ptr<const GitFilterText>;

    /** Whether ask() tells the file `name` of stat `st` with no program asked, and whatever else is asked before: what
     *  a process made of it holds only until that gives up at another file. */
    bool knows(const GitFilter & filter, const std::string & name, const GitWorkStat & st) {
      const std::scoped_lock lock(this->mutex_);
      return filter.command.empty() || this->gaveUp_(filter) ||
        (!filter.process && this->held_(filter, name, st) != nullptr);
    }

    /** Whether a process gave up: files it made a text of are read as they are from then on. */
    bool gaveUp() {
      const std::scoped_lock lock(this->mutex_);
      return std::ranges::any_of(this->running_, [](const auto & each) {
        return (each.second->can & CLEAN) == 0;
      });
    }

    /** What `filter`, which outlives this, makes of the file `path` of stat `st`, into `text` where it is one;
     *  `name`: the index's. */
    GitFiltered ask(
      const GitFilter & filter, const std::string & name, const std::string & path, const GitWorkStat & st, Text & text
    ) {
      const std::scoped_lock lock(this->mutex_);
      if (filter.command.empty() || this->gaveUp_(filter)) {
        return GitFiltered::FAILED;  // a file it made a text of too: git reads it again without
      }
      if (const Answer * const held = this->held_(filter, name, st); held != nullptr) {
        text = held->text;
        return held->failed ? GitFiltered::FAILED : GitFiltered::TEXT;
      }
      const GitFiltered filtered = this->run_(filter, name, path, st.size, text);
      if (filtered == GitFiltered::TEXT || filtered == GitFiltered::FAILED) {
        const size_t size = text == nullptr ? 0 : text->view().size();
        const bool keeps = !this->alone_ && size <= git_size_limit_(GIT_LIMIT_FILTER_KEPT) - this->kept_;
        this->kept_ += keeps ? size : 0;
        this->answers_[name] = {
          .filter = &filter, .st = st, .text = keeps ? text : nullptr, .failed = filtered == GitFiltered::FAILED
        };
      }
      return filtered;
    }

    /** What `filter`, a checkout's, makes of `bytes`, those of the blob `id` (in hex), for the file `name`, into `text`
     *  where it is one. Asked each time. */
    GitFiltered smudge(
      const GitFilter & filter, const std::string & name, std::string_view id, std::string_view bytes, Text & text
    ) {
      const std::scoped_lock lock(this->mutex_);
      if (filter.command.empty()) {
        return GitFiltered::FAILED;
      }
      return this->work_(bytes.size(), text, [&](GitFilterText & out) {
        GitFilterSource source(bytes, headOf_(filter));
        return this->convert_({.filter = filter, .name = name, .source = source, .bytes = bytes.size(), .id = id}, out);
      });
    }

    /** Whether the program that gave a text of the file `name` gave up since: git, where it reads that again, reads it
     *  as it is. */
    bool outlived(const std::string & name) {
      const std::scoped_lock lock(this->mutex_);
      const auto at = this->answers_.find(name);
      return at != this->answers_.end() && !at->second.failed && this->gaveUp_(*at->second.filter);
    }

    /** The text ask() gave of the file `name`, which is `path`; null where it gives none now. */
    Text again(const std::string & name, const std::string & path) {
      const std::scoped_lock lock(this->mutex_);
      const auto at = this->answers_.find(name);
      if (at == this->answers_.end()) {
        return nullptr;
      }
      Text text = at->second.text;
      if (
        text == nullptr && this->run_(*at->second.filter, name, path, at->second.st.size, text) != GitFiltered::TEXT
      ) {
        return nullptr;
      }
      return text;
    }

   private:
    struct Answer {
      const GitFilter * filter = nullptr;
      GitWorkStat st;
      Text text;  // null: failed, or not kept
      bool failed = false;
    };

    /** The answer that stands for the file `name` of stat `st`; null: none. */
    const Answer * held_(const GitFilter & filter, const std::string & name, const GitWorkStat & st) const {
      const auto at = this->answers_.find(name);
      const bool holds = at != this->answers_.end() && at->second.st == st &&
        at->second.filter->command == filter.command && (at->second.failed || at->second.text != nullptr);
      return holds ? &at->second : nullptr;
    }

    /** Whether `filter`'s program has told it converts no more. */
    bool gaveUp_(const GitFilter & filter) const {
      const auto at = this->running_.find(filter.command);
      return filter.process && at != this->running_.end() && (at->second->can & CLEAN) == 0;
    }

    /** What a process says it can do, and is asked for. */
    enum Can : uint8_t { CLEAN = 1, SMUDGE = 2 };

    /** One text for a program. */
    struct Job {
      const GitFilter & filter;
      const std::string & name;  // the file's, in the index
      GitFilterSource & source;
      uint64_t bytes;  // how many it has to give
      std::string_view id;  // of the blob a checkout converts, in hex; empty: a file's text, to clean
    };

    /** The bytes a source leaves free for `filter`. */
    static size_t headOf_(const GitFilter & filter) noexcept { return filter.process ? 4 : 0; }

    /** What `filter` cleans the file `path` of `bytes` bytes to. */
    GitFiltered run_(
      const GitFilter & filter, const std::string & name, const std::string & path, uint64_t bytes, Text & text
    ) {
      return this->work_(bytes, text, [&](GitFilterText & out) {
        GitFilterSource source(path, headOf_(filter));
        return this->convert_({.filter = filter, .name = name, .source = source, .bytes = bytes, .id = {}}, out);
      });
    }

    GitFiltered convert_(const Job & job, GitFilterText & out) {
      return job.source.failed() ? GitFiltered::UNKNOWN
        : job.filter.process     ? this->process_(job, out)
                                 : this->single_(job, out);
    }

    /** What `convert(out)` answers, its text, of about `bytes` bytes, into `text`. */
    template <typename Convert>
    GitFiltered work_(uint64_t bytes, Text & text, const Convert & convert) {
      if (const ThreadPool * const pool = ThreadPool::current(); pool != nullptr && pool->is_shutdown()) {
        return GitFiltered::UNKNOWN;  // it would be started to be ended
      }
      ThreadPool::long_wait();
      if (this->env_.empty()) {
        this->env_ = git_program_env_(this->repository_, this->settings_, this->path_);
      }
      const auto made = std::make_shared<GitFilterText>();
      made->reserve(bytes);
      const GitFiltered filtered = convert(*made);
      text = filtered == GitFiltered::TEXT ? made : nullptr;
      return filtered;
    }

    struct Running {
      ChildProcess child;
      GitPackets packets;
      unsigned can = 0;  // Can's
    };

    GitFiltered single_(const Job & job, GitFilterText & out) {
      GitFilterSource & source = job.source;
      std::string command;
      for (size_t i = 0; i < job.filter.command.size(); ++i) {
        const std::string_view two = std::string_view(job.filter.command).substr(i, 2);
        if (two == "%f") {
          quote_(job.name, command);
        } else if (two == "%%") {
          command += '%';
        } else {
          command += two[0];
          continue;
        }
        ++i;
      }
      ChildProcess child;
      if (const GitFiltered started = this->start_(child, command); started != GitFiltered::TEXT) {
        return started;
      }
      const ChildProcess::Ended ended = child.exchange(
        [&source] {
          return source.next();
        },
        [&out](std::string_view printed) {
          out.add(printed);
          return true;
        },
        true
      );
      const std::optional<bool> well = child.wait();
      if (ended != ChildProcess::Ended::DONE || !well || !source.is(job.bytes)) {
        return GitFiltered::UNKNOWN;
      }
      return !*well ? GitFiltered::FAILED : out.full() ? GitFiltered::UNKNOWN : GitFiltered::TEXT;
    }

    GitFiltered process_(const Job & job, GitFilterText & out) {
      GitFilterSource & source = job.source;
      const std::string & command = job.filter.command;
      const Can wanted = job.id.empty() ? CLEAN : SMUDGE;
      auto at = this->running_.find(command);
      if (at == this->running_.end()) {
        auto running = std::make_unique<Running>();
        GitFiltered started = this->start_(running->child, command);
        if (started == GitFiltered::TEXT) {
          started = greet_(*running);
          if (started != GitFiltered::TEXT) {
            running->child.kill(SIGTERM);
          }
        }
        if (started != GitFiltered::TEXT) {
          return started;
        }
        at = this->running_.emplace(command, std::move(running)).first;
      }
      Running & running = *at->second;
      if ((running.can & wanted) == 0) {
        return GitFiltered::FAILED;
      }
      std::string head;
      GitPackets::put(head, wanted == CLEAN ? "command=clean\n" : "command=smudge\n");
      GitPackets::put(head, "pathname=" + job.name + "\n");
      if (wanted == SMUDGE) {  // git lets one that can put it off do so (can-delay): asked in turn, each answers here
        GitPackets::put(head, "blob=" + std::string(job.id) + "\n");
      }
      head += END;
      enum : uint8_t { HEAD, CONTENT, LAST } asks = HEAD;
      const auto next = [&]() -> std::string_view {
        if (asks == HEAD) {
          asks = CONTENT;
          return head;
        }
        if (asks == CONTENT) {
          const std::string_view piece = source.next();
          if (!piece.empty()) {
            GitPackets::size_(source.head(), piece.size() - 4);
            return piece;
          }
          asks = LAST;
          return END;
        }
        return {};
      };
      enum : uint8_t { STATUS, TEXT, VERDICT } tells = STATUS;
      std::string status;  // the last one told
      const GitFiltered talked = talk_(
        running,
        next,
        [&](GitPackets::Kind kind, std::string_view packet) {
          const bool ends = kind == GitPackets::Kind::END;
          if (tells == TEXT) {
            if (ends) {
              tells = VERDICT;
            } else {
              out.add(packet);
            }
            return true;
          }
          if (!ends) {
            status = packet.starts_with(STATUS_IS) ? packet.substr(STATUS_IS.size()) : status;
            return true;
          }
          const bool more = tells == STATUS && status == "success";
          tells = TEXT;
          return more;
        },
        [&tells] {
          return tells != TEXT;
        }
      );
      if (talked != GitFiltered::TEXT || (status != "success" && status != "error" && status != "abort")) {
        running.child.kill(SIGTERM);
        this->running_.erase(at);
        return talked == GitFiltered::TEXT ? GitFiltered::FAILED : talked;
      }
      if (status == "abort") {
        if (this->alone_) {
          this->running_.erase(at);
        } else {
          running.can &= ~static_cast<unsigned>(wanted);
        }
      }
      if (!source.is(job.bytes)) {
        return GitFiltered::UNKNOWN;
      }
      return status != "success" ? GitFiltered::FAILED : out.full() ? GitFiltered::UNKNOWN : GitFiltered::TEXT;
    }

    /** talk_, giving `text` and reading lines. */
    template <typename Take>
    static GitFiltered say_(Running & running, std::string_view text, const Take & take) {
      const auto next = [&text] {
        return std::exchange(text, std::string_view());
      };
      return talk_(running, next, take, [] {
        return true;
      });
    }

    /** The handshake of the long-running process protocol, version 2: what the program can do into `running`. */
    static GitFiltered greet_(Running & running) {
      std::string hello;
      GitPackets::put(hello, "git-filter-client\n");
      GitPackets::put(hello, "version=2\n");
      hello += END;
      int step = 0;
      bool right = true;
      const GitFiltered greeted = say_(running, hello, [&](GitPackets::Kind kind, std::string_view line) {
        const bool ends = kind == GitPackets::Kind::END;
        right = step == 0 ? !ends && line == "git-filter-server"
          : step == 1     ? !ends && line.starts_with(VERSION_IS) && isTwo_(std::string(line.substr(VERSION_IS.size())))
                          : ends;
        return right && ++step < 3;
      });
      if (greeted != GitFiltered::TEXT || !right) {
        return greeted == GitFiltered::TEXT ? GitFiltered::FAILED : greeted;
      }
      std::string asked;
      for (const char * const can : {"capability=clean\n", "capability=smudge\n", "capability=delay\n"}) {
        GitPackets::put(asked, can);
      }
      asked += END;
      const GitFiltered told = say_(running, asked, [&](GitPackets::Kind kind, std::string_view line) {
        if (kind == GitPackets::Kind::BYTES && line.starts_with(CAPABILITY_IS)) {
          const std::string_view can = line.substr(CAPABILITY_IS.size());
          running.can |= can == "clean" ? CLEAN : can == "smudge" ? SMUDGE : 0U;
          right = right && (can == "clean" || can == "smudge" || can == "delay");
        }
        return right && kind != GitPackets::Kind::END;
      });
      return right ? told : GitFiltered::FATAL;
    }

    /** Gives `running` what `next` returns and `take` each packet it answers, read as a line where `lines()`, until it
     *  wants no more: TEXT; FAILED where the program went away, FATAL where git cannot read a packet. */
    template <typename Next, typename Take, typename Lines>
    static GitFiltered talk_(Running & running, const Next & next, const Take & take, const Lines & lines) {
      bool bad = false;
      const ChildProcess::Ended ended = running.child.exchange(
        next,
        [&](std::string_view printed) {
          running.packets.add(printed);
          for (;;) {
            std::string_view packet;
            const GitPackets::Kind kind = running.packets.next(packet, lines());
            bad = kind == GitPackets::Kind::BAD;
            if (kind == GitPackets::Kind::MORE || bad || !take(kind, packet)) {
              return kind == GitPackets::Kind::MORE;
            }
          }
        },
        false
      );
      return bad                               ? GitFiltered::FATAL
        : ended == ChildProcess::Ended::DONE   ? GitFiltered::TEXT
        : ended == ChildProcess::Ended::CLOSED ? GitFiltered::FAILED
                                               : GitFiltered::UNKNOWN;
    }

    /** Whether git reads `text` as the version 2. */
    static bool isTwo_(const std::string & text) {
      char * end = nullptr;
      errno = 0;
      const long version = std::strtol(text.c_str(), &end, 10);
      return errno == 0 && end != text.c_str() && *end == '\0' && version == 2;
    }

    /** Starts `command` at the top, by a shell where it has a character that means something to one: TEXT, else what
     *  came of it. */
    GitFiltered start_(ChildProcess & child, const std::string & command) {
      static constexpr const char * SHELL = "/bin/sh";
      const std::string & top = this->settings_.top;
      int error = 0;
      if (command.find_first_of("|&;<>()$`\\\"' \t\n*?[#~=%") != std::string::npos) {
        error = child.start(SHELL, {SHELL, "-c", command, command}, this->env_, top);
      } else {
        const bool named = command.find('/') != std::string::npos;
        const std::string file = named ? fromTop_(command) : this->find_(command);
        error = file.empty() ? ENOENT : child.start(file, {named ? command : file}, this->env_, top);
        if (error == ENOEXEC) {
          error = child.start(SHELL, {SHELL, file}, this->env_, top);
        }
      }
      return error == 0                                                            ? GitFiltered::TEXT
        : error == EAGAIN || error == ENOMEM || error == EMFILE || error == ENFILE ? GitFiltered::UNKNOWN
                                                                                   : GitFiltered::FAILED;
    }

    /** The program `name` on PATH, an empty part of which is the top; empty: none. */
    std::string find_(const std::string & name) const {
      for (size_t start = 0; !this->path_.empty() && start <= this->path_.size();) {
        const size_t colon = std::min(this->path_.find(':', start), this->path_.size());
        const std::string folder = this->path_.substr(start, colon - start);
        const std::string file = this->fromTop_(folder.empty() ? name : folder + "/" + name);
        struct stat st{};
        if (::stat(file.c_str(), &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & S_IXUSR) != 0) {
          return file;
        }
        start = colon + 1;
      }
      return {};
    }

    std::string fromTop_(const std::string & path) const { return git_path_from_(this->settings_.top, path); }

    /** `text` at the end of `out` as one word of the shell, as git quotes it. */
    static void quote_(std::string_view text, std::string & out) {
      out += '\'';
      for (const char byte : text) {
        if (byte == '\'' || byte == '!') {
          out += "'\\";
          out += byte;
          out += '\'';
        } else {
          out += byte;
        }
      }
      out += '\'';
    }

    static constexpr std::string_view END = "0000";
    static constexpr std::string_view STATUS_IS = "status=";
    static constexpr std::string_view VERSION_IS = "version=";
    static constexpr std::string_view CAPABILITY_IS = "capability=";

    const GitRepository & repository_;
    const GitSettings & settings_;
    const bool alone_;
    std::mutex mutex_;  // what follows, a program's answer waited for under it
    std::unordered_map<std::string, Answer> answers_;  // by name
    size_t kept_ = 0;  // the bytes of their texts
    std::vector<std::string> env_;  // once one is started
    std::string path_;  // its PATH
    std::unordered_map<std::string, std::unique_ptr<Running> > running_;  // by command
  };
#endif

}  // namespace fast_fs_hash

#endif
