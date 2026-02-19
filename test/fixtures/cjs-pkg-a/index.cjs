const path = require("node:path");
const { getSubDirname, getSubBasename, resolveFromSub } = require("./lib/sub-helper.cjs");

function add(a, b) {
  return a + b;
}
function getBasename() {
  return path.basename(__filename);
}
function getDirname() {
  return __dirname;
}
function throwTestError(msg) {
  throw new Error(msg || "test error");
}

module.exports = { add, getBasename, getDirname, throwTestError, getSubDirname, getSubBasename, resolveFromSub };
