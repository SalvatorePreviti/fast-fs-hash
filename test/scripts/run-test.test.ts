import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it } from "vite-plus/test";

// scripts/run-test.js in a scratch folder linked to the repository's node_modules, on a test file whose name holds
// a space.
const ROOT = path.resolve(import.meta.dirname, "../..");
const TESTS = `import { test } from "vitest";
test("two words", () => {});
test("two", () => { throw new Error("ran"); });
test("fails here", () => { throw new Error("ran"); });
`;

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-run-test-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(path.join(ROOT, "scripts/run-test.js"), path.join(dir, "scripts/run-test.js"));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  fs.writeFileSync(path.join(dir, "vitest.config.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, "a b.test.mjs"), TESTS);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The exit status and each test's state, as the script's vitest ran `-t name` on "a b.test.mjs". */
function run(name: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const ran = spawnSync(
    process.execPath,
    ["scripts/run-test.js", "a b.test.mjs", "-t", name, "--reporter=json", "--outputFile=report.json"],
    {
      cwd: dir,
      env,
    },
  );
  const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")) as {
    testResults: { assertionResults: { title: string; status: string }[] }[];
  };
  const states = report.testResults.flatMap((file) => file.assertionResults.map((test) => [test.title, test.status]));
  return { status: ran.status, states: Object.fromEntries(states) };
}

it("passes each argument to vitest as given, a name with a space too, and gives back vitest's exit status", () => {
  expect(run("two words")).toEqual({
    status: 0,
    states: { "two words": "passed", two: "skipped", "fails here": "skipped" },
  });
  expect(run("fails here")).toEqual({
    status: 1,
    states: { "two words": "skipped", two: "skipped", "fails here": "failed" },
  });
});
