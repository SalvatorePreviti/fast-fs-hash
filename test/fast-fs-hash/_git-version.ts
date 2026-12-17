import { execFileSync } from "node:child_process";

const [major, minor] = execFileSync("git", ["version"], { encoding: "utf8" }).match(/\d+/g)!.map(Number);

/** Whether the installed git is 2.`least` or later. */
export const gitIs = (least: number): boolean => major! > 2 || (major === 2 && minor! >= least);
