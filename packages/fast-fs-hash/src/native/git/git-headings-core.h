/**
 * git-headings-core.h — the headings git gives a hunk by the language a file's `diff` attribute names. The rules are
 * written from what the git program prints, not from its source, whose licence is another.
 */

#ifndef _FAST_FS_HASH_GIT_HEADINGS_CORE_H
#define _FAST_FS_HASH_GIT_HEADINGS_CORE_H

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string_view>

namespace fast_fs_hash {

  /** A line read from its start on by the rule of a language. */
  struct GitHeadingLine {
    static constexpr uint32_t LOWER = 1;
    static constexpr uint32_t UPPER = 2;  // or a _
    static constexpr uint32_t DIGIT = 4;
    static constexpr uint32_t BLANK = 8;  // a space or a tab
    static constexpr uint32_t SPACE = 16;  // a blank, or another space
    static constexpr uint32_t LOCAL = 32;  // a letter past ASCII, where the locale has them
    static constexpr uint32_t FIRST = LOWER | UPPER;
    static constexpr uint32_t NAME = FIRST | DIGIT;

    std::string_view text;
    uint32_t wide;  // the classes a byte past ASCII is of
    size_t at = 0;
    size_t begin = 0;  // where the heading begins
    size_t end = text.size();  // and ends

    /** Whether `c` is of one of `classes`, or in `others`. */
    bool of(char c, uint32_t classes, std::string_view others = {}) const noexcept {
      const uint32_t is = static_cast<uint8_t>(c) >= 0x80 ? this->wide
        : c >= 'a' && c <= 'z'                            ? LOWER
        : (c >= 'A' && c <= 'Z') || c == '_'              ? UPPER
        : c >= '0' && c <= '9'                            ? DIGIT
        : c == ' ' || c == '\t'                           ? BLANK | SPACE
        : c >= '\n' && c <= '\r'                          ? SPACE
                                                          : 0;
      return (is & classes) != 0 || others.find(c) != std::string_view::npos;
    }

    /** Whether `word` is one of `words`, each between two spaces and in none before it. */
    static bool among(std::string_view words, std::string_view word) noexcept {
      const size_t at = words.find(word);
      return !word.empty() && at != std::string_view::npos && words[at - 1] == ' ' && words[at + word.size()] == ' ';
    }

    std::string_view rest() const noexcept { return this->text.substr(this->at); }

    bool has(char c) const noexcept { return this->rest().find(c) != std::string_view::npos; }

    bool is(uint32_t classes, std::string_view others = {}) const noexcept {
      return this->at < this->text.size() && this->of(this->text[this->at], classes, others);
    }

    /** Goes past all that is(), and tells whether there was any. */
    bool take(uint32_t classes, std::string_view others = {}) noexcept {
      const size_t from = this->at;
      while (this->is(classes, others)) {
        ++this->at;
      }
      return this->at != from;
    }

    /** take() of what may be there or not: true. */
    bool skip(uint32_t classes, std::string_view others = {}) noexcept { return this->take(classes, others) || true; }

    bool name() noexcept { return this->is(FIRST) && this->take(NAME); }

    /** Goes past `word`, whatever follows it. */
    bool word(std::string_view word) noexcept {
      const bool found = this->rest().starts_with(word);
      this->at += found ? word.size() : 0;
      return found;
    }

    /** Goes past the first of `words`, a space between two, that is here with one of `classes` or `others` after it. */
    bool wordOf(std::string_view words, uint32_t classes, std::string_view others = {}) noexcept {
      for (const size_t from = this->at; !words.empty(); this->at = from) {
        const size_t size = std::min(words.find(' '), words.size());
        if (this->word(words.substr(0, size)) && this->is(classes, others)) {
          return true;
        }
        words.remove_prefix(std::min(size + 1, words.size()));
      }
      return false;
    }

    /** wordOf() of one with blanks after it, which it goes past too. */
    bool key(std::string_view words) noexcept { return this->wordOf(words, BLANK) && this->take(BLANK); }

    /** Goes past the blanks the line starts with: they are not of the heading. */
    void indent() noexcept {
      this->take(BLANK);
      this->begin = this->at;
    }

