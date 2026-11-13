/**
 * The runtime's `"all-external"` remap, as a thrown error's stack shows it. The install is process-wide and permanent,
 * so the stacks are taken in one child process.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { encode } from "@jridgewell/sourcemap-codec";
import { afterAll, expect, test } from "vite-plus/test";

import { tmpRoot } from "../fast-fs-hash/_tmp-root";

const ROOT = tmpRoot(join(import.meta.dirname, "..", "fast-fs-hash"), "precooked-remap-all");
const RUNTIME = pathToFileURL(
  resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs"),
).href;

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A generated file whose line 2 maps to line 100 of `source`, with its sibling `.map`. */
function generated(name: string, code: string, source: string): string {
  const file = join(ROOT, "dist", name);
  writeFileSync(file, code);
  writeFileSync(
    `${file}.map`,
    JSON.stringify({ version: 3, sources: [source], names: [], mappings: encode([[], [[0, 0, 99, 0]]]) }),
  );
  return file;
}

test("all-external remaps a file node loaded, never one a runner evaluated under its own path", () => {
  mkdirSync(join(ROOT, "dist"), { recursive: true });
  const evaluated = generated(
    "evaluated.js",
    "// transformed by the runner\nthrow new Error('evaluated');\n",
    "../src/evaluated.ts",
  );
  const required = generated("required.cjs", "// loaded by node\nthrow new Error('required');\n", "../src/required.ts");
  const loaded = generated(
    "loaded.cjs",
    "// loaded by node\nexports.boom = () => { throw new Error('later'); };\n",
    "../src/loaded.ts",
  );
  const script = `
    import vm from "node:vm";
    import { createRequire } from "node:module";
    const { installPrecookedSourceMaps } = await import(${JSON.stringify(RUNTIME)});
    installPrecookedSourceMaps(true);
    const frame = (fn) => { try { fn(); } catch (e) { return e.stack.split("\\n").find((l) => l.includes(" at ")).trim(); } };
    const req = createRequire(import.meta.url);
    console.log(JSON.stringify([
      frame(() => vm.runInThisContext("\\nthrow new Error('evaluated');\\n", { filename: ${JSON.stringify(evaluated)} })),
      frame(() => req(${JSON.stringify(required)})),
      frame(() => req(${JSON.stringify(loaded)}).boom()),
    ]));
  `;
  const [fromRunner, atLoad, later] = JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }),
  ) as string[];
  expect([
    fromRunner.endsWith("dist/evaluated.js:2:7)") || fromRunner.endsWith("dist/evaluated.js:2:7"),
    atLoad.includes("src/required.ts:100:1"),
    later.includes("src/loaded.ts:100:"),
  ]).toEqual([true, true, true]);
});
