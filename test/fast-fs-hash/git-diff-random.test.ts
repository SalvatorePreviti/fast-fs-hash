import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { diffArgs, GitCases } from "./_git-cases";
import { gitRecords, markUntracked, withoutText } from "./_git-diff-records";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-diff-random");

afterAll(() => cases.clean());

/** Random states of a repository whose core.bigFileThreshold is low, files around it, under attributes that convert,
 *  filter and tell binary: each state's counts, hunks and statuses asked of git and of GitRepository. As a probe it
 *  found three wrong binary verdicts of the reader of rare objects in minutes, where fixed rows had not. */
class RandomState {
  #seed: number;

  public constructor(seed: number) {
    this.#seed = seed >>> 0;
  }

  public below(n: number): number {
    this.#seed = (Math.imul(this.#seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((this.#seed / 4294967296) * n);
  }

  public pick<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!;
  }

  public may(percent: number): boolean {
    return this.below(100) < percent;
  }

  public line(): string {
    const words = ["alpha", "beta", "gamma", "delta", "Id", "$Id: x$", "é", "q"];
    return this.pick(words) + this.pick(["", " one", " two", " 3"]) + (this.may(15) ? "\r\n" : "\n");
  }

  /** A text of a size around the threshold, cut mid-line now and then, with a NUL now and then. */
  public text(): string {
    const size = this.pick([0, 20, 70, 95, 100, 101, 110, 130, 200]);
    let text = "";
    while (text.length < size) {
      text += this.line();
    }
    if (this.may(40)) {
      text = text.slice(0, size);
    }
    return this.may(8) && text.length > 5 ? `${text.slice(0, 4)}\0${text.slice(5)}` : text;
  }

  public edit(text: string): string {
    const swap = (t: string) => {
      if (t.length < 3) {
        return `${t}x`;
      }
      const i = this.below(t.length - 1);
      return t.slice(0, i) + (t[i] === "z" ? "y" : "z") + t.slice(i + 1);
    };
    const crlf = (t: string) => t.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
    const edits = [
      swap,
      swap,
      (t: string) => t + this.line(),
      (t: string) => this.line() + t,
      (t: string) => t.slice(0, t.length >> 1),
      crlf,
      (t: string) => crlf(swap(t.replaceAll("\r\n", "\n"))),
      () => this.text(),
      (t: string) => t + t,
    ];
    return this.pick(edits)(text);
  }
}

const ATTRIBUTES = [
  "* text",
  "* text=auto",
  "*.a -text",
  "*.a text eol=crlf",
  "*.b -diff",
  "*.b diff",
  "*.c binary",
  "*.a filter=up",
  "*.b filter=grow",
  "*.c ident",
  "* ident",
  "*.b diff=mine",
  "*.c diff=bin",
];
const ENDS = [".a", ".b", ".c", ""];
const NOW = 1600000000;

/** Makes a random state of a new repository and two copies of its index, `plain` and `intent`, for the test to add
 *  every file to `intent` with --intent-to-add and to lock both; the first commit's id, and the second's or null. */
