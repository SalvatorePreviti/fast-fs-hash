import { describe, expect, it } from "vitest";
import { createPlugin, pkg, TEST_ROOT } from "./helpers";

describe("Construction and lifecycle", () => {
  it("has name 'vite-fuse' and enforce 'pre'", () => {
    const p = createPlugin({ bundles: [pkg("a")] });
    expect(p.plugin.name).toBe("vite-fuse");
    expect(p.plugin.enforce).toBe("pre");
  });

  it("allows disabled plugin with empty bundles", () => {
    expect(() => createPlugin({ bundles: [], disabled: true })).not.toThrow();
  });

  it("resolveId returns null before init", async () => {
    const p = createPlugin({ bundles: [pkg("my-lib")] });
    expect(await p.resolveImport("my-lib")).toBeNull();
  });

  it("dispose is safe before and after init", () => {
    const p = createPlugin({ bundles: [pkg("a")] });
    expect(() => p.dispose()).not.toThrow();
    p.init(TEST_ROOT);
    expect(() => p.dispose()).not.toThrow();
  });

  it("logger defaults to silent in tests and supports log level control", () => {
    const p = createPlugin({ bundles: [pkg("a")] });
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
      bundles: [pkg("a")],
    });
    p.onBuildStart = () => {};
    p.onBuildEnd = () => {};
    expect(p.plugin.name).toBe("vite-fuse");
  });
});

describe("Disabled mode", () => {
  it("resolveId returns null and dispose is safe", async () => {
    const p = createPlugin({ bundles: [pkg("a")], disabled: true });

    expect(await p.resolveImport("a")).toBeNull();
    expect(await p.resolveImport("unknown")).toBeNull();

    expect(() => p.dispose()).not.toThrow();
  });
});
