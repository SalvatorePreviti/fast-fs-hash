/**
 * git-write-index-core.h — the index of a repository that has none, written without a git process
 * (gitformat-index(5)), with the stat of each file whose content is its entry's, so that git reads it as clean.
 */

#ifndef _FAST_FS_HASH_GIT_WRITE_INDEX_CORE_H
#define _FAST_FS_HASH_GIT_WRITE_INDEX_CORE_H

#include "core/NonCopyable.h"
#include "git/GitRepository.h"
#include "git/git-config-refusals.h"
#include "git/git-files.h"
#include "git/git-filter-core.h"
#include "git/git-index-core.h"
#include "git/git-objects-core.h"
#include "git/git-repository-core.h"
#include "git/git-status-core.h"
#include "git/git-write-objects-core.h"
#include "io/FfshFile.h"
#include "io/file-stamp.h"
#include "io/path-spelling.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <ctime>
#  include <sys/stat.h>
#endif

namespace fast_fs_hash {

  /** An entry of an index to write. */
  struct GitNewEntry {
    std::string name;  // from the work tree's top, `/`-separated
    uint32_t mode = 0;
    std::array<uint8_t, GIT_OID_MAX> oid{};
    bool assumed = false;  // marked assume-unchanged
    uint16_t extended = 0;  // the marks of version 3: GitIndexTable::Entry's
  };

  /** What core.sharedRepository, the last of `entries`, asks of the mode of a file in .git (git_config_perm): bits to
   *  add, or negated, all it has; 0: nothing. None where git refuses it. */
  inline std::optional<int> git_shared_perm_(const GitConfigEntries & entries) {
    static constexpr int GROUP = 0660;
    static constexpr int ALL = 0664;
    std::optional<int> perm = 0;
    for (const auto & [key, value] : entries.list) {
      if (key != "core.sharedrepository") {
        continue;
      }
      int octal = 0;
      const char * const end = value ? value->data() + value->size() : nullptr;
      if (!value || *value == "group") {
        perm = GROUP;
      } else if (value->empty() || *value == "umask") {
        perm = 0;
      } else if (*value == "all" || *value == "world" || *value == "everybody") {
        perm = ALL;
      } else if (
        const auto read = std::from_chars(value->data(), end, octal, 8); read.ec != std::errc() || read.ptr != end
      ) {
        const std::optional<bool> truth = git_config_truth_(value);
        perm = truth ? std::optional(*truth ? GROUP : 0) : std::nullopt;
      } else if (octal <= 2) {
        perm = octal == 0 ? 0 : octal == 1 ? GROUP : ALL;
      } else {
        perm = (octal & 0600) == 0600 ? std::optional(-(octal & 0666)) : std::nullopt;
      }
    }
    return perm;
  }

  /** The version git gives an index it makes where there is none (get_index_format_default). */
  inline uint32_t git_new_index_version_(const GitConfigEntries & entries) {
    int many = 2;
    std::optional<int> version;
    for (const auto & [key, value] : entries.list) {
      if (key == "feature.manyfiles") {
        many = git_config_truth_(value).value_or(false) ? 4 : 2;
      } else if (key == "index.version") {
        version = value ? git_config_int_(*value) : std::nullopt;
      }
    }
    const int taken = version && *version >= 0 ? *version : many;
    return taken < 2 || taken > 4 ? 2 : static_cast<uint32_t>(taken);
  }

  /** git's lock on the index `path`, the file it is written as: gone with this but where commit() made it the index. */
  class GitIndexLock : NonCopyable {
   public:
    /** `shared`: git_shared_perm_'s. */
    GitIndexLock(std::string path, int shared, GitWriteAnswer & answer) :
      path_(std::move(path)), lock_(this->path_ + ".lock"), shared_(shared), answer_(answer) {}

    ~GitIndexLock() {
      if (this->held_) {
        this->file_.close();
        FfshFile::unlink_file(this->lock_.c_str());
      }
    }

    /** False where another holds it, or the system refuses the file, as in a folder that is not there. */
    bool take() {
      this->file_ = FfshFile::create_new(this->lock_.c_str(), 0666, false);  // git makes no folder for one
      this->held_ = static_cast<bool>(this->file_);
      return (this->held_ && this->shares_()) || git_write_failed_(this->answer_, "create", this->lock_);
    }

