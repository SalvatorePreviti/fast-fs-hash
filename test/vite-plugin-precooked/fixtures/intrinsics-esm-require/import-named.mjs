import { require as req } from "./exports-require.mjs";

const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";

export const importNamed = `${req("x")}|${require(name).value}`;
export { exportsProbe } from "./exports-require.mjs";
