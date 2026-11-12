import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test } from "vite-plus/test";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DIST_TYPES = path.resolve(REPO_ROOT, "packages/vite-plugin-precooked/dist/index.d.ts");

/**
 * The package ships with `stripInternal`, which deletes every `@internal` member from the built
 * `.d.ts`. A public type built out of one — `StubHost` is a `Pick` of two handle fields — then names
 * a property that no longer exists, and the break is invisible here: source typechecks, the suite is
 * green, and only a consumer compiling against `dist` ever sees it.
 *
 * So compile a consumer, against the built declarations, the way a consumer does.
 */
let dir: string | undefined;

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

const typecheck = async (source: string): Promise<void> => {
  dir = await mkdtemp(path.join(tmpdir(), "precooked-types-"));
  const file = path.join(dir, "consumer.ts");
  await writeFile(file, source);
  try {
    await execFileAsync(
      process.execPath,
      [
        path.resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"),
        // The repo's own tsconfig is not this consumer's; naming files on the command line with one
        // present is an error unless we say so.
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--exactOptionalPropertyTypes",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        "--target",
        "es2023",
        "--skipLibCheck",
        file,
      ],
      { cwd: REPO_ROOT },
    );
  } catch (error) {
    // tsc reports on stdout, which execFile hides behind "Command failed".
    const { stdout } = error as { stdout?: string };
    throw new Error(`the built declarations do not compile:\n${stdout?.trim() || String(error)}`);
  }
};

describe("vite-plugin-precooked: the built declarations compile for a consumer", () => {
  test("every exported name resolves", async () => {
    await typecheck(`
      import type {
        PrecookedBundleConfig, PrecookedBundlesHandle, PrecookedRolldownOptions, PrecookedTarget,
        RolldownConfigure, SourceMapsOption, SubpathsOption, TransitivePackagesOption,
      } from ${JSON.stringify(DIST_TYPES)};
      export type Check = [
        PrecookedBundleConfig, PrecookedBundlesHandle, PrecookedRolldownOptions, PrecookedTarget,
        RolldownConfigure, SourceMapsOption, SubpathsOption, TransitivePackagesOption
      ];
    `);
  }, 60_000);

  test("precookedSetup accepts a handle", async () => {
    await typecheck(`
      import type { PrecookedBundlesHandle, StubHost } from ${JSON.stringify(DIST_TYPES)};
      declare const handle: PrecookedBundlesHandle;
      // The call precookedSetup makes. Regression: 'stripInternal' dropped the field StubHost picks,
      // so a handle stopped satisfying it — invisible in source, fatal for a consumer.
      export const host: StubHost = handle;
    `);
  }, 60_000);

  test("a rolldown override can spread `output` without a cast", async () => {
    await typecheck(`
      import type { PrecookedBundleConfig } from ${JSON.stringify(DIST_TYPES)};
      export const bundle: PrecookedBundleConfig = {
        name: "v",
        entries: { v: "/tmp/v.ts" },
        rolldown: (defaults) => ({
          ...defaults,
          output: { ...defaults.output, minifyInternalExports: false },
        }),
      };
    `);
  }, 60_000);
});

describe("vite-plugin-precooked: declarations exist to compile against", () => {
  test("the build emitted index.d.ts", async () => {
    // A clearer failure than tsc's "cannot find module" if `npm run build:ts` was skipped.
    const { existsSync } = await import("node:fs");
    expect(existsSync(DIST_TYPES)).toBe(true);
  });
});