    /** Makes `bytes` the index, its time `time` (0: that of the write); false where the system refuses. */
    bool commit(const std::string & bytes, uint64_t time) {
      bool written = this->file_.write_all(reinterpret_cast<const uint8_t *>(bytes.data()), bytes.size()) &&
        (time == 0 || setTime_(this->file_, time));
      if (!written) [[unlikely]] {
        git_write_failed_(this->answer_, "write", this->lock_);
      }
      if (!this->file_.close() && written) [[unlikely]] {
        written = git_write_failed_(this->answer_, "write", this->lock_);
      }
      if (written && !FfshFile::rename_file(this->lock_.c_str(), this->path_.c_str())) [[unlikely]] {
        written = git_write_failed_(this->answer_, "rename", this->lock_);
      }
      this->held_ = !written;
      return written;
    }

   private:
    /** Gives the file the mode core.sharedRepository asks for (adjust_shared_perm). */
    bool shares_() const noexcept {
#ifndef _WIN32
      struct stat st{};
      if (this->shared_ != 0) {
        return ::fstat(this->file_.fd, &st) == 0 &&
          ::fchmod(
            this->file_.fd,
            static_cast<mode_t>(this->shared_ < 0 ? -this->shared_ : (st.st_mode & 07777) | this->shared_)
          ) == 0;
      }
#endif
      return true;
    }

    static bool setTime_(const FfshFile & file, uint64_t time) noexcept {
#ifdef _WIN32
      const uint64_t ticks = time / 100;
      const FILETIME stamp{
        .dwLowDateTime = static_cast<DWORD>(ticks), .dwHighDateTime = static_cast<DWORD>(ticks >> 32)
      };
      return ::SetFileTime(reinterpret_cast<HANDLE>(::_get_osfhandle(file.fd)), nullptr, nullptr, &stamp) != 0;
#else
      struct timespec stamp{};
      stamp.tv_sec = static_cast<time_t>(time / 1000000000ULL);
      stamp.tv_nsec = static_cast<long>(time % 1000000000ULL);
      const struct timespec times[2] = {stamp, stamp};
      return ::futimens(file.fd, times) == 0;
#endif
    }

    const std::string path_;
    const std::string lock_;
    const int shared_;
    GitWriteAnswer & answer_;
    FfshFile file_;
    bool held_ = false;
  };

  /** The bytes of an index: its head, then each of `entries` by add(), then git_append_sum_. */
  class GitIndexText {
   public:
    /** In `version`, 2 to 4, of which 2 and 3 as the entries need. */
    GitIndexText(uint32_t version, const std::vector<GitNewEntry> & entries, size_t oidSize) :
      oidSize_(oidSize), packed_(version == 4) {
      const bool marked = std::ranges::any_of(entries, [](const GitNewEntry & entry) {
        return entry.extended != 0;
      });
      this->bytes.assign("DIRC", 4);
      git_append_be32_(this->bytes, this->packed_ ? 4 : marked ? 3 : 2);
      git_append_be32_(this->bytes, static_cast<uint32_t>(entries.size()));
    }

    /** Appends the next of the entries, whose file has the stat `st`. */
    void add(const GitNewEntry & entry, const GitWorkStat & st) {
      std::string & out = this->bytes;
      const size_t start = out.size();
      const auto low = static_cast<uint32_t>(st.size);
      for (const uint32_t field : {
             st.ctimeSec,
             st.ctimeNsec,
             st.mtimeSec,
             st.mtimeNsec,
             st.dev,
             st.ino,
             entry.mode,
             st.uid,
             st.gid,
             low == 0 && st.size != 0 ? 0x80000000U : low,  // 0 would tell git to read the file
           }) {
        git_append_be32_(out, field);
      }
      out.append(reinterpret_cast<const char *>(entry.oid.data()), this->oidSize_);
      this->append16_(
        static_cast<uint32_t>(std::min<size_t>(entry.name.size(), 0xFFF)) | (entry.assumed ? 0x8000U : 0U) |
        (entry.extended != 0 ? 0x4000U : 0U)
      );
      if (entry.extended != 0) {
        this->append16_(entry.extended);
      }
      const std::string_view name = entry.name;
      if (!this->packed_) {
        out += name;
        out.append(8 - ((out.size() - start) % 8), '\0');
        return;
      }
      // Version 4: how much of the name before goes, then what comes in its place
      const auto same = static_cast<size_t>(std::ranges::mismatch(name, this->above_).in1 - name.begin());
      this->appendOffset_(this->above_.size() - same);
      out += name.substr(same);
      out += '\0';
      this->above_ = name;
    }

