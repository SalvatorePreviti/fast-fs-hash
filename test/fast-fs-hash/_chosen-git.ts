/** Which git the tests compare with: the program FFH_GIT names, else the first on PATH. */

import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, dirname, resolve } from "node:path";

export function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Puts the folder of the git `env` names in FFH_GIT first on its PATH: there the tests, what they start and the
 *  library all look for git. Throws where that is no program named git. */
export function chooseGit(env: NodeJS.ProcessEnv): void {
  if (!env["FFH_GIT"]) {
    return;
  }
  const git = resolve(env["FFH_GIT"]);
  if (!/^git(\.exe)?$/.test(basename(git)) || !isProgram(git)) {
    throw new Error(`FFH_GIT names no program called git: ${env["FFH_GIT"]}`);
  }
  env["PATH"] = `${dirname(git)}${delimiter}${env["PATH"] ?? ""}`;
  delete env["GIT_EXEC_PATH"]; // another git's helpers
}
