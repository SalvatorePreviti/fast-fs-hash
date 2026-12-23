import { GIT_SAID, gitProgram, runGit } from "./_run-git";

const [program, said] = process.env[GIT_SAID]?.split("\n") ?? [];

/** What the installed git says it is: asked once a run, of the program that run's processes find. */
export const GIT_VERSION = program === gitProgram() && said ? said : runGit(".", ["version"]).toString().trim();

const [major, minor] = GIT_VERSION.match(/\d+/g)!.map(Number);

/** Whether the installed git is 2.`least` or later. */
export const gitIs = (least: number): boolean => major! > 2 || (major === 2 && minor! >= least);