    std::string bytes;

   private:
    void append16_(uint32_t value) {
      this->bytes += static_cast<char>((value >> 8U) & 0xFFU);
      this->bytes += static_cast<char>(value & 0xFFU);
    }

    /** What git_next_offset_ reads (git's encode_varint). */
    void appendOffset_(size_t value) {
      char digits[10];
      size_t at = sizeof(digits) - 1;
      digits[at] = static_cast<char>(value & 0x7FU);
      while ((value >>= 7U) != 0) {
        --value;
        digits[--at] = static_cast<char>(0x80U | (value & 0x7FU));
      }
      this->bytes.append(digits + at, sizeof(digits) - at);
    }

    const size_t oidSize_;
    const bool packed_;
    std::string_view above_;  // version 4: the name before, one of the entries'
  };

  /** Appends the untracked cache `cache` (gitformat-index(5)) with no folder in it, as git writes one it has yet to
   *  fill: it stays on, and nothing it says is of the files before. Nothing where it does not read, as to git. */
  inline void git_append_untracked_(std::string & out, std::string_view cache, size_t oidSize) {
    const auto * const start = reinterpret_cast<const uint8_t *>(cache.data());
    const uint8_t * const end = start + cache.size();
    const uint8_t * at = start;
    const size_t fixed = 36 + 36 + 4 + (2 * oidSize);  // the stats of two exclude files, the flags, the files' ids
    uint64_t place = 0;  // the size of the name of the machine and folder it is for
    if (!git_next_offset_(at, end, place) || place > cache.size() || static_cast<size_t>(end - at) < place + fixed) {
      return;
    }
    const size_t excludes = static_cast<size_t>(at - start) + place + fixed;  // the name of the exclude files, a NUL
    const size_t nul = cache.find('\0', excludes);
    if (nul == std::string_view::npos) {
      return;
    }
    out += "UNTR";
    git_append_be32_(out, static_cast<uint32_t>(nul + 2));
    out += cache.substr(0, nul + 1);
    out += '\0';  // no folders
  }

  /** The entries of a new index, and what it takes to write them; `method`: the one asked, which a refusal names. */
  class GitIndexWriter : NonCopyable {
   public:
    GitIndexWriter(
      GitRepository & repository, GitRepositoryObjects & opened, GitWriteAnswer & answer, std::string_view method
    ) :
      repository_(repository), opened_(opened), answer_(answer), method_(method) {}

    const std::vector<GitNewEntry> & entries() const noexcept { return this->entries_; }

    /** Gives the entry `i` the marks `assumed` and `extended` of one an index has. */
    void mark(size_t i, bool assumed, uint16_t extended) noexcept {
      this->entries_[i].assumed = assumed;
      this->entries_[i].extended = extended;
    }

    /** What takeTree() took. */
    enum class Taken : uint8_t {
      ALL,
      NO_TREE,  // the id is of none: a refusal told
      BROKEN,  // git reads no tree of its own there: a refusal told
      UNREAD,  // only git can read a tree of it, as one a partial clone may fetch: nothing told
    };

