import { compileExternalRegexFromInternal, escapeRegex } from "vite-plugin-fuse";
import { describe, expect, it } from "vitest";

/** Shorthand: regex.test(s) */
const ext = (re: RegExp, s: string) => re.test(s);

describe("compileExternalRegexFromInternal", () => {
  // ── Default behaviour (no arguments) ─────────────────────────────
  //
  // By default ALL bare specifiers are external.
  // Only relative (./  ../), absolute (/), and virtual (\0) paths are kept.

  describe("default behaviour — all bare specifiers external", () => {
    it("common bare specifiers are external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "react")).toBe(true);
      expect(ext(re, "express")).toBe(true);
    });

    it("scoped packages are external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "@scope/pkg")).toBe(true);
      expect(ext(re, "@scope/pkg/deep")).toBe(true);
      expect(ext(re, "@types/node")).toBe(true);
    });

    it("subpath imports of bare specifiers are external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "lodash/merge")).toBe(true);
      expect(ext(re, "date-fns/addDays")).toBe(true);
      expect(ext(re, "react/jsx-runtime")).toBe(true);
    });

    it("bare specifiers with unusual first chars are external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "_internal")).toBe(true); // starts with _
      expect(ext(re, "7zip-min")).toBe(true); // starts with digit
      expect(ext(re, "A")).toBe(true); // single uppercase
      expect(ext(re, "z")).toBe(true); // single lowercase
    });

    it("relative paths are NOT external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "./local")).toBe(false);
      expect(ext(re, "../parent")).toBe(false);
      expect(ext(re, "./deeply/nested/module")).toBe(false);
    });

    it("absolute paths are NOT external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "/absolute/path")).toBe(false);
      expect(ext(re, "/opt/lib/index.js")).toBe(false);
    });

    it("virtual module IDs (\\0) are NOT external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "\0virtual:my-module")).toBe(false);
      expect(ext(re, "\0vite:module")).toBe(false);
      expect(ext(re, "\0rollup:helpers")).toBe(false);
    });

    it("empty string is NOT external", () => {
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "")).toBe(false);
    });

    it("returns a RegExp instance", () => {
      expect(compileExternalRegexFromInternal()).toBeInstanceOf(RegExp);
    });
  });

  // ── Internal (bundle, not external) ──────────────────────────────
  //
  // `internal` subtracts from the default "all bare specifiers external" rule.
  // A string internal matches the package name AND all subpath imports.
  // Internal only affects bare specifiers — relative/absolute/virtual are
  // unaffected (they're already non-external by default).

  describe("internal — string", () => {
    it("single string internalises the package and subpaths (not external)", () => {
      const re = compileExternalRegexFromInternal("date-fns");
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      expect(ext(re, "date-fns/locale/en")).toBe(false);
      // Other packages remain external
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "react")).toBe(true);
    });

    it("scoped package includes itself and subpaths", () => {
      const re = compileExternalRegexFromInternal(["@vue/reactivity"]);
      expect(ext(re, "@vue/reactivity")).toBe(false);
      expect(ext(re, "@vue/reactivity/dist")).toBe(false);
      // Different scoped packages remain external
      expect(ext(re, "@vue/shared")).toBe(true);
      expect(ext(re, "vue")).toBe(true);
    });

    it("multiple string internals", () => {
      const re = compileExternalRegexFromInternal(["date-fns", "lodash"]);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      expect(ext(re, "lodash")).toBe(false);
      expect(ext(re, "lodash/merge")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });

    it("does not internalise a package that merely starts with the same prefix", () => {
      // internal "date" must not internalise "date-fns" — different package!
      const re = compileExternalRegexFromInternal(["date"]);
      expect(ext(re, "date")).toBe(false);
      expect(ext(re, "date/sub")).toBe(false);
      expect(ext(re, "date-fns")).toBe(true); // different package
      expect(ext(re, "date-fns/addDays")).toBe(true);
    });

    it("string internal does not affect relative or absolute paths", () => {
      // Relative/absolute paths are always non-external — internal doesn't change that
      const re = compileExternalRegexFromInternal("lodash");
      expect(ext(re, "./lodash")).toBe(false);
      expect(ext(re, "../lodash/merge")).toBe(false);
      expect(ext(re, "/opt/lodash")).toBe(false);
      // Same results even without any internal
      const reDefault = compileExternalRegexFromInternal();
      expect(ext(reDefault, "./lodash")).toBe(false);
      expect(ext(reDefault, "/opt/lodash")).toBe(false);
    });
  });

  describe("internal — RegExp", () => {
    it("single regex internalises matching specifiers", () => {
      const re = compileExternalRegexFromInternal(/^date-fns/);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });

    it("regex is tested from position 0 of the specifier", () => {
      // /date-fns/ (no ^) still only matches from start because it's inside
      // a lookahead anchored at position 0
      const re = compileExternalRegexFromInternal(/date-fns/);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      // "my-date-fns" does NOT match — the regex tests from pos 0
      expect(ext(re, "my-date-fns")).toBe(true);
    });

    it("regex does NOT enforce package boundary (unlike string)", () => {
      // /^date/ matches "date", "date-fns", "date-fns/addDays" — all internalised
      const re = compileExternalRegexFromInternal(/^date/);
      expect(ext(re, "date")).toBe(false);
      expect(ext(re, "date-fns")).toBe(false); // unlike string "date" which wouldn't catch this
      expect(ext(re, "date-fns/addDays")).toBe(false);
    });

    it("multiple regexes are merged into one alternation", () => {
      const re = compileExternalRegexFromInternal([/^date-fns/, /^lodash/]);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "lodash")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });

    it("mixed string and regex internals", () => {
      const re = compileExternalRegexFromInternal(["date-fns", /^@my-org\//]);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      expect(ext(re, "@my-org/utils")).toBe(false);
      expect(ext(re, "@my-org/core")).toBe(false);
      expect(ext(re, "@my-org/core/deep")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });

    it("regex internal only affects bare specifiers (not relative/absolute)", () => {
      const re = compileExternalRegexFromInternal(/lodash/);
      // Internal suppresses the bare specifier -> not external
      expect(ext(re, "lodash")).toBe(false);
      // Relative/absolute were NEVER external — internal is irrelevant for them
      expect(ext(re, "./lodash")).toBe(false);
      expect(ext(re, "/opt/lodash")).toBe(false);
    });
  });

  describe("internal — Record<string, boolean>", () => {
    it("true values are internalised, false values are no-ops", () => {
      const re = compileExternalRegexFromInternal({ "date-fns": true, react: false });
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "date-fns/addDays")).toBe(false);
      expect(ext(re, "react")).toBe(true); // false = not internal = still external
      expect(ext(re, "lodash")).toBe(true);
    });

    it("multiple true values all get internalised", () => {
      const re = compileExternalRegexFromInternal({ "date-fns": true, lodash: true, react: false });
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "lodash")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });
  });

  // ── Self-referencing packages ────────────────────────────────────
  //
  // When pre-bundling a package (e.g. "date-fns"), internal source files
  // are relative imports and are never external.  But if the package
  // references itself by name (e.g. `require("date-fns/locale")`), the
  // bare specifier would be external by default.
  //
  // To handle this, the package's own name must be in `internal`.

  describe("self-referencing packages", () => {
    it("self-references by name are external by default", () => {
      // When building "date-fns", internal relative imports are fine,
      // but a self-reference via bare specifier IS external by default
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "date-fns")).toBe(true);
      expect(ext(re, "date-fns/locale")).toBe(true);
      // Relative imports within the package are not external
      expect(ext(re, "./locale")).toBe(false);
      expect(ext(re, "../utils")).toBe(false);
    });

    it("adding the package name to internal bundles self-references", () => {
      // Solution: add the package's own name to internal
      const re = compileExternalRegexFromInternal("date-fns");
      expect(ext(re, "date-fns")).toBe(false); // self-ref bundled
      expect(ext(re, "date-fns/locale")).toBe(false); // subpath bundled
      expect(ext(re, "date-fns/locale/en")).toBe(false); // deep subpath bundled
      // Other packages still external
      expect(ext(re, "react")).toBe(true);
      expect(ext(re, "lodash")).toBe(true);
    });

    it("adding a scoped package to internal bundles its self-references", () => {
      const re = compileExternalRegexFromInternal("@scope/my-pkg");
      expect(ext(re, "@scope/my-pkg")).toBe(false);
      expect(ext(re, "@scope/my-pkg/utils")).toBe(false);
      expect(ext(re, "@scope/my-pkg/utils/deep")).toBe(false);
      // Other packages in same scope still external
      expect(ext(re, "@scope/other-pkg")).toBe(true);
    });
  });

  // ── Nullable / filterable items ──────────────────────────────────
  //
  // Arrays accept null, false, undefined — silently skipped.
  // Enables conditional patterns like [useDateFns && "date-fns"].

  describe("nullable items in arrays", () => {
    it("null items in array are ignored", () => {
      const re = compileExternalRegexFromInternal(["date-fns", null, "lodash"]);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "lodash")).toBe(false);
      expect(ext(re, "react")).toBe(true);
    });

    it("false items in array are ignored (conditional pattern)", () => {
      const useDateFns = false;
      const re = compileExternalRegexFromInternal([useDateFns && "date-fns", "lodash"]);
      expect(ext(re, "date-fns")).toBe(true); // false was skipped -> not internal
      expect(ext(re, "lodash")).toBe(false);
    });

    it("undefined items in array are ignored", () => {
      const re = compileExternalRegexFromInternal(["date-fns", undefined, "lodash"]);
      expect(ext(re, "date-fns")).toBe(false);
      expect(ext(re, "lodash")).toBe(false);
    });

    it("all-nullable array means no internals (default behaviour)", () => {
      const re = compileExternalRegexFromInternal([null, false, undefined]);
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "react")).toBe(true);
      expect(ext(re, "./local")).toBe(false);
    });
  });

  // ── Edge cases ───────────────────────────────────────────────────

  describe("edge cases", () => {
    it("empty array means no internals (default behaviour)", () => {
      const re = compileExternalRegexFromInternal([]);
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "react")).toBe(true);
    });

    it("empty Record means no internals", () => {
      const re = compileExternalRegexFromInternal({});
      expect(ext(re, "lodash")).toBe(true);
    });

    it("null = default", () => {
      const re = compileExternalRegexFromInternal(null);
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "./local")).toBe(false);
    });

    it("undefined = default", () => {
      const re = compileExternalRegexFromInternal(undefined);
      expect(ext(re, "lodash")).toBe(true);
      expect(ext(re, "./local")).toBe(false);
    });

    it("deep scoped imports work correctly", () => {
      const re = compileExternalRegexFromInternal(["@scope/pkg"]);
      expect(ext(re, "@scope/pkg")).toBe(false);
      expect(ext(re, "@scope/pkg/sub/deep")).toBe(false);
      expect(ext(re, "@scope/other")).toBe(true);
    });

    it("special regex characters in package names are escaped", () => {
      const re = compileExternalRegexFromInternal(["@org/my.package"]);
      expect(ext(re, "@org/my.package")).toBe(false);
      expect(ext(re, "@org/myXpackage")).toBe(true); // "." must not be wildcard
    });

    it("single-character package name", () => {
      const re = compileExternalRegexFromInternal("x");
      expect(ext(re, "x")).toBe(false);
      expect(ext(re, "x/sub")).toBe(false);
      expect(ext(re, "xy")).toBe(true); // different package
    });

    it("internal string doesn't match partial package name even if prefix matches", () => {
      // The (?:\/|$) suffix is key — "react" must not internalise "react-dom"
      const re = compileExternalRegexFromInternal("react");
      expect(ext(re, "react")).toBe(false);
      expect(ext(re, "react/jsx-runtime")).toBe(false);
      expect(ext(re, "react-dom")).toBe(true); // NOT internal
      expect(ext(re, "react-dom/server")).toBe(true);
      expect(ext(re, "reactivity")).toBe(true);
    });

    it("virtual \\0 prefix is correctly excluded from bare specifier class", () => {
      // \0 is in the [^./\0] exclusion — virtual IDs are never bare specifiers
      const re = compileExternalRegexFromInternal();
      expect(ext(re, "\0anything")).toBe(false);
    });
  });

  // ── Error handling ───────────────────────────────────────────────

  describe("error handling", () => {
    it("throws on regex with flags", () => {
      expect(() => compileExternalRegexFromInternal(/test/i)).toThrow(/flags/);
      expect(() => compileExternalRegexFromInternal(/test/g)).toThrow(/flags/);
      expect(() => compileExternalRegexFromInternal(/test/m)).toThrow(/flags/);
      expect(() => compileExternalRegexFromInternal([/ok/, /bad/gi])).toThrow(/flags/);
    });

    it("throws on relative path in internal", () => {
      expect(() => compileExternalRegexFromInternal("./local")).toThrow(/bare specifier/);
      expect(() => compileExternalRegexFromInternal("../parent")).toThrow(/bare specifier/);
    });

    it("throws on absolute path in internal", () => {
      expect(() => compileExternalRegexFromInternal("/absolute")).toThrow(/bare specifier/);
    });

    it("throws on virtual ID in internal", () => {
      expect(() => compileExternalRegexFromInternal("\0virtual")).toThrow(/bare specifier/);
    });
  });

  // ── Regex structure verification ─────────────────────────────────

  describe("regex structure", () => {
    it("default regex is compact", () => {
      const re = compileExternalRegexFromInternal();
      expect(re.source).toBe("^[^./\\0]");
    });

    it("single string internal uses negative lookahead", () => {
      const re = compileExternalRegexFromInternal("date-fns");
      expect(re.source).toContain("(?!");
      expect(re.source).toContain("date-fns");
    });

    it("multiple string internals share the (?:\\/|$) suffix", () => {
      const re = compileExternalRegexFromInternal(["a", "b", "c"]);
      // Should be: ^(?!(?:a|b|c)(?:\/|$))[^./\0]
      expect(re.source).toContain("(?:a|b|c)");
      expect(re.source).toContain("(?:\\/|$)");
    });

    it("user regexes are merged into a single alternation group", () => {
      const re = compileExternalRegexFromInternal([/^foo/, /^bar/]);
      expect(re.source).toContain("(?:^foo|^bar)");
    });

    it("single regex wraps source in non-capturing group", () => {
      const re = compileExternalRegexFromInternal(/^date-fns/);
      expect(re.source).toContain("(?:^date-fns)");
    });
  });

  // ── Deduplication ────────────────────────────────────────────────

  describe("deduplication", () => {
    it("duplicate strings produce the same regex as a single occurrence", () => {
      const reSingle = compileExternalRegexFromInternal("date-fns");
      const reDup = compileExternalRegexFromInternal(["date-fns", "date-fns", "date-fns"]);
      expect(reDup.source).toBe(reSingle.source);
    });

    it("duplicate regex sources are collapsed", () => {
      const reSingle = compileExternalRegexFromInternal(/^date-fns/);
      const reDup = compileExternalRegexFromInternal([/^date-fns/, /^date-fns/]);
      expect(reDup.source).toBe(reSingle.source);
    });

    it("mixed duplicates: string + regex with same effect still dedup separately", () => {
      // String "a" and regex /^a/ are different kinds — both kept.
      // But two copies of string "a" deduplicate.
      const re = compileExternalRegexFromInternal(["a", "a", /^a/, /^a/]);
      // Should have "a" once in the string alternation and "^a" once in the regex alternation
      const matches = re.source.match(/\ba\b/g) || [];
      // "a" appears in the string group and "^a" appears in the regex group — no duplicates
      expect(re.source).not.toContain("(?:a|a)");
      expect(re.source).not.toContain("(?:^a|^a)");
    });

    it("Record with duplicate keys (same key) only appears once", () => {
      // A Record can't have duplicate keys by definition, but this verifies
      // the path through Record + array deduplication.
      const re = compileExternalRegexFromInternal(["lodash", { lodash: true, react: true }]);
      // "lodash" should appear only once in the regex
      const source = re.source;
      const lodashMatches = source.match(/lodash/g) || [];
      expect(lodashMatches.length).toBe(1);
    });
  });
});

describe("escapeRegex", () => {
  it("escapes all special regex characters", () => {
    expect(escapeRegex("a.b")).toBe("a\\.b");
    expect(escapeRegex("a*b")).toBe("a\\*b");
    expect(escapeRegex("a+b")).toBe("a\\+b");
    expect(escapeRegex("a?b")).toBe("a\\?b");
    expect(escapeRegex("a^b")).toBe("a\\^b");
    expect(escapeRegex("a$b")).toBe("a\\$b");
    expect(escapeRegex("a{b}")).toBe("a\\{b\\}");
    expect(escapeRegex("a(b)")).toBe("a\\(b\\)");
    expect(escapeRegex("a|b")).toBe("a\\|b");
    expect(escapeRegex("a[b]")).toBe("a\\[b\\]");
    expect(escapeRegex("a\\b")).toBe("a\\\\b");
  });

  it("leaves regular characters untouched", () => {
    expect(escapeRegex("hello")).toBe("hello");
    expect(escapeRegex("date-fns")).toBe("date-fns");
    expect(escapeRegex("@scope/pkg")).toBe("@scope/pkg");
  });

  it("handles empty string", () => {
    expect(escapeRegex("")).toBe("");
  });
});
