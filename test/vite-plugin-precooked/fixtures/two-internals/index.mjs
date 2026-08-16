// Two internals, so a test can cherry-pick one and then force a repopulate by cherry-picking the
// other — the sequence that drops the first one's proxy.
export { ONE } from "./internal/one.mjs";
export { TWO } from "./internal/two.mjs";
export const MAIN = "main";
