// CJS source that calls require() against an external (node:) dependency.
// Tests that bundled CJS source still has working `require` in the ESM output.
const path = require("node:path");
const sibling = require("./helper.cjs");

exports.joined = path.join("a", "b", sibling.suffix);
exports.helper = sibling.suffix;
