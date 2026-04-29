import { innerPaths } from "./inner/deep.mjs";

export const topPaths = {
  url: import.meta.url,
  filename: import.meta.filename,
  dirname: import.meta.dirname,
  // CJS-style intrinsics rewritten through the same `__precook_meta` path.
  cjsDirname: __dirname,
  cjsFilename: __filename,
};

export { innerPaths };
