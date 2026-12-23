/**
 * git-write-objects-core.h — objects written without a git process: a loose file each, or one pack (gitformat-pack(5)).
 * An object there loose is made young; one only a pack holds is written again, as a gc may be dropping that pack.
 */

#ifndef _FAST_FS_HASH_GIT_WRITE_OBJECTS_CORE_H
#define _FAST_FS_HASH_GIT_WRITE_OBJECTS_CORE_H

#include "core/NonCopyable.h"
#include "core/Sha.h"
#include "git/GitRepository.h"
#include "git/git-config-refusals.h"
#include "git/git-limits.h"
#include "git/git-objects-core.h"
#include "git/git-reftable-core.h"
#include "git/git-repository-core.h"
#include "io/FfshFile.h"
#include "io/path-resolve.h"
#include "io/write-file-atomic.h"

#include "libdeflate.h"
#include "uv.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#ifndef _WIN32
#  include <fcntl.h>
#  include <sys/stat.h>
#endif

namespace fast_fs_hash {

  inline constexpr std::string_view GIT_TYPE_NAMES[] = {"", "commit", "tree", "blob", "tag"};  // by GIT_OBJECT_*

  /** An object to write. */
  struct GitNewObject {
    uint8_t type = 0;  // GIT_OBJECT_*
    size_t head = 0;  // where its body starts in text
    std::string text;  // what its id is of: "<type> <size>", a NUL, its body
    std::array<uint8_t, GIT_OID_MAX> oid{};

    std::string_view body() const noexcept { return std::string_view(this->text).substr(this->head); }
  };

  /** What a write came to. */
  struct GitWriteAnswer {
    std::string ids;  // hex, one after the other
    std::string code;  // of the system's error that ended it, as node names it; empty: none
    std::string failure;  // why nothing, or with a code not all, was written; empty: all was
  };

  /** `answer` told that the system refused to `what` `path`; false, for the caller to return. */
  inline bool git_write_failed_(GitWriteAnswer & answer, std::string_view what, const std::string & path) {
    const int error = fsh_last_system_error();
    answer.code = uv_err_name(error);
    answer.failure = answer.code + ": " + uv_strerror(error) + ", ";
    answer.failure.append(what).append(" '").append(path).append("'");
    return false;
  }

  inline void git_append_be32_(std::string & out, uint32_t value) {
    uint8_t bytes[4];
    sha_store_be_(bytes, value);
    out.append(reinterpret_cast<const char *>(bytes), sizeof(bytes));
  }

  /** Appends the checksum of `out` to it, as git ends its files. */
  inline void git_append_sum_(std::string & out, size_t oidSize) {
    uint8_t sum[GIT_OID_MAX];
    Sha sha(oidSize == GIT_OID_MAX);
    sha.update(out.data(), out.size());
    sha.final(sum);
    out.append(reinterpret_cast<const char *>(sum), oidSize);
  }

  /** Whether `line` is `name <mail> seconds zone`, as git fsck wants a person. */
  inline bool git_person_ok_(std::string_view line) noexcept {
    const size_t open = line.find_first_of("<>");
    const size_t close = open == std::string_view::npos ? open : line.find_first_of("<>", open + 1);
    if (
      close == std::string_view::npos || open == 0 || line[open] != '<' || line[open - 1] != ' ' || line[close] != '>'
    ) {
      return false;
    }
    line.remove_prefix(close + 1);
    const auto digit = [](char c) {
      return c >= '0' && c <= '9';
    };
    const size_t space = line.find(' ', 1);
    if (space == std::string_view::npos || line[0] != ' ') {
      return false;
    }
    const std::string_view time = line.substr(1, space - 1);
    const std::string_view zone = line.substr(space + 1);
    int64_t seconds = 0;  // what git has a time in
    return std::ranges::all_of(time, digit) &&
      std::from_chars(time.data(), time.data() + time.size(), seconds).ec == std::errc() &&
      (time[0] != '0' || time.size() == 1) && zone.size() == 5 && (zone[0] == '+' || zone[0] == '-') &&
      std::ranges::all_of(zone.substr(1), digit);
  }

