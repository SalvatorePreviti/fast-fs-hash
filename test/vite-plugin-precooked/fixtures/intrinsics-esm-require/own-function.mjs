function require(id) {
  return `own:${id}`;
}
const name = process.env.PRECOOKED_PROBE_MISSING ?? "x";

export const ownFunction = require(name);
