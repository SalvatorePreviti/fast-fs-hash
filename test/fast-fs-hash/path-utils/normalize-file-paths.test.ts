import { FileHashCache, normalizeFilePaths, toRelativePath } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

/** The reference: `normalizeFilePaths` is pure JS and is what Windows still runs. */
function reference(root: string, files: readonly string[]): { kept: string[]; outside: string[] } {
  const outside: string[] = [];
  return { kept: normalizeFilePaths(root, files, outside), outside };
}

/**
 * The same job through `FileHashCache`, which on POSIX relativizes, sorts and
 * dedups in C++. Returns relative paths so the two can be compared directly.
 */
function viaCache(root: string, files: readonly string[]): { kept: string[]; outside: string[] } {
  const cache = new FileHashCache({ cachePath: "cache.fsh", rootPath: root, files });
  const base = cache.rootPath; // always ends with a separator
  // `files` is in the platform's spelling; the relative form uses `/` everywhere.
  const rel = (f: string) => (process.platform === "win32" ? f.replaceAll("\\", "/") : f);
  return {
    kept: (cache.files ?? []).map((f) => (f.startsWith(base) ? rel(f.slice(base.length)) : f)),
    outside: [...cache.filesOutsideRoot],
  };
}

/** Both implementations must agree, on every input, down to order. */
function expectAgree(root: string, files: readonly string[]): string[] {
  const js = reference(root, files);
  const native = viaCache(root, files);
  expect(native.kept).toEqual(js.kept);
  expect(native.outside).toEqual(js.outside);
  return native.kept;
}

