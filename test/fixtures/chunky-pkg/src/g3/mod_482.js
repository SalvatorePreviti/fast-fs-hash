import { compute_96 } from "../g0/mod_96.js";
import { compute_160 } from "../g1/mod_160.js";
import { compute_241 } from "../g1/mod_241.js";

export function compute_482(x) {
  let result = x + 482;
  result += compute_241(x);
  result += compute_160(x);
  result += compute_96(x);
  return result;
}

export const DATA_482 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 482) }));
