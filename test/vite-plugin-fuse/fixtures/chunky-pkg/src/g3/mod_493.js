import { compute_98 } from "../g0/mod_98.js";
import { compute_164 } from "../g1/mod_164.js";
import { compute_246 } from "../g1/mod_246.js";

export function compute_493(x) {
  let result = x + 493;
  result += compute_246(x);
  result += compute_164(x);
  result += compute_98(x);
  return result;
}

export const DATA_493 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 493) }));
