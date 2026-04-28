import { compute_50 } from "../g0/mod_50.js";
import { compute_84 } from "../g0/mod_84.js";
import { compute_127 } from "../g0/mod_127.js";

export function compute_254(x) {
  let result = x + 254;
  result += compute_127(x);
  result += compute_84(x);
  result += compute_50(x);
  return result;
}

export const DATA_254 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 254) }));