    /** Goes past `open`, `least` bytes or more that are none of `but`, and `but`'s first. */
    bool group(char open, std::string_view but, size_t least = 1) noexcept {
      if (!this->is(0, {&open, 1})) {
        return false;  // before the search, which may read the whole line
      }
      const size_t past = this->text.find_first_of(but, this->at + 1);
      if (past == std::string_view::npos || past - this->at <= least || this->text[past] != but[0]) {
        return false;
      }
      this->at = past + 1;
      return true;
    }
  };

  /** Whether git heads a hunk with the line. */
  using GitHeadingRule = bool (*)(GitHeadingLine & line);

  /** In place of a rule: only git finds these headings. */
  inline bool git_heading_untold_(GitHeadingLine &) noexcept { return true; }

  namespace git_headings {
    using Line = GitHeadingLine;

    inline bool bash(Line & line) noexcept {
      line.indent();
      const auto called = [&line] {
        return line.name() && line.skip(Line::BLANK) && line.word("(") && line.skip(Line::BLANK) && line.word(")");
      };
      if (called()) return true;
      line.at = line.begin;
      if (!line.key("function")) return false;
      const size_t name = line.at;
      if (line.name() && line.is(Line::BLANK)) return true;
      line.at = name;
      return called();
    }

    /** What starts with a name, a `::` before it or not, but for a label with nothing after it. */
    inline bool cpp(Line & line) noexcept {
      if (line.word("::")) {
        return line.skip(Line::SPACE) && line.is(Line::FIRST);
      }
      if (!line.name() || !line.word(":")) {
        return line.at != 0;
      }
      line.take(Line::SPACE);
      return !line.rest().empty() && !line.word("//") && !line.word("/*");
    }

    /** A namespace, a type, or two names or more, a type's arguments in them, and then a `(` with no `;` after it, or
     *  none of `();:,=`; with no word of a statement between blanks. */
    inline bool csharp(Line & line) noexcept {
      const std::string_view text = line.text;
      for (size_t from = 0; from < text.size();) {
        const size_t to = std::min(text.find_first_of(" \t(", from), text.size());
        if (
          Line::among(
            " case catch default do else fixed for foreach if lock new return switch throw using while ",
            text.substr(from, to - from)
          )
        ) {
          return false;
        }
        from = std::min(text.find_first_of(" \t", to), text.size() - 1) + 1;
      }
      line.indent();
      if (line.key("namespace")) {
        return true;
      }
      while (line.key("abstract internal partial private protected public sealed static unsafe")) {
      }
      if (line.key("class enum interface record struct")) {
        return true;
      }
      // Where a name ends depends on what follows, so each way to read the line is a bit of `now`
      static constexpr uint32_t WORD = 1;  // in a name
      static constexpr uint32_t GAP = 2;  // in the blanks after it
      static constexpr uint32_t OPEN = 4;  // past the `<` of its arguments
      static constexpr uint32_t ARGUMENTS = 8;  // in them
      static constexpr uint32_t LATER = 4;  // the shift of the names past the first
      const size_t last = text.find_last_of("();:,=");
      uint32_t now = 0;
      for (size_t at = line.begin; at < text.size() && (now != 0 || at == line.begin); ++at) {
        const char c = text[at];
        if (c == '(' && (now >> LATER & (WORD | GAP)) != 0 && text.find(';', at) == std::string_view::npos) {
          return true;
        }
        const bool part = line.of(c, Line::NAME | Line::LOCAL, "@.[]");
        const bool blank = line.of(c, Line::BLANK);
        const bool inner = c != '.' && (part || blank || c == '<' || c == '>' || c == ',');
        uint32_t next = at == line.begin && part ? WORD : 0;
        for (const uint32_t shift : {0U, LATER}) {
          const uint32_t is = now >> shift;
          const uint32_t word = part ? WORD : blank ? GAP : c == '<' ? OPEN : 0;
          const uint32_t to = ((is & WORD) != 0 ? word : 0) | ((is & GAP) != 0 && blank ? GAP : 0) |
            ((is & (OPEN | ARGUMENTS)) != 0 && inner ? ARGUMENTS : 0) | ((is & ARGUMENTS) != 0 && c == '>' ? WORD : 0);
          next |= to << shift | ((is & GAP) != 0 && part ? WORD << LATER : 0);
        }
        now = next;
        if ((now >> LATER & WORD) != 0 && (last == std::string_view::npos || at > last)) {
          return true;
        }
      }
      return false;
    }

