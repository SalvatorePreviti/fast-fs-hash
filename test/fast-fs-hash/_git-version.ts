import { runGit } from "./_run-git";

const [major, minor] = runGit(".", ["version"]).toString().match(/\d+/g)!.map(Number);

/** Whether the installed git is 2.`least` or later. */
export const gitIs = (least: number): boolean => major! > 2 || (major === 2 && minor! >= least);
