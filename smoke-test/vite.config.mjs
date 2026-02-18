import path from "node:path";
import { defineConfig } from "vite";
import { ViteFuse } from "vite-plugin-fuse";

const libDir = path.resolve(import.meta.dirname, "lib");

const preBundler = new ViteFuse({
  packages: [
    {
      name: "smoke-test-lib",
      entryPoint: path.join(libDir, "index.js"),
    },
  ],
  cacheDir: false,
});

export default defineConfig({
  root: import.meta.dirname,
  configFile: false,
  logLevel: "warn",
  plugins: [preBundler.plugin],
  build: {
    outDir: path.resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    lib: {
      entry: path.resolve(import.meta.dirname, "entry.mjs"),
      formats: ["es"],
      fileName: () => "output.mjs",
    },
    rollupOptions: {
      external: ["vite", "vite-plugin-fuse"],
    },
  },
});
