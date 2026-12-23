import { askGitSync, GIT, GIT_SAID, gitProgram } from "./fast-fs-hash/_run-git";

/** Takes the GIT_* of the terminal or the hook that started the run from its processes, so that no test hangs on them:
 *  vite.config.ts gives them their own. Asks git once for them all, and says at the end, beside the failures, which git
 *  the rows met. */
export default function setup(): () => void {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("GIT_"))) {
    delete process.env[name];
  }
  let version: string;
  try {
    version = askGitSync(".", ["version"]).out.toString().trim();
    process.env[GIT_SAID] = `${gitProgram()}\n${version}`;
  } catch (e) {
    version = String(e); // no git: the rows that need none ran
  }
  return () => console.error(`Compared with ${version} (${GIT})`);
}
