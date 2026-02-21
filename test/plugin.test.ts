import { describe, expect, it } from "vitest";
import { configWithAliases, configWithRecordAliases, createPlugin, pkg, TEST_ROOT } from "./helpers";

describe("Construction, validation and lifecycle", () => {
  it("has name 'vite-fuse' and enforce 'pre'", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    expect(p.plugin.name).toBe("vite-fuse");
    expect(p.plugin.enforce).toBe("pre");
  });

  it("throws on empty packages array", () => {
    expect(() => createPlugin({ packages: [] })).toThrow('"packages" must be a non-empty array');
  });

  it("throws when packages is missing", () => {
    // @ts-expect-error testing runtime validation of missing packages
    expect(() => createPlugin({})).toThrow('"packages" must be a non-empty array');
  });

  it("throws when a package has empty name", () => {
    expect(() => createPlugin({ packages: [{ name: "", subpaths: false }] })).toThrow('non-empty "name" string');
  });

  it("throws when a package name is not a string", () => {
    // @ts-expect-error testing runtime validation of wrong type
    expect(() => createPlugin({ packages: [{ name: 123 }] })).toThrow('non-empty "name" string');
  });

  it("allows disabled plugin with empty packages", () => {
    expect(() => createPlugin({ packages: [], disabled: true })).not.toThrow();
  });

  it("accepts viteOptions at plugin and package level", () => {
    const p = createPlugin({
      packages: [{ name: "a", subpaths: false, entryPoint: "./a.js", viteOptions: { logLevel: "silent" } }],
      viteOptions: { build: { minify: true } },
    });
    expect(p.plugin.name).toBe("vite-fuse");
  });

  it("resolveId returns null before init", async () => {
    const p = createPlugin({ packages: [pkg("my-lib")] });
    expect(await p.resolveImport("my-lib")).toBeNull();
  });

  it("dispose is safe before and after init", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    expect(() => p.dispose()).not.toThrow();
    p.init(TEST_ROOT);
    expect(() => p.dispose()).not.toThrow();
  });

  it("logger defaults to silent in tests and supports log level control", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    expect(p.logger.logLevel).toBe("silent");
    expect(p.logger.silent).toBe(true);

    p.logger.logLevel = "info";
    expect(p.logger.infoEnabled).toBe(true);
    expect(p.logger.warnEnabled).toBe(true);
    expect(p.logger.errorEnabled).toBe(true);
    expect(p.logger.silent).toBe(false);

    p.logger.logLevel = "warn";
    expect(p.logger.infoEnabled).toBe(false);
    expect(p.logger.warnEnabled).toBe(true);

    p.logger.logLevel = "error";
    expect(p.logger.errorEnabled).toBe(true);
    expect(p.logger.warnEnabled).toBe(false);

    p.init(TEST_ROOT);
    expect(p.plugin.name).toBe("vite-fuse");
  });

  it("accepts callback hooks without throwing", () => {
    const p = createPlugin({
      packages: [pkg("a")],
    });
    p.onBuildStart = () => {};
    p.onBuildEnd = () => {};
    expect(p.plugin.name).toBe("vite-fuse");
  });

  it("throws when per-package internal is invalid", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [{ name: "a", subpaths: false, internal: 123 }] })
    ).toThrow('"internal" must be a string, RegExp');
  });

  it("accepts valid per-package internal values", () => {
    // string[]
    expect(() =>
      createPlugin({
        packages: [{ name: "a", subpaths: false, internal: ["some-dep", "another-dep"] }],
      })
    ).not.toThrow();
    // single string
    expect(() =>
      createPlugin({
        packages: [{ name: "b", subpaths: false, internal: "date-fns" }],
      })
    ).not.toThrow();
    // Record<string, boolean>
    expect(() =>
      createPlugin({
        packages: [{ name: "c", subpaths: false, internal: { "date-fns": true, react: false } }],
      })
    ).not.toThrow();
    // RegExp
    expect(() =>
      createPlugin({
        packages: [{ name: "d", subpaths: false, internal: /some-dep/ }],
      })
    ).not.toThrow();
    // Array of string | RegExp
    expect(() =>
      createPlugin({
        packages: [{ name: "e", subpaths: false, internal: ["date-fns", /lodash/] }],
      })
    ).not.toThrow();
  });

  it("throws when internal Record has non-boolean values", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [{ name: "a", subpaths: false, internal: { react: "yes" } }] })
    ).toThrow('"internal" must be a string, RegExp');
  });

  it("throws when per-package external is invalid", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [{ name: "a", subpaths: false, external: 123 }] })
    ).toThrow('"external" must be a string, RegExp');
  });

  it("accepts valid per-package external values", () => {
    // single string
    expect(() => createPlugin({ packages: [{ name: "a", subpaths: false, external: "/opt/lib.js" }] })).not.toThrow();
    // RegExp
    expect(() => createPlugin({ packages: [{ name: "a", subpaths: false, external: /^\/opt\// }] })).not.toThrow();
    // Array of string | RegExp
    expect(() =>
      createPlugin({
        packages: [{ name: "a", subpaths: false, external: ["/opt/lib.js", /^\/vendor\//] }],
      })
    ).not.toThrow();
    // Array with nullable items
    expect(() =>
      createPlugin({
        packages: [{ name: "a", subpaths: false, external: [null, "/opt/lib.js", false, undefined, /^\/vendor\//] }],
      })
    ).not.toThrow();
  });

  it("accepts internal arrays with nullable items", () => {
    expect(() =>
      createPlugin({
        packages: [{ name: "a", subpaths: false, internal: [null, "date-fns", false, undefined, /lodash/] }],
      })
    ).not.toThrow();
  });
});

describe("Disabled mode", () => {
  it("resolveId returns null, config preserves aliases, dispose is safe", async () => {
    const p = createPlugin({ packages: [pkg("a")], disabled: true });

    expect(await p.resolveImport("a")).toBeNull();
    expect(await p.resolveImport("unknown")).toBeNull();

    const config = configWithAliases([{ find: "a", replacement: "/x" }]);
    p.applyUserConfig(config);
    expect(config.resolve?.alias as unknown as Array<{ find: string }>).toHaveLength(1);

    expect(() => p.dispose()).not.toThrow();
  });
});

describe("Config hook (alias stripping via applyUserConfig)", () => {
  it("strips aliases matching managed package names", () => {
    const p = createPlugin({ packages: [pkg("my-lib")] });
    const config = configWithAliases([
      { find: "my-lib", replacement: "/some/path" },
      { find: "other", replacement: "/other" },
    ]);
    p.applyUserConfig(config);
    expect(config.resolve?.alias).toEqual([{ find: "other", replacement: "/other" }]);
  });

  it("strips aliases matching package aliases", () => {
    const p = createPlugin({
      packages: [{ name: "pkg", subpaths: false, entryPoint: "./a.js", aliases: ["alias-a"] }],
    });
    const config = configWithAliases([
      { find: "alias-a", replacement: "/x" },
      { find: "keep", replacement: "/z" },
    ]);
    p.applyUserConfig(config);
    expect(config.resolve?.alias).toEqual([{ find: "keep", replacement: "/z" }]);
  });

  it("preserves regex-based aliases", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    const regexAlias = { find: /^@test\//, replacement: "/test" };
    const config = configWithAliases([regexAlias]);
    p.applyUserConfig(config);
    expect(config.resolve?.alias).toContain(regexAlias);
  });

  it("handles record-style aliases", () => {
    const p = createPlugin({ packages: [pkg("my-pkg")] });
    const config = configWithRecordAliases({ "my-pkg": "/replaced", keep: "/keep" });
    p.applyUserConfig(config);
    expect(config.resolve?.alias).toEqual([{ find: "keep", replacement: "/keep" }]);
  });

  it("does not mutate config when no aliases match", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    const alias = [{ find: "other", replacement: "/other" }];
    const config = configWithAliases(alias);
    p.applyUserConfig(config);
    expect(config.resolve?.alias).toBe(alias);
  });

  it("handles missing resolve.alias gracefully", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    const config = {};
    p.applyUserConfig(config);
    expect(config).toEqual({});
  });
});
