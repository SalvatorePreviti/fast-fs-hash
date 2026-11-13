import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createServer, createServerModuleRunner, normalizePath, type ViteDevServer } from "vite";
import type { PrecookedBundlesHandle, PrecookedTarget } from "vite-plugin-precooked";
import { expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const BEFORE = { declared: { A: "a1" }, deep: { A: "a1" }, path: { A: "a1" }, plain: { P: "p1" } };
const AFTER = { declared: { A: "a2" }, deep: { A: "a2", B: "b2" }, path: { A: "a2", B: "b2" }, plain: { P: "p2" } };

test("a dev server serves a watch rebuild's bundle to every import of it once the importer reloads", async () => {
  await withProject({ browser: false, watch: true }, async ({ serve, rebuild }) => {
    const project = await serve();
    const before = await project.load();
    await rebuild("node");
    project.reload();

    expect({ before, after: await project.load() }).toEqual({ before: BEFORE, after: AFTER });
  });
});

test("a dev server serves a watch rebuild's bundle to the browser too", async () => {
  await withProject({ browser: true, watch: true }, async ({ serve, consumer, rebuild }) => {
    const env = (await serve()).server.environments.client;
    const proxyId = (await env.pluginContainer.resolveId("deep-lib", consumer))?.id as string;
    const proxy = await env.transformRequest(proxyId);
    const bundleUrl = /from "([^"]+)"/.exec(proxy?.code ?? "")?.[1] as string;
    const served = async () => {
      const code = (await env.transformRequest(bundleUrl))?.code ?? "";
      return { a1: /\ba1\b/.test(code), a2: /\ba2\b/.test(code) };
    };
    const before = await served();
    await rebuild("browser");

    expect({ before, after: await served() }).toEqual({
      before: { a1: true, a2: false },
      after: { a1: false, a2: true },
    });
  });
});

test("a watch rebuild reloads the pages of each plain dev server that served the bundle, and only those", async () => {
  await withProject({ browser: true, watch: true }, async ({ listen, consumer, rebuild }) => {
    const served = await listen();
    const unrelated = await listen();
    const vitest = await listen({ vitest: true }); // vitest warns that a reload of its browser tester page disrupts the run
    for (const project of [served, vitest]) {
      const env = project.server.environments.client;
      const proxyId = (await env.pluginContainer.resolveId("deep-lib", consumer))?.id as string;
      await env.transformRequest(proxyId);
    }
    await rebuild("browser");
    for (const project of [served, unrelated, vitest]) {
      project.server.ws.send({ type: "custom", event: "after-rebuild" }); // what a page receives first shows the order
    }

    expect({ served: await served.next(), unrelated: await unrelated.next(), vitest: await vitest.next() }).toEqual({
      served: { type: "full-reload", path: "*" },
      unrelated: { type: "custom", event: "after-rebuild" },
      vitest: { type: "custom", event: "after-rebuild" },
    });
  });
});

test("two invalidate() calls in a row reload a dev server's pages once", async () => {
  await withProject({ browser: true, watch: false }, async ({ handle, listen, consumer, builds }) => {
    const page = await listen();
    const env = page.server.environments.client;
    const proxyId = (await env.pluginContainer.resolveId("deep-lib", consumer))?.id as string;
    await env.transformRequest(proxyId);
    handle.invalidate("deep");
    handle.invalidate("deep");
    await builds(3); // the first, the one the second call superseded, and the newer
    page.server.ws.send({ type: "custom", event: "after-rebuild" });

    expect([await page.next(), await page.next()]).toEqual([
      { type: "full-reload", path: "*" },
      { type: "custom", event: "after-rebuild" },
    ]);
  });
});