function makeState(random: RandomState) {
  const dir = cases.init();
  const config = [
    ["core.bigFileThreshold", "100"],
    ["filter.up.clean", "tr a-z A-Z"],
    ["filter.grow.clean", "sed 's/^/xxxx/'"],
    ["diff.bin.binary", "true"],
    ["diff.mine.binary", "auto"],
    ["core.safecrlf", "false"],
  ];
  if (random.may(25)) {
    config.push(["core.autocrlf", random.pick(["true", "input"])]);
  }
  for (const [key, value] of config) {
    cases.git(dir, "config", key!, value!);
  }
  const names = Array.from(
    { length: 2 + random.below(5) },
    (_, i) => `${random.pick(["", "", "s/"])}f${i}${random.pick(ENDS)}`,
  );
  const link = (name: string) => {
    if (existsSync(join(dir, name))) {
      unlinkSync(join(dir, name));
    }
    symlinkSync("t/".repeat(random.pick([3, 49, 50, 51, 60])) + random.pick(["a", "b"]), join(dir, name));
  };
  const files: Record<string, string> = Object.fromEntries(names.map((name) => [name, random.text()]));
  if (random.may(60)) {
    files[".gitattributes"] =
      `${Array.from({ length: 1 + random.below(3) }, () => random.pick(ATTRIBUTES)).join("\n")}\n`;
  }
  cases.puts(dir, files);
  const first = cases.commit(dir);
  const change = () => {
    for (const name of names) {
      const path = join(dir, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat === undefined) {
        if (random.may(30)) {
          cases.puts(dir, { [name]: random.text() });
        }
        continue;
      }
      const what = random.below(12);
      if (stat.isSymbolicLink()) {
        if (random.may(50)) {
          unlinkSync(path);
          if (random.may(60)) {
            link(name);
          } else {
            cases.puts(dir, { [name]: random.text() });
          }
        }
        continue;
      }
      const old = readFileSync(path, "latin1");
      if (what < 4) {
        writeFileSync(path, random.edit(old), "latin1");
      } else if (what === 4) {
        unlinkSync(path);
      } else if (what === 5 || what === 6) {
        const to = join(dir, random.pick([`${name}x`, `m${name.replaceAll("/", "_")}`, `s/${name.split("/").pop()}`]));
        if (!existsSync(to)) {
          cases.puts(dir, { [to]: "" });
          renameSync(path, to);
          if (random.may(60)) {
            writeFileSync(to, random.edit(old), "latin1");
          }
        }
      } else if (what === 7) {
        chmodSync(path, 0o755);
        if (random.may(50)) {
          writeFileSync(path, random.edit(old), "latin1");
        }
      } else if (what === 8) {
        utimesSync(path, NOW + random.below(1000), NOW);
      } else if (what === 9) {
        unlinkSync(path);
        link(name);
      } else if (what === 10) {
        cases.puts(dir, {
          [`new${random.below(9)}${random.pick(ENDS)}`]: random.may(50) ? random.edit(old) : random.text(),
        });
      }
    }
  };
  change();
  cases.git(dir, "add", random.may(60) ? "-A" : "-u");
  let second: string | null = null;
  if (random.may(40)) {
    cases.git(dir, "commit", "-q", "--allow-empty", "-m", "2");
    second = cases.git(dir, "rev-parse", "HEAD");
  }
  if (random.may(75)) {
    change();
  }
  if (random.may(25)) {
    for (const name of names) {
      if (existsSync(join(dir, name)) && !lstatSync(join(dir, name)).isSymbolicLink()) {
        utimesSync(join(dir, name), NOW, NOW + 1);
      }
    }
  }
  const plain = join(dir, ".git/ix1");
  const intent = join(dir, ".git/ix2");
  const now = lstatSync(join(dir, ".git/index"));
  for (const copy of [plain, intent]) {
    copyFileSync(join(dir, ".git/index"), copy);
    utimesSync(copy, now.atimeMs / 1000, now.mtimeMs / 1000);
  }
  return { dir, plain, intent, first, second };
}

/** The hunks' heads of a patch. */
const heads = (patch: string) => (patch.match(/^@@ -\S+ \+\S+ @@/gm) ?? []).join("\n");

