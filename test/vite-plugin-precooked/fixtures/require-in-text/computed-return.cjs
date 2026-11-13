if (process.env.PRECOOKED_PROBE_EARLY_RETURN) {
  return;
}
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
module.exports = { value: require(name).value };
