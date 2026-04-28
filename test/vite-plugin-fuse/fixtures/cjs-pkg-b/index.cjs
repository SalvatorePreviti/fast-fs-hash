const path = require("node:path");

function multiply(a, b) {
  return a * b;
}
function dirnameExists() {
  return typeof __dirname === "string" && __dirname.length > 0;
}
function resolveFromDir(filename) {
  return path.join(__dirname, filename);
}

module.exports = { multiply, dirnameExists, resolveFromDir };
