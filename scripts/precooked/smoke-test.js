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
 *  5. `definePrecookedBundles([...]).resolve(name)` produces a real
 *     bundle on disk that imports cleanly under Node.
 *
 * Usage:
 *   node scripts/smoke-test.js               build first, then smoke
 *   node scripts/smoke-test.js --no-build    skip the build (assumes dist/ is current)
 *
 * Designed to catch regressions in `files`, `exports`, type stripping,
 * peer dep wiring, and the CJS/ESM dual-publish surface that the test
 * suite (vitest source-import path) doesn't exercise.
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const pkgDir = resolve(rootDir, "packages/vite-plugin-precooked");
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

try {
  // 1. Pack — npm pack writes the tarball into the cwd / --pack-destination.
  const tarballName = step("npm pack", () =>
    run(`npm pack --silent --pack-destination ${JSON.stringify(smokeDir)}`, { cwd: pkgDir })
  );
  const tarball = join(smokeDir, tarballName.trim());
  if (!existsSync(tarball)) {
    fail(`tarball not found at ${tarball}`);
  }

  // 2. Init a consumer + install the tarball + rolldown peer.
  writeFileSync(
    join(smokeDir, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }, null, 2)
  );
  step("npm install (tarball + rolldown peer)", () => {
    run(`npm install --no-audit --no-fund --silent ${JSON.stringify(tarball)} rolldown@^1.0.0`, { cwd: smokeDir });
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
      ].join("\n") + "\n"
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
      ].join("\n") + "\n"
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  // 5. End-to-end resolve(): write a tiny pkg, define a bundle, resolve,
  //    import the resulting `.mjs` file directly under Node.
  step("end-to-end definePrecookedBundles.resolve()", () => {
    const fixtureDir = join(smokeDir, "pkg");
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(
      join(fixtureDir, "package.json"),
      JSON.stringify({ name: "@smoke/pkg", type: "module", main: "./index.mjs" })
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
      ].join("\n") + "\n"
    );
    run(`node ${JSON.stringify(probe)}`, { cwd: smokeDir });
  });

  console.log(`OK (${ms(t0)})`);
} finally {
  rmSync(smokeDir, { recursive: true, force: true });
}
