const name = process.env.PRECOOKED_PROBE_MISSING ?? "dep";
module.exports = { value: require(`./${name}.cjs`).value };
