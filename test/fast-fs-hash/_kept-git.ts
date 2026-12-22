/** {@link Git} whose answers in a kept fixture are kept beside it, as GitCases keeps its own: see _kept.ts. */

import { existsSync, readFileSync } from "node:fs";

import { Git } from "./_git-history-repo";
import type { keeper } from "./_kept";
import type { Env, GitEnd } from "./_run-git";
import { askGitSync } from "./_run-git";

export class KeptGit extends Git {
  readonly #answers: ReturnType<typeof keeper>["answers"];

  public constructor(root: string, answers: ReturnType<typeof keeper>["answers"]) {
    super(root);
    this.#answers = answers;
  }

  /** How git ends, asked but once in a kept fixture or a copy asked in by keepAnswers; undefined elsewhere. */
  #end(cwd: string, args: readonly string[], env: Env, input?: string | Buffer): GitEnd | undefined {
    const answers = this.#answers(cwd);
    if (answers === undefined) {
      return undefined;
    }
    const own = [...new Set([...Object.keys(env), ...Object.keys(this.env)])]
      .filter((name) => env[name] !== this.env[name])
      .sort()
      .map((name) => {
        const value = env[name];
        // A file of this run, as a config, goes by its text
        return value?.startsWith(this.root) && existsSync(value)
          ? [name, readFileSync(value, "latin1")]
          : [name, value];
      });
    const key = answers.asKept(JSON.stringify([cwd, args, own, input?.toString("latin1")]));
    let end = answers.get(key);
    if (end === undefined) {
      end = askGitSync(cwd, args, { env, input });
      answers.set(key, end);
    }
    return end;
  }

  /** In a kept fixture for what only reads. */
  public override run(cwd: string, args: readonly string[], input?: string | Buffer, env = this.env): Buffer {
    const end = this.#end(cwd, args, env, input);
    if (end === undefined) {
      return super.run(cwd, args, input, env);
    }
    if (end.code !== 0) {
      throw new Error(`git ${args.join(" ")} in ${cwd}: exit ${end.code}: ${end.said}`);
    }
    return end.out;
  }

  public override ask(cwd: string, args: readonly string[], env = this.env): string | null {
    const end = this.#end(cwd, args, env);
    if (end === undefined) {
      return super.ask(cwd, args, env);
    }
    return end.code === 0 || end.code === 1 ? end.out.toString("latin1") : null;
  }
}
