import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build, createServer } from "vite";
import { afterEach, describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");
const intrinsicsFixtureEntry = path.resolve(import.meta.dirname, "fixtures/intrinsics-pkg/index.mjs");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempProject(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function pluginInstance() {
  return precooked({
    bundles: [
      {
        name: "hello",
        entries: {
          "@precooked-fixtures/hello-pkg": fixtureEntry,
        },
      },
    ],
  });
}

describe("vite-plugin-precooked: vite build/serve compatibility", () => {
  test("vite build for browser bundles a bare import from a precooked package", async () => {
    const root = makeTempProject("precooked-vite-browser-build-");
    const outDir = path.join(root, "dist");
    const entry = path.join(root, "main.js");

    writeFileSync(
      entry,
      "import { greeting } from '@precooked-fixtures/hello-pkg';\nwindow.__PREC_GREET = greeting;\n",
    );

    const result = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [pluginInstance()],
      build: {
        outDir,
        write: false,
        lib: {
          entry,
          formats: ["es"],
          fileName: () => "main",
        },
      },
    });

    const buildResult = Array.isArray(result) ? result[0] : result;
    if (!buildResult || !("output" in buildResult)) {
      throw new Error("Expected non-watch build output from Vite build() in browser mode test");
    }
    const output = buildResult.output;
    const chunk = output.find((o) => o.type === "chunk" && o.isEntry);
    const builtJs = chunk?.type === "chunk" ? chunk.code : "";
    expect(builtJs).toContain("hello from precooked");
  });

  test("vite build for browser emits browser-safe intrinsics runtime", async () => {
    const root = makeTempProject("precooked-vite-browser-intrinsics-");
    const outDir = path.join(root, "dist");
    const entry = path.join(root, "main.js");

    writeFileSync(entry, "import { topPaths } from '@precooked-fixtures/intrinsics-pkg';\nwindow.__TOP = topPaths;\n");

    const result = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [
        precooked({
          bundles: [
            {
              name: "intrinsics",
              entries: {
                "@precooked-fixtures/intrinsics-pkg": intrinsicsFixtureEntry,
              },
            },
          ],
        }),
      ],
      build: {
        outDir,
        write: false,
        lib: {
          entry,
          formats: ["es"],
          fileName: () => "main",
        },
      },
    });

    const buildResult = Array.isArray(result) ? result[0] : result;
    if (!buildResult || !("output" in buildResult)) {
      throw new Error("Expected non-watch build output from Vite build() in browser intrinsics test");
    }

    const output = buildResult.output;
    const chunk = output.find((o) => o.type === "chunk" && o.isEntry);
    const builtJs = chunk?.type === "chunk" ? chunk.code : "";

    expect(builtJs).toContain("pathToFileURL");
    expect(builtJs).toContain("dirname");
    expect(builtJs).not.toContain('from"node:module"');
  });

  test("vite build for node (ssr) loads a bare import from a precooked package", async () => {
    const root = makeTempProject("precooked-vite-node-build-");
    const outDir = path.join(root, "dist");
    const entry = path.join(root, "entry.mjs");

    writeFileSync(
      entry,
      "import { greeting, add } from '@precooked-fixtures/hello-pkg';\nexport const result = { greeting, sum: add(2, 5) };\n",
    );

    await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [pluginInstance()],
      build: {
        outDir,
        ssr: entry,
        rollupOptions: {
          output: {
            entryFileNames: "entry.mjs",
            format: "es",
          },
        },
      },
    });

    const mod = await import(pathToFileURL(path.join(outDir, "entry.mjs")).href);
    expect(mod.result).toEqual({ greeting: "hello from precooked", sum: 7 });
  });

  test("vite serve (browser transform path) resolves and serves precooked bare imports", async () => {
    const root = makeTempProject("precooked-vite-serve-browser-");

    writeFileSync(
      path.join(root, "main.js"),
      "import { greeting } from '@precooked-fixtures/hello-pkg';\nexport const value = greeting;\n",
    );
    writeFileSync(
      path.join(root, "index.html"),
      '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>\n',
    );

    const server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [pluginInstance()],
    });

    try {
      const resolved = await server.pluginContainer.resolveId(
        "@precooked-fixtures/hello-pkg",
        path.join(root, "main.js"),
        { ssr: false },
      );
      expect(resolved?.id).toContain("virtual:precook:");

      const loaded = await server.pluginContainer.load(resolved?.id as string);
      const proxyCode = typeof loaded === "string" ? loaded : (loaded?.code as string);
      expect(proxyCode.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
