import { runGit } from "./_run-git";

/** What the installed git says it is. */
export const GIT_VERSION = runGit(".", ["version"]).toString();

const [major, minor] = GIT_VERSION.match(/\d+/g)!.map(Number);

/** Whether the installed git is 2.`least` or later. */
export const gitIs = (least: number): boolean => major! > 2 || (major === 2 && minor! >= least);
