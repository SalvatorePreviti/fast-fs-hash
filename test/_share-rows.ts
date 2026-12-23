import { availableParallelism } from "node:os";

import type { TestProject, Vite, VitestPluginContext } from "vite-plus/test/node";

type GlobTestFiles = TestProject["globTestFiles"];

/** The end of the name a share of a file's rows is listed by: which, and of how many. */
export const SHARE = /\?rows=(\d+)of(\d+)$/;

/** The processes the rows of a {@link SHARED} test file are shared among: they wait for git, for the disk and for its
 *  events, one after another. */
const SHARES = Math.min(8, availableParallelism());

const SHARED = /\/(git-[^/]*|watcher-(git-[^/]*|flush|ignore|presence))\.test\.ts$/;

/** Lists each {@link SHARED} test file once a share, as `<file>?rows=<share>of<shares>`, whose rows _rows-runner.ts
 *  keeps. Not in a sequencer: a tool running Vitest through its API is given the modules as they run. */
export function shareRows(): Vite.Plugin & { configureVitest(context: VitestPluginContext): void } {
  return {
    name: "share-rows",
    configureVitest(context) {
      const project = context.project;
      const globTestFiles = project.globTestFiles.bind(project);
      project.globTestFiles = (filters) => {
        // By the file's own name: a row asked for by its line, an editor's run, and a file watched.
        const config = project.vitest.config;
        return listShares(globTestFiles, config.includeTaskLocation === true || config.watch)(filters);
      };
    },
  };
}

/** `globTestFiles`, the {@link SHARED} test files among its answer in shares unless `whole`; a filter may name a
 *  share. */
export function listShares(globTestFiles: GlobTestFiles, whole: boolean): GlobTestFiles {
  return async (filters = []) => {
    const asked = filters.map((filter) => {
      const share = SHARE.exec(filter);
      const end = share !== null && Number(share[1]) < Number(share[2]) ? share.index : filter.length;
      return { path: filter.slice(0, end), share: filter.slice(end) };
    });
    if (whole) {
      return globTestFiles(asked.map((filter) => filter.path));
    }
    const plain = asked.filter((filter) => filter.share === "").map((filter) => filter.path);
    const found =
      plain.length > 0 || asked.length === 0 ? await globTestFiles(plain) : { testFiles: [], typecheckTestFiles: [] };
    const listed = found.testFiles.flatMap((file) =>
      SHARED.test(file) ? Array.from({ length: SHARES }, (_, share) => `${file}?rows=${share}of${SHARES}`) : [file],
    );
    for (const filter of asked) {
      if (filter.share !== "") {
        const named = await globTestFiles([filter.path]);
        listed.push(...named.testFiles.map((file) => file + filter.share));
      }
    }
    return { ...found, testFiles: [...new Set(listed)] };
  };
}
