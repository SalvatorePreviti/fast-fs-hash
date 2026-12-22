/** A repository that changes under one GitRepository, by what git made of a kept one. */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Makes the folder `dir`, a copy of a kept fixture, what `state` is, a later state of that: the files that differ
 *  alone, each put there by a rename as git puts its own. Its index then holds the stats of the files in `state`. */
export function become(dir: string, state: string): void {
  for (const name of readdirSync(dir)) {
    if (!existsSync(`${state}/${name}`)) {
      rmSync(`${dir}/${name}`, { recursive: true });
    }
  }
  for (const entry of readdirSync(state, { withFileTypes: true })) {
    const [from, to] = [`${state}/${entry.name}`, `${dir}/${entry.name}`];
    if (entry.isDirectory()) {
      mkdirSync(to, { recursive: true });
      become(to, from);
      continue;
    }
    const bytes = readFileSync(from);
    if (!existsSync(to) || !readFileSync(to).equals(bytes)) {
      writeFileSync(`${to}.lock`, bytes);
      renameSync(`${to}.lock`, to);
    }
  }
}