describe.skipIf(process.platform === "win32")("random states past a low core.bigFileThreshold", () => {
  it.for([
    ...Array.from({ length: 12 }, (_, i): [string, number] => ["100", i + 1]),
    // a value git refuses, once the state is made: git fails where it reads it, and only there
    ...Array.from({ length: 4 }, (_, i): [string, number] => ["k", i + 1]),
  ])(
    "answers as git past core.bigFileThreshold=%s in the state of seed %i",
    { timeout: 60_000 },
    async ([threshold, seed], context) => {
      context.skip(
        !gitIs(98) && ["100 9", "k 2"].includes(`${threshold} ${seed}`),
        "a converted file of another size: git 2.98",
      );
      const random = new RandomState(seed);
      const { dir, plain, intent, first, second } = makeState(random);
      cases.git(dir, "config", "core.bigFileThreshold", threshold);
      await cases.ask(dir, ["add", "-N", "."], { ...cases.env, GIT_INDEX_FILE: intent });
      // written anew: back to the time of the index GitRepository reads, which tells the racy files
      const indexed = lstatSync(plain);
      utimesSync(intent, indexed.atimeMs / 1000, indexed.mtimeMs / 1000);
      for (const index of [plain, intent]) {
        writeFileSync(`${index}.lock`, "");
      }
      const repository = cases.repository(dir);
      const env = (index: string) => ({ ...cases.env, GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" });
      const rows: Promise<[string, string | null, string | null]>[] = [];
      for (const untracked of ["no", "all"] as const) {
        const args = ["status", "--porcelain=v1", "-z", "--no-renames", `--untracked-files=${untracked}`];
        const ours = repository.changesSync({ untracked })?.toString("latin1") ?? null;
        rows.push(
          cases.ask(dir, args, env(plain)).then((git) => [args.join(" "), git?.toString("latin1") ?? null, ours]),
        );
      }
      const others = cases.ask(dir, ["ls-files", "-z", "--others", "--exclude-standard"], env(plain));
      const sides: [GitDiffOptions, string[], string][] = [
        [{}, ["HEAD"], plain],
        [{ untracked: seed % 2 === 0 || ["."] }, ["HEAD"], intent],
        [{ from: first }, [first], plain],
        [{ to: { index: true } }, ["--cached", "HEAD"], plain],
        [{ from: first, to: { index: true } }, ["--cached", first], plain],
        [{ from: { index: true } }, [], plain],
      ];
      if (second !== null) {
        sides.push([{ from: first, to: second }, [first, second], plain]);
      }
      for (const [options, sideArgs, index] of sides) {
        for (const renames of [false, true]) {
          const patch = { ...options, renames, format: "patch", context: 1 } as const;
          const patched = cases.ask(dir, diffArgs(patch), env(index)).then((git) => git?.toString("latin1") ?? null);
          rows.push(
            patched.then((git) => [
              diffArgs(patch).join(" "),
              git,
              repository.diffSync(patch)?.toString("latin1") ?? null,
            ]),
          );
          const { format: _patch, ...asked } = patch;
          const records = repository.diffRecordsSync(asked);
          for (const format of ["raw-numstat", "hunks"] as const) {
            const args = [
              "diff",
              "-z",
              "--no-abbrev",
              "--no-ext-diff",
              "--no-textconv",
              "--ignore-submodules=untracked",
              ...(renames ? ["-M", "-l0"] : ["--no-renames"]),
              ...(format === "hunks" ? ["-p", "-U0", "--inter-hunk-context=0", "--no-color"] : ["--raw", "--numstat"]),
              ...sideArgs,
              "--",
            ];
            const said = repository.diffSync({ ...options, renames, format })?.toString("latin1") ?? null;
            const ours = said !== null && format === "hunks" ? heads(said.replaceAll("\0", "\n")) : said;
            const answer = cases.ask(dir, args, env(index)).then((git) => git?.toString("latin1") ?? null);
            if (format === "raw-numstat") {
              rows.push(
                Promise.all([answer, patched, others]).then(([listed, text, names]) => {
                  const [raw = "", ...counts] = listed?.split(/(?<![^\0])(?=(?:\d+|-)\t)/) ?? [];
                  const failed = listed === null || text === null;
                  const told = failed ? null : withoutText(gitRecords(raw, counts.join(""), text));
                  const says = told !== null && options.untracked ? markUntracked(told, String(names)) : told;
                  return [`records of ${args.join(" ")}`, JSON.stringify(says), JSON.stringify(records)];
                }),
              );
            }
            rows.push(
              answer.then((text) => {
                return [args.join(" "), text !== null && format === "hunks" ? heads(text) : text, ours];
              }),
            );
          }
        }
      }
      const answers = await Promise.all(rows);
      const verdict = (git: string | null, ours: string | null) => (git === ours ? "as git" : { git, ours });
      expect(answers.map(([args, git, ours]) => [args, verdict(git, ours)])).toEqual(
        answers.map(([args]) => [args, "as git"]),
      );
    },
  );
});