describe("normalizeFilePaths", () => {
  //  - Basics

  it("relativizes, sorts and deduplicates", () => {
    expect(expectAgree("/proj", ["/proj/b.ts", "/proj/a.ts", "/proj/b.ts"])).toEqual(["a.ts", "b.ts"]);
  });

  it("keeps an already sorted set untouched", () => {
    expect(expectAgree("/proj", ["/proj/a.ts", "/proj/b.ts", "/proj/c.ts"])).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("returns nothing for an empty list", () => {
    expect(expectAgree("/proj", [])).toEqual([]);
  });

  it("drops empty strings, reporting them as outside the root", () => {
    const files = ["", "/proj/a.ts", ""];
    expect(expectAgree("/proj", files)).toEqual(["a.ts"]);
    expect(viaCache("/proj", files).outside).toEqual(["", ""]);
  });

  it("tolerates a root given with a trailing separator", () => {
    expect(expectAgree("/proj/", ["/proj/a.ts"])).toEqual(["a.ts"]);
  });

  it("handles the filesystem root", () => {
    expect(expectAgree("/", ["/a/b.ts", "/c.ts"])).toEqual(["a/b.ts", "c.ts"]);
  });

  //  - Paths outside the root

  it("reports a sibling directory as outside the root", () => {
    const files = ["/proj/a.ts", "/other/b.ts"];
    expect(expectAgree("/proj", files)).toEqual(["a.ts"]);
    expect(viaCache("/proj", files).outside).toEqual(["/other/b.ts"]);
  });

  it("does not mistake a prefix-sharing sibling for a child", () => {
    expect(expectAgree("/proj", ["/project/a.ts"])).toEqual([]);
  });

  it("reports the root itself as outside — it relativizes to nothing", () => {
    expect(expectAgree("/proj", ["/proj", "/proj/"])).toEqual([]);
  });

  //  - Dot segments. The first segment has no '/' in front of it, so a scan for
  //    "/." alone used to let `<root>/../secret` through as "../secret".

  it("rejects a parent traversal in the first segment", () => {
    const files = ["/proj/../secret.ts", "/proj/.."];
    expect(expectAgree("/proj", files)).toEqual([]);
    expect(viaCache("/proj", files).outside).toEqual(files);
  });

  it("rejects a parent traversal in a later segment", () => {
    expect(expectAgree("/proj", ["/proj/src/../../secret.ts"])).toEqual([]);
  });

  it("collapses a traversal that stays inside the root", () => {
    expect(expectAgree("/proj", ["/proj/src/sub/../a.ts"])).toEqual(["src/a.ts"]);
  });

  it("collapses a leading current-directory segment", () => {
    expect(expectAgree("/proj", ["/proj/./a.ts"])).toEqual(["a.ts"]);
  });

  it("collapses current-directory and empty segments anywhere", () => {
    expect(expectAgree("/proj", ["/proj/src/./a.ts", "/proj//src//b.ts"])).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("passes a trailing separator through — the caller named a directory", () => {
    expect(expectAgree("/proj", ["/proj/src/"])).toEqual(["src/"]);
  });

  it("keeps a trailing separator on a relative path and one with dot segments, as on a plain absolute one", () => {
    expect(expectAgree("/proj", ["src/", "/proj/./lib/", "a/../b/"])).toEqual(["b/", "lib/", "src/"]);
  });

  it("keeps dotfiles and dotted names, which are not dot segments", () => {
    expect(expectAgree("/proj", ["/proj/.env", "/proj/..a", "/proj/a..b/.x.ts"])).toEqual([
      "..a",
      ".env",
      "a..b/.x.ts",
    ]);
  });

  it("stops a traversal at the filesystem root instead of escaping it", () => {
    expect(expectAgree("/", ["/../../a.ts"])).toEqual(["a.ts"]);
  });

  //  - Relative inputs, resolved against the root

  it("resolves relative inputs against the root", () => {
    expect(expectAgree("/proj", ["src/a.ts", "./src/b.ts"])).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("rejects a relative input that climbs out of the root", () => {
    expect(expectAgree("/proj", ["../secret.ts"])).toEqual([]);
  });

  it("deduplicates across the relative and absolute spellings of one file", () => {
    expect(expectAgree("/proj", ["/proj/src/a.ts", "src/a.ts", "/proj/./src/a.ts"])).toEqual(["src/a.ts"]);
  });

  //  - Sort order

  it("orders non-ASCII names the way JS orders strings", () => {
    // Emoji are surrogate pairs in UTF-16, so they sort BELOW U+E000-U+FFFF —
    // the opposite of their UTF-8 byte order.
    const files = ["/proj/\u{1F600}.ts", "/proj/�.ts", "/proj/é.ts", "/proj/z.ts"];
    const kept = expectAgree("/proj", files);
    expect(kept).toEqual([...kept].sort());
  });

  it("orders a shared prefix before its extension", () => {
    expect(expectAgree("/proj", ["/proj/a/b.ts", "/proj/a.ts", "/proj/a/b/c.ts"])).toEqual([
      "a.ts",
      "a/b.ts",
      "a/b/c.ts",
    ]);
  });

  //  - Fuzz: the two implementations must not diverge on any shape

  it("drops an empty first segment instead of returning a rooted-looking path", () => {
    expect([expectAgree("/proj", ["/proj//b.ts"]), toRelativePath("/proj", "/proj//b.ts")]).toEqual([["b.ts"], "b.ts"]);
  });

  it("resolves a single path the same way through toRelativePath", () => {
    expect(toRelativePath("/proj", "/proj/src/a.ts")).toBe("src/a.ts");
    expect(toRelativePath("/proj", "/proj/./a.ts")).toBe("a.ts");
    // The dirty set feeds off this too — a traversal here would invalidate an
    // entry the cache does not own.
    expect(toRelativePath("/proj", "/proj/../secret.ts")).toBeNull();
    expect(toRelativePath("/proj", "/proj/..")).toBeNull();
  });

  it("agrees with the reference across generated path shapes", () => {
    // Deterministic LCG — a flaky fuzz seed would be worse than none.
    let seed = 0x2545f491;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const parts = ["src", "lib", ".", "..", "", "a.ts", "b", "é", "\u{1F600}", "..a", "x.y"];
    for (let round = 0; round < 200; round++) {
      const files: string[] = [];
      for (let i = 0, n = rand(12); i <= n; i++) {
        const segs: string[] = [];
        for (let j = 0, d = rand(4); j <= d; j++) {
          segs.push(parts[rand(parts.length)] as string);
        }
        files.push((rand(4) === 0 ? "" : "/proj/") + segs.join("/"));
      }
      expectAgree("/proj", files);
    }
  });
});
