const path = require("node:path");

const libDir = path.resolve(__dirname, "lib");

/** @type {() => Promise<import("vitest/config").UserConfig>} */
module.exports = async () => {
  const { getPreBundler } = require("vite-plugin-pre-bundle/cjs");
  const { VitePreBundle } = await getPreBundler();

  const preBundler = new VitePreBundle({
    packages: [
      {
        name: "smoke-test-lib",
        entryPoint: path.join(libDir, "index.js"),
      },
    ],
    cacheDir: false,
    logger: null,
  });

  return {
    root: __dirname,
    logLevel: "warn",
    plugins: [preBundler.plugin],
    test: {
      include: ["smoke-cjs.test.mjs"],
      watch: false,
    },
  };
};
