/**
 * Rolldown has no CSS pipeline, so a `.css` import inside a bundle needs an answer or it is a build
 * error. `css: "empty"` matches what vite hands a `css: false` test run, so a package that injects its
 * stylesheet at runtime behaves the same precooked as not.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const cssEntry = path.resolve(import.meta.dirname, "fixtures/css-pkg/index.mjs");

function host(slot: string, css: "empty" | "inline" | undefined) {
  return definePrecookedBundles(
    [{ name: "css-host", entries: { "@precooked-fixtures/css-pkg": cssEntry }, css, watch: false }],
    { cacheDir: path.join(testCacheDir(), slot) },
  );
}

async function styleText(slot: string, css: "empty" | "inline"): Promise<string | undefined> {
  const file = await precookedNodeEntry(host(slot, css), "@precooked-fixtures/css-pkg");
  return ((await import(pathToFileURL(file).href)) as { styleText?: string }).styleText;
}

describe("vite-plugin-precooked: css", () => {
  test('"empty" hands back the empty string vite would under css: false', async () => {
    expect(await styleText("empty", "empty")).toBe("");
  });

  test('"inline" hands back the stylesheet text', async () => {
    expect(await styleText("inline", "inline")).toContain("rebeccapurple");
  });

  test("without the option a .css import is a build error rather than a silent empty string", async () => {
    await expect(host("unset", undefined).resolve("css-host")).rejects.toThrow();
  });
});