  /** Whether git check-ref-format takes `refs/tags/<name>`. */
  inline bool git_tag_name_ok_(std::string_view name) noexcept {
    for (size_t start = 0; start <= name.size();) {
      const std::string_view part = name.substr(start, name.find('/', start) - start);
      if (part.empty() || part[0] == '.' || part.ends_with(".lock")) {
        return false;
      }
      start += part.size() + 1;
    }
    return !name.ends_with('.') && name.find("..") == std::string_view::npos &&
      name.find("@{") == std::string_view::npos && std::ranges::none_of(name, [](char c) {
        return static_cast<uint8_t>(c) <= ' ' || c == 0x7F ||
          std::string_view("~^:?*[\\").find(c) != std::string_view::npos;
      });
  }

  inline std::string git_lower_(std::string_view name) {
    std::string lower(name);
    std::ranges::transform(lower, lower.begin(), [](char c) {
      return c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c;
    });
    return lower;
  }

  /** Whether HFS+ (macOS) opens `plain` by `name`, as git fsck judges it: in any case, the code points it passes over
   *  left out. */
  inline bool git_hfs_opens_(std::string_view name, std::string_view plain) {
    std::string kept;
    for (size_t i = 0; i < name.size(); ++i) {
      const std::string_view three = name.substr(i, 3);
      const auto third = static_cast<uint8_t>(three.back());
      const bool passed = three == "\xEF\xBB\xBF" ||  // U+FEFF; then U+200C-F, U+202A-E, U+206A-F
        (three.size() == 3 && three.starts_with("\xE2\x80") &&
         ((third >= 0x8C && third <= 0x8F) || (third >= 0xAA && third <= 0xAE))) ||
        (three.size() == 3 && three.starts_with("\xE2\x81") && third >= 0xAA && third <= 0xAF);
      if (passed) {
        i += 2;
      } else {
        kept += name[i];
      }
    }
    return git_lower_(kept) == plain;
  }

  /** Whether NTFS may open `plain` by `name`, as git fsck judges it: in any case, with dots, spaces or a stream (`:x`)
   *  at its end, or by a short name, of `start` and a digit up to `last`, or of `hashed`. */
  inline bool git_ntfs_opens_(
    std::string_view name, std::string_view plain, std::string_view start, char last, std::string_view hashed
  ) {
    name = name.substr(0, name.find(':'));
    const std::string cut = git_lower_(name.substr(0, name.find_last_not_of(" .") + 1));
    const size_t tilde = cut.find('~');
    if (cut == plain || tilde == std::string::npos) {
      return cut == plain;
    }
    const std::string_view before = std::string_view(cut).substr(0, tilde);
    const std::string_view digits = std::string_view(cut).substr(tilde + 1);
    const bool numbered = !digits.empty() && digits[0] != '0' && std::ranges::all_of(digits, [](char c) {
      return c >= '0' && c <= '9';
    });
    return numbered &&
      ((before == start && digits.size() == 1 && digits[0] <= last) ||
       (cut.size() == 8 && !hashed.empty() && hashed.starts_with(before)));
  }

