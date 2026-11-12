/**
 * Smoke test for the published artifact.
 *
 * What it verifies (end-to-end, against the real dist):
 *  1. `npm pack` of `packages/vite-plugin-precooked` succeeds.
 *  2. The tarball installs cleanly in a fresh directory with rolldown
 *     as a peer dep.
 *  3. CommonJS `require("vite-plugin-precooked")` exposes
 *     `precooked` and `definePrecookedBundles` as functions.
 *  4. ESM `import` of the same names works.
 *  5. The `vite-plugin-precooked/fast-fs-hash` subpath re-export resolves,
 *     in both module systems, to the same instance the plugin uses.
 *  6. `definePrecookedBundles([...]).resolve(name)` produces a real
 *     bundle on disk that imports cleanly under Node.
 *
 * Everything is packed from THIS tree — the plugin, fast-fs-hash, and the
 * current platform's binary package — and installed together. Resolving the
 * `fast-fs-hash` dependency from the registry instead would test whatever
 * happens to be published rather than the code in front of you, and would
 * make the whole script unrunnable until a release lands. Whether the
 * declared range is installable from the registry is a separate question,
 * answered by `check-cross-deps`.
 *
 * Usage:
 *   node scripts/precooked/smoke-test.js               build first, then smoke
 *   node scripts/precooked/smoke-test.js --no-build    skip the build (assumes dist/ is current)
 *
 * Designed to catch regressions in `files`, `exports`, type stripping,
 * peer dep wiring, and the CJS/ESM dual-publish surface that the test
 * suite (vitest source-import path) doesn't exercise.
 */

import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { NPM_DIR, ROOT_DIR as rootDir } from "../lib/utils.js";

const pkgDir = resolve(rootDir, "packages/vite-plugin-precooked");
const ffhDir = resolve(rootDir, "packages/fast-fs-hash");
const skipBuild = process.argv.includes("--no-build");

const t0 = performance.now();
const ms = (start) => `${Math.round(performance.now() - start)}ms`;
const step = (label, fn) => {
  const s = performance.now();
  const result = fn();
  console.log(`  ${label} (${ms(s)})`);
  return result;
};

function run(cmd, opts = {}) {
  return execSync(cmd, { stdio: "pipe", encoding: "utf8", ...opts }).trim();
}

function fail(msg) {
  console.error(`SMOKE FAIL: ${msg}`);
  process.exit(1);
}

console.log("vite-plugin-precooked smoke test");

if (!skipBuild) {
  step("npm run build", () => execSync("npm run build", { cwd: rootDir, stdio: "inherit" }));
}

if (!existsSync(join(pkgDir, "dist/index.cjs"))) {
  fail("dist/index.cjs missing — run without --no-build first");
}

const smokeDir = mkdtempSync(join(tmpdir(), "precooked-smoke-"));
console.log(`  smoke dir: ${smokeDir}`);

/** `npm pack` `dir` into the smoke dir; returns the tarball path. */
function pack(dir, label) {
  const name = step(`npm pack ${label}`, () =>
    run(`npm pack --silent --pack-destination ${JSON.stringify(smokeDir)}`, { cwd: dir }),
  );
  const tarball = join(smokeDir, name.trim());
  if (!existsSync(tarball)) {
    fail(`tarball not found at ${tarball}`);
  }
  return tarball;
}

/**
 * Stage the platform binary package for THIS host, with the freshly built `.node` in it.
 * `npm/<platform>/` only carries metadata in a working tree — CI fills in the binary from the
 * build artifacts — so the file is copied out of the local build here.
 */
function packPlatformBinary() {
  const { platform, arch } = process;
  const suffix = platform === "win32" ? "-msvc" : platform === "linux" ? "-gnu" : "";
  const dirName = `fast-fs-hash-node-${platform}-${arch}${suffix}`;
  const src = resolve(NPM_DIR, dirName);
  if (!existsSync(src)) {
    fail(`no platform package for ${platform}-${arch} at ${src}`);
  }
  const binary = resolve(ffhDir, "build/Release/fast_fs_hash.node");
  if (!existsSync(binary)) {
    fail(`native binary missing at ${binary} — run \`npm run build:native\``);
  }
  const staged = join(smokeDir, "platform-pkg");
  mkdirSync(staged, { recursive: true });
  for (const file of readdirSync(src)) {
    copyFileSync(join(src, file), join(staged, file));
  }
  copyFileSync(binary, join(staged, "fast_fs_hash.node"));
  return pack(staged, "platform binary");
}

