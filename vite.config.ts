import { mkdirSync } from "node:fs";
import path from "node:path";

import { configDefaults, defineConfig } from "vite-plus";

import { shareRows } from "./test/_share-rows.js";
import { chooseGit } from "./test/fast-fs-hash/_chosen-git";
import { TMP_ROOTS } from "./test/fast-fs-hash/_tmp-root";
import style from "./vite.style.js";

const root = import.meta.dirname;
const ffhSrc = (file: string) => path.resolve(root, "packages/fast-fs-hash/src", file);

/**
 * The suite resolves package names to source, so no TypeScript is built in the dev loop; only the processes some tests
 * start load the dist (_ensure-native.js). Must stay in sync with the `paths` in test/tsconfig.json.
 */
const fastFsHashAlias = {
  // Internal, not a package export — reached only by its own white-box tests.
  "fast-fs-hash/lease": ffhSrc("lease/lease.ts"),
  "fast-fs-hash": ffhSrc("index.ts"),
};

const FFH = "test/fast-fs-hash";

// The suite reaches the native addon through the source alias above; the reaper removes the fixture roots of dead runs.
const dropGitEnv = path.resolve(root, "test/_drop-git-env.ts");
const globalSetup = [
  dropGitEnv,
  ...["_ensure-native.js", "_reap-tmp.ts", "_say-git.ts"].map((name) => path.resolve(root, "test", name)),
];

// Standalone npm projects that install the published package — never run here.
const smokeTests = [`${FFH}/smoke-test/**`];

// A fork reads these at its start, before `test.env` applies: prune-compile-cache.test.ts enables its own cache.
delete process.env.NODE_COMPILE_CACHE;
delete process.env.NODE_DISABLE_COMPILE_CACHE;

// The temp folder of every test, bench, child process and git: what they make there stays out of Spotlight.
mkdirSync(TMP_ROOTS, { recursive: true });
for (const name of process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"]) {
  process.env[name] = TMP_ROOTS;
}

// Here too, before any fork: every test, bench and child process, and the library in them, finds git by PATH.
chooseGit(process.env);

export default defineConfig({
  ...style,
  test: {
    watch: false,
    projects: [
      {
        plugins: [shareRows()],
        resolve: { alias: fastFsHashAlias },
        test: {
          name: "fast-fs-hash",
          globalSetup,
          runner: path.resolve(root, "test/_rows-runner.ts"),
          include: [`${FFH}/**/*.test.ts`],
          exclude: [...configDefaults.exclude, ...smokeTests],
          // A process per file, or per share of a git file, not a thread: the lease registry is deliberately
          // process-global across worker_threads, so under `threads` the size-bound tests — which must fill it
          // past its 4096 cap to prove the bound — evicted the live claims of whatever prune test
          // happened to be running beside them. Measured at no cost here (65 files, same 11s).
          // Cross-thread sharing is still covered: lease.test.ts spawns real Workers itself.
          pool: "forks",
          // It only stops a hung test: above the 20 s a test gives its child process, as a busy machine runs one late.
          // On a busy machine a process takes up to a second, and a row comparing with git starts a hundred.
          testTimeout: process.platform === "win32" ? 300_000 : 120_000,
          hookTimeout: process.platform === "win32" ? 300_000 : 120_000,
          // Watchers read git's global config: the machine's own never reaches a test (both paths are absent).
          env: {
            GIT_CONFIG_GLOBAL: path.resolve(root, "test/fast-fs-hash/no-git-config"),
            XDG_CONFIG_HOME: path.resolve(root, "test/fast-fs-hash/no-xdg-config"),
            // Tests write fixtures and reopen at once; racy-clean.test.ts clears this to test the rule itself.
            FAST_FS_HASH_RACY_TICK_MS: "0",
          },
          // Explicit per project: without it vitest's default `**/*.bench.ts`
          // makes every benchmark run once under each project — doubled, slow,
          // and misattributed in the JSON the README generators read.
          benchmark: {
            include: [`${FFH}/bench/**/*.bench.ts`],
            exclude: [...configDefaults.exclude],
          },
        },
      },
      {
        // The repository's own scripts (scripts/), each in a scratch repository: no addon.
        test: {
          name: "scripts",
          globalSetup: [dropGitEnv],
          include: ["test/scripts/**/*.test.ts"],
          pool: "forks",
          testTimeout: process.platform === "win32" ? 300_000 : 120_000,
          hookTimeout: process.platform === "win32" ? 300_000 : 120_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["packages/*/src/**"],
      exclude: ["**/*.test.ts", "**/*.config.ts"],
    },
  },
  resolve: { tsconfigPaths: true },
  fmt: {
    ...style.fmt,
    ignorePatterns: [
      ...(style.fmt?.ignorePatterns ?? []),
      "**/dist",
      "**/coverage",
      "**/*.tsbuildinfo",
      "**/build",
      "**/npm",
      "**/deps",
      // Test inputs: the tests read them as written.
      "**/fixtures/**",
      "**/fixtures-*/**",
    ],
  },
  lint: {
    ...style.lint,
    ignorePatterns: [
      ...(style.lint?.ignorePatterns ?? []),
      "**/dist",
      "**/coverage",
      "**/*.tsbuildinfo",
      "**/build",
      "**/npm",
      "**/deps",
      // Test inputs: the tests read them as written.
      "**/fixtures/**",
      "**/fixtures-*/**",
    ],
    rules: {
      ...style.lint?.rules,
      "unicorn/prefer-math-min-max": "off",
      // `new Array(n)` preallocates a result filled by index: `Array.from({ length: n })` is slower.
      "unicorn/no-new-array": "off",
    },
  },
});