  /** What git hash-object refuses in the name of a tree's entry, `link`: a symlink's; `inIndex`: what git refuses in an
   *  index, of the links .gitmodules alone. Null: nothing. */
  inline const char * git_name_fault_(std::string_view name, bool link, bool inIndex = false) {
    if (name == "." || name == "..") {
      return "an entry named '.' or '..'";
    }
    if (name.size() > 4096) {
      return "a name over 4096 bytes";
    }
    bool isGit = git_hfs_opens_(name, ".git");
    for (size_t from = 0; from <= name.size() && !isGit;) {  // Windows parts folders by a backslash too
      const std::string_view part = name.substr(from, name.find('\\', from) - from);
      isGit = git_ntfs_opens_(part, ".git", "git", '1', {});
      from += part.size() + 1;
    }
    if (isGit) {
      return "an entry macOS or Windows may take for '.git'";
    }
    struct Read {
      std::string_view name;
      std::string_view start;
      std::string_view hashed;
    };
    static constexpr Read READS[] = {
      {.name = ".gitmodules", .start = "gitmod", .hashed = "gi7eba"},
      {.name = ".gitattributes", .start = "gitatt", .hashed = "gi7d29"},
      {.name = ".gitignore", .start = "gitign", .hashed = "gi250a"},
      {.name = ".mailmap", .start = "mailma", .hashed = "maba30"},
    };
    const bool read =
      link && std::ranges::any_of(std::span(READS).first(inIndex ? 1 : std::size(READS)), [name](const Read & each) {
        const std::string_view last =
          &each == READS ? name.substr(name.rfind('\\') + 1) : name;  // of .gitmodules alone
        return git_hfs_opens_(name, each.name) || git_ntfs_opens_(last, each.name, each.start, '4', each.hashed);
      });
    return read ? "a link named as a file git reads: '.gitmodules', '.gitattributes', '.gitignore' or '.mailmap'"
                : nullptr;
  }

  /** What git hash-object refuses in the tree `body`; null: nothing. */
  inline const char * git_tree_fault_(std::string_view body, size_t oidSize) {
    static constexpr uint8_t NO_OID[GIT_OID_MAX] = {};
    const auto * at = reinterpret_cast<const uint8_t *>(body.data());
    const uint8_t * const end = at + body.size();
    std::vector<std::string_view> names;
    std::string last;  // a folder's name counts as if it ended in a slash
    while (at != end) {
      const std::string_view rest(reinterpret_cast<const char *>(at), static_cast<size_t>(end - at));
      const std::string_view mode = rest.substr(0, rest.find(' '));
      GitTreeEntry entry;
      if (!git_next_tree_entry_(at, end, oidSize, entry)) {
        return "an entry that is not <mode> <name>, a NUL and an id";
      }
      const bool folder = mode == "40000";
      if (!folder && mode != "100644" && mode != "100755" && mode != "120000" && mode != "160000") {
        return "a mode that is none of 100644, 100755, 120000, 160000 and 40000";
      }
      if (const char * const fault = git_name_fault_(entry.name, mode == "120000"); fault != nullptr) {
        return fault;
      }
      if (std::memcmp(entry.oid, NO_OID, oidSize) == 0) {
        return "an entry of the null id";
      }
      std::string name(entry.name);
      name.append(folder ? 1 : 0, '/');
      if (!names.empty() && last > name) {
        return "entries out of git's order: by their bytes, a folder's name as if it ended in '/'";
      }
      last = std::move(name);
      names.push_back(entry.name);
    }
    std::ranges::sort(names);  // a file and a folder of one name need not be neighbours
    return std::ranges::adjacent_find(names) == names.end() ? nullptr : "two entries of one name";
  }

