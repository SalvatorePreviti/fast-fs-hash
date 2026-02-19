const path = require("node:path");

function getSubDirname() {
  return __dirname;
}
function getSubBasename() {
  return path.basename(__filename);
}
function resolveFromSub(filename) {
  return path.join(__dirname, filename);
}

module.exports = { getSubDirname, getSubBasename, resolveFromSub };