test.each([
  { call: "invalidate", drop: (handle: PrecookedBundlesHandle) => handle.invalidate("deep") },
  { call: "invalidateDisk", drop: (handle: PrecookedBundlesHandle) => void handle.invalidateDisk("deep") },
])("every dev server sharing a handle serves a fresh build once $call() drops the bundle", async (c) => {
  await withProject({ browser: false, watch: false }, async ({ serve, handle, edit }) => {
    const first = await serve();
    const second = await serve();
    const before = [await first.load(), await second.load()];
    const rebuilt = new Promise<void>((resolve) => {
      const unsubscribe = handle._subscribe("deep", () => {
        unsubscribe();
        resolve();
      });
    });
    edit();
    c.drop(handle);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`no rebuild reached the dev servers within 4s of ${c.call}()`)), 4000),
    );
    await Promise.race([rebuilt, timeout]);
    first.reload();
    second.reload();

    expect({ before, after: [await first.load(), await second.load()] }).toEqual({
      before: [BEFORE, BEFORE],
      after: [AFTER, AFTER],
    });
  });
});

interface ServedProject {
  server: ViteDevServer;
  /** The consumer's imports as the server's ssr environment runs them. */
  load: () => Promise<typeof BEFORE>;
  /** The importer reloading, simulated: the project's own modules dropped (vite's watcher is off) and the runner's cache cleared. */
  reload: () => void;
}

interface ListeningProject {
  server: ViteDevServer;
  /** The next message a page connected to the server's HMR socket receives. */
  next: () => Promise<unknown>;
}

interface ProjectFixture {
  handle: PrecookedBundlesHandle;
  consumer: string;
  /** A dev server on the shared handle, closed with the fixture. */
  serve: () => Promise<ServedProject>;
  /** A listening dev server on the shared handle, with a page connected to its HMR socket. */
  listen: (as?: ServerSetup) => Promise<ListeningProject>;
  /** Edit the package's source and a plain project file. */
  edit: () => void;
  /** `edit()`, then wait for the watcher's rebuild of the bundle for `target`. */
  rebuild: (target: PrecookedTarget) => Promise<void>;
  /** The first `count` builds' files, once they have completed and their results been handed on. */
  builds: (count: number) => Promise<string[]>;
}

/** How a server is set up beyond the project: as vitest sets up its own (it calls `configureVitest`). */
interface ServerSetup {
  vitest?: boolean;
}

/** A project importing a `subpaths` package by its name, a deep specifier and a path, and a plain module
 *  (`browser`: served as to a browser-mode vitest project). */