  /** What git hash-object refuses in the commit or tag `body`; null: nothing. */
  inline const char * git_headers_fault_(uint8_t type, std::string_view body, size_t oidSize) {
    std::string_view rest = body;
    const auto take = [&rest](std::string_view key, std::string_view & value) {
      const size_t end = rest.find('\n');
      if (!rest.starts_with(key) || end == std::string_view::npos) {
        return false;
      }
      value = rest.substr(key.size(), end - key.size());
      rest.remove_prefix(end + 1);
      return true;
    };
    const auto takeId = [&](std::string_view key) {
      std::string_view value;
      uint8_t oid[GIT_OID_MAX];
      return take(key, value) && git_parse_oid_(value, oidSize, oid);
    };
    const auto takePerson = [&](std::string_view key) {
      std::string_view value;
      return take(key, value) && git_person_ok_(value);
    };
    if (type == GIT_OBJECT_COMMIT) {
      if (body.find('\0') != std::string_view::npos) {
        return "a NUL";
      }
      if (!takeId("tree ")) {
        return "no 'tree <id>' line first";
      }
      while (rest.starts_with("parent ")) {
        if (!takeId("parent ")) {
          return "a 'parent' line without an id";
        }
      }
      if (!takePerson("author ") || !takePerson("committer ")) {
        return "no 'author' and 'committer' lines after it, each '<name> <<mail>> <seconds> <+hhmm>'";
      }
    } else {
      std::string_view kind;
      std::string_view name;
      if (
        !takeId("object ") || !take("type ", kind) ||
        std::ranges::find(GIT_TYPE_NAMES + 1, std::end(GIT_TYPE_NAMES), kind) == std::end(GIT_TYPE_NAMES)
      ) {
        return "no 'object <id>' and 'type <type>' lines first";
      }
      if (!take("tag ", name) || !git_tag_name_ok_(name)) {
        return "no 'tag <name>' line after them with a name git takes";
      }
      if (!takePerson("tagger ")) {
        return "no 'tagger' line after them, '<name> <<mail>> <seconds> <+hhmm>'";
      }
    }
    const size_t headers = body.find("\n\n");
    if (
      headers == std::string_view::npos ? !body.ends_with('\n')
                                        : body.substr(0, headers).find('\0') != std::string_view::npos
    ) {
      return "headers that do not end";
    }
    return nullptr;
  }

  /** Writes objects into the objects folder `folder`. */
  class GitObjectWriter : NonCopyable {
   public:
    // From this many on, a pack (two files) up to GIT_LIMIT_PACK each: fewer files, and quicker
    static constexpr size_t PACK_FROM = 3;

    GitObjectWriter(std::string folder, size_t oidSize, GitWriteAnswer & answer) :
      folder_(std::move(folder)), oidSize_(oidSize), answer_(answer), deflater_(::libdeflate_alloc_compressor(1)) {}

    ~GitObjectWriter() { ::libdeflate_free_compressor(this->deflater_); }

    /** Those of `objects`, each of its own id, that are not there loose; false where the system refused a file. */
    bool write(std::vector<const GitNewObject *> objects) {
      std::erase_if(objects, [this](const GitNewObject * object) {
        return this->touch_(this->loosePath_(*object));
      });
      if (objects.empty()) {
        return true;
      }
      if (this->deflater_ == nullptr) [[unlikely]] {
        errno = ENOMEM;
        return git_write_failed_(this->answer_, "write", this->folder_);
      }
      if (objects.size() >= PACK_FROM) {
        return this->pack_(objects);
      }
      return std::ranges::all_of(objects, [this](const GitNewObject * object) {
        std::string bytes;
        this->deflate_(object->text, bytes);
        const std::string path = this->loosePath_(*object);
        return this->put_(path.substr(0, path.rfind('/')) + "/tmp_obj_", path, bytes);
      });
    }

   private:
    struct Packed {
      const uint8_t * oid;
      uint32_t offset;
      uint32_t crc;
    };

    std::string loosePath_(const GitNewObject & object) const {
      std::string path = this->folder_ + "/";
      git_append_hex_(path, object.oid.data(), 1);
      path += '/';
      git_append_hex_(path, object.oid.data() + 1, this->oidSize_ - 1);
      return path;
    }

    /** Gives the file at `path` the time now; false where there is none, or it is another user's. */
    static bool touch_(const std::string & path) {
#ifdef _WIN32
      const HANDLE file = ::CreateFileW(
        fsh_win_file_path(path).c_str(),
        FILE_WRITE_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr
      );
      if (file == INVALID_HANDLE_VALUE) {
        return false;
      }
      FILETIME now;
      ::GetSystemTimeAsFileTime(&now);
      const bool set = ::SetFileTime(file, nullptr, nullptr, &now) != 0;
      ::CloseHandle(file);
      return set;
#else
      return ::utimensat(AT_FDCWD, path.c_str(), nullptr, 0) == 0;
#endif
    }

