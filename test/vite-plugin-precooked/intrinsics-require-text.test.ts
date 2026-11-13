import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/require-in-text/index.cjs");
const consumer = path.resolve(import.meta.dirname, "fixtures/require-in-text-consumer.mjs");

interface RequireInText {
  sameViaComment: boolean;
  sameViaString: boolean;
  sameViaMixed: boolean;
  computedValue: string;
  computedAfterReturnValue: string;
  computedTemplateValue: string;
  nestedBindingValue: string;
  nestedForms: {
    forms: string[];
    computed: string;
    inFunction: string;
    inArgument: string;
    inMemberKey: string;
    shorthand: string;
  };
}

async function loadFixture<T = RequireInText>(file = entry): Promise<T> {
  const imported = await runnerImport<{ result: T }>(consumer, {
    configFile: false,
    plugins: [
      precooked({
        bundles: [{ name: "text", entries: { "@precooked-fixtures/require-in-text": file }, cache: false }],
      }),
    ],
  });
  return imported.module.result;
}

const fixtureFile = (name: string): string => path.resolve(import.meta.dirname, "fixtures/require-in-text", name);

describe("vite-plugin-precooked: a module's free `require` in a bundled file", () => {
  test("a literal require stays bundled beside require() in a comment or string, or a computed require", async () => {
    const result = await loadFixture();
    expect({ comment: result.sameViaComment, string: result.sameViaString, computed: result.sameViaMixed }).toEqual({
      comment: true,
      string: true,
      computed: true,
    });
  });

  test("a computed require resolves against its own file beside a comment reading `require = …`", async () => {
    const result = await loadFixture();
    expect(result.computedValue).toBe("from-dep");
  });

  test("a require of a template with expressions resolves against its own file", async () => {
    const result = await loadFixture();
    expect(result.computedTemplateValue).toBe("from-dep");
  });

  test("a computed require resolves against its own file when a nested function binds its own require", async () => {
    const result = await loadFixture();
    expect(result.nestedBindingValue).toBe("from-dep");
  });

  test("a require a nested scope binds stays that binding, beside a computed require of the module's own", async () => {
    const result = await loadFixture();
    expect(result.nestedForms).toEqual({
      forms: [
        "local:x",
        "local:x",
        "local:1",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
        "local:x",
      ],
      computed: "from-dep",
      inFunction: "from-dep",
      inArgument: "from-dep",
      inMemberKey: "found",
      shorthand: "from-dep",
    });
  });

  test("a computed require resolves against its own file in a CommonJS file with a top-level return", async () => {
    const result = await loadFixture();
    expect(result.computedAfterReturnValue).toBe("from-dep");
  });

  test("a module-scope var require inside a block stays the file's own", async () => {
    expect(await loadFixture(fixtureFile("top-var.cjs"))).toEqual({ value: "own:./own-only", computed: "own:x" });
  });

  test("an export named require keeps its name", async () => {
    expect(await loadFixture(fixtureFile("export-all-entry.mjs"))).toEqual({
      names: ["require", "value"],
      value: "from-dep",
    });
  });

  test("a computed call to a reassigned require calls the reassigned value", async () => {
    expect(await loadFixture(fixtureFile("reassigned.cjs"))).toEqual({ value: "from-dep" });
  });

  test("require as a label, a class expression's name, a static block's var, a shorthand and a value", async () => {
    expect(await loadFixture(fixtureFile("name-forms.cjs"))).toEqual({
      value: "from-dep",
      labelled: 1,
      blockLabel: 1,
      classSelf: true,
      staticVar: "static:2",
      shorthandDefault: "wrapped:string:1",
      asValue: "holder:3",
    });
  });

  test("require in TypeScript types, declarations, a parameter property and a namespace's var", async () => {
    expect(await loadFixture(fixtureFile("ts-forms.ts"))).toEqual({
      value: "from-dep",
      parameterProperty: "local:y",
      namespaceVar: "ns:z",
    });
  });
});