    /** Takes the files and submodules of the tree `id` is, or leads to as a commit or a tag. */
    Taken takeTree(const std::string & id) {
      struct Open {
        GitObject tree;
        const uint8_t * at;
        size_t prefix;
      };
      GitObjectStore & store = *this->opened_.store;
      const size_t oidSize = this->opened_.oidSize;
      uint8_t oid[GIT_OID_MAX];
      GitObject tree;
      const bool whole = this->opened_.id(id, oid);
      if (!whole || !store.readTree(oid, tree, oid, true, false)) {
        // `oid`: where readTree ended, an object that is there but no tree, or one that did not read
        if (whole && !store.absent(oid) && store.typeOf(oid) == 0) {
          git_why_("object of ", id);
          return Taken::UNREAD;
        }
        this->refuse_("no tree of the repository", id);
        return Taken::NO_TREE;
      }
      std::vector<Open> open;
      std::string name;
      const auto enter = [&](GitObject && entered) {
        const uint8_t * const at = entered.bytes.get();
        open.push_back({.tree = std::move(entered), .at = at, .prefix = name.size()});
      };
      enter(std::move(tree));
      while (!open.empty()) {
        Open & folder = open.back();
        name.resize(folder.prefix);
        const uint8_t * const end = folder.tree.bytes.get() + folder.tree.size;
        if (folder.at == end) {
          open.pop_back();
          continue;
        }
        GitTreeEntry entry;
        if (!git_next_tree_entry_(folder.at, end, oidSize, entry)) [[unlikely]] {
          this->refuse_("a tree git does not read", id);
          return Taken::BROKEN;
        }
        name += entry.name;
        if (entry.mode != GIT_MODE_FOLDER) {
          GitNewEntry & taken = this->entries_.emplace_back(GitNewEntry{.name = name, .mode = entry.mode});
          std::memcpy(taken.oid.data(), entry.oid, oidSize);
          continue;
        }
        name += '/';
        if (store.deeper(open.size())) [[unlikely]] {
          this->refuse_("a folder deeper than git reads", name);
          return Taken::BROKEN;
        }
        GitObject below;
        if (!store.readParsed(entry.oid, below)) [[unlikely]] {
          git_why_("object of ", name);
          return Taken::UNREAD;  // one gone from a store that holds every object failed the call as damaged
        }
        enter(std::move(below));
      }
      return Taken::ALL;
    }

    /** Takes `listed`: for each entry its mode, one an index has, a space, its id, a tab, its name and a NUL. */
    bool takeListed(std::string_view listed) {
      while (!listed.empty()) {
        const std::string_view line = listed.substr(0, listed.find('\0'));
        listed.remove_prefix(line.size() + 1);
        const size_t space = line.find(' ');
        const size_t tab = line.find('\t', space);
        GitNewEntry & entry = this->entries_.emplace_back();
        entry.name = line.substr(tab + 1);
        for (const char digit : line.substr(0, space)) {
          entry.mode = (entry.mode << 3U) | static_cast<uint32_t>(digit - '0');
        }
        const std::string id(line.substr(space + 1, tab - space - 1));
        if (!this->opened_.id(id, entry.oid.data())) {
          return this->refuse_("an id that is not a whole one of the repository's format", entry.name);
        }
      }
      return true;
    }

    /** Writes the index, at `path`, of what was taken; false where git would refuse an entry, or the system a file. */
    bool write(const std::string & path) {
      // The index's time, by which git tells a file it must read again from one it can trust by its stat: not after a
      // file was read here nor may be written with its time kept (fsh_racy); a tick back, as a kernel's clock may lag
      uint64_t time = fsh_clock_ns() - FSH_RACY_FINE_NS;
      const std::string bytes = this->bytes_(time);
      GitIndexLock lock(path, git_shared_perm_(this->opened_.settings->entries).value_or(0), this->answer_);
      if (!lock.take()) [[unlikely]] {
        return false;
      }
      if (git_entry_kind_(path) != GitEntryKind::GONE) {  // asked under git's own lock: none comes between
#ifdef _WIN32
        ::SetLastError(ERROR_FILE_EXISTS);
#else
        errno = EEXIST;
#endif
        return git_write_failed_(this->answer_, "create", path);
      }
      return lock.commit(bytes, time);
    }

    /** The entry `name`, once ordered(); null: none. */
    const GitNewEntry * at(std::string_view name) const noexcept {
      const auto found = std::ranges::lower_bound(this->entries_, name, {}, [](const GitNewEntry & entry) {
        return std::string_view(entry.name);
      });
      return found != this->entries_.end() && found->name == name ? &*found : nullptr;
    }

