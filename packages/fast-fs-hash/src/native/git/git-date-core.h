/**
 * git-date-core.h — a date as git reads one where a revision names a time (gitrevisions(7), <refname>@{<date>}):
 * "yesterday", "2.days.ago", "2024-05-06 10:00:00 +0200". What it cannot tell as git does is left to git.
 */

#ifndef _FAST_FS_HASH_GIT_DATE_CORE_H
#define _FAST_FS_HASH_GIT_DATE_CORE_H

#include "git/git-config-files.h"
#include "git/git-history-core.h"
#include "git/git-reflog-core.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <optional>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  /** One text read as a date. Two ways, as git: exactly, where it gives a whole date and time, else loosely, from now
   *  back. A part of a std::tm below 0 is one not given yet. */
  class GitDateReader {
   public:
    GitDateReader(std::string_view text, const GitEnv & env) noexcept :
      text_(text.substr(0, text.find('\0'))), env_(env) {}

    /** The seconds since 1970 into `time`, as git holds them: those before are the largest numbers. NONE: no date. */
    GitFound read(uint64_t & time) {
      const bool exact = this->readExactly_(time);
      const bool dated = exact || (!this->untold_ && this->readLoosely_(time));
      return this->untold_ ? GitFound::UNTOLD : dated ? GitFound::YES : GitFound::NONE;
    }

   private:
    static constexpr int DAY = 24 * 60 * 60;
    static constexpr int NO_ZONE = -1;  // a zone of one minute west counts as none
    static constexpr uint64_t SECONDS_FROM = 100000000;  // a number from here on is seconds, no YYYYMMDD
    static constexpr uint64_t LAST = 4102444799;  // the last second of 2099

    enum class Kind : uint8_t {
      MONTH,  // value: from 0
      WEEKDAY,  // value: from Sunday
      ZONE,  // value: the minutes it is ahead of UTC
      HALF,  // AM, PM; value: the hour it starts at
      HOUR,  // a time of day; value: its hour
      DAY_BACK,  // yesterday
      NOW,
      TODAY,
      NEVER,
      COUNT,  // value: the number it says
      UNIT,  // value: its seconds
      MONTHS,
      YEARS,
    };

    struct Word {
      std::string_view name;
      uint8_t least;  // how many of its letters are enough
      Kind kind;
      int value;
    };

    static constexpr auto WORDS = std::to_array<Word>({
      {"january", 3, Kind::MONTH, 0},
      {"february", 3, Kind::MONTH, 1},
      {"march", 3, Kind::MONTH, 2},
      {"april", 3, Kind::MONTH, 3},
      {"may", 3, Kind::MONTH, 4},
      {"june", 3, Kind::MONTH, 5},
      {"july", 3, Kind::MONTH, 6},
      {"august", 3, Kind::MONTH, 7},
      {"september", 3, Kind::MONTH, 8},
      {"october", 3, Kind::MONTH, 9},
      {"november", 3, Kind::MONTH, 10},
      {"december", 3, Kind::MONTH, 11},
      {"sundays", 3, Kind::WEEKDAY, 0},
      {"mondays", 3, Kind::WEEKDAY, 1},
      {"tuesdays", 3, Kind::WEEKDAY, 2},
      {"wednesdays", 3, Kind::WEEKDAY, 3},
      {"thursdays", 3, Kind::WEEKDAY, 4},
      {"fridays", 3, Kind::WEEKDAY, 5},
      {"saturdays", 3, Kind::WEEKDAY, 6},
      {"am", 2, Kind::HALF, 0},
      {"pm", 2, Kind::HALF, 12},
      {"midnight", 8, Kind::HOUR, 0},
      {"noon", 4, Kind::HOUR, 12},
      {"tea", 3, Kind::HOUR, 17},
      {"yesterday", 9, Kind::DAY_BACK, 0},
      {"now", 3, Kind::NOW, 0},
      {"today", 5, Kind::TODAY, 0},
      {"never", 5, Kind::NEVER, 0},
      {"last", 4, Kind::COUNT, 1},
      {"one", 3, Kind::COUNT, 1},
      {"two", 3, Kind::COUNT, 2},
      {"three", 5, Kind::COUNT, 3},
      {"four", 4, Kind::COUNT, 4},
      {"five", 4, Kind::COUNT, 5},
      {"six", 3, Kind::COUNT, 6},
      {"seven", 5, Kind::COUNT, 7},
      {"eight", 5, Kind::COUNT, 8},
      {"nine", 4, Kind::COUNT, 9},
      {"ten", 3, Kind::COUNT, 10},
      {"seconds", 6, Kind::UNIT, 1},
      {"minutes", 6, Kind::UNIT, 60},
      {"hours", 4, Kind::UNIT, 60 * 60},
      {"days", 3, Kind::UNIT, DAY},
      {"weeks", 4, Kind::UNIT, 7 * DAY},
      {"months", 5, Kind::MONTHS, 0},
      {"years", 4, Kind::YEARS, 0},
      // Where three letters start several zones, the first stands; what git has each at, not always what it is.
      {"idlw", 3, Kind::ZONE, -12 * 60},
      {"nt", 2, Kind::ZONE, -11 * 60},
      {"cat", 3, Kind::ZONE, -10 * 60},
      {"hst", 3, Kind::ZONE, -10 * 60},
      {"hdt", 3, Kind::ZONE, -9 * 60},
      {"yst", 3, Kind::ZONE, -9 * 60},
      {"ydt", 3, Kind::ZONE, -8 * 60},
      {"pst", 3, Kind::ZONE, -8 * 60},
      {"pdt", 3, Kind::ZONE, -7 * 60},
      {"mst", 3, Kind::ZONE, -7 * 60},
      {"mdt", 3, Kind::ZONE, -6 * 60},
      {"cst", 3, Kind::ZONE, -6 * 60},
      {"cdt", 3, Kind::ZONE, -5 * 60},
      {"est", 3, Kind::ZONE, -5 * 60},
      {"edt", 3, Kind::ZONE, -4 * 60},
      {"ast", 3, Kind::ZONE, -3 * 60},
      {"adt", 3, Kind::ZONE, -2 * 60},
      {"wat", 3, Kind::ZONE, -1 * 60},
      {"gmt", 3, Kind::ZONE, 0},
      {"utc", 3, Kind::ZONE, 0},
      {"z", 1, Kind::ZONE, 0},
      {"wet", 3, Kind::ZONE, 0},
      {"bst", 3, Kind::ZONE, 60},
      {"cet", 3, Kind::ZONE, 60},
      {"met", 3, Kind::ZONE, 60},
      {"mewt", 3, Kind::ZONE, 60},
      {"mest", 3, Kind::ZONE, 2 * 60},
      {"cest", 3, Kind::ZONE, 2 * 60},
      {"mesz", 4, Kind::ZONE, 2 * 60},
      {"fwt", 3, Kind::ZONE, 60},
      {"fst", 3, Kind::ZONE, 2 * 60},
      {"eet", 3, Kind::ZONE, 2 * 60},
      {"eest", 3, Kind::ZONE, 3 * 60},
      {"wast", 3, Kind::ZONE, 7 * 60},
      {"wadt", 3, Kind::ZONE, 8 * 60},
      {"cct", 3, Kind::ZONE, 8 * 60},
      {"jst", 3, Kind::ZONE, 9 * 60},
      {"east", 3, Kind::ZONE, 10 * 60},
      {"eadt", 3, Kind::ZONE, 11 * 60},
      {"gst", 3, Kind::ZONE, 10 * 60},
      {"nzt", 3, Kind::ZONE, 12 * 60},
      {"nzst", 3, Kind::ZONE, 12 * 60},
      {"nzdt", 3, Kind::ZONE, 13 * 60},
      {"idle", 4, Kind::ZONE, 12 * 60},
    });

    static bool digit_(char byte) noexcept { return byte >= '0' && byte <= '9'; }
    static bool letter_(char byte) noexcept { return (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z'); }

    bool digitAt_(size_t at) const noexcept { return at < this->text_.size() && digit_(this->text_[at]); }
    char byteAt_(size_t at) const noexcept { return at < this->text_.size() ? this->text_[at] : '\0'; }

    /** The digits at the reader's place, at least one, passed over. */
    uint64_t number_() noexcept {
      const GitSignedNumber number = git_signed_number_(this->text_.substr(this->at_));
      this->at_ += number.length;
      return number.size;
    }

    /** The word at the reader's place, up to what is no letter or digit; null for none known. */
    const Word * word_() const noexcept {
      size_t end = this->at_;
      while (letter_(this->byteAt_(end)) || this->digitAt_(end)) {
        ++end;
      }
      const std::string_view said = this->text_.substr(this->at_, end - this->at_);
      const auto word = std::ranges::find_if(WORDS, [said](const Word & one) {
        return said.size() >= one.least && said.size() <= one.name.size() &&
          std::ranges::equal(said, one.name.substr(0, said.size()), [](char byte, char lower) {
                 return (byte >= 'A' && byte <= 'Z' ? static_cast<char>(byte + ('a' - 'A')) : byte) == lower;
               });
      });
      return word == WORDS.end() ? nullptr : &*word;
    }

    void passLetters_() noexcept {
      while (letter_(this->byteAt_(this->at_))) {
        ++this->at_;
      }
    }

    static std::tm nothing_() noexcept {
      std::tm parts{};
      parts.tm_year = parts.tm_mon = parts.tm_mday = parts.tm_hour = parts.tm_min = parts.tm_sec = parts.tm_isdst = -1;
      return parts;
    }

    /** The seconds of `parts` in UTC: none where one is not given, but the day, or the year is not of 1970 to 2099. */
    static std::optional<int64_t> utc_(const std::tm & parts) noexcept {
      if (
        parts.tm_year < 70 || parts.tm_year > 199 || parts.tm_mon < 0 || parts.tm_hour < 0 || parts.tm_min < 0 ||
        parts.tm_sec < 0
      ) {
        return std::nullopt;
      }
      const std::chrono::year_month_day first{
        std::chrono::year(parts.tm_year + 1900),
        std::chrono::month(static_cast<unsigned>(parts.tm_mon) + 1),
        std::chrono::day(1),
      };
      const int64_t days = std::chrono::sys_days(first).time_since_epoch().count() + parts.tm_mday - 1;
      return (days * DAY) + (parts.tm_hour * 3600) + (parts.tm_min * 60) + parts.tm_sec;
    }

    static std::tm partsOf_(int64_t seconds) noexcept {
      const auto days = std::chrono::floor<std::chrono::days>(std::chrono::sys_seconds(std::chrono::seconds(seconds)));
      const std::chrono::year_month_day date(days);
      const auto rest = static_cast<int>(seconds - (int64_t{days.time_since_epoch().count()} * DAY));
      std::tm parts{};
      parts.tm_year = static_cast<int>(date.year()) - 1900;
      parts.tm_mon = static_cast<int>(static_cast<unsigned>(date.month())) - 1;
      parts.tm_mday = static_cast<int>(static_cast<unsigned>(date.day()));
      parts.tm_hour = rest / 3600;
      parts.tm_min = rest / 60 % 60;
      parts.tm_sec = rest % 60;
      return parts;
    }

    /** Whether the C library's time zone is the one git would run in. */
    bool zoned_() {
      if (!this->zoneAsked_) {
        this->zoneAsked_ = true;
#ifdef _WIN32
        ::_tzset();
        const bool same = !this->env_.timeZone;  // node sets another environment than the C library's
#else
        // Beside a change of process.env on another thread, as mktime is, which reads TZ too.
        ::tzset();
        const char * const own = std::getenv("TZ");
        const bool same = own == nullptr ? !this->env_.timeZone : this->env_.timeZone == std::string_view(own);
#endif
        this->untold_ = this->untold_ || !same;
      }
      return !this->untold_;
    }

    bool toLocal_(int64_t seconds, std::tm & parts) {
      const auto time = static_cast<std::time_t>(seconds);
#ifdef _WIN32
      const bool told = this->zoned_() && ::localtime_s(&parts, &time) == 0;
#else
      const bool told = this->zoned_() && ::localtime_r(&time, &parts) != nullptr;
#endif
      this->untold_ = this->untold_ || !told;
      return told;
    }

    /** The seconds of `parts` in the local zone; 0 and left to git where the C library has none. */
    int64_t fromLocal_(std::tm parts) {
      const std::time_t time = this->zoned_() ? std::mktime(&parts) : std::time_t{-1};
      this->untold_ = this->untold_ || time == std::time_t{-1};
      return this->untold_ ? 0 : static_cast<int64_t>(time);
    }

    static bool setTime_(uint64_t hour, uint64_t minute, uint64_t second, std::tm & parts) noexcept {
      if (hour > 24 || minute > 59 || second > 60) {
        return false;
      }
      parts.tm_hour = static_cast<int>(hour);
      parts.tm_min = static_cast<int>(minute);
      parts.tm_sec = static_cast<int>(second);
      return true;
    }

    /** A year of two digits or four into `out`, from 1900. */
    static bool yearOf_(int year, int & out) noexcept {
      const bool whole = year >= 1970 && year < 2100;
      if (!whole && !(year > 70 && year < 100) && year >= 38) {
        return false;
      }
      out = whole ? year - 1900 : year < 38 ? year + 100 : year;
      return true;
    }

    static bool isDay_(int month, int day) noexcept { return month > 0 && month < 13 && day > 0 && day < 32; }

    /** A date whose year comes first; one whose year is none leaves its month and day. */
    static bool setDate_(int year, int month, int day, std::tm & parts) noexcept {
      if (!isDay_(month, day)) {
        return false;
      }
      parts.tm_mon = month - 1;
      parts.tm_mday = day;
      return yearOf_(year, parts.tm_year);
    }

    /** A date whose year comes last, or is none (-1): then that of `now`, and not over ten days after it. */
    static bool setPast_(int year, int month, int day, int64_t now, std::tm & parts) noexcept {
      std::tm dated = parts;
      if (!isDay_(month, day) || (year != -1 && !yearOf_(year, dated.tm_year))) {
        return false;
      }
      dated.tm_mon = month - 1;
      dated.tm_mday = day;
      if (year == -1) {
        dated.tm_year = partsOf_(now).tm_year;
      }
      if (const std::optional<int64_t> time = utc_(dated); time && *time != -1 && *time > now + (10 * DAY)) {
        return false;
      }
      if (year == -1) {
        dated.tm_year = parts.tm_year;
      }
      parts = dated;
      return true;
    }

    /** Takes a time or a date, two or three numbers joined by one mark, of which `first` is read; false, at its place
     *  still, for neither. */
    bool joined_(uint64_t first, int64_t now, std::tm & parts) {
      const char mark = this->byteAt_(this->at_);
      if ((mark != ':' && mark != '-' && mark != '/' && mark != '.') || !this->digitAt_(this->at_ + 1)) {
        return false;
      }
      const size_t start = this->at_++;
      const uint64_t second = this->number_();
      const bool three = this->byteAt_(this->at_) == mark && this->digitAt_(this->at_ + 1);
      this->at_ += three ? 1 : 0;
      const uint64_t third = three ? this->number_() : 0;
      bool taken = false;
      if (mark == ':') {
        taken = setTime_(first, second, third, parts);
        if (taken && parts.tm_year != -1 && parts.tm_mon != -1 && parts.tm_mday != -1) {
          this->passFraction_();
        }
      } else if (std::max({first, second, third}) > INT32_MAX) {
        this->untold_ = true;  // git cuts each to an int
        return true;
      } else {
        const auto a = static_cast<int>(first);
        const auto b = static_cast<int>(second);
        const int c = three ? static_cast<int>(third) : -1;
        const bool dayFirst = mark == '.';
        taken = (a > 70 && (setDate_(a, b, c, parts) || setDate_(a, c, b, parts))) ||
          setPast_(c, dayFirst ? b : a, dayFirst ? a : b, now, parts) ||
          setPast_(c, dayFirst ? a : b, dayFirst ? b : a, now, parts);
      }
      this->at_ = taken ? this->at_ : start;
      return taken;
    }

    void passFraction_() noexcept {
      if (this->byteAt_(this->at_) == '.' && this->digitAt_(this->at_ + 1)) {
        ++this->at_;
        this->number_();
      }
    }

    /** `@<seconds> <zone>`, as a commit holds its time, the whole text. */
    bool raw_(uint64_t & time) const noexcept {
      if (!this->text_.starts_with('@') || !this->digitAt_(1)) {
        return false;
      }
      const GitSignedNumber seconds = git_signed_number_(this->text_.substr(1));
      std::string_view zone = this->text_.substr(1 + seconds.length);
      zone = zone.substr(0, zone.find('\n', std::min<size_t>(zone.size(), 6)));
      if (seconds.size == UINT64_MAX || zone.size() != 6 || zone[0] != ' ' || (zone[1] != '+' && zone[1] != '-')) {
        return false;
      }
      time = seconds.size;
      return git_signed_number_(zone.substr(2)).length == 4;
    }

    bool readExactly_(uint64_t & time) {
      if (this->raw_(time)) {
        return true;
      }
      std::tm parts = nothing_();
      int zone = NO_ZONE;
      bool seconds = false;  // since 1970: no zone changes them
      for (this->at_ = 0; this->at_ < this->text_.size() && this->text_[this->at_] != '\n' && !this->untold_;) {
        const char byte = this->text_[this->at_];
        if (letter_(byte)) {
          this->exactWord_(parts, zone);
        } else if (digit_(byte)) {
          seconds = this->exactNumber_(parts, zone) || seconds;
        } else if ((byte == '-' || byte == '+') && this->digitAt_(this->at_ + 1)) {
          this->offset_(zone);
        } else {
          ++this->at_;
        }
      }
      const std::optional<int64_t> utc = utc_(parts);
      if (this->untold_ || !utc || *utc == -1) {
        return false;
      }
      time = static_cast<uint64_t>(*utc);
      if (seconds) {
        return true;
      }
      if (zone == NO_ZONE) {
        parts.tm_isdst = -1;
        zone = static_cast<int>((*utc - this->fromLocal_(parts)) / 60);
      }
      const int64_t ahead = int64_t{zone} * 60;
      if (
        (ahead > 0 && static_cast<uint64_t>(ahead) > time) || (ahead < 0 && static_cast<uint64_t>(-ahead) > LAST - time)
      ) {
        return false;
      }
      time -= static_cast<uint64_t>(ahead);
      return true;
    }

    void exactWord_(std::tm & parts, int & zone) noexcept {
      const Word * const word = this->word_();
      const bool starts = this->byteAt_(this->at_) == 'T' && this->digitAt_(this->at_ + 1) && parts.tm_hour == -1;
      if (word != nullptr && word->kind == Kind::MONTH) {
        parts.tm_mon = word->value;
      } else if (word != nullptr && word->kind == Kind::ZONE) {
        zone = zone == NO_ZONE ? word->value : zone;
      } else if (word != nullptr && word->kind == Kind::HALF) {
        parts.tm_hour = (parts.tm_hour % 12) + word->value;
      } else if (starts) {
        parts.tm_min = parts.tm_sec = 0;
        ++this->at_;
        return;
      }
      this->passLetters_();
    }

    /** Whether the number is seconds since 1970. */
    bool exactNumber_(std::tm & parts, int & zone) {
      const size_t start = this->at_;
      const uint64_t number = this->number_();
      const size_t size = this->at_ - start;
      const bool none = parts.tm_year < 0 && parts.tm_mon < 0 && parts.tm_mday < 0 && parts.tm_hour < 0 &&
        parts.tm_min < 0 && parts.tm_sec < 0;
      if (number >= SECONDS_FROM && none) {
        this->untold_ = number > 253402300799;  // past the year 9999
        parts = this->untold_ ? parts : partsOf_(static_cast<int64_t>(number));
        return true;
      }
      if (this->joined_(number, std::time(nullptr), parts)) {
        return false;
      }
      const uint64_t last = number % 100;
      const uint64_t middle = number / 100 % 100;
      if (size == 8) {
        setDate_(static_cast<int>(number / 10000), static_cast<int>(middle), static_cast<int>(last), parts);
        return false;
      }
      if (size == 6) {
        if (setTime_(number / 10000, middle, last, parts)) {
          this->passFraction_();
        }
        return false;
      }
      if (parts.tm_hour == -1 && parts.tm_min == 0 && parts.tm_sec == 0) {  // after a T
        if (size == 4 ? setTime_(middle, last, 0, parts) : size == 2 && setTime_(number, 0, 0, parts)) {
          return false;
        }
        parts.tm_min = parts.tm_sec = -1;
      }
      if (size == 4) {
        if (number <= 1400 && zone == NO_ZONE) {
          zone = static_cast<int>((middle * 60) + last);
        } else if (number > 1900 && number < 2100) {
          parts.tm_year = static_cast<int>(number) - 1900;
        }
      } else if (size <= 2) {
        const auto small = static_cast<int>(number);
        if (small > 0 && small < 32 && parts.tm_mday < 0) {
          parts.tm_mday = small;
        } else if (size == 2 && parts.tm_year < 0 && small < 10 && parts.tm_mday >= 0) {
          parts.tm_year = small + 100;
        } else if (size == 2 && parts.tm_year < 0 && small >= 70) {
          parts.tm_year = small;
        } else if (small > 0 && small < 13 && parts.tm_mon < 0) {
          parts.tm_mon = small - 1;
        }
      }
      return false;
    }

    /** A zone by its sign and hhmm, hh or hh:mm; digits of another form change nothing. */
    void offset_(int & zone) noexcept {
      const bool west = this->text_[this->at_++] == '-';
      const size_t start = this->at_;
      uint64_t hour = this->number_();
      uint64_t minute = 0;
      if (this->at_ - start == 4) {
        minute = hour % 100;
        hour /= 100;
      } else if (this->at_ - start != 2) {
        return;
      } else if (this->byteAt_(this->at_) == ':') {
        ++this->at_;
        if (!this->digitAt_(this->at_)) {
          // git reads a sign or a space there too
          this->untold_ = git_signed_number_(this->text_.substr(this->at_)).length != 0;
          return;
        }
        minute = this->number_();
        if (this->at_ - start != 5) {
          return;
        }
      }
      if (minute < 60 && hour < 24) {
        const auto ahead = static_cast<int>((hour * 60) + minute);
        zone = west ? -ahead : ahead;
      }
    }

    bool readLoosely_(uint64_t & time) {
      int64_t now = std::time(nullptr);
      if (this->env_.dateNow) {
        const GitSignedNumber set = git_signed_number_(*this->env_.dateNow);
        this->untold_ = set.size > INT32_MAX;
        now = this->untold_ ? 0 : static_cast<int64_t>(set.size) * (set.negative ? -1 : 1);
      }
      this->toLocal_(now, this->now_);
      this->parts_ = this->now_;
      this->parts_.tm_year = this->parts_.tm_mon = this->parts_.tm_mday = -1;
      bool known = false;
      for (this->at_ = 0; this->at_ < this->text_.size();) {
        const char byte = this->text_[this->at_];
        if (letter_(byte)) {
          const Word * const word = this->word_();
          known = (word != nullptr && this->looseWord_(*word)) || known;
          this->passLetters_();
        } else if (digit_(byte)) {
          this->looseNumber_(now);
          known = true;
        } else {
          ++this->at_;
        }
      }
      this->settleCount_();
      time = static_cast<uint64_t>(this->back_(0));
      this->untold_ = this->untold_ && known;  // no date, whatever the time and the zone
      return known;
    }

    void looseNumber_(int64_t now) {
      this->settleCount_();
      const size_t start = this->at_;
      const uint64_t number = this->number_();
      const size_t end = this->at_;
      if (this->joined_(number, now == 0 ? std::time(nullptr) : now, this->parts_)) {
        return;
      }
      if (this->text_[start] != '0' || end - start <= 2) {
        this->untold_ = this->untold_ || number > INT32_MAX;
        this->count_ = static_cast<int>(std::min<uint64_t>(number, INT32_MAX));
      }
    }

    /** A count no word took is a day, else a month, else a year. */
    void settleCount_() noexcept {
      const int count = std::exchange(this->count_, 0);
      if (count == 0) {
        return;
      }
      if (this->parts_.tm_mday < 0 && count < 32) {
        this->parts_.tm_mday = count;
      } else if (this->parts_.tm_mon < 0 && count < 13) {
        this->parts_.tm_mon = count - 1;
      } else if (this->parts_.tm_year < 0) {
        if ((count > 1969 && count < 2100) || (count > 69 && count < 100)) {
          this->parts_.tm_year = count < 100 ? count : count - 1900;
        } else if (count < 38) {
          this->parts_.tm_year = count + 100;
        }
      }
    }

    /** `seconds` before the parts given, what is not given being now's; the parts are that time's then. */
    int64_t back_(int64_t seconds) {
      std::tm & parts = this->parts_;
      if (parts.tm_mday < 0) {
        seconds = seconds == 0 && parts.tm_mday == DAY_BEFORE ? DAY : seconds;
        parts.tm_mday = this->now_.tm_mday;
      }
      if (parts.tm_mon < 0) {
        parts.tm_mon = this->now_.tm_mon;
      }
      if (parts.tm_year < 0) {
        parts.tm_year = this->now_.tm_year - (parts.tm_mon > this->now_.tm_mon ? 1 : 0);
      }
      const int64_t time = this->fromLocal_(parts) - seconds;
      return this->toLocal_(time, parts) ? time : 0;
    }

    /** The last time it was `hour`, where no day is given. */
    void atHour_(int hour) noexcept {
      if (this->parts_.tm_mday < 0 && this->parts_.tm_hour < hour) {
        this->parts_.tm_mday = DAY_BEFORE;
      }
      this->parts_.tm_hour = hour;
      this->parts_.tm_min = this->parts_.tm_sec = 0;
    }

    /** `count` of `seconds` back, left to git where an int does not hold them. */
    void backBy_(int64_t count, int64_t seconds) {
      const int64_t all = count * seconds;
      this->untold_ = this->untold_ || all > INT32_MAX || all < INT32_MIN;
      this->back_(all);
    }

    /** Whether the word says something of a date, as git takes it. */
    bool looseWord_(const Word & word) {
      std::tm & parts = this->parts_;
      switch (word.kind) {
        case Kind::MONTH: parts.tm_mon = word.value; return true;
        case Kind::HOUR:
          this->settleCount_();
          this->atHour_(word.value);
          return true;
        case Kind::HALF:
          if (const int hour = std::exchange(this->count_, 0); hour != 0) {
            parts.tm_hour = hour;
            parts.tm_min = parts.tm_sec = 0;
          }
          parts.tm_hour = (parts.tm_hour % 12) + word.value;
          return true;
        case Kind::DAY_BACK:
        case Kind::TODAY:
          this->count_ = 0;
          if (
            word.kind == Kind::TODAY && parts.tm_hour == this->now_.tm_hour && parts.tm_min == this->now_.tm_min &&
            parts.tm_sec == this->now_.tm_sec
          ) {
            this->atHour_(0);
          }
          parts.tm_mday = -1;
          this->back_(word.kind == Kind::TODAY ? 0 : DAY);
          return true;
        case Kind::NOW:
          this->count_ = 0;
          this->back_(0);
          return true;
        case Kind::NEVER:
          this->count_ = 0;
          this->toLocal_(0, parts);
          return true;
        case Kind::COUNT:
          if (this->count_ != 0) {
            return false;
          }
          this->count_ = word.value;
          return true;
        case Kind::ZONE: return false;
        default: break;
      }
      const int count = std::exchange(this->count_, 0);
      if (count == 0) {
        return false;
      }
      if (word.kind == Kind::UNIT) {
        this->backBy_(count, word.value);
      } else if (word.kind == Kind::WEEKDAY) {
        const int days = parts.tm_wday - word.value;  // of now, or of the time gone back to
        this->backBy_(days + (int64_t{7} * (days <= 0 ? count : int64_t{count} - 1)), DAY);
      } else {
        this->back_(0);
        const int months = word.kind == Kind::MONTHS ? count : 0;
        const int month = parts.tm_mon - (months % 12);
        parts.tm_year -= word.kind == Kind::MONTHS ? (months / 12) + (month < 0 ? 1 : 0) : count;
        parts.tm_mon = month < 0 ? month + 12 : month;
      }
      return true;
    }

    static constexpr int DAY_BEFORE = -2;  // a tm_mday not given, of the day before now's

    std::string_view text_;
    const GitEnv & env_;
    size_t at_ = 0;
    std::tm now_{};  // what the loose reading starts from
    std::tm parts_{};
    int count_ = 0;  // the last number, until a word or another number tells of what
    bool zoneAsked_ = false;
    bool untold_ = false;
  };

}  // namespace fast_fs_hash

#endif
