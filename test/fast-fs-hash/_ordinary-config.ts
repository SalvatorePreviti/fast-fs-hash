import { mkdirSync, writeFileSync } from "node:fs";

/** Makes in `folder` a global git config as people have one, and gives its path (GIT_CONFIG_GLOBAL): none of what it
 *  sets changes an answer for files with LF ends, so none may cost a call its answer. */
export function ordinaryConfig(folder: string): string {
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/ignore`, "*.swp\n");
  writeFileSync(`${folder}/attributes`, "*.bin binary\n");
  writeFileSync(
    `${folder}/config`,
    `[user]
  name = a
  email = a@b.c
[init]
  defaultBranch = main
[core]
  untrackedCache = true
  preloadIndex = true
  autocrlf = input
  excludesFile = ${folder}/ignore
  attributesFile = ${folder}/attributes
  pager = less
[index]
  threads = 4
  skipHash = true
[feature]
  experimental = true
[gc]
  auto = 0
[fetch]
  prune = true
  writeCommitGraph = true
[pull]
  rebase = true
[push]
  autoSetupRemote = true
[merge]
  conflictStyle = zdiff3
[rerere]
  enabled = true
[commit]
  gpgSign = true
[gpg]
  format = ssh
[credential "https://example.org"]
  helper = store
[url "git@example.org:"]
  insteadOf = https://example.org/
[filter "lfs"]
  clean = git-lfs clean -- %f
  smudge = git-lfs smudge -- %f
  process = git-lfs filter-process
  required = true
`,
  );
  return `${folder}/config`;
}
