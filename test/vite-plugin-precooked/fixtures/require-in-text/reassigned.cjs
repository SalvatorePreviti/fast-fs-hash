require = require("node:module").createRequire(__filename);
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
module.exports = { value: require(name).value };
