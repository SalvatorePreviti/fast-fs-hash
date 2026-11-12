import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, test } from "vite-plus/test";

import { artifactPathOf, definePrecookedBundles, precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/platform-remap-pkg/index.mjs");
const SPEC = "@precooked-fixtures/platform-remap-pkg";
const condEntry = path.resolve(import.meta.dirname, "fixtures/cond-subpaths-pkg/index.mjs");

/** Simulate a vite 6 environment context for a resolveId call. */
const ctx = (consumer: "client" | "server"): { environment: { config: { consumer: "client" | "server" } } } => ({
  environment: { config: { consumer } },
});

async function loadCode(plugin: ReturnType<typeof precooked>, id: string): Promise<string> {
  const out = await plugin.load?.handler(id);
  return typeof out === "string" ? out : (out?.code ?? "");
}

// The merged chunk re-exports under internal slot names, so read the exported
// VALUES (black-box) rather than a specific export name.
async function bundleValues(file: string): Promise<Set<unknown>> {
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  return new Set(Object.values(mod));
}

describe("vite-plugin-precooked: per-target (browser vs node) build separation", () => {
  test("one shared handle serves distinct, coexisting node and browser artifacts", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "remap",
        entries: { "@precooked-fixtures/platform-remap-pkg": entry },
        cache: false,
        watch: false,
      },
    ]);

    // Resolve both targets from the SAME handle — the old single-flag model
    // would have let the later resolve clobber the earlier one's artifact.
    const nodeBuilt = await handle.resolve("remap");
    const browserBuilt = await handle.resolve("remap", "browser");

    // Distinct artifacts on disk (fingerprint carries the target).
    expect(nodeBuilt.file).not.toBe(browserBuilt.file);

    // Memoized per target: repeat resolves return the same instance, and the
    // node resolve did not get replaced by the browser one.
    expect(await handle.resolve("remap")).toBe(nodeBuilt);
    expect(await handle.resolve("remap", "browser")).toBe(browserBuilt);

    // The platform switch actually changed resolution: the package.json
    // `browser` field remaps `./impl.mjs` only for the browser build.
    const nodeValues = await bundleValues(nodeBuilt.file);
    const browserValues = await bundleValues(browserBuilt.file);
    expect(nodeValues.has("node")).toBe(true);
    expect(nodeValues.has("browser")).toBe(false);
    expect(browserValues.has("browser")).toBe(true);
    expect(browserValues.has("node")).toBe(false);
  });

  test("under vitest, a client consumer still gets the NODE build (jsdom is web-mode, node-runtime)", async () => {
    await using handle = definePrecookedBundles([
      { name: "remap", entries: { [SPEC]: entry }, cache: false, watch: false },
    ]);
    const plugin = precooked({ handle });
    // Vitest without browser mode: the worker transforms in web mode but node loads the artifact, so
    // a `browser` export condition would hand it a build meant for a runtime it is not in.
    plugin.config?.({ test: { browser: { enabled: false } } }, { command: "serve" });

    const clientId = await plugin.resolveId?.handler.call(ctx("client"), SPEC);
    const artifact = (await loadCode(plugin, clientId as string)).match(/["']([^"']+\.precook\.mjs)["']/)?.[1];
    expect(artifact).toBeDefined();

    // The fixture's package.json `browser` field remaps `./impl.mjs`, so the value it exports says
    // which target actually built this.
    const values = await bundleValues(artifactPathOf(artifact as string));
    expect(values.has("node")).toBe(true);
    expect(values.has("browser")).toBe(false);
  });

  test("a single plugin instance resolves per-consumer (vite 6 Environment API)", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "remap",
        entries: { [SPEC]: entry },
        cache: false,
        watch: false,
      },
    ]);
    const plugin = precooked({ handle });

    // Same specifier, two consumers on ONE instance → two distinct proxies.
    const serverId = await plugin.resolveId?.handler.call(ctx("server"), SPEC);
    const clientId = await plugin.resolveId?.handler.call(ctx("client"), SPEC);
    expect(typeof serverId).toBe("string");
    expect(typeof clientId).toBe("string");
    expect(serverId).not.toBe(clientId);

    // Each consumer is served its own target's artifact — the point of the split.
    const artifactOf = (code: string): string | undefined => code.match(/["']([^"']+\.precook\.mjs)["']/)?.[1];
    const serverArtifact = artifactOf(await loadCode(plugin, serverId as string));
    const clientArtifact = artifactOf(await loadCode(plugin, clientId as string));
    expect(serverArtifact).toBeTruthy();
    expect(clientArtifact).toBeTruthy();
    expect(serverArtifact).not.toBe(clientArtifact);
  });

  test("subpaths resolve per-target export conditions (browser vs node)", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "cond",
        entries: { "@precooked-fixtures/cond-subpaths-pkg": condEntry },
        subpaths: true,
        cache: false,
        watch: false,
      },
    ]);

    const nodeValues = await bundleValues((await handle.resolve("cond")).file);
    const browserValues = await bundleValues((await handle.resolve("cond", "browser")).file);

    // The `./feat` subpath has `browser`/`node` export conditions; each build's
    // subpath resolution must pick the matching variant.
    expect(nodeValues.has("feat-node")).toBe(true);
    expect(nodeValues.has("feat-browser")).toBe(false);
    expect(browserValues.has("feat-browser")).toBe(true);
    expect(browserValues.has("feat-node")).toBe(false);
  });
});
