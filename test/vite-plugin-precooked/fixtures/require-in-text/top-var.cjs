// A module-scope `var require` inside a block is still the file's own binding.
const name = process.env.PRECOOKED_PROBE_MISSING ?? "x";
if (name) {
  var require = (n) => `own:${n}`;
}
module.exports = { value: require("./own-only"), computed: require(name) };
