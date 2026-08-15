// A CJS graph: `require` is how this package reaches its deps, so its deps must resolve through the
// `require` condition. Taking the `import` half is what turns a dual package's class export into
// "is not a constructor" at runtime.
const dep = require("dual-conditions");

exports.half = dep.half;