    void deflate_(std::string_view bytes, std::string & out) {
      const size_t from = out.size();
      const size_t room = ::libdeflate_zlib_compress_bound(this->deflater_, bytes.size());
      out.resize(from + room);
      out.resize(
        from + ::libdeflate_zlib_compress(this->deflater_, bytes.data(), bytes.size(), out.data() + from, room)
      );
    }

    /** `bytes` as the file `path`, whole or not at all: written beside it under a name starting with `temporary`, one
     * git gc clears after two weeks where a crash leaves it, read-only as git's, then renamed. */
    bool put_(std::string temporary, const std::string & path, const std::string & bytes) {
      const uint64_t id = fsh_temp_id();
      git_append_hex_(temporary, reinterpret_cast<const uint8_t *>(&id), sizeof(id));
      FfshFile file = FfshFile::create_new(temporary.c_str());  // and the folder it is in
      if (!file) [[unlikely]] {
        return git_write_failed_(this->answer_, "create", temporary);
      }
      bool written = file.write_all(reinterpret_cast<const uint8_t *>(bytes.data()), bytes.size());
#ifndef _WIN32
      struct stat st{};
      written = written && ::fstat(file.fd, &st) == 0 && ::fchmod(file.fd, st.st_mode & 0444) == 0;
#endif
      if (!written) [[unlikely]] {
        git_write_failed_(this->answer_, "write", temporary);
      }
      if (!file.close() && written) [[unlikely]] {
        written = git_write_failed_(this->answer_, "write", temporary);
      }
      if (written && !FfshFile::rename_file(temporary.c_str(), path.c_str())) [[unlikely]] {
        written = git_write_failed_(this->answer_, "rename", temporary);
        if (this->touch_(path)) {  // another writer's since, which Windows may not replace: the object is there
          this->answer_ = GitWriteAnswer{.ids = std::move(this->answer_.ids)};
          FfshFile::unlink_file(temporary.c_str());
          return true;
        }
      }
      if (!written) [[unlikely]] {
        FfshFile::unlink_file(temporary.c_str());
      }
      return written;
    }

    bool pack_(const std::vector<const GitNewObject *> & objects) {
      std::string pack;
      std::vector<Packed> packed;
      for (const GitNewObject * object : objects) {
        if (pack.empty()) {
          pack.assign("PACK\0\0\0\2\0\0\0\0", 12);  // the count once known
        }
        const auto offset = static_cast<uint32_t>(pack.size());
        const std::string_view body = object->body();
        size_t size = body.size() >> 4U;
        auto byte = static_cast<uint8_t>((object->type << 4U) | (body.size() & 15U));
        for (; size != 0; size >>= 7U) {
          pack += static_cast<char>(byte | 0x80U);
          byte = size & 0x7FU;
        }
        pack += static_cast<char>(byte);
        this->deflate_(body, pack);
        const auto * const entry = reinterpret_cast<const uint8_t *>(pack.data()) + offset;
        packed.push_back({.oid = object->oid.data(), .offset = offset, .crc = git_crc32_(entry, pack.size() - offset)});
        if (
          (pack.size() >= git_size_limit_(GIT_LIMIT_PACK) || object == objects.back()) && !this->endPack_(pack, packed)
        ) [[unlikely]] {
          return false;
        }
      }
      return true;
    }

