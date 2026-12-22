import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, onDisk } from "./_git-cases";

const cases = new GitCases("git-cases-closed");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** What lists a change each in its way, and the one that reads the files. */
const LISTS = (["raw", "name-status", "numstat", "hunks", "patch"] as const).map((format) => ({ format }));

const CLOSED = ["t", "shut", "ig", "u/shut", "nest", "p"];

/** Names in those folders: files, folders and neither, with a `/` and without, alone, together and beside others. */
const BELOW: readonly (readonly string[])[] = [
  ...["shut/q", "shut/in", "shut/in/z", "shut/none", "ig/q", "ig/in", "ig/in/z", "t/left", "t/kept", "nest/f"].flatMap(
    (name) => [[name], [`${name}/`]],
  ),
  ["u/shut/z", "u/v"],
  ["shut/q", "shut/in"],
  ["shut/in/", "shut/in/z"],
  ["shut/in/z", "top/"],
  ["u/shut", "u/shut/z"],
  ["ig/q", "new"],
];

describe.each(FORMATS)("GitRepository in folders the user may not look in, %s", (_name, init) => {
  /** Each row closes the folders of both and opens them again: of a copy, in this run's own folder, which the next run
   *  opens where this one was stopped. */
  let dir: string;
  let linked: string;

  beforeAll(() => {
    const kept = cases.shared(`closable ${init.join(" ")}`, () => {
      const dir = closable();
      const linked = `${dir}-l`;
      cases.git(dir, "worktree", "add", "-q", "--detach", linked);
      cases.puts(linked, { "shut/q": "", "ig/q": "", "u/shut/z": "", "nest/f": "", "t/kept": "2\n" });
      return { dir, linked };
    });
    ({ dir, linked } = cases.copied(kept));
    cases.git(linked, "update-index", "-q", "--refresh", "--split-index"); // the stats of the copy's files
  });

  /** Entries of every kind in `t`, names not in the index in and beside the folders of CLOSED. */
  function closable(): string {
    const inner = cases.repo({ f: "1\n" }, ...init);
    const made = cases.init(...init);
    cases.puts(made, { ".gitignore": "ig/\n*.o\n", top: "1\n", "t/both": "1\n", "t/staged": "1\n", "t/out": "1\n" });
    cases.puts(made, { "t/kept": "1\n", "t/changed": "1\n", "t/gone": "1\n", "p/k": "1\n", "p/in/k": "1\n" });
    renameSync(inner, `${made}/t/sub`);
    cases.commit(made);
    cases.puts(made, {
      "t/changed": "other\n",
      "t/staged": "2\n",
      "t/added": "1\n",
      "t/meant": "1\n",
      "t/left": "1\n",
    });
    unlinkSync(`${made}/t/gone`);
    cases.git(made, "add", "t/staged", "t/added");
    cases.git(made, "add", "--intent-to-add", "t/meant");
    cases.git(made, "rm", "-q", "--cached", "t/out");
    const ids = ["o", "a", "b"].map((text) => cases.blob(made, text));
    const zero = ids[0]!.replaceAll(/./g, "0");
    const stages = ids.map((id, i) => `100644 ${id} ${i + 1}\tt/both\n`).join("");
    cases.gitIn(made, `0 ${zero}\tt/both\n${stages}`, "update-index", "--index-info");
    cases.puts(made, { "shut/q": "", "shut/q.o": "", "shut/in/z": "", "ig/q": "", "ig/in/z": "" });
    cases.puts(made, { "u/shut/z": "", "u/v": "", "p/in/new": "", new: "", moved: "a" });
    cases.git(made, "add", "--intent-to-add", "moved"); // as our side of t/both
    cases.git(made, "init", "-q", "nest");
    cases.puts(made, { "nest/f": "" });
    return made;
  }

  /** `closed`: a mode, or an entry of macOS' access control lists. */
  async function expectClosed(root: string, closed: number | string): Promise<void> {
    const paths = CLOSED.map((name) => `${root}/${name}`);
    const modes = (to: number) => paths.forEach((path) => chmodSync(path, to));
    const namesAlone = closed === 0o444 || closed === "everyone deny search";
    if (typeof closed === "number") {
      modes(closed);
    } else {
      execFileSync("/bin/chmod", ["+a", closed, ...paths]);
    }
    try {
      const sets = [undefined, ["shut"], ["u"], ["t"], ["t/kept"], ["nest"], ["shut/q"], ["u/shut/z"]];
      // git add fails where it sees but a file's name
      const forms = [...LISTS, { renames: true }, ...(namesAlone ? [] : [{ untracked: true }])];
      await cases.keepAnswers(() =>
        Promise.all(
          sets.flatMap((folders) => [
            cases.expectUntracked(root, folders),
            cases.expectChanges(root, folders),
            cases.expectChanges(root, folders, { renames: true }),
            cases.expectTracked(root, { folders }),
            cases.expectForms(root, { folders }, forms),
          ]),
        ),
      );
      const config = `${dir}/.git/config`;
      const text = readFileSync(config);
      appendFileSync(config, "[status]\n\trenames = copies\n");
      try {
        await cases.keepAnswers(() => cases.expectChanges(root, undefined, { renames: true }));
      } finally {
        writeFileSync(config, text);
      }
      await cases.keepAnswers(async () => {
        await Promise.all(
          BELOW.map(async (folders) => {
            await cases.expectUntracked(root, folders);
            await cases.expectChanges(root, folders);
          }),
        );
        const repository = cases.repository(root);
        expect(await repository.untracked()).toEqual(repository.untrackedSync());
        expect(await repository.changes()).toEqual(repository.changesSync());
        expect(await repository.diff()).toEqual(repository.diffSync());
        await cases.expectIgnored(root, ["shut/q", "shut/q.o", "ig/q", "t/kept", "nest/f", "nest/f.o"]);
        if (!namesAlone) {
          const names = ["shut/q", "shut/in/z", "u/shut/z", "ig/q", "u/v", "new"];
          const listed = names.map((name) => cases.git(root, "ls-files", "--others", "-z", "--", name) === `${name}\0`);
          expect(repository.statusSync(names.map((name) => `${root}/${name}`))).toEqual(
            listed.map((is, i) => (is ? "untracked" : onDisk(`${root}/${names[i]}`))),
          );
        }
      });
    } finally {
      if (typeof closed === "string") {
        execFileSync("/bin/chmod", ["-N", ...paths]);
      }
      modes(0o755);
    }
  }

  it.skipIf(isWindows || process.getuid?.() === 0).each([
    ["it may not enter", 0],
    ["it may list alone", 0o444],
    ["it may enter alone", 0o111],
    ...(process.platform === "darwin"
      ? ([
          ["an access control list denies it to list", "everyone deny list"],
          ["an access control list denies it to enter", "everyone deny search"],
        ] as const)
      : []),
  ] as const)("passes over one %s as git does", async (_title, closed) => {
    await expectClosed(dir, closed);
    await expectClosed(linked, closed);
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("status() says unknown there, and the rest as ever", () => {
    chmodSync(`${dir}/t`, 0);
    try {
      const names = ["t/kept", "t/changed", "t/gone", "t/sub", "t/left", "top", "new"];
      const states = cases.repository(dir).statusSync(names.map((name) => `${dir}/${name}`));
      expect(states).toEqual([...names.slice(0, 5).map(() => "unknown"), "clean", "untracked"]);
    } finally {
      chmodSync(`${dir}/t`, 0o755);
    }
  });
});
