// require = a word in a comment, not a binding
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
module.exports = { value: require(name).value };
