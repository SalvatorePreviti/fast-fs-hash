// Computed: rolldown cannot inline it, so it needs a real `require` at runtime.
const dep = require(process.env.PRECOOKED_PROBE_MISSING || "./dep.cjs");
module.exports = { value: dep.value };
