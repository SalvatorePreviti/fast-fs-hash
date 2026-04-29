// CJS package that uses `require.resolve` against a sibling file.
// jsdom's `XMLHttpRequest-impl.js` does the same with `xhr-sync-worker.js`.
// After bundling, `require.resolve("./sibling.cjs")` must resolve against
// THIS source file's on-disk path, not against the merged virtual module's
// path — otherwise the resolution fails or points at the wrong location.
const path = require("node:path");
const siblingPath = require.resolve("./sibling.cjs");

module.exports = {
  siblingPath,
  siblingBaseName: path.basename(siblingPath),
  // Confirm we can also actually `require()` it — same code path as
  // `require.resolve` but executes the result.
  siblingValue: require("./sibling.cjs").value,
};
