import { compute_30 } from "../g0/mod_30.js";
import { compute_50 } from "../g0/mod_50.js";
import { compute_75 } from "../g0/mod_75.js";

export function compute_150(x) {
  let result = x + 150;
  result += compute_75(x);
  result += compute_50(x);
  result += compute_30(x);
  return result;
}

export const DATA_150 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 150) }));
