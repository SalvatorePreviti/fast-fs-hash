const own = (n) => `local:${n}`;

export { own as require };
export const exportsProbe = require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs").value;
