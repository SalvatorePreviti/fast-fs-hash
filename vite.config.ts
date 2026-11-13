import path from "node:path";

import { configDefaults, defineConfig } from "vite-plus";

import style from "./vite.style.js";

const root = import.meta.dirname;
const ffhSrc = (file: string) => path.resolve(root, "packages/fast-fs-hash/src", file);

/**
 * Both suites resolve package names to source, so there is no build step in the
 * dev loop and no chance of testing a stale dist. Must stay in sync with the
 * `paths` in test/tsconfig.json.
 */
const fastFsHashAlias = {
  "fast-fs-hash/file-hash-cache-format": ffhSrc("file-hash-cache-format.ts"),
  // Internal, not a package export — reached only by its own white-box tests.
  "fast-fs-hash/lease": ffhSrc("lease.ts"),
  "fast-fs-hash": ffhSrc("index.ts"),
};

const FFH = "test/fast-fs-hash";
const PRECOOKED = "test/vite-plugin-precooked";

// Both suites reach the native addon through the source alias above; the reaper removes the fixture roots of dead runs.
const globalSetup = [path.resolve(root, "test/_ensure-native.ts"), path.resolve(root, "test/_reap-tmp.ts")];

// Standalone npm projects that install the published package — never run here.
const smokeTests = [`${FFH}/smoke-test/**`, `${PRECOOKED}/smoke-test/**`];

// A fork reads these at its start, before `test.env` applies: prune-compile-cache.test.ts enables its own cache.
delete process.env.NODE_COMPILE_CACHE;
delete process.env.NODE_DISABLE_COMPILE_CACHE;

export default defineConfig({
  ...style,
  test: {
    watch: false,
    projects: [
      {
        resolve: { alias: fastFsHashAlias },
        test: {
          name: "fast-fs-hash",
          globalSetup,
          include: [`${FFH}/**/*.test.ts`],
          exclude: [...configDefaults.exclude, ...smokeTests],
          // A process per file, not a thread: the lease registry is deliberately process-global
          // across worker_threads, so under `threads` the size-bound tests — which must fill it
          // past its 4096 cap to prove the bound — evicted the live claims of whatever prune test
          // happened to be running beside them. Measured at no cost here (65 files, same 11s).
          // Cross-thread sharing is still covered: lease.test.ts spawns real Workers itself.
          pool: "forks",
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
        resolve: {
          extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"],
          alias: {
            // Before the bare key: vite matches a string alias as a `find/` prefix too, so the
            // package entry would otherwise swallow its own subpaths.
            "vite-plugin-precooked/fast-fs-hash": path.resolve(
              root,
              "packages/vite-plugin-precooked/src/fast-fs-hash.mjs",
            ),
            "vite-plugin-precooked": path.resolve(root, "packages/vite-plugin-precooked/src/index.ts"),
            ...fastFsHashAlias,
          },
        },
        test: {
          name: "vite-plugin-precooked",
          globalSetup,
          globals: true,
          include: [`${PRECOOKED}/*.test.ts`],
          // benchmark/, integration/ and browser/ have their own standalone
          // configs and are invoked directly, never through this one.
          exclude: [
            ...configDefaults.exclude,
            ...smokeTests,
            `${PRECOOKED}/benchmark/**`,
            `${PRECOOKED}/integration/**`,
            `${PRECOOKED}/browser/**`,
          ],
          // Disable CI detection so the cache is always enabled during tests.
          env: { CI: "" },
          benchmark: {
            include: [`${PRECOOKED}/benchmark/**/*.bench.ts`],
            exclude: [...configDefaults.exclude],
          },
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["packages/*/src/**"],
      exclude: ["**/*.test.ts", "**/*.config.ts", "**/setup-source-maps.mjs"],
      // Floor for the plugin only, ~2 points under its baseline so it bites on
      // regression. Bump upward as the suite grows; never downward without a
      // written reason in the commit message.
      thresholds: {
        "packages/vite-plugin-precooked/src/**": {
          lines: 85,
          functions: 84,
          branches: 72,
          statements: 86,
        },
      },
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
      // Test inputs: the plugin and its tests read them as written (import order, line numbers).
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
      // Test inputs: the plugin and its tests read them as written (import order, line numbers).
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
