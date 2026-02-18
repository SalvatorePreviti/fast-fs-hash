const path = require("node:path");

const libDir = path.resolve(__dirname, "lib");

/** @type {() => Promise<import("vitest/config").UserConfig>} */
module.exports = async () => {
  const { getViteFuse } = require("vite-plugin-fuse/cjs");
  const { ViteFuse } = await getViteFuse();

  const preBundler = new ViteFuse({
    packages: [
      {
        name: "smoke-test-lib",
        entryPoint: path.join(libDir, "index.js"),
      },
    ],
    cacheDir: false,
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
