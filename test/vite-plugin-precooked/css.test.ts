/**
 * Rolldown has no CSS pipeline, so a `.css` import inside a bundle needs an answer or it is a build
 * error. `css: "empty"` matches what vite hands a `css: false` test run, so a package that injects its
 * stylesheet at runtime behaves the same precooked as not.
 */
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createServer } from "vite";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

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

  test('"inline": an edited stylesheet reaches the next run, which may not answer from the disk cache', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "precooked-css-edit-"));
    try {
      cpSync(path.dirname(cssEntry), dir, { recursive: true });
      const config = { name: "css-host", entries: { "@precooked-fixtures/css-pkg": path.join(dir, "index.mjs") } };
      const run = async (): Promise<string> => {
        await using handle = definePrecookedBundles([{ ...config, css: "inline" as const, watch: false }], {
          projectRoot: dir,
          cacheDir: path.join(dir, ".precooked"),
        });
        return readFileSync((await handle.resolve("css-host")).file, "utf8");
      };
      const first = await run();
      writeFileSync(path.join(dir, "styles.css"), ".edited { color: tomato; }\n");

      expect({ first: first.includes("tomato"), second: (await run()).includes("tomato") }).toEqual({
        first: false,
        second: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('"inline" under subpaths: a consumer importing the package\'s stylesheet still gets it from vite, not the bundle', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "precooked-css-sub-")));
    const pkg = path.join(dir, "node_modules", "css-sub");
    try {
      cpSync(path.dirname(cssEntry), pkg, { recursive: true });
      writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ name: "css-sub", type: "module", exports: { ".": "./index.mjs", "./*": "./*" } }),
      );
      const consumer = path.join(dir, "consumer.mjs");
      writeFileSync(consumer, 'import "css-sub/styles.css";\n');
      await using handle = definePrecookedBundles(
        [
          {
            name: "css-sub",
            entries: { "css-sub": path.join(pkg, "index.mjs") },
            subpaths: true,
            css: "inline",
            watch: false,
          },
        ],
        { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
      );
      const server = await createServer({
        root: dir,
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, hmr: false, watch: null },
        plugins: [precooked({ handle })],
      });
      try {
        await handle.resolve("css-sub");
        const resolved = await server.environments.client.pluginContainer.resolveId("css-sub/styles.css", consumer);

        expect(resolved?.id).toBe(path.join(pkg, "styles.css"));
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("without the option a .css import is a build error rather than a silent empty string", async () => {
    await expect(host("unset", undefined).resolve("css-host")).rejects.toThrow();
  });
});