    /** Puts the entries in git's order; whether git takes them and, with `blobs`, the repository holds the file of
     *  each. */
    bool ordered(bool blobs) {
      std::ranges::sort(this->entries_, {}, &GitNewEntry::name);
      return this->checked_(blobs);
    }

   private:
#ifdef _WIN32
    static constexpr uint64_t EPOCH_SEC = 11644473600ULL;  // 1970 in fsh_clock_ns's time
#else
    static constexpr uint64_t EPOCH_SEC = 0;
#endif

    bool refuse_(std::string_view fault, const std::string & name) {
      this->answer_.failure = this->method_;
      this->answer_.failure.append(": ").append(fault).append(": '").append(name).append("'");
      return false;
    }

    bool checked_(bool blobs) {
      std::string_view last;
      for (const GitNewEntry & entry : this->entries_) {
        const std::string_view name = entry.name;
        if (name == last) {
          return this->refuse_(name.empty() ? "an empty path" : "two entries of one path", entry.name);
        }
        // Each folder once: those the entry before is in too were looked at with it
        const auto same = static_cast<size_t>(std::ranges::mismatch(name, last).in1 - name.begin());
        size_t from = name.substr(0, same).rfind('/') + 1;
        for (size_t slash = 0; slash != std::string_view::npos; from = slash + 1) {
          slash = name.find('/', from);
          const std::string_view part = name.substr(from, slash - from);
          const bool leaf = slash == std::string_view::npos;
          const char * const fault = part.empty() ? "a path with an empty part"
                                                  : git_name_fault_(part, leaf && entry.mode == GIT_MODE_LINK, true);
          if (fault != nullptr) {
            return this->refuse_(fault, entry.name);
          }
#ifdef _WIN32
          if (part.find('\\') != std::string_view::npos) {
            return this->refuse_("a path with a backslash", entry.name);
          }
#endif
          if (!leaf && this->at(name.substr(0, slash)) != nullptr) {
            return this->refuse_("a file where another entry has a folder", std::string(name.substr(0, slash)));
          }
        }
        if (std::ranges::all_of(entry.oid, [](uint8_t byte) {
              return byte == 0;
            })) {
          return this->refuse_("an entry of the null id", entry.name);  // git writes no index that holds one
        }
        if (blobs && entry.mode != GIT_MODE_GITLINK) {
          GitObjectStore & store = *this->opened_.store;
          const uint8_t type = store.typeOf(entry.oid.data());
          if (type == 0 && !store.absent(entry.oid.data())) {
            return git_why_("object of ", entry.name);  // one a partial clone may fetch
          }
          if (type != GIT_OBJECT_BLOB) {
            return this->refuse_("an entry whose blob is not in the repository", entry.name);
          }
        }
        last = name;
      }
      return true;
    }

    /** The index's bytes; `time` made that of the oldest file whose next write may leave its time as it is. */
    std::string bytes_(uint64_t & time) {
      const GitSettings & settings = *this->opened_.settings;
      const size_t oidSize = this->opened_.oidSize;
      GitIndexObjects objects(this->opened_);
      GitFilterPrograms programs(this->repository_, settings, true);
      // What git asks the index of while it converts a file: its line ends there, a .gitattributes gone from disk
      const auto inIndex = [&](const std::string & name, std::string & text) {
        const GitNewEntry * const found = this->at(name);
        GitIndexTable::Entry entry{};
        if (found != nullptr) {
          entry.mode = found->mode;
          entry.oid = found->oid.data();
        }
        return objects.copy(found == nullptr ? nullptr : &entry, name, text);
      };
      GitEntryJudge judge(
        this->repository_, settings, settings.spelled, {}, inIndex, programs, objects, GitEntryJudge::As::INDEX
      );
      GitIndexText out(git_new_index_version_(settings.entries), this->entries_, oidSize);
      for (const GitNewEntry & entry : this->entries_) {
        GitWorkStat st;
        if (!this->statOf_(judge, entry, st, time)) {
          st = {};
        }
        out.add(entry, st);
      }
      git_append_sum_(out.bytes, oidSize);
      return std::move(out.bytes);
    }