    /** What starts with a name or a selector's sign and one, but for what ends as a declaration does. */
    inline bool css(Line & line) noexcept {
      line.at = line.is(0, ":[@.#") ? 1 : 0;
      size_t last = line.text.size();
      while (last != 0 && line.of(line.text[last - 1], Line::SPACE)) {
        --last;
      }
      return line.is(Line::NAME) && line.text[last - 1] != ';' && line.text[last - 1] != ':';
    }

    inline bool dts(Line & line) noexcept {
      line.indent();
      if (line.has(';') || line.has('=')) {
        return false;
      }
      if (line.word("/")) {
        return line.skip(Line::BLANK) && line.word("{");
      }
      line.word("&");
      return line.is(Line::FIRST);
    }

    inline bool elixir(Line & line) noexcept {
      line.indent();
      return line.key("def defimpl defmacro defmodule defp defprotocol test");
    }

    /** A type's heading ends with its last `struct` or `interface`, and the `{` after it. */
    inline bool golang(Line & line) noexcept {
      line.indent();
      if (line.word("func")) return true;
      if (!line.key("type")) return false;
      const size_t past = std::max(line.rest().rfind("struct") + 1, line.rest().rfind("interface") + 1);  // 0 for none
      if (past == 0) return false;
      line.at += past - 1;
      line.word("struct") || line.word("interface");
      line.take(Line::BLANK);
      line.word("{");
      line.end = line.at;
      return true;
    }

    inline bool html(Line & line) noexcept {
      line.indent();
      return (line.word("<h") || line.word("<H")) && line.wordOf("1 2 3 4 5 6", Line::BLANK, ">") && line.has('>');
    }

    /** A section's name in its brackets, with the blanks before them. */
    inline bool ini(Line & line) noexcept {
      const bool found = line.skip(Line::BLANK) && line.group('[', "]");
      line.end = line.at;
      return found;
    }

    /** A type, or a name after a type or a modifier with a `(` and no `;`; a word that only starts as a statement's
     * does is taken for one. */
    inline bool java(Line & line) noexcept {
      line.indent();
      for (const std::string_view word :
           {"catch", "do", "for", "if", "instanceof", "new", "return", "switch", "throw", "while"}) {
        if (line.rest().starts_with(word)) {
          return false;
        }
      }
      do {
        if (line.key("class enum interface record")) {
          return true;
        }
      } while (line.take(Line::LOWER, "-") && line.take(Line::BLANK));
      line.at = line.begin;
      bool named = false;
      for (; line.is(Line::FIRST, "<>&"); named = true) {
        const size_t from = line.at;
        if (line.name() && line.skip(Line::BLANK) && line.is(0, "(")) {
          return named && !line.has(';');
        }
        line.at = from;
        line.take(Line::NAME, "[]?&<>.,");
        if (!line.take(Line::BLANK)) {
          return false;
        }
      }
      return false;
    }

    inline bool kotlin(Line & line) noexcept {
      line.indent();
      do {
        if (line.key("class fun interface")) {
          return true;
        }
      } while (line.take(Line::LOWER) && line.take(Line::BLANK));
      return false;
    }

    /** Its indentation is of the heading. */
    inline bool markdown(Line & line) noexcept {
      line.at = std::min<size_t>(line.text.find_first_not_of(' '), 3);
      const size_t from = line.at;
      return line.take(0, "#") && line.at - from <= 6 && line.is(Line::BLANK);
    }

