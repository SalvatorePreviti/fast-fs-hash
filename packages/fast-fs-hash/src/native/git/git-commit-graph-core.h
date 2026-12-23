/**
 * git-commit-graph-core.h — git's commit-graph (gitformat-commit-graph(5)), one file or a chain of them, read in place:
 * each commit's parents, time and generation by its position.
 */

#ifndef _FAST_FS_HASH_GIT_COMMIT_GRAPH_CORE_H
#define _FAST_FS_HASH_GIT_COMMIT_GRAPH_CORE_H

#include "core/NonCopyable.h"
#include "git/git-damage.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"
#include "io/FileMap.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  class GitCommitGraph : NonCopyable {
   public:
    /** The first of `folders`, the objects folders, that has one. A file that does not read as one is not used, nor is
     *  what a chain holds above it: a commit left out is read from its object. */
    void open(const std::vector<std::string> & folders, size_t oidSize) {
      this->oidSize_ = oidSize;
      this->folders_ = folders;
      for (const std::string & folder : folders) {
        if (this->add_(folder + "/info/commit-graph", std::string_view()) || this->openChain_(folder, folders)) {
          return;
        }
      }
    }

    /** Whether open(`folders`, `oidSize`) made it. */
    bool opened(const std::vector<std::string> & folders, size_t oidSize) const {
      return oidSize == this->oidSize_ && folders == this->folders_;
    }

    /** A digest of the stamps of the files it looked at: equal where they are as another's were, unequal mostly. */
    uint64_t filesKey() const noexcept {
      uint64_t key = this->files_.size();
      for (const auto & [path, stamp] : this->files_) {
        key = git_stamp_key_(key, stamp);
      }
      return key;
    }

    /** Whether it is what open(`folders`, `oidSize`) gives now: opened so, and each file it looked at as it was then.
     */
    bool same(const std::vector<std::string> & folders, size_t oidSize) const {
      return this->opened(folders, oidSize) &&
        std::ranges::all_of(this->files_, [](const std::pair<std::string, GitFileStamp> & file) {
               return file.second.holds(git_stamp_(file.first, false));
             });
    }

    /** The commits it holds, with every parent of each: their positions are the numbers below this one. */
    uint32_t count() const noexcept { return this->count_; }

    bool find(const uint8_t * oid, uint32_t & position) const noexcept {
      for (size_t i = this->layers_.size(); i-- > 0;) {
        const Layer & layer = this->layers_[i];
        if (git_find_oid_(layer.fanout, layer.names, layer.count, this->oidSize_, this->oidSize_, oid, position)) {
          position += layer.first;
          return true;
        }
      }
      return false;
    }

    const uint8_t * id(uint32_t position) const noexcept {
      const Layer & layer = this->layerOf_(position);
      return layer.names + (static_cast<size_t>(position - layer.first) * this->oidSize_);
    }

    /** The committer's time, as many of its bits as the file keeps: what git orders by. */
    uint64_t time(uint32_t position) const noexcept {
      return timeOf_(this->rowOf_(this->layerOf_(position), position));
    }

    /** A number above that of every ancestor. */
    uint64_t generation(uint32_t position) const noexcept {
      const Layer & layer = this->layerOf_(position);
      const uint8_t * const row = this->rowOf_(layer, position);
      if (!this->dated_) {
        return git_load32_(row + 8) >> 2U;
      }
      const uint32_t past = git_load32_(layer.dates + (static_cast<size_t>(position - layer.first) * 4));
      if ((past & LISTED) == 0) [[likely]] {
        return timeOf_(row) + past;
      }
      const uint32_t at = past & ~LISTED;
      return timeOf_(row) + (at < layer.farCount ? git_load64_(layer.farDates + (static_cast<size_t>(at) * 8)) : 0);
    }

    /** Calls `each` with every parent's position, in order; false where the file leads out of itself. */
    template <typename Each>
    bool eachParent(uint32_t position, const Each & each) const {
      const Layer & layer = this->layerOf_(position);
      const uint8_t * const row = this->rowOf_(layer, position);
      const uint32_t first = git_load32_(row);
      const uint32_t second = git_load32_(row + 4);
      const uint32_t end = layer.first + layer.count;  // git takes no parent from a layer above
      if (first != NO_PARENT) {
        if (first >= end) [[unlikely]] {
          return damaged_(layer);
        }
        each(first);
      }
      if (second == NO_PARENT) [[likely]] {
        return true;
      }
      if ((second & LISTED) == 0) {
        if (second >= end) [[unlikely]] {
          return damaged_(layer);
        }
        each(second);
        return true;
      }
      for (size_t at = second & ~LISTED; at < layer.edgeCount; ++at) {
        const uint32_t edge = git_load32_(layer.edges + (at * 4));
        if ((edge & ~LISTED) >= end) [[unlikely]] {
          return damaged_(layer);
        }
        each(edge & ~LISTED);
        if ((edge & LISTED) != 0) {
          return true;
        }
      }
      return damaged_(layer);
    }

   private:
    static constexpr uint32_t NO_PARENT = 0x70000000U;
    static constexpr uint32_t LISTED = 0x80000000U;  // what the other bits number stands in a list; on a list's last

    struct Layer {
      std::string path;
      FileMap map;
      uint32_t first = 0;  // the position of its first commit
      uint32_t count = 0;
      const uint8_t * fanout = nullptr;
      const uint8_t * names = nullptr;
      const uint8_t * rows = nullptr;
      const uint8_t * edges = nullptr;  // an octopus merge's parents past the first
      size_t edgeCount = 0;
      const uint8_t * dates = nullptr;  // how far each generation is past the commit's time; null: none
      const uint8_t * farDates = nullptr;  // those of more than 31 bits
      size_t farCount = 0;
    };

    /** Fails the call: `layer` leads out of itself, as git never writes one. */
    static bool damaged_(const Layer & layer) {
      git_damaged_(layer.path);
      return false;
    }

    const Layer & layerOf_(uint32_t position) const noexcept {
      size_t i = this->layers_.size() - 1;
      while (position < this->layers_[i].first) {
        --i;
      }
      return this->layers_[i];
    }

    /** Its parents and times: the tree's id before them is left out. */
    const uint8_t * rowOf_(const Layer & layer, uint32_t position) const noexcept {
      return layer.rows + (static_cast<size_t>(position - layer.first) * (this->oidSize_ + 16)) + this->oidSize_;
    }

    static uint64_t timeOf_(const uint8_t * row) noexcept { return git_load64_(row + 8) & 0x3FFFFFFFFULL; }

    bool openChain_(const std::string & folder, const std::vector<std::string> & folders) {
      std::string lines;
      std::string path = folder + "/info/commit-graphs/commit-graph-chain";
      GitFileStamp stamp;
      const GitFileRead read = git_read_(path, lines, false, &stamp);
      // One not read for want of descriptors is noted as not there: the next call then finds it changed
      this->files_.emplace_back(std::move(path), read == GitFileRead::BROKE ? GitFileStamp() : stamp);
      if (read != GitFileRead::READ) {
        return false;
      }
      std::string below;  // the ids of the layers read, as each one above lists them
      const size_t hexSize = this->oidSize_ * 2;
      for (size_t at = 0; at + hexSize < lines.size() && lines[at + hexSize] == '\n'; at += hexSize + 1) {
        const std::string name = lines.substr(at, hexSize);
        uint8_t oid[GIT_OID_MAX];
        bool added = false;
        for (size_t i = 0; !added && i < folders.size() && git_parse_oid_(name, this->oidSize_, oid); ++i) {
          added = this->add_(folders[i] + "/info/commit-graphs/graph-" + name + ".graph", below);
        }
        if (!added) {
          break;
        }
        below.append(reinterpret_cast<const char *>(oid), this->oidSize_);
      }
      return !this->layers_.empty();
    }

    /** Puts the file at `path` on the layers whose ids are `below`; false when it is none to use there. */
    bool add_(const std::string & path, std::string_view below) {
#ifdef _WIN32
      Layer layer{.path = path, .map = FileMap(path), .first = this->count_};  // kept by no repository: no stamp asked
#else
      struct stat st{};
      Layer layer{.path = path, .map = FileMap(path, &st), .first = this->count_};
      const bool unmapped = layer.map.size() == 0 && st.st_size > 0;
      this->files_.emplace_back(path, unmapped ? GitFileStamp() : git_stamp_of_(st));
#endif
      const uint8_t * const bytes = layer.map.data();
      const size_t size = layer.map.size();
      if (
        size < 8 + this->oidSize_ || std::memcmp(bytes, "CGPH", 4) != 0 || bytes[4] != 1 ||
        bytes[5] != (this->oidSize_ == 20 ? 1 : 2) || size < 8 + ((size_t{bytes[6]} + 1) * 12) + this->oidSize_
      ) {
        return false;
      }
      const auto chunk = [&](const char * id, const uint8_t *& start) noexcept -> size_t {
        for (size_t i = 0; i < bytes[6]; ++i) {
          const uint8_t * const row = bytes + 8 + (i * 12);
          if (std::memcmp(row, id, 4) == 0) {
            const uint64_t from = git_load64_(row + 4);
            const uint64_t to = git_load64_(row + 16);
            if (from > to || to > size - this->oidSize_) {
              return 0;
            }
            start = bytes + from;
            return static_cast<size_t>(to - from);
          }
        }
        return 0;
      };
      const uint8_t * bases = nullptr;
      const size_t basesSize = chunk("BASE", bases);
      if (
        size_t{bytes[7]} * this->oidSize_ != below.size() || basesSize < below.size() ||
        (!below.empty() && std::memcmp(bases, below.data(), below.size()) != 0) || chunk("OIDF", layer.fanout) != 1024
      ) {
        return false;
      }
      for (size_t i = 0; i < 256; ++i) {
        const uint32_t next = git_load32_(layer.fanout + (i * 4));
        if (next < layer.count) {
          return false;
        }
        layer.count = next;
      }
      if (
        layer.count >= NO_PARENT - this->count_ || chunk("OIDL", layer.names) != layer.count * this->oidSize_ ||
        chunk("CDAT", layer.rows) != layer.count * (this->oidSize_ + 16) ||
        (layer.count != 0 && git_load32_(layer.rows + this->oidSize_ + 8) >> 2U == 0)  // written by a git without them
      ) {
        return false;
      }
      layer.edgeCount = chunk("EDGE", layer.edges) / 4;
      layer.farCount = chunk("GDO2", layer.farDates) / 8;
      this->dated_ = chunk("GDA2", layer.dates) == size_t{layer.count} * 4 && (below.empty() || this->dated_);
      this->count_ += layer.count;
      this->layers_.push_back(std::move(layer));
      return true;
    }

    std::vector<Layer> layers_;  // the base first
    std::vector<std::string> folders_;  // open()'s
    std::vector<std::pair<std::string, GitFileStamp>> files_;  // each looked at, as it was: same()
    size_t oidSize_ = 0;
    uint32_t count_ = 0;
    bool dated_ = false;  // every layer has dates: a level of one is no number to compare them with
  };

}  // namespace fast_fs_hash

#endif