async function withProject(
  options: { browser: boolean; watch: boolean },
  run: (fixture: ProjectFixture) => Promise<void>,
): Promise<void> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "precooked-dev-rebuild-"))); // vite's ids are realpaths
  const pkg = path.join(dir, "packages", "deep-lib");
  mkdirSync(path.join(pkg, "src"), { recursive: true });
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "deep-lib", type: "module", exports: { ".": "./index.mjs", "./*": "./src/*.mjs" } }),
  );
  writeFileSync(path.join(pkg, "index.mjs"), 'export { A } from "./src/deep.mjs";\n');
  writeFileSync(path.join(pkg, "src", "deep.mjs"), 'export const A = "a1";\n');
  const plain = path.join(dir, "plain.mjs");
  writeFileSync(plain, 'export const P = "p1";\n');
  const consumer = path.join(dir, "consumer.mjs");
  writeFileSync(
    consumer,
    'export * as declared from "deep-lib";\n' +
      'export * as deep from "deep-lib/deep";\n' +
      'export * as path from "./packages/deep-lib/src/deep.mjs";\n' +
      'export * as plain from "./plain.mjs";\n',
  );
  const watcherStarts = tally<unknown>(); // an edit before the first is never rebuilt
  const builds = tally<string>();
  const entries = { "deep-lib": path.join(pkg, "index.mjs") };
  await using handle = definePrecookedBundles(
    [{ name: "deep", entries, subpaths: true, cache: false, watch: options.watch }],
    {
      projectRoot: dir,
      cacheDir: path.join(dir, ".precooked"),
      id: "dev-rebuild",
      watchDebounceMs: 0,
      onBundleBuilt: (built) => builds.add(built.file),
      logger: { debug: (message, meta) => message === "watcher started" && watcherStarts.add(meta) },
    },
  );
  const servers: ViteDevServer[] = [];
  const pages: WebSocket[] = [];
  const start = async (server: object, as: ServerSetup = {}): Promise<ViteDevServer> => {
    const plugin = precooked({ handle });
    const started = await createServer({
      root: dir,
      configFile: false,
      logLevel: "silent",
      appType: "custom",
      server,
      plugins: [plugin],
      // Under vitest the plugin serves the browser build only to a browser-mode project.
      ...({ test: { browser: { enabled: options.browser } } } as object),
    });
    servers.push(started);
    if (as.vitest) {
      plugin.configureVitest?.({});
    }
    return started;
  };
  const listen = async (as?: ServerSetup): Promise<ListeningProject> => {
    const server = await start({ host: "127.0.0.1", port: 0, watch: null }, as);
    await server.listen();
    const url = new URL(server.resolvedUrls?.local[0] as string);
    url.protocol = "ws:";
    url.searchParams.set("token", server.config.webSocketToken);
    const page = new WebSocket(url, "vite-hmr");
    pages.push(page);
    const inbox: unknown[] = [];
    let waiting: ((message: unknown) => void) | undefined;
    page.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (waiting === undefined) {
        inbox.push(message);
      } else {
        waiting(message);
        waiting = undefined;
      }
    });
    const next = () =>
      inbox.length > 0 ? Promise.resolve(inbox.shift()) : new Promise<unknown>((resolve) => (waiting = resolve));
    expect(await next()).toEqual({ type: "connected" });
    return { server, next };
  };
  const serve = async (): Promise<ServedProject> => {
    const server = await start({ middlewareMode: true, hmr: false, watch: null });
    const env = server.environments.ssr;
    const runner = createServerModuleRunner(env, { hmr: false });
    const load = async () => {
      const m = (await runner.import(consumer)) as Record<string, Record<string, string>>;
      return { declared: { ...m.declared }, deep: { ...m.deep }, path: { ...m.path }, plain: { ...m.plain } };
    };
    const reload = () => {
      for (const file of [consumer, plain]) {
        const mod = env.moduleGraph.getModuleById(normalizePath(file));
        if (mod) {
          env.moduleGraph.invalidateModule(mod);
        }
      }
      runner.clearCache();
    };
    return { server, load: load as () => Promise<typeof BEFORE>, reload };
  };
  const edit = () => {
    writeFileSync(path.join(pkg, "src", "deep.mjs"), 'export const A = "a2";\nexport const B = "b2";\n');
    writeFileSync(plain, 'export const P = "p2";\n');
  };
  const rebuild = async (target: PrecookedTarget) => {
    const rebuilt = new Promise<void>((resolve) => {
      const unsubscribe = handle._subscribe(
        "deep",
        () => {
          unsubscribe();
          resolve();
        },
        target,
      );
    });
    await watcherStarts.until(1);
    edit();
    await rebuilt;
  };
  try {
    await run({
      handle,
      consumer,
      serve,
      listen,
      edit,
      rebuild,
      builds: builds.until,
    });
  } finally {
    for (const page of pages) {
      page.close();
    }
    for (const server of servers) {
      await server.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Items in arrival order, and a wait for the first `count` of them (after the task that added the last one). */
function tally<T>(): { add: (item: T) => void; until: (count: number) => Promise<T[]> } {
  const items: T[] = [];
  const waiters: { count: number; resolve: (items: T[]) => void }[] = [];
  return {
    add: (item) => {
      items.push(item);
      for (const waiter of waiters) {
        if (waiter.count === items.length) {
          setImmediate(() => waiter.resolve(items.slice(0, waiter.count)));
        }
      }
    },
    until: (count) =>
      new Promise((resolve) => {
        if (items.length >= count) {
          setImmediate(() => resolve(items.slice(0, count)));
        } else {
          waiters.push({ count, resolve });
        }
      }),
  };
}
