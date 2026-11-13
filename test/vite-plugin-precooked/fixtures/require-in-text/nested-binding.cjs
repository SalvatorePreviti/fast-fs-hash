function helper() {
  const require = () => "inner";
  return require();
}
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
module.exports = { value: require(name).value, helper: helper() };