    /** Writes `pack` and its index, and empties both. */
    bool endPack_(std::string & pack, std::vector<Packed> & packed) {
      sha_store_be_(reinterpret_cast<uint8_t *>(pack.data()) + 8, static_cast<uint32_t>(packed.size()));
      git_append_sum_(pack, this->oidSize_);
      const size_t size = this->oidSize_;
      std::ranges::sort(packed, [size](const Packed & a, const Packed & b) {
        return std::memcmp(a.oid, b.oid, size) < 0;
      });
      std::string index("\377tOc\0\0\0\2", 8);
      for (size_t first = 0, below = 0; first < 256; ++first) {
        while (below < packed.size() && packed[below].oid[0] <= first) {
          ++below;
        }
        git_append_be32_(index, static_cast<uint32_t>(below));
      }
      for (const Packed & each : packed) {
        index.append(reinterpret_cast<const char *>(each.oid), size);
      }
      for (const Packed & each : packed) {
        git_append_be32_(index, each.crc);
      }
      for (const Packed & each : packed) {
        git_append_be32_(index, each.offset);
      }
      index.append(pack, pack.size() - size, size);
      git_append_sum_(index, this->oidSize_);
      // Not named by what it holds alone: a gc deletes a pack it listed by its name, also one put there anew since
      std::string name(index, index.size() - size, size);
      const uint64_t id = fsh_temp_id();
      name.append(reinterpret_cast<const char *>(&id), sizeof(id));
      git_append_sum_(name, this->oidSize_);
      const std::string in = this->folder_ + "/pack/";
      std::string stem = in + "pack-";
      git_append_hex_(stem, reinterpret_cast<const uint8_t *>(name.data()) + name.size() - size, size);
      if (!this->put_(in + "tmp_pack_", stem + ".pack", pack)) [[unlikely]] {
        return false;
      }
      // Last: git finds a pack by its index
      if (!this->put_(in + "tmp_idx_", stem + ".idx", index)) [[unlikely]] {
        FfshFile::unlink_file((stem + ".pack").c_str());
        return false;
      }
      pack.clear();
      packed.clear();
      return true;
    }

    std::string folder_;
    size_t oidSize_;
    GitWriteAnswer & answer_;
    libdeflate_compressor * const deflater_;
  };

  /** Writes `objects`, their ids set, into the repository of `store`; false where the system refused a file. */
  inline bool git_write_each_(
    const GitObjectStore & store, const std::vector<GitNewObject> & objects, GitWriteAnswer & answer
  ) {
    std::vector<const GitNewObject *> each;
    each.reserve(objects.size());
    for (const GitNewObject & object : objects) {
      each.push_back(&object);
    }
    // One of each id, in the order given: a tree after what it names, where the caller has it so
    std::ranges::sort(each, {}, &GitNewObject::oid);
    const auto twice = std::ranges::unique(each, {}, &GitNewObject::oid);
    each.erase(twice.begin(), twice.end());
    std::ranges::sort(each);
    return GitObjectWriter(store.folders().front(), store.oidSize(), answer).write(std::move(each));
  }

  /** Writes `objects`; false where git opens no repository, or only git can. */
  inline bool git_write_objects_run(
    GitRepository & repository, std::vector<GitNewObject> & objects, GitWriteAnswer & answer
  ) {
    GitRepositoryObjects opened;
    if (
      !opened.open(repository, repository.open(GitConfigFiles::FORMAT)) ||
      !repository.takes(*opened.settings, GIT_READS_DEFAULT)
    ) {
      return false;
    }
    const size_t size = opened.oidSize;
    for (GitNewObject & object : objects) {
      const char * const fault = object.type == GIT_OBJECT_BLOB ? nullptr
        : object.type == GIT_OBJECT_TREE                        ? git_tree_fault_(object.body(), size)
                                                                : git_headers_fault_(object.type, object.body(), size);
      if (fault != nullptr) [[unlikely]] {
        answer.failure = "writeObjects: objects[" + std::to_string(&object - objects.data()) + "] is no ";
        answer.failure.append(GIT_TYPE_NAMES[object.type]).append(" git takes: ").append(fault);
        return true;
      }
      Sha sha(size == GIT_OID_MAX);
      sha.update(object.text.data(), object.text.size());
      sha.final(object.oid.data());
    }
    for (const GitNewObject & object : objects) {
      git_append_hex_(answer.ids, object.oid.data(), size);
    }
    git_write_each_(*opened.store, objects, answer);
    return true;
  }

}  // namespace fast_fs_hash

#endif