    /** The stat of `entry`'s file into `st`, taken before its content was found to be the entry's; false where it is
     *  not, or only a filter's program could tell. */
    bool statOf_(GitEntryJudge & judge, const GitNewEntry & entry, GitWorkStat & st, uint64_t & time) const {
      if (entry.mode == GIT_MODE_GITLINK) {
        return false;  // git compares the commit checked out there, never the folder's stat
      }
      const bool link = entry.mode == GIT_MODE_LINK;
      const GitSettings & settings = *this->opened_.settings;
      const std::string path = watch_child_path(settings.spelled, entry.name);
      if (
        git_status_lstat_(path, judge.folders, st, nullptr) != GIT_STATUS_CLEAN || st.other ||
        (st.link != link && (st.link || settings.config.symlinks))
      ) {
        return false;
      }
      const uint64_t changed = ((st.mtimeSec + EPOCH_SEC) * 1000000000ULL) + st.mtimeNsec;
      const bool racy = fsh_racy(changed);
      GitEntryJudge::Blob blob;
      if (
        !judge.blob(path, st, link ? GitConversion() : judge.conversion(path, st), blob) ||
        std::memcmp(blob.oid, entry.oid.data(), this->opened_.oidSize) != 0
      ) {
        return false;
      }
      time = racy ? std::min(time, changed) : time;
      return true;
    }

    GitRepository & repository_;
    GitRepositoryObjects & opened_;
    GitWriteAnswer & answer_;
    const std::string_view method_;
    std::vector<GitNewEntry> entries_;
  };

  /** Why `repository` does not open for its work tree. */
  inline const char * git_refused_(GitRepository & repository) {
    std::shared_ptr<const GitSettings> read = repository.open(GitConfigFiles::ALL);
    if (read == nullptr) {
      return "repository not found, or a file of it too large";
    }
    if (read->entered != nullptr) {
      read = read->entered;
    }
    return read->entries.failed || read->entries.partial  ? "config not read"
      : read->entries.refusals.untold(GIT_DECIDES_STATUS) ? "config of a value git refuses"
                                                          : "repository refused";
  }

  /** Opens in `opened` a repository whose index is to be written, at `path`; false where git finds no work tree or only
   *  git can read it. */
  inline bool git_open_index_(GitRepository & repository, GitRepositoryObjects & opened, std::string & path) {
    const std::shared_ptr<const GitSettings> settings = repository.openTree(GitConfigFiles::ALL, GIT_DECIDES_STATUS);
    if (settings == nullptr) {
      return repository.tells && git_why_(git_refused_(repository));
    }
    if (!settings->hasTree()) {
      return git_why_("repository without a work tree");
    }
    if (!opened.open(repository, settings)) {
      return git_why_("repository not read");
    }
    if (!git_shared_perm_(settings->entries)) {
      return git_why_("config core.sharedrepository");
    }
    path = repository.indexFile(*settings);
    return !path.empty() || git_why_("env GIT_INDEX_FILE");
  }

  /** Writes the index of the tree `from`, or where not `isTree` of what it lists (GitIndexWriter::takeListed); false
   *  where git finds no work tree, or only git can read the repository or the tree. */
  inline bool git_write_index_run(
    GitRepository & repository, bool isTree, const std::string & from, GitWriteAnswer & answer
  ) {
    GitRepositoryObjects opened;
    std::string path;
    if (!git_open_index_(repository, opened, path)) {
      return false;
    }
    GitIndexWriter writer(repository, opened, answer, "writeIndex");
    const GitIndexWriter::Taken taken = isTree ? writer.takeTree(from)
      : writer.takeListed(from)                ? GitIndexWriter::Taken::ALL
                                               : GitIndexWriter::Taken::BROKEN;
    if (taken == GitIndexWriter::Taken::ALL) {
      if (!writer.ordered(true)) {
        return !answer.failure.empty();  // none told: a blob only git can fetch
      }
      writer.write(path);
    }
    return taken != GitIndexWriter::Taken::UNREAD;
  }

}  // namespace fast_fs_hash

#endif
