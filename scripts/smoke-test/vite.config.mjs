import path from "node:path";
import { defineConfig } from "vite";
import { VitePreBundle } from "vite-plugin-pre-bundle";

const libDir = path.resolve(import.meta.dirname, "lib");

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
      external: ["vite", "vite-plugin-pre-bundle"],
    },
  },
});
