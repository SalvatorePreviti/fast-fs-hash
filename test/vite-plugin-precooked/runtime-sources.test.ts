import fs, { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runnerImport } from "vite";
import { afterEach, describe, expect, test } from "vite-plus/test";

import { cacheDirFor } from "./_cache-dir.ts";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

interface Seen {
  kind: string;
  mean: number;
  area: number;
  count: number;
  order: string;
}

const BUILT: Seen = { kind: "square of shape", mean: 2, area: 9, count: 1, order: "base,square" };

/** A project whose package has an ES module, a CommonJS file, and an ES module exporting a `let`. */
function writeProject(name: string): { root: string; file: (f: string) => string } {
  const root = cacheDirFor(name);
  // Where node cannot find it from the consumer, as `runnerImport` externalizes what node resolves itself.
  const pkg = path.join(root, "packages", "node_modules", "@precooked-fixtures", "rs-pkg");
  mkdirSync(pkg, { recursive: true });
  const file = (f: string) => path.join(pkg, f);
  writeFileSync(
    file("package.json"),
    JSON.stringify({ name: "@precooked-fixtures/rs-pkg", type: "module", exports: { ".": "./index.mjs" } }),
  );
  writeFileSync(
    file("base.mjs"),
    'export const order = [];\norder.push("base");\nexport class Shape { kind() { return "shape"; } }\n',
  );
  writeFileSync(
    file("square.mjs"),
    'import { order, Shape } from "./base.mjs";\norder.push("square");\n' +
      "export class Square extends Shape { kind() { return `square of ${super.kind()}`; } }\n",
  );
  writeFileSync(file("legacy.cjs"), "module.exports = { mean: (xs) => xs.reduce((a, b) => a + b, 0) / xs.length };\n");
  writeFileSync(
    file("area.ts"),
    "enum Unit { Cm = 1 }\nexport type Side = number;\nexport const area = (side: Side): number => side * side * Unit.Cm;\n",
  );
  writeFileSync(file("counter.mjs"), "export let count = 0;\nexport function tick() { count += 1; }\n");
  writeFileSync(
    file("index.mjs"),
    'export { order } from "./base.mjs";\nexport * from "./square.mjs";\nexport { count, tick } from "./counter.mjs";\nexport { area } from "./area.ts";\n' +
      'import legacy from "./legacy.cjs";\nexport const mean = legacy.mean;\n',
  );
  writeFileSync(
    path.join(root, "consumer.mjs"),
    'import { area, count, mean, order, Square, tick } from "@precooked-fixtures/rs-pkg";\ntick();\n' +
      "export const result = { kind: new Square().kind(), mean: mean([1, 3]), area: area(3), count, order: order.join() };\n",
  );
  return { root, file };
}

const realRead = fs.readFileSync;
afterEach(() => {
  fs.readFileSync = realRead;
  delete process.env.PRECOOKED_RUNTIME_SOURCES;
});

/**
 * Builds the project's bundle with `runtimeSources` named, then serves `edits` through `fs.readFileSync` alone (as a
 * mutation tool serves a mutant from memory) and imports the consumer: what it sees, with the build already done.
 */
async function consumerSees(
  root: string,
  file: (f: string) => string,
  runtimeSources: readonly string[] | undefined,
  edits: Record<string, [string, string]>,
): Promise<Seen> {
  if (runtimeSources !== undefined) {
    process.env.PRECOOKED_RUNTIME_SOURCES = JSON.stringify(runtimeSources);
  }
  await using handle = definePrecookedBundles(
    [{ name: "rs", entries: { "@precooked-fixtures/rs-pkg": file("index.mjs") }, watch: false }],
    { cacheDir: path.join(root, "precooked-cache") },
  );
  await handle.resolve("rs", "node");
  fs.readFileSync = function readFileSync(this: unknown, target: fs.PathOrFileDescriptor, options?: unknown) {
    const out = realRead.call(this, target, options as never) as string | Buffer;
    const edit = edits[String(target)];
    if (edit === undefined) {
      return out;
    }
    const text = (typeof out === "string" ? out : out.toString("utf8")).replace(edit[0], edit[1]);
    return typeof out === "string" ? text : Buffer.from(text);
  } as typeof fs.readFileSync;
  const imported = await runnerImport<{ result: Seen }>(path.join(root, "consumer.mjs"), {
    configFile: false,
    plugins: [precooked({ handle })],
  });
  return imported.module.result;
}

describe("vite-plugin-precooked: PRECOOKED_RUNTIME_SOURCES", () => {
  test("a named file's text read when the artifact runs reaches the consumer, ES, CommonJS and TypeScript, in the bundle's order", async () => {
    const { root, file } = writeProject("runtime-sources-served");
    const seen = await consumerSees(root, file, [file("square.mjs"), file("legacy.cjs"), file("area.ts")], {
      [file("square.mjs")]: ["square of", "SQUARE OF"],
      [file("legacy.cjs")]: ["/ xs.length", "* 10"],
      [file("area.ts")]: ["side * side", "side * side * 2"],
    });

    expect(seen).toEqual({ ...BUILT, kind: "SQUARE OF shape", mean: 40, area: 18 });
  });

  test("without the option the build's text is what runs", async () => {
    const { root, file } = writeProject("runtime-sources-plain");
    const seen = await consumerSees(root, file, undefined, { [file("square.mjs")]: ["square of", "SQUARE OF"] });

    expect(seen).toEqual(BUILT);
  });

  test("a named file exporting a let runs the build's text", async () => {
    const { root, file } = writeProject("runtime-sources-let");
    const seen = await consumerSees(root, file, [file("counter.mjs")], {
      [file("counter.mjs")]: ["count += 1", "count += 5"],
    });

    expect(seen).toEqual(BUILT);
  });
});