    /** A sub with a prototype is headed by that alone, a block perl runs by its name. */
    inline bool perl(Line & line) noexcept {
      const auto opens = [&line] {
        line.skip(Line::BLANK) && line.word("{");
        return line.skip(Line::BLANK) && (line.rest().empty() || line.is(0, "#"));
      };
      const auto attributes = [&line] {
        return line.is(0, ":") && line.rest().find(';') >= line.rest().find('#');
      };
      if (line.word("package ")) {
        return true;
      }
      if (line.word("=head")) {
        return line.wordOf("0 1 2 3 4 5 6 7 8 9", 0, " ");
      }
      if (!line.word("sub ")) {
        line.end = line.name() ? line.at : 0;
        return Line::among(" AUTOLOAD BEGIN CHECK DESTROY END INIT UNITCHECK ", line.text.substr(0, line.end)) &&
          opens();
      }
      if (!line.take(Line::NAME | Line::LOCAL, ":'")) {
        return false;
      }
      const size_t named = line.at;
      line.take(Line::BLANK);
      const size_t open = line.at;
      if (line.group('(', ")", 0)) {
        line.begin = open;
        line.end = line.at;
        line.take(Line::BLANK);
      }
      if (attributes() || opens()) {
        return true;
      }
      line.begin = 0;
      line.end = line.text.size();
      line.at = line.text.find(':', 5);  // past the name's first byte
      return line.at < named && attributes();
    }

    inline bool php(Line & line) noexcept {
      line.indent();
      line.key("abstract final");
      if (line.word("class")) {
        return true;
      }
      line.at = line.begin;
      while (line.key("abstract final private protected public static")) {
      }
      return line.word("function") ||
        (line.at == line.begin && (line.word("enum") || line.word("interface") || line.word("trait")));
    }

    inline bool python(Line & line) noexcept {
      line.indent();
      return line.key("async") ? line.key("def") : line.key("class def");
    }

    inline bool r(Line & line) noexcept {
      line.indent();
      return line.is(Line::FIRST, "[]\\^`") && line.word(line.rest().substr(0, 1)) && line.skip(Line::NAME, ".") &&
        line.skip(Line::BLANK) && (line.word("<-") || line.word("=")) && line.skip(Line::BLANK) &&
        line.word("function");
    }

    inline bool ruby(Line & line) noexcept {
      line.indent();
      return line.key("class def module");
    }

    /** An item with no `;` after its keyword. */
    inline bool rust(Line & line) noexcept {
      line.indent();
      if (line.word("pub")) {
        line.group('(', ")\\");
        if (!line.take(Line::BLANK)) return false;
      }
      if (line.key("extern")) {
        if (!line.group('"', "\"") || !line.take(Line::BLANK)) return false;
      } else {
        line.key("async const unsafe");
      }
      return line.wordOf("enum fn impl macro_rules! mod struct trait union", Line::BLANK, "<") && !line.has(';');
    }

    inline bool swift(Line & line) noexcept {
      line.indent();
      while (line.word("@")) {
        if (!line.name()) return false;
        line.group('(', ")(", 0);
        if (!line.take(Line::BLANK)) return false;
      }
      do {
        if (line.wordOf("actor class deinit enum extension func init protocol struct subscript", Line::BLANK, "(<!?")) {
          return true;
        }
      } while (line.take(Line::LOWER) && line.take(Line::BLANK));
      return false;
    }
  }  // namespace git_headings

  /** The values of `diff` that name a language git finds a hunk's heading for by a rule of its own. */
  struct GitDiffLanguage {
    std::string_view name;
    GitHeadingRule rule = git_heading_untold_;
  };

  inline constexpr GitDiffLanguage GIT_DIFF_LANGUAGES[] = {
    {"ada"},
    {"bash", git_headings::bash},
    {"bibtex"},
    {"cpp", git_headings::cpp},
    {"csharp", git_headings::csharp},
    {"css", git_headings::css},
    {"dts", git_headings::dts},
    {"elixir", git_headings::elixir},
    {"fortran"},
    {"fountain"},
    {"golang", git_headings::golang},
    {"html", git_headings::html},
    {"ini", git_headings::ini},
    {"java", git_headings::java},
    {"kotlin", git_headings::kotlin},
    {"markdown", git_headings::markdown},
    {"matlab"},
    {"objc"},
    {"pascal"},
    {"perl", git_headings::perl},
    {"php", git_headings::php},
    {"python", git_headings::python},
    {"r", git_headings::r},
    {"ruby", git_headings::ruby},
    {"rust", git_headings::rust},
    {"scheme"},
    {"swift", git_headings::swift},
    {"tex"},
  };

}  // namespace fast_fs_hash

#endif
