import { askGitSync, GIT, GIT_SAID, gitProgram } from "./fast-fs-hash/_run-git";

/** Asks git once for the processes of the run, and says at its end, beside the failures, which git the rows met. */
export default function setup(): () => void {
  let version: string;
  try {
    version = askGitSync(".", ["version"]).out.toString().trim();
    process.env[GIT_SAID] = `${gitProgram()}\n${version}`;
  } catch (e) {
    version = String(e); // no git: the rows that need none ran
  }
  return () => console.error(`Compared with ${version} (${GIT})`);
}
