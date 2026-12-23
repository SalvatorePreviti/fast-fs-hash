import { askGitSync, GIT } from "./fast-fs-hash/_run-git";

/** Says at the end of a run, beside its failures, which git its rows met. */
export default function setup(): () => void {
  return () => {
    let version: string;
    try {
      version = askGitSync(".", ["version"]).out.toString().trim();
    } catch (e) {
      version = String(e); // no git: the rows that need none ran
    }
    console.error(`Compared with ${version} (${GIT})`);
  };
}
