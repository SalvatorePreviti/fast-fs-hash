/** Trees of files of any mode, none of them on disk, for what git diff tells between two. */

import type { GitFixtures } from "./_git-fixtures";

type Content = string | Buffer;

/** Each file's text; of another mode, that and its text; of a submodule, that and its commit. */
export type Tree = Readonly<Record<string, Content | { readonly mode: string; readonly text: Content }>>;

export const link = (text: Content) => ({ mode: "120000", text });
export const program = (text: Content) => ({ mode: "100755", text });
export const submodule = (text: string) => ({ mode: "160000", text });

/** The ids of trees that hold these files, in one pack and none on disk. */
export function treesIn(cases: GitFixtures, dir: string, ...states: Tree[]): string[] {
  const rows = states.map((files) =>
    Object.entries(files).map(([name, file]) =>
      typeof file === "string" || Buffer.isBuffer(file) ? { name, mode: "100644", text: file } : { name, ...file },
    ),
  );
  const blobs = rows.flat().filter((file) => file.mode !== "160000");
  const ids = cases.blobs(dir, ["", ...blobs.map((file) => file.text)]).slice(1);
  const idOf = new Map(blobs.map((blob, i) => [blob, ids[i]]));
  return rows.map((row) => {
    const entries = row.map((file) =>
      file.mode === "160000"
        ? `160000 commit ${file.text.toString()}\t${file.name}\0`
        : `${file.mode} blob ${idOf.get(file)}\t${file.name}\0`,
    );
    return cases.gitIn(dir, entries.join(""), "mktree", "-z", "--missing");
  });
}

export const text = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");
export const indented = (n: number): string[] => Array.from({ length: n }, (_, i) => "  " + i);

/** `n` indented lines, those at `at` changed. */
export const changed = (n: number, ...at: number[]): string =>
  text(indented(n).map((line, i) => (at.includes(i) ? "  new" + i : line)));
