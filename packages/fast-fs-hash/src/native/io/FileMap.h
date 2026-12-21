/**
 * FileMap.h — a regular file's bytes, mapped read-only for as long as the FileMap lives.
 */

#ifndef _FAST_FS_HASH_FILE_MAP_H
#define _FAST_FS_HASH_FILE_MAP_H

#include "core/includes.h"

#include <cstddef>
#include <cstdint>
#include <string>
#include <utility>

#ifndef _WIN32
#  include <fcntl.h>
#  include <sys/mman.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif

namespace fast_fs_hash {

  /** For files replaced by a rename, never cut short in place: a page cut off under a map ends the process. */
  class FileMap {
   public:
    FileMap() noexcept = default;

    /** Maps `path`, `/`-separated: no data when it is empty or cannot be read. `st`, where given (POSIX), takes the
     *  fstat of the descriptor mapped, st_mode 0 where none opened; `opened` (Windows): 1 opened and mapped or empty,
     *  0 not there, -1 there but not opened or not mapped. */
#ifdef _WIN32
    explicit FileMap(const std::string & path, int * opened = nullptr) {
      int own = 0;
      int & state = opened != nullptr ? *opened : own;
      const HANDLE file = ::CreateFileW(
        fsh_win_file_path(path).c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr
      );
      if (file == INVALID_HANDLE_VALUE) {
        const DWORD error = ::GetLastError();
        state = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? 0 : -1;
        return;
      }
      state = 1;
      LARGE_INTEGER size;
      if (::GetFileType(file) == FILE_TYPE_DISK && ::GetFileSizeEx(file, &size) && size.QuadPart > 0) {
        if (const HANDLE mapping = ::CreateFileMappingW(file, nullptr, PAGE_READONLY, 0, 0, nullptr)) {
          this->data_ = static_cast<const uint8_t *>(::MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, 0));
          this->size_ = this->data_ == nullptr ? 0 : static_cast<size_t>(size.QuadPart);
          ::CloseHandle(mapping);
        }
        state = this->size_ == 0 ? -1 : 1;
      }
      ::CloseHandle(file);
    }
#else
    explicit FileMap(const std::string & path, struct stat * st = nullptr) {
      struct stat own{};
      struct stat & info = st != nullptr ? *st : own;
      info.st_mode = 0;
      const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);  // a FIFO never blocks
      if (fd < 0) {
        return;
      }
      if (::fstat(fd, &info) != 0) {
        info.st_mode = 0;
      } else if (S_ISREG(info.st_mode) && info.st_size > 0) {
        void * const at = ::mmap(nullptr, static_cast<size_t>(info.st_size), PROT_READ, MAP_PRIVATE, fd, 0);
        // MAP_FAILED is a cast -1
        // NOLINTNEXTLINE(performance-no-int-to-ptr,cppcoreguidelines-pro-type-cstyle-cast)
        if (at != MAP_FAILED) {
          this->data_ = static_cast<const uint8_t *>(at);
          this->size_ = static_cast<size_t>(info.st_size);
        }
      }
      ::close(fd);
    }
#endif

    FileMap(FileMap && other) noexcept :
      data_(std::exchange(other.data_, nullptr)), size_(std::exchange(other.size_, 0)) {}

    FileMap & operator=(FileMap && other) noexcept {
      std::swap(this->data_, other.data_);
      std::swap(this->size_, other.size_);
      return *this;
    }

    FileMap(const FileMap &) = delete;
    FileMap & operator=(const FileMap &) = delete;

    ~FileMap() {
      if (this->data_ != nullptr) {
#ifdef _WIN32
        ::UnmapViewOfFile(this->data_);
#else
        // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
        ::munmap(const_cast<uint8_t *>(this->data_), this->size_);
#endif
      }
    }

    const uint8_t * data() const noexcept { return this->data_; }
    size_t size() const noexcept { return this->size_; }

   private:
    const uint8_t * data_ = nullptr;
    size_t size_ = 0;
  };

}  // namespace fast_fs_hash

#endif