try {
  // 1. Pack everything this install needs, all from the current tree.
  const platformTarball = packPlatformBinary();
  const ffhTarball = pack(ffhDir, "fast-fs-hash");
  const tarball = pack(pkgDir, "vite-plugin-precooked");

  // 2. Init a consumer + install the tarballs + rolldown peer. The platform package goes in
  //    explicitly: it is an OPTIONAL dep of fast-fs-hash, so npm would silently skip the
  //    unpublished version and leave the native binding unloadable at runtime.
  writeFileSync(
    join(smokeDir, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }, null, 2),
  );
  step("npm install (tarballs + rolldown peer)", () => {
    const tarballs = [platformTarball, ffhTarball, tarball].map((t) => JSON.stringify(t)).join(" ");
    run(`npm install --no-audit --no-fund --silent ${tarballs} rolldown@^1.0.0`, { cwd: smokeDir });
  });

  // 3. CJS require shape — written to a file to avoid `node -e` quoting hell.
  step("CJS require shape", () => {
    const probe = join(smokeDir, "probe-cjs.cjs");
    writeFileSync(
      probe,
      [
        `const m = require("vite-plugin-precooked");`,
        `if (typeof m.precooked !== "function") { console.error("precooked missing"); process.exit(2); }`,
        `if (typeof m.definePrecookedBundles !== "function") { console.error("definePrecookedBundles missing"); process.exit(3); }`,
      ].join("\n") + "\n",
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  // 4. ESM import shape.
  step("ESM import shape", () => {
    const probe = join(smokeDir, "probe-esm.mjs");
    writeFileSync(
      probe,
      [
        `import * as m from "vite-plugin-precooked";`,
        `if (typeof m.precooked !== "function") { console.error("precooked missing"); process.exit(2); }`,
        `if (typeof m.definePrecookedBundles !== "function") { console.error("definePrecookedBundles missing"); process.exit(3); }`,
      ].join("\n") + "\n",
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  // 5. The fast-fs-hash subpath re-export, in both module systems. It must be the SAME instance
  //    the plugin itself uses: fast-fs-hash is a native addon with process-global state.
  step("fast-fs-hash subpath re-export", () => {
    const probe = join(smokeDir, "probe-subpath.mjs");
    writeFileSync(
      probe,
      [
        `import { createRequire } from "node:module";`,
        `import * as sub from "vite-plugin-precooked/fast-fs-hash";`,
        `import * as direct from "fast-fs-hash";`,
        `if (typeof sub.FileHashCache !== "function") { console.error("subpath: FileHashCache missing"); process.exit(5); }`,
        `if (sub.FileHashCache !== direct.FileHashCache) { console.error("subpath: not the same instance"); process.exit(6); }`,
        `const req = createRequire(import.meta.url);`,
        `const cjs = req("vite-plugin-precooked/fast-fs-hash");`,
        `if (cjs.FileHashCache !== direct.FileHashCache) { console.error("subpath: cjs half is a second instance"); process.exit(7); }`,
        // fast-fs-hash's two entry points share a chunk precisely so this holds. If the shared
        // chunk were ever duplicated instead, these would be two distinct classes and every
        // `instanceof` across the boundary would quietly start failing.
        `const sm = req("fast-fs-hash/source-map");`,
        `if (sm.SourceMap !== direct.SourceMap) { console.error("source-map subpath is a second SourceMap class"); process.exit(8); }`,
      ].join("\n") + "\n",
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  // 6. End-to-end resolve(): write a tiny pkg, define a bundle, resolve,
  //    import the resulting `.mjs` file directly under Node.
  step("end-to-end definePrecookedBundles.resolve()", () => {
    const fixtureDir = join(smokeDir, "pkg");
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(
      join(fixtureDir, "package.json"),
      JSON.stringify({ name: "@smoke/pkg", type: "module", main: "./index.mjs" }),
    );
    writeFileSync(join(fixtureDir, "index.mjs"), "export const value = 42;\n");

    const probe = join(smokeDir, "probe-e2e.mjs");
    writeFileSync(
      probe,
      [
        `import { definePrecookedBundles } from "vite-plugin-precooked";`,
        `import { pathToFileURL } from "node:url";`,
        `const h = definePrecookedBundles([{`,
        `  name: "smoke",`,
        `  entries: { "@smoke/pkg": ${JSON.stringify(join(fixtureDir, "index.mjs"))} },`,
        `  cache: false,`,
        `  watch: false,`,
        `}]);`,
        `try {`,
        `  const built = await h.resolve("smoke");`,
        `  const mod = await import(pathToFileURL(built.file).href);`,
        // The bundle is the merged module — we imported the package's bundle
        // file, not the proxy. The merged surface lifts named exports into
        // renamed slots, so check that *some* export exists rather than the
        // original name. The proxy that restores the original names is
        // generated by the vite plugin's load hook (exercised by vitest, not
        // by this raw-Node smoke test).
        `  const keys = Object.keys(mod);`,
        `  if (keys.length === 0) { console.error("smoke: built bundle has no exports"); process.exit(4); }`,
        `} finally {`,
        `  await h.dispose();`,
        `}`,
      ].join("\n") + "\n",
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  console.log(`OK (${ms(t0)})`);
} finally {
  rmSync(smokeDir, { recursive: true, force: true });
}
