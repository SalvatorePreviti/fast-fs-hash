import { compute_21 } from "./mod_21.js";
import { compute_36 } from "./mod_36.js";
import { compute_54 } from "./mod_54.js";

export function compute_108(x) {
  let result = x + 108;
  result += compute_54(x);
  result += compute_36(x);
  result += compute_21(x);
  return result;
}

export const DATA_108 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 108) }));
