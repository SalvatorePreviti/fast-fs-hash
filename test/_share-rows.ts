import { availableParallelism } from "node:os";

import type { Vite, VitestPluginContext } from "vite-plus/test/node";

/** The processes the rows of a git test file are shared among: they wait for git and the disk, one after another. */
const SHARES = Math.min(8, availableParallelism());

const SHARED = /\/git-[^/]*\.test\.ts$/;

/** Lists a git test file once a share, as `<file>?rows=<share>of<shares>`, whose rows _rows-runner.ts keeps. Not in a
 *  sequencer: a tool running Vitest through its API is given the modules as they run. */
export function shareRows(): Vite.Plugin & { configureVitest(context: VitestPluginContext): void } {
  return {
    name: "share-rows",
    configureVitest(context) {
      const project = context.project;
      const globTestFiles = project.globTestFiles.bind(project);
      project.globTestFiles = async (filters) => {
        const found = await globTestFiles(filters);
        if (project.vitest.config.includeTaskLocation === true) {
          return found; // a row asked for by its line, or an editor's: by the file's own name
        }
        const testFiles = found.testFiles.flatMap((file) =>
          SHARED.test(file) ? Array.from({ length: SHARES }, (_, share) => `${file}?rows=${share}of${SHARES}`) : [file],
        );
        return { ...found, testFiles };
      };
    },
  };
}
