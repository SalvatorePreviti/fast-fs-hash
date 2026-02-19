import { compute_22 } from "./mod_22.js";
import { compute_37 } from "./mod_37.js";
import { compute_56 } from "./mod_56.js";

export function compute_112(x) {
  let result = x + 112;
  result += compute_56(x);
  result += compute_37(x);
  result += compute_22(x);
  return result;
}

export const DATA_112 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 112) }));
