import { describe, expect, it } from "vitest";
import { configWithAliases, configWithRecordAliases, createPlugin, pkg, TEST_ROOT } from "./helpers";

describe("Construction, validation and lifecycle", () => {
  it("has name 'vite-fuse' and enforce 'pre'", () => {
    const p = createPlugin({ packages: [pkg("a")] });
    expect(p.name).toBe("vite-fuse");
    expect(p.enforce).toBe("pre");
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
    expect(p.name).toBe("vite-fuse");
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
    expect(p.instance.logger.logLevel).toBe("silent");
    expect(p.instance.logger.silent).toBe(true);

    p.instance.logger.logLevel = "info";
    expect(p.instance.logger.infoEnabled).toBe(true);
    expect(p.instance.logger.warnEnabled).toBe(true);
    expect(p.instance.logger.errorEnabled).toBe(true);
    expect(p.instance.logger.silent).toBe(false);

    p.instance.logger.logLevel = "warn";
    expect(p.instance.logger.infoEnabled).toBe(false);
    expect(p.instance.logger.warnEnabled).toBe(true);

    p.instance.logger.logLevel = "error";
    expect(p.instance.logger.errorEnabled).toBe(true);
    expect(p.instance.logger.warnEnabled).toBe(false);

    p.init(TEST_ROOT);
    expect(p.name).toBe("vite-fuse");
  });

  it("accepts callback hooks without throwing", () => {
    const p = createPlugin({
      packages: [pkg("a")],
    });
    p.instance.onBuildStart = () => {};
    p.instance.onBuildEnd = () => {};
    expect(p.name).toBe("vite-fuse");
  });

  it("throws when global external is invalid", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [pkg("a")], external: 123 })
    ).toThrow('"external" must be a string, RegExp');
  });

  it("throws when per-package external is invalid", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [{ name: "a", subpaths: false, external: true }] })
    ).toThrow('"external" must be a string, RegExp');
  });

  it("accepts valid external values", () => {
    // string[]
    expect(() =>
      createPlugin({
        packages: [{ name: "a", subpaths: false, external: ["some-external", "another-ext"] }],
        external: ["some-external"],
      })
    ).not.toThrow();
    // Negated strings
    expect(() =>
      createPlugin({
        packages: [{ name: "b", subpaths: false, external: ["!date-fns"] }],
      })
    ).not.toThrow();
    // Record<string, boolean>
    expect(() =>
      createPlugin({
        packages: [{ name: "c", subpaths: false, external: { "date-fns": false, react: true } }],
      })
    ).not.toThrow();
    // RegExp
    expect(() =>
      createPlugin({
        packages: [{ name: "d", subpaths: false, external: /some-external/ }],
      })
    ).not.toThrow();
    // callback
    expect(() =>
      createPlugin({
        packages: [{ name: "e", subpaths: false, external: (id) => id === "some-external" }],
      })
    ).not.toThrow();
    // global Record
    expect(() =>
      createPlugin({
        packages: [{ name: "f", subpaths: false }],
        external: { "date-fns": false },
      })
    ).not.toThrow();
  });

  it("throws when Record<string, boolean> has non-boolean values", () => {
    expect(() =>
      // @ts-expect-error testing runtime validation of wrong type
      createPlugin({ packages: [{ name: "a", subpaths: false, external: { react: "yes" } }] })
    ).toThrow('"external" must be a string, RegExp');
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
